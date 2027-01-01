// @test-kind contract: Paqvilo's own state file (mirage/docs/state-storage.md): what a stopping host still saves
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createSimulator } from '../api.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { startAdminHosts } from './support/admin-hosts.mjs';

/** Both hosts over a state file each: `[{ name, sim, names() }]`; names() reads the rows from the file. */
async function hosts(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'host-close-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const initial = emptyState();
  initial.mappings.x_item = { logicalName: 'x_item', entitySet: 'x_items', idColumn: 'x_itemid', fields: {} };
  initial.tables.x_item = [];
  const file = (name) => path.join(root, `${name}.json`);
  const started = await startAdminHosts(t, {
    portal: { stateFile: file('power-pages'), initial: structuredClone(initial) },
    standalone: { stateFile: file('standalone'), initial: structuredClone(initial), simulation: undefined },
  });
  return started.map(({ name, sim }) => ({
    name,
    sim,
    names: async () => (await readStateFile(file(name))).tables.x_item.map((row) => row.x_name),
  }));
}
/** Calls `work` when the host closes the scheduler of its jobs: after its requests and jobs, before its store. */
function duringClose({ scheduler }, work) {
  const close = scheduler.close.bind(scheduler);
  scheduler.close = () => {
    scheduler.close = close;
    work();
    return close();
  };
}
const add = (store, x_name) => store.state.tables.x_item.push({ x_itemid: x_name, x_name });

test('a host that closes saves a write that nobody awaits, also one that begins during the close', async (t) => {
  for (const { name, sim, names } of await hosts(t)) {
    const { store } = sim;
    const later = (x_name) =>
      void store.transactLater(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        add(store, x_name);
      });
    duringClose(store, () => later('during'));
    later('before');
    await sim.close();
    assert.equal(store.transactionPending(), false, name);
    assert.deepEqual(await names(), ['before', 'during'], name);
  }
});

test('a closing portal saves accepted presets and cannot change the next simulator’s state', async (t) => {
  const { root, sourceDir } = await sourceFixture(t, {
    prefix: 'host-reopen-',
    subdirectory: 'portal',
    files: { 'website.yml': 'adx_websiteid: site\nadx_name: Invented' },
  });
  const stateFile = path.join(root, 'state.json');
  const open = async () => ownedClose(t, await createSimulator({ sourceDir, stateFile, port: 0, watch: false }));
  const first = await open();
  const accepted = first.applyPreset('strict-permissions');
  const closing = first.close();
  await assert.rejects(first.applyPreset('open-sandbox'), { code: 'HostEnded' });
  await Promise.all([accepted, closing]);
  const second = await open();
  await assert.rejects(first.applyPreset('open-sandbox'), { code: 'HostEnded' });
  assert.equal((await readStateFile(stateFile)).settings.permissionMode, 'enforce');
  await second.applyPreset('open-sandbox');
  assert.equal((await readStateFile(stateFile)).settings.permissionMode, 'permissive');
});

test('closed simulator stores refuse new transactions and direct checkpoints after a clean drain', async (t) => {
  for (const { name, sim, names } of await hosts(t)) {
    const { store } = sim;
    await store.finishWrites();
    await store.transact(() => add(store, 'accepted'));
    await sim.close();
    const ended = { code: 'HostEnded', status: 503 };
    await assert.rejects(
      store.transact(() => add(store, 'stale')),
      ended,
      name,
    );
    await assert.rejects(store.save(), ended, name);
    await assert.rejects(store.compact(), ended, name);
    assert.deepEqual(await names(), ['accepted'], name);
  }
});

test('a direct checkpoint already publishing finishes before the owning simulator releases storage', async (t) => {
  for (const { name, sim, names } of await hosts(t)) {
    const { store } = sim;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const stopping = Promise.withResolvers();
    const checkpoint = store.storage.prepareCheckpoint.bind(store.storage);
    t.mock.method(store.storage, 'prepareCheckpoint', async (...args) => {
      entered.resolve();
      await release.promise;
      return checkpoint(...args);
    });
    const stop = store.stopCompaction.bind(store);
    t.mock.method(store, 'stopCompaction', async () => {
      await stop();
      stopping.resolve();
    });
    const releaseStorage = t.mock.method(store, 'closeRecordStorage');
    add(store, 'checkpoint');
    const saving = store.save({ checkpoint: true });
    await entered.promise;
    const closing = sim.close();
    try {
      await stopping.promise;
      await nextTurn();
      assert.equal(releaseStorage.mock.callCount(), 0, name);
    } finally {
      release.resolve();
      await Promise.all([saving, closing]);
    }
    assert.equal(releaseStorage.mock.callCount(), 1, name);
    assert.deepEqual(await names(), ['checkpoint'], name);
  }
});

test('a checkpoint inside a transaction is still a save while the host waits for writes', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const store = new DataStore({
    storageAdapter: {
      async save() {
        entered.resolve();
        await release.promise;
      },
    },
  });
  const write = store.transact(() => store.save());
  await entered.promise;
  const finish = store.finishWrites({ idleMs: 0 });
  // Queue the release behind the first idle check, while the callback is saving outside the final commit.
  setTimeout(release.resolve, 0);
  const [drained] = await Promise.all([finish, write]);
  assert.equal(drained, true);
});

test('a write that waits for something else does not hold the close, and is not saved after it', async (t) => {
  for (const { name, sim, names } of await hosts(t)) {
    const { store } = sim;
    const finishWrites = store.finishWrites.bind(store);
    store.finishWrites = () => finishWrites({ idleMs: 50 });
    const { promise: answered, resolve: answer } = Promise.withResolvers();
    let waiting, behind;
    duringClose(store, () => {
      waiting = store.transactLater(async () => {
        await answered;
        add(store, 'waiting');
      });
      behind = store.transactLater(() => add(store, 'behind'));
    });
    await sim.close();
    const checkpoint = assert.rejects(store.compact(), { code: 'HostEnded' }, name);
    // A stale checkpoint cannot wait behind the abandoned transaction.
    const refused = await Promise.race([checkpoint.then(() => true), nextTurn(false)]);
    answer();
    await checkpoint;
    for (const write of [waiting, behind]) await assert.rejects(write, { code: 'HostEnded' }, name);
    assert.equal(refused, true, name);
    assert.deepEqual(await names(), [], name);
  }
});

test('the wait for the last writes goes on while they end one after the other', async (t) => {
  const [{ sim, names }] = await hosts(t);
  const { store } = sim;
  for (let index = 0; index < 6; index += 1)
    void store.transactLater(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      add(store, String(index));
    });
  assert.equal(await store.finishWrites({ idleMs: 200 }), true);
  assert.equal((await names()).length, 6);
});
