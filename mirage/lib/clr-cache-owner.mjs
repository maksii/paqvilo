// Who owns a CLR folder in the plug-in cache (.paqvilo/plugin-assemblies). A stop removes its own folders; a killed process
// cannot, so the next start removes the folders whose process has ended.
//
// The name of each folder carries a tag, `clr-pool-<tag>-xxxxxx`, and `owner-<tag>.json` beside it records the process: its
// host, PID and start identity (the PID alone may name another process later). The record is written before the first folder,
// so a folder that another start can see always has its record. It is not inside the folder, because the content of a CLR
// folder is checked against an exact list of files before every run.
//
// The record first names the host and the PID only: Windows starts PowerShell to read a start time, and the folder does not
// wait for it. A record without a start time keeps its folders for as long as a process has its PID, so nothing is removed
// too early. The start time is read once per process, beside its work, and written into the records afterwards. A
// process that ends before the answer does not wait for it: its records stay without a start time.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isAlive, isForeignHost, lockHost, processIdentityAsync } from '../../lense/process-identity.mjs';
import { createFolderUsers } from './clr-folder-users.mjs';

const DIRECTORY = /^clr-(?:pool|run|[0-9a-f]{32}|[0-9a-f]{64})-(?:([0-9a-f]{8})-)?[A-Za-z0-9]{6}$/;
const RECORD = /^owner-([0-9a-f]{8})\.json$/;
const recordFile = (root, tag) => path.join(root, `owner-${tag}.json`);

let machine;
/** macOS changes its host name with the network, so a record there also carries a hash of the hardware identity. */
function machineOf() {
  if (process.platform !== 'darwin') return null;
  if (machine === undefined) {
    const read = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.uuid'], { encoding: 'utf8' });
    const id = read.status === 0 && read.stdout.trim();
    machine = id ? crypto.createHash('sha256').update(`paqvilo-clr-cache ${id}`).digest('hex').slice(0, 32) : null;
  }
  return machine;
}

// ---- the start times of processes
//
// What this process knows about the start times it read, by the reader (processIdentityAsync; a test names its own):
// - `reads`: the read of a PID that is in progress. Every sweep that asks for the PID meanwhile waits for the same answer.
// - `known`: the last answer for a PID. A process keeps its start time for as long as it runs, so an answer that equals
//   the recorded one still says "the owner runs" a while later, and no further read is needed. It is used in that
//   direction only: an answer that differs from a record is always read again, because the PID may have got a new process
//   since. If the remembered process ended and another one has its PID by now, its folders stay until the answer is too
//   old, which delays a removal and never causes one.
const readers = new WeakMap();
const KNOWN_START_MS = 5 * 60 * 1000;

function startsOf(identityOf) {
  if (!readers.has(identityOf)) readers.set(identityOf, { identityOf, reads: new Map(), known: new Map(), own: null });
  return readers.get(identityOf);
}

/** The start time last read for `pid`, or null; the one of this process does not grow old. `now` is a time in ms. */
function knownStart(starts, pid, now) {
  const answer = starts.known.get(pid);
  if (!answer) return null;
  // The clock of a computer may be set in either direction.
  if (pid === process.pid || Math.abs(now - answer.at) < KNOWN_START_MS) return answer.identity;
  starts.known.delete(pid);
  return null;
}

/**
 * Joins the read of the start time of `pid`, which begins with its first user. `leave()` gives the answer up: the read
 * ends when its last user has left, so no reader program runs for nobody.
 */
function joinRead(starts, pid) {
  let read = starts.reads.get(pid);
  if (!read) {
    const stopped = new AbortController();
    read = { users: 0, stopped };
    // The start time of this process is wanted, not waited for: its read does not keep the process running.
    const options = { signal: stopped.signal, ...(pid === process.pid && { unref: true }) };
    read.answer = (async () => starts.identityOf(pid, options))()
      .catch(() => null)
      .then((identity) => {
        if (starts.reads.get(pid) === read) starts.reads.delete(pid);
        if (stopped.signal.aborted) return null;
        if (identity && pid === process.pid) starts.known.set(pid, { identity });
        return identity;
      });
    starts.reads.set(pid, read);
  }
  read.users += 1;
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    read.users -= 1;
    if (read.users > 0 || starts.reads.get(pid) !== read) return;
    starts.reads.delete(pid);
    read.stopped.abort();
  };
  return { answer: read.answer, leave };
}

