// @test-kind contract: the text, chunk boundaries and digests of persisted state are Paqvilo's own format
// jsonChunks (state-stream.mjs) streams state for checkpoints, journals and digests. Persisted digests and journal
// fragments depend on its exact text and chunk boundaries, so they stay JSON.stringify-compatible at any depth.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  differsFromFingerprint,
  jsonChunks,
  jsonFragmentRecords,
  stateDigest,
  stateFingerprint,
  writeJsonStream,
} from '../lib/state-stream.mjs';
import { StateStorage, readStateFile } from '../lib/state-storage.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const CHUNK = 65536;

test('streamed hooks receive native keys once, omit unsupported results and snapshot array length', () => {
  const make = () => {
    const callable = () => {};
    callable.toJSON = (key) => 'callable:' + key;
    const array = [
      {
        toJSON(key) {
          array.push('not visited');
          return key;
        },
      },
      'second',
    ];
    return {
      rootKey: { toJSON: (key) => key },
      missing: { toJSON: () => undefined },
      list: [{ toJSON: (key) => key }, { toJSON: () => undefined }],
      callable,
      array,
    };
  };
  assert.equal([...jsonChunks(make())].join(''), JSON.stringify(make()));
  for (const value of [undefined, () => {}, Symbol('omitted'), { toJSON: () => undefined }])
    assert.equal([...jsonChunks(value)].join(''), '');
  let reads = 0;
  const child = Object.defineProperty({}, 'toJSON', {
    get() {
      reads++;
      return (key) => key;
    },
  });
  assert.equal([...jsonChunks({ child })].join(''), '{"child":"child"}');
  assert.equal(reads, 1);
  assert.equal([...jsonChunks({ child }, { sortKeys: true })].join(''), '{"child":"child"}');
  assert.equal(reads, 2);
});

test('streamed boxed primitives retain native coercion and BigInt errors', () => {
  const number = new Number(1),
    string = new String('first'),
    boolean = new Boolean(true);
  number.valueOf = () => 7;
  string.toString = () => 'second';
  boolean.valueOf = () => false;
  const value = { number, string, boolean };
  assert.equal([...jsonChunks(value)].join(''), JSON.stringify(value));
  for (const item of [Object(1n), Object.assign(new Number(1), { [Symbol.toPrimitive]: () => 1n })]) {
    assert.throws(() => JSON.stringify(item), TypeError);
    assert.throws(() => [...jsonChunks(item)], TypeError);
  }
});

test('canonical digest encoding sorts scalar records and nested sections without changing ordinary JSON bytes', () => {
  const state = { z: [{ 2: 'two', 10: 'ten', z: false, a: 'Δ', skipped: undefined }], a: { z: null, a: 1 } };
  const canonical = '{"a":{"a":1,"z":null},"z":[{"10":"ten","2":"two","a":"Δ","z":false}]}';
  assert.equal([...jsonChunks(state, { sortKeys: true })].join(''), canonical);
  assert.equal([...jsonChunks(state)].join(''), JSON.stringify(state));
});

test('raw exact JSON scalars retain their numeric bytes in ordinary and canonical state encoding', () => {
  const raw = JSON.rawJSON('12345678901234567890.1234');
  const value = { z: raw, a: [raw] };
  assert.equal([...jsonChunks(value)].join(''), JSON.stringify(value));
  assert.equal(
    [...jsonChunks(value, { sortKeys: true })].join(''),
    '{"a":[12345678901234567890.1234],"z":12345678901234567890.1234}',
  );
});

