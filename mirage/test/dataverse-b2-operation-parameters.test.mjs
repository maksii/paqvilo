// @test-kind observation: operation parameters checked over loopback HTTP against native Web API answers recorded 2026-12 (runs open4, open6, open11, open27, open30; step ids per test); invented schema and custom API, not replay cases
// How the Web API reads the parameters of an operation: Decimal and string-array parameters of a custom API, the
// AccessMask enumeration of GrantAccess and ModifyAccess, the enumerations and members of a QueryExpression, and a GET of
// a bound function or an action that the model does not declare that way.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { parseCustomApiFiles } from '../lib/dataverse-customapi.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { sourceOrganizationExtensions } from '../lib/source-organization-extensions.mjs';
import { accessToken, inventedSecret, jsonRequests, oneClientSettings } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000d1';
const SECRET = 'PAQVILO_B2_OPERATION_PARAMETERS_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000d1';
const ITEM_TYPE = 'Microsoft.Dynamics.CRM.x_item';

// A custom API with a Decimal (type 2) and a string array (type 11) parameter, echoed back by its handler.
const ECHO_FILES = [
  {
    path: 'x_Echo/customapi.xml',
    text: '<customapi uniquename="x_Echo"><bindingtype>0</bindingtype><isfunction>0</isfunction></customapi>',
  },
  ...Object.entries({ Amount: 2, Strings: 11 }).map(([name, type]) => ({
    path: `x_Echo/customapirequestparameters/${name}/customapirequestparameter.xml`,
    text: `<customapirequestparameter uniquename="${name}"><type>${type}</type><isoptional>1</isoptional></customapirequestparameter>`,
  })),
  ...Object.entries({ AmountReply: 2, StringsReply: 11 }).map(([name, type]) => ({
    path: `x_Echo/customapiresponseproperties/${name}/customapiresponseproperty.xml`,
    text: `<customapiresponseproperty uniquename="${name}"><type>${type}</type></customapiresponseproperty>`,
  })),
];

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' }, ownerid: { dataverseType: 'owner' } },
  };
  state.tables.x_item = [{ x_itemid: ITEM, x_name: 'alpha' }];
  Object.assign(state.tables, parseCustomApiFiles(ECHO_FILES));
  return state;
}

async function start(t) {
  inventedSecret(t, SECRET);
  const store = await new DataStore({ state: fixtureState() }).init();
  const echoed = [];
  const extensions = await sourceOrganizationExtensions({
    customApis: new Map([
      [
        'x_echo',
        {
          handler: (ctx) => {
            echoed.push(ctx.inputs);
            return { outputs: { AmountReply: ctx.inputs.Amount ?? 0, StringsReply: ctx.inputs.Strings ?? [] } };
          },
        },
      ],
    ]),
  });
  const organization = await createOrganizationRuntime({
    store,
    extensions,
    settings: oneClientSettings({ app: APP, secret: SECRET }),
  });
  ownedFixture(t).add(() => organization.close());
  const api = await startDataverseApi({ organization });
  ownedFixture(t).add(() => api.close());
  const token = await accessToken(api, APP, SECRET);
  const send = jsonRequests({ api, token });
  const user = (await send('GET', 'WhoAmI')).json.UserId;
  return { store, send, user, echoed };
}

// The inner exception of a payload refusal, or the plain message of any other refusal.
const cause = (answer) => (answer.json?.error?.message ?? '').split('\r\n')[0].replace(/^.*InnerException : /, '');
const odata = (text) => `Microsoft.OData.ODataException: ${text}`;

