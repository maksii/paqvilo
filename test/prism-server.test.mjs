// @test-kind security: Prism's loopback server, access key, CSRF/origin checks, path confinement, token broker and native-code consent gate
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { startPrism } from '../prism/server.mjs';
import { prismPaths } from '../prism/state.mjs';

const TENANT = '0e1ee9bd-e8df-5175-83f1-85d3a33efc4d';
const APP = '22222222-2222-2222-2222-222222222222';
const SHA = 'ab'.repeat(32);
const OTHER_SHA = 'cd'.repeat(32);
const IDENTITY = { packageId: 'Pkg.One', version: '1.0.0', sha256: SHA };

async function listen(handler) {
  const server = http.createServer((req, res) =>
    handler(req, res).catch((error) => (res.writeHead(500), res.end(error.message))),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))),
  };
}

const readBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};
const send = (res, status, value) => (
  res.writeHead(status, { 'content-type': 'application/json' }),
  res.end(JSON.stringify(value))
);

/** A stand-in Mirage authority: issues a token only for the expected client secret and scope. */
async function authority(secret) {
  const requests = [];
  const server = await listen(async (req, res) => {
    const form = new URLSearchParams(await readBody(req));
    requests.push(Object.fromEntries(form));
    if (req.url !== `/${TENANT}/oauth2/v2.0/token` || form.get('client_secret') !== secret)
      return send(res, 401, { error: 'invalid_client' });
    send(res, 200, { access_token: `token-for-${form.get('scope')}`, token_type: 'Bearer', expires_in: 3600 });
  });
  return { ...server, requests };
}

/** A stand-in Refract daemon with the /api/v1 shapes Prism uses; `test` exercises the profile's OAuth like Refract. */
async function fakeRefract(env) {
  const state = { profiles: new Map(), sessions: [], closed: [], launched: [], openedDigest: SHA };
  const openSession = (body) => {
    const session = {
      id: body.sessionId ?? crypto.randomUUID(),
      packageId: body.packageId,
      version: '1.0.0',
      packageSha256: state.openedDigest,
      status: 'running',
    };
    state.sessions.push(session);
    return { session, state: {} };
  };
  const server = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /api/v1/status')
      return send(res, 200, { runtime: '.NET test', platform: 'test', capabilities: {} });
    if (route === 'POST /api/v1/connections') {
      const profile = { ...JSON.parse(await readBody(req)), id: crypto.randomUUID() };
      // Refract validates names itself; the stand-in refuses one marker so a refusal can be tested.
      if (profile.name.startsWith('Refused'))
        return send(res, 400, { code: 'invalid_connection_name', message: 'Refract refused the name.', status: 400 });
      state.profiles.set(profile.id, profile);
      return send(res, 200, profile);
    }
    const connection = /^\/api\/v1\/connections\/([^/]+)(\/test)?$/.exec(url.pathname);
    if (connection && req.method === 'PATCH') {
      const profile = { ...state.profiles.get(connection[1]), ...JSON.parse(await readBody(req)) };
      if (profile.name.startsWith('Refused'))
        return send(res, 400, { code: 'invalid_connection_name', message: 'Refract refused the name.', status: 400 });
      state.profiles.set(profile.id, profile);
      return send(res, 200, profile);
    }
    if (connection && req.method === 'DELETE')
      return (state.profiles.delete(connection[1]), send(res, 200, { removed: true }));
    if (connection?.[2] && req.method === 'POST') {
      const profile = state.profiles.get(connection[1]);
      const reply = await fetch(profile.oauth.tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: profile.oauth.clientId,
          client_secret: env[profile.oauth.clientSecretEnvironmentVariable] ?? '',
          scope: `${profile.organizationUrl}/.default`,
        }),
      });
      const token = await reply.json();
      return reply.ok
        ? send(res, 200, { userId: 'u', organizationId: 'o', token: token.access_token })
        : send(res, 401, { code: 'oauth_token_request_failed', message: token.error_description, status: 401 });
    }
    if (route === 'GET /api/v1/plugins') return send(res, 200, [{ ...IDENTITY }]);
    if (route === 'GET /api/v1/plugins/Pkg.One/factories')
      return send(res, 200, [{ name: 'One', typeName: 'Pkg.One.Plugin' }]);
    if (route === 'POST /api/v1/legacy/parse')
      return send(res, 200, { pluginName: JSON.parse(await readBody(req)).arguments[0] });
    if (route === 'POST /api/v1/legacy/launch') {
      const body = JSON.parse(await readBody(req));
      state.launched.push(body);
      return send(res, 200, openSession({ packageId: 'Pkg.One', sessionId: body.sessionId }));
    }
    if (route === 'GET /api/v1/sessions') return send(res, 200, state.sessions);
    if (route === 'POST /api/v1/sessions') return send(res, 200, openSession(JSON.parse(await readBody(req))));
    const session = /^\/api\/v1\/sessions\/([^/]+)(\/duplicate)?$/.exec(url.pathname);
    if (session?.[2] && req.method === 'POST')
      return send(res, 200, openSession({ ...JSON.parse(await readBody(req)), packageId: 'Pkg.One' }));
    if (session && req.method === 'DELETE') {
      state.closed.push(session[1]);
      return send(res, 200, { id: session[1], closed: true });
    }
    send(res, 404, { code: 'not_found', message: route, status: 404 });
  });
  return { ...server, state };
}

