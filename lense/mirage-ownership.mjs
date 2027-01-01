// Shared ownership records and file locks for Mirage and Setup. Each waiter watches a lock on its own clock.
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { miragePaths } from '../mirage/lib/source-state.mjs';
import { paqviloCommand } from './command-hint.mjs';
import { isAlive, isForeignHost, lockHost, processIdentityAsync } from './process-identity.mjs';

export const DEFAULT_PATHS = Object.freeze(miragePaths());

export const ownershipFolder = (paths) => path.dirname(path.dirname(paths.ownershipFile));

const abortable = (promise, signal) => {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
};

const UNIX_EPOCH_TICKS = 621_355_968_000_000_000n; // .NET ticks (100 ns since 0001-01-01) at 1970-01-01
// Candidate kernel clock tick rates (USER_HZ); the one used is confirmed against this process's own start time.
const CLOCK_TICK_RATES = [100, 1000, 250, 300];
const START_TIME_AGREEMENT_MS = 2000;
const LSTART_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `ps -o lstart=` in the C locale and in UTC ("Thu Nov 13 18:03:05 2026"), or null in any other form. */
function lstartMs(text) {
  const match = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(
    text,
  );
  const month = match ? LSTART_MONTHS.indexOf(match[1]) : -1;
  if (month < 0) return null;
  const [day, hours, minutes, seconds, year] = match.slice(2).map(Number);
  const ms = Date.UTC(year, month, day, hours, minutes, seconds);
  return new Date(ms).getUTCDate() === day ? ms : null;
}

/**
 * The start time of process `pid` in milliseconds since the Unix epoch, derived from what processIdentityAsync()
 * reads, or null when it cannot be read or converted. Windows: StartTime ticks. Linux: field 22 of /proc/<pid>/stat
 * (clock ticks since boot) with `btime` from /proc/stat, at the tick rate that gives this process's own start time.
 * Elsewhere: `ps -o lstart=`, read only in the C locale's form and in UTC.
 */
export async function processStartTimeMs(
  pid,
  {
    identityOf = processIdentityAsync,
    readText = (file) => fs.readFile(file, 'utf8'),
    platform = process.platform,
    now = Date.now,
    uptimeMs = () => process.uptime() * 1000,
    signal,
  } = {},
) {
  const identity = await identityOf(pid, { signal });
  if (typeof identity !== 'string') return null;
  if (platform === 'win32')
    return /^\d+$/.test(identity) ? Number((BigInt(identity) - UNIX_EPOCH_TICKS) / 10_000n) : null;
  if (!/^\d+$/.test(identity)) return lstartMs(identity);
  try {
    const bootSeconds = /^btime (\d+)$/m.exec(await readText('/proc/stat'))?.[1];
    const self = await readText('/proc/self/stat');
    const selfTicks = Number(self.slice(self.lastIndexOf(')') + 2).split(' ')[19]);
    if (!bootSeconds || !Number.isFinite(selfTicks)) return null;
    const boot = Number(bootSeconds) * 1000;
    const selfStart = now() - uptimeMs();
    const rate = CLOCK_TICK_RATES.find(
      (hz) => Math.abs(boot + (selfTicks * 1000) / hz - selfStart) <= START_TIME_AGREEMENT_MS,
    );
    return rate ? boot + (Number(identity) * 1000) / rate : null;
  } catch {
    return null;
  }
}

// ---- ownership records
/**
 * Only a records file that does not exist means "no sessions"; any other read failure is surfaced, never taken as empty, and
 * says what the user can do about it.
 */
export async function ownedSessions(paths = DEFAULT_PATHS) {
  const sessionFolder = paths.discoveryRoot ? ' in ' + paths.discoveryRoot : '';
  const remedy = () =>
    ` Inspect or remove ${paths.ownershipFile} and run the command again. Without that file Paqvilo no longer` +
    ` recognises the Mirages it listed, so "${paqviloCommand(['mirage', 'stop'])}" cannot stop them; end them by` +
    ` their process IDs, which the session-<pid>.json files${sessionFolder} name.`;
  let text;
  try {
    text = await fs.readFile(paths.ownershipFile, 'utf8');
  } catch (error) {
    // ENOTDIR (POSIX; Windows answers ENOENT): a folder on the way is a file, so the records file does not exist either.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw new Error(
      `Could not read the Mirage ownership records ${paths.ownershipFile}: ${error.message}.${remedy()}`,
      {
        cause: error,
      },
    );
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `The Mirage ownership records ${paths.ownershipFile} are not valid JSON: ${error.message}.${remedy()}`,
      { cause: error },
    );
  }
  return Array.isArray(value?.sessions) ? value.sessions.filter((item) => item && Number.isInteger(item.pid)) : [];
}

