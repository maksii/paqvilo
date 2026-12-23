// @test-kind observation: recorded 2026-12-22 (two agreeing runs): the Web API answers of a custom API whose output is an EntityReference, alone with and without a declared table, as a null reference and beside a string; invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { install as installCustomApis } from '../lib/dataverse-customapi.mjs';
import { organizationCustomApi } from '../lib/exported-operations.mjs';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';
import { clientCredentialsSoap } from './support/web-api.mjs';
import { execute, pair, str } from './support/soap-requests.mjs';

const APP = '91000000-0000-4000-8000-0000000000a1';
const SECRET = 'PAQVILO_REFERENCE_OUTPUTS_TEST_SECRET';
const id = (n) => `91000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROW = id(1);
// No table holds a row with this id.
const MISSING = id(99);
const STRING = 10;
const INTEGER = 7;
const REFERENCE = 5;
const ENTITY = 3;

// Each API with its outputs in the order they are declared: [name, type, declared table].
const APIS = [
  { name: 'x_RefOne', outputs: [['Row', REFERENCE, 'x_row']] },
  { name: 'x_RefFunction', isfunction: true, outputs: [['Row', REFERENCE, 'x_row']] },
  { name: 'x_RefAny', outputs: [['Row', REFERENCE]] },
  {
    name: 'x_RefTwo',
    outputs: [
      ['Row', REFERENCE, 'x_row'],
      ['Text', STRING],
    ],
  },
  {
    name: 'x_RefMany',
    outputs: [
      ['Row', REFERENCE, 'x_row'],
      ['Any', REFERENCE],
      ['Count', INTEGER],
    ],
  },
  {
    name: 'x_RefItem',
    outputs: [
      ['Row', REFERENCE, 'x_row'],
      ['Item', ENTITY, 'x_row'],
      ['Text', STRING],
    ],
  },
  { name: 'x_ItemOne', outputs: [['Item', ENTITY, 'x_row']] },
];
// The forms in which a handler states a reference: the SDK value, a stored lookup and the Web API's own.
const FORMS = {
  sdk: (row) => ({ $type: 'EntityReference', logicalName: 'x_row', id: row, name: 'Contoso' }),
  lookup: (row) => ({ id: row, logical_name: 'x_row', name: 'Contoso' }),
  webApi: (row) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.x_row', x_rowid: row }),
};
const handlerOf =
  ({ outputs }) =>
  ({ inputs }) => {
    const [form, row] = String(inputs.Mode ?? `lookup ${ROW}`).split(' ');
    if (form === 'unset') return { outputs: {} };
    const reference = form === 'null' ? null : FORMS[form](row);
    const item = form === 'null' ? null : { '@odata.type': '#Microsoft.Dynamics.CRM.x_row', x_name: 'Fabrikam' };
    const values = { [REFERENCE]: reference, [ENTITY]: item, [STRING]: 'hello', [INTEGER]: 7 };
    return { outputs: Object.fromEntries(outputs.map(([name, type]) => [name, values[type]])) };
  };

function fixtureState() {
  const state = emptyState();
  state.mappings.x_row = {
    logicalName: 'x_row',
    entitySet: 'x_rows',
    idColumn: 'x_rowid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' } },
  };
  state.tables.x_row = [{ x_rowid: ROW, x_name: 'Contoso' }];
  state.tables.customapi = APIS.map(({ name, isfunction = false }, index) => ({
    customapiid: id(100 + index),
    uniquename: name,
    name,
    bindingtype: 0,
    isfunction,
    isprivate: false,
  }));
  state.tables.customapirequestparameter = APIS.map((_api, index) => ({
    customapirequestparameterid: id(200 + index),
    customapiid: id(100 + index),
    uniquename: 'Mode',
    type: STRING,
    isoptional: true,
  }));
  state.tables.customapiresponseproperty = APIS.flatMap(({ outputs }, index) =>
    outputs.map(([uniquename, type, table = null], place) => ({
      customapiresponsepropertyid: id(300 + index * 10 + place),
      customapiid: id(100 + index),
      uniquename,
      type,
      logicalentityname: table,
    })),
  );
  return state;
}

async function start(t) {
  const { api, store, token } = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state: fixtureState(),
    extensions: [
      ...EXTENSIONS,
      {
        name: 'customapi',
        install: (host) =>
          installCustomApis(host, {
            handlers: new Map(APIS.map((entry) => [entry.name.toLowerCase(), { handler: handlerOf(entry) }])),
          }),
      },
    ],
  });
  const send = jsonRequests({ api, token });
  const act = (name, Mode, headers) => send('POST', name, Mode ? { Mode } : {}, headers);
  return { api, store, token, send, act, metadata: `${api.origin}/api/data/v9.2/$metadata` };
}

test('a lone reference answers the row itself with only its key, in every form a handler states it', async (t) => {
  const { send, act, metadata } = await start(t);
  const expected = (row) => `{"@odata.context":"${metadata}#x_rows/$entity","x_rowid":"${row}"}`;
  for (const form of Object.keys(FORMS))
    for (const row of [ROW, MISSING]) {
      const answer = await act('x_RefOne', `${form} ${row}`);
      assert.deepEqual([answer.status, answer.text], [200, expected(row)], `${form} ${row}`);
    }
  const read = await send('GET', `x_RefFunction(Mode='sdk ${ROW}')`);
  assert.deepEqual([read.status, read.text], [200, expected(ROW)], 'a function answers as an action');
});

test('a lone reference without a value answers 204 without a body', async (t) => {
  const { send, act } = await start(t);
  for (const name of ['x_RefOne', 'x_RefAny']) {
    const answer = await act(name, 'null');
    assert.deepEqual([answer.status, answer.text], [204, ''], name);
  }
  const read = await send('GET', "x_RefFunction(Mode='null')");
  assert.deepEqual([read.status, read.text], [204, '']);
});

test('a lone reference that declares no table names the type of its row', async (t) => {
  const { act, metadata } = await start(t);
  const answer = await act('x_RefAny');
  assert.equal(
    answer.text,
    `{"@odata.context":"${metadata}#x_rows/$entity","@odata.type":"#Microsoft.Dynamics.CRM.x_row","x_rowid":"${ROW}"}`,
  );
});

test('beside a string the reference is a row under its name, after the string', async (t) => {
  const { act, metadata } = await start(t);
  const context = `"@odata.context":"${metadata}#Microsoft.Dynamics.CRM.x_RefTwoResponse"`;
  assert.equal((await act('x_RefTwo')).text, `{${context},"Text":"hello","Row":{"x_rowid":"${ROW}"}}`);
  assert.equal((await act('x_RefTwo', 'null')).text, `{${context},"Text":"hello","Row":null}`);
});

// @test-kind unproven: the failure is recorded for a custom process action with a string and a reference (2026-12-22), not for a custom API; an answer without a nested row was not recorded with full metadata
test('full metadata fails only where a row is below another output', async (t) => {
  const { act } = await start(t);
  const full = { accept: 'application/json;odata.metadata=full' };
  const failed = await act('x_RefTwo', undefined, full);
  assert.deepEqual([failed.status, failed.json.error.code], [500, '0x0']);
  assert.match(failed.json.error.message, /^Unable to cast object of type '.*EdmUnknownEntitySet' to type/);
  assert.equal((await act('x_RefTwo', 'null', full)).status, 200);
  assert.equal((await act('x_RefOne', undefined, full)).status, 200);
});

test('a batch part answers a reference as a single request does', async (t) => {
  const { api, token, metadata } = await start(t);
  const post = (Mode) =>
    `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nPOST /api/data/v9.2/x_RefOne HTTP/1.1\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ Mode })}\r\n`;
  const answer = await fetch(`${api.origin}/api/data/v9.2/$batch`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'multipart/mixed;boundary=b' },
    body: `${post(`sdk ${ROW}`)}${post('null')}--b--\r\n`,
  });
  const text = await answer.text();
  assert.equal(answer.status, 200, text);
  assert.ok(text.includes(`{"@odata.context":"${metadata}#x_rows/$entity","x_rowid":"${ROW}"}`), text);
  assert.deepEqual(text.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 200', 'HTTP/1.1 204']);
});

// @test-kind unproven: several references, and a type name on a nested one without a declared table, follow the recorded single answers; no recording shows them together
test('several references are rows under their names, after the other outputs', async (t) => {
  const { act } = await start(t);
  const { '@odata.context': _context, ...outputs } = (await act('x_RefMany')).json;
  assert.equal(
    JSON.stringify(outputs),
    JSON.stringify({
      Count: 7,
      Row: { x_rowid: ROW },
      Any: { '@odata.type': '#Microsoft.Dynamics.CRM.x_row', x_rowid: ROW },
    }),
  );
});

// @test-kind unproven: the return type follows from the recorded context of the answer; the $metadata of such an API is not recorded
test('$metadata declares the row type as the return type of a lone reference', async (t) => {
  const { send } = await start(t);
  const document = (await send('GET', '$metadata')).text;
  const returned = (name) => new RegExp(`<\\w+ Name="${name}">.*?<ReturnType Type="([^"]+)"`, 's').exec(document)?.[1];
  assert.equal(returned('x_RefOne'), 'mscrm.x_row');
  assert.equal(returned('x_RefFunction'), 'mscrm.x_row');
  assert.equal(returned('x_RefAny'), 'mscrm.crmbaseentity');
  assert.equal(returned('x_RefTwo'), 'mscrm.x_RefTwoResponse');
  assert.doesNotMatch(document, /x_Ref(?:One|Function|Any)Response/);
});

