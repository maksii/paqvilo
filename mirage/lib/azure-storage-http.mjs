// The HTTP side the local Blob, Queue and Table endpoints share: a loopback listener with path-style account URLs, request
// parsing, authorization, bounded bodies, and error replies in the service's own format.
import { once } from 'node:events';
import http from './node-builtins.mjs';
import { randomUUID } from 'node:crypto';
import { authorizeStorage } from './azure-storage-auth.mjs';
import { AzureStorageError, storageFailureOf } from './azure-storage-errors.mjs';
import { requestChunks } from './http-body.mjs';
import { keepIdleConnections } from './idle-connections.mjs';
import { foreignCaller } from './loopback-url.mjs';
import { releaseBody } from './storage-provider.mjs';
import { clockFunction, tokenNow } from './runtime-clock.mjs';

// A parser reads a raw carriage return as a line feed, so one that belongs to the text is a character reference (XML 1.0, 2.11).
const REFERENCES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#xD;' };
export const xmlText = (value) => String(value).replace(/[&<>"\r]/g, (character) => REFERENCES[character]);
/** `<name>text</name>`; children (already XML) come from an array. */
export function xml(name, content) {
  const inner = Array.isArray(content) ? content.join('') : xmlText(content ?? '');
  return inner ? `<${name}>${inner}</${name}>` : `<${name} />`;
}
export const xmlReply = (status, root, headers = {}) => ({
  status,
  headers: { 'content-type': 'application/xml', ...headers },
  body: `<?xml version="1.0" encoding="utf-8"?>${root}`,
});
const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
export const decodeXml = (text) =>
  text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(lt|gt|quot|apos|amp));/gi, (all, decimal, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()];
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
/** The text of every `<name>` element without children, decoded. */
export const xmlValues = (text, name) =>
  [...text.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))].map((match) => decodeXml(match[1]));

/** The user metadata of a request (x-ms-meta-*), with the names as the client wrote them. */
export function metadataOf(req) {
  const metadata = {};
  let size = 0;
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = /^x-ms-meta-(.*)$/i.exec(req.rawHeaders[index])?.[1];
    if (name === undefined) continue;
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new AzureStorageError('InvalidMetadata');
    metadata[name] = req.rawHeaders[index + 1];
    size += name.length + req.rawHeaders[index + 1].length;
  }
  if (size > 8192) throw new AzureStorageError('InvalidMetadata', 'The metadata is larger than 8 KiB.');
  return metadata;
}
export const metadataHeaders = (metadata = {}) =>
  Object.fromEntries(Object.entries(metadata).map(([name, value]) => [`x-ms-meta-${name}`, value]));

/** Reads a small request body as a Buffer. */
export async function bodyOf(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of requestChunks(req)) {
    size += chunk.length;
    if (size > limit) throw new AzureStorageError('RequestBodyTooLarge');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** An integer query parameter within bounds, or the default. */
export function integerParameter(query, name, { min, max, fallback }) {
  const text = query.get(name);
  if (text === null) return fallback;
  const value = /^-?\d{1,9}$/.test(text) ? Number(text) : Number.NaN;
  if (!(value >= min && value <= max)) throw new AzureStorageError('OutOfRangeQueryParameterValue');
  return value;
}

const FOREIGN = {
  host: 'The local endpoint answers only under localhost, 127.0.0.1 or [::1].',
  page: 'The local endpoint does not answer web pages of other sites.',
};
/** A valid signature is no proof of a local caller: the emulator keys are public, and any page can send a signed address. */
function requireLocalCaller(req) {
  const reason = foreignCaller(req);
  if (reason) throw new AzureStorageError('AuthorizationFailure', FOREIGN[reason]);
}
function requestOf(req) {
  // The raw target is parsed against a fixed origin: past requireLocalCaller the Host header decides nothing.
  const target = String(req.url);
  if (!target.startsWith('/')) throw new AzureStorageError('InvalidUri');
  const url = new URL(`http://127.0.0.1${target}`);
  let segments;
  try {
    segments = url.pathname.slice(1).split('/').map(decodeURIComponent);
  } catch {
    throw new AzureStorageError('InvalidUri');
  }
  return {
    method: req.method,
    headers: req.headers,
    url,
    query: url.searchParams,
    account: segments[0],
    path: segments.slice(1),
  };
}

async function stream(res, body) {
  const left = new AbortController();
  res.once('close', () => left.abort());
  for await (const chunk of body) {
    if (res.destroyed) return;
    // A client that left ends the wait too, and the check above ends the download.
    if (!res.write(chunk)) await once(res, 'drain', { signal: left.signal }).catch(() => {});
  }
  res.end();
}
/**
 * A header value Node can send: it writes one byte per character, so a text with a character above U+00FF goes out as UTF-8.
 * Other text, in Latin-1 or already encoded, keeps its bytes.
 */
const headerText = (value) =>
  /[\u0100-\uffff]/.test(String(value)) ? Buffer.from(String(value), 'utf8').toString('latin1') : value;
// Released Azure clients for Node.js do not decode character references (azure-sdk-for-js issue 40799): the text would hold
// `&#xD;` itself. They get the raw character, which they read as a line feed.
const readsReferences = (req) => !/\bazsdk-js-/i.test(req.headers['user-agent'] ?? '');
async function writeReply(req, res, reply) {
  try {
    await write(req, res, reply);
  } finally {
    releaseBody(reply.body); // a header that Node refuses leaves it unread
  }
}
async function write(req, res, { status, headers = {}, body = null, reason }) {
  for (const [name, value] of Object.entries(headers)) if (value != null) res.setHeader(name, headerText(value));
  res.statusCode = status;
  if (reason) res.statusMessage = reason.replace(/[^\x20-\x7e]/g, ' ');
  if (typeof body === 'string' && !readsReferences(req)) body = body.replaceAll(REFERENCES['\r'], '\r');
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    res.setHeader('content-length', Buffer.byteLength(body));
    return void res.end(body);
  }
  if (body && req.method !== 'HEAD') return stream(res, body);
  if (!body && status !== 204 && status !== 304 && !res.hasHeader('content-length')) res.setHeader('content-length', 0);
  return void res.end();
}

