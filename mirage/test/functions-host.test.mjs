// @test-kind contract: the local Functions host runs a worker over the Functions worker protocol; a Node worker stands in for .NET here, and mirage/test-sdk/functions-worker runs the real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs, { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, getEventListeners, once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { dotnetToolchain } from '../lib/clr-toolchain.mjs';
import { buildStartupHook, functionsApp, parseSettingsJson } from '../lib/functions-app.mjs';
import { createLocalDispatcher } from '../lib/functions-dispatcher.mjs';
import { startFunctionsHost } from '../lib/functions-host.mjs';
import { startFunctionsWorker } from '../lib/functions-worker.mjs';
import { exitOnUnhandledTermination } from '../../lense/signal-forwarding.mjs';
import { functionsHostOptions } from '../functions-host.mjs';
import { stopOnSignals } from '../lib/functions-shutdown.mjs';
import { fake, project, runsIn, start } from './support/functions-host-fixture.mjs';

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

test('a worker message without a category or text is logged without the missing part', async (t) => {
  let report;
  const { lines } = await start(t, {
    async startWorker(options) {
      report = options.onLog;
      const launch = { ...options.launch, command: process.execPath, args: [fake] };
      return startFunctionsWorker({ ...options, launch });
    },
  });
  const logged = lines.length;
  report({ category: 'Contoso', level: 2, message: 'started' });
  report({ level: 1, message: '{"invented":true}' });
  report({ category: '', level: 2, message: 'no category' });
  report({ category: 'Contoso', level: 4, exception: { message: 'invented failure' } });
  report({ level: 4, exception: { message: 'only the exception' } });
  report({ level: 2 });
  assert.deepEqual(
    lines.slice(logged).map((line) => line.replace(/^\w+ /, '')),
    ['Contoso: started', '{"invented":true}', 'no category', 'Contoso\ninvented failure', 'only the exception'],
  );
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

/** The start options that replace the invocations of the worker: `invoke(run, id, payload)`. */
const invoking = (invoke) => ({
  async startWorker(options) {
    const launch = { ...options.launch, command: process.execPath, args: [fake] };
    const worker = await startFunctionsWorker({ ...options, launch });
    return { ...worker, invoke: (id, payload) => invoke(() => worker.invoke(id, payload), id, payload) };
  },
});

// @test-kind compatibility: https://learn.microsoft.com/azure/azure-functions/functions-bindings-timer: a function that ran longer than its interval is invoked again immediately after it completes.
test('an interval never runs its timer twice at once', async (t) => {
  const every = 54_321;
  let tick = null;
  const { setInterval: original } = globalThis;
  t.mock.method(globalThis, 'setInterval', (listener, ms, ...rest) => {
    if (ms !== every) return original(listener, ms, ...rest);
    tick = listener;
    return undefined;
  });
  const runs = [];
  const begun = new EventEmitter();
  const { drain, log } = await start(t, {
    timers: { Timer: every },
    ...invoking(async (run, id) => {
      if (id !== 'Timer') return run();
      const release = Promise.withResolvers();
      runs.push(release.resolve);
      begun.emit('run');
      await release.promise;
      return run();
    }),
  });
  tick();
  tick();
  tick();
  assert.equal(runs.length, 1, 'the later intervals wait for the open run');
  const second = once(begun, 'run');
  runs[0]();
  await second;
  assert.equal(runs.length, 2);
  runs[1]();
  assert.equal((await drain()).idle, true);
  assert.equal(runs.length, 2, 'missed intervals are one run, not several');
  assert.equal((await log()).filter((entry) => entry.startsWith('timer:')).length, 2);
  tick();
  assert.equal(runs.length, 3);
  runs[2]();
  await drain();
});

test('a To filter for a subscription without a trigger is refused', async (t) => {
  await assert.rejects(
    start(t, { filters: { 'topic/fitlered': 'x' } }),
    /no Service Bus trigger on the subscription topic\/fitlered\./,
  );
  await start(t, { filters: { 'TOPIC/Filtered': 'x' } });
});

test('an answer that cannot be sent is a 500 whose reason is logged', async (t) => {
  const { call, lines } = await start(t);
  assert.equal((await call('GET', '/api/headers?status=99999')).status, 500);
  assert.equal(lines.filter((line) => /^error The request to Headers failed: .*99999/.test(line)).length, 1);
  assert.equal((await call('GET', '/api/fail')).status, 500);
  assert.equal(lines.filter((line) => line.startsWith('error') && line.includes('Fail')).length, 1, 'reported once');
});

/** A start whose worker runs but never connects. → { starting, worker (its process ID), lines, ... } */
async function stuck(t, options) {
  const file = path.join(await project(t), 'worker.pid');
  const lines = [];
  const starting = start(t, {
    env: { FAKE_SILENT: file },
    log: (level, text) => lines.push(`${level} ${text}`),
    ...options,
  });
  starting.catch(() => {});
  let worker = 0;
  while (!worker) worker = Number(await fs.readFile(file, 'utf8').catch(() => 0));
  return { starting, worker, lines };
}

test('a broker that is lost during the start ends it', async (t) => {
  let lose;
  const { starting, worker } = await stuck(t, {
    createDispatcher({ failed }) {
      lose = failed;
      return createLocalDispatcher();
    },
  });
  lose(new Error('the broker is gone'));
  await assert.rejects(starting, /the broker is gone/);
  gone(worker);
});

test('a broker that is lost while a trigger subscribes ends the start', async (t) => {
  const subscribing = Promise.withResolvers();
  let lose;
  const starting = start(t, {
    createDispatcher({ failed }) {
      lose = failed;
      const subscribe = () => {
        subscribing.resolve();
        return new Promise(() => {}); // An answer that never comes.
      };
      return { ...createLocalDispatcher(), subscribe };
    },
  });
  starting.catch(() => {});
  await subscribing.promise;
  lose(new Error('the broker is gone'));
  await assert.rejects(starting, /the broker is gone/);
});

for (const cause of ['shutdown', 'broker loss']) {
  test(`${cause} during broker activation stops the Functions host before startup completes`, async (t) => {
    const stopping = new AbortController();
    const activating = Promise.withResolvers();
    const release = Promise.withResolvers();
    const reason = new Error(cause);
    let closed = 0;
    const starting = start(t, {
      signal: stopping.signal,
      createDispatcher({ signal, failed }) {
        const dispatcher = createLocalDispatcher();
        return {
          ...dispatcher,
          start() {
            activating.resolve({ signal, failed });
            return release.promise;
          },
          close() {
            closed++;
            return dispatcher.close();
          },
        };
      },
    });
    const { signal, failed } = await Promise.race([activating.promise, starting]);
    try {
      if (cause === 'shutdown') stopping.abort(reason);
      else failed(reason);
      assert.equal(signal.reason, reason);
      await assert.rejects(starting, (error) => error === reason);
      assert.equal(closed, 1);
    } finally {
      release.resolve();
      await starting.catch(() => {});
    }
  });
}

test('broker activation failure survives a cleanup failure and the cleanup log masks settings', async (t) => {
  const failure = new Error('Invented activation failure');
  const lines = [];
  const starting = start(t, {
    env: { ApiKey: 'invented-cleanup-secret' },
    log: (level, text) => lines.push(`${level} ${text}`),
    createDispatcher({ failed }) {
      const dispatcher = createLocalDispatcher();
      return {
        ...dispatcher,
        start() {
          failed(failure);
        },
        async close() {
          await dispatcher.close();
          throw new Error('Invented cleanup failure: invented-cleanup-secret');
        },
      };
    },
  });
  await assert.rejects(starting, (error) => error === failure);
  assert.equal(lines.filter((line) => line.includes('Invented cleanup failure')).length, 1);
  assert.equal(lines.join('\n').includes('invented-cleanup-secret'), false);
});

test('a worker that does not connect is reported while the start waits', async (t) => {
  const { setTimeout: original } = globalThis;
  let notice = null;
  t.mock.method(globalThis, 'setTimeout', (listener, ms, ...rest) => {
    if (ms === 10_000) notice = listener;
    return original(listener, ms, ...rest);
  });
  const stopping = new AbortController();
  const { starting, lines } = await stuck(t, { signal: stopping.signal });
  notice();
  stopping.abort(new Error('stopped by the test'));
  await assert.rejects(starting, /stopped by the test/);
  assert.match(lines.join('\n'), /^warn Functions host: The worker has not connected after 10 seconds\./m);
});

test('a second signal lets the stop finish and the third forces the exit', async (t) => {
  const run = () => {
    const closed = Promise.withResolvers();
    const exits = [];
    const written = [];
    const source = Object.assign(new EventEmitter(), {
      stderr: { write: (text) => written.push(text) },
      exit: (code) => exits.push(code) && source.emit('exited'),
    });
    const { exit } = source;
    // As bin/paqvilo.mjs registers it: a signal that nothing else handles ends the process.
    exitOnUnhandledTermination({ platform: 'linux', source, exit });
    const close = t.mock.fn(() => closed.promise);
    const stop = stopOnSignals({
      starting: Promise.resolve({ close }),
      stopping: new AbortController(),
      source,
    });
    return { source, closed, exits, written, close, stop };
  };
  const twice = run();
  twice.source.emit('SIGINT');
  twice.stop(); // The companion input ends while the signal's cleanup is in progress.
  twice.source.emit('SIGINT');
  await setImmediate();
  assert.equal(twice.close.mock.callCount(), 1);
  assert.deepEqual(twice.exits, [], 'the cleanup still runs');
  const exited = once(twice.source, 'exited');
  twice.closed.resolve();
  await exited;
  assert.deepEqual([twice.exits, twice.written], [[0], []]);
  const forced = run();
  forced.stop();
  for (let count = 0; count < 3; count++) forced.source.emit('SIGINT');
  assert.deepEqual(forced.exits, [130]);
  assert.match(forced.written.join(''), /Forced exit/);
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

// @test-kind contract: the timeout of POST /admin/drain holds for the readings as well (mirage/docs/azure-functions.md)
test('a drain ends at its timeout also while the bus does not answer', async (t) => {
  let reading;
  const { call } = await start(t, {
    createDispatcher: () => {
      const local = createLocalDispatcher({ maxDeliveryCount: 10, filters: new Map() });
      return { ...local, idle: () => reading?.() ?? local.idle() };
    },
  });
  await call('POST', '/admin/functions/Held', '{"input":"x"}');
  const drained = async (seconds) => {
    const { status, json } = await call('POST', `/admin/drain?timeoutSeconds=${seconds}`);
    return { status, ...json() };
  };
  // A valid busy answer carries what was read.
  const busy = await drained(0.001);
  assert.deepEqual([busy.status, busy.idle, busy.functions], [504, false, { Held: 1 }]);
  assert.ok(Array.isArray(busy.entities));

  // The bus never answers: this test ends only when the host does not wait for it.
  reading = () => new Promise(() => {});
  assert.deepEqual(await drained(0.001), { status: 504, idle: false, functions: { Held: 1 }, invocations: 1 });

  // A reading that is slower than no time at all is still a snapshot, and nothing polls after it.
  let readings = 0;
  const idle = { idle: true, entities: [{ name: 'orders', trigger: true, waiting: 0, running: 0 }] };
  reading = () => new Promise((resolve) => setTimeout(resolve, 20, (readings++, idle)));
  const snapshot = await drained(0);
  assert.deepEqual([snapshot.status, snapshot.functions, snapshot.entities], [504, { Held: 1 }, idle.entities]);
  assert.equal(readings, 1);
  reading = undefined;
  await call('POST', '/api/release');
  assert.equal((await drained(60)).status, 200);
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

const FOREIGN_CALLERS = [
  { origin: 'https://other.example.test' },
  { origin: 'https://other.example.test', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' },
  { origin: 'null' },
  { 'sec-fetch-site': 'cross-site' },
  { 'sec-fetch-site': 'cross-site', referer: 'https://other.example.test/' },
  { host: 'other.example.test' },
  { host: 'other.example.test', origin: 'https://contoso.example.test' },
];
/** The status of a POST with exactly these headers; fetch would not send them all. */
async function posted(host, headers) {
  const request = http.request(host.origin + '/api/orders/7', { method: 'POST', headers });
  request.end('{}');
  const [response] = await once(request, 'response');
  response.resume();
  return response.statusCode;
}
const executed = (lines) => lines.filter((line) => line === 'info Executing Orders').length;

// @test-kind security: a web page of another site, or one that reaches the host under its own name, starts no function.
test('HTTP functions refuse pages of other sites and other host names', async (t) => {
  const { call, host, lines } = await start(t);
  for (const headers of FOREIGN_CALLERS) assert.equal(await posted(host, headers), 403, JSON.stringify(headers));
  assert.equal(executed(lines), 0, 'nothing ran');
  const preflight = { origin: 'https://other.example.test', 'access-control-request-method': 'POST' };
  const asked = await call('OPTIONS', '/api/orders/7', undefined, preflight);
  assert.deepEqual([asked.status, asked.headers.get('access-control-allow-origin')], [403, null]);
  assert.match(asked.json().error, /Host\.CORS/);
});

test('programs, pages of this machine and the origins of Host.CORS call HTTP functions', async (t) => {
  const { host, lines } = await start(t);
  const callers = [
    {},
    { host: `localhost:${new URL(host.origin).port}` },
    { origin: 'http://127.0.0.1:4300', 'sec-fetch-site': 'same-site' },
    { origin: 'http://localhost:4300', 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'cross-site', referer: 'http://localhost:4300/' },
    { 'sec-fetch-site': 'none' },
    { origin: 'https://contoso.example.test', 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'cross-site', referer: 'https://contoso.example.test/' },
  ];
  for (const headers of callers) assert.notEqual(await posted(host, headers), 403, JSON.stringify(headers));
  assert.equal(executed(lines), callers.length);
  const open = await start(t, { files: { 'local.settings.json': '{ "Host": { "CORS": "*" } }' }, env: { Topic: 't' } });
  const [unlisted, named] = [FOREIGN_CALLERS[1], FOREIGN_CALLERS[5]];
  assert.notEqual(await posted(open.host, unlisted), 403, 'the project admits every origin');
  assert.notEqual(await posted(open.host, FOREIGN_CALLERS[3]), 403);
  assert.equal(await posted(open.host, named), 403, 'but no other host name');
});

test('CORS follows local.settings.json', async (t) => {
  const { call } = await start(t);
  const preflight = { origin: 'https://contoso.example.test', 'access-control-request-method': 'POST' };
  const allowed = await call('OPTIONS', '/api/orders/7', undefined, preflight);
  assert.deepEqual([allowed.status, allowed.headers.get('access-control-allow-origin')], [204, preflight.origin]);
  const other = await call('GET', '/api/silent', undefined, { origin: 'https://other.example.test' });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});

// @test-kind security: only a listed origin may read answers, whatever local.settings.json says.
test('cors options take the place of Host.CORS and name the headers that a page may read', async (t) => {
  const origin = 'http://127.0.0.1:4300';
  const cors = { origins: origin, exposed: ['X-Invented', 'X-Other'] };
  const files = { 'local.settings.json': '{ "Host": { "CORS": "*" } }' };
  const { call, host, lines } = await start(t, { files, env: { Topic: 't' }, cors });
  const seen = ({ status, headers }) => [
    status,
    ...['allow-origin', 'allow-credentials', 'expose-headers'].map((name) => headers.get('access-control-' + name)),
  ];
  const ask = { 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' };
  const listed = [origin, null, 'X-Invented, X-Other'];
  assert.deepEqual(seen(await call('OPTIONS', '/api/orders/7', undefined, { origin, ...ask })), [204, ...listed]);
  const answered = await call('POST', '/api/orders/7', '{}', { origin });
  assert.deepEqual(seen(answered), [202, ...listed]);
  assert.equal(answered.headers.get('x-invented'), 'yes');
  assert.deepEqual(seen(await call('GET', '/api/fail', undefined, { origin })), [500, ...listed], 'also a failure');
  const local = { origin: 'http://127.0.0.1:4301' };
  assert.deepEqual(seen(await call('OPTIONS', '/api/orders/7', undefined, { ...local, ...ask })).slice(1), [
    null,
    null,
    null,
  ]);
  const before = executed(lines);
  for (const headers of FOREIGN_CALLERS.slice(0, 5)) assert.equal(await posted(host, headers), 403);
  assert.equal(executed(lines), before, 'the wildcard of the project does not count');
});

// @test-kind security: no page of any origin may call with the visitor's cookies, whichever of the options and the project's file allows it.
test('credentials beside the wildcard origin start no host, from the options or the project', async (t) => {
  const refused = /CORS credentials need the origins by name/;
  const wildcard = { 'local.settings.json': '{ "Host": { "CORS": "*" } }' };
  await assert.rejects(start(t, { files: wildcard, cors: { credentials: true } }), refused);
  const both = {
    'local.settings.json': '{ "Host": { "CORS": "https://a.example.test, *", "CORSCredentials": true } }',
  };
  await assert.rejects(start(t, { files: both }), refused);
  await assert.rejects(start(t, { cors: { origins: '*', credentials: true } }), refused);
  const origin = 'https://a.example.test';
  const named = { 'local.settings.json': `{ "Host": { "CORS": "${origin}", "CORSCredentials": true } }` };
  const { call } = await start(t, { files: named, env: { Topic: 't' } });
  const answered = await call('POST', '/api/orders/7', '{}', { origin });
  assert.equal(answered.headers.get('access-control-allow-origin'), origin);
  assert.equal(answered.headers.get('access-control-allow-credentials'), 'true');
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

// A worker over the Node program, started without a host.
const nodeLaunch = (cwd, env) => ({ command: process.execPath, args: [fake], cwd, env: { ...process.env, ...env } });
const gone = (pid) => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });

test('a rejected worker launch releases its RPC listener and startup signal', async (t) => {
  const directory = await project(t);
  const servers = t.mock.method(http2, 'createServer');
  t.after(() => {
    for (const { result } of servers.mock.calls) if (result.listening) result.close();
  });
  // spawn throws for an empty name and reports a missing file asynchronously.
  for (const command of ['', path.join(directory, 'absent.exe')]) {
    const { signal } = new AbortController();
    const launch = { ...nodeLaunch(directory), command };
    await assert.rejects(
      startFunctionsWorker({ launch, signal }),
      command ? /could not start/ : { code: 'ERR_INVALID_ARG_VALUE' },
    );
    assert.equal(servers.mock.calls.at(-1).result.listening, false);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  }
});

test('a stopped worker is asked to end, and neither it nor its listener stays', async (t) => {
  const directory = await project(t);
  const asked = path.join(directory, 'asked.json');
  let uri;
  const worker = await startFunctionsWorker({
    appRoot: directory,
    calls: {},
    posts: {},
    launch: nodeLaunch(directory, { FAKE_TERMINATED: asked }),
    endpoint: (address) => ((uri = address), {}),
    onLog() {},
    onExit() {},
  });
  runsIn(directory, worker);
  await worker.close();
  assert.deepEqual(JSON.parse(await fs.readFile(asked, 'utf8')), { seconds: 2, nanos: 500_000_000 });
  gone(worker.pid);
  await assert.rejects(fetch(uri), (error) => error.cause?.code === 'ECONNREFUSED');
});

test('an invocation that cannot be encoded fails alone', async (t) => {
  let broken = true;
  const { call, lines, drain, log } = await start(t, {
    filters: { 'topic/filtered': 'nobody' },
    ...invoking((run, _id, payload) => {
      if (broken) payload.triggerMetadata = { invented: { int: 2.5 } };
      return run();
    }),
  });
  assert.equal((await call('POST', '/api/orders/7', 'payload')).status, 500);
  assert.ok(
    lines.includes(
      'error Failed Orders: The request to the worker cannot be encoded: TypedData.int needs a whole number of 64 bits.',
    ),
    lines.join('\n'),
  );
  broken = false;
  assert.equal((await call('POST', '/api/orders/7', 'payload')).status, 202);
  assert.equal((await drain()).idle, true);
  assert.deepEqual(await log(), ['all:first:1', 'all:second:1']);
});

test('a worker that is killed ends its host, which names that cause even when the rest fails to close', async (t) => {
  const app = await project(t);
  const ended = Promise.withResolvers();
  let worker;
  const host = await startFunctionsHost({
    app,
    prepareHook: () => ({ file: 'second', dotnet: 'dotnet' }),
    async startWorker(options) {
      worker = await startFunctionsWorker({ ...options, launch: nodeLaunch(app) });
      return worker;
    },
    createDispatcher: () => ({
      ...createLocalDispatcher({ maxDeliveryCount: 10, filters: new Map() }),
      close: () => Promise.reject(new Error('invented bus failure')),
    }),
    onExit: ended.resolve,
  });
  t.after(() => host.close().catch(() => {}));
  process.kill(worker.pid, 'SIGKILL');
  // Windows has no signals: a killed process ends with code 1 there.
  assert.match((await ended.promise).message, process.platform === 'win32' ? /exited \(1\)/ : /exited \(SIGKILL\)/);
  await assert.rejects(fetch(host.origin), (error) => error.cause?.code === 'ECONNREFUSED');
  const left = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(`paqvilo-functions-${process.pid}-`));
  assert.deepEqual(left, []);
});

test('the startup hook reads each DLL once per build and invalidates its cache on a managed content change', async (t) => {
  // A PE32+ header whose CLR directory entry is present. The compiler below only records its input.
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt32LE(1, 88 + 112 + 14 * 8);
  const root = await project(t, {
    'Contoso.runtimeconfig.json': '{"runtimeOptions":{}}',
    'Reference.dll': bytes,
    'Native.dll': 'native',
  });
  const app = functionsApp(root);
  const into = path.join(root, 'out');
  await fs.mkdir(into);
  const source = path.join(root, 'Reference.dll');
  const read = t.mock.method(syncFs, 'readFileSync');
  let builds = 0;
  const run = (_file, _args, { cwd }) => {
    const response = readFileSync(path.join(cwd, 'hook.rsp'), 'utf8');
    assert.ok(response.includes(source));
    assert.ok(!response.includes('Native.dll'));
    syncFs.writeFileSync(path.join(cwd, 'Paqvilo.Functions.Hook.dll'), String(++builds));
    return { status: 0 };
  };
  const toolchain = { root, sdkDirectory: root, sdkVersion: 'invented', dotnet: 'dotnet' };
  const build = async () => {
    read.mock.resetCalls();
    const hook = buildStartupHook(app, into, { toolchain, run, cacheRoot: path.join(root, 'cache') });
    assert.equal(read.mock.calls.filter(({ arguments: [file] }) => file === source).length, 1);
    return fs.readFile(hook.file, 'utf8');
  };
  assert.equal(await build(), '1');
  assert.equal(await build(), '1');
  bytes[511] = 1;
  await fs.writeFile(source, bytes);
  assert.equal(await build(), '2');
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
  assert.deepEqual(parse().cors, {});
  assert.deepEqual(
    parse(
      '--cors',
      'http://127.0.0.1:1,https://a.example.test',
      '--cors-credentials',
      '--cors-expose-headers',
      'X-A,X-B',
    ).cors,
    { origins: 'http://127.0.0.1:1,https://a.example.test', credentials: true, exposed: ['X-A', 'X-B'] },
  );
  for (const [args, message] of [
    [['--timer', 'A'], /--timer needs NAME=VALUE/],
    [['--timer', 'A=1ms'], /interval from 100ms to 24h/],
    [['--timer', 'A=1s', '--timer', 'A=2s'], /names A more than once/],
    [['--to', 'orders=billing'], /TOPIC\/SUBSCRIPTION/],
    [['--cors', 'http://127.0.0.1:4300/'], /--cors needs origins such as .*, not "http:\/\/127\.0\.0\.1:4300\/"/],
    [['--cors', ','], /--cors needs origins/],
    [['--cors', '*', '--cors-credentials'], /--cors-credentials needs the origins by name/],
    [['--cors', 'http://127.0.0.1:1,*', '--cors-credentials'], /--cors-credentials needs the origins by name/],
    [['--cors-expose-headers', 'X-A,X B'], /--cors-expose-headers needs header names, not "X B"/],
    [['--port', '70000'], /--port must be an integer from 0 to 65535/],
    [['--max-delivery-count', '0'], /--max-delivery-count must be an integer from 1/],
  ])
    assert.throws(() => parse(...args), message);
});

test('a companion service uses the bus of its runtime unless an option says otherwise', () => {
  const env = { MIRAGE_SERVICEBUS_CONNECTION_STRING: 'Endpoint=sb://127.0.0.1:5000;SharedAccessKey=invented' };
  const parse = (args, given = env) => functionsHostOptions(['--app', path.dirname(fake), ...args], given).runtimeBus;
  assert.equal(parse([]), env.MIRAGE_SERVICEBUS_CONNECTION_STRING);
  assert.equal(parse(['--service-bus', 'runtime']), env.MIRAGE_SERVICEBUS_CONNECTION_STRING);
  assert.equal(parse(['--service-bus', 'in-process', '--to', 'orders/billing=x']), null);
  assert.equal(parse(['--broker', fake]), null);
  assert.equal(parse([], {}), null);
  for (const [args, message, given] of [
    [['--service-bus', 'other'], /must be runtime or in-process/],
    [['--service-bus', 'runtime'], /needs MIRAGE_SERVICEBUS_CONNECTION_STRING/, {}],
    [['--service-bus', 'runtime', '--broker', fake], /either --broker or --service-bus/],
    [['--to', 'orders/billing=x'], /--to applies to the in-process Service Bus/],
    [['--max-delivery-count', '3'], /--max-delivery-count applies to the in-process Service Bus/],
  ])
    assert.throws(() => parse(args, given), message);
});

test('a project runs on a later .NET version when its own is missing, and the log says so', async (t) => {
  const later = { name: 'Microsoft.NETCore.App', version: '10.0.0', found: '11.0.0' };
  const prepareHook = () => ({ file: 'second', dotnet: 'dotnet', later });
  const rolled = await start(t, { prepareHook });
  assert.equal(rolled.launched.env.DOTNET_ROLL_FORWARD, 'Major');
  assert.ok(
    rolled.lines.includes(
      'warn The project targets Microsoft.NETCore.App 10.0.0, which is not installed. It runs on 11.0.0.',
    ),
  );
  const chosen = await start(t, { prepareHook, env: { DOTNET_ROLL_FORWARD: 'LatestMajor' } });
  assert.equal(chosen.launched.env.DOTNET_ROLL_FORWARD, 'LatestMajor');
  assert.ok(!chosen.lines.some((line) => line.includes('is not installed')));
});

test('the worker gets the ServiceClient hook before the one of the host', { skip: !dotnetToolchain() }, async (t) => {
  const { launched } = await start(t, { serviceClient: 'http://127.0.0.1:9001' });
  assert.equal(launched.env.PAQVILO_SERVICE_CLIENT_ORIGIN, 'http://127.0.0.1:9001');
  const hooks = launched.env.DOTNET_STARTUP_HOOKS.split(path.delimiter).map((file) => path.basename(file));
  assert.equal(hooks[0], 'PaqviloServiceClient.dll');
  assert.ok(hooks.length > 1);
});

test('a function result keeps its own headers but none of the connection', async (t) => {
  const { call } = await start(t);
  const answer = await call('GET', '/api/headers');
  assert.deepEqual([answer.status, answer.text], [200, 'body']);
  assert.equal(answer.headers.get('x-kept'), 'yes');
  assert.equal(answer.headers.get('content-length'), '4');
  for (const name of ['x-hop', 'proxy-authenticate']) assert.equal(answer.headers.get(name), null, name);
  const refused = await call('GET', '/api/headers?status=99');
  assert.deepEqual([refused.status, refused.text, refused.headers.get('x-kept')], [500, '', null]);
});

test('a start that is stopped ends its worker and removes its folder', async (t) => {
  const stopping = new AbortController();
  const { starting, worker } = await stuck(t, { signal: stopping.signal });
  stopping.abort(new Error('invented stop'));
  await assert.rejects(starting, /invented stop/);
  gone(worker);
  const left = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(`paqvilo-functions-${process.pid}-`));
  assert.deepEqual(left, []);
});

test('a start removes the folder of a host that was killed and keeps those of running ones', async (t) => {
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  const [ended, alive] = [pid, process.ppid].map((id) => path.join(os.tmpdir(), `paqvilo-functions-${id}-invented`));
  t.after(() => fs.rm(alive, { recursive: true, force: true }));
  for (const folder of [ended, alive]) await fs.mkdir(folder, { recursive: true });
  await start(t);
  await assert.rejects(fs.stat(ended), { code: 'ENOENT' });
  assert.ok((await fs.stat(alive)).isDirectory());
});

// @test-kind security: connection strings, their keys and secret settings that a worker prints do not reach the host's output.
test('secrets of the settings are masked in output and errors', async (t) => {
  const key = 'aW52ZW50ZWQta2V5LWZvci10ZXN0cw==';
  const connection = `Endpoint=sb://contoso.example.test/;SharedAccessKeyName=invented;SharedAccessKey=${key}`;
  const settings = JSON.stringify({
    Values: { Topic: 'topic', Schedule: 'x', Bus: connection, ApiKey: 'invented-api-key' },
  });
  const { call, lines } = await start(t, { files: { 'local.settings.json': settings } });
  await call('POST', '/api/print', `one ${connection}\ntwo ${key}\nthree invented-api-key\nfour plain`);
  while (!lines.includes('output four plain')) await new Promise((resolve) => setTimeout(resolve, 5));
  await call('POST', '/api/print?fail=1', key);
  const text = lines.join('\n');
  assert.match(text, /Failed Print: /);
  for (const secret of [key, 'invented-api-key']) assert.equal(text.includes(secret), false);
  const broken = await project(t, { 'local.settings.json': `{ "Values": { "Bus": "${key}" "Next": 1 } }` });
  assert.throws(
    () => functionsApp(broken),
    (error) => /local\.settings\.json .* is not valid JSON\.$/.test(error.message) && !error.cause,
  );
});

// @test-kind security: a request body has a size limit, stated in advance or not.
test('a request body over the limit is refused with 413', async (t) => {
  const { call, host } = await start(t, { env: { FUNCTIONS_REQUEST_BODY_SIZE_LIMIT: '7' } });
  assert.equal((await call('POST', '/api/orders/7', 'payload')).status, 202);
  assert.equal((await call('POST', '/api/orders/7', 'payload!')).status, 413);
  const request = http.request(host.origin + '/api/orders/7', { method: 'POST' });
  request.on('error', () => {}); // the host closes the connection after its answer
  request.write('pay');
  request.write('load!');
  const [response] = await once(request, 'response');
  response.resume();
  assert.equal(response.statusCode, 413);
  request.destroy();
});

test('the output of the start is shown once it succeeds, in order and masked', async (t) => {
  const { call, lines } = await start(t, {
    env: { FAKE_PRINT: 'reading configuration\nkey is invented-secret-value\n\nconfiguration read\n' },
    files: { 'local.settings.json': '{ "Values": { "Topic": "topic", "ApiKey": "invented-secret-value" } }' },
  });
  await call('POST', '/api/print', 'printed later');
  // One pipe keeps the order: with the later line, every earlier one has arrived.
  while (!lines.includes('output printed later')) await setImmediate(null, { signal: t.signal });
  assert.deepEqual(
    lines.filter((line) => line.startsWith('output ')),
    ['reading configuration', 'key is [redacted]', '', 'configuration read', 'printed later'].map((l) => 'output ' + l),
  );
});

test('a start that fails names its error without also printing its output', async (t) => {
  const lines = [];
  await assert.rejects(
    start(t, {
      env: { FAKE_PRINT: 'reading configuration\n', FAKE_CRASH: '1' },
      log: (level, text) => lines.push(`${level} ${text}`),
    }),
    /exited \(7\)\.\nUnhandled exception\. Contoso\.ConfigurationException: invented configuration error$/,
  );
  assert.deepEqual(lines, []);
});

/** A worker over the Node program, its plain output lines, and how it ended. */
async function plainWorker(t, env, directory) {
  const lines = [];
  const ended = Promise.withResolvers();
  const worker = await startFunctionsWorker({
    appRoot: directory,
    calls: {},
    posts: {},
    launch: nodeLaunch(directory, env),
    onLog: (log) => lines.push(log.output),
    onExit: ended.resolve,
  });
  runsIn(directory, worker);
  return { worker, lines, ended: ended.promise };
}

test('the output kept of a long start is bounded to its last whole lines', async (t) => {
  const { lines } = await plainWorker(t, { FAKE_PRINT_LINES: '5000' }, await project(t));
  const last = 'line 4999'.padEnd(100, '.');
  while (!lines.includes(last)) await setImmediate(null, { signal: t.signal });
  const omitted = Number(/^\[(\d+) earlier lines of the start were omitted\]$/.exec(lines[0])?.[1]);
  assert.ok(omitted > 0, lines[0]);
  assert.equal(omitted + lines.length - 1, 5000);
  assert.deepEqual(
    lines.slice(1),
    Array.from({ length: lines.length - 1 }, (_, at) => `line ${omitted + at}`.padEnd(100, '.')),
  );
});

/**
 * For a fake worker that leaves a process holding its output pipes, as a function can. → { env(directory), pid() }
 * The process is ended first when the test ends, however far it got, so that no later clean-up waits for it.
 */
function holder(t) {
  let file;
  const pid = () => Number(readFileSync(file, 'utf8'));
  t.after(() => file && existsSync(file) && process.kill(pid()));
  return { env: (directory) => ({ FAKE_CHILD: (file = path.join(directory, 'child.pid')) }), pid };
}

test('a stop ends the host while a process of a function runs, with the last lines of the worker', async (t) => {
  const held = holder(t);
  const directory = await project(t);
  const { host, lines } = await start(t, { env: { ...held.env(directory), FAKE_LAST: 'stopping\nstopped' } });
  const exited = Promise.withResolvers();
  const source = Object.assign(new EventEmitter(), { stderr: { write() {} } });
  stopOnSignals({ starting: Promise.resolve(host), stopping: new AbortController(), source, exit: exited.resolve });
  source.emit('SIGTERM');
  source.emit('SIGTERM');
  assert.equal(await exited.promise, 0);
  // The last line has no line break.
  assert.deepEqual(lines.slice(-2), ['output stopping', 'output stopped']);
  assert.doesNotThrow(() => process.kill(held.pid(), 0), 'the host leaves a process of a function running');
});

test('a worker that ignores its stop is killed, also while a process of a function runs', async (t) => {
  const held = holder(t);
  const directory = await project(t);
  const { worker } = await plainWorker(t, { ...held.env(directory), FAKE_IGNORE_STOP: '1' }, directory);
  await worker.close();
  gone(worker.pid);
  assert.doesNotThrow(() => process.kill(held.pid(), 0), 'only the worker is killed');
});

test('a worker that ends by itself names its status while a process of a function runs', async (t) => {
  const held = holder(t);
  const directory = await project(t);
  const ended = Promise.withResolvers();
  const { call } = await start(t, { env: held.env(directory), onExit: ended.resolve });
  await call('GET', '/api/exit').catch(() => {});
  assert.match((await ended.promise).message, /exited \(9\)/);
});

test('a crash at the start is reported while a process that the program started runs', async (t) => {
  const held = holder(t);
  const directory = await project(t);
  const starting = start(t, { env: { ...held.env(directory), FAKE_CRASH: '1' } });
  await assert.rejects(starting, /exited \(7\)\.\nUnhandled exception\./);
});
