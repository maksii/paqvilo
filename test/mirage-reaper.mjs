// Test-only cleanup for Mirage runtimes that toolkit CLIs start detached in a temporary workspace.
// stopRecordedRuntimes stops every runtime recorded in the workspace's ownership stores. When run as
// a script, this module is a reaper: it outlives an abruptly terminated test process and then
// waits for that process's CLIs, stops what they recorded and removes the workspace.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { endRecordedWindowsProcess, isAlive } from '../lense/process-identity.mjs';

// A reaper runs beside every workspace and almost always ends with nothing to do: the commands that stop runtimes
// are loaded when there is something to stop, not when it starts.
const stopping = () => Promise.all([import('../lense/commands/mirage.mjs'), import('../lense/child-groups.mjs')]);

const OWNERSHIP = path.join('.paqvilo', 'mirage', 'sessions.json');
const SERVICES = path.join('mirage', 'children');
// The reaper waits this long for the CLIs of an abruptly ended test process before it stops what they recorded.
const CLI_WAIT_MS = 180_000;
const CLI_POLL_MS = 250;
const STRAY_ROUNDS = 10;
const execute = promisify(execFile);

/** A child close event proves that specific process ended even if its numeric PID was reused. */
export function trackedCliEnded(pid, observedClose, alive = isAlive) {
  return observedClose || !alive(pid);
}

/**
 * Stops the runtimes recorded under `directory` and the services a killed runtime recorded there; returns those still
 * running (expected: none).
 */
export async function stopRecordedRuntimes(directory) {
  const left = [];
  let entries;
  try {
    entries = await fs.readdir(directory, { recursive: true });
  } catch (error) {
    if (error.code === 'ENOENT') return left;
    throw error;
  }
  const [{ miragePaths, stopOwnedSessions }, { endLeftoverGroups }] = await stopping();
  for (const relative of entries.filter((entry) => entry.endsWith(OWNERSHIP))) {
    const file = path.join(directory, relative);
    const paths = miragePaths({ stateDir: path.dirname(path.dirname(file)) });
    const { sessions = [] } = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!sessions.length) continue;
    // No identity read ends on elapsed time, so an unverified runtime is one a second stop would not verify either.
    const result = await stopOwnedSessions({ paths, pids: sessions.map((entry) => entry.pid) });
    left.push(...result.remaining, ...result.unverified);
  }
  // A foreground `mirage serve` has no ownership record, so the stop above does not look at the services it recorded.
  for (const relative of entries.filter((entry) => entry.endsWith(SERVICES)))
    left.push(...(await endLeftoverGroups(path.join(directory, path.dirname(path.dirname(relative))))).kept);
  return left;
}

/**
 * Starts the reaper for `directory`. Call track(child) for every CLI process the test starts, and
 * finish() once the test has cleaned up itself. If the test process ends without finish(), the
 * reaper cleans up instead and writes the runtimes it stopped to the inherited stdout.
 */
export function startReaper(directory) {
  const reaper = spawn(process.execPath, [fileURLToPath(import.meta.url), directory], {
    detached: true,
    stdio: ['pipe', 'inherit', 'inherit'],
    windowsHide: true,
  });
  const exited = new Promise((resolve) => reaper.once('exit', resolve));
  // A reaper that already ended (it never exits early by itself) must not crash the test with EPIPE.
  reaper.stdin.on('error', () => {});
  const send = (line) =>
    new Promise((resolve) =>
      reaper.stdin.writableEnded ? resolve() : reaper.stdin.write(line + '\n', () => resolve()),
    );
  return {
    pid: reaper.pid,
    track: (child) => {
      const sent = send('+' + child.pid);
      child.once('exit', () => void send('-' + child.pid));
      return sent;
    },
    finish: async () => {
      reaper.stdin.end('done\n');
      await exited;
    },
  };
}

