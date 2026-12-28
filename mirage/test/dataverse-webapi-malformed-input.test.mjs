// @test-kind observation: each answer follows the live Dataverse Web API answer recorded on 2026-12-17 for the same shape of request; invented x_ schema over loopback, not replay cases
// Inputs the Dataverse Web API refuses with an answer of its own: part of a definition without its key, a bind link that is
// no URL, a FetchXML filter with another element, SQL joins and aggregates it does not translate, and typed JSON values.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ITEM, start } from './dataverse-b3-fixture.mjs';
import { ID, specimenApi } from './support/specimen-api.mjs';
import { sqlToFetchXml } from '../lib/dataverse-sql-query.mjs';
import { ConversionFault, convertScalar } from '../lib/dataverse-primitive-reader.mjs';

const errorOf = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
const SYNTAX = [400, '0x80060888', 'Bad Request - Error in query syntax.'];

test('a part of a definition needs the key of the definition', async (t) => {
  const { send } = await start(t);
  for (const path of [
    'EntityDefinitions/Attributes',
    'EntityDefinitions/DisplayName',
    'EntityDefinitions/Nope',
    'EntityDefinitions/nope(1)',
    'EntityDefinitions/Attributes/$count',
    'EntityDefinitions()/Attributes',
    'GlobalOptionSetDefinitions/Options',
    'RelationshipDefinitions/SchemaName',
  ]) {
    const answer = await send('GET', path);
    assert.deepEqual(errorOf(answer), SYNTAX, path);
    assert.equal(answer.headers.get('x-content-type-options'), null, path);
  }
  assert.equal((await send('GET', 'EntityDefinitions/$count')).status, 200);
  for (const set of ['EntityDefinitions', 'RelationshipDefinitions', 'x_items'])
    assert.deepEqual(errorOf(await send('GET', `${set}/$nope`)), [
      400,
      '0x80060888',
      `The request URI is not valid. Since the segment '${set}' refers to a collection, this must be the last segment in the request URI or it must be followed by an function or action that can be bound to it otherwise all intermediate segments must refer to a single resource.`,
    ]);
});

test('a bind link with a stray percent sign is refused where its reader stops', async (t) => {
  const { send } = await start(t);
  const segment = (text) =>
    `URL was not parsed due to an ODataUnrecognizedPathException. Resource not found for the segment '${text}' provided in the URL.`;
  for (const [link, message] of [
    ['x_items(%zz)', "Syntax error: character '%' is not valid at position 1 in '(%zz)'."],
    [
      'x_items(00000000-0000-4000-8000-00000000000%zz)',
      "')' or ',' expected at position 9 in '(00000000-0000-4000-8000-00000000000%zz)'.",
    ],
    ...Object.entries({
      '1%zz': "Syntax error: character '%' is not valid at position 2",
      '12-%zz': "')' or ',' expected at position 3",
      'ca3f3be0-5ba2-4608-9%zz': "')' or ',' expected at position 9",
      '1a%zz': "')' or ',' expected at position 2",
      'a b%zz': "')' or ',' expected at position 3",
      '1 %zz': "Syntax error: character '%' is not valid at position 3",
      '-1.5%zz': "Syntax error: character '%' is not valid at position 5",
      "a='x'%zz": "Syntax error: character '%' is not valid at position 6",
      "'a%zz": 'There is an unterminated string literal at position 7',
    }).map(([key, message]) => [`x_items(${key})`, `${message} in '(${key})'.`]),
    ['x_items({%zz)', 'Found an unbalanced bracket expression.'],
    [`x_items(${ITEM})/%zz`, segment('%zz')],
    [`x_items(${ITEM})/nope/x`, segment('nope')],
    [
      `x_items(${ITEM})/x_name`,
      `The supplied reference link -- x_items(${ITEM})/x_name -- is invalid. Expecting a reference link of the form /entityset(key).`,
    ],
    [`%zz(${ITEM})`, segment('%zz')],
    ['x_items%zz', segment('x_items%zz')],
  ])
    assert.deepEqual(
      errorOf(await send('POST', 'x_items', { x_name: 'n', 'x_parent@odata.bind': link })),
      [400, '0x80060888', message],
      link,
    );
});

test('a FetchXML filter holds conditions, filters and links only', async (t) => {
  const { send } = await start(t);
  // A value is redacted in an attribute and below the quoted element, not in the element itself.
  for (const [child, quoted = child] of [
    ['<attribute name="x_name" />'],
    ['<order attribute="x_name" />'],
    ['<foo entityname="x_child" />'],
    ['<value a="1">1</value>'],
    ['<foo value="1" />', '<foo value="redacted" />'],
    ['<foo><value>1</value></foo>', '<foo><value>redacted</value></foo>'],
  ]) {
    const name = /\w+/.exec(child)[0];
    const xml = `<fetch><entity name="x_item"><attribute name="x_name"/><filter>${child}</filter></entity></fetch>`;
    assert.deepEqual(errorOf(await send('GET', `x_items?fetchXml=${encodeURIComponent(xml)}`)), [
      400,
      '0x8004111c',
      `Invalid Child Node. There can only be condition and filter nodes. NodeName = ${name} NodeXml = ${quoted}`,
    ]);
  }
});

