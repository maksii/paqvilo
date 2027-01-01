// Metadata writes: table create/update/delete, columns, alternate keys, privileges and publish actions.
// The store is seeded with ensureSecurityModel, so principals, privileges and the seeded
// security tables are the runtime shapes; handlers are called directly, not through the router.
// @test-kind contract: Paqvilo's own metadata table and column writes; the column limits cite Learn where a test says so
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createMetadataService } from '../lib/dataverse-metadata.mjs';
import { createOneToMany, metadataWriteRoutes } from '../lib/dataverse-metadata-relationships.mjs';
import { parseDataverseRoute } from '../lib/dataverse-odata.mjs';
import { handleMetadataWrite, install, reapplyCustomColumns, reset } from '../lib/dataverse-metadata-tables.mjs';
import { createPrincipals, ensureSecurityModel, uuidV5 } from '../lib/dataverse-security.mjs';
import { createRecordHandlers } from '../lib/dataverse-records.mjs';
import { createChangeLog } from '../lib/dataverse-changes.mjs';
import { parsePrefer } from '../lib/dataverse-odata.mjs';
import { standardGlobalOptionSets } from '../lib/dataverse-standard.mjs';

const ORIGIN = 'http://127.0.0.1:5555';
const VERSION = 'v9.2';
const ORG = '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f';
const ADMIN_OID = 'aaaaaaaa-0000-4000-8000-000000000001';
const CLERK_OID = 'bbbbbbbb-0000-4000-8000-000000000002';
const SETTINGS = {
  organizationId: ORG,
  tenantId: 'tenant-test',
  uniqueName: 'testorg',
  friendlyName: 'Test Org',
  version: '9.2.25041.00000',
  users: [
    { objectId: ADMIN_OID, upn: 'admin@example.test', displayName: 'Admin', roles: ['System Administrator'] },
    { objectId: CLERK_OID, upn: 'clerk@example.test', displayName: 'Clerk', roles: ['Basic User'] },
  ],
};
const MERGE = { 'MSCRM.MergeLabels': 'true' };

const label = (text, code = 1033) => ({ LocalizedLabels: [{ Label: text, LanguageCode: code }] });
const column = (type, schema, extra = {}) => ({
  '@odata.type': `#Microsoft.Dynamics.CRM.${type}AttributeMetadata`,
  SchemaName: schema,
  DisplayName: label(schema),
  ...extra,
});
const primaryName = () =>
  column('String', 'new_AccountName', { IsPrimaryName: true, MaxLength: 100, FormatName: { Value: 'Text' } });
const tableBody = (extra = {}) => ({
  '@odata.type': '#Microsoft.Dynamics.CRM.EntityMetadata',
  SchemaName: 'new_BankAccount',
  DisplayName: label('Bank Account'),
  DisplayCollectionName: label('Bank Accounts'),
  Description: label('Customer bank accounts'),
  OwnershipType: 'UserOwned',
  IsActivity: false,
  HasActivities: false,
  HasNotes: false,
  Attributes: [primaryName()],
  ...extra,
});

// A solution table (not dataverseOnly) stands in for Solution content; the security model comes from ensureSecurityModel.
async function fixtureStore() {
  const state = emptyState();
  state.mappings.widget = {
    logicalName: 'widget',
    entitySet: 'widgets',
    idColumn: 'widgetid',
    fields: {
      name: { dataverseType: 'nvarchar' },
      // A Solution column with metadata but no origin pair (isManaged: false, isCustomizable: true).
      code: {
        dataverseType: 'nvarchar',
        columnMetadata: {
          type: 'nvarchar',
          schemaName: 'Code',
          labels: {},
          descriptionLabels: {},
          requiredLevel: 'none',
          isCustomField: true,
        },
      },
    },
  };
  state.tables.widget = [];
  const store = new DataStore({ state });
  await ensureSecurityModel(store, SETTINGS);
  return store;
}

function fakeApi(store) {
  return {
    store,
    change: (fn) => fn(),
    settings: { organizationId: ORG },
    schema: null,
    addRoute() {},
    principals: createPrincipals(store, SETTINGS),
  };
}

// Routes a request path through the parser, then the handler, as the router will. The caller defaults to the administrator.
async function send(api, method, path, { body, headers = {}, caller = api.principals.byObjectId(ADMIN_OID) } = {}) {
  const url = new URL(path, ORIGIN);
  return handleMetadataWrite({
    api,
    method,
    url,
    origin: ORIGIN,
    version: VERSION,
    route: parseDataverseRoute(url.pathname),
    caller,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    body,
    requestId: 'test',
  });
}

const ENTITIES = `/api/data/${VERSION}/EntityDefinitions`;
const entityPath = (logical) => `${ENTITIES}(LogicalName='${logical}')`;
const readService = (store) =>
  createMetadataService({ organizationId: ORG, schema: null, mappings: () => store.state.mappings });

async function createBankAccount(api) {
  return send(api, 'POST', ENTITIES, { body: tableBody() });
}

// A global set made through its own Web API route, so its stored shape is the one the writes produce.
async function createGlobalSet(api, name) {
  const route = metadataWriteRoutes(api).find((r) =>
    r.match(`/api/data/${VERSION}/GlobalOptionSetDefinitions`, 'POST'),
  );
  return route.handle({
    method: 'POST',
    url: new URL(`/api/data/${VERSION}/GlobalOptionSetDefinitions`, ORIGIN),
    origin: ORIGIN,
    version: VERSION,
    body: { Name: name, DisplayName: label(name) },
    headers: {},
    caller: api.principals.byObjectId(ADMIN_OID),
  });
}

test('install adds write routes for metadata paths only', async () => {
  const routes = [];
  await install({ addRoute: (match) => routes.push(match) });
  const [match] = routes;
  assert.equal(match(`/api/data/${VERSION}/EntityDefinitions`, 'POST'), true);
  assert.equal(match(`/api/data/${VERSION}/EntityDefinitions(LogicalName='new_x')/Attributes`, 'POST'), true);
  // PublishXml and PublishAllXml are operations (their registered Publish steps run around them), not metadata routes.
  assert.equal(match(`/api/data/${VERSION}/PublishXml`, 'POST'), false);
  assert.equal(match(`/api/data/${VERSION}/EntityDefinitions`, 'GET'), false);
  assert.equal(match(`/api/data/${VERSION}/accounts`, 'POST'), false);
});

