// @test-kind compatibility: Microsoft.Azure.Functions.Worker 2.52.0 with its HTTP, ASP.NET Core, Timer and Service Bus extensions (https://learn.microsoft.com/azure/azure-functions/dotnet-isolated-process-guide).
// SDK verification gate: an invented isolated-worker project runs from its own Program.cs under the local Functions host,
// without Docker, Azure Functions Core Tools or Azurite.
// Full verification requires the .NET SDK; direct optional runs report unavailable tooling explicitly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFunctionsHost } from '../../lib/functions-host.mjs';
import { createServiceBusEmulatorBus } from '../../lib/message-bus.mjs';
import { makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = fileURLToPath(new URL('../../../bin/paqvilo.mjs', import.meta.url));
const app = path.join(here, 'App/bin/Release/net10.0');
const overrides = path.join(here, 'Overrides/bin/Release/net10.0/Contoso.Orders.Overrides.dll');
const NAME = 'Azure Functions worker gate';

const dotnet = spawnSync('dotnet', ['--version'], { encoding: 'utf8' });
const skip =
  dotnet.status === 0 || process.env.PAQ_TEST_REQUIRE_SDK_GATES === '1'
    ? false
    : 'dotnet is not installed: Azure Functions worker gate skipped';

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// Waits for an observed state; the runner's --test-timeout is the hang guard.
async function until(read) {
  for (;;) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The host as its command starts it. */
function command(t, args = [], env = {}) {
  const child = spawn(process.execPath, [cli, 'mirage', 'functions-host', '--app', app, '--port', '0', ...args], {
    env: { ...process.env, ...env },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  const run = { child, out: '', err: '' };
  child.stdout.on('data', (chunk) => (run.out += chunk));
  child.stderr.on('data', (chunk) => (run.err += chunk));
  run.exited = new Promise((resolve) => child.once('close', resolve));
  run.ready = async () => {
    const found = await until(() => /ready at (\S+)/.exec(run.out) ?? (child.exitCode !== null && [null, null]));
    assert.ok(found[1], run.err);
    return found[1];
  };
  return run;
}

const drained = async (origin) => (await fetch(origin + '/admin/drain', { method: 'POST' })).json();
const workerOf = async (origin) => (await (await fetch(origin + '/admin/host/status')).json()).processId;

// The runtime owns the queues, the organization, its identities and the network policy of the service.
const IDENTITY = '33333333-3333-4333-8333-333333333333';
const SHARED = {
  providers: {
    azureEndpoints: { key: 'development', storage: false },
    messaging: {
      local: {
        kind: 'local-queue',
        queues: { cleanup: {}, poison: { maxDeliveryCount: 2 }, scoped: {} },
        topics: { orders: { subscriptions: { billing: { filters: [{ to: 'billing' }] }, inspect: {} } } },
      },
    },
  },
  dataverse: { managedIdentities: [{ clientId: IDENTITY, displayName: 'Orders', roles: ['Basic User'] }] },
  service: { stdin: 'pipe', outbound: 'loopback-only', managedIdentity: true },
};

/** A started runtime with the host as its companion. → { origin, url, runtime (its process ID), stop } */
async function companion(t, { service = {}, dataverse = {}, ...settings } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-functions-gate-'));
  const project = path.join(directory, 'mirage.project.yml');
  await fs.writeFile(
    project,
    JSON.stringify({
      version: 2,
      runtime: { kind: 'dataverse-api' },
      dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false }, ...dataverse },
      watch: false,
      companionServices: [
        {
          name: 'functions',
          command: [process.execPath, cli, 'mirage', 'functions-host', '--app', app],
          port: 0,
          admin: false,
          captureStderr: true,
          rewriteFrom: ['https://functions.example.test/'],
          ...service,
        },
      ],
      ...settings,
    }),
  );
  const run = (action) => {
    const args = [cli, 'mirage', action, '--project', project, '--port', '0', '--json'];
    return spawnSync(process.execPath, args, { cwd: directory, encoding: 'utf8', windowsHide: true });
  };
  let stopped = false;
  const stop = ({ killed = false } = {}) => {
    if (stopped) return;
    stopped = true;
    const result = run('stop');
    if (!killed) assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  t.after(async () => {
    stop({ killed: true });
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const result = run('start');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const started = JSON.parse(result.stdout);
  assert.equal(started.runtime.startupPreset.companionServices, 'ready');
  const { config } = await (await fetch(started.url + '/_sim/api/state')).json();
  const origin = config.pluginOutbound.rewrites[0].to.replace(/\/$/, '');
  return { origin, url: started.url, runtime: started.pid, stop };
}

test(NAME, { skip }, async (t) => {
  for (const project of ['App', 'Overrides']) {
    const build = spawnSync(
      'dotnet',
      ['build', path.join(here, project), '-c', 'Release', '-nologo', '--disable-build-servers'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    assert.equal(build.status, 0, `dotnet build ${project} failed:\n${(build.stdout + build.stderr).slice(-4000)}`);
  }

  for (const style of ['hostbuilder', 'application'])
    await t.test(`${style}: an HTTP request runs the bus functions and drain reports idle`, async (t) => {
      const errors = [];
      const host = await startFunctionsHost({
        app,
        env: { ...process.env, ORDERS_STYLE: style },
        filters: { 'orders/billing': 'billing' },
        log: (level, text) => level === 'error' && errors.push(text),
      });
      t.after(() => host.close());
      assert.deepEqual(
        host.functions.filter((fn) => fn.error),
        [],
      );
      const call = (method, at, body) => fetch(host.origin + at, { method, body });
      const read = async () => (await call('GET', '/api/log')).json();
      const drain = async () => {
        const response = await call('POST', '/admin/drain');
        const state = await response.json();
        assert.deepEqual([response.status, state.idle], [200, true]);
        return state;
      };

      const accepted = await call('POST', '/api/orders/7', '{"quantity":3}');
      assert.deepEqual([accepted.status, await accepted.text()], [202, 'accepted 3']);
      assert.deepEqual([accepted.headers.get('x-order'), accepted.headers.get('set-cookie')], ['7', 'order=7; path=/']);
      assert.equal((await call('POST', '/api/orders/8?to=other', '{"quantity":4}')).status, 202);
      await drain();
      const first = await read();
      assert.deepEqual(first.Entries.toSorted(), [
        'billing:{"Id":"7","Quantity":3}:order-7:1',
        'inspect:order-7:billing:invented-correlation:submitted:north:3:',
        'inspect:order-8:other:invented-correlation:submitted:north:3:',
      ]);
      assert.equal(first.Greeting, 'from local settings');
      assert.ok(first.Invocations >= 5, 'the project middleware runs');

      assert.equal((await call('POST', '/admin/functions/Cleanup')).status, 202);
      await drain();
      assert.deepEqual((await read()).Entries.slice(3), [
        'timer',
        'audit:cleanup requested:1',
        'audit:cleanup requested:2',
      ]);

      assert.equal((await call('POST', '/api/poison')).status, 204);
      const { entities } = await drain();
      assert.equal(entities.find(({ name }) => name === 'poison/$deadletterqueue').waiting, 1);
      assert.equal((await read()).Entries.filter((entry) => entry === 'poison:p1').length, 10);

      assert.equal((await call('GET', '/api/fail')).status, 500);
      assert.ok(errors.includes('Failed Fail: invented failure'));
      if (style === 'application') {
        const echo = await call('PUT', '/api/echo/a/b?q=1', 'x');
        assert.equal(echo.status, 201);
        assert.deepEqual(await echo.json(), {
          method: 'PUT',
          rest: 'a/b',
          query: '?q=1',
          host: new URL(host.origin).host,
          path: '/api/echo/a/b',
        });
      }
    });

  await t.test('a service override replaces one registration and an interval runs a timer', async (t) => {
    const run = command(t, ['--services', overrides, '--timer', 'Cleanup=100ms']);
    const origin = await run.ready();
    const log = await until(async () => {
      const value = await (await fetch(origin + '/api/log')).json();
      return value.Entries.filter((entry) => entry === 'timer').length >= 2 && value;
    });
    assert.equal(log.Today, '2001-02-03');
  });

  await t.test('a failing Program.cs ends the command with its own error', async (t) => {
    const run = command(t, [], { ORDERS_STYLE: 'broken' });
    assert.equal(await run.exited, 1);
    assert.match(run.err, /System\.InvalidOperationException: invented configuration error/);
  });

  // Windows has no signal to send: kill() ends the process there.
  if (process.platform !== 'win32')
    await t.test('a second interrupt lets the stop finish', async (t) => {
      const temporary = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-functions-gate-'));
      const run = command(t, [], { TMPDIR: temporary });
      t.after(() => fs.rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
      await run.ready();
      run.child.kill('SIGINT');
      run.child.kill('SIGINT');
      assert.equal(await run.exited, 0, run.err);
      assert.deepEqual(
        (await fs.readdir(temporary)).filter((name) => name.startsWith('paqvilo-functions-')),
        [],
      );
    });

  await t.test('the worker ends when its host is killed', async (t) => {
    const run = command(t);
    const { processId } = await (await fetch((await run.ready()) + '/admin/host/status')).json();
    assert.ok(alive(processId));
    run.child.kill('SIGKILL');
    await until(() => !alive(processId));
  });

  await t.test('a project whose .NET version is missing runs on a later one, and the log says so', async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-functions-gate-'));
    let host;
    // The host first: its worker runs in the folder.
    t.after(async () => {
      try {
        await host?.close();
      } finally {
        await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    });
    await fs.cp(app, directory, { recursive: true });
    const file = path.join(directory, 'Contoso.Orders.runtimeconfig.json');
    const config = JSON.parse(await fs.readFile(file, 'utf8'));
    delete config.runtimeOptions.rollForward; // what a project has that does not ask for it
    await fs.writeFile(file, JSON.stringify(config));
    const env = { ...process.env };
    delete env.DOTNET_ROLL_FORWARD;
    const warnings = [];
    host = await startFunctionsHost({
      app: directory,
      env,
      log: (level, text) => level === 'warn' && warnings.push(text),
    });
    assert.equal((await fetch(host.origin + '/api/log')).status, 200);
    const runtimes = spawnSync('dotnet', ['--list-runtimes'], { encoding: 'utf8' }).stdout;
    const installed =
      /^Microsoft\.NETCore\.App 10\./m.test(runtimes) && /^Microsoft\.AspNetCore\.App 10\./m.test(runtimes);
    assert.equal(
      warnings.filter((text) => /which is not installed\. It runs on 1[1-9]\./.test(text)).length,
      installed ? 0 : 1,
    );
  });

  await t.test('Mirage runs the host as a companion and leaves no process behind', async (t) => {
    const { origin, stop } = await companion(t);
    const worker = await workerOf(origin);
    try {
      assert.equal((await fetch(origin + '/api/orders/1', { method: 'POST', body: '{"quantity":1}' })).status, 202);
      assert.equal((await drained(origin)).idle, true);
    } finally {
      stop();
    }
    await until(() => !alive(worker));
  });

  await t.test("beside Mirage's Azure endpoints the functions share the runtime's queues and topics", async (t) => {
    const { origin, url, runtime, stop } = await companion(t, SHARED);
    const worker = await workerOf(origin);
    const read = async () => (await (await fetch(origin + '/api/log')).json()).Entries;

    // The SDK sender of a function, through the declared filter, to a trigger with one message and one with a batch.
    assert.equal((await fetch(origin + '/api/orders/7', { method: 'POST', body: '{"quantity":3}' })).status, 202);
    assert.equal((await drained(origin)).idle, true);
    assert.deepEqual((await read()).toSorted(), [
      'billing:{"Id":"7","Quantity":3}:order-7:1',
      'inspect:order-7:billing:invented-correlation:submitted:north:3:',
    ]);
    // Another client of the same endpoint, whose message a function settles itself.
    const status = await (await fetch(url + '/_sim/api/status')).json();
    const bus = createServiceBusEmulatorBus({
      settings: {
        connectionString: 'env:CONTOSO_BUS',
        amqpPort: Number(new URL(status.providers.azureEndpoints.serviceBus.endpoint).port),
      },
      env: {
        // The public development key of the Service Bus emulator, which the project selects.
        CONTOSO_BUS:
          'Endpoint=sb://127.0.0.1;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;',
      },
    });
    t.after(() => bus.close());
    await bus.send('cleanup', { from: 'another client' });
    // An output binding to the same queue, and a function that always fails.
    assert.equal((await fetch(origin + '/admin/functions/Cleanup', { method: 'POST' })).status, 202);
    assert.equal((await fetch(origin + '/api/poison', { method: 'POST' })).status, 204);
    assert.equal((await drained(origin)).idle, true);
    const later = (await read()).slice(2).toSorted();
    assert.deepEqual(later, [
      'audit:cleanup requested:1',
      'audit:cleanup requested:2',
      'audit:{"from":"another client"}:1',
      'audit:{"from":"another client"}:2',
      'poison:p1',
      'poison:p1',
      'timer',
    ]);
    const [dead] = await bus.receive('poison/$deadletterqueue', { waitMs: 5000 });
    assert.equal(dead.deliveryCount, 3, 'two failed deliveries, then this one from the dead-letter queue');

    const reach = await (await fetch(origin + '/api/reach')).json();
    assert.equal(reach.WhoAmI, 200);
    assert.match(reach.External, /loopback only .*contoso\.example\.test/);

    // A program that a function starts keeps the outbound guard, but not the hook that ends the worker with its host.
    const child = await (await fetch(origin + '/api/child')).json();
    assert.equal(child.ExitCode, 5);
    const hooks = child.Hooks.split(path.delimiter).map((file) => path.basename(file));
    assert.equal(hooks.length, 1, child.Hooks);
    assert.doesNotMatch(hooks[0], /functions/i);

    // The end of the first invocation's scope does not close the client of the second.
    for (let count = 0; count < 2; count++)
      assert.equal((await fetch(origin + '/api/scoped', { method: 'POST' })).status, 204);

    // A killed runtime can stop nothing: the host sees the end of its input and ends its worker.
    process.kill(runtime, 'SIGKILL');
    await until(() => !alive(worker));
    await until(() =>
      fetch(origin + '/admin/host/status').then(
        () => false,
        () => true,
      ),
    );
    stop({ killed: true });
  });
});
