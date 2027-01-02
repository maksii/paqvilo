// `paqvilo mirage reset` for a state that no runtime holds. What POST /_sim/api/reset keeps in a running state goes into
// a note beside the state file, the data goes, and the next start makes the state from its sources, its startup preset and
// that note: the same result as a reset of the running runtime.
import fs from 'node:fs/promises';
import path from 'node:path';
import { DataError } from './data-error.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { assertOfflineState, SESSION_FILE } from './offline-state.mjs';
import { isRecordDirectoryFile } from './record-file-lease.mjs';
import { requiredArgument } from './required-argument.mjs';
import { carryOver } from './reset-carryover.mjs';
import { afterStart, replaceBytes } from './start-writes.mjs';
import { cloneStateData } from './state-clone.mjs';
import { claimStateFile } from './state-file-claim.mjs';
import { STATE_VERSION } from './state-import.mjs';
import { assertStateFile, readStateFile } from './state-storage.mjs';
import { OBJECT_NAME, TEMP_NAME, closedStorageReader } from './storage-local-disk.mjs';
import { packJournalOf } from './transactional-files.mjs';

// The note holds rows and sections of the state, so it has the version of one.
const NOTE_VERSION = STATE_VERSION;
const noteOf = (stateFile) => `${stateFile}.reset.json`;
// How a note begins. Its name proves nothing: a state can have any name, and holds the same sections.
const NOTE_KIND = 'mirage-reset-note';
const NOTE_HEADER = `{"$paqvilo":"${NOTE_KIND}",`;
const RECORDS = '.records';
// The folders of a storage root and what a storage provider puts in them (storage-local-disk.mjs).
const STORAGE_FOLDERS = new Map([
  ['objects', (entry) => entry.isFile() && OBJECT_NAME.test(entry.name)],
  [
    'staging',
    async (entry, folder) =>
      entry.isDirectory() &&
      OBJECT_NAME.test(entry.name) &&
      !(await sorted(folder, (block) => block.isFile() && OBJECT_NAME.test(block.name))).other.length,
  ],
  ['tmp', (entry) => entry.isFile() && TEMP_NAME.test(entry.name)],
]);
// How a state journal of any format begins (state-storage.mjs).
const JOURNAL = '{"$paqvilo":"mirage-state-journal-v';
const REMOVE = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

const missing = (error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
};
const info = (file) => fs.stat(file).catch(missing);
/** The same for a link itself and not for what it leads to. */
const linkInfo = (file) => fs.lstat(file).catch(missing);
const names = async (folder) => ((await info(folder))?.isDirectory() ? fs.readdir(folder) : []);

// A larger file beside the state is not parsed to find out what it is: that can take all the memory of the process.
const LARGEST_CHECKED = 128 * 1024 * 1024;
const TOO_LARGE = 'StateFileTooLarge';
const NOTE_TAKEN = 'ResetNoteTaken';

/**
 * Whether the file begins as a JSON object does, after white space of any length: a large file of another kind is not
 * read whole. Text in UTF-16 counts as one, so that the check that follows fails: nobody can tell what it holds.
 */
async function beginsAsObject(file) {
  const handle = await fs.open(file);
  try {
    const decoder = new TextDecoder();
    const chunk = Buffer.alloc(64 * 1024);
    for (let position = 0; ;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (!bytesRead) return false;
      if (!position && /^(?:fffe|feff)/.test(chunk.toString('hex', 0, Math.min(2, bytesRead)))) return true;
      position += bytesRead;
      const [first] = /[^\s\0]/.exec(decoder.decode(chunk.subarray(0, bytesRead), { stream: true })) ?? [];
      if (first) return first === '{';
    }
  } finally {
    await handle.close();
  }
}

/** Whether the file is a state of an earlier release, which a reset clears unread. Fails as assertStateFile does. */
async function isEarlierState(file) {
  try {
    await assertStateFile(file);
  } catch (error) {
    if (error.earlier) return true;
    throw error;
  }
  return false;
}

/** Whether a file beside a state is another one, whatever its name. Fails for a file that cannot be read or judged. */
async function isOtherState(file) {
  // A link that leads nowhere now can lead to a state again.
  const found = (await info(file)) ?? (await linkInfo(file));
  if (found?.isSymbolicLink()) throw new DataError(`The link ${file} leads to no file.`, 409, 'StateFileUnreadable');
  if (!found?.isFile()) return false;
  // Also a journal of a newer release, or a damaged one.
  if (await beginsWith(file, JOURNAL)) return true;
  if (!(await beginsAsObject(file))) return false;
  if (found.size > LARGEST_CHECKED) throw new DataError(`The file ${file} is too large to check.`, 409, TOO_LARGE);
  try {
    await isEarlierState(file);
  } catch (error) {
    // Nobody can tell what a damaged file was. Whole JSON without a section of a state is another file.
    if (error.code === 'StateFileInvalid' && !(error.cause instanceof SyntaxError)) return false;
    throw error;
  }
  return file.endsWith('.json') || hasStateSections(file);
}