test('create table: 204 with OData-EntityId and a dataverseOnly mapping flagged as created by the metadata API', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  const result = await createBankAccount(api);
  assert.equal(result.status, 204);
  const id = readService(store).metadataId('entity', 'new_bankaccount');
  assert.equal(result.headers['OData-EntityId'], `${ORIGIN}/api/data/${VERSION}/EntityDefinitions(${id})`);
  const mapping = store.state.mappings.new_bankaccount;
  assert.equal(mapping.entitySet, 'new_bankaccounts');
  assert.equal(mapping.idColumn, 'new_bankaccountid');
  assert.equal(mapping.nameColumn, 'new_accountname');
  assert.equal(mapping.userConfigured, true);
  assert.equal(mapping.dataverseOnly, true);
  assert.equal(mapping.dataverseMetadata.createdByMetadataApi, true);
  assert.ok(mapping.dataverseMetadata.ObjectTypeCode >= 10000);
  assert.deepEqual(store.state.tables.new_bankaccount, []);
  assert.equal(mapping.fields.new_accountname.columnMetadata.isPrimaryName, true);
  const entity = readService(store).entity('new_bankaccount');
  assert.equal(entity.EntitySetName, 'new_bankaccounts');
  assert.equal(entity.PrimaryNameAttribute, 'new_accountname');
  assert.equal(entity.OwnershipType, 'UserOwned');
});

// @test-kind observation: recorded live on 2026-12-17 (dec17 run open54 table.create, column.*, key.*, choice.create), on an invented table.
test('a created definition is named in OData-EntityId and Location, below its table as the caller wrote it', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  const named = async (path, body) => {
    const { status, headers } = await send(api, 'POST', path, { body });
    assert.equal(status, 204);
    assert.equal(headers.Location, headers['OData-EntityId']);
    return headers.Location.slice(ORIGIN.length);
  };
  const table = await named(ENTITIES, tableBody());
  assert.match(table, /\/EntityDefinitions\([0-9a-f-]{36}\)$/);
  const byName = entityPath('new_bankaccount');
  const below = (path, part) => (url) => assert.ok(url.startsWith(`${path}/${part}(`), url);
  below(byName, 'Attributes')(await named(`${byName}/Attributes`, column('String', 'new_One', { MaxLength: 50 })));
  below(table, 'Attributes')(await named(`${table}/Attributes`, column('String', 'new_Two', { MaxLength: 50 })));
  const encoded = byName.replaceAll("'", '%27');
  below(byName, 'Attributes')(await named(`${encoded}/Attributes`, column('String', 'new_Three', { MaxLength: 50 })));
  const key = (schema, name) => ({ SchemaName: schema, DisplayName: label(schema), KeyAttributes: [name] });
  below(byName, 'Keys')(await named(`${byName}/Keys`, key('new_KeyOne', 'new_one')));
  below(table, 'Keys')(await named(`${table}/Keys`, key('new_KeyTwo', 'new_two')));
  const choice = await createGlobalSet(api, 'new_tones');
  assert.equal(choice.headers.Location, choice.headers['OData-EntityId']);
});

// @test-kind observation: recorded live on 2026-12-17 (dec17 run open54 relationship.table), on an invented table.
test('a relationship cannot be created below a table', async () => {
  const api = fakeApi(await fixtureStore());
  await assert.rejects(send(api, 'POST', `${entityPath('widget')}/ManyToOneRelationships`, { body: {} }), (error) => {
    assert.equal(error.message, 'Post on Navigation Property is only supported on Contained Entities.');
    assert.equal(error.status, 405);
    assert.deepEqual(error.details, {
      innerCode: '0x80060888',
      httpStatus: 405,
      allow: 'GET,OPTIONS,GET,HEAD,POST',
    });
    return true;
  });
});

test('create table rejects a missing prefix, a quote in the name and a non-string primary name', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  // The entity service wraps the name check (live cov4-operations 1797644103755 r4-table-create-refusals).
  await assert.rejects(send(api, 'POST', ENTITIES, { body: tableBody({ SchemaName: 'bankaccount' }) }), {
    details: { innerCode: '0x80044371' },
  });
  await assert.rejects(send(api, 'POST', ENTITIES, { body: tableBody({ SchemaName: "new_bank'account" }) }), {
    details: { innerCode: '0x80044371' },
  });
  await assert.rejects(
    send(api, 'POST', ENTITIES, {
      body: tableBody({ Attributes: [column('Memo', 'new_Notes', { IsPrimaryName: true })] }),
    }),
    { status: 400 },
  );
  assert.equal(store.state.mappings.new_bankaccount, undefined);
});

// @test-kind observation: live cov7-operations 1797658618437 r7-table-entity-set-name.b and .reuse answer 204 to a create whose set name another table has, and the name then addresses the new table
test('create table takes an entity set name another table has', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  store.state.mappings.other = { logicalName: 'other', entitySet: 'new_bankaccounts', idColumn: 'otherid', fields: {} };
  await createBankAccount(api);
  assert.equal(store.state.mappings.new_bankaccount.entitySet, 'new_bankaccounts');
  assert.equal(store.resolveMapping('new_bankaccounts').logicalName, 'new_bankaccount');
});

test('columns: each supported type lands in fields with the canonical choice shape; duplicates and lookups are refused', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createGlobalSet(api, 'new_tagset');
  await createBankAccount(api);
  const attributes = `${entityPath('new_bankaccount')}/Attributes`;
  const types = [
    column('Memo', 'new_notes', { MaxLength: 2000 }),
    column('Integer', 'new_count', { MinValue: 0, MaxValue: 99 }),
    column('Decimal', 'new_ratio', { Precision: 3 }),
    column('Money', 'new_balance', { Precision: 2 }),
    column('Boolean', 'new_active', {
      OptionSet: { TrueOption: { Value: 1, Label: label('Yes') }, FalseOption: { Value: 0, Label: label('No') } },
      DefaultValue: true,
    }),
    column('DateTime', 'new_opened', { Format: 'DateOnly', DateTimeBehavior: { Value: 'DateOnly' } }),
    column('Picklist', 'new_tier', {
      OptionSet: {
        Options: [
          { Value: 727000000, Label: label('Gold') },
          { Value: null, Label: label('Silver') },
        ],
      },
    }),
    column('MultiSelectPicklist', 'new_tags', {
      // Bound by MetadataId, the form the service reads (live cov2-operations-defs 1797636574826 def-create-picklist-bound-to-global-choice: a Name key answers 500).
      'GlobalOptionSet@odata.bind': `/GlobalOptionSetDefinitions(${uuidV5(ORG, 'optionset:new_tagset')})`,
    }),
    column('File', 'new_contract', { MaxSizeInKB: 1024 }),
  ];
  for (const body of types) {
    const result = await send(api, 'POST', attributes, { body });
    assert.equal(result.status, 204);
  }
  const fields = store.state.mappings.new_bankaccount.fields;
  assert.equal(fields.new_notes.columnMetadata.type, 'memo');
  assert.equal(fields.new_balance.columnMetadata.type, 'money');
  assert.equal(fields.new_active.columnMetadata.appDefaultValue, '1');
  assert.equal(fields.new_opened.dateTimeBehavior, 'DateOnly');
  assert.deepEqual(
    fields.new_tier.columnMetadata.optionSet.options.map((o) => [o.value, o.label]),
    [
      [727000000, 'Gold'],
      [727000001, 'Silver'],
    ],
  );
  assert.deepEqual(fields.new_tags.columnMetadata.optionSet, { isGlobal: true, name: 'new_tagset' });
  assert.equal(fields.new_tags.globalOptionSet, 'new_tagset');
  assert.ok(fields.new_contract_name, 'File adds the name column');
  const read = readService(store).attributes('new_bankaccount');
  assert.equal(read.find((a) => a.LogicalName === 'new_balance')?.AttributeType, 'Money');
  // The live code of a column name the table already has (cov-operations-defs def-post-column-duplicate).
  await assert.rejects(send(api, 'POST', attributes, { body: column('Memo', 'new_notes') }), {
    details: { innerCode: '0x80047013' },
  });
  // A lookup is a relationship: the documented error points at RelationshipDefinitions. The message text is a guess.
  await assert.rejects(send(api, 'POST', attributes, { body: column('Lookup', 'new_owner') }), { status: 400 });
  await assert.rejects(send(api, 'POST', attributes, { body: column('String', 'plain') }), {
    details: { innerCode: '0x80044366' },
  });
});

