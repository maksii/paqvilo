// @test-kind contract: a body that arrives as a JSON string is read with the table of the row it holds; the ordinary column and property checks of that table stay
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const ROW = '40000000-0000-4000-8000-000000000001';
const text = { dataverseType: 'nvarchar' };
const table = (name, fields, relationships = {}) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  schemaComplete: true,
  fields: { x_name: text, ...fields },
  relationships,
});
const mappings = {
  x_order: table(
    'x_order',
    { x_region: text },
    { x_order_lines: { entity: 'x_line', from: 'x_orderid', to: 'x_order', many: true } },
  ),
  x_line: table(
    'x_line',
    { x_quantity: text, x_cost: text, x_order: { dataverseType: 'lookup', targets: ['x_order'] } },
    { x_order: { entity: 'x_order', from: 'x_order', to: 'x_orderid', many: false } },
  ),
};
const OPERATIONS = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];

const site = (t) =>
  startPortalSite(t, {
    name: 'string-body-tables',
    observed: { webApiRequestBody: 'portal-classic', evidence: 'invented test site' },
    settings: {
      'Webapi/x_order/enabled': 'true',
      'Webapi/x_order/fields': 'x_name,x_region,x_order_lines',
      'Webapi/x_line/enabled': 'true',
      'Webapi/x_line/fields': 'x_name,x_quantity,x_order',
    },
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce' },
      mappings,
      permissions: Object.keys(mappings).map((entity) => ({
        id: entity,
        entity,
        operations: OPERATIONS,
        scope: 'global',
      })),
      tables: { x_order: [{ x_orderid: ROW, x_name: 'Order', x_region: 'North' }], x_line: [] },
    },
  });
// The helper encodes the body once more, so a string here reaches the site as JSON.stringify called twice.
const FORMS = [
  ['object', (value) => value],
  ['string', (value) => JSON.stringify(value)],
];
const related = (call, body) => call(`/_api/x_orders(${ROW})/x_order_lines`, { method: 'POST', body });

test('a related create reads the columns of the new row, sent as an object or as a string', async (t) => {
  for (const [form, encode] of FORMS) {
    const call = await site(t);
    assert.equal((await related(call, encode({ x_name: 'Line', x_quantity: 'two' }))).status, 204, form);
    const [row, ...others] = call.rows('x_line');
    assert.deepEqual([row.x_name, row.x_quantity, row.x_order, others.length], ['Line', 'two', ROW, 0], form);
  }
});

// @test-kind security+unproven: no recording has a related create with its body in a JSON string; the column list of the new row's table and its known properties are asked as for an object
test('a related create still refuses what the table of the new row does not list or know', async (t) => {
  for (const [form, encode] of FORMS) {
    const call = await site(t);
    const unlisted = await related(call, encode({ x_name: 'Line', x_cost: 'ten' }));
    assert.equal(unlisted.status, 403, form);
    assert.match(unlisted.json.error.message, /Attribute x_cost in table x_line /, form);
    // x_region is a listed column of the addressed table only.
    for (const name of ['x_region', 'x_unknown']) {
      const { status, json } = await related(call, encode({ x_name: 'Line', [name]: 'value' }));
      assert.ok([400, 403].includes(status), `${form} ${name} ${status}`);
      if (form === 'string') assert.deepEqual([status, json.error.code], [400, '9004010D'], name);
    }
    assert.deepEqual(call.rows('x_line') ?? [], [], form);
  }
});

test('a PUT of one column reads its value, sent as an object or as a string', async (t) => {
  for (const [form, encode] of FORMS) {
    const call = await site(t);
    const put = (body) => call(`/_api/x_orders(${ROW})/x_region`, { method: 'PUT', body: encode(body) });
    assert.equal((await put({ value: 'South' })).status, 204, form);
    assert.equal(call.rows('x_order')[0].x_region, 'South', form);
    assert.equal((await put({ x_region: 'West' })).status, 400, form);
    assert.equal(call.rows('x_order')[0].x_region, 'South', form);
  }
});