test('a hierarchy operator converts its operand first, and a null operand has nothing to convert', async (t) => {
  const { send } = await start(t);
  const ask = async (value) =>
    errorOf(
      await send('GET', `x_items?$filter=Microsoft.Dynamics.CRM.Under(PropertyName='ownerid',PropertyValue=${value})`),
    );
  assert.deepEqual(await ask('null'), [
    400,
    '0x80040203',
    'The attribute passed for the hierarchy ConditionOperator : ownerid is NOT a primary key.',
  ]);
  assert.match((await ask("'x'"))[2], /Guid should contain 32 digits/);
});

test('a paged order by a link of the root table sorts by the root, however many links have that table', async (t) => {
  const { send } = await start(t);
  const link = (alias) => `<link-entity name="x_item" from="x_itemid" to="x_itemid" alias="${alias}"/>`;
  const ask = (entityname, links) => {
    const xml = `<fetch><entity name="x_item"><attribute name="x_name"/><order entityname="${entityname}" attribute="x_name"/>${links}</entity></fetch>`;
    return send('GET', `x_items?fetchXml=${encodeURIComponent(xml)}`, undefined, { Prefer: 'odata.maxpagesize=5' });
  };
  assert.equal((await ask('c', link('c') + link('d'))).status, 200);
  assert.deepEqual(errorOf(await ask('zz', link('c') + link('d'))), [
    400,
    '0x80041108',
    'Link entity with name or alias zz is not found',
  ]);
});

test('an aggregate takes the column types the platform computes it for', async (t) => {
  const { send } = await start(t);
  const ask = (column, method) =>
    send(
      'GET',
      `x_items?fetchXml=${encodeURIComponent(`<fetch aggregate="true"><entity name="x_item"><attribute name="${column}" alias="a" aggregate="${method}"/></entity></fetch>`)}`,
    );
  for (const [column, type] of [
    ['x_name', 'nvarchar'],
    ['x_itemid', 'primarykey'],
    ['statecode', 'state'],
  ])
    for (const [method, named] of [
      ['max', 'MAX or MIN'],
      ['min', 'MAX or MIN'],
      ['sum', 'AVG or SUM'],
      ['avg', 'AVG or SUM'],
    ])
      assert.deepEqual(
        errorOf(await ask(column, method)),
        [400, '0x8004112f', `Aggregate ${named} is not supported for attribute of type ${type}.`],
        `${method} ${column}`,
      );
  assert.equal((await ask('createdon', 'max')).status, 200);
  assert.match(errorOf(await ask('createdon', 'sum'))[2], /of type datetime\.$/);
});

const translate = (sql) => sqlToFetchXml(sql, { table: 'x_item', idColumn: 'x_itemid' });
const refusal = (sql) => {
  try {
    return translate(sql);
  } catch (error) {
    return [error.status, error.details.innerCode, error.message];
  }
};
const NOT_SUPPORTED = (message) => [400, '0x80040216', message];
const NO_LINK = (alias, type = 'Inner') =>
  NOT_SUPPORTED(
    `No valid link found in JOIN condition for alias: ${alias}, type:  ${type}. Ensure the ON clause contains a valid equality comparison between columns from related entities.`,
  );
const UNKNOWN = (column) =>
  NOT_SUPPORTED(`Unknown table alias: '${column.split('.')[0]}' in column reference '${column}'.`);
const FOREIGN = (attribute, entity) => [
  400,
  '0x80041108',
  `On conditions inside a link-entity cannot reference other linked or root entities. Attribute: ${attribute}, Entity: ${entity}`,
];