test('picklist option values: null takes the next free value, a duplicate explicit value is refused, a quoted bind name is refused', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  const attributes = `${entityPath('new_bankaccount')}/Attributes`;
  const nulls = await send(api, 'POST', attributes, {
    body: column('Picklist', 'new_first', {
      OptionSet: {
        Options: [
          { Value: null, Label: label('A') },
          { Value: null, Label: label('B') },
        ],
      },
    }),
  });
  assert.equal(nulls.status, 204);
  assert.deepEqual(
    store.state.mappings.new_bankaccount.fields.new_first.columnMetadata.optionSet.options.map((o) => o.value),
    [100000000, 100000001],
  );
  await assert.rejects(
    send(api, 'POST', attributes, {
      body: column('Picklist', 'new_dup', {
        OptionSet: {
          Options: [
            { Value: 5, Label: label('A') },
            { Value: 5, Label: label('B') },
          ],
        },
      }),
    }),
    { status: 400 },
  );
  assert.equal(store.state.mappings.new_bankaccount.fields.new_dup, undefined);
  await assert.rejects(
    send(api, 'POST', attributes, {
      body: column('MultiSelectPicklist', 'new_quoted', {
        'GlobalOptionSet@odata.bind': "/GlobalOptionSetDefinitions(Name='new_a''b')",
      }),
    }),
    { status: 400 },
  );
});

// @test-kind observation: live cov6-operations 1797653526063 r6-global-choice-bind-unknown-id: a MetadataId that names no global choice answers 400 0x80048403
test('global option set bind accepts the MetadataId form; an unknown MetadataId answers 400', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createGlobalSet(api, 'new_tagset');
  await createBankAccount(api);
  const attributes = `${entityPath('new_bankaccount')}/Attributes`;
  const byId = `/GlobalOptionSetDefinitions(${uuidV5(ORG, 'optionset:new_tagset')})`;
  assert.equal(
    (
      await send(api, 'POST', attributes, {
        body: column('MultiSelectPicklist', 'new_by_id', { 'GlobalOptionSet@odata.bind': byId }),
      })
    ).status,
    204,
  );
  assert.deepEqual(store.state.mappings.new_bankaccount.fields.new_by_id.columnMetadata.optionSet, {
    isGlobal: true,
    name: 'new_tagset',
  });
  await assert.rejects(
    send(api, 'POST', attributes, {
      body: column('MultiSelectPicklist', 'new_missing', {
        'GlobalOptionSet@odata.bind': `/GlobalOptionSetDefinitions(${uuidV5(ORG, 'optionset:nope')})`,
      }),
    }),
    { status: 400 },
  );
  await assert.rejects(
    send(api, 'POST', attributes, {
      body: column('MultiSelectPicklist', 'new_wrong', {
        'GlobalOptionSet@odata.bind': "/GlobalOptionSetDefinitions(LogicalName='new_tagset')",
      }),
    }),
    { status: 400 },
  );
});

test('MergeLabels keeps other languages on tables and columns; without it the labels are replaced', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  const path = entityPath('new_bankaccount');
  const german = { DisplayName: label('Bankkonto', 1031) };
  await send(api, 'PUT', path, { body: tableBody({ ...german }), headers: MERGE });
  assert.deepEqual(store.state.mappings.new_bankaccount.dataverseMetadata.labels.DisplayName, {
    1033: 'Bank Account',
    1031: 'Bankkonto',
  });
  await send(api, 'PUT', path, { body: tableBody({ DisplayName: label('Konto', 1031) }) });
  assert.deepEqual(store.state.mappings.new_bankaccount.dataverseMetadata.labels.DisplayName, { 1031: 'Konto' });
  const attribute = `${path}/Attributes(${readService(store).metadataId('attribute', 'new_bankaccount', 'new_accountname')})`;
  await send(api, 'PUT', attribute, { body: { DisplayName: label('Name', 1031) }, headers: MERGE });
  assert.deepEqual(store.state.mappings.new_bankaccount.fields.new_accountname.columnMetadata.labels, {
    1033: 'new_AccountName',
    1031: 'Name',
  });
  await assert.rejects(send(api, 'PUT', entityPath('widget'), { body: tableBody({ SchemaName: 'widget' }) }), {
    status: 400,
  });
});

// @test-kind observation: live cov-writes-defs writes.mergelabels-temp-column.after-false: a Description with no labels left the old one
test('a label sent without any language keeps the label there is, with or without MergeLabels', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  const path = entityPath('new_bankaccount');
  const attribute = `${path}/Attributes(${readService(store).metadataId('attribute', 'new_bankaccount', 'new_accountname')})`;
  await send(api, 'PUT', attribute, { body: { Description: label('kept') } });
  await send(api, 'PUT', attribute, { body: { DisplayName: label('Renamed'), Description: { LocalizedLabels: [] } } });
  const facts = store.state.mappings.new_bankaccount.fields.new_accountname.columnMetadata;
  assert.deepEqual([facts.labels, facts.descriptionLabels], [{ 1033: 'Renamed' }, { 1033: 'kept' }]);
});