test('bounded record leaves retain scalar encoding, getters, aliases and chunk limits', () => {
  let reads = 0;
  const guarded = {
    get value() {
      reads++;
      return 'read once';
    },
  };
  const shared = { __proto__: null, text: '"\\\nΔ 日本語', quantity: -0, missing: undefined, nan: NaN };
  Object.defineProperty(shared, '__proto__', { enumerable: true, value: 'ordinary column' });
  const rows = Array.from({ length: 3000 }, (_, i) => ({ id: String(i), ...shared }));
  const value = { rows, guarded, shared, again: shared, huge: { text: 'x'.repeat(3 * CHUNK) } };
  const expected = JSON.stringify(value);
  reads = 0;
  const chunks = [...jsonChunks(value)];
  assert.equal(chunks.join(''), expected);
  assert.equal(reads, 1);
  for (const chunk of chunks.slice(0, -1))
    assert.ok(chunk.length >= CHUNK && (chunk.length < CHUNK + 200 || chunk.endsWith('x'.repeat(3 * CHUNK) + '"')));
  assert.throws(() => [...jsonChunks({ value: 1n })], TypeError);
});

test('canonical scalar shape reuse retains omissions, property identity, rotations and independent encoders', () => {
  const rows = Array.from({ length: 6000 }, (_, index) => {
    const row = Object.create(index % 2 ? null : Object.prototype);
    for (const [name, value] of [
      ['z', index],
      ['a', 'Δ " \\'],
      ['shape' + (index % 23), index % 3 ? null : false],
      ['omitted', undefined],
    ])
      Object.defineProperty(row, name, { value, enumerable: true });
    Object.defineProperty(row, '__proto__', { value: 'an ordinary scalar', enumerable: true });
    return row;
  });
  const canonical = (value) =>
    Array.isArray(value)
      ? '[' + value.map(canonical).join(',') + ']'
      : value && typeof value === 'object'
        ? '{' +
          Object.keys(value)
            .sort()
            .filter((key) => value[key] !== undefined)
            .map((key) => JSON.stringify(key) + ':' + canonical(value[key]))
            .join(',') +
          '}'
        : JSON.stringify(value);
  const other = rows.map((row) => ({ a: 'Another encoder', z: row.z }));
  const left = jsonChunks(rows, { sortKeys: true }),
    right = jsonChunks(other, { sortKeys: true });
  const output = ['', ''];
  while (true) {
    const a = left.next(),
      b = right.next();
    if (!a.done) output[0] += a.value;
    if (!b.done) output[1] += b.value;
    if (a.done && b.done) break;
  }
  assert.equal(output[0], canonical(rows));
  assert.equal(output[1], canonical(other));
  let reads = 0;
  const guarded = {
    get a() {
      reads++;
      return 'one read';
    },
    z: 1,
  };
  assert.equal([...jsonChunks([guarded], { sortKeys: true })].join(''), '[{"a":"one read","z":1}]');
  assert.equal(reads, 1);
});

test('canonical scalar scratch storage does not invoke inherited numeric array setters', () => {
  const previous = Object.getOwnPropertyDescriptor(Array.prototype, '0');
  let writes = 0,
    actual = '';
  try {
    Object.defineProperty(Array.prototype, '0', {
      configurable: true,
      set() {
        writes++;
      },
    });
    for (const text of jsonChunks({ z: 'last', a: 'first' }, { sortKeys: true })) actual += text;
  } finally {
    if (previous) Object.defineProperty(Array.prototype, '0', previous);
    else delete Array.prototype[0];
  }
  assert.equal(actual, '{"a":"first","z":"last"}');
  assert.equal(writes, 0);
});

test('wide ordinary text encodes as one bounded leaf and escape-heavy leaves fall back without byte changes', () => {
  const row = Object.fromEntries(
    Array.from({ length: 257 }, (_, i) => [
      'field' + String(i).padStart(3, '0'),
      '11111111-1111-4111-8111-111111111111',
    ]),
  );
  const stringify = JSON.stringify,
    expected = stringify([row]);
  let leaves = 0;
  try {
    JSON.stringify = (value, ...args) => {
      if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 257) leaves++;
      return stringify(value, ...args);
    };
    for (const sortKeys of [false, true]) assert.equal([...jsonChunks([row], { sortKeys })].join(''), expected);
  } finally {
    JSON.stringify = stringify;
  }
  assert.equal(leaves, 2, 'Both encoders use one native leaf instead of a token per field.');
  const escaped = { a: '\u0000'.repeat(5000), z: 'after escaped value' };
  for (const sortKeys of [false, true])
    assert.equal([...jsonChunks(escaped, { sortKeys })].join(''), stringify(escaped));
});

