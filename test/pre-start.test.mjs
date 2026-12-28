// @test-kind contract: the preStart runner runs argument lists without a shell, once each, and ends an interrupted tree.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PRE_START_INTERRUPTED, preStartRunner } from '../lense/pre-start.mjs';
import { isAlive } from '../lense/process-identity.mjs';
import { preStartSetting } from '../mirage/lib/launch-settings.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';

async function fixture(t, options = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-pre-start-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  let logs = 0;
  const run = preStartRunner({ openLog: async () => path.join(directory, `${logs++}.log`), ...options });
  const file = path.join(directory, 'notes.txt');
  const node = (source) => ({ command: [process.execPath, '-e', source], cwd: directory });
  const notes = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  return { directory, run, node, notes, logs: () => logs };
}
const note = (text) => `require('fs').appendFileSync('notes.txt', ${JSON.stringify(text)});`;

test('commands run in order in their folder, a shared one once, and shell syntax stays an argument', async (t) => {
  const { run, node, notes, logs, directory } = await fixture(t);
  const shared = node(note('a'));
  const literal = {
    command: [process.execPath, '-e', "require('fs').appendFileSync('notes.txt', process.argv[1])", '$HOME;"%PATH%"'],
    cwd: directory,
  };
  assert.ok((await run([shared, literal])) > 0);
  await run([shared, node(note('b'))]);
  assert.equal(notes(), 'a$HOME;"%PATH%"b');
  assert.equal(logs(), 3);
});

test('a failure shows the output, stops the later commands and stays failed for another site', async (t) => {
  const { run, node, notes, directory } = await fixture(t);
  const failing = node("console.log('on stdout'); console.error('on stderr'); process.exitCode = 3");
  const expected = (error) => {
    assert.match(error.message, /mirage\.preStart command failed \(exit code 3\)/);
    assert.match(error.message, /--no-pre-start/);
    assert.match(error.message, /on stdout\non stderr$/);
    assert.deepEqual(error.writesFiles, [path.join(directory, '0.log')]);
    return true;
  };
  await assert.rejects(run([failing, node(note('late'))]), expected);
  await assert.rejects(run([failing]), expected);
  assert.equal(notes(), '');
  await assert.rejects(run([{ command: ['no-such-command-x'], cwd: directory }]), /could not start: .*ENOENT/);
});

test(
  'an interrupt ends the command and its children',
  { skip: process.platform === 'win32' && 'process groups are POSIX; Windows ends the wrapper tree with taskkill' },
  async (t) => {
    const source = Object.assign(new EventEmitter(), { stdin: null });
    const { run, node, notes } = await fixture(t, { source });
    const running = run([
      node(
        `const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
         require('fs').writeFileSync('notes.txt', process.pid + ' ' + child.pid + '.'); setInterval(() => {}, 1000);`,
      ),
      node(note('late')),
    ]);
    const outcome = assert.rejects(running, { code: PRE_START_INTERRUPTED });
    while (!notes().endsWith('.')) await delay(20);
    const pids = notes().slice(0, -1).split(' ').map(Number);
    source.emit('SIGINT');
    await outcome;
    while (pids.some((pid) => isAlive(pid))) await delay(20);
    assert.doesNotMatch(notes(), /late/);
    assert.equal(source.listenerCount('SIGINT'), 0);
  },
);

test('an interrupted command is stopped once it has exited, whatever still answers for its group', async (t) => {
  // On Linux a group answers signal 0 while an ended process that nobody collects is left in it. Which of its processes
  // still run is judged by the stop (code-app-dev-stop.mjs), so nothing here may wait for that answer.
  const probes = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    probes.push([pid, signal]);
    throw Object.assign(new Error('Invented end of the group'), { code: 'ESRCH' });
  });
  const source = Object.assign(new EventEmitter(), { stdin: null });
  const child = Object.assign(new EventEmitter(), { pid: 4321, connected: false });
  const stopped = [];
  const { run, directory } = await fixture(t, {
    platform: 'linux',
    source,
    spawnChild: () => {
      setImmediate(() => source.emit('SIGINT'));
      return child;
    },
    stop: async (given, ended) => {
      child.emit('exit', null, 'SIGTERM');
      stopped.push(given.pid, await ended);
    },
  });
  await assert.rejects(run([{ command: ['tool', 'a'], cwd: directory }]), { code: PRE_START_INTERRUPTED });
  assert.deepEqual(stopped, [4321, { code: null, signal: 'SIGTERM' }]);
  assert.deepEqual(probes, []);
});

test('on Windows the wrapper runs the command and is released when it reports the end', async (t) => {
  const sent = [];
  let options;
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    connected: true,
    disconnect: () => (child.connected = false),
    send: (message) => {
      sent.push(message);
      setImmediate(() => child.emit('message', { type: 'exit', code: 5, signal: null }));
    },
  });
  const { run, directory } = await fixture(t, {
    platform: 'win32',
    spawnChild: (file, args, given) => {
      options = { file, args, ...given };
      return child;
    },
  });
  await assert.rejects(run([{ command: ['tool.exe', 'a b'], cwd: directory }]), /exit code 5/);
  assert.equal(options.file, process.execPath);
  assert.match(options.args[0], /code-app-dev-wrapper\.mjs$/);
  assert.equal(options.shell, false);
  assert.equal(options.detached, true, 'the wrapper outlives a killed start, so it can end the command');
  assert.equal(options.stdio.at(-1), 'ipc');
  assert.deepEqual(sent, [{ command: ['tool.exe', 'a b'], verbatim: false, cwd: directory }]);
  assert.equal(child.connected, false);
});

test('preStart accepts lists of arguments only', () => {
  const base = path.resolve('site');
  assert.deepEqual(preStartSetting([['npm', 'run', 'build']], 'preStart', base), [
    { command: ['npm', 'run', 'build'], cwd: base },
  ]);
  assert.deepEqual(preStartSetting([], 'preStart', base), []);
  for (const value of ['npm run build', ['npm run build'], [[]], [['']], [['node', 1]], [['node', 'a\nb']]])
    assert.throws(() => preStartSetting(value, 'mirage.preStart', base), /^Error: mirage\.preStart/);
});
