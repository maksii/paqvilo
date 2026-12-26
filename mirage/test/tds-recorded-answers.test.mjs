// @test-kind observation: recorded against a live organization's SQL (TDS) endpoint by an administrator, 2026-12, two agreeing runs per answer
// What the SQL endpoint answers to a statement it refuses, to a query that fails and to the forms it accepts. The names are
// invented; a position is that of the same word in the invented statement. Loopback only.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { TDS, encodePrelogin } from '../lib/dataverse-tds-framing.mjs';
import { connectTds, login7, readTdsReply, tdsLogin, tdsQuery } from './support/tds-client.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const ERROR = 0xaa;
const certificate = createSelfSignedCertificate();
const statement = (name, position = 1) => `'${name}' statement\u200B is not supported. Line:1, Position:${position}`;
const unknown = (name) => `Unsupported sql function ${name}. Line:1, Position:8`;
// The two lines at the end of every error: the connection, its request (the login is 1) and the time.
const REQUEST =
  /\nRequestId: TDS;([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12});(\d+)\nTime: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/;
let harness;
let client;

before(async () => {
  harness = await startSecuredOrganization({
    envPrefix: 'PAQ_TDS_RECORDED',
    apps: { admin: APPS.admin },
    tls: certificate,
    mappings: {
      x_box: {
        logicalName: 'x_box',
        entitySet: 'x_boxes',
        idColumn: 'x_boxid',
        nameColumn: 'x_name',
        fields: {
          x_name: { dataverseType: 'nvarchar' },
          x_count: { dataverseType: 'int' },
          createdon: { dataverseType: 'datetime' },
        },
      },
    },
  });
  ({ client } = await tdsLogin(harness.transport.tdsPort, harness.tokens.admin, certificate.cert));
});
after(async () => {
  client?.close();
  await harness?.close();
});

// An ERROR token: number, state, class and message.
function errorOf(reply) {
  assert.equal(reply[0], ERROR, 'the reply starts with an error');
  const length = reply.readUInt16LE(9) * 2;
  return {
    number: reply.readInt32LE(3),
    state: reply[7],
    class: reply[8],
    message: reply.toString('utf16le', 11, 11 + length),
  };
}
// The same with the text before the two lines, and the connection and number they name.
function requestErrorOf(reply) {
  const { message, ...error } = errorOf(reply);
  const [lines, connection, request] = REQUEST.exec(message) ?? assert.fail(message);
  return { ...error, text: message.slice(0, -lines.length), connection, request: Number(request) };
}
// Rows of a table with a name, a group and a number, as the windows were recorded over.
const PARTS =
  "(VALUES ('P1', 'A', 1234), ('P2', 'A', 99), ('P3', 'B', 7), ('P4', 'A', NULL), ('P5', NULL, -12), ('P6', 'B', 99), ('P7', 'A', 45)) AS q(x_name, x_box, x_whole)";