test('streamed state text equals JSON.stringify and splits after the token that reaches 64 KiB', () => {
  const row = (n) => ({
    id: `row-${n}`,
    name: 'Invented "quoted" \\ name \nሴ😀',
    amount: n / 3,
    flags: [true, false, null, undefined, () => n, Symbol('skipped'), new Number(n), new String('boxed')],
    skipped: undefined,
    method() {},
    created: new Date(n),
    custom: { toJSON: () => ({ restored: [n, undefined] }) },
    toJSON: n % 2 ? 'an ordinary column named toJSON' : undefined,
  });
  const state = { tables: { item: Array.from({ length: 3000 }, (_, n) => row(n)) }, long: 'x'.repeat(3 * CHUNK) };
  state.tables.item[5] = [, 1, , 2]; // eslint-disable-line no-sparse-arrays -- holes serialize as null
  const chunks = [...jsonChunks(state)];
  assert.equal(chunks.join(''), JSON.stringify(state));
  assert.ok(chunks.length > 3);
  // Every chunk but the last stops at the first token that reaches the limit; the long string is a single token.
  assert.equal(chunks.filter((chunk) => chunk.length > 3 * CHUNK).length, 1);
  for (const chunk of chunks.slice(0, -1))
    assert.ok(chunk.length >= CHUNK && (chunk.length < CHUNK + 200 || chunk.endsWith('x'.repeat(3 * CHUNK) + '"')));
  for (const scalar of [null, 1, 'text', false, new Date(0)])
    assert.deepEqual([...jsonChunks(scalar)], [JSON.stringify(scalar)]);
});

test('a chunk ends on the exact member token that crosses the boundary, before the next value', () => {
  const key = 'z"😀';
  for (const sortKeys of [false, true]) {
    for (const end of [',', ',' + JSON.stringify(key), ',' + JSON.stringify(key) + ':']) {
      const text = 'x'.repeat(CHUNK - '{"a":""'.length - end.length);
      const prefix = '{"a":' + JSON.stringify(text) + end;
      const state = { a: text, [key]: [1] };
      assert.equal(prefix.length, CHUNK);
      assert.deepEqual([...jsonChunks(state, { sortKeys })], [prefix, JSON.stringify(state).slice(CHUNK)]);
    }
    const text = 'x'.repeat(CHUNK - '["",'.length);
    let reads = 0;
    const items = [text, { toJSON: () => ++reads }];
    const chunks = jsonChunks(items, { sortKeys });
    assert.equal(chunks.next().value, '[' + JSON.stringify(text) + ',');
    assert.equal(reads, 0);
    assert.deepEqual([...chunks], ['1]']);
    assert.equal(reads, 1);
  }
});

test('streamed state handles nesting deeper than the call stack and still rejects cycles', () => {
  let deep = 'leaf';
  for (let depth = 0; depth < 50_000; depth++) deep = depth % 2 ? [deep] : { child: deep };
  assert.equal([...jsonChunks(deep)].join(''), '[{"child":'.repeat(25_000) + '"leaf"' + '}]'.repeat(25_000));
  const shared = { reused: true };
  assert.equal([...jsonChunks([shared, { again: shared }])].join(''), '[{"reused":true},{"again":{"reused":true}}]');
  const cycle = { rows: [] };
  cycle.rows.push({ parent: cycle });
  assert.throws(() => [...jsonChunks(cycle)], { name: 'TypeError', message: 'Cannot persist circular state' });
});

/** Runs `action` and answers how many requests it made to the file system. */
async function fileRequests(action) {
  let requests = 0;
  const hook = createHook({
    init: (_id, type) => {
      if (type === 'FSREQPROMISE') requests += 1;
    },
  }).enable();
  try {
    await action();
  } finally {
    hook.disable();
  }
  return requests;
}

