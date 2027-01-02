// @test-kind contract: simulator.settle({ companions: true }) returns only when the runtime and its Functions hosts are quiet together (docs/public-api.md); a Node worker stands in for .NET functions
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSimulator } from '../api.mjs';
import { settleRuntime } from '../lib/companion-settle.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';
import { project, start } from './support/functions-host-fixture.mjs';

/** A runtime with these services whose settle() runs `work` first, as the plug-in jobs of an organization do. */
function runtime(services, work = async () => {}) {
  const calls = { settled: 0 };
  return {
    calls,
    settle: async () => work(++calls.settled),
    pending: () => ({ jobs: 0, saves: 0, pluginHosts: 0 }),
    companions: { services: () => services, running: () => services.length },
  };
}
const serviceOf = (name, { host }) => ({ name, origin: host.origin, site: null });

/** A service that answers every request with `reply(request, response)`; the requests it got are in `asked`. */
async function program(t, reply) {
  const asked = [];
  const server = http.createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    reply(request, response);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { name: 'relay', origin: `http://127.0.0.1:${server.address().port}`, site: null, asked };
}
const json = (response, body) => response.writeHead(200, { 'content-type': 'application/json' }).end(body);

test('work that a runtime hands to a host again and again is waited for until a whole pass is quiet', async (t) => {
  const functions = await start(t);
  const second = await start(t);
  // Each of the first three passes of the runtime starts a function, on alternating hosts, as a write of a function does
  // through a plug-in. The timer sends to a queue, whose function is one more step.
  const app = runtime([serviceOf('orders', functions), serviceOf('billing', second)], async (pass) => {
    if (pass > 3) return;
    const { call } = pass % 2 ? functions : second;
    assert.equal((await call('POST', '/admin/functions/Timer')).status, 202);
  });
  const result = await settleRuntime({ companions: true }, app);
  assert.deepEqual(result, { drained: ['orders', 'billing'], notDrainable: [] });
  const batches = async (host) => (await host.log()).filter((entry) => entry.startsWith('batch:')).length;
  assert.deepEqual([await batches(functions), await batches(second)], [2, 1]);
  // Pass 4 still sees what pass 3 started; pass 5 proves that nothing followed.
  assert.ok(app.calls.settled >= 4, String(app.calls.settled));
});

test('a drain report counts the functions that ran, so that two idle readings can be compared', async (t) => {
  const { call } = await start(t);
  const report = async () => (await call('POST', '/admin/drain')).json();
  const before = await report();
  assert.deepEqual([before.idle, before.invocations], [true, 0]);
  await call('POST', '/admin/functions/Timer');
  // The timer and the function of the queue that it sends to.
  const after = await report();
  assert.deepEqual([after.idle, after.invocations], [true, 2]);
  assert.equal((await report()).invocations, 2);
  assert.equal((await call('POST', '/admin/drain?timeoutSeconds=59.99873')).status, 200, 'a fraction of a millisecond');
});

test('the deadline names the functions and messages that are still busy', async (t) => {
  const functions = await start(t);
  await functions.call('POST', '/admin/functions/Held', '{"input":"x"}');
  const app = runtime([serviceOf('orders', functions)]);
  await assert.rejects(settleRuntime({ companions: true, timeoutMs: 300 }, app), {
    code: 'SettleTimeout',
    message: 'The runtime is not quiet after 300 ms. Still busy: orders: functions 1 Held.',
  });
  await functions.call('POST', '/api/release');
  assert.deepEqual((await settleRuntime({ companions: true }, app)).drained, ['orders']);

  const report = { idle: false, functions: {}, invocations: 1 };
  const entities = [
    { name: 'orders', trigger: true, waiting: 2, running: 1 },
    { name: 'audit', trigger: false, waiting: 4, running: 0 },
  ];
  const busy = await program(t, (request, response) => json(response, JSON.stringify({ ...report, entities })));
  await assert.rejects(settleRuntime({ companions: true, timeoutMs: 50 }, runtime([busy])), {
    message: 'The runtime is not quiet after 50 ms. Still busy: relay: messages in orders (2 waiting, 1 in work).',
  });
});

test('the deadline also ends the wait for the runtime itself, with or without its services', async () => {
  const held = {
    settle: () => new Promise(() => {}),
    pending: () => ({ jobs: 3, saves: 0, pluginHosts: 1 }),
    companions: undefined,
  };
  for (const companions of [true, false])
    await assert.rejects(settleRuntime({ companions, timeoutMs: 20 }, held), {
      code: 'SettleTimeout',
      message: 'The runtime is not quiet after 20 ms. Still busy: the runtime (3 jobs).',
      busy: ['the runtime (3 jobs)'],
    });
});

