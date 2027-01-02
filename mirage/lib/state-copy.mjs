import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CAPTURED_WEB_FILES } from './captured-web-files.mjs';
import { DataError } from './data-error.mjs';
import { restrictToCurrentUserAsync, VAULT_KEY_FILE } from './flow-vault.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { assertOfflineState, SESSION_FILE } from './offline-state.mjs';
import { NO_LINKS } from '../../lense/local-file.mjs';
import { copyRecordDirectory, renameThroughSharingHoldsAsync } from './record-file-lease.mjs';
import { syncDirectory } from './record-page-file.mjs';
import { requiredArgument } from './required-argument.mjs';
import { keepFolder, keepOriginal } from './start-writes.mjs';
import { claimStateFile, stateFileHolder } from './state-file-claim.mjs';
import { stateVersionError } from './state-import.mjs';
import { assertStateFile, stateFileSignature } from './state-storage.mjs';
import { packJournalOf } from './transactional-files.mjs';

/*
 * What belongs to a state besides its file. The record pages lie at `<state file>.records`; the rest lies in the folder
 * of the state file, under one name for every state file of that folder. Not copied, because a runtime makes them again
 * or they describe one run: the local CA certificate, built connector scripts, evidence, traces, logs and discovery files.
 */
const DATA = ['blobs', 'azure-endpoints'];
// Fingerprinted copies of sources and assets: what the destination folder already has stays.
const CACHES = ['cache', 'assets', CAPTURED_WEB_FILES];
// What a storage root holds that is the state folder itself (storage-local-disk.mjs).
const STORAGE_ROOT_CONTENT = ['objects', 'index.json', 'staging'];
const RECORDS = '.records';
const PLACING = 'placing.json';
// The name whose claim lets one copy at a time into a folder; no file of this name exists.
const FOLDER_CLAIM = '.state-copy';
const FOLDER_WAIT_MS = 60_000;
const LIVE_ATTEMPTS = 10;

const failure = (message, code) => new DataError(message, 409, code);
const taken = (file) =>
  failure(
    `A state was not copied: ${file} exists already. Copy into another folder, or remove what the earlier state left there.`,
    'StateFileExists',
  );
const info = (file) =>
  fs.stat(file, { bigint: true }).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
const identityOf = (found) => `${found.dev}:${found.ino}`;
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const remove = (file) => fs.rm(file, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** The names of storage roots in the folder of the state `from`; `roots` are paths relative to that folder, or absolute. */
function storageRootNames(from, roots) {
  const folder = path.dirname(from);
  return roots.flatMap((root) => {
    const file = path.resolve(folder, root);
    if (!inside(folder, file))
      throw new TypeError(`The storage root ${root} is not in the folder of the state file ${from}.`);
    return path.relative(folder, file) || STORAGE_ROOT_CONTENT;
  });
}

/** What belongs to the state `from`, as names beside it paired with names beside `to`. The key comes last. */
function partsOf(from, to, storageRoots) {
  const shared = [...DATA];
  for (const name of storageRootNames(from, storageRoots).sort())
    if (!shared.some((other) => inside(other, name))) shared.push(name);
  return [
    [path.basename(from) + RECORDS, path.basename(to) + RECORDS],
    ...[...shared, VAULT_KEY_FILE].map((name) => [name, name]),
  ];
}

async function syncFile(file) {
  try {
    const handle = await fs.open(file, process.platform === 'win32' ? 'r+' : 'r');
    await handle.sync().finally(() => handle.close());
  } catch (error) {
    // Windows syncs only through a writable handle, which a read-only file does not give.
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
  }
}

/** Copies one file. A running Mirage may have removed it meanwhile: what its state still names stays in place. */
async function copyFile(from, to, durable) {
  try {
    await fs.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
  } catch (error) {
    if (error.code === 'ENOENT' && !(await info(from))) return;
    throw error;
  }
  if (durable) await syncFile(to);
}

/** Copies a file or folder. A link is followed: the copy must not lead back to the source. */
async function copyContent(from, to, durable) {
  const source = await info(from);
  if (source?.isFile()) return copyFile(from, to, durable);
  if (!source?.isDirectory()) return;
  await fs.mkdir(to, { mode: 0o700 });
  const names = await fs.readdir(from).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of names) await copyContent(path.join(from, name), path.join(to, name), durable);
  if (durable) syncDirectory(to);
}

/** Copies the key file so that only the current user can read it: on Windows no key bytes exist before its ACL is set. */
async function copyKey(from, to, durable) {
  if (process.platform === 'win32') {
    await fs.writeFile(to, '', { flag: 'wx' });
    await restrictToCurrentUserAsync(to);
    await fs.writeFile(to, await fs.readFile(from));
  } else {
    await fs.copyFile(from, to);
    await fs.chmod(to, 0o600);
  }
  if (durable) await syncFile(to);
}

