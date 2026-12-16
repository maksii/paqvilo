import { cloneStateData } from './state-clone.mjs';
import { isDeepStrictEqual } from 'node:util';
import { pluginExecutionLifetime, pluginInvocationDepth } from './plugin-execution-lifetime.mjs';
import { globalMetadataVersion } from './metadata-version.mjs';
import { parseDataverseTop } from './dataverse-top.mjs';
import { organizationRecord } from './organization-context.mjs';
import { stampPersonName } from './dataverse-person-name.mjs';
import { assertDataverseRootBody, assertPropertyBody, assertReferenceBody } from './dataverse-reader-details.mjs';
// Record handlers for the simulated Dataverse Web API: collections, single rows,
// properties, navigation, $ref and collection-bound actions. The Dataverse layer
// authorizes each call here before the store runs under the bypass identity.
import { DataError } from './data-error.mjs';
import { assertPluginMessageAdmission } from './plugin-message-admission.mjs';
import { refuseDeleteMultiple } from './plugin-platform-messages.mjs';
import { isConnectorDataverseSpan } from './connector-definition.mjs';
import { handoffPluginResponse } from './plugin-response.mjs';
import { executeBulkRecordsAsync } from './plugin-bulk.mjs';
import { associationRequestBinding, navigationRole } from './plugin-association.mjs';
import { recordToSdkEntity, recordToSdkReadEntity } from './plugin-clr.mjs';
import { objectTypeCode, relationshipSchemaName, unreadableField } from './dataverse-metadata.mjs';
import { odataToSdkQuery } from './plugin-query.mjs';
import { upsertSourceOperation } from './plugin-delegation.mjs';
import { initializePluginOperation } from './plugin-operation-context.mjs';
import { bulkTargetsCollection } from './plugin-single-multiple.mjs';
import { isElastic, recordKey, samePartition } from './dataverse-elastic.mjs';
import {
  notInTarget,
  parseEntityReference,
  parseFetchXml,
  uncheckedLookup,
  withUpsertClassificationIndex,
} from './data.mjs';
import { sdkValueToRecord } from './local-organization-service.mjs';
import { DATAVERSE_SYSTEM_COLUMNS, parseXmlDocument, webApiPagingCookie } from './fetchxml-engine.mjs';
import {
  expressionPaths,
  parseApply,
  parseExpand as parseODataExpand,
  parseODataExpression,
  parseOrderBy,
  parseSelect,
  sortRows,
  splitTopLevel,
} from './odata-query.mjs';
import { assertExpand, assertExpandText, childLinks } from './dataverse-expand.mjs';
import { FORMATTED, NAVIGATION, createWebApiFormatter } from './webapi-format.mjs';
import { orderODataProperties } from './odata-property-order.mjs';
import {
  baseCurrencyRow,
  DEPTH,
  ownershipOf,
  privilegeDeniedError,
  privilegeName,
  uuidV5,
} from './dataverse-security.mjs';
import {
  statusReasonError,
  dateTimeBehavior,
  fieldKind,
  formattedValue,
  guidKey,
  isDateOnlyField,
  isoUtc,
} from './dataverse-values.mjs';
import { stampMs } from './runtime-clock.mjs';
import { httpCollectionActions, httpRow, httpProperty } from './dataverse-json-response.mjs';
import { fixedScaleNumeric } from './exact-numeric.mjs';
import {
  ADMIN_READ_COLUMNS,
  isSecuredField,
  isSystemAdministrator,
  maskedOperand,
  unknownPropertyError,
} from './dataverse-fls.mjs';
import { createChangeLog, encodeDeltaToken, nextRowVersion } from './dataverse-changes.mjs';
import {
  componentDefaults,
  disabledFile,
  managedPropertyName,
  standardCollectionOwner,
  standardNavigation,
  standardTableDef,
} from './dataverse-standard.mjs';
import {
  annotationMatcher,
  skipTokenQueryValue,
  contextUrl,
  decodeSkipToken,
  encodeSkipToken,
  entityUrl,
  keySyntaxError,
  parseKey,
  preferenceApplied,
} from './dataverse-odata.mjs';

const PAGE_CAP = 5000;
// Control annotations a write may carry; other @ annotations are dropped by payload().
const CONTROL = new Set(['@odata.type', '@odata.context', '@odata.id', '@odata.etag']);
// owningteam is left out: assumed always null.
const OWNER_FIELDS = ['ownerid', 'owningbusinessunit'];
// System lookups every table carries (audit always, owner columns on user-owned tables), with their targets.
const SYSTEM_AUDIT = {
  createdby: ['systemuser'],
  modifiedby: ['systemuser'],
  createdonbehalfby: ['systemuser'],
  modifiedonbehalfby: ['systemuser'],
};
const SYSTEM_OWNER = {
  ownerid: ['systemuser', 'team'],
  owninguser: ['systemuser'],
  owningteam: ['team'],
  owningbusinessunit: ['businessunit'],
};
// Columns every table carries (audit, version and state stamps) that Solution metadata may not list; a read with no $select answers them.
const TABLE_COLUMNS = [...DATAVERSE_SYSTEM_COLUMNS];
const BIND = '@odata.bind';
const parseExpand = (text) => parseODataExpand(text, 0, 'dataverse');
const ALLOWED_QUERY = new Set([
  '$select',
  '$filter',
  '$expand',
  '$orderby',
  '$top',
  '$count',
  '$apply',
  '$skiptoken',
  '$deltatoken',
  '$id',
  'fetchXml',
  'fetchxml',
  'savedQuery',
  'userQuery',
  'partitionId',
  'tag',
  // Case-sensitive: any other casing keeps the 0x80060888 refusal.
  'UnMaskedData',
]);
const TRACKING_REJECTS = ['$filter', '$orderby', '$expand', '$top'];
const MONEY_SCALE = 4;
// The exchange rate is a decimal at 12 places (its FormattedValue shows all 12).
const RATE_SCALE = 12;
// The JSON type of a record read whose Accept asked for XML or text.
const JSON_STREAMING_CONTENT_TYPE = 'application/json; odata.metadata=minimal; odata.streaming=true';
const CURRENCY = '_transactioncurrencyid_value';
const RECORD_COUNT = 'Microsoft.Dynamics.CRM.totalrecordcount';
const RECORD_LIMIT = 'Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded';
const MORE_RECORDS = 'Microsoft.Dynamics.CRM.morerecords';
const PAGING_COOKIE = 'Microsoft.Dynamics.CRM.fetchxmlpagingcookie';
const GLOBAL_VERSION = 'Microsoft.Dynamics.CRM.globalmetadataversion';
const OVERRIDDEN = 'overriddencreatedon';
const SYSTEM_INTEGERS = new Set(['importsequencenumber', 'timezoneruleversionnumber', 'utcconversiontimezonecode']);
// System columns Dataverse rejects on create and update (IsValidForCreate/IsValidForUpdate false): accepted and ignored,
// the system stamp wins. Ignoring them silently is a guess.
const SYSTEM_IGNORED = new Set([
  'createdby',
  'createdon',
  'modifiedby',
  'modifiedon',
  'createdonbehalfby',
  'modifiedonbehalfby',
  'owninguser',
  'owningteam',
  'owningbusinessunit',
  'versionnumber',
]);
const ignoredSystem = (key, value) => {
  if (key.endsWith(BIND)) return SYSTEM_IGNORED.has(key.slice(0, -BIND.length));
  if (Object.hasOwn(SYSTEM_AUDIT, key)) return value === null;
  return SYSTEM_IGNORED.has(key) && !LOOKUP_SYSTEM.has(key);
};
const AUDIT_LOOKUP_VALUES = new Set(Object.keys(SYSTEM_AUDIT).map((key) => `_${key}_value`));
// System lookups a plain (non-bind) property may not set: Dataverse answers 0x0. Their bind forms are accepted and ignored.
const LOOKUP_SYSTEM = new Set([...Object.keys(SYSTEM_AUDIT), ...Object.keys(SYSTEM_OWNER)]);
// A lookup value a row carries as { id, logical_name } (not a bind string, not a scalar).
const isLookupValue = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  value.id != null &&
  value.logical_name != null;

// Records hooks (api.recordHooks.add(name, fn)). Several functions may share a name and run in the order added.
// query and stream answer with the first result that is not undefined; project, source, beforeWrite and afterWrite run them all.
// source (c, mapping, { single, id }) runs, awaited, before a Web API read answers from the store: a collection, $count or
// navigation read (single false; c.url carries the query options) or a single record, property or $value read (single true,
// id the addressed primary key, null for an alternate key). A hook may refresh the rows the read then answers from (the
// virtual-table providers do); a throw answers the read with its error.
// deleted (c, mapping) runs, awaited, after the transaction of a Web API or SOAP delete, before its answer.
// external (c, mapping, { operation, id }) is the main-operation stage (native stage 30): it runs after the store write has
// passed every check (ETag, alternate keys, required columns, store plug-ins) and before the afterWrite hooks, inside the
// write's transaction, so a write refused locally never reaches it and its throw rolls the local write back. The hooks share
// one info object: an external hook that re-keys the row sets info.id for the afterWrite hooks.
// add(name, fn, module): module names the registering module in refusals (moduleOf); the function name stands in without it.
export function createRecordHooks() {
  const byName = new Map(),
    modules = new WeakMap();
  return {
    add(name, fn, module) {
      if (typeof fn !== 'function') throw new TypeError(`Record hook ${name} must be a function.`);
      if (module) modules.set(fn, String(module));
      byName.set(name, [...(byName.get(name) ?? []), fn]);
    },
    list: (name) => byName.get(name) ?? [],
    moduleOf: (fn) => modules.get(fn) ?? (fn.name || 'an unnamed record hook'),
  };
}

const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const payloadReaderError = (mapping, detail) =>
  invalid(
    `Error identified in Payload provided by the user for Entity :'${mapping.entitySet}', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : ${detail}`,
    '0x80048d19',
  );
// A key the entity does not declare: the OData payload reader's 0x80048d19 (native batch.rollback), without its stack trace.
const unknownProperty = (key, mapping) =>
  payloadReaderError(
    mapping,
    `Microsoft.Crm.CrmException: Invalid property '${key}' was found in entity 'Microsoft.Dynamics.CRM.${mapping.logicalName}'. ---> Microsoft.OData.ODataException: The property '${key}' does not exist on type 'Microsoft.Dynamics.CRM.${mapping.logicalName}'. Make sure to only use property names that are defined by the type.`,
  );
// A raw audit GUID targets an entity reference. Other plain lookups retain the untyped-value refusal.
function plainLookupError(key, logical, value) {
  if (AUDIT_LOOKUP_VALUES.has(key) && typeof value === 'string' && GUID_TEXT.test(value))
    return invalid(
      'CRM do not support direct update of Entity Reference properties, Use Navigation properties instead.',
      '0x80060888',
    );
  return new DataError(
    `An error occurred while validating input parameters: Microsoft.Crm.CrmException: Invalid property '${key}' was found in entity 'Microsoft.Dynamics.CRM.${logical}'. ---> Microsoft.OData.ODataException: Does not support untyped value in non-open type.`,
    400,
    'InvalidRequest',
    { innerCode: '0x0' },
  );
}
const LOOKUP_VALUE = /^_[^@]+_value$/;
// Native answers an unknown or wrongly cased entity set with 404 0x80060888 (the same segment message).
const unknownSet = (set) =>
  new DataError(`Resource not found for the segment '${set}'.`, 404, 'UnknownEntity', {
    httpStatus: 404,
    innerCode: '0x80060888',
    route: true,
  });
// A key whose alternate-key names the entity does not declare: the native key rule, a 400 0x80060888.
const keyNotDeclared = (mapping) =>
  new DataError(
    `The key in the request URI is not valid for resource 'Microsoft.Dynamics.CRM.${mapping.logicalName}'. Ensure that the names and number of key properties match the declared or alternate key properties for the resource 'Microsoft.Dynamics.CRM.${mapping.logicalName}'.`,
    400,
    'InvalidKey',
    { httpStatus: 400, innerCode: '0x80060888', route: true },
  );
const notFoundRecord = (logical, id, innerCode = '0x80040217') =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id, innerCode });
const noResource = (c) =>
  new DataError(`No HTTP resource was found that matches the request URI '${c.url.href}'.`, 404, 'UnknownResource', {
    innerCode: '',
  });
const methodNotAllowed = (method) =>
  new DataError(`The requested resource does not support http method '${method}'.`, 405, 'MethodNotAllowed', {
    innerCode: '',
  });
const sameId = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// The key sameId compares by: ids are equal when their lower-case text is.
const idKey = (id) => String(id ?? '').toLowerCase();
// Rows of a table grouped by their id key, in table order.
function rowsById(rows, idColumn) {
  const byId = new Map();
  for (const row of rows) {
    const key = idKey(row[idColumn]);
    if (byId.has(key)) byId.get(key).push(row);
    else byId.set(key, [row]);
  }
  return byId;
}
// The system columns a $select list can name that selectedSystemValues answers from the stored row.
const namesSystemValue = (name) =>
  name === 'timezoneruleversionnumber' || name === 'exchangerate' || name.endsWith('_base');
const withoutNulls = (row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
const etagOf = (body) => (body['@odata.etag'] ? { ETag: body['@odata.etag'] } : {});
// Preference-Applied for the Prefer options a request carried; preferenceApplied owns the wording.
const appliedHeader = (prefer, options) => {
  const applied = preferenceApplied(prefer, options);
  return applied ? { 'Preference-Applied': applied } : {};
};
// A write representation drops the columns it leaves null, with their @ annotations (as every native PATCH 200 body does).
const withoutNullColumns = (body) => {
  const nulls = new Set(Object.keys(body).filter((key) => !key.includes('@') && body[key] === null));
  return Object.fromEntries(Object.entries(body).filter(([key]) => !nulls.has(key.split('@')[0])));
};
const emptyPage = () => ({ value: [], paging: { moreRecords: false, totalCount: 0 } });

function checkQuery(url, { nativeSyntax = false } = {}) {
  for (const name of url.searchParams.keys()) {
    if (!ALLOWED_QUERY.has(name) && !name.startsWith('@')) {
      if (nativeSyntax && name === '$skip')
        throw new DataError('Skip Clause is not supported in CRM', 400, 'UnsupportedQuery', {
          innerCode: '0x80060888',
        });
      if (name === '$search')
        throw new DataError('The "$search" query parameter isn\'t supported.', 501, 'UnsupportedQueryFunction');
      throw new DataError(
        `The query parameter ${nativeSyntax ? '[REDACTED]' : name} is not supported`,
        400,
        'UnsupportedQuery',
        {
          innerCode: '0x80060888',
        },
      );
    }
  }
}

// $skiptoken names a page; offsets are (pageNumber - 1) * pageSize into the stable result order.
// A token that is not a paging cookie at all is read as malformed XML by Dataverse (0x80040201).
function pageOffset(url, pageSize) {
  const text = url.searchParams.get('$skiptoken');
  if (text == null) return 0;
  const token = decodeSkipToken(text);
  if (!token) throw invalid('Malformed XML', '0x80040201');
  const offset = Number.isInteger(token.pageNumber) && token.pageNumber >= 2 ? (token.pageNumber - 1) * pageSize : -1;
  if (offset < 0) throw invalid('The $skiptoken is not valid.', '0x80060888');
  return offset;
}

// The delta token a tracked page's $skiptoken carries (see collectionPage); null when the token has none.
const carriedDelta = (url) => /\sdeltatoken="([^"]*)"/.exec(url.searchParams.get('$skiptoken') ?? '')?.[1] ?? null;

// The primary id always travels with $select so paging and etags have it; the context URL keeps the caller's list.
function withIdSelect(select, idColumn) {
  if (select == null || select === '*' || (parseSelect(select) ?? []).includes(idColumn)) return select;
  return `${select},${idColumn}`;
}

// Mirrors the handler's annotation stripping: @odata.* always stays, other annotations need a match.
// Expanded rows (single or collection, at any depth) follow the same rule for their own annotations: without Prefer, no
// FormattedValue or lookup annotation leaks into an expanded row.
function keepAnnotations(value, include) {
  const nested = (item) =>
    item !== null && typeof item === 'object' && Object.getPrototypeOf(item) === Object.prototype
      ? keepAnnotations(item, include)
      : item;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const at = key.indexOf('@');
    const term = at < 0 ? null : key.slice(at + 1);
    if (term?.startsWith('odata.') === false && !(include && include(term))) continue; // NOSONAR: optional chaining would change the false/null result
    out[key] = Array.isArray(item) ? item.map(nested) : nested(item);
  }
  return out;
}

// Accepts /set(key), set(key), absolute <origin>/api/data/vX/set(key) and alternate-key forms.
// urlKey: the value is a URL key ($id), which keeps the route flag; a bind or $ref body value does not (native sends REQ_ID twice).
function refOf(value, { urlKey = false } = {}) {
  const text = String(value ?? '')
    .trim()
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/?api\/data\/v\d+\.\d+\//i, '');
  const ref = parseEntityReference(text);
  if (!ref) throw invalid(`Invalid entity reference '${text}'.`, '0x80048d19');
  // A GUID-shaped key that is not a GUID is a key syntax error in a bind as it is in a URI.
  const malformed = keySyntaxError(ref.id);
  if (malformed) {
    if (urlKey) throw malformed;
    const { route, ...details } = malformed.details ?? {};
    throw new DataError(malformed.message, malformed.status, malformed.code, details);
  }
  return ref;
}

// The caller's query without paging tokens, followed by one token parameter.
// A nextLink preserves the list separators in $select and $orderby. A deltaLink keeps the caller's $select raw.
function linkOf(c, base, name, token, { raw = false } = {}) {
  const query = new URLSearchParams(c.url.searchParams);
  query.delete('$skiptoken');
  query.delete('$deltatoken');
  const text = [...query]
    .map(([key, value]) => {
      const text = (raw ? value : encodeURIComponent(value)).replaceAll('%24', '$');
      return `${key}=${key === '$select' || key === '$orderby' ? text.replaceAll('%2C', ',') : text}`;
    })
    .join('&');
  return base + '?' + (text ? text + '&' : '') + name + '=' + token;
}
// The token is passed to skipTokenQueryValue after one decode: its inner pagingcookie stays percent-encoded.
const nextLinkOf = (c, base, token) => linkOf(c, base, '$skiptoken', skipTokenQueryValue(decodeURIComponent(token)));
const deltaLinkOf = (c, base, token) => linkOf(c, base, '$deltatoken', encodeDeltaToken(token), { raw: true });

// An alternate-key duplicate from the store answers the Web API's 412 Entity Key wording. fn may answer a promise (a store write on
// the asynchronous pipeline, data.mjs createRecordAsync); its rejection is translated the same way.
function withKeyViolation(mapping, data, fn) {
  try {
    const result = fn();
    return typeof result?.then === 'function'
      ? result.catch((error) => {
          throw keyViolation(mapping, data, error);
        })
      : result;
  } catch (error) {
    throw keyViolation(mapping, data, error);
  }
}
function keyViolation(mapping, data, error) {
  if (error?.code !== 'DuplicateRecord' || !String(error.message).startsWith('A record that has the attribute values'))
    return error;
  const attributesOf = (key) => key.attributes ?? key.keyAttributes ?? [];
  const keys = mapping.alternateKeys ?? [];
  const key = keys.find((item) => attributesOf(item).every((name) => name in data)) ?? keys[0];
  if (!key) return error;
  const columns = attributesOf(key);
  const keyName = key.name ?? columns.join('_');
  return new DataError(
    `Entity Key ${keyName} violated. A record with the same value for ${columns.join(', ')} already exists. A duplicate record cannot be created. Select one or more unique values and try again.`,
    412,
    'DuplicateRecord',
    { innerCode: '0x80060892', keyName, columns },
  );
}

