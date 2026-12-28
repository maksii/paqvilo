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

test('an inspected launcher opens one inspector and leaves the output of the program intact', async (t) => {
  const preload = 'data:text/javascript,process.stderr.write("preloaded\\n")';
  const result = await boundedCommand(t, process.execPath, [
    '--inspect=127.0.0.1:0',
    '--import',
    preload,
    path.join(import.meta.dirname, '../bin/paqvilo.mjs'),
    'mirage',
    'serve',
    '--help',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.match(/Debugger listening/g)?.length, 1, result.stderr);
  assert.equal(result.stderr.match(/preloaded/g)?.length, 2, 'the preload runs in both processes');
  assert.doesNotMatch(result.stderr, /address already in use/);
  assert.match(result.stdout, /mirage serve/);
});
