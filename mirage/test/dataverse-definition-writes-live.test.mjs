// @test-kind observation: definition writes and custom API answers checked against the private live run of 2026-12-18 (dec17-lead cov2-operations-defs 1797636574826; step ids cited per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { install as installCustomApis } from '../lib/dataverse-customapi.mjs';
import { jsonOf, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000e1';
const SECRET = 'PAQVILO_DEFINITION_WRITES_LIVE_TEST_SECRET';
const ENTITY_API = '53000000-0000-4000-8000-0000000000e1';
const REF_API = '53000000-0000-4000-8000-0000000000e2';

const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const tableBody = (schema, extra = {}) => ({
  '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
  SchemaName: schema,
  DisplayName: label(schema),
  DisplayCollectionName: label(`${schema}s`),
  OwnershipType: 'UserOwned',
  HasNotes: false,
  HasActivities: false,
  IsActivity: false,
  Attributes: [
    {
      '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
      SchemaName: 'new_name',
      DisplayName: label('new_name'),
      RequiredLevel: { Value: 'None' },
      MaxLength: 50,
      FormatName: { Value: 'Text' },
      IsPrimaryName: true,
    },
  ],
  ...extra,
});
const customApi = (id, uniquename) => ({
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
});

function fixtureState() {
  const state = emptyState();
  state.tables.customapi = [customApi(ENTITY_API, 'x_LoneRow'), customApi(REF_API, 'x_TakesRef')];
  state.tables.customapirequestparameter = [
    {
      customapirequestparameterid: '54000000-0000-4000-8000-0000000000e1',
      customapiid: REF_API,
      uniquename: 'Ref',
      name: 'Ref',
      type: 5,
      isoptional: true,
    },
  ];
  state.tables.customapiresponseproperty = [
    {
      customapiresponsepropertyid: '55000000-0000-4000-8000-0000000000e1',
      customapiid: ENTITY_API,
      uniquename: 'Row',
      name: 'Row',
      type: 3,
    },
  ];
  return state;
}

async function start(t) {
  const { api, token } = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state: fixtureState(),
    extensions: [...EXTENSIONS, { name: 'customapi', install: (host) => installCustomApis(host) }],
  });
  const send = async (method, path, body) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      method,
      headers: {
        'accept-encoding': 'identity',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const json = jsonOf(text);
    return { status: response.status, text, json, error: json?.error };
  };
  return { send };
}

const refusal = (answer, status, code, message) => {
  assert.equal(answer.status, status, answer.text);
  if (message instanceof RegExp) {
    assert.equal(answer.error?.code, code);
    assert.match(answer.error?.message, message);
  } else assert.deepEqual([answer.error?.code, answer.error?.message], [code, message]);
};
const created = (answer) => assert.equal(answer.status, 204, answer.text);

// Live def-put-table-ownership-change and its .schema-name step: both answer 204 and the table keeps its name.
test('a table PUT with another ownership or schema name is accepted and the table keeps its name', async (t) => {
  const { send } = await start(t);
  created(await send('POST', 'EntityDefinitions', tableBody('new_Box')));
  const path = "EntityDefinitions(LogicalName='new_box')";
  created(await send('PUT', path, tableBody('new_Box', { OwnershipType: 'OrganizationOwned' })));
  created(await send('PUT', path, tableBody('new_Boxrenamed')));
  const read = await send('GET', `${path}?$select=LogicalName,SchemaName,OwnershipType`);
  assert.equal(read.status, 200, read.text);
  assert.deepEqual([read.json.LogicalName, read.json.OwnershipType], ['new_box', 'UserOwned']);
});

// Live def-create-calculated-invalid-formula, def-create-column-max-length-over-limit,
// def-create-key-on-unsupported-column.duplicate-name and the cleanup.column.* / cleanup.key.* deletes.
/* NOSONAR: asserts through refusal() and created() */ test('column and key writes: a non-XAML formula, a text length past 4000, a key name taken, and deletes of missing names', async (t) => {
  const { send } = await start(t);
  created(await send('POST', 'EntityDefinitions', tableBody('new_Crate')));
  const table = "EntityDefinitions(LogicalName='new_crate')";
  refusal(
    await send('POST', `${table}/Attributes`, {
      '@odata.type': 'Microsoft.Dynamics.CRM.IntegerAttributeMetadata',
      SchemaName: 'new_calc',
      DisplayName: label('new_calc'),
      SourceType: 1,
      FormulaDefinition: '<xaml>not a formula</xaml>',
    }),
    400,
    '0x80045020',
    /^The workflow definition is not supported by the Workflow Runtime Engine\. Correlation id: [0-9a-f-]{36}\.$/,
  );
  refusal(
    await send('POST', `${table}/Attributes`, {
      '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
      SchemaName: 'new_long',
      DisplayName: label('new_long'),
      MaxLength: 4001,
      FormatName: { Value: 'Text' },
    }),
    400,
    '0x80090479',
    'The provided maximum length 4001 of column new_long is out of range. Custom maximum length values must be between 1 and 4000.',
  );
  const key = {
    '@odata.type': 'Microsoft.Dynamics.CRM.EntityKeyMetadata',
    SchemaName: 'new_namekey',
    KeyAttributes: ['new_name'],
  };
  created(await send('POST', `${table}/Keys`, key));
  refusal(
    await send('POST', `${table}/Keys`, key),
    400,
    '0x80060893',
    'An entity key with the name new_namekey already exists on entity new_crate.',
  );
  refusal(
    await send('DELETE', `${table}/Attributes(LogicalName='new_gone')`),
    404,
    '0x80060888',
    "Attribute with key 'LogicalName='new_gone'' could not be found.",
  );
  refusal(
    await send('DELETE', `${table}/Keys(LogicalName='new_gonekey')`),
    404,
    '0x80060888',
    "EntityKey with key 'LogicalName='new_gonekey'' could not be found.",
  );
});