/** The start time of `pid`, read once for every sweep that asks meanwhile; null for a sweep whose `signal` is aborted. */
function readStart(starts, pid, signal) {
  if (signal?.aborted) return Promise.resolve(null);
  const { answer, leave } = joinRead(starts, pid);
  if (!signal) return answer;
  return new Promise((resolve) => {
    const abandon = () => {
      leave();
      resolve(null);
    };
    signal.addEventListener('abort', abandon, { once: true });
    void answer.then((identity) => {
      signal.removeEventListener('abort', abandon);
      resolve(identity);
    });
  });
}

// ---- the records of this process

// The tag this process uses in each cache folder.
const tags = new Map();
// The records of this process that do not name its start time yet, with the reader that will name it.
const unnamed = new Map();
// Room in a new record for the start time, so that naming it later rewrites the record in place and in one write: a reader
// sees the record without the start time or with it, never a file that is empty or half written.
const START_ROOM = 96;

/** The record of this process as bytes: with room for a start time, or filled with spaces to `length` (null: too long). */
function recordBytes(identity, length) {
  const own = machineOf();
  const record = { host: lockHost(), ...(own && { machine: own }), pid: process.pid, ...(identity && { identity }) };
  const bytes = Buffer.from(JSON.stringify(record));
  const startRoom = identity ? 0 : START_ROOM;
  const room = length === undefined ? startRoom : length - bytes.length;
  return room < 0 ? null : Buffer.concat([bytes, Buffer.alloc(room, ' ')]);
}

function nameStart(file, identity) {
  let descriptor;
  try {
    descriptor = fsSync.openSync(file, 'r+');
    const bytes = recordBytes(identity, fsSync.fstatSync(descriptor).size);
    if (bytes) fsSync.writeSync(descriptor, bytes, 0, bytes.length, 0);
  } catch {
    /* The record went with its last folder, or cannot be written: without a start time a live PID keeps the folders. */
  } finally {
    if (descriptor !== undefined) fsSync.closeSync(descriptor);
  }
}

/**
 * Reads the start time of this process, once, for the records that do not name it yet. The read is not given up when the
 * records go: a process that makes a folder for each run would begin it again each time. Its answer serves every later
 * record of the process.
 */
function nameStartLater(starts, file) {
  unnamed.set(file, starts);
  starts.own ??= joinRead(starts, process.pid).answer.then((identity) => {
    starts.own = null;
    // Without an answer the records stay as they are, and the next record asks again.
    if (!identity) return;
    for (const [record, reader] of unnamed) {
      if (reader !== starts) continue;
      unnamed.delete(record);
      nameStart(record, identity);
    }
  });
}

function ownTag(root, identityOf) {
  const known = tags.get(root);
  if (known && fsSync.existsSync(recordFile(root, known))) return known;
  if (known) unnamed.delete(recordFile(root, known));
  const starts = startsOf(identityOf);
  const tag = crypto.randomBytes(4).toString('hex'),
    file = recordFile(root, tag),
    identity = knownStart(starts, process.pid);
  fsSync.writeFileSync(file, recordBytes(identity), { flag: 'wx' });
  tags.set(root, tag);
  if (!identity) nameStartLater(starts, file);
  return tag;
}

/**
 * Creates a new folder `<prefix><tag>-xxxxxx` in the cache folder `root` that names this process as its owner. `identityOf`
 * reads the start time of a process as processIdentityAsync does.
 */
export const makeClrDirectory = (root, prefix, { identityOf = processIdentityAsync } = {}) =>
  fsSync.mkdtempSync(path.join(root, `${prefix}${ownTag(root, identityOf)}-`));

