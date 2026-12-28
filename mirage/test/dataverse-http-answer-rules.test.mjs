// @test-kind observation: answers of the Web API reader over loopback HTTP checked against rules seen in recorded live answers (cited per test); invented schema, not replay cases
// Error texts, option checks and headers of the Web API reader, each checked over HTTP with an invented schema.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000b1';
const SECRET = 'PAQVILO_ANSWER_RULES_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000b1';
const CHILD = '30000000-0000-4000-8000-0000000000b1';
const MISSING = '20000000-0000-4000-8000-0000000000ff';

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
      x_flag: { dataverseType: 'bit' },
      x_doc: { dataverseType: 'file', MaxSizeInKB: 64 },
      x_pic: { dataverseType: 'image', canStoreFullImage: true },
    },
    relationships: {
      x_children: { entity: 'x_child', many: true, from: 'x_itemid', to: 'x_parentid' },
    },
  };
  state.mappings.x_child = {
    logicalName: 'x_child',
    entitySet: 'x_children',
    idColumn: 'x_childid',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_rank: { dataverseType: 'int' },
      x_parentid: { dataverseType: 'lookup' },
    },
    relationships: { x_parent: { entity: 'x_item', many: false, from: 'x_parentid', to: 'x_itemid' } },
  };
  state.tables.x_item = [{ x_itemid: ITEM, x_name: 'alpha', x_rank: 3, x_flag: true }];
  state.tables.x_child = [{ x_childid: CHILD, x_name: 'kid', x_rank: 1, x_parentid: ITEM }];
  return state;
}

async function start(t) {
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState() });
  const { api, store } = client;
  const send = jsonRequests(client);
  return { api, store, send };
}

const message = (answer) => answer.json?.error?.message ?? '';

// Live open26 refusedChild.*: all 47 payload errors of a POST through a collection navigation name no entity.
test('a payload error of a POST through a collection navigation names no entity set', async (t) => {
  const { send } = await start(t);
  const answer = await send('POST', `x_items(${ITEM})/x_children`, { x_rank: 'x' });
  assert.equal(answer.status, 400);
  assert.match(message(answer), /for Entity :''/);
  const direct = await send('POST', 'x_children', { x_rank: 'x' });
  assert.match(message(direct), /for Entity :'x_children'/);
});

const nosniff = (answer) => answer.headers.get('x-content-type-options') === 'nosniff';
const requestIds = (answer) => (answer.headers.get('req_id') ?? '').split(',').filter(Boolean).length;

// Live open27 put.001-.076, delete.018: a bad value is refused before the row is looked up; a good one finds no row.
test('a property write judges the value before it looks up the row', async (t) => {
  const { send } = await start(t);
  const rank = await send('PUT', `x_items(${MISSING})/x_rank`, { value: '7' });
  assert.equal(rank.status, 400);
  assert.match(message(rank), /Incorrect attribute value type System\.String/);
  const name = await send('PUT', `x_items(${MISSING})/x_name`, { value: 5 });
  assert.equal(name.status, 400);
  assert.match(message(name), /Incorrect type of attribute value System\.Int32/);
  const id = await send('DELETE', `x_items(${MISSING})/x_itemid`);
  assert.equal(id.status, 400);
  assert.match(message(id), /Invalid type for entity id value/);
  const good = await send('PUT', `x_items(${MISSING})/x_rank`, { value: 7 });
  assert.equal(good.status, 404);
});

// Live open26 file.001, file.014-.018, open27 raw.006, raw.032: the raw value of a file reads its options and its row as JSON.
test('the raw value of a file checks its options and answers a missing row as plain JSON', async (t) => {
  const { send } = await start(t);
  const select = await send('GET', `x_items(${ITEM})/x_doc/$value?$select=x`);
  assert.equal(select.status, 400);
  assert.match(message(select), /Edm\.Binary/);
  assert.equal(select.headers.get('content-type'), 'application/json');
  const missing = await send('GET', `x_items(${MISSING})/x_doc/$value`);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('content-type'), 'application/json');
});

// Live open26 lookupValue.*: the raw value of a moment column is read as Edm.DateTimeOffset.
test('the options of a moment raw value are read on Edm.DateTimeOffset', async (t) => {
  const { send } = await start(t);
  const answer = await send('GET', `x_items(${ITEM})/createdon/$value?$select=x`);
  assert.equal(answer.status, 400);
  assert.match(message(answer), /Edm\.DateTimeOffset/);
});

// Live open20 pair.032, open26 two.166, linked.009/.011, open25 refs.014/.017.
test('$search and $levels: the first named on a set, the redacted refusal below a row', async (t) => {
  const { send } = await start(t);
  const set = await send('GET', 'x_items?$levels=1&$search=x');
  assert.equal(set.status, 501);
  assert.match(message(set), /"\$levels"/);
  const count = await send('GET', 'x_items/$count?$search=x&$levels=1');
  assert.equal(count.status, 501);
  assert.match(message(count), /"\$search"/);
  for (const path of [`x_items(${ITEM})/x_children/$count?$search=x`, `x_items(${ITEM})/x_children/$ref?$levels=1`]) {
    const answer = await send('GET', path);
    assert.equal(answer.status, 400, path);
    assert.equal(message(answer), 'The query parameter [REDACTED] is not supported', path);
  }
});