const REFUSED = [
  ["INSERT INTO x_box (x_name) VALUES ('x')", statement('INSERT')],
  ["UPDATE x_box SET x_name = 'x' WHERE 1 = 0", statement('UPDATE')],
  ['DELETE FROM x_box WHERE 1 = 0', statement('DELETE')],
  [
    'MERGE x_box AS a USING x_box AS b ON a.x_name = b.x_name WHEN MATCHED THEN DELETE;',
    "Incorrect syntax near '('.\r\nIncorrect syntax near the keyword 'AS'.\r\nIncorrect syntax near the keyword 'AS'.",
  ],
  ['CREATE TABLE x_new (a int)', statement('CREATE TABLE')],
  ['CREATE TABLE #x (a int)', statement('CREATE TABLE')],
  ['CREATE VIEW x_v AS SELECT 1 AS a', statement('CREATE VIEW')],
  ['ALTER TABLE x_none ADD a int', statement('ALTER TABLE')],
  ['DROP TABLE x_none', statement('DROP TABLE')],
  ['TRUNCATE TABLE x_none', statement('TRUNCATE')],
  ['SELECT x_name INTO x_new FROM x_box', statement('SELECT INTO', 20)],
  ['SELECT x_name INTO #x FROM x_box', statement('SELECT INTO', 20)],
  ['EXEC sp_who', statement('EXECUTE')],
  ["EXEC sp_executesql N'SELECT 1 AS a'", statement('EXECUTE')],
  ["EXEC('SELECT 1 AS a')", statement('EXECUTE')],
  ['EXECUTE sp_help', statement('EXECUTE')],
  ['SELEC 1', statement('EXECUTE')],
  ['WITH q AS (SELECT x_name FROM x_box) SELECT * FROM q', statement('WITH')],
  ['SELECT x_name FROM x_box FOR XML AUTO', statement('SELECT FOR', 26)],
  ['SELECT x_name FROM x_box FOR JSON AUTO', statement('SELECT FOR', 26)],
  ['SELECT x_name FROM x_box GROUP BY ROLLUP(x_name)', statement('GROUP BY ROLLUP', 35)],
  ['SELECT x_name FROM x_box GROUP BY CUBE(x_name)', statement('GROUP BY CUBE', 35)],
  ['SELECT x_name FROM x_box GROUP BY GROUPING SETS ((x_name))', statement('GROUP BY GROUPING SETS', 35)],
  ['BEGIN TRAN; SELECT 1 AS a; COMMIT', statement('BEGIN TRANSACTION')],
  ['USE master', statement('USE')],
  ["RAISERROR('x', 16, 1)", statement('RAISEERROR')],
  ["THROW 50001, 'x', 1", statement('THROW')],
  ["PRINT 'x'", statement('PRINT')],
  ["WAITFOR DELAY '00:00:01'", statement('WAITFOR')],
  ['WHILE 1 = 0 SELECT 1 AS a', statement('WHILE')],
  [
    'GRANT SELECT ON x_box TO public',
    "Cannot find the object 'x_box', because it does not exist or you do not have permission.",
  ],
  ['SELECT x_none(1) AS a', unknown('x_none')],
  ['SELECT dbo.x_none(1) AS a', unknown('x_none')],
  ['SELECT SUSER_NAME() AS a', unknown('SUSER_NAME')],
  ['SELECT USER_NAME() AS a', unknown('USER_NAME')],
  ["SELECT HASHBYTES('SHA2_256', 'x') AS a", unknown('HASHBYTES')],
  [`SELECT JSON_VALUE('{"a":1}', '$.a') AS a`, unknown('JSON_VALUE')],
  ['SELECT a FROM x_none', 'Invalid table name x_none. Line:1, Position:15'],
  ['SELECT name FROM master.sys.databases', 'Invalid database name “master”. Line:1, Position:18'],
  ['SELECT x_name FROM org2.dbo.x_box', 'Invalid database name “org2”. Line:1, Position:20'],
  ['SELECT x_name FROM other.x_box', 'Invalid schema other. Line:1, Position:20'],
  ['SELECT x_none FROM x_box', "Invalid column name 'x_none'."],
  ["SELECT x_name AS a FROM x_box WHERE a = 'x'", "Invalid column name 'a'."],
  ['SELECT x.x_name FROM x_box', 'The multi-part identifier "x.x_name" could not be bound.'],
  ['SELECT @x AS a', 'Must declare the scalar variable "@x".'],
  [
    'SELECT BINARY_CHECKSUM(NULL) AS a',
    'Error in binarychecksum. There are no comparable columns in the binarychecksum input.',
  ],
  [
    'SET LANGUAGE Nonsense; SELECT 1 AS a',
    "SET LANGUAGE failed because 'Nonsense' is not an official language name or a language alias on this SQL Server.",
  ],
  ['SELECT * FROM (SELECT COUNT(*) FROM x_box) AS q', "No column name was specified for column 1 of 'q'."],
  [
    'SELECT * FROM (SELECT x_name, x_name FROM x_box) AS q',
    "The column 'x_name' was specified multiple times for 'q'.",
  ],
  ['SELECT x_name FROM x_box WHERE', 'Unexpected end of file occurred. Line:1, Position:31'],
  ['SELECT 1 AS a FROM', 'Unexpected end of file occurred. Line:1, Position:19'],
  ['SELECT 1 AS a GO SELECT 2 AS b', 'Incorrect syntax near GO. Line:1, Position:15'],
  [
    "SELECT 'abc",
    "Expected but did not find a closing quotation mark after the character string 'abc. Line:1, Position:8",
  ],
  ['SELECT x_name FROM x_box TABLESAMPLE (10 PERCENT)', "Incorrect syntax near the keyword 'TABLESAMPLE'."],
  ...['GROUP BY x_boxid', 'HAVING COUNT(*) > 0'].map((clause) => [
    `SELECT x_name FROM x_box ${clause}`,
    "Column 'x_box.x_name' is invalid in the select list because it is not contained in either an aggregate function or the GROUP BY clause.",
  ]),
  [
    'SELECT x_name FROM x_box UNION SELECT x_name, x_boxid FROM x_box',
    'All queries combined using a UNION, INTERSECT or EXCEPT operator must have an equal number of expressions in their target lists.',
  ],
  ['SELECT SUM(x_name) AS a FROM x_box', 'Operand data type nvarchar is invalid for sum operator.'],
  [
    'SELECT (SELECT 1, 2) AS a',
    'Only one expression can be specified in the select list when the subquery is not introduced with EXISTS.',
  ],
  [
    'SELECT x_name FROM x_box ORDER BY 2',
    'The ORDER BY position number 2 is out of range of the number of items in the select list.',
  ],
  [
    'SELECT ISNULL(x_name) AS a FROM x_box',
    "The isnull function requires 2 argument(s).\r\nIncorrect syntax near the keyword 'AS'.",
  ],
  ["SELECT LEFT('abc') AS a", 'The left function requires 2 argument(s).'],
  ...['RANK()', 'DENSE_RANK()', 'NTILE(2)'].map((call) => [
    `SELECT x_name AS n, ${call} OVER (ORDER BY x_name) AS a FROM x_box`,
    `Unsupported sql function ${call.split('(')[0]}. Line:1, Position:21`,
  ]),
  [
    'SELECT COUNT(DISTINCT x_count) OVER () AS a FROM x_box',
    'DISTINCT is not allowed for windowed aggregate functions. Line:1, Position:14',
  ],
  [
    'SELECT SUM(x_count) OVER (ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS a FROM x_box',
    'Expected PARTITION but encountered ROWS instead. Line:1, Position:27',
  ],
  [
    'SELECT SUM(x_count) OVER (ORDER BY x_name RANGE BETWEEN 1 PRECEDING AND CURRENT ROW) AS a FROM x_box',
    'RANGE in OVER clause is only supported with UNBOUNDED and CURRENT ROW frame delimiters. Line:1, Position:43',
  ],
  [
    'SELECT x_name FROM x_box WHERE ROW_NUMBER() OVER (ORDER BY x_name) = 1',
    'Windowed functions can only appear in the SELECT or ORDER BY clauses.',
  ],
  [
    'SELECT SUM(x_count) OVER w AS a FROM x_box WINDOW w AS (ORDER BY x_name)',
    'Incorrect syntax near OVER. Line:1, Position:21',
  ],
  [
    'SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x_count) OVER (ORDER BY x_name) AS a FROM x_box',
    'Incorrect syntax near ORDER. Line:1, Position:67',
  ],
  ['SELECT CHECKSUM(NULL) AS a', 'Argument data type NULL is invalid for argument 1 of checksum function.'],
  ['SELECT CHECKSUM_AGG(x_name) AS a FROM x_box', 'Operand data type nvarchar is invalid for checksum_agg operator.'],
  ['SELECT x_name FROM x_box OPTION (NONSENSE)', 'Incorrect syntax near NONSENSE. Line:1, Position:34'],
  [
    'SELECT x_name FROM x_box WITH (NONSENSE)',
    'NONSENSE is not a recognized table or a view hint. Line:1, Position:32',
  ],
  ['SET CONTEXT_INFO 0x01', 'Unsupported sql statement. Line:1, Position:18'],
  [
    'SET IDENTITY_INSERT x_box ON',
    'Cannot find the object "x_box" because it does not exist or you do not have permissions.',
  ],
  ['SET NONSENSE ON', 'Incorrect syntax near NONSENSE. Line:1, Position:5'],
];

