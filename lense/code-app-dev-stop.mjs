import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { groupMembers } from './child-groups.mjs';

// Grace period after SIGTERM before POSIX escalates to SIGKILL. It only decides when to escalate: a shutdown that is
// still progressing is not failed by it.
const GRACE_MS = 5000;
// A hang guard: a tree that has not released its output this long after a forced kill is reported.
const STOP_HANG_GUARD_MS = 60_000;
const POLL_MS = 20;
const defaultSchedule = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};
const defaultKill = (pid, signal) => process.kill(pid, signal);
// taskkill is addressed by its absolute path, so the stop does not depend on what PATH holds.
const defaultKillTree = (pid) =>
  new Promise((resolve) => {
    const taskkill = path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'taskkill.exe');
    const killer = spawn(taskkill, ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', resolve);
    killer.once('close', resolve);
  });

/**
 * Whether `pid` can be the process a stop addresses: an integer above 1. The stop signals the group of that number,
 * and the group of 1 is every process the user may signal; zero and a negative number address other groups, and a
 * text or a fraction is no process number.
 */
const stoppablePid = (pid) => Number.isSafeInteger(pid) && pid > 1;

// Signals the child's process group; a group that already ended is not an error.
function signalGroup(pid, signal, kill) {
  try {
    kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

// Resolves true when `closed` settles before the scheduled grace timer fires, else false.
function closedWithin(closed, ms, schedule) {
  return new Promise((resolve) => {
    const cancel = schedule(() => resolve(false), ms);
    closed.then(() => {
      cancel();
      resolve(true);
    });
  });
}

// Resolves true once no process of the group runs, or false when the scheduled grace timer fires first.
async function groupEndedWithin(pid, ms, { members, schedule }) {
  let expired = false,
    cancel;
  try {
    while ((await members(pid)).length) {
      if (expired) return false;
      cancel ??= schedule(() => {
        expired = true;
      }, ms);
      await delay(POLL_MS);
    }
    return true;
  } finally {
    cancel?.();
  }
}

/**
 * Stop one owned process tree and require its inherited output streams to close. Windows uses taskkill /t /f; other
 * platforms send SIGTERM to the process group and wait GRACE_MS, then SIGKILL if the child has not closed or a process
 * of its group still runs: a descendant without an inherited stream is only seen in the group. GRACE_MS only decides
 * that escalation. The final wait (after the forced kill, or the only wait when nothing was signalled) is
 * bounded by STOP_HANG_GUARD_MS, so only that wait can fail the stop by elapsed time. A child that never started has
 * no process number and is only waited for; any other number that is not one of a started process (stoppablePid) is
 * refused before a signal is sent or a tree is addressed.
 */
export async function stopCodeAppDevServer(
  child,
  closed,
  {
    platform = process.platform,
    kill = defaultKill,
    schedule = defaultSchedule,
    killTree = defaultKillTree,
    members = groupMembers,
  } = {},
) {
  if (child.pid !== undefined && child.pid !== null && !stoppablePid(child.pid))
    throw new TypeError(`Refusing to stop pid ${String(child.pid)}: a started process has an integer above 1.`);
  const posixGroup = child.pid && platform !== 'win32';
  const groupEnded = () => groupEndedWithin(child.pid, GRACE_MS, { members, schedule });
  if (child.pid && platform === 'win32' && child.exitCode === null && child.signalCode === null) {
    // Every process of the tree has ended, so one that still holds the output is no part of it: a CLR plug-in host, for
    // example, inherits the pipes when another thread starts it at the same moment (child-output.mjs).
    if ((await killTree(child.pid)) === 0 && !(await closedWithin(closed, GRACE_MS, schedule))) {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  } else if (posixGroup) {
    signalGroup(child.pid, 'SIGTERM', kill);
    if ((await closedWithin(closed, GRACE_MS, schedule)) && (await groupEnded())) return;
    signalGroup(child.pid, 'SIGKILL', kill);
  }
  // Exit precedes stdio closure; descendants can still own inherited pipes.
  // Capture this promise at spawn so an early exit cannot lose the close event.
  if (!(await closedWithin(closed, STOP_HANG_GUARD_MS, schedule)))
    throw new Error(`The started server with pid ${child.pid} did not close its output streams.`);
  if (posixGroup) await groupEnded();
}
