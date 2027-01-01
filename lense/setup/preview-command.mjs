// The steps of a /_setup/ preview operation, for preview-runner.mjs: run a paqvilo command to its end and tell why it
// failed, stop one preview of several, and end a start that is still running.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { releaseOutputAtExit } from '../child-output.mjs';
import { endRecordedWindowsProcess, isAlive, processIdentityAsync } from '../process-identity.mjs';
import { endProcessTree } from '../process-tree.mjs';

/**
 * A stop waits for the work its runtime finishes, while the page can begin no other operation. At this limit only the
 * wait ends, never the runtime. A start has no limit here: `mirage start` limits the silence of its runtime, and its
 * preStart commands take as long as they need. The page can end a start.
 */
export const STOP_LIMIT_MS = 180_000;
const STILL_STOPPING =
  'The preview has not stopped yet: it is still finishing its work. Check its status again in a moment.';
const KEPT_OUTPUT = 16 * 1024 * 1024;
/** A start that is ended stops its preStart command and the half-started runtime itself within this time. */
export const END_START_GRACE_MS = 15_000;

function outputOf(stream) {
  let text = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    text = (text + chunk).slice(-KEPT_OUTPUT);
  });
  return () => text;
}

/**
 * Runs `node <args>` to its end and resolves with { status, signal, stdout, stderr, error, limitMs }: limitMs is set when
 * the command was ended because it took longer than that limit. Without a limit it runs as long as it needs. `started`
 * gets the child process as soon as it runs.
 */
