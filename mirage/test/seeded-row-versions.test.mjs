// @test-kind contract: every row of a Dataverse table has a versionnumber, which the organization gives on a write; Mirage's own rule is when a seeded row, or one that is created through the store, gets it
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { clientCredentialsToken, gateState, startGate } from '../test-sdk/harness.mjs';

const WIDGET = '22222222-2222-4222-8222-222222222222';
const SETS = ['widgets', 'sdkmessages', 'sdkmessagefilters', 'privileges', 'roles', 'systemusers', 'organizations'];

async function start(t, state) {
  const gate = await startGate({ state });
  t.after(() => gate.close());
  const token = await clientCredentialsToken(gate);
  const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const response = await fetch(`${gate.origin}/api/data/v9.2/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const rows = () =>
    Object.entries(gate.store.state.tables).flatMap(([table, stored]) =>
      stored.map((row) => ({ table, row, version: row.versionnumber })),
    );
  return { call, rows, store: gate.store };
}
const seeded = () => {
  const state = gateState();
  state.tables.widget = [{ widgetid: WIDGET, name: 'Invented' }];
  return state;
};

test('a query on versionnumber finds the seeded rows, and each row has a version of its own', async (t) => {
  const { call, rows, store } = await start(t, seeded());
  for (const set of SETS) {
    const all = await call(`${set}?$count=true&$top=1`);
    const versioned = await call(`${set}?$count=true&$top=1&$filter=versionnumber gt 0`);
    assert.ok(all.body['@odata.count'] > 0, set);
    assert.equal(versioned.body['@odata.count'], all.body['@odata.count'], set);
  }
  const versions = rows().map(({ version }) => version);
  assert.ok(versions.every((version) => Number.isSafeInteger(version) && version > 0));
  assert.equal(new Set(versions).size, versions.length);
  assert.equal(store.state.rowVersion, Math.max(...versions));
});

test('the versions of a data pack stay, and the other rows get higher ones', async (t) => {
  const state = seeded();
  state.tables.widget.push({ widgetid: WIDGET.replaceAll('2', '3'), name: 'Versioned', versionnumber: 70_000 });
  const { rows } = await start(t, state);
  const widgets = rows().filter(({ table }) => table === 'widget');
  assert.equal(widgets[1].version, 70_000);
  assert.ok(widgets[0].version > 70_000);
});

test('a later start keeps every version, so an ETag read before it is good for If-Match', async (t) => {
  const first = await start(t, seeded());
  const before = new Map(first.rows().map(({ table, row, version }) => [`${table} ${JSON.stringify(row)}`, version]));
  const { '@odata.etag': etag } = (await first.call(`widgets(${WIDGET})`)).body;
  const second = await start(t, first.store.snapshot());
  const after = new Map(second.rows().map(({ table, row, version }) => [`${table} ${JSON.stringify(row)}`, version]));
  assert.deepEqual(after, before);
  assert.equal(second.store.state.rowVersion, Math.max(...before.values()), 'a start takes no version');
  const patch = (name) =>
    second.call(`widgets(${WIDGET})`, { method: 'PATCH', body: { name }, headers: { 'if-match': etag } });
  assert.equal((await patch('Changed')).status, 204);
  assert.equal((await patch('Changed again')).status, 412, 'the write took the next version');
});

test('the privileges of a table that is made on a running organization have versions too', async (t) => {
  const { call, rows } = await start(t, seeded());
  const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
  const made = await call('EntityDefinitions', {
    method: 'POST',
    body: {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
      SchemaName: 'new_Gizmo',
      DisplayName: label('Gizmo'),
      DisplayCollectionName: label('Gizmos'),
      OwnershipType: 'UserOwned',
      IsActivity: false,
      HasActivities: false,
      HasNotes: false,
      Attributes: [
        {
          '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
          SchemaName: 'new_Name',
          IsPrimaryName: true,
          MaxLength: 100,
          DisplayName: label('Name'),
        },
      ],
    },
  });
  assert.equal(made.status, 204, JSON.stringify(made.body));
  assert.ok(rows().some(({ row }) => row.name === 'prvReadnew_Gizmo'));
  assert.deepEqual(
    rows().filter(({ version }) => !(version > 0)),
    [],
  );
});

test('a row that is created through the store has the next version at once, and so has its related row', async (t) => {
  const { call, store } = await start(t, seeded());
  const before = store.state.rowVersion;
  const made = await store.create('widget', { name: 'Made', widget_gadgets: [{ name: 'Part' }] }, { admin: true });
  const [part] = store.state.tables.gadget;
  assert.deepEqual([made.versionnumber, part.versionnumber], [before + 1, before + 2]);
  assert.equal(store.state.rowVersion, before + 2);
  const found = await call(`widgets?$select=name&$filter=versionnumber eq ${made.versionnumber}`);
  assert.deepEqual(
    found.body.value.map((row) => [row.name, row['@odata.etag']]),
    [['Made', `W/"${made.versionnumber}"`]],
  );
});

test('the rows that a create or an association writes beside its own have versions too', async (t) => {
  const state = seeded();
  const guid = { dataverseType: 'uniqueidentifier' };
  state.mappings.account = {
    entitySet: 'accounts',
    idColumn: 'accountid',
    nameColumn: 'name',
    fields: { accountid: guid, name: { dataverseType: 'nvarchar' } },
  };
  state.mappings.customeraddress = {
    entitySet: 'customeraddresses',
    idColumn: 'customeraddressid',
    nameColumn: 'name',
    fields: { customeraddressid: guid, name: { dataverseType: 'nvarchar' } },
  };
  state.mappings.widget_account = {
    entitySet: 'widget_accounts',
    idColumn: 'widget_accountid',
    intersect: true,
    fields: { widget_accountid: guid, widgetid: guid, accountid: guid },
  };
  state.mappings.widget.relationships.widget_account = {
    entity: 'account',
    from: 'widgetid',
    to: 'accountid',
    many: true,
    schemaName: 'widget_account',
    intersect: { entity: 'widget_account', from: 'widgetid', to: 'accountid' },
  };
  Object.assign(state.tables, { account: [], customeraddress: [], widget_account: [] });
  const { store, rows } = await start(t, state);
  const { accountid } = await store.create('account', { name: 'Invented' }, { admin: true });
  await store.associate('widget', WIDGET, 'widget_account', accountid, { admin: true });
  const written = rows().filter(({ table }) => ['account', 'customeraddress', 'widget_account'].includes(table));
  assert.deepEqual([...new Set(written.map(({ table }) => table))].sort(), [
    'account',
    'customeraddress',
    'widget_account',
  ]);
  const versions = written.map(({ version }) => version);
  assert.ok(versions.every(Number.isSafeInteger));
  assert.equal(new Set(versions).size, versions.length);
});

test('a store without an organization gives a created row no version', async () => {
  const store = await new DataStore({ state: seeded() }).init();
  const made = await store.create('widget', { name: 'Made' }, { admin: true });
  assert.equal(made.versionnumber, undefined);
  assert.equal(store.state.rowVersion, undefined);
});