test('a refused statement answers 40000 with a JSON message, and the connection stays usable', async () => {
  for (const [sql, text] of REFUSED) {
    const error = requestErrorOf(await tdsQuery(client, sql));
    assert.deepEqual([error.number, error.class, error.state], [40000, 16, 1], sql);
    assert.deepEqual(JSON.parse(error.text), { Message: text }, sql);
    assert.deepEqual(readTdsReply(await tdsQuery(client, 'SELECT 1 AS a'))[0].rows, [[1]], `after ${sql}`);
  }
});

const CONVERSION =
  "Database type value conversion failed; Database exception details: The value '[REDACTED]' of type 'varchar' cannot be converted to type 'int'..";
test('an error of a running query answers 40001 with plain text', async () => {
  for (const [sql, text] of [
    ['SELECT 1 / 0 AS a', 'Divide by zero error encountered.'],
    ["SELECT CAST('x' AS int) AS a", CONVERSION],
    ["SELECT CONVERT(int, 'x') AS a", CONVERSION],
    ["SELECT CAST('1234567890123456789012' AS decimal(38,0)) AS a", 'Arithmetic Overflow.'],
    ['SELECT CAST(99999999999 AS int) AS a', 'Arithmetic overflow error converting expression to data type int.'],
    [
      "SELECT CAST('2026-13-45' AS datetime) AS a",
      'The conversion of a varchar data type to a datetime data type resulted in an out-of-range value.',
    ],
  ]) {
    const { connection, request, ...error } = requestErrorOf(await tdsQuery(client, sql));
    assert.ok(connection && request > 1);
    assert.deepEqual(error, { number: 40001, state: 1, class: 16, text }, sql);
  }
});

test('an error names its connection and the request on it: the login is 1, and each batch adds 1', async () => {
  const { client: fresh } = await tdsLogin(harness.transport.tdsPort, harness.tokens.admin, certificate.cert);
  try {
    const failing = async (sql) => {
      const { connection, request } = requestErrorOf(await tdsQuery(fresh, sql));
      return [connection, request];
    };
    const [connection, first] = await failing('SELECT 1 / 0 AS a');
    assert.equal(first, 2);
    readTdsReply(await tdsQuery(fresh, 'SELECT 1 AS a; SELECT 2 AS b')); // one batch, and it succeeds
    assert.deepEqual(await failing('USE master'), [connection, 4]);
    assert.notEqual(requestErrorOf(await tdsQuery(client, 'USE master')).connection, connection);
  } finally {
    fresh.close();
  }
});

