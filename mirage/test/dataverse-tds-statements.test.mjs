// @test-kind compatibility: T-SQL statement semantics (datepart names, ORDER BY and TOP, GROUP BY matching, NULL logic) as Microsoft documents them
// Statements over in-memory tables: dateparts, variable assignment, expression matching, joins by equal columns and
// subqueries that run once. The scan is counted where the number of reads is the contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeBatch } from '../lib/dataverse-tds-sql-eval.mjs';
import { sqlToFetchXml } from '../lib/dataverse-sql-query.mjs';

const column = (name, sqlType) => ({
  name,
  sqlType,
  length: sqlType === 'nvarchar' ? 100 : null,
  precision: null,
  scale: null,
  nullable: true,
  source: { kind: 'attribute', attribute: name },
});
const table = (logicalName, columns) => [
  logicalName,
  { logicalName, idColumn: `${logicalName}id`, columns: columns.map(([name, type]) => column(name, type)) },
];
const catalog = {
  tables: new Map([
    table('x_item', [
      ['x_itemid', 'int'],
      ['x_name', 'nvarchar'],
      ['x_qty', 'int'],
      ['x_ok', 'bit'],
      ['x_on', 'datetime'],
      ['day', 'datetime'],
    ]),
    table('x_note', [
      ['x_noteid', 'int'],
      ['x_text', 'nvarchar'],
      ['x_ref', 'int'],
    ]),
  ]),
};
const date = (text) => new Date(`${text}T00:00:00Z`);
const DATA = {
  x_item: [
    { x_itemid: 1, x_name: 'Bolt', x_qty: 5, x_ok: true, x_on: date('2024-01-31'), day: date('2023-05-05') },
    { x_itemid: 2, x_name: 'bolt ', x_qty: 3, x_ok: false, x_on: date('2024-02-01'), day: date('2023-05-05') },
    { x_itemid: 3, x_name: 'Ärm', x_qty: null, x_ok: null, x_on: null, day: null },
    { x_itemid: 4, x_name: null, x_qty: 10, x_ok: true, x_on: date('2024-02-29'), day: date('2024-05-05') },
  ],
  x_note: [
    { x_noteid: 1, x_text: 'BOLT', x_ref: 1 },
    { x_noteid: 2, x_text: 'arm', x_ref: null },
    { x_noteid: 3, x_text: null, x_ref: 1 },
    { x_noteid: 4, x_text: 'other', x_ref: 9 },
  ],
};
const execute = (sql, { data = DATA, ...options } = {}) =>
  executeBatch(sql, { catalog, scan: async (name) => data[name], ...options });
const rows = async (sql, options) => (await execute(sql, options)).resultSets.at(-1).rows;

test('a bare datepart name is no column, in any clause', async () => {
  for (const [sql, expected] of [
    ["SELECT DATEDIFF(day, '2024-01-01', '2024-01-03') AS v", [[2]]],
    ["SELECT DATEPART(YEAR, '2024-01-01') AS v", [[2024]]],
    ["SELECT DATENAME(Month, '2024-01-01') AS v", [['January']]],
    ["SELECT DATEDIFF('day', '2024-01-01', '2024-01-03') AS v", [[2]]],
    // The table has a column named day: only the first argument is the datepart.
    ['SELECT DATEPART(day, day) AS v FROM x_item WHERE x_itemid = 1', [[5]]],
    ['SELECT x_itemid AS v FROM x_item WHERE DATEPART(month, x_on) = 2', [[2], [4]]],
    [
      'SELECT DATEPART(mm, x_on) AS v, COUNT(*) AS n FROM x_item GROUP BY DATEPART(mm, x_on) ORDER BY DATEPART(mm, x_on)',
      [
        [null, 1],
        [1, 1],
        [2, 2],
      ],
    ],
    ["SELECT MAX(DATEDIFF(day, x_on, '2024-03-01')) AS v FROM x_item", [[30]]],
  ])
    assert.deepEqual(await rows(sql), expected, sql);
  for (const part of [
    'yy',
    'yyyy',
    'qq',
    'q',
    'mm',
    'm',
    'dy',
    'y',
    'dd',
    'd',
    'wk',
    'ww',
    'dw',
    'w',
    'hh',
    'mi',
    'n',
    'ss',
    's',
    'ms',
  ])
    assert.equal(typeof (await rows(`SELECT DATEPART(${part}, '2024-01-01') AS v`))[0][0], 'number', part);
  assert.deepEqual(await rows("SELECT DATEADD(dd, 1, '2024-01-01') AS v"), [[date('2024-01-02')]]);
});

