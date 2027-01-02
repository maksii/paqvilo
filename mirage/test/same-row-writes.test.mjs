// @test-kind compatibility: Microsoft Learn: a Dataverse transaction keeps the write lock of a row until it ends, a second update of the row waits for it, a blocked database request times out at 120 seconds, and only If-Match asks for a version ("Scalable Customization Design: Database transactions", "Optimistic concurrency").
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DataStore, emptyState } from '../lib/data.mjs';
import { heldRow, portalWithHeldTask, waiters } from './support/held-row.mjs';

const id = (n) => '00300000-0000-4000-8000-' + String(n).padStart(12, '0');
const admin = { admin: true };

test('two overlapping PATCH requests of one page for one row both answer 204', async (t) => {
  const { app, patch, first, release } = await portalWithHeldTask(t);
  const waits = waiters(t, app.store);
  const second = patch({ x_note: 'written' });
  await Promise.race([waits, second]);
  release();
  assert.deepEqual(await Promise.all([first, second]), [
    [204, ''],
    [204, ''],
  ]);
  const [row] = app.store.tableRows('x_task');
  assert.deepEqual([row.x_name, row.x_note], ['Second', 'written']);
});

function taskStore(options = {}) {
  const state = emptyState();
  state.mappings.x_task = { entitySet: 'x_tasks', idColumn: 'x_taskid', fields: { x_name: {}, x_note: {} } };
  state.tables.x_task = [1, 2].map((n) => ({ x_taskid: id(n), x_name: `Task ${n}`, versionnumber: 1 }));
  return new DataStore({ state, ...options });
}
const update = (store, n, values, options) => store.updateRecordAsync('x_task', id(n), values, admin, options);
const rowsOf = (store) => store.tableRows('x_task').map((row) => [row.x_name, row.x_note]);
/** A transaction that names row 1 "Waiting" and whose step then waits until `release` is called. */
const waitingStep = (store, after) => heldRow(store, () => update(store, 1, { x_name: 'Waiting' }), after);

test('requests for the row of a waiting step run one after the other once it ended, and others do not wait', async () => {
  const store = taskStore();
  const seen = [];
  const { run, release } = await waitingStep(store);
  const beside = (note) =>
    store.tryPluginCallback(async () => {
      await update(store, 1, { x_note: note });
      seen.push([note, ...rowsOf(store)[0]]);
    });
  const held = [beside('a'), beside('b')];
  // The service that the step waits for writes another row, although two requests came before it.
  await store.tryPluginCallback(() => update(store, 2, { x_note: 'service' }));
  assert.deepEqual(seen, []);
  assert.deepEqual(rowsOf(store), [
    ['Task 1', undefined],
    ['Task 2', 'service'],
  ]);
  // A write that was queued before the step ended changes the committed state in place.
  const queued = store.transact(() => update(store, 2, { x_name: 'Queued' }), { incremental: true });
  release();
  await Promise.all([run, queued, ...held]);
  assert.deepEqual(seen, [
    ['a', 'Waiting', 'a'],
    ['b', 'Waiting', 'b'],
  ]);
  assert.deepEqual(rowsOf(store), [
    ['Waiting', 'b'],
    ['Queued', 'service'],
  ]);
  assert.deepEqual([store.isolatedCount, store.transactionsQueued], [0, 0]);
});

test('a request that waited checks If-Match against the row that the first request left', async () => {
  const store = taskStore();
  const tag = () => store.etag(store.tableRows('x_task')[0]);
  const before = tag();
  const { run, release } = await waitingStep(store);
  const write = (ifMatch) => store.tryPluginCallback(() => update(store, 1, { x_note: String(ifMatch) }, { ifMatch }));
  const stale = assert.rejects(write(before), { status: 412 });
  const any = write('*');
  release();
  await Promise.all([run, stale, any]);
  assert.deepEqual(rowsOf(store)[0], ['Waiting', '*']);
  assert.notEqual(tag(), before);
});

test('a waiting request goes on from the old row when the first one fails, and finds no row that was deleted', async () => {
  const store = taskStore();
  const refused = await waitingStep(store, () => {
    throw new Error('Refused');
  });
  const kept = store.tryPluginCallback(() => update(store, 1, { x_note: 'kept' }));
  refused.release();
  await assert.rejects(refused.run, /Refused/);
  await kept;
  assert.deepEqual(rowsOf(store)[0], ['Task 1', 'kept']);
  const deleting = await waitingStep(store, () => store.removeRecordAsync('x_task', id(1), admin));
  const late = assert.rejects(
    store.tryPluginCallback(() => store.removeRecordAsync('x_task', id(1), admin)),
    { status: 404 },
  );
  deleting.release();
  await Promise.all([deleting.run, late]);
  assert.deepEqual(rowsOf(store), [['Task 2', undefined]]);
});

test('a waiting change set keeps its earlier writes, and the state file holds what every request wrote', async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-same-row-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'state.json');
  const store = await taskStore({ file, persistence: { journalThresholdBytes: 0 } }).init();
  t.after(() => store.close());
  const { run, release } = await waitingStep(store, () => update(store, 1, { x_name: 'Waiting on' }));
  const set = store.tryPluginCallback(async () => {
    await update(store, 2, { x_note: 'part 1' });
    await update(store, 1, { x_note: 'part 2' });
  });
  release();
  await Promise.all([run, set]);
  const expected = [
    ['Waiting on', 'part 2'],
    ['Task 2', 'part 1'],
  ];
  assert.deepEqual(rowsOf(store), expected);
  await store.close();
  const reopened = await new DataStore({ file }).init();
  t.after(() => reopened.close());
  assert.deepEqual(rowsOf(reopened), expected);
});

test('a step whose service writes the row of the step does not wait forever: the service gets the SQL timeout', async (t) => {
  const store = taskStore();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, release } = await waitingStep(store, () => update(store, 1, { x_note: 'own write' }));
  const service = store.tryPluginCallback(async () => {
    await update(store, 2, { x_note: 'taken back' });
    // The timeout ends the transaction, also when the request goes on after it.
    await update(store, 1, { x_note: 'from the service' }).catch(() => {});
  });
  service.catch(() => {}).finally(release);
  // The wait begins once the first write of the request is done.
  await store.serviceTransact(() => {});
  t.mock.timers.tick(119_999);
  assert.equal(await Promise.race([service, store.serviceTransact(() => 'still waiting')]), 'still waiting');
  t.mock.timers.tick(1);
  await assert.rejects(service, (error) => {
    assert.deepEqual([error.status, error.details.innerCode], [500, '0x80044151']);
    assert.match(error.message, /SQL timeout expired\. CRM ErrorCode: -2147204783/);
    return true;
  });
  await run;
  assert.deepEqual(rowsOf(store), [
    ['Waiting', 'own write'],
    ['Task 2', undefined],
  ]);
});
