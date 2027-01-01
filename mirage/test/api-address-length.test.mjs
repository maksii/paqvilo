// @test-kind observation: the 404 of a hosted site to a portal Web API address over 4,096 characters of path or query string, as sent, and its headers (mirage/docs/dataverse-parity.md#long-portal-web-api-addresses), recorded in two runs; the finding and the requests of Mirage's own are tagged contract
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { longApiAddress } from '../lib/api-address-length.mjs';
import { LiveBridge } from '../lib/live.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { contact, grant, id, openPathSite } from './support/permission-path-site.mjs';

const LIMIT = 4096;
const CODE = 'WEBAPI_ADDRESS_TOO_LONG';
/** `start` with an ending that makes its query string (or without one its path) `length` characters long. */
const padded = (start, length, character = 'a') => {
  const mark = start.indexOf('?');
  return start + character.repeat(length - (mark < 0 ? start.length : start.length - mark - 1));
};
const EMPTY_404 = { status: 404, type: null, body: '' };
/** The answer to a signed-in request of an address. */
async function sendTo(app, cookie, address, init = {}) {
  const response = await fetch(app.url + address, { ...init, headers: { cookie, ...init.headers } });
  return { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
}

async function openSite(t, observed) {
  const state = {
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid' },
      x_child: { entitySet: 'x_children', idColumn: 'x_childid', nameColumn: 'x_name' },
    },
    tables: {
      contact: [{ contactid: contact.id }],
      x_child: ['b1', 'b2'].map((tail) => ({ x_childid: id(tail), x_name: tail })),
    },
    permissions: [grant('children', 'x_child', 'global')],
  };
  const site = await openPathSite(t, state, {
    columns: { x_child: 'x_childid,x_name' },
    liquid: { plain: 'text' },
    observed,
  });
  const { cookieHeader } = site.app.signIn(contact.id, { roles: ['Member'] });
  return { ...site, cookie: cookieHeader, send: (address, init) => sendTo(site.app, cookieHeader, address, init) };
}

test('a list takes a query string of 4,096 characters and not one more', async (t) => {
  const { send, findings } = await openSite(t);
  const list = '/_api/x_children?$select=x_name&$filter=x_name%20ne%20%27';
  const read = (length) => send(`${padded(list, length - 3)}%27`);
  const answered = await read(LIMIT);
  assert.equal(answered.status, 200);
  assert.equal(JSON.parse(answered.body).value.length, 2);
  assert.deepEqual(await findings(CODE), []);
  assert.deepEqual(await read(LIMIT + 1), EMPTY_404);
});

test('an encoded character counts as three, as it is sent', async (t) => {
  const { send } = await openSite(t);
  // With the other text decoded, each address here would be far under the limit.
  const start = '/_api/x_children?$select=x_name&$filter=x_name%20ne%20%27' + '%2B'.repeat(1300);
  const read = (length) => send(`${padded(start, length - 3)}%27`);
  assert.equal((await read(LIMIT)).status, 200);
  assert.deepEqual(await read(LIMIT + 1), EMPTY_404);
});

test('a path takes 4,096 characters: an unknown table answers as with a short name', async (t) => {
  const { send } = await openSite(t);
  const unknown = (length) => send(padded('/_api/x_none', length));
  const short = await send('/_api/x_none');
  assert.equal(short.status, 400);
  assert.equal((await unknown(LIMIT)).status, 400);
  assert.deepEqual(await unknown(LIMIT + 1), EMPTY_404);
});

test('HEAD and DELETE have the same limit; a short HEAD is 406', async (t) => {
  const { app, send } = await openSite(t, { webApiReadResponse: 'jsonnet-indented' });
  const list = '/_api/x_children?$select=x_name&unused=';
  const head = async (length) => (await send(padded(list, length), { method: 'HEAD' })).status;
  assert.deepEqual([await head(40), await head(LIMIT), await head(LIMIT + 1)], [406, 406, 404]);
  const row = `/_api/x_children(${id('ff')})?unused=`;
  const remove = (length) =>
    send(padded(row, length), { method: 'DELETE', headers: { __RequestVerificationToken: app.portalToken } });
  // Within the limit the unknown parameter is refused by name, also for a row that does not exist.
  for (const length of [row.length, LIMIT]) {
    const answer = await remove(length);
    assert.equal(answer.status, 400);
    assert.match(answer.body, /"9004010B".*The unused query parameter is not supported/s);
  }
  assert.deepEqual(await remove(LIMIT + 1), EMPTY_404);
});

