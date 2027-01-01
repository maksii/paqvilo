// @test-kind contract: docs/cli.md lists Scene commands and the JSON shape for one scene or all scenes.
import assert from 'node:assert/strict';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import { runSceneCommand } from '../scene-command.mjs';
import { connectRuntime } from '../testing/runtime.mjs';
import { serveHandler } from './support/route-server.mjs';

const order = { id: 'order', name: 'Order', description: 'Place an order', packId: 'sample', run: null };
const running = {
  ...order,
  run: {
    runId: 'first',
    status: 'running',
    startedAt: '2026-01-01T00:00:00Z',
    finishedAt: null,
    completed: 2,
    total: 3,
    message: 'Items\nadded',
  },
};

async function command(...args) {
  const text = { stdout: '', stderr: '' };
  const stream = (name) => ({ write: (chunk) => (text[name] += chunk) });
  const status = await runSceneCommand(args, { stdout: stream('stdout'), stderr: stream('stderr') });
  return { status, ...text };
}

async function report(...args) {
  const result = await command(...args, '--json');
  assert.equal(result.stderr, '');
  return { status: result.status, ...JSON.parse(result.stdout) };
}

// Control the reply to each write so a replacement run between list and stop is deterministic.
async function runtime(t, scenes, change) {
  const calls = [];
  const origin = await serveHandler(t, async (request, response) => {
    const send = (result) => response.end(JSON.stringify(result));
    if (request.url === '/_sim/api/status?summary=1') return send({ csrf: 'test-only' });
    const { method, url } = request;
    if (method === 'GET' && url === '/_sim/api/scenes') {
      calls.push('list');
      return send({ scenes });
    }
    if (method !== 'POST' || request.headers['x-sim-csrf'] !== 'test-only') return response.writeHead(403).end();
    const body = await json(request);
    calls.push([url, body]);
    return send(change(response));
  });
  return { origin, at: ['--origin', origin], calls };
}

test('list and status show all scenes or one exact ID, with safe terminal output and JSON progress', async (t) => {
  const scenes = [running, { ...order, id: 'other' }];
  const { origin, at } = await runtime(t, scenes);
  for (const action of ['list', 'status'])
    assert.deepEqual(await report(action, ...at), {
      status: 0,
      schemaVersion: 1,
      ok: true,
      command: action,
      origin,
      scenes,
    });
  assert.deepEqual((await report('status', 'order', ...at)).scene, running);
  assert.equal((await report('status', 'ordr', ...at)).error.suggestion, 'order');
  const text = await command('status', ...at);
  assert.equal(text.stdout, 'order  Order  running 2/3  first  Items?added\nother  Order  idle\n');
});

test('start and an explicitly targeted stop use authenticated writes without a lookup', async (t) => {
  const stopping = { ...order, run: { ...running.run, status: 'stopping' } };
  const replies = [{ scene: running }, { scene: stopping }];
  const { at, calls } = await runtime(t, [], () => replies.shift());
  assert.deepEqual((await report('start', 'order', ...at)).scene, running);
  assert.deepEqual((await report('stop', 'order', '--run-id', 'first', ...at)).scene, stopping);
  assert.deepEqual(calls, [
    ['/_sim/api/scenes/order/start', {}],
    ['/_sim/api/scenes/order/stop', { runId: 'first' }],
  ]);
});

test('asking the command for help never starts or stops a scene', async (t) => {
  const { at, calls } = await runtime(t, [running], () => ({ scene: running }));
  const help = await command('start', 'order', ...at, '-h');
  const json = await report('stop', 'order', ...at, '--help');
  assert.deepEqual(calls, []);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: paqvilo mirage scene /);
  assert.equal(json.command, 'help');
  assert.equal(json.usage, help.stdout);
});

