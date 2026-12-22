// @test-kind contract: a command whose output has no reader any more ends without a stack trace, and a server cleans up
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { endOnLostReader, onShutdownSignals, TERMINATION_FALLBACK } from '../lense/signal-forwarding.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { withProcessSlot } from '../mirage/test/process-slots.mjs';
import { createFixture } from './fixture.mjs';

const file = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const cli = file('bin/paqvilo.mjs');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));

function catalogue(t) {
  const fixture = createFixture();
  ownedFixture(t).remove(fixture.cleanup);
  const config = fixture.file('catalogue.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      sourceRoot: fixture.dir,
      sites: { sample: { source: '.', environments: { local: 'http://127.0.0.1:8787' }, mirage: { port: 0 } } },
    }),
  );
  return { directory: fixture.dir, target: ['--config', config, '--site', 'sample'] };
}

/** Runs one program; without a reader its output pipe is closed before it can write to it. */
const run = (t, args, { cwd, reader }) =>
  withProcessSlot(async () => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    ownedFixture(t).add(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text));
    if (reader) child.stdout.resume();
    else child.stdout.destroy();
    const [status, signal] = await once(child, 'close');
    return { status, signal, stderr };
  });

test('every command family ends with its own exit status and no stack trace when nobody reads its output', async (t) => {
  const { directory: cwd, target } = catalogue(t);
  const commands = [
    [cli, '--help'],
    [cli, 'init', '--help'],
    [cli, 'doctor', '--setup', '--json'],
    [cli, 'dataverse', '--help'],
    [cli, 'lense', 'list', '--json', ...target.slice(0, 2)],
    [cli, 'analyze', '--json', '--fail-on', 'none', ...target],
    [cli, 'mirage', '--help'],
    [cli, 'mirage', 'inspect', ...target],
    [cli, 'mirage', 'preflight', '--json', ...target],
    [cli, 'mirage', 'preflight', '--json', '--bogus'],
    [cli, 'mirage', 'bootstrap-report', '--json', ...target],
    [cli, 'mirage', 'liquid-inventory', '--json', ...target],
    [file('mirage/verify-storage.mjs'), '--help'],
    [file('lense/commands/demo.mjs'), '--help'],
    [file('lense/commands/init.mjs'), '--help'],
  ];
  await Promise.all(
    commands.map(async (args) => {
      const label = args.slice(1, 4).join(' ');
      const [read, unread] = await Promise.all([true, false].map((reader) => run(t, args, { cwd, reader })));
      assert.equal(unread.status, read.status, `${label}: ${unread.stderr}`);
      assert.doesNotMatch(unread.stderr, /EPIPE|Unhandled|^\s+at /m, label);
    }),
  );
});

test('a served runtime without a reader shuts down and removes its discovery file', async (t) => {
  const { directory: cwd, target } = catalogue(t);
  const served = await run(t, [cli, 'mirage', 'serve', '--port', '0', ...target], { cwd, reader: false });
  assert.deepEqual([served.status, served.signal], [0, null], served.stderr);
  assert.doesNotMatch(served.stderr, /EPIPE|Unhandled|^\s+at /m);
  assert.match(served.stderr, /"phase":"ready"|runtime-startup/);
  const records = fs.readdirSync(`${cwd}/.paqvilo/simulator`).filter((name) => name.startsWith('session-'));
  assert.deepEqual(records, []);
});

function source() {
  return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
}
const lost = (code = 'EPIPE') => Object.assign(new Error(`write ${code}`), { code });

test('a command that waits for a shutdown signal gets one, once; another output error stays an error', () => {
  const owner = source();
  const signals = [];
  owner.on('SIGTERM', (signal) => signals.push(signal));
  endOnLostReader(owner);
  endOnLostReader(owner);
  owner.stderr.emit('error', lost());
  assert.deepEqual(signals, [], 'a lost error stream alone stops nothing');
  owner.stdout.emit('error', lost());
  owner.stdout.emit('error', lost('EOF'));
  assert.deepEqual(signals, ['SIGTERM']);
  assert.throws(() => owner.stdout.emit('error', lost('ENOSPC')), /ENOSPC/);
});

test('a command that only listens for Ctrl+C is interrupted, and a fallback listener is no owner', () => {
  const watching = source();
  const signals = [];
  watching.once('SIGINT', (signal) => signals.push(signal));
  watching.on(
    'SIGTERM',
    Object.assign(() => signals.push('fallback'), { [TERMINATION_FALLBACK]: true }),
  );
  endOnLostReader(watching);
  watching.stdout.emit('error', lost());
  assert.deepEqual(signals, ['SIGINT']);
});

test('after a closed terminal a failed write does not end the cleanup', () => {
  const owner = source();
  const signals = [];
  endOnLostReader(owner);
  onShutdownSignals((signal) => signals.push(signal), { source: owner, platform: 'linux' });
  owner.emit('SIGHUP', 'SIGHUP');
  owner.stdout.emit('error', lost('EIO'));
  owner.stderr.emit('error', lost('EIO'));
  assert.deepEqual(signals, ['SIGHUP']);
});