test('the services can have a shorter limit than the runtime, which is still waited for in full', async (t) => {
  const functions = await start(t);
  await functions.call('POST', '/admin/functions/Held', '{"input":"x"}');
  // Each pass of the runtime takes longer than the services' own limit.
  const app = runtime([serviceOf('orders', functions)], () => new Promise((resolve) => setTimeout(resolve, 150)));
  await assert.rejects(settleRuntime({ companions: { timeoutMs: 100 }, timeoutMs: 60_000 }, app), {
    code: 'SettleTimeout',
    side: 'companions',
    message: 'The runtime is not quiet after 100 ms. Still busy: orders: functions 1 Held.',
  });
  assert.equal(app.calls.settled, 2, 'the runtime before the wait for the services and again after it');
  await functions.call('POST', '/api/release');
  // The runtime's own time does not count against the services. The clock is its own, so a slow machine changes nothing.
  const clock = { time: 0 };
  const timedApp = { ...app, settle: async () => void (clock.time += 150), now: () => clock.time };
  const result = await settleRuntime({ companions: { timeoutMs: 100 }, timeoutMs: 60_000 }, timedApp);
  assert.deepEqual(result.drained, ['orders']);
  assert.deepEqual((await settleRuntime({ companions: {} }, app)).drained, ['orders']);
});

test('a runtime that ends badly after the limit of the services still names the busy services', async (t) => {
  const report = { idle: false, functions: { Held: 1 }, invocations: 1 };
  const busy = await program(t, (request, response) => json(response, JSON.stringify(report)));
  const services = { side: 'companions', busy: ['relay: functions 1 Held'] };
  const options = { companions: { timeoutMs: 50 }, timeoutMs: 400 };
  const later = (work) => {
    let passes = 0;
    return { ...runtime([busy]), settle: async () => (++passes > 1 ? work() : undefined) };
  };
  await assert.rejects(
    settleRuntime(
      options,
      later(() => new Promise(() => {})),
    ),
    (error) => {
      assert.equal(error.side, 'runtime');
      assert.deepEqual({ side: error.cause.side, busy: error.cause.busy }, services);
      return true;
    },
  );
  const failure = new Error('job failed');
  await assert.rejects(
    settleRuntime(
      options,
      later(() => Promise.reject(failure)),
    ),
    (error) => {
      assert.equal(error, failure);
      assert.deepEqual({ side: error.cause.side, busy: error.cause.busy }, services);
      return true;
    },
  );
  const cause = new Error('its own');
  const caused = new Error('job failed', { cause });
  await assert.rejects(
    settleRuntime(
      options,
      later(() => Promise.reject(caused)),
    ),
    { cause },
  );
});

test('a timeout names the side that was waited for, also with one limit for both', async (t) => {
  const report = { idle: false, functions: { Held: 1 }, invocations: 1 };
  const busy = await program(t, (request, response) => json(response, JSON.stringify(report)));
  await assert.rejects(settleRuntime({ companions: true, timeoutMs: 100 }, runtime([busy])), { side: 'companions' });
  const held = { ...runtime([busy]), settle: () => new Promise(() => {}) };
  await assert.rejects(settleRuntime({ companions: { timeoutMs: 60_000 }, timeoutMs: 20 }, held), { side: 'runtime' });
  for (const [companions, message] of [
    [{ timeoutMs: 0 }, /companions\.timeoutMs must be an integer from 1 to 3600000/],
    [{ timeout: 5 }, /did you mean 'timeoutMs'\?/],
    [null, /companions must be boolean or \{ timeoutMs \}/],
  ])
    await assert.rejects(settleRuntime({ companions }, held), message);
});

/** A Functions host that is always idle. `later(method, count)` names the milliseconds that its answer takes on `clock`. */
async function timedHost(t, clock, later) {
  const count = {};
  return program(t, (request, response) => {
    count[request.method] = (count[request.method] ?? 0) + 1;
    clock.time += later(request.method, count[request.method]);
    json(response, JSON.stringify({ idle: true, functions: {}, invocations: 0 }));
  });
}
const timed = (services, clock) => ({ ...runtime(services), now: () => clock.time });