// Wire types by TYPE_INFO: [name, type of each column], then the rows. The table is empty, as it was when recorded.
const INTN = { 1: 'tinyint', 4: 'int', 8: 'bigint' };
const TYPES = { 0x24: 'uniqueidentifier', 0x2a: 'datetime2', 0x6d: 'float', 0xe7: 'nvarchar' };
const typeName = (info) => (info[0] === 0x26 ? INTN[info[1]] : TYPES[info[0]]);
const ACCEPTED = [
  ['SELECT CHECKSUM_AGG(CHECKSUM(x_name)) AS a FROM x_box', [['a int'], [[null]]]],
  ['SELECT CHECKSUM_AGG(1) AS a FROM x_box', [['a int'], [[null]]]],
  ['SELECT GROUPING(x_name) AS a FROM x_box GROUP BY x_name', [['a tinyint'], []]],
  ['SELECT APPROX_COUNT_DISTINCT(x_name) AS a FROM x_box', [['a bigint'], [[0n]]]],
  ['SELECT x_name, x_name FROM x_box', [['x_name nvarchar', 'x_name nvarchar'], []]],
  ['SELECT 1 AS a, 2 AS a', [['a int', 'a int'], [[1, 2]]]],
  ['SELECT COUNT(*) FROM x_box', [[' int'], [[0]]]],
  ['SELECT 1', [[' int'], [[1]]]],
  ['SELECT ROW_NUMBER() OVER (ORDER BY x_name) AS n FROM x_box', [['n bigint'], []]],
  ['SELECT LAG(x_name) OVER (ORDER BY x_name) AS a FROM x_box', [['a nvarchar'], []]],
  ['SELECT x_name FROM x_box WITH (NOLOCK)', [['x_name nvarchar'], []]],
  ['SELECT x_name FROM x_box OPTION (MAXDOP 1)', [['x_name nvarchar'], []]],
  ['SELECT x_name FROM x_box ORDER BY x_name OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY', [['x_name nvarchar'], []]],
  ['SELECT x_name FROM x_box INTERSECT SELECT x_name FROM x_box', [['x_name nvarchar'], []]],
  ['SELECT x_name FROM x_box EXCEPT SELECT x_name FROM x_box', [['x_name nvarchar'], []]],
  ['SELECT x_name, COUNT(*) AS n FROM x_box GROUP BY x_name WITH ROLLUP', [['x_name nvarchar', 'n int'], []]],
  ['SELECT TOP 1 name FROM sys.tables ORDER BY name', [['name nvarchar'], [['account']]]],
  [
    'SELECT TOP 1 TABLE_NAME FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_NAME',
    [['TABLE_NAME nvarchar'], [['account']]],
  ],
  ['DECLARE @a int = 1; SELECT @a AS a', [['a int'], [[1]]]],
  ['SELECT 1 AS a; SELECT 2 AS b', [['a int'], [[1]]], [['b int'], [[2]]]],
  ['IF 1 = 1 SELECT 1 AS a', [['a int'], [[1]]]],
  ['SET NOCOUNT ON; SELECT 1 AS a', [['a int'], [[1]]]],
  ['BEGIN SELECT 1 AS a END', [['a int'], [[1]]]],
  ['BEGIN TRY SELECT 1 AS a END TRY BEGIN CATCH SELECT 2 AS a END CATCH', [['a int'], [[1]]]],
  ['DECLARE @t TABLE (a int); SELECT a FROM @t', [['a int'], []]],
  ['DECLARE c CURSOR FOR SELECT 1'],
  ["SELECT TRY_CAST('x' AS int) AS a", [['a int'], [[null]]]],
  ['SELECT NEWID() AS a WHERE 1 = 0', [['a uniqueidentifier'], []]],
  ['SELECT GETDATE() AS a WHERE 1 = 0', [['a datetime2'], []]],
  ['SELECT createdon FROM x_box', [['createdon datetime2'], []]],
  ["SELECT OBJECT_ID('account') AS a", [['a int'], [[null]]]],
  ["SELECT * FROM OPENJSON('[1]')", [['key nvarchar', 'value nvarchar', 'type tinyint'], [['0', '1', 2]]]],
  ["SELECT value FROM STRING_SPLIT('a,b', ',')", [['value nvarchar'], [['a'], ['b']]]],
  ['SELECT * FROM (VALUES (1), (2)) AS q(a)', [['a int'], [[1], [2]]]],
  [
    'SELECT * FROM x_box PIVOT (COUNT(x_boxid) FOR x_name IN ([a])) AS q',
    [
      [
        'createdon datetime2',
        'x_count int',
        'crm_moneyformatstring nvarchar',
        'crm_priceformatstring nvarchar',
        'a int',
      ],
      [],
    ],
  ],
  [
    'SELECT u.k, u.v FROM (SELECT 1 AS a, 2 AS b) AS s UNPIVOT (v FOR k IN (a, b)) AS u',
    [
      ['k nvarchar', 'v int'],
      [
        ['a', 1],
        ['b', 2],
      ],
    ],
  ],
  ...['PERCENT_RANK()', 'CUME_DIST()'].map((call) => [
    `SELECT ${call} OVER (ORDER BY x_name) AS a FROM x_box`,
    [['a float'], []],
  ]),
  ...['FIRST_VALUE', 'LAST_VALUE', 'LEAD', 'MAX', 'MIN'].map((name) => [
    `SELECT ${name}(x_name) OVER (ORDER BY x_name) AS a FROM x_box`,
    [['a nvarchar'], []],
  ]),
  ...['SUM', 'AVG', 'COUNT', 'CHECKSUM_AGG'].map((name) => [
    `SELECT ${name}(x_count) OVER (PARTITION BY x_name) AS a FROM x_box`,
    [['a int'], []],
  ]),
  ['SELECT STDEV(x_count) OVER () AS a FROM x_box', [['a float'], []]],
  ['SELECT SUM(COUNT(*)) OVER () AS a FROM x_box GROUP BY x_name', [['a int'], []]],
  ...[
    'MAXDOP 1',
    'RECOMPILE',
    'HASH JOIN, LOOP JOIN',
    'FORCE ORDER',
    'FAST 1',
    'OPTIMIZE FOR UNKNOWN',
    'MAXRECURSION 5',
    "LABEL = 'x'",
    "USE HINT ('DISABLE_OPTIMIZER_ROWGOAL')",
  ].map((hint) => [`SELECT x_name FROM x_box OPTION (${hint})`, [['x_name nvarchar'], []]]),
  ...[
    'WITH (READUNCOMMITTED)',
    'WITH (READCOMMITTED)',
    'WITH (READPAST)',
    'WITH (UPDLOCK)',
    'WITH (TABLOCK)',
    'WITH (TABLOCKX)',
    'WITH (HOLDLOCK)',
    'WITH (SERIALIZABLE)',
    'WITH (ROWLOCK)',
    'WITH (NOLOCK, ROWLOCK)',
    'WITH (INDEX(1))',
    'WITH (FORCESEEK)',
    'WITH (NOEXPAND)',
    '(NOLOCK)',
    'AS a INNER HASH JOIN (SELECT 1 AS n) AS b ON a.x_count = b.n',
  ].map((hint) => [`SELECT x_name FROM x_box ${hint}`, [['x_name nvarchar'], []]]),
  ...[
    ...['NOCOUNT', 'ANSI_NULLS', 'ANSI_WARNINGS', 'ANSI_PADDING', 'ANSI_NULL_DFLT_ON', 'QUOTED_IDENTIFIER'],
    ...['CONCAT_NULL_YIELDS_NULL', 'ARITHABORT', 'NUMERIC_ROUNDABORT', 'XACT_ABORT', 'IMPLICIT_TRANSACTIONS'],
    ...['CURSOR_CLOSE_ON_COMMIT', 'SHOWPLAN_ALL', 'SHOWPLAN_TEXT', 'STATISTICS IO', 'STATISTICS TIME'],
    ...['FMTONLY', 'NOEXEC', 'PARSEONLY'],
  ].map((name) => [`SET ${name} ON`]),
  ...[
    'DATEFIRST 1',
    'DATEFORMAT dmy',
    'LANGUAGE German',
    'LOCK_TIMEOUT 100',
    'TEXTSIZE 100',
    'ROWCOUNT 1',
    'TRANSACTION ISOLATION LEVEL READ UNCOMMITTED',
    'TRANSACTION ISOLATION LEVEL SNAPSHOT',
    'DEADLOCK_PRIORITY LOW',
  ].map((text) => [`SET ${text}`]),
  ['SET DATEFIRST 1; SELECT @@DATEFIRST AS a', [['a tinyint'], [[1]]]],
  ["SET LANGUAGE German; SELECT DATENAME(month, '2026-01-02') AS a", [['a nvarchar'], [['Januar']]]],
  ['SET ROWCOUNT 1; SELECT * FROM (VALUES (1), (2)) AS q(a)', [['a int'], [[1]]]],
  ['SET FMTONLY ON; SELECT 1 AS a', [['a int'], []]],
  ['SET NOEXEC ON; SELECT 1 AS a'],
  ['SET PARSEONLY ON; SELECT 1 AS a'],
  // Nothing of it is left in the next batch.
  ['SELECT @@DATEFIRST AS a, @@LANGUAGE AS b', [['a tinyint', 'b nvarchar'], [[7, 'us_english']]]],
  [
    "SELECT DATENAME(month, '2026-01-02') AS a FROM (VALUES (1), (2)) AS q(a)",
    [['a nvarchar'], [['January'], ['January']]],
  ],
  [
    'SELECT COUNT(DISTINCT x_name) AS n, VAR(x_count) AS v, STDEVP(x_count) AS s FROM x_box',
    [['n int', 'v float', 's float'], [[0, null, null]]],
  ],
];
test('the endpoint accepts these forms, with these columns and rows', async () => {
  for (const [sql, ...sets] of ACCEPTED) {
    const answered = readTdsReply(await tdsQuery(client, sql)).map(({ columns, rows }) => [
      columns.map(({ name, info }) => `${name} ${typeName(info)}`),
      rows,
    ]);
    assert.deepEqual(answered, sets, sql);
  }
});

