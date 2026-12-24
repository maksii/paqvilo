// @test-kind contract: Paqvilo's own state file (mirage/docs/state-storage.md): what a stopping host still saves
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { emptyState } from '../lib/data.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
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
    answer();
    for (const write of [waiting, behind]) await assert.rejects(write, { code: 'HostEnded' }, name);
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
