// The HTTP content of flow actions and connector calls: how a value becomes header, query, path or body text, and how the
// bytes of an answer become a body. Content that is neither JSON nor text is { $content-type, $content } with base64
// (https://learn.microsoft.com/azure/logic-apps/logic-apps-content-type). XML and form data stay text here, which the
// hosted service wraps too.
import { DataError } from './data-error.mjs';
import { isExactNumeric, parseExactJson } from './exact-numeric.mjs';

const BINARY = 'application/octet-stream';
const BASE64 = /^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/;
// A header value without control characters: a $content-type of a flow is sent only in this form.
const HEADER_TEXT = /^[\t\x20-\x7e]+$/;
const TEXT_TYPE =
  /^text\/|json|[/+]xml$|^application\/(?:x-www-form-urlencoded|(?:x-)?javascript|ecmascript|(?:x-)?yaml|graphql|sql|toml)$/;

/** A value as header, query, path or form text: an exact number keeps its digits, also inside a list (joined with commas). */
export const contentText = (value) => {
  if (Array.isArray(value)) return value.map((item) => (item == null ? '' : contentText(item))).join(',');
  return isExactNumeric(value) ? value.value : String(value);
};

/** The value of a header, looked up without case; undefined when absent. */
export const headerValue = (headers, name) =>
  Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];

/** Whether a value is a content object: $content (text) with at most a $content-type beside it. */
export const isContentObject = (value) =>
  Boolean(value) &&
  typeof value === 'object' &&
  typeof value.$content === 'string' &&
  Object.keys(value).every((key) => key === '$content' || key === '$content-type');

/** { type, bytes } of a content object; null when its $content is not base64. */
export function decodeContent(value) {
  const compact = value.$content.replace(/\s+/g, ''),
    type = value['$content-type'];
  if (!BASE64.test(compact)) return null;
  return {
    type: typeof type === 'string' && HEADER_TEXT.test(type) ? type : BINARY,
    // A copy of its own: a pooled Buffer shares its memory with other values.
    bytes: new Uint8Array(Buffer.from(compact, 'base64')),
  };
}

/** The bytes to send for a content object; `headers` take its content type unless they name one. */
export function sendContent(value, headers) {
  const content = decodeContent(value);
  if (!content) throw new DataError('The $content of the request body is not valid base64.', 502, 'ProviderFailed');
  if (headerValue(headers, 'content-type') === undefined) headers['content-type'] = content.type;
  return content.bytes;
}

const isText = (type) => TEXT_TYPE.test(type.split(';')[0].trim().toLowerCase());

/**
 * The body of an answer from its bytes: null when empty, parsed JSON, text (an answer without a content type is text), and
 * a content object for anything else. exact keeps the digits of numbers a JavaScript number cannot hold (a flow reads
 * them); raw answers the bytes instead of a content object. Throws SyntaxError for invalid JSON.
 */
export function readContent(bytes, contentType, { exact = false, raw = false } = {}) {
  if (!bytes?.byteLength) return null;
  const type = contentType ?? '',
    buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type.trim() && !isText(type))
    return raw ? buffer : { '$content-type': type, $content: buffer.toString('base64') };
  const text = new TextDecoder().decode(buffer);
  if (!/json/i.test(type) || !text) return text || null;
  return exact ? parseExactJson(text, { allowFiniteDouble: true }) : JSON.parse(text);
}
