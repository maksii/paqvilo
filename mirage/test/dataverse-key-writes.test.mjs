// @test-kind observation: writes and reads by key of the direct Dataverse Web API over loopback HTTP, checked against live answers recorded on 2026-12-17 (dec17 runs open35 patch*, open36 bulk.*, open38 char.*, form.*, id.*, new.*, held.* and open40 code.*, id.*, named.*; steps cited per test); invented schema, not replay cases
// The headers a PATCH by key answers (writtenKeyHeaders in dataverse-odata.mjs, patchEntity in dataverse-records.mjs), what
// return=representation answers then, how a row that is not there is named, and UpsertMultiple targets without a key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MISSING, PART, WIDGET, fault, keyRulesApi } from './support/dataverse-key-rules.mjs';

const MISSING_KEY = [404, '0x80060891', 'A record with the specified key values does not exist in widget entity'];
const missingRow = (table, id) => [404, '0x80040217', `Entity '${table}' With Id = ${id} Does Not Exist`];
const SHOWN = { prefer: 'return=representation' };
// The text a header shows when the UTF-8 bytes of `text` are written one byte a character.
const bytesOf = (text) => Buffer.from(text, 'utf8').toString('latin1');

test('a PATCH by key answers Location and OData-EntityId with the key as it was sent', async (t) => {
  const { send, base } = await keyRulesApi(t);
  // [recorded step, key value as written in the path, Location key value, OData-EntityId key value]
  const cases = [
    ['open38 char.space', 'a%20b', 'a%20b', 'a b'],
    ['open38 char.hash', 'a%23b', 'a#b', 'a#b'],
    ['open38 char.percent', 'a%25b', 'a%25b', 'a%25b'],
    ['open38 char.quote', "a''b", "a''b", "a''b"],
    ['open38 char.double', 'a%22b', 'a%22b', 'a"b'],
    ['open38 char.angle', 'a%3Cb%3E', 'a%3Cb%3E', 'a<b>'],
    ['open38 char.comma', 'a%2Cb', 'a,b', 'a,b'],
    ['open38 char.equal', 'a%3Db', 'a=b', 'a=b'],
    ['open38 char.paren', 'a(b)', 'a(b)', 'a(b)'],
    ['open38 char.colon', 'a%3Ab%3Bc%40d%24e!f*g', 'a:b;c@d$e!f*g', 'a:b;c@d$e!f*g'],
    ['open38 char.colon.raw', 'a:b;c@d$e!f*g', 'a:b;c@d$e!f*g', 'a:b;c@d$e!f*g'],
    ['open38 char.brace', 'a%7Bb%7D%5Bc%5D%7C%5E%60~', 'a%7Bb%7D%5Bc%5D%7C%5E%60~', 'a{b}[c]|^`~'],
    // Beyond ASCII, OData-EntityId has the UTF-8 bytes read as Windows-1252 and written as UTF-8 again.
    ['open38 char.accent', 'a%C3%A9b', 'a%C3%A9b', bytesOf('a\u00c3\u00a9b')],
    ['open38 char.wide', 'a%E6%BC%A2b', 'a%E6%BC%A2b', bytesOf('a\u00e6\u00bc\u00a2b')],
    ['open38 char.emoji', 'a%F0%9F%98%80b', 'a%F0%9F%98%80b', bytesOf('a\u00f0\u0178\u02dc\u20acb')],
  ];
  for (const [step, sent, located, named] of cases) {
    const answer = await send('PATCH', `widgets(code='${sent}')`, { body: { name: step } });
    assert.equal(answer.status, 204, step);
    assert.equal(answer.headers.location, `${base}widgets(code='${located}')`, step);
    assert.equal(answer.headers['odata-entityid'], `${base}widgets(code='${named}')`, step);
  }
  // open38 form.spaced, form.upperName, id.upper, id.named: the key's own spacing and case stay too.
  const forms = [
    ["%20code%20%3D%20'c-1'%20", "%20code%20=%20'c-1'%20", " code = 'c-1' "],
    ["code%3D'C-1'", "code='C-1'", "code='C-1'"],
    [WIDGET(1).toUpperCase(), WIDGET(1).toUpperCase(), WIDGET(1).toUpperCase()],
    [`widgetid%3D${WIDGET(1)}`, `widgetid=${WIDGET(1)}`, `widgetid=${WIDGET(1)}`],
  ];
  for (const [sent, located, named] of forms) {
    const answer = await send('PATCH', `widgets(${sent})`, { body: { qty: 7 } });
    assert.equal(answer.status, 204, sent);
    assert.equal(answer.headers.location, `${base}widgets(${located})`, sent);
    assert.equal(answer.headers['odata-entityid'], `${base}widgets(${named})`, sent);
  }
});

