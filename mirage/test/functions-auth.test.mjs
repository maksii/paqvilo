// The opt-in authentication gate of the local Functions host (--auth require) against a running local authority.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { DataStore, emptyState } from '../lib/data.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { runHttpFunction } from '../lib/functions-http.mjs';
import { createServerClock } from '../lib/server-clock.mjs';
import { functionsHostOptions } from '../functions-host.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { fake, start } from './support/functions-host-fixture.mjs';
import { testSigningKey } from './support/signed-in-dataverse.mjs';

const TENANT = '10000000-0000-4000-8000-0000000000f1';
const APP = '10000000-0000-4000-8000-0000000000f2';
const ADA = '10000000-0000-4000-8000-0000000000f3';
const AUDIENCE = 'api://orders';
const HOUR = 3_600_000;
const ada = {
  azureactivedirectoryobjectid: ADA,
  fullname: 'Ada Łuk',
  domainname: 'ada@contoso.example',
  firstname: 'Ada',
  lastname: 'Łuk',
};

async function authority(t) {
  const clock = createServerClock();
  const api = await startDataverseApi({
    store: await new DataStore({ state: emptyState() }).init(),
    settings: dataverseSettings({ tenantId: TENANT }),
    signingKey: testSigningKey(),
    clock,
    log: () => {},
  });
  let open = true;
  const stop = async () => {
    if (open) await api.close();
    open = false;
  };
  ownedFixture(t).add(stop);
  const token = (more) =>
    api.issueAccessToken({ origin: api.origin, appId: APP, audience: AUDIENCE, user: ada, ...more });
  return { api, clock, stop, token };
}

const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const read = (token) =>
  token
    .split('.')
    .slice(0, 2)
    .map((item) => JSON.parse(Buffer.from(item, 'base64url')));
/** The token with other claims or another header, signed again. */
function resigned(token, { claims, head, key = testSigningKey().privateKey }) {
  const [oldHead, oldClaims] = read(token);
  const signed = `${part({ ...oldHead, ...head })}.${part({ ...oldClaims, ...claims })}`;
  return `${signed}.${sign('sha256', Buffer.from(signed), key).toString('base64url')}`;
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });
const executed = (lines) => lines.filter((line) => line === 'info Executing Orders').length;
const principalOf = (headers) => JSON.parse(Buffer.from(headers['x-ms-client-principal'], 'base64').toString('utf8'));

/** A host with the gate; order(headers) calls its function. */
async function gated(t, auth = { audiences: [AUDIENCE] }, more = {}) {
  const local = await authority(t);
  const running = await start(t, { auth: { authority: local.api.authority, ...auth }, ...more });
  const order = (headers) => running.call('POST', '/api/orders/7', '{}', headers);
  return { ...local, ...running, order };
}

// @test-kind security: App Service documents that "Require authentication" with HTTP 401 keeps unauthenticated requests from the app; the challenge text and the empty body are a local model without a recording.
test('a function runs only for a valid token of the local authority', async (t) => {
  const { order, token, lines, api } = await gated(t);
  const valid = token();
  assert.equal((await order(bearer(valid))).status, 202);
  assert.equal(executed(lines), 1);

  const seconds = Math.floor(Date.now() / 1000);
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const [head, claims, signature] = valid.split('.');
  const refused = async (headers, reason) => {
    const answer = await order(headers);
    const expected = reason ? `Bearer error="invalid_token", error_description="${reason}"` : 'Bearer';
    assert.deepEqual(
      [answer.status, answer.headers.get('www-authenticate'), answer.text],
      [401, expected, ''],
      reason ?? JSON.stringify(headers),
    );
  };
  await refused({}, null);
  await refused({ authorization: 'Basic YTpi' }, null);
  await refused({ 'x-functions-key': 'invented' }, null);
  const malformed = 'The token is not an RS256 JSON Web Token';
  await refused(bearer('invented'), malformed);
  await refused(bearer('a.b.c'), malformed);
  await refused(bearer(`${part(null)}.${part(null)}.x`), malformed);
  await refused(bearer(`${part({ alg: 'none' })}.${claims}.`), malformed);
  await refused(bearer(`${part({ ...read(valid)[0], alg: 'HS256' })}.${claims}.${signature}`), malformed);
  const unsigned = 'The signature is not of the local authority';
  await refused(bearer(`${head}.${claims}.`), unsigned);
  await refused(bearer(`${head}.${part({ ...read(valid)[1], oid: APP })}.${signature}`), unsigned);
  await refused(bearer(resigned(valid, { key: other })), unsigned);
  await refused(bearer(resigned(valid, { head: { kid: 'other' } })), unsigned);
  const issuer = 'The issuer is not the local authority';
  await refused(bearer(resigned(valid, { claims: { iss: `https://sts.windows.net/${TENANT}/` } })), issuer);
  await refused(bearer(resigned(valid, { claims: { iss: `${api.origin}/${APP}/` } })), issuer);
  // The issuer of the authority's ID tokens.
  await refused(bearer(resigned(valid, { claims: { iss: `${api.origin}/${TENANT}/v2.0` } })), issuer);
  await refused(bearer(resigned(valid, { claims: { exp: seconds - 301 } })), 'The token is expired');
  await refused(bearer(resigned(valid, { claims: { exp: undefined } })), 'The token has no expiry');
  await refused(bearer(resigned(valid, { claims: { nbf: seconds + 400 } })), 'The token is not valid yet');
  await refused(bearer(token({ audience: 'api://other' })), 'The audience is not allowed');
  await refused(bearer(resigned(valid, { claims: { aud: undefined } })), 'The audience is not allowed');
  assert.equal(executed(lines), 1, 'no refused request ran the function');
});

