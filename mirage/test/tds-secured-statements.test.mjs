// @test-kind security: every statement form of the SQL endpoint reads rows and columns through the caller's own permissions; how a live limited user is answered is not recorded
// A Basic User owns one row and may not read the administrator's. It reads x_secret masked and x_hidden not at all. Each
// form the endpoint accepts beside a plain SELECT must show its own row only, never a clear value, and refuse the masked
// column where the form compares, orders, groups or aggregates it. The hidden column reads as NULL everywhere. Invented schema, loopback only.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { readTdsReply, tdsLogin, tdsQuery, utf16 } from './support/tds-client.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const ERROR = 0xaa;
const MASKED_OPERAND = 'Filtering on masked attributes without the read unmasked column permission is not allowed.';
const OWN = { name: 'Own', secret: 'OWN-SECRET-123', hidden: 'OWN-HIDDEN-1', shown: '***********123' };
const OTHER = { name: 'Other', secret: 'OTHER-SECRET-456', hidden: 'OTHER-HIDDEN-2' };
const CLEAR = [OWN.secret, OWN.hidden, OTHER.name, OTHER.secret, OTHER.hidden];
const certificate = createSelfSignedCertificate();
const id = (n) => `77777777-7777-4777-8777-0000000000${n}`;
let harness;
const clients = {};

const userOf = (tables, { appId }) =>
  tables.systemuser.find((row) => String(row.applicationid ?? '').toLowerCase() === appId).systemuserid;

before(async () => {
  const secured = { dataverseType: 'nvarchar', columnMetadata: { isSecured: true } };
  harness = await startSecuredOrganization({
    envPrefix: 'PAQ_TDS_FORMS',
    apps: { admin: APPS.admin, basic: APPS.basic },
    tls: certificate,
    mappings: {
      x_item: {
        logicalName: 'x_item',
        entitySet: 'x_items',
        idColumn: 'x_itemid',
        nameColumn: 'x_name',
        ownership: 'UserOwned',
        fields: {
          x_name: { dataverseType: 'nvarchar' },
          x_secret: secured,
          x_hidden: secured,
          x_person: { dataverseType: 'lookup', targets: ['systemuser'], columnMetadata: { isSecured: true } },
          transactioncurrencyid: {
            dataverseType: 'lookup',
            targets: ['transactioncurrency'],
            columnMetadata: { isSecured: true },
          },
          ownerid: { dataverseType: 'lookup' },
        },
      },
    },
  });
  for (const [who, { name }] of [
    ['admin', OTHER],
    ['basic', OWN],
  ])
    assert.equal((await harness.call(who, 'POST', 'x_items', { x_name: name })).status, 201);
  await harness.store.transact(() => {
    const { tables } = harness.store.state;
    for (const row of tables.x_item) {
      const { secret, hidden } = row.x_name === OWN.name ? OWN : OTHER;
      const x_person = { id: userOf(tables, APPS.admin), logical_name: 'systemuser' };
      const transactioncurrencyid = tables.transactioncurrency[0].transactioncurrencyid;
      Object.assign(row, { x_secret: secret, x_hidden: hidden, x_person, transactioncurrencyid });
    }
    const profile = { id: id('a1') };
    (tables.fieldsecurityprofile ??= []).push({ fieldsecurityprofileid: profile.id, name: 'Invented' });
    (tables.systemuserprofiles ??= []).push({
      systemuserprofileid: id('a2'),
      systemuserid: { id: userOf(tables, APPS.basic) },
      fieldsecurityprofileid: profile,
    });
    (tables.fieldpermission ??= []).push({
      fieldpermissionid: id('a3'),
      fieldsecurityprofileid: profile,
      entityname: 'x_item',
      attributelogicalname: 'x_secret',
      canread: 4,
      cancreate: 0,
      canupdate: 0,
      canreadunmasked: 0,
    });
    (tables.maskingrule ??= []).push({
      maskingruleid: id('b1'),
      name: 'x_InventedLastThree',
      regularexpression: '.(?=.{3})',
      maskedcharacter: '*',
    });
    (tables.attributemaskingrule ??= []).push({
      attributemaskingruleid: id('b2'),
      entityname: 'x_item',
      attributelogicalname: 'x_secret',
      maskingruleid: { id: id('b1'), logical_name: 'maskingrule' },
    });
  });
  for (const who of ['admin', 'basic'])
    clients[who] = (await tdsLogin(harness.transport.tdsPort, harness.tokens[who], certificate.cert)).client;
});
after(async () => {
  for (const client of Object.values(clients)) client.close();
  await harness?.close();
});

