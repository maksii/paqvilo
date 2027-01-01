// @test-kind contract: the message filter rows a store is seeded with do not depend on the stores seeded before it in the process, and every store owns its rows
// lib/dataverse-plugin-registration.mjs keeps the filter rows of a table for the process (tableFilters) and gives each
// store copies. The first seed of a kind of table in this process builds its rows; every later one here takes the kept
// ones, so a later store that equals the first proves the copy, and a table whose mapping differs proves the key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { install, resyncMessageFilters } from '../lib/dataverse-plugin-registration.mjs';
import { uuidV5 } from '../lib/uuid-v5.mjs';

// No other test of this process seeds this organization: its first seed here builds every row.
const ORG = 'bbbbbbbb-0000-4000-8000-0000000000f1';
const widget = (facts = {}) => ({
  logicalName: 'contoso_widget',
  entitySet: 'contoso_widgets',
  idColumn: 'contoso_widgetid',
  fields: { contoso_name: { dataverseType: 'nvarchar' } },
  relationships: {},
  ...facts,
});
const account = { logicalName: 'account', entitySet: 'accounts', idColumn: 'accountid', fields: {}, relationships: {} };

async function seeded(mappings, dataverse) {
  const state = emptyState();
  Object.assign(state.mappings, mappings);
  state.tables.organization = [{ organizationid: ORG }];
  if (dataverse) state.dataverse = { ...state.dataverse, ...dataverse };
  const store = await new DataStore({ state }).init();
  const api = {
    store,
    registry: { names: () => ['WhoAmI', 'OnExternalCreated', 'OnExternalUpdated', 'OnExternalDeleted'] },
    recordHooks: { add() {} },
    principals: { holdsRole: () => false, privileges: () => new Map() },
  };
  await install(api);
  return { store, api };
}
const filters = ({ store }) => store.tableRows('sdkmessagefilter');
const seededRows = ({ store }) => JSON.stringify([store.tableRows('sdkmessage'), store.tableRows('sdkmessagefilter')]);
// The filter rows of the custom table, each with the name of its message.
function widgetFilters(runtime) {
  const names = new Map(runtime.store.tableRows('sdkmessage').map((row) => [row.sdkmessageid, row.name]));
  return filters(runtime)
    .filter((row) => row.primaryobjecttypecode === 'contoso_widget')
    .map((row) => ({ ...row, message: names.get(row.sdkmessageid) }));
}
const messages = (runtime) => widgetFilters(runtime).map((row) => row.message);

test('a later store is seeded with the rows of the first, and each store owns its rows', async () => {
  const mappings = () => ({ contoso_widget: widget(), account: { ...account } });
  const first = await seeded(mappings());
  const built = seededRows(first);
  assert.ok(filters(first).length > 20, 'the tables have filter rows');
  const update = widgetFilters(first).find((row) => row.message === 'Update');
  assert.equal(update.sdkmessagefilterid, uuidV5(ORG, 'sdkmessagefilter:Update:contoso_widget'));
  assert.equal(update.organizationid, ORG);

  const second = await seeded(mappings());
  assert.equal(seededRows(second), built, 'the same rows, with their columns in the same order');
  const [ofFirst, ofSecond] = [filters(first), filters(second)];
  assert.ok(
    ofFirst.every((row, at) => row !== ofSecond[at]),
    'no row of a store is a row of another',
  );
  assert.ok(ofSecond.every((row) => !Object.isFrozen(row)));

  // Both stores change their rows, the one whose seed built them too: the next store has them as they were built.
  for (const row of [...ofFirst, ...ofSecond])
    Object.assign(row, { availability: 7, iscustomprocessingstepallowed: null, note: 'own' });
  const third = await seeded(mappings());
  assert.equal(seededRows(third), built);

  // A reseed of a store finds its rows equal to the ones it would write, and keeps them.
  const kept = [...filters(third)];
  await third.store.transact(() => resyncMessageFilters(third.api));
  assert.equal(seededRows(third), built);
  assert.ok(filters(third).every((row, at) => row === kept[at]));
});

test('a table whose mapping differs gets its own rows, whichever store was seeded first', async () => {
  const kinds = {
    organizationOwned: widget(),
    userOwned: widget({ fields: { contoso_name: { dataverseType: 'nvarchar' }, ownerid: { dataverseType: 'owner' } } }),
    elastic: widget({ tableType: 'Elastic' }),
    virtual: widget({ isVirtual: true }),
    external: widget({ dataSourceId: 'cccccccc-0000-4000-8000-000000000001' }),
    intersect: widget({ intersect: true }),
    // A value that is no boolean is the value of the rows, as it was: such a table's rows are never kept.
    intersectValue: widget({ intersect: 'contoso_widget_account' }),
  };
  const rowsOf = async (kind) => JSON.stringify(widgetFilters(await seeded({ contoso_widget: structuredClone(kind) })));
  const names = Object.keys(kinds);
  // Each kind after every other kind, then again: its rows are those of its first seed, and of no other kind.
  const built = {};
  for (const name of [...names, ...names.toReversed(), ...names]) {
    const rows = await rowsOf(kinds[name]);
    built[name] ??= rows;
    assert.equal(rows, built[name], `${name} after other kinds`);
  }
  // A virtual table and one of an external data source have the same messages.
  assert.equal(built.external, built.virtual);
  assert.equal(new Set(Object.values(built)).size, names.length - 1, 'every other kind has rows of its own');

  const of = async (name) => seeded({ contoso_widget: structuredClone(kinds[name]) });
  assert.ok(!messages(await of('organizationOwned')).includes('Assign'));
  assert.ok(messages(await of('userOwned')).includes('Assign'));
  assert.ok(messages(await of('virtual')).includes('OnExternalCreated'));
  assert.deepEqual(messages(await of('intersect')), ['RetrieveMultiple']);
  assert.deepEqual(
    widgetFilters(await of('intersect')).map((row) => row.iscustomprocessingstepallowed),
    [true],
  );
  assert.deepEqual(
    widgetFilters(await of('intersectValue')).map((row) => row.iscustomprocessingstepallowed),
    ['contoso_widget_account'],
  );
});

test('an availability that a source states is in the rows of its store alone', async () => {
  const availabilityOf = (runtime) => widgetFilters(runtime).find((row) => row.message === 'Update').availability;
  const stated = { pluginSourceAvailability: { update: { message: 1, filters: { contoso_widget: 2 } } } };
  const plain = await seeded({ contoso_widget: widget() });
  assert.equal(availabilityOf(plain), 0);
  assert.equal(availabilityOf(await seeded({ contoso_widget: widget() }, stated)), 2);
  const after = await seeded({ contoso_widget: widget() });
  assert.equal(availabilityOf(after), 0);
  assert.equal(seededRows(after), seededRows(plain));
});
