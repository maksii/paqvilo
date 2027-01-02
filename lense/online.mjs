export { orderedMap as mapLimit } from './async-map.mjs';
// Plain (anonymous) HTTP access to the online site, used by `map --check`, `status` and the dev panel.
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const MAX_COMPARISON_BYTES = 32 * 1024 * 1024;
const retryableStatus = (status) => status >= 500 || status === 429;
const retryableAttempt = (status, attempt, attempts) => retryableStatus(status) && attempt < attempts - 1;
const shouldReadBody = (readBody, status) => readBody && status === 200;
const exceedsLimit = (length, limit) => Number(length) > limit;
const tooLarge = (limit) => ({ status: 0, body: null, error: `The answer exceeds ${limit / 1024 / 1024} MiB` });

/** Metadata stores URL paths, sometimes already percent-encoded. Never let them change authority. */
export function portalResourceUrl(origin, urlPath) {
  const base = new URL(origin);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password)
    throw new Error('Expected an HTTP(S) portal origin');
  if (
    typeof urlPath !== 'string' ||
    !urlPath.startsWith('/') ||
    urlPath.startsWith('//') ||
    // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
    /[\\\x00-\x1f]/.test(urlPath)
  )
    throw new Error('Expected a same-origin resource path');
  const encoded = urlPath
    .split('/')
    .map((segment) => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        /* literal percent */
      }
      // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
      if (decoded === '.' || decoded === '..' || /[\\\x00-\x1f]/.test(decoded))
        throw new Error('Invalid resource path segment');
      return encodeURIComponent(decoded);
    })
    .join('/');
  return base.origin + encoded;
}

/** One attempt through a Playwright request context: the browser's own sign-in, no redirects followed. */
async function fetchWithRequest(request, url, { timeout, readBody, maxBytes }) {
  const res = await request.fetch(url, { method: 'GET', maxRedirects: 0, timeout, failOnStatusCode: false });
  try {
    const status = res.status();
    if (!readBody || status !== 200) return { status, body: null };
    if (exceedsLimit(res.headers()['content-length'], maxBytes)) return tooLarge(maxBytes);
    const body = await res.body();
    if (body.length > maxBytes) return tooLarge(maxBytes);
    return { status, body, contentType: res.headers()['content-type'] ?? null };
  } finally {
    await res.dispose?.().catch(() => {});
  }
}

/**
 * `request`: an optional Playwright APIRequestContext; with it the comparison runs with the
 * browser's sign-in (a signed-in portal serves its web files only to that session).
 * @returns {Promise<{status: number, body: Buffer|null, contentType?: string|null, error?: string}>} status 0 on network failure
 */
/* NOSONAR: single-pass routine, splitting it would change shared state */ export async function fetchOnline(
  origin,
  urlPath,
  attempts = 3,
  { signal, timeout = 15_000, readBody = true, request = null, maxBytes = MAX_COMPARISON_BYTES } = {},
) {
  if (!Number.isInteger(attempts) || attempts < 1) throw new Error('Attempts must be a positive integer');
  const url = portalResourceUrl(origin, urlPath);
  let error;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      if (signal?.aborted) break;
      if (attempt) await delay(400 * attempt, undefined, { signal });
      if (request) {
        const result = await fetchWithRequest(request, url, { timeout, readBody, maxBytes });
        if (signal?.aborted) break;
        if (retryableAttempt(result.status, attempt, attempts)) {
          error = `HTTP ${result.status}`;
          continue;
        }
        return result;
      }
      const timed = AbortSignal.timeout(timeout);
      const res = await fetch(url, { redirect: 'manual', signal: signal ? AbortSignal.any([signal, timed]) : timed });
      // the portal answers 5xx/429 under load; those are worth another try
      if (retryableStatus(res.status)) {
        error = `HTTP ${res.status}`;
        if (attempt < attempts - 1) {
          await res.body?.cancel();
          continue;
        }
      }
      if (!shouldReadBody(readBody, res.status)) {
        await res.body?.cancel();
        return { status: res.status, body: null };
      }
      const parts = [];
      let size = 0;
      if (exceedsLimit(res.headers.get('content-length'), maxBytes)) {
        await res.body?.cancel();
        return tooLarge(maxBytes);
      }
      for await (const part of res.body ?? []) {
        size += part.length;
        if (size > maxBytes) return tooLarge(maxBytes);
        parts.push(part);
      }
      const body =
        parts.length === 1
          ? Buffer.from(parts[0].buffer, parts[0].byteOffset, parts[0].byteLength)
          : Buffer.concat(parts, size);
      return { status: res.status, body, contentType: res.headers.get('content-type') };
    } catch (err) {
      error = err.cause?.message ?? err.message;
    }
  }
  return { status: 0, body: null, error };
}