async function rows(who, sql) {
  const reply = await tdsQuery(clients[who], sql);
  if (who === 'basic')
    for (const clear of CLEAR) assert.equal(reply.indexOf(utf16(clear)), -1, `${sql} shows ${clear}`);
  return readTdsReply(reply).map((set) => set.rows);
}

// [statement, the limited user's result sets, the administrator's]. The second proves that the form reads the rows.
const ROW_FORMS = [
  ['SELECT x_name FROM x_item; SELECT COUNT(*) FROM x_item', [[['Own']], [[1]]], [[['Other'], ['Own']], [[2]]]],
  ["IF EXISTS (SELECT 1 FROM x_item WHERE x_name = 'Other') SELECT 1 AS a ELSE SELECT 0 AS a", [[[0]]], [[[1]]]],
  ['IF (SELECT COUNT(*) FROM x_item) > 1 SELECT 1 AS a ELSE SELECT 0 AS a', [[[0]]], [[[1]]]],
  ['BEGIN SELECT x_name FROM x_item END', [[['Own']]], [[['Other'], ['Own']]]],
  [
    'BEGIN TRY SELECT 1 / 0 AS a END TRY BEGIN CATCH SELECT x_name FROM x_item END CATCH',
    [[['Own']]],
    [[['Other'], ['Own']]],
  ],
  ['SELECT x_name FROM x_item INTERSECT SELECT x_name FROM x_item', [[['Own']]], [[['Other'], ['Own']]]],
  ["SELECT x_name FROM x_item EXCEPT SELECT 'none'", [[['Own']]], [[['Other'], ['Own']]]],
  ["SELECT 'Other' AS a INTERSECT SELECT x_name FROM x_item", [[]], [[['Other']]]],
  [
    'SELECT x_name, x_name FROM x_item',
    [[['Own', 'Own']]],
    [
      [
        ['Other', 'Other'],
        ['Own', 'Own'],
      ],
    ],
  ],
  ['SELECT ROW_NUMBER() OVER (ORDER BY x_name) FROM x_item', [[[1n]]], [[[1n], [2n]]]],
  ['SELECT LAG(x_name) OVER (ORDER BY x_name) FROM x_item', [[[null]]], [[['Other'], [null]]]],
  ['SELECT LEAD(x_name) OVER (ORDER BY x_name) FROM x_item', [[[null]]], [[['Own'], [null]]]],
  ['SELECT CHECKSUM_AGG(LEN(x_name)) FROM x_item', [[[3]]], [[[6]]]],
  ['SELECT APPROX_COUNT_DISTINCT(x_name) FROM x_item', [[[1n]]], [[[2n]]]],
  [
    'SELECT x_name, GROUPING(x_name), COUNT(*) FROM x_item GROUP BY x_name WITH ROLLUP',
    [
      [
        ['Own', 0, 1],
        [null, 1, 1],
      ],
    ],
    [
      [
        ['Other', 0, 1],
        ['Own', 0, 1],
        [null, 1, 2],
      ],
    ],
  ],
  ['SELECT x_name FROM x_item ORDER BY x_name OFFSET 1 ROWS', [[]], [[['Own']]]],
  ['SELECT x_name FROM x_item WITH (NOLOCK) OPTION (MAXDOP 1)', [[['Own']]], [[['Other'], ['Own']]]],
  [
    'SELECT q.v FROM x_item i CROSS APPLY (SELECT value AS v FROM STRING_SPLIT(i.x_name, CHAR(119))) AS q',
    [[['O'], ['n']]],
    [[['O'], ['Other'], ['n']]],
  ],
  [
    'SELECT q.v FROM x_item i CROSS APPLY (SELECT v FROM (VALUES (i.x_name)) AS w(v)) AS q',
    [[['Own']]],
    [[['Other'], ['Own']]],
  ],
  ['SELECT COUNT(*) OVER () FROM x_item', [[[1]]], [[[2], [2]]]],
  ['SELECT MAX(x_name) OVER () FROM x_item', [[['Own']]], [[['Own'], ['Own']]]],
  ['SELECT CHECKSUM_AGG(LEN(x_name)) OVER () FROM x_item', [[[3]]], [[[6], [6]]]],
  ['SELECT SUM(COUNT(*)) OVER () FROM x_item GROUP BY x_name', [[[1]]], [[[2], [2]]]],
  ['SELECT CUME_DIST() OVER (ORDER BY x_name) FROM x_item', [[[1]]], [[[0.5], [1]]]],
  ['SELECT PERCENT_RANK() OVER (ORDER BY x_name) FROM x_item', [[[0]]], [[[0], [1]]]],
  ['SELECT FIRST_VALUE(x_name) OVER (ORDER BY x_name) FROM x_item', [[['Own']]], [[['Other'], ['Other']]]],
  [
    'SELECT LAST_VALUE(x_name) OVER (ORDER BY x_name ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING) FROM x_item',
    [[['Own']]],
    [[['Own'], ['Own']]],
  ],
  ['SELECT q.v FROM x_item UNPIVOT (v FOR k IN (x_name)) AS q', [[['Own']]], [[['Other'], ['Own']]]],
  ['SELECT CHECKSUM(LEN(x_name)) FROM x_item', [[[3]]], [[[3], [5]]]],
  ['SELECT x_name FROM x_item (NOLOCK)', [[['Own']]], [[['Other'], ['Own']]]],
  [
    "SELECT x_name FROM x_item WITH (READUNCOMMITTED, INDEX(1), FORCESEEK) OPTION (RECOMPILE, LABEL = 'x')",
    [[['Own']]],
    [[['Other'], ['Own']]],
  ],
  [
    'SELECT a.x_name FROM x_item AS a INNER HASH JOIN x_item AS b ON a.x_itemid = b.x_itemid',
    [[['Own']]],
    [[['Other'], ['Own']]],
  ],
  ...[
    'TRANSACTION ISOLATION LEVEL READ UNCOMMITTED',
    'ANSI_NULLS OFF',
    'LANGUAGE German',
    'ROWCOUNT 5',
    'SHOWPLAN_ALL ON',
    'STATISTICS IO ON',
  ].map((option) => [`SET ${option}; SELECT x_name FROM x_item`, [[['Own']]], [[['Other'], ['Own']]]]),
  ['SET FMTONLY ON; SELECT x_name FROM x_item', [[]], [[]]],
  ['SET NOEXEC ON; SELECT x_name FROM x_item', [], []],
];
// The rows of a form without ORDER BY have no order of their own.
const sorted = (sets) => sets.map((set) => set.toSorted((a, b) => (String(a) < String(b) ? -1 : 1)));

