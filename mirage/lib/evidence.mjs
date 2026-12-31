import { requiredArgument } from './required-argument.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { orderedMap } from '../../lense/async-map.mjs';
import { stateDigest } from './state-stream.mjs';
import { statFiles } from './file-stamps.mjs';
import { keepsFineTimes, readStoredFingerprint, writeStoredFingerprint } from './fingerprint-store.mjs';

export const stateFingerprint = (
  state = requiredArgument('stateFingerprint(state)', 'a runtime state with config and data'),
) => stateDigest({ config: state.config, data: state.data });

/** Loaded modules and files served on demand must both remain stable for evidence. */
export const implementationEvidence = (
  loaded = requiredArgument('implementationEvidence(loaded, current)', 'the loaded implementation fingerprint'),
  current = requiredArgument('implementationEvidence(loaded, current)', 'the current implementation fingerprint'),
) => ({
  loadedImplementationFingerprint: loaded,
  implementationFingerprint: createHash('sha256').update(loaded).update('\0').update(current).digest('hex'),
  implementationChanged: loaded !== current,
});

/** Hash observed export bytes, not a guessed deployed commit. Symlinks are never followed. */
export async function sourceFingerprint(
  sourceDir = requiredArgument('sourceFingerprint(sourceDir)', 'a source directory'),
) {
  return fingerprint(sourceDir, false);
}

/**
 * The folders of the toolkit's mirage folder that the published package leaves out (the root package.json `files`): its
 * tests, their browser lanes, the SDK gates with their build products, and the test support and volume scripts. The
 * implementation digest covers the files that are shipped, so a checkout and an installed package of one release have
 * the same digest and an edited test changes no evidence. test/evidence-coverage.test.mjs fails for a folder of mirage
 * that is neither shipped nor listed here. Not exported: the acceptance API exports every name of this module.
 */
const UNSHIPPED_IMPLEMENTATION_FOLDERS = Object.freeze([
  'test',
  'test-browser',
  'test-sdk',
  'test-support',
  'test-volume',
]);
// The digests kept between processes are of this rule alone (fingerprint-store.mjs validates the kind of an entry): one
// made when the digest covered other folders is never answered.
const IMPLEMENTATION_KIND = `implementation without ${UNSHIPPED_IMPLEMENTATION_FOLDERS.join(', ')}`;

/** The shipped files of a mirage folder (UNSHIPPED_IMPLEMENTATION_FOLDERS). Export/plugin hashes retain every file. */
export async function implementationSourceFingerprint(
  sourceDir = requiredArgument('implementationSourceFingerprint(sourceDir)', 'a source directory'),
) {
  return fingerprint(sourceDir, true);
}

function excludedEntry(root, dir, entry, implementation) {
  if (entry.isSymbolicLink() || ['.git', '.portalconfig', 'node_modules', '.paqvilo'].includes(entry.name)) return true;
  return implementation && dir === root && entry.isDirectory() && UNSHIPPED_IMPLEMENTATION_FOLDERS.includes(entry.name);
}

// A file or folder removed while the walk runs (a test or tool cleaning up) is not part of the fingerprint.
const gone = (error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

// One awaited read per file costs a thread-pool round trip each (seconds for the toolkit tree on a loaded Windows host),
// so files are read this many at a time, below the default descriptor limits, and hashed in walk order.
const READ_CONCURRENCY = 32;

/**
 * Files in sorted depth-first order. Each level's directories are read concurrently (the same round-trip cost as
 * file reads); a directory removed during the walk has no files.
 */
async function fingerprintFiles(root, implementation) {
  const children = new Map();
  let level = [root];
  while (level.length) {
    const nested = await orderedMap(level, READ_CONCURRENCY, async (dir) => {
      const entries = ((await fs.readdir(dir, { withFileTypes: true }).catch(gone)) ?? [])
        .filter((entry) => !excludedEntry(root, dir, entry, implementation))
        // Code-unit order: a locale-aware order depends on the process locale and changes the hash.
        .sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
      children.set(dir, entries);
      return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name));
    });
    level = nested.flat();
  }
  const files = [];
  const flatten = (dir) => {
    for (const entry of children.get(dir)) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) flatten(file);
      else if (entry.isFile()) files.push(file);
    }
  };
  flatten(root);
  return files;
}

