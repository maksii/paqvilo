// @test-kind contract: Paqvilo's own rule: the output of a program it runs ends with the program, not with a process that holds the pipes
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { releaseOutputAtExit } from '../lense/child-output.mjs';

const MARK = 'invented:end';
// Writes `text` and exits with `code` while a program it started holds both output pipes; stderr names that program.
const program = (text, code = 0) => `
  const { spawn } = require('node:child_process');
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true });
  holder.unref();
  process.stderr.write(String(holder.pid));
  process.stdout.write(${text}, () => process.exit(${code}));`;

/** Runs the program as execFile does and answers once execFile has: `held` says whether the pipes were still held then. */
async function run(t, text, { code, ...options } = {}) {
  let holder = 0;
  t.after(() => holder && process.kill(holder));
  const answer = Promise.withResolvers();
  const child = execFile(process.execPath, ['-e', program(text, code)], (error, stdout) =>
    answer.resolve({ code: error?.code ?? 0, stdout }),
  );
  child.stderr.on('data', (pid) => (holder = Number(pid)));
  assert.equal(releaseOutputAtExit(child, options), child);
  const { stdout, ...end } = await answer.promise;
  assert.ok(process.kill(holder, 0), 'another process still holds the pipes');
  return { ...end, stdout };
}

test('execFile answers when the program has exited, with its whole output', async (t) => {
  // More than a pipe holds, so that the last part is read after the exit.
  const text = `'x'.repeat(300000) + '\\n${MARK}\\n'`;
  const marked = await run(t, text, { endMark: MARK });
  assert.equal(marked.code, 0);
  assert.equal(marked.stdout, 'x'.repeat(300000) + `\n${MARK}\n`);
  assert.deepEqual(await run(t, `'answer'`), { code: 0, stdout: 'answer' }, 'a program that prints no mark');
});

test('a program that ends without its mark is answered too, and the mark is missing', async (t) => {
  assert.deepEqual(await run(t, `'half'`, { endMark: MARK }), { code: 0, stdout: 'half' });
  assert.deepEqual(await run(t, `'failed'`, { code: 3, endMark: MARK }), { code: 3, stdout: 'failed' });
});

test('close follows the exit of a spawned program, and output that nobody holds ends as before', async (t) => {
  const held = releaseOutputAtExit(spawn(process.execPath, ['-e', program(`'answer'`)]));
  let holder = 0;
  t.after(() => holder && process.kill(holder));
  held.stderr.on('data', (pid) => (holder = Number(pid)));
  held.stdout.resume();
  assert.deepEqual(await once(held, 'close'), [0, null]);
  assert.ok(process.kill(holder, 0));

  const free = releaseOutputAtExit(spawn(process.execPath, ['-e', `process.stdout.write('answer')`]));
  let text = '';
  free.stdout.setEncoding('utf8').on('data', (part) => (text += part));
  await once(free.stdout, 'end');
  assert.equal(text, 'answer');
  const missing = releaseOutputAtExit(spawn(path.join(import.meta.dirname, 'no-such-program')));
  const [error] = await once(missing, 'error');
  assert.equal(error.code, 'ENOENT');
});
