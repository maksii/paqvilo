// @test-kind security: the local storage endpoints, identity provider and SharePoint fixture answer programs and pages of this machine, not a web page of another site or a rebound host name.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startIdentityProvider } from '../lib/identity-provider.mjs';
import { foreignCaller } from '../lib/loopback-url.mjs';
import { createSharePointFixtureServer } from '../lib/sharepoint-contract.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { parts, signText, startEndpoints } from './support/azure-endpoints.mjs';

const EVIL = 'https://other.example.test';
const PORTAL = 'http://localhost:4300';
/** [headers a browser or program sends beside the Host, whether the endpoint answers] */
const CALLERS = [
  [{}, true],
  [{ origin: 'http://127.0.0.1:4300' }, true],
  [{ origin: PORTAL, 'sec-fetch-site': 'cross-site' }, true],
  [{ 'sec-fetch-site': 'same-site' }, true],
  [{ 'sec-fetch-site': 'none' }, true],
  [{ 'sec-fetch-site': 'cross-site', referer: `${PORTAL}/orders` }, true],
  [{ origin: EVIL }, false],
  [{ origin: EVIL, 'sec-fetch-site': 'cross-site' }, false],
  [{ origin: 'null' }, false],
  [{ origin: 'http://localhost.example.test' }, false],
  [{ origin: EVIL, referer: PORTAL }, false],
  [{ 'sec-fetch-site': 'cross-site' }, false],
  [{ 'sec-fetch-site': 'cross-site', referer: `${EVIL}/localhost` }, false],
  [{ 'sec-fetch-site': 'cross-site', referer: 'not an address' }, false],
];
const HOSTS = [
  ['localhost:1', true],
  ['127.0.0.1:1', true],
  ['[::1]:1', true],
  ['127.0.0.1', true],
  ['other.example.test:1', false],
  ['localhost.example.test', false],
  ['127.0.0.1.example.test:1', false],
  ['127.0.0.1@other.example.test', false],
  ['192.168.1.20:1', false],
  ['', false],
  [undefined, false],
];

test('a caller is judged by its Host, Origin, Sec-Fetch-Site and Referer', () => {
  for (const [headers, answered] of CALLERS) {
    const reason = foreignCaller({ headers: { host: '127.0.0.1:1', ...headers } });
    assert.equal(reason, answered ? null : 'page', JSON.stringify(headers));
  }
  for (const [host, answered] of HOSTS)
    assert.equal(foreignCaller({ headers: { host } }), answered ? null : 'host', String(host));
  const allows = (origin) => origin === EVIL;
  assert.equal(foreignCaller({ headers: { host: 'localhost', origin: EVIL } }, allows), null);
  assert.equal(foreignCaller({ headers: { host: 'other.example.test', origin: EVIL } }, allows), 'host');
});

