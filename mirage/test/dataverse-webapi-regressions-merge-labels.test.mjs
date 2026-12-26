// @test-kind observation: MergeLabels as the organization's $metadata declares it (UpdateOptionValue and UpdateStateValue take a MergeLabels parameter, cited in dataverse-source-solutions) and as Learn's MSCRM.MergeLabels header documents it for definition updates; invented xy_ schema, in-process handlers
// MergeLabels keeps the languages a label write does not name; without it the write replaces them. The option messages take
// it as a parameter, the definition updates (relationships, global choices) as the MSCRM.MergeLabels header.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { metadataWriteOperations, metadataWriteRoutes } from '../lib/dataverse-metadata-relationships.mjs';
import { handleMetadataWrite } from '../lib/dataverse-metadata-tables.mjs';
import { parseDataverseRoute } from '../lib/dataverse-odata.mjs';
import { createPrincipals, ensureSecurityModel, seedTablePrivileges, uuidV5 } from '../lib/dataverse-security.mjs';

const ORIGIN = 'http://127.0.0.1:5555';
const VERSION = 'v9.2';
const ORG = '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e71';
const ADMIN_OID = 'aaaaaaaa-0000-4000-8000-0000000000e1';
const SETTINGS = {
  organizationId: ORG,
  tenantId: 'tenant-test',
  uniqueName: 'testorg',
  friendlyName: 'Test Org',
  version: '9.2.25041.00000',
  users: [{ objectId: ADMIN_OID, upn: 'admin@example.test', displayName: 'Admin', roles: ['System Administrator'] }],
};
const MERGE = { 'MSCRM.MergeLabels': 'true' };
const twoLanguages = (english, french) => ({
  LocalizedLabels: [
    { Label: english, LanguageCode: 1033 },
    { Label: french, LanguageCode: 1036 },
  ],
});
const english = (value) => ({ LocalizedLabels: [{ Label: value, LanguageCode: 1033 }] });
const column = (type, schema, extra = {}) => ({
  '@odata.type': `#Microsoft.Dynamics.CRM.${type}AttributeMetadata`,
  SchemaName: schema,
  DisplayName: english(schema),
  ...extra,
});

async function table(t, schema, attributes = []) {
  const body = {
    '@odata.type': '#Microsoft.Dynamics.CRM.EntityMetadata',
    SchemaName: schema,
    DisplayName: english(schema),
    DisplayCollectionName: english(`${schema}s`),
    Description: english(schema),
    OwnershipType: 'OrganizationOwned',
    IsActivity: false,
    HasActivities: false,
    HasNotes: false,
    Attributes: [column('String', `${schema}Name`, { IsPrimaryName: true, MaxLength: 100 }), ...attributes],
  };
  const path = `/api/data/${VERSION}/EntityDefinitions`;
  const res = await handleMetadataWrite({
    api: t.api,
    method: 'POST',
    url: new URL(path, ORIGIN),
    origin: ORIGIN,
    version: VERSION,
    route: parseDataverseRoute(path),
    caller: t.admin,
    headers: {},
    body,
    requestId: 'test',
  });
  assert.equal(res.status, 204);
  await seedTablePrivileges(t.store, SETTINGS, schema.toLowerCase());
}

async function setup() {
  const state = emptyState();
  const store = new DataStore({ state });
  await ensureSecurityModel(store, SETTINGS);
  const principals = createPrincipals(store, SETTINGS);
  const api = {
    store,
    change: (fn) => fn(),
    settings: { organizationId: ORG },
    principals,
    schema: null,
    addRoute() {},
  };
  const t = {
    api,
    store,
    routes: metadataWriteRoutes(api),
    ops: Object.fromEntries(metadataWriteOperations(api).map((op) => [op.name, op])),
    admin: principals.byObjectId(ADMIN_OID),
  };
  await metadata(t, 'POST', `/api/data/${VERSION}/GlobalOptionSetDefinitions`, {
    '@odata.type': '#Microsoft.Dynamics.CRM.OptionSetMetadata',
    Name: 'xy_tones',
    DisplayName: twoLanguages('Tones', 'Tons'),
    OptionSetType: 'Picklist',
    Options: [{ Label: twoLanguages('Warm', 'Chaud'), Value: 1 }],
  });
  await table(t, 'xy_item', [
    column('Picklist', 'xy_kind', { OptionSet: { Options: [{ Value: 1, Label: twoLanguages('Open', 'Ouvert') }] } }),
  ]);
  await table(t, 'xy_parent');
  store.state.mappings.xy_item.fields.statecode = {
    dataverseType: 'state',
    states: [
      { value: 0, label: 'Active', labels: { 1033: 'Active', 1036: 'Actif' } },
      { value: 1, label: 'Inactive', labels: { 1033: 'Inactive', 1036: 'Inactif' } },
    ],
  };
  return t;
}

