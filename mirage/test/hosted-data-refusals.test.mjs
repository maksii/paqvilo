// @test-kind security: capture-data sends GET requests for declared tables and columns only, refuses what marks a secret or a person, and never reads a caution environment (mirage/docs/hosted-data.md)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { hostedDataSettings } from '../lib/startup-profiles.mjs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const STORE = '.paqvilo/hosted-data/contoso/dev.json';
const entry = (table, more = {}) => ({ set: { file: 'data/set.json', tables: { [table]: more } } });
const table = (columns, more = {}) => ({
  ...{ set: 'x_texts', id: 'x_textid', name: 'x_name', columns, rows: [] },
  ...more,
});
const siteOf = (t, { columns = ['x_name'], declared = {}, data, ...options } = {}) =>
  hostedSite(t, {
    data: { x_text: data },
    mirage: { hostedData: entry('x_text', { columns, ...declared }) },
    ...options,
  });
/** The capture is refused with this code, after no request for a row, and nothing is stored. */
async function refuses(site, code, message) {
  await assert.rejects(site.captureData(), (error) => {
    assert.equal(error.code, code, error.message);
    assert.match(error.message, message);
    return true;
  });
  assert.equal(
    site.requests.some(({ url }) => url.pathname.endsWith('/x_texts')),
    false,
  );
  assert.equal(fs.existsSync(site.file(STORE)), false);
}

const REFUSED = {
  'no columns': [entry('x_text'), /columns must be a list/],
  'an empty list of columns': [entry('x_text', { columns: [] }), /columns must name each column/],
  'every column': [entry('x_text', { columns: ['*'] }), /logical names of columns/],
  'a column that marks a secret': [
    entry('x_text', { columns: ['x_name', 'x_apikey'] }),
    /x_apikey, which marks a secret/,
  ],
  'a password column': [entry('x_text', { columns: ['x_password'] }), /marks a secret/],
  'a bare key column': [
    entry('x_text', { columns: ['x_name', 'x_key'] }),
    /x_key, which marks a secret\. Name it in reviewedColumns .*you confirm that the column holds no password/,
  ],
  'a review of another column': [
    entry('x_text', { columns: ['x_key', 'x_token'], reviewedColumns: ['x_key'] }),
    /x_token, which marks a secret/,
  ],
  'a review of a column that is not declared': [
    entry('x_text', { columns: ['x_name'], reviewedColumns: ['x_key'] }),
    /reviewedColumns takes names from columns .* x_key is not/,
  ],
  'a review that is not needed': [
    entry('x_text', { columns: ['x_name'], reviewedColumns: ['x_name'] }),
    /reviewedColumns takes names/,
  ],
  'a review by pattern': [entry('x_text', { columns: ['x_key'], reviewedColumns: ['*'] }), /marks a secret/],
  'a contact without acknowledgement': [entry('contact', { columns: ['fullname'] }), /personalData: true/],
  'users without acknowledgement': [entry('systemuser', { columns: ['fullname'] }), /personalData: true/],
  'an owner without acknowledgement': [entry('x_text', { columns: ['ownerid'] }), /ownerid holds or names people/],
  'a modifier without acknowledgement': [entry('x_text', { columns: ['modifiedby'] }), /personalData: true/],
  'site settings as a table': [entry('adx_sitesetting', { columns: ['adx_value'] }), /configuration of the site/],
  'components as a table': [entry('powerpagecomponent', { columns: ['content'] }), /configuration of the site/],
  'variables as a table': [entry('environmentvariablevalue', { columns: ['value'] }), /configuration of the site/],
  'a key that does not exist': [entry('x_text', { columns: ['x_name'], allColumns: true }), /Unknown setting/],
  'too high a limit': [entry('x_text', { columns: ['x_name'], limit: 50_001 }), /from 1 to 50000/],
  'records of another kind': [{ set: { records: { webrole: ['Readers'] } } }, /Unknown setting/],
};
for (const [name, [value, message]] of Object.entries(REFUSED))
  test(`a declaration with ${name} is refused`, () =>
    assert.throws(() => hostedDataSettings(value, 'mirage.hostedData'), message));

test('the acknowledgement makes a personal table and a user column readable', () => {
  const personalData = true;
  assert.ok(hostedDataSettings(entry('contact', { columns: ['fullname'], personalData }), 'hostedData'));
  assert.ok(hostedDataSettings(entry('x_text', { columns: ['ownerid'], personalData }), 'hostedData'));
});

