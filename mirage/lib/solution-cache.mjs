import { createJsonTextCoalescer } from './json-text.mjs';
import { orderedMap } from '../../lense/async-map.mjs';
import { directoryFiles } from '../../lense/directory-files.mjs';
import { recordedStamp } from '../../lense/file-cache.mjs';
import fs from 'node:fs/promises';
import { createReadStream, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runInSteps } from './cooperative.mjs';
import { everyFile } from './source-changes.mjs';
import { assertProjectOutput } from './project-output.mjs';
import { keepOriginal } from './start-writes.mjs';
import { types } from 'node:util';

// One header line, then one line per entry: `[file, entry]` JSON, or `D<key>\t<json>` for one
// part of a derived value (kept as text until it is read). Every line is parsed natively and
// independently, so loading never builds the complete document in one string.
const FORMAT = 3;
const HEADER = JSON.stringify({ format: FORMAT });
const DERIVED = 'D';
// Large blocks: each read or write waits for a turn of a runtime that also answers requests while it reloads.
const BLOCK_BYTES = 8 * 1024 * 1024;

/** The lines of a cache file; nothing when it does not start with this format's header. */
async function* cacheLines(file) {
  let rest = null;
  for await (const chunk of createReadStream(file, { encoding: 'utf8', highWaterMark: BLOCK_BYTES })) {
    let start = 0,
      end;
    const text = rest === null ? chunk : rest + chunk;
    if (rest === null) {
      if (!text.startsWith(HEADER + '\n')) return;
      start = HEADER.length + 1;
    }
    while ((end = text.indexOf('\n', start)) !== -1) {
      if (end > start) yield text.slice(start, end);
      start = end + 1;
    }
    rest = text.slice(start);
  }
  if (rest) yield rest;
}

// Different readers of one source file retain independent result objects, but
// often contain identical form XML. Share only immutable string values within
// that file; the pool itself dies immediately and never retains other sources.
function coalesceSourceText(results) {
  const strings = new Map(),
    visited = new WeakSet(),
    pending = [results];
  while (pending.length) {
    coalesceSourceItem(pending.pop(), { strings, visited, pending });
  }
}

function coalesceSourceItem(item, context) {
  const { visited } = context;
  if (!item || typeof item !== 'object' || types.isProxy(item) || visited.has(item)) return;
  const prototype = Object.getPrototypeOf(item);
  if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) return;
  visited.add(item);
  for (const key of Object.keys(item)) coalesceSourceProperty(item, key, context);
}

function coalesceSourceProperty(item, key, context) {
  const { strings, pending } = context;
  const descriptor = Object.getOwnPropertyDescriptor(item, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) return;
  const value = descriptor.value;
  if (typeof value === 'string' && value.length >= 256) {
    if (!strings.has(value)) strings.set(value, value);
    else if (descriptor.writable) Object.defineProperty(item, key, { ...descriptor, value: strings.get(value) });
  } else if (value && typeof value === 'object') pending.push(value);
}

/** Run an async mapper with bounded concurrency while preserving input order. */
export async function mapLimit(items, limit, mapper) {
  const list = [...items];
  // This legacy adapter clamps non-positive/fractional limits and accepts numeric strings.
  const workers = Math.floor(Math.min(Math.max(1, limit), list.length));
  if (!workers) return new Array(list.length);
  return orderedMap(list, workers, mapper);
}

/** A look at the disk for each call: the stat that a stamp is made from, and the bytes. */
const fileReads = {
  stat: (file) => fs.stat(file, { bigint: true }),
  bytes: (file) => fs.readFile(file),
};

const DIGEST_SKIP = new Set(['.git', '.portalconfig', 'node_modules', '.paqvilo']);
const digestCache = new Map();

/**
 * The same SHA-256 as evidence.mjs `sourceFingerprint(dir)` (relative path, NUL, bytes,
 * NUL for every file in code-unit name order, depth first; symlinks and .git/.portalconfig/
 * node_modules/.paqvilo skipped), with directories and files read concurrently. The
 * digest is recomputed only when a file's size, mtime, ctime or identity changed, or
 * when a file changed too recently for its stat to prove it unchanged (recordedStamp).
 * `inSteps` reads the files in short synchronous steps: a runtime that answers requests meanwhile
 * needs far fewer turns for that than for many small asynchronous reads. `bytes` (a SourceBytes)
 * keeps the small files for the next digest, which then opens only the ones that changed. When it follows a file
 * watcher, the next digest also lists no folder and checks only the reported files. `reads` (a SourceStartReads) is
 * what the import before this digest saw of the files, which the digest then does not look at again.
 */