test('an unknown datepart is refused, also over no rows', async () => {
  await assert.rejects(execute('SELECT DATEPART(fortnight, x_on) AS v FROM x_item WHERE 1 = 0'), {
    number: 155,
    message: "'fortnight' is not a recognized datepart option.",
  });
});

test('the sql option of a collection read still reads the first argument of a function as its column', () => {
  const xml = sqlToFetchXml('SELECT x_name FROM x_item WHERE DATEPART(year, x_on) = 2024', {
    table: 'x_item',
    idColumn: 'x_itemid',
  });
  assert.match(xml, /attribute="year" operator="eq" value="2024"/);
});

test('a SELECT that assigns variables follows ORDER BY and TOP', async () => {
  for (const [assignment, expected] of [
    ['TOP 1 @v = x_itemid FROM x_item WHERE x_qty IS NOT NULL ORDER BY x_qty', [2, 1]],
    ['TOP 1 @v = x_itemid FROM x_item ORDER BY x_qty DESC', [4, 1]],
    ['TOP 50 PERCENT @v = x_itemid FROM x_item ORDER BY x_qty DESC', [1, 2]],
    ['@v = x_itemid FROM x_item ORDER BY x_qty', [4, 4]],
    ['@v = x_itemid FROM x_item ORDER BY x_qty DESC', [3, 4]],
    ['TOP 0 @v = x_itemid FROM x_item', [null, 0]],
    ['@v = x_itemid FROM x_item WHERE 1 = 0', [null, 0]],
    ['TOP 1 @v = COUNT(*) FROM x_item GROUP BY x_ok ORDER BY COUNT(*) DESC', [2, 1]],
  ])
    assert.deepEqual(
      await rows(`DECLARE @v int\nSELECT ${assignment}\nSELECT @v AS v, @@ROWCOUNT AS n`),
      [expected],
      assignment,
    );
});

test('each assigning row reads what the row before it assigned; TOP reads the first value', async () => {
  assert.deepEqual(
    await rows(
      "DECLARE @s nvarchar(50) = ''\nSELECT @s = @s + CAST(x_itemid AS nvarchar(5)) + ';' FROM x_item ORDER BY x_itemid DESC\nSELECT @s AS s",
    ),
    [['4;3;2;1;']],
  );
  assert.deepEqual(
    await rows('DECLARE @n int = 2\nSELECT TOP (@n) @n = @n + 10 FROM x_item\nSELECT @n AS n, @@ROWCOUNT AS c'),
    [[22, 2]],
  );
});

test('GROUP BY and DISTINCT match an expression however its names are written', async () => {
  for (const sql of [
    'SELECT Year(x_on) AS v FROM x_item i GROUP BY YEAR(i.x_on)',
    'SELECT YEAR(i.x_on) AS v FROM x_item i GROUP BY Year(x_on)',
    'SELECT YEAR(x_on) + 0 AS v FROM x_item i GROUP BY (year(i.x_on))',
    'SELECT CASE WHEN x_on IS NULL THEN NULL ELSE Year(x_on) END AS v FROM x_item i GROUP BY CASE WHEN i.x_on IS NULL THEN NULL ELSE YEAR(i.x_on) END',
    'SELECT DISTINCT Year(x_on) AS v FROM x_item i ORDER BY YEAR(i.x_on) DESC',
  ])
    assert.deepEqual((await rows(sql)).flat().sort(), [2024, null].sort(), sql);
});

