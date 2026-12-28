// @test-kind contract: how Paqvilo's own callback URL and simulator route answer a flow's Response action, on invented flows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createScheduler, fixedClock, storeScheduler } from '../lib/runtime-clock.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createHostFlowRuns } from '../lib/flow-runs.mjs';
import { createFlowRoutes } from '../lib/sim-flow-routes.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { serveFlowRoutes } from './support/flow-fixtures.mjs';

const FLOW = '77777777-7777-4777-8777-0000000000b4',
  CSRF = 'invented-csrf';
const FILE = Buffer.from(Array.from({ length: 256 }, (_, index) => index));

// answer(inputs, signed) starts the flow whose Response has these inputs and gives the raw HTTP answer.
async function host(t) {
  const clock = fixedClock(),
    store = await new DataStore({ state: emptyState(), clock }).init(),
    scheduler = createScheduler({ clock, manual: true });
  storeScheduler(store, scheduler);
  ownedFixture(t).add(() => scheduler.close());
  const connectors = createConnectorRuntime({ store, scheduler, clock });
  let definition = null;
  const flowOf = (id) => (id === FLOW ? { definition, mode: 'exported', connectors } : null);
  const runs = createHostFlowRuns({ store, clock, scheduler, flowOf });
  const api = { store, providers: { connectors } };
  runs.attach(api);
  ownedFixture(t).add(() => runs.close());
  const origin = await serveFlowRoutes(t, createFlowRoutes({ api, csrf: () => CSRF }));
  const post = (url) => fetch(new URL(url, origin), { method: 'POST', headers: { 'x-sim-csrf': CSRF } });
  return async (inputs, signed = true) => {
    definition = {
      triggers: { request: { type: 'Request', kind: 'Http', inputs: {} } },
      actions: { Reply: { type: 'Response', runAfter: {}, inputs } },
    };
    const route = `/_sim/api/flow-triggers/${FLOW}`;
    const url = signed ? (await (await post(route + '/callback-url')).json()).url : route;
    const response = signed ? await fetch(url, { method: 'POST' }) : await post(url);
    return {
      status: response.status,
      type: response.headers.get('content-type'),
      headers: response.headers,
      bytes: Buffer.from(await response.arrayBuffer()),
    };
  };
}

for (const signed of [true, false])
  test(`${signed ? 'the callback URL' : 'the trigger route'} answers the body and content type of the Response action`, async (t) => {
    const answer = await host(t);
    for (const [name, inputs, type, bytes] of [
      ['text', { headers: { 'Content-Type': 'text/csv' }, body: 'a,b\n"1",2' }, 'text/csv', 'a,b\n"1",2'],
      ['html', { headers: { 'content-type': 'text/html' }, body: '<p>x</p>' }, 'text/html', '<p>x</p>'],
      ['json', { body: { a: [1, null] } }, 'application/json; charset=utf-8', '{"a":[1,null]}'],
      [
        'typed json',
        { headers: { 'CONTENT-TYPE': 'application/problem+json' }, body: { a: 1 } },
        'application/problem+json',
        '{"a":1}',
      ],
      [
        'json text',
        { headers: { 'Content-Type': 'application/json' }, body: '{"a": 1}' },
        'application/json',
        '{"a": 1}',
      ],
      ['file', { body: { '$content-type': 'image/png', $content: FILE.toString('base64') } }, 'image/png', FILE],
      [
        'file with its own header',
        { headers: { 'Content-Type': 'application/pdf' }, body: { $content: FILE.toString('base64') } },
        'application/pdf',
        FILE,
      ],
    ]) {
      const got = await answer({ statusCode: 201, ...inputs }, signed);
      assert.deepEqual([got.status, got.type], [201, type], name);
      assert.deepEqual(got.bytes, Buffer.from(bytes), name);
    }
  });

// @test-kind observation: recorded 2026-12-22, two runs of a cloud flow whose Response sets no Content-Type.
test('the content type of a Response without one follows the kind of its body', async (t) => {
  const answer = await host(t),
    text = 'text/plain; charset=utf-8',
    json = 'application/json; charset=utf-8';
  for (const [inputs, type, bytes] of [
    [{ body: 'invented' }, text, 'invented'],
    [{ body: '<a>1</a>' }, text, '<a>1</a>'],
    [{ body: '{"a": 1}' }, text, '{"a": 1}'],
    [{ body: { a: 1 } }, json, '{"a":1}'],
    [{ body: [1, 2] }, json, '[1,2]'],
    [{ body: 5 }, json, '5'],
    [{ body: false }, json, 'false'],
    [{ body: null }, null, ''],
    [{}, null, ''],
    [{ headers: { 'Content-Type': 'text/plain' }, body: '{"a": 1}' }, 'text/plain', '{"a": 1}'],
  ]) {
    const got = await answer({ statusCode: 200, ...inputs });
    assert.deepEqual([got.type, got.bytes.toString()], [type, bytes], JSON.stringify(inputs));
  }
});

test('a Response with status 204 has no body', async (t) => {
  const got = await (await host(t))({ statusCode: 204, body: { ignored: true } });
  assert.deepEqual([got.status, got.type, got.bytes.length], [204, null, 0]);
});

// @test-kind contract+security: a page a flow answers cannot run script on the simulator origin, whatever headers it sets.
test('the headers of a Response cannot loosen the policy of the simulator origin', async (t) => {
  const answer = await host(t);
  for (const signed of [true, false]) {
    const { headers } = await answer(
      {
        statusCode: 200,
        headers: {
          'Content-Type': 'text/html',
          'X-Content-Type-Options': 'none',
          'Content-Security-Policy': "script-src 'unsafe-inline'",
          'X-Invented': 'kept',
          'X-Sim-CSRF': 'forged',
          'X-Trace-Id': 'forged',
          'Set-Cookie': 'x=1',
          Location: 'https://example.test/',
        },
        body: '<script>1</script>',
      },
      signed,
    );
    assert.equal(headers.get('content-security-policy'), 'sandbox');
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headers.get('cache-control'), 'no-store');
    assert.equal(headers.get('x-invented'), 'kept');
    for (const name of ['x-sim-csrf', 'set-cookie', 'location']) assert.equal(headers.get(name), null, name);
    assert.notEqual(headers.get('x-trace-id'), 'forged');
    const listed = await answer(
      { statusCode: 200, headers: { 'Content-Type': 'application/json;,text/html' }, body: '<script>1</script>' },
      signed,
    );
    assert.equal(listed.headers.get('content-security-policy'), 'sandbox');
  }
});

// @test-kind contract+security: administration bodies mask credentials; the caller of the signed URL gets the flow's own answer.
test('the callback URL answers a field named like a credential unchanged, the administration route masks it', async (t) => {
  const answer = await host(t),
    inputs = { statusCode: 200, body: { token: 'invented-token', name: 'x' } };
  assert.deepEqual(JSON.parse((await answer(inputs)).bytes), inputs.body);
  assert.deepEqual(JSON.parse((await answer(inputs, false)).bytes), { token: '[redacted]', name: 'x' });
});
