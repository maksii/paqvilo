// @test-kind observation: Dataverse Web API v9.2 metadata reads of one unmanaged custom table captured 2026-12-17 (61 requests, private evidence dec17-metadata) and the organisation's EntityDefinitions; requests and schemas here are invented, so these are not replay cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetadataService, httpMetadata } from '../lib/dataverse-metadata.mjs';
import { metadataRead } from '../lib/dataverse-api.mjs';
import { parseDataverseRoute } from '../lib/dataverse-odata.mjs';
import { stringifyExactJson } from '../lib/exact-numeric.mjs';

const origin = 'http://127.0.0.1:39123';
const request = (service, path) => {
  const url = new URL('/api/data/v9.2/' + path, origin);
  return metadataRead({ url, origin }, service, parseDataverseRoute(url.pathname));
};
const read = (service, path) => request(service, path).body;

function widgetService({ ownership = 'UserOwned' } = {}) {
  const schema = {
    targets: {},
    optionSets: {},
    tables: {
      fx_widget: {
        logicalName: 'fx_widget',
        primaryIdAttribute: 'fx_widgetid',
        primaryNameAttribute: 'fx_name',
        ownership,
        attributes: {
          fx_name: { name: 'fx_name', type: 'nvarchar', maxLength: 100 },
          fx_manual: { name: 'fx_manual', type: 'file' },
        },
      },
    },
    relationships: {},
  };
  return createMetadataService({ organizationId: '80000000-0000-4000-8000-000000000001', schema });
}

test('metadata numbers keep the spelling of their Edm type', () => {
  const text = stringifyExactJson(
    httpMetadata(
      {
        '@odata.type': '#Microsoft.Dynamics.CRM.DoubleAttributeMetadata',
        MaxValue: 1000,
        MinValue: -1000,
        Precision: 2,
      },
      'AttributeMetadata',
    ),
  );
  assert.match(text, /"MaxValue":1000\.0,"MinValue":-1000\.0/);
  assert.match(text, /"Precision":2[,}]/);
  const big = stringifyExactJson(
    httpMetadata(
      { '@odata.type': '#Microsoft.Dynamics.CRM.BigIntAttributeMetadata', MaxValue: 2 ** 63, MinValue: -(2 ** 63) },
      'AttributeMetadata',
    ),
  );
  assert.match(big, /"MaxValue":9223372036854775807,"MinValue":-9223372036854775808/);
});

test('a custom table writes its privileges in PrivilegeType order without record filters', () => {
  const privileges = read(
    widgetService(),
    "EntityDefinitions(LogicalName='fx_widget')?$select=LogicalName,Privileges",
  ).Privileges;
  assert.deepEqual(
    privileges.map((privilege) => privilege.PrivilegeType),
    ['Create', 'Read', 'Write', 'Delete', 'Assign', 'Share', 'Append', 'AppendTo'],
  );
  for (const privilege of privileges) assert.equal(privilege.CanBeRecordFilter, false);
});

test('a custom state choice is typed, labelled like its column and serves as the GlobalOptionSet navigation', () => {
  const service = widgetService();
  const state = read(
    service,
    "EntityDefinitions(LogicalName='fx_widget')/Attributes(LogicalName='statecode')/Microsoft.Dynamics.CRM.StateAttributeMetadata?$expand=OptionSet,GlobalOptionSet",
  );
  assert.equal(state.OptionSet.OptionSetType, 'State');
  assert.equal(state.OptionSet.IsCustomOptionSet, true);
  assert.equal(state.OptionSet.ParentOptionSetName, null);
  assert.equal(state.OptionSet.DisplayName.UserLocalizedLabel?.Label, state.DisplayName.UserLocalizedLabel?.Label);
  assert.notEqual(
    state.OptionSet.DisplayName.UserLocalizedLabel?.MetadataId,
    state.DisplayName.UserLocalizedLabel?.MetadataId,
  );
  assert.deepEqual(
    state.OptionSet.Options.map((option) => [
      option['@odata.type'],
      option.Value,
      option.DefaultStatus,
      option.InvariantName,
    ]),
    [
      ['#Microsoft.Dynamics.CRM.StateOptionMetadata', 0, 1, 'Active'],
      ['#Microsoft.Dynamics.CRM.StateOptionMetadata', 1, 2, 'Inactive'],
    ],
  );
  assert.deepEqual(state.GlobalOptionSet, state.OptionSet);
  const status = read(
    service,
    "EntityDefinitions(LogicalName='fx_widget')/Attributes(LogicalName='statuscode')/Microsoft.Dynamics.CRM.StatusAttributeMetadata/OptionSet",
  );
  for (const option of status.Options) {
    assert.equal(option['@odata.type'], '#Microsoft.Dynamics.CRM.StatusOptionMetadata');
    assert.equal(option.TransitionData, null);
  }
});