test('the 404 has the headers of an answer that the application never saw', async (t) => {
  const { app, cookie } = await openSite(t);
  const read = async (method, length) => {
    const response = await fetch(app.url + padded('/_api/x_children?$select=x_name&unused=', length), {
      method,
      headers: { cookie, __RequestVerificationToken: app.portalToken },
    });
    await response.arrayBuffer();
    return response.headers;
  };
  const sent = ['cache-control', 'pragma', 'expires', 'content-length', 'server-timing'];
  const notSent = [
    'x-ms-request-id',
    'content-type',
    'content-security-policy',
    'strict-transport-security',
    'x-frame-options',
    'set-cookie',
  ];
  const timing = 'response-code; desc=404';
  for (const [method, serverTiming] of [
    ['GET', `${timing}, correlationId; desc=00000000-0000-0000-0000-000000000000`],
    ['HEAD', timing],
    ['DELETE', timing],
  ]) {
    const headers = await read(method, LIMIT + 1);
    assert.deepEqual(
      sent.map((name) => headers.get(name)),
      ['no-cache, no-store, must-revalidate', 'no-cache', '-1', '0', serverTiming],
      method,
    );
    assert.deepEqual(
      notSent.filter((name) => headers.has(name)),
      [],
      method,
    );
  }
  assert.ok((await read('GET', 80)).has('x-ms-request-id'));
});

test('the two limits are separate, for a read by ID too', async (t) => {
  const { send } = await openSite(t);
  const row = `/_api/x_children(${id('b1')})?$select=x_name&unused=`;
  const short = await send(`${row}a`);
  const full = padded(row, LIMIT);
  assert.ok(full.length > LIMIT);
  assert.equal((await send(full)).status, short.status);
  assert.notEqual(short.status, 404);
  assert.deepEqual(await send(padded(row, LIMIT + 1)), EMPTY_404);
});

test('a fetchXml address takes 4,096 characters of query string', async (t) => {
  const { send } = await openSite(t);
  const xml = (value) =>
    `<fetch><entity name="x_child"><attribute name="x_name" /><filter><condition attribute="x_name" operator="ne" value="${value}" /></filter></entity></fetch>`;
  const start = `/_api/x_children?fetchXml=${encodeURIComponent(xml(''))}`;
  const read = (length) => {
    const value = 'a'.repeat(length - (start.length - start.indexOf('?') - 1));
    return send(`/_api/x_children?fetchXml=${encodeURIComponent(xml(value))}`);
  };
  const answered = await read(LIMIT);
  assert.equal(answered.status, 200);
  assert.equal(JSON.parse(answered.body).value.length, 2);
  assert.deepEqual(await read(LIMIT + 1), EMPTY_404);
});

// @test-kind contract: the refused request is one finding for its path, with the length, the limit and the part, and no value of the query
test('the refusal is reported once for its path and names the part that is too long', async (t) => {
  const { send, findings } = await openSite(t);
  // A hex marker such as aaa can occur naturally in the diagnostic's trace or span ID.
  for (const tail of ['b1', 'b2'])
    await send(padded(`/_api/x_children(${id(tail)})?$select=x_name&unused=`, LIMIT + 1, 'z'));
  const [row, ...others] = await findings(CODE);
  const { path: address, queryLength, limit, count, severity } = row;
  assert.deepEqual(
    [address, queryLength, limit, count, severity, others.length],
    ['/_api/x_children(<id>)', LIMIT + 1, LIMIT, 2, 'warning', 0],
  );
  assert.match(row.message, /has a query string of 4,097 characters\. The limit is 4,096/);
  assert.match(row.message, /so does Mirage/);
  assert.doesNotMatch(JSON.stringify(row), /zzz/);
  await send(padded('/_api/x_none', LIMIT + 1));
  const long = (await findings(CODE)).find(({ pathLength }) => pathLength === LIMIT + 1);
  assert.match(long.message, /has a path of 4,097 characters\./);
  assert.ok(long.path.length < 250);
  const both = longApiAddress(padded('/_api/x_none', LIMIT + 1) + padded('?a=', LIMIT + 1));
  assert.match(both.message, /has a path of 4,097 characters and a query string of 4,097 characters\./);
});