test('an idle answer that comes after the limit is no proof of quiet, whichever reading it ends', async (t) => {
  const late = {
    code: 'SettleTimeout',
    side: 'companions',
    message: 'The runtime is not quiet after 20 ms. Still busy: relay: answered after the limit.',
  };
  for (const reading of [1, 2])
    for (const options of [
      { companions: true, timeoutMs: 20 },
      { companions: { timeoutMs: 20 }, timeoutMs: 60_000 },
    ]) {
      const clock = { time: 0 };
      const host = await timedHost(t, clock, (method, count) => (method === 'POST' && count === reading ? 20 : 0));
      await assert.rejects(settleRuntime(options, timed([host], clock)), late);
      assert.equal(host.asked.length, 1 + reading);
    }
  const clock = { time: 0 };
  const quick = await timedHost(t, clock, (method, count) => (method === 'POST' && count === 2 ? 19 : 0));
  assert.deepEqual((await settleRuntime({ companions: true, timeoutMs: 20 }, timed([quick], clock))).drained, [
    'relay',
  ]);
});

test('the search for Functions hosts counts against the limit too', async (t) => {
  const late = { code: 'SettleTimeout', side: 'companions', busy: ['relay: answered after the limit'] };
  const clock = { time: 0 };
  const host = await timedHost(t, clock, (method) => (method === 'GET' ? 20 : 0));
  await assert.rejects(settleRuntime({ companions: true, timeoutMs: 20 }, timed([host], clock)), late);
  const other = await program(t, (request, response) => {
    clock.time += 20;
    response.end('<!doctype html>');
  });
  await assert.rejects(settleRuntime({ companions: true, timeoutMs: 20 }, timed([other], clock)), late);
});

test('no request is open or begins once the limit has passed, in the search and in the wait', async (t) => {
  const idle = { idle: true, functions: {}, invocations: 0 };
  const silent = { code: 'SettleTimeout', side: 'companions', busy: ['relay: gave no answer before the limit'] };
  const options = { companions: true, timeoutMs: 20 };
  // The service takes the last of the time and never answers; only a cancelled request closes its connection.
  for (const stalled of ['GET', 'POST']) {
    const clock = { time: 0 };
    const closed = Promise.withResolvers();
    const host = await program(t, (request, response) => {
      if (request.method !== stalled) return json(response, JSON.stringify(idle));
      response.on('close', closed.resolve);
      clock.time = 20;
    });
    await assert.rejects(settleRuntime(options, timed([host], clock)), silent);
    await closed.promise;
    assert.equal(host.asked.length, stalled === 'GET' ? 1 : 2);
  }
  // The runtime takes the last of the time before the first or the second reading.
  const late = { code: 'SettleTimeout', side: 'runtime', busy: ['the runtime (quiet only after the limit)'] };
  for (const pass of [1, 2]) {
    const clock = { time: 0 };
    const host = await program(t, (request, response) => json(response, JSON.stringify(idle)));
    const app = timed([host], clock);
    let passes = 0;
    app.settle = async () => void (clock.time += ++passes === pass ? 20 : 0);
    await assert.rejects(settleRuntime(options, app), late);
    assert.equal(host.asked.length, pass, 'nothing is asked after the limit');
  }
});

test('work of the runtime that holds the thread past the limit is no success, with and without services', async () => {
  for (const companions of [true, false]) {
    const clock = { time: 0 };
    const app = { ...timed([], clock), settle: async () => void (clock.time += 20) };
    await assert.rejects(settleRuntime({ companions, timeoutMs: 20 }, app), {
      code: 'SettleTimeout',
      side: 'runtime',
      message: 'The runtime is not quiet after 20 ms. Still busy: the runtime (quiet only after the limit).',
    });
    await settleRuntime({ companions, timeoutMs: 21 }, { ...app, settle: async () => void (clock.time += 20) });
  }
});

test('a service that falls silent is named with what it last said was busy', async (t) => {
  const clock = { time: 0 };
  const report = { idle: false, functions: { Held: 1 }, invocations: 1 };
  const host = await program(t, (request, response) => {
    if (request.method === 'GET') return json(response, JSON.stringify(report));
    clock.time = 20;
  });
  await assert.rejects(settleRuntime({ companions: true, timeoutMs: 20 }, timed([host], clock)), {
    busy: ['relay: functions 1 Held'],
  });
});

