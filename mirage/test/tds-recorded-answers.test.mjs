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
];

test('a refused statement answers 40000 with a JSON message, and the connection stays usable', async () => {
  for (const [sql, text] of REFUSED) {
    const error = errorOf(await tdsQuery(client, sql));
    assert.deepEqual([error.number, error.class, error.state], [40000, 16, 1], sql);
    const [json, request, time, ...rest] = error.message.split('\n');
    assert.deepEqual(JSON.parse(json), { Message: text }, sql);
    assert.match(request, /^RequestId: TDS;[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12};\d+$/, sql);
    assert.match(time, /^Time: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/, sql);
    assert.deepEqual(rest, []);
    assert.deepEqual(readTdsReply(await tdsQuery(client, 'SELECT 1 AS a'))[0].rows, [[1]], `after ${sql}`);
  }
});

const CONVERSION =
  "Database type value conversion failed; Database exception details: The value '[REDACTED]' of type 'varchar' cannot be converted to type 'int'..";
test('an error of a running query answers 40001 with plain text', async () => {
  for (const [sql, message] of [
    ['SELECT 1 / 0 AS a', 'Divide by zero error encountered.'],
    ["SELECT CAST('x' AS int) AS a", CONVERSION],
    ["SELECT CONVERT(int, 'x') AS a", CONVERSION],
    ['SELECT CAST(99999999999 AS int) AS a', 'Arithmetic overflow error converting expression to data type int.'],
    [
      "SELECT CAST('2026-13-45' AS datetime) AS a",
      'The conversion of a varchar data type to a datetime data type resulted in an out-of-range value.',
    ],
  ])
    assert.deepEqual(errorOf(await tdsQuery(client, sql)), { number: 40001, state: 1, class: 16, message }, sql);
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
    [['x_count int', 'createdon datetime2', 'a int'], []],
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
    const message = 'Login failed: Request is not authenticated.';
    assert.deepEqual(errorOf(await sqlLogin.next()), { number: 18456, state: 1, class: 14, message });
  } finally {
    sqlLogin.close();
  }
  const login = await tdsLogin(harness.transport.tdsPort, 'not-a-token', certificate.cert);
  login.client.close();
  const { message, ...error } = errorOf(login.reply);
  assert.deepEqual(error, { number: 18456, state: 1, class: 14 });
  assert.match(message, /^Login failed: IDX12729: Unable to decode the header /);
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
    const { message, ...error } = errorOf(await tdsQuery(connection, 'SELECT 1 AS a'));
    assert.deepEqual(error, { number: 40000, state: 1, class: 16 });
    assert.match(message, /\nRequestId: TDS;\S+;\d+\nTime: \S+$/);
    assert.equal(message.split('\n')[0], DISABLED);
  };
  await switchTo(false);
  const { client: fresh, reply } = await tdsLogin(harness.transport.tdsPort, harness.tokens.admin, certificate.cert);
  try {
    assert.notEqual(reply[0], ERROR, 'the login succeeds');
    await refused(fresh);
    await refused(client); // open since before the switch
    await switchTo(true);
    for (const connection of [fresh, client])
      assert.deepEqual(readTdsReply(await tdsQuery(connection, 'SELECT 1 AS a'))[0].rows, [[1]]);
  } finally {
    fresh.close();
  }
});

// @test-kind observation: recorded 2026-12, seen once beside the endpoint switch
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