/** Why the file contents beside `stateFile` stay: they have one place for every state file of the folder. Null: they can go. */
async function sharedFolderReason(stateFile) {
  const folder = path.dirname(stateFile);
  // What an interrupted save of this state left (transactional-files.mjs) is no other state.
  const leftover = `${path.basename(stateFile)}.paqvilo-`;
  let unknown = null;
  for (const name of await names(folder)) {
    const file = path.join(folder, name);
    if (file === stateFile || file === noteOf(stateFile) || SESSION_FILE.test(name)) continue;
    if (name.startsWith(leftover) && /\.(?:tmp|bak)$/.test(name)) continue;
    try {
      if (await isOtherState(file)) return 'another state file of the folder uses it too';
    } catch (error) {
      const why = error.code === TOO_LARGE ? 'is too large to check' : 'cannot be read';
      unknown ??= `${name} beside the state ${why}, and may be another state that uses it`;
    }
  }
  return unknown;
}

/** The link that lies between `folder` and `file`, or is `file` itself, or null. */
async function linkBetween(folder, file) {
  let current = folder;
  for (const part of path.relative(folder, file).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if ((await linkInfo(current))?.isSymbolicLink()) return current;
  }
  return null;
}

/** Whether the file is an index of a storage root and not another `index.json`. */
async function isStorageIndex(file) {
  try {
    const { version, sequence, entries } = JSON.parse(await fs.readFile(file, 'utf8'));
    return (
      [version, sequence].every(Number.isInteger) && entries && typeof entries === 'object' && !Array.isArray(entries)
    );
  } catch {
    return false;
  }
}

/** The entries of a folder as `{ own, other }`: the paths that a storage root has there, and all the rest. */
async function sorted(folder, isOwn) {
  const own = [];
  const other = [];
  for (const entry of await fs.readdir(folder, { withFileTypes: true }))
    ((await isOwn(entry, path.join(folder, entry.name))) ? own : other).push(path.join(folder, entry.name));
  return { own, other };
}

/**
 * The content of a storage root as `{ own, other }`, a folder as one path while a storage provider made all that it holds.
 * `nested` takes the roots of other storages below it, as `blobs` has them.
 */
async function storageContent(root, { nested = false } = {}) {
  const found = { own: [], other: [] };
  const add = (whole, { own, other }) => {
    found.own.push(...(other.length ? own : [whole]));
    found.other.push(...other);
  };
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    const isOwn = entry.isDirectory() && STORAGE_FOLDERS.get(entry.name);
    if (isOwn) add(file, await sorted(file, isOwn));
    else if (nested && entry.isDirectory()) {
      const content = await storageContent(file);
      // Nothing shows that an empty folder is a storage root.
      if (content.own.length || content.other.length) add(file, content);
      else found.other.push(file);
    } else
      found[entry.name === 'index.json' && entry.isFile() && (await isStorageIndex(file)) ? 'own' : 'other'].push(file);
  }
  return found;
}

const otherContent = (files) =>
  files.map((file) => ({ file, reason: 'not made by a storage of Mirage, so a reset leaves it' }));

const defaultRootOf = (folder) => path.join(folder, 'blobs');

/** The storage roots of the state that a reset may read and clear, as `{ roots, kept }`. */
async function ownRoots(folder, storageRoots) {
  const roots = [];
  const kept = [];
  for (const root of new Set([defaultRootOf(folder), ...storageRoots.map((name) => path.resolve(folder, name))])) {
    const relative = path.relative(folder, root);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      kept.push({ file: root, reason: 'a storage root outside the state folder' });
      continue;
    }
    const link = await linkBetween(folder, root);
    if (link) {
      kept.push({ file: link, reason: 'a link, which a reset does not follow' });
      continue;
    }
    if ((await info(root))?.isDirectory()) roots.push(root);
  }
  return { roots, kept };
}