// Live open4 <echo API>.Amount.{string,numberText,blank,number,decimal,true,object,array} and
// <echo API>.Strings.{null,string,number,true,object,array,arrayNull,arrayMixed,arrayBlank,arrayArray,arrayObject,arrayNumber}.
test('a Decimal parameter takes only JSON numbers and a string array drops its null items', async (t) => {
  const { send, echoed } = await start(t);
  const echo = (body) => send('POST', 'x_Echo', body);
  const conflict = odata(
    "Cannot convert a value to target type 'Edm.Decimal' because of conflict between input format string/number and parameter 'IEEE754Compatible' false/true.",
  );
  for (const [body, message] of [
    [{ Amount: 'a' }, conflict],
    [{ Amount: '1' }, conflict],
    [{ Amount: '' }, conflict],
    [
      { Amount: true },
      odata(
        "Cannot convert the literal 'True' to the expected type 'Edm.Decimal'. ---> Microsoft.OData.ODataException: Cannot convert a value of type 'Edm.Boolean' to the expected target type 'Edm.Decimal'.",
      ),
    ],
    [
      { Amount: {} },
      odata(
        "An unexpected 'StartObject' node was found for property named 'Amount' when reading from the JSON reader. A 'PrimitiveValue' node was expected.",
      ),
    ],
    [
      { Amount: [] },
      odata(
        "An unexpected 'StartArray' node was found when reading from the JSON reader. A 'PrimitiveValue' node was expected.",
      ),
    ],
    [
      { Strings: 'a' },
      odata(
        "When trying to read a null collection parameter value in JSON Light, a node of type 'PrimitiveValue' with the value 'a' was read from the JSON reader; however, a primitive 'null' value was expected.",
      ),
    ],
    [
      { Strings: true },
      odata(
        "When trying to read a null collection parameter value in JSON Light, a node of type 'PrimitiveValue' with the value 'True' was read from the JSON reader; however, a primitive 'null' value was expected.",
      ),
    ],
    [
      { Strings: {} },
      odata(
        "A node of type 'StartObject' was read from the JSON reader when trying to read the items of a collection; however, a 'StartArray' node was expected.",
      ),
    ],
    [
      { Strings: [[]] },
      odata(
        "An unexpected 'StartArray' node was found when reading from the JSON reader. A 'PrimitiveValue' node was expected.",
      ),
    ],
    [
      { Strings: [{}] },
      odata(
        "An unexpected 'StartObject' node was found for property named '' when reading from the JSON reader. A 'PrimitiveValue' node was expected.",
      ),
    ],
    [
      { Strings: [1] },
      odata(
        "Cannot convert the literal '1' to the expected type 'Edm.String'. ---> Microsoft.OData.ODataException: Cannot convert a value of type 'Edm.Int32' to the expected target type 'Edm.String'.",
      ),
    ],
  ]) {
    const answer = await echo(body);
    assert.equal(answer.status, 400, JSON.stringify(body));
    assert.equal(answer.json.error.code, '0x80048d19', JSON.stringify(body));
    assert.equal(cause(answer), message, JSON.stringify(body));
  }
  assert.equal(echoed.length, 0, 'a refused parameter never reaches the handler');
  const replies = [];
  for (const body of [
    { Amount: 1.5 },
    { Amount: -1 },
    { Strings: null },
    { Strings: [] },
    { Strings: [null] },
    { Strings: ['a', null, 'b'] },
    { Strings: ['', null] },
  ]) {
    const answer = await echo(body);
    assert.equal(answer.status, 200, JSON.stringify(body));
    replies.push([answer.json.AmountReply, answer.json.StringsReply]);
  }
  assert.deepEqual(replies, [
    [1.5, []],
    [-1, []],
    [0, []],
    [0, []],
    [0, []],
    [0, ['a', 'b']],
    [0, ['']],
  ]);
});

