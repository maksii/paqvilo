// The HTTP content of flow actions and connector calls: how a value becomes header, query, path or body text, and how the
// bytes of an answer become a body. Content that is neither JSON nor text is { $content-type, $content } with base64
// (https://learn.microsoft.com/azure/logic-apps/logic-apps-content-type). A flow reads only text/* as text: XML, form data
// and every other type are wrapped too, form data with its fields beside the content. A code app, a canvas app and a
// custom connector keep XML, form data and script types as text.
import { DataError } from './data-error.mjs';
import { isExactNumeric, parseExactJson } from './exact-numeric.mjs';

const BINARY = 'application/octet-stream';
const BASE64 = /^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/;
// A header value without control characters: a $content-type of a flow is sent only in this form.
const HEADER_TEXT = /^[\t\x20-\x7e]+$/;
const TEXT_TYPE =
  /^text\/|json|[/+]xml$|^application\/(?:x-www-form-urlencoded|(?:x-)?javascript|ecmascript|(?:x-)?yaml|graphql|sql|toml)$/;

const CONTENT_KEYS = new Set(['$content', '$content-type', '$formdata', '$multipart']);
const mediaType = (type) => type.split(';')[0].trim().toLowerCase();
const typeParameter = (type, name) => {
  for (const part of type.split(';').slice(1)) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim().toLowerCase() === name)
      return part
        .slice(at + 1)
        .trim()
        .replace(/^"(.*)"$/, '$1');
  }
  return null;
};
// The byte order mark stays, as trimByteOrderMark() expects it. An unknown charset is read as UTF-8.
function textDecoder(type) {
  try {
    return new TextDecoder(typeParameter(type, 'charset') || 'utf-8', { ignoreBOM: true });
  } catch {
    return new TextDecoder('utf-8', { ignoreBOM: true });
  }
}

/** A value as header, query, path or form text: an exact number keeps its digits, also inside a list (joined with commas). */
export const contentText = (value) => {
  if (Array.isArray(value)) return value.map((item) => (item == null ? '' : contentText(item))).join(',');
  return isExactNumeric(value) ? value.value : String(value);
};

/** The value of a header, looked up without case; undefined when absent. */
export const headerValue = (headers, name) =>
  Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];

/** Whether a value is a content object: $content (text) with at most its type, form fields and parts beside it. */
export const isContentObject = (value) =>
  Boolean(value) &&
  typeof value === 'object' &&
  typeof value.$content === 'string' &&
  Object.keys(value).every((key) => CONTENT_KEYS.has(key));

/** The text of a content object that names its type, in the charset of that type; undefined for any other value. */
export function wrappedText(value) {
  if (!isContentObject(value) || typeof value['$content-type'] !== 'string') return undefined;
  const content = decodeContent(value);
  return content ? textDecoder(content.type).decode(content.bytes) : undefined;
}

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

/**
 * The content type of a flow's Response that names none, from its body, as recorded 2026-12-22; undefined for an empty one.
 * `content` is the decoded content object of the body, or null.
 */
export function responseContentType(body, content = isContentObject(body) ? decodeContent(body) : null) {
  if (body == null) return undefined;
  if (content) return content.type;
  return typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8';
}

/** The bytes to send for a content object; `headers` take its content type unless they name one. */
export function sendContent(value, headers) {
  const content = decodeContent(value);
  if (!content) throw new DataError('The $content of the request body is not valid base64.', 502, 'ProviderFailed');
  if (headerValue(headers, 'content-type') === undefined) headers['content-type'] = content.type;
  return content.bytes;
}

/** Whether a media type is one of text, JSON, XML, script or form data. */
export const isTextType = (type) => TEXT_TYPE.test(mediaType(type));
// The types a flow reads as text or as JSON; it wraps every other one.
const isFlowText = (type) => /(?:^text\/)|json/.test(mediaType(type));

// The headers of one part of a multipart body, with the names as they were sent.
function partHeaders(text) {
  const headers = {};
  for (const line of text.split('\r\n')) {
    const at = line.indexOf(':');
    if (at > 0) Object.defineProperty(headers, line.slice(0, at).trim(), ownValue(line.slice(at + 1).trim()));
  }
  return headers;
}
const ownValue = (value) => ({ value, enumerable: true, configurable: true, writable: true });
// The parts of a multipart body as [{ headers, body }], each body a content object; null when the bytes are not a complete
// multipart body. application/octet-stream for a part without a content type is assumed.
function multipartParts(buffer, boundary) {
  if (!boundary) return null;
  const delimiter = '\r\n--' + boundary,
    // The first delimiter may start the body, without a line break before it.
    body = Buffer.concat([Buffer.from('\r\n'), buffer]),
    parts = [];
  let at = body.indexOf(delimiter);
  while (at >= 0) {
    const start = at + delimiter.length;
    if (body.toString('latin1', start, start + 2) === '--') return parts;
    const from = body.indexOf('\r\n', start),
      end = body.indexOf(delimiter, start);
    if (from < 0 || end < 0) return null;
    parts.push(multipartPart(body.subarray(from, end)));
    at = end;
  }
  return null;
}
// One part from the line break after its delimiter to the one before the next delimiter.
function multipartPart(bytes) {
  const blank = bytes.indexOf('\r\n\r\n'),
    headers = partHeaders(bytes.toString('utf8', 0, Math.max(blank, 0))),
    content = blank < 0 ? Buffer.alloc(0) : bytes.subarray(blank + 4);
  // A flow lists the size of each part among its headers (recorded 2026-12-22).
  if (headerValue(headers, 'content-length') === undefined) headers['Content-Length'] = String(content.length);
  return {
    headers,
    body: { '$content-type': headerValue(headers, 'content-type') ?? BINARY, $content: content.toString('base64') },
  };
}
// The content object of bytes; for a flow, form data carries its fields and multipart content its parts beside the content.
function wrapContent(type, buffer, flow) {
  const content = { '$content-type': type, $content: buffer.toString('base64') },
    media = mediaType(type);
  if (!flow) return content;
  if (media === 'application/x-www-form-urlencoded')
    content.$formdata = [...new URLSearchParams(buffer.toString('utf8'))].map(([key, value]) => ({ key, value }));
  if (media.startsWith('multipart/')) {
    const parts = multipartParts(buffer, typeParameter(type, 'boundary'));
    if (parts) content.$multipart = parts;
  }
  return content;
}

/**
 * The body of an answer from its bytes: null when empty, parsed JSON, text (an answer without a content type is text), and
 * a content object for anything else. flow wraps every type but text/* and JSON, as a flow reads them; exact keeps the
 * digits of numbers a JavaScript number cannot hold; raw answers the bytes instead of a content object. Throws SyntaxError
 * for invalid JSON.
 */
export function readContent(bytes, contentType, { exact = false, raw = false, flow = false } = {}) {
  if (!bytes?.byteLength) return null;
  const type = contentType ?? '',
    buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type.trim() && !(flow ? isFlowText(type) : isTextType(type)))
    return raw ? buffer : wrapContent(type, buffer, flow);
  const text = new TextDecoder().decode(buffer);
  if (!/json/i.test(type) || !text) return text || null;
  return exact ? parseExactJson(text, { allowFiniteDouble: true }) : JSON.parse(text);
}