/** The query of an account SAS for everything, signed as documented (create-account-sas). */
function accountSas({ AccountName: account, AccountKey: key }) {
  const fields = { sp: 'rwdlacup', ss: 'bqt', srt: 'sco', st: '', se: '2099-01-01T00:00:00Z', sip: '', spr: '' };
  const version = '2021-12-02';
  const sig = signText(key, [account, ...Object.values(fields), version, '', ''].join('\n'));
  const { sp, ss, srt, se } = fields;
  return new URLSearchParams({ sp, ss, srt, se, sv: version, sig });
}
/** Sends the headers as given, which fetch would not. */
function send(address, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(address, { method, headers, agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const { statusCode: status, headers: received } = response;
        resolve({ status, headers: received, text: Buffer.concat(chunks).toString('utf8') });
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

for (const key of ['generated', 'development'])
  test(`a page of another site cannot use the storage endpoints with a valid signature (${key} key)`, async (t) => {
    const { endpoints, blob, queue, table } = await startEndpoints(t, { providers: { azureEndpoints: { key } } });
    const strings = parts(endpoints.connectionStrings().storage);
    const sas = accountSas(strings);
    assert.equal((await queue('PUT', '/orders')).status, 201);
    assert.equal((await blob('PUT', '/orders?restype=container')).status, 201);
    assert.equal((await table('GET', '/Tables')).status, 200);
    const at = { blob: '/orders?restype=container&comp=list&', queue: '/orders/messages?', table: '/Tables?' };
    const addresses = {
      blob: `${strings.BlobEndpoint}${at.blob}${sas}`,
      queue: `${strings.QueueEndpoint}${at.queue}${sas}`,
      table: `${strings.TableEndpoint}${at.table}${sas}`,
    };
    const foreign = [
      { host: 'other.example.test' },
      { origin: EVIL },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
    ];
    for (const [service, address] of Object.entries(addresses)) {
      assert.equal((await send(address)).status, 200, `${service}: the signature itself is valid`);
      for (const headers of foreign) {
        const refused = await send(address, { headers });
        assert.equal(refused.status, 403, `${service} ${JSON.stringify(headers)}`);
        assert.match(refused.text, /AuthorizationFailure/);
        assert.equal(refused.headers['access-control-allow-origin'], undefined);
      }
    }
    // A form post needs no preflight, so the refusal has to come before the message is stored.
    const post = { method: 'POST', body: '<QueueMessage><MessageText>x</MessageText></QueueMessage>' };
    const page = { origin: EVIL, 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' };
    assert.equal((await send(addresses.queue, { ...post, headers: page })).status, 403);
    assert.doesNotMatch((await queue('GET', '/orders/messages?peekonly=true')).text, /MessageText/);
    // A page of this machine, here the portal under its other name.
    const local = { origin: PORTAL, 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' };
    assert.equal((await send(addresses.queue, { ...post, headers: local })).status, 201);
    assert.match((await queue('GET', '/orders/messages?peekonly=true')).text, /<MessageText>x</);
  });

test('a refused request does not say whether its signature or account is right', async (t) => {
  const { endpoints } = await startEndpoints(t);
  const { origin } = new URL(parts(endpoints.connectionStrings().storage).BlobEndpoint);
  const refused = await send(`${origin}/unknown/orders`, { headers: { origin: EVIL } });
  assert.deepEqual([refused.status, refused.headers['x-ms-error-code']], [403, 'AuthorizationFailure']);
  const preflight = { origin: EVIL, 'access-control-request-method': 'PUT' };
  const asked = await send(`${origin}/unknown/orders`, { method: 'OPTIONS', headers: preflight });
  assert.deepEqual([asked.status, asked.headers['access-control-allow-origin']], [403, undefined]);
});

test('the local identity provider refuses other host names and serves sign-ins that start on any page', async (t) => {
  const provider = await startIdentityProvider({ providers: () => [], users: () => [] });
  ownedFixture(t).add(() => provider.close());
  const { port } = new URL(provider.origin);
  for (const host of ['other.example.test', `other.example.test:${port}`, `127.0.0.1.example.test:${port}`]) {
    const refused = await send(provider.origin, { headers: { host } });
    assert.equal(refused.status, 403, host);
    assert.doesNotMatch(refused.text, /aria-label="Providers"/);
  }
  // The portal sends the browser here, also after a link on a page of another site.
  for (const headers of [{}, { host: `localhost:${port}` }, { 'sec-fetch-site': 'cross-site', referer: `${EVIL}/` }])
    assert.equal((await send(provider.origin, { headers })).status, 200, JSON.stringify(headers));
});

test('the SharePoint fixture refuses pages of other sites before it changes a file', async (t) => {
  const fixtures = { sites: { 'site-a': {} }, drives: { 'drive-a': { siteId: 'site-a' } }, items: [] };
  const fixture = await createSharePointFixtureServer({ fixtures });
  ownedFixture(t).add(() => fixture.close());
  const root = `${fixture.url}/sites/site-a/drives/drive-a/root:/notes.txt:/content`;
  const put = (headers) =>
    send(root, { method: 'PUT', headers: { 'content-type': 'text/plain', ...headers }, body: 'x' });
  for (const headers of [{ host: 'other.example.test' }, { origin: EVIL }, { 'sec-fetch-site': 'cross-site' }]) {
    const refused = await put(headers);
    assert.deepEqual([refused.status, JSON.parse(refused.text).error.code], [403, 'accessDenied']);
  }
  assert.equal((await put({ origin: PORTAL })).status, 201, 'the file was not there before');
});
