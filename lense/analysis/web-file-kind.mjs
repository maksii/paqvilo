// The kind of a web file whose name on disk has no known extension. An export names that file after the record, so its
// type stands only in the metadata beside it: <name>.webfile.yml, or powerpagecomponent.xml above filecontent/.
import fs from 'node:fs';
import path from 'node:path';
import YAML from '../yaml-lazy.mjs';
import { readLocalFileSync, stripByteOrderMark } from '../local-file.mjs';
import { componentPayload, mimeFor } from '../portal-model.mjs';

const METADATA_BYTES = 1024 * 1024;
const KIND_BY_TYPE = { 'text/html': 'html', 'application/xhtml+xml': 'html', 'text/css': 'css' };
const SCRIPT_TYPE = /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/;
// These say nothing about the content, so the next name decides.
const VAGUE_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'text/plain']);
const typeOf = (text) =>
  String(text ?? '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
const typeByName = (name) => (/\.[cm]js$/i.test(name ?? '') ? 'text/javascript' : typeOf(mimeFor(String(name ?? ''))));

function read(root, file) {
  return stripByteOrderMark(readLocalFileSync(file, { root, maxBytes: METADATA_BYTES, encoding: 'utf8' }));
}
// A server logic keeps its script in filecontent/ too, as <name>.sl with the type of any binary file.
export const isServerLogic = (xml) => /<powerpagecomponenttype>\s*35\s*</i.test(xml);
const field = (record, name) => record?.[`adx_${name}`] ?? record?.[`mspp_${name}`] ?? record?.[name];

const RECORD = /\.webfile\.ya?ml$/i;

/** The records of a folder by the names that their files can have: that of the record's file, else of the attachment. */
function exportedRecords(root, folder) {
  const named = new Map();
  const attached = new Map();
  for (const file of fs.readdirSync(folder).filter((name) => RECORD.test(name))) {
    try {
      const record = YAML.parse(read(root, path.join(folder, file)), { maxAliasCount: 0 });
      named.set(file.replace(RECORD, ''), record);
      for (const name of [record?.filename, field(record, 'name')])
        if (name != null && !attached.has(String(name))) attached.set(String(name), record);
    } catch {
      // The inventory reports a record that cannot be read.
    }
  }
  return new Map([...attached, ...named]);
}

function componentRecord(root, folder) {
  const xml = read(root, path.join(folder, '..', 'powerpagecomponent.xml'));
  if (isServerLogic(xml)) return { mimetype: 'text/javascript' };
  const mimetype = /<filecontent\b[^>]*\bmimetype="([^"]*)"/i.exec(xml)?.[1];
  return { mimetype, partialurl: componentPayload(xml).value?.partialurl };
}

/** The metadata of a file in web-files/ or filecontent/, null without any. */
function metadata(root, file, folders) {
  const folder = path.dirname(file);
  const parts = path
    .relative(root, folder)
    .split(/[\\/]/)
    .map((part) => part.toLowerCase());
  try {
    if (parts.at(-1) === 'filecontent') return componentRecord(root, folder);
    const exported = parts.includes('web-files') || path.basename(root).toLowerCase() === 'web-files';
    if (!exported) return null;
    if (!folders.has(folder)) folders.set(folder, exportedRecords(root, folder));
    return folders.get(folder).get(path.basename(file)) ?? null;
  } catch {
    return null;
  }
}

function looksLikeText(root, file) {
  try {
    const bytes = readLocalFileSync(file, { root, maxBytes: 64 * METADATA_BYTES });
    return bytes.length > 0 && !bytes.includes(0) && !new TextDecoder().decode(bytes).includes('\uFFFD');
  } catch {
    return false;
  }
}

/**
 * The kind of a web file by its metadata: the file name of the attachment, then its type, then the URL.
 * → 'html', 'css' or 'js'; 'unknown' for text without any type; null for another type and for a file that is no web file.
 * `folders` keeps the records of each folder for the next file.
 */
export function webFileKind(root, file, folders = new Map()) {
  // An extension that names another type, such as a picture, is an answer.
  if (/\.ya?ml$/i.test(file) || typeByName(file) !== 'application/octet-stream') return null;
  const record = metadata(root, file, folders);
  if (!record) return null;
  const types = [typeByName(record.filename), typeOf(record.mimetype), typeByName(field(record, 'partialurl'))];
  const type = types.find((candidate) => !VAGUE_TYPES.has(candidate));
  if (type) return SCRIPT_TYPE.test(type) ? 'js' : (KIND_BY_TYPE[type] ?? null);
  return !types.includes('text/plain') && looksLikeText(root, file) ? 'unknown' : null;
}
