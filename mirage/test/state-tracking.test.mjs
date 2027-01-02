// @test-kind contract: Paqvilo's own transaction design (docs: DataStore#transact, state-tracking.mjs): a tracked or journaled transaction backs up only the tables and mappings it reaches; the whole-copy transaction and a plain-object model are the oracles
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import {
  StateTracker,
  stateTrackingChecks,
  untracked,
  untrackedEntries,
  untrackedMember,
} from '../lib/state-tracking.mjs';
import { cloneStateData } from '../lib/state-clone.mjs';
import { privateRecordEqual } from '../lib/record-clone.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import {
  describeTransaction,
  generateTransaction,
  random,
  runOnModel,
  runOnStore,
  seedSections,
  seedState,
} from './support/generated-transactions.mjs';
import { idsOf, rowOperations } from './support/row-operations.mjs';

const plain = (value) => structuredClone(value);
const descriptorKinds = (container) =>
  Object.keys(container).map((name) => (Object.getOwnPropertyDescriptor(container, name).get ? 'accessor' : 'data'));

// Every tracker in this file also keeps whole copies and compares them when it is released (stateTrackingChecks).
test.before(() => {
  stateTrackingChecks.verify = true;
});
test.after(() => {
  stateTrackingChecks.verify = false;
});

function trackerOf(state) {
  const copies = [];
  const tracker = StateTracker.install(state, {
    clone: (value) => cloneStateData(value, { forkTables: true }),
    equal: privateRecordEqual,
    count: (kind, value) => copies.push([kind, Array.isArray(value) ? value.length : null]),
  });
  return { tracker, copies };
}

test('a backup copies a member when it is first handed out, shares the others, and restores the state it opened on', () => {
  const state = {
    version: 1,
    mappings: { a: { idColumn: 'aid' }, b: { idColumn: 'bid' } },
    tables: { a: [{ aid: 1, name: 'one' }], b: [{ bid: 1 }, { bid: 2 }], c: [] },
    settings: { mode: 'x' },
  };
  const before = plain(state),
    untouched = state.tables.b,
    { tracker, copies } = trackerOf(state);
  assert.deepEqual(descriptorKinds(state.tables), ['accessor', 'accessor', 'accessor']);
  const backup = tracker.backup();
  assert.deepEqual(copies, [], 'opening a backup copies nothing that was not handed out');

  state.tables.a[0].name = 'changed';
  state.tables.a.push({ aid: 2, name: 'two' });
  void state.tables.a; // a second handout copies nothing
  assert.deepEqual(copies, [['tables', 1]]);
  state.mappings.a.idColumn = 'changed';
  state.settings.mode = 'changed';
  state.tables.d = [{ did: 1 }];
  delete state.tables.c;
  assert.equal(backup.equals(state), false);

  const restored = backup.restore();
  assert.deepEqual(restored, before);
  assert.deepEqual(Object.keys(restored.tables), ['a', 'b', 'c']);
  assert.equal(restored.tables.b, untouched, 'a table never handed out is shared, not copied');
  assert.notEqual(restored.tables.a, state.tables.a);
  assert.deepEqual(backup.restore(), before, 'a backup restores more than once');
  assert.deepEqual(copies, [
    ['tables', 1],
    ['mappings', null],
  ]);

  tracker.release();
  assert.deepEqual(descriptorKinds(state.tables), ['data', 'data', 'data']);
  assert.deepEqual(descriptorKinds(state.mappings), ['data', 'data']);
  assert.deepEqual(backup.restore(), before, 'a backup stays restorable after the tracking ended');
  assert.deepEqual(plain(state.tables), {
    a: [
      { aid: 1, name: 'changed' },
      { aid: 2, name: 'two' },
    ],
    b: before.tables.b,
    d: [{ did: 1 }],
  });
});

test('a backup opened after a member was handed out copies it at once, as a reference to it may be held', () => {
  const state = { mappings: {}, tables: { a: [{ aid: 1 }], b: [{ bid: 1 }] } },
    { tracker, copies } = trackerOf(state);
  const held = state.tables.a;
  held.push({ aid: 2 });
  const backup = tracker.backup();
  assert.deepEqual(copies, [['tables', 2]]);
  held.push({ aid: 3 }); // through the held reference: no handout
  assert.deepEqual(backup.restore().tables, { a: [{ aid: 1 }, { aid: 2 }], b: [{ bid: 1 }] });
  assert.equal(backup.equals(state), false);
  held.pop();
  assert.equal(backup.equals(state), true);
  assert.deepEqual([...backup.changedTables(state)], []);
  held.pop();
  assert.deepEqual([...backup.changedTables(state)], ['a']);
  tracker.release();
});