export async function sourceDirectoryDigest(dir, { inSteps = false, bytes = null, reads = fileReads } = {}) {
  const pass = bytes?.begin();
  let digest = null;
  try {
    digest = await digestPass(path.resolve(dir), pass, inSteps, reads);
  } finally {
    if (digest === null) pass?.fail();
  }
  return digest;
}

async function digestPass(root, pass, inSteps, reads) {
  const listed = pass?.listed(root);
  const files = listed?.files ?? (await directoryFiles(root, { skip: DIGEST_SKIP, concurrency: 1024 }));
  const stampOf = async (file) => {
    const stat = await reads.stat(file);
    return recordedStamp(
      stat,
      `${path.relative(root, file)}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\0${stat.ino}`,
    );
  };
  const stamps = listed ? [...listed.stamps] : await mapLimit(files, 1024, stampOf);
  for (const index of listed?.changed ?? []) stamps[index] = await stampOf(files[index]);
  pass?.list(root, files, stamps);
  const signature = createHash('sha256').update(stamps.join('\n')).digest('hex');
  const cached = digestCache.get(root);
  if (cached?.signature === signature) {
    pass?.keepAll();
    return cached.digest;
  }
  const digest = inSteps
    ? await runInSteps(digestSteps(root, files, stamps, pass))
    : await digestFiles(root, files, stamps, pass, reads);
  pass?.finish();
  digestCache.set(root, { signature, digest });
  return digest;
}

// Files hashed as one block, which is kept while none of them changes.
const DIGEST_BLOCK = 128;
const KEPT_FILE_BYTES = 64 * 1024;
const KEPT_TOTAL_BYTES = 32 * 1024 * 1024;
const readText = (file) => fs.readFile(file, 'utf8');
/**
 * What the first portal import of a start saw of each file, for the digest that follows it: one stat and one read of a
 * file for both. The import asks while this is `open`: its stat and its text are kept, the text read as the import
 * always reads it. After `seal()` nothing more is kept and the import looks at the disk for itself again; the digest
 * then gets the kept stat of a file, which was taken before its text was read, so the stamp it makes from it is one it
 * could have taken itself, and the bytes of that text. Text that holds U+FFFD may stand for bytes that were no UTF-8:
 * those bytes, like every file the import did not read, the digest reads itself. `end()` forgets everything.
 */
export class SourceStartReads {
  #stats = new Map();
  #texts = new Map();
  #open = true;

  /** True while the import of the start may still ask. */
  get open() {
    return this.#open;
  }

  #kept(kept, file, look) {
    let found = kept.get(file);
    if (!found && this.#open) {
      found = look(file);
      kept.set(file, found);
      // A look that failed is forgotten: the next reader looks for itself.
      found.catch(() => kept.get(file) === found && kept.delete(file));
    }
    return found ?? look(file);
  }

  stat(file) {
    return this.#kept(this.#stats, file, fileReads.stat);
  }

  /** For the import, after its stat of the file. */
  text(file) {
    return this.#open ? this.#kept(this.#texts, file, readText) : readText(file);
  }

  /** For the digest, after its stat of the file. */
  async bytes(file) {
    const text = await this.#texts.get(file)?.catch(() => undefined);
    if (text === undefined || text.includes('\uFFFD')) return fileReads.bytes(file);
    return Buffer.from(text, 'utf8');
  }

  seal() {
    this.#open = false;
  }

  end() {
    this.seal();
    this.#stats.clear();
    this.#texts.clear();
  }
}

/**
 * The bytes of the small files of one source folder, kept between the digests of one runtime. An export has thousands
 * of them, and opening each costs far more than hashing it. A file is reused only while its stamp is the same. Digests
 * can overlap: each fills its own pass (`begin()`), and a finished one replaces what was kept.
 */
export class SourceBytes {
  #kept = new Map();
  #listing = null;
  #blocks = new Map();
  #changes;