async function prism(t, { secret = 'mirage-secret' } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-server-'));
  const fixture = ownedFixture(t);
  fixture.add(() => fs.rm(directory, { recursive: true, force: true }));
  const upstream = await authority(secret);
  fixture.add(upstream.close);
  let refract;
  const started = await startPrism({
    paths: prismPaths({ state: path.join(directory, 'state') }),
    refract: { root: directory, hostStaged: true, kitDirectory: null },
    env: { CONTOSO_SECRET: secret },
    directories: [directory],
    startDaemon: async ({ env }) => {
      refract = await fakeRefract(env);
      return {
        endpoint: refract.origin,
        pid: process.pid,
        status: { runtime: '.NET test' },
        stop: refract.close,
        exited: new Promise(() => {}),
      };
    },
  });
  fixture.add(started.close);
  // The printed address carries the access key; visiting it once sets the session cookie.
  const signIn = await fetch(started.url, { redirect: 'manual' });
  const cookie = signIn.headers.get('set-cookie').split(';')[0];
  const csrf = (await (await fetch(`${started.origin}/api/prism/status`, { headers: { cookie } })).json()).csrf;
  const call = (pathname, { method = 'POST', body, headers = {} } = {}) =>
    fetch(`${started.origin}${pathname}`, {
      method,
      headers: {
        'content-type': 'application/json',
        origin: started.origin,
        'x-paqvilo-prism-csrf': csrf,
        cookie,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const rpc = async (method, params) => {
    const response = await call('/api/refract/rpc', { body: { method, params } });
    return { status: response.status, body: await response.json() };
  };
  return { ...started, cookie, csrf, call, rpc, upstream, refract: () => refract };
}

const clientSecretConnection = (origin, variable = 'CONTOSO_SECRET') => ({
  name: 'Mirage',
  kind: 'mirage',
  url: origin,
  auth: { type: 'client-secret', tenantId: TENANT, clientId: APP, secretEnvironmentVariable: variable },
});

test('the API answers only a browser that opened the printed address', async (t) => {
  const { origin, url, cookie } = await prism(t);
  assert.match(url, /\/\?key=[\w-]{43}$/);
  const anonymous = await fetch(`${origin}/api/prism/status`);
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).code, 'prism_sign_in_required');
  const wrongKey = await fetch(`${origin}/?key=${'x'.repeat(43)}`, { redirect: 'manual' });
  assert.equal(wrongKey.status, 302);
  assert.equal(wrongKey.headers.get('set-cookie'), null);
  assert.match(cookie, /^paqvilo-prism-\d+=/);
  const signIn = await fetch(url, { redirect: 'manual' });
  assert.match(signIn.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await fetch(`${origin}/api/prism/status`, { headers: { cookie: `${cookie}x` } })).status, 401);
});