/** The other files of `folder`, by signature. A session file only says that some runtime started. */
async function otherFiles(folder, own) {
  const files = {};
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (!entry.isFile() || own.includes(entry.name) || SESSION_FILE.test(entry.name)) continue;
    const found = await info(path.join(folder, entry.name));
    if (found) files[entry.name] = stateFileSignature(found);
  }
  return files;
}

/** What an interrupted copy may have put in place, or null when it had not started to. */
async function placingRecord(staging) {
  try {
    return JSON.parse(await fs.readFile(path.join(staging, PLACING), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * Removes what a copy to `to` put in place before it failed or was killed: only the very files it placed, and data that
 * other states share only while no other file of the folder changed, since another state may use that data by now.
 */
async function clearInterrupted(to) {
  const folder = path.dirname(to),
    staging = to + '.copying';
  const record = (await info(to)) ? null : await placingRecord(staging);
  if (record) {
    const others = await otherFiles(folder, Object.keys(record.placed));
    const alone = JSON.stringify(others) === JSON.stringify(record.others);
    for (const [name, identity] of Object.entries(record.placed)) {
      const file = path.join(folder, name);
      if (!inside(folder, file) || !(alone || name === path.basename(to) + RECORDS)) continue;
      const found = await info(file);
      if (found && identityOf(found) === identity) await remove(file);
    }
  }
  await remove(staging);
}

/** The file `from`, which must exist. */
async function sourceInfo(from) {
  const found = await info(from);
  if (!found?.isFile()) throw new DataError(`There is no state file ${from} to copy.`, 404, 'StateFileNotFound');
  return found;
}

/** Refuses a source that is missing or no state, and storage roots outside its folder, before anything is made. */
async function assertSource(from, { storageRoots = [] } = {}) {
  storageRootNames(from, storageRoots);
  await sourceInfo(from);
  try {
    await assertStateFile(from);
  } catch (error) {
    throw error.code === 'StateVersion' ? stateVersionError(error.version, from, 'source') : error;
  }
}

/** Refuses a destination that holds a state or its data, also data the source does not have: the copy would use it. */
async function refuseDestination(from, to, parts) {
  const folder = path.dirname(to);
  const names = [path.basename(to), path.basename(packJournalOf(to)), ...parts.map(([, name]) => name)];
  const real = await fs.realpath(folder);
  if (real === (await fs.realpath(path.dirname(from))))
    throw failure(
      `A state was not copied to ${to}: the state files of one folder share their file bytes and keys. Copy into another folder.`,
      'StateFileExists',
    );
  for (const name of names) if (await info(path.join(folder, name))) throw taken(path.join(folder, name));
  for (const name of [...parts.map(([source]) => source), ...CACHES]) {
    const source = path.join(path.dirname(from), name);
    if ((await info(source)) && inside(await fs.realpath(source), real))
      throw failure(
        `A state was not copied to ${to}: that folder lies in ${source}, a part of the state.`,
        'StateFileExists',
      );
  }
}

async function refusePendingPackWrite(from) {
  if (await info(packJournalOf(from)))
    throw failure(
      `The state file ${from} has an unfinished write of its pack data files (${packJournalOf(from)}). Start a Mirage on it once and stop it, which completes or undoes that write; then copy the state.`,
      'PersistenceRecoveryRequired',
    );
}

/** Copies one checkpoint of `from` and what belongs to it into `staging`: each part under its number, the state last read. */
async function stage(from, to, parts, durable) {
  const staging = to + '.copying';
  const before = await sourceInfo(from);
  await refusePendingPackWrite(from);
  await fs.mkdir(path.join(staging, 'caches'), { recursive: true, mode: 0o700 });
  await copyFile(from, path.join(staging, 'state'), durable);
  for (const [index, [name]] of parts.entries()) {
    const source = path.join(path.dirname(from), name),
      target = path.join(staging, String(index));
    if (!(await info(source))) continue;
    if (name === VAULT_KEY_FILE) await copyKey(source, target, durable);
    else if (index === 0) await copyRecordDirectory(source, target, to, (...files) => copyFile(...files, durable));
    else await copyContent(source, target, durable);
  }
  for (const name of CACHES)
    await copyContent(path.join(path.dirname(from), name), path.join(staging, 'caches', name), durable);
  const after = await info(from);
  if (!after || stateFileSignature(after) !== stateFileSignature(before))
    throw failure(`The state file ${from} changed while it was copied; copy it again.`, 'StateConflict');
  // A pack write replaces the state file while its journal exists, and may still undo that.
  await refusePendingPackWrite(from);
}

/** Puts a staged file in place whole, and never over another one. */
async function placeFile(staged, target) {
  try {
    return await fs.link(staged, target);
  } catch (error) {
    if (error.code === 'EEXIST') throw taken(target);
    if (!NO_LINKS.has(error.code)) throw error;
  }
  if (await info(target)) throw taken(target);
  await renameThroughSharingHoldsAsync(fs, staged, target);
}

/** Puts a staged file or folder in place; a folder that has files already refuses the rename. */
async function placePart(staged, target) {
  await keepOriginal(target);
  await fs.mkdir(path.dirname(target), { recursive: true });
  if ((await info(staged)).isFile()) return placeFile(staged, target);
  if (await info(target)) throw taken(target);
  try {
    await renameThroughSharingHoldsAsync(fs, staged, target);
  } catch (error) {
    throw ['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code) ? taken(target) : error;
  }
}

/** Puts every staged cache file in place that the folder does not have. */
async function placeCaches(staged, folder) {
  keepFolder(folder);
  await fs.mkdir(folder, { recursive: true });
  for (const entry of await fs.readdir(staged, { withFileTypes: true })) {
    const from = path.join(staged, entry.name),
      to = path.join(folder, entry.name);
    if (entry.isDirectory()) await placeCaches(from, to);
    else {
      await keepOriginal(to);
      await placeFile(from, to).catch((error) => {
        if (error.code !== 'StateFileExists') throw error;
      });
    }
  }
}

/** Puts the staged copy in place, the state file last: until then there is no state at `to`. */
async function place(to, parts, durable) {
  const folder = path.dirname(to),
    staging = to + '.copying';
  const staged = [],
    placed = {};
  for (const [index, [, name]] of parts.entries()) {
    const found = await info(path.join(staging, String(index)));
    if (!found) continue;
    staged.push([path.join(staging, String(index)), path.join(folder, name)]);
    placed[name] = identityOf(found);
  }
  const record = { placed, others: await otherFiles(folder, Object.keys(placed)) };
  await fs.writeFile(path.join(staging, PLACING), JSON.stringify(record), { mode: 0o600 });
  for (const [from, target] of staged) await placePart(from, target);
  await placeCaches(path.join(staging, 'caches'), folder);
  if (durable) for (const [, target] of staged) syncDirectory(path.dirname(target));
  await keepOriginal(to);
  await placeFile(path.join(staging, 'state'), to);
  if (durable) syncDirectory(folder);
}

// The copies of this process into one folder, by its path: each waits here for the one before it.
const folderTurns = new Map();
const stillCopied = (folder) =>
  failure(`Another state is still being copied into ${folder}. Copy into another folder.`, 'StateFileInUse');

/** Returns when the copy `ahead` of this process has given the folder back, and throws when that takes too long. */
async function awaitTurn(ahead, folder, until) {
  const waiting = new AbortController();
  const late = delay(Math.max(until - Date.now(), 0), true, { signal: waiting.signal }).catch(() => false);
  const expired = await Promise.race([ahead, late]);
  waiting.abort();
  if (expired === true) throw stillCopied(folder);
}

/** Claims the folder from the copies of other processes, which are known by their claim only: asked until it is free. */
async function claimFromOthers(folder, until) {
  for (;;) {
    try {
      return await claimStateFile(path.join(folder, FOLDER_CLAIM));
    } catch (error) {
      if (error.code !== 'StateFileInUse') throw error;
      if (Date.now() > until) throw stillCopied(folder);
    }
    await delay(100);
  }
}

/**
 * Lets one copy at a time into `folder`, whose data has one name for all its state files. A copy of this process goes on
 * as soon as the one before it has released the folder.
 */
async function claimFolder(folder) {
  const until = Date.now() + FOLDER_WAIT_MS,
    key = path.resolve(folder),
    ahead = folderTurns.get(key);
  let leave;
  const turn = new Promise((resolve) => {
    leave = resolve;
  });
  folderTurns.set(key, turn);
  const ended = () => {
    if (folderTurns.get(key) === turn) folderTurns.delete(key);
    leave();
  };
  try {
    if (ahead) await awaitTurn(ahead, folder, until);
    const claim = await claimFromOthers(folder, until);
    return { release: () => claim.release().finally(ended) };
  } catch (error) {
    ended();
    throw error;
  }
}

/**
 * Copies the state file `from` and everything that belongs to it to `to`, whose claim the caller holds. Nothing is
 * written beside `from`. The state file is put in place last, so an interrupted copy leaves no state at `to`.
 * `storageRoots` are the configured roots of local-disk storage. `durable` syncs the copy, so it survives a power loss.
 */
export async function copyStateFiles(from, to, options) {
  await assertSource(from, options);
  await copyCheckedFiles(from, to, options);
}

async function copyCheckedFiles(from, to, { storageRoots = [], durable = false } = {}) {
  const parts = partsOf(from, to, storageRoots);
  await fs.mkdir(path.dirname(to), { recursive: true });
  const claim = await claimFolder(path.dirname(to));
  try {
    await clearInterrupted(to);
    await refuseDestination(from, to, parts);
    try {
      await stage(from, to, parts, durable);
      await place(to, parts, durable);
    } catch (error) {
      // The first failure says what went wrong; the next copy clears what is left.
      await clearInterrupted(to).catch(() => {});
      throw error;
    }
    // The copy is complete. What a scanner still holds is removed by the next start that is seeded.
    await remove(to + '.copying').catch(() => {});
  } finally {
    await claim.release();
  }
}

/** The refusal of a state that `holder` (stateFileHolder) holds or may hold. */
function heldState(from, holder, advice) {
  const who = [holder.pid && `pid ${holder.pid}`, holder.url].filter(Boolean).join(', ');
  const state = holder.unknown
    ? 'may be in use by a Mirage that gave no answer or runs on another host'
    : 'is in use by a running Mirage';
  const named = who && ` (${who})`;
  return Object.assign(failure(`The state file ${from} ${state}${named}. ${advice}`, 'StateFileInUse'), { holder });
}

async function refuseHeld(from) {
  // A runtime on another host (a container that mounts the folder) is known by its discovery file only. On this host the
  // claim decides: it ends with its process, whose number another program may have by now.
  await assertOfflineState(from, { operation: 'copying it', isRunning: () => false }).catch((error) => {
    throw error.code ? error : failure(error.message, 'StateFileInUse');
  });
  const holder = await stateFileHolder(from);
  if (holder) throw heldState(from, holder, 'Stop it before copying the state.');
}

/** Returns when a copy that failed with `error` is worth another try, and throws what ends the tries otherwise. */
async function assertCopyMayRetry(source, error, attempt) {
  if (!['StateConflict', 'PersistenceRecoveryRequired'].includes(error.code)) throw error;
  const holder = await stateFileHolder(source);
  const last = attempt === LIVE_ATTEMPTS;
  if (holder && last)
    throw heldState(source, holder, `It changed during each of ${attempt} copies. Wait until it is idle, or stop it.`);
  // Nobody finishes the pack write of a state that nobody holds.
  if (!holder && (last || error.code !== 'StateConflict')) throw error;
}

/**
 * Copies a state that a running Mirage may hold and write: again when the state changed meanwhile, until one checkpoint
 * was read whole, or for a few seconds. For private temporary copies; the caller owns the folder of `to`.
 */
export async function copyLiveState(from, to, options) {
  const source = path.resolve(from),
    target = path.resolve(to);
  for (let attempt = 1; ; attempt++) {
    try {
      return await copyStateFiles(source, target, options);
    } catch (error) {
      await assertCopyMayRetry(source, error, attempt);
    }
    await delay(Math.min(25 * 2 ** attempt, 1000));
  }
}

/** Starts the state file `file`, whose claim the caller holds, as a copy of `seed`, unless it exists already. */
export async function seedStateFile(seed, file, options) {
  const from = path.resolve(seed),
    to = path.resolve(file);
  if (await info(to)) return remove(to + '.copying');
  await assertSource(from, options);
  await refuseHeld(from);
  await copyCheckedFiles(from, to, { ...options, durable: true });
}

/**
 * Copies the state file `from`, plain JSON or a journal of this version, with its record pages, file bytes, keys and caches to the new state file
 * `to`. The source is only read, and several copies may run at once. Refuses a file that is no state, a state that a
 * runtime holds, and a destination that has a state already. `storageRoots` lists each `providers.storage.<id>.root` of
 * the source's settings.
 */
export async function copyState(
  from = requiredArgument('copyState(from, to)', 'a source state file path'),
  to = requiredArgument('copyState(from, to)', 'a destination state file path'),
  options = undefined,
) {
  const { storageRoots = [] } = assertKnownOptions('copyState(from, to, options)', options, ['storageRoots']) ?? {};
  for (const file of [from, to])
    if (typeof file !== 'string' || !file) throw new TypeError('copyState(from, to) takes two state file paths.');
  if (!Array.isArray(storageRoots) || storageRoots.some((root) => typeof root !== 'string' || !root))
    throw new TypeError('copyState option storageRoots is a list of folder paths.');
  const source = path.resolve(from),
    target = path.resolve(to);
  if (await info(target)) throw taken(target);
  await assertSource(source, { storageRoots });
  await refuseHeld(source);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const claim = await claimStateFile(target);
  try {
    await copyCheckedFiles(source, target, { storageRoots, durable: true });
  } finally {
    await claim.release();
  }
}
