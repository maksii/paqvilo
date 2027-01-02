import { readRawBody } from './http-body.mjs';
import { keepIdleConnections } from './idle-connections.mjs';
import { tokenTimeHeaders } from './authority-time.mjs';
import { dateResponses } from './server-clock.mjs';
import { entryMessageActive, recordSharingChange, runEntryMessage } from './plugin-platform-messages.mjs';
import { retrievePrincipalAccess } from './dataverse-principal-access.mjs';
import { unsimulatedOperation } from './dataverse-unsimulated-operations.mjs';
import { reportOperationGap } from './dataverse-operation-gaps.mjs';
import { dataverseHttpReaderContext } from './dataverse-scalar-reader.mjs';
import { parseEntityReference } from './entity-reference.mjs';
import { entitySetMapping, entitySetOwner } from './dataverse-values.mjs';
import { untrackedValues } from './state-tracking.mjs';
import { dataverseAttributeErrorContext } from './dataverse-attribute-context.mjs';
import { assertQueryNames } from './dataverse-query-names.mjs';
import { assertBesideStoredQuery, assertMetadataOptions } from './dataverse-route-options.mjs';
import {
  assertAliasValues,
  assertNoQueryFunction,
  assertOperationParameters,
  operationContext,
  platformSignature,
  segmentNotFound,
} from './dataverse-operation-signatures.mjs';
import { assertFunctionReferences, referenceLink } from './dataverse-function-references.mjs';
import { isIntermediateAttributeType } from './dataverse-metadata-shape.mjs';
import {
  currentMetadataDocument,
  documentLinkedNavigations,
  documentLinkedCollections,
  documentNavigationOrder,
  documentRowOperations,
  documentTypeLayout,
  documentPropertyOrder,
  importedServiceDocument,
} from './dataverse-metadata-document.mjs';
// Dataverse HTTP listeners: STS, discovery, SOAP and the Web API router.
// Table rows are delegated to dataverse-records.mjs; metadata to dataverse-metadata.mjs.
// Order in the router: managed identity, STS, Prefer, extension routes (bearer first), discovery, SOAP, then the Web API.
import http from './node-builtins.mjs';
import {
  metadataPath,
  metadataPropertyAnswer,
  missingChoice,
  assertMetadataKey,
  missingMember,
  missingRelationship,
  missingTable,
  propertyOptionScope,
  unknownSegment,
} from './dataverse-metadata-paths.mjs';
import { managedPropertyOf } from './dataverse-managed-properties.mjs';
import { assertDefinitionRead, readDefinitions } from './dataverse-definition-privileges.mjs';
import { createDefinitionReads } from './dataverse-definition-reads.mjs';
import { createReadCache, writtenAnswer } from './dataverse-read-cache.mjs';
import { createReadWorkers } from './dataverse-read-workers.mjs';
import { encodeDataverseText } from './dataverse-text-value.mjs';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { ownsChange, runOwned, runAtomic } from './dataverse-transaction-context.mjs';
import { createRequestContext, currentRequest, fromPage, runWithRequest } from './request-context.mjs';
export { runAtomic } from './dataverse-transaction-context.mjs';
import { createOrganizationRuntime } from './dataverse-organization.mjs';
import { createDataverseNames } from './dataverse-names.mjs';
import { dataverseNameFindings, openedOrigins } from './dataverse-settings.mjs';
import { publishKeys } from './dataverse-trusted-keys.mjs';
import { stampMs, systemClock } from './runtime-clock.mjs';
import { createModelDrivenRecordService } from './dataverse-model-driven.mjs';
import { organizationPrincipalContext } from './dataverse-principal-context.mjs';
import { charsetPayload, encodeContent, webApiCharset, webApiCoding } from './http-content-encoding.mjs';
import { DataError } from './data-error.mjs';
import { bypassStepIds as parseBypassStepIds } from './plugin-bypass.mjs';
import { withPluginRequestTag } from './plugin-request-tag.mjs';
import { FLOW_SERVICE_AUDIENCES, bearerRefusalReason, createAuthority, verifySecret } from './dataverse-auth.mjs';
import { companionApplications } from './companion-credentials.mjs';
import { executeBatch, parseBatch, refusedBatchType } from './dataverse-batch.mjs';
import { batchRequests, batchTarget, createRequestLog, requestQuery, storesValues } from './dataverse-request-log.mjs';
import {
  disabledUserText,
  grantAccess,
  modifyAccess,
  parseAccessMask,
  privilegeId,
  revokeAccess,
  syncGroupMembership,
  uuidV5,
} from './dataverse-security.mjs';
import {
  httpMetadata,
  metadataNavigationNames,
  metadataProperty,
  metadataPropertyNames,
  metadataPropertyType,
  metadataTypeLayout,
  objectTypeCode as typeCodeOf,
} from './dataverse-metadata.mjs';
import { EXTENSIONS } from './dataverse-extensions.mjs';
import { runInBackground } from './dataverse-async.mjs';
import { AUDIT_ACTION, writeAudit } from './dataverse-audit.mjs';
import { createServiceProtection } from './dataverse-limits.mjs';
import { createDataverseFaults } from './dataverse-faults.mjs';
import { createDiscovery } from './dataverse-discovery.mjs';
import { GRAPH_PATH, graphAnswer } from './dataverse-graph.mjs';
import { handleSoap } from './dataverse-soap.mjs';
import {
  annotationMatcher,
  BULK_ACTIONS,
  JSON_CONTENT_TYPE,
  baseHeaders,
  contextUrl,
  dataverseError,
  parseDataverseRoute,
  parseFunctionParameters,
  parseKey,
  METADATA_SETS,
  pageSizeError,
  parsePrefer,
  preferMalformedResponse,
  keyNameError,
  preferenceApplied,
} from './dataverse-odata.mjs';
import { pathProblem, pathSegments, refusedPath, servicePath } from './dataverse-request-path.mjs';
import { organizationRecord } from './organization-context.mjs';
import { organizationAllowsTds } from './organization-settings.mjs';
import { apiVersionAnswer, apiVersionProblem, unavailableVersionBody } from './dataverse-api-version.mjs';
import {
  acceptedType,
  acceptsOData401,
  dataverse401Response,
  dataverseJson,
  dataverseJsonResponse,
  fullMetadata,
  STREAMING_TYPE,
} from './dataverse-json-response.mjs';
import { fullMetadataItem } from './dataverse-typed-json.mjs';
import { assertPayloadMediaType, payloadEntitySet, readDataverseBody } from './dataverse-payload-reader.mjs';
import { nodeValue } from './dataverse-json-reader.mjs';
import { recordHttpError, statusFromHttp } from './trace-store.mjs';
import { ANONYMOUS_ROOT, setTraceHeaders } from './trace-hosts.mjs';
import { asRolePrivilege, byPrivilegeId } from './dataverse-security-messages.mjs';

const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
const GLOBAL_DISCO = 'https://globaldisco.crm.dynamics.com';
const SYSTEMUSER_TYPE = typeCodeOf('systemuser');
const TENANT = '(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|common|organizations|consumers)';
const STS_PATH = new RegExp(
  String.raw`^/(${TENANT})/(oauth2/v2\.0/token|oauth2/token|oauth2/v2\.0/authorize|oauth2/authorize|oauth2/v2\.0/devicecode|oauth2/v2\.0/logout|v2\.0/\.well-known/openid-configuration|\.well-known/openid-configuration|discovery/v2\.0/keys|discovery/keys)$`,
  'i',
);
// The headers a browser may read from an actual Web API answer (live cov2-cross cors-post-create, cors-error-answer,
// cors-unauthorized, cors-same-origin): the origin and the exposed names, never the preflight's lists.
const ACTUAL_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers':
    'Preference-Applied,OData-EntityId,Location,ETag,OData-Version,Content-Encoding,Transfer-Encoding,Content-Length,Retry-After,REQ_ID',
};
// An answer to a request that joins a trace (X-Trace-Id or X-Sim-Parent-Trace) also names Paqvilo's own trace headers
// (setTraceHeaders), so a cross-origin client can follow its trace (docs/design/tracing.md); every other answer names the
// service's list alone.
const TRACED_CORS = {
  ...ACTUAL_CORS,
  'Access-Control-Expose-Headers': `${ACTUAL_CORS['Access-Control-Expose-Headers']}, X-Trace-Id, X-Sim-Span-Id`,
};
const traced = (res) =>
  (res.hasHeader?.('x-trace-id') || res.hasHeader?.('x-sim-span-id')) &&
  (res.req?.headers?.['x-trace-id'] !== undefined || res.req?.headers?.['x-sim-parent-trace'] !== undefined);
const actualCors = (res) => (traced(res) ? TRACED_CORS : ACTUAL_CORS);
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
// Header block limit for both listeners; a URL up to MAX_URL_LENGTH must fit in it.
const MAX_HEADER_SIZE = 65536;
const MAX_URL_LENGTH = 32768;
const PLAIN_INVALID_URL = 'Bad Request - Invalid URL';
// The operating system's HTTP listener refuses a URL before Dataverse reads it: its own HTML page and no service header.
const listenerRefusal = (status, title, heading, text) => ({
  status,
  bare: true,
  headers: { 'Content-Type': 'text/html; charset=us-ascii' },
  body: [
    '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN""http://www.w3.org/TR/html4/strict.dtd">',
    `<HTML><HEAD><TITLE>${title}</TITLE>`,
    '<META HTTP-EQUIV="Content-Type" Content="text/html; charset=us-ascii"></HEAD>',
    `<BODY><h2>${heading}</h2>`,
    `<hr><p>HTTP Error ${status}. ${text}</p>`,
    '</BODY></HTML>',
    '',
  ].join('\r\n'),
});
const urlTooLong = () =>
  listenerRefusal(414, 'Request URL Too Long', 'Request URL Too Long', 'The request URL is too long.');
const invalidUrl = () => listenerRefusal(400, 'Bad Request', PLAIN_INVALID_URL, 'The request URL is invalid.');
// A URL within its own limit can still make the request line and headers longer than the listener reads (live cov-odata-query
// url.length.atLimit, .overLimit: a 32716-character path beside the request's headers).
const requestTooLong = () =>
  listenerRefusal(400, 'Bad Request', 'Bad Request - Request Too Long', 'The size of the request headers is too long.');
// The request line and header block as they were sent: method, URL, version, then each header line and the blank line.
function requestHeadBytes(req) {
  const raw = req.rawHeaders ?? [];
  let size = Buffer.byteLength(`${req.method} ${req.url ?? ''} HTTP/${req.httpVersion ?? '1.1'}\r\n`) + 2;
  for (let at = 0; at + 1 < raw.length; at += 2) size += Buffer.byteLength(`${raw[at]}: ${raw[at + 1]}\r\n`);
  return size;
}
// SuppressDuplicateDetection is handled by record validation, SolutionUniqueName by dataverse-solutions.mjs and the metadata
// writes; MergeLabels and Consistency have no local effect.
// Names a browser or client may use for the listeners: the TLS certificate's subjectAltNames and the listener's own host.
const TLS_HOST_NAMES = ['localhost', '127.0.0.1', '[::1]'];

const refOf = (value) => (value !== null && typeof value === 'object' ? value.id : value) ?? undefined;
const asJson = (result) => ({
  ...result,
  headers: { 'content-type': 'application/json; charset=utf-8', ...result.headers },
});
const envelope = (status, code, message, requestId) => ({
  status,
  headers: {
    ...baseHeaders(requestId),
    'Content-Type': JSON_CONTENT_TYPE,
    // A segment the service does not know repeats REQ_ID; a path without any resource does not.
    ...(status === 404 && code ? { REQ_ID: [requestId, requestId] } : {}),
  },
  body: { error: { code, message } },
});
const methodNotAllowed = (c) =>
  envelope(405, '', `The requested resource does not support http method '${c.req.method}'.`, c.requestId);
const notFound = (c) =>
  envelope(404, '', `No HTTP resource was found that matches the request URI '${c.url.href}'.`, c.requestId);

// The message never reaches the response (a native 401 has no body); it names the refusal on the trace (D-R3-4).
// errorReason is the front end's 401_Error_Reason; challenge replaces the WWW-Authenticate value.
const unauthorized = (verdict, { errorReason, challenge } = {}) =>
  new DataError(
    verdict.reason === 'missing'
      ? 'The request carries no access token.'
      : `The access token was refused (${verdict.reason}).`,
    401,
    'Unauthorized',
    {
      reason: verdict.reason === 'missing' ? 'missing' : 'invalid_token',
      verdict: verdict.reason,
      ...(errorReason ? { errorReason } : {}),
      ...(challenge ? { challenge } : {}),
    },
  );
// An anonymous GET of the SOAP endpoint is challenged for WS-Federation (live cov2-cross auth-soap-get-anonymous); one that
// names SdkClientVersion keeps the Web API challenge, whose authorization_uri the SDK's authority discovery reads.
const SOAP_GET_CHALLENGE =
  'Bearer redirect_uri=https%3a%2f%2flogin.microsoftonline.com%2fcommon%2fwsfed, realm=Microsoft.CRM';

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
function referenceRoute(reference, origin, version) {
  if (typeof reference !== 'string') return null;
  const absolute = /^https?:\/\//i.test(reference) ? reference : `${origin}/api/data/${version}/${reference}`;
  try {
    return parseDataverseRoute(new URL(absolute).pathname);
  } catch {
    return null;
  }
}

// A preflight answers 200 with the requested header names and an hour's lifetime; only a method a browser has to ask for is named.
const preflightAnswer = (req) => {
  const method = String(req.headers['access-control-request-method']).toUpperCase();
  return {
    status: 200,
    headers: {
      'OData-Version': undefined,
      'x-ms-dop-hint': undefined,
      'cache-control': undefined,
      expires: undefined,
      'x-content-type-options': null,
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'],
      'Access-Control-Allow-Methods': ['GET', 'HEAD', 'POST'].includes(method) ? undefined : method,
      'Access-Control-Expose-Headers': undefined,
      'Access-Control-Max-Age': '3600',
    },
  };
};
// CORS headers answer cross-origin callers: an Origin other than this server's own and every preflight, and on the Web API
// any Origin, this server's own included (live cov2-cross cors-same-origin).
const wantsCors = (req, origin) =>
  req.headers.origin !== undefined &&
  (String(req.headers.origin).toLowerCase() !== origin.toLowerCase() ||
    API_PATH.test(String(req.url ?? '')) ||
    (req.method === 'OPTIONS' && req.headers['access-control-request-method'] !== undefined));
// A path in NO_CORS_PATH gets no CORS headers whatever the Origin.
const noCors = (c) => NO_CORS_PATH.test(c.url?.pathname ?? '');

// A larger answer is sent without its length: live open30 streams 8,281,868 bytes, live operations-functions buffers 6,882,781.
const LARGEST_BUFFERED = 8_000_000;

// Every write to res happens here; a throw (for example ERR_INVALID_CHAR from a header value) is the caller's to answer.
// The fallback answer passes no options: no CORS and no content coding.
// A header whose value is null is not sent, also when every other answer carries it.
const exposedOf = (headers) =>
  Object.entries(headers ?? {}).find(([name, value]) => /^access-control-expose-headers$/i.test(name) && value)?.[1];
// The headers an answer is sent with, lower-cased and without the unset ones, and the merged ones they came from.
function answerHeaders(res, result, requestId, cors) {
  let corsHeaders = {};
  if (cors) corsHeaders = res.req?.method === 'OPTIONS' ? CORS : actualCors(res);
  const merged = {
    ...corsHeaders,
    ...(result.bare ? {} : baseHeaders(requestId)),
    ...result.headers,
  };
  const headers = {};
  for (const [name, value] of Object.entries(merged))
    if (value !== undefined && value !== null) headers[name.toLowerCase()] = value;
  // A cross-origin answer that names its own exposed headers (a file download) adds them to the service's list (live
  // cov6-cross cross.file-download-cors-origin, .range, .column and .chunked-init).
  const ownExposed = cors && res.req?.method !== 'OPTIONS' ? exposedOf(result.headers) : undefined;
  if (ownExposed)
    headers['access-control-expose-headers'] = `${corsHeaders['Access-Control-Expose-Headers']}, ${ownExposed}`;
  return { merged, headers };
}
function send(res, result, requestId, { cors = false, coding = null, charset = null } = {}) {
  const { merged, headers } = answerHeaders(res, result, requestId, cors);
  const status = result.status ?? 200;
  const { payload, size } = prepareResponsePayload(result.body, headers, status, { coding, charset });
  for (const [name, value] of Object.entries(merged)) if (value === null) delete headers[name.toLowerCase()];
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  // HEAD names the length of the body it leaves out, 0 for none (live cov2-cross auth-missing-head); the metadata document is
  // streamed without a length.
  if (res.req?.method === 'HEAD')
    res.setHeader('content-length', payload === undefined ? 0 : Buffer.byteLength(payload));
  else if (
    status === 200 &&
    (result.streamed || headers['content-type'] === 'application/xml' || size > LARGEST_BUFFERED)
  )
    res.setHeader('transfer-encoding', 'chunked');
  res.statusCode = status;
  res.end(payload);
}

