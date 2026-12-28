// @test-kind contract: status and a further stop know a runtime that is already shutting down, a silent runtime does not hold up the others, and the file of a runtime that is gone does not stand for another program
//
// The commands run in this process against runtime doubles (test/helpers/mirage-in-process.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { discoveries, miragePaths, stopOwnedSessions, updateOwnedSessions } from '../lense/commands/mirage.mjs';
import { announceStoppingRuntimes } from '../lense/stop-progress.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { tempDir } from './fixture.mjs';
import { workspace, stopped } from './helpers/mirage-in-process.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

const CLOSING = { error: { code: 'SimulatorClosing', message: 'The local runtime is shutting down.' } };

async function startedSite(t) {
  const work = await workspace(t);
  const config = path.join(work.directory, 'stopping', 'paqvilo.config.yml');
  await work.writeCatalogue(config);
  const started = await work.start(['--config', config, '--site', 'first', '--port', '0']);
  const command = (action, ...rest) => work.run(['mirage', action, '--config', config, '--site', 'first', ...rest]);
  const discovery = path.join(path.dirname(config), '.paqvilo', 'simulator', `session-${started.pid}.json`);
  return { work, runtime: work.host.runtime(started.pid), command, discovery };
}

// Ends `runtime` by itself once the stop has looked at its process after `ready()`.
function endsWhilePolled(work, runtime, ready) {
  const { alive } = work.host;
  let polls = 0;
  work.host.alive = (pid) => {
    if (pid === runtime.pid && ready() && ++polls === 3) runtime.end({ code: 0, graceful: true });
    return alive(pid);
  };
}

async function listedAsStopping(command, probe) {
  const [session] = JSON.parse((await command('status', '--json')).stdout).sessions;
  assert.deepEqual([session.stopping, session.ready, session.probe], [true, false, probe]);
  assert.match((await command('status')).stdout, /^stopping /m);
}

test('a portal that answers that it is closing is listed as stopping and waited for by a further stop', async (t) => {
  const { work, runtime, command } = await startedSite(t);
  let asked = 0;
  runtime.respond = (_request, _response, send) => {
    asked += 1;
    send(503, CLOSING);
    return true;
  };
  await listedAsStopping(command, 'refused');
  asked = 0;
  endsWhilePolled(work, runtime, () => asked > 0);
  const stop = await command('stop', '--json');
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  assert.deepEqual(work.host.kills, [], 'its running work is not cut off');
  assert.equal(JSON.parse(stop.stdout).stopped[0].graceful, true);
});

test('a runtime that closed its listener first is known by the mark in its record', async (t) => {
  const { work, runtime, command, discovery } = await startedSite(t);
  await fs.writeFile(discovery, JSON.stringify({ ...runtime.record, stopping: true }));
  let refused = 0;
  runtime.respond = (request) => {
    refused += 1;
    request.socket.destroy();
    return true;
  };
  await listedAsStopping(command, 'no-answer');
  refused = 0;
  endsWhilePolled(work, runtime, () => refused > 0);
  const stop = await command('stop', '--json');
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  assert.deepEqual(work.host.kills, []);
  assert.equal(JSON.parse(stop.stdout).stopped[0].graceful, true);
});

test('any other refusal still ends the runtime with a signal', async (t) => {
  const { work, runtime, command } = await startedSite(t);
  runtime.refuseShutdown();
  const stop = await command('stop', '--json');
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  assert.deepEqual(work.host.kills, [[runtime.pid, 'SIGTERM']]);
  assert.equal(JSON.parse(stop.stdout).stopped[0].graceful, false);
});

test(
  'a runtime that does not answer does not hold up the stop of the others',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const work = await workspace(t);
    const config = path.join(work.directory, 'silent', 'paqvilo.config.yml');
    await work.writeCatalogue(config, { all: true });
    await work.start(['--config', config, '--port', '0']);
    const { ownershipFile } = miragePaths({ stateDir: path.join(path.dirname(config), '.paqvilo') });
    const recorded = JSON.parse(await fs.readFile(ownershipFile, 'utf8')).sessions;
    const [silent, healthy] = recorded.map(({ pid }) => work.host.runtime(pid));
    const held = silent.hold('/_sim/api/state');
    const stopping = work.run(['mirage', 'stop', '--config', config, '--json']);
    await held.asked;
    while (healthy.running) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(silent.running, true);
    await stopped(healthy);
    held.release();
    const stop = await stopping;
    assert.equal(stop.status, 0, stop.stdout + stop.stderr);
    assert.deepEqual(work.host.kills, []);
    assert.deepEqual(
      JSON.parse(stop.stdout).stopped.map(({ pid }) => pid),
      [silent.pid, healthy.pid],
      'the report keeps the order of the records',
    );
  },
);

