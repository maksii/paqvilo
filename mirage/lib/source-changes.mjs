import fs from 'node:fs';
import path from 'node:path';
import { unsettledStamp } from '../../lense/file-cache.mjs';

// More changes at once (a checkout) can overflow a file watcher: then every file is looked at again.
const MAX_CHANGES = 50;
// Windows can report another case than the folder listing. The caches and the watcher both name absolute paths.
const keyOf = (file) => file.normalize().toLowerCase();
const A_FILE = { isFile: () => true, isDirectory: () => false };

/**
 * What a cache has to look at again. `begin()` starts a pass, which can rely on what the last complete pass kept,
 * except for the files reported since. It relies on nothing while that is not known: after a pass that failed or never
 * ended, and beside another pass, which can replace what this one kept.
 */
class ChangeReader {
  #covers;
  #pending = new Set();
  #complete = false;
  #missed = false;
  #latest = 0;

  constructor(covers) {
    this.#covers = covers;
  }

  note(files) {
    // Each change comes once per spelling of the folder.
    if (files && this.#pending.size < MAX_CHANGES * files.length)
      for (const file of files) this.#pending.add(keyOf(file));
    else {
      this.#complete = false;
      this.#missed = true;
    }
  }

  begin() {
    const changed = this.#complete ? this.#pending : null,
      covers = this.#covers,
      pass = ++this.#latest;
    this.#pending = new Set();
    this.#complete = false;
    this.#missed = false;
    return {
      /** The file is still the one that `stamp` was taken from. */
      unchanged: (file, stamp) =>
        changed !== null && covers(file) && !changed.has(keyOf(file)) && !unsettledStamp(stamp),
      /** The folder that held `files` still holds exactly those. */
      sameListing: (files) => changed !== null && files.every(covers),
      /** There is still no such file. */
      stillAbsent: (file) => changed !== null && covers(file),
      end: (succeeded) => {
        this.#complete = succeeded && this.#latest === pass && !this.#missed;
      },
    };
  }
}

/**
 * The changes a file watcher reported, for the caches of one runtime (`reader()` for each). Before the watcher is
 * ready, and after a change that adds or removes a file, a cache compares every file with what it kept. It always does
 * so for a file the watcher does not report.
 */
export class SourceChanges {
  #readers = [];
  #ignored = null;
  #covered = new Map();
  #roots;

  constructor(sourceDir) {
    const root = path.resolve(sourceDir);
    let real = root;
    try {
      real = fs.realpathSync.native(root);
    } catch {
      /* The import reports a folder that is not there. */
    }
    // The importer names files below the resolved folder, the watcher below the configured one.
    this.#roots = [...new Set([root, real])];
  }

  #rootOf(file) {
    return this.#roots.find((root) => file.startsWith(root + path.sep));
  }

  #covers = (file) => {
    let covered = this.#covered.get(file);
    if (covered === undefined) {
      covered = this.#ignored !== null && this.#rootOf(file) !== undefined && !this.#ignored(file, A_FILE);
      this.#covered.set(file, covered);
    }
    return covered;
  };

  reader() {
    const reader = new ChangeReader(this.#covers);
    this.#readers.push(reader);
    return reader;
  }

  /** From now on the watcher reports every change of a file it does not ignore; null when it no longer does. */
  listen(ignored) {
    this.#ignored = ignored;
    this.#covered.clear();
    this.unknown();
  }

  /** Anything can have changed. */
  unknown() {
    for (const reader of this.#readers) reader.note(null);
  }

  note(event, file) {
    const from = event === 'change' ? this.#rootOf(file) : undefined;
    const files = from && this.#roots.map((root) => root + file.slice(from.length));
    for (const reader of this.#readers) reader.note(files);
  }
}

/** For a cache without a watcher: every pass compares every file. */
export const everyFile = {
  begin: () => ({ unchanged: () => false, sameListing: () => false, stillAbsent: () => false, end() {} }),
};
