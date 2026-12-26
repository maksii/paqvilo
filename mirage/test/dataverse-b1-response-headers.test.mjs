// @test-kind observation: headers and media types of Web API answers over loopback HTTP checked against private live runs of 2026-12 (dec17-lead plans gaps, open, open3, open6, open7, open24, open25, open27, operations-functions, q17-s1, q17w-s7; step ids cited per test); invented schema, not replay cases
// Which headers an answer carries, which Prefer values it echoes and which media type it names, each over HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { install as installCustomApis } from '../lib/dataverse-customapi.mjs';
import { platformErrorDocument } from '../lib/page-error-presentation.mjs';
import { jsonOf, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000c1';
const SECRET = 'PAQVILO_B1_RESPONSE_HEADERS_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000c1';
const CHILD = '30000000-0000-4000-8000-0000000000c1';
const ROWS = ['40000000-0000-4000-8000-0000000000c1', '40000000-0000-4000-8000-0000000000c2'];

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    userConfigured: true,
    dataverseMetadata: { ChangeTrackingEnabled: true },
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_rank: { dataverseType: 'int' },
      x_doc: { dataverseType: 'file', MaxSizeInKB: 64 },
    },
    relationships: {
      x_children: { entity: 'x_child', many: true, from: 'x_itemid', to: 'x_parentid' },
    },
  };
  state.mappings.x_child = {
    logicalName: 'x_child',
    entitySet: 'x_children',
    idColumn: 'x_childid',
    nameColumn: 'x_name',
    userConfigured: true,
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_parentid: { dataverseType: 'lookup' },
    },
    relationships: { x_parent: { entity: 'x_item', many: false, from: 'x_parentid', to: 'x_itemid' } },
  };
  state.tables.x_item = [
    { x_itemid: ITEM, x_name: 'alpha', x_rank: 3 },
    { x_itemid: ROWS[0], x_name: 'beta', x_rank: 4 },
    { x_itemid: ROWS[1], x_name: 'gamma', x_rank: 5 },
  ];
  state.tables.x_child = [{ x_childid: CHILD, x_name: 'kid', x_parentid: ITEM }];
  // An unbound custom action, as a Solution's customapis folder declares it.
  state.tables.customapi = [
    {
      customapiid: '50000000-0000-4000-8000-0000000000c1',
      uniquename: 'x_Echo',
      name: 'x_Echo',
      bindingtype: 0,
      boundentitylogicalname: null,
      isfunction: false,
      isprivate: false,
      allowedcustomprocessingsteptype: 0,
      executeprivilegename: null,
      workflowsdkstepenabled: false,
    },
  ];
  return state;
}

async function start(t) {
  const { api, store, token } = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state: fixtureState(),
    extensions: [...EXTENSIONS, { name: 'customapi', install: (host) => installCustomApis(host) }],
  });
  // fetch asks for gzip on its own, so every call names its coding (identity unless the test says otherwise).
  const send = async (method, path, body, extra = {}, { bearer = true } = {}) => {
    const url = /^https?:/.test(path) ? path : `${api.origin}/api/data/v9.2/${path}`;
    const binary = Buffer.isBuffer(body);
    const response = await fetch(url, {
      method,
      headers: {
        'accept-encoding': 'identity',
        ...(bearer ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined || binary ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      body: body === undefined || binary || typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = method === 'HEAD' ? '' : await response.text();
    const json = jsonOf(text);
    return { status: response.status, headers: response.headers, text, json };
  };
  // The raw response head, for the headers fetch hides or decodes.
  const raw = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        `${api.origin}/api/data/v9.2/${path}`,
        { headers: { authorization: `Bearer ${token}`, ...headers } },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
        },
      );
      req.on('error', reject);
      req.end();
    });
  return { api, store, send, raw };
}

const nosniff = (answer) => answer.headers.get('x-content-type-options') === 'nosniff';
const annotationsPrefer = (names) => ({ prefer: `odata.include-annotations="${names}"` });

