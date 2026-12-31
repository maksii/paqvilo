// @test-kind tooling: the held-output fixture ends a holder that a program leaves after the cleanup of its test, so a test that failed while its program still ran does not leave a file that never ends
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { isAlive } from '../../lense/process-identity.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { heldOutput } from './support/held-output.mjs';

// A program of a test that still runs when the test ends, as a stand-in does whose caller failed an assertion: it leaves
// the holder of its output when it is told to. Its argument is the file holder.json of the test.
const LATE = `
const { code, owner } = require(process.argv[1]);
process.stdin.once('data', () => {
  const holder = require('node:child_process').spawn(process.execPath, ['-e', code, owner, process.argv[1]],
    { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true });
  holder.unref();
  process.stdout.write('holder ' + holder.pid + '\\n');
  process.stdin.destroy();
});
process.stdout.write('ready\\n');
`;

test('a holder that a program leaves after the cleanup of its test ends by itself', async (t) => {
  let late,
    output = '';
  await t.test('a test that ends while its program still runs', async (inner) => {
    const { dir } = await heldOutput(inner);
    late = spawn(process.execPath, ['-e', LATE, path.join(dir, 'holder.json')], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    });
    late.stdout.setEncoding('utf8').on('data', (text) => (output += text));
    await once(late.stdout, 'data');
  });
  // Whatever happens below, neither the program nor its holder outlives this test.
  ownedFixture(t).add(() => {
    const holder = Number(/holder (\d+)/.exec(output)?.[1]);
    if (holder && isAlive(holder)) process.kill(holder);
    late.kill();
  });
  // The cleanup of the inner test has run. The holder has the output of the program, which this process reads: it ends
  // when the holder has ended, and nothing but the holder itself ends it now.
  const ended = once(late.stdout, 'end');
  late.stdin.write('leave the holder\n');
  await ended;
  assert.match(output, /^ready\nholder \d+\n$/);
});