export function runCommand(args, { cwd, limitMs = null, spawnChild = spawn, started }) {
  return new Promise((resolve) => {
    const child = spawnChild(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    started?.(child);
    const stdout = outputOf(child.stdout),
      stderr = outputOf(child.stderr);
    let timer;
    const finish = (result) => {
      clearTimeout(timer);
      resolve({ status: null, signal: null, stdout: stdout(), stderr: stderr(), ...result });
    };
    // The limit concerns the command, even when another process inherited its output pipes.
    child.once('exit', () => clearTimeout(timer));
    releaseOutputAtExit(child);
    if (limitMs)
      timer = setTimeout(() => {
        // A process the command left behind can keep its output open, so only the end of the command counts now.
        child.once('exit', (status, signal) => finish({ status, signal, limitMs }));
        // `mirage stop` takes a signal it can handle as Ctrl+C and then ends the runtime.
        child.kill('SIGKILL');
      }, limitMs);
    child.once('error', (error) => finish({ error }));
    child.once('close', (status, signal) => finish({ status, signal }));
  });
}

/** The JSON report a command printed, or null. */
export function commandReport({ stdout }) {
  try {
    return JSON.parse(stdout.slice(stdout.indexOf('{')));
  } catch {
    return null;
  }
}

/** The progress a line of a starting command reports, or null for a line of text. */
function progressOf(line) {
  if (!line.startsWith('{')) return null;
  try {
    const value = JSON.parse(line);
    return value?.type === 'startup' ? value : null;
  } catch {
    return null;
  }
}

/** Why `paqvilo mirage <step>` failed: its own error, the limit or signal that ended it, else its last line of text. */
export function failureReason(step, result) {
  const reported = commandReport(result)?.errors?.[0]?.message;
  if (reported) return reported;
  if (result.limitMs) return STILL_STOPPING;
  const lines = result.stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const phase = lines.map(progressOf).findLast((progress) => progress?.phase)?.phase;
  const during = phase ? ` in the phase "${phase}"` : '';
  const command = `paqvilo mirage ${step}`;
  if (result.signal) return `${command} was ended (${result.signal})${during}.`;
  return result.error?.message ?? lines.findLast((line) => !progressOf(line)) ?? `${command} failed${during}.`;
}

/** Whether an owned preview runs `site` of the catalogue `file` in this environment and source profile. */
function runsSelection(owner, { file, site, env, profile }, ownerScope) {
  const { identity } = owner;
  // The site that owns the runtime: a start that named none can have run for another one than the recorded default.
  const scope = ownerScope(owner, file);
  return (
    Boolean(scope?.configFile) &&
    path.relative(file, scope.configFile) === '' &&
    (scope.catalogueSite ?? scope.siteName) === site &&
    identity.env === env &&
    (identity.sourceSelection?.name ?? 'default') === (profile ?? 'default')
  );
}

/**
 * Stops one preview of a site that can have several: `pid` at `port`, or with `since` what an ended start left running,
 * that is the previews started at that time or later. The exact owner is checked again after detaching: a catalogue-wide
 * stop would also stop siblings sharing this folder. The ordinary ownership and PID checks still apply. When `limit`
 * settles first, only the wait ends.
 */
export async function stopSelectedPreview(
  { pid, env, profile, port, since },
  { file, site, limit = delay(STOP_LIMIT_MS, undefined, { ref: false }), lifecycle },
) {
  const { miragePaths } = lifecycle ?? (await import('../../mirage/lib/source-state.mjs'));
  const { ownedSessions } = lifecycle ?? (await import('../mirage-ownership.mjs'));
  const { stopOwnedSessions } = lifecycle ?? (await import('../mirage-stop.mjs'));
  const { ownerScope } = await import('../mirage-status.mjs');
  const paths = miragePaths(null, { config: file });
  const chosen = since
    ? (owner) => Date.parse(owner.startedAt) >= Date.parse(since)
    : (owner) => owner.pid === pid && URL.parse(owner.url)?.port === port;
  const pids = (await ownedSessions(paths))
    .filter((owner) => chosen(owner) && runsSelection(owner, { file, site, env, profile }, ownerScope))
    .map((owner) => owner.pid);
  if (!pids.length) {
    // The start that was ended has left no preview.
    if (since) return;
    throw new Error('The selected preview changed. Refresh before stopping it.');
  }
  const result = await Promise.race([stopOwnedSessions({ paths, pids }), limit]);
  if (!result) throw new Error(STILL_STOPPING);
  if (!pids.every((id) => result.stopped.some((item) => item.pid === id)))
    throw new Error('The selected preview could not be stopped. Refresh and check its status.');
}

const notEnded = (pid) =>
  new Error(`The running start could not be ended. End process ${pid} yourself, then check the status of the preview.`);
/** A PID a runner can have: an integer above 1. Zero and a negative number address a process group, and 1 is the first
 * process of the system. */
const runnerPid = (pid) => Number.isSafeInteger(pid) && pid > 1;
const namesNoRunner = () =>
  new Error(
    'The record of the running start names no process that can be ended, so nothing was ended. Check the status of the preview.',
  );
const systemRunners = {
  platform: process.platform,
  identityOf: processIdentityAsync,
  alive: isAlive,
  endTree: endProcessTree,
  endWindowsTree: endRecordedWindowsProcess,
};

/**
 * Ends the operation runner `pid`, recorded as the process `recorded`, with the start command, its preStart commands and
 * the runtime it is starting. A process that is gone, or another program that has its number now, is left alone. One
 * whose identity is not recorded or cannot be read is left alone too, and reported. So is a record whose `pid` no
 * runner can have (runnerPid): its identity is not read, and no process is named to the user. `overrides` replaces how
 * the system is asked (systemRunners).
 */
export async function endStart({ pid, process: recorded }, overrides = {}) {
  const system = { ...systemRunners, ...overrides };
  if (!runnerPid(pid)) throw namesNoRunner();
  if (!recorded) throw notEnded(pid);
  if (system.platform === 'win32') {
    // The identity is checked and the tree ended through one held handle.
    const answer = await system.endWindowsTree(pid, recorded, { tree: true });
    if (!['ended', 'gone', 'other'].includes(answer)) throw notEnded(pid);
    return;
  }
  const current = await system.identityOf(pid);
  if (current === recorded) await system.endTree(pid, { graceMs: END_START_GRACE_MS });
  else if (!current && system.alive(pid)) throw notEnded(pid);
}
