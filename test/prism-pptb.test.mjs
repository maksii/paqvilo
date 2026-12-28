// @test-kind contract: Prism binds PPTB slots to distinct Refract profiles and keeps the open tool on the selected organization.
import assert from 'node:assert/strict';
import test from 'node:test';
import { pptbHost } from '../prism/ui/adapters/pptb-host.mjs';

const first = { id: 'a', name: 'Source', url: 'https://a.example/', environment: 'Dev' };
const second = { id: 'b', name: 'Target', url: 'https://b.example/', environment: 'Production' };
const profiles = [first, second].map(({ id, url }) => ({ id: 'profile-' + id, organizationUrl: url }));

function fixture() {
  const events = new Set();
  const calls = [];
  const files = [];
  let disposed = false;
  const worker = {
    ready: Promise.resolve(),
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'refract/connections/list') return profiles;
      if (method === 'refract/sessions/file') return { name: params.name, data: '/wAR3g==' };
      return {};
    },
    async dispose() {
      disposed = true;
    },
  };
  const toolbox = {
    workers: { connect: async () => worker },
    connections: { getActiveConnection: async () => first, getConnections: async () => [first, null, second] },
    events: { on: (listener) => events.add(listener), off: (listener) => events.delete(listener) },
    fileSystem: { saveFile: (name, data) => files.push({ name, data }) },
    utils: { getCurrentTheme: async () => 'dark' },
  };
  return {
    worker,
    toolbox,
    calls,
    events,
    files,
    disposed: () => disposed,
    update: () => Promise.all([...events].map((listener) => listener(null, { event: 'connection:updated' }))),
  };
}

// @test-kind compatibility: PPTB Desktop v1.2.8 workerProcessManager.ts reserves platform/initialize and platform/shutdown for the broker.
test('PPTB owns the handshake and Prism opens the worker only after ready', async () => {
  const { toolbox, worker, calls, events, disposed } = fixture();
  const ready = Promise.withResolvers();
  worker.ready = ready.promise;
  const pending = pptbHost({ toolbox });
  await Promise.resolve();
  assert.equal(calls.length, 0);
  ready.resolve();
  const host = await pending;
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['refract/connections/list'],
  );
  await host.dispose();
  assert.ok(disposed());
  assert.equal(events.size, 0);
});

test('a failed PPTB startup disposes the worker and any listeners', async () => {
  const { toolbox, events, disposed } = fixture();
  toolbox.utils.getCurrentTheme = async () => {
    throw new Error('theme unavailable');
  };
  await assert.rejects(pptbHost({ toolbox }), /theme unavailable/);
  assert.ok(disposed());
  assert.equal(events.size, 0);
});

test('PPTB binds optional target slots, excludes invalid URLs and refuses ambiguous Refract profiles', async () => {
  const { toolbox, worker } = fixture();
  toolbox.connections.getConnections = async () => [first, null, second, { ...second, url: 'invalid' }];
  const host = await pptbHost({ toolbox });
  assert.equal(host.connections.active().refractConnectionId, 'profile-a');
  assert.deepEqual(
    (await host.connections.list()).map((c) => [c.id, c.environment, c.refractConnectionId]),
    [
      ['a', 'dev', 'profile-a'],
      ['b', 'prod', 'profile-b'],
    ],
  );
  worker.request = async () => [...profiles, { ...profiles[0], id: 'also-a' }];
  assert.equal((await host.connections.list())[0].refractConnectionId, null);
  await host.dispose();
});

test('PPTB follows the latest selection and observes production reclassification on the same connection', async () => {
  const { toolbox, update } = fixture();
  const host = await pptbHost({ toolbox });
  const changes = [];
  host.connections.onChange((next) => changes.push(next));
  const pending = Promise.withResolvers();
  toolbox.connections.getActiveConnection = () => pending.promise;
  const slow = update();
  toolbox.connections.getActiveConnection = async () => ({ ...first, environment: 'Production' });
  await update();
  pending.resolve(second);
  await slow;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].environment, 'prod');
  assert.equal(host.connections.active().id, 'a');
  await host.dispose();
});

