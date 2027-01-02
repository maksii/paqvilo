// @test-kind contract: mirage stop --port exits 0 only when no toolkit runtime is left on that port
// The commands run in this process against runtime doubles (test/helpers/mirage-in-process.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { runtimeLeftOnPort } from '../lense/mirage-stop-port.mjs';
import { workspace, alive, stopped } from './helpers/mirage-in-process.mjs';

test('a stop with --port fails and names the runtime that its other options do not select', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'catalogue', 'sites.json');
  await work.writeCatalogue(config);
  const started = await work.start(['--config', config, '--port', '0']);
  const port = new URL(started.url).port;
  const other = path.join(work.alternate, 'portal');
  const stop = (...args) => work.run(['mirage', 'stop', '--config', config, '--json', ...args]);

  const refused = await stop('--source', other, '--port', port);
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  const report = JSON.parse(refused.stdout);
  assert.deepEqual(report.stopped, []);
  assert.deepEqual(
    report.errors.map((item) => item.code),
    ['MIRAGE_STOP_PORT_IN_USE'],
  );
  const [{ message }] = report.errors;
  assert.ok(message.includes(`http://127.0.0.1:${port}`), message);
  assert.ok(message.includes(path.join(work.defaults, 'portal')), message);
  assert.ok(report.message.includes(message));
  await alive(started);
  assert.deepEqual(work.host.kills, []);

  // Without --port nothing is said about a runtime outside the selection but that it runs.
  assert.equal((await stop('--source', other)).status, 0);
  await alive(started);
  const done = await stop('--port', port);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(JSON.parse(done.stdout).stopped.length, 1);
  await stopped(started);
});

test('a port of another program is none of the toolkit runtimes, an unrecorded Mirage is', async (t) => {
  const server = createServer((request, response) => response.writeHead(404).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const facts = { recorded: [], alive: () => true, stopCommand: () => 'unused' };
  assert.equal(await runtimeLeftOnPort(port, facts), null);
  assert.equal(await runtimeLeftOnPort(undefined, facts), null);
  assert.equal(await runtimeLeftOnPort('0', facts), null);
  const identify = async () => ({
    state: 'mirage',
    identity: { instance: { pid: 4242 }, sources: { folder: 'invented-export' } },
  });
  const left = await runtimeLeftOnPort(port, { ...facts, identify });
  assert.match(left, new RegExp(`pid 4242 at http://127\\.0\\.0\\.1:${port} .*invented-export`));
});

test('a stale record is no runtime on the port once another program answers there', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'catalogue', 'sites.json');
  await work.writeCatalogue(config);
  const started = await work.start(['--config', config, '--port', '0']);
  const port = new URL(started.url).port;
  // The runtime ended without its record being removed, and its PID and its port went to other programs.
  await work.host.runtime(started.pid).reusePid();
  const server = createServer((request, response) => response.writeHead(404).end());
  server.listen(Number(port), '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  for (const extra of [[], ['--source', path.join(work.alternate, 'portal')]]) {
    const result = await work.run(['mirage', 'stop', '--config', config, '--json', ...extra, '--port', port]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).errors, []);
  }
});

test('a record counts only while the port is silent or answers as a Mirage does', async () => {
  const entry = { pid: 4242, url: 'http://127.0.0.1:4810', sourceDir: 'invented-export' };
  const facts = { recorded: [entry], alive: () => true, stopCommand: () => 'the stop command' };
  const left = (answer) => runtimeLeftOnPort(4810, { ...facts, identify: async () => answer });
  assert.equal(await left({ state: 'no-answer', detail: 'ECONNREFUSED' }), null);
  assert.equal(await left({ state: 'not-mirage', detail: 'HTTP 404' }), null);
  assert.equal(await left({ state: 'not-mirage', detail: 'not JSON' }), null);
  for (const answer of [
    { state: 'no-answer', detail: 'TimeoutError' },
    { state: 'not-mirage', detail: 'HTTP 503', perhapsMirage: true },
    { state: 'not-mirage', detail: 'HTTP 403', perhapsMirage: true },
  ])
    assert.match(await left(answer), /pid 4242 .* still runs from invented-export .*the stop command/);
});