// @test-kind contract: the Organization service and the SDK answer EntityReference values by output name (https://learn.microsoft.com/power-apps/developer/data-platform/custom-api)
test('SOAP and an SDK call keep the EntityReference under its output name', async (t) => {
  const { api, store } = await start(t);
  const soap = await clientCredentialsSoap(api, APP, process.env[SECRET]);
  const answer = await soap(
    'Execute',
    execute('OrganizationRequest', 'x_RefOne', [pair('Mode', str(`lookup ${ROW}`))]),
  );
  const text = await answer.text();
  assert.equal(answer.status, 200, text);
  assert.match(text, /<b:key>Row<\/b:key><b:value i:type="a:EntityReference"/);
  assert.match(text, new RegExp(`<a:Id>${ROW}</a:Id>`));
  assert.match(text, /<a:LogicalName>x_row<\/a:LogicalName>/);
  const user = store.tableRows('systemuser').find((row) => row.applicationid);
  const service = localOrganizationService(store, {
    userId: user.systemuserid,
    evidence: 'Invented caller',
    grants: [{ message: 'x_RefOne', operations: ['execute'] }],
  });
  const { outputs } = await store.transact(() =>
    service.executeMessageSync('x_RefOne', null, { $type: 'ParameterCollection', values: {} }),
  );
  const { $type, logicalName, id: found } = outputs.values.Row;
  assert.deepEqual({ $type, logicalName, found }, { $type: 'EntityReference', logicalName: 'x_row', found: ROW });
});