// @test-kind contract: a state file is written in large blocks, because every write waits for the thread pool; its bytes, digest and length stay those of the encoded state
test('a state file is written in blocks of at least 512 KiB with the bytes, digest and length of its text', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-state-blocks-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const block = 512 * 1024,
    state = { rows: Array.from({ length: 12_000 }, (_, n) => ({ x_name: `Zoë ${n}`, x_note: 'payload '.repeat(24) })) },
    text = JSON.stringify(state) + '\n',
    size = Buffer.byteLength(text);
  const file = path.join(directory, 'state.json');
  let written;
  // A state of a few bytes takes one write; what else its file needs (it is opened and synced) is the same for every state.
  const others = (await fileRequests(() => writeJsonStream(path.join(directory, 'small.json'), {}))) - 1;
  assert.ok(others > 0);
  const writes = (await fileRequests(async () => (written = await writeJsonStream(file, state)))) - others;
  assert.deepEqual(written, { bytes: size, digest: createHash('sha256').update(text).digest('hex') });
  assert.equal(await fs.readFile(file, 'utf8'), text);
  assert.ok(size > 4 * block && writes <= Math.ceil(size / block), `${writes} writes of ${size} bytes`);

  // A caller that only asks whether the state reaches a size gets no more than the chunk that reached it.
  const probe = path.join(directory, 'probe.json');
  const stopped = await writeJsonStream(probe, state, { stopAtBytes: 100_000 });
  assert.equal(stopped.thresholdReached, true);
  assert.ok(stopped.bytes >= 100_000 && stopped.bytes < 100_000 + 2 * CHUNK, String(stopped.bytes));
  assert.ok(text.startsWith(await fs.readFile(probe, 'utf8')));
  assert.equal((await fs.stat(probe)).size, stopped.bytes);
});

// @test-kind contract: a state file holds all of the encoded state, also when the system takes a block in parts
test('a state file is complete when a write takes less than it was given', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-state-blocks-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { open } = fs;
  const replaced = t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args),
      { write } = handle;
    handle.write = (buffer, offset, length) => write.call(handle, buffer, offset, Math.min(length, 100_000));
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  const state = {
      rows: Array.from({ length: 4000 }, (_, n) => ({ x_name: `Zoë ${n}`, x_note: 'payload '.repeat(24) })),
    },
    text = JSON.stringify(state) + '\n',
    file = path.join(directory, 'state.json');
  const { bytes, digest } = await writeJsonStream(file, state);
  assert.equal(await fs.readFile(file, 'utf8'), text);
  assert.deepEqual([bytes, digest], [Buffer.byteLength(text), createHash('sha256').update(text).digest('hex')]);
});

// @test-kind contract: a start-up stage is compared with a digest of Paqvilo's own canonical text; the comparison answers as two whole digests do
test('a fingerprint comparison answers as two whole digests do', () => {
  const rows = (count, last) =>
    Array.from({ length: count }, (_, n) => ({ x_name: `Zoë ${n}`, x_note: n === count - 1 ? last : 'payload' }));
  const states = [
    {},
    { tables: { widget: [{ widgetid: 'one', name: 'Original' }] }, settings: { a: 1, b: [1, 2] } },
    { settings: { b: [1, 2], a: 1 }, tables: { widget: [{ name: 'Original', widgetid: 'one' }] } },
    { tables: { widget: [{ widgetid: 'one', name: 'Changed!' }] }, settings: { a: 1, b: [1, 2] } },
    { tables: { widget: [{ widgetid: 'one', name: 'Original' }] }, settings: { a: 1, b: [1, 2], c: null } },
    { tables: { widget: [{ widgetid: 'one', name: 'Original', gone: undefined }] }, settings: { a: 1, b: [1, 2] } },
    { tables: { widget: [] } },
    // Texts of several chunks: equal, of the same length with another last row, and longer.
    { rows: rows(6000, 'payload') },
    { rows: rows(6000, 'PAYLOAD') },
    { rows: rows(6001, 'payload') },
  ];
  for (const options of [{ sortKeys: true }, undefined])
    for (const recorded of states) {
      const fingerprint = stateFingerprint(recorded, options),
        text = [...jsonChunks(recorded, options)].join('');
      assert.deepEqual(fingerprint, { digest: stateDigest(recorded, options), length: text.length });
      for (const state of states)
        assert.equal(
          differsFromFingerprint(state, fingerprint, options),
          stateDigest(state, options) !== fingerprint.digest,
          `${JSON.stringify(state).slice(0, 80)} against ${text.slice(0, 80)}`,
        );
    }
  assert.ok([...jsonChunks(states.at(-1))].length > 2);
  // Key order alone is no difference for the canonical text, and is one for the ordinary text.
  assert.equal(
    differsFromFingerprint(states[2], stateFingerprint(states[1], { sortKeys: true }), { sortKeys: true }),
    false,
  );
  assert.equal(differsFromFingerprint(states[2], stateFingerprint(states[1])), true);
  // The fingerprint no state has differs from every state, also from one without text.
  for (const state of [{}, undefined, states[1]])
    assert.equal(differsFromFingerprint(state, { digest: '', length: -1 }, { sortKeys: true }), true);
});