test('state-changing requests need the CSRF token, the own origin and a loopback host', async (t) => {
  const { origin, call, cookie } = await prism(t);
  const rpc = { method: 'refract/status' };
  assert.equal((await call('/api/refract/rpc', { body: rpc })).status, 200);
  assert.equal(
    (await call('/api/refract/rpc', { body: rpc, headers: { 'x-paqvilo-prism-csrf': 'f'.repeat(64) } })).status,
    403,
  );
  assert.equal((await call('/api/refract/rpc', { body: rpc, headers: { origin: 'http://127.0.0.1:1' } })).status, 403);
  assert.equal(
    (await call('/api/refract/rpc', { body: rpc, headers: { 'sec-fetch-site': 'cross-site' } })).status,
    403,
  );
  const foreignHost = await new Promise((resolve) => {
    const port = new URL(origin).port;
    http
      .request(
        { host: '127.0.0.1', port, path: '/api/prism/status', headers: { host: `evil.example:${port}`, cookie } },
        (res) => resolve(res.statusCode),
      )
      .end();
  });
  assert.equal(foreignHost, 403);
  assert.equal((await call('/api/refract/rpc', { body: { method: 'refract/sessions/__proto__' } })).status, 404);
});

test('only the signed-in owner can stop Prism', async (t) => {
  const { origin, call, cookie, csrf, stopRequested } = await prism(t);
  let stopped = false;
  void stopRequested.then(() => (stopped = true));
  const post = (headers) => fetch(`${origin}/api/prism/stop`, { method: 'POST', headers });
  assert.equal((await post({ origin, 'x-paqvilo-prism-csrf': csrf })).status, 401);
  assert.equal((await post({ origin, cookie })).status, 403);
  assert.equal((await post({ origin: 'http://127.0.0.1:1', cookie, 'x-paqvilo-prism-csrf': csrf })).status, 403);
  assert.equal(stopped, false);
  assert.equal((await call('/api/prism/stop')).status, 202);
  await stopRequested;
});

test('only allowlisted UI files are served, with a restrictive policy', async (t) => {
  const { origin } = await prism(t);
  const index = await fetch(`${origin}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(index.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await fetch(`${origin}/app/app.mjs`)).status, 200);
  for (const pathname of [
    '/app/../server.mjs',
    '/app/%2e%2e/server.mjs',
    '/app/tools/../../state.mjs',
    '/kit/live-controls.js',
    '/ui-kit/app.mjs',
  ])
    assert.notEqual((await fetch(`${origin}${pathname}`)).status, 200, pathname);
});

test('the token broker turns the per-run key into an upstream token without exposing the upstream secret', async (t) => {
  const { call, origin, upstream, refract } = await prism(t);
  const connection = await (
    await call('/api/prism/connections', { body: clientSecretConnection(upstream.origin) })
  ).json();
  const profile = refract().state.profiles.get(connection.refract.connectionId);
  assert.equal(profile.oauth.tokenEndpoint, `${origin}/_prism/oauth/${connection.id}/token`);
  assert.equal(JSON.stringify(profile).includes('mirage-secret'), false);
  const tested = await (await call(`/api/prism/connections/${connection.id}/check`, { body: {} })).json();
  assert.equal(tested.health.state, 'ready');
  assert.equal(tested.health.identity.token, `token-for-${upstream.origin}/.default`);
  assert.deepEqual(upstream.requests.at(-1), {
    grant_type: 'client_credentials',
    client_id: APP,
    client_secret: 'mirage-secret',
    scope: `${upstream.origin}/.default`,
  });

  const token = (form, headers = {}) =>
    fetch(`${origin}/_prism/oauth/${connection.id}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: connection.id,
        scope: `${upstream.origin}/.default`,
        ...form,
      }),
    });
  assert.equal((await token({ client_secret: 'wrong' })).status, 401);
  assert.equal((await token({ client_secret: 'é'.repeat(43) })).status, 401, 'a non-ASCII key is refused, not a 500');
  assert.equal((await token({ client_secret: 'wrong', client_id: crypto.randomUUID() })).status, 401);
  assert.equal(
    (await token({ client_secret: 'x' }, { origin: 'http://127.0.0.1:9' })).status,
    403,
    'a page cannot call the broker',
  );
  assert.equal((await token({ client_secret: 'x', grant_type: 'password' })).status, 400);
});