const values = async (sql) => readTdsReply(await tdsQuery(client, sql))[0].rows.map(([value]) => value);

test('a checksum has the recorded value', async () => {
  for (const [sql, expected] of [
    ["CHECKSUM('Alpha')", 530292585],
    ["CHECKSUM(N'Alpha')", 530292585],
    ["CHECKSUM('alpha')", 530292585],
    ["CHECKSUM('Beta')", 176083327],
    ["CHECKSUM('Contoso Ltd.')", -2074766513],
    ["CHECKSUM('')", 0],
    ['CHECKSUM(1)', 1],
    ["CHECKSUM('Alpha', 1)", -105253232],
    ["BINARY_CHECKSUM('Alpha')", 4699873],
    ["BINARY_CHECKSUM(N'Alpha')", 4699873],
    ["BINARY_CHECKSUM('alpha')", 6797025],
    // One character each.
    ...Object.entries({
      _: 124,
      '-': 0,
      "''": 0,
      '/': 13,
      '@': 6,
      '#': 39,
      '&': 29,
      '(': 31,
      ',': 23,
      ':': 15,
      '+': 67,
    }),
    ...Object.entries({ é: 81, e: 81, ø: 12, Ł: 56, Ж: 158, 日: 1510, '😀': 0, '€': 171 }),
    ...Object.entries({ ß: -1861316338, ss: -1861316338, 'a ': 114, ' a': 34472455, 'a b': -2118089735 }),
    ...Object.entries({ 'a-b': 151912974, ab: 151912974 }),
  ].map(([text, value]) => [text.includes('CHECKSUM(') ? text : `CHECKSUM(N'${text}')`, value]))
    assert.deepEqual(await values(`SELECT ${sql} AS a`), [expected], sql);
  // One value of each type.
  for (const [expression, expected] of [
    ['CHAR(9)', 61],
    ['CHAR(10)', 62],
    ['CAST(1 AS bigint)', 1],
    ['CAST(5000000000 AS bigint)', 705032705],
    ['-1', -1],
    ...['bit', 'smallint', 'tinyint'].map((type) => [`CAST(1 AS ${type})`, 1]),
    ['1.5', 1768927692],
    ['CAST(1.5 AS decimal(10,2))', 1768927692],
    ['CAST(1.5 AS float)', 1073217536],
    ['CAST(1.5 AS money)', 15000],
    ...['datetime', 'date', 'datetime2(7)', 'datetimeoffset'].map((type) => [`CAST('2026-01-02' AS ${type})`, 46022]),
    ["CAST('10:00' AS time)", -777252781],
    ["CAST('11111111-2222-3333-4444-555555555555' AS uniqueidentifier)", 16974083],
    ["CAST('ab' AS varbinary(10))", 1650],
    ['CAST(NULL AS int)', 2147483647],
    ['CAST(NULL AS nvarchar(5))', 2147483647],
    ["'a', CAST(NULL AS int)", 2147481823],
  ])
    assert.deepEqual(await values(`SELECT CHECKSUM(${expression}) AS a`), [expected], expression);
  for (const [expression, expected] of [
    ['1', 1],
    ["'Alpha', 1", 75197969],
    ["N'é'", 233],
    ["'a '", 97],
    ['CAST(NULL AS int)', 2147483647],
    ['1.5', 1768927692],
  ])
    assert.deepEqual(await values(`SELECT BINARY_CHECKSUM(${expression}) AS a`), [expected], expression);
  for (const [sql, expected] of [
    ["SELECT CHECKSUM(*) AS a FROM (SELECT 'Alpha' AS x, 1 AS y) AS q", [-105253232]],
    [
      "SELECT CHECKSUM(q.x) AS a FROM (VALUES ('a-B1'), ('a-B2'), ('a-B3')) AS q(x)",
      [1132495811, 1132495825, 1132495780],
    ],
    ["SELECT CHECKSUM_AGG(CHECKSUM(q.x)) AS a FROM (VALUES ('a-B1'), ('a-B2'), ('a-B3')) AS q(x)", [1132495798]],
    [
      "SELECT CHECKSUM_AGG(DISTINCT CHECKSUM(q.x)) AS a FROM (VALUES ('a-B1'), ('a-B2'), ('a-B3')) AS q(x)",
      [1132495798],
    ],
    ["SELECT CHECKSUM_AGG(CHECKSUM(q.x)) AS a FROM (VALUES ('Alpha'), ('Beta')) AS q(x)", [367349270]],
    ['SELECT CHECKSUM_AGG(q.x) AS a FROM (VALUES (500), (20), (30)) AS q(x)', [510]],
  ])
    assert.deepEqual(await values(sql), expected, sql);
});