// A JSON answer in another charset names it after the media type.
function inCharset(payload, headers, charset) {
  if (
    charset &&
    typeof payload === 'string' &&
    /^application\/json(?![^;]*;\s*charset=)/i.test(headers['content-type'])
  ) {
    const encoded = charsetPayload(payload, charset);
    headers['content-type'] = headers['content-type'].replace(
      /^application\/json/i,
      `application/json; charset=${charset}`,
    );
    return encoded;
  }
  return payload;
}
function prepareResponsePayload(body, headers, status, { coding, charset }) {
  let payload;
  let size = 0;
  if (body !== undefined && body !== null) {
    const text = typeof body === 'string';
    const binary = Buffer.isBuffer(body);
    payload = text || binary ? body : dataverseJson(body, headers['content-type']);
    let contentType = JSON_CONTENT_TYPE;
    if (text) contentType = 'text/plain';
    else if (binary) contentType = 'application/octet-stream';
    headers['content-type'] ??= contentType;
    if (payload.length * 4 > LARGEST_BUFFERED) size = Buffer.byteLength(payload);
    payload = inCharset(payload, headers, charset);
  }
  if (status === 304) delete headers['odata-version'];
  // Every native 200 that is not an octet-stream download is compressed when the caller accepts it.
  if (status === 200 && coding && payload !== undefined && headers['content-type'] !== 'application/octet-stream') {
    payload = encodeContent(payload, coding);
    headers['content-encoding'] = coding;
    headers.vary = withVaryToken(headers.vary, 'Accept-Encoding');
  }
  // Every native success carries nosniff; errors get it from dataverseError, which knows the engine-versus-route split.
  if (status < 400) headers['x-content-type-options'] ??= 'nosniff';
  // Every native 204 (image and file ones included) is answered as an empty text/html response.
  if (status === 204) headers['content-type'] ??= 'text/html; charset=utf-8';
  return { payload, size };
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
    DatacenterId: d.settings.datacenterId ?? ZERO_GUID,
    Geo: d.settings.geo ?? 'NA',
    TenantId: d.tenantId,
    UrlName: d.settings.uniqueName,
    UniqueName: d.settings.organizationUniqueName ?? d.settings.uniqueName,
    // The member order and the Developer type of the simulated organization (RetrieveOrganizationInfo) as recorded natively.
    State: 'Enabled',
    SchemaType: 'Standard',
    OrganizationType: 'Developer',
    Endpoints: {
      Count: 3,
      IsReadOnly: false,
      Keys: ['WebApplication', 'OrganizationService', 'OrganizationDataService'],
      Values: [
        `${d.names.webOrigin(origin)}/`,
        `${d.names.serviceOrigin(origin)}/XRMServices/2011/Organization.svc`,
        `${d.names.serviceOrigin(origin)}/XRMServices/2011/OrganizationData.svc`,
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
async function stsAuthorize(d, c, tenantSegment, lower) {
  const { req, url, origin } = c;
  if (pickerPostRefused(req, origin)) return pickerRefused();
  const request = {
    origin,
    tenantSegment,
    url,
    query: Object.fromEntries(url.searchParams),
    form: await readForm(req),
    method: req.method,
    version: lower.includes('v2.0') ? 'v2.0' : 'v1.0',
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

const INSTANCE_DISCOVERY = /^\/common\/discovery\/instance$/i;
const DEVICE_SIGN_IN = /^\/common\/oauth2\/deviceauth$/i;
const USER_REALM = /^\/common\/userrealm\//i;
async function stsRoute(d, c) {
  const { req, url, origin } = c;
  const path = url.pathname;
  if (!d.names.signsIn(origin)) {
    if (![INSTANCE_DISCOVERY, DEVICE_SIGN_IN, USER_REALM, STS_PATH].some((route) => route.test(path))) return null;
    const authority = `${d.names.authorityOf(origin)}/${d.tenantId}`;
    return envelope(404, '', `Users of this organization sign in at ${authority}.`, c.requestId);
  }
  if (INSTANCE_DISCOVERY.test(path)) return asJson({ status: 200, body: d.authority.instanceDiscovery(origin) });
  if (DEVICE_SIGN_IN.test(path)) return stsDeviceVerification(d, c);
  if (USER_REALM.test(path)) return { status: 204 };
  const match = STS_PATH.exec(path);
  if (!match) return null;
  const [, tenantSegment, rest] = match;
  const lower = rest.toLowerCase();
  if (lower.endsWith('keys')) {
    return asJson({ status: 200, headers: tokenTimeHeaders(d.store.clock), body: d.authority.jwks() });
  }
  if (lower.endsWith('openid-configuration')) {
    return asJson({
      status: 200,
      body: d.authority.openIdConfiguration(origin, lower.startsWith('v2.0/') ? 'v2.0' : 'v1.0'),
    });
  }
  if (lower.endsWith('/token')) return stsToken(d, c, tenantSegment, lower);
  if (lower.endsWith('devicecode'))
    return d.authority.handleDeviceCode({ origin, tenantSegment, form: await readForm(req) });
  if (lower.endsWith('authorize')) return stsAuthorize(d, c, tenantSegment, lower);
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
  Url: d.names.webOrigin(origin),
  // On loopback both are the listener; a listed .api host is the public address of the Web API.
  ApiUrl: d.names.isPublic(origin) ? d.names.serviceOrigin(origin) : origin,
  LastUpdated: new Date(d.clock()).toISOString(),
  Region: 'NA',
  TenantId: d.tenantId,
  EnvironmentId: d.environmentId,
  DatacenterId: d.settings.datacenterId ?? ZERO_GUID,
  TrialExpirationDate: '9999-12-31T23:59:59.9999999Z',
  SchemaType: 'Standard',
});

// Instances needs a bearer (a globaldisco-audience token is accepted too); $metadata is public. The pure handler does the rest.
function discoveryCall(d, c) {
  if (c.method !== 'GET') return methodNotAllowed(c);
  const { req, origin } = c;
  if (!/\$metadata\/?$/.test(c.url.pathname)) {
    let verdict = d.names.verify(req.headers.authorization, origin);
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
  if (c.req.method === 'GET')
    throw unauthorized(
      { reason: 'missing' },
      // The SDKs write the name in different cases (ServiceClient sends SDKClientVersion).
      [...c.url.searchParams.keys()].some((name) => name.toLowerCase() === 'sdkclientversion')
        ? {}
        : { challenge: SOAP_GET_CHALLENGE },
    );
  return methodNotAllowed(c);
}

// The failures of a request whose answer does not throw here (a SOAP fault, the items of a batch), in the log as a thrown one.
const reportFailure = (d, c, facts) =>
  d.log?.('dataverse request failed', { requestId: c.requestId, path: c.url?.pathname, ...facts });
// A batch can hold 1,000 failing items, more than the host keeps findings: the rest of them are one entry.
const MAX_REPORTED_ITEMS = 100;
function reportFailedItems(d, c, items) {
  c.meta.failedItems = items.length;
  for (const item of items.slice(0, MAX_REPORTED_ITEMS)) reportFailure(d, c, item);
  const rest = items.length - MAX_REPORTED_ITEMS;
  if (rest > 0) reportFailure(d, c, { message: `${rest} more items of this batch failed.` });
}

// SOAP POST: the bearer check first, then handleSoap (which answers its own faults). A 401 names the authority and resource for SOAP clients.
async function soapCall(d, c) {
  if (c.method !== 'POST') return soap(c);
  let items = null;
  try {
    const answer = await authenticated(d, c, ({ user, caller, identity, bodyBuffer }) =>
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
          share: (name, body, context) => shareAction(d, c, { name }, { ...context, body }),
          onMessage: (name) => {
            c.meta.operation = name;
          },
          onFault: (fault) => reportFailure(d, c, fault),
          // An ExecuteMultiple that waited for a row can run again: its last run counts.
          onItems: (failed) => {
            items = failed;
          },
        },
        d.api,
      ),
    );
    if (items) reportFailedItems(d, c, items);
    return answer;
  } catch (error) {
    if (error?.code !== 'Unauthorized') throw error;
    const result = dataverseError(error, { origin: c.origin, tenantId: d.tenantId, requestId: c.requestId });
    result.headers['WWW-Authenticate'] =
      `Bearer authorization_uri="${d.names.authorityOf(c.origin)}/${d.tenantId}", resource_id="${c.origin}"`;
    return result;
  }
}

function listParamTotals(d, c, route, common) {
  const params = parseFunctionParameters(route.params, c.url.searchParams);
  const keys = [];
  const values = [];
  // Native counts from its recordcountsnapshot rows, which a background job writes: a table without one counts 0. An
  // organization whose state has that table answers the same way; without it the local rows are counted.
  const snapshots = d.store.state.tables.recordcountsnapshot;
  const countOf = (logical) => {
    if (!snapshots) return d.store.tableRows(logical).length;
    const code = d.store.state.mappings[logical]?.dataverseMetadata?.ObjectTypeCode ?? typeCodeOf(logical);
    return Number(snapshots.find((row) => Number(row.objecttypecode) === code)?.count ?? 0);
  };
  for (const name of listParam(params.EntityNames)) {
    let logical;
    try {
      logical = d.store.resolveMapping(String(name)).logicalName;
    } catch {
      throw new DataError(`Entity ${name} was not found in the CRM system`, 400, 'InvalidRequest', {
        innerCode: '0x80040203',
      });
    }
    d.principals.authorize({ user: common.user, entity: logical, operation: 'read' });
    keys.push(logical);
    values.push(countOf(logical));
  }
  return {
    '@odata.context': contextUrl(c.origin, route.version, 'Microsoft.Dynamics.CRM.RetrieveTotalRecordCountResponse'),
    EntityRecordCountCollection: { Count: keys.length, IsReadOnly: false, Keys: keys, Values: values },
  };
}

function unboundFunction(d, c, route, common) {
  // A name with no operation at the service root is a segment the service does not know, also when a table has an
  // operation of that name (live open53). Read without its namespace it may still name a set.
  const written = pathSegments(c.url.pathname)[0]?.name ?? route.name;
  const known =
    BUILT_IN_FUNCTIONS.has(route.name) ||
    ['function', 'action'].some((kind) => platformSignature({ name: route.name, kind, binding: 'unbound' }));
  if (!known && (c.method !== 'GET' || written !== route.name)) throw segmentNotFound(written);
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
      return readDefinitions(d, common.user, route.name, () => ({ status: 200, body: metadataChanges(d, c, route) }));
    // Not a function: the name is read as an entity set (empty parentheses included), so an unknown one is the segment error.
    default:
      return recordCall(d, { version: route.version, kind: 'collection', set: route.name }, common);
  }
}

// The conditions of a query and of its nested filters, at every level.
function* queryConditions(filter) {
  if (!filter || typeof filter !== 'object') return;
  for (const condition of Array.isArray(filter.Conditions) ? filter.Conditions : []) yield condition;
  for (const nested of Array.isArray(filter.Filters) ? filter.Filters : []) yield* queryConditions(nested);
}
// The Web API reads a condition's Value as a typed object, so a bare primitive is refused (live cov2-operations
// metadata-changes-untyped-value).
function assertTypedConditionValues(query) {
  for (const part of [query, query?.AttributeQuery, query?.RelationshipQuery, query?.KeyQuery])
    for (const condition of queryConditions(part?.Criteria))
      if (condition?.Value != null && typeof condition.Value !== 'object')
        throw new DataError(
          "A 'PrimitiveValue' node with non-null value was found when trying to read the value of the property 'Value'; however, a 'StartArray' node, a 'StartObject' node, or a 'PrimitiveValue' node with null value was expected.",
          400,
          'InvalidRequest',
          { innerCode: '0x80060888', stage: 'reader' },
        );
      else if (/^System\.String\[\]$/.test(condition?.Value?.Type ?? '') && typeof condition.Value.Value === 'string')
        // A string array is no string (live cov3-operations 1797639396738 r3-metadata-changes-in-string-array).
        throw new DataError(`Invalid string array '${condition.Value.Value}'.`, 400, 'InvalidRequest', {
          innerCode: '0x80060888',
        });
}

// The Query argument as the URL writes it: inline, or the value of its alias.
function queryText(paramsText, searchParams) {
  const raw = /(?:^|,)\s*Query\s*=\s*([^,]*)/.exec(String(paramsText ?? ''))?.[1]?.trim() ?? '';
  return raw.startsWith('@') ? (searchParams.get(raw)?.trim() ?? '') : raw;
}

// RetrieveMetadataChanges(Query=@p1, ClientVersionStamp=@p2, DeletedMetadataFilters=@p3).
function metadataChanges(d, c, route) {
  const params = parseFunctionParameters(route.params, c.url.searchParams);
  // A value that is not a JSON object is no EntityQueryExpression; reading it as an absent query would answer every table.
  // The parser names the value as written (live cov2-operations metadata-changes-query-not-object).
  if (params.Query != null && (typeof params.Query !== 'object' || Array.isArray(params.Query)))
    throw new DataError(
      `Type verification failed. Expected type 'Microsoft.Dynamics.CRM.EntityQueryExpression' but received the value '${queryText(route.params, c.url.searchParams)}'.`,
      400,
      'InvalidRequest',
      { innerCode: '0x80060888', route: true },
    );
  assertTypedConditionValues(params.Query);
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
  const reference = referenceLink(parseFunctionParameters(route.params, c.url.searchParams).Target, d.store);
  const target = referenceRoute(reference, c.origin, route.version);
  if (target?.kind !== 'entity') throw new DataError('Invalid argument.', 400, 'InvalidKey');
  const AccessRights = await retrievePrincipalAccess(d, {
    logical: d.store.resolveMapping(target.set).logicalName,
    rowId: parseKey(target.key)?.id ?? target.key,
    subjectTable: principalTableOf(route.set),
    subjectId,
    context: common,
  });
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
    // An absent user is the not-found of its row (recorded native RetrieveUserPrivileges).
    if (!d.principals.byId(subjectId))
      throw new DataError(`systemuser With Id = ${subjectId} Does Not Exist`, 404, 'NotFound', { id: subjectId });
    return {
      status: 200,
      body: {
        '@odata.context': contextUrl(c.origin, route.version, 'Microsoft.Dynamics.CRM.RetrieveUserPrivilegesResponse'),
        RolePrivileges: d.principals.retrieveUserPrivileges(subjectId).map(asRolePrivilege).sort(byPrivilegeId),
      },
    };
  }
  return principalAccess(d, c, route, subjectId, common);
}

const invalidArgument = () => new DataError('Invalid argument.', 400, 'InvalidKey');

// Action parameter entity: { "<idattribute>": "<guid>", "@odata.type": "Microsoft.Dynamics.CRM.<logical>" }.
function entityParameter(d, value) {
  // A reference is also read from the text of its link (live open6 share.targetText).
  const text = typeof value === 'string' ? value : value?.['@odata.id'];
  const link = text == null ? null : parseEntityReference(text);
  const named = link && untrackedValues(d.store.state.mappings).find(({ entitySet }) => entitySet === link.set);
  const logical = named?.logicalName ?? CRM_TYPE.exec(String(value?.['@odata.type'] ?? ''))?.[1];
  if (!logical) throw invalidArgument();
  let mapping;
  try {
    mapping = d.store.resolveMapping(logical);
  } catch {
    throw invalidArgument();
  }
  // ownerid is the primary key of systemuser and team as well (EntityType inheritance), so it is accepted for those two.
  const raw =
    link?.id ??
    value[mapping.idColumn] ??
    (['systemuser', 'team'].includes(mapping.logicalName) ? value.ownerid : undefined);
  const id = parseKey(raw)?.id;
  if (!id) throw invalidArgument();
  return { logical: mapping.logicalName, mapping, id };
}

// The revokee's type must be a security principal: a systemuser or a team.
function assertRevokeePrincipalType(body) {
  const type = CRM_TYPE.exec(String(body.Revokee?.['@odata.type'] ?? ''))?.[1];
  if (type && !['systemuser', 'team'].includes(type))
    throw new DataError(
      `Invalid entity type '${type}' found while converting to security principal`,
      400,
      'InvalidRequest',
      {
        innerCode: '0x80040203',
      },
    );
}

// The fault of a GrantAccess or ModifyAccess whose PrincipalAccess names no principal.
function missingSharePrincipal(route) {
  if (route.name === 'GrantAccess')
    return new DataError('grantee.Principal', 400, 'InvalidRequest', { innerCode: '0x80040203' });
  return new DataError('An unexpected error occurred.', 400, 'InvalidRequest', { innerCode: '0x80040216' });
}

// The service reads the rights as an enumeration: no value is no right, and digits are their number.
function shareAccessMask(body) {
  const mask = body.PrincipalAccess?.AccessMask;
  if (mask == null) return 0;
  return parseAccessMask(/^\s*\d+\s*$/.test(mask) ? Number(mask) : mask);
}

// GrantAccess / ModifyAccess / RevokeAccess: the caller needs Share on the target; the principal is a systemuser or team.
async function shareAction(d, c, route, common) {
  const body = common.body ?? {};
  // The revokee converts to a security principal before the target is read (recorded native RevokeAccess).
  if (route.name === 'RevokeAccess') assertRevokeePrincipalType(body);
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
  if (route.name !== 'RevokeAccess' && body.PrincipalAccess && body.PrincipalAccess.Principal == null)
    throw missingSharePrincipal(route);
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
  if (route.name !== 'RevokeAccess') share.mask = shareAccessMask(body);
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
// A nested $orderby and $top are read but change nothing: the service writes the whole navigation in its own order (live
// cov-operations md-expand-attributes-orderby-top).
const NESTED_OPTIONS = new Map([
  ['$select', 'select'],
  ['$filter', 'filter'],
  ['$top', 'top'],
  ['$orderby', 'orderby'],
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

// Nested options shape one expanded collection: $filter, then $select.
function shapeExpanded(metadata, list, option) {
  const filtered = filterItems(metadata, list, option.filter);
  return option.select ? filtered.map((item) => metadata.selectMetadata(item, option.select)) : filtered;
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

const KEY_PROPERTIES = ['LogicalName', 'SchemaName', 'MetadataId'];
// A name is matched exactly, an id in any case (live cov11-operations 1797705449828
// r11-key-value-case-global-choice-and-relationship.probe-children.OneToManyRelationships.upper: 404).
const sameKeyValue = (property, actual, value) =>
  property === 'MetadataId' ? actual.toLowerCase() === value.toLowerCase() : actual === value;

// A keyed metadata segment, Keys(<key>) or a relationship collection's key, names one item by LogicalName, SchemaName or MetadataId.
function keyedItem(items, segmentKey) {
  const named = /^(LogicalName|SchemaName|MetadataId)=(.*)$/.exec(segmentKey);
  const value = (named ? named[2] : segmentKey).replace(/^'(.*)'$/, '$1');
  const properties = named ? [named[1]] : KEY_PROPERTIES;
  return items.find((item) => properties.some((name) => sameKeyValue(name, String(item[name] ?? ''), value))) ?? null;
}

// A type the registered document does not declare is read from the metadata contracts.
const layeredTypeLayout = (declared) => (name) => declared?.(name) ?? metadataTypeLayout(name);

const RECORD_COUNT = 'Microsoft.Dynamics.CRM.totalrecordcount';
// Read-only metadata: EntityDefinitions, RelationshipDefinitions, GlobalOptionSetDefinitions and ManagedPropertyDefinitions. Every body leaves in
// the CSDL layout of its declared type (httpMetadata); a nested @odata.type equal to that type is dropped.
// The counts a list of definitions states: $count, and its size to a request for annotations (the privileges are a
// property, not a list of items).
function listCounts(c, route, size) {
  const annotated =
    route.segment !== 'Privileges' && c.prefer?.annotations != null
      ? annotationMatcher(c.prefer.annotations)
      : () => false;
  return {
    ...(c.url.searchParams.get('$count') === 'true' ? { '@odata.count': size } : {}),
    ...(annotated(RECORD_COUNT) ? { [`@${RECORD_COUNT}`]: size } : {}),
    ...(annotated(`${RECORD_COUNT}limitexceeded`) ? { [`@${RECORD_COUNT}limitexceeded`]: false } : {}),
  };
}
// A part of an item follows its key (live 2026-12-17 EntityDefinitions/Attributes).
function assertPartAfterKey(route, key) {
  if (key == null && route.segment != null)
    throw new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
      innerCode: '0x80060888',
      route: true,
    });
}
export function metadataRead(c, metadata, route) {
  const select = c.url.searchParams.get('$select') ?? '';
  const filter = c.url.searchParams.get('$filter') ?? '';
  const { set, key } = route;
  // Attribute navigations on a segment (OptionSet under Attributes) are not EntityMetadata navigations, so only an entity's $expand is checked.
  // A star names no navigation.
  const givenExpand = c.url.searchParams.get('$expand');
  const expandText = givenExpand?.trim() === '*' ? null : givenExpand;
  const ofTable = set === 'EntityDefinitions' && route.segment == null;
  const parsedExpand = ofTable ? entityExpandItems(expandText) : expandItems(expandText);
  const expand = parsedExpand.map((item) => item.name);
  assertMetadataKey(set, key);
  if (route.segmentKey != null) assertMetadataKey(route.segment, route.segmentKey);
  assertPartAfterKey(route, key);
  if (ofTable) checkMetadataSelect(select, 'EntityMetadata');
  // A nested $select names properties of the navigation's declared type (live cov-operations
  // md-expand-attributes-select-optionset).
  if (ofTable) checkExpandedSelects(parsedExpand, 'EntityMetadata');
  const context = (suffix) => contextUrl(c.origin, route.version, suffix);
  // Under full metadata each item also has its types, address and links.
  const full = fullMetadata(c);
  const place = {
    root: `${c.origin}/api/data/${route.version}/`,
    parent: set === 'EntityDefinitions' && route.segment ? `${set}(${key.replace(/^LogicalName=/i, '')})` : null,
    select,
    expand: parsedExpand,
    layoutOf: metadataTypeLayout,
  };
  const written = (item, type, root, at = {}) => {
    const value = httpMetadata(item, type, { root });
    return full ? fullMetadataItem(value, type, { ...place, ...at }) : value;
  };
  const collection = (items, suffix, type) => ({
    status: 200,
    body: {
      '@odata.context': context(suffix),
      ...listCounts(c, route, items.length),
      value: items.map((item) => written(item, type, false)),
    },
  });
  const single = (item, suffix, type, root = true, at = {}) => ({
    status: 200,
    body: { '@odata.context': context(suffix), ...written(item, type, root, at) },
  });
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
    c,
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
    full,
  };

  if (set === 'GlobalOptionSetDefinitions') return globalOptionSetMetadata(c, contextState);
  if (set === 'RelationshipDefinitions') return relationshipMetadata(contextState);
  if (set === 'ManagedPropertyDefinitions') return managedPropertyMetadata(contextState);
  if (key == null) {
    const entities = expand.length
      ? metadata.entities({ http: true, expand }).map((entity) => expandedEntity(metadata, entity, parsedExpand))
      : (c.registered?.entityDefinitions ?? metadata.entities({ http: true }));
    return collection(shape(entities), `${set}${expandedContext(select, parsedExpand)}`, 'EntityMetadata');
  }
  return entityMetadata(contextState);
}

// An unknown $select property is a query error (400 0x80060888), with the type named as native names it.
function checkMetadataSelect(select, type) {
  const known = metadataPropertyNames(type);
  for (const name of select.split(',').map((item) => item.trim().split('/')[0])) {
    if (!name || name === '*' || known.has(name)) continue;
    throw new DataError(
      `Could not find a property named '${name}' on type 'Microsoft.Dynamics.CRM.${type}'.`,
      400,
      'InvalidRequest',
      { innerCode: '0x80060888' },
    );
  }
}

// The context of an expanded read names the $select and each navigation with its nested $select: (LogicalName,Keys(SchemaName)).
const expandedContext = (select, items) => {
  const names = [...(select ? [select] : []), ...items.map((item) => `${item.name}(${item.select})`)];
  return names.length ? `(${names.join(',')})` : '';
};

const crmTypeName = (item) => String(item?.['@odata.type'] ?? '').replace(/^#Microsoft\.Dynamics\.CRM\./, '') || null;

function globalOptionSetMetadata(c, { set, key, cast, select, metadata, collection, single, shape, selectContext }) {
  if (c.url.searchParams.has('$filter'))
    throw new DataError(
      'The query parameter $filter is not supported on GlobalOptionSetDefinitions',
      405,
      'InvalidRequest',
      { innerCode: '0x80060888', httpStatus: 405 },
    );
  if (key == null)
    return collection(shape(metadata.globalOptionSets()), `${set}${selectContext(select)}`, 'OptionSetMetadataBase');
  // MetadataId= is read as a name, which no choice has (live cov11-operations 1797705449828
  // r11-key-name-case-and-foreign-key-names.componentstate.metadataid-key: 404 naming the id).
  const name = /^(?:Name|MetadataId)=['"]?([^'")]+)/.exec(key)?.[1];
  let reference = GUID_TEXT.test(key) ? key : null;
  if (key.startsWith('Name=')) reference = name;

  const found = reference ? metadata.globalOptionSet(reference) : null;
  if (!found) throw missingChoice(name, name ? null : key);
  const type = crmTypeName(found);
  // A cast to another kind of choice writes the members they share under the cast's context (live cov-operations
  // md-global-choice-boolean-cast).
  if (cast && type && cast !== type) {
    const shared = metadataPropertyNames('OptionSetMetadataBase');
    const common = Object.fromEntries(Object.entries(found).filter(([name]) => shared.has(name)));
    return single(
      metadata.selectMetadata(common, select),
      `${set}/Microsoft.Dynamics.CRM.${cast}${selectContext(select)}/$entity`,
      'OptionSetMetadataBase',
      false,
    );
  }
  return single(
    metadata.selectMetadata(found, select),
    `${set}/Microsoft.Dynamics.CRM.${type}${selectContext(select)}/$entity`,
    type,
    !cast,
  );
}

// The managed properties: the list, or the one a key names (live open43 managed.*).
function managedPropertyMetadata({ set, key, select, metadata, collection, single, selectContext }) {
  const items = metadata.managedProperties();
  const type = 'ManagedPropertyMetadata';
  if (key == null)
    return collection(
      items.map((item) => metadata.selectMetadata(item, select)),
      `${set}${selectContext(select)}`,
      type,
    );
  const found = managedPropertyOf(items, key);
  return single(metadata.selectMetadata(found, select), `${set}${selectContext(select)}/$entity`, type);
}

// A keyed relationship answers its derived type (its @odata.type, a typed context); a cast URL supplies the type. The
// context of a cast list names the set alone (live open29 plain.056).
function relationshipMetadata({ c, set, key, cast, select, metadata, collection, single, shape, selectContext }) {
  const registered = c.registered?.relationshipDefinitions?.filter((item) => !cast || crmTypeName(item) === cast);
  if (key == null)
    return collection(
      shape(registered ?? metadata.relationships({ cast })),
      `${set}${selectContext(select)}`,
      cast ?? 'RelationshipMetadataBase',
    );
  const found = metadata.relationship(key, { cast });
  if (!found) throw missingRelationship(key, cast ?? undefined);
  const type = crmTypeName(found);
  return single(
    metadata.selectMetadata(found, select),
    `${set}/Microsoft.Dynamics.CRM.${type}${selectContext(select)}/$entity`,
    type,
    !cast,
  );
}

function entityMetadata(state) {
  const { set, key, segment, select, expand, expandItems, metadata, single } = state;
  // A name that is no property of a table is refused before the table is looked up (live open43 below.missingTable).
  if (segment && !METADATA_SEGMENT_TYPES[segment] && !metadataProperty('EntityMetadata', segment))
    throw unknownSegment(segment);
  const entity = metadata.entity(key, { expand, http: true });
  // A table is looked up for its own properties as EntityMetadata and for what it leads to as Entity.
  if (!entity) throw missingTable(key, segment && METADATA_SEGMENT_TYPES[segment] ? 'Entity' : 'EntityMetadata');
  if (!segment) {
    const shaped = metadata.selectMetadata(expandedEntity(metadata, entity, expandItems), select);
    return single(shaped, `${set}${expandedContext(select, expandItems)}/$entity`, 'EntityMetadata');
  }
  return entityMetadataSegment({ ...state, entity });
}

// The relationship items of a segment (OneToMany, ManyToOne, ManyToMany): the whole filtered list, or the one keyed
// item. Native writes their context as the typed RelationshipDefinitions collection.
function relationshipSegment(
  items,
  { key, segment, segmentKey, select, filter, metadata, single, collection, missing, selectContext },
) {
  const type =
    segment === 'ManyToManyRelationships' ? 'ManyToManyRelationshipMetadata' : 'OneToManyRelationshipMetadata';
  const path = `RelationshipDefinitions/Microsoft.Dynamics.CRM.${type}${selectContext(select)}`;
  const projected = (item) => metadata.selectMetadata(item, select);
  const list = items ?? missing(segment);
  if (segmentKey == null) return collection(filterItems(metadata, list, filter).map(projected), path, type);
  // A keyed many-to-one member is never found, by SchemaName or by id in either case (live cov11b-operations 1797708784469
  // r11-key-value-case-global-choice-and-relationship.*.ManyToOneRelationships.native and
  // r11-key-name-case-and-foreign-key-names.*.ManyToOneRelationships.id/.id-upper: 404 for contact_customer_accounts
  // and lk_pqwp_probe_createdby, both in the listing).
  const found = segment === 'ManyToOneRelationships' ? null : keyedItem(list, segmentKey);

  if (!found) throw missingMember(segment, segmentKey, key);
  return single(projected(found), `${path}/$entity`, type, false);
}

// Full metadata links each nested item to its entity set; the service fails where the model names none.
const unknownEntitySet = (details = {}) =>
  new DataError(
    "Unable to cast object of type 'Microsoft.OData.Edm.EdmUnknownEntitySet' to type 'Microsoft.OData.Edm.IEdmEntitySet'.",
    500,
    'InternalError',
    { innerCode: '0x0', ...details },
  );

// Each expanded navigation's $select names properties of the navigation's type.
function checkExpandedSelects(expandItems, cast) {
  for (const option of expandItems) {
    const type = option.select && metadataPropertyType(cast, option.name);
    if (type) checkMetadataSelect(option.select, type);
  }
}

// The $select keeps the expanded navigations as attributes always do; with no $select the attribute is whole.
function shapeAttribute(metadata, item, select, expand, expandItems) {
  const out = select ? metadata.selectMetadata(item, [select, ...expand].join(',')) : { ...item };
  for (const option of expandItems)
    if (option.select && out[option.name]) out[option.name] = metadata.selectMetadata(out[option.name], option.select);
  return out;
}

// The Attributes segment: the keyed attribute, or the filtered attribute list, shaped by $select with its expanded navigations.
// A keyed attribute's context names its type (the cast, else its own discriminator) and the $select and $expand.
function attributesSegment({
  set,
  key,
  cast,
  segmentKey,
  select,
  expand,
  expandItems,
  filter,
  metadata,
  single,
  collection,
  keyedContext,
  full,
}) {
  checkExpandedSelects(expandItems, cast);
  // A cast to a base of other column types fails in the service (live cov-operations md-cast-enum-base).
  if (cast && isIntermediateAttributeType(cast))
    throw new DataError(`Unexpected attribute type ${cast}`, 500, 'InternalServerError', {
      innerCode: '0x8006088a',
      httpStatus: 500,
    });
  const list = metadata.attributes(key, { cast, key: segmentKey, expand, http: true });
  if (!list) throw missingTable(key, 'Entity');
  // A cast the column does not have is a missing member, before any expansion and any $filter (live q17w-s7 p.metadata.41
  // to .43).
  if (segmentKey != null && !list[0]) throw missingMember('Attributes', segmentKey, key, cast);
  // A keyed column read with a $filter answers the first column of the table the filter keeps (live q17w-s7 p.metadata.27).
  const item =
    segmentKey != null && filter
      ? filterItems(metadata, metadata.attributes(key, { cast, expand, http: true }), filter)[0]
      : list[0];
  if (segmentKey != null && !item) throw missingMember('Attributes', segmentKey, key, cast);
  // The service cannot write the links of a global choice below a column (live open29 full.030).
  if (full && expand.includes('GlobalOptionSet'))
    throw unknownEntitySet({ nosniff: false, repeatRequestId: false, unmetered: true });
  const shape = (item) => shapeAttribute(metadata, item, select, expand, expandItems);
  if (segmentKey != null) {
    const type = cast ?? crmTypeName(item);
    const typed = type ? `/Microsoft.Dynamics.CRM.${type}` : '';
    const options = expandedContext(select, expandItems);
    return single(
      shape(item),
      `${keyedContext(set, key)}/Attributes${typed}${options}/$entity`,
      type ?? 'AttributeMetadata',
    );
  }
  const castContext = cast ? `/Microsoft.Dynamics.CRM.${cast}` : '';
  return collection(
    filterItems(metadata, list, filter).map(shape),
    keyedContext(set, key) + `/Attributes${castContext}${expandedContext(select, expandItems)}`,
    cast ?? 'AttributeMetadata',
  );
}

// Attributes(k)/<Type>/OptionSet or /GlobalOptionSet. A column bound to a global choice has no local OptionSet: 204.
function attributeOptionSetSegment({
  set,
  key,
  segmentKey,
  cast,
  subSegment,
  select,
  metadata,
  single,
  missing,
  keyedContext,
}) {
  const global = subSegment === 'GlobalOptionSet';
  const whole = metadata.attributeOptionSet(key, segmentKey, { global, http: true });
  if (!whole) return missing(subSegment);
  if (!global && whole.IsGlobal === true) return { status: 204 };
  const option = select ? metadata.attributeOptionSet(key, segmentKey, { global, select, http: true }) : whole;
  const declared = metadataPropertyType(cast, subSegment) ?? crmTypeName(option);
  const attribute = keyedContext('Attributes', segmentKey);
  return single(
    option,
    `${keyedContext(set, key)}/${attribute}/Microsoft.Dynamics.CRM.${cast}/${subSegment}/$entity`,
    declared,
    false,
  );
}

// Attributes and Keys filter the whole item and then select from it (DV1-8): a $select that drops the filtered property cannot filter.
function entityMetadataSegment(state) {
  const {
    set,
    key,
    segment,
    segmentKey,
    select,
    filter,
    metadata,
    entity,
    single,
    collection,
    missing,
    keyedContext,
    selectContext,
    subSegment,
  } = state;
  const logical = entity.LogicalName;
  if (subSegment) return attributeOptionSetSegment(state);
  const projected = (item) => metadata.selectMetadata(item, select);
  switch (segment) {
    case 'Attributes':
      return attributesSegment(state);
    case 'Keys': {
      const keys = metadata.keys(key, { http: true }) ?? missing('Keys');
      if (segmentKey != null) {
        const found = keyedItem(keys, segmentKey);
        if (!found) throw missingMember('Keys', segmentKey, key);
        return single(
          projected(found),
          `${keyedContext(set, key)}/Keys${selectContext(select)}/$entity`,
          'EntityKeyMetadata',
          false,
        );
      }
      return collection(
        filterItems(metadata, keys, filter).map(projected),
        keyedContext(set, key) + `/Keys${selectContext(select)}`,
        'EntityKeyMetadata',
      );
    }
    case 'Privileges':
      return collection(
        filterItems(metadata, metadata.privileges(key) ?? missing('Privileges'), filter).map(projected),
        state.counted
          ? 'Microsoft.Dynamics.CRM.SecurityPrivilegeMetadata'
          : keyedContext(set, key) + `/Privileges${selectContext(select)}`,
        'SecurityPrivilegeMetadata',
      );
    case 'OneToManyRelationships':
      return relationshipSegment(metadata.oneToMany(logical, { http: true }), state);
    case 'ManyToOneRelationships':
      return relationshipSegment(metadata.manyToOne(logical, { http: true }), state);
    case 'ManyToManyRelationships':
      return relationshipSegment(metadata.manyToMany(logical, { http: true }), state);
    default:
      return entityProperty(state);
  }
}

// EntityDefinitions(k)/<Property>: one value of the table's metadata.
function entityProperty({ c, set, key, segment, segmentKey, entity, version, keyedContext }) {
  const property = metadataProperty('EntityMetadata', segment);
  if (!property || property.navigation || segmentKey != null) throw unknownSegment(segment);
  return metadataPropertyAnswer(httpMetadata(entity, 'EntityMetadata', { root: true }), property, {
    context: contextUrl(c.origin, version, keyedContext(set, key)),
    full: fullMetadata(c),
  });
}

const METADATA_SET_TYPES = {
  EntityDefinitions: 'EntityMetadata',
  RelationshipDefinitions: 'RelationshipMetadataBase',
  GlobalOptionSetDefinitions: 'OptionSetMetadataBase',
  ManagedPropertyDefinitions: 'ManagedPropertyMetadata',
};
const METADATA_SEGMENT_TYPES = {
  Attributes: 'AttributeMetadata',
  Keys: 'EntityKeyMetadata',
  OneToManyRelationships: 'OneToManyRelationshipMetadata',
  ManyToOneRelationships: 'OneToManyRelationshipMetadata',
  ManyToManyRelationships: 'ManyToManyRelationshipMetadata',
};
// What the options of a read below a table's segment (Attributes, Keys, relationships) are checked against.
function metadataSegmentOptionScope(route, type, typed) {
  const { set, segmentKey, cast } = route;
  // The reference of one item is refused for its method before any option is read (live q17w-s7 p.metadata.74, .78).
  if (segmentKey != null && route.final === '$ref') return null;
  // A count below a table and a value of one of its items read their options on that value's own type: $select and $expand
  // are refused as on any value, and $filter names a property the value does not have (live q17w-s7 p.metadata.49 to .62).
  if (segmentKey == null && route.final === '$count')
    return { set, form: 'value', edmType: 'Edm.Int32', filterType: 'Edm.Int32' };
  const member = segmentKey != null && route.property ? metadataProperty(cast ?? type, route.property) : null;
  if (member && !member.navigation && !member.structured)
    return { set, form: 'value', edmType: member.edm, filterType: member.edm };
  return typed(segmentKey == null ? 'segment' : 'segmentItem', cast ?? type);
}

// What the options of a metadata read are checked against.
function metadataOptionScope(route) {
  const { set, key, segment, cast, subSegment } = route;
  const typed = (form, type) => ({
    set,
    form,
    type,
    properties: metadataPropertyNames(type),
    navigations: metadataNavigationNames(type),
  });
  const named = propertyOptionScope(route);
  if (named !== undefined) return named && { set, ...named };
  if (segment == null) return typed(key == null ? 'set' : 'item', cast ?? METADATA_SET_TYPES[set]);
  if (subSegment) return { set, form: 'choices' };
  if (segment === 'Privileges') return { set, form: 'complex' };
  const type = METADATA_SEGMENT_TYPES[segment];
  if (type) return metadataSegmentOptionScope(route, type, typed);
  const property = metadataProperty('EntityMetadata', segment);
  if (!property || property.navigation) return null;
  return { set, form: 'value', edmType: property.structured ? null : property.edm };
}

// The first property a $filter names: what a value without properties cannot resolve.
function filterProperty(text) {
  for (const match of String(text).matchAll(/'(?:[^']|'')*'|([A-Za-z_][\w.]*)(\s*\()?/g)) {
    const [, name, call] = match;
    if (name && !call && !/^(?:eq|ne|gt|ge|lt|le|and|or|not|has|in|true|false|null)$/.test(name)) return name;
  }
  return null;
}

function metadataCall(d, c, route) {
  // A metadata write is an extension route (dataverse-metadata-tables.mjs, -relationships.mjs), at top level and inside a $batch;
  // a verb no route takes is the Web API's 405.
  if (c.method !== 'GET') return methodNotAllowed(c);
  const scope = metadataOptionScope(route);
  if (scope) assertMetadataOptions(c.url, scope);
  const filtered =
    scope?.filterType && c.url.searchParams.has('$filter') && filterProperty(c.url.searchParams.get('$filter'));
  if (filtered)
    throw new DataError(
      `Could not find a property named '${filtered}' on type '${scope.filterType}'.`,
      400,
      'UnsupportedQuery',
      {
        innerCode: '0x80060888',
      },
    );
  // The organization lists every table and relationship it has. A registered document holds those lists for its metadata
  // version, in the organization's order (live open27 path.001 and .004, open30 path.050 and .052).
  const registered = currentMetadataDocument(d.metadataDocument, d.metadata.etag());
  const call = { ...c, headers: c.req?.headers, registered };
  if (!route.final && !route.property && !route.below) return metadataRead(call, d.metadata, route);
  return metadataPath(route, {
    read: (of) => metadataRead(call, d.metadata, of),
    metadata: d.metadata,
    contextOf: (suffix) => contextUrl(c.origin, route.version, suffix),
    methodNotAllowed: () =>
      new DataError(`The requested resource does not support http method '${c.method}'.`, 405, 'MethodNotAllowed', {
        innerCode: '',
        allow: 'POST,OPTIONS,GET,HEAD,POST',
      }),
    noResource: () =>
      new DataError(
        `No HTTP resource was found that matches the request URI '${c.url.href}'.`,
        404,
        'UnknownResource',
        {
          innerCode: '',
          route: true,
        },
      ),
    full: fullMetadata(call),
  });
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
    payload: common.payload,
    emptyBody: common.bodyBuffer?.length === 0,
    user: common.user,
    caller: common.caller,
    identity: common.identity,
    requestId: common.requestId,
    bypassCustomPlugins: common.bypassCustomPlugins === true,
    bypassCustomAsync: common.bypassCustomAsync === true,
    bypassStepIds: common.bypassStepIds,
    systemParameters: common.systemParameters,
    collectionActions: d.operations?.collectionActions,
    collectionFunctions: d.operations?.collectionFunctions,
    embedded: common.embedded,
    dataverseBulkTargetType: d.observed?.dataverseBulkTargetType ?? 'required',
    propertyOrder: d.propertyOrder,
    metadataOrders: new Map(),
    navigationOrder: d.navigationOrder,
    linkedNavigations: d.linkedNavigations,
    linkedCollections: d.linkedCollections,
    rowOperations: d.rowOperations,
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
    `Principal user (Id=${id}, type=${SYSTEMUSER_TYPE}, roleCount=${roleCount}, privilegeCount=${privilegeCount}, accessMode=${user.accessmode ?? 0}), is missing ${name} privilege (Id=${privilegeId(d.organizationId, name, d.store)}). context.Caller=${id}. Consider adding missing privilege to one of the principal (user/team) roles for the request to succeed.`,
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

// A caller id that cannot be read, or an object id that names no user: 403 without a body, before the service answers.
const noCaller = () => ({
  status: 403,
  unmetered: true,
  headers: {
    'OData-Version': undefined,
    'x-ms-dop-hint': undefined,
    'cache-control': undefined,
    expires: undefined,
    'Content-Type': 'text/html; charset=utf-8',
  },
});

// An MSCRMCallerID that names no user: 404 in the legacy _error body, not the envelope.
function unknownCaller(id, requestId) {
  const text = `Entity 'systemuser' With Id = ${id} Does Not Exist`;
  return {
    status: 404,
    unmetered: true,
    headers: {
      ...baseHeaders(requestId),
      'OData-Version': undefined,
      'x-ms-dop-hint': undefined,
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

const emptyPageSize = () => ({
  status: 500,
  unmetered: true,
  headers: {
    'OData-Version': undefined,
    'x-ms-dop-hint': undefined,
    REQ_ID: undefined,
    'Content-Type': 'text/html; charset=utf-8',
  },
});

// The limiter's own 429 text and Retry-After: dataverseError would rewrite a 0x80072322 message to a fixed limit.
const limitedEnvelope = (error, requestId) => {
  const result = envelope(429, error.details.innerCode, error.message, requestId);
  result.headers['Retry-After'] = String(error.details.retryAfter);
  return result;
};

// The answer to a verb or a protocol version the Web API does not take; undefined when it takes both.
function requestRefusal(c, route) {
  const { req, requestId } = c;
  // HEAD is not a Web API verb (405, no body); the serve step maps it to GET only for the non-data routes.
  // HEAD finds no unbound function: its answer is the router's missing resource (live cov-operations head-function).
  if (req.method === 'HEAD' && route.kind === 'function') return notFound(c);
  if (!METHODS.has(req.method) || req.method === 'HEAD') {
    const refused = documentMethodNotAllowed(c, route);
    // On a keyed record Allow lists the record's verbs, POST twice as native does; MERGE, the OData v3 name of PATCH, is
    // answered with PATCH (live cov2-cross method-merge).
    if (route.kind === 'entity')
      refused.headers.Allow = req.method === 'MERGE' ? 'PATCH,OPTIONS,GET,HEAD,POST' : 'POST,OPTIONS,GET,HEAD,POST';
    return refused;
  }
  const refused = versionRefusal(req.headers['odata-version'], requestId);
  // A $batch is refused by the batch reader: its streaming media type and REQ_ID twice (live cov3-cross
  // odata-version-bad-batch-top-level).
  if (refused && route.kind === 'batch')
    Object.assign(refused.headers, { 'Content-Type': STREAMING_TYPE, REQ_ID: [requestId, requestId] });
  return refused;
}

// The 412 for an OData-Version header the service does not take, at top level and in a batch part; undefined otherwise.
function versionRefusal(version, requestId) {
  if (version === undefined || ODATA_VERSIONS.has(String(version).trim())) return undefined;
  return envelope(
    412,
    '0x80060888',
    `The value '${version}' of the OData-Version HTTP header is invalid. Only '4.0' and '4.01' are supported as values for the OData-Version header.`,
    requestId,
  );
}

// The answer to a path the service cannot read, as a function the caller's check comes before; null when the route stands.
function unreadPath(d, c, route) {
  const segments = pathSegments(c.url.pathname);
  const unresolved = route.kind === 'unknown' || (route.kind === 'invalid' && !route.candidate);
  if (route.message === PLAIN_INVALID_URL || !(unresolved || segments.some((segment) => segment.open))) return null;
  const operation = (name) => {
    const ends = ['function', 'action'];
    return (
      BUILT_IN_FUNCTIONS.has(name) ||
      Object.hasOwn(SHARE_ACTIONS, name) ||
      d.operations?.has(name) ||
      ends.some((kind) => platformSignature({ name, kind, binding: 'unbound' }))
    );
  };
  const problem = pathProblem(segments, {
    isSet: (name) => Boolean(entitySetNamed(d.store, name)),
    isOperation: operation,
    isMetadataSet: (name) => METADATA_SETS.has(name),
  });
  if (!problem) return null;
  return () => {
    if (problem.notAllowed) {
      const refused = methodNotAllowed(c);
      refused.headers.Allow = 'POST,OPTIONS,GET,HEAD,POST';
      return refused;
    }
    if (problem.notImplemented)
      throw new DataError('The method or operation is not implemented.', 500, 'NotImplemented', {
        innerCode: '0x0',
        routing: true,
        exception: 'System.NotImplementedException',
      });
    throw new DataError(problem.message, problem.status, 'InvalidRequest', {
      httpStatus: problem.status,
      innerCode: '0x80060888',
      route: true,
      repeatRequestId: Boolean(problem.repeated),
    });
  };
}

async function dataApi(d, c, route) {
  const { requestId } = c;
  const problem = unreadPath(d, c, route);
  if (problem) return authenticated(d, c, () => problem());
  // Only a read of a keyed navigation item's member reaches the service; any other request has no route.
  if (route.kind === 'unknown' || (route.kind === 'navigationMember' && c.method !== 'GET'))
    return envelope(404, '', route.message, requestId);
  // An invalid single segment with a candidate may still name an operation; operationCall refuses it when none is registered.
  if (route.kind === 'invalid' && !route.candidate) {
    // An over-long path segment never reaches the service; other malformed URIs use the JSON envelope.
    if (route.message === PLAIN_INVALID_URL) return invalidUrl();
    const refused = () => envelope(400, '0x80060888', route.message, requestId);
    // An open key and what follows a metadata set are read by the service itself, for a caller it knows (live open8
    // place.invalid, open27 path.011, open43 managed.tail.set.*, cov-operations operations.md-relationship-cast-nonexistent).
    return route.unclosed ||
      /\/(?:EntityDefinitions|RelationshipDefinitions|GlobalOptionSetDefinitions|ManagedPropertyDefinitions)[(/]/.test(
        c.url.pathname,
      )
      ? authenticated(d, c, refused)
      : refused();
  }
  // A refusal comes after the caller is known: its answer carries the caller's remaining limits.
  const refusal = requestRefusal(c, route);
  // A write, a $batch included, is refused 412 without running (live cov3-cross odata-version-bad-batch-top-level).
  const answer = (caller) => {
    if (!refusal) return handleDataRequest(d, dataRequest(c, route, caller));
    if (refusal.status === 412 && c.method === 'GET')
      return versionRefusalAfterPath(d, dataRequest(c, route, caller), refusal);
    return refusal;
  };
  return authenticated(d, c, answer);
}

// The service resolves the URI before it reads OData-Version, so a path it cannot resolve answers its own error first (live
// cov2-cross odata-version-bad-unknown-route). Mirage resolves a path while it reads, so a read is resolved and only a
// resolution error is kept; other methods answer the 412 without running.
async function versionRefusalAfterPath(d, request, refusal) {
  try {
    await handleDataRequest(d, request);
  } catch (error) {
    if (error?.details?.route) throw error;
  }
  return refusal;
}

function dataRequest(c, route, { user, caller, identity, bodyBuffer }) {
  return {
    method: c.method,
    url: c.url,
    path: c.writtenPath,
    route,
    headers: c.req.headers,
    bodyBuffer,
    user,
    caller,
    identity,
    prefer: c.prefer,
    origin: c.origin,
    requestId: c.requestId,
    meta: c.meta,
    onGone: c.onGone,
  };
}

// The bearer check, caller resolution and impersonation for every route that acts as a caller (Web API, extension routes, SOAP).
// handle({ user, caller, identity, bodyBuffer }) runs inside the service-protection admission. An unauthenticated request throws
// the same 401 everywhere; a disabled or unknown caller gets the Dataverse envelope.
// CallerObjectId / MSCRMCallerID impersonation: { user } for the impersonated principal, { user: null } without the headers,
// { refused } with the envelope of an invalid or disabled target. A top-level request and each $batch part (a part's own
// headers control it) resolve it here.
// A header value that names someone: an empty one names nobody.
const namedCaller = (value) => (String(value ?? '').trim() ? value : undefined);

function impersonatedUser(d, caller, headers, requestId, { part = false } = {}) {
  // An empty MSCRMCallerID or CallerObjectId names nobody: the caller acts as itself (live cov-writes
  // writes.impersonate-empty-header, cov2-writes writes.impersonate-objectid-empty).
  const callerObjectId = namedCaller(headers.callerobjectid);
  const callerId = namedCaller(headers.mscrmcallerid);
  if (callerObjectId === undefined && callerId === undefined) return { user: null };
  const named = namedPrincipal(d, callerObjectId, callerId);
  const refusal = named && d.principals.impersonationRefusal(caller, named);
  if (refusal) throw refusal;
  if (!d.principals.canImpersonate(caller)) throw privilegeDenied(d, caller, 'prvActOnBehalfOfAnotherUser');
  const target = impersonationTarget(d, caller, callerObjectId, callerId, requestId);
  // In a $batch part a caller id that names no user, cannot be read or names the organization's system user leaves the
  // batch's principal acting (live cov2-writes writes.batch-part-impersonate-absent-in-changeset; cov4-writes
  // writes.r4-batch-part-impersonate-absent-plain-part.*, r4-batch-part-impersonation-other-refusals.*,
  // r4-impersonate-disabled-user.system.part); at top level each is refused.
  if (target.refused && part && target.ignoredInPart) return { user: null };
  return target;
}

// An MSCRMCallerID in braces names the same user (live cov2-writes writes.impersonate-callerid-braces).
const callerText = (callerObjectId, callerId) =>
  callerObjectId === undefined ? String(callerId).replace(/^\{(.*)\}$/s, '$1') : String(callerObjectId);
function namedPrincipal(d, callerObjectId, callerId) {
  const value = callerText(callerObjectId, callerId);
  if (!GUID_TEXT.test(value)) return null;
  return callerObjectId === undefined ? d.principals.byId(value) : d.principals.byObjectId(value);
}

// The user a caller id names, or the refusal of it ({ refused, ignoredInPart }).
function impersonationTarget(d, caller, callerObjectId, callerId, requestId) {
  const byObjectId = callerObjectId !== undefined;
  const value = callerText(callerObjectId, callerId);
  if (!GUID_TEXT.test(value)) return { refused: noCaller(), ignoredInPart: true };
  const target = namedPrincipal(d, callerObjectId, callerId);
  if (!target) return { refused: byObjectId ? noCaller() : unknownCaller(value, requestId), ignoredInPart: true };
  const organization = organizationRecord(d.store) ?? {};
  // The organization's system user is never impersonated, disabled as it is (live cov4-writes
  // writes.r4-impersonate-disabled-user.system, .system.read).
  if (sameId(target.systemuserid, organization.systemuserid))
    return { refused: systemUserRefusal(caller, target, requestId), ignoredInPart: true };
  // Naming the organization's integration user (disabled) leaves the caller acting as itself (live cov4-writes
  // writes.r4-impersonate-disabled-user, .read, .part).
  if (sameId(target.systemuserid, organization.integrationuserid)) return { user: null };
  if (target.isdisabled === true) return { refused: disabledTarget(caller, target, requestId) };
  return { user: d.principals.effectivePrincipal(caller, target) };
}

const sameId = (a, b) => a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase();
// Another disabled user is refused by the platform with 400, naming its licence and the impersonating caller (live cov5-writes
// writes.r5-impersonate-other-disabled-user).
function disabledTarget(caller, target, requestId) {
  return platformRefusal(
    400,
    '0x80040225',
    disabledUserText(target, { impersonating: caller.systemuserid }),
    requestId,
  );
}

// The refusal comes from the platform with nosniff and REQ_ID twice (live cov4-writes writes.r4-impersonate-disabled-user.system).
function systemUserRefusal(caller, target, requestId) {
  return platformRefusal(
    403,
    '0x8004a110',
    `contextUserId=${caller.systemuserid} has correct privileges but allowImpersonationOfOrganizationSystemUser == false. Parameter'user'=${target.systemuserid}, callerId=${target.systemuserid}.`,
    requestId,
  );
}
// An envelope the platform answers, with nosniff and REQ_ID twice.
function platformRefusal(status, code, message, requestId) {
  const refused = envelope(status, code, message, requestId);
  Object.assign(refused.headers, { REQ_ID: [requestId, requestId], 'X-Content-Type-Options': 'nosniff' });
  return refused;
}

// A part addressed to another http(s) origin runs here and names that origin in its @odata.context, as text only; the same
// host in another case or with its default port written out is this origin again (live cov8-cross
// cross.batch-part-absolute-other-host, .upper-host, .explicit-port). Nothing else in the part is known to carry it.
function partContextOrigin(url, origin) {
  return /^https?:$/.test(url.protocol) ? url.origin : origin;
}
function partOwnContext(result, own, origin) {
  const context = result.body?.['@odata.context'];
  if (own === origin || typeof context !== 'string') return result;
  if (!context.startsWith(`${origin}/`)) return result;
  return { ...result, body: { ...result.body, '@odata.context': own + context.slice(origin.length) } };
}

// The bearer check alone, for an answer that comes after it but before the caller is resolved.
function assertBearer(d, c) {
  const verdict = d.names.verify(c.req.headers.authorization, c.origin);
  if (!verdict.ok) {
    const { kid, signed } = d.names.signedBy(c.req.headers.authorization);
    throw unauthorized(verdict, {
      errorReason: bearerRefusalReason(c.req.headers.authorization, verdict.reason, d.tokenClock(), {
        kid,
        signed: (token) => signed(token) === true,
      }),
    });
  }
  return verdict;
}

async function authenticated(d, c, handle) {
  const { req, requestId, meta } = c;
  const verdict = assertBearer(d, c);
  meta.appId = verdict.claims.appid ?? null;
  const resolved = d.principals.resolve(verdict.claims);
  if (!resolved.user) return envelope(401, '0x80072560', 'The user is not a member of the organization.', requestId);
  if (resolved.reason === 'disabled') return disabledEnvelope(resolved.user, requestId);
  const caller = resolved.user;
  meta.userId = caller.systemuserid;

  // Service protection: admitted before dispatch and released when the request ends, whatever its outcome.
  const admission = d.limits.admit(caller.systemuserid);
  if (!admission.ok) return limitedEnvelope(admission.error, requestId);
  meta.admitted = true;
  const started = d.elapsedClock();
  try {
    // A ';' parameter on a preference is refused once the caller is admitted, before the request is read: the answer is
    // metered (live cov8-odata-query prefer.semicolonSeparated and its variants).
    if (c.prefer.invalid && DATA_PLANE.test(c.url.pathname))
      return envelope(400, '0x80060888', 'Invalid prefer header', requestId);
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
    // At every level the query without its literal values, which only full shows.
    c.span?.set({ requestQuery: requestQuery(c.url.search, { full: storesValues(tracesOf(d)) }) ?? undefined });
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
    admission.release(d.elapsedClock() - started);
  }
}

// The request an extension route handler gets: the parsed route and JSON body, and the caller authenticated() resolved.
function extensionContext(c, { user, caller, identity, bodyBuffer }) {
  const route = parseDataverseRoute(c.url.pathname);
  const headers = c.req.headers;
  const payload = payloadOf(null, c.method, headers, bodyBuffer, route);
  return {
    method: c.method,
    url: c.url,
    origin: c.origin,
    version: route?.version,
    route,
    prefer: c.prefer,
    headers,
    requestId: c.requestId,
    body: payload?.body,
    payload,
    emptyBody: bodyBuffer.length === 0,
    dataverseHttpReader: dataverseHttpReaderContext({ method: c.method, route, headers, bodyBuffer }),
    bodyBuffer,
    user,
    caller,
    identity,
    req: c.req,
  };
}

// The kind of body a route reads, as the payload reader names it.
const BODY_AREAS = {
  collection: 'record',
  entity: 'record',
  property: 'property',
  member: 'property',
  ref: 'reference',
};
const ACTION_ROUTES = new Set(['function', 'boundAction']);
// One segment may name an unbound operation as well as a set; only a set of the model is one to the reader.
function payloadPlace(d, method, route) {
  const operation = d && route?.kind === 'collection' && !entitySetNamed(d.store, route.set);
  // Only a file or image column's own route reads a property without the request's context.
  const stream = !d && route?.kind === 'property';
  return {
    set: operation ? '' : payloadEntitySet(method, route),
    area: stream ? 'stream' : (!operation && BODY_AREAS[route?.kind]) || 'operation',
  };
}
/** The JSON body of a write as { body, root, trailing }; undefined when the request carries none. */
function payloadOf(d, method, headers, bodyBuffer, route) {
  if (!bodyBuffer.length || !BODY_METHODS.has(method) || !/json/i.test(headers['content-type'] ?? '')) return undefined;
  // A $batch reads its own body.
  if (route?.kind === 'batch') return undefined;
  const payload = readDataverseBody(bodyBuffer, headers['content-type'], {
    ...payloadPlace(d, method, route),
  });
  return { ...payload, body: nodeValue(payload.root) };
}
// A record, an action and a bulk message read JSON only; a property's media type is checked by its own write, because a
// file column takes any. A request inside a batch that names no type has no body to this service.
function assertBodyMediaType(d, { method, route, headers, bodyBuffer, embedded }) {
  const type = headers['content-type'];
  if (!bodyBuffer.length || !BODY_METHODS.has(method) || (embedded && !type)) return;
  const { set, area } = payloadPlace(d, method, route);
  const named = route?.candidate && d.operations.has(route.candidate.name);
  if (area !== 'record' && !(method === 'POST' && (named || ACTION_ROUTES.has(route?.kind)))) return;
  if (route.kind === 'entity' && !entitySetNamed(d.store, route.set)) return;
  const name = /^\s*\{\s*"([^"]*)"/.exec(bodyBuffer.toString('utf8'))?.[1];
  assertPayloadMediaType(method, type, {
    set,
    area,
    name,
  });
}

// Answers one Web API request for a caller already authenticated. The HTTP path and $batch parts both come through here,
// and it returns a result rather than writing to the response.
// A segment after a set or a row that names an entity type is a cast of it, read as the set or row itself when it names
// their own type (live cov-odata-query cast.setSelf, cast.entitySelf, cast.setBase, cast.setUnrelated).
function castRoute(d, route, method) {
  if (route?.kind !== 'boundAction' || method !== 'GET') return route;
  if (route.name === 'crmbaseentity')
    throw new DataError('CustomState of ICrmEdmEntityType should be EntityMetadata', 400, 'InvalidRequest', {
      innerCode: '0x80040216',
    });
  const mappings = d.store.state.mappings ?? {};
  const own = entitySetMapping(mappings, route.set);
  if (!own || !Object.hasOwn(mappings, route.name) || mappings[route.name].entitySet == null) return route;
  if (route.name === own.logicalName) {
    const { name: _name, params: _params, ...rest } = route; // NOSONAR: binding is excluded from the rest object
    return {
      ...rest,
      kind: route.key == null ? 'collection' : 'entity',
      ...(route.key == null ? { key: undefined } : {}),
    };
  }
  // The activity tables derive from activitypointer, whose view answers their casts.
  if (own.logicalName === 'activitypointer') return route;
  throw new DataError(
    `The type 'Microsoft.Dynamics.CRM.${route.name}' specified in the URI is neither a base type nor a sub-type of the previously-specified type 'Microsoft.Dynamics.CRM.${own.logicalName}'.`,
    400,
    'InvalidRequest',
    { innerCode: '0x80060888', nosniff: false, repeatRequestId: false },
  );
}
// A write that has to wait for a row of another request begins again after it, from its bytes, so it decides on the rows as
// they are then (data.mjs startAgainAfterWait).
function handleDataRequest(d, request) {
  return request.method === 'GET' ? answerDataRequest(d, request) : oneMessage(d, () => answerDataRequest(d, request));
}
const oneMessage = ({ store }, fn) => (store.startAgainAfterWait ? store.startAgainAfterWait(fn) : fn());
function answerDataRequest(d, request) {
  request = { ...request, route: castRoute(d, request.route, request.method) };
  // The key of a row an operation is bound to is read before the operation (keyNameError).
  const bound = request.route?.kind === 'boundFunction' || request.route?.kind === 'boundAction';
  const named =
    bound && request.route.key != null && entitySetNamed(d.store, request.route.set)
      ? keyNameError(request.route.key)
      : null;
  if (named) throw named;
  const { route = {} } = request;
  const unrouted =
    namesNothing(d, route) || (route.key == null && boundNameUnknown(d, route, request.req?.method ?? request.method));
  assertQueryNames(request.url, { routed: !unrouted });
  const parameters = request.url.searchParams.has('tag') ? { tag: request.url.searchParams.get('tag') } : {};
  const run = () => withPluginRequestTag(d.store, parameters, () => handleTaggedDataRequest(d, request));
  const called = ['GET', 'POST'].includes(request.method) ? calledOperation(d, route, request.url) : null;
  const answer = () => reportOperationGap(d.store, called, (name) => operationSimulated(d, name), run);
  if (route.set !== 'EntityDefinitions' || request.method !== 'GET') return answer();
  const { url, path = url.pathname, headers = {}, caller } = request;
  // A kept answer skips the dispatch, not the privileges the request's own headers need.
  bypassRequestSettings(d, headers, caller);
  // Apply a batch part's context before the cache serializes it. Other links still name the listener.
  const origin = request.embedded ? partContextOrigin(url, request.origin) : request.origin;
  return d.definitionReads(
    {
      origin,
      apiVersion: route.version,
      odata401: !request.embedded && acceptsOData401(headers),
      path,
      search: url.search,
      headers,
    },
    origin === request.origin ? answer : async () => partOwnContext(await answer(), origin, request.origin),
    () => assertDefinitionRead(d, request.user, route.set),
  );
}
async function handleTaggedDataRequest(
  d,
  {
    method,
    url,
    route,
    headers = {},
    bodyBuffer = Buffer.alloc(0),
    user,
    caller,
    identity,
    prefer,
    origin,
    requestId,
    embedded = false,
    meta = {},
    onGone,
  },
) {
  const req = { method, headers };
  const c = { req, method, url, origin, requestId, prefer, meta };
  const { bypassCustomPlugins, bypassCustomAsync, bypassStepIds, systemParameters } = bypassRequestSettings(
    d,
    headers,
    caller,
  );
  assertBodyMediaType(d, { method, route, headers, bodyBuffer, embedded });
  const payload = payloadOf(d, method, headers, bodyBuffer, route);
  const body = payload?.body;

  const common = {
    req,
    embedded,
    onGone,
    origin,
    requestId,
    prefer,
    method,
    url,
    body,
    payload,
    bodyBuffer,
    user,
    caller,
    identity,
    bypassCustomPlugins,
    bypassCustomAsync,
    bypassStepIds,
    systemParameters,
  };
  // Any request to a known set is refused for a page size that is no 32-bit integer (live open7, open8 place.*).
  // A repeated $top is refused first (live open5 size.top).
  if (prefer?.maxPageSizeInvalid && !namesNothing(d, route) && c.url.searchParams.getAll('$top').length < 2)
    throw pageSizeError();
  const operated = await operationCall(d, route, common);
  if (operated) return operated;
  return dispatchTaggedRoute(d, c, route, common, body);
}

const namesNothing = (d, route) =>
  Boolean(route.set) &&
  !METADATA_SETS.has(route.set) &&
  !(route.candidate && d.operations.has(route.candidate.name)) &&
  entitySetOwner(d.store.state.mappings, route.set) === undefined;

// A boolean request header's value, lowercased; one that is no boolean (1 and 0 included) is refused before any write
// (live cov-writes writes.bypass-plugins-invalid, cov-writes-defs writes.mergelabels-temp-column.invalid, cov2-writes
// writes.bypass-plugins-numeric-one and writes.suppressdup-invalid-value).
function booleanHeader(headers, name, parameter) {
  const value = String(headers[name] ?? '')
    .trim()
    .toLowerCase();
  if (value && value !== 'true' && value !== 'false')
    throw new DataError(`${parameter} parameter should be a boolean`, 405, 'MethodNotAllowed', {
      httpStatus: 405,
      innerCode: '0x80060888',
      route: true,
    });
  return value;
}

function bypassRequestSettings(d, headers, caller) {
  // MSCRM.BypassCustomPluginExecution: true needs prvBypassCustomPlugins. MSCRM.BypassBusinessLogicExecution (a comma list)
  // needs prvBypassCustomBusinessLogic; CustomSync also skips the synchronous plug-in phase, as the header asks.
  const pluginsValue = booleanHeader(headers, 'mscrm.bypasscustompluginexecution', 'BypassCustomPluginExecution');
  booleanHeader(headers, 'mscrm.mergelabels', 'MergeLabels');
  booleanHeader(headers, 'mscrm.suppressduplicatedetection', 'SuppressDuplicateDetection');
  const plugins = pluginsValue === 'true';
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
      ETag: etag,
      'content-type': 'text/html; charset=utf-8',
      Allow: 'OPTIONS,GET,HEAD,POST',
    },
  };
}

// The metadata document is XML alone, and any $format asks for something else (live open25 document.*).
function assertDocumentType(accept, params) {
  const types = String(accept ?? '')
    .split(',')
    .map((item) => item.split(';')[0].trim().toLowerCase())
    .filter(Boolean);
  const xml = !types.length || types.some((type) => ['*/*', 'application/*', 'application/xml'].includes(type));
  if (xml && !params.has('$format')) return;
  throw new DataError(
    'A supported MIME type could not be found that matches the acceptable MIME types for the request.',
    415,
    'UnsupportedMediaType',
    {
      httpStatus: 415,
      innerCode: '0x80060888',
      nosniff: false,
      repeatRequestId: false,
      ...(xml || /json/i.test(accept) ? {} : { contentType: STREAMING_TYPE }),
    },
  );
}

// The document handlers refuse another verb themselves, with nosniff: the service document always, $metadata for an XML
// Accept (live cov-odata-query odata-query.method.head.serviceDocument, cov-operations operations.post-service-document and
// operations.head-metadata-document); without one the route refuses it (odata-query.method.head.metadata).
function documentMethodNotAllowed(c, route) {
  const refused = methodNotAllowed(c);
  const handled = route.kind === 'service' || (route.kind === 'metadata' && /xml/i.test(c.req.headers.accept ?? ''));
  if (handled) refused.headers['x-content-type-options'] = 'nosniff';
  return refused;
}

function dispatchMetadataRoute(d, c, route, { method, origin, url, prefer }) {
  if (route.kind === 'service') {
    // Native omits Expires on the service document and $metadata (see baseHeaders).
    const etag = d.metadata.etag();
    const imported = currentMetadataDocument(d.metadataDocument, etag);
    if (method === 'GET' && c.req.headers['if-none-match'] === etag) return metadataNotModified(etag);
    return method === 'GET'
      ? {
          status: 200,
          headers: { expires: undefined, ETag: etag },
          body: imported
            ? importedServiceDocument(imported, origin, route.version)
            : d.metadata.serviceDocument(origin, route.version),
        }
      : documentMethodNotAllowed(c, route);
  }
  // A POST is read as a request for the document first: a JSON Accept is refused as for GET (live cov-operations
  // post-metadata-document).
  if (method === 'POST') assertDocumentType(c.req.headers.accept, url.searchParams);
  if (method !== 'GET') return documentMethodNotAllowed(c, route);
  assertDocumentType(c.req.headers.accept, url.searchParams);
  const etag = d.metadata.etag();
  if (c.req.headers['if-none-match'] === etag) return metadataNotModified(etag);
  // A v8 service root answers the annotated document, with the same ETag; v9.0 and v9.1 answer the v9.2 one (live cov7-cross
  // cross.version-v90-metadata-document.v82, .v91 and the v9.0 step).
  const annotations =
    url.searchParams.get('annotations') === 'true' ||
    prefer.annotations === '*' ||
    String(route.version ?? '')
      .toLowerCase()
      .startsWith('v8.');
  const imported = currentMetadataDocument(d.metadataDocument, etag);
  return {
    status: 200,
    headers: { 'content-type': 'application/xml', expires: undefined, ETag: etag },
    body:
      (annotations ? imported?.annotatedDocument : imported?.document) ??
      d.metadata.csdl(origin, { webApi: true, annotations }),
  };
}

// A record read may be answered by what an earlier one kept (dataverse.readCache), else by a worker (dataverse.readWorkers).
function keptRecordCall(d, route, common) {
  const here = () => recordCall(d, route, common);
  if (!d.readCache && !d.readWorkers) return here();
  const request = { ...common, route, headers: common.req.headers };
  const answer = d.readWorkers ? () => d.readWorkers.read(request, here) : here;
  return d.readCache ? d.readCache.read(request, answer) : answer();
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
      assertUnqualifiedUnbound(route);
      assertActionCall(d, route, method);
      // The share actions are routed here; another verb finds no resource, as for every action.
      if (Object.hasOwn(SHARE_ACTIONS, route.name) && method !== 'POST') return notFound(c);
      if (method === 'POST' && Object.hasOwn(SHARE_ACTIONS, route.name))
        return messageSpan(d, { kind: 'action', message: route.name, input: () => ({ body }) }, () =>
          shareAction(d, c, route, common),
        );
      return unboundFunction(d, { ...c, origin, version: route.version }, route, common);
    case 'boundFunction':
      if (route.key != null) assertBesideStoredQuery(url.searchParams);
      return boundFunction(d, { ...c, origin, version: route.version }, route, common);
    // Parentheses-less bound calls parse as boundAction; the two router-owned functions accept both spellings.
    case 'boundAction':
      if (ROUTER_BOUND.has(route.name))
        return boundFunction(d, { ...c, origin, version: route.version }, route, common);
      if (BULK_ACTIONS.includes(route.name) && route.key == null) return bulkCall(d, route, common);
      return recordCall(d, route, common);
    case 'metadataEntity':
      return readDefinitions(d, common.user, route.set, () => metadataCall(d, c, route));
    default:
      return keptRecordCall(d, route, common);
  }
}

// Extension operations (dataverse-operations.mjs) answer before the built-in functions and actions. Returns null on a miss so
// the built-ins run. A name registered under another verb, binding or entity is a 404, as a wrong verb is for built-ins.
const entitySetNamed = (store, name) =>
  entitySetOwner(store.state.mappings, name) !== undefined || store.virtualTable?.(name)?.mapping?.entitySet === name;

// A platform operation's names and values are read before its row is looked up or its message runs.
function assertPlatformCall(d, route, common) {
  const unbound = route.kind === 'function' || (route.candidate && route.kind !== 'invalid');
  if (!unbound && route.kind !== 'boundFunction' && route.kind !== 'boundAction') return;
  let binding = 'unbound';
  if (!unbound) binding = route.key == null ? 'collection' : 'entity';
  let entity;
  if (!unbound) {
    const mapping = entitySetMapping(d.store.state.mappings, route.set);
    if (!mapping) return;
    entity = mapping.logicalName;
  }
  const { name, params } = route.kind !== 'function' && unbound ? route.candidate : route;
  if (unbound) assertNoQueryFunction(name);
  const signature = platformSignature({ name, kind: common.method === 'GET' ? 'function' : 'action', binding, entity });
  if (!signature) return;
  if (signature.kind === 'function') assertAliasValues(params, common.url.searchParams);
  assertOperationParameters(signature, {
    method: common.method,
    route,
    url: common.url,
    payload: common.payload,
    model: (d.recordHandlers ?? d.records)?.payloadModel,
    names: Object.keys(common.functionParameters ?? parseFunctionParameters(params, common.url.searchParams)),
    paramsText: params,
    references: (parameters) => assertFunctionReferences(parameters, params, common.url.searchParams, d.store),
    ieee754Compatible: dataverseHttpReaderContext({
      method: common.method,
      route,
      headers: common.req?.headers ?? {},
      bodyBuffer: common.bodyBuffer,
    })?.ieee754Compatible,
    now: stampMs(d.store, d.store.clock),
  });
}

// A read of a name no operation of the table has: the path of a set does not parse, and on a row it is a segment that does not
// exist (live open27 bound, rowBound, userBound).
function boundNameUnknown(d, route, method) {
  if (method !== 'GET' || (route.kind !== 'boundFunction' && route.kind !== 'boundAction')) return false;
  const mapping = entitySetMapping(d.store.state.mappings, route.set);
  if (!mapping) return false;
  const binding = route.key == null ? 'collection' : 'entity';
  const known = boundOperationKnown(d, route.name, binding, mapping.logicalName);
  if (!known && binding === 'entity') assertSharedSetBinding(d, route, mapping.logicalName);
  return !known && !(binding === 'collection' && BULK_ACTIONS.includes(route.name));
}

const boundOperationKnown = (d, name, binding, entity) =>
  ['function', 'action'].some(
    (kind) => platformSignature({ name, kind, binding, entity }) || d.operations.find({ name, kind, binding, entity }),
  );

// A set name two tables share routes to the newer one (dataverse-values.mjs entitySetOwner), while an operation bound to the
// older one still names a valid segment: the message is refused for the newer table's type (live cov2-operations-defs
// 1797636574826 temp-custom-api-bound-function and .missing-row, 400 0x80040800 naming the table created later).
function assertSharedSetBinding(d, route, entity) {
  const shadowed = untrackedValues(d.store.state.mappings ?? {}).some(
    (other) =>
      other?.entitySet === route.set &&
      other.logicalName !== entity &&
      boundOperationKnown(d, route.name, 'entity', other.logicalName),
  );
  if (shadowed)
    throw new DataError(
      `The '${route.name}' method does not support entities of type '${entity}'. MessageProcessorCache returned MessageProcessor.Empty. `,
      400,
      'InvalidRequest',
      { innerCode: '0x80040800' },
    );
}
// An action takes its parameters in its body: a read that names one with parameters has a key no action takes (live open30
// call.001).
// A publisher-prefixed name parses as a set with a key, which names the operation as its candidate (live cov2-operations
// custom-action-get-with-parameters).
function assertActionCall(d, route, method) {
  const call = route.kind === 'function' ? route : route.candidate;
  if (method !== 'GET' || !call?.name || !call.params?.trim()) return;
  if (route.kind !== 'function' && route.kind === 'invalid') return;
  const find = (kind) =>
    d.operations?.find({ name: call.name, kind, binding: 'unbound' }) ??
    platformSignature({ name: call.name, kind, binding: 'unbound' });
  if (
    BUILT_IN_FUNCTIONS.has(call.name) ||
    find('function') ||
    !(Object.hasOwn(SHARE_ACTIONS, call.name) || find('action'))
  )
    return;
  throw new DataError(
    `The request URI is not valid. The segment '${call.name}' cannot include key predicates, however it may end with empty parenthesis.`,
    400,
    'InvalidRequest',
    { innerCode: '0x80060888', route: true },
  );
}
function assertBoundName(d, route, { method }) {
  if (!boundNameUnknown(d, route, method)) return;
  if (route.key == null)
    throw new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
      innerCode: '0x80060888',
      route: true,
    });
  const given = route.kind === 'boundFunction' ? `(${route.params})` : '';
  throw unknownSegment(`Microsoft.Dynamics.CRM.${route.name}${given}`);
}

// The answer to a registered operation name that has no operation of this kind and binding.
function missingOperation(ops, route, common, { kind, binding, entity }) {
  // An action posted to the collection of a table it is not bound to is a path the service cannot parse; another verb finds
  // no resource.
  // A function of that name bound to the collection posted finds no resource (live operations-functions
  // RetrieveUnpublishedMultiple.savedquery.method).
  const other = () => ops.find({ name: route.name, kind: kind === 'action' ? 'function' : 'action', binding, entity });
  if (kind === 'action' && route.kind === 'boundAction' && binding === 'collection' && !other())
    return envelope(400, '0x80060888', 'Bad Request - Error in query syntax.', common.requestId);
  // On a row of another table the segment names nothing (live open echo.child); a function bound to this table posted
  // finds no resource (live operations-functions RetrieveTeamPrivileges.team.method).
  if (kind === 'action' && route.kind === 'boundAction' && !other()) {
    const segment = decodeURIComponent(common.url.pathname.split('/').at(-1));
    return envelope(404, '0x80060888', `Resource not found for the segment '${segment}'`, common.requestId);
  }
  // An operation bound to a table names nothing at the service root (live open29 plain.089).
  if (binding === 'unbound' && kind === 'function' && !other()) throw segmentNotFound(route.name);
  return notFound({ url: common.url, requestId: common.requestId });
}

// A namespace-qualified unbound operation finds no resource, whatever it names: functions, custom APIs, a name with no
// action and platform actions alike (live cov-operations ns-unbound-*, open53 POST.Microsoft.Dynamics.CRM.CreateMultiple,
// cov3-cross qualified-platform-unbound-action).
function assertUnqualifiedUnbound(route) {
  if (route.kind === 'function' && route.qualified) throw segmentNotFound(`Microsoft.Dynamics.CRM.${route.name}`);
}

// The operation a request calls: the Microsoft.Dynamics.CRM. segment after a set or a row, or the one segment at the
// service root that names no entity set.
function calledOperation(d, route, url) {
  if (route.kind === 'boundAction' || route.kind === 'boundFunction') return route.name;
  const [first, second] = pathSegments(url.pathname);
  return first && !second && !entitySetNamed(d.store, first.name) ? first.name : null;
}

/** Whether some call of the operation `name` is answered: by the registry or by this module. */
const operationSimulated = (d, name) =>
  d.operations.has(name) ||
  BUILT_IN_FUNCTIONS.has(name) ||
  Object.hasOwn(SHARE_ACTIONS, name) ||
  ROUTER_BOUND.has(name) ||
  BULK_ACTIONS.includes(name);

// A standard operation without a handler is a gap in the simulator, not the not-found of a mistyped name. A registered
// operation (a custom API, a platform provider) answers as usual whatever its name.
function assertSimulated(d, route, { url, method }) {
  if (method !== 'GET' && method !== 'POST') return;
  const name = calledOperation(d, route, url);
  const message = name && !d.operations.has(name) ? unsimulatedOperation(name) : null;
  if (message) throw new DataError(message, 501, 'LocalOperationNotSimulated');
}

// A message of an application the organization does not have names nothing, at the service root and on a row (recorded
// 2026-12-23, two runs, at the root).
function assertPresent(d, route, { url }) {
  const name = calledOperation(d, route, url);
  if (!name || !d.operations.absent?.(name)) return;
  if (route.kind !== 'boundAction' && route.kind !== 'boundFunction') throw segmentNotFound(name);
  throw unknownSegment(decodeURIComponent(url.pathname.split('/').at(-1)));
}

export async function operationCall(d, route, common) {
  const ops = d.operations;
  assertUnqualifiedUnbound(route);
  assertSimulated(d, route, common);
  assertPresent(d, route, common);
  assertActionCall(d, route, common.method);
  assertBoundName(d, route, common);
  assertPlatformCall(d, route, common);
  // A bound operation written without the Microsoft.Dynamics.CRM. prefix parses as a property of the entity row.
  if ((route.kind === 'property' || route.kind === 'member') && ops.has(route.segment)) {
    // A read of an action's name finds no resource either (live cov2-operations bound-custom-action-unqualified-get).
    const entity = entitySetMapping(d.store.state.mappings, route.set)?.logicalName;
    const readsFunction = ops.find({ name: route.segment, kind: 'function', binding: 'entity', entity }); // NOSONAR: custom registry lookup, not Array#find
    if (common.method === 'POST' || !readsFunction)
      return envelope(404, '0x80060888', `Resource not found for the segment '${route.segment}'`, common.requestId);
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
  // The URI parser's refusal: inside a $batch its part has no REQ_ID (live cov9-odata-query
  // filter.uppercaseGuidLiteral.batch.braced, a braced key).
  if (route.kind === 'invalid' && route.candidate)
    throw new DataError(route.message, 400, 'InvalidRequest', { innerCode: '0x80060888', route: true });
  if (!['function', 'boundFunction', 'boundAction'].includes(route.kind) || !ops.has(route.name)) return null;
  // The name is registered, so a bound route the operation cannot serve (unknown set, alternate key) is a 404, not a built-in.
  const unroutable = () => notFound({ url: common.url, requestId: common.requestId });
  const resolved = resolveOperationBinding(d, route, unroutable);
  if (resolved.response) return resolved.response;
  const { binding, entity } = resolved;
  const op = ops.find({ name: route.name, kind, binding, entity });
  if (!op) return missingOperation(ops, route, common, { kind, binding, entity });
  const target = operationTarget(d, op, resolved, common.identity);
  return runOperation(d, op, route, route.params, common, target);
}

function candidateOperation(d, route, common, kind) {
  const op = d.operations.find({ name: route.candidate.name, kind, binding: 'unbound' });
  if (op) return runOperation(d, op, route, route.candidate.params, common, undefined);
  // A wrong verb on a registered name falls to the set only when an entity set has that name; otherwise there is no route (native: 404, no code).
  if (entitySetNamed(d.store, route.candidate.name)) return null;
  return notFound(common);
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

// The id of the row an alternate key names, undefined for none.
function idByKey(d, mapping, keyText) {
  let keyed;
  try {
    keyed = d.store.findByKey(mapping, keyText, { readOnly: true });
  } catch {
    keyed = null; // an undeclared key names no row
  }
  return keyed?.[mapping.idColumn];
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
    // A key that is neither an id nor key values does not parse (live cov-operations retrieve-audit-details-own-row).
    if (!key)
      throw new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
        innerCode: '0x80060888',
        route: true,
      });
    id = key.id;
    if (!id && key.alternate) {
      id = idByKey(d, mapping, route.key);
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
    payload: common.payload,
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
    collectionActions: d.operations?.collectionActions,
    collectionFunctions: d.operations?.collectionFunctions,
    propertyOrder: d.propertyOrder,
    metadataOrders: new Map(),
    navigationOrder: d.navigationOrder,
    linkedNavigations: d.linkedNavigations,
    linkedCollections: d.linkedCollections,
    rowOperations: d.rowOperations,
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
  // A row below another output of a custom API or a process action (recorded 2026-12-22). The operation has run by then.
  if (result.nestsRow && fullMetadata(call)) throw unknownEntitySet();
  if (result.unwritable) throw result.unwritable;
  const jsonBody = result.body !== null && typeof result.body === 'object' && !Buffer.isBuffer(result.body);
  if (!jsonBody) return result;
  // Native operation responses are application/json; odata.metadata=minimal with no charset.
  return {
    ...result,
    body: (result.status ?? 200) < 300 ? withDeclaredContext(d, op, common, route, result.body) : result.body,
    headers: { 'content-type': JSON_CONTENT_TYPE, ...result.headers },
  };
}

// A platform operation answers with the context of its declared return type: its <Name>Response, or the entity set of
// the rows it returns (no projection); an answer of crmbaseentity rows keeps the context its handler gives.
function withDeclaredContext(d, op, common, route, body) {
  if (Array.isArray(body) || 'error' in body) return body;
  const signature = platformSignature({ name: op.name, kind: op.kind, binding: op.binding, entity: op.entity });
  const fragment = operationContext(signature, (logical) => d.store.state.mappings?.[logical]?.entitySet);
  if (!fragment) return body;
  const rest = { ...body };
  delete rest['@odata.context'];
  return { '@odata.context': contextUrl(common.origin, route.version, fragment), ...rest };
}

// Only an answer made of parts carries nosniff: a batch that is refused as a whole does not, whatever the fault.
async function batchCall(d, c, common) {
  try {
    return await answerBatch(d, c, common);
  } catch (error) {
    if (error && typeof error === 'object') error.details = { ...error.details, nosniff: false };
    throw error;
  }
}

// $batch: parts run in process under the caller verified for the batch; a changeset rolls back on failure (runAtomic).
// A JSON part with a body names its content type.
function assertPartContentType(d, parsed, { method, headers, body }, route) {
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
      { innerCode: '0x80048d19', dataverseReader: { position: 'record', reason: 'content-type-missing' } },
    );
  }
}
// A failed request of a $batch, as the log names it.
function failedPart(d, { index, method, url, status, error }, base) {
  const { path, operation } = batchTarget(url, base, (name) => d.operations?.has(name) === true);
  const set = parseDataverseRoute(path)?.set;
  let table = null;
  try {
    table = set ? d.store.resolveMapping(set).logicalName : null;
  } catch {
    // An unknown set names no table: the message says so.
  }
  return {
    ...error.permissionDiagnostic,
    path,
    itemIndex: index,
    operation: operation ?? method,
    table,
    errorCode: error.answeredCode ?? error.code,
    status,
    message: error.message,
  };
}
async function answerBatch(d, c, common) {
  // The media type is read before the method: a GET or DELETE without one is refused for it (live cov6-cross
  // cross.batch-get-method and .delete).
  const refused = refusedBatchType(c.req.headers['content-type']);
  if (refused)
    return {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'OData-Version': undefined, REQ_ID: c.requestId },
      body: { Message: refused },
    };
  if (c.method !== 'POST') return methodNotAllowed(c);
  const base = new URL('./', c.url).href;
  const parsed = parseBatch(c.req.headers['content-type'], common.bodyBuffer, { base });
  c.meta.batch = { parts: batchRequests(parsed), base };
  const runPart = async ({ method, url, headers, body }) => {
    const target = new URL(url);
    // A part that names a version the service does not serve is answered by the part (live cov2-cross
    // version-batch-part-other-version), without REQ_ID.
    const version = apiVersionProblem(target.pathname);
    if (version?.problem === 'unavailable')
      return {
        status: 501,
        headers: { 'Content-Type': JSON_CONTENT_TYPE },
        body: unavailableVersionBody(version.segment),
      };
    const route = parseDataverseRoute(target.pathname);
    if (!route || route.kind === 'unknown' || (route.kind === 'navigationMember' && method !== 'GET'))
      return envelope(
        404,
        '',
        `No HTTP resource was found that matches the request URI '${target.href}'.`,
        c.requestId,
      );
    if (route.kind === 'invalid' && !route.candidate) throw new DataError(route.message, 400, 'InvalidRequest');
    // A part that is itself a $batch is refused by name (live cov2-writes writes.batch-part-nested-batch).
    if (route.kind === 'batch')
      return envelope(400, '0x80060888', 'Nested batch requests are not supported.', c.requestId);
    // The Web API front end has no route for the SOAP endpoint or Global Discovery inside a batch: its own 404, without
    // REQ_ID or OData-Version (live cov7-cross cross.batch-part-soap-or-discovery-url and .discovery).
    if (route.kind === 'discovery' || route.kind === 'soap')
      return {
        status: 404,
        frontEnd: true,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: { Message: `No HTTP resource was found that matches the request URI '${target.href}'.` },
      };
    // A JSON item with a method the service has no route for finds no resource (live cov6-cross
    // cross.json-batch-unsupported-method-item: MERGE), without REQ_ID as a route failure.
    if (!METHODS.has(method)) {
      const missing = envelope(
        404,
        '',
        `No HTTP resource was found that matches the request URI '${target.href}'.`,
        c.requestId,
      );
      delete missing.headers.REQ_ID;
      return missing;
    }
    // A part's own OData-Version is checked as a top-level one is (live cov-writes writes.batch-part-odata-version).
    const partVersion = versionRefusal(headers['odata-version'], c.requestId);
    if (partVersion) {
      delete partVersion.headers.REQ_ID;
      return partVersion;
    }
    assertPartContentType(d, parsed, { method, headers, body }, route);
    // A part's own CallerObjectId / MSCRMCallerID impersonates for that part; without them the batch's principal acts.
    const partHeaders = { authorization: c.req.headers.authorization, ...headers };
    const impersonation = impersonatedUser(d, common.caller, partHeaders, c.requestId, { part: true });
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
      booleanHeader(partHeaders, 'mscrm.mergelabels', 'MergeLabels');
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
      // A part runs at once: its own Prefer: respond-async is not applied (live cov11-cross 1797705353232
      // cross.respond-async-in-batch-part, .changeset and .json: 200 with the output, no operation row).
      prefer: { ...parsePrefer(headers?.prefer), respondAsync: false },
      origin: c.origin,
      requestId: c.requestId,
      embedded: true,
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
      failure = {
        code: error?.code ?? error?.name,
        message: error?.message,
        permissionDiagnostic: error?.details?.permissionDiagnostic,
      };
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
    const target = new URL(part.url);
    result = partOwnContext(result, partContextOrigin(target, c.origin), c.origin);
    const collection = Array.isArray(result.body?.value);
    // A part that accepts OData 4.01 is still answered in 4.0 (live cov5-cross cross.batch-part-accept-metadata-and-maxversion).
    result = dataverseJsonResponse(
      encodeDataverseText(parseDataverseRoute(target.pathname), result),
      part.headers?.accept,
      d.typeLayout,
    );
    const body = result.body ?? undefined;
    // The part's error for its span (D-R3-8), read before the body becomes text; the part writer ignores the member.
    if (result.status >= 400) {
      const answered = answeredError(result);
      failure = failure ? { ...failure, answeredCode: answered?.code } : answered;
    }
    return {
      ...result,
      ...(collection ? { collection } : {}),
      body:
        body === undefined || typeof body === 'string' || Buffer.isBuffer(body)
          ? body
          : dataverseJson(body, result.headers?.['Content-Type'] ?? result.headers?.['content-type']),
      ...(failure ? { failure } : {}),
    };
  };
  // A changeset's contexts start with the batch's transaction facts (native batch: IsODataTransaction and count).
  // One that has to wait for a row when its parts are done begins again with the first.
  dispatch.transaction = (fn, { requests } = {}) =>
    oneMessage(d, () =>
      runAtomic(d.api, () => {
        d.store.pluginODataChangeset = { requestCount: requests };
        return fn();
      }),
    );
  const continueOnError = common.prefer.continueOnError;
  const traces = tracesOf(d);
  const root = traces?.enabled ? traces.current() : null;
  // ponytail: the whole batch takes one slot in the server's change queue, so no other write lands while a changeset runs
  // (one that arrives while a CLR step waits runs beside that step's write instead: besideWaitingStep).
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
  reportFailedItems(
    d,
    c,
    result.failures.map((failed) => failedPart(d, failed, base)),
  );
  // A failed batch names its failing part's error on the listener root (D-R3-4).
  if (root && result.status >= 400) recordHttpError(root, result.status, result.failure ?? {});
  // The batch answer names only the annotations it applied (live cov5-cross
  // cross.batch-part-accept-metadata-and-maxversion.top-level); return=representation and continue-on-error are not named
  // (live cov-writes writes.batch-outer-prefer-representation, cov2-writes writes.json-batch-continue-on-error).
  const applied = preferenceApplied({ annotations: common.prefer.annotations });
  // A batch that accepts OData 4.01 states it, while its parts stay 4.0 (live cov5-cross ...maxversion.top-level).
  const version = acceptsOData401(c.req.headers) ? { 'OData-Version': '4.01' } : {};
  return {
    ...result,
    headers: { ...result.headers, ...(applied ? { 'Preference-Applied': applied } : {}), ...version },
  };
}

