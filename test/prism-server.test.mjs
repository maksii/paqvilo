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
import { refractClient } from '../prism/refract-client.mjs';
import { refractMethods } from '../prism/rpc.mjs';
import { prismHost } from '../prism/ui/adapters/prism-host.mjs';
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
  const reply = {};
  const server = await listen(async (req, res) => {
    const form = new URLSearchParams(await readBody(req));
    requests.push(Object.fromEntries(form));
    if (req.url !== `/${TENANT}/oauth2/v2.0/token` || form.get('client_secret') !== secret)
      return send(res, 401, { error: 'invalid_client' });
    send(res, 200, {
      access_token: `token-for-${form.get('scope')}`,
      token_type: 'Bearer',
      expires_in: 3600,
      ...reply,
    });
  });
  return { ...server, requests, reply };
}

/** A stand-in Refract daemon with the /api/v1 shapes Prism uses; `test` exercises the profile's OAuth like Refract. */
async function fakeRefract(env) {
  const state = { profiles: new Map(), sessions: [], closed: [], launched: [], openedDigest: SHA };
  const status = {
    runtime: '.NET test',
    platform: 'test',
    capabilities: { expectedPackageIdentity: true, expectedLegacyConnection: true },
  };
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
    if (route === 'GET /api/v1/status') return send(res, 200, status);
    if (route === 'POST /api/v1/connections') {
      const profile = { ...JSON.parse(await readBody(req)), id: crypto.randomUUID() };
      // Refract validates names itself; the stand-in refuses one marker so a refusal can be tested.
      if (profile.name.startsWith('Refused'))
        return send(res, 400, { code: 'invalid_connection_name', message: 'Refract refused the name.', status: 400 });
      state.profiles.set(profile.id, profile);
      return send(res, 200, profile);
    }
    if (url.pathname.includes('/device-auth/')) return send(res, 200, { status: state.deviceStatus });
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
      if (profile.deviceOAuth) return send(res, 200, { userId: 'earlier-user' });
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
    if (route === 'GET /api/v1/connections') return send(res, 200, [...state.profiles.values()]);
    if (route === 'GET /api/v1/plugins') return send(res, 200, [{ ...IDENTITY }]);
    if (route === 'GET /api/v1/store/plugins/Pkg.One/versions')
      return send(res, 200, Object.fromEntries(url.searchParams));
    if (route === 'GET /api/v1/plugins/Pkg.One/factories')
      return send(res, 200, [{ name: 'One', typeName: 'Pkg.One.Plugin' }]);
    if (route === 'POST /api/v1/legacy/parse')
      return send(res, 200, {
        pluginName: JSON.parse(await readBody(req)).arguments[0],
        connectionName: state.connectionName,
      });
    if (route === 'POST /api/v1/legacy/launch') {
      const body = JSON.parse(await readBody(req));
      if (state.legacyGate) {
        state.legacyGate.reached.resolve();
        await state.legacyGate.resume.promise;
      }
      const current = [...state.profiles.values()].find((profile) => profile.name === state.connectionName);
      if (Object.hasOwn(body, 'expectedConnectionId') && body.expectedConnectionId !== (current?.id ?? null))
        return send(res, 409, { code: 'legacy_connection_changed', message: 'Connection changed.' });
      state.launched.push(body);
      return send(res, 200, openSession({ packageId: 'Pkg.One', sessionId: body.sessionId }));
    }
    if (route === 'GET /api/v1/sessions') return send(res, 200, state.sessions);
    if (url.pathname.includes('/files/')) return res.end('fixture');
    if (route === 'POST /api/v1/sessions') {
      state.opened = JSON.parse(await readBody(req));
      if (state.openGate) {
        state.openGate.reached.resolve();
        await state.openGate.resume.promise;
        if (res.destroyed) return;
      }
      return send(res, 200, openSession(state.opened));
    }
    const session = /^\/api\/v1\/sessions\/([^/]+)(\/duplicate)?$/.exec(url.pathname);
    if (session?.[2] && req.method === 'POST')
      return send(res, 200, openSession({ ...JSON.parse(await readBody(req)), packageId: 'Pkg.One' }));
    if (session && req.method === 'DELETE') {
      if (state.closeFailed) return send(res, 500, { code: 'close_failed', message: 'Cannot close session.' });
      state.closed.push(session[1]);
      return send(res, 200, { id: session[1], closed: true });
    }
    send(res, 404, { code: 'not_found', message: route, status: 404 });
  });
  return { ...server, state, status };
}