test('an SQL join needs one equality between the joined table and another', () => {
  const join = (text) => refusal(`SELECT a.x_name FROM x_item a ${text}`);
  const outside = NOT_SUPPORTED('Join condition cannot currently reference columns not in the current join table.');
  for (const [text, answer] of [
    ['JOIN x_child c ON a.x_name = a.x_code', NO_LINK('c')],
    ['LEFT JOIN x_child c ON c.x_name = c.x_code', NO_LINK('c', 'LeftOuter')],
    ['JOIN x_child c ON x_name = x_name', NO_LINK('c')],
    ['JOIN x_child c ON a.x_name <> c.x_name', NO_LINK('c')],
    ['JOIN x_child c ON (c.x_name = a.x_name)', NO_LINK('c')],
    ['JOIN x_child c ON c.x_name = 1', NO_LINK('c')],
    ['JOIN x_child c ON q.x_name = c.x_name', UNKNOWN('q.x_name')],
    ['JOIN x_child c ON c.x_name = d.x_name JOIN x_child d ON d.x_name = a.x_name', UNKNOWN('d.x_name')],
    ['JOIN x_child c ON a.x_name = c.x_name AND a.x_code = a.x_name', outside],
    ['JOIN x_child c ON a.x_name = c.x_name AND c.x_name > a.x_name', outside],
    [
      'JOIN x_child c ON a.x_name = c.x_name AND a.x_code = c.x_name',
      [500, '0x0', 'An item with the same key has already been added.'],
    ],
    ['JOIN x_child c ON a.x_name = c.x_name AND a.x_name = 1', FOREIGN('a.x_name', 'x_item')],
    ['JOIN x_child c ON a.x_name = c.x_name AND x_name = 1', FOREIGN('a.x_name', 'a')],
  ])
    assert.deepEqual(join(text), answer, text);
  assert.match(
    join("JOIN x_child c ON c.x_name = x_code AND (c.x_name = 'x' OR c.x_name = 'y')"),
    /<link-entity name="x_child" from="x_name" to="x_code" alias="c" link-type="inner"><filter type="and"><filter type="or">/,
  );
});

test('a derived SQL table joins its first table and gives the rest to the query, its columns first', () => {
  const join = (text) => refusal(`SELECT a.x_name FROM x_item a ${text}`);
  assert.deepEqual(join('JOIN (SELECT x_name FROM x_child) z ON a.x_name = z.x_name'), UNKNOWN('z.x_name'));
  assert.deepEqual(join('JOIN (SELECT k.x_name FROM x_child k) z ON k.x_name = a.x_name'), UNKNOWN('k.x_name'));
  assert.deepEqual(join('JOIN (SELECT x_name FROM x_child) z ON x_name = a.x_name'), NO_LINK('x_child'));
  assert.equal(
    join(
      "LEFT JOIN (SELECT TOP 1 x_code FROM x_child WHERE x_name = 'b' ORDER BY x_code DESC) z ON x_child.x_item = a.x_itemid",
    ),
    '<fetch count="1"><entity name="x_item"><attribute name="x_code" /><attribute name="x_name" /><attribute name="x_itemid" /><filter type="and">' +
      '<condition attribute="x_name" operator="eq" value="b" /></filter><order attribute="x_code" descending="true" />' +
      '<link-entity name="x_child" from="x_item" to="x_itemid" alias="x_child" link-type="outer" /></entity></fetch>',
  );
  assert.equal(
    join('LEFT JOIN (SELECT x_code FROM x_child ORDER BY x_code) z ON x_child.x_item = a.x_itemid')[2].split(',')[0],
    'The ORDER BY clause is not valid in views',
  );
});

test('an SQL aggregate reads one column, and COUNT of a literal counts the rows', () => {
  const answer = (expression) => refusal(`SELECT ${expression} FROM x_item`);
  const rows =
    '<fetch aggregate="true"><entity name="x_item"><attribute name="x_itemid" alias="count_star_0" aggregate="count" /></entity></fetch>';
  for (const expression of ['COUNT(*)', 'COUNT(2)', "COUNT('x')"]) assert.equal(answer(expression), rows, expression);
  const index = [
    500,
    '0x0',
    'Index was out of range. Must be non-negative and less than the size of the collection.\r\nParameter name: index',
  ];
  for (const [expression, expected] of [
    ['SUM()', index],
    ['SUM(*)', NOT_SUPPORTED("Column references need to be of the form alias.column or column for '<null>'")],
    ['SUM(x_item.*)', [500, '0x0', 'Incorrect syntax near *.']],
    ['COUNT()', index],
    ['SUM(1)', NOT_SUPPORTED('Unsupported argument type in function SUM.')],
    ['AVG(-1)', NOT_SUPPORTED('Unsupported argument type in function AVG.')],
    ['COUNT(NULL)', NOT_SUPPORTED('Unsupported argument type in function COUNT.')],
    ['COUNT(x_rank + 1)', NOT_SUPPORTED('Unsupported argument type in function COUNT.')],
    ['COUNT(x_rank, 1)', NOT_SUPPORTED('COUNT function must have exactly one argument.')],
    [
      'COUNT(DISTINCT 1)',
      NOT_SUPPORTED('COUNT function with DISTINCT is not supported for COUNT(*) or COUNT(<non-null literal>).'),
    ],
  ])
    assert.deepEqual(answer(expression), expected, expression);
});

