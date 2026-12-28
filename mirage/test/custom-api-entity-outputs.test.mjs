// @test-kind unproven: the answers of the Web API to these outputs are recorded (2026-12-24, custom-api-entity-outputs-clr.test.mjs); how server logic, a flow action and the handler of a pack pass them on is not
import test from 'node:test';
import assert from 'node:assert/strict';
import { install as installCustomApis } from '../lib/dataverse-customapi.mjs';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { organizationCustomApi } from '../lib/exported-operations.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const id = (digits) => `92000000-0000-4000-8000-${String(digits).padStart(12, '0')}`;
const [ROW, OWNER] = [id(1), id(2)];
const [ENTITY, COLLECTION, STRING] = [3, 4, 10];
const OUTPUTS = {
  x_One: [['Item', ENTITY, 'x_row']],
  x_List: [['List', COLLECTION]],
  x_Mixed: [
    ['Text', STRING],
    ['Item', ENTITY, 'x_row'],
  ],
};
const entity = (logicalName, attributes) => ({ $type: 'Entity', logicalName, id: ROW, attributes });
const ITEMS = {
  // The value of an SDK plug-in, and the row of a handler of a pack.
  sdk: entity('x_row', {
    x_name: 'Contoso',
    x_amount: { $type: 'Decimal', value: '2.50' },
    x_parentid: { $type: 'EntityReference', logicalName: 'x_row', id: OWNER, name: 'Fabrikam' },
  }),
  pack: {
    '@odata.type': 'Microsoft.Dynamics.CRM.x_row',
    x_name: 'Contoso',
    x_amount: 2.5,
    x_parentid: { id: OWNER, logical_name: 'x_row' },
  },
  free: { $type: 'Entity', attributes: { note: 'x', amount: { $type: 'Decimal', value: '1.50' } } },
};
const EXPECTED = { x_name: 'Contoso', x_amount: 2.5, _x_parentid_value: OWNER };
const FREE = {
  '@odata.type': '#Microsoft.Dynamics.CRM.expando',
  note: 'x',
  'amount@odata.type': '#Decimal',
  amount: 1.5,
};

async function start(t) {
  const state = emptyState();
  state.mappings.x_row = {
    ...{ logicalName: 'x_row', entitySet: 'x_rows', idColumn: 'x_rowid', nameColumn: 'x_name' },
    fields: {
      ...{ x_name: { dataverseType: 'nvarchar' }, x_amount: { dataverseType: 'decimal' } },
      x_parentid: { dataverseType: 'lookup', targets: ['x_row'] },
    },
  };
  state.tables.x_row = [{ x_rowid: ROW, x_name: 'Stored' }];
  const names = Object.keys(OUTPUTS);
  state.tables.customapi = names.map((name, index) => ({
    ...{ customapiid: id(100 + index), uniquename: name, name, bindingtype: 0, isfunction: false, isprivate: false },
  }));
  state.tables.customapirequestparameter = names.map((_name, index) => ({
    ...{ customapirequestparameterid: id(200 + index), customapiid: id(100 + index), uniquename: 'Mode' },
    ...{ type: STRING, isoptional: true },
  }));
  state.tables.customapiresponseproperty = names.flatMap((name, index) =>
    OUTPUTS[name].map(([uniquename, type, table = null], place) => ({
      ...{ customapiresponsepropertyid: id(300 + index * 10 + place), customapiid: id(100 + index) },
      ...{ uniquename, type, logicalentityname: table },
    })),
  );
  const handler = async ({ inputs: { Mode }, api }) => {
    await api.store.transact(() => {
      api.store.state.tables.x_row[0].x_name = `Run ${Mode}`;
    });
    const Item = ITEMS[Mode];
    return {
      outputs: { Item, List: Mode === 'pack' ? [Item] : { $type: 'EntityCollection', entities: [Item] }, Text: 'x' },
    };
  };
  const host = await signedInDataverse(t, {
    ...{ app: id(3), secret: 'PAQVILO_ENTITY_OUTPUTS_TEST_SECRET', state },
    extensions: [
      ...EXTENSIONS,
      {
        name: 'customapi',
        install: (api) =>
          installCustomApis(api, { handlers: new Map(names.map((name) => [name.toLowerCase(), { handler }])) }),
      },
    ],
  });
  const send = jsonRequests(host);
  const { systemuserid } = host.store.tableRows('systemuser').find((row) => row.applicationid);
  return { ...host, systemuserid, act: (name, Mode) => send('POST', name, { Mode }) };
}
const withoutContext = ({ '@odata.context': _context, ...body }) => body;

test('a handler of a pack answers the row that a plug-in answers', async (t) => {
  const { act } = await start(t);
  for (const mode of ['sdk', 'pack']) {
    assert.deepEqual(withoutContext((await act('x_One', mode)).json), EXPECTED, mode);
    const { value } = (await act('x_List', mode)).json;
    assert.deepEqual(value, [{ '@odata.type': '#Microsoft.Dynamics.CRM.x_row', ...EXPECTED }], mode);
  }
});

test('server logic and a flow action read the answer of the Web API', async (t) => {
  const { api, store, systemuserid } = await start(t);
  const { organizationApi } = store.recordPipeline;
  const invoke = organizationCustomApi(
    { store, api: organizationApi, registry: organizationApi.registry },
    { principal: systemuserid, origin: api.origin },
  );
  const perform = (name, Mode) =>
    store.recordPipeline.executeMessageInternal({
      principal: {
        ...{ userId: systemuserid, evidence: 'Invented flow' },
        grants: [{ message: name, operations: ['execute'] }],
      },
      ...{ name, parameters: { Mode } },
    });
  for (const [mode, body] of [
    ['sdk', EXPECTED],
    ['free', FREE],
  ]) {
    const posted = await invoke({ method: 'POST', url: 'x_One', payload: { Mode: mode } });
    assert.deepEqual([posted.status, withoutContext(posted.body)], [200, body], mode);
    assert.deepEqual(await perform('x_One', mode), { statusCode: 200, body }, mode);
  }
  const refused = await invoke({ method: 'POST', url: 'x_Mixed', payload: { Mode: 'free' } });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error.message, /is not compatible with the element type/);
  await assert.rejects(perform('x_Mixed', 'free'), /is not compatible with the element type/);
});

test('an answer that the Web API cannot write keeps what the operation did, and the SDK reads the outputs', async (t) => {
  const { act, store, systemuserid } = await start(t);
  const answer = await act('x_Mixed', 'free');
  assert.deepEqual([answer.status, answer.json.error.code], [400, '0x80060888']);
  assert.equal(store.state.tables.x_row[0].x_name, 'Run free');
  const { outputs } = await store.recordPipeline.executeSdkMessageAsyncInternal({
    principal: {
      ...{ userId: systemuserid, evidence: 'Invented caller' },
      grants: [{ message: 'x_Mixed', operations: ['execute'] }],
    },
    ...{ name: 'x_Mixed', parameters: { Mode: 'free' } },
  });
  assert.deepEqual(outputs.values.Item, ITEMS.free);
});
