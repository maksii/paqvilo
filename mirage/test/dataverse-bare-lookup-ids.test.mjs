// @test-kind observation: Dataverse Web API recorded 2026-12-22, two runs: a bare id for a lookup or the owner is refused under every name, on POST and PATCH alike, and nothing of the request is written; invented Solution and rows
// The bulk messages, a nested record and $batch read a record with the same reader; those requests were not recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { entityXml, relationshipsXml, solutionWebApi } from './support/solution-web-api.mjs';

const LINK =
  ', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : ';
const TYPE = 'Microsoft.Dynamics.CRM.x_order';
const primitive = (name) =>
  `Microsoft.OData.ODataException: A 'PrimitiveValue' node with non-null value was found when trying to read the value of the property '${name}'; however, a 'StartArray' node, a 'StartObject' node, or a 'PrimitiveValue' node with null value was expected.`;
const undeclared = (name) => `Microsoft.Crm.CrmException: Invalid property '${name}' was found in entity '${TYPE}'.`;
const DIRECT = 'CRM do not support direct update of Entity Reference properties, Use Navigation properties instead.';

async function fixture(t) {
  const api = await solutionWebApi({
    'Entities/x_order/Entity.xml': entityXml({
      table: 'x_order',
      set: 'x_orders',
      name: 'x_name',
      attributes: [
        ['x_name', 'nvarchar'],
        ['x_note', 'nvarchar'],
        ['x_parent', 'lookup'],
        ['x_region', 'lookup'],
      ],
    }),
    'Entities/x_region/Entity.xml': entityXml({
      table: 'x_region',
      set: 'x_regions',
      name: 'x_name',
      attributes: [['x_name', 'nvarchar']],
    }),
    'Other/Relationships.xml': relationshipsXml([
      {
        schemaName: 'x_order_parent',
        type: 'OneToMany',
        referencing: 'x_order',
        referenced: 'x_order',
        lookup: 'x_parent',
      },
      {
        schemaName: 'x_region_orders',
        type: 'OneToMany',
        referencing: 'x_order',
        referenced: 'x_region',
        lookup: 'x_region',
      },
    ]).replace('<NavigationPropertyName>x_region<', '<NavigationPropertyName>x_Region<'),
  });
  t.after(api.close);
  const create = async (set, body) => {
    const id = randomUUID();
    const key = set === 'x_orders' ? 'x_orderid' : 'x_regionid';
    const answer = await api.call(set, { method: 'POST', body: { [key]: id, ...body } });
    assert.equal(answer.status, 204, JSON.stringify(answer.body));
    return id;
  };
  const region = await create('x_regions', { x_name: 'North' });
  const parent = await create('x_orders', { x_name: 'Parent' });
  const order = await create('x_orders', { x_name: 'Order', x_note: 'Before' });
  const orders = async () => (await api.call('x_orders?$orderby=x_orderid')).body.value;
  const owner = (await orders())[0]._ownerid_value;
  return { ...api, region, parent, order, owner, orders };
}

test('a bare id for a lookup or the owner is refused by the name it is sent under', async (t) => {
  const { call, region, parent, order, owner, orders } = await fixture(t);
  const before = await orders();
  for (const [name, id, code, detail] of [
    ['x_parent', parent, '0x80048d19', primitive('x_parent')],
    ['x_Region', region, '0x80048d19', primitive('x_Region')],
    ['ownerid', owner, '0x80048d19', primitive('ownerid')],
    ['x_region', region, '0x80048d19', undeclared('x_region')],
    ['_x_parent_value', parent, '0x80060888', null],
  ])
    for (const [method, route, set] of [
      ['POST', 'x_orders', 'x_orders'],
      ['PATCH', `x_orders(${order})`, ''],
    ]) {
      const { status, body } = await call(route, { method, body: { x_note: 'After', [name]: id } });
      const label = `${method} ${name}: ${JSON.stringify(body)}`;
      assert.equal(status, 400, label);
      assert.equal(body.error.code, code, label);
      const expected =
        detail === null
          ? DIRECT
          : `Error identified in Payload provided by the user for Entity :'${set}'${LINK}${detail}`;
      assert.ok(body.error.message.startsWith(expected), label);
    }
  assert.deepEqual(await orders(), before);
});

