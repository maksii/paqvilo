// @test-kind observation: operation answers checked against the private live runs of 2026-12-19 (dec17-lead cov3-operations 1797639396738 and cov3-operations-defs 1797639826792; step ids cited per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { install as installCustomApis } from '../lib/dataverse-customapi.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000f1';
const SECRET = 'PAQVILO_OPERATIONS_R3_LIVE_TEST_SECRET';

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    userConfigured: true,
    dataverseMetadata: { schemaName: 'x_Item' },
    fields: { x_name: { dataverseType: 'nvarchar' } },
  };
  state.tables.x_item = [
    { x_itemid: '20000000-0000-4000-8000-0000000000f1', x_name: 'alpha' },
    { x_itemid: '20000000-0000-4000-8000-0000000000f2', x_name: 'beta' },
  ];
  return state;
}

async function start(t, state = fixtureState()) {
  const session = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state,
    extensions: [...EXTENSIONS, { name: 'customapi', install: (host) => installCustomApis(host) }],
  });
  return { send: jsonRequests(session) };
}

const refusal = (answer, status, code, message) => {
  assert.equal(answer.status, status, answer.text);
  assert.deepEqual([answer.json?.error?.code, answer.json?.error?.message], [code, message]);
};
const alias = (value) => encodeURIComponent(JSON.stringify(value));

// Live r3-metadata-changes-in-string-array and its .not-in step (an AttributeQuery condition).
/* NOSONAR: asserts through refusal() */ test('RetrieveMetadataChanges refuses a string array written as one string, in the entity and the attribute query', async (t) => {
  const { send } = await start(t);
  const array = { Type: 'System.String[]', Value: '["x_item","x_other"]' };
  const condition = (Value) => ({
    FilterOperator: 'And',
    Conditions: [{ PropertyName: 'LogicalName', ConditionOperator: 'In', Value }],
  });
  refusal(
    await send(
      'GET',
      `RetrieveMetadataChanges(Query=@q)?@q=${alias({ Criteria: condition(array), Properties: { AllProperties: false, PropertyNames: ['LogicalName'] } })}`,
    ),
    400,
    '0x80060888',
    `Invalid string array '["x_item","x_other"]'.`,
  );
  const query = {
    Criteria: condition({ Type: 'System.String', Value: 'x_item' }),
    Properties: { AllProperties: false, PropertyNames: ['LogicalName', 'Attributes'] },
    AttributeQuery: { Criteria: condition({ Type: 'System.String[]', Value: '["x_name"]' }) },
  };
  refusal(
    await send('GET', `RetrieveMetadataChanges(Query=@q)?@q=${alias(query)}`),
    400,
    '0x80060888',
    `Invalid string array '["x_name"]'.`,
  );
});

// Live r3-relationship-eligibility-intersect.unknown-referenced and .unknown-referencing.
/* NOSONAR: asserts through refusal() */ test('the valid-entities functions refuse a table name the metadata cache does not know', async (t) => {
  const { send } = await start(t);
  const miss = "The entity with a name = 'x_none' with namemapping = 'Logical' was not found in the MetadataCache.";
  refusal(await send('GET', "GetValidReferencedEntities(ReferencingEntityName='x_none')"), 400, '0x80041102', miss);
  refusal(await send('GET', "GetValidReferencingEntities(ReferencedEntityName='x_none')"), 400, '0x80041102', miss);
});

// Live r3-track-changes-standard-table: the cookie of a tracked page names contact as Contact.
test('a tracked page cookie names the table by its SchemaName', async (t) => {
  const { send } = await start(t);
  const page = await send('GET', 'x_items?$select=x_name', undefined, {
    prefer: 'odata.track-changes,odata.maxpagesize=1',
  });
  assert.equal(page.status, 200, page.text);
  assert.match(page.json['@odata.nextLink'], /pagingcookie=%22%253ccookie%253e%253cx_Item%2520minTimestamp/);
});

const created = (answer) => assert.equal(answer.status, 204, answer.text);
const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const column = (type, schema, extra = {}) => ({
  '@odata.type': `Microsoft.Dynamics.CRM.${type}AttributeMetadata`,
  SchemaName: schema,
  DisplayName: label(schema),
  RequiredLevel: { Value: 'None' },
  ...extra,
});
async function definedTable(send, schema = 'new_Bin', display = 'Bin', extra = {}) {
  created(
    await send('POST', 'EntityDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
      SchemaName: schema,
      DisplayName: label(display),
      DisplayCollectionName: label(display + 's'),
      ...extra,
      OwnershipType: 'UserOwned',
      HasNotes: false,
      HasActivities: false,
      IsActivity: false,
      Attributes: [column('String', 'new_name', { MaxLength: 50, FormatName: { Value: 'Text' }, IsPrimaryName: true })],
    }),
  );
  return `EntityDefinitions(LogicalName='${schema.toLowerCase()}')`;
}

// Live r3-def-put-numeric-column-limits (.decimal.read, .maxlength-on-integer, .schema-name) and r3-def-other-verbs
// (.post-table, .delete-keys).
test('column PUTs and the verbs the definitions do not route', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send);
  created(await send('POST', `${table}/Attributes`, column('Integer', 'new_qty', { MinValue: 0, MaxValue: 10 })));
  created(await send('POST', `${table}/Attributes`, column('Decimal', 'new_amt', { Precision: 2 })));
  created(
    await send('PUT', `${table}/Attributes(LogicalName='new_amt')`, column('Decimal', 'new_amt', { Precision: 4 })),
  );
  const decimal = await send(
    'GET',
    `${table}/Attributes(LogicalName='new_amt')/Microsoft.Dynamics.CRM.DecimalAttributeMetadata?$select=Precision`,
  );
  assert.equal(decimal.json.Precision, 4);
  const integer = `${table}/Attributes(LogicalName='new_qty')`;
  const typed = 'Microsoft.Dynamics.CRM.IntegerAttributeMetadata';
  const maxLength = await send('PUT', integer, column('Integer', 'new_qty', { MaxLength: 10 }));
  assert.equal(maxLength.status, 400, maxLength.text);
  assert.equal(maxLength.json.error.code, '0x80048d19');
  assert.ok(
    maxLength.json.error.message.endsWith(
      `InnerException : Microsoft.Crm.CrmException: Invalid property 'MaxLength' was found in entity '${typed}'. ---> Microsoft.OData.ODataException: The property 'MaxLength' does not exist on type '${typed}'. Make sure to only use property names that are defined by the type.`,
    ),
    maxLength.text,
  );
  refusal(
    await send('PUT', integer, column('Integer', 'new_qtyrenamed')),
    400,
    '0x80041a06',
    'AttributeInfo.Name(new_qtyrenamed) != AttributeMetadata.PhysicalName(new_qty)',
  );
  created(
    await send('POST', `${table}/Keys`, {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityKeyMetadata',
      SchemaName: 'new_namekey',
      KeyAttributes: ['new_name'],
    }),
  );
  refusal(
    await send('PUT', `${table}/Keys(LogicalName='new_namekey')`, { SchemaName: 'new_namekey' }),
    405,
    '0x80040315',
    'Request not supported UpdateEntityKey#api/data',
  );
  refusal(
    await send('POST', table, {}),
    405,
    '0x80060888',
    'Unmapped Request found, PathTemplate:~/entityset/key, HttpVerb:POST',
  );
  refusal(
    await send('DELETE', `${table}/Keys`),
    405,
    '',
    "The requested resource does not support http method 'DELETE'.",
  );
});

// Live r3-def-put-global-choice-existing.read.
test('the options of a global choice the Web API creates have an empty external value', async (t) => {
  const { send } = await start(t);
  created(
    await send('POST', 'GlobalOptionSetDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.OptionSetMetadata',
      Name: 'new_sizes',
      DisplayName: label('Sizes'),
      OptionSetType: 'Picklist',
      Options: [{ Value: 1, Label: label('One') }],
    }),
  );
  const read = await send(
    'GET',
    "GlobalOptionSetDefinitions(Name='new_sizes')/Microsoft.Dynamics.CRM.OptionSetMetadata?$select=Options",
  );
  assert.equal(read.status, 200, read.text);
  assert.equal(read.json.Options[0].ExternalValue, '');
});