test('each form reads the rows the caller may read, and no others', async () => {
  for (const [sql, limited, everything] of ROW_FORMS) {
    assert.deepEqual(sorted(await rows('basic', sql)), sorted(limited), sql);
    assert.deepEqual(sorted(await rows('admin', sql)), sorted(everything), sql);
  }
});

// Each form that shows a column shows what a plain SELECT shows: the mask, and nothing of a hidden column.
const SHOWN_FORMS = [
  ['SELECT x_secret, x_secret, x_hidden, x_hidden FROM x_item', [OWN.shown, OWN.shown, null, null]],
  ['IF 1 = 1 SELECT x_secret, x_hidden FROM x_item', [OWN.shown, null]],
  [
    'BEGIN TRY SELECT 1 / 0 AS a END TRY BEGIN CATCH SELECT x_secret, x_hidden FROM x_item END CATCH',
    [OWN.shown, null],
  ],
  ['SELECT x_name FROM x_item; SELECT x_secret, x_hidden FROM x_item', [OWN.shown, null]],
  ['SELECT x_secret, x_hidden FROM x_item ORDER BY x_name OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY', [OWN.shown, null]],
  [
    "SELECT LAG(x_secret, 0) OVER (ORDER BY x_name), LAG(x_hidden, 0, 'none') OVER (ORDER BY x_name) FROM x_item",
    [OWN.shown, null],
  ],
  [
    'SELECT q.a, q.b FROM x_item i CROSS APPLY (SELECT a, b FROM (VALUES (i.x_secret, i.x_hidden)) AS w(a, b)) AS q',
    [OWN.shown, null],
  ],
  ["SELECT q.v FROM x_item i CROSS APPLY (SELECT value AS v FROM STRING_SPLIT(i.x_secret, '#')) AS q", [OWN.shown]],
  ...['FIRST_VALUE', 'LAST_VALUE'].map((name) => [
    `SELECT ${name}(x_secret) OVER (ORDER BY x_name), ${name}(x_hidden) OVER (ORDER BY x_name) FROM x_item`,
    [OWN.shown, null],
  ]),
  ['SELECT COUNT(x_secret) OVER (), COUNT(x_hidden) OVER () FROM x_item', [1, 0]],
  ['SELECT q.v, q.k FROM x_item UNPIVOT (v FOR k IN (x_secret, x_hidden)) AS q', [OWN.shown, 'x_secret']],
  ['SELECT q.x_secret, q.x_hidden FROM x_item UNPIVOT (v FOR k IN (x_name)) AS q', [OWN.shown, null]],
  ['SET ANSI_WARNINGS OFF; SELECT x_secret, x_hidden FROM x_item (NOLOCK)', [OWN.shown, null]],
];
test('each form shows a masked column masked and a hidden column empty', async () => {
  for (const [sql, row] of SHOWN_FORMS) assert.deepEqual((await rows('basic', sql)).at(-1), [row], sql);
});

