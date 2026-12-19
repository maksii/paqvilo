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
test('RetrieveMetadataChanges refuses a string array written as one string, in the entity and the attribute query', async (t) => {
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
test('the valid-entities functions refuse a table name the metadata cache does not know', async (t) => {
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
async function definedTable(send) {
  created(
    await send('POST', 'EntityDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
      SchemaName: 'new_Bin',
      DisplayName: label('Bin'),
      DisplayCollectionName: label('Bins'),
      OwnershipType: 'UserOwned',
      HasNotes: false,
      HasActivities: false,
      IsActivity: false,
      Attributes: [column('String', 'new_name', { MaxLength: 50, FormatName: { Value: 'Text' }, IsPrimaryName: true })],
    }),
  );
  return "EntityDefinitions(LogicalName='new_bin')";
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