const customApiRow = (id, uniquename, extra) => ({
  customapiid: id,
  uniquename,
  name: uniquename,
  bindingtype: 0,
  boundentitylogicalname: null,
  isfunction: false,
  isprivate: false,
  allowedcustomprocessingsteptype: 0,
  executeprivilegename: null,
  workflowsdkstepenabled: false,
  ...extra,
});
const requiredParameter = (id, uniquename, type) => ({
  customapirequestparameterid: id,
  customapiid: '56000000-0000-4000-8000-0000000000f1',
  uniquename,
  name: uniquename,
  type,
  isoptional: false,
});
const missingParameters = (names) =>
  `InnerException : Microsoft.OData.ODataException: One or more parameters of the operation 'x_Needs' are missing from the request payload. The missing parameters are: ${names}.`;

function customApiState() {
  const state = fixtureState();
  state.tables.customapi = [
    customApiRow('56000000-0000-4000-8000-0000000000f1', 'x_Needs'),
    customApiRow('56000000-0000-4000-8000-0000000000f2', 'x_RowFn', {
      bindingtype: 1,
      boundentitylogicalname: 'x_item',
      isfunction: true,
    }),
  ];
  state.tables.customapirequestparameter = [
    requiredParameter('57000000-0000-4000-8000-0000000000f1', 'Name', 10),
    requiredParameter('57000000-0000-4000-8000-0000000000f2', 'Count', 7),
  ];
  state.tables.customapiresponseproperty = [
    {
      customapiresponsepropertyid: '58000000-0000-4000-8000-0000000000f1',
      customapiid: '56000000-0000-4000-8000-0000000000f2',
      uniquename: 'Reply',
      name: 'Reply',
      type: 10,
    },
  ];
  return state;
}

// Live r3-temp-custom-api-required-parameters (.no-body, .string-only, .string-null) and
// r3-temp-custom-api-bound-function-on-probe.missing-row.
test('custom API calls: every missing required parameter is listed, a body-less call misses the field, a bound function runs on a missing row', async (t) => {
  const { send } = await start(t, customApiState());
  for (const [body, names] of [
    [{}, 'Name,Count'],
    [{ Name: 'x' }, 'Count'],
    [{ Count: 1 }, 'Name'],
  ]) {
    const answer = await send('POST', 'x_Needs', body);
    assert.equal(answer.status, 400, answer.text);
    assert.ok(answer.json.error.message.includes(missingParameters(names)), answer.text);
  }
  const nulled = await send('POST', 'x_Needs', { Name: null, Count: 1 });
  assert.ok(
    nulled.json.error.message.endsWith(
      "A null value was found for the property named 'Name', which has the expected type 'Edm.String[Nullable=False]'. The expected type 'Edm.String[Nullable=False]' does not allow null values.",
    ),
    nulled.text,
  );
  refusal(
    await send('POST', 'x_Needs'),
    400,
    '0x80040203',
    "Required field 'Name' is missing for RequestName='x_Needs'",
  );
  const absent = await send('GET', 'x_items(20000000-0000-4000-8000-0000000000ff)/Microsoft.Dynamics.CRM.x_RowFn()');
  assert.equal(absent.status, 200, absent.text);
  assert.equal(absent.json.Reply, null);
});

const responseProperty = (id, api, uniquename, type, extra = {}) => ({
  customapiresponsepropertyid: id,
  customapiid: api,
  uniquename,
  name: uniquename,
  type,
  ...extra,
});
function definitionApiState() {
  const state = fixtureState();
  const echo = '56000000-0000-4000-8000-0000000000e1';
  const column = '56000000-0000-4000-8000-0000000000e2';
  state.tables.customapi = [
    customApiRow(echo, 'x_Echo'),
    customApiRow(column, 'x_ColFn', { bindingtype: 2, boundentitylogicalname: 'x_item', isfunction: true }),
  ];
  state.tables.customapirequestparameter = [
    { ...requiredParameter('57000000-0000-4000-8000-0000000000e1', 'Text', 10), customapiid: echo, isoptional: true },
    { ...requiredParameter('57000000-0000-4000-8000-0000000000e2', 'Count', 7), customapiid: column },
  ];
  state.tables.customapiresponseproperty = [
    responseProperty('58000000-0000-4000-8000-0000000000e1', echo, 'OutRow', 3, { logicalentityname: 'x_item' }),
    responseProperty('58000000-0000-4000-8000-0000000000e2', echo, 'OutPrice', 8),
    responseProperty('58000000-0000-4000-8000-0000000000e3', echo, 'OutRef', 5, { logicalentityname: 'x_item' }),
    responseProperty('58000000-0000-4000-8000-0000000000e4', echo, 'OutText', 10),
    responseProperty('58000000-0000-4000-8000-0000000000e5', column, 'Amount', 6),
  ];
  return state;
}

// @test-kind observation: live cov4-operations 1797644103755 r4-custom-api-immutable-columns (each PATCH answers 204 and the read and call keep the created value), r4-custom-api-definition-create-refusals.duplicate-parameter, r4-custom-api-csdl.call-csdl and r4-collection-bound-custom-function.missing-required
test('custom API definitions: names, kinds and bindings stay, a duplicate parameter breaks the key, responses list navigation properties last', async (t) => {
  const { send } = await start(t, definitionApiState());
  const echo = 'customapis(56000000-0000-4000-8000-0000000000e1)';
  for (const change of [
    { uniquename: 'x_Renamed' },
    { isfunction: true },
    { bindingtype: 1, boundentitylogicalname: 'x_item' },
  ])
    created(await send('PATCH', echo, change));
  const read = await send('GET', `${echo}?$select=uniquename,isfunction,bindingtype,boundentitylogicalname`);
  assert.deepEqual(
    [read.json.uniquename, read.json.isfunction, read.json.bindingtype, read.json.boundentitylogicalname],
    ['x_Echo', false, 0, null],
  );
  const parameter = 'customapirequestparameters(57000000-0000-4000-8000-0000000000e1)';
  created(await send('PATCH', parameter, { type: 7, isoptional: false }));
  const kept = await send('GET', `${parameter}?$select=type,isoptional`);
  assert.deepEqual([kept.json.type, kept.json.isoptional], [10, true]);
  const answer = await send('POST', 'x_Echo', { Text: 'x' });
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(
    Object.keys(answer.json).filter((key) => !key.startsWith('@')),
    ['OutPrice', 'OutText', 'OutRow', 'OutRef'],
  );
  refusal(
    await send('POST', 'customapirequestparameters', {
      uniquename: 'TEXT',
      name: 'TEXT',
      type: 10,
      isoptional: true,
      'CustomAPIId@odata.bind': '/customapis(56000000-0000-4000-8000-0000000000e1)',
    }),
    400,
    '0x80072013',
    'Cannot complete the creation of CustomAPIRequestParameter because it violates a database constraint. The violation happens on the key uniquename: TEXT,customapiid: 56000000-0000-4000-8000-0000000000e1. Please delete the existing record or use update.',
  );
  refusal(
    await send('GET', 'x_items/Microsoft.Dynamics.CRM.x_ColFn()'),
    400,
    '0x80060888',
    'Bad Request - Error in query syntax.',
  );
});