// @test-kind contract: the comparison with a shorter recorded text ends with the chunk that passes its length; the save of the changed stage reads the rest
test('a fingerprint comparison reads no further than the length of the recorded text', () => {
  let reads = 0;
  const state = () => ({
    rows: [
      ...Array.from({ length: 3000 }, (_, n) => ({ x_name: `row ${n}`, x_note: 'payload '.repeat(8) })),
      {
        toJSON() {
          reads++;
          return { last: true };
        },
      },
    ],
  });
  const small = stateFingerprint({ tables: {} }, { sortKeys: true });
  assert.equal(differsFromFingerprint(state(), small, { sortKeys: true }), true);
  assert.equal(reads, 0);
  // A recorded text at least as long is compared whole, as the digests are.
  const whole = stateFingerprint(state(), { sortKeys: true });
  assert.equal(reads, 1);
  assert.equal(differsFromFingerprint(state(), whole, { sortKeys: true }), false);
  assert.equal(reads, 2);
  assert.equal(stateDigest(state(), { sortKeys: true }), whole.digest);
});

// The lines of a journal that holds `state` as one checkpoint transaction, each hashed and counted on its own.
function journalLines(state) {
  const lines = ['{"$paqvilo":"mirage-state-journal-v3"}\n', '{"op":"begin"}\n'];
  const entry = (value) => {
    const chunks = [...jsonChunks(value)];
    if (chunks.length === 1) return lines.push(chunks[0] + '\n');
    lines.push('{"op":"fragments","encoding":"records"}\n');
    for (const record of jsonFragmentRecords(value)) lines.push(record + '\n');
    lines.push('{"op":"end-fragments"}\n');
  };
  for (const [key, value] of Object.entries(state)) if (key !== 'tables') entry({ op: 'section', key, value });
  for (const [table, rows] of Object.entries(state.tables)) {
    entry({ op: 'table', table });
    rows.forEach((row, index) => entry({ op: 'insert', table, index, row }));
  }
  const hash = createHash('sha256');
  let bytes = 0;
  for (const line of lines) {
    hash.update(line);
    bytes += Buffer.byteLength(line);
  }
  const commit = JSON.stringify({ op: 'commit', digest: hash.copy().digest('hex') }) + '\n';
  hash.update(commit);
  return {
    content: Buffer.concat([...lines, commit].map((line) => Buffer.from(line))),
    digest: hash.digest('hex'),
    bytes: bytes + Buffer.byteLength(commit),
  };
}

const journalState = () => ({
  version: 1,
  settings: { permissionMode: 'enforce', 'ключ 😀': 'Zoë \ud83d lone', quote: '"\\\n\u2028' },
  // A section of several chunks is written as fragment records, and a text over their budget as raw lines.
  mappings: Object.fromEntries(
    Array.from({ length: 400 }, (_, n) => [
      `x_table${n}`,
      { entitySet: `x_table${n}s`, fields: { x_name: { type: 'nvarchar' } } },
    ]),
  ),
  presets: { long: '😀é'.repeat(600_000) },
  tables: {
    x_empty: [],
    x_widget: Array.from({ length: 9000 }, (_, n) => ({
      x_widgetid: `w${n}`,
      x_name: n % 7 ? `Zoë ${n} 😀` : 'half \ud83d',
      x_owner: { id: `u${n % 5}`, logical_name: 'systemuser' },
      x_note: n % 11 ? 'payload '.repeat(12) : null,
      x_missing: undefined,
    })),
    x_wide: [{ x_wideid: 'w', x_text: 'wide '.repeat(30_000) }],
  },
  rowVersion: 9001,
});