/** The file contents that the storages at `roots` keep, as `{ bytes, kept }`. */
async function storedBytes(folder, roots) {
  const bytes = [];
  const kept = [];
  for (const root of roots) {
    const isDefault = root === defaultRootOf(folder);
    const { own, other } = await storageContent(root, { nested: isDefault });
    if (isDefault && !other.length) bytes.push(root);
    else {
      bytes.push(...own.filter((file) => isDefault || path.relative(root, file).split(path.sep)[0] !== 'tmp'));
      // A configured root may be a folder with other files, which nobody expects a reset to touch.
      if (isDefault) kept.push(...otherContent(other));
    }
  }
  // A configured root can lie in another one.
  return { bytes: [...new Set(bytes)].filter((file) => !bytes.some((outer) => isBelow(outer, file))), kept };
}

/** The records beside the state file as `{ cleared, kept }`: the folder when it holds nothing else, or its own files. */
async function recordFiles(folder) {
  if (!(await linkInfo(folder)).isDirectory())
    return { cleared: [], kept: [{ file: folder, reason: 'not the record folder of a state, so a reset leaves it' }] };
  const { own, other } = await sorted(folder, (entry) => entry.isFile() && isRecordDirectoryFile(entry.name));
  return {
    cleared: other.length ? own : [folder],
    kept: other.map((file) => ({ file, reason: 'not a record file of Mirage, so a reset leaves it' })),
  };
}

const isBelow = (folder, file) => file.startsWith(folder + path.sep);

/** The files and folders with the data of the state that exist, each with what it holds, and those that stay. */
async function dataFiles(stateFile, { roots, kept: keptRoots }) {
  const { bytes, kept: foreign } = await storedBytes(path.dirname(stateFile), roots);
  const kept = [...keptRoots, ...foreign];
  const cleared = [];
  for (const file of [stateFile, stateFile + RECORDS]) {
    const found = await linkInfo(file);
    if (found?.isSymbolicLink()) kept.push({ file, reason: 'a link, which a reset does not follow' });
    else if (found && file === stateFile) cleared.push({ file, holds: 'records and local settings' });
    else if (found) {
      const records = await recordFiles(file);
      cleared.push(...records.cleared.map((name) => ({ file: name, holds: 'records' })));
      kept.push(...records.kept);
    }
  }
  const reason = bytes.length ? await sharedFolderReason(stateFile) : null;
  if (reason) kept.push(...bytes.map((file) => ({ file, reason })));
  else cleared.push(...bytes.map((file) => ({ file, holds: 'file contents' })));
  return { cleared, kept };
}

/** Whether the file begins with `text`, which is ASCII. */
async function beginsWith(file, text) {
  const handle = await fs.open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(text.length), 0, text.length, 0);
    return buffer.toString('utf8', 0, bytesRead) === text;
  } finally {
    await handle.close();
  }
}

/** Whether plain JSON, which passes the check of a state file, has a part of a state. */
async function hasStateSections(file) {
  const state = JSON.parse(await fs.readFile(file, 'utf8'));
  return [state?.tables, state?.simulator].some((part) => part && typeof part === 'object');
}

/** Whether the file is a state that Mirage wrote, or the plain JSON of one; any other JSON file is not. */
async function isStateFile(file) {
  // The note of another state holds sections of a state too, and is not one.
  if (!(await linkInfo(file))?.isFile() || (await isNote(file))) return false;
  try {
    await isEarlierState(file);
  } catch (error) {
    if (error.code === 'StateFileInvalid') return false;
    throw error;
  }
  return (await beginsWith(file, JOURNAL)) || hasStateSections(file);
}

/** Whether a reset of any release wrote the file: only then may one replace or delete it, or take it as the trace of a state. */
const isNote = async (file) => Boolean((await linkInfo(file))?.isFile()) && beginsWith(file, NOTE_HEADER);

/** Refuses what lies at the place of the note and is none, before anything changes: it belongs to somebody. */
async function refuseTaken(stateFile) {
  const file = noteOf(stateFile);
  if (!(await linkInfo(file)) || (await isNote(file))) return;
  throw new DataError(
    `Nothing was reset: a reset of ${stateFile} leaves its note at ${file}, and what is there is not the note of a reset. It is left as it is. Move it to another name or folder, then reset.`,
    409,
    NOTE_TAKEN,
  );
}

/**
 * Refuses a path at which nothing shows that a state of Mirage is or was there: neither the state nor the note that an
 * earlier reset left. Whatever else lies beside such a path belongs to somebody.
 */