// @test-kind observation: live cov4-operations 1797644103755 r4-key-size-and-unknown-column (and its .one-long-column, .unknown-column, .no-columns steps), r4-table-create-refusals (.no-attributes, .no-primary-name, .no-hasnotes), r4-lookup-column-through-attributes (.no-type), r4-solution-header-unknown-solution and cleanup.attempt.table.no-prefix
test('definition writes refuse what the service refuses, with its codes', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send);
  created(await send('POST', `${table}/Attributes`, column('String', 'new_long', { MaxLength: 1000 })));
  const key = (SchemaName, KeyAttributes) =>
    send('POST', `${table}/Keys`, {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityKeyMetadata',
      SchemaName,
      KeyAttributes,
    });
  refusal(
    await key('new_bigkey', ['new_long']),
    400,
    '0x80060895',
    'Index size exceeded the size limit of 1700 bytes. The key is too large. Try removing some columns or making the strings in string columns shorter.',
  );
  refusal(await key('new_nokey', ['new_nope']), 400, '0x80040203', 'Attribute(s) new_nope not found for the Entity');
  refusal(await key('new_emptykey', []), 400, '0x80040203', 'The attributes must be defined for creating an EntityKey');
  const tableBody = (extra) => ({
    '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
    SchemaName: 'new_Other',
    DisplayName: label('Other'),
    DisplayCollectionName: label('Others'),
    OwnershipType: 'UserOwned',
    HasNotes: false,
    HasActivities: false,
    IsActivity: false,
    ...extra,
  });
  const missing = (name) => `Required field '${name}' is missing for RequestName='CreateEntity'`;
  refusal(await send('POST', 'EntityDefinitions', tableBody()), 400, '0x80040203', missing('PrimaryAttribute'));
  refusal(
    await send(
      'POST',
      'EntityDefinitions',
      tableBody({ Attributes: [column('String', 'new_text', { MaxLength: 10 })] }),
    ),
    400,
    '0x80040203',
    missing('PrimaryAttribute'),
  );
  refusal(
    await send('POST', 'EntityDefinitions', tableBody({ HasNotes: undefined })),
    400,
    '0x80040203',
    missing('HasNotes'),
  );
  refusal(
    await send('POST', `${table}/Attributes`, column('Lookup', 'new_direct', { Targets: ['x_item'] })),
    400,
    '0x80040203',
    'Attribute of type LookupAttributeMetadata cannot be created through the SDK',
  );
  const untyped = await send('POST', `${table}/Attributes`, {
    SchemaName: 'new_notype',
    DisplayName: label('new_notype'),
    MaxLength: 100,
  });
  assert.equal(untyped.status, 400, untyped.text);
  assert.equal(untyped.json.error.code, '0x80048d19');
  assert.ok(
    untyped.json.error.message.includes(
      "Invalid property 'MaxLength' was found in entity 'Microsoft.Dynamics.CRM.AttributeMetadata'.",
    ),
    untyped.text,
  );
  const inSolution = await send('POST', `${table}/Attributes`, column('String', 'new_insol', { MaxLength: 10 }), {
    'MSCRM.SolutionUniqueName': 'new_nosuchsolution',
  });
  refusal(inSolution, 404, '0x80040217', 'The given solution unique name (new_nosuchsolution) is not valid');
  refusal(
    await send('DELETE', "EntityDefinitions(LogicalName='new_gone')"),
    404,
    '0x80040217',
    'Could not find an entity with specified entity logicalname: new_gone',
  );
});

// @test-kind observation: live cov4-operations 1797644103755 setup.relationship.read and r4-relationship-put-success (.by-schema-name.read, .schema-name-change)
test('a created 1:N relationship has the service defaults, a PUT sets its menu, a new SchemaName finds no relationship', async (t) => {
  const { send } = await start(t);
  await definedTable(send);
  const body = {
    '@odata.type': 'Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
    SchemaName: 'new_item_bin',
    ReferencedEntity: 'x_item',
    ReferencingEntity: 'new_bin',
    ReferencedAttribute: 'x_itemid',
    Lookup: {
      '@odata.type': 'Microsoft.Dynamics.CRM.LookupAttributeMetadata',
      SchemaName: 'new_itemref',
      DisplayName: label('Item'),
    },
  };
  created(await send('POST', 'RelationshipDefinitions', body));
  const path =
    "RelationshipDefinitions(SchemaName='new_item_bin')/Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata";
  const read = (await send('GET', path)).json;
  assert.deepEqual([read.SecurityTypes, read.IntroducedVersion, read.RelationshipBehavior], ['Append', '1.0', 1]);
  const menu = read.AssociatedMenuConfiguration;
  assert.deepEqual([menu.Behavior, menu.Order, menu.IsCustomizable], ['UseCollectionName', 10000, true]);
  const put = {
    ...body,
    ReferencingAttribute: 'new_itemref',
    CascadeConfiguration: {
      Assign: 'NoCascade',
      Delete: 'Restrict',
      Archive: 'NoCascade',
      Merge: 'NoCascade',
      Reparent: 'NoCascade',
      Share: 'NoCascade',
      Unshare: 'NoCascade',
      RollupView: 'NoCascade',
    },
    AssociatedMenuConfiguration: { Behavior: 'UseLabel', Group: 'Details', Label: label('Bins here'), Order: 10000 },
  };
  created(await send('PUT', "RelationshipDefinitions(SchemaName='new_item_bin')", put));
  const changed = (await send('GET', path)).json.AssociatedMenuConfiguration;
  assert.deepEqual(
    [changed.Behavior, changed.IsCustomizable, changed.Label.UserLocalizedLabel.Label],
    ['UseLabel', true, 'Bins here'],
  );
  refusal(
    await send('PUT', "RelationshipDefinitions(SchemaName='new_item_bin')", { ...put, SchemaName: 'new_item_binx' }),
    404,
    '0x80040217',
    'Could not find an Entity Relationship with specified schema name: new_item_binx',
  );
});

function csdlApiState() {
  const state = fixtureState();
  const every = '56000000-0000-4000-8000-0000000000c1';
  const fn = '56000000-0000-4000-8000-0000000000c2';
  const coll = '56000000-0000-4000-8000-0000000000c3';
  state.tables.customapi = [
    customApiRow(every, 'x_All'),
    customApiRow(fn, 'x_RowFn', { isfunction: true, bindingtype: 1, boundentitylogicalname: 'x_item' }),
    customApiRow(coll, 'x_Rows'),
    customApiRow('56000000-0000-4000-8000-0000000000c4', 'x_Hidden', { isprivate: true }),
  ];
  const parameter = (id, api, name, code, required, extra = {}) => ({
    ...requiredParameter(id, name, code),
    customapiid: api,
    isoptional: !required,
    ...extra,
  });
  state.tables.customapirequestparameter = [
    parameter('57000000-0000-4000-8000-0000000000c1', every, 'Name', 10, true),
    parameter('57000000-0000-4000-8000-0000000000c2', every, 'Amount', 2, true),
    parameter('57000000-0000-4000-8000-0000000000c3', every, 'RowAny', 3, false),
    parameter('57000000-0000-4000-8000-0000000000c4', fn, 'Count', 7, true),
    parameter('57000000-0000-4000-8000-0000000000c5', fn, 'Text', 10, false),
  ];
  state.tables.customapiresponseproperty = [
    responseProperty('58000000-0000-4000-8000-0000000000c1', every, 'OutPrice', 8),
    responseProperty('58000000-0000-4000-8000-0000000000c2', every, 'OutRow', 3, { logicalentityname: 'x_item' }),
    responseProperty('58000000-0000-4000-8000-0000000000c3', every, 'OutRows', 4),
    responseProperty('58000000-0000-4000-8000-0000000000c4', every, 'OutRef', 5, { logicalentityname: 'x_item' }),
    responseProperty('58000000-0000-4000-8000-0000000000c5', every, 'OutNames', 11),
    responseProperty('58000000-0000-4000-8000-0000000000c6', fn, 'Amount', 2),
    responseProperty('58000000-0000-4000-8000-0000000000c7', coll, 'Rows', 4),
  ];
  return state;
}
const fixtureElements = (xml) =>
  [
    ...xml
      .replace(/>\s+</g, '><')
      .matchAll(
        /<(Action|Function|ComplexType|ActionImport|FunctionImport) Name="x_[^"]*"[^>]*?(?:\/>|>[\s\S]*?<\/\1>)/g,
      ),
  ].map(([text]) => text);

