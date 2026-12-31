// @test-kind contract: a program the launcher starts gets the Node options of the paqvilo process, except those that act on one process.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { programNodeOptions } from '../lense/program-node-options.mjs';
import { boundedCommand } from './helpers/bounded-command.mjs';

test('preloads and limits reach the program; inspector and watch options stay with the launcher', () => {
  const kept = ['--import', './hook.mjs', '-r', './hook.cjs', '--max-old-space-size=512', '--use-system-ca'];
  assert.deepEqual(programNodeOptions(kept), kept);
  assert.deepEqual(
    programNodeOptions([
      '--inspect',
      '--import',
      './hook.mjs',
      '--inspect-port',
      '9230',
      '--inspect-brk=127.0.0.1:0',
      '--debug-port=9231',
      '--watch',
      '--watch-path=./src',
      '--watch-path',
      './lib',
      '--no-warnings',
    ]),
    ['--import', './hook.mjs', '--no-warnings'],
  );
});

// NODE_DEBUG=child_process prints the --import argument, including the word "preloaded". Only a complete record
// emitted by the hook counts. Diagnostics can include environment values and the inspector URL, so never log stderr.
// `mirage demo` is a program the launcher starts in a process of its own (it owns the runtime it starts); most commands
// run in the launcher's process (test/launcher-in-process.test.mjs).
async function inspectLauncher(t, debug = false) {
  const preload =
    'data:text/javascript,' +
    encodeURIComponent(`
    import { basename } from 'node:path';
    const entry = basename(process.argv[1]);
    process.stderr.write('preloaded:' + JSON.stringify({ pid: process.pid, ppid: process.ppid, entry }) + '\\n');
  `);
  const result = await boundedCommand(
    t,
    process.execPath,
    [
      '--inspect=127.0.0.1:0',
      '--import',
      preload,
      path.join(import.meta.dirname, '../bin/paqvilo.mjs'),
      'mirage',
      'demo',
      '--help',
    ],
    debug ? { env: { NODE_DEBUG: 'child_process' } } : {},
  );
  assert.equal(result.status, 0);
  assert.equal(result.stderr.match(/Debugger listening/g)?.length, 1, 'only the launcher opens an inspector');
  assert.ok(!result.stderr.includes('address already in use'), 'the inspector port stays with the launcher');
  assert.match(result.stdout, /mirage demo/);
  const lines = result.stderr.split(/\r?\n/);
  if (debug)
    assert.ok(
      lines.some((line) => line.includes('data:text/javascript,') && line.includes('preloaded')),
      'Node echoed the preload option',
    );
  const records = lines
    .filter((line) => line.startsWith('preloaded:'))
    .map((line) => JSON.parse(line.slice('preloaded:'.length)));
  assert.equal(records.length, 2, 'the preload runs exactly once in each process');
  const [launcher, program] = records;
  assert.deepEqual([launcher.entry, program.entry], ['paqvilo.mjs', 'demo.mjs']);
  assert.equal(launcher.ppid, process.pid);
  assert.equal(program.ppid, launcher.pid);
  assert.notEqual(program.pid, launcher.pid);
}

test('an inspected launcher opens one inspector and leaves the output of the program intact', (t) =>
  inspectLauncher(t));
test('child process diagnostics that echo the preload still report exactly two executions', (t) =>
  inspectLauncher(t, true));
