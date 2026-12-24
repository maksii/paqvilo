// The options of a Dataverse "List rows" action that name something the table does not have.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const id = (n) => `55555555-5555-4555-8555-${String(n).padStart(12, '0')}`;
const principal = {
  userId: id(9),
  evidence: 'Invented flow owner',
  grants: ['x_order', 'x_line'].map((entity) => ({ entity, operations: ['read'] })),
};
const table = (name, fields, relationships = {}) => ({
  logicalName: name,
  entitySet: name + 's',
  idColumn: name + 'id',
  nameColumn: 'x_name',
  userConfigured: true,
  fields: { x_name: { dataverseType: 'nvarchar' }, ...fields },
  relationships,
});

async function organization(t) {
  const state = emptyState();
  Object.assign(state.mappings, {
    x_order: table('x_order', {}),
    x_line: table(
      'x_line',
      { x_amount: { dataverseType: 'int' }, x_order: { dataverseType: 'lookup', targets: ['x_order'] } },
      { x_order: { entity: 'x_order', from: 'x_order', to: 'x_orderid', many: false } },
    ),
  });
  Object.assign(state.tables, {
    x_order: [{ x_orderid: id(1), x_name: 'Invented order' }],
    x_line: [
      { x_lineid: id(2), x_name: 'a', x_amount: 1, x_order: id(1) },
      { x_lineid: id(3), x_name: 'b', x_amount: 2, x_order: id(1) },
    ],
  });
  const signedIn = await signedInDataverse(t, { app: id(8), secret: 'LIST_OPTIONS_SECRET', state });
  const connectors = createConnectorRuntime({ store: signedIn.store });
  const list = async (options) => {
    const { body } = await connectors.invoke({
      connectorId: 'shared_commondataserviceforapps',
      operationId: 'ListRecords',
      parameters: { entityName: 'x_lines', ...options },
      context: { principal },
    });
    return body.value;
  };
  const refusal = (options) =>
    list(options).then(
      () => null,
      ({ status, message, details }) => ({ status, code: details?.innerCode, message }),
    );
  return { list, refusal, call: jsonRequests(signedIn) };
}
const unknown = (name, type = 'x_line') => ({
  status: 400,
  code: '0x80060888',
  message: `Could not find a property named '${name}' on type 'Microsoft.Dynamics.CRM.${type}'.`,
});

// @test-kind observation: a "List rows" action of a hosted cloud flow with the filter x_nosuch eq 1, recorded 2026-12-24, two runs: 400 0x80060888 with this text.
test('List rows refuses a filter on a column that the table does not have', async (t) => {
  const { list, refusal } = await organization(t);
  assert.deepEqual(await refusal({ $filter: 'x_nosuch eq 1' }), unknown('x_nosuch'));
  assert.deepEqual(
    (await list({ $filter: 'x_amount eq 2' })).map((row) => row.x_name),
    ['b'],
  );
});

// @test-kind unproven: the connector is recorded for $filter only. For the other options it answers what the local Dataverse Web API answers to the same query, because the connector sends its options there.
test('List rows refuses the other options that name an unknown column as the Web API does', async (t) => {
  const { list, refusal, call } = await organization(t);
  const refused = {
    order: { $orderby: 'x_nosuch desc' },
    select: { $select: 'x_name,x_nosuch' },
    expand: { $expand: 'x_nosuch' },
    'expand of a column': { $expand: 'x_amount' },
    'select in an expand': { $expand: 'x_order($select=x_nosuch)' },
    'filter through a lookup': { $filter: "x_order/x_nosuch eq 'a'" },
    'select beside an expand': { $select: 'x_nosuch', $expand: 'x_order' },
  };
  for (const [name, options] of Object.entries(refused)) {
    const answer = await call('GET', `x_lines?${new URLSearchParams(options)}`);
    assert.equal(answer.status, 400, name);
    const { code, message } = answer.json.error;
    assert.deepEqual(await refusal(options), { status: 400, code, message }, name);
  }
  assert.deepEqual(await refusal(refused.order), unknown('x_nosuch'));
  assert.deepEqual(await refusal(refused.select), unknown('x_nosuch'));
  assert.deepEqual(await refusal(refused['select in an expand']), unknown('x_nosuch', 'x_order'));
  const rows = await list({
    $orderby: 'x_amount desc',
    $select: 'x_name,_x_order_value',
    $expand: 'x_order($select=x_name)',
    $top: 1,
  });
  assert.deepEqual([rows.length, rows[0].x_name, rows[0].x_order.x_name], [1, 'b', 'Invented order']);
});