  constructor({ changes = everyFile } = {}) {
    this.#changes = changes;
  }

  begin() {
    const pass = this.#changes.begin(),
      known = this.#kept,
      knownBlocks = this.#blocks,
      current = new Map(),
      blocks = new Map();
    let total = 0,
      listing = null;
    /** `stamp` has to be taken before the bytes were read. */
    const keep = (file, stamp, body) => {
      if (body.length > KEPT_FILE_BYTES || total + body.length > KEPT_TOTAL_BYTES) return;
      total += body.length;
      current.set(file, { stamp, body });
    };
    return {
      keep,
      /** The bytes kept for `file` with this stamp, or undefined. */
      recall(file, stamp) {
        const found = known.get(file);
        if (found?.stamp !== stamp) return undefined;
        keep(file, stamp, found.body);
        return found.body;
      },
      /** The files and stamps of the last digest, and which to check again; null when the folder has to be listed. */
      listed: (root) => {
        const last = this.#listing;
        if (last?.root !== root || !pass.sameListing(last.files)) return null;
        const changed = last.files.keys().filter((index) => !pass.unchanged(last.files[index], last.stamps[index]));
        return { ...last, changed: [...changed] };
      },
      list(root, files, stamps) {
        listing = { root, files, stamps };
      },
      /** The digest input of a run of files: what the last digest composed for the same stamps, or `compose()`. */
      block(key, compose) {
        const block = knownBlocks.get(key) ?? compose();
        blocks.set(key, block);
        return block;
      },
      finish: () => {
        this.#kept = current;
        this.#blocks = blocks;
        this.#listing = listing;
        pass.end(true);
      },
      /** For a digest that is known without the bytes. */
      keepAll: () => {
        this.#listing = listing;
        pass.end(true);
      },
      fail: () => pass.end(false),
    };
  }
}

const NUL = Buffer.from('\0');
const digestInput = (root, file, bytes) => [
  Buffer.from(path.relative(root, file).replaceAll('\\', '/')),
  NUL,
  bytes,
  NUL,
];
function digestFile(hash, root, file, bytes) {
  for (const part of digestInput(root, file, bytes)) hash.update(part);
}

function* digestSteps(root, files, stamps, bytes) {
  const hash = createHash('sha256');
  const bodyOf = (file, stamp) => {
    let body = bytes?.recall(file, stamp);
    if (!body) {
      body = readFileSync(file);
      bytes?.keep(file, stamp, body);
    }
    return body;
  };
  for (let start = 0; start < files.length; start += DIGEST_BLOCK) {
    const run = files.slice(start, start + DIGEST_BLOCK),
      runStamps = stamps.slice(start, start + DIGEST_BLOCK),
      bodies = [];
    for (const [index, file] of run.entries()) {
      bodies.push(bodyOf(file, runStamps[index]));
      yield;
    }
    const compose = () => Buffer.concat(run.flatMap((file, index) => digestInput(root, file, bodies[index])));
    // Hashing one block costs far less than four calls for each file in it.
    if (bytes && bodies.every((body) => body.length <= KEPT_FILE_BYTES))
      hash.update(bytes.block(runStamps.join('\n'), compose));
    else for (const [index, file] of run.entries()) digestFile(hash, root, file, bodies[index]);
  }
  return hash.digest('hex');
}

async function digestFiles(root, files, stamps, bytes, reads) {
  const hash = createHash('sha256');
  const window = 256;
  for (let start = 0; start < files.length; start += window) {
    const slice = files.slice(start, start + window);
    const contents = await mapLimit(slice, 32, (file) => reads.bytes(file));
    slice.forEach((file, index) => {
      bytes?.keep(file, stamps[start + index], contents[index]);
      digestFile(hash, root, file, contents[index]);
    });
  }
  return hash.digest('hex');
}

// Parsed results shared by every SolutionFileCache of this process while a share is open
// (shareSolutionParses): the runtimes `serve --project` starts parse a common Solution file
// once. Entries are keyed by file and stamp; results are stored and handed out as copies.
let processEntries = null;

/**
 * Share parsed results between caches until `close()`; nested shares use the outer one.
 * Outside a share every cache parses for itself, so no parsed copy outlives startup.
 * A new share starts with the results `stored` (a SolutionFileCache) holds.
 */
