import { readRawBody } from './http-body.mjs';
import { keepIdleConnections } from './idle-connections.mjs';
import {
  accessNamesOf,
  entryMessageActive,
  maskOfNames,
  recordSharingChange,
  runEntryMessage,
  sharedMaskOf,
} from './plugin-platform-messages.mjs';
import { dataverseHttpReaderContext } from './dataverse-scalar-reader.mjs';
import { dataverseAttributeErrorContext } from './dataverse-attribute-context.mjs';
// Dataverse HTTP listeners: STS, discovery, SOAP and the Web API router.
// Table rows are delegated to dataverse-records.mjs; metadata to dataverse-metadata.mjs.
// Order in the router: managed identity, STS, Prefer, extension routes (bearer first), discovery, SOAP, then the Web API.
import http from 'node:http';
import { encodeDataverseText } from './dataverse-text-value.mjs';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { ownsChange, runOwned, runAtomic } from './dataverse-transaction-context.mjs';
import { createRequestContext, currentRequest, runWithRequest } from './request-context.mjs';
export { runAtomic } from './dataverse-transaction-context.mjs';
import { createOrganizationRuntime } from './dataverse-organization.mjs';
import { systemClock } from './runtime-clock.mjs';
import { createModelDrivenRecordService } from './dataverse-model-driven.mjs';
import { organizationPrincipalContext } from './dataverse-principal-context.mjs';
import { gzipSync } from 'node:zlib';
import { acceptsGzip } from './http-content-encoding.mjs';
import { DataError } from './data-error.mjs';
import { bypassStepIds as parseBypassStepIds } from './plugin-bypass.mjs';
import { withPluginRequestTag } from './plugin-request-tag.mjs';
import { createAuthority, verifySecret } from './dataverse-auth.mjs';
import { executeBatch, parseBatch } from './dataverse-batch.mjs';
import {
  grantAccess,
  modifyAccess,
  parseAccessMask,
  privilegeId,
  revokeAccess,
  syncGroupMembership,
  uuidV5,
} from './dataverse-security.mjs';
import { objectTypeCode as typeCodeOf, orderMetadataProperties } from './dataverse-metadata.mjs';
import { EXTENSIONS } from './dataverse-extensions.mjs';
import { runInBackground } from './dataverse-async.mjs';
import { AUDIT_ACTION, writeAudit } from './dataverse-audit.mjs';
import { createServiceProtection } from './dataverse-limits.mjs';
import { createDiscovery } from './dataverse-discovery.mjs';
import { handleSoap } from './dataverse-soap.mjs';
import { startDataverseTds } from './dataverse-tds.mjs';
import {
  BULK_ACTIONS,
  JSON_CONTENT_TYPE,
  baseHeaders,
  contextUrl,
  dataverseError,
  parseDataverseRoute,
  parseFunctionParameters,
  parseKey,
  parsePrefer,
  preferMalformedResponse,
  preferenceApplied,
} from './dataverse-odata.mjs';
import { dataverseJson, dataverseJsonResponse } from './dataverse-json-response.mjs';
import { parseExactJson } from './exact-numeric.mjs';
import { recordHttpError, statusFromHttp } from './trace-store.mjs';
import { ANONYMOUS_ROOT, setTraceHeaders } from './trace-hosts.mjs';

const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
const GLOBAL_DISCO = 'https://globaldisco.crm.dynamics.com';
const SYSTEMUSER_TYPE = typeCodeOf('systemuser');
const TENANT = '(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|common|organizations|consumers)';
const STS_PATH = new RegExp(
  String.raw`^/(${TENANT})/(oauth2/v2\.0/token|oauth2/token|oauth2/v2\.0/authorize|oauth2/authorize|oauth2/v2\.0/devicecode|oauth2/v2\.0/logout|v2\.0/\.well-known/openid-configuration|\.well-known/openid-configuration|discovery/v2\.0/keys|discovery/keys)$`,
  'i',
);
const CORS = {
  'Access-Control-Allow-Origin': '*',
  // Explicit names first: the Fetch spec does not let "*" cover Authorization.
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Accept, Prefer, If-Match, If-None-Match, OData-Version, OData-MaxVersion, MSCRMCallerID, CallerObjectId, *',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
  'Access-Control-Expose-Headers':
    'OData-EntityId, ETag, Preference-Applied, x-ms-service-request-id, REQ_ID, Retry-After, x-ms-dop-hint, Location, X-Trace-Id, X-Sim-Span-Id',
};
// The SOAP endpoint with or without /web (SDKClientVersion is a query parameter and never part of the pathname).
const SOAP_ROUTE = /^\/XRMServices\/2011\/Organization\.svc(?:\/web)?\/?$/i;
// Paths whose replies carry no CORS headers, so a page on another origin cannot read them: the managed identity token
// endpoints and the sign-in pages (the account pickers list the directory).
const NO_CORS_PATH =
  /^\/(?:msi\/token|metadata\/identity\/oauth2\/token|common\/oauth2\/deviceauth|[^/]+\/oauth2(?:\/v2\.0)?\/authorize)$/i;
// Global Discovery Instances and $metadata under any vN.N (the service document is matched before this).
const DISCOVERY_ROUTE = /^\/api\/discovery\/v\d+\.\d+\/(?:\$metadata|Instances(?:\(.*\))?)\/?$/;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE']);
const ODATA_VERSIONS = new Set(['4.0', '4.01']);
const BODY_METHODS = new Set(['POST', 'PATCH', 'PUT']);
const ROUTER_BOUND = new Set(['RetrieveUserPrivileges', 'RetrievePrincipalAccess']);
const SHARE_ACTIONS = { GrantAccess: grantAccess, ModifyAccess: modifyAccess, RevokeAccess: revokeAccess };
// The audit action each share change writes (Action option set: Share 14, Modify Share 48, Unshare 49).
const SHARE_AUDIT = {
  GrantAccess: AUDIT_ACTION.share,
  ModifyAccess: AUDIT_ACTION.modifyShare,
  RevokeAccess: AUDIT_ACTION.unshare,
};
const CRM_TYPE = /^Microsoft\.Dynamics\.CRM\.([A-Za-z_]\w*)$/;
// Dataverse's request message limit (128 MB); a larger body answers 413 0x8004418a.
const BODY_LIMIT = 128 * 1024 * 1024;
// prvBypassCustomPlugins and prvBypassCustomBusinessLogic are distinct privileges, both held by System Administrator only
// (dataverse-security.mjs), so this role check matches exactly the holders of either.
const BYPASS_ROLES = new Set(['System Administrator']);
const GUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RING_SIZE = 500;
// Header block limit for both listeners; a URL up to MAX_URL_LENGTH must fit in it.
const MAX_HEADER_SIZE = 65536;
const MAX_URL_LENGTH = 32768;
const PLAIN_INVALID_URL = 'Bad Request - Invalid URL';
// SuppressDuplicateDetection is handled by record validation; SolutionUniqueName, MergeLabels and Consistency have no local effect.
// Names a browser or client may use for the listeners: the TLS certificate's subjectAltNames and the listener's own host.
const TLS_HOST_NAMES = ['localhost', '127.0.0.1', '[::1]'];

const refOf = (value) => (value !== null && typeof value === 'object' ? value.id : value) ?? undefined;
const asJson = (result) => ({
  ...result,
  headers: { 'content-type': 'application/json; charset=utf-8', ...result.headers },
});
const envelope = (status, code, message, requestId) => ({
  status,
  headers: { ...baseHeaders(requestId), 'Content-Type': JSON_CONTENT_TYPE },
  body: { error: { code, message } },
});
const methodNotAllowed = (c) =>
  envelope(405, '', `The requested resource does not support http method '${c.req.method}'.`, c.requestId);
const notFound = (c) =>
  envelope(404, '', `No HTTP resource was found that matches the request URI '${c.url.href}'.`, c.requestId);

// The message never reaches the response (a native 401 has no body); it names the refusal on the trace (D-R3-4).
const unauthorized = (verdict) =>
  new DataError(
    verdict.reason === 'missing'
      ? 'The request carries no access token.'
      : `The access token was refused (${verdict.reason}).`,
    401,
    'Unauthorized',
    { reason: verdict.reason === 'missing' ? 'missing' : 'invalid_token', verdict: verdict.reason },
  );

