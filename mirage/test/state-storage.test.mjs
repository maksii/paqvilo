// @test-kind contract: Paqvilo local configuration, administration, storage or runtime behavior
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { StateStorage, readStateFile, stateFileSignature } from '../lib/state-storage.mjs';
import { jsonChunks, parseJsonStream, hashStateFile } from '../lib/state-stream.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const seed = () => ({
  settings: { permissionMode: 'permissive' },
  mappings: { item: { idColumn: 'itemid', entitySet: 'items' } },
  tables: { item: [{ itemid: 'one', name: 'original' }] },
});
test('NTFS access-only ChangeTime updates are distinct from content and identity changes', () => {
  const original = { dev: 1n, ino: 2n, size: 3n, mtimeNs: 4n, ctimeNs: 5n };
  assert.equal(stateFileSignature(original, 'win32'), stateFileSignature({ ...original, ctimeNs: 6n }, 'win32'));
  assert.notEqual(stateFileSignature(original, 'linux'), stateFileSignature({ ...original, ctimeNs: 6n }, 'linux'));
  for (const key of ['dev', 'ino', 'size', 'mtimeNs'])
    assert.notEqual(stateFileSignature(original, 'win32'), stateFileSignature({ ...original, [key]: 99n }, 'win32'));
});

for (const journalThresholdBytes of [0, Number.MAX_SAFE_INTEGER])
  test(`reads, copies and first-attempt restart retain write ownership (threshold ${journalThresholdBytes})`, async (t) => {
    const { file, store } = await workspace(t, seed(), { journalThresholdBytes });
    const modes = [];
    store.onSave = (timing) => modes.push(timing.mode);
    for (let index = 0; index < 20; index++) {
      await store.update('items', 'one', { name: `write-${index}` });
      assert.deepEqual(await readStateFile(file), store.snapshot());
      await fs.copyFile(file, `${file}.copy`);
    }
    const restarted = await new DataStore({ file, persistence: { journalThresholdBytes } }).init();
    assert.deepEqual(restarted.snapshot(), store.snapshot());
    await restarted.update('items', 'one', { name: 'restart' });
    assert.ok(modes.every((mode) => mode === (journalThresholdBytes === 0 ? 'journal' : 'checkpoint')));
    const text = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, text.replace('restart', 'outside'));
    // Force a distinct mtime even on filesystems with coarse timestamp precision.
    const modified = new Date(Date.now() + 2000);
    await fs.utimes(file, modified, modified);
    await assert.rejects(restarted.update('items', 'one', { name: 'lost' }), { code: 'StateConflict' });
  });