test('members replaced, removed and assigned again are restored, and reading code does not hand members out', () => {
  const state = { mappings: { a: { idColumn: 'aid' } }, tables: { a: [{ aid: 1 }], b: [{ bid: 1 }], c: [{ cid: 1 }] } },
    before = plain(state),
    { tracker, copies } = trackerOf(state);
  const backup = tracker.backup();
  // Whole-graph readers: a clone, a comparison and an entry scan read every member without a handout.
  assert.deepEqual(cloneStateData(state), before);
  assert.equal(privateRecordEqual(state, before), true);
  assert.deepEqual(untracked(state.tables), before.tables);
  assert.deepEqual(untrackedEntries(state.mappings), Object.entries(before.mappings));
  assert.deepEqual(copies, []);

  state.tables.a = [{ aid: 'replaced' }];
  delete state.tables.b;
  state.tables.b = [{ bid: 'assigned again' }];
  delete state.tables.c;
  state.tables.c = plain(before.tables.c); // the same content under a new array
  assert.deepEqual([...backup.changedTables(state)].sort(), ['a', 'b']);
  assert.deepEqual(backup.restore(), before);
  assert.deepEqual(backup.view(), before);
  const later = tracker.backup();
  assert.deepEqual(later.restore().tables, {
    a: [{ aid: 'replaced' }],
    b: [{ bid: 'assigned again' }],
    c: [{ cid: 1 }],
  });
  tracker.release();
  assert.deepEqual(backup.restore(), before);
});

test('a member removed before it was handed out and put back by a restore in place is copied when it is handed out afterwards', () => {
  for (const key of ['tables', 'mappings'])
    // The last member, and one whose place the restore puts back.
    for (const name of ['c', 'b']) {
      const state = {
          mappings: { a: { fields: {} }, b: { fields: {} }, c: { fields: {} } },
          tables: { a: [{ aid: 1 }], b: [{ bid: 1 }], c: [{ cid: 1 }] },
        },
        before = plain(state),
        what = `${key}.${name}`,
        { tracker, copies } = trackerOf(state);
      const backup = tracker.backup(),
        savepoint = tracker.backup(),
        member = untrackedMember(state[key], name);
      delete state[key][name];
      savepoint.restoreInto(state);
      savepoint.close();
      assert.equal(untrackedMember(state[key], name), member, `${what}: the object every backup shares`);
      assert.deepEqual(Object.keys(state[key]), ['a', 'b', 'c'], what);
      assert.deepEqual(copies, [], `${what}: nothing was handed out`);
      assert.deepEqual([...tracker.reached(key)], [], what);

      // Changed where it is, through the state.
      if (key === 'tables') state.tables[name].push({ added: true });
      else state.mappings[name].fields.added = { type: 'string' };
      assert.equal(copies.length, 1, `${what}: copied at its first handout`);
      assert.deepEqual([...tracker.reached(key)], [name], what);
      assert.equal(backup.equals(state), false, what);
      assert.equal(backup.sameMembers(key, state[key]), false, what);
      if (key === 'tables') assert.deepEqual([...backup.changedTables(state)], [name], what);
      assert.deepEqual(backup.restore(), before, what);
      tracker.release();
      assert.deepEqual(backup.restore(), before, `${what}: after the tracking ended`);
    }
});

