// @test-kind observation: expression depth, decimal literal range and QueryExpression member types follow native Web API answers recorded live on 2026-12-17, as cited in dataverse-filter-reader.mjs, dataverse-filter-checks.mjs and dataverse-query-expression.mjs; invented x_ schema over loopback, not replay cases
// Bounds of the Dataverse Web API reader: how deep an expression may nest in $filter and $orderby, how large a whole
// number a decimal column compares with, and how QueryExpressionToFetchXml answers members of the wrong type or name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from './dataverse-b3-fixture.mjs';

const RECURSION = ['0x80060888', 'Recursion depth exceeded allowed limit.'];
const errorOf = (answer) => [answer.json?.error?.code, answer.json?.error?.message];
const filter = (send, text, extra = '') =>
  send('GET', `x_items?$select=x_name&$filter=${encodeURIComponent(text)}${extra}`);
const wrap = (open, inner, close, count) => open.repeat(count) + inner + close.repeat(count);

// The deepest accepted form, then one level more.
async function assertDepth(send, label, deepest, beyond) {
  const accepted = await deepest();
  assert.notDeepEqual(errorOf(accepted), RECURSION, `${label}: the deepest form passes the depth check`);
  const refused = await beyond();
  assert.equal(refused.status, 400, `${label}: one level more is refused`);
  assert.deepEqual(errorOf(refused), RECURSION, label);
}

test('a $filter nests 99 brackets, 88 not( and 792 not; 100, 89 and 793 are refused', async (t) => {
  const { send } = await start(t);
  const compare = "x_name eq 'alpha'";
  const brackets = (n) => filter(send, wrap('(', compare, ')', n));
  assert.equal((await brackets(99)).status, 200);
  await assertDepth(
    send,
    'brackets',
    () => brackets(99),
    () => brackets(100),
  );
  const notCalls = (n) => filter(send, wrap('not(', compare, ')', n));
  assert.equal((await notCalls(88)).status, 200);
  await assertDepth(
    send,
    'not(',
    () => notCalls(88),
    () => notCalls(89),
  );
  const nots = (n) => filter(send, 'not '.repeat(n) + 'true');
  await assertDepth(
    send,
    'not',
    () => nots(792),
    () => nots(793),
  );
});

test('800 operands joined by or pass the depth check and 801 are refused', async (t) => {
  const { send } = await start(t);
  const operands = (n) => filter(send, Array.from({ length: n }, () => 'true').join(' or '));
  await assertDepth(
    send,
    'or',
    () => operands(800),
    () => operands(801),
  );
});

test('a $orderby nests 99 brackets and a function nests 99 calls; one more is refused', async (t) => {
  const { send } = await start(t);
  const order = (n) =>
    send('GET', `x_items?$select=x_name&$orderby=${encodeURIComponent(wrap('(', 'x_name', ')', n))}`);
  assert.equal((await order(99)).status, 200);
  await assertDepth(
    send,
    '$orderby',
    () => order(99),
    () => order(100),
  );
  const calls = (n) => filter(send, wrap('tolower(', 'x_name', ')', n) + " eq 'alpha'");
  await assertDepth(
    send,
    'function',
    () => calls(99),
    () => calls(100),
  );
});

test('parameter aliases that each use the next one eight times over eight levels are refused', async (t) => {
  const { send } = await start(t);
  const aliases = [];
  for (let level = 1; level <= 8; level++) {
    const value = level === 8 ? "'alpha'" : Array.from({ length: 8 }, () => `x_name eq @p${level + 1}`).join(' or ');
    aliases.push(`@p${level}=${encodeURIComponent(value)}`);
  }
  const answer = await filter(send, "x_name eq 'alpha' or @p1", `&${aliases.join('&')}`);
  assert.equal(answer.status, 400);
  assert.match(answer.json.error.message, /OData parameter aliases are nested too deeply/);
});

