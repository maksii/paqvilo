// @test-kind contract: the local Functions host runs a worker over the Functions worker protocol; a Node worker stands in for .NET here, and mirage/test-sdk/functions-worker runs the real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { startFunctionsHost } from '../lib/functions-host.mjs';
import { startFunctionsWorker } from '../lib/functions-worker.mjs';
import { functionsApp, parseSettingsJson } from '../lib/functions-app.mjs';
import { functionsHostOptions } from '../functions-host.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const fake = fileURLToPath(new URL('./support/functions-fake-worker.mjs', import.meta.url));

const running = new Map();

async function project(t, files = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-functions-test-'));
  // Hooks run in the order they are added: the host, whose worker runs in the folder, closes first.
  t.after(async () => {
    await running.get(directory)?.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const all = {
    'worker.config.json': JSON.stringify({
      description: { language: 'dotnet-isolated', defaultExecutablePath: 'dotnet', defaultWorkerPath: 'Contoso.dll' },
    }),
    'host.json': '{ "version": "2.0" }',
    'local.settings.json': `{
      // Core Tools accepts comments and trailing commas.
      "Values": { "Topic": "topic", "Schedule": "0 0 * * * *", "Bus": "https://not-a-comment.example.test", },
      "Host": { "CORS": "https://contoso.example.test" }
    }`,
    ...files,
  };
  for (const [name, text] of Object.entries(all)) await fs.writeFile(path.join(directory, name), text);
  return directory;
}

async function start(t, { files, env, ...options } = {}) {
  const lines = [];
  const app = await project(t, files);
  let launched;
  const host = await startFunctionsHost({
    app,
    env: { ...process.env, PORT: '1', MIRAGE_CSRF: 'invented', DOTNET_STARTUP_HOOKS: 'first', ...env },
    prepareHook: () => ({ file: 'second', dotnet: 'dotnet' }),
    startWorker(worker) {
      launched = worker.launch;
      return startFunctionsWorker({ ...worker, launch: { ...worker.launch, command: process.execPath, args: [fake] } });
    },
    log: (level, text) => lines.push(`${level} ${text}`),
    ...options,
  });
  running.set(app, host);
  const call = async (method, at, body, headers) => {
    const response = await fetch(host.origin + at, { method, body, headers });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: () => JSON.parse(text) };
  };
  return {
    host,
    lines,
    launched,
    call,
    log: async () => (await call('GET', '/api/log')).json(),
    drain: async () => (await call('POST', '/admin/drain')).json(),
  };
}

test('an HTTP function gets the request and its output binding runs the subscribed functions', async (t) => {
  const { call, log, drain } = await start(t, { filters: { 'topic/filtered': 'nobody' } });
  const answer = await call('POST', '/api/orders/7?a=1&a=2', 'payload', { 'x-from': 'test' });
  assert.equal(answer.status, 202);
  assert.equal(answer.headers.get('x-invented'), 'yes');
  assert.equal(answer.headers.get('set-cookie'), 'order=a%20b; path=/api; samesite=lax; httponly');
  const { method, url, headers, query, params, body, id } = answer.json();
  assert.deepEqual([method, body, id], ['POST', 'payload', '7']);
  assert.match(url, /\/api\/orders\/7\?a=1&a=2$/);
  assert.equal(headers['x-from'], 'test');
  assert.deepEqual([query, params], [{ a: '1,2' }, { id: '7' }]);
  assert.equal((await drain()).idle, true);
  assert.deepEqual(await log(), ['all:first:1', 'all:second:1']);
});

test('routes, missing results and failures answer as the Functions host does', async (t) => {
  const { call, lines } = await start(t);
  assert.equal((await call('GET', '/')).status, 200);
  for (const at of ['/api/orders/x', '/orders/7', '/api/nothing', '/api/orders/%zz'])
    assert.ok([400, 404].includes((await call('GET', at)).status), at);
  assert.equal((await call('DELETE', '/api/orders/7')).status, 404);
  assert.equal((await call('GET', '/api/silent')).status, 204);
  const failed = await call('GET', '/api/fail');
  assert.deepEqual([failed.status, failed.text], [500, '']);
  assert.ok(lines.includes('error Failed Fail: invented failure'));
});

test('a timer runs on request and its array result becomes one message per element', async (t) => {
  const { call, log, drain } = await start(t);
  assert.equal((await call('POST', '/admin/functions/timer')).status, 202);
  await drain();
  const [timer, ...batches] = await log();
  assert.equal(timer, 'timer:false');
  assert.equal(batches.join('+').replaceAll('batch:', ''), 'a+{"b":1}');
  assert.equal((await call('POST', '/admin/functions/Orders')).status, 400);
  assert.equal((await call('POST', '/admin/functions/Unknown')).status, 404);
  assert.equal((await call('POST', '/admin/functions/Batch', '{')).status, 400);
});

test('an interval runs a timer repeatedly and an unknown timer is refused', async (t) => {
  const { log } = await start(t, { timers: { Timer: 20 } });
  while ((await log()).filter((entry) => entry.startsWith('timer')).length < 2);
  await assert.rejects(start(t, { timers: { Orders: 20 } }), /no timer function named Orders/);
});

test('a drain waits for running functions and reports what it stopped waiting for', async (t) => {
  const { call, log, drain } = await start(t);
  await call('POST', '/admin/functions/Held', '{"input":"x"}');
  assert.equal((await call('GET', '/admin/drain')).json().functions.Held, 1);
  const waited = await call('POST', '/admin/drain?timeoutSeconds=0');
  assert.deepEqual([waited.status, waited.json().idle], [504, false]);
  await call('POST', '/api/release');
  await drain();
  assert.deepEqual(await log(), ['held']);
});

test('messages reach manual settlement and the dead-letter queue through a supplied dispatcher too', async (t) => {
  const { createLocalDispatcher } = await import('../lib/functions-dispatcher.mjs');
  const { amqp, dataBody } = await import('../lib/functions-amqp.mjs');
  let dispatcher, context;
  const { log, drain, launched } = await start(t, {
    maxDeliveryCount: 3,
    createDispatcher(given) {
      context = given;
      return (dispatcher = createLocalDispatcher(given));
    },
  });
  assert.equal(context.setting('BUS'), 'https://not-a-comment.example.test', 'settings ignore case');
  assert.equal(launched.env.PAQVILO_FUNCTIONS_SERVICE_BUS, undefined);
  const message = {
    properties: { to: amqp('string', 'x') },
    applicationProperties: {},
    body: dataBody(Buffer.from('m')),
  };
  await dispatcher.send('manual', [message]);
  await dispatcher.send('poison', [message]);
  const state = await drain();
  assert.deepEqual((await log()).sort(), ['manual:1:0:9', 'manual:2:0:9', 'poison', 'poison', 'poison']);
  assert.equal(state.entities.find(({ name }) => name === 'poison/$deadletterqueue').waiting, 1);
});

test('unsupported and disabled functions are listed with the reason and the others run', async (t) => {
  const { call, host, lines, drain } = await start(t, { env: { 'AzureWebJobs.Off.Disabled': 'true' } });
  const listed = Object.fromEntries((await call('GET', '/admin/functions')).json().map((fn) => [fn.name, fn]));
  assert.deepEqual(Object.values(listed), JSON.parse(JSON.stringify(host.functions)));
  assert.match(listed.Blob.error, /does not run blobTrigger bindings/);
  assert.deepEqual([listed.Off.disabled, listed.Off.error], [true, undefined]);
  assert.equal(
    (await drain()).entities.some(({ name }) => name === 'off'),
    false,
  );
  assert.equal((await call('POST', '/admin/functions/Off')).status, 202, 'a disabled function still runs on request');
  assert.equal(listed.Orders.route, '/api/orders/{id:int}');
  assert.equal((await call('POST', '/admin/functions/Blob')).status, 409);
  assert.ok(lines.some((line) => line.startsWith('warn Blob is not started')));
  const missing = await start(t, { env: { Topic: '' } });
  assert.match(missing.host.functions.find(({ name }) => name === 'Subscriber').error, /setting Topic is not defined/);
});

test('the worker gets local settings below the environment, and only its own variables', async (t) => {
  const { launched } = await start(t, {
    env: { Schedule: 'from environment', NODE_OPTIONS: process.env.NODE_OPTIONS ?? '' },
  });
  const { env } = launched;
  assert.deepEqual([env.Topic, env.Schedule], ['topic', 'from environment']);
  assert.deepEqual([env.PORT, env.MIRAGE_CSRF], [undefined, undefined]);
  assert.equal(env.DOTNET_STARTUP_HOOKS, 'first' + path.delimiter + 'second');
  assert.equal(env.NODE_OPTIONS, process.env.NODE_OPTIONS ?? '');
  assert.equal(env.AZURE_FUNCTIONS_ENVIRONMENT, 'Development');
});

// @test-kind security: administration answers local tools only, not pages of another origin or a rebound host name.
test('administration refuses other origins and host names', async (t) => {
  const { call, host } = await start(t);
  assert.equal((await call('GET', '/admin/drain', undefined, { origin: host.origin })).status, 200);
  assert.equal(
    (await call('POST', '/admin/functions/Timer', undefined, { origin: 'https://other.example.test' })).status,
    403,
  );
  assert.equal((await call('GET', '/admin/drain', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const request = http.get(host.origin + '/admin/functions', { headers: { host: 'other.example.test' } });
  const [response] = await once(request, 'response');
  response.resume();
  assert.equal(response.statusCode, 403);
});

test('CORS follows local.settings.json', async (t) => {
  const { call } = await start(t);
  const preflight = { origin: 'https://contoso.example.test', 'access-control-request-method': 'POST' };
  const allowed = await call('OPTIONS', '/api/orders/7', undefined, preflight);
  assert.deepEqual([allowed.status, allowed.headers.get('access-control-allow-origin')], [204, preflight.origin]);
  const other = await call('GET', '/api/silent', undefined, { origin: 'https://other.example.test' });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});

test('a worker that fails to start or ends by itself is reported with its own error', async (t) => {
  await assert.rejects(
    start(t, { env: { FAKE_CRASH: '1' } }),
    /exited \(7\)\.\nUnhandled exception\. Contoso\.ConfigurationException: invented configuration error$/,
  );
  const ended = Promise.withResolvers();
  const { call } = await start(t, { onExit: ended.resolve });
  await call('GET', '/api/exit').catch(() => {});
  assert.match((await ended.promise).message, /exited \(9\)/);
});

test('an app folder must hold a built .NET isolated worker', async (t) => {
  const directory = await project(t, { 'worker.config.json': '{"description":{"language":"node"}}' });
  assert.throws(() => functionsApp(directory), /runs \.NET isolated-worker projects, not node/);
  await fs.rm(path.join(directory, 'worker.config.json'));
  assert.throws(() => functionsApp(directory), /worker\.config\.json is missing\. Build the project/);
  assert.deepEqual(parseSettingsJson('{"a":"//x,}", /* , */ "b":[1,],}'), { a: '//x,}', b: [1] });
});

test('command options are checked before anything starts', () => {
  const parse = (...args) => functionsHostOptions(['--app', path.dirname(fake), ...args], { PORT: '4321' });
  assert.equal(parse().port, 4321);
  assert.deepEqual(parse('--timer', 'A=30s', '--timer', 'B=100ms').timers, { A: 30_000, B: 100 });
  assert.deepEqual(parse('--to', 'orders/billing=a=b').filters, { 'orders/billing': 'a=b' });
  for (const [args, message] of [
    [['--timer', 'A'], /--timer needs NAME=VALUE/],
    [['--timer', 'A=1ms'], /interval from 100ms to 24h/],
    [['--timer', 'A=1s', '--timer', 'A=2s'], /names A more than once/],
    [['--to', 'orders=billing'], /TOPIC\/SUBSCRIPTION/],
    [['--port', '70000'], /--port must be an integer from 0 to 65535/],
    [['--max-delivery-count', '0'], /--max-delivery-count must be an integer from 1/],
  ])
    assert.throws(() => parse(...args), message);
});
