// @test-kind contract: the kept entity set owners of a mappings container answer what a scan of every mapping answers, after every way a table is registered, removed or renamed, in a transaction and outside one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { entitySetMapping, entitySetOwner, entitySetOwners } from '../lib/dataverse-values.mjs';
import { untrackedEntries } from '../lib/state-tracking.mjs';

// The search these answers replace: the last mapping with the set name, of every mapping read.
const scanned = (mappings, set) =>
  untrackedEntries(mappings ?? {}).findLast(([, mapping]) => mapping?.entitySet === set)?.[0];
const SETS = ['x_items', 'x_groups', 'x_things', 'x_shared', 'x_renamed', 'x_gone', undefined, null, '', Number.NaN, 7];
const fixture = () => ({
  x_item: { idColumn: 'x_itemid', entitySet: 'x_items' },
  x_group: { idColumn: 'x_groupid', entitySet: 'x_groups' },
  x_first: { idColumn: 'x_firstid', entitySet: 'x_shared' },
  x_second: { idColumn: 'x_secondid', entitySet: 'x_shared' },
  x_bare: { idColumn: 'x_bareid' },
});
const CHANGES = {
  'a table is added with a new set name': (mappings) => (mappings.x_thing = { entitySet: 'x_things' }),
  'a table is added with a taken set name': (mappings) => (mappings.x_third = { entitySet: 'x_items' }),
  'a table is added without a set name': (mappings) => (mappings.x_plain = {}),
  'the last table of a shared set name is removed': (mappings) => delete mappings.x_second,
  'the only table of a set name is removed': (mappings) => delete mappings.x_group,
  'a set name changes in place': (mappings) => (mappings.x_item.entitySet = 'x_renamed'),
  'a set name is removed in place': (mappings) => delete mappings.x_item.entitySet,
  'a set name is given in place': (mappings) => (mappings.x_bare.entitySet = 'x_groups'),
  'a mapping is replaced by one with another set name': (mappings) => (mappings.x_group = { entitySet: 'x_gone' }),
  'a mapping is replaced by an equal copy': (mappings) => (mappings.x_group = { ...mappings.x_group }),
  'two tables exchange their set names': (mappings) => {
    [mappings.x_item.entitySet, mappings.x_group.entitySet] = [mappings.x_group.entitySet, mappings.x_item.entitySet];
  },
  'the tables of a shared set name change their order': (mappings) => {
    const first = mappings.x_first;
    delete mappings.x_first;
    mappings.x_first = first;
  },
  'a table is removed and another added': (mappings) => {
    delete mappings.x_bare;
    mappings.x_other = { entitySet: 'x_items' };
  },
  'a table gets a number as its name': (mappings) => (mappings[7] = { entitySet: 'x_items' }),
  'a set name is no text': (mappings) => (mappings.x_bare.entitySet = 7),
};
const assertOwners = (mappings, message) => {
  for (const set of SETS) assert.equal(entitySetOwner(mappings, set), scanned(mappings, set), `${message}: ${set}`);
};

test('the owner of every set name is the scanned one after each change of the mappings', () => {
  for (const [name, change] of Object.entries(CHANGES)) {
    const mappings = fixture();
    assertOwners(mappings, `${name}, before`);
    const kept = entitySetOwners(mappings);
    assert.equal(entitySetOwners(mappings), kept, `${name}: unchanged mappings keep the answer`);
    change(mappings);
    assertOwners(mappings, name);
    assertOwners(mappings, `${name}, asked again`);
    assert.equal(entitySetOwners(mappings), entitySetOwners(mappings), `${name}: the new answer is kept`);
  }
  // Each change after the one before, on one container; one that needs a table an earlier change removed is left out.
  const mappings = fixture();
  let applied = 0;
  for (const [name, change] of Object.entries(CHANGES)) {
    try {
      change(mappings);
      applied++;
    } catch (error) {
      assert.equal(error.name, 'TypeError', name);
    }
    assertOwners(mappings, `in sequence: ${name}`);
  }
  assert.ok(applied > 10);
});

