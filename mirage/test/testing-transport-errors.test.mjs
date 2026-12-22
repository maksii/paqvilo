// @test-kind contract: connectRuntime and the session helpers name a runtime that is down, silent or goes away with the same codes and the origin, later requests of an open session included; loopback servers of this test
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { request as playwrightRequest } from 'playwright-core';
import {
  connectRuntime,
  createPersonaBrowserContext,
  createPersonaSession,
  createPortalSession,
  signInContext,
} from '../testing.mjs';

const DOWN = 'http://127.0.0.1:1';
const unreachable = (origin) => ({
  code: 'RuntimeUnreachable',
  message: `No Mirage runtime answers at ${origin}, the given origin; start the runtime there or give the origin of a running one.`,
});
const lost = (origin) => ({
  code: 'RuntimeConnectionLost',
  message: `The Mirage runtime at ${origin} closed the connection before the response completed.`,
});

// A runtime whose behaviour the test switches: it answers, resets, stops half way through a body, or stays silent.
async function switchableRuntime(t) {
  const runtime = { mode: 'ok', received: () => {} };
  const server = http.createServer((request, response) => {
    if (runtime.mode === 'reset') return request.socket.destroy();
    response.setHeader('content-type', 'application/json');
    if (runtime.mode === 'silent') return runtime.received();
    if (runtime.mode === 'half') {
      response.writeHead(200, { 'content-length': '100' });
      return response.write('{"a":', () => request.socket.destroy());
    }
    response.end(JSON.stringify({ sourceDir: null, csrf: 'invented', mode: 'local', pageMode: 'local' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  runtime.origin = `http://127.0.0.1:${server.address().port}`;
  runtime.stop = async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  runtime.arrival = () => new Promise((resolve) => (runtime.received = resolve));
  t.after(() => runtime.stop());
  return runtime;
}

test('every helper that connects to a stopped runtime answers RuntimeUnreachable with the origin', async () => {
  const persona = { origin: DOWN, personaKey: 'reader' };
  for (const open of [
    () => connectRuntime({ origin: DOWN }),
    () => createPortalSession({ origin: DOWN }),
    () => createPersonaSession(persona),
    () => createPersonaBrowserContext({ newContext: assert.fail }, persona),
  ])
    await assert.rejects(open(), (error) => {
      assert.deepEqual([error.code, error.message], Object.values(unreachable(DOWN)));
      assert.ok(error.cause instanceof TypeError);
      return true;
    });
});

test('later requests of an open session name a lost connection and a stopped runtime', async (t) => {
  const runtime = await switchableRuntime(t);
  const session = await createPortalSession({ origin: runtime.origin });
  const calls = [
    () => session.request('/page'),
    () => session.json('/page'),
    () => session.session(),
    () => session.witness(),
    () => session.signIn('invented-contact'),
    () => session.signOut(),
    () => session.setRoles([]),
  ];
  runtime.mode = 'reset';
  for (const call of calls) await assert.rejects(call(), lost(runtime.origin));
  runtime.mode = 'half';
  for (const call of calls.slice(1)) await assert.rejects(call(), lost(runtime.origin));
  // The body of the raw response of request() is read by the caller and named the same way.
  const response = await session.request('/page');
  await assert.rejects(response.text(), lost(runtime.origin));
  await runtime.stop();
  for (const call of calls) await assert.rejects(call(), unreachable(runtime.origin));
});

test('the client deadline answers RuntimeTimeout for both clients and for an open session', async (t) => {
  const runtime = await switchableRuntime(t);
  const session = await createPortalSession({ origin: runtime.origin, timeoutMs: 5000 });
  const client = await connectRuntime({ origin: runtime.origin, timeoutMs: 5000 });
  t.mock.timers.enable({ apis: ['AbortSignal.timeout'] });
  runtime.mode = 'silent';
  for (const call of [
    () => createPortalSession({ origin: runtime.origin, timeoutMs: 5000 }),
    () => connectRuntime({ origin: runtime.origin, timeoutMs: 5000 }),
    () => session.request('/page'),
    () => session.json('/page'),
    () => session.session(),
    () => client.personas(),
  ]) {
    const arrived = runtime.arrival();
    const pending = call();
    await arrived;
    t.mock.timers.tick(5000);
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'RuntimeTimeout');
      assert.equal(
        error.message,
        `The Mirage runtime at ${runtime.origin} did not answer within 5000 ms. Increase timeoutMs (0 sets no client deadline).`,
      );
      return true;
    });
  }
});

test("identity() and the browser-context sign-ins use the same codes; a caller's abort and a malformed request keep their own error", async (t) => {
  const runtime = await switchableRuntime(t);
  const client = await connectRuntime({ origin: runtime.origin });
  const stop = new AbortController();
  const session = await createPortalSession({ origin: runtime.origin, signal: stop.signal });
  await assert.rejects(session.request('/page', { body: 'not allowed on GET' }), (error) => {
    assert.ok(error instanceof TypeError);
    assert.equal(error.code, undefined);
    return true;
  });
  runtime.mode = 'silent';
  const arrived = runtime.arrival();
  const pending = session.request('/page');
  await arrived;
  stop.abort(new Error('the caller stopped'));
  await assert.rejects(pending, { message: 'the caller stopped' });
  runtime.mode = 'reset';
  await assert.rejects(client.identity(), { code: 'RuntimeConnectionLost' });
  const request = await playwrightRequest.newContext();
  t.after(() => request.dispose());
  // runtime.signIn(context) posts through the browser context's own request client.
  const through = (url, extra) => ({ request: { post: (_, options) => request.post(url, { ...options, ...extra }) } });
  const contact = { contactId: 'invented-contact' };
  runtime.mode = 'ok';
  await assert.rejects(client.signIn(through(DOWN), contact), unreachable(runtime.origin));
  const silent = await switchableRuntime(t);
  silent.mode = 'silent';
  await assert.rejects(client.signIn(through(silent.origin, { timeout: 200 }), contact), {
    code: 'RuntimeTimeout',
    message: `The Mirage runtime at ${runtime.origin} did not answer in time.`,
  });
  await runtime.stop();
  await assert.rejects(client.identity(), { code: 'RuntimeUnreachable' });
  const simulator = { url: runtime.origin, state: () => ({ csrf: 'invented' }) };
  await assert.rejects(signInContext({ request }, simulator, 'invented-contact'), unreachable(runtime.origin));
});
