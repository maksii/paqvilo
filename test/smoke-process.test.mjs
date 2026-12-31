// @test-kind tooling: the child-process guard and runners of the smoke scripts, with invented children and checks
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertSmokeProcess, childEnd, runSmokeProcess } from '../scripts/smoke-process.mjs';

test('consumer bootstrap timeout reports the spawn cause and captured output', () => {
  const result = spawnSync(process.execPath, ['-e', "console.log('preparing'); setInterval(() => {}, 1000)"], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 500,
  });
  assert.equal(result.error?.code, 'ETIMEDOUT');
  assert.throws(
    () => assertSmokeProcess(result, 'Installed consumer bootstrap failed'),
    (error) => /ETIMEDOUT/.test(error.message) && /status=null/.test(error.message) && /signal=/.test(error.message),
  );
  assert.throws(
    () => assertSmokeProcess({ status: 1, stdout: 'preparing', stderr: 'failure' }, 'bootstrap'),
    /preparing\nfailure/,
  );
  assert.doesNotThrow(() => assertSmokeProcess({ status: 0 }, 'success'));
});

test('a smoke child that runs beside others reports what a blocking one reports', async () => {
  const run = (script, options) => runSmokeProcess(process.execPath, ['-e', script], options);
  const passed = await run("console.log('out'); console.error('err')");
  assert.deepEqual(passed, { status: 0, signal: null, stdout: 'out\n', stderr: 'err\n' });
  assert.doesNotThrow(() => assertSmokeProcess(passed, 'success'));
  const failed = await run("console.log('preparing'); console.error('failure'); process.exit(3)");
  assert.equal(failed.status, 3);
  assert.throws(
    () => assertSmokeProcess(failed, 'bootstrap'),
    /^Error: bootstrap: status=3, signal=none\npreparing\n\nfailure\n$/,
  );
  const environment = await run('console.log(process.env.INVENTED, process.cwd())', {
    cwd: path.dirname(process.execPath),
    env: { ...process.env, INVENTED: 'given' },
  });
  assert.equal(environment.stdout, `given ${path.dirname(process.execPath)}\n`);
  // The guard ends a child that never returns and reports the cause with what the child printed until then.
  const hung = await run("console.log('preparing'); setInterval(() => {}, 1000)", { timeout: 2000 });
  assert.equal(hung.error?.code, 'ETIMEDOUT');
  assert.equal(hung.status, null);
  assert.throws(
    () => assertSmokeProcess(hung, 'Installed consumer bootstrap failed'),
    (error) => /ETIMEDOUT/.test(error.message) && /status=null/.test(error.message),
  );
  const missing = await runSmokeProcess(path.join(path.dirname(process.execPath), 'no-such-command'), []);
  assert.equal(missing.error?.code, 'ENOENT');
  assert.throws(() => assertSmokeProcess(missing, 'start'), /start: status=null, signal=none, error=ENOENT/);
});

/** A child script that leaves a process behind with the child's own output open, writes that process's PID to
 * `record`, prints the value of the expression `said` and ends with status 3. The process left behind ends itself after ten minutes. */
const leavesProcess = (record, said) => `
  const { spawn } = require('node:child_process');
  const left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], {
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
    windowsHide: true,
  });
  left.unref();
  require('node:fs').writeFileSync(${JSON.stringify(record)}, String(left.pid));
  console.log(${said});
  process.exitCode = 3;
`;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Ends the process whose PID a leavesProcess child recorded, when the test ends. */
function endLeftProcess(t, record) {
  t.after(() => {
    try {
      process.kill(Number(fs.readFileSync(record, 'utf8')));
    } catch {
      // Not started, or already gone.
    }
    fs.rmSync(path.dirname(record), { recursive: true, force: true });
  });
}

test('a smoke child that leaves a process holding its output is reported at its own exit', async (t) => {
  const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-smoke-left-')), 'pid');
  endLeftProcess(t, record);
  const result = await runSmokeProcess(process.execPath, ['-e', leavesProcess(record, "'child done'")]);
  const left = Number(fs.readFileSync(record, 'utf8'));
  assert.ok(alive(left), 'the answer did not wait for the process the child left behind');
  assert.deepEqual(result, { status: 3, signal: null, stdout: 'child done\n', stderr: '' });
  assert.throws(
    () => assertSmokeProcess(result, 'bootstrap'),
    /^Error: bootstrap: status=3, signal=none\nchild done\n/,
  );
});