/**
 * Starts one service. accounts: a Set of account names. clock: the store's, for the error texts and the signatures. route(request) → { access, run(req, granted) } or throws;
 * granted is what authorizeStorage returns and run returns { status, headers, body }. errorReply(failure, requestId, at) →
 * { headers, body, reason }, where reason is the HTTP reason phrase. onError(error) receives unexpected failures.
 */
export async function listenStorage({
  service,
  accounts,
  key,
  clock,
  host = '127.0.0.1',
  port,
  route,
  errorReply,
  onError,
}) {
  const now = clockFunction(clock);
  const signingKey = Buffer.from(key, 'base64');
  async function answer(req, res) {
    const requestId = randomUUID();
    res.setHeader('x-ms-request-id', requestId);
    res.setHeader('x-ms-version', req.headers['x-ms-version'] ?? '2021-12-02');
    if (req.headers['x-ms-client-request-id'])
      res.setHeader('x-ms-client-request-id', req.headers['x-ms-client-request-id']);
    try {
      requireLocalCaller(req);
      const request = requestOf(req);
      if (!accounts.has(request.account)) throw new AzureStorageError('AuthenticationFailed');
      const { access, run } = route(request);
      const granted = authorizeStorage({
        request,
        service,
        account: request.account,
        key: signingKey,
        access,
        now: tokenNow(clock),
      });
      await writeReply(req, res, await run(req, granted));
    } catch (error) {
      const failure = storageFailureOf(error);
      if (failure.status === 500) onError(error);
      if (res.headersSent) return void res.destroy(); // a download that broke off
      const reply = errorReply(failure, requestId, now());
      if (failure.status === 304 || req.method === 'HEAD') {
        delete reply.headers['content-type'];
        reply.body = null;
      }
      await writeReply(req, res, { status: failure.status, ...reply, headers: { ...reply.headers, ...error.headers } });
    }
    // An unread body would keep the connection from serving its next request.
    if (!req.complete) req.resume();
  }
  const server = keepIdleConnections(http.createServer((req, res) => void answer(req, res).catch(() => res.destroy())));
  server.requestTimeout = 0; // a large upload has no fixed duration
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return {
    port: server.address().port,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    },
  };
}

/** An error of the Blob and Queue services: the code is a header too, and the reason phrase is the message. */
export const xmlError = ({ code, message, elements = {} }, requestId, at) => {
  const details = `${message}\nRequestId:${requestId}\nTime:${new Date(at).toISOString()}`;
  const more = Object.entries(elements).map(([name, text]) => xml(name, text));
  const { headers, body } = xmlReply(0, xml('Error', [xml('Code', code), xml('Message', details), ...more]));
  return { headers: { ...headers, 'x-ms-error-code': code }, body: `\uFEFF${body}`, reason: message };
};
