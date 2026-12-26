// @test-kind contract: mirage/docs/sim-administration.md (State and receipts): administration writes answer a receipt, the state summary counts long lists instead of carrying them, and the testing client reads the token once.
import assert from 'node:assert/strict';
import test from 'node:test';
import { connectRuntime } from '../testing/runtime.mjs';
import { startAdminHosts } from './support/admin-hosts.mjs';

const TABLES = 500;
const CONTACT = '10000000-0000-4000-8000-000000000009';
const id = (n) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const fields = Object.fromEntries(
  Array.from({ length: 40 }, (_, i) => [
    `x_column${i}`,
    { type: 'string', maxLength: 200, displayName: `Column ${i}` },
  ]),
);
// 500 invented tables, `rows` of them stored in the first one.
const largeState = (rows) => ({
  version: 1,
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
    ...Object.fromEntries(
      Array.from({ length: TABLES }, (_, i) => [
        `x_table${i}`,
        { entitySet: `x_table${i}s`, idColumn: `x_table${i}id`, nameColumn: 'x_column0', fields },
      ]),
    ),
  },
  tables: {
    contact: [{ contactid: CONTACT, fullname: 'Alice Contoso', statecode: 0 }],
    x_table0: Array.from({ length: rows }, (_, i) => ({ x_table0id: id(i), x_column0: 'Contoso row '.repeat(80) })),
  },
  permissions: [],
  simulator: { mode: 'local', pageMode: 'local', identity: { contactId: CONTACT, roles: [] }, endpoints: [] },
});
const snippets = Array.from(
  { length: 300 },
  (_, i) =>
    `- adx_contentsnippetid: ${id(5000 + i)}\n  adx_name: Snippet ${i}\n  adx_value: "${'Contoso text '.repeat(30)}"`,
).join('\n');
const hostsWith = (t, rows) =>
  startAdminHosts(t, {
    portalFiles: { 'contentsnippet.yml': snippets },
    portal: { initial: largeState(rows) },
    standalone: { initial: largeState(rows) },
  });
// The configuration each host accepts at runtime.
const PATCHES = { 'power-pages': { mode: 'local' }, standalone: { operations: {} } };

test('with 500 table mappings a configuration write and the state summary stay small whatever the tables hold', async (t) => {
  const measure = async (rows) => {
    const sizes = {};
    for (const { name, call } of await hostsWith(t, rows)) {
      const patch = await call('PATCH', '/api/config', { body: PATCHES[name] });
      const summary = await call('GET', '/api/state?summary=1');
      assert.deepEqual([patch.status, summary.status], [200, 200], name);
      sizes[name] = { patch: patch.bytes, summary: summary.bytes };
    }
    return sizes;
  };
  const few = await measure(2),
    many = await measure(3000);
  for (const [name, { patch, summary }] of Object.entries(many)) {
    assert.ok(patch < 2000, `${name} PATCH /config: ${patch}`);
    assert.ok(summary < 1_000_000, `${name} /state?summary=1: ${summary}`);
    // Row counts and timings differ by digits only.
    assert.ok(Math.abs(summary - few[name].summary) < 1000, `${name}: ${few[name].summary} and ${summary}`);
  }
});

test('the summary counts mappings, operations and snippets and names the route of each', async (t) => {
  for (const { name, call } of await hostsWith(t, 1)) {
    const { body } = await call('GET', '/api/state?summary=1');
    const lists = { ...body.config, ...body };
    const expected = name === 'standalone' ? ['mappings', 'operations'] : ['mappings', 'operations', 'portalSnippets'];
    assert.deepEqual(Object.keys(body.listed).sort(), expected, name);
    for (const [list, { count, route }] of Object.entries(body.listed)) {
      assert.equal(lists[list], undefined, `${name} ${list}`);
      const answer = await call('GET', route.slice('/_sim'.length));
      assert.equal(answer.status, 200, `${name} ${route}`);
      assert.equal((answer.body.items ?? answer.body).length, count, `${name} ${route}`);
    }
    assert.ok(body.listed.mappings.count > TABLES, name);
  }
});

test('an administration write answers a receipt, and the full or summary state on request', async (t) => {
  const hosts = await hostsWith(t, 1);
  for (const { name, call } of hosts) {
    const body = PATCHES[name];
    const receipt = await call('PATCH', '/api/config', { body });
    assert.equal(receipt.body.ok, true, name);
    assert.deepEqual(receipt.body.applied, Object.keys(body), name);
    assert.ok(receipt.bytes < 2000, `${name}: ${receipt.bytes}`);
    const full = await call('PATCH', '/api/config?full=1', { body });
    assert.ok((full.body.mappings ?? full.body.config.mappings).length > TABLES, name);
    const summary = await call('PATCH', '/api/config?summary=1', { body });
    assert.ok(summary.body.listed.mappings.count > TABLES, name);
  }
  const [{ call }] = hosts;
  for (const route of ['/api/reload', '/api/reset']) {
    const { status, body } = await call('POST', route);
    assert.equal(status, 200, route);
    assert.equal(body.ok, true, route);
    assert.equal(body.mode, 'local', route);
    assert.equal(typeof body.revision, 'number', route);
    assert.equal(body.config, undefined, route);
    assert.ok((await call('POST', `${route}?full=1`)).body.data.x_table0, route);
  }
});