test('column PUT changes the writable properties and refuses a property the column type does not have', async () => {
  // A column PUT names its @odata.type: an untyped body is read as AttributeMetadata and a type-specific property in it is
  // refused (live cov10-operations 1797693612364 r10-column-put-full-retrieved-definition.*.echo).
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  await send(api, 'POST', `${entityPath('new_bankaccount')}/Attributes`, {
    body: column('Integer', 'new_count', { MinValue: 0, MaxValue: 99 }),
  });
  await send(api, 'POST', `${entityPath('new_bankaccount')}/Attributes`, {
    body: column('Memo', 'new_notes', { MaxLength: 500 }),
  });
  const service = readService(store);
  const countPath = `${entityPath('new_bankaccount')}/Attributes(${service.metadataId('attribute', 'new_bankaccount', 'new_count')})`;
  const notesPath = `${entityPath('new_bankaccount')}/Attributes(${service.metadataId('attribute', 'new_bankaccount', 'new_notes')})`;
  assert.equal(
    (
      await send(api, 'PUT', countPath, {
        body: {
          '@odata.type': 'Microsoft.Dynamics.CRM.IntegerAttributeMetadata',
          MaxValue: 500,
          RequiredLevel: { Value: 'ApplicationRequired' },
        },
      })
    ).status,
    204,
  );
  const count = store.state.mappings.new_bankaccount.fields.new_count.columnMetadata;
  assert.equal(count.maxValue, 500);
  assert.equal(count.minValue, 0, 'an omitted property keeps its value');
  assert.equal(count.requiredLevel, 'applicationrequired');
  await send(api, 'PUT', notesPath, {
    body: { '@odata.type': 'Microsoft.Dynamics.CRM.MemoAttributeMetadata', MaxLength: 2000 },
  });
  assert.equal(store.state.mappings.new_bankaccount.fields.new_notes.columnMetadata.maxLength, 2000);
  await assert.rejects(
    send(api, 'PUT', countPath, {
      body: { '@odata.type': 'Microsoft.Dynamics.CRM.IntegerAttributeMetadata', MaxLength: 10 },
    }),
    { status: 400 },
  );
  await assert.rejects(
    send(api, 'PUT', notesPath, {
      body: { '@odata.type': 'Microsoft.Dynamics.CRM.MemoAttributeMetadata', MinValue: 1 },
    }),
    { status: 400 },
  );
});

test('delete column and table remove the definition and its data', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  await send(api, 'POST', `${entityPath('new_bankaccount')}/Attributes`, { body: column('Memo', 'new_notes') });
  store.state.tables.new_bankaccount.push({ new_bankaccountid: '1', new_notes: 'kept' });
  const attribute = `${entityPath('new_bankaccount')}/Attributes(${readService(store).metadataId('attribute', 'new_bankaccount', 'new_notes')})`;
  assert.equal((await send(api, 'DELETE', attribute)).status, 204);
  assert.equal(store.state.mappings.new_bankaccount.fields.new_notes, undefined);
  assert.equal('new_notes' in store.state.tables.new_bankaccount[0], false);
  await assert.rejects(send(api, 'DELETE', entityPath('widget')), { status: 400 });
  assert.equal((await send(api, 'DELETE', entityPath('new_bankaccount'))).status, 204);
  assert.equal(store.state.mappings.new_bankaccount, undefined);
  assert.equal(store.state.tables.new_bankaccount, undefined);
});

// @test-kind compatibility: Microsoft Learn StringAttributeMetadata MaxSupportedLength is 4000; MemoAttributeMetadata allows 1048576
test('column MaxLength is a whole number from 1 to the type maximum (text 4000, memo 1048576) when given', async () => {
  // A column PUT names its @odata.type: an untyped body is read as AttributeMetadata and a type-specific property in it is
  // refused (live cov10-operations 1797693612364 r10-column-put-full-retrieved-definition.*.echo).
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  const attributes = `${entityPath('new_bankaccount')}/Attributes`;
  const rejected = [
    column('String', 'new_code', { MaxLength: 0 }),
    column('String', 'new_code', { MaxLength: 4001 }),
    column('String', 'new_code', { MaxLength: 'abc' }),
    column('Memo', 'new_notes', { MaxLength: 1048577 }),
  ];
  for (const body of rejected) {
    await assert.rejects(send(api, 'POST', attributes, { body }), { status: 400, message: /new_(code|notes)/ });
  }
  assert.equal(store.state.mappings.new_bankaccount.fields.new_code, undefined);
  assert.equal(
    (await send(api, 'POST', attributes, { body: column('String', 'new_code', { MaxLength: 4000 }) })).status,
    204,
  );
  assert.equal(
    (await send(api, 'POST', attributes, { body: column('Memo', 'new_notes', { MaxLength: 1048576 }) })).status,
    204,
  );
  const codePath = `${attributes}(${readService(store).metadataId('attribute', 'new_bankaccount', 'new_code')})`;
  await assert.rejects(
    send(api, 'PUT', codePath, {
      body: { '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata', MaxLength: 0 },
    }),
    { status: 400, message: /new_code/ },
  );
  await assert.rejects(
    send(api, 'PUT', codePath, {
      body: { '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata', MaxLength: 'abc' },
    }),
    { status: 400 },
  );
  assert.equal(store.state.mappings.new_bankaccount.fields.new_code.columnMetadata.maxLength, 4000);
});

test('deleting a lookup column deletes the relationship that owns it', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  await send(api, 'POST', ENTITIES, {
    body: tableBody({
      SchemaName: 'new_Branch',
      DisplayName: label('Branch'),
      DisplayCollectionName: label('Branches'),
      Attributes: [primaryName()],
    }),
  });
  createOneToMany(api, {
    SchemaName: 'new_bankaccount_branch',
    ReferencedEntity: 'new_branch',
    ReferencedAttribute: 'new_branchid',
    ReferencingEntity: 'new_bankaccount',
    CascadeConfiguration: { Assign: 'NoCascade', Delete: 'RemoveLink' },
    Lookup: { SchemaName: 'new_Branch', LogicalName: 'new_branch', DisplayName: label('Branch') },
  });
  const lookupPath = `${entityPath('new_bankaccount')}/Attributes(${readService(store).metadataId('attribute', 'new_bankaccount', 'new_branch')})`;
  // Live cov2-operations-defs 1797636574826 def-delete-column-refusals.lookup answers 204, and the relationship is gone
  // when cleanup.relationship.ac deletes it (404).
  assert.equal((await send(api, 'DELETE', lookupPath)).status, 204);
  assert.equal(store.state.mappings.new_bankaccount.fields.new_branch, undefined);
  assert.equal(
    Object.values(store.state.mappings.new_branch.relationships ?? {}).some(
      (rel) => rel.schemaName === 'new_bankaccount_branch',
    ),
    false,
  );
});