// @test-kind observation: live cov5-operations 1797647698206 r5-custom-api-csdl-accept-xml (the custom API elements of the $metadata answer, read with Accept: application/xml) and its .call.lone-collection step (204)
test('$metadata writes custom APIs as the service does: facets, navigation response properties, imports; private APIs left out', async (t) => {
  const { send } = await start(t, csdlApiState());
  const document = await send('GET', '$metadata', undefined, { accept: 'application/xml' });
  assert.equal(document.status, 200, document.text);
  assert.deepEqual(fixtureElements(document.text).sort(), [
    '<Action Name="x_All"><Parameter Name="Name" Type="Edm.String" Nullable="false" Unicode="false" /><Parameter Name="Amount" Type="Edm.Decimal" Nullable="false" Scale="Variable" /><Parameter Name="RowAny" Type="mscrm.crmbaseentity" /><ReturnType Type="mscrm.x_AllResponse" Nullable="false" /></Action>',
    '<Action Name="x_Rows"><ReturnType Type="Collection(mscrm.crmbaseentity)" Nullable="false" /></Action>',
    '<ActionImport Name="x_All" Action="Microsoft.Dynamics.CRM.x_All" />',
    '<ActionImport Name="x_Rows" Action="Microsoft.Dynamics.CRM.x_Rows" />',
    '<ComplexType Name="x_AllResponse"><Property Name="OutPrice" Type="Edm.Decimal" Scale="Variable" /><NavigationProperty Name="OutRow" Type="mscrm.x_item" Nullable="false" /><NavigationProperty Name="OutRows" Type="Collection(mscrm.crmbaseentity)" /><NavigationProperty Name="OutRef" Type="mscrm.x_item" Nullable="false" /><Property Name="OutNames" Type="Collection(Edm.String)" Unicode="false" /></ComplexType>',
    '<ComplexType Name="x_RowFnResponse"><Property Name="Amount" Type="Edm.Decimal" Scale="Variable" /></ComplexType>',
    '<Function Name="x_RowFn" IsBound="true"><Parameter Name="entity" Type="mscrm.x_item" Nullable="false" /><Parameter Name="Count" Type="Edm.Int32" Nullable="false" /><Parameter Name="Text" Type="Edm.String" Unicode="false"><Annotation Term="Org.OData.Core.V1.OptionalParameter" /></Parameter><ReturnType Type="mscrm.x_RowFnResponse" Nullable="false" /></Function>',
  ]);
  const lone = await send('POST', 'x_Rows', {});
  assert.equal(lone.status, 204, lone.text);
});

// @test-kind observation: live cov5-operations 1797647698206 r5-key-size-boundary (and .under, .over, .with-integer): text takes two bytes per character, a whole number four, and 1700 bytes still fit
test('an alternate key fits up to 1700 bytes: two per text character, four for a whole number', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send);
  for (const length of [849, 850, 851])
    created(await send('POST', `${table}/Attributes`, column('String', `new_edge${length}`, { MaxLength: length })));
  created(await send('POST', `${table}/Attributes`, column('Integer', 'new_count')));
  const key = (SchemaName, KeyAttributes) =>
    send('POST', `${table}/Keys`, {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityKeyMetadata',
      SchemaName,
      KeyAttributes,
    });
  const limit =
    'Index size exceeded the size limit of 1700 bytes. The key is too large. Try removing some columns or making the strings in string columns shorter.';
  assert.equal((await key('new_key850', ['new_edge850'])).status, 204);
  assert.equal((await key('new_key849', ['new_edge849'])).status, 204);
  refusal(await key('new_key851', ['new_edge851']), 400, '0x80060895', limit);
  refusal(await key('new_keyint', ['new_edge849', 'new_count']), 400, '0x80060895', limit);
});

const oneToMany = (SchemaName, ReferencedEntity, ReferencingEntity, lookup, extra = {}) => ({
  '@odata.type': 'Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
  SchemaName,
  ReferencedEntity,
  ReferencingEntity,
  Lookup: {
    '@odata.type': 'Microsoft.Dynamics.CRM.LookupAttributeMetadata',
    SchemaName: lookup,
    DisplayName: label(lookup),
  },
  ...extra,
});

// @test-kind observation: live cov6-operations 1797653526063 r6-relationship-create-refusals (.rerun, .same-lookup, .same-navigation, .unknown-referenced, .no-prefix, .many-to-many-rerun)
// prettier-ignore
test('a relationship create is refused for a taken navigation, lookup or name and an unknown table, with the service codes', async (t) => { // NOSONAR: asserts through refusal() and created()
  const { send } = await start(t);
  await definedTable(send);
  await definedTable(send, 'new_Two', 'Two');
  const post = (body) => send('POST', 'RelationshipDefinitions', body);
  created(await post(oneToMany('new_binrel', 'new_bin', 'new_two', 'new_binref')));
  const navigation = 'NavigationPropertyName new_binrel is not unique within an entity';
  refusal(await post(oneToMany('new_binrel', 'new_bin', 'new_two', 'new_binref')), 400, '0x80072551', navigation);
  refusal(
    await post(oneToMany('new_binrel2', 'new_bin', 'new_two', 'new_binref')),
    400,
    '0x80047013',
    'An attribute with the specified name new_binref already exists for entity new_two.',
  );
  refusal(
    await post(
      oneToMany('new_binrel3', 'new_bin', 'new_two', 'new_binref3', {
        ReferencedEntityNavigationPropertyName: 'new_binrel',
      }),
    ),
    400,
    '0x80072551',
    navigation,
  );
  refusal(
    await post(oneToMany('new_binrel4', 'new_none', 'new_two', 'new_binref4')),
    404,
    '0x80040217',
    'Could not find an entity with specified entity logicalname: new_none',
  );
  refusal(
    await post(oneToMany('binrel', 'new_bin', 'new_two', 'new_binref5')),
    400,
    '0x80044366',
    'The schema name binrel for type EntityRelationship is invalid or missing.Custom attribute, entity, entitykey, option set and relationship names must start with a valid customization prefix.The prefix for a solution component should match the prefix that is specified for the publisher of the solution.',
  );
  const manyToMany = {
    '@odata.type': 'Microsoft.Dynamics.CRM.ManyToManyRelationshipMetadata',
    SchemaName: 'new_binmm',
    Entity1LogicalName: 'new_bin',
    Entity2LogicalName: 'new_two',
    IntersectEntityName: 'new_binmm',
  };
  created(await post(manyToMany));
  refusal(
    await post(manyToMany),
    400,
    '0x80044363',
    'The schema name new_binmm for type EntityRelationship is not unique. An new_binmm with same name already exists.',
  );
});

// @test-kind observation: live cov6-operations 1797653526063 r6-global-choice-create-refusals (.rerun, .rename) and r6-global-choice-bind-unknown-id
// prettier-ignore
test('a global choice create, rename and bind are refused as the service refuses them', async (t) => { // NOSONAR: asserts through refusal() and created()
  const { send } = await start(t);
  const table = await definedTable(send);
  const choice = (Name) => ({
    '@odata.type': 'Microsoft.Dynamics.CRM.OptionSetMetadata',
    Name,
    OptionSetType: 'Picklist',
    IsGlobal: true,
    DisplayName: label('Temp'),
    Options: [{ Value: 100000000, Label: label('One') }],
  });
  created(await send('POST', 'GlobalOptionSetDefinitions', choice('new_tmpc')));
  refusal(
    await send('POST', 'GlobalOptionSetDefinitions', choice('new_tmpc')),
    400,
    '0x80044363',
    'The schema name new_tmpc for type OptionSet is not unique. An new_tmpc with same name already exists.',
  );
  const { MetadataId } = (await send('GET', "GlobalOptionSetDefinitions(Name='new_tmpc')?$select=Name")).json;
  refusal(
    await send('PUT', "GlobalOptionSetDefinitions(Name='new_tmpc')", { ...choice('new_tmpd'), MetadataId }),
    400,
    '0x80048403',
    `Cannot Update Option set- Name:new_tmpd, Id: ${MetadataId} because Option set name (new_tmpd) doesn't match with the one stored in DB (new_tmpc).`,
  );
  refusal(
    await send(
      'POST',
      `${table}/Attributes`,
      column('Picklist', 'new_gmiss', {
        'GlobalOptionSet@odata.bind': '/GlobalOptionSetDefinitions(6b3f9a10-3c1e-4c55-9d2a-0f6f4a1b2c3d)',
      }),
    ),
    400,
    '0x80048403',
    'IsGlobal is not specified. When IsGlobal is true the picklist will use the global option set that matches the specified option set name.',
  );
});