async function metadata(t, method, path, body, headers = {}) {
  const url = new URL(path, ORIGIN);
  const hit = t.routes.find((route) => route.match(url.pathname, method));
  assert.ok(hit, `no route for ${method} ${path}`);
  return hit.handle({ method, url, origin: ORIGIN, version: VERSION, body, headers, caller: t.admin });
}

const action = (t, name, body, headers = {}) =>
  t.ops[name].handle({
    method: 'POST',
    url: new URL(`/api/data/${VERSION}/${name}`, ORIGIN),
    origin: ORIGIN,
    version: VERSION,
    body,
    headers,
    caller: t.admin,
  });

test('UpdateOptionValue merges labels when its MergeLabels parameter is true and replaces them when it is false', async () => {
  const t = await setup();
  const option = () => t.store.state.mappings.xy_item.fields.xy_kind.columnMetadata.optionSet.options[0];
  const address = { EntityLogicalName: 'xy_item', AttributeLogicalName: 'xy_kind', Value: 1 };
  assert.equal(
    (await action(t, 'UpdateOptionValue', { ...address, Label: english('Opened'), MergeLabels: true })).status,
    204,
  );
  assert.deepEqual(option().labels, { 1033: 'Opened', 1036: 'Ouvert' });
  await action(t, 'UpdateOptionValue', { ...address, Label: english('Only'), MergeLabels: false });
  assert.deepEqual(option().labels, { 1033: 'Only' });

  // The same parameter on an option of a global choice.
  const global = () => t.store.state.dataverse.globalOptionSets.xy_tones.options[0];
  await action(t, 'UpdateOptionValue', {
    OptionSetName: 'xy_tones',
    Value: 1,
    Label: english('Hot'),
    MergeLabels: true,
  });
  assert.deepEqual(global().labels, { 1033: 'Hot', 1036: 'Chaud' });
});

test('UpdateStateValue merges a state label when its MergeLabels parameter is true', async () => {
  const t = await setup();
  const state = () => t.store.state.mappings.xy_item.fields.statecode.states[1];
  const address = { EntityLogicalName: 'xy_item', AttributeLogicalName: 'statecode', Value: 1 };
  assert.equal(
    (await action(t, 'UpdateStateValue', { ...address, Label: english('Archived'), MergeLabels: true })).status,
    204,
  );
  assert.deepEqual(state().labels, { 1033: 'Archived', 1036: 'Inactif' });
  await action(t, 'UpdateStateValue', { ...address, Label: english('Closed'), MergeLabels: false });
  assert.deepEqual(state().labels, { 1033: 'Closed' });
});

test('a relationship or global choice update keeps other languages only with the MSCRM.MergeLabels header', async () => {
  const t = await setup();
  const relationships = `/api/data/${VERSION}/RelationshipDefinitions`;
  await metadata(t, 'POST', relationships, {
    '@odata.type': '#Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
    SchemaName: 'xy_item_parent',
    ReferencedEntity: 'xy_parent',
    ReferencedAttribute: 'xy_parentid',
    ReferencingEntity: 'xy_item',
    CascadeConfiguration: { Assign: 'NoCascade', Delete: 'RemoveLink' },
    Lookup: {
      '@odata.type': '#Microsoft.Dynamics.CRM.LookupAttributeMetadata',
      SchemaName: 'xy_ParentId',
      LogicalName: 'xy_parentid',
      DisplayName: english('Parent'),
    },
  });
  const path = `${relationships}(${uuidV5(ORG, 'relationship:xy_item_parent')})`;
  const relationship = () => t.store.state.mappings.xy_parent.relationships.xy_item_parent;
  assert.equal((await metadata(t, 'PUT', path, { DisplayName: twoLanguages('Items', 'Articles') }, MERGE)).status, 204);
  assert.equal((await metadata(t, 'PUT', path, { DisplayName: english('Children') }, MERGE)).status, 204);
  assert.deepEqual(relationship().displayLabels, { 1033: 'Children', 1036: 'Articles' });
  await metadata(t, 'PUT', path, { DisplayName: english('Rows') }, { 'MSCRM.MergeLabels': 'false' });
  assert.deepEqual(relationship().displayLabels, { 1033: 'Rows' });

  const set = `/api/data/${VERSION}/GlobalOptionSetDefinitions(Name='xy_tones')`;
  const tones = () => t.store.state.dataverse.globalOptionSets.xy_tones;
  await metadata(t, 'PUT', set, { DisplayName: twoLanguages('Tones', 'Tons') }, MERGE);
  assert.equal((await metadata(t, 'PUT', set, { DisplayName: english('Shades') }, MERGE)).status, 204);
  assert.deepEqual(tones().displayLabels, { 1033: 'Shades', 1036: 'Tons' });
  await metadata(t, 'PUT', set, { DisplayName: english('Hues') });
  assert.deepEqual(tones().displayLabels, { 1033: 'Hues' });
});