test('alternate keys: allowed types, column, key and 1700-byte limits; DELETE removes a key', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  const path = entityPath('new_bankaccount');
  await send(api, 'POST', `${path}/Attributes`, { body: column('String', 'new_code') });
  await send(api, 'POST', `${path}/Attributes`, { body: column('Memo', 'new_memo') });
  await send(api, 'POST', `${path}/Attributes`, { body: column('String', 'new_long1', { MaxLength: 500 }) });
  await send(api, 'POST', `${path}/Attributes`, { body: column('String', 'new_long2', { MaxLength: 500 }) });
  const keys = `${path}/Keys`;
  const result = await send(api, 'POST', keys, {
    body: { SchemaName: 'new_code_key', KeyAttributes: ['new_code'], DisplayName: label('Code') },
  });
  assert.equal(result.status, 204);
  assert.deepEqual(
    readService(store)
      .keys('new_bankaccount')
      .map((k) => [k.LogicalName, k.KeyAttributes]),
    [['new_code_key', ['new_code']]],
  );
  await assert.rejects(send(api, 'POST', keys, { body: { SchemaName: 'new_memo_key', KeyAttributes: ['new_memo'] } }), {
    status: 400,
    // Live cov2-operations-defs 1797636574826 def-create-key-on-unsupported-column.
    message: `Attribute - Name : new_memo, Id : ${readService(store).metadataId('attribute', 'new_bankaccount', 'new_memo')} is invalid. Attributes defined for EntityKey must be of type Decimal, Integer, String, Lookup, DateTime, Picklist, or UniqueIdentifier.`,
    details: { innerCode: '0x80040203' },
  });
  await assert.rejects(
    send(api, 'POST', keys, { body: { SchemaName: 'new_wide_key', KeyAttributes: Array(17).fill('new_code') } }),
    { status: 400, message: /1 to 16 columns/ },
  );
  // Two 500-character text columns are 2 x 1000 bytes, over the 1700-byte index limit; a single one is 1000 bytes and fits
  // (live cov4-operations 1797644103755 r4-key-size-and-unknown-column: 0x80060895 names the limit).
  await assert.rejects(
    send(api, 'POST', keys, { body: { SchemaName: 'new_big_key', KeyAttributes: ['new_long1', 'new_long2'] } }),
    {
      status: 400,
      message: /^Index size exceeded the size limit of 1700 bytes\./,
      details: { innerCode: '0x80060895' },
    },
  );
  assert.equal(
    (await send(api, 'POST', keys, { body: { SchemaName: 'new_long_key', KeyAttributes: ['new_long1'] } })).status,
    204,
  );
  for (let i = 0; i < 8; i++)
    await send(api, 'POST', keys, { body: { SchemaName: `new_k${i}_key`, KeyAttributes: ['new_code'] } });
  assert.equal(readService(store).keys('new_bankaccount').length, 10);
  await assert.rejects(
    send(api, 'POST', keys, { body: { SchemaName: 'new_eleventh_key', KeyAttributes: ['new_code'] } }),
    { status: 400, message: /at most 10 alternate keys/ },
  );

  const keyId = readService(store).metadataId('key', 'new_bankaccount', 'new_code_key');
  assert.equal((await send(api, 'DELETE', `${path}/Keys(${keyId})`)).status, 204);
  assert.equal(
    store.state.mappings.new_bankaccount.alternateKeys.some((k) => k.name === 'new_code_key'),
    false,
  );
  await assert.rejects(send(api, 'DELETE', `${path}/Keys(${keyId})`), { status: 404 });
});

test('publish actions answer 204; PublishXml needs ParameterXml; PATCH is refused', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  assert.equal((await send(api, 'POST', `/api/data/${VERSION}/PublishAllXml`)).status, 204);
  assert.equal(
    (await send(api, 'POST', `/api/data/${VERSION}/PublishXml`, { body: { ParameterXml: '<importexportxml/>' } }))
      .status,
    204,
  );
  await assert.rejects(send(api, 'POST', `/api/data/${VERSION}/PublishXml`, { body: {} }), { status: 400 });
  await createBankAccount(api);
  await assert.rejects(send(api, 'PATCH', entityPath('new_bankaccount'), { body: tableBody() }), { status: 405 });
});

// @test-kind security: a caller without customizer privileges cannot change metadata
test('authorization: a caller without the customizer privileges is refused and the store is unchanged', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  const clerk = api.principals.byObjectId(CLERK_OID);
  const before = JSON.stringify(store.state.mappings);
  await assert.rejects(
    send(api, 'POST', ENTITIES, { body: tableBody(), caller: clerk }),
    (e) => e.status === 403 && e.details.innerCode === '0x80040220',
  );
  await assert.rejects(send(api, 'POST', ENTITIES, { body: tableBody(), caller: null }), { status: 403 });
  assert.equal(JSON.stringify(store.state.mappings), before);
  await createBankAccount(api);
  await assert.rejects(send(api, 'DELETE', entityPath('new_bankaccount'), { caller: clerk }), { status: 403 });
  await assert.rejects(send(api, 'PUT', entityPath('new_bankaccount'), { body: tableBody(), caller: clerk }), {
    status: 403,
  });
  await assert.rejects(
    send(api, 'POST', `${entityPath('new_bankaccount')}/Attributes`, {
      body: column('Memo', 'new_notes'),
      caller: clerk,
    }),
    { status: 403 },
  );
  assert.equal(store.state.mappings.new_bankaccount.fields.new_notes, undefined);
  assert.ok(store.state.mappings.new_bankaccount, 'the table survives the refused delete');
});

test('seeded security tables: no table-level writes or keys, but a custom column can be added; seeded columns are refused', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  assert.ok(store.state.mappings.role, 'ensureSecurityModel seeds the role table');
  await assert.rejects(send(api, 'DELETE', entityPath('role')), { status: 400 });
  await assert.rejects(send(api, 'PUT', entityPath('systemuser'), { body: tableBody({ SchemaName: 'systemuser' }) }), {
    status: 400,
  });
  await assert.rejects(
    send(api, 'POST', `${entityPath('systemuser')}/Keys`, {
      body: { SchemaName: 'new_key', KeyAttributes: ['fullname'] },
    }),
    { status: 400 },
  );
  assert.ok(store.state.mappings.role, 'the role table is still there');
  assert.equal(
    (await send(api, 'POST', `${entityPath('systemuser')}/Attributes`, { body: column('String', 'new_extra') })).status,
    204,
  );
  assert.equal(store.state.mappings.systemuser.fields.new_extra.columnMetadata.isManaged, false);
  const fullname = `${entityPath('systemuser')}/Attributes(${readService(store).metadataId('attribute', 'systemuser', 'fullname')})`;
  await assert.rejects(send(api, 'DELETE', fullname), { status: 400 });
  assert.ok(store.state.mappings.systemuser.fields.fullname, 'the seeded column survives the refused delete');
});

