import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jsonErrorLocation } from './json-diagnostics.mjs';

// Link failures meaning the filesystem has no hard links (FAT32, exFAT, some shares).
export const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR', 'EINVAL', 'EXDEV', 'EMLINK']);

/** Publish a staged file without replacing an existing path. The caller removes the staged file. */
export async function publishExclusive(temporary, file) {
  try {
    await fs.promises.link(temporary, file);
  } catch (error) {
    if (!NO_LINKS.has(error.code)) throw error;
    await fs.promises.copyFile(temporary, file, fs.constants.COPYFILE_EXCL);
  }
}

/** Keeps the permissions of a file that a save replaces: `temporary` was created for its owner only. */
export async function keepPermissions(temporary, existing, personal) {
  // Windows has no permission bits; other file systems may refuse them.
  if (process.platform === 'win32' || !existing) return;
  let mode = existing.mode & (personal ? 0o600 : 0o777);
  const { uid, gid } = await fs.promises.stat(temporary);
  // Without its group the file would open to another group.
  if (gid !== existing.gid)
    await fs.promises.chown(temporary, uid, existing.gid).catch(() => {
      mode &= ~0o070;
    });
  await fs.promises.chmod(temporary, mode).catch(() => {});
}

// Windows starts no program in a folder whose path is longer than 258 characters, also with long paths enabled. Node
// reports it as a missing program and, for piped output, raises an unhandled stream error that ends the process.
const WINDOWS_FOLDER_LIMIT = 258;

/** Refuses `folder` as the working folder of a child process where Windows could not start one in it. */
export function assertProcessFolder(folder, platform = process.platform) {
  if (platform !== 'win32' || path.resolve(folder).length <= WINDOWS_FOLDER_LIMIT) return;
  throw Object.assign(
    new Error(
      `Windows cannot start a program in a folder whose path is longer than ${WINDOWS_FOLDER_LIMIT} characters: ${path.resolve(folder)}. Move it to a shorter path.`,
    ),
    { code: 'ENAMETOOLONG' },
  );
}

// The legacy Windows resolver walks every path component with synchronous lstat.
// Native resolution keeps the same canonical-path boundary without that walk.
export function realLocalPath(file) {
  return process.platform === 'win32' ? fs.realpathSync.native(file) : fs.realpathSync(file);
}

/** The real path of `file`. A part that does not exist yet keeps its name below the real path of its closest folder. */
export function nearestRealPath(file) {
  const absolute = path.resolve(file);
  for (let existing = absolute; ; existing = path.dirname(existing)) {
    try {
      return path.join(fs.realpathSync.native(existing), path.relative(existing, absolute));
    } catch {
      if (path.dirname(existing) === existing) return absolute;
    }
  }
}

/** A path for comparison: a link, a substituted or mapped drive, a short name and, on Windows, letter case change nothing. */
export function canonicalPath(file) {
  const real = nearestRealPath(file);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * The other computer whose share holds `file`, by its spelling alone, or null. A drive letter mapped to one is not seen.
 * Asking a server that does not answer holds the whole process until Windows gives up, which takes about twenty seconds.
 */
export function otherServer(file) {
  const server = /^\\\\(?:\?\\UNC\\)?([^\\?.][^\\]*)/i.exec(path.resolve(file))?.[1].toLowerCase();
  if (!server || ['localhost', os.hostname().toLowerCase()].includes(server) || /^127(?:\.\d+){3}$/.test(server))
    return null;
  return server;
}

/** The volume and number the file system keeps `file` under, or null for a missing file or one without a number. */
function fileNumber(file) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat?.ino ? identity(stat) : null;
}

