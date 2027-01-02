// @test-kind contract: capture-data takes ordinary words for no secret, says what it left out, and lets a declaration state that a column is plain text (mirage/docs/hosted-data.md)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { captureOutcome } from '../lib/hosted-data-report.mjs';
import { hostedDataSettings } from '../lib/startup-profiles.mjs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const NAME_OF = '@OData.Community.Display.V1.FormattedValue';
const TABLE_OF = '@Microsoft.Dynamics.CRM.lookuplogicalname';
const COLUMNS = { x_name: 'String', x_code: 'String', x_list: 'Lookup' };
const entry = (declared) => ({ set: { file: 'data/set.json', tables: { x_term: declared } } });

/** A site whose table x_term has one row for each [name, code, name of the list]. */
function siteOf(t, terms, declared = {}) {
  const rows = terms.map(([name, code, list = 'Species'], index) => ({
    x_termid: recordId(index + 1),
    x_name: name,
    x_code: code,
    _x_list_value: recordId(99),
    [`_x_list_value${NAME_OF}`]: list,
    [`_x_list_value${TABLE_OF}`]: 'x_list',
  }));
  const data = {
    x_term: { set: 'x_terms', id: 'x_termid', name: 'x_name', columns: COLUMNS, targets: { x_list: ['x_list'] }, rows },
  };
  return hostedSite(t, { data, mirage: { hostedData: entry({ columns: Object.keys(COLUMNS), ...declared }) } });
}
const capturedTerms = async (site) => {
  const result = await site.captureData();
  return { ...result, terms: result.capture.datasets.set.x_term };
};

test('a word that only contains or resembles a secret word costs a row nothing', async (t) => {
  const names = [
    ...['Turkey', 'Monkey', 'Donkey', 'Secretion from bees', 'Fish (salt water)', 'PASS'],
    ...['Safety study (PASS) category', 'Organisation system key', 'Secretariat', 'Token ring', 'Connection'],
  ];
  const site = siteOf(
    t,
    names.map((name, index) => [name, `1000000000${index}`, name]),
  );
  const { terms } = await capturedTerms(site);
  assert.deepEqual(terms.withheld, []);
  assert.deepEqual(
    terms.rows.map(({ x_name: name, x_list: list }) => [name, list.name]),
    names.map((name) => [name, name]),
  );
});

test('a row named like a credential keeps its lookup, which holds an ID, and loses its text', async (t) => {
  const { terms } = await capturedTerms(siteOf(t, [['Payment API key', 'plain looking words']]));
  assert.deepEqual(terms.withheld, [{ id: recordId(1), name: 'Payment API key', columns: ['x_code'] }]);
  assert.equal(terms.rows[0].x_list.name, 'Species');
});

test('a column name with an ordinary word needs no review, and one that has it is no error', () => {
  for (const column of ['x_secretariat', 'x_keyword', 'x_keyboardlayout', 'x_bypass', 'x_turkeycode']) {
    const read = (declared) => hostedDataSettings(entry({ columns: [column], ...declared }), 'hostedData');
    assert.ok(read({}), column);
    assert.ok(read({ reviewedColumns: [column] }), column);
  }
  // Joined logical names stay refused, since nothing separates their words.
  for (const column of ['x_clientsecretvalue', 'x_licensekey', 'x_keywordapikey', 'x_commonkey', 'x_dbpass'])
    assert.throws(
      () => hostedDataSettings(entry({ columns: [column] }), 'hostedData'),
      new RegExp(`${column}, which marks a secret`),
    );
});

test('the report counts what was left out by table and column, in text and JSON, without a value', async (t) => {
  const marker = 'plain looking words';
  const site = siteOf(t, [
    ['Payment API key', marker],
    ['ClientSecret', marker],
    ['Turkey', '12'],
  ]);
  const captured = await site.captureData();
  const { ok, text } = captureOutcome(captured);
  assert.equal(ok, true);
  assert.match(text, /x_term: 3 rows\n {4}x_code: 2 values not taken/);
  const json = captureOutcome(captured, { json: true }).text;
  assert.deepEqual(JSON.parse(json).datasets.set.x_term.withheldColumns, { x_code: 2 });
  for (const output of [text, json]) assert.equal(output.includes(marker), false);
});

// @test-kind security: a column declared as plain text still loses each value that has the form of a credential
test('plainColumns takes the values of a column whatever its row is called, never one with the form of a credential', async (t) => {
  const secrets = [
    'Server=db;Password=winter7',
    'https://files.example.invalid/a?sig=c2FtcGxlc2FtcGxl1234',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2FtcGxlc2FtcGxl',
    '-----BEGIN PRIVATE KEY----- c2FtcGxl',
    'Bearer c2FtcGxlc2FtcGxl1234',
    `https://files.example.invalid/a?code=${'Ab1'.repeat(14)}`,
    `https://files.example.invalid/a?sig=${'0a1b2c3d'.repeat(8)}`,
    `https://files.example.invalid/a?token=${recordId(7)}`,
    JSON.stringify({ name: 'code', value: 'Ab1'.repeat(14) }),
  ];
  const terms = [
    ['Payment API key', 'K-17'],
    ['ClientSecret', 'Form7LabelsForCustomers2024'],
    ['Orders', 'https://shop.example.invalid/a?token=required1'],
    ['Cattle', '12'],
  ];
  const site = siteOf(t, [...terms, ...secrets.map((secret, index) => [`Row ${index}`, secret])], {
    plainColumns: ['x_code'],
  });
  const captured = await capturedTerms(site);
  assert.deepEqual(
    captured.terms.rows.map(({ x_code: code }) => code),
    [...terms.map(([, code]) => code), ...secrets.map(() => undefined)],
  );
  assert.equal(captured.terms.withheld.length, secrets.length);
  const { text } = captureOutcome(captured);
  assert.match(text, /x_code: 3 values taken by plainColumns, which looked like a secret/);
  const json = JSON.parse(captureOutcome(captured, { json: true }).text);
  assert.deepEqual(json.datasets.set.x_term.plainColumns, { x_code: 3 });
  const { stdout } = await site.compareData('--draft');
  const files = [captured.file, site.file('data/set.json')].map((file) => fs.readFileSync(file, 'utf8'));
  for (const output of [stdout, text, ...files])
    for (const secret of secrets) assert.equal(output.includes(secret), false, secret);
});

