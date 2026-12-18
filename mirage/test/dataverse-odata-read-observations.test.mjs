// @test-kind observation: OData reads of the direct Dataverse Web API over loopback HTTP, checked against the live answers recorded on 2026-12-18 (dec18 run cov-odata-query/1797629021066, steps cited per test); invented schema, not replay cases
// Paths, headers and query options of record reads that the service refuses, or reads, in its own way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, PART, fault, keyRulesApi } from './support/dataverse-key-rules.mjs';

const primitive = (tail, segment) => [
  404,
  '0x80060888',
  `The segment '${tail}' in the request URI is not valid. The segment '${segment}' refers to a primitive property, function, or service operation, so the only supported value from the next segment is '$value'.`,
];

test('a dollar name below a row other than $value, $count and $ref is read as a member', async (t) => {
  const { send } = await keyRulesApi(t);
  // case.valueSegment: the suffix names are case-sensitive, so `$VALUE` is no raw value.
  assert.deepEqual(fault(await send('GET', `widgets(${WIDGET(1)})/name/$VALUE`)), primitive('$VALUE', 'name'));
  // case.refSegment: below a single-valued navigation it is a property the related table does not have.
  assert.deepEqual(fault(await send('GET', `parts(${PART(1)})/widgetid/$REF`)), [
    404,
    '0x80060888',
    "Resource not found for the segment '$REF'",
  ]);
  // The exact suffix still reads the raw value.
  const raw = await send('GET', `widgets(${WIDGET(1)})/name/$value`);
  assert.equal(raw.status, 200);
  assert.equal(raw.text, '\ufeffw1');
});

test('$count after a row is refused as a count of no collection', async (t) => {
  const { send } = await keyRulesApi(t);
  // path.entityCount
  assert.deepEqual(fault(await send('GET', `widgets(${WIDGET(1)})/$count`)), [
    404,
    '0x80060888',
    "The request URI is not valid. $count cannot be applied to the segment 'widgets' since $count can only follow an entity set, a collection navigation property, a structural property of collection type, an operation returning collection type or an operation import returning collection type.",
  ]);
});

test('a row read compares one version and a column read none', async (t) => {
  const { send } = await keyRulesApi(t);
  const read = await send('GET', `widgets(${WIDGET(1)})?$select=name`);
  const etag = read.json['@odata.etag'];
  // conditional.ifNoneMatchList: a list is refused before it is compared.
  const list = await send('GET', `widgets(${WIDGET(1)})?$select=name`, {
    headers: { 'if-none-match': `W/"1", ${etag}` },
  });
  assert.deepEqual(fault(list), [405, '0x80060888', 'Only one ETag is allowed.']);
  // conditional.ifNoneMatchProperty
  const column = await send('GET', `widgets(${WIDGET(1)})/name`, { headers: { 'if-none-match': etag } });
  assert.deepEqual(fault(column), [405, '0x80060888', 'Versioning is not supported at property level.']);
  // One version still answers 304 when it matches.
  const same = await send('GET', `widgets(${WIDGET(1)})?$select=name`, { headers: { 'if-none-match': etag } });
  assert.equal(same.status, 304);
});

test('a named key binds its names in their own case and a text column by a quoted value', async (t) => {
  const { send } = await keyRulesApi(t);
  const invalidKey = [
    400,
    '0x80060888',
    "The key in the request URI is not valid for resource 'Microsoft.Dynamics.CRM.widget'. Ensure that the names and number of key properties match the declared or alternate key properties for the resource 'Microsoft.Dynamics.CRM.widget'.",
  ];
  // altkey.case
  assert.deepEqual(fault(await send('GET', "widgets(CODE='c-1')?$select=name")), invalidKey);
  // altkey.unquotedNumber
  assert.deepEqual(fault(await send('GET', 'widgets(code=12345)?$select=name')), invalidKey);
  const found = await send('GET', "widgets(code='c-1')?$select=name");
  assert.equal(found.status, 200);
  assert.equal(found.json.name, 'w1');
  assert.equal((await send('GET', `widgets(widgetid=${WIDGET(1)})?$select=name`)).status, 200);
});

test('a member of a keyed navigation item is refused as the item is', async (t) => {
  const { send } = await keyRulesApi(t);
  const keyed = [400, '0x80060888', 'Get with NavigationKey is allowed only on Metadata Entities.'];
  // nav.collection.keyed and nav.collection.keyedProperty
  assert.deepEqual(fault(await send('GET', `widgets(${WIDGET(1)})/widget_parts(${PART(1)})?$select=name`)), keyed);
  assert.deepEqual(fault(await send('GET', `widgets(${WIDGET(1)})/widget_parts(${PART(1)})/name`)), keyed);
  // A segment that is no navigation, and any other method, still have no route.
  const route = (path) => `No HTTP resource was found that matches the request URI '/api/data/v9.2/${path}'.`;
  const other = `widgets(${WIDGET(1)})/nope(${PART(1)})/name`;
  assert.deepEqual(fault(await send('GET', other)), [404, '', route(other)]);
  const written = `widgets(${WIDGET(1)})/widget_parts(${PART(1)})/name`;
  assert.deepEqual(fault(await send('PATCH', written, { body: { value: 'x' } })), [404, '', route(written)]);
});

test('parameter aliases that name each other run out of reader depth', async (t) => {
  const { send } = await keyRulesApi(t);
  // filter.aliasCycle
  assert.deepEqual(fault(await send('GET', 'widgets?$select=name&$filter=qty%20eq%20@a&@a=@b&@b=@a')), [
    400,
    '0x80060888',
    'Recursion depth exceeded allowed limit.',
  ]);
  const chained = await send('GET', 'widgets?$select=name&$filter=qty%20eq%20@a&@a=@b&@b=2');
  assert.deepEqual(
    chained.json.value.map((row) => row.name),
    ['w2'],
  );
});
