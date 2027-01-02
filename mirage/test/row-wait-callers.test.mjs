// @test-kind contract: a request that a waiting step can have asked for never waits for the rows of that step, and any other request does (mirage/docs/dataverse-plugins.md, Service callbacks during CLR execution).
import assert from 'node:assert/strict';
import test from 'node:test';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createRequestContext, runWithRequest } from '../lib/request-context.mjs';
import { waiters } from './support/held-row.mjs';

const id = (n) => '00500000-0000-4000-8000-' + String(n).padStart(12, '0');
const admin = { admin: true };
const OWN = 'c0000000-0000-4000-8000-00000000000a';
const OTHER = 'c0000000-0000-4000-8000-00000000000b';

function taskStore() {
  const state = emptyState();
  state.mappings.x_task = { entitySet: 'x_tasks', idColumn: 'x_taskid', fields: { x_name: {}, x_note: {} } };
  state.tables.x_task = [1, 2].map((n) => ({ x_taskid: id(n), x_name: `Task ${n}`, versionnumber: 1 }));
  return new DataStore({ state });
}
const update = (store, n, values) => store.updateRecordAsync('x_task', id(n), values, admin);
const rowsOf = (store) => store.tableRows('x_task').map((row) => [row.x_name, row.x_note ?? null]);

/** A transaction, opened by `open`, that writes row `n` and then waits for what `facts` say until `answer` is called. */
async function asking(store, n, facts, open = (fn) => store.transact(fn, { incremental: true })) {
  const waiting = Promise.withResolvers(),
    answered = Promise.withResolvers(),
    after = Promise.withResolvers();
  const run = open(async () => {
    await update(store, n, { x_name: 'Writer' });
    const end = store.isolatePluginTransaction(facts);
    waiting.resolve();
    await answered.promise;
    end();
    await after.promise;
  });
  run.catch(() => {});
  await waiting.promise;
  return { run, answer: answered.resolve, commit: after.resolve };
}
const beside = (store, n, x_note) => store.tryPluginCallback(() => update(store, n, { x_note }));
const as = (facts, fn) => runWithRequest(createRequestContext(facts), fn);

for (const [who, facts, request] of [
  ['the correlation id of the step', { correlationId: OWN }, { correlationId: OWN.toUpperCase() }],
  ['no identity while a service is asked', { service: true }, null],
  ['another correlation id while a service is asked', { service: true, correlationId: OWN }, { correlationId: OTHER }],
])
  test(`a request with ${who} is answered at once, and the writer gets the conflict`, async () => {
    const store = taskStore();
    const { run, answer, commit } = await asking(store, 1, facts);
    const write = () => beside(store, 1, 'callback');
    await (request ? as(request, write) : write());
    assert.deepEqual(rowsOf(store)[0], ['Task 1', 'callback']);
    answer();
    commit();
    await assert.rejects(run, { status: 409, code: 'StateConflict' });
    assert.deepEqual(rowsOf(store)[0], ['Task 1', 'callback']);
    assert.deepEqual([store.isolatedCount, store.transactionsQueued], [0, 0]);
  });

for (const [who, facts, request] of [
  ['another correlation id than the step', { correlationId: OWN }, { correlationId: OTHER }],
  ['no identity, beside a step that asks no service', {}, null],
  ['a page while a service is asked', { service: true }, { fromPage: true }],
  ['a page that has the correlation id of the step', { correlationId: OWN }, { fromPage: true, correlationId: OWN }],
])
  test(`a request of ${who} waits, and both writes are kept`, async (t) => {
    const store = taskStore();
    const { run, answer, commit } = await asking(store, 1, facts);
    const waits = waiters(t, store);
    const write = () => beside(store, 1, 'unrelated');
    const sent = request ? as(request, write) : write();
    await waits;
    answer();
    commit();
    await Promise.all([run, sent]);
    assert.deepEqual(rowsOf(store)[0], ['Writer', 'unrelated']);
  });

test('a request that began before the service was asked waits, and so does one after the answer', async (t) => {
  const store = taskStore();
  const waiting = Promise.withResolvers(),
    asks = Promise.withResolvers(),
    asked = Promise.withResolvers(),
    answered = Promise.withResolvers(),
    after = Promise.withResolvers(),
    commits = Promise.withResolvers();
  const run = store.transact(
    async () => {
      await update(store, 1, { x_name: 'Writer' });
      store.isolatePluginTransaction();
      waiting.resolve();
      await asks.promise;
      const end = store.isolatePluginTransaction({ service: true });
      asked.resolve();
      await answered.promise;
      end();
      after.resolve();
      await commits.promise;
    },
    { incremental: true },
  );
  await waiting.promise;
  const goes = Promise.withResolvers();
  const early = store.runPluginCallback(() =>
    store.startAgainAfterWait(async () => {
      await goes.promise;
      await store.transact(() => update(store, 1, { x_note: 'early' }), { incremental: true });
    }),
  );
  asks.resolve();
  await asked.promise;
  const waits = waiters(t, store);
  goes.resolve();
  await waits;
  answered.resolve();
  await after.promise;
  const waitsToo = waiters(t, store);
  const late = beside(store, 1, 'late');
  await waitsToo;
  commits.resolve();
  await Promise.all([run, early, late]);
  const [[name, note]] = rowsOf(store);
  assert.equal(name, 'Writer');
  assert.ok(['early', 'late'].includes(note));
});

test('a callback of a writer that runs beside another one does not wait for that other one, which ends after it', async () => {
  const store = taskStore();
  const outer = await asking(store, 1, {});
  const inner = await asking(store, 2, { service: true }, (fn) => store.tryPluginCallback(fn));
  await beside(store, 1, 'callback');
  inner.answer();
  inner.commit();
  await inner.run;
  outer.answer();
  outer.commit();
  await assert.rejects(outer.run, { status: 409, code: 'StateConflict' });
  assert.deepEqual(rowsOf(store), [
    ['Task 1', 'callback'],
    ['Writer', null],
  ]);
});

test('a later part of a request that began before the service was asked waits as the request does', async (t) => {
  const store = taskStore();
  const waiting = Promise.withResolvers(),
    asks = Promise.withResolvers(),
    asked = Promise.withResolvers(),
    answered = Promise.withResolvers();
  const run = store.transact(
    async () => {
      await update(store, 1, { x_name: 'Writer' });
      store.isolatePluginTransaction();
      waiting.resolve();
      await asks.promise;
      const end = store.isolatePluginTransaction({ service: true });
      asked.resolve();
      await answered.promise;
      end();
    },
    { incremental: true },
  );
  await waiting.promise;
  const part = (n, x_note) =>
    store.startAgainAfterWait(() => store.transact(() => update(store, n, { x_note }), { incremental: true }));
  const batch = store.runPluginCallback(async () => {
    await part(2, 'part 1');
    asks.resolve();
    await asked.promise;
    await part(1, 'part 2');
  });
  await asked.promise;
  await waiters(t, store);
  answered.resolve();
  await Promise.all([run, batch]);
  assert.deepEqual(rowsOf(store), [
    ['Writer', 'part 2'],
    ['Task 2', 'part 1'],
  ]);
});