export function shareSolutionParses(stored = null) {
  const opened = !processEntries;
  if (opened) processEntries = new Map(stored?.entries);
  return {
    close() {
      if (opened) processEntries = null;
    },
  };
}

const withResult = (current, stamp, hash, id, value) => ({
  stamp,
  hash,
  results: { ...(current?.hash === hash ? current.results : {}), [id]: value },
});

function shareEntry(file, entry, parserId) {
  if (!processEntries || !entry) return;
  const shared = processEntries.get(file);
  // The owner may have edited its copy. A stamp refresh needs only the original shared result.
  if (shared?.hash === entry.hash && Object.hasOwn(shared.results, parserId)) {
    processEntries.set(file, { ...shared, stamp: entry.stamp });
    return;
  }
  const value = structuredClone(entry.results[parserId]);
  processEntries.set(file, withResult(shared, entry.stamp, entry.hash, parserId, value));
}

/**
 * File identity used to reuse parsed results: size, modification/change time and inode. A file
 * changed too recently for its stat to prove it unchanged gets a stamp that matches nothing.
 */
export async function fileStamp(file, reads = fileReads) {
  const stat = await reads.stat(file);
  return {
    stamp: recordedStamp(stat, `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`),
    size: Number(stat.size),
    isFile: stat.isFile(),
  };
}