test('plainColumns stands for a review too, names declared columns, and an unneeded one is shown', async (t) => {
  const read = (declared) => hostedDataSettings(entry(declared), 'hostedData').set.tables.x_term;
  assert.deepEqual(read({ columns: ['x_key'], plainColumns: ['x_key'] }).plainColumns, ['x_key']);
  assert.throws(
    () => read({ columns: ['x_code'], plainColumns: ['x_other'] }),
    /plainColumns takes names from columns/,
  );
  assert.throws(() => read({ columns: ['x_code'], plainColumns: ['*'] }), /plainColumns takes names from columns/);
  const { text } = captureOutcome(await siteOf(t, [['Cattle', '12']], { plainColumns: ['x_code'] }).captureData());
  assert.match(text, /x_code: plainColumns was not needed/);
});

// @test-kind security: what the capture recognised as a generated key or as the value of a named setting stays protected
test('a generated text, and the value of a setting that is named in one word, are left out without plainColumns', async (t) => {
  const names = ['LicenseKey', 'Smtp/Pass', 'Mail:Token', 'signing_cert'];
  const terms = [['Upload', 'c2FtcGxlU2FtcGxl1234567'], ...names.map((name) => [name, 'plain looking words'])];
  const { terms: found } = await capturedTerms(siteOf(t, terms));
  assert.deepEqual(
    found.withheld.map(({ columns }) => columns),
    terms.map(() => ['x_code']),
  );
});

test('the set of a table is asked for in lower case when the organisation does not know the name of the definition', async (t) => {
  const LINK = 'x_ordertags';
  const columns = { x_orderid: 'Uniqueidentifier', x_tagid: 'Uniqueidentifier' };
  const row = { x_ordertagid: recordId(1), x_orderid: recordId(2), x_tagid: recordId(3) };
  const siteOf = (link, tables) =>
    hostedSite(t, {
      data: { [LINK]: { id: 'x_ordertagid', name: null, columns, rows: [row], ...link } },
      mirage: { hostedData: { links: { file: 'data/links.json', tables } } },
    });
  const asked = ({ requests }) =>
    requests.map(({ url }) => url.pathname.split('/').at(-1)).filter((name) => /tags$/i.test(name));
  const declared = { [LINK]: { columns: Object.keys(columns) } };

  const site = siteOf({ set: 'ordertags', definedSet: 'OrderTags' }, declared);
  const { capture } = await site.captureData();
  assert.deepEqual(asked(site), ['OrderTags', 'ordertags']);
  assert.deepEqual([capture.datasets.links[LINK].rows, capture.datasets.links[LINK].entitySet], [[row], 'ordertags']);

  const served = siteOf({ set: 'OrderTags' }, declared);
  assert.equal((await served.captureData()).capture.datasets.links[LINK].rows.length, 1);
  assert.deepEqual(asked(served), ['OrderTags'], 'a name that answers is not asked for twice');

  for (const [definedSet, why] of [
    ['Other', /has the table, but nothing under the name of its set, Other/],
    [null, /has the table, but gives no address for its rows/],
  ]) {
    const unknown = await siteOf({ set: 'ordertags', definedSet }, declared).captureData();
    assert.match(unknown.capture.notReadable.links[LINK], why);
  }

  const capitals = siteOf({ set: 'ordertags' }, { x_OrderTags: { columns: ['x_OrderId', 'x_tagid'] } });
  assert.deepEqual((await capitals.captureData()).capture.datasets.links[LINK].rows, [row]);
  assert.throws(
    () =>
      hostedDataSettings(
        { links: { file: 'a.json', tables: { ...declared, x_OrderTags: declared[LINK] } } },
        'hostedData',
      ),
    /names x_ordertags twice/,
  );
});

// @test-kind security: capitals do not get around a refusal
test('a declaration with capitals is refused as the same one in lower case', () => {
  const read = (table, column) =>
    hostedDataSettings({ set: { file: 'a.json', tables: { [table]: { columns: [column] } } } }, 'hostedData');
  assert.throws(() => read('Contact', 'fullname'), /personalData: true/);
  assert.throws(() => read('x_Term', 'OwnerId'), /personalData: true/);
  assert.throws(() => read('Adx_SiteSetting', 'adx_value'), /configuration of the site/);
  assert.throws(() => read('x_Term', 'x_ClientSecret'), /marks a secret/);
});
