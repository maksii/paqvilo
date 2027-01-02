// The content of web files that an export lists without their attachment, or with an empty one, captured from the reference site by
// `paqvilo mirage capture-web-files`. The files lie beside the state file with a manifest and join the portal after its
// import, so the site's page access, headers and caching apply to them as to an exported file. The export stays unchanged.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { orderedMap } from '../../lense/async-map.mjs';
import { describeStatus, fetchOnline } from '../../lense/online.mjs';
import { portalField } from './portal-field.mjs';
import { comparableContent } from './web-file-content.mjs';
import { releaseWriterLock, takeWriterLock, writerLockBusyMessage } from './transactional-files.mjs';

/** The folder of the captures, beside the state file. */
export const CAPTURED_WEB_FILES = 'captured-web-files';
export const capturedWebFilesFolder = (stateFile) =>
  stateFile ? path.join(path.dirname(path.resolve(stateFile)), CAPTURED_WEB_FILES) : null;

const MANIFEST = 'manifest.json';
const MAX_BYTES = 128 * 1024 * 1024; // the largest attachment Dataverse stores
const TIMEOUT_MS = 120_000;
const CONCURRENCY = 4;
const RESERVED_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const keyOf = (origin, id) => `${origin} ${String(id).toLowerCase()}`;
const mediaType = (value) =>
  String(value ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();

function readManifest(folder) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, MANIFEST), 'utf8'));
    if (manifest?.version === 1 && manifest.files && typeof manifest.files === 'object') return manifest;
  } catch {
    // No capture yet, or a damaged manifest: a new capture writes it again.
  }
  return { version: 1, files: {} };
}

/** The captured file of an entry while it lies in the folder and has the recorded content, else null. */
function capturedFile(folder, entry) {
  if (typeof entry?.file !== 'string') return null;
  const file = path.resolve(folder, entry.file);
  if (!file.startsWith(folder + path.sep)) return null;
  let fd;
  try {
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size !== entry.bytes || opened.size > MAX_BYTES) return null;
    const declared = fs.lstatSync(file);
    if (!declared.isFile() || opened.dev !== declared.dev || opened.ino !== declared.ino) return null;
    // A link in an intermediate directory would point outside the capture's declared location.
    if (fs.realpathSync(file) !== path.join(fs.realpathSync(folder), path.relative(folder, file))) return null;
    return sha256(fs.readFileSync(fd)) === entry.sha256 ? file : null;
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'ENOTDIR', 'EISDIR'].includes(error.code)) return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function realFolder(folder) {
  try {
    return folder && fs.realpathSync(folder);
  } catch {
    return null;
  }
}

/** Whether the export has the file of a web file with 0 bytes. An empty file of a profile or a correction is meant so. */
function isEmptyExport({ file, content, metadata }) {
  if (!file || content || metadata._suppliedFile || String(portalField(metadata, 'cloudblobaddress') ?? '').trim())
    return false;
  return fs.statSync(file, { throwIfNoEntry: false })?.size === 0;
}

/**
 * The portal with the captures of `origin` as content of the web files that have none. The same portal when there is no
 * such capture. A file that the export has again wins over its capture; one with 0 bytes does not.
 */