async function prism(t, { secret = 'mirage-secret' } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-server-'));
  const fixture = ownedFixture(t);
  fixture.add(() => fs.rm(directory, { recursive: true, force: true }));
  const upstream = await authority(secret);
  fixture.add(upstream.close);
  let refract;
  const paths = prismPaths({ state: path.join(directory, 'state') });
  const started = await startPrism({
    paths,
    refract: { root: directory, hostStaged: true, kitDirectory: null },
    env: { CONTOSO_SECRET: secret },
    directories: [directory],
    startDaemon: async ({ env }) => {
      refract = await fakeRefract(env);
      return {
        endpoint: refract.origin,
        pid: process.pid,
        status: refract.status,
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
  return { ...started, paths, cookie, csrf, call, rpc, upstream, refract: () => refract };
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

// @test-kind contract: portable views enable optional actions only when their current host implements them.
test('Prism advertises just the RPC operations implemented by the running server', async (t) => {
  const { call, rpc } = await prism(t);
  const { methods } = await (await call('/api/prism/status', { method: 'GET' })).json();
  const { refract } = prismHost({ methods });
  assert.equal(refract.supports('refract/unavailable'), false);
  assert.equal((await rpc('refract/unavailable')).body.code, 'method_not_found');
  assert.equal(refract.supports('refract/sessions/gridImage'), true);
  assert.deepEqual(methods, Object.keys(refractMethods({})));
});

// @test-kind contract: malformed worker parameters must not read a different cell or erase the tool clipboard
test('Prism rejects malformed control and clipboard arguments before dispatch', async (t) => {
  const { rpc } = await prism(t);
  const control = { sessionId: crypto.randomUUID(), controlId: 'original' };
  for (const [operation, params] of [
    ['gridImage', { row: 1 }],
    ['gridImage', { column: 1, row: '2' }],
    ['rows', { offset: 1.5 }],
    ['listPaint', { row: '0' }],
    ['embeddedBrowser', {}],
    ['embeddedBrowser', { revision: -1 }],
    ['clipboardWrite', { text: false }],
  ]) {
    const result = await rpc(`refract/sessions/${operation}`, { ...control, ...params });
    assert.equal(result.status, 400, operation);
    assert.equal(result.body.code, 'invalid_params', operation);
  }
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

test('only a request in the owner’s state folder stops Prism', async (t) => {
  const { call, paths, stopRequested } = await prism(t);
  let stopped = false;
  void stopRequested.then(() => (stopped = true));
  assert.equal((await call('/api/prism/stop')).status, 404);
  assert.equal(stopped, false);
  await fs.writeFile(paths.stop, '');
  await stopRequested;
});

// @test-kind contract: Prism forwards the requested refresh flag to the Refract package catalogue
test('refreshing available package versions requests a fresh catalogue', async (t) => {
  const { rpc } = await prism(t);
  const versions = await rpc('refract/store/versions', { packageId: 'Pkg.One', refresh: true });
  assert.equal(versions.body.result.refresh, 'true');
});

// @test-kind contract: the bridge API promises JSON domain responses and matching HTTP status codes
test('the client distinguishes an empty daemon reply from JSON and uses the HTTP error status', async (t) => {
  const fixture = await listen(async (req, res) => {
    if (req.url.endsWith('/status')) return res.end();
    return send(res, 409, { status: 200, code: 'fixture_refusal', message: 'Refused' });
  });
  ownedFixture(t).add(fixture.close);
  const client = refractClient(fixture.origin);
  await assert.rejects(client.status(), { code: 'refract_transport_error', status: 502 });
  await assert.rejects(client.plugins.list(), { code: 'fixture_refusal', status: 409 });
});

test('an unsuccessful device-code attempt never tests the identity of a previous sign-in', async (t) => {
  const { call, refract } = await prism(t);
  const connection = await (
    await call('/api/prism/connections', {
      body: {
        name: 'Device',
        kind: 'dataverse',
        url: 'https://invented.example',
        auth: { type: 'device-code', tenantId: TENANT },
      },
    })
  ).json();
  for (const status of ['pending', 'slow_down', 'expired', 'denied', 'authorized']) {
    refract().state.deviceStatus = status;
    const result = await (await call(`/api/prism/connections/${connection.id}/device/${crypto.randomUUID()}`)).json();
    assert.equal(result.status, status);
    assert.equal(result.connection.health.state, status === 'authorized' ? 'ready' : 'signin');
  }
});

test('original downloads preserve the selected filename and reject malformed paths', async (t) => {
  const { call } = await prism(t);
  const path = `/api/refract/files/${crypto.randomUUID()}/${crypto.randomUUID()}/`;
  const downloaded = await call(path + encodeURIComponent('Résumé (A).zip'), { method: 'GET' });
  assert.equal(await downloaded.text(), 'fixture');
  assert.equal(
    downloaded.headers.get('content-disposition'),
    "attachment; filename*=UTF-8''R%C3%A9sum%C3%A9%20%28A%29.zip",
  );
  for (const invalid of ['%ZZ', 'folder%2Fname', 'folder%5Cname']) {
    assert.equal((await call(path + invalid, { method: 'GET' })).status, 400);
  }
});

test('a malformed CSRF token is refused without a byte length error', async (t) => {
  const { call } = await prism(t);
  const response = await call('/api/refract/rpc', {
    body: { method: 'refract/status' },
    headers: { 'x-paqvilo-prism-csrf': 'é'.repeat(64) },
  });
  assert.equal(response.status, 403);
});

test('original scripted documents are served once to a sandboxed frame with their own policy', async (t) => {
  const { call, origin, cookie } = await prism(t);
  const route = '/api/prism/scripted-document';
  const html = '<!doctype html><p>Fixture</p>';
  assert.equal((await call(route, { body: { html }, headers: { 'x-paqvilo-prism-csrf': '' } })).status, 403);
  const prepared = await call(route, { body: { html } });
  assert.equal(prepared.status, 201);
  const { url } = await prepared.json();
  assert.equal(new URL(url).origin, origin);
  assert.equal((await fetch(url)).status, 401);
  const response = await fetch(url, { headers: { cookie, 'sec-fetch-dest': 'iframe' } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), html);
  const policy = response.headers.get('content-security-policy');
  assert.match(policy, /sandbox allow-scripts;/);
  assert.doesNotMatch(policy, /allow-same-origin/);
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /frame-ancestors 'self'/);
  assert.equal((await fetch(url, { headers: { cookie, 'sec-fetch-dest': 'iframe' } })).status, 404);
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

test('a running worker cannot refresh through a former linked issuer before Prism polls', async (t) => {
  const { call, upstream, refract, paths } = await prism(t);
  const stateFile = path.join(paths.root, 'linked-state.json');
  const dataverse = {
    enabled: true,
    tenantId: TENANT,
    origin: 'http://127.0.0.1:41234',
    trustedAuthority: [upstream.origin],
  };
  const admin = await listen(async (req, res) => send(res, 200, { dataverse, stateFile }));
  t.after(admin.close);
  const definition = clientSecretConnection(dataverse.origin);
  definition.auth.authority = upstream.origin + '/' + TENANT;
  definition.mirage = { adminUrl: admin.origin + '/_sim/', stateFile };
  const connection = await (await call('/api/prism/connections', { body: definition })).json();
  assert.equal(connection.health.state, 'ready');
  const before = upstream.requests.length;
  delete dataverse.trustedAuthority;
  const endpoint = refract().origin + '/api/v1/connections/' + connection.refract.connectionId + '/test';
  assert.equal((await fetch(endpoint, { method: 'POST' })).status, 401);
  assert.equal(upstream.requests.length, before);
});

test('the broker never invents a token type or a lifetime for an invalid authority reply', async (t) => {
  const { call, upstream } = await prism(t);
  const connection = await (
    await call('/api/prism/connections', { body: clientSecretConnection(upstream.origin) })
  ).json();
  for (const [field, value] of [
    ['token_type', 'Other'],
    ['expires_in', 0],
    ['expires_in', undefined],
    ['expires_in', true],
    ['access_token', ''],
  ]) {
    upstream.reply[field] = value;
    const result = await (await call(`/api/prism/connections/${connection.id}/check`, { body: {} })).json();
    assert.notEqual(result.health.state, 'ready');
    delete upstream.reply[field];
  }
  upstream.reply.expires_in = '3599';
  const restored = await (await call(`/api/prism/connections/${connection.id}/check`, { body: {} })).json();
  assert.equal(restored.health.state, 'ready');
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

test('Prism pins the approved identity in Refract before activation, including legacy launches', async (t) => {
  const { rpc, refract } = await prism(t);
  await rpc('refract/plugins/approve', { ...IDENTITY, confirmed: true });
  assert.equal((await rpc('refract/sessions/open', IDENTITY)).status, 200);
  assert.equal((await rpc('refract/legacy/launch', { arguments: ['One'] })).status, 200);
  assert.equal(refract().state.launched[0].expectedConnectionId, null);
  for (const body of [refract().state.opened, refract().state.launched[0]]) {
    assert.equal(body.expectedPackageId, IDENTITY.packageId);
    assert.equal(body.expectedVersion, IDENTITY.version);
    assert.equal(body.expectedSha256, IDENTITY.sha256);
  }
});

test('revoking approval cancels a pending open before its session becomes visible', async (t) => {
  const { rpc, refract } = await prism(t);
  const { state } = refract();
  state.openGate = { reached: Promise.withResolvers(), resume: Promise.withResolvers() };
  await rpc('refract/plugins/approve', { ...IDENTITY, confirmed: true });
  const opening = rpc('refract/sessions/open', IDENTITY);
  await state.openGate.reached.promise;
  try {
    assert.equal((await rpc('refract/plugins/revoke', IDENTITY)).status, 200);
  } finally {
    state.openGate.resume.resolve();
  }
  assert.equal((await opening).body.code, 'native_execution_consent_revoked');
  assert.deepEqual(state.sessions, []);
});

test('revoking approval reports a failed close and still removes consent', async (t) => {
  const { rpc, refract } = await prism(t);
  await rpc('refract/plugins/approve', { ...IDENTITY, confirmed: true });
  await rpc('refract/sessions/open', IDENTITY);
  refract().state.closeFailed = true;
  const revoked = await rpc('refract/plugins/revoke', IDENTITY);
  assert.equal(revoked.status, 500);
  assert.equal(revoked.body.code, 'close_failed');
  assert.equal((await rpc('refract/sessions/open', IDENTITY)).status, 409);
});

test('revocation retires only closed workers’ binding revisions, including a late rebind response', async () => {
  const [closed, pending, retained] = Array.from({ length: 3 }, () => crypto.randomUUID());
  const running = new Set([closed, pending, retained]);
  const gate = Promise.withResolvers();
  const methods = refractMethods({
    approvals: { revoke: async () => {} },
    client: {
      sessions: {
        list: async () => [...running].map((id) => ({ ...IDENTITY, id, packageSha256: SHA, status: 'running' })),
        rebind: async (id) => (id === pending ? gate.promise : { session: { id } }),
        close: async (id) => {
          if (id === retained) throw new Error('Could not close worker.');
          running.delete(id);
          return { closed: true };
        },
        state: async (id) => {
          if (!running.has(id)) throw Object.assign(new Error('Closed.'), { code: 'session_not_found' });
          return {};
        },
      },
    },
  });
  const rebind = (sessionId) => methods['refract/sessions/rebind']({ sessionId, connectionId: crypto.randomUUID() });
  await rebind(closed);
  await rebind(retained);
  const late = rebind(pending);
  try {
    await assert.rejects(methods['refract/plugins/revoke'](IDENTITY), /Could not close worker/);
  } finally {
    gate.resolve({ session: { id: pending } });
    await late;
  }
  for (const sessionId of [closed, pending])
    await assert.rejects(methods['refract/sessions/state']({ sessionId }), { code: 'session_not_found' });
  await assert.rejects(methods['refract/sessions/state']({ sessionId: retained }), { code: 'session_binding_changed' });
});

test('a session is closed if the approval record becomes unreadable during startup', async (t) => {
  const { rpc, refract, paths } = await prism(t);
  const { state } = refract();
  state.openGate = { reached: Promise.withResolvers(), resume: Promise.withResolvers() };
  await rpc('refract/plugins/approve', { ...IDENTITY, confirmed: true });
  const opening = rpc('refract/sessions/open', IDENTITY);
  await state.openGate.reached.promise;
  try {
    await fs.writeFile(paths.approvals, '{');
  } finally {
    state.openGate.resume.resolve();
  }
  assert.equal((await opening).body.code, 'prism_state_invalid');
  assert.deepEqual(state.closed, [state.sessions[0].id]);
});

test('a legacy launch cannot silently change the connection confirmed by the user', async (t) => {
  const { rpc, refract } = await prism(t);
  const { state } = refract();
  const id = crypto.randomUUID();
  state.profiles.set(id, { id, name: 'Local' });
  state.connectionName = 'Local';
  await rpc('refract/plugins/approve', { ...IDENTITY, confirmed: true });
  const params = { arguments: ['One'] };
  const inspected = await rpc('refract/legacy/inspect', params);
  assert.deepEqual(inspected.body.result, { ...IDENTITY, approved: true, connectionId: id });
  assert.equal((await rpc('refract/legacy/launch', params)).body.code, 'legacy_connection_changed');
  const launch = { ...params, ...inspected.body.result };
  assert.equal((await rpc('refract/legacy/launch', launch)).status, 200);
  state.connectionName = null;
  assert.equal((await rpc('refract/legacy/launch', launch)).status, 409);
  assert.equal((await rpc('refract/legacy/launch', { ...launch, connectionId: null, sha256: OTHER_SHA })).status, 409);
  assert.equal(state.launched.length, 1);
});

test('Refract checks the legacy connection again after Prism has dispatched the launch', async (t) => {
  const { rpc, refract } = await prism(t);
  const { state } = refract();
  const id = crypto.randomUUID();
  state.connectionName = 'Selected';
  state.profiles.set(id, { id, name: state.connectionName });
  await rpc('refract/plugins/approve', { ...IDENTITY, confirmed: true });
  state.legacyGate = { reached: Promise.withResolvers(), resume: Promise.withResolvers() };
  const launch = rpc('refract/legacy/launch', { ...IDENTITY, connectionId: id, arguments: ['One'] });
  await state.legacyGate.reached.promise;
  const replacement = crypto.randomUUID();
  state.profiles.delete(id);
  state.profiles.set(replacement, { id: replacement, name: state.connectionName });
  state.legacyGate.resume.resolve();
  assert.equal((await launch).status, 409);
  assert.deepEqual(state.launched, []);
});

test('a second workbench page cannot act on a session another page is rebinding or has rebound', async () => {
  const sessionId = crypto.randomUUID();
  const session = { id: sessionId, connectionId: crypto.randomUUID() };
  const original = session.connectionId;
  const target = crypto.randomUUID();
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const actions = [];
  const firstAction = Promise.withResolvers();
  const methods = refractMethods({
    client: {
      sessions: {
        list: async () => [{ ...session }],
        rebind: async (id, params) => {
          reached.resolve();
          await resume.promise;
          session.connectionId = params.connectionId;
          return { session: { ...session }, state: {} };
        },
        event: async () => {
          actions.push(session.connectionId);
          await firstAction.promise;
        },
        dialog: async () => ({ dialog: null }),
        answer: async () => true,
      },
    },
  });
  const connections = [{ id: 'live', name: 'Live', environment: 'prod', refractConnectionId: target }];
  const attachPage = async () => {
    const [attach] = await methods['refract/sessions/list']();
    return prismHost({
      attach,
      connections: () => connections,
      request: async (_, path, { method, params }) => ({
        result: await methods[method](params),
      }),
    }).refract;
  };
  const first = await attachPage();
  const second = await attachPage();
  const event = (page) =>
    page.call('refract/sessions/event', { sessionId, action: { controlId: 'save', event: 'click' } });
  const saving = event(first);
  try {
    await assert.rejects(second.call('refract/sessions/rebind', { sessionId, connectionId: target }), {
      code: 'session_busy',
    });
  } finally {
    firstAction.resolve();
  }
  await saving;
  const rebind = first.call(
    'refract/sessions/rebind',
    { sessionId, connectionId: target },
    { connection: connections[0] },
  );
  await reached.promise;
  try {
    await assert.rejects(event(second), { code: 'session_busy' });
    await assert.rejects(second.call('refract/sessions/answer', { sessionId, dialogId: crypto.randomUUID() }), {
      code: 'session_busy',
    });
    assert.deepEqual(await first.call('refract/sessions/dialog', { sessionId }), { dialog: null });
  } finally {
    resume.resolve();
  }
  await rebind;
  await assert.rejects(event(second), { code: 'session_binding_changed' });
  await assert.rejects(
    methods['refract/sessions/event']({ sessionId, action: { controlId: 'save', event: 'click' } }),
    { code: 'session_binding_changed' },
  );
  await assert.rejects(second.call('refract/sessions/rebind', { sessionId, connectionId: target }), {
    code: 'session_binding_changed',
  });
  await event(first);
  await event(await attachPage());
  assert.deepEqual(actions, [original, target, target]);
});

test('a reloaded page can force close a worker blocked on a rebind dialog but cannot answer it', async () => {
  const sessionId = crypto.randomUUID();
  const resume = Promise.withResolvers();
  const methods = refractMethods({
    client: {
      sessions: {
        rebind: async () => resume.promise,
        answer: async () => true,
        close: async () => ({ closed: true }),
      },
    },
  });
  const pending = methods['refract/sessions/rebind']({
    sessionId,
    viewerId: 'before',
    connectionId: crypto.randomUUID(),
  });
  const page = { sessionId, viewerId: 'after' };
  try {
    await assert.rejects(methods['refract/sessions/answer']({ ...page, dialogId: crypto.randomUUID() }), {
      code: 'session_busy',
    });
    assert.deepEqual(await methods['refract/sessions/close'](page), { closed: true });
  } finally {
    resume.reject(Object.assign(new Error('Closed'), { code: 'session_not_found' }));
    await assert.rejects(pending, { code: 'session_not_found' });
  }
});

test('a failed response after rebinding invalidates older views and exports survive the next close', async () => {
  const sessionId = crypto.randomUUID();
  const session = { id: sessionId, connectionId: crypto.randomUUID() };
  const target = crypto.randomUUID();
  const methods = refractMethods({
    client: {
      sessions: {
        list: async () => [{ ...session }],
        rebind: async (id, params) => {
          session.connectionId = params.connectionId;
          throw Object.assign(new Error('Could not save this selection.'), { status: 500 });
        },
        event: async () => ({}),
        requestClose: async () => ({ closed: true }),
        files: async () => [{ id: 'file' }],
      },
    },
  });
  const invoke = async (operation, bindingRevision, params) =>
    methods['refract/sessions/' + operation]({ sessionId, bindingRevision, ...params });
  await assert.rejects(invoke('rebind', 0, { connectionId: target }), /Could not save/);
  assert.equal(session.connectionId, target);
  await assert.rejects(invoke('event', 0, { action: { controlId: 'save', event: 'click' } }), {
    code: 'session_binding_changed',
  });
  const [{ bindingRevision }] = await methods['refract/sessions/list']();
  await invoke('requestClose', bindingRevision);
  assert.deepEqual(await invoke('files', bindingRevision), [{ id: 'file' }]);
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
