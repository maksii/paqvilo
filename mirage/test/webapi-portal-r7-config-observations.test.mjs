// @test-kind observation: dec17-portal r7-spare-config-ab-1797662242300 (listed.a and listed.b) and r7-spare-summary-ab-1797663031431 (every phase), paqvilo-developer webapi-contract-parity: file names and limits, money on update and read, Customer $select and the Data Summarization route without a provider
// The portal Web API answers of the round 7 spare recordings, on an invented site and schema.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SITE = '5e7a0c19-0000-4000-8000-000000000001';
const CARD = '5e7a0c19-0000-4000-8000-000000000002';
const VISITOR = '5e7a0c19-0000-4000-8000-000000000003';
const COMPANY = '5e7a0c19-0000-4000-8000-000000000004';
const CURRENCY = '5e7a0c19-0000-4000-8000-000000000005';
const OCTET = { 'content-type': 'application/octet-stream' };
const FORMATTED = '@OData.Community.Display.V1.FormattedValue';

async function site(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-r7-config-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const settings = [
    ['Webapi/x_card/enabled', 'true'],
    ['Webapi/x_card/fields', 'x_title,x_note,x_badge,x_price,transactioncurrencyid,x_holder,x_holder_account'],
  ];
  await fs.writeFile(path.join(dir, 'website.yml'), `adx_websiteid: ${SITE}\nadx_name: Example`);
  await fs.writeFile(
    path.join(dir, 'sitesetting.yml'),
    settings
      .map(
        ([name, value], index) =>
          `- adx_sitesettingid: 5e7a0c19-0000-4000-8000-00000000010${index}\n  adx_name: ${name}\n  adx_value: "${value}"`,
      )
      .join('\n'),
  );
  const initial = {
    version: 1,
    mappings: {
      x_card: {
        entitySet: 'x_cards',
        idColumn: 'x_cardid',
        nameColumn: 'x_title',
        fields: {
          x_title: { dataverseType: 'nvarchar' },
          // A Solution column's exported MaxValue (KB) is its limit.
          x_note: { dataverseType: 'file', maxValue: 1 },
          x_badge: { dataverseType: 'image', isPrimary: true, canStoreFullImage: true },
          x_price: { dataverseType: 'money' },
          x_holder: { dataverseType: 'customer' },
        },
        relationships: {
          // A file column's FileAttachment relationship of its own name, as a Solution export declares it.
          x_note: { entity: 'fileattachment', from: 'x_note', to: 'fileattachmentid', many: false },
          transactioncurrencyid: {
            entity: 'transactioncurrency',
            from: 'transactioncurrencyid',
            to: 'transactioncurrencyid',
            many: false,
          },
          x_holder_account: { entity: 'account', from: 'x_holder', to: 'accountid', many: false },
          x_holder_contact: { entity: 'contact', from: 'x_holder', to: 'contactid', many: false },
        },
      },
      account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' },
      contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
    },
    tables: {
      x_card: [{ x_cardid: CARD, x_title: 'Invented card' }],
      transactioncurrency: [
        {
          transactioncurrencyid: CURRENCY,
          currencyname: 'Invented Crown',
          isocurrencycode: 'XIC',
          currencysymbol: '¤',
          exchangerate: 1,
          currencyprecision: 2,
          statecode: 0,
        },
      ],
      account: [{ accountid: COMPANY, name: 'Invented company' }],
      contact: [{ contactid: VISITOR, fullname: 'Invented visitor' }],
    },
    permissions: [
      {
        id: 'cards',
        entity: 'x_card',
        scope: 'global',
        roles: ['Member'],
        operations: ['read', 'create', 'update', 'delete', 'append', 'appendTo'],
      },
      { id: 'accounts', entity: 'account', scope: 'global', roles: ['Member'], operations: ['read', 'append'] },
    ],
    settings: { permissionMode: 'enforce', associationPermissions: 'enforce' },
    simulator: { mode: 'local', pageMode: 'local', live: { origin: null }, endpoints: [] },
  };
  const app = ownedClose(
    t,
    await createSimulator({ sourceDir: dir, stateFile: path.join(dir, 'state.json'), initial, watch: false }),
  );
  const cookie = signInHeaders(app, VISITOR, { roles: ['Member'] }).cookie;
  const token = /value="([^"]+)"/.exec(
    await (await fetch(`${app.url}/_layout/tokenhtml`, { headers: { cookie } })).text(),
  )[1];
  const call = (method, route, body, headers = {}) =>
    fetch(`${app.url}${route.startsWith('/') ? route : `/_api/${route}`}`, {
      method,
      body: body && typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body,
      headers: {
        cookie,
        'x-requested-with': 'XMLHttpRequest',
        ...(method === 'GET' ? {} : { __RequestVerificationToken: token }),
        ...(body && typeof body === 'object' && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
    });
  call.cookie = cookie;
  call.token = token;
  return { app, call };
}

// Writes the request bytes itself: a browser sends a header character up to U+00FF as that one byte.
function latin1Put(app, cookie, token, route, name) {
  const { hostname, port } = new URL(app.url);
  const head = [
    `PUT ${route} HTTP/1.1`,
    `host: ${hostname}:${port}`,
    `cookie: ${cookie}`,
    'x-requested-with: XMLHttpRequest',
    `__RequestVerificationToken: ${token}`,
    'content-type: application/octet-stream',
    `x-ms-file-name: ${name}`,
    'content-length: 1',
    'connection: close',
    '',
    'b',
  ].join('\r\n');
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname, () => socket.write(Buffer.from(head, 'latin1')));
    let answer = '';
    socket.on('data', (chunk) => (answer += chunk.toString('latin1')));
    socket.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(answer)?.[1])));
    socket.on('error', reject);
  });
}