// @test-kind compatibility: Refract docs/pptb-integration.md requires the exact name when multiple session exports share a file id.
test('PPTB saves the selected named export without decoding binary data as text', async () => {
  const { toolbox, calls, files } = fixture();
  const host = await pptbHost({ toolbox });
  await host.files.save('s', { id: 'shared', name: 'second.bin' });
  assert.deepEqual(calls.at(-1), {
    method: 'refract/sessions/file',
    params: { sessionId: 's', fileId: 'shared', name: 'second.bin' },
  });
  assert.deepEqual(files, [{ name: 'second.bin', data: Uint8Array.of(255, 0, 17, 222) }]);
  await host.dispose();
});

// @test-kind contract: browser sign-in requires explicit confirmation in this worker, for primary and secondary bindings alike.
test('a PPTB worker authenticates browser profiles only after confirmation and only once per profile', async () => {
  const { toolbox, worker, calls } = fixture();
  const request = worker.request;
  worker.request = async (method, params) =>
    method === 'refract/connections/list'
      ? profiles.map((profile) => ({ ...profile, browserOAuthConfigured: true }))
      : request(method, params);
  const host = await pptbHost({ toolbox });
  const primary = () => host.refract.call('refract/sessions/open', { connectionId: 'profile-a' });
  host.ui.confirm = async () => false;
  await assert.rejects(primary(), { code: 'declined' });
  assert.equal(calls.length, 0);
  host.ui.confirm = async () => true;
  await primary();
  await primary();
  await host.refract.call('refract/sessions/rebind', { connectionId: 'profile-b', additional: true });
  assert.deepEqual(
    calls.map(({ method }) => method),
    [
      'refract/connections/browserSignIn',
      'refract/sessions/open',
      'refract/sessions/open',
      'refract/connections/browserSignIn',
      'refract/sessions/rebind',
    ],
  );
  assert.deepEqual(calls[0].params, { connectionId: 'profile-a', confirmed: true });
  assert.deepEqual(calls[3].params, { connectionId: 'profile-b', confirmed: true });
  await host.dispose();
});

test('if the host changes the organization during sign-in, a stale open cannot run', async () => {
  const { toolbox, worker, calls, update } = fixture();
  const request = worker.request;
  worker.request = async (method, params) => {
    if (method === 'refract/connections/list')
      return profiles.map((profile) => ({ ...profile, browserOAuthConfigured: true }));
    if (method === 'refract/connections/browserSignIn') {
      toolbox.connections.getActiveConnection = async () => second;
      await update();
    }
    return request(method, params);
  };
  const host = await pptbHost({ toolbox });
  host.ui.confirm = async () => true;
  await assert.rejects(host.refract.call('refract/sessions/open', { connectionId: 'profile-a' }), {
    code: 'connection_changed',
  });
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['refract/connections/browserSignIn'],
  );
  await host.dispose();
});

test('PPTB does not continue an open after the selected slot is reclassified during sign-in consent', async () => {
  const { toolbox, worker, calls } = fixture();
  const request = worker.request;
  worker.request = async (method, params) =>
    method === 'refract/connections/list'
      ? profiles.map((profile) => ({ ...profile, browserOAuthConfigured: true }))
      : request(method, params);
  const host = await pptbHost({ toolbox });
  host.ui.confirm = async () => {
    toolbox.connections.getActiveConnection = async () => ({ ...first, environment: 'Production' });
    return true;
  };
  await assert.rejects(host.refract.call('refract/sessions/open', { connectionId: 'profile-a' }), {
    code: 'connection_changed',
  });
  assert.equal(calls.length, 0);
  await host.dispose();
});