// @test-kind observation: live cov6-operations 1797653526063 r6-merge-reference-refusals (and .mixed-tables)
// prettier-ignore
test('Merge refuses a keyless Target, and an absent Target before comparing the tables', async (t) => { // NOSONAR: asserts through refusal()
  const { send } = await start(t);
  const absent = '5d0b6a4e-7c1f-4f0e-9a51-3b1f2e9c0d11';
  const merge = (Target, Subordinate) =>
    send('POST', 'Merge', {
      Target,
      Subordinate,
      UpdateContent: { '@odata.type': 'Microsoft.Dynamics.CRM.account' },
      PerformParentingChecks: false,
    });
  refusal(
    await merge(
      { '@odata.type': 'Microsoft.Dynamics.CRM.account', name: 'no key' },
      { '@odata.type': 'Microsoft.Dynamics.CRM.account', accountid: absent },
    ),
    400,
    '0x80060888',
    'EdmEntityObject passed has neither primary or alternate key values set.',
  );
  refusal(
    await merge(
      { '@odata.type': 'Microsoft.Dynamics.CRM.account', accountid: absent },
      { '@odata.type': 'Microsoft.Dynamics.CRM.contact', contactid: '5d0b6a4e-7c1f-4f0e-9a51-3b1f2e9c0d12' },
    ),
    404,
    '0x80040217',
    `Entity 'account' With Id = ${absent} Does Not Exist`,
  );
});

async function settledJob(send, id) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const job = await send(
      'GET',
      `asyncoperations(${id})?$select=name,statecode,statuscode,message,friendlymessage,errorcode`,
    );
    if (job.json?.statecode === 3) return job.json;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('The index job did not complete');
}

// @test-kind observation: live cov6-operations 1797653526063 r6-key-index-job-read (.status1 to .status3, .failed, .active) and cov5-operations 1797647698206 r5-key-size-boundary.status: the newest key is listed first; the index jobs' names and failure texts
test('key index jobs are named after the table display name and a failed one carries the service texts; the newest key is first', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send, 'new_Bin', 'Temporary K');
  created(await send('POST', `${table}/Attributes`, column('String', 'new_dup', { MaxLength: 50 })));
  created(await send('POST', `${table}/Attributes`, column('String', 'new_uniq', { MaxLength: 50 })));
  for (const n of [1, 2])
    created(await send('POST', 'new_bins', { new_name: 'row ' + n, new_dup: 'same', new_uniq: 'unique ' + n }));
  const key = (SchemaName, KeyAttributes) =>
    send('POST', `${table}/Keys`, {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityKeyMetadata',
      SchemaName,
      DisplayName: label(SchemaName),
      KeyAttributes,
    });
  created(await key('new_dupkey', ['new_dup']));
  created(await key('new_uniqkey', ['new_uniq']));
  const keys = (await send('GET', `${table}/Keys?$select=LogicalName,AsyncJob`)).json.value;
  assert.deepEqual(
    keys.map((k) => k.LogicalName),
    ['new_uniqkey', 'new_dupkey'],
  );
  const [unique, duplicate] = await Promise.all(keys.map((k) => settledJob(send, k.AsyncJob)));
  assert.deepEqual(
    [duplicate.name, duplicate.statuscode, duplicate.errorcode, duplicate.friendlymessage, duplicate.message],
    [
      'Create index for new_dupkey for entity Temporary K',
      31,
      -2147204784,
      "Index creation failed for Entity Key 'new_dupkey' on Entity 'new_bin' due to duplicate key records found in the database for the selected columns: 'new_dup'.",
      'System.ServiceModel.FaultException`1[Microsoft.Xrm.Sdk.OrganizationServiceFault]:  Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: 1505',
    ],
  );
  assert.deepEqual(
    [unique.name, unique.statuscode, unique.errorcode, unique.friendlymessage, unique.message],
    ['Create index for new_uniqkey for entity Temporary K', 30, null, null, null],
  );
});

const relative = (link) => link.replace(/^https?:\/\/[^/]+\/api\/data\/v9\.2\//, '');

// @test-kind observation: live cov6-operations 1797653526063 r6-delta-follow-paged (.next1, .next2, .after3) and r6-delta-count-valid-token: a delta smaller page size pages the changes in version order, deletions last, the token kept on every page
test('a delta read pages its changes by odata.maxpagesize and ends with a fresh delta link', async (t) => {
  const { send } = await start(t);
  const track = { prefer: 'odata.track-changes' };
  const paged = { prefer: 'odata.track-changes,odata.maxpagesize=2' };
  const begin = await send('GET', 'x_items?$select=x_name', undefined, track);
  const deltaLink = begin.json['@odata.deltaLink'];
  const token = new URL(deltaLink).searchParams.get('$deltatoken');
  for (const name of ['one', 'two', 'three']) created(await send('POST', 'x_items', { x_name: name }));
  created(await send('PATCH', 'x_items(20000000-0000-4000-8000-0000000000f1)', { x_name: 'alpha updated' }));
  created(await send('DELETE', 'x_items(20000000-0000-4000-8000-0000000000f2)'));
  const count = await send('GET', `x_items/$count?$deltatoken=${encodeURIComponent(token)}`);
  assert.equal(count.text.replace(/^\uFEFF/, ''), '5');
  const names = (page) => page.json.value.map((row) => row.x_name ?? row.reason);
  const first = await send('GET', relative(deltaLink), undefined, paged);
  assert.deepEqual(names(first), ['one', 'two']);
  assert.equal(first.json['@odata.deltaLink'], undefined);
  assert.match(first.json['@odata.nextLink'], /\$deltatoken=[^&]+&\$skiptoken=%3Ccookie%20pagenumber=%222%22/);
  const second = await send('GET', relative(first.json['@odata.nextLink']), undefined, paged);
  assert.deepEqual(names(second), ['three', 'alpha updated']);
  const third = await send('GET', relative(second.json['@odata.nextLink']), undefined, paged);
  assert.deepEqual(names(third), ['deleted']);
  assert.equal(third.json['@odata.nextLink'], undefined);
  const after = await send('GET', relative(third.json['@odata.deltaLink']), undefined, paged);
  assert.deepEqual(after.json.value, []);
});

// @test-kind observation: live cov6-operations 1797653526063 r6-second-parental-relationship-conflict.children: a table created through the Web API has the platform lookups of its system columns, first and in this order
test('a created user-owned table has the platform many-to-one relationships, and they go with the table', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send);
  const list = await send('GET', `${table}/ManyToOneRelationships?$select=SchemaName`);
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(
    list.json.value.map((r) => r.SchemaName),
    [
      'lk_new_bin_createdby',
      'lk_new_bin_createdonbehalfby',
      'lk_new_bin_modifiedby',
      'lk_new_bin_modifiedonbehalfby',
      'user_new_bin',
      'team_new_bin',
      'owner_new_bin',
      'business_unit_new_bin',
    ],
  );
  const unit = list.json.value.find((r) => r.SchemaName === 'business_unit_new_bin');
  // A keyed many-to-one member is never found; RelationshipDefinitions names it by id (live cov11b-operations
  // 1797708784469 r11-key-name-case-and-foreign-key-names.probe-owner.ManyToOneRelationships.id 404, .definitions.id 200).
  const cascade = await send(
    'GET',
    `RelationshipDefinitions(${unit.MetadataId})/Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata?$select=CascadeConfiguration`,
  );

  assert.deepEqual(
    [cascade.json.CascadeConfiguration.Delete, cascade.json.CascadeConfiguration.Assign],
    ['Restrict', 'NoCascade'],
  );
  created(await send('DELETE', table));
  assert.equal(
    (await send('GET', "RelationshipDefinitions(SchemaName='lk_new_bin_createdby')?$select=SchemaName")).status,
    404,
  );
});

