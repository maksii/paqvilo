import fs from 'node:fs/promises';
import { orderedMap } from '../../lense/async-map.mjs';
import { fileStamp } from './solution-cache.mjs';

const IO_CONCURRENCY = 64;
// A stat holds no file open. Many at once need few turns of a process that also answers requests.
const STAT_CONCURRENCY = 1024;

/**
 * The text of portal source files and what an import parsed from it, kept between the imports of one runtime. Every
 * import still lists the folder and checks each file's identity, so it gives the same portal as a first import; only
 * a file that changed (or changed too recently for its stamp to prove it unchanged) is read and parsed again.
 */
export class PortalSourceCache {
  #files = new Map();
  /** How much the last `texts()` call read; the others were answered from the cache. */
  stats = { files: 0, read: 0 };

  /** The text of each file ('' for one that cannot be read). Files that are no longer listed are forgotten. */
  async texts(files) {
    const previous = this.#files;
    this.#files = new Map();
    let read = 0;
    const changed = [];
    await orderedMap(files, STAT_CONCURRENCY, async (file) => {
      const stamp = await fileStamp(file).then(
        (found) => found.stamp,
        () => null,
      );
      const known = previous.get(file);
      if (stamp !== null && known?.stamp === stamp) this.#files.set(file, known);
      else if (stamp !== null) changed.push({ file, stamp });
    });
    await orderedMap(changed, IO_CONCURRENCY, async ({ file, stamp }) => {
      read++;
      const text = await fs.readFile(file, 'utf8').catch(() => null);
      if (text !== null) this.#files.set(file, { stamp, text, derived: new Map() });
    });
    this.stats = { files: files.length, read };
    return new Map(files.map((file) => [file, this.#files.get(file)?.text ?? '']));
  }

  /** The value `compute()` derived from this text of `file`. Each caller gets its own copy, so none sees another's edits. */
  derive(file, text, key, compute) {
    const entry = this.#files.get(file);
    if (entry?.text !== text) return compute();
    if (!entry.derived.has(key)) entry.derived.set(key, compute());
    return structuredClone(entry.derived.get(key));
  }
}