async function refuseOther(stateFile, { cleared }) {
  if (await isStateFile(stateFile)) return;
  const exists = await linkInfo(stateFile);
  if (!exists && (!cleared.length || (await isNote(noteOf(stateFile))))) return;
  const why = exists ? 'is no state of Mirage' : 'does not exist, and no earlier reset left its note there';
  const list = cleared.length ? ` A reset would have deleted: ${cleared.map(({ file }) => file).join(', ')}.` : '';
  throw Object.assign(
    new DataError(
      `Nothing was reset: ${stateFile} ${why}.${list} Name the state file of the site, or delete what is left yourself.`,
      409,
      'StateFileNotFound',
    ),
    { wouldClear: cleared.map(({ file }) => file) },
  );
}

/** What a start after the reset takes over from the state, and the number of rows that go per table. */
async function carriedFrom(stateFile, roots) {
  const state = await readStateFile(stateFile, { sections: ['simulator', 'dataverse', 'mappings', 'tables'] });
  const note = { $paqvilo: NOTE_KIND, version: NOTE_VERSION, tables: {} };
  carryOver(state, note);
  const { shellProfile } = state.simulator ?? {};
  if (shellProfile) note.simulator = { ...note.simulator, shellProfile: cloneStateData(shellProfile) };
  const rows = Object.fromEntries(
    Object.entries(state.tables ?? {})
      .map(([table, all]) => [table, all.length - (note.tables[table]?.length ?? 0)])
      .filter(([, count]) => count > 0)
      .sort(([left], [right]) => left.localeCompare(right, 'en')),
  );
  await keepFileContents(note, path.dirname(stateFile), roots);
  return { note, rows };
}

/**
 * Puts the contents of the files that the note keeps, which are those of the users, into the note: the reset clears the
 * storages that hold them. The next start moves them to its storage again. A file that no storage here has keeps its key:
 * its contents lie in a storage that a reset does not touch, or were missing before.
 */
async function keepFileContents(note, folder, roots) {
  const files = Object.values(note.dataverse?.files ?? {}).filter((entry) => entry?.key && entry.data == null);
  if (!files.length) return;
  const { readers, unreadable } = await storageReaders(folder, roots);
  for (const entry of files) {
    let bytes = null;
    for (const read of readers) bytes ??= await read(entry.key);
    if (bytes) {
      entry.data = bytes.toString('base64');
      delete entry.key;
    } else if (unreadable)
      throw new DataError(
        `Nothing was reset: a reset keeps the files of the users, and one of them was not found. ${unreadable.message} Put a good copy of it back, or delete it to reset without these files.`,
        409,
        'StateFileInvalid',
      );
  }
}

/** A reader (closedStorageReader) per storage at `roots`, and the failure of one whose index cannot be read. */
async function storageReaders(folder, roots) {
  const storages = [...roots];
  // Each further storage without a root of its own has a folder below the default one.
  if (roots.includes(defaultRootOf(folder)))
    for (const entry of await fs.readdir(defaultRootOf(folder), { withFileTypes: true }))
      if (entry.isDirectory() && !STORAGE_FOLDERS.has(entry.name))
        storages.push(path.join(defaultRootOf(folder), entry.name));
  const readers = [];
  let unreadable = null;
  for (const root of storages)
    try {
      readers.push(await closedStorageReader(root));
    } catch (error) {
      if (error.code !== 'Unavailable') throw error;
      unreadable ??= error;
    }
  return { readers, unreadable };
}

async function writeNote(stateFile, note) {
  // Reading a large state takes a while, in which something can come to this place.
  await refuseTaken(stateFile);
  await replaceBytes(noteOf(stateFile), { bytes: JSON.stringify(note), mode: 0o600 });
}

/** The files that an interrupted write to pack files left: its journal, and the staged and backup files beside the state. */
async function interruptedFiles(stateFile) {
  const journal = packJournalOf(stateFile);
  const folder = path.dirname(stateFile);
  const companion = `${path.basename(stateFile)}.paqvilo-`;
  const found = (await names(folder)).filter((name) => name.startsWith(companion) && /\.(?:tmp|bak)$/.test(name));
  return [journal, ...found.map((name) => path.join(folder, name))];
}

// A start completes the write, but refuses a state of an earlier release (`earlier`) before it does.
async function refuseInterrupted(stateFile, earlier) {
  if (!(await info(packJournalOf(stateFile)))) return;
  const way = earlier
    ? `This release cannot complete it, as an earlier Paqvilo wrote the state. Start it once with the release that wrote it, which completes the write, then reset. Or check the DATA files of the pack yourself, which may be half written, delete ${(await interruptedFiles(stateFile)).join(', ')}, then reset.`
    : 'Start the runtime once, which completes it, then reset.';
  throw new DataError(
    `The state ${stateFile} was not reset: a write to the files of a data pack was interrupted. ${way}`,
    409,
    'PersistenceRecoveryRequired',
  );
}

