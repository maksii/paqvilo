// @test-kind contract: mirage stop --timeout returns with exit status 2 and names the runtime that still runs, without ending it, against runtime doubles in this process.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { miragePaths, stopOwnedSessions } from '../lense/commands/mirage.mjs';
import { workspace, alive, stopped } from './helpers/mirage-in-process.mjs';

async function started(t) {
  const work = await workspace(t);
  const config = path.join(work.cwd, 'paqvilo.config.yml');
  await work.writeCatalogue(config);
  const session = await work.start(['--port', '0']);
  return { work, session, runtime: work.host.runtime(session.pid) };
}

const timedOut = async ({ work, session }, result) => {
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.deepEqual(report.stopped, []);
  assert.deepEqual(
    report.remaining.map(({ pid, timedOut }) => ({ pid, timedOut })),
    [{ pid: session.pid, timedOut: true }],
  );
  const [error] = report.errors;
  assert.equal(error.code, 'MIRAGE_STOP_TIMEOUT');
  assert.equal(error.pid, session.pid);
  for (const part of [
    `pid ${session.pid}`,
    session.url,
    '1 s (--timeout)',
    'was not ended',
    'Next: run the stop again',
  ])
    assert.ok(error.message.includes(part), `${part}: ${error.message}`);
  assert.deepEqual(work.host.kills, [], 'no signal was sent');
  assert.equal(work.host.alive(session.pid), true);
};

test('a stop with --timeout returns for a runtime that does not answer and leaves it running', async (t) => {
  const fixture = await started(t);
  const { work, session, runtime } = fixture;
  const hung = runtime.hold('/_sim/api/state');
  await timedOut(fixture, await work.run(['mirage', 'stop', '--timeout', '1', '--json']));
  const text = await work.run(['mirage', 'stop', '--timeout', '1']);
  assert.equal(text.status, 2, text.stdout + text.stderr);
  assert.match(text.stdout, /^No toolkit-owned Mirage session was stopped for first and /);
  assert.match(text.stdout, /1 session\(s\) did not stop within --timeout and were not ended\./);
  assert.match(text.stdout, new RegExp(`^ {2}Mirage pid ${session.pid} at .+ did not stop within 1 s .+ Next: `, 'm'));
  // Its records were kept: the runtime answers again and a later stop ends it.
  hung.release();
  await alive(session);
  const later = await work.run(['mirage', 'stop', '--timeout', '30', '--json']);
  assert.equal(later.status, 0, later.stdout + later.stderr);
  assert.deepEqual(
    JSON.parse(later.stdout).stopped.map((item) => item.pid),
    [session.pid],
  );
  await stopped(session);
});

test('a timeout during the ownership check after a refused shutdown prevents SIGTERM', async (t) => {
  const fixture = await started(t);
  const { work, runtime } = fixture;
  let refused = false;
  runtime.respond = (request, _response, send) => {
    if (request.method !== 'POST') return false;
    refused = true;
    send(503);
    return true;
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = work.host.identityOf;
  let checking;
  work.host.identityOf = async (pid, options) => {
    if (refused) {
      refused = false;
      checking = options.signal;
      t.mock.timers.tick(1000);
    }
    return read(pid, options);
  };
  const result = await work.run(['mirage', 'stop', '--timeout', '1', '--json']);
  t.mock.timers.reset();
  await timedOut(fixture, result);
  assert.equal(checking.aborted, true);
});

test('cancelling during the final ownership check prevents SIGKILL', async (t) => {
  const { work, session, runtime } = await started(t);
  const cancel = new AbortController();
  runtime.refuseShutdown();
  runtime.ignore('SIGTERM');
  const report = await stopOwnedSessions({
    paths: miragePaths({ stateDir: path.join(work.cwd, '.paqvilo') }),
    pids: [session.pid],
    deadline: 0,
    signal: cancel.signal,
    alive: work.host.alive,
    kill: work.host.kill,
    identityOf: async (pid) => {
      if (work.host.kills.length) cancel.abort();
      return work.host.identityOf(pid);
    },
  });
  assert.deepEqual(work.host.kills, [[session.pid, 'SIGTERM']]);
  assert.deepEqual(
    report.remaining.map((item) => item.pid),
    [session.pid],
  );
  await alive(session);
});

test('a stop with --timeout returns for a runtime that accepted its shutdown and does not exit', async (t) => {
  const fixture = await started(t);
  const { work, runtime } = fixture;
  let accepted = 0;
  runtime.respond = (request, _response, send) => {
    if (request.method !== 'POST') return false;
    accepted++;
    send(202);
    return true;
  };
  await timedOut(fixture, await work.run(['mirage', 'stop', '--timeout', '1', '--json']));
  assert.equal(accepted, 1, 'the runtime accepted the shutdown');
});

test('--timeout is a whole number of seconds that only stop accepts', async (t) => {
  const { work, session } = await started(t);
  for (const value of ['0', '1.5', 'soon', '3601', '-1']) {
    const result = await work.run(['mirage', 'stop', `--timeout=${value}`]);
    assert.equal(result.status, 1, value);
    assert.match(result.stderr, /--timeout must be an integer from 1 to 3600 seconds\./, value);
  }
  for (const action of ['status', 'start']) {
    const result = await work.run(['mirage', action, '--timeout', '5']);
    assert.equal(result.status, 1, action);
    assert.match(result.stderr, new RegExp(`--timeout is not supported by mirage ${action}`));
  }
  await alive(session);
});