async function readHashed(file, size) {
  const bytes = await fs.readFile(file);
  if (!bytes.length && size) throw new Error(`The file came back empty, although its size is ${size} bytes.`);
  return { bytes, hash: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * Parsed-file cache for solution sources. A matching file identity enables reuse
 * without a read. Otherwise the bytes are hashed and the parse is reused only if
 * the hash and parser identifier match. Without a cache file, reuse is limited to
 * the lifetime of the object.
 */
export class SolutionFileCache {
  constructor(file = null) {
    assertProjectOutput(file);
    this.file = file ? path.resolve(file) : null;
    this.entries = new Map();
    this.used = new Set();
    // Derived values (deriveValue): key -> JSON text parts.
    this.derived = new Map();
    this.usedDerived = new Set();
    this.dirty = false;
    this.stats = { hits: 0, misses: 0 };
    // Hits served from another cache of this process (shareSolutionParses).
    this.processHits = 0;
  }
  /** With `readOnly` the stored results are used, and `file` is never written. */
  static async open(file, { readOnly = false } = {}) {
    const cache = new SolutionFileCache(readOnly ? null : file);
    if (!file) return cache;
    try {
      const retainText = createJsonTextCoalescer();
      for await (const line of cacheLines(path.resolve(file))) {
        if (line.startsWith(DERIVED)) {
          const tab = line.indexOf('\t');
          if (tab < 0) throw new SyntaxError('Invalid derived cache line');
          const key = line.slice(DERIVED.length, tab);
          if (!cache.derived.has(key)) cache.derived.set(key, []);
          cache.derived.get(key).push(line.slice(tab + 1));
          continue;
        }
        const [name, entry] = JSON.parse(line);
        if (typeof name === 'string' && entry && typeof entry.stamp === 'string' && entry.results) {
          retainText(entry);
          coalesceSourceText(entry.results);
          cache.entries.set(name, entry);
        }
      }
    } catch {
      // A missing, unreadable or older-format cache is rebuilt from sources.
      cache.entries.clear();
      cache.derived.clear();
    }
    return cache;
  }
  /**
   * Parse `file` with `parser(text, file)` unless this cache has a matching stamp
   * or content hash, or another cache has one during shareSolutionParses:
   * the portals of `serve --project` parse a common file once. A shared result is handed
   * out as a copy, so no consumer sees another's changes. Returns { value, hash, cached }.
   * The SHA-256 covers the file bytes.
   */
  async parse(file, parserId, parser, known, { binary = false } = {}) {
    const { stamp, size } = known?.stamp ? known : await fileStamp(file);
    this.used.add(file);
    const entry = this.entries.get(file);
    const shared = processEntries?.get(file);
    const isShared = shared !== undefined && Object.hasOwn(shared.results, parserId);
    if (entry?.stamp === stamp && Object.hasOwn(entry.results, parserId)) {
      this.stats.hits++;
      if (!isShared || shared.stamp !== stamp) shareEntry(file, entry, parserId);
      return { value: entry.results[parserId], hash: entry.hash, cached: true };
    }
    if (isShared && shared.stamp === stamp) return this.#takeShared(file, parserId, stamp, shared, entry);
    const { bytes, hash } = await readHashed(file, size);
    if (entry?.hash === hash && Object.hasOwn(entry.results, parserId)) {
      const value = entry.results[parserId];
      const current = this.#store(file, entry, stamp, hash, parserId, value);
      shareEntry(file, current, parserId);
      this.stats.hits++;
      return { value, hash, cached: true };
    }
    // A stored result carries the stamp of its own time: the same bytes written again, or read just after they were written.
    if (isShared && shared.hash === hash) return this.#takeShared(file, parserId, stamp, shared, entry);
    this.stats.misses++;
    const value = await parser(binary ? bytes : bytes.toString('utf8'), file);
    const next = this.#store(file, entry, stamp, hash, parserId, value);
    if (next) {
      coalesceSourceText(next.results);
      shareEntry(file, next, parserId);
    }
    return { value, hash, cached: false };
  }
  // Reads, parsers and computations can finish in either order. Keep concurrent results for the same
  // bytes, and never replace a different version another operation stored while this one was pending.
  #store(file, initial, stamp, hash, id, value) {
    const current = this.entries.get(file);
    if (current !== initial && current?.hash && current.hash !== hash) return;
    const next = withResult(current, stamp, hash, id, value);
    this.entries.set(file, next);
    this.dirty = true;
    return next;
  }
  /** Takes over a copy of the result another cache of this process shares for the same content. */
  #takeShared(file, parserId, stamp, shared, entry) {
    const { hash, results } = shared;
    const value = structuredClone(results[parserId]);
    this.stats.hits++;
    this.processHits++;
    const next = this.#store(file, entry, stamp, hash, parserId, value);
    if (shared.stamp !== stamp) shareEntry(file, next, parserId);
    return { value, hash, cached: true };
  }
  /**
   * A value derived from `file` by `compute()` (for example its last commit time), cached
   * by file path and content: reused while the file's stamp is unchanged, or after a stamp
   * change when the content hash is the same, and only while `key` matches (for example the
   * repository HEAD). Returns the value.
   */
  async remember(file, resultId, key, compute) {
    const { stamp } = await fileStamp(file);
    this.used.add(file);
    const entry = this.entries.get(file);
    let cached = entry?.stamp === stamp ? entry.results[resultId] : undefined;
    let hash = entry?.stamp === stamp ? entry.hash : null;
    if (!cached && entry) {
      hash = createHash('sha256')
        .update(await fs.readFile(file))
        .digest('hex');
      if (hash === entry.hash) cached = entry.results[resultId];
    }
    if (cached && cached.key === key) {
      this.stats.hits++;
      if (entry.stamp !== stamp) this.#store(file, entry, stamp, hash, resultId, cached);
      return cached.value;
    }
    this.stats.misses++;
    // Hashed before the value is computed: a file that changes meanwhile keeps its earlier hash, so the next call
    // recomputes the value.
    hash ??= createHash('sha256')
      .update(await fs.readFile(file))
      .digest('hex');
    const value = await compute();
    this.#store(file, entry, stamp, hash, resultId, { key, value });
    return value;
  }
  /**
   * The SHA-256 of `file`'s bytes, reused while its `stamp` (fileStamp) is unchanged;
   * otherwise `compute()` hashes the file. Synchronous, for synchronous fingerprints.
   */
  knownHash(file, stamp, compute) {
    this.used.add(file);
    const entry = this.entries.get(file);
    if (entry?.stamp === stamp && typeof entry.hash === 'string') return entry.hash;
    const hash = compute();
    this.entries.set(file, entry?.hash === hash ? { ...entry, stamp } : { stamp, hash, results: {} });
    this.dirty = true;
    return hash;
  }
  /**
   * A plain-JSON value derived from `file` (`resultId`), reused while its stamp is unchanged.
   * Synchronous; other results of the same stamp are kept.
   */
  knownResult(file, stamp, resultId, compute) {
    this.used.add(file);
    const entry = this.entries.get(file);
    if (entry?.stamp === stamp && Object.hasOwn(entry.results, resultId)) return entry.results[resultId];
    const value = compute();
    // This listing cannot verify an earlier parse. Preserve it until a read checks its hash.
    if (stamp.startsWith('racy:') || (entry && entry.stamp !== stamp)) return value;
    this.entries.set(file, { stamp, hash: entry?.hash ?? null, results: { ...entry?.results, [resultId]: value } });
    this.dirty = true;
    return value;
  }
  /**
   * Takes the parsed results another cache of this process holds for files this one has none of, so that saving this
   * cache keeps them for the next load.
   */
  adopt(other) {
    for (const [file, entry] of other?.entries ?? []) {
      this.used.add(file);
      const own = this.entries.get(file);
      const results = own?.stamp === entry.stamp ? own.results : {};
      if (Object.keys(entry.results).every((name) => Object.hasOwn(results, name))) continue;
      this.entries.set(file, { ...entry, results: { ...results, ...entry.results } });
      this.dirty = true;
    }
  }
  /**
   * A plain-JSON value computed from inputs that `key` identifies completely (a content
   * fingerprint). It is stored as the JSON text of `split(value)` parts and rebuilt by
   * `join(parts)`, so no single string holds the whole value; every call returns its own value.
   */
  deriveValue(key, compute, { split = (value) => [value], join = ([value]) => value } = {}) {
    if (/[\t\n]/.test(key)) throw new TypeError('A derived cache key is one line without tabs.');
    this.usedDerived.add(key);
    const parts = this.derived.get(key);
    if (parts) return join(parts.map((part) => JSON.parse(part)));
    const value = compute();
    if (this.file) {
      this.derived.set(
        key,
        split(value).map((part) => JSON.stringify(part)),
      );
      this.dirty = true;
    }
    return value;
  }
  /**
   * Drop every parsed and derived result once a load has saved them. A scan keeps its cache for later reads, so an
   * unreleased cache would hold every source file's parse for the life of the runtime. Later reads parse again, and a
   * released cache is never saved, so it cannot overwrite the complete file with the few entries read afterwards.
   */
  release() {
    this.released = true;
    this.entries.clear();
    this.used.clear();
    this.derived.clear();
    this.usedDerived.clear();
  }
  /**
   * Persist the cache; failures leave sources authoritative. With `prune` (default)
   * only entries used in this session are kept, so deleted files leave the cache;
   * partial readers (for example root discovery) keep the other entries.
   */
  async save({ prune = true } = {}) {
    if (!this.file || this.released) return false;
    const pruned =
      prune &&
      ([...this.entries.keys()].some((key) => !this.used.has(key)) ||
        [...this.derived.keys()].some((key) => !this.usedDerived.has(key)));
    if (!this.dirty && !pruned) return false;
    const names = [...(prune ? this.used : this.entries.keys())]
      .filter((key) => this.entries.has(key))
      .sort(/* NOSONAR: preserve default string coercion */);
    const derived = [...(prune ? this.usedDerived : this.derived.keys())]
      .filter((key) => this.derived.has(key))
      .sort(/* NOSONAR: preserve default string coercion */);
    const temp = `${this.file}.${randomUUID()}.tmp`;
    let handle;
    try {
      await keepOriginal(this.file);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      handle = await fs.open(temp, 'wx', 0o600);
      let batch = HEADER + '\n';
      const flush = async (limit) => {
        if (batch.length < limit) return;
        const bytes = Buffer.from(batch);
        batch = '';
        for (let offset = 0; offset < bytes.length;) offset += (await handle.write(bytes, offset)).bytesWritten;
      };
      for (const name of names) {
        batch += JSON.stringify([name, this.entries.get(name)]) + '\n';
        await flush(BLOCK_BYTES);
      }
      for (const key of derived)
        for (const part of this.derived.get(key)) {
          batch += DERIVED + key + '\t' + part + '\n';
          await flush(BLOCK_BYTES);
        }
      await flush(0);
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(temp, this.file);
      this.dirty = false;
      return true;
    } catch {
      await handle?.close().catch(() => {});
      await fs.rm(temp, { force: true }).catch(() => {});
      return false;
    }
  }
}