// Live open4 GrantAccess.mask{Null,Text,List,Spaces,Case,Number,Object,True,Word}, ModifyAccess.mask*, GrantAccess and
// ModifyAccess principalNull; open6 share.maskBlank, share.maskUnknown.
test('AccessMask is read as the flags enumeration by member name, and Principal null is refused per message', async (t) => {
  const { store, send, user } = await start(t);
  const share = (
    message,
    mask,
    principal = { '@odata.type': 'Microsoft.Dynamics.CRM.systemuser', systemuserid: user },
  ) =>
    send('POST', message, {
      Target: { '@odata.type': ITEM_TYPE, x_itemid: ITEM },
      PrincipalAccess: { AccessMask: mask, Principal: principal },
    });
  const masks = () => store.state.tables.principalobjectaccess.map((row) => row.accessrightsmask);
  // No mask grants nothing; a digit string is read as the flag value; members may stand apart from their commas.
  assert.equal((await share('GrantAccess', null)).status, 204);
  assert.deepEqual(masks(), [0]);
  assert.equal((await share('ModifyAccess', '1')).status, 204);
  assert.deepEqual(masks(), [1]);
  assert.equal((await share('ModifyAccess', 'ReadAccess , WriteAccess')).status, 204);
  assert.deepEqual(masks(), [3]);
  for (const message of ['GrantAccess', 'ModifyAccess']) {
    for (const [mask, status, code, text] of [
      ['readaccess', 500, '0x0', "Requested value 'readaccess' was not found."],
      ['Nothing', 500, '0x0', "Requested value 'Nothing' was not found."],
      ['', 500, '0x0', 'Must specify valid information for parsing in the string.'],
      [1, 400, '0x80048d19', odata("Cannot read the value '1' as a quoted JSON string value.")],
      [true, 400, '0x80048d19', odata("Cannot read the value 'True' as a quoted JSON string value.")],
      [
        {},
        400,
        '0x80048d19',
        odata(
          "An unexpected 'StartObject' node was found for property named 'AccessMask' when reading from the JSON reader. A 'PrimitiveValue' node was expected.",
        ),
      ],
    ]) {
      const answer = await share(message, mask);
      const label = `${message} ${JSON.stringify(mask)}`;
      assert.equal(answer.status, status, label);
      assert.equal(answer.json.error.code, code, label);
      assert.equal(cause(answer), text, label);
    }
  }
  assert.deepEqual(masks(), [3], 'a refused mask changes no share');
  const grant = await share('GrantAccess', 'ReadAccess', null);
  assert.equal(grant.status, 400);
  assert.deepEqual(grant.json.error, { code: '0x80040203', message: 'grantee.Principal' });
  const modify = await share('ModifyAccess', 'ReadAccess', null);
  assert.equal(modify.status, 400);
  assert.deepEqual(modify.json.error, { code: '0x80040216', message: 'An unexpected error occurred.' });
  // The mask is read before the principal is checked.
  const blank = await share('GrantAccess', '', null);
  assert.equal(blank.status, 500);
  assert.equal(cause(blank), 'Must specify valid information for parsing in the string.');
});

