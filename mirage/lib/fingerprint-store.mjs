// Fingerprint digests kept between processes. A digest is the content hash of a whole tree (evidence.mjs); every process
// that starts a runtime needs the toolkit's own, and the tree rarely differs from what the previous process hashed.
//
// What the store is trusted for. It is a cache and proves nothing: an entry is answered as the digest of the tree whose
// file stats it names, and whoever can write the folder can write an entry. The folder is therefore one that only this
// account writes (fingerprintStoreFolder), and a folder that is a link, or lies elsewhere than its path says, is not
// used at all. A program of this account can still write an entry, as it can change the toolkit's files themselves.
// So a digest from here is what the processes of one developer saw of their own files (the implementation fingerprints
// of a runtime's status, the staleness of a verification report, the source fingerprint), and nothing may take it as
// proof against that user or use it to decide what a caller may do.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { privateSocketFolder } from './socket-path.mjs';

const VERSION = 1;
const SHA256 = /^[0-9a-f]{64}$/;
// The only names this module writes: an entry, and the file beside it that a write renames over it.
const ENTRY = /^[0-9a-f]{32}\.json$/;
const TEMPORARY = /^[0-9a-f]{32}\.json\.\d+\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
// Trees that no longer exist (temporary copies) and files of interrupted writers are removed after this long. It is
// no term of validity: an entry is answered for the file stats it names, however old it is.
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** Whether `real`, a path the file system answered, is the place `expected` names (Windows compares without case). */
const samePlace = (real, expected) => path.relative(expected, real) === '';

/** The folder of local application data of a Windows account, as the system names it, when it lies in the user profile. */
function localApplicationData(env, home) {
  const [profile, local] = [home, env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')].map((folder) =>
    fsSync.realpathSync.native(folder),
  );
  const below = path.relative(profile, local);
  if (!below || below.split(path.sep)[0] === '..' || path.isAbsolute(below))
    throw new Error('The local application data folder is outside the user profile.');
  return local;
}

function findStoreFolder({
  platform = process.platform,
  tmpdir = os.tmpdir(),
  env = process.env,
  home = os.homedir(),
} = {}) {
  try {
    if (platform === 'win32') return path.join(localApplicationData(env, home), 'paqvilo', 'fingerprints');
    return path.join(fsSync.realpathSync.native(privateSocketFolder(tmpdir)), 'fingerprints');
  } catch {
    return null;
  }
}

let ownFolder;
/**
 * This account's folder for stored digests, or null when it has none that other accounts cannot write: a planted entry
 * would be answered as this tree's digest. On Windows it is `paqvilo\fingerprints` in the account's local application
 * data, which must lie in the user profile: a file mode protects nothing there, and the temporary folder can be one
 * that every account writes. Elsewhere it is in the account's private folder (mode 700, checked) in the temporary
 * folder. The path is spelled as the file system does, so that a link put in its place later shows; the folder itself
 * is made by the first write. Options are for tests: without them the answer is found once per process.
 */
export function fingerprintStoreFolder(options) {
  if (options) return findStoreFolder(options);
  if (ownFolder === undefined) ownFolder = findStoreFolder();
  return ownFolder;
}

/**
 * Whether file times of this kind can show a rewrite for as long as an entry is kept. A volume that keeps whole
 * seconds (FAT keeps two) gives a file that is rewritten in the tick it was written in, or after the clock was set
 * back, the time it had. A process rules that out for itself through the racy window of evidence.mjs; nothing rules it
 * out for a month. A tree without one finer time is therefore hashed by every process and never stored.
 */
export const keepsFineTimes = (timeNs) => timeNs % 1_000_000_000n !== 0n;

/** The nearest folder above `folder` that exists, or `folder` itself. */
async function existingFolder(folder) {
  for (let current = folder; ; current = path.dirname(current)) {
    try {
      await fs.lstat(current);
      return current;
    } catch (error) {
      if (error.code !== 'ENOENT' || path.dirname(current) === current) throw error;
    }
  }
}

/**
 * `folder` when it can be used: a folder that lies where its path says. A link in its place (a junction, a symbolic
 * link) or in the path to it leads to files of something else, which a store must neither answer from nor remove;
 * null then, and for a folder that is absent or cannot be read. With `create` a missing folder is made, below folders
 * that passed the same check.
 */
async function ownedFolder(folder, { create = false } = {}) {
  try {
    const expected = path.resolve(folder);
    if (create) {
      const existing = await existingFolder(expected);
      if (!samePlace(await fs.realpath(existing), existing)) return null;
      if (existing !== expected) await fs.mkdir(expected, { recursive: true, mode: 0o700 });
    }
    if (!(await fs.lstat(expected)).isDirectory()) return null;
    return samePlace(await fs.realpath(expected), expected) ? expected : null;
  } catch {
    return null;
  }
}

/** The entry of the `kind` of digest of the tree at the real path `root`. */
const entryFile = (folder, kind, root) =>
  path.join(folder, createHash('sha256').update(`${kind}\0${root}`).digest('hex').slice(0, 32) + '.json');

/**
 * The stored digest of the tree, or null unless a complete entry names this tree, kind and stat `signature`. An entry
 * that is absent, unreadable, cut short, of another shape or written for other file stats says nothing, and neither
 * does any entry of a folder that cannot be used (ownedFolder).
 */
export async function readStoredFingerprint(folder, { kind, root, signature }) {
  try {
    const owned = await ownedFolder(folder);
    if (!owned) return null;
    const entry = JSON.parse(await fs.readFile(entryFile(owned, kind, root), 'utf8'));
    const valid =
      entry?.version === VERSION &&
      entry.kind === kind &&
      entry.root === root &&
      entry.signature === signature &&
      typeof entry.digest === 'string' &&
      SHA256.test(entry.digest);
    return valid ? entry.digest : null;
  } catch {
    return null;
  }
}

/** Removes the files of this module that are older than KEPT_MS: its own names, regular files only, links never followed. */
async function removeExpired(folder) {
  const now = Date.now();
  const entries = await fs.readdir(folder, { withFileTypes: true });
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && (ENTRY.test(entry.name) || TEMPORARY.test(entry.name)))
      .map(async (entry) => {
        const file = path.join(folder, entry.name);
        try {
          const info = await fs.lstat(file);
          if (info.isFile() && now - info.mtimeMs > KEPT_MS) await fs.unlink(file);
        } catch {
          /* removed by another process, or held open: the next write tries again */
        }
      }),
  );
}

/**
 * Stores the digest for the next process. Readers see the earlier entry or this one, never a part: the entry is
 * written beside its name and renamed over it, and of several writers at once the last rename stays. A store that cannot
 * be written (read-only, full, a rename refused while another process holds the file) or used (ownedFolder) is only a
 * digest hashed again.
 */
export async function writeStoredFingerprint(folder, { kind, root, signature, digest }) {
  const owned = await ownedFolder(folder, { create: true });
  if (!owned) return;
  const file = entryFile(owned, kind, root);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ version: VERSION, kind, root, signature, digest }), {
      flag: 'wx',
      mode: 0o600,
    });
    await fs.rename(temporary, file);
  } catch {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
  await removeExpired(owned).catch(() => {});
}