// The names SET LANGUAGE takes, with @@LANGUAGE, @@DATEFIRST, the month and weekday of 2026-03-02 and the month of 03/04/2026.
const LANGUAGES = [
  [['us_english', 'English'], 'us_english', 7, 'March', 'Monday', 3],
  [['British', '[British English]'], 'British', 1, 'March', 'Monday', 4],
  [['Deutsch'], 'Deutsch', 1, 'März', 'Montag', 4],
  [['Français', 'French'], 'Français', 1, 'mars', 'lundi', 4],
  [['Español', 'Spanish'], 'Español', 1, 'Marzo', 'Lunes', 4],
  [['Italiano', 'Italian'], 'Italiano', 1, 'marzo', 'lunedì', 4],
  [['Nederlands', 'Dutch'], 'Nederlands', 1, 'maart', 'maandag', 4],
  [['Português', 'Portuguese'], 'Português', 7, 'março', 'segunda-feira', 4],
  [['polski', 'Polish'], 'polski', 1, 'marzec', 'poniedziałek', 4],
];
test('SET LANGUAGE sets the names of the dates, the first day of the week and the order of a date', async () => {
  for (const [names, ...expected] of LANGUAGES)
    for (const name of names) {
      const sql = `SET LANGUAGE ${name}; SELECT @@LANGUAGE AS a, @@DATEFIRST AS b, DATENAME(month, '2026-03-02') AS c, DATENAME(weekday, '2026-03-02') AS d, MONTH('03/04/2026') AS e`;
      assert.deepEqual(readTdsReply(await tdsQuery(client, sql))[0].rows, [expected], name);
    }
});

test('an aggregate with OVER runs over its partition and frame', async () => {
  for (const [over, expected] of [
    ['', [1472, 1472, 1472]],
    ['PARTITION BY x_box', [1378, 1378, 106]],
    ['ORDER BY x_name', [1234, 1333, 1340]],
    ['ORDER BY x_name ROWS UNBOUNDED PRECEDING', [1234, 1333, 1340]],
    ['ORDER BY x_name RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW', [1234, 1333, 1340]],
    ['ORDER BY x_name ROWS BETWEEN 1 PRECEDING AND CURRENT ROW', [1234, 1333, 106]],
    ['ORDER BY x_name ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING', [1333, 1340, 106]],
    ['ORDER BY x_name ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING', [1472, 238, 139]],
  ])
    assert.deepEqual(
      await values(`SELECT TOP 3 SUM(x_whole) OVER (${over}) AS a FROM ${PARTS} ORDER BY x_name`),
      expected,
      over,
    );
});

test('a date, a number and a text have one type each on the wire, and every column takes NULL', async () => {
  const DATE = [0x2a, 7];
  const [TEXT, NUMBER] = [
    [0xe7, 0xff, 0xff],
    [0x6a, 17, 38, 17],
  ];
  for (const [expression, info, value] of [
    ['GETDATE()', DATE],
    ['SYSUTCDATETIME()', DATE],
    ["CAST('2026-01-02' AS datetime2(3))", DATE, '2026-01-02 00:00:00.0000000'],
    ["CAST('2026-01-02' AS datetime)", DATE, '2026-01-02 00:00:00.0000000'],
    ["CAST('2026-01-02' AS date)", DATE, '2026-01-02 00:00:00.0000000'],
    ["CAST('2026-01-02' AS datetimeoffset)", TEXT, '1/2/2026 12:00:00 AM +00:00'],
    ["CAST('10:00' AS time)", [0x26, 8], 360000000000n],
    ['CAST(1.5 AS decimal(5,2))', NUMBER, '1.50000000000000000'],
    ["CAST('1.5' AS decimal(38,1))", NUMBER, '1.50000000000000000'],
    ["CAST('abc' AS nvarchar(5))", TEXT, 'abc'],
    ['1', [0x26, 4], 1],
  ]) {
    const [{ columns, rows }] = readTdsReply(await tdsQuery(client, `SELECT ${expression} AS a`));
    const label = `${expression}: ${JSON.stringify(columns[0])}`;
    assert.deepEqual([...columns[0].info].slice(0, info.length), info, label);
    if (value !== undefined) assert.deepEqual(rows, [[value]], label);
  }
});