test('a tracking names every member that can differ since it began, and nothing after its state was restored in place', () => {
  const state = { mappings: {}, tables: { a: [{ aid: 1 }], b: [], c: [], d: [] } },
    { tracker } = trackerOf(state),
    reached = () => [...tracker.reached('tables')].sort(),
    { id } = tracker;
  untrackedEntries(state.tables);
  assert.deepEqual(reached(), []);
  void state.tables.a;
  assert.deepEqual(reached(), ['a'], 'handed out');
  state.tables.b = [{ bid: 1 }];
  assert.deepEqual(reached(), ['a', 'b'], 'replaced');
  state.tables.e = [];
  assert.deepEqual(reached(), ['a', 'b', 'e'], 'added');
  delete state.tables.c;
  assert.deepEqual(reached(), ['a', 'b', 'c', 'e'], 'as many members as before, one of them another');
  delete state.tables.d;
  state.tables.d = [];
  assert.deepEqual(reached(), ['a', 'b', 'c', 'd', 'e'], 'removed and added again');
  assert.equal(tracker.id, id);
  tracker.restored();
  assert.notEqual(tracker.id, id);
  state.tables = {};
  assert.equal(tracker.reached('tables'), null, 'another container');
  tracker.release();
  assert.equal(tracker.reached('mappings'), null);
});

test('a state whose containers cannot be tracked is left alone', () => {
  const tables = {};
  Object.defineProperty(tables, 'a', { enumerable: true, configurable: true, get: () => [] });
  assert.equal(trackerOf({ tables, mappings: null }).tracker, null);
  assert.equal(trackerOf({ tables: [], mappings: 'x' }).tracker, null);
});

const bigState = () => {
  const state = emptyState();
  for (const name of ['big', 'small', 'other']) {
    state.mappings[name] = {
      logicalName: name,
      entitySet: name + 's',
      idColumn: name + 'id',
      fields: { name: { type: 'string' } },
    };
    state.tables[name] = Array.from({ length: name === 'big' ? 5000 : 3 }, (_, n) => ({
      [name + 'id']: `${name}-${n}`,
      name: 'row ' + n,
    }));
  }
  return state;
};
const workDelta = async (store, run) => {
  const before = store.work;
  await run();
  const after = store.work;
  return Object.fromEntries(Object.keys(after).map((key) => [key, after[key] - before[key]]));
};

test('a tracked transaction copies the tables it reaches, never the whole state, and rolls back exactly', async () => {
  const store = new DataStore({ state: bigState() }),
    before = store.snapshot();
  const committed = await workDelta(store, () =>
    store.transact(
      () => {
        store.tableRows('small')[0].name = 'changed';
      },
      { tracked: true },
    ),
  );
  assert.deepEqual([committed.stateCopies, committed.backupRows], [0, 3]);
  assert.equal(store.tableRows('small')[0].name, 'changed');

  const failure = new Error('rolled back');
  const counts = store.tableCounts();
  const rolledBack = await workDelta(store, () =>
    assert.rejects(
      store.transact(
        () => {
          // Reading the lengths must not cause a backup of every table.
          assert.deepEqual(store.tableCounts(), counts);
          const rows = store.tableRows('small');
          rows.push({ smallid: 'new' });
          rows[1].name = 'gone';
          store.state.mappings.small.fields.added = { type: 'string' };
          store.state.tables.created = [{ createdid: 1 }];
          assert.deepEqual(store.tableCounts(), { ...counts, small: 4, created: 1 });
          store.state.settings.permissionMode = 'permissive';
          throw failure;
        },
        { tracked: true },
      ),
      failure,
    ),
  );
  assert.deepEqual([rolledBack.stateCopies, rolledBack.backupRows], [0, 3]);
  assert.deepEqual(store.tableCounts(), counts);
  before.tables.small[0].name = 'changed';
  assert.deepEqual(store.snapshot(), before);
});

for (const paged of [false, true])
  test(`two names for a ${paged ? 'paged' : 'plain'} table stay together through rollback and isolated writes`, async (t) => {
    const store = new DataStore();
    t.after(() => store.close());
    const rows = [{ id: 'a', name: 'initial' }];
    store.state.tables.alpha = store.state.tables.beta = paged ? store.ensureRecordSession().from(rows) : rows;
    const failure = new Error('rollback');
    await assert.rejects(
      store.transact(
        () => {
          store.state.tables.alpha[0].name = 'changed';
          throw failure;
        },
        { tracked: true },
      ),
      failure,
    );
    assert.equal(store.state.tables.beta[0].name, 'initial');
    assert.equal(store.state.tables.alpha, store.state.tables.beta);
    await store.transact(
      () => {
        store.state.tables.alpha[0].name = 'committed';
      },
      { isolated: true },
    );
    assert.equal(store.state.tables.beta[0].name, 'committed');
    assert.equal(store.state.tables.alpha, store.state.tables.beta);
  });