// Live open3 prefer.odata.plainFour, prefer.odata.unknown, prefer.odata.cookie, prefer.odata.starred.
test('Preference-Applied names only the annotation names the service knows', async (t) => {
  const { send } = await start(t);
  const read = (names) => send('GET', 'x_items?$select=x_name', undefined, annotationsPrefer(names));
  const mixed = await read(
    'OData.Community.Display.V1.FormattedValue,OData.Community.Display.V1.AttributeName,Microsoft.Dynamics.CRM.lookuplogicalname',
  );
  assert.equal(mixed.status, 200);
  assert.equal(
    mixed.headers.get('preference-applied'),
    'odata.include-annotations="OData.Community.Display.V1.FormattedValue,Microsoft.Dynamics.CRM.lookuplogicalname"',
  );
  assert.equal((await read('a.b,c.d')).headers.get('preference-applied'), null);
  assert.equal((await read('Microsoft.Dynamics.CRM.fetchxmlpagingcookie')).headers.get('preference-applied'), null);
  assert.equal(
    (await read('Microsoft.Dynamics.CRM.*,OData.Community.Display.V1.*')).headers.get('preference-applied'),
    'odata.include-annotations="Microsoft.Dynamics.CRM.*,OData.Community.Display.V1.*"',
  );
});

// Live gaps errors.no-token, errors.cors-preflight.
test('a request without a token and a CORS preflight answer without the service headers', async (t) => {
  const { send } = await start(t);
  const anonymous = await send('GET', 'WhoAmI', undefined, {}, { bearer: false });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('401_error_reason'), 'Authorization header is missing.');
  assert.equal(anonymous.headers.get('nativewebsession-version'), '2');
  assert.equal(anonymous.headers.get('content-type'), 'text/html; charset=utf-8');
  for (const name of ['odata-version', 'x-ms-dop-hint', 'cache-control', 'expires'])
    assert.equal(anonymous.headers.get(name), null, name);
  assert.equal(anonymous.text, '');

  const preflight = await send(
    'OPTIONS',
    'WhoAmI',
    undefined,
    {
      origin: 'http://localhost:3000',
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'authorization,prefer',
    },
    { bearer: false },
  );
  assert.equal(preflight.status, 200);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'authorization,prefer');
  assert.equal(preflight.headers.get('access-control-max-age'), '3600');
  assert.equal(preflight.headers.get('access-control-allow-methods'), null);
  for (const name of ['x-content-type-options', 'odata-version', 'cache-control', 'expires'])
    assert.equal(preflight.headers.get(name), null, name);
});

// Live gaps errors.head-existing, errors.url-too-long.key.
test('HEAD names the length of the refusal it leaves out, and an over-long key is the listener page', async (t) => {
  const { send } = await start(t);
  const head = await send('HEAD', `x_items(${ITEM})`);
  assert.equal(head.status, 405);
  const refusal = JSON.stringify({
    error: { code: '', message: "The requested resource does not support http method 'HEAD'." },
  });
  assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(refusal)));
  assert.equal(head.headers.get('allow'), 'POST,OPTIONS,GET,HEAD,POST');

  const long = await send('GET', `x_items(${'a'.repeat(300)})`);
  assert.equal(long.status, 400);
  assert.equal(long.headers.get('content-type'), 'text/html; charset=us-ascii');
  assert.match(long.text, /<TITLE>Bad Request<\/TITLE>/);
  assert.match(long.text, /<h2>Bad Request - Invalid URL<\/h2>/);
  assert.match(long.text, /HTTP Error 400\. The request URL is invalid\./);
  for (const name of ['odata-version', 'req_id', 'x-ms-service-request-id', 'cache-control', 'allow'])
    assert.equal(long.headers.get(name), null, name);
});

// Live gaps metadata.csdl-annotations.not-modified.
test('a metadata document that has not changed answers 304 with its ETag and Expires', async (t) => {
  const { send } = await start(t);
  const first = await send('GET', '$metadata');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('expires'), null, 'the document itself names no Expires');
  const etag = first.headers.get('etag');
  const unchanged = await send('GET', '$metadata', undefined, { 'if-none-match': etag });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get('etag'), etag);
  assert.equal(unchanged.headers.get('expires'), '-1');
  assert.equal(unchanged.headers.get('cache-control'), 'no-cache');
  assert.equal(unchanged.headers.get('odata-version'), null);
});