/** Windows refuses to replace a file while another process has it open; such a refusal lasts only as long as the read. */
const REPLACE_REFUSED = new Set(['EPERM', 'EBUSY', 'EACCES']);
/**
 * Hang guard for the records and their lock: a read-modify-write takes milliseconds and a reader holds the file for
 * as long as one read, so a refusal or a held lock that lasts this long is not going to end by itself.
 */
const OWNERSHIP_LOCK_HANG_GUARD = 30_000;

/**
 * The records file is only ever replaced whole by a rename, so a reader sees the previous or the next complete
 * content. A refused rename is retried until it succeeds, `signal` aborts, or the hang guard ends it with the refusal.
 */
async function saveOwnedSessions(paths, sessions, { signal } = {}) {
  await fs.mkdir(path.dirname(paths.ownershipFile), { recursive: true });
  const temporary = `${paths.ownershipFile}.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`; // NOSONAR: pseudo-random value for simulation, not a secret
  await fs.writeFile(temporary, JSON.stringify({ version: 1, sessions }, null, 2));
  const deadline = performance.now() + OWNERSHIP_LOCK_HANG_GUARD;
  try {
    for (;;) {
      try {
        await fs.rename(temporary, paths.ownershipFile);
        return;
      } catch (error) {
        if (!REPLACE_REFUSED.has(error.code)) throw error;
        if (performance.now() > deadline)
          throw new Error(
            `Could not replace the Mirage ownership records ${paths.ownershipFile} (${error.code}): the file is read-only or another program keeps it open. Make it writable or close that program, then run the command again.`,
            { cause: error },
          );
      }
      await delay(10, undefined, { signal });
    }
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

// ---- lock files (the ownership lock here and the setup save lock in lense/setup/store.mjs)
/**
 * A lock records its holder as JSON `{pid, at, ticks}`, and a waiter decides from it whether the live process with
 * that number is still the holder:
 * - Linux: `ticks` is the holder's start in clock ticks since boot (field 22 of /proc/<pid>/stat), read by the holder
 *   itself. A waiter reads the same field of the live process and compares for equality: equal is the holder, a
 *   different value is another program with the reused number. No clock is compared, so no clock step can make a live
 *   holder look reused.
 * - Windows and `ps` platforms report a start time fixed at process creation. `at` is the wall clock as it stood at
 *   the holder's own start, advanced monotonically (`lockStamp`), so no clock step after the holder started can put
 *   `at` before that start: a process that started more than this margin after `at` is another program. The margin
 *   covers the granularity of the start times read (one second for `ps`).
 * - A lock without `ticks` (an older toolkit's lock: the PID alone, its file time standing for `at`, or `{pid, at}`
 *   with the wall clock at the take; or a Linux holder that could not read its own ticks) is judged by the time rule
 *   above. For it, a clock stepped back by more than the margin between the holder's start and its take (Windows,
 *   `ps`), or forward by more than the margin after the take (Linux, whose start times follow the current clock),
 *   could make a live holder look reused.
 * - `host` names the operating system and machine the lock was taken on (`lockHost`). Process numbers mean nothing in
 *   another process namespace (Windows and WSL, or a host and a container, sharing one workspace), so a lock from
 *   another host is held: its holder is never judged here. A lock without `host` (an older toolkit's) counts as local.
 */
const REUSED_AFTER_MS = 2000;

const lockStamp = (platform) => (platform === 'linux' ? Date.now() : performance.timeOrigin + performance.now());

/** Field 22 of /proc/<pid>/stat (`self`: this process): the start in clock ticks since boot, or null when unread. */
async function procStartTicks(pid) {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
  } catch {
    return null;
  }
}
/** This process's own start ticks per reader: read once, at its first lock (once per process for the default reader). */
const ownStartTicks = new WeakMap();
/** The record of each lock this process holds, and of each it released but could not remove (its leftovers). */
const heldLocks = new Map();
const leftLocks = new Map();

/** The holder a lock text records, or null: the PID alone (an older Mirage lock) or JSON `{pid, at, ticks, host}`. */
function lockRecord(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (Number.isInteger(value) && value > 0) return { pid: value, at: null, ticks: null, host: null };
  if (!Number.isInteger(value?.pid) || value.pid <= 0) return null;
  const ticks = typeof value.ticks === 'string' && /^\d+$/.test(value.ticks) ? value.ticks : null;
  const host = typeof value.host === 'string' ? value.host : null;
  return { pid: value.pid, at: Number.isFinite(value.at) ? value.at : null, ticks, host };
}

/**
 * Who holds a lock file. `missing`: it is gone. `unreadable`: it cannot be read, and counts as held. Otherwise `pid`,
 * `at`, `ticks` and `host` from its record (`pid` null when it records none: its creator may still be writing it, or
 * ended before it did; `at` the file time when the record has none), `foreign` when it was taken on another `host`
 * than this one, `stale` when it is local and the recorded process has exited, `ageMs` since the file was last
 * written, measured from the file system's time, and `key`, which changes whenever the lock is replaced or rewritten.
 */
export async function lockHolder(file, { host = lockHost() } = {}) {
  let text, stat;
  try {
    [text, stat] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true, key: 'missing' };
    return { unreadable: true, pid: null, stale: false, ageMs: 0, key: 'unreadable' };
  }
  const record = lockRecord(text) ?? { pid: null, at: null, ticks: null, host: null };
  const foreign = record.host !== null && isForeignHost(record.host, host);
  return {
    ...record,
    at: record.at ?? stat.mtimeMs,
    foreign,
    stale: record.pid !== null && !foreign && !isAlive(record.pid),
    ageMs: Date.now() - stat.mtimeMs,
    key: JSON.stringify([stat.ino, stat.birthtimeMs, stat.mtimeMs, text]),
  };
}