// @test-kind contract: a journal's bytes, length and commit digest are Paqvilo's own format: those of its lines, each hashed and counted on its own
test('a checkpoint journal has the bytes, length and digest of its lines hashed one by one and reads back whole', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-journal-blocks-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const state = journalState(),
    expected = journalLines(state),
    file = path.join(directory, 'state.json');
  const prepared = await new StateStorage(file, { journalThresholdBytes: 0 }).prepareCheckpoint(file, state);
  assert.equal(prepared.journal, true);
  const content = await fs.readFile(file);
  assert.equal(content.equals(expected.content), true);
  assert.deepEqual(
    [prepared.digest, prepared.committedBytes, prepared.hash.copy().digest('hex')],
    [expected.digest, expected.bytes, expected.digest],
  );
  assert.equal(createHash('sha256').update(content).digest('hex'), expected.digest);
  assert.ok(expected.bytes > 4 * 512 * 1024);
  assert.deepEqual(await readStateFile(file), JSON.parse(JSON.stringify(state)));
});

// @test-kind contract: a journal transaction is written in large blocks, because every write waits for the thread pool
test('a checkpoint journal is written in blocks of 512 KiB characters', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-journal-blocks-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const block = 512 * 1024,
    state = journalState(),
    checkpoint = (name, value) =>
      new StateStorage(path.join(directory, name), { journalThresholdBytes: 0 }).prepareCheckpoint(
        path.join(directory, name),
        value,
      );
  // A journal of a few bytes takes one write; what else its file needs is the same for every state.
  const others = (await fileRequests(() => checkpoint('small.json', { tables: {} }))) - 1;
  assert.ok(others > 0);
  let prepared;
  const writes = (await fileRequests(async () => (prepared = await checkpoint('state.json', state)))) - others;
  const size = prepared.committedBytes;
  // A block of 512 KiB characters holds more bytes than that, and the system takes such a block in two writes.
  assert.ok(size > 4 * block && writes <= 2 * Math.ceil(size / block), `${writes} writes of ${size} bytes`);
});

// @test-kind contract: an appended transaction continues the journal's digest and length; one that would pass the journal's limit leaves the file as it was
test('an appended transaction continues the digest of the journal and an oversized one leaves the file as it was', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-journal-blocks-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json'),
    state = { version: 1, tables: { x_widget: [{ x_widgetid: 'w0', x_name: 'Zoë 😀' }] }, rowVersion: 1 },
    storage = new StateStorage(file, { journalThresholdBytes: 0 });
  await storage.checkpointCommitted(await storage.prepareCheckpoint(file, state));
  const rows = Array.from({ length: 6000 }, (_, n) => ({
    x_widgetid: `n${n}`,
    x_name: `Zoë ${n} 😀`,
    x_note: 'payload '.repeat(12),
  }));
  const entries = rows.map((row, n) => ({ op: 'insert', table: 'x_widget', index: n + 1, row }));
  const before = await fs.readFile(file);
  state.tables.x_widget.push(...rows);
  assert.equal(await storage.appendChanges(entries, { state }), true);
  // The lines of the transaction, hashed one by one after the bytes the file held.
  const hash = createHash('sha256').update(before),
    lines = ['{"op":"begin"}\n', ...entries.map((entry) => JSON.stringify(entry) + '\n')];
  for (const line of lines) hash.update(line);
  const commit = JSON.stringify({ op: 'commit', digest: hash.copy().digest('hex') }) + '\n';
  hash.update(commit);
  const content = await fs.readFile(file);
  assert.equal(content.equals(Buffer.concat([before, ...[...lines, commit].map((line) => Buffer.from(line))])), true);
  assert.deepEqual([storage.digest, storage.committedBytes], [hash.digest('hex'), content.length]);
  assert.ok(content.length - before.length > 512 * 1024);
  assert.deepEqual(await readStateFile(file), state);
  // The journal may take as many bytes again as its checkpoint, and at least 16 MiB.
  const wide = {
    op: 'insert',
    table: 'x_widget',
    index: 0,
    row: { x_widgetid: 'wide', x_text: 'w'.repeat(17 * 1024 * 1024) },
  };
  assert.equal(await storage.appendChanges([wide], { state }), false);
  assert.equal((await fs.readFile(file)).equals(content), true);
  assert.deepEqual(
    [storage.digest, storage.committedBytes],
    [createHash('sha256').update(content).digest('hex'), content.length],
  );
});