// Live open6 size., size.top., open7 place.key.empty: an empty page size fails before any service header is written.
test('an empty page size is an empty 500 page without the service headers', async (t) => {
  const { send } = await start(t);
  for (const path of ['x_items?$select=x_name', `x_items(${ITEM})`]) {
    const answer = await send('GET', path, undefined, { prefer: 'odata.maxpagesize=' });
    assert.equal(answer.status, 500, path);
    assert.equal(answer.text, '');
    assert.equal(answer.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(answer.headers.get('expires'), '-1');
    for (const name of ['odata-version', 'x-ms-dop-hint', 'req_id']) assert.equal(answer.headers.get(name), null, name);
  }
});

// The portal's generic error page (page-error-presentation.mjs cites dec17-portal azure-file-initialize-disabled).
test('the platform error document carries the dialog, its style sheet, an error id and the UTC time', () => {
  const page = platformErrorDocument(Date.UTC(2026, 11, 17, 5, 51, 17));
  assert.match(page, /^<!DOCTYPE html PUBLIC '-\/\/W3C\/\/DTD XHTML 1\.0 Transitional\/\/EN'/);
  assert.match(page, /<style type='text\/css'>/);
  assert.match(page, /<div class='dialog' role='main'>/);
  assert.match(page, /<h1>Error ID # \[[0-9a-f-]{36}\]<\/h1>/);
  assert.match(page, /&nbsp;UTC<\/small>/);
  assert.ok(page.includes('\r\n'));
});

// Live open27 put.078, put.080, delete.027 and q17w-s7 p.metadata.72, .76: a write to a navigation property and a read of a
// metadata reference are refused by routing, with no annotation whatever the request prefers and no nosniff.
test('a 405 on a navigation property write or a metadata $ref carries no annotation', async (t) => {
  const { send } = await start(t);
  const everything = annotationsPrefer('*');
  for (const [method, path, body] of [
    ['PUT', `x_children(${CHILD})/x_parent`, { value: null }],
    ['DELETE', `x_children(${CHILD})/x_parent`, undefined],
    ['GET', "EntityDefinitions(LogicalName='x_item')/Attributes(LogicalName='x_name')/$ref", undefined],
  ]) {
    const answer = await send(method, path, body, everything);
    assert.equal(answer.status, 405, `${method} ${path}`);
    assert.deepEqual(answer.json, {
      error: { code: '', message: `The requested resource does not support http method '${method}'.` },
    });
    assert.equal(answer.headers.get('allow'), 'POST,OPTIONS,GET,HEAD,POST');
    assert.equal(nosniff(answer), false);
  }
  const none = await send(
    'GET',
    "EntityDefinitions(LogicalName='x_item')/Attributes(LogicalName='x_name')/$ref?$top=1",
    undefined,
    { accept: 'application/json;odata.metadata=none' },
  );
  assert.equal(none.status, 405);
  assert.equal(none.headers.get('content-type'), 'application/json; odata.metadata=none');
});

// Live q17-s1 s.raw.accept.atom, .xml, .star, .streaming, s.odata.format.2.full and open25 document.000, .005.
test('the media type follows Accept, and a JSON $format replaces it even when the read is refused', async (t) => {
  const { send } = await start(t);
  const typeOf = async (path, accept) =>
    (await send('GET', path, undefined, accept ? { accept } : {})).headers.get('content-type');
  const rows = 'x_items?$select=x_name&$top=2';
  assert.equal(
    await typeOf(rows, 'application/atom+xml'),
    'application/json; odata.metadata=minimal; odata.streaming=true',
  );
  assert.equal(await typeOf(rows, 'application/xml'), 'application/json; odata.metadata=minimal; odata.streaming=true');
  assert.equal(await typeOf(rows, '*/*'), 'application/json; odata.metadata=minimal');
  assert.equal(
    await typeOf(rows, 'application/json;odata.streaming=true'),
    'application/json; odata.streaming=true; odata.metadata=minimal',
  );
  const refused = await send('GET', 'x_items?$select=x_name&$format=application/json;odata.metadata=full');
  assert.equal(refused.status, 400);
  assert.equal(refused.headers.get('content-type'), 'application/json; odata.metadata=full');

  const unaccepted = 'A supported MIME type could not be found that matches the acceptable MIME types for the request.';
  for (const path of ['$metadata', '$metadata?$format=json']) {
    const answer = await send('GET', path, undefined, { accept: 'application/json' });
    assert.equal(answer.status, 415, path);
    assert.deepEqual(answer.json.error, { code: '0x80060888', message: unaccepted });
  }
  assert.equal((await send('GET', '$metadata', undefined, { accept: 'application/xml' })).status, 200);
});

// Live gaps: of 227 answers to requests that accept Brotli, only the 76 JSON 200s are compressed (no 201, 204 or error),
// earlier bb1797350530070.006 a file download is sent as it is, and a metadata document has no length.
test('only a JSON or XML 200 is compressed, and the metadata document is streamed', async (t) => {
  const { send, raw } = await start(t);
  const br = { 'accept-encoding': 'gzip, deflate, br' };
  const ok = await raw('x_items?$select=x_name', br);
  assert.equal(ok.headers['content-encoding'], 'br');
  const missing = await raw('x_items(20000000-0000-4000-8000-0000000000ff)', br);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers['content-encoding'], undefined);
  const refused = await raw('x_items?$top=x', br);
  assert.equal(refused.status, 400);
  assert.equal(refused.headers['content-encoding'], undefined);

  const upload = await send('PATCH', `x_items(${ITEM})/x_doc`, Buffer.from('hello'), {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'a.bin',
  });
  assert.equal(upload.status, 204, upload.text);
  const download = await raw(`x_items(${ITEM})/x_doc/$value`, br);
  assert.equal(download.status, 200);
  assert.equal(download.headers['content-type'], 'application/octet-stream');
  assert.equal(download.headers['content-encoding'], undefined);

  const document = await raw('$metadata', { 'accept-encoding': 'identity' });
  assert.equal(document.status, 200);
  assert.equal(document.headers['transfer-encoding'], 'chunked');
  assert.equal(document.headers['content-length'], undefined);
});

// Live open24 single.001 to .003.
test('a row read through a single-valued navigation names its version in ETag', async (t) => {
  const { send } = await start(t);
  const answer = await send('GET', `x_children(${CHILD})/x_parent?$select=x_name`);
  assert.equal(answer.status, 200);
  assert.match(answer.headers.get('etag'), /^W\/"\d+"$/);
  assert.equal(answer.headers.get('etag'), answer.json['@odata.etag']);
});

// Live open changes.page1, changes.page2, changes.empty.prefer.
test('a tracked read echoes track-changes on its first page only, and its cookie names row versions', async (t) => {
  const { send } = await start(t);
  const prefer = { prefer: 'odata.maxpagesize=2,odata.track-changes' };
  const first = await send('GET', 'x_items?$select=x_name', undefined, prefer);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('preference-applied'), 'odata.maxpagesize=2, odata.track-changes');
  const next = first.json['@odata.nextLink'];
  assert.match(
    next,
    /\/x_items\?\$select=x_name&\$skiptoken=%3Ccookie%20pagenumber=%222%22%20pagingcookie=%22%253ccookie%253e%253cx_item%2520minTimestamp%253d%25220%2522%2520maxTimestamp%253d%2522\d+%2522%2520lastSyncedTimestamp%253d%2522\d+%2522%2520syncState%253d%25221%2522%2520%252f%253e%253c%252fcookie%253e%22%20istracking=%22True%22%20\/%3E$/,
  );
  const second = await send('GET', next, undefined, prefer);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('preference-applied'), 'odata.maxpagesize=2');
  const delta = second.json['@odata.deltaLink'];
  assert.ok(delta, 'the last page issues the delta link');
  const empty = await send('GET', delta, undefined, prefer);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.value, []);
  assert.equal(empty.headers.get('preference-applied'), 'odata.maxpagesize=2');
});