test('many-to-one relationships list the platform lookups first and the file attachment after them', () => {
  const names = read(
    widgetService(),
    "EntityDefinitions(LogicalName='fx_widget')/ManyToOneRelationships?$select=SchemaName",
  ).value.map((relationship) => relationship.SchemaName);
  assert.deepEqual(names.slice(0, 4), [
    'lk_fx_widget_createdby',
    'lk_fx_widget_createdonbehalfby',
    'lk_fx_widget_modifiedby',
    'lk_fx_widget_modifiedonbehalfby',
  ]);
  assert.ok(names.includes('owner_fx_widget'));
  assert.equal(names.at(-1), 'FileAttachment_fx_widget_fx_manual');
});

// @test-kind contract: a keyed relationship read expands only possible tables and preserves all generated lookup names.
test('a platform relationship name skips unrelated table definitions without changing name or ID resolution', () => {
  const expanded = new Set();
  const table = (logicalName, ownership) => ({
    logicalName,
    ownership,
    get labels() {
      expanded.add(logicalName);
      return {};
    },
    attributes: {
      fx_manual: { name: 'fx_manual', type: 'file' },
      fx_image: { name: 'fx_image', type: 'image' },
      fx_amount: { name: 'fx_amount', type: 'money' },
    },
  });
  const tables = { fx_widget: table('fx_widget', 'UserOwned'), fx_utility: table('fx_utility', 'OrganizationOwned') };
  const service = createMetadataService({
    organizationId: '80000000-0000-4000-8000-000000000001',
    schema: { tables, targets: {}, optionSets: {} },
  });
  for (const name of Object.keys(tables)) {
    const lookups = service.manyToOne(name, { http: true });
    assert.ok(lookups.length > 0);
    expanded.clear();
    for (const { SchemaName, MetadataId } of lookups)
      assert.equal(service.relationship(`SchemaName='${SchemaName}'`)?.MetadataId, MetadataId);
    assert.deepEqual([...expanded], [name]);
  }
  expanded.clear();
  assert.equal(service.relationship('missing'), null);
  assert.equal(expanded.size, 0);
  const bare = service.relationship('LK_FX_WIDGET_CREATEDBY');
  assert.equal(bare.SchemaName, 'lk_fx_widget_createdby');
  assert.equal(service.relationship("SchemaName='LK_FX_WIDGET_CREATEDBY'"), null);
  assert.deepEqual(service.relationship(bare.MetadataId.toUpperCase()), bare);
});

// @test-kind observation: Dataverse Web API v9.2 OneToManyRelationships of custom tables captured 2026-12-17
test('the OneToManyRelationships segment lists the system relationships in creation order, for organization-owned tables too', () => {
  const names = read(
    widgetService({ ownership: 'OrganizationOwned' }),
    "EntityDefinitions(LogicalName='fx_widget')/OneToManyRelationships?$select=SchemaName",
  ).value.map((relationship) => relationship.SchemaName);
  assert.deepEqual(names.slice(0, 2), ['fx_widget_SyncErrors', 'fx_widget_AsyncOperations']);
  assert.deepEqual(names.slice(-3), [
    'fx_widget_FileAttachments',
    'fx_widget_DuplicateMatchingRecord',
    'fx_widget_DuplicateBaseRecord',
  ]);
});

test('expanded navigations follow the order $expand names them', () => {
  const body = read(
    widgetService(),
    "EntityDefinitions(LogicalName='fx_widget')?$select=LogicalName&$expand=Keys,Attributes($select=LogicalName)",
  );
  assert.deepEqual(Object.keys(body).slice(-2), ['Keys', 'Attributes']);
});

test('unsupported and missing metadata reads answer with the native status', () => {
  const service = widgetService();
  assert.throws(
    () => request(service, "GlobalOptionSetDefinitions?$filter=Name eq 'x'"),
    (error) => error.status === 405 || error.statusCode === 405 || error.details?.httpStatus === 405,
  );
  assert.throws(
    () => request(service, "EntityDefinitions(LogicalName='fx_missing')"),
    (error) => [error.status, error.statusCode, error.details?.httpStatus].includes(404),
  );
});
