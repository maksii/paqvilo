// @test-kind unproven: local model of the catalog column declarations and their TDS row encoding; no native capture cited.
// Dataverse TDS catalog: exposed columns per store table and Web API row projection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { buildCatalog, projectRow, systemView } from '../lib/dataverse-tds-catalog.mjs';
import { decodeRow, row } from '../lib/dataverse-tds-types.mjs';
import { FORMATTED, LOOKUP_LOGICAL } from '../lib/webapi-format.mjs';

const lookup = { dataverseType: 'lookup' };

function store() {
  const state = emptyState();
  state.mappings.widget = {
    logicalName: 'widget',
    entitySet: 'widgets',
    idColumn: 'widgetid',
    nameColumn: 'name',
    fields: {
      name: { dataverseType: 'nvarchar', maxLength: 200 },
      notes: { dataverseType: 'memo' },
      price: { dataverseType: 'money' },
      createdon: { dataverseType: 'datetime' },
      active: { dataverseType: 'bit' },
      statuscode: { dataverseType: 'picklist', options: [{ value: 1, label: 'Active', state: 0 }] },
      ownerid: { dataverseType: 'owner' },
      owninguser: lookup,
      attachment: { dataverseType: 'file' },
      tags: { dataverseType: 'multiselectpicklist' },
    },
  };
  // Virtual tables are outside the SQL endpoint.
  state.mappings.sensor = {
    logicalName: 'sensor',
    entitySet: 'sensors',
    idColumn: 'sensorid',
    isVirtual: true,
    fields: { reading: { dataverseType: 'int' } },
  };
  return new DataStore({ state });
}

test('catalog exposes lookups, choices, money and datetime, and skips file, multi-select and virtual tables', () => {
  const catalog = buildCatalog({ store: store() });
  assert.equal(catalog.tables.has('sensor'), false);
  const widget = catalog.tables.get('widget');
  assert.equal(widget.entitySet, 'widgets');
  const cols = Object.fromEntries(widget.columns.map((c) => [c.name, c]));

  assert.equal(cols.widgetid.nullable, false);
  assert.equal(cols.ownerid.sqlType, 'uniqueidentifier');
  assert.deepEqual(cols.ownerid.source, { kind: 'attribute', attribute: '_ownerid_value' });
  assert.equal(cols.owneridname.source.kind, 'lookupName');
  assert.deepEqual([cols.owneridtype.source.kind, cols.owneridtype.sqlType], ['lookupType', 'int']);
  assert.equal(cols.owninguser.sqlType, 'uniqueidentifier');
  assert.equal(cols.owningusername, undefined, 'the owning user has no name column');
  assert.equal(cols.owningusertype, undefined, 'non-polymorphic lookups have no type column');

  assert.equal(cols.statuscode.sqlType, 'int');
  assert.equal(cols.statuscodename.source.kind, 'choiceName');
  assert.deepEqual([cols.price.sqlType, cols.price.precision, cols.price.scale], ['money', 19, 4]);
  assert.equal(cols.createdon.sqlType, 'datetime');
  assert.equal(cols.active.sqlType, 'bit');
  assert.equal(cols.name.length, 200);
  assert.equal(cols.notes.length, -1, 'memo is nvarchar(max)');

  assert.equal(cols.attachment, undefined, 'file columns are excluded');
  assert.equal(cols.tags, undefined, 'multi-select choices are excluded');
});

test('projectRow maps formatted lookup, choice and money values to SQL column names', () => {
  const typeCode = (logical) => ({ systemuser: 8 })[logical];
  const widget = buildCatalog({ store: store(), typeCode }).tables.get('widget');
  const formatted = {
    widgetid: 'w1',
    price: '12.5000',
    createdon: '2026-10-19T08:00:00Z',
    statuscode: 1,
    [`statuscode${FORMATTED}`]: 'Active',
    _ownerid_value: 'u1',
    [`_ownerid_value${FORMATTED}`]: 'Admin',
    [`_ownerid_value${LOOKUP_LOGICAL}`]: 'systemuser',
    _owninguser_value: null,
  };
  const row = projectRow(widget, { widgetid: 'w1', ownerid: 'u1' }, formatted);
  assert.equal(row.widgetid, 'w1');
  assert.equal(row.ownerid, 'u1');
  assert.equal(row.owneridname, 'Admin');
  assert.equal(row.owneridtype, 8);
  assert.equal(row.statuscode, 1);
  assert.equal(row.statuscodename, 'Active');
  assert.equal(row.price, '12.5000');
  assert.equal(row.owninguser, null);
  // A plain column the formatted row omits falls back to the store row.
  assert.equal(projectRow(widget, { name: 'Gear' }, {}).name, 'Gear');
});

test('the metadata views name the tables and the organization; no other view exists', () => {
  const catalog = buildCatalog({ store: store() });
  const tables = [...catalog.tables.keys()].map((name) => [name]);
  assert.deepEqual(systemView(catalog, 'information_schema', 'TABLES').rows, tables);
  assert.deepEqual(systemView(catalog, 'sys', 'tables').rows, tables);
  assert.deepEqual(systemView(catalog, 'sys', 'databases', 'orgsim').rows, [['orgsim']]);
  assert.equal(systemView(catalog, 'information_schema', 'COLUMNS'), null);
});

