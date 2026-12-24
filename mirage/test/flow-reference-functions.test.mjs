// @test-kind contract: the examples and rules of Microsoft Learn, "Reference guide to workflow expression functions in Azure Logic Apps and Power Automate", with invented values.
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowDefinition, inspectFlowDefinition, resolveFlowValue } from '../lib/flow-runtime.mjs';
import { fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { stringifyExactJson } from '../lib/exact-numeric.mjs';

const state = (extra) => ({ input: {}, variables: {}, parameters: {}, results: {}, items: [], ...extra });
const value = (expression, extra) => resolveFlowValue('@' + expression, state(extra));
// The computed rows beside the expected ones, as the arguments of one assertion.
const table = (rows) => [rows.map(([expression]) => [expression, value(expression)]), rows];
const invalid = (...expressions) => {
  for (const expression of expressions)
    assert.throws(() => value(expression), { status: 400, code: 'LocalFlowExpression' }, expression);
};
const definition = (actions) => ({ triggers: { manual: { type: 'Request', kind: 'Button' } }, actions });
const decoded = (content) => Buffer.from(content.$content, 'base64').toString('utf8');
const xmlType = 'application/xml;charset=utf-8';

test('string functions find positions and cut texts', () => {
  assert.deepEqual(
    ...table([
      ["indexOf('hello world', 'world')", 6],
      ["indexOf('Hello World', 'WORLD')", 6],
      ["indexOf('hello', 'x')", -1],
      ["lastIndexOf('hello world hello world', 'world')", 18],
      ["lastIndexOf('hello world hello WORLD', 'World')", 18],
      ["lastIndexOf('hello world hello world', '')", 22],
      ["lastIndexOf('', 'a')", -1],
      ["lastIndexOf('', '')", 0],
      ["nthIndexOf('123456789123465789', '1', 1)", 0],
      ["nthIndexOf('123456789123465789', '1', 2)", 9],
      ["nthIndexOf('123456789123465789', '12', 2)", 9],
      ["nthIndexOf('123456789123465789', '6', 4)", -1],
      ["nthIndexOf('123456789123465789', '1', -1)", 9],
      ["slice('Hello World', 2)", 'llo World'],
      ["slice('Hello World', 30)", ''],
      ["slice('Hello World', 10, 2)", ''],
      ["slice('Hello World', 0)", 'Hello World'],
      ["slice('Hello World', 2, 5)", 'llo'],
      ["slice('Hello World', 6, 20)", 'World'],
      ["slice('Hello World', -2)", 'ld'],
      ["slice('Hello World', 3, -1)", 'lo Worl'],
      ["slice('Hello World', 3, 3)", ''],
      ["chunk('abcdefghijklmnopqrstuvwxyz', 10)", ['abcdefghij', 'klmnopqrst', 'uvwxyz']],
    ]),
  );
  invalid("indexOf(null, 'a')", "slice('a', '1')", "chunk('a', 0)", 'chunk(1, 1)');
});

test('collection functions sort, reverse, split and intersect', () => {
  assert.deepEqual(
    ...table([
      [
        'chunk(createArray(1, 2, 3, 4, 5, 6, 7), 5)',
        [
          [1, 2, 3, 4, 5],
          [6, 7],
        ],
      ],
      ['reverse(createArray(0, 1, 2, 3))', [3, 2, 1, 0]],
      ['sort(createArray(2, 1, 0, 3))', [0, 1, 2, 3]],
      ['sort(createArray(10, 9, 1.5))', [1.5, 9, 10]],
      [
        `sort(createArray(json('{"first":"Amalie","last":"Rose"}'), json('{"first":"Elise","last":"Renee"}')), 'last')`,
        [
          { first: 'Elise', last: 'Renee' },
          { first: 'Amalie', last: 'Rose' },
        ],
      ],
      ['intersection(createArray(1, 2, 3), createArray(101, 2, 1, 10), createArray(6, 8, 1, 2))', [1, 2]],
      [`intersection(json('{"a":1,"b":2}'), json('{"b":3,"c":4}'))`, { b: 3 }],
      ["array('hello')", ['hello']],
    ]),
  );
  invalid(
    "reverse('abc')",
    "sort(createArray(1, 'a'))",
    "intersection(createArray(1), 'a')",
    "sort(createArray(1), 'x')",
  );
});

// @test-kind observation: recorded on hosted flows, 2026-12-23, two runs: the property name of sort and what it refuses
test('sort finds its property in any letter case and names what it cannot sort by', () => {
  const rows = (...items) => `json('${JSON.stringify(items)}')`,
    b = { name: 'b' },
    a = { name: 'a' };
  assert.deepEqual(
    ...table([
      ...['NAME', 'Name', 'name'].map((name) => [`sort(${rows(b, a)}, '${name}')`, [a, b]]),
      [`sort(${rows({ NAME: 'b' }, a)}, 'name')`, [a, { NAME: 'b' }]],
      [
        `sort(${rows({ name: 'a', NAME: 'b' }, { name: 'b', NAME: 'a' })}, 'NAME')`,
        [
          { name: 'b', NAME: 'a' },
          { name: 'a', NAME: 'b' },
        ],
      ],
      [
        `sort(${rows({ name: 'b', NAME: 'a' }, { name: 'a', NAME: 'b' })}, 'Name')`,
        [
          { name: 'a', NAME: 'b' },
          { name: 'b', NAME: 'a' },
        ],
      ],
    ]),
  );
  const missing = (name) => `did not find the named sortField '${name}' on one or more objects in the array.`,
    items =
      'expects all elements of the array to be comparable values of the same simple type: String, Integer, Float, Boolean. To sort an array of objects, provide a sortBy property name.',
    mixed =
      'expects the sortBy parameter of an object array to reference a parameter that is the same type for each object in the array.',
    simple =
      'expects the sortBy parameter of an object array to contain a value that is one of the following simple types: String, Integer, Float, Boolean.';
  for (const [expression, text] of [
    [`sort(${rows(b, a)}, 'zzz')`, missing('zzz')],
    [`sort(${rows(b, { x: 1 })}, 'name')`, missing('name')],
    [`sort(${rows({ x: { y: 1 } })}, 'x/y')`, missing('x/y')],
    [`sort(${rows(b, a)})`, items],
    [`sort(${rows(1, 'a', 2)})`, items],
    [`sort(${rows({ k: 1 }, { k: 'a' })}, 'k')`, mixed],
    [`sort(${rows({ k: 'b' }, { k: null })}, 'k')`, mixed],
    [`sort(${rows({ k: 3 }, { k: 1.5 }, { k: 2 })}, 'k')`, mixed],
    [`sort(${rows({ k: null }, { k: null })}, 'k')`, simple],
    [`sort(${rows({ k: { a: 1 } }, { k: { a: 0 } })}, 'k')`, simple],
  ])
    assert.throws(
      () => value(expression),
      {
        code: 'LocalFlowExpression',
        message: `The template language function 'sort' ${text} Please see https://aka.ms/logicexpressions#sort for usage details.`,
      },
      expression,
    );
});

// @test-kind observation: recorded on hosted flows, 2026-12-24, two runs: numbers of both types in a plain array
test('sort takes whole numbers beside others in a plain array', () => {
  assert.deepEqual(
    ...table([
      ["sort(json('[3,1.5,2]'))", [1.5, 2, 3]],
      ["sort(json('[3,1.5]'))", [1.5, 3]],
      ["sort(json('[1,2.0,3,0.5]'))", [0.5, 1, 2, 3]],
      ["sort(json('[null,3,1.5]'))", [null, 1.5, 3]],
      ["sort(createArray(div(7,2),int('1'),float('2')))", [1, 2, 3]],
    ]),
  );
  invalid(`sort(json('[1.5,"a"]'))`);
});

// @test-kind observation: recorded on hosted flows, 2026-12-23, two runs: the order of texts, yes/no values and null in sort
test('sort orders the texts of an array by code unit and the texts of a property by language', () => {
  const sorted = (items) => value(`sort(json('${JSON.stringify(items).replaceAll("'", "''")}'))`),
    byProperty = (items) => {
      const rows = JSON.stringify(items.map((k, n) => ({ k, n }))).replaceAll("'", "''");
      return value(`sort(json('${rows}'), 'k')`).map(({ k }) => k);
    };
  const mixed = ['b', 'A', 'a', 'B', 'é', 'z', '_', '1'];
  assert.deepEqual(sorted(mixed), ['1', 'A', 'B', '_', 'a', 'b', 'z', 'é']);
  assert.deepEqual(sorted(['b', null, 'a']), [null, 'a', 'b']);
  for (const [items, expected] of [
    [mixed, ['_', '1', 'A', 'a', 'b', 'B', 'é', 'z']],
    [
      ['a-b', 'ab', 'a b', 'aa', 'ac', '-ab', "a'b", 'a_b', 'a.b'],
      ['-ab', 'a b', 'a_b', 'a-b', 'a.b', "a'b", 'aa', 'ab', 'ac'],
    ],
    [
      ['a10', 'a2', 'a1', '10', '2', '1', '', ' ', '_', '-', '~', '!', '#', '@', '$'],
      ['', ' ', '_', '-', '!', '@', '#', '~', '$', '1', '10', '2', 'a1', 'a10', 'a2'],
    ],
    [
      ['co-op', 'coop', 'co op', 'CO-OP', 'con'],
      ['co op', 'co-op', 'CO-OP', 'con', 'coop'],
    ],
    [
      ['z', 'é', 'e', 'f', 'É', 'E', 'å', 'ö', 'æ', 'ae', 'ad', 'af', 'ß', 'ss', 'st', 'sr'],
      ['å', 'ad', 'ae', 'æ', 'af', 'e', 'E', 'é', 'É', 'f', 'ö', 'sr', 'ss', 'ß', 'st', 'z'],
    ],
    [
      ['resume', 'résumé', 'Resume', 'Résumé', 'resumes'],
      ['resume', 'Resume', 'résumé', 'Résumé', 'resumes'],
    ],
    [
      ['i', 'I', 'ı', 'İ', 'j', 'h'],
      ['h', 'i', 'I', 'İ', 'ı', 'j'],
    ],
    [
      [true, false, true],
      [false, true, true],
    ],
  ])
    assert.deepEqual(byProperty(items), expected);
  assert.deepEqual(
    ...table([
      ["less('a', 'B')", true],
      ["less('B', 'a')", false],
      ["greater('é', 'z')", false],
      ["equals('a', 'A')", false],
    ]),
  );
});

test('object functions add, set, remove and merge properties', () => {
  const person = `json('{"firstName":"Sophia","surName":"Owen"}')`,
    customer = `json('{"customerName":{"firstName":"Sophia","surName":"Owen"}}')`;
  assert.deepEqual(
    ...table([
      [`addProperty(${person}, 'middleName', 'Anne')`, { firstName: 'Sophia', surName: 'Owen', middleName: 'Anne' }],
      [
        `setProperty(${customer}, 'customerName', addProperty(${customer}['customerName'], 'middleName', 'Anne'))`,
        { customerName: { firstName: 'Sophia', surName: 'Owen', middleName: 'Anne' } },
      ],
      [`setProperty(${person}, 'surName', 'Hartnett')`, { firstName: 'Sophia', surName: 'Hartnett' }],
      [`removeProperty(${person}, 'surName')`, { firstName: 'Sophia' }],
      [`removeProperty(${person}, 'absent')`, { firstName: 'Sophia', surName: 'Owen' }],
      [
        `mergeObjects(json('{"name":"Alice","address":{"city":"Seattle"}}'), json('{"address":{"country":"USA"}}'))`,
        { name: 'Alice', address: { city: 'Seattle', country: 'USA' } },
      ],
      [`mergeObjects(json('{"Tags":[1,2,3]}'), json('{"tags":[9]}'))`, { Tags: [9, 2, 3] }],
      ['strongEquals(1, 1.0)', true],
      ["strongEquals('a', 'a', 'b')", false],
    ]),
  );
  invalid(`addProperty(${person}, 'surName', 'x')`, "strongEquals(1, '1')", "setProperty('a', 'b', 1)");
  invalid(`setProperty(${person}, '__proto__', 1)`, `mergeObjects(json('{}'), json('{"__proto__":{"x":1}}'))`);
});

test('number functions convert, compare and format', () => {
  assert.deepEqual(
    ...table([
      ['bool(1)', true],
      ['bool(0)', false],
      ['bool(-1)', true],
      ["bool('true')", true],
      ["bool('false')", false],
      ["float('10,000.333')", 10000.333],
      ["float('10.000,333', 'de-DE')", 10000.333],
      ["float('12,3,4,5678')", 12345678],
      ["float('1234567,8+')", 12345678],
      ["float('12345,6,78,-')", -12345678],
      ["float('-12,345,678,')", -12345678],
      ["float('12345678.-')", -12345678],
      ["float('.12345678')", 0.12345678],
      ["isFloat('10,000.00')", true],
      ["isFloat('10.000,00', 'de-DE')", true],
      ["isFloat('ten')", false],
      ["isInt('10')", true],
      ["isInt('10.5')", false],
      ['max(1, 2, 3)', 3],
      ['max(createArray(1, 2, 3))', 3],
      ['min(1, 2, 3)', 1],
      ['min(createArray(1, 2, 3))', 1],
      ['pow(2, 10)', 1024],
      ['range(1, 4)', [1, 2, 3, 4]],
      ["formatNumber(1234567890, '#,##0.00', 'en-US')", '1,234,567,890.00'],
      ["formatNumber(1234567890, '#,##0.00', 'is-IS')", '1.234.567.890,00'],
      ["formatNumber(17.35, 'C2')", '$17.35'],
      ["formatNumber(17.35, 'C2', 'is-IS')", '17,35 kr'],
      ["formatNumber(42, 'D5')", '00042'],
      ["formatNumber(255, 'X')", 'FF'],
    ]),
  );
  invalid("float('0x10')", "float('')", "float('1', 'xx-invented')", "formatNumber(1.5, 'D5')", "bool('maybe')");
  invalid('range(1, 100001)', 'range(1, 0)', 'range(2147483647, 1)', "max(1, 'a')");
});

test('decimal keeps the digits of its text through arithmetic and string', () => {
  assert.deepEqual(
    ...table([
      ["string(decimal('1.2345678912312131'))", '1.2345678912312131'],
      ["string(add(decimal('1.2345678912312131'), decimal('1.2345678912312131')))", '2.4691357824624262'],
      ["string(add(decimal('0.1'), decimal('0.2')))", '0.3'],
      ["string(div(decimal('5'), 2))", '2.5'],
      ["string(sub(decimal('1.5'), 0.1))", '1.4'],
      ["string(mod(decimal('-5.5'), 2))", '-1.5'],
      ["string(mul(add(decimal('0.1'), decimal('0.2')), 3))", '0.9'],
      ["string(div(decimal('1'), 3))", '0.3333333333333333333333333333'],
    ]),
  );
  invalid("mul(decimal('79228162514264337593543950335'), 2)", "div(decimal('1'), 0)");
});

test('a decimal that is used as a number is a float', () => {
  const number = '1.2345678912312131';
  for (const [expression, expected] of [
    [`decimal('${number}')`, '1.234567891231213'],
    [`add(decimal('${number}'), decimal('${number}'))`, '2.469135782462426'],
    [`createArray(decimal('${number}'), '${number}')`, `[1.234567891231213,"${number}"]`],
  ])
    assert.equal(stringifyExactJson(value(expression)), expected, expression);
});

test('the examples of the functions that take plain values', () => {
  assert.deepEqual(
    ...table([
      ['equals(true, 1)', true],
      ["equals('abc', 'abcd')", false],
      ['div(11, 5)', 2],
      ['div(11, 5.0)', 2.2],
      ['div(11.0, 5)', 2.2],
      ['mod(-5, 2)', -1],
      ['mod(4, -3)', 1],
      ['mul(1.5, 2)', 3],
      ['sub(10.3, .3)', 10],
      ["less('banana', 'apple')", false],
      ["lessOrEquals('apply', 'apple')", false],
      ["coalesce(null, 'hello', 'world')", 'hello'],
      ["substring('hello world', 6, 5)", 'world'],
      ["subtractFromTime('2018-01-02T00:00:00Z', 1, 'Day')", '2018-01-01T00:00:00.0000000Z'],
      ["startOfHour('2018-03-15T13:30:30Z')", '2018-03-15T13:00:00.0000000Z'],
      ["startOfMonth('2018-03-15T13:30:30Z', 'yyyy-MM-dd')", '2018-03-01'],
      ["dayOfYear('2018-03-15T13:27:36Z')", 74],
      ['union(createArray(1, 2, 3), createArray(1, 2, 10, 101))', [1, 2, 3, 10, 101]],
    ]),
  );
  const clock = fixedClock(Date.parse('2025-09-25T05:18:31.338Z'));
  for (const [format, expected] of [
    ['u', '2025-09-25 05:18:31Z'],
    ['U', 'Thursday, September 25, 2025 5:18:31 AM'],
    ['d', '9/25/2025'],
    ['D', 'Thursday, September 25, 2025'],
    ['t', '5:18 AM'],
    ['T', '5:18:31 AM'],
    ['y', 'September 2025'],
    ['yyyy', '2025'],
    ['ddd, d MMM yyyy', 'Thu, 25 Sep 2025'],
  ])
    assert.equal(value(`utcNow('${format}')`, { clock }), expected, format);
});

test('rand answers integers from the first number up to, not including, the second', () => {
  const ids = sequentialIds(),
    seen = new Set(Array.from({ length: 200 }, () => value('rand(1, 5)', { ids })));
  assert.deepEqual([...seen].sort(), [1, 2, 3, 4]);
  invalid('rand(5, 1)', "rand('1', 5)");
});

test('conversion functions encode and decode texts and binary content', () => {
  const binary = (type, text) => ({ '$content-type': type, $content: Buffer.from(text).toString('base64') }),
    dataUri = 'data:text/plain;charset=utf-8;base64,aGVsbG8=';
  assert.deepEqual(
    ...table([
      ["base64('hello')", 'aGVsbG8='],
      ["encodeBase64('hello')", 'aGVsbG8='],
      ["base64ToString('aGVsbG8=')", 'hello'],
      ["base64ToBinary('aGVsbG8=')", binary('application/octet-stream', 'hello')],
      ["base64ToJson('eyJuYW1lIjoiQWxpY2UifQ==')", { name: 'Alice' }],
      ["binary('hello')", binary('application/octet-stream', 'hello')],
      ["dataUri('hello')", dataUri],
      [`dataUriToBinary('${dataUri}')`, binary('text/plain;charset=utf-8', 'hello')],
      [`decodeDataUri('${dataUri}')`, binary('text/plain;charset=utf-8', 'hello')],
      [`dataUriToString('${dataUri}')`, 'hello'],
      ["uriComponentToBinary('https%3A%2F%2Fcontoso.com')", binary('application/octet-stream', 'https://contoso.com')],
      ["encodeXmlName('data/value')", 'data_x002F_value'],
      ["decodeXmlName('data_x002F_value')", 'data/value'],
      ["encodeXmlValue('<value>')", '&lt;value&gt;'],
      ["decodeXmlValue('&lt;value&gt;')", '<value>'],
      ['trimByteOrderMark(null)', ''],
      ["trimByteOrderMark('text')", 'text'],
      ["base64(binary('hello'))", 'aGVsbG8='],
      ["parse('[1, 2, 3]')", [1, 2, 3]],
    ]),
  );
  invalid("base64ToBinary('INVALID!')", "dataUriToString('hello')", 'base64(null)');
});

test('URI functions read the parts of a URI', () => {
  const uri = "'https://www.contoso.com/catalog/shownew.htm?date=today'";
  assert.deepEqual(
    ...table([
      ["uriHost('https://www.localhost.com:8080')", 'www.localhost.com'],
      [`uriPath(${uri})`, '/catalog/shownew.htm'],
      ["uriPath('https://www.contoso.com')", '/'],
      [`uriPathAndQuery(${uri})`, '/catalog/shownew.htm?date=today'],
      ["uriPort('https://www.localhost:8080')", 8080],
      [`uriPort(${uri})`, 443],
      [`uriQuery(${uri})`, '?date=today'],
      [`uriScheme(${uri})`, 'https'],
    ]),
  );
  invalid("uriHost('/catalog')");
});

test('date functions convert between Windows time zones', () => {
  assert.deepEqual(
    ...table([
      ["convertFromUtc('2018-01-01T08:00:00.0000000Z', 'Pacific Standard Time')", '2018-01-01T00:00:00.0000000'],
      ["convertFromUtc('2018-01-01T08:00:00.0000000Z', 'Pacific Standard Time', 'D')", 'Monday, January 1, 2018'],
      [
        "convertTimeZone('2018-01-01T08:00:00.0000000Z', 'UTC', 'Pacific Standard Time')",
        '2018-01-01T00:00:00.0000000',
      ],
      [
        "convertTimeZone('2018-01-01T08:00:00.0000000Z', 'UTC', 'Pacific Standard Time', 'D')",
        'Monday, January 1, 2018',
      ],
      ["convertToUtc('01/01/2018 00:00:00', 'Pacific Standard Time')", '2018-01-01T08:00:00.0000000Z'],
      ["convertToUtc('01/01/2018 00:00:00', 'Pacific Standard Time', 'D')", 'Monday, January 1, 2018'],
      ["convertToUtc('2026-07-01T00:00:00', 'W. Europe Standard Time')", '2026-06-30T22:00:00.0000000Z'],
      ["convertToUtc('2026-07-01T00:00:00', 'W Europe Standard Time')", '2026-06-30T22:00:00.0000000Z'],
    ]),
  );
  invalid("convertFromUtc('2018-01-01T08:00:00Z', 'Invented Standard Time')");
});

// @test-kind observation: recorded on hosted flows, 2026-12-23, two runs: local times around the clock changes of four time zones
test('a time that a clock change skips or repeats fails, and the times around it convert', () => {
  const europe = 'W. Europe Standard Time';
  assert.deepEqual(
    ...table([
      [`convertToUtc('2026-03-29T01:59:59', '${europe}')`, '2026-03-29T00:59:59.0000000Z'],
      [`convertToUtc('2026-03-29T03:00:00', '${europe}')`, '2026-03-29T01:00:00.0000000Z'],
      [`convertToUtc('2026-10-25T01:59:59', '${europe}')`, '2026-10-24T23:59:59.0000000Z'],
      [`convertToUtc('2026-10-25T03:00:00', '${europe}')`, '2026-10-25T02:00:00.0000000Z'],
      [`convertFromUtc('2026-10-25T00:30:00Z', '${europe}')`, '2026-10-25T02:30:00.0000000'],
      [`convertFromUtc('2026-10-25T01:30:00Z', '${europe}')`, '2026-10-25T02:30:00.0000000'],
    ]),
  );
  for (const [zone, ...times] of [
    [europe, '2026-03-29T02:00:00', '2026-03-29T02:30:00', '2026-10-25T02:00:00', '2026-10-25T02:30:00'],
    ['Pacific Standard Time', '2026-03-08T02:30:00', '2026-11-01T01:30:00'],
    ['AUS Eastern Standard Time', '2026-10-04T02:30:00', '2026-04-05T02:30:00'],
    ['GMT Standard Time', '2026-03-29T01:30:00', '2026-10-25T01:30:00'],
    ['Europe/Berlin', '2026-03-29T02:30:00', '2026-10-25T02:30:00'],
  ])
    for (const time of times)
      for (const [name, rest] of [
        ['convertToUtc', ''],
        ['convertToUtc', ", 'yyyy-MM-dd HH:mm'"],
        ['convertTimeZone', ", 'UTC'"],
        ['convertTimeZone', ", 'Pacific Standard Time'"],
      ])
        assert.throws(() => value(`${name}('${time}', '${zone}'${rest})`), {
          code: 'LocalFlowExpression',
          message: `The template language function '${name}' was given a timestamp '${time}.0000000' that was invalid or ambiguous in the source time zone '${zone === 'Europe/Berlin' ? europe : zone}'.`,
        });
  assert.throws(() => value("convertToUtc('2026-07-01T12:00:00', 'Nowhere Standard Time')"), {
    message:
      "In the template language function 'convertToUtc', the value provided for the time zone id 'Nowhere Standard Time' was not valid. ",
  });
});

// @test-kind observation: recorded on hosted flows, 2026-12-24, two runs: the time zone names that convertToUtc and convertFromUtc take and refuse
test('a time zone is a Windows or IANA name in any letter case, UTC or GMT, and no other name of UTC or an offset', () => {
  const at = '2026-07-01T12:00:00',
    clock = (expression) => value(expression).slice(11, 16);
  for (const [zone, utc, local] of [
    ...['UTC', 'utc', 'Etc/UTC', 'GMT', 'Etc/GMT', 'Greenwich Standard Time'].map((name) => [name, '12:00', '12:00']),
    ['GMT Standard Time', '11:00', '13:00'],
    ['w. europe standard time', '10:00', '14:00'],
    ['europe/berlin', '10:00', '14:00'],
    ['Asia/Kolkata', '06:30', '17:30'],
    ['India Standard Time', '06:30', '17:30'],
  ]) {
    assert.equal(clock(`convertToUtc('${at}', '${zone}')`), utc, zone);
    assert.equal(clock(`convertFromUtc('${at}', '${zone}')`), local, zone);
  }
  assert.equal(value(`convertToUtc('${at}', 'UTC')`), at + '.0000000Z');
  assert.equal(value(`convertFromUtc('${at}', 'UTC')`), at + '.0000000');
  for (const zone of [
    'Coordinated Universal Time',
    'Coordinated Universal Time ',
    '(UTC) Coordinated Universal Time',
    'Z',
    '+01:00',
    'CET',
    'W. Europe Daylight Time',
    '',
  ])
    for (const [name, rest] of [
      ['convertToUtc', ''],
      ['convertFromUtc', ''],
      ['convertTimeZone', ", 'UTC'"],
    ])
      assert.throws(() => value(`${name}('${at}', '${zone}'${rest})`), {
        code: 'LocalFlowExpression',
        message: `In the template language function '${name}', the value provided for the time zone id '${zone}' was not valid. `,
      });
});

test('date functions read and write locales, and keep a timestamp without a zone without one', () => {
  assert.deepEqual(
    ...table([
      ["formatDateTime('03/15/2018')", '2018-03-15T00:00:00.0000000'],
      ["formatDateTime('03/15/2018 12:00:00', 'yyyy-MM-ddTHH:mm:ss')", '2018-03-15T12:00:00'],
      ["formatDateTime('01/31/2016', 'dddd MMMM d')", 'Sunday January 31'],
      ["formatDateTime('01/31/2016', 'dddd MMMM d', 'fr-fr')", 'dimanche janvier 31'],
      ["formatDateTime('01/31/2016', 'dddd MMMM d', 'fr-FR')", 'dimanche janvier 31'],
      ["formatDateTime('01/31/2016', 'dddd MMMM d', 'es-es')", 'domingo enero 31'],
      ["parseDateTime('20/10/2014', 'fr-fr')", '2014-10-20T00:00:00.0000000'],
      ["parseDateTime('20 octobre 2010', 'fr-FR')", '2010-10-20T00:00:00.0000000'],
      ["parseDateTime('martes 20 octubre 2020', 'es-es')", '2020-10-20T00:00:00.0000000'],
      ["parseDateTime('martes, 20 de octubre de 2020', 'es-es')", '2020-10-20T00:00:00.0000000'],
      ["parseDateTime('21052019', 'fr-fr', 'ddMMyyyy')", '2019-05-21T00:00:00.0000000'],
      ["parseDateTime('20190521', 'fr-fr', 'yyyyMMdd')", '2019-05-21T00:00:00.0000000'],
      [String.raw`parseDateTime('10/20/2014 15h', 'en-US', 'MM/dd/yyyy HH\h')`, '2014-10-20T15:00:00.0000000'],
      ["parseDateTime('2014-10-20T15:00:00Z')", '2014-10-20T15:00:00.0000000Z'],
    ]),
  );
  invalid(
    "formatDateTime('2018-03-15', 'D', 'xx-invented')",
    "parseDateTime('31/02/2014', 'fr-fr')",
    "parseDateTime('lundi 20 octobre 2010', 'fr-fr')",
    "parseDateTime('2019', 'fr-fr', 'yyyyMMdd')",
  );
});

test('dateDifference and formatTimeSpan write time spans', () => {
  assert.deepEqual(
    ...table([
      ["dateDifference('2015-02-08', '2018-07-30')", '1268.00:00:00'],
      ["dateDifference('2018-07-30T00:00:00Z', '2018-07-29T22:30:00.5Z')", '-01:29:59.5000000'],
      ["formatTimeSpan('4.20:00:00', '%d')", '4'],
      ["formatTimeSpan('1:00:00.11', 'g', 'de-DE')", '1:00:00,11'],
      [String.raw`formatTimeSpan('1.02:03:04.5', 'd\.hh\:mm\:ss\.fff')`, '1.02:03:04.500'],
      ["formatTimeSpan('23:00:00', 'c')", '23:00:00'],
      ["formatTimeSpan('1:02:03:04', 'g')", '1:2:03:04'],
      ["formatTimeSpan('1.02:03:04', 'G')", '1:02:03:04.0000000'],
    ]),
  );
  invalid("formatTimeSpan('1.25:00:00', 'c')", "formatTimeSpan('1:00', 'hh:mm')");
});

test('getFutureTime and getPastTime count from the current time', () => {
  const at = (time) => ({ clock: fixedClock(Date.parse(time)) });
  const future = (expression) => value(expression, at('2018-03-01T00:00:00Z')),
    past = (expression) => value(expression, at('2018-02-01T00:00:00Z'));
  assert.equal(future("getFutureTime(5, 'Day')"), '2018-03-06T00:00:00.0000000Z');
  assert.equal(future("getFutureTime(5, 'Day', 'D')"), 'Tuesday, March 6, 2018');
  assert.equal(past("getPastTime(5, 'Day')"), '2018-01-27T00:00:00.0000000Z');
  assert.equal(past("getPastTime(5, 'Day', 'D')"), 'Saturday, January 27, 2018');
});

test('xml converts a text or an object, and json converts XML back', () => {
  const xml = (expression) => {
    const answer = value(expression);
    assert.equal(answer['$content-type'], xmlType);
    return decoded(answer);
  };
  assert.equal(xml("xml('<name>Sophia Owen</name>')"), '<name>Sophia Owen</name>');
  assert.equal(xml(`xml(json('{ "name": "Sophia Owen" }'))`), '<name>Sophia Owen</name>');
  assert.equal(
    xml(`xml(json('{"person": {"name": "Sophia Owen", "city": "Seattle"}}'))`),
    '<person><name>Sophia Owen</name><city>Seattle</city></person>',
  );
  assert.equal(
    xml(
      `xml(addProperty(json('{}'), 'root', addProperty(json('{}'), 'array', json('[{"ID":1,"Name":"James"},{"ID":2,"Name":"John"}]'))))`,
    ),
    '<root><array><ID>1</ID><Name>James</Name></array><array><ID>2</ID><Name>John</Name></array></root>',
  );
  assert.equal(
    xml("xml(trimByteOrderMark(concat(uriComponentToString('%EF%BB%BF'), '<produce><item>02</item></produce>')))"),
    '<produce><item>02</item></produce>',
  );
  const person = (id, name) => `<person id="${id}"> <name>${name}</name> <occupation>Engineer</occupation> </person>`,
    document = (...people) => `json(xml('<?xml version="1.0"?> <root> ${people.join(' ')} </root>'))`,
    object = (id, name) => ({ '@id': id, name, occupation: 'Engineer' });
  assert.deepEqual(
    ...table([
      [
        document(person(1, 'Sophia Owen')),
        { '?xml': { '@version': '1.0' }, root: { person: object('1', 'Sophia Owen') } },
      ],
      [
        document(person(1, 'Sophia Owen'), person(2, 'John Doe')),
        { '?xml': { '@version': '1.0' }, root: { person: [object('1', 'Sophia Owen'), object('2', 'John Doe')] } },
      ],
    ]),
  );
  invalid(
    `xml(json('[1]'))`,
    `xml(json('{"a":1,"b":2}'))`,
    `xml(json('{"a":[1,2]}'))`,
    "xml('text')",
    "xml('<a><b></a>')",
  );
});

// @test-kind contract+security: a document cannot declare entities, nest without bound or run an expression without bound.
test('xml refuses a DTD and unbounded nesting, and xpath stops an expression that visits too many nodes', () => {
  invalid(`xml('<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>')`, "xml('<a>&x;</a>')");
  const parameters = {
    deep: '<a>'.repeat(300) + '</a>'.repeat(300),
    wide: '<a>' + '<b><c/></b>'.repeat(2000) + '</a>',
  };
  assert.throws(() => value("xml(parameters('deep'))", { parameters }), /nests more than 256 elements/);
  assert.throws(
    () => value("xpath(parameters('wide'), 'count(//*[count(//*) > 1])')", { parameters }),
    /visits too many nodes/,
  );
});

test('xpath answers the matching nodes and values', () => {
  const item = (name, attributes, count) =>
      `<item><name${attributes}>${name}</name><type>apple</type><count>${count}</count></item>`,
    items = (first = '', second = '') =>
      `<?xml version="1.0"?>\n<produce>\n ${item('Gala', first, 20)}\n ${item('Honeycrisp', second, 10)}\n</produce>`,
    file = '<?xml version="1.0"?><file xmlns="https://contoso.com"><location>Paris</location></file>',
    run = (xml, path) =>
      value(`xpath(xml(parameters('items')), '${path.replaceAll("'", "''")}')`, { parameters: { items: xml } }),
    texts = (xml, path) => run(xml, path).map((node) => (typeof node === 'string' ? node : decoded(node)));
  assert.deepEqual(run(items(), '/produce/item/name/text()'), ['Gala', 'Honeycrisp']);
  assert.deepEqual(texts(items(" expired='true'", " expired='false'"), '//name[@expired]'), [
    '<name expired="true">Gala</name>',
    '<name expired="false">Honeycrisp</name>',
  ]);
  assert.deepEqual(texts(items(" expired='true'"), "//name[@expired = 'true']"), ['<name expired="true">Gala</name>']);
  assert.deepEqual(texts(items(" price='12'", " price='40'"), '//name[@price>35]/text()'), ['Honeycrisp']);
  assert.equal(run(items(), 'sum(/produce/item/count)'), 30);
  for (const path of [
    '/*[name()="file"]/*[name()="location"]',
    '/*[local-name()="file" and namespace-uri()="https://contoso.com"]/*[local-name()="location"]',
  ])
    assert.deepEqual(texts(file, path), ['<location xmlns="https://contoso.com">Paris</location>']);
  assert.equal(run(file, 'string(/*[name()="file"]/*[name()="location"])'), 'Paris');
});

// @test-kind contract: XML 1.0 (W3C recommendation), 4.3.3: a byte order mark is an encoding signature, no part of the document.
test('XML content that starts with a byte order mark is read', () => {
  const input = { '$content-type': 'application/xml', $content: Buffer.from('\ufeff<a>1</a>').toString('base64') };
  assert.equal(decoded(value('xml(triggerBody())', { input })), '<a>1</a>');
  assert.deepEqual(value('json(triggerBody())', { input }), { a: '1' });
  assert.equal(value("xpath(triggerBody(), 'string(/a)')", { input }), '1');
});

// @test-kind contract: XPath 1.0 (W3C recommendation), sections 2 to 4: axes, abbreviations, predicates, comparisons and core functions.
test('xpath follows XPath 1.0', () => {
  const xml = '<r><a n="1">x</a><a n="2">y<b/></a><!--c--><c>3</c><c>4</c></r>',
    run = (path) => value(`xpath('${xml}', '${path.replaceAll("'", "''")}')`);
  for (const [path, expected] of [
    ['count(/r/*)', 4],
    ['count(//node())', 11],
    ['string(/r/a[2])', 'y'],
    ['string(/r/a[last()]/@n)', '2'],
    ['string((//a | //c)[3])', '3'],
    ['string(//b/ancestor::a/@n)', '2'],
    ['string(/r/c[1]/preceding-sibling::*[1]/@n)', '2'],
    ['count(//b/following::*)', 2],
    ['count(/r/c[2]/preceding::*)', 4],
    ['name(//b/..)', 'a'],
    ['/r/c = 4', true],
    ['/r/c > 4', false],
    ['not(//missing)', true],
    ['2 + 3 * 4 - 6 div 2', 11],
    ['-(5 mod 3)', -2],
    ["concat(substring('12345', 2, 3), substring-before('a-b', '-'), substring-after('a-b', '-'))", '234ab'],
    ["translate('bar', 'abc', 'AB')", 'BAr'],
    ["normalize-space('  a   b ')", 'a b'],
    ["starts-with('abc', 'ab') and contains('abc', 'c')", true],
    ['round(2.5) + floor(1.9) + ceiling(1.1)', 6],
    ["string-length('abcd')", 4],
    ['count(//comment())', 1],
    ["boolean('')", false],
    ['string(1 div 4)', '0.25'],
  ])
    assert.deepEqual(run(path), expected, path);
  for (const path of ['', '/r/[', 'x:a', '$v', 'unknown()', "'open", 'a b', 'namespace::x', 'count(1)'])
    assert.throws(() => run(path), { status: 400, code: 'LocalFlowExpression' }, path);
});

test('iterationIndexes counts the iterations of an enclosing Until loop, and trigger gives the trigger outputs', async () => {
  const answer = await executeFlowDefinition({
    definition: definition({
      Seen: {
        type: 'InitializeVariable',
        runAfter: {},
        inputs: { variables: [{ name: 'seen', type: 'array', value: [] }] },
      },
      Loop: {
        type: 'Until',
        runAfter: { Seen: ['Succeeded'] },
        // The condition cannot read the index of its own loop (recorded on hosted flows, 2026-12-24, two runs).
        expression: '@equals(1, 2)',
        limit: { count: 3, timeout: 'PT1H' },
        actions: {
          Each: {
            type: 'Foreach',
            runAfter: {},
            foreach: '@createArray(1)',
            actions: {
              Note: {
                type: 'AppendToArrayVariable',
                runAfter: {},
                inputs: { name: 'seen', value: "@iterationIndexes('Loop')" },
              },
            },
          },
        },
      },
      Result: {
        type: 'Compose',
        runAfter: { Loop: ['Succeeded'] },
        inputs: { seen: "@variables('seen')", trigger: '@trigger().outputs.body' },
      },
    }),
    input: { x_name: 'invented' },
    context: { background: true },
  });
  assert.deepEqual(answer.actions.Result.outputs, { seen: [0, 1, 2], trigger: { x_name: 'invented' } });
  invalid("iterationIndexes('Loop')");
});

test('trigger form data and parts read a form that started the flow', () => {
  const input = {
    '$content-type': 'application/x-www-form-urlencoded',
    $content: Buffer.from('feedUrl=https%3A%2F%2Fexample.test').toString('base64'),
    $formdata: [{ key: 'feedUrl', value: 'https://example.test' }],
  };
  assert.equal(value("triggerFormDataValue('feedUrl')", { input }), 'https://example.test');
  assert.deepEqual(value("triggerFormDataMultiValues('feedUrl')", { input }), ['https://example.test']);
  const part = { '$content-type': 'text/plain', $content: 'YQ==' };
  assert.deepEqual(value('triggerMultipartBody(0)', { input: { $multipart: [{ headers: {}, body: part }] } }), part);
});

// In the inputs of an action they fail the action (recorded on hosted flows, 2026-12-24, two runs: flow-action-functions.test.mjs).
test('a function without a meaning in a local run is refused with its reason outside the inputs of an action', () => {
  for (const [expression, reason] of [
    ['action()', /Unsupported local flow function: action\. .*not kept locally/],
    ['listCallbackUrl()', /Unsupported local flow function: listCallbackUrl\. .*no callback URL/],
    ["appsetting('x')", /Unsupported local flow function: appsetting\. .*Standard logic app/],
  ])
    for (const action of [
      { type: 'Switch', expression: '@' + expression, cases: {} },
      { type: 'Until', expression: `@equals(${expression}, 1)`, limit: { count: 1 }, actions: {} },
      { type: 'OpenApiConnectionWebhook', inputs: { parameters: { url: '@' + expression } } },
    ]) {
      const contract = inspectFlowDefinition(definition({ Use: { runAfter: {}, ...action } }));
      assert.equal(contract.supported, false);
      assert.match(contract.errors.join(), reason);
    }
});
