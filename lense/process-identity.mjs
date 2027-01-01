// Liveness and start identity of a process ID. Only Node built-ins and child-output.mjs are imported, so scripts/ci.mjs can
// use these without loading the lense command module.
//
// No read here ends on elapsed time: a loaded host answers late, not never, and a read given up early reports a
// running process as unread. An awaited read ends with its caller's signal; a synchronous one with its helper process.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { releaseOutputAtExit, runSync } from './child-output.mjs';

/**
 * The host a process number belongs to: its operating system and machine name. Records of locks and runtimes carry it,
 * since a PID means nothing in another process namespace (Windows and WSL, or hosts sharing one folder). Read at every
 * call: a machine can be renamed while a process runs, and the processes of one host must then agree on its name, or
 * each takes the other's records for those of another machine.
 */
export const lockHost = () => `${process.platform}/${os.hostname()}`;

/** Where the Docker image's entrypoint names the folder of its containers' leases; absent outside that image. */
const LEASES_FILE = '/opt/paqvilo-container/run/leases';
/** Whether nobody holds the kernel lock of a lease file: a shared lock, so two callers never refuse each other. */
const leaseFree = (file) =>
  spawnSync('/usr/bin/flock', ['--shared', '--nonblock', file, 'true'], { stdio: 'ignore' }).status === 0; // NOSONAR: fixed tool name of the image

/**
 * Whether `host` is another container of the Docker image that has ended. A container has a new machine name each time
 * it is created, so one that was killed leaves records nobody could judge. Each container therefore holds a kernel lock
 * on `<leases>/<machine name>.lock` in the project for as long as it runs (docker/entrypoint.mjs); the kernel releases
 * it however the container ends. Without that file nothing is known, and the host counts as running.
 */
function containerEnded(host, { platform = process.platform, leasesFile = LEASES_FILE, free = leaseFree } = {}) {
  const name = /^linux\/([\w.-]+)$/.exec(host)?.[1];
  if (platform !== 'linux' || !name) return false;
  try {
    const lease = path.join(fsSync.readFileSync(leasesFile, 'utf8').trim(), `${name}.lock`);
    return fsSync.statSync(lease).isFile() && free(lease);
  } catch {
    return false;
  }
}

/** Whether a record written on `host` belongs to another host than `here`, one whose processes cannot be judged here. */
export const isForeignHost = (host, here = lockHost(), leases = {}) => host !== here && !containerEnded(host, leases);

/** The fields of a /proc/<pid>/stat line from the third, the state, on: a program name can hold spaces and brackets. */
const procFields = (stat) => stat.slice(stat.lastIndexOf(')') + 2).split(' ');

/**
 * Whether a Linux process has ended and only waits for its parent to collect it (state Z, no other thread left; X while
 * it is collected). It has released all it held, but still answers signal 0 with its start time unchanged. In a container
 * whose first process collects nothing it stays until the container ends. macOS and Windows collect what a killed command
 * leaves behind.
 */