test('two names for a mapping stay together through tracked and journaled rollback and isolated writes', async () => {
  const mapping = { idColumn: 'id', displayName: 'initial' };
  const store = new DataStore({ state: { mappings: { alpha: mapping, beta: mapping } } });
  const failure = new Error('rollback');
  const rename = (name) => {
    store.state.mappings.alpha.displayName = name;
  };
  for (const options of [{ tracked: true }, { incremental: true }]) {
    await assert.rejects(
      store.transact(() => {
        rename('changed');
        throw failure;
      }, options),
      failure,
    );
    assert.equal(store.state.mappings.beta.displayName, 'initial');
    assert.equal(store.state.mappings.alpha, store.state.mappings.beta);
  }
  await store.transact(() => rename('committed'), { isolated: true });
  assert.equal(store.state.mappings.beta.displayName, 'committed');
  assert.equal(store.state.mappings.alpha, store.state.mappings.beta);
});

test('a transaction that does not ask for tracking still copies the whole state, so a reference kept from before it rolls back', async () => {
  const store = new DataStore({ state: bigState() }),
    before = store.snapshot(),
    kept = store.tableRows('big')[0];
  const failure = new Error('rolled back');
  const delta = await workDelta(store, () =>
    assert.rejects(
      store.transact(() => {
        kept.name = 'changed through a reference kept from before the transaction';
        throw failure;
      }),
      failure,
    ),
  );
  assert.deepEqual([delta.stateCopies, delta.backupRows], [1, 0]);
  assert.deepEqual(store.snapshot(), before);
});

test('an independent SDK write inside a tracked transaction advances the rollback point without a whole copy', async () => {
  const store = new DataStore({ state: bigState() }),
    expected = store.snapshot();
  const failure = new Error('after the SDK write');
  const delta = await workDelta(store, () =>
    assert.rejects(
      store.transact(
        () => {
          store.tableRows('small')[0].name = 'before the SDK write';
          store.sdkMutation(() => store.insertRow('other', store.tableRows('other'), { otherid: 'sdk' }));
          store.tableRows('small')[1].name = 'after the SDK write';
          throw failure;
        },
        { tracked: true },
      ),
      failure,
    ),
  );
  assert.equal(delta.stateCopies, 0);
  assert.ok(delta.backupRows < 50, `the 5000-row table is never copied (${delta.backupRows} rows copied)`);
  expected.tables.small[0].name = 'before the SDK write';
  expected.tables.other.push({ otherid: 'sdk' });
  assert.deepEqual(store.snapshot(), expected);
});

test('an SDK write that moves the rollback point closes the backup it replaces, never the one commit uses', async () => {
  const store = new DataStore({ state: bigState() }),
    expected = store.snapshot();
  const failure = new Error('after two SDK writes');
  await assert.rejects(
    store.transact(
      () => {
        const boundary = store.pluginRollbackBoundary,
          tables = store.stateTracker.tracked.get('tables');
        store.sdkMutation(() => store.insertRow('other', store.tableRows('other'), { otherid: 'one' }));
        const first = boundary.backup;
        store.sdkMutation(() => store.insertRow('other', store.tableRows('other'), { otherid: 'two' }));
        assert.equal(tables.parts.size, 2, 'the backup commit uses and the latest rollback point');
        assert.equal(tables.parts.has(first.parts.get('tables')), false);
        assert.equal(tables.parts.has(boundary.persistenceBackup.parts.get('tables')), true);
        store.tableRows('small')[0].name = 'after the SDK writes';
        throw failure;
      },
      { tracked: true },
    ),
    failure,
  );
  expected.tables.other.push({ otherid: 'one' }, { otherid: 'two' });
  assert.deepEqual(store.snapshot(), expected);
});

