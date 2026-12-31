// @test-kind contract: what a failed transaction without options leaves in memory and in the state file is Paqvilo's own design
// A transaction without options copies the whole state first (DataStore#backupState) and its rollback restores a copy
// of that backup. These tests pin what callers can observe of the rollback, however the store reaches that state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
// The value with its own keys in their order and the kinds JSON does not keep, so that two states compare exactly.
import { exact } from './support/exact-value.mjs';

const seed = () => ({
  mappings: {
    widget: { logicalName: 'widget', entitySet: 'widgets', idColumn: 'widgetid', nameColumn: 'name', fields: {} },
    part: { logicalName: 'part', entitySet: 'parts', idColumn: 'partid', nameColumn: 'name', fields: {} },
  },
  tables: {
    widget: [
      { widgetid: 'one', name: 'One', owner: { id: 'u1', tags: ['a', { deep: 1 }] }, qty: 1 },
      { name: 'Two', widgetid: 'two', qty: 2 },
    ],
    part: [{ partid: 'p1', name: 'Part' }],
  },
  settings: { permissionMode: 'enforce', zeta: 1, alpha: [3, 2, 1] },
});

// Every kind of change a callback can make, also through references it held before the transaction began.
function scramble(store, held) {
  const { state } = store;
  held.row.name = 'Changed through a held row';
  held.rows.push({ widgetid: 'three', name: 'Three' });
  held.rows.reverse();
  state.tables.widget[0].owner = null;
  held.nested.tags[1].deep = 2;
  delete state.tables.part;
  state.tables.added = [{ addedid: 'a' }];
  state.mappings.widget.fields.name = { dataverseType: 'nvarchar' };
  delete state.mappings.part;
  delete state.settings.zeta;
  state.settings.zeta = 'moved to the end';
  state.settings.alpha.length = 1;
  state.extra = { section: true };
  state.rowVersion = (state.rowVersion ?? 0) + 5;
}
const holdOf = (store) => {
  const rows = store.state.tables.widget;
  return { state: store.state, rows, row: rows[0], nested: rows[0].owner };
};

test('a failed transaction without options restores the state exactly and hands out new objects', async () => {
  const store = new DataStore({ state: seed() });
  const before = exact(store.state),
    held = holdOf(store),
    copies = store.work.stateCopies,
    rollbacks = store.rollbacks ?? 0;
  await assert.rejects(
    store.transact(() => {
      scramble(store, held);
      throw new Error('Rejected midway');
    }),
    /Rejected midway/,
  );
  assert.deepEqual(exact(store.state), before);
  // One whole copy per transaction, and no object of the restored state is one the callback changed.
  assert.equal(store.work.stateCopies - copies, 1);
  assert.equal(store.rollbacks - rollbacks, 1);
  assert.notEqual(store.state, held.state);
  assert.notEqual(store.state.tables, held.state.tables);
  assert.notEqual(store.state.tables.widget, held.rows);
  assert.notEqual(store.state.tables.widget[0], held.row);
  assert.notEqual(store.state.tables.widget[0].owner, held.nested);
  assert.equal(held.row.name, 'Changed through a held row');

  // The restored state is rolled back to again, and then committed to, like any other.
  const again = holdOf(store);
  await assert.rejects(
    store.transact(async () => {
      scramble(store, again);
      await null;
      throw new Error('Rejected again');
    }),
    /Rejected again/,
  );
  assert.deepEqual(exact(store.state), before);
  assert.notEqual(store.state, again.state);
  assert.equal(store.work.stateCopies - copies, 2);
  await store.transact(() => {
    store.state.tables.widget[0].name = 'Committed';
  });
  const committed = seed();
  committed.tables.widget[0].name = 'Committed';
  assert.deepEqual(store.state.tables, committed.tables);
  assert.deepEqual(store.snapshot().tables, committed.tables);
});