const stored = async (call, column) => {
  const response = await call('GET', `x_cards(${CARD})/${column}/$value`);
  await response.arrayBuffer();
  return [response.status, response.headers.get('x-ms-file-name'), response.headers.get('content-disposition')];
};

test('an upload without a name is stored as Untitled.txt, over a named file and on an image column', async (t) => {
  // file-upload-without-name:put, patch, repatch and image-put.
  const { call } = await site(t);
  assert.equal((await call('PUT', `x_cards(${CARD})/x_note`, 'one', OCTET)).status, 204);
  assert.deepEqual(await stored(call, 'x_note'), [200, 'Untitled.txt', 'inline; filename=Untitled.txt']);
  const named = await call('PUT', `x_cards(${CARD})/x_note`, 'two', { ...OCTET, 'x-ms-file-name': 'named.txt' });
  assert.equal(named.status, 204);
  assert.equal((await stored(call, 'x_note'))[1], 'named.txt');
  assert.equal((await call('PATCH', `x_cards(${CARD})/x_note`, 'three', OCTET)).status, 204);
  assert.equal((await stored(call, 'x_note'))[1], 'Untitled.txt', 'a nameless re-upload replaces the stored name');
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4520000000049454e44ae426082',
    'hex',
  );
  assert.equal((await call('PUT', `x_cards(${CARD})/x_badge`, png, OCTET)).status, 204);
  const image = await call('GET', `x_cards(${CARD})/x_badge/$value?size=full`);
  await image.arrayBuffer();
  assert.equal(image.headers.get('x-ms-file-name'), 'Untitled.txt');
});

test('a slash name is served quoted and a Latin-1 header name is stored percent-encoded', async (t) => {
  // path-name-value: inline; filename="dir/pqgap.txt"; pages-client-upload-sizes:non-ascii-value: pqgap-ä.txt in the
  // header was stored and served as pqgap-%C3%A4.txt.
  const { app, call } = await site(t);
  await call('PUT', `x_cards(${CARD})/x_note`, 'a', { ...OCTET, 'x-ms-file-name': 'dir/card.txt' });
  assert.deepEqual(await stored(call, 'x_note'), [200, 'dir/card.txt', 'inline; filename="dir/card.txt"']);
  assert.equal(await latin1Put(app, call.cookie, call.token, `/_api/x_cards(${CARD})/x_note`, 'card-ä.txt'), 204);
  assert.deepEqual(await stored(call, 'x_note'), [200, 'card-%C3%A4.txt', 'inline; filename=card-%C3%A4.txt']);
});

test('an upload over the column limit from the exported MaxValue is refused and stores nothing', async (t) => {
  // pages-client-upload-sizes:five-mb and five-mb-value: refused with "Common Data Service error occurred.", then 404.
  const { call } = await site(t);
  const refused = await call('PUT', `x_cards(${CARD})/x_note`, Buffer.alloc(1025, 80), {
    ...OCTET,
    'x-ms-file-name': 'big.bin',
  });
  const body = await refused.json();
  assert.deepEqual(Object.keys(body.error), ['code', 'message', 'cdscode']);
  assert.equal(body.error.message, 'Common Data Service error occurred.');
  assert.equal((await stored(call, 'x_note'))[0], 404);
});