// @test-kind security: every address except the status page and local administration needs a token, as "Require authentication" applies to all calls to an app.
test('the gate covers unknown addresses, and leaves the status page, administration and other triggers', async (t) => {
  const { call, token, lines } = await gated(t);
  assert.equal((await call('GET', '/api/none')).status, 401);
  assert.equal((await call('GET', '/api/none', undefined, bearer(token()))).status, 404);
  assert.equal((await call('GET', '/')).status, 200);
  assert.equal((await call('GET', '/admin/functions')).status, 200);
  assert.equal((await call('POST', '/admin/functions/Timer')).status, 202);
  assert.equal((await call('POST', '/admin/drain')).status, 200);
  assert.ok(lines.includes('info Executed Timer'));
  assert.ok(lines.includes('info Executed Batch'), 'the message of the timer reaches its function');
});

// @test-kind unproven: Learn does not state that App Service answers a preflight before it authenticates. A browser sends no token with one, so a page could not call the function otherwise.
test('a preflight of a listed origin needs no token, and its page can read the 401', async (t) => {
  const origin = 'http://127.0.0.1:4300';
  const { call, order, token } = await gated(t, undefined, { cors: { origins: origin } });
  const ask = { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization' };
  const preflight = await call('OPTIONS', '/api/orders/7', undefined, ask);
  assert.deepEqual([preflight.status, preflight.headers.get('access-control-allow-headers')], [204, 'authorization']);
  for (const [headers, status] of [
    [{}, 401],
    [bearer(token()), 202],
  ]) {
    const answer = await order({ origin, ...headers });
    assert.deepEqual([answer.status, answer.headers.get('access-control-allow-origin')], [status, origin]);
  }
  const other = await call('OPTIONS', '/api/orders/7', undefined, { ...ask, origin: 'http://127.0.0.1:4301' });
  assert.deepEqual([other.status, other.headers.get('access-control-allow-origin')], [401, null]);
});

// @test-kind security: Learn documents these headers and that external requests cannot set them; the type names besides tid and oid are a local model without a recording.
test('the function gets the identity of the token and never one that the caller states', async (t) => {
  const { order, token } = await gated(t);
  const forged = {
    'x-ms-client-principal': 'forged',
    'X-MS-CLIENT-PRINCIPAL-ID': 'forged',
    'x-ms-client-principal-name': 'forged',
    'x-ms-client-principal-idp': 'forged',
    'x-ms-client-principal-other': 'forged',
    'x-ms-token-aad-access-token': 'forged',
  };
  const user = (await order({ ...forged, ...bearer(token()), 'x-kept': 'yes' })).json().headers;
  assert.equal(user['x-kept'], 'yes');
  assert.equal(user['x-ms-client-principal-id'], ADA);
  assert.equal(user['x-ms-client-principal-name'], 'ada@contoso.example');
  assert.equal(user['x-ms-client-principal-idp'], 'aad');
  assert.ok(!JSON.stringify(user).includes('forged'));
  const principal = principalOf(user);
  assert.deepEqual([principal.auth_typ, principal.name_typ, principal.role_typ], ['aad', 'name', 'roles']);
  const value = (typ) => principal.claims.filter((claim) => claim.typ === typ).map((claim) => claim.val);
  assert.deepEqual(value('name'), ['Ada Łuk']);
  assert.deepEqual(value('http://schemas.microsoft.com/identity/claims/tenantid'), [TENANT]);
  assert.deepEqual(value('http://schemas.microsoft.com/identity/claims/objectidentifier'), [ADA]);
  assert.ok(principal.claims.every((claim) => typeof claim.val === 'string'));

  const roles = resigned(token({ user: null }), { claims: { roles: ['Reader', 'Writer'] } });
  const application = (await order({ ...forged, ...bearer(roles) })).json().headers;
  assert.equal(application['x-ms-client-principal-name'], undefined, 'an application has no user name');
  assert.deepEqual(
    principalOf(application).claims.filter((claim) => claim.typ === 'roles'),
    ['Reader', 'Writer'].map((val) => ({ typ: 'roles', val })),
  );
});

// @test-kind compatibility: projects simulate a sign-in locally by sending the identity headers by hand, which Learn describes; only the gate removes them.
test('without the gate the identity headers of the caller reach the function unchanged', async (t) => {
  const { call } = await start(t);
  const stated = {
    'x-ms-client-principal': Buffer.from('{"auth_typ":"aad","claims":[]}').toString('base64'),
    'x-ms-client-principal-id': ADA,
    'x-ms-client-principal-name': 'ada@contoso.example',
    'x-ms-client-principal-idp': 'aad',
    'x-ms-token-aad-access-token': 'invented',
  };
  const answer = await call('POST', '/api/orders/7', '{}', stated);
  assert.equal(answer.status, 202);
  const { headers } = answer.json();
  assert.deepEqual(Object.fromEntries(Object.keys(stated).map((name) => [name, headers[name]])), stated);
});

// @test-kind security: a caller can name headers in Connection, which are then not forwarded; it must not remove its identity that way.
test('the web server of the worker gets the identity whatever the caller names in Connection', async (t) => {
  let seen, metadata;
  const worker = http.createServer((request, response) => {
    seen = request.headers;
    response.end('done');
  });
  const front = http.createServer((request, response) =>
    runHttpFunction({
      route: { fn: { trigger: { name: 'req' }, bindings: [] } },
      values: {},
      request,
      headers: request.headers,
      identity: { 'x-ms-client-principal-name': 'Łuk' },
      response,
      url: new URL(request.url, 'http://127.0.0.1'),
      capabilities: { HttpUri: `http://127.0.0.1:${worker.address().port}` },
      invoke: async (_fn, payload) => {
        metadata = JSON.parse(payload.triggerMetadata.Headers.json);
        return { outputData: [] };
      },
      failed: (_fn, error) => assert.fail(error),
      limit: 1024,
    }),
  );
  for (const server of [worker, front]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    ownedFixture(t).add(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });
  }
  const headers = { connection: 'close, x-ms-client-principal-name, x-gone', 'x-gone': '1' };
  const request = http.get({ host: '127.0.0.1', port: front.address().port, headers });
  const [response] = await once(request, 'response');
  response.resume();
  assert.equal(response.statusCode, 200);
  assert.equal(seen['x-gone'], undefined);
  assert.equal(Buffer.from(seen['x-ms-client-principal-name'], 'latin1').toString('utf8'), 'Łuk');
  assert.equal(metadata['x-ms-client-principal-name'], 'Łuk');
});