// Live open42 page.*: a page size is applied only where it can cut the answer short.
test('a preferred page size is echoed unless $top asks for no more rows than it', async (t) => {
  const { send } = await start(t);
  const echo = async (path) =>
    (await send('GET', path, undefined, { prefer: 'odata.maxpagesize=2' })).headers.get('preference-applied');
  assert.equal(await echo('x_items?$select=x_name'), 'odata.maxpagesize=2');
  assert.equal(await echo('x_items?$select=x_name&$top=3'), 'odata.maxpagesize=2');
  assert.equal(await echo('x_items?$select=x_name&$top=2'), null);
  assert.equal(await echo('x_items?$select=x_name&$top=1'), null);
});

// Live gaps file.chunked-patch-upload.
test("a chunked upload's Location repeats the request's own options before the session token", async (t) => {
  const { send } = await start(t);
  const start_ = await send('PATCH', `x_items(${ITEM})/x_doc?x-ms-file-name=chunked.txt`, undefined, {
    'x-ms-transfer-mode': 'chunked',
  });
  assert.equal(start_.status, 200, start_.text);
  const location = new URL(start_.headers.get('location'));
  assert.equal(location.pathname, `/api/data/v9.2/x_items(${ITEM})/x_doc`);
  assert.match(location.search, /^\?x-ms-file-name=chunked\.txt&sessiontoken=[^&]+$/);
  assert.equal(start_.headers.get('x-ms-chunk-size'), '4194304');
});