// @test-kind observation: live cov6-operations 1797653526063 r6-key-index-job-read.failed and .active: an asyncoperation row, whose standard definition has no versionnumber, carries no ETag; a row of a versioned table does
test('a row of a table without a row version carries no ETag', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send);
  created(await send('POST', `${table}/Attributes`, column('String', 'new_code', { MaxLength: 50 })));
  created(
    await send('POST', `${table}/Keys`, {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityKeyMetadata',
      SchemaName: 'new_codekey',
      DisplayName: label('Code'),
      KeyAttributes: ['new_code'],
    }),
  );
  const [key] = (await send('GET', `${table}/Keys?$select=AsyncJob`)).json.value;
  const job = await settledJob(send, key.AsyncJob);
  assert.equal(Object.hasOwn(job, '@odata.etag'), false);
  const item = await send('GET', 'x_items(20000000-0000-4000-8000-0000000000f1)?$select=x_name');
  assert.match(item.json['@odata.etag'], /^W\/"\d+"$/);
});

const setOf = async (send, table) => (await send('GET', `${table}?$select=EntitySetName,LogicalCollectionName`)).json;

// @test-kind observation: live cov7-operations 1797658618437 r7-table-entity-set-name (.a.*, .upper, .empty, .invalid): a create keeps the EntitySetName it names, lower-cased, while the logical collection name stays the plural that then routes nowhere; an empty name keeps the plural, other characters than letters, digits and underscores are refused
test('a table created with an EntitySetName is addressed by that name only', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send, 'new_Bin', 'Bin', { EntitySetName: 'new_Crates' });
  const names = await setOf(send, table);
  assert.deepEqual([names.EntitySetName, names.LogicalCollectionName], ['new_crates', 'new_bins']);
  const row = await send(
    'POST',
    'new_crates?$select=new_name',
    { new_name: 'a1' },
    { Prefer: 'return=representation' },
  );
  assert.equal(row.status, 201, row.text);
  assert.equal((await send('GET', `new_crates(${row.json.new_binid})?$select=new_name`)).json.new_name, 'a1');
  const plural = await send('GET', 'new_bins?$select=new_name');
  assert.equal(plural.status, 404, plural.text);
  assert.equal(plural.json.error.message, "Resource not found for the segment 'new_bins'.");
  const empty = await definedTable(send, 'new_Box', 'Box', { EntitySetName: '' });
  const defaulted = await setOf(send, empty);
  assert.equal(defaulted.EntitySetName, defaulted.LogicalCollectionName);
  const invalid = await send('POST', 'EntityDefinitions', {
    '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
    SchemaName: 'new_Tray',
    DisplayName: label('Tray'),
    DisplayCollectionName: label('Trays'),
    OwnershipType: 'UserOwned',
    HasNotes: false,
    HasActivities: false,
    IsActivity: false,
    EntitySetName: 'new_tray-s!',
    Attributes: [column('String', 'new_name', { MaxLength: 50, FormatName: { Value: 'Text' }, IsPrimaryName: true })],
  });
  assert.equal(invalid.status, 400, invalid.text);
  assert.equal(invalid.json.error.code, '0x80044371');
  assert.ok(
    invalid.json.error.message.endsWith(
      'Data[0] = "new_tray-s!"\r\nData[1] = "entitysetname"\r\nData[2] = "Entity"\r\nData[3] = "new_tray"\r\nData[4] = "Identifier new_tray-s! for type Entity can only consist of alpha-numeric and underscore characters."',
    ),
    invalid.text,
  );
  assert.equal((await send('GET', "EntityDefinitions(LogicalName='new_tray')?$select=LogicalName")).status, 404);
});

// @test-kind observation: live cov7-operations 1797658618437 r7-table-entity-set-name.put (.read, .new, .old, .row.new): a PUT with another EntitySetName renames the set; the old name no longer addresses the table
test('a PUT renames the entity set of a created table', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send, 'new_Bin', 'Bin', { EntitySetName: 'new_crates' });
  const row = await send('POST', 'new_crates', { new_name: 'a1' }, { Prefer: 'return=representation' });
  const { MetadataId } = (await send('GET', `${table}?$select=MetadataId`)).json;
  const put = await send(
    'PUT',
    table,
    {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
      MetadataId,
      SchemaName: 'new_Bin',
      DisplayName: label('Bin'),
      DisplayCollectionName: label('Bins'),
      OwnershipType: 'UserOwned',
      HasNotes: false,
      HasActivities: false,
      IsActivity: false,
      EntitySetName: 'new_chests',
    },
    { 'MSCRM.MergeLabels': 'true' },
  );
  assert.equal(put.status, 204, put.text);
  assert.equal((await setOf(send, table)).EntitySetName, 'new_chests');
  assert.equal((await send('GET', `new_chests(${row.json.new_binid})?$select=new_name`)).json.new_name, 'a1');
  assert.equal((await send('GET', 'new_crates?$select=new_name')).status, 404);
});

// @test-kind observation: live cov7-operations 1797658618437 r7-table-entity-set-name.b and .reuse.* (cov2-operations-defs 1797636574826 def-create-table-existing-name.entity-set agrees): a create may reuse another table's set name, and then the set name addresses the newer table for reads by id, lists, change tracking, creates and deletes, while the older table keeps the name in its definition
test('a set name two created tables share addresses the newer one', async (t) => {
  const { send } = await start(t);
  const older = await definedTable(send, 'new_Bin', 'Bin');
  const kept = await send('POST', 'new_bins', { new_name: 'c1' }, { Prefer: 'return=representation' });
  const newer = await definedTable(send, 'new_Box', 'Box', { EntitySetName: 'new_bins' });
  assert.equal((await setOf(send, newer)).EntitySetName, 'new_bins');
  assert.equal((await setOf(send, older)).EntitySetName, 'new_bins');
  const byId = await send('GET', `new_bins(${kept.json.new_binid})?$select=new_name`);
  assert.equal(byId.status, 404, byId.text);
  assert.equal(byId.json.error.message, `Entity 'new_box' With Id = ${kept.json.new_binid} Does Not Exist`);
  assert.deepEqual((await send('GET', 'new_bins?$select=new_name')).json.value, []);
  const tracked = await send('GET', 'new_bins?$select=new_name', undefined, { Prefer: 'odata.track-changes' });
  assert.equal(tracked.json.error.message, "Entity new_box isn't enabled for change tracking.");
  created(await send('POST', 'new_bins', { new_name: 'x1' }));
  const list = (await send('GET', 'new_bins?$select=new_name')).json.value;
  assert.deepEqual(
    list.map((r) => [r.new_name, Object.hasOwn(r, 'new_boxid')]),
    [['x1', true]],
  );
  assert.equal((await send('DELETE', `new_bins(${kept.json.new_binid})`)).status, 404);
  assert.equal((await send('GET', 'new_boxes?$select=new_name')).status, 404);
});