test('the headers keep the sent key when the body changes it and when the row is created', async (t) => {
  const { send, rows, base } = await keyRulesApi(t);
  // open36 patch.plain.other, open35 patchBody.upper: the row now holds another value of its key.
  const changed = await send('PATCH', "widgets(code='c-1')", { body: { code: 'c-9' } });
  assert.equal(changed.status, 204);
  assert.equal(changed.headers.location, `${base}widgets(code='c-1')`);
  assert.equal(changed.headers['odata-entityid'], `${base}widgets(code='c-1')`);
  assert.equal(rows('widget').find((row) => row.widgetid === WIDGET(1)).code, 'c-9');
  // open38 new.other.plain, new.upper.plain: an upsert that creates.
  for (const [code, body] of [
    ['n-1', { name: 'made', code: 'n-other' }],
    ['n-2', { name: 'made', code: 'N-2' }],
    ['n 3', { name: 'made' }],
  ]) {
    const path = `widgets(code='${encodeURIComponent(code)}')`;
    const answer = await send('PATCH', path, { body });
    assert.equal(answer.status, 204, code);
    assert.equal(answer.headers.location, `${base}widgets(code='${encodeURI(code)}')`, code);
    assert.equal(answer.headers['odata-entityid'], `${base}widgets(code='${code}')`, code);
  }
  assert.deepEqual(
    rows('widget')
      .slice(2)
      .map((row) => row.code),
    ['n-other', 'N-2', 'n 3'],
  );
});

test('return=representation: an update drops null columns unless it names columns; an upsert-create is read again by its key', async (t) => {
  const { send, rows } = await keyRulesApi(t);
  // open38 held.untouched, held.emptied: named columns are all answered, null ones too.
  const named = await send('PATCH', `widgets(${WIDGET(1)})?$select=name,note`, { body: { qty: 5 }, headers: SHOWN });
  assert.equal(named.status, 200);
  assert.equal(named.headers['preference-applied'], 'return=representation');
  assert.equal(named.json.note, null);
  assert.equal(named.json.name, 'w1');
  // open38 held.all, held.star: without names, or with a star, the null columns are left out.
  for (const path of [`widgets(${WIDGET(1)})`, `widgets(${WIDGET(1)})?$select=*`]) {
    const all = await send('PATCH', path, { body: { qty: 6 }, headers: SHOWN });
    assert.equal(all.status, 200, path);
    assert.equal(all.json.qty, 6, path);
    assert.equal(all.json.name, 'w1', path);
    assert.ok(!Object.hasOwn(all.json, 'note'), path);
    assert.ok(
      Object.values(all.json).every((value) => value !== null),
      path,
    );
  }
  // open38 new.same.shown, new.upper.shown: a row created with the key of the request (in any case) is found again: 201.
  for (const [code, body] of [
    ['s-1', { name: 'made', code: 's-1' }],
    ['u-1', { name: 'made', code: 'U-1' }],
  ]) {
    const made = await send('PATCH', `widgets(code='${code}')?$select=name,code,note`, { body, headers: SHOWN });
    assert.equal(made.status, 201, code);
    assert.equal(made.json.code, body.code, code);
    assert.equal(made.json.note, null, code);
  }
  // open38 new.other.shown, new.none.shown: one created with another key value, or none, is not found by the request's key
  // and answers 404, yet the row stays.
  for (const [code, body] of [
    ['o-1', { name: 'other', code: 'o-other' }],
    ['o-2', { name: 'none', code: null }],
  ]) {
    const made = await send('PATCH', `widgets(code='${code}')?$select=name,code,note`, { body, headers: SHOWN });
    assert.deepEqual(fault(made), MISSING_KEY, code);
    const row = rows('widget').find((item) => item.name === body.name);
    assert.ok(row, code);
    assert.equal(row.code ?? null, body.code, code);
  }
});

test('a row that is not there is named by the key of the request', async (t) => {
  const { send, rows } = await keyRulesApi(t);
  const byKey = "widgets(code='none')";
  const byName = `widgets(widgetid=${MISSING})`;
  const byId = `widgets(${MISSING})`;
  const reads = [
    '',
    '?$select=name',
    '?$select=name&$expand=widget_parts($select=name)',
    '/name',
    '/name/$value',
    '/doc/$value',
    '/widget_parts?$select=name',
    '/widget_parts/$count',
    '/widget_parts/$ref',
    '/ownerid?$select=ownerid',
  ];
  // open40 code.get.*, named.get.*, id.get.*: an alternate key names the key, a key by name and a bare key the row.
  for (const [row, expected] of [
    [byKey, MISSING_KEY],
    [byName, missingRow('widget', MISSING)],
    [byId, missingRow('widget', MISSING)],
  ]) {
    for (const read of reads) assert.deepEqual(fault(await send('GET', row + read)), expected, row + read);
    // open40 *.match, *.delete, *.put, *.deleteProperty.
    const changes = [
      ['PATCH', '', { name: 'never written' }, { 'if-match': '*' }],
      ['DELETE', ''],
      ['PUT', '/name', { value: 'never written' }],
      ['DELETE', '/name'],
    ];
    for (const [method, path, body, headers] of changes)
      assert.deepEqual(fault(await send(method, row + path, { body, headers })), expected, `${method} ${row}${path}`);
  }
  assert.equal(rows('widget').length, 2);
});