test('the text of every primitive type a property annotation can name is checked', () => {
  const refused = (type, value) => {
    try {
      convertScalar({ type: 'string', value }, type);
      return null;
    } catch (error) {
      assert.ok(error instanceof ConversionFault, `${type} ${value}: ${error}`);
      return error.message.split('---> ')[1];
    }
  };
  const format = 'System.FormatException: Input string was not in a correct format.';
  const overflow = (named) => `System.OverflowException: Value was either too large or too small for ${named}.`;
  for (const [type, taken, others] of [
    ['Int16', ['5', '-1', '300'], { abc: format, 1.5: format, 99999: overflow('an Int16') }],
    ['Byte', ['5'], { '-1': overflow('an unsigned byte'), 300: overflow('an unsigned byte'), '1e3': format }],
    ['SByte', ['5', '-1'], { 300: overflow('a signed byte'), '': format }],
    ['Single', ['5', '1.5', '1e3', 'INF'], { P1D: format, null: format }],
    [
      'Duration',
      ['P1D', 'PT1H', '-PT1H'],
      {
        5: "System.FormatException: The value '5' is not a valid duration value.",
        AQID: "System.FormatException: The string 'AQID' is not a valid TimeSpan value.",
      },
    ],
    [
      'TimeOfDay',
      ['12:30', '12:30:00', '12:30:00.1234567'],
      { '24:00:00': "System.FormatException: String '24:00:00' was not recognized as a valid Edm.TimeOfDay." },
    ],
    ['Stream', [], { AQID: "System.InvalidCastException: Invalid cast from 'System.String' to 'System.IO.Stream'." }],
  ]) {
    for (const value of taken) assert.equal(refused(type, value), null, `${type} ${value}`);
    for (const [value, message] of Object.entries(others))
      assert.equal(refused(type, value), message, `${type} ${value}`);
  }
});

test('a number is read as the smaller type an annotation names when it fits', () => {
  const read = (type, text) => {
    try {
      return convertScalar({ type: 'number', text }, type);
    } catch (error) {
      return [error.reason, error.message.split('---> ')[1]];
    }
  };
  const large = (type, named) => [
    `range.${type}`,
    `System.OverflowException: Value was either too large or too small for ${named}.`,
  ];
  for (const [type, text, answer] of [
    ['Single', '1.5', 1.5],
    ['Single', '3000000000', 3000000000],
    ['Int16', '-1', -1],
    ['Int16', '99999', large('Int16', 'an Int16')],
    ['Byte', '300', large('Byte', 'an unsigned byte')],
    ['SByte', '-129', large('SByte', 'a signed byte')],
    [
      'Byte',
      '5.0',
      [
        'type.Decimal',
        "Microsoft.OData.ODataException: Cannot convert a value of type 'Edm.Decimal' to the expected target type 'Edm.Byte'.",
      ],
    ],
  ])
    assert.deepEqual(read(type, text), answer, `${type} ${text}`);
});

test('a $select path of more than 100 segments ends the reader', async (t) => {
  const { send } = await start(t);
  const ask = async (count) => errorOf(await send('GET', `x_items?$select=${Array(count).fill('a').join('/')}`));
  assert.equal((await ask(101))[2], 'Recursion depth exceeded allowed limit.');
  assert.match((await ask(100))[2], /^Could not find a property named 'a'/);
});

// The body as written: JSON.stringify keeps neither a __proto__ member nor a number beyond a double.
const writeText = async (request, method, path, body) => {
  const response = await request(path, { method, body, headers: { 'content-type': 'application/json' } });
  return { status: response.status, json: await response.json() };
};

test('a body property named __proto__ is an unknown property, and nothing is written', async (t) => {
  const { request } = await specimenApi(t);
  const read = async () => (await request(`specimens(${ID})?$select=name,memo`)).json();
  const before = await read();
  for (const body of ['{"__proto__":{"name":"z"},"memo":"q"}', '{"__proto__":5}']) {
    const answer = await writeText(request, 'PATCH', `specimens(${ID})`, body);
    assert.equal(answer.status, 400);
    assert.equal(answer.json.error.code, '0x80048d19');
    assert.match(answer.json.error.message, /Invalid property '__proto__' was found in entity/);
  }
  assert.deepEqual(await read(), before);
});

test('a JSON batch refuses a number no double holds, and nothing is written', async (t) => {
  const { request } = await specimenApi(t);
  const read = async () => (await request(`specimens(${ID})?$select=quantity`)).json();
  const before = await read();
  const headers = '{"If-Match":"*","Content-Type":"application/json"}';
  const answer = await writeText(
    request,
    'POST',
    '$batch',
    `{"requests":[{"id":"1","method":"PATCH","url":"specimens(${ID})","headers":${headers},"body":{"quantity":1e400}}]}`,
  );
  assert.deepEqual(errorOf(answer), [400, '0x80060888', "Invalid JSON. The value '1e400' is not a valid number."]);
  assert.deepEqual(await read(), before);
});