// @test-kind observation: dec17-portal probe-fields-more-ab-1797630461873 file-select-column:select after.a and after.b returned the uploaded file's name beside the selected file id, absent from the context
test('selecting an uploaded file includes its name without adding it to the requested column list', async (t) => {
  const { call } = await site(t);
  const route = `x_cards(${CARD})`;
  const put = await call('PUT', `${route}/x_note`, 'card', { ...OCTET, 'x-ms-file-name': 'card.txt' });
  assert.equal(put.status, 204);
  const row = await (await call('GET', `${route}?$select=x_title,x_note,x_badge`)).json();
  assert.match(row['@odata.context'], /#x_cards\(x_title,x_note,x_badge\)\/\$entity$/);
  assert.match(row.x_note, /^[0-9a-f-]{36}$/i);
  assert.equal(row.x_note_name, 'card.txt');
});

// @test-kind observation: dec17-portal r7b-spare-zero-ab-1797670149150 zero-byte-upload:put and patch (listed.a and listed.b, paqvilo-developer webapi-contract-parity): an empty file upload answers 400 9004010D cdscode 0x80060888 and stores nothing; zero-byte-upload:column (listed.a and listed.b): the empty file column reads "<column>": null
test('a zero-byte file upload is refused by PUT and PATCH, stores nothing and the empty column reads null', async (t) => {
  const { call } = await site(t);
  for (const method of ['PUT', 'PATCH']) {
    const refused = await call(method, `x_cards(${CARD})/x_note`, Buffer.alloc(0), {
      ...OCTET,
      'x-ms-file-name': 'empty.txt',
    });
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), {
      error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x80060888' },
    });
    const value = await call('GET', `x_cards(${CARD})/x_note/$value`);
    assert.equal(value.status, 404);
    assert.equal((await value.json()).error.cdscode, '0x80040217');
  }
  // zero-byte-upload:column: the empty column reads null under its own name.
  const row = await (await call('GET', `x_cards(${CARD})?$select=x_title,x_note`)).json();
  assert.equal(row.x_note, null);
  assert.equal(Object.hasOwn(row, 'x_note_name'), false);
  assert.equal(Object.hasOwn(row, '_x_note_value'), false);
});

// @test-kind observation: dec17-portal r9-spare-listed-ab-1797673201428 file-name-nul-query:put and value (listed.a and listed.b, paqvilo-developer webapi-contract-parity): a file name with a NUL in the x-ms-file-name query answers 400 9004010D cdscode 0x80040216 and stores nothing (404 cdscode 0x80040217)
test('a file name with a NUL in the query is refused with cdscode 0x80040216 and stores nothing', async (t) => {
  const { call } = await site(t);
  const refused = await call('PUT', `x_cards(${CARD})/x_note?x-ms-file-name=pqgap%00.txt`, Buffer.from('nul'), OCTET);
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), {
    error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x80040216' },
  });
  const value = await call('GET', `x_cards(${CARD})/x_note/$value`);
  assert.equal(value.status, 404);
  assert.equal((await value.json()).error.cdscode, '0x80040217');
});

test('a money update needs no grant on the stamped currency and reads in the row currency with its lookup', async (t) => {
  // negative-money-formatted-value:post, read, patch and read-patched.
  const { call } = await site(t);
  const created = await call('POST', 'x_cards', { x_title: 'Priced', x_price: -1234.5 });
  assert.equal(created.status, 204);
  const id = /\(([^)]+)\)/.exec(created.headers.get('odata-entityid'))[1];
  assert.equal((await call('PATCH', `x_cards(${id})`, { x_price: -3 })).status, 204);
  const prefer = { Prefer: 'odata.include-annotations="*"' };
  const read = await (await call('GET', `x_cards(${id})?$select=x_title,x_price`, undefined, prefer)).json();
  assert.equal(read[`x_price${FORMATTED}`], '(¤3.00)');
  assert.equal(read._transactioncurrencyid_value, CURRENCY);
  assert.equal(read[`_transactioncurrencyid_value${FORMATTED}`], 'Invented Crown');
  assert.equal(read['_transactioncurrencyid_value@Microsoft.Dynamics.CRM.lookuplogicalname'], 'transactioncurrency');
  const plain = await (await call('GET', `x_cards(${id})?$select=x_title`, undefined, prefer)).json();
  assert.equal(Object.hasOwn(plain, '_transactioncurrencyid_value'), false, 'no money column, no currency');
});

test('a $select naming a listed Customer column by its logical name answers 400 9004010A', async (t) => {
  // customer-bind-navigation-listed:read and read-account.
  const { call } = await site(t);
  const bound = await call('PATCH', `x_cards(${CARD})`, { 'x_holder_account@odata.bind': `/accounts(${COMPANY})` });
  assert.equal(bound.status, 204);
  const read = await call('GET', `x_cards(${CARD})?$select=x_title,x_holder`);
  assert.equal(read.status, 400);
  assert.deepEqual(await read.json(), {
    error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' },
  });
});

test('without a summary provider every Data Summarization request answers the platform 500 error page', async (t) => {
  // data-summary-refusals, every phase: text/html 500 with the no-cache headers.
  const { call } = await site(t);
  for (const route of ['/_api/summarization/data/v1.0/x_cards', `/_api/summarization/data/v1.0/x_cards(${CARD})`]) {
    const response = await call('GET', route);
    assert.equal(response.status, 500);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
    assert.equal(response.headers.get('pragma'), 'no-cache');
    assert.equal(response.headers.get('expires'), '-1');
    assert.match(await response.text(), /We're sorry, but something went wrong \(500\)/);
  }
});
