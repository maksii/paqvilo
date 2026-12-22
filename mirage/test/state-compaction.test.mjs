// @test-kind contract: Paqvilo's own state file (docs/state-storage.md): when the journal is rewritten, and what ends a rewrite
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { readStateFile, StateStorage } from '../lib/state-storage.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const MIB = 1024 * 1024;
const NEVER = 2 ** 31 - 1;

async function opened(t, { state, compactionIdleMs }) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-compaction-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');
  const store = await new DataStore({
    file,
    state,
    persistence: { journalThresholdBytes: 0, compactionIdleMs },
  }).init();
  ownedFixture(t).add(() => store.close());
  return { root, file, store };
}
const itemState = (items = [{ itemid: 'a' }]) => {
  const state = emptyState();
  state.mappings.item = { logicalName: 'item', entitySet: 'items', idColumn: 'itemid', fields: {} };
  state.tables.item = items;
  return state;
};
const write = (store, body) =>
  store.transact(
    () => {
      store.state.tables.item[0].body = body;
    },
    { tracked: true },
  );
const size = async (file) => (await fs.stat(file)).size;

/** Runs `inside` at the start of the next compaction's rewrite, before it writes anything. */
function duringCompaction(store, inside) {
  const { storage } = store,
    prepare = storage.prepareCheckpoint;
  const { promise, resolve } = Promise.withResolvers();
  storage.prepareCheckpoint = async function (temp, state, options) {
    if (!options?.signal) return prepare.call(this, temp, state, options);
    storage.prepareCheckpoint = prepare;
    resolve(options.signal);
    await inside(options.signal);
    return prepare.call(this, temp, state, options);
  };
  return promise;
}
const aborted = (signal) =>
  signal.aborted ? undefined : new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
/** Resolves when `store` has rewritten its checkpoint in an idle moment. */
async function compacted(store) {
  while (!store.lastCompaction) await new Promise((resolve) => setTimeout(resolve, 5));
}

test('a journal that grew is rewritten in an idle moment, and the file holds the same state', async (t) => {
  const { file, store } = await opened(t, { state: itemState(), compactionIdleMs: 0 });
  const small = await size(file);
  for (let round = 0; round < 3; round++) await write(store, String(round).repeat(3 * MIB));
  await compacted(store);
  assert.ok((await size(file)) < small + 4 * MIB, 'only the last value of the row is left');
  assert.deepEqual(store.lastSave.mode, 'journal', 'a rewrite is not reported as a save');
  assert.deepEqual(await readStateFile(file), store.snapshot());
  await write(store, 'after');
  assert.deepEqual(await readStateFile(file), store.snapshot());
});

test('a small journal is left alone', async (t) => {
  const { store } = await opened(t, { state: itemState(), compactionIdleMs: 0 });
  await write(store, 'one');
  assert.equal(store.storage.compactionDue, false);
});

test('a transaction requested during a rewrite ends it, commits, and the rewrite runs later', async (t) => {
  const { root, file, store } = await opened(t, { state: itemState(), compactionIdleMs: 0 });
  const started = duringCompaction(store, aborted);
  await write(store, 'x'.repeat(9 * MIB));
  await started;
  await write(store, 'requested meanwhile');
  assert.equal(store.lastSave.mode, 'journal');
  await compacted(store);
  assert.equal(store.compactionError ?? null, null);
  assert.ok((await size(file)) < MIB);
  assert.deepEqual(await readStateFile(file), store.snapshot());
  assert.deepEqual(await fs.readdir(root), ['state.json']);
});

test('stopping waits for a rewrite in progress, leaves no file behind and starts no other', async (t) => {
  const { root, file, store } = await opened(t, { state: itemState(), compactionIdleMs: 0 });
  const started = duringCompaction(store, aborted);
  await write(store, 'x'.repeat(9 * MIB));
  await started;
  await store.stopCompaction();
  assert.deepEqual(await fs.readdir(root), ['state.json']);
  const bytes = await size(file);
  await write(store, 'last');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok((await size(file)) > bytes);
  assert.equal(store.lastCompaction, undefined);
  assert.deepEqual(await readStateFile(file), store.snapshot());
});

test('a rewrite that fails leaves the journal as it is and the next write works', async (t) => {
  const { root, file, store } = await opened(t, { state: itemState(), compactionIdleMs: 0 });
  const failure = new Error('the disk is full');
  const started = duringCompaction(store, () => {
    throw failure;
  });
  await write(store, 'x'.repeat(9 * MIB));
  await started;
  while (!store.compactionError) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.compactionError, failure);
  await store.stopCompaction();
  assert.deepEqual(await readStateFile(file), store.snapshot());
  await write(store, 'next');
  assert.equal(store.lastSave.mode, 'journal');
  assert.deepEqual(await readStateFile(file), store.snapshot());
  assert.deepEqual(await fs.readdir(root), ['state.json']);
});

test('without an idle moment the file still stays below twice its checkpoint', async (t) => {
  const items = Array.from({ length: 17 }, (_, index) => ({ itemid: `i${index}`, body: 'x'.repeat(MIB) }));
  const { file, store } = await opened(t, { state: itemState(items), compactionIdleMs: NEVER });
  const modes = [];
  store.onSave = ({ mode }) => modes.push(mode);
  for (let round = 0; round < 40; round++) {
    await write(store, String(round % 10).repeat(MIB));
    assert.ok((await size(file)) < 2 * store.storage.checkpointBytes, `round ${round}`);
  }
  assert.equal(modes.filter((mode) => mode === 'checkpoint').length, 2, modes.join(' '));
  assert.deepEqual(await readStateFile(file), store.snapshot());
});

test('a journal of an earlier format takes writes as it is and is rewritten in the current one', async (t) => {
  for (const format of [1, 2]) {
    const { file, store: writer } = await opened(t, { state: itemState(), compactionIdleMs: NEVER });
    writer.close();
    // The same operations under the older header, with their checksum.
    const { createHash } = await import('node:crypto');
    const lines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n').slice(1, -1),
      text = [`{"$paqvilo":"mirage-state-journal-v${format}"}`, ...lines, ''].join('\n');
    const digest = createHash('sha256').update(text).digest('hex');
    await fs.writeFile(file, `${text}{"op":"commit","digest":"${digest}"}\n`);
    const store = await new DataStore({ file, persistence: { journalThresholdBytes: 0, compactionIdleMs: 0 } }).init();
    ownedFixture(t).add(() => store.close());
    store.state.settings.large = { list: Array.from({ length: 900 }, (_, id) => ({ id })) };
    await store.transact(() => (store.state.settings.large.list[4].id = 'changed'), { tracked: true });
    const old = await fs.readFile(file, 'utf8');
    assert.ok(old.startsWith(`{"$paqvilo":"mirage-state-journal-v${format}"}`));
    assert.ok(!old.includes('"op":"member"'), 'the format has no member operations');
    await compacted(store);
    assert.ok((await fs.readFile(file, 'utf8')).startsWith('{"$paqvilo":"mirage-state-journal-v3"}'));
    assert.deepEqual(await readStateFile(file), store.snapshot());
  }
});

test('the idle time is a non-negative whole number of milliseconds', () => {
  for (const compactionIdleMs of [-1, 1.5, '5', null])
    assert.throws(() => new StateStorage('state.json', { compactionIdleMs }), /compactionIdleMs/);
});
