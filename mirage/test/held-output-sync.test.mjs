// @test-kind contract: Paqvilo's own rule: a synchronous call of a runtime ends with the program it runs, not with a process that holds its output
// While spawnSync waits, its thread can end no CLR host that inherited the pipes, so such a call lasts as long as the host.
// Each call runs in a process of its own (support/held-sync-calls.mjs): one that waits blocks that process, not this test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { processIdentity } from '../../lense/process-identity.mjs';
import { CLR_SKIP, clrSdk } from './fixtures/clr-sdk.mjs';
import { heldOutput } from './support/held-output.mjs';

const CALLS = path.join(import.meta.dirname, 'support', 'held-sync-calls.mjs');
const WINDOWS = process.platform === 'win32' ? false : 'only Windows starts a program for it';

/** The answer of `call` and the programs it ran, after which each still has its holder and no temporary file is left. */
async function answerOf(t, call, { env = {}, ...held } = {}) {
  const { dir, holders, leaveHolder } = held.dir ? held : await heldOutput(t);
  const temporary = path.join(dir, 'temporary');
  await fs.mkdir(temporary);
  const { stdout } = await promisify(execFile)(process.execPath, [CALLS, call, dir, await leaveHolder()], {
    env: { ...process.env, TEMP: temporary, TMP: temporary, TMPDIR: temporary, ...env },
    signal: t.signal,
    windowsHide: true,
  });
  const { answer, programs } = JSON.parse(stdout);
  assert.deepEqual(
    (await fs.readdir(temporary)).filter((name) => name.startsWith('paqvilo-output-')),
    [],
  );
  return { answer, programs, held: (await holders()).length };
}

test('runSync gives the whole output, the input and the end of a program', async (t) => {
  const { answer, held } = await answerOf(t, 'output');
  assert.deepEqual(answer, {
    large: true,
    failed: [3, 'out\n', 'err\n'],
    echoed: 'given',
    ended: [null, 'ETIMEDOUT'],
  });
  assert.equal(held, 3, 'the one that was ended left no holder');
});

test('the synchronous Git reads', async (t) => {
  const held = await heldOutput(t);
  const checkout = path.join(held.dir, 'checkout');
  await fs.mkdir(checkout);
  await fs.writeFile(path.join(checkout, 'Home.webpage.yml'), 'adx_name: Home');
  const config = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(held.dir, 'no-config') };
  const git = (...args) => execFileSync('git', args, { cwd: checkout, env: { ...process.env, ...config } });
  git('init', '--quiet');
  git('add', '.');
  git('-c', 'user.name=Invented', '-c', 'user.email=invented@example.test', 'commit', '--quiet', '--message=invented');
  const { answer, programs, held: count } = await answerOf(t, 'git', { ...held, env: { PAQ_TEST_CHECKOUT: checkout } });
  assert.deepEqual(answer, { shown: 'adx_name: Home', preloaded: 'adx_name: Home', absent: false });
  assert.ok(programs.length >= 5 && programs.every((name) => name === 'git'));
  assert.equal(count, programs.length);
});

test('the start time of a process', { skip: WINDOWS }, async (t) => {
  const own = processIdentity(process.pid);
  assert.match(own, /^\d+$/);
  assert.deepEqual(await answerOf(t, 'identity'), { answer: own, programs: ['powershell'], held: 1 });
});

test('the key of the vault', { skip: WINDOWS }, async (t) => {
  assert.deepEqual(await answerOf(t, 'vault'), { answer: { invented: true }, programs: ['powershell'], held: 1 });
});

test('the certificate file of the Dataverse listener', { skip: WINDOWS }, async (t) => {
  assert.deepEqual(await answerOf(t, 'certificate'), {
    answer: true,
    programs: ['powershell', 'icacls', 'whoami', 'icacls'],
    held: 4,
  });
});

test('the SDK version and the end of a connector script build', async (t) => {
  assert.deepEqual(await answerOf(t, 'connectorSdk'), { answer: '10.0.100', programs: ['dotnet'], held: 1 });
  const windows = process.platform === 'win32';
  assert.deepEqual(await answerOf(t, 'connectorBuildEnd'), {
    answer: true,
    programs: windows ? ['taskkill'] : [],
    held: windows ? 1 : 0,
  });
});

test('the compilers of .NET hosts, Functions hooks and the outbound guard, and a package restore', async (t) => {
  const { answer, programs, held } = await answerOf(t, 'compilers');
  assert.match(answer.package, /The CLR host needs Invented\.Package 1\.0\.0/);
  for (const name of ['inputs', 'compat', 'guard', 'hook']) assert.match(answer[name], /invented compiler/, name);
  assert.deepEqual(programs, Array(5).fill('dotnet'));
  assert.equal(held, 5);
});

test('the compiler of the .NET Framework host', { skip: WINDOWS || CLR_SKIP }, async (t) => {
  const { answer, programs, held } = await answerOf(t, 'host', { env: { PAQ_TEST_XRM_SDK: clrSdk() } });
  assert.equal(answer, 'paqvilo-plugin-host.exe');
  assert.ok(programs.includes('csc'), programs.join());
  assert.equal(held, programs.length);
});
