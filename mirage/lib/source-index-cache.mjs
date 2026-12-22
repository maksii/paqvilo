import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { recordedStamp } from '../../lense/file-cache.mjs';

/** The identity of a file for one index build, or null when it cannot be read. */
function stampOf(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return recordedStamp(stat, `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
  } catch {
    return null;
  }
}

// Longer texts are hashed again: for those the bytes cost more than the call, and keeping them would hold the export twice.
const KEPT_TEXT_LENGTH = 1024;

/**
 * What the source index (portal-source-index.mjs) derived from each file, kept between the indexes one runtime builds.
 * A file with the same identity is not opened again; one that changed, or changed too recently for its identity to
 * prove it unchanged, is. Entries no build used are dropped by the build after it.
 */
export class SourceIndexCache {
  #previous = new Map();
  #current = new Map();
  #previousHashes = new Map();
  #hashes = new Map();
  /** Files the last build had to open. */
  opened = 0;

  begin() {
    this.#previous = this.#current;
    this.#current = new Map();
    this.#previousHashes = this.#hashes;
    this.#hashes = new Map();
    this.opened = 0;
  }

  /** The SHA-256 of a text, as hex. An index hashes a key, a name or a title for every record, mostly the same ones. */
  hash(text) {
    let value = this.#hashes.get(text) ?? this.#previousHashes.get(text);
    value ??= createHash('sha256').update(text).digest('hex');
    if (text.length <= KEPT_TEXT_LENGTH) this.#hashes.set(text, value);
    return value;
  }

  #entry(file) {
    let entry = this.#current.get(file);
    if (entry) return entry;
    const stamp = stampOf(file);
    const known = this.#previous.get(file);
    entry = stamp !== null && known?.stamp === stamp ? known : { stamp, values: new Map() };
    this.#current.set(file, entry);
    return entry;
  }

  /** `compute()` for this file and key, or what an earlier build computed from the same file. A failure is not kept. */
  derive(file, key, compute) {
    const { values } = this.#entry(file);
    if (values.has(key)) return values.get(key);
    this.opened++;
    const value = compute();
    values.set(key, value);
    return value;
  }

  /** The known value for this file and key; undefined when a build has to compute it (`remember`). */
  recall(file, key) {
    return this.#entry(file).values.get(key);
  }

  remember(file, key, value) {
    this.#entry(file).values.set(key, value);
  }
}
