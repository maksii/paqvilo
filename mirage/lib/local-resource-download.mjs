// The files behind `localResources` entries: suggestions from the external URLs that confinement blocked, and the explicit
// download of one of them, or of a file that the configuration maps and the checkout lacks (paqvilo mirage local-resources). A download is third-party code that the project decides to
// trust. It is stored and hashed; nothing here runs or parses it.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readIfPresent } from '../../lense/local-file.mjs';
import { MAX_BYTES } from './local-resources.mjs';
import { assertProjectOutput } from './project-output.mjs';
import { assertOutputBelow, assertReportOutput, wouldReplace } from './report-output.mjs';
import { releaseWriterLock, takeWriterLock, writerLockBusyMessage } from './transactional-files.mjs';

/** The record of the downloads in their folder. */
export const MANIFEST = 'local-resources.json';
const TIMEOUT_MS = 60_000;
const MAX_NAME = 120;
const EXTENSIONS = { script: /\.m?js$/i, link: /\.css$/i, iframe: /\.html?$/i };
const CONTENT_TYPES = { script: 'text/javascript', link: 'text/css', iframe: 'text/html' };
const RESERVED_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

const digest = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);
const slashes = (text) => text.replaceAll('\\', '/');
const withoutQuery = (url) => url.origin + url.pathname;

function safeName(text) {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // A literal percent sign.
  }
  const safe = decoded
    .replaceAll(/[^\w.@+-]/g, '_')
    .replace(/^\.+/, '_')
    .replace(/\.$/, '_');
  // The extension stays: Mirage takes the content type from it.
  const extension = /\.\w{1,10}$/.exec(safe)?.[0] ?? '';
  const short = safe.length > MAX_NAME ? safe.slice(0, MAX_NAME - extension.length) + extension : safe;
  return RESERVED_NAME.test(short) ? `_${short}` : short;
}

/**
 * `<host>/<path>` of a URL below the folder of the downloads. Two URLs never share a file: the name gets a hash of the URL
 * unless it is the whole address as it stands, in lower case, because some disks ignore the case of a name.
 */
function fileOf(url) {
  const parts = url.pathname.split('/').filter(Boolean).map(safeName);
  const plain = [safeName(url.host), ...parts].join('/');
  const name = parts.pop() ?? 'index';
  const exact = plain === url.host + url.pathname && plain === plain.toLowerCase() && !url.search;
  const mark = exact ? '' : `.${digest(url.href).slice(0, 8)}`;
  const { name: stem, ext } = path.posix.parse(name);
  return [safeName(url.host), ...parts, stem + mark + ext].join('/');
}

/** The manifest entry of a file; a name counts in any case. */
const recordOf = (files, name) =>
  Object.entries(files).find(([known]) => known.toLowerCase() === name.toLowerCase())?.[1];

/** The record of downloads that a file holds, or null. */
function manifestOf(text) {
  try {
    const manifest = JSON.parse(text);
    return manifest?.version === 1 && manifest.files && typeof manifest.files === 'object' ? manifest : null;
  } catch {
    return null;
  }
}

function readManifest(folder) {
  let text;
  try {
    text = fs.readFileSync(path.join(folder, MANIFEST), 'utf8');
  } catch {
    // No download yet.
  }
  return manifestOf(text) ?? { version: 1, files: {} };
}

/** Refuses a folder in which another file has the name of the record. */
function assertOwnRecord(file) {
  const earlier = readIfPresent(file);
  if (earlier && !manifestOf(earlier)) throw wouldReplace(file, 'a file that is no record of downloads');
}