async function workspace(t, state = seed(), persistence = { journalThresholdBytes: 0 }) {
  const root = await makeTemporaryDirectory(join(tmpdir(), 'mirage-stream-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  return { file, store: await new DataStore({ file, state, persistence }).init() };
}

test('journal replay keeps repeated and nearly identical long text distinct across edits', async (t) => {
  const state = seed();
  const text = '界'.repeat(1023);
  const values = [text, text, text + 'a', text + 'b', text + 'b', text.repeat(5), text];
  state.tables.item = values.map((name, index) => ({ itemid: String(index), name }));
  const { store, file } = await workspace(t, state);
  const read = async () => (await readStateFile(file)).tables.item.map((row) => row.name);
  assert.deepEqual(await read(), values);
  await store.update('items', '1', { name: text + 'c' });
  assert.deepEqual(await read(), values.with(1, text + 'c'));
});

test('large appended transactions replay with a bounded operation buffer and retain torn-tail atomicity', async (t) => {
  const { store, file } = await workspace(t);
  const prefix = (await fs.stat(file)).size;
  async function* changes() {
    yield { op: 'set', table: 'item', index: 0, row: { itemid: 'one', name: 'Changed only at commit' } };
    for (let index = 1; index <= 10000; index++)
      yield { op: 'insert', table: 'item', index, row: { itemid: String(index), name: 'Invented Δ ' + index } };
  }
  await store.storage.appendChanges(changes());
  const push = Array.prototype.push;
  let peak = 0,
    loaded;
  try {
    Array.prototype.push = function (...values) {
      const length = push.apply(this, values);
      if (values.some((value) => value?.op === 'insert' && value.row)) peak = Math.max(peak, length);
      return length;
    };
    const storage = new StateStorage(file);
    loaded = await storage.load();
    assert.equal(storage.streamedReplayTransactions, 1);
    assert.equal(storage.peakReplayBufferEntries, 4096);
  } finally {
    Array.prototype.push = push;
  }
  assert.ok(peak <= 4096, `Journal replay retained ${peak} pending operation objects`);
  assert.equal(loaded.tables.item.length, 10001);
  assert.equal(loaded.tables.item[0].name, 'Changed only at commit');
  assert.equal(loaded.tables.item.at(-1).name, 'Invented Δ 10000');
  const complete = (await fs.stat(file)).size;
  assert.ok(complete > prefix);
  await fs.truncate(file, complete - 10);
  const recovered = await readStateFile(file);
  assert.deepEqual(recovered.tables.item, seed().tables.item, 'A large uncommitted tail cannot alter the prefix.');
});

test('large fragmented replay uses a byte bound and defers invalid-operation failure until a verified commit', async (t) => {
  const { store, file } = await workspace(t);
  const text = 'Invented XML '.repeat(800000);
  const prefix = (await fs.stat(file)).size;
  await store.storage.appendChanges([{ op: 'section', key: 'settings', value: { text } }]);
  const storage = new StateStorage(file);
  assert.equal((await storage.load()).settings.text, text);
  assert.equal(storage.streamedReplayTransactions, 1);
  assert.equal(storage.peakReplayBufferEntries, 1);
  await fs.truncate(file, prefix);
  const baseline = new StateStorage(file);
  await baseline.load();
  await baseline.appendChanges([
    { op: 'section', key: 'settings', value: { text } },
    { op: 'set', table: 'missing', index: 0, row: { itemid: 'invalid' } },
  ]);
  await assert.rejects(readStateFile(file), TypeError);
  await fs.truncate(file, (await fs.stat(file)).size - 10);
  const recovered = await readStateFile(file);
  assert.deepEqual(recovered.settings, seed().settings);
  assert.deepEqual(recovered.tables, seed().tables);
});

test('streamed JSON preserves scalar/escape/UTF-8 boundaries and own prototype names', async () => {
  const state = JSON.parse(
    '{"__proto__":{"x":1},"constructor":"own","x":[null,true,false,-2.4e-12,"\\"\\\\\\n\\u1234😀"],"empty":{}}',
  );
  const source = [...jsonChunks(state)].join('');
  async function* tiny() {
    for (const char of source) yield char;
  }
  assert.deepEqual(await parseJsonStream(tiny()), state);
  assert.equal({}.x, undefined);
  const scalars = {
    toJSON: 'ordinary column',
    number: new Number(2),
    string: new String('text'),
    boolean: new Boolean(false),
    date: new Date(0),
    missing: undefined,
  };
  assert.equal([...jsonChunks(scalars)].join(''), JSON.stringify(scalars));
  for (const bad of ['[1,]', '{"x":}', '{}{}', '1 2', '[', '', '{"a" 1}', '{"a":1,}', '01', 'truefalse']) {
    await assert.rejects(parseJsonStream([bad]), SyntaxError, bad);
  }
});

test('large streamed JSON scans segments across every scalar escape boundary and rejects invalid syntax', async () => {
  // Cross the bounded native-parser budget before the adversarial suffix.
  const prefix = ' '.repeat(8 * 1024 * 1024 + 1);
  const value = JSON.parse(
    '{"__proto__":{"safe":true},"text":"\\"\\\\\\n\\u1234😀","rows":[true,false,null,-1.23e-4],"empty":{}}',
  );
  const text = JSON.stringify(value);
  for (const width of [1, 2, 3, 17, 65536]) {
    async function* chunks() {
      yield prefix;
      for (let start = 0; start < text.length; start += width) yield text.slice(start, start + width);
    }
    assert.deepEqual(await parseJsonStream(chunks()), value);
  }
  for (const invalid of [
    '[1,]',
    '{"x":}',
    '{}{}',
    '1 2',
    '[',
    '',
    '{"a" 1}',
    '{"a":1,}',
    '01',
    'truefalse',
    '\u00a0{}',
    '"unterminated\\',
  ])
    await assert.rejects(parseJsonStream([prefix, invalid]), SyntaxError, invalid);
  const large = { text: 'Invented \\"\nΔ\ud800'.repeat(1024 * 1024) };
  assert.deepEqual(await parseJsonStream(jsonChunks(large)), large);
  assert.equal({}.safe, undefined);
});

test('stream consumers can coalesce completed objects before later input is read and still receive full data', async () => {
  // A document beyond the native-parser budget streams: each object completes
  // before later input is read.
  const completed = [];
  async function* chunks() {
    yield ' '.repeat(8 * 1024 * 1024 + 1);
    yield '{"first":{"text":"one"},';
    assert.equal(completed.length, 1);
    yield '"second":{"text":"two"}}';
  }
  const value = await parseJsonStream(chunks(), { onObject: (item) => completed.push(item) });
  assert.deepEqual(value, { first: { text: 'one' }, second: { text: 'two' } });
  assert.deepEqual(completed, [value.first, value.second, value]);
});

test('bounded documents parse natively and still report every completed object, children first', async () => {
  const completed = [];
  let reads = 0;
  function* chunks() {
    yield '{"first":{"text":"one","rows":[{"a":1},[{"b":2}]]},';
    // A native parse reads the whole bounded document before any callback.
    assert.equal(completed.length, 0);
    reads++;
    yield '"second":{"text":"two"},"list":[1,null,"x"]}';
  }
  const value = await parseJsonStream(chunks(), { onObject: (item) => completed.push(item) });
  assert.equal(reads, 1);
  assert.deepEqual(value, {
    first: { text: 'one', rows: [{ a: 1 }, [{ b: 2 }]] },
    second: { text: 'two' },
    list: [1, null, 'x'],
  });
  assert.deepEqual(completed, [value.first.rows[0], value.first.rows[1][0], value.first, value.second, value]);
});

test('legacy JSON loads, large checkpoints stream, and digests cover exact committed bytes', async (t) => {
  const { file, store } = await workspace(t);
  assert.equal(store.storage.journal, true);
  assert.equal(await hashStateFile(file), store.persistedDigest);
  await store.update('items', 'one', { name: 'changed' });
  await store.create('items', { itemid: 'two', name: 'second' });
  await store.remove('items', 'one');
  assert.deepEqual(await readStateFile(file), store.snapshot());
  const restarted = await new DataStore({ file }).init();
  assert.deepEqual(restarted.snapshot(), store.snapshot());
  assert.equal(restarted.persistedDigest, store.persistedDigest);
  assert.equal(await hashStateFile(file), store.persistedDigest);
  await fs.writeFile(file, JSON.stringify(seed(), null, 2));
  const legacy = await new DataStore({ file }).init();
  assert.equal(legacy.state.tables.item[0].name, 'original');
});

for (const journalThresholdBytes of [0, Number.MAX_SAFE_INTEGER])
  test(`restored row text stays lossless across bounded reuse generations (threshold ${journalThresholdBytes})`, async (t) => {
    const state = seed();
    state.tables.item = Array.from({ length: 12000 }, (_, i) => ({
      itemid: `invented-record-${i}`,
      name: `Unique invented text ${i}`,
      common: 'Repeated invented value Δ 日本語',
      nullable: i % 2 ? null : false,
      nested: { value: i, text: 'Nested invented value' },
      long: i % 1000 === 0 ? 'Long payload '.repeat(1000) : 'Short invented value',
      surrogate: 'An unpaired surrogate \ud800 is retained',
    }));
    Object.defineProperty(state.tables.item[0], '__proto__', { enumerable: true, value: 'Own invented text value' });
    const { store, file } = await workspace(t, state, { journalThresholdBytes });
    const before = await hashStateFile(file);
    const loaded = await readStateFile(file);
    assert.deepEqual(loaded, store.snapshot());
    assert.equal(await hashStateFile(file), before);
    loaded.tables.item[0].nested.value = -1;
    assert.equal(loaded.tables.item[1].nested.value, 1);
    await store.update('items', 'invented-record-0', { common: 'A changed invented value' });
    const again = await readStateFile(file);
    assert.equal(again.tables.item[0].common, 'A changed invented value');
    assert.equal(again.tables.item[1].common, 'Repeated invented value Δ 日本語');
    assert.equal({}.common, undefined);
  });

test('explicitly reinitializing after a JSON replacement cannot append stale journal offsets', async (t) => {
  const { file, store } = await workspace(t);
  await store.update('items', 'one', { name: 'journal edit' });
  await fs.writeFile(file, JSON.stringify(seed()));
  await store.init();
  assert.equal(store.storage.journal, false);
  assert.equal(store.storage.recoveredTail, false);
  await store.update('items', 'one', { name: 'after explicit reload' });
  assert.deepEqual(await readStateFile(file), store.snapshot());
  assert.equal(await hashStateFile(file), store.persistedDigest);
});

test('large metadata and individual records are fragmented without a document-sized string', async (t) => {
  const initial = seed();
  initial.simulator = { labels: Array.from({ length: 10000 }, (_, i) => `label-${i}`) };
  initial.tables.item[0].details = Array.from({ length: 10000 }, (_, i) => ({ key: i, value: 'synthetic' }));
  const { file, store } = await workspace(t, initial);
  assert.deepEqual(await readStateFile(file), store.snapshot());
  const selected = await readStateFile(file, { sections: ['simulator'] });
  assert.deepEqual(selected, { simulator: store.state.simulator });
  await store.update('items', 'one', { details: [...initial.tables.item[0].details, { key: 'last' }] });
  assert.deepEqual(await readStateFile(file), store.snapshot());
});

test('fragment records embed JSON unescaped and restore exact shapes, selections and torn tails', async (t) => {
  const { store, file } = await workspace(t);
  const sparse = [1];
  sparse[3] = 'after a hole';
  const quoted = 'Say "hi" to \\ and \u{1f600} ';
  const value = JSON.parse('{"__proto__":{"own":true}}');
  Object.assign(value, {
    quoted,
    omitted: undefined,
    when: new Date(0),
    boxed: new Number(7),
    sparse,
    // Each member exceeds one fragment value, so it is written member by member.
    wide: Array.from({ length: 30000 }, (_, i) => ({ id: i, label: quoted + i })),
    nested: { rows: Array.from({ length: 40000 }, (_, i) => [i, quoted]), small: { ok: true } },
    // A single string longer than a fragment value is written as raw JSON text lines.
    long: quoted.repeat(80000),
  });
  const expected = JSON.parse(JSON.stringify(value));
  const before = (await fs.readFile(file)).length;
  await store.storage.appendChanges([{ op: 'section', key: 'simulator', value }]);
  const appended = (await fs.readFile(file)).subarray(before).toString('utf8');
  const lines = appended.split('\n');
  assert.ok(lines.includes('{"op":"fragments","encoding":"records"}'));
  assert.ok(lines.some((line) => line.startsWith('["a","wide"]')));
  assert.ok(lines.some((line) => line.startsWith('["o","nested"]')));
  assert.ok(lines.some((line) => line.startsWith('["r","long"]')));
  assert.equal(
    lines.some((line) => line.startsWith('{"chunk"')),
    false,
  );
  // Text is escaped once, as in an ordinary JSON document.
  assert.ok(appended.includes(JSON.stringify(quoted)));
  assert.equal(appended.includes(JSON.stringify(JSON.stringify(quoted))), false);
  const storage = new StateStorage(file);
  const restored = await storage.load();
  assert.deepEqual(restored.simulator, expected);
  assert.equal(Object.hasOwn(restored.simulator, '__proto__'), true);
  assert.equal(1 in restored.simulator.sparse, true, 'Holes restore as null, as JSON.parse reads them.');
  const selected = new StateStorage(file);
  assert.deepEqual(Object.keys(await selected.load({ sections: ['settings'] })), ['settings']);
  assert.equal(selected.skippedFragmentEntries, 1);
  // A transaction torn inside its fragment records is discarded on restart.
  const committed = (await fs.stat(file)).size;
  await store.storage.appendChanges([{ op: 'section', key: 'simulator', value: { ...value, quoted: 'Torn' } }]);
  await fs.truncate(file, committed + Math.floor(((await fs.stat(file)).size - committed) / 2));
  const recovered = new StateStorage(file);
  assert.deepEqual((await recovered.load()).simulator, expected);
  assert.equal(recovered.recoveredTail, true);
});

test('section reads checksum table operations without parsing them', async (t) => {
  const initial = seed();
  initial.tables.item = Array.from({ length: 500 }, (_, i) => ({ itemid: 'row-' + i, name: 'Invented ' + i }));
  const { store, file } = await workspace(t, initial);
  await store.update('items', 'row-7', { name: 'Changed' });
  const selected = new StateStorage(file);
  assert.deepEqual(await selected.load({ sections: ['settings', 'mappings'] }), {
    settings: store.state.settings,
    mappings: store.state.mappings,
  });
  assert.equal(selected.skippedTableEntries, 502, 'The table, its rows and the later edit are not parsed.');
  const full = new StateStorage(file);
  assert.equal((await full.load()).tables.item[7].name, 'Changed');
  assert.equal(full.skippedTableEntries, 0);
  // Skipped bytes still count toward the checksum of their transaction.
  const text = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, text.replace('"name":"Invented 9"', '"name":"Invented 8"'));
  await assert.rejects(new StateStorage(file).load({ sections: ['settings'] }), { code: 'StateIntegrity' });
});

test('journals written with escaped chunk fragments still load, select and verify', async (t) => {
  const root = await makeTemporaryDirectory(join(tmpdir(), 'mirage-legacy-fragments-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  const settings = { permissionMode: 'enforce', text: 'Legacy "chunk" text '.repeat(5000) };
  const entry = JSON.stringify({ op: 'section', key: 'settings', value: settings });
  const third = Math.ceil(entry.length / 3);
  const body = [
    '{"$paqvilo":"mirage-state-journal-v1"}',
    '{"op":"begin"}',
    '{"op":"fragments"}',
    ...[0, 1, 2].map((part) => JSON.stringify({ chunk: entry.slice(part * third, (part + 1) * third) })),
    '{"op":"end-fragments"}',
    '{"op":"table","table":"item"}',
  ]
    .map((line) => line + '\n')
    .join('');
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update(body).digest('hex');
  await fs.writeFile(file, body + JSON.stringify({ op: 'commit', digest }) + '\n');
  const storage = new StateStorage(file);
  assert.deepEqual(await storage.load(), { tables: { item: [] }, settings });
  assert.equal(storage.digest, await hashStateFile(file));
  const selected = new StateStorage(file);
  assert.deepEqual(await selected.load({ sections: ['simulator'] }), {});
  assert.equal(selected.skippedFragmentEntries, 1);
});

test('stale and concurrent runtimes cannot replace committed rows', async (t) => {
  const { file, store } = await workspace(t);
  const stale = await new DataStore({ file }).init();
  await store.update('items', 'one', { name: 'first' });
  await assert.rejects(stale.update('items', 'one', { name: 'stale' }), { code: 'StateConflict' });
  assert.equal(stale.state.tables.item[0].name, 'original');
  assert.equal((await readStateFile(file)).tables.item[0].name, 'first');
  const second = await new DataStore({ file }).init();
  const results = await Promise.allSettled([
    store.update('items', 'one', { name: 'racing-a' }),
    second.update('items', 'one', { name: 'racing-b' }),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.code, 'StateConflict');
});

test('external equal-size edits conflict and checksum corruption is rejected at restart', async (t) => {
  const { file, store } = await workspace(t);
  // One descriptor reads, stamps and rewrites the state file, so the edit lands on the file that was inspected.
  const handle = await fs.open(file, 'r+');
  try {
    const text = await handle.readFile('utf8');
    // An equal-size edit inside the file-time tick of the last save keeps every stat field, the documented limit of
    // the external-writer check (Linux stamps ctime from a coarse clock). Edit once that tick has passed.
    const saved = await handle.stat({ bigint: true }),
      probe = await fs.open(file + '.tick', 'w');
    try {
      do await probe.write('x', 0);
      while ((await probe.stat({ bigint: true })).ctimeNs <= saved.ctimeNs);
    } finally {
      await probe.close();
      await fs.rm(file + '.tick');
    }
    const edited = Buffer.from(text.replace('original', 'modified'));
    await handle.write(edited, 0, edited.length, 0);
  } finally {
    await handle.close();
  }
  await assert.rejects(store.update('items', 'one', { name: 'overwrite' }), { code: 'StateConflict' });
  assert.equal(store.state.tables.item[0].name, 'original');
  await assert.rejects(readStateFile(file), { code: 'StateIntegrity' });
});

test('malformed JSON inside a committed transaction cannot masquerade as a torn tail', async (t) => {
  const { file, store } = await workspace(t);
  await store.update('items', 'one', { name: 'changed' });
  const text = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, text.replace('"op":"set"', '"op":!"set"'));
  await assert.rejects(readStateFile(file), { code: 'StateIntegrity' });
});

test('an incomplete appended transaction is discarded and the next commit repairs the tail', async (t) => {
  const { file, store } = await workspace(t);
  await store.update('items', 'one', { name: 'committed' });
  await fs.appendFile(
    file,
    '{"op":"begin"}\n{"op":"set","table":"item","index":0,"row":{"itemid":"one","name":"torn"}}\n{"op":"com',
  );
  const recovered = await new DataStore({ file }).init();
  assert.equal(recovered.storage.recoveredTail, true);
  assert.equal(recovered.state.tables.item[0].name, 'committed');
  await recovered.update('items', 'one', { name: 'next' });
  assert.equal((await readStateFile(file)).tables.item[0].name, 'next');
  assert.equal(await hashStateFile(file), recovered.persistedDigest);
});

// @test-kind contract+unproven: persistence is local; plugin and secondary operation behavior have no native capture.
test('checkpoint failure keeps current file and failed multi-row effects roll back without copying unrelated rows', async (t) => {
  const initial = seed();
  initial.plugins = [
    {
      entity: 'item',
      operation: 'update',
      set: {},
      secondary: [
        { entity: 'item', operation: 'create', set: { name: { literal: 'effect' } } },
        { entity: 'item', operation: 'update', match: { itemid: { literal: 'missing' } }, requireMatch: true, set: {} },
      ],
    },
  ];
  const { file, store } = await workspace(t, initial);
  const originalRow = store.state.tables.item[0],
    digest = store.persistedDigest;
  await assert.rejects(store.update('items', 'one', { name: 'denied' }), /cannot find a matching related record/);
  assert.equal(store.state.tables.item.length, 1);
  assert.equal(store.state.tables.item[0], originalRow);
  assert.equal(await hashStateFile(file), digest);
  const prepare = store.storage.prepareCheckpoint;
  store.storage.prepareCheckpoint = async () => {
    throw new Error('synthetic disk full');
  };
  await assert.rejects(store.replaceState(seed()), /synthetic disk full/);
  store.storage.prepareCheckpoint = prepare;
  assert.equal(await hashStateFile(file), digest);
});

test('ordinary writes retain unrelated row identity and report save duration', async (t) => {
  const initial = seed();
  initial.tables.item.push({ itemid: 'two', name: 'untouched' });
  const { store, file } = await workspace(t, initial);
  const untouched = store.state.tables.item[1],
    before = (await fs.stat(file)).size,
    saves = [];
  store.onSave = (timing) => saves.push(timing);
  // A registered but inactive exported-plugin pipeline must not force full copies.
  store.setPluginPipeline(
    () => {
      throw new Error('inactive');
    },
    () => false,
  );
  await store.update('items', 'one', { name: 'small edit' });
  assert.equal(store.state.tables.item[1], untouched);
  assert.equal(saves[0].mode, 'journal');
  assert.ok(saves[0].durationMs >= 0);
  const indexes = store.rowIndexes;
  await store.readOperation(() => store.get('items', 'one'));
  assert.equal(store.rowIndexes, indexes, 'read-only requests retain the primary-key index between writes');
  assert.ok((await fs.stat(file)).size - before < 1024);
  assert.deepEqual(await readStateFile(file), store.snapshot());
});

// @test-kind contract+unproven: persistence is local; plugin and secondary operation behavior have no native capture.
test('an active trusted handler promotes the rollback boundary without losing earlier changes', async (t) => {
  const { store, file } = await workspace(t);
  const before = store.snapshot();
  store.setPluginPipeline(() => {
    store.state.tables.item[0].name = 'arbitrary handler mutation';
    throw new Error('handler rejected');
  });
  await assert.rejects(store.update('items', 'one', { name: 'attempt' }), /handler rejected/);
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(await readStateFile(file), before);
});

test('a transaction inside another one can ask for a checkpoint, also in a stage of a start that saves later', async (t) => {
  const journaled = { persistence: { journalThresholdBytes: 0 } };
  const { store, file } = await workspace(t, seed(), journaled);
  const replaced = 'Invented body '.repeat(20);
  await store.create('items', { itemid: 'body', name: replaced });
  const holdsBody = async () => (await fs.readFile(file, 'utf8')).includes(replaced);
  const clear = (target, name) => () =>
    target.transact(() => target.update('items', 'body', { name }), { checkpoint: true });

  await store.transact(clear(store, 'cleared'), { isolated: true });
  assert.equal(await holdsBody(), false, 'the outer transaction wrote the state whole');
  await store.update('items', 'body', { name: replaced });
  await store.close();

  const starting = new DataStore({ file, unpublished: true, ...journaled });
  await starting.init();
  assert.equal(await holdsBody(), true);
  await starting.initialize(clear(starting, 'cleared again'), { deferSave: true });
  await starting.initialize(() => starting.create('items', { itemid: 'later', name: 'created' }), {
    publishFirstCheckpoint: true,
  });
  assert.equal(await holdsBody(), false, 'the later stage of the start wrote the state whole');
  const { tables } = await readStateFile(file, { sections: ['tables'] });
  assert.deepEqual(
    tables.item.slice(-2).map((row) => row.name),
    ['cleared again', 'created'],
  );
  starting.completeInitialization();
  await starting.close();
});

test('a state with the table definitions of an organization appends its writes instead of rewriting itself', async (t) => {
  const state = seed();
  state.mappings.item.description = 'Invented definition '.repeat(80_000);
  const { store, file } = await workspace(t, state, {});
  const saves = [];
  store.onSave = (timing) => saves.push(timing.mode);
  const before = (await fs.stat(file)).size;
  for (let index = 0; index < 20; index++) {
    await store.create('items', { itemid: `new-${index}`, name: 'created' });
    // An answered write is on the disk.
    const { tables } = await readStateFile(file, { sections: ['tables'] });
    assert.equal(tables.item.at(-1).itemid, `new-${index}`);
  }
  assert.deepEqual(saves, Array(20).fill('journal'));
  assert.ok((await fs.stat(file)).size < before * 2, 'twenty rows did not write the definitions twenty times');
  const restarted = await new DataStore({ file }).init();
  assert.deepEqual(restarted.snapshot(), store.snapshot());
});

test('large states select journaling automatically and compaction preserves edits and digest', async (t) => {
  const initial = seed(),
    payload = 'p'.repeat(1024);
  initial.tables.item = Array.from({ length: 18000 }, (_, i) => ({ itemid: `item-${i}`, payload }));
  const { store, file } = await workspace(t, initial, {});
  assert.equal(store.storage.journal, true);
  await store.update('items', 'item-17999', { name: 'last' });
  const before = store.snapshot(),
    digest = store.persistedDigest;
  await store.compact();
  assert.notEqual(store.persistedDigest, digest);
  assert.deepEqual(await readStateFile(file), before);
  assert.equal(await hashStateFile(file), store.persistedDigest);
});

test('preset persistence failures keep the prior state and checkpoint intact', async (t) => {
  const { store, file } = await workspace(t);
  const before = store.snapshot(),
    digest = store.persistedDigest;
  const preset = {
    id: 'synthetic',
    name: 'Synthetic replacement',
    tables: { item: [{ itemid: 'replacement', payload: 'x'.repeat(2048) }] },
  };
  store.storage.prepareCheckpoint = async () => {
    throw new Error('Synthetic checkpoint cannot be persisted');
  };
  await assert.rejects(
    store.applyPreset('synthetic', { generatedPresets: { synthetic: preset } }),
    /cannot be persisted/,
  );
  assert.deepEqual(store.snapshot(), before);
  assert.equal(await hashStateFile(file), digest);
});

test('snapshot digests provide bounded optimistic replacement checks', async (t) => {
  const { store } = await workspace(t);
  const expectedDigest = store.snapshotDigest();
  await store.update('items', 'one', { name: 'newer edit' });
  await assert.rejects(store.replaceState(seed(), { expectedDigest }), { code: 'StateConflict' });
  assert.equal(store.state.tables.item[0].name, 'newer edit');
});

test('an in-memory fixture can bind its persistence path before init or its first save', async (t) => {
  const root = await makeTemporaryDirectory(join(tmpdir(), 'mirage-late-file-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const operation of ['init', 'save']) {
    const store = new DataStore({ state: seed(), persistence: { journalThresholdBytes: 0 } });
    store.file = join(root, `${operation}.json`);
    await store[operation]();
    await store.update('items', 'one', { name: operation });
    assert.equal((await readStateFile(store.file)).tables.item[0].name, operation);
  }
});

// @test-kind contract+unproven: persistence is local; plugin and secondary operation behavior have no native capture.
test('declarative secondary updates retain same-row response and referenced-row identity', async (t) => {
  const initial = seed();
  initial.tables.item.push({ itemid: 'two', name: 'second' });
  initial.plugins = [
    {
      entity: 'item',
      operation: 'update',
      set: {},
      secondary: [
        {
          entity: 'item',
          operation: 'update',
          match: { itemid: { literal: 'one' } },
          set: { name: { literal: 'secondary value' } },
        },
        {
          entity: 'item',
          operation: 'update',
          match: { itemid: { literal: 'two' } },
          set: { note: { literal: 'updated' } },
        },
      ],
    },
  ];
  const { store, file } = await workspace(t, initial),
    referenced = store.state.tables.item[1];
  const result = await store.update('items', 'one', { name: 'submitted' });
  assert.equal(result.name, 'secondary value');
  assert.equal(store.state.tables.item[1], referenced);
  assert.equal(referenced.note, 'updated');
  assert.deepEqual(await readStateFile(file), store.snapshot());
  const before = store.snapshot();
  store.state.plugins[0].secondary[1].set.note.literal = 'must roll back';
  store.state.plugins[0].secondary.push({
    entity: 'item',
    operation: 'update',
    match: { itemid: { literal: 'missing' } },
    set: {},
    requireMatch: true,
  });
  await assert.rejects(store.update('items', 'one', { name: 'failed' }), /cannot find a matching related record/);
  assert.equal(store.state.tables.item[1], referenced);
  assert.equal(referenced.note, before.tables.item[1].note);
});

// @test-kind contract+unproven: persistence is local; plugin and secondary operation behavior have no native capture.
test('deferred trusted-handler promotion reconstructs the transaction before earlier core changes', async (t) => {
  const { store, file } = await workspace(t),
    before = store.snapshot();
  store.setPluginPipeline(
    () => {
      store.state.tables.item[0].name = 'handler edit';
      throw new Error('reject');
    },
    ({ operation }) => operation === 'update',
  );
  await assert.rejects(
    store.transact(
      () => {
        store.createRecord('items', { itemid: 'two' });
        store.updateRecord('items', 'one', { name: 'attempt' });
      },
      { incremental: true },
    ),
    /reject/,
  );
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(await readStateFile(file), before);
});

// @test-kind contract+unproven: persistence is local; plugin and secondary operation behavior have no native capture.
test('a representation read observer promotes before arbitrary row mutations', async (t) => {
  const { store, file } = await workspace(t),
    before = store.snapshot();
  store.setPluginPipeline(
    () => {
      store.state.tables.item[0].name = 'observer edit';
      throw new Error('observer reject');
    },
    ({ operation }) => operation === 'retrieve',
  );
  await assert.rejects(
    store.transact(
      () => {
        store.updateRecord('items', 'one', { name: 'attempt' });
        return store.get('items', 'one');
      },
      { incremental: true },
    ),
    /observer reject/,
  );
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(await readStateFile(file), before);
});

test(
  'an atomic external replacement during append is preserved and cannot be adopted by a retry',
  {
    skip:
      process.platform === 'win32'
        ? 'Windows refuses replacement of the open write descriptor; exercised on POSIX'
        : false,
  },
  async (t) => {
    const { file, store } = await workspace(t),
      before = store.snapshot();
    const external = seed();
    external.tables.item[0].name = 'external editor';
    await fs.writeFile(file + '.external', JSON.stringify(external));
    const append = store.storage.appendChanges.bind(store.storage);
    store.storage.appendChanges = (entries) =>
      append(
        (async function* () {
          yield* entries;
          await fs.rename(file + '.external', file);
        })(),
      );
    await assert.rejects(store.update('items', 'one', { name: 'attempt' }), { code: 'StateConflict' });
    assert.deepEqual(store.snapshot(), before);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), external);
    store.storage.appendChanges = append;
    await assert.rejects(store.update('items', 'one', { name: 'retry' }), { code: 'StateConflict' });
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), external);
  },
);