// @test-kind contract: a token counts at the server time of its authority, and its other listed addresses are issuers too.
test('the gate follows the time, the names and the end of the authority', async (t) => {
  const { order, token, clock, stop, lines } = await gated(t, { issuers: ['https://sign-in.contoso.example'] });
  const named = token({ origin: 'https://sign-in.contoso.example', audience: 'api://any' });
  assert.equal((await order(bearer(named))).status, 202, 'without audiences every audience counts');
  const before = token();
  clock.change({ offsetMs: 2 * HOUR }, 'test');
  assert.match((await order(bearer(before))).headers.get('www-authenticate'), /The token is expired/);
  const after = token();
  assert.equal((await order(bearer(after))).status, 202);
  await stop();
  const answer = await order(bearer(after));
  assert.equal(answer.status, 401, 'a token that cannot be checked is not taken');
  assert.match(answer.headers.get('www-authenticate'), /signing keys of the local authority cannot be read/);
  assert.ok(lines.some((line) => /^warn Authentication refuses requests: the keys at .* cannot be read/.test(line)));
});

// @test-kind contract: a caller that leaves while the gate reads the signing keys gets no invocation and no error line. The order of the steps is set by the held key answer, not by a wait.
test('a caller that leaves while the keys are read runs nothing', async (t) => {
  const local = await authority(t);
  // The authority behind a door that holds the first answer, so the gate is still reading when the caller leaves.
  let open, asked;
  const opened = new Promise((resolve) => (open = resolve));
  const waiting = new Promise((resolve) => (asked = resolve));
  const door = http.createServer(async (request, response) => {
    asked();
    await opened;
    const answer = await fetch(local.api.origin + request.url);
    response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') }).end(await answer.text());
  });
  door.listen(0, '127.0.0.1');
  await once(door, 'listening');
  ownedFixture(t).add(() => {
    open(); // a failed test leaves no held answer behind
    return new Promise((resolve) => door.close(resolve));
  });
  const authorityUrl = local.api.authority.replace(local.api.origin, `http://127.0.0.1:${door.address().port}`);
  const { host, lines, call } = await start(t, {
    auth: { authority: authorityUrl, issuers: [local.api.origin], audiences: [AUDIENCE] },
  });

  const request = http.request(`${host.origin}/api/orders/7`, { method: 'POST', headers: bearer(local.token()) });
  request.on('error', () => {});
  request.end('{}');
  await waiting;
  // Not events.once: it would reject with the error that the destroy itself raises.
  const left = new Promise((resolve) => request.once('close', resolve));
  request.destroy();
  await left;
  // An answered request on another connection: the host has handled the closed one by then.
  assert.equal((await call('GET', '/')).status, 200);
  open();
  assert.equal((await call('POST', '/api/orders/7', '{}', bearer(local.token()))).status, 202);
  assert.equal(executed(lines), 1, 'only the caller that stayed ran the function');
  assert.deepEqual(
    lines.filter((line) => line.startsWith('error')),
    [],
  );
});