// @test-kind observation: live cov2-operations-defs 1797636574826 temp-custom-api-bound-function and .missing-row: a function bound to a table whose set name a newer table took is refused for the newer table's type
// prettier-ignore
test('a function bound to the older table of a shared set name is refused for the newer table', async (t) => { // NOSONAR: asserts through refusal()
  const { send } = await start(t, customApiState());
  await definedTable(send, 'new_Box', 'Box', { EntitySetName: 'x_items' });
  const call = await send('GET', 'x_items(20000000-0000-4000-8000-0000000000f1)/Microsoft.Dynamics.CRM.x_RowFn()');
  refusal(
    call,
    400,
    '0x80040800',
    "The 'x_RowFn' method does not support entities of type 'new_box'. MessageProcessorCache returned MessageProcessor.Empty. ",
  );
});

// @test-kind observation: live cov2-operations-defs 1797636574826 def-create-table-existing-name: a create repeating a table's schema name is refused by the entity service's uniqueness check
// prettier-ignore
test('a create repeating the schema name of a table is refused as not unique', async (t) => { // NOSONAR: asserts through refusal()
  const { send } = await start(t);
  await definedTable(send);
  const again = await send('POST', 'EntityDefinitions', {
    '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
    SchemaName: 'new_Bin',
    DisplayName: label('Bin'),
    DisplayCollectionName: label('Bins'),
    OwnershipType: 'UserOwned',
    HasNotes: false,
    HasActivities: false,
    IsActivity: false,
    Attributes: [column('String', 'new_name', { MaxLength: 50, FormatName: { Value: 'Text' }, IsPrimaryName: true })],
  });
  refusal(
    again,
    400,
    '0x80044363',
    'Failed to create entity with logical name new_bin and object type code -1. Exception: Microsoft.Crm.CrmException: The schema name new_bin for type Entity is not unique. An new_bin with same name already exists.',
  );
});

const textColumn = (schema, extra = {}) =>
  column('String', schema, { MaxLength: 100, FormatName: { Value: 'Text' }, ...extra });
const seedArgs = (attribute) => ({ EntityName: 'new_bin', AttributeName: attribute });
const autoFormat = async (send, table, name) =>
  (
    await send(
      'GET',
      `${table}/Attributes(LogicalName='${name}')/Microsoft.Dynamics.CRM.StringAttributeMetadata?$select=AutoNumberFormat`,
    )
  ).json.AutoNumberFormat;
const binRow = async (send, body, select) =>
  (await send('POST', `new_bins?$select=${select}`, body, { Prefer: 'return=representation' })).json;

// @test-kind observation: live cov8-operations 1797663719365 r8-autonumber-column (.read, .variant.*, .seed.before, .next.before, .row.*, .next.after-rows, .set-seed.seed): an AutoNumberFormat column generates its value from SEQNUM (padded, from seed 1000, per column), RANDSTRING (letters and digits in turn) and DATETIMEUTC; a row's own value is kept and does not advance the counter; the seed stays 1000 and the next value is the seed plus one before any value
test('autonumber columns generate values from their format and report their seed and next value', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send);
  for (const [name, format] of [
    ['new_serial', 'WID-{SEQNUM:5}-{RANDSTRING:6}-{DATETIMEUTC:yyyyMMddhhmmss}'],
    ['new_seq', 'S-{SEQNUM:4}'],
    ['new_fixed', 'FIXED-{DATETIMEUTC:yyyy}'],
  ])
    created(await send('POST', `${table}/Attributes`, textColumn(name, { AutoNumberFormat: format })));
  assert.equal(
    await autoFormat(send, table, 'new_serial'),
    'WID-{SEQNUM:5}-{RANDSTRING:6}-{DATETIMEUTC:yyyyMMddhhmmss}',
  );
  const seed = async () => (await send('POST', 'GetAutoNumberSeed', seedArgs('new_serial'))).json.AutoNumberSeedValue;
  const next = async () =>
    (await send('POST', 'GetNextAutoNumberValue', seedArgs('new_serial'))).json.NextAutoNumberValue;
  assert.deepEqual([await seed(), await next()], [1000, 1001]);
  const select = 'new_serial,new_seq,new_fixed';
  const first = await binRow(send, { new_name: 'a' }, select);
  const second = await binRow(send, { new_name: 'b' }, select);
  assert.match(first.new_serial, /^WID-01000-[A-Z]\d[A-Z]\d[A-Z]\d-\d{14}$/);
  assert.match(second.new_serial, /^WID-01001-/);
  assert.deepEqual([first.new_seq, second.new_seq], ['S-1000', 'S-1001']);
  assert.match(first.new_fixed, /^FIXED-\d{4}$/);
  const own = await binRow(send, { new_name: 'c', new_serial: 'given', new_seq: 'mine' }, select);
  assert.deepEqual([own.new_serial, own.new_seq], ['given', 'mine']);
  assert.deepEqual([await seed(), await next()], [1000, 1002]);
  assert.equal((await binRow(send, { new_name: 'd' }, select)).new_seq, 'S-1002');
});

// @test-kind observation: live cov8-operations 1797663719365 r8-autonumber-column (.put.plain.add, .put.plain.remove, .invalid, .primary): a PUT gives an existing text column a format and an empty one takes it away (read back as ""), a format over the RANDSTRING length is stored, and the primary name column can be an autonumber column
test('autonumber formats change by PUT, are stored unchecked and apply to the primary name column', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send, 'new_Bin', 'Bin', {});
  created(await send('POST', `${table}/Attributes`, textColumn('new_plain')));
  const { MetadataId } = (await send('GET', `${table}/Attributes(LogicalName='new_plain')?$select=MetadataId`)).json;
  const put = (format) =>
    send(
      'PUT',
      `${table}/Attributes(LogicalName='new_plain')`,
      textColumn('new_plain', { MetadataId, AutoNumberFormat: format }),
      {
        'MSCRM.MergeLabels': 'true',
      },
    );
  assert.equal((await put('PL-{SEQNUM:3}')).status, 204);
  assert.equal((await binRow(send, { new_name: 'a' }, 'new_plain')).new_plain, 'PL-1000');
  assert.equal((await put('')).status, 204);
  assert.equal(await autoFormat(send, table, 'new_plain'), '');
  assert.equal((await binRow(send, { new_name: 'b' }, 'new_plain')).new_plain, null);
  refusal(
    await send('POST', 'GetNextAutoNumberValue', seedArgs('new_plain')),
    400,
    '0x80060884',
    'Attribute new_plain of entity new_bin is not an Auto Number attribute. Please confirm the inputs for Attribute and Entity correctly map to an Auto Number attribute.',
  );
  created(await send('POST', `${table}/Attributes`, textColumn('new_bad', { AutoNumberFormat: 'X-{RANDSTRING:7}' })));
  assert.equal(await autoFormat(send, table, 'new_bad'), 'X-{RANDSTRING:7}');
  assert.equal((await send('POST', 'new_bins', { new_name: 'c' })).status, 204);
  const box = "EntityDefinitions(LogicalName='new_box')";
  created(
    await send('POST', 'EntityDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
      SchemaName: 'new_Box',
      DisplayName: label('Box'),
      DisplayCollectionName: label('Boxes'),
      OwnershipType: 'UserOwned',
      HasNotes: false,
      HasActivities: false,
      IsActivity: false,
      Attributes: [textColumn('new_name', { IsPrimaryName: true, AutoNumberFormat: 'P-{SEQNUM:4}' })],
    }),
  );
  const boxes = (await setOf(send, box)).EntitySetName;
  assert.equal(
    (await send('POST', `${boxes}?$select=new_name`, {}, { Prefer: 'return=representation' })).json.new_name,
    'P-1000',
  );
  assert.equal(
    (await send('POST', `${boxes}?$select=new_name`, { new_name: 'named' }, { Prefer: 'return=representation' })).json
      .new_name,
    'named',
  );
});

