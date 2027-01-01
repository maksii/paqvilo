// @test-kind contract: the rows an organization is seeded with do not depend on the organizations seeded before it in the process, and every store owns its rows; what a process keeps between seeds is Paqvilo's own design
// lib/dataverse-plugin-registration.mjs keeps the complete message and filter row lists of an organization for the
// process (seedLists) and gives each store copies; lib/dataverse-security.mjs keeps the ids of the role grants of each
// privilege (grantPlans). The first seed here builds what the later ones take, so a later store that equals the first
// proves the copy, and a store whose facts differ proves the key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { install } from '../lib/dataverse-plugin-registration.mjs';
import { ensureSecurityModel } from '../lib/dataverse-security.mjs';
import { fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { uuidV5 } from '../lib/uuid-v5.mjs';

// No other test of this process seeds these organizations: the first seed here builds every row.
const ORG = 'bbbbbbbb-0000-4000-8000-0000000000e1';
const SECURED = 'bbbbbbbb-0000-4000-8000-0000000000e2';
const widget = () => ({
  logicalName: 'contoso_widget',
  entitySet: 'contoso_widgets',
  idColumn: 'contoso_widgetid',
  fields: { contoso_name: { dataverseType: 'nvarchar' } },
  relationships: {},
});
const NAMES = ['WhoAmI', 'OnExternalCreated', 'OnExternalUpdated', 'OnExternalDeleted'];

async function seeded({ mappings = { contoso_widget: widget() }, tables = {} } = {}) {
  const state = emptyState();
  Object.assign(state.mappings, mappings);
  Object.assign(state.tables, { organization: [{ organizationid: ORG }] }, tables);
  const store = await new DataStore({ state }).init();
  const api = {
    store,
    registry: { names: () => NAMES },
    recordHooks: { add() {} },
    principals: { holdsRole: () => false, privileges: () => new Map() },
  };
  await install(api);
  return store;
}
const TABLES = ['sdkmessage', 'sdkmessagefilter'];
const rowsOf = (store) => TABLES.map((table) => store.tableRows(table));
const text = (store) => JSON.stringify(rowsOf(store));
const byId = (rows, column) => new Map(rows.map((row) => [row[column], row]));

test('a later organization gets the message and filter rows of the first, and owns every one of them', async () => {
  const first = await seeded();
  const built = text(first);
  assert.ok(first.tableRows('sdkmessage').length > 100 && first.tableRows('sdkmessagefilter').length > 20);

  const second = await seeded();
  assert.equal(text(second), built, 'the same rows, with their columns and their order');
  for (const [at, rows] of rowsOf(first).entries()) {
    const others = rowsOf(second)[at];
    assert.ok(
      rows.every((row, index) => row !== others[index]),
      `no ${TABLES[at]} row of a store is a row of another`,
    );
    assert.ok([...rows, ...others].every((row) => !Object.isFrozen(row)));
  }

  // Both stores change, remove and add rows: the next organization has them as they were built.
  for (const store of [first, second])
    await store.transact(() => {
      for (const table of TABLES) {
        const rows = store.state.tables[table];
        Object.assign(rows[0], { name: 'Changed', availability: 7, note: 'own' });
        rows.splice(1, 2);
        rows.push({ [`${table}id`]: 'cccccccc-0000-4000-8000-000000000001', name: 'Own row' });
      }
    });
  const third = await seeded();
  assert.equal(text(third), built);
});

test('an organization whose tables hold rows already keeps the equal ones, replaces the changed ones and keeps its own', async () => {
  const fresh = await seeded();
  const [messages, filters] = rowsOf(fresh).map((rows) => structuredClone(rows));
  const own = { sdkmessageid: 'cccccccc-0000-4000-8000-000000000002', name: 'contoso_Own' };
  const changed = { ...messages[3], availability: 99 };
  // A state of an earlier start: one row differs from the seed, one is missing, one is the organization's own.
  const earlier = [messages[0], own, changed, ...messages.slice(5)];
  const store = await seeded({ tables: { sdkmessage: structuredClone(earlier), sdkmessagefilter: filters.slice(2) } });

  const after = store.tableRows('sdkmessage');
  const wanted = byId(messages, 'sdkmessageid'),
    got = byId(after, 'sdkmessageid');
  assert.equal(after.length, messages.length + 1, 'every seeded message once, and the own row');
  assert.deepEqual(got.get(own.sdkmessageid), own);
  for (const [id, row] of wanted) assert.deepEqual(got.get(id), row, row.name);
  // The rows that were equal kept their places; the changed one and the missing ones follow them in the seed's order.
  const ids = (rows) => rows.map((row) => row.sdkmessageid);
  assert.deepEqual(ids(after.slice(0, 3)), [messages[0].sdkmessageid, own.sdkmessageid, messages[5].sdkmessageid]);
  assert.deepEqual(ids(after.slice(-4)), ids(messages.slice(1, 5)));
  assert.equal(got.get(changed.sdkmessageid).availability, messages[3].availability);
  assert.equal(
    JSON.stringify(byId(store.tableRows('sdkmessagefilter'), 'sdkmessagefilterid')),
    JSON.stringify(byId(filters, 'sdkmessagefilterid')),
    'the filter rows that were missing are back',
  );
  assert.ok(after.every((row) => !Object.isFrozen(row)));

  // The organization seeded next is not one of these rows either.
  assert.equal(text(await seeded()), text(fresh));
});

test('an organization with a custom API gets rows of its own, and the next one the kept rows again', async () => {
  const plain = text(await seeded());
  const customapi = [
    {
      customapiid: 'cccccccc-0000-4000-8000-000000000003',
      uniquename: 'contoso_Approve',
      name: 'Approve',
      bindingtype: 0,
      allowedcustomprocessingsteptype: 2,
    },
  ];
  const withApi = await seeded({ tables: { customapi } });
  const names = withApi.tableRows('sdkmessage').map((row) => row.name);
  assert.ok(names.includes('contoso_Approve'), 'the message of the custom API');
  const common = withApi.tableRows('sdkmessage').filter((row) => row.name !== 'contoso_Approve');
  assert.equal(JSON.stringify(common), JSON.stringify(JSON.parse(plain)[0]));
  assert.equal(text(await seeded()), plain, 'no later organization has the custom API message');
});

const SETTINGS = {
  organizationId: SECURED,
  tenantId: 'tenant-test',
  uniqueName: 'testorg',
  friendlyName: 'Test Org',
  version: '9.2.25041.00000',
  users: [{ objectId: 'aaaaaaaa-0000-4000-8000-000000000001', upn: 'admin@example.test', displayName: 'Admin' }],
};
async function secured(tables = {}) {
  const state = emptyState();
  state.mappings.contoso_widget = widget();
  state.tables.contoso_widget = [];
  Object.assign(state.tables, tables);
  const store = new DataStore({ state, clock: fixedClock(), ids: sequentialIds() });
  await ensureSecurityModel(store, SETTINGS);
  return store;
}
const SECURITY = ['privilege', 'roleprivileges', 'role'];
const security = (store) => JSON.stringify(SECURITY.map((table) => store.tableRows(table)));

test('the grants of a privilege follow its id in each organization, whatever an earlier one of the process had', async () => {
  const first = await secured();
  const built = security(first);
  const read = first.tableRows('privilege').find((row) => row.name === 'prvActOnBehalfOfAnotherUser');
  assert.ok(read, 'a privilege every organization has');
  const grantsOf = (store, id) =>
    store.tableRows('roleprivileges').filter((row) => (row.privilegeid?.id ?? row.privilegeid) === id);
  const firstGrants = grantsOf(first, read.privilegeid);
  assert.ok(firstGrants.length > 0, 'a role holds it');
  for (const grant of firstGrants)
    assert.equal(grant.roleprivilegeid, uuidV5(grant.roleid?.id ?? grant.roleid, read.privilegeid));

  // A state that has the privilege under another id: its grants are derived from that id.
  const own = 'cccccccc-0000-4000-8000-000000000004';
  const second = await secured({ privilege: [{ ...structuredClone(read), privilegeid: own }] });
  const secondGrants = grantsOf(second, own);
  assert.equal(secondGrants.length, firstGrants.length);
  assert.equal(grantsOf(second, read.privilegeid).length, 0);
  for (const grant of secondGrants) assert.equal(grant.roleprivilegeid, uuidV5(grant.roleid?.id ?? grant.roleid, own));
  assert.equal(second.tableRows('privilege').filter((row) => row.name === read.name).length, 1);

  // The next organization is the first again, and shares no row with it.
  const third = await secured();
  assert.equal(security(third), built);
  for (const table of SECURITY) {
    const rows = first.tableRows(table),
      others = third.tableRows(table);
    assert.ok(
      rows.every((row, index) => row !== others[index]),
      table,
    );
  }
});
