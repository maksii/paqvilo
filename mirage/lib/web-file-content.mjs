// What the record of a web file says about its content: the name that tells its type, and whether that type is text.
import path from 'node:path';
import { mimeFor } from '../../lense/portal-model.mjs';
import { normalizedText } from './corrections.mjs';
import { isTextType } from './http-content.mjs';
import { portalField } from './portal-field.mjs';

// A web file with bytes from a profile has no file whose name tells its type. The display name comes last: it can hold a
// dot that starts no extension ("Theme 1.5").
export function contentFileName(record, partialUrl) {
  const exported = /^(.+)\.webfile\.ya?ml$/i.exec(path.basename(record._file ?? ''))?.[1];
  const names = [record.filename, record._attachment?.name, path.posix.basename(partialUrl), exported, record.name]
    .filter(Boolean)
    .map(String);
  return names.find((name) => path.extname(name)) ?? names[0];
}

/**
 * The bytes of a web file as a text to compare. Line ends count, except in a file of a text type: that of its extension,
 * or else the one that its record states. A NUL byte is in no such text.
 */
export function comparableContent(record, bytes) {
  const text = bytes.toString('latin1');
  const name = contentFileName(record, String(portalField(record, 'partialurl', ''))) ?? '';
  const type = mimeFor(name, portalField(record, 'mimetype') ?? record._attachment?.mimeType);
  return isTextType(type) && !bytes.includes(0) ? normalizedText(text) : text;
}