test('the caller and the organization have their names', async () => {
  const value = async (sql) => readTdsReply(await tdsQuery(client, sql))[0].rows[0][0];
  const { UserId: userId } = (await harness.call('admin', 'GET', 'WhoAmI')).body;
  assert.equal(await value('SELECT CURRENT_USER AS a'), `{${userId}}`);
  const name = await value('SELECT DB_NAME() AS a');
  assert.ok(name);
  assert.equal(await value('SELECT name FROM sys.databases'), name);
});

test('a SQL login and a token that cannot be decoded answer 18456, class 14', async () => {
  const sqlLogin = await connectTds(harness.transport.tdsPort, certificate.cert);
  try {
    const version = Buffer.from([12, 0, 0, 0, 0, 0]);
    sqlLogin.send(TDS.PRELOGIN, encodePrelogin({ version, encryption: 0x01 }));
    await sqlLogin.next();
    const body = login7({ token: 'unused' });
    body.writeUInt8(0, 27); // no FeatureExt, so no token: a user name and a password
    sqlLogin.send(TDS.LOGIN7, body);
    const { connection, ...error } = requestErrorOf(await sqlLogin.next());
    assert.ok(connection);
    const text = 'Login failed: Request is not authenticated.';
    assert.deepEqual(error, { number: 18456, state: 1, class: 14, text, request: 1 });
  } finally {
    sqlLogin.close();
  }
  const login = await tdsLogin(harness.transport.tdsPort, 'not-a-token', certificate.cert);
  login.client.close();
  const { connection, ...error } = requestErrorOf(login.reply);
  assert.ok(connection);
  const text =
    "Login failed: IDX12729: Unable to decode the header '[PII of type 'System.String' is hidden. For more details, see https://aka.ms/IdentityModel/PII.]' as Base64Url encoded string.";
  assert.deepEqual(error, { number: 18456, state: 1, class: 14, text, request: 1 });
});

test('EnableTDSEndpoint false on the organization row refuses queries, not logins, until it is on again', async () => {
  const [organization] = (await harness.call('admin', 'GET', 'organizations?$select=organizationid')).body.value;
  const switchTo = async (value) => {
    const orgdborgsettings = `<OrgSettings><EnableTDSEndpoint>${value}</EnableTDSEndpoint></OrgSettings>`;
    const { status } = await harness.call('admin', 'PATCH', `organizations(${organization.organizationid})`, {
      orgdborgsettings,
    });
    assert.ok(status < 300, `PATCH ${status}`);
  };
  const DISABLED =
    '{"Message":"TDS protocol endpoint is disabled for this organization. For more information, please visit http://aka.ms/EnableSQLForCDS"}';
  const refused = async (connection) => {
    const { number, state, class: level, text, request } = requestErrorOf(await tdsQuery(connection, 'SELECT 1 AS a'));
    assert.deepEqual([number, state, level, text], [40000, 1, 16, DISABLED]);
    return request;
  };
  await switchTo(false);
  const { client: fresh, reply } = await tdsLogin(harness.transport.tdsPort, harness.tokens.admin, certificate.cert);
  try {
    assert.notEqual(reply[0], ERROR, 'the login succeeds');
    assert.equal(await refused(fresh), 2);
    await refused(client); // open since before the switch
    await switchTo(true);
    for (const connection of [fresh, client])
      assert.deepEqual(readTdsReply(await tdsQuery(connection, 'SELECT 1 AS a'))[0].rows, [[1]]);
  } finally {
    fresh.close();
  }
});

// @test-kind observation: recorded 2026-12, about 20 writes in one window
test('a write of orgdborgsettings keeps the elements it leaves out', async () => {
  const [{ organizationid }] = (await harness.call('admin', 'GET', 'organizations?$select=organizationid')).body.value;
  const route = `organizations(${organizationid})`;
  const write = (text) =>
    harness.call('admin', 'PATCH', route, { orgdborgsettings: `<OrgSettings>${text}</OrgSettings>` });
  await write('<EnableTDSEndpoint>true</EnableTDSEndpoint><x_Kept>1</x_Kept>');
  await write('<EnableTDSEndpoint>false</EnableTDSEndpoint>');
  const { orgdborgsettings } = (await harness.call('admin', 'GET', `${route}?$select=orgdborgsettings`)).body;
  assert.match(orgdborgsettings, /<x_Kept>1<\/x_Kept>/);
  assert.equal(orgdborgsettings.match(/<EnableTDSEndpoint>/g).length, 1);
  assert.match(orgdborgsettings, /<EnableTDSEndpoint>false<\/EnableTDSEndpoint>/);
  await write('<EnableTDSEndpoint>true</EnableTDSEndpoint>');
});

test('a write of orgdborgsettings stores the text of a CDATA section, and one with a comment is refused', async () => {
  const [{ organizationid }] = (await harness.call('admin', 'GET', 'organizations?$select=organizationid')).body.value;
  const route = `organizations(${organizationid})`;
  const write = (text) =>
    harness.call('admin', 'PATCH', route, { orgdborgsettings: `<OrgSettings>${text}</OrgSettings>` });
  const stored = async () =>
    (await harness.call('admin', 'GET', `${route}?$select=orgdborgsettings`)).body.orgdborgsettings;
  const { status } = await write(' <EnableTDSEndpoint><![CDATA[true]]></EnableTDSEndpoint> ');
  assert.equal(status, 200); // these calls ask for the written row; without that the answer is 204
  const before = await stored();
  assert.match(before, /><EnableTDSEndpoint>true<\/EnableTDSEndpoint></);
  const refused = await write(
    '<EnableTDSEndpoint>true</EnableTDSEndpoint><!-- <EnableTDSEndpoint>false</EnableTDSEndpoint> -->',
  );
  assert.deepEqual(
    [refused.status, refused.body.error],
    [
      400,
      {
        code: '0x80048514',
        message:
          'Invalid Organization Setting passed in: #comment. Please check the datatype and pass in an appropriate value.',
      },
    ],
  );
  assert.equal(await stored(), before);
  assert.deepEqual(await values('SELECT 1 AS a'), [1]);
});