test('a journaled write copies neither the tables nor the mappings it does not reach', async () => {
  const store = new DataStore({ state: bigState() });
  const delta = await workDelta(store, () =>
    store.transact(() => store.insertRow('small', store.tableRows('small'), { smallid: 'new' }), { incremental: true }),
  );
  assert.deepEqual([delta.stateCopies, delta.backupMembers, delta.backupRows], [0, 0, 0]);
  const failure = new Error('rolled back');
  const before = store.snapshot();
  await assert.rejects(
    store.transact(
      () => {
        store.insertRow('small', store.tableRows('small'), { smallid: 'lost' });
        store.state.mappings.small.fields.added = { type: 'string' };
        delete store.state.mappings.other;
        store.state.mappings.created = { idColumn: 'createdid' };
        throw failure;
      },
      { incremental: true },
    ),
    failure,
  );
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(Object.keys(store.state.mappings), Object.keys(before.mappings), 'the mapping order is kept');
});

test('a row operation hands its table out first, so rows held from before the transaction are backed up before the write', async () => {
  const failure = new Error('rolled back');
  {
    const store = new DataStore({ state: bigState() }),
      before = store.snapshot(),
      held = store.tableRows('small');
    await assert.rejects(
      store.transact(
        () => {
          store.insertRow('small', held, { smallid: 'lost' });
          store.mutateRow('small', held, 0, { name: 'lost' });
          store.removeRow('small', held, 1);
          throw failure;
        },
        { tracked: true },
      ),
      failure,
    );
    assert.deepEqual(store.snapshot(), before);
  }
  {
    // Journaled: the SDK call promotes the journal to a backup and commits on its own; the later write is rolled back.
    const store = new DataStore({ state: bigState() }),
      expected = store.snapshot(),
      held = store.tableRows('small');
    const delta = await workDelta(store, () =>
      assert.rejects(
        store.transact(
          () => {
            store.insertRow('small', held, { smallid: 'journaled' });
            store.sdkMutation(() => store.insertRow('other', store.tableRows('other'), { otherid: 'sdk' }));
            store.mutateRow('small', held, 0, { name: 'after the SDK call' });
            throw failure;
          },
          { incremental: true },
        ),
        failure,
      ),
    );
    assert.equal(delta.stateCopies, 0, 'the promotion copies what the transaction reached, not the whole state');
    expected.tables.small.push({ smallid: 'journaled' });
    expected.tables.other.push({ otherid: 'sdk' });
    assert.deepEqual(store.snapshot(), expected);
  }
});

for (const [name, options, journaled] of [
  ['tracked', { tracked: true }, false],
  ['journaled', { incremental: true }, true],
]) {
  test(`generated ${name} transactions with rollbacks and SDK savepoints leave the state the whole-copy model leaves`, async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const next = random(seed * 7919),
        store = new DataStore({ state: seedState() }),
        // The transaction that copies the whole state first (no option) is the second oracle of the tracked one.
        whole = journaled ? null : new DataStore({ state: seedState() }),
        model = { state: plain(store.snapshot()) };
      let copies = 0;
      for (let round = 0; round < 12; round++) {
        const transaction = generateTransaction(next, { journaled });
        const context = `seed ${seed}, round ${round}: ${describeTransaction(transaction)}`;
        runOnModel(model, transaction);
        const before = store.work.stateCopies;
        await runOnStore(store, transaction, options);
        copies += store.work.stateCopies - before;
        assert.deepEqual(store.snapshot(), model.state, context);
        assert.deepEqual(Object.keys(store.state.tables), Object.keys(model.state.tables), context);
        assert.deepEqual(
          descriptorKinds(store.state.tables).filter((kind) => kind !== 'data'),
          [],
          context,
        );
        if (whole) {
          await runOnStore(whole, transaction, {});
          assert.deepEqual(whole.snapshot(), model.state, context);
        }
      }
      assert.equal(copies, 0, `seed ${seed}: no transaction copied the whole state`);
    }
  });
}

for (const [name, options, journaled] of [
  ['tracked', { tracked: true }, false],
  ['journaled', { incremental: true }, true],
]) {
  test(`generated ${name} transactions that change any part of the state leave the state the whole-copy model leaves`, async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed * 104729),
        store = new DataStore({ state: seedSections() }),
        model = { state: plain(store.snapshot()) };
      for (let round = 0; round < 12; round++) {
        const transaction = generateTransaction(next, { journaled, sections: true });
        const context = `seed ${seed}, round ${round}: ${describeTransaction(transaction)}`;
        runOnModel(model, transaction);
        await runOnStore(store, transaction, options);
        assert.deepEqual(store.snapshot(), model.state, context);
        // To the order of the members at every depth, which decides what a file and a version of the mappings say.
        const text = ({ tables: _tables, ...sections }) => JSON.stringify(sections);
        assert.equal(text(store.snapshot()), text(model.state), context);
        for (const read of [(state) => state, (state) => state.dataverse, (state) => state.dataverse.files]) {
          assert.equal(descriptorKinds(read(store.state) ?? {}).includes('accessor'), false, context);
        }
      }
    }
  });
}

