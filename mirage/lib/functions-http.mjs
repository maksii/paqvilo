// HTTP triggers of the local Functions host: requests become the worker's HTTP data, or are forwarded to the worker's own
// web server when the project uses the ASP.NET Core integration.
import http from './node-builtins.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { routeTemplate } from './functions-routes.mjs';
import { foreignCaller } from './loopback-url.mjs';

const DEFAULT_PREFIX = 'api';
const SAME_SITE = [null, 'lax', 'strict', 'none'];
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** The route of an HTTP trigger: host.json's prefix, then the trigger's route or the function's name. */
export function httpRoute({ name, trigger }, host) {
  const prefix = host.extensions?.http?.routePrefix ?? DEFAULT_PREFIX;
  const suffix = trigger.route || name;
  return {
    template: routeTemplate([prefix, suffix].filter(Boolean).join('/')),
    methods: (trigger.methods ?? []).map((method) => method.toUpperCase()),
  };
}

const tooLarge = () => Object.assign(new Error('The request body is too large.'), { status: 413 });
async function requestBody(request, limit) {
  const chunks = [];
  let size = 0;
  // Leaving the loop must not end the connection, which still carries the answer.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const nullable = (entries) => Object.fromEntries(entries.map(([key, value]) => [key, { value }]));

function queryValues(url) {
  const grouped = new Map();
  for (const [key, value] of url.searchParams) grouped.set(key, [...(grouped.get(key) ?? []), value]);
  return [...grouped].map(([key, values]) => [key, values.join(',')]);
}

/** The RpcHttp message of a request, for a worker with the capabilities of the current .NET worker or of an older one. */
function rpcRequest({ request, headers: received, url, values, body, capabilities }) {
  const has = (name) => Boolean(capabilities[name]);
  const maps = has('UseNullableValueDictionaryForHttp')
    ? ['nullableHeaders', 'nullableQuery', 'nullableParams', nullable]
    : ['headers', 'query', 'params', Object.fromEntries];
  const [headers, query, params, build] = maps;
  const headerEntries = Object.entries(received).map(([key, value]) => [key, [value].flat().join(',')]);
  const message = {
    method: request.method,
    url: url.href,
    [headers]: build(headerEntries),
    [query]: build(queryValues(url)),
    [params]: build(Object.entries(values)),
  };
  if (body.length) {
    const content = has('RawHttpBodyBytes') ? { bytes: body } : { string: body.toString('utf8') };
    message.body = content;
    if (!has('RpcHttpBodyOnly')) message.rawBody = content;
  }
  return message;
}

function setCookie({ name, value, domain, path, expires, secure, httpOnly, sameSite, maxAge }) {
  const parts = [`${name}=${encodeURIComponent(value ?? '')}`];
  if (expires?.value) parts.push('expires=' + new Date(Number(expires.value.seconds) * 1000).toUTCString());
  if (maxAge) parts.push('max-age=' + Math.trunc(maxAge.value ?? 0));
  if (domain?.value) parts.push('domain=' + domain.value);
  parts.push('path=' + (path?.value || '/'));
  if (secure?.value) parts.push('secure');
  if (SAME_SITE[sameSite ?? 0]) parts.push('samesite=' + SAME_SITE[sameSite]);
  if (httpOnly?.value) parts.push('httponly');
  return parts.join('; ');
}

function dataBytes(data) {
  if (!data) return Buffer.alloc(0);
  const bytes = data.bytes ?? data.stream;
  return bytes ?? Buffer.from(String(data.string ?? data.json ?? data.int ?? data.double ?? ''), 'utf8');
}

/** Writes the function's HTTP result; a function without one answers 204, as the Functions host does. */
function writeResult(response, data) {
  if (!data) return response.writeHead(204).end();
  if (!data.http) return response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(dataBytes(data));
  const { statusCode, headers, cookies, body } = data.http;
  // Node.js frames the body and states its length.
  for (const [key, value] of Object.entries(endToEnd(headers)))
    if (key.toLowerCase() !== 'content-length') response.setHeader(key, value);
  if (cookies.length) response.setHeader('set-cookie', cookies.map(setCookie));
  response.statusCode = Number(statusCode) || 200;
  return response.end(dataBytes(body));
}

/** W3C trace context of an invocation: the caller's, or a new one. */
export function traceContext(headers = {}) {
  const traceParent = /^[\da-f]{2}-[\da-f]{32}-[\da-f]{16}-[\da-f]{2}$/.test(headers.traceparent)
    ? headers.traceparent
    : `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-00`;
  return { traceParent, traceState: headers.tracestate ?? '' };
}

/** Without the headers of one connection: the known ones and those that `Connection` names (RFC 9110, 7.6.1). */
function endToEnd(headers) {
  const [, connection = ''] = Object.entries(headers).find(([key]) => key.toLowerCase() === 'connection') ?? [];
  const named = new Set(
    String(connection)
      .split(',')
      .map((item) => item.trim().toLowerCase()),
  );
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => !HOP_BY_HOP.has(key.toLowerCase()) && !named.has(key.toLowerCase())),
  );
}

/** Node.js writes one byte per character, and Kestrel reads header values as UTF-8. */
const utf8Headers = (headers) =>
  Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key, Buffer.from(value, 'utf8').toString('latin1')]),
  );

/**
 * Forwards the request to the worker's web server while the worker runs the invocation that the header names. The answer
 * is held back until its first byte: a function that throws ends its request without an error of its own.
 */
