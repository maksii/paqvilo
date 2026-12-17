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
 * The content coding the Dataverse Web API picks (live Accept-Encoding probe): Brotli before gzip among the codings named at full
 * weight, else among those named at any weight, 0 included; a wildcard counts only when neither is named and means gzip.
 * Returns 'br', 'gzip' or null.
 */
export function webApiCoding(req) {
  const named = new Map();
  for (const entry of String(req.headers?.['accept-encoding'] ?? '').split(',')) {
    const [name, ...parameters] = entry
      .toLowerCase()
      .split(';')
      .map((part) => part.trim());
    const weight = parameters.find((part) => /^q\s*=/.test(part));
    named.set(name, weight === undefined || Number(weight.split('=')[1]) === 1);
  }
  const codings = ['br', 'gzip'].filter((name) => named.has(name));
  return codings.find((name) => named.get(name)) ?? codings[0] ?? (named.has('*') ? 'gzip' : null);
}

// Brotli quality 5 reproduces the live wire bytes; the platform's gzip encoder is its own, so only the decoded bytes agree.
const BROTLI = { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } };
export const encodeContent = (payload, coding) =>
  coding === 'br' ? brotliCompressSync(payload, BROTLI) : gzipSync(payload);

/** The decoded bytes of a body encodeContent wrote; any other coding is returned as it is. */
export function decodeContent(payload, coding) {
  if (coding === 'br') return brotliDecompressSync(payload);
  return coding === 'gzip' ? gunzipSync(payload) : payload;
}