// The columns by which the recorded lists of these tables differ: those they have, and those they have not.
const LISTS = {
  contact: [
    'accountiddsc int, accountidyominame nvarchar, parentcontactiddsc int, parentcustomeriddsc int, parentcustomeridtype int, transactioncurrencyiddsc int, isprivatename nvarchar, crm_moneyformatstring nvarchar, crm_priceformatstring nvarchar',
    'isprivate, isautocreate, isautocreatename, creditlimit_base',
  ],
  systemuser: [
    'businessunitiddsc int, organizationiddsc int, parentsystemuseriddsc int, transactioncurrencyidname nvarchar',
    'transactioncurrencyiddsc, isactivedirectoryusername, calendaridname, crm_moneyformatstring, crm_priceformatstring',
  ],
  task: [
    'activitytypecode int, activitytypecodename nvarchar, regardingobjectidname nvarchar, regardingobjecttypecode int',
    'regardingobjectiddsc, regardingobjecttypecodename, transactioncurrencyiddsc, crm_moneyformatstring',
  ],
  annotation: [
    'objecttypecode int, objecttypecodename nvarchar, objectidtypecode int, isprivatename nvarchar, iscompressedname nvarchar',
    'objectidname, objectidyominame, objectiddsc, objectidtypecodename, crm_moneyformatstring',
  ],
};
test('the standard tables have the columns that only SQL has', async () => {
  for (const [table, [present, absent]] of Object.entries(LISTS)) {
    const [{ columns }] = readTdsReply(await tdsQuery(client, `SELECT TOP 0 * FROM ${table}`));
    const types = new Map(columns.map(({ name, info }) => [name, typeName(info)]));
    for (const column of present.split(', ')) {
      const [name, type] = column.split(' ');
      assert.equal(types.get(name), type, `${table}.${name}`);
    }
    for (const name of absent.split(', ')) assert.equal(types.has(name), false, `${table}.${name}`);
  }
});

test('the columns that only SQL has have the recorded values', async () => {
  const currency = harness.store.state.tables.transactioncurrency[0];
  const symbol = currency.currencysymbol;
  await harness.store.transact(() => Object.assign(currency, { currencysymbol: '€', currencyname: 'Euro' }));
  const create = async (route, body) => {
    const { status, body: created } = await harness.call('admin', 'POST', `${route}?$select=createdon`, body);
    assert.equal(status, 201, JSON.stringify(created));
    return created;
  };
  const currencyBind = `/transactioncurrencies(${currency.transactioncurrencyid})`;
  const { contactid } = await create('contacts', { firstname: 'Jo', lastname: 'Contoso' });
  const { accountid } = await create('accounts', { name: 'Contoso Ltd.' });
  await create('accounts', {
    name: 'Contoso Unit',
    'primarycontactid@odata.bind': `/contacts(${contactid})`,
    'parentaccountid@odata.bind': `/accounts(${accountid})`,
    'transactioncurrencyid@odata.bind': currencyBind,
  });
  const names = (lookup) => ['name', 'yominame', 'dsc'].map((suffix) => `${lookup}${suffix}`).join(', ');
  const rowOf = async (columns, name) =>
    readTdsReply(await tdsQuery(client, `SELECT ${columns} FROM account WHERE name = '${name}'`))[0].rows[0];
  assert.deepEqual(await rowOf(names('primarycontactid'), 'Contoso Unit'), ['Jo Contoso', 'Jo Contoso', 0]);
  assert.deepEqual(await rowOf(names('parentaccountid'), 'Contoso Unit'), ['Contoso Ltd.', null, 0]);
  assert.deepEqual(await rowOf(names('parentaccountid'), 'Contoso Ltd.'), [null, null, 0]);
  assert.deepEqual(await rowOf('createdbydsc, owneriddsc, owneridtype, isprivatename', 'Contoso Unit'), [
    0,
    0,
    8,
    'No',
  ]);
  const format = '"€"\u200B###,###,###,##0.00;("€"\u200B###,###,###,##0.00);"€"\u200B0.00';
  assert.deepEqual(
    await rowOf(
      'transactioncurrencyidname, transactioncurrencyiddsc, crm_moneyformatstring, crm_priceformatstring',
      'Contoso Unit',
    ),
    ['Euro', 0, format, format],
  );
  await harness.store.transact(() => Object.assign(currency, { currencysymbol: symbol }));
});

test('SELECT * of a standard table leaves out a column that no read returns, and keeps the label of a yes/no one', async () => {
  const namesOf = async (table) =>
    readTdsReply(await tdsQuery(client, `SELECT TOP 1 * FROM ${table}`))[0].columns.map(({ name }) => name);
  const names = await namesOf('account');
  assert.equal(names.includes('isprivate'), false);
  assert.equal(names.includes('isprivatename'), true);
});

// @test-kind unproven: the columns of most of these tables are not recorded; each is one that the Web API reads
test('SELECT * answers for the other standard tables', async () => {
  for (const table of [
    'contact',
    'systemuser',
    'team',
    'businessunit',
    'annotation',
    'email',
    'task',
    'role',
    'organization',
  ]) {
    const reply = await tdsQuery(client, `SELECT TOP 1 * FROM ${table}`);
    assert.notEqual(reply[0], ERROR, table);
    // The format of the currency stands at the end of a table with money columns only.
    const last = readTdsReply(reply)[0].columns.at(-1).name;
    assert.equal(last === 'crm_priceformatstring', table === 'contact', `${table}: ${last}`);
  }
});