test('a custom column on a Solution table: written and read through the records API, kept across a Solution refresh, deletable; Solution columns refused', async () => {
  // A column PUT names its @odata.type: an untyped body is read as AttributeMetadata and a type-specific property in it is
  // refused (live cov10-operations 1797693612364 r10-column-put-full-retrieved-definition.*.echo).
  const store = await fixtureStore();
  const api = fakeApi(store);
  const solutionFields = structuredClone(store.state.mappings.widget.fields);
  const attributes = `${ENTITIES}(LogicalName='widget')/Attributes`;
  const widgetAttribute = (name) =>
    `${ENTITIES}(LogicalName='widget')/Attributes(${readService(store).metadataId('attribute', 'widget', name)})`;
  assert.equal(
    (await send(api, 'POST', attributes, { body: column('String', 'new_code', { MaxLength: 50 }) })).status,
    204,
  );
  assert.equal(
    store.state.mappings.widget.userConfigured,
    undefined,
    'the Solution mapping is not flipped to userConfigured',
  );
  assert.equal(store.state.mappings.widget.dataverseOnly, undefined);

  // Records API: create with the custom column, read it back.
  const admin = api.principals.byObjectId(ADMIN_OID);
  const records = createRecordHandlers({
    store,
    change: (fn) => fn(),
    principals: api.principals,
    metadataFields: () => undefined,
    changes: createChangeLog(store),
  });
  const recordSend = (method, path, body) => {
    const url = new URL(path, ORIGIN);
    return records.handle({
      method,
      route: parseDataverseRoute(url.pathname),
      url,
      origin: ORIGIN,
      version: VERSION,
      prefer: parsePrefer(undefined),
      headers: {},
      body,
      user: admin,
      caller: admin,
      identity: { admin: true, id: admin.systemuserid, systemUserId: admin.systemuserid },
      requestId: 'test',
    });
  };
  const created = await recordSend('POST', `/api/data/${VERSION}/widgets`, { name: 'Part', new_code: 'A-1' });
  assert.equal(created.status, 204);
  const id = /\(([^()]+)\)$/.exec(created.headers['OData-EntityId'])[1];
  assert.equal((await recordSend('GET', `/api/data/${VERSION}/widgets(${id})?$select=new_code`)).body.new_code, 'A-1');

  // A Solution refresh resets the mapping's fields to the Solution set: the custom column is gone until reapplied.
  store.state.mappings.widget.fields = structuredClone(solutionFields);
  assert.equal(store.state.mappings.widget.fields.new_code, undefined);
  reapplyCustomColumns(store);
  assert.equal(store.state.mappings.widget.fields.new_code.columnMetadata.isManaged, false);
  assert.equal(
    (await recordSend('GET', `/api/data/${VERSION}/widgets(${id})?$select=new_code`)).body.new_code,
    'A-1',
    'the stored value is still there',
  );

  // Solution columns (no origin pair, and the bare seeded name) are refused for update and delete.
  await assert.rejects(send(api, 'DELETE', widgetAttribute('code')), { status: 400 });
  await assert.rejects(
    send(api, 'PUT', widgetAttribute('code'), {
      body: { '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata', MaxLength: 10 },
    }),
    { status: 400 },
  );
  await assert.rejects(send(api, 'DELETE', widgetAttribute('name')), { status: 400 });
  assert.ok(
    store.state.mappings.widget.fields.code && store.state.mappings.widget.fields.name,
    'Solution columns survive',
  );

  // The custom column itself is changeable and deletable; a delete is not resurrected by a later reapply.
  assert.equal(
    (
      await send(api, 'PUT', widgetAttribute('new_code'), {
        body: { '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata', MaxLength: 80 },
      })
    ).status,
    204,
  );
  assert.equal(store.state.mappings.widget.fields.new_code.columnMetadata.maxLength, 80);
  assert.equal((await send(api, 'DELETE', widgetAttribute('new_code'))).status, 204);
  reapplyCustomColumns(store);
  assert.equal(store.state.mappings.widget.fields.new_code, undefined);
});

test('metadata log: entity and attribute writes append add, change and delete entries in order; a refused write logs nothing', async () => {
  // A column PUT names its @odata.type: an untyped body is read as AttributeMetadata and a type-specific property in it is
  // refused (live cov10-operations 1797693612364 r10-column-put-full-retrieved-definition.*.echo).
  const store = await fixtureStore();
  const api = fakeApi(store);
  const log = () =>
    (store.state.dataverse?.metadataLog ?? []).map(({ seq, op, kind, logical, name }) => ({
      seq,
      op,
      kind,
      logical,
      name,
    }));
  const entity = { op: 'add', kind: 'entity', logical: 'new_bankaccount', name: null };

  await createBankAccount(api);
  assert.deepEqual(log().slice(0, 2), [
    { seq: 1, ...entity },
    { seq: 2, op: 'add', kind: 'attribute', logical: 'new_bankaccount', name: 'new_accountname' },
  ]);
  const seqBefore = log().length;

  // entity: change (PUT) and delete
  await send(api, 'PUT', entityPath('new_bankaccount'), { body: tableBody({ DisplayName: label('Konto', 1031) }) });
  assert.deepEqual(log().at(-1), {
    seq: seqBefore + 1,
    op: 'change',
    kind: 'entity',
    logical: 'new_bankaccount',
    name: null,
  });

  // attribute: add (POST), change (PUT), delete (DELETE)
  const attributes = `${entityPath('new_bankaccount')}/Attributes`;
  await send(api, 'POST', attributes, { body: column('Memo', 'new_notes') });
  assert.deepEqual(log().at(-1), {
    seq: seqBefore + 2,
    op: 'add',
    kind: 'attribute',
    logical: 'new_bankaccount',
    name: 'new_notes',
  });
  const notesId = readService(store).metadataId('attribute', 'new_bankaccount', 'new_notes');
  await send(api, 'PUT', `${attributes}(${notesId})`, {
    body: { '@odata.type': 'Microsoft.Dynamics.CRM.MemoAttributeMetadata', MaxLength: 900 },
  });
  assert.deepEqual(log().at(-1), {
    seq: seqBefore + 3,
    op: 'change',
    kind: 'attribute',
    logical: 'new_bankaccount',
    name: 'new_notes',
  });
  await send(api, 'DELETE', `${attributes}(${notesId})`);
  assert.deepEqual(log().at(-1), {
    seq: seqBefore + 4,
    op: 'delete',
    kind: 'attribute',
    logical: 'new_bankaccount',
    name: 'new_notes',
  });

  // entity: delete
  await send(api, 'DELETE', entityPath('new_bankaccount'));
  assert.deepEqual(log().at(-1), {
    seq: seqBefore + 5,
    op: 'delete',
    kind: 'entity',
    logical: 'new_bankaccount',
    name: null,
  });

  // a refused write appends nothing
  const count = log().length;
  await assert.rejects(send(api, 'DELETE', entityPath('widget')), { status: 400 });
  assert.equal(log().length, count);
});

test('reset(api) re-applies the stored custom columns onto a mapping that lost them', async () => {
  const state = emptyState();
  state.mappings.widget = {
    logicalName: 'widget',
    entitySet: 'widgets',
    idColumn: 'widgetid',
    fields: { name: { dataverseType: 'nvarchar' } },
  };
  state.dataverse = {
    customColumns: {
      widget: { new_code: { dataverseType: 'nvarchar', columnMetadata: { isManaged: false, isCustomizable: true } } },
    },
  };
  const store = new DataStore({ state });
  await reset({ store });
  assert.equal(store.state.mappings.widget.fields.new_code.columnMetadata.isManaged, false);
  assert.ok(store.state.mappings.widget.fields.name);
});

test('global set create refuses a name a standard global option set already has, in any case', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  const standard = Object.values(standardGlobalOptionSets())[0].name;
  await assert.rejects(createGlobalSet(api, standard), /already exists/);
  await assert.rejects(createGlobalSet(api, standard.toUpperCase()), /already exists/);
  assert.equal(
    store.state.dataverse?.globalOptionSets?.[standard],
    undefined,
    'no set is stored under the standard name',
  );
  await createGlobalSet(api, 'new_tagset');
  assert.ok(store.state.dataverse.globalOptionSets.new_tagset, 'an unrelated name still creates');
});