test('text columns without maxLength are nvarchar(4000) and a 150-character value round-trips', () => {
  const data = store();
  data.state.mappings.widget.fields.label = { dataverseType: 'nvarchar' };
  const widget = buildCatalog({ store: data }).tables.get('widget');
  const label = widget.columns.find((c) => c.name === 'label');
  const columns = [{ name: 'label', type: 'nvarchar', length: label.length }];
  const value = 'l'.repeat(150);
  assert.deepEqual(decodeRow(columns, row(columns, [value])).values, [value]);
  assert.equal(label.length, 4000);
  const cols = Object.fromEntries(widget.columns.map((c) => [c.name, c]));
  assert.equal(cols.owneridname.length, 4000, 'lookup names');
  assert.equal(cols.statuscodename.length, 4000, 'choice names');
  assert.equal(cols.name.length, 200, 'a declared maxLength is kept');
});

test('catalog excludes private storage mappings that have no routable entity set', () => {
  const data = store();
  data.state.mappings.x_private = {
    logicalName: 'x_private',
    idColumn: 'x_privateid',
    fields: { payload: { dataverseType: 'nvarchar' } },
  };
  data.state.mappings.x_empty = { logicalName: 'x_empty', entitySet: '', idColumn: 'x_emptyid', fields: {} };
  const catalog = buildCatalog({ store: data });
  assert.deepEqual([...catalog.tables.keys()], ['widget']);
});

// @test-kind observation: recorded against a live organization, 2026-12, two agreeing runs (account and an own table)
test('the columns stand in the order of their upper-case names, with those the endpoint adds', () => {
  const state = emptyState();
  const lookup = (...targets) => ({ dataverseType: 'lookup', targets });
  const table = (logicalName, fields) => {
    state.mappings[logicalName] = { logicalName, entitySet: `${logicalName}s`, idColumn: `${logicalName}id`, fields };
  };
  const common = {
    versionnumber: { dataverseType: 'bigint' },
    statecode: { dataverseType: 'state' },
    ownerid: { dataverseType: 'owner', targets: ['systemuser', 'team'] },
    owningbusinessunit: lookup('businessunit'),
    owningteam: lookup('team'),
    owninguser: lookup('systemuser'),
    createdby: lookup('systemuser'),
    transactioncurrencyid: lookup('transactioncurrency'),
  };
  table('x_part', {
    ...common,
    x_name: { dataverseType: 'nvarchar' },
    x_box: lookup('x_box'),
    x_account: lookup('account'),
    x_ready: { dataverseType: 'bit' },
    x_readyz: { dataverseType: 'int' },
    x_ready_base: { dataverseType: 'int' },
  });
  table('account', {
    ...common,
    masterid: lookup('account'),
    slaid: lookup('sla'),
    donotsendmm: { dataverseType: 'bit' },
    isprivate: { dataverseType: 'bit', validForRead: false },
    primarycontactid: lookup('contact'),
    x_rootaccountid: lookup('account'),
    entityimage: { dataverseType: 'image' },
    entityimageid: { dataverseType: 'uniqueidentifier' },
    entityimage_url: { dataverseType: 'nvarchar' },
  });
  const { tables } = buildCatalog({ store: new DataStore({ state }) });
  const names = (logical) => tables.get(logical).columns.map(({ name }) => name);
  const last = ['crm_moneyformatstring', 'crm_priceformatstring'];
  assert.deepEqual(names('x_part'), [
    ...['createdby', 'createdbyname', 'createdbyyominame'],
    ...['ownerid', 'owneriddsc', 'owneridname', 'owneridtype', 'owneridyominame'],
    ...['owningbusinessunit', 'owningbusinessunitname', 'owningteam', 'owninguser'],
    ...['statecode', 'statecodename', 'transactioncurrencyid', 'transactioncurrencyidname', 'versionnumber'],
    ...['x_account', 'x_accountname', 'x_accountyominame', 'x_box', 'x_boxname', 'x_name', 'x_partid'],
    ...['x_ready', 'x_readyname', 'x_readyz', 'x_ready_base'],
    ...last,
  ]);
  assert.deepEqual(names('account'), [
    ...['accountid', 'createdby', 'createdbydsc', 'createdbyname', 'createdbyyominame'],
    ...['donotsendmarketingmaterialname', 'donotsendmm', 'entityimage', 'entityimageid', 'entityimage_url'],
    ...['isprivatename', 'masteraccountiddsc', 'masteraccountidname', 'masteraccountidyominame', 'masterid'],
    ...['ownerid', 'owneriddsc', 'owneridname', 'owneridtype', 'owneridyominame'],
    ...['owningbusinessunit', 'owningbusinessunitname', 'owningteam', 'owninguser'],
    ...['parentaccountid', 'parentaccountiddsc', 'parentaccountidname', 'parentaccountidyominame'],
    ...['primarycontactid', 'primarycontactiddsc', 'primarycontactidname', 'primarycontactidyominame'],
    ...['slaid', 'slaname', 'statecode', 'statecodename'],
    ...['transactioncurrencyid', 'transactioncurrencyiddsc', 'transactioncurrencyidname', 'versionnumber'],
    ...['x_rootaccountid', 'x_rootaccountidname', 'x_rootaccountidyominame'],
    ...last,
  ]);
});
