// @test-kind contract: Paqvilo's own transaction design (state-tracking.mjs, DataStore row operations): a row operation of a transaction that keeps its changes private never writes the table of the state the transaction began on; it fails before the write, also without the self-check of stateTrackingChecks, and a row operation on the transaction's own table is not refused
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { StateTracker, stateTrackingChecks, untrackedMember } from '../lib/state-tracking.mjs';
import { cloneStateData } from '../lib/state-clone.mjs';
import { privateRecordEqual } from '../lib/record-clone.mjs';
import { idsOf, rowOperations } from './support/row-operations.mjs';

const REFUSED = /State tracking: a row operation was given tables\.things of the state the transaction began on/;
const thingsState = () => ({
  mappings: { things: { idColumn: 'id' }, other: { idColumn: 'id' } },
  tables: { things: [{ id: 'a' }, { id: 'b' }], other: [] },
});

// Where a caller gets the table of the state the transaction began on.
const sources = {
  'read without taking it before the transaction took the table': (store) =>
    untrackedMember(store.state.tables, 'things'),
  'read without taking it, which the transaction took afterwards': (store) => {
    const rows = untrackedMember(store.state.tables, 'things');
    assert.notEqual(store.state.tables.things, rows);
    return rows;
  },
};

// Nothing in this file turns the self-check on: every refusal is the one of an ordinary run.
test.beforeEach(() => assert.equal(stateTrackingChecks.verify, false));

for (const [name, operation] of Object.entries(rowOperations)) {
  for (const [source, rowsOf] of Object.entries(sources))
    test(`${name} refuses the committed table in an isolated transaction, ${source}`, async () => {
      const store = new DataStore({ state: thingsState() }),
        before = store.snapshot();
      await assert.rejects(
        store.transact(() => operation(store, rowsOf(store)), { isolated: true }),
        REFUSED,
      );
      assert.deepEqual(store.snapshot(), before, 'the refusal comes before the write');
    });

  test(`${name} refuses the committed table that a caller held from before the isolated transaction`, async () => {
    const store = new DataStore({ state: thingsState() }),
      before = store.snapshot(),
      held = store.state.tables.things;
    await assert.rejects(
      store.transact(() => operation(store, held), { isolated: true }),
      REFUSED,
    );
    assert.deepEqual(store.snapshot(), before, 'the refusal comes before the write');
  });

  test(`${name} refuses the table readers see in a transaction beside the one that waits for a service`, async () => {
    const store = new DataStore({ state: thingsState() }),
      waiting = Promise.withResolvers(),
      answered = Promise.withResolvers();
    const transaction = store.transact(
      async () => {
        store.insertRow('other', store.state.tables.other, { id: 'before the wait' });
        store.isolatePluginTransaction();
        waiting.resolve();
        await answered.promise;
        store.insertRow('other', store.state.tables.other, { id: 'after the wait' });
      },
      { tracked: true },
    );
    await waiting.promise;
    try {
      // A request beside the waiting transaction works on a private copy of the state that readers see meanwhile.
      await assert.rejects(
        store.tryPluginCallback(() => operation(store, untrackedMember(store.state.tables, 'things'))),
        REFUSED,
      );
      await store.tryPluginCallback(() => operation(store, store.state.tables.things));
    } finally {
      answered.resolve();
    }
    await transaction;
    const expected = new DataStore({ state: thingsState() });
    operation(expected, expected.state.tables.things);
    assert.deepEqual(store.state.tables.things, expected.state.tables.things, 'only the write on its own table');
    assert.deepEqual(idsOf(store.state.tables.other), ['before the wait', 'after the wait']);
  });
}

for (const options of [{}, { tracked: true }, { incremental: true }, { isolated: true }])
  test(`the row operations write the table of a transaction with ${JSON.stringify(options)}, read from the state or without taking it`, async () => {
    const store = new DataStore({ state: thingsState() });
    await store.transact(() => {
      const rows = store.state.tables.things;
      store.removeRow('things', rows, 0);
      // The table of the transaction, once it has it.
      const own = untrackedMember(store.state.tables, 'things');
      assert.equal(own, rows);
      store.insertRow('things', own, { id: 'c' });
      store.insertRowAt('things', own, 0, { id: 'first' });
      store.mutateRow('things', own, 1, { name: 'changed' });
      store.writeRow('things', own, 2, { id: 'written' });
    }, options);
    assert.deepEqual(store.state.tables.things, [{ id: 'first' }, { id: 'b', name: 'changed' }, { id: 'written' }]);
  });

for (const options of [{}, { tracked: true }, { incremental: true }])
  test(`a row operation of a transaction with ${JSON.stringify(options)}, which writes the state where it is, takes rows held from before it`, async () => {
    const store = new DataStore({ state: thingsState() }),
      held = store.state.tables.things;
    await store.transact(() => {
      for (const operation of Object.values(rowOperations)) operation(store, held);
    }, options);
    assert.deepEqual(store.state.tables.things, [{ id: 'z', name: 'changed' }, { id: 'b' }, { id: 'c' }]);
  });

test('a tracker refuses the member of the state its working copy began on, and no other rows', () => {
  const tracking = { clone: (value) => cloneStateData(value, { forkTables: true }), equal: privateRecordEqual };
  const base = thingsState(),
    committed = base.tables.things,
    fork = StateTracker.fork(base, tracking);
  try {
    // Before the working copy has the table, a row operation that names it takes it: rows are then compared.
    fork.reach('tables', 'other');
    assert.throws(() => fork.reach('tables', 'things', committed), REFUSED);
    const own = fork.state.tables.things;
    assert.notEqual(own, committed);
    fork.reach('tables', 'things', own);
    assert.throws(() => fork.reach('tables', 'things', committed), REFUSED);
    // Rows that are no member of either state (a detached array) are the caller's own.
    fork.reach('tables', 'things', [...committed]);
    fork.reach('tables', 'unknown', committed);
  } finally {
    fork.release();
  }
  assert.deepEqual(base, thingsState(), 'the state the working copy began on is as it was');

  // A tracking of the state itself writes that state: its own members are the ones to write.
  const state = thingsState(),
    tracker = StateTracker.install(state, tracking);
  try {
    tracker.reach('tables', 'things', untrackedMember(state.tables, 'things'));
    tracker.reach('tables', 'things', state.tables.things);
  } finally {
    tracker.release();
  }
});