test('the columns beside a hidden lookup are empty with it', async () => {
  const names = ['x_person', 'x_personname', 'x_personyominame'];
  assert.deepEqual(await rows('basic', `SELECT ${names} FROM x_item`), [[[null, null, null]]]);
  assert.deepEqual(await rows('basic', `SELECT k FROM x_item UNPIVOT (v FOR k IN (${names.slice(1)})) AS q`), [[]]);
  assert.deepEqual(await rows('basic', 'SELECT COUNT(x_personyominame) OVER () FROM x_item'), [[[0]]]);
  const [[person]] = await rows('admin', `SELECT ${names} FROM x_item`);
  assert.ok(person.every(Boolean), 'the administrator reads all three');
});

test('the format of a hidden currency is empty with it, and no answer depends on the currency', async () => {
  const columns = 'transactioncurrencyid, transactioncurrencyidname, crm_moneyformatstring, crm_priceformatstring';
  const shown = `SELECT ${columns} FROM x_item`;
  assert.deepEqual(await rows('basic', shown), [[[null, null, null, null]]]);
  const [[row]] = await rows('admin', shown);
  assert.ok(row.every(Boolean), 'the administrator reads all four');
  assert.deepEqual(await rows('basic', 'SELECT owneriddsc FROM x_item'), [[[0]]]); // the same for every row
  const statements = [
    shown,
    "SELECT x_name FROM x_item WHERE crm_moneyformatstring LIKE '%0%'",
    'SELECT x_name FROM x_item WHERE crm_priceformatstring IS NULL',
    'SELECT COUNT(*) FROM x_item GROUP BY crm_moneyformatstring',
    'SELECT CHECKSUM(crm_moneyformatstring), CHECKSUM(transactioncurrencyid), CHECKSUM(*) FROM x_item',
  ];
  const before = await answersWith({}, statements);
  assert.deepEqual(await answersWith({ transactioncurrencyid: null }, statements), before);
});

test('the checksum of a hidden column is that of NULL, whatever type the column has', async () => {
  for (const column of ['x_hidden', 'x_person', 'transactioncurrencyid'])
    assert.deepEqual(
      await rows('basic', `SELECT CHECKSUM(${column}), BINARY_CHECKSUM(${column}) FROM x_item`),
      [[[2147483647, 2147483647]]],
      column,
    );
});