/**
 * `reused` when the live process with a lock's PID is not its holder (the holder has gone), `held` when it is, `unread`
 * when its start could not be read (the lock is kept). Reading another process's start may start a helper process.
 */
async function lockOwnership(
  holder,
  { startTimeOf = processStartTimeMs, readTicks = procStartTicks, platform = process.platform, signal } = {},
) {
  if (holder.ticks && platform === 'linux') {
    const ticks = await readTicks(holder.pid);
    if (ticks == null) return 'unread';
    return ticks === holder.ticks ? 'held' : 'reused';
  }
  const started = await startTimeOf(holder.pid, { signal });
  if (!Number.isFinite(started) || !Number.isFinite(holder.at)) return 'unread';
  return started > holder.at + REUSED_AFTER_MS ? 'reused' : 'held';
}

/**
 * The last answer about each live PID of a record and its time: the question starts PowerShell, and the setup page polls.
 * A reused PID stays reused; a process that still ran is asked about again.
 */
const reuseAsked = new Map();
const REUSE_ASKED_AGAIN_MS = 30_000;
/**
 * The start time last read for each PID, and when it was read, for each reader of start times. A process keeps the time
 * it was created with, and a runner rewrites its record under one PID. Only the start is remembered, for as long as an
 * answer about one record stands (REUSE_ASKED_AGAIN_MS), and each record is compared with it by its own time. It
 * answers without a new read only where a new read could not answer otherwise:
 * - It is later than the record allows: a program that got the PID since started later still.
 * - It is not later, and the record is so new that no program can have started later than it allows yet.
 * For any other record the PID is read anew: the process that was read may have ended, and another program may have
 * its PID. A start that could not be read is not remembered.
 */
const startsRead = new WeakMap();
const STARTS_REMEMBERED = 256;
function startsOf(reader) {
  let starts = startsRead.get(reader);
  if (!starts) {
    starts = new Map();
    startsRead.set(reader, starts);
  }
  return starts;
}
function rememberStart(starts, pid, read) {
  starts.delete(pid);
  if (!Number.isFinite(read.started)) return;
  if (starts.size >= STARTS_REMEMBERED)
    for (const [id, { asked }] of starts) if (read.asked - asked >= REUSE_ASKED_AGAIN_MS) starts.delete(id);
  if (starts.size < STARTS_REMEMBERED) starts.set(pid, read);
}
/** Whether the process with this PID started later than `at`. A start time that cannot be read is no proof. */
export async function startedLater(
  pid,
  at,
  { startTimeOf = processStartTimeMs, platform = process.platform, signal } = {},
) {
  const key = `${pid} ${at}`;
  const last = reuseAsked.get(key);
  if (last?.reused) return true;
  const starts = startsOf(startTimeOf);
  const known = starts.get(pid);
  const now = Date.now();
  if (known && now - known.asked < REUSE_ASKED_AGAIN_MS && Number.isFinite(at)) {
    if (known.started > at + REUSED_AFTER_MS) {
      reuseAsked.set(key, { reused: true, asked: known.asked });
      return true;
    }
    if (now <= at + REUSED_AFTER_MS) return false;
  }
  if (last && now - last.asked < REUSE_ASKED_AGAIN_MS) return last.reused;
  const read = { started: await startTimeOf(pid, { signal }), asked: Date.now() };
  rememberStart(starts, pid, read);
  const reused = (await lockOwnership({ pid, at }, { startTimeOf: () => read.started, platform, signal })) === 'reused';
  reuseAsked.set(key, { reused, asked: read.asked });
  return reused;
}
/**
 * Whether another program has the PID of a record written at `at`: the process with that number started later. Asked on
 * Windows only, where a process keeps the start time it was created with, whatever the clock does since.
 */