test('a decimal column compares with 7922816251426433759 and refuses 7922816251426433760; a money column does not', async (t) => {
  const { send } = await start(t);
  for (const sign of ['', '-']) {
    const fits = await filter(send, `exchangerate eq ${sign}7922816251426433759`);
    assert.equal(fits.status, 200, `${sign}7922816251426433759`);
    assert.deepEqual(fits.json.value, []);
    const beyond = await filter(send, `exchangerate eq ${sign}7922816251426433760`);
    assert.equal(beyond.status, 400, `${sign}7922816251426433760`);
    assert.deepEqual(errorOf(beyond), ['0x80040216', 'An unexpected error occurred.']);
    const money = await filter(send, `x_price eq ${sign}7922816251426433760`);
    assert.equal(money.status, 200, `money ${sign}7922816251426433760`);
    assert.deepEqual(money.json.value, []);
  }
});

const READER = 'InnerException : Microsoft.OData.ODataException: ';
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
const condition = (extra = {}) => ({
  AttributeName: 'x_name',
  Operator: 'Equal',
  Values: [{ Value: 'alpha', Type: 'System.String' }],
  ...extra,
});
const grouped = (extra) => ({
  ColumnSet: {
    AllColumns: false,
    Columns: [],
    AttributeExpressions: [{ AttributeName: 'x_when', Alias: 'moment', HasGroupBy: true, ...extra }],
  },
});

test('QueryExpressionToFetchXml answers wrong member types with the reader text and unknown names with 500', async (t) => {
  const { send } = await start(t);
  const convert = (query) =>
    send('POST', 'QueryExpressionToFetchXml', {
      Query: {
        '@odata.type': 'Microsoft.Dynamics.CRM.QueryExpression',
        EntityName: 'x_item',
        ColumnSet: { AllColumns: false, Columns: ['x_name'] },
        ...query,
      },
    });
  for (const [label, query, text] of [
    [
      'LinkEntities "x"',
      { LinkEntities: 'x' },
      "A 'PrimitiveValue' node with non-null value was found when trying to read the value of the property 'LinkEntities'; however, ",
    ],
    ['ColumnSet.Columns 5', { ColumnSet: { AllColumns: false, Columns: 5 } }, "A 'StartArray' node was expected."],
    [
      'DateTimeGrouping 3',
      grouped({ DateTimeGrouping: 3 }),
      "Cannot read the value '3' as a quoted JSON string value.",
    ],
    [
      'AttributeName 5',
      { Criteria: { FilterOperator: 'And', Conditions: [condition({ AttributeName: 5 })] } },
      "Cannot convert the literal '5' to the expected type 'Edm.String'",
    ],
  ]) {
    const answer = await convert(query);
    assert.equal(answer.status, 400, label);
    assert.equal(answer.json.error.code, '0x80048d19', label);
    const message = answer.json.error.message;
    assert.ok(message.includes(READER), `${label}: ${message}`);
    assert.ok(message.includes(text), `${label}: ${message}`);
  }
  for (const [label, query, name] of [
    ['Operator', { Criteria: { FilterOperator: 'And', Conditions: [condition({ Operator: 'Bogus' })] } }, 'Bogus'],
    ['AggregateType', grouped({ HasGroupBy: false, AggregateType: 'constructor' }), 'constructor'],
    ['JoinOperator', { LinkEntities: [link({ JoinOperator: 'Bogus' })] }, 'Bogus'],
    ['FilterOperator', { Criteria: { FilterOperator: 'Bogus', Conditions: [condition()] } }, 'Bogus'],
    ['OrderType', { Orders: [{ AttributeName: 'x_name', OrderType: 'Bogus' }] }, 'Bogus'],
  ]) {
    const answer = await convert(query);
    assert.equal(answer.status, 500, label);
    assert.deepEqual(errorOf(answer), ['0x0', `Requested value '${name}' was not found.`], label);
  }
  const plain = await convert({ LinkEntities: [link()] });
  assert.equal(plain.status, 200);
  assert.match(plain.json.FetchXml, /<link-entity name="x_item"/);
  const mixed = await convert({ LinkEntities: [5, 'x', true, link()] });
  assert.equal(mixed.status, 200, mixed.text);
  assert.equal(mixed.json.FetchXml, plain.json.FetchXml, 'an item that is no object is left out');
});