export function withCapturedWebFiles(portal, { stateFile, origin }) {
  const folder = realFolder(capturedWebFilesFolder(stateFile));
  if (!folder || !origin || !portal) return portal;
  const { files } = readManifest(folder);
  const captured = [];
  const withCapture = (item) => {
    const entry = files[keyOf(origin, item.id)];
    const file = entry?.path === item.url ? capturedFile(folder, entry) : null;
    if (!file) return null;
    const mimeType = item.metadata.mimetype ?? item.metadata._attachment?.mimeType ?? (entry.contentType || null);
    captured.push({ ...item, file, root: folder, mimeType });
    return captured.at(-1);
  };
  const missing = (portal.webFilesWithoutContent ?? []).filter((item) => !withCapture(item));
  const added = [...captured];
  const exported = (portal.webFiles ?? []).map((item) =>
    files[keyOf(origin, item.id)] && isEmptyExport(item) ? (withCapture(item) ?? item) : item,
  );
  if (!captured.length) return portal;
  const ids = new Set(captured.map(({ id }) => id));
  return {
    ...portal,
    webFiles: [...exported, ...added],
    webFilesWithoutContent: missing,
    diagnostics: [
      ...portal.diagnostics.filter((item) => item.code !== 'webfile-missing' || !ids.has(item.recordId)),
      {
        code: 'WEB_FILE_CONTENT_CAPTURED',
        severity: 'info',
        count: captured.length,
        folder,
        message: `${captured.length} web file(s) without content in the export, or with an empty file, are served from copies captured from ${origin}.`,
      },
    ],
  };
}

// ---- The capture --------------------------------------------------------------------------------------------------------

const isMarkup = (name, type) => /\.x?html?$/i.test(name) || /html/i.test(type);
const looksLikeHtml = (body) =>
  /^\s*(?:<!doctype html|<html[\s>])/i.test(body.subarray(0, 512).toString('latin1').replace(/^ï»¿/, ''));

/** Why an answer is not the content of the web file, or null. */
function refusal({ item, result, signedIn }) {
  const { status, body, contentType, error } = result;
  if (status !== 200) {
    const reason = error ?? describeStatus(status);
    const signIn = !signedIn && (status === 401 || status === 403 || (status >= 300 && status < 400));
    return signIn ? `${reason}; a signed-in browser can read it with --cdp` : reason;
  }
  if (!body.length) return 'the answer is empty';
  const own = item.metadata.mimetype ?? item.metadata._attachment?.mimeType ?? '';
  // A site answers an unknown or a protected address with a page.
  if (!isMarkup(item.url, own) && (mediaType(contentType) === 'text/html' || looksLikeHtml(body)))
    return 'the answer is an HTML page, such as a sign-in page, not the file';
  return null;
}

function fileNameOf(item) {
  const name = item.url.split('/').at(-1);
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    // A literal percent sign.
  }
  const safe =
    decoded
      .replaceAll(/[^\w.-]/g, '_')
      .replace(/^\.+/, '_')
      .slice(-100) || 'file';
  return RESERVED_NAME.test(safe) ? `_${safe}` : safe;
}

// Each replaced character keeps its code, so two texts never get one name.
const coded = (text, replaced) =>
  text.replaceAll(replaced, (character) => `_${character.codePointAt(0).toString(16)}_`);

/**
 * The name for an address, `https` unless it says otherwise. Windows drops a dot at the end of a name; a host of dots only
 * stays as it is, for storeFile to refuse.
 */
function originName(origin) {
  const { protocol, host } = new URL(origin);
  const plain = coded(host, /[^a-z0-9.-]/gu);
  const name = plain.endsWith('.') && !/^\.+$/.test(plain) ? `${plain.slice(0, -1)}_2e_` : plain;
  return protocol === 'https:' ? name : `${protocol.slice(0, -1)}_${name}`;
}

/** The names below the folder for the capture of a web file: from the reference address and the export's record only. */
const captureNames = (origin, item) => [
  originName(origin),
  coded(String(item.id).toLowerCase(), /[^a-z0-9-]/gu),
  fileNameOf(item),
];

const isPlainName = (name) => /^[\w.-]+$/.test(name) && !/^\.+$/.test(name);

// A failed refresh must leave the previous manifest and its verified bytes usable together.
// Hold the old inode until the manifest rename succeeds. A failed rollback keeps that backup.
function publishCapture(staged, file, exists, record) {
  const backup = exists && record ? staged + '.previous' : null;
  if (backup) fs.linkSync(file, backup);
  try {
    fs.renameSync(staged, file);
  } catch (error) {
    if (backup) fs.unlinkSync(backup);
    throw error;
  }
  try {
    record?.();
  } catch (error) {
    if (backup) fs.renameSync(backup, file);
    else fs.unlinkSync(file);
    throw error;
  }
  if (backup) fs.unlinkSync(backup);
}