// @test-kind contract: `transactioncurrencyid` is a lookup on other tables and the key of the currency table; a key is sent as a plain id on every table
test('a currency is created with the id sent for it', async (t) => {
  const { call } = await fixture(t);
  const id = randomUUID();
  const body = {
    transactioncurrencyid: id,
    currencyname: 'Euro',
    isocurrencycode: 'EUR',
    currencysymbol: 'E',
    currencyprecision: 2,
    exchangerate: 2,
  };
  const created = await call('transactioncurrencies', { method: 'POST', body });
  assert.equal(created.status, 204, JSON.stringify(created.body));
  const { body: stored } = await call(`transactioncurrencies(${id})?$select=isocurrencycode`);
  assert.equal(stored.isocurrencycode, 'EUR');
  const refused = await call('x_orders', { method: 'POST', body: { x_name: 'Order', transactioncurrencyid: id } });
  assert.equal(refused.status, 400);
});

// @test-kind contract: the bulk messages, a nested record and a change set read their records with the recorded reader; their own answers to a bare id were not recorded
test('a bulk message, a nested record and a change set refuse a bare id and write nothing', async (t) => {
  const { call, request, region, parent, order, orders } = await fixture(t);
  const before = await orders();
  const target = { '@odata.type': TYPE, x_orderid: order, x_note: 'After' };
  for (const [name, id, pattern] of [
    ['x_parent', parent, /PrimitiveValue/],
    ['x_region', region, /Invalid property 'x_region'/],
  ]) {
    for (const action of ['CreateMultiple', 'UpdateMultiple', 'UpsertMultiple']) {
      const { x_orderid: key, ...values } = target;
      const row = action === 'CreateMultiple' ? values : { ...values, x_orderid: key };
      const { status, body } = await call(`x_orders/Microsoft.Dynamics.CRM.${action}`, {
        method: 'POST',
        body: { Targets: [row, { ...row, x_orderid: randomUUID(), [name]: id }] },
      });
      assert.equal(status, 400, `${action} ${name}: ${JSON.stringify(body)}`);
      assert.equal(body.error.code, '0x80048d19', action);
      assert.match(body.error.message, pattern, action);
    }
    const nested = await call('x_regions', {
      method: 'POST',
      body: { x_name: 'South', x_region_orders: [{ x_note: 'After', [name]: id }] },
    });
    assert.equal(nested.status, 400, JSON.stringify(nested.body));
    assert.equal(nested.body.error.code, '0x80048d19');
    assert.match(nested.body.error.message, pattern);

    const part = (number, body) =>
      `--change\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: ${number}\r\n\r\n` +
      `POST x_orders HTTP/1.1\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}\r\n`;
    const batch = await request('$batch', {
      method: 'POST',
      headers: { 'content-type': 'multipart/mixed; boundary=batch' },
      body:
        '--batch\r\nContent-Type: multipart/mixed; boundary=change\r\n\r\n' +
        part(1, { x_note: 'After' }) +
        part(2, { x_note: 'After', [name]: id }) +
        '--change--\r\n--batch--\r\n',
    });
    assert.match(await batch.text(), pattern);
  }
  assert.deepEqual(await orders(), before);
  assert.equal((await call('x_regions')).body.value.length, 1);
});

// @test-kind contract: an owner is a user or a team, whichever the bind names, also when the export leads the navigation to the owner table
test('an owner bind reads the user or team its link names when the export describes the owner navigation', async (t) => {
  const { call, close } = await solutionWebApi({
    'Entities/x_order/Entity.xml': entityXml({
      table: 'x_order',
      set: 'x_orders',
      name: 'x_name',
      attributes: [
        ['x_name', 'nvarchar'],
        ['ownerid', 'owner'],
      ],
    }),
    'Other/Relationships.xml': relationshipsXml([
      {
        schemaName: 'owner_x_order',
        type: 'OneToMany',
        referencing: 'x_order',
        referenced: 'owner',
        lookup: 'ownerid',
      },
    ]),
  });
  t.after(close);
  const idOf = async (set, key) => (await call(`${set}?$select=${key}`)).body.value.at(-1)[key];
  const create = (set, id) =>
    call('x_orders', { method: 'POST', body: { x_name: 'Owned', 'ownerid@odata.bind': `/${set}(${id})` } });
  const user = await idOf('systemusers', 'systemuserid');
  const owned = await create('systemusers', user);
  assert.equal(owned.status, 204, JSON.stringify(owned.body));
  const [row] = (await call('x_orders?$select=_ownerid_value')).body.value;
  assert.equal(row._ownerid_value, user);
  // The team is found, and refused as an owner only because it has no privilege on the table.
  const team = await idOf('teams', 'teamid');
  const { body } = await create('teams', team);
  assert.equal(body.error.code, '0x80042f0a');
  assert.ok(body.error.message.includes(`Principal team (Id=${team}`), body.error.message);
});