test('a container that is not read member by member is scanned as before', () => {
  for (const mappings of [undefined, null, 'x_items', 7, [{ entitySet: 'x_items' }], new Map([['x', {}]])]) {
    assert.equal(entitySetOwners(mappings), null);
    if (mappings !== 'x_items' && mappings !== 7) assertOwners(mappings, String(mappings));
  }
  // Inherited members are no tables of the container, and a scan reads its own members only.
  const inherited = Object.create({ x_parent: { entitySet: 'x_items' } });
  inherited.x_own = { entitySet: 'x_groups' };
  assert.equal(entitySetOwners(inherited), null);
  assertOwners(inherited, 'inherited');
  // A member that is no mapping has no set name: it answers for undefined, as in the scan.
  const holed = { ...fixture(), x_none: null, x_last: undefined };
  assertOwners(holed, 'members that are no mappings');
  assert.equal(entitySetOwners(holed).nullish, true);
  assert.equal(entitySetOwners(fixture()).nullish, false);
  // A table without a logical name of its own is named by its key.
  assert.equal(entitySetMapping(fixture(), 'x_shared').logicalName, 'x_second');
  assert.equal(entitySetMapping(fixture(), 'x_absent'), undefined);
});

// A state file may not hold two tables with one set name; a running store gets the second one from the metadata Web API.
const storeOf = () => {
  const state = emptyState();
  Object.assign(state.mappings, fixture());
  state.mappings.x_second.entitySet = 'x_seconds';
  for (const name of Object.keys(state.mappings)) state.tables[name] = [];
  const store = new DataStore({ state });
  store.state.mappings.x_second.entitySet = 'x_shared';
  return store;
};
// What resolveMapping answers for a set name, or the error it throws.
const resolved = (store, set) => {
  try {
    return store.resolveMapping(set, { readOnly: true }).logicalName;
  } catch (error) {
    return `${error.name}: ${error.code ?? error.message}`;
  }
};
const TEXT_SETS = SETS.filter((set) => typeof set === 'string' && set !== '');
const assertResolved = (store, message) => {
  for (const set of TEXT_SETS) {
    const owner = scanned(store.state.mappings, set);
    // A set name no mapping has resolves as a table name, which is unknown here.
    if (owner !== undefined) assert.equal(resolved(store, set), owner, `${message}: ${set}`);
    else assert.match(resolved(store, set), /^DataError/, `${message}: ${set}`);
    assert.equal(entitySetOwner(store.state.mappings, set), owner, `${message}: ${set}`);
  }
};

for (const options of [null, {}, { tracked: true }, { incremental: true }, { isolated: true }])
  test(`a store resolves set names as scanned after each change ${options ? 'in a transaction ' + JSON.stringify(options) : 'outside a transaction'}`, async () => {
    for (const [name, change] of Object.entries(CHANGES)) {
      const store = storeOf();
      assertResolved(store, `${name}, before`);
      if (!options) {
        change(store.state.mappings);
        assertResolved(store, name);
        continue;
      }
      // Rolled back: the committed mappings answer again.
      const before = TEXT_SETS.map((set) => resolved(store, set));
      await assert.rejects(
        store.transact(() => {
          assertResolved(store, `${name}, in the transaction before the change`);
          change(store.state.mappings);
          assertResolved(store, `${name}, in the transaction`);
          throw new Error('Invented failure');
        }, options),
        /Invented failure/,
      );
      assert.deepEqual(
        TEXT_SETS.map((set) => resolved(store, set)),
        before,
        `${name}: after the rollback`,
      );
      assertResolved(store, `${name}, after the rollback`);
      await store.transact(() => {
        change(store.state.mappings);
        assertResolved(store, `${name}, in the committing transaction`);
      }, options);
      assertResolved(store, `${name}, committed`);
    }
  });

test('a replaced state answers from its own mappings', async () => {
  const store = storeOf();
  assert.equal(resolved(store, 'x_shared'), 'x_second');
  const next = emptyState();
  next.mappings.x_new = { idColumn: 'x_newid', entitySet: 'x_shared' };
  next.tables.x_new = [];
  await store.replaceState(next);
  assert.equal(resolved(store, 'x_shared'), 'x_new');
  assert.match(resolved(store, 'x_items'), /^DataError/);
  assert.equal(entitySetOwner(store.state.mappings, 'x_items'), undefined);
});

test('a member that is no mapping fails the search of a store as it did', () => {
  const store = storeOf();
  store.state.mappings.x_none = null;
  assert.match(resolved(store, 'x_items'), /^TypeError/);
  assert.equal(resolved(store, 'x_item'), 'x_item', 'a table name is found without the search');
  delete store.state.mappings.x_none;
  assert.equal(resolved(store, 'x_items'), 'x_item');
});