test('a longer limit of the services also lengthens the limit of the call when that has none', async (t) => {
  const waits = async (options, each) => {
    const clock = { time: 0 };
    const host = await timedHost(t, clock, (method) => (method === 'POST' ? each : 0));
    return settleRuntime(options, timed([host], clock));
  };
  const own = { companions: { timeoutMs: 300_000 } };
  assert.deepEqual((await waits(own, 149_999)).drained, ['relay']);
  await assert.rejects(waits(own, 150_000), { message: /^The runtime is not quiet after 300000 ms\./ });
  // A limit that the call states stays, and a short one of the services does not shorten that of the call.
  await assert.rejects(waits({ ...own, timeoutMs: 60_000 }, 30_000), { message: /after 60000 ms/ });
  const clock = { time: 0 };
  const host = await timedHost(t, clock, () => 0);
  const slow = { ...timed([host], clock), settle: async () => void (clock.time += 20_000) };
  assert.deepEqual((await settleRuntime({ companions: { timeoutMs: 100 } }, slow)).drained, ['relay']);
});

test('a service that is no Functions host is named and not drained', async (t) => {
  for (const reply of [
    (request, response) => response.end('<!doctype html>'),
    (request, response) => json(response, 'not JSON'),
    (request, response) => json(response, '{"idle":true}'),
    (request, response) => json(response, 'null'),
    (request, response) => response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: x\n\n'),
  ]) {
    const relay = await program(t, reply);
    assert.deepEqual(await settleRuntime({ companions: true }, runtime([relay])), {
      drained: [],
      notDrainable: ['relay'],
    });
    assert.deepEqual(relay.asked, ['GET /admin/drain'], 'it is only read from');
  }
});

test('a service that gives no answer is an error and never counts as quiet', async (t) => {
  const relay = await program(t, (request) => request.destroy());
  await assert.rejects(settleRuntime({ companions: true }, runtime([relay])), {
    code: 'SettleUnknown',
    message: /^Companion service relay did not answer \/admin\/drain/,
  });
  const stopped = runtime([relay]);
  stopped.companions.running = () => 0;
  await assert.rejects(settleRuntime({ companions: true }, stopped), /The companion services have stopped/);
});

test('a host whose first probe fails is unknown, not a service without work', async (t) => {
  const functions = await start(t);
  await functions.call('POST', '/admin/functions/Held', '{"input":"x"}');
  let failures = 1;
  const front = await program(t, async (request, response) => {
    if (failures-- > 0)
      return response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"failed"}');
    const { status, text } = await functions.call(request.method, request.url);
    response.writeHead(status, { 'content-type': 'application/json' }).end(text);
  });
  const app = runtime([front]);
  await assert.rejects(settleRuntime({ companions: true }, app), {
    code: 'SettleUnknown',
    message: 'Companion service relay answered /admin/drain with the status 500, so whether it is quiet is unknown.',
  });
  await assert.rejects(settleRuntime({ companions: true, timeoutMs: 200 }, app), {
    code: 'SettleTimeout',
    busy: ['relay: functions 1 Held'],
  });
  await functions.call('POST', '/api/release');
  assert.deepEqual(await settleRuntime({ companions: true }, app), { drained: ['relay'], notDrainable: [] });
});

test('only an answer that shows that there is no such endpoint makes a service notDrainable', async (t) => {
  const idle = JSON.stringify({ idle: true, functions: {}, invocations: 0 });
  // The body decides nothing for a failure: an error page and a report are the same.
  for (const status of [403, 408, 429, 500, 502, 503, 504])
    for (const [type, body] of [
      ['text/html', '<!doctype html>'],
      ...(status === 504 ? [] : [['application/json', idle]]),
    ]) {
      const host = await program(t, (request, response) =>
        response.writeHead(status, { 'content-type': type }).end(body),
      );
      await assert.rejects(
        settleRuntime({ companions: true }, runtime([host])),
        { code: 'SettleUnknown' },
        `${status}`,
      );
    }
  for (const status of [302, 400, 401, 404, 405, 426, 501]) {
    const other = await program(t, (request, response) => response.writeHead(status).end());
    const { notDrainable } = await settleRuntime({ companions: true }, runtime([other]));
    assert.deepEqual(notDrainable, ['relay'], `${status}`);
  }
});

