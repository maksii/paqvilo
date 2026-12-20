// @test-kind observation: metadata reads of the Dataverse Web API recorded live on 2026-12-17 (private runs open25 tables.*, open26 twoTables.* and privileges.*, open27 path.* and tableRaw.*, open29 plain.092, open30 path.*, operations-functions RetrieveEntity.absent), checked over loopback HTTP with an invented table; not replay cases
// Paths below the metadata sets, the query options those sets take, the RetrieveEntity answer and a supplied platform choice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonOf, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000c5';
const SECRET = 'PAQVILO_B5_METADATA_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000c5';
const LABEL = '60000000-0000-4000-8000-0000000000c5';
const TABLE = "EntityDefinitions(LogicalName='x_item')";

const label = (text, LanguageCode) => ({
  Label: text,
  LanguageCode,
  IsManaged: true,
  MetadataId: LABEL,
  HasChanged: null,
});
// A platform choice supplied with its definition, as an organization's own export holds it.
const componentState = {
  Name: 'componentstate',
  definition: {
    '@odata.type': '#Microsoft.Dynamics.CRM.OptionSetMetadata',
    MetadataId: '70000000-0000-4000-8000-0000000000c5',
    HasChanged: null,
    IsCustomOptionSet: false,
    IsGlobal: true,
    IsManaged: true,
    Name: 'componentstate',
    ExternalTypeName: null,
    OptionSetType: 'Picklist',
    IntroducedVersion: '5.0.0.0',
    ParentOptionSetName: null,
    Description: { LocalizedLabels: [], UserLocalizedLabel: null },
    DisplayName: { LocalizedLabels: [label('State', 1033)], UserLocalizedLabel: label('State', 1033) },
    IsCustomizable: { Value: false, CanBeChanged: false, ManagedPropertyLogicalName: 'iscustomizable' },
    Options: [
      {
        Value: 0,
        Color: null,
        IsManaged: true,
        ExternalValue: null,
        ParentValues: [],
        Tag: null,
        IsHidden: false,
        MetadataId: null,
        HasChanged: null,
        Label: {
          LocalizedLabels: [label('Shown', 1033), label('Gezeigt', 1031)],
          UserLocalizedLabel: label('Shown', 1033),
        },
        Description: { LocalizedLabels: [], UserLocalizedLabel: null },
      },
    ],
  },
};

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_rank: { dataverseType: 'int' },
      x_amount: { dataverseType: 'decimal' },
    },
    relationships: {},
  };
  state.tables.x_item = [{ x_itemid: ITEM, x_name: 'alpha', x_rank: 3 }];
  // A second platform choice after it: the supplied list keeps its own order.
  state.dataverse = {
    globalOptionSets: {
      componentstate: componentState,
      activitypointer_deliveryprioritycode: {
        Name: 'activitypointer_deliveryprioritycode',
        definition: { ...componentState.definition, Name: 'activitypointer_deliveryprioritycode', MetadataId: ITEM },
      },
    },
  };
  return state;
}

async function start(t) {
  const { api, token } = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState() });
  return async (path) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    // Read as bytes: a text answer starts with a byte order mark that a decoder would drop.
    const text = Buffer.from(await response.arrayBuffer()).toString('utf8');
    const json = jsonOf(text);
    return { status: response.status, text, json, message: json?.error?.message ?? json?.Message ?? '' };
  };
}