// @test-kind contract: the option surface of the gate.
test('authentication options are checked before anything starts', () => {
  const local = `http://127.0.0.1:9001/${TENANT}`;
  const parse = (args, env = { MIRAGE_AUTHORITY_URL: local }) =>
    functionsHostOptions(['--app', path.dirname(fake), ...args], env).auth;
  assert.equal(parse([]), undefined);
  assert.deepEqual(parse(['--auth', 'require']), { authority: local, issuers: [], audiences: [] });
  assert.deepEqual(
    parse(
      [
        ...['--auth', 'require', '--auth-authority', local, '--auth-audience', 'api://a, b'],
        ...['--auth-issuer', 'https://127.0.0.1:9443'],
      ],
      {},
    ),
    { authority: local, issuers: ['https://127.0.0.1:9443'], audiences: ['api://a', 'b'] },
  );
  const required = ['--auth', 'require'];
  for (const [args, message, env] of [
    [['--auth', 'allow'], /--auth must be require, not "allow"/],
    [['--auth-audience', 'a'], /--auth-audience needs --auth require/],
    [required, /--auth require needs the local authority/, {}],
    [required, /--auth require needs the local authority/, { MIRAGE_AUTHORITY_URL: '' }],
    [[...required, '--auth-authority', 'http://127.0.0.1:9001'], /loopback address with its tenant/],
    [[...required, '--auth-authority', `https://login.example.test/${TENANT}`], /loopback address with its tenant/],
    [[...required, '--auth-authority', `${local}/v2.0`], /loopback address with its tenant/],
    [[...required, '--auth-issuer', 'https://127.0.0.1:9443/'], /--auth-issuer needs origins/],
    [[...required, '--auth-issuer', ','], /--auth-issuer needs origins/],
    [[...required, '--auth-audience', ','], /--auth-audience needs audiences/],
  ])
    assert.throws(() => parse(args, env), message);
});