const tracesOf = (d) => d.traces ?? d.store?.traces;
const CLIENT_CLOSED = Object.freeze({
  code: 'ClientClosedRequest',
  message: 'the client closed the connection before the response completed',
  status: 499,
});
// A request body as the trace keeps it at full: parsed JSON, else the text (an octet-stream body by its size only).
function requestBody(contentType, buffer) {
  if (!buffer?.length) return undefined;
  const type = String(contentType ?? '').toLowerCase();
  if (type.includes('octet-stream')) return { bytes: buffer.length, contentType: type };
  const text = buffer.toString('utf8');
  if (!type.includes('json')) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
const headerOf = (headers, name) => Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
// The error a handled answer names (D-R3-4): the JSON envelope's code and message, the legacy _error body, or a plain-text
// body; null for any other body (a SOAP fault and a failed $batch record their own).
function answeredError(result) {
  const body = result?.body;
  if (body?.error && typeof body.error === 'object')
    return { code: body.error.code || undefined, message: body.error.message ?? undefined };
  if (body?._error && typeof body._error === 'object')
    return { code: body._error.Code || undefined, message: body._error.Description ?? undefined };
  if (
    typeof body === 'string' &&
    String(headerOf(result.headers, 'content-type') ?? '')
      .toLowerCase()
      .startsWith('text/plain')
  )
    return { message: body.slice(0, 2000) };
  return null;
}
// One span per Web API function, action or bulk message (D-R3-8, D-R3-21, D-R3-25), named by the message and its bound table:
// the parameters and the answer are captured at full, and an error answer is the span's error. run() may return a promise.
function messageSpan(d, { kind, message, name, entity = null, recordId = null, attributes, input, output }, run) {
  const traces = tracesOf(d);
  if (!traces?.enabled) return run();
  return traces.wrap(
    {
      kind,
      name: name ?? (entity ? `${message} ${entity}` : message),
      module: 'dataverse',
      operation: message,
      entity,
      recordId: recordId == null ? null : String(recordId),
      attributes: { message, ...attributes },
      input,
    },
    (span) => {
      const finish = (result) => {
        const status = result?.status ?? 204;
        span.set({ statusCode: status });
        if (status >= 400) recordHttpError(span, status, answeredError(result) ?? {});
        else
          span.output(() => {
            if (output) return output(result);
            if (Buffer.isBuffer(result?.body)) return `[binary ${result.body.length} bytes]`;
            return result?.body ?? null;
          });
        return result;
      };
      const result = run();
      return typeof result?.then === 'function' ? result.then(finish) : finish(result);
    },
  );
}
const BUILT_IN_FUNCTIONS = new Set([
  'WhoAmI',
  'RetrieveVersion',
  'RetrieveCurrentOrganization',
  'RetrieveTotalRecordCount',
  'RetrieveMetadataChanges',
]);
/** Whether the Web API answers this unbound function itself (not a registered operation). */
export const isBuiltInFunction = (name) => BUILT_IN_FUNCTIONS.has(name);

// A client told to use this listener as its HTTP proxy (http_proxy) sends the whole URL. The request then continues as
// one for that path.
const PROXY_FORM = /^http:\/\/[^/?#]*/i;
function acceptProxyForm(req) {
  if (req.socket?.encrypted || !PROXY_FORM.test(req.url ?? '')) return false;
  const target = req.url.replace(PROXY_FORM, '');
  req.url = target.startsWith('/') ? target : `/${target}`;
  return true;
}

function originOf(req, fallbackHost, proxied = false) {
  const encrypted = Boolean(req.socket?.encrypted);
  const proto = encrypted ? 'https' : 'http';
  const defaultPort = encrypted ? 443 : 80;
  const host = String(req.headers.host ?? '');
  const port = req.socket?.localPort;
  const portPart = port && port !== defaultPort ? `:${port}` : '';
  if (host && /^[a-z0-9.:[\]-]+$/i.test(host)) {
    const hostPart = host.replace(new RegExp(`:${defaultPort}$`), '');
    // Microsoft's ServiceClient drops the port from the organization URL: through the proxy setting it still means this
    // listener, whose origin the tokens carry.
    return `${proto}://${hostPart}${proxied && !/:\d+$/.test(hostPart) ? portPart : ''}`;
  }
  return `${proto}://${fallbackHost}${portPart}`;
}

const listenerOrigin = (proto, host, port) => {
  const defaultPort = proto === 'https' ? 443 : 80;
  const portPart = port === defaultPort ? '' : `:${port}`;
  return `${proto}://${host}${portPart}`;
};

// The Host header becomes the origin that tokens carry (iss/aud) and CORS allows any origin, so a page reaching the
// simulator under another name (DNS rebinding, a cross-site fetch by IP) must not get a token or data.
const allowedHostNames = (listenerHost) =>
  new Set(
    [...TLS_HOST_NAMES, String(listenerHost).includes(':') ? `[${listenerHost}]` : String(listenerHost)].map((name) =>
      name.toLowerCase(),
    ),
  );
function hostAllowed(value, names) {
  try {
    return names.has(new URL(`http://${value}`).hostname.toLowerCase());
  } catch {
    return false;
  }
}

// The received bytes, unchanged; callers decode only the bodies they parse as text.
const readBody = (req) =>
  readRawBody(req, {
    maximum: BODY_LIMIT,
    tooLarge: () =>
      new DataError('Request message length is too large.', 413, 'PayloadTooLarge', { innerCode: '0x8004418a' }),
  });

async function readForm(req) {
  const raw = (await readBody(req)).toString('utf8');
  if (/json/i.test(req.headers['content-type'] ?? '')) {
    try {
      return JSON.parse(raw || '{}');
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

function listParam(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return value == null ? [] : [value];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
}

// Bound references arrive as a JSON object ({"@odata.id": ...}), a JSON string or a bare path.
function referenceOf(value) {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value;
    }
  }
  return typeof parsed === 'string' ? parsed : parsed?.['@odata.id'];
}

function referenceRoute(reference, origin, version) {
  if (typeof reference !== 'string') return null;
  const absolute = /^https?:\/\//i.test(reference) ? reference : `${origin}/api/data/${version}/${reference}`;
  try {
    return parseDataverseRoute(new URL(absolute).pathname);
  } catch {
    return null;
  }
}

function remember(requests, entry) {
  requests.push(entry);
  if (requests.length > RING_SIZE) requests.splice(0, requests.length - RING_SIZE);
}

// CORS headers answer cross-origin callers only: an Origin other than this server's own, and every preflight.
const wantsCors = (req, origin) =>
  req.headers.origin !== undefined &&
  (String(req.headers.origin).toLowerCase() !== origin.toLowerCase() ||
    (req.method === 'OPTIONS' && req.headers['access-control-request-method'] !== undefined));
// A path in NO_CORS_PATH gets no CORS headers whatever the Origin.
const noCors = (c) => NO_CORS_PATH.test(c.url?.pathname ?? '');

// Every write to res happens here; a throw (for example ERR_INVALID_CHAR from a header value) is the caller's to answer.
// The fallback answer passes no options: no CORS and no gzip.
function send(res, result, requestId, clientRequestId, { cors = false, gzip = false } = {}) {
  const merged = {
    ...(cors ? CORS : {}),
    ...baseHeaders(requestId),
    ...(clientRequestId ? { 'x-ms-client-request-id': clientRequestId } : {}),
    ...result.headers,
  };
  const headers = {};
  for (const [name, value] of Object.entries(merged))
    if (value !== undefined && value !== null) headers[name.toLowerCase()] = value;
  const status = result.status ?? 200;
  const payload = prepareResponsePayload(result.body, headers, status, gzip);
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.statusCode = status;
  res.end(payload);
}

function prepareResponsePayload(body, headers, status, gzip) {
  let payload;
  if (body !== undefined && body !== null) {
    const text = typeof body === 'string';
    const binary = Buffer.isBuffer(body);
    payload = text || binary ? body : dataverseJson(body, headers['content-type']);
    let contentType = JSON_CONTENT_TYPE;
    if (text) contentType = 'text/plain';
    else if (binary) contentType = 'application/octet-stream';
    headers['content-type'] ??= contentType;
  }
  if (status === 304) delete headers['odata-version'];
  // Every native 200 that is not an octet-stream download is gzipped when the caller accepts it.
  if (status === 200 && gzip && payload !== undefined && headers['content-type'] !== 'application/octet-stream') {
    payload = gzipSync(payload);
    headers['content-encoding'] = 'gzip';
    headers.vary = withVaryToken(headers.vary, 'Accept-Encoding');
  }
  // Every native success carries nosniff; errors get it from dataverseError, which knows the engine-versus-route split.
  if (status < 400) headers['x-content-type-options'] ??= 'nosniff';
  // Every native 204 (image and file ones included) is answered as an empty text/html response.
  if (status === 204) headers['content-type'] ??= 'text/html; charset=utf-8';
  return payload;
}

// Adds a token to a Vary value that may already name others; a token already present is not repeated (case-insensitive).
function withVaryToken(vary, token) {
  const tokens = String(vary ?? '')
    .split(',')
    .map((existing) => existing.trim())
    .filter(Boolean);
  if (!tokens.some((existing) => existing.toLowerCase() === token.toLowerCase())) tokens.push(token);
  return tokens.join(', ');
}

function organizationDetail(d, origin) {
  return {
    OrganizationId: d.organizationId,
    FriendlyName: d.settings.friendlyName,
    OrganizationVersion: d.settings.version,
    EnvironmentId: d.environmentId,
    DatacenterId: ZERO_GUID,
    Geo: 'NA',
    TenantId: d.tenantId,
    UrlName: d.settings.uniqueName,
    UniqueName: d.settings.uniqueName,
    OrganizationType: 'Default',
    SchemaType: 'Standard',
    State: 'Enabled',
    Endpoints: {
      Count: 3,
      IsReadOnly: false,
      Keys: ['OrganizationService', 'OrganizationDataService', 'WebApplication'],
      Values: [
        `${origin}/XRMServices/2011/Organization.svc`,
        `${origin}/XRMServices/2011/OrganizationData.svc`,
        `${origin}/`,
      ],
    },
  };
}

// Sign-in pages are HTML; everything else the authority returns is JSON.
const stsReply = (result) =>
  typeof result.body === 'string'
    ? { ...result, headers: { 'content-type': 'text/html; charset=utf-8', ...result.headers } }
    : asJson(result);

// A picker POST (account choice or device approval) is answered only for a program (no Origin and no Sec-Fetch-Site)
// or for the listener's own page. Origin: null (an opaque frame) is refused.
const pickerPostRefused = (req, origin) =>
  req.method === 'POST' &&
  !(
    (req.headers.origin === undefined && req.headers['sec-fetch-site'] === undefined) ||
    String(req.headers.origin).toLowerCase() === origin.toLowerCase()
  );
// The Origin of a request from a browser page on another origin than this listener; null for a program or the listener's own page.
const browserOriginOf = (req, origin) => {
  const sent = req.headers.origin;
  if (sent === undefined || String(sent).toLowerCase() === origin.toLowerCase()) return null;
  return String(sent);
};
// Answered without calling the authority, so a refused POST issues no code and approves no device.
const pickerRefused = () =>
  stsReply({
    status: 403,
    headers: { 'cache-control': 'no-store' },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign-in error</title></head><body><h1>Sign-in error</h1><p>The account choice must be submitted from this sign-in page.</p></body></html>`,
  });

async function stsDeviceVerification(d, c) {
  const { req, url, origin } = c;
  if (pickerPostRefused(req, origin)) return pickerRefused();
  const verification = {
    origin,
    url,
    query: Object.fromEntries(url.searchParams),
    form: await readForm(req),
    method: req.method,
  };
  return stsReply(d.authority.handleDeviceVerification(verification));
}
async function stsAuthorize(d, c, tenantSegment) {
  const { req, url, origin } = c;
  if (pickerPostRefused(req, origin)) return pickerRefused();
  const request = {
    origin,
    tenantSegment,
    url,
    query: Object.fromEntries(url.searchParams),
    form: await readForm(req),
    method: req.method,
  };
  return stsReply(d.authority.handleAuthorize(request));
}
// ServiceClient also gives its token provider the organization URL without the port. A scope or resource built from it
// means the listener the request was sent through.
function withListenerPort(value, origin) {
  const portless = origin.replace(/:\d+$/, '');
  return value
    .split(' ')
    .map((item) => (item === portless || item.startsWith(`${portless}/`) ? origin + item.slice(portless.length) : item))
    .join(' ');
}
async function stsToken(d, c, tenantSegment, lower) {
  const { req, origin, meta } = c;
  const form = await readForm(req);
  if (c.proxied)
    for (const name of ['scope', 'resource'])
      if (typeof form[name] === 'string') form[name] = withListenerPort(form[name], origin);
  meta.grant = typeof form.grant_type === 'string' ? form.grant_type : null;
  const version = lower.includes('v2.0') ? 'v2.0' : 'v1.0';
  const browserOrigin = browserOriginOf(req, origin);
  return asJson(
    await d.authority.handleToken({ origin, tenantSegment, form, headers: req.headers, version, browserOrigin }),
  );
}

async function stsRoute(d, c) {
  const { req, url, origin } = c;
  const path = url.pathname;
  if (/^\/common\/discovery\/instance$/i.test(path))
    return asJson({ status: 200, body: d.authority.instanceDiscovery(origin) });
  if (/^\/common\/oauth2\/deviceauth$/i.test(path)) return stsDeviceVerification(d, c);
  if (/^\/common\/userrealm\//i.test(path)) return { status: 204 };
  const match = STS_PATH.exec(path);
  if (!match) return null;
  const [, tenantSegment, rest] = match;
  const lower = rest.toLowerCase();
  if (lower.endsWith('keys')) return asJson({ status: 200, body: d.authority.jwks() });
  if (lower.endsWith('openid-configuration')) {
    return asJson({
      status: 200,
      body: d.authority.openIdConfiguration(origin, lower.startsWith('v2.0/') ? 'v2.0' : 'v1.0'),
    });
  }
  if (lower.endsWith('/token')) return stsToken(d, c, tenantSegment, lower);
  if (lower.endsWith('devicecode'))
    return d.authority.handleDeviceCode({ origin, tenantSegment, form: await readForm(req) });
  if (lower.endsWith('authorize')) return stsAuthorize(d, c, tenantSegment);
  return { status: 204 };
}

function discoveryService(c) {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return methodNotAllowed(c);
  return {
    status: 200,
    body: {
      '@odata.context': `${c.origin}/api/discovery/v2.0/$metadata`,
      value: [{ name: 'Instances', kind: 'EntitySet', url: 'Instances' }],
    },
  };
}

// The caller's Global Discovery instance; State is Int32 (0 = Enabled) as the discovery CSDL types it.
const discoveryInstance = (d, origin) => ({
  Id: d.organizationId,
  UniqueName: d.settings.uniqueName,
  UrlName: d.settings.uniqueName,
  FriendlyName: d.settings.friendlyName,
  State: 0,
  Version: d.settings.version,
  Url: origin,
  ApiUrl: origin,
  LastUpdated: new Date(d.clock()).toISOString(),
  Region: 'NA',
  TenantId: d.tenantId,
  EnvironmentId: d.environmentId,
  DatacenterId: ZERO_GUID,
  TrialExpirationDate: '9999-12-31T23:59:59.9999999Z',
  SchemaType: 'Standard',
});

// Instances needs a bearer (a globaldisco-audience token is accepted too); $metadata is public. The pure handler does the rest.
function discoveryCall(d, c) {
  if (c.method !== 'GET') return methodNotAllowed(c);
  const { req, origin } = c;
  if (!/\$metadata\/?$/.test(c.url.pathname)) {
    let verdict = d.authority.verifyBearer(req.headers.authorization, { origin, tenantId: d.tenantId });
    // verifyBearer also checks the issuer against the origin it is given, so a discovery token needs the global origin.
    if (!verdict.ok && verdict.reason !== 'missing')
      verdict = d.authority.verifyBearer(req.headers.authorization, { origin: GLOBAL_DISCO, tenantId: d.tenantId });
    if (!verdict.ok) throw unauthorized(verdict);
    c.meta.appId = verdict.claims.appid ?? null;
  }
  return createDiscovery({ instance: () => discoveryInstance(d, origin) }).handle({
    pathname: c.url.pathname,
    searchParams: c.url.searchParams,
    origin,
  });
}

function soap(c) {
  if (c.req.method === 'GET') throw unauthorized({ reason: 'missing' });
  return methodNotAllowed(c);
}

// SOAP POST: the bearer check first, then handleSoap (which answers its own faults). A 401 names the authority and resource for SOAP clients.
async function soapCall(d, c) {
  if (c.method !== 'POST') return soap(c);
  try {
    return await authenticated(d, c, ({ user, caller, identity, bodyBuffer }) =>
      handleSoap(
        {
          method: c.method,
          headers: c.req.headers,
          bodyBuffer,
          user,
          caller,
          identity,
          origin: c.origin,
          version: 'v9.2',
          requestId: c.requestId,
        },
        d.api,
      ),
    );
  } catch (error) {
    if (error?.code !== 'Unauthorized') throw error;
    const result = dataverseError(error, { origin: c.origin, tenantId: d.tenantId, requestId: c.requestId });
    result.headers['WWW-Authenticate'] =
      `Bearer authorization_uri="${c.origin}/${d.tenantId}", resource_id="${c.origin}"`;
    return result;
  }
}

function listParamTotals(d, c, route, common) {
  const params = parseFunctionParameters(route.params, c.url.searchParams);
  const keys = [];
  const values = [];
  for (const name of listParam(params.EntityNames)) {
    let logical;
    try {
      logical = d.store.resolveMapping(String(name)).logicalName;
    } catch {
      throw new DataError('Invalid argument.', 400, 'InvalidKey');
    }
    d.principals.authorize({ user: common.user, entity: logical, operation: 'read' });
    keys.push(logical);
    values.push(d.store.tableRows(logical).length);
  }
  return {
    '@odata.context': contextUrl(c.origin, route.version, 'Microsoft.Dynamics.CRM.RetrieveTotalRecordCountResponse'),
    EntityRecordCountCollection: { Count: keys.length, IsReadOnly: false, Keys: keys, Values: values },
  };
}

function unboundFunction(d, c, route, common) {
  if (c.method !== 'GET') return notFound(c);
  // A name that is not a function reads as an entity set (the default branch), which the record handlers trace.
  if (!BUILT_IN_FUNCTIONS.has(route.name)) return builtInFunction(d, c, route, common);
  return messageSpan(
    d,
    {
      kind: 'function',
      message: route.name,
      input: () => ({ parameters: parseFunctionParameters(route.params, c.url.searchParams) }),
    },
    async () => {
      const result = await builtInFunction(d, c, route, common);
      const applied = preferenceApplied({ annotations: common.prefer?.annotations });
      return applied ? { ...result, headers: { 'Preference-Applied': applied } } : result;
    },
  );
}

function builtInFunction(d, c, route, common) {
  switch (route.name) {
    case 'WhoAmI':
      return {
        status: 200,
        body: {
          '@odata.context': contextUrl(c.origin, route.version, 'Microsoft.Dynamics.CRM.WhoAmIResponse'),
          BusinessUnitId: refOf(common.user.businessunitid),
          UserId: common.user.systemuserid,
          OrganizationId: d.organizationId,
        },
      };
    case 'RetrieveVersion':
      return {
        status: 200,
        body: {
          '@odata.context': contextUrl(c.origin, route.version, 'Microsoft.Dynamics.CRM.RetrieveVersionResponse'),
          Version: d.settings.version,
        },
      };
    case 'RetrieveCurrentOrganization':
      return {
        status: 200,
        body: {
          '@odata.context': contextUrl(
            c.origin,
            route.version,
            'Microsoft.Dynamics.CRM.RetrieveCurrentOrganizationResponse',
          ),
          Detail: organizationDetail(d, c.origin),
        },
      };
    case 'RetrieveTotalRecordCount':
      return { status: 200, body: listParamTotals(d, c, route, common) };
    case 'RetrieveMetadataChanges':
      return { status: 200, body: metadataChanges(d, c, route) };
    // Not a function: the name is read as an entity set (empty parentheses included), so an unknown one is the segment error.
    default:
      return recordCall(d, { version: route.version, kind: 'collection', set: route.name }, common);
  }
}

// RetrieveMetadataChanges(Query=@p1, ClientVersionStamp=@p2, DeletedMetadataFilters=@p3).
function metadataChanges(d, c, route) {
  const params = parseFunctionParameters(route.params, c.url.searchParams);
  // A value that is not a JSON object is no EntityQueryExpression; reading it as an absent query would answer every table.
  if (params.Query != null && (typeof params.Query !== 'object' || Array.isArray(params.Query)))
    throw new DataError('The Query parameter must be an EntityQueryExpression.', 400, 'InvalidRequest');
  const changes = d.metadata.retrieveMetadataChanges(params.Query ?? null, {
    clientVersionStamp: params.ClientVersionStamp ?? null,
    deletedMetadataFilters: params.DeletedMetadataFilters ?? null,
  });
  return {
    '@odata.context': contextUrl(c.origin, route.version, 'Microsoft.Dynamics.CRM.RetrieveMetadataChangesResponse'),
    ...changes,
  };
}

function principalTableOf(set) {
  if (set === 'teams') return 'team';
  if (set === 'organizations') return 'organization';
  return 'systemuser';
}

async function principalAccess(d, c, route, subjectId, common) {
  const reference = referenceOf(parseFunctionParameters(route.params, c.url.searchParams).Target);
  const target = referenceRoute(reference, c.origin, route.version);
  if (target?.kind !== 'entity') throw new DataError('Invalid argument.', 400, 'InvalidKey');
  const logical = d.store.resolveMapping(target.set).logicalName;
  const rowId = parseKey(target.key)?.id ?? target.key;
  // No Retrieve pipeline runs before RetrievePrincipalAccess (recorded native webApiNamed).
  const row = d.store.get(logical, rowId, common.identity, { skipPluginRead: true });
  if (!row) throw new DataError(`${logical} With Id = ${rowId} Does Not Exist`, 404, 'NotFound', { id: rowId });
  // RetrievePrincipalAccess runs its own pipeline (Target the row, Principal the bound subject; recorded native
  // webApiNamed), as the SDK path does (plugin-platform-messages.mjs).
  const subjectTable = principalTableOf(route.set);
  if (subjectTable !== 'organization' && entryMessageActive(d.store, 'RetrievePrincipalAccess', logical, common)) {
    let answer;
    await runEntryMessage(d.store, {
      message: 'RetrievePrincipalAccess',
      entity: logical,
      id: rowId,
      inputs: {
        Target: { $type: 'EntityReference', logicalName: logical, id: rowId, name: null },
        Principal: { $type: 'EntityReference', logicalName: subjectTable, id: subjectId, name: null },
      },
      context: common,
      main: () => {
        answer = principalAccessAnswer(d, c, route, subjectId, common, logical, row);
        return { AccessRights: { $type: 'AccessRights', value: maskOfNames(answer.body.AccessRights) } };
      },
    });
    return answer;
  }
  return principalAccessAnswer(d, c, route, subjectId, common, logical, row);
}

function principalAccessAnswer(d, c, route, subjectId, common, logical, row) {
  let AccessRights;
  if (route.set === 'systemusers') {
    const subject = d.principals.byId(subjectId);
    if (!subject)
      throw new DataError(`systemuser With Id = ${subjectId} Does Not Exist`, 404, 'NotFound', { id: subjectId });
    AccessRights = d.principals.principalAccess({ user: subject, entity: logical, row });
  } else if (route.set === 'teams') {
    const team = d.store.get('team', subjectId, common.identity, { skipPluginRead: true });
    if (!team) throw new DataError(`team With Id = ${subjectId} Does Not Exist`, 404, 'NotFound', { id: subjectId });
    AccessRights = d.principals.teamAccess({ team, entity: logical, row });
  } else {
    AccessRights = d.principals.organizationAccess({ entity: logical });
  }
  // A team's direct share gives it the shared rights on the row (recorded native webApiNamed: a team holding only a
  // share answers them), as on the SDK path. A user's share without the table privilege stays None (local model).
  if (route.set === 'teams')
    AccessRights = accessNamesOf(
      maskOfNames(AccessRights) |
        sharedMaskOf(d.store, logical, row[d.store.resolveMapping(logical).idColumn], subjectId),
    );
  return {
    status: 200,
    body: {
      '@odata.context': contextUrl(c.origin, route.version, 'Microsoft.Dynamics.CRM.RetrievePrincipalAccessResponse'),
      AccessRights,
    },
  };
}

function boundFunction(d, c, route, common) {
  if (c.method !== 'GET') return notFound(c);
  // RetrievePrincipalAccess is bound to systemuser, team and organization; RetrieveUserPrivileges to systemuser only.
  const subjectSets =
    route.name === 'RetrievePrincipalAccess' ? ['systemusers', 'teams', 'organizations'] : ['systemusers'];
  // A function is not bound to any other type, so the segment resolves to no resource (no 501 on a native path).
  if (!subjectSets.includes(route.set) || !route.key) return notFound(c);
  const subjectId = parseKey(route.key)?.id ?? route.key;
  return messageSpan(
    d,
    {
      kind: 'function',
      message: route.name,
      entity: principalTableOf(route.set),
      recordId: subjectId,
      input: () => ({ parameters: parseFunctionParameters(route.params, c.url.searchParams) }),
    },
    () => principalFunction(d, c, route, subjectId, common),
  );
}

function principalFunction(d, c, route, subjectId, common) {
  if (route.name === 'RetrieveUserPrivileges') {
    return {
      status: 200,
      body: {
        '@odata.context': contextUrl(c.origin, route.version, 'Microsoft.Dynamics.CRM.RetrieveUserPrivilegesResponse'),
        RolePrivileges: d.principals.retrieveUserPrivileges(subjectId),
      },
    };
  }
  return principalAccess(d, c, route, subjectId, common);
}

const invalidArgument = () => new DataError('Invalid argument.', 400, 'InvalidKey');

// Action parameter entity: { "<idattribute>": "<guid>", "@odata.type": "Microsoft.Dynamics.CRM.<logical>" }.
function entityParameter(d, value) {
  const logical = CRM_TYPE.exec(String(value?.['@odata.type'] ?? ''))?.[1];
  if (!logical) throw invalidArgument();
  let mapping;
  try {
    mapping = d.store.resolveMapping(logical);
  } catch {
    throw invalidArgument();
  }
  // ownerid is the primary key of systemuser and team as well (EntityType inheritance), so it is accepted for those two.
  const raw =
    value[mapping.idColumn] ?? (['systemuser', 'team'].includes(mapping.logicalName) ? value.ownerid : undefined);
  const id = parseKey(raw)?.id;
  if (!id) throw invalidArgument();
  return { logical: mapping.logicalName, mapping, id };
}

// GrantAccess / ModifyAccess / RevokeAccess: the caller needs Share on the target; the principal is a systemuser or team.
async function shareAction(d, c, route, common) {
  const body = common.body ?? {};
  const target = entityParameter(d, body.Target);
  // No Retrieve pipeline runs before a sharing message (recorded native webApiNamed).
  const row = d.store.get(target.logical, target.id, common.identity, { skipPluginRead: true });
  if (!row)
    throw new DataError(`${target.logical} With Id = ${target.id} Does Not Exist`, 404, 'NotFound', { id: target.id });
  // Sharing needs Read on the row as well as Share.
  d.principals.authorize({
    user: common.user,
    entity: target.logical,
    operation: 'read',
    row,
    mapping: target.mapping,
  });
  d.principals.authorize({
    user: common.user,
    entity: target.logical,
    operation: 'share',
    row,
    mapping: target.mapping,
  });
  const principal = entityParameter(d, route.name === 'RevokeAccess' ? body.Revokee : body.PrincipalAccess?.Principal);
  if (
    !['systemuser', 'team'].includes(principal.logical) ||
    !d.store.get(principal.logical, principal.id, common.identity, { skipPluginRead: true })
  )
    throw invalidArgument();
  const share = {
    target: { logical: target.logical, id: target.id },
    principal: { id: principal.id, logical_name: principal.logical },
  };
  if (route.name !== 'RevokeAccess') share.mask = parseAccessMask(body.PrincipalAccess?.AccessMask);
  // The audit row joins the share's transaction, so a rolled-back share takes its row with it.
  const run = async () => {
    await SHARE_ACTIONS[route.name](d.store, share);
    await writeAudit(d.api, {
      entity: target.logical,
      id: target.id,
      action: SHARE_AUDIT[route.name],
      identity: common.identity,
    });
  };
  // The message's own plug-in pipeline runs around the share inside its write (the change slot's transaction), with
  // the SDK's inputs (Target and PrincipalAccess, or Revokee), as the SDK path does (plugin-platform-messages.mjs).
  const ref = ({ logical, id }) => ({ $type: 'EntityReference', logicalName: logical, id, name: null });
  const pipelined = () =>
    runEntryMessage(d.store, {
      message: route.name,
      entity: target.logical,
      id: target.id,
      inputs: {
        Target: ref(target),
        ...(route.name === 'RevokeAccess'
          ? { Revokee: ref(principal) }
          : {
              PrincipalAccess: {
                $type: 'PrincipalAccess',
                principal: ref(principal),
                accessMask: share.mask,
              },
            }),
      },
      context: common,
      main: () => {
        recordSharingChange(d.store, target.logical);
        return run().then(() => ({}));
      },
    });
  const shared = entryMessageActive(d.store, route.name, target.logical, common) ? pipelined : run;
  // Inside a $batch the batch already holds the change slot (see ownsChange); a nested change call would wait on itself.
  await (ownsChange() ? shared() : d.change(shared));
  return { status: 204 };
}

// The navigations EntityMetadata answers under $expand, and the nesting depth a metadata $filter may reach
// (its parser recurses once per level, so a deeper filter is refused before it is parsed).
const EXPANDABLE_METADATA = new Set([
  'Attributes',
  'Keys',
  'OneToManyRelationships',
  'ManyToOneRelationships',
  'ManyToManyRelationships',
]);
const NESTED_OPTIONS = new Map([
  ['$select', 'select'],
  ['$filter', 'filter'],
  ['$top', 'top'],
]);
const MAX_METADATA_FILTER_DEPTH = 100;

const metadataQueryError = () =>
  new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
    innerCode: '0x80060888',
    route: true,
  });

// Splits on a separator outside parentheses and single quotes, trimming and dropping empty parts.
function splitOutside(text, separator) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function applyNestedOption(item, option) {
  const equals = option.indexOf('=');
  const field = equals < 0 ? undefined : NESTED_OPTIONS.get(option.slice(0, equals).trim());
  if (!field) throw metadataQueryError();
  const value = option.slice(equals + 1).trim();
  if (field !== 'top') item[field] = value;
  else if (/^\d+$/.test(value)) item.top = Number(value);
  else throw metadataQueryError();
}

// "Attributes($select=LogicalName;$filter=...)" becomes { name, select, filter, top }.
function expandItem(text) {
  const open = text.indexOf('(');
  const item = { name: (open < 0 ? text : text.slice(0, open)).trim(), select: '', filter: '', top: undefined };
  if (open >= 0) {
    if (!text.endsWith(')')) throw metadataQueryError();
    for (const option of splitOutside(text.slice(open + 1, -1), ';')) applyNestedOption(item, option);
  }
  return item;
}

function expandItems(text) {
  return splitOutside(String(text ?? ''), ',').map(expandItem);
}

// An entity's $expand may name only EntityMetadata's navigations; any other name answers 400 0x80060888.
function entityExpandItems(text) {
  const items = expandItems(text);
  const unknown = items.find((item) => !EXPANDABLE_METADATA.has(item.name));
  if (unknown)
    throw new DataError(
      `Could not find a property named '${unknown.name}' on type 'Microsoft.Dynamics.CRM.EntityMetadata'.`,
      400,
      'InvalidRequest',
      { innerCode: '0x80060888', route: true },
    );
  return items;
}

// Nested options shape one expanded collection in OData order: $filter, then $top, then $select.
function shapeExpanded(metadata, list, option) {
  const filtered = filterItems(metadata, list, option.filter);
  const limited = option.top === undefined ? filtered : filtered.slice(0, option.top);
  return option.select ? limited.map((item) => metadata.selectMetadata(item, option.select)) : limited;
}

// A copy of one EntityMetadata item with each expanded navigation shaped by its nested options (the metadata is shared).
function expandedEntity(metadata, entity, items) {
  if (!entity) return entity;
  const out = { ...entity };
  for (const option of items)
    if (Array.isArray(out[option.name])) out[option.name] = shapeExpanded(metadata, out[option.name], option);
  return out;
}

function nestingDepth(text) {
  let depth = 0;
  let deepest = 0;
  let quoted = false;
  for (const ch of text) {
    if (ch === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (ch === '(') {
      depth += 1;
      deepest = Math.max(deepest, depth);
    } else if (ch === ')') depth -= 1;
  }
  return deepest;
}

function filterItems(metadata, items, filterText) {
  if (nestingDepth(String(filterText ?? '')) > MAX_METADATA_FILTER_DEPTH) throw metadataQueryError();
  return metadata.filterMetadata(items, filterText);
}

const KEY_PROPERTIES = { logicalname: 'LogicalName', schemaname: 'SchemaName', metadataid: 'MetadataId' };

// A keyed metadata segment, Keys(<key>) or a relationship collection's key, names one item by LogicalName, SchemaName or MetadataId.
function keyedItem(items, segmentKey) {
  const named = /^(LogicalName|SchemaName|MetadataId)=(.*)$/i.exec(segmentKey);
  const value = (named ? named[2] : segmentKey).replace(/^'(.*)'$/, '$1').toLowerCase();
  const properties = named ? [KEY_PROPERTIES[named[1].toLowerCase()]] : Object.values(KEY_PROPERTIES);
  return items.find((item) => properties.some((name) => String(item[name] ?? '').toLowerCase() === value)) ?? null;
}

// Read-only metadata: EntityDefinitions, RelationshipDefinitions and GlobalOptionSetDefinitions.
export function metadataRead(c, metadata, route) {
  const select = c.url.searchParams.get('$select') ?? '';
  const filter = c.url.searchParams.get('$filter') ?? '';
  // Attribute navigations on a segment (OptionSet under Attributes) are not EntityMetadata navigations, so only an entity's $expand is checked.
  const expandText = c.url.searchParams.get('$expand');
  const parsedExpand =
    route.set === 'EntityDefinitions' && route.segment == null
      ? entityExpandItems(expandText)
      : expandItems(expandText);
  const expand = parsedExpand.map((item) => item.name);
  const { set, key } = route;
  const context = (suffix) => contextUrl(c.origin, route.version, suffix);
  const collection = (items, suffix) => ({ status: 200, body: { '@odata.context': context(suffix), value: items } });
  const single = (item, suffix) => ({ status: 200, body: { '@odata.context': context(suffix), ...item } });
  const missing = (segmentName) => {
    throw new DataError(`Resource not found for the segment '${segmentName}'.`, 404, 'UnknownEntity', {
      segment: segmentName,
      route: true,
    });
  };
  const shape = (items) => filterItems(metadata, items, filter).map((item) => metadata.selectMetadata(item, select));
  // Native writes the key as requested without its LogicalName= name, and the $select inside the set's parentheses.
  const keyedContext = (path, key) => `${path}(${key.replace(/^LogicalName=/i, '')})`;
  const selectContext = (select) => (select ? `(${select})` : '');
  const contextState = {
    ...route,
    select,
    filter,
    expand,
    expandItems: parsedExpand,
    metadata,
    collection,
    single,
    missing,
    shape,
    keyedContext,
    selectContext,
  };

  if (set === 'GlobalOptionSetDefinitions') return globalOptionSetMetadata(c, contextState);
  if (set === 'RelationshipDefinitions') return relationshipMetadata(contextState);
  if (key == null) {
    let entities = metadata.entities({ http: true });
    if (expand.length)
      entities = entities.map((entity) =>
        expandedEntity(metadata, metadata.entity(entity.LogicalName, { expand, http: true }), parsedExpand),
      );
    return collection(shape(entities), select ? `${set}(${select})` : set);
  }
  return entityMetadata(contextState);
}

function globalOptionSetMetadata(c, { set, key, select, metadata, collection, single, shape, missing }) {
  if (c.url.searchParams.has('$filter'))
    throw new DataError(
      'The $filter query option is not supported for GlobalOptionSetDefinitions.',
      400,
      'InvalidRequest',
    );
  if (key == null) return collection(shape(metadata.globalOptionSets()), set);
  const name = /^Name=['"]?([^'")]+)/i.exec(key)?.[1];
  const reference = name ?? (GUID_TEXT.test(key) ? key : null);
  const found = reference ? metadata.globalOptionSet(reference) : null;
  if (!found) return missing(set);
  const type = found['@odata.type'].slice(1);
  const projected = metadata.selectMetadata(found, select);
  return single(orderMetadataProperties(projected, type.split('.').at(-1)), `${set}/${type}/$entity`);
}

function relationshipMetadata({ set, key, cast, select, metadata, collection, single, shape, missing }) {
  if (key == null) return collection(shape(metadata.relationships({ cast })), set);
  const found = metadata.relationship(key, { cast });
  return found ? single(metadata.selectMetadata(found, select), `${set}/$entity`) : missing(set);
}

function entityMetadata(state) {
  const { set, key, segment, select, expand, expandItems, metadata, single, missing } = state;
  const entity = metadata.entity(key, { expand, http: true });
  if (!entity && set === 'EntityDefinitions' && !segment) {
    // Native names the metadata id it looked for, under 0x80060888 (not the segment error).
    throw new DataError(`EntityMetadata With Id = ${key} does not exist.`, 404, 'NotFound', {
      httpStatus: 404,
      innerCode: '0x80060888',
    });
  }
  if (!entity) return missing(set);
  if (!segment) {
    // The context URL writes $expand navigations as name().
    const names = [...(select ? [select] : []), ...expand.map((name) => `${name}()`)];
    const setContext = names.length ? `${set}(${names.join(',')})` : set;
    const shaped = metadata.selectMetadata(expandedEntity(metadata, entity, expandItems), select);
    return single(select ? orderMetadataProperties(shaped, 'EntityMetadata') : shaped, `${setContext}/$entity`);
  }
  return entityMetadataSegment({ ...state, entity });
}

// The relationship items of a segment (OneToMany, ManyToOne, ManyToMany): the whole filtered list, or the one keyed item.
function relationshipSegment(
  items,
  { set, segment, segmentKey, select, filter, metadata, single, collection, missing },
) {
  const projected = (item) => metadata.selectMetadata(item, select);
  const list = items ?? missing(segment);
  if (segmentKey == null) return collection(filterItems(metadata, list, filter).map(projected), `${set}/${segment}`);
  const found = keyedItem(list, segmentKey);
  return found ? single(projected(found), `${set}/${segment}/$entity`) : missing(segment);
}

// The Attributes segment: the keyed attribute, or the filtered attribute list, shaped by $select with its expanded navigations.
function attributesSegment({
  set,
  key,
  cast,
  segmentKey,
  select,
  expand,
  filter,
  metadata,
  single,
  collection,
  missing,
  keyedContext,
  selectContext,
}) {
  const list = metadata.attributes(key, { cast, key: segmentKey, http: true }) ?? missing(set);
  // The $select keeps the expanded navigations as attributes always do; with no $select the attribute is whole.
  const shape = (item) => (select ? metadata.selectMetadata(item, [select, ...expand].join(',')) : item);
  if (segmentKey != null) return list[0] ? single(shape(list[0]), `${set}/Attributes/$entity`) : missing('Attributes');
  const castContext = cast ? `/Microsoft.Dynamics.CRM.${cast}` : '';
  return collection(
    filterItems(metadata, list, filter).map(shape),
    keyedContext(set, key) + `/Attributes${castContext}${selectContext(select)}`,
  );
}

// Attributes and Keys filter the whole item and then select from it (DV1-8): a $select that drops the filtered property cannot filter.
function entityMetadataSegment({
  set,
  key,
  segment,
  segmentKey,
  cast,
  select,
  expand,
  filter,
  metadata,
  entity,
  single,
  collection,
  missing,
  keyedContext,
  selectContext,
  subSegment,
}) {
  const logical = entity.LogicalName;
  if (subSegment) {
    const option = metadata.attributeOptionSet(key, segmentKey, {
      global: subSegment === 'GlobalOptionSet',
      select,
    });
    return option ? single(option, `${set}/Attributes/${subSegment}/$entity`) : missing(subSegment);
  }
  const projected = (item) => metadata.selectMetadata(item, select);
  const segmentArgs = { set, segment, segmentKey, select, filter, metadata, single, collection, missing };
  switch (segment) {
    case 'Attributes':
      return attributesSegment({
        set,
        key,
        cast,
        segmentKey,
        select,
        expand,
        filter,
        metadata,
        single,
        collection,
        missing,
        keyedContext,
        selectContext,
      });
    case 'Keys': {
      const keys = metadata.keys(key) ?? missing('Keys');
      // A key under $select has no @odata.type, as native omits it.
      const shape = (item) =>
        select ? Object.fromEntries(Object.entries(projected(item)).filter(([name]) => name !== '@odata.type')) : item;
      if (segmentKey != null) {
        const found = keyedItem(keys, segmentKey);
        return found ? single(shape(found), `${set}/Keys/$entity`) : missing('Keys');
      }
      return collection(
        filterItems(metadata, keys, filter).map(shape),
        keyedContext(set, key) + `/Keys${selectContext(select)}`,
      );
    }
    case 'Privileges':
      return collection(
        filterItems(metadata, metadata.privileges(key) ?? missing('Privileges'), filter).map(projected),
        keyedContext(set, key) + `/Privileges${selectContext(select)}`,
      );
    case 'OneToManyRelationships':
      return relationshipSegment(metadata.oneToMany(logical), segmentArgs);
    case 'ManyToOneRelationships':
      return relationshipSegment(metadata.manyToOne(logical), segmentArgs);
    case 'ManyToManyRelationships':
      return relationshipSegment(metadata.manyToMany(logical), segmentArgs);
    default:
      return missing(segment);
  }
}

function metadataCall(d, c, route) {
  // A metadata write is an extension route (dataverse-metadata-tables.mjs, -relationships.mjs), at top level and inside a $batch;
  // a verb no route takes is the Web API's 405.
  if (c.method !== 'GET') return methodNotAllowed(c);
  return metadataRead(c, d.metadata, route);
}

async function recordCall(d, route, common) {
  const result = await d.recordHandlers.handle({
    method: common.method,
    route,
    url: common.url,
    origin: common.origin,
    version: route.version,
    prefer: common.prefer,
    headers: common.req.headers,
    body: common.body,
    user: common.user,
    caller: common.caller,
    identity: common.identity,
    requestId: common.requestId,
    bypassCustomPlugins: common.bypassCustomPlugins === true,
    bypassCustomAsync: common.bypassCustomAsync === true,
    bypassStepIds: common.bypassStepIds,
    systemParameters: common.systemParameters,
    collectionActions: d.operations?.collectionActions,
    dataverseBulkTargetType: d.observed?.dataverseBulkTargetType ?? 'required',
    dataverseHttpReader: dataverseHttpReaderContext({
      method: common.method,
      route,
      headers: common.req.headers,
      bodyBuffer: common.bodyBuffer,
    }),
  });
  return result ?? { status: 204 };
}

// A bulk message through the Web API opens the bulk span the SDK path opens (plugin-bulk.mjs, D-R3-21): one span per message
// with the table and the number of targets; the record handlers open no dispatch span under it.
function bulkCall(d, route, common) {
  let entity = null;
  try {
    entity = d.store.resolveMapping(route.set).logicalName;
  } catch {
    // An unknown set is the record handlers' own 404; the span names the set.
  }
  const targets = Array.isArray(common.body?.Targets) ? common.body.Targets.length : null;
  return messageSpan(
    d,
    {
      kind: 'bulk',
      message: route.name,
      name: `${route.name} ${entity ?? route.set}`,
      entity,
      attributes: { table: entity, entity, targets, action: route.name },
      input: () => common.body,
      output: (result) => ({ ids: result?.body?.Ids ?? null }),
    },
    () => recordCall(d, route, common),
  );
}

// Full privilege-denied text, as the security module words it for entity access (without the entity clause).
function privilegeDenied(d, user, name) {
  const id = user.systemuserid;
  const roleCount = d.principals.roles(user).length;
  const privilegeCount = d.principals.privileges(user).size;
  return new DataError(
    `Principal user (Id=${id}, type=${SYSTEMUSER_TYPE}, roleCount=${roleCount}, privilegeCount=${privilegeCount}, accessMode=${user.accessmode ?? 0}), is missing ${name} privilege (Id=${privilegeId(d.organizationId, name)}). context.Caller=${id}. Consider adding missing privilege to one of the principal (user/team) roles for the request to succeed.`,
    403,
    'PermissionDenied',
    { innerCode: '0x80040220' },
  );
}

const disabledEnvelope = (user, requestId) =>
  envelope(
    401,
    '0x80040225',
    `The specified user(Id = ${user.systemuserid}) is disabled. Consider enabling this user. Additional Details: The user is disabled in Dataverse.`,
    requestId,
  );

const INVALID_CALLER =
  'CallerId provided for impersonation is invalid. Provided CallerId is either NULL or empty string';

// An MSCRMCallerID that names no user: 404 in the legacy _error body, not the envelope.
function unknownCaller(id, requestId) {
  const text = `Entity 'systemuser' With Id = ${id} Does Not Exist`;
  return {
    status: 404,
    headers: {
      ...baseHeaders(requestId),
      'OData-Version': undefined,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: {
      _error: {
        Code: '0x80040217',
        Description: text,
        DisplayText: 'The requested record was not found.',
        ErrorCode: -2147220969,
        RedirectToEdit: false,
        SerializedEntity: '',
        SerializedException:
          'System.ServiceModel.FaultException`1[Microsoft.Xrm.Sdk.OrganizationServiceFault]: ' + text,
        Title: 'Record Is Unavailable',
      },
    },
  };
}

// The limiter's own 429 text and Retry-After: dataverseError would rewrite a 0x80072322 message to a fixed limit.
const limitedEnvelope = (error, requestId) => {
  const result = envelope(429, error.details.innerCode, error.message, requestId);
  result.headers['Retry-After'] = String(error.details.retryAfter);
  return result;
};

async function dataApi(d, c, route) {
  const { req, origin, requestId } = c;
  if (route.kind === 'unknown') return envelope(404, '', route.message, requestId);
  // An invalid single segment with a candidate may still name an operation; operationCall refuses it when none is registered.
  if (route.kind === 'invalid' && !route.candidate) {
    // An over-long key segment answers as plain text; other malformed URIs use the JSON envelope.
    if (route.message === PLAIN_INVALID_URL)
      return { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: PLAIN_INVALID_URL };
    return envelope(400, '0x80060888', route.message, requestId);
  }
  // HEAD is not a Web API verb (405, no body); the serve step maps it to GET only for the non-data routes.
  if (!METHODS.has(req.method) || req.method === 'HEAD') {
    const refused = methodNotAllowed(c);
    // On a keyed record Allow lists the record's verbs, POST twice as native does.
    if (route.kind === 'entity') refused.headers.Allow = 'POST,OPTIONS,GET,HEAD,POST';
    return refused;
  }
  const version = req.headers['odata-version'];
  if (version !== undefined && !ODATA_VERSIONS.has(String(version).trim())) {
    return envelope(
      412,
      '0x80060888',
      `The value '${version}' of the OData-Version HTTP header is invalid. Only '4.0' and '4.01' are supported as values for the OData-Version header.`,
      requestId,
    );
  }
  // A record write takes JSON (or a binary column's octet-stream); any other media type is refused before the body is read.
  const type = req.headers['content-type'];
  if (
    type !== undefined &&
    BODY_METHODS.has(req.method) &&
    (route.kind === 'entity' || route.kind === 'collection') &&
    !/json|octet-stream/i.test(type)
  ) {
    return envelope(
      415,
      '',
      `The request entity's media type '${String(type).split(';')[0].trim()}' is not supported for this resource.`,
      requestId,
    );
  }
  return authenticated(d, c, ({ user, caller, identity, bodyBuffer }) =>
    handleDataRequest(d, {
      method: c.method,
      url: c.url,
      route,
      headers: req.headers,
      bodyBuffer,
      user,
      caller,
      identity,
      prefer: c.prefer,
      origin,
      requestId,
    }),
  );
}

// The bearer check, caller resolution and impersonation for every route that acts as a caller (Web API, extension routes, SOAP).
// handle({ user, caller, identity, bodyBuffer }) runs inside the service-protection admission. An unauthenticated request throws
// the same 401 everywhere; a disabled or unknown caller gets the Dataverse envelope.
// CallerObjectId / MSCRMCallerID impersonation: { user } for the impersonated principal, { user: null } without the headers,
// { refused } with the envelope of an invalid or disabled target. A top-level request and each $batch part (a part's own
// headers control it) resolve it here.
function impersonatedUser(d, caller, headers, requestId) {
  const callerObjectId = headers.callerobjectid;
  const callerId = headers.mscrmcallerid;
  if (callerObjectId === undefined && callerId === undefined) return { user: null };
  if (!d.principals.canImpersonate(caller)) throw privilegeDenied(d, caller, 'prvActOnBehalfOfAnotherUser');
  const byObjectId = callerObjectId !== undefined;
  const value = String(byObjectId ? callerObjectId : callerId);
  if (!GUID_TEXT.test(value)) return { refused: envelope(400, '0x80048d1A', INVALID_CALLER, requestId) };
  const target = byObjectId ? d.principals.byObjectId(value) : d.principals.byId(value);
  if (!target)
    return {
      refused: byObjectId
        ? envelope(400, '0x80040203', 'Invalid argument.', requestId)
        : unknownCaller(value, requestId),
    };
  if (target.isdisabled === true) return { refused: disabledEnvelope(target, requestId) };
  return { user: d.principals.effectivePrincipal(caller, target) };
}

async function authenticated(d, c, handle) {
  const { req, origin, requestId, meta } = c;
  const verdict = d.authority.verifyBearer(req.headers.authorization, { origin, tenantId: d.tenantId });
  if (!verdict.ok) throw unauthorized(verdict);
  meta.appId = verdict.claims.appid ?? null;
  const resolved = d.principals.resolve(verdict.claims);
  if (!resolved.user) return envelope(401, '0x80072560', 'The user is not a member of the organization.', requestId);
  if (resolved.reason === 'disabled') return disabledEnvelope(resolved.user, requestId);
  const caller = resolved.user;
  meta.userId = caller.systemuserid;

  // Service protection: admitted before dispatch and released when the request ends, whatever its outcome.
  const admission = d.limits.admit(caller.systemuserid);
  if (!admission.ok) return limitedEnvelope(admission.error, requestId);
  const started = d.clock();
  try {
    // A groups claim keeps the caller's group teams current before the identity reads them.
    if (Array.isArray(verdict.claims.groups))
      await d.change(() => syncGroupMembership(d.store, caller, verdict.claims.groups));

    const impersonation = impersonatedUser(d, caller, req.headers, requestId);
    if (impersonation.refused) return impersonation.refused;
    const user = impersonation.user ?? caller;

    const { identity } = organizationPrincipalContext(d.store, user, {
      caller,
      appId: verdict.claims.appid,
      // Plug-in contexts report the caller's User-Agent (InitiatingUserAgent) and Accept-Language (AcceptLang).
      userAgent: req.headers['user-agent'] ?? null,
      acceptLanguage: req.headers['accept-language'] ?? '*',
    });
    const actorKind = verdict.claims.appid ? 'app' : 'staff';
    // The root span opened before the caller was known: it takes the resolved caller as its actor (the actorKind and
    // actorId filters match it, and the spans it starts inherit it), and the attributes keep the impersonated user.
    c.span?.setActor({ kind: actorKind, id: caller.systemuserid, name: caller.fullname ?? null }).set({
      actorKind,
      actorId: caller.systemuserid,
      ...(user !== caller ? { impersonatedUserId: user.systemuserid } : {}),
    });
    const bodyBuffer = BODY_METHODS.has(c.method) ? await readBody(req) : Buffer.alloc(0);
    // The request at full (D-R3-10): its OData query (credential-named values redacted), the headers that change the
    // answer and the body (JSON parsed when it is JSON), size-capped by the store. Nothing is read at summary.
    c.span?.setInput(() => ({
      query: c.url.searchParams,
      headers: {
        prefer: req.headers.prefer,
        'if-match': req.headers['if-match'],
        'if-none-match': req.headers['if-none-match'],
        'mscrm.bypasscustompluginexecution': req.headers['mscrm.bypasscustompluginexecution'],
        'mscrm.bypassbusinesslogicexecution': req.headers['mscrm.bypassbusinesslogicexecution'],
        callerobjectid: req.headers.callerobjectid,
        mscrmcallerid: req.headers.mscrmcallerid,
      },
      body: requestBody(req.headers['content-type'], bodyBuffer),
    }));
    // The request context names who asked (the caller) and who executes (the impersonated user) from here on.
    const context = currentRequest();
    const run = () => handle({ user, caller, identity, bodyBuffer });
    return await (context
      ? runWithRequest(
          context.with({
            initiator: { kind: actorKind, id: caller.systemuserid },
            principal: { systemUserId: user.systemuserid, callerId: caller.systemuserid },
          }),
          run,
        )
      : run());
  } finally {
    admission.release(d.clock() - started);
  }
}

// The request an extension route handler gets: the parsed route and JSON body, and the caller authenticated() resolved.
function extensionContext(c, { user, caller, identity, bodyBuffer }) {
  const route = parseDataverseRoute(c.url.pathname);
  const headers = c.req.headers;
  return {
    method: c.method,
    url: c.url,
    origin: c.origin,
    version: route?.version,
    route,
    prefer: c.prefer,
    headers,
    requestId: c.requestId,
    body: bodyOf(c.method, headers, bodyBuffer, route),
    bodyBuffer,
    user,
    caller,
    identity,
    req: c.req,
  };
}

// The JSON body of a write, parsed; a body that is not JSON is the Web API's malformed-payload error.
function bodyOf(method, headers, bodyBuffer, route, isRecordSet = () => false) {
  if (!bodyBuffer.length || !BODY_METHODS.has(method) || !/json/i.test(headers['content-type'] ?? '')) return undefined;
  try {
    // Exact parse: a decimal, money or Int64 literal a double cannot hold keeps its digits (exact-numeric.mjs).
    return parseExactJson(bodyBuffer.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const set = route?.set ?? route?.name ?? '';
    const recordWrite =
      (method === 'POST' && route?.kind === 'collection') || (method === 'PATCH' && route?.kind === 'entity');
    if (recordWrite && isRecordSet(set)) {
      const entity = method === 'POST' ? set : '';
      const failure = new DataError(
        `Error identified in Payload provided by the user for Entity :'${entity}', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : System.ArgumentException: Stream was not readable.`,
        400,
        'InvalidLookup',
        { innerCode: '0x80048d19' },
      );
      Object.defineProperty(failure, 'cause', { value: error, configurable: true });
      throw failure;
    }
    throw new DataError(
      `Error identified in Payload provided by the user for Entity :'${set}'  ---->  InnerException : Microsoft.OData.ODataException: ${error.message}`,
      400,
      'InvalidLookup',
    );
  }
}

// Answers one Web API request for a caller already authenticated. The HTTP path and $batch parts both come through here,
// and it returns a result rather than writing to the response.
function handleDataRequest(d, request) {
  const parameters = request.url.searchParams.has('tag') ? { tag: request.url.searchParams.get('tag') } : {};
  return withPluginRequestTag(d.store, parameters, () => handleTaggedDataRequest(d, request));
}
async function handleTaggedDataRequest(
  d,
  { method, url, route, headers = {}, bodyBuffer = Buffer.alloc(0), user, caller, identity, prefer, origin, requestId },
) {
  const req = { method, headers };
  const c = { req, method, url, origin, requestId, prefer, meta: {} };
  const { bypassCustomPlugins, bypassCustomAsync, bypassStepIds, systemParameters } = bypassRequestSettings(
    d,
    headers,
    caller,
  );
  const body = bodyOf(method, headers, bodyBuffer, route, (set) => entitySetNamed(d.store, set));

  const common = {
    req,
    origin,
    requestId,
    prefer,
    method,
    url,
    body,
    bodyBuffer,
    user,
    caller,
    identity,
    bypassCustomPlugins,
    bypassCustomAsync,
    bypassStepIds,
    systemParameters,
  };
  const operated = await operationCall(d, route, common);
  if (operated) return operated;
  return dispatchTaggedRoute(d, c, route, common, body);
}

function bypassRequestSettings(d, headers, caller) {
  // MSCRM.BypassCustomPluginExecution: true needs prvBypassCustomPlugins. MSCRM.BypassBusinessLogicExecution (a comma list)
  // needs prvBypassCustomBusinessLogic; CustomSync also skips the synchronous plug-in phase, as the header asks.
  const plugins = ['true', '1'].includes(
    String(headers['mscrm.bypasscustompluginexecution'] ?? '')
      .trim()
      .toLowerCase(),
  );
  const logic = String(headers['mscrm.bypassbusinesslogicexecution'] ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const holds = (privilege) =>
    d.principals.privileges(caller).has(privilege) ||
    d.principals.roles(caller).some((role) => BYPASS_ROLES.has(role.name));
  if (plugins && !holds('prvBypassCustomPlugins')) throw privilegeDenied(d, caller, 'prvBypassCustomPlugins');
  if (logic.length && !holds('prvBypassCustomBusinessLogic'))
    throw privilegeDenied(d, caller, 'prvBypassCustomBusinessLogic');
  const bypassCustomPlugins = plugins || logic.includes('customsync');
  const bypassCustomAsync = logic.includes('customasync');
  const bypassStepIds = parseBypassStepIds(d.store, headers['mscrm.bypassbusinesslogicexecutionstepids']);
  if (bypassStepIds.length && !holds('prvBypassCustomBusinessLogic'))
    throw privilegeDenied(d, caller, 'prvBypassCustomBusinessLogic');
  const systemParameters = {
    ...(Object.hasOwn(headers, 'mscrm.bypasscustompluginexecution') ? { BypassCustomPluginExecution: plugins } : {}),
    ...(Object.hasOwn(headers, 'mscrm.bypassbusinesslogicexecution')
      ? { BypassBusinessLogicExecution: headers['mscrm.bypassbusinesslogicexecution'] }
      : {}),
    ...(Object.hasOwn(headers, 'mscrm.bypassbusinesslogicexecutionstepids')
      ? { BypassBusinessLogicExecutionStepIds: headers['mscrm.bypassbusinesslogicexecutionstepids'] }
      : {}),
  };
  return { bypassCustomPlugins, bypassCustomAsync, bypassStepIds, systemParameters };
}

function metadataNotModified(etag) {
  return {
    status: 304,
    headers: {
      expires: undefined,
      ETag: etag,
      'content-type': 'text/html; charset=utf-8',
      Allow: 'OPTIONS,GET,HEAD,POST',
    },
  };
}

function dispatchMetadataRoute(d, c, route, { method, origin, url, prefer }) {
  if (route.kind === 'service') {
    // Native omits Expires on the service document and $metadata (see baseHeaders).
    const etag = d.metadata.etag();
    if (method === 'GET' && c.req.headers['if-none-match'] === etag) return metadataNotModified(etag);
    return method === 'GET'
      ? {
          status: 200,
          headers: { expires: undefined, ETag: etag },
          body: d.metadata.serviceDocument(origin, route.version),
        }
      : methodNotAllowed(c);
  }
  if (method !== 'GET') return methodNotAllowed(c);
  const etag = d.metadata.etag();
  if (c.req.headers['if-none-match'] === etag) return metadataNotModified(etag);
  return {
    status: 200,
    headers: { 'content-type': 'application/xml', expires: undefined, ETag: etag },
    body: d.metadata.csdl(origin, {
      webApi: true,
      annotations: url.searchParams.get('annotations') === 'true' || prefer.annotations === '*',
    }),
  };
}

// Exported for in-process callers that already resolved the caller (the code-app bridge, organization-host.mjs).
export function dispatchTaggedRoute(d, c, route, common, body) {
  const { method, origin, url, prefer } = c;
  switch (route.kind) {
    case 'service':
    case 'metadata':
      return dispatchMetadataRoute(d, c, route, { method, origin, url, prefer });
    case 'batch':
      return batchCall(d, c, common);
    case 'function':
      if (method === 'POST' && Object.hasOwn(SHARE_ACTIONS, route.name))
        return messageSpan(d, { kind: 'action', message: route.name, input: () => ({ body }) }, () =>
          shareAction(d, c, route, common),
        );
      return unboundFunction(d, { ...c, origin, version: route.version }, route, common);
    case 'boundFunction':
      return boundFunction(d, { ...c, origin, version: route.version }, route, common);
    // Parentheses-less bound calls parse as boundAction; the two router-owned functions accept both spellings.
    case 'boundAction':
      if (ROUTER_BOUND.has(route.name))
        return boundFunction(d, { ...c, origin, version: route.version }, route, common);
      if (BULK_ACTIONS.includes(route.name) && route.key == null) return bulkCall(d, route, common);
      return recordCall(d, route, common);
    case 'metadataEntity':
      return metadataCall(d, c, route);
    default:
      return recordCall(d, route, common);
  }
}

// Extension operations (dataverse-operations.mjs) answer before the built-in functions and actions. Returns null on a miss so
// the built-ins run. A name registered under another verb, binding or entity is a 404, as a wrong verb is for built-ins.
const entitySetNamed = (store, name) =>
  Object.values(store.state.mappings ?? {}).some((mapping) => mapping?.entitySet === name) ||
  store.virtualTable?.(name)?.mapping?.entitySet === name;

export async function operationCall(d, route, common) {
  const ops = d.operations;
  // A bound operation written without the Microsoft.Dynamics.CRM. prefix parses as a property of the entity row.
  if ((route.kind === 'property' || route.kind === 'member') && ops.has(route.segment)) {
    return envelope(400, '', 'Request message has unresolved parameters', common.requestId);
  }
  const kind = common.method === 'GET' ? 'function' : 'action';
  // One segment that names a registered unbound operation (route.candidate) is that operation before it is read as a set.
  // A wrong verb there falls through to the set, which may be a real entity; a registered bound name does not.
  if (route.candidate && route.kind !== 'function' && ops.has(route.candidate.name)) {
    const operated = candidateOperation(d, route, common, kind);
    if (operated) return operated;
  }
  // A key predicate with a parameter alias is refused when the segment names no operation (the router defers it, see dataverse-odata).
  if (route.kind === 'invalid' && route.candidate) return envelope(400, '0x80060888', route.message, common.requestId);
  if (!['function', 'boundFunction', 'boundAction'].includes(route.kind) || !ops.has(route.name)) return null;
  // The name is registered, so a bound route the operation cannot serve (unknown set, alternate key) is a 404, not a built-in.
  const unroutable = () => notFound({ url: common.url, requestId: common.requestId });
  const resolved = resolveOperationBinding(d, route, unroutable);
  if (resolved.response) return resolved.response;
  const { binding, entity } = resolved;
  const op = ops.find({ name: route.name, kind, binding, entity });
  if (!op) return notFound({ url: common.url, requestId: common.requestId });
  const target = operationTarget(d, op, resolved, common.identity);
  return runOperation(d, op, route, route.params, common, target);
}

function candidateOperation(d, route, common, kind) {
  const op = d.operations.find({ name: route.candidate.name, kind, binding: 'unbound' });
  if (op) return runOperation(d, op, route, route.candidate.params, common, undefined);
  // A wrong verb on a registered name falls to the set only when an entity set has that name; otherwise there is no route (native: 404, no code).
  return entitySetNamed(d.store, route.candidate.name) ? null : notFound(common);
}

function operationTarget(d, op, { binding, entity, id, mapping, keyAttributes }, identity) {
  if (binding === 'entity') {
    // The platform loads a bound operation's target without a Retrieve pipeline (recorded native customApi).
    const row = d.store.get(entity, id, identity, { skipPluginRead: true });
    // An entity-bound custom action receives a Target reference even if no record exists.
    // The store read still enforces access to any existing row, and execution privileges are checked on invocation.
    if (!row && !op.acceptsTargetReference)
      throw new DataError(`${entity} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id });
    return { mapping, id, row, ...(keyAttributes ? { keyAttributes } : {}) };
  }
  if (binding === 'collection') return { mapping };
}

function resolveOperationBinding(d, route, unroutable) {
  let binding = 'unbound';
  let entity;
  let mapping;
  let id;
  let keyAttributes;
  if (route.kind === 'function') return { binding, entity, mapping, id, keyAttributes };
  try {
    mapping = d.store.resolveMapping(route.set);
  } catch {
    return { response: unroutable() };
  }
  entity = mapping.logicalName;
  if (route.key == null) binding = 'collection';
  else {
    // A row addressed by an alternate key binds by its id and keeps the key for the Target (recorded native
    // webApiNamed: a bound custom API by alternate key answers 200 with Target.KeyAttributes).
    const key = parseKey(route.key);
    id = key?.id;
    if (!id && key?.alternate) {
      let keyed;
      try {
        keyed = d.store.findByKey(mapping, route.key);
      } catch {
        keyed = null; // an undeclared key names no row
      }
      id = keyed?.[mapping.idColumn];
      keyAttributes = id ? key.alternate : undefined;
    }
    if (!id) return { response: unroutable() };
    binding = 'entity';
  }
  return { binding, entity, mapping, id, keyAttributes };
}

// Calls the operation's handle(ctx) and shapes its result: object bodies are JSON, Buffers go out as they are.
async function runOperation(d, op, route, paramsText, common, target) {
  const headers = Object.fromEntries(
    Object.entries(common.req.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const call = {
    method: common.method,
    route,
    url: common.url,
    origin: common.origin,
    version: route.version,
    prefer: common.prefer,
    headers,
    body: common.body,
    bodyBuffer: common.bodyBuffer,
    dataverseHttpReader: dataverseHttpReaderContext({
      method: common.method,
      route,
      headers,
      bodyBuffer: common.bodyBuffer,
    }),
    params: common.functionParameters ?? parseFunctionParameters(paramsText, common.url.searchParams),
    user: common.user,
    caller: common.caller,
    identity: common.identity,
    requestId: common.requestId,
    target,
    bypassCustomPlugins: common.bypassCustomPlugins === true,
    bypassCustomAsync: common.bypassCustomAsync === true,
    bypassStepIds: common.bypassStepIds,
    systemParameters: common.systemParameters,
    api: d.api,
  };
  // A Prefer: respond-async call to a custom API is answered 202 here and runs later; otherwise the operation runs now.
  const result = await messageSpan(
    d,
    {
      kind: op.kind === 'action' ? 'action' : 'function',
      message: op.name,
      entity: target?.mapping?.logicalName ?? null,
      recordId: target?.id ?? null,
      attributes: { binding: op.binding },
      input: () => ({ parameters: call.params, body: call.body }),
    },
    async () => (await runInBackground(d.api, call, op)) ?? (await op.handle(call)),
  );
  if (!result) return { status: 204 };
  const jsonBody = result.body !== null && typeof result.body === 'object' && !Buffer.isBuffer(result.body);
  // Native operation responses are application/json; odata.metadata=minimal with no charset.
  return jsonBody ? { ...result, headers: { 'content-type': JSON_CONTENT_TYPE, ...result.headers } } : result;
}

// $batch: parts run in process under the caller verified for the batch; a changeset rolls back on failure (runAtomic).
async function batchCall(d, c, common) {
  if (c.method !== 'POST') return methodNotAllowed(c);
  const parsed = parseBatch(c.req.headers['content-type'], common.bodyBuffer);
  const runPart = async ({ method, url, headers, body }) => {
    const target = new URL(url);
    const route = parseDataverseRoute(target.pathname);
    if (!route || route.kind === 'unknown')
      return envelope(
        404,
        '',
        `No HTTP resource was found that matches the request URI '${target.href}'.`,
        c.requestId,
      );
    if (route.kind === 'invalid' && !route.candidate) throw new DataError(route.message, 400, 'InvalidRequest');
    if (route.kind === 'discovery' || route.kind === 'soap' || route.kind === 'batch') {
      return envelope(400, '', `The request URI '${target.href}' is not supported inside a batch.`, c.requestId);
    }
    if (!METHODS.has(method))
      return envelope(405, '', `The requested resource does not support http method '${method}'.`, c.requestId);
    if (
      parsed.json &&
      body !== undefined &&
      !headers['content-type'] &&
      BODY_METHODS.has(method) &&
      entitySetNamed(d.store, route.set)
    ) {
      const entity = method === 'POST' ? (route.set ?? '') : '';
      throw new DataError(
        `Error identified in Payload provided by the user for Entity :'${entity}', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : Microsoft.OData.ODataContentTypeException: A missing or empty content type header was found when trying to read a message. The content type header is required.`,
        400,
        'InvalidLookup',
        { innerCode: '0x80048d19' },
      );
    }
    // A part's own CallerObjectId / MSCRMCallerID impersonates for that part; without them the batch's principal acts.
    const partHeaders = { authorization: c.req.headers.authorization, ...headers };
    const impersonation = impersonatedUser(d, common.caller, partHeaders, c.requestId);
    if (impersonation.refused) return impersonation.refused;
    const user = impersonation.user ?? common.user;
    const identity = impersonation.user
      ? organizationPrincipalContext(d.store, user, {
          caller: common.caller,
          appId: common.identity?.dataverse?.appId,
          userAgent: common.identity?.dataverse?.userAgent,
          acceptLanguage: common.identity?.dataverse?.acceptLanguage,
        }).identity
      : common.identity;
    // Extension routes (metadata writes and the other api.addRoute writes) answer inside a batch as they do at top level. In a
    // changeset they run in its transaction, so a metadata change rolls back with the changeset.
    const extension = (d.routes ?? []).find((entry) => !entry.anonymous && entry.match(target.pathname, method));
    if (extension) {
      return extension.handler(
        extensionContext(
          {
            method,
            url: target,
            origin: c.origin,
            prefer: parsePrefer(headers?.prefer),
            requestId: c.requestId,
            req: { method, headers: partHeaders },
          },
          { user, caller: common.caller, identity, bodyBuffer: Buffer.from(body ?? '', 'utf8') },
        ),
      );
    }
    return handleDataRequest(d, {
      method,
      url: target,
      route,
      headers: partHeaders,
      bodyBuffer: Buffer.from(body ?? '', 'utf8'),
      user,
      caller: common.caller,
      identity,
      prefer: parsePrefer(headers?.prefer),
      origin: c.origin,
      requestId: c.requestId,
    });
  };
  // A part fails with the same envelope as a top-level response, and its body is serialized here: executeBatch
  // would otherwise JSON.stringify it without the annotation ordering or exact numerics.
  const dispatch = async (part) => {
    let result;
    let failure = null;
    try {
      result = await runPart(part);
    } catch (error) {
      failure = { code: error?.code ?? error?.name, message: error?.message };
      result = dataverseError(error, {
        prefer: parsePrefer(part.headers?.prefer),
        requestId: c.requestId,
        origin: c.origin,
        tenantId: d.tenantId,
        logical: error?.details?.logical,
        method: part.method,
        errorStacks: d.observed?.dataverseErrorStacks,
        errorTemplates: d.errorTemplates,
        attributeErrorContext: dataverseAttributeErrorContext(error, d.observed, d.store),
      });
      // Native answers a route-resolution failure inside a batch without REQ_ID (only Content-Type and OData-Version are left).
      if (error?.details?.route && result.headers) delete result.headers.REQ_ID;
      // A part's engine error carries its request id once: the part serialiser expects a string, not the top-level pair.
      else if (Array.isArray(result.headers?.REQ_ID)) result.headers.REQ_ID = c.requestId;
    }
    result = dataverseJsonResponse(
      encodeDataverseText(parseDataverseRoute(new URL(part.url).pathname), result),
      part.headers?.accept,
    );
    const body = result.body ?? undefined;
    // The part's error for its span (D-R3-8), read before the body becomes text; the part writer ignores the member.
    if (result.status >= 400) failure ??= answeredError(result);
    return {
      ...result,
      body:
        body === undefined || typeof body === 'string' || Buffer.isBuffer(body)
          ? body
          : dataverseJson(body, result.headers?.['Content-Type'] ?? result.headers?.['content-type']),
      ...(failure ? { failure } : {}),
    };
  };
  // A changeset's contexts start with the batch's transaction facts (native batch: IsODataTransaction and count).
  dispatch.transaction = (fn, { requests } = {}) =>
    runAtomic(d.api, () => {
      d.store.pluginODataChangeset = { requestCount: requests };
      return fn();
    });
  const continueOnError = common.prefer.continueOnError;
  const traces = tracesOf(d);
  const root = traces?.enabled ? traces.current() : null;
  // ponytail: the whole batch takes one slot in the server's change queue, so no other write lands while a changeset runs.
  // Ceiling: a long batch holds writers back; split the batch if that matters.
  const result = await d.change(() =>
    runOwned(() =>
      executeBatch(parsed, {
        dispatch,
        requestId: c.requestId,
        origin: c.origin,
        base: new URL('./', c.url).href,
        continueOnError,
        traces: root ? traces : null,
      }),
    ),
  );
  // A failed batch names its failing part's error on the listener root (D-R3-4).
  if (root && result.status >= 400) recordHttpError(root, result.status, result.failure ?? {});
  const applied = preferenceApplied(common.prefer);
  return applied ? { ...result, headers: { ...result.headers, 'Preference-Applied': applied } } : result;
}

async function route(d, c) {
  const path = c.url.pathname;
  // Managed identity endpoints (the server's hook) answer GET requests before any route, discovery or data path.
  if (c.method === 'GET' && d.managedIdentity) {
    const identityReply = d.managedIdentity({
      method: c.req.method,
      pathname: path,
      searchParams: c.url.searchParams,
      headers: c.req.headers,
    });
    if (identityReply) {
      c.meta.kind = 'managedIdentity';
      return asJson(identityReply);
    }
  }
  // An anonymous extension route (api.addRoute with { anonymous: true }) answers without a bearer; every other route keeps the check.
  const anonymous = (d.routes ?? []).find((entry) => entry.anonymous && entry.match(path, c.method));
  if (anonymous) {
    c.meta.kind = 'extension';
    return anonymous.handler({ ...c, user: null });
  }
  const sts = await stsRoute(d, c);
  if (sts) {
    c.meta.kind = 'sts';
    return sts;
  }
  // A malformed Prefer is answered before any routing, as Dataverse does for every Web API request.
  if (c.prefer.malformed) return preferMalformedResponse(c.prefer.malformed);
  // Extension routes (api.addRoute) answer before discovery, SOAP and the Web API, after the bearer check; the first match wins.
  const extension = (d.routes ?? []).find((entry) => entry.match(path, c.method));
  if (extension) {
    c.meta.kind = 'extension';
    return authenticated(d, c, (caller) => extension.handler(extensionContext(c, caller)));
  }
  if (path === '/api/discovery/v2.0' || path === '/api/discovery/v2.0/') {
    c.meta.kind = 'discovery';
    return discoveryService(c);
  }
  if (DISCOVERY_ROUTE.test(path)) {
    c.meta.kind = 'discovery';
    return discoveryCall(d, c);
  }
  if (SOAP_ROUTE.test(path)) {
    c.meta.kind = 'soap';
    return soapCall(d, c);
  }
  const parsed = parseDataverseRoute(path);
  if (!parsed) {
    const parts = path.split('/').filter(Boolean);
    throw new DataError(
      `Resource not found for the segment '${parts[3] ?? parts.at(-1) ?? ''}'.`,
      404,
      'UnknownEntity',
      { segment: parts[3] ?? parts.at(-1) ?? '' },
    );
  }
  return dataApi(d, c, parsed);
}

// One solution metadata epoch per request (api.readMetadata forwards these options to the overlay's withReadEpoch):
// per-column field security and record checks resolve the overlay once. A resolution is reused only outside store
// transactions or inside an unmodified read, and expires at every commit.
const requestMetadata = (d, fn) =>
  d.api?.readMetadata && d.store
    ? d.api.readMetadata(fn, {
        valid: () => !d.store.inTransaction() || d.store.isUnmodifiedRead(),
        revision: () => d.store.revision,
      })
    : fn();
const DATA_PLANE = /^\/api\/data\/v\d+(?:\.\d+)*(?:\/|$)/i;

function endHttpSpan(span, status, failure, meta) {
  let error;
  if (status === 499) error = failure ?? CLIENT_CLOSED;
  else if (status >= 400) error = failure ?? undefined;
  return span?.end({
    status: statusFromHttp(status),
    error,
    attributes: { statusCode: status, kind: meta.kind, appId: meta.appId, grant: meta.grant },
  });
}

function incrementDataverseRequestCounters(d, c, meta, res) {
  const counters = d.store?.counters;
  if (!counters) return;
  const pathname = c.url?.pathname ?? '';
  if (meta.kind !== 'data' || !DATA_PLANE.test(pathname) || /\/\$metadata$/i.test(pathname))
    return counters.increment('dataverseRequests.other');
  counters.increment('dataverseRequests');
  if (res.statusCode >= 400) counters.increment('dataverseRequests.failed');
}

function replyOrDrop(reply, result, res, log, requestId, errorOptions) {
  try {
    reply(result);
  } catch (error) {
    log('dataverse response failed', { requestId: requestId(), message: error?.message });
    try {
      reply(dataverseError(error, errorOptions()));
    } catch {
      res.destroy();
    }
  }
}

export function createDataverseHandler(deps) {
  const limits = deps.limits ?? createServiceProtection({ ...deps.settings?.serviceProtection, clock: deps.clock });
  const d = {
    ...deps,
    change: deps.change ?? ((fn) => fn()),
    limits,
    requests: deps.requests ?? [],
    hostNames: allowedHostNames(deps.host ?? '127.0.0.1'),
  };
  const log = deps.log ?? (() => {});
  // Every response write sits inside serve's try; a header that cannot be sent (for example a non-Latin-1 OData-EntityId)
  // becomes a Dataverse error envelope, and only if that write fails too does the connection drop.
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const serve = async (req, res) => {
    const requestId = randomUUID();
    const started = d.clock();
    const clientRequestId = req.headers['x-ms-client-request-id'];
    const proxied = acceptProxyForm(req);
    const origin = originOf(req, d.host, proxied);
    const meta = { appId: null, userId: null, grant: null, kind: 'data' };
    const prefer = parsePrefer(req.headers.prefer);
    // The http span of this handler (docs/design/tracing.md). On its own listener it is a root whose parent comes from the
    // loopback trace headers only; called in process (the model-driven Xrm.WebApi transport) it nests under the caller's span.
    // A root (not nested in process) is explicitly anonymous with no session until authentication names its caller
    // (setActor), so a header-named parent never lends it another caller's actor or session.
    // At level off nothing below reads a header for tracing (D-R3-13): the span is null and every use is `span?.`.
    const traces = tracesOf(d);
    const tracing = traces?.enabled === true;
    const inbound = tracing ? traces.fromHeaders(req.headers) : null;
    const nested = inbound && !inbound.traceId && !inbound.parentSpanId && traces.current();
    const pathname = tracing ? String(req.url ?? '/').split('?')[0] : null;
    const contentLength = tracing ? Number(req.headers['content-length']) : Number.NaN;
    const span = tracing
      ? traces.start({
          kind: 'http',
          name: `${req.method} ${pathname}`,
          module: 'dataverse',
          operation: req.method,
          // The organization service (SOAP) is its own origin host (D-R3-3); everything else here is the Web API listener.
          origin: { host: SOAP_ROUTE.test(pathname) ? 'soap' : 'dataverse-api', portal: null, preset: null },
          attributes: {
            requestId,
            ...(typeof clientRequestId === 'string' ? { clientRequestId } : {}),
            contentType: req.headers['content-type'],
            contentLength: Number.isFinite(contentLength) ? contentLength : undefined,
          },
          ...(nested ? { links: inbound.links } : { ...ANONYMOUS_ROOT, ...inbound }),
        })
      : null;
    // Every traced response names its trace (an overflow handle of a full trace names the trace only).
    setTraceHeaders(res, span);
    const c = {
      req,
      url: null,
      origin,
      proxied,
      requestId,
      meta,
      prefer,
      method: req.method === 'HEAD' ? 'GET' : req.method,
      span,
    };
    let failure = null;
    // Ends on finish, or on a close before it (an aborted request or a destroyed in-process response, 499); idempotent.
    // A response the client closed before it completed (499) names that as its error.
    const endSpan = (status) => endHttpSpan(span, status, failure, meta);
    res.on('finish', () => endSpan(res.statusCode));
    res.on('close', () => endSpan(res.writableFinished ? res.statusCode : 499));
    // Dashboard counters (runtime-counters.mjs): dataverseRequests and dataverseRequests.failed count data-plane Web API
    // requests (/api/data/v*, not $metadata); token, discovery, metadata document, SOAP and every other request on this
    // listener count as dataverseRequests.other. TDS has its own listener and is not counted.
    res.on('finish', () => incrementDataverseRequestCounters(d, c, meta, res));
    res.on('finish', () =>
      remember(d.requests, {
        at: started,
        method: req.method,
        path: c.url?.pathname ?? '',
        status: res.statusCode,
        ms: d.clock() - started,
        appId: meta.appId,
        userId: meta.userId,
        grant: meta.grant,
        kind: meta.kind,
        // The request's trace (D-M-4); null at trace level off.
        traceId: span?.traceId ?? null,
        spanId: span?.spanId ?? null,
      }),
    );
    const reply = (result) =>
      send(
        res,
        dataverseJsonResponse(
          encodeDataverseText(c.url ? parseDataverseRoute(c.url.pathname) : null, result),
          req.headers.accept,
        ),
        requestId,
        clientRequestId,
        { cors: wantsCors(req, origin) && !noCors(c), gzip: acceptsGzip(req) },
      );
    let result;
    try {
      if (req.headers.host !== undefined && !hostAllowed(req.headers.host, d.hostNames)) {
        result = {
          status: 403,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: 'Forbidden - Host name is not served by this simulator.',
        };
      } else if (String(req.url ?? '').length > MAX_URL_LENGTH) {
        result = envelope(400, '0x80060888', 'Invalid URI: The Uri string is too long.', requestId);
      } else {
        c.url = new URL(req.url ?? '/', origin);
        // A CORS preflight (Origin + Access-Control-Request-Method) and an anonymous OPTIONS answer 204. An authenticated
        // OPTIONS that is not a preflight is a 405 from the route, as Dataverse refuses it.
        const preflight =
          req.headers.origin !== undefined && req.headers['access-control-request-method'] !== undefined;
        if (req.method === 'OPTIONS' && (preflight || req.headers.authorization === undefined)) {
          meta.kind = 'options';
          result = { status: 204 };
        } else {
          // One request context per call: x-ms-correlation-request-id (when it is a plain token) or the request id correlates
          // the committed events, jobs and web hooks this request causes.
          const context = createRequestContext({
            organization: d.api ? { organizationId: d.organizationId, clock: d.clock, ids: d.api.ids } : null,
            correlationId: req.headers['x-ms-correlation-request-id'] ?? requestId,
            requestId,
            traceId: span?.traceId ?? null,
            spanId: span?.spanId ?? null,
          });
          const routed = () => runWithRequest(context, () => requestMetadata(d, () => route(d, c)));
          result = await (span ? traces.run(span, routed) : routed());
        }
      }
    } catch (error) {
      failure = error;
      result = dataverseError(error, {
        prefer,
        requestId,
        origin,
        tenantId: d.tenantId,
        logical: error?.details?.logical,
        method: c.method,
        errorStacks: d.observed?.dataverseErrorStacks,
        errorTemplates: d.errorTemplates,
        attributeErrorContext: dataverseAttributeErrorContext(error, d.observed, d.store),
      });
      log('dataverse request failed', {
        requestId,
        path: c.url?.pathname,
        status: result.status,
        message: error?.message,
      });
    }
    // A handler that answered its own error names it on the root (D-R3-4); a thrown one is the root's error at end.
    if (span && !failure && result.status >= 400) {
      const named = answeredError(result);
      if (named) recordHttpError(span, result.status, named);
    }
    // Every response for an authenticated caller carries the remaining service-protection headers; none reach unauthenticated ones.
    const withLimits = meta.userId
      ? { ...result, headers: { ...result.headers, ...d.limits.headers(meta.userId) } }
      : result;
    replyOrDrop(
      reply,
      withLimits,
      res,
      log,
      () => requestId,
      () => ({
        prefer,
        requestId,
        origin,
        tenantId: d.tenantId,
        method: c.method,
        errorStacks: d.observed?.dataverseErrorStacks,
        errorTemplates: d.errorTemplates,
      }),
    );
  };
  // serve never rejects here: whatever escapes it still gets an answer or a dropped connection.
  return function handle(req, res) {
    return serve(req, res).catch((error) => {
      try {
        if (res.headersSent) res.destroy();
        else send(res, dataverseError(error, {}), undefined);
      } catch {
        res.destroy();
      }
    });
  };
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

// macOS and Linux let only an administrator open a port below 1024 on a loopback address. Port 80 is configured for
// ServiceClient, which reaches any port through http_proxy.
function explainPrivilegedPort(error, host) {
  if (error.code === 'EACCES' && process.platform !== 'win32' && error.port < 1024)
    error.message +=
      `. Port ${error.port} needs administrator rights on this computer: set another dataverse.port and start the ` +
      `ServiceClient application with http_proxy=http://${host}:<that port>.`;
  return error;
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

export async function startDataverseApi({
  store,
  change = (fn) => fn(),
  settings,
  host = '127.0.0.1',
  schema = () => null,
  metadataFields = () => undefined,
  observed = null,
  errorTemplates = null,
  clock = systemClock,
  tls = null,
  records = null,
  log = null,
  extensions = EXTENSIONS,
  managedIdentity = null,
  organization: suppliedOrganization = null,
  beforeListen,
  traces = null,
}) {
  const ownsOrganization = !suppliedOrganization;
  const organization =
    suppliedOrganization ??
    (await createOrganizationRuntime({
      store,
      settings,
      change,
      schema,
      metadataFields,
      clock,
      records,
      log: log ?? undefined,
      extensions,
    }));
  ({ store, settings, change, clock } = organization);
  const {
    api,
    principals,
    metadata,
    changes,
    routes,
    limits,
    tenantId,
    organizationId,
    environmentId,
    registry: operations,
    records: recordHandlers,
  } = organization;
  metadataFields = api.metadataFields;
  // A supplied organization (the runtime hosts) carries the runtime log; token refusals and listener events go there.
  log ??= api.log ?? (() => {});
  const servers = [];
  let tds, closing;
  const close = () =>
    (closing ??= (async () => {
      const results = await Promise.allSettled([
        Promise.resolve().then(() => tds?.close()),
        ...servers.map(closeServer),
      ]);
      if (ownsOrganization) await organization?.close();
      const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (failures.length) throw new AggregateError(failures, 'Dataverse transport cleanup failed.');
    })());
  try {
    const authority = createAuthority({
      tenantId,
      applications: () => store.state.dataverse?.applications ?? [],
      federatedIssuers: () => store.state.dataverse?.federatedIssuers ?? settings.federatedIssuers,
      users: {
        byObjectId: principals.byObjectId,
        byDomainName: principals.byDomainName,
        list: () => store.tableRows('systemuser'),
        verifyPassword: (row, password) => {
          const record = store.state.dataverse?.passwords?.[row.systemuserid];
          return typeof password === 'string' && Boolean(record) && verifySecret(password, record);
        },
      },
      clock,
      onUnknownClient: ({ clientId, grant }) =>
        log('dataverse token refused: unknown application', {
          clientId,
          grant,
          hint: 'No application registration has this client id. Registrations made in /_sim/ in dry run are kept in memory and end with a restart; declare it in dataverse.applications or register it again.',
        }),
    });

    const requests = [];
    const handle = createDataverseHandler({
      store,
      observed,
      errorTemplates,
      change,
      settings,
      operations,
      routes,
      api,
      authority,
      principals,
      metadata,
      recordHandlers,
      changes,
      tenantId,
      organizationId,
      environmentId,
      host,
      clock,
      log,
      requests,
      managedIdentity,
      limits,
      traces,
    });

    await beforeListen?.(organization);
    const httpServer = keepIdleConnections(http.createServer({ maxHeaderSize: MAX_HEADER_SIZE }, handle));
    servers.push(httpServer);
    await listen(httpServer, settings.port ?? 0, host).catch((error) => {
      throw explainPrivilegedPort(error, host);
    });
    const origin = listenerOrigin('http', host, httpServer.address().port);
    let tlsOrigin = null;
    if (tls) {
      const httpsServer = keepIdleConnections(https.createServer({ ...tls, maxHeaderSize: MAX_HEADER_SIZE }, handle));
      servers.push(httpsServer);
      await listen(httpsServer, settings.tlsPort ?? 0, host);
      tlsOrigin = listenerOrigin('https', host, httpsServer.address().port);
    }
    // On by default (Enable TDS endpoint); port 0 is ephemeral. Started last: the STS URL needs the HTTPS origin.
    // Listens even when disabled: the endpoint then refuses every login (tds.enabled false).
    const tdsSettings = settings.tds ?? { enabled: true, port: 0 };
    tds = await startDataverseTds({
      store,
      authority,
      principals,
      records: recordHandlers,
      limits,
      metadataFields,
      clock,
      origin,
      tlsOrigin,
      tenantId,
      version: settings.version,
      tls,
      host,
      port: tdsSettings.port,
      enabled: tdsSettings.enabled,
      traces: traces ?? store.traces,
      fieldSecurity: () => api.fieldSecurity ?? null,
    });
    api.tdsPort = tds?.port ?? null;

    return {
      origin,
      tlsOrigin,
      authority: `${origin}/${tenantId}`,
      tenantId,
      organizationId,
      tdsPort: api.tdsPort,
      servers,
      // Re-seeds the registrations and security rows after a store reset. Runs store transactions only, never `change`,
      // so it can be called from inside the server's change queue (its /reset handler does).
      organization,
      reseed: organization.reseed,
      requests: () => requests.map((entry) => ({ ...entry })),
      issueManagedIdentityToken: authority.issueManagedIdentityToken,
      // Code apps (code-apps-http.mjs authorityTokenIssuer) mint staff tokens for this origin through the same authority.
      issueAccessToken: authority.issueAccessToken,
      // Called by the local administration shell while it owns the host's change
      // queue. Reuse the record pipeline without entering that queue a second time.
      writeLocalRecord: createModelDrivenRecordService({
        organization,
        store,
        records: recordHandlers,
        origin: () => origin,
        principal: () => principals.byId(uuidV5(organizationId, 'systemuser:SYSTEM')),
        run: (fn) => runOwned(() => runAtomic(api, fn)),
      }),
      close,
      handle,
    };
  } catch (error) {
    await close().catch((error_) => log('transport-cleanup', error_));
    throw error;
  }
}