/**
 * Writes `bytes` to the file that `names` give below `folder`, a real path. Returns why it does not, or null. Each name is
 * one plain path part, each folder on the way is a real one, and the file is new or a regular file, so nothing is written
 * outside the folder or through a link.
 */
function storeFile(folder, names, bytes, record) {
  if (bytes.length > MAX_BYTES) return `the content exceeds ${MAX_BYTES / 1024 / 1024} MiB`;
  if (!names.every(isPlainName)) return 'its address or its record gives no safe file name';
  const outside = 'its place in the capture folder is a link or not a file';
  let parent = folder;
  for (const name of names.slice(0, -1)) {
    parent = path.join(parent, name);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(parent).isDirectory()) return outside;
  }
  const file = path.join(parent, names.at(-1));
  if (fs.realpathSync(parent) !== parent || !file.startsWith(folder + path.sep)) return outside;
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) return outside;
  const staged = path.join(parent, `${randomUUID()}.tmp`);
  // Only a successful exclusive create gives us a file to write or remove.
  const fd = fs.openSync(staged, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
    } finally {
      fs.closeSync(fd);
    }
    publishCapture(staged, file, existing, record);
  } catch (error) {
    fs.rmSync(staged, { force: true });
    throw error;
  }
  return null;
}

/**
 * The web files a capture concerns: `{ item, empty, entry }`, where `empty` says that the export has the file with 0
 * bytes, and `entry` is the capture that exists already. One whose content a correction supplies has no entry: the run
 * serves the content of the correction.
 */
function wantedFiles(portal, { folder, origin, paths }) {
  const { files } = readManifest(folder);
  const missing = [
    ...(portal.webFilesWithoutContent ?? []).map((item) => ({ item, empty: false })),
    ...(portal.webFiles ?? []).filter(isEmptyExport).map((item) => ({ item, empty: true })),
    ...(portal.webFiles ?? [])
      .filter(({ suppliedBy }) => suppliedBy)
      .map((item) => ({ item, empty: item.suppliedBy.empty })),
  ];
  const known = new Set(missing.map(({ item }) => item.url));
  const unknown = paths?.find((url) => !known.has(url));
  if (unknown !== undefined)
    throw new Error(`${unknown} is not a web file without content in this export. Run with --list for the paths.`);
  return missing
    .filter(({ item }) => !paths || paths.includes(item.url))
    .map(({ item, empty }) => {
      const entry = item.suppliedBy ? null : files[keyOf(origin, item.id)];
      return { item, empty, entry: entry?.path === item.url && capturedFile(folder, entry) ? entry : null };
    });
}

const measured = (bytes) => ({ bytes: bytes.length, sha256: sha256(bytes) });

const reported = ({ item, empty, entry }, status, extra = {}) => ({
  id: item.id,
  name: item.name,
  path: item.url,
  status,
  ...(empty && { empty }),
  ...(entry && { bytes: entry.bytes, sha256: entry.sha256, capturedAt: entry.capturedAt }),
  ...(item.suppliedBy && {
    correction: { id: item.suppliedBy.id, file: item.suppliedBy.file },
    ...measured(item.content),
  }),
  ...extra,
});

function listedStatus({ item, entry, empty }) {
  if (item.suppliedBy) return 'supplied';
  if (entry) return 'captured';
  return empty ? 'empty' : 'missing';
}

/**
 * The web files without content, `captured`, `missing`, `empty` (the export has the file with 0 bytes) or `supplied` (a
 * `correction` gives the content); reads local files only.
 */
export const listMissingWebFiles = (portal, { stateFile, origin, paths }) =>
  wantedFiles(portal, { folder: capturedWebFilesFolder(stateFile), origin, paths }).map((wanted) =>
    reported(wanted, listedStatus(wanted)),
  );