// Records API caller for the table tests: the same handler the Web API routes use, as the given user.
function recordsFor(api, store) {
  const records = createRecordHandlers({
    store,
    change: (fn) => fn(),
    principals: api.principals,
    metadataFields: () => undefined,
    changes: createChangeLog(store),
  });
  return (user, method, path, body, { admin = false } = {}) => {
    const url = new URL(path, ORIGIN);
    return records.handle({
      method,
      route: parseDataverseRoute(url.pathname),
      url,
      origin: ORIGIN,
      version: VERSION,
      prefer: parsePrefer(undefined),
      headers: {},
      body,
      user,
      caller: user,
      identity: { admin, id: user.systemuserid, systemUserId: user.systemuserid },
      requestId: 'test',
    });
  };
}

// @test-kind security: a new table denies a Basic User from the moment it exists
test('a table created through the metadata API has its privileges at once: the administrator writes and reads a row, a Basic User is refused', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  assert.equal((await createBankAccount(api)).status, 204);
  const entitySet = store.state.mappings.new_bankaccount.entitySet;
  const admin = api.principals.byObjectId(ADMIN_OID),
    clerk = api.principals.byObjectId(CLERK_OID);
  const recordSend = recordsFor(api, store);

  const created = await recordSend(
    admin,
    'POST',
    `/api/data/${VERSION}/${entitySet}`,
    { new_AccountName: 'Main' },
    { admin: true },
  );
  assert.equal(created.status, 204);
  const id = /\(([^()]+)\)$/.exec(created.headers['OData-EntityId'])[1];
  assert.equal(
    (
      await recordSend(admin, 'GET', `/api/data/${VERSION}/${entitySet}(${id})?$select=new_AccountName`, undefined, {
        admin: true,
      })
    ).body.new_AccountName,
    'Main',
  );

  // Basic User holds no grant on the new table: the standard missing-privilege error names the Create privilege.
  const denied = await recordSend(clerk, 'POST', `/api/data/${VERSION}/${entitySet}`, { new_AccountName: 'Side' }).then(
    () => null,
    (e) => e,
  );
  assert.equal(denied?.status, 403);
  assert.equal(denied?.code, 'PrivilegeDenied');
  assert.equal(denied?.details?.innerCode, '0x80040220');
  assert.match(denied.message, /prvCreatenew_BankAccount/);
});

test('created table privileges: one set per table, granted to System Administrator and System Customizer, removed when the table is deleted', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  const names = () =>
    store.state.tables.privilege
      .map((p) => p.name)
      .filter((n) => /new_BankAccount$/.test(n))
      .sort();
  const grants = () =>
    store.state.tables.roleprivileges.filter((g) =>
      store.state.tables.privilege.some(
        (p) => p.privilegeid === (g.privilegeid?.id ?? g.privilegeid) && /new_BankAccount$/.test(p.name),
      ),
    );
  assert.equal((await createBankAccount(api)).status, 204);
  assert.deepEqual(
    names(),
    [
      'prvAppendTonew_BankAccount',
      'prvAppendnew_BankAccount',
      'prvCreatenew_BankAccount',
      'prvDeletenew_BankAccount',
      'prvReadnew_BankAccount',
      'prvWritenew_BankAccount',
      'prvAssignnew_BankAccount',
      'prvSharenew_BankAccount',
    ].sort(),
  );
  assert.equal(grants().length, 8 * 2, 'System Administrator and System Customizer hold each user-owned privilege');

  assert.equal((await send(api, 'DELETE', entityPath('new_bankaccount'))).status, 204);
  assert.deepEqual(names(), [], 'the privileges are gone with the table');
  assert.equal(grants().length, 0, 'and so are the role grants on them');
  assert.ok(store.state.tables.roleprivileges.length > 0, 'the built-in grants of other tables remain');
});

// @test-kind contract: Paqvilo ChangeTrackingEnabled written through the metadata API is what EntityDefinitions reports and what the Web API enforces
test('ChangeTrackingEnabled: off when omitted, set on create and update, reported by metadata and enforced on track-changes', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  const admin = api.principals.byObjectId(ADMIN_OID);
  const records = createRecordHandlers({
    store,
    change: (fn) => fn(),
    principals: api.principals,
    changes: createChangeLog(store),
  });
  const tracked = () => {
    const url = new URL(`/api/data/${VERSION}/${store.state.mappings.new_bankaccount.entitySet}`, ORIGIN);
    return records.handle({
      method: 'GET',
      route: parseDataverseRoute(url.pathname),
      url,
      origin: ORIGIN,
      version: VERSION,
      prefer: parsePrefer('odata.track-changes'),
      headers: {},
      user: admin,
      caller: admin,
      identity: { admin: true, id: admin.systemuserid, systemUserId: admin.systemuserid },
      requestId: 'test',
    });
  };
  const reported = () => readService(store).entity("LogicalName='new_bankaccount'").ChangeTrackingEnabled;
  assert.equal(reported(), false);
  await assert.rejects(tracked(), (error) => error.status === 400 && error.details?.innerCode === '0x80072491');
  assert.equal(
    (await send(api, 'PUT', entityPath('new_bankaccount'), { body: { ChangeTrackingEnabled: true } })).status,
    204,
  );
  assert.equal(reported(), true);
  assert.equal((await tracked()).status, 200);
  await assert.rejects(send(api, 'PUT', entityPath('new_bankaccount'), { body: { ChangeTrackingEnabled: 'yes' } }), {
    status: 400,
  });
  await send(api, 'POST', ENTITIES, {
    body: tableBody({
      SchemaName: 'new_Ledger',
      DisplayCollectionName: label('Ledgers'),
      ChangeTrackingEnabled: true,
      Attributes: [column('String', 'new_LedgerName', { IsPrimaryName: true, MaxLength: 100 })],
    }),
  });
  assert.equal(readService(store).entity("LogicalName='new_ledger'").ChangeTrackingEnabled, true);
});

