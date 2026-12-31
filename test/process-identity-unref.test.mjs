// @test-kind contract: Paqvilo's own rule: a read of a start time that is wanted but not waited for (`unref`) neither keeps its process running nor leaves a program in the working directory of that process
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MODULE = JSON.stringify(new URL('../lense/process-identity.mjs', import.meta.url).href);
const WINDOWS = process.platform === 'win32' ? false : 'only Windows starts a program to read its own start time';

// A process of its own, which reports each program it starts (its folder, and whether it and its pipes keep the process
// running) before the module under test is loaded, and then does what `body` says.
const script = (body) => `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { execFile, spawnSync } = childProcess;
const say = (line) => process.stdout.write(JSON.stringify(line) + '\\n');
childProcess.execFile = function (file, args, options, ...rest) {
  const child = execFile.call(this, file, args, options, ...rest);
  setImmediate(() => say({ started: file, cwd: options.cwd ?? null, kept: [child, child.stdin, child.stdout, child.stderr].map((handle) => handle.hasRef?.() ?? handle._handle?.hasRef()) }));
  return child;
};
childProcess.spawnSync = function (file, ...rest) {
  say({ started: file, sync: true });
  return spawnSync.call(this, file, ...rest);
};
syncBuiltinESMExports();
const { processIdentity, processIdentityAsync } = await import(${MODULE});
${body}
`;

/** Runs `body` in a process whose working directory is a folder of this test; answers its lines, exit code and folder. */
async function run(t, body) {
  const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'paqvilo-identity-unref-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const child = spawn(process.execPath, ['--input-type=module', '-e', script(body)], {
    cwd: folder,
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
    signal: t.signal,
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (text) => (output += text));
  const [code] = await once(child, 'close');
  return {
    code,
    folder,
    lines: output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

test(
  'a process whose only pending work is the read of its own start time ends without waiting for it',
  { skip: WINDOWS },
  async (t) => {
    const { code, folder, lines } = await run(
      t,
      `void processIdentityAsync(process.pid, { unref: true }).then((identity) => say({ answered: identity }));`,
    );
    assert.equal(code, 0);
    // The program was started and nothing of it keeps the process: the process ended before the answer.
    assert.deepEqual(lines, [
      { started: 'powershell.exe', cwd: process.env.SystemRoot, kept: [false, false, false, false] },
    ]);
    // The program may still run: it does not run in the folder of the process, which goes at the first attempt.
    fs.rmSync(folder, { recursive: true });
    assert.equal(fs.existsSync(folder), false);
  },
);

test('a read that is waited for keeps the process and runs where the process runs', { skip: WINDOWS }, async (t) => {
  const { code, lines } = await run(
    t,
    `void processIdentityAsync(process.pid).then((identity) => say({ answered: typeof identity }));`,
  );
  assert.equal(code, 0);
  assert.deepEqual(lines, [
    { started: 'powershell.exe', cwd: null, kept: [true, true, true, true] },
    { answered: 'string' },
  ]);
});

test('the answer of a read that is not waited for is stored when the process lives long enough', async (t) => {
  const { code, lines } = await run(
    t,
    `const busy = setInterval(() => {}, 1000);
const identity = await processIdentityAsync(process.pid, { unref: true });
clearInterval(busy);
say({ answered: typeof identity, stored: [processIdentity(process.pid), await processIdentityAsync(process.pid)].map((later) => later === identity) });`,
  );
  assert.equal(code, 0);
  // No later read starts a program: Linux reads /proc and starts none at all.
  assert.deepEqual(
    lines.filter((line) => line.started).length,
    process.platform === 'linux' ? 0 : 1,
    JSON.stringify(lines),
  );
  assert.deepEqual(lines.at(-1), { answered: 'string', stored: [true, true] });
});