test('a failed partially flushed append restores its committed prefix and permits a clean retry', async (t) => {
  const { file, store } = await workspace(t),
    before = store.snapshot(),
    digest = store.persistedDigest;
  const append = store.storage.appendChanges.bind(store.storage);
  store.storage.appendChanges = (entries) =>
    append(
      (async function* () {
        for await (const entry of entries)
          yield entry.row ? { ...entry, row: { ...entry.row, padding: 'x'.repeat(100000) } } : entry;
        throw new Error('Synthetic append failure after flush');
      })(),
    );
  await assert.rejects(store.update('items', 'one', { name: 'failed' }), /after flush/);
  assert.deepEqual(store.snapshot(), before);
  assert.equal(await hashStateFile(file), digest);
  store.storage.appendChanges = append;
  await store.update('items', 'one', { name: 'retry' });
  assert.deepEqual(await readStateFile(file), store.snapshot());
  assert.equal(await hashStateFile(file), store.persistedDigest);
});

for (const primary of [new Error('Invented write failure'), null])
  test(`save retains both write and lock cleanup failures (${primary === null ? 'null' : 'Error'})`, async (t) => {
    const { file, store } = await workspace(t);
    const before = await fs.readFile(file, 'utf8');
    store.storage.assertUnchanged = async () => {
      // This owned directory makes the cleanup read fail without touching another writer's lock.
      await fs.rm(`${file}.lock`);
      await fs.mkdir(`${file}.lock`);
      throw primary;
    };
    await assert.rejects(store.save(), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, primary);
      assert.equal(error.errors[0], primary);
      assert.ok(error.errors[1] instanceof Error);
      assert.equal(error.persistenceFailure, true);
      return true;
    });
    assert.equal(await fs.readFile(file, 'utf8'), before);
  });