const TEXT_EXT = /\.(?:js|mjs|css|html?|json|svg|xml|txt|map)$/i;

/**
 * Text without its source-map comment lines (`//# sourceMappingURL=...`, `/*# sourceMappingURL=... *\/`): a server or
 * build adds them to the copy it serves, and they change nothing the page runs.
 */
const SOURCE_MAP_LINE = /^\s*(?:\/\/|\/\*)[#@]\s*sourceMappingURL=/;
export const withoutSourceMapComments = (text) =>
  String(text)
    .split('\n')
    .filter((line) => !SOURCE_MAP_LINE.test(line))
    .join('\n');

// A web file is text by its own name or by the address it is served at: an exported web file can be saved without an
// extension (`Name-JS`) while its partial URL ends in .js.
function sameContent(names, local, online) {
  if (local.equals(online)) return true;
  if (!names.some((name) => TEXT_EXT.test(String(name ?? '')))) return false;
  // line endings change on checkout (core.autocrlf), and a served source-map comment is no real difference
  const norm = (b) =>
    withoutSourceMapComments(
      b
        .toString('utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n'),
    );
  return norm(local) === norm(online);
}

/**
 * Compares one local web file with the copy the environment serves (anonymously, unless
 * `options.request` supplies the browser's own request context).
 * @param {string} origin
 * @param {{url: string, file: string}} webFile
 * @returns {Promise<{state: string, detail?: string}>} state is 'same', 'different' or what describeStatus says
 */
export async function compareWebFile(origin, webFile, options = {}) {
  let local;
  let handle;
  try {
    if (options.signal?.aborted) return { state: 'cancelled' };
    handle = await fs.promises.open(webFile.file, 'r');
    const info = await handle.stat();
    if (!info.isFile()) return { state: 'unreadable', detail: 'local source is not a regular file' };
    if (info.size > MAX_COMPARISON_BYTES) return { state: 'too large', detail: 'Local comparison exceeds 32 MiB' };
    // One extra byte detects growth while reading, without ever buffering an unbounded save.
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      if (options.signal?.aborted) return { state: 'cancelled' };
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > info.size)
      return { state: 'unreadable', detail: 'Local file changed during comparison; save again to retry' };
    local = buffer.subarray(0, size);
  } catch (err) {
    return { state: 'unreadable', detail: err.message };
  } finally {
    await handle?.close().catch(() => {});
  }
  const online = await fetchOnline(origin, webFile.url, 3, { ...options, readBody: true });
  if (online.status !== 200)
    return { state: describeStatus(online.status), ...(online.error ? { detail: online.error } : {}) };
  // A file name may hold '#' or '?'; only the address has a query or fragment to drop.
  if (sameContent([webFile.file, String(webFile.url ?? '').split(/[?#]/)[0]], local, online.body))
    return { state: 'same' };
  return { state: 'different', detail: `local ${local.length} bytes, online ${online.body.length} bytes` };
}

export function describeStatus(status) {
  if (status === 200) return 'online';
  if (status === 404) return 'not online (local only)';
  if (status === 401) return 'authentication required';
  if (status === 403) return 'forbidden';
  if (status >= 300 && status < 400) return `redirect (HTTP ${status})`;
  if (status === 0) return 'unreachable';
  return `HTTP ${status}`;
}