test('GROUP BY and DISTINCT still tell different expressions apart', async () => {
  for (const [sql, number] of [
    ['SELECT YEAR(day) AS v FROM x_item GROUP BY YEAR(x_on)', 8120],
    ['SELECT MONTH(x_on) AS v FROM x_item GROUP BY YEAR(x_on)', 8120],
    ["SELECT x_name + 'a' AS v FROM x_item GROUP BY x_name + 'A'", 8120],
    ['SELECT DISTINCT YEAR(x_on) AS v FROM x_item ORDER BY MONTH(x_on)', 145],
  ])
    await assert.rejects(execute(sql), { number }, sql);
});

test('text beside a bit converts to bit', async () => {
  for (const [where, expected] of [
    ["x_ok = 'true'", [1, 4]],
    ["x_ok = 'FALSE'", [2]],
    ["x_ok <> 'true'", [2]],
    ["x_ok = '1'", [1, 4]],
    ["x_ok IN ('false')", [2]],
  ])
    assert.deepEqual((await rows(`SELECT x_itemid FROM x_item WHERE ${where}`)).flat(), expected, where);
  await assert.rejects(execute("SELECT x_itemid FROM x_item WHERE x_ok = 'maybe'"), { number: 245 });
  assert.deepEqual((await rows("SELECT NULLIF(x_ok, 'true') AS v FROM x_item")).flat(), [null, false, null, null]);
});

const JOINED = {
  INNER: ['1-1', '2-1', '3-2'],
  LEFT: ['1-1', '2-1', '3-2', '4-null'],
  RIGHT: ['1-1', '2-1', '3-2', 'null-3', 'null-4'],
  FULL: ['1-1', '2-1', '3-2', '4-null', 'null-3', 'null-4'],
};
const pairs = (result) => result.map((row) => row.map(String).join('-'));

test('a join by equal columns finds the pairs the comparison accepts, in order', async () => {
  // Case, accents and trailing spaces do not tell two texts apart, and a NULL equals nothing.
  for (const [kind, expected] of Object.entries(JOINED)) {
    const on = `FROM x_item i ${kind} JOIN x_note n ON`;
    for (const condition of ['i.x_name = n.x_text', 'n.x_text = i.x_name AND 1 = 1', 'NOT (i.x_name <> n.x_text)'])
      assert.deepEqual(
        pairs(await rows(`SELECT i.x_itemid, n.x_noteid ${on} ${condition}`)),
        expected,
        `${kind} ${condition}`,
      );
  }
  const both =
    'SELECT i.x_itemid, n.x_noteid FROM x_item i JOIN x_note n ON i.x_itemid = n.x_ref AND n.x_text = i.x_name';
  assert.deepEqual(pairs(await rows(both)), ['1-1']);
  // Text beside a number converts, so the pairs are compared.
  const mixed = { ...DATA, x_note: [{ x_noteid: 1, x_text: ' 1', x_ref: 1 }] };
  assert.deepEqual(
    pairs(
      await rows('SELECT i.x_itemid, n.x_noteid FROM x_item i JOIN x_note n ON i.x_itemid = n.x_text', { data: mixed }),
    ),
    ['1-1'],
  );
});

// @test-kind security: a set operation shows a masked column as the caller may read it and fails on no conversion of it
test('a masked column stays masked beside a column of another type', async () => {
  const data = { ...DATA, x_item: DATA.x_item.map((row) => ({ ...row, x_name: '***' })) };
  const maskedColumns = (name) => (name === 'x_item' ? new Set(['x_name']) : null);
  for (const [sql, expected] of [
    ['SELECT x_name AS v FROM x_item WHERE x_itemid = 1 UNION ALL SELECT 5', ['***', '5']],
    ['SELECT 5 AS v UNION ALL SELECT x_name FROM x_item WHERE x_itemid = 1', ['5', '***']],
    ["SELECT x_name AS v FROM x_item WHERE x_itemid = 1 UNION ALL SELECT 'plain'", ['***', 'plain']],
  ]) {
    const { columns, rows: found } = (await execute(sql, { data, maskedColumns })).resultSets[0];
    assert.deepEqual([columns[0].type, found.flat()], ['nvarchar', expected], sql);
  }
  await assert.rejects(execute('SELECT x_name AS v FROM x_item UNION SELECT 5', { data, maskedColumns }));
});