// Live cleanup.relationship.ac, def-put-global-choice-options and cleanup.choice.
/* NOSONAR: asserts through refusal() */ test('a relationship or global choice named by its key that is not there is not found by that name', async (t) => {
  const { send } = await start(t);
  refusal(
    await send('DELETE', "RelationshipDefinitions(SchemaName='new_gone_link')"),
    404,
    '0x80040217',
    'Could not find an Entity Relationship with specified schema name: new_gone_link',
  );
  for (const method of ['PUT', 'DELETE'])
    refusal(
      await send(method, "GlobalOptionSetDefinitions(Name='new_gonechoice')", method === 'PUT' ? {} : undefined),
      404,
      '0x80040217',
      'Could not find an option set with specified name: new_gonechoice',
    );
});

// Live setup.api.pqwp_tmpapicolf0d2ff.out.Rows, temp-custom-api-lone-entity-response and
// temp-custom-api-wrong-reference-shapes ("Ref":"not-an-object").
test('custom APIs: an entity name on a collection output, a lone entity output left empty, and a string entity input', async (t) => {
  const { send } = await start(t);
  refusal(
    await send('POST', 'customapiresponseproperties', {
      uniquename: 'Rows',
      name: 'Rows',
      displayname: 'Rows',
      type: 4,
      logicalentityname: 'new_crate',
      'CustomAPIId@odata.bind': `/customapis(${ENTITY_API})`,
    }),
    400,
    '0x80040265',
    'EntityLogicalName is valid only for Entity or EntityReference types',
  );
  const lone = await send('POST', 'x_LoneRow', {});
  assert.equal(lone.status, 204, lone.text);
  assert.equal(lone.text, '');
  refusal(
    await send('POST', 'x_TakesRef', { Ref: 'not-an-object' }),
    400,
    '0x80060888',
    "URL was not parsed due to an ODataUnrecognizedPathException. Resource not found for the segment 'not-an-object' provided in the URL.",
  );
});

// Live def-create-double-column.read, def-create-local-picklist-column.read and
// def-create-boolean-datetime-money-memo-columns(.money).read.
test('columns the Web API creates: Double ImeMode, Money PrecisionSource and the local choice name, version and labels', async (t) => {
  const { send } = await start(t);
  created(await send('POST', 'EntityDefinitions', tableBody('new_Shelf')));
  const table = "EntityDefinitions(LogicalName='new_shelf')";
  const add = async (type, schema, extra) =>
    created(
      await send('POST', `${table}/Attributes`, {
        '@odata.type': `Microsoft.Dynamics.CRM.${type}AttributeMetadata`,
        SchemaName: schema,
        DisplayName: label(schema),
        RequiredLevel: { Value: 'None' },
        ...extra,
      }),
    );
  await add('Double', 'new_dbl', { MinValue: -1000, MaxValue: 1000, Precision: 2 });
  await add('Money', 'new_price', { Precision: 2, PrecisionSource: 2 });
  await add('Picklist', 'new_pick', {
    OptionSet: { IsGlobal: false, OptionSetType: 'Picklist', Options: [{ Value: 100000000, Label: label('A') }] },
  });
  await add('Boolean', 'new_flag', {
    DefaultValue: false,
    OptionSet: { TrueOption: { Value: 1, Label: label('Yes') }, FalseOption: { Value: 0, Label: label('No') } },
  });
  const read = async (path) => {
    const answer = await send('GET', `${table}/Attributes(LogicalName='${path}`);
    assert.equal(answer.status, 200, answer.text);
    return answer.json;
  };
  assert.equal(
    (await read("new_dbl')/Microsoft.Dynamics.CRM.DoubleAttributeMetadata?$select=ImeMode")).ImeMode,
    'Disabled',
  );
  assert.equal(
    (await read("new_price')/Microsoft.Dynamics.CRM.MoneyAttributeMetadata?$select=PrecisionSource")).PrecisionSource,
    2,
  );
  const pick = (
    await read("new_pick')/Microsoft.Dynamics.CRM.PicklistAttributeMetadata?$select=LogicalName&$expand=OptionSet")
  ).OptionSet;
  assert.deepEqual(
    [pick.Name, pick.IntroducedVersion, pick.DisplayName.UserLocalizedLabel.Label],
    ['new_new_shelf_new_pick', '1.0', 'new_pick'],
  );
  assert.deepEqual([pick.Options[0].ParentValues, pick.Options[0].IsHidden], [[], false]);
  const flag = (
    await read("new_flag')/Microsoft.Dynamics.CRM.BooleanAttributeMetadata?$select=LogicalName&$expand=OptionSet")
  ).OptionSet;
  assert.deepEqual([flag.Name, flag.IntroducedVersion], ['new_new_shelf_new_flag', '1.0']);
});
