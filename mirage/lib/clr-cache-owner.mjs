// Who owns a CLR folder in the plug-in cache (.paqvilo/plugin-assemblies). A stop removes its own folders; a killed process
// cannot, so the next start removes the folders whose process has ended.
//
// The name of each folder carries a tag, `clr-pool-<tag>-xxxxxx`, and `owner-<tag>.json` beside it records the process: its
// host, PID and start identity (the PID alone may name another process later). The record is written before the first folder,
// so a folder that another start can see always has its record. It is not inside the folder, because the content of a CLR
// folder is checked against an exact list of files before every run.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isAlive,
  isForeignHost,
  lockHost,
  processIdentity,
  processIdentityAsync,
} from '../../lense/process-identity.mjs';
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

// The tag this process uses in each cache folder.
const tags = new Map();

function ownTag(root) {
  const known = tags.get(root);
  if (known && fsSync.existsSync(recordFile(root, known))) return known;
  const tag = crypto.randomBytes(4).toString('hex');
  const own = machineOf();
  const record = {
    host: lockHost(),
    ...(own && { machine: own }),
    pid: process.pid,
    identity: processIdentity(process.pid),
  };
  fsSync.writeFileSync(recordFile(root, tag), JSON.stringify(record), { flag: 'wx' });
  tags.set(root, tag);
  return tag;
}

/** Creates a new folder `<prefix><tag>-xxxxxx` in the cache folder `root` that names this process as its owner. */
export const makeClrDirectory = (root, prefix) => fsSync.mkdtempSync(path.join(root, `${prefix}${ownTag(root)}-`));

/** After a folder of this process was removed: its owner record goes with the last one. */
export function releaseClrDirectory(directory) {
  const root = path.dirname(directory),
    tag = tags.get(root);
  if (!tag) return;
  try {
    if (fsSync.readdirSync(root).some((name) => DIRECTORY.exec(name)?.[1] === tag)) return;
    tags.delete(root);
    fsSync.rmSync(recordFile(root, tag), { force: true });
  } catch {
    /* A record that stays is removed by the first start after this process ended. */
  }
}

async function readRecord(root, tag) {
  try {
    const record = JSON.parse(await fs.readFile(recordFile(root, tag), 'utf8'));
    return typeof record?.host === 'string' && Number.isInteger(record.pid) ? record : null;
  } catch {
    return null;
  }
}

/** Whether the recorded process has ended. A process in doubt counts as running. */
async function ownerEnded(record, signal) {
  const here = record.host === lockHost() || (Boolean(record.machine) && record.machine === machineOf());
  if (!here && isForeignHost(record.host)) return false;
  // Another host name that is not foreign: a container that has ended (process-identity.mjs).
  if (!here || !isAlive(record.pid)) return true;
  if (!record.identity) return false;
  const identity = await processIdentityAsync(record.pid, { signal });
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

/** Removes one folder; false when another process still holds it open. */
async function removeFolder(directory, remove) {
  try {
    // The host of a killed process ends by itself; until then Windows refuses to remove the files it runs from.
    await remove(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes a folder that names no owner. It first gets a name of this process: Windows refuses that while a process has a file
 * of the folder open, so a folder in use is never removed in part, and other starts leave it to this one.
 */
async function removeUnowned(root, name, { remove, rename }) {
  let claimed;
  try {
    claimed = path.join(root, `clr-run-${ownTag(root)}-${crypto.randomBytes(3).toString('hex')}`);
    rename(path.join(root, name), claimed);
  } catch {
    if (claimed) releaseClrDirectory(claimed);
    return false;
  }
  const gone = await removeFolder(claimed, remove);
  releaseClrDirectory(claimed);
  return gone;
}

/** Removes the folders of a process that has ended, then its record. */
async function sweepOwned(root, tag, names, { remove, removed, held, signal }) {
  for (const name of names) {
    if (signal?.aborted) return;
    ((await removeFolder(path.join(root, name), remove)) ? removed : held).push(name);
  }
  // The record goes last, so a folder that is still held keeps the proof that its process has ended.
  if (names.every((name) => removed.includes(name)))
    await fs.rm(recordFile(root, tag), { force: true }).catch(() => {});
}

/** Removes the folders without a readable record that certainly no process uses, then the record that cannot be read. */
async function sweepUnowned(root, tag, names, { users, removed, held, kept, signal, ...files }) {
  for (const name of names) {
    const { state, pids } = await users(name);
    if (signal?.aborted) return;
    if (state === 'unused') ((await removeUnowned(root, name, files)) ? removed : held).push(name);
    if (state === 'unknown') kept.push({ name, pids });
  }
  if (signal?.aborted || !tag || !names.every((name) => removed.includes(name))) return;
  if ((await users(`owner-${tag}.json`)).state === 'unused')
    await fs.rm(recordFile(root, tag), { force: true }).catch(() => {});
}

async function sweepOwner(root, [tag, names], sweep) {
  const record = tag ? await readRecord(root, tag) : null;
  if (!record) return sweepUnowned(root, tag, names, sweep);
  if (await ownerEnded(record, sweep.signal)) await sweepOwned(root, tag, names, sweep);
}

/**
 * Removes the CLR folders in `root` whose owner process has ended and those without a record that no process uses. Returns
 * the names it `removed`, those another process still holds open (`held`, Windows) and those without a record that a live
 * process may use (`kept`, as `{ name, pids }`); the next start tries `held` and `kept` again. It never rejects. Several
 * starts may sweep one folder at the same time. An aborted `signal` ends its reads of processes and starts no further
 * removal; one in progress goes on, and if this process ends first, the owner record that is still there lets the next start
 * finish it. `now` and `bootedAt` are times in ms; `users` goes to createFolderUsers.
 */
export async function sweepClrDirectories(
  root,
  {
    now = Date.now(),
    bootedAt = Date.now() - os.uptime() * 1000,
    remove = fs.rm,
    rename = fsSync.renameSync,
    signal,
    ...users
  } = {},
) {
  const swept = { removed: [], held: [], kept: [] };
  const folders = await foldersByTag(root);
  // Windows starts PowerShell to read a start time. Read now, it does not delay the first plug-in run (ownTag).
  if (process.platform === 'win32') void processIdentityAsync(process.pid, { signal });
  const sweep = {
    users: createFolderUsers(root, { now, bootedAt, signal, ...users }),
    remove,
    rename,
    signal,
    ...swept,
  };
  for (const owner of folders) {
    if (signal?.aborted) break;
    await sweepOwner(root, owner, sweep);
  }
  return swept;
}