// Each operand position of the forms.
const OPERANDS = [
  (c) => `IF EXISTS (SELECT 1 FROM x_item WHERE ${c} LIKE 'OWN%') SELECT 1 AS a ELSE SELECT 0 AS a`,
  (c) => `IF (SELECT MAX(${c}) FROM x_item) > 'A' SELECT 1 AS a`,
  (c) => `SELECT 1 AS a; SELECT x_name FROM x_item WHERE ${c} = 'x'`,
  (c) => `BEGIN SELECT x_name FROM x_item ORDER BY ${c} END`,
  (c) => `BEGIN TRY SELECT x_name FROM x_item WHERE ${c} = 'x' END TRY BEGIN CATCH SELECT 1 AS a END CATCH`,
  (c) => `SELECT ${c} FROM x_item INTERSECT SELECT 'OWN-SECRET-123'`,
  (c) => `SELECT 'OWN-SECRET-123' AS a INTERSECT SELECT ${c} FROM x_item`,
  (c) => `SELECT ${c} FROM x_item EXCEPT SELECT 'OWN-SECRET-123'`,
  (c) => `SELECT 'OWN-SECRET-123' AS a EXCEPT SELECT ${c} FROM x_item`,
  (c) => `SELECT ROW_NUMBER() OVER (ORDER BY ${c}) FROM x_item`,
  (c) => `SELECT ROW_NUMBER() OVER (PARTITION BY ${c} ORDER BY x_name) FROM x_item`,
  (c) => `SELECT x_name FROM x_item ORDER BY PERCENT_RANK() OVER (ORDER BY ${c})`,
  (c) => `SELECT CUME_DIST() OVER (ORDER BY ${c}) FROM x_item`,
  (c) => `SELECT FIRST_VALUE(x_name) OVER (ORDER BY ${c}) FROM x_item`,
  (c) => `SELECT LAST_VALUE(x_name) OVER (PARTITION BY ${c} ORDER BY x_name) FROM x_item`,
  (c) => `SELECT x_name FROM x_item ORDER BY FIRST_VALUE(${c}) OVER (ORDER BY x_name)`,
  (c) => `SELECT MIN(${c}) OVER () FROM x_item`,
  (c) => `SELECT MAX(${c}) OVER (ORDER BY x_name ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) FROM x_item`,
  (c) => `SELECT SUM(LEN(${c})) OVER () FROM x_item`,
  (c) => `SELECT CHECKSUM_AGG(CHECKSUM(${c})) OVER () FROM x_item`,
  (c) => `SELECT COUNT(*) OVER (PARTITION BY ${c}) FROM x_item`,
  (c) => `SELECT COUNT(x_name) OVER (ORDER BY ${c}) FROM x_item`,
  (c) => `SELECT x_name FROM x_item WHERE CHECKSUM(${c}) = CHECKSUM('OWN-SECRET-123')`,
  (c) => `SELECT x_name FROM x_item WHERE BINARY_CHECKSUM(x_name, ${c}) = 1`,
  (c) => `SELECT x_name FROM x_item ORDER BY CHECKSUM(${c})`,
  (c) => `SELECT COUNT(*) FROM x_item GROUP BY CHECKSUM(${c})`,
  (c) => `SELECT x_name FROM (SELECT x_name, CHECKSUM(${c}) AS v FROM x_item) AS q WHERE q.v = 1`,
  (c) =>
    `SELECT x_name FROM (SELECT x_name, CHECKSUM(*) AS v FROM (SELECT x_name, ${c} FROM x_item) AS p) AS q WHERE q.v = 1`,
  (c) =>
    `SELECT x_name FROM (SELECT x_name, LAG(${c}, 0) OVER (ORDER BY x_name) AS v FROM x_item) AS q WHERE q.v = 'x'`,
  (c) => `SELECT q.k FROM x_item UNPIVOT (v FOR k IN (${c})) AS q WHERE q.v = 'OWN-SECRET-123'`,
  (c) => `SELECT q.k FROM x_item UNPIVOT (v FOR k IN (x_name, ${c})) AS q ORDER BY q.v`,
  (c) => `SELECT q.k FROM x_item UNPIVOT (v FOR k IN (x_name)) AS q WHERE q.${c} = 'x'`,
  (c) => `SELECT a.x_name FROM x_item AS a INNER HASH JOIN x_item AS b ON a.${c} = b.${c}`,
  (c) => `SELECT x_name FROM x_item WITH (NOLOCK) WHERE ${c} = 'x' OPTION (RECOMPILE)`,
  (c) => `SET ANSI_NULLS OFF; SELECT x_name FROM x_item WHERE ${c} = 'x'`,
  (c) => `SET ROWCOUNT 1; SELECT x_name FROM x_item ORDER BY ${c}`,
  (c) => `SELECT LEAD(x_name) OVER (ORDER BY x_name, ${c}) FROM x_item`,
  (c) => `SELECT CHECKSUM_AGG(CHECKSUM(${c})) FROM x_item`,
  (c) => `SELECT APPROX_COUNT_DISTINCT(${c}) FROM x_item`,
  (c) => `SELECT GROUPING(${c}) FROM x_item GROUP BY ${c} WITH ROLLUP`,
  (c) => `SELECT x_name FROM x_item ORDER BY ${c} OFFSET 0 ROWS`,
  (c) => `SELECT q.* FROM x_item PIVOT (MAX(${c}) FOR x_name IN ([Own])) AS q`,
  (c) => `SELECT q.* FROM x_item PIVOT (COUNT(x_itemid) FOR ${c} IN ([OWN-SECRET-123])) AS q`,
  (c) => `SELECT x_name FROM x_item i WHERE EXISTS (SELECT 1 FROM (VALUES (i.${c})) AS w(v) WHERE w.v = 'x')`,
  (c) =>
    `SELECT x_name FROM x_item i WHERE EXISTS (SELECT 1 FROM STRING_SPLIT(i.${c}, '-') AS s WHERE s.value = 'OWN')`,
];
test('each form refuses a masked column as an operand', async () => {
  for (const form of OPERANDS) {
    const sql = form('x_secret');
    const reply = await tdsQuery(clients.basic, sql);
    assert.equal(reply[0], ERROR, sql);
    assert.equal(reply.readUInt32LE(3), 50000, sql);
    assert.notEqual(reply.indexOf(utf16(MASKED_OPERAND)), -1, sql);
    readTdsReply(await tdsQuery(clients.admin, sql)); // the same statement runs for the administrator
  }
});