test('a write beside large sections shares every member and entry that it does not take, in every kind of transaction', async () => {
  for (const [kind, options] of Object.entries(KINDS)) {
    if (kind === 'plain') continue; // copies the whole state first
    const store = new DataStore({ state: seedSections() }),
      { dataverse, simulator, permissions } = store.state,
      two = simulator.flowRuns.two;
    await store.transact(() => {
      store.state.simulator.flowRuns.one.journal.step = 'changed';
      store.insertRow('t0', store.tableRows('t0'), { t0id: 9, v: 9 });
    }, options);
    const after = store.state;
    assert.equal(after.simulator.flowRuns.one.journal.step, 'changed', kind);
    assert.equal(after.simulator.flowRuns.two, two, `${kind}: the other run`);
    assert.equal(after.dataverse.diagnostics, dataverse.diagnostics, `${kind}: a list of the same size as before`);
    assert.equal(after.dataverse.files, dataverse.files, `${kind}: a store of entries`);
    assert.equal(after.permissions, permissions, `${kind}: a section of its own`);
  }
});

test('readers beside a transaction whose step waits see every section as it was, until the commit and after a rollback', async () => {
  for (const fails of [false, true])
    for (const options of [{ tracked: true }, { incremental: true }]) {
      const store = new DataStore({ state: seedSections() }),
        before = plain(store.snapshot()),
        entered = Promise.withResolvers(),
        release = Promise.withResolvers(),
        failure = new Error('rejected');
      const run = store.transact(async () => {
        store.state.simulator.flowRuns.one.journal.step = 'pending';
        store.state.dataverse.diagnostics.push({ code: 'pending' });
        delete store.state.dataverse.files.two;
        store.state.permissions = [];
        store.isolatePluginTransaction(); // as when a synchronous step waits for its service
        entered.resolve();
        await release.promise;
        if (fails) throw failure;
      }, options);
      await entered.promise;
      const seen = plain(store.snapshot());
      release.resolve();
      if (fails) await assert.rejects(run, failure);
      else await run;
      assert.deepEqual(seen, before);
      const after = store.snapshot();
      if (fails) assert.deepEqual(after, before);
      else {
        assert.equal(after.simulator.flowRuns.one.journal.step, 'pending');
        assert.deepEqual(Object.keys(after.dataverse.files), ['one']);
        assert.deepEqual(after.permissions, []);
      }
    }
});