// @test-kind unproven: server logic and flows hand on the answer of the Web API; neither was recorded with a reference
test('server logic and a flow action read the answer of the Web API', async (t) => {
  const { api, store } = await start(t);
  const { systemuserid } = store.tableRows('systemuser').find((row) => row.applicationid);
  const organizationApi = store.recordPipeline.organizationApi;
  const invoke = organizationCustomApi(
    { store, api: organizationApi, registry: organizationApi.registry },
    { principal: systemuserid, origin: api.origin },
  );
  const posted = await invoke({ method: 'POST', url: 'x_RefOne', payload: {} });
  assert.deepEqual([posted.status, posted.body.x_rowid, Object.keys(posted.body).length], [200, ROW, 2]);
  const none = await invoke({ method: 'POST', url: 'x_RefOne', payload: { Mode: 'null' } });
  assert.deepEqual([none.status, none.body], [204, '']);
  const perform = (name, parameters) =>
    store.recordPipeline.executeMessageInternal({
      principal: {
        userId: systemuserid,
        evidence: 'Invented flow',
        grants: [{ message: name, operations: ['execute'] }],
      },
      name,
      parameters,
    });
  assert.deepEqual(await perform('x_RefOne', {}), { statusCode: 200, body: { x_rowid: ROW } });
  assert.deepEqual(await perform('x_RefOne', { Mode: 'null' }), { statusCode: 204, body: {} });
  assert.deepEqual((await perform('x_RefTwo', {})).body, { Text: 'hello', Row: { x_rowid: ROW } });
});

