// @test-kind contract: a stop closes the runtime once, cleans up its discovery file and reports the right exit status
import { makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerRuntimeShutdown } from '../mirage/lib/runtime-shutdown.mjs';

test('detached runtime survives stdin EOF and explicit stop closes once and removes owned discovery', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-shutdown-contract-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const discovery = path.join(directory, 'owned.json');
  await fs.writeFile(discovery, '{}');
  const owner = new EventEmitter();
  const input = new EventEmitter();
  let closes = 0;
  const exits = [];
  const shutdown = registerRuntimeShutdown({
    owner,
    input,
    discovery,
    close: async () => {
      closes++;
    },
    exit: (code) => exits.push(code),
  });
  input.emit('end');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closes, 0, 'EOF is normal for a detached runtime');
  assert.deepEqual(exits, []);
  assert.equal(await fs.readFile(discovery, 'utf8'), '{}');
  input.emit('data', 'stop\n');
  await shutdown.stop();
  await shutdown.stop();
  assert.equal(closes, 1);
  assert.deepEqual(exits, [0]);
  await assert.rejects(fs.stat(discovery), { code: 'ENOENT' });
  assert.equal(owner.listenerCount('SIGINT'), 0);
  assert.equal(owner.listenerCount('SIGTERM'), 0);
  assert.equal(input.listenerCount('data'), 0);
});

test('a stop marks the record of the runtime before it closes and never writes one that is gone', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-shutdown-mark-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const discovery = path.join(directory, 'owned.json');
  const stopped = async (close) => {
    const shutdown = registerRuntimeShutdown({ owner: new EventEmitter(), input: null, discovery, close });
    await shutdown.stop();
    assert.deepEqual(await fs.readdir(directory), []);
  };
  await fs.writeFile(discovery, JSON.stringify({ pid: 4711, url: 'http://127.0.0.1:9' }));
  let whileClosing;
  await stopped(async () => (whileClosing = JSON.parse(await fs.readFile(discovery, 'utf8'))));
  assert.deepEqual(whileClosing, { pid: 4711, url: 'http://127.0.0.1:9', stopping: true });
  await stopped(async () => assert.deepEqual(await fs.readdir(directory), []));
});

// @test-kind contract: closing the terminal of a runtime, and Ctrl+Break on Windows, stop it as Ctrl+C does
for (const signal of ['SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])])
  test(`a runtime closes and removes its discovery file on ${signal}`, async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-shutdown-signal-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const discovery = path.join(directory, 'owned.json');
    await fs.writeFile(discovery, '{}');
    const owner = new EventEmitter();
    const { promise: exited, resolve } = Promise.withResolvers();
    let closes = 0;
    registerRuntimeShutdown({ owner, discovery, close: async () => void closes++, exit: resolve });
    assert.equal(owner.emit(signal, signal), true, 'without a listener the system ends the process at once');
    assert.deepEqual([await exited, closes], [0, 1]);
    await assert.rejects(fs.stat(discovery), { code: 'ENOENT' });
  });

// @test-kind security: the discovery record holds the runtime's token, so nobody else may read it, also while it stops
test(
  'the discovery record of a stopping runtime stays private to its owner',
  { skip: process.platform === 'win32' && 'Windows keeps the access of a file in its folder, not in a mode' },
  async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-shutdown-private-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const discovery = path.join(directory, 'owned.json');
    await fs.writeFile(discovery, JSON.stringify({ token: 'invented' }), { mode: 0o600 });
    const owner = new EventEmitter();
    const { promise: exited, resolve } = Promise.withResolvers();
    let seen;
    const close = async () => {
      seen = {
        record: JSON.parse(await fs.readFile(discovery, 'utf8')),
        mode: (await fs.stat(discovery)).mode & 0o777,
      };
    };
    registerRuntimeShutdown({ owner, discovery, close, exit: resolve });
    owner.emit('SIGTERM', 'SIGTERM');
    await exited;
    assert.deepEqual(seen, { record: { token: 'invented', stopping: true }, mode: 0o600 });
  },
);

const interruptedWhileExiting = `
import { registerRuntimeShutdown } from ${JSON.stringify(new URL('../mirage/lib/runtime-shutdown.mjs', import.meta.url).href)};
registerRuntimeShutdown({ close: async () => {}, discovery: process.argv[1], input: null });
// The launcher's copy of the Ctrl+C arrives after the runtime has closed, while the process exits.
process.on('exit', () => {
  process.kill(process.pid, 'SIGINT');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
});
setInterval(() => {}, 1000);
process.emit('SIGINT', 'SIGINT');
`;

// One Ctrl+C can reach the runtime twice; a clean stop must still report success.
test(
  'a repeated signal that arrives while the closed runtime exits does not change its exit status',
  { skip: process.platform === 'win32' && 'Windows has no signal that a process handles like a POSIX one' },
  async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-shutdown-exit-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const child = spawn(
      process.execPath,
      ['--input-type=module', '--eval', interruptedWhileExiting, path.join(directory, 'owned.json')],
      { stdio: 'inherit' },
    );
    assert.deepEqual(await once(child, 'close'), [0, null]);
  },
);
