// @test-kind compatibility: T-SQL data type conversion and precedence as Microsoft documents them, over the wire of the TDS endpoint
// SQL over tables whose rows hold money, decimal, bigint and date values: every value reaches the evaluator in its
// column's type, and every column reaches the client in a type that holds it. Invented tables and loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';
import { readTdsReply, tdsLogin, tdsQuery, tdsRpc } from './support/tds-client.mjs';

const id = (n) => `10000000-0000-4000-8000-00000000000${n}`;
const field = (dataverseType, more = {}) => ({ dataverseType, ...more });
const ORDERS = [
  {
    x_name: 'Bolt',
    x_qty: 5,
    x_price: 1.1,
    x_total: 10.5,
    x_on: '2024-01-31T23:30:00Z',
    x_day: '2024-01-31',
    x_big: 1,
  },
  { x_name: 'Gear', x_qty: 3, x_price: 2.25, x_total: 9, x_on: '2024-02-01T00:30:00Z', x_day: '2024-02-01', x_big: 2 },
  { x_name: 'Void' },
  { x_name: 'Nut', x_qty: 10, x_price: 3, x_total: 100, x_on: '2024-02-29T12:00:00Z', x_day: '2024-02-29', x_big: 30 },
];
// Above 2^53, where a JavaScript number no longer holds every integer.
const HUGE = '9007199254740993';

let harness;
let client;
before(async () => {
  const tls = createSelfSignedCertificate();
  harness = await startSecuredOrganization({
    envPrefix: 'PAQ_TDS_COLUMN_TYPES',
    apps: { admin: APPS.admin },
    tls,
    mappings: {
      x_order: {
        logicalName: 'x_order',
        entitySet: 'x_orders',
        idColumn: 'x_orderid',
        nameColumn: 'x_name',
        fields: {
          x_name: field('nvarchar'),
          x_qty: field('int'),
          x_price: field('decimal', { precision: 2 }),
          x_total: field('money'),
          x_on: field('datetime'),
          x_day: field('datetime', { behavior: 'DateOnly', format: 'DateOnly' }),
          x_big: field('bigint'),
        },
      },
      x_large: {
        logicalName: 'x_large',
        entitySet: 'x_larges',
        idColumn: 'x_largeid',
        nameColumn: 'x_name',
        fields: { x_name: field('nvarchar'), x_big: field('bigint') },
      },
    },
  });
  await harness.store.transact(() => {
    harness.store.state.tables.x_order = ORDERS.map((row, n) => ({ x_orderid: id(n + 1), ...row }));
    harness.store.state.tables.x_large = [
      { x_largeid: id(1), x_name: 'large', x_big: { $type: 'DataverseNumeric', numericType: 'Int64', value: HUGE } },
    ];
  });
  ({ client } = await tdsLogin(harness.transport.tdsPort, harness.tokens.admin, tls.cert));
});
after(async () => {
  client?.close();
  await harness?.close();
});

const query = async (sql) => readTdsReply(await tdsQuery(client, sql)).at(-1);
const rows = async (sql) => (await query(sql)).rows;
const names = async (where) => (await rows(`SELECT x_name FROM x_order WHERE ${where}`)).flat();
const withParameter = async (sql, value, column) =>
  readTdsReply(await tdsRpc(client, sql, [{ name: '@p', value, ...column }])).at(-1);

// Expected values as they arrive: an exact number has 17 places, a date and time 7 (recorded against a live organization).
const onWire = (value) => {
  if (Array.isArray(value)) return value.map(onWire);
  if (typeof value !== 'string') return value;
  if (/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/.test(value)) return `${value}0000`;
  return /^-?\d+\.\d+$/.test(value) ? value.padEnd(value.indexOf('.') + 18, '0') : value;
};