// The stored result of a queued call: the monitor's text without its layout, and the columns of its row.
async function stored({ token, send, act }, name, Mode) {
  const queued = await act(name, Mode, { prefer: 'respond-async' });
  assert.equal(queued.status, 202, queued.text);
  const location = queued.headers.get('location');
  const read = async () => (await fetch(location, { headers: { authorization: `Bearer ${token}` } })).json();
  let monitor = await read();
  while (monitor.backgroundOperationStateCode !== 3) {
    await new Promise((resolve) => setImmediate(resolve));
    monitor = await read();
  }
  const row = await send(
    'GET',
    `backgroundoperations(${location.split('/').pop()})?$select=inputparameters,outputparameters`,
  );
  return { monitor: JSON.stringify(monitor), output: row.json.outputparameters, input: row.json.inputparameters };
}
const DONE = '"backgroundOperationStateCode":3,"backgroundOperationStatusCode":30}';
const TYPED = `{"@odata.type":"#Microsoft.Dynamics.CRM.x_row","x_rowid":"${ROW}"}`;

// @test-kind observation: recorded 2026-12-23 (two agreeing runs): the status monitor and the outputparameters column of a background operation whose custom API answers an EntityReference, with and without a declared table and with a name on the reference
test('a background operation stores a reference as its type and key under the output name', async (t) => {
  const host = await start(t);
  for (const name of ['x_RefOne', 'x_RefAny'])
    for (const form of Object.keys(FORMS)) {
      const result = await stored(host, name, `${form} ${ROW}`);
      assert.equal(result.monitor, `{"Row":${TYPED},${DONE}`, `${name} ${form}`);
      assert.equal(result.output, `[{"Key":"Row","Value":${TYPED}}]`, `${name} ${form}`);
      assert.equal(result.input, `[{"Key":"Mode","Value":"${form} ${ROW}"}]`);
    }
  for (const form of ['null', 'unset'])
    assert.equal((await stored(host, 'x_RefOne', form)).monitor, `{"Row":null,${DONE}`, form);
});

// @test-kind observation: recorded 2026-12-23 (two agreeing runs): the monitor of a background operation with a reference, an entity and a text output, set and not set
test('a background operation keeps several outputs in their order, an entity with its type', async (t) => {
  const host = await start(t);
  const item = '{"@odata.type":"#Microsoft.Dynamics.CRM.x_row","x_name":"Fabrikam"}';
  assert.equal((await stored(host, 'x_RefItem')).monitor, `{"Row":${TYPED},"Item":${item},"Text":"hello",${DONE}`);
  assert.equal((await stored(host, 'x_RefItem', 'unset')).monitor, `{"Row":null,"Item":null,"Text":null,${DONE}`);
});

// @test-kind unproven: a lone entity output follows the recorded lone reference and the entity beside other outputs; it was not recorded alone
test('a background operation keeps a lone entity under its output name', async (t) => {
  const host = await start(t);
  const item = '{"@odata.type":"#Microsoft.Dynamics.CRM.x_row","x_name":"Fabrikam"}';
  const result = await stored(host, 'x_ItemOne');
  assert.equal(result.monitor, `{"Item":${item},${DONE}`);
  assert.equal(result.output, `[{"Key":"Item","Value":${item}}]`);
});
