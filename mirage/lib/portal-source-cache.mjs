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

// The text of small files that the caches of this process's runtimes read, by file and stamp: a further runtime over the
// same folder (a suite starts many) reads only what changed. The limits are those of the bytes a digest keeps
// (solution-cache.mjs); a stamp of a file that changed too recently equals no later one, so its text is not kept.
const SHARED_FILE_LENGTH = 64 * 1024;
const SHARED_TOTAL_LENGTH = 16 * 1024 * 1024;
const sharedTexts = new Map();
let sharedLength = 0;

function forgetShared(file) {
  const kept = sharedTexts.get(file);
  if (!kept) return;
  sharedLength -= kept.text.length;
  sharedTexts.delete(file);
}

/** The text another cache read from `file` when it had this stamp, or undefined. */
function sharedText(file, stamp) {
  const kept = sharedTexts.get(file);
  if (kept?.stamp !== stamp) return undefined;
  // The text asked for last is dropped last.
  sharedTexts.delete(file);
  sharedTexts.set(file, kept);
  return kept.text;
}

/** `stamp` has to be taken before the text was read. */
function shareText(file, stamp, text) {
  forgetShared(file);
  if (unsettledStamp(stamp) || text.length > SHARED_FILE_LENGTH) return;
  sharedTexts.set(file, { stamp, text });
  sharedLength += text.length;
  while (sharedLength > SHARED_TOTAL_LENGTH) forgetShared(sharedTexts.keys().next().value);
}

async function readText(file, size, replaced, reads) {
  const text = await (reads ? reads.text(file) : fs.readFile(file, 'utf8'));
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
  #shared;
  #reads;
  /** How many files the last finished call compared with the disk and read; the others were answered from the cache. */
  stats = { files: 0, checked: 0, read: 0 };

  /**
   * `from` is a cache whose files this one starts with. With `shared` the cache also takes the text of a file from what
   * a cache of another runtime of this process read, when the file still has the stamp it had then, and offers what it
   * reads. That is the rule for its own files; a runtime asks for it, and a cache on its own keeps to what it read.
   * Before it takes such text the cache takes the stamp itself, so a file that is gone refuses the call, and one that changed, or
   * changed too recently for a stamp to prove anything, is read. What the rule leaves out, for its own files as well,
   * is a file that still has its stamp and cannot be opened.
   * `reads` (a SourceStartReads) keeps the stat and the text of each file this cache looks at while it is open, for the
   * digest of the same start. The cache reads every file itself, with the call it makes without one.
   */
  constructor({ changes = everyFile, from = null, shared = false, reads = null } = {}) {
    this.#changes = changes;
    this.#shared = shared;
    this.#reads = reads;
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
    const reads = this.#reads?.open ? this.#reads : null;
    const unknown = files.filter((file) => {
      const known = previous.get(file);
      if (!known || !pass.unchanged(file, known.stamp)) return true;
      current.set(file, known);
      return false;
    });
    await orderedMap(unknown, STAT_CONCURRENCY, async (file) => {
      try {
        const { stamp, size } = await fileStamp(file, reads ?? undefined);
        const known = previous.get(file);
        const text = known?.stamp === stamp || !this.#shared ? undefined : sharedText(file, stamp);
        if (known?.stamp === stamp) current.set(file, known);
        else if (text !== undefined) current.set(file, { stamp, text, derived: new Map() });
        else changed.push({ file, stamp, size });
      } catch (error) {
        failed(file, error);
      }
    });
    await orderedMap(changed, IO_CONCURRENCY, async ({ file, stamp, size }) => {
      try {
        const replaced = Boolean(previous.get(file)?.text) && unsettledStamp(stamp);
        const text = await readText(file, size, replaced, reads);
        current.set(file, { stamp, text, derived: new Map() });
        if (this.#shared) shareText(file, stamp, text);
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