test('money, decimal and bigint columns compare as numbers', async () => {
  for (const [where, expected] of [
    ['x_total > 9.5', ['Bolt', 'Nut']],
    ["x_total > '9.5'", ['Bolt', 'Nut']],
    ['x_total < x_qty * 3', ['Bolt']],
    ['x_total BETWEEN 9 AND 11', ['Bolt', 'Gear']],
    ['x_total IN (9.00, 100)', ['Gear', 'Nut']],
    ['x_price >= 2.25', ['Gear', 'Nut']],
    ['x_big > 3', ['Nut']],
  ])
    assert.deepEqual(await names(where), expected, where);
  assert.deepEqual(await rows(`SELECT x_name FROM x_large WHERE x_big = ${HUGE}`), [['large']]);
  assert.deepEqual(await rows('SELECT x_big + 1 AS n FROM x_large'), [[9007199254740994n]]);
});

test('datetime columns compare as points in time, whatever form the text has', async () => {
  for (const [where, expected] of [
    ["x_on = '2024-01-31T23:30:00'", ['Bolt']],
    ["x_on = '2024-01-31T23:30:00Z'", ['Bolt']],
    ["x_on = '2024-01-31 23:30'", ['Bolt']],
    ["x_on >= '20240201'", ['Gear', 'Nut']],
    ["x_on < '02/01/2024'", ['Bolt']],
    ["x_on BETWEEN '2024-02-01' AND '2024-02-28 23:59:59'", ['Gear']],
    ["x_day = '20240229'", ['Nut']],
    ["x_day IN ('2024-01-31T00:00:00', '2024-02-29')", ['Bolt', 'Nut']],
    ['x_on > x_day', ['Bolt', 'Gear', 'Nut']],
    ['x_on < GETDATE()', ['Bolt', 'Gear', 'Nut']],
    ["x_on > DATEADD(day, 27, '2024-02-01')", ['Nut']],
    ["x_on <> ''", ['Bolt', 'Gear', 'Nut']],
  ])
    assert.deepEqual(await names(where), expected, where);
});

test('arithmetic, functions and conversions read the typed values', async () => {
  const only = (list) => rows(`SELECT ${list} FROM x_order WHERE x_name = 'Bolt'`);
  assert.deepEqual(
    await only('x_total / 3 AS a, x_qty * x_price AS b, CAST(x_total AS int) AS c'),
    onWire([['3.5000', '5.50', 10]]),
  );
  assert.deepEqual(
    await only(
      'YEAR(x_on) AS y, MONTH(x_day) AS m, DATEADD(month, 1, x_on) AS d, CONVERT(varchar(10), x_on, 120) AS t',
    ),
    onWire([[2024, 1, '2024-02-29 23:30:00.000', '2024-01-31']]),
  );
});

test('a typed value converts to its SQL text where text is expected', async () => {
  assert.deepEqual(
    await rows(
      "SELECT STRING_AGG(x_total, ';') AS t, STRING_AGG(x_price, ';') AS p, STRING_AGG(x_big, ';') AS b FROM x_order",
    ),
    [['10.5000;9.0000;100.0000', '1.10;2.25;3.00', '1;2;30']],
  );
  assert.deepEqual(await rows("SELECT STRING_AGG(x_on, ';') AS o FROM x_order WHERE x_qty = 5"), [
    ['Jan 31 2024 11:30PM'],
  ]);
  for (const [where, expected] of [
    ["x_total LIKE '10%'", ['Bolt', 'Nut']],
    ["x_price NOT LIKE '%.00'", ['Bolt', 'Gear']],
    ["x_on LIKE 'Jan 31%'", ['Bolt']],
    ["CONTAINS(x_price, '2.2')", ['Gear']],
  ])
    assert.deepEqual(await names(where), expected, where);
});

