import fs from 'node:fs/promises';
import { orderedMap } from '../../lense/async-map.mjs';
import { fileStamp } from './solution-cache.mjs';
import { unsettledStamp } from '../../lense/file-cache.mjs';
import { everyFile } from './source-changes.mjs';

const IO_CONCURRENCY = 64;
// A stat holds no file open. Many at once need few turns of a process that also answers requests.
const STAT_CONCURRENCY = 1024;

/** A listed source file that gave no text: importing without it would drop its record, an access rule for example. */
const unreadable = (file, cause) =>
  Object.assign(
    new Error(
      `Portal source file ${file} could not be read (${cause.code ?? cause.message}). The import is refused, because the portal would lose what the file holds.`,
      { cause },
    ),
    { status: 409, code: 'PORTAL_SOURCE_READ_FAILED' },
  );

async function readText(file, size, replaced) {
  const text = await fs.readFile(file, 'utf8');
  // A record file never ends up empty: its writer has truncated it and not written yet.
  if (!text && replaced && /\.(?:ya?ml|xml)$/i.test(file)) throw new Error('empty: it may still be being written');
  if (!text && size) throw new Error(`empty, although its size is ${size} bytes`);
  return text;
}

/**
 * The text of portal source files and what an import parsed from it, kept between the imports of one runtime. An
 * import lists the folder and checks each file's identity, so it gives the same portal as a first import; only a file
 * that changed (or changed too recently for its stamp to prove it unchanged) is read and parsed again. With `changes`
 * (a reader of SourceChanges) only the files a watcher reported are checked.
 * Imports can overlap (a reload and a profile switch): each fills and answers from its own map, and only a complete one
 * is kept for the next import.
 */
export class PortalSourceCache {
  #files = new Map();
  #listing = null;
  #changes;
  /** How many files the last finished call compared with the disk and read; the others were answered from the cache. */
  stats = { files: 0, checked: 0, read: 0 };

  /** `from` is a cache whose files this one starts with. */
  constructor({ changes = everyFile, from = null } = {}) {
    this.#changes = changes;
    if (from) this.#files = from.#files;
  }

  /**
   * The files `list()` finds in `folder` and the text of those `isText` selects. `absent` holds the names an earlier
   * import looked up in vain; it is shared by the imports that see the same listing.
   */
  async folder(folder, list, isText) {
    return this.#pass(async (pass) => {
      let listing = this.#listing;
      if (listing?.folder !== folder || !pass.sameListing(listing.files)) {
        const files = await list(folder);
        listing = { folder, files, texts: files.filter(isText), absent: new Set() };
      }
      const contents = await this.#read(listing.texts, pass);
      this.#listing = listing;
      return { files: listing.files, contents, absent: listing.absent };
    });
  }

  /**
   * The text of each file. Files that are no longer listed are forgotten. A file that cannot be read refuses the whole
   * call; with `optional` its text is ''.
   */
  async texts(files, options) {
    return this.#pass((pass) => this.#read(files, pass, options));
  }

  async #pass(work) {
    const pass = this.#changes.begin();
    let succeeded = false;
    try {
      const result = await work(pass);
      succeeded = true;
      return result;
    } finally {
      pass.end(succeeded);
    }
  }

  async #read(files, pass, { optional = false } = {}) {
    const previous = this.#files,
      current = new Map(),
      changed = [];
    const failed = (file, cause) => {
      if (!optional) throw unreadable(file, cause);
    };
    const unknown = files.filter((file) => {
      const known = previous.get(file);
      if (!known || !pass.unchanged(file, known.stamp)) return true;
      current.set(file, known);
      return false;
    });
    await orderedMap(unknown, STAT_CONCURRENCY, async (file) => {
      try {
        const { stamp, size } = await fileStamp(file);
        const known = previous.get(file);
        if (known?.stamp === stamp) current.set(file, known);
        else changed.push({ file, stamp, size });
      } catch (error) {
        failed(file, error);
      }
    });
    await orderedMap(changed, IO_CONCURRENCY, async ({ file, stamp, size }) => {
      try {
        const replaced = Boolean(previous.get(file)?.text) && unsettledStamp(stamp);
        current.set(file, { stamp, text: await readText(file, size, replaced), derived: new Map() });
      } catch (error) {
        failed(file, error);
      }
    });
    this.#files = current;
    this.stats = { files: files.length, checked: unknown.length, read: changed.length };
    return new Map(files.map((file) => [file, current.get(file)?.text ?? '']));
  }

  /**
   * The value `compute()` derived from this text of `file`. Each caller gets its own copy, so none sees another's edits.
   * A text that is not the kept one (another import finished meanwhile) is computed on its own.
   */
  derive(file, text, key, compute) {
    const entry = this.#files.get(file);
    if (entry?.text !== text) return compute();
    if (!entry.derived.has(key)) entry.derived.set(key, compute());
    return structuredClone(entry.derived.get(key));
  }
}
