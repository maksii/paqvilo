// @test-kind observation: @odata.bind link forms and image column writes of the Web API over loopback HTTP, checked against live answers recorded in 2026-12 (plans open4 run 1797476222322, open10 run 1797480803779, open27 run 1797488263388, open30 run 1797491429931 and open31 run 1797491869252; steps cited per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { start, fault, OTHER, MISSING, CHILD, PNG } from './dataverse-b3-fixture.mjs';

const invalidLink = (link) => [
  400,
  '0x80060888',
  `The supplied reference link -- ${link} -- is invalid. Expecting a reference link of the form /entityset(key).`,
];
const unrecognized = (segment) => [
  400,
  '0x80060888',
  `URL was not parsed due to an ODataUnrecognizedPathException. Resource not found for the segment '${segment}' provided in the URL.`,
];
const SYNTAX = [400, '0x80060888', 'Bad Request - Error in query syntax.'];

// open4 bind.* (PATCH of a child's lookup with If-Match: *): the link is read as a URL of the service, absolute or relative
// to its root. A query, a trailing slash, a fragment, an encoded key, a named key and an alternate key find the row; a
// link without a key, below a property, under a version path, in another case or of another host is refused; a link
// to another set reads its key on the lookup's table (bind.wrong). open10 bind.missing and open4 bind.blank: an empty link
// is refused on PATCH; a POST drops it.
test('a bind link is read as a service URL: the forms that find a row and those refused', async (t) => {
  const { api, send, row, store } = await start(t);
  const found = {
    query: `x_items(${OTHER})?$select=x_name`,
    slash: `x_items(${OTHER})/`,
    fragment: `x_items(${OTHER})#a`,
    encoded: `x_items%28${OTHER}%29`,
    named: `x_items(x_itemid=${OTHER})`,
    key: "x_items(x_code='b-1')",
    absolute: `${api.origin}/api/data/v9.2/x_items(${OTHER})`,
  };
  const refused = {
    root: ['/', invalidLink('/')],
    blank: ['', invalidLink('')],
    space: [' ', invalidLink(' ')],
    set: ['x_items', invalidLink('x_items')],
    emptyKey: ['x_items()', invalidLink('x_items()')],
    deep: [`x_items(${OTHER})/x_name`, invalidLink(`x_items(${OTHER})/x_name`)],
    word: ['abc', unrecognized('abc')],
    upper: [`X_ITEMS(${OTHER})`, unrecognized('X_ITEMS')],
    singular: [`x_item(${OTHER})`, unrecognized('x_item')],
    version: [`/api/data/v9.0/x_items(${OTHER})`, unrecognized('api')],
    relative: [`../v9.2/x_items(${OTHER})`, unrecognized('v9.2')],
    quoted: [`x_items('${OTHER}')`, SYNTAX],
    braces: [`x_items({${OTHER}})`, SYNTAX],
    badGuid: ['x_items(1)', SYNTAX],
    content: ['$1', [400, '0x80060888', "Content-ID Reference: '$1' does not exist in the batch context"]],
    keyMissing: [
      "x_items(x_code='none')",
      [404, '0x80060891', 'A record with the specified key values does not exist in x_item entity'],
    ],
    missing: [`x_items(${MISSING})`, [404, '0x80040217', `Entity 'x_item' With Id = ${MISSING} Does Not Exist`]],
    wrong: [`x_children(${CHILD})`, [404, '0x80040217', `Entity 'x_item' With Id = ${CHILD} Does Not Exist`]],
  };
  const bind = (link) => send('PATCH', `x_children(${CHILD})`, { 'x_item@odata.bind': link }, { 'if-match': '*' });
  for (const [name, link] of Object.entries(found)) {
    row('x_child', CHILD).x_itemid = null;
    assert.equal((await bind(link)).status, 204, name);
    assert.equal(row('x_child', CHILD).x_itemid?.id, OTHER, name);
  }
  for (const [name, [link, expected]] of Object.entries(refused)) {
    row('x_child', CHILD).x_itemid = null;
    assert.deepEqual(fault(await bind(link)), expected, name);
    assert.equal(row('x_child', CHILD).x_itemid, null, name);
  }
  // bind.other: a link of another host is a payload error that names the service root.
  const foreign = 'https://elsewhere.invalid/x_items(1)';
  const other = await bind(foreign);
  assert.equal(other.status, 400);
  assert.equal(other.json.error.code, '0x80048d19');
  assert.ok(
    other.json.error.message.includes(
      `AbsoluteUri - ${foreign} should contain ServiceRouteUri - ${api.origin}/api/data/v9.2`,
    ),
    other.json.error.message,
  );
  const created = await send('POST', 'x_children', { x_name: 'no parent', 'x_item@odata.bind': '' });
  assert.equal(created.status, 204);
  assert.equal(store.state.tables.x_child.length, 2);
});