// The lines an appended transaction of single-line entries writes after `before`, with its commit line and digest.
function appendedLines(before, entries) {
  const hash = createHash('sha256').update(before),
    lines = ['{"op":"begin"}\n', ...entries.map((entry) => JSON.stringify(entry) + '\n')];
  for (const line of lines) hash.update(line);
  const commit = JSON.stringify({ op: 'commit', digest: hash.copy().digest('hex') }) + '\n';
  hash.update(commit);
  return { lines, commit, digest: hash.digest('hex'), text: lines.join('') + commit };
}
// Insert entries whose lines, after the begin line, take `characters` characters in all: rows of one size and a last
// one that takes what is left. `unit` is the character the texts are made of. A list of lengths makes entries whose
// lines reach each length in turn, counted from the one before.
function entriesOf(characters, unit = 'a', first = 1) {
  if (Array.isArray(characters)) {
    const entries = [];
    for (const [at, length] of characters.entries())
      entries.push(...entriesOf(at ? length + '{"op":"begin"}\n'.length : length, unit, first + entries.length));
    return entries;
  }
  const entry = (n, length) => ({
    op: 'insert',
    table: 'x_widget',
    index: first + n,
    row: { x_widgetid: `n${String(first + n).padStart(4, '0')}`, x_text: unit.repeat(length) },
  });
  const lineOf = (n, length) => JSON.stringify(entry(n, length)).length + 1;
  const entries = [];
  let left = characters - '{"op":"begin"}\n'.length;
  for (let n = 0; left > 0; n++) {
    // A line of 8,000 characters, unless what is left after it would not hold a line of its own.
    const empty = lineOf(n, 0),
      length = left - 8000 >= lineOf(n + 1, 0) ? 8000 - empty : left - empty;
    assert.ok(length >= 0, `${characters} characters leave ${left} for a last line`);
    entries.push(entry(n, length));
    left -= lineOf(n, length);
  }
  assert.equal(left, 0);
  return entries;
}
// The blocks a file handle of the storage is given, as their lengths in characters, and a write that fails on request.
function observedWrites(t, { failAt = () => false } = {}) {
  const blocks = [];
  const { open } = fs;
  const replaced = t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args),
      { write } = handle;
    handle.write = (buffer, offset, ...rest) => {
      if (offset === 0) blocks.push(buffer.toString('utf8').length);
      if (failAt(blocks.length))
        return Promise.reject(Object.assign(new Error('Injected write failure'), { code: 'EIO' }));
      return write.call(handle, buffer, offset, ...rest);
    };
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  return blocks;
}
const BLOCK = 512 * 1024,
  COMMIT = JSON.stringify({ op: 'commit', digest: '0'.repeat(64) }).length + 1;
async function journalOf(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-journal-blocks-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json'),
    state = { version: 1, tables: { x_widget: [{ x_widgetid: 'w0', x_name: 'Zoë 😀' }] }, rowVersion: 1 },
    storage = new StateStorage(file, { journalThresholdBytes: 0 });
  await storage.checkpointCommitted(await storage.prepareCheckpoint(file, state));
  return { file, state, storage };
}