/** After a folder of this process was removed: its owner record goes with the last one. */
export function releaseClrDirectory(directory) {
  const root = path.dirname(directory),
    tag = tags.get(root);
  if (!tag) return;
  try {
    if (fsSync.readdirSync(root).some((name) => DIRECTORY.exec(name)?.[1] === tag)) return;
    tags.delete(root);
    unnamed.delete(recordFile(root, tag));
    fsSync.rmSync(recordFile(root, tag), { force: true });
  } catch {
    /* A record that stays is removed by the first start after this process ended. */
  }
}

async function readRecord(root, tag) {
  const read = async () => {
    const record = JSON.parse(await fs.readFile(recordFile(root, tag), 'utf8'));
    return typeof record?.host === 'string' && Number.isInteger(record.pid) ? record : null;
  };
  // Read again once: the owner may be writing its start time into the record at this moment.
  return read().catch(() => read().catch(() => null));
}

/** Whether the recorded process has ended. A process in doubt counts as running. */
async function ownerEnded(record, { signal, starts, now }) {
  const here = record.host === lockHost() || (Boolean(record.machine) && record.machine === machineOf());
  if (!here && isForeignHost(record.host)) return false;
  // Another host name that is not foreign: a container that has ended (process-identity.mjs).
  if (!here || !isAlive(record.pid)) return true;
  if (!record.identity) return false;
  // The start time read a while ago is the recorded one: the owner runs.
  if (knownStart(starts, record.pid, now) === record.identity) return false;
  const identity = await readStart(starts, record.pid, signal);
  if (identity && record.pid !== process.pid) starts.known.set(record.pid, { identity, at: now });
  // Null: the process ended meanwhile, or its start could not be read.
  return identity === null ? !isAlive(record.pid) : identity !== record.identity;
}

/** The owner tag a directory entry names: '' for a folder without one, null for an entry that is not of this cache. */
function tagOf(entry) {
  if (entry.isFile()) return RECORD.exec(entry.name)?.[1] ?? null;
  const folder = entry.isDirectory() ? DIRECTORY.exec(entry.name) : null;
  return folder ? (folder[1] ?? '') : null;
}

/** The CLR folders in `root` by the tag of their owner, with an empty list for a record alone. */
async function foldersByTag(root) {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const folders = new Map();
  for (const entry of entries) {
    const tag = tagOf(entry);
    if (tag === null) continue;
    if (!folders.has(tag)) folders.set(tag, []);
    if (entry.isDirectory()) folders.get(tag).push(entry.name);
  }
  return folders;
}

// What a removal answers while another program has a file of the folder open, as fs.rm retries it by itself.
const HELD_CODES = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);
// The further attempts to remove a held folder and the delay before the first of them, which grows by itself each time:
// 1.5 s in all, whatever the folder holds.
const REMOVAL_RETRIES = 5;
const REMOVAL_RETRY_MS = 100;

/**
 * Removes one folder; false when another process still holds it open. The host of a killed process ends by itself; until
 * then Windows refuses to remove the files it runs from. Each attempt is one whole removal that does not retry by itself:
 * the `maxRetries` of fs.rm retries at every level of the folder, which multiplies the wait by the depth of a held file.
 */
