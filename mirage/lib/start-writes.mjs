// What a start writes before it has succeeded, and how a start that fails or is cancelled takes it back.
//
// The stages of a start save as they go, so a killed start leaves a state that can be read. Each writer therefore notes
// the file it is about to create, replace or remove (keepOriginal) and goes on as usual. When the start succeeds,
// keep() drops the originals; otherwise undo() puts them back once the runtime has closed what it had opened. The
// record of the current start travels with its asynchronous calls; outside a start every function here does nothing.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { NO_LINKS } from '../../lense/local-file.mjs';
import { renameThroughSharingHoldsAsync } from './record-file-lease.mjs';

const starts = new AsyncLocalStorage();
const REMOVE = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

const missing = (error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
};
const present = (file) => fsSync.lstatSync(file, { throwIfNoEntry: false }) ?? null;

/** Puts `bytes` in place whole, with the permissions of `mode`. A reader gets the content before it or all of it. */
export async function replaceBytes(file, { bytes, mode }) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx', mode });
    await renameThroughSharingHoldsAsync(fs, temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

class StartWrites {
  #open = true;
  #originals = new Map(); // file → { settled, original }
  #folders = new Set(); // folders this start made
  #later = [];
  #backups = null; // the folder where the next original goes that keeps its bytes on disk
  #backupFolders = new Set(); // every such folder this start made
  #count = 0;

  get open() {
    return this.#open;
  }
  /** The claim on `stateFile` is taken: originals go beside it, and those of a killed start before this one are dropped. */
  async beside(stateFile) {
    const file = path.resolve(stateFile);
    this.#noteFolders(path.dirname(file));
    this.#backups = `${file}.before-start`;
    await fs.rm(this.#backups, REMOVE);
    const records = `${file}.records`;
    const pages = await fs.readdir(records).catch(missing);
    if (!pages) return this.keepOriginal(records);
    // A page file is never changed, so what this start adds is what the folder did not have.
    const had = new Set(pages);
    this.#originals.set(records, {
      restore: async () => {
        for (const name of (await fs.readdir(records).catch(missing)) ?? [])
          if (!had.has(name)) await fs.rm(path.join(records, name), REMOVE);
      },
    });
  }
  #noteFolders(folder) {
    for (let at = folder; !present(at); at = path.dirname(at)) {
      this.#folders.add(at);
      if (path.dirname(at) === at) return;
    }
  }
  keepFolder(folder) {
    this.#noteFolders(path.resolve(folder));
  }
  keepOriginal(name, options = {}) {
    const file = path.resolve(name);
    const known = this.#originals.get(file);
    if (known && !(known.grows && !known.backup)) return known.settled;
    this.#noteFolders(path.dirname(file));
    const entry = known ?? { ...options };
    return this.#keep(file, entry, async () => {
      await known?.settled;
      const found = present(file);
      if (!found) return;
      if (options.inMemory) entry.memory = { bytes: await fs.readFile(file), mode: found.mode & 0o777 };
      else entry.backup = await this.#backUp(file, found);
    });
  }
  /**
   * Notes `entry` and reads the original with `read`. When that fails (a full disk), the writer gets the error and
   * leaves the file alone. So must undo(): without the entry it does not take the file for one that this start created.
   */
  #keep(file, entry, read) {
    const known = this.#originals.has(file);
    this.#originals.set(file, entry);
    entry.settled = read().catch((error) => {
      if (!known) this.#originals.delete(file);
      throw error;
    });
    return entry.settled;
  }
  /** As keepOriginal, for a writer that cannot wait. The bytes are kept in memory. */
  keepOriginalSync(name, options = {}) {
    const file = path.resolve(name);
    if (this.#originals.has(file)) return;
    this.#noteFolders(path.dirname(file));
    const found = present(file);
    this.#originals.set(file, {
      ...options,
      memory: found?.isFile() ? { bytes: fsSync.readFileSync(file), mode: found.mode & 0o777 } : null,
      folder: Boolean(found && !found.isFile()),
    });
  }
  /** `file` grows in place from `bytes` on: what follows them now (a torn end) is kept. */
  async keepLength(name, bytes, options = {}) {
    const file = path.resolve(name);
    if (this.#originals.has(file)) return this.#originals.get(file).settled;
    if (!present(file)) return this.keepOriginal(file, options);
    const entry = { ...options, grows: true };
    return this.#keep(file, entry, async () => {
      const handle = await fs.open(file, 'r');
      try {
        const { size } = await handle.stat();
        const tail = Buffer.alloc(Math.max(0, size - (bytes ?? size)));
        if (tail.length) await handle.read(tail, 0, tail.length, bytes);
        entry.appended = { bytes: bytes ?? size, tail };
      } finally {
        await handle.close();
      }
    });
  }
  /** Keeps the original in the folder of backups and leaves `file` as it is: the writer replaces or removes it. */
  async #backUp(file, found) {
    // Without a claimed state file another start may note the same file: each has a folder of its own.
    this.#backups ??= `${file}.${randomUUID()}.before-start`;
    this.#backupFolders.add(this.#backups);
    await fs.mkdir(this.#backups, { recursive: true, mode: 0o700 });
    const backup = path.join(this.#backups, String(this.#count++));
    if (found.isDirectory()) await fs.cp(file, backup, { recursive: true });
    else if (found.isSymbolicLink()) await fs.symlink(await fs.readlink(file), backup);
    else
      try {
        await fs.link(file, backup);
      } catch (error) {
        if (!NO_LINKS.has(error.code)) throw error;
        await fs.copyFile(file, backup);
      }
    return backup;
  }
  later(work) {
    this.#later.push(work);
  }
  async #settled() {
    this.#open = false;
    await Promise.allSettled([...this.#originals.values()].map(({ settled }) => settled));
  }
  /** The start succeeded: what it wrote stays, and what waited for that runs. */
  async keep() {
    if (!this.#open) return;
    await this.#settled();
    this.#originals.clear();
    // A backup that a scanner still holds is removed by the next start.
    for (const folder of this.#backupFolders) await fs.rm(folder, REMOVE).catch(() => {});
    for (const work of this.#later.splice(0)) await work();
  }
  /** The start failed: every file is as it was. Answers what could not be put back. */
  async undo() {
    if (!this.#open) return;
    await this.#settled();
    const failures = [];
    const attempt = (work) =>
      Promise.resolve()
        .then(work)
        .catch((error) => failures.push(error));
    this.#later.length = 0;
    for (const [file, entry] of [...this.#originals].reverse())
      await attempt(() =>
        restore(file, entry).catch((error) => {
          if (!entry.backup || !present(entry.backup)) throw error;
          this.#backupFolders.delete(path.dirname(entry.backup));
          throw new Error(
            `${file} could not be put back: ${error.message} Its content from before the start is in ${entry.backup}. Copy it before the next start, which removes it.`,
            { cause: error },
          );
        }),
      );
    this.#originals.clear();
    for (const folder of this.#backupFolders) await attempt(() => fs.rm(folder, REMOVE));
    // Only an empty folder goes: another program may have put its files there.
    for (const folder of [...this.#folders].sort((left, right) => right.length - left.length))
      await fs.rmdir(folder).catch(() => {});
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'Files of the start could not be put back.');
  }
}

async function restore(file, entry) {
  if (entry.restore) return entry.restore();
  await entry.ending?.();
  // Somebody else has changed the file since: it is theirs now.
  if (entry.ours && !(await entry.ours())) return;
  if (entry.memory) await replaceBytes(file, entry.memory);
  else if (entry.backup) {
    // A file is replaced in one step, so a process that is killed here has the one or the other. A folder is not.
    if (present(file)?.isDirectory() || present(entry.backup)?.isDirectory()) await fs.rm(file, REMOVE);
    await renameThroughSharingHoldsAsync(fs, entry.backup, file);
  } else if (!entry.appended && !entry.folder) await fs.rm(file, REMOVE);
  if (entry.appended) await shorten(file, entry.appended);
  entry.undone?.();
}

async function shorten(file, { bytes, tail }) {
  const handle = await fs.open(file, 'r+');
  try {
    if (!tail.length && (await handle.stat()).size === bytes) return;
    await handle.truncate(bytes);
    if (tail.length) await handle.write(tail, 0, tail.length, bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The record of one start: run(work) starts, then keep() or undo() ends the record. */
export function recordStart() {
  const writes = new StartWrites();
  return {
    run: (work) => starts.run(writes, work),
    keep: () => writes.keep(),
    undo: () => writes.undo(),
  };
}

const current = () => {
  const writes = starts.getStore();
  return writes?.open ? writes : null;
};

/** Whether this call belongs to a start that has not succeeded yet. */
export const isStarting = () => current() !== null;

/** Undoes the start this call belongs to, unless it has succeeded: the claim on its state file does so before it lets go. */
export const undoOfStart = () => {
  const writes = starts.getStore();
  return () => writes?.undo();
};

/** Notes that `stateFile` is claimed by this start. */
export const startsBeside = async (stateFile) => current()?.beside(stateFile);

/**
 * Keeps `file` as it is now until the start succeeds. Call it before the file is created, replaced by a rename or removed;
 * a file written in place needs `inMemory`. `ours` answers whether the file is still the one this process wrote,
 * `ending` stops what still writes it, and `undone` runs once it is back.
 */
export const keepOriginal = async (file, options) => current()?.keepOriginal(file, options);
export const keepOriginalSync = (file, options) => current()?.keepOriginalSync(file, options);

/** As keepOriginal, for a file that grows in place after its first `bytes` (default: all it has). */
export const keepLength = async (file, bytes, options) => current()?.keepLength(file, bytes, options);

/** Notes a folder that is about to be made. */
export const keepFolder = (folder) => current()?.keepFolder(folder);

/** Runs `work` once the start this call belongs to has succeeded, and at once outside a start. */
export async function afterStart(work) {
  const writes = current();
  if (!writes) return work();
  writes.later(work);
}