test('order, groups and aggregates use the typed values', async () => {
  assert.deepEqual(await rows('SELECT TOP 2 x_name FROM x_order ORDER BY x_total DESC'), [['Nut'], ['Bolt']]);
  assert.deepEqual(await rows('SELECT x_name FROM x_order WHERE x_on IS NOT NULL ORDER BY x_on DESC'), [
    ['Nut'],
    ['Gear'],
    ['Bolt'],
  ]);
  const totals = await rows(
    'SELECT SUM(x_total) AS s, AVG(x_total) AS a, MIN(x_total) AS n, MAX(x_total) AS m, SUM(x_price) AS p, AVG(x_price) AS q, MAX(x_on) AS o FROM x_order',
  );
  assert.deepEqual(
    totals,
    onWire([['119.5000', '39.8333', '9.0000', '100.0000', '6.35', '2.116666', '2024-02-29 12:00:00.0000000']]),
  );
  assert.deepEqual(await rows('SELECT MONTH(x_on) AS m, COUNT(*) AS n FROM x_order GROUP BY MONTH(x_on) ORDER BY m'), [
    [null, 1],
    [1, 1],
    [2, 2],
  ]);
});

test('an expression that takes one of several operands has their common type', async () => {
  const list = (expression) => rows(`SELECT ${expression} AS v FROM x_order`).then((all) => all.flat());
  assert.deepEqual(await list('COALESCE(x_total, 0)'), onWire(['10.5000', '9.0000', '0.0000', '100.0000']));
  assert.deepEqual(
    await list('CASE WHEN x_total > 10 THEN x_total ELSE 0 END'),
    onWire(['10.5000', '0.0000', '0.0000', '100.0000']),
  );
  assert.deepEqual(await list('CASE WHEN x_qty > 4 THEN x_total ELSE CAST(x_qty AS float) END'), [10.5, 3, null, 100]);
  assert.deepEqual(await list("ISNULL(x_on, '')"), [
    '2024-01-31 23:30:00.0000000',
    '2024-02-01 00:30:00.0000000',
    '1900-01-01 00:00:00.0000000',
    '2024-02-29 12:00:00.0000000',
  ]);
  assert.deepEqual(await list('ISNULL(x_total, 0) + 1'), onWire(['11.5000', '10.0000', '1.0000', '101.0000']));
});

test('a set operation gives each column one type that holds both sides', async () => {
  for (const [sql, expected] of [
    ['SELECT 1 AS v UNION ALL SELECT 2.5', ['1.0', '2.5']],
    ['SELECT 2.5 AS v UNION ALL SELECT 1', ['2.5', '1.0']],
    ["SELECT NULL AS v UNION ALL SELECT NULL UNION ALL SELECT 'abc'", [null, null, 'abc']],
    ['SELECT NULL AS v UNION ALL SELECT x_total FROM x_order', [null, '10.5000', '9.0000', null, '100.0000']],
    ["SELECT 7 AS v UNION ALL SELECT '8'", [7, 8]],
    ['SELECT 1 AS v UNION SELECT 1.0', ['1.0']],
    [
      "SELECT 1 AS v UNION ALL SELECT CAST('2024-01-01' AS datetime)",
      ['1900-01-02', '2024-01-01'].map((d) => `${d} 00:00:00.000`),
    ],
    ['SELECT v FROM (SELECT 1 AS v UNION ALL SELECT 2.5) u WHERE v > 1 ORDER BY v', ['2.5']],
    ["SELECT 'a' AS v UNION ALL SELECT 'abcdef'", ['a', 'abcdef']],
    ['SELECT CAST(1.5 AS decimal(5, 2)) AS v UNION ALL SELECT 1000000', ['1.50', '1000000.00']],
    [`SELECT x_orderid AS v FROM x_order WHERE x_qty = 5 UNION ALL SELECT NULL`, [id(1), null]],
  ])
    assert.deepEqual((await rows(sql)).flat(), onWire(expected), sql);
  await assert.rejects(rows("SELECT 1 AS v UNION ALL SELECT 'abc'"), { number: 40001 });
});