const IMAGE_SELECT = '$select=x_picid,x_pic_timestamp,x_pic_url,modifiedon';
// The ticks of 0001-01-01 to 1970-01-01 in milliseconds.
const EPOCH_TICKS = 62_135_596_800_000;

// open30 row and open31 row: a create may carry the table's only image. open31 id.*: an image that replaces another keeps
// its id and gets a new moment (id.after); one set on an empty column gets a new id (id.set, id.property); the image
// written as it already is leaves the row version, modifiedon and id alone and only takes a new moment
// (id.propertyAgain; open27 put.061 with after.076, after.077). The moment is in .NET ticks and the address carries it
// (open31 list.001, list.002: the id brings its moment and address, the moment alone comes alone). open27 put.062: bytes
// that are not base64 answer 500.
test('image writes: only-image create, kept ids, same image and the parts an id brings', async (t) => {
  const { send } = await start(t);
  const NEW = '20000000-0000-4000-8000-0000000000e3';
  assert.equal((await send('POST', 'x_items', { x_itemid: NEW, x_name: 'gamma', x_pic: PNG })).status, 204);
  // The moment is read from the text: its ticks do not fit a JavaScript number.
  const read = async () => {
    const { json, text } = await send('GET', `x_items(${NEW})?${IMAGE_SELECT}`);
    return { ...json, x_pic_timestamp: /"x_pic_timestamp":(\d+|null)/.exec(text)[1] };
  };
  const created = await read();
  assert.match(created.x_picid, /^[0-9a-f-]{36}$/);
  assert.equal(
    created.x_pic_url,
    `/Image/download.aspx?Entity=x_item&Attribute=x_pic&Id=${NEW}&Timestamp=${created.x_pic_timestamp}`,
  );
  const ms = Number(BigInt(created.x_pic_timestamp) / 10_000n) - EPOCH_TICKS;
  assert.ok(Math.abs(ms - Date.parse(created.modifiedon)) < 60_000, `${created.x_pic_timestamp} is a tick count`);

  assert.equal((await send('PUT', `x_items(${NEW})/x_pic`, { value: PNG })).status, 204);
  const same = await read();
  assert.equal(same['@odata.etag'], created['@odata.etag']);
  assert.equal(same.modifiedon, created.modifiedon);
  assert.equal(same.x_picid, created.x_picid);
  assert.ok(BigInt(same.x_pic_timestamp) > BigInt(created.x_pic_timestamp), 'a new moment');

  assert.equal((await send('PATCH', `x_items(${NEW})`, { x_pic: PNG })).status, 204);
  const replaced = await read();
  assert.notEqual(replaced['@odata.etag'], same['@odata.etag']);
  assert.equal(replaced.x_picid, created.x_picid, 'a replaced image keeps its id');

  assert.equal((await send('DELETE', `x_items(${NEW})/x_pic`)).status, 204);
  const cleared = await read();
  assert.deepEqual([cleared.x_picid, cleared.x_pic_timestamp, cleared.x_pic_url], [null, 'null', null]);
  assert.equal((await send('PUT', `x_items(${NEW})/x_pic`, { value: PNG })).status, 204);
  const set = await read();
  assert.match(set.x_picid, /^[0-9a-f-]{36}$/);
  assert.notEqual(set.x_picid, created.x_picid, 'an image on an empty column gets a new id');

  const filter = "$filter=x_name eq 'gamma'";
  const byId = await send('GET', `x_items?$select=x_picid&${filter}`);
  assert.deepEqual([byId.json.value[0].x_picid, byId.json.value[0].x_pic_url], [set.x_picid, set.x_pic_url]);
  assert.match(byId.text, new RegExp(`"x_pic_timestamp":${set.x_pic_timestamp}[,}]`));
  const byMoment = await send('GET', `x_items?$select=x_pic_timestamp&${filter}`);
  assert.match(byMoment.text, new RegExp(`"x_pic_timestamp":${set.x_pic_timestamp}[,}]`));
  assert.equal('x_picid' in byMoment.json.value[0] || 'x_pic_url' in byMoment.json.value[0], false);

  assert.deepEqual(fault(await send('PUT', `x_items(${NEW})/x_pic`, { value: 'x' })), [
    500,
    '0x0',
    'Invalid length for a Base-64 char array or string.',
  ]);
});