export async function recordedPidReused(pid, at, options = {}) {
  const { platform = process.platform } = options;
  return platform === 'win32' && startedLater(pid, at, options);
}

/**
 * Whether a lock's holder is `gone` (it has exited, its live number now names another program, or the lock records no
 * holder), `held`, or `unread` (alive, its start unreadable: kept). The start of a live holder is read, and a lock
 * that records no holder is given up, only when `longHeld`: the caller has seen this lock unchanged for its guard. A
 * lock taken on another host is held: its holder can only be judged there.
 */
export async function lockVerdict(holder, longHeld, options = {}) {
  if (holder.missing || holder.stale) return 'gone';
  if (!longHeld || holder.unreadable || holder.foreign) return 'held';
  if (!holder.pid) return 'gone';
  const ownership = await lockOwnership(holder, options);
  return ownership === 'reused' ? 'gone' : ownership;
}

/** What a busy lock message adds for a holder on another host, or one whose start time was asked. */
export const lockOwnershipNote = (verdict, holder = {}) => {
  if (holder.foreign)
    return ` It was taken on ${holder.host} and can only be judged there: if no Paqvilo command is running there, remove the lock file.`;
  return verdict === 'unread' ? ' Its start time could not be read, so the lock is kept.' : '';
};

/** Takes this process's own leftover lock again when it still holds exactly the record this process wrote. */
async function retakeLeftover(file) {
  const text = leftLocks.get(file);
  if (text === undefined) return false;
  let current;
  try {
    current = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && leftLocks.get(file) === text) leftLocks.delete(file);
    return false;
  }
  // Another call in this process may have taken it while this one read it.
  if (leftLocks.get(file) !== text) return false;
  leftLocks.delete(file);
  if (current !== text) return false;
  heldLocks.set(file, text);
  return true;
}

/**
 * Creates the lock `file` exclusively, holding this process's record; false when it exists (or Windows refuses it:
 * `refused` receives that error). A lock this process left behind because its removal failed is its own and nobody is
 * inside it, so it is taken again as it stands. A file whose record cannot be written is removed before the error is
 * thrown, so it cannot block anyone.
 */
export async function createHeld(
  file,
  { platform = process.platform, readTicks = procStartTicks, host = lockHost(), refused } = {},
) {
  const key = path.resolve(file);
  const record = { pid: process.pid, at: lockStamp(platform) };
  if (platform === 'linux') {
    if (!ownStartTicks.has(readTicks)) ownStartTicks.set(readTicks, readTicks('self'));
    const ticks = await ownStartTicks.get(readTicks);
    if (ticks) record.ticks = ticks;
  }
  record.host = host;
  const text = JSON.stringify(record);
  let handle;
  try {
    handle = await fs.open(file, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
    refused?.(error);
    return retakeLeftover(key);
  }
  try {
    await handle.writeFile(text).finally(() => handle.close());
  } catch (error) {
    await fs.rm(file, { force: true }).catch(() => {});
    throw error;
  }
  // A leftover removed by someone else is no longer this process's: only the record it holds now is.
  leftLocks.delete(key);
  heldLocks.set(key, text);
  return true;
}

/** Removals of a lock that Windows refuses while another program has the file open, tried before giving up. */
const RELEASE_ATTEMPTS = 10;

/**
 * Removes a lock this process holds. A removal refused while another program has the file open is retried a bounded
 * number of times. One that still fails is reported once through `warn`, never thrown, so it cannot replace the result
 * or the error of the locked work; the lock is then this process's leftover, which its next `createHeld` takes again.
 */
export async function releaseHeld(file, warn) {
  const key = path.resolve(file);
  const text = heldLocks.get(key);
  heldLocks.delete(key);
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rm(file, { force: true });
      return;
    } catch (error) {
      if (REPLACE_REFUSED.has(error.code) && attempt < RELEASE_ATTEMPTS) {
        await delay(20 * attempt);
        continue;
      }
      if (text !== undefined) leftLocks.set(key, text);
      warn(
        `Could not remove the lock file ${file} (${error.code ?? error.message}). This process takes it again for its next update; if no Paqvilo command is running, remove that file by hand.`,
      );
      return;
    }
  }
}