/** The bytes of a file, or null when there is none: one read, so that the file cannot go between a check and the read. */
export function readIfPresent(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/** Whether a file, or a link to one, is at the path; false for what cannot be read. */
export function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Whether a folder, or a link to one, is at `file`; false for what cannot be read. */
export function isFolder(file) {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether two spellings name one file or folder. A share of this computer keeps its own spelling of a path, so two existing
 * paths are also compared by the number of the file. Numbers of different computers say nothing about each other.
 */
export function samePath(a, b) {
  if (!a || !b) return false;
  const paths = [canonicalPath(a), canonicalPath(b)];
  if (paths[0] === paths[1]) return true;
  if (paths.some(otherServer)) return false;
  try {
    const [first, second] = paths.map(fileNumber);
    return first !== null && first === second;
  } catch {
    return false;
  }
}

// Read-only, never following a final link. The mode only applies to a created file, and these flags never create one.
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const OWNER_ONLY = 0o600;

const identity = (stat) => `${stat.dev}:${stat.ino}`;
const version = (stat) => `${identity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const settled = (result) => {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
};
function checkSize(stat, maxBytes) {
  if (!stat.isFile() || stat.size > maxBytes || !Number.isSafeInteger(Number(stat.size)))
    throw new Error('Local file is not regular or exceeds its read limit');
}

/** Editors write a UTF-8 byte order mark; it is not content, and parsers refuse it or read it into the first name. */
export function stripByteOrderMark(text) {
  return text.startsWith(String.fromCodePoint(0xfeff)) ? text.slice(1) : text;
}

/** The refusal of savedText, for a reader that can go on without the file. */
export class EncodingError extends Error {}

/**
 * The content of a file a person saves, given its bytes decoded as UTF-8: the text without its byte order mark. UTF-16,
 * which Windows PowerShell 5.1 writes for `>` and `>>`, is refused by name: its mark decodes to two replacement
 * characters and its text to NUL characters, which no other text holds.
 */
export function savedText(text, file) {
  const marked = text.startsWith('\uFFFD\uFFFD');
  const wide = text.includes('\0');
  if (marked && (wide || text.length === 2)) throw new EncodingError(`${file} is saved as UTF-16. Save it as UTF-8.`);
  if (wide) throw new EncodingError(`${file} holds UTF-16 text or other NUL characters. Save it as UTF-8.`);
  return stripByteOrderMark(text);
}

/** The package.json of `directory`. A refusal names the file and the position, never the content. */
export function readPackageManifest(directory) {
  const file = path.join(directory, 'package.json');
  const text = savedText(fs.readFileSync(file, 'utf8'), file);
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const { line, column } = jsonErrorLocation(text);
    // eslint-disable-next-line preserve-caught-error -- The parser's message quotes the content of the file.
    throw new Error(`${file} is not valid JSON (line ${line}, column ${column}). Fix the file.`);
  }
}

/** Read one validated file descriptor, bounded even if a writer grows the file.
 * Confinement checks use resolved roots; identity checks reject path swaps. Files
 * may legitimately change during editing: callers retry rather than using mixed bytes.
 */
export async function readLocalFile(file, { root, maxBytes = 32 * 1024 * 1024, encoding } = {}) {
  // Independent observations run together (each is a thread-pool round trip) and are judged in
  // the order the checks are written, so the first failing check still decides the error.
  const [resolved, resolvedRoot] = await Promise.allSettled([
    fs.promises.realpath(file),
    root ? fs.promises.realpath(root) : null,
  ]);
  const real = settled(resolved);
  if (root && !inside(settled(resolvedRoot), real)) throw new Error('Local file is outside its source root');
  const handle = await fs.promises.open(real, READ_FLAGS, OWNER_ONLY);
  try {
    // Windows file IDs can exceed Number's exact range. Keep identities and
    // timestamps exact; convert only the validated byte length for Buffer APIs.
    const before = await handle.stat({ bigint: true });
    checkSize(before, maxBytes);
    const expectedSize = Number(before.size);
    const [current, linked] = await Promise.allSettled([
      fs.promises.realpath(file),
      fs.promises.stat(real, { bigint: true }),
    ]);
    if (settled(current) !== real || identity(settled(linked)) !== identity(before))
      throw new Error('Local file changed before reading');
    const buffer = Buffer.allocUnsafe(expectedSize + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== expectedSize) throw new Error('Local file changed during reading');
    const [own, after, relinked] = await Promise.allSettled([
      handle.stat({ bigint: true }),
      fs.promises.realpath(file),
      fs.promises.stat(real, { bigint: true }),
    ]);
    if (
      version(settled(own)) !== version(before) ||
      settled(after) !== real ||
      identity(settled(relinked)) !== identity(before)
    )
      throw new Error('Local file changed during reading');
    const body = buffer.subarray(0, size);
    return encoding ? body.toString(encoding) : body;
  } finally {
    await handle.close();
  }
}

// The roots the running admission resolved, by the spelling a reader names them with; null outside an admission.
let admittedRoots = null;

/**
 * One admission of source roots. `work` runs synchronously, and the readLocalFileSync calls inside it resolve each
 * `root` once instead of once for every file: a pass over a folder reads hundreds of files below one root. The real
 * path of a root is trusted for that admission only. The next admission, a nested one and whatever an asynchronous
 * `work` does after its first await resolve the root again, and a root that could not be resolved is not kept. Each
 * read still checks its own file: the real path before opening, before the bytes and after them, and the identity.
 */
export function withRootAdmission(work) {
  const outer = admittedRoots;
  admittedRoots = new Map();
  try {
    return work();
  } finally {
    admittedRoots = outer;
  }
}

function realRootPath(root) {
  if (!admittedRoots) return realLocalPath(root);
  let real = admittedRoots.get(root);
  if (real === undefined) {
    real = realLocalPath(root);
    admittedRoots.set(root, real);
  }
  return real;
}

export function readLocalFileSync(file, { root, maxBytes = 32 * 1024 * 1024, encoding, expectedRealPath } = {}) {
  const real = realLocalPath(file);
  // An opt-in caller validation boundary also refuses a link inserted before this reader's first realpath.
  if (expectedRealPath !== undefined && real !== expectedRealPath) throw new Error('Local file changed before reading');
  if (root && !inside(realRootPath(root), real)) throw new Error('Local file is outside its source root');
  const descriptor = fs.openSync(real, READ_FLAGS, OWNER_ONLY);
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    checkSize(before, maxBytes);
    const expectedSize = Number(before.size);
    if (realLocalPath(file) !== real || identity(fs.statSync(real, { bigint: true })) !== identity(before))
      throw new Error('Local file changed before reading');
    const buffer = Buffer.allocUnsafe(expectedSize + 1);
    let size = 0;
    while (size < buffer.length) {
      const bytesRead = fs.readSync(descriptor, buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (
      size !== expectedSize ||
      version(fs.fstatSync(descriptor, { bigint: true })) !== version(before) ||
      realLocalPath(file) !== real ||
      identity(fs.statSync(real, { bigint: true })) !== identity(before)
    )
      throw new Error('Local file changed during reading');
    const body = buffer.subarray(0, size);
    return encoding ? body.toString(encoding) : body;
  } finally {
    fs.closeSync(descriptor);
  }
}