test('the hang guard ends the wait for output that is held after the child has exited', async (t) => {
  const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-smoke-held-')), 'pid');
  endLeftProcess(t, record);
  // The output never counts as quiet here, so only the guard can end the wait. A host that takes longer than the
  // guard to start the child reports the guard itself, which is as true an answer.
  const result = await runSmokeProcess(process.execPath, ['-e', leavesProcess(record, "'child done'")], {
    timeout: 3000,
    quiet: 3_600_000,
  });
  if (result.error) assert.equal(result.error.code, 'ETIMEDOUT');
  else assert.deepEqual(result, { status: 3, signal: null, stdout: 'child done\n', stderr: '' });
  if (fs.existsSync(record)) assert.ok(alive(Number(fs.readFileSync(record, 'utf8'))), 'the wait ended first');
});

test('the end of a child is its close, or its exit once the output it left open is quiet', async (t) => {
  const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-smoke-end-')), 'pid');
  endLeftProcess(t, record);
  const start = (script) =>
    spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const closed = start("console.log('x'.repeat(200000)); process.exitCode = 4");
  let read = 0;
  closed.stdout.on('data', (chunk) => (read += chunk.length));
  assert.deepEqual(await childEnd(closed), { status: 4, signal: null });
  assert.equal(read, 200001, 'everything the child wrote was read before its end was reported');

  // Output larger than a pipe holds, written before the exit: all of it is read though the pipe never closes.
  const held = start(leavesProcess(record, "'y'.repeat(300000)"));
  let text = '';
  held.stdout.setEncoding('utf8').on('data', (chunk) => (text += chunk));
  assert.deepEqual(await childEnd(held, { quiet: 200 }), { status: 3, signal: null, held: true });
  assert.equal(text.length, 300001);
  assert.ok(held.stdout.destroyed && held.stderr.destroyed, 'this side of the held output is closed');

  const missing = spawn(path.join(path.dirname(process.execPath), 'no-such-command'), [], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const failed = await childEnd(missing);
  assert.equal(failed.error?.code, 'ENOENT');
});

test('consumer template checks run side by side, print in template order and report every failure', async (t) => {
  const { smokeConsumerTemplates } = await import('../scripts/package-smoke.mjs');
  const printed = [];
  t.mock.method(console, 'log', (text) => printed.push(text));
  const templates = [['a'], ['b'], ['c']];
  const started = [];
  const ends = new Map();
  const check = ({ options: [name], work }) =>
    new Promise((resolve, reject) => {
      started.push(`${work}/${name}`);
      ends.set(name, { resolve, reject });
    });
  const run = smokeConsumerTemplates({ work: 'work' }, check, templates);
  assert.deepEqual(started, ['work/a', 'work/b', 'work/c'], 'every check starts before any has ended');
  ends.get('c').resolve(['c unit', 'c browser']);
  ends.get('a').resolve(['a unit', 'a browser']);
  ends.get('b').resolve(['b unit', 'b browser']);
  await run;
  assert.deepEqual(printed, ['a unit', 'a browser', 'b unit', 'b browser', 'c unit', 'c browser']);

  // A failed check does not end the others: their output is printed, then the failure is thrown as it is.
  printed.length = 0;
  const one = smokeConsumerTemplates({ work: 'work' }, check, templates);
  ends.get('b').reject(new Error('Repeat consumer bootstrap rewrote its lockfile'));
  ends.get('a').resolve(['a unit']);
  ends.get('c').resolve(['c unit']);
  await assert.rejects(one, /^Error: Repeat consumer bootstrap rewrote its lockfile$/);
  assert.deepEqual(printed, ['a unit', 'c unit']);
  const several = smokeConsumerTemplates({ work: 'work' }, check, templates);
  ends.get('a').reject(new Error('first failure'));
  ends.get('b').resolve([]);
  ends.get('c').reject(new Error('second failure'));
  await assert.rejects(
    several,
    (error) =>
      error instanceof AggregateError &&
      error.message === 'first failure\nsecond failure' &&
      error.errors.length === 2 &&
      error.cause === error.errors[0],
  );
});
