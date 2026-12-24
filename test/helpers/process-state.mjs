import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { isAlive } from '../../lense/process-identity.mjs';
import { processTable } from '../../lense/process-tree.mjs';
import { ownedFixture } from '../../mirage/testing/owned-fixture.mjs';

/** Skips a test of a process that has ended and is not collected where the system keeps none. */
export const SKIP_UNCOLLECTED = process.platform === 'win32' && 'only POSIX keeps an ended process for its parent';

/**
 * Whether a process runs. An orphan that has ended is collected by the system at some later moment (init, or the
 * subreaper of a CI runner) and answers signal 0 until then, so `isAlive` can still be true for it: its state is read.
 */
export async function isRunning(pid) {
  if (!isAlive(pid) || process.platform === 'win32') return isAlive(pid);
  return (await processTable()).some((row) => row.pid === pid && !row.ended);
}

/** Whether a process of this account answers signal 0: one that runs, or one that has ended and is not collected yet. */
export function answersSignals(pid) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

const ps = (...args) => spawnSync('ps', args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).stdout.trim();

// Written as UTF-8: in the output code page of a console an arrow in any command line becomes the control character 0x1A.
const WINDOWS_TABLE =
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' +
  'Get-CimInstance Win32_Process | Where-Object CreationDate | Select-Object ProcessId, ParentProcessId, CommandLine, ' +
  "@{ Name = 'Started'; Expression = { $_.CreationDate.ToFileTimeUtc() } } | ConvertTo-Json -Compress";

/** The rows of WINDOWS_TABLE by their process ID. */
export function windowsProcesses() {
  const { stdout } = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_TABLE], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return new Map(JSON.parse(stdout).map((row) => [row.ProcessId, row]));
}

/** The process that started the launch wrapper around the Windows process `pid`. */
function windowsOwner(pid) {
  const table = windowsProcesses();
  // Windows keeps the number of a parent that has ended, and another process can get that number later.
  const parent = (row) => {
    const found = table.get(row?.ParentProcessId);
    return found && found.Started <= row.Started ? found : undefined;
  };
  let row = table.get(pid);
  while (row && !row.CommandLine?.includes('code-app-dev-wrapper.mjs')) row = parent(row);
  return parent(row)?.ProcessId;
}

/** The Paqvilo process that started the service or command `pid`. On Windows a launch wrapper runs between them. */
export function ownerOf(pid) {
  const owner = process.platform === 'win32' ? windowsOwner(pid) : Number(ps('-o', 'ppid=', '-p', String(pid)));
  assert.ok(owner > 1, `the process that started ${pid} is known`);
  return owner;
}

/** The PIDs of the watchdogs that wait for the end of `owner` (lense/child-groups.mjs). */
export const watchdogsOf = (owner) =>
  ps('-A', '-ww', '-o', 'pid=,ppid=,command=')
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+) .*paqvilo-watchdog/.exec(line))
    .filter((found) => Number(found?.[2]) === owner)
    .map(([, pid]) => Number(pid));

/** Kills the watchdogs of `owner` and then `owner`, so that only its records remain. */
export function killWithWatchdogs(owner) {
  const watchdogs = watchdogsOf(owner);
  assert.ok(watchdogs.length > 0, 'a watchdog waits for the owner');
  for (const pid of [...watchdogs, owner]) process.kill(pid, 'SIGKILL');
}

const psState = (pid) =>
  spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  }).stdout.trim();
const hasEnded = (pid) => /^(?:Z|$)/.test(psState(pid));

/**
 * Starts a process whose parent can be stopped: a stopped parent does not collect it when it ends, as the first process
 * of a container that collects nothing. `end()` kills it and resolves once it has ended and still answers signal 0.
 */
export async function uncollectedProcess(t, env = {}) {
  const script = `const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
    child.once('spawn',()=>console.log(String(child.pid)));setInterval(()=>{},1000);`;
  const parent = spawn(process.execPath, ['-e', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...env },
  });
  const closed = once(parent, 'close');
  let pid;
  ownedFixture(t).add(async () => {
    if (pid && !hasEnded(pid)) process.kill(pid, 'SIGKILL');
    // SIGKILL also ends a stopped process; the system then collects what it left.
    parent.kill('SIGKILL');
    await closed;
  });
  pid = Number(String((await once(parent.stdout, 'data'))[0]));
  return {
    pid,
    /** Resolves once the parent has stopped, so that it can no longer collect the process. */
    async stopParent() {
      parent.kill('SIGSTOP');
      while (!psState(parent.pid).startsWith('T')) await new Promise((resolve) => setImmediate(resolve));
    },
    async end() {
      process.kill(pid, 'SIGKILL');
      while (!hasEnded(pid)) await new Promise((resolve) => setImmediate(resolve));
      assert.ok(answersSignals(pid), 'nobody has collected it');
    },
  };
}

/**
 * Lets this process judge others as on Linux, where the state of a process is read from /proc: on another POSIX system
 * the platform and `/proc/<pid>/stat` are stood in for, with the state that `ps` reports at that moment (and one start
 * time for all). The processes themselves are real. On Linux nothing is replaced.
 */
export function judgeAsOnLinux(t) {
  if (process.platform === 'linux') return;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...options) => {
    const pid = /^\/proc\/(\d+)\/stat$/.exec(file)?.[1];
    if (!pid) return read(file, ...options);
    const state = psState(pid);
    if (!state) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
    return statLine({ pid, state: state[0] });
  });
}

/** A /proc/<pid>/stat line with the fields that are read: state, kernel flags, number of threads and start. */
export function statLine({ pid, state, flags = 0, threads = 1, start = 1 }) {
  const fields = Array(50).fill(0);
  Object.assign(fields, { 0: state, 1: 1, 2: pid, 6: flags, 17: threads, 19: start });
  return `${pid} (invented (a) b) ${fields.join(' ')}\n`;
}