test('a failed transaction restores values JSON does not keep, and the order of keys', async () => {
  const state = seed();
  state.tables.widget[0].facts = {
    when: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)),
    index: new Map([['k', { list: [1, 2] }]]),
    bytes: new Uint8Array([1, 2, 3]),
    missing: undefined,
    zero: -0,
    big: 12345678901234567890n,
    sparse: [1, , 3], // eslint-disable-line no-sparse-arrays
  };
  const store = new DataStore({ state });
  const before = exact(store.state),
    facts = exact(store.state.tables.widget[0].facts);
  assert.deepEqual(facts, exact(state.tables.widget[0].facts));
  await assert.rejects(
    store.transact(() => {
      const kept = store.state.tables.widget[0].facts;
      kept.when.setUTCFullYear(1999);
      kept.index.set('other', 1);
      kept.bytes[0] = 9;
      delete kept.missing;
      kept.zero = 0;
      kept.sparse[1] = 2;
      throw new Error('Rejected');
    }),
    /Rejected/,
  );
  assert.deepEqual(exact(store.state), before);
  assert.deepEqual(exact(store.state.tables.widget[0].facts), facts);
  assert.equal(Object.hasOwn(store.state.tables.widget[0].facts, 'missing'), true);
  assert.equal(1 in store.state.tables.widget[0].facts.sparse, false);
});

test('a nested failure that is caught keeps its writes, and one that is not rolls the whole transaction back', async () => {
  const store = new DataStore({ state: seed() });
  const before = exact(store.state);
  await store.transact(async () => {
    store.state.tables.widget[0].qty = 10;
    await assert.rejects(
      store.transact(
        () => {
          store.state.tables.widget[1].qty = 20;
          throw new Error('Inner');
        },
        { nested: true },
      ),
      /Inner/,
    );
  });
  assert.deepEqual(
    store.state.tables.widget.map((row) => row.qty),
    [10, 20],
  );
  const committed = exact(store.state);
  assert.notDeepEqual(committed, before);
  await assert.rejects(
    store.transact(async () => {
      store.state.tables.widget[0].qty = 11;
      await store.transact(
        () => {
          store.state.tables.widget[1].qty = 21;
          throw new Error('Inner, not caught');
        },
        { nested: true },
      );
    }),
    /Inner, not caught/,
  );
  assert.deepEqual(exact(store.state), committed);
});

for (const [name, persistence] of [
  ['a plain JSON file', undefined],
  ['a journal', { journalThresholdBytes: 0 }],
])
  test(`a failed transaction and a failed save leave ${name} and the state as they were`, async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-rollback-copy-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'state.json');
    const store = await new DataStore({ file, persistence, state: seed() }).init();
    await store.transact(() => {
      store.state.tables.widget[0].qty = 5;
    });
    const before = exact(store.state),
      saved = await fs.readFile(file);

    await assert.rejects(
      store.transact(() => {
        scramble(store, holdOf(store));
        throw new Error('Rejected midway');
      }),
      /Rejected midway/,
    );
    assert.deepEqual(exact(store.state), before);
    assert.equal((await fs.readFile(file)).equals(saved), true);

    // The save of a finished callback fails: the state goes back to the copy the transaction began on.
    const { appendChanges, prepareCheckpoint } = store.storage;
    for (const method of ['appendChanges', 'prepareCheckpoint'])
      store.storage[method] = async () => {
        throw new Error('Injected save failure');
      };
    const held = holdOf(store);
    await assert.rejects(
      store.transact(() => scramble(store, held)),
      (error) => error.persistenceFailure === true && /Injected save failure/.test(error.message),
    );
    Object.assign(store.storage, { appendChanges, prepareCheckpoint });
    assert.deepEqual(exact(store.state), before);
    assert.notEqual(store.state, held.state);
    assert.equal((await fs.readFile(file)).equals(saved), true);

    // What is committed after the rollbacks is what a restart reads.
    await store.transact(() => {
      store.state.tables.widget[1].name = 'Saved after the rollbacks';
      store.state.tables.part.push({ partid: 'p2', name: 'Second' });
    });
    const restarted = await new DataStore({ file, persistence }).init();
    assert.deepEqual(exact(restarted.state.tables), exact(store.state.tables));
    assert.deepEqual(exact(restarted.state.mappings), exact(store.state.mappings));
    assert.equal(restarted.state.tables.widget[1].name, 'Saved after the rollbacks');
  });