async function fingerprint(sourceDir, implementation) {
  sourceDir = path.resolve(sourceDir);
  const files = await fingerprintFiles(sourceDir, implementation);
  const hash = createHash('sha256'),
    reads = [];
  const read = (index) => {
    if (index >= files.length) return;
    const content = fs.readFile(files[index]).catch(gone);
    content.catch(() => {}); // a read still in flight when an earlier one fails is not an unhandled rejection
    reads[index] = content;
  };
  for (let index = 0; index < READ_CONCURRENCY; index++) read(index);
  for (const [index, file] of files.entries()) {
    const content = await reads[index]; // NOSONAR: await kept: the value may be a thenable and timing matters
    reads[index] = null;
    read(index + READ_CONCURRENCY);
    if (!content) continue;
    hash.update(path.relative(sourceDir, file).replaceAll('\\', '/'));
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

const fingerprintCache = new Map();
// File times advance in ticks (Linux coarse clocks, Windows timer ticks, FAT 2 s), so a second same-size write in the
// tick of the first keeps every stat field. A digest is reused only when no file changed within this window of the walk.
const RACY_WINDOW_NS = 2_000_000_000n;
/**
 * The same digest as sourceFingerprint, recomputed only when a file is added, removed or
 * its size, modification/change time or identity differs. A file written within RACY_WINDOW_NS
 * of the walk could change again without a visible stat change, so its digest is never reused.
 */
export async function cachedSourceFingerprint(
  sourceDir = requiredArgument('cachedSourceFingerprint(sourceDir)', 'a source directory'),
) {
  return (await cachedFingerprint(sourceDir, false)).digest;
}

/**
 * With `store` (a folder, see fingerprintStoreFolder) the digest is also kept between processes under the same rule:
 * the next process on a tree with the same stats reads the stored digest instead of every file.
 *
 * With `storeLater` (a promise of such a folder, or of null) the digest is of the files as they are at the call: their
 * stats are taken at once, and their bytes are read, or the store is asked, when the promise settles. A file that
 * changed in between can no longer be read as it was. The answer is then a digest that no tree has, which differs
 * from every digest of the tree taken later, and never the digest of the changed files.
 */
export async function cachedImplementationSourceFingerprint(
  sourceDir = requiredArgument('cachedImplementationSourceFingerprint(sourceDir)', 'a source directory'),
  { store = null, storeLater = null } = {},
) {
  if (storeLater) return earlierFingerprint(path.resolve(sourceDir), storeLater);
  return (await cachedFingerprint(sourceDir, true, store)).digest;
}

// A caller arriving while the same tree is being fingerprinted (a state read during a runtime's start) waits for that
// walk, then compares stats against its cached result instead of hashing every file again.
const pendingFingerprints = new Map();
const cacheKeyOf = (root, implementation) => `${implementation ? 'implementation' : 'source'}\0${root}`;
/** The digest of the tree with the stat signature it belongs to. */
function cachedFingerprint(sourceDir, implementation, store = null) {
  const root = path.resolve(sourceDir);
  const cacheKey = cacheKeyOf(root, implementation);
  const pending = pendingFingerprints.get(cacheKey);
  if (pending) return pending.catch(() => {}).then(() => cachedFingerprint(sourceDir, implementation, store));
  const walk = signedFingerprint(root, implementation, cacheKey, store).finally(() => {
    if (pendingFingerprints.get(cacheKey) === walk) pendingFingerprints.delete(cacheKey);
  });
  pendingFingerprints.set(cacheKey, walk);
  return walk;
}

/**
 * The stat signature of the tree now. `settled`: no file changed within the racy window of this walk, so a digest of
 * these stats may be reused. `storable`: its file times can also show a later rewrite to another process (keepsFineTimes).
 */
async function treeSignature(root, implementation) {
  const walked = BigInt(Date.now()) * 1_000_000n;
  let newest = 0n,
    storable = false;
  const files = await fingerprintFiles(root, implementation);
  // Batch the complete metadata walk off the event loop: each tiny native stat
  // no longer needs its own thread-pool callback and event-loop turn.
  const stats = await statFiles(files);
  const stamps = stats.map((stat, index) => {
    const file = files[index];
    if (!stat) return null;
    for (const time of [stat.mtimeNs, stat.ctimeNs]) {
      if (time > newest) newest = time;
      storable ||= keepsFineTimes(time);
    }
    return `${path.relative(root, file)}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\0${stat.ino}`;
  });
  const lines = stamps.filter((line) => line !== null);
  const signature = createHash('sha256').update(lines.join('\n')).digest('hex');
  return { signature, settled: newest < walked - RACY_WINDOW_NS, storable };
}

/** Remembers the stored digest of a tree with this signature, and answers it; null when the store has none. */
async function storedFingerprint(store, root, implementation, cacheKey, signature) {
  const stored = await storedEntry(store, root, implementation, signature);
  if (stored?.digest) fingerprintCache.set(cacheKey, { signature, digest: stored.digest });
  return stored;
}

async function signedFingerprint(root, implementation, cacheKey, store) {
  const { signature, settled, storable } = await treeSignature(root, implementation);
  const cached = fingerprintCache.get(cacheKey);
  if (cached?.signature === signature) return cached;
  // An entry is stored only for a settled tree, so one with this signature was hashed from these very files. The
  // signature is taken before the hash: a file changed while it ran has other stats in the next walk, in any process.
  const stored = store && storable ? await storedFingerprint(store, root, implementation, cacheKey, signature) : null;
  if (stored?.digest) return { signature, digest: stored.digest };
  const digest = await fingerprint(root, implementation);
  if (settled) {
    fingerprintCache.set(cacheKey, { signature, digest });
    if (stored) await writeStoredFingerprint(store, { ...stored.entry, digest });
  } else fingerprintCache.delete(cacheKey);
  return { signature, digest };
}

/** The digest of the implementation files as they were when called; see cachedImplementationSourceFingerprint. */
async function earlierFingerprint(root, storeLater) {
  const cacheKey = cacheKeyOf(root, true);
  const earlier = await treeSignature(root, true);
  const store = await storeLater;
  const cached = fingerprintCache.get(cacheKey);
  if (cached?.signature === earlier.signature) return cached.digest;
  // A stored digest of the earlier stats is the digest of the earlier files, whatever the tree holds by now.
  const stored =
    store && earlier.storable ? await storedFingerprint(store, root, true, cacheKey, earlier.signature) : null;
  if (stored?.digest) return stored.digest;
  const now = await cachedFingerprint(root, true, store);
  if (now.signature === earlier.signature) return now.digest;
  return createHash('sha256').update('files changed before they were hashed\0').update(earlier.signature).digest('hex');
}

/** The store's entry for the tree, named by its real path, with the digest it holds; null when the tree has no path. */
async function storedEntry(store, root, implementation, signature) {
  const real = await fs.realpath(root).catch(() => null);
  if (!real) return null;
  const entry = { kind: implementation ? IMPLEMENTATION_KIND : 'source', root: real, signature };
  return { entry, digest: await readStoredFingerprint(store, entry) };
}

export function observedEvidence(report, state) {
  if (!report) return null;
  const stale =
    report.simulator?.stateSha256 !== stateFingerprint(state) ||
    report.simulator?.sourceFingerprint !== state.status.sourceFingerprint ||
    !state.status.implementationFingerprint ||
    report.simulator?.implementationFingerprint !== state.status.implementationFingerprint ||
    report.localOrigin !== state.status.localOrigin;
  return {
    ...report,
    stale,
    passed: report.passed === true && !stale,
    verified: report.verified === true && !stale,
    originalPassed: report.passed,
  };
}
