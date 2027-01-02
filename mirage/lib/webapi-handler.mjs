import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readRawBody } from './http-body.mjs';
import { isPortalEntityDefinitionsPath, portalEntityDefinition } from './portal-entity-definitions.mjs';
import { rejectedGatewayProperty } from './webapi-gateway-fields.mjs';
import { globalMetadataVersion } from './metadata-version.mjs';
// Local Power Pages portals Web API (/_api) over the simulator data store.
//
// Routes, system query options, annotations, writes and the error envelope
// follow the Power Pages Web API documentation (power-pages/configure:
// web-api-overview, read-operations, write-update-delete-operations,
// web-api-http-requests-handle-errors) and, where Power Pages passes requests
// through, the Dataverse Web API.
import { isExactNumeric, parseExactJson, stringifyExactJson } from './exact-numeric.mjs';
import { permissionRules } from './permission-rules.mjs';
import { preparePortalFetchXml } from './portal-fetchxml.mjs';
import { assertPortalFetchConvertible, portalFetchQueryFault } from './portal-fetch-conversion.mjs';
import { parseDataverseTop, topNumber } from './dataverse-top.mjs';
import { DataError } from './data-error.mjs';
import { PLATFORM_OPERATIONS } from './dataverse-operation-contracts.mjs';
import { EXPAND_PAGING_MESSAGE, serializeExpand } from './dataverse-expand.mjs';
import { ROUTE_KEY } from './dataverse-url.mjs';
import { annotationMatcher, parsePrefer as parseDataversePrefer, preferMalformedResponse } from './dataverse-odata.mjs';
import { parseEntityReference, parseKeySegment } from './entity-reference.mjs';
import {
  parseFetchXml,
  parseXmlDocument,
  planFetch,
  structuralIntersects,
  webApiPagingCookie,
  xmlEscapeAttribute,
} from './fetchxml-engine.mjs';
import { compilePermissionFetchXml, isAnonymous, opensEveryRow, unlinkedScopeGrant } from './permission-query.mjs';
import {
  expandTree,
  isNested,
  isRecordedNesting,
  keyedQueries,
  listJoins,
  nestedTables,
  refusedByKey,
} from './odata-expand-query.mjs';
import { permissionGrantColumn } from './odata-permission-query.mjs';
import { prepareODataPage } from './odata-paging.mjs';
import {
  applyPaths,
  checkOperandTypes,
  expressionPaths,
  parseApply,
  createExpandParser,
  parseExpand as parseODataExpand,
  parseODataExpression,
  parseOrderBy,
  parseSelect,
} from './odata-query.mjs';
import { createWebApiFormatter } from './webapi-format.mjs';
import { baseCurrency } from './record-currency.mjs';
import { POWER_PAGES_TABLES, WEBAPI_UNSUPPORTED_TABLES } from './platform-tables.mjs';
import { webApiFetchPolicy, webApiPolicy } from './webapi-policy.mjs';
import { entitySetOwner, fieldKind, GUID_PATTERN, isLookupProperty, own } from './dataverse-values.mjs';
import {
  contentDisposition,
  fileColumnDisposition,
  fileNameHeader,
  frontEndAnswers,
  siteHeaders,
} from './response-headers.mjs';
import { ATTACHMENT_COLUMNS } from './dataverse-files.mjs';
import {
  attachODataReaderDetails,
  attachODataJsonSource,
  odataNumberLexemes,
  odataRootDetails,
  observedODataInnerMessage,
} from './webapi-error-details.mjs';
import { appendObservedWebApiErrorTemplate } from './webapi-error-templates.mjs';
import { recordHttpError } from './trace-store.mjs';
import { observedValue } from './observed-settings.mjs';

// One private continuation signing key per running store. Browser verification tokens can have a separate lifetime.
const pagingKeys = new WeakMap();
function pagingKey(store) {
  let key = pagingKeys.get(store);
  if (!key) {
    key = randomBytes(32);
    pagingKeys.set(store, key);
  }
  return key;
}

const WEBAPI_COUNT_LIMIT = 5000;
const ROUTE = new RegExp(
  String.raw`^([A-Za-z_]\w*)(?:\(${ROUTE_KEY}\))?(?:/([A-Za-z_]\w*|\$count)(?:\(${ROUTE_KEY}\))?)?(?:/(\$ref|\$value|\$count))?$`,
);
const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const UNSUPPORTED_OPTIONS = new Set(['$skip', '$search', '$compute', 'savedQuery', 'userQuery']);
// The OData system query options in their canonical (lower) case.
const SYSTEM_OPTIONS = new Set([
  '$select',
  '$filter',
  '$orderby',
  '$top',
  '$expand',
  '$count',
  '$skiptoken',
  '$apply',
  '$skip',
  '$search',
  '$compute',
]);
// The parameters the portal reads on a collection or keyed read. Any other name is refused by name before the
// duplicate check: 400 9004010B "The <name> query parameter is not supported" (dec17-portal
// r12-spare-query-forms-a-1797704164279 and -b-1797704244209 unknown-query-parameters: _, $format, $foo, x and x=1&x=1,
// on the collection, the keyed read and a FetchXML read). A parameter alias (@name) reaches the query
// (spare-more2-a-1797640261018 and spare-more2-b-1797640448536). A segment without "=" has no name: the message keeps its
// placeholder (r12-spare-pcf-options-a-1797704316242 and -b-1797704357623, a raw & inside a $filter literal). A DELETE
// of a row is refused in the same way, also when there is no such row, and so are a create in a table and a change of a
// row, which then write nothing (recorded 2026-12-24, two runs). A PUT and a write through a navigation were not recorded.
const READ_PARAMETERS = new Set([...SYSTEM_OPTIONS, 'fetchXml', 'fetchxml']);
const PARAMETER_CHECKED_ROUTES = new Map([
  ['GET', ['collection', 'entity']],
  ['POST', ['collection']],
  ['PATCH', ['entity']],
  ['DELETE', ['collection', 'entity']],
]);

function unreadParameter(url, method) {
  const routes = PARAMETER_CHECKED_ROUTES.get(method);
  if (!routes) return undefined;
  let kind;
  try {
    kind = parseWebApiRoute(url.pathname, { trailingSlash: true }).kind;
  } catch {
    return undefined;
  }
  if (!routes.includes(kind)) return undefined;
  for (const segment of url.search.slice(1).split('&')) {
    if (!segment) continue;
    if (!segment.includes('=')) return '{0}';
    const [name] = new URLSearchParams(segment).keys();
    // "=1" has an empty name, which is not refused; the parameters after it still are.
    if (name && !name.startsWith('@') && !READ_PARAMETERS.has(name)) return name;
  }
  return undefined;
}

// The tag of a create or an update, which Dataverse hands to its plug-ins, is refused by name (recorded 2026-12-24, two
// runs): nothing is written. The headers `tag` and `MSCRM.tag` are ignored.
const writesTag = (url, method, { kind }) =>
  ['POST', 'PATCH'].includes(method) && ['collection', 'entity'].includes(kind) && url.searchParams.has('tag');

// An empty or blank $filter, or an empty $orderby on a collection, reaches the service, which refuses it: 400 9004010D,
// cdscode 0x80060888; an empty $select or $expand is ignored (dec17-portal r12-spare-query-forms-a-1797704164279 and
// -b-1797704244209 empty-option-values, the keyed $filter included).
function assertNoEmptyOption(params, names) {
  const empty = names.find((name) => params.has(name) && params.get(name).trim() === '');
  if (empty)
    throw new DataError(`The query option ${empty} has no value.`, 400, 'EmptyQueryOption', {
      phase: 'backend',
      innerCode: '0x80060888',
    });
}
const unsupportedRoute = (segment) =>
  new DataError(`The portal Web API does not serve GET ${segment}.`, 400, 'UnsupportedQuery', { segment });
// The local /_api response contract omits
// OData-Version or Preference-Applied header; cache-control no-cache with Pragma and
// Expires (ASP.NET's no-cache pair); and the site's HTTP/* headers as portal pages carry
// them (siteHeaders: the site Content-Security-Policy, X-Frame-Options, ...), the platform
// default policy with a fresh nonce on every answer (observed defaultContentSecurityPolicy).
// No X-Content-Type-Options unless the site defines it: no answer of the three dec17-portal
// sites carries one (74 runs, every route and status); a file download adds it
// (sendFileColumnResponse).
const CACHE_HEADERS = Object.freeze({
  'cache-control': 'no-cache',
  pragma: 'no-cache',
  expires: '-1',
});
// Every hosted /_api response carries x-ms-request-id. A JSON answer to a GET, success or error of any status (200, 204,
// 400, 403, 404 and 500), also names it as the correlation id of its Server-Timing header; an answer to a write (POST,
// PUT, PATCH, DELETE; 204 or error, the chunked-upload 500 included) carries the response code alone; a text or binary
// answer has none (hosted session F1, runs a, b, a2 and b2: odata-shapes, predefined, refs, files, nav-followup).
export const correlationHeaders = (status, { json = true, method = 'GET', id = randomUUID() } = {}) => {
  if (!json) return { 'x-ms-request-id': id };
  const timing =
    method === 'GET' || method === 'HEAD'
      ? `response-code; desc=${status}, correlationId; desc=${id}`
      : `response-code; desc=${status}`;
  return { 'x-ms-request-id': id, 'server-timing': timing };
};
const apiHeaders = (portal) => ({
  ...siteHeaders(portal ?? {}, { freshNonce: true }),
  ...CACHE_HEADERS,
  ...portal?.observed?.headers?.webApi,
});
// Errors raised while Power Pages validates OData query options answer
// 400 9004010A with a generic message on the platform (unknown columns, invalid
// $filter, $expand or paths through a non-navigation property), as does an
// entity set that names no Dataverse table.
const QUERY_CODES = new Set([
  'InvalidAttribute',
  'UnsupportedQuery',
  'InvalidQuery',
  'MissingRelationship',
  'DuplicateQueryOption',
  'UnknownEntitySet',
  'UnsupportedKeySyntax',
  'UnreadableRouteSegment',
]);
const queryPhase = (error) => {
  // These are Dataverse execution budgets, including permission-generated
  // joins. They must retain the CDS error envelope rather than being reported
  // as a portal OData grammar failure.
  if (
    ['0x8004430c', '0x8004430d'].includes(String(error?.details?.innerCode).toLowerCase()) &&
    error.details.phase == null
  )
    error.details = { ...error.details, phase: 'backend' };
  if (error && QUERY_CODES.has(error.code) && error.details?.phase == null)
    error.details = { ...error.details, phase: 'query' };
  return error;
};

const unreadableSegment = () =>
  new DataError('The request URI is not valid.', 400, 'UnreadableRouteSegment', { phase: 'query' });
const notFound = (segment) =>
  new DataError(`Resource not found for the segment ${segment}.`, 404, 'ResourceNotFound', { segment });
const unknownSet = (segment) =>
  new DataError(`No Dataverse table has the entity set name ${segment}.`, 400, 'UnknownEntitySet', {
    segment,
    phase: 'query',
  });
const methodNotAllowed = (method, target, platform) =>
  new DataError(
    `The HTTP method '${method}' is not allowed for ${target}.`,
    405,
    'MethodNotAllowed',
    platform ? { platform } : {},
  );
// The platform's own refusal of an unmapped method, sent in the CDS envelope with the OData
// wrapper (dec17-portal method-put-entity, method-delete-collection, method-post-entity-key, two runs).
const platformMethodRefusal = (t, method, kind) => {
  if (kind === 'collection')
    return { code: '', message: `The requested resource does not support http method '${method}'.` };
  if (method === 'PUT') return { code: '0x80060888', message: `Operation not supported on ${t.mapping.logicalName}` };
  return { code: '0x80060888', message: `Unmapped Request found, PathTemplate:~/entityset/key, HttpVerb:${method}` };
};
const badRequest = (message, code = 'InvalidRequest', innerCode = '0x80040203') =>
  new DataError(message, 400, code, { innerCode });