function forward({ target, request, headers, identity, response, invocationId, invocation, limit }) {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(target);
    const outgoing = http.request({
      hostname,
      port,
      method: request.method,
      path: request.url,
      // After endToEnd, so that a `Connection` header cannot take the identity away.
      headers: { ...endToEnd(headers), ...utf8Headers(identity), 'x-ms-invocation-id': invocationId },
    });
    const fail = (error) => {
      outgoing.destroy();
      reject(error);
    };
    invocation.catch(fail);
    outgoing.on('error', reject);
    response.once('close', () => outgoing.destroy());
    outgoing.once('response', (incoming) => {
      const begin = () => {
        if (response.headersSent) return;
        response.statusCode = incoming.statusCode;
        response.setHeaders(new Map(Object.entries(endToEnd(incoming.headers))));
      };
      incoming.on('error', reject);
      incoming.on('data', (chunk) => {
        begin();
        if (!response.write(chunk)) {
          incoming.pause();
          response.once('drain', () => incoming.resume());
        }
      });
      incoming.once('end', () => {
        invocation.then(() => {
          begin();
          response.end();
          resolve();
        }, reject);
      });
    });
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) fail(tooLarge());
    });
    request.pipe(outgoing);
  });
}

function returned(invocation, bindings) {
  const http = bindings.find((binding) => binding.type.toLowerCase() === 'http');
  if (http && http.name !== '$return') return invocation.outputData.find((item) => item.name === http.name)?.data;
  const value = invocation.returnValue;
  return value && Object.keys(value).length ? value : invocation.outputData.find((item) => item.data?.http)?.data;
}

/** An empty answer in place of what the function had begun; `kept` are the headers from before it ran. */
function answerFailure(response, status, kept) {
  if (response.headersSent) return response.destroy();
  for (const name of response.getHeaderNames()) response.removeHeader(name);
  response.setHeaders(new Map(Object.entries(kept)));
  // The rest of a refused body is not read, so the connection cannot carry another request.
  if (status === 413) response.setHeader('connection', 'close');
  return response.writeHead(status, { 'content-length': '0' }).end();
}

/**
 * Answers a request with an HTTP-triggered function. `invoke(fn, payload)` runs it and its other output bindings, and reports
 * its failures; `failed(fn, error)` receives any other reason for an error answer. `limit` is the largest request body in
 * bytes. `headers` are those of the request that the function may see, and `identity` those that the host adds.
 */
export async function runHttpFunction({
  route,
  values,
  request,
  headers: given,
  identity = {},
  response,
  url,
  capabilities,
  invoke,
  failed,
  limit,
}) {
  const { fn } = route;
  const headers = { ...given, ...identity };
  let reported = false;
  const run = async (payload) => {
    try {
      return await invoke(fn, payload);
    } catch (error) {
      reported = true;
      throw error;
    }
  };
  const kept = { ...response.getHeaders() };
  const invocationId = randomUUID();
  const abandoned = new AbortController();
  response.once('close', () => response.writableFinished || abandoned.abort());
  const base = { invocationId, signal: abandoned.signal, traceContext: traceContext(request.headers) };
  // Route values also bind to parameters of the function by name, as trigger data.
  const triggerMetadata = {
    ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { string: value }])),
    Headers: { json: JSON.stringify(headers) },
    Query: { json: JSON.stringify(Object.fromEntries(queryValues(url))) },
  };
  const input = (data) => ({ triggerMetadata, inputData: [{ name: fn.trigger.name, data: { http: data } }] });
  try {
    if (Number(request.headers['content-length'] ?? 0) > limit) throw tooLarge();
    if (capabilities.HttpUri) {
      const data = capabilities.RequiresRouteParameters
        ? rpcRequest({ request, headers, url, values, body: Buffer.alloc(0), capabilities })
        : {};
      const invocation = run({ ...base, ...input(data) });
      await forward({
        target: capabilities.HttpUri,
        request,
        headers: given,
        identity,
        response,
        invocationId,
        invocation,
        limit,
      });
      return;
    }
    const body = await requestBody(request, limit);
    const result = await run({
      ...base,
      ...input(rpcRequest({ request, headers, url, values, body, capabilities })),
    });
    writeResult(response, returned(result, fn.bindings));
  } catch (error) {
    // A caller that went away gets no answer. Any other one sees what Azure returns.
    if (!reported && !abandoned.signal.aborted) failed(fn, error);
    answerFailure(response, error.status ?? 500, kept);
  }
}

const listedOrigins = ({ origins }) =>
  origins
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
/** Why a request reaches no function: foreignCaller, with the pages of the origins that --cors or Host.CORS lists. */
export function refusedCaller(cors, request) {
  const listed = listedOrigins(cors);
  return foreignCaller(request, (origin) => listed.includes('*') || listed.includes(origin));
}

/**
 * Cross-origin answers of the allowed origins, as Core Tools gives them; `exposed` is a local addition, which neither Core
 * Tools nor the CORS setting of App Service has. True when the request is done.
 */
export function applyCors({ origins, credentials, exposed }, request, response) {
  const { origin } = request.headers;
  const allowed = listedOrigins({ origins });
  if (!origin || !allowed.length || !(allowed.includes('*') || allowed.includes(origin))) return false;
  response.setHeader('access-control-allow-origin', allowed.includes('*') && !credentials ? '*' : origin);
  response.setHeader('vary', 'Origin');
  if (credentials) response.setHeader('access-control-allow-credentials', 'true');
  if (exposed?.length) response.setHeader('access-control-expose-headers', exposed.join(', '));
  if (request.method !== 'OPTIONS' || !request.headers['access-control-request-method']) return false;
  response.setHeader('access-control-allow-methods', request.headers['access-control-request-method']);
  const headers = request.headers['access-control-request-headers'];
  if (headers) response.setHeader('access-control-allow-headers', headers);
  response.writeHead(204).end();
  return true;
}