// @test-kind contract: a write over the limit changes nothing, a page address is not limited, and the request of the local dataset binding is answered
test('a refused write changes nothing; a page and the local dataset binding keep their long addresses', async (t) => {
  const { app, send, findings } = await openSite(t);
  const names = () => app.store.snapshot().tables.x_child.map((child) => child.x_name);
  const patch = await send(padded(`/_api/x_children(${id('b1')})?unused=`, LIMIT + 1), {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: app.portalToken },
    body: JSON.stringify({ x_name: 'changed' }),
  });
  assert.deepEqual(patch, EMPTY_404);
  assert.deepEqual(names(), ['b1', 'b2']);
  assert.equal((await send(padded('/plain/?text=', LIMIT + 1))).status, 200);
  const before = (await findings(CODE)).length;
  const binding = await send(padded('/_api/x_children?$select=x_name&unused=', LIMIT + 1), {
    headers: { 'x-paqvilo-local-binding': 'dataset' },
  });
  assert.notEqual(binding.status, 404);
  assert.equal((await findings(CODE)).length, before);
});

// @test-kind contract: a request for the connected site is left to that site; Mirage reports it, counted as it is sent
test('live mode sends a long address to the connected site and reports it', async (t) => {
  const origin = 'https://portal.example.test';
  const bridge = new LiveBridge({ origin });
  const sent = [];
  const answer = (url, type, body) => ({
    status: () => 200,
    headers: () => ({ 'content-type': type }),
    body: async () => Buffer.from(body),
    url: () => url,
    dispose: async () => {},
  });
  bridge.context = {
    request: {
      fetch: async (url) => {
        sent.push(new URL(url));
        return url.endsWith('/_layout/tokenhtml')
          ? answer(url, 'text/html', '<input name="__RequestVerificationToken" type="hidden" value="T" />')
          : answer(url, 'application/json', '{"value":[]}');
      },
    },
  };
  const sourceDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-long-address-'));
  ownedFixture(t).remove(() => fs.rm(sourceDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(sourceDir, 'website.yml'), 'adx_websiteid: site\nadx_name: Contoso');
  const app = await createSimulator({
    sourceDir,
    port: 0,
    watch: false,
    liveBridge: bridge,
    initial: {
      version: 1,
      mappings: { x_child: { entitySet: 'x_children', idColumn: 'x_childid' } },
      tables: { x_child: [] },
      permissions: [],
      settings: { permissionMode: 'permissive' },
      simulator: { mode: 'live', pageMode: 'local', identity: { roles: [] }, live: { origin }, endpoints: [] },
    },
  });
  ownedFixture(t).add(() => app.close());
  const read = async (length) => {
    const response = await fetch(app.url + padded('/_api/x_children?$select=x_name&$filter=', length));
    assert.equal(response.status, 200);
    await response.text();
    const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
    return diagnostics.filter(({ code }) => code === CODE);
  };
  assert.deepEqual(await read(LIMIT), []);
  const [finding, ...rest] = await read(LIMIT + 1);
  assert.deepEqual(
    [finding.path, finding.queryLength, finding.count, rest.length],
    ['/_api/x_children', LIMIT + 1, 1, 0],
  );
  assert.match(finding.message, /Mirage sends this request to the connected site/);
  assert.equal(sent.at(-1).search.length, LIMIT + 2);
  // Mirage's own addresses can hold a quote, which is sent to the site as %27.
  const quoted = padded("/_api/x_children?$filter=x_name%20eq%20'", LIMIT);
  assert.equal(longApiAddress(quoted), null);
  assert.ok(longApiAddress(quoted, { live: true }).queryLength > LIMIT);
});
