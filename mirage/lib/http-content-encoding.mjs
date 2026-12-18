import { brotliCompressSync, brotliDecompressSync, constants, gunzipSync, gzipSync } from 'node:zlib';

/** Positive explicit gzip quality wins over a wildcard; q=0 excludes it. */
export function acceptsGzip(req) {
  let gzip, wildcard;
  for (const entry of String(req.headers?.['accept-encoding'] ?? '').split(',')) {
    const [name, ...parameters] = entry.trim().toLowerCase().split(';');
    if (!['gzip', '*'].includes(name.trim())) continue;
    const weight = parameters.find((value) => /^\s*q\s*=/.test(value));
    const raw = weight?.split('=')[1]?.trim();
    let quality;
    if (raw === undefined) quality = 1;
    else if (/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(raw)) quality = Number(raw);
    else quality = 0;
    if (name.trim() === 'gzip') gzip = quality;
    else wildcard = quality;
  }
  return (gzip ?? wildcard ?? 0) > 0;
}

/**
 * The content coding the Dataverse Web API picks (live Accept-Encoding probes): Brotli before gzip among the codings named at
 * full weight, else the one of them named last at any weight, 0 included (live cov2-cross encoding-weights); a wildcard counts
 * only when neither is named and means gzip. Returns 'br', 'gzip' or null.
 */
export function webApiCoding(req) {
  const named = new Map();
  for (const entry of String(req.headers?.['accept-encoding'] ?? '').split(',')) {
    const [name, ...parameters] = entry
      .toLowerCase()
      .split(';')
      .map((part) => part.trim());
    const weight = parameters.find((part) => /^q\s*=/.test(part));
    // Deleted first, so the order of the map is the order in which each name was last named.
    named.delete(name);
    named.set(name, weight === undefined || Number(weight.split('=')[1]) === 1);
  }
  const codings = ['br', 'gzip'].filter((name) => named.has(name));
  const last = [...named.keys()].filter((name) => codings.includes(name)).at(-1);
  return codings.find((name) => named.get(name)) ?? last ?? (named.has('*') ? 'gzip' : null);
}

/**
 * The character set a JSON answer is written in: 'utf-16' when Accept-Charset names it first (live cov2-cross
 * accept-charset-utf16), else null for UTF-8, which an answer to iso-8859-1 keeps too (accept-charset-latin1).
 */
export function webApiCharset(req) {
  const first = String(req.headers?.['accept-charset'] ?? '')
    .split(',')[0]
    .split(';')[0]
    .trim()
    .toLowerCase();
  return first === 'utf-16' ? 'utf-16' : null;
}

/** A JSON text in the charset webApiCharset picked: UTF-16 little-endian after its byte order mark. */
export const charsetPayload = (text, charset) =>
  charset === 'utf-16' ? Buffer.from('\uFEFF' + text, 'utf16le') : text;

// Brotli quality 5 reproduces the live wire bytes; the platform's gzip encoder is its own, so only the decoded bytes agree.
const BROTLI = { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } };
export const encodeContent = (payload, coding) =>
  coding === 'br' ? brotliCompressSync(payload, BROTLI) : gzipSync(payload);

/** The decoded bytes of a body encodeContent wrote; any other coding is returned as it is. */
export function decodeContent(payload, coding) {
  if (coding === 'br') return brotliDecompressSync(payload);
  return coding === 'gzip' ? gunzipSync(payload) : payload;
}