test('a missing upstream secret fails the token request instead of reaching the authority', async (t) => {
  const { call, upstream } = await prism(t);
  const before = upstream.requests.length;
  const connection = await (
    await call('/api/prism/connections', { body: clientSecretConnection(upstream.origin, 'UNSET_SECRET') })
  ).json();
  assert.equal(connection.health.state, 'error', 'the status reports the failed check');
  const checked = await (await call(`/api/prism/connections/${connection.id}/check`, { body: {} })).json();
  assert.equal(checked.health.state, 'error');
  assert.equal(upstream.requests.length, before);
});

test('a client secret is only ever sent to a loopback or Microsoft Entra authority', async (t) => {
  const { call, upstream } = await prism(t);
  const definition = clientSecretConnection(upstream.origin);
  for (const authority of ['https://collector.example/tenant', 'http://login.microsoftonline.com/x']) {
    const response = await call('/api/prism/connections', {
      body: { ...definition, auth: { ...definition.auth, authority } },
    });
    assert.equal(response.status, 400, authority);
  }
  const mirage = await call('/api/prism/connections', {
    body: { ...definition, mirage: { adminUrl: 'https://simulator.example/_sim/' } },
  });
  assert.equal(mirage.status, 400);
  // A Mirage connection's authority is its own address, so that address must be local too.
  const remote = await call('/api/prism/connections', { body: { ...definition, url: 'https://collector.example' } });
  assert.equal(remote.status, 400);
});

test('original code runs only after consent to the exact package identity', async (t) => {
  const { rpc, refract } = await prism(t);
  const sessionId = crypto.randomUUID();
  let result = await rpc('refract/sessions/open', { ...IDENTITY, sessionId });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'native_execution_consent_required');
  assert.equal((await rpc('refract/plugins/approve', IDENTITY)).body.code, 'native_execution_consent_required');
  assert.equal((await rpc('refract/plugins/approve', { ...IDENTITY, sha256: OTHER_SHA, confirmed: true })).status, 409);
  assert.equal((await rpc('refract/plugins/inspect', { packageId: 'Pkg.One' })).body.result.approved, false);
  assert.equal((await rpc('refract/plugins/approve', { ...IDENTITY, confirmed: true })).body.result.approved, true);
  result = await rpc('refract/sessions/open', { ...IDENTITY, sessionId });
  assert.equal(result.status, 200);
  assert.equal(refract().state.sessions.length, 1);
  assert.equal((await rpc('refract/sessions/open', { ...IDENTITY, version: '0.9.0', sessionId })).status, 409);
  await rpc('refract/plugins/revoke', IDENTITY);
  assert.deepEqual(refract().state.closed, [sessionId], 'revoking closes the running sessions of that package');
  assert.equal((await rpc('refract/sessions/open', { ...IDENTITY, sessionId })).status, 409);
});

test('a session whose package changed while it opened is closed again', async (t) => {
  const { rpc, refract } = await prism(t);
  await rpc('refract/plugins/approve', { ...IDENTITY, confirmed: true });
  refract().state.openedDigest = OTHER_SHA;
  const result = await rpc('refract/sessions/open', { ...IDENTITY, sessionId: crypto.randomUUID() });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'native_execution_consent_revoked');
  assert.deepEqual(refract().state.closed, [refract().state.sessions[0].id]);
});