async function removeFolder(directory, { remove, wait, signal }) {
  for (let attempt = 1; ; attempt++) {
    try {
      await remove(directory, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (!HELD_CODES.has(error?.code) || attempt > REMOVAL_RETRIES || signal?.aborted) return false;
      try {
        await wait(attempt * REMOVAL_RETRY_MS, signal);
      } catch {
        return false; // An aborted sweep begins no further attempt.
      }
    }
  }
}

/**
 * Removes a folder that names no owner. It first gets a name of this process: Windows refuses that while a process has a file
 * of the folder open, so a folder in use is never removed in part, and other starts leave it to this one.
 */
async function removeUnowned(root, name, sweep) {
  let claimed;
  try {
    claimed = path.join(
      root,
      `clr-run-${ownTag(root, sweep.starts.identityOf)}-${crypto.randomBytes(3).toString('hex')}`,
    );
    sweep.rename(path.join(root, name), claimed);
  } catch {
    if (claimed) releaseClrDirectory(claimed);
    return false;
  }
  const gone = await removeFolder(claimed, sweep);
  releaseClrDirectory(claimed);
  return gone;
}

/** Removes the folders of a process that has ended, then its record. */
async function sweepOwned(root, tag, names, sweep) {
  const { removed, held, signal } = sweep;
  for (const name of names) {
    if (signal?.aborted) return;
    ((await removeFolder(path.join(root, name), sweep)) ? removed : held).push(name);
  }
  // The record goes last, so a folder that is still held keeps the proof that its process has ended.
  if (names.every((name) => removed.includes(name)))
    await fs.rm(recordFile(root, tag), { force: true }).catch(() => {});
}

/** Removes the folders without a readable record that certainly no process uses, then the record that cannot be read. */
async function sweepUnowned(root, tag, names, sweep) {
  const { users, removed, held, kept, signal } = sweep;
  for (const name of names) {
    const { state, pids } = await users(name);
    if (signal?.aborted) return;
    if (state === 'unused') ((await removeUnowned(root, name, sweep)) ? removed : held).push(name);
    if (state === 'unknown') kept.push({ name, pids });
  }
  if (signal?.aborted || !tag || !names.every((name) => removed.includes(name))) return;
  if ((await users(`owner-${tag}.json`)).state === 'unused')
    await fs.rm(recordFile(root, tag), { force: true }).catch(() => {});
}

// The folders of this process are judged as any others, by their record: it names a live PID, without a start time at
// first and then with the one this process knows, so they stay and nothing is read for them.
async function sweepOwner(root, [tag, names], sweep) {
  const record = tag ? await readRecord(root, tag) : null;
  if (!record) return sweepUnowned(root, tag, names, sweep);
  if (await ownerEnded(record, sweep)) await sweepOwned(root, tag, names, sweep);
}

/**
 * Removes the CLR folders in `root` whose owner process has ended and those without a record that no process uses. Returns
 * the names it `removed`, those another process still holds open (`held`, Windows) and those without a record that a live
 * process may use (`kept`, as `{ name, pids }`); the next start tries `held` and `kept` again. It never rejects. Several
 * starts may sweep one folder at the same time. An aborted `signal` ends its reads of processes and starts no further
 * removal; one in progress goes on, and if this process ends first, the owner record that is still there lets the next start
 * finish it.
 *
 * A start time is read only for a record whose PID a live process has, once for all the sweeps of this process that ask at
 * the same time, and an answer that equals the record is remembered for a few minutes: the starts of a process that follow
 * each other read each live owner once. A sweep does not read the start time of this process for its own folders.
 *
 * `now` and `bootedAt` are times in ms; `identityOf` reads the start time of a process as processIdentityAsync does;
 * `wait(ms, signal)` is the delay before a further attempt to remove a held folder; `users` goes to createFolderUsers.
 */
export async function sweepClrDirectories(
  root,
  {
    now = Date.now(),
    bootedAt = Date.now() - os.uptime() * 1000,
    remove = fs.rm,
    rename = fsSync.renameSync,
    signal,
    identityOf = processIdentityAsync,
    wait = (milliseconds, stopped) => delay(milliseconds, undefined, { signal: stopped }),
    ...users
  } = {},
) {
  const swept = { removed: [], held: [], kept: [] };
  const folders = await foldersByTag(root);
  const sweep = {
    users: createFolderUsers(root, { now, bootedAt, signal, ...users }),
    remove,
    rename,
    wait,
    signal,
    now,
    starts: startsOf(identityOf),
    ...swept,
  };
  for (const owner of folders) {
    if (signal?.aborted) break;
    await sweepOwner(root, owner, sweep);
  }
  return swept;
}