test('only GET requests are sent, for the declared tables and columns, and nothing else is stored', async (t) => {
  const row = { x_textid: recordId(1), x_name: 'Greeting', x_note: 'undeclared marker', _ownerid_value: recordId(9) };
  const data = table({ x_name: 'String', x_note: 'Memo' }, { rows: [row] });
  const site = siteOf(t, { data, declared: { filter: 'statecode eq 0' } });
  const { capture } = await site.captureData();
  assert.deepEqual([...new Set(site.requests.map(({ method }) => method))], ['GET']);
  const resources = site.requests.map(({ url }) => decodeURIComponent(url.pathname.split('/v9.2/')[1]));
  const definition = "EntityDefinitions(LogicalName='x_text')";
  const formats = `${definition}/Attributes/Microsoft.Dynamics.CRM.StringAttributeMetadata`;
  assert.deepEqual(resources.slice(-3), [definition, formats, 'x_texts']);
  const guard = resources.slice(0, -3).map((resource) => resource.replace(/\(.*/, ''));
  assert.deepEqual(guard, ['adx_websites', 'powerpagesites', 'WhoAmI', 'systemusers']);
  const { searchParams } = site.requests.at(-1).url;
  assert.equal(searchParams.get('$select'), 'x_textid,x_name');
  assert.equal(searchParams.get('$filter'), 'statecode eq 0');
  assert.deepEqual(capture.datasets.set.x_text.rows, [{ x_textid: recordId(1), x_name: 'Greeting' }]);
  assert.doesNotMatch(fs.readFileSync(site.file(STORE), 'utf8'), /undeclared marker|ownerid/);
});

test('a filter cannot add a query option', async (t) => {
  const filter = "x_name eq 'a'&$select=x_note#";
  const site = siteOf(t, { data: table({ x_name: 'String' }), declared: { filter } });
  await site.captureData();
  const { searchParams, hash } = site.requests.at(-1).url;
  assert.deepEqual(
    [searchParams.getAll('$select'), searchParams.get('$filter'), hash],
    [['x_textid,x_name'], filter, ''],
  );
});

test('a column that the organisation does not have, protects or cannot give is refused before a row is read', async (t) => {
  const cases = [
    [{ x_other: 'String' }, /x_name of x_text does not exist/],
    [{ x_name: { AttributeType: 'String', IsSecured: true } }, /column security/],
    [{ x_name: { AttributeType: 'Virtual', AttributeTypeName: { Value: 'FileType' } } }, /FileType/],
  ];
  for (const [columns, message] of cases) await refuses(siteOf(t, { data: table(columns) }), 'column_refused', message);
});

test('a lookup to people needs the acknowledgement', async (t) => {
  const data = table({ x_name: 'Lookup' }, { targets: { x_name: ['x_region', 'contact'] } });
  await refuses(siteOf(t, { data }), 'column_refused', /can name rows of contact.*personalData: true/);
  await siteOf(t, { data, declared: { personalData: true } }).captureData();
});

test('no row of a table above its limit is stored, shown or drafted, and the capture says that it is missing', async (t) => {
  const rows = [1, 2, 3].map((number) => ({ x_textid: recordId(number), x_name: `Marker ${number}` }));
  const site = siteOf(t, { data: table({ x_name: 'String' }, { rows }), declared: { limit: 2 } });
  const { capture } = await site.captureData();
  assert.deepEqual(capture.datasets, { set: {} });
  assert.deepEqual(capture.tooLarge, { set: { x_text: { limit: 2, rows: 3, more: false } } });
  const { stdout, comparison } = await site.compareData('--draft');
  assert.deepEqual(
    comparison.findings.map(({ code, severity }) => [code, severity]),
    [['HOSTED_VALUE_NOT_READABLE', 'warning']],
  );
  assert.equal(fs.existsSync(site.file('data/set.json')), false);
  for (const text of [stdout, fs.readFileSync(site.file(STORE), 'utf8')]) assert.doesNotMatch(text, /Marker/);
});

test('a value that looks like a secret, or whose row is named like one, is left out everywhere and reported', async (t) => {
  const markers = ['Server=db;Password=winter7', 'plain looking words', 'AccountKey=c2FtcGxlc2FtcGxl'];
  const rows = [
    { x_textid: recordId(1), x_name: 'Mail server', x_value: markers[0] },
    { x_textid: recordId(2), x_name: 'Payment API key', x_value: markers[1] },
    { x_textid: recordId(3), x_name: 'Greeting', x_value: 'Good morning' },
    { x_textid: recordId(4), x_name: 'Upload', x_value: markers[2] },
  ];
  const site = siteOf(t, {
    columns: ['x_name', 'x_value'],
    data: table({ x_name: 'String', x_value: 'Memo' }, { rows }),
  });
  const { capture } = await site.captureData();
  assert.deepEqual(
    capture.datasets.set.x_text.withheld.map(({ id }) => id),
    [recordId(1), recordId(2), recordId(4)],
  );
  const { stdout, comparison } = await site.compareData('--draft', '--report', 'out/owner.md');
  assert.equal(comparison.findings.filter(({ code }) => code === 'HOSTED_VALUE_WITHHELD').length, 3);
  const written = [STORE, 'data/set.json', 'out/owner.md'].map((name) => fs.readFileSync(site.file(name), 'utf8'));
  for (const text of [stdout, ...written])
    for (const marker of markers) assert.equal(text.includes(marker), false, marker);
  assert.match(written[1], /Good morning/);
});

const PHRASE = 'plain looking words';
/** What of each row was not taken, after a check that the marker is in no file and no output. */
async function withheldOf(site, marker) {
  const { capture } = await site.captureData();
  const { stdout, comparison } = await site.compareData('--draft', '--report', 'out/owner.md');
  const withheld = comparison.findings.filter(({ code }) => code === 'HOSTED_VALUE_WITHHELD');
  assert.equal(withheld.length, capture.datasets.set.x_text.withheld.length);
  for (const { message } of withheld) assert.match(message, /not taken: looks like a secret/);
  const written = [STORE, 'data/set.json', 'out/owner.md'].map((name) => fs.readFileSync(site.file(name), 'utf8'));
  for (const text of [stdout, ...written]) assert.equal(text.includes(marker), false);
  return capture.datasets.set.x_text;
}

// The key of a row names its other values too, so one that is itself a secret takes them with it.
test('a reviewed column is captured, except a value that looks like a secret', async (t) => {
  const marker = 'Server=db;Password=winter7';
  const rows = [
    { x_textid: recordId(1), x_name: 'Session', x_tokenlifetime: 3600, x_key: 'Orders/Session' },
    { x_textid: recordId(2), x_name: 'Mail', x_tokenlifetime: 60, x_key: marker },
  ];
  const columns = ['x_name', 'x_tokenlifetime', 'x_key'];
  const data = table({ x_name: 'String', x_tokenlifetime: 'Integer', x_key: 'String' }, { rows });
  const site = siteOf(t, { columns, data, declared: { reviewedColumns: ['x_tokenlifetime', 'x_key'] } });
  const captured = await withheldOf(site, marker);
  assert.deepEqual(captured.rows, [rows[0], { x_textid: recordId(2), x_name: 'Mail' }]);
  assert.deepEqual(captured.withheld, [{ id: recordId(2), name: 'Mail', columns: ['x_tokenlifetime', 'x_key'] }]);
});

test('the value of a row that is named like a secret is not taken, whether its name is declared or not', async (t) => {
  const columns = { x_name: 'String', x_key: 'String', x_value: 'String' };
  const named = (key) => [
    { x_textid: recordId(1), x_name: 'Row 1', x_value: PHRASE, [key]: 'ApiKey' },
    { x_textid: recordId(2), x_name: 'Row 2', x_value: PHRASE, [key]: 'ClientSecret' },
    { x_textid: recordId(3), x_name: 'Row 3', x_value: 'Good morning', [key]: 'Orders/Greeting' },
  ];
  const reviewedColumns = ['x_key'];
  const cases = {
    'the primary name, declared': { name: 'x_key', columns: ['x_key', 'x_value'], declared: { reviewedColumns } },
    'the primary name, not declared': { name: 'x_key', columns: ['x_value'] },
    'a reviewed key beside another primary name': {
      name: 'x_name',
      columns: ['x_name', 'x_key', 'x_value'],
      declared: { reviewedColumns },
    },
  };
  for (const [label, { name, ...given }] of Object.entries(cases)) {
    const site = siteOf(t, { ...given, data: table(columns, { name, rows: named('x_key') }) });
    const { rows, withheld } = await withheldOf(site, PHRASE);
    const asked = site.requests.at(-1).url.searchParams.get('$select').split(',');
    assert.ok(asked.includes('x_key'), `${label}: the name of the row is read`);
    assert.deepEqual(
      withheld.map(({ id, columns: left }) => [id, left]),
      [1, 2].map((number) => [recordId(number), ['x_value']]),
      label,
    );
    assert.deepEqual(
      rows.map(({ x_value: value }) => value),
      [undefined, undefined, 'Good morning'],
      label,
    );
    if (!given.columns.includes('x_key'))
      assert.doesNotMatch(fs.readFileSync(site.file(STORE), 'utf8'), /ApiKey|ClientSecret|Orders\/Greeting/, label);
  }
});

test('a column for e-mail addresses or phone numbers needs the acknowledgement', async (t) => {
  for (const format of ['Email', 'Phone', 'PhoneNumber']) {
    const data = table({ x_name: 'String' }, { formats: { x_name: format } });
    await refuses(siteOf(t, { data }), 'column_refused', /e-mail addresses or phone numbers.*personalData: true/);
    await siteOf(t, { data, declared: { personalData: true } }).captureData();
  }
});

test('a caution environment is refused before any request, and a website with its address before any row', async (t) => {
  const url = 'https://real.example.test';
  const data = table({ x_name: 'String' });
  const marked = siteOf(t, { data, environments: { dev: { url, caution: true } } });
  await refuses(marked, 'caution_environment', /refuses the caution environment contoso\/dev/);
  assert.equal(marked.requests.length, 0);
  const environments = { dev: 'https://dev.example.test', live: { url, caution: true } };
  await refuses(siteOf(t, { data, environments, domain: 'real.example.test' }), 'caution_environment', /contoso\/live/);
  await refuses(siteOf(t, { data, environments }), 'caution_environment', /states no address/);
});