test('a wrong answer flag refuses the write before anything changes', async (t) => {
  const [{ sim, call }] = await startAdminHosts(t);
  const before = sim.state().config.confinePortalPages;
  const { status, body } = await call('PATCH', '/api/config?full=maybe', { body: { confinePortalPages: !before } });
  assert.equal(status, 400);
  assert.deepEqual([body.error.code, body.error.parameter], ['InvalidQueryParameter', 'full']);
  assert.equal(sim.state().config.confinePortalPages, before);
});

test('connecting, signing in and signing out transfers under 100 KB beside 500 table mappings', async (t) => {
  const [{ sim }] = await hostsWith(t, 3000);
  const requests = [];
  const counted = async (url, init) => {
    const response = await fetch(url, init);
    const text = await response.text();
    const route = `${init.method} ${url.slice(`${sim.url}/_sim/api`.length)}`;
    requests.push({ route, bytes: Buffer.byteLength(text) });
    return new Response(text, response);
  };
  const context = {
    request: {
      post: async (url, { headers, data }) => {
        const response = await counted(url, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(data),
        });
        return { ok: () => response.ok, status: () => response.status, json: () => response.json() };
      },
    },
  };
  let runtime;
  const connect = async () => (runtime = await connectRuntime({ origin: sim.url, fetchImpl: counted }));
  const connected = 'GET /status?summary=1',
    signIn = 'POST /session/sign-in',
    signOut = 'POST /session/sign-out';
  for (const [name, action, expected] of [
    [
      'connect and sign in',
      async () => (await connect()).signIn(null, { configuredPersona: true }),
      [connected, 'GET /session', signIn],
    ],
    ['sign out', () => runtime.signOut(), [signOut]],
    ['contact', () => runtime.signIn(null, { contactId: CONTACT }), [signIn]],
    [
      'connect and sign a context in',
      async () => (await connect()).signIn(context, { contactId: CONTACT }),
      [connected, signIn],
    ],
    ['context sign out', () => runtime.signOut(context), [signOut]],
  ]) {
    requests.length = 0;
    await action();
    assert.deepEqual(
      requests.map(({ route }) => route),
      expected,
      name,
    );
    const bytes = requests.reduce((sum, request) => sum + request.bytes, 0);
    assert.ok(bytes < 100_000, `${name}: ${bytes}`);
  }
});

test('the status summary carries what a client needs to connect, and the plain status stays whole', async (t) => {
  for (const { name, sim, call } of await startAdminHosts(t)) {
    const { body: whole } = await call('GET', '/api/status');
    const { body: brief } = await call('GET', '/api/status?summary=1');
    const { csrf, runtime, sourceDir, mode, pageMode } = whole;
    assert.deepEqual(brief, JSON.parse(JSON.stringify({ csrf, runtime, sourceDir, mode, pageMode })), name);
    assert.equal(brief.csrf, sim.csrf, name);
    assert.ok(whole.capabilityReport && whole.recordCapabilities && whole.routes.length, name);
    assert.deepEqual(Object.keys(await (await connectRuntime({ origin: sim.url })).status()), Object.keys(whole), name);
  }
});

test('the testing client connects to a runtime that answers its whole status whatever the query', async (t) => {
  const [{ sim }] = await hostsWith(t, 1);
  const runtime = await connectRuntime({
    origin: sim.url,
    fetchImpl: (url, init) => fetch(url.replace('/status?summary=1', '/status'), init),
  });
  assert.ok((await runtime.signIn(null, { configuredPersona: true })).cookie);
});

test('the testing client reads the token again only when a write is refused and the token changed', async () => {
  let token = 'first';
  const calls = [];
  const answer = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const runtime = await connectRuntime({
    origin: 'http://127.0.0.1:8787',
    fetchImpl: async (url, { method, headers }) => {
      const route = new URL(url).pathname.slice('/_sim/api'.length);
      calls.push(`${method} ${route}`);
      if (route === '/status') return answer(200, { csrf: token });
      if (headers['x-sim-csrf'] !== token || route === '/live/disconnect')
        return answer(403, { error: { code: 'Forbidden', message: 'Refused.' } });
      return answer(200, { ok: true });
    },
  });
  const during = async (action) => {
    calls.length = 0;
    await action();
    return calls;
  };
  const signIn = () => runtime.signIn(null, { contactId: CONTACT });
  assert.deepEqual(await during(signIn), ['POST /session/sign-in'], 'the token of the connection is kept');
  token = 'second';
  assert.deepEqual(await during(signIn), ['POST /session/sign-in', 'GET /status', 'POST /session/sign-in']);
  assert.deepEqual(await during(signIn), ['POST /session/sign-in'], 'the new token is kept');
  assert.deepEqual(
    await during(() => assert.rejects(runtime.liveDisconnect(), { status: 403, code: 'Forbidden' })),
    ['POST /live/disconnect', 'GET /status'],
    'a refusal of the current token is not repeated',
  );
});
