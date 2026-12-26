// @test-kind contract: a stage ends within its limit together with every process it started, detached ones included.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAlive } from '../../lense/process-identity.mjs';
import { runBoundedStage } from '../acceptance-api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

// The longest wait a test can need. The tests end their stages themselves, so it never decides a result.
const HANG_GUARD_MS = 600_000;
// Each process reports its PID over a connection that stays open as long as the process runs.
const STAGE = `
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
const [port, generations] = process.argv.slice(2).map(Number);
const socket = net.connect(port, '127.0.0.1', () => socket.write(String(process.pid)));
socket.on('error', () => process.exit(1));
if (generations > 1)
  spawn(process.execPath, [fileURLToPath(import.meta.url), port, generations - 1], { detached: true, stdio: 'ignore' });
`;

/** A program of two generations; the second leads its own process group, as a browser does. */
async function twoGenerations(t) {
  const fixture = ownedFixture(t);
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-stage-'));
  fixture.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const script = path.join(directory, 'stage.mjs');
  await fs.writeFile(script, STAGE);
  const running = [];
  const ready = Promise.withResolvers();
  const server = net.createServer((socket) => {
    const closed = new Promise((resolve) => socket.once('close', resolve));
    // A killed process can reset its connection.
    socket.on('error', () => {});
    socket.once('data', (data) => {
      running.push({ pid: Number(data), closed });
      if (running.length === 2) ready.resolve(running);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  fixture.add(() => {
    for (const { pid } of running) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    server.close();
  });
  const args = [script, String(server.address().port), '2'];
  return { directory, ready: ready.promise, command: process.execPath, args };
}

/** The system closes the connection of a process when the process ends; a survivor keeps the test waiting. */
const assertEnded = (processes) => Promise.all(processes.map(({ closed }) => closed));

test('at the time limit the program and its detached grandchild are ended', async (t) => {
  const { ready, command, args } = await twoGenerations(t);
  // The limit passes once both processes run, however long this host takes to start them.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const stage = runBoundedStage({ command, args, timeoutMs: HANG_GUARD_MS }).finally(() => {
    settled = true;
  });
  const processes = await Promise.race([ready, stage.then(() => assert.fail('the stage ended before its limit'))]);
  t.mock.timers.tick(HANG_GUARD_MS);
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(100);
  }
  const result = await stage;
  assert.equal(result.timedOut, true);
  assert.equal(result.ok, false);
  await assertEnded(processes);
});

test('an abort ends the whole tree and rejects with its reason', async (t) => {
  const { ready, command, args } = await twoGenerations(t);
  const controller = new AbortController();
  const stage = runBoundedStage({ command, args, timeoutMs: HANG_GUARD_MS, signal: controller.signal });
  const refused = assert.rejects(stage, { message: 'the run was cancelled' });
  const processes = await Promise.race([ready, refused.then(() => assert.fail('the stage ended before the abort'))]);
  controller.abort(new Error('the run was cancelled'));
  await refused;
  await assertEnded(processes);
});

test('the result tells how the program ended, and its output goes to the given file', async (t) => {
  const { directory } = await twoGenerations(t);
  const outputFile = path.join(directory, 'evidence', 'stage.log');
  const run = (code) =>
    runBoundedStage({
      command: process.execPath,
      args: ['-e', code],
      timeoutMs: HANG_GUARD_MS,
      env: { ...process.env, SAMPLE_STAGE: 'one' },
      outputFile,
    });
  const listeners = process.listenerCount('SIGINT');
  const passed = await run('console.log(process.env.SAMPLE_STAGE); console.error("two")');
  assert.deepEqual(
    { ...passed, durationMs: 0 },
    { ok: true, exitCode: 0, signal: null, timedOut: false, durationMs: 0 },
  );
  const failed = await run('console.log("three"); process.exitCode = 3');
  assert.equal(failed.ok, false);
  assert.equal(failed.exitCode, 3);
  assert.deepEqual((await fs.readFile(outputFile, 'utf8')).trim().split(/\r?\n/).sort(), ['one', 'three', 'two']);
  assert.equal(process.listenerCount('SIGINT'), listeners, 'no signal listener is left');
});

const INTERRUPTED_RUNNER = `
import { runBoundedStage } from ${JSON.stringify(new URL('../acceptance-api.mjs', import.meta.url).href)};
const stage = runBoundedStage({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], timeoutMs: ${HANG_GUARD_MS} });
process.emit('SIGHUP', 'SIGHUP');
await stage;
`;

// Windows cannot send a process the signal of a closed window, so the runner exits with that signal's status there.
test('a runner whose terminal closes ends the stage and then ends like any interrupted process', async () => {
  const runner = spawn(process.execPath, ['--input-type=module', '--eval', INTERRUPTED_RUNNER], { stdio: 'inherit' });
  assert.deepEqual(await once(runner, 'close'), process.platform === 'win32' ? [129, null] : [null, 'SIGHUP']);
});

test('a program that cannot start and unusable options are refused', async (t) => {
  const { directory } = await twoGenerations(t);
  await assert.rejects(
    runBoundedStage({ command: path.join(directory, 'missing-program'), timeoutMs: HANG_GUARD_MS }),
    /runBoundedStage\(options\) could not start .*missing-program/,
  );
  const command = process.execPath;
  const refused = [
    [undefined, /requires an options object/],
    [{ timeoutMs: 1 }, /requires options\.command/],
    [{ command }, /requires options\.timeoutMs/],
    [{ command, timeoutMs: 0 }, /requires options\.timeoutMs/],
    [{ command, timeoutMs: 2 ** 31 }, /requires options\.timeoutMs/],
    [{ command, timeoutMs: 1, args: '--version' }, /args must be an array/],
    [{ command, timeoutMs: 1, signal: {} }, /signal must be an AbortSignal/],
    [{ command, timeout: 1 }, /did you mean 'timeoutMs'/],
  ];
  for (const [options, message] of refused)
    await assert.rejects(runBoundedStage(options), { name: 'TypeError', message });
  const aborted = AbortSignal.abort(new Error('cancelled before the start'));
  await assert.rejects(runBoundedStage({ command, timeoutMs: 1, signal: aborted }), /cancelled before the start/);
});