test('a malformed conditional start cannot become an unconditional write during JSON serialization', async (t) => {
  const { origin, calls } = await runtime(t, [running], () => ({ scene: running }));
  const client = await connectRuntime({ origin });
  for (const invalid of [Number.NaN, () => 'first', Symbol('first'), { toJSON: () => undefined }, '  '])
    await assert.rejects(async () => client.scenes.start('order', invalid), /expectedRunId/);
  assert.deepEqual(calls, []);
  for (const expectedRunId of [undefined, null, 'first']) await client.scenes.start('order', expectedRunId);
  const route = '/_sim/api/scenes/order/start';
  assert.deepEqual(calls, [
    [route, {}],
    [route, { expectedRunId: null }],
    [route, { expectedRunId: 'first' }],
  ]);
});

test('the testing client never replays a scene start after a lost response', async () => {
  let starts = 0;
  const client = await connectRuntime({
    origin: 'http://127.0.0.1:4100',
    fetchImpl: async (url, { method }) => {
      if (method === 'GET') return Response.json({ csrf: 'test-only' });
      assert.equal(new URL(url).pathname, '/_sim/api/scenes/order/start');
      starts++;
      throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    },
  });
  await assert.rejects(client.scenes.start('order'), { code: 'RuntimeConnectionLost' });
  assert.equal(starts, 1);
});

test('stop sends only the run it observed, even when the runtime reports that the run has ended', async (t) => {
  const { at, calls } = await runtime(t, [running], (response) => {
    response.statusCode = 409;
    return { error: { code: 'SceneRunNotActive', message: 'This scene run is no longer active.' } };
  });
  const stopped = await report('stop', 'order', ...at);
  assert.equal(stopped.status, 1);
  assert.equal(stopped.error.message, 'This scene run is no longer active.');
  assert.deepEqual(calls, ['list', ['/_sim/api/scenes/order/stop', { runId: 'first' }]]);
});

test('an idle scene, bad IDs and a missing run ID cannot issue a write', async (t) => {
  const { origin, at, calls } = await runtime(t, [order]);
  assert.match((await report('stop', 'order', ...at)).error.message, /no active run/);
  const client = await connectRuntime({ origin });
  for (const id of ['.', '..', 'a/b', '../start', 'https://example.test', undefined])
    assert.throws(() => client.scenes.start(id), /scene ID/);
  assert.throws(() => client.scenes.stop('order'), /run ID/);
  assert.deepEqual(calls, ['list']);
});

test('stop without a run ID skips a write when the listed run has already finished', async (t) => {
  const finished = { ...order, run: { ...running.run, status: 'completed', finishedAt: '2026-01-01T00:01:00Z' } };
  const { at, calls } = await runtime(t, [finished], () => ({ scene: finished }));
  const result = await report('stop', 'order', ...at);
  assert.deepEqual(calls, ['list']);
  assert.equal(result.status, 1);
  assert.equal(result.error.code, 'MIRAGE_FAILED');
  assert.equal(result.error.message, 'This scene run is no longer active.');
});

test('invalid syntax and non-loopback origins fail before runtime selection or network access', async () => {
  for (const [args, expected] of [
    [['star'], /Closest action: start/],
    [['list', 'extra'], /takes options only/],
    [['start'], /requires a scene ID/],
    [['stop'], /requires a scene ID/],
    [['status', 'one', 'two'], /only one scene ID/],
    [['start', 'one', '--run-id', 'first'], /only supported by scene stop/],
    [['start', '../file'], /scene ID/],
    [['list', '--pack-module', 'module'], /--pack-module/],
    [['list', '--origin', 'http://localhost', '--project', 'sample.yml'], /either --origin or --project/],
    [['list', '--site', 'sample', '--origin', 'http://localhost'], /--site selects a catalogue site/],
    [['list', '--origin', 'https://example.test'], /HTTP loopback origin/],
  ]) {
    const result = await report(...args);
    assert.equal(result.status, 1);
    assert.match(result.error.message, expected);
  }
});