// Live gaps notes.annotation-attachment, notes.annotation-attachment.read.
test("a note's filesize is the decoded length of its document", async (t) => {
  const { send } = await start(t);
  const id = '60000000-0000-4000-8000-0000000000c1';
  const created = await send('POST', 'annotations', {
    annotationid: id,
    subject: 'invented note',
    filename: 'n.txt',
    mimetype: 'text/plain',
    documentbody: Buffer.from('hello').toString('base64'),
  });
  assert.equal(created.status, 204, created.text);
  const read = await send('GET', `annotations(${id})?$select=documentbody,filesize`);
  assert.equal(read.status, 200, read.text);
  assert.equal(read.json.filesize, 5);
});

// Live gaps headers.prefer-respond-async.
test('a call queued with respond-async answers 202 for the service, without the Web API headers', async (t) => {
  const { send } = await start(t);
  const queued = await send('POST', 'x_Echo', {}, { prefer: 'respond-async' });
  assert.equal(queued.status, 202, queued.text);
  assert.equal(queued.headers.get('preference-applied'), 'respond-async');
  assert.match(queued.headers.get('location'), /\/api\/backgroundoperation\/[0-9a-f-]{36}$/);
  assert.equal(queued.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(queued.headers.get('cache-control'), 'private');
  for (const name of ['expires', 'odata-version', 'x-content-type-options'])
    assert.equal(queued.headers.get(name), null, name);
  assert.equal(queued.text, '');
});

// Live operations-functions InitializeFrom.success.
test('InitializeFrom answers a representation that names its charset', async (t) => {
  const { send } = await start(t);
  const answer = await send(
    'GET',
    `InitializeFrom(EntityMoniker=@p0,TargetEntityName=@p1,TargetFieldType=@p2)?@p0={"@odata.id":"x_items(${ITEM})"}&@p1='x_child'&@p2=Microsoft.Dynamics.CRM.TargetFieldType'All'`,
  );
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.headers.get('content-type'), 'application/json; odata.metadata=minimal; charset=utf-8');
  assert.equal(answer.headers.get('preference-applied'), 'return=representation');
  assert.equal(answer.json['@odata.type'], '#Microsoft.Dynamics.CRM.x_child');
});