test('PPTB rejects a secondary selection reclassified after its tool prompt was rendered', async () => {
  const { toolbox, update, calls } = fixture();
  toolbox.connections.getConnections = async () => [first, { ...second, environment: 'Dev' }];
  const host = await pptbHost({ toolbox });
  const [, picked] = await host.connections.list();
  toolbox.connections.getConnections = async () => [first, second];
  await update();
  await assert.rejects(
    host.refract.call(
      'refract/sessions/rebind',
      { sessionId: 's', connectionId: picked.refractConnectionId, additional: true },
      { connection: picked },
    ),
    { code: 'connection_changed' },
  );
  assert.equal(
    calls.some(({ method }) => method === 'refract/sessions/rebind'),
    false,
  );
  await host.dispose();
});

test('an explicit refusal that kept the previous PPTB connection allows a retry', async () => {
  const { toolbox, worker, update } = fixture();
  const host = await pptbHost({ toolbox });
  toolbox.connections.getActiveConnection = async () => second;
  await update();
  const request = worker.request;
  const change = () =>
    host.refract.call('refract/sessions/rebind', { sessionId: 'running', connectionId: 'profile-b' });
  worker.request = async (method, params) => {
    if (method === 'refract/sessions/rebind')
      throw Object.assign(new Error('Kept the original connection.'), { data: { code: 'plugin_connection_rejected' } });
    return request(method, params);
  };
  await assert.rejects(change(), { code: 'plugin_connection_rejected' });
  worker.request = request;
  await change();
  assert.equal(host.connections.suspended(), '');
  await host.dispose();
});

// @test-kind security: a failed reply cannot prove that the worker stayed on the previously selected organization.
test('PPTB keeps a session paused after an ambiguous switch even if the old slot is selected again', async () => {
  const { toolbox, worker, update, calls } = fixture();
  const request = worker.request;
  const host = await pptbHost({ toolbox });
  const sessionId = 'running';
  await host.refract.call('refract/sessions/open', { sessionId, connectionId: 'profile-a' });
  toolbox.connections.getActiveConnection = async () => second;
  await update();
  let bound = 'profile-a';
  worker.request = async (method, params) => {
    if (method === 'refract/sessions/rebind') {
      bound = params.connectionId;
      throw new Error('Failed to save the selection.');
    }
    return request(method, params);
  };
  await assert.rejects(host.refract.call('refract/sessions/rebind', { sessionId, connectionId: 'profile-b' }), {
    code: 'session_binding_changed',
  });
  assert.equal(bound, 'profile-b');
  toolbox.connections.getActiveConnection = async () => first;
  await update();
  assert.match(host.connections.suspended(), /close and reopen/i);
  await assert.rejects(host.refract.call('refract/sessions/event', { sessionId }), { code: 'connection_changed' });
  assert.ok(!calls.some(({ method }) => method === 'refract/sessions/event'));
  await host.dispose();
});

test('PPTB suspends actions immediately during lookup and while an attached secondary slot is missing', async () => {
  const { toolbox, update, calls } = fixture();
  const host = await pptbHost({ toolbox });
  const [, picked] = await host.connections.list();
  await host.refract.call(
    'refract/sessions/rebind',
    { sessionId: 's', connectionId: picked.refractConnectionId, additional: true },
    { connection: picked },
  );
  const ready = Promise.withResolvers();
  toolbox.connections.getActiveConnection = () => ready.promise;
  toolbox.connections.getConnections = async () => [first, null];
  const pending = update();
  const click = () => host.refract.call('refract/sessions/event', { sessionId: 's', action: { event: 'click' } });
  await assert.rejects(click(), { code: 'connection_changed' });
  ready.resolve(first);
  await pending;
  await assert.rejects(click(), { code: 'connection_changed' });
  assert.equal(
    calls.some(({ method }) => method === 'refract/sessions/event'),
    false,
  );
  toolbox.connections.getConnections = async () => [first, second];
  await update();
  await click();
  assert.equal(calls.at(-1).method, 'refract/sessions/event');
  await host.dispose();
});