// The transactions that copy the whole state first or work on a private copy are the oracle of the other two.
const KINDS = {
  plain: {},
  tracked: { tracked: true },
  journaled: { incremental: true },
  private: { isolated: true },
  'private and journaled': { isolated: true, incremental: true },
};
const threeTables = () => {
  const state = emptyState();
  for (const name of ['alpha', 'beta', 'gamma']) {
    state.mappings[name] = {
      logicalName: name,
      entitySet: name + 's',
      idColumn: name + 'id',
      fields: { name: { type: 'string' } },
    };
    state.tables[name] = [{ [name + 'id']: name + '-0', name: 'row 0' }];
  }
  return state;
};
/** One SDK call in its savepoint: `fn`, then the call fails (its savepoint is rolled back) or commits. */
function sdkCall(store, { joined = true, fails = false, anyState = false }, fn) {
  const savepoint = store.sdkSavepoint({ joined });
  try {
    // A handler that may write any state has the journal of the call made a whole rollback point.
    if (anyState) store.ensureReadSnapshot();
    fn();
    if (fails) savepoint.rollback();
    else savepoint.commit();
  } finally {
    savepoint.close();
  }
}
// What a failed call removes without reading it first, and the changes made afterwards (`tag` tells them apart). A
// removed table comes back only with a whole rollback point: the journal of a call records row operations.
const REMOVALS = [
  {
    what: 'a mapping',
    key: 'mappings',
    anyState: [false, true],
    changes: {
      'changed where it is': (store, name, tag) => (store.state.mappings[name].fields[tag] = { type: 'string' }),
    },
    expect: (state, name, tag) => (state.mappings[name].fields[tag] = { type: 'string' }),
  },
  {
    what: 'a table',
    key: 'tables',
    anyState: [true],
    changes: {
      'changed where it is': (store, name, tag) => store.state.tables[name].push({ [name + 'id']: tag }),
      'written by a row operation': (store, name, tag) =>
        store.insertRow(name, store.tableRows(name), { [name + 'id']: tag }),
    },
    expect: (state, name, tag) => state.tables[name].push({ [name + 'id']: tag }),
  },
];
// Where the failed call runs and where the changes follow: in the transaction, or in a call around it. `left` names the
// changes the transaction then holds, `own` those a call committed on its own: a transaction that writes the state where
// it is keeps them when it fails.
const AROUND = {
  'in the transaction': {
    left: ['first'],
    run: (store, call, change) => {
      call();
      change('first');
    },
  },
  'in a call that commits': {
    left: ['first'],
    run: (store, call, change) =>
      sdkCall(store, {}, () => {
        call();
        change('first');
      }),
  },
  'in a call that fails': {
    left: [],
    run: (store, call, change) =>
      sdkCall(store, { fails: true }, () => {
        call();
        change('first');
      }),
  },
  'in a call that commits on its own, and after it': {
    left: ['first', 'second'],
    own: ['first'],
    run: (store, call, change) => {
      sdkCall(store, { joined: false }, () => {
        call();
        change('first');
      });
      change('second');
    },
  },
};
// The kinds that write the state where it is.
const KEEPS_OWN = new Set(['plain', 'tracked', 'journaled']);

test('a transaction of any kind rolls back a change to a table or mapping that a failed SDK call removed before anything read it', async () => {
  const failure = new Error('the transaction failed');
  const cases = [];
  for (const [kind, options] of Object.entries(KINDS))
    for (const removal of REMOVALS)
      for (const [how, change] of Object.entries(removal.changes))
        for (const [where, around] of Object.entries(AROUND))
          for (const name of ['gamma', 'beta'])
            for (const anyState of removal.anyState)
              for (const joined of [true, false])
                for (const fails of [true, false])
                  cases.push({ kind, options, removal, how, change, where, around, name, anyState, joined, fails });
  for (const { kind, options, removal, how, change, where, around, name, anyState, joined, fails } of cases) {
    const { key } = removal,
      what = `${kind}: ${removal.what} (${name}) removed by a call ${joined ? 'in' : 'with a rollback point outside'} the transaction${anyState ? ' that may write any state' : ''}, then ${how} ${where}; the transaction ${fails ? 'fails' : 'commits'}`;
    const store = new DataStore({ state: threeTables() }),
      before = store.snapshot();
    const stateWith = (tags) => {
      const state = plain(before);
      for (const tag of tags) removal.expect(state, name, tag);
      return state;
    };
    const made = [];
    const run = store.transact(() => {
      around.run(
        store,
        () =>
          sdkCall(store, { joined, fails: true, anyState }, () => {
            delete store.state[key][name];
          }),
        (tag) => {
          if (!made.length) {
            assert.deepEqual(untracked(store.state[key]), before[key], `${what}: put back by the call`);
            assert.deepEqual(Object.keys(store.state[key]), Object.keys(before[key]), what);
          }
          change(store, name, tag);
          made.push(tag);
          assert.deepEqual(untracked(store.state[key]), stateWith(made)[key], `${what}: changed`);
        },
      );
      assert.deepEqual(untracked(store.state[key]), stateWith(around.left)[key], what);
      if (fails) throw failure;
    }, options);
    if (fails) await assert.rejects(run, failure, what);
    else await run;
    const kept = fails ? (KEEPS_OWN.has(kind) && around.own) || [] : around.left;
    assert.deepEqual(store.snapshot(), stateWith(kept), what);
    assert.deepEqual(Object.keys(store.state[key]), Object.keys(before[key]), what);
  }
});