/**
 * Removes `lock` if it is still the lock judged gone (the same `key`). One breaker at a time holds `<lock>.breaking`,
 * created like a lock, so a lock another waiter has taken in the meantime is never removed and nothing is ever put
 * back. Returns `{removed: true}` when this call removed it (the caller then competes for the lock as usual), `{}` when
 * the lock has changed, `{refused}` when Windows refused its removal, or `{busy, verdict, refused}` for a breaker
 * another call holds: `breakerVerdict(busy)` judges it, and a breaker judged gone is removed when it is still
 * unchanged (`refused` when Windows refused that). A refusal is returned, not thrown: the caller tries again under its
 * guard.
 */
export async function breakStaleLock(lock, key, { breakerVerdict, warn, ...options } = {}) {
  const breaker = `${lock}.breaking`;
  if (!(await createHeld(breaker, options))) {
    const busy = await lockHolder(breaker, options);
    const verdict = await breakerVerdict(busy);
    const remove = verdict === 'gone' && !busy.missing && (await lockHolder(breaker, options)).key === busy.key;
    return { busy, verdict, refused: remove ? await refusedRemoval(breaker) : null };
  }
  try {
    if ((await lockHolder(lock, options)).key !== key) return {};
    const refused = await refusedRemoval(lock);
    return refused ? { refused } : { removed: true };
  } finally {
    await releaseHeld(breaker, warn);
  }
}

/** Removes `file`; null when it is gone, or the error when Windows refused it while another program has it open. */
async function refusedRemoval(file) {
  try {
    await fs.rm(file, { force: true });
    return null;
  } catch (error) {
    if (!REPLACE_REFUSED.has(error.code)) throw error;
    return error;
  }
}

/** Why a waiter gives up on `<lock>.breaking` at its guard, from what `breakStaleLock` returned. */
function breakerStuck(lock, { busy, verdict, refused }) {
  const breaker = `${lock}.breaking`;
  if (busy.missing)
    return `Could not create ${breaker}, which is needed to remove the abandoned Mirage ownership lock ${lock}: the folder refuses new files. Make the folder writable, or remove ${lock} if no Paqvilo command is running, and run the command again.`;
  if (refused)
    return `Could not remove ${breaker}, left by process ${busy.pid ?? 'unknown'}, which has ended (${refused.code}): another program keeps it open. Close that program, or remove both files if no Paqvilo command is running, and run the command again.`;
  return `The Mirage ownership lock ${lock} is being removed by process ${busy.pid ?? 'unknown'}, which has not finished for ${OWNERSHIP_LOCK_HANG_GUARD / 1000} s: ${breaker}.${lockOwnershipNote(verdict, busy)} If no Paqvilo command is running, remove both files and run the command again.`;
}

function lockStuck(lock, holder, verdict) {
  if (holder.missing)
    return `Could not create the Mirage ownership lock in ${path.dirname(lock)}: the folder refuses new files. Make it writable and run the command again.`;
  return `The Mirage ownership records stayed locked by process ${holder.pid ?? 'unknown'} for ${OWNERSHIP_LOCK_HANG_GUARD / 1000} s: ${lock}.${lockOwnershipNote(verdict, holder)} If no Paqvilo command is running, remove that lock file and run the command again.`;
}

function checkBreakerProgress(lock, broken, longHeld, breakerWatched) {
  // A breaker that is not removing the lock (held, missing although its create was refused, or ended but not
  // removable) counts against the breaker guard; a refused removal of the lock itself against the lock's guard.
  const stuck = broken.busy && (broken.verdict !== 'gone' || broken.busy.missing || broken.refused);
  if (stuck && breakerWatched(broken.busy.key)) throw new Error(breakerStuck(lock, broken));
  if (!broken.busy && broken.refused && longHeld)
    throw new Error(
      `Could not remove the abandoned Mirage ownership lock ${lock} (${broken.refused.code}): another program keeps it open. Close that program, or remove that lock file, and run the command again.`,
      { cause: broken.refused },
    );
}

