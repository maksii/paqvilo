// @test-kind contract: Paqvilo's own rule: a start reads other processes with PowerShell, and neither that read nor the sweep of old CLR folders waits for a process that inherited PowerShell's output
// Windows gives a process that one thread starts the output pipes of a program another thread starts at the same moment.
// A CLR plug-in host got the pipes of the PowerShell that the sweep of old CLR folders runs: close() waited for the sweep,
// the sweep for the end of that output, and only a later step of close() ends the host. A stand-in powershell.exe forces
// that order: it runs the real one and, before it exits, starts a process that holds its output until the test ends it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import {
  endRecordedWindowsProcess,
  isAlive,
  listProcesses,
  lockHost,
  processIdentity,
  processIdentityAsync,
} from '../../lense/process-identity.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, compileClr } from './fixtures/clr-sdk.mjs';

const SKIP = process.platform === 'win32' ? CLR_SKIP : 'Windows starts PowerShell and shares the pipes';

// A holder ends with the process of this test at the latest.
const HOLDER = `setInterval(() => { try { process.kill(${process.pid}, 0); } catch { process.exit(); } }, 500);`;
const shellCode = `using System; using System.Diagnostics; using System.IO;
public static class Shell {
  static Process Start(string file, string arguments) {
    return Process.Start(new ProcessStartInfo(file, arguments) { UseShellExecute = false });
  }
  public static int Main() {
    // The arguments as they were given: all after the name of this program, which holds no space.
    var line = Environment.CommandLine;
    var shell = Start(Environment.GetEnvironmentVariable("PAQ_TEST_SHELL"), line.Substring(line.IndexOf(" -NoProfile")));
    shell.WaitForExit();
    var holder = Start(Environment.GetEnvironmentVariable("PAQ_TEST_NODE"), Environment.GetEnvironmentVariable("PAQ_TEST_HOLDER"));
    File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "holder-" + holder.Id), "");
    return shell.ExitCode;
  }
}`;

/** Puts the stand-in first on PATH. `holders()` are the processes that hold the output of a PowerShell that has exited. */
async function heldShell(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-held-output-'));
  const holders = async () =>
    (await fs.readdir(dir)).filter((name) => name.startsWith('holder-')).map((name) => Number(name.slice(7)));
  const ended = {
    PATH: process.env.PATH,
    PAQ_TEST_SHELL: undefined,
    PAQ_TEST_NODE: undefined,
    PAQ_TEST_HOLDER: undefined,
  };
  const owner = ownedFixture(t);
  // First, so that a runtime whose close still waits for the holders can close.
  owner.add(async () => {
    for (const [name, value] of Object.entries(ended))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    for (const pid of await holders()) if (isAlive(pid)) process.kill(pid);
  });
  owner.remove(() => removeFixtureDirectory(dir));
  const source = path.join(dir, 'Shell.cs');
  await fs.writeFile(source, shellCode);
  compileClr(source, path.join(dir, 'powershell.exe'), { target: 'exe' });
  // A program that runs while the test does. Its start time, and this process's own, are read before PATH changes.
  const other = spawn(process.execPath, ['-e', HOLDER], { stdio: 'ignore' });
  await once(other, 'spawn');
  owner.add(() => {
    other.kill();
  });
  const identity = processIdentity(other.pid);
  processIdentity(process.pid);
  Object.assign(process.env, {
    PATH: `${dir}${path.delimiter}${process.env.PATH}`,
    PAQ_TEST_SHELL: path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    PAQ_TEST_NODE: process.execPath,
    PAQ_TEST_HOLDER: `-e "${HOLDER}"`,
  });
  return { dir, holders, other, identity };
}

/** Every PowerShell so far has left a holder, and each still holds its output. */
async function assertHeld(holders, count) {
  const pids = await holders();
  assert.equal(pids.length, count, 'the stand-in ran');
  assert.ok(pids.every(isAlive), 'its output is still held');
}

test(
  'a read of processes answers when PowerShell has exited, whoever still holds its output',
  { skip: SKIP },
  async (t) => {
    const { holders, other, identity } = await heldShell(t);
    assert.match(identity, /^\d+$/);
    assert.equal(await processIdentityAsync(other.pid), identity);
    await assertHeld(holders, 1);
    assert.equal(await processIdentityAsync(2 ** 30), null, 'a process that does not run: the script fails');
    await assertHeld(holders, 2);
    const listed = await listProcesses();
    assert.ok(listed.some(({ pid }) => pid === process.pid) && listed.some(({ pid }) => pid === other.pid));
    assert.ok(listed.every(({ text }) => !text.startsWith('paqvilo:end')));
    await assertHeld(holders, 3);
    // Each answer of a script that ends a process, and the ones that end the script early.
    assert.equal(await endRecordedWindowsProcess(2 ** 30, identity), 'gone');
    assert.equal(await endRecordedWindowsProcess(other.pid, '1'), 'other');
    assert.equal(await endRecordedWindowsProcess(other.pid, identity), 'ended');
    await assertHeld(holders, 6);
  },
);

test(
  'the folder sweep of a start ends while another process holds its output, and the runtime closes',
  { skip: SKIP },
  async (t) => {
    const { dir, holders, other } = await heldShell(t);
    const project = path.join(dir, 'project'),
      cache = path.join(project, '.paqvilo/plugin-assemblies');
    await fs.mkdir(path.join(project, 'portal'), { recursive: true });
    await fs.writeFile(path.join(project, 'portal/website.yml'), 'adx_websiteid: fixture\nadx_name: Invented site');
    // What a killed runtime left, whose process number another program has now: only its start time tells.
    await fs.mkdir(path.join(cache, 'clr-pool-0000000a-AbCd12'), { recursive: true });
    const record = { host: lockHost(), pid: other.pid, identity: '1' };
    await fs.writeFile(path.join(cache, 'owner-0000000a.json'), JSON.stringify(record));

    const app = await createSimulator({ sourceDir: path.join(project, 'portal'), projectRoot: project, watch: false });
    ownedFixture(t).add(() => app.close());
    // The sweep has read the start time once the folder is gone.
    while ((await fs.readdir(cache)).length) await delay(20);
    await app.close();
    await assertHeld(holders, 1);
  },
);