/** Parse the path after /_api/ into a Web API resource description. */
export function parseWebApiRoute(pathname, { trailingSlash = false } = {}) {
  let path;
  try {
    path = decodeURIComponent(String(pathname).replace(/^\/_api\//, ''));
  } catch {
    throw badRequest('The request URI is not valid.', 'InvalidRoute', '0x0');
  }
  if (/^cloudflow(?:\/|$)/i.test(path)) return { kind: 'cloudflow', path };
  // The portal routes a trailing slash to the same resource: /_api/accounts/ and /_api/accounts(<id>)/ answer as
  // without it (dec17-portal route-trailing-slash, two runs). The bare /_api/ root keeps its own answer.
  if (trailingSlash) {
    let end = path.length;
    while (end > 0 && path[end - 1] === '/') end--;
    if (end > 0) path = path.slice(0, end);
  }
  // A first segment that is no OData identifier is an unreadable request, not a missing resource (dec17-portal lab-more
  // paging-under-parent-scope:page2, runs a and b: /_api/pqgap-no-next-link answered 400 9004010A).
  if (/^[^/(]*[^\w./(]/.test(path) && !path.startsWith('$')) throw unreadableSegment();
  const match = ROUTE.exec(path);
  if (!match) throw notFound(path.split(/[/(]/)[0] || path);
  const [, set, rawKey, segment, navigationKey, tail] = match;
  const key = rawKey != null && rawKey.trim() !== '' ? rawKey.trim() : null;
  assertV4RouteKeys(key, navigationKey);
  return key == null
    ? collectionRoute(set, segment, navigationKey, tail)
    : keyedRoute(set, key, segment, navigationKey, tail);
}

function assertV4RouteKeys(key, navigationKey) {
  // The OData v2/v3 key literal guid'…' isn't OData v4 syntax: the platform rejects it
  // while parsing the URL, 400 9004010A, before any permission check. An integer literal is no key of a GUID-keyed
  // table either (dec17-portal spare-more key-not-guid and innererror-on, runs a and b: 400 9004010A), nor a GUID in braces
  // (dec17-portal spare-more2-a-1797640261018 and spare-more2-b-1797640448536 key-with-braces: 400 9004010A).
  for (const literal of [key, navigationKey])
    if (literal != null && (/^\s*guid'/i.test(literal) || /^\s*-?\d+\s*$/.test(literal) || /^\s*\{/.test(literal)))
      throw new DataError(
        `The key ${literal.trim()} uses OData v3 syntax; OData v4 GUID keys are bare.`,
        400,
        'UnsupportedKeySyntax',
        {
          segment: literal.trim(),
          phase: 'query',
        },
      );
}

function collectionRoute(set, segment, navigationKey, tail) {
  if (segment === '$count' && navigationKey == null && !tail) return { kind: 'count', set };
  if (segment == null && !tail) return { kind: 'collection', set };
  throw notFound(segment ?? tail);
}

function keyedRoute(set, key, segment, navigationKey, tail) {
  if (segment == null) {
    if (tail) throw notFound(tail);
    return { kind: 'entity', set, key };
  }
  if (segment === '$count') throw notFound(segment);
  if (navigationKey != null) {
    if (tail === '$ref') return { kind: 'ref', set, key, segment, targetKey: navigationKey.trim() };
    if (!tail && navigationKey.trim())
      return { kind: 'keyedNavigation', set, key, segment, targetKey: navigationKey.trim() };
    throw notFound(tail ?? segment);
  }
  if (tail === '$ref') return { kind: 'ref', set, key, segment };
  if (tail === '$value') return { kind: 'value', set, key, segment };
  if (tail === '$count') return { kind: 'navcount', set, key, segment };
  return { kind: 'member', set, key, segment };
}

/** Prefer header: include-annotations value (null when absent) and return=representation. */
export function parsePrefer(header) {
  const text = Array.isArray(header) ? header.join(',') : String(header ?? '');
  const annotations = /(?:^|[,;\s])odata\.include-annotations\s*=\s*(?:"([^"]*)"|([^,;\s"]*))/i.exec(text);
  return {
    annotations: annotations ? (annotations[1] ?? annotations[2] ?? '') : null,
    representation: /(?:^|[,;\s])return\s*=\s*representation(?:$|[,;\s])/i.test(text),
  };
}

const stripAnnotations = (value, include) => {
  if (Array.isArray(value)) return value.map((item) => stripAnnotations(item, include));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const at = key.indexOf('@');
    const term = at < 0 ? null : key.slice(at + 1);
    if (term != null && !term.startsWith('odata.') && !include(term)) continue;
    out[key] = item && typeof item === 'object' ? stripAnnotations(item, include) : item;
  }
  return out;
};

const siteSetting = (settings, name) => {
  if (!settings) return undefined;
  if (own(settings, name)) return settings[name];
  const key = Object.keys(settings).find((item) => item.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : settings[key];
};
const settingTrue = (settings, name) =>
  String(siteSetting(settings, name) ?? '')
    .trim()
    .toLowerCase() === 'true';

const POLICY_CODES = new Set([
  'WebApiFieldNotEnabled',
  'WebApiPrivateField',
  'WebApiColumnPermissionDenied',
  'WebApiFieldsNotConfigured',
  'WebApiColumnsViewUnresolved',
]);
const DEFAULT_INNER_CODES = {
  UnsupportedQuery: '0x0',
  InvalidQuery: '0x0',
  DuplicateQueryOption: '0x0',
  MissingRelationship: '0x0',
  QueryParamNotSupported: '0x80060888',
  InvalidPagingToken: '0x80060888',
  NotFound: '0x80040217',
  InvalidLookup: '0x80040217',
  DuplicateRecord: '0x80040237',
  PreconditionFailed: '0x80060882',
  PluginValidation: '0x80040265',
};

// innererror.type of each error code. Observed natively, with
// innererror on every error: 9004010A UnexpectedError,
// 9004010E ConfigurationResourceNotSupported, 9004010C ResourceDoesNotExists and
// 90040120 EntityPermissionReadIsMissing. The others are the documented error names
// (web-api-http-requests-handle-errors: the error code table and the 405 error types).
const ERROR_TYPES = Object.freeze({
  '9004010A': 'UnexpectedError',
  // Hosted session F1 (2026-11-26) with Webapi/error/innererror: $skip, $search, $compute, savedQuery and userQuery.
  '9004010B': 'QueryParamNotSupported',
  '9004010E': 'ConfigurationResourceNotSupported',
  90040120: 'EntityPermissionReadIsMissing',
  // Hosted session F7 (2026-11-27): the wildcard column list refusal.
  90040122: 'WebApiUnAuthorizedAccess',
  '900400FF': 'NoAttributesForTableCreate',
  90040100: 'InvalidAttribute',
  90040101: 'AttributePermissionIsMissing',
  // Recorded with the binds of a lookup and the creates of the same visitors (replay suite upstream-bind-rights).
  90040102: 'EntityPermissionWriteIsMissingDuringUpdate',
  90040103: 'EntityPermissionCreateIsMissing',
  90040104: 'TablePermissionDeleteIsMissing',
  90040105: 'TablePermissionAppendIsMissngDuringAssociationChange',
  90040106: 'EntityPermissionAppendToIsMissingDuringAssociationChange',
  90040107: 'HttpAntiForgeryException',
  90040109: 'MissingPortalSessionCookie',
  '9004010C': 'ResourceDoesNotExists',
  '9004010D': 'CDSError',
  InvalidOperation: 'InvalidOperation',
});

/**
 * Map a simulator error to the Power Pages error envelope { error: { code, message } }.
 * The site setting Webapi/error/innererror decides about innererror: without it no error has one, and with true each
 * refusal has one, as recorded (observed.webApiInnerError "all-errors", the default): code and message repeat
 * the outer error with its type (ERROR_TYPES, or null for a code without a name); Dataverse failures (CDSError, 9004010D)
 * keep the Dataverse code and message that portal scripts read for plugin messages, without a type. "dataverse-errors"
 * limits it to the Dataverse failures.
 * The simulator's own classification travels in the X-Sim-Error-Code response header.
 */
export function webApiErrorResponse(
  error,
  {
    innerError = false,
    innerErrorScope = 'all-errors',
    // The text of every hosted capture since 2026-11-08 (the demo site, hosted session F1); hosted session F1 also sent
    // error.cdscode on a Dataverse failure without the inner error setting (400 0x80060888 for a bad $filter literal).
    cdsErrorMessage = 'Common Data Service error occurred.',
    cdsErrorCode = 'cdscode',
    // Hosted session F4 (paqvilo-developer hosted-f4 swap runs a and b): every refused token answers 401 "Request validation
    // failed : " with its own reason; "cookie-mismatch-403" keeps the former local answer.
    antiForgery = 'decryption-401',
    errorStacks = 'diagnostic',
    errorTemplates,
    errorMethod,
    errorEntitySet,
    selfNnPermissionErrors,
  } = {},
) {
  const status = Number(error?.status ?? error?.statusCode) || 500;
  const internal = error?.code == null ? null : String(error.code);
  const details = error?.details ?? {};
  const headers = internal ? { 'X-Sim-Error-Code': internal } : {};
  const everyError = innerErrorScope === 'all-errors';
  // The 500 9004010A of a request that the portal cannot process has none, also with the site setting (recorded on two sites
  // for an unknown FetchXML column, and 2026-12-24 for a query over a limit), while the 400 with that code has one.
  const hidden = details.hideInner || unexpectedRequestStatus(internal, details) === 500;
  const respond = (httpStatus, code, message, inner) => {
    const body = { error: { code, message } };
    if (innerError && everyError && !hidden)
      body.error.innererror = {
        code: inner?.code ?? code,
        message: inner?.message ?? message,
        ...(code === '9004010D' ? {} : { type: ERROR_TYPES[code] ?? null }),
      };
    else if (innerError && inner && !hidden) body.error.innererror = { code: inner.code, message: inner.message };
    return { status: httpStatus, body, headers };
  };
  return (
    providerErrorResponse({ internal, status, details, respond, cdsErrorMessage, cdsErrorCode }) ??
    transportErrorResponse({ internal, status, error, details, respond, cdsErrorMessage, cdsErrorCode }) ??
    requestErrorResponse({ internal, status, error, details, respond }) ??
    permissionErrorResponse({ internal, details, respond, selfNnPermissionErrors }) ??
    authenticationErrorResponse({ internal, error, respond, antiForgery }) ??
    standardErrorResponse({
      internal,
      status,
      error,
      details,
      respond,
      cdsErrorCode,
      cdsErrorMessage,
      errorStacks,
      errorTemplates,
      errorMethod,
      errorEntitySet,
    })
  );
}

// A filter join into a virtual table (500) and a failing provider behind a collection read or a collection $expand
// (400): 9004010D with the platform code, never the provider's own message (hosted session F1 follow-up 2026-11-27).
function providerErrorResponse({ internal, status, details, respond, cdsErrorMessage, cdsErrorCode }) {
  if (
    internal !== 'VirtualTableJoinUnsupported' &&
    !(internal === 'VirtualProviderFailed' && details.portalProviderRead === 'query')
  )
    return null;
  const response = respond(status, '9004010D', cdsErrorMessage, undefined);
  if (cdsErrorCode === 'cdscode') response.body.error.cdscode = details.innerCode;
  return response;
}

// The 9004010D CDS envelope with its inner error; the cdscode shape also names the inner code on the error itself.
function cdsErrorEnvelope({ status, details, respond, cdsErrorMessage, cdsErrorCode }, innererror, innerType = null) {
  const response = respond(status, '9004010D', cdsErrorMessage, innererror);
  if (innerType && response.body.error.innererror) response.body.error.innererror.type = innerType;
  if (cdsErrorCode === 'cdscode') response.body.error.cdscode = details.innerCode;
  return response;
}

// Whether a failure answers with the CDS envelope carrying the error's own message as its inner message.
const cdsInnerFailure = (internal, status, details) =>
  // A plug-in that rebound a portal query to a virtual table fails in the backend's SQL execution (data.mjs
  // reboundPluginQuery; hosted F1 DATA-01e): 500 with the CDS envelope and its inner code.
  (internal === 'PluginQueryBackendFailure' && status === 500) ||
  // GET /_api/<set>(id)/<image>/$value?size=thumbnail (hosted session F1 files, runs a and b): 400 with the CDS envelope.
  (internal === 'PortalImageSizeUnsupported' && status === 400) ||
  (internal === 'ODataPermissionNavigationFailure' &&
    details.phase === 'native-odata-conversion' &&
    [400, 501].includes(status));

function transportErrorResponse(context) {
  const { internal, status, error, details } = context;
  if (internal === 'PortalFetchTransportFailure' && details.phase === 'native-api-transport')
    return cdsErrorEnvelope(context, { code: details.innerCode, message: details.innerMessage }, 'CDSError');
  if (cdsInnerFailure(internal, status, details))
    return cdsErrorEnvelope(context, { code: details.innerCode, message: error.message });
  return null;
}

// The 500 9004010A answers without a trailing period: an invalid reference, the chunked-upload handshake, a reversed
// file download range (hosted session F1 API-04g) and a provider that fails a keyed read of its own table (hosted session
// F1 follow-up 2026-11-27).
const UNEXPECTED_FAILURES = new Set([
  'WebApiFetchXmlUnreadable',
  'WebApiInvalidReference',
  'WebApiChunkedUploadUnsupported',
  'WebApiFileRangeReversed',
  'WebApiRoutePrefixCase',
  'WebApiScopeRelationshipMissing',
  'WebApiParentScopeRelationshipMissing',
]);
const unexpectedFailure = (internal, details) =>
  UNEXPECTED_FAILURES.has(internal) ||
  (internal === 'VirtualProviderFailed' && details.portalProviderRead === 'retrieve');

// The status of a failure that answers 9004010A "An unexpected error occurred while processing the request", or 0.
function unexpectedRequestStatus(internal, details) {
  if (internal === 'PortalQueryAdmissionFailure' && details.phase === 'native-api-admission') return 500;
  if (details.phase === 'query' && QUERY_CODES.has(internal)) return 400;
  // A key segment that names no declared alternate key (dec17-portal r4-spare-a-1797651277754 and
  // r4-spare-b-1797651408711 key-segment-undeclared-alternate-key:alternate: 400 9004010A without a trailing period).
  if (internal === 'InvalidKey' && details.undeclaredKey) return 400;
  // A write payload the OData reader can't map (an @odata.bind name that isn't a navigation property).
  if (details.phase === 'payload' && internal === 'UndeclaredNavigationProperty') return 400;
  if (unexpectedFailure(internal, details)) return 500;
  return 0;
}

function requestErrorResponse({ internal, error, details, respond }) {
  const plain = undefined;
  const unexpected = unexpectedRequestStatus(internal, details);
  if (unexpected)
    return respond(unexpected, '9004010A', 'An unexpected error occurred while processing the request', plain);
  if (internal === 'WebApiQueryOptionNotSupported')
    return respond(400, '9004010B', `The ${details.option} query parameter is not supported`, plain);
  if (internal === 'WebApiConfigurationTable')
    return respond(404, '9004010E', `Configuration table ${details.table} is not supported.`, plain);
  // The platform's own message, its placeholder unformatted (portal-entity-definitions.mjs).
  if (internal === 'PortalEntityDefinitionsRefused')
    return respond(403, '9004010E', 'Configuration table {0} is not supported.', plain);
  if (['ResourceNotFound', 'WebApiTableNotEnabled', 'UnknownEntity'].includes(internal))
    return respond(
      404,
      '9004010C',
      `Resource not found for the segment ${details.table ?? details.segment ?? ''}.`,
      plain,
    );
  if (internal === 'InvalidAttribute')
    return respond(
      400,
      '90040100',
      `Attribute ${details.attribute} cannot be found for table ${details.table}.`,
      plain,
    );
  // Webapi/<table>/fields = * refuses every request for the table, before its columns or rows are read, as 403 90040122
  // naming no attribute (hosted session F1, summary-F.md section 1 and summary-A2.md, its probe tables; hosted session F7,
  // api-s0 and api-s1-loc, sharepointdocument and sharepointdocumentlocation, with innererror type
  // WebApiUnAuthorizedAccess). The local cause stays in X-Sim-Error-Code.
  if (internal === 'WebApiWildcardDeprecated')
    return respond(403, '90040122', 'You are unauthorized to process this request.', plain);
  if (POLICY_CODES.has(internal))
    return respond(
      403,
      '90040101',
      details.attribute && details.table
        ? `Attribute ${details.attribute} in table ${details.table} is not enabled for Web Api.`
        : error.message,
      plain,
    );
  return null;
}

// Native portal association refusals (captured 2026-11-23): a missing Append To or Append grant names the related
// table "to" the request's table; a collection-valued $ref without Write on its own row reads as a create refusal.
function associationErrorResponse(details, table, respond) {
  if (details.association)
    return respond(
      403,
      '90040106',
      `You don’t have permission to associate or disassociate table ${details.association.table} to ${details.association.to}`,
      undefined,
    );
  if (details.associationSourceWrite)
    return respond(403, '90040103', `You don’t have permission to create records for ${table} table.`, undefined);
  return null;
}

// A self-referencing N:N association whose relationship answers the classic refusal.
function isClassicSelfNn(details, operation, table, selfNnPermissionErrors) {
  const selfNn = details.portalSelfNnAssociation;
  return (
    ['append', 'appendto'].includes(operation) &&
    selfNn?.table === table &&
    details.related === table &&
    selfNnPermissionErrors?.[String(selfNn.schema).toLowerCase()] === 'native-classic'
  );
}

// The refusal of an update or delete, as recorded; null for another operation.
function mutationErrorResponse(operation, table, respond) {
  const plain = undefined;
  if (operation === 'update' || operation === 'write')
    return respond(403, '90040102', `You don’t have permission to update ${table} table.`, plain);
  if (operation === 'delete')
    return respond(403, '90040104', `You don’t have permission to delete ${table} table.`, plain);
  return null;
}

function permissionErrorResponse({ internal, details, respond, selfNnPermissionErrors }) {
  if (internal !== 'PermissionDenied') return null;
  const plain = undefined;
  const operation = String(details.operation ?? '').toLowerCase(),
    table = details.table ?? '';
  if (isClassicSelfNn(details, operation, table, selfNnPermissionErrors))
    return respond(
      403,
      '90040106',
      `You don’t have permission to associate or disassociate table ${table} to ${table}`,
      plain,
    );
  const association = associationErrorResponse(details, table, respond);
  if (association) return association;
  if (operation === 'create')
    return respond(403, '90040103', `You don’t have permission to create records for ${table} table.`, plain);
  const mutation = mutationErrorResponse(operation, table, respond);
  if (mutation) return mutation;
  if (operation === 'append')
    return respond(
      403,
      '90040105',
      `You don't have permission to associate or disassociate table ${table} with ${details.related ?? ''}.`,
      plain,
    );
  if (operation === 'appendto')
    return respond(
      403,
      '90040106',
      `You don’t have permission to associate or disassociate table ${table} to ${details.related ?? ''}`,
      plain,
    );
  // Read denial: 403 90040120, also for FetchXML link-entity tables.
  return respond(403, '90040120', `You don't have permission to read the ${table} table.`, plain);
}

// The anti-forgery validation texts of a refused token by its refusal (the token refusals of portal-request-tokens.mjs), as
// hosted session F4 answered them after "Request validation failed : " (paqvilo-developer hosted-f4 swap runs a and b).
const ANTI_FORGERY_TEXTS = Object.freeze({
  undecryptable:
    'The anti-forgery token could not be decrypted. If this application is hosted by a Web Farm or cluster, ensure that all machines are running the same version of ASP.NET Web Pages and that the <machineKey> configuration specifies explicit encryption and validation keys. AutoGenerate cannot be used in a cluster.',
  mismatch: 'The anti-forgery cookie token and form field token do not match.',
  user: 'The provided anti-forgery token was meant for a different claims-based user than the current user.',
});

/**
 * Refuse a write whose __RequestVerificationToken header is not `expected`: none is 401 MissingPortalRequestVerificationToken,
 * any other token 90040107 HttpAntiForgeryException carrying why it was refused (`refusal()`, portal-request-tokens.mjs),
 * which chooses its text (webApiErrorResponse).
 */
export function assertAntiForgeryToken(supplied, expected, refusal) {
  if (supplied == null || supplied === '')
    throw new DataError(
      'The required anti-forgery form field "__RequestVerificationToken" is not present.',
      401,
      'MissingPortalRequestVerificationToken',
    );
  if (supplied === expected) return;
  const reason = refusal?.() ?? 'undecryptable';
  throw new DataError(ANTI_FORGERY_TEXTS.mismatch, 403, 'HttpAntiForgeryException', {
    antiForgery: reason === 'mismatch' || reason === 'user' ? reason : 'undecryptable',
  });
}

function authenticationErrorResponse({ internal, error, respond, antiForgery }) {
  const plain = undefined;
  // Learn lists 401 for missing request-verification tokens and 90040107 for anti-forgery failures.
  if (internal === 'MissingPortalRequestVerificationToken')
    return respond(
      401,
      '90040107',
      antiForgery === 'decryption-401' ? 'Request validation failed : ' + error.message : error.message,
      plain,
    );
  if (internal === 'HttpAntiForgeryException')
    return respond(
      antiForgery === 'decryption-401' ? 401 : 403,
      '90040107',
      antiForgery === 'decryption-401'
        ? 'Request validation failed : ' +
            (ANTI_FORGERY_TEXTS[error.details?.antiForgery] ?? ANTI_FORGERY_TEXTS.undecryptable)
        : error.message,
      plain,
    );
  if (internal === 'MissingPortalSessionCookie')
    return respond(401, '90040109', 'An Invalid session token was passed into the throwing method.', plain);
  return null;
}

// A method refusal the platform names, in the OData wrapper: its code beside the error, its inner error without a type.
function wrappedPlatformRefusal(options, status, platform) {
  const response = options.respond(status, '9004010D', options.cdsErrorMessage, platform);
  const { innererror, ...base } = response.body.error;
  response.body.error = { ...base, cdscode: platform.code, ...(innererror ? { innererror } : {}) };
  if (innererror) delete innererror.type;
  return response;
}
function standardErrorResponse(options) {
  const { internal, status, error, details, respond } = options;
  const plain = undefined;
  if (internal === 'NoAttributesForTableCreate')
    return respond(400, '900400FF', 'No attributes for Create Table action.', plain);
  if (internal === 'MethodNotAllowed' && details.platform)
    return wrappedPlatformRefusal(options, status, details.platform);
  if (internal === 'MethodNotAllowed') return respond(405, 'InvalidOperation', error.message, plain);
  if (internal === 'NotImplemented') return respond(501, 'NotImplemented', error.message, plain);
  // Every envelope carries a code: the Dataverse code when the error has one, else the local classification.
  if (status === 413)
    return respond(413, String(details.innerCode ?? internal ?? 'PayloadTooLarge'), error.message, plain);
  if (status === 409 && internal === 'StateConflict') return respond(409, internal, error.message, plain);
  // A local capability gap (501) keeps its status and reason; any other server failure is the portal's generic 9004010A.
  // A service refusal of a $filter function (odata-query.mjs functionRefusal) keeps the CDS envelope at 501 (0x8006088a).
  if (status === 501 && internal === 'UnsupportedQueryFunction' && details.functionRefusal)
    return dataverseErrorResponse({ ...options, details: { ...details, innerCode: '0x8006088a' } });
  if (status === 501) return respond(501, 'NotImplemented', error.message, plain);
  if (status >= 500 && details.dataverseFailure) return dataverseErrorResponse(options);
  if (status >= 500)
    return respond(status, '9004010A', 'An unexpected error occurred while processing the request.', plain);
  return dataverseErrorResponse(options);
}

function dataverseErrorResponse({
  internal,
  status,
  error,
  details,
  respond,
  cdsErrorCode,
  cdsErrorMessage,
  errorStacks,
  errorTemplates,
  errorMethod,
  errorEntitySet,
}) {
  const innerCode = String(
    observedODataInnerMessage(error) !== null
      ? '0x80048d19'
      : (details.innerCode ?? DEFAULT_INNER_CODES[internal] ?? '0x80040203'),
  );
  const invalidMinimum =
    internal === 'InvalidDateTime' && (details.failedDateConversion || details.dateTimeBelowMinimum);
  const message = invalidMinimum
    ? `DateTime is less than minumum value supported by CrmDateTime. Actual value: ${details.dateTimeActual ?? '01/01/0001 00:00:00'}, Minimum value supported: 01/01/1753 00:00:00`
    : observedDataverseMessage(error, errorStacks, errorTemplates, errorMethod, errorEntitySet);
  const response = respond(status, '9004010D', cdsErrorMessage, { code: innerCode, message });
  if (cdsErrorCode === 'cdscode' && !details.hideInner) {
    const { innererror, ...base } = response.body.error;
    response.body.error = { ...base, cdscode: innerCode, ...(innererror ? { innererror } : {}) };
  }
  return response;
}

function observedDataverseMessage(error, errorStacks, errorTemplates, errorMethod, errorEntitySet) {
  const observed = observedODataInnerMessage(error, { method: errorMethod, entitySet: errorEntitySet });
  if (
    observed === null &&
    !(errorMethod === 'GET' && error?.code === 'InvalidQuery') &&
    error?.code !== 'WebApiReferenceOutsideService'
  )
    return error?.message ?? '';
  return appendObservedWebApiErrorTemplate(error, observed ?? error?.message ?? '', {
    mode: errorStacks,
    templates: errorTemplates,
    method: errorMethod,
  });
}

/** The error formatting options of a portal Web API request (the site settings and observations in deps). */
export function webApiErrorOptions(req, url, deps) {
  return {
    innerError: settingTrue(deps.portal?.settings, 'Webapi/error/innererror'),
    innerErrorScope: deps.portal?.observed?.webApiInnerError,
    cdsErrorMessage: deps.portal?.observed?.webApiCdsErrorMessage,
    cdsErrorCode: deps.portal?.observed?.webApiCdsErrorCode,
    antiForgery: deps.portal?.observed?.webApiAntiForgery,
    errorStacks: deps.portal?.observed?.webApiErrorStacks,
    errorTemplates: deps.webApiErrorTemplates,
    errorMethod: req.method,
    errorEntitySet: diagnosticEntitySet(url.pathname),
    selfNnPermissionErrors: deps.portal?.observed?.webApiSelfNnPermissionErrors,
  };
}

/**
 * Handle one /_api request locally. deps: { store, portal, identity, csrf,
 * origin, origins, metadata, json, jsonBody, change, onError }.
 */
export async function handleWebApi(req, res, url, deps) {
  const cache = readCache(req, url, deps);
  if (cache?.hit) return sendCachedRead(deps.json, res, cache.hit);
  try {
    await route(req, res, url, cache ? { ...deps, json: cache.capture(deps.json) } : deps);
  } catch (cause) {
    cache?.discard();
    // The caller binds the request to the published sources and runs it again.
    if (res.headersSent || cause?.code === 'SourceRefreshConflict') throw cause;
    const response = webApiErrorResponse(cause, webApiErrorOptions(req, url, deps));
    deps.onError?.(cause, response);
    // An observed file download refusal is sent with its length, as hosted session F1 captured it (API-04g).
    const wireText = cause?.details?.exactLength ? stringifyExactJson(response.body) : undefined;
    // A responseHeaders value of null drops that header from the answer.
    const headers = Object.entries({
      ...apiHeaders(deps.portal),
      ...correlationHeaders(response.status, { method: req.method }),
      ...response.headers,
      ...cause?.responseHeaders,
      ...(wireText === undefined ? {} : { 'content-length': String(Buffer.byteLength(wireText)) }),
    }).filter(([, value]) => value !== null);
    deps.json(
      res,
      response.status,
      response.body,
      Object.fromEntries(headers),
      ...(wireText === undefined ? [] : [{ wireText }]),
    );
  }
}

// observed.webApiReadCache { seconds }: a site observed serving repeated identical successful GETs from a cache without
// calling a provider (hosted session F1 follow-up 2026-11-27, runs a and b: for at least 3 min 15 s and under 6 min 55 s;
// errors were not cached; a changed query was read afresh). The evidence does not establish the key, so Mirage keys it
// conservatively: the visitor (identity, roles, web role ids), the exact request (path, query, Prefer, Accept and the code
// component header, which changes what the path names) and the local data revision, so a local write, a permission change
// or another visitor reads afresh. Only 200 JSON answers are kept; a conditional request is never answered from it. Off
// unless observed.
const readCaches = new WeakMap();
const READ_CACHE_LIMIT = 500;
function sendCachedRead(json, res, { status, body, headers, wireText }) {
  return json(
    res,
    status,
    structuredClone(body),
    { ...headers, ...correlationHeaders(status, { method: 'GET' }) },
    ...(wireText === undefined ? [] : [{ wireText }]),
  );
}
// sl-dec21: after a direct Dataverse update a repeated keyed $select stayed stale.
// Never use an old projection after an external write without re-running authorization.
// Restrict replay to the same flat fields, without links, expansions or masked/null changes.
function sameProjection(before, after) {
  return (
    Object.keys(before).length === Object.keys(after).length &&
    Object.entries(before).every(
      ([key, value]) =>
        Object.hasOwn(after, key) &&
        ['string', 'number', 'boolean'].includes(typeof value) &&
        typeof after[key] === typeof value,
    )
  );
}
function keyedReadRevision(url, deps) {
  if (
    deps.portal?.observed?.webApiReadCache?.externalUpdates !== 'stale' ||
    deps.portalWriteRevision == null ||
    !/^\/_api\/\w+\([\da-f-]{36}\)$/i.test(url.pathname) ||
    !url.searchParams.has('$select') ||
    [...url.searchParams.keys()].some((key) => key !== '$select')
  )
    return null;
  // A reset, a policy edit, a portal reload or a write from the site drops stale reads.
  return [deps.portalWriteRevision, deps.store.tablesRevision([])];
}
function cachedPreference(header) {
  if (header == null) return null;
  // A quoted annotation list may hold commas: drop the whole directive, then the empty items it leaves. The page size is
  // not part of the key either: a read repeated without odata.maxpagesize answered the first read's page of two with its
  // next link (dec17-portal r13-spare-count-paging-a-1797727205024 and -b-1797727311372 collection-unpaged and
  // filter-unpaged after collection-p1 and filter-p1).
  const kept = String(header)
    .replaceAll(/odata\.include-annotations\s*=\s*(?:"[^"]*"|[^,]*)/gi, '')
    .replaceAll(/odata\.maxpagesize\s*=\s*[^,]*/gi, '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return kept.length ? kept.join(',') : null;
}
function readCache(req, url, deps) {
  const seconds = deps.portal?.observed?.webApiReadCache?.seconds;
  const store = deps.store;
  // The observed window, also for an observation that did not come through lib/project-config.mjs.
  const lifetime = Number.isInteger(seconds) && seconds >= 195 && seconds <= 414;
  if (
    !lifetime ||
    req.method !== 'GET' ||
    req.headers['if-none-match'] ||
    req.headers['if-match'] ||
    typeof store?.dataRevision !== 'function'
  )
    return null;
  const revision = String(store.dataRevision());
  const identity = deps.identity ?? {};
  const sorted = (values) => [...(values ?? [])].map(String).sort(compareText);
  const key = JSON.stringify({
    visitor: [identity.id ?? null, identity.contactId ?? null, Boolean(identity.admin)],
    roles: sorted(identity.roles),
    roleIds: sorted(identity.roleIds),
    path: url.pathname,
    query: url.search,
    // The hosted cache ignores odata.include-annotations: a repeated URL answered with the annotations of its first read
    // whatever the Prefer header asked (dec17-portal prefer-include-annotations-distinct, runs a and b: each URL's first
    // read honoured its own preference, the later none-again read on the formatted URL returned formatted values only).
    prefer: cachedPreference(req.headers.prefer),
    accept: req.headers.accept ?? null,
    component: req.headers['pcf-entity-logical-name'] ?? null,
    revision: keyedReadRevision(url, deps) ?? revision,
  });
  const now = Number(store.clock?.now?.() ?? Date.now());
  let entries = readCaches.get(store);
  if (!entries) {
    entries = new Map();
    readCaches.set(store, entries);
  }
  const found = entries.get(key);
  const current = found && found.expires > now ? found : undefined;
  if (current?.revision === revision) return { hit: current };
  // Leave a live candidate in place while rechecking access. An overlapping
  // read must not see a miss, or resurrect an invalidated entry when it finishes.
  if (!current) entries.delete(key);
  const unchanged = () => entries.get(key) === current;
  const discard = () => {
    if (unchanged()) entries.delete(key);
  };
  return {
    discard,
    capture:
      (json) =>
      (out, status, body, headers = {}, options) => {
        // An answer written as its own text (jsonNetReadText) is kept with that text; other options are not.
        const wireText =
          options && Object.keys(options).every((name) => name === 'wireText') ? options.wireText : undefined;
        if (status !== 200 || !body || typeof body !== 'object' || (options && typeof wireText !== 'string')) {
          discard();
        } else if (unchanged()) {
          if (current && sameProjection(current.body, body)) return sendCachedRead(json, out, current);
          discard();
          const kept = Object.fromEntries(
            Object.entries(headers).filter(
              ([name]) => !['x-ms-request-id', 'server-timing'].includes(name.toLowerCase()),
            ),
          );
          if (entries.size >= READ_CACHE_LIMIT) entries.delete(entries.keys().next().value);
          entries.set(key, {
            revision,
            status,
            body: structuredClone(body),
            headers: kept,
            wireText,
            expires: now + seconds * 1000,
          });
        }
        return json(out, status, body, headers, options);
      },
  };
}
const compareText = (left, right) => (left < right ? -1 : Number(left > right));

function diagnosticEntitySet(pathname) {
  try {
    return decodeURIComponent(/^\/_api\/([^/(]+)/.exec(pathname)?.[1] ?? '');
  } catch {
    // Formatting an earlier authentication or route failure must not replace it.
    return undefined;
  }
}

/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function route(
  req,
  res,
  url,
  deps,
) {
  if (!url.pathname.startsWith('/_api/')) {
    // server.mjs routes these two shapes here (dec17-portal, two runs each): the bare /_api
    // answers as an unknown entity set (400 9004010A), another casing of the prefix 500 9004010A without innererror.
    if (url.pathname === '/_api') throw unknownSet('_api');
    throw new DataError('The /_api prefix is case-sensitive.', 500, 'WebApiRoutePrefixCase', { hideInner: true });
  }
  if (answersNotAcceptable(req)) return sendNotAcceptable(res, deps.portal);
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const seen = new Set();
  // A system query option spelled in another case is refused by name: 400 9004010B "The $SELECT query parameter is not
  // supported" (dec17-portal query-option-casing, two runs; the first such option in the URL is named).
  const miscased = [...url.searchParams.keys()].find(
    (key) => SYSTEM_OPTIONS.has(key.toLowerCase()) && !SYSTEM_OPTIONS.has(key),
  );
  if (miscased)
    throw new DataError(`The ${miscased} query parameter is not supported`, 400, 'WebApiQueryOptionNotSupported', {
      option: miscased,
    });
  // A name the read does not take is refused after the route checks below, also when it is repeated.
  const unread = unreadParameter(url, method);
  for (const key of unread === undefined ? url.searchParams.keys() : []) {
    if (seen.has(key))
      throw queryPhase(
        badRequest(
          `Query option '${key}' was specified more than once, but it must be specified at most once.`,
          'DuplicateQueryOption',
          '0x0',
        ),
      );
    seen.add(key);
  }
  if (WRITE_METHODS.has(method)) {
    assertAntiForgeryToken(req.headers.__requestverificationtoken, deps.csrf, deps.tokenRefusal);
  } else if (method !== 'GET') throw methodNotAllowed(method, 'the portals Web API');
  // The code component EntityDefinitions read (portal-entity-definitions.mjs); other metadata paths are refused there.
  if (isPortalEntityDefinitionsPath(url.pathname)) {
    const answer = await portalEntityDefinition({
      method,
      url,
      origin: deps.origin,
      identity: deps.identity,
      metadata: deps.entityMetadata?.(),
      portal: policyPortal(deps.store, deps),
      headers: req.headers,
    });
    return deps.json(res, answer.status, answer.body, apiHeaders(deps.portal));
  }
  assertHostedRouteShape(deps, url.pathname);
  const target = parseWebApiRoute(url.pathname, { trailingSlash: true });
  assertWebRoleNavigation(deps, target);
  if (target.kind === 'cloudflow')
    throw new DataError(
      `Cloud flow triggers are not run locally; configure a simulator endpoint for ${url.pathname} to answer this request.`,
      501,
      'NotImplemented',
    );
  // Options the portal refuses before any route projects or discards them: 400 9004010B "The <option> query parameter
  // is not supported" on every route shape (hosted session F1, API-02c and API-03b, two runs: $skip, $search, $compute,
  // savedQuery with a real, a random and a malformed id, on a keyed read and on /$count, and userQuery). The first such
  // option in the URL is named, also before a table the Web API does not enable (dec17-portal spare-more2-a-1797640261018
  // and spare-more2-b-1797640448536 precedence-unsupported-option-vs-table-not-enabled: $skip on such a table answered it).
  const unsupported =
    [...url.searchParams.keys()].find((key) => UNSUPPORTED_OPTIONS.has(key)) ??
    unread ??
    (writesTag(url, method, target) ? 'tag' : undefined);
  if (unsupported)
    throw new DataError(`The ${unsupported} query parameter is not supported`, 400, 'WebApiQueryOptionNotSupported', {
      option: unsupported,
    });
  const t = requestContext(req, res, url, deps, target, method);
  const traces = deps.store.traces;
  const span = traces?.start({
    kind: 'webapi',
    name: `${req.method} ${target.set}`,
    module: 'webapi',
    operation: webApiOperation(method, target),
    entity: t.mapping.logicalName,
    recordId: target.key ?? null,
    attributes: { target: target.kind, prefer: req.headers.prefer },
  });
  if (!span?.enabled) return routeTarget(t, method, target, url);
  t.span = span;
  // The response the handler writes names the outcome: a row count for a collection, the id of a created row.
  let answered = null;
  const responseDeps = t.deps;
  t.deps = {
    ...responseDeps,
    json: (out, status, body, headers) => {
      answered = { body, headers };
      return responseDeps.json(out, status, body, headers);
    },
  };
  try {
    await traces.run(span, () => routeTarget(t, method, target, url));
  } catch (error) {
    span.fail(error);
    throw error;
  }
  const status = res.statusCode;
  const rowCount = Array.isArray(answered?.body?.value) ? answered.body.value.length : undefined;
  const entityId = answered?.headers?.['OData-EntityId'] ?? answered?.headers?.['odata-entityid'];
  const id = typeof entityId === 'string' ? (/\(([^()]+)\)$/.exec(entityId)?.[1] ?? undefined) : undefined;
  span.output(() => ({ status, ...(rowCount === undefined ? {} : { rowCount }), ...(id ? { id } : {}) }));
  // A created row names the span's record; an error envelope the handler answered itself is the span's error (D-R3-4).
  if (id && !span.recordId) span.setEntity(t.mapping.logicalName, id);
  recordHttpError(span, status, answered?.body?.error);
  span.end({ attributes: { statusCode: status, rowCount, id } });
}

/**
 * The 403 of a refused table read; the refusal is the deny `permission` event of the current span, as a refused create or
 * delete is (D-R3-11).
 */
function readDenied(store, table) {
  const message = `Table permission denies read on ${table}`;
  store.traceDenial?.({
    table,
    operation: 'read',
    model: store.portalAuthorization?.describe().model ?? 'standard',
    permissions: [],
    message,
  });
  return new DataError(message, 403, 'PermissionDenied', { operation: 'read', table });
}

// The span operation of a portal Web API request (docs/design/tracing.md span model).
function webApiOperation(method, target) {
  if (method === 'GET')
    return target.kind === 'collection' || target.kind === 'navcount' ? 'retrievemultiple' : 'retrieve';
  if (target.kind === 'ref') return method === 'DELETE' ? 'disassociate' : 'associate';
  if (method === 'POST') return target.kind === 'collection' ? 'create' : 'action';
  return method === 'DELETE' && target.kind === 'entity' ? 'delete' : 'update';
}

async function routeTarget(t, method, target, url) {
  // Reading a navigation's references (GET .../<navigation>/$ref) is malformed for the portal: 400 9004010A (hosted
  // session F1, API-02c, two runs). Associations through $ref stay POST and DELETE.
  if (method === 'GET' && target.kind === 'ref') throw queryPhase(unsupportedRoute('$ref'));
  // A navigation's $count answers 400 9004010A in every shape: collection-valued and single-valued, to an ordinary and to
  // a provider-backed table, on Contact- and Global-scope tables (hosted session F1 follow-up 2026-11-27, runs a and b).
  // A constant answer tells nothing about the related rows.
  if (method === 'GET' && target.kind === 'navcount' && ownRelationship(t.mapping, target.segment))
    throw queryPhase(unsupportedRoute('/$count of a navigation'));
  // A read observer can issue independently committed SDK writes. Finish the
  // serialized read unit before sending a successful response, including text
  // properties and conditional 304s, so persistence failures remain errors.
  const execute = () =>
    method === 'GET' && typeof t.store.readOperation === 'function' ? dispatchRead(t) : dispatch(t);
  if (method === 'GET' && !(target.kind === 'collection' && url.searchParams.has('fetchXml')))
    try {
      return await execute();
    } catch (error) {
      throw queryPhase(error);
    }
  return execute();
}

async function dispatchRead(t) {
  let response;
  let attachments = [];
  const pending = {
    writeHead(status, headers) {
      response = { status, headers, raw: true };
    },
    end(body) {
      response = { ...response, raw: true, body };
    },
  };
  const buffered = {
    ...t,
    res: pending,
    deps: {
      ...t.deps,
      json(_res, status, body, headers) {
        response = { status, body, headers };
      },
    },
  };
  await t.store.readOperation(
    async () => {
      t.deps.requireSources?.();
      await preparePortalRead(t, () => dispatch(buffered));
      if (response?.status === 200 && !response.raw) attachments = captureAttachments(t, response.body);
    },
    { allowPluginCallback: true },
  );
  if (!response) throw new DataError('The read operation produced no response.', 500, 'InvalidReadResponse');
  for (const { row, column, load } of attachments) row[column] = await load();
  if (response.raw) {
    if (frontEndAnswers.has(pending)) frontEndAnswers.add(t.res);
    t.res.writeHead(response.status, response.headers);
    return t.res.end(response.body);
  }
  return t.deps.json(t.res, response.status, response.body, response.headers);
}

function preparePortalRead(t, execute) {
  const { kind } = t.target;
  const params = t.url.searchParams;
  if (
    typeof t.store.withPortalReadSources !== 'function' ||
    (kind === 'collection' && params.has('fetchXml')) ||
    kind === 'ref'
  )
    return execute();
  const query = assertPortalReadQuery(t);
  // The native-classic adapter refuses navigation and lambda filters itself; $expand and $apply run the modeled pipeline
  // (data.mjs nativeScalarODataRead).
  const local =
    query && (t.deps.identity?.admin || t.store.observed?.odataPermissionQueryPipeline !== 'native-classic');
  const key = t.target.key;
  return portalProviderFailure(
    t,
    t.store.withPortalReadSources(
      t.deps.identity,
      {
        table: t.mapping.logicalName,
        id: key != null && !String(key).includes('=') ? locate(t, t.mapping, key).id : null,
        expand: params.get('$expand'),
        navigation: t.mapping.relationships?.[t.target.segment] ? t.target.segment : null,
        queryPaths: local ? portalQueryPaths(t, query.mapping, query.params) : null,
        params: kind === 'collection' ? params : null,
        onProviderRows: (logical, rows) => reportExposedProviderColumns(t, logical, rows),
      },
      execute,
    ),
  );
}

/**
 * A provider that fails a portal read: a keyed read answers 500 9004010A, a collection read or a collection $expand 400
 * 9004010D with cdscode 0x80040265, the provider's message hidden (hosted session F1 follow-up 2026-11-27, runs a and b,
 * throwing provider).
 */
async function portalProviderFailure(t, read) {
  try {
    return await read;
  } catch (error) {
    if (error?.code !== 'VirtualProviderFailed') throw error;
    // The keyed read of a provider-backed table itself; an expansion behind a keyed read of another table fails as a query.
    const retrieve =
      t.target.kind === 'entity' &&
      Boolean(t.store.recordPipeline?.virtualProviders?.status(t.mapping.logicalName).virtual);
    error.status = error.statusCode = retrieve ? 500 : 400;
    error.details = { ...error.details, portalProviderRead: retrieve ? 'retrieve' : 'query', innerCode: '0x80040265' };
    throw error;
  }
}

/**
 * A hosted site returns every column a provider answers, outside Webapi/<table>/fields and $select too (hosted session F1
 * follow-up 2026-11-27, runs a and b; the test provider ignored the ColumnSet). Mirage keeps the column list on provider
 * rows (security decision) and reports the columns the live site would expose.
 */
function reportExposedProviderColumns(t, logical, rows) {
  const providers = t.store.recordPipeline?.virtualProviders;
  if (typeof providers?.report !== 'function' || !rows?.length) return;
  let policy;
  try {
    policy = webApiPolicy(policyPortal(t.store, t.deps), t.store, logical);
  } catch {
    // A table the Web API does not enable shows nothing to a visitor.
    return;
  }
  const exposed = new Set();
  for (const row of rows)
    for (const name of Object.keys(row))
      if (!name.startsWith('@') && !/^__sim/i.test(name) && !policy.allowed(name)) exposed.add(name);
  if (!exposed.size) return;
  const columns = [...exposed].sort((left, right) => (left < right ? -1 : Number(left > right)));
  providers.report({
    code: 'WEBAPI_PROVIDER_COLUMNS_HOSTED_EXPOSED',
    severity: 'warning',
    table: logical,
    operation: 'portal-read',
    columns,
    message: `The provider of virtual table '${logical}' returned ${columns.join(', ')} outside Webapi/${logical}/fields. A hosted Power Pages site returns every column the provider answers, whatever the column list and $select, so the live site exposes them; Mirage keeps the column list. Return only listed columns from the provider (honour the ColumnSet) or list them.`,
  });
}

/**
 * The column-policy and table-permission refusals a read route makes without reading rows, made before any provider read
 * so a provider failure cannot hide them. Returns the table and options the route queries, or null for a route that
 * runs no query.
 */
function assertPortalReadQuery(t) {
  const { kind, segment } = t.target;
  const params = t.url.searchParams;
  if (kind === 'collection') {
    assertCollectionQuery(t, t.mapping, t.policy, params);
    return { mapping: t.mapping, params };
  }
  if (kind === 'entity' || kind === 'count') return assertOwnTableRead(t, kind, params);
  if (kind === 'member') assertMemberRead(t);
  const rel = kind === 'member' ? ownRelationship(t.mapping, segment) : null;
  if (!rel) return null;
  if (kind === 'member' && rel.many !== false) assertCollectionNavigation(t);
  else t.policy.assertPath([segment]);
  const mapping = t.store.resolveMapping(rel.entity);
  const policy = webApiPolicy(policyPortal(t.store, t.deps), t.store, mapping.logicalName);
  if (rel.many !== false) {
    assertCollectionQuery(t, mapping, policy, params);
    return { mapping, params };
  }
  const read = pick(params, ['$select', '$expand']);
  policy.assertQuery(read);
  if (!read.has('$select') && !policy.fields.includes('*')) policy.assertSelectLess();
  assertExpandReadable(t, t.mapping, null, [{ navigation: segment, expand: t.parseExpand(read.get('$expand')) }]);
  return { mapping, params: read };
}

// A keyed read or /$count of the request's own table: its options, its select-less read and its expansions.
function assertOwnTableRead(t, kind, params) {
  const read = pick(params, kind === 'entity' ? ['$select', '$expand'] : ['$filter']);
  if (kind === 'entity') assertKeyedQuery(t, params);
  else {
    assertListedQuery(t, t.mapping, t.policy, read);
    assertTableReadable(t, t.mapping);
    t.store.assertNotesListed(t.mapping.logicalName, t.deps.identity);
    t.policy.assertWildcard();
    t.policy.assertSelectLess();
  }
  if (kind === 'entity') assertKeyedExpansion(t, read.get('$expand'));
  if (kind === 'count') {
    assertQueryBackend(t, t.mapping, read);
    // The portal appends the column list even to the scalar /$count resource, which Dataverse refuses.
    if (!t.policy.fields.includes('*'))
      throw attachODataReaderDetails(
        new DataError(
          "The provided query options are not valid: System.ArgumentException: The type 'Edm.Int32' is not a structured type. Only structured types support $select and $expand.",
          400,
          'InvalidQuery',
          { phase: 'backend', innerCode: '0x80060888' },
        ),
        { kind: 'count-select' },
      );
  }
  return { mapping: t.mapping, params: read };
}

// Run after field and table admission. A comparison between incompatible EDM types fails in Dataverse even
// when the filter cannot match a row. The portal parser still owns syntax errors and unsupported functions.
function assertQueryBackend(t, mapping, params) {
  const filter = params.get('$filter');
  const apply = params.get('$apply');
  if (!filter && !apply) return;
  const aliases = Object.fromEntries([...params].filter(([key]) => key.startsWith('@')));
  const expression = filter ? parseODataExpression(filter, { dialect: 'dataverse', aliases }) : null;
  if (expression) {
    try {
      checkOperandTypes(expression, (name) => t.store.fieldDefinition(mapping.logicalName, name, t.deps.metadata));
    } catch (error) {
      if (error.code === 'InvalidQuery') error.details = { ...error.details, phase: 'backend' };
      throw error;
    }
  }
  if (t.store.recordPipeline?.virtualProviders)
    assertNoProviderJoin(t, mapping, [
      ...(expression ? expressionPaths(expression) : []),
      ...(apply ? applyPaths(parseApply(apply, { dialect: 'dataverse', aliases })) : []),
    ]);
}

/**
 * A $filter path that continues into a provider-backed (virtual) table, `<lookup>/<column>` or an any/all lambda body,
 * answers 500 9004010D "Common Data Service error occurred." with cdscode 0x80044150 and the provider is never called: the
 * platform cannot join a virtual table in the query it builds (hosted session F1 follow-up 2026-11-27, runs a and b,
 * healthy and throwing provider). A path that ends at the navigation (`<lookup> eq null`, a body-less any) was not
 * captured and keeps the earlier model. Checked after the column, table-permission and select-less refusals, before any
 * provider read.
 * The paths of an $apply answer the same: a filter() path into the virtual table, a lookup path or an any lambda, with
 * or without a following aggregate (hosted session F1 follow-up (2) 2026-11-27, runs a and b, nav-followup-nested:
 * apply-lookup-filter-count, apply-collection-any, apply-collection-any-count; the provider was never called). A groupby
 * or aggregate path into the virtual table was not captured; it needs the same join and is refused alike (fail closed).
 */
function assertNoProviderJoin(t, mapping, paths) {
  const providers = t.store.recordPipeline?.virtualProviders;
  for (const segments of paths) {
    let current = mapping;
    for (const [index, segment] of segments.entries()) {
      const rel = ownRelationship(current, segment);
      if (!rel) break;
      current = t.store.resolveMapping(rel.entity);
      if (index < segments.length - 1 && providers.status(current.logicalName).virtual)
        throw new DataError(
          `A query path into virtual table ${current.logicalName} needs a join the platform cannot build.`,
          500,
          'VirtualTableJoinUnsupported',
          { innerCode: '0x80044150', table: current.logicalName },
        );
    }
  }
}

const ownRelationship = (mapping, name) =>
  name != null && own(mapping.relationships ?? {}, name) ? mapping.relationships[name] : null;

const allColumnsDenied = (table) =>
  new DataError(`Attribute All Columns in table ${table} is not enabled for Web Api.`, 403, 'WebApiFieldNotEnabled', {
    attribute: 'All Columns',
    table,
  });

/** Tells the developer, once for each relationship, how to read the rows of a refused collection address. */
function reportCollectionAddress(t, rel, table) {
  const { mapping, target } = t;
  const address = `/_api/${mapping.entitySet}(<id>)/${target.segment}`;
  const related = t.store.resolveMapping(table);
  const instead = rel.intersect
    ? `read the row by ID with $expand=${target.segment}, /_api/${mapping.entitySet}(<id>)?$expand=${target.segment}($select=...)`
    : `list ${table} with a filter on its lookup, /_api/${related.entitySet}?$filter=_${rel.to}_value eq <id>, and add _${rel.to}_value to Webapi/${table}/fields`;
  t.deps.reportUncheckedRead?.({
    code: 'WEBAPI_COLLECTION_ADDRESS_REFUSED',
    severity: 'warning',
    table,
    readTable: mapping.logicalName,
    path: address,
    message: `The portal Web API refuses ${address} with 403, also as the @odata.nextLink that a list gives for $expand=${target.segment}. To read these rows, ${instead}.`,
  });
}

/**
 * The member routes a GET may read (hosted session F1, API-02c, two runs, each with the segment's column listed): a
 * single-valued navigation to a row of the same table is served; a column (/<column>; its /$value is served), a
 * single-valued navigation to another table and a collection-valued navigation to another table answer 403 90040101
 * "Attribute All Columns in table <table> is not enabled for Web Api."; a collection-valued navigation to the same table
 * names itself ("Attribute <navigation> in table <table> ..."). Each refusal came before any backend query in both runs,
 * so it does not depend on the permission scope. `observed.webApiMemberReads: served` keeps the former local model.
 * The next link of an expanded collection is such an address, so it cannot be followed, with its $filter or without it
 * (recorded 2026-12-24, two runs).
 */
function assertMemberRead(t) {
  if (t.deps.portal?.observed?.webApiMemberReads === 'served') return t.policy.assertWildcard();
  const { mapping, target } = t;
  const rel = ownRelationship(mapping, target.segment);
  const related = rel ? t.store.resolveMapping(rel.entity) : null;
  const sameTable = related?.logicalName === mapping.logicalName;
  // A related table the caller cannot read is refused first, 403 90040120 naming it (hosted session F1 AUTH-03c, replayed
  // by portal-webrole-refs/hosted-f1-without-settings#read-contact-roles-nav; with the read granted the same request
  // answered 403 All Columns).
  if (
    related &&
    !t.deps.identity?.admin &&
    t.store.state.settings?.permissionMode !== 'permissive' &&
    !t.store.rules(related.logicalName, 'read', t.deps.identity).length
  )
    throw readDenied(t.store, related.logicalName);
  // So is one of the table itself for one of its properties (recorded live 2026-12-23, two sites).
  if (!rel) assertTableReadable(t, mapping);
  t.policy.assertWildcard();
  if (rel?.many === false && sameTable) return;
  if (rel && rel.many !== false) reportCollectionAddress(t, rel, related.logicalName);
  // Following a nested child page still checks read access first. The denial names the navigation.
  const childPage = t.url.searchParams.has('$expand') && t.url.searchParams.has('$skiptoken');
  if (rel && rel.many !== false && (sameTable || childPage))
    throw new DataError(
      `Attribute ${target.segment} in table ${mapping.logicalName} is not enabled for Web Api.`,
      403,
      'WebApiFieldNotEnabled',
      { attribute: target.segment, table: mapping.logicalName },
    );
  throw allColumnsDenied(mapping.logicalName);
}

/**
 * Navigation paths, qualified from the queried table, that evaluating its $filter (any/all lambdas included), every
 * $filter nested in its $expand and every $apply filter, groupby property and aggregate path follows. Each path lists
 * navigation segments only. A collection-valued hop counts only as the collection of a lambda: the query engine refuses
 * it anywhere else, and a refused query reads no provider.
 */
function portalQueryPaths({ store, parseExpand }, mapping, params, onLambda) {
  const aliases = Object.fromEntries([...params].filter(([key]) => key.startsWith('@')));
  const parse = (expression) => parseODataExpression(expression, { dialect: 'dataverse', aliases });
  const paths = [];
  // The table a path reaches when every hop is traversable, else null. The last segment is a column unless collection.
  const follow = (owner, hops, collection) => {
    let current = owner;
    for (const [index, name] of hops.entries()) {
      const rel = ownRelationship(current, name);
      if (!rel || (rel.many !== false) !== (collection && index === hops.length - 1)) return null;
      current = store.resolveMapping(rel.entity);
    }
    return current;
  };
  const segmentsOf = (node) => {
    if (node.type === 'path') return node.segments;
    if (node.type === 'lambda') return node.path;
    const name = node.params?.PropertyName;
    return name?.type === 'literal' && typeof name.value === 'string' ? name.value.split('/') : null;
  };
  // A path, lambda or property-name function: the navigation hops it follows, then the body of a lambda.
  const visitPath = (node, base, scope) => {
    const segments = segmentsOf(node);
    if (!segments?.length) return;
    const origin = scope.get(segments[0]);
    const from = origin ?? base;
    const relative = origin ? segments.slice(1) : segments;
    const lambda = node.type === 'lambda';
    const hops = lambda ? relative : relative.slice(0, -1);
    const target = follow(from.mapping, hops, lambda);
    if (!target) return;
    const qualified = [...from.prefix, ...hops];
    if (hops.length) paths.push(qualified);
    if (lambda) onLambda?.(node, target);
    if (lambda && node.body)
      visit(node.body, base, new Map([...scope, [node.variable, { mapping: target, prefix: qualified }]]));
  };
  const visit = (node, base, scope) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'path' || node.type === 'lambda' || node.type === 'crm') {
      visitPath(node, base, scope);
      return;
    }
    for (const key of ['left', 'right', 'operand', 'body']) visit(node[key], base, scope);
    for (const list of [node.args, node.values])
      if (Array.isArray(list)) for (const item of list) visit(item, base, scope);
  };
  const expand = (owner, prefix, specs) => {
    for (const spec of specs) {
      const rel = ownRelationship(owner, spec.navigation);
      if (!rel) continue;
      const target = store.resolveMapping(rel.entity);
      const nested = [...prefix, spec.navigation];
      if (spec.filter) visit(parse(spec.filter), { mapping: target, prefix: nested }, new Map());
      expand(target, nested, spec.expand ?? []);
    }
  };
  const filter = params.get('$filter');
  if (filter) visit(parse(filter), { mapping, prefix: [] }, new Map());
  expand(mapping, [], parseExpand(params.get('$expand')));
  // A step after a groupby reads aggregate aliases, which follow no relationship of the table.
  const apply = params.get('$apply');
  for (const step of apply ? parseApply(apply, { dialect: 'dataverse', aliases }) : []) {
    if (step.ast) visit(step.ast, { mapping, prefix: [] }, new Map());
    const read = [...(step.properties ?? []), ...(step.aggregates ?? []).map((aggregate) => aggregate.path)];
    for (const segments of read.filter(Boolean))
      visitPath({ type: 'path', segments }, { mapping, prefix: [] }, new Map());
  }
  return paths;
}

// A stored attachment body projects as null. Capture it alongside the admitted rows and load its bytes after the read.
// ponytail: bodies under $expand of another table are not read back; add the walk when a portal page expands notes.
function captureAttachments(t, body) {
  const logical = t.mapping?.logicalName;
  const column = ATTACHMENT_COLUMNS[logical];
  const { captureAttachmentBody, attachmentBody } = t.deps;
  if (!column || (!captureAttachmentBody && !attachmentBody) || !body || typeof body !== 'object') return [];
  const idColumn = t.mapping.idColumn;
  const attachments = [];
  for (const row of Array.isArray(body.value) ? body.value : [body]) {
    if (!row || typeof row !== 'object' || !own(row, column) || row[column] != null || !row[idColumn]) continue;
    const record = { [idColumn]: row[idColumn] };
    const load = captureAttachmentBody ? captureAttachmentBody(logical, record) : () => attachmentBody(logical, record);
    if (load) attachments.push({ row, column, load });
  }
  return attachments;
}

function dispatch(t) {
  if (t.method === 'GET' || !t.store.startAgainAfterWait) return dispatchOnce(t);
  // A write that has to wait for a row of another request begins again after it (data.mjs startAgainAfterWait).
  return t.store.startAgainAfterWait(() => dispatchOnce(t));
}
function dispatchOnce(t) {
  const { url, target, method } = t;
  switch (target.kind) {
    case 'collection':
      return dispatchCollection(t, url, method);
    case 'count':
      return dispatchCount(t, method);
    case 'entity':
      return dispatchEntity(t, method);
    case 'keyedNavigation':
      return refuseKeyedNavigation(t);
    case 'member':
      return dispatchMember(t, method, target);
    case 'value':
      return dispatchValue(t, method);
    case 'navcount':
      if (method === 'GET') return getNavigationCount(t);
      throw methodNotAllowed(method, '$count');
    case 'ref':
      return reference(t);
    default:
      throw notFound(target.set);
  }
}

function dispatchCollection(t, url, method) {
  if (method === 'GET') return url.searchParams.has('fetchXml') ? getFetch(t) : getCollection(t);
  if (method === 'POST') return createEntity(t);
  throw methodNotAllowed(method, 'an entity set', platformMethodRefusal(t, method, 'collection'));
}

// A POST to /$count or to a property's /$value is refused by the service: 405 9004010D, cdscode 0x80060888 (dec17-portal
// spare-more2-a-1797640261018 and spare-more2-b-1797640448536 method-matrix-405 post-count and post-value).
const serviceMethodRefusal = (method, target) =>
  new DataError(`The HTTP method '${method}' is not allowed for ${target}.`, 405, 'WebApiServiceMethodRefused', {
    innerCode: '0x80060888',
  });

function dispatchCount(t, method) {
  if (method === 'GET') return getCount(t);
  if (method === 'POST') throw serviceMethodRefusal(method, '$count');
  throw methodNotAllowed(method, '$count');
}

// A PATCH of a property reads its body as the row's columns: a name that is not enabled is refused by name before the
// method (dec17-portal spare-more2-a-1797640261018 and spare-more2-b-1797640448536 method-matrix-405:patch-property:
// PATCH <set>(<id>)/<column> with {"value": …} answered 403 "Attribute value in table <table> is not enabled for Web Api.").
async function assertPropertyPatchBody(t) {
  const body = await readBody(t);
  if (body && typeof body === 'object' && !Array.isArray(body))
    for (const name of Object.keys(body)) t.policy.assertWrite({ [name]: null }, 'update');
}

function dispatchEntity(t, method) {
  if (method === 'GET') return getEntity(t);
  if (method === 'PATCH') return patchEntity(t);
  if (method === 'DELETE') return deleteEntity(t);
  throw methodNotAllowed(method, 'an entity', platformMethodRefusal(t, method, 'entity'));
}

function refuseKeyedNavigation(t) {
  // A refused keyed collection GET checks access before either key is resolved.
  // Never fall through to the unkeyed collection handler for a served member.
  const navigation = t.target.segment;
  if (t.method === 'GET' && ownRelationship(t.mapping, navigation)?.many === true) assertMemberRead(t);
  throw notFound(navigation);
}

function dispatchMember(t, method, target) {
  if (method === 'GET') assertMemberRead(t);
  // A file or image column also has a FileAttachment relationship of the same name; a write addresses the column
  // (dec17-portal file-column-delete, PUT and DELETE on pqpcf_file answered 204 in after.a and after.b).
  if (fileKind(t) && ['PUT', 'PATCH', 'DELETE'].includes(method)) return fileColumnRequest(t);
  if (t.mapping.relationships?.[target.segment]) {
    if (method === 'GET') return getNavigation(t);
    if (method === 'POST' && t.mapping.relationships[target.segment].many !== false) return createInNavigation(t);
    throw methodNotAllowed(method, 'a navigation property; use $ref or @odata.bind');
  }
  if (method === 'GET') return getProperty(t, false);
  if (method === 'PUT') return putProperty(t);
  if (method === 'DELETE') return deleteProperty(t);
  if (method === 'PATCH')
    return assertPropertyPatchBody(t).then(() => {
      throw methodNotAllowed(method, 'a property');
    });
  throw methodNotAllowed(method, 'a property');
}

function dispatchValue(t, method) {
  if (method === 'GET') return fileKind(t) ? fileColumnRequest(t) : getProperty(t, true);
  if (method === 'POST' && !fileKind(t)) throw serviceMethodRefusal(method, '$value');
  throw methodNotAllowed(method, '$value');
}

/**
 * Resolve an entity set segment; Web API segments are case-sensitive entity set names.
 * A segment that names no Dataverse table answers 400 9004010A, a known table that
 * isn't enabled 404 9004010C with its logical name (webApiPolicy), as the platform
 * answers. Known tables are the local mappings (including
 * tables the simulated Dataverse API seeds or creates), data and site tables, and the
 * Power Pages tables every environment has (POWER_PAGES_TABLES).
 */
function resolveSet(store, set, pcfLogicalName) {
  if (pcfLogicalName !== undefined) return resolveLogicalSegment(store, set, pcfLogicalName);
  // The entity set name wins over a table whose logical name happens to equal it (a
  // table named x_products doesn't shadow the x_products set of x_product).
  const owner = entitySetOwner(store.state?.mappings, set);
  if (owner) return store.resolveMapping(owner);
  let mapping = null;
  try {
    mapping = store.resolveMapping(set);
  } catch (error) {
    if (!(error.status === 404 || error.code === 'UnknownEntity')) throw error;
  }
  if (mapping?.entitySet === set) return mapping;
  const table = POWER_PAGES_TABLES.get(set);
  if (table)
    throw new DataError(`Resource not found for the segment '${set}'.`, 404, 'WebApiTableNotEnabled', {
      segment: set,
      table,
    });
  throw unknownSet(set);
}

/**
 * A segment of a request carrying pcf-entity-logical-name (the code component host's webAPI calls) is read as a table
 * logical name only (captured, paqvilo-developer pcf-parity summary-A3 and summary-F section 1, runs fa and fb): the
 * logical name of a known table resolves, an entity set name or an unknown name answers 400 9004010A. Without the
 * header resolveSet reads entity set names only (a logical name answers 400 9004010A). A header naming another table than
 * the segment answers 400 9004010A as well (dec17-portal spare-more2-a-1797640261018 and spare-more2-b-1797640448536
 * pcf-header-other-table: /_api/pqpcf_item with pcf-entity-logical-name pqpcf_probe).
 */
function resolveLogicalSegment(store, set, named) {
  if (typeof named === 'string' && named !== set) throw unknownSet(set);
  let mapping = null;
  try {
    mapping = store.resolveMapping(set);
  } catch (error) {
    if (!(error.status === 404 || error.code === 'UnknownEntity')) throw error;
  }
  if (mapping?.logicalName === set) return mapping;
  if ([...POWER_PAGES_TABLES.values()].includes(set))
    throw new DataError(`Resource not found for the segment '${set}'.`, 404, 'WebApiTableNotEnabled', {
      segment: set,
      table: set,
    });
  throw unknownSet(set);
}

// Route shapes of the portal (dec17-portal, two runs each): an unbound function call such as WhoAmI() answers 404
// 9004010C naming the function, a bound operation (<set>(<key>)/Microsoft.Dynamics.CRM.<name>) 400 9004010A, and on the
// enhanced data model an adx_ configuration table the organization does not have is an unknown entity set (400 9004010A).
function assertHostedRouteShape(deps, pathname) {
  let path;
  try {
    path = decodeURIComponent(pathname.slice('/_api/'.length));
  } catch {
    return;
  }
  const call = /^([A-Za-z_][\w.]*)\(\s*\)$/.exec(path);
  if (call && !knownSet(deps.store, call[1])) throw notFound(call[1]);
  // An unbound platform operation named without parentheses is a segment the portal does not serve (dec17-portal
  // spare-more unbound-action, runs a and b: POST /_api/RetrieveTotalRecordCount answered 404 9004010C naming it).
  if (/^[A-Za-z_]\w*$/.test(path) && unboundOperation(path) && !knownSet(deps.store, path)) throw notFound(path);
  // A bound operation on an entity or on a collection (dec17-portal spare-more unbound-action collection-function, runs a
  // and b: GET /_api/<set>/Microsoft.Dynamics.CRM.<function>() answered 400 9004010A).
  if (/^[^/(]+(?:\([^)]*\))?\/Microsoft\.Dynamics\.CRM\.[^/]+$/.test(path)) throw unknownSet(path.split(/[(/]/)[0]);
  const set = /^[^/(]+/.exec(path)?.[0];
  if (deps.portal?.format === 'enhanced' && set && configurationTable(deps.store, set) && !knownSet(deps.store, set))
    throw unknownSet(set);
}
let unboundOperations = null;
function unboundOperation(name) {
  unboundOperations ??= new Set(
    PLATFORM_OPERATIONS.filter(
      ([kind, attrs]) => ['Action', 'Function'].includes(kind) && attrs.IsBound !== 'true',
    ).map(([, attrs]) => attrs.Name),
  );
  return unboundOperations.has(name);
}
function knownSet(store, set) {
  try {
    return resolveSet(store, set)?.entitySet === set;
  } catch {
    return false;
  }
}

/** The 48 portal configuration tables answer 404 9004010E whether mapped or not. */
function configurationTable(store, set) {
  try {
    const logical = store.resolveMapping(set).logicalName;
    if (WEBAPI_UNSUPPORTED_TABLES.has(logical)) return logical;
  } catch {
    // Unmapped: fall back to the entity set spelling below.
  }
  if (WEBAPI_UNSUPPORTED_TABLES.has(set)) return set;
  for (const suffix of ['es', 's'])
    if (set.endsWith(suffix) && WEBAPI_UNSUPPORTED_TABLES.has(set.slice(0, -suffix.length)))
      return set.slice(0, -suffix.length);
  return null;
}

// An empty $select counts as no $select (hosted demo portal, 2026-12-03: 200 with the same columns as without it).
function withoutEmptySelect(url) {
  if (url.searchParams.get('$select') !== '') return url;
  const read = new URL(url);
  read.searchParams.delete('$select');
  return read;
}

// A single-valued navigation property in the request table's $select is no structural property: the portal drops it, and
// a selection left empty reads as the blank $select, All Columns (hosted Power Pages site, 2026-12-04, three tables, each
// shape once: <scalar>,<lookup> answered 200 with the scalar and the key; <lookup> alone answered 403 90040101 "Attribute
// All Columns in table <table> is not enabled for Web Api."; a name that is no column kept its 400 9004010A). A GET's
// $select=* reads as All Columns too (two hosted sites, 2026-12-05: 403 90040101 on a table with a column list).
function withoutLookupSelect(url, target, policy, method) {
  const select = url.searchParams.get('$select');
  if (target.segment != null || !select?.trim()) return url;
  const items = select.split(',').map((item) => item.trim());
  // A listed Customer column named by its logical name is not dropped: the read fails as a malformed query, before and
  // after a bind (dec17-portal r7-spare-config-ab-1797662242300 customer-bind-navigation-listed:read and read-account,
  // listed.a and listed.b: $select=<name>,<customer> answered 400 9004010A).
  const customer = items.find((item) => policy.customerColumn(item) && policy.allowed(item));
  if (customer)
    throw new DataError(`${customer} is a Customer column: select _${customer}_value.`, 400, 'InvalidAttribute', {
      phase: 'query',
      attribute: customer,
    });
  // The logical name of a lookup whose navigation property has another spelling fails a GET as an unknown name does,
  // alone and beside a listed column (/$count checks neither, which is not recorded).
  const checked = method === 'GET' && target.kind !== 'count';
  const misspelled = checked && items.find((item) => policy.otherNavigationName(item));
  if (misspelled)
    throw new DataError(
      `${misspelled} is not the navigation property of its lookup: select _${misspelled.toLowerCase()}_value.`,
      400,
      'InvalidAttribute',
      { phase: 'query', attribute: misspelled },
    );
  const star = method === 'GET' && select.trim() === '*' && !policy.fields.includes('*');
  const kept = star ? [] : items.filter((item) => !item || !policy.singleValuedLookup(item));
  if (kept.length === items.length) return url;
  const read = new URL(url);
  read.searchParams.set('$select', kept.filter(Boolean).join(',') || ' ');
  return read;
}

// The context URL of a GET names the $select as the client wrote it, a dropped lookup's logical name included (two
// hosted sites, 2026-12-05: $select=<scalar>,<lookup> answered #<set>(<scalar>,<lookup>) without the lookup's value).
function authoredSelect(url, read, method) {
  const select = url.searchParams.get('$select');
  const kept = read.searchParams.get('$select');
  // An empty $select was removed and a selection left blank is refused: neither has a context URL of its own.
  if (method !== 'GET' || !select?.trim() || !kept?.trim() || select === kept) return undefined;
  return select
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .join(',');
}

// The read routes that refuse a list that is only `*` themselves, after the unknown columns and the table permission.
const DEFERS_WILDCARD = new Set(['collection', 'count', 'entity', 'member']);

// A list that is only `*` enables every column for a write and refuses each read with 90040122 (dec17-portal
// wildcard-fields-ab-1797643383611 after.a and after.b: POST, DELETE and PATCH answered 204, list and select-less 403;
// recorded live 2026-12-23 also for a PUT of one column and the PATCH of a lookup).
function requestPolicy(store, deps, mapping, target, method) {
  const read = DEFERS_WILDCARD.has(target.kind) ? 'deferred' : 'refused';
  const wildcard = method === 'GET' ? read : 'allowed';
  return webApiPolicy(policyPortal(store, deps), store, mapping.logicalName, { wildcard });
}

// A Prefer header the service cannot parse fails it (preferMalformedResponse answers 500 for a direct request); the portal
// answers 500 9004010D "Common Data Service error occurred." without cdscode (dec17-portal r4-spare-a-1797651277754 and
// r4-spare-b-1797651408711 prefer-malformed:get, an unterminated quoted-string).
function assertPreferWellFormed(header) {
  const { malformed } = parseDataversePrefer(header);
  if (malformed && preferMalformedResponse(malformed).status === 500)
    throw new DataError('Common Data Service error occurred.', 500, 'WebApiPreferMalformed', {
      hideInner: true,
      dataverseFailure: true,
    });
}

/**
 * The 406 answer of a HEAD or OPTIONS request: the gateway's request id and the response code alone, as a write's answer
 * (method-head-entity and spare-more method-options, runs a and b); no body, no content type and no Allow.
 */
export function sendNotAcceptable(res, portal) {
  res.writeHead(406, {
    ...apiHeaders(portal),
    'cache-control': 'no-cache, no-store, must-revalidate',
    'x-ms-request-id': randomUUID(),
    'server-timing': 'response-code; desc=406',
    'content-length': '0',
  });
  return res.end();
}
// HEAD and OPTIONS of a table address answer 406 with no body, whatever the table, also when there is none, and whoever
// asks (paqvilo-developer online-behaviour-parity list-p-liquid, two runs; dec17-portal method-head-entity and spare-more
// method-options). A server logic does the same and is answered before this handler (server.mjs). The service documents,
// cloud flow, file and AI addresses were not recorded and get the same answer. A rich text image read reaches this handler
// from another path (server.mjs) and keeps its HEAD.
function answersNotAcceptable(req) {
  return ['HEAD', 'OPTIONS'].includes(req.method) && String(req.url).startsWith('/_api/');
}

function requestContext(req, res, url, deps, target, method) {
  const { store } = deps;
  const configuration = configurationTable(store, target.set);
  if (configuration)
    throw new DataError(`Configuration table ${configuration} is not supported.`, 404, 'WebApiConfigurationTable', {
      table: configuration,
    });
  const mapping = resolveSet(store, target.set, req.headers['pcf-entity-logical-name']);
  const policy = requestPolicy(store, deps, mapping, target, method);
  const prefer = parsePrefer(req.headers.prefer);
  assertPreferWellFormed(req.headers.prefer);
  const include = prefer.annotations == null ? null : annotationMatcher(prefer.annotations);
  const settings = store.state.settings ?? {};
  const formatter = createWebApiFormatter({
    store,
    identity: deps.identity,
    metadata: deps.metadata,
    formatting: {
      primaryKeyFirst: req.method === 'GET' && target.segment == null,
      timeZoneOffsetMinutes: Number(settings.timeZoneOffsetMinutes ?? 0),
      formattedValueTimeZone: settings.formattedValueTimeZone,
      dateFormat: settings.dateFormat,
      timeFormat: settings.timeFormat,
      dateTimeFormat: settings.dateTimeFormat,
      currencySymbol: settings.currencySymbol,
      rowCurrency: true,
      baseCurrency: () => baseCurrency(store),
      fileNames: true,
    },
  });
  const read = withoutLookupSelect(withoutEmptySelect(url), target, policy, method);
  return {
    req,
    res,
    url: read,
    parseExpand: createExpandParser(),
    contextSelect: authoredSelect(url, read, method),
    deps: { ...deps, json: responseWriter(req, target, deps, mapping) },
    store,
    target,
    method,
    mapping,
    policy,
    prefer,
    include,
    formatter,
  };
}

// ---- response helpers

// Apply wire encoding only at the final response sink. Buffered reads retain their
// structured payload through commit, attachment hydration and response tracing.
export function jsonNetReadText(payload, deps, mapping) {
  // The JSON.NET gateway writes a whole money amount as a double, 1000.0 (dec17-portal prefer-include-annotations-*, demo
  // runs a and b: creditlimit 1000 answered 1000.0 in all nine reads). Only the read table's own money columns are known.
  const money = new Map();
  const isMoney = (key) => {
    if (!money.has(key))
      money.set(key, fieldKind(deps.store.fieldDefinition?.(mapping?.logicalName, key, deps.metadata)) === 'money');
    return money.get(key);
  };
  const jsonNetValue = (key, value) => {
    const exact = isExactNumeric(value);
    if (!exact && !(typeof value === 'number' && Number.isFinite(value))) return value;
    const text = exact ? stringifyExactJson(value) : JSON.stringify(value);
    if (/^-?\d+$/.test(text) && mapping && isMoney(key)) return JSON.rawJSON(text + '.0');
    return exact ? JSON.rawJSON(text) : value;
  };
  return JSON.stringify(payload, jsonNetValue, 2).replaceAll('\n', '\r\n');
}

function responseWriter(req, target, deps, mapping) {
  return (out, status, payload, headers = {}) => {
    if (target.segment == null) {
      if (status === 200 && req.method === 'GET') {
        const text = jsonNetReadText(payload, deps, mapping);
        return deps.json(out, status, payload, headers, { wireText: text });
      }
      if (status === 204 && ['POST', 'PATCH'].includes(req.method)) {
        return deps.json(out, status, payload, headers, { omitContentType: true });
      }
    }
    // No 204 of the three dec17-portal sites carries Content-Type (974 answers over 74 runs: entity, $ref and property
    // writes, a file upload PATCH, a POST through a collection navigation and the GET $value of an empty column).
    if (status === 204 && observedValue(deps.portal?.observed, 'webApiWriteResponse') === 'portal-empty-204')
      return deps.json(out, status, payload, headers, { omitContentType: true });
    return deps.json(out, status, payload, headers);
  };
}

const send = async (t, status, body, headers = {}) => {
  if (status === 200 || status === 201) {
    const relationship = t.mapping.relationships?.[t.target.segment];
    const mapping = relationship ? t.store.resolveMapping(relationship.entity) : t.mapping;
    await hydrateImages(t, body, mapping);
  }
  let payload = body;
  if (status === 204) payload = null;
  else if (t.include) payload = stripAnnotations(body, t.include);
  return t.deps.json(t.res, status, payload, {
    ...apiHeaders(t.deps.portal),
    ...correlationHeaders(status, { method: t.req.method }),
    ...headers,
  });
};

// Query projection already enforced row, column and field-security permissions.
// Resolve only surviving image IDs, using the same authorized byte reader as /$value.
/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function hydrateImages(
  t,
  body,
  mapping,
) {
  const files = t.store.recordPipeline?.fileContentInternal;
  if (typeof files?.kindOf !== 'function' || !body || typeof body !== 'object') return;
  for (const row of Array.isArray(body.value) ? body.value : [body]) {
    if (!row || typeof row !== 'object') continue;
    if (GUID_PATTERN.test(String(row[mapping.idColumn] ?? ''))) {
      for (const [column, value] of Object.entries(row)) {
        if (!GUID_PATTERN.test(String(value ?? '')) || files.kindOf(mapping.logicalName, column) !== 'image') continue;
        const answer = await files({
          principal: filePrincipal(t, mapping, 'read'),
          entity: mapping.logicalName,
          id: row[mapping.idColumn],
          column,
          operation: 'download',
          portalImage: true,
        });
        row[column] = answer.statusCode === 200 ? answer.body.$content : null;
      }
    }
    for (const [navigation, relation] of Object.entries(mapping.relationships ?? {})) {
      if (!own(row, navigation) || !row[navigation] || typeof row[navigation] !== 'object') continue;
      const nested = Array.isArray(row[navigation]) ? { value: row[navigation] } : row[navigation];
      await hydrateImages(t, nested, t.store.resolveMapping(relation.entity));
    }
  }
}

// A $value read answers with the methods of the value resource (dec17-portal, every $value 200 and 206 of the demo and the
// spare: file, image, Boolean, whole number and note documentbody values, e.g. probe-fields-more-ab-1797630461873 and
// r2-probe-window-ab-1797640660728); a property read without $value, a 204 and a refusal carry none.
const VALUE_READ_HEADERS = Object.freeze({ allow: 'OPTIONS,GET,HEAD,POST' });

const sendText = (t, value) => {
  const primitive = t.target.kind === 'value';
  let text = String(value);
  if (typeof value === 'boolean') text = value ? 'True' : 'False';
  t.res.writeHead(200, {
    'content-type': primitive ? 'text/plain' : 'text/plain; charset=utf-8',
    ...apiHeaders(t.deps.portal),
    ...(primitive ? t.deps.portal?.observed?.headers?.webApiValue : undefined),
    ...(primitive ? VALUE_READ_HEADERS : undefined),
    ...correlationHeaders(200, { json: false }),
  });
  t.res.end(primitive ? '\uFEFF' + text : text);
};

// A single-valued expansion without $select is described by the related table's column list, in its order
// (dec17-portal r10-spare-expand-ab-1797681411644 and r10-spare-expand-enabled-ab-1797681833660
// expand-single-and-collection-top:contact-no-select, contact.a and contact.b: pqpcf_contact(fullname,contactid) for the
// list fullname,contactid).
function expandedListedColumns(t, target) {
  if (!target) return [];
  const settings = policyPortal(t.store, t.deps)?.settings ?? {};
  const names = String(siteSetting(settings, `Webapi/${target.logicalName}/fields`) ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  // A star beside a column names none (recorded live 2026-12-23: the list x_name,* answered x_shape(x_name)).
  return names.length > 1 ? names.filter((name) => name !== '*') : names;
}
// A nested expansion of a collection without a selection lists its configured columns before the inner
// navigation, even when the collection is empty (r15-spare-child-paging-a-1797787983313 child-paging:default-p1).
function expansionContextColumns(t, spec, rel, target) {
  if (spec.select != null) return parseSelect(spec.select);
  if (rel?.many === false) return expandedListedColumns(t, target);
  if (!spec.expand?.length) return [];
  return expandedListedColumns(t, target).filter((name) => name !== '*');
}
/** OData context URL: $metadata#set(select,nav(select)) as the platform publishes it. */
export function contextUrl(t, mapping, params, { entity = false } = {}) {
  const { parseExpand = parseODataExpand } = t;
  const describe = (select, expand, owner) => {
    const parts = [...(select ?? [])];
    for (const spec of expand ?? []) {
      const rel = owner ? ownRelationship(owner, spec.navigation) : null;
      const target = rel ? t.store.resolveMapping(rel.entity) : null;
      const columns = expansionContextColumns(t, spec, rel, target);
      parts.push(`${spec.navigation}(${describe(columns, spec.expand ?? [], target).join(',')})`);
    }
    return parts;
  };
  const select = mapping === t.mapping && params?.has('$select') ? (t.contextSelect ?? params.get('$select')) : null;
  const parts = params
    ? describe(parseSelect(select ?? params.get('$select')), parseExpand(params.get('$expand')), mapping)
    : [];
  const partsSuffix = parts.length ? `(${parts.join(',')})` : '';
  return `${t.deps.origin}/_api/$metadata#${mapping.entitySet}${partsSuffix}${entity ? '/$entity' : ''}`;
}
const sendNoContent = (t, headers = {}) => send(t, 204, null, headers);
const pick = (params, names) => {
  const out = new URLSearchParams();
  for (const [key, value] of params) if (names.includes(key) || key.startsWith('@')) out.set(key, value);
  return out;
};
const queryOptions = (t, extra = {}) => ({
  awaitIo: true,
  dialect: 'dataverse',
  portalRequest: true,
  metadata: t.deps.metadata,
  includeKeys: true,
  portalWebApiQuery: true,
  dataSummary: t.summary === true,
  reportUncheckedRead: t.deps.reportUncheckedRead,
  ...extra,
});
const entityLocation = (t, mapping, id) => `${t.deps.origin}/api/data/v9.1/${mapping.entitySet}(${id})`;
const recordNotFound = (mapping, key) =>
  new DataError(`${mapping.logicalName} With Id = ${key} Does Not Exist`, 404, 'NotFound', {
    innerCode: '0x80040217',
  });

/** Explicitly allow-listed columns a select-less read returns, null when unset. */
function fillDeclaredColumns(t, out, policy, mapping) {
  for (const name of policy.fields) {
    if (name === '*') continue;
    const lookupName = /^_(.+)_value$/.exec(name);
    const physical = lookupName ? lookupName[1] : name;
    const rel = mapping.relationships?.[physical];
    // Navigation names aren't properties unless they name the lookup column itself.
    if ((rel && !(rel.many === false && rel.from === physical)) || physical === mapping.idColumn) continue;
    const definition = t.store.fieldDefinition(mapping.logicalName, physical, t.deps.metadata);
    if (!definition) continue;
    const lookup = lookupName || isLookupProperty(mapping, physical, definition);
    const key = lookup ? `_${physical}_value` : physical;
    if (own(out, key) || own(out, physical) || !policy.allowed(key)) continue;
    out[key] = null;
  }
  return out;
}

function hasExpandedCollection(store, mapping, specs) {
  return specs.some((spec) => {
    const rel = ownRelationship(mapping, spec.navigation);
    if (!rel || rel.intersect) return false;
    if (rel.many !== false) return true;
    return spec.expand?.length && hasExpandedCollection(store, store.resolveMapping(rel.entity), spec.expand);
  });
}

// An $expand inside another one with a one-to-many $expand in the request: the portal joins all of them in one query of a list.
function nestedCollections(t, mapping, specs) {
  return specs.some((spec) => spec.expand?.length) && hasExpandedCollection(t.store, mapping, specs);
}

const expandedRows = (value) => (Array.isArray(value) ? value : [value]).filter(Boolean);
/** The rows of a list that come from joins have no version at any level (recorded 2026-12-15 and 2026-12-24). */
function withoutJoinedVersions(row, specs) {
  for (const { navigation, expand } of specs)
    for (const child of expandedRows(row[navigation])) {
      if (Array.isArray(row[navigation])) delete child['@odata.etag'];
      withoutJoinedVersions(child, expand ?? []);
    }
  return row;
}

/**
 * A read by ID does not ask for a one-to-many $expand inside another one: it answers an empty array although rows exist, which
 * `hidden` is told with the path of the $expand (recorded 2026-12-15 and 2026-12-24).
 */
function withoutUnaskedRows(row, specs, hidden, path = []) {
  for (const { navigation, expand } of specs) {
    const here = [...path, navigation];
    if (path.length && Array.isArray(row[navigation])) {
      if (row[navigation].length) hidden(here);
      row[navigation] = [];
    }
    for (const child of expandedRows(row[navigation])) withoutUnaskedRows(child, expand ?? [], hidden, here);
  }
}

/** Tells the developer that a read by ID leaves out rows that a list shows. */
function reportUnaskedExpand(t, mapping, path) {
  const inside = path.slice(0, -1).join('/');
  const expand = path.reduceRight((inner, name) => {
    const options = inner ? `$select=...;$expand=${inner}` : '$select=...';
    return `${name}(${options})`;
  }, '');
  t.deps.reportUncheckedRead?.({
    code: 'WEBAPI_NESTED_EXPAND_EMPTY',
    severity: 'warning',
    table: mapping.logicalName,
    path: `/_api/${mapping.entitySet}(<id>)?$expand=${expand}`,
    expand: path.join('/'),
    message: `The portal Web API does not ask for ${path.at(-1)} inside $expand=${inside} when it reads one row by ID: the answer has an empty array, although related rows exist. The list shows them: /_api/${mapping.entitySet}?$filter=${mapping.idColumn} eq <id>&$expand=${expand}.`,
  });
}

function shapeEntity(t, policy, mapping, projected, { fill = false, expand: specs, listed = false, lead = null }) {
  const formatted = t.formatter.formatEntity(projected, mapping, {
    etag: true,
    expand: specs,
    keyed: t.target?.kind === 'entity' && t.req.method === 'GET',
    listed,
    lead,
  });
  if (fill) fillDeclaredColumns(t, formatted, policy, mapping);
  nullProviderLookups(t, mapping, formatted, specs);
  if (t.target?.kind === 'entity' && nestedCollections(t, mapping, specs))
    withoutUnaskedRows(formatted, specs, (path) => reportUnaskedExpand(t, mapping, path));
  return policy.project(formatted);
}

// A single-valued $expand into a provider-backed table reads null, with a healthy and with a throwing provider (hosted
// session F1 follow-up 2026-11-27, runs a and b); the provider is not read for it (data.mjs
// collectPortalNavigationReadSources), so no local mirror answers either.
function nullProviderLookups(t, mapping, row, specs) {
  const providers = t.store.recordPipeline?.virtualProviders;
  if (!providers || !row || typeof row !== 'object') return;
  for (const spec of specs) {
    const rel = ownRelationship(mapping, spec.navigation);
    if (!rel || !own(row, spec.navigation)) continue;
    const target = t.store.resolveMapping(rel.entity);
    if (rel.many === false && providers.status(target.logicalName).virtual) row[spec.navigation] = null;
    else {
      const value = row[spec.navigation];
      for (const child of Array.isArray(value) ? value : [value])
        nullProviderLookups(t, target, child, spec.expand ?? []);
    }
  }
}

/** Resolve a key segment (primary key or alternate key) to a stored primary key. */
function locate(t, mapping, key) {
  const text = String(key).trim();
  if (text.includes('=')) {
    const row = t.store.findByKey(mapping, text, { portalRequest: t.method === 'GET', readOnly: true });
    return { id: row ? row[mapping.idColumn] : null, alternate: parseKeySegment(text) };
  }
  return {
    id: text.replace(/^'(.*)'$/s, (_all, value) => value.replaceAll("''", "'")).replace(/^\{(.*)\}$/, '$1'),
    alternate: null,
  };
}

// A keyed read of a row that does not exist answers 404 9004010D "Common Data Service error occurred." with neither
// cdscode nor innererror, also with Webapi/error/innererror on (hosted session F1, API-02c, two runs and the inner error
// run). File and image column downloads keep their own answer.
const readNotFound = (t, mapping, key) => {
  const error = recordNotFound(mapping, key);
  if (!fileKind(t)) error.details = { ...error.details, hideInner: true };
  return error;
};
const readRecord = async (t, mapping, id, key, expand = null) => {
  if (id == null) throw readNotFound(t, mapping, key);
  const row = await t.store.get(mapping.logicalName, id, t.deps.identity, {
    portalRequest: true,
    awaitIo: true,
    sdkRelatedEntities: t.store.relatedEntitiesQueries(mapping, expand, t.deps.identity, { metadata: t.deps.metadata }),
  });
  if (!row) throw readNotFound(t, mapping, key);
  return row;
};

// ---- reads

export function collectionBody(t, mapping, params, result, value, paging) {
  // Collections carry the context and the CRM count annotations
  // (totalrecordcount is -1 without $count), with or without a Prefer header.
  const body = { '@odata.context': contextUrl(t, mapping, params) };
  const count = result['@odata.count'];
  if (count !== undefined) body['@odata.count'] = count;
  const total = result.paging?.totalCount ?? count;
  // A provider-answered virtual table read carries its own total (result.totalRecordCount; data.mjs providerAnswered).
  body['@Microsoft.Dynamics.CRM.totalrecordcount'] =
    result.totalRecordCount ?? (count === undefined ? -1 : Math.min(total, WEBAPI_COUNT_LIMIT));
  body['@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded'] = count !== undefined && total > WEBAPI_COUNT_LIMIT;
  body['@Microsoft.Dynamics.CRM.globalmetadataversion'] = globalMetadataVersion(t.store);
  body.value = value;
  if (paging && result.paging?.moreRecords)
    body['@odata.nextLink'] = paging.nextLink(
      result.paging.nextOffset,
      false,
      result.paging.lastId,
      result.paging.order,
    );
  return body;
}

/** Web API property name of a table column: lookups read as _x_value. */
function propertyName(mapping, name, definition) {
  if (/^_.+_value$/.test(name)) return name;
  return isLookupProperty(mapping, name, definition) ? `_${name}_value` : name;
}
/**
 * A select-less collection read reads the configured columns in list order and is refused at the first one the list
 * does not enable (policy.assertSelectLess; hosted session F1). It is then served those columns only (selectedUrl):
 * columns outside Webapi/<table>/fields, system lookups included, are left out, not refused (F1 API-01c phases D and E
 * for a custom activity; ordinary tables as below). Only a wildcard list returns every column.
 * Live sites answer the ordinary-table select-less read with 200 and the listed columns, although Microsoft Learn
 * (power-pages/configure/read-operations) says "If no properties are specified, then an error will be returned": three
 * hosted sites (portal 9.8.9.29, signed in and anonymous, two runs each, 2026-12-05) confirmed the projection a consumer
 * project reported. Mirage follows the live sites (mirage/docs/dataverse-parity.md, "Select-less portal Web API reads").
 */
function assertSelectLessRead(policy) {
  if (policy.fields.includes('*')) return;
  // Without a list or a columns view there is no implicit projection. The read grant is checked first
  // (https://carldesouza.com/calling-dynamics-365-webapi-from-power-apps-portal/).
  if (!policy.fields.length) throw allColumnsDenied(policy.mapping.logicalName);
  policy.assertSelectLess();
}

/**
 * Every table an $expand reads needs read permission. The adapter answers an expansion of a
 * related table that the caller can't read with 403 90040120 naming that table, not with
 * an empty expansion, as it does for FetchXML link-entities. That holds even on a site
 * whose export sets Webapi/SkipRelatedTablePermissions. Rows of a readable related
 * table that the caller's scopes exclude are still left out of the expansion.
 */
function assertExpandReadable(t, mapping, expand, specs = t.parseExpand(expand)) {
  const { store, deps } = t;
  if (deps.identity?.admin || store.state.settings?.permissionMode === 'permissive') return;
  const visit = (owner, specs) => {
    for (const spec of specs) {
      const rel = owner.relationships?.[spec.navigation];
      if (!rel) continue;
      const target = store.resolveMapping(rel.entity);
      if (!store.rules(target.logicalName, 'read', deps.identity).length) throw readDenied(t.store, target.logicalName);
      visit(target, spec.expand ?? []);
    }
  };
  visit(mapping, specs);
}

// Only keyed portal reads refuse a third-level collection. List reads restrict paging instead.
// Run after all expanded tables pass admission, including siblings of an invalid expansion.
function assertReadExpansion(t, mapping, expand, single) {
  const specs = t.parseExpand(expand);
  assertExpandReadable(t, mapping, null, specs);
  // The refusals below are recorded on /_api, not on the summarization API.
  if (t.summary) return;
  const invalid = (message) =>
    new DataError(message, 400, 'InvalidQuery', { phase: 'backend', innerCode: '0x80060888' });
  function checkOptions(spec, many, depth) {
    if (single && many && depth === 0 && spec.top != null && Number(spec.top) === 0)
      throw invalid('Invalid value for $top query option.');
    if (single && many && depth >= 2)
      throw invalid(
        `The navigation property '${spec.navigation}' can't be expanded. Only many-to-one relationships are supported for nested expansion.`,
      );
    if (single) return;
    const nested = Boolean(spec.expand?.length);
    if ((!many || nested) && (spec.top != null || spec.orderby)) throw invalid(EXPAND_PAGING_MESSAGE);
    if (nested && depth === 0 && many && t.url.searchParams.get('$count') === 'true')
      throw invalid(
        'Only $select, $filter and $orderby clauses can be provided at top level while doing $expand on nested one-to-many relationship.',
      );
  }
  const visit = (owner, items, depth) => {
    for (const spec of items) {
      const rel = ownRelationship(owner, spec.navigation);
      if (!rel) continue;
      checkOptions(spec, rel.many !== false, depth);
      if (spec.expand?.length) visit(t.store.resolveMapping(rel.entity), spec.expand, depth + 1);
    }
  };
  visit(mapping, specs, 0);
}

function assertPlatformTop(top) {
  try {
    parseDataverseTop(top);
  } catch (error) {
    throw new DataError(error.message, 400, 'InvalidQuery', { phase: 'backend', innerCode: error.details.innerCode });
  }
}

/**
 * Runs `check`, the column checks of a query. A missing table permission is reported before a column that the list does not
 * name, and after a column that the table does not have (recorded live 2026-12-23, two sites: $select, $filter, $orderby and
 * /$count with an unlisted column answered 403 90040120).
 */
function assertListedQuery(t, mapping, policy, params) {
  try {
    policy.assertQuery(params);
  } catch (error) {
    if (error?.code !== 'WebApiFieldNotEnabled') throw error;
    assertTableReadable(t, mapping);
    // Without $select the listed columns are checked before those of $filter and $orderby (recorded live 2026-12-23).
    if (error.details?.table === mapping.logicalName && !params.has('$select') && !params.has('$apply'))
      policy.assertSelectLess();
    throw error;
  }
}

/** The tables that a path of navigations reaches, in order. */
function pathTables(store, mapping, path) {
  const tables = [];
  let current = mapping;
  for (const name of path) {
    const rel = ownRelationship(current, name);
    if (!rel) break;
    current = store.resolveMapping(rel.entity);
    tables.push(current.logicalName);
  }
  return tables;
}

// A visitor needs a permission to read every table that $filter or $orderby reaches, and an any without a condition reads
// its table as All Columns (recorded 2026-12-23, two runs).
function assertNavigationTables(t, mapping, params) {
  if (!params.get('$filter') && !params.get('$orderby')) return;
  const { store, deps } = t;
  if (deps.identity?.admin || store.state.settings?.permissionMode === 'permissive') return;
  const conditionless = [];
  const filter = new URLSearchParams([...params].filter(([key]) => key === '$filter' || key.startsWith('@')));
  const paths = portalQueryPaths(t, mapping, filter, (node, target) => {
    if (!node.body) conditionless.push(target.logicalName);
  });
  const orders = parseOrderBy(params.get('$orderby'), { relatedOrder: true }).map(({ path }) => path.slice(0, -1));
  for (const table of [...paths, ...orders].flatMap((path) => pathTables(store, mapping, path))) {
    if (store.rules(table, 'read', deps.identity).length) continue;
    // A condition on a column of a virtual table keeps its own refusal.
    if (store.recordPipeline?.virtualProviders?.status(table).virtual) assertQueryBackend(t, mapping, params);
    throw readDenied(store, table);
  }
  for (const table of conditionless)
    if (!webApiPolicy(policyPortal(store, deps), store, table).fields.includes('*')) throw allColumnsDenied(table);
}

function assertCollectionQuery(t, mapping, policy, params) {
  // A table with no listed column checks its read permission before the $select columns (dec17-portal
  // enabled-false-and-denied after.a and after.b: enabled, no fields setting, no permission answered 403 90040120).
  if (!policy.fields.length) assertTableReadable(t, mapping);
  assertListedQuery(t, mapping, policy, params);
  const apply = params.has('$apply');
  const top = params.get('$top');
  // A $top that is no whole number is refused before the permissions, one the platform refuses after them (live 2026-12-17).
  if (top != null && topNumber(top) === null) throw new DataError('Invalid $top query option.', 400, 'InvalidQuery');
  // Table permission is checked before the select-less column rule.
  if (!apply && !t.summary && t.target.kind === 'collection') assertListLinked(t, mapping, params.get('$expand'));
  assertTableReadable(t, mapping);
  policy.assertWildcard();
  assertChainQueryable(t, mapping);
  if (!apply) assertReadExpansion(t, mapping, params.get('$expand'), false);
  if (!apply) assertNavigationTables(t, mapping, params);
  if (!apply && !params.has('$select')) assertSelectLessRead(policy);
  // An $apply query has no $select: the portal refuses it as a select-less read (hosted session F1, API-02c, two runs:
  // groupby, aggregate and filter/aggregate named the first listed lookup's _x_value).
  if (apply && !t.summary && !policy.fields.includes('*')) policy.assertSelectLess();
  assertPlatformTop(top);
  assertNoEmptyOption(params, ['$filter', '$orderby']);
  assertQueryBackend(t, mapping, params);
  t.store.assertNotesListed(mapping.logicalName, t.deps.identity);
}

// observed.webApiManyToManyParentChain: unexpected-error — an OData collection read of a table one of whose read grants
// reaches its root through a many-to-many parent relationship answers 400 9004010D with cdscode 0x80040216; FetchXML reads of the same table
// answer (dec17-portal lab-more, runs a and b: building → site → account → access grant over an N:N relationship).
function assertChainQueryable({ store, deps }, mapping) {
  if (store.observed?.webApiManyToManyParentChain !== 'unexpected-error' || deps.identity?.admin) return;
  if (store.rules(mapping.logicalName, 'read', deps.identity).some((rule) => manyToManyChain(store, rule)))
    throw new DataError('An unexpected error occurred.', 400, 'ManyToManyParentChain', { innerCode: '0x80040216' });
}

function manyToManyChain(store, rule) {
  const seen = new Set();
  for (let current = rule; current?.scope === 'parent' && !seen.has(current.id);) {
    seen.add(current.id);
    if (current.relationship?.intersect) return true;
    const parentId = current.parentPermissionId ?? current.parentId;
    current = permissionRules(store).find((item) => String(item.id).toLowerCase() === String(parentId).toLowerCase());
  }
  return false;
}

// A single-row read, update or delete the caller's grants cover through an observed unlinked Parent-scope permission
// (permissions.mjs unlinkedParentReplay) fails: 500 9004010A without innererror (dec17-portal
// r2-item-parent-ab-1797642739716 norel.a and norel.b: keyed reads of a child and of a parentless row and the lookup bind
// PATCH; r9-spare-norel-ab-1797675539190 norel.a and norel.b unlinked-parent-delete-and-create: the delete of a bound child
// and of a parentless row answered the same 500).
function assertUnlinkedParentGrant(t, mapping, operation) {
  if (t.deps.identity?.admin) return;
  if (!t.store.rules(mapping.logicalName, operation, t.deps.identity).some((rule) => rule.observedUnlinkedParent))
    return;
  throw new DataError(
    'A Parent scope table permission without a relationship cannot check a single row.',
    500,
    'WebApiParentScopeRelationshipMissing',
    { hideInner: true },
  );
}

/**
 * Whether a permission that names no relationship fails a portal read of the table: the visitor holds one and no Global one
 * (unlinkedScopeError in permission-query.mjs). Recorded for a signed-in visitor and standard authorization.
 */
function failsUnlinked({ store, deps }, table) {
  if (deps.identity?.admin || store.state.settings?.permissionMode === 'permissive') return false;
  if (isAnonymous(deps.identity ?? {}) || store.enhancedAuthorization()) return false;
  const broken = unlinkedScopeGrant(permissionRules(store) ?? [], table, deps.identity);
  return Boolean(broken) && !store.rules(table, 'read', deps.identity).some(opensEveryRow);
}
const isEnhancedModel = (store) => store.portalAuthorization?.enhancedDataModel?.() === true;
const unlinkedFailure = () =>
  new DataError(
    'A Contact or Account scope table permission without a relationship cannot build its filter.',
    500,
    'WebApiScopeRelationshipMissing',
    { hideInner: true },
  );
/**
 * A list fails on such a permission, also beside a Parent one that reaches rows (recorded 2027-01-01, two runs on each of two
 * sites). On the standard data model a table of $expand without Read is refused first (recorded there only).
 */
function assertListLinked(t, mapping, expand) {
  if (!failsUnlinked(t, mapping.logicalName)) return;
  if (!isEnhancedModel(t.store)) assertExpandReadable(t, mapping, expand);
  throw unlinkedFailure();
}

/** 403 90040120 when the caller holds no read grant on the table. */
function assertTableReadable(t, mapping) {
  const { store, deps } = t;
  if (
    !deps.identity?.admin &&
    store.state.settings?.permissionMode !== 'permissive' &&
    !store.rules(mapping.logicalName, 'read', deps.identity).length
  ) {
    // The portal fails a read that a Contact or Account scope permission without a relationship name would grant: 500
    // 9004010A without innererror, collection and keyed reads alike (dec17-portal scope-self-and-account, account.a and
    // account.b).
    if (unlinkedScopeGrant(permissionRules(store) ?? [], mapping.logicalName, deps.identity)) throw unlinkedFailure();
    throw readDenied(store, mapping.logicalName);
  }
}

/**
 * The request URL a collection read runs: a select-less read selects its configured columns (selectLessColumns), as
 * the hosted context URL names them (F1 API-01c phases D and E: #<set>(activityid,subject,...); a hosted capture of
 * 2026-12-05: #<set>(<key>,<column>,_<lookup>_value,...) in list order for ordinary tables).
 */
function selectedUrl(url, policy) {
  if (url.searchParams.has('$select') || url.searchParams.has('$apply') || policy.fields.includes('*')) return url;
  const columns = policy.selectLessColumns();
  if (!columns.length) return url;
  const selected = new URL(url);
  selected.searchParams.set('$select', columns.join(','));
  return selected;
}

// A $skiptoken that is neither a continuation nor a paging cookie is read as a paging cookie: 400 9004010D, cdscode
// 0x80040201 "Malformed XML" (dec17-portal spare-more skiptoken-invalid and innererror-on, runs a and b). A token of the
// continuation's own shape keeps the continuation's refusal.
function collectionPage(t, url, predicate) {
  try {
    return prepareODataPage({
      url,
      prefer: t.req.headers.prefer ?? '',
      identity: t.deps.identity,
      revision: t.store.dataRevision(),
      secret: pagingKey(t.store),
      pageWithoutTop: predicate !== null || t.deps.portal?.observed?.webApiGlobalPaging === 'maxpagesize',
      keyset: t.deps.portal?.observed?.webApiPagingCursor === 'keyset',
    });
  } catch (error) {
    const token = url.searchParams.get('$skiptoken') ?? '';
    // Another table's paging cookie (dec17-portal r14-spare-nextlink-prefer-a-1797728866012 and -b-1797729001291
    // skiptoken-other-collection, with and without the first page's Prefer).
    if (error?.otherCollection)
      throw new DataError(error.message, 400, 'InvalidPagingToken', { innerCode: '0x80041103' });
    if (error?.code === 'InvalidPagingToken' && !token.includes('.') && !token.trimStart().startsWith('<'))
      throw new DataError('Malformed XML', 400, 'InvalidPagingToken', { innerCode: '0x80040201' });
    throw error;
  }
}

// A column the request orders by is read with the selected ones, as the platform's query adds each order attribute to
// its columns (dec17-portal spare-more orderby-unlisted-column listed-desc, runs a and b: $select=<a>&$orderby=<b> desc
// answered <b> and its formatted value on every row; the context URL names <a> only). A lookup is not added, also when the
// first row has one (recorded live 2026-12-23, two runs: $select=<a>&$orderby=_<lookup>_value answered <a> only).
// The paging cursor keeps the request's own parameters; the read gets a copy.
function withOrderedColumns(params) {
  const select = params.get('$select');
  const orderby = params.get('$orderby');
  if (!select || !orderby || params.has('$apply')) return params;
  const columns = select.split(',').map((item) => item.trim());
  for (const part of orderby.split(',')) {
    const name = part.trim().split(/\s+/)[0];
    if (/^[A-Za-z_]\w*$/.test(name) && !/^_.+_value$/.test(name) && !columns.includes(name)) columns.push(name);
  }
  if (columns.length === select.split(',').length) return params;
  const read = new URLSearchParams(params);
  read.set('$select', columns.join(','));
  return read;
}

/**
 * The portal sends an order through a lookup without the lookup: $orderby=<lookup>/<column> sorts by the column of that
 * name of the table itself (recorded 2026-12-23, two runs, for a listed column that both tables have). Any other one keeps
 * the related row's value.
 */
function withOwnOrder({ store, deps }, params, mapping, policy) {
  const orderby = params.get('$orderby');
  if (!orderby?.includes('/')) return params;
  // A field setting can list a name that the table does not have.
  const listedColumn = (column) =>
    policy.readable(column) && store.fieldDefinition(mapping.logicalName, column, deps.metadata) != null;
  const own = orderby.split(',').map((part) => {
    const [path, ...direction] = part.trim().split(/\s+/);
    const [navigation, column, ...rest] = path.split('/');
    const sorts = column && !rest.length && ownRelationship(mapping, navigation) && listedColumn(column);
    return sorts ? [column, ...direction].join(' ') : part;
  });
  const read = new URLSearchParams(params);
  read.set('$orderby', own.join(','));
  return read;
}

async function getCollection(t, options) {
  return send(t, 200, await collectionPayload(t, options));
}

/**
 * The wire columns of the caller's permission predicate on a table, or null when its read is not permission-filtered
 * (an administrator, permissive mode, or a grant that reads every row). Only the Contact and Account scopes, whose predicate is a
 * column of the table itself, are modelled.
 */
function permissionPredicateColumns(t, mapping) {
  const { store, deps } = t;
  if (deps.identity?.admin || store.state.settings?.permissionMode === 'permissive') return null;
  const grants = store.rules(mapping.logicalName, 'read', deps.identity);
  if (!grants.length || grants.some(opensEveryRow)) return null;
  const columns = [];
  for (const grant of grants) {
    if (!['contact', 'account'].includes(grant.scope)) continue;
    const column = permissionGrantColumn(grant, mapping.idColumn);
    const wire = propertyName(mapping, column, store.fieldDefinition(mapping.logicalName, column, deps.metadata));
    if (!columns.includes(wire)) columns.push(wire);
  }
  return columns;
}

/** Reports a table whose permissions a list could not count, once for each request. */
function uncountedReporter(t) {
  t.uncountedTables ??= new Set();
  return (finding) => {
    if (t.uncountedTables.has(finding.table)) return;
    t.uncountedTables.add(finding.table);
    t.deps.reportUncheckedRead?.(finding);
  };
}
// Only the list of a table was recorded over the limit of filter links, not the rows of a navigation or an $apply.
function assertListLimit(t, mapping, { apply, ids, expand }) {
  if (apply || ids) return;
  const { store, deps } = t;
  const expands = listJoins(expandTree(store, mapping, t.parseExpand(expand)));
  store.assertListQuery(mapping.logicalName, deps.identity, expands, uncountedReporter(t));
}
// The rows of a collection in $expand: a list reads them with a query of their own, which joins the listed rows; for one row
// their filters travel in the read of that row (recorded 2026-12-23), as do those of a lookup (recorded 2026-12-24, two runs).
// The permissions of the listed table do not count there. A list counts its lookups in assertListLimit, and every $expand when
// one is inside another: that list is one query (recorded 2026-12-24, two runs). With a many-to-many $expand in such a request
// nothing was recorded, nor was an $expand whose list has no rows.
function assertChildrenLimit(t, mapping, specs, rows = null) {
  if (rows && !rows.length) return;
  const { store, deps } = t;
  const report = uncountedReporter(t);
  const expands = expandTree(store, mapping, specs);
  if (!rows && refusedByKey(expands) && store.sendsListQuery(mapping.logicalName, deps.identity))
    throw new DataError('Common Data Service error occurred.', 400, 'InvalidRequest', {
      innerCode: '0x80060888',
      phase: 'backend',
    });
  if (isNested(expands) && !isRecordedNesting(expands)) reportMixedNesting(t, expands, report);
  else if (rows && isNested(expands)) return;
  for (const { entity, kind, relationship, inner, copies } of rows ? expands : keyedQueries(expands)) {
    if (rows && kind === 'lookup') continue;
    const query = rows ? { kind, parents: joinsToListed(mapping, relationship) } : { kind, inner, copies };
    store.assertChildrenQuery(entity, deps.identity, query, report);
  }
}
const MIXED_NESTING = 'an $expand inside another $expand, in a request with a many-to-many $expand';
function reportMixedNesting({ store, deps }, expands, report) {
  for (const entity of nestedTables(expands)) store.reportUncountedExpand(entity, deps.identity, MIXED_NESTING, report);
}
/** The joins from the rows of an $expand to the listed rows, through the intersect table of a many-to-many relationship. */
function joinsToListed(mapping, { from, to, intersect }) {
  const listed = mapping.logicalName;
  if (!intersect) return [{ entity: listed, from: to, to: from }];
  return [
    { entity: intersect.entity, from: to, to: intersect.to },
    { entity: listed, from: intersect.from, to: from },
  ];
}
/**
 * Empties each $expand of `rows` whose table the visitor reads only through Parent paths without a row, and fails the request
 * for a path that Dataverse refuses (expandsNoRow). Recorded for a lookup and a one-to-many $expand of the read table, in a
 * list with rows and in a read by ID; not for a many-to-many one, nor for an $expand inside another.
 */
function dropUnlistedExpands({ store, deps }, mapping, specs, rows) {
  if (!rows.length) return;
  for (const { navigation } of specs) {
    const rel = ownRelationship(mapping, navigation);
    if (rel && !rel.intersect && store.expandsNoRow(rel.entity, deps.identity, deps.reportUncheckedRead))
      emptyExpand(rows, navigation, rel);
  }
}
function applyExpandPermissions(t, mapping, specs, { ids, rows }) {
  const listed = ids ? [] : rows;
  assertChildrenLimit(t, mapping, specs, listed);
  dropUnlistedExpands(t, mapping, specs, listed);
}
function emptyExpand(rows, navigation, { many }) {
  for (const row of rows) row[navigation] = many === false ? null : [];
}
/** Makes the answer of a list empty that the visitor reads only through Parent paths without a row (listsNoRow). */
function dropUnlistedRows({ store, deps }, mapping, result, { apply, ids }) {
  if (apply || ids) return;
  if (!store.listsNoRow(mapping.logicalName, deps.identity, deps.reportUncheckedRead)) return;
  result.value = [];
  if (result['@odata.count'] !== undefined) result['@odata.count'] = 0;
  if (result.paging) Object.assign(result.paging, { nextOffset: 0, moreRecords: false, totalCount: 0 });
}
async function collectionPayload(t, { mapping = t.mapping, policy = t.policy, ids } = {}) {
  const { store, deps } = t;
  assertCollectionQuery(t, mapping, policy, t.url.searchParams);
  const url = selectedUrl(t.url, policy);
  const apply = url.searchParams.has('$apply');
  assertListLimit(t, mapping, { apply, ids, expand: url.searchParams.get('$expand') });
  const predicate = permissionPredicateColumns(t, mapping);
  // The platform's @odata.nextLink of a permission-filtered read embeds the permission predicate as a $filter
  // ("(_<lookup>_value eq <contact>)"), so following it is column-checked like any $filter: hosted session F1 (API-02c,
  // two runs) answered 403 90040101 naming _pqf1_contact_value, with and without the Prefer header, while the list held
  // only the logical lookup. Mirage's continuation stays a signed cursor; following it is checked the same way.
  const paging = collectionPage(t, url, predicate);
  // A validated cursor reuses the server's permission predicate. An exempt wildcard
  // already admits its readable columns, including a source permission field missing
  // from the exported attributes. Caller-authored filters passed schema checks above.
  if (predicate && !t.summary && url.searchParams.has('$skiptoken')) {
    const wildcardCursor = url.searchParams.get('$skiptoken') && policy.fields.includes('*');
    for (const column of predicate) if (!wildcardCursor || !policy.readable(column)) policy.assert(column);
  }
  const result = await store.query(
    mapping.logicalName,
    withOrderedColumns(withOwnOrder(t, paging.params, mapping, policy)),
    deps.identity,
    paging,
    queryOptions(t, ids ? { ids } : {}),
  );
  dropUnlistedRows(t, mapping, result, { apply, ids });
  const specs = apply ? [] : t.parseExpand(url.searchParams.get('$expand'));
  applyExpandPermissions(t, mapping, specs, { ids, rows: result.value });
  const nested = nestedCollections(t, mapping, specs);
  const value = await shapeCollectionRows(t, mapping, result.value, { apply, policy, specs, nested });
  reportRowsOnlyApply(t, mapping, result);
  const envelope =
    nested && result['@odata.count'] === undefined
      ? { ...result, totalRecordCount: result.totalRecordCount ?? 0 }
      : result;
  return collectionBody(
    t,
    mapping,
    apply ? applyContextParams(policy, result) : url.searchParams,
    envelope,
    value,
    apply ? null : paging,
  );
}

async function shapeCollectionRows(t, mapping, rows, { apply, policy, specs, nested }) {
  const value = [];
  const lead = t.url.searchParams.has('$select') ? rows[0] : null;
  for (const row of rows) {
    if (apply) value.push(withApplyAnnotations(t.formatter.formatEntity(row, mapping, { etag: false }), row));
    else {
      const shaped = shapeEntity(t, policy, mapping, row, { expand: specs, listed: true, lead });
      if (nested) value.push(withoutJoinedVersions(shaped, specs));
      else if (specs.length) value.push(await linkExpandedCollections(t, mapping, shaped, specs));
      else value.push(shaped);
    }
  }
  return value;
}

// The annotations an $apply answer writes itself (data.mjs navigationGroups: AttributeName) stay before their property.
function withApplyAnnotations(formatted, row) {
  const annotations = Object.keys(row).filter((key) => key.includes('@'));
  if (!annotations.length) return formatted;
  const out = {};
  for (const [key, value] of Object.entries(formatted)) {
    for (const annotation of annotations) if (annotation.startsWith(key + '@')) out[annotation] = row[annotation];
    out[key] = value;
  }
  return out;
}

// The rows of a filtered aggregate answer (data.mjs filteredAggregate) are named by the select-less columns, as a read
// without $select is (dec17-portal spare-more apply-groupby-aggregate and apply-aggregate-sum, runs a and b:
// #<set>(<listed columns>) over one empty object per row). Other $apply answers name the set alone.
function applyContextParams(policy, result) {
  if (!result.rowsOnly || policy.fields.includes('*')) return null;
  const columns = policy.selectLessColumns();
  return columns.length ? new URLSearchParams({ $select: columns.join(',') }) : null;
}

/** Tells the developer why the rows of an $apply answer are empty objects, and what a page can use instead. */
function reportRowsOnlyApply(t, mapping, result) {
  if (!result.rowsOnly || !result.value.length || Object.keys(result.value[0]).length) return;
  t.deps.reportUncheckedRead?.({
    code: 'WEBAPI_APPLY_VALUES_DROPPED',
    severity: 'warning',
    table: mapping.logicalName,
    path: `/_api/${mapping.entitySet}`,
    message:
      'The portal does not send the values of this $apply: it answers one empty object for each matching row, without groups and totals. Use an aggregate FetchXML query (?fetchXml=...) for them.',
  });
}

/**
 * A child row's lookup to the parent it is expanded from, with its annotations; a uniqueidentifier column that names the
 * parent is a plain property without them. Answers the property's name and what the child carries.
 */
async function parentReference(t, mapping, target, rel, parentId) {
  if (fieldKind(t.store.fieldDefinition(target.logicalName, rel.to, t.deps.metadata)) === 'guid')
    return { name: rel.to, values: { [rel.to]: parentId } };
  const relationships = Object.entries(target.relationships ?? {});
  const navigation = relationships.find(([, item]) => item.many === false && item.from === rel.to)?.[0] ?? rel.to;
  const parent = mapping.nameColumn
    ? await t.store.get(mapping.logicalName, parentId, { admin: true }, { awaitIo: true })
    : null;
  const name = `_${rel.to}_value`;
  const values = {
    [`${name}@OData.Community.Display.V1.FormattedValue`]: parent?.[mapping.nameColumn] ?? null,
    [`${name}@Microsoft.Dynamics.CRM.associatednavigationproperty`]: navigation,
    [`${name}@Microsoft.Dynamics.CRM.lookuplogicalname`]: mapping.logicalName,
    [name]: parentId,
  };
  return { name, values };
}

/**
 * The permission filter that the portal adds to the $filter of an expanded collection, as its next link shows it (recorded
 * 2026-12-23, two runs: Contact, Account and both, and Parent over Account through one lookup; 2026-12-24, two runs: Parent
 * over Contact through one lookup; a contact is compared after two spaces). Null under a Global permission and for a scope
 * whose text is not recorded.
 */
function permissionFilterText({ store, deps }, target) {
  const permissions = permissionRules(store);
  const { identity } = deps;
  const same = (left, right) => String(left).toLowerCase() === String(right).toLowerCase();
  const owned = (grant, mapping) => {
    const id = grant.scope === 'account' ? identity.accountId : (identity.contactId ?? identity.id);
    if (!['contact', 'account'].includes(grant.scope) || grant.identityRelationship || !id) return null;
    return `_${permissionGrantColumn(grant, mapping.idColumn)}_value${grant.scope === 'contact' ? '  ' : ' '}eq ${id}`;
  };
  const text = (grant) => {
    if (grant.scope !== 'parent') return owned(grant, target);
    const lookup = grant.relationship;
    const parent = permissions.find((item) => same(item.id, grant.parentPermissionId ?? grant.parentId));
    if (!parent || !lookup || lookup.many || lookup.intersect) return null;
    const navigation = Object.entries(target.relationships ?? {}).find(
      ([, rel]) => rel.many === false && rel.entity === lookup.entity && rel.from === lookup.from,
    )?.[0];
    const condition = owned(parent, store.resolveMapping(parent.entity));
    return navigation && condition && `_${lookup.from}_value  ne null and ${navigation}/${condition}`;
  };
  if (!identity || identity.admin || store.state.settings?.permissionMode === 'permissive') return null;
  const texts = store.rules(target.logicalName, 'read', identity).map(text);
  return texts.length && texts.every(Boolean) ? texts.map((item) => `(${item})`).join(' or ') : null;
}

const linkedFilter = (authored, permission) =>
  authored && permission ? `(${authored}) and (${permission})` : authored || permission;

async function addParentReference(t, mapping, target, rel, parentId, children) {
  const { name, values } = await parentReference(t, mapping, target, rel, parentId);
  for (const [index, child] of children.entries()) {
    if (!child || typeof child !== 'object') continue;
    delete child[name];
    Object.assign(child, values);
    children[index] = t.formatter.orderEntity(child, target);
  }
}

/**
 * A collection read's expanded collection-valued navigation, as Dataverse answers it: each child row carries the parent
 * lookup with its formatted value, navigation and table annotations, and the expansion carries
 * <navigation>@odata.nextLink to the navigation of that parent (hosted session F1, API-02b, two runs, with and without
 * nested options; a keyed read's expansion carries neither). The lookup is the platform's, outside the column list.
 * A many-to-many expansion carries the link only (recorded 2026-12-23, two runs).
 */
const NEXT_LINK_OPTIONS = ['select', 'filter', 'orderby', 'top'];
async function linkExpandedCollections(t, mapping, row, specs) {
  for (const spec of specs) {
    const rel = ownRelationship(mapping, spec.navigation);
    const children = row[spec.navigation];
    if (!rel || rel.many === false || !(rel.to || rel.intersect) || !Array.isArray(children)) continue;
    const target = t.store.resolveMapping(rel.entity);
    const parentId = row[mapping.idColumn];
    if (!rel.intersect) await addParentReference(t, mapping, target, rel, parentId, children);
    const linked = { ...spec, filter: linkedFilter(spec.filter, permissionFilterText(t, target)) };
    // In the request's order (dec17-portal r10-spare-expand-ab-1797681411644 and r10-spare-expand-enabled-ab-1797681833660
    // expand-single-and-collection-top:collection-top: ($select=…;$top=1;$orderby=…) linked ?$select=…&$top=1&$orderby=…).
    const written = (spec.optionOrder ?? []).filter((key) => NEXT_LINK_OPTIONS.includes(key));
    const options = [...written, ...NEXT_LINK_OPTIONS.filter((key) => !written.includes(key))]
      .filter((key) => linked[key] != null && linked[key] !== '')
      .map((key) => `$${key}=${encodeURIComponent(linked[key])}`);
    const query = options.length ? `?${options.join('&')}` : '';
    const suffix = query.replaceAll('%2C', ',');
    row[`${spec.navigation}@odata.nextLink`] =
      `${t.deps.origin}/_api/${mapping.entitySet}(${parentId})/${spec.navigation}${suffix}`;
  }
  return row;
}

/**
 * Tables a FetchXML query reads, which each need read permission: the root and every
 * link-entity, in document order. A structural many-to-many traversal of an intersect
 * (structuralIntersects) reads no intersect table of its own; the tables it joins are
 * still checked, as the engine checks them.
 */
const PORTAL_FETCH = { authoredPortalFetchXml: true };
function fetchTables(store, xml, identity) {
  const plan = planFetch(parseXmlDocument(xml, { root: 'fetch' }), {
    profile: 'webapi',
    limits: store.querySettings().fetchLimits,
    linkBudgetError: store.observed?.fetchLinkBudgetError,
  });
  const mappingOf = new Map([[plan.root, store.resolveMapping(plan.root.attrs.name)]]);
  for (const link of plan.links) mappingOf.set(link, store.resolveMapping(link.attrs.name));
  const structural = structuralIntersects(plan, mappingOf);
  // The portal asks a signed-in contact for no permission on the table of a link with link-type="any" in a filter
  // (recorded 2026-12-23, two runs), nor on that of an inner link directly inside one (opensInAnyLink).
  const unchecked = new Set(store.uncheckedAnyLinks(plan.fetch, identity, PORTAL_FETCH));
  const read = [plan.root, ...plan.links.filter((link) => !structural.has(link) && !unchecked.has(link))];
  // The pairs of a relationship that lead on to another table than its own: the portal asks for the relationship's table in
  // their place (recorded 2026-12-31, two runs). What it answers when the visitor may read every other table is not
  // recorded, so the pairs themselves are asked for last.
  const pairs = [];
  const tables = read.map((node) => {
    const { logicalName } = mappingOf.get(node);
    if (!node.children.some((child) => child.name === 'link-entity')) return logicalName;
    const near = [plan.root, ...plan.links].find((owner) => owner.children.includes(node));
    const relationship = Object.values((near && mappingOf.get(near).relationships) ?? {}).find(
      ({ intersect }) => intersect?.entity === logicalName,
    );
    if (!relationship) return logicalName;
    pairs.push(logicalName);
    return relationship.entity;
  });
  return [...new Set([...tables, ...pairs])];
}

/**
 * FetchXML context as Dataverse builds it: root attributes in document order,
 * lookups as _x_value,x, followed by x() for each lookup. The primary key
 * leads when the query doesn't select it.
 */
function fetchLookupNavigation(mapping, attribute) {
  const names = Object.entries(mapping.relationships ?? {})
    .filter(([, rel]) => rel.many === false && rel.from === attribute)
    .map(([name]) => name);
  return names.length === 1 ? names[0] : attribute;
}

// The root columns the context of a FetchXML read lists, as a direct Dataverse read of the same query does (recorded live
// 2026-12-22, two equal runs, with and without Prefer): the requested ones, the key, a column that is only ordered by, the
// name of a file, and a file read under an alias by its own name. Nothing of a link is listed. A name or an order column
// that the query did not request is left out when the first row has no value, and a requested file that the first row does
// not have is listed at the end (recorded 2026-12-24, two runs; for an order column with a direct read only).
function fetchContextColumns(t, mapping, info, first) {
  const isFile = (name) =>
    t.store.fieldDefinition(mapping.logicalName, name, t.deps.metadata)?.dataverseType === 'file';
  const groupOf = ({ key, aliased, attribute, orderAdded, fileNameOf }) => {
    if ((orderAdded || fileNameOf) && first?.[key] == null) return null;
    if (fileNameOf) return t.policy?.fileNameReadable(fileNameOf) === false ? null : 'fileName';
    if (aliased) return isFile(attribute) ? 'aliasedFile' : null;
    if (t.policy?.virtualName(attribute)) return null;
    if (orderAdded) return 'ordered';
    const ofFile = attribute.endsWith('_name') && isFile(attribute.slice(0, -'_name'.length));
    if (first && first[key] == null && (ofFile || isFile(attribute))) return 'missingFile';
    return ofFile ? 'fileName' : 'requested';
  };
  const groups = Object.groupBy(
    info.columns.filter((column) => column.alias == null && !column.aggregate),
    groupOf,
  );
  const named = (group) => (groups[group] ?? []).map(({ attribute }) => attribute);
  // The primary key a non-distinct query did not list follows the authored columns (hosted session F7,
  // api-s1-loc-fields locations-fetch-regarding, runs a and b: name,relativeurl -> (name,relativeurl,<id>); hosted session
  // F1 fetch-webapi-owner-columns kept an authored id where it was authored).
  const id = info.aggregate || info.distinct ? [] : [mapping.idColumn];
  return [
    ...new Set([
      ...named('requested'),
      ...id,
      ...named('ordered'),
      ...named('fileName'),
      ...named('aliasedFile'),
      ...named('missingFile'),
    ]),
  ];
}

function fetchContext(t, mapping, info, rows) {
  if (info.aggregate || !rows.length) return `${t.deps.origin}/_api/$metadata#${mapping.entitySet}`;
  const parts = [],
    lookups = [];
  for (const attribute of fetchContextColumns(t, mapping, info, rows[0])) {
    const definition = t.store.fieldDefinition(mapping.logicalName, attribute, t.deps.metadata);
    const name = propertyName(mapping, attribute, definition);
    if (name !== attribute) {
      // The lookup's single-valued navigation property names it (hosted capture 2026-12-05: `_x_value,X_Nav,...,X_Nav()`
      // for a lookup whose navigation is schema-cased); a lookup without a declared navigation keeps its logical name.
      const navigation = fetchLookupNavigation(mapping, attribute);
      parts.push(name, navigation);
      lookups.push(`${navigation}()`);
    } else parts.push(name);
  }
  return `${t.deps.origin}/_api/$metadata#${mapping.entitySet}(${[...parts, ...lookups].join(',')})`;
}

// The portal reads the fetch element's paging itself before Dataverse: a top that is no whole number up to 5000, or a
// count page size with $count=true, fails there with 500 9004010A (dec17-portal spare-more2-a-1797640261018 and
// spare-more2-b-1797640448536 fetchxml-top-malformed top="abc", fetchxml-top-out-of-range top="5001",
// fetchxml-with-count count="1" with $count=true). A Prefer odata.maxpagesize is such a page size too
// (r13-spare-count-paging-a-1797727205024 and -b-1797727311372 fetchxml-p1: <fetch> without count, $count=true and
// odata.maxpagesize=2).
// Whether a Prefer header asks for a page size other than 0 (odata-paging.mjs reads 0 as no page size).
const preferredPageSize = (prefer) =>
  /(?:^|,)\s*odata\.maxpagesize\s*=\s*0*[1-9]\d*\s*(?:,|$)/i.test(String(prefer ?? ''));

function assertPortalFetchPaging(xml, counted, preferPaged) {
  let fetch;
  try {
    fetch = parseFetchXml(xml);
  } catch {
    return;
  }
  const top = fetch.attrs?.top;
  if (top != null && (!/^\d+$/.test(String(top).trim()) || Number(top) > 5000))
    throw new DataError(`The fetch top '${top}' is not a page size the portal reads.`, 500, 'WebApiFetchXmlUnreadable');
  if (counted && (fetch.attrs?.count != null || preferPaged))
    throw new DataError(
      'A FetchXML count with $count=true is not read by the portal.',
      500,
      'WebApiFetchXmlUnreadable',
    );
  return fetch.attrs;
}

// A FetchXML read without its own page size is paged by Prefer odata.maxpagesize as by a count attribute: the first page
// with the paging cookie and morerecords, and no @odata.nextLink (dec17-portal r14-spare-nextlink-prefer-a-1797728866012
// and -b-1797729001291 fetchxml-prefer: <fetch> with odata.maxpagesize=2 answered two of five rows so, whatever Prefer
// the same URL was read with later).
function preferPagedFetchXml(xml, prefer, attrs) {
  const size = Number(/(?:^|,)\s*odata\.maxpagesize\s*=\s*(\d+)\s*(?:,|$)/i.exec(String(prefer ?? ''))?.[1] ?? 0);
  if (!size || !attrs) return xml;
  if (attrs.count != null || attrs.top != null || /^(?:true|1)$/i.test(String(attrs.aggregate ?? ''))) return xml;
  return String(xml).replace(/<fetch\b/, `<fetch count="${Math.min(size, 5000)}"`);
}

/**
 * Tells the developer that the portal sends a matchfirstrowusingcrossapply link without its type, so every matching row comes
 * back (recorded live 2026-12-24, two runs). `xml` is the query the portal sends for `authoredXml`.
 */
function reportIgnoredFirstRow(t, authoredXml, xml) {
  const firstRowLinks = (node) => [
    ...(node.attrs['link-type'] === 'matchfirstrowusingcrossapply' ? [node.attrs.name] : []),
    ...(node.children ?? []).flatMap(firstRowLinks),
  ];
  const linked = (query) => firstRowLinks(parseXmlDocument(query, { root: 'fetch' }));
  if (xml === authoredXml || !authoredXml.includes('matchfirstrowusingcrossapply') || linked(xml).length) return;
  for (const table of new Set(linked(authoredXml)))
    t.deps.reportUncheckedRead?.({
      code: 'WEBAPI_LINK_TYPE_IGNORED',
      severity: 'warning',
      table,
      readTable: t.mapping.logicalName,
      message: `The portal Web API ignores link-type="matchfirstrowusingcrossapply" on the link to ${table}: a row of ${t.mapping.logicalName} comes back once for each matching row of ${table}, and one without a match is missing. Pick the first row in the page's script, or read ${table} with a query of its own.`,
    });
}

async function getFetch(t) {
  const { url, store, deps, mapping } = t;
  const rawXml = url.searchParams.get('fetchXml');
  const counted = url.searchParams.get('$count') === 'true';
  const prefer = t.req.headers.prefer;
  const attrs = assertPortalFetchPaging(rawXml, counted, preferredPageSize(prefer));
  const authoredXml = preferPagedFetchXml(rawXml, prefer, attrs);
  assertPortalFetchConvertible(store, authoredXml, deps.metadata);
  const nativePolicy = !deps.identity?.admin && store.observed?.tablePermissionQueryPipeline === 'native-classic';
  let xml = authoredXml;
  try {
    if (!deps.identity?.admin) xml = authorPortalFetch(store, authoredXml);
  } catch (error) {
    // Dataverse refuses the link type, so the portal's own check of the columns comes first.
    if (error.details?.innerCode === '0x8004111c')
      assertFetchColumns(t, deps, store, authoredXml, mapping, nativePolicy);
    throw error;
  }
  // Return 403 90040120 when any table the query reads (root or link-entity) has no read permission for the caller,
  // instead of silently empty joins, before the Web API settings of those tables (dec17-portal spare-more
  // fetchxml-link-entity-no-permission, runs a and b: a link to a table without settings or permission answered 403).
  // Only a query that cannot be read, as one with an unknown column, fails before them (recorded live 2026-12-23, two sites).
  let project, refusal;
  try {
    project = prepareFetchProjection(t, deps, store, xml, mapping, nativePolicy);
    // A link type that the portal does not send opens no table that is not enabled: that such a link counts as the inner one
    // it becomes is not recorded.
    if (xml !== authoredXml) assertFetchColumns(t, deps, store, authoredXml, mapping, nativePolicy);
  } catch (error) {
    if (error?.code === 'WebApiFetchXmlUnreadable') throw error;
    refusal = error;
  }
  admitReadableFetchTables(store, xml, deps);
  if (refusal) throw refusal;
  if (store.enhancedAuthorization())
    for (const table of fetchTables(store, xml, deps.identity ?? {}))
      store.assertNotesListed(table, deps.identity ?? {});
  const queryFault = portalFetchQueryFault(store, xml, deps.metadata);
  if (queryFault) throw queryFault;
  reportIgnoredFirstRow(t, authoredXml, xml);
  const execute = () =>
    store.fetchXml(authoredXml, deps.identity, {
      awaitIo: true,
      profile: 'webapi',
      portalRequest: true,
      authoredPortalFetchXml: true,
      metadata: deps.metadata,
      returnTotal: counted,
      reportUncheckedRead: deps.reportUncheckedRead,
    });
  const fetched =
    typeof store.withPortalReadSources === 'function'
      ? await store.withPortalReadSources(deps.identity, { fetchXml: xml }, execute)
      : await execute();
  const body = fetchBody(t, fetched, { xml, authoredXml, nativePolicy, counted, project });
  return send(t, 200, body);
}

export function fetchBody(t, fetched, { xml, authoredXml = xml, nativePolicy, counted, project }) {
  const { store, mapping } = t;
  const info = fetched.columns;
  const linkOrdinals = fetched.permissionQuery?.authoredLinkOrdinals;
  const body = { '@odata.context': fetchContext(t, mapping, info, fetched.entities) };
  if (
    counted ||
    (fetched.total_record_count >= 0 && fetchTotalRequested(authoredXml)) ||
    (nativePolicy && fetched.total_record_count >= 0 && !fetched.providerAnswered)
  )
    body['@odata.count'] = Math.max(fetched.total_record_count, 0);
  body['@Microsoft.Dynamics.CRM.totalrecordcount'] = fetched.total_record_count;
  body['@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded'] = fetched.total_record_count_limit_exceeded;
  body['@Microsoft.Dynamics.CRM.globalmetadataversion'] = globalMetadataVersion(store);
  addFetchResponseAnnotations(body, fetched, info, xml, store);
  body.value = fetched.entities.map((row) => {
    const value = project(t.formatter.formatFetchRow(row, info, { authoredPortalFetchXml: true }), info, linkOrdinals);
    return info.aggregate ? value : t.formatter.orderEntity(value, mapping);
  });
  return body;
}

// A FetchXML read with returntotalrecordcount="true" answers the total as @odata.count, as $count=true does (dec17-portal
// r13-spare-count-paging-a-1797727205024 and -b-1797727311372 fetchxml-paging-p1: count="2" page="1"
// returntotalrecordcount="true" answered @odata.count 5 with two of the five rows).
function fetchTotalRequested(xml) {
  try {
    return /^(?:true|1)$/i.test(String(parseFetchXml(xml).attrs?.returntotalrecordcount ?? '').trim());
  } catch {
    return false;
  }
}

// A FetchXML text that does not parse, or a condition naming an alias the query does not have, is the portal's own
// failure: 500 9004010A (dec17-portal spare-more fetchxml-malformed and fetchxml-unknown-alias, runs a and b).
function unreadableFetch(cause) {
  // `<` in an attribute value: live 2026-12-22.
  const malformed =
    cause?.code === 'InvalidRequest' &&
    (cause.details?.malformedXml === true || /^(?:Malformed|Unterminated) FetchXML/.test(cause.message));
  const alias = cause?.code === 'InvalidFetchXml' && cause.details?.innerCode === '0x8004110a';
  // A column the table does not have, as an attribute or in a condition (dec17-portal r6-spare-fetch-a-1797654827444 and
  // r6-spare-fetch-b-1797654899301 fetchxml-portal-unknown-column).
  const column = cause?.code === 'InvalidAttribute';
  // A joined table that does not exist, before the permissions of the other tables (recorded 2026-12-31, two runs). The set
  // of the address names the listed table.
  const table = cause?.code === 'UnknownEntity';
  if (!malformed && !alias && !column && !table) return cause;
  // Without an inner error, also with Webapi/error/innererror on (r6-spare-fetch-config-ab-1797657358485 unknown-column).
  return new DataError(cause.message, 500, 'WebApiFetchXmlUnreadable', { hideInner: true });
}

// The portal's authoring conversion reads the query first: an unreadable one fails there as it does later.
function authorPortalFetch(store, xml) {
  try {
    return preparePortalFetchXml(xml, {
      linkTypes: store.observed?.webApiFetchXmlLinkTypes ?? 'portal-classic',
      dropsTop: true,
      objectModel: true,
    });
  } catch (error) {
    throw unreadableFetch(error);
  }
}

// A query whose own joins and filter links pass a limit fails its admission, before any table permission (recorded
// 2026-12-24, two runs, beside 14 Parent permissions). The text is for the developer; the answer does not have it.
function fetchReadFailure(deps, cause) {
  if (!deps.identity?.admin && cause.details?.innerCode === '0x8004430d')
    return new DataError(
      `The joins and filter links of the query itself pass a limit, without those of table permissions. ${cause.message}`,
      500,
      'PortalQueryAdmissionFailure',
      { phase: 'native-api-admission' },
    );
  return unreadableFetch(cause);
}

function admitReadableFetchTables(store, xml, deps) {
  try {
    admitFetchTables(store, xml, deps);
  } catch (error) {
    throw fetchReadFailure(deps, error);
  }
}

function admitFetchTables(store, xml, deps) {
  if (deps.identity?.admin || store.state.settings?.permissionMode === 'permissive') return;
  const tables = [...fetchTables(store, xml, deps.identity ?? {})];
  const denied = tables.filter((table) => !store.rules(table, 'read', deps.identity).length);
  const broken = tables.filter((table) => failsUnlinked({ store, deps }, table));
  // A permission that names no relationship: on the enhanced data model the query fails where the visitor reads every joined
  // table, on the standard one a table without Read is refused first (each recorded 2027-01-01 on that model only, two runs).
  if (isEnhancedModel(store)) {
    if (broken.length && denied.every((table) => table === tables[0] && broken.includes(table)))
      throw unlinkedFailure();
  } else {
    const unread = denied.find((table) => !broken.includes(table));
    if (unread) throw readDenied(store, unread);
  }
  if (denied.length) throw readDenied(store, denied[0]);
}

// Whether a signed-in contact reads every row of a table by a Global permission.
function readsEveryRow(store, identity) {
  if (!identity?.contactId) return () => false;
  return (table) => {
    const rules = store.rules(table, 'read', identity);
    return rules.length > 0 && rules.every((rule) => (rule.scope ?? 'global') === 'global');
  };
}

function prepareFetchProjection(t, deps, store, xml, mapping, nativePolicy) {
  try {
    return webApiFetchPolicy(policyPortal(store, deps), store, xml, mapping.logicalName, {
      structuralJoinFields: nativePolicy,
      readsEveryRow: readsEveryRow(store, deps.identity),
    });
  } catch (cause) {
    throw fetchReadFailure(deps, cause);
  }
}

/** Refuses a query that uses a column which is not enabled for the Web API; any other fault of it is left to the caller. */
function assertFetchColumns(...query) {
  try {
    prepareFetchProjection(...query);
  } catch (error) {
    if (error.code === 'WebApiFieldNotEnabled') throw error;
  }
}

/** The root links of a query, for an answer that the local engine did not make. */
function plannedRootLinks(xml, store) {
  if (!xml.includes('<link-entity')) return [];
  const plan = planFetch(parseXmlDocument(xml, { root: 'fetch' }), {
    profile: 'webapi',
    limits: store.querySettings().fetchLimits,
    linkBudgetError: store.observed?.fetchLinkBudgetError,
  });
  return plan.root.children
    .filter((node) => node.name === 'link-entity')
    .map((link) => ({ alias: plan.aliasOf.get(link), to: link.attrs.to }));
}

function addFetchResponseAnnotations(body, fetched, info, xml, store) {
  // The answer names each root link of the executed query, also those that table permissions add (recorded 2026-12-23, two
  // runs), and an unaliased link even for an empty result (dec17-portal spare-more2 a/b
  // fetchxml-link-type-in-filter:exists).
  for (const { alias, to } of info.rootLinks ?? plannedRootLinks(fetched.executedXml ?? fetched.xml ?? xml, store))
    if (alias) body[`@${alias}.OData.Community.Display.V1.CurrentEntityField`] = to;
  // The final page carries neither morerecords nor the paging cookie (fetchxml/page-results).
  if (!fetched.more_records) return;
  // A page with more rows carries the paging cookie, then morerecords (dec17-portal spare-more fetchxml-paging-cookie page1
  // and page2, runs a and b; hosted session F1 webapi-page-1-of-2).
  if (fetched.paging_cookie)
    body['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie'] = webApiPagingCookie(
      fetched.paging_cookie,
      Number(info.page ?? 1),
    );
  body['@Microsoft.Dynamics.CRM.morerecords'] = true;
}

async function getCount(t) {
  const { url, store, deps } = t;
  const { mapping, params } = assertOwnTableRead(t, 'count', url.searchParams);
  params.set('$select', mapping.idColumn);
  const result = await store.query(mapping.logicalName, params, deps.identity, undefined, queryOptions(t));
  return sendText(t, Math.min(result.value.length, WEBAPI_COUNT_LIMIT));
}

// A nested child page is scoped to the parent navigation. Keep the portal signature and all access checks on follow-up.
function linkChildPages(t, mapping, row, specs, moreChildren) {
  for (const spec of specs) {
    const children = row[spec.navigation];
    if (!moreChildren.has(spec.navigation) || !Array.isArray(children) || !children.length) continue;
    const url = new URL(`/_api/${mapping.entitySet}(${row[mapping.idColumn]})/${spec.navigation}`, t.deps.origin);
    for (const key of ['select', 'filter', 'orderby', 'top'])
      if (spec[key] != null) url.searchParams.set('$' + key, spec[key]);
    url.searchParams.set('$expand', serializeExpand(spec.expand));
    // Sign the same configured columns that collectionPayload adds to a select-less child read.
    // Expansion permissions apply here. The follow-up still checks the child table's own enablement.
    const child = mapping.relationships[spec.navigation].entity;
    const paging = prepareODataPage({
      url: url.searchParams.has('$select')
        ? url
        : selectedUrl(url, webApiPolicy(policyPortal(t.store, t.deps), t.store, child, { expansion: true })),
      prefer: t.req.headers.prefer ?? '',
      identity: t.deps.identity,
      revision: t.store.dataRevision(),
      secret: pagingKey(t.store),
    });
    row[`${spec.navigation}@odata.nextLink`] = paging.nextLink(children.length, true);
  }
}

async function entityResponse(
  t,
  mapping,
  policy,
  id,
  params,
  { portalPrimaryKeyProjection = false, context = params } = {},
) {
  const expand = t.parseExpand(params.get('$expand'));
  const linksChildren = t.method === 'GET' && t.target.kind === 'entity' && nestedCollections(t, mapping, expand);
  const moreChildren = linksChildren ? new Set() : null;
  const result = await t.store.query(
    mapping.logicalName,
    params,
    t.deps.identity,
    undefined,
    queryOptions(t, { id, portalPrimaryKeyProjection, moreChildren }),
  );
  const projected = result.value[0];
  if (!projected) throw readNotFound(t, mapping, id);
  if (t.method === 'GET' && t.target.kind === 'entity') {
    assertChildrenLimit(t, mapping, expand);
    dropUnlistedExpands(t, mapping, expand, [projected]);
  }
  const row = shapeEntity(t, policy, mapping, projected, { fill: !params.has('$select'), expand });
  if (moreChildren?.size) linkChildPages(t, mapping, row, expand, moreChildren);
  return { '@odata.context': contextUrl(t, mapping, context, { entity: true }), ...row };
}

// A column refused in an expanded table is reported as that table's missing read grant when the caller holds none
// (dec17-portal scope-item-contact-parent-ab-1797636566155 contactread.a and contactread.b: $expand=pqpcf_contact($select=
// fullname) answered 403 90040120 for contact, whose columns the site never enables; 90040101 while the grant existed).
// The refusal by a column list comes after a missing row (404) and a missing permission on the table itself (recorded live
// 2026-12-23, two sites, with and without $select and with $expand).
function assertKeyedQuery(t, params) {
  try {
    t.policy.assertQuery(params);
    if (!params.has('$select') && !t.policy.fields.includes('*')) t.policy.assertSelectLess();
  } catch (error) {
    if (error?.code !== 'WebApiFieldNotEnabled') throw error;
    assertRowExists(t);
    assertTableReadable(t, t.mapping);
    if (error.details?.table && error.details.table !== t.mapping.logicalName)
      assertExpandReadable(t, t.mapping, params.get('$expand'));
    throw error;
  }
}

// A missing row is reported before an expanded table that the caller may not read (recorded live 2026-12-23, two sites), and
// so is the table of the row, for a visitor who is not signed in (recorded 2027-01-01, two runs on each of two sites). The
// order of two such tables for a signed-in visitor is not recorded.
function assertKeyedExpansion(t, expand) {
  try {
    assertReadExpansion(t, t.mapping, expand, true);
  } catch (error) {
    if (error?.code !== 'PermissionDenied') throw error;
    assertRowExists(t);
    const { mapping, store, deps } = t;
    const unread = isAnonymous(deps.identity ?? {}) && !store.rules(mapping.logicalName, 'read', deps.identity).length;
    throw unread ? readDenied(store, mapping.logicalName) : error;
  }
}

// 404 when the row of a keyed request is not stored. The rows of a virtual table are at its provider, which is not asked.
function assertRowExists(t) {
  const { mapping, store, target } = t;
  if (store.recordPipeline?.virtualProviders?.status(mapping.logicalName).virtual) return;
  const { id } = locate(t, mapping, target.key);
  if (id == null || !store.findByKey(mapping, id, { portalRequest: true, readOnly: true }))
    throw readNotFound(t, mapping, id ?? target.key);
}

async function entityProjection(t) {
  const { url, mapping, policy, target } = t;
  // Every supplied option is column-checked, even ones a single entity ignores.
  assertKeyedQuery(t, url.searchParams);
  const params = pick(url.searchParams, ['$select', '$expand']);
  // A select-less keyed read is refused like a select-less collection. It then returns the listed columns
  // (fillDeclaredColumns).
  const { id } = locate(t, mapping, target.key);
  // A keyed read granted only by a scope permission without a relationship fails as a collection does (dec17-portal
  // scope-self-and-account account.a and account.b: GET <set>(<id>) answered 500 9004010A).
  if (unlinkedScopeGrant(permissionRules(t.store) ?? [], mapping.logicalName, t.deps.identity))
    assertTableReadable(t, mapping);
  assertUnlinkedParentGrant(t, mapping, 'read');
  assertNoEmptyOption(url.searchParams, ['$filter']);
  assertRowExists(t);
  t.store.assertRecordCheckQuery(mapping.logicalName, id, t.deps.identity);
  await readRecord(t, mapping, id, target.key, params.get('$expand'));
  policy.assertWildcard();
  assertReadExpansion(t, mapping, params.get('$expand'), true);
  const portalPrimaryKeyProjection =
    GUID_PATTERN.test(target.key) && url.searchParams.size === 1 && Boolean(parseSelect(params.get('$select'))?.length);
  // The context URL of a select-less keyed read names the listed columns, as a collection's does (two hosted
  // sites, 2026-12-05: #<set>(<key>,<column>,...)/$entity).
  const context = new URLSearchParams(params);
  const listed = params.has('$select') || policy.fields.includes('*') ? [] : policy.selectLessColumns();
  if (listed.length) context.set('$select', listed.join(','));
  return entityResponse(t, mapping, policy, id, params, { portalPrimaryKeyProjection, context });
}

async function getEntity(t) {
  const body = await entityProjection(t);
  // The gateway drops If-None-Match on reads too: 200 with the body for the current ETag (dec17-portal
  // read-if-none-match-current-etag-304, two runs).
  return send(t, 200, body);
}

/** Read a summary's authorized source before response annotations and binary hydration. The caller owns the serialized read. */
export function readWebApiSummaryEntity(url, deps, project) {
  const target = parseWebApiRoute(url.pathname);
  if (target.kind !== 'entity')
    throw new DataError('Data summarization requires an entity set or an entity URL.', 404, 'ResourceNotFound');
  // A primary key or a declared, active alternate key resolves as the Web API GET resolves it (locate, findByKey).
  const t = summaryReadContext(url, deps, target);
  return preparePortalRead(t, async () => project(await entityProjection(t), t.mapping));
}

/**
 * Read a collection summary's authorized source: the page a portal Web API GET of the same query returns (its $filter,
 * $orderby, $top, $count, $apply, nested $expand options, Prefer odata.maxpagesize and $skiptoken), permission-filtered,
 * before response annotations and binary hydration. The caller owns the serialized read.
 */
export function readWebApiSummaryCollection(url, deps, project, { prefer } = {}) {
  const target = parseWebApiRoute(url.pathname);
  if (target.kind !== 'collection')
    throw new DataError('Data summarization requires an entity set or an entity URL.', 404, 'ResourceNotFound');
  // FetchXML is its own read lane (getFetch): its permission compilation and projection have no summary projection.
  if (url.searchParams.has('fetchXml') || url.searchParams.has('fetchxml'))
    throw new DataError(
      'Data summarization reads OData query options, not FetchXML.',
      400,
      'InvalidDataSummaryRequest',
    );
  const t = summaryReadContext(url, deps, target, prefer);
  return preparePortalRead(t, async () => {
    const body = await collectionPayload(t);
    return project(body.value, t.mapping, { apply: url.searchParams.has('$apply') });
  });
}

function summaryReadContext(url, deps, target, prefer) {
  if (deps.identity?.admin || deps.store.state.settings.permissionMode === 'permissive')
    throw new DataError('Local data summarization requires enforced portal permissions.', 403, 'PermissionDenied');
  const headers = typeof prefer === 'string' && prefer ? { prefer } : {};
  // A summary keeps the read checks it had before hosted session F1: the F1 $apply and continuation checks were
  // recorded on /_api, not on the summarization API.
  return { ...requestContext({ method: 'GET', headers }, null, url, deps, target, 'GET'), summary: true };
}

async function navigationTarget(t) {
  const rel = t.mapping.relationships[t.target.segment];
  if (rel.many === false) t.policy.assertPath([t.target.segment]);
  else assertCollectionNavigation(t);
  const targetMapping = t.store.resolveMapping(rel.entity);
  const targetPolicy = webApiPolicy(policyPortal(t.store, t.deps), t.store, targetMapping.logicalName);
  const { id } = locate(t, t.mapping, t.target.key);
  const parent = await readRecord(t, t.mapping, id, t.target.key);
  const related = t.store
    .queryContext(t.deps.identity, { metadata: t.deps.metadata, portalRequest: true })
    .related(parent, rel, t.mapping.logicalName)
    .map((row) => row[targetMapping.idColumn]);
  return { rel, targetMapping, targetPolicy, related };
}

// A collection-valued navigation read (hosted session F1, AUTH-03c, two runs each way): the related table's read permission
// is refused first (403 90040120, before the related table's Web API settings), then a navigation that is not a listed
// field of the request's table is refused as an all-columns read of that table (403 90040101 "Attribute All Columns in
// table <table> is not enabled for Web Api.").
function assertCollectionNavigation(t) {
  assertExpandReadable(t, t.mapping, null, [{ navigation: t.target.segment, expand: [] }]);
  try {
    t.policy.assertPath([t.target.segment]);
  } catch (error) {
    if (error?.code !== 'WebApiFieldNotEnabled' || error.details?.attribute !== t.target.segment) throw error;
    throw new DataError(
      `Attribute All Columns in table ${t.mapping.logicalName} is not enabled for Web Api.`,
      403,
      'WebApiFieldNotEnabled',
      { attribute: 'All Columns', table: t.mapping.logicalName },
    );
  }
}

async function getNavigation(t) {
  const { rel, targetMapping, targetPolicy, related } = await navigationTarget(t);
  if (rel.many !== false) return getCollection(t, { mapping: targetMapping, policy: targetPolicy, ids: related });
  const params = pick(t.url.searchParams, ['$select', '$expand']);
  targetPolicy.assertQuery(params);
  // Without $select the related row is a select-less read (hosted session F1, API-02c, two runs).
  if (!params.has('$select') && !targetPolicy.fields.includes('*')) targetPolicy.assertSelectLess();
  // The related table needs read permission, as for $expand and collection navigations.
  assertExpandReadable(t, t.mapping, null, [
    { navigation: t.target.segment, expand: t.parseExpand(params.get('$expand')) },
  ]);
  if (!related.length) return sendNoContent(t);
  return send(t, 200, await entityResponse(t, targetMapping, targetPolicy, related[0], params));
}

// A navigation's $count is refused in routeTarget; a segment that names no navigation is not a resource.
function getNavigationCount(t) {
  throw notFound(t.target.segment);
}

async function getProperty(t, raw) {
  const { mapping, policy, target } = t;
  if (mapping.relationships?.[target.segment]) throw notFound(raw ? '$value' : target.segment);
  policy.assert(target.segment);
  const { id } = locate(t, mapping, target.key);
  await readRecord(t, mapping, id, target.key);
  const params = new URLSearchParams({ $select: target.segment });
  const result = await t.store.query(mapping.logicalName, params, t.deps.identity, undefined, queryOptions(t, { id }));
  const formatted = t.formatter.formatEntity(result.value[0] ?? {}, mapping, { etag: false });
  const lookup = /^_(.+)_value$/.test(target.segment) ? target.segment : `_${target.segment}_value`;
  let value = own(formatted, target.segment) ? formatted[target.segment] : formatted[lookup];
  if (value != null && fileKind(t) === 'image') {
    const row = { [mapping.idColumn]: id, [target.segment]: value };
    await hydrateImages(t, row, mapping);
    value = row[target.segment];
  }
  if (
    value == null &&
    ATTACHMENT_COLUMNS[mapping.logicalName] === target.segment &&
    typeof t.deps.attachmentBody === 'function'
  )
    value = await t.deps.attachmentBody(mapping.logicalName, { [mapping.idColumn]: id }, { strict: raw });
  if (value == null) return sendNoContent(t);
  if (raw) return sendText(t, isExactNumeric(value) ? value.value : value);
  return send(t, 200, { value });
}

// ---- writes

function holdsJsonObject(text) {
  try {
    return isPlainObject(JSON.parse(text));
  } catch {
    // The OData token classifier formats rejected primitive roots.
    return false;
  }
}

/** Tells the developer that the page sent its JSON object as a string, which a hosted site accepts. */
function reportStringBody(t, body, table = t.mapping.logicalName) {
  if (!holdsJsonObject(body)) return;
  t.deps.reportUncheckedRead?.({
    code: 'WEBAPI_STRING_BODY_REFUSED',
    severity: 'warning',
    table,
    setting: 'webApiRequestBody',
    message: `The body of this ${t.req.method} is a JSON string that holds an object, as JSON.stringify gives when it is called twice. Mirage refuses it. The recorded sites accept it and then do not check Webapi/${table}/fields. Send the object itself. Only while the page cannot be changed, set observed.webApiRequestBody to portal-classic: Mirage then reads the string and still checks the columns.`,
  });
}

function decodePortalClassicBody(t, body, { mapping, policy }) {
  if (!holdsJsonObject(body)) return body;
  const source = body;
  body = attachODataJsonSource(parseExactJson(source, { allowFiniteDouble: true }), source);
  // Decoding changes only transport representation. All ordinary write and entity policies still run below.
  const unknown = rejectedGatewayProperty(body, {
    mapping,
    fields: policy.fields,
    metadataFields: [t.deps.portal?.webApiEntities?.[mapping.logicalName]?.fields],
    assertWrite: policy.assertWrite,
    operation: t.req.method === 'POST' ? 'create' : 'update',
  });
  if (unknown)
    throw attachODataReaderDetails(badRequest(`Unknown property '${unknown}'.`, 'InvalidRequest', '0x80048d19'), {
      kind: 'unknown-property',
      property: unknown,
      logicalName: mapping.logicalName,
    });
  return body;
}

const tooLarge = () =>
  new DataError('Request message length is too large.', 413, 'PayloadTooLarge', { innerCode: '0x8004418a' });
// The request stream is read once; a later reader of the same request gets the same body.
async function readBody(t, options) {
  t.bodyRead ??= readRequestBody(t, options);
  return t.bodyRead;
}

// The members of { "value": … } are no columns: nothing of such a body is compared with a table when it is decoded.
const VALUE_BODY = { mapping: { schemaComplete: false }, policy: {} };

// row: the mapping and the Web API policy of the table whose row the body is, when it is not the addressed one.
async function readRequestBody(t, { arrayRoot = false, row = t } = {}) {
  let body;
  try {
    body = await t.deps.jsonBody(t.req, { allowEmpty: false, odataErrorDetails: true });
  } catch (error) {
    // The host's body limit answers as the Web API's own request limit does: the envelope with 413 0x8004418a.
    if (error?.status === 413) throw tooLarge();
    throw invalidJsonPayload(error);
  }
  // A create whose body is an array of one object creates that object's row (dec17-portal spare-more create-array-root,
  // runs a and b: 204 and the row with the element's name).
  if (arrayRoot && Array.isArray(body) && body.length === 1 && isPlainObject(body[0])) body = body[0];
  if (typeof body === 'string') {
    t.stringBody = true;
    if (t.deps.portal?.observed?.webApiRequestBody === 'portal-classic') body = decodePortalClassicBody(t, body, row);
    else reportStringBody(t, body, row.mapping.logicalName);
  }
  // The parsed body is the webapi span's input (captured, redacted, only at level full).
  t.span?.setInput(() => body);
  t.odataNumberLexemes = odataNumberLexemes(body);
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw attachODataReaderDetails(
      badRequest('The request body must be a JSON object.', 'InvalidRequest', '0x0'),
      odataRootDetails(body),
    );
  return body;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Text that is no JSON is a Dataverse payload error: 400 9004010D with cdscode 0x80048d19 (dec17-portal spare-more
// create-malformed-json, runs a and b). An empty body keeps its own code.
function invalidJsonPayload(error) {
  if (error?.code === 'INVALID_REQUEST' && error.details?.innerCode == null)
    error.details = { ...error.details, innerCode: '0x80048d19' };
  return error;
}

/** @odata.bind and @odata.id references must stay on this portal (or its live origin). */
const missingReference = (name, target, id) =>
  new DataError(`${name}: ${target.logicalName} has no record with the ID ${id}.`, 404, 'InvalidLookup', {
    hideInner: true,
  });
const PORTAL_RELATIVE_REFERENCE = /^\/(?!_api\/)[A-Za-z_]\w*\((?![{'])[^()]+\)$/;
// A relative reference is read only as /<entity set>(<key>): without the leading slash, with the /_api/ prefix, or with
// the key in braces or quotes it fails as an unreadable reference, also for a lookup the list does not name (dec17-portal
// r11-spare-bind-forms-ab-1797695717915 bind-value-forms no-leading-slash, api-prefix, braces and quoted: 500 9004010A in
// the before, listed.a, listed.b and restored phases). A $ref has its own rules: an @odata.id is read in
// assertReferenceBody and a relative $id is refused after the permissions (assertReferenceAddress).
function unreadableReference({ id, origin }, value, name) {
  if (!GUID_PATTERN.test(id) && !parseKeySegment(id)) return true;
  const bound = name !== '@odata.id' && name !== '$id';
  return bound && !origin && !PORTAL_RELATIVE_REFERENCE.test(String(value).trim());
}
// The row that a reference names is looked up before the column list is asked: a bind of a navigation that the list does
// not hold answers the 404 of its missing row. Only a name that is no navigation of the table is refused first, as not
// enabled (upstream-refusal-order, two runs). `rights` are those a bind asks of the written rows (bindRights).
function assertReferencedRow(t, value, name, reference, { lookupTable, unknownBind, rights }) {
  const target = t.store.resolveMapping(lookupTable ?? reference.set);
  if (!unknownBind) rights?.offered(lookupTable ? target : null, { [name]: value });
  if (t.store.findByKey(target, reference.id, { readOnly: true })) return;
  if (unknownBind) {
    t.policy.assertWrite({ [name]: value }, t.method === 'POST' ? 'create' : 'update');
    rights?.offered(null);
  }
  if (lookupTable) rights?.row(target);
  // The $ref of a lookup leaves the missing row to Dataverse, whose 404 has its code (the same recording).
  if (lookupTable && name === '@odata.id') throw recordNotFound(target, reference.id);
  throw missingReference(name, target, reference.id);
}
/**
 * The table permissions that a bind asks of the rows being written, before the row it names is looked up: Create, or Write
 * on the row of an update, then Append To. So a visitor without them gets the same refusal whether that row exists or not
 * (upstream-bind-rights, two runs). Append on the named row follows when the store writes. `written` are the addressed row
 * and the new rows around the bind, outermost first: { mapping, row: the stored row of an update, parentDecides }.
 */
function bindRights(t, written) {
  const { store, deps } = t;
  const { identity } = deps;
  const { mapping, row } = written.at(-1);
  return {
    offered(target, bind) {
      for (const { mapping: table, row: stored, parentDecides } of written) {
        if (!table || parentDecides) continue;
        if (stored) {
          assertUnlinkedParentGrant(t, table, 'update');
          assertUpdatePermissionQueryAdmission(t, table);
        }
        store.assertWriteOffered(table, stored, identity);
      }
      if (!mapping || !target) return;
      // The store refuses this create later with the same answer. The column list comes first here, so that it does not tell
      // whether the named row exists.
      if (!row && written.length === 1 && store.bindRefusedAfterSteps(mapping, identity))
        t.policy.assertWrite(bind, 'create');
      else store.assertBindOffered(mapping, row, target, identity);
    },
    row(target) {
      if (mapping) store.assertBindOffered(mapping, row, target, identity, { ofRow: Boolean(row) });
    },
  };
}
function checkReferenceOrigin(t, value, name, { lookupTable = null, unknownBind = false, rights } = {}) {
  const failure = (message) =>
    new DataError(message, 500, 'WebApiInvalidReference', { innerCode: '0x80040203', hideInner: true });
  const reference = parseEntityReference(value);
  if (!reference || unreadableReference(reference, value, name)) throw failure(`Invalid entity reference in ${name}.`);
  if (reference.origin && !t.deps.origins.includes(reference.origin))
    // Dataverse reads the payload and refuses an absolute URL outside its service root: 400 with the CDS envelope, inner
    // 0x80048d19 naming both URLs (dec17-portal bind-absolute-portal-url, two runs). Mirage serves the organization at its
    // own origin. The CLR stack after the message is an evidenced template only (kind reference-origin).
    throw attachODataReaderDetails(
      new DataError(
        "Error identified in Payload provided by the user for Entity :'', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : Microsoft.Crm.CrmException: AbsoluteUri - " +
          String(value) +
          ' should contain ServiceRouteUri - ' +
          t.deps.origin +
          '/api/data/v9.1',
        400,
        'WebApiReferenceOutsideService',
        { innerCode: '0x80048d19', phase: 'payload' },
      ),
      { kind: 'reference-origin' },
    );
  assertReferencedRow(t, value, name, reference, { lookupTable, unknownBind, rights });
  return reference;
}
// The set a bind names only has to exist: its key is read in the lookup's own table (dataverse-records.mjs bindOne). An
// unknown set answered 500 9004010A and wrote nothing (recorded live 2026-12-22, two runs, create and update).
function assertBindSet(t, value, name) {
  const { set } = parseEntityReference(value) ?? {};
  if (set === undefined) return;
  try {
    resolveSet(t.store, set);
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    throw new DataError(`${name} names the unknown entity set ${set}.`, 500, 'WebApiInvalidReference', {
      hideInner: true,
    });
  }
}
function assertBindOrigins(t, body, written = [{ mapping: t.mapping }]) {
  for (const [key, value] of Object.entries(body ?? {})) assertBindEntry(t, key, value, written);
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function assertBindEntry(
  t,
  key,
  value,
  written,
) {
  const { mapping } = written.at(-1);
  if (key.endsWith('@odata.bind')) {
    const navigation = mapping?.relationships?.[key.slice(0, -'@odata.bind'.length)];
    const lookupTable = navigation?.many === false ? navigation.entity : null;
    for (const item of Array.isArray(value) ? value : [value]) {
      // The portal cannot read a bind of null in an update (recorded 2026-12-24, two runs); a DELETE $ref empties a lookup.
      if (item == null && lookupTable && t.method === 'PATCH')
        throw new DataError(
          `${key} is null. Send DELETE to its $ref to empty the lookup.`,
          500,
          'WebApiInvalidReference',
          {
            hideInner: true,
          },
        );
      if (item != null) assertBindSet(t, item, key);
      checkReferenceOrigin(t, item, key, {
        lookupTable,
        unknownBind: mapping === t.mapping && !navigation,
        rights: bindRights(t, written),
      });
    }
    return;
  }
  if (value && typeof value === 'object')
    for (const item of Array.isArray(value) ? value : [value])
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const nested = mapping?.relationships?.[key]?.entity;
        assertBindOrigins(t, item, [...written, { mapping: nested ? t.store.resolveMapping(nested) : null }]);
      }
}
// The portal gateway does not forward record preconditions or the return preference of a write to a row or a
// table (three recorded sites). This does not hold for file transfers or the direct Dataverse API.
const ignoresWriteHeaders = (t) => t.target.kind === 'entity' || t.target.kind === 'collection';

/** Tells the developer that the portal drops a header that would have guarded the write or returned the row. */
function reportIgnoredHeaders(t) {
  const { 'if-match': ifMatch, 'if-none-match': ifNoneMatch } = t.req.headers;
  // Every write of a key updates an existing row only, so `If-Match: *` asks for what happens anyway.
  const guards = [
    ifMatch != null && ifMatch.trim() !== '*' && 'If-Match',
    ifNoneMatch != null && 'If-None-Match',
  ].filter(Boolean);
  const names = [...guards, t.prefer.representation && t.req.method !== 'DELETE' && 'Prefer: return=representation'];
  const ignored = names.filter(Boolean);
  if (!ignored.length) return;
  t.deps.reportUncheckedRead?.({
    code: 'WEBAPI_WRITE_HEADER_IGNORED',
    severity: 'warning',
    table: t.mapping.logicalName,
    path: `/_api/${t.mapping.entitySet}${t.target.kind === 'entity' ? '(<id>)' : ''}`,
    headers: ignored,
    message: `The portal ignores ${ignored.join(' and ')} on this ${t.req.method}.${guards.length ? ' The write also runs when another user has changed the row in the meantime.' : ' The answer is 204 without the row: read the row again.'} Three recorded sites do this.`,
  });
}

const writeOptions = (t, extra = {}) => ({
  coerce: true,
  portalRequest: true,
  odataErrorDetails: true,
  odataNumberLexemes: t.odataNumberLexemes,
  ieee754Compatible: /(?:^|;)\s*IEEE754Compatible\s*=\s*(?:true|"true")\s*(?:;|$)/i.test(
    String(t.req.headers['content-type'] ?? ''),
  ),
  metadata: t.deps.metadata,
  ifMatch: ignoresWriteHeaders(t) ? undefined : t.req.headers['if-match'],
  ifNoneMatch: ignoresWriteHeaders(t) ? undefined : t.req.headers['if-none-match'],
  ...extra,
});
// Portal writes go through the organization's internal entries (dataverse-records.mjs, store.recordPipeline) once the
// portal policy (prepareWrite, table permissions in the store) has admitted them: the organization rules (state defaults,
// record hooks, audit and version columns, alternate-key answers) apply as on any organization write ("Dataverse and portal
// share data"). The portal's own value rules stay (no dataverseWebApi, the portal metadata). Without an organization on the
// store, the store writes directly. Under enhanced authorization the write runs as the visitor's mapped Dataverse user,
// called by the site's application user (portal-authorization.mjs principal), so column security profiles apply to it.
const portalContext = (t) => ({
  identity: t.deps.identity,
  portal: true,
  caller: null,
  method: t.req.method,
  headers: {},
  ...t.store.portalAuthorization?.principal(t.deps.identity),
});
// The portal the column policy reads: enhanced authorization bypasses the Web API column permissions (portal-authorization.mjs).
const policyPortal = (store, deps) => store.portalAuthorization?.webApiPortal(deps.portal) ?? deps.portal;
const internalOptions = (t, extra) => ({
  authorized: true,
  writeOptions: { ...writeOptions(t, extra), dataverseWebApi: false },
});
function portalCreate(t, mapping, data, extra) {
  const records = t.store.recordPipeline;
  if (!records) return t.store.createRecordAsync(mapping.logicalName, data, t.deps.identity, writeOptions(t, extra));
  const c = portalContext(t);
  // Enhanced authorization creates the row as the mapped user, whose roles must admit its owner.
  const options = { ...internalOptions(t, extra), authorizeOwner: Boolean(c.user) && t.store.enforcesPermissions() };
  return records.createInternal(c, mapping.logicalName, data, options);
}
function portalUpdate(t, mapping, id, data, extra) {
  assertUnlinkedParentGrant(t, mapping, 'update');
  assertUpdatePermissionQueryAdmission(t, mapping);
  const records = t.store.recordPipeline;
  if (!records)
    return t.store.updateRecordAsync(mapping.logicalName, id, data, t.deps.identity, writeOptions(t, extra));
  return records.updateInternal(portalContext(t), mapping.logicalName, id, data, internalOptions(t, extra));
}
// Some classic portals build the complete Update permission query before
// checking the addressed row. Qualify this independently: an oversized source
// graph can fail even for a row that would otherwise be denied. Do not execute
// the modeled query or apply this portal admission rule to SDK writes.
function assertUpdatePermissionQueryAdmission(t, mapping) {
  const store = t.store,
    identity = t.deps.identity;
  if (
    store.observed?.webApiUpdatePermissionQuery !== 'native-classic' ||
    identity?.admin ||
    store.state.settings?.permissionMode === 'permissive'
  )
    return;
  const xml = `<fetch><entity name="${xmlEscapeAttribute(mapping.logicalName)}"><attribute name="${xmlEscapeAttribute(mapping.idColumn)}"/></entity></fetch>`;
  const query = compilePermissionFetchXml(xml, {
    permissions: permissionRules(store),
    identity,
    mappings: store.state.mappings,
    operation: 'update',
    rules: store.rules.bind(store),
  });
  if (!query.permissionGranted) return;
  try {
    planFetch(parseXmlDocument(query.xml), {
      profile: 'webapi',
      limits: store.querySettings().fetchLimits,
      linkBudgetError: store.observed?.fetchLinkBudgetError,
    });
  } catch (error) {
    if (String(error.details?.innerCode).toLowerCase() === '0x8004430d')
      throw new DataError(
        'An unexpected error occurred while processing the request',
        500,
        'PortalQueryAdmissionFailure',
        { phase: 'native-api-admission' },
      );
    throw error;
  }
}
function portalRemove(t, mapping, id) {
  const records = t.store.recordPipeline;
  if (!records) return t.store.removeRecordAsync(mapping.logicalName, id, t.deps.identity, writeOptions(t));
  return records.removeInternal(portalContext(t), mapping.logicalName, id, internalOptions(t));
}
// Portal $ref associations run the organization's association pipeline (records.associateInternal/disassociateInternal:
// record hooks, Associate/Disassociate plug-in stages, committed work); the store write keeps the portal identity, so the
// table permissions (append/appendTo) apply.
function portalAssociation(t, mapping, id, navigation, targetId, associate, options = {}) {
  const records = t.store.recordPipeline;
  if (!records)
    return t.store.changeAssociationRecordAsync(
      mapping.logicalName,
      id,
      navigation,
      targetId,
      t.deps.identity,
      associate,
      options,
    );
  const entry = associate ? records.associateInternal : records.disassociateInternal;
  return entry(portalContext(t), mapping.logicalName, id, navigation, [targetId], {
    authorized: true,
    writeOptions: { portalRequest: true, ...options },
  });
}
// One portal write in its own store transaction (the write slot the store's update/remove wrappers took).
const portalWrite = (t, fn) => t.deps.change(() => t.store.transact(fn, { incremental: true }));

/** Runs a write in one store transaction and answers the key of the row. */
function writeRow(t, mapping, write) {
  return t.deps.change(() =>
    t.store.transact(
      async () => {
        const outcome = await write();
        return (outcome.row ?? outcome)[mapping.idColumn];
      },
      { incremental: true },
    ),
  );
}

// The columns a write stores. The value of a file column is left out, but column security still refuses a file column that
// the visitor's mapped user may not write.
function prepareRow(t, policy, mapping, body, operation, id) {
  const prepared = policy.prepareWrite(body, operation);
  for (const column of policy.fileColumnsOf(body))
    t.store.portalAuthorization?.assertColumnWrite?.(t.deps.identity, mapping.logicalName, column, operation, id);
  return prepared;
}

// A POST to a collection-valued navigation creates the related row and associates it with the addressed one
// (dec17-portal spare-more2-a-1797640261018 and spare-more2-b-1797640448536 post-to-navigation-collection: POST
// <set>(<id>)/<one-to-many navigation> with the child's columns answered 204, as Dataverse creates the related row, without
// the OData-EntityId and entityid headers of a create).
// It asks for Write on the addressed row first; without it the answer names that row's table (recorded 2026-12-24, two runs
// of a Parent scope below a Contact scope). The table permissions of the new row's own table are not asked (the same
// recording), which the finding WEBAPI_COLLECTION_CREATE_UNCHECKED reports. Read on the addressed row is not asked either;
// the answer holds nothing of that row. Every state outside the recordings (store.parentDecides,
// store.createsBelowGlobalParent and store.createsBelowAccountParent) and a many-to-many collection ask for all of them.
async function createInNavigation(t) {
  const { mapping, store, target } = t;
  const navigation = target.segment;
  const rel = mapping.relationships[navigation];
  const { id } = locate(t, mapping, target.key);
  const parent = id == null ? null : store.findByKey(mapping, id, { readOnly: true });
  const parentDecides =
    !rel.intersect &&
    (store.parentDecides('update', mapping, parent, t.deps.identity) ||
      (parent != null && store.createsBelowGlobalParent(mapping, rel.entity, t.deps.identity)) ||
      store.createsBelowAccountParent(mapping, rel, parent, t.deps.identity));
  const options = rel.intersect ? {} : { createdRow: true, parentDecides };
  if (parent) store.assertAssociationSourceWrite(mapping, parent, t.deps.identity);
  // The read answers for a row that does not exist.
  if (!parent || !store.createsThroughParent(options)) await readRecord(t, mapping, id, target.key);
  const childMapping = store.resolveMapping(rel.entity);
  const childPolicy = webApiPolicy(policyPortal(store, t.deps), store, childMapping.logicalName, {
    wildcard: 'allowed',
  });
  const body = await readBody(t, { row: { mapping: childMapping, policy: childPolicy } });
  assertBindOrigins(t, body, [{ mapping: childMapping, parentDecides }]);
  const prepared = prepareRow(t, childPolicy, childMapping, body, 'create');
  const createdId = await writeRow(t, childMapping, async () => {
    // The organization gets an update of the addressed row that carries the new one: Update on the parent, Create and Update
    // on the child (the same runs).
    if (!rel.intersect) await portalUpdate(t, mapping, id, {}, { ifMatch: undefined, ifNoneMatch: undefined });
    const created = await portalCreate(t, childMapping, prepared, options);
    const childId = (created.row ?? created)[childMapping.idColumn];
    store.authorizedAssociation(mapping.logicalName, id, navigation, childId, t.deps.identity, {
      portalRequest: true,
      ...options,
    });
    await portalAssociation(t, mapping, id, navigation, childId, true, options);
    return created;
  });
  if (!rel.intersect) reportUncheckedCreate(t, parent, childMapping, createdId);
  return sendNoContent(t);
}

/** Tells the developer that the table permissions of a row created through the collection of its parent do not allow it. */
function reportUncheckedCreate(t, parentRow, childMapping, createdId) {
  const { mapping, store, target } = t;
  const [parent, child] = [mapping.logicalName, childMapping.logicalName];
  const row = store.findByKey(childMapping, createdId, { readOnly: true });
  const identity = t.deps.identity;
  if (!row || store.allowed(child, 'create', row, identity)) return;
  const relationship = mapping.relationships[target.segment];
  const rows = { mapping, row: parentRow, targetMapping: childMapping, target: row, relationship, identity };
  if (parentRow && store.grantsBelow('create', rows)) return;
  t.deps.reportUncheckedRead?.({
    code: 'WEBAPI_COLLECTION_CREATE_UNCHECKED',
    severity: 'warning',
    table: child,
    readTable: parent,
    path: `/_api/${mapping.entitySet}(<id>)/${target.segment}`,
    message: `The visitor created a row of ${child} through the collection ${target.segment} of ${parent}, although no table permission gives the visitor Create on it. The portal checks the table permission on ${parent} for this request, not the one on ${child}. Check which web roles have Write on ${parent}.`,
  });
}

/** Tells the developer that a visitor created a row without its contact or account, which the visitor then cannot read. */
function reportHiddenCreate(t, mapping, id) {
  const finding = t.store.hiddenCreateFinding(mapping, id, t.deps.identity);
  if (finding) t.deps.reportUncheckedRead?.({ ...finding, path: `/_api/${mapping.entitySet}` });
}

async function createEntity(t) {
  const { mapping, policy } = t;
  reportIgnoredHeaders(t);
  // An empty object creates a row with the table's defaults (dec17-portal spare-more create-empty-body, runs a and b: 204
  // and a row the following DELETE removed).
  const body = await readBody(t, { arrayRoot: true });
  assertBindOrigins(t, body);
  const prepared = prepareRow(t, policy, mapping, body, 'create');
  const id = await writeRow(t, mapping, () => portalCreate(t, mapping, prepared, { webApiCreate: true }));
  reportHiddenCreate(t, mapping, id);
  const headers = { 'OData-EntityId': entityLocation(t, mapping, id), entityid: String(id) };
  return sendNoContent(t, { ...headers, location: portalLocation(t, mapping, id) });
}

// A 204 create and a 204 entity PATCH name the row under the portal's own route, by entity set, also when the request
// named the table by its logical name: Location <portal origin>/_api/<set>(<id>) (dec17-portal, every such answer of the
// three sites: 327 creates and 188 updates, e.g. r12-spare-query-forms-a-1797704164279 setup:plus and
// column-permission-all-roles-ab-1797474152362 column-permission-read-denied:update). Other writes send none.
const portalLocation = (t, mapping, id) => `${t.deps.origin}/_api/${mapping.entitySet}(${id})`;

async function patchEntity(t) {
  const { mapping, policy, store, target } = t;
  reportIgnoredHeaders(t);
  const body = await readBody(t);
  const located = locate(t, mapping, target.key);
  const stored = located.id == null ? null : store.findByKey(mapping, String(located.id), { readOnly: true });
  // A gateway that drops the write preconditions does not upsert either: PATCH on an absent key answers the plain
  // 404 of a missing row, with or without If-Match: * (three sites, two runs each, dec17-portal write-headers-site), also
  // when it binds a lookup that the list does not name to a row that does not exist (one hosted site, 2026-12-31).
  if (!stored) throw readNotFound(t, mapping, target.key);
  assertBindOrigins(t, body, [{ mapping, row: stored }]);
  const prepared = prepareRow(t, policy, mapping, body, 'update', located.id);
  const id = await writeRow(t, mapping, patchWrite(t, mapping, located.id, prepared));
  const headers = {
    'OData-EntityId': entityLocation(t, mapping, id),
    entityid: String(id),
  };
  return sendNoContent(t, { ...headers, location: portalLocation(t, mapping, id) });
}

function patchWrite(t, mapping, id, prepared) {
  const { store, deps } = t;
  if (store.recordPipeline) return () => portalUpdate(t, mapping, id, prepared);
  assertUpdatePermissionQueryAdmission(t, mapping);
  return () => store.upsertRecordAsync(mapping.logicalName, id, prepared, deps.identity, writeOptions(t));
}

async function deleteEntity(t) {
  const { mapping, target } = t;
  reportIgnoredHeaders(t);
  const { id } = locate(t, mapping, target.key);
  if (id == null) throw readNotFound(t, mapping, target.key);
  assertUnlinkedParentGrant(t, mapping, 'delete');
  try {
    await portalWrite(t, () => portalRemove(t, mapping, id));
  } catch (error) {
    if (error.code === 'NotFound') throw readNotFound(t, mapping, target.key);
    throw error;
  }
  return sendNoContent(t);
}

async function putProperty(t) {
  const { mapping, policy, target } = t;
  // A column the table does not have is part of the address here: 400 9004010A, whatever the column list says (recorded
  // live 2026-12-23, two runs). In a body the same name is a payload error, 9004010D.
  try {
    policy.assertExists(target.segment, { write: true });
  } catch (error) {
    throw error?.code === 'InvalidAttribute' ? unreadableSegment() : error;
  }
  const body = await readBody(t, { row: VALUE_BODY });
  // Without "value" the payload names no property of the column (dec17-portal spare-more put-single-property-no-value, runs
  // a and b: 400 9004010D, cdscode 0x80048d19).
  if (!own(body, 'value'))
    throw badRequest('A property value is required: { "value": ... }.', 'InvalidRequest', '0x80048d19');
  const { id } = locate(t, mapping, target.key);
  if (id == null) throw recordNotFound(mapping, target.key);
  const prepared = policy.prepareWrite({ [target.segment]: body.value }, 'update');
  await portalWrite(t, () => portalUpdate(t, mapping, id, prepared));
  return sendNoContent(t);
}

// ---- file and image columns (Learn: power-pages/configure/file-column#web-api; the binary contract is Dataverse's,
// power-apps/developer/data-platform/file-column-data): PUT or PATCH /_api/<set>(id)/<column> with the bytes as the body
// and the name in x-ms-file-name (header or query), GET /_api/<set>(id)/<column>/$value (the thumbnail of an image, or size=full),
// DELETE /_api/<set>(id)/<column>. The portal checks come first: the column enabled in Webapi/<table>/fields, its column
// permission, and the table permission (Read to download, Write to upload or delete) on the row. The bytes then go through
// the organization's file seam (store.recordPipeline.fileContentInternal, dataverse-files.mjs): column MaxSizeInKB, image
// sniffing, storage routing, the 404 of an empty file column and the 204 of an empty image, as on /api/data.
// Full downloads answer 200 and partial ones 206; upload or delete answer 204.
// A download is never served as its stored type on the portal origin (an uploaded .html would run as the reader):
// application/octet-stream with nosniff (sendFileColumnResponse). An upload without a name is stored as Untitled.txt (seam
// defaultName).
const FILE_BODY_LIMIT = 128 * 1024 * 1024; // Learn: a single-request Web API upload is under 128 MB.
const fileKind = (t) =>
  t.store.recordPipeline?.fileContentInternal?.kindOf?.(t.mapping.logicalName, t.target.segment) ?? null;
function filePrincipal(t, mapping, operation) {
  const userId =
    [t.deps.identity?.contactId, t.deps.identity?.id].find((value) => GUID_PATTERN.test(String(value ?? ''))) ??
    '00000000-0000-0000-0000-000000000000';
  return {
    userId,
    evidence: 'portal table permissions (webapi-handler.mjs)',
    grants: [{ entity: mapping.logicalName, operations: [operation] }],
  };
}
// As readBody: a write that starts again after a wait for a row (dispatch) gets the bytes that were sent.
async function rawBody(t) {
  t.rawBodyRead ??= readRawBody(t.req, { maximum: FILE_BODY_LIMIT, tooLarge });
  return t.rawBodyRead;
}
const transferOf = (download, method) => {
  if (download) return 'download';
  return method === 'DELETE' ? 'delete' : 'upload';
};
// A file column, not an image column: its download follows the recorded range answers.
const isFileColumn = (t) => fileKind(t) === 'file';

function fileDownloadRange(t, range) {
  if (typeof range !== 'string') return null;
  if (!isFileColumn(t)) return range;
  assertObservedFileRange(range);
  // The observed portal interprets bytes=-N as the inclusive range from 0 to N.
  return range.trim().replace(/^bytes=-(\d+)$/, 'bytes=0-$1');
}

// The Range refusals of an observed portal file download (hosted session F1 API-04g, parity/portal-file-range-a.json and
// -b.json, 13 cases identical across runs): a header the front end cannot parse answers its own 400 page
// (sendFrontEndBadRange); more than one range answers the unsatisfiable-range 416 of a start past the end; a range whose
// end precedes its start answers 500 9004010A. Each refusal comes before the bytes are read.
const RANGE_SPEC = /^(\d*)-(\d*)$/;
function assertObservedFileRange(range) {
  const set = /^bytes=(.*)$/i.exec(range.trim());
  const specs = set ? set[1].split(',').map((spec) => RANGE_SPEC.exec(spec.trim())) : [null];
  if (specs.some((spec) => !spec || (spec[1] === '' && spec[2] === '')))
    throw new DataError('The Range header cannot be parsed.', 400, 'FrontEndBadRange');
  if (specs.length > 1)
    throw new DataError('A portal file download answers one range.', 416, 'InvalidRange', {
      innerCode: '0x80090000',
      exactLength: true,
    });
  const [, first, last] = specs[0];
  if (first !== '' && last !== '' && Number(last) < Number(first))
    throw new DataError('The range ends before it starts.', 500, 'WebApiFileRangeReversed', { exactLength: true });
}

// The bytes of an observed portal file download: a range starting past the end answers the captured 416 with its length.
async function observedRangeContent(t, read) {
  try {
    return await read();
  } catch (error) {
    if (isFileColumn(t) && error?.code === 'InvalidRange' && Number(error.status) === 416)
      error.details = { ...error.details, exactLength: true };
    throw error;
  }
}

// The front end's own answer to an unparseable Range header (hosted session F1 API-04g, runs a and b: these 339 bytes,
// no header but its type, length and date).
const FRONT_END_BAD_HEADER =
  '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN""http://www.w3.org/TR/html4/strict.dtd">\r\n' +
  '<HTML><HEAD><TITLE>Bad Request</TITLE>\r\n' +
  '<META HTTP-EQUIV="Content-Type" Content="text/html; charset=us-ascii"></HEAD>\r\n' +
  '<BODY><h2>Bad Request - Invalid Header</h2>\r\n' +
  '<hr><p>HTTP Error 400. The request has an invalid header name.</p>\r\n' +
  '</BODY></HTML>\r\n';
function sendFrontEndBadRange(t) {
  frontEndAnswers.add(t.res);
  t.res.writeHead(400, {
    'content-type': 'text/html; charset=us-ascii',
    'content-length': String(Buffer.byteLength(FRONT_END_BAD_HEADER)),
    'x-sim-error-code': 'FrontEndBadRange',
  });
  return t.res.end(FRONT_END_BAD_HEADER);
}

// The portal has no chunked upload: the handshake (x-ms-transfer-mode: chunked) answers 500 9004010A "An unexpected
// error occurred while processing the request" (hosted session F1, API-04c, two runs); /api/data keeps its chunked
// sessions (dataverse-files.mjs).
function assertSingleRequestUpload(method, transferMode) {
  if (['PUT', 'PATCH'].includes(method) && transferMode?.trim().toLowerCase() === 'chunked')
    throw new DataError(
      'The portal Web API does not support chunked file uploads; send the file in one request.',
      500,
      'WebApiChunkedUploadUnsupported',
    );
}

// An image read names size=full or nothing (the thumbnail); size=thumbnail is refused (hosted session F1 files, runs a
// and b: 400 9004010D, cdscode 0x80060888).
function assertImageSizeSupported(t, download) {
  if (download && fileKind(t) === 'image' && t.url.searchParams.get('size') === 'thumbnail')
    throw new DataError('The size parameter value thumbnail is not supported.', 400, 'PortalImageSizeUnsupported', {
      innerCode: '0x80060888',
    });
}

// The entity tag of a ranged download: the stored file id's hash, as a replacement uses a new file id even when it keeps
// the filename and byte count. An If-Match naming another tag refuses the download. Null without a range.
// The hosted range download of a file column reads no If-Match (dec17-portal
// r2-probe-window-ab-1797640660728 types and expand phases, runs a and b: Range bytes=0-3 with If-Match "0000" answered 206).
function fileDownloadEtag(row, column, range, ifMatch) {
  if (range === null) return null;
  const etag = `"${createHash('sha256').update(String(row[column])).digest('hex')}"`;
  const match = ifMatch?.();
  if (match && match !== '*' && !match.split(',').some((value) => value.trim() === etag))
    throw new DataError('The file changed during the download.', 412, 'PreconditionFailed');
  return etag;
}

// The file transfer on the Web API span: the column, the operation and (once known) the file's name, size and type.
function recordFileTransfer(t, download, answer, fileName) {
  t.span?.set({
    fileColumn: t.target.segment,
    transfer: transferOf(download, t.method),
    ...(answer.file
      ? { fileName: answer.file.name, fileSize: answer.file.size, mimetype: answer.file.mimeType }
      : { fileName: fileName ?? undefined }),
  });
}

// On the indented JSON.NET gateway the refusal of a ranged file download passes the Dataverse cache header through as the
// download does (dec17-portal r2-probe-window-ab-1797640660728 and probe-fields-more-ab-1797630461873, before and
// restored: the 403 of an unlisted file column answered Cache-Control no-cache to a GET with Range, the gateway's own
// no-cache, no-store, must-revalidate to a GET without one and to every upload). Such a refusal carries no
// Server-Timing either, while the refusal of a GET without Range does (403, 404, 416 and 500 to a GET with Range in
// probe-fields-more-ab-1797630461873, r2-probe-window-ab-1797640660728 and r7-spare-config-ab-1797662242300, runs a and
// b; 48 refusals without Range, among them file-column-delete-ab-1797471273137, all with it).
async function fileColumnRequest(t) {
  try {
    return await fileColumnTransfer(t);
  } catch (error) {
    if (error instanceof DataError && isFileColumn(t) && t.method === 'GET' && t.req.headers.range !== undefined)
      error.responseHeaders = { ...error.responseHeaders, 'cache-control': 'no-cache', 'server-timing': null };
    throw error;
  }
}

// A column with a FileAttachment relationship of its own name reads as that reference; the stored id is its id.
function fileReferenceRow(read, segment) {
  const reference = read[segment];
  return reference && typeof reference === 'object' && GUID_PATTERN.test(String(reference.id ?? ''))
    ? { ...read, [segment]: reference.id }
    : read;
}
// The range a download reads, null for an upload or a delete; a range the front end refuses is answered with its page.
function transferRange(t, download, rangeHeader) {
  try {
    return { range: download ? fileDownloadRange(t, rangeHeader) : null };
  } catch (error) {
    if (error?.code === 'FrontEndBadRange') return { refused: sendFrontEndBadRange(t) };
    throw error;
  }
}
async function fileColumnTransfer(t) {
  const { mapping, policy, target, method, store, deps, url, req } = t;
  const download = method === 'GET';
  const header = (name) => (typeof req.headers?.[name] === 'string' ? req.headers[name] : null);
  // The front end refuses an unparseable Range before the portal reads the column's settings (dec17-portal
  // probe-fields-more file-range-partial:unparseable before and restored, runs a and b: its 400 page, column not listed).
  if (download && frontEndRefusesRange(t, header('range'))) return sendFrontEndBadRange(t);
  // Deleting an empty file or image answers 204 before the column's settings are read (dec17-portal probe-fields-more
  // delete-file and delete-image before and restored, runs a and b: 204 with the column not listed). The DELETE of an empty
  // image column that the caller may write sends its Update (recorded 2026-12-24, two runs); any other one sends none, which
  // is not recorded.
  if (method === 'DELETE' && emptyFileColumnRow(t) && (fileKind(t) === 'file' || !columnWritable(t)))
    return sendNoContent(t);
  if (download) policy.assert(target.segment);
  else policy.assertWrite({ [target.segment]: null }, 'update');
  const { id } = locate(t, mapping, target.key);
  const read = await fileColumnRow(t, download, id);
  if (!read) throw recordNotFound(mapping, target.key);
  const row = fileReferenceRow(read, target.segment);
  // A field-security projection may hide an existing file. Never re-read its
  // raw storage ID through the byte seam after the portal reader masked it.
  if (download && !GUID_PATTERN.test(String(row[target.segment] ?? ''))) return emptyFileColumn(t);
  const operation = download ? 'read' : 'update';
  store.assertAllowed(mapping.logicalName, operation, row, deps.identity);
  // The table permission check above is the grant; the profile only carries it into the seam's own check.
  const principal = filePrincipal(t, mapping, operation);
  assertSingleRequestUpload(method, header('x-ms-transfer-mode'));
  assertFileMediaType(t, header('content-type'));
  assertImageSizeSupported(t, download);
  const ranged = transferRange(t, download, header('range'));
  if ('refused' in ranged) return ranged.refused;
  const { range } = ranged;
  const etag = fileDownloadEtag(row, target.segment, range, isFileColumn(t) ? null : () => header('if-match'));
  const fileName = headerFileName(header('x-ms-file-name')) ?? url.searchParams.get('x-ms-file-name');
  // A NUL, "." or ".." is refused before anything is read or stored; assertFileName cites the recorded answers
  // (the code and wording for NUL are a guess).
  assertFileName(fileName);
  const content = download || method === 'DELETE' ? null : await rawBody(t);
  assertFileContent(t, content);
  const answer = await observedRangeContent(t, () =>
    store.recordPipeline.fileContentInternal({
      principal,
      entity: mapping.logicalName,
      id: row[mapping.idColumn],
      column: target.segment,
      operation: transferOf(download, method),
      size: download && url.searchParams.get('size') === 'full' ? 'full' : null,
      range,
      content,
      fileName,
      contentType: header('content-type'),
      defaultName: true,
      portalImage: true,
      // A PUT and a DELETE of a file or an image send the messages of the Dataverse request, and a step at PreOperation can
      // refuse those of a file (recorded 2026-12-24, two runs). Not recorded: PATCH.
      caller: { portal: true, identity: deps.identity, sendsFileUpdates: method === 'PUT' || method === 'DELETE' },
    }),
  );
  recordFileTransfer(t, download, answer, fileName);
  const thumbnail = download && fileKind(t) === 'image' && url.searchParams.get('size') !== 'full';
  return sendFileColumnResponse(t, answer, etag, { thumbnail });
}

// A PUT of a file column takes application/octet-stream: another media type is refused and nothing is stored (recorded
// 2026-12-24, two runs). A request without a Content-Type, a PATCH and an image column were not recorded.
function assertFileMediaType(t, contentType) {
  if (t.method !== 'PUT' || fileKind(t) !== 'file' || contentType === null) return;
  if (contentType.split(';')[0].trim().toLowerCase() === 'application/octet-stream') return;
  throw new DataError('A file column takes application/octet-stream.', 400, 'InvalidRequest', {
    innerCode: '0x80048d19',
  });
}

// A file column upload without bytes is refused and stores nothing, with or without a name, by PUT and PATCH and through
// $pages.webAPI.uploadFileToColumn (dec17-portal r7b-spare-zero-ab-1797670149150 zero-byte-upload:put, patch and pages,
// listed.a and listed.b: 400 9004010D cdscode 0x80060888, then $value 404 cdscode 0x80040217).
function assertFileContent(t, content) {
  if (content?.length === 0 && fileKind(t) === 'file')
    throw new DataError('The file content is empty.', 400, 'InvalidRequest', { innerCode: '0x80060888' });
}

// The range headers of a 206 download. The indented JSON.NET gateway sends its own exposed header list (x-ms-user-trace,
// not modelled) instead (dec17-portal r2-probe-window-ab-1797640660728 and probe-fields-more-ab-1797630461873, 206
// answers of runs a and b) and no x-ms-chunk-size, and the hosted range shape no ETag (probe-fields-more-ab-1797630461873
// file-range-partial:partial, after.a and after.b).
function partialDownloadHeaders(answer, etag, file) {
  const range = { 'content-range': answer.headers['Content-Range'] };
  if (file) return range;
  return {
    ...range,
    'x-ms-chunk-size': answer.headers['x-ms-chunk-size'],
    etag,
    'access-control-expose-headers': 'x-ms-chunk-size, content-range, etag',
  };
}

// The download headers of hosted session F1 (files runs a and b): application/octet-stream, inline with the stored name
// (`inline; filename=<name>`) and x-ms-file-name; an image thumbnail carries neither. Neither the stored type
// (mimetype) nor x-ms-file-size is sent. Mirage adds x-content-type-options: nosniff, which hosted does not send, so a
// browser never sniffs an uploaded page out of the octet-stream body on the portal origin (mirage/docs/dataverse-parity.md).
function sendFileColumnResponse(t, answer, etag, { thumbnail = false } = {}) {
  if (answer.statusCode === 204) return sendNoContent(t);
  const { name } = answer.file;
  const body = Buffer.from(answer.body['$content'], 'base64');
  const file = isFileColumn(t);
  const headers = apiHeaders(t.deps.portal);
  if (file) {
    delete headers.etag;
    delete headers['accept-ranges'];
  }
  // The hosted download passes the Dataverse cache header through (dec17-portal file-column-delete:value after.a and
  // after.b, behind the indented JSON.NET gateway): no-cache only; an image download too (probe-fields-more-ab-1797630461873
  // image-thumbnail-size:full, after.a and after.b).
  headers['cache-control'] = 'no-cache';
  // No answer carries Accept-Ranges, an image's neither (probe-fields-more-ab-1797630461873
  // image-thumbnail-size:full, after.a and after.b).
  t.res.writeHead(answer.statusCode, {
    ...headers,
    'content-type': 'application/octet-stream',
    ...(thumbnail
      ? {}
      : {
          'content-disposition': portalFileDisposition(name),
          'x-ms-file-name': fileNameHeader(name),
        }),
    'x-content-type-options': 'nosniff',
    ...VALUE_READ_HEADERS,
    ...correlationHeaders(answer.statusCode, { json: false }),
    ...(file ? { 'content-length': String(body.byteLength) } : {}),
    ...(answer.statusCode === 206 ? partialDownloadHeaders(answer, etag, file) : {}),
  });
  return t.res.end(body);
}

function frontEndRefusesRange(t, range) {
  if (typeof range !== 'string' || !isFileColumn(t)) return false;
  try {
    assertObservedFileRange(range);
    return false;
  } catch (error) {
    return error?.code === 'FrontEndBadRange';
  }
}

// The shortcuts for an empty column hold only for a row the caller may update, the only case recorded; any other row
// keeps the full checks and their refusals.
function emptyColumnOfWritableRow({ store, mapping, target, deps }, column) {
  const key = String(target.key ?? '').toLowerCase();
  const row = store.tableRows(mapping.logicalName).find((item) => String(item[mapping.idColumn]).toLowerCase() === key);
  if (!row) return false;
  const value = row[column];
  if (!(value == null || value === '' || (typeof value === 'object' && value.id == null))) return false;
  try {
    store.assertAllowed(mapping.logicalName, 'update', row, deps.identity);
    return true;
  } catch {
    return false;
  }
}

function emptyFileColumnRow(t) {
  return emptyColumnOfWritableRow(t, t.target.segment);
}

function columnWritable({ policy, target }) {
  try {
    policy.assertWrite({ [target.segment]: null }, 'update');
    return true;
  } catch {
    return false;
  }
}

function fileColumnRow(t, download, id) {
  const { mapping, target, store } = t;
  if (download) return readRecord(t, mapping, id, target.key);
  if (id != null) return store.findByKey(mapping, String(id));
  return null;
}

function emptyFileColumn(t) {
  if (fileKind(t) === 'image') return sendNoContent(t);
  throw new DataError('No file attachment found.', 404, 'NotFound', { innerCode: '0x80040217' });
}

// A printable ASCII name is written as Dataverse writes it (response-headers.mjs fileColumnDisposition): a token as it
// is, other names quoted as stored (dec17-portal r4-spare-config-ab-1797651643360 file-name-backslash-and-dot-segments
// after.a and after.b: inline; filename="..\pqgap.txt"; r7-spare-config-ab-1797662242300 file-upload-without-name:
// path-name-value listed.a and listed.b: inline; filename="dir/pqgap.txt"). One with a quote or control character, or
// ending in a backslash, which would escape the closing quote, and one outside printable ASCII keep the safe RFC 6266 form.
function portalFileDisposition(name) {
  const value = String(name ?? '');
  if (/^[\x20-\x7e]+$/.test(value) && !value.includes('"') && !value.endsWith('\\'))
    return fileColumnDisposition('inline', value);
  return contentDisposition('inline', name, { tokenFilename: true });
}

// A header carries a name byte for byte (Node reads it as Latin-1); the portal stores a byte above ASCII as the
// percent-encoded UTF-8 of its character: x-ms-file-name pqgap-ä.txt was stored as pqgap-%C3%A4.txt
// (dec17-portal r7-spare-config-ab-1797662242300 pages-client-upload-sizes:non-ascii-value listed.a and listed.b).
function headerFileName(value) {
  return value == null ? value : value.replace(/[\u0080-\u00ff]/g, (character) => encodeURIComponent(character));
}

function assertFileName(fileName) {
  if (fileName == null) return;
  // "." and ".." are refused as AttachmentBlocked, 400 9004010D cdscode 0x80043e09; a backslash is part of the stored name
  // (dec17-portal r4-spare-config-ab-1797651643360 file-name-backslash-and-dot-segments after.a and after.b).
  if (/^\.{1,2}$/.test(fileName.trim()))
    throw badRequest(
      'The attachment is either not a valid type or is too large. It cannot be uploaded or downloaded.',
      'InvalidRequest',
      '0x80043e09',
    );
  // A slash is accepted too (dec17-portal probe-fields-more-ab-1797630461873 file-name-with-path:put after.a and after.b:
  // dir/pqgap.txt answered 204); the name is stored as sent, never used as a storage path. A NUL is refused with
  // 400 9004010D cdscode 0x80040216 (dec17-portal r9-spare-listed-ab-1797673201428 file-name-nul-query:put listed.a and
  // listed.b: ?x-ms-file-name=pqgap%00.txt).
  if (fileName.includes('\0'))
    throw badRequest('The file name must not contain a NUL character.', 'InvalidRequest', '0x80040216');
}

// Clearing a property with DELETE needs the table's Delete permission: without Write and Delete the portal names the
// delete (dec17-portal perm-item-no-write-delete update-without-write:clear after.a and after.b: 403 90040104).
function assertPropertyDeletable({ store, deps }, mapping) {
  if (deps.identity?.admin || store.state.settings?.permissionMode === 'permissive') return;
  if (store.rules(mapping.logicalName, 'delete', deps.identity).length) return;
  throw new DataError(`Table permission denies delete on ${mapping.logicalName}.`, 403, 'PermissionDenied', {
    operation: 'delete',
    table: mapping.logicalName,
  });
}

async function deleteProperty(t) {
  const { mapping, policy, target } = t;
  const { id } = locate(t, mapping, target.key);
  if (id == null) throw recordNotFound(mapping, target.key);
  assertPropertyDeletable(t, mapping);
  const prepared = policy.prepareWrite({ [target.segment]: null }, 'update');
  await portalWrite(t, () => portalUpdate(t, mapping, id, prepared));
  return sendNoContent(t);
}

// On the enhanced data model the web role memberships are the N:N powerpagecomponent_mspp_webrole_contact; a $ref through
// mspp_webrole_contact or adx_webrole_contact (from a contact or a web role, whatever the Web API settings) answers
// 400 9004010A on a hosted site (session F1, summary-F1.md AUTH-03c, two runs without and two with settings).
const LEGACY_WEB_ROLE_NAVIGATIONS = new Set(['mspp_webrole_contact', 'adx_webrole_contact']);
function assertWebRoleNavigation(deps, target) {
  if (target.kind !== 'ref' || deps.portal?.format !== 'enhanced' || !LEGACY_WEB_ROLE_NAVIGATIONS.has(target.segment))
    return;
  throw new DataError(
    `${target.segment} is not a navigation property of the enhanced data model.`,
    400,
    'UndeclaredNavigationProperty',
    { phase: 'payload', navigation: target.segment },
  );
}
// The web role membership intersect is export-derived (site-tables.mjs). A hosted site checks the association rights of a
// DELETE $ref first and answers 204 without a backend call when the link is absent (session F1, AUTH-03c).
const membershipIntersect = (store, rel) => Boolean(rel?.intersect && store.siteMembership?.(rel.intersect.entity));
function membershipLinked(store, id, rel, targetId) {
  const link = rel.intersect;
  return store
    .tableRows(link.entity)
    .some(
      (edge) =>
        String(edge[link.from] ?? '').toLowerCase() === String(id).toLowerCase() &&
        String(edge[link.to] ?? '').toLowerCase() === String(targetId).toLowerCase(),
    );
}

// Native order for a collection-valued POST $ref (captured 2026-11-23): the association's table permissions and Write
// on the request's row are refused before the navigation's Web API field check. A DELETE of a derived web role
// membership checks its association rights first too (assertLinkRemoval).
function fieldCheckDeferred(t, rel) {
  const { store, method } = t;
  if (!rel) return false;
  // A DELETE $ref of an N:N link that does not exist answers 204 before the navigation's field check (dec17-portal
  // ref-nn-associate-disassociate before phase, three runs, navigation not listed), and so does the removal of an existing
  // one (assertLinkRemoval).
  if (method === 'DELETE')
    return (
      membershipIntersect(store, rel) ||
      Boolean(rel.intersect?.entity) ||
      unsetLookup(t, rel) ||
      absentChildLink(t, rel)
    );
  return addsReference(t, rel);
}

// A one-to-many DELETE $ref whose child row does not point to the request's row answers 204 before the navigation's field
// check, as an absent N:N link does (dec17-portal r9-spare-listed-ab-1797673201428 ref-1n-collection-listed before:
// DELETE <navigation>/$ref?$id=<child URL> and DELETE <navigation>(<child>)/$ref answered 204, navigation not listed and
// the child not linked; the site's default navigation unlink). Both rows must be ones the caller may update and read,
// so the answer reveals no link.
function absentChildLink(t, rel) {
  const { store, mapping, target, url, deps } = t;
  if (rel.many === false || rel.intersect || !rel.to || rel.from !== mapping.idColumn) return false;
  // observed.webApiCollectionUnlink lookup keeps its own recorded unlink of an absent link (assertReferenceWrite).
  if (deps.portal?.observed?.webApiCollectionUnlink === 'lookup') return false;
  const childMapping = store.resolveMapping(rel.entity);
  const childKey = String(
    target.targetKey ?? CHILD_KEY.exec(url.searchParams.get('$id') ?? '')?.[1] ?? '',
  ).toLowerCase();
  const sameKey = (column, key) => (item) => String(item[column]).toLowerCase() === key;
  const parent = store
    .tableRows(mapping.logicalName)
    .find(sameKey(mapping.idColumn, String(target.key ?? '').toLowerCase()));
  const child = childKey && store.tableRows(childMapping.logicalName).find(sameKey(childMapping.idColumn, childKey));
  if (!parent || !child) return false;
  const linked = child[rel.to]?.id ?? child[rel.to];
  if (linked != null && String(linked).toLowerCase() === String(parent[mapping.idColumn]).toLowerCase()) return false;
  try {
    store.assertAllowed(mapping.logicalName, 'update', parent, deps.identity);
    store.assertAllowed(childMapping.logicalName, 'read', child, deps.identity);
    return true;
  } catch {
    return false;
  }
}
const CHILD_KEY = /\(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)\s*$/i;

// A single-valued DELETE $ref whose lookup is already empty answers 204 before the navigation's field check, as an absent
// N:N link does (dec17-portal item-probe-lookup ref-single-valued-delete, all six phases of runs a and b, lookup unset and
// not listed).
function unsetLookup(t, rel) {
  if (rel.many !== false || !rel.from || t.target.targetKey != null) return false;
  return emptyColumnOfWritableRow(t, rel.from);
}

// A $ref names its navigation in the path: the column list still enables it by its lookup column (webapi-policy.mjs).
// The removal of a lookup or of a one-to-many link asks the list for no name, from either side (recorded 2026-12-24, two
// runs, and through the collection also on the site with observed.webApiCollectionUnlink lookup, 2026-12-25, two runs; other
// columns were listed); its column permissions are still asked. The removal of a many-to-many link asks the list for no name
// and does without Write on the request's row (recorded 2026-12-25, two runs, from both sides). With an empty list, for the
// owner and for a web role membership the names are asked: not recorded.
const REFERENCE_WRITE = { reference: true };
const REFERENCE_REMOVAL = { reference: 'removal' };
const removesUnlisted = (t, rel) => t.method === 'DELETE' && Boolean(rel) && !rel.intersect;

// The association pipeline still checks table permissions and relationship membership.
function assertReferenceWrite(t, rel) {
  if (fieldCheckDeferred(t, rel)) return;
  if (
    t.method === 'DELETE' &&
    t.deps.portal?.observed?.webApiCollectionUnlink === 'lookup' &&
    rel?.many === true &&
    !rel.intersect &&
    rel.from === t.mapping.idColumn &&
    rel.to
  ) {
    t.policy.assertWrite({ [rel.from]: null }, 'update', REFERENCE_REMOVAL);
    const child = webApiPolicy(policyPortal(t.store, t.deps), t.store, rel.entity, { wildcard: 'allowed' });
    child.assertWrite({ [rel.to]: null }, 'update', REFERENCE_REMOVAL);
    // The observed $id form advanced the child ETag even after a prior unlink.
    return { touchNullLookup: t.target.targetKey == null && t.url.searchParams.has('$id') };
  }
  const check = removesUnlisted(t, rel) ? REFERENCE_REMOVAL : REFERENCE_WRITE;
  t.policy.assertWrite({ [`${t.target.segment}@odata.bind`]: null }, 'update', check);
}

// The body of a $ref write, read as the portal reads it (dec17-portal spare-more2 and r2-probe-window, runs a and b): an
// @odata.id that is neither absolute nor rooted fails the portal itself, 500 9004010A, before any other check
// (ref-post-relative-odata-id, before and every changed phase); another member of the body is checked as a column of the
// row (ref-post-missing-odata-id: {"id": …} answered 403 "Attribute id in table <table> is not enabled for Web Api.").
async function assertReferenceBody(t) {
  const body = await readBody(t);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const value = body['@odata.id'];
  if (typeof value === 'string' && !/^(?:[a-z][a-z\d+.-]*:\/\/|\/)/i.test(value.trim()))
    throw new DataError('A relative @odata.id is not read by the portal.', 500, 'WebApiInvalidReference', {
      hideInner: true,
    });
  for (const name of Object.keys(body))
    if (name !== '@odata.id' && !name.startsWith('@')) t.policy.assertWrite({ [name]: null }, 'update');
}

const addsReference = (t, rel) =>
  t.method === 'POST' && Boolean(rel) && rel.many !== false && t.target.targetKey == null;

// Every $ref write looks up the addressed row before it asks the column list, and a missing one is the plain 404 of a missing
// row (upstream-refusal-order). A POST to a collection-valued navigation does so before it reads the body: every body, one
// that is no JSON included, answers that 404 (one hosted site, 2026-12-31). Not recorded for a PUT.
function assertReferencingRow(t) {
  const { id, alternate } = locate(t, t.mapping, t.target.key);
  if (id == null || (!alternate && !t.store.findByKey(t.mapping, String(id), { readOnly: true })))
    throw readNotFound(t, t.mapping, t.target.key);
}

// The same POST then looks up the row that the @odata.id names, before the column list and whatever the host of the address:
// 404 without details. The portal does not read an @odata.id inside a JSON string: the column list comes first there, and
// the 404 is the one of Dataverse, with its details (one hosted site, 2026-12-31, each once or twice).
function assertAddedRow(t, value, navigation, targetMapping) {
  const reference = parseEntityReference(value);
  if (!reference || unreadableReference(reference, value, '@odata.id')) return;
  if (reference.set !== targetMapping.entitySet) return;
  if (t.store.findByKey(targetMapping, reference.id, { readOnly: true })) return;
  if (!t.stringBody) throw missingReference('@odata.id', targetMapping, reference.id);
  if (reference.origin && !t.deps.origins.includes(reference.origin)) return;
  t.policy.assertWrite({ [`${navigation}@odata.bind`]: null }, 'update', REFERENCE_WRITE);
  throw recordNotFound(targetMapping, reference.id);
}

// A name in the address that the table does not know is refused before anything else: 400 9004010A, listed or not, where a
// bind of the same name answers 403 90040101 (upstream-refusal-order). A column and a navigation in another letter case were
// not recorded and go on to the column list.
function assertKnownNavigation(t) {
  const { mapping, store, deps, target } = t;
  const name = target.segment.toLowerCase();
  if (Object.keys(mapping.relationships ?? {}).some((key) => key.toLowerCase() === name)) return;
  if (name === 'ownerid' || store.fieldDefinition(mapping.logicalName, name, deps.metadata)) return;
  throw new DataError(
    `Relationship ${target.segment} is not mapped for ${mapping.logicalName}.`,
    400,
    'UndeclaredNavigationProperty',
    { phase: 'payload', navigation: target.segment },
  );
}

/** $ref: POST/DELETE on collection-valued, PUT/DELETE on single-valued navigation properties. */
// A POST to a collection-valued navigation's $ref associates the row its @odata.id names.
async function addReference(t, id, referenced, targetMapping) {
  const { mapping, policy, store, target, method } = t;
  const navigation = target.segment;
  if (target.targetKey != null) throw methodNotAllowed(method, 'a single-valued navigation property; use PUT');
  const body = await readBody(t);
  assertAddedRow(t, body['@odata.id'], navigation, targetMapping);
  const { id: targetId } = referenced(body['@odata.id'], '@odata.id');
  store.authorizedAssociation(mapping.logicalName, id, navigation, targetId, t.deps.identity, {
    portalRequest: true,
    portalChecks: true,
  });
  policy.assertWrite({ [`${navigation}@odata.bind`]: null }, 'update', REFERENCE_WRITE);
  await portalWrite(t, () => portalAssociation(t, mapping, id, navigation, targetId, true));
  return sendNoContent(t);
}
/** Tells the developer that a PUT of a lookup's $ref named a row that no Append permission of the visitor reaches. */
function reportUncheckedReference(t, targetMapping, targetId) {
  const { mapping, store, target } = t;
  const row = store.findByKey(targetMapping, targetId, { readOnly: true });
  const [table, parent] = [mapping.logicalName, targetMapping.logicalName];
  if (!row || store.allowed(parent, 'append', row, t.deps.identity)) return;
  t.deps.reportUncheckedRead?.({
    code: 'WEBAPI_REFERENCE_TARGET_UNCHECKED',
    severity: 'warning',
    table,
    readTable: parent,
    path: `/_api/${mapping.entitySet}(<id>)/${target.segment}/$ref`,
    message: `The visitor set ${target.segment} of a row of ${table} to a row of ${parent} that no table permission with Append reaches. The portal does not compare that row for a PUT of $ref; it refuses the same change in a PATCH with ${target.segment}@odata.bind. Do not rely on the table permission on ${parent} to keep rows of ${table} away from its other rows: check which web roles have Write and Append To on ${table}.`,
  });
}
// A PUT (or a POST) to a single-valued navigation's $ref sets the lookup to the row its @odata.id names.
async function setSingleReference(t, id, single, referenced, targetMapping) {
  const { mapping, policy, target, method } = t;
  const navigation = target.segment;
  if (!single || target.targetKey != null)
    throw methodNotAllowed(method, 'a collection-valued navigation property; use POST');
  const body = await readBody(t);
  // The lookup decides the table the ID is read in, as for a bind; the link only has to name an existing set (recorded live
  // 2026-12-22, two runs: another set with an ID of the lookup's table 204, with an ID of its own 404, an unknown set 400).
  const ref = referenced(body['@odata.id'], '@odata.id', true);
  const prepared = policy.prepareWrite(
    { [`${navigation}@odata.bind`]: `/${ref.set}(${ref.id})` },
    'update',
    REFERENCE_WRITE,
  );
  const row = method === 'PUT' ? t.store.findByKey(mapping, id, { readOnly: true }) : null;
  // A POST is not recorded and is checked as a bind.
  const lookupReference = t.store.setsReferenceUnchecked(
    mapping,
    row,
    mapping.relationships[navigation],
    t.deps.identity,
  );
  try {
    await portalWrite(t, () => portalUpdate(t, mapping, id, prepared, { coerce: false, lookupReference }));
  } catch (error) {
    // The write looks the row up before it checks the association grants, as for a bind; only the status differs here.
    if (error?.code === 'InvalidLookup' && !t.store.findByKey(targetMapping, ref.id, { readOnly: true }))
      throw recordNotFound(targetMapping, ref.id);
    throw error;
  }
  if (lookupReference) reportUncheckedReference(t, targetMapping, ref.id);
  return sendNoContent(t);
}
// A DELETE of a single-valued navigation's $ref clears the lookup.
async function removeSingleReference(t, id, rel) {
  const { mapping, policy, target } = t;
  const navigation = target.segment;
  // A $id naming the referenced row is accepted and the lookup cleared (dec17-portal spare-more2-a-1797640261018 and
  // spare-more2-b-1797640448536 method-matrix-405:delete-single-ref-with-id: DELETE <lookup>/$ref?$id=<row URL> 204).
  if (target.targetKey != null)
    throw badRequest('A single-valued navigation reference is removed without a key.', 'InvalidLookup', '0x0');
  if (unsetLookup(t, rel)) return sendNoContent(t);
  const check = removesUnlisted(t, rel) ? REFERENCE_REMOVAL : REFERENCE_WRITE;
  const prepared = policy.prepareWrite({ [`${navigation}@odata.bind`]: null }, 'update', check);
  // The association rights come before Write on the row (recorded 2026-12-24, two runs).
  const row = t.store.associationEnforced() && t.store.findByKey(mapping, id, { readOnly: true });
  const denial = row && t.store.associationDenial(mapping, row, rel, t.deps.identity);
  if (denial) throw denial;
  await portalWrite(t, () => portalUpdate(t, mapping, id, prepared, { coerce: false }));
  return sendNoContent(t);
}
/** A DELETE of a collection-valued navigation's $ref removes one link. */
async function removeCollectionReference(t, id, rel, { referenced, targetMapping, options }) {
  const { mapping, store, target } = t;
  const navigation = target.segment;
  const targetId =
    target.targetKey != null
      ? locate(t, targetMapping, target.targetKey).id
      : referenced(t.url.searchParams.get('$id') ?? undefined, '$id').id;
  if (!assertLinkRemoval(t, { mapping, id, rel, navigation, targetId })) return sendNoContent(t);
  const parent = rel.intersect ? null : store.findByKey(mapping, id, { readOnly: true });
  const parentDecides = store.parentDecides('appendTo', mapping, parent, t.deps.identity);
  // Without Write only the removal of a role that the contact does not hold is recorded for a web role membership.
  const removedPair = Boolean(rel.intersect) && !membershipIntersect(store, rel);
  const unlink = { ...options, removedLink: !rel.intersect, removedPair, parentDecides };
  assertReferenceAddress(t, { mapping, id, rel, navigation, targetId, unlink });
  await portalWrite(t, () => portalAssociation(t, mapping, id, navigation, targetId, false, unlink));
  return sendNoContent(t);
}
/** The entity set and ID of the row that `value` names as the target of a $ref; `anySet` leaves its table unchecked. */
function referencedRow(t, targetMapping, { value, name, anySet }) {
  if (typeof value !== 'string') throw badRequest(`A target ${name} is required.`, 'InvalidLookup');
  const ref = checkReferenceOrigin(t, value, name, { lookupTable: anySet ? targetMapping.logicalName : null });
  let referencedMapping;
  try {
    referencedMapping = resolveSet(t.store, ref.set);
  } catch {
    throw badRequest(`Relationship target ${ref.set} is not a mapped entity set.`, 'InvalidLookup');
  }
  if (!anySet && referencedMapping.logicalName !== targetMapping.logicalName) {
    // The navigation's field check comes before the target's table (dec17-portal spare-more2 a and b
    // ref-post-wrong-target-table: 403 90040101 naming the unlisted navigation).
    t.policy.assertWrite({ [`${t.target.segment}@odata.bind`]: null }, 'update', REFERENCE_WRITE);
    throw badRequest('Relationship target entity does not match its mapping.', 'InvalidLookup');
  }
  return { set: ref.set, id: locate(t, targetMapping, ref.id).id };
}
async function reference(t) {
  const { mapping, policy, store, target, method } = t;
  const navigation = target.segment;
  const rel = mapping.relationships?.[navigation];
  // A PATCH of a navigation's $ref is checked as a write of that navigation first (dec17-portal spare-more2 a and b
  // method-matrix-405:patch-ref: 403 90040101 naming the unlisted navigation).
  if (method === 'PATCH' && rel) policy.assertWrite({ [`${navigation}@odata.bind`]: null }, 'update', REFERENCE_WRITE);
  if (!['POST', 'PUT', 'DELETE'].includes(method)) throw methodNotAllowed(method, '$ref');
  assertKnownNavigation(t);
  const adds = addsReference(t, rel);
  if (adds) assertReferencingRow(t);
  if (method !== 'DELETE') await assertReferenceBody(t);
  if (!adds) assertReferencingRow(t);
  const options = assertReferenceWrite(t, rel);
  if (!rel)
    throw new DataError(
      `Relationship ${navigation} is not mapped for ${mapping.logicalName}.`,
      400,
      'MissingRelationship',
    );
  const targetMapping = store.resolveMapping(rel.entity);
  const { id } = locate(t, mapping, target.key);
  const single = rel.many === false;
  const referenced = (value, name, anySet = false) => referencedRow(t, targetMapping, { value, name, anySet });
  // A POST to a single-valued navigation's $ref sets it as PUT does (dec17-portal item-probe-lookup-ab-1797637184112
  // listed and noappend, runs a and b: POST <set>(<id>)/<lookup>/$ref answered 204).
  const setsSingle = method === 'PUT' || (method === 'POST' && single && target.targetKey == null);
  if (method === 'POST' && !setsSingle) return addReference(t, id, referenced, targetMapping);
  if (setsSingle) return setSingleReference(t, id, single, referenced, targetMapping);
  if (single) return removeSingleReference(t, id, rel);
  return removeCollectionReference(t, id, rel, { referenced, targetMapping, options });
}

// The portal replaces its own address in $id with that of the organization only when it is written out. A percent-encoded or
// a relative address of a linked child row reaches the organization as it is, which refuses it after the table permissions:
// 400 9004010D, cdscode 0x80060888 (recorded 2026-12-24, two runs). A written out address removes the link (dec17-portal
// r9-spare-listed-ab-1797673201428 ref-1n-collection-listed), and a site with the lookup unlink took an encoded one.
function assertReferenceAddress(t, { mapping, id, rel, navigation, targetId, unlink }) {
  if (rel.intersect || t.target.targetKey != null || absentChildLink(t, rel)) return;
  if (t.deps.portal?.observed?.webApiCollectionUnlink === 'lookup') return;
  if (/[?&](?:\$|%24)id=https?:\/\//i.test(t.url.search)) return;
  t.store.authorizedAssociation(mapping.logicalName, id, navigation, targetId, t.deps.identity, {
    ...unlink,
    portalRequest: true,
  });
  throw badRequest(
    '$id must be the absolute address of the row, not percent-encoded.',
    'InvalidReferenceAddress',
    '0x80060888',
  );
}

// A DELETE $ref of a many-to-many link: the association rights, then (when the link exists) the column check reference()
// deferred, with the name of the navigation for a derived web role membership. False when there is nothing to remove.
function assertLinkRemoval(t, { mapping, id, rel, navigation, targetId }) {
  if (!membershipIntersect(t.store, rel) && !rel.intersect?.entity) return true;
  t.store.authorizedAssociation(mapping.logicalName, id, navigation, targetId, t.deps.identity, {
    portalRequest: true,
    associationOnly: true,
  });
  if (!membershipLinked(t.store, id, rel, targetId)) return false;
  const check = membershipIntersect(t.store, rel) ? REFERENCE_WRITE : REFERENCE_REMOVAL;
  t.policy.assertWrite({ [`${navigation}@odata.bind`]: null }, 'update', check);
  return true;
}