// Live open27 path.000 to path.010, tableRaw.003, .027, .078, open30 path.007 to path.026, path.048, path.050.
test('what follows a metadata item or set: a count, a raw value, references, or a refusal', async (t) => {
  const get = await start(t);
  const count = await get(`${TABLE}/Attributes/$count`);
  assert.equal(count.status, 200);
  assert.match(count.text, /^\uFEFF\d+$/);
  const own = await get(`${TABLE}/$count`);
  assert.equal(own.status, 404);
  assert.match(
    own.message,
    /^The request URI is not valid\. \$count cannot be applied to the segment 'EntityDefinitions'/,
  );
  // A text is answered as it is, a choice by the name of the class that holds it, a label not at all.
  assert.equal((await get(`${TABLE}/LogicalName/$value`)).text, '\uFEFFx_item');
  assert.equal((await get(`${TABLE}/OwnershipType/$value`)).text, '\uFEFFMicrosoft.AspNet.OData.EdmEnumObject');
  const label = await get(`${TABLE}/DisplayName/$value`);
  assert.equal(label.status, 405);
  assert.equal(label.message, ' $value on ComplexProperty is not supported.');
  for (const path of ['EntityDefinitions/$value', `${TABLE}/Attributes/$value`]) {
    const answer = await get(path);
    assert.equal(answer.status, 400, path);
    assert.equal(answer.message, '$value cannot be applied to a collection.', path);
  }
  for (const path of [`${TABLE}/$value`, "GlobalOptionSetDefinitions(Name='componentstate')/$value"]) {
    const answer = await get(path);
    assert.equal(answer.status, 405, path);
    assert.equal(answer.message, "The requested resource does not support http method 'GET'.", path);
  }
  const primitive = await get(`${TABLE}/Attributes(LogicalName='x_name')/LogicalName/$count`);
  assert.equal(primitive.status, 404);
  assert.match(
    primitive.message,
    /The segment 'LogicalName' refers to a primitive property, function, or service operation/,
  );
  // The references of a table's columns name the set of each column's type; a set's own references are not implemented.
  const refs = await get(`${TABLE}/Attributes/$ref`);
  assert.equal(refs.status, 200);
  assert.match(refs.json['@odata.context'], /\$metadata#Collection\(\$ref\)$/);
  assert.ok(refs.json.value.length > 1);
  for (const { '@odata.id': id } of refs.json.value) assert.match(id, /\/\w*Definitions\([0-9a-f-]{36}\)$/);
  const sets = new Set(refs.json.value.map(({ '@odata.id': id }) => /\/(\w+)\(/.exec(id)[1]));
  // A decimal column's set keeps the Metadata of its type name.
  for (const name of ['StringAttributeDefinitions', 'AttributeDefinitions', 'DecimalAttributeMetadataDefinitions'])
    assert.ok(sets.has(name), name);
  for (const path of ['EntityDefinitions/$ref', `${TABLE}/$ref`]) {
    const answer = await get(path);
    assert.equal(answer.status, 500, path);
    assert.equal(answer.json.ExceptionType, 'System.NotImplementedException', path);
  }
  // Only the keys of a set's type address its items; an empty key is the set itself.
  const key = await get("EntityDefinitions(SchemaName='x_item')");
  assert.equal(key.status, 400);
  assert.match(
    key.message,
    /^The key in the request URI is not valid for resource 'Microsoft\.Dynamics\.CRM\.EntityMetadata'\./,
  );
  const empty = await get('EntityDefinitions()');
  assert.equal(empty.status, 200);
  assert.match(empty.json['@odata.context'], /\$metadata#EntityDefinitions$/);
  assert.ok(empty.json.value.some((table) => table.LogicalName === 'x_item'));
  // A property of a relationship that does not exist fails inside the service; a missing choice names its empty id.
  const relationship = await get("RelationshipDefinitions(SchemaName='x_none')/SchemaName");
  assert.equal(relationship.status, 500);
  assert.equal(relationship.message, 'Object reference not set to an instance of an object.');
  const choice = await get("GlobalOptionSetDefinitions(Name='x_none')/Name");
  assert.equal(choice.status, 404);
  assert.equal(
    choice.message,
    'Could not find an optionset with name x_none and id 00000000-0000-0000-0000-000000000000.',
  );
});

// Live open25 tables.010 to .030, table.008, open26 twoTables.000 to .012, choices.007, privileges.002 to .004.
test('a metadata set reads its options in the order the service checks them', async (t) => {
  const get = await start(t);
  const refused = async (path, status, message) => {
    const answer = await get(path);
    assert.equal(answer.status, status, path);
    assert.equal(answer.message, message, path);
  };
  const redacted = 'The query parameter [REDACTED] is not supported';
  await refused('EntityDefinitions?$select=LogicalName&$top=1', 400, redacted);
  await refused('EntityDefinitions?$select=LogicalName&$orderby=LogicalName', 400, redacted);
  // An unknown option is refused after $search, $levels, $skiptoken and a stored query, and before anything else.
  await refused('EntityDefinitions?x=1&$filter=zz eq 1', 400, redacted);
  await refused('EntityDefinitions?x=1&$search=x', 501, 'The "$search" query parameter isn\'t supported.');
  await refused('EntityDefinitions?x=1&$levels=1', 501, 'The "$levels" query parameter isn\'t supported.');
  await refused('EntityDefinitions?x=1&$skiptoken=x', 400, 'Malformed XML');
  await refused('EntityDefinitions?x=1&fetchXml=x', 400, 'Custom Query options are not supported on Metadata entities');
  await refused(
    'EntityDefinitions?$select=LogicalName&$deltatoken=x',
    500,
    "Unable to cast object of type 'Microsoft.Crm.Metadata.XrmMetadataEntityMetadata' to type 'Microsoft.Crm.Metadata.EntityMetadata'.",
  );
  await refused(
    'EntityDefinitions?$select=LogicalName&$expand=zz',
    400,
    "Could not find a property named 'zz' on type 'Microsoft.Dynamics.CRM.EntityMetadata'.",
  );
  await refused(
    `${TABLE}?$select=LogicalName&$filter=zz eq 1`,
    400,
    'The query parameter $filter is not supported on EntityMetadata',
  );
  await refused(
    'GlobalOptionSetDefinitions?$select=Name&$filter=zz eq 1',
    405,
    'The query parameter $filter is not supported on GlobalOptionSetDefinitions',
  );
  for (const query of ['x=1', '=1', '$nope=1'])
    await refused(`${TABLE}/Privileges?${query}`, 400, 'query parameters not supported on complex type.');
  const counted = await get("EntityDefinitions?$filter=LogicalName eq 'x_item'&$select=LogicalName&$count=true");
  assert.equal(counted.status, 200);
  assert.equal(counted.json['@odata.count'], 1);
});

// Live open29 plain.092 and operations-functions RetrieveEntity.absent.
test('RetrieveEntity answers the complex entity with empty lists, and a missing id with the metadata version', async (t) => {
  const get = await start(t);
  const answer = await get(
    "RetrieveEntity(LogicalName=@l,EntityFilters=@f,RetrieveAsIfPublished=true,MetadataId=00000000-0000-0000-0000-000000000000)?@l='x_item'&@f=Microsoft.Dynamics.CRM.EntityFilters'Entity'",
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(Object.keys(answer.json), ['@odata.context', 'EntityMetadata']);
  const entity = answer.json.EntityMetadata;
  const keys = Object.keys(entity);
  // The complex type has no type annotation; it starts with the activity mask and ends with the settings.
  assert.equal(keys[0], 'ActivityTypeMask');
  assert.equal(keys.at(-1), 'Settings');
  assert.ok(!keys.includes('@odata.type'));
  assert.ok(keys.indexOf('TableType') < keys.indexOf('MetadataId'));
  assert.ok(keys.indexOf('MetadataId') < keys.indexOf('Attributes'));
  assert.equal(entity.LogicalName, 'x_item');
  for (const name of [
    'Attributes',
    'ManyToManyRelationships',
    'ManyToOneRelationships',
    'OneToManyRelationships',
    'Keys',
  ])
    assert.deepEqual(entity[name], [], name);
  const missing = await get(
    "RetrieveEntity(EntityFilters=@f,RetrieveAsIfPublished=true,MetadataId=00000000-0000-0000-0000-0000000000aa)?@f=Microsoft.Dynamics.CRM.EntityFilters'Entity'",
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, '0x80040217');
  assert.match(
    missing.message,
    /^Could not find an entity with name {2}and id 00000000-0000-0000-0000-0000000000aa \(\d+\)\.$/,
  );
});

// Live open29 plain.058 to plain.061 and plain.076: a platform choice keeps the ids, labels and languages it was exported with.
test('a platform choice supplied with its definition is answered as it stands and keeps its place in the list', async (t) => {
  const get = await start(t);
  const options = await get(
    "GlobalOptionSetDefinitions(Name='componentstate')/Microsoft.Dynamics.CRM.OptionSetMetadata/Options",
  );
  assert.equal(options.status, 200);
  assert.deepEqual(options.json.value, componentState.definition.Options);
  const item = await get("GlobalOptionSetDefinitions(Name='componentstate')");
  assert.equal(item.json.MetadataId, componentState.definition.MetadataId);
  assert.deepEqual(item.json.DisplayName, componentState.definition.DisplayName);
  const names = (await get('GlobalOptionSetDefinitions?$select=Name')).json.value.map((set) => set.Name);
  assert.ok(names.indexOf('componentstate') < names.indexOf('activitypointer_deliveryprioritycode'));
});