test('a journaled state file replays the mapping changes a transaction made, and none it rolled back', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-tracking-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');
  const store = await new DataStore({ file, state: seedState(), persistence: { journalThresholdBytes: 0 } }).init();
  ownedFixture(t).add(() => store.close());
  const next = random(20261116),
    model = { state: plain(store.snapshot()) },
    modes = new Set();
  store.onSave = ({ mode }) => modes.add(mode);
  for (let round = 0; round < 30; round++) {
    const transaction = generateTransaction(next, { journaled: true });
    runOnModel(model, transaction);
    await runOnStore(store, transaction, { incremental: true });
    assert.deepEqual(store.snapshot(), model.state, `round ${round}: ${describeTransaction(transaction)}`);
  }
  assert.ok(modes.has('journal'), `the commits were appended to the journal (${[...modes]})`);
  const reopened = await new DataStore({ file, persistence: { journalThresholdBytes: 0 } }).init();
  ownedFixture(t).add(() => reopened.close());
  assert.deepEqual(reopened.snapshot(), store.snapshot());
});

// A read that takes nothing (untrackedMember) inside a transaction that keeps its changes private: the committed member
// until the transaction takes it, the transaction's copy from then on. Only the copy may be written.
const thingsStore = () =>
  new DataStore({
    state: { mappings: { things: { idColumn: 'id' } }, tables: { things: [{ id: 'a' }, { id: 'b' }] } },
  });

test('a table read without taking it is the committed one in an isolated transaction until the transaction writes it', async () => {
  const store = thingsStore(),
    committed = store.state.tables.things;
  await store.transact(
    () => {
      assert.equal(untrackedMember(store.state.tables, 'things'), committed);
      store.insertRow('things', store.state.tables.things, { id: 'c' });
      const own = untrackedMember(store.state.tables, 'things');
      assert.notEqual(own, committed);
      assert.deepEqual(idsOf(own), ['a', 'b', 'c'], 'the read follows the write of its transaction');
      assert.deepEqual(idsOf(committed), ['a', 'b'], 'the committed table is as it was');
    },
    { isolated: true },
  );
  assert.deepEqual(idsOf(store.state.tables.things), ['a', 'b', 'c']);
});

for (const [name, operation] of Object.entries(rowOperations))
  for (const taken of [false, true])
    test(`${name} refuses the committed table in an isolated transaction that ${taken ? 'took' : 'did not take'} the table`, async () => {
      const store = thingsStore(),
        before = store.snapshot();
      await assert.rejects(
        store.transact(
          () => {
            const rows = untrackedMember(store.state.tables, 'things');
            if (taken) assert.notEqual(store.state.tables.things, rows);
            operation(store, rows);
          },
          { isolated: true },
        ),
        /State tracking: a row operation was given tables\.things of the state the transaction began on/,
      );
      assert.deepEqual(store.snapshot(), before, 'the refusal comes before the write');
    });

for (const options of [{}, { tracked: true }, { incremental: true }, { isolated: true }])
  test(`a row operation takes the table of a transaction with ${JSON.stringify(options)}, read from the state or without taking it`, async () => {
    const store = thingsStore();
    await store.transact(() => {
      const rows = store.state.tables.things;
      store.removeRow('things', rows, 0);
      // The table of the transaction, once it has it.
      const own = untrackedMember(store.state.tables, 'things');
      assert.equal(own, rows);
      store.insertRow('things', own, { id: 'c' });
    }, options);
    assert.deepEqual(idsOf(store.state.tables.things), ['b', 'c']);
  });

for (const section of ['tables', 'mappings'])
  for (const taken of [false, true])
    test(`a committed member of ${section} changed in place fails the isolated transaction that ${taken ? 'took' : 'did not take'} it`, async () => {
      const store = thingsStore();
      await assert.rejects(
        store.transact(
          () => {
            const member = untrackedMember(store.state[section], 'things');
            if (taken) assert.notEqual(store.state[section].things, member);
            (section === 'tables' ? member[0] : member).displayName = 'changed';
          },
          { isolated: true },
        ),
        taken
          ? new RegExp(`State tracking: ${section}\\.things of the state the transaction began on changed`)
          : new RegExp(`State tracking: ${section}\\.things changed without being handed out`),
      );
    });