async function reap(directory) {
  const live = new Set();
  let finished = false,
    buffer = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line === 'done') finished = true;
      else if (line[0] === '+') live.add(Number(line.slice(1)));
      else if (line[0] === '-') live.delete(Number(line.slice(1)));
    }
  }
  if (finished) return;
  // The test process ended without its own cleanup. Its CLIs may still be starting a runtime;
  // waiting (never signalling a PID that may have been reused) lets each record or abandon it.
  const deadline = Date.now() + CLI_WAIT_MS;
  while ([...live].some(isAlive) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, CLI_POLL_MS));
  const reaped = await recordedPids(directory);
  const left = (await stopRecordedRuntimes(directory)).map((entry) => entry.pid);
  // A CLI that died between launching and recording its runtime leaves no record, and neither do the companion services
  // of a runtime inside the test process. Such strays name this unique temporary workspace or run in it.
  const strays = new Set();
  let running = await workspaceProcesses(directory);
  // Listed again until none is left: a killed process takes a moment to go, and a runtime can start a service meanwhile.
  for (let round = 0; running.length && round < STRAY_ROUNDS; round++) {
    for (const pid of running) {
      strays.add(pid);
      await endProcessTree(pid);
    }
    running = await workspaceProcesses(directory);
  }
  left.push(...running);
  if (!left.length) await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  process.stdout.write(JSON.stringify({ reaped, strays: [...strays], left }) + '\n');
}

/** PIDs (other than this process) whose command line contains `text`. */
export async function processesNaming(text) {
  const listing =
    process.platform === 'win32'
      ? await execute(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:PAQ_REAP_TEXT) } | ForEach-Object { $_.ProcessId }',
          ],
          { env: { ...process.env, PAQ_REAP_TEXT: text }, windowsHide: true },
        )
      : await execute('ps', ['-axww', '-o', 'pid=,args=']);
  return listing.stdout
    .split(/\r?\n/)
    .filter((line) => process.platform === 'win32' || line.includes(text))
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isInteger(pid) && pid !== process.pid);
}

/**
 * PIDs (other than this process) that name `directory` on their command line or have it as working folder: a service
 * started as `node service.mjs` shows its workspace only there. On Windows the launch wrapper of a service ends it with
 * its owner, so the command lines are enough.
 */
async function workspaceProcesses(directory) {
  const naming = await processesNaming(directory);
  if (process.platform === 'win32') return naming;
  const root = await fs.realpath(directory).catch(() => directory);
  const inside = (await workingFolders())
    .filter(({ pid, folder }) => pid !== process.pid && (folder === root || folder.startsWith(root + path.sep)))
    .map(({ pid }) => pid);
  return [...new Set([...naming, ...inside])];
}

/** The working folder of every process this user may ask about. */
async function workingFolders() {
  if (process.platform === 'linux') {
    const pids = (await fs.readdir('/proc')).filter((name) => /^\d+$/.test(name));
    const folders = await Promise.all(pids.map((pid) => fs.readlink(`/proc/${pid}/cwd`).catch(() => '')));
    return pids.map((pid, index) => ({ pid: Number(pid), folder: folders[index] }));
  }
  // lsof exits with 1 when it could not read one of the processes, and still lists the others.
  const { stdout } = await execute('lsof', ['-nPw', '-a', '-u', String(process.getuid()), '-d', 'cwd', '-Fpn'], {
    maxBuffer: 16 * 1024 * 1024,
    cwd: '/', // lsof lists itself: in the workspace it would be a stray
  }).catch((error) => {
    if (typeof error.code === 'number') return error;
    throw error;
  });
  const folders = [];
  let pid;
  for (const line of stdout.split('\n'))
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n')) folders.push({ pid, folder: line.slice(1) });
  return folders;
}

/** Ends a stray and, on Windows, returns once it has exited: one still ending would be listed as left. */
async function endProcessTree(pid) {
  if (process.platform === 'win32') {
    await endRecordedWindowsProcess(pid, null, { tree: true });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already ended */
  }
}

async function recordedPids(directory) {
  const pids = [];
  for (const relative of (await fs.readdir(directory, { recursive: true }).catch(() => [])).filter((entry) =>
    entry.endsWith(OWNERSHIP),
  ))
    pids.push(
      ...(JSON.parse(await fs.readFile(path.join(directory, relative), 'utf8')).sessions ?? []).map((s) => s.pid),
    );
  return pids;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await reap(process.argv[2]);