// @test-kind contract: a journal transaction is written in blocks of 512 KiB characters, each given to the file when the collected lines reach that length; the bytes, digest and length of the journal are those of its lines wherever a block ends
for (const [name, characters, blocks] of [
  ['its lines end one character before a block', BLOCK - 1, [BLOCK - 1 + COMMIT]],
  ['its lines end exactly at a block', BLOCK, [BLOCK, COMMIT]],
  ['its lines end one character after a block', BLOCK + 1, [BLOCK + 1, COMMIT]],
  ['its commit line ends one character before a block', BLOCK - COMMIT - 1, [BLOCK - 1]],
  ['its commit line ends exactly at a block', BLOCK - COMMIT, [BLOCK]],
  ['its commit line ends one character after a block', BLOCK - COMMIT + 1, [BLOCK + 1]],
  ['its lines end exactly at a block, twice', [BLOCK, BLOCK], [BLOCK, BLOCK, COMMIT]],
])
  for (const unit of ['a', 'é'])
    test(`an appended transaction is whole when ${name} (texts of "${unit}")`, async (t) => {
      const { file, state, storage } = await journalOf(t);
      const entries = entriesOf(characters, unit),
        before = await fs.readFile(file);
      const expected = appendedLines(before, entries);
      assert.equal(expected.text.length, [characters].flat().reduce((sum, length) => sum + length, 0) + COMMIT);
      state.tables.x_widget.push(...entries.map((entry) => entry.row));
      const written = observedWrites(t);
      assert.equal(await storage.appendChanges(entries, { state }), true);
      assert.deepEqual(written, blocks, 'the blocks, in characters');
      const content = await fs.readFile(file);
      assert.equal(content.equals(Buffer.concat([before, Buffer.from(expected.text)])), true);
      assert.deepEqual([storage.digest, storage.committedBytes], [expected.digest, content.length]);
      assert.deepEqual(await readStateFile(file), state);
      // The next transaction continues the digest and the length.
      const more = [{ op: 'insert', table: 'x_widget', index: state.tables.x_widget.length, row: { x_widgetid: 'z' } }],
        next = appendedLines(content, more);
      state.tables.x_widget.push(more[0].row);
      assert.equal(await storage.appendChanges(more, { state }), true);
      assert.equal((await fs.readFile(file)).equals(Buffer.concat([content, Buffer.from(next.text)])), true);
      assert.deepEqual([storage.digest, storage.committedBytes], [next.digest, content.length + next.text.length]);
      assert.deepEqual(await readStateFile(file), state);
    });

// @test-kind contract: an appended transaction whose write fails is taken back: the journal keeps its bytes, digest and length, and the next transaction is appended to them
for (const [name, characters, failing] of [
  ['its first block', BLOCK + 4000, 1],
  ['its second block', 2 * BLOCK + 4000, 2],
  ['its commit line, a block of its own', BLOCK, 2],
  ['its only block', 4000, 1],
])
  test(`an appended transaction that fails in ${name} leaves the journal as it was`, async (t) => {
    const { file, state, storage } = await journalOf(t);
    const entries = entriesOf(characters),
      before = await fs.readFile(file),
      was = [storage.digest, storage.committedBytes];
    let fail = true;
    const written = observedWrites(t, { failAt: (block) => fail && block === failing });
    await assert.rejects(storage.appendChanges(entries, { state: structuredClone(state) }), {
      message: 'Injected write failure',
      code: 'EIO',
    });
    assert.equal(written.length, failing, 'no block follows the one that failed');
    assert.equal((await fs.readFile(file)).equals(before), true);
    assert.deepEqual([storage.digest, storage.committedBytes], was);
    assert.deepEqual(await readStateFile(file), state);
    // The same transaction is appended whole once the file takes writes again.
    fail = false;
    const expected = appendedLines(before, entries);
    state.tables.x_widget.push(...entries.map((entry) => entry.row));
    assert.equal(await storage.appendChanges(entries, { state }), true);
    const content = await fs.readFile(file);
    assert.equal(content.equals(Buffer.concat([before, Buffer.from(expected.text)])), true);
    assert.deepEqual([storage.digest, storage.committedBytes], [expected.digest, content.length]);
    assert.deepEqual(await readStateFile(file), state);
  });