function uncollected(pid) {
  if (process.platform !== 'linux') return false;
  try {
    const fields = procFields(fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8'));
    return fields[0] === 'X' || (fields[0] === 'Z' && Number(fields[17]) <= 1);
  } catch {
    return !answersSignal(pid); // hidden by the system, or collected since the caller asked
  }
}

/** Whether a process has this PID (EPERM: one of another account), also one that has ended and is not collected. */
function answersSignal(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * True while the process runs (EPERM: it belongs to another account). Every lock, claim and record that names its owner
 * by PID is judged by this, so an ended process that nobody has collected never holds one.
 */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return answersSignal(pid) && !uncollected(pid);
}

const WINDOWS_SHELL = 'powershell.exe';
const WINDOWS_SHELL_ARGUMENTS = ['-NoProfile', '-NonInteractive', '-Command'];
const PS = 'ps';
// The last line a whole script prints. Without it the output was cut off, and what it says is not used (runAsync).
const WINDOWS_END = 'paqvilo:end';
const windowsScript = (script) => [...WINDOWS_SHELL_ARGUMENTS, `${script}; if (-not $?) { exit 1 }; '${WINDOWS_END}'`];
/** PowerShell: prints `answer` and ends the script. */
const windowsExit = (answer) => `'${answer}'; '${WINDOWS_END}'; exit`;

const validPid = (pid) => Number.isInteger(pid) && pid > 0;
/** A PID that may be ended: above 1. The first process of a POSIX system is read like any other (a runtime that is the
 * first process of its container records itself by that number), and no process is ended by it. */
const endablePid = (pid) => validPid(pid) && pid > 1;
// Our own PID cannot be reused while this module is running. Cache only a
// successful self read; foreign PIDs and failed reads always need a fresh probe.
let ownIdentity;
const rememberIdentity = (pid, identity) => {
  if (pid === process.pid && identity) ownIdentity = identity;
  return identity;
};
// The start time of the process object Get-Process returns, read from that class itself: the cmdlet first loads its
// module, which is a fifth of the read. Same number, and the same failure for a process that is gone or cannot be opened
// (test/process-identity-script.test.mjs).
const windowsIdentityScript = (pid) =>
  `[Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks`;
const psArguments = (pid) => ['-o', 'lstart=', '-p', String(pid)];
/**
 * `ps` prints `lstart` through the locale's date format (macOS: "Сб 21 лист. 23:47:31 2026" under uk_UA), so a start
 * time read in one locale neither parses as the C form nor equals one read in another. It also prints the local time of
 * TZ, which can differ between two shells or change while a process runs. Every read is made in the C locale and in UTC.
 */
const psEnvironment = (env = process.env) => ({ ...env, LC_ALL: 'C', TZ: 'UTC' });

/** The start time a finished helper printed, or null: a helper that did not run or failed read nothing. */
const printedIdentity = (result) => (result.status === 0 ? result.stdout.trim() || null : null);

/** Field 22 of a /proc/<pid>/stat line (the start time since boot). */
const procStartField = (stat) => procFields(stat)[19] ?? null;

/** Field 22 of /proc/<pid>/stat, or undefined where /proc cannot be read. */
function procIdentity(pid) {
  try {
    return procStartField(fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    /* macOS and other proc-less systems */
    return undefined;
  }
}

async function procIdentityAsync(pid, signal) {
  try {
    return procStartField(await fs.readFile(`/proc/${pid}/stat`, { encoding: 'utf8', signal }));
  } catch {
    /* macOS and other proc-less systems, or a read that was aborted */
    return undefined;
  }
}

/**
 * The process start time as the operating system reports it: a recorded PID only names the recorded process while
 * this value is unchanged. Windows starts PowerShell for it (about a second, more on a loaded host), so on Windows
 * Mirage start, stop and status do not read it for the runtimes they record now (see `newStartIdentity`).
 */
export function processIdentity(pid) {
  if (!validPid(pid)) return null;
  if (pid === process.pid && ownIdentity !== undefined) return ownIdentity;
  if (process.platform === 'win32')
    return rememberIdentity(
      pid,
      printedIdentity(
        runSync(
          WINDOWS_SHELL, // NOSONAR: fixed tool name resolved through PATH by developer tooling
          [...WINDOWS_SHELL_ARGUMENTS, windowsIdentityScript(pid)],
          { encoding: 'utf8', windowsHide: true },
        ),
      ),
    );
  const proc = procIdentity(pid);
  if (proc !== undefined) return rememberIdentity(pid, proc);
  return rememberIdentity(
    pid,
    printedIdentity(
      spawnSync(
        PS, // NOSONAR: fixed tool name resolved through PATH by developer tooling
        psArguments(pid),
        { encoding: 'utf8', windowsHide: true, env: psEnvironment() },
      ),
    ),
  );
}

/**
 * processIdentity without blocking the event loop: the same reads, awaited. An aborted signal ends the read at once:
 * null.
 *
 * `unref: true` is for a read whose answer is wanted but not waited for: the program that reads (PowerShell, ps) and its
 * pipes do not keep this process running, so a process with nothing else to do ends at once and the program ends by
 * itself a moment later. It then runs in restingDirectory(), not in the working directory of this process.
 */
export async function processIdentityAsync(pid, { signal, unref = false } = {}) {
  if (signal?.aborted || !validPid(pid)) return null;
  if (pid === process.pid && ownIdentity !== undefined) return ownIdentity;
  if (process.platform === 'win32') {
    const result = await runAsync(WINDOWS_SHELL, windowsScript(windowsIdentityScript(pid)), signal, undefined, unref);
    return signal?.aborted ? null : rememberIdentity(pid, printedIdentity(result));
  }
  const proc = await procIdentityAsync(pid, signal);
  if (signal?.aborted) return null;
  if (proc !== undefined) return rememberIdentity(pid, proc);
  const result = await runAsync(PS, psArguments(pid), signal, psEnvironment(), unref);
  return signal?.aborted ? null : rememberIdentity(pid, printedIdentity(result));
}

/**
 * Where a program runs that may outlive this process: the Windows folder, or the root. Windows refuses to remove the
 * working directory of a running program, and the one of this process can be a folder that its caller removes next.
 */
const restingDirectory = () =>
  process.platform === 'win32' ? (process.env.SystemRoot ?? path.parse(process.cwd()).root) : '/';

/** The exit status of a failed execFile: its numeric code, else null; 0 when it succeeded. */
function exitStatusOf(error) {
  if (!error) return 0;
  return typeof error.code === 'number' ? error.code : null;
}

/** The output of a script without its end line. One that was cut off says nothing, and its status is no success. */
function wholeAnswer({ status, stdout }) {
  const lines = stdout.trimEnd().split(/\r?\n/);
  return lines.pop() === WINDOWS_END ? { status, stdout: lines.join('\n') } : { status: status || null, stdout: '' };
}

/**
 * execFile as a promise, with the fields of a spawnSync result that the identity reads use. It answers when the program has
 * exited, also while another process holds its output (child-output.mjs). With `unref`, neither the program nor its pipes
 * keep this process running (processIdentityAsync).
 */
function runAsync(file, args, signal, env, unref = false) {
  return new Promise((resolve) => {
    // A listing of every process with its command line can be longer than the default limit (1 MiB).
    const maxBuffer = 64 * 1024 * 1024;
    const options = {
      encoding: 'utf8',
      windowsHide: true,
      signal,
      maxBuffer,
      ...(env ? { env } : {}),
      ...(unref ? { cwd: restingDirectory() } : {}),
    };
    const windows = file === WINDOWS_SHELL;
    const child = execFile(file, args, options, (error, stdout) => {
      const read = { status: exitStatusOf(error), stdout: stdout ?? '' };
      resolve(windows ? wholeAnswer(read) : read);
    });
    releaseOutputAtExit(child, windows ? { endMark: WINDOWS_END } : {});
    if (!unref) return;
    child.unref();
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.unref?.();
  });
}

// ---- the running processes

// Without double quotes: they would need escaping on a Windows command line.
const WINDOWS_LISTING =
  'Get-CimInstance Win32_Process | ForEach-Object { ' +
  "$at = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { '' }; " +
  String.raw`$text = ($_.Name, $_.ExecutablePath, $_.CommandLine -join ' ') -replace '\s+', ' '; ` +
  "$_.ProcessId, $at, $text -join ' ' }";
const LISTED = {
  windows: /^(\d+) (\d*) (.*)$/,
  // `lstart` has 24 characters in the C locale.
  posix: /^ *(\d+) (.{24}) (.*)$/,
};

/** The processes in a listing: `startedAt` in ms, 0 when it is not known, and `text`, the program and its command line. */
function parseProcesses(stdout, windows) {
  return stdout
    .split(/\r?\n/)
    .map((line) => (windows ? LISTED.windows : LISTED.posix).exec(line))
    .filter(Boolean)
    .map(([, pid, started, text]) => ({
      pid: Number(pid),
      startedAt: (windows ? Number(started) : Date.parse(`${started} UTC`)) || 0,
      text: text.trim(),
    }));
}

/**
 * Every process the operating system lists, in one read, or null when the listing failed. The command lines may hold
 * secrets: compare them, never log or report them. An aborted signal ends the read: null.
 * `run` answers `{ status, stdout }` for a program and its arguments.
 */
export async function listProcesses({ platform = process.platform, run = runAsync, signal } = {}) {
  if (signal?.aborted) return null;
  const windows = platform === 'win32';
  const read = windows
    ? await run(WINDOWS_SHELL, windowsScript(WINDOWS_LISTING), signal)
    : await run(PS, ['axww', '-o', 'pid=,lstart=,ucomm=,args='], signal, psEnvironment());
  const listed = !signal?.aborted && read.status === 0 ? parseProcesses(read.stdout, windows) : [];
  return listed.length ? listed : null;
}

// ---- start tokens (Windows)
//
// Windows has no cheap way to read another process's start time, so a runtime started there is not identified by it.
// The launcher gives the runtime a random start token on its command line and records `token:<hex>` as its identity.
// - While the runtime lives it holds a named pipe named after the token (`holdStartToken`). The pipe is a kernel
//   object of that process alone (children do not inherit it) and goes with the process, so its name in the pipe
//   listing shows the recorded runtime running, within a millisecond and also while its event loop is busy.
// - Any local program can create a pipe of a name it has seen, so the listing never justifies a signal. A process is
//   ended only after the operating system showed the token on the command line of the process whose handle is held
//   (`endRecordedWindowsProcess`).
const START_TOKEN = /^token:([0-9a-f]{32})$/;
const PIPE_ROOT = '\\\\.\\pipe\\';
/** The runtime option that carries the start token, so the token is on the runtime's command line. */
export const START_TOKEN_OPTION = '--start-token';
const pipeName = (token) => `paqvilo-mirage-${token}`;

/** The identity a launcher records for the runtime it is about to start: a token here, null where the OS is read. */
export const newStartIdentity = (platform = process.platform) =>
  platform === 'win32' ? `token:${crypto.randomBytes(16).toString('hex')}` : null;
/** The token of a recorded token identity, or null for an operating-system start time. */
export const startTokenOf = (identity) =>
  typeof identity === 'string' ? (START_TOKEN.exec(identity)?.[1] ?? null) : null;

/**
 * Runtime side: holds the pipe that shows this process running with start token `token` until the process ends.
 * A value that is not a token, or a pipe that cannot be held, holds nothing: the launcher then asks the OS.
 */
export function holdStartToken(token, platform = process.platform) {
  if (platform !== 'win32' || !START_TOKEN.test(`token:${token}`)) return null;
  const server = net.createServer((socket) => socket.destroy());
  server.on('error', () => {});
  server.listen(PIPE_ROOT + pipeName(token), () => server.unref());
  return server;
}

/**
 * Whether nothing has the pipe of `token` any more, so the thread that held it has ended. Only the system's answer that
 * the name does not exist says so; any other answer counts as held.
 */
export const startTokenReleased = (token) =>
  new Promise((resolve) => {
    const socket = net.connect(PIPE_ROOT + pipeName(token));
    socket.once('error', (error) => resolve(error.code === 'ENOENT'));
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
  });

/** Whether a process holds the pipe of `token` now. */
async function startTokenHeld(token) {
  try {
    return (await fs.readdir(PIPE_ROOT)).includes(pipeName(token));
  } catch {
    return false;
  }
}

/**
 * PowerShell: `$ours` says whether the process behind the held handle `$p` (PID `pid`) has identity `recorded`. The
 * token is passed in the environment of the helper, not in its script: the helper's own command line would otherwise
 * contain the token it searches the command lines for, and match itself.
 */
export function windowsOwnershipScript(pid, recorded) {
  const token = startTokenOf(recorded);
  if (token)
    return {
      body:
        `$line = (Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine; ` +
        `$ours = [bool]($line -and $line.Contains($env:PAQVILO_START_TOKEN_MATCH))`,
      env: { ...process.env, PAQVILO_START_TOKEN_MATCH: `${START_TOKEN_OPTION} ${token}` },
    };
  return { body: `$ours = $p.StartTime.ToUniversalTime().Ticks -eq ${recorded}`, env: undefined };
}
/** The words a Windows script below prints as its last line. */
const WINDOWS_ANSWERS = new Set(['ours', 'ended', 'other', 'gone', 'refused']);
const windowsRecordable = (pid, recorded) =>
  endablePid(pid) && (startTokenOf(recorded) !== null || (typeof recorded === 'string' && /^\d+$/.test(recorded)));
/** Runs a script that holds the handle of `pid` as `$p` and prints one of WINDOWS_ANSWERS; 'unread' otherwise. */
async function windowsAnswer(pid, body, signal, env) {
  if (signal?.aborted) return 'unread';
  // The handle is held from here to the end of the script: Windows cannot give the PID to another process meanwhile.
  const script =
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if (-not $p) { ${windowsExit('gone')} }; ` +
    `try { $null = $p.Handle } catch { ${windowsExit('unread')} }; ` +
    `if ($p.HasExited) { $p.WaitForExit(); ${windowsExit('gone')} }; ${body}`;
  const { stdout } = await runAsync(WINDOWS_SHELL, windowsScript(script), signal, env);
  const answer = stdout.trim().split(/\r?\n/).at(-1);
  return WINDOWS_ANSWERS.has(answer) ? answer : 'unread';
}

/**
 * The identity of the process that holds `pid` now, for comparison with the identity `recorded` for that PID: equal
 * to `recorded` while the recorded process runs, another value when the PID belongs to another program, null when the
 * process is gone or could not be read. An operating-system start time is read as `processIdentityAsync` reads it.
 * A start token is looked up in the pipe listing; only a live process without its pipe (a runtime that has not
 * created it yet, or another program with the reused PID) is read from its command line, which starts PowerShell.
 * A token recorded on Windows cannot be read elsewhere (a state folder shared with another system): null.
 */
export async function recordedIdentityNow(
  pid,
  recorded,
  { signal, alive = isAlive, platform = process.platform } = {},
) {
  const token = startTokenOf(recorded);
  if (!token) return processIdentityAsync(pid, { signal });
  if (signal?.aborted || !validPid(pid) || platform !== 'win32') return null;
  if (await startTokenHeld(token)) return alive(pid) ? recorded : null;
  if (!alive(pid)) return null;
  const ownership = windowsOwnershipScript(pid, recorded);
  const answer = await windowsAnswer(
    pid,
    `${ownership.body}; if ($ours) { 'ours' } else { 'other' }`,
    signal,
    ownership.env,
  );
  if (answer === 'ours') return recorded;
  return answer === 'other' ? 'another process' : null;
}

/**
 * Windows only: ends process `pid` (with `tree`, as `taskkill /t /f`, also every process it started) when it has the
 * identity `recorded` (a start token or an operating-system start time; null with `tree` ends it unconditionally: the
 * caller vouches for the PID, its own child or a process it has just identified), and resolves once it has exited.
 * The identity is checked and the process ended through one held handle, so the PID cannot change hands in between.
 *
 * Windows marks a terminated process as exited, so `isAlive(pid)` is false, before it closes the handles the process
 * held (a listening port, open files); the held process handle is signalled only when they are closed, so 'ended' and
 * 'gone' mean released. The wait has no time limit: a terminated process always ends; `signal` abandons it.
 * @returns {Promise<'ended'|'gone'|'other'|'refused'|'unread'>} 'other': another program holds the PID and was left
 *   alone; 'refused': the process is the recorded one and could not be ended; 'unread': nothing is known (PowerShell
 *   did not run, the process could not be opened, the wait was abandoned, or the arguments name no process that may
 *   be ended: a PID that is no integer above 1, or an identity that is none).
 */
export async function endRecordedWindowsProcess(pid, recorded, { tree = false, signal } = {}) {
  if (recorded === null ? !(tree && endablePid(pid)) : !windowsRecordable(pid, recorded)) return 'unread';
  const ownership =
    recorded === null ? { body: '$ours = $true', env: undefined } : windowsOwnershipScript(pid, recorded);
  const kill = tree ? `taskkill /pid ${pid} /t /f 2>&1 | Out-Null; if ($LASTEXITCODE) { throw }` : '$p.Kill()';
  return windowsAnswer(
    pid,
    `${ownership.body}; if (-not $ours) { ${windowsExit('other')} }; $ended = $false; try { ${kill}; $ended = $true } catch {}; ` +
      `if ($ended -or $p.HasExited) { $p.WaitForExit(); 'ended' } else { 'refused' }`,
    signal,
    ownership.env,
  );
}