// The answers of the limited user to the statements while its row holds the values, and after that its row as it was.
async function answersWith(values, statements) {
  const row = harness.store.state.tables.x_item.find((item) => item.x_name === OWN.name);
  const { transactioncurrencyid } = row;
  await harness.store.transact(() => Object.assign(row, values));
  try {
    const replies = [];
    for (const sql of statements) {
      const reply = await tdsQuery(clients.basic, sql);
      // An error ends with the request and the time, which are never the same: its number and text count.
      const text = () => reply.toString('utf16le', 11, 11 + reply.readUInt16LE(9) * 2).split('\nRequestId: ')[0];
      const answer = reply[0] === ERROR ? [reply.readInt32LE(3), text()] : reply.toString('hex');
      replies.push(answer);
    }
    return replies;
  } finally {
    await harness.store.transact(() =>
      Object.assign(row, { x_secret: OWN.secret, x_hidden: OWN.hidden, transactioncurrencyid }),
    );
  }
}

// Forms that are not refused for a masked column, as they work on what the caller reads.
const COMPUTED = [
  (c) => `SELECT CASE WHEN CHECKSUM(${c}) = CHECKSUM('OWN-SECRET-123') THEN 1 ELSE 0 END FROM x_item`,
  (c) => `SELECT COUNT(CASE WHEN ${c} = 'OWN-SECRET-123' THEN 1 END) OVER () FROM x_item`,
  (c) => `SELECT CHECKSUM(${c}) FROM x_item`,
  (c) => `SELECT BINARY_CHECKSUM(x_name, ${c}) FROM x_item`,
  (c) => `SELECT CHECKSUM(*) FROM (SELECT ${c} FROM x_item) AS q`,
  (c) => `SELECT CHECKSUM(LAG(${c}, 0) OVER (ORDER BY x_name)) FROM x_item`,
  () => 'SELECT CHECKSUM(*), BINARY_CHECKSUM(*) FROM x_item',
];

test('no form answers differently for another value of a hidden column', async () => {
  const statements = [...OPERANDS, ...COMPUTED].map((form) => form('x_hidden'));
  const before = await answersWith({}, statements);
  // What the operands compare with, and no value at all.
  for (const value of ['OWN-SECRET-123', null])
    assert.deepEqual(await answersWith({ x_hidden: value }, statements), before);
});

test('no form tells two values with the same mask apart', async () => {
  const statements = [
    ...COMPUTED.map((form) => form('x_secret')),
    ...SHOWN_FORMS.map(([sql]) => sql),
    'SELECT DATALENGTH(v), k FROM x_item UNPIVOT (v FOR k IN (x_name, x_secret)) AS q',
  ];
  const before = await answersWith({}, statements);
  assert.deepEqual(await answersWith({ x_secret: 'XYZ-ANOTHE-123' }, statements), before);
  assert.notDeepEqual(await answersWith({ x_secret: 'OWN-SECRET-124' }, statements), before);
  assert.deepEqual(await rows('basic', 'SELECT CHECKSUM(x_secret) FROM x_item'), [
    (await rows('basic', `SELECT CHECKSUM('${OWN.shown}')`))[0],
  ]);
});

test('PIVOT groups by the columns it does not name, so a masked one among them is refused', async () => {
  const sql = 'SELECT q.x_name FROM x_item PIVOT (COUNT(x_itemid) FOR ownerid IN ([a])) AS q';
  assert.equal((await tdsQuery(clients.basic, sql)).readUInt32LE(3), 50000);
  assert.equal((await rows('admin', sql))[0].length, 2);
});