test('linking below a row that is not there names its alternate key first, then the child, then the row', async (t) => {
  const { send, base, rows } = await keyRulesApi(t);
  const link = (parent, child) =>
    send('POST', `${parent}/widget_parts/$ref`, { body: { '@odata.id': `${base}parts(${child})` } });
  const unlink = (parent, child) => send('DELETE', `${parent}/widget_parts(${child})/$ref`);
  const lost = MISSING.replace(/^4/, '5');
  // open40 code.link, code.unlink: an alternate key that finds nothing comes first.
  assert.deepEqual(fault(await link("widgets(code='none')", lost)), MISSING_KEY);
  assert.deepEqual(fault(await unlink("widgets(code='none')", lost)), MISSING_KEY);
  // open40 id.link, id.unlink, named.link, named.unlink: by key the child that is not there comes before the row.
  for (const parent of [`widgets(${MISSING})`, `widgets(widgetid=${MISSING})`]) {
    assert.deepEqual(fault(await link(parent, lost)), missingRow('part', lost), parent);
    assert.deepEqual(fault(await unlink(parent, lost)), missingRow('part', lost), parent);
    // With the child there, the row is named.
    assert.deepEqual(fault(await link(parent, PART(2))), missingRow('widget', MISSING), parent);
    assert.deepEqual(fault(await unlink(parent, PART(1))), missingRow('widget', MISSING), parent);
  }
  assert.equal(rows('part').find((row) => row.partid === PART(2)).widgetid, null);
});

test("an owner's references are refused whether or not the row is there", async (t) => {
  const { send } = await keyRulesApi(t);
  // open40 code.get.ownerRef, id.get.ownerRef, named.get.ownerRef.
  for (const row of [
    "widgets(code='c-1')",
    "widgets(code='none')",
    `widgets(${WIDGET(1)})`,
    `widgets(${MISSING})`,
    `widgets(widgetid=${MISSING})`,
  ]) {
    const [status, code, message] = fault(await send('GET', `${row}/ownerid/$ref`));
    assert.deepEqual([status, code], [400, '0x80041102'], row);
    assert.match(
      message,
      /^The entity with a name = 'principal' with namemapping = 'Platform' was not found in the MetadataCache\.LazyDynamicMetadataCache with version (\d+) and timestamp \1$/,
      row,
    );
  }
});

test('UpsertMultiple creates a row for a target with neither a key nor an id', async (t) => {
  const { send, rows } = await keyRulesApi(t);
  const target = (fields) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.widget', ...fields });
  // open36 bulk.unnamed: a target that names no row is created and found by its key afterwards.
  const unnamed = await send('POST', 'widgets/Microsoft.Dynamics.CRM.UpsertMultiple', {
    body: { Targets: [target({ code: 'bulk-new', name: 'unnamed' })] },
  });
  assert.equal(unnamed.status, 204, unnamed.text);
  const read = await send('GET', "widgets(code='bulk-new')?$select=name,code");
  assert.equal(read.status, 200);
  assert.equal(read.json.name, 'unnamed');
  // open36 bulk.mixed: beside a target that names its id.
  const id = '40000000-0000-4000-8000-0000000000a9';
  const mixed = await send('POST', 'widgets/Microsoft.Dynamics.CRM.UpsertMultiple', {
    body: { Targets: [target({ widgetid: id, name: 'mixed' }), target({ code: 'bulk-mixed', name: 'mixed' })] },
  });
  assert.equal(mixed.status, 204, mixed.text);
  const made = rows('widget').filter((row) => row.name === 'mixed');
  assert.deepEqual(made.map((row) => row.code ?? null).sort(), ['bulk-mixed', null].sort());
  assert.ok(made.some((row) => row.widgetid === id));
  // open35 patch.space: a key value with spaces after it finds the row.
  const spaced = await send('PATCH', "widgets(code='bulk-new%20%20')", { body: { name: 'spaced' } });
  assert.equal(spaced.status, 204);
  assert.equal(rows('widget').filter((row) => row.code === 'bulk-new').length, 1);
  assert.equal(rows('widget').find((row) => row.code === 'bulk-new').name, 'spaced');
});