test('a text column of any character type reaches the client as nvarchar(max)', async () => {
  for (const [sql, expected] of [
    ["SELECT CAST('abc' AS varchar(10)) AS v", ['abc']],
    ["SELECT CAST('ab' AS char(4)) AS v", ['ab']],
    ["SELECT CAST('abc' AS varchar(max)) AS v", ['abc']],
    ["SELECT CAST('abc' AS varchar(8000)) AS v", ['abc']],
    ['SELECT CAST(NULL AS varchar(10)) AS v', [null]],
    ["SELECT CAST(x_name AS varchar(20)) AS v FROM x_order WHERE x_name = 'none'", []],
    ["DECLARE @v varchar(10) = 'abc'\nSELECT @v AS v", ['abc']],
    ["SELECT ISNULL(CAST(NULL AS varchar(10)), '-') AS v", ['-']],
    ["SELECT CASE WHEN 1 = 1 THEN CAST('x' AS varchar(3)) END AS v", ['x']],
    ["SELECT CAST('a' AS varchar(3)) AS v UNION ALL SELECT CAST('Ärm' AS varchar(9))", ['a', 'Ärm']],
  ]) {
    const set = await query(sql);
    assert.deepEqual(set.rows.flat(), expected, sql);
    assert.deepEqual([set.columns[0].id, set.columns[0].max], [0xe7, true], sql);
  }
});

test('decimal, money and date parameters compare as their types', async () => {
  const decimal = { type: 'decimal', precision: 10, scale: 2 };
  const list = async (where, value, column) =>
    (await withParameter(`SELECT x_name FROM x_order WHERE ${where}`, value, column)).rows.flat();
  for (const [where, value, column, expected] of [
    ['x_price = @p', '2.25', decimal, ['Gear']],
    ['x_total > @p', '9.50', decimal, ['Bolt', 'Nut']],
    ['x_total > @p', '9.5', { type: 'money' }, ['Bolt', 'Nut']],
    ['x_qty > @p', '4.50', decimal, ['Bolt', 'Nut']],
    ['x_qty IN (@p, 10)', '3.00', decimal, ['Gear', 'Nut']],
    ['x_total > @p', '-1.00', decimal, ['Bolt', 'Gear', 'Nut']],
    ['x_price = @p', null, decimal, []],
    ['x_on = @p', '2024-01-31 23:30:00', { type: 'datetime' }, ['Bolt']],
    ['x_on >= @p', '2024-02-01', { type: 'date' }, ['Gear', 'Nut']],
    ['x_on >= @p', '2024-02-01 00:30:00', { type: 'datetime2' }, ['Gear', 'Nut']],
    ['x_on BETWEEN @p AND GETDATE()', '2024-02-01 00:30', { type: 'smalldatetime' }, ['Gear', 'Nut']],
    // The last instant of January is before the first of February.
    ["CAST('2024-02-01' AS datetime) <= @p", '2024-01-31 23:59:59.9999999', { type: 'datetime2' }, []],
  ])
    assert.deepEqual(await list(where, value, column), expected, `${where} (${column.type} ${value})`);
});

test('a parameter keeps the type it was sent as in the select list and in arithmetic', async () => {
  const value = async (expression, input, column) =>
    (await withParameter(`SELECT ${expression} AS v`, input, column)).rows[0][0];
  assert.equal(await value('@p', '-2.50', { type: 'decimal', precision: 10, scale: 2 }), onWire('-2.50'));
  assert.equal(await value('@p * 2', '1.25', { type: 'decimal', precision: 10, scale: 2 }), onWire('2.50'));
  assert.equal(await value('@p', '2024-01-31', { type: 'date' }), onWire('2024-01-31 00:00:00.000'));
  assert.equal(await value('DATEADD(day, 1, @p)', '2024-01-31', { type: 'date' }), onWire('2024-02-01 00:00:00.000'));
  assert.equal(await value('@p / 2', 5, { type: 'float' }), 2.5);
  const missing = await withParameter('SELECT @p AS v', null, { type: 'datetime' });
  assert.deepEqual([missing.columns[0].id, missing.rows], [0x2a, [[null]]]);
});