/** Whether the hosted file has 0 bytes, as the export has it: the export is right. */
const isEmptyToo = ({ empty, entry }, { status, body }) => empty && !entry && status === 200 && !body.length;

/** The report of a read file whose content a correction supplies: whether the hosted content is the same. */
function comparedWithSupplied(wanted, { result, signedIn }) {
  const { item } = wanted;
  const reason = isEmptyToo(wanted, result) ? null : refusal({ item, result, signedIn });
  if (reason) return reported(wanted, 'failed', { reason });
  const [hosted, supplied] = [result.body, item.content].map((bytes) => comparableContent(item.metadata, bytes));
  const isSame = hosted === supplied;
  return reported(wanted, isSame ? 'unchanged' : 'differs', { hosted: measured(result.body) });
}

/** Stores a read file below `folder` with its entry in the manifest, unless it is there already, and reports it. */
function storedCapture(wanted, { result, signedIn }, { folder, origin, capturedAt }) {
  const { item, empty, entry } = wanted;
  if (isEmptyToo(wanted, result)) return reported(wanted, 'unchanged');
  const reason = refusal({ item, result, signedIn });
  if (reason) return reported(wanted, 'failed', { reason });
  const content = measured(result.body);
  if (entry?.sha256 === content.sha256) return reported(wanted, 'unchanged');
  const names = captureNames(origin, item);
  const captured = {
    id: item.id,
    origin,
    path: item.url,
    file: names.join('/'),
    ...content,
    contentType: mediaType(result.contentType),
    signedIn,
    capturedAt,
  };
  const refused = storeFile(folder, names, result.body, () => recordCapture(folder, keyOf(origin, item.id), captured));
  if (refused) return reported(wanted, 'failed', { reason: refused });
  return reported({ item, empty, entry: captured }, entry ? 'updated' : 'captured');
}

/** Writes the manifest after each file, so an interrupted capture keeps what it has. */
function recordCapture(folder, key, captured) {
  const manifest = readManifest(folder);
  manifest.files[key] = captured;
  const unrecorded = storeFile(folder, [MANIFEST], Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
  if (unrecorded) throw new Error(`${path.join(folder, MANIFEST)} was not written: ${unrecorded}.`);
}

/**
 * Reads the web files without content from `origin` and stores them. `request` is a Playwright request context of a
 * signed-in browser; without it the reads are anonymous. A capture that exists is kept unless `refresh` is set. So is the
 * content that a correction supplies (`supplied`); with `refresh` the hosted file is only compared with it, in a text file
 * apart from line ends, and never stored. Resolves with one entry per file: status `captured`, `updated`, `unchanged`, `kept`, `supplied`,
 * `differs` or `failed`.
 */
export async function captureMissingWebFiles(
  portal,
  { stateFile, origin, paths, refresh = false, request = null, signal, now = () => new Date() },
) {
  const target = capturedWebFilesFolder(stateFile);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const folder = fs.realpathSync(target);
  const manifestFile = path.join(folder, MANIFEST);
  const lock = await takeWriterLock(manifestFile);
  if (lock.busy) throw new Error(writerLockBusyMessage(lock.busy));
  try {
    return await orderedMap(wantedFiles(portal, { folder, origin, paths }), CONCURRENCY, async (wanted) => {
      const { item, entry } = wanted;
      if (entry && !refresh) return reported(wanted, 'kept');
      if (item.suppliedBy && !refresh) return reported(wanted, 'supplied');
      const result = await fetchOnline(origin, item.url, 3, {
        signal,
        request,
        timeout: TIMEOUT_MS,
        maxBytes: MAX_BYTES,
      });
      const read = { result, signedIn: Boolean(request) };
      return item.suppliedBy
        ? comparedWithSupplied(wanted, read)
        : storedCapture(wanted, read, { folder, origin, capturedAt: now().toISOString() });
    });
  } finally {
    await releaseWriterLock(manifestFile, lock);
  }
}