test('an interrupted stop signals the runtime that has not answered and no other', async (t) => {
  const stateDir = await tempDir('paqvilo-silent-stop-');
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const running = new Set([424251, 424252]);
  const interrupted = new AbortController();
  const signals = [];
  const serve = async (respond) => {
    const server = http.createServer(respond);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    ownedFixture(t).add(() => {
      server.closeAllConnections();
      server.close();
    });
    return `http://127.0.0.1:${server.address().port}`;
  };
  const silent = await serve(() => {});
  const answering = await serve((request, response) => {
    if (request.method !== 'POST') return response.end(JSON.stringify({ csrf: 'invented-csrf' }));
    response.writeHead(202).end();
    interrupted.abort(new Error('stop interrupted'));
    // It finishes its work a moment after the interrupt.
    setImmediate(() => running.delete(424252));
  });
  const paths = miragePaths({ stateDir });
  const processIdentity = 'invented identity';
  await updateOwnedSessions(paths, () => [
    { pid: 424251, processIdentity, url: silent, ready: true },
    { pid: 424252, processIdentity, url: answering, ready: true },
  ]);
  const report = await stopOwnedSessions({
    paths,
    pids: [424251, 424252],
    identityOf: () => processIdentity,
    alive: (pid) => running.has(pid),
    kill: (pid, name) => {
      signals.push([pid, name]);
      running.delete(pid);
    },
    interrupt: interrupted.signal,
  });
  assert.deepEqual(signals, [[424251, 'SIGTERM']]);
  assert.deepEqual(
    report.stopped.map(({ pid, graceful }) => [pid, graceful]),
    [
      [424251, false],
      [424252, true],
    ],
  );
});

test('the waiting stop names the runtime that has not answered', async () => {
  const lines = [];
  let finish;
  const work = new Promise((resolve) => (finish = resolve));
  await announceStoppingRuntimes(work, () => [{ pid: 4711, unanswered: true }, { pid: 4712 }], {
    hint: 'Press Ctrl+C to end it without waiting.',
    delayMs: 0,
    write: (line) => finish(lines.push(line)),
  });
  assert.deepEqual(lines[0].split('\n'), [
    'mirage   pid 4711 has not answered the request to stop.',
    'mirage   pid 4712 is still stopping.',
    '         Press Ctrl+C to end it without waiting.',
  ]);
});

test('the file of a runtime that is gone is removed although another program has its PID', async (t) => {
  const discoveryRoot = await tempDir('paqvilo-reused-pid-');
  t.after(() => fs.rm(discoveryRoot, { recursive: true, force: true }));
  const other = spawn(process.execPath, ['-e', "process.stdin.on('end', () => {}).resume()"], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  await once(other, 'spawn');
  t.after(async () => {
    other.stdin.end();
    await once(other, 'exit');
  });
  const busy = net.createServer((socket) => socket.on('error', () => {}));
  busy.listen(0, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  const free = net.createServer();
  free.listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address();
  await new Promise((resolve) => free.close(resolve));

  const file = path.join(discoveryRoot, `session-${other.pid}.json`);
  const listed = async (url, startedAt, options) => {
    const running = { startedAt };
    await fs.writeFile(file, JSON.stringify({ pid: other.pid, url, sourceDir: discoveryRoot, running }));
    const sessions = await discoveries({ discoveryRoot }, { probe: false, ...options });
    const kept = await fs.access(file).then(
      () => true,
      () => false,
    );
    assert.equal(sessions.length === 1, kept);
    return kept;
  };
  const old = '2020-01-01T00:00:00.000Z';
  const silent = `http://127.0.0.1:${port}`;
  assert.equal(await listed(`http://127.0.0.1:${busy.address().port}`, old), true, 'something listens there');
  assert.equal(await listed(silent, old, { owned: async () => true }), true, 'the process is known to be the runtime');
  assert.equal(await listed(silent, new Date(Date.now() + 1000).toISOString()), true, 'the process is not younger');
  assert.equal(await listed(silent, old), false, 'the program started after the runtime');
  assert.equal(other.exitCode, null, 'the program is left alone');
});