// @test-kind contract: a join on equal columns costs the pairs it finds, so tables of ordinary size stay inside the budget
test('a join by equal columns spends its budget on matching pairs only', async () => {
  const data = {
    x_item: Array.from({ length: 1500 }, (_, n) => ({ x_itemid: n, x_name: `n${n}` })),
    x_note: Array.from({ length: 1500 }, (_, n) => ({ x_noteid: n, x_ref: n })),
  };
  const join = (on) => `SELECT COUNT(*) AS n FROM x_item i JOIN x_note n ON ${on}`;
  assert.deepEqual(await rows(join('i.x_itemid = n.x_ref'), { data, tupleBudget: 4000 }), [[1500]]);
  await assert.rejects(rows(join('i.x_itemid >= n.x_ref'), { data, tupleBudget: 4000 }), { number: 40000 });
});

// Runs sql and counts how often a WHERE clause of a subquery reads @probe-free rows: each evaluation calls now() once.
async function evaluations(sql) {
  let calls = 0;
  const result = await rows(sql, { now: () => new Date(Date.UTC(2025, 0, 1) + calls++) });
  return { result: result.flat(), calls };
}

// @test-kind contract: a subquery that reads nothing of the outer row runs once per statement
test('an uncorrelated subquery runs once and a correlated one per row', async () => {
  const inner = 'SELECT n.x_ref FROM x_note n WHERE n.x_noteid = 1 AND GETDATE() IS NOT NULL';
  for (const [where, expected, calls] of [
    [`i.x_itemid IN (${inner})`, [1], 4],
    [`i.x_itemid NOT IN (${inner})`, [2, 3, 4], 4],
    [`EXISTS (${inner})`, [1, 2, 3, 4], 4],
    [`i.x_itemid = (${inner})`, [1], 4],
    [`i.x_itemid >= ALL (${inner})`, [1, 2, 3, 4], 4],
    [`EXISTS (${inner} AND n.x_ref = i.x_itemid)`, [1], 16],
  ])
    assert.deepEqual(
      await evaluations(`SELECT i.x_itemid FROM x_item i WHERE ${where}`),
      { result: expected, calls },
      where,
    );
});

test('a repeated subquery keeps NULL logic, new values per call and variables', async () => {
  const where = (condition) => rows(`SELECT i.x_itemid FROM x_item i WHERE ${condition}`).then((all) => all.flat());
  assert.deepEqual(await where('i.x_itemid IN (SELECT x_ref FROM x_note)'), [1]);
  assert.deepEqual(
    await where('i.x_itemid NOT IN (SELECT x_ref FROM x_note)'),
    [],
    'a NULL in the list leaves NOT IN unknown',
  );
  assert.deepEqual(await where('i.x_qty NOT IN (SELECT x_ref FROM x_note WHERE 1 = 0)'), [1, 2, 3, 4]);
  assert.deepEqual(await where('i.x_itemid IN (SELECT x_text FROM x_note WHERE x_noteid = 3)'), []);
  await assert.rejects(where('i.x_itemid IN (SELECT x_text FROM x_note)'), { number: 245 });
  const ids = await rows('SELECT (SELECT NEWID() AS k) AS v FROM x_item');
  assert.equal(new Set(ids.flat()).size, 4, 'NEWID gives every row its own value');
  assert.deepEqual(
    await rows('DECLARE @v int = 0\nSELECT @v = (SELECT @v + 1 AS n) FROM x_item\nSELECT @v AS v'),
    [[4]],
    'the subquery reads the variable the row before assigned',
  );
  assert.deepEqual(
    pairs(
      await rows(
        'SELECT i.x_itemid, a.n FROM x_item i OUTER APPLY (SELECT COUNT(*) AS n FROM x_note n WHERE n.x_ref = i.x_itemid) a',
      ),
    ),
    ['1-2', '2-0', '3-0', '4-0'],
  );
});