// Span names and operations of the dataverse spans (tracing): the message a route or internal entry runs.
const OPERATION_LABEL = {
  create: 'Create',
  update: 'Update',
  delete: 'Delete',
  retrieve: 'Retrieve',
  retrievemultiple: 'RetrieveMultiple',
  associate: 'Associate',
  disassociate: 'Disassociate',
  action: 'Action',
};
// Tracing of a Web API dispatch (docs/design/tracing.md, D-R3-1, D-R3-2, D-R3-22).
const GUID_TEXT = /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i;
// The record a keyed route names by primary key; an alternate key resolves in the store (data.mjs traceRecord).
function routeRecordId(route) {
  if (route?.key == null) return null;
  try {
    return parseKey(route.key)?.id ?? null;
  } catch {
    return null;
  }
}
// The kind of query a request carries (attribute `query`), or null.
function queryKindOf(url) {
  const has = (name) => url.searchParams.has(name);
  if (has('fetchXml') || has('fetchxml')) return 'fetchxml';
  if (has('savedQuery')) return 'savedquery';
  if (has('userQuery')) return 'userquery';
  if (has('$deltatoken')) return 'delta';
  if (has('$apply')) return 'apply';
  return ['$filter', '$select', '$orderby', '$top', '$skip', '$expand', '$count', '$search', '$skiptoken'].some(has)
    ? 'odata'
    : null;
}
// Level full: the body, the query options (credential-named values redacted by the store) and the headers that change the
// answer.
const DISPATCH_HEADERS = ['prefer', 'if-match', 'if-none-match'];
function dispatchInput(c) {
  const headers = Object.fromEntries(
    DISPATCH_HEADERS.filter((name) => c.headers?.[name] != null).map((name) => [name, String(c.headers[name])]),
  );
  return {
    ...(c.body === undefined ? {} : { body: c.body }),
    query: c.url.searchParams,
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}
// One bypass event per bypass header on the request: what it asked and which logic the local pipeline skipped for it.
// BypassCustomPluginExecution true and BypassBusinessLogicExecution CustomSync skip the synchronous plug-in stages.
const BYPASS_HEADERS = [
  ['mscrm.bypasscustompluginexecution', 'MSCRM.BypassCustomPluginExecution'],
  ['mscrm.bypassbusinesslogicexecution', 'MSCRM.BypassBusinessLogicExecution'],
];
function bypassEvents(span, c) {
  if (!span) return;
  for (const [name, header] of BYPASS_HEADERS) {
    const value = c.headers?.[name];
    if (value == null || String(value).trim() === '') continue;
    const wordList = String(value)
      .split(',')
      .map((word) => word.trim().toLowerCase());
    const firstWord = wordList[0];
    const words = new Set(wordList);
    const skips =
      c.bypassCustomPlugins === true &&
      (name === 'mscrm.bypasscustompluginexecution' ? ['true', '1'].includes(firstWord) : words.has('customsync'));
    span.event('bypass', { attributes: { header, value: String(value), skipped: skips ? ['sync-plugins'] : [] } });
  }
}
// The answer of a dispatch: its status, a single row's id, and for a collection page its row count, page number and
// (when the answer carries them) total count and whether more records follow; the output only at level full.
function dispatchAnswer(span, c, mapping, answer) {
  if (!span) return;
  const body =
    answer?.body && typeof answer.body === 'object' && !Buffer.isBuffer(answer.body) && !answer.body.pipe
      ? answer.body
      : null;
  const page = Array.isArray(body?.value);
  if (!page && span.recordId == null && body?.[mapping.idColumn] != null)
    span.setEntity(mapping.logicalName, String(body[mapping.idColumn]));
  let pageNumber;
  if (page) {
    try {
      pageNumber = decodeSkipToken(c.url.searchParams.get('$skiptoken') ?? '')?.pageNumber ?? 1;
    } catch {
      pageNumber = 1;
    }
  }
  const total = page ? (body['@odata.count'] ?? body['@Microsoft.Dynamics.CRM.totalrecordcount']) : undefined;
  span.set({
    statusCode: answer?.status ?? null,
    rowCount: page ? body.value.length : undefined,
    pageNumber,
    query: queryKindOf(c.url) ?? undefined,
  });
  span.output(() => ({
    id: span.recordId,
    rowCount: page ? body.value.length : null,
    ...(total != null ? { totalCount: total } : {}),
    ...(page ? { moreRecords: body['@odata.nextLink'] != null } : {}),
    statusCode: answer?.status ?? null,
  }));
}

const WEB_API_OPERATION = {
  collection: { GET: 'retrievemultiple', POST: 'create' },
  count: { GET: 'retrievemultiple' },
  entity: { GET: 'retrieve', PATCH: 'update', DELETE: 'delete' },
  property: { GET: 'retrieve', PUT: 'update', PATCH: 'update', DELETE: 'update' },
  member: { GET: 'retrieve', PUT: 'update', DELETE: 'update' },
  value: { GET: 'retrieve' },
  navigationCount: { GET: 'retrievemultiple' },
  ref: { GET: 'retrieve', POST: 'associate', PUT: 'associate', DELETE: 'disassociate' },
  navigationRef: { DELETE: 'disassociate' },
  boundAction: { POST: 'action' },
};

// Formats one row, adds the owner navigation annotation the formatter leaves out and shapes money columns.
// The Dataverse connector rows (connector-runtime.mjs dataverseConnectorRow) shape their owner lookups with it too.
export function shapeOwnerAnnotations(formatted) {
  for (const field of OWNER_FIELDS) {
    const key = `_${field}_value`;
    if (formatted[key] != null && formatted[`${key}${NAVIGATION}`] === undefined)
      formatted[`${key}${NAVIGATION}`] = field;
  }
  delete formatted[`_owninguser_value${FORMATTED}`];
  delete formatted[`_owninguser_value${NAVIGATION}`];
}

// Every column name a read of the table answers (system columns, lookups as _x_value, money companions, file parts), with money and date columns that imply a time-zone rule stamp.
function addColumnNames(name, definition, sourceDate, names, moneys, dateColumns) {
  const kind = fieldKind(definition);
  if (kind === 'virtual' || kind === 'partylist') return;
  if (
    fieldKind(sourceDate) === 'datetime' &&
    ((dateTimeBehavior(sourceDate) || 'userlocal') === 'userlocal' || isDateOnlyField(sourceDate))
  )
    dateColumns.push(name);
  if (kind === 'lookup') names.push(`_${name}_value`);
  else names.push(name);
  if (kind === 'money' && !name.endsWith('_base')) {
    moneys.push(name);
    names.push(`${name}_base`);
  }
  if (kind === 'file') {
    const image = String(definition.dataverseType ?? definition.type ?? '').toLowerCase() === 'image';
    names.push(...(image ? [`${name}id`, `${name}_url`, `${name}_timestamp`] : [`${name}_name`]));
  }
}

// Option values Dataverse refuses before it reads a collection: a bad maxpagesize (405), a repeated or non-positive $top,
// a $count other than true or false, and an empty $filter.
function assertCollectionOptions(c) {
  const { url, prefer } = c;
  if (prefer.maxPageSizeInvalid) {
    throw new DataError('Prefer Odata.maxpagesize value should be 32 bit integer.', 405, 'InvalidRequest', {
      innerCode: '0x80060888',
      httpStatus: 405,
      route: true,
    });
  }
  if (url.searchParams.getAll('$top').length > 1) {
    throw new DataError(
      "Query option '$top' was specified more than once, but it must be specified at most once.",
      400,
      'InvalidRequest',
      { innerCode: '0x80060888', route: true },
    );
  }
  const top = url.searchParams.get('$top');
  parseDataverseTop(top);
  const count = url.searchParams.get('$count');
  if (count != null && count !== 'true' && count !== 'false')
    throw invalid(`'${count}' is not a valid count option.`, '0x80060888');
  const filter = url.searchParams.get('$filter');
  if (filter?.trim() === '') throw invalid("The value for OData query '$filter' cannot be empty.", '0x80060888');
}

// Change tracking refuses the query options Dataverse refuses; the message is the documented one.
function assertTrackable(c) {
  for (const name of TRACKING_REJECTS) {
    if (c.url.searchParams.has(name))
      throw invalid(`The "${name}" query parameter isn't supported when Change Tracking is enabled.`, '0x80060888');
  }
}

function collectFetchOperands(child, frame, named) {
  if (child.name !== 'condition' && child.name !== 'order') return;
  for (const key of ['attribute', 'valueof'])
    if (child.attrs[key]) named.push({ frame, entityname: child.attrs.entityname, attribute: child.attrs[key] });
}

// The Web API reads each Targets item as crmbaseentity until it resolves its concrete type.
// A valid type belonging to another table reaches the bulk message's own mixed-table check.
function assertBulkTargetType(mapping, target, mappings) {
  const raw = target['@odata.type'];
  if (raw === undefined) {
    if (Object.hasOwn(target, '@odata.id'))
      throw payloadReaderError(mapping, 'Microsoft.Crm.CrmException: edmProperty should be CrmEdmStructuralProperty.');
    const key = Object.keys(target).find((name) => !CONTROL.has(name));
    if (key !== undefined) throw unknownProperty(key, { entitySet: mapping.entitySet, logicalName: 'crmbaseentity' });
    if (!Object.keys(target).length)
      throw invalid('Custom state is not set for entity type crmbaseentity.', '0x80040216');
  }
  if (typeof raw !== 'string')
    throw payloadReaderError(
      mapping,
      "Microsoft.OData.ODataException: The 'odata.type' instance annotation value '' is not a valid type name. The value of the 'odata.type' instance annotation must be a non-empty string.",
    );
  const name = raw.replace(/^#/, '');
  const prefix = 'Microsoft.Dynamics.CRM.';
  if (name.startsWith('Collection(') && name.endsWith(')'))
    throw payloadReaderError(
      mapping,
      `Microsoft.OData.ODataException: Incompatible type kinds were found. The type '${name}' was found to be of kind 'Collection' instead of the expected kind 'Entity'.`,
    );
  if (!name.startsWith(prefix) || !Object.hasOwn(mappings, name.slice(prefix.length)))
    throw payloadReaderError(
      mapping,
      `Microsoft.OData.ODataException: A type named '${name}' could not be resolved by the model. When a model is available, each type name must resolve to a valid type.`,
    );
}

function unrecognizedSegment(set) {
  return invalid(
    `URL was not parsed due to an ODataUnrecognizedPathException. Resource not found for the segment '${set}' provided in the URL.`,
    '0x80060888',
  );
}

function bulkItemError(mapping, item) {
  if (item === null)
    return payloadReaderError(
      mapping,
      "Microsoft.OData.ODataException: A node of type 'PrimitiveValue' was read from the JSON reader when trying to read the resources of a resource set. A 'StartObject' or 'EndArray' node was expected.",
    );
  if (Array.isArray(item))
    return payloadReaderError(
      mapping,
      "System.InvalidCastException: Unable to cast object of type 'Microsoft.AspNet.OData.Formatter.Deserialization.ODataResourceSetWrapper' to type 'Microsoft.AspNet.OData.Formatter.Deserialization.ODataNestedResourceInfoWrapper'.",
    );
  if (typeof item === 'boolean') return unrecognizedSegment(item ? 'True' : 'False');
  return unrecognizedSegment(String(item));
}

// The OData action reader runs before key lookup, message dispatch and plug-ins.
// A valid Targets parameter does not make additional parameters acceptable.
function assertBulkParameter(name, mapping, operation) {
  if (name.indexOf('@odata.') > 0)
    throw payloadReaderError(
      mapping,
      'Microsoft.OData.ODataException: An OData property annotation was found for a parameter payload; however, parameter payloads do not support OData property annotations.',
    );
  if (!name.includes('@'))
    throw payloadReaderError(
      mapping,
      `Microsoft.OData.ODataException: The parameter '${name}' in the request payload is not a valid parameter for the operation '${operation}'.`,
    );
}

function invalidBulkCollection(mapping, targets) {
  if (typeof targets === 'object')
    throw payloadReaderError(
      mapping,
      "Microsoft.OData.ODataException: A node of type 'StartObject' was read from the JSON reader when trying to read the start of the content of a resource set; however, a node of type 'StartArray' was expected.",
    );
  throw payloadReaderError(
    mapping,
    `Microsoft.OData.ODataException: When trying to read a null collection parameter value in JSON Light, a node of type 'PrimitiveValue' with the value '${targets}' was read from the JSON reader; however, a primitive 'null' value was expected.`,
  );
}

function isBulkObject(target) {
  return target !== null && typeof target === 'object' && !Array.isArray(target);
}

// The Web API accepts compact, parenthesized and braced GUIDs in the primary key.
function bulkPrimaryKey(target, column) {
  const raw = target[column];
  if (typeof raw !== 'string') return target;
  const id = raw.trim().replace(/^([\da-f]{8})([\da-f]{4})([\da-f]{4})([\da-f]{4})([\da-f]{12})$/i, '$1-$2-$3-$4-$5');
  const canonical = guidKey(id);
  return canonical && canonical !== raw.toLowerCase() ? { ...target, [column]: canonical } : target;
}

function missingTargets(name) {
  return invalid(
    name === 'UpsertMultiple'
      ? "'Targets' should be one of the parameters for UpsertMultiple."
      : `Required field 'Targets' is missing for RequestName='${name}'`,
  );
}

function targetsOf(c) {
  const standard = !isElastic(c.mapping);
  const standardHttp = standard && c.dataverseHttpReader && !c.portal;
  const targets = c.body?.Targets;
  if (targets == null && standard) throw missingTargets(c.route.name);
  const message = 'The Targets parameter must be an array of objects.';
  if (!Array.isArray(targets)) {
    if (standardHttp) invalidBulkCollection(c.mapping, targets);
    throw invalid(message);
  }
  for (const target of targets) {
    if (!isBulkObject(target)) throw standardHttp ? bulkItemError(c.mapping, target) : invalid(message);
  }
  return targets;
}

function unsupportedEntityMethod(message, logical) {
  return invalid(
    `The '${message}' method does not support entities of type '${logical}'. MessageProcessorCache returned MessageProcessor.Empty. `,
    '0x80040800',
  );
}

// Standard tables reject empty and mixed target collections before any writes. Delete and Upsert have
// distinct error paths for empty and mixed collections respectively.
function refuseBulkTargets(mapping, message, targets) {
  if (targets.length === 0 && message === 'DeleteMultiple' && !isElastic(mapping))
    throw unsupportedEntityMethod(message, 'none');
  if (targets.length === 0)
    throw new DataError('Custom state is not set for entity type crmbaseentity.', 400, 'InvalidRequest', {
      innerCode: '0x80040216',
    });
  const typed = `Microsoft.Dynamics.CRM.${mapping.logicalName}`;
  if (
    targets.some(
      (target) => target['@odata.type'] !== undefined && String(target['@odata.type']).replace(/^#/, '') !== typed,
    )
  ) {
    if (message === 'UpsertMultiple' && !isElastic(mapping))
      throw invalid(
        "System.ArgumentException: The value of the parameter 'Targets' cannot be null or empty.",
        '0x80040216',
      );
    throw unsupportedEntityMethod(message, 'none');
  }
}

// The more-records annotation (when included) and the paging cookie of a FetchXML page.
function addFetchPagingAnnotations(c, body, fetched, info) {
  // The paging cookie is answered without a Prefer header.
  if (fetched.more_records && fetched.paging_cookie) {
    body[`@${PAGING_COOKIE}`] = webApiPagingCookie(fetched.paging_cookie, Number(info.page ?? 1));
  }
  if (fetched.more_records && c.include?.(MORE_RECORDS)) body[`@${MORE_RECORDS}`] = true;
}

// Only the projected child lookup and its projected target are available here.
// A hidden lookup or masked name must not be recovered from the store.
function shapeParallelLookup(mapping, row, { children, inverse, field }) {
  const name = mapping.nameColumn;
  const labelSelected = parseSelect(inverse.select)?.includes(name);
  for (const child of row[children] ?? []) {
    const lookup = child[inverse.navigation];
    if (!lookup) continue;
    if (child[field] == null || lookup[mapping.idColumn] !== child[field]) {
      child[inverse.navigation] = null;
    } else if (labelSelected && typeof lookup[name] === 'string') {
      lookup.__DisplayName__ = lookup[name];
      lookup[name] = null;
      lookup.IsReferencedQueryCall = true;
    }
  }
}

function hiddenAggregateField(field) {
  return unreadableField(field) || isSecuredField(field);
}

function assertFetchProjection(c, info) {
  if (
    c.dataverseHttpReader &&
    !c.portal &&
    info.aggregate &&
    info.columns.length &&
    info.columns.every((column) => column.alias != null && column.groupby && !column.aggregate)
  ) {
    throw invalid(
      "The provided query options are not valid: System.ArgumentException: 'select' and 'expand' cannot be both null or empty.",
      '0x80060888',
    );
  }
}

function addFetchLinkAnnotations(c, body, info) {
  if (!c.include) return;
  for (const { alias, to } of info.rootLinks ?? []) {
    const term = alias + '.OData.Community.Display.V1.CurrentEntityField';
    if (to && c.include(term)) body['@' + term] = to;
  }
}

function fetchXmlColumns(mapping, info) {
  const columns = (info.columns ?? [])
    .filter((col) => col.alias == null && !col.aliased && !col.aggregate)
    .map((col) => col.attribute);
  if (!info.aggregate && !info.distinct && !columns.includes(mapping.idColumn)) columns.push(mapping.idColumn);
  return columns;
}

// Some seeded tables have a CSDL entity set but no public direct retrieve handler.
// Solution mappings, navigation reads and local SDK queries keep their own dispatch.
function assertStandardRead(c, method) {
  if (!c.dataverseHttpReader || c.portal || !c.mapping.standardTable || c.beforeMainRead) return;
  const table = c.mapping.logicalName;
  if (table === 'calendarrule' || table === 'postregarding')
    throw invalid(
      `The '${method}' method does not support entities of type '${table}'. MessageProcessorCache returned MessageProcessor.Empty. `,
      '0x80040800',
    );
  if (table === 'sourcecontrolcomponentpayload')
    throw invalid(
      'initiatingPluginExecutionContext.InitiatingPluginInfoProvider is null. Restricted API is not called by Microsoft publisher plugin.',
      '0x80040216',
    );
}

function assertCountFilter(url) {
  // /$count is an Edm.Int32, so a $filter that names a property of the collection is refused (0x80060888).
  const countFilter = url.searchParams.get('$filter');
  if (countFilter != null) {
    for (const [head] of expressionPaths(
      parseODataExpression(countFilter, { dialect: 'dataverse', rejectNotOnQueryFunctions: true }),
    )) {
      if (head && !head.startsWith('@'))
        throw invalid(`Could not find a property named '${head}' on type 'Edm.Int32'.`, '0x80060888');
    }
  }
}

function bindReference(c, existing, value) {
  if ((existing || c.method === 'PATCH') && value === '')
    throw invalid(
      'The supplied reference link --  -- is invalid. Expecting a reference link of the form /entityset(key).',
      '0x80060888',
    );
  return refOf(value);
}

function isStateNumber(value) {
  return Number.isInteger(value) || (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim()));
}

function requestPartition(ctx) {
  const alternate = ctx.route.key == null ? null : parseKey(ctx.route.key)?.alternate;
  const raw = ctx.url.searchParams.get('partitionId');
  const parameter = raw?.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1).replaceAll("''", "'") : raw;
  return (
    alternate?.partitionid ??
    (ctx.method === 'GET' || ctx.method === 'DELETE' ? parameter : ctx.body?.partitionid) ??
    null
  );
}

// changeTrackingEnabled(logical) overrides the table's metadata flag; without it the flag is read from the mapping,
// and an undefined flag keeps tracking allowed.
// fieldSecurity is a getter for api.fieldSecurity (dataverse-fls): the extension installs after the handlers exist. Absent or
// undefined, no column is hidden.
export function createRecordHandlers({
  store,
  change,
  principals,
  metadata,
  metadataFields = () => undefined,
  clock = () => Date.now(),
  changes = createChangeLog(store, { clock }),
  changeTrackingEnabled,
  hooks = createRecordHooks(),
  fieldSecurity,
}) {
  const authorize = (c, entity, operation, mapping, row) =>
    principals.authorize({ user: c.user, entity, operation, row, mapping });
  // A missing table privilege (0x80040220) is refused at the stage native refuses it (recorded native privilegeSecond):
  // a Create after PreValidation, a Retrieve or RetrieveMultiple after PreOperation, an Update or Delete before any
  // step. Answers the refusal to raise later, or null; any other authorization failure throws at once.
  const privilegeRefusal = (c, entity, operation, mapping, row) => {
    try {
      authorize(c, entity, operation, mapping, row);
      return null;
    } catch (error) {
      if (error?.details?.innerCode !== '0x80040220') throw error;
      return error;
    }
  };
  const messageStepsRun = (c, mapping, operation) =>
    Boolean(store.pluginPipeline) &&
    store.pluginPipelineActive({
      entity: mapping.logicalName,
      operation,
      bypassCustomPlugins: c.bypassCustomPlugins === true,
      bypassStepIds: c.bypassStepIds,
    });
  // A create refusal waits for the Create's PreValidation steps when it has any (data.mjs raises it after stage 10).
  const deferCreateRefusal = (c, mapping, data) => {
    const refusal = privilegeRefusal(c, mapping.logicalName, 'create', mapping);
    if (!refusal) return;
    if (!messageStepsRun(c, mapping, 'create')) throw refusal;
    createRefusals.set(data, refusal);
  };
  // A read refusal waits for the read's PreValidation and PreOperation steps when it has any.
  const deferReadRefusal = (c, mapping, operation, row) => {
    const refusal = privilegeRefusal(c, mapping.logicalName, 'read', mapping, row);
    if (!refusal) return;
    if (!messageStepsRun(c, mapping, operation)) throw refusal;
    c.beforeMainRead = () => {
      throw refusal;
    };
  };
  // One dataverse span per internal entry and per Web API dispatch (docs/design/tracing.md); a plug-in step's nested SDK
  // writes run on the same stack, so their spans nest under the step. c is the resolved context (internalContext).
  // Record identity (D-R3-1): a primary key names the record at start; an alternate key or a create's id is named by the
  // store as soon as it resolves the row (data.mjs traceRecord), and an internal entry's returned row names it otherwise.
  // A Web API dispatch (dispatch: true) records its answer itself (dispatchAnswer).
  const traced = (c, operation, entity, recordId, { sync, authorized, dispatch = false } = {}, input, run) => {
    const traces = store.traces;
    const current = traces?.enabled ? traces.current() : null;
    // A bulk message has one span; its per-row writes open none (plugin-bulk.mjs). A flow Dataverse connector call is one
    // dataverse span too (connector-runtime.mjs dataverseProvider, marked by markConnectorDataverseSpan): the entries it
    // drives open none.
    if (!traces?.enabled || current?.kind === 'bulk' || isConnectorDataverseSpan(current)) return run();
    const user = c.portal ? null : c.user;
    return traces.wrap(
      {
        kind: 'dataverse',
        name: `${OPERATION_LABEL[operation] ?? operation} ${entity}`,
        module: 'dataverse',
        operation,
        entity,
        recordId: GUID_TEXT.test(String(recordId ?? '')) ? String(recordId).replace(/[{}]/g, '').toLowerCase() : null,
        ...(user
          ? {
              actor: {
                kind: user.applicationid ? 'app' : 'staff',
                id: user.systemuserid ?? null,
                name: user.fullname ?? null,
              },
            }
          : {}),
        attributes: {
          sync: sync === true,
          authorized: authorized === true,
          method: c.method ?? null,
          portal: c.portal ? true : undefined,
          impersonatedBy: user?.impersonator?.systemuserid,
          sdkUserId: c.method === 'SDK' ? (c.userId ?? undefined) : undefined,
        },
        input,
      },
      (span) => {
        const result = run(span);
        if (dispatch) return result;
        const done = (value) => {
          const id = (value && typeof value === 'object' ? value[store.resolveMapping(entity).idColumn] : null) ?? null;
          if (id != null && span.recordId == null) span.setEntity(entity, String(id));
          span.output(() => ({ id: span.recordId }));
          return value;
        };
        return typeof result?.then === 'function' ? result.then(done) : done(result);
      },
    );
  };
  const hookList = (name) => hooks.list?.(name) ?? [];
  const runHooks = (name, ...args) => {
    for (const hook of hookList(name)) hook(...args);
  };
  // Write hooks are awaited inside the write's store transaction (every write path runs them in runWrite), so their
  // state changes commit or roll back with the write; a throw rolls the write back.
  const runWriteHooks = async (name, ...args) => {
    for (const hook of hookList(name)) await hook(...args);
  };
  const beforeWrite = (c, mapping, info) => runWriteHooks('beforeWrite', c, mapping, info);
  const afterWrite = async (c, mapping, info) => {
    await runWriteHooks('external', c, mapping, info);
    await runWriteHooks('afterWrite', c, mapping, info);
  };
  const source = (c, mapping, info) => runWriteHooks('source', c, mapping, info);
  // The single-row source call for a keyed route (entity, property, $value, navigation parent).
  const sourceKey = (c, mapping) => source(c, mapping, { single: true, id: parseKey(c.route.key)?.id ?? null });
  // Async-capable first answer: the first hook whose result is not undefined wins.
  const firstAnswer = async (name, ...args) => {
    for (const hook of hookList(name)) {
      const answer = await hook(...args);
      if (answer !== undefined) return answer;
    }
    return undefined;
  };
  const trackingFlag = (logical, mapping) =>
    changeTrackingEnabled
      ? changeTrackingEnabled(logical)
      : (mapping.changeTrackingEnabled ?? mapping.dataverseMetadata?.ChangeTrackingEnabled);
  const addMetadataVersion = (c, body) => {
    if (c.include?.(GLOBAL_VERSION)) body[`@${GLOBAL_VERSION}`] = globalMetadataVersion(store);
    return body;
  };
  // savedQuery and userQuery are answered only by a query hook; without an answer Dataverse's 501 stands.
  const assertPredefinedAnswered = (url) => {
    for (const name of ['savedQuery', 'userQuery']) {
      if (url.searchParams.has(name))
        throw new DataError(`${name} has not yet been implemented.`, 501, 'NotImplemented', {
          innerCode: '0x80040216',
        });
    }
  };
  const filterOf = (c, mapping) =>
    principals.readFilter({ user: c.user, entity: mapping.logicalName, mapping }) ?? null;
  // Row filter for every table a query reads: root, $expand, navigation $filter/$orderby and link-entity. Those tables are
  // read-authorized up front (assertQueryMembers, fetchXmlPage), so an empty table still answers 403; this trims rows.
  const rowsFilterOf = (c) => {
    const filters = new Map();
    return (name, row) => {
      if (!filters.has(name)) filters.set(name, principals.readFilter({ user: c.user, entity: name }) ?? (() => true));
      return filters.get(name)(row);
    };
  };
  // Column security for the same reads: the store evaluates every table's rows with the columns the caller cannot read nulled
  // (api.fieldSecurity.rowMask), so no filter, order, aggregate, join, lambda or $expand option observes a hidden value.
  const rowsOptionsOf = (c) => {
    const fs = fieldSecurity?.();
    return {
      backendRowsFilter: rowsFilterOf(c),
      bypassCustomPlugins: c.bypassCustomPlugins === true,
      bypassStepIds: c.bypassStepIds,
      ...(c.sdkQuery ? { sdkQuery: c.sdkQuery } : {}),
      sdkResponseToken: c.sdkResponseToken,
      ...(fs?.rowMask ? { backendRowsMask: (name) => fs.rowMask(c.user, name) } : {}),
    };
  };
  // Web API reads add their request inputs to the Retrieve/RetrieveMultiple Target-less parameters (native recorder
  // parity corpus, reads): IncludeAnnotations (whether Prefer asks for annotations), and for collections the app-module
  // inputs of a request outside an app.
  const webApiReadFrame = (c, multiple) =>
    c.method === 'GET' && !c.portal
      ? {
          inputParameters: {
            $type: 'ParameterCollection',
            values: {
              IncludeAnnotations: Boolean(c.prefer?.annotations),
              ...(multiple
                ? {
                    AppModuleId: { $type: 'Guid', value: '00000000-0000-0000-0000-000000000000' },
                    IsAppModuleContext: false,
                  }
                : { ReturnNotifications: false }),
            },
          },
        }
      : undefined;
  // A collection GET's FetchXML for its steps names the client's own $select, without the key the Web API adds.
  const fetchPresentation = (c, mapping) => {
    const selected = c.url.searchParams.get('$select');
    return selected && !selected.split(',').some((name) => name.trim() === mapping.idColumn)
      ? { hidden: mapping.idColumn }
      : {};
  };
  const secured = (c, extra = {}) =>
    queryOptions({
      dataverseExpand: !c.portal,
      readLookup: c.readLookup,
      bypassCustomPlugins: c.bypassCustomPlugins === true,
      odataNullEquality: Boolean(c.dataverseHttpReader) && !c.portal,
      ...extra,
      ...rowsOptionsOf(c),
    });
  // Field metadata as this layer reads it: the system lookups are always declared, so a null lookup serializes as _x_value.
  const systemFields = (logical) => {
    let m;
    try {
      m = store.resolveMapping(logical);
    } catch {
      return {};
    }
    const names =
      ownershipOf(m.logicalName, undefined, m) === 'user' ? { ...SYSTEM_AUDIT, ...SYSTEM_OWNER } : SYSTEM_AUDIT;
    return Object.fromEntries(
      Object.entries(names).map(([n, targets]) => [
        n,
        { dataverseType: n === 'ownerid' ? 'owner' : 'lookup', targets },
      ]),
    );
  };
  const fieldsOf = (logical) => ({ ...systemFields(logical), ...metadataFields(logical) });
  // Collection projection is synchronous. Reuse derived definitions only while
  // shaping that page; the next request must observe source/metadata changes.
  let projectionFields = null;
  const projectPage = (fn) => {
    const previous = projectionFields;
    projectionFields ??= new Map();
    try {
      return fn();
    } finally {
      projectionFields = previous;
    }
  };
  const declaredFields = (logical, includeNonOData = false) => {
    const key = `${logical}:${includeNonOData ? 'all' : 'odata'}`;
    if (projectionFields?.has(key)) return projectionFields.get(key);
    const fields = metadata?.recordFields?.(logical, { includeNonOData });
    projectionFields?.set(key, fields);
    return fields;
  };
  const readFieldsOf = (logical) => {
    if (projectionFields?.has(logical)) return projectionFields.get(logical);
    const definitions = declaredFields(logical);
    if (!definitions) return fieldsOf(logical);
    const originalFields = fieldsOf(logical);
    // Metadata controls which structural properties exist. Preserve the record pipeline's source/observed
    // formatting facts for those properties instead of replacing option labels with synthesized defaults.
    const fields = Object.fromEntries(
      Object.entries(definitions).map(([name, definition]) => {
        const source = store.fieldDefinition(logical, name, () => originalFields);
        const field = source ? { ...definition, ...source } : definition;
        const options = field.options ?? field.statuses ?? field.states;
        return [name, options ? { ...field, options } : field];
      }),
    );
    projectionFields?.set(logical, fields);
    return fields;
  };
  const readDefinition = (mapping, name) => {
    const fields = metadata?.recordFields ? readFieldsOf(mapping.logicalName) : null;
    const column = /^_(.+)_value$/.exec(name)?.[1] ?? name;
    if (fields) return Object.hasOwn(fields, column) ? fields[column] : undefined;
    return store.fieldDefinition(mapping.logicalName, name, fieldsOf);
  };
  const queryOptions = (extra = {}) => ({ dialect: 'dataverse', metadata: readFieldsOf, includeKeys: true, ...extra });
  // dataverseWebApi: the Dataverse Web API's stricter value rules (lib/data.mjs coerceValue); the portal /_api never sets it.
  // The exported fields may omit these platform integers. Resolve them once per table in a write,
  // leaving other generated read companions out of payload coercion.
  const writeOptions = (extra = {}) => {
    const cache = new Map();
    const writeFields = (logical) => {
      if (!cache.has(logical)) {
        const fields = fieldsOf(logical);
        const declared = declaredFields(logical);
        for (const name of SYSTEM_INTEGERS) if (declared?.[name]) fields[name] ??= declared[name];
        cache.set(logical, fields);
      }
      return cache.get(logical);
    };
    return { coerce: true, metadata: writeFields, dataverseWebApi: true, ...extra };
  };
  const runWrite = (fn) => change(() => store.transact(fn, { incremental: true }));
  // Deleting a managed solution uninstalls it: its definitions go with the row, so that delete covers the whole state.
  const runDelete = (logical, fn) =>
    logical === 'solution' ? change(() => store.transact(fn, { isolated: true })) : runWrite(fn);
  const contextFor = (c, suffix) => contextUrl(c.origin, c.version, suffix);
  // The context lists the $select columns (a repeated one once) then each expanded navigation with its own columns and nested expansions.
  const navContext = (item) => {
    if (item.ref) return `${item.ref === '$ref' ? item.navigation + ',' : ''}${item.navigation}/$ref()`;
    const columns = [...(item.select ? (parseSelect(item.select) ?? []) : []), ...(item.expand ?? []).map(navContext)];
    return `${item.navigation}(${[...new Set(columns)].join(',')})`;
  };
  const suffixFor = (c, mapping) => {
    const text = c.url.searchParams.get('$select');
    if (text?.trim() === '*') return `${mapping.entitySet}(*)`;
    const parts = [...(parseSelect(text) ?? []), ...parseExpand(c.url.searchParams.get('$expand')).map(navContext)];
    const unique = [...new Set(parts)];
    const suffix = unique.length ? '(' + unique.join(',') + ')' : '';
    return mapping.entitySet + suffix;
  };
  const bodyOf = (set, body, c) => {
    assertDataverseRootBody(body, c?.dataverseHttpReader);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    throw invalid(
      `Error identified in Payload provided by the user for Entity :'${set}'  ---->  InnerException : A request body is required.`,
      '0x80048d19',
    );
  };
  // The organization's base currency seeded by the security model, found by the organization row's id; null when the Dataverse tables are absent.
  const baseCurrency = () => baseCurrencyRow(store, organizationRecord(store)?.organizationid);
  const isMoney = (mapping, key) => fieldKind(readDefinition(mapping, key)) === 'money';
  // No $select (or $select=*) answers every column, the currency lookup included; a $select list answers it only when named.
  const currencySelected = (c) => {
    const select = parseSelect(c.url.searchParams.get('$select'));
    return select == null || select.includes(CURRENCY);
  };
  // A single row whose $select names a money column answers the base currency lookup too (see formatRow).
  const moneyNamed = (c, mapping) =>
    (parseSelect(c.url.searchParams.get('$select')) ?? []).some((name) => isMoney(mapping, name));
  // Whether the stored row holds a base currency (transactioncurrencyid, set by currencyOnWrite). Ids of the table's holders are
  // read once per request (c.currencyHolders), so a row's lookup follows what was stored rather than what it projects.
  const keyOfId = (id) =>
    String(id ?? '')
      .replace(/[{}]/g, '')
      .toLowerCase();
  // A keyed table answers each row through its primary key; a table without that index is scanned once per request.
  function currencyHeld(c, mapping, id) {
    const holders = (c.currencyHolders ??= new Map());
    if (!holders.has(mapping.logicalName)) holders.set(mapping.logicalName, { ids: new Map(), all: null });
    const table = holders.get(mapping.logicalName),
      key = keyOfId(id);
    if (!table.all && !table.ids.has(key)) {
      const stored = typeof id === 'string' ? store.primaryKeySubset(mapping, [id]) : null;
      if (stored)
        table.ids.set(
          key,
          stored.some((row) => row.transactioncurrencyid != null),
        );
      else {
        const rows = store.state.tables[mapping.logicalName] ?? [];
        table.all = new Set(
          rows.filter((row) => row.transactioncurrencyid != null).map((row) => keyOfId(row[mapping.idColumn])),
        );
      }
    }
    return table.all ? table.all.has(key) : table.ids.get(key);
  }
  // A write that gives a money column a non-null value stores the base currency on the row, once the organization has one.
  // A row never given a money value has no currency lookup; setting a money value supplies one.
  function currencyOnWrite(mapping, row) {
    // An explicit currency lookup (a body bind resolved to the column) is kept, not replaced by the base currency.
    if (row?.transactioncurrencyid != null) return {};
    const given = Object.keys(row ?? {}).some((key) => !key.includes('@') && row[key] != null && isMoney(mapping, key));
    const base = given ? baseCurrency() : null;
    return base ? { transactioncurrencyid: base.transactioncurrencyid } : {};
  }

  // Money columns serialize with four-decimal lexemes, and a row that carries one reports the base currency lookup,
  // but only when the caller's $select asks for it (or selects everything): Dataverse omits the lookup otherwise.
  // own: the row's transaction currency (rowCurrencyOf), which the lookup names; the base currency answers when the row holds none.
  function shapeMoney(mapping, out, { currencyWanted = true, named = false, own = null } = {}) {
    // named: the money column was selected on a single row, so it counts even when its value is null (as a native key GET with a money $select does).
    let money = named;
    for (const key of Object.keys(out)) {
      if (key.includes('@') || !isMoney(mapping, key)) continue;
      money = true;
      if (out[key] == null) continue;
      out[key] = fixedScaleNumeric(out[key], MONEY_SCALE);
      // Negative money values format as a parenthesized symbol and amount.
      const text = out[`${key}${FORMATTED}`];
      if (typeof text === 'string' && out[key]?.value?.startsWith?.('-'))
        out[`${key}${FORMATTED}`] = text.replace(/^([^\d-]*)-(.*)$/, '($1$2)');
    }
    const currency = money && currencyWanted ? (own ?? baseCurrency()) : null;
    if (!currency) return out;
    // A stored currency lookup (currencyOnWrite) can already be in out, from the formatter, without its annotations: they still come.
    out[CURRENCY] ??= currency.transactioncurrencyid;
    out[`${CURRENCY}${FORMATTED}`] ??= currency.currencyname;
    out[`${CURRENCY}@Microsoft.Dynamics.CRM.associatednavigationproperty`] ??= 'transactioncurrencyid';
    out[`${CURRENCY}@Microsoft.Dynamics.CRM.lookuplogicalname`] ??= 'transactioncurrency';
    return out;
  }

  // A money value is stated in its row's transaction currency: that currency's symbol and precision (the column keeps its own with PrecisionSource 0).
  // The base currency's text is the formatter's, and so are the _base amounts (always in the base currency).
  function restateMoney(mapping, out, own) {
    if (!own || sameId(own.transactioncurrencyid, baseCurrency()?.transactioncurrencyid)) return;
    for (const key of Object.keys(out)) {
      if (key.includes('@') || key.endsWith('_base') || !isMoney(mapping, key) || out[key] == null) continue;
      out[`${key}${FORMATTED}`] = statedMoneyText(mapping, key, out[key], own);
    }
  }
  function statedMoneyText(mapping, key, value, currency) {
    const definition = readDefinition(mapping, key);
    const precision =
      definition?.precisionSource === 0
        ? definition
        : { ...definition, precision: currency.currencyprecision ?? definition?.precision };
    const settings = {
      ...store.state.settings,
      currencySymbol: currency.currencysymbol ?? store.state.settings.currencySymbol,
    };
    const text = formattedValue(value, precision, settings);
    return value.value?.startsWith?.('-') ? text.replace(/^([^\d-]*)-(.*)$/, '($1$2)') : text;
  }

  // Entity set names are case-sensitive; logical names do not route (Dataverse 404 0x8006088a).
  function mappingForSet(set, missing = unknownSet) {
    const owner = Object.keys(store.state.mappings).find((name) => store.state.mappings[name]?.entitySet === set);
    if (owner) return store.resolveMapping(owner);
    const virtual = store.virtualTable(set)?.mapping;
    if (virtual?.entitySet === set) return virtual;
    const alias = standardCollectionOwner(store.state.mappings, set);
    if (alias) return { ...store.resolveMapping(alias), entitySet: set };
    throw missing(set);
  }

  // A standard table's navigations come from the standard file where the mapping does not name them (read time only).
  const navigationOf = (mapping, segment) =>
    standardNavigation(store, mapping.logicalName, segment, mapping.relationships);
  // Keep inferred lookups local to HTTP GET. Only $expand and navigation reads use them.
  // The same lookup protects both directions, including $ref and $count.
  function lookupReader(c) {
    if (c.method !== 'GET' || c.portal || !c.dataverseHttpReader || !metadata?.httpSelfLookup) return undefined;
    const resolved = new Map();
    return (mapping, name) => {
      const logical = mapping.logicalName;
      const key = logical + ':' + name;
      if (!resolved.has(key)) resolved.set(key, metadata.httpSelfLookup(logical, name));
      const rel = resolved.get(key);
      if (!rel) return null;
      const column = rel.many ? rel.to : rel.from;
      const access = security();
      const readable = access?.canRead?.(c.user, logical, column) ?? !rel.secured;
      if (!readable || access?.maskedFor?.(c.user, logical, column)) return null;
      return rel;
    };
  }
  const readNavigation = (c, mapping, name) => navigationOf(mapping, name) ?? c.readLookup?.(mapping, name);
  // The facts assertExpand reads: many-valued unless many is false, the N:N intersect and the target mapping.
  const relationshipOf = (c, mapping, navigation) => {
    const rel = readNavigation(c, mapping, navigation);
    return rel
      ? { many: rel.many !== false, intersect: rel.intersect, target: store.resolveMapping(rel.entity) }
      : null;
  };
  // A Web API Retrieve's $expand of one-to-many navigations as its plug-in RetrieveRequest.RelatedEntitiesQuery and the
  // PostOperation BusinessEntity.RelatedEntities (native relationsReads): one FetchExpression per navigation keyed by the
  // relationship as Referenced, naming the nested $select columns; the collection holds the related rows with those
  // columns and their key. ponytail: N:N and many-to-one expansions are uncaptured and pass no query.
  function expandRelatedEntities(mapping, params) {
    const entries = [];
    for (const item of parseExpand(params.get('$expand'))) {
      const rel = navigationOf(mapping, item.navigation);
      if (!rel || rel.many === false || rel.intersect || !rel.to) continue;
      const child = store.resolveMapping(rel.entity),
        columns = (parseSelect(item.select) ?? []).filter((name) => name !== '*'),
        relationship = {
          $type: 'Relationship',
          schemaName: relationshipSchemaName(mapping.logicalName, item.navigation, rel),
          primaryEntityRole: 'Referenced',
        },
        attributes = columns.map((name) => `<attribute name="${name}" />`).join('');
      entries.push({
        relationship,
        query: {
          $type: 'FetchExpression',
          query:
            '<fetch distinct="false" useraworderby="false" no-lock="false" mapping="logical" page="1" count="5000">' +
            `<entity name="${child.logicalName}">${attributes}</entity></fetch>`,
        },
        collection: (row) => {
          const parentId = row[rel.from],
            related = store
              .tableRows(child.logicalName)
              .filter((candidate) => sameId(candidate[rel.to]?.id ?? candidate[rel.to], parentId));
          const ids = related.map((candidate) => `{${String(candidate[child.idColumn]).toUpperCase()}}`),
            code = mapping.dataverseMetadata?.ObjectTypeCode ?? objectTypeCode(mapping.logicalName);
          return {
            $type: 'EntityCollection',
            entityName: child.logicalName,
            entities: related.map((candidate) =>
              recordToSdkReadEntity(store, child.logicalName, candidate, {
                allColumns: !columns.length,
                columns: [...columns, child.idColumn],
              }),
            ),
            moreRecords: false,
            pagingCookie: ids.length
              ? `<cookie page="1" parentEntityId="${String(parentId).toLowerCase()}" parentAttributeName="${rel.to}" ` +
                `parentEntityObjectTypeCode="${code}"><${child.idColumn} last="${ids.at(-1)}" first="${ids[0]}" /></cookie>`
              : null,
            totalRecordCount: -1,
            totalRecordCountLimitExceeded: false,
            minActiveRowVersion: '-1',
          };
        },
      });
    }
    return entries;
  }
  const isMember = (mapping, name) =>
    name === mapping.idColumn ||
    Boolean(navigationOf(mapping, name)) ||
    Boolean(store.fieldDefinition(mapping.logicalName, name, fieldsOf));
  // A nav@odata.bind names a navigation (case-sensitive), never a column; the system lookups bind on their column name.
  // ponytail: as data.mjs normalizeRecord, a lookup column no relationship covers binds on its exact name.
  const undeclaredLookup = (mapping, nav) =>
    fieldKind(fieldsOf(mapping.logicalName)[nav] ?? mapping.fields?.[nav]) === 'lookup' &&
    !Object.values(mapping.relationships ?? {}).some((rel) => rel?.from === nav);
  const isBindable = (mapping, nav) =>
    Boolean(navigationOf(mapping, nav)) ||
    (LOOKUP_SYSTEM.has(nav) && isMember(mapping, nav)) ||
    nav === 'transactioncurrencyid' ||
    undeclaredLookup(mapping, nav);
  const undeclared = (set, nav) =>
    invalid(
      `Error identified in Payload provided by the user for Entity :'${set}'  ---->  InnerException : Microsoft.OData.ODataException: An undeclared property '${nav}' which only has property annotations in the payload but no property value was found in the payload. In OData, only declared navigation properties and declared named streams can be represented as properties without values`,
      '0x80048d19',
    );
  // Only platform integers that this table actually exposes supplement the write schema.
  // A create-only import sequence on PATCH is accepted but never replaces the stored value.
  function admitColumn(mapping, body, key, update) {
    const system = SYSTEM_INTEGERS.has(key) && declaredFields(mapping.logicalName)?.[key];
    if (system) {
      if (system[update ? 'validForUpdate' : 'validForCreate'] === false) delete body[key];
      return;
    }
    // A plain lookup, owner or customer value is untyped: lookups are set through @odata.bind (a navigation object is a deep insert).
    const lookup = fieldKind(store.fieldDefinition(mapping.logicalName, key, fieldsOf)) === 'lookup';
    const deepInsert = navigationOf(mapping, key) && body[key] && typeof body[key] === 'object';
    if (LOOKUP_SYSTEM.has(key) || LOOKUP_VALUE.test(key) || (lookup && !deepInsert))
      throw plainLookupError(key, mapping.logicalName, body[key]);
    if (!isMember(mapping, key)) throw unknownProperty(key, mapping);
  }
  // Every key of a write must be a property, the id, a navigation or a nav@odata.bind on one. An undeclared name is 0x80048d19;
  // an audit lookup GUID targets a read-only entity reference, distinct from an untyped navigation value.
  function assertPayload(mapping, body, update) {
    for (const key of Object.keys(body)) {
      if (CONTROL.has(key) || (key.includes('@') && !key.endsWith(BIND))) continue;
      if (key.endsWith(BIND)) {
        const nav = key.slice(0, -BIND.length);
        if (!isBindable(mapping, nav)) throw undeclared(mapping.entitySet, nav);
        continue;
      }
      admitColumn(mapping, body, key, update);
    }
  }

  // The table a navigation leads to, read-authorized up front: a table with no rows still answers 403 when the caller cannot read it.
  const readableTarget = (c, mapping, navigation) => {
    const target = store.resolveMapping(readNavigation(c, mapping, navigation).entity);
    authorize(c, target.logicalName, 'read', target);
    return target;
  };
  // Every $expand target, nested ones included, is read-authorized before any row is read.
  function assertExpandReadable(c, mapping, items, aliases) {
    for (const item of items) {
      if (!readNavigation(c, mapping, item.navigation)) {
        assertProperty(mapping, item.navigation);
        continue;
      }
      const target = readableTarget(c, mapping, item.navigation);
      assertSelect(c, target, item.select);
      if (item.filter) assertFilterMembers(c, target, item.filter, aliases);
      assertOrderMembers(c, target, item.orderby);
      assertExpandReadable(c, target, item.expand ?? [], aliases);
    }
  }
  function assertFilterMembers(c, mapping, filter, aliases) {
    const expression = parseODataExpression(filter, {
      dialect: 'dataverse',
      aliases,
      rejectNotOnQueryFunctions: true,
      strictEdm: true,
      columnDefinition: (name) => readDefinition(mapping, name),
      nativeSyntax: Boolean(c.dataverseHttpReader),
    });
    for (const [head] of expressionPaths(expression)) {
      if (!head || head.startsWith('@')) continue;
      if (navigationOf(mapping, head)) readableTarget(c, mapping, head);
      else assertFilterableColumn(c, mapping, head);
    }
  }
  function assertOrderMembers(c, mapping, orderby) {
    for (const spec of parseOrderBy(orderby, { nativeSyntax: Boolean(c.dataverseHttpReader) })) {
      const head = spec.path[0];
      if (navigationOf(mapping, head)) readableTarget(c, mapping, head);
      else assertFilterableColumn(c, mapping, head);
    }
  }
  function assertFilterableColumn(c, mapping, head) {
    assertProperty(mapping, head);
    assertNotAdminOnly(c, mapping, head);
  }
  // $filter, $orderby and $expand roots must name a property (or a navigation); unknown ones are 0x0. $expand is then
  // validated by assertExpand and its tables authorized. Navigation $filter and $orderby tables are authorized too.
  function assertQueryMembers(c, mapping, params) {
    const aliases = Object.fromEntries([...params].filter(([name]) => name.startsWith('@')));
    const filter = params.get('$filter');
    if (filter) assertFilterMembers(c, mapping, filter, aliases);
    assertOrderMembers(c, mapping, params.get('$orderby'));
    if (c.route?.kind === 'entity') assertExpandText(params.get('$expand'));
    const items = parseExpand(params.get('$expand'));
    assertExpandReadable(c, mapping, items, aliases);
    assertExpand(items, mapping, (source, name) => relationshipOf(c, source, name), c.route?.kind === 'entity');
    if (security())
      assertUnmaskedQuery(c, mapping, { filter, orderby: params.get('$orderby'), expand: items }, aliases);
  }

  function shapeOrganizationLookup(c, mapping, formatted, single = false) {
    const organizationId = organizationRecord(store)?.organizationid;
    const selected = parseSelect(c.url.searchParams.get('$select'));
    if (
      organizationId &&
      (single || selected == null || selected.includes('_organizationid_value')) &&
      formatted._organizationid_value === undefined &&
      ownershipOf(mapping.logicalName, undefined, mapping) === 'org'
    )
      formatted._organizationid_value = organizationId;
  }
  function shapeChoiceFormatted(mapping, formatted) {
    for (const key of Object.keys(formatted)) {
      if (key.includes('@') || formatted[key] == null) continue;
      if (fieldKind(readDefinition(mapping, key)) === 'choice' && formatted[`${key}${FORMATTED}`] === undefined)
        formatted[`${key}${FORMATTED}`] = null;
    }
  }
  // A managed property column answers as an object, as the Web API's BooleanManagedProperty.
  function shapeManagedProperties(mapping, formatted) {
    for (const [name, Value] of Object.entries(formatted)) {
      if (typeof Value !== 'boolean' || readDefinition(mapping, name)?.dataverseType !== 'managedproperty') continue;
      formatted[name] = { Value, CanBeChanged: true, ManagedPropertyLogicalName: managedPropertyName(name) };
      delete formatted[`${name}${FORMATTED}`];
    }
    return formatted;
  }
  function shapeMissingCurrency(c, mapping, formatted, held, pageCurrency) {
    if (
      !held &&
      formatted[CURRENCY] === undefined &&
      (pageCurrency || currencySelected(c)) &&
      Object.keys(formatted).some((key) => !key.includes('@') && isMoney(mapping, key))
    )
      formatted[CURRENCY] = null;
  }
  function formatRow(c, mapping, row, options) {
    const formatted = c.formatter.formatEntity(row, mapping, options);
    // The stored base currency (currencyOnWrite) answers as the _transactioncurrencyid_value lookup, never as a raw column (the currency table's own key excepted).
    // An expanded transactioncurrencyid is the related currency row, not that column, so it stays.
    const expandsCurrency = options?.expand?.some((spec) => spec.navigation === 'transactioncurrencyid');
    if (mapping.idColumn !== 'transactioncurrencyid' && !expandsCurrency) delete formatted.transactioncurrencyid;
    // A selected currency lookup the row does not carry projects as null; shapeMoney supplies the base currency instead.
    if (
      formatted[CURRENCY] === null &&
      !(metadata?.recordFields && parseSelect(c.url.searchParams.get('$select'))?.includes(CURRENCY))
    )
      delete formatted[CURRENCY];
    shapeOwnerAnnotations(formatted);
    // Keyed organization-owned reads retain their organization lookup under $select;
    // a collection only includes it when selected or when reading every column.
    if (!options?.grouped) shapeOrganizationLookup(c, mapping, formatted, options?.single === true);
    // A picklist value with no option still answers its FormattedValue, as null (a value of -1, for example).
    shapeChoiceFormatted(mapping, formatted);
    shapeManagedProperties(mapping, formatted);
    const named =
      options?.pageCurrency ??
      ((options?.single === true || (Boolean(c.dataverseHttpReader) && !c.portal)) && moneyNamed(c, mapping));
    // The base currency lookup is answered only for a row that holds one (currencyOnWrite). A selected lookup the row does not hold is null.
    const held = currencyHeld(c, mapping, row[mapping.idColumn]);
    const own = held ? rowCurrencyOf(c, mapping, row) : null;
    shapeMoney(mapping, formatted, { currencyWanted: held && (currencySelected(c) || named), named, own });
    selectedSystemValues(c, mapping, row, formatted);
    shapeMissingCurrency(c, mapping, formatted, held, options?.pageCurrency);
    if (options?.allColumns) fillColumns(c, mapping, formatted);
    // After fillColumns: the _base amounts copy the base currency's text, and stay in the base currency.
    restateMoney(mapping, formatted, own);
    const backReferences = options?.expand?.length
      ? pageExpansions(c, mapping, row, formatted, options.expand, { collection: options.single !== true })
      : [];
    // An aggregate or group is a projection, not a stored entity with credential-presence flags.
    if (!options?.aggregated) shapeValueFlags(c, mapping, storedRowOf(c, mapping, formatted) ?? row, formatted);
    projectRow(c, mapping, formatted, options?.expand, options?.single === true);
    const result = orderHttpRow(c, mapping, formatted, options?.expand);
    for (const reference of backReferences) shapeParallelLookup(mapping, result, reference);
    return result;
  }

  // Only entity rows and explicitly declared expanded relationships participate.
  // Run after row/column projection so metadata order cannot admit a hidden field.
  function orderHttpRow(c, mapping, formatted, expand = []) {
    if (!c.dataverseHttpReader) return formatted;
    const result = httpRow(
      c,
      mapping,
      orderODataProperties(formatted, metadata?.httpPropertyOrder?.(mapping.logicalName)),
      readDefinition,
    );
    for (const spec of expand) {
      const rel = readNavigation(c, mapping, spec.navigation),
        value = result[spec.navigation];
      if (!rel || value == null || typeof value !== 'object') continue;
      const target = store.resolveMapping(rel.entity);
      result[spec.navigation] = Array.isArray(value)
        ? value.map((row) => orderHttpRow(c, target, row, spec.expand))
        : orderHttpRow(c, target, value, spec.expand);
    }
    return result;
  }

  // The stored row behind a projected row. Each table is read once per request into an id map (c.storedRows), so a page
  // makes one pass over its table however many rows it returns.
  function storedRowOf(c, mapping, projected) {
    const tables = (c.storedRows ??= new Map());
    if (!tables.has(mapping.logicalName))
      tables.set(mapping.logicalName, rowsById(store.tableRows(mapping.logicalName), mapping.idColumn));
    const candidates = tables.get(mapping.logicalName).get(idKey(projected[mapping.idColumn])) ?? [];
    return candidates.find((row) => !isElastic(mapping) || samePartition(row.partitionid, c.partitionId));
  }

  // The transaction currency row a stored row holds, read through the same per-request stored-row map; null when it holds none.
  function rowCurrencyOf(c, mapping, projected) {
    const id = storedRowOf(c, mapping, projected)?.transactioncurrencyid;
    return id == null
      ? null
      : storedRowOf(c, store.resolveMapping('transactioncurrency'), { transactioncurrencyid: id });
  }

  function selectedSystemValues(c, mapping, projected, formatted) {
    if (!metadata?.recordFields) return;
    const selected = parseSelect(c.url.searchParams.get('$select'));
    if (!selected?.some(namesSystemValue)) return;
    const definitions = readFieldsOf(mapping.logicalName);
    const source = storedRowOf(c, mapping, projected);
    if (!source) return;
    const readable = (name) => security()?.canRead(c.user, mapping.logicalName, name) !== false;
    // The same observed stamp that an unselected full row receives must survive selecting the stamp alone.
    if (
      selected.includes('timezoneruleversionnumber') &&
      formatted.timezoneruleversionnumber == null &&
      columnNamesOf(mapping).dateColumns.some((name) => source[name] != null && readable(name))
    ) {
      formatted.timezoneruleversionnumber = 4;
      formatted[`timezoneruleversionnumber${FORMATTED}`] = formattedValue(
        4,
        { dataverseType: 'int' },
        store.state.settings,
      );
    }
    const base = baseCurrency();
    const currency = source.transactioncurrencyid?.id ?? source.transactioncurrencyid;
    if (!base || !sameId(currency, base.transactioncurrencyid)) return;
    // The existing base-currency projection uses rate 1. Do not infer a rate or converted amount for another currency.
    if (selected.includes('exchangerate') && formatted.exchangerate == null) {
      formatted.exchangerate = 1;
      formatted[`exchangerate${FORMATTED}`] = '1.000000000000';
    }
    for (const name of selected) {
      if (!name.endsWith('_base') || formatted[name] != null || fieldKind(definitions[name]) !== 'money') continue;
      const amount = name.slice(0, -5);
      if (source[amount] == null || !readable(amount) || !readable(name)) continue;
      formatted[name] = fixedScaleNumeric(source[amount], MONEY_SCALE);
      formatted[`${name}${FORMATTED}`] = formattedValue(source[amount], definitions[name], store.state.settings);
    }
  }

  // A read with no $select list (or $select=*) answers every column of the table, unset ones as null (lookups as _x_value).
  // Columns come from the table's metadata and system fields; a $select list is projected by the store and left alone.
  function fillColumns(c, mapping, formatted) {
    if (parseSelect(c.url.searchParams.get('$select')) != null) return;
    const { names, moneys, dateColumns } = columnNamesOf(mapping);
    if (formatted[CURRENCY] != null) fillRateColumns(c, mapping, formatted, moneys);
    stampSystemValues(mapping, formatted, dateColumns);
    for (const name of names) if (!(name in formatted)) formatted[name] = null;
  }

  // The exchange rate and base amounts are stamped when the row is written (dataverse-currency.mjs), so a stored row
  // answers them as stored. A row stored without a rate (older state) reads as the base currency: rate 1, each base
  // amount its money value.
  function fillRateColumns(c, mapping, formatted, moneys) {
    const source = storedRowOf(c, mapping, formatted);
    if (source?.exchangerate != null) {
      storedRateColumns(mapping, formatted, source, moneys);
      return;
    }
    formatted.exchangerate = 1;
    // The rate's FormattedValue is 1 at its 12-place scale; a base companion formats like its money column.
    formatted[`exchangerate${FORMATTED}`] = '1.000000000000';
    for (const name of moneys) {
      if (formatted[name] == null) continue;
      formatted[`${name}_base`] = formatted[name];
      if (formatted[`${name}${FORMATTED}`] !== undefined)
        formatted[`${name}_base${FORMATTED}`] = formatted[`${name}${FORMATTED}`];
    }
  }

  // A base amount is stated in the base currency whatever the row's currency: its digits are the stored ones and its
  // text carries the base symbol.
  function storedRateColumns(mapping, formatted, source, moneys) {
    const settings = {
      ...store.state.settings,
      currencySymbol: baseCurrency()?.currencysymbol ?? store.state.settings.currencySymbol ?? '$',
    };
    formatted.exchangerate = source.exchangerate;
    formatted[`exchangerate${FORMATTED}`] = formattedValue(
      fixedScaleNumeric(source.exchangerate, RATE_SCALE),
      { dataverseType: 'decimal', precision: RATE_SCALE },
      settings,
    );
    for (const name of moneys) {
      const base = `${name}_base`;
      formatted[base] = source[base] == null ? null : fixedScaleNumeric(source[base], MONEY_SCALE);
      if (source[base] != null)
        formatted[`${base}${FORMATTED}`] = formattedValue(source[base], readDefinition(mapping, name), settings);
    }
  }

  function columnNamesOf(mapping) {
    const names = [mapping.idColumn, ...(metadata?.recordFields ? [] : TABLE_COLUMNS)];
    const moneys = [];
    const dateColumns = [];
    // Readable system companions include audit timestamps. Their mere presence must not infer a time-zone
    // stamp: retain the original, source-declared date candidates used before implicit read admission.
    const sourceDates = store.fieldDefinitions(mapping.logicalName, fieldsOf);
    for (const [name, definition] of Object.entries(
      metadata?.recordFields
        ? readFieldsOf(mapping.logicalName)
        : store.fieldDefinitions(mapping.logicalName, fieldsOf),
    )) {
      addColumnNames(name, definition, sourceDates[name], names, moneys, dateColumns);
    }
    if (moneys.length) names.push(CURRENCY, 'exchangerate');
    return {
      names: isElastic(mapping) ? names.filter((name) => name !== 'statecode' && name !== 'statuscode') : names,
      moneys,
      dateColumns,
    };
  }

  // Native rows always carry their state, version and time-zone stamps, stored or not. statecode and statuscode come from
  // the mapping's defaults on tables with a state or status column; versionnumber is the number of the row's ETag, so
  // W/"n" and versionnumber agree. A non-null UserLocal or DateOnly value implies timezoneruleversionnumber 4,
  // including a DateOnly-only row and a row whose UserLocal value was cleared while its DateOnly value remains.
  function stampSystemValues(mapping, formatted, dateColumns) {
    const declared = metadata?.recordFields ? readFieldsOf(mapping.logicalName) : null;
    if (hasStateColumns(mapping) && (!declared || declared.statecode || declared.statuscode)) {
      if (formatted.statecode == null) formatted.statecode = mapping.recordDefaults?.statecode ?? 0;
      const status =
        mapping.stateStatusDefaults?.[formatted.statecode] ??
        mapping.recordDefaults?.statuscode ??
        (Number(formatted.statecode) === 0 ? 1 : undefined);
      if (formatted.statuscode == null && status !== undefined) formatted.statuscode = status;
    }
    const etagNumber = /^W\/"(\d+)"$/.exec(formatted['@odata.etag'] ?? '');
    if ((!declared || declared.versionnumber) && formatted.versionnumber == null && etagNumber)
      formatted.versionnumber = Number(etagNumber[1]);
    if (
      (!declared || declared.timezoneruleversionnumber) &&
      formatted.timezoneruleversionnumber == null &&
      dateColumns.some((name) => formatted[name] != null)
    )
      formatted.timezoneruleversionnumber = 4;
    if (typeof formatted.timezoneruleversionnumber === 'number')
      formatted[`timezoneruleversionnumber${FORMATTED}`] ??= formattedValue(
        formatted.timezoneruleversionnumber,
        { dataverseType: 'int' },
        store.state.settings,
      );
  }

  function shapeExpandedLookup(c, mapping, rel, formatted, item, collection) {
    const value = formatted[item.navigation];
    const target = store.resolveMapping(rel.entity);
    if (item.ref) {
      const id = value[target.idColumn];
      formatted[`_${rel.from}_value`] = id;
      formatted[item.navigation] = { '@odata.id': entityUrl(c.origin, c.version, target.entitySet, id) };
      return;
    }
    // The inverse collection of a lookup is empty on a keyed read. A collection read
    // returns its nested rows without ETags.
    for (const nested of item.expand ?? []) {
      const inverse = readNavigation(c, target, nested.navigation);
      if (!inverse?.many || inverse.intersect || inverse.entity !== mapping.logicalName || inverse.to !== rel.from)
        continue;
      if (collection) {
        for (const child of value[nested.navigation] ?? []) delete child['@odata.etag'];
      } else value[nested.navigation] = [];
    }
    const stored = value[target.idColumn] == null ? null : rowOf(c, target, value[target.idColumn]);
    if (stored && !collection) value['@odata.etag'] = store.etag(stored);
  }

  // An expanded collection holds at most PAGE_CAP rows; its nav@odata.nextLink pages on through the navigation (nested paging).
  // A collection query links every expanded collection (short or empty too); its child row carries the parent's lookup; a
  // child with no $select carries every column. A keyed read supplies the expanded lookup ETag.
  function pageExpansion(c, mapping, row, formatted, item, { collection, inverse }) {
    const rel = readNavigation(c, mapping, item.navigation);
    const value = formatted[item.navigation];
    // An expansion sharing the lookup's name replaces the stored value in the projection.
    // Restore the separate lookup property for all-column reads before applying column security.
    if (rel?.many === false && rel.from === item.navigation && parseSelect(c.url.searchParams.get('$select')) == null) {
      const lookup = storedRowOf(c, mapping, formatted)?.[rel.from];
      formatted[`_${rel.from}_value`] = typeof lookup === 'string' ? lookup : (lookup?.id ?? null);
    }
    if (!rel || value == null) return;
    if (!Array.isArray(value)) return shapeExpandedLookup(c, mapping, rel, formatted, item, collection);
    if (rel.many !== false) for (const child of value) shapeChild(c, mapping, row, rel, child, item, collection);
    if (value.length <= PAGE_CAP) {
      const token = collection || inverse ? null : nestedExpansionToken(c, mapping, row, item, rel, value);
      if (collection || token) {
        const link = childLinks(c.origin, c.version, mapping.entitySet, row[mapping.idColumn], item.navigation, item, {
          nested: Boolean(token),
          token,
        });
        formatted[link.key] = link.url;
      }
      return;
    }
    const target = store.resolveMapping(rel.entity);
    const token = {
      pageNumber: 2,
      firstId: value[0][target.idColumn],
      lastId: value[PAGE_CAP - 1][target.idColumn],
      idColumn: target.idColumn,
      countOfRecords: value.length,
    };
    value.length = PAGE_CAP;
    const link = childLinks(c.origin, c.version, mapping.entitySet, row[mapping.idColumn], item.navigation, item, {
      nested: true,
      token,
    });
    formatted[link.key] = link.url;
  }
  function pageExpansions(c, mapping, row, formatted, expand, { collection = true } = {}) {
    const parallelPeer =
      !collection &&
      expand.length > 1 &&
      expand.some((item) => {
        const rel = navigationOf(mapping, item.navigation);
        return rel?.intersect && rel.entity === mapping.logicalName;
      });
    const backReferences = [];
    for (const item of expand) {
      const inverse = parallelPeer && parallelLookup(c, mapping, item);
      if (inverse) backReferences.push(inverse);
      pageExpansion(c, mapping, row, formatted, item, { collection, inverse });
    }
    return backReferences;
  }

  // A sibling self-referencing N:N changes the 1:N expansion's inverse lookup
  // and suppresses its child continuation on keyed reads.
  function parallelLookup(c, mapping, item) {
    if (!item.expand?.length || !parseSelect(item.select)) return;
    const rel = readNavigation(c, mapping, item.navigation);
    if (!rel?.many || rel.intersect) return;
    const target = store.resolveMapping(rel.entity);
    const inverse = item.expand.find((spec) => {
      const lookup = readNavigation(c, target, spec.navigation);
      return lookup?.many === false && lookup.entity === mapping.logicalName && lookup.from === rel.to;
    });
    if (inverse) return { children: item.navigation, inverse, field: '_' + rel.to + '_value' };
  }

  // A keyed nested $expand with a full $top page carries a parent-scoped continuation
  // only when another matching child is visible to the caller.
  function nestedExpansionToken(c, mapping, row, item, rel, value) {
    if (rel.intersect || !item.expand?.length || !value.length || value.length !== Number(item.top)) return null;
    const options = queryOptions({
      ...rowsOptionsOf(c),
      readLookup: c.readLookup,
      aliases: aliasesOf(c.url.searchParams),
    });
    const ctx = store.queryContext(c.identity, options);
    const [spec] = store.prepareExpand(ctx, mapping, [{ ...item, top: null, orderby: null, expand: [] }], options);
    if (store.expandedRows(ctx, row, spec).length <= value.length) return null;
    const { idColumn } = spec.target;
    return {
      pageNumber: 2,
      idColumn,
      firstId: value[0][idColumn],
      lastId: value.at(-1)[idColumn],
      parent: {
        id: row[mapping.idColumn],
        attribute: rel.to,
        typeCode: mapping.dataverseMetadata?.ObjectTypeCode ?? objectTypeCode(mapping.logicalName),
      },
    };
  }

  // A keyed self-referencing N:N expansion leaves nested collections empty, including the inverse role.
  function shapePeerCollections(c, mapping, child, item) {
    for (const spec of item.expand ?? []) {
      const nested = relationshipOf(c, mapping, spec.navigation);
      if (nested?.many) child[spec.navigation] = [];
    }
  }

  // One expanded child of a collection: its referencing lookup, and every column when the expansion selects none.
  function shapeChild(c, mapping, row, rel, child, item, collection) {
    if (collection && !rel.intersect && rel.to && rel.from && child[`_${rel.to}_value`] === undefined)
      child[`_${rel.to}_value`] = row[rel.from] ?? null;
    if (!collection && rel.intersect && rel.entity === mapping.logicalName)
      shapePeerCollections(c, mapping, child, item);
    if (item.select) return;
    const target = store.resolveMapping(rel.entity);
    for (const name of columnNamesOf(target).names) if (!(name in child)) child[name] = null;
    const organizationId = organizationRecord(store)?.organizationid;
    if (
      organizationId &&
      child._organizationid_value === undefined &&
      ownershipOf(target.logicalName, undefined, target) === 'org'
    )
      child._organizationid_value = organizationId;
  }

  // The read projection: project hooks see the row, then each expanded row under it (in its own table, with its own
  // nested expansions). Computed columns already hold their computed value (store.setComputedColumns); the hooks then
  // apply column security (null) and masking rules (masked unless UnMaskedData and CanReadUnmasked allow it).
  // single is a single-record read (entity, property, $value); collections, FetchXML and $expand rows are not.
  function removeInvalidODataFields(mapping, formatted) {
    const all = declaredFields(mapping.logicalName, true);
    if (!all) return;
    for (const [name, field] of Object.entries(all)) {
      if ((field.dataverseMetadata?.IsValidODataAttribute ?? field.columnMetadata?.isValidODataAttribute) !== false)
        continue;
      for (const key of Object.keys(formatted)) if (key === name || key.startsWith(`${name}@`)) delete formatted[key];
    }
  }
  function projectExpandedRows(c, mapping, formatted, expand) {
    for (const spec of expand) {
      const rel = readNavigation(c, mapping, spec.navigation);
      const value = formatted[spec.navigation];
      if (!rel || value == null || typeof value !== 'object') continue;
      const target = store.resolveMapping(rel.entity);
      for (const item of [].concat(value) /* NOSONAR: preserve concat spreadability semantics */)
        if (item && typeof item === 'object') projectRow(c, target, item, spec.expand ?? []);
    }
  }
  function projectRow(c, mapping, formatted, expand = [], single = false) {
    removeInvalidODataFields(mapping, formatted);
    removeUnreadableFields(mapping, formatted);
    nullAdminOnlyFields(c, mapping, formatted);
    runHooks('project', c, mapping, formatted, { single });
    projectExpandedRows(c, mapping, formatted, expand);
  }
  // The administrator-only columns of a table (ADMIN_READ_COLUMNS), for this caller: none for a System Administrator.
  function adminOnlyColumns(c, logical) {
    const names = ADMIN_READ_COLUMNS[logical] ?? [];
    return names.length && !isSystemAdministrator(principals, c.user) ? names : [];
  }
  // A caller who is not an administrator reads each named administrator-only column as null, where the read names it.
  function nullAdminOnlyFields(c, mapping, formatted) {
    const selected = parseSelect(c.url.searchParams.get('$select'));
    for (const name of adminOnlyColumns(c, mapping.logicalName)) {
      if (selected != null && !selected.includes(name)) continue;
      for (const key of Object.keys(formatted)) if (key.split('@')[0] === name) delete formatted[key];
      formatted[name] = null;
    }
  }
  // A column read as null for this caller is no filter or order operand: the masked-operand refusal.
  function assertNotAdminOnly(c, mapping, head) {
    if (adminOnlyColumns(c, mapping.logicalName).includes(head)) throw maskedOperand();
  }
  // validForRead false (Learn: IsValidForRead False) keeps a column out of every read: the row projection, $select, $filter
  // and $orderby. A lookup is named by its _x_value form, so both keys of the column are removed.
  function unreadableColumn(logical, name) {
    const column = /^_(.+)_value$/.exec(name)?.[1] ?? name;
    return unreadableField(declaredFields(logical, true)?.[column]);
  }
  function removeUnreadableFields(mapping, formatted) {
    const all = declaredFields(mapping.logicalName, true);
    if (!all) return;
    for (const [name, field] of Object.entries(all)) {
      if (!unreadableField(field)) continue;
      for (const key of Object.keys(formatted)) {
        const base = key.split('@')[0];
        if (base === name || base === `_${name}_value`) delete formatted[key];
      }
    }
  }
  // An is<column>set flag answers whether the stored value of a hidden column holds one (Learn: IsAuthValueSet, IsSASKeySet and
  // IsSASTokenSet). It is answered when the read returns it: a read with no $select, or one that names the flag.
  function shapeValueFlags(c, mapping, row, formatted) {
    const selected = parseSelect(c.url.searchParams.get('$select'));
    const all = declaredFields(mapping.logicalName, true) ?? {};
    for (const [name, field] of Object.entries(all)) {
      const flag = `is${name}set`;
      if (!unreadableField(field) || !all[flag] || (selected != null && !selected.includes(flag))) continue;
      formatted[flag] = row[name] != null && row[name] !== '';
    }
  }

  function rowOf(c, mapping, id, partitionId = null) {
    return String(id).includes('=')
      ? (store.findByKey(mapping, id) ?? null)
      : (store.get(mapping.logicalName, id, c.identity, { partitionId, skipPluginRead: true }) ?? null);
  }

  // Resolves the addressed row by primary key or alternate key; row is null when absent.
  function lookupKey(c, mapping, text) {
    const parsed = parseKey(text);
    if (!parsed) throw keySyntaxError(text) ?? invalid('Invalid argument.');
    if (parsed.id)
      return {
        id: parsed.id,
        text: parsed.id,
        row: rowOf(c, mapping, parsed.id, isElastic(mapping) ? c.partitionId : null),
        alternate: null,
      };
    let row;
    try {
      row = store.findByKey(mapping, text) ?? null;
    } catch (error) {
      // The store refuses an alternate-key name the entity does not declare; native words that as the key rule (400 0x80060888).
      if (error?.code === 'InvalidKey' && error.details?.innerCode === '0x80040203') throw keyNotDeclared(mapping);
      throw error;
    }
    return { id: row ? row[mapping.idColumn] : null, text, row, alternate: parsed.alternate };
  }

  function parentRow(c, mapping, operation) {
    const key = lookupKey(c, mapping, c.route.key);
    if (!key.row) throw notFoundRecord(mapping.logicalName, key.text);
    authorize(c, mapping.logicalName, operation, mapping, key.row);
    return key;
  }

  // The page size bounds one page. The store also applies $top across the entire result, including continuations.
  function collectionParams(c, mapping) {
    const params = new URLSearchParams(c.url.searchParams);
    params.delete('tag');
    params.delete('$skiptoken');
    params.delete('$deltatoken');
    assertSelect(c, mapping, params.get('$select'));
    assertQueryMembers(c, mapping, params);
    const select = withIdSelect(params.get('$select'), mapping.idColumn);
    if (select != null) params.set('$select', select);
    return params;
  }

  // Dataverse answers 400 0x80060888 for an unknown $select column; the store would project an empty row instead.
  // $select=* names every column and is checked as such.
  function assertSelect(c, mapping, text) {
    if (!text) return;
    for (const name of text
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part && part !== '*')) {
      // shapeOrganizationLookup supplies the organization even when the Solution omits its system column.
      if (
        name === '_organizationid_value' &&
        ownershipOf(mapping.logicalName, undefined, mapping) === 'org' &&
        !declaredFields(mapping.logicalName, true)?.organizationid
      )
        continue;
      // Standard file columns can still name a fileattachment navigation in $select even when the scalar
      // is unavailable. Keep the usual restrictions on values, filters, orders and property paths.
      if (c.dataverseHttpReader && !c.portal && mapping.standardTable) {
        const field = standardTableDef(mapping.logicalName)?.attributes?.[name];
        if (field?.type === 'file' && disabledFile(field) && unreadableColumn(mapping.logicalName, name)) continue;
      }
      assertProperty(mapping, name, c);
    }
  }

  // Single rows only project $select and $expand (and aliases); filters never apply to a key read.
  function entityParams(c, mapping) {
    const params = new URLSearchParams();
    for (const [name, value] of c.url.searchParams) {
      if (name === '$expand' || name === '$select' || name.startsWith('@')) params.append(name, value);
    }
    assertSelect(c, mapping, params.get('$select'));
    assertQueryMembers(c, mapping, params);
    const select = withIdSelect(params.get('$select'), mapping.idColumn);
    if (select != null) params.set('$select', select);
    return params;
  }

  // allColumns: a read with no $select answers every column, and so does a write representation (unset ones as null); a $select list is projected as given.
  function entityBody(c, mapping, id, params, { allColumns = false } = {}) {
    return projectPage(() => entityProjectedBody(c, mapping, id, params, { allColumns }));
  }

  function entityProjectedBody(c, mapping, id, params, { allColumns }) {
    const options = secured(c, { id, ...(isElastic(mapping) ? { partitionId: c.partitionId ?? null } : {}) });
    const runRetrieve =
      c.method === 'GET' &&
      store.pluginPipeline &&
      store.pluginPipelineActive({
        entity: mapping.logicalName,
        operation: 'retrieve',
        bypassCustomPlugins: c.bypassCustomPlugins === true,
        bypassStepIds: c.bypassStepIds,
      });
    const projected = runRetrieve
      ? store.get(mapping.logicalName, id, c.identity, {
          ...options,
          skipPluginRead: c.method !== 'GET',
          sdkColumns: c.sdkColumns ?? {
            allColumns:
              !params.get('$select') ||
              params
                .get('$select')
                .split(',')
                .some((column) => column.trim() === '*'),
            // The ColumnSet names the caller's columns; the projection's own primary key is not one of them.
            columns: (parseSelect(params.get('$select')) ?? []).filter(
              (column) =>
                column !== mapping.idColumn ||
                (parseSelect(c.url?.searchParams?.get('$select')) ?? []).includes(column),
            ),
          },
          ...(c.sdkColumns ? {} : { readInitialFrame: webApiReadFrame(c, false) }),
          ...(c.beforeMainRead ? { beforeMainRead: c.beforeMainRead } : {}),
          sdkTarget: c.sdkTarget,
          ...(c.sdkTarget
            ? {
                resolveTarget: (target) => {
                  if (String(target.id).toLowerCase() !== String(c.sdkTarget.id).toLowerCase()) return target.id;
                  if (!isDeepStrictEqual(target.keyAttributes ?? {}, c.sdkTarget.keyAttributes ?? {}))
                    throw new DataError(
                      'Changing an alternate-key Retrieve binding requires a qualified SDK adapter.',
                      501,
                      'LocalPluginQueryUnsupported',
                    );
                  return id;
                },
              }
            : {}),
          preserveProperties: parseExpand(params.get('$expand')).map((item) => item.navigation),
          sdkRelatedEntities: expandRelatedEntities(mapping, params),
          project: (_row, key, columns) => {
            const selected = new URLSearchParams(params);
            if (columns?.allColumns) selected.delete('$select');
            else if (columns?.columns)
              selected.set('$select', withIdSelect(columns.columns.join(','), mapping.idColumn));
            return store.queryCore(mapping.logicalName, selected, c.identity, undefined, { ...options, id: key })
              .value[0];
          },
        })
      : store.queryCore(mapping.logicalName, params, c.identity, undefined, options).value[0];
    if (!projected) throw notFoundRecord(mapping.logicalName, id);
    const formatted = formatRow(c, mapping, projected, {
      etag: true,
      expand: parseExpand(params.get('$expand')),
      allColumns,
      single: true,
    });
    return {
      '@odata.context': contextFor(c, `${suffixFor(c, mapping)}/$entity`),
      ...keepAnnotations(formatted, c.include),
    };
  }

  const collectionBase = (c, mapping) => `${c.origin}/api/data/${c.version}/${mapping.entitySet}`;
  const tracking = (c) => c.prefer.trackChanges || c.url.searchParams.has('$deltatoken');

  // The changes after a $deltatoken's revision; the token is parsed by the change log and never inspected here.
  async function deltaChanges(c, mapping) {
    const token = changes.parse(c.url.searchParams.get('$deltatoken'));
    if (!token) throw invalid('The $deltatoken is not valid.', '0x80060888');
    return changes.since(mapping.logicalName, token.revision);
  }

  // Delta read: rows changed after the token's revision, then one $deletedEntity entry per deleted row, and a fresh delta link.
  async function deltaPage(c, mapping) {
    // Minted before the read: a commit that lands during it shows up in the next delta, not lost between the two.
    const next = changes.token();
    const { changed, deleted } = await deltaChanges(c, mapping);
    const params = collectionParams(c, mapping);
    const options = secured(c, { ids: changed });
    const rows = changed.length ? store.query(mapping.logicalName, params, c.identity, undefined, options).value : [];
    const body = addMetadataVersion(c, { '@odata.context': contextFor(c, `${suffixFor(c, mapping)}/$delta`) });
    body.value = [
      ...rows.map((row) => keepAnnotations(formatRow(c, mapping, row, { etag: true, expand: [] }), c.include)),
      ...deleted.map((id) => ({
        '@odata.context': contextFor(c, `${mapping.entitySet}/$deletedEntity`),
        id,
        reason: 'deleted',
      })),
    ];
    body['@odata.deltaLink'] = deltaLinkOf(c, collectionBase(c, mapping), next);
    // A delta is one page, so maxpagesize is not applied and not echoed.
    const applied = preferenceApplied(c.prefer, { tracked: true });
    return { status: 200, headers: applied ? { 'Preference-Applied': applied } : {}, body };
  }

  // Column-level security (api.fieldSecurity). A column the caller cannot read is nulled in the store's query context
  // (rowsOptionsOf), so every $filter, $orderby, $apply step, lambda and $expand option evaluates it as null: a right and a
  // wrong guess answer alike. How native evaluates such a filter is undocumented; this is a guess.
  // A readable secured column with a masking rule the read does not unmask (a collection read: UnMaskedData with
  // CanReadUnmasked All Records unmasks) is never a filter, order or aggregate operand at any path depth:
  // 0x80041155 CannotFilterOnMaskedAttribute. A hidden column (validForRead false, or an administrator-only column for another
  // caller) answers its own refusal. One rule: api.fieldSecurity.maskedFor, with the unknown-property refusal for validForRead false.
  const security = () => fieldSecurity?.();
  // The table and column a property path ends on, through its navigation segments (lambda paths come qualified from the root).
  const columnOf = (logical, segments) => {
    let mapping = store.resolveMapping(logical);
    for (const segment of segments.slice(0, -1)) {
      const rel = navigationOf(mapping, segment);
      if (!rel) return null;
      mapping = store.resolveMapping(rel.entity);
    }
    return { logical: mapping.logicalName, column: String(segments.at(-1) ?? '').replace(/^_(.+)_value$/, '$1') };
  };
  // The refusal a path's column answers for this caller, or null when it may be used: a validForRead false column answers the
  // unknown-property refusal (as $filter always has), any other hidden or masked column answers 0x80041155 (api.fieldSecurity.maskedFor).
  const operandRefusalOf = (c, logical, segments) => {
    const target = columnOf(logical, segments);
    if (!target) return null;
    if (unreadableColumn(target.logical, target.column)) return unknownPropertyError(target.logical, target.column);
    const view = { unmask: c.unmasked === true, single: false };
    return security()?.maskedFor?.(c.user, target.logical, target.column, view) ? maskedOperand() : null;
  };
  // Only filtering is documented; an order on a masked column is refused the same way (it is the same oracle).
  const assertUnmasked = (c, logical, paths) => {
    const refusal = paths.map((path) => operandRefusalOf(c, logical, path)).find(Boolean);
    if (refusal) throw refusal;
  };
  const orderPaths = (orderby) =>
    orderby ? splitTopLevel(orderby).map((item) => item.trim().split(/\s+/)[0].split('/')) : [];
  const aliasesOf = (params) => Object.fromEntries([...params].filter(([name]) => name.startsWith('@')));
  // A query's $filter and $orderby on mapping, then each $expand option on its target table, at every depth.
  function assertUnmaskedQuery(c, mapping, { filter, orderby, expand = [] }, aliases) {
    if (filter)
      assertUnmasked(
        c,
        mapping.logicalName,
        expressionPaths(
          parseODataExpression(filter, { dialect: 'dataverse', aliases, rejectNotOnQueryFunctions: true }),
        ),
      );
    assertUnmasked(c, mapping.logicalName, orderPaths(orderby));
    for (const item of expand) {
      const rel = readNavigation(c, mapping, item.navigation);
      if (rel) assertUnmaskedQuery(c, store.resolveMapping(rel.entity), item, aliases);
    }
  }
  // $apply: a filter step on a masked path is refused; every groupby and aggregate path is resolved to its table and column
  // and checked by assertAggregate (hidden 403, masked 400).
  function assertApply(c, mapping, params, parsed) {
    if (!security()) return;
    const logical = mapping.logicalName;
    const steps = parsed ?? parseApply(params.get('$apply'), { dialect: 'dataverse', aliases: aliasesOf(params) });
    const reads = steps.flatMap((step) => [
      ...(step.properties ?? []).map((path) => ({ path, method: 'groupby' })),
      ...(step.aggregates ?? []).filter((item) => item.path).map((item) => ({ path: item.path, method: item.method })),
    ]);
    security().assertAggregate(
      c,
      mapping,
      reads.flatMap(({ path, method }) => {
        const target = columnOf(logical, path);
        return target ? [{ ...target, method }] : [];
      }),
    );
    for (const step of steps) if (step.kind === 'filter') assertUnmasked(c, logical, expressionPaths(step.ast));
  }
  // The entity and link-entity elements of a FetchXML document, each with the attributes it reads ({ column, method }: the
  // aggregate, "groupby" or none) and the attribute names its conditions (attribute and valueof) and orders compare
  // (operands; a condition's entityname moves it to that alias's frame). all: the frame has <all-attributes/>. Read from the
  // same decoded document the engine runs (parseFetchXml), so character references and entities name the same column here.
  const fetchFlag = (value) => /^(?:true|1)$/i.test(String(value ?? '').trim());
  function visitFetchNode(node, frame, frames, named) {
    for (const child of node.children ?? []) visitFetchChild(child, frame, frames, named);
  }
  function visitFetchChild(child, frame, frames, named) {
    if (child.name === 'entity' || child.name === 'link-entity') {
      const next = { entity: child.attrs.name, alias: child.attrs.alias, attributes: [], operands: [], all: false };
      frames.push(next);
      visitFetchNode(child, next, frames, named);
      return;
    }
    if (child.name === 'all-attributes') {
      if (frame) frame.all = true;
      return;
    }
    if (child.name === 'attribute') {
      if (frame && child.attrs.name)
        frame.attributes.push({
          column: child.attrs.name,
          method: fetchFlag(child.attrs.groupby) ? 'groupby' : child.attrs.aggregate?.toLowerCase(),
        });
      return;
    }
    collectFetchOperands(child, frame, named);
    visitFetchNode(child, frame, frames, named);
  }
  function fetchFrames(xml) {
    const fetch = parseFetchXml(xml);
    const frames = [],
      named = [];
    visitFetchNode(fetch, null, frames, named);
    for (const { frame, entityname, attribute } of named) {
      const owner = entityname
        ? (frames.find((item) => item.alias === entityname) ?? frames.find((item) => item.entity === entityname))
        : frame;
      owner?.operands.push(attribute);
    }
    return {
      aggregate: fetchFlag(fetch.attrs.aggregate),
      distinct: fetchFlag(fetch.attrs.distinct),
      frames: frames.filter((frame) => frame.entity),
    };
  }
  // all-attributes names the columns a read can return.
  const readableColumns = (logical) =>
    Object.entries(readFieldsOf(logical))
      .filter(([, field]) => !unreadableField(field))
      .map(([name]) => name);
  // A FetchXML document's column-security operand rule, for the Web API and SDK reads alike. Aggregates read raw columns: a
  // hidden secured one is refused (403) and a masked one too (400 0x80041155), on the root or any link-entity, as $apply is.
  // A condition or order on a masked column is refused, as $filter and $orderby are, and so is distinct="true" over one (it
  // groups on the clear value, the same equality oracle as groupby). Hidden columns in conditions and orders read null.
  function assertFetchOperands(c, xml) {
    if (!security()) return;
    const { aggregate, distinct, frames } = fetchFrames(xml);
    for (const frame of frames) {
      const target = store.resolveMapping(frame.entity);
      if (aggregate)
        security().assertAggregate(
          c,
          target,
          frame.attributes.map((item) => ({ logical: target.logicalName, ...item })),
        );
      else if (distinct)
        assertUnmasked(
          c,
          target.logicalName,
          (frame.all ? readableColumns(target.logicalName) : frame.attributes.map((item) => item.column)).map(
            (name) => [name],
          ),
        );
      assertUnmasked(
        c,
        target.logicalName,
        frame.operands.map((name) => [name]),
      );
    }
  }
  /**
   * SDK reads (local organization service): the Web API column-security rules for a FetchXML text or OData params read
   * outside the handlers. Throws for a masked operand (400 0x80041155) or a hidden aggregate (403); returns the store
   * options that null the columns the caller cannot read ({ backendRowsMask } or {}).
   */
  function secureInternal(c, logical, { fetchXml = null, params = null, unmask = false } = {}) {
    const fs = security();
    if (!fs) return {};
    const context = { ...internalContext(c), unmasked: unmask === true };
    if (fetchXml != null) assertFetchOperands(context, fetchXml);
    else {
      const p = new URLSearchParams(
        params instanceof URLSearchParams
          ? params
          : Object.entries(params ?? {})
              .filter(([, value]) => value != null)
              .map(([key, value]) => [key, String(value)]),
      );
      const mapping = store.resolveMapping(logical);
      assertUnmaskedQuery(
        context,
        mapping,
        { filter: p.get('$filter'), orderby: p.get('$orderby'), expand: parseExpand(p.get('$expand')) },
        aliasesOf(p),
      );
      if (p.has('$apply')) assertApply(context, mapping, p);
    }
    return context.user && fs.rowMask ? { backendRowsMask: (name) => fs.rowMask(context.user, name) } : {};
  }
  // Formatted FetchXML row: hidden secured columns are nulled on the root and on each link-entity under its alias prefix.
  // An attribute given its own alias keeps that key, which the prefix does not reach, so it is nulled by key.
  function maskFetched(c, mapping, row, info) {
    const fs = security();
    if (!fs) return row;
    // A FetchXML result is a multiple-record read: masking rules apply unless UnMaskedData and CanReadUnmasked All Records.
    const view = { unmask: c.unmasked === true, single: false };
    let out = fs.mask(c.user, mapping.logicalName, row, { view });
    for (const [alias, logical] of Object.entries(info.aliases ?? {}))
      out = fs.mask(c.user, logical, out, { prefix: `${alias}.`, view });
    for (const column of info.columns ?? []) {
      if (!column.aliased || column.aggregate != null || out[column.key] == null) continue;
      const value = fs.maskValue(c.user, column.entity, column.attribute, out[column.key], view);
      if (value === out[column.key]) continue;
      out[column.key] = value;
      for (const key of Object.keys(out)) if (key.startsWith(`${column.key}@`)) delete out[key];
    }
    return out;
  }

  function orderCookieColumn(c, mapping, column) {
    if (!c.dataverseHttpReader || c.portal) return column;
    const field = readDefinition(mapping, column.name);
    const kind = fieldKind(field);
    if (kind === 'datetime') {
      const time = (value) => {
        if (value == null) return null;
        if (isDateOnlyField(field) && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value + 'T00:00:00';
        return value.replace(/Z$/, '+00:00');
      };
      return { ...column, first: time(column.first), last: time(column.last) };
    }
    if (kind !== 'choice' && kind !== 'boolean') return column;
    const label = (value) => (value == null ? null : formattedValue(value, field, store.state.settings));
    const first = label(column.first),
      last = label(column.last);
    if (first === undefined || last === undefined) return column;
    return { name: column.name + 'name', first, last };
  }

  // Collection page with Dataverse paging: maxpagesize (cap 5000) or the default page; $skiptoken names the next page.
  function collectionNextLink(c, mapping, result, { rows, offset, pageSize, tracked, delta, nextBase }) {
    if (result.paging?.moreRecords) {
      const idColumn = mapping.idColumn;
      const cookie = encodeSkipToken({
        pageNumber: offset / pageSize + 2,
        lastId: rows.at(-1)[idColumn],
        firstId: rows[0][idColumn],
        idColumn,
        // A secured column's values never travel in the cookie (they may be hidden or masked for the caller); such a
        // page resumes after the cursor row by id instead.
        orderColumns: (result.paging.order ?? [])
          .filter((column) => !isSecuredField(readDefinition(mapping, column.name.replace(/^_(.+)_value$/, '$1'))))
          .map((column) => orderCookieColumn(c, mapping, column)),
      });
      // An extra attribute on the cookie carries the delta token; decodeSkipToken reads the paging attributes around it.
      const token = tracked ? cookie.replace(' />', ` deltatoken="${delta}" />`) : cookie;
      const base = nextBase ?? collectionBase(c, mapping);
      return { '@odata.nextLink': nextLinkOf(c, base, token) };
    }
    if (tracked) return { '@odata.deltaLink': deltaLinkOf(c, collectionBase(c, mapping), delta) };
    return {};
  }
  /* NOSONAR */ function collectionPage(c, mapping, { ids = null, nextBase = null, tracked = false }) {
    assertCollectionOptions(c);
    const { url, prefer } = c;
    const pageCap = isElastic(mapping) ? 500 : PAGE_CAP;
    const pageSize = Math.min(prefer.maxPageSize ?? pageCap, pageCap);
    const offset = pageOffset(url, pageSize);
    // Tracked paging: the token minted on the first page travels in the $skiptoken, so the delta link starts there.
    const delta = tracked ? (carriedDelta(url) ?? changes.token()) : null;
    const params = collectionParams(c, mapping);
    // A tracked page without $orderby answers in row-version (creation/update) order.
    // The sort is internal: links and context are built from the caller's url, so the order is not echoed.
    if (tracked && !params.has('$orderby')) params.set('$orderby', 'versionnumber asc');
    // The cookie's last order-column values and row id let the store resume after that tuple instead of re-counting the
    // offset (key-set paging), so a cursor row deleted or updated out of the filter since skips nothing.
    // Only this function's own cookies name the last row of the page in this order; an expansion's nested cookie
    // (pageExpansions, which carries countOfRecords) keeps the offset.
    const cookie = offset > 0 ? decodeSkipToken(url.searchParams.get('$skiptoken')) : null;
    const after =
      cookie && cookie.countOfRecords === undefined ? { id: cookie.lastId, values: cookie.orderValues ?? {} } : null;
    // A parent-scoped expansion cookie resumes the related set after the last child.
    // The $top on this continuation limits the new page, not the combined result.
    const relatedTop = c.navigation && cookie?.parentId && sameId(c.navigation.parent.id, cookie.parentId);
    const paging = {
      params,
      offset,
      pageSize,
      after,
      relatedTop,
      preferenceApplied: null,
      nextLink: () => null,
    };
    const readFrame = webApiReadFrame(c, true);
    const dataverseWebApi = Boolean(c.dataverseHttpReader) && !c.portal;
    const options = secured(c, {
      dataverseWebApi,
      includeOrderColumn:
        dataverseWebApi && url.searchParams.has('$orderby')
          ? (name) => {
              const field = readDefinition(mapping, name);
              return (
                !isSecuredField(field) &&
                ['string', 'integer', 'number', 'double', 'money', 'decimal', 'datetime', 'choice', 'boolean'].includes(
                  fieldKind(field),
                )
              );
            }
          : undefined,
      ...(ids ? { ids } : {}),
      readInitialFrame: readFrame,
      ...(readFrame ? { webApiFetchQuery: fetchPresentation(c, mapping) } : {}),
      ...(c.beforeMainRead ? { beforeMainRead: c.beforeMainRead } : {}),
    });
    // The filter resolves field definitions per row; they are derived once for the whole synchronous query.
    const result =
      ids?.length === 0
        ? emptyPage()
        : projectPage(() => store.query(mapping.logicalName, params, c.identity, paging, options));
    const rows = result.value;
    const total = result.paging?.totalCount ?? rows.length;
    const counted = url.searchParams.get('$count') === 'true';
    const body = { '@odata.context': contextFor(c, suffixFor(c, mapping)) };
    if (dataverseWebApi && c.route.kind === 'collection') httpCollectionActions(c, mapping, body);
    if (counted) body['@odata.count'] = Math.min(total, pageCap);
    if (c.include?.(RECORD_COUNT)) body[`@${RECORD_COUNT}`] = counted ? Math.min(total, pageCap) : -1;
    if (c.include?.(RECORD_LIMIT)) body[`@${RECORD_LIMIT}`] = counted ? total > pageCap : false;
    addMetadataVersion(c, body);
    const expand = parseExpand(url.searchParams.get('$expand'));
    // For a selected or ordered money column, the first row's stored currency determines whether
    // this page includes the implicit lookup. Clearing the amount can leave the lookup intact.
    const pageCurrency =
      dataverseWebApi &&
      rows.length > 0 &&
      (moneyNamed(c, mapping) ||
        result.paging?.order?.some(({ name }) => Object.hasOwn(rows[0], name) && isMoney(mapping, name))) &&
      currencyHeld(c, mapping, rows[0][mapping.idColumn]);
    // Intersect rows in a direct Web API collection do not advertise individual versions.
    const etag = !(dataverseWebApi && mapping.intersect && c.route.kind === 'collection');
    body.value = projectPage(() =>
      rows.map((row) =>
        keepAnnotations(formatRow(c, mapping, row, { etag, expand, allColumns: true, pageCurrency }), c.include),
      ),
    );
    Object.assign(body, collectionNextLink(c, mapping, result, { rows, offset, pageSize, tracked, delta, nextBase }));
    const paged = !params.has('$top') || Number(params.get('$top')) > pageSize;
    // The collection knows which page size actually applied. Echo the cap for oversized standard-table requests.
    const effective =
      pageCap === PAGE_CAP && prefer.maxPageSize > pageCap ? { ...prefer, maxPageSize: pageSize } : prefer;
    const applied = preferenceApplied(effective, { paged, tracked });
    return { status: 200, headers: applied ? { 'Preference-Applied': applied } : {}, body };
  }

  // An aggregate alias (a number with no field definition) gets a formatted value in the organization number format, as FetchXML aggregates do.
  function aggregateValues(mapping, row, formatted) {
    for (const [key, value] of Object.entries(row)) {
      if (typeof value !== 'number' || key.includes('@') || readDefinition(mapping, key)) continue;
      formatted[`${key}${FORMATTED}`] = formattedValue(
        value,
        { dataverseType: Number.isInteger(value) ? 'int' : 'decimal' },
        store.state.settings,
      );
    }
    return formatted;
  }

  function applyColumn(c, mapping, path) {
    let target = mapping;
    for (const segment of path.slice(0, -1)) {
      if (!navigationOf(target, segment)) throw unknownPropertyError(target.logicalName, segment);
      target = readableTarget(c, target, segment);
    }
    assertFilterableColumn(c, target, path.at(-1));
    return target;
  }

  // Dataverse translates a grouping path to a platform attribute before binding the order expression.
  function groupColumn(c, mapping, path) {
    const target = applyColumn(c, mapping, path);
    const attribute = path.at(-1);
    if (LOOKUP_VALUE.test(attribute))
      throw new DataError(
        `'${target.logicalName}' entity doesn't contain attribute with Name = '${attribute}' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).`,
        400,
        'InvalidFetchXml',
        { innerCode: '0x80041103', entity: target.logicalName, attribute },
      );
    return path.length > 1 ? `${target.logicalName}_${attribute}` : null;
  }

  // A root key retains its field name. A linked key occupies the target table's flattened output name.
  function linkedGroupKeys(c, mapping, step) {
    const columns = (step.properties ?? []).map((path) => ({ path, column: groupColumn(c, mapping, path) }));
    for (const { path } of step.aggregates) if (path) applyColumn(c, mapping, path);
    const linked = new Set();
    const paths = new Set();
    const aliases = new Set(step.aggregates.map((item) => item.alias));
    for (const { path, column } of columns) {
      const key = column ?? path[0];
      const name = path.join('/');
      if (paths.has(name)) {
        if (column) throw invalid('An unexpected error occurred.', '0x80040216');
        continue;
      }
      paths.add(name);
      if (aliases.has(key)) throw invalid(`${key} is not a unique alias`, '0x80041130');
      aliases.add(key);
      if (column) linked.add(column);
    }
    return linked;
  }

  function assertApplyOrder(mapping, step, order) {
    // Parse related paths here so a linked group key gets the aggregate-order fault too.
    for (const { path } of parseOrderBy(order, { dialect: 'extended', nativeSyntax: true })) {
      const name = path.join('/');
      if (step.aggregates.some((item) => item.alias === name))
        throw new DataError(
          'The query node SingleValueOpenPropertyAccess is not supported',
          501,
          'UnsupportedQueryFunction',
        );
      if (step.properties?.some((key) => key.join('/') === name))
        throw invalid('An alias is required for an order clause for an aggregate Query.', '0x80041134');
      if (step.kind === 'groupby' && !hasProperty(mapping, path[0]))
        throw invalid(
          `$apply/groupby grouping expression '${name}' must evaluate to a property access value.`,
          '0x80060888',
        );
    }
  }

  function applyPage(c, mapping) {
    const params = new URLSearchParams(c.url.searchParams);
    const steps =
      c.dataverseHttpReader && !c.portal ? parseApply(params.get('$apply'), { aliases: aliasesOf(params) }) : undefined;
    const grouped = steps?.find((step) => step.kind !== 'filter');
    // Check field access before binding grouped columns or resolving order aliases.
    if (grouped) assertApply(c, mapping, params, steps);
    const linked = grouped ? linkedGroupKeys(c, mapping, grouped) : new Set();
    if (grouped) {
      assertApplyOrder(mapping, grouped, params.get('$orderby'));
    }
    assertQueryMembers(c, mapping, params);
    if (!grouped) assertApply(c, mapping, params, steps);
    params.delete('tag');
    const result = store.query(mapping.logicalName, params, c.identity, undefined, secured(c));
    const value = result.value.map((row) => {
      const formatted = formatRow(c, mapping, row, {
        etag: false,
        grouped: grouped?.kind === 'groupby',
        aggregated: Boolean(grouped),
      });
      const output = keepAnnotations(aggregateValues(mapping, row, formatted), c.include);
      // Linked group keys follow the root aggregates. Move their annotations with the projected value.
      if (!linked.size) return output;
      const rank = ([key]) => Number(linked.has(key.split('@')[0]));
      return Object.fromEntries(Object.entries(output).sort((a, b) => rank(a) - rank(b)));
    });
    const body = {
      '@odata.context': contextFor(c, mapping.entitySet),
      ...(result['@odata.count'] !== undefined ? { '@odata.count': result['@odata.count'] } : {}),
    };
    return { status: 200, body: { ...addMetadataVersion(c, body), value } };
  }

  function fetchXmlPage(c, mapping, xml, { order = 'sorted' } = {}) {
    return projectPage(() => fetchXmlProjectedPage(c, mapping, xml, { order }));
  }

  function validateFetchXmlRequest(c, mapping, xml) {
    if (isElastic(mapping) && /<link-entity\b/i.test(xml))
      throw invalid('Link entities are not supported', '0x80048d0b');
    const logical = mapping.logicalName;
    // Well-formedness first: malformed XML answers before any entity is read.
    try {
      parseXmlDocument(xml);
    } catch (cause) {
      if (cause.code === 'InvalidRequest') throw invalid('Invalid XML.', '0x80040201');
      throw cause;
    }
    const root = /<entity\b[^>]*?\bname\s*=\s*["']([^"']+)["']/i.exec(xml)?.[1];
    if (root == null) throw invalid('Entity Name was not specified in FetchXml String.', '0x80041102');
    if (root !== logical) {
      throw invalid(
        `The entity set name '${mapping.entitySet}' does not match the FetchXml entity '${root}'.`,
        '0x80060888',
      );
    }
    // Every link-entity table is read-authorized up front, so an empty linked table still answers 403; rows are trimmed by rowsFilterOf.
    for (const [, linked] of xml.matchAll(/<link-entity\b[^>]*?\bname\s*=\s*["']([^"']+)["']/gi)) {
      authorize(c, linked, 'read', store.resolveMapping(linked));
    }
    assertFetchOperands(c, xml);
  }
  // HTTP FetchXML includes requested totals even without returntotalrecordcount. An uncounted result reports -1.
  function addFetchCountAnnotations(c, body, xml, fetched, service) {
    // returntotalrecordcount="true" answers the count (capped like $count) and, when included, the total and its limit flag.
    const counted =
      /<fetch\b[^>]*?\breturntotalrecordcount\s*=\s*["']true["']/i.test(xml) && fetched.total_record_count >= 0;
    if (counted) body['@odata.count'] = Math.min(fetched.total_record_count, PAGE_CAP);
    const includeTotals = counted || service || (c.dataverseHttpReader && !c.portal);
    if (includeTotals && c.include?.(RECORD_COUNT))
      body[`@${RECORD_COUNT}`] = counted ? fetched.total_record_count : -1;
    if (includeTotals && c.include?.(RECORD_LIMIT))
      body[`@${RECORD_LIMIT}`] = counted && Boolean(fetched.total_record_count_limit_exceeded);
    addMetadataVersion(c, body);
  }
  // An implicit sort can reveal the order of an unselected field. Permit
  // only a declared, unsecured primary name visible to this caller.
  function allowAggregateNameOrder(c, mapping, name) {
    const logical = mapping.logicalName;
    const field = readDefinition(mapping, name);
    const fs = security();
    const declarations = [
      field,
      mapping.fields?.[name],
      mapping.fieldMetadata?.[name],
      declaredFields(logical, true)?.[name],
    ];
    return (
      (name === mapping.nameColumn || field?.isPrimaryName === true) &&
      fieldKind(field) === 'string' &&
      !declarations.some(hiddenAggregateField) &&
      !store.computedColumns(logical)?.has(name) &&
      fs?.canRead?.(c.user, logical, name) === true &&
      fs.maskedFor?.(c.user, logical, name) === false
    );
  }

  function fetchXmlProjectedPage(c, mapping, xml, { order = 'sorted' } = {}) {
    validateFetchXmlRequest(c, mapping, xml);
    const fetched = store.fetchXml(xml, c.identity, {
      metadata: readFieldsOf,
      dataverseWebApi: Boolean(c.dataverseHttpReader) && !c.portal,
      allowAggregateNameOrder: (name) => allowAggregateNameOrder(c, mapping, name),
      ...rowsOptionsOf(c),
    });
    const info = fetched.columns;
    assertFetchProjection(c, info);
    const columns = fetchXmlColumns(mapping, info);
    const simple = !info.aggregate && !info.columns?.some((col) => col.aliased || col.alias != null);
    const rows = fetched.entities.map((row) => {
      const formatted = withoutNulls(
        keepAnnotations(
          shapeManagedProperties(
            mapping,
            shapeMoney(mapping, maskFetched(c, mapping, c.formatter.formatFetchRow(row, info), info)),
          ),
          c.include,
        ),
      );
      return simple ? orderHttpRow(c, mapping, formatted) : formatted;
    });
    // Direct HTTP lists populated columns of the first projected row in attribute order, then its omitted nulls.
    // Saved queries keep their declared order. Other callers retain the sorted projection.
    let ordered = columns;
    if (order !== 'attribute') {
      if (simple && c.dataverseHttpReader && !c.portal) {
        const present = (name) => Object.hasOwn(rows[0], name) || Object.hasOwn(rows[0], `_${name}_value`);
        ordered = rows.length ? [...columns.filter(present), ...columns.filter((name) => !present(name))] : [];
      } else ordered = [...columns].sort(/* NOSONAR: preserve default string coercion */);
    }
    // A table whose RetrieveMultiple a platform service answers (mapping.serviceCollectionAnswer) answers FetchXML as a
    // collection: no column list in the context and the total record count annotations -1 and false (hosted session
    // F7, dv-reads documents-fetch-plain, sharepointdocument).
    const service = mapping.serviceCollectionAnswer === true;
    const listed = ordered.length && !service ? `(${ordered.join(',')})` : '';
    const body = { '@odata.context': contextFor(c, `${mapping.entitySet}${listed}`) };
    addFetchCountAnnotations(c, body, xml, fetched, service);
    addFetchLinkAnnotations(c, body, info);
    body.value = rows;
    addFetchPagingAnnotations(c, body, fetched, info);
    // Only a FetchXML with a link-entity answers its JSON type with charset=utf-8.
    const headers = {};
    if (/<link-entity\b/i.test(xml))
      headers['Content-Type'] = 'application/json; odata.metadata=minimal; charset=utf-8';
    if (c.prefer.annotations) headers['Preference-Applied'] = preferenceApplied({ annotations: c.prefer.annotations });
    return {
      status: 200,
      headers: Object.keys(headers).length ? headers : undefined,
      body,
      fetchColumns: info, // the Organization Service types linked, aliased and aggregate columns with them
    };
  }

  // A tracked table: enabled in its metadata (when the metadata says), and read at organization level, since the delta
  // includes the ids of deleted rows. Anything less answers the privilege error Dataverse gives for a limited reader.
  function assertTableTracking(c, mapping, readFilter) {
    const logical = mapping.logicalName;
    if (trackingFlag(logical, mapping) === false) {
      throw new DataError(`Entity ${logical} isn't enabled for change tracking.`, 400, 'InvalidRequest', {
        innerCode: '0x80072491',
      });
    }
    if (readFilter !== null) {
      // The caller's own role and privilege counts, as the security module states them for any other refused read.
      throw privilegeDeniedError(c.user, privilegeName('read', principals.privilegeNoun(logical)), logical, {
        roleCount: principals.roles?.(c.user)?.length ?? 0,
        privilegeCount: principals.privileges?.(c.user)?.size ?? 0,
        objectTypeCode: objectTypeCode(logical),
      });
    }
  }

  // Change tracking answers only a plain collection (or a delta of one): no FetchXml, no $apply, and the query options it refuses.
  function assertTracking(c, mapping, readFilter) {
    for (const name of ['fetchXml', 'fetchxml', '$apply']) {
      if (c.url.searchParams.has(name))
        throw invalid(`The "${name}" query parameter isn't supported when Change Tracking is enabled.`, '0x80060888');
    }
    assertTableTracking(c, mapping, readFilter);
    assertTrackable(c);
  }

  async function collection(c) {
    const { mapping, url } = c;
    if (isElastic(mapping) && url.searchParams.has('$expand'))
      throw invalid('Link entities are not supported', '0x80048d0b');
    deferReadRefusal(c, mapping, 'retrievemultiple');
    // A deferred refusal answers at the main read; the row filter of a caller without the privilege has no depth yet.
    const readFilter = c.beforeMainRead ? null : filterOf(c, mapping);
    await source(c, mapping, { single: false, id: null });
    const answer = await firstAnswer('query', c, mapping);
    if (answer !== undefined)
      return answer.fetchXml != null
        ? fetchXmlPage(c, mapping, answer.fetchXml, { order: answer.columnOrder })
        : answer;
    assertPredefinedAnswered(url);
    assertStandardRead(c, 'RetrieveMultiple');
    if (tracking(c)) {
      assertTracking(c, mapping, readFilter);
      if (url.searchParams.has('$deltatoken')) return deltaPage(c, mapping);
    }
    const xml = url.searchParams.get('fetchXml') ?? url.searchParams.get('fetchxml');
    if (xml != null) return fetchXmlPage(c, mapping, xml);
    if (url.searchParams.has('$apply')) return applyPage(c, mapping);
    return collectionPage(c, mapping, { tracked: tracking(c) });
  }

  async function countRecords(c) {
    const { mapping, url } = c;
    authorize(c, mapping.logicalName, 'read', mapping);
    await source(c, mapping, { single: false, id: null });
    // A table whose count the platform answers itself (sharepoint-document-table.mjs).
    const counted = await firstAnswer('count', c, mapping);
    if (counted !== undefined) return counted;
    if (url.searchParams.has('$deltatoken')) {
      assertTableTracking(c, mapping, filterOf(c, mapping));
      const { changed, deleted } = await deltaChanges(c, mapping);
      return { status: 200, body: String(changed.length + deleted.length) };
    }
    assertCountFilter(url);
    const params = new URLSearchParams();
    if (url.searchParams.has('$filter')) params.set('$filter', url.searchParams.get('$filter'));
    params.set('$select', mapping.idColumn);
    assertQueryMembers(c, mapping, params);
    const result = store.query(mapping.logicalName, params, c.identity, undefined, secured(c));
    return { status: 200, body: String(Math.min(result.value.length, isElastic(mapping) ? 500 : PAGE_CAP)) };
  }

  async function getEntity(c) {
    const { mapping } = c;
    await sourceKey(c, mapping);
    assertStandardRead(c, 'Retrieve');
    return projectPage(() => getEntityResult(c));
  }

  function getEntityResult(c) {
    const { mapping } = c;
    const key = lookupKey(c, mapping, c.route.key);
    if (!key.row && !key.id) throw notFoundRecord(mapping.logicalName, key.text);
    if (
      !key.row &&
      (!store.pluginPipeline ||
        !store.pluginPipelineActive({
          entity: mapping.logicalName,
          operation: 'retrieve',
          bypassCustomPlugins: c.bypassCustomPlugins === true,
          bypassStepIds: c.bypassStepIds,
        }))
    )
      throw notFoundRecord(mapping.logicalName, key.text);
    deferReadRefusal(c, mapping, 'retrieve', key.row);
    const body = entityBody(c, mapping, key.row?.[mapping.idColumn] ?? key.id, entityParams(c, mapping), {
      allColumns: true,
    });
    const etag = body['@odata.etag'];
    const match = c.headers['if-none-match'];
    if (match === '*')
      throw invalid("The specified If-None-Match condition isn't valid for a GET request.", '0x80060888');
    const required = c.headers['if-match'];
    if (etag && required && required !== '*' && !required.split(',').some((item) => item.trim() === etag))
      throw new DataError(
        "The requested record doesn't match a specified If-Match version.",
        412,
        'PreconditionFailed',
        {
          innerCode: '0x80060888',
          httpStatus: 412,
        },
      );
    if (
      etag &&
      match &&
      !c.url.searchParams.has('$expand') &&
      c.include == null &&
      String(match)
        .split(',')
        .map((item) => item.trim())
        .includes(etag)
    ) {
      // The 304 is an empty text/html answer with no ETag and no OData-Version.
      return { status: 304, headers: { 'Content-Type': 'text/html; charset=utf-8' } };
    }
    // A record read asked for XML or text still answers JSON, streaming.
    const asOther = /application\/xml|text\/plain/i.test(String(c.headers.accept ?? ''));
    return {
      status: 200,
      headers: {
        ...etagOf(body),
        ...appliedHeader(c.prefer),
        ...(asOther ? { 'Content-Type': JSON_STREAMING_CONTENT_TYPE } : {}),
      },
      body,
    };
  }

  // Payload as the store receives it: plain columns and nav@odata.bind, every other annotation dropped.
  // Ignore system stamps including null audit navigations. assertPayload rejects plain lookup values.
  // overriddencreatedon is taken by createPayload only.
  function payload(mapping, body, update = false) {
    const data = {};
    for (const [key, value] of Object.entries(body)) {
      if (key === OVERRIDDEN || ignoredSystem(key, value)) continue;
      if (update && value === null && navigationOf(mapping, key)?.many === false && !Object.hasOwn(body, key + BIND)) {
        data[key + BIND] = null;
        continue;
      }
      if (!key.includes('@') || key.endsWith(BIND)) data[key] = value;
    }
    assertPayload(mapping, data, update);
    return data;
  }

  // A declared import timestamp sets createdon and records the import time in overriddencreatedon.
  // Lightweight mappings without an import column keep their original timestamp convention.
  function createPayload(mapping, body, upsert = false) {
    const data = payload(mapping, body);
    // A POST ignores an empty single-valued bind. A PATCH rejects it even when the upsert would create the row.
    for (const key of Object.keys(data))
      if (!upsert && data[key] === '' && key.endsWith(BIND) && !navigationOf(mapping, key.slice(0, -BIND.length))?.many)
        delete data[key];
    const value = body[OVERRIDDEN];
    if (value == null) return data;
    const date = new Date(value);
    if (Number.isNaN(date.getTime()))
      throw invalid(`The value '${value}' is not a valid date-time for ${OVERRIDDEN}.`, '0x80040203');
    data.createdon = date.toISOString();
    const fields = metadata?.recordFields?.(mapping.logicalName);
    if (!fields?.[OVERRIDDEN]) {
      data[OVERRIDDEN] = data.createdon;
      return data;
    }
    const now = stampMs(store, store.clock);
    if (date.getTime() > now) throw invalid('System date cannot be set to a date in the future', '0x80040239');
    const imported = isoUtc(now);
    data[OVERRIDDEN] = imported;
    data.modifiedon = imported;
    if (fields.timezoneruleversionnumber && data.timezoneruleversionnumber == null) data.timezoneruleversionnumber = 4;
    return data;
  }

  // Deep insert: each nested child is a create of its own table, so it needs create and append on the child and appendto
  // on the parent (a refusal names the child table), then the same payload rules. Ownership is stamped per row by the store.

  /* NOSONAR: retain original await boundaries for concurrent operations */ async function deepPayload(
    c,
    mapping,
    data,
    earlier = new Set(),
  ) {
    const id = guidKey(data[mapping.idColumn]);
    if (id) earlier.add(`${mapping.logicalName}:${id}`);
    for (const key of Object.keys(data)) {
      const rel = navigationOf(mapping, key);
      const value = data[key];
      if (!rel || key.endsWith(BIND) || !value || typeof value !== 'object') continue;
      if (Object.hasOwn(value, 'id') && Object.hasOwn(value, 'logical_name')) continue;
      if (isElastic(mapping))
        throw invalid('Cannot create related entities. Create has to be called individually for each entity.');
      const target = store.resolveMapping(rel.entity);
      const children = [];
      for (const child of Array.isArray(value) ? value : [value]) {
        if (!child || typeof child !== 'object' || Array.isArray(child)) {
          children.push(child);
          continue;
        }
        authorize(c, target.logicalName, 'create', target);
        authorize(c, target.logicalName, 'append', target);
        authorize(c, mapping.logicalName, 'appendto', mapping);
        const input = bindsOf(c, target, createPayload(target, child), null, earlier);
        const childData = await deepPayload(c, target, input, earlier);
        derivedCreateColumns.set(childData, prepareCreateState(target, childData));
        await beforeWrite(c, target, { operation: 'create', data: childData, existing: null, deep: true });
        children.push(childData);
      }
      data[key] = Array.isArray(value) ? children : children[0];
    }
    return data;
  }

  // Resolve earlier payload IDs just before the nested create. A single-valued navigation runs before its container
  // is inserted. Its return lookup can name that exact row, without making pending rows visible to other requests.
  const deferredBinds = new WeakMap();
  function resolveChildBinds(c, mapping, data, rel, parent, row) {
    const keys = deferredBinds.get(data);
    if (!keys) return;
    const parentId = guidKey(row[parent.idColumn]);
    let referenced = false;
    const pendingParent = (target, id, field) => {
      if (rel.many !== false || target.logicalName !== parent.logicalName || !parentId || guidKey(id) !== parentId)
        return null;
      // Dataverse refuses a return through the same self-referencing lookup.
      if (mapping.logicalName === parent.logicalName && field === rel.from) return null;
      referenced = true;
      return row;
    };
    for (const key of keys) {
      const bound = bindOne(c, mapping, data, null, key, null, pendingParent);
      // The store already supplies this exact lookup from the collection relationship.
      if (
        rel.many !== false &&
        !rel.intersect &&
        bound &&
        bound.field === rel.to &&
        bound.entity === parent.logicalName &&
        bound.id === guidKey(row[rel.from])
      )
        delete data[key];
    }
    if (referenced)
      return {
        pendingParent,
        // A PreOperation step on the container can still change its owner or key.
        verify() {
          if (guidKey(row[parent.idColumn]) !== parentId) throw notFoundRecord(parent.logicalName, parentId);
          authorize(c, parent.logicalName, 'appendto', parent, row);
        },
      };
  }

  // Authorizes each bind (appendto on the bound row, assign for ownerid) and normalises it to /set(key).
  function bindOne(c, mapping, data, existing, key, earlier, pendingParent) {
    if (!key.endsWith(BIND)) return;
    const nav = key.slice(0, -BIND.length);
    if (nav === 'ownerid') {
      if (!isMember(mapping, nav)) throw undeclared(mapping.entitySet, nav);
      authorize(c, mapping.logicalName, 'assign', mapping, existing ?? undefined);
    }
    if (data[key] === null) return;
    const ref = bindReference(c, existing, data[key]);
    const target = mappingForSet(ref.set);
    const rel = navigationOf(mapping, nav);
    const row =
      rowOf(c, target, ref.id, isElastic(target) ? data[`${rel?.from ?? nav}pid`] : null) ??
      pendingParent?.(target, ref.id, rel?.from ?? nav);
    if (!row && isElastic(target) && !ref.id.includes('=') && data[`${rel?.from ?? nav}pid`] == null) {
      authorize(c, target.logicalName, 'appendto', target);
      data[key] = `/${ref.set}(${ref.id})`;
      return;
    }
    if (!row && uncheckedLookup(mapping.logicalName, rel?.from ?? nav, target.logicalName)) return;
    if (!row && earlier?.has(`${target.logicalName}:${guidKey(ref.id)}`) && !isElastic(target)) {
      const keys = deferredBinds.get(data) ?? [];
      keys.push(key);
      deferredBinds.set(data, keys);
      return;
    }
    if (!row) throw notFoundRecord(target.logicalName, ref.id);
    authorize(c, target.logicalName, 'appendto', target, row);
    data[key] = `/${ref.set}(${ref.id})`;
    // A mismatched navigation still goes through the store's lookup validation.
    if (!rel || (rel.many === false && rel.entity === target.logicalName))
      return { entity: target.logicalName, field: rel?.from ?? nav, id: guidKey(ref.id) };
  }
  function bindsOf(c, mapping, data, existing, earlier) {
    for (const key of Object.keys(data)) bindOne(c, mapping, data, existing, key, earlier);
    return data;
  }

  // Owner of a write as { id, logical_name }: the ownerid bind on a create, or the ownerid the store coerced from a bind on an update.
  // A plain ownerid never gets here: assertPayload refuses it, so no branch is needed for it.
  function ownerOf(data) {
    const bind = data[`ownerid${BIND}`];
    if (bind == null) return data.ownerid?.id ? { id: data.ownerid.id, logical_name: data.ownerid.logical_name } : null;
    const ref = refOf(bind);
    return { id: ref.id, logical_name: mappingForSet(ref.set).logicalName };
  }
  // Organization writes retain the rule version once a business date has been populated, including
  // TimeZoneIndependent dates. Audit timestamps do not establish this history. Seeded rows without
  // history are unchanged by reads; a later write can establish it from a currently populated date.
  function timeZoneOnWrite(mapping, input) {
    if (
      input.timezoneruleversionnumber != null ||
      isElastic(mapping) ||
      mapping.isVirtual ||
      mapping.tableType === 'Virtual'
    )
      return {};
    if (metadata?.recordFields && !metadata.recordFields(mapping.logicalName)?.timezoneruleversionnumber) return {};
    const fields = store.fieldDefinitions(mapping.logicalName, fieldsOf);
    return Object.entries(fields).some(
      ([name, definition]) =>
        !['createdon', 'modifiedon', OVERRIDDEN].includes(name) &&
        fieldKind(definition) === 'datetime' &&
        input[name] != null,
    )
      ? { timezoneruleversionnumber: 4 }
      : {};
  }
  // Audit and ownership columns are written by the store after coercion, whether or not the mapping declares them.
  // The store calls this per row it writes, so a deep-inserted child gets the columns of its own table.
  // A created or updated row takes the next org-wide row version (state.rowVersion, persisted): its versionnumber, and the ETag W/"<versionnumber>".
  // Without a user (createInternal when the organization has no SYSTEM user) no audit or ownership columns are written.
  // A portal write (internal entries, c.portal) is made by the site's application user: its observed name, as the store
  // stamps it on rows the portal creates (observed.portalApplicationUser), names createdby and modifiedby. Under enhanced
  // authorization the write runs as the visitor's mapped user (portal-authorization.mjs), whose name the columns keep.
  const portalUser = (c) =>
    c.portal && store.observed?.portalApplicationUser && !store.portalAuthorization?.principalId(c.identity)
      ? {
          id: store.observed.portalApplicationUserId ?? null,
          logical_name: 'systemuser',
          name: store.observed.portalApplicationUser,
        }
      : null;
  const systemColumns = (c, create) => (mapping, input) => ({
    ...(c.user
      ? principals.systemColumns({
          user: c.user,
          caller: c.onBehalfOf ?? c.caller,
          mapping,
          owner: ownerOf(input),
          create,
        })
      : {}),
    ...(portalUser(c) ? { ...(create ? { createdby: portalUser(c) } : {}), modifiedby: portalUser(c) } : {}),
    versionnumber: nextRowVersion(store),
    ...currencyOnWrite(mapping, input),
    ...timeZoneOnWrite(mapping, input),
    ...organizationOnCreate(mapping, create),
    ...(create ? componentDefaults(mapping.logicalName, input) : {}),
  });
  // An organization-owned row records its organization when created (native PreOperation Create Target: organizationid).
  function organizationOnCreate(mapping, create) {
    const organizationId = organizationRecord(store)?.organizationid;
    return create && organizationId && ownershipOf(mapping.logicalName, undefined, mapping) === 'org'
      ? { organizationid: { id: organizationId, logical_name: 'organization' } }
      : {};
  }
  // The main operation (after PreOperation, before the row is stored) runs the synchronous mainOperation hooks on the
  // final row: platform values derived from it, such as a person's composed full name (dataverse-person-name.mjs) and
  // the exchange rate and base amounts (dataverse-currency.mjs).
  const mainOperation =
    (c) =>
    (mapping, operation, row, previous, target, request = {}) => {
      stampPersonName(store, mapping, operation, row, target);
      runHooks('mainOperation', c, mapping, { operation, row, previous, target, ...request });
    };
  const derivedCreateColumns = new WeakMap();
  // A create's privilege refusal, raised after its PreValidation stage (privilegeRefusal).
  const createRefusals = new WeakMap();
  const createOptions = (c, extra = {}, data) =>
    writeOptions({
      ...extra,
      mainOperation: mainOperation(c),
      pluginAcceptLanguage: c.headers?.get?.('accept-language') ?? c.headers?.['accept-language'] ?? '',
      derivedCreateColumns: derivedCreateColumns.get(data),
      derivedChildColumns: (child) => derivedCreateColumns.get(child),
      resolveChildBinds: (mapping, child, rel, parent, row) => resolveChildBinds(c, mapping, child, rel, parent, row),
      afterPreValidation: phaseValidation(c, { ...extra, refusal: createRefusals.get(data) }),
      sdkResponseToken: extra.sdkResponseToken ?? c.sdkResponseToken,
      sdkCreateId: extra.sdkCreateId ?? c.sdkCreateId,
      dataverseHttpReader: c.dataverseHttpReader,
      systemColumns: systemColumns(c, true),
      bypassCustomPlugins: c.bypassCustomPlugins === true || extra.bypassCustomPlugins === true,
      bypassCustomAsync: c.bypassCustomAsync === true || extra.bypassCustomAsync === true,
      bypassStepIds: extra.bypassStepIds ?? c.bypassStepIds,
      systemParameters: extra.systemParameters ?? c.systemParameters,
      deferCommittedEvent: extra.deferCommittedEvent === true,
    });
  // An object extra.systemColumns (an internal writer's kept stamps, e.g. CalculateRollupField's modifiedon) lands over the stamps.
  const updateOptions = (c, extra = {}) => {
    const kept = extra.systemColumns && typeof extra.systemColumns === 'object' ? extra.systemColumns : null;
    const stamps = systemColumns(c, false);
    return writeOptions({
      partitionId: c.partitionId,
      ...extra,
      mainOperation: mainOperation(c),
      afterPreValidation: phaseValidation(c, extra),
      sdkResponseToken: extra.sdkResponseToken ?? c.sdkResponseToken,
      dataverseHttpReader: c.dataverseHttpReader,
      systemColumns: kept ? (mapping, input) => ({ ...stamps(mapping, input), ...kept }) : stamps,
      // An SDK request names its ConcurrencyBehavior (AlwaysOverwrite is 2); a Web API If-Match other than * is IfRowVersionMatches.
      pluginConcurrencyBehavior:
        extra.pluginConcurrencyBehavior ?? (extra.ifMatch != null && extra.ifMatch !== '*' ? 1 : 0),
      pluginAcceptLanguage: c.headers?.get?.('accept-language') ?? c.headers?.['accept-language'] ?? '',
      bypassCustomPlugins: c.bypassCustomPlugins === true || extra.bypassCustomPlugins === true,
      bypassCustomAsync: c.bypassCustomAsync === true || extra.bypassCustomAsync === true,
      bypassStepIds: extra.bypassStepIds ?? c.bypassStepIds,
      systemParameters: extra.systemParameters ?? c.systemParameters,
      deferCommittedEvent: extra.deferCommittedEvent === true,
    });
  };

  async function createData(c, mapping, body) {
    const data = createPayload(mapping, body, c.method === 'PATCH');
    const logical = mapping.logicalName;
    deferCreateRefusal(c, mapping, data);
    if (Object.keys(data).some((key) => key.endsWith(BIND))) authorize(c, logical, 'append', mapping);
    bindsOf(c, mapping, data, null);
    await deepPayload(c, mapping, data);
    derivedCreateColumns.set(data, prepareCreateState(mapping, data));
    await beforeWrite(c, mapping, { operation: 'create', data, existing: null });
    return data;
  }

  function prepareCreateState(mapping, data) {
    applyStateStatus(mapping, data, null);
    // A new row is active (statecode 0) with the default status of that state.
    const derived = {};
    if (!('statecode' in data) && hasStateColumns(mapping)) data.statecode = derived.statecode = 0;
    if (!('statuscode' in data) && hasStateColumns(mapping)) {
      const status = defaultStatus(mapping);
      if (status !== undefined) data.statuscode = derived.statuscode = status;
    }
    return derived;
  }

  // Prefer the state's declared default. A fixture can carry just the status reasons and their state numbers.
  function defaultStatus(mapping, state = 0) {
    const fromMapping = mapping.stateStatusDefaults?.[state];
    if (fromMapping !== undefined) return fromMapping;
    const definition = store.fieldDefinition(mapping.logicalName, 'statuscode', fieldsOf);
    return (
      (definition?.statuses ?? definition?.options ?? []).find((option) => Number(option?.state) === state)?.value ??
      (state === 0 ? 1 : undefined)
    );
  }

  function applyRequestedDefaultStatus(mapping, data, state) {
    if (Number(data.statuscode) === -1 || ('statecode' in data && data.statuscode == null)) {
      const status = defaultStatus(mapping, state);
      if (status !== undefined) data.statuscode = status;
    }
  }

  // A Dataverse state column is read-only on create unless its metadata says otherwise. A status-only null
  // clears the reason on update, whereas -1 or a change of state requests the default reason for that state.
  function applyStateStatus(mapping, data, existing) {
    if (!('statecode' in data || 'statuscode' in data) || isElastic(mapping)) return;
    const logical = mapping.logicalName;
    const stateField = store.fieldDefinition(logical, 'statecode', fieldsOf);
    if (stateField?.dataverseType !== 'state') return;
    // Malformed primitives must reach the HTTP reader even for a column the create operation ignores.
    if (data.statecode != null && !isStateNumber(data.statecode)) return;
    if (!existing && stateField.validForCreate !== true) delete data.statecode;
    if (data.statecode === null) throw invalid('Attribute: statecode cannot be set to NULL');
    const state = Number(data.statecode ?? existing?.statecode ?? 0);
    if (data.statuscode != null && !isStateNumber(data.statuscode)) return;
    if (!existing && data.statuscode == null) delete data.statuscode;
    applyRequestedDefaultStatus(mapping, data, state);
    if (data.statuscode == null) return;
    const message = statusReasonError(
      mapping,
      { [mapping.idColumn]: (existing ?? data)[mapping.idColumn], statecode: state, statuscode: data.statuscode },
      stateField,
      store.fieldDefinition(logical, 'statuscode', fieldsOf),
    );
    if (message) throw invalid(message, '0x80048408');
  }

  // Tables with a state and status pair: every table but an intersect table, whose solution metadata may omit the pair.
  function hasStateColumns(mapping) {
    if (isElastic(mapping)) return false;
    return (
      !mapping.intersect ||
      Boolean(
        mapping.stateStatusDefaults ||
        store.fieldDefinition(mapping.logicalName, 'statecode', fieldsOf) ||
        store.fieldDefinition(mapping.logicalName, 'statuscode', fieldsOf),
      )
    );
  }

  // addressed: the alternate key columns the URL names; an update drops body values for them (the server removes
  // the data that uses the same keys as the key attributes, so a key cannot change through the key that addresses it).
  async function updateData(c, mapping, body, existing, addressed = []) {
    const data = bindsOf(c, mapping, payload(mapping, body, true), existing);
    delete data[mapping.idColumn];
    for (const name of addressed) delete data[name];
    await beforeWrite(c, mapping, { operation: 'update', data, existing });
    // Transition handlers (e.g. canceling an async job) choose their own reason when the caller omitted it.
    applyStateStatus(mapping, data, existing);
    return data;
  }

  // A bare PATCH (Upsert) first asks whether the row exists: a RetrieveMultiple pipeline under the Upsert main operation
  // (native: a QueryExpression on the URL key with no columns and TopCount 2, Query/AppModuleId/IsAppModuleContext
  // inputs). The key lookup already decided create or update; the check only runs the registered read steps.
  function upsertExistenceCheck(c, mapping, key, body) {
    if (!store.pluginPipeline || isElastic(mapping)) return;
    const empty = '00000000-0000-0000-0000-000000000000';
    const keys = key.alternate ?? { [mapping.idColumn]: key.id };
    const literal = (value) =>
      typeof value === 'string' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
        ? `'${value.replaceAll("'", "''")}'`
        : String(value);
    const params = {
      $select: mapping.idColumn,
      $filter: Object.entries(keys)
        .map(([name, value]) => `${name} eq ${literal(value)}`)
        .join(' and '),
      $top: '2',
    };
    const sdkQuery = {
      ...odataToSdkQuery(mapping.logicalName, params, store),
      columnSet: { allColumns: false, columns: [] },
    };
    const submitted = payload(mapping, structuredClone(body), Boolean(key.row));
    for (const [name, value] of Object.entries(submitted))
      if (name.endsWith(BIND) && value !== null) {
        if (Array.isArray(value)) for (const reference of value) refOf(reference);
        else bindOne(c, mapping, submitted, key.row, name);
      }
    const input = store.normalizeRecord(mapping, submitted, {}, fieldsOf);
    // HTTP primitives must pass the HTTP reader before the existence pipeline
    // constructs an SDK Target. Invalid Double/choice inputs otherwise escape
    // as unsupported SDK values instead of the native payload validation fault.
    const validation = structuredClone(input);
    applyStateStatus(mapping, validation, key.row);
    store.coerceRecord(
      mapping,
      validation,
      writeOptions({ dataverseHttpReader: c.dataverseHttpReader, preValidationSourceOperation: 'upsert' }),
    );
    const target = recordToSdkEntity(store, mapping.logicalName, input, {
      allColumns: true,
      submitted: true,
      target: true,
    });
    target.id = key.alternate ? empty : key.id;
    if (key.alternate) target.keyAttributes = { ...key.alternate };
    store.query(mapping.logicalName, params, c.identity, null, {
      sdkQuery,
      bypassCustomPlugins: c.bypassCustomPlugins === true,
      bypassStepIds: c.bypassStepIds,
      readInitialFrame: {
        // The platform's own read: no IncludeAnnotations input (recorded native crud and upsert).
        internalRead: true,
        inputParameters: {
          $type: 'ParameterCollection',
          values: { AppModuleId: { $type: 'Guid', value: empty }, IsAppModuleContext: false },
        },
        delegatedSourceOperation: upsertSourceOperation({
          target,
          acceptLanguage: c.headers?.get?.('accept-language') ?? c.headers?.['accept-language'] ?? '',
          tag: store.pluginSdkTag,
          identity: c.identity,
        }),
      },
    });
  }

  // Upsert semantics per If-Match / If-None-Match; runs inside the caller's transaction and returns { created, id }.

  /* NOSONAR: retain original await boundaries for concurrent operations */ async function upsertNow(
    c,
    mapping,
    key,
    body,
    { ifMatch, ifNoneMatch },
  ) {
    const logical = mapping.logicalName;
    if (ifMatch == null) assertPluginMessageAdmission(store, 'Upsert', c, logical);
    if (key.row && ifNoneMatch === '*') {
      throw new DataError('A record with matching key values already exists.', 412, 'PreconditionFailed', {
        innerCode: '0x80040237',
      });
    }
    // Native PATCH with If-Match on a missing row: 404 0x80040217, worded "Entity '<table>' With Id = <id> Does Not Exist".
    if (!key.row && ifMatch != null) {
      throw new DataError(`Entity '${logical}' With Id = ${key.text} Does Not Exist`, 404, 'NotFound', {
        innerCode: '0x80040217',
      });
    }
    if (isElastic(mapping) && ifMatch == null) {
      const data = bindsOf(c, mapping, payload(mapping, body), key.row);
      if (key.alternate) {
        if (Object.hasOwn(data, 'partitionid') && !samePartition(data.partitionid, key.alternate.partitionid))
          throw invalid('The partitionid value of an elastic table row cannot be changed.');
        Object.assign(data, key.alternate);
      } else data[mapping.idColumn] = key.id;
      // The hooks see the create or the update this upsert is, so each column rule that governs those writes applies to it.
      const operation = key.row ? 'update' : 'create';
      authorize(c, logical, operation, mapping, key.row ?? undefined);
      if (Object.keys(data).some((name) => name.endsWith(BIND))) authorize(c, logical, 'append', mapping);
      await beforeWrite(c, mapping, { operation, data, existing: key.row });
      const result = await store.elasticUpsertRecordAsync(
        logical,
        key.id ?? data[mapping.idColumn],
        data,
        c.identity,
        (key.row ? updateOptions : createOptions)(c, { ifMatch, ifNoneMatch, partitionId: c.partitionId }),
      );
      await afterWrite(c, mapping, { operation, id: result.row[mapping.idColumn] });
      return { created: result.created, id: result.row[mapping.idColumn] };
    }
    // An Update the caller has no privilege for is refused before any step, also the existence read (recorded native
    // privilegeSecond: PATCH answers 403 with no step).
    if (key.row) authorize(c, logical, 'update', mapping, key.row);
    if (ifMatch == null) upsertExistenceCheck(c, mapping, key, body);
    if (key.row) {
      // An elastic row's partitionid key is its partition: a body that changes it stays refused (elastic tables), not dropped.
      // The body's values for the URL's alternate key are dropped. The same rule applies to an If-Match: * update through
      // an alternate key, which is a guess: the drop is documented only for Upsert.
      const data = await updateData(
        c,
        mapping,
        body,
        key.row,
        isElastic(mapping) ? [] : Object.keys(key.alternate ?? {}),
      );
      await withKeyViolation(mapping, data, () =>
        store.updateRecordAsync(
          logical,
          key.row[mapping.idColumn],
          data,
          c.identity,
          updateOptions(c, {
            ifMatch,
            ifNoneMatch,
            ...(ifMatch == null ? { preValidationSourceOperation: 'upsert' } : {}),
          }),
        ),
      );
      await afterWrite(c, mapping, { operation: 'update', id: key.row[mapping.idColumn] });
      return { created: false, id: key.row[mapping.idColumn] };
    }
    const data = await createData(c, mapping, body);
    // An upsert create keeps the key values the body sets, even when they differ from the URL, and copies only the
    // missing ones from the URL.
    if (key.alternate)
      for (const [name, value] of Object.entries(key.alternate)) {
        if (!Object.hasOwn(data, name)) data[name] = value;
      }
    // The URL id is the new Entity.Id, not an authored primary-key attribute (native upsert-create Target).
    const createId = !key.alternate && ifMatch == null && !Object.hasOwn(data, mapping.idColumn) ? key.id : null;
    if (!key.alternate && createId === null) data[mapping.idColumn] = key.id;
    const row = await withKeyViolation(mapping, data, () =>
      store.createRecordAsync(
        logical,
        data,
        c.identity,
        createOptions(
          c,
          {
            ifNoneMatch,
            ...(ifMatch == null ? { preValidationSourceOperation: 'upsert' } : {}),
            ...(createId ? { sdkCreateId: createId } : {}),
          },
          data,
        ),
      ),
    );
    await afterWrite(c, mapping, { operation: 'create', id: row[mapping.idColumn] });
    return { created: true, id: row[mapping.idColumn] };
  }

  async function createEntity(c) {
    const { mapping } = c;
    const body = bodyOf(mapping.entitySet, c.body, c);
    const row = await runWrite(async () => {
      const data = await createData(c, mapping, body);
      const created = await withKeyViolation(mapping, data, () =>
        store.createRecordAsync(
          mapping.logicalName,
          data,
          c.identity,
          createOptions(c, { ifNoneMatch: c.headers['if-none-match'] }, data),
        ),
      );
      await afterWrite(c, mapping, { operation: 'create', id: created[mapping.idColumn] });
      return created;
    });
    const id = row[mapping.idColumn];
    if (isElastic(mapping)) c.partitionId = row.partitionid ?? null;
    // 204 names the new row in OData-EntityId; a 201 representation carries the row itself.
    // ServiceClient (UseWebApi) reads the new id only from Location (ConnectionService.cs Command_WebAPIProcess_ExecuteAsync).
    if (!c.prefer.representation) {
      const url = entityUrl(c.origin, c.version, mapping.entitySet, id);
      return { status: 204, headers: { 'OData-EntityId': url, Location: url } };
    }
    // The new row representation answers every column; the 201 carries no ETag (only Preference-Applied).
    const represented = entityBody(c, mapping, id, entityParams(c, mapping), { allColumns: true });
    return { status: 201, headers: appliedHeader(c.prefer), body: represented };
  }

  async function patchEntity(c) {
    const { mapping } = c;
    if (/^(?:W\/)?"[^"]+"$/.test(c.headers['if-none-match']))
      throw invalid("The specified If-None-Match condition isn't  supported for a PATCH request.", '0x80060888');
    const body = bodyOf(mapping.entitySet, c.body, c);
    // The key row is read inside the write slot, so concurrent upserts of one new key create once and then update.
    let key;
    const outcome = await runWrite(() => {
      key = lookupKey(c, mapping, c.route.key);
      return upsertNow(c, mapping, key, body, {
        ifMatch: c.headers['if-match'],
        ifNoneMatch: c.headers['if-none-match'],
      });
    });
    // The location names the stored row: the URL key while the row still carries those key values, else its id (an
    // upsert-create keeps the body's differing key values, so the URL key would not find it).
    const stored = key.alternate && rowOf(c, mapping, outcome.id);
    const urlKeyHolds =
      key.alternate &&
      stored &&
      Object.entries(key.alternate).every(
        ([name, value]) => String(stored[name] ?? '').toLowerCase() === String(value ?? '').toLowerCase(),
      );
    const recordId = () => {
      if (isElastic(mapping)) return recordKey(mapping, { [mapping.idColumn]: outcome.id, partitionid: c.partitionId });
      if (urlKeyHolds) return key.text;
      return outcome.id;
    };
    const location = entityUrl(c.origin, c.version, mapping.entitySet, recordId());
    if (!c.prefer.representation) return { status: 204, headers: { 'OData-EntityId': location, Location: location } };
    // An update answers every column but drops the null ones (as every native PATCH 200 body does); an upsert-create keeps its own column set.
    const represented = outcome.created
      ? entityBody(c, mapping, outcome.id, entityParams(c, mapping))
      : withoutNullColumns(entityBody(c, mapping, outcome.id, entityParams(c, mapping), { allColumns: true }));
    return {
      status: outcome.created ? 201 : 200,
      headers: { ...etagOf(represented), ...appliedHeader(c.prefer) },
      body: represented,
    };
  }

  async function deleteEntity(c) {
    const { mapping } = c;
    // Resolved and authorized inside the write slot, against the row as earlier queued writes left it.
    await runDelete(mapping.logicalName, async () => {
      const key = lookupKey(c, mapping, c.route.key);
      if (!key.row) throw notFoundRecord(mapping.logicalName, key.text);
      authorize(c, mapping.logicalName, 'delete', mapping, key.row);
      await beforeWrite(c, mapping, { operation: 'delete', existing: key.row });
      await store.removeRecordAsync(
        mapping.logicalName,
        key.row[mapping.idColumn],
        c.identity,
        updateOptions(c, {
          ifMatch: c.headers['if-match'],
          ...(key.alternate ? { targetKeyAttributes: { ...key.alternate } } : {}),
        }),
      );
      await afterWrite(c, mapping, { operation: 'delete', id: key.row[mapping.idColumn] });
    });
    await runWriteHooks('deleted', c, mapping);
    return { status: 204 };
  }

  // Related rows through a relationship, narrowed by a member key and the caller's row filter.
  function relatedRows(c, mapping, row, rel, segmentKey) {
    const target = store.resolveMapping(rel.entity);
    const wanted = segmentKey ? parseKey(segmentKey)?.id : null;
    // Resolve both ends of a direct HTTP join under the same column masks as $expand.
    // The parent came from the key lookup, outside queryContext's masked readRows.
    const options = c.dataverseHttpReader && !c.portal ? rowsOptionsOf(c) : { backendRowsFilter: rowsFilterOf(c) };
    const parent = options.backendRowsMask?.(mapping.logicalName)?.(row) ?? row;
    const rows = store
      .queryContext(c.identity, { metadata: readFieldsOf, ...options })
      .related(parent, rel, mapping.logicalName)
      .filter((item) => !wanted || sameId(item[target.idColumn], wanted));
    return { target, rows };
  }

  // Navigation collections reach the query hook with c.mapping as the parent and the related mapping as its argument.
  async function getNavigation(c, rel) {
    const { mapping, route } = c;
    if (route.segmentKey) throw invalid('Get with NavigationKey is allowed only on Metadata Entities.', '0x80060888');
    const key = parentRow(c, mapping, 'read');
    await source(c, store.resolveMapping(rel.entity), { single: false, id: null });
    const { target, rows } = relatedRows(c, mapping, key.row, rel, route.segmentKey);
    if (rel.many === false) {
      const [row] = rows;
      return row
        ? {
            status: 200,
            body: entityBody(
              { ...c, partitionId: row.partitionid ?? null },
              target,
              row[target.idColumn],
              entityParams(c, target),
            ),
          }
        : { status: 204 };
    }
    const navigation = {
      ...c,
      navigation: { parent: { mapping, id: key.row[mapping.idColumn] }, name: route.segment },
    };
    const answer = await firstAnswer('query', navigation, target);
    if (answer !== undefined) {
      if (answer.fetchXml == null) return answer;
      authorize(c, target.logicalName, 'read', target);
      return fetchXmlPage(navigation, target, answer.fetchXml, { order: answer.columnOrder });
    }
    assertPredefinedAnswered(c.url);
    const base = `${c.origin}/api/data/${c.version}/${mapping.entitySet}(${route.key})/${route.segment}`;
    return collectionPage(navigation, target, { ids: rows.map((row) => row[target.idColumn]), nextBase: base });
  }

  // The store does not reject unknown $select columns on the by-id path, so the property name is checked here.
  // The currency lookup is a property of any table with a money column (its value comes from shapeMoney).
  // A column that validForRead excludes (Learn: IsValidForRead False) is not a property of any read.
  const hasProperty = (mapping, segment) =>
    segment === mapping.idColumn ||
    (Boolean(readDefinition(mapping, segment)) && !unreadableColumn(mapping.logicalName, segment)) ||
    (segment === CURRENCY && Object.keys(mapping.fields ?? {}).some((key) => isMoney(mapping, key)));
  function assertProperty(mapping, segment, selection) {
    if (hasProperty(mapping, segment)) return;
    // A write-only OData property is known but cannot be retrieved. Non-OData fields stay unknown.
    if (selection?.dataverseHttpReader && !selection.portal) {
      const field = readDefinition(mapping, segment);
      if (field?.validForCreate === true || field?.validForUpdate === true)
        throw invalid(
          `Retrieve can only return columns that are valid for read.  Column : ${segment}. Entity : ${mapping.logicalName}`,
          '0x80041a08',
        );
    }
    throw unknownPropertyError(mapping.logicalName, segment);
  }

  function assertPropertySegment(mapping, segment, repeatRequestId = false) {
    // A path segment that names no column is a missing resource (404 0x80060888), not a bad query option.
    if (!hasProperty(mapping, segment))
      throw new DataError(`Resource not found for the segment '${segment}'`, 404, 'UnknownEntity', {
        httpStatus: 404,
        innerCode: '0x80060888',
        route: true,
        repeatRequestId,
      });
  }

  function readProperty(c, mapping, id, segment) {
    assertPropertySegment(mapping, segment, c.route.kind === 'property');
    const params = new URLSearchParams({ $select: segment });
    const projected = store.get(mapping.logicalName, id, c.identity, {
      ...secured(c, { id }),
      sdkColumns: { allColumns: false, columns: [segment] },
      project: (_row, key, columns) => {
        const selected = new URLSearchParams(params);
        if (columns?.allColumns) selected.delete('$select');
        else if (columns?.columns) selected.set('$select', columns.columns.join(','));
        return store.queryCore(mapping.logicalName, selected, c.identity, undefined, secured(c, { id: key })).value[0];
      },
    });
    if (!projected) return null;
    // The property and $value routes go through the same read projection as the entity read (column security, masking).
    const formatted = { [mapping.idColumn]: projected[mapping.idColumn] ?? id, [segment]: projected[segment] ?? null };
    projectRow(c, mapping, formatted, [], true);
    return formatted[segment] ?? null;
  }

  async function getProperty(c) {
    const { mapping, route } = c;
    await sourceKey(c, mapping);
    const rel = readNavigation(c, mapping, route.segment);
    if (rel) return getNavigation(c, rel);
    const key = parentRow(c, mapping, 'read');
    const value = readProperty(c, mapping, key.row[mapping.idColumn], route.segment);
    if (value == null) return { status: 204 };
    return {
      status: 200,
      headers: appliedHeader({ annotations: c.prefer?.annotations }),
      body: {
        '@odata.context': contextFor(c, `${mapping.entitySet}(${route.key})/${route.segment}`),
        ...httpProperty(c, mapping, route.segment, value, readDefinition(mapping, route.segment)),
      },
    };
  }

  async function getValue(c) {
    if (readNavigation(c, c.mapping, c.route.segment)?.many === false) throw methodNotAllowed(c.method);
    await sourceKey(c, c.mapping);
    const key = parentRow(c, c.mapping, 'read');
    // A raw value of an unknown property: Dataverse names the $value segment, not the property.
    if (!hasProperty(c.mapping, c.route.segment)) {
      throw new DataError(
        `The URI segment '$value' is invalid after the segment '${c.route.segment}'.`,
        400,
        'InvalidRequest',
        { innerCode: '0x80060888', route: true },
      );
    }
    const value = readProperty(c, c.mapping, key.row[c.mapping.idColumn], c.route.segment);
    return value == null ? { status: 204 } : { status: 200, body: String(value) };
  }

  // A property value carries its own JSON primitive type. The entity payload reader can coerce a string
  // to an integer, but a scalar property PUT/PATCH rejects that string before the update.
  function assertPropertyValue(mapping, segment, value) {
    if (value == null || typeof value === 'object') return;
    const definition = readDefinition(mapping, segment);
    const kind = fieldKind(definition);
    const type = { string: 'String', boolean: 'Boolean', number: Number.isInteger(value) ? 'Int32' : 'Double' }[
      typeof value
    ];
    if (kind === 'integer' && type !== 'Int32' && definition.dataverseType !== 'bigint')
      throw invalid(`Incorrect attribute value type System.${type}`);
    if (kind === 'string' && type !== 'String') throw invalid(`Incorrect type of attribute value System.${type}`);
    if (['state', 'status'].includes(definition?.dataverseType) && type !== 'Int32')
      throw invalid(
        `The property provided was of type System.${type}, when the expected was of type System.Int32`,
        '0x80060888',
      );
    if (kind === 'boolean' && type !== 'Boolean')
      throw invalid(
        `Error converting attribute value to Property: Attribute [${segment}], Attribute type [bit] of Entity [${mapping.logicalName}] with value of type [System.${type}]: [System.InvalidCastException: Specified cast is not valid.]`,
        '0x80044354',
      );
  }

  async function writeProperty(c, segment, value) {
    const { mapping } = c;
    assertPropertySegment(mapping, segment);
    if (c.headers['if-match'] || c.headers['if-none-match'])
      throw new DataError('Versioning is not supported at property level.', 405, 'MethodNotAllowed', {
        httpStatus: 405,
        innerCode: '0x80060888',
      });
    const key = parentRow(c, mapping, 'update');
    assertPropertyValue(mapping, segment, value);
    await runWrite(async () => {
      const data = await updateData(c, mapping, { [segment]: value }, key.row);
      await store.updateRecordAsync(mapping.logicalName, key.row[mapping.idColumn], data, c.identity, updateOptions(c));
      await afterWrite(c, mapping, { operation: 'update', id: key.row[mapping.idColumn] });
    });
    return { status: 204 };
  }

  function putProperty(c) {
    if (navigationOf(c.mapping, c.route.segment)) throw methodNotAllowed(c.method);
    const body = bodyOf(c.mapping.entitySet, c.body, c);
    assertPropertyBody(body);
    return writeProperty(c, c.route.segment, body.value);
  }

  function deleteProperty(c) {
    if (navigationOf(c.mapping, c.route.segment)) throw methodNotAllowed(c.method);
    return writeProperty(c, c.route.segment, null);
  }

  function readNavigationPath(c) {
    const rel = readNavigation(c, c.mapping, c.route.segment);
    if (!rel) throw noResource(c);
    if (rel.many !== false) throw invalid('Bad Request - Error in query syntax.', '0x80060888');
    const target = store.resolveMapping(rel.entity);
    const name = c.route.property;
    if (!readNavigation(c, target, name) && !hasProperty(target, name))
      throw new DataError(`Resource not found for the segment '${name}'`, 404, 'UnknownEntity', {
        httpStatus: 404,
        innerCode: '0x80060888',
        route: true,
      });
    throw methodNotAllowed(c.method);
  }

  function requiredNavigation(c, suffix) {
    const {
      mapping,
      route: { segment },
    } = c;
    const rel = readNavigation(c, mapping, segment);
    if (rel) return rel;
    if (!hasProperty(mapping, segment))
      throw invalid(`The URI segment '${suffix}' is invalid after the segment '${segment}'.`, '0x80060888');
    throw new DataError(
      `The segment '${suffix}' in the request URI is not valid. The segment '${segment}' refers to a primitive property, function, or service operation, so the only supported value from the next segment is '$value'.`,
      404,
      'UnknownResource',
      { httpStatus: 404, innerCode: '0x80060888', route: true },
    );
  }

  function navigationCount(c) {
    const rel = requiredNavigation(c, '$count');
    if (rel.many === false)
      throw new DataError(
        `The request URI is not valid. $count cannot be applied to the segment '${c.route.segment}' since $count can only follow an entity set, a collection navigation property, a structural property of collection type, an operation returning collection type or an operation import returning collection type.`,
        404,
        'UnknownResource',
        { httpStatus: 404, innerCode: '0x80060888', route: true },
      );
    assertCountFilter(c.url);
    const key = parentRow(c, c.mapping, 'read');
    const { rows } = relatedRows(c, c.mapping, key.row, rel);
    return { status: 200, body: String(Math.min(rows.length, PAGE_CAP)) };
  }

  function getRef(c) {
    const { mapping } = c;
    const rel = requiredNavigation(c, '$ref');
    const key = parentRow(c, mapping, 'read');
    const { target, rows } = relatedRows(c, mapping, key.row, rel);
    const link = (row) => ({ '@odata.id': entityUrl(c.origin, c.version, target.entitySet, row[target.idColumn]) });
    // A single-valued $ref answers the $ref context.
    if (rel.many === false)
      return rows[0]
        ? { status: 200, body: { '@odata.context': contextFor(c, '$ref'), ...link(rows[0]) } }
        : { status: 204 };
    const ordered = rel.intersect ? rows : sortRows(rows, [], { mapping: target });
    return { status: 200, body: { '@odata.context': contextFor(c, 'Collection($ref)'), value: ordered.map(link) } };
  }

  function writeRef(c) {
    const rel = requiredNavigation(c, '$ref');
    const body = bodyOf(c.mapping.entitySet, c.body, c);
    const target = store.resolveMapping(rel.entity);
    // Preserve relative collection POSTs for intersect and elastic associations. The observed
    // absolute-URI requirement covers ordinary one-to-many links and single-valued lookups.
    const allowRelative = c.method === 'POST' && rel.many !== false && (Boolean(rel.intersect) || isElastic(target));
    assertReferenceBody(body, { allowRelative });
    const ref = refOf(body['@odata.id']);
    const named = mappingForSet(ref.set, unrecognizedSegment);
    // A single-valued $ref interprets the key on the lookup's target once the set is recognized.
    if (rel.many === false) return setLookupRef(c, { set: target.entitySet, id: ref.id });
    if (named.logicalName !== target.logicalName)
      throw invalid(
        `'${named.logicalName}' entity doesn't contain attribute with Name = '${rel.to}' and NameMapping = 'Logical' (look up attribute by name is case-sensitive).`,
        '0x80041103',
      );
    return addCollectionRef(c, target, ref.id);
  }

  async function addCollectionRef(c, target, id) {
    const { mapping, route } = c;
    const parent = parentRow(c, mapping, 'appendto');
    const child = rowOf(c, target, id);
    if (!child) throw notFoundRecord(target.logicalName, id);
    authorize(c, target.logicalName, 'append', target, child);
    // The shared association pipeline (associationSteps), authorized above; changeAssociationRecord, not store.associate:
    // that one opens its own transaction, which would queue behind this one.
    await runWrite(() =>
      drive(
        associationSteps(
          c,
          mapping.logicalName,
          parent.row[mapping.idColumn],
          route.segment,
          [child[target.idColumn]],
          true,
          { authorized: true, writeOptions: { partitionId: c.partitionId }, relatedPartitionId: child.partitionid },
        ),
      ),
    );
    return { status: 204 };
  }

  async function setLookupRef(c, ref) {
    const { mapping, route } = c;
    const parent = parentRow(c, mapping, 'update');
    await runWrite(async () => {
      const data = await updateData(c, mapping, { [`${route.segment}${BIND}`]: `/${ref.set}(${ref.id})` }, parent.row);
      await store.updateRecordAsync(
        mapping.logicalName,
        parent.row[mapping.idColumn],
        data,
        c.identity,
        updateOptions(c),
      );
      await afterWrite(c, mapping, {
        operation: 'update',
        id: parent.row[mapping.idColumn],
        relationship: route.segment,
      });
    });
    return { status: 204 };
  }

  async function deleteRef(c) {
    const { mapping, route } = c;
    const rel = navigationOf(mapping, route.segment);
    if (!rel) throw noResource(c);
    if (rel.many === false) {
      const parent = parentRow(c, mapping, 'update');
      await runWrite(async () => {
        const data = await updateData(c, mapping, { [`${route.segment}${BIND}`]: null }, parent.row);
        await store.updateRecordAsync(
          mapping.logicalName,
          parent.row[mapping.idColumn],
          data,
          c.identity,
          updateOptions(c),
        );
        await afterWrite(c, mapping, {
          operation: 'update',
          id: parent.row[mapping.idColumn],
          relationship: route.segment,
        });
      });
      return { status: 204 };
    }
    const parent = parentRow(c, mapping, 'appendto');
    const target = store.resolveMapping(rel.entity);
    const ref = route.kind === 'navigationRef' ? null : refOf(c.url.searchParams.get('$id'), { urlKey: true });
    if (ref && ref.set !== target.entitySet)
      throw invalid(
        `The value of $id '${encodeURIComponent(c.url.searchParams.get('$id'))}' is invalid.`,
        '0x80060888',
      );
    const childId = ref ? ref.id : parseKey(route.targetKey)?.id;
    const child = rowOf(c, target, childId);
    if (!child) throw notFoundRecord(target.logicalName, childId);
    authorize(c, target.logicalName, 'append', target, child);
    await runWrite(() =>
      drive(
        associationSteps(
          c,
          mapping.logicalName,
          parent.row[mapping.idColumn],
          route.segment,
          [child[target.idColumn]],
          false,
          {
            authorized: true,
            writeOptions: { partitionId: c.partitionId, clearLookup: true },
            relatedPartitionId: child.partitionid,
          },
        ),
      ),
    );
    return { status: 204 };
  }

  // Elastic bulk requests commit each successful target independently and continue after failures.
  // Error codes of individual targets remain native CRUD errors.
  async function elasticBulk(c) {
    const { mapping, route } = c;
    const targets = targetsOf(c);
    refuseBulkTargets(mapping, route.name, targets);
    const ids = [],
      failures = [];
    let firstError;
    for (const [index, target] of targets.entries()) {
      try {
        const reference = target['@odata.id'] == null ? null : refOf(target['@odata.id']);
        if (reference && reference.set !== mapping.entitySet)
          throw invalid('The target does not belong to the bound table.');
        const text = reference?.id ?? target[mapping.idColumn];
        const alternate = text == null ? null : parseKey(text)?.alternate;
        const item = { ...c, partitionId: alternate?.partitionid ?? target.partitionid ?? null };
        await runWrite(async () => {
          if (route.name === 'CreateMultiple') {
            const data = await createData(item, mapping, target);
            const row = await store.createRecordAsync(
              mapping.logicalName,
              data,
              c.identity,
              createOptions(item, {}, data),
            );
            ids.push(row[mapping.idColumn]);
            await afterWrite(item, mapping, { operation: 'create', id: row[mapping.idColumn] });
          } else {
            if (text == null) throw invalid(`The ${mapping.idColumn} property is required.`);
            const key = lookupKey(item, mapping, String(text));
            if (route.name === 'DeleteMultiple') {
              if (!key.row) throw notFoundRecord(mapping.logicalName, key.text);
              authorize(item, mapping.logicalName, 'delete', mapping, key.row);
              await beforeWrite(item, mapping, { operation: 'delete', existing: key.row });
              await store.removeRecordAsync(
                mapping.logicalName,
                key.row[mapping.idColumn],
                c.identity,
                updateOptions(item),
              );
              await afterWrite(item, mapping, { operation: 'delete', id: key.row[mapping.idColumn] });
            } else {
              await upsertNow(item, mapping, key, target, {
                ifMatch: route.name === 'UpdateMultiple' ? '*' : undefined,
              });
            }
          }
        });
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        firstError ??= error;
        failures.push({ RequestIndex: index, Id: target[mapping.idColumn] ?? null, StatusCode: error.status ?? 400 });
      }
    }
    if (firstError)
      throw new DataError(firstError.message, firstError.status, firstError.code, {
        ...firstError.details,
        bulkApiErrorDetails: failures,
      });
    return route.name === 'CreateMultiple'
      ? {
          status: 200,
          body: { '@odata.context': contextFor(c, 'Microsoft.Dynamics.CRM.CreateMultipleResponse'), Ids: ids },
        }
      : { status: 204 };
  }

  /* NOSONAR: retain original await boundaries for concurrent operations */ async function boundAction(c) {
    const { mapping, route } = c;
    if (route.key == null && route.name === 'DeleteMultiple' && !isElastic(mapping)) return deleteMultipleRefusal(c);
    assertPluginMessageAdmission(store, route.name, c, mapping.logicalName);
    if (route.key != null) throw noResource(c);
    if (
      isElastic(mapping) &&
      ['CreateMultiple', 'UpdateMultiple', 'UpsertMultiple', 'DeleteMultiple'].includes(route.name)
    )
      return elasticBulk(c);
    if (route.name === 'CreateMultiple' || route.name === 'UpdateMultiple') return standardBulk(c);
    if (route.name === 'UpsertMultiple') {
      const targets = standardTargets(c);
      // A primary key goes in its column. Supplying the GUID as @odata.id alongside that column
      // makes the platform look for an alternate key that is not defined.
      const texts = targets.map((target) => {
        if (target['@odata.id'] == null) return String(target[mapping.idColumn] ?? '');
        const id = refOf(target['@odata.id']).id;
        if (guidKey(id) && target[mapping.idColumn] != null)
          throw invalid(
            `The specified key attributes are not a defined key for the ${mapping.logicalName} entity`,
            '0x80060890',
          );
        return id;
      });
      const seen = new Set(),
        creates = [],
        updates = [],
        created = new Set();
      withUpsertClassificationIndex(store, mapping, targets, texts, () => {
        for (const [index, target] of targets.entries()) {
          const folded = texts[index].toLowerCase();
          // Only references retain the local duplicate-key check. Repeated primary IDs follow the
          // delegated operation: UpdateMultiple keeps the first write and CreateMultiple fails atomically.
          if (target['@odata.id'] != null) {
            if (seen.has(folded)) throw invalid('Duplicate key in Targets.', '0x80040203');
            seen.add(folded);
          }
          const key = lookupKey(c, mapping, texts[index]);
          const values = { ...target };
          delete values['@odata.id'];
          if (key.row) updates.push({ ...values, [mapping.idColumn]: key.row[mapping.idColumn] });
          else {
            creates.push(values);
            created.add(index);
          }
        }
      });
      // UpsertMultiple runs no steps of its own (registered UpsertMultiple steps do not fire): its main operation
      // (UpsertMultiple/30) runs the new records through the CreateMultiple pipeline, then the existing ones through
      // UpdateMultiple, whose message input carries ConcurrencyBehavior; both in its transaction, request and correlation,
      // under it as ParentContext (recorded native bulk).
      const main = upsertMultipleOperation(c, mapping, targets, texts, (index) => created.has(index));
      await runWrite(async () => {
        const previousMain = store.pluginMainOperation;
        store.pluginMainOperation = main;
        try {
          if (creates.length) await bulkWrite(c, false, creates, { delegated: true });
          if (updates.length) await bulkWrite(c, true, updates, { concurrencyBehavior: 0, delegated: true });
        } finally {
          store.pluginMainOperation = previousMain;
        }
      });
      return { status: 204 };
    }
    throw noResource(c);
  }

  // The UpsertMultiple main operation of a Web API request (native bulk: UpsertMultiple/30/d1, PrimaryEntityName none,
  // InputParameters Targets (the submitted records) and tag, SharedVariables IsAutoTransact, AcceptLang and tag).
  function upsertMultipleOperation(c, mapping, targets, texts, creates) {
    const empty = '00000000-0000-0000-0000-000000000000',
      tag = store.pluginSdkTag,
      identity = {};
    initializePluginOperation(identity, store, null);
    // The Targets the delegated messages share: a new record's carries the two-option defaults its CreateMultiple adds
    // (native bulk: the created entity lists pqwp_boolean false, the updated one its submitted columns only).
    // ponytail: the submitted plain columns only; a lookup bind (an annotated key) is not shown in the frame.
    const entities = targets.map((target, index) => {
      const values = store.normalizeRecord(
        mapping,
        Object.fromEntries(Object.entries(target).filter(([key]) => !key.includes('@'))),
        c.identity,
      );
      if (creates(index))
        for (const [name, value] of Object.entries(mapping.recordDefaults ?? {}))
          if (
            !Object.hasOwn(values, name) &&
            fieldKind(store.fieldDefinition(mapping.logicalName, name, fieldsOf)) === 'boolean'
          )
            values[name] = structuredClone(value);
      return { ...recordToSdkEntity(store, mapping.logicalName, values), id: texts[index] || empty };
    });
    const withTag = (values) => (tag === undefined ? values : { ...values, tag });
    const guid = (value) => ({ $type: 'Guid', value });
    return {
      context: {
        $type: 'ExecutionContext',
        values: {
          MessageName: 'UpsertMultiple',
          PrimaryEntityName: 'none',
          SecondaryEntityName: 'none',
          PrimaryEntityId: guid(empty),
          Stage: 30,
          Mode: 0,
          Depth: 1,
          IsInTransaction: true,
          IsolationMode: 2,
          RequestId: guid(identity.requestId),
          OperationId: guid(identity.operationId),
          CorrelationId: guid(identity.correlationId),
          OperationCreatedOn: cloneStateData(identity.createdOnWire),
          InputParameters: {
            $type: 'ParameterCollection',
            values: withTag({ Targets: bulkTargetsCollection(mapping.logicalName, entities, { submitted: true }) }),
          },
          OutputParameters: { $type: 'ParameterCollection', values: {} },
          SharedVariables: {
            $type: 'ParameterCollection',
            values: withTag({ IsAutoTransact: true, AcceptLang: updateOptions(c).pluginAcceptLanguage ?? '' }),
          },
          ParentContext: null,
        },
      },
      depth: 1,
      exactDepth: true,
      bulkWrapper: true,
    };
  }

  // Validate a copy before the bulk operation discards repeated IDs or looks up a missing key.
  // Row-scoped grants and field restrictions still need the ordinary authorization pipeline.
  function bulkReader(c) {
    const { mapping, route, user } = c;
    const logical = mapping.logicalName;
    const permissions = principals.privileges(user);
    const noun = principals.privilegeNoun(logical);
    const operations =
      route.name === 'UpsertMultiple' ? ['create', 'update'] : [route.name.slice(0, -'Multiple'.length).toLowerCase()];
    if (!operations.every((op) => permissions.get(privilegeName(op, noun)) === DEPTH.Global)) return;
    const options = writeOptions({ dataverseHttpReader: c.dataverseHttpReader });
    options.metadata(logical)[mapping.idColumn] ??= { dataverseType: 'primarykey' };
    const access = security();
    const writable = (key) =>
      operations.every(
        (op) =>
          access?.canWrite?.(user, logical, key, op) ??
          !isSecuredField(store.fieldDefinition(logical, key, options.metadata)),
      );
    return (target) => {
      const data = payload(mapping, target, operations.includes('update'));
      for (const key of Object.keys(data)) {
        if (key.endsWith(BIND)) delete data[key];
        else if (!writable(key)) return;
      }
      store.coerceRecord(mapping, data, options);
    };
  }

  function readBulkRows(c, targets) {
    const required = c.dataverseBulkTargetType === 'required';
    const read = bulkReader(c);
    const type = 'Microsoft.Dynamics.CRM.' + c.mapping.logicalName;
    // The typed JSON reader converts values before resolving untyped properties on crmbaseentity.
    for (const target of targets) {
      const annotation = target['@odata.type'];
      if (annotation === undefined) continue;
      if (required) assertBulkTargetType(c.mapping, target, store.state.mappings);
      if (annotation === type || annotation === '#' + type) read?.(target);
    }
    if (required)
      for (const target of targets) {
        if (target['@odata.type'] === undefined) assertBulkTargetType(c.mapping, target, store.state.mappings);
      }
  }

  function standardTargets(c) {
    let targets;
    if (c.dataverseHttpReader && !c.portal) {
      for (const key of Object.keys(c.body ?? {})) {
        if (key === 'Targets') {
          targets = targetsOf(c).map((target) => bulkPrimaryKey(target, c.mapping.idColumn));
          readBulkRows(c, targets);
        } else assertBulkParameter(key, c.mapping, c.route.name);
      }
    }
    targets ??= targetsOf(c);
    refuseBulkTargets(c.mapping, c.route.name, targets);
    return targets;
  }

  // DeleteMultiple is available on elastic tables only: a standard table runs its PreValidation, then refuses.
  async function deleteMultipleRefusal(c) {
    const { mapping } = c;
    const targets = standardTargets(c);
    const rows = targets.map((target) => {
      const text = target['@odata.id'] == null ? target[mapping.idColumn] : refOf(target['@odata.id']).id;
      if (text == null) throw invalid(`The ${mapping.idColumn} property is required.`);
      const key = lookupKey(c, mapping, String(text));
      if (!key.row) throw notFoundRecord(mapping.logicalName, key.text);
      authorize(c, mapping.logicalName, 'delete', mapping, key.row);
      return key.row;
    });
    await runWrite(async () =>
      refuseDeleteMultiple(store, { mapping, rows, identity: c.identity, options: updateOptions(c) }),
    );
  }

  // Both HTTP and the synchronous SDK enter the same grouped plug-in pipeline.
  // HTTP keeps its payload/lookup grammar and awaits record hooks and webhooks.
  async function standardBulk(c) {
    const update = c.route.name === 'UpdateMultiple';
    const raw = standardTargets(c);
    const result = await runWrite(() => bulkWrite(c, update, raw));
    if (update) return { status: 204 };
    const outputs = result.outputParameters?.values;
    let ids = result.ids;
    if (outputs) {
      ids = undefined;
      if (Object.hasOwn(outputs, 'Ids')) {
        if (outputs.Ids?.$type !== 'GuidArray' || !Array.isArray(outputs.Ids.values))
          throw new DataError(
            'CreateMultiple output Ids requires a typed Guid array.',
            501,
            'LocalPluginOutputUnsupported',
          );
        ids = outputs.Ids.values.map((value) => (typeof value === 'string' ? value : value.value));
      }
    }
    return {
      status: 200,
      body: {
        '@odata.context': contextFor(c, 'Microsoft.Dynamics.CRM.CreateMultipleResponse'),
        ...(ids === undefined ? {} : { Ids: ids }),
      },
    };
  }

  // One bulk record's PreOperation stamps: the audit and ownership columns, organizationid, the derived state and
  // whole-second dates, without the columns a write's Target never shows (versionnumber, empty on-behalf/team lookups).
  function bulkStamp(c, mapping, data, update, now, created) {
    return Object.fromEntries(
      Object.entries({
        ...store.systemColumnsFor(systemColumns(c, !update), mapping, data),
        ...(update ? { modifiedon: now } : { createdon: now, modifiedon: now }),
        ...created,
      }).filter(([name, value]) => !notInTarget(name, value)),
    );
  }
  // The PreOperation stamps of an SDK CreateMultiple/UpdateMultiple's records (native sdkSurface: as a Web API bulk
  // request's; an update's are its modification stamps only). targets: the request's SDK entities.
  function bulkStampsInternal(c, logical, targets, update) {
    const context = internalContext(c),
      mapping = store.resolveMapping(logical),
      now = store.recordStamp();
    return targets.map((target) => {
      const data = store.normalizeRecord(mapping, sdkValueToRecord(target), context.identity, fieldsOf),
        created = {};
      if (!update && !('statecode' in data) && hasStateColumns(mapping)) created.statecode = 0;
      if (!update && !('statuscode' in data) && hasStateColumns(mapping)) {
        const status = defaultStatus(mapping);
        if (status !== undefined) created.statuscode = status;
      }
      const stamp = bulkStamp(context, mapping, { ...data, ...created }, update, now, created);
      return update
        ? Object.fromEntries(
            ['modifiedon', 'modifiedby', 'modifiedonbehalfby']
              .filter((name) => Object.hasOwn(stamp, name))
              .map((name) => [name, stamp[name]]),
          )
        : stamp;
    });
  }

  /* NOSONAR */

  // The grouped CreateMultiple/UpdateMultiple pipeline over Web API targets, inside the caller's write.
  function checkRepeatedTarget(c, data, existing) {
    if (!existing)
      throw new DataError('A record with matching key values already exists.', 412, 'DuplicateRecord', {
        innerCode: '0x80040237',
      });
    if (!c.dataverseHttpReader || c.portal) return;
    // Row-scoped callers can only validate after field security and row access have been checked.
    // This row will not reach the store's ordinary update validation.
    authorize(c, c.mapping.logicalName, 'update', c.mapping, existing);
    store.coerceRecord(c.mapping, { ...data }, writeOptions({ dataverseHttpReader: c.dataverseHttpReader }));
  }

  /* NOSONAR: retain original await boundaries for concurrent operations */ async function bulkWrite(
    c,
    update,
    raw,
    { concurrencyBehavior, delegated = false } = {},
  ) {
    const { mapping } = c;
    // UpsertMultiple also reaches this point after it separates creates from updates.
    if (mapping.intersect)
      throw unsupportedEntityMethod(update ? 'UpdateMultiple' : 'CreateMultiple', mapping.logicalName);
    const targets = [],
      stamps = [],
      derived = [];
    // Whole seconds, as a single write stamps them (touchRow, createdon ??= in data.mjs).
    const now = store.recordStamp();
    const seenIds = new Set();
    for (const target of raw) {
      const text = target[mapping.idColumn];
      if (update && text == null) {
        if (c.dataverseHttpReader && !c.portal)
          throw invalid(
            Object.hasOwn(target, mapping.idColumn)
              ? 'Invalid type for entity id value'
              : 'Entity Id must be specified for Operation',
          );
        throw invalid(`The ${mapping.idColumn} property is required.`);
      }
      const existing = update ? lookupKey(c, mapping, String(text)).row : null;
      if (update && !existing) throw notFoundRecord(mapping.logicalName, String(text));
      const data = update ? await updateData(c, mapping, target, existing) : await createData(c, mapping, target);
      const id = update ? existing[mapping.idColumn] : data[mapping.idColumn];
      const primary = guidKey(id);
      if (primary && primary !== '00000000-0000-0000-0000-000000000000') {
        if (seenIds.has(primary)) checkRepeatedTarget(c, data, existing);
        seenIds.add(primary);
      }
      // As a single Create's Target (data.mjs createStepsCore): the submitted columns, the primary key a request names
      // and the column defaults at PreValidation; the derived state and the audit/ownership stamps from PreOperation on
      // (native bulk: CreateMultiple/10 Targets carry the key and the boolean default, /20 the stamps).
      const created = update ? {} : (derivedCreateColumns.get(data) ?? {});
      const input = store.normalizeRecord(mapping, data, c.identity, fieldsOf);
      for (const name of Object.keys(created)) delete input[name];
      if (!update)
        for (const [name, value] of Object.entries(mapping.recordDefaults ?? {}))
          // Two-option defaults, a standard table's choice defaults too, never the state (data.mjs createStepsCore).
          if (
            !Object.hasOwn(input, name) &&
            name !== 'statecode' &&
            name !== 'statuscode' &&
            (standardTableDef(mapping.logicalName) ||
              fieldKind(store.fieldDefinition(mapping.logicalName, name, fieldsOf)) === 'boolean')
          )
            input[name] = structuredClone(value);
      // UpdateMultiple's Targets name the key (native bulk: the UpdateMultiple and bridged Update Targets at 10/20/40).
      targets.push({
        ...recordToSdkEntity(store, mapping.logicalName, update ? { ...input, [mapping.idColumn]: id } : input),
        id: id ?? '00000000-0000-0000-0000-000000000000',
      });
      derived.push(created);
      stamps.push(bulkStamp(c, mapping, data, update, now, created));
    }
    return executeBulkRecordsAsync({
      store,
      entity: mapping.logicalName,
      operation: update ? 'updatemultiple' : 'createmultiple',
      targets,
      preOperationStamps: stamps,
      identity: c.identity,
      bypassCustomPlugins: c.bypassCustomPlugins === true,
      bypassCustomAsync: c.bypassCustomAsync === true,
      bypassStepIds: c.bypassStepIds,
      systemParameters: c.systemParameters,
      authorize: (operation, values, previous) => {
        authorize(c, mapping.logicalName, operation, mapping, previous ?? values);
        authorizeLookups(c, mapping, values);
      },
      write: async (_update, id, data, options) => {
        if (!update) {
          const columns = derived[options.targetIndex] ?? {};
          for (const [name, value] of Object.entries(columns)) if (!Object.hasOwn(data, name)) data[name] = value;
          derivedCreateColumns.set(data, columns);
        }
        const row = await withKeyViolation(mapping, data, () =>
          update
            ? store.updateRecordAsync(mapping.logicalName, id, data, c.identity, updateOptions(c, options))
            : store.createRecordAsync(mapping.logicalName, data, c.identity, createOptions(c, options, data)),
        );
        options.postWriteEffects.push(() =>
          afterWrite(c, mapping, { operation: update ? 'update' : 'create', id: row[mapping.idColumn] }),
        );
        return row;
      },
      ...(concurrencyBehavior === undefined ? {} : { concurrencyBehavior }),
      delegated,
    });
  }

  // A verb a record does not take. PUT and POST on a record have their own native 0x80060888 messages; others are the generic 405.
  const unsupportedVerbError = (c) => {
    if (c.route.kind === 'entity' && c.method === 'PUT') {
      return new DataError(`Operation not supported on ${c.mapping.logicalName}`, 405, 'MethodNotAllowed', {
        httpStatus: 405,
        innerCode: '0x80060888',
        route: true,
        repeatRequestId: true,
      });
    }
    if (c.route.kind === 'entity' && c.method === 'POST') {
      return new DataError(
        'Unmapped Request found, PathTemplate:~/entityset/key, HttpVerb:POST',
        405,
        'MethodNotAllowed',
        { httpStatus: 405, innerCode: '0x80060888' },
      );
    }
    return methodNotAllowed(c.method);
  };
  // Allow on a keyed 405 lists the methods of the record, per attempted method.
  const RECORD_ALLOW = {
    HEAD: 'POST,OPTIONS,GET,HEAD,POST',
    OPTIONS: 'POST,OPTIONS,GET,HEAD,POST',
    PUT: 'GET,PATCH,DELETE,OPTIONS,GET,HEAD,POST',
    POST: 'GET,PUT,PATCH,DELETE,OPTIONS,GET,HEAD,POST',
  };
  const unsupportedVerb = (c) => {
    const error = unsupportedVerbError(c);
    if (c.route.kind === 'entity' && RECORD_ALLOW[c.method])
      error.details = { ...error.details, allow: RECORD_ALLOW[c.method] };
    return error;
  };

  const verbs = (c, table) => {
    const run = table[c.method];
    if (!run) throw unsupportedVerb(c);
    return run(c);
  };

  // The stream hook sees property and value routes on any verb, before the route's own verbs run.
  const streamOr = async (c, otherwise) => {
    const answer = await firstAnswer('stream', c);
    return answer !== undefined ? answer : otherwise();
  };

  async function dispatch(c) {
    // Direct intersect writes are unavailable. Association and disassociation go through the endpoint's $ref.
    if (c.mapping.intersect) {
      const operation = WEB_API_OPERATION[c.route.kind]?.[c.method];
      const verb = { create: 'Create', update: 'Update', delete: 'Delete' }[operation];
      if (verb) throw unsupportedEntityMethod(verb, c.mapping.logicalName);
    }
    switch (c.route.kind) {
      case 'collection':
        return verbs(c, { GET: collection, POST: createEntity });
      case 'count':
        return verbs(c, { GET: countRecords });
      case 'entity':
        return verbs(c, { GET: getEntity, PATCH: patchEntity, DELETE: deleteEntity });
      case 'property':
        return streamOr(c, () =>
          verbs(c, { GET: getProperty, PUT: putProperty, PATCH: putProperty, DELETE: deleteProperty }),
        );
      case 'member':
        return verbs(c, { GET: getProperty, PUT: putProperty, DELETE: deleteProperty });
      case 'value':
        return streamOr(c, () => verbs(c, { GET: getValue }));
      case 'navigationCount':
        return verbs(c, { GET: navigationCount });
      case 'navigationPath':
        return verbs(c, { GET: readNavigationPath });
      case 'ref':
        return verbs(c, { GET: getRef, POST: writeRef, PUT: writeRef, DELETE: deleteRef });
      case 'navigationRef':
        return verbs(c, { DELETE: deleteRef });
      case 'boundAction':
        return verbs(c, { POST: boundAction });
      default:
        throw noResource(c);
    }
  }

  // ---- Internal writes: the organization mutation pipeline for every caller that is not a Web API request
  // Callers: the SDK IOrganizationService (local-organization-service.mjs: CLR plug-ins and the flow Dataverse connector), the
  // portal /_api and portal forms, activity messages, and note, attachment and SharePoint rows (dataverse-files.mjs
  // createThroughPipeline). Each entry runs the Web API rules below in the caller's store transaction (none of its own).
  //
  // Context c: { user?, userId?, identity?, caller?, requestId?, portal? }. Without c.user, c.userId names the acting
  // systemuser (an SDK backend profile) and resolves to that user, else to the organization SYSTEM user; c.portal acts as
  // the SYSTEM user and stamps the site's observed application user (observed.portalApplicationUser) as createdby/modifiedby.
  // Options: authorized (the caller has authorized the write itself: explicit backend grants or portal table permissions;
  // principals.authorize is skipped), writeOptions (extra store write options, e.g. sdkResponseToken, portalRequest,
  // metadata, coerce), partitionId (elastic rows), sync and deferred.
  // sync: the entry returns its result instead of a promise, for a synchronous caller (an SDK call inside the store's
  // synchronous plug-in pipeline). Every hook still runs inline and in order, so the synchronous rule hooks (business rules,
  // calculated and formula refusal, currency, state transitions, duplicates, column security, rollup marking, cascade, system
  // columns) take effect exactly as on the Web API. A beforeWrite hook is a pre-operation rule: one that answers a promise
  // (an asynchronous Power Fx adapter, attachment storage) cannot finish before the store write, so the call is refused with
  // 501 SdkAsyncPreOperationUnsupported naming the hook's module, inside the caller's savepoint and before the store write.
  // An external (main-operation) promise, an asynchronous virtual-table provider, is refused the same way inside the savepoint,
  // which rolls the store write back. An afterWrite promise (audit association rows, a real-time classic
  // workflow) is pushed to `deferred`, finishes after the call returns, and the caller reports its failure
  // (SDK_DEFERRED_EFFECT). ponytail: the afterWrite remainder runs outside the call's savepoint; hook classes declared at
  // registration would let the pipeline move such hooks wholly to post-commit work.
  function* writeHooks(name, ...args) {
    if (name === 'afterWrite') yield* writeHooks('external', ...args);
    for (const hook of hookList(name)) {
      const execution = pluginExecutionLifetime(store, pluginInvocationDepth(store), undefined, { recordHook: true });
      let value;
      try {
        value = execution.run(() => hook(...args));
        if (typeof value?.then === 'function')
          value = Promise.resolve(value).then(
            (answer) => {
              execution.close();
              return answer;
            },
            (error) => {
              execution.close('refused');
              throw error;
            },
          );
        else execution.close();
      } catch (error) {
        execution.close('refused');
        throw error;
      }
      yield { name, hook, value, execution };
    }
  }
  // A "store" step is the store write itself (yielded by createSteps/updateSteps/removeSteps): its value goes back into the
  // steps. On the synchronous drive it is the stored row (data.mjs createRecord: the plug-in pipeline posts I/O steps through
  // the synchronous I/O bridge); on the asynchronous drive it is the promise of data.mjs createRecordAsync, awaited here.
  function drive(steps, { sync = false, deferred = [] } = {}) {
    if (sync) {
      let sent;
      for (let step = steps.next(); ; step = steps.next(sent)) {
        if (step.done) return step.value;
        const { name, hook, value, execution } = step.value;
        sent = value;
        if (typeof value?.then !== 'function') continue;
        if (name === 'afterWrite') {
          deferred.push(value);
          continue;
        }
        execution?.close('refused');
        value.catch?.(() => {}); // refused below: its own failure is not reported a second time
        const module = hooks.moduleOf?.(hook) ?? (hook.name || 'an unnamed record hook');
        throw new DataError(
          `The ${name === 'external' ? 'main-operation' : 'pre-operation'} record hook of ${module} is asynchronous; a synchronous SDK write cannot wait for it.`,
          501,
          'SdkAsyncPreOperationUnsupported',
        );
      }
    }
    return (async () => {
      let sent;
      for (let step = steps.next(); ; step = steps.next(sent)) {
        if (step.done) return step.value;
        sent = await step.value.value;
      }
    })();
  }
  const systemUser = () => {
    const organizationId = organizationRecord(store)?.organizationid;
    return organizationId ? (principals.byId?.(uuidV5(organizationId, 'systemuser:SYSTEM')) ?? null) : null;
  };
  const internalContext = (c) => {
    if (c.user) return c;
    if (c.userId != null) return { ...c, user: principals.byId?.(c.userId) ?? systemUser() };
    if (c.portal) return { ...c, user: systemUser() };
    return c;
  };
  // Platform validation after PreValidation observes the current Target, while
  // preserving the established earlier beforeWrite extension hook contract.
  function phaseValidation(c, extra) {
    if (!hooks.list('afterPreValidation').length && !extra.afterPreValidation && !extra.refusal) return undefined;
    return (entity, operation, target, previous) => {
      if (extra.refusal) throw extra.refusal;
      extra.afterPreValidation?.(entity, operation, target, previous);
      return drive(
        writeHooks('afterPreValidation', c, store.resolveMapping(entity), {
          operation,
          data: structuredClone(target),
          existing: previous ? structuredClone(previous) : null,
        }),
        { sync: true },
      );
    };
  }
  // Hooks see the caller's context; the audit columns name its user, or SYSTEM when it has none.
  const actorOf = (c) => (c.user ? c : { ...c, user: systemUser() });
  // appendTo on the row a { id, logical_name } lookup names; a lookup to an unknown table is skipped.
  function authorizeBoundRow(c, value) {
    let target;
    try {
      target = store.resolveMapping(value.logical_name);
    } catch {
      return;
    }
    // The primary key index answers the target row; a table without one is scanned.
    const keyed = typeof value.id === 'string' ? store.primaryKeySubset(target, [value.id]) : null;
    const row = keyed
      ? keyed[0]
      : store.tableRows(target.logicalName).find((r) => guidKey(r[target.idColumn]) === guidKey(value.id));
    authorize(c, target.logicalName, 'appendto', target, row);
  }
  // append on the table and appendTo on each looked-up row of { id, logical_name } lookups (system lookups excluded).
  function authorizeLookups(c, mapping, data) {
    const lookups = Object.entries(data).filter(
      ([column, value]) => !LOOKUP_SYSTEM.has(column) && isLookupValue(value),
    );
    if (lookups.length) authorize(c, mapping.logicalName, 'append', mapping);
    for (const [, value] of lookups) authorizeBoundRow(c, value);
  }
  /**
   * The lookup authorisation of a row written with lookup values rather than binds (a Restore Target override): the owner is
   * bound as a create binds it (assign on the table, then appendTo on the owner row, as bindOne asks), the other lookups as
   * authorizeLookups asks. Exposed on the records API for the messages that write such rows.
   */
  function authorizeLookupValues(c, mapping, data) {
    if (isLookupValue(data.ownerid)) {
      authorize(c, mapping.logicalName, 'assign', mapping);
      authorizeBoundRow(c, data.ownerid);
    }
    authorizeLookups(c, mapping, data);
  }
  // The stored row a write addresses, as the hooks' `existing`; the store write itself checks the caller's identity.
  const existingRow = (mapping, id, partitionId) => {
    const rows = store.tableRows(mapping.logicalName);
    const row = rows[store.rowIndex(mapping, rows, id, partitionId === undefined ? {} : { partitionId })];
    if (!row) throw notFoundRecord(mapping.logicalName, id);
    return cloneStateData(row);
  };

  /**
   * Creates one internal row (a row a message, an SDK call, a connector action or a portal surface builds, not a Web API
   * request body) through the Web API create rules; returns the stored row. Applied exactly as on a Web API create:
   * create authorization, append on the table and appendTo on each looked-up row, the state-0 statecode/statuscode defaults
   * (hasStateColumns/defaultStatus), the beforeWrite/afterWrite hooks, createOptions write options (coerce, metadata,
   * dataverseWebApi, bypassCustomPlugins, plug-in steps in the store), the owner from an ownerid lookup, audit columns, the
   * row version, base currency and time zone rule version (systemColumns), and the 412 alternate-key answer (withKeyViolation).
   * Differs from a Web API create:
   * - lookups are { id, logical_name } values (a portal payload's @odata.bind keys go to the store as they are): an unknown
   *   lookup table is skipped and a missing looked-up row is checked for appendTo at table depth instead of answering 404;
   *   ownerid takes no assign check (no bind to authorize);
   * - createPayload's body rules (annotation and system-column filtering, overriddencreatedon) and deep insert do not apply;
   * - without a user (see internalContext) nothing is authorized (the caller runs the admin pipeline and checked organization
   *   privileges itself) and the audit columns name the organization SYSTEM user; options.authorized skips authorization too;
   * - no store transaction of its own and no If-None-Match unless writeOptions carries it.
   */
  function createInternal(c, logical, data, options = {}) {
    const context = internalContext(c);
    return traced(
      context,
      'create',
      logical,
      null,
      options,
      () => data,
      () => drive(createSteps(context, logical, data, options), options),
    );
  }
  function* createSteps(
    c,
    logical,
    data,
    { authorized = false, writeOptions: extra = {}, sync = false, postWriteEffects },
  ) {
    const mapping = store.resolveMapping(logical);
    if (c.user && !authorized) {
      deferCreateRefusal(c, mapping, data);
      authorizeLookups(c, mapping, data);
    }
    const derived = {};
    if (!('statecode' in data) && hasStateColumns(mapping)) data.statecode = derived.statecode = 0;
    if (!('statuscode' in data) && hasStateColumns(mapping)) {
      const status = defaultStatus(mapping);
      if (status !== undefined) data.statuscode = derived.statuscode = status;
    }
    derivedCreateColumns.set(data, derived);
    yield* writeHooks('beforeWrite', c, mapping, { operation: 'create', data, existing: null, sync });
    const write = sync ? store.createRecord : store.createRecordAsync;
    const row = yield {
      name: 'store',
      value: withKeyViolation(mapping, data, () =>
        write.call(store, mapping.logicalName, data, c.identity ?? {}, createOptions(actorOf(c), extra, data)),
      ),
    };
    if (postWriteEffects)
      postWriteEffects.push((options) =>
        drive(writeHooks('afterWrite', c, mapping, { operation: 'create', id: row[mapping.idColumn], sync }), options),
      );
    else yield* writeHooks('afterWrite', c, mapping, { operation: 'create', id: row[mapping.idColumn], sync });
    return row;
  }

  /**
   * Updates one row through the Web API update rules: update authorization on the stored row, append/appendTo for
   * { id, logical_name } lookups, the beforeWrite/afterWrite hooks with the stored row as `existing`, updateOptions (modifiedby,
   * row version, currency, time zone) and withKeyViolation. id is a primary key or a store key text (alternate keys).
   * Returns the stored row. Same context, options and differences as createInternal; the primary key column is never written.
   */
  function updateInternal(c, logical, id, data, options = {}) {
    const context = internalContext(c);
    return traced(
      context,
      'update',
      logical,
      id,
      options,
      () => data,
      () => drive(updateSteps(context, logical, id, data, options), options),
    );
  }
  function* updateSteps(
    c,
    logical,
    id,
    data,
    { authorized = false, writeOptions: extra = {}, partitionId, sync = false, postWriteEffects },
  ) {
    const mapping = store.resolveMapping(logical);
    const existing = existingRow(mapping, id, partitionId);
    if (c.user && !authorized) {
      authorize(c, mapping.logicalName, 'update', mapping, existing);
      authorizeLookups(c, mapping, data);
    }
    delete data[mapping.idColumn];
    yield* writeHooks('beforeWrite', c, mapping, { operation: 'update', data, existing, sync });
    const write = sync ? store.updateRecord : store.updateRecordAsync;
    const row = yield {
      name: 'store',
      value: withKeyViolation(mapping, data, () =>
        write.call(
          store,
          mapping.logicalName,
          id,
          data,
          c.identity ?? {},
          updateOptions(actorOf(c), { ...(partitionId === undefined ? {} : { partitionId }), ...extra }),
        ),
      ),
    };
    if (postWriteEffects)
      postWriteEffects.push((options) =>
        drive(
          writeHooks('afterWrite', c, mapping, { operation: 'update', id: existing[mapping.idColumn], sync }),
          options,
        ),
      );
    else yield* writeHooks('afterWrite', c, mapping, { operation: 'update', id: existing[mapping.idColumn], sync });
    return row;
  }

  /** Deletes one row through the Web API delete rules: delete authorization, the hooks, updateOptions (cascaded rows). */
  function removeInternal(c, logical, id, options = {}) {
    const context = internalContext(c);
    const remove = () => drive(removeSteps(context, logical, id, options), options);
    return traced(context, 'delete', logical, id, options, undefined, remove);
  }
  function* removeSteps(c, logical, id, { authorized = false, writeOptions: extra = {}, partitionId, sync = false }) {
    const mapping = store.resolveMapping(logical);
    const existing = existingRow(mapping, id, partitionId);
    if (c.user && !authorized) authorize(c, mapping.logicalName, 'delete', mapping, existing);
    yield* writeHooks('beforeWrite', c, mapping, { operation: 'delete', existing });
    const write = sync ? store.removeRecord : store.removeRecordAsync;
    const result = yield {
      name: 'store',
      value: write.call(
        store,
        mapping.logicalName,
        id,
        c.identity ?? {},
        updateOptions(actorOf(c), { ...(partitionId === undefined ? {} : { partitionId }), ...extra }),
      ),
    };
    yield* writeHooks('afterWrite', c, mapping, { operation: 'delete', id: existing[mapping.idColumn], sync });
    return result;
  }

  /**
   * Associates (associateInternal) or disassociates (disassociateInternal) one row with related rows through a
   * collection-valued navigation, under the Web API $ref rules; every caller (the Web API $ref routes, the SDK
   * Associate/Disassociate, the portal /_api $ref) runs these steps:
   * - appendTo on the row and append on each related row, unless the caller
   *   is unauthenticated (see internalContext) or options.authorized;
   * - the beforeWrite hooks ({ operation, data: { relationship, id: relatedId }, existing }) and afterWrite hooks
   *   ({ operation, id, relationship, relatedId }) once per related row (audit rows, security rules, committed work);
   * - the Associate/Disassociate plug-in stages 10, 20 and 40 (store.pluginPipeline, with Target, Relationship and
   *   RelatedEntities; skipped for c.bypassCustomPlugins) around store.changeAssociationRecord, which applies the
   *   relationship rules and the caller identity's store permissions (portal table permissions).
   * options: authorized, writeOptions (partitionId, portalRequest, sdkResponseToken), sync, deferred (as createInternal), and
   * write: a caller-supplied write that replaces the plug-in stages and changeAssociationRecord (the SDK service's
   * executeAssociation, which runs the stages with its explicit grants); with write, the related rows are not looked up.
   * Signature: associateInternal(c, logical, id, navigation, relatedIds, options) -> null (or a promise of null without sync).
   */
  function associateInternal(c, logical, id, navigation, relatedIds, options = {}) {
    const context = internalContext(c);
    return traced(
      context,
      'associate',
      logical,
      id,
      options,
      () => ({ navigation, relatedIds }),
      () => drive(associationSteps(context, logical, id, navigation, [relatedIds].flat(), true, options), options),
    );
  }
  /** The Disassociate counterpart of associateInternal: same context, arguments, options and rules. */
  function disassociateInternal(c, logical, id, navigation, relatedIds, options = {}) {
    const context = internalContext(c);
    return traced(
      context,
      'disassociate',
      logical,
      id,
      options,
      () => ({ navigation, relatedIds }),
      () => drive(associationSteps(context, logical, id, navigation, [relatedIds].flat(), false, options), options),
    );
  }
  /* NOSONAR: single-pass routine, splitting it would change shared state */ function* associationSteps(
    c,
    logical,
    id,
    navigation,
    relatedIds,
    associate,
    {
      authorized = false,
      writeOptions: extra = {},
      write = null,
      sync = false,
      effectiveAssociation,
      associationParameters: suppliedParameters,
      // The partition of the related elastic row: a plug-in's entity reference holds its id only.
      relatedPartitionId,
    },
  ) {
    let mapping = store.resolveMapping(logical);
    const operation = associate ? 'associate' : 'disassociate';
    const { partitionId, sdkResponseToken, portalRequest } = extra;
    let existing = existingRow(mapping, id, partitionId ?? undefined);
    let rowId = existing[mapping.idColumn];
    let rel = null,
      target = null;
    if (!write) {
      rel = navigationOf(mapping, navigation);
      if (!rel || (rel.many === false && !suppliedParameters))
        throw new DataError(
          `'${navigation}' is not a collection-valued navigation of ${mapping.logicalName}; set a single-valued one through its lookup.`,
          400,
          'InvalidAssociation',
        );
      target = store.resolveMapping(rel.entity);
      const related = relatedIds.map((relatedId) => existingRow(target, relatedId, relatedPartitionId));
      if (c.user && !authorized) {
        authorize(c, mapping.logicalName, rel.many === false ? 'append' : 'appendto', mapping, existing);
        for (const row of related)
          authorize(c, target.logicalName, rel.many === false ? 'appendto' : 'append', target, row);
      }
    }
    for (const relatedId of relatedIds)
      yield* writeHooks('beforeWrite', c, mapping, {
        operation,
        data: { relationship: navigation, id: relatedId },
        existing,
      });
    // Without sync each stage's post and the referencing row's update steps are awaited (drive), never the synchronous bridge.
    if (write) yield { name: 'store', value: write() };
    else {
      // Assumed: the Relationship schema name falls back to the navigation name when the mapping names none.
      const parameters = suppliedParameters
        ? cloneStateData(suppliedParameters)
        : {
            Target: { $type: 'EntityReference', logicalName: mapping.logicalName, id: rowId, name: null },
            Relationship: {
              $type: 'Relationship',
              schemaName: rel.schemaName ?? navigation,
              primaryEntityRole: navigationRole(mapping, navigation, rel),
            },
            RelatedEntities: {
              $type: 'EntityReferenceCollection',
              values: relatedIds.map((relatedId) => ({
                $type: 'EntityReference',
                logicalName: target.logicalName,
                id: relatedId,
                name: null,
              })),
            },
          };
      const originalBinding = {
          entity: mapping.logicalName,
          navigation,
          schemaName: parameters.Relationship.schemaName,
          role: parameters.Relationship.primaryEntityRole,
          relatedEntity: target.logicalName,
        },
        holder = cloneStateData(existing),
        inherited = store.pluginInTransaction;
      let finalFrame;
      // Natively a Web API many-to-many association first reads the intersect row of each pair: a RetrieveMultiple of
      // the intersect table with this FetchExpression runs its own pipeline before Associate (recorded corpus).
      if (
        !suppliedParameters &&
        operation === 'associate' &&
        rel.intersect?.entity &&
        store.pluginPipeline &&
        store.pluginPipelineActive({
          entity: rel.intersect.entity,
          operation: 'retrievemultiple',
          bypassCustomPlugins: c.bypassCustomPlugins,
          bypassStepIds: c.bypassStepIds,
        })
      )
        for (const relatedId of relatedIds) {
          const braced = (value) => '{' + String(value).toUpperCase() + '}';
          const xml =
            '<fetch distinct="false" useraworderby="false" no-lock="false" mapping="logical">' +
            `<entity name="${rel.intersect.entity}"><filter type="and">` +
            `<condition attribute="${rel.intersect.from}" operator="eq" value="${braced(rowId)}" />` +
            `<condition attribute="${rel.intersect.to}" operator="eq" value="${braced(relatedId)}" />` +
            '</filter></entity></fetch>';
          // The platform's own check: the caller's read permission on the intersect table does not apply.
          store.retrieveMultipleOperation(
            rel.intersect.entity,
            { $type: 'FetchExpression', query: xml },
            { ...c.identity, admin: true },
            () => ({
              value: store
                .tableRows(rel.intersect.entity)
                .filter(
                  (row) =>
                    guidKey(row[rel.intersect.from]) === guidKey(rowId) &&
                    guidKey(row[rel.intersect.to]) === guidKey(relatedId),
                ),
            }),
            'value',
            undefined,
            {
              bypassStepIds: c.bypassStepIds,
              bypassCustomPlugins: c.bypassCustomPlugins === true,
              // The platform's own read: no IncludeAnnotations input (recorded native associate).
              readInitialFrame: { internalRead: true },
            },
          );
        }
      const phase = function* (stage) {
        if (
          !store.pluginPipeline ||
          !store.pluginPipelineActive({
            entity: mapping.logicalName,
            operation,
            bypassCustomPlugins: c.bypassCustomPlugins,
            bypassStepIds: c.bypassStepIds,
          })
        )
          return;
        if (stage !== 10) store.pluginInTransaction = !isElastic(mapping);
        const context = {
          entity: mapping.logicalName,
          operation,
          stage,
          associationParameters: parameters,
          ...(rel.intersect ? { intersectEntity: rel.intersect.entity } : {}),
          record: holder,
          identity: c.identity ?? {},
          changedAttributes: [],
          bypassStepIds: c.bypassStepIds,
          bypassCustomPlugins: c.bypassCustomPlugins,
          portalRequest: portalRequest === true,
          ...(sync ? {} : { awaitIo: true }),
        };
        const frame = yield {
          name: 'store',
          value: store.pluginPipeline(context),
        };
        finalFrame = frame;
        if (stage === 40) handoffPluginResponse(store, operation, mapping.logicalName, frame, sdkResponseToken);
      };
      try {
        yield* phase(10);
        yield* phase(20);
        const sameBinding =
          parameters.Target?.logicalName === originalBinding.entity &&
          String(parameters.Relationship?.schemaName ?? '').toLowerCase() ===
            originalBinding.schemaName.toLowerCase() &&
          // A step that drops the role keeps the source-qualified direction; only another role changes it.
          (parameters.Relationship?.primaryEntityRole ?? originalBinding.role ?? null) ===
            (originalBinding.role ?? null) &&
          parameters.RelatedEntities?.values?.every(
            (reference) => reference.logicalName === originalBinding.relatedEntity,
          );
        const effective = associationRequestBinding(store, parameters, c.identity ?? {}, {
          navigationFallback: true,
          allowLocalIds: !suppliedParameters,
          ...(sameBinding ? { preferredNavigation: originalBinding.navigation } : {}),
        });
        mapping = effective.mapping;
        rel = effective.rel;
        navigation = effective.navigation;
        rowId = effective.id;
        relatedIds = effective.related.values.map((reference) => reference.id);
        existing = existingRow(mapping, rowId, partitionId ?? undefined);
        target = store.resolveMapping(rel.entity);
        const related = relatedIds.map((relatedId) => existingRow(target, relatedId, relatedPartitionId));
        if (c.user && !authorized) {
          authorize(c, mapping.logicalName, rel.many === false ? 'append' : 'appendto', mapping, existing);
          for (const row of related)
            authorize(c, target.logicalName, rel.many === false ? 'appendto' : 'append', target, row);
        }
        for (const key of Object.keys(holder)) delete holder[key];
        Object.assign(holder, cloneStateData(existing));
        const change = sync ? store.changeAssociationRecord : store.changeAssociationRecordAsync;
        let writeMapping = mapping,
          writeId = rowId,
          writeNavigation = navigation,
          writeRelated =
            relatedPartitionId == null
              ? relatedIds
              : relatedIds.map((relatedId) =>
                  recordKey(target, { [target.idColumn]: relatedId, partitionid: relatedPartitionId }),
                );
        if (rel.many === false) {
          const reverse = Object.entries(store.relationshipsFor(target, c.identity ?? {})).filter(
            ([name, candidate]) =>
              name === rel.partner &&
              candidate.schemaName === rel.schemaName &&
              candidate.entity === mapping.logicalName &&
              candidate.many !== false &&
              !candidate.intersect,
          );
          if (reverse.length !== 1)
            throw new DataError(
              'Association replacement requires its source-defined collection partner.',
              501,
              'LocalSdkRelationshipUnsupported',
            );
          writeMapping = target;
          writeId = relatedIds[0];
          writeNavigation = reverse[0][0];
          writeRelated = [rowId];
        }
        // A one-to-many association updates the child's lookup as its main operation's delegated write: an Update
        // pipeline one level deeper, under the message's stage-30 context, with Target as its only input (recorded native
        // relationsReads). A many-to-many intersect write runs no Update.
        const delegated =
          !rel.intersect && store.pluginPipeline
            ? {
                context: {
                  $type: 'ExecutionContext',
                  values: {
                    MessageName: associate ? 'Associate' : 'Disassociate',
                    PrimaryEntityName: 'none',
                    PrimaryEntityId: { $type: 'Guid', value: '00000000-0000-0000-0000-000000000000' },
                    Stage: 30,
                    Mode: 0,
                    Depth: (finalFrame?.operationDepth ?? 1) + 1,
                    IsInTransaction: true,
                    // The delegated Update joins the association's request.
                    ...Object.fromEntries(
                      [
                        ['RequestId', finalFrame?.requestId],
                        ['OperationId', finalFrame?.operationId],
                        ['CorrelationId', finalFrame?.correlationId],
                      ]
                        .filter(([, value]) => value)
                        .map(([name, value]) => [name, { $type: 'Guid', value }]),
                    ),
                    ...(finalFrame?.createdOnWire
                      ? { OperationCreatedOn: cloneStateData(finalFrame.createdOnWire) }
                      : {}),
                    InputParameters: { $type: 'ParameterCollection', values: cloneStateData(parameters) },
                    ...(finalFrame?.sharedVariables
                      ? { SharedVariables: cloneStateData(finalFrame.sharedVariables) }
                      : {}),
                    ParentContext: null,
                  },
                },
                depth: (finalFrame?.operationDepth ?? 1) + 1,
                exactDepth: true,
              }
            : null;
        const previousMain = store.pluginMainOperation;
        if (delegated) store.pluginMainOperation = delegated;
        try {
          for (const relatedId of writeRelated)
            yield {
              name: 'store',
              value: change.call(
                store,
                writeMapping.logicalName,
                writeId,
                writeNavigation,
                relatedId,
                c.identity ?? {},
                associate,
                updateOptions(actorOf(c), { ...extra, ...(delegated ? { omitConcurrencyBehavior: true } : {}) }),
              ),
            };
        } finally {
          store.pluginMainOperation = previousMain;
        }
        yield* phase(40);
        store.recordCommittedEvent(mapping.logicalName, operation, holder, [], {
          target: {},
          associationParameters: parameters,
          identity: c.identity ?? {},
          frame: finalFrame ?? {},
          messageEvent: true,
          bypassCustomAsync: c.bypassCustomAsync === true,
          bypassStepIds: c.bypassStepIds,
        });
      } finally {
        store.pluginInTransaction = inherited;
      }
    }
    if (write && effectiveAssociation?.mapping) {
      mapping = effectiveAssociation.mapping;
      rowId = effectiveAssociation.id;
      navigation = effectiveAssociation.navigation;
      relatedIds = effectiveAssociation.relatedIds;
    }
    for (const relatedId of relatedIds)
      yield* writeHooks('afterWrite', c, mapping, { operation, id: rowId, relationship: navigation, relatedId });
    return null;
  }

  /**
   * Reads one stored row for a non-Web API reader (SDK Retrieve) through the shared read projection: the computed
   * (calculated and formula) columns, then every project hook (column security, masking unless options.unmask, image
   * columns), applied to the row before the store's Retrieve plug-in steps see it. Synchronous. Returns the store's answer
   * (null when absent); getOptions (sdkColumns, sdkResponseToken, skipPluginRead) pass to store.get. Authorization is the
   * caller's: the SDK service checks its explicit grants first.
   */
  // A virtual table is never read from its local mirror here: handlers.virtualProviders (set by
  // dataverse-virtual-providers.mjs) answers the provider's synchronous retrieveSync or refuses with 501.
  function readInternal(c, logical, id, options = {}) {
    const context = internalContext(c);
    return traced(context, 'retrieve', logical, id, { sync: true }, undefined, () =>
      readRecord(context, logical, id, options),
    );
  }
  function readRecord(context, logical, id, { unmask = false, partitionId, ...getOptions } = {}) {
    const mapping = store.resolveMapping(logical);
    return store.get(mapping.logicalName, id, context.identity ?? {}, {
      ...getOptions,
      ...(partitionId === undefined ? {} : { partitionId }),
      readRow: (key) => {
        const virtual = handlers.virtualProviders?.readSync(context, mapping.logicalName, { single: true, id: key });
        return virtual
          ? (virtual.rows[0] ?? null)
          : store.get(mapping.logicalName, key, context.identity ?? {}, {
              skipPluginRead: true,
              ...(partitionId === undefined ? {} : { partitionId }),
            });
      },
      project: (row) =>
        projectInternal(context, mapping.logicalName, withComputedInPlace(mapping, row), { unmask, single: true }),
    });
  }
  // The computed (calculated and formula) columns of a read copy, computed from the stored row: every one when the copy is
  // the stored row's clone, else only those the copy carries.
  function withComputedInPlace(mapping, row, stored = row) {
    const computed = store.computedColumns(mapping.logicalName);
    if (!computed || !stored) return row;
    const read = store.withComputed(mapping.logicalName, [stored])[0];
    for (const column of computed.keys()) if (stored === row || Object.hasOwn(row, column)) row[column] = read[column];
    return row;
  }
  /** The project hooks over one stored-shape row (SDK RetrieveMultiple rows, whose computed columns the store query fills). */
  function projectInternal(c, logical, row, { unmask = false, single = false } = {}) {
    const context = internalContext(c),
      mapping = store.resolveMapping(logical);
    runHooks(
      'project',
      { ...context, unmasked: unmask === true, url: context.url ?? new URL('http://localhost/') },
      mapping,
      row,
      { single: single === true },
    );
    return row;
  }
  /** Column security and masking over a FetchXML answer's raw rows (root and link-entity aliases), as a Web API FetchXML read. */
  function projectFetchedInternal(c, logical, answer) {
    if (!security() || !Array.isArray(answer?.entities)) return answer;
    const context = internalContext(c),
      mapping = store.resolveMapping(logical),
      info = answer.columns ?? {};
    answer.entities = answer.entities.map((row) => maskFetched(context, mapping, row, info));
    return answer;
  }

  /**
   * The read projection every read route uses, exported for reads outside the Web API (SDK Retrieve and
   * RetrieveMultiple): context { user, identity, url? }, logical, a row shaped as a Web API read; options
   * { select (column list kept, with the id), unmask (UnMaskedData), single (a Retrieve; false for RetrieveMultiple) }.
   * Applies computed columns, column security, then masking rules, in place, and returns the row.
   */
  function readProjection(context, logical, row, { select = null, unmask = false, single = true } = {}) {
    const mapping = store.resolveMapping(logical);
    if (store.computedColumns(mapping.logicalName)) {
      const rows = store.tableRows(mapping.logicalName);
      withComputedInPlace(mapping, row, rows[store.rowIndex(mapping, rows, row[mapping.idColumn])] ?? null);
    }
    if (Array.isArray(select)) {
      const keep = new Set([...select, mapping.idColumn]);
      for (const key of Object.keys(row)) if (!keep.has(key.split('@')[0])) delete row[key];
    }
    projectRow(
      { ...context, unmasked: unmask === true, url: context.url ?? new URL('http://localhost/') },
      mapping,
      row,
      [],
      single === true,
    );
    return row;
  }

  const handlers = {
    projectRow: readProjection,
    createInternal,
    authorizeLookupValues,
    // The operand refusal of a column of the table, as a filter, order or aggregate operand of this caller (c.user, c.unmasked).
    operandRefusal: (c, logical, column) => operandRefusalOf(c, logical, [column]),
    bulkStampsInternal,
    updateInternal,
    removeInternal,
    associateInternal,
    disassociateInternal,
    readInternal,
    projectInternal,
    projectFetchedInternal,
    secureInternal,
    // The columns a table declares as the Web API reads them (Solution schema plus system lookups): SDK reads from plug-ins
    // check their queried columns against these (local-organization-service.mjs).
    readFields: (logical) => readFieldsOf(logical),
    // Each request reads in its own row scope (data.mjs withRequestRows): rows a source hook lists stay with it.
    handle(ctx) {
      const run = async () => {
        checkQuery(ctx.url, { nativeSyntax: Boolean(ctx.dataverseHttpReader) });
        const mapping = mappingForSet(ctx.route.set);
        const c = {
          ...ctx,
          mapping,
          identity: ctx.portal ? ctx.identity : { ...ctx.identity, dataverseWebApi: true },
          readLookup: lookupReader(ctx),
          unmasked: ctx.url.searchParams.get('UnMaskedData') === 'true',
          include: ctx.prefer.annotations == null ? null : annotationMatcher(ctx.prefer.annotations),
          // Money formatted values carry the organization currency symbol, "$" when none is configured.
          formatter: createWebApiFormatter({
            store,
            identity: ctx.identity,
            navigationOf: ctx.portal ? undefined : (source, name) => readNavigation(c, source, name),
            metadata: readFieldsOf,
            formatting: {
              ...store.state.settings,
              currencySymbol: baseCurrency()?.currencysymbol ?? store.state.settings.currencySymbol ?? '$',
            },
          }),
        };
        if (isElastic(mapping)) {
          c.partitionId = requestPartition(ctx);
        }
        const operation = WEB_API_OPERATION[c.route.kind]?.[ctx.method] ?? String(ctx.method).toLowerCase();
        const tracing = store.traces?.enabled === true;
        const response = await traced(
          c,
          operation,
          mapping.logicalName,
          tracing ? routeRecordId(c.route) : null,
          { dispatch: true },
          tracing ? () => dispatchInput(c) : undefined,
          async (span) => {
            bypassEvents(span, c);
            // A read whose Retrieve or RetrieveMultiple steps run gets a read-operation boundary: a step's SDK write commits
            // on its own even when the read later fails (recorded native readNested), as the portal's reads do. An independent
            // read never waits behind, or borrows, another operation's transaction: while one is open the read runs at once
            // and a step's SDK write commits in a transaction of its own, queued behind the open ones (data.mjs openReadLane).
            const readSteps =
              ctx.method === 'GET' &&
              typeof store.readOperation === 'function' &&
              !store.transactionPending?.() &&
              ['retrieve', 'retrievemultiple'].some((operation) =>
                store.pluginPipelineActive?.({ entity: mapping.logicalName, operation }),
              );
            const answer = await (readSteps ? store.readOperation(() => dispatch(c)) : dispatch(c));
            dispatchAnswer(span, c, mapping, answer);
            return answer;
          },
        );
        if (isElastic(mapping) && ctx.method !== 'GET' && ctx.method !== 'DELETE' && response?.status < 400)
          response.headers = {
            ...response.headers,
            'x-ms-session-token': `mirage:${mapping.logicalName}:${store.state.rowVersion ?? 0}`,
          };
        return response;
      };
      return typeof store.withRequestRows === 'function' ? store.withRequestRows(run) : run();
    },
    // Unsubscribes the change log from the store; the API calls it when it closes.
    close: () => {
      changes.close();
      if (store.recordPipeline === handlers) delete store.recordPipeline;
    },
  };
  // The organization's internal write and read entries, for callers that hold only the store (the SDK bridge of a CLR
  // plug-in, the flow Dataverse connector, the portal /_api and forms). One organization owns a store.
  store.recordPipeline = handlers;
  return handlers;
}