/**
 * Clears the data of the state `stateFile`, which no runtime may hold: its records, local settings and file contents.
 * Kept are the page shell, stylesheets and web files captured from the portal, evidence, traces, caches and keys, and
 * what a reset of a running runtime keeps: saved scenarios, Dataverse registrations and users with their files. The next
 * start applies its startup preset. Only what a start of Mirage makes there goes: no link is followed, a foreign file in a storage or record
 * folder stays, and a path without a state is refused with what would have been deleted. Anything at the place of the note
 * that no reset wrote is refused too (`ResetNoteTaken`). With `dryRun` nothing changes.
 * A state of an earlier release is cleared whole, its scenarios, registrations, users and captured page shell too:
 * `earlierState` says so.
 * `storageRoots` are the configured roots of local-disk storage, relative to the folder of the state file or absolute.
 */
export async function resetState(
  { stateFile, storageRoots = [], dryRun = false, ...unknown } = requiredArgument(
    'resetState({ stateFile })',
    'a state file path',
  ),
) {
  assertKnownOptions('resetState(options)', unknown, ['stateFile', 'storageRoots', 'dryRun']);
  if (typeof stateFile !== 'string' || !stateFile)
    throw new TypeError('resetState({ stateFile }) takes a state file path.');
  const file = path.resolve(stateFile);
  const report = (parts, rows) => ({ stateFile: file, dryRun, ...parts, rows });
  if (!(await info(path.dirname(file)))) return report({ cleared: [], kept: [] }, {});
  await assertOfflineState(file, { operation: 'resetting it' });
  const claim = await claimStateFile(file, { ownFolder: true });
  try {
    const exists = Boolean(await info(file));
    await refuseInterrupted(file, exists && (await isEarlierState(file).catch(() => false)));
    const storages = await ownRoots(path.dirname(file), storageRoots);
    const parts = await dataFiles(file, storages);
    await refuseOther(file, parts);
    if (exists) await refuseTaken(file);
    // Nothing is read of a state of an earlier release, so nothing of it is carried over either. The note of a reset before
    // it is not of this state: it goes first, as the next start would take it over.
    const earlier = exists && (await isEarlierState(file));
    if (earlier && (await isNote(noteOf(file))))
      parts.cleared.unshift({ file: noteOf(file), holds: 'the note of an earlier reset' });
    const { note, rows } = exists && !earlier ? await carriedFrom(file, storages.roots) : { note: null, rows: {} };
    if (!dryRun) {
      if (note) await writeNote(file, note);
      // The state file goes first: without it, whatever an interrupted reset leaves is no state, and a second one clears it.
      for (const entry of parts.cleared) await fs.rm(entry.file, REMOVE);
    }
    return { ...report(parts, rows), ...(earlier ? { earlierState: true } : {}) };
  } finally {
    await claim.release();
  }
}

/** Adds to the first state of a start what a reset kept for it, and drops the note once that start has succeeded. */
export async function takeResetNote(stateFile) {
  if (!stateFile) return (state) => state;
  const file = noteOf(stateFile);
  if (!(await linkInfo(file))) return (state) => state;
  // The start deletes the note once it has succeeded, so it takes nothing else for one.
  if (!(await isNote(file)))
    throw new DataError(
      `The start of ${stateFile} looks for the note of its last reset at ${file}, and what is there is not one. It is left as it is. Move it to another name or folder, or pass --state <other file>.`,
      409,
      NOTE_TAKEN,
    );
  let note;
  try {
    note = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    throw new DataError(
      `The note of the last reset cannot be read (${file}). Delete it to start without it.`,
      409,
      'StateFileInvalid',
    );
  }
  if (note?.version !== NOTE_VERSION)
    throw new DataError(
      `The note of the last reset is of another release (${file}). Delete it to start without it.`,
      409,
      'StateFileInvalid',
    );
  await afterStart(async () => {
    if (await info(stateFile)) await fs.rm(file, REMOVE);
  });
  return (state) => {
    state.tables ??= {};
    const own = state.simulator?.shellProfile;
    carryOver(note, state);
    const { shellProfile } = note.simulator ?? {};
    if (shellProfile) state.simulator = { ...state.simulator, shellProfile: { ...shellProfile, ...own } };
    return state;
  };
}
