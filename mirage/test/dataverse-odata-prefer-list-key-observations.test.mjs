// @test-kind observation: OData requests of the direct Dataverse Web API over loopback HTTP, checked against the live answers recorded on 2026-12-19 (dec18 run cov8-odata-query/1797664210134, steps cited per test); invented schema, not replay cases
// Prefer values separated by ';' as Microsoft Learn writes them, JSON string lists of a query function, and the parts of a
// two-part alternate key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fault, keyRulesApi } from './support/dataverse-key-rules.mjs';

const INVALID_PREFER = [400, '0x80060888', 'Invalid prefer header'];

test("a ';' between preferences is refused, a ',' is applied", async (t) => {
  const { send } = await keyRulesApi(t);
  // prefer.semicolonSeparated, .reversed, .noSpace, .mixed, .mixedReversed, .learnPageSize
  for (const prefer of [
    'odata.maxpagesize=1; odata.include-annotations="*"',
    'odata.include-annotations="*"; odata.maxpagesize=1',
    'odata.maxpagesize=1;odata.include-annotations="*"',
    'return=minimal, odata.include-annotations="*"; odata.maxpagesize=1',
  ]) {
    const answer = await send('GET', 'widgets?$select=name', { headers: { prefer } });
    assert.deepEqual(fault(answer), INVALID_PREFER, prefer);
    assert.equal(answer.headers['preference-applied'], undefined);
  }
  // prefer.semicolonSeparated.withReturn: a write is refused before it is made.
  const write = await send('POST', 'widgets', {
    body: { name: 'w3' },
    headers: { prefer: 'return=representation; odata.include-annotations="*"' },
  });
  assert.deepEqual(fault(write), INVALID_PREFER);
  const names = await send('GET', 'widgets?$select=name&$orderby=name');
  assert.deepEqual(
    names.json.value.map((row) => row.name),
    ['w1', 'w2'],
  );
  // prefer.semicolonSeparated.comma
  const comma = await send('GET', 'widgets?$select=name&$orderby=name', {
    headers: { prefer: 'odata.maxpagesize=1, odata.include-annotations="*"' },
  });
  assert.equal(comma.status, 200);
  assert.equal(comma.headers['preference-applied'], 'odata.include-annotations="*", odata.maxpagesize=1');
  assert.equal(comma.json.value.length, 1);
  // A ';' inside a quoted value is not a parameter.
  const quoted = await send('GET', 'widgets?$select=name', { headers: { prefer: 'odata.include-annotations="a;b"' } });
  assert.equal(quoted.status, 200);
});

const withTexts = (s) => {
  s.tables.widget.push(
    ...["O'Brien", 'OBrien', 'a"b', String.raw`x\y`, 'A', "O''Brien"].map((note, index) => ({
      widgetid: `40000000-0000-4000-8000-0000000001${String(index).padStart(2, '0')}`,
      name: `t${index + 1}`,
      code: `t-${index + 1}`,
      note,
      qty: 10 + index,
    })),
  );
};
const listed = async (send, list, fn = 'In') => {
  const answer = await send(
    'GET',
    `widgets?$select=name&$filter=Microsoft.Dynamics.CRM.${fn}(PropertyName=@p1,PropertyValues=@p2)&$orderby=name&@p1='note'&@p2=${list}`,
  );
  return answer.status === 200 ? answer.json.value.map((row) => row.name) : fault(answer);
};
const COMMA_EXPECTED = [
  400,
  '0x80060888',
  "Invalid JSON. A comma character ',' was expected in scope 'Array'. Every two elements in an array and properties of an object must be separated by commas.",
];

test('a query function list is JSON: an apostrophe in a double-quoted item, escapes, no doubled apostrophe', async (t) => {
  const { send } = await keyRulesApi(t, { configure: withTexts });
  // function.doubleQuotedStringList
  assert.deepEqual(await listed(send, `[%22OBrien%22,%22O'Brien%22]`), ['t1', 't2']);
  // .inline
  const inline = await send(
    'GET',
    `widgets?$select=name&$filter=Microsoft.Dynamics.CRM.In(PropertyName='note',PropertyValues=[%22OBrien%22,%22O'Brien%22])&$orderby=name`,
  );
  assert.deepEqual(
    inline.json.value.map((row) => row.name),
    ['t1', 't2'],
  );
  // .jsonEscapes: a quote, a backslash and a \u escape.
  assert.deepEqual(await listed(send, '[%22a%5C%22b%22,%22x%5C%5Cy%22,%22%5Cu0041%22]'), ['t3', 't4', 't5']);
  // .doubledApostropheInDoubleQuotes: JSON keeps both apostrophes.
  assert.deepEqual(await listed(send, `[%22O''Brien%22]`), ['t6']);
  // .singleQuotedDoubled, .mixedQuotes: a single-quoted item ends at its next apostrophe.
  assert.deepEqual(await listed(send, `['O''Brien']`), COMMA_EXPECTED);
  assert.deepEqual(await listed(send, `[%22OBrien%22,'O''Brien']`), COMMA_EXPECTED);
  // .notIn
  assert.deepEqual(await listed(send, `[%22OBrien%22,%22O'Brien%22]`, 'NotIn'), ['t3', 't4', 't5', 't6', 'w1', 'w2']);
});

const withPairKey = (s) => {
  s.mappings.widget.alternateKeys = [{ name: 'pair_key', attributes: ['code', 'qty'] }];
};
const NOT_VALID = [
  400,
  '0x80060888',
  "The key in the request URI is not valid for resource 'Microsoft.Dynamics.CRM.widget'. Ensure that the names and number of key properties match the declared or alternate key properties for the resource 'Microsoft.Dynamics.CRM.widget'.",
];

test('the parts of a two-part key: either order, a repeated name, a null part and a quoted number', async (t) => {
  const { send } = await keyRulesApi(t, { configure: withPairKey });
  // key.multiPartAlternateKeyRead, .otherOrder
  for (const key of ["code='c-1',qty=1", "qty=1,code='c-1'"])
    assert.equal((await send('GET', `widgets(${key})?$select=name`)).json?.name, 'w1', key);
  // .repeatedPart
  assert.deepEqual(fault(await send('GET', "widgets(code='c-1',code='c-1')?$select=name")), [
    400,
    '0x80060888',
    'Parameter or entity key names must be unique. There is most likely an error in the model.',
  ]);
  // .nullPart, .quotedNumber, .onePart
  for (const key of ["code='c-1',qty=null", "code='c-1',qty='1'", "code='c-1'"])
    assert.deepEqual(fault(await send('GET', `widgets(${key})?$select=name`)), NOT_VALID, key);
  // .missingCombination
  assert.deepEqual(fault(await send('GET', "widgets(code='c-1',qty=2)?$select=name")), [
    404,
    '0x80060891',
    'A record with the specified key values does not exist in widget entity',
  ]);
});