function replaceFile(file, bytes) {
  const staged = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    // Never through a link that has the staged name.
    fs.writeFileSync(staged, bytes, { flag: 'wx' });
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

/** The `localResources` entry of a URL whose file lies at `file`; the paths of a configuration are relative to `base`. */
function entryOf(url, element, { folder, base }) {
  const file = path.join(folder, fileOf(url));
  const relative = slashes(path.relative(base, file));
  const outside = relative.startsWith('../') || path.isAbsolute(relative);
  return {
    url: url.href,
    file: outside ? file : `./${relative}`,
    // Mirage takes the type from the extension, which an address such as /css2 does not have.
    ...(element && !EXTENSIONS[element].test(file) && { contentType: CONTENT_TYPES[element] }),
  };
}

/** The blocked URLs of a run as `{ url, element, pages, entry, downloaded }`; `entry` is null for what no entry can map. */
export function suggestedResources(blocked, { folder, base }) {
  const suggested = blocked.map((item) => {
    const url = new URL(item.url);
    const entry = item.element ? entryOf(url, item.element, { folder, base }) : null;
    return { ...item, entry, downloaded: Boolean(entry) && fs.existsSync(path.resolve(base, entry.file)) };
  });
  // The same address can be blocked for two reasons; one entry maps it for every element.
  const mapped = new Set();
  return suggested.filter(({ entry }) => !entry || (!mapped.has(entry.url) && mapped.add(entry.url)));
}

/** One line per setting; JSON strings are YAML strings. */
export const entryLines = (entries) => [
  'localResources:',
  ...entries.flatMap(({ url, file, contentType }) => [
    `  - url: ${JSON.stringify(url)}`,
    `    file: ${JSON.stringify(file)}`,
    ...(contentType ? [`    contentType: ${contentType}`] : []),
  ]),
];

// ---- The download -------------------------------------------------------------------------------------------------------

function checkedUrl(text) {
  const url = URL.parse(text);
  if (url?.protocol !== 'https:') throw new Error(`Only https URLs can be downloaded: ${text.split(/[?#]/)[0]}`);
  if (url.username || url.password) throw new Error('A URL with credentials cannot be downloaded.');
  url.hash = '';
  return url;
}

async function readAnswer(url, request) {
  const response = await request(url.href, {
    redirect: 'manual',
    credentials: 'omit',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const refuse = async (reason) => {
    await response.body?.cancel();
    throw new Error(reason);
  };
  if (response.status >= 300 && response.status < 400) {
    const target = URL.parse(response.headers.get('location') ?? '', url.href);
    const where = target ? ` to ${withoutQuery(target)}` : '';
    await refuse(`it redirects${where}; use the final address in the page`);
  }
  if (response.status !== 200) await refuse(`HTTP ${response.status}`);
  const parts = [];
  let size = 0;
  const limit = `it is larger than ${MAX_BYTES / 1024 / 1024} MiB`;
  if (Number(response.headers.get('content-length')) > MAX_BYTES) await refuse(limit);
  for await (const part of response.body ?? []) {
    size += part.length;
    if (size > MAX_BYTES) throw new Error(limit);
    parts.push(part);
  }
  if (!size) throw new Error('the answer is empty');
  return { bytes: Buffer.concat(parts), contentType: response.headers.get('content-type') ?? '' };
}

/** Whether the bytes have one of the strongest hashes that the page's `integrity` names, as a browser checks it. */
function hasIntegrity(bytes, integrity) {
  const hashes = integrity.split(/\s+/).map((item) => /^(sha(?:256|384|512))-(.+)$/.exec(item));
  const strongest = hashes
    .map(([, algorithm]) => algorithm)
    .sort()
    .at(-1);
  return hashes.some(([, algorithm, hash]) => algorithm === strongest && digest(bytes, algorithm, 'base64') === hash);
}

function notesOf(url, element, bytes) {
  const notes = [];
  if (!/\d\.\d|[\da-f]{16}/i.test(url.pathname))
    notes.push('the address names no fixed version, so the live page can get another file later');
  if (element === 'link' && /@import|url\(\s*['"]?(?!data:|#)/i.test(bytes.toString('latin1')))
    notes.push('the style sheet loads other files, which are not downloaded');
  return notes;
}

const isMissing = (file) => !fs.lstatSync(file, { throwIfNoEntry: false });

/** The `localResources` entries that map a URL to a file which is not there, each file once. */
export const missingResources = (mapped) => [
  ...new Map(mapped.filter(({ file }) => file && isMissing(file)).map((entry) => [entry.file, entry])).values(),
];

/**
 * The `localResources` entry that maps an address, and the URL to download for it. As in a page, an entry without a query
 * maps every query, and `http` and `https` are alike. An address without its query finds the only entry that has one.
 */
export function mappedResource(text, mapped) {
  const url = URL.parse(text);
  if (!url) return null;
  url.hash = '';
  const entries = mapped
    .filter((entry) => entry.url)
    .map((entry) => ({ entry, url: new URL(entry.url) }))
    .filter((item) => item.url.host + item.url.pathname === url.host + url.pathname);
  const found = entries.find((item) => item.url.search === url.search) ?? entries.find((item) => !item.url.search);
  if (found) return { entry: found.entry, url };
  if (url.search || entries.length !== 1) return null;
  url.search = entries[0].url.search;
  return { entry: entries[0].entry, url };
}

/** What a mapped file is in a page, by the type that Mirage would serve it with. */
function mappedElement({ file, contentType }) {
  const is = (type, extension) => (contentType ? type.test(contentType) : extension.test(file));
  if (is(/^text\/html\b/i, EXTENSIONS.iframe)) return 'iframe';
  return is(/^text\/css\b/i, EXTENSIONS.link) ? 'link' : 'script';
}

/** A mapped URL with the file to fill; an earlier record of the URL knows the hash that the page names. */
function mappedChoice({ entry, url }, files) {
  const earlier = recordOf(files, fileOf(url));
  const known = earlier?.url === withoutQuery(url) ? earlier : null;
  const element = mappedElement(entry);
  return { url, report: { element, integrity: known?.integrity ?? null }, target: entry.file, mapped: entry };
}

/** The URLs to download with the report of the page that requested each one. */
function chosenResources(urls, { blocked, mapped, files }) {
  return urls.map((text) => {
    const url = checkedUrl(text);
    const configured = mappedResource(text, mapped);
    if (configured && isMissing(configured.entry.file)) return mappedChoice(configured, files);
    const reports = blocked.filter((item) => item.url === withoutQuery(url));
    // A mapped URL is not blocked any more; its earlier download shows that a page requested it.
    const earlier = recordOf(files, fileOf(url));
    if (!reports.length && earlier?.element && earlier.url === withoutQuery(url)) reports.push(earlier);
    if (!reports.length && configured) return mappedChoice(configured, files);
    if (!reports.length)
      throw new Error(`${withoutQuery(url)} was not blocked in this run. Open the page that uses it, then try again.`);
    const report = reports.find(({ element }) => element);
    if (!report) throw new Error(`${withoutQuery(url)}: localResources maps scripts, style sheets and frames only.`);
    return { url, report };
  });
}

/** Reads the answer for a URL, refused when it is not what the page asked for. */
async function acceptedAnswer({ url, report }, request) {
  const { bytes, contentType } = await readAnswer(url, request);
  if (report.element !== 'iframe' && /^text\/html\b/i.test(contentType)) throw new Error('the answer is an HTML page');
  if (report.integrity && !hasIntegrity(bytes, report.integrity))
    throw new Error('it does not have the hash that the integrity attribute of the page names');
  return bytes;
}

/** Refuses a file that a link leads out of its folder. A mapping can name a file elsewhere by its absolute path. */
async function assertDestination(file, { folder, isMapped }) {
  if (isMapped) assertProjectOutput(file);
  const relative = path.relative(folder, file);
  const isElsewhere = relative.split(path.sep)[0] === '..' || path.isAbsolute(relative);
  if (isMapped && (isElsewhere || !fs.existsSync(folder))) return;
  await assertOutputBelow(folder, file);
}

/** An entry of the configuration with its path as the configuration can state it. */
function shownEntry({ url, file, contentType }, base) {
  const relative = slashes(path.relative(base, file));
  const isElsewhere = relative.startsWith('../') || path.isAbsolute(relative);
  return { url, file: isElsewhere ? file : `./${relative}`, ...(contentType && { contentType }) };
}

/** Why the file of a URL cannot be written, or null. */
async function destinationRefusal(file, { folder, base, sourceRoots }, { isRecorded, isMapped }) {
  try {
    await assertDestination(file, { folder: isRecorded ? folder : base, isMapped });
    await assertReportOutput(file, { sourceRoots });
    return null;
  } catch (error) {
    return error.message;
  }
}

/** The result for a file that is there and is not asked for again; null when the URL is to be requested. */
function keptFile({ file, present, known, mapped, refresh }) {
  if (!present) return null;
  if (!refresh) {
    const notes = known && known.sha256 !== present ? ['the file was changed after its download'] : [];
    return { status: 'kept', sha256: present, notes };
  }
  // Nothing says that it was downloaded: it can be the project's own file.
  if (mapped) return { reason: 'the configuration maps it to a file that is there; delete that file to download it' };
  return known
    ? null
    : {
        reason: `${MANIFEST} does not record the file ${file} as a download; delete that file or use --out for another folder`,
      };
}

/** What to say when the manifest recorded another content for the file that was missing. */
const changedNotes = (known, sha256) =>
  known && known.sha256 !== sha256
    ? [`it is not the file that ${MANIFEST} recorded, which had the sha256 ${known.sha256}`]
    : [];

/** The same content keeps the time of its first download. */
const downloadTime = (known, sha256, now) => (known?.sha256 === sha256 ? known.downloadedAt : now().toISOString());

/** Records a download in the manifest of its folder. The address stays without its query, which can hold a key. */
function recordDownload(folder, name, record) {
  const manifest = readManifest(folder);
  manifest.files[name] = record;
  replaceFile(path.join(folder, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
}

/** Downloads one URL unless its file is there, and records it in the manifest. Resolves with its result. */
async function downloadResource({ url, report, target, mapped }, options) {
  const { folder, base, refresh, request, now } = options;
  const address = withoutQuery(url);
  const name = fileOf(url),
    file = target ?? path.join(folder, name);
  // The manifest holds the files of its folder under their own names; a mapped file elsewhere has no record.
  const isRecorded = file === path.join(folder, name);
  const state = mapped ? { mapped: true } : {};
  const failed = (reason) => ({ url: address, status: 'failed', ...state, entry: null, reason, notes: [] });
  const entry = mapped ? shownEntry(mapped, base) : entryOf(url, report.element, { folder, base });
  const refusal = await destinationRefusal(file, options, { isRecorded, isMapped: Boolean(mapped) });
  if (refusal !== null) return failed(refusal);
  const known = isRecorded ? recordOf(readManifest(folder).files, name) : undefined;
  if (known && known.url !== address)
    return failed(`${name} holds the download of ${known.url}; use --out for another folder`);
  const earlier = readIfPresent(file);
  const present = earlier && digest(earlier);
  const kept = keptFile({ file, present, known, mapped, refresh });
  if (kept?.reason) return failed(kept.reason);
  if (kept) return { url: address, ...state, entry, ...kept };
  try {
    const bytes = await acceptedAnswer({ url, report }, request);
    const sha256 = digest(bytes);
    if (sha256 !== present) replaceFile(file, bytes);
    if (isRecorded)
      recordDownload(folder, name, {
        url: address,
        bytes: bytes.length,
        sha256,
        element: report.element,
        integrity: report.integrity ?? null,
        downloadedAt: downloadTime(known, sha256, now),
      });
    return {
      url: address,
      status: sha256 === present ? 'unchanged' : 'downloaded',
      ...state,
      entry,
      bytes: bytes.length,
      sha256,
      notes: [...(present ? [] : changedNotes(known, sha256)), ...notesOf(url, report.element, bytes)],
    };
  } catch (error) {
    return failed(error.cause?.message ?? error.message);
  }
}

/**
 * Downloads each URL once into `folder`. Only an https URL that a page requested is accepted: `blocked` is the list of
 * the runtime, or one that `mapped`, the `localResources` entries of the configuration with absolute paths, maps to a file
 * that is missing; that file is then written where the entry names it. A file that is there already is kept unless
 * `refresh` is set, which replaces only a file that the manifest records. The files must lie outside `sourceRoots`, the portal source and the Solution folders. Resolves with
 * one result per URL: `{ url, status, mapped, entry, bytes, sha256, notes }` with status `downloaded`, `unchanged`, `kept`
 * or `failed` and its `reason`; `mapped` says that the configuration has the entry already.
 */
export async function downloadResources(
  urls,
  { blocked = [], mapped = [], folder, base, sourceRoots = [], now = () => new Date(), ...given },
) {
  await assertReportOutput(folder, { sourceRoots });
  assertProjectOutput(folder);
  const chosen = chosenResources(urls, { blocked, mapped, files: readManifest(folder).files });
  return downloadChosen(chosen, { folder, base, sourceRoots, now, ...given });
}

/** Downloads every file that `mapped` names and that is missing, as downloadResources does; an address it refuses is a failure. */
export async function downloadMissingResources(
  mapped,
  { folder, base, sourceRoots = [], now = () => new Date(), ...given },
) {
  const { files } = readManifest(folder);
  const refused = [];
  const chosen = [];
  for (const entry of missingResources(mapped))
    try {
      chosen.push(mappedChoice({ entry, url: checkedUrl(entry.url) }, files));
    } catch (error) {
      const url = withoutQuery(new URL(entry.url));
      refused.push({ url, status: 'failed', mapped: true, entry: null, reason: error.message, notes: [] });
    }
  return [...(await downloadChosen(chosen, { folder, base, sourceRoots, now, ...given })), ...refused];
}

async function downloadChosen(chosen, { refresh = false, request = fetch, now, ...at }) {
  const { folder } = at;
  const all = async () => {
    const results = [];
    for (const item of chosen) results.push(await downloadResource(item, { ...at, refresh, request, now }));
    return results;
  };
  // Only what goes into the folder of the downloads has a record there.
  if (chosen.every(({ url, target }) => target && target !== path.join(folder, fileOf(url)))) return all();
  await assertReportOutput(folder, { sourceRoots: at.sourceRoots });
  assertProjectOutput(folder);
  fs.mkdirSync(folder, { recursive: true });
  const manifestFile = path.join(folder, MANIFEST);
  await assertOutputBelow(folder, manifestFile);
  assertOwnRecord(manifestFile);
  const lock = await takeWriterLock(manifestFile);
  if (lock.busy) throw new Error(writerLockBusyMessage(lock.busy));
  try {
    return await all();
  } finally {
    await releaseWriterLock(manifestFile, lock);
  }
}