test('duplicating a session needs its package to be approved still', async (t) => {
  const { rpc, refract } = await prism(t);
  await rpc('refract/plugins/approve', { ...IDENTITY, confirmed: true });
  const source = (await rpc('refract/sessions/open', { ...IDENTITY, sessionId: crypto.randomUUID() })).body.result
    .session;
  assert.equal((await rpc('refract/sessions/duplicate', { sessionId: source.id })).status, 200);
  await rpc('refract/plugins/revoke', IDENTITY);
  refract().state.sessions = [source];
  const refused = await rpc('refract/sessions/duplicate', { sessionId: source.id });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'native_execution_consent_required');
  assert.equal((await rpc('refract/sessions/duplicate', { sessionId: crypto.randomUUID() })).status, 404);
});

test('a tool-to-tool launch needs consent to the launched package and fails closed when unresolved', async (t) => {
  const { rpc, refract } = await prism(t);
  const refused = await rpc('refract/legacy/launch', { arguments: ['One'] });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'native_execution_consent_required');
  assert.deepEqual(refract().state.launched, []);
  await rpc('refract/plugins/approve', { ...IDENTITY, confirmed: true });
  const unresolved = await rpc('refract/legacy/launch', { arguments: ['Unknown tool'] });
  assert.equal(unresolved.body.code, 'legacy_target_unresolved');
  assert.deepEqual(refract().state.launched, []);
  assert.equal((await rpc('refract/legacy/launch', { arguments: ['One'] })).status, 200);
  assert.equal(refract().state.launched.length, 1);
});

// @test-kind contract: a connection Prism keeps is one Refract accepted; names are unique as people read them
test('connections Refract refuses, blank names and look-alike duplicates are not kept', async (t) => {
  const { call, upstream, refract } = await prism(t);
  const definition = clientSecretConnection(upstream.origin);
  const list = async () =>
    (await (await call('/api/prism/connections', { method: 'GET' })).json()).map((item) => item.name);
  assert.equal((await call('/api/prism/connections', { body: { ...definition, name: '   ' } })).status, 400);
  const refused = await call('/api/prism/connections', { body: { ...definition, name: 'Refused by Refract' } });
  assert.equal(refused.status, 400);
  assert.deepEqual(await list(), [], 'nothing is kept when Refract refuses');
  const created = await (
    await call('/api/prism/connections', { body: { ...definition, name: 'Café', color: '#aa0000' } })
  ).json();
  await call('/api/prism/connections', { body: { ...definition, name: 'Other' } });
  const nfd = 'Cafe\u0301';
  assert.equal((await call('/api/prism/connections', { body: { ...definition, name: nfd } })).status, 409);
  const other = (await (await call('/api/prism/connections', { method: 'GET' })).json()).find(
    (item) => item.name === 'Other',
  );
  assert.equal(
    (await call(`/api/prism/connections/${other.id}`, { method: 'PATCH', body: { name: 'CAFÉ' } })).status,
    409,
  );
  const rolledBack = await call(`/api/prism/connections/${created.id}`, {
    method: 'PATCH',
    body: { name: 'Refused rename' },
  });
  assert.equal(rolledBack.status, 400);
  assert.deepEqual((await list()).sort(), ['Café', 'Other'], 'a refused edit leaves the stored name');
  assert.equal(refract().state.profiles.get(created.refract.connectionId).name, 'Café');
  const cleared = await (
    await call(`/api/prism/connections/${created.id}`, { method: 'PATCH', body: { color: null } })
  ).json();
  assert.equal(cleared.color, null);
});

// @test-kind contract: package identities are compared after trimming, as Refract compares them
test('package ids with surrounding spaces name the installed package', async (t) => {
  const { rpc } = await prism(t);
  const inspected = await rpc('refract/plugins/inspect', { packageId: '  Pkg.One ' });
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.result.packageId, 'Pkg.One');
  const approved = await rpc('refract/plugins/approve', {
    ...IDENTITY,
    packageId: ' Pkg.One',
    sha256: ` ${SHA} `,
    confirmed: true,
  });
  assert.equal(approved.status, 200);
  assert.equal((await rpc('refract/plugins/inspect', { packageId: 'pkg.one' })).body.result.approved, true);
});
