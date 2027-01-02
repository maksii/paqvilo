import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import path from 'node:path';
import { readLocalFile } from '../../lense/local-file.mjs';
import { portalField } from './portal-field.mjs';
import { validBlobContainer } from './storage-settings.mjs';

/**
 * Learn power-pages/configure/web-files: Cloud Blob Address is <container>/<filename>, never a URL.
 * Keep blob names case-sensitive on lower-case-only providers and separate them from other storage routes.
 * Without an address, existing projects use the export's record id and file name.
 */
export function webFileBlobKey(asset, name) {
  const address = String(portalField(asset.metadata ?? {}, 'cloudblobaddress', '')).trim();
  if (!address) return `webfiles/${String(asset.id).replace(/[{}]/g, '').toLowerCase()}/${name.toLowerCase()}`;
  const [container, ...parts] = address.split('/');
  if (
    address.length > 100 ||
    !validBlobContainer(container) ||
    !parts.length ||
    parts.some((part) => !part || part === '.' || part === '..' || /[\\?#\p{Cc}]/u.test(part))
  )
    return null;
  return `webfiles/by-address/${container}/${Buffer.from(parts.join('/')).toString('hex')}`;
}

/**
 * A web file of an imported portal has its bytes in a file (`file`), in memory (`content`: a deployment profile's pages
 * section gave them), or in neither (a cloud blob). Everything that reads the source of a web file uses these helpers.
 */
export const hasWebFileSource = (asset) => Boolean(asset?.file || asset?.content);

/** The name whose extension tells the type of a web file's source. */
export const webFileSourceName = (asset) => asset.file ?? asset.fileName ?? '';

/** The bytes of a web file's source, for inspection rather than for a response (readWebFileSource). */
export const webFileBytes = async (asset) => asset.content ?? (await fs.readFile(asset.file));

export const webFileBytesSync = (asset) => asset.content ?? syncFs.readFileSync(asset.file);

/**
 * The path of a web file's source in evidence: relative to the folder it has to stay in, which is the export or the
 * folder of the profile that names it; null for a file that leaves that folder. Bytes in memory have only a name.
 */
export function webFileSourcePath(portal, asset) {
  if (asset.content) return asset.fileName;
  const root = syncFs.realpathSync(asset.root ?? portal.sourceDir ?? path.dirname(asset.file));
  const relative = path.relative(root, syncFs.realpathSync(asset.file));
  return relative.startsWith('..') || path.isAbsolute(relative) ? null : relative.replaceAll('\\', '/');
}

/** A source path that no longer names a file: deleted, or replaced by a folder, since the portal was loaded. */
const GONE = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);
/** What the local file reader says when the file was replaced or rewritten while it read it. */
const CHANGED = /^Local file changed (?:before|during) reading$/;
/** What it says for anything that is not a regular file within its limit. */
const NOT_REGULAR = 'Local file is not regular';
/** Reads of one response while a save or a checkout keeps replacing the file. */
const READS = 3;

function missing(file, pathname, cause) {
  return Object.assign(
    new Error(
      `The source file of web file ${pathname} is missing: ${file}. It is served again once the file is back.`,
      { cause },
    ),
    { status: 404, code: 'WEB_FILE_SOURCE_MISSING' },
  );
}

/**
 * The real paths of a web file's source and of its export root, for a response. Between a deletion or a checkout and
 * the source reload that follows it, the loaded portal still lists a file that is gone: that request answers 404, as
 * the reloaded portal will, instead of failing as a rendering error.
 */
export async function webFileSourcePaths(sourceDir, file, pathname, { realpath = fs.realpath } = {}) {
  try {
    return { root: await realpath(sourceDir), file: await realpath(file) };
  } catch (error) {
    if (GONE.has(error.code)) throw missing(file, pathname, error);
    throw error;
  }
}

/**
 * When the file of a web file was last changed (ms), the local equivalent of the modifiedon of the note that holds the
 * content online: an export names the note (annotationid) without its dates. Null without a file: the bytes that a profile
 * holds can be computed from other files, so no file tells their date.
 */
export const webFileModified = async (asset) =>
  asset.file ? ((await fs.stat(asset.file).catch(() => null))?.mtimeMs ?? null) : null;

/**
 * The bytes of a web file's source for a response. The reader refuses the bytes of a file that was replaced or
 * rewritten under it (a save, a checkout), so that read is made again; a file that keeps changing fails as before.
 * A file that is gone answers 404 (see webFileSourcePaths).
 */
export async function readWebFileSource(file, root, pathname, { read = readLocalFile, stat = fs.stat } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read(file, { root, maxBytes: Number.MAX_SAFE_INTEGER });
    } catch (error) {
      if (GONE.has(error.code)) throw missing(file, pathname, error);
      // The reader opens a folder where the platform allows it and then refuses it as not regular.
      if (error.message?.startsWith(NOT_REGULAR) && (await stat(file).catch(() => null))?.isDirectory())
        throw missing(file, pathname, error);
      if (attempt >= READS || !CHANGED.test(error.message)) throw error;
    }
  }
}
