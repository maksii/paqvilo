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

test(NAME, { skip }, async (t) => {
  for (const project of ['App', 'Overrides']) {
    const build = spawnSync('dotnet', ['build', path.join(here, project), '-c', 'Release', '-nologo'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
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

  await t.test('the worker ends when its host is killed', async (t) => {
    const run = command(t);
    const { processId } = await (await fetch((await run.ready()) + '/admin/host/status')).json();
    assert.ok(alive(processId));
    run.child.kill('SIGKILL');
    await until(() => !alive(processId));
  });

  await t.test('Mirage runs the host as a companion and leaves no process behind', async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-functions-gate-'));
    const project = path.join(directory, 'mirage.project.yml');
    await fs.writeFile(
      project,
      JSON.stringify({
        version: 2,
        runtime: { kind: 'dataverse-api' },
        dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false } },
        watch: false,
        companionServices: [
          {
            name: 'functions',
            command: [process.execPath, cli, 'mirage', 'functions-host', '--app', app],
            port: 0,
            admin: false,
            captureStderr: true,
            rewriteFrom: ['https://functions.example.test/'],
          },
        ],
      }),
    );
    const mirage = (action) => {
      const args = [cli, 'mirage', action, '--project', project, '--port', '0', '--json'];
      const result = spawnSync(process.execPath, args, { cwd: directory, encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    };
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const started = mirage('start');
    let worker;
    try {
      assert.equal(started.runtime.startupPreset.companionServices, 'ready');
      const { config } = await (await fetch(started.url + '/_sim/api/state')).json();
      const origin = config.pluginOutbound.rewrites[0].to.replace(/\/$/, '');
      worker = (await (await fetch(origin + '/admin/host/status')).json()).processId;
      assert.equal((await fetch(origin + '/api/orders/1', { method: 'POST', body: '{"quantity":1}' })).status, 202);
      assert.equal((await (await fetch(origin + '/admin/drain', { method: 'POST' })).json()).idle, true);
    } finally {
      mirage('stop');
    }
    await until(() => !alive(worker));
  });
});