/** True once this waiter has seen the same lock (`key`) for the hang guard on its own monotonic `clock`. */
function lockWatch(clock) {
  let watched, since;
  return (key) => {
    if (key !== watched) [watched, since] = [key, clock()];
    return clock() - since > OWNERSHIP_LOCK_HANG_GUARD;
  };
}

const reportLockWarning = (message) => console.error(`mirage   ${message}`);

/**
 * Runs `action` holding the ownership lock (`<sessions file>.lock`, created exclusively), so toolkit commands in other
 * processes cannot interleave their read-modify-write with this one. A lock whose holder has exited is taken over at
 * once; a live holder's lock never is. The hang guard is this waiter's own: once it has seen the same lock unchanged
 * for the guard on its monotonic `clock`, it takes the lock if it is free at that moment, takes it over when its live
 * number now names another program or it records no holder, and otherwise ends with an error naming the holder. A
 * lock taken by another waiter restarts the guard, so the wait ends when this waiter takes the lock or one lock has
 * stayed for the whole guard. While another waiter removes a lock, this one waits for that under the same guard for
 * `<lock>.breaking`; that guard also ends a breaker the folder refuses to create, or an ended breaker's file Windows
 * refuses to remove. A lock whose removal Windows refuses is tried again until the lock's own guard ends.
 */
export async function withOwnershipLock(
  paths,
  action,
  { signal, clock = () => performance.now(), warn = reportLockWarning, ...options } = {},
) {
  const lock = `${paths.ownershipFile}.lock`;
  await fs.mkdir(path.dirname(lock), { recursive: true });
  const lockOptions = { ...options, signal, warn };
  const lockWatched = lockWatch(clock),
    breakerWatched = lockWatch(clock);
  const breakerVerdict = (busy) => lockVerdict(busy, breakerWatched(busy.key), lockOptions);
  let judged = {};
  for (;;) {
    signal?.throwIfAborted();
    if (await createHeld(lock, lockOptions)) break;
    const holder = await lockHolder(lock, lockOptions);
    const longHeld = lockWatched(holder.key);
    // A lock that is free at the moment the guard ends is taken, not reported.
    if (longHeld && (await createHeld(lock, lockOptions))) break;
    if (judged.key !== holder.key || judged.longHeld !== longHeld)
      judged = { key: holder.key, longHeld, verdict: await lockVerdict(holder, longHeld, lockOptions) };
    if (!holder.missing && judged.verdict === 'gone') {
      const broken = await breakStaleLock(lock, holder.key, { ...lockOptions, breakerVerdict });
      if (broken.removed) continue;
      checkBreakerProgress(lock, broken, longHeld, breakerWatched);
    } else if (longHeld) throw new Error(lockStuck(lock, holder, judged.verdict));
    await delay(20 + Math.floor(Math.random() * 40), undefined, { signal }); // NOSONAR: pseudo-random value for simulation, not a secret
  }
  try {
    signal?.throwIfAborted();
    return await action();
  } finally {
    await releaseHeld(lock, warn);
  }
}

/**
 * Read-modify-write, so entries added meanwhile by another toolkit command are retained. Updates
 * are queued within this process and locked across processes: Mirages starting at once, from
 * one command or several, must not lose a record. The remaining options reach the lock: `clock` (monotonic, for its
 * guard), `warn` (a lock that could not be removed), `startTimeOf`, `readTicks` and `platform` (whose lock it is).
 */
const ownershipUpdates = new Map();
export async function updateOwnedSessions(paths, change, { signal, ...lockOptions } = {}) {
  const key = path.resolve(paths.ownershipFile);
  const previous = ownershipUpdates.get(key) ?? Promise.resolve();
  const run = abortable(previous, signal).then(() =>
    withOwnershipLock(
      paths,
      async () => {
        const next = await change(await ownedSessions(paths));
        await saveOwnedSessions(paths, next, { signal });
        return next;
      },
      { signal, ...lockOptions },
    ),
  );
  // A cancelled queued caller returns promptly, but later updates must still
  // wait for its predecessor rather than overtaking an active publication.
  ownershipUpdates.set(
    key,
    Promise.allSettled([previous, run]).then(() => {}),
  );
  return run;
}