test('a host that fails or is replaced during the wait is unknown too', async (t) => {
  const idle = JSON.stringify({ idle: true, functions: {}, invocations: 0 });
  for (const [status, message] of [
    [500, /answered \/admin\/drain with the status 500/],
    [404, /no longer answers \/admin\/drain as a Functions host/],
  ]) {
    const host = await program(t, (request, response) =>
      request.method === 'GET' ? json(response, idle) : response.writeHead(status).end(),
    );
    await assert.rejects(settleRuntime({ companions: true }, runtime([host])), { code: 'SettleUnknown', message });
  }
});

test('a failure that comes after the limit is a timeout', async (t) => {
  const clock = { time: 0 };
  const host = await program(t, (request, response) => {
    clock.time = 20;
    response.writeHead(500).end();
  });
  await assert.rejects(settleRuntime({ companions: true, timeoutMs: 20 }, timed([host], clock)), {
    code: 'SettleTimeout',
    busy: ['relay: gave no answer before the limit'],
  });
});

test('a host that could not read its messages in time says so', async (t) => {
  const clock = { time: 0 };
  const host = await program(t, (request, response) => {
    clock.time = 20;
    response
      .writeHead(request.method === 'GET' ? 200 : 504, { 'content-type': 'application/json' })
      .end(JSON.stringify({ idle: false, functions: {}, invocations: 0 }));
  });
  await assert.rejects(settleRuntime({ companions: true, timeoutMs: 20 }, timed([host], clock)), {
    code: 'SettleTimeout',
    busy: ['relay: its messages were not read before the limit'],
  });
});

test('two sites of an organization with a service of the same name are told apart', async (t) => {
  const relay = await program(t, (request, response) => response.end());
  const services = [
    { ...relay, site: 'contoso' },
    { ...relay, site: 'fabrikam' },
  ];
  assert.deepEqual((await settleRuntime({ companions: true }, runtime(services))).notDrainable, [
    'contoso/relay',
    'fabrikam/relay',
  ]);
});

test('a started runtime waits for the Functions host among its services', async (t) => {
  const app = await project(t);
  const relay = `require('node:http').createServer((q, r) => r.end()).listen(Number(process.env.PORT), '127.0.0.1')`;
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    watch: false,
    projectRoot: app,
    stateDir: app,
    companionServices: [
      {
        name: 'functions',
        command: ['${paqviloNode}', fileURLToPath(new URL('./support/functions-companion.mjs', import.meta.url)), app],
        pluginOutbound: { rewrites: [{ from: 'https://functions.example.invalid/', to: '${origin}/' }] },
      },
      { name: 'relay', command: ['${paqviloNode}', '-e', relay] },
    ],
  });
  ownedFixture(t).add(() => sim.close());
  const { to } = sim.state().config.pluginOutbound.rewrites[0];
  assert.equal((await fetch(to + 'admin/functions/Timer', { method: 'POST' })).status, 202);
  assert.deepEqual(await sim.settle({ companions: true }), { drained: ['functions'], notDrainable: ['relay'] });
  assert.match(await (await fetch(to + 'api/log')).text(), /batch:/);
  assert.equal(await sim.settle(), undefined);
  for (const [options, message] of [
    [{ companion: true }, /did you mean 'companions'\?/],
    [{ companions: 'functions' }, /companions must be boolean/],
    [{ timeoutMs: 0 }, /timeoutMs must be an integer from 1 to 3600000/],
  ])
    await assert.rejects(sim.settle(options), message);
});

test('any portal of a shared organization waits for the services of all of them', async (t) => {
  const home = (id) => ({
    [`${id}/website.yml`]: `adx_name: Contoso\nadx_websiteid: ${id.repeat(8)}-1111-4111-8111-111111111111\n`,
  });
  const { root } = await sourceFixture(t, {
    prefix: 'paqvilo-settle-',
    files: {
      ...home('a'),
      ...home('b'),
      'relay.mjs': `import http from 'node:http';
http.createServer((request, response) => response.end()).listen(Number(process.env.PORT), '127.0.0.1');`,
    },
  });
  const portal = (id, name) => ({
    sourceDir: path.join(root, id),
    startupProfile: { companionServices: [{ name, command: ['${paqviloNode}', 'relay.mjs'] }] },
  });
  const sim = await createSimulator({
    ...portal('a', 'first'),
    watch: false,
    projectRoot: root,
    stateDir: path.join(root, 'state'),
    additionalPortals: [portal('b', 'second')],
  });
  ownedFixture(t).add(() => sim.close());
  for (const one of [sim, ...sim.additionalPortals])
    assert.deepEqual(await one.settle({ companions: true }), { drained: [], notDrainable: ['first', 'second'] });
});
