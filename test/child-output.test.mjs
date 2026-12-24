// @test-kind contract: Paqvilo's own rule: the output of a program it runs ends with the program, not with a process that holds the pipes
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { releaseOutputAtExit, runSync } from '../lense/child-output.mjs';
import { tempDirSync } from './fixture.mjs';

const MARK = 'invented:end';
/** Keeps this process busy: no event is handled for `ms`. */
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) === 'timed-out';
// Writes `text` and exits with `code` while a program it started holds both output pipes; stderr names that program.
const program = (text, code = 0) => `
  const { spawn } = require('node:child_process');
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true });
  holder.unref();
  process.stderr.write(String(holder.pid));
  process.stdout.write(${text}, () => process.exit(${code}));`;

/** Runs the program as execFile does and answers once execFile has: `held` says whether the pipes were still held then. */
async function run(t, text, { code, onData, ...options } = {}) {
  let holder = 0;
  t.after(() => holder && process.kill(holder));
  const answer = Promise.withResolvers();
  const limit = { maxBuffer: 64 * 1024 * 1024 };
  const child = execFile(process.execPath, ['-e', program(text, code)], limit, (error, stdout) =>
    answer.resolve({ code: error?.code ?? 0, stdout }),
  );
  if (onData) child.stdout.on('data', onData);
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

test('a large output is whole although this process is busy while the program ends', async (t) => {
  for (const size of [1 << 20, 20 << 20]) {
    let read = 0,
      busy = false;
    const onData = (part) => {
      read += part.length;
      // The program writes its last part and ends meanwhile.
      if (!busy && read >= size - 100_000) busy = block(1000);
    };
    const { code, stdout } = await run(t, `'x'.repeat(${size})`, { onData });
    assert.deepEqual([code, stdout.length, busy], [0, size, true]);
  }
});

test('what is still unread at the exit is read, however long this process is busy then', async (t) => {
  const server = net.createServer().listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const child = Object.assign(new EventEmitter(), { stdout: net.connect(server.address().port, '127.0.0.1') });
  // Either end can be ready first.
  const [[program]] = await Promise.all([once(server, 'connection'), once(child.stdout, 'ready')]);
  t.after(() => program.destroy());
  let read = 0;
  child.stdout.on('data', (part) => (read += part.length));
  releaseOutputAtExit(child);
  // The connection stays open, as a pipe that another process holds.
  program.write(Buffer.alloc(40_000));
  child.emit('exit', 0, null);
  assert.equal(read, 0);
  block(1000);
  await once(child.stdout, 'close');
  assert.equal(read, 40_000);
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

/** A folder of its own for the temporary files of this process. */
function temporaryFolder(t) {
  const dir = tempDirSync('paqvilo-child-output-');
  const before = ['TMPDIR', 'TEMP', 'TMP'].map((name) => [name, process.env[name]]);
  for (const [name] of before) process.env[name] = dir;
  t.after(() => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
// Prints its input and the names in its temporary folder.
const LIST = `process.stdout.write(require('node:fs').readFileSync(0, 'utf8') + JSON.stringify(require('node:fs').readdirSync(process.argv[1])))`;
const listed = (dir) => runSync(process.execPath, ['-e', LIST, dir], { encoding: 'utf8', input: 'given' });

test('the files of a synchronous call have no name while its program runs, so a kill leaves none', (t) => {
  assert.equal(listed(temporaryFolder(t)).stdout, 'given[]');
});

test('files that keep their name while they are open are removed after the synchronous call', (t) => {
  const dir = temporaryFolder(t);
  const refuse = () => {
    throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
  };
  const unlink = t.mock.method(fs, 'unlinkSync', refuse);
  const { status, stdout } = listed(dir);
  assert.deepEqual([status, JSON.parse(stdout.replace('given', '')).length], [0, 3]);
  assert.deepEqual(fs.readdirSync(dir), []);
  // Nor does a file that cannot be removed at all change the answer.
  const remove = t.mock.method(fs, 'rmSync', refuse);
  assert.match(listed(dir).stdout, /^given\[/);
  unlink.mock.restore();
  remove.mock.restore();
});