// @test-kind contract: Paqvilo column and key writes accept the LogicalName='x' key form the reads accept, and IsSecured is stored
test("column PUT and DELETE and key DELETE accept LogicalName='x'; a column POST honours IsSecured", async () => {
  // A column PUT names its @odata.type: an untyped body is read as AttributeMetadata and a type-specific property in it is
  // refused (live cov10-operations 1797693612364 r10-column-put-full-retrieved-definition.*.echo).
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  const path = entityPath('new_bankaccount');
  await send(api, 'POST', `${path}/Attributes`, { body: column('String', 'new_code', { IsSecured: true }) });
  await send(api, 'POST', `${path}/Attributes`, { body: column('Memo', 'new_notes', { IsSecured: { Value: false } }) });
  const fields = store.state.mappings.new_bankaccount.fields;
  assert.equal(fields.new_code.columnMetadata.isSecured, true);
  assert.equal(fields.new_notes.columnMetadata.isSecured, false);
  await assert.rejects(send(api, 'POST', `${path}/Attributes`, { body: column('String', 'new_x', { IsSecured: 1 }) }), {
    status: 400,
    message: /IsSecured/,
  });
  const byName = `${path}/Attributes(LogicalName='new_notes')`;
  assert.equal(
    (
      await send(api, 'PUT', byName, {
        body: { '@odata.type': 'Microsoft.Dynamics.CRM.MemoAttributeMetadata', MaxLength: 2000, IsSecured: true },
      })
    ).status,
    204,
  );
  assert.equal(store.state.mappings.new_bankaccount.fields.new_notes.columnMetadata.maxLength, 2000);
  assert.equal(store.state.mappings.new_bankaccount.fields.new_notes.columnMetadata.isSecured, true);
  await send(api, 'POST', `${path}/Keys`, { body: { SchemaName: 'new_code_key', KeyAttributes: ['new_code'] } });
  assert.equal((await send(api, 'DELETE', `${path}/Keys(LogicalName='new_code_key')`)).status, 204);
  assert.equal(store.state.mappings.new_bankaccount.alternateKeys?.length ?? 0, 0);
  await assert.rejects(send(api, 'DELETE', `${path}/Keys(LogicalName='new_code_key')`), { status: 404 });
  assert.equal((await send(api, 'DELETE', byName)).status, 204);
  assert.equal(store.state.mappings.new_bankaccount.fields.new_notes, undefined);
  await assert.rejects(send(api, 'DELETE', byName), { status: 404 });
});

// @test-kind contract: an image column keeps the CanStoreFullImage it was created or updated with (Learn: ImageAttributeMetadata)
test('an image column honours CanStoreFullImage on create and update, in metadata and on the column the file seam reads', async () => {
  // A column PUT names its @odata.type: an untyped body is read as AttributeMetadata and a type-specific property in it is
  // refused (live cov10-operations 1797693612364 r10-column-put-full-retrieved-definition.*.echo).
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  const attributes = `${entityPath('new_bankaccount')}/Attributes`;
  await send(api, 'POST', attributes, { body: column('Image', 'new_photo', { CanStoreFullImage: true }) });
  await send(api, 'POST', attributes, { body: column('Image', 'new_badge') });
  const image = (name) =>
    readService(store)
      .attributes('new_bankaccount')
      .find((a) => a.LogicalName === name);
  const fields = () => store.state.mappings.new_bankaccount.fields;
  assert.equal(image('new_photo').CanStoreFullImage, true);
  assert.equal(fields().new_photo.canStoreFullImage, true);
  assert.equal(image('new_badge').CanStoreFullImage, false);
  assert.equal(fields().new_badge.canStoreFullImage, false);
  const photoId = readService(store).metadataId('attribute', 'new_bankaccount', 'new_photo');
  await send(api, 'PUT', `${attributes}(${photoId})`, {
    body: { '@odata.type': 'Microsoft.Dynamics.CRM.ImageAttributeMetadata', CanStoreFullImage: false },
  });
  assert.equal(image('new_photo').CanStoreFullImage, false);
  assert.equal(fields().new_photo.canStoreFullImage, false);
  await assert.rejects(
    send(api, 'POST', attributes, { body: column('Image', 'new_logo', { CanStoreFullImage: 'yes' }) }),
    { status: 400 },
  );
});

const refused = (status, innerCode, message) => (error) =>
  error.status === status && error.details.innerCode === innerCode && error.message === message;

// @test-kind observation: recorded 2026-12-22, two runs: POST Attributes with the name of a column, its other letter case, another type, the primary name, the key and a lookup, on an invented table
test('a new column cannot take the name of any column of its table, and the refusal repeats the name as sent', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  const attributes = `${entityPath('new_bankaccount')}/Attributes`;
  await send(api, 'POST', attributes, { body: column('String', 'new_note', { MaxLength: 20 }) });
  store.state.mappings.new_bankaccount.fields.new_region = { dataverseType: 'lookup', targets: ['account'] };
  const before = Object.keys(store.state.mappings.new_bankaccount.fields);
  for (const [type, name] of [
    ['String', 'new_note'],
    ['String', 'new_Note'],
    ['String', 'NEW_NOTE'],
    ['Integer', 'new_note'],
    ['String', 'new_accountname'],
    ['String', 'new_AccountName'],
    ['String', 'new_bankaccountid'],
    ['String', 'new_BankAccountId'],
    ['String', 'new_region'],
    ['Memo', 'new_Region'],
  ])
    await assert.rejects(
      send(api, 'POST', attributes, { body: column(type, name) }),
      refused(
        400,
        '0x80047013',
        `An attribute with the specified name ${name} already exists for entity new_bankaccount.`,
      ),
      `${type} ${name}`,
    );
  assert.deepEqual(Object.keys(store.state.mappings.new_bankaccount.fields), before, 'nothing is written');
});

// @test-kind observation: table and column write refusals as live cov-operations-defs 1797628619745 answered them (def-patch-table, def-patch-column, def-put-column-type-change, def-post-column-duplicate, def-post-column-bad-prefix)
test('PATCH on a table or a column, a column type change, a taken name and a missing prefix answer the live refusals', async () => {
  const store = await fixtureStore();
  const api = fakeApi(store);
  await createBankAccount(api);
  const attributes = `${entityPath('new_bankaccount')}/Attributes`;
  await send(api, 'POST', attributes, { body: column('String', 'new_code', { MaxLength: 20 }) });
  const code = `${attributes}(LogicalName='new_code')`;
  await assert.rejects(
    send(api, 'PATCH', entityPath('new_bankaccount'), { body: { DisplayName: label('Patched') } }),
    refused(405, '0x80060888', 'Operation not supported on EntityMetadata'),
  );
  await assert.rejects(
    send(api, 'PATCH', code, {
      body: { '@odata.type': '#Microsoft.Dynamics.CRM.StringAttributeMetadata', MaxLength: 70 },
    }),
    refused(405, '', "The requested resource does not support http method 'PATCH'."),
  );
  await assert.rejects(
    send(api, 'PUT', code, { body: column('Integer', 'new_code') }),
    refused(400, '0x80041a06', 'Attribute new_code is a String, but a Integer type was specified.'),
  );
  assert.equal((await send(api, 'PUT', code, { body: column('String', 'new_code', { MaxLength: 30 }) })).status, 204);
  await assert.rejects(
    send(api, 'POST', attributes, { body: column('String', 'new_code') }),
    refused(
      400,
      '0x80047013',
      'An attribute with the specified name new_code already exists for entity new_bankaccount.',
    ),
  );
  await assert.rejects(send(api, 'POST', attributes, { body: column('String', 'plain') }), (error) =>
    error.message.endsWith(
      'The prefix for a solution component should match the prefix that is specified for the publisher of the solution.',
    ),
  );
});