// Live open26 twoRef.051, .153, .163, .203: one row reads $top, then its page token, then $count.
test('a single-valued $ref reads its page token between $top and $count', async (t) => {
  const { send } = await start(t);
  for (const query of ['$count=x&$skiptoken=x', '$skiptoken=x&$count=x']) {
    const answer = await send('GET', `x_children(${CHILD})/x_parent/$ref?${query}`);
    assert.equal(answer.status, 400, query);
    assert.equal(message(answer), 'Malformed XML', query);
  }
  const top = await send('GET', `x_children(${CHILD})/x_parent/$ref?$skiptoken=x&$top=x`);
  assert.match(message(top), /Invalid value 'x' for \$top/);
});

// Live open26 twoValue.*, typedOne.029, property.029, lookupValue.019, open25 count.029-.031, access.029-.031.
test('a stored query below a row or on one metadata item is refused without nosniff', async (t) => {
  const { send } = await start(t);
  const property = await send('GET', `x_items(${ITEM})/x_name?$skip=1&fetchXml=x`);
  assert.equal(property.status, 400);
  assert.match(message(property), /^Only \$select/);
  assert.equal(nosniff(property), false);
  const count = await send('GET', 'x_items/$count?fetchXml=x');
  assert.match(message(count), /^Only \$select/);
  assert.equal(nosniff(count), true);
  const item = await send('GET', "EntityDefinitions(LogicalName='x_item')/LogicalName?fetchXml=x");
  assert.equal(message(item), 'Custom Query options are not supported on Metadata entities');
  assert.equal(nosniff(item), false);
  const list = await send('GET', 'EntityDefinitions?fetchXml=x');
  assert.equal(message(list), 'Custom Query options are not supported on Metadata entities');
  assert.equal(nosniff(list), true);
  const raw = await send('GET', `x_items(${ITEM})/x_name/$value?fetchXml=x`);
  assert.equal(raw.status, 500);
  assert.equal(nosniff(raw), false);
});

// Live open19 expand.067, open20 rowexpand.028: a cast after a navigation fails while the answer is written.
test('a cast after an expanded navigation is refused without the refusal headers', async (t) => {
  const { send } = await start(t);
  const answer = await send('GET', 'x_children?$select=x_name&$expand=x_parent/Microsoft.Dynamics.CRM.x_item');
  assert.equal(answer.status, 400);
  assert.match(message(answer), /NavigationPropertySegment/);
  assert.equal(nosniff(answer), false);
  assert.equal(requestIds(answer), 1);
  assert.equal(answer.headers.get('x-ms-dop-hint'), null);
});

// Live open25 link.006, refs.006: a bad $id is refused by routing.
test('a $ref read with a bad $id is refused by routing', async (t) => {
  const { send } = await start(t);
  const answer = await send('GET', `x_items(${ITEM})/x_children/$ref?$id=nothing`);
  assert.equal(answer.status, 400);
  assert.match(message(answer), /The value of \$id 'nothing' is invalid/);
  assert.equal(nosniff(answer), false);
  assert.equal(requestIds(answer), 1);
});

// Live open27 put.081, delete.030.
test('a write to a column the table does not have repeats the request id', async (t) => {
  const { send } = await start(t);
  for (const method of ['PUT', 'DELETE']) {
    const answer = await send(method, `x_items(${ITEM})/x_none`, method === 'PUT' ? { value: 1 } : undefined);
    assert.equal(answer.status, 404, method);
    assert.equal(message(answer), "Resource not found for the segment 'x_none'", method);
    assert.equal(requestIds(answer), 2, method);
  }
});

// Live open25 patched.024: an update that expands keeps its null columns.
test('an update answered with $expand keeps its null columns', async (t) => {
  const { send } = await start(t);
  const patch = (query) =>
    send('PATCH', `x_items(${ITEM})${query}`, { x_name: 'beta' }, { prefer: 'return=representation' });
  const expanded = await patch('?$expand=x_children');
  assert.equal(expanded.status, 200);
  assert.ok(Object.values(expanded.json).includes(null));
  const plain = await patch('');
  assert.equal(plain.status, 200);
  assert.ok(!Object.values(plain.json).includes(null));
});

// Live open24 star.010, open23 expand.024: the hierarchy security settings are no columns of the organization row.
test('an organization row read whole has no hierarchy security setting columns', async (t) => {
  const { send, store } = await start(t);
  const answer = await send('GET', 'organizations?$top=1');
  // The stored row keeps them for the security model.
  assert.ok(Object.hasOwn(store.state.tables.organization[0], 'hierarchysecuritydepth'));
  assert.equal(answer.status, 200);
  assert.equal(answer.json.value.length, 1);
  assert.ok(!Object.hasOwn(answer.json.value[0], 'hierarchysecurityenabled'));
  assert.ok(!Object.hasOwn(answer.json.value[0], 'hierarchysecuritydepth'));
});
