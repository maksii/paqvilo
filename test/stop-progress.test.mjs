// @test-kind contract: a stop that takes longer says on stderr what it waits for, and how a second or third Ctrl+C ends it.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { announceStoppingRuntimes, announceWaiting, stopNotice } from '../lense/stop-progress.mjs';
import { holdShutdownSignals, registerRuntimeShutdown } from '../mirage/lib/runtime-shutdown.mjs';
import { makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';

const until = async (condition) => {
  while (!condition()) await delay(1);
};

test('the notice names every pending kind with its count over all portals', () => {
  assert.equal(
    stopNotice([
      { requests: 0, jobs: 2, saves: 1, pluginHosts: 1 },
      { requests: 1, jobs: 3, companions: 2, devServers: 1 },
    ]),
    'stopping: waiting for 1 request, 5 background jobs, 1 save, 2 companion services, 1 dev server, 1 plug-in host.',
  );
  assert.equal(stopNotice([{ jobs: 0 }]), 'stopping: waiting for the last connections and files to close.');
});

test('quick work says nothing, long work is announced after the delay and repeated', async () => {
  const lines = [];
  const write = (line) => lines.push(line);
  assert.equal(await announceWaiting(Promise.resolve('done'), () => 'early', { write, delayMs: 20 }), 'done');
  await delay(40);
  assert.deepEqual(lines, []);

  const { promise, resolve } = Promise.withResolvers();
  let round = 0;
  const waiting = announceWaiting(promise, () => `round ${++round}`, { write, delayMs: 1, repeatMs: 1 });
  await until(() => lines.length >= 3);
  resolve();
  await waiting;
  const said = lines.length;
  await delay(20);
  assert.equal(lines.length, said, 'nothing is said once the work has ended');
  assert.deepEqual(lines.slice(0, 3), ['round 1', 'round 2', 'round 3']);
});

test('counts that cannot be read do not disturb the stop', async () => {
  const lines = [];
  const failing = () => {
    throw new Error('unreadable');
  };
  const options = { write: (line) => lines.push(line), delayMs: 1, repeatMs: 1 };
  assert.equal(await announceWaiting(delay(30, 'done'), failing, options), 'done');
  assert.deepEqual(lines, []);
});

test('a stopping command repeats what each runtime last wrote to its log', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-stop-notice-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const log = path.join(directory, 'startup.log');
  const older = stopNotice([{ jobs: 9 }]);
  const latest = stopNotice([{ jobs: 4, saves: 1 }], 'Press Ctrl+C again to end it now.');
  await fs.writeFile(log, `${'x'.repeat(100_000)}\n${older}\n${latest}\n{"type":"other"}\n`);

  const lines = [];
  const { promise, resolve } = Promise.withResolvers();
  const running = () => [{ pid: 11, log }, { pid: 12, log: path.join(directory, 'missing.log') }, { pid: 13 }];
  const stopped = announceStoppingRuntimes(promise, running, {
    hint: 'Press Ctrl+C to end it without waiting.',
    write: (line) => lines.push(line),
    delayMs: 1,
  });
  await until(() => lines.length);
  resolve();
  await stopped;
  assert.deepEqual(lines[0].split('\n'), [
    'mirage   pid 11 is still stopping: waiting for 4 background jobs, 1 save.',
    'mirage   pid 12 is still stopping.',
    'mirage   pid 13 is still stopping.',
    '         Press Ctrl+C to end it without waiting.',
  ]);
});

function stoppingRuntime(options = {}) {
  const written = { stderr: [], stdout: [] };
  const stream = (name) => ({ write: (text) => written[name].push(text), on() {} });
  const owner = Object.assign(new EventEmitter(), { stderr: stream('stderr'), stdout: stream('stdout') });
  const exits = [];
  const exit = (code) => exits.push(code);
  const { promise, resolve: closed } = Promise.withResolvers();
  const register = (extra = {}) =>
    registerRuntimeShutdown({
      owner,
      input: null,
      discovery: path.join(os.tmpdir(), 'paqvilo-no-such-discovery.json'),
      close: () => promise,
      pending: () => [{ jobs: 2 }],
      notice: { delayMs: 1, repeatMs: 1 },
      exit,
      ...options,
      ...extra,
    });
  const says = (text) => until(() => written.stderr.includes(`stopping: waiting for 2 background jobs.${text}\n`));
  return { owner, exits, exit, closed, register, says, written };
}

test('the notice counts down to the signal that ends the runtime, on stderr only', async () => {
  const { owner, exits, register, says, written } = stoppingRuntime();
  register();
  owner.emit('SIGINT');
  await says(' Press Ctrl+C twice to end it now.');
  owner.emit('SIGINT');
  await says(' Press Ctrl+C again to end it now.');
  assert.deepEqual(exits, []);
  owner.emit('SIGINT');
  assert.deepEqual(exits, [130]);
  assert.deepEqual(written.stdout, []);
});

test('a signal that arrived while the runtime started counts as the first one', async () => {
  const { owner, exits, exit, register, says } = stoppingRuntime();
  const held = holdShutdownSignals({ owner, exit });
  owner.emit('SIGINT');
  register({ held });
  await says(' Press Ctrl+C twice to end it now.');
  owner.emit('SIGINT');
  owner.emit('SIGINT');
  assert.deepEqual(exits, [130]);
});

test('a stop that no Ctrl+C asked for names the work alone', async () => {
  const { closed, register, says, written } = stoppingRuntime();
  const { stop } = register();
  const stopped = stop();
  await says('');
  closed();
  await stopped;
  assert.doesNotMatch(written.stderr.join(''), /Ctrl/);
});