// Live open11 qe.operator.unknown, qe.operator.number, qe.filter.unknown, qe.join.Nothing, qe.condition.unknownProperty,
// qe.link.unknownProperty, qe.unknownProperty, qe.order.null, qe.value.null.
test('the members of a QueryExpression are read before an unknown enumeration name is refused as a 500', async (t) => {
  const { send } = await start(t);
  const condition = (extra = {}) => ({
    AttributeName: 'x_name',
    Operator: 'Equal',
    Values: [{ Type: 'System.String', Value: 'a' }],
    ...extra,
  });
  const link = (extra = {}) => ({
    LinkFromEntityName: 'x_item',
    LinkFromAttributeName: 'x_itemid',
    LinkToEntityName: 'x_item',
    LinkToAttributeName: 'x_itemid',
    JoinOperator: 'Inner',
    EntityAlias: 'other',
    Columns: { Columns: ['x_name'] },
    ...extra,
  });
  const convert = (query) =>
    send('POST', 'QueryExpressionToFetchXml', {
      Query: {
        '@odata.type': 'Microsoft.Dynamics.CRM.QueryExpression',
        EntityName: 'x_item',
        ColumnSet: { AllColumns: false, Columns: ['x_name'] },
        ...query,
      },
    });
  const unknownMember = (name, type) =>
    odata(
      `The property '${name}' does not exist on type 'Microsoft.Dynamics.CRM.${type}'. Make sure to only use property names that are defined by the type.`,
    );
  for (const [query, status, text] of [
    [
      { Criteria: { FilterOperator: 'And', Conditions: [condition({ Operator: 'Nothing' })] } },
      500,
      "Requested value 'Nothing' was not found.",
    ],
    [{ Criteria: { FilterOperator: 'Xor', Conditions: [condition()] } }, 500, "Requested value 'Xor' was not found."],
    [{ LinkEntities: [link({ JoinOperator: 'Nothing' })] }, 500, "Requested value 'Nothing' was not found."],
    [
      { Criteria: { FilterOperator: 'And', Conditions: [condition({ Operator: '' })] } },
      500,
      'Must specify valid information for parsing in the string.',
    ],
    [
      { Criteria: { FilterOperator: 'And', Conditions: [condition({ Operator: 6 })] } },
      400,
      odata("Cannot read the value '6' as a quoted JSON string value."),
    ],
    [
      { Criteria: { FilterOperator: 'And', Conditions: [condition({ Nothing: 1 })] } },
      400,
      unknownMember('Nothing', 'ConditionExpression'),
    ],
    [{ LinkEntities: [link({ Nothing: 1 })] }, 400, unknownMember('Nothing', 'LinkEntity')],
    // The record's own unknown member is refused before one of a nested condition.
    [
      { Nothing: 1, Criteria: { FilterOperator: 'And', Conditions: [condition({ Nothing: 1 })] } },
      400,
      unknownMember('Nothing', 'QueryExpression'),
    ],
    // A reader fault of a nested value is answered before the unknown filter operator.
    [
      {
        Criteria: {
          FilterOperator: 'Xor',
          Conditions: [condition({ Values: [{ Type: 'System.String', Value: null }] })],
        },
      },
      400,
      odata(
        "A null value was found for the property named 'Value', which has the expected type 'Edm.String[Nullable=False]'. The expected type 'Edm.String[Nullable=False]' does not allow null values.",
      ),
    ],
  ]) {
    const answer = await convert(query);
    const label = JSON.stringify(query);
    assert.equal(answer.status, status, label);
    assert.equal(answer.json.error.code, status === 500 ? '0x0' : '0x80048d19', label);
    assert.equal(cause(answer), text, label);
  }
  const orders = await convert({ Orders: null });
  assert.equal(orders.status, 400);
  assert.match(
    cause(orders),
    /^Microsoft\.OData\.ODataException: A null value was found for the property named 'Orders'/,
  );
});

// Live open27 bound.*, rowBound.*, userBound.*; open30 call.001.
test('a GET of a bound function the model does not declare, or of an action with key predicates, is refused by the URL parser', async (t) => {
  const { send } = await start(t);
  for (const [path, status, message] of [
    ['x_items/Microsoft.Dynamics.CRM.Nothing()', 400, 'Bad Request - Error in query syntax.'],
    ['x_items/Microsoft.Dynamics.CRM.Nothing', 400, 'Bad Request - Error in query syntax.'],
    [
      `x_items(${ITEM})/Microsoft.Dynamics.CRM.Nothing()`,
      404,
      "Resource not found for the segment 'Microsoft.Dynamics.CRM.Nothing()'",
    ],
    [
      `x_items(${ITEM})/Microsoft.Dynamics.CRM.Nothing`,
      404,
      "Resource not found for the segment 'Microsoft.Dynamics.CRM.Nothing'",
    ],
    [
      `x_items(${ITEM})/Microsoft.Dynamics.CRM.RetrieveUnpublished()`,
      404,
      "Resource not found for the segment 'Microsoft.Dynamics.CRM.RetrieveUnpublished()'",
    ],
    [
      'GrantAccess(x=1)',
      400,
      "The request URI is not valid. The segment 'GrantAccess' cannot include key predicates, however it may end with empty parenthesis.",
    ],
  ]) {
    const answer = await send('GET', path);
    assert.equal(answer.status, status, path);
    assert.deepEqual(answer.json.error, { code: '0x80060888', message }, path);
  }
});