// @test-kind unproven: SetAutoNumberSeed is not recorded (the parity runner excludes it); the new seed is read back as the seed and is the value the next row gets, consistent with the recorded seed reads (cov8-operations 1797663719365 r8-autonumber-column.seed.before)
test('SetAutoNumberSeed sets the seed the next row starts from', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send);
  created(await send('POST', `${table}/Attributes`, textColumn('new_seq', { AutoNumberFormat: 'S-{SEQNUM:4}' })));
  assert.equal((await send('POST', 'SetAutoNumberSeed', { ...seedArgs('new_seq'), Value: 5000 })).status, 204);
  assert.equal((await send('POST', 'GetAutoNumberSeed', seedArgs('new_seq'))).json.AutoNumberSeedValue, 5000);
  assert.equal((await send('POST', 'GetNextAutoNumberValue', seedArgs('new_seq'))).json.NextAutoNumberValue, 5000);
  assert.equal((await binRow(send, { new_name: 'a' }, 'new_seq')).new_seq, 'S-5000');
});

const typed = (table, name, cast, select) =>
  `${table}/Attributes(LogicalName='${name}')/Microsoft.Dynamics.CRM.${cast}AttributeMetadata?$select=${select}`;

// @test-kind observation: live cov8-operations 1797663719365 r8-column-put-datetime-behavior-and-format: a PUT changes a date column's Format and behaviour in both directions and an integer column's Format, a DateOnly column refuses an instant, a TimeZoneIndependent one keeps it as sent, and a memo column keeps the Format it was created with
test('column PUTs change date behaviour and format and integer format; a memo keeps its format', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send);
  const date = (name, extra = {}) => column('DateTime', name, { Format: 'DateAndTime', ...extra });
  for (const name of ['new_when', 'new_tzi']) created(await send('POST', `${table}/Attributes`, date(name)));
  created(
    await send(
      'POST',
      `${table}/Attributes`,
      column('Integer', 'new_mins', { Format: 'None', MinValue: 0, MaxValue: 100000 }),
    ),
  );
  created(await send('POST', `${table}/Attributes`, column('Memo', 'new_note', { Format: 'Text', MaxLength: 2000 })));
  const idOf = async (name) =>
    (await send('GET', `${table}/Attributes(LogicalName='${name}')?$select=MetadataId`)).json.MetadataId;
  const put = async (name, body) =>
    assert.equal(
      (
        await send(
          'PUT',
          `${table}/Attributes(LogicalName='${name}')`,
          { ...body, MetadataId: await idOf(name) },
          { 'MSCRM.MergeLabels': 'true' },
        )
      ).status,
      204,
    );
  const behaviour = async (name) => {
    const read = (await send('GET', typed(table, name, 'DateTime', 'Format,DateTimeBehavior'))).json;
    return [read.Format, read.DateTimeBehavior.Value];
  };
  await put('new_when', date('new_when', { Format: 'DateOnly', DateTimeBehavior: { Value: 'DateOnly' } }));
  assert.deepEqual(await behaviour('new_when'), ['DateOnly', 'DateOnly']);
  const instant = await send('POST', 'new_bins', { new_name: 'a', new_when: '2026-01-02T15:00:00Z' });
  assert.equal(instant.status, 400, instant.text);
  assert.equal(instant.json.error.code, '0x80048d19');
  await put('new_when', date('new_when', { DateTimeBehavior: { Value: 'UserLocal' } }));
  assert.deepEqual(await behaviour('new_when'), ['DateAndTime', 'UserLocal']);
  await put('new_tzi', date('new_tzi', { DateTimeBehavior: { Value: 'TimeZoneIndependent' } }));
  assert.deepEqual(await behaviour('new_tzi'), ['DateAndTime', 'TimeZoneIndependent']);
  assert.equal(
    (await binRow(send, { new_name: 'b', new_tzi: '2026-01-02T15:00:00Z' }, 'new_tzi')).new_tzi,
    '2026-01-02T15:00:00Z',
  );
  await put('new_mins', column('Integer', 'new_mins', { Format: 'Duration', MinValue: 0, MaxValue: 100000 }));
  assert.equal((await send('GET', typed(table, 'new_mins', 'Integer', 'Format'))).json.Format, 'Duration');
  assert.equal((await send('GET', typed(table, 'new_note', 'Memo', 'Format'))).json.Format, 'Text');
  await put('new_note', column('Memo', 'new_note', { Format: 'Email', MaxLength: 2000 }));
  assert.equal((await send('GET', typed(table, 'new_note', 'Memo', 'Format'))).json.Format, 'Text');
});

// @test-kind observation: live cov8-operations 1797663719365 r8-column-put-managed-flags-and-default: a created Yes/No column is valid for Advanced Find; a PUT changes its default, requirement level and managed flags, and the new default reaches rows created without the column
test('a Yes/No column PUT changes its default and managed flags, and new rows take the default', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send);
  const flag = (extra = {}) =>
    column('Boolean', 'new_flag', {
      OptionSet: {
        TrueOption: { Value: 1, Label: label('True') },
        FalseOption: { Value: 0, Label: label('False') },
        OptionSetType: 'Boolean',
      },
      DefaultValue: false,
      ...extra,
    });
  created(await send('POST', `${table}/Attributes`, flag()));
  const read = async () => {
    const value = (
      await send(
        'GET',
        typed(
          table,
          'new_flag',
          'Boolean',
          'MetadataId,DefaultValue,RequiredLevel,IsValidForAdvancedFind,IsSortableEnabled,IsGlobalFilterEnabled',
        ),
      )
    ).json;
    return value;
  };
  const before = await read();
  assert.deepEqual(
    [
      before.DefaultValue,
      before.IsValidForAdvancedFind.Value,
      before.IsSortableEnabled.Value,
      before.IsGlobalFilterEnabled.Value,
    ],
    [false, true, false, false],
  );
  assert.equal((await binRow(send, { new_name: 'a' }, 'new_flag')).new_flag, false);
  const put = await send(
    'PUT',
    `${table}/Attributes(LogicalName='new_flag')`,
    flag({
      MetadataId: before.MetadataId,
      RequiredLevel: { Value: 'ApplicationRequired' },
      DefaultValue: true,
      IsValidForAdvancedFind: { Value: false, CanBeChanged: true },
      IsSortableEnabled: { Value: true, CanBeChanged: true },
      IsGlobalFilterEnabled: { Value: true, CanBeChanged: true },
    }),
    { 'MSCRM.MergeLabels': 'true' },
  );
  assert.equal(put.status, 204, put.text);
  const after = await read();
  assert.deepEqual(
    [
      after.DefaultValue,
      after.RequiredLevel.Value,
      after.IsValidForAdvancedFind.Value,
      after.IsSortableEnabled.Value,
      after.IsGlobalFilterEnabled.Value,
    ],
    [true, 'ApplicationRequired', false, true, true],
  );
  assert.equal((await binRow(send, { new_name: 'b' }, 'new_flag')).new_flag, true);
});

// @test-kind observation: live cov8-operations 1797663719365 r8-table-create-optional-flags.read: a table create keeps the optional flags it names
test('a table create keeps its duplicate detection, quick create, connections, queue and mail merge flags', async (t) => {
  const { send } = await start(t);
  const managedFlag = (Value) => ({ Value, CanBeChanged: true });
  const table = await definedTable(send, 'new_Bin', 'Bin', {
    IsDuplicateDetectionEnabled: managedFlag(true),
    IsQuickCreateEnabled: true,
    IsConnectionsEnabled: managedFlag(true),
    IsValidForQueue: managedFlag(true),
    IsMailMergeEnabled: managedFlag(false),
  });
  const read = (
    await send(
      'GET',
      `${table}?$select=IsDuplicateDetectionEnabled,IsQuickCreateEnabled,IsConnectionsEnabled,IsValidForQueue,IsMailMergeEnabled`,
    )
  ).json;
  assert.equal(read.IsQuickCreateEnabled, true);
  assert.deepEqual(read.IsValidForQueue, {
    Value: true,
    CanBeChanged: true,
    ManagedPropertyLogicalName: 'canmodifyqueuesettings',
  });
  assert.deepEqual(
    [read.IsDuplicateDetectionEnabled.Value, read.IsConnectionsEnabled.Value, read.IsMailMergeEnabled.Value],
    [true, true, false],
  );
});