// Managed identity endpoints (the server's hook) answer GET requests before any route, discovery or data path. They belong
// to programs on this computer: a public name has none.
function managedIdentityAnswer(d, c, path) {
  if (c.method === 'GET' && d.managedIdentity && !d.names.isPublic(c.origin)) {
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
  return undefined;
}
// The Graph user lookups (dataverse.graphUsers) check their own token, whose audience is Graph.
function graphRoute(d, c, path) {
  if (!d.settings.graphUsers || !GRAPH_PATH.test(path)) return null;
  c.meta.kind = 'graph';
  return graphAnswer({
    now: d.clock(),
    method: c.method,
    url: c.url,
    headers: c.req.headers,
    origin: c.origin,
    users: d.settings.users ?? [],
    verify: (bearer, audiences) => d.names.verifyGraph(bearer, c.origin, audiences),
  });
}
// The public name of the authority serves the sign-in and token endpoints, that of Microsoft Graph its user lookups, and
// neither anything else.
async function singlePurposeRoute(d, c) {
  if (!d.names.isAuthority(c.origin)) return graphRoute(d, c, c.url.pathname) ?? notFound(c);
  c.meta.kind = 'sts';
  return (await stsRoute(d, c)) ?? notFound(c);
}
async function route(d, c) {
  if (!d.names.servesData(c.origin)) return singlePurposeRoute(d, c);
  return organizationRoute(d, c);
}
async function organizationRoute(d, c) {
  const path = c.url.pathname;
  const managed = managedIdentityAnswer(d, c, path);
  if (managed) return managed;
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
  const graph = graphRoute(d, c, path);
  if (graph) return graph;
  // Both Prefer refusals below come after the bearer check on the Web API (live cov2-cross auth-missing-empty-maxpagesize,
  // auth-missing-malformed-prefer).
  if ((c.prefer.maxPageSizeEmpty || c.prefer.malformed) && API_PATH.test(path)) assertBearer(d, c);
  // An empty odata.maxpagesize fails before the service answers (live open6 size.*, open7 place.*).
  if (c.prefer.maxPageSizeEmpty && DATA_PLANE.test(path)) return emptyPageSize();
  // A malformed Prefer is answered before any routing, as Dataverse does for every Web API request.
  if (c.prefer.malformed) return preferMalformedResponse(c.prefer.malformed);
  // Extension routes (api.addRoute) answer before discovery, SOAP and the Web API, after the bearer check; the first match wins.
  const extension = (d.routes ?? []).find((entry) => entry.match(path, c.method));
  if (extension) {
    c.meta.kind = 'extension';
    return authenticated(d, c, (caller) => {
      booleanHeader(c.req.headers, 'mscrm.mergelabels', 'MergeLabels');
      return extension.handler(extensionContext(c, caller));
    });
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
  const version = apiVersionProblem(path);
  if (version) {
    c.meta.kind = 'data';
    return authenticated(d, c, () => apiVersionAnswer(version));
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
// transactions or inside an unmodified read, and expires at every commit. store.revision counts the commits and is the
// whole key: the overlay reads the source metadata and the state, which the epoch compares itself, and no site table, so
// the site part of dataRevision() (the key of a portal request in server.mjs, which a replaced portal moves) guards
// nothing here.
const requestMetadata = (d, fn) =>
  d.api?.readMetadata && d.store
    ? d.api.readMetadata(fn, {
        valid: () => !d.store.inTransaction() || d.store.isUnmodifiedRead(),
        revision: () => d.store.revision,
      })
    : fn();
const DATA_PLANE = /^\/api\/data\/v\d+(?:\.\d+)*(?:\/|$)/i;
const API_PATH = /^\/api\/data(?:\/|$)/i;
const PREFLIGHT_PATH = /^\/api\/(?:data|backgroundoperation)\//i;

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

// A bare $format=json asks for plain JSON whatever Accept names: the answer is minimal (live q17w-s7 p.single.23, .107).
const answeredType = (accept, url) =>
  /^json$/i.test(url?.searchParams.get('$format') ?? '') ? 'application/json' : acceptedType(accept, url);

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

// What the registered metadata document says about the members of an answer.
const documentFacts = ({ metadataDocument, operations }) => ({
  propertyOrder: documentPropertyOrder(metadataDocument),
  navigationOrder: documentNavigationOrder(metadataDocument),
  linkedNavigations: documentLinkedNavigations(metadataDocument),
  linkedCollections: documentLinkedCollections(metadataDocument),
  typeLayout: layeredTypeLayout(documentTypeLayout(metadataDocument)),
  // Without a registered document only the declared custom operations are known.
  rowOperations: documentRowOperations(metadataDocument) ?? ((entity) => operations?.rowOperations?.(entity) ?? []),
});

/** The answer of a data request in the form that its Accept and OData version headers ask for. */
const inAskedForm = (d, url, headers, result) =>
  dataverse401Response(
    dataverseJsonResponse(
      encodeDataverseText(url ? parseDataverseRoute(url.pathname) : null, result),
      answeredType(headers.accept, url),
      d.typeLayout,
    ),
    headers,
  );

/**
 * Record reads for a copy of an organization in another thread (dataverse-read-worker.mjs): the answer as it is sent, or
 * null for one that is not a plain 200.
 */
export function createRecordReader(deps) {
  const d = { ...deps, ...documentFacts(deps) };
  return async (route, common) => {
    const { status = 200, headers, body, ...rest } = await recordCall(d, route, common);
    if (status !== 200 || !body || Buffer.isBuffer(body)) return null;
    // A count is text already.
    if (typeof body === 'string') return { status, headers, body };
    const result = { status, headers, body, ...rest };
    return writtenAnswer(result.headers, inAskedForm(d, common.url, common.req.headers, result), JSON_CONTENT_TYPE);
  };
}

export function createDataverseHandler(deps) {
  const limits =
    deps.limits ??
    createServiceProtection({ ...deps.settings?.serviceProtection, clock: deps.elapsedClock ?? deps.clock });
  const d = {
    elapsedClock: deps.clock,
    tokenClock: deps.clock,
    ...deps,
    ...documentFacts(deps),
    change: deps.change ?? ((fn) => fn()),
    limits,
    definitionReads: createDefinitionReads({
      store: deps.store,
      metadata: deps.metadata,
      typeLayout: layeredTypeLayout(documentTypeLayout(deps.metadataDocument)),
      notModified: metadataNotModified,
    }),
    hostNames: allowedHostNames(deps.host ?? '127.0.0.1'),
    names: deps.names ?? createDataverseNames({ authority: deps.authority, tenantId: deps.tenantId }),
  };
  const log = deps.log ?? (() => {});
  // Every response write sits inside serve's try; a header that cannot be sent (for example a non-Latin-1 OData-EntityId)
  // becomes a Dataverse error envelope, and only if that write fails too does the connection drop.
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const serve = async (req, res) => {
    const requestId = randomUUID();
    const started = d.elapsedClock();
    const clientRequestId = req.headers['x-ms-client-request-id'];
    const proxied = acceptProxyForm(req);
    // A proxy request carries its own http address, which no https name can match: it keeps the loopback rule.
    const publicOrigin = proxied ? null : d.names.publicOriginOf(req.headers.host);
    const origin = publicOrigin ?? originOf(req, d.host, proxied);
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
      // Calls back when the client is gone before it had its answer.
      onGone: (fn) => res.once('close', () => res.writableFinished || fn()),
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
      d.requestLog?.add({
        at: started,
        requestId,
        method: req.method,
        path: c.url?.pathname ?? '',
        search: c.url?.search ?? '',
        operation: meta.operation,
        isOperation: (name) => d.operations?.has(name) === true,
        ...meta.batch,
        ...(meta.failedItems === undefined ? {} : { failedItems: meta.failedItems }),
        dataPlane: DATA_PLANE.test(c.url?.pathname ?? ''),
        admitted: meta.admitted,
        status: res.statusCode,
        ms: d.elapsedClock() - started,
        appId: meta.appId,
        userId: meta.userId,
        grant: meta.grant,
        kind: meta.kind,
        // The request's trace (D-M-4); null at trace level off.
        traceId: span?.traceId ?? null,
        spanId: span?.spanId ?? null,
      }),
    );
    const reply = (result) => {
      const answer = inAskedForm(d, c.url, req.headers, result);
      send(res, d.readCache ? d.readCache.written(answer, JSON_CONTENT_TYPE) : answer, requestId, {
        cors: wantsCors(req, origin) && !noCors(c),
        coding: webApiCoding(req),
        charset: webApiCharset(req),
      });
    };
    let result;
    try {
      if (!publicOrigin && req.headers.host !== undefined && !hostAllowed(req.headers.host, d.hostNames)) {
        result = {
          status: 403,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: 'Forbidden - Host name is not served by this simulator.',
        };
      } else if (String(req.url ?? '').length > MAX_URL_LENGTH) {
        result = urlTooLong();
      } else if (requestHeadBytes(req) > MAX_URL_LENGTH) {
        result = requestTooLong();
      } else {
        c.url = new URL(req.url ?? '/', origin);
        const refused = DATA_PLANE.test(c.url.pathname) ? refusedPath(c.url.pathname, invalidUrl) : null;
        c.writtenPath = c.url.pathname;
        if (DATA_PLANE.test(c.url.pathname) && !refused) c.url.pathname = servicePath(c.url.pathname);
        // A CORS preflight (Origin + Access-Control-Request-Method) and an anonymous OPTIONS answer 204. An authenticated
        // OPTIONS that is not a preflight is a 405 from the route, as Dataverse refuses it; an anonymous one without an Origin
        // is refused by the bearer check on the Web API (live cov2-cross options-anonymous-no-origin).
        const preflight =
          req.headers.origin !== undefined && req.headers['access-control-request-method'] !== undefined;
        const anonymousOptions =
          req.headers.authorization === undefined &&
          (req.headers.origin !== undefined || !API_PATH.test(c.url.pathname));
        const emptyOptions = req.method === 'OPTIONS' && (preflight || anonymousOptions);
        // Configured failures (dataverse.faults) come before authentication and the body: a failed request changes nothing.
        const fault =
          d.faults && !refused && !emptyOptions && d.names.servesData(origin) && DATA_PLANE.test(c.url.pathname)
            ? await d.faults.intercept({ method: c.method, pathname: c.url.pathname, requestId, span }, res)
            : null;
        // The connection ended without an answer: nothing is run or written.
        if (fault?.closed) {
          failure = fault.error ?? null;
          return;
        }
        if (refused) result = refused;
        else if (fault) result = fault.result;
        else if (emptyOptions) {
          meta.kind = 'options';
          // The recorded 200 preflight is the Web API's and the background operation status monitor's (live cov10-cross
          // 1797697671590 cross.background-monitor-cors-preflight); the token, discovery and sign-in paths keep the plain 204.
          result = preflight && PREFLIGHT_PATH.test(c.url.pathname) ? preflightAnswer(req) : { status: 204 };
        } else {
          // One request context per call: x-ms-correlation-request-id (when it is a plain token) or the request id correlates
          // the committed events, jobs and web hooks this request causes.
          const context = createRequestContext({
            organization: d.api ? { organizationId: d.organizationId, clock: d.clock, ids: d.api.ids } : null,
            correlationId: req.headers['x-ms-correlation-request-id'] ?? requestId,
            requestId,
            signal: d.closing,
            fromPage: fromPage(req.headers),
            traceId: span?.traceId ?? null,
            spanId: span?.spanId ?? null,
            webOrigin: publicOrigin && d.names.webOrigin(publicOrigin),
          });
          await d.names.prepare(req.headers.authorization);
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
        authorityOrigin: d.names.authorityOf(origin),
        tenantId: d.tenantId,
        logical: error?.details?.logical,
        method: c.method,
        errorStacks: d.observed?.dataverseErrorStacks,
        errorTemplates: d.errorTemplates,
        attributeErrorContext: dataverseAttributeErrorContext(error, d.observed, d.store),
      });
      // What routing refuses itself carries a service request id of its own beside REQ_ID (every such answer recorded, for
      // example live open19 option.054, open27 path.006, q17w-s7 p.options.15), and so does an answer that fails while it
      // is written (live open20 rowexpand.028, open23 expand.036, open29 full.030, open33 select.005).
      if (error?.details?.routing || result.unmetered)
        result.headers = { ...result.headers, 'x-ms-service-request-id': randomUUID() };
      log('dataverse request failed', {
        ...error?.details?.permissionDiagnostic,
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
    // A read names the annotations it applied, also where its answer has none (live open27 annotated, open28 fullAnnotated).
    if (
      req.method === 'GET' &&
      meta.kind === 'data' &&
      result.status >= 200 &&
      result.status < 300 &&
      DATA_PLANE.test(c.url?.pathname ?? '')
    ) {
      const applied = preferenceApplied({ annotations: prefer.annotations });
      if (applied && !Object.keys(result.headers ?? {}).some((name) => /^preference-applied$/i.test(name)))
        result = { ...result, headers: { ...result.headers, 'Preference-Applied': applied } };
    }
    // Every response for an authenticated caller carries the remaining service-protection headers; none reach unauthenticated ones.
    const withLimits =
      meta.userId && !result.unmetered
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
  metadataDocument = null,
  clock = systemClock,
  tls = null,
  records = null,
  log = null,
  extensions = EXTENSIONS,
  managedIdentity = null,
  organization: suppliedOrganization = null,
  beforeListen,
  traces = null,
  diagnostic = null,
  // The token signing pair of the authority (createAuthority signingKey); by default every listener generates its own.
  signingKey = null,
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
  ({ store, settings, clock } = organization);
  const {
    api,
    principals,
    metadata,
    changes,
    routes,
    limits,
    tokenClock,
    elapsedClock,
    tenantId,
    organizationId,
    environmentId,
    registry: operations,
    records: recordHandlers,
  } = organization;
  metadataFields = api.metadataFields;
  // The organization's captured metadata, for the messages that answer from it (RetrieveAllEntities).
  api.metadataDocument = metadataDocument;
  // A supplied organization (the runtime hosts) carries the runtime log; token refusals and listener events go there.
  log ??= api.log ?? (() => {});
  const servers = [];
  let tds, closing, names, readWorkers;
  const requests = new AbortController();
  const close = () =>
    (closing ??= (async () => {
      // A request that waits for a row ends with its listener (data.mjs claimRow).
      requests.abort();
      const results = await Promise.allSettled([
        Promise.resolve().then(() => names?.close()),
        Promise.resolve().then(() => tds?.close()),
        Promise.resolve().then(() => readWorkers?.close()),
        ...servers.map(closeServer),
      ]);
      if (ownsOrganization) await organization?.close();
      const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (failures.length) throw new AggregateError(failures, 'Dataverse transport cleanup failed.');
    })());
  try {
    const authority = createAuthority({
      tenantId,
      applications: () => companionApplications(organization, store.state.dataverse?.applications ?? []),
      federatedIssuers: () => store.state.dataverse?.federatedIssuers ?? settings.federatedIssuers,
      graphEnabled: () => settings.graphUsers === true,
      users: {
        byObjectId: principals.byObjectId,
        byDomainName: principals.byDomainName,
        list: () => store.tableRows('systemuser'),
        verifyPassword: (row, password) => {
          const record = store.state.dataverse?.passwords?.[row.systemuserid];
          return typeof password === 'string' && Boolean(record) && verifySecret(password, record);
        },
      },
      clock: tokenClock,
      signingKey,
      resourcesAt: (at) => names.resourcesAt(at),
      onUnknownClient: ({ clientId, grant }) =>
        log('dataverse token refused: unknown application', {
          clientId,
          grant,
          hint: 'No application registration has this client id. Registrations made in /_sim/ in dry run are kept in memory and end with a restart; declare it in dataverse.applications or register it again.',
        }),
      onRefusedClient: ({ clientId, grant, error }) => {
        const unset = organization.unsetSecrets?.().find((item) => item.appId === String(clientId).toLowerCase());
        log('dataverse token refused', { clientId, grant, error, hint: unset?.message });
      },
    });

    names = createDataverseNames({ settings, authority, tenantId, log, clock: store.clock, report: diagnostic });
    api.serviceOrigin = names.serviceOrigin;
    api.webOriginOf = names.webOrigin;

    const requestLog = createRequestLog({
      size: settings.requestLogSize,
      clock: elapsedClock,
      traces: () => traces ?? store.traces,
    });
    // This listener's own: the in-process handler of the model-driven host takes no simulated failures.
    const faults = createDataverseFaults({ rules: settings.faults, store, log });
    const readCache =
      settings.readCache && api.readRevision
        ? createReadCache({ store, revision: api.readRevision, traces: () => traces ?? store.traces })
        : null;
    readWorkers =
      settings.readWorkers && api.readRevision
        ? createReadWorkers({
            organization,
            count: settings.readWorkers,
            observed,
            metadataDocument,
            traces: () => traces ?? store.traces,
          })
        : null;
    const handle = createDataverseHandler({
      names,
      store,
      readCache,
      readWorkers,
      observed,
      errorTemplates,
      metadataDocument,
      change: api.change,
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
      tokenClock,
      elapsedClock,
      log,
      requestLog,
      managedIdentity,
      limits,
      traces,
      faults,
      closing: requests.signal,
    });

    await beforeListen?.(organization);
    const httpServer = dateResponses(
      keepIdleConnections(http.createServer({ maxHeaderSize: MAX_HEADER_SIZE }, handle)),
      store.clock,
    );
    servers.push(httpServer);
    await listen(httpServer, settings.port ?? 0, host).catch((error) => {
      throw explainPrivilegedPort(error, host);
    });
    const origin = listenerOrigin('http', host, httpServer.address().port);
    let tlsOrigin = null;
    if (tls) {
      const httpsServer = dateResponses(
        keepIdleConnections(https.createServer({ ...tls, maxHeaderSize: MAX_HEADER_SIZE }, handle)),
        store.clock,
      );
      servers.push(httpsServer);
      await listen(httpsServer, settings.tlsPort ?? 0, host);
      tlsOrigin = listenerOrigin('https', host, httpsServer.address().port);
    }
    names.listening([origin, tlsOrigin].filter(Boolean), [new URL(origin).hostname]);
    void names.checkTime();
    // On by default (Enable TDS endpoint); port 0 is ephemeral. Started last: the STS URL needs the HTTPS origin.
    // Listens and signs in even when disabled: the endpoint then refuses every query. The local setting and the
    // organization row can each switch it off.
    const tdsSettings = settings.tds ?? { enabled: true, port: 0 };
    const tdsSetting = () => (typeof tdsSettings.enabled === 'function' ? tdsSettings.enabled() : tdsSettings.enabled);
    // Loaded with the first organization that listens: a process that only imports this module starts no endpoint.
    const { startDataverseTds } = await import('./dataverse-tds.mjs');
    tds = await startDataverseTds({
      store,
      names,
      publicOrigins: names.publicOrigins,
      principals,
      records: recordHandlers,
      limits,
      metadataFields,
      clock,
      elapsedClock,
      origin,
      tlsOrigin,
      tenantId,
      version: settings.version,
      tls,
      host,
      port: tdsSettings.port,
      enabled: () => tdsSetting() !== false && organizationAllowsTds(store),
      traces: traces ?? store.traces,
      fieldSecurity: () => api.fieldSecurity ?? null,
      organizationName: settings.organizationUniqueName ?? settings.uniqueName,
    });
    api.tdsPort = tds?.port ?? null;
    // Written once every listener is up: a start that fails must not replace the keys of an authority that runs.
    if (settings.authorityFor?.keysFile) await publishKeys(settings.authorityFor.keysFile, authority.jwks());
    // The address an access refusal names for the record (dataverse-security.mjs accessDenied).
    Object.defineProperty(api, 'webOrigin', {
      configurable: true,
      get: () => currentRequest()?.webOrigin ?? origin,
    });
    // Who calls an HTTP Request trigger (sim-flow-routes.mjs): a token of this tenant for the flow service.
    api.flowCaller = async (header) => {
      await names.prepare(header);
      const verdicts = [origin, tlsOrigin, ...names.publicOrigins]
        .filter(Boolean)
        .map((at) => names.verify(header, at, FLOW_SERVICE_AUDIENCES));
      let verdict = verdicts.find(({ ok }) => ok) ?? verdicts[0];
      // Another audience counts only in a token that the authority signed.
      if (verdict.reason === 'audience' && !names.signedBy(header).signed(String(header).replace(/^Bearer\s+/i, '')))
        verdict = { ok: false, reason: 'signature' };
      // The list of allowed users takes e-mail addresses, which can differ from the sign-in name in the token.
      return verdict.ok
        ? { ...verdict, email: principals.byObjectId(verdict.claims.oid)?.internalemailaddress ?? null }
        : verdict;
    };

    return {
      origin,
      tlsOrigin,
      authority: `${names.authorityOf(origin)}/${tenantId}`,
      // Where the token endpoints of this organization's users are: this listener, or the trusted authority.
      authorityOrigin: names.authorityOf(origin),
      trustedAuthority: Boolean(settings.trustedAuthority),
      publicOrigins: openedOrigins(settings),
      nameFindings: dataverseNameFindings(settings),
      tenantId,
      organizationId,
      tdsPort: api.tdsPort,
      servers,
      // Re-seeds the registrations and security rows after a store reset. Runs store transactions only, never `change`,
      // so it can be called from inside the server's change queue (its /reset handler does).
      organization,
      reseed: organization.reseed,
      requests: requestLog.entries,
      requestLog,
      faults,
      issueManagedIdentityToken: (request) =>
        authority.issueManagedIdentityToken({
          ...request,
          origin: names.issuerFor(request.resource) ?? request.origin,
        }),
      // The kept answers of repeated reads (dataverse.readCache); null when they are off.
      readCache,
      // The threads that answer record reads (dataverse.readWorkers); null when there are none.
      readWorkers,
      // Code apps (code-apps-http.mjs authorityTokenIssuer) mint staff tokens for this origin through the same authority.
      issueAccessToken: authority.issueAccessToken,
      // simulator.applicationToken(): only of this runtime's own authority, while its listeners run.
      applicationToken: ({ appId, resource = origin }) => {
        if (closing) throw new DataError('The local runtime is shutting down.', 503, 'HostEnded');
        if (settings.trustedAuthority)
          throw new DataError(
            'The tokens of this runtime come from the authority of another runtime (dataverse.trustedAuthority): ask there.',
            400,
            'DATAVERSE_TRUSTED_AUTHORITY',
          );
        return authority.issueApplicationToken({ origin: names.issuerFor(resource) ?? origin, appId, resource });
      },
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
