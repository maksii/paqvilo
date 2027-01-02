import { createDefinitionsMemo, createRevisionMemo } from './revision-memo.mjs';
import { columnsOfKey, displayLabel, duplicateKeyError, keyLabel, upsertRefusal } from './upsert-target.mjs';
import { ownsChange, runAtomic, runOwned } from './dataverse-transaction-context.mjs';
import { QUERY_FAULTS } from './dataverse-condition-checks.mjs';
import { cloneStateData } from './state-clone.mjs';
import { untrackedMember } from './state-tracking.mjs';
import { isDeepStrictEqual } from 'node:util';
import { pluginExecutionLifetime, pluginInvocationDepth } from './plugin-execution-lifetime.mjs';
import { globalMetadataVersion } from './metadata-version.mjs';
import { bindStoreHook } from './store-hooks.mjs';
import { parseDataverseTop } from './dataverse-top.mjs';
import { organizationRecord } from './organization-context.mjs';
import { stampPersonName } from './dataverse-person-name.mjs';
import { assertDataverseRootBody, assertPropertyBody, assertReferenceBody } from './dataverse-reader-details.mjs';
import {
  assertPayloadMediaType,
  createPayloadReader,
  payloadEntitySet,
  payloadFault,
  propertyValue,
  navigationValueMessage,
} from './dataverse-payload-reader.mjs';
// Record handlers for the simulated Dataverse Web API: collections, single rows,
// properties, navigation, $ref and collection-bound actions. The Dataverse layer
// authorizes each call here before the store runs under the bypass identity.
import { DataError } from './data-error.mjs';
import { parseEntityReference } from './entity-reference.mjs';
import { assertAttachmentObject, platformValues } from './platform-settings.mjs';
import {
  asksPartyRights,
  callerParties,
  createdParties,
  isPartyCollection,
  replacedParties,
  stampActivityAddresses,
} from './dataverse-activity-parties.mjs';
import { BOUND, OWNER_CHANGE, RELATED, isLinkBind } from './dataverse-link-privileges.mjs';
import { assertPluginMessageAdmission } from './plugin-message-admission.mjs';
import { refuseDeleteMultiple } from './plugin-platform-messages.mjs';
import { isConnectorDataverseSpan } from './connector-definition.mjs';
import { handoffPluginResponse } from './plugin-response.mjs';
import { executeBulkRecordsAsync } from './plugin-bulk.mjs';
import { associationRequestBinding, navigationRole } from './plugin-association.mjs';
import {
  leadsToOneTable,
  lookedUpTogether,
  missingLookup,
  missingReference,
  missingReferences,
} from './reference-target.mjs';
import { recordToSdkEntity, recordToSdkReadEntity } from './plugin-clr.mjs';
import { objectTypeCode, relationshipSchemaName, unreadableField } from './dataverse-metadata.mjs';
import { odataToSdkQuery } from './plugin-query.mjs';
import { upsertSourceOperation } from './plugin-delegation.mjs';
import { initializePluginOperation } from './plugin-operation-context.mjs';
import { bulkTargetsCollection } from './plugin-single-multiple.mjs';
import {
  ELASTIC_PAGE_SIZE,
  elasticContinuationSize,
  numberedPageSize,
  isElastic,
  recordKey,
  samePartition,
  sessionToken,
} from './dataverse-elastic.mjs';
import { elasticBulkSteps } from './elastic-bulk.mjs';
import { cursorText, notInTarget, reportBindSet, uncheckedLookup, withUpsertClassificationIndex } from './data.mjs';
import { xmlCharacterProblem } from './record-value-coercion.mjs';
import { sdkValueToRecord } from './local-organization-service.mjs';
import {
  AMOUNTS,
  DATAVERSE_SYSTEM_COLUMNS,
  isValueless,
  parseFetchXml,
  parseXmlDocument,
  webApiPagingCookie,
} from './fetchxml-engine.mjs';
import { assertFetchTable, assertNativeColumn, assertNativeFetchXml, nativeFetchSchema } from './fetchxml-native.mjs';
import { expandedLink, FETCH_EXPAND_MANY, withFetchColumns, xmlAttributeText } from './dataverse-fetch-options.mjs';
import { withRelationship } from './dataverse-predefined.mjs';
import {
  expressionPaths,
  nativeExpressionPaths,
  queryFunctionColumns,
  queryFunctions,
  parseApply,
  createExpandParser,
  parseExpand as parseODataExpand,
  parseODataExpression,
  parseOrderBy,
  parseSelect,
  sortRows,
  splitTopLevel,
  ODATA_LIMITS,
} from './odata-query.mjs';
import {
  assertExpand,
  assertExpandLevels,
  assertExpandSize,
  assertExpandText,
  childLinks,
} from './dataverse-expand.mjs';
import { hasUnnamedOption } from './dataverse-query-names.mjs';
import {
  assertBesideStoredQuery,
  assertSystemOptionsBesideFetch,
  assertCountOptions,
  assertSearchOrLevels,
  assertSelectExpandText,
  EMPTY_SELECT,
  namesStoredQuery,
  redactedOption,
  STORED_QUERIES,
} from './dataverse-route-options.mjs';
import { readNativeApply, readNativeOrder, readNativeTerms } from './dataverse-option-reader.mjs';
import {
  assertAggregateColumns,
  assertApplyValues,
  assertExpandPaths,
  assertGroupColumns,
  assertOrderValues,
  assertOwnStar,
  bindApply,
  bindExpand,
  bindOrder,
  bindSelect,
  assertReferences,
  assertRowSelects,
  attributeError,
  expandedColumns,
  optionContext,
  expandText,
  orderText,
  readExpansions,
  readsRows,
  selectText,
  translateApply,
  translateExpand,
  translateOrder,
} from './dataverse-option-checks.mjs';
import { assertCountableColumn } from './dataverse-aggregates.mjs';
import { sqlToFetchXml } from './dataverse-sql-query.mjs';
import { assertNativeFilter, nativeEdmOfColumn } from './dataverse-filter-checks.mjs';
import {
  FORMATTED,
  LOOKUP_LOGICAL,
  NAVIGATION,
  createWebApiFormatter,
  shapeOwnerAnnotations,
  statedMoneyText,
} from './webapi-format.mjs';
import { orderODataProperties } from './odata-property-order.mjs';
import {
  baseCurrencyRow,
  DEPTH,
  ownerColumns,
  ownershipOf,
  privilegeDeniedError,
  privilegeName,
  uuidV5,
  withoutPrivileges,
} from './dataverse-security.mjs';
import {
  statusReasonError,
  dateTimeBehavior,
  fieldKind,
  formattedValue,
  rawText,
  guidKey,
  imageOfPart,
  linkedColumnName,
  isDateOnlyField,
  isoUtc,
  MANAGED_MEMBERS,
  MANAGED_TYPE,
  isManagedProperty,
  entitySetOwner,
} from './dataverse-values.mjs';
import {
  assertUploadOptions,
  columnsOf,
  fileColumnKind,
  imageParts,
  isFileCompanion,
  isUploadToken,
  sameImage,
} from './dataverse-files.mjs';
import { checkWriteHeaders } from './dataverse-write-headers.mjs';
import { stampMs } from './runtime-clock.mjs';
import { userTimeZoneCode } from './platform-time-zones.mjs';
import { timeZoneRuleVersion } from './time-zone-rule-versions.mjs';
import { USER_LOOKUPS, columnBagOrder, joinedBagOrder } from './dataverse-column-bag.mjs';
import {
  LINKED_JSON_TYPE,
  fullMetadata,
  metadataLevel,
  httpCollectionActions,
  httpProperty,
  httpRow,
  jsonNumber,
  httpLinkedColumn,
  linkNavigations,
  linkOperations,
} from './dataverse-json-response.mjs';
import { fixedScaleNumeric, isExactNumeric, lexicalNumeric } from './exact-numeric.mjs';
import { nodeValue, roundTripDouble } from './dataverse-json-reader.mjs';
import {
  denied,
  ADMIN_READ_COLUMNS,
  isCoveredBySecurity,
  isSecuredField,
  isSystemAdministrator,
  maskedOperand,
  unknownPropertyError,
  LOOKUP_KINDS,
  writtenColumns,
} from './dataverse-fls.mjs';
import { changeKey, createChangeLog, encodeDeltaToken, nextRowVersion } from './dataverse-changes.mjs';
import { keepUnpublished, unpublishedRow, unpublishedVersion } from './dataverse-unpublished.mjs';
import {
  componentDefaults,
  disabledFile,
  lacksReadProcessor,
  managedPropertyName,
  standardCollectionOwner,
  standardNavigation,
  inheritedNavigation,
  deletesAbsentRow,
  selectedWith,
  deleteNotFoundName,
  partyListMasks,
  relationshipsOf,
  standardTableDef,
} from './dataverse-standard.mjs';
import {
  decodeEscapes,
  annotationMatcher,
  linkOf,
  nextLinkOf,
  skipTokenQueryValue,
  contextUrl,
  decodeQuerySkipToken,
  decodeSkipToken,
  decodeTrackedToken,
  encodeSkipToken,
  encodeTrackedToken,
  trackedRowMark,
  entityUrl,
  canonicalKey,
  keySyntaxError,
  keyTokenKind,
  keyTokens,
  missingKeyError,
  writtenKeyHeaders,
  parseKey,
  KEEP_ORDER,
  pageSizeError,
  preferenceApplied,
} from './dataverse-odata.mjs';

// A column the platform writes but never reads back: valid for create or update and not for read (Learn: IsValidForRead).
const writeOnlyField = (field) =>
  unreadableField(field) &&
  ['Create', 'Update'].some(
    (operation) =>
      (field.dataverseMetadata?.[`IsValidFor${operation}`] ??
        field[`validFor${operation}`] ??
        field.columnMetadata?.[`validFor${operation}`]) === true,
  );
const PAGE_CAP = 5000;
// Control annotations a write may carry; other @ annotations are dropped by payload().
const CONTROL = new Set(['@odata.type', '@odata.context', '@odata.id', '@odata.etag']);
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
const BINARY_TWIN = '_binary';
// The document declares a binary twin of a text column (<column>_binary) that a row never answers (live cov9-writes/
// 1797673579065 writes.r9-attachment-create-with-body: body without body_binary).
const binaryTwin = (name, declared) => name.endsWith(BINARY_TWIN) && declared.has(name.slice(0, -BINARY_TWIN.length));
// The stamps the store keeps on every row, which a table's metadata may not declare.
const UNDECLARED_STAMPS = new Set([
  ...Object.keys(SYSTEM_AUDIT),
  'owningteam',
  'createdon',
  'modifiedon',
  'statecode',
  'statuscode',
]);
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
  'sql',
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
const ADDRESS_COMPOSITE = /^(address\d+)_composite$/;
const ADDRESS_PARTS = ['line1', 'line2', 'line3', 'city', 'stateorprovince', 'postalcode', 'country'];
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
// System lookups a plain (non-bind) property may not set (plainLookupError). Their bind forms are accepted and ignored.
const LOOKUP_SYSTEM = new Set([...Object.keys(SYSTEM_AUDIT), ...Object.keys(SYSTEM_OWNER)]);
// A lookup value a row carries as { id, logical_name } (not a bind string, not a scalar).
const isLookupValue = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  value.id != null &&
  value.logical_name != null;

/** Ends a create after its PreValidation steps: the stored row answers it (info.keep). */
class KeptRow extends Error {
  constructor(row) {
    super('The stored row answers the create.');
    this.row = row;
  }
}

// Records hooks (api.recordHooks.add(name, fn)). Several functions may share a name and run in the order added.
// query and stream answer with the first result that is not undefined; project, source, beforeWrite and afterWrite run them all.
// A beforeWrite hook of a single create may set info.keep to a stored row: that row answers the create, and nothing is written.
// The PreValidation steps of the create still run, and a caller who may not create is refused (keepingRow).
// checksLookup (mapping, column) answers true for a lookup whose missing row a beforeWrite hook of the same module refuses.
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
// The OData reader or writer refuses it: REQ_ID twice, no nosniff (dataverse-odata.mjs errorStage).
const readerRefusal = (message) =>
  new DataError(message, 400, 'InvalidRequest', { innerCode: '0x80060888', stage: 'reader' });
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
// A plain value for a lookup or the owner (recorded 2026-12-22, two runs): an id under _<column>_value is a direct update of
// a reference, a value under a navigation name is a malformed navigation, and the logical name of a lookup whose navigation
// is named otherwise is no property. An object no navigation reads keeps the untyped-value refusal.
function plainLookupError(key, mapping, value, navigation) {
  if (LOOKUP_VALUE.test(key) && typeof value === 'string' && GUID_TEXT.test(value))
    return invalid(
      'CRM do not support direct update of Entity Reference properties, Use Navigation properties instead.',
      '0x80060888',
    );
  if (!LOOKUP_VALUE.test(key) && !navigation) return unknownProperty(key, mapping);
  if (!LOOKUP_VALUE.test(key) && value !== null && typeof value !== 'object')
    return payloadReaderError(mapping, `Microsoft.OData.ODataException: ${navigationValueMessage(key)}`);
  return new DataError(
    `An error occurred while validating input parameters: Microsoft.Crm.CrmException: Invalid property '${key}' was found in entity 'Microsoft.Dynamics.CRM.${mapping.logicalName}'. ---> Microsoft.OData.ODataException: Does not support untyped value in non-open type.`,
    400,
    'InvalidRequest',
    { innerCode: '0x0' },
  );
}
const LOOKUP_VALUE = /^_[^@]+_value$/;
const BULK_WRITES = new Set(['CreateMultiple', 'UpdateMultiple', 'UpsertMultiple', 'DeleteMultiple']);
// Native answers an unknown or wrongly cased entity set with 404 0x80060888 (the same segment message).
const unknownSet = (set) =>
  new DataError(`Resource not found for the segment '${set}'.`, 404, 'UnknownEntity', {
    httpStatus: 404,
    innerCode: '0x80060888',
    route: true,
  });
// A key whose alternate-key names the entity does not declare: the native key rule, a 400 0x80060888. Refused inside a
// payload's link it is answered as a payload error, with REQ_ID and nosniff (live cov11-odata-query
// key.lookupAlternateKeyRead.bind.attributeName).
const keyNotDeclared = (mapping, { route = true } = {}) =>
  new DataError(
    `The key in the request URI is not valid for resource 'Microsoft.Dynamics.CRM.${mapping.logicalName}'. Ensure that the names and number of key properties match the declared or alternate key properties for the resource 'Microsoft.Dynamics.CRM.${mapping.logicalName}'.`,
    400,
    'InvalidKey',
    { httpStatus: 400, innerCode: '0x80060888', route },
  );
// The service binds a named key as written: each name is a declared key column in its own case, a text column takes a
// quoted value and a number column an unquoted one, and no part is null (live cov-odata-query altkey.case,
// altkey.unquotedNumber; cov8-odata-query key.multiPartAlternateKeyRead.quotedNumber, .nullPart). `kindOf(name)` answers
// a column's value kind.
const KEY_PART = /([A-Za-z_]\w*)\s*=\s*('(?:[^']|'')*'|[^,]*)/g; // NOSONAR: scans one URL key segment; a lookbehind that kept the leftmost-match names (a digit may precede one) costs as much
const NUMBER_KINDS = new Set(['integer', 'number', 'decimal', 'money', 'double', 'choice']);
// A lookup part takes its GUID unquoted (live cov11-odata-query key.lookupAlternateKeyRead.quotedGuid, .null).
const keyPartBinds = (value, kind) =>
  value.startsWith("'") ? !NUMBER_KINDS.has(kind) && kind !== 'lookup' : value !== 'null' && kind !== 'string';
// A named key repeats a name: the URI parser refuses it before any key is matched (live cov8-odata-query
// key.multiPartAlternateKeyRead.repeatedPart).
const repeatsKeyName = (text) => {
  const names = [...String(text).matchAll(KEY_PART)].map(([, name]) => name);
  return new Set(names).size < names.length;
};
const keyNamesRepeated = () =>
  new DataError(
    'Parameter or entity key names must be unique. There is most likely an error in the model.',
    400,
    'InvalidKey',
    {
      httpStatus: 400,
      innerCode: '0x80060888',
      route: true,
    },
  );
// A lookup column of an alternate key is named in a URL key by its value property, _<column>_value, never by its column or
// navigation name (live cov11-odata-query key.lookupAlternateKeyRead, .attributeName, .navigationName, .bind.attributeName).
// The key text with the columns the store finds rows by; null when a part names a lookup key column by its column name.
function keyColumns(mapping, text, kindOf) {
  const columns = new Set((mapping.alternateKeys ?? []).flatMap((key) => key.attributes ?? key.keyAttributes ?? []));
  const isLookup = (name) => columns.has(name) && kindOf(name) === 'lookup';
  let bare = false;
  const named = String(text).replace(KEY_PART, (part, name, value) => {
    const column = LOOKUP_VALUE.test(name) ? name.slice(1, -'_value'.length) : null;
    if (column && isLookup(column)) return `${column}=${value}`;
    if (isLookup(name)) bare = true;
    return part;
  });
  return bare ? null : named;
}
// The key of a link (@odata.bind) as the store finds its row: a lookup part named by its column is the native key rule's
// refusal.
function linkKeyColumns(mapping, key, { native, kindOf }) {
  if (!native || !key.includes('=')) return key;
  const named = keyColumns(mapping, key, kindOf);
  if (named == null) throw keyNotDeclared(mapping, { route: false });
  return named;
}
function keyAsDeclared(mapping, text, kindOf) {
  const declared = new Set([
    mapping.idColumn,
    ...(isElastic(mapping) ? ['partitionid'] : []),
    ...(mapping.alternateKeys ?? []).flatMap((key) => key.attributes ?? key.keyAttributes ?? []),
  ]);
  return [...String(text).matchAll(KEY_PART)].every(
    ([, name, value]) => declared.has(name) && keyPartBinds(value.trim(), kindOf(name)),
  );
}
const ACTIVITY_VIEW = 'activitypointer';
// A party's bind to the row it names (partyid_<table>@odata.bind).
const PARTY_BIND = /^partyid_\w+@odata\.bind$/;
// A system job that is gone is worded with its table in quotes (hosted, two captures).
const notFoundRecord = (logical, id, innerCode = '0x80040217') =>
  new DataError(
    `${logical === 'asyncoperation' ? "Entity 'asyncoperation'" : logical} With Id = ${id} Does Not Exist`,
    404,
    'NotFound',
    { id, innerCode },
  );
// A request by an alternate key names the key, one by a named id the row (live open40 code.*, named.*).
const missingByKey = (c, mapping, key) => {
  if (!key.alternate || !c.dataverseHttpReader || c.portal) return notFoundRecord(mapping.logicalName, key.text);
  return missingKeyError(mapping, key.alternate);
};
const notFoundRecordText = (message) =>
  new DataError(message, 404, 'NotFound', { httpStatus: 404, innerCode: '0x80040217' });
// The stamps of a row, which no column definition describes.
const MOMENTS = { createdon: 'DateTimeOffset', modifiedon: 'DateTimeOffset', overriddencreatedon: 'DateTimeOffset' };
const KEY_CONVERTER_FRAMES = [
  '',
  '   at Microsoft.Crm.BusinessEntities.KeyPropertyConverter.InternalFromBusinessEntity(ICrmConversionContext conversionContext, AttributeMetadata attributeMetadata, Object value, Dictionary`2 nameToChildAttributes, Guid organizationId)',
  '   at Microsoft.Crm.BusinessEntities.KeyPropertyConverter.InternalFromEntity(ICrmConversionContext conversionContext, AttributeMetadata attributeMetadata, Object value, String formattedValue)',
  '   at Microsoft.Crm.BusinessEntities.PropertyConverterBase.<>c__DisplayClass7_0.<FromEntity>b__0()',
  '   at Microsoft.Crm.BusinessEntities.PropertyConverterBase.InternalConvertFrom[T](Guid orgId, AttributeMetadata attributeMetadata, Object value, Func`1 converterFunction)',
].join('\r\n');
const SYSTEM_TYPES = { ...MOMENTS, exchangerate: 'Decimal' };
const noResource = (c) =>
  new DataError(`No HTTP resource was found that matches the request URI '${c.url.href}'.`, 404, 'UnknownResource', {
    innerCode: '',
  });
const methodNotAllowed = (method) =>
  new DataError(`The requested resource does not support http method '${method}'.`, 405, 'MethodNotAllowed', {
    innerCode: '',
    allow: 'POST,OPTIONS,GET,HEAD,POST',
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
const pageCapFor = (mapping) => (isElastic(mapping) ? ELASTIC_PAGE_SIZE : PAGE_CAP);
const cappedPage = (prefer, mapping) => prefer?.maxPageSize && Math.min(prefer.maxPageSize, pageCapFor(mapping));
const continuationSize = (c, mapping) => elasticContinuationSize(c.url, mapping) ?? cappedPage(c.prefer, mapping);
const pagePreference = (prefer, size) => (prefer.maxPageSize ? { ...prefer, maxPageSize: size } : { ...prefer });
const withPageSize = (token, size) => token.replace(/ \/>$/, ` pagesize="${size}" />`);
function sizedCookie(token, mapping, size) {
  return isElastic(mapping) && size <= ELASTIC_PAGE_SIZE ? withPageSize(token, size) : token;
}
// Preference-Applied for the Prefer options a request carried; preferenceApplied owns the wording.
const writtenHeader = (prefer) => appliedHeader({ ...prefer, maxPageSize: cappedPage(prefer) }, { paged: true });
const appliedHeader = (prefer, options) => {
  const applied = preferenceApplied(prefer, options);
  return applied ? { 'Preference-Applied': applied } : {};
};
// A write representation drops the columns it leaves null, with their @ annotations (as every native PATCH 200 body does).
const withoutNullColumns = (body) => {
  const nulls = new Set(Object.keys(body).filter((key) => !key.includes('@') && body[key] === null));
  return Object.fromEntries(Object.entries(body).filter(([key]) => !nulls.has(key.split('@')[0])));
};
// The first row a query answers decides the columns of them all: those it holds a value for (live open23 held.*, open24).
function heldColumns(read, row, navigations = []) {
  const kept = new Set(navigations);
  read.heldColumns ??= new Set(Object.keys(row).filter((key) => !key.includes('@') && row[key] !== null));
  return Object.fromEntries(
    Object.entries(row).filter(([key]) => {
      const name = key.split('@')[0];
      return !name || kept.has(name) || read.heldColumns.has(name);
    }),
  );
}
const emptyPage = () => ({ value: [], paging: { moreRecords: false, totalCount: 0 } });

// An aggregate's context lists the $select beside it (live cov3-fetchxml combo.select-beside-aggregate).
const aggregateContext = (c, info, names) =>
  info.aggregate && !names.length ? (parseSelect(c.url.searchParams.get('$select')) ?? []) : names;
const FETCH_OPEN = /^(\s*<fetch\b)([^>]*)/i;
const countBesideTop = () =>
  new DataError(
    "The top attribute can't be specified with paging attribute returntotalrecordcount",
    400,
    'InvalidFetchXml',
    {
      innerCode: '0x80040203',
      platformName: 'InvalidArgument',
    },
  );
// The text before a name's trailing parenthesised part, as /\(.*\)$/ removes it: from the first ( on the line that ends
// with ). A scan of its own, as that pattern tries every ( to the end.
function withoutTrailingParentheses(text) {
  if (!text.endsWith(')')) return text;
  let lineStart = 0;
  for (const separator of ['\n', '\r', '\u2028', '\u2029'])
    lineStart = Math.max(lineStart, text.lastIndexOf(separator, text.length - 2) + 1);
  const open = text.indexOf('(', lineStart);
  return open < 0 ? text : text.slice(0, open);
}
const countsRows = (c) => /^\s*true\s*$/.test(c.url.searchParams.get('$count') ?? '');
// $top beside FetchXML keeps that many of its rows (live cov2-fetchxml combo.top-beside-fetch).
function toppedRows(c, rows, besideFetch) {
  const top = besideFetch ? c.url.searchParams.get('$top') : null;
  return top != null && /^\s*\d+\s*$/.test(top) ? rows.slice(0, Number(top)) : rows;
}
// $skiptoken names the page and its cookie (live cov2-fetchxml combo.skiptoken-beside-fetch).
function withSkipToken(xml, text) {
  let raw = text?.trim();
  if (!raw) return xml;
  try {
    if (!raw.startsWith('<')) raw = decodeURIComponent(raw);
  } catch {
    return xml;
  }
  const token = /^<cookie\s+pagenumber="(\d+)"\s+pagingcookie="([^"]*)"/.exec(raw);
  if (!token) return xml;
  // The cookie is read as the token holds it: the encoded cookie of an annotation is no XML (live cov3-fetchxml
  // combo.skiptoken-real-cookie).
  const cookie = token[2];
  return xml.replace(FETCH_OPEN, (whole, open, attributes) => {
    const kept = ['page', 'paging-cookie'].reduce(
      (text, name) => text.replace(new RegExp(String.raw`\s${name}\s*=\s*(?:"[^"]*"|'[^']*')`, 'i'), ''),
      attributes,
    );
    const paging = cookie ? ` paging-cookie="${xmlAttributeText(cookie)}"` : '';
    return `${open} page="${token[1]}"${paging}${kept}`;
  });
}
// A lookup to several tables other than the owner.
const isPolymorphicLookup = (definition) =>
  definition?.dataverseType !== 'owner' && Array.isArray(definition?.targets) && definition.targets.length > 1;
// A direct Dataverse request: its options are read, bound and checked in the service's order (readCollectionOptions).
const readsNatively = (c) => Boolean(c.dataverseHttpReader) && !c.portal;
const UNMAPPED_COUNT = '~/entityset/$count';
const OTHER_QUERIES = ['fetchXml', 'fetchxml', 'savedQuery', 'userQuery', '$deltatoken'];
const ordersOwnOptions = (c) =>
  readsNatively(c) &&
  c.method === 'GET' &&
  (c.route?.kind === 'entity' || c.route?.kind === 'collection') &&
  !(
    c.route.kind === 'collection' &&
    OTHER_QUERIES.some((name) => c.url.searchParams.has(name) && !(name === '$deltatoken' && startsTracking(c)))
  );
// A read that answers as Dataverse is recorded to: over the Web API, the Organization service (sdkReferences) or the SDK of a
// plug-in or flow (sdkRead, secureInternal). A portal request keeps its own rules.
const answersRecorded = (c) => !c.portal && Boolean(c.dataverseHttpReader || c.sdkReferences || c.sdkRead);
// The query options other than the UnMaskedData optional parameter (case-sensitive, as on every read).
const withoutUnmasked = (params) => {
  const rest = new URLSearchParams(params);
  rest.delete('UnMaskedData');
  return rest;
};
// A $deltatoken without a text starts the tracking of a table (live open21 option.*).
const startsTracking = (c) => readsNatively(c) && c.url.searchParams.get('$deltatoken')?.trim() === '';
const HIERARCHY_SETTING_COLUMNS = ['hierarchysecurityenabled', 'hierarchysecuritydepth'];
function assertNoSkip(url) {
  if (url.searchParams.has('$skip'))
    throw new DataError('Skip Clause is not supported in CRM', 400, 'UnsupportedQuery', { innerCode: '0x80060888' });
}
// Options a direct request takes and no read has a use for.
const DIRECT_OPTIONS = new Set(['api-version', 'feedRangeId']);
function checkQuery(url, { nativeSyntax = false, deferSkip = false, single = false, reading = false } = {}) {
  if (reading && (hasUnnamedOption(url) || url.searchParams.has('$id'))) throw redactedOption();
  for (const [name, value] of url.searchParams) {
    if (reading && DIRECT_OPTIONS.has(name)) continue;
    // A direct request names the query option fetchXml exactly (live cov-fetchxml param.lowercase).
    const known = ALLOWED_QUERY.has(name) && !(nativeSyntax && name === 'fetchxml');
    if (!known && !name.startsWith('@') && !(nativeSyntax && name === '' && !value))
      checkUnknownOption(url, name, { nativeSyntax, deferSkip, single });
  }
}
// An option the query does not allow: a native $skip waits for its own check, anything else is refused.
function checkUnknownOption(url, name, { nativeSyntax, deferSkip, single }) {
  if (nativeSyntax && name === '$skip') {
    if (!deferSkip) assertNoSkip(url);
    return;
  }
  if (name === '$search' && !single)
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

// $skiptoken names a page; offsets are (pageNumber - 1) * pageSize into the stable result order.
// A token that is not a paging cookie at all is read as malformed XML by Dataverse (0x80040201).
// A direct read refuses page 0 as FetchXML does and reads page 1 from the start, or after the row its cookie names (live
// cov3-odata-query paging.skiptokenPageOne.*).
function pageOffset(url, pageSize, native = false) {
  const text = url.searchParams.get('$skiptoken');
  if (text == null) return 0;
  const token = decodeQuerySkipToken(text);
  if (!token) throw invalid('Malformed XML', '0x80040201');
  if (native && token.pageNumber === 0) throw invalid('A non valid page number was received: 0', '0x80040203');
  if (native && token.pageNumber === 1) return 0;
  const offset = Number.isInteger(token.pageNumber) && token.pageNumber >= 2 ? (token.pageNumber - 1) * pageSize : -1;
  if (offset < 0) throw invalid('The $skiptoken is not valid.', '0x80060888');
  return offset;
}

// The primary id always travels with $select so paging and etags have it; the context URL keeps the caller's list.
function withIdSelect(select, idColumn, columns) {
  if (select == null || select === '*' || (columns ?? parseSelect(select))?.includes(idColumn)) return select;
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

const deltaLinkOf = (c, base, token) => linkOf(c, base, '$deltatoken', encodeDeltaToken(token), { raw: true });

// An alternate-key duplicate from the store answers the Web API's 412 Entity Key wording. fn may answer a promise (a store write on
// the asynchronous pipeline, data.mjs createRecordAsync); its rejection is translated the same way.
function translateKeyViolation(mapping, data, columnName, fn, labelOfKey) {
  try {
    const result = fn();
    return typeof result?.then === 'function'
      ? result.catch((error) => {
          throw keyViolation(mapping, data, columnName, error, labelOfKey);
        })
      : result;
  } catch (error) {
    throw keyViolation(mapping, data, columnName, error, labelOfKey);
  }
}
// The answer of CreateMultiple, UpdateMultiple and UpsertMultiple, whose rows are written in one statement: a value of an
// alternate key that exists, or that two targets share, is the failure of that statement (live open10 repeat.*, open12 key.*).
const bulkKeyViolation = () =>
  invalid(
    ' Sql error: The operation attempted to insert a duplicate value for an attribute with a unique constraint. CRM ErrorCode: -2147012606 Sql ErrorCode: -2146232060 Sql Number: 2601',
    '0x80073002',
  );
function keyViolation(mapping, data, columnName, error, labelOfKey) {
  if (error?.code !== 'DuplicateRecord' || !String(error.message).startsWith('A record that has the attribute values'))
    return error;
  const keys = mapping.alternateKeys ?? [];
  const key = keys.find((item) => columnsOfKey(item).every((name) => name in data)) ?? keys[0];
  if (!key) return error;
  if (columnName === null) return bulkKeyViolation();
  return duplicateKeyError(
    labelOfKey?.(key) ?? key.name ?? columnsOfKey(key).join('_'),
    columnsOfKey(key).map(columnName),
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

// Every column name a read of the table answers (system columns, lookups as _x_value, money companions, file parts), with money and date columns that imply a time-zone rule stamp.
function addColumnNames(name, definition, sourceDate, names, moneys, dateColumns) {
  const kind = fieldKind(definition);
  if (kind === 'virtual' || kind === 'partylist') return;
  // A date the platform stamps itself (createdon, modifiedon: valid for neither create nor update) implies no time-zone rule
  // (live cov9-writes/1797673579065 writes.r9-task-create-regarding-contact.item-form: a task without dates answers null).
  const stamped = [definition, sourceDate].some(
    (item) => item?.validForCreate === false && item?.validForUpdate === false,
  );
  if (
    !stamped &&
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

const EMPTY_PROJECTION = [
  ...EMPTY_SELECT.split('\r\n').slice(0, 2),
  '   at Microsoft.Crm.Extensibility.OData.EdmUtilities.PopulateSelectExpandClauseForQueryOptions(String selectClause, CustomQueryOptions queryOptions, String expandClause)',
].join('\r\n');
// Option values Dataverse refuses before it reads a collection: a bad maxpagesize (405), a repeated or non-positive $top,
// a $count other than true or false, and an empty $filter.
function assertRepeatedTop(url) {
  if (url.searchParams.getAll('$top').length > 1) {
    throw new DataError(
      "Query option '$top' was specified more than once, but it must be specified at most once.",
      400,
      'InvalidRequest',
      { innerCode: '0x80060888', route: true },
    );
  }
}
// A direct read answers the options it has no use for, then the first empty one, before it reads any other text.
const VALUED_OPTIONS = ['$filter', '$orderby', '$apply', '$top', '$skip', '$count'];
// The first of $search and $levels is named (live open20 pair.032).
function assertCollectionSearch(url) {
  assertSearchOrLevels(url.searchParams);
}
// A page token is read before every other option of a collection (live open5 pair.*.skiptoken).
function assertPageToken(url) {
  const token = url.searchParams.get('$skiptoken');
  if (token && !decodeTrackedToken(token)) pageOffset(url, 1, true);
}
function assertOptionValues(url) {
  for (const [name, value] of url.searchParams)
    if (VALUED_OPTIONS.includes(name) && (VALUED_OPTIONS.indexOf(name) < 3 ? value.trim() : value) === '')
      throw invalid(`The value for OData query '${name}' cannot be empty.`, '0x80060888');
}
function assertPageSize({ prefer, portal, dataverseHttpReader }) {
  if (prefer.maxPageSizeInvalid || (prefer.maxPageSizeNegative && (portal || !dataverseHttpReader)))
    throw pageSizeError();
}
function assertCollectionOptions(c) {
  const { url } = c;
  const ordered = readsNatively(c);
  // Live open5 size.top.*: the repeated option first.
  if (ordered) assertRepeatedTop(url);
  assertPageSize(c);
  if (!ordered) assertRepeatedTop(url);
  if (ordered)
    whileReading(() => {
      assertCollectionSearch(url);
      assertPageToken(url);
      assertOptionValues(url);
    });
  else assertTopAndCount(url);
  if (c.dataverseHttpReader && !c.portal && url.searchParams.get('$select') === '' && !url.searchParams.get('$expand'))
    throw invalid(EMPTY_SELECT, '0x80060888');
  assertFilterText(url);
}
function assertFilterText(url) {
  if (url.searchParams.get('$filter')?.trim() === '')
    throw invalid("The value for OData query '$filter' cannot be empty.", '0x80060888');
}

// A refusal raised while the service still reads the request carries no error annotation, whatever its code.
function whileReading(read) {
  try {
    return read();
  } catch (error) {
    if (error instanceof DataError) error.details = { ...error.details, unannotated: true };
    throw error;
  }
}
function assertTopAndCount(url) {
  parseDataverseTop(url.searchParams.get('$top'));
  const count = url.searchParams.get('$count');
  if (count != null && !/^\s*(?:true|false)\s*$/.test(count))
    throw invalid(`'${count}' is not a valid count option.`, '0x80060888');
}

// Change tracking refuses the query options Dataverse refuses; the message is the documented one.
function assertTrackable(c) {
  for (const name of TRACKING_REJECTS) if (c.url.searchParams.has(name)) throw trackingRefusal(name);
}
const trackingRefusal = (name) =>
  new DataError(
    `The "${name}" query parameter isn't supported when Change Tracking is enabled.`,
    501,
    'NotImplemented',
    {
      httpStatus: 501,
      innerCode: '0x8006088a',
    },
  );

function collectFetchOperands(child, frame, named) {
  if (child.name !== 'condition' && child.name !== 'order') return;
  const ordered = child.name === 'order';
  const { attribute, valueof, entityname } = child.attrs;
  if (attribute) named.push({ frame, entityname, attribute, ordered });
  if (!valueof) return;
  // valueof names a column of another link with the alias before it.
  const dot = valueof.indexOf('.');
  if (dot < 0) named.push({ frame, entityname, attribute: valueof, ordered });
  else named.push({ frame, entityname: valueof.slice(0, dot), attribute: valueof.slice(dot + 1), ordered });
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

// Views and SQL consume this cookie to build @odata.nextLink even when the caller filters annotations.
const includePagingCookie = (c) => c.include && ((name) => name === PAGING_COOKIE || c.include(name));

// The more-records annotation (when included) and the paging cookie of a FetchXML page.
function addFetchPagingAnnotations(c, body, fetched, info) {
  const cookie = fetchPagingCookie(c, fetched, info);
  if (cookie != null) body[`@${PAGING_COOKIE}`] = cookie;
  if (fetched.more_records && c.include?.(MORE_RECORDS)) body[`@${MORE_RECORDS}`] = true;
}
// The paging cookie is answered without a Prefer header; a direct read's include list without it leaves it out (live
// cov-fetchxml annot.totalcount-filter).
function fetchPagingCookie(c, fetched, info) {
  const native = Boolean(c.dataverseHttpReader) && !c.portal;
  if (!fetched.more_records || (native && c.include && !c.include(PAGING_COOKIE))) return null;
  if (fetched.paging_cookie) return webApiPagingCookie(fetched.paging_cookie, Number(info.page ?? 1));
  // A page the platform cannot resume by cookie (a join or an aggregate) still answers one, empty, naming page 2 for the first
  // page and the requested page after it (live q17 p.fetch.17, .215, r.1.113).
  if (fetched.paging_cookie != null || !native) return null;
  const page = Number(info.page ?? 1);
  return `<cookie pagenumber="${page > 1 ? page : 2}" pagingcookie="" istracking="False" />`;
}

// A lookup a cross-applied link reads goes by its schema name with neither its table nor its name (live cov-fetchxml
// link.crossapply-annotated): the formatted name leaves, the table is answered null. Only a lookup is written with its
// table. Returns the keys of those lookups.
function blankAppliedLookups(read, info) {
  const keys = [];
  for (const column of info.columns ?? []) {
    const applied =
      column.alias != null && !column.aliased && !column.key.includes('.') && column.key !== column.attribute;
    if (!applied || !Object.hasOwn(read, `${column.key}${LOOKUP_LOGICAL}`)) continue;
    delete read[`${column.key}${FORMATTED}`];
    delete read[`${column.key}${LOOKUP_LOGICAL}`];
    keys.push(column.key);
  }
  return keys;
}
// The null table of those lookups, just before each value.
function withNullTables(row, keys) {
  if (!keys.length) return row;
  const out = {};
  for (const [name, value] of Object.entries(row)) {
    if (keys.includes(name)) out[`${name}${LOOKUP_LOGICAL}`] = null;
    out[name] = value;
  }
  return out;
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

// The columns of the first row are the answer's $select: a row without one, of a query without an aggregate, cannot be
// written (live q17 reduction x.1.861, x.1.936: a null group; open5 columns.*Attribute.no.distinct). A distinct query
// states the root columns it names (live open6 first.*.no.distinct).
function assertFetchProjection(c, info, [first]) {
  if (
    c.dataverseHttpReader &&
    !c.portal &&
    !(info.distinct && info.columns.some((column) => !column.aliased && column.alias == null)) &&
    first &&
    !Object.values(first).some((value) => value != null) &&
    !info.columns.some((column) => column.aggregate)
  )
    throw invalid(EMPTY_PROJECTION, '0x80060888');
}

function addFetchLinkAnnotations(c, body, info) {
  if (!c.include) return;
  for (const { alias, to } of info.rootLinks ?? []) {
    const term = alias + '.OData.Community.Display.V1.CurrentEntityField';
    if (to && c.include(term)) body['@' + term] = to;
  }
}

function fetchXmlColumns(mapping, info, native = false) {
  // A direct Dataverse HTTP read lists an aliased root column by its attribute name; an order column the query adds is
  // listed apart (nativeFetchColumns).
  const columns = (info.columns ?? [])
    .filter((col) => col.alias == null && (native || !col.aliased) && !col.aggregate && !col.orderAdded)
    .map((col) => col.attribute)
    .filter((name, index, all) => all.indexOf(name) === index);
  if (!info.aggregate && !info.distinct && !columns.includes(mapping.idColumn)) columns.push(mapping.idColumn);
  return columns;
}

// Some seeded tables have a CSDL entity set but no public direct retrieve handler.
// Solution mappings, navigation reads and local SDK queries keep their own dispatch.
function assertStandardRead(c, method) {
  if (!c.dataverseHttpReader || c.portal || c.beforeMainRead) return;
  const table = c.mapping.logicalName;
  // A platform table the relationships imply has no Solution mapping of its own either (fileattachment).
  if (!c.mapping.standardTable && !c.mapping.inferred) return;
  // A key that is no GUID is refused before the message is looked up (live cov8-writes/1797664601445
  // writes.r8-chunked-upload-multi-chunk-206.out-of-order.attachment: fileattachments(null) answered the query syntax fault).
  const key = String(c.route?.key ?? '');
  if (method === 'Retrieve' && !key.includes('=') && !GUID_TEXT.test(key.trim())) return;
  if (lacksReadProcessor(table, method))
    throw invalid(
      `The '${method}' method does not support entities of type '${table}'. MessageProcessorCache returned MessageProcessor.Empty. `,
      '0x80040800',
    );
  if (table === 'sourcecontrolcomponentpayload' && c.mapping.standardTable)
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

const invalidLink = (value) =>
  invalid(
    `The supplied reference link -- ${value} -- is invalid. Expecting a reference link of the form /entityset(key).`,
    '0x80060888',
  );
// A link under another service: the record reader resolves a bind against the service root and refuses it there.
const outsideService = (c, link) =>
  payloadFault(`Microsoft.Crm.CrmException: AbsoluteUri - ${link} should contain ServiceRouteUri - ${serviceRoot(c)}`, {
    set: payloadEntitySet(c.method, c.route),
    position: 'record',
    reason: 'bind-origin',
    nosniff: true,
  });
const serviceRoot = (c) => `${c.origin}/api/data/${c.version}`;
// The first path segment of a link, and whether another one follows. A quoted key may hold any character; an escaped
// quote ('') reads as two adjacent quoted runs, which matches the same texts with the same groups.
const LINK_PATH = /^([^/(]*)(?:\(((?:'[^']*'|[^()'])*)\))?(\/?)(.*)$/s; // NOSONAR: anchored, and (.*)$ with /s matches any rest, so the greedy first try succeeds: linear

// The decoded path of a link below the service root; a percent sign that starts no escape stays as it is.
function linkPath(text) {
  const { pathname } = new URL('https://service/' + text.replace(/^\//, ''));
  return decodeEscapes(pathname).slice(1);
}
// A key that holds a percent sign outside a quoted text: the key reader stops at the sign, or at the first token before it
// that belongs to no list of values (live 2026-12-17). Null when it reads the key.
function strayPercent(key) {
  let last = ',';
  for (const { text, position } of keyTokens(key)) {
    const kind = keyTokenKind(text);
    const refused = (message) => invalid(`${message} at position ${position} in '(${key})'.`, '0x80060888');
    if (text === '%') return refused("Syntax error: character '%' is not valid");
    const separated = last === ',' || last === '=';
    if (!separated && kind !== ',' && !(kind === '=' && last === 'name')) return refused("')' or ',' expected");
    if (text === '{') return invalid('Found an unbalanced bracket expression.', '0x80060888');
    if (text === "'")
      return invalid(
        `There is an unterminated string literal at position ${key.length + 2} in '(${key})'.`,
        '0x80060888',
      );
    last = kind === 'other' ? 'value' : kind;
  }
  return null;
}
/** The row an @odata.bind names: a URL of this service, absolute or relative to its root, as its URI parser reads it. */
function bindReference(c, value, mappingOf, assertLinkSegment) {
  if (!c.dataverseHttpReader || c.portal) {
    if (value === '') throw invalidLink(value);
    return refOf(value);
  }
  const link = String(value);
  let text = link;
  if (/^https?:\/\//i.test(link)) {
    if (!link.toLowerCase().startsWith(serviceRoot(c).toLowerCase())) throw outsideService(c, link);
    text = link.slice(serviceRoot(c).length);
  }
  if (/^\$\d+$/.test(text))
    throw invalid(`Content-ID Reference: '${text}' does not exist in the batch context`, '0x80060888');
  const path = linkPath(text);
  if (!path.trim()) throw invalidLink(link);
  const [, set, key, , rest] = LINK_PATH.exec(path) ?? [];
  const mapping = mappingOf(set ?? path);
  // A text without its closing quote leaves the whole key in the rest.
  const given = key ?? /^\((.*)\)/s.exec(rest ?? '')?.[1];
  const stray = given?.includes('%') && strayPercent(given);
  if (stray) throw stray;
  if (key && rest) assertLinkSegment(mapping, /^[^/(]*/.exec(rest)[0]);
  if (!key || rest) throw invalidLink(link);
  const ref = refOf(`${set}(${key})`);
  if (!ref.id.includes('=') && (key.includes('{') || !GUID_TEXT.test(key.trim())))
    throw invalid('Bad Request - Error in query syntax.', '0x80060888');
  return ref;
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

// The page size a direct read of one row, its links or its number echoes although it pages nothing (live open7 place.*),
// unless the $top asks for no more than a page (live open44 page.*).
function echoedPage(c) {
  if (!c.dataverseHttpReader || c.portal) return appliedHeader(c.prefer);
  const maxPageSize = cappedPage(c.prefer);
  const top = c.url.searchParams.get('$top');
  return appliedHeader(
    { ...c.prefer, maxPageSize, representation: false },
    { paged: top == null || maxPageSize == null || Number(top) > maxPageSize },
  );
}

// The answer states the options as they were written; the query reads their plain text, from c.url.
function keepOptions(c, { expand, select }, texts) {
  c.written ??= c.url;
  c.context = optionContext({ select, expand });
  c.selectedMembers = select.members;
  c.bound = readExpansions(expand);
  c.url = new URL(c.written);
  const { searchParams } = c.url;
  if (searchParams.get('$skiptoken') === '') searchParams.delete('$skiptoken');
  if (searchParams.has('$count')) searchParams.set('$count', searchParams.get('$count').trim());
  for (const [name, text] of Object.entries(texts)) {
    if (text) searchParams.set(name, text);
    else searchParams.delete(name);
  }
}

// How the read collection's rows are written; whether the caller's options project them.
function markCollectionShape(c, select, apply) {
  // With no column to name, the platform reads every one and writes those that hold a value.
  // Beside an expanded lookup it names the key.
  const unnamed = select.named && !select.star && !select.columns.length && c.bound.every((item) => item.many);
  const projected = c.written.searchParams.has('$select') || c.written.searchParams.has('$expand');
  // The rows of a navigation are written that way for a star too, with their version.
  c.valuesOnly = unnamed || Boolean(apply) || (select.star && Boolean(c.navigation));
  c.valuesByRow = Boolean(apply);
  c.unversioned = unnamed || Boolean(apply && !projected);
  // A filter written as $apply reads no expansion.
  if (apply && !apply.grouped) {
    c.bound = [];
    c.url.searchParams.delete('$expand');
  }
  return projected;
}

// The context lists a principal's owner key after the columns (live cov2-fetchxml std.systemuser-team-intersect).
function withPrincipalKey(names, row) {
  if (typeof row.ownerid !== 'string' || names.includes('ownerid')) return names;
  const at = names.findIndex((name) => name.endsWith('()'));
  return at < 0 ? [...names, 'ownerid'] : [...names.slice(0, at), 'ownerid', ...names.slice(at)];
}
// A user or team is a principal, whose key the Web API reads with every other column.
function shapePrincipalKey(c, mapping, formatted) {
  if (!c.dataverseHttpReader || c.portal || !['systemuser', 'team'].includes(mapping.logicalName)) return;
  const id = formatted[mapping.idColumn];
  if (id != null && formatted.ownerid === undefined) formatted.ownerid = id;
}

// The columns a list is ordered by and does not select.
function onlyOrdered(c, selected) {
  const order = c.url.searchParams.get('$orderby');
  if (!selected || !order) return [];
  return order
    .split(',')
    .map((term) => term.trim().split(/\s/, 1)[0])
    .filter((name) => !selected.includes(name));
}

// A reference to a user or a team is empty, and one to an owner has no key (live open21 ref.*).
function referenceTo(c, item, target, id) {
  const principal = target.logicalName === 'systemuser' || target.logicalName === 'team';
  if (item.navigation === 'ownerid')
    return {
      '@odata.type': `#Microsoft.Dynamics.CRM.${target.logicalName}`,
      '@odata.id': `${c.origin}/api/data/${c.version}/owners()`,
    };
  return principal ? null : { '@odata.id': entityUrl(c.origin, c.version, target.entitySet, id) };
}

// Expansions are written after the columns, each with its link, in the order they were asked for.
function writtenLast(row, navigation) {
  const value = row[navigation];
  for (const key of Object.keys(row)) {
    if (key.split('@')[0] !== navigation) continue;
    const member = row[key];
    delete row[key];
    row[key] = member;
  }
  return value;
}

// An expanded owner: its version, its key and, when it is linked, its links.
function expandedOwner(value, target) {
  const { '@odata.etag': etag, ownerid } = value;
  const links = Object.entries(value).filter(([name]) => name.includes('@') && name !== '@odata.etag');
  return {
    ...(etag ? { '@odata.etag': etag } : {}),
    ownerid: ownerid ?? value[target.idColumn],
    ...Object.fromEntries(value['@odata.editLink'] ? links : []),
  };
}

function parentOf(mapping, id, rel) {
  if (!rel || rel.intersect) return undefined;
  const typeCode = mapping.dataverseMetadata?.ObjectTypeCode ?? objectTypeCode(mapping.logicalName);
  return { id, attribute: rel.to, typeCode };
}

function heldValues(c, row) {
  if (!c.valuesOnly) return row;
  const held = heldColumns(
    c.valuesByRow ? {} : c,
    row,
    (c.bound ?? []).map((item) => item.navigation),
  );
  if (c.unversioned) delete held.versionnumber;
  return held;
}

// A cookie that names the last row's order columns resumes only the order it was written for (live cov-odata-query
// paging.skiptoken.otherOrder).
const orderColumnName = (path) => /^_(.+)_value$/i.exec(path)?.[1] ?? path;
function assertCookieOrder(cookie, orderText) {
  if (!cookie?.orderValues || !orderText?.trim()) return;
  const order = parseOrderBy(orderText, { nativeSyntax: true });
  if (order.some((item) => item.path.length !== 1)) return;
  const named = Object.keys(cookie.orderValues).map((name) => name.toLowerCase());
  const id = cookie.idColumn?.toLowerCase();
  // A lookup, a choice and a yes/no column are named in the cookie by their name column (orderCookieColumn).
  const ordered = new Set(
    order
      .flatMap((item) => {
        const name = orderColumnName(item.path[0]).toLowerCase();
        return [name, name + 'name'];
      })
      .filter((name) => name !== id),
  );
  // A column the cookie may leave out (a secured one) is no mismatch; one it names that the order does not is.
  if (named.some((name) => !ordered.has(name)))
    throw invalid('Order by columns do not match those in paging cookie.', '0x80041129');
}

// The cookie's row element names a column of the table it pages: one the table lacks, such as a collection's cookie sent
// to a navigation of another table, is the attribute lookup's refusal (live cov10-odata-query
// paging.doublyEncodedCookieOnCollection.navigation.once).
function assertCookieIdColumn(cookie, mapping) {
  const name = cookie?.idColumn;
  if (name == null || name === mapping.idColumn || Object.hasOwn(columnsOf(mapping), name)) return;
  throw new DataError(
    `'${mapping.logicalName}' entity doesn't contain attribute with Name = '${name}' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).`,
    400,
    'InvalidFetchXml',
    { innerCode: '0x80041103', entity: mapping.logicalName, attribute: name },
  );
}

// The row a page resumes after: a tracked mark's last version, or a cookie's last row in its order.
// Whether a continuation's $top limits the new page alone rather than the combined result:
// - a parent-scoped expansion cookie resumes the related set after the last child, and a $top within the page size limits
//   the new page (live open8 related.children.top; not written as <=: a missing or unreadable $top, null or NaN, is within
//   the page size);
// - a direct continuation read without a page size takes its $top for this page (live cov13-odata-query
//   collection.appended.topNoPrefer: three rows after the cookie's row, where a page size of 2 left one of the three).
function pageAloneTop(c, cookie, { after, authoredTop, pageSize, direct }) {
  if (direct && after != null && authoredTop != null && continuationSize(c, c.mapping) == null) return true;
  const related = c.navigation && !c.navigation.links && cookie?.parentId;
  const topBeyondPage = authoredTop > pageSize;
  return Boolean(related && !topBeyondPage && sameId(c.navigation.parent.id, cookie.parentId));
}
const EMPTY_ID = '00000000-0000-0000-0000-000000000000';
function resumeAfter(mark, cookie, joined) {
  if (mark?.row)
    return { id: mark.row.id, values: { versionnumber: mark.row.version, partitionid: mark.row.partition } };
  // The place before every row of the next version.
  if (mark)
    return mark.last ? { id: EMPTY_ID, values: { versionnumber: String(mark.last + 1), partitionid: '' } } : null;
  return cookie?.lastId && (cookie.countOfRecords === undefined || joined)
    ? { id: cookie.lastId, values: { ...cookie.orderValues, [cookie.idColumn]: cookie.lastId } }
    : null;
}

// A write that fills a date column of the table itself, of any behaviour, stores the rule version of the time zone of the user
// who writes (recorded 2027-01-01, two runs in each of two environments). Audit timestamps do not count, the version stays when
// the dates are emptied, and a version that the client sends is kept. `input` is the whole row after the write and `previous` the
// row before it. A seeded or portal row can hold dates without a version: its reader sees the one of UTC, and an
// organization write of its other columns stores that one.
function timeZoneOnWrite(mapping, input, columns, { previous, ruleVersion }) {
  if (isElastic(mapping) || mapping.isVirtual || mapping.tableType === 'Virtual') return {};
  const sent = input.timezoneruleversionnumber;
  if (sent != null && !isDeepStrictEqual(sent, previous?.timezoneruleversionnumber)) return {};
  const filled = columns.dates().filter((name) => input[name] != null);
  if (filled.some((name) => !isDeepStrictEqual(input[name], previous?.[name])))
    return { timezoneruleversionnumber: ruleVersion() };
  return filled.length && sent == null ? { timezoneruleversionnumber: timeZoneRuleVersion() } : {};
}

// Where a tracked page ends, for the next one to resume after. A version names its row alone unless rows share it (the
// portal and imported data do not count by the organization's versions) or the row has none; then the row's key tells them
// apart, on an elastic table with its partition.
function trackedMark(rows, id, order) {
  const lastOf = (column) => order?.find(({ name }) => name === column)?.last;
  const version = lastOf('versionnumber');
  const versionOf = ({ versionnumber: stored }) => Number(isExactNumeric(stored) ? stored.value : stored);
  const own = version ? Number(version) : 0;
  if (own && Number.isSafeInteger(own) && rows.filter((row) => versionOf(row) === own).length < 2) return String(own);
  return trackedRowMark(version, id, lastOf('partitionid'));
}

// The request without its $select list, which formats every column of a row.
function wholeRowContext(c) {
  const url = new URL(c.url);
  url.searchParams.delete('$select');
  return { ...c, url };
}

// The changed row of an elastic table's delta: its columns with a value, without the owning user and team.
function elasticChange(row) {
  const left = (name) => row[name] == null || name === '_owninguser_value' || name === '_owningteam_value';
  return Object.fromEntries(Object.entries(row).filter(([key]) => key.startsWith('@') || !left(key.split('@', 1)[0])));
}

// The changes a delta page delivers, from the place its cookie names: a row's own version, or how many entries the pages
// before it covered, counted from the version the delta ends at (a deleted row has no version of its own).
function deltaWindow(entries, { max, last }) {
  const versionOf = (entry) => (entry.deleted ? null : entry.version);
  const owned = (version) => entries.filter((entry) => versionOf(entry) === version).length === 1;
  const start = last > max ? last - max : entries.findIndex((entry) => versionOf(entry) === last) + 1;
  return {
    start,
    markOf: (index) => {
      const version = versionOf(entries[index]);
      return version != null && version <= max && owned(version) ? version : max + index + 1;
    },
  };
}

// The counts of a direct $apply page use the collection limit of the grouped table.
function writeApplyCounts(c, body, counted, total, cap) {
  if (counted) body['@odata.count'] = Math.min(total, cap);
  if (c.include?.(RECORD_COUNT)) body[`@${RECORD_COUNT}`] = counted ? Math.min(total, cap) : -1;
  if (c.include?.(RECORD_LIMIT)) body[`@${RECORD_LIMIT}`] = counted ? total > cap : false;
}

// Full metadata states every row's address, which a row without its key has none of (live open32 distinctFull.*).
function assertDistinctKeys(c, mapping, fetched, nativeColumns) {
  if (
    nativeColumns &&
    fullMetadata(c) &&
    fetched.columns.distinct &&
    fetched.entities.some((row) => row[mapping.idColumn] == null)
  )
    throw new DataError(
      `Key property '${mapping.idColumn}' of type 'Microsoft.Dynamics.CRM.${mapping.logicalName}' is null. Key properties cannot have null values.`,
      400,
      'InvalidRequest',
      { innerCode: '0x80060888', nosniff: false },
    );
}

function dropRowColumn(row, key, dropped) {
  for (const name of Object.keys(row)) {
    if (name.split('@')[0] !== key) continue;
    delete row[name];
    if (name === key) dropped.set(row, [...(dropped.get(row) ?? []), key]);
  }
}

// A decimal column's padded digits are gone once the JSON was parsed: -1000.0000000000 is -1000.0 (live q17 p.fetch.25).
function reparseNumbers(row) {
  for (const [key, value] of Object.entries(row)) {
    if (!isExactNumeric(value) || !/[.]/.test(value.lexeme ?? value.value)) continue;
    const number = Number(value.value);
    row[key] = Number.isSafeInteger(number)
      ? fixedScaleNumeric(number, 1, 'Literal')
      : lexicalNumeric(number, roundTripDouble(number));
  }
}

// The service cannot read back a row created through a navigation.
function relatedAnswer(c) {
  if (c.prefer.representation)
    throw new DataError(
      "Unable to cast object of type 'Microsoft.Crm.Metadata.EntityMetadata' to type 'Microsoft.Crm.Metadata.XrmMetadataEntityMetadata'.",
      500,
      'InternalError',
      { httpStatus: 500, innerCode: '0x0' },
    );
  return { status: 204 };
}

// The .NET type the service names for a JSON value it read.
function clrTypeName(value) {
  if (typeof value === 'string') return 'System.String';
  if (typeof value === 'boolean') return 'System.Boolean';
  return Number.isInteger(value) ? 'System.Int32' : 'System.Double';
}

// The row's own id is never written: every value is refused.
function writeOwnId(c, key, value) {
  if (value === null) throw invalid('Invalid type for entity id value');
  if (!GUID_TEXT.test(String(value)))
    throw invalid(`Property value '${value}' of attribute '${c.mapping.idColumn}' is not a Guid`, '0x80060888');
  if (!sameId(value, parseKey(c.route.key)?.id ?? key().row[c.mapping.idColumn]))
    throw invalid('Entity Id must be the same as the value set in property bag');
  // The platform reads the id sent as text and cannot convert it (live open44 write.*.key.*).
  key();
  const { idColumn, logicalName } = c.mapping;
  throw invalid(
    `Error converting attribute value to Property: Attribute [${idColumn}], Attribute type [primarykey] of Entity [${logicalName}] with value of type [System.String]: [System.InvalidCastException: Specified cast is not valid.${KEY_CONVERTER_FRAMES}]`,
    '0x80044354',
  );
}

// A file column is not written as a property.
function refuseFileWrite(value) {
  if (value === null) throw invalid('Validate the request.', '0x80060888');
  throw new DataError('Object reference not set to an instance of an object.', 500, 'InternalError', {
    innerCode: '0x0',
  });
}

function assertUnversionedWrite(c) {
  if (c.headers['if-match'] || c.headers['if-none-match'])
    throw new DataError('Versioning is not supported at property level.', 405, 'MethodNotAllowed', {
      httpStatus: 405,
      innerCode: '0x80060888',
    });
}

// The links of a collection are told apart by $id; a value that is no link is refused whatever the request does.
function assertLinkOption(c) {
  const id = c.url.searchParams.get('$id');
  if (
    id != null &&
    !parseEntityReference(
      id
        .trim()
        .replace(/^https?:\/\/[^/]+/i, '')
        .replace(/^\/?api\/data\/v\d+\.\d+\//i, ''),
    )
  )
    // Refused by routing: one REQ_ID and no nosniff (live open25 refs.006, link.006).
    throw new DataError(`The value of $id '${id}' is invalid.`, 400, 'InvalidRequest', {
      innerCode: '0x80060888',
      route: true,
    });
}

// The columns a FetchXML answer holds under an alias of their own, its groups included.
const renamedColumns = (info) => (info.columns ?? []).filter((column) => column.aliased && column.aggregate == null);
function maskRenamed(fs, c, out, { key, entity, attribute }, view, recordId) {
  if (out[key] == null) return;
  const value = fs.maskValue(c.user, entity, attribute, out[key], view, recordId);
  if (value === out[key]) return;
  out[key] = value;
  for (const name of Object.keys(out)) if (name.startsWith(`${key}@`)) delete out[name];
}

// The groups and aggregates of a read come from rows that hold a hidden value only where a field share reveals it (recorded
// 2026-12-23, two runs), under aliases that may repeat the name of a hidden column: only the masking rules are left to apply,
// to groups, amounts and counts alike, as text without a formatted value (recorded 2026-12-24, two runs). An amount that no
// value went into stays 0: fetched, the row as the query answered it, knows those. zeroOf(column): whether a missing amount is
// such a 0.
function maskGroups(fs, c, row, info, { fetched, zeroOf }) {
  const view = { unmask: c.unmasked === true, single: false };
  const out = { ...row };
  for (const column of info.columns ?? []) {
    const { key, entity, attribute, aggregate } = column;
    if (out[key] == null && zeroOf(column)) out[key] = 0;
    else if (out[key] != null && !(aggregate && isValueless(fetched, key))) {
      const mask = fs.resultMask?.(c.user, entity, attribute, view);
      if (!mask) continue;
      out[key] = mask(out[key]);
      delete out[`${key}${FORMATTED}`];
    }
  }
  return out;
}

// The lower-case foreign columns leave every row; the names each row held a value under.
function dropForeignColumns(rows, foreign) {
  const dropped = new Map();
  for (const { key } of foreign)
    if (key === key.toLowerCase()) for (const row of rows) dropRowColumn(row, key, dropped);
  return dropped;
}

// The headers of a FetchXML answer; a Web API answer with linked columns has its numbers read again.
function fetchHeaders(c, mapping, rows, xml, webApi) {
  // Only a FetchXML with a link-entity answers its JSON type with charset=utf-8; over the Web API only when a row holds a
  // linked column (live q17: 72 of 72 such answers, none of 1,902 others).
  const headers = {};
  const linkedColumns = webApi
    ? rows.some((row) => Object.keys(row).some((key) => key.includes('.') && !key.includes('@')))
    : /<link-entity\b/i.test(xml);
  if (linkedColumns) headers['Content-Type'] = LINKED_JSON_TYPE;
  // That answer is parsed and written again: its decimals are doubles and its text is not escaped (dataverseJson).
  if (webApi && linkedColumns) rows.forEach(reparseNumbers);
  const applied = webApi
    ? preferenceApplied(
        {
          ...c.prefer,
          representation: false,
          maxPageSize: cappedPage(c.prefer, mapping),
        },
        { paged: !storedQueryWithinTop(c) },
      )
    : c.prefer.annotations && preferenceApplied({ annotations: c.prefer.annotations });
  if (applied) headers['Preference-Applied'] = applied;
  return headers;
}
// A stored query whose $top fits in one page is not paged, as a collection's is not (live cov3-odata-query
// views.userQueryWithOptions).
function storedQueryWithinTop(c) {
  const params = c.url?.searchParams;
  if (!params?.has('$top') || !(params.has('savedQuery') || params.has('userQuery'))) return false;
  return !(Number(params.get('$top')) > c.prefer?.maxPageSize); // NOSONAR: <= differs when $top is not a number or no page size is preferred (NaN, undefined)
}

// The ids a CreateMultiple write answers: the plug-in output parameter when the pipeline has one.
function createdIds(result) {
  const outputs = result.outputParameters?.values;
  if (!outputs) return result.ids;
  if (!Object.hasOwn(outputs, 'Ids')) return undefined;
  if (outputs.Ids?.$type !== 'GuidArray' || !Array.isArray(outputs.Ids.values))
    throw new DataError('CreateMultiple output Ids requires a typed Guid array.', 501, 'LocalPluginOutputUnsupported');
  return outputs.Ids.values.map((value) => (typeof value === 'string' ? value : value.value));
}

// The document of a FetchXML query; malformed XML is an invalid request.
function parsedFetchXml(xml) {
  try {
    return parseXmlDocument(xml);
  } catch (cause) {
    if (cause.code === 'InvalidRequest') throw invalid('Invalid XML.', '0x80040201');
    throw cause;
  }
}
// A page Prefer odata.maxpagesize sizes carries the paging annotations its include list names (live cov4-fetchxml
// prefer.maxpagesize-with-annotations*); $top beside the query answers rows without them (combo.top-with-paging-annotations).
function addProjectedPagingAnnotations(c, body, fetched, info, { paged, besideFetch }) {
  const topped = besideFetch && c.url.searchParams.has('$top');
  if ((!paged || c.include) && !topped) addFetchPagingAnnotations(c, body, fetched, info);
}
// A DELETE of a row that is not there: some standard tables answer it as done, an activity names its base table.
function missingDelete(c, mapping, key) {
  const http = c.dataverseHttpReader && !c.portal;
  if (http && !key.alternate && deletesAbsentRow(mapping.logicalName)) return;
  const named = deleteNotFoundName(mapping.logicalName);
  if (http && !key.alternate && named !== mapping.logicalName)
    throw new DataError(`Entity '${named}' With Id = ${key.text} Does Not Exist`, 404, 'NotFound', {
      id: key.text,
      innerCode: '0x80040217',
    });
  throw missingByKey(c, mapping, key);
}
// A stored query takes its fixed list of options before any is read (live cov-odata-query views.savedQuery.skip,
// .apply). UnMaskedData is not on it beside FetchXML (recorded 2026-12-24, two runs); beside a saved or user query it is not
// recorded and stays allowed.
function assertCollectionReadOptions(c, url, params) {
  const besideFetch = params.has('fetchXml') || params.has('fetchxml');
  if (readsNatively(c)) assertBesideStoredQuery(besideFetch ? params : withoutUnmasked(params), {});
  checkQuery(url, { nativeSyntax: true, reading: true });
}
// The row that a target of an elastic bulk request names, in the partition it names; `text` is its key, null without one.
function elasticTarget(c, target) {
  const { mapping } = c;
  const reference = target['@odata.id'] == null ? null : refOf(target['@odata.id']);
  if (reference && reference.set !== mapping.entitySet) throw invalid('The target does not belong to the bound table.');
  const text = reference?.id ?? target[mapping.idColumn];
  const alternate = text == null ? null : parseKey(text)?.alternate;
  return { text, item: { ...c, partitionId: alternate?.partitionid ?? target.partitionid ?? null } };
}

// Runs `write` for one target and keeps its answer or its refusal in the outcome.
async function elasticOutcome(outcome, write) {
  try {
    outcome.value = await write();
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    outcome.error = error;
  }
}

const everyRow = () => true;
// The row lists kept for callers (rowsOfCaller): tables from this size on, and this many row references together.
const KEPT_ROWS_FROM = 200;
const KEPT_ROWS = 2_000_000;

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
  definitionsRevision = () => null,
}) {
  // SYSTEM and a local backend profile with explicit grants are not limited by the roles of the user a write names
  // (local-organization-service.mjs checks their grants).
  const authorize = (c, entity, operation, mapping, row) =>
    c.rolesApply === false ? undefined : principals.authorize({ user: c.user, entity, operation, row, mapping });
  // A missing table privilege (0x80040220) is refused at the stage native refuses it (recorded native privilegeSecond):
  // a Create after PreValidation, a Retrieve or RetrieveMultiple after PreOperation, an Update or Delete before any
  // step. Answers the refusal to raise later, or null; any other authorization failure throws at once.
  const privilegeRefusal = (c, entity, operation, mapping, row) => {
    try {
      principals.authorize({ user: c.user, entity, operation, row, mapping, privilegeOnly: true });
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
  // The access check of a create: the caller's Create reaches a row of this owner (the named one, else the caller). It is part
  // of the security checks, which the PreValidation steps precede (Learn: Event framework), so it reads the owner they leave.
  // The privilege comes first, then the named owner has to read the table, then the row is within reach (recorded).
  const authorizeCreatedRow = (c, mapping, data) => {
    if (c.rolesApply === false) return;
    const owner = ownerOf(data);
    const request = { user: c.user, entity: mapping.logicalName, operation: 'create', mapping };
    if (owner && guidKey(owner.id) !== guidKey(c.user.systemuserid)) {
      principals.authorize({ ...request, privilegeOnly: true });
      assertOwnerReads(c, mapping, owner, true);
    }
    principals.authorize({ ...request, owner });
  };
  // With steps on the Create the owner is checked as they leave it: after PreValidation, and once more in the operation
  // (settleOwner), after PreOperation (recorded).
  const deferCreatedRow = (c, mapping, data) => {
    const steps = messageStepsRun(c, mapping, 'create');
    if (!steps) authorizeCreatedRow(c, mapping, data);
    createOwnerChecks.set(data, steps ? (target) => authorizeCreatedRow(c, mapping, target) : null);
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
  // A write answers with its own row, also with what a plain read does not show yet (dataverse-unpublished.mjs).
  const asWritten = (c) => ({ ...c, unpublished: true });
  const filterOf = (c, mapping) =>
    principals.readFilter({
      user: c.user,
      entity: mapping.logicalName,
      mapping,
      unpublished: c.unpublished,
    }) ?? null;
  // Row filter for every table a query reads: root, $expand, navigation $filter/$orderby and link-entity. Those tables are
  // read-authorized up front (assertQueryMembers, fetchXmlPage), so an empty table still answers 403; this trims rows.
  // The row a request reads by its id (`readId`) passes the filter of a single read.
  const rowsFilterOf = (c, readId = null) => {
    const filterFor = (single) => {
      const filters = new Map();
      return (name) => {
        if (!filters.has(name))
          filters.set(
            name,
            principals.readFilter({ user: c.user, entity: name, single, unpublished: c.unpublished }) ?? everyRow,
          );
        return filters.get(name);
      };
    };
    const [listed, read] = [filterFor(false), filterFor(true)];
    const isRead = (name, row) => readId != null && sameId(row[store.resolveMapping(name).idColumn], readId);
    const admits = (name, row) => (isRead(name, row) ? read : listed)(name)(row);
    return readId == null
      ? Object.assign(admits, { ofTable: (name, rows) => rowsOfCaller(c, name, rows, listed) })
      : admits;
  };
  // The rows of a whole stored table that a caller may list, kept until a commit changes the table or what the security
  // filter follows: a page of reads asks for the same few tables with other filters. null when they are not kept: a part of
  // a table, rows of another source, or a filter that tests more than the owner of a row and its business unit.
  const callerRows = createRevisionMemo(definitionsRevision);
  const rowsOfCaller = (c, name, rows, listed) => {
    if (c.unpublished || rows.length < KEPT_ROWS_FROM || rows !== store.state.tables[name]) return null;
    const filter = listed(name);
    if (filter === everyRow) return rows.slice();
    if (!filter.revision || !store.tablesSettled([name, ...filter.follows])) return null;
    const held = callerRows('held', () => ({ count: 0, lists: new Map() }));
    const who = `${c.user.systemuserid}|${c.user.impersonator?.systemuserid ?? ''}|${name}`;
    const revision = `${filter.revision}|${store.tablesRevision([name])}|${store.rollbacks}`;
    const known = held.lists.get(who);
    if (known?.revision === revision && known.source === rows) return known.rows.slice();
    const admitted = rows.filter(filter);
    held.count += admitted.length - (known?.rows.length ?? 0);
    held.lists.delete(who);
    if (held.count <= KEPT_ROWS) held.lists.set(who, { revision, source: rows, rows: admitted });
    else held.count -= admitted.length;
    return admitted.slice();
  };
  // Column security for the same reads: the store evaluates every table's rows with the columns the caller cannot read nulled
  // (api.fieldSecurity.rowMask), so no filter, order, aggregate, join, lambda or $expand option observes a hidden value.
  // concealedColumn names the columns the caller gets masked: a query that orders by one, also when only a RetrieveMultiple step
  // puts the order there, has no paging cookie, which would hold the stored values.
  const columnSecurityOf = (c) => {
    const fs = fieldSecurity();
    const view = { unmask: c.unmasked === true, single: false };
    return {
      backendRowsMask: (name) => fs.rowMask(c.user, name),
      concealedColumn: (logical, column) => Boolean(fs.resultMask?.(c.user, logical, column, view)),
    };
  };
  const rowsOptionsOf = (c, readId = null) => {
    const fs = fieldSecurity?.();
    return {
      backendRowsFilter: rowsFilterOf(c, readId),
      ...(c.dataverseHttpReader && !c.portal ? { rowParts: (mapping) => imageParts(store, mapping) } : {}),
      bypassCustomPlugins: c.bypassCustomPlugins === true,
      bypassStepIds: c.bypassStepIds,
      ...(c.sdkQuery ? { sdkQuery: c.sdkQuery } : {}),
      sdkResponseToken: c.sdkResponseToken,
      ...(fs?.rowMask ? columnSecurityOf(c) : {}),
      ...(c.unpublished ? { backendRowsMask: unpublishedMask(c, fs) } : {}),
    };
  };
  // The rows with their changes that are not published, under the same column security.
  const unpublishedMask = (c, fs) => (name) => {
    const changed = unpublishedRow(store, store.resolveMapping(name)?.logicalName);
    const mask = fs?.rowMask?.(c.user, name) ?? null;
    if (!changed || !mask) return changed ?? mask;
    return Object.assign((row) => mask(changed(row)), { hiddenColumn: mask.hiddenColumn });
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
  // Whether column security covers a column of a table, the base amount of a secured money column included.
  const coveredColumn = (table, name) => isCoveredBySecurity((column) => readDefinition(table, column), name);
  // Whether an answer also shows a column its rows are ordered by. secured: a secured one too, which the children of a
  // collection read show to a caller who can read it (recorded 2026-12-23, two runs); no other read of it is recorded.
  const ORDER_COLUMNS = new Set([
    'string',
    'integer',
    'number',
    'double',
    'money',
    'decimal',
    'datetime',
    'choice',
    'boolean',
    'file',
  ]);
  function orderColumn(table, name, secured = false) {
    // The owning user is kept as its own id, so an order by it reads as a column (live open5 by._owninguser_value).
    if (name === '_owninguser_value') return true;
    const field = readDefinition(table, name);
    const imageId = name.endsWith('id') && readDefinition(table, name.slice(0, -2))?.dataverseType === 'image';
    if (name === 'versionnumber' || (isSecuredField(field) && !secured)) return false;
    return imageId || ORDER_COLUMNS.has(fieldKind(field));
  }
  const countAnswer = (c, count) => ({
    status: 200,
    ...(c.dataverseHttpReader && !c.portal ? { headers: echoedPage(c) } : {}),
    body: String(count),
  });
  const secured = (c, extra = {}) =>
    queryOptions({
      awaitIo: true,
      dataverseExpand: !c.portal,
      readLookup: c.readLookup,
      bypassCustomPlugins: c.bypassCustomPlugins === true,
      odataNullEquality: Boolean(c.dataverseHttpReader) && !c.portal,
      nativeQuery: Boolean(c.dataverseHttpReader) && !c.portal,
      ...(c.dataverseHttpReader && !c.portal ? { childOrderColumn: orderColumn } : {}),
      ...extra,
      ...rowsOptionsOf(c, extra.id),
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
  let projectionMasks = null;
  let projectionSelections = null;
  const projectPage = (fn) => {
    const previous = [projectionFields, projectionMasks, projectionSelections];
    projectionFields ??= new Map();
    projectionMasks ??= new Map();
    projectionSelections ??= new Map();
    try {
      return fn();
    } finally {
      [projectionFields, projectionMasks, projectionSelections] = previous;
    }
  };
  // Row formatters only read these lists. Root and expanded columns may differ on the same page.
  const projectionColumns = (text) => {
    if (!projectionSelections || !text || text === '*') return parseSelect(text);
    if (!projectionSelections.has(text)) projectionSelections.set(text, parseSelect(text));
    return projectionSelections.get(text);
  };
  const selectedColumns = (c) => projectionColumns(c.url.searchParams.get('$select'));
  const declaredFields = (logical, includeNonOData = false) => {
    const key = `${logical}:${includeNonOData ? 'all' : 'odata'}`;
    if (projectionFields?.has(key)) return projectionFields.get(key);
    const fields = metadata?.recordFields?.(logical, { includeNonOData });
    projectionFields?.set(key, fields);
    return fields;
  };
  // The few declared columns a rule applies to: every row of a page needs them, so the wide table is searched once.
  const declaredWhere = (logical, rule) => {
    const key = `${logical}:${rule.name}`;
    if (projectionFields?.has(key)) return projectionFields.get(key);
    const found = Object.entries(declaredFields(logical, true) ?? {}).filter(([, field]) => rule(field));
    projectionFields?.set(key, found);
    return found;
  };
  const declaredNamesWhere = (logical, rule) => {
    const key = `${logical}:${rule.name}:names`;
    if (projectionFields?.has(key)) return projectionFields.get(key);
    const names = new Set(declaredWhere(logical, rule).map(([name]) => name));
    projectionFields?.set(key, names);
    return names;
  };
  const keptFields = createRevisionMemo(definitionsRevision, () => store.definitionsKey() !== null);
  const readFieldsOf = (logical) => {
    if (projectionFields?.has(logical)) return projectionFields.get(logical);
    const fields = keptFields(logical, () => buildReadFields(logical));
    projectionFields?.set(logical, fields);
    return fields;
  };
  const buildReadFields = (logical) => {
    const definitions = declaredFields(logical);
    if (!definitions) return fieldsOf(logical);
    const originalFields = fieldsOf(logical);
    // Metadata controls which structural properties exist. Preserve the record pipeline's source/observed
    // formatting facts for those properties instead of replacing option labels with synthesized defaults.
    return Object.fromEntries(
      Object.entries(definitions).map(([name, definition]) => {
        const source = store.fieldDefinition(logical, name, () => originalFields);
        const field = source ? { ...definition, ...source } : definition;
        const options = field.options ?? field.statuses ?? field.states;
        return [name, options ? { ...field, options } : field];
      }),
    );
  };
  const describedFieldsOf = (logical) => (metadata?.recordFields ? readFieldsOf(logical) : null);
  const readDefinition = (mapping, name, fields = describedFieldsOf(mapping.logicalName)) => {
    const column = /^_(.+)_value$/.exec(name)?.[1] ?? name;
    // A platform table no metadata describes declares its own read columns (dataverse-implicit-relationships platformTable).
    if (fields) return Object.hasOwn(fields, column) ? fields[column] : mapping.platformFields?.[column];
    return store.fieldDefinition(mapping.logicalName, name, fieldsOf) ?? mapping.platformFields?.[column];
  };
  const queryOptions = (extra = {}) => ({ dialect: 'dataverse', metadata: readFieldsOf, includeKeys: true, ...extra });
  // dataverseWebApi: the Dataverse Web API's stricter value rules (record-value-coercion.mjs coerceValue); the portal /_api never sets it.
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
  const runWrite = (fn) => {
    if (!ownsChange()) {
      const callback = store.tryPluginCallback?.(() => runOwned(fn));
      if (callback) return callback;
    }
    return change(() => store.transact(fn, { incremental: true }));
  };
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
    if (c.context) return mapping.entitySet + (c.context.length ? `(${c.context.join(',')})` : '');
    const text = c.url.searchParams.get('$select');
    const parts = [
      ...(text?.trim() === '*' ? ['*'] : (parseSelect(text) ?? [])),
      ...c.parseExpand(c.url.searchParams.get('$expand')).map(navContext),
    ];
    const unique = [...new Set(parts)];
    const suffix = unique.length ? '(' + unique.join(',') + ')' : '';
    return mapping.entitySet + suffix;
  };
  const EMPTY_BODIES = {
    POST: ['Invalid object provided in the request.', '0x80060888'],
    PATCH: ['Passed entity object cannot be null or empty.', '0x80072530'],
    ref: ['EntityRefererence link cannot be null', '0x80048466'],
  };
  const bodyOf = (set, body, c) => {
    const empty = c?.emptyBody && !c.portal && EMPTY_BODIES[c.route.kind === 'ref' ? 'ref' : c.method];
    if (empty) throw invalid(...empty);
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
    const select = selectedColumns(c);
    return select == null || select.includes(CURRENCY);
  };
  // A single row whose $select names a money column answers the base currency lookup too (see formatRow).
  const moneyNamed = (c, mapping) => (selectedColumns(c) ?? []).some((name) => isMoney(mapping, name));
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
        const rows = untrackedMember(store.state.tables, mapping.logicalName) ?? [];
        table.all = new Set(
          rows.filter((row) => row.transactioncurrencyid != null).map((row) => keyOfId(row[mapping.idColumn])),
        );
      }
    }
    return table.all ? table.all.has(key) : table.ids.get(key);
  }
  // A write that gives a money column a non-null value stores the base currency on the row, once the organization has one.
  // A row never given a money value has no currency lookup; setting a money value supplies one.
  function currencyOnWrite(mapping, row, { isMoney }) {
    // An explicit currency lookup (a body bind resolved to the column) is kept, not replaced by the base currency.
    if (row?.transactioncurrencyid != null) return {};
    const given = Object.keys(row ?? {}).some((key) => !key.includes('@') && row[key] != null && isMoney(key));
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
  // A _base amount whose precision comes from the currency (PrecisionSource 2) is written with the base currency's precision
  // (live cov2-odata-query standard.accountRetrieveMoney: revenue_base, precision 4, in a currency of precision 2).
  function restateMoney(mapping, out, own) {
    const base = baseCurrency();
    if (base)
      for (const key of Object.keys(out)) {
        if (!key.endsWith('_base') || !isMoney(mapping, key) || out[key] == null) continue;
        if (Number(readDefinition(mapping, key)?.precisionSource) === 2)
          out[`${key}${FORMATTED}`] = statedMoneyText(
            out[key],
            readDefinition(mapping, key),
            base,
            store.state.settings,
          );
      }
    if (!own || sameId(own.transactioncurrencyid, base?.transactioncurrencyid)) return;
    for (const key of Object.keys(out)) {
      if (key.includes('@') || key.endsWith('_base') || !isMoney(mapping, key) || out[key] == null) continue;
      out[`${key}${FORMATTED}`] = statedMoneyText(out[key], readDefinition(mapping, key), own, store.state.settings);
    }
  }

  // Entity set names are case-sensitive; logical names do not route (Dataverse 404 0x8006088a).
  function mappingForSet(set, missing = unknownSet) {
    const owner = entitySetOwner(store.state.mappings, set);
    if (owner) return store.resolveMapping(owner);
    const virtual = store.virtualTable(set)?.mapping;
    if (virtual?.entitySet === set) return virtual;
    const alias = standardCollectionOwner(store.state.mappings, set);
    if (alias) return { ...store.resolveMapping(alias), entitySet: set };
    throw missing(set);
  }

  // A standard table's navigations come from the standard file where the mapping does not name them (read time only).
  const navigationOf = (mapping, segment, projections) =>
    standardNavigation(store, mapping.logicalName, segment, mapping.relationships, projections) ??
    inheritedNavigation(store, mapping.logicalName, segment, projections);
  // Keep inferred lookups local to HTTP GET. Only $expand and navigation reads use them.
  // The same lookup protects both directions, including $ref and $count.
  function lookupReader(c) {
    // A write that answers its row reads that row as a GET does.
    if (c.method !== 'GET' && !c.prefer?.representation) return undefined;
    if (c.portal || !c.dataverseHttpReader || !metadata?.httpSelfLookup) return undefined;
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
  const readNavigation = (c, mapping, name) =>
    navigationOf(mapping, name, c.navigationProjections) ?? c.readLookup?.(mapping, name);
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
  function expandRelatedEntities(mapping, items) {
    const entries = [];
    for (const item of items) {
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
    return { preserveProperties: items.map((item) => item.navigation), sdkRelatedEntities: entries };
  }
  const statesColumns = ({ fields, fieldMetadata }) => Object.keys({ ...fields, ...fieldMetadata }).length > 0;
  const isMember = (mapping, name) =>
    name === mapping.idColumn ||
    Boolean(navigationOf(mapping, name)) ||
    Boolean(store.fieldDefinition(mapping.logicalName, name, fieldsOf));
  // The names of a create body that neither the table nor the platform has. Names with an annotation or a bind are not asked for.
  // A mapping that states no column, as a preset may give one, tells nothing.
  // The mapping of the table answers for most names, so a write asks the definitions of the organization for the others only.
  const unknownNames = (mapping, names) =>
    names.filter(
      (name) =>
        statesColumns(mapping) &&
        !store.fieldDefinition(mapping.logicalName, name) &&
        !name.includes('@') &&
        !LOOKUP_SYSTEM.has(name) &&
        !LOOKUP_VALUE.test(name) &&
        !isMember(mapping, name) &&
        !readOnlyCompanion(mapping, name) &&
        !rollupCompanion(mapping, name),
    );
  // A nav@odata.bind names a navigation (case-sensitive), never a column; the system lookups bind on their column name.
  // ponytail: as data.mjs normalizeRecord, a lookup column no relationship covers binds on its exact name.
  const undeclaredLookup = (mapping, nav) =>
    fieldKind(fieldsOf(mapping.logicalName)[nav] ?? mapping.fields?.[nav]) === 'lookup' &&
    !Object.values(mapping.relationships ?? {}).some((rel) => rel?.from === nav);
  const isBindable = (mapping, nav) =>
    Boolean(navigationOf(mapping, nav)) ||
    (LOOKUP_SYSTEM.has(nav) && isMember(mapping, nav)) ||
    // On the currency table itself this name is the key.
    (nav === 'transactioncurrencyid' && nav !== mapping.idColumn) ||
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
      throw plainLookupError(key, mapping, body[key], isBindable(mapping, key));
    // A file column holds the id of its file: content sent in its place is refused (live cov-writes writes.post-file-in-json).
    // The token of an upload that has not finished is no id either (recorded 2026-12-24, two runs).
    if (
      typeof body[key] === 'string' &&
      (!GUID_TEXT.test(body[key]) || isUploadToken(store, body[key])) &&
      fileColumnKind(mapping, key) === 'file'
    )
      throw invalid(`The file attribute value sent ${body[key]} is not a valid Guid.`, '0x80060888');
    if ((!update && readOnlyCompanion(mapping, key)) || rollupCompanion(mapping, key)) delete body[key];
    else if (!isMember(mapping, key)) throw unknownProperty(key, mapping);
  }
  // 0 simple, 1 calculated, 2 rollup, 3 formula.
  const sourceTypeOf = (definition) => {
    const sourceType = definition?.sourceType ?? definition?.columnMetadata?.sourceType;
    return Number(sourceType?.Value ?? sourceType);
  };
  // A column a read derives, the exchange rate of a table with money and the parts of a file or an image, is dropped from a
  // create (live cov-writes writes.post-readonly-money-base, post-readonly-file-image-parts).
  // The date and state a rollup column keeps beside its value are the recalculation's: a write of them is dropped (live
  // cov-writes-defs writes.rollup-column-write.date, .state).
  const rollupCompanion = (mapping, key) => {
    const [, column] = /^(.+)_(?:date|state)$/.exec(key) ?? [];
    if (!column || isMember(mapping, key)) return false;
    return sourceTypeOf(store.fieldDefinition(mapping.logicalName, column, fieldsOf)) === 2;
  };
  const readOnlyCompanion = (mapping, key) =>
    !isMember(mapping, key) &&
    (isFileCompanion(mapping, key) ||
      (key === 'exchangerate' &&
        Object.values(store.fieldDefinitions(mapping.logicalName, fieldsOf)).some(
          (def) => fieldKind(def) === 'money',
        )));
  // What the payload reader needs to know of a table: its columns by EDM type and its navigations.
  const EDM_KINDS = {
    string: 'String',
    multichoice: 'String',
    choice: 'Int32',
    decimal: 'Decimal',
    money: 'Decimal',
    double: 'Double',
    boolean: 'Boolean',
    guid: 'Guid',
  };
  function isLookupColumn(mapping, column) {
    if (LOOKUP_SYSTEM.has(column)) return true;
    const kind = fieldKind(store.fieldDefinition(mapping.logicalName, column, fieldsOf));
    return isMember(mapping, column) && (!kind || kind === 'lookup');
  }
  function columnType(mapping, name) {
    // A column is named exactly, and every logical name is lower-case.
    if (name !== name.toLowerCase()) return undefined;
    if (name === mapping.idColumn) return 'Guid';
    if (LOOKUP_VALUE.test(name)) return isLookupColumn(mapping, name.slice(1, -'_value'.length)) ? 'Guid' : undefined;
    const definition = store.fieldDefinition(mapping.logicalName, name, fieldsOf);
    if (!definition)
      return Object.hasOwn(declaredFields(mapping.logicalName) ?? {}, name) || isMember(mapping, name)
        ? null
        : undefined;
    const declared = String(definition.dataverseType ?? definition.type ?? '').toLowerCase();
    if (declared === 'image') return 'Binary';
    const kind = fieldKind(definition);
    if (kind === 'integer') return declared === 'bigint' ? 'Int64' : 'Int32';
    if (kind === 'datetime') return isDateOnlyField(definition) ? 'Date' : 'DateTimeOffset';
    return EDM_KINDS[kind] ?? null;
  }
  const payloadModel = {
    tableOf: (logical) => (Object.hasOwn(store.state.mappings, logical) ? store.resolveMapping(logical) : null),
    navigation(mapping, name) {
      const rel = navigationOf(mapping, name);
      if (rel) return { many: rel.many !== false, mapping: store.resolveMapping(rel.entity) };
      return isBindable(mapping, name) ? { many: false, mapping: null } : undefined;
    },
    // A lookup is a property under its navigation name and as _<column>_value, never under a logical name that differs.
    column: (mapping, name) =>
      !LOOKUP_VALUE.test(name) &&
      fieldKind(store.fieldDefinition(mapping.logicalName, name, fieldsOf)) === 'lookup' &&
      !isBindable(mapping, name)
        ? undefined
        : columnType(mapping, name),
    bindable: (mapping, name) => isBindable(mapping, name),
    lookup: (mapping, name) => fieldKind(store.fieldDefinition(mapping.logicalName, name, fieldsOf)) === 'lookup',
    /** Whether a relative link names an entity set and a key, as the service's URI parser reads it. */
    resolvesLink(link) {
      if (/^[a-z][a-z\d+.-]*:/i.test(link)) return undefined;
      const set = /^\/?([^(/?]+)\(.+\)$/.exec(link)?.[1];
      return set !== undefined && entitySetOwner(store.state.mappings, set) !== undefined;
    },
  };
  const readerOf = (c) =>
    createPayloadReader(payloadModel, {
      set: payloadEntitySet(c.method, c.route),
      ieee754Compatible: c.dataverseHttpReader.ieee754Compatible,
      now: stampMs(store, store.clock),
    });
  // The link a record names itself by is resolved like a URL of this service.
  function assertOwnLink(link) {
    if (typeof link !== 'string' || /^https?:\/\//i.test(link)) return;
    const segment = /^[^(/?]*/.exec(link.replace(/^\//, ''))[0];
    if (segment && entitySetOwner(store.state.mappings, segment) === undefined)
      throw new DataError(`Resource not found for the segment '${segment}'.`, 404, 'UnknownEntity', {
        httpStatus: 404,
        innerCode: '0x80060888',
        route: true,
        repeatRequestId: true,
      });
  }
  // A record or bulk body is read and converted as a whole before its route looks at the table's rows.
  function readPayload(c) {
    const { route, method, mapping } = c;
    if (!c.payload || !c.dataverseHttpReader || c.portal) return;
    if ((route.kind === 'collection' && method === 'POST') || (route.kind === 'entity' && method === 'PATCH')) {
      try {
        c.body = readerOf(c).record(c.payload, mapping);
      } catch (error) {
        // A module may complete a reader fault for its table with the text native answers (payloadFault record hook).
        if (error?.details?.dataverseReader) runHooks('payloadFault', c, mapping, error);
        throw error;
      }
      // A body that holds nothing but its link is a reference, whose link is resolved.
      if (Object.keys(c.body).every((name) => name.startsWith('@'))) assertOwnLink(c.body['@odata.id']);
    } else if (route.kind === 'boundAction' && method === 'POST' && BULK_WRITES.has(route.name))
      c.body = readerOf(c).bulk(c.payload, mapping, route.name, {
        typeOptional: isElastic(mapping) || c.dataverseBulkTargetType !== 'required',
      });
    else return;
    // The reader has checked each Decimal and Money spelling against IEEE754Compatible and converted it; the store must
    // not check the converted values again (record-value-coercion.mjs coerceHttpDecimalInput).
    c.dataverseHttpReader.decimalsRead = true;
  }

  // Every key of a write must be a property, the id, a navigation or a nav@odata.bind on one. An undeclared name is 0x80048d19;
  // an audit lookup GUID targets a read-only entity reference, distinct from an untyped navigation value.
  function assertPayload(mapping, body, update) {
    for (const key of Object.keys(body)) {
      if (CONTROL.has(key) || (key.includes('@') && !key.endsWith(BIND))) continue;
      if (key.endsWith(BIND)) assertBinding(mapping, body, key, update);
      else admitColumn(mapping, body, key, update);
    }
  }
  // A nav@odata.bind key of a write.
  function assertBinding(mapping, body, key, update) {
    const nav = key.slice(0, -BIND.length);
    if (!isBindable(mapping, nav)) throw undeclared(mapping.entitySet, nav);
    // A row always has an owner (live cov-writes writes.assign-null-owner).
    if (update && nav === 'ownerid' && body[key] === null) throw invalid('Attribute: ownerid cannot be set to NULL');
    // An update cannot bind a collection: the service fails naming its own tuple type (live cov-writes
    // writes.bind-collection-on-update).
    if (update && navigationOf(mapping, nav)?.many)
      throw invalid(
        "System.ArgumentException: Invalid name character in 'Tuple`2'. The '`' character, hexadecimal value 0x60, cannot be included in a name.",
        '0x80040216',
      );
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
        assertExpandedProperty(c, mapping, item.navigation);
        continue;
      }
      // The tables only the platform knows have no privilege of their own here.
      if (readNavigation(c, mapping, item.navigation).platform) continue;
      const target = readableTarget(c, mapping, item.navigation);
      if (item.ref) continue;
      assertExpandedTarget(c, mapping, item, target, aliases);
    }
  }
  // An $expand of a name that is not a navigation: an unknown property, or one that cannot be expanded.
  function assertExpandedProperty(c, mapping, navigation) {
    assertProperty(mapping, navigation);
    if (c.dataverseHttpReader && !c.portal)
      throw invalid(
        `Property '${navigation}' on type 'Microsoft.Dynamics.CRM.${mapping.logicalName}' is not a navigation property or complex property. Only navigation properties can be expanded.`,
        '0x80060888',
      );
  }
  // The options of one expanded, read-authorized navigation, then its own expansions.
  function assertExpandedTarget(c, mapping, item, target, aliases) {
    if (c.dataverseHttpReader && !c.portal) assertExpandLevels(item, mapping, target);
    // The owner navigation leads to a principal, which has its key alone.
    const other = item.navigation === 'ownerid' && parseSelect(item.select)?.find((name) => name !== 'ownerid');
    if (other && c.dataverseHttpReader && !c.portal)
      throw invalid(
        `Could not find a property named '${other}' on type 'Microsoft.Dynamics.CRM.principal'.`,
        '0x80060888',
      );
    if (!(item.navigation === 'ownerid' && readsNatively(c))) assertSelect(c, target, item.select);
    if (item.filter) assertFilterMembers(c, target, item.filter, aliases);
    assertOrderMembers(c, target, item.orderby);
    assertExpandReadable(c, target, item.expand ?? [], aliases);
  }
  function assertFilterMembers(c, mapping, filter, aliases) {
    assertDeferredFilter(c, mapping, filter, aliases)?.();
  }
  // The checks of a $filter that need no query; the answer runs the platform's checks of its query functions.
  function assertDeferredFilter(c, mapping, filter, aliases) {
    const expression = parseODataExpression(filter, {
      dialect: 'dataverse',
      aliases,
      rejectNotOnQueryFunctions: true,
      strictEdm: !c.dataverseHttpReader,
      columnDefinition: (name) => readDefinition(mapping, name),
      nativeSyntax: Boolean(c.dataverseHttpReader),
      boundTree: true,
    });
    return assertExpression(c, mapping, expression);
  }
  function assertExpression(c, mapping, expression) {
    const platform = c.dataverseHttpReader ? assertNativeFilter(expression, mapping, nativeModel(c)) : null;
    const named = new Set(c.dataverseHttpReader ? queryFunctionColumns(expression) : []);
    for (const [head, ...rest] of expressionPaths(expression)) {
      if (!head || head.startsWith('@')) continue;
      if (readNavigation(c, mapping, head)) readableTarget(c, mapping, head);
      else if (named.has([head, ...rest].join('/'))) continue;
      else assertFilterableColumn(c, mapping, head);
    }
    if (!platform) return null;
    return () => {
      // A query function names a platform attribute, so an absent one is the platform's refusal instead of the reader's.
      for (const { column, path } of queryFunctions(expression)) {
        const table = path.reduce((from, name) => store.resolveMapping(readNavigation(c, from, name).entity), mapping);
        if (column === null)
          throw new DataError('Object reference not set to an instance of an object.', 500, 'InvalidQuery', {
            innerCode: '0x0',
          });
        if (column === '') throw invalid('Expected non-empty string.', '0x80040203');
        if (/\/|^_\w+_value$/.test(column) || !readDefinition(table, column)) throw attributeError(table, column);
      }
      try {
        platform();
      } catch (error) {
        error.details = { ...error.details, platformName: QUERY_FAULTS[error.details?.innerCode] };
        throw error;
      }
    };
  }
  const PRINCIPAL = { logicalName: 'principal', entitySet: 'principals', idColumn: 'ownerid' };
  // What the static $filter checks read of a table: columns, navigations and the metadata id an empty value list names.
  const nativeModel = (c) => ({
    now: store.clock.now(),
    definition: (mapping, name) =>
      mapping === PRINCIPAL ? { dataverseType: 'uniqueidentifier' } : readDefinition(mapping, name),
    assertColumn: (mapping, name) => {
      if (mapping !== PRINCIPAL) assertFilterableColumn(c, mapping, name);
      else if (name !== 'ownerid') throw unknownPropertyError('principal', name);
    },
    table: (name) => {
      try {
        const mapping = store.resolveMapping(name);
        return mapping.logicalName === name ? mapping : null;
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },
    physicalName: (mapping, name) => readDefinition(mapping, name)?.schemaName ?? name,
    navigation: (mapping, name) => {
      if (mapping === PRINCIPAL) return null;
      // The owner navigation leads to a principal, which has its key alone.
      return name === 'ownerid' && relationshipOf(c, mapping, name)
        ? { many: false, target: PRINCIPAL }
        : relationshipOf(c, mapping, name);
    },
    // A lookup column is named by its navigation or its value, never by itself.
    assertMember: (mapping, name) => {
      if (mapping === PRINCIPAL ? name !== 'ownerid' : fieldKind(readDefinition(mapping, name)) === 'lookup')
        throw unknownPropertyError(mapping.logicalName, name);
      if (mapping !== PRINCIPAL) assertFilterableColumn(c, mapping, name);
    },
    // Where an order through a navigation of expanded rows is read: a column of those rows, or the link it misses.
    ownOrder: (mapping, [navigation, column, ...more]) => {
      const rel = readNavigation(c, mapping, navigation);
      const declared = Boolean(navigationOf(mapping, navigation));
      const target = store.resolveMapping(rel.entity);
      if (more.length)
        return { link: store.resolveMapping(readNavigation(c, target, column)?.entity ?? rel.entity).logicalName };
      if (!declared) return { link: target.logicalName };
      if (column === target.idColumn) return { path: [rel.from ?? navigation] };
      return readDefinition(mapping, column) ? { path: [column] } : { link: target.logicalName, declared };
    },
    attributeId: (mapping, name) => metadata?.metadataId?.('attribute', mapping.logicalName, name),
    hasColumn: (mapping, name) => (mapping === PRINCIPAL ? name === 'ownerid' : hasProperty(mapping, name)),
    assertSelected: (mapping, name) => {
      if (mapping !== PRINCIPAL) assertSelected(c, mapping, name);
      else if (name !== 'ownerid') throw unknownPropertyError('principal', name);
    },
    columnType: (mapping, name) => nativeEdmOfColumn(readDefinition(mapping, name), name) ?? 'Edm.String',
    navigations: (mapping) => (mapping === PRINCIPAL ? [] : navigationNames(c, mapping)),
    metadataVersion: globalMetadataVersion(store),
  });
  // Every navigation of a table in the order the organization's document declares them. One the document leaves out
  // follows the one before it in the platform's own list.
  function navigationNames(c, mapping) {
    const declared = Object.keys(store.relationshipsFor(mapping, { dataverse: true, dataverseWebApi: true }));
    const platform = metadata?.httpNavigationNames?.(mapping.logicalName) ?? [];
    const known = new Set([...platform, ...declared]);
    const names = (c.navigationOrder?.(mapping.logicalName) ?? []).filter((name) => known.has(name));
    const list = names.length ? names : [...known];
    platform.forEach((name, at) => {
      if (!list.includes(name)) list.splice(list.indexOf(platform[at - 1]) + 1, 0, name);
    });
    return [...new Set([...list, ...declared])];
  }
  // The $select and $expand of a direct read, read, bound and translated.
  function readSelectExpand(c, mapping, single) {
    const { searchParams } = c.url;
    const reading = { aliases: aliasesOf(searchParams), limits: ODATA_LIMITS };
    const model = nativeModel(c);
    const written = readNativeTerms(searchParams.get('$expand'), { ...reading, expand: true });
    // A star that brings more collections than one query reads is refused by the name of the eleventh, also when Mirage has
    // no table for some of them (live open24 star.021 to .030): assertExpandSize does so once the other options are read.
    const { logicalName } = mapping;
    const owner = logicalName === 'systemuser' || logicalName === 'team';
    const collections = (!single && !owner && c.linkedCollections?.(logicalName)) || [];
    const isPlainStar = (term) => term.star && !term.options && term.segments.length === 1;
    c.starCollections = collections.length > 10 && written.some(isPlainStar) ? collections : null;
    const expandTerms = c.starCollections ? written.filter((term) => !isPlainStar(term)) : written;
    const selectTerms = readNativeTerms(searchParams.get('$select'), reading);
    const expand = bindExpand(expandTerms, mapping, model);
    const select = bindSelect(selectTerms, mapping, model);
    return { reading, model, expand, select, checks: translateExpand(expand, model, single) };
  }
  // The checks of a row's options: the service reads every one a collection has, and uses $select and $expand alone. A list
  // that selects no column answers the key.
  function readRowOptions(c, mapping) {
    const read = whileReading(() => {
      assertOptionValues(c.url);
      if (c.url.searchParams.get('$select') === '' && !c.url.searchParams.get('$expand'))
        throw invalid(EMPTY_SELECT, '0x80060888');
      const options = readOptions(c, mapping, true);
      const { select } = options;
      const named = select.named && !select.star;
      const key = c.route?.kind === 'entity' ? mapping.idColumn : '';
      keepOptions(c, options, {
        $select: named ? selectText(select) || key : selectText(select),
        $expand: expandText(options.expand, { single: true }),
      });
      // The row a lookup leads to is written as the rows of a collection are.
      if (select.star) c.rowColumns = 'held';
      else if (named && !select.columns.length) c.rowColumns = 'unversioned';
      assertReferences(options);
      assertExpand(
        c.parseExpand(c.url.searchParams.get('$expand')),
        mapping,
        (source, name) => relationshipOf(c, source, name),
        c.route?.kind === 'entity',
        { counted: false },
      );
      assertRowSelects(options.expand);
      assertOwnStar(options.expand, mapping);
      return options;
    });
    read.filter?.();
    for (const run of read.checks) run?.();
    assertOptionsReadable(c, mapping);
  }
  // The texts of $expand and $select, their names, then the other options one by one.
  function readOptions(c, mapping, single) {
    const { searchParams } = c.url;
    const projection = readSelectExpand(c, mapping, single);
    const { reading, model, expand } = projection;
    checkQuery(c.url, { nativeSyntax: true, deferSkip: true, single, reading: true });
    const text = (name) => searchParams.get(name);
    const filter = text('$filter') ? assertDeferredFilter(c, mapping, text('$filter'), reading.aliases) : null;
    const steps = searchParams.has('$apply') ? readNativeApply(text('$apply'), reading) : null;
    const grouped = steps && bindApply(steps, mapping, model);
    const apply = steps && translateApply(steps, mapping, model);
    const names = { ...model, grouped };
    const items = text('$orderby') ? readNativeOrder(text('$orderby'), reading) : [];
    let order;
    try {
      bindOrder(items, mapping, names);
      order = translateOrder(items, mapping, names);
    } catch (error) {
      // The group columns are translated before the order (live q17 r.1.247).
      if (apply?.grouped) assertGroups(c, mapping, apply, model);
      throw error;
    }
    // Before the options nothing supports (live q17 p.odata.9, r.1.41).
    for (const { path } of order) assertSortable(mapping, path);
    assertNoSkip(c.url);
    if (single) {
      // One row reads its page token between $top and $count (live open26 twoRef.051, .153, .163, .203).
      parseDataverseTop(c.url.searchParams.get('$top'));
      assertPageToken(c.url);
    }
    assertTopAndCount(c.url);
    assertExpandPaths(expand, single);
    return { ...projection, filter, apply, order };
  }
  function assertGroups(c, mapping, apply, model) {
    // Field access before the platform's refusals, which tell of the column. An aggregate reads the last name of its path
    // on the table itself, so the path as it was written is checked as well.
    const params = c.url.searchParams;
    const steps = parseApply(params.get('$apply'), { aliases: aliasesOf(params), nativeSyntax: true });
    const written = apply.aggregates
      .filter((item) => item.written)
      .map(({ written: path, method }) => ({ path, method }));
    assertApply(c, mapping, params, [...steps, { kind: 'aggregate', aggregates: written }]);
    return assertGroupColumns(apply.groups, mapping, model);
  }
  // The checks of a collection's options in the order the service reads them: the texts of $expand and $select, their names,
  // the other options one by one, and what the platform refuses when it builds the query. Evidence: the option runs of 2026-12-17.
  function readCollectionOptions(c, mapping) {
    const { searchParams } = c.url;
    const filterText = searchParams.get('$filter') ?? searchParams.get('$apply');
    const read = whileReading(() => {
      const options = readOptions(c, mapping, false);
      const { expand, select, apply, order } = options;
      const keyed = select.named && expand.some((item) => !item.many);
      keepOptions(c, options, {
        $select: selectText(select) || (keyed ? mapping.idColumn : ''),
        $expand: expandText(expand),
        $orderby: orderText(order),
        ...(apply ? { $apply: apply.grouped ? apply.text : '' } : {}),
        ...(apply && !apply.grouped ? { $filter: apply.filter.source } : {}),
      });
      assertReferences(options);
      assertExpand(
        c.parseExpand(c.url.searchParams.get('$expand')),
        mapping,
        (source, name) => relationshipOf(c, source, name),
        false,
        { limited: searchParams.has('$top') || searchParams.has('$count'), counted: false },
      );
      return options;
    });
    const { model, filter, apply, order, checks, select } = read;
    let keys = null;
    if (apply?.grouped) {
      keys = assertGroups(c, mapping, apply, model);
      if (c.bound.some((item) => item.many))
        throw new DataError('Aggregation is not supported while doing a $expand', 501, 'UnsupportedQueryFunction');
    }
    assertOwnStar(read.expand, mapping);
    const { QueryLinkEntityLimit: maxJoins } = platformValues(store.state);
    whileReading(() => assertExpandSize(c.bound, c.starCollections, maxJoins));
    if (apply?.grouped && order.length)
      throw invalid('An alias is required for an order clause for an aggregate Query.', '0x80041134');
    if (!apply?.grouped && order.length) assertOrderLinks(c, mapping, c.url.searchParams.get('$orderby'));
    if (apply) apply.run();
    else filter?.();
    for (const run of checks) run?.();
    assertOptionsReadable(c, mapping);
    // The condition is written as XML (live open39 query.zero, open40 path.*.filter).
    const unwritable = xmlCharacterProblem(filterText ?? '');
    if (unwritable) throw new DataError(unwritable, 500, 'InternalServerError', { innerCode: '0x0' });
    if (!apply?.grouped) assertOrderValues(order, mapping, model);
    const projected = markCollectionShape(c, select, apply);
    return { apply, model, keys, projected };
  }
  /**
   * The checks of the $filter, $orderby, $select, $expand and $top of a direct collection read, for a caller that reads the rows
   * itself (connector-runtime.mjs). They read names and types only: the caller authorizes the read.
   */
  function checkCollectionOptionsInternal(logical, options) {
    const url = new URL('http://localhost/');
    for (const [name, value] of Object.entries(options)) url.searchParams.set(name, String(value));
    const c = {
      url,
      parseExpand: createExpandParser('dataverse'),
      user: systemUser(),
      dataverseHttpReader: {},
      route: { kind: 'collection' },
      prefer: {},
      headers: {},
    };
    readCollectionOptions(c, store.resolveMapping(logical));
  }
  const assertSortable = (mapping, path) => {
    if (path.length === 1 && fieldKind(readDefinition(mapping, path[0])) === 'multichoice')
      throw invalid('GroupBy or OrderBy Query is not supported for MultiSelectPickList Attribute Type.', '0x80050224');
  };
  // What the caller may read: every table and column the options name, at every depth.
  function assertOptionsReadable(c, mapping) {
    const { searchParams } = c.url;
    const aliases = aliasesOf(searchParams);
    const expand = c.parseExpand(searchParams.get('$expand'));
    assertExpandReadable(c, mapping, expand, aliases);
    const orderby = searchParams.has('$apply') ? null : searchParams.get('$orderby');
    assertOrderMembers(c, mapping, orderby);
    if (security()) assertQueryOperands(c, mapping, { filter: searchParams.get('$filter'), orderby, expand }, aliases);
  }
  function assertOrderMembers(c, mapping, orderby) {
    if (!orderby) return;
    const aliases = aliasesOf(c.url.searchParams);
    for (const spec of parseOrderBy(orderby, { nativeSyntax: Boolean(c.dataverseHttpReader), aliases })) {
      const head = spec.path[0];
      const rel = readNavigation(c, mapping, head);
      if (!rel) {
        assertFilterableColumn(c, mapping, head);
        if (c.dataverseHttpReader && !c.portal && fieldKind(readDefinition(mapping, head)) === 'multichoice')
          throw invalid(
            'GroupBy or OrderBy Query is not supported for MultiSelectPickList Attribute Type.',
            '0x80050224',
          );
        continue;
      }
      readableTarget(c, mapping, head);
    }
  }
  // An order through a navigation the query does not expand names a link the platform does not build: the column is read on
  // the table itself (data.mjs nativeOrder), and refused when the query runs if the table has none.
  function assertOrderLinks(c, mapping, orderby) {
    if (!c.dataverseHttpReader || c.portal) return;
    const { searchParams } = c.url;
    const expanded = new Set(c.parseExpand(searchParams.get('$expand')).map((item) => item.navigation));
    const linked = new Set(
      [...expanded]
        .map((name) => readNavigation(c, mapping, name))
        .filter((rel) => rel?.many === false)
        .map((rel) => rel.entity),
    );
    for (const { path } of parseOrderBy(orderby, { nativeSyntax: true, aliases: aliasesOf(searchParams) })) {
      const rel = path.length > 1 && readNavigation(c, mapping, path[0]);
      // The link is found by its table: any expanded lookup of the same table serves (live open5 by.*-fullname.creator).
      if (!rel || linked.has(rel.entity) || (navigationOf(mapping, path[0]) && expanded.has(path[0]))) continue;
      const own = navigationOf(mapping, path[0]) && readDefinition(mapping, path[1]);
      if (!own && path[1] !== store.resolveMapping(rel.entity).idColumn)
        throw invalid(`Link entity with name or alias ${rel.entity} is not found`, '0x80041108');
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
    const readExpand = () => {
      if (c.route?.kind === 'entity') assertExpandText(params.get('$expand'));
      const parsed = c.parseExpand(params.get('$expand'));
      assertExpandReadable(c, mapping, parsed, aliases);
      return parsed;
    };
    const checkExpand = (parsed) =>
      assertExpand(parsed, mapping, (source, name) => relationshipOf(c, source, name), c.route?.kind === 'entity', {
        limited:
          Boolean(c.dataverseHttpReader) && !c.portal && (params.has('$top') || c.url.searchParams.has('$count')),
      });
    if (filter) assertFilterMembers(c, mapping, filter, aliases);
    assertOrderMembers(c, mapping, params.get('$orderby'));
    assertOrderLinks(c, mapping, params.get('$orderby'));
    const items = readExpand();
    checkExpand(items);
    if (security())
      assertQueryOperands(c, mapping, { filter, orderby: params.get('$orderby'), expand: items }, aliases);
  }

  function shapeOrganizationLookup(c, mapping, formatted, single = false) {
    const organizationId = organizationRecord(store)?.organizationid;
    const order = c.dataverseHttpReader ? propertyOrderOf(c, mapping) : null;
    // A currency names its organization without its text (live open28 fullAnnotated.022).
    if (order && mapping.logicalName === 'transactioncurrency') delete formatted[`_organizationid_value${FORMATTED}`];
    const standard = order && standardTableDef(mapping.logicalName);
    if (standard && !order.includes('_organizationid_value')) return;
    // A row of a standard table names its organization only where the list does.
    // One that the organization owns names it as a custom table does (live open28 plain.045, open33 item.000).
    if (standard) single &&= standard.ownershipType === 'OrganizationOwned';
    const selected = selectedColumns(c);
    if (
      organizationId &&
      (single || selected == null || selected.includes('_organizationid_value')) &&
      formatted._organizationid_value === undefined &&
      // A row that holds its organization as a value column (role) names it there alone (live RetrieveAadUserRoles.success).
      // An expanded organization is no such column (live open24 star.017).
      (formatted.organizationid === undefined || typeof formatted.organizationid === 'object') &&
      // A many-to-many row has its key, the two linked keys and its version only (recorded 2026-12-25).
      !mapping.intersect &&
      ownershipOf(mapping.logicalName, undefined, mapping) === 'org'
    ) {
      formatted._organizationid_value = organizationId;
      if (!c.dataverseHttpReader || c.portal) return;
      formatted[`_organizationid_value${NAVIGATION}`] = 'organizationid';
      formatted['_organizationid_value@Microsoft.Dynamics.CRM.lookuplogicalname'] = 'organization';
    }
  }
  function shapeChoiceFormatted(mapping, formatted) {
    for (const key of Object.keys(formatted)) {
      if (key.includes('@') || formatted[key] == null) continue;
      if (fieldKind(readDefinition(mapping, key)) === 'choice' && formatted[`${key}${FORMATTED}`] === undefined)
        formatted[`${key}${FORMATTED}`] = null;
    }
  }
  // A managed property column answers as an object, as the Web API's BooleanManagedProperty.
  function shapeManagedProperties(c, mapping, formatted) {
    for (const [name, Value] of Object.entries(formatted)) {
      if (typeof Value !== 'boolean' || !isManagedProperty(readDefinition(mapping, name))) continue;
      const whole = { Value, CanBeChanged: true, ManagedPropertyLogicalName: managedPropertyName(name) };
      const member = c.mapping === mapping ? c.selectedMembers?.get(name) : null;
      formatted[name] = {
        ...(fullMetadata(c) ? { '@odata.type': `#${MANAGED_TYPE}` } : {}),
        ...(member ? { [member]: whole[member] } : whole),
      };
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
  function dropCurrencyColumns(c, mapping, formatted, options) {
    // The stored base currency (currencyOnWrite) answers as the _transactioncurrencyid_value lookup, never as a raw column (the currency table's own key excepted).
    // An expanded transactioncurrencyid is the related currency row, not that column, so it stays.
    const expandsCurrency = options?.expand?.some((spec) => spec.navigation === 'transactioncurrencyid');
    if (mapping.idColumn !== 'transactioncurrencyid' && !expandsCurrency) delete formatted.transactioncurrencyid;
    // A selected currency lookup the row does not carry projects as null; shapeMoney supplies the base currency instead.
    if (formatted[CURRENCY] === null && !(metadata?.recordFields && selectedColumns(c)?.includes(CURRENCY)))
      delete formatted[CURRENCY];
  }
  function shapeUnpublishedVersion(c, mapping, row, formatted) {
    const pending = c.unpublished ? unpublishedVersion(store, mapping, row[mapping.idColumn]) : null;
    if (pending && formatted['@odata.etag']) formatted['@odata.etag'] = `W/"${pending}"`;
  }
  function formatRow(c, mapping, row, options) {
    const formatted = c.formatter.formatEntity(row, mapping, options);
    shapeUnpublishedVersion(c, mapping, row, formatted);
    dropCurrencyColumns(c, mapping, formatted, options);
    shapeOwnerAnnotations(formatted, mapping.logicalName);
    // Keyed organization-owned reads retain their organization lookup under $select;
    // a collection only includes it when selected or when reading every column.
    if (!options?.grouped) shapeOrganizationLookup(c, mapping, formatted, options?.single === true);
    if (!options?.grouped) shapePrincipalKey(c, mapping, formatted);
    // A picklist value with no option still answers its FormattedValue, as null (a value of -1, for example).
    shapeChoiceFormatted(mapping, formatted);
    shapeManagedProperties(c, mapping, formatted);
    const named =
      options?.pageCurrency ??
      ((options?.single === true || (Boolean(c.dataverseHttpReader) && !c.portal)) && moneyNamed(c, mapping));
    // The base currency lookup is answered only for a row that holds one (currencyOnWrite). A selected lookup the row does not hold is null.
    const held = currencyHeld(c, mapping, row[mapping.idColumn]);
    const own = held ? rowCurrencyOf(c, mapping, row) : null;
    shapeMoney(mapping, formatted, { currencyWanted: held && (currencySelected(c) || named), named, own });
    selectedSystemValues(c, mapping, row, formatted);
    nameSelectedFiles(c, mapping, c.url.searchParams.get('$select'), options?.page?.[0] ?? row, row, formatted);
    shapeMissingCurrency(c, mapping, formatted, held, options?.pageCurrency);
    if (options?.allColumns) fillColumns(c, mapping, formatted);
    // After fillColumns: the _base amounts copy the base currency's text, and stay in the base currency.
    restateMoney(mapping, formatted, own);
    const backReferences = options?.expand?.length
      ? pageExpansions(c, mapping, row, formatted, options.expand, {
          collection: options.single !== true,
          leads: options.leads ?? leadingChildren([row], options.expand),
        })
      : [];
    // An aggregate or group is a projection, not a stored entity with credential-presence flags.
    if (!options?.aggregated) shapeValueFlags(c, mapping, storedRowOf(c, mapping, formatted) ?? row, formatted);
    projectRow(c, mapping, formatted, options?.expand, {
      single: options?.single === true,
      lead: options?.lead,
      ordered: onlyOrdered(c, selectedColumns(c)),
      // $select=* leaves a write-only column out (dataverse-query-reader observation of 2026-12-15).
      allColumns: options?.allColumns === true && !c.url.searchParams.has('$select'),
    });
    const result = orderHttpRow(c, mapping, formatted, options?.expand);
    if (!options?.page && !options?.grouped) linkRows(c, mapping, [result], { expand: options?.expand });
    for (const reference of backReferences) shapeParallelLookup(mapping, result, reference);
    if (options?.expand?.length && c.bound)
      shapeBound(c, mapping, result, c.bound, { single: options.single === true, depth: 1 });
    return result;
  }

  // Only entity rows and explicitly declared expanded relationships participate.
  // Run after row/column projection so metadata order cannot admit a hidden field.
  const propertyOrderOf = (c, mapping, form) =>
    c.propertyOrder?.(mapping.logicalName, form) ?? metadataOrderOf(c, mapping.logicalName);
  // The order derives from every column definition of the table: a request that reads many rows derives it once.
  function metadataOrderOf(c, logical) {
    const orders = (c.metadataOrders ??= new Map());
    if (!orders.has(logical)) orders.set(logical, metadata?.httpPropertyOrder?.(logical));
    return orders.get(logical);
  }
  function orderHttpRow(c, mapping, formatted, expand = []) {
    if (!c.dataverseHttpReader) return formatted;
    const result = httpRow(c, mapping, orderODataProperties(formatted, propertyOrderOf(c, mapping)), readDefinition);
    // Complex values follow the plain columns, before what is expanded (live open33 filter.000, open27 bound.044).
    for (const name of Object.keys(result).filter(
      (key) => !key.includes('@') && isManagedProperty(readDefinition(mapping, key)),
    )) {
      const value = result[name];
      delete result[name];
      result[name] = value;
    }
    for (const { navigation } of expand) {
      const entries = Object.entries(result).filter(([key]) => key === navigation || key.startsWith(`${navigation}@`));
      for (const [key] of entries) delete result[key];
      Object.assign(result, Object.fromEntries(entries));
    }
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

  // Under full metadata a row links what it leads to: the lookups its answer holds, every other navigation of a row read
  // whole, and what it expands; a row read whole names the operations bound to it. The rows of one answer hold the same
  // lookups, whether each has a value or not. Evidence: live open28 full.*.
  const linkedNavigations = (c, mapping) => c.linkedNavigations?.(mapping.logicalName) ?? navigationNames(c, mapping);
  /** The navigations that a whole row links under full metadata, for the rows of the Dataverse connector; kept until a
   * definition changes, as a flow can write many rows. */
  const linkedNavigationsInternal = (logical) => {
    if (!connectorNavigations.has(logical))
      connectorNavigations.set(
        logical,
        createDefinitionsMemo(store, () => {
          const mapping = store.resolveMapping(logical);
          return linkedNavigations({}, mapping).filter((name) => !isValueColumn(mapping, name));
        }),
      );
    return connectorNavigations.get(logical)();
  };
  const connectorNavigations = new Map();
  // A column that holds an id is a value, also where a navigation has its name.
  const isValueColumn = (mapping, name) =>
    name === mapping.idColumn ||
    fieldKind(readDefinition(mapping, name)) === 'guid' ||
    // A user and a team hold the id of their organization as a value.
    (name === 'organizationid' && ['systemuser', 'team'].includes(mapping.logicalName));
  const lookupNavigation = (mapping, key, users) => {
    const column = LOOKUP_VALUE.exec(key) && lookupName(key);
    if (!column || (!users && USER_LOOKUPS.test(column))) return null;
    const named = Object.entries(store.relationshipsFor(mapping)).find(
      ([, rel]) => rel?.many === false && rel.from === column,
    );
    return named?.[0] ?? (column === 'ownerid' ? column : null);
  };
  const lookupName = (key) => /^_(.+)_value$/.exec(key)?.[1] ?? key;
  // The columns a row holds a value of, outside its expansions, and the navigations of those that are lookups.
  function heldLookups(mapping, first, expanded) {
    const columns = new Set();
    const navigations = new Map();
    for (const key of Object.keys(first)) {
      if (key.includes('@') || first[key] == null || expanded.includes(key)) continue;
      columns.add(lookupName(key));
      const navigation = first[`${key}${NAVIGATION}`] ?? lookupNavigation(mapping, key);
      if (navigation) navigations.set(lookupName(key), navigation);
    }
    return { columns, navigations };
  }
  function linkRows(
    c,
    mapping,
    rows,
    { expand = [], select = c.url.searchParams.get('$select'), item = null, fetched = null } = {},
  ) {
    if (!rows[0]?.['@odata.editLink']) return;
    if (fetched) {
      // A platform lookup without an imported relationship has the navigation of its own name.
      const names = fetched.map((name) => lookupNavigation(mapping, `_${name}_value`, true) ?? name);
      for (const row of rows) linkNavigations(row, row['@odata.id'], new Set(names));
      return;
    }
    const chosen = projectionColumns(item ? item.select : select);
    const whole = c.wholeRows || chosen == null || chosen.includes('*');
    const expanded = (expand ?? []).map((spec) => spec.navigation);
    // The lookups the first row holds come first, in every row (live q17w p.media.33).
    const [first] = rows;
    const { columns, navigations } = heldLookups(mapping, first, expanded);
    const own = (name) => !expanded.includes(name) && !isValueColumn(mapping, name);
    const held = columnBagOrder([...columns], (name) => readDefinition(mapping, name))
      .map((name) => navigations.get(name))
      .filter((name) => name && own(name));
    const others = whole ? linkedNavigations(c, mapping).filter(own) : [];
    const names = new Set([...held, ...others, ...expanded]);
    // A query for every column by star links no operations (live open30 pathFull.053, open31 wholeFull.001).
    const starred = /(?:^|,)\s*\*/.test((item ? item.select : select) ?? '');
    const operations = whole && !starred ? (c.rowOperations?.(mapping.logicalName) ?? []) : [];
    for (const row of rows) {
      const url = row['@odata.id'];
      linkNavigations(row, url, names);
      // Beside an expansion an operation has its bare name for a title (live open28 full.017, q17w p.media.33).
      linkOperations(row, url, operations, { nested: Boolean(item || expand?.length) });
      for (const spec of expand ?? []) linkExpanded(c, mapping, row, spec);
    }
  }
  function linkExpanded(c, mapping, row, spec) {
    const rel = readNavigation(c, mapping, spec.navigation);
    const value = row[spec.navigation];
    if (!rel || value == null || typeof value !== 'object') return;
    if (rel.principal) {
      const edit = `owners(${value.ownerid})`;
      const url = `${c.origin}/api/data/${c.version}/${edit}`;
      Object.assign(value, {
        '@odata.type': '#Microsoft.Dynamics.CRM.principal',
        '@odata.id': url,
        '@odata.editLink': edit,
        'ownerid@odata.type': '#Guid',
      });
      linkNavigations(value, url, c.linkedNavigations?.('principal') ?? []);
      return;
    }
    const target = store.resolveMapping(rel.entity);
    if (Array.isArray(value))
      row[`${spec.navigation}@odata.type`] = `#Collection(Microsoft.Dynamics.CRM.${target.logicalName})`;
    linkRows(c, target, Array.isArray(value) ? value : [value], { expand: spec.expand, item: spec });
  }

  // The stored row behind a projected row. Each table is read once per request into an id map (c.storedRows), so a page
  // makes one pass over its table however many rows it returns.
  function storedRowOf(c, mapping, projected) {
    const id = projected[mapping.idColumn];
    // The store's key index answers for a stored table; what it does not know is searched in the map below.
    if (typeof id === 'string' && !isElastic(mapping) && !c.storedRows?.has(mapping.logicalName)) {
      const found = store.primaryKeySubset?.(mapping, [id])?.find((row) => idKey(row[mapping.idColumn]) === idKey(id));
      if (found) return found;
    }
    const tables = (c.storedRows ??= new Map());
    if (!tables.has(mapping.logicalName))
      tables.set(
        mapping.logicalName,
        rowsById(store.tableRows(mapping.logicalName, { readOnly: true }), mapping.idColumn),
      );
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

  // The file columns of a $select that the row answers.
  function selectedFiles(mapping, select, formatted) {
    return (projectionColumns(select) ?? []).filter((name) => {
      const definition = readDefinition(mapping, name);
      return (
        formatted[name] !== undefined &&
        fieldKind(definition) === 'file' &&
        definition.dataverseType !== 'image' &&
        !unreadableColumn(mapping.logicalName, name)
      );
    });
  }
  // A file the caller may not read (null here) keeps its name to itself.
  function nameFile(c, mapping, name, projected, formatted) {
    const held = formatted[name] == null ? null : storedRowOf(c, mapping, projected);
    formatted[`${name}_name`] ??= held?.[`${name}_name`] ?? null;
  }
  // A selected file column brings the name of the file when the first row of the page holds a file: then every row has the
  // name, null without a file. When it holds none, no row has it (live q17w media.select.4; recorded 2026-12-24, two runs).
  // `first` is the first row as this caller reads it, so a file hidden from the caller counts as none.
  function nameSelectedFiles(c, mapping, select, first, projected, formatted) {
    if (!readsNatively(c)) return;
    for (const name of selectedFiles(mapping, select, formatted))
      if (first[name] != null) nameFile(c, mapping, name, projected, formatted);
  }
  // The first related row of the whole page for each expanded collection: the rows in their order, those without any
  // skipped. It decides for the related rows of every row (recorded 2026-12-24, two runs).
  const leadingChildren = (rows, expand) =>
    new Map(
      expand.map(({ navigation }) => [
        navigation,
        rows.find((row) => Array.isArray(row[navigation]) && row[navigation].length)?.[navigation][0],
      ]),
    );
  function selectedSystemValues(c, mapping, projected, formatted) {
    if (!metadata?.recordFields) return;
    const selected = selectedColumns(c);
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
      formatted.timezoneruleversionnumber = timeZoneRuleVersion();
      formatted[`timezoneruleversionnumber${FORMATTED}`] = formattedValue(
        formatted.timezoneruleversionnumber,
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
    if (selectedColumns(c) != null) return;
    const { names, moneys, dateColumns } = columnNamesOf(mapping);
    if (formatted[CURRENCY] != null) fillRateColumns(c, mapping, formatted, moneys);
    stampSystemValues(mapping, formatted, dateColumns);
    // An expanded navigation that shares its lookup's name hides the projected value; the column still answers it.
    for (const name of names) {
      const lookup = name in formatted ? null : /^_(\w+)_value$/.exec(name)?.[1];
      const value = lookup && formatted[lookup] && storedRowOf(c, mapping, formatted)?.[lookup];
      if (value == null) continue;
      c.formatter.writeLookup(formatted, mapping, lookup, value, name);
      shapeOwnerAnnotations(formatted, mapping.logicalName);
    }
    for (const name of names) if (!(name in formatted)) formatted[name] = null;
    documentedColumns(c, mapping, formatted);
  }

  // The exchange rate and base amounts are stamped when the row is written (dataverse-currency.mjs), so a stored row
  // answers them as stored. A row without a rate, as one of a data pack, reads as the base currency: rate 1, each base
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
    const key = `${mapping.logicalName}:names`;
    const known = projectionFields?.get(key);
    if (known) return known;
    const found = readColumnNames(mapping);
    projectionFields?.set(key, found);
    return found;
  }
  function readColumnNames(mapping) {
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
  // W/"n" and versionnumber agree. A filled date column of a row that has no stored timezoneruleversionnumber
  // (a seeded row, or one that the portal wrote) shows the version of UTC, because its writer is not known.
  function stampSystemValues(mapping, formatted, dateColumns) {
    const declared = metadata?.recordFields ? readFieldsOf(mapping.logicalName) : null;
    if (hasStateColumns(mapping) && (!declared || declared.statecode || declared.statuscode)) {
      if (formatted.statecode == null) formatted.statecode = mapping.recordDefaults?.statecode ?? 0;
      const status =
        mapping.stateStatusDefaults?.[formatted.statecode] ??
        mapping.recordDefaults?.statuscode ??
        (Number(formatted.statecode) === 0 ? 1 : undefined);
      // A status that was cleared stays empty.
      if (formatted.statuscode === undefined && status !== undefined) formatted.statuscode = status;
    }
    const etagNumber = /^W\/"(\d+)"$/.exec(formatted['@odata.etag'] ?? '');
    if ((!declared || declared.versionnumber) && formatted.versionnumber == null && etagNumber)
      formatted.versionnumber = Number(etagNumber[1]);
    if (
      (!declared || declared.timezoneruleversionnumber) &&
      formatted.timezoneruleversionnumber === undefined &&
      dateColumns.some((name) => formatted[name] != null)
    )
      formatted.timezoneruleversionnumber = timeZoneRuleVersion();
    if (typeof formatted.timezoneruleversionnumber === 'number')
      formatted[`timezoneruleversionnumber${FORMATTED}`] ??= formattedValue(
        formatted.timezoneruleversionnumber,
        { dataverseType: 'int' },
        store.state.settings,
      );
  }

  // Below an expansion the related row hides the lookup column it is read through; a row with all its columns has both.
  function restoreLookup(c, mapping, row, rel, item, whole) {
    const name = `_${rel.from}_value`;
    if (!whole || rel.from !== item.navigation || row[name] != null) return;
    const lookup = rowOf(c, mapping, row[mapping.idColumn])?.[rel.from];
    if (lookup == null) return;
    c.formatter.writeLookup(row, mapping, rel.from, lookup, name);
    const ordered = orderODataProperties(row, propertyOrderOf(c, mapping));
    for (const key of Object.keys(row)) delete row[key];
    Object.assign(row, ordered);
    writtenLast(row, item.navigation);
  }
  // Every column of a table, the unset ones as null, in the order its type declares them.
  function everyColumn(c, mapping, row, form) {
    for (const name of columnNamesOf(mapping).names) if (!(name in row)) row[name] = null;
    return orderODataProperties(documentedColumns(c, mapping, row, form), propertyOrderOf(c, mapping, form));
  }
  // The organization's document decides which columns a standard table has: one it declares is written even when Mirage's own
  // catalogue does not know it, and one it leaves out is not.
  function documentedColumns(c, mapping, row, form) {
    const document =
      c.dataverseHttpReader &&
      !c.portal &&
      standardTableDef(mapping.logicalName) &&
      c.propertyOrder?.(mapping.logicalName, form);
    if (!document) return row;
    const known = new Set(document);
    const stored = rowOf(c, mapping, row[mapping.idColumn]) ?? {};
    const declared = new Set(columnNamesOf(mapping).names);
    for (const name of document) {
      if (name in row || declared.has(name) || binaryTwin(name, declared)) continue;
      row[name] = stored[/^_(.+)_value$/.exec(name)?.[1] ?? name] ?? null;
    }
    for (const key of Object.keys(row)) {
      const name = key.split('@')[0];
      if (declared.has(name) && !known.has(name)) delete row[key];
    }
    return row;
  }
  // A reference selects no column of the row it names, so its id comes from the lookup that holds it.
  function referencedId(c, mapping, row, rel, item, value) {
    const held = value && (value[store.resolveMapping(rel.entity).idColumn] ?? value.ownerid);
    if (held != null) return held;
    const stored = rowOf(c, mapping, row[mapping.idColumn])?.[item.navigation === 'ownerid' ? 'ownerid' : rel.from];
    return typeof stored === 'object' ? (stored?.id ?? null) : (stored ?? null);
  }
  // The form a reference has beside the rows of other expansions and below one: the key and the name of the row, and no
  // more than null for a user or a team (live open24 owner.*, nested.*).
  function heldReference(c, item, target, id) {
    const owner = item.navigation === 'ownerid';
    if (!owner && (target.logicalName === 'systemuser' || target.logicalName === 'team')) return null;
    const name = target.nameColumn ?? standardTableDef(target.logicalName)?.primaryNameAttribute;
    return {
      ...(owner ? { '@odata.type': `#Microsoft.Dynamics.CRM.${target.logicalName}` } : {}),
      [target.idColumn]: id,
      __DisplayName__: rowOf(c, target, id)?.[name] ?? null,
      IsReferencedQueryCall: true,
    };
  }
  // The rows of each expansion as its own $select and $expand read them, after the projection of the columns the caller sees.
  function shapeBound(c, mapping, row, items, level) {
    // References follow the rows of the other expansions.
    for (const item of [...(items ?? [])].sort((a, b) => Number(Boolean(a.ref)) - Number(Boolean(b.ref)))) {
      const value = writtenLast(row, item.navigation);
      if (item.ref || value == null || typeof value !== 'object') continue;
      const rel = readNavigation(c, mapping, item.navigation);
      const target = store.resolveMapping(rel.entity);
      const columns = expandedColumns(item, level);
      if (level.depth > 1 && !item.many) restoreLookup(c, mapping, row, rel, item, level.whole);
      if (item.navigation === 'ownerid') {
        row[item.navigation] = expandedOwner(value, target);
        continue;
      }
      const shape = (child) => {
        let shaped = child;
        if (shaped.ownerid === undefined) {
          shapePrincipalKey(c, target, shaped);
          if (shaped.ownerid !== undefined) shaped = orderODataProperties(shaped, propertyOrderOf(c, target));
        }
        if (columns === 'all') shaped = everyColumn(c, target, shaped, { expanded: true });
        else if (columns !== 'named')
          shaped = orderODataProperties(documentedColumns(c, target, shaped), propertyOrderOf(c, target));
        if (level.depth > 1 && columns !== 'named' && shaped['@odata.etag'] === undefined) {
          const stored = rowOf(c, target, shaped[target.idColumn]);
          if (stored) shaped = { '@odata.etag': store.etag(stored), ...shaped };
        }
        for (const inner of item.expand) if (inner.ref) shaped = shapeNestedReference(c, target, shaped, inner);
        shapeBound(c, target, shaped, item.expand, { ...level, depth: level.depth + 1, whole: columns !== 'named' });
        if (columns !== 'held' && columns !== 'unversioned') return shaped;
        const held = heldColumns(
          item,
          shaped,
          item.expand.map((inner) => inner.navigation),
        );
        if (columns === 'unversioned') delete held.versionnumber;
        return held;
      };
      row[item.navigation] = Array.isArray(value) ? value.map(shape) : shape(value);
    }
    return row;
  }
  // Below an expansion the platform writes the reference it holds itself (live open22 items.006, items.009).
  function shapeNestedReference(c, mapping, row, item) {
    const value = row[item.navigation];
    const rel = readNavigation(c, mapping, item.navigation);
    if (rel.many !== false && rel.platform) throw attributeError(mapping, rel.to);
    if (value == null) return row;
    if (rel.many !== false) return { ...row, [item.navigation]: [] };
    const target = store.resolveMapping(rel.entity);
    const id = referencedId(c, mapping, row, rel, item, value);
    const reference = heldReference(c, item, target, id);
    delete row[item.navigation];
    const name = referenceColumn(rel, item);
    writeReference(c, row, mapping, name, id);
    return Object.assign(orderODataProperties(row, propertyOrderOf(c, mapping)), { [item.navigation]: reference });
  }
  // A joined query reads the version of a row with all its columns, and not beside named ones (live open22 parent.*).
  const readsWhole = (c, item) => {
    const bound = c.bound?.find(({ navigation }) => navigation === item.navigation);
    return Boolean(bound) && expandedColumns(bound, { single: false, depth: 1 }) !== 'named';
  };
  // The owner columns all read the stored owner, each under its own name.
  const referenceColumn = (rel, item) =>
    ['ownerid', 'owninguser', 'owningteam'].includes(item.navigation) ? item.navigation : rel.from;
  // The value of a column that a relationship reads, beside its expansion: a lookup property with its annotations, or the
  // plain property of a uniqueidentifier column (an instance's seriesid).
  function writeReference(c, row, mapping, column, value) {
    if (fieldKind(readDefinition(mapping, column)) === 'guid') row[column] = value;
    else if (readsNatively(c)) c.formatter.writeLookup(row, mapping, column, value, `_${column}_value`);
    else row[`_${column}_value`] = value;
  }
  // An expanded lookup read as a reference: the lookup value beside the reference to its row.
  function shapeExpandedReference(c, mapping, rel, formatted, item, value, target) {
    if (readsNatively(c)) {
      const id = referencedId(c, mapping, formatted, rel, item, value);
      writeReference(c, formatted, mapping, referenceColumn(rel, item), id);
      formatted[item.navigation] = readsRows(c.bound ?? [])
        ? heldReference(c, item, target, id)
        : referenceTo(c, item, target, id);
      return;
    }
    const id = value[target.idColumn];
    writeReference(c, formatted, mapping, rel.from, id);
    formatted[item.navigation] = { '@odata.id': entityUrl(c.origin, c.version, target.entitySet, id) };
  }
  // The inverse collection of a lookup is empty on a keyed read. A collection read
  // returns its nested rows without ETags.
  function emptyInverseCollections(c, mapping, rel, target, item, value, collection) {
    for (const nested of item.expand ?? []) {
      const inverse = readNavigation(c, target, nested.navigation);
      if (!inverse?.many || inverse.intersect || inverse.entity !== mapping.logicalName || inverse.to !== rel.from)
        continue;
      if (collection) {
        for (const child of value[nested.navigation] ?? []) delete child['@odata.etag'];
      } else value[nested.navigation] = [];
    }
  }
  function shapeExpandedLookup(c, mapping, rel, formatted, item, collection) {
    const value = formatted[item.navigation];
    const target = store.resolveMapping(rel.entity);
    if (item.ref) {
      shapeExpandedReference(c, mapping, rel, formatted, item, value, target);
      return;
    }
    emptyInverseCollections(c, mapping, rel, target, item, value, collection);
    // Users and teams inherit the key of the owner type.
    if (c.dataverseHttpReader && !c.portal && (rel.entity === 'systemuser' || rel.entity === 'team') && !rel.principal)
      value.ownerid ??= value[target.idColumn];
    const key = value[target.idColumn] ?? (rel.principal ? value.ownerid : null);
    const stored = key == null ? null : rowOf(c, target, key);
    if (stored && (!collection || (item.navigation !== 'ownerid' && readsWhole(c, item))))
      value['@odata.etag'] = store.etag(stored);
  }

  // An expanded collection holds at most PAGE_CAP rows; its nav@odata.nextLink pages on through the navigation (nested paging).
  // A collection query links every expanded collection (short or empty too); its child row carries the parent's lookup; a
  // child with no $select carries every column. A keyed read supplies the expanded lookup ETag.
  function pageExpansion(c, mapping, row, formatted, spec, { collection, inverse, lead }) {
    const links = c.bound?.find((bound) => bound.navigation === spec.navigation)?.pairs;
    const item = links ? { ...spec, links } : spec;
    const rel = readNavigation(c, mapping, item.navigation);
    const value = formatted[item.navigation];
    restoreExpansionLookups(c, mapping, formatted, item, rel, value);
    if (!rel || value == null) return;
    if (!Array.isArray(value)) return shapeExpandedLookup(c, mapping, rel, formatted, item, collection);
    if (settleUnpagedExpansion(c, formatted, item, value, collection)) return;
    if (rel.many !== false) {
      const target = store.resolveMapping(rel.entity);
      for (const child of value) {
        shapeChild(c, mapping, row, rel, child, item, collection);
        nameSelectedFiles(c, target, item.select, lead ?? child, child, child);
      }
    }
    // The children of one row keep to the page size asked for it (live open8 place.one), not those of a row a lookup leads
    // to (live open34 nav.0.page).
    const paged = !collection && !c.throughLookup && c.dataverseHttpReader && !c.portal;
    const cap = (paged && cappedPage(c.prefer)) || PAGE_CAP;
    if (value.length <= cap) linkWholeExpansion(c, mapping, row, formatted, item, { rel, value, collection, inverse });
    else linkNextExpansionPage(c, mapping, row, formatted, item, { rel, value, collection, paged, cap });
  }
  // An expanded collection that is not paged: native references, and the rows of a joined query. True when it is one.
  function settleUnpagedExpansion(c, formatted, item, value, collection) {
    if (item.ref && readsNatively(c)) {
      formatted[item.navigation] = [];
      return true;
    }
    if (collection && item.expand?.some((inner) => !inner.ref) && c.dataverseHttpReader && !c.portal) {
      // Nested expansions come from one joined query: its rows have no version, no added lookup and no continuation.
      if (!readsWhole(c, item)) for (const child of value) delete child['@odata.etag'];
      return true;
    }
    return false;
  }
  // The lookup properties beside an expansion, before its rows are shaped.
  function restoreExpansionLookups(c, mapping, formatted, item, rel, value) {
    // An expansion sharing the lookup's name replaces the stored value in the projection.
    // Restore the separate lookup property for all-column reads before applying column security.
    if (rel?.many === false && rel.from === item.navigation && selectedColumns(c) == null) {
      const lookup = storedRowOf(c, mapping, formatted)?.[rel.from];
      if (c.dataverseHttpReader && !c.portal)
        c.formatter.writeLookup(formatted, mapping, rel.from, lookup ?? null, `_${rel.from}_value`);
      else formatted[`_${rel.from}_value`] = typeof lookup === 'string' ? lookup : (lookup?.id ?? null);
    } else if (
      rel?.principal &&
      Object.hasOwn(formatted, `_${item.navigation}_value`) &&
      c.dataverseHttpReader &&
      !c.portal
    ) {
      // owninguser and owningteam read the owner; their own lookup property follows the row they found.
      const id = value?.[store.resolveMapping(rel.entity).idColumn] ?? null;
      c.formatter.writeLookup(formatted, mapping, item.navigation, id, `_${item.navigation}_value`);
    }
    if (
      value === null &&
      item.ref &&
      rel?.many === false &&
      referenceColumn(rel, item) === rel.from &&
      readsNatively(c)
    ) {
      // A lookup to another table of a polymorphic column keeps its value beside the empty reference.
      const id = referencedId(c, mapping, formatted, rel, item, null);
      if (id != null) writeReference(c, formatted, mapping, rel.from, id);
    }
  }
  // A short page of expanded rows: a collection read links to it, a keyed read to the next page of its expansions.
  function linkWholeExpansion(c, mapping, row, formatted, item, { rel, value, collection, inverse }) {
    const token = collection || inverse ? null : nestedExpansionToken(c, mapping, row, item, rel, value);
    // The related rows of a row name no next page of what they expand (live q17w p.single.116).
    if ((collection && !(c.navigation && readsNatively(c))) || token) {
      const link = childLinks(c.origin, c.version, mapping.entitySet, row[mapping.idColumn], item.navigation, item, {
        nested: Boolean(token),
        token,
        star: Boolean(c.bound?.find((bound) => bound.navigation === item.navigation)?.star),
      });
      formatted[link.key] = link.url;
    }
  }
  // A page of expanded rows over its cap: cut to the cap, with the link to the next page.
  function linkNextExpansionPage(c, mapping, row, formatted, item, { rel, value, collection, paged, cap }) {
    const target = store.resolveMapping(rel.entity);
    const token = {
      pageNumber: 2,
      firstId: value[0][target.idColumn],
      lastId: value[cap - 1][target.idColumn],
      idColumn: target.idColumn,
      ...(collection
        ? { countOfRecords: value.length }
        : {
            parent: parentOf(mapping, row[mapping.idColumn], rel),
            ...(paged ? { orderColumns: childOrder(c, target, item, value[0], value[cap - 1]) } : {}),
          }),
    };
    value.length = cap;
    const link = childLinks(c.origin, c.version, mapping.entitySet, row[mapping.idColumn], item.navigation, item, {
      nested: true,
      token,
    });
    formatted[link.key] = link.url;
  }
  // The columns a page of expanded children was ordered by, with the values of its first and last row (live open34
  // nav.4.page). A secured column's values never travel in the cookie.
  function childOrder(c, target, item, first, last) {
    const [from, to] = [first, last].map((child) => rowOf(c, target, child[target.idColumn]) ?? {});
    const text = (value) => (value == null ? null : cursorText(value));
    const lookupColumn = (name) => name.replace(/^_(.+)_value$/, '$1');
    const label = (value) => {
      const logical = value?.logical_name ?? value?.logicalName;
      if (!logical) return null;
      const table = store.resolveMapping(logical);
      const name = table.nameColumn ?? standardTableDef(logical)?.primaryNameAttribute;
      return rowOf(c, table, value.id)?.[name] ?? value.name ?? null;
    };
    return parseOrderBy(item.orderby, { nativeSyntax: true })
      .map(({ path }) => path.join('/'))
      .filter((name) => !name.includes('/') && !coveredColumn(target, lookupColumn(name)))
      .map((name) => {
        const column = lookupColumn(name);
        const named = { name, first: text(from[column]), last: text(to[column]) };
        if (column !== name) [named.firstName, named.lastName] = [from, to].map((row) => label(row[column]));
        if (to[column] === '') named.lastEmpty = true;
        return orderCookieColumn(c, target, named);
      });
  }
  function pageExpansions(c, mapping, row, formatted, expand, { collection = true, leads } = {}) {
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
      pageExpansion(c, mapping, row, formatted, item, { collection, inverse, lead: leads?.get(item.navigation) });
    }
    return backReferences;
  }

  // A sibling self-referencing N:N changes the 1:N expansion's inverse lookup
  // and suppresses its child continuation on keyed reads.
  function parallelLookup(c, mapping, item) {
    if (!item.expand?.length || !projectionColumns(item.select)) return;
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

  // A keyed self-referencing N:N expansion leaves nested collections empty, including the inverse role, and so does a keyed
  // 1:N expansion (recorded 2026-12-23, two runs).
  function emptyNestedCollections(c, mapping, child, item) {
    for (const spec of item.expand ?? []) {
      const nested = relationshipOf(c, mapping, spec.navigation);
      if (nested?.many) child[spec.navigation] = [];
    }
  }

  // One expanded child of a collection: its referencing lookup, and every column when the expansion selects none.
  function shapeChild(c, mapping, row, rel, child, item, collection) {
    if (
      (collection || c.throughLookup) &&
      !rel.intersect &&
      rel.to &&
      rel.from &&
      child[`_${rel.to}_value`] === undefined
    )
      writeReference(c, child, store.resolveMapping(rel.entity), rel.to, row[rel.from] ?? null);
    const target = store.resolveMapping(rel.entity);
    if (!collection && rel.intersect && rel.entity === mapping.logicalName)
      emptyNestedCollections(c, mapping, child, item);
    else if (!collection && !rel.intersect && readsNatively(c)) emptyNestedCollections(c, target, child, item);
    if (item.select) return;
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
  // The hierarchy security settings Mirage keeps on the organization row are no columns of it unless the table declares
  // them (live open24 star.010, open23 expand.024: an expanded organization has neither).
  function removeSettingColumns(mapping, formatted) {
    const all = declaredFields(mapping.logicalName, true);
    if (!all) return;
    for (const name of HIERARCHY_SETTING_COLUMNS) if (!Object.hasOwn(all, name)) delete formatted[name];
  }
  // A platform table answers the columns its metadata declares: the audit and state stamps the store keeps on every row are
  // none of a table that has none (live cov9-writes/1797673579065 writes.r9-attachment-create-with-body: an activitymimeattachment
  // has no createdon, createdby, statecode or statuscode).
  function removeUndeclaredStamps(mapping, formatted) {
    if (!standardTableDef(mapping.logicalName)) return;
    const all = declaredFields(mapping.logicalName, true);
    if (!all) return;
    for (const key of Object.keys(formatted)) {
      const name = key.split('@')[0];
      const column = /^_(.+)_value$/.exec(name)?.[1] ?? name;
      if (UNDECLARED_STAMPS.has(column) && !Object.hasOwn(all, column)) delete formatted[key];
    }
  }
  const invalidODataField = (field) =>
    (field.dataverseMetadata?.IsValidODataAttribute ?? field.columnMetadata?.isValidODataAttribute) === false;
  function removeInvalidODataFields(mapping, formatted) {
    const names = declaredNamesWhere(mapping.logicalName, invalidODataField);
    if (!names.size) return;
    // One pass over the row: each choice and lookup of a wide table declares such a column.
    for (const key of Object.keys(formatted)) if (names.has(key.split('@', 1)[0])) delete formatted[key];
  }
  function projectExpandedRows(c, mapping, formatted, expand, { single = false, masked = false } = {}) {
    for (const spec of expand) {
      const rel = readNavigation(c, mapping, spec.navigation);
      const value = formatted[spec.navigation];
      if (!rel || value == null || typeof value !== 'object') continue;
      const target = store.resolveMapping(rel.entity);
      for (const item of [].concat(value) /* NOSONAR: preserve concat spreadability semantics */)
        // UnMaskedData lifts no mask from the related rows of a set (recorded 2026-12-24, two runs).
        if (item && typeof item === 'object')
          projectExpandedRow(c, target, rel, spec, item, masked || (rel.many !== false && !single));
    }
  }
  function projectExpandedRow(c, target, rel, spec, item, masked) {
    if (c.dataverseHttpReader && !rel.principal) shapeOwnerAnnotations(item, target.logicalName);
    // The related rows of a whole page come from one joined read, whose first row decides (live q17w media.expand.0).
    const leads = (c.relatedLeads ??= new Map());
    if (!leads.has(spec)) leads.set(spec, item[target.idColumn]);
    projectRow(c, target, item, spec.expand ?? [], { whole: !spec.select, lead: leads.get(spec), masked });
  }
  function projectRow(
    c,
    mapping,
    formatted,
    expand = [],
    { single = false, whole = false, lead = null, ordered = [], allColumns = false, masked = false } = {},
  ) {
    removeInvalidODataFields(mapping, formatted);
    removeSettingColumns(mapping, formatted);
    removeUndeclaredStamps(mapping, formatted);
    removeUnreadableFields(mapping, formatted, allColumns);
    nullAdminOnlyFields(c, mapping, formatted);
    runHooks('project', c, mapping, formatted, {
      single,
      whole,
      lead,
      ordered,
      masked,
      maskNames: projectionMasks ?? undefined,
    });
    projectExpandedRows(c, mapping, formatted, expand, { single, masked });
  }
  // The administrator-only columns of a table (ADMIN_READ_COLUMNS), for this caller: none for a System Administrator.
  function adminOnlyColumns(c, logical) {
    const names = ADMIN_READ_COLUMNS[logical] ?? [];
    return names.length && !isSystemAdministrator(principals, c.user) ? names : [];
  }
  // A caller who is not an administrator reads each named administrator-only column as null, where the read names it.
  function nullAdminOnlyFields(c, mapping, formatted) {
    const selected = selectedColumns(c);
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
  // A read with no $select answers a write-only column (valid for create or update, not for read) as null, whatever it holds
  // (live cov2-cross std-organization-full-row tokenkey, std-contact-annotated subscriptionid, open48 star.030 thumbprint);
  // a column valid for none of them is left out (open48 star.022 baseisocurrencycode, star.030 isinternal), and so is one an
  // is<column>set column answers for (shapeValueFlags).
  function removeUnreadableFields(mapping, formatted, allColumns = false) {
    const all = declaredFields(mapping.logicalName, true);
    for (const [name, field] of declaredWhere(mapping.logicalName, unreadableField)) {
      const held = name in formatted;
      for (const key of Object.keys(formatted)) {
        const base = key.split('@')[0];
        if (base === name || base === `_${name}_value`) delete formatted[key];
      }
      if (allColumns && held && writeOnlyField(field) && !all[`is${name}set`]) formatted[name] = null;
    }
  }
  // An is<column>set flag answers whether the stored value of a hidden column holds one (Learn: IsAuthValueSet, IsSASKeySet and
  // IsSASTokenSet). It is answered when the read returns it: a read with no $select, or one that names the flag.
  function shapeValueFlags(c, mapping, row, formatted) {
    const selected = selectedColumns(c);
    const all = declaredFields(mapping.logicalName, true) ?? {};
    for (const [name] of declaredWhere(mapping.logicalName, unreadableField)) {
      const flag = `is${name}set`;
      if (!all[flag] || (selected != null && !selected.includes(flag))) continue;
      formatted[flag] = row[name] != null && row[name] !== '';
    }
  }

  function rowOf(c, mapping, id, partitionId = null) {
    return String(id).includes('=')
      ? (store.findByKey(mapping, id) ?? null)
      : (store.get(mapping.logicalName, id, c.identity, { partitionId, skipPluginRead: true }) ?? null);
  }

  // Resolves the addressed row by primary key or alternate key; row is null when absent.
  // The message names a key and a column as the organization labels them.
  const columnLabel = (definition) => displayLabel(store, definition);
  const withKeyViolation = (mapping, data, fn) =>
    translateKeyViolation(
      mapping,
      data,
      (name) => columnLabel(readDefinition(mapping, name)) ?? name,
      fn,
      (key) => keyLabel(store, mapping, key),
    );
  function lookupKey(c, mapping, text) {
    if (readsNatively(c) && repeatsKeyName(text)) throw keyNamesRepeated();
    const parsed = parseKey(text);
    if (!parsed) throw keySyntaxError(text) ?? invalid('Invalid argument.');
    if (parsed.id)
      return {
        id: parsed.id,
        text: parsed.id,
        row: rowOf(c, mapping, parsed.id, isElastic(mapping) ? c.partitionId : null),
        alternate: null,
      };
    const kindOf = (name) => fieldKind(readDefinition(mapping, name));
    const named = keyColumns(mapping, text, kindOf);
    if (readsNatively(c) && (named == null || !keyAsDeclared(mapping, named, kindOf))) throw keyNotDeclared(mapping);
    const columns = named ?? text;
    let row;
    try {
      row = store.findByKey(mapping, columns) ?? null;
    } catch (error) {
      // The store refuses an alternate-key name the entity does not declare; native words that as the key rule (400 0x80060888).
      if (error?.code === 'InvalidKey' && error.details?.innerCode === '0x80040203') throw keyNotDeclared(mapping);
      throw error;
    }
    return { id: row ? row[mapping.idColumn] : null, text, row, alternate: parseKey(columns).alternate };
  }

  function parentRow(c, mapping, operation) {
    const key = lookupKey(c, mapping, c.route.key);
    if (!key.row) throw missingByKey(c, mapping, key);
    authorize(c, mapping.logicalName, operation, mapping, key.row);
    return key;
  }

  // The page size bounds one page. The store also applies $top across the entire result, including continuations.
  function collectionParams(c, mapping) {
    if (readsNatively(c) && !c.context) readCollectionOptions(c, mapping);
    const params = new URLSearchParams(c.url.searchParams);
    params.delete('tag');
    params.delete('');
    params.delete('$skiptoken');
    params.delete('$deltatoken');
    return projectionParams(c, mapping, params);
  }

  // Dataverse answers 400 0x80060888 for an unknown $select column; the store would project an empty row instead.
  // $select=* names every column and is checked as such.
  function assertSelect(c, mapping, text) {
    if (!text) return;
    if (c.dataverseHttpReader && !c.portal && /^\s*\$it\s*$/.test(text.split(',')[0]))
      throw invalid(`Found system token '$it' in select or expand clause '${text}'.`, '0x80060888');
    for (const name of text
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part && part !== '*')) {
      // A selected navigation is accepted, named in the context, and adds nothing.
      if (c.dataverseHttpReader && !c.portal && readNavigation(c, mapping, name)) continue;
      assertSelected(c, mapping, name);
    }
  }
  function assertSelected(c, mapping, name) {
    // shapeOrganizationLookup supplies the organization even when the Solution omits its system column.
    if (
      name === '_organizationid_value' &&
      ownershipOf(mapping.logicalName, undefined, mapping) === 'org' &&
      !declaredFields(mapping.logicalName, true)?.organizationid
    )
      return;
    // Standard file columns can still name a fileattachment navigation in $select even when the scalar
    // is unavailable. Keep the usual restrictions on values, filters, orders and property paths.
    if (c.dataverseHttpReader && !c.portal && mapping.standardTable) {
      const field = standardTableDef(mapping.logicalName)?.attributes?.[name];
      if (field?.type === 'file' && disabledFile(field) && unreadableColumn(mapping.logicalName, name)) return;
    }
    assertProperty(mapping, name, c);
  }
  function projectionParams(c, mapping, params) {
    const text = params.get('$select');
    let select;
    if (readsNatively(c)) select = columnSelect(c, mapping, text);
    else {
      assertSelect(c, mapping, text);
      assertQueryMembers(c, mapping, params);
      select = withIdSelect(text, mapping.idColumn);
    }
    if (select != null) params.set('$select', select);
    else params.delete('$select');
    return params;
  }

  // The columns of a $select list, without the navigations it names, and the columns they bring along. Every column of an
  // elastic table brings the row's version (recorded 2026-12-22, two runs, a filtered list).
  function columnSelect(c, mapping, text) {
    const names = parseSelect(text);
    if (!names?.length) return null;
    const columns = names.filter((name) => !readNavigation(c, mapping, name));
    if (!columns.length) return mapping.idColumn;
    const brought = [
      ...(isElastic(mapping) ? ['versionnumber'] : []),
      ...columns.flatMap((name) => selectedWith(mapping.logicalName, name)),
    ].filter((name) => !columns.includes(name));
    const selected = brought.length ? [...columns, ...brought] : columns;
    const list = !brought.length && columns.length === names.length ? text : selected.join(',');
    return withIdSelect(list, mapping.idColumn, selected);
  }

  // Single rows only project $select and $expand (and aliases); filters never apply to a key read.
  function entityParams(c, mapping) {
    if (readsNatively(c)) readRowOptions(c, mapping);
    const params = new URLSearchParams();
    for (const [name, value] of c.url.searchParams) {
      if (name === '$expand' || name === '$select' || name.startsWith('@')) params.append(name, value);
    }
    return projectionParams(c, mapping, params);
  }

  // allColumns: a read with no $select answers every column, and so does a write representation (unset ones as null); a $select list is projected as given.
  function entityBody(c, mapping, id, params, { allColumns = false } = {}) {
    return projectPage(() => entityProjectedBody(c, mapping, id, params, { allColumns }));
  }

  // A row read that selects an address composite also answers the parts it is composed of that hold a value (live
  // cov2-odata-query standard.contactRetrieve: address1_composite brings address1_line1, _city, _stateorprovince, _postalcode
  // and _country).
  function compositeParts(c, mapping, params) {
    if (!readsNatively(c)) return [];
    const selected = parseSelect(params.get('$select')) ?? [];
    return selected.flatMap((name) => {
      const prefix = ADDRESS_COMPOSITE.exec(name)?.[1];
      if (!prefix || !readDefinition(mapping, name)) return [];
      return ADDRESS_PARTS.map((part) => `${prefix}_${part}`).filter(
        (part) => !selected.includes(part) && readDefinition(mapping, part),
      );
    });
  }

  function entityProjectedBody(c, mapping, id, readParams, { allColumns }) {
    const parts = compositeParts(c, mapping, readParams);
    const params = new URLSearchParams(readParams);
    if (parts.length) params.set('$select', [params.get('$select'), ...parts].join(','));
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
          ...expandRelatedEntities(mapping, c.parseExpand(params.get('$expand'))),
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
    const format = (row) => projectPage(() => formatEntityBody(c, mapping, id, params, allColumns, parts, row));
    return typeof projected?.then === 'function' ? projected.then(format) : format(projected);
  }
  function formatEntityBody(c, mapping, id, params, allColumns, parts, projected) {
    if (!projected) throw notFoundRecord(mapping.logicalName, id);
    const formatted = formatRow(c, mapping, projected, {
      etag: true,
      expand: c.parseExpand(params.get('$expand')),
      allColumns,
      single: true,
    });
    for (const part of parts) if (formatted[part] == null) delete formatted[part];
    return {
      '@odata.context': contextFor(c, `${suffixFor(c, mapping)}/$entity`),
      ...keepAnnotations(formatted, c.include),
    };
  }

  const collectionBase = (c, mapping) => `${c.origin}/api/data/${c.version}/${mapping.entitySet}`;
  // A tracked page names itself: its continuation stays tracked without the preference.
  const tracking = (c) =>
    c.prefer.trackChanges ||
    c.url.searchParams.has('$deltatoken') ||
    Boolean(decodeTrackedToken(c.url.searchParams.get('$skiptoken')));

  // The revision a $deltatoken names; the token is parsed by the change log and never inspected here.
  function deltaRevision(c) {
    const token = changes.parse(c.url.searchParams.get('$deltatoken'));
    if (!token) throw invalid(`Unable to parse the data token: ${c.url.searchParams.get('$deltatoken')}`);
    return token.revision;
  }

  // The link to the next page of a delta: the same $deltatoken, then a tracked cookie that bounds the changes at the first
  // page's version (live cov6-operations 1797653526063 r6-delta-follow-paged and .next1).
  function deltaNextLink(c, mapping, { pageNumber, min, max, last }) {
    const cookie = encodeTrackedToken({
      pageNumber,
      table: metadata?.schemaName?.(mapping.logicalName) ?? mapping.logicalName,
      min,
      max,
      last,
    });
    const delta = linkOf(
      c,
      collectionBase(c, mapping),
      '$deltatoken',
      encodeDeltaToken(c.url.searchParams.get('$deltatoken')),
      {
        raw: true,
      },
    );
    return `${delta}&$skiptoken=${skipTokenQueryValue(cookie)}`;
  }

  // Delta read: rows changed after the token's revision in version order, then one $deletedEntity entry per deleted row. A
  // page size smaller than the changes pages them: each page but the last links on, the last carries a fresh delta link at
  // the first page's version (live cov6-operations 1797653526063 r6-delta-follow-paged, .next1 and .next2). A page resumes
  // at a place in the change log, which later writes leave alone. A row changed again since the first page is left to the
  // new delta link, whose version it is past.
  // Each partition's row of an elastic table is tracked on its own, so one id can be both changed and deleted in one answer,
  // in the order it happened, and its rows answer every column that has a value whatever $select names, the owning user and
  // team excepted (recorded 2026-12-22, two runs).
  async function deltaPage(c, mapping) {
    const mark = decodeTrackedToken(c.url.searchParams.get('$skiptoken'));
    // Minted before the read: a commit that lands during it shows up in the next delta, not lost between the two.
    const max = mark ? mark.max : Number.parseInt(changes.token(), 10);
    const revision = deltaRevision(c);
    const { entries, newer } = await changes.window(mapping.logicalName, revision, max);
    const { start, markOf } = deltaWindow(entries, { max, last: mark?.last ?? 0 });
    const due = entries.slice(start);
    const changed = due.filter((entry) => !entry.deleted && !newer.has(changeKey(entry)));
    const options = secured(c, { ids: [...new Set(changed.map(({ id }) => id))] });
    const elastic = isElastic(mapping);
    const params = collectionParams(c, mapping);
    if (elastic) params.delete('$select');
    const rows = changed.length
      ? (await store.query(mapping.logicalName, params, c.identity, undefined, options)).value
      : [];
    const byKey = new Map(
      rows.map((row) => [
        changeKey({ id: row[mapping.idColumn], ...(elastic ? { partition: row.partitionid ?? null } : {}) }),
        row,
      ]),
    );
    const delivered = new Set(changed);
    const served = due.flatMap((entry, at) => {
      const { id, deleted } = entry;
      const index = start + at;
      if (!deleted) {
        const row = delivered.has(entry) ? byKey.get(changeKey(entry)) : null;
        return row ? [{ index, row }] : [];
      }
      const context = contextFor(c, `${mapping.entitySet}/$deletedEntity`);
      return [{ index, entry: { '@odata.context': context, id, reason: 'deleted' } }];
    });
    const pageSize = cappedPage(c.prefer, mapping) ?? pageCapFor(mapping);
    const pageNumber = mark?.pageNumber ?? 1;
    const lastIndex = served[pageSize - 1]?.index ?? Infinity;
    const page = served.filter(({ index }) => index <= lastIndex);
    // A delta page carries no metadata version (live cov2-operations delta-follow-with-annotations).
    const body = { '@odata.context': contextFor(c, `${suffixFor(c, mapping)}/$delta`) };
    const reader = elastic ? wholeRowContext(c) : c;
    const changedRow = (row) => {
      const formatted = formatRow(reader, mapping, row, { etag: true, expand: [], allColumns: elastic });
      return keepAnnotations(elastic ? elasticChange(formatted) : formatted, c.include);
    };
    body.value = page.map(({ row, entry }) => (row ? changedRow(row) : entry));
    if (served.length > page.length)
      body['@odata.nextLink'] = deltaNextLink(c, mapping, {
        pageNumber: pageNumber + 1,
        min: revision,
        max,
        last: markOf(lastIndex),
      });
    else body['@odata.deltaLink'] = deltaLinkOf(c, collectionBase(c, mapping), changes.token(max));
    // A delta is tracked by its token, so only the page size is echoed (live open changes.empty.prefer).
    const applied = preferenceApplied({ ...c.prefer, maxPageSize: cappedPage(c.prefer, mapping) }, { paged: true });
    return { status: 200, headers: applied ? { 'Preference-Applied': applied } : {}, body };
  }

  // Column-level security (api.fieldSecurity). A column the caller cannot read is nulled in the store's query context
  // (rowsOptionsOf), so every $filter, $orderby, $apply step, lambda and $expand option evaluates it as null: a right and a
  // wrong guess answer alike. A readable one keeps its stored value there. Dataverse refuses a condition written on a column
  // of a table in the query that has a masking rule, unless the caller holds CanReadUnmasked All Records: 0x80041155
  // CannotFilterOnMaskedAttribute. Everything else, a condition through a relationship included, runs on the stored values,
  // and its result is masked (recorded 2026-12-24, two runs; answersRecorded). Where no recording shows it, a column the read
  // masks is no operand at all (api.fieldSecurity.maskedFor). A column no read returns to the caller (validForRead false, or
  // an administrator-only column) answers its own refusal everywhere.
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
  // The refusal of a path to a column no read returns to this caller, else what refused(column) says of its table and column.
  function refusalOf(c, logical, segments, refused) {
    const target = columnOf(logical, segments);
    if (!target) return null;
    if (unreadableColumn(target.logical, target.column)) return unknownPropertyError(target.logical, target.column);
    const hidden = security()?.hiddenFrom?.(c.user, target.logical, target.column);
    return hidden || refused(target) ? maskedOperand() : null;
  }
  // An operand that no recording covers: a column the read masks is refused.
  const operandRefusalOf = (c, logical, segments, unmask = c.unmasked === true) =>
    refusalOf(c, logical, segments, (target) =>
      security()?.maskedFor?.(c.user, target.logical, target.column, { unmask, single: false }),
    );
  const refuseFirst = (paths, refusal) => {
    const found = paths.map(refusal).find(Boolean);
    if (found) throw found;
  };
  const assertOrders = (c, logical, paths) =>
    refuseFirst(paths, (path) =>
      answersRecorded(c) ? refusalOf(c, logical, path, () => false) : operandRefusalOf(c, logical, path),
    );
  // Conditions on the columns of one table; a path through a relationship is an operand no recording covers.
  const assertConditions = (c, logical, paths) =>
    refuseFirst(paths, (path) => {
      if (!answersRecorded(c)) return operandRefusalOf(c, logical, path);
      if (path.length > 1) return operandRefusalOf(c, logical, path, true);
      return refusalOf(c, logical, path, (target) =>
        security()?.refusesCondition?.(c.user, target.logical, target.column),
      );
    });
  // The $filter of a query. A path through a lookup or any() is compared with the stored value, and a caller who reads the
  // column masked is told so in a finding. all() is not recorded.
  const testsAll = (node) =>
    node !== null &&
    typeof node === 'object' &&
    ((node.type === 'lambda' && node.kind === 'all') || Object.values(node).some(testsAll));
  function assertFilter(c, logical, tree) {
    const paths = nativeExpressionPaths(tree);
    if (!answersRecorded(c) || testsAll(tree)) return assertConditions(c, logical, paths);
    const related = paths.filter((path) => path.length > 1);
    assertConditions(
      c,
      logical,
      paths.filter((path) => path.length === 1),
    );
    refuseFirst(related, (path) => refusalOf(c, logical, path, () => false));
    for (const path of related) if (operandRefusalOf(c, logical, path, true)) reportTested(c, logical, path);
  }
  // Once per read and column: a read checks its options more than once.
  function reportTested(c, logical, path) {
    const target = columnOf(logical, path);
    const key = `${target.logical}.${target.column}`;
    c.testedColumns ??= new Set();
    if (c.testedColumns.has(key)) return;
    c.testedColumns.add(key);
    security().reportTested?.(logical, target.logical, target.column);
  }
  const orderPaths = (orderby) =>
    orderby ? splitTopLevel(orderby).map((item) => item.trim().split(/\s+/)[0].split('/')) : [];
  const aliasesOf = (params) => Object.fromEntries([...params].filter(([name]) => name.startsWith('@')));
  // A query's $filter and $orderby on mapping, then each $expand option on its target table, at every depth.
  function assertQueryOperands(c, mapping, { filter, orderby, expand = [] }, aliases, { root = true } = {}) {
    if (filter) {
      const tree = parseODataExpression(filter, {
        dialect: 'dataverse',
        aliases,
        rejectNotOnQueryFunctions: true,
        nativeSyntax: Boolean(c.dataverseHttpReader) && !c.portal,
        boundTree: true,
      });
      if (root) assertFilter(c, mapping.logicalName, tree);
      else assertConditions(c, mapping.logicalName, nativeExpressionPaths(tree));
    }
    assertOrders(c, mapping.logicalName, orderPaths(orderby));
    for (const item of expand) {
      const rel = readNavigation(c, mapping, item.navigation);
      if (rel) assertQueryOperands(c, store.resolveMapping(rel.entity), item, aliases, { root: false });
    }
  }
  // The kind of a secured column whose hidden values are recorded through a link and a lookup (2026-12-24, two runs), else null.
  // The base amount of a money column does not say that it is secured: it is not recorded there.
  const linkedKindOf = (logical, column) => {
    const definition = readDefinition(store.resolveMapping(logical), column);
    const kind = fieldKind(definition);
    return isSecuredField(definition) && ['integer', 'decimal', 'money', 'string'].includes(kind) ? kind : null;
  };
  // Whether a direct $apply answers a path through one lookup whose column is hidden from the caller.
  function answersThroughLookup(c, mapping, target, method, params) {
    if (!readsNatively(c) || !target) return false;
    const recorded = linkedKindOf(target.logical, target.column) !== null;
    if (method === 'groupby') return recorded || !params.get('$orderby');
    return !params.get('$orderby') && (recorded || Boolean(readDefinition(mapping, target.column)));
  }
  // $apply: a filter step takes the rule of a condition; every groupby and aggregate path is resolved to its table and column
  // and checked by assertAggregate. A direct read computes groups and aggregates on the stored values and masks the result
  // (recorded 2026-12-22 and 2026-12-24, two runs each; applyOutputs), through one lookup too. It reads a hidden column as null
  // in a group, its own or that of a lookup's table, and in every aggregate of its own columns (recorded 2026-12-23, two runs).
  // An aggregate through a lookup reads the column of that name of the table itself; without one it is refused for every
  // caller by the missing column, and an $orderby beside a group has its own refusal, whoever asks (recorded 2026-12-24, two
  // runs, for the types of linkedKindOf). A hidden column of another type through a lookup, and an $orderby beside an
  // aggregate through one, are not recorded and stay refused here.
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
        const own = readsNatively(c) && path.length === 1;
        const masksResult = readsNatively(c) && path.length <= 2;
        const hiddenAsNull = own || (path.length === 2 && answersThroughLookup(c, mapping, target, method, params));
        return target ? [{ ...target, method, masksResult, hiddenAsNull }] : [];
      }),
    );
    for (const step of steps) if (step.kind === 'filter') assertConditions(c, logical, nativeExpressionPaths(step.ast));
  }
  // The entity and link-entity elements of a FetchXML document, each with the attributes it reads ({ column, method }: the
  // aggregate, "groupby" or none) and the attribute names its conditions (attribute and valueof) and orders compare
  // (a condition's entityname, and the alias in its valueof, move it to that alias's frame). all: the frame has <all-attributes/>. Read from the
  // same decoded document the engine runs (parseFetchXml), so character references and entities name the same column here.
  const fetchFlag = (value) => /^(?:true|1)$/i.test(String(value ?? '').trim());
  function visitFetchNode(node, frame, frames, named) {
    for (const child of node.children ?? []) visitFetchChild(child, frame, frames, named);
  }
  function visitFetchChild(child, frame, frames, named) {
    if (child.name === 'entity' || child.name === 'link-entity') {
      const next = {
        entity: child.attrs.name,
        alias: child.attrs.alias,
        attributes: [],
        conditions: [],
        orders: [],
        all: false,
      };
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
    for (const { frame, entityname, attribute, ordered } of named) {
      const owner = entityname
        ? (frames.find((item) => item.alias === entityname) ?? frames.find((item) => item.entity === entityname))
        : frame;
      owner?.[ordered ? 'orders' : 'conditions'].push(attribute);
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
  // The amounts of a link-entity a direct read answers for a hidden column of that kind (linkedKindOf).
  const answersLinked = (kind, method) => kind !== null && (kind !== 'string' || ['min', 'max'].includes(method));
  // The kinds of a hidden column the Organization service and a plug-in are recorded to aggregate (2026-12-24, two runs).
  const answersSdk = (logical, column) => ['integer', 'string'].includes(linkedKindOf(logical, column));
  // A FetchXML document's column-security operand rule. A condition on a masked column of any table in the query is refused.
  // Orders, groups, aggregates and distinct="true" run on the stored values, and the result is masked (maskGroups); hidden
  // columns read null in them (recorded 2026-12-23 and 2026-12-24, two runs each). Of a hidden column of a link-entity that is
  // every group and count, min, max, sum and avg of a number, and the refusal of min and max of a text; the others, and the
  // sum and average of a masked text there, are not recorded and stay refused. So does every operand of a read that no
  // recording covers (answersRecorded).
  function assertFetchOperands(c, xml) {
    if (!security()) return;
    const { aggregate, distinct, frames } = fetchFrames(xml);
    const recorded = answersRecorded(c);
    for (const [index, frame] of frames.entries()) {
      const target = store.resolveMapping(frame.entity);
      const { logicalName } = target;
      const answersNull = ({ column, method }) =>
        (readsNatively(c) || answersSdk(logicalName, column)) &&
        (index === 0 ||
          ['groupby', 'count', 'countcolumn'].includes(method) ||
          answersLinked(linkedKindOf(logicalName, column), method));
      const masksResult = ({ column, method }) =>
        index === 0 || !['sum', 'avg'].includes(method) || linkedKindOf(logicalName, column) !== 'string';
      if (aggregate)
        security().assertAggregate(
          c,
          target,
          frame.attributes.map((item) => ({
            logical: logicalName,
            ...item,
            masksResult: recorded && masksResult(item),
            hiddenAsNull: recorded && answersNull(item),
          })),
        );
      else if (distinct) {
        const names = frame.all ? readableColumns(logicalName) : frame.attributes.map((item) => item.column);
        assertOrders(c, logicalName, asPaths(names));
      }
      assertConditions(c, logicalName, asPaths(frame.conditions));
      assertOrders(c, logicalName, asPaths(frame.orders));
    }
  }
  const asPaths = (names) => names.map((name) => [name]);
  // The aggregates of the root's own columns a direct read refuses for their type, whoever asks (recorded 2026-12-23, two
  // runs): the largest or smallest text of a hidden column, which the check of the document leaves to column security
  // (nativeFetchSchemaOf), and any count of a money column.
  function assertFetchAggregateColumns(mapping, xml) {
    const [{ attributes }] = fetchFrames(xml).frames;
    for (const { column, method } of attributes) {
      const definition = readDefinition(mapping, column);
      if (!definition) continue;
      if (['count', 'countcolumn'].includes(method)) {
        if (fieldKind(definition) === 'money') assertCountableColumn(definition);
      } else if (AMOUNTS.has(method))
        assertAggregateColumns([{ path: [column], method }], mapping, { definition: readDefinition });
    }
  }
  // A direct read refuses any count of a money column of a link-entity as well, also when the column is hidden from the caller
  // (recorded 2026-12-23, two runs).
  function assertLinkedCounts(c, xml) {
    const { aggregate, frames } = fetchFrames(xml);
    if (!aggregate || !readsNatively(c)) return;
    for (const { entity, attributes } of frames.slice(1))
      for (const { column, method } of attributes) {
        const definition = readDefinition(store.resolveMapping(entity), column);
        if (['count', 'countcolumn'].includes(method) && fieldKind(definition) === 'money')
          assertCountableColumn(definition);
      }
  }
  // The largest or smallest text of a link-entity is refused for its type, whoever asks (recorded 2026-12-24, two runs).
  function assertLinkedExtremes(xml) {
    for (const { entity, attributes } of fetchFrames(xml).frames.slice(1))
      for (const { column, method } of attributes)
        if (['min', 'max'].includes(method) && linkedKindOf(entity, column) === 'string')
          assertAggregateColumns([{ path: [column], method }], store.resolveMapping(entity), {
            definition: readDefinition,
          });
  }
  // The Organization service and a plug-in refuse an amount of a secured text for its type as well (recorded 2026-12-24, two
  // runs, for the largest text of the queried table).
  function assertSecuredExtremes(xml) {
    const { aggregate, frames } = fetchFrames(xml);
    if (!aggregate) return;
    for (const { column, method } of frames[0].attributes)
      if (AMOUNTS.has(method) && linkedKindOf(frames[0].entity, column) === 'string')
        assertAggregateColumns([{ path: [column], method }], store.resolveMapping(frames[0].entity), {
          definition: readDefinition,
        });
    assertLinkedExtremes(xml);
  }
  // The $filter beside a direct read's FetchXML, and the $filter of an $expand beside it, narrow the rows as a $filter alone
  // does, so they ask for the same permission.
  function assertFiltersBesideFetch(c, mapping, { filter, links }) {
    if (!security()) return;
    if (filter?.trim())
      assertConditions(
        c,
        mapping.logicalName,
        nativeExpressionPaths(parseODataExpression(filter, { dialect: 'dataverse', nativeSyntax: true })),
      );
    for (const link of links)
      for (const { entity, conditions } of fetchFrames(`<fetch>${link}</fetch>`).frames)
        assertConditions(c, entity, asPaths(conditions));
  }
  /**
   * SDK reads (local organization service): the Web API column-security rules for a FetchXML text or OData params read
   * outside the handlers. Throws for a masked operand (400 0x80041155) or a hidden aggregate (403); returns the store
   * options of the caller's column security (columnSecurityOf, or {}). sdk: a read of a plug-in or a flow,
   * which answers as the Web API is recorded to; every other caller refuses each masked operand.
   */
  function secureInternal(c, logical, { fetchXml = null, params = null, unmask = false, sdk = false } = {}) {
    const fs = security();
    if (!fs) return {};
    const context = { ...internalContext(c), unmasked: unmask === true, sdkRead: sdk };
    if (fetchXml != null) {
      assertFetchOperands(context, fetchXml);
      if (sdk) assertSecuredExtremes(fetchXml);
    } else {
      const p = new URLSearchParams(
        params instanceof URLSearchParams
          ? params
          : Object.entries(params ?? {})
              .filter(([, value]) => value != null)
              .map(([key, value]) => [key, String(value)]),
      );
      const mapping = store.resolveMapping(logical);
      assertQueryOperands(
        context,
        mapping,
        {
          filter: p.get('$filter'),
          orderby: p.get('$orderby'),
          expand: parseODataExpand(p.get('$expand'), 0, 'dataverse'),
        },
        aliasesOf(p),
      );
      if (p.has('$apply')) assertApply(context, mapping, p);
    }
    return context.user && fs.rowMask ? columnSecurityOf(context) : {};
  }
  // Formatted FetchXML row: hidden secured columns are nulled on the root and on each link-entity under its alias prefix.
  // An attribute given its own alias keeps that key, which the prefix does not reach, so it is nulled by key.
  function maskFetched(c, mapping, row, info, fetched = row) {
    const fs = security();
    if (!fs) return row;
    // The SDK engine leaves out an amount without a value that the service answers as 0 for a whole number.
    const zeroOf = ({ entity, attribute, aggregate }) =>
      !readsNatively(c) && AMOUNTS.has(aggregate) && linkedKindOf(entity, attribute) === 'integer';
    if (answersRecorded(c) && info.aggregate === true) return maskGroups(fs, c, row, info, { fetched, zeroOf });
    // A FetchXML result is a multiple-record read: masking rules apply unless UnMaskedData and CanReadUnmasked All Records.
    const view = { unmask: c.unmasked === true, single: false };
    const resolved = projectionMasks ?? undefined;
    let out = fs.mask(c.user, mapping.logicalName, row, { view, resolved });
    for (const [alias, logical] of Object.entries(info.aliases ?? {}))
      out = fs.mask(c.user, logical, out, { prefix: `${alias}.`, view, resolved });
    for (const column of renamedColumns(info)) maskRenamed(fs, c, out, column, view, fetchedRecordId(c, out, column));
    return out;
  }
  // The row a fetched column comes from, whose field shares a read honours under a column's own alias too.
  function fetchedRecordId(c, row, { entity, alias }) {
    if (!answersRecorded(c)) return undefined;
    const { idColumn } = store.resolveMapping(entity);
    return row[alias == null ? idColumn : `${alias}.${idColumn}`];
  }

  function orderCookieColumn(c, mapping, column) {
    if (!c.dataverseHttpReader || c.portal) return column;
    const lookup = /^_(.+)_value$/.exec(column.name)?.[1];
    if (lookup) {
      const brace = (id) => (id == null ? null : `{${String(id).toUpperCase()}}`);
      return lookup === 'owninguser'
        ? { name: lookup, first: brace(column.first), last: brace(column.last) }
        : { name: lookup + 'name', first: column.firstName, last: column.lastName };
    }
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
  // The joined query of a nested collection expansion ends with the page: its last row's children may go on, so that row
  // links to the rest (live open5 nested.children.page).
  function linkJoinedChildren(c, mapping, value, item) {
    const row = value.at(-1);
    const children = row?.[item.navigation];
    if (!Array.isArray(children) || !children.length) return;
    const { idColumn } = store.resolveMapping(readNavigation(c, mapping, item.navigation).entity);
    const link = childLinks(c.origin, c.version, mapping.entitySet, row[mapping.idColumn], item.navigation, item, {
      nested: true,
      token: {
        pageNumber: 2,
        idColumn,
        firstId: children[0][idColumn],
        lastId: children.at(-1)[idColumn],
        countOfRecords: children.length,
        lowerIds: true,
      },
    });
    value[value.length - 1] = Object.fromEntries(
      Object.entries(row).flatMap((entry) => (entry[0] === item.navigation ? [entry, [link.key, link.url]] : [entry])),
    );
  }

  // The rows of a page order a choice by its value, the separate query of their children by its label: a row the label order
  // puts on another page answers no children (live open5 by.*.children.page).
  // That query's page counts its joined rows, one for every child and one for a row without children (live open6
  // page.nested.*). Returns the rows that fit, the last with the children that do, or null when all of them fit.
  function joinedRows(c, mapping, value, expand, pageSize) {
    const collections = expand
      .filter((item) => joinsCollection(c, mapping, [item]))
      .map(({ navigation }) => navigation);
    const page = [];
    let left = pageSize;
    for (const row of value) {
      if (!left) return page;
      const children = collections.reduce((product, name) => product * Math.max(row[name]?.length ?? 0, 1), 1);
      if (children <= left) {
        page.push(row);
        left -= children;
        continue;
      }
      page.push({ ...row, ...Object.fromEntries(collections.map((name) => [name, row[name].slice(0, left)])) });
      return page;
    }
    return null;
  }
  async function dropUnlabelledChildren(c, mapping, value, { expand, params, options, offset, pageSize }) {
    const orders = parseOrderBy(params.get('$orderby'), { nativeSyntax: true, aliases: aliasesOf(params) });
    const definitions = orders.map(({ path }) => (path.length === 1 ? readDefinition(mapping, path[0]) : null));
    const collections = expand.filter(
      (item) => !item.expand?.length && readNavigation(c, mapping, item.navigation)?.many !== false,
    );
    if (!collections.length || !definitions.some((field) => field && fieldKind(field) === 'choice')) return;
    const query = new URLSearchParams(params);
    for (const name of ['$expand', '$count', '$top', '$skiptoken']) query.delete(name);
    query.set(
      '$select',
      [mapping.idColumn, ...orders.filter(({ path }) => path.length === 1).map(({ path }) => path[0])].join(','),
    );
    const rows = (await projectPage(() => store.query(mapping.logicalName, query, c.identity, undefined, options)))
      .value;
    const label = (row, index) => {
      const held = row[orders[index].path[0]];
      return held == null ? '' : String(formattedValue(held, definitions[index], store.state.settings) ?? held);
    };
    const labelled = rows.map((row, index) => ({ row, index }));
    labelled.sort((a, b) => {
      for (const [index, field] of definitions.entries()) {
        if (!field || fieldKind(field) !== 'choice') {
          const name = orders[index].path[0];
          if (!field || JSON.stringify(a.row[name]) !== JSON.stringify(b.row[name])) return a.index - b.index;
          continue;
        }
        const order = label(a.row, index).localeCompare(label(b.row, index), 'en', { sensitivity: 'base' });
        if (order) return orders[index].descending ? -order : order;
      }
      return a.index - b.index;
    });
    const page = new Set(labelled.slice(offset, offset + pageSize).map(({ row }) => row[mapping.idColumn]));
    for (const row of value)
      if (!page.has(row[mapping.idColumn]))
        for (const { navigation } of collections) if (row[navigation]) row[navigation] = [];
  }
  // The columns whose index answers the $filter: the primary name or an alternate key, with the row id.
  function coveringIndex(mapping, params) {
    const text = params.get('$filter');
    if (!text?.trim()) return null;
    const paths = expressionPaths(parseODataExpression(text, { dialect: 'dataverse', aliases: aliasesOf(params) }));
    const named = new Set([...text.matchAll(/PropertyName='([^']+)'/g)].map(([, name]) => name));
    for (const path of paths) {
      if (path.length > 1) return null;
      named.add(path[0]);
    }
    named.delete(mapping.idColumn);
    const indexes = [
      [mapping.nameColumn],
      ...(mapping.alternateKeys ?? []).map((key) => key.attributes ?? key.keyAttributes ?? []),
    ];
    return indexes.find((columns) => [...named].every((name) => columns.includes(name))) ?? null;
  }
  // Without an $orderby the query of ordered peers, or of children ordered by their parent, takes the first rows of the
  // index that answers the $filter, the page the first by key: a row only the page holds shows none (live open9).
  async function pickedParents(c, mapping, { expand, params, options, pageSize }) {
    if (params.get('$orderby')?.trim()) return undefined;
    const collections = expand.filter((item) => {
      const rel = readNavigation(c, mapping, item.navigation);
      if (!rel?.many || item.expand?.length || !item.orderby) return false;
      return rel.intersect || parseOrderBy(item.orderby, {}).some(({ path }) => path[0] === `_${rel.to}_value`);
    });
    const index = collections.length ? coveringIndex(mapping, params) : null;
    if (!index) return undefined;
    const query = new URLSearchParams(params);
    for (const name of ['$expand', '$count', '$top', '$skiptoken']) query.delete(name);
    query.set('$select', mapping.idColumn);
    query.set('$orderby', index.join(','));
    const rows = (await projectPage(() => store.query(mapping.logicalName, query, c.identity, undefined, options)))
      .value;
    const picked = new Set(rows.slice(0, pageSize).map((row) => row[mapping.idColumn]));
    return new Map(collections.map(({ navigation }) => [navigation, picked]));
  }
  // The order values of a cookie without those of secured columns. No link carries them (collectionNextLink), and a cookie
  // that a caller wrote with a guess of one would answer whether the stored value lies before or after it.
  function withoutSecuredValues(mapping, cookie) {
    if (!cookie?.orderValues) return cookie;
    const secured = (name) => coveredColumn(mapping, name.toLowerCase());
    const orderValues = Object.fromEntries(
      Object.entries(cookie.orderValues).filter(([name]) => !secured(name) && !secured(name.replace(/name$/i, ''))),
    );
    return { ...cookie, orderValues };
  }
  const joinsCollection = (c, mapping, items) =>
    items.some((item) => item.expand?.length && readNavigation(c, mapping, item.navigation)?.many !== false);
  function collectionNextLink(c, mapping, result, { rows, offset, pageSize, tracked, delta, nextBase }) {
    if (result.paging?.moreRecords && tracked) {
      const token = encodeTrackedToken({
        pageNumber: offset / pageSize + 2,
        // The cookie names the table by its SchemaName (live cov3-operations 1797639396738
        // r3-track-changes-standard-table: Contact).
        table: metadata?.schemaName?.(mapping.logicalName) ?? mapping.logicalName,
        max: Number.parseInt(delta, 10),
        last: trackedMark(store.tableRows(mapping.logicalName), rows.at(-1)[mapping.idColumn], result.paging.order),
      });
      return { '@odata.nextLink': nextLinkOf(c, collectionBase(c, mapping), encodeURIComponent(token)) };
    }
    const direct = c.dataverseHttpReader && !c.portal;
    if (result.paging?.moreRecords && direct && result.paging.order?.some(({ name }) => name.includes('/'))) {
      // A page ordered through a navigation has no cookie to resume by.
      const token = `<cookie pagenumber="${offset / pageSize + 2}" pagingcookie="" istracking="False" />`;
      return { '@odata.nextLink': nextLinkOf(c, nextBase ?? collectionBase(c, mapping), encodeURIComponent(token)) };
    }
    if (result.paging?.moreRecords) {
      const idColumn = mapping.idColumn;
      // The joined query of a nested collection expansion states the page's row count, its keys in lower case.
      const joined = direct && joinsCollection(c, mapping, c.parseExpand(c.url.searchParams.get('$expand')));
      const cookie = encodeSkipToken({
        pageNumber: offset / pageSize + 2,
        lastId: rows.at(-1)[idColumn],
        firstId: rows[0][idColumn],
        idColumn,
        ...(joined ? { countOfRecords: rows.length, lowerIds: true } : {}),
        ...(direct ? { parent: cookieParent(c) } : {}),
        // Its cookie holds the key alone, whatever the order (live open6 page.nested.*).
        // A secured column's values never travel in the cookie (they may be hidden or masked for the caller); such a
        // page resumes after the cursor row by id instead.
        orderColumns: (joined ? [] : (result.paging.order ?? []))
          .filter((column) => !coveredColumn(mapping, column.name.replace(/^_(.+)_value$/, '$1')))
          .map((column) => orderCookieColumn(c, mapping, column)),
      });
      const base = nextBase ?? collectionBase(c, mapping);
      return { '@odata.nextLink': nextLinkOf(c, base, sizedCookie(cookie, mapping, pageSize)) };
    }
    if (tracked) return { '@odata.deltaLink': deltaLinkOf(c, collectionBase(c, mapping), delta) };
    return {};
  }
  // The cookie of a page of one-to-many children names their parent (live open7 place.children.1).
  function cookieParent(c) {
    if (!c.navigation) return undefined;
    const { mapping, id } = c.navigation.parent;
    const rel = readNavigation(c, mapping, c.navigation.name);
    return parentOf(mapping, id, rel);
  }
  /* NOSONAR */ async function collectionPage(
    c,
    mapping,
    { ids = null, nextBase = null, tracked = false, start = false },
  ) {
    assertCollectionOptions(c);
    // A direct read knows its options before it reads the paging token.
    const read = readsNatively(c) ? collectionParams(c, mapping) : null;
    const { url, prefer } = c;
    const pageCap = pageCapFor(mapping);
    const pageSize = continuationSize(c, mapping) ?? pageCap;
    // Tracked paging: the version the first page started at travels in the $skiptoken, so the delta link starts there.
    const mark = tracked ? decodeTrackedToken(url.searchParams.get('$skiptoken')) : null;
    const offset = mark ? (mark.pageNumber - 1) * pageSize : pageOffset(url, pageSize, Boolean(read));
    const delta = tracked ? changes.token(mark?.max) : null;
    const params = read ?? collectionParams(c, mapping);
    const direct = Boolean(c.dataverseHttpReader) && !c.portal;
    const authoredTop = direct && params.has('$top') ? Number(params.get('$top')) : null;
    // A page size below the $top replaces it; one of no rows reads them all (live open6 size.top.*).
    const emptySize = direct && (prefer.maxPageSizeZero || prefer.maxPageSizeNegative);
    if (emptySize && authoredTop > 0 && prefer.maxPageSizeNegative !== '-2147483648') params.delete('$top');
    // A tracked page without $orderby answers in row-version (creation/update) order.
    // The sort is internal: links and context are built from the caller's url, so the order is not echoed.
    // An elastic table holds one key in several partitions, so the partition orders the rows a version does not.
    if (tracked && !params.has('$orderby'))
      params.set('$orderby', isElastic(mapping) ? 'versionnumber asc,partitionid asc' : 'versionnumber asc');
    // The cookie's last order-column values and row id let the store resume after that tuple instead of re-counting the
    // offset (key-set paging), so a cursor row deleted or updated out of the filter since skips nothing.
    // Only this function's own cookies name the last row of the page in this order; an expansion's nested cookie
    // (pageExpansions, which carries countOfRecords) keeps the offset.
    const cookie = (offset > 0 || read) && !mark ? decodeSkipToken(url.searchParams.get('$skiptoken')) : null;
    const expand = c.parseExpand(url.searchParams.get('$expand'));
    const joined = direct && joinsCollection(c, mapping, expand);
    if (joined && cookie?.countOfRecords !== undefined && url.searchParams.get('$orderby')?.trim())
      throw invalid('Paging Cookie And Query Do Not Match. The counts are not equal.', '0x80041129');
    if (direct) {
      assertCookieOrder(cookie, url.searchParams.get('$orderby'));
      assertCookieIdColumn(cookie, mapping);
    }
    // A tracked cookie resumes after the last row's version, or after the row itself where the version does not single it
    // out (trackedMark), so a write between two pages moves no other row out of the read.
    const after = resumeAfter(mark, withoutSecuredValues(mapping, cookie), joined);
    const relatedTop = pageAloneTop(c, cookie, { after, authoredTop, pageSize, direct });
    const paging = {
      params,
      offset,
      pageSize,
      after,
      tracked,
      relatedTop,
      preferenceApplied: null,
      nextLink: () => null,
    };
    const readFrame = webApiReadFrame(c, true);
    const dataverseWebApi = direct;
    const options = secured(c, {
      dataverseWebApi,
      // The rows of one record's collection order a choice by its label, as a related query does (live
      // cov10-writes/1797692952815 and cov9-writes/1797673579065 email_activity_parties?$orderby=participationtypemask:
      // CC Recipient, Owner, Sender, To Recipient).
      ...(dataverseWebApi && c.navigation && !c.navigation.links ? { choiceLabels: true } : {}),
      ordersHiddenChildren: dataverseWebApi && !c.navigation && !ids,
      includeOrderColumn:
        dataverseWebApi && url.searchParams.has('$orderby') ? (name) => orderColumn(mapping, name) : undefined,
      ...(ids ? { ids } : {}),
      readInitialFrame: readFrame,
      ...(readFrame ? { webApiFetchQuery: fetchPresentation(c, mapping) } : {}),
      ...(c.beforeMainRead ? { beforeMainRead: c.beforeMainRead } : {}),
    });
    const limit = params.has('$top') ? Number(params.get('$top')) : null;
    if (direct && !offset && !ids)
      options.pickedParents = await pickedParents(c, mapping, {
        expand,
        params,
        options,
        pageSize: Math.min(limit ?? pageSize, pageSize),
      });
    // The filter resolves field definitions per row; they are derived once for the whole synchronous query.
    const result =
      ids?.length === 0
        ? emptyPage()
        : await projectPage(() => store.query(mapping.logicalName, params, c.identity, paging, options));
    let rows = result.value;
    const total = result.paging?.totalCount ?? rows.length;
    const counted = url.searchParams.get('$count') === 'true';
    const body = { '@odata.context': contextFor(c, `${suffixFor(c, mapping)}${start ? '/$delta' : ''}`) };
    if (dataverseWebApi && (c.route.kind === 'collection' || c.navigation)) httpCollectionActions(c, mapping, body);
    if (counted) body['@odata.count'] = Math.min(total, pageCap);
    // A nested expansion is read with one joined query, whose result states no total: 0 instead of the uncounted -1.
    const uncounted = dataverseWebApi && expand.some((item) => item.expand?.length) ? 0 : -1;
    if (c.include?.(RECORD_COUNT)) body[`@${RECORD_COUNT}`] = counted ? Math.min(total, pageCap) : uncounted;
    if (c.include?.(RECORD_LIMIT)) body[`@${RECORD_LIMIT}`] = counted ? total > pageCap : false;
    // The rows of a navigation come without it (live open28 fullAnnotated.023, .041).
    if (!dataverseWebApi || !c.navigation) addMetadataVersion(c, body);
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
    const leads = leadingChildren(rows, expand);
    body.value = projectPage(() => {
      const page = rows.map((row) =>
        formatRow(c, mapping, row, {
          etag,
          expand,
          allColumns: true,
          pageCurrency,
          page: rows,
          leads,
          lead: rows[0]?.[mapping.idColumn],
        }),
      );
      linkRows(c, mapping, page, { expand });
      return page.map((row) => heldValues(c, keepAnnotations(row, c.include)));
    });
    if (joined && result.paging) {
      const page = joinedRows(c, mapping, body.value, expand, pageSize);
      if (page) {
        body.value = page;
        rows = rows.slice(0, page.length);
        result.paging.moreRecords = true;
      }
    }
    if (dataverseWebApi && (result.paging?.moreRecords || (limit && limit < total))) {
      for (const item of expand) if (item.expand?.length) linkJoinedChildren(c, mapping, body.value, item);
      await dropUnlabelledChildren(c, mapping, body.value, {
        expand,
        params,
        options,
        offset,
        pageSize: Math.min(limit ?? pageSize, pageSize),
      });
    }
    // The least page size keeps the $top and still links to a next page (live open6 size.top.-2147483648).
    if (emptySize && limit && limit < total && result.paging) result.paging.moreRecords = true;
    Object.assign(body, collectionNextLink(c, mapping, result, { rows, offset, pageSize, tracked, delta, nextBase }));
    const paged = !params.has('$top') || emptySize || Number(params.get('$top')) > pageSize;
    // The collection knows which page size actually applied. Echo the cap for oversized requests.
    const effective = pagePreference(prefer, pageSize);
    if (direct) {
      effective.representation = false;
      // A $top over the cap is one too, named to any request that states a preference (live open8 large.*).
      if (prefer.raw && !prefer.maxPageSizeNegative && Number(params.get('$top')) > pageCap)
        effective.maxPageSize ??= pageCap;
    }
    const applied = preferenceApplied(effective, { paged, tracked: tracked && !mark });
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
      const rel = readNavigation(c, target, segment);
      if (!rel) throw unknownPropertyError(target.logicalName, segment);
      if (c.dataverseHttpReader && rel.many)
        throw invalid(
          `The parent value for a property access of a property '${path.at(-1)}' is not a single value. Property access can only be applied to a single value.`,
          '0x80060888',
        );
      target = readableTarget(c, target, segment);
    }
    assertFilterableColumn(c, target, path.at(-1));
    return target;
  }

  // The column an output name of $apply comes from: the group column or the aggregated one, and the key for $count.
  function applyOutputs(c, mapping, grouped) {
    const outputs = new Map();
    for (const path of grouped?.properties ?? []) {
      const target = applyColumn(c, mapping, path);
      const name = path.length > 1 ? `${target.logicalName}_${path.at(-1)}` : path[0];
      outputs.set(name, {
        name: path.at(-1),
        definition: readDefinition(target, path.at(-1)),
        mask: resultMask(c, target.logicalName, path.at(-1)),
      });
    }
    for (const { alias, path, method } of grouped?.aggregates ?? []) {
      const name = path?.at(-1) ?? mapping.idColumn;
      const counted = method === '$count' || method === 'countdistinct';
      const target = path ? applyColumn(c, mapping, path) : mapping;
      // An aggregate through a lookup reads the column of that name of the table itself.
      const source = readsNatively(c) ? mapping : target;
      outputs.set(alias, {
        name,
        definition: counted ? { dataverseType: 'int' } : readDefinition(target, name),
        mask: path ? resultMask(c, source.logicalName, name) : null,
      });
    }
    return outputs;
  }
  // The mask of a group, an aggregate or a count over a column the caller reads masked, or null.
  function resultMask(c, logical, column) {
    return security()?.resultMask?.(c.user, logical, column, { unmask: c.unmasked === true, single: false }) ?? null;
  }

  // Whether a read below a row groups or aggregates what it leads to: a $select makes it a plain read (live open22 row.017).
  const groupsRelated = (c) =>
    readsNatively(c) &&
    !c.url.searchParams.has('$select') &&
    /(?:^|\/)\s*(?:aggregate|groupby)\s*\(/.test(c.url.searchParams.get('$apply') ?? '');
  // Such a read still answers every column of the table, null unless it is grouped by it (live q17w p.single.9, .105, .129).
  function blankColumns(c, mapping, row = {}) {
    const blank = {};
    fillColumns(c, mapping, blank);
    const { '@odata.etag': etag, ...values } = row;
    const out = etag == null ? {} : { '@odata.etag': etag };
    const write = (name) => {
      for (const key of Object.keys(values)) if (key.startsWith(`${name}@`)) out[key] = values[key];
      out[name] = values[name] ?? null;
    };
    const names = Object.keys(orderODataProperties(blank, propertyOrderOf(c, mapping)));
    for (const name of names) write(name);
    for (const name of Object.keys(values)) if (!name.includes('@') && !names.includes(name)) write(name);
    return out;
  }

  // The query a direct $apply reads its rows with: no paging or projection, and the filter as the platform applies it.
  function nativeApplyQuery(params, projected) {
    const query = new URLSearchParams(params);
    for (const name of ['$select', '$expand', '$skip', '$count', '$skiptoken', '$deltatoken', '$top'])
      query.delete(name);
    if (projected) {
      const filters = parseApply(query.get('$apply'), { aliases: aliasesOf(params), nativeSyntax: true }).filter(
        (step) => step.kind === 'filter',
      );
      query.delete('$apply');
      query.delete('$orderby');
      if (filters.length) query.set('$filter', filters.at(-1).source);
    } else if (query.get('$filter') && !/^\s*filter\(/.test(query.get('$apply'))) {
      // A $filter narrows the rows that are grouped, unless $apply filters them itself (live open28 full.034, open19 grouped.013).
      query.set('$apply', `filter(${query.get('$filter')})/${query.get('$apply')}`);
    }
    return query;
  }
  // A direct $apply response: the platform's aggregate query, paged without a paging cookie. `ids` are the related rows
  // it is asked of, below a row; `lookup` says that a lookup leads to them.
  async function nativeApplyPage(
    c,
    mapping,
    params,
    grouped,
    projected,
    { ids = null, lookup = false, nextBase } = {},
  ) {
    const outputs = applyOutputs(c, mapping, grouped);
    // Root group columns are written in the table's property order, before the aliases.
    const groups = new Set((grouped?.properties ?? []).filter((path) => path.length === 1).map(([name]) => name));
    const order = (propertyOrderOf(c, mapping) ?? []).filter((name) => groups.has(name));
    const aliases = new Set((grouped?.aggregates ?? []).map(({ alias }) => alias));
    // The linked group columns follow the aliases.
    const rankOf = (name) => {
      if (order.includes(name)) return order.indexOf(name);
      return order.length + (aliases.has(name) ? 0 : 1);
    };
    const settings = {
      ...store.state.settings,
      currencySymbol: baseCurrency()?.currencysymbol ?? store.state.settings.currencySymbol,
    };
    // With $select the platform reads the rows instead of their aggregate, and writes none of their columns.
    const integers = new Set(
      (grouped?.aggregates ?? [])
        .filter(
          ({ alias, method }) =>
            ['sum', 'min', 'max', 'average'].includes(method) &&
            ['integer', 'number'].includes(fieldKind(outputs.get(alias)?.definition)),
        )
        .map(({ alias }) => alias),
    );
    // Each managed property column of the table follows the values of a group or aggregate, without a value (live
    // cov4-odata-query large.applyGroupbyOverCap, large.applyAggregateCountOverCap).
    const managed = (propertyOrderOf(c, mapping) ?? []).filter((name) =>
      isManagedProperty(readDefinition(mapping, name)),
    );
    // One group or aggregate column of a row, with its name and formatted value. An amount without a value has no mask.
    const writeOutput = (out, key, item, valueless) => {
      const output = outputs.get(key);
      if (!output || item == null) return;
      const mask = valueless ? null : output.mask;
      const text = mask ? null : formattedValue(item, output.definition, settings);
      out[`${key}@OData.Community.Display.V1.AttributeName`] = output.name;
      if (text != null) out[`${key}${FORMATTED}`] = text;
      if (mask) {
        out[key] = mask(item);
        return;
      }
      out[key] =
        fieldKind(output.definition) === 'double' && !isExactNumeric(item) ? jsonNumber(item, output.definition) : item;
    };
    const query = nativeApplyQuery(params, projected);
    const read = secured(c, ids ? { ids } : {});
    let rows = (await projectPage(() => store.query(mapping.logicalName, query, c.identity, undefined, read))).value;
    const top = params.get('$top');
    const total = rows.length;
    if (top != null) rows = rows.slice(0, Number(top));
    const cap = pageCapFor(mapping);
    // Group cookies have no row key. The page number is an offset only with the original page size.
    const pageSize = numberedPageSize(c.url, cap) ?? cappedPage(c.prefer, mapping) ?? cap;
    const paged = top == null || (isElastic(mapping) && Number(top) > pageSize);
    const offset = paged ? pageOffset(c.url, pageSize) : 0;
    const page = paged ? rows.slice(offset, offset + pageSize) : rows;
    const value = page.map((row) => {
      const out = {};
      if (projected) return out;
      // A grouped version is the row's etag as well (live open20 apply.159).
      if (groups.has('versionnumber') && row.versionnumber != null) out['@odata.etag'] = `W/"${row.versionnumber}"`;
      // An aggregate of whole numbers without a value is 0 (live open21 empty.*, open5 apply.none.group).
      const zeros = new Set([...integers].filter((alias) => row[alias] == null));
      for (const alias of zeros) row[alias] = 0;
      const ordered = Object.entries(row).sort(([x], [y]) => rankOf(x) - rankOf(y) || 0);
      for (const [key, item] of ordered) writeOutput(out, key, item, zeros.has(key));
      for (const name of managed) if (!Object.hasOwn(out, name)) out[name] = null;
      return keepAnnotations(ids ? blankColumns(c, mapping, out) : out, c.include);
    });
    if (lookup)
      return {
        status: 200,
        headers: echoedPage(c),
        body: { '@odata.context': contextFor(c, `${mapping.entitySet}/$entity`), ...value[0] },
      };
    const body = { '@odata.context': contextFor(c, ids ? mapping.entitySet : suffixFor(c, mapping)) };
    writeApplyCounts(c, body, params.get('$count') === 'true', total, cap);
    if (!ids) addMetadataVersion(c, body);
    body.value = value;
    if (paged && offset + pageSize < rows.length) {
      const token = `<cookie pagenumber="${offset / pageSize + 2}" pagingcookie="" istracking="False" />`;
      body['@odata.nextLink'] = linkOf(
        c,
        nextBase ?? collectionBase(c, mapping),
        '$skiptoken',
        skipTokenQueryValue(withPageSize(token, pageSize)),
      );
    }
    const applied = preferenceApplied(pagePreference(c.prefer, pageSize), { paged });
    return { status: 200, headers: applied ? { 'Preference-Applied': applied } : {}, body, grouped: true };
  }

  // A direct $apply comes down to one query: filtered rows, or one grouping of them.
  function nativeApply(c, mapping, related) {
    assertCollectionOptions(c);
    const { apply, model, keys, projected } = readCollectionOptions(c, mapping);
    if (!apply.grouped) return collectionPage(c, mapping, {});
    const params = new URLSearchParams(c.url.searchParams);
    params.delete('tag');
    params.delete('');
    const steps = parseApply(params.get('$apply'), { aliases: aliasesOf(params), nativeSyntax: true });
    const grouped = steps.find((step) => step.kind !== 'filter');
    if (!projected) {
      assertAggregateColumns(apply.aggregates, mapping, model);
      const names = new Set();
      for (const [index, name] of [...keys, ...apply.aggregates.map((item) => item.alias)].entries()) {
        // The linked column is already in the query (live open33 group.000).
        if (names.has(name) && apply.groups[index]?.length > 1)
          throw invalid('An unexpected error occurred.', '0x80040216');
        if (names.has(name)) throw invalid(`${name} is not a unique alias`, '0x80041130');
        names.add(name);
      }
    }
    assertApplyValues(apply, mapping, model);
    return nativeApplyPage(c, mapping, params, grouped, projected, related);
  }

  async function applyPage(c, mapping) {
    if (readsNatively(c)) return nativeApply(c, mapping);
    const params = new URLSearchParams(c.url.searchParams);
    assertQueryMembers(c, mapping, params);
    assertApply(c, mapping, params);
    params.delete('tag');
    const result = await projectPage(() => store.query(mapping.logicalName, params, c.identity, undefined, secured(c)));
    const value = result.value.map((row) =>
      keepAnnotations(aggregateValues(mapping, row, formatRow(c, mapping, row, { etag: false })), c.include),
    );
    const body = {
      '@odata.context': contextFor(c, mapping.entitySet),
      ...(result['@odata.count'] !== undefined ? { '@odata.count': result['@odata.count'] } : {}),
    };
    return { status: 200, body: { ...addMetadataVersion(c, body), value } };
  }

  function fetchXmlPage(c, mapping, xml, { order = 'sorted' } = {}) {
    return projectPage(() => fetchXmlProjectedPage(c, mapping, xml, { order }));
  }

  // A raw empty FetchXML cookie repeats the requested page after page one. Group cookies name columns
  // but carry no row key. Both need a page number, and SQL uses page numbers even with a row cursor.
  function queryPageLink(c, mapping, read, cookie, { size, sql = false }) {
    const byPage = read.grouped || cookie.includes('pagingcookie=""');
    const token = byPage
      ? `<cookie pagenumber="${Number(read.fetchColumns.page ?? 1) + 1}" pagingcookie="" istracking="False" />`
      : cookie.replace(/(pagingcookie=")([^"]*)/, (_, name, text) => name + decodeURIComponent(text));
    const next = size && (byPage || sql || isElastic(mapping)) ? withPageSize(token, size) : token;
    return linkOf(c, collectionBase(c, mapping), '$skiptoken', skipTokenQueryValue(next));
  }

  // The sql option: its SELECT runs as the FetchXML it translates to, and the request's other options are not read.
  async function sqlPage(c, mapping) {
    const { searchParams } = c.url;
    const borrowed = new Set();
    const cap = pageCapFor(mapping);
    const size = numberedPageSize(c.url, cap) ?? cappedPage(c.prefer, mapping);
    const fetchXml = sqlToFetchXml(searchParams.get('sql'), {
      table: mapping.logicalName,
      idColumn: mapping.idColumn,
      page: { number: decodeSkipToken(searchParams.get('$skiptoken'))?.pageNumber, size },
      assertColumn: (name, column) => {
        const schema = nativeFetchSchema(store, readFieldsOf);
        if (schema.table(name)) assertNativeColumn(schema, name, column);
        borrowed.add(column);
      },
      assertTable: (name) => {
        if (nativeFetchSchema(store, readFieldsOf).table(name)) return;
        const version = globalMetadataVersion(store);
        throw new DataError(
          `The entity with a name = '${name}' with namemapping = 'Logical' was not found in the MetadataCache.LazyDynamicMetadataCache with version ${version} and timestamp ${version}`,
          400,
          'InvalidQuery',
          { innerCode: '0x80041102', unannotated: true },
        );
      },
    });
    const url = new URL(c.url);
    for (const name of ['$select', '$filter']) url.searchParams.delete(name);
    // TOP is the query's own size: the preferred page size neither applies nor is echoed (live open2 sql.paged.top).
    const top = /^\s*select\s+(?:distinct\s+)?top\b/i.test(searchParams.get('sql'));
    const prefer = top ? { ...c.prefer, maxPageSize: null } : pagePreference(c.prefer, size);
    let answer;
    try {
      answer = await fetchXmlPage({ ...c, url, prefer, include: includePagingCookie(c) }, mapping, fetchXml);
    } catch (error) {
      // A condition on a linked table's column runs on the root table, so a column the root lacks fails in the query.
      const ran = error.details?.innerCode === '0x80041103' && borrowed.has(error.details.attribute);
      if (error instanceof DataError)
        error.details = ran
          ? { ...error.details, unannotated: false, platformName: 'QueryBuilderNoAttribute' }
          : { ...error.details, unannotated: true };
      throw error;
    }
    const { [`@${PAGING_COOKIE}`]: cookie, ...body } = answer.body;
    delete body[`@${MORE_RECORDS}`];
    if (searchParams.get('$count') === 'true') body['@odata.count'] = -1;
    // A linked column's name is written as an XML name.
    body.value = body.value.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key.replace(/^(\w+)\.(?=\w+(?:@|$))/, '$1_x002e_'), value]),
      ),
    );
    if (cookie)
      body['@odata.nextLink'] = queryPageLink(c, mapping, answer, cookie, {
        size: top ? undefined : (size ?? cap),
        sql: true,
      });
    // Its linked columns are not parsed again, so the answer names no charset (live open sql.join.*).
    const headers = { ...answer.headers };
    delete headers['Content-Type'];
    return { ...answer, headers, body };
  }

  // The schema a direct Dataverse HTTP read checks its FetchXML against, for the caller of `c`.
  function nativeFetchSchemaOf(c) {
    return nativeFetchSchema(store, readFieldsOf, {
      now: () => store.clock.now(),
      attributeId: (logical, name) => metadata?.metadataId?.('attribute', logical, name),
      hasRetainedStore: () => store.state.dataverse?.retained !== undefined,
      maxPageSize: c.prefer?.maxPageSize,
      guarded: (logical, name) =>
        security()?.canRead?.(c.user, logical, name) === false ||
        Boolean(security()?.maskedFor?.(c.user, logical, name)),
      hierarchical: (logical, name, id) => {
        const resolve = c.identity?.dataverse?.hierarchy;
        return !resolve || resolve(logical, name, id, 'under') != null;
      },
    });
  }
  function validateFetchXmlRequest(c, mapping, xml) {
    if (isElastic(mapping) && /<link-entity\b/i.test(xml))
      throw invalid('Link entities are not supported', '0x80048d0b');
    const logical = mapping.logicalName;
    // A direct Dataverse HTTP read refuses FetchXML as the platform does, in its order (fetchxml-native.mjs).
    const native = Boolean(c.dataverseHttpReader) && !c.portal;
    if (native && xml === '') throw invalid('Expected non-empty string.', '0x80040203');
    // Well-formedness first: malformed XML answers before any entity is read.
    const document = parsedFetchXml(xml);
    if (native) assertNativeFetchXml(document, nativeFetchSchemaOf(c));
    const root = /<entity\b[^>]*?\bname\s*=\s*["']([^"']+)["']/i.exec(xml)?.[1];
    if (root == null) throw invalid('Entity Name was not specified in FetchXml String.', '0x80041102');
    // The query runs on the fetch's table; its rows then lack the key of the addressed collection's type.
    // Aggregate rows have no key: the serializer then finds rows of another type (live cov-fetchxml agg.minmax-date-on-link).
    if (root !== logical && native && document.attrs.aggregate === 'true')
      throw readerRefusal(
        `A resource of type 'Microsoft.Dynamics.CRM.${root}' was found in a resource set that otherwise has entries of type 'Microsoft.Dynamics.CRM.${logical}'. In OData, all entries in a resource set must have a common base type.`,
      );
    if (root !== logical && native)
      throw invalid(
        `Could not find a property named '${store.resolveMapping(root).idColumn}' on type 'Microsoft.Dynamics.CRM.${logical}'.`,
        '0x80060888',
      );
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
    assertLinkedCounts(c, xml);
    assertFetchOperands(c, xml);
    assertAggregateTypes(c, mapping, xml, native && document.attrs.aggregate === 'true');
  }
  // The aggregates refused for the type of their column, on a direct read and through the Organization service.
  function assertAggregateTypes(c, mapping, xml, direct) {
    if (direct) {
      assertFetchAggregateColumns(mapping, xml);
      assertLinkedExtremes(xml);
    } else if (answersRecorded(c)) assertSecuredExtremes(xml);
  }
  // HTTP FetchXML includes requested totals even without returntotalrecordcount. An uncounted result reports -1.
  function addFetchCountAnnotations(c, body, xml, fetched, service, { odataCount = false } = {}) {
    // returntotalrecordcount="true" answers the count (capped like $count) and, when included, the total and its limit flag.
    // $count beside the query counts as the attribute does, the total annotations too (live cov2-fetchxml
    // combo.count-beside-fetch, cov4-fetchxml combo.count-beside-top.aggregate).
    const counted =
      (odataCount || /<fetch\b[^>]*?\breturntotalrecordcount\s*=\s*["'](?:true|1)["']/i.test(xml)) &&
      fetched.total_record_count >= 0;
    if (counted) body['@odata.count'] = Math.min(fetched.total_record_count, PAGE_CAP);
    const includeTotals = counted || service || (c.dataverseHttpReader && !c.portal);
    if (includeTotals && c.include?.(RECORD_COUNT))
      body[`@${RECORD_COUNT}`] = counted ? fetched.total_record_count : -1;
    if (includeTotals && c.include?.(RECORD_LIMIT))
      body[`@${RECORD_LIMIT}`] = counted && Boolean(fetched.total_record_count_limit_exceeded);
    // The rows of a navigation come without it, from a stored query too (live open28 fullAnnotated.023, cov3-odata-query
    // views.savedQueryOnCollectionNavigation).
    if (!(c.navigation && c.dataverseHttpReader && !c.portal)) addMetadataVersion(c, body);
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

  // A direct Web API read with fetchXml also applies $select, as root attributes after the query's own, and $filter, ANDed
  // to the root's rows (live q17 s.raw.fetch-and-select, s.raw.fetch-and-filter).
  // Prefer odata.maxpagesize is the page size of a fetch, whatever its count, page or top say, and a page with no paging
  // cookie (live q17 s.fetch.paging.14, r.1.140, open7 fetch.*). A size of no rows is the default one and leaves a top.
  const NO_ATTRS = /<no-attrs\s*(?:\/>|>\s*<\/no-attrs\s*>)/i;
  const preferPaged = (c) => {
    const { maxPageSize, maxPageSizeZero, maxPageSizeNegative } = c.prefer ?? {};
    return maxPageSize > 0 || Boolean(maxPageSizeZero || maxPageSizeNegative);
  };
  const FETCH_PAGING = /^(\s*<fetch\b)([^>]*)/i;
  const withoutAttribute = (attributes, name) =>
    attributes.replace(new RegExp(String.raw`\s${name}\s*=\s*(?:"[^"]*"|'[^']*')`, 'i'), '');
  function preferredPage(c, xml) {
    const size = c.prefer.maxPageSize;
    return xml.replace(FETCH_PAGING, (whole, open, attributes) => {
      if (!size && c.prefer.maxPageSizeZero && /\stop\s*=/i.test(attributes)) return whole;
      const kept = ['count', 'page', 'top'].reduce((text, name) => withoutAttribute(text, name), attributes);
      const count = size ? ` count="${size}"` : '';
      return `${open}${count}${kept}`;
    });
  }
  // Beside the fetchXml parameter a direct read takes the stored-query system options alone, and expands only many-to-one
  // navigations (live cov2-fetchxml combo.apply-beside-fetch, combo.expand-collection-valued).
  function assertBesideFetch(c, mapping) {
    assertSystemOptionsBesideFetch(c.url.searchParams);
    for (const { relationship } of fetchExpansions(c, mapping))
      if (relationship.many !== false) throw invalid(FETCH_EXPAND_MANY, '0x80060888');
  }
  // The navigations of $expand that the table has, with their relationships; a text the parser refuses expands nothing here.
  function fetchExpansions(c, mapping) {
    const text = c.url.searchParams.get('$expand');
    if (!text) return [];
    let items;
    try {
      items = c.parseExpand(text);
    } catch {
      return [];
    }
    return items.flatMap((item) => {
      const relationship = navigationOf(mapping, item.navigation);
      return relationship ? [{ item, relationship }] : [];
    });
  }
  // The options beside the query change it: $orderby orders first, $count counts the rows and
  // a many-to-one $expand joins its table under the alias the service gives it (live cov2-fetchxml combo.*).
  function withFetchOptions(c, mapping, xml, besideFetch, paged) {
    const params = c.url.searchParams;
    // An aggregate counts its rows; beside a top the query refuses the count it adds (live cov4-fetchxml
    // combo.count-beside-top and .aggregate).
    if (besideFetch && countsRows(c) && !/<fetch\b[^>]*?\sreturntotalrecordcount\s*=/i.test(xml)) {
      if (/<fetch\b[^>]*?\stop\s*=/i.test(xml)) throw countBesideTop();
      xml = xml.replace(FETCH_OPEN, (whole, open, attributes) => `${open} returntotalrecordcount="true"${attributes}`);
    }
    // Such a page loses <no-attrs />: it answers every column (live q17 r.2.1098).
    if (paged) xml = preferredPage(c, xml).replace(NO_ATTRS, '');
    return withFetchColumns(xml, {
      orderby: besideFetch ? params.get('$orderby') : null,
      links: besideFetch ? expandedLinks(c, mapping).join('') : '',
      select: params.get('$select'),
    });
  }
  const expandedLinks = (c, mapping) =>
    fetchExpansions(c, mapping)
      .filter(({ relationship }) => relationship.many === false && relationship.from)
      .map(({ item, relationship }) => expandedLink(store, item, relationship));
  // The context lists an expanded navigation the query's columns do not, with its $select (live cov3-fetchxml
  // combo.expand-without-select, combo.expand-nested-options).
  function withExpandedNavigations(c, mapping, names) {
    const listed = new Set(names.map((name) => withoutTrailingParentheses(name)));
    const added = fetchExpansions(c, mapping)
      .filter(({ item, relationship }) => relationship.many === false && !listed.has(item.navigation))
      .map(({ item }) => `${item.navigation}(${(parseSelect(item.select) ?? []).join(',')})`);
    return added.length ? [...names, ...added] : names;
  }

  // The options a FetchXML read passes the store.
  function fetchXmlOptions(c, mapping, webApi) {
    const filter = webApi ? c.url.searchParams.get('$filter') : null;
    return {
      metadata: readFieldsOf,
      awaitIo: true,
      dataverseWebApi: webApi,
      preferredPage: webApi && c.prefer?.maxPageSize != null,
      ...(filter?.trim() ? { rootODataFilter: filter } : {}),
      allowAggregateNameOrder: (name) => allowAggregateNameOrder(c, mapping, name),
      ...rowsOptionsOf(c),
    };
  }
  // The body of a FetchXML page with its context, which lists the page's columns.
  function fetchContextBody(c, mapping, { besideFetch, info, ordered, service, nativeColumns }) {
    const named = besideFetch ? withExpandedNavigations(c, mapping, aggregateContext(c, info, ordered)) : ordered;
    // A stored query on a navigation names the related set alone (live cov3-odata-query views.savedQueryOn*Navigation).
    const navigated = nativeColumns && Boolean(c.navigation);
    const listed = named.length && !service && !navigated ? `(${named.join(',')})` : '';
    return { '@odata.context': contextFor(c, `${mapping.entitySet}${listed}`) };
  }
  function fetchXmlProjectedPage(c, mapping, xml, { order = 'sorted' } = {}) {
    const webApi = Boolean(c.dataverseHttpReader) && !c.portal;
    const besideFetch = webApi && c.url.searchParams.has('fetchXml');
    // The page $skiptoken names is the query's own, its cookie checked with it (live cov3-fetchxml combo.skiptoken-real-cookie).
    if (besideFetch) xml = withSkipToken(xml, c.url.searchParams.get('$skiptoken'));
    validateFetchXmlRequest(c, mapping, xml);
    if (webApi)
      assertFiltersBesideFetch(c, mapping, {
        filter: c.url.searchParams.get('$filter'),
        links: besideFetch ? expandedLinks(c, mapping).filter(Boolean) : [],
      });
    // A SQL query carries its page in the FetchXML written for it.
    const paged = webApi && preferPaged(c) && !c.url.searchParams.has('sql');
    const authored = xml;
    if (webApi) xml = withFetchOptions(c, mapping, xml, besideFetch, paged);
    const fetched = store.fetchXml(xml, c.identity, fetchXmlOptions(c, mapping, webApi));
    const format = (page) =>
      projectPage(() => formatFetchPage(c, mapping, page, { xml, authored, order, paged, besideFetch, webApi }));
    return typeof fetched?.then === 'function' ? fetched.then(format) : format(fetched);
  }
  function formatFetchPage(c, mapping, fetched, { xml, authored, order, paged, besideFetch, webApi }) {
    const info = fetched.columns;
    // The sql option states its own columns, so an empty first row is written.
    if (!c.url.searchParams.has('sql')) assertFetchProjection(c, info, fetched.entities);
    const nativeColumns = Boolean(c.dataverseHttpReader) && !c.portal && !info.aggregate;
    const columns = fetchXmlColumns(mapping, info, nativeColumns);
    const simple = !info.aggregate && !info.columns?.some((col) => col.aliased || col.alias != null);
    assertDistinctKeys(c, mapping, fetched, nativeColumns);
    const { renamed, images } = fetchedTypedColumns(mapping, info, nativeColumns);
    const rows = toppedRows(c, fetched.entities, besideFetch).map((row) =>
      fetchedRow(c, mapping, row, { info, images, nativeColumns, simple, renamed }),
    );
    const ordered = fetchColumnOrder(c, mapping, rows, { order, nativeColumns, info, columns, paged, authored });
    // A table whose RetrieveMultiple a platform service answers (mapping.serviceCollectionAnswer) answers FetchXML as a
    // collection: no column list in the context and the total record count annotations -1 and false (hosted session
    // F7, dv-reads documents-fetch-plain, sharepointdocument).
    const service = mapping.serviceCollectionAnswer === true;
    const body = fetchContextBody(c, mapping, { besideFetch, info, ordered, service, nativeColumns });
    if (nativeColumns) httpCollectionActions(c, mapping, body);
    addFetchCountAnnotations(c, body, authored, fetched, service, { odataCount: besideFetch && countsRows(c) });
    body.value = rows;
    addProjectedPagingAnnotations(c, body, fetched, info, { paged, besideFetch });
    addFetchLinkAnnotations(c, body, info);
    const headers = fetchHeaders(c, mapping, rows, xml, webApi);
    return {
      status: 200,
      headers: Object.keys(headers).length ? headers : undefined,
      body,
      ...(info.aggregate ? { grouped: true } : {}),
      fetchColumns: info, // the Organization Service types linked, aliased and aggregate columns with them
    };
  }
  // Direct HTTP lists populated columns of the first projected row in attribute order, then its omitted nulls.
  // Saved queries keep their declared order. Other callers retain the sorted projection.
  function fetchColumnOrder(c, mapping, rows, { order, nativeColumns, info, columns, paged, authored }) {
    if (nativeColumns) return nativeFetchOrder(c, mapping, rows, { info, columns, paged, authored });
    if (order !== 'attribute') return [...columns].sort(/* NOSONAR: preserve default string coercion */);
    return columns;
  }
  // The fetched columns a direct read types itself: those under another name, and the images.
  function fetchedTypedColumns(mapping, info, nativeColumns) {
    // A column under another name keeps its type (live open31 shapeFull.003).
    const renamed = nativeColumns
      ? (info.columns ?? [])
          .filter((col) => col.alias == null && col.aliased && !col.aggregate && !col.groupby)
          .map(({ key, attribute: name }) => ({ key, name, definition: readDefinition(mapping, name) }))
      : [];
    const images = nativeColumns
      ? (info.columns ?? []).filter(
          (col) => readDefinition(store.resolveMapping(col.entity), col.attribute)?.dataverseType === 'image',
        )
      : [];
    return { renamed, images };
  }
  // One fetched row as the answer writes it.
  function fetchedRow(c, mapping, row, { info, images, nativeColumns, simple, renamed }) {
    const read = c.formatter.formatFetchRow(row, info);
    let applied = [];
    if (images.length) runHooks('fetchedImages', c, read, images);
    if (nativeColumns) {
      shapeOwnerAnnotations(read, mapping.logicalName);
      // The version is the row's etag; only a query that names the column reads it as one.
      if (!info.columns?.some((col) => col.key === 'versionnumber')) {
        delete read.versionnumber;
        delete read[`versionnumber${FORMATTED}`];
      }
      // Intersect rows do not advertise their versions, as in a collection (live cov-fetchxml root.intersect-entity).
      if (mapping.intersect) delete read['@odata.etag'];
      if (c.include?.(LOOKUP_LOGICAL.slice(1))) applied = blankAppliedLookups(read, info);
      // A principal's rows hold its key as their owner too (live cov2-fetchxml std.systemuser-team-intersect).
      if (!info.aggregate && !info.distinct) shapePrincipalKey(c, mapping, read);
    }
    const formatted = withoutNulls(
      keepAnnotations(
        shapeManagedProperties(c, mapping, shapeMoney(mapping, maskFetched(c, mapping, read, info, row))),
        c.include,
      ),
    );
    const answered = simple || nativeColumns ? orderHttpRow(c, mapping, formatted) : formatted;
    for (const column of renamed) {
      httpLinkedColumn(c, answered, column, mapping, readDefinition);
      // A complex value has no other name: its own answers empty beside the flag (live open33 fetch.001).
      if (isManagedProperty(column.definition)) answered[column.name] ??= null;
    }
    return withNullTables(answered, applied);
  }
  // The column list of a direct read's context, from its first row; the rows get their links and linked columns.
  function nativeFetchOrder(c, mapping, rows, { info, columns, paged, authored }) {
    // Then the order columns the query added that the first row has (live q17 order.1, order.5).
    let added = (info.columns ?? []).filter((col) => col.orderAdded).map((col) => col.attribute);
    if (info.allAttributes)
      columns = [mapping.idColumn, ...allColumns(mapping).filter((name) => name !== mapping.idColumn)];
    // Every column answers, but the query asked for none: only those the first row holds are listed.
    if (paged && info.allAttributes && NO_ATTRS.test(authored)) [columns, added] = [[], columns];
    // A cross-applied link writes its columns without the alias: the row holds them after its own (live q17 p.fetch.121, .143).
    const rootKeys = new Set((info.columns ?? []).filter((col) => col.alias == null).map((col) => col.key));
    const applied = (info.columns ?? []).flatMap((col) =>
      isApplied(col) && !rootKeys.has(col.key) && readDefinition(mapping, col.key) ? [col.key.toLowerCase()] : [],
    );
    // Its other columns are no columns of the root's type: a lower-case name is left out, any other is written as it is (live
    // q17w linkup.type.8, p.linkup.94, p.linkup.109).
    const foreign = (info.columns ?? []).filter(
      (col) => isApplied(col) && !rootKeys.has(col.key) && !readDefinition(mapping, col.key),
    );
    const dropped = dropForeignColumns(rows, foreign);
    const outside = new Set(foreign.map(({ key }) => key.toLowerCase()));
    columns = columns.filter((name) => !outside.has(name) || rootKeys.has(name));
    if (applied.length) columns = [...columns.filter((name) => !applied.includes(name)), ...applied];
    const joined = (row) => joinedColumns(mapping, columns, added, row, info, dropped.get(row));
    const contextOf = (row, ofRow) =>
      nativeFetchContext(mapping, columns, added, (name) => holdsColumn(row, name), info, joined(row), ofRow);
    const ordered = rows.length ? withPrincipalKey(contextOf(rows[0]), rows[0]) : [];
    // A row links the lookups among its columns, in the order its own column bag keeps them (live open32 mixFull.003).
    // The currency comes before the empty ones when the first row has one (live q17w p.mediafetch.25).
    if (rows[0]?.['@odata.editLink']) {
      const priced = holdsColumn(rows[0], 'transactioncurrencyid');
      for (const row of rows) linkRows(c, mapping, [row], { fetched: projectedNavigations(contextOf(row, priced)) });
    }
    for (const row of rows) writeLinkedColumns(c, row, joined(row));
    return ordered;
  }

  // Every readable column of a table by its attribute name.
  const allColumns = (mapping) =>
    columnNamesOf(mapping)
      .names.map((name) => /^_(\w+)_value$/.exec(name)?.[1] ?? name)
      .filter((name, index, names) => name !== 'versionnumber' && names.indexOf(name) === index)
      // An image is named by its parts alone.
      .filter((name, index, names) => !(names.includes(`${name}_url`) && names.includes(`${name}id`)))
      .sort(); // NOSONAR: ordinal order is the platform's
  const isMoneyRead = (mapping, columns) => columns.some((name) => isMoney(mapping, name));
  // The currency a money column brings, moved from the end to just after the first money column the query reads.
  function withCurrencyAfterMoney(mapping, own, columns) {
    const currency = 'transactioncurrencyid';
    const money = own.findIndex((name) => isMoney(mapping, name));
    if (money < 0 || columns.includes(currency) || !own.includes(currency)) return own;
    const rest = own.filter((name) => name !== currency);
    return [...rest.slice(0, money + 1), currency, ...rest.slice(money + 1)];
  }
  const holdsColumn = (row, name) => row[name] != null || Object.hasOwn(row, `_${name}_value`);
  const projectedNavigations = (names) => names.filter((name) => name.endsWith('()')).map((name) => name.slice(0, -2));
  // The columns of a row that joins tables, in the order its column bag keeps them; null for a row without linked columns.
  const isApplied = ({ alias, aliased, key }) => alias != null && !aliased && !key.includes('.');
  function joinedColumns(mapping, columns, added, row, info, dropped = []) {
    const linked = [...Object.keys(row).filter((key) => !key.includes('@')), ...dropped];
    const tables = Object.entries(info.aliases ?? {}).map(([alias, logical]) => {
      const table = store.resolveMapping(logical);
      const named = info.allAttributeAliases.includes(alias)
        ? linked
            .filter((key) => key.startsWith(`${alias}.`))
            .sort() // NOSONAR: ordinal order is the platform's
            .map((key) => ({ key, name: linkedColumnName(key.slice(alias.length + 1)) }))
        : info.columns
            .filter(
              (col) =>
                col.alias === alias && linked.includes(col.key) && !(isApplied(col) && columns.includes(col.key)),
            )
            .map(({ key, attribute }) => ({ key, name: attribute }));
      return named.map((column) => {
        const definition = readDefinition(table, column.name);
        const part = imageOfPart(column.name, (name) => readDefinition(table, name))?.part;
        // The image beside its id is one of the id's parts too (live q17w linkup.cols.image, p.linkup.56 to .58).
        const ofId =
          definition?.dataverseType === 'image' && linked.includes(`${column.key.split('.')[0]}.${column.name}id`);
        const fileName =
          column.name?.endsWith('_name') && readDefinition(table, column.name.slice(0, -5))?.dataverseType === 'file';
        return { ...column, table, definition, part: ofId || (part && part !== 'id'), fileName };
      });
    });
    if (!tables.some((table) => table.length)) return null;
    const present = (name) => linked.includes(name) || linked.includes(`_${name}_value`);
    const extra = [...added, ...(isMoneyRead(mapping, columns) ? ['transactioncurrencyid'] : [])];
    const own = [...new Set([...columns, ...extra])].filter(present);
    if (info.allAttributes) own.sort(); // NOSONAR: ordinal order is the platform's
    const root = own.map((name) => ({
      key: name,
      name,
      definition: readDefinition(mapping, name),
      part: isImagePart(mapping, name),
    }));
    const order = joinedBagOrder([root, ...tables], { version: !info.distinct });
    const linkedColumns = tables.flat();
    const keys = new Set(linkedColumns.map(({ key }) => key));
    return {
      columns: linkedColumns,
      root: order.filter((name) => !keys.has(name)),
      linked: order.filter((name) => keys.has(name)),
    };
  }
  // A row answers its own columns first, then the linked ones in that order, each with its annotations.
  function writeLinkedColumns(c, row, joined) {
    if (!joined) return;
    for (const column of joined.columns) {
      httpLinkedColumn(c, row, column, column.table, readDefinition);
      // The user who owns a row has no label (live open32 singleFull.004).
      if (column.name === 'owninguser') delete row[column.key + FORMATTED];
    }
    const keys = Map.groupBy(Object.keys(row), (key) => key.split('@')[0]);
    for (const name of joined.linked)
      for (const key of keys.get(name) ?? []) {
        const value = row[key];
        delete row[key];
        row[key] = value;
      }
  }
  // The columns the first row holds, in the order its column bag keeps them, then the others; a lookup is its value, its
  // navigation and, at the end, the navigation's empty projection.
  const isImagePart = (mapping, name) => {
    const definitionOf = (column) => readDefinition(mapping, column);
    const part = imageOfPart(name, definitionOf)?.part;
    return definitionOf(name)?.dataverseType === 'image' || (part != null && part !== 'id');
  };
  function nativeFetchContext(
    mapping,
    columns,
    added,
    present,
    { distinct, allAttributes: all, columns: read },
    joined,
    priced = false,
  ) {
    const companions = new Set(
      (read ?? []).filter((col) => col.companion && col.alias == null).map((col) => col.attribute),
    );
    const isLookup = (name) => fieldKind(readDefinition(mapping, name)) === 'lookup';
    // A money column is read with its currency, which the bag takes right after it (live cov4-fetchxml
    // cookie.money-decimal-order.money.page1).
    const extra = [...added, ...(isMoneyRead(mapping, columns) ? ['transactioncurrencyid'] : [])];
    const own = withCurrencyAfterMoney(
      mapping,
      [...columns.filter(present), ...extra.filter((name) => !columns.includes(name) && present(name))],
      columns,
    );
    // The image, its moment and its address are added after the other columns (live open31 fetch.*, q17w linkdown.root.2).
    const ranked = [
      ...own.filter((name) => !isImagePart(mapping, name)),
      ...own.filter((name) => isImagePart(mapping, name)),
    ];
    const bagged = all ? own : ranked;
    const held = joined
      ? joined.root.filter((name) => own.includes(name))
      : columnBagOrder(bagged, (name) => readDefinition(mapping, name), { version: !distinct });
    if (all) columns = [...columns].sort(); // NOSONAR: ordinal order is the platform's
    // A user lookup's navigation is listed with the columns the row does not hold.
    // Those the id of an image brought along are listed when the first row has them (live open31 distinct.001).
    columns = columns.filter((name) => present(name) || !companions.has(name));
    // An empty lookup to several tables (not the owner) has no navigation to name: it is left out (live cov2-fetchxml
    // std.contact-customer-lookup, std.activity-party-link).
    columns = columns.filter((name) => present(name) || !isPolymorphicLookup(readDefinition(mapping, name)));
    const apart = (name) => !present(name) || USER_LOOKUPS.test(name);
    // The links of a row put the currency of its money columns before the other empty lookups (live open32 mixFull.003).
    const currency = priced ? extra.filter((name) => !present(name) && columns.includes(name)) : [];
    const listed = [...new Set([...held.filter((name) => !apart(name)), ...currency, ...columns.filter(apart)])];
    return [
      ...held.flatMap((name) => (isLookup(name) ? [`_${name}_value`, ...(apart(name) ? [] : [name])] : [name])),
      ...columns.filter(apart),
      ...listed.filter(isLookup).map((name) => `${name}()`),
    ];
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
        objectTypeCode: mapping.dataverseMetadata?.ObjectTypeCode ?? objectTypeCode(logical),
        store,
      });
    }
  }

  // Change tracking answers only a plain collection (or a delta of one): no FetchXml, no $apply, and the query options it refuses.
  function assertTracking(c, mapping, readFilter) {
    // A direct read refuses FetchXML as the options it cannot have are (live cov2-fetchxml tracking.fetch-with-track-changes).
    if (readsNatively(c) && c.url.searchParams.has('fetchXml')) throw trackingRefusal('fetchXml');
    for (const name of ['fetchXml', 'fetchxml', '$apply']) {
      if (c.url.searchParams.has(name))
        throw invalid(`The "${name}" query parameter isn't supported when Change Tracking is enabled.`, '0x80060888');
    }
    assertTableTracking(c, mapping, readFilter);
    assertTrackable(c);
  }

  // An empty $deltatoken answers every row and the first delta link, whatever the other options say; $select and $expand are read.
  function trackedStart(c, mapping, readFilter) {
    const { searchParams } = c.url;
    whileReading(() => assertCollectionSearch(c.url));
    assertTableTracking(c, mapping, readFilter);
    const url = new URL(c.url);
    url.search = '';
    for (const name of ['$select', '$expand'])
      if (searchParams.get(name)) url.searchParams.set(name, searchParams.get(name));
    c.url = url;
    c.trackingStarts = true;
    const read = whileReading(() => readSelectExpand(c, mapping));
    keepOptions(c, read, { $select: selectText(read.select), $expand: '' });
    return collectionPage(c, mapping, { tracked: true, start: true });
  }
  // A stored view paged by Prefer odata.maxpagesize: its FetchXML carries the page, and the next one is linked as a
  // collection's is (live cov-odata-query views.savedQuery.paged).
  async function viewPage(c, mapping, answer) {
    const context = { ...c, include: includePagingCookie(c), prefer: { ...c.prefer, maxPageSize: null } };
    const read = await fetchXmlPage(context, mapping, answer.fetchXml, { order: answer.columnOrder });
    const { [`@${PAGING_COOKIE}`]: cookie, ...body } = read.body;
    const cap = pageCapFor(mapping);
    const size = numberedPageSize(c.url, cap) ?? cappedPage(c.prefer, mapping) ?? cap;
    const top = c.url.searchParams.get('$top');
    const remaining = top == null ? Infinity : Math.max(Number(top) - pageOffset(c.url, size), 0);
    if (remaining < body.value.length) body.value = body.value.slice(0, remaining);
    if (cookie && remaining > size) body['@odata.nextLink'] = queryPageLink(c, mapping, read, cookie, { size });
    const applied = appliedHeader(pagePreference(c.prefer, size), { paged: top == null || Number(top) > size });
    return { ...read, headers: { ...read.headers, ...applied }, body };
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
    if (answer?.viewPage) return viewPage(c, mapping, answer);
    if (answer !== undefined)
      return answer.fetchXml != null
        ? fetchXmlPage(c, mapping, answer.fetchXml, { order: answer.columnOrder })
        : answer;
    assertPredefinedAnswered(url);
    assertStandardRead(c, 'RetrieveMultiple');
    if (startsTracking(c)) return trackedStart(c, mapping, readFilter);
    if (tracking(c)) {
      assertTracking(c, mapping, readFilter);
      if (url.searchParams.has('$deltatoken')) return deltaPage(c, mapping);
    }
    return queryPage(c, mapping);
  }
  // The page a collection read's query option asks for: FetchXML, SQL, $apply or the plain collection.
  function queryPage(c, mapping) {
    const { url } = c;
    const xml = url.searchParams.get('fetchXml') ?? url.searchParams.get('fetchxml');
    if (xml != null && readsNatively(c)) assertBesideFetch(c, mapping);
    if (xml != null) return fetchXmlPage(c, mapping, xml);
    if (url.searchParams.has('sql')) return sqlPage(c, mapping);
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
      const { changed, deleted } = await changes.since(mapping.logicalName, deltaRevision(c));
      return { status: 200, body: String(changed.length + deleted.length) };
    }
    assertCountFilter(url);
    const params = new URLSearchParams();
    if (url.searchParams.has('$filter')) params.set('$filter', url.searchParams.get('$filter'));
    params.set('$select', mapping.idColumn);
    assertQueryMembers(c, mapping, params);
    const result = await store.query(mapping.logicalName, params, c.identity, undefined, secured(c));
    return countAnswer(c, Math.min(result.value.length, pageCapFor(mapping)));
  }

  async function getEntity(c) {
    const { mapping } = c;
    await sourceKey(c, mapping);
    assertStandardRead(c, 'Retrieve');
    return projectPage(() => getEntityResult(c));
  }

  async function getEntityResult(c) {
    const { mapping } = c;
    const key = lookupKey(c, mapping, c.route.key);
    // A direct read checks its options before it looks for the row.
    const read = readsNatively(c) ? entityParams(c, mapping) : null;
    if (!key.row && !key.id) throw missingByKey(c, mapping, key);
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
    const body = await entityBody(c, mapping, key.row?.[mapping.idColumn] ?? key.id, read ?? entityParams(c, mapping), {
      allColumns: true,
    });
    if (groupsRelated(c)) {
      const { '@odata.context': context, '@odata.etag': version, [mapping.idColumn]: id } = body;
      const blank = blankColumns(c, mapping, { '@odata.etag': version, [mapping.idColumn]: id });
      for (const name of Object.keys(body)) delete body[name];
      Object.assign(body, { '@odata.context': context, ...blank });
    }
    const etag = body['@odata.etag'];
    const match = c.headers['if-none-match'];
    if (match === '*')
      throw invalid("The specified If-None-Match condition isn't valid for a GET request.", '0x80060888');
    // A read compares one version (live cov-odata-query conditional.ifNoneMatchList).
    if (String(match ?? '').includes(',')) throw notAllowed('Only one ETag is allowed.', false);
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
        ...echoedPage(c),
        ...(asOther ? { 'Content-Type': JSON_STREAMING_CONTENT_TYPE } : {}),
      },
      body,
    };
  }

  // Payload as the store receives it: plain columns and nav@odata.bind, every other annotation dropped.
  // Ignore system stamps including null audit navigations. assertPayload rejects plain lookup values.
  // overriddencreatedon is taken by createPayload only.
  function payload(mapping, body, update = false, omitEmptyLinks = false) {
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
    // Validate the navigation first. POST and batch parts omit an empty lookup link. A standalone PATCH
    // instead passes it through the link reader (400 0x80060888), even on upsert. Null still clears the link.
    if (omitEmptyLinks) {
      for (const key of Object.keys(data))
        if (data[key] === '' && key.endsWith(BIND) && !navigationOf(mapping, key.slice(0, -BIND.length))?.many)
          delete data[key];
    }
    return data;
  }

  // A declared import timestamp sets createdon and records the import time in overriddencreatedon.
  // Lightweight mappings without an import column keep their original timestamp convention.
  function createPayload(c, mapping, body, upsert = false) {
    const data = payload(mapping, body, false, !upsert);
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
    if (fields.timezoneruleversionnumber && data.timezoneruleversionnumber == null)
      data.timezoneruleversionnumber = ruleVersionOf(c);
    return data;
  }

  // Deep insert: each nested child is a create of its own table, so it needs create and append on the child and appendto
  // on the parent (a refusal names the child table), then the same payload rules. Ownership is stamped per row by the store.

  // The navigation whose related rows `value` holds, or null. Only a value that can hold rows asks for it: a standard table
  // derives all of them for one.
  function nestedNavigation(mapping, key, value) {
    if (key.endsWith(BIND) || !value || typeof value !== 'object') return null;
    if (Object.hasOwn(value, 'id') && Object.hasOwn(value, 'logical_name')) return null;
    return navigationOf(mapping, key);
  }
  // One related row of deepPayload, prepared for its create. Anything but a row stays as it is.
  function* deepChild(c, { mapping, data, navigation, rel, target }, child, before, earlier) {
    if (!child || typeof child !== 'object' || Array.isArray(child)) return child;
    if (c.rolesApply !== false)
      principals.authorize({
        user: c.user,
        entity: target.logicalName,
        operation: 'create',
        mapping: target,
        privilegeOnly: true,
      });
    authorize(c, mapping.logicalName, RELATED.parent, mapping);
    authorize(c, target.logicalName, RELATED.child, target);
    const input = bindsOf(c, target, createPayload(c, target, child), null, earlier);
    authorizeCreatedRow(c, target, input);
    const childData = yield* deepPayload(c, target, input, before, earlier);
    derivedCreateColumns.set(childData, prepareCreateState(target, childData));
    yield* before(c, target, {
      operation: 'create',
      data: childData,
      existing: null,
      deep: true,
      linkedKeys: linkedKeys.get(childData),
    });
    assertNestedLink(c, { mapping, navigation, rel, id: data[mapping.idColumn] }, childData[target.idColumn]);
    return childData;
  }
  // The related rows of a create of the Dataverse Web API (createData) and of a local backend service (createSteps): steps
  // that drive() runs. `before` answers the steps of the children's beforeWrite hooks.
  function* deepPayload(c, mapping, data, before, earlier = new Set()) {
    const id = guidKey(data[mapping.idColumn]);
    if (id) earlier.add(`${mapping.logicalName}:${id}`);
    const nested = new Set();
    linkedKeys.set(data, nested);
    for (const key of Object.keys(data)) {
      const value = data[key];
      const rel = nestedNavigation(mapping, key, value);
      if (!rel) continue;
      if (isElastic(mapping))
        throw invalid('Cannot create related entities. Create has to be called individually for each entity.');
      const target = store.resolveMapping(rel.entity);
      const children = [];
      nested.add(key);
      for (const child of Array.isArray(value) ? value : [value]) {
        const parent = { mapping, data, navigation: key, rel, target };
        children.push(yield* deepChild(c, parent, child, before, earlier));
      }
      data[key] = Array.isArray(value) ? children : children[0];
    }
    return data;
  }

  // The keys of a create that link the row to one the same request creates or names in its path.
  const linkedKeys = new WeakMap();
  const canWriteLink = (c, child, column, childId) =>
    !c.user || (security()?.canWrite(c.user, child, column, 'update', childId) ?? true);
  // The link of a new related row is written after both rows, as an update of the child's lookup. Without that permission the
  // link does not find its new row, whether the caller may create the lookup or not (recorded 2026-12-24, two runs).
  function assertNestedLink(c, { mapping, navigation, rel, id }, relatedId) {
    if (rel.intersect) return;
    const target = store.resolveMapping(rel.entity);
    const [child, column] = rel.many === false ? [mapping, rel.from] : [target, rel.to];
    if (canWriteLink(c, child.logicalName, column)) return;
    const role = rel.many === false ? 'Referencing' : 'Referenced';
    throw notFoundRecordText(
      `The ${target.logicalName} (Id = ${relatedId ?? store.ids.uuid()}) in the "${rel.schemaName ?? navigation}.${role}" relationship with the ${mapping.logicalName} (Id = ${id ?? store.ids.uuid()}) doesn't exist.`,
    );
  }

  // The related rows inside an internal create (the portal Web API passes them on, the store writes them): each is a create
  // of its own table and a link, as deepPayload checks them for the Dataverse Web API. Answers the keys that hold them.
  function assertNestedCreates(c, mapping, data) {
    const nested = new Set();
    if (!c.user || !security()) return nested;
    for (const [key, value] of Object.entries(data)) {
      if (!value || typeof value !== 'object') continue;
      const bind = key.endsWith(BIND);
      const rel = navigationOf(mapping, bind ? key.slice(0, -BIND.length) : key);
      if (!rel || (Object.hasOwn(value, 'id') && Object.hasOwn(value, 'logical_name'))) continue;
      if (bind)
        assertLinkWrites(c, { mapping, rel, relatedIds: [value].flat().map((link) => parseEntityReference(link)?.id) });
      else {
        nested.add(key);
        assertNestedRows(c, { mapping, navigation: key, rel, id: data[mapping.idColumn] }, [value].flat());
      }
    }
    return nested;
  }
  // The caller's column security on the columns of a write that the beforeWrite hook does not see.
  function assertWrittenColumns(c, mapping, operation, data, { linkedKeys, recordId, lookupsOnly = false } = {}) {
    if (!c.user || !security()) return;
    const kindOf = (column) => fieldKind(readDefinition(mapping, column));
    for (const column of writtenColumns(store, mapping, data, { create: operation === 'create', linkedKeys, kindOf })) {
      if (lookupsOnly && !LOOKUP_KINDS.has(kindOf(column))) continue;
      if (!security().canWrite(c.user, mapping.logicalName, column, operation, recordId))
        throw denied(operation, c.user, column, mapping.logicalName);
    }
  }
  // The columns a PreValidation or PreOperation step set in the Target are the caller's to write, as if the request had sent
  // them (recorded 2026-12-24, two runs, for a lookup; another column is inferred). A portal write asks for the lookups only:
  // neither is recorded there.
  const authorizeStepColumns = (c) => (mapping, operation, data, previous) =>
    assertWrittenColumns(c, mapping, operation, data, {
      recordId: previous?.[mapping.idColumn],
      lookupsOnly: Boolean(c.portal),
    });
  function assertNestedRows(c, parent, children) {
    const target = store.resolveMapping(parent.rel.entity);
    for (const child of children) {
      if (!child || typeof child !== 'object') continue;
      assertWrittenColumns(c, target, 'create', child, { linkedKeys: assertNestedCreates(c, target, child) });
      assertNestedLink(c, parent, child[target.idColumn]);
    }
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

  // The owner a write names has to read the table (recorded). A portal write is left out: none is recorded.
  function assertOwnerReads(c, mapping, owner, create) {
    if (c.portal) return;
    principals.assertOwnerReads?.({
      owner,
      mapping,
      caller: c.user,
      create,
      objectTypeCode: mapping.dataverseMetadata?.ObjectTypeCode ?? objectTypeCode(mapping.logicalName),
      displayName: metadata?.displayName?.(mapping.logicalName),
    });
  }
  // The binds of a collection navigation on a create, each normalised as a bind of its own.
  function bindEachRow(c, mapping, data, existing, key, earlier, pendingParent) {
    const refs = data[key].map((item) => {
      // A Content-ID inside a collection bind is not a batch reference: the URI parser reads it as a segment (live
      // cov2-writes writes.batch-collection-bind-content-id).
      if (c.dataverseHttpReader && !c.portal && /^\$\d+$/.test(String(item))) throw unrecognizedSegment(String(item));
      const one = { [key]: item };
      const bound = bindOne(c, mapping, one, existing, key, earlier, pendingParent);
      assertLinkWrites(c, {
        mapping,
        rel: navigationOf(mapping, key.slice(0, -BIND.length)),
        relatedIds: [bound?.id ?? (one[key] ? refOf(one[key]).id : undefined)],
      });
      return one[key];
    });
    data[key] = refs;
  }
  // A bind to a row that is not there: an elastic row is bound unread, an unchecked lookup is left, a row created
  // earlier in the request is bound once it exists; any other is not found.
  function bindMissingRow(c, mapping, data, key, { ref, rel, nav, target, http, earlier, namedSet }) {
    if (isElastic(target) && !ref.id.includes('=') && data[`${rel?.from ?? nav}pid`] == null) {
      authorize(c, target.logicalName, 'appendto', target);
      data[key] = `/${ref.set}(${ref.id})`;
      return;
    }
    if (uncheckedLookup(mapping.logicalName, rel?.from ?? nav, target.logicalName)) return;
    if (hookList('checksLookup').some((hook) => hook(mapping, rel?.from ?? nav))) return;
    if (earlier?.has(`${target.logicalName}:${guidKey(ref.id)}`) && !isElastic(target)) {
      const keys = deferredBinds.get(data) ?? [];
      keys.push(key);
      deferredBinds.set(data, keys);
      return;
    }
    if (http && ref.id.includes('=') && !new RegExp(String.raw`^${target.idColumn}\s*=`).test(ref.id))
      throw new DataError(
        `A record with the specified key values does not exist in ${target.logicalName} entity`,
        404,
        'NotFound',
        { innerCode: '0x80060891' },
      );
    // A link to activitypointers is looked for in the table the row's type code names (live cov9-writes/1797673579065
    // writes.r9-attachment-create-with-body.absent-parent: objecttypecode email names Entity 'email').
    const typed = target.logicalName === ACTIVITY_VIEW && store.state.mappings[String(data.objecttypecode ?? '')];
    if (typed && standardTableDef(typed.logicalName)?.isActivity) throw notFoundRecord(typed.logicalName, ref.id);
    if (c.sdkReferences) throw missingLookup(mapping, rel?.from ?? nav, target, ref.id, c.sdkOperation);
    // A new row that names itself is refused by the table's schema name (recorded 2026-12-23, two runs, parentaccountid), and
    // so is every row a lookup bind of the Web API does not find (2026-12-26 and 2026-12-31, two runs each: a contact in the
    // navigation of an account, bound through either set). The owner's is not recorded.
    const itself = target.logicalName === mapping.logicalName && guidKey(ref.id) === guidKey(data[mapping.idColumn]);
    if (itself || (http && (namedSet !== target.entitySet || nav !== 'ownerid')))
      throw notFoundRecordText(`Entity '${schemaNameOf(target)}' With Id = ${ref.id} Does Not Exist`);
    throw notFoundRecord(target.logicalName, ref.id);
  }
  const schemaNameOf = (mapping) =>
    standardTableDef(mapping.logicalName)?.schemaName ?? mapping.schemaName ?? mapping.logicalName;
  const isOwner = (existing, id) => guidKey(id) === guidKey(existing.ownerid?.id ?? existing.ownerid);
  // The owner is no lookup that asks for Append or AppendTo (recorded). On an existing row a change of it asks for Assign,
  // and for Read on the table of the new owner; the owner of a new row is checked with that row (authorizeCreatedRow).
  function authorizeOwnerBind(c, mapping, existing, target, row) {
    if (!existing || (row && isOwner(existing, row[target.idColumn]))) return;
    authorize(c, mapping.logicalName, OWNER_CHANGE, mapping, existing);
    if (row) assertOwnerReads(c, mapping, { id: row[target.idColumn], logical_name: target.logicalName }, false);
  }
  // A bind to null and one to a row that is not there have no row.
  function authorizeBind(c, mapping, nav, existing, target, row) {
    if (!isLinkBind(nav + BIND)) authorizeOwnerBind(c, mapping, existing, target, row);
    else if (row) authorize(c, target.logicalName, BOUND.bound, target, row);
  }
  const boundColumns = (data) => Object.keys(data).filter((key) => data[key] !== null);
  // Append on the written table for the lookups a write binds, after AppendTo on each row they name (recorded order).
  function authorizeAppend(c, mapping, columns) {
    if (columns.some(isLinkBind)) authorize(c, mapping.logicalName, BOUND.written, mapping);
  }
  // What a link names below its row: a member of the table, or a system segment.
  function assertLinkSegment(mapping, segment) {
    if (segment.startsWith('$') || segment.includes('.') || columnType(mapping, segment) !== undefined) return;
    if (!isMember(mapping, segment)) throw unrecognizedSegment(segment);
  }
  // Authorizes each bind (authorizeBind) and normalises it to /set(key).
  function bindOne(c, mapping, data, existing, key, earlier, pendingParent) {
    if (!key.endsWith(BIND)) return;
    const nav = key.slice(0, -BIND.length);
    if (nav === 'ownerid' && !isMember(mapping, nav)) throw undeclared(mapping.entitySet, nav);
    if (data[key] === null) return authorizeBind(c, mapping, nav, existing);
    // A create binds the rows of a collection navigation one by one; each is associated once the row exists.
    if (Array.isArray(data[key]) && !existing && navigationOf(mapping, nav)?.many) {
      bindEachRow(c, mapping, data, existing, key, earlier, pendingParent);
      return;
    }
    const ref = bindReference(c, data[key], (set) => mappingForSet(set, unrecognizedSegment), assertLinkSegment);
    const rel = navigationOf(mapping, nav);
    // A lookup with one target reads the key on that target, whatever set of the service the link names (Web API and portal
    // Web API, recorded live 2026-12-22: a create, an update and an update in a change set).
    const http = c.dataverseHttpReader && !c.portal;
    const namedSet = ref.set;
    if ((http || c.portal) && rel?.many === false && leadsToOneTable(rel))
      ref.set = store.resolveMapping(rel.entity).entitySet;
    const target = mappingForSet(ref.set);
    ref.id = linkKeyColumns(target, ref.id, {
      native: http,
      kindOf: (name) => fieldKind(readDefinition(target, name)),
    });
    // A link to activitypointers names the row of the activity table that holds it (store.activityOf).
    const activity = target.logicalName === ACTIVITY_VIEW ? store.activityOf(ref.id) : null;
    const row =
      activity?.row ??
      rowOf(c, target, ref.id, isElastic(target) ? data[`${rel?.from ?? nav}pid`] : null) ??
      pendingParent?.(target, ref.id, rel?.from ?? nav);
    authorizeBind(c, mapping, nav, existing, activity?.mapping ?? target, row);
    if (!row) return bindMissingRow(c, mapping, data, key, { ref, rel, nav, target, http, earlier, namedSet });
    data[key] = `/${ref.set}(${ref.id})`;
    // A mismatched navigation still goes through the store's lookup validation.
    if (!rel || (rel.many === false && rel.entity === target.logicalName))
      return { entity: target.logicalName, field: rel?.from ?? nav, id: guidKey(ref.id) };
  }
  function bindsOf(c, mapping, data, existing, earlier) {
    for (const key of Object.keys(data)) {
      const link = data[key];
      bindOne(c, mapping, data, existing, key, earlier);
      if (key.endsWith(BIND) && typeof link === 'string') reportLinkSet(c, mapping, key.slice(0, -BIND.length), link);
    }
    return data;
  }
  function reportLinkSet(c, mapping, nav, link) {
    const rel = navigationOf(mapping, nav);
    if (!(c.dataverseHttpReader || c.portal) || rel?.many !== false || !rel.entity) return;
    const expected = store.resolveMapping(rel.entity);
    if (link.startsWith(`/${expected.entitySet}(`)) return;
    reportBindSet(
      store,
      mapping,
      nav,
      mappingForSet(bindReference(c, link, (set) => mappingForSet(set)).set),
      expected,
    );
  }

  // Owner of a write as { id, logical_name }: the ownerid bind on a create, or the ownerid the store coerced from a bind on an update.
  // A plain ownerid never gets here: assertPayload refuses it, so no branch is needed for it.
  function ownerOf(data) {
    const bind = data[`ownerid${BIND}`];
    if (bind == null) return data.ownerid?.id ? { id: data.ownerid.id, logical_name: data.ownerid.logical_name } : null;
    const ref = refOf(bind);
    return { id: ref.id, logical_name: mappingForSet(ref.set).logicalName };
  }
  // The columns a write's stamps depend on. A cascade or a bulk request writes thousands of rows of a few tables, so their
  // definitions are read once per table; the next operation reads them again.
  const stampColumns = () => {
    const tables = new Map();
    return (mapping) => {
      const logical = mapping.logicalName;
      if (!tables.has(logical)) tables.set(logical, stampColumnsOf(mapping));
      return tables.get(logical);
    };
  };
  function stampColumnsOf(mapping) {
    const logical = mapping.logicalName;
    const money = new Map();
    let described, dates;
    return {
      isMoney: (name) => {
        described ??= { fields: describedFieldsOf(logical) };
        if (!money.has(name)) money.set(name, fieldKind(readDefinition(mapping, name, described.fields)) === 'money');
        return money.get(name);
      },
      // The dates that establish a row's time zone rule; none where the table keeps no rule version.
      dates: () => (dates ??= businessDates(logical)),
    };
  }
  function businessDates(logical) {
    if (metadata?.recordFields && !metadata.recordFields(logical)?.timezoneruleversionnumber) return [];
    return Object.entries(store.fieldDefinitions(logical, fieldsOf))
      .filter(
        ([name, definition]) =>
          !['createdon', 'modifiedon', OVERRIDDEN].includes(name) && fieldKind(definition) === 'datetime',
      )
      .map(([name]) => name);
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
  const ruleVersionOf = (c) => timeZoneRuleVersion(userTimeZoneCode(store, c.user?.systemuserid));
  const timeZoneStamp = (c, mapping, input, previous, columns) =>
    timeZoneOnWrite(mapping, input, columns(mapping), { previous, ruleVersion: () => ruleVersionOf(c) });
  // columns: shared by the writes of one operation (stampColumns). previous: the stored row that an update changes.
  const systemColumns =
    (c, create, columns = stampColumns()) =>
    (mapping, input, previous) => ({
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
      ...currencyOnWrite(mapping, input, columns(mapping)),
      ...timeZoneStamp(c, mapping, input, previous, columns),
      ...organizationOnCreate(mapping, create),
      ...(create ? componentDefaults(mapping.logicalName, input) : {}),
    });
  // The system columns of a row that a declarative rule writes beside the row of this write (store.effectColumnsOf): those of
  // a direct create, or of a direct update of `previous`, by the same user. An owner that the rule names and the
  // organization does not know stays as the rule wrote it, without the columns that follow from an owner.
  const effectColumns =
    (c, columns = stampColumns()) =>
    (mapping, values, previous) => {
      const create = !previous;
      const known = values.ownerid == null || ownerExists(values.ownerid);
      const input = { ...previous, ...values, ownerid: known ? values.ownerid : undefined };
      const stamps = systemColumns(c, create, columns)(mapping, input, previous);
      if (Object.hasOwn(values, 'ownerid')) {
        for (const name of ['ownerid', ...OWNING_COLUMNS]) delete stamps[name];
        Object.assign(stamps, owningColumns(mapping, values.ownerid, previous));
      }
      if (create && hasStateColumns(mapping)) {
        stamps.statecode = values.statecode ?? 0;
        const status = defaultStatus(mapping, Number(stamps.statecode?.value ?? stamps.statecode));
        if (status !== undefined) stamps.statuscode = status;
      }
      return stamps;
    };
  // The columns that follow from the owner a declarative rule names, for its own row and for the rows of its secondary
  // actions. With an owner that the organization does not know, `row` keeps none of another owner.
  const OWNING_COLUMNS = ['owninguser', 'owningteam', 'owningbusinessunit'];
  function owningColumns(mapping, owner, row) {
    if (ownershipOf(mapping.logicalName, undefined, mapping) !== 'user') return {};
    const columns = ownerExists(owner) ? ownerColumns(store, owner) : null;
    const kept = row?.owninguser ?? row?.owningteam;
    if (!columns && owner?.id && kept && guidKey(kept.id) === guidKey(owner.id)) return {};
    const names = columns ? OWNING_COLUMNS : OWNING_COLUMNS.filter((name) => row?.[name] != null);
    return Object.fromEntries(names.map((name) => [name, columns?.[name] ?? null]));
  }
  function ownerExists(owner) {
    try {
      return Boolean(ownerColumns(store, owner));
    } catch (error) {
      if (error instanceof DataError) return false;
      throw error;
    }
  }
  // effectColumns for a write known only by the user it stamped; one that stamped none has none to give. A reference that
  // names no user of the organization (a site's application user known by its name) stays as it is.
  function effectColumnsAs(reference, onBehalfOf) {
    if (!reference) return undefined;
    const userOf = (ref) => (ref?.id ? (principals.byId?.(ref.id) ?? null) : null);
    const user = userOf(reference);
    const columnsOf = effectColumns({ user: user ?? systemUser(), caller: userOf(onBehalfOf) });
    if (user) return columnsOf;
    return (mapping, values, previous) => ({
      ...columnsOf(mapping, values, previous),
      ...(previous ? {} : { createdby: cloneStateData(reference) }),
      modifiedby: cloneStateData(reference),
    });
  }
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
    (c, ownerChecked = false, columns = stampColumns()) =>
    (mapping, operation, row, previous, target, request = {}) => {
      if (operation === 'create') settleOwner(c, mapping, row, ownerChecked);
      // A date that a PreOperation step filled came after the system columns of the write.
      Object.assign(row, timeZoneStamp(c, mapping, row, previous, columns));
      stampPersonName(store, mapping, operation, row, target);
      runHooks('mainOperation', c, mapping, { operation, row, previous, target, ...request });
      keepUnpublished(store, mapping, { operation, row, previous, target });
    };
  // A step on the Create (of the row or of a nested one) may have named another owner: the final one is checked, and the
  // owner columns follow it.
  function settleOwner(c, mapping, row, ownerChecked) {
    if (ownerChecked && messageStepsRun(c, mapping, 'create')) authorizeCreatedRow(c, mapping, row);
    const owner = row.ownerid;
    const kept = row.owninguser ?? row.owningteam;
    if (owner?.id && kept && guidKey(kept.id) !== guidKey(owner.id)) Object.assign(row, ownerColumns(store, owner));
  }
  const derivedCreateColumns = new WeakMap();
  // A create's privilege refusal, raised after its PreValidation stage (privilegeRefusal).
  const createRefusals = new WeakMap();
  // The data of a single create -> the stored row that answers it (info.keep).
  const keptRows = new WeakMap();
  // The creates whose owner is checked, each with the check that waits for its PreValidation stage (deferCreatedRow) or null.
  const createOwnerChecks = new WeakMap();
  // The place of a lone column among the parameters of the row's statement; a bulk message copies rows without parameters.
  const sqlParameter = (c, place) => (c.route?.kind === 'boundAction' ? 0 : place);
  // Everything that stamps one write shares its columns (stampColumns): the system columns, the main operation and the rules.
  const createOptions = (c, extra = {}, data, columns = stampColumns()) =>
    writeOptions({
      sqlParameter: sqlParameter(c, 12),
      ...extra,
      mainOperation: mainOperation(c, createOwnerChecks.has(data), columns),
      authorizeStepColumns: authorizeStepColumns(c),
      pluginAcceptLanguage: c.headers?.get?.('accept-language') ?? c.headers?.['accept-language'] ?? '',
      derivedCreateColumns: derivedCreateColumns.get(data),
      derivedChildColumns: (child) => derivedCreateColumns.get(child),
      resolveChildBinds: (mapping, child, rel, parent, row) => resolveChildBinds(c, mapping, child, rel, parent, row),
      afterPreValidation: phaseValidation(c, {
        ...extra,
        refusal: createRefusals.get(data),
        ownerCheck: createOwnerChecks.get(data),
        keptRow: keptRows.get(data),
      }),
      sdkResponseToken: extra.sdkResponseToken ?? c.sdkResponseToken,
      sdkCreateId: extra.sdkCreateId ?? c.sdkCreateId,
      dataverseHttpReader: c.dataverseHttpReader,
      systemColumns: systemColumns(c, true, columns),
      effectColumns: effectColumns(c, columns),
      bypassCustomPlugins: c.bypassCustomPlugins === true || extra.bypassCustomPlugins === true,
      bypassCustomAsync: c.bypassCustomAsync === true || extra.bypassCustomAsync === true,
      bypassStepIds: extra.bypassStepIds ?? c.bypassStepIds,
      systemParameters: extra.systemParameters ?? c.systemParameters,
      deferCommittedEvent: extra.deferCommittedEvent === true,
    });
  // An object extra.systemColumns (an internal writer's kept stamps, e.g. CalculateRollupField's modifiedon) lands over the stamps.
  const updateOptions = (c, extra = {}, columns = stampColumns()) => {
    const kept = extra.systemColumns && typeof extra.systemColumns === 'object' ? extra.systemColumns : null;
    const stamps = systemColumns(c, false, columns);
    return writeOptions({
      sqlParameter: sqlParameter(c, 3),
      partitionId: c.partitionId,
      ...extra,
      mainOperation: mainOperation(c, false, columns),
      authorizeStepColumns: authorizeStepColumns(c),
      afterPreValidation: phaseValidation(c, extra),
      sdkResponseToken: extra.sdkResponseToken ?? c.sdkResponseToken,
      dataverseHttpReader: c.dataverseHttpReader,
      systemColumns: kept ? (mapping, input, previous) => ({ ...stamps(mapping, input, previous), ...kept }) : stamps,
      effectColumns: effectColumns(c, columns),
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

  // The write of a create that a stored row answers (info.keep). With steps on the Create it runs through PreValidation, where
  // a deferred refusal is raised too (phaseValidation), and ends there.
  function keepingRow(c, mapping, data, write) {
    if (!keptRows.has(data)) return write();
    if (!messageStepsRun(c, mapping, 'create')) return keptRows.get(data);
    const answer = (error) => {
      if (error instanceof KeptRow) return error.row;
      throw error;
    };
    try {
      const written = write();
      return typeof written?.then === 'function' ? written.catch(answer) : written;
    } catch (error) {
      return answer(error);
    }
  }
  // businessRules: the object through which a single write raises the errors of its rules after stage 10 (business rules).
  async function createData(c, mapping, body, { keeps = false, businessRules } = {}) {
    const data = createPayload(c, mapping, body, c.method === 'PATCH' && !c.embedded);
    deferCreateRefusal(c, mapping, data);
    bindsOf(c, mapping, data, null);
    authorizeAppend(c, mapping, Object.keys(data));
    deferCreatedRow(c, mapping, data);
    await drive(
      deepPayload(c, mapping, data, function* (...info) {
        yield { name: 'beforeWrite', value: beforeWrite(...info) };
      }),
    );
    derivedCreateColumns.set(data, prepareCreateState(mapping, data));
    const parent = c.linkedParent;
    if (parent?.ownKey === false) linkedKeys.get(data).add(parent.key);
    const info = { operation: 'create', data, existing: null, linkedKeys: linkedKeys.get(data), businessRules };
    await beforeWrite(c, mapping, info);
    if (parent) assertNestedLink(c, parent, data[mapping.idColumn]);
    if (keeps && info.keep) keptRows.set(data, info.keep);
    return data;
  }

  function prepareCreateState(mapping, data) {
    applyStateStatus(mapping, data, null);
    return defaultCreateState(mapping, data);
  }

  // A new row is active (statecode 0) with the default status of that state.
  function defaultCreateState(mapping, data) {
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

  async function updateData(c, mapping, body, existing, businessRules) {
    const data = bindsOf(c, mapping, payload(mapping, body, true, c.embedded), existing);
    authorizeAppend(c, mapping, boundColumns(data));
    delete data[mapping.idColumn];
    await beforeWrite(c, mapping, { operation: 'update', data, existing, businessRules });
    // Transition handlers (e.g. canceling an async job) choose their own reason when the caller omitted it.
    applyStateStatus(mapping, data, existing);
    return data;
  }

  // The binds of an upsert body are checked before its existence check: a collection's references are read, any other
  // bind is authorized and normalised.
  function checkUpsertBinds(c, mapping, submitted, existing) {
    for (const [name, value] of Object.entries(submitted))
      if (name.endsWith(BIND) && value !== null) {
        if (Array.isArray(value)) for (const reference of value) refOf(reference);
        else bindOne(c, mapping, submitted, existing, name);
      }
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
    const submitted = payload(mapping, structuredClone(body), Boolean(key.row), c.embedded);
    // The write that follows leaves its file columns out as well (dataverse-files.mjs ignoreFileValue).
    if (!c.portal)
      for (const name of Object.keys(submitted)) if (fileColumnKind(mapping, name) === 'file') delete submitted[name];
    checkUpsertBinds(c, mapping, submitted, key.row);
    // A collection bind associates rows; it sets no column.
    const scalars = Object.fromEntries(
      Object.entries(submitted).filter(([key, value]) => !(key.endsWith(BIND) && Array.isArray(value))),
    );
    const input = store.normalizeRecord(mapping, scalars, {}, fieldsOf);
    // HTTP primitives must pass the HTTP reader before the existence pipeline
    // constructs an SDK Target. Invalid Double/choice inputs otherwise escape
    // as unsupported SDK values instead of the native payload validation fault.
    const validation = structuredClone(input);
    const upsertReadSteps = store.pluginPipelineActive({ entity: mapping.logicalName, operation: 'retrievemultiple' });
    applyStateStatus(mapping, validation, key.row);
    store.coerceRecord(
      mapping,
      validation,
      writeOptions({
        dataverseHttpReader: c.dataverseHttpReader,
        preValidationSourceOperation: 'upsert',
        upsertReadSteps,
        sqlParameter: key.row ? 3 : 12,
      }),
    );
    const target = recordToSdkEntity(store, mapping.logicalName, input, {
      allColumns: true,
      submitted: true,
      target: true,
    });
    // A read step may change the query, so its rows are filtered as any read's; without one the key finds the row.
    const keyed = !upsertReadSteps && !key.alternate;
    target.id = key.alternate ? empty : key.id;
    if (key.alternate) target.keyAttributes = { ...key.alternate };
    return store.query(mapping.logicalName, params, c.identity, null, {
      ...(keyed ? { ids: [key.id] } : {}),
      awaitIo: true,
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

  /** What an upsert of an elastic row writes, once the caller may and the column rules allow it. */
  async function elasticUpsertWrite(c, mapping, key, body, { ifMatch, ifNoneMatch } = {}) {
    const logical = mapping.logicalName;
    const data = bindsOf(c, mapping, payload(mapping, body, false, c.embedded), key.row);
    if (key.alternate) {
      if (Object.hasOwn(data, 'partitionid') && !samePartition(data.partitionid, key.alternate.partitionid))
        throw invalid('The partitionid value of an elastic table row cannot be changed.');
      Object.assign(data, key.alternate);
    } else data[mapping.idColumn] = key.id;
    // The hooks see the create or the update this upsert is, so each column rule that governs those writes applies to it.
    const operation = key.row ? 'update' : 'create';
    if (key.row) authorize(c, logical, operation, mapping, key.row);
    else authorizeCreatedRow(c, mapping, data);
    authorizeAppend(c, mapping, Object.keys(data));
    await beforeWrite(c, mapping, { operation, data, existing: key.row });
    return {
      operation,
      id: key.id ?? data[mapping.idColumn],
      data,
      options: (key.row ? updateOptions : createOptions)(c, { ifMatch, ifNoneMatch, partitionId: c.partitionId }),
    };
  }

  const missingForUpdate = (c, mapping, key) =>
    key.alternate
      ? missingByKey(c, mapping, key)
      : new DataError(`Entity '${mapping.logicalName}' With Id = ${key.text} Does Not Exist`, 404, 'NotFound', {
          innerCode: '0x80040217',
        });

  /**
   * `key`, which lookupKey answered for `text`, once no other transaction holds its row (store.claimRow). After a wait the
   * key is looked up again: its row can be changed or gone, or an alternate key can name another row.
   */
  async function claimedKey(c, mapping, key, text) {
    let current = key;
    for (;;) {
      const id = current.row?.[mapping.idColumn];
      const held = current.row ? store.claimRow(mapping.logicalName, id, { readsAgain: true }) : null;
      if (!held) return current;
      await held;
      current = lookupKey(c, mapping, text);
    }
  }
  /** `parent`, the addressed row that parentRow admitted before the write slot: after a wait it is admitted again. */
  async function claimedParent(c, mapping, parent, operation) {
    const key = await claimedKey(c, mapping, parent, c.route.key);
    return key === parent ? parent : parentRow(c, mapping, operation);
  }
  /**
   * Waits until no other transaction holds a row of `ids`: a wait can change those that were free before it. Answers
   * whether it waited, so what the caller read before has to be read again.
   */
  const claimRows = (mapping, ids) =>
    store.claimRows(
      ids.filter(guidKey).map((id) => [mapping.logicalName, id]),
      { readsAgain: true },
    );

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
    // A create-only upsert by alternate key does not create the row it names (live cov5-writes
    // writes.r5-upsert-key-if-none-match.absent answered 404 and the key read nothing after).
    if (!key.row && key.alternate && ifNoneMatch === '*') throw missingByKey(c, mapping, key);
    // Native PATCH with If-Match on a missing row: 404 0x80040217, worded "Entity '<table>' With Id = <id> Does Not Exist".
    if (!key.row && ifMatch != null) throw missingForUpdate(c, mapping, key);
    if (isElastic(mapping) && ifMatch == null) {
      const { operation, id, data, options } = await elasticUpsertWrite(c, mapping, key, body, {
        ifMatch,
        ifNoneMatch,
      });
      const result = await store.elasticUpsertRecordAsync(logical, id, data, c.identity, options);
      await afterWrite(c, mapping, { operation, id: result.row[mapping.idColumn] });
      return { created: result.created, id: result.row[mapping.idColumn] };
    }
    // An Update the caller has no privilege for is refused before any step, also the existence read (recorded native
    // privilegeSecond: PATCH answers 403 with no step).
    if (key.row) authorize(c, logical, 'update', mapping, key.row);
    // An SDK Upsert that names a row by its key and by its Id.
    const refusal =
      key.alternate && c.sdkCreateId
        ? upsertRefusal(store, mapping, {
            id: c.sdkCreateId,
            key: key.alternate,
            keyRow: key.row,
            definitionOf: (name) => readDefinition(mapping, name),
          })
        : null;
    if (refusal) throw refusal;
    const businessRules = {};
    if (ifMatch == null) {
      const read = upsertExistenceCheck(c, mapping, key, body);
      if (typeof read?.then === 'function') await read;
    }
    if (key.row) {
      // A value of the key that names the row is written as any other, with and without If-Match (live open36 patch.*).
      const data = await updateData(c, mapping, body, key.row, businessRules);
      await withKeyViolation(mapping, data, () =>
        store.updateRecordAsync(
          logical,
          key.row[mapping.idColumn],
          data,
          c.identity,
          updateOptions(c, {
            ifMatch,
            ifNoneMatch,
            businessRules,
            ...(ifMatch == null ? { preValidationSourceOperation: 'upsert' } : {}),
          }),
        ),
      );
      await afterWrite(c, mapping, { operation: 'update', id: key.row[mapping.idColumn] });
      return { created: false, id: key.row[mapping.idColumn] };
    }
    const data = await createData(c, mapping, body, { businessRules });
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
            businessRules,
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

  // The check of the lookups that a PreValidation step adds to a Create of the Dataverse Web API, the one case recorded.
  const stepLookupCheck = (c) =>
    c.dataverseHttpReader && !c.portal
      ? { authorizeStepLookups: (mapping, lookups) => authorizeLookups(c, mapping, lookups) }
      : {};
  async function createEntity(c) {
    const { mapping } = c;
    let body = bodyOf(mapping.entitySet, c.body, c);
    if (c.dataverseHttpReader && !c.portal) {
      assertAttachmentObject(mapping.logicalName, body);
      body = acceptedPartyBody(mapping, body);
    }
    const row = await runWrite(async () => {
      const businessRules = {};
      const data = await createData(c, mapping, body, { keeps: true, businessRules });
      const created = await keepingRow(c, mapping, data, () =>
        withKeyViolation(mapping, data, () =>
          store.createRecordAsync(
            mapping.logicalName,
            data,
            c.identity,
            createOptions(c, { ifNoneMatch: c.headers['if-none-match'], businessRules, ...stepLookupCheck(c) }, data),
          ),
        ),
      );
      if (!keptRows.has(data)) await afterWrite(c, mapping, { operation: 'create', id: created[mapping.idColumn] });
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
    const represented = entityBody(asWritten(c), mapping, id, entityParams(c, mapping), { allColumns: true });
    return { status: 201, headers: writtenHeader(c.prefer), body: represented };
  }

  // POST to a collection navigation creates a row linked to the parent; the answer names no new row.
  async function createRelated(c) {
    const rel = navigationOf(c.mapping, c.route.segment);
    if (!rel || !c.dataverseHttpReader || c.portal) throw unsupportedVerb(c);
    const parent = parentRow(c, c.mapping, rel.many === false ? 'update' : 'appendto');
    const mapping = store.resolveMapping(rel.entity);
    const related = {
      ...c,
      mapping,
      route: { kind: 'collection', version: c.route.version, set: mapping.entitySet, navigation: true },
    };
    readPayload(related);
    if (rel.many === false || rel.intersect) {
      // The new row is then linked as a $ref write links it, in one transaction: a refused link leaves no new row.
      const link = async () => {
        const created = await createEntity({ ...related, prefer: { ...c.prefer, representation: false } });
        const id = /\(([^)]+)\)$/.exec(created.headers['OData-EntityId'])[1]; // NOSONAR: the short entity URL createEntity wrote; a key may hold '(', so [^()] would differ
        if (rel.many === false) {
          assertNestedLink(
            c,
            { mapping: c.mapping, navigation: c.route.segment, rel, id: parent.row[c.mapping.idColumn] },
            id,
          );
          await setLookupRef(c, { set: mapping.entitySet, id });
        } else await addCollectionRef(c, mapping, id);
      };
      await change(() => runAtomic({ store, changes }, link, { pluginVisible: false }));
      return relatedAnswer(c);
    }
    const back = Object.entries(store.relationshipsFor(mapping)).find(
      ([, item]) => item?.many === false && item.from === rel.to && item.entity === c.mapping.logicalName,
    );
    if (!back) throw unsupportedVerb(c);
    const id = parent.row[c.mapping.idColumn],
      key = `${back[0]}${BIND}`;
    // The parent of the path replaces one the body binds; the body's own bind still needs the create permission.
    related.linkedParent = {
      mapping: c.mapping,
      navigation: c.route.segment,
      rel,
      id,
      key,
      ownKey: related.body?.[key] != null,
    };
    related.body = { ...related.body, [key]: `/${c.mapping.entitySet}(${id})` };
    await createEntity({ ...related, prefer: { ...c.prefer, representation: false } });
    return relatedAnswer(c);
  }

  // An activity PATCH may name its collection of parties: the list replaces the caller's parties, the platform's Owner and
  // Regarding stay (live cov9-writes/1797673579065 writes.r9-email-draft-with-activity-parties.patch-parties answers 204;
  // .parties-after holds Owner and the new To party, .patch-parties.read the new recipient and no sender).
  // The name of an activity's collection of parties in a write body, if the body holds one.
  function partyCollectionKey(mapping, body) {
    if (!body || typeof body !== 'object' || standardTableDef(mapping.logicalName)?.isActivity !== true) return null;
    return (
      Object.keys(body).find((name) => Array.isArray(body[name]) && isPartyCollection(navigationOf(mapping, name))) ??
      null
    );
  }
  // Whether an activity reads its parties into party-list columns (an email's from, to, cc, bcc; a task has none), and the
  // participation types the party table's option set accepts.
  function partyRules(mapping) {
    const fields = declaredFields(mapping.logicalName, true) ?? {};
    const lists = Object.keys(fields).filter((name) => fieldKind(readDefinition(mapping, name)) === 'partylist');
    const type = readDefinition(store.resolveMapping('activityparty'), 'participationtypemask');
    const accepted = (Array.isArray(type?.options) ? type.options : []).map((option) => Number(option?.value));
    return { partyLists: lists.length > 0, accepted, listed: partyListMasks(lists) };
  }
  // A party bound to a row that is not there is refused before the activity is written, by the table's schema name (live
  // cov12-writes/1797712228306 writes.r12-activity-upsert-create-with-parties.invalid-absent-user: an upsert-create PATCH
  // answers 404 Entity 'SystemUser' With Id = … Does Not Exist and creates no email; its .post twin the same).
  // The table a party's bind names, or null when Mirage has none (the bind's own checks then answer).
  function partyTable(set) {
    try {
      return store.resolveMapping(set);
    } catch {
      return null;
    }
  }
  function assertPartyRows(parties) {
    for (const party of parties)
      for (const [key, value] of Object.entries(party && typeof party === 'object' ? party : {})) {
        if (!PARTY_BIND.test(key) || typeof value !== 'string') continue;
        const reference = refOf(value);
        const target = partyTable(reference.set);
        if (!target || reference.id.includes('=') || store.findByKey(target, reference.id, { readOnly: true }))
          continue;
        throw new DataError(
          `Entity '${schemaNameOf(target)}' With Id = ${reference.id} Does Not Exist`,
          404,
          'NotFound',
          {
            innerCode: '0x80040217',
          },
        );
      }
  }
  // The body of a create with the parties that the platform takes from it.
  function acceptedPartyBody(mapping, body) {
    const key = partyCollectionKey(mapping, body);
    if (!key) return body;
    assertPartyRows(body[key]);
    return { ...body, [key]: createdParties(body[key], partyRules(mapping)) };
  }
  function partyReplacement(mapping, body) {
    const key = partyCollectionKey(mapping, body);
    if (!key) return null;
    assertPartyRows(body[key]);
    const { [key]: written, ...rest } = body;
    const parties = replacedParties(written, partyRules(mapping));
    return parties && { body: rest, rel: navigationOf(mapping, key), parties };
  }
  // What the new parties of a stored activity ask beside Write on it: for an email the Append To and Append that a new one asks,
  // in that order (recorded 2027-01-01, two runs of seven roles), then the rights of each row they bind. How deep a role holds
  // the two is not compared with the row: no role below organization level was recorded.
  function authorizeParties(c, mapping, { rel, parties }) {
    const partyMapping = store.resolveMapping(rel.entity);
    if (c.user && parties.length && asksPartyRights(mapping.logicalName)) {
      authorize(c, mapping.logicalName, RELATED.parent, mapping);
      authorize(c, partyMapping.logicalName, RELATED.child, partyMapping);
    }
    for (const party of parties) authorizeLinks(c, partyMapping, party, null);
  }
  function* replaceParties(c, mapping, id, { rel, parties }, sync = false) {
    const partyMapping = store.resolveMapping(rel.entity);
    const remove = sync ? store.removeRecord : store.removeRecordAsync;
    const create = sync ? store.createRecord : store.createRecordAsync;
    const step = (value) => ({ name: 'store', value });
    for (const party of callerParties(store, id, mapping.logicalName))
      yield step(remove.call(store, rel.entity, party[partyMapping.idColumn], c.identity));
    const activity = { id, logical_name: mapping.logicalName };
    for (const party of parties)
      yield step(create.call(store, rel.entity, { ...party, [rel.to]: activity }, c.identity));
    stampActivityAddresses(store, mapping.logicalName, store.findByKey(mapping, id), mapping.idColumn, {
      replace: true,
    });
  }
  // A related row in the body of a PATCH.
  function assertNoDeepUpdate(mapping, body) {
    for (const [key, value] of Object.entries(body))
      if (value !== null && typeof value === 'object' && !key.includes('@') && navigationOf(mapping, key))
        throw invalid('Deep update of navigation properties is not allowed.', '0x80060888');
  }
  async function patchEntity(c) {
    const { mapping } = c;
    if (/^(?:W\/)?"[^"]+"$/.test(c.headers['if-none-match']))
      throw invalid("The specified If-None-Match condition isn't  supported for a PATCH request.", '0x80060888');
    const http = c.dataverseHttpReader && !c.portal;
    const replacement = http ? partyReplacement(mapping, bodyOf(mapping.entitySet, c.body, c)) : null;
    const body = replacement?.body ?? bodyOf(mapping.entitySet, c.body, c);
    // A PATCH takes no related rows, whether it updates or creates (live cov3-writes writes.deep-update-single-navigation and
    // writes.upsert-create-deep-insert).
    if (http && body && typeof body === 'object') assertNoDeepUpdate(mapping, body);
    // The key row is read inside the write slot, so concurrent upserts of one new key create once and then update.
    let key;
    const outcome = await runWrite(async () => {
      key = await claimedKey(c, mapping, lookupKey(c, mapping, c.route.key), c.route.key);
      const result = await upsertNow(c, mapping, key, body, {
        ifMatch: c.headers['if-match'],
        ifNoneMatch: c.headers['if-none-match'],
      });
      // A rejected party must roll back the parent write and every earlier party change in this PATCH.
      if (replacement && !result.created && asksPartyRights(mapping.logicalName))
        authorizeParties(c, mapping, replacement);
      if (replacement) await drive(replaceParties(c, mapping, result.id, replacement));
      return result;
    });
    // The headers repeat the key of the request as it was sent, also when the row now holds another (live open38).
    const keyText = isElastic(mapping)
      ? recordKey(mapping, { [mapping.idColumn]: outcome.id, partitionid: c.partitionId })
      : c.route.key;
    if (!c.prefer.representation)
      return { status: 204, headers: writtenKeyHeaders(c.origin, c.version, mapping.entitySet, keyText) };
    // The row is read again by that key, so one created with another key value is not found, and stays (live open38 new.*).
    if (key.alternate && outcome.created && c.dataverseHttpReader && !c.portal) {
      const held = lookupKey(c, mapping, c.route.key);
      if (!held.row) throw missingByKey(c, mapping, held);
    }
    // An update answers every column but drops the null ones; one that names columns keeps them all (live open38 held.*), as
    // an upsert-create does and an update that expands (live open25 patched.024).
    const named = c.url.searchParams.get('$select');
    const represented =
      outcome.created ||
      c.url.searchParams.get('$expand') ||
      (named && !named.split(',').some((name) => name.trim() === '*'))
        ? entityBody(asWritten(c), mapping, outcome.id, entityParams(c, mapping), { allColumns: true })
        : withoutNullColumns(
            entityBody(asWritten(c), mapping, outcome.id, entityParams(c, mapping), { allColumns: true }),
          );
    return {
      status: outcome.created ? 201 : 200,
      headers: { ...etagOf(represented), ...writtenHeader(c.prefer) },
      body: represented,
    };
  }

  async function deleteEntity(c) {
    const { mapping } = c;
    // Resolved and authorized inside the write slot, against the row as earlier queued writes left it.
    await runDelete(mapping.logicalName, async () => {
      const key = await claimedKey(c, mapping, lookupKey(c, mapping, c.route.key), c.route.key);
      if (!key.row) return missingDelete(c, mapping, key);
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
    // Resolve both ends of the join under the same column masks as $expand.
    // The parent came from the key lookup, outside queryContext's masked readRows.
    const options = rowsOptionsOf(c);
    const parent = options.backendRowsMask?.(mapping.logicalName)?.(row) ?? row;
    const rows = store
      .queryContext(c.identity, { metadata: readFieldsOf, ...options })
      .related(parent, rel, mapping.logicalName)
      .filter((item) => !wanted || sameId(item[target.idColumn], wanted));
    return { target, rows };
  }

  // The owner is read as the base of users and teams, which has its key alone, cast to the table it is of.
  function ownerAnswer(c, id) {
    const target = ['systemuser', 'team'].map((name) => store.resolveMapping(name)).find((item) => rowOf(c, item, id));
    if (!target) return { status: 204 };
    const type = `Microsoft.Dynamics.CRM.${target.logicalName}`;
    const body = {
      '@odata.context': contextFor(c, `owners/${type}/$entity`),
      '@odata.type': `#${type}`,
      '@odata.etag': store.etag(rowOf(c, target, id)),
      ownerid: id,
    };
    const row = httpRow(c, { ...target, entitySet: 'owners', idColumn: 'ownerid' }, body, readDefinition);
    if (row['@odata.editLink']) {
      const url = `${row['@odata.id']}/${type}`;
      const edit = `${row['@odata.editLink']}/${type}/${type}`;
      Object.assign(row, { '@odata.id': url, '@odata.editLink': edit });
      linkNavigations(row, `${url}/${type}`, linkedNavigations(c, target));
      linkOperations(row, `${url}/${type}`, c.rowOperations?.(target.logicalName) ?? []);
    }
    return { status: 200, headers: { ...etagOf(row), ...echoedPage(c) }, body: row };
  }

  // The filter of a read through a lookup is asked of the row it leads to (live open24 single.007).
  async function matchesFilter(c, mapping, row) {
    const params = new URLSearchParams(
      [...c.url.searchParams].filter(([name]) => name === '$filter' || name.startsWith('@')),
    );
    params.set('$select', mapping.idColumn);
    return (
      (
        await store.query(
          mapping.logicalName,
          params,
          c.identity,
          undefined,
          secured(c, { ids: [row[mapping.idColumn]] }),
        )
      ).value.length > 0
    );
  }

  // The row a lookup navigation leads to, read as a keyed read of its table.
  async function getLookupNavigation(c, rel, target, rows) {
    const [row] = rows;
    const related = { ...c, partitionId: row?.partitionid ?? null, throughLookup: true };
    const native = readsNatively(c);
    if (native && rel.principal)
      whileReading(() => {
        bindSelect(readNativeTerms(c.url.searchParams.get('$select'), {}), PRINCIPAL, nativeModel(c));
        parseDataverseTop(c.url.searchParams.get('$top'));
      });
    const empty = { status: 204, ...(native ? { headers: echoedPage(c) } : {}) };
    if (native && rel.principal) return row ? ownerAnswer(c, row.ownerid) : empty;
    const read = native ? entityParams(related, target) : null;
    if (read && namesStoredQuery(c.url.searchParams))
      throw invalid(
        'Saved/User query parameter are valid only on collection-based navigation properties',
        '0x80060888',
      );
    if (groupsRelated(c))
      return nativeApply(related, target, { ids: rows.map((item) => item[target.idColumn]), lookup: true });
    if (!row || (read && c.url.searchParams.get('$filter') && !(await matchesFilter(related, target, row))))
      return empty;
    return lookupRowAnswer(c, related, target, row, read);
  }
  async function lookupRowAnswer(c, related, target, row, read) {
    const whole = await entityBody(related, target, row[target.idColumn], read ?? entityParams(related, target), {
      allColumns: Boolean(read),
    });
    const body = related.rowColumns
      ? heldColumns(
          {},
          whole,
          (related.bound ?? []).map((item) => item.navigation),
        )
      : whole;
    if (related.rowColumns === 'unversioned') delete body.versionnumber;
    return { status: 200, headers: { ...etagOf(body), ...echoedPage(c) }, body };
  }
  // A member of a keyed navigation item: refused as the keyed item is, and nothing below any other segment.
  function getNavigationMember(c) {
    if (readsNatively(c) && readNavigation(c, c.mapping, c.route.segment))
      throw readerRefusal('Get with NavigationKey is allowed only on Metadata Entities.');
    throw new DataError(c.route.message, 404, 'UnknownResource', { innerCode: '' });
  }
  // Navigation collections reach the query hook with c.mapping as the parent and the related mapping as its argument.
  async function getNavigation(c, rel) {
    const { mapping, route } = c;
    if (route.segmentKey) throw readerRefusal('Get with NavigationKey is allowed only on Metadata Entities.');
    const key = parentRow(c, mapping, 'read');
    await source(c, store.resolveMapping(rel.entity), { single: false, id: null });
    const { target, rows } = relatedRows(c, mapping, key.row, rel, route.segmentKey);
    if (rel.many === false) return getLookupNavigation(c, rel, target, rows);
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
    // A direct read's fetchXml on a navigation reads the navigation's table, scoped to the parent's rows (live
    // cov5-fetchxml nav.fetch-on-existing-navigation, .many-to-many, .other-table).
    const fetchXml = c.url.searchParams.get('fetchXml');
    if (fetchXml != null && readsNatively(c)) {
      assertFetchTable(fetchXml, target.logicalName, mapping.logicalName);
      assertBesideFetch(navigation, target);
      return fetchXmlPage(navigation, target, withRelationship({ store }, navigation, fetchXml));
    }
    const related = {
      ids: rows.map((row) => row[target.idColumn]),
      nextBase: `${c.origin}/api/data/${c.version}/${mapping.entitySet}(${route.key})/${route.segment}`,
    };
    return groupsRelated(c) ? nativeApply(navigation, target, related) : collectionPage(navigation, target, related);
  }

  // The store does not reject unknown $select columns on the by-id path, so the property name is checked here.
  // The currency lookup is a property of any table with a money column (its value comes from shapeMoney).
  // A column that validForRead excludes (Learn: IsValidForRead False) is not a property of any read.
  // A column that is no lookup has no `_name_value`.
  const isNoLookup = (mapping, segment) =>
    LOOKUP_VALUE.test(segment) &&
    ![undefined, null, '', 'lookup'].includes(fieldKind(readDefinition(mapping, segment)));
  // A party list column is no property of the type: its parties are read through the activity parties (live cov2-odata-query
  // standard.partyListSelect).
  const hasProperty = (mapping, segment) =>
    segment === mapping.idColumn ||
    (Boolean(readDefinition(mapping, segment)) &&
      fieldKind(readDefinition(mapping, segment)) !== 'partylist' &&
      !isNoLookup(mapping, segment) &&
      !unreadableColumn(mapping.logicalName, segment)) ||
    (segment === CURRENCY && Object.keys(mapping.fields ?? {}).some((key) => isMoney(mapping, key)));
  // A path names a lookup by its navigation or by `_name_value`: where a relationship gives the column another navigation, its
  // own name is no segment (live list-bj-usermapping, 2026-12-26, two runs).
  const hasOtherNavigation = (mapping, column) =>
    Object.values(relationshipsOf(store, mapping.logicalName, mapping.relationships)).some(
      (rel) => rel?.many === false && rel.from === column,
    );
  const hasSegment = (mapping, segment) =>
    hasProperty(mapping, segment) &&
    (segment === mapping.idColumn ||
      LOOKUP_VALUE.test(segment) ||
      fieldKind(readDefinition(mapping, segment)) !== 'lookup' ||
      !hasOtherNavigation(mapping, segment));
  function assertProperty(mapping, segment, selection) {
    if (hasProperty(mapping, segment)) return;
    // A write-only OData property is known but cannot be retrieved. Non-OData fields stay unknown.
    if (selection?.dataverseHttpReader && !selection.portal && !isNoLookup(mapping, segment)) {
      const field = readDefinition(mapping, segment);
      if (fieldKind(field) !== 'partylist' && (field?.validForCreate === true || field?.validForUpdate === true))
        throw invalid(
          `Retrieve can only return columns that are valid for read.  Column : ${segment}. Entity : ${mapping.logicalName}`,
          '0x80041a08',
        );
    }
    throw unknownPropertyError(mapping.logicalName, segment);
  }

  function assertPropertySegment(mapping, segment, repeatRequestId = false) {
    // A path segment that names no column is a missing resource (404 0x80060888), not a bad query option.
    if (!hasSegment(mapping, segment))
      throw new DataError(`Resource not found for the segment '${segment}'`, 404, 'UnknownEntity', {
        httpStatus: 404,
        innerCode: '0x80060888',
        route: true,
        repeatRequestId,
      });
  }

  const propertyNavigation = (c, mapping, segment) =>
    readsNatively(c) && isValueColumn(mapping, segment) ? null : readNavigation(c, mapping, segment);
  async function readProperty(c, mapping, id, segment) {
    assertPropertySegment(mapping, segment, c.route.kind === 'property');
    if (readsNatively(c)) {
      // The value the row answers for that column.
      const url = new URL(c.url);
      url.search = '';
      const row = await entityBody(
        { ...c, url, include: null },
        mapping,
        id,
        new URLSearchParams({ $select: segment }),
      );
      return row[segment] ?? row[`_${segment}_value`] ?? null;
    }
    const params = new URLSearchParams({ $select: segment });
    const projected = await store.get(mapping.logicalName, id, c.identity, {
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
    projectRow(c, mapping, formatted, [], { single: true });
    return formatted[segment] ?? null;
  }

  // A managed property is a complex value: the service reads it whole, and nothing below it (live open33 path.*).
  const managedRead = (c, mapping, segment) => readsNatively(c) && isManagedProperty(readDefinition(mapping, segment));
  const notAllowed = (message, nosniff) =>
    new DataError(message, 405, 'MethodNotAllowed', { httpStatus: 405, innerCode: '0x80060888', nosniff });
  function assertManagedPath({ mapping, route }) {
    const { segment, property, tail } = route;
    const missing = (message) =>
      new DataError(message, 404, 'UnknownResource', { httpStatus: 404, innerCode: '0x80060888', route: true });
    if (!MANAGED_MEMBERS.has(property)) throw missing(`Resource not found for the segment '${property}'`);
    if (tail && tail !== '$value')
      throw missing(
        `The segment '${tail}' in the request URI is not valid. The segment '${property}' refers to a primitive property, function, or service operation, so the only supported value from the next segment is '$value'.`,
      );
    throw notAllowed(
      `GET on nested property is not supported. Entity name = ${mapping.logicalName}, property = ${segment}, nested property = ${property}`,
      false,
    );
  }

  async function getProperty(c) {
    const { mapping, route } = c;
    if (route.kind === 'member' && managedRead(c, mapping, route.segment))
      throw new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
        innerCode: '0x80060888',
        nosniff: false,
        repeatRequestId: false,
      });
    if (readsNatively(c) && !readNavigation(c, mapping, route.segment))
      assertPropertySegment(mapping, route.segment, true);
    await sourceKey(c, mapping);
    const rel = propertyNavigation(c, mapping, route.segment);
    if (rel) return getNavigation(c, rel);
    // A column has no version of its own to compare (live cov-odata-query conditional.ifNoneMatchProperty).
    if (readsNatively(c)) assertUnversionedWrite(c);
    const key = parentRow(c, mapping, 'read');
    const id = key.row[mapping.idColumn];
    const value = await readProperty(c, mapping, id, route.segment);
    if (value != null && managedRead(c, mapping, route.segment))
      return {
        status: 200,
        headers: appliedHeader({ annotations: c.prefer?.annotations }),
        body: {
          '@odata.context': contextFor(c, `${mapping.entitySet}(${canonicalKey(mapping, route.key)})/${route.segment}`),
          ...value,
        },
      };
    if (value == null) {
      const column = readsNatively(c) ? readDefinition(mapping, route.segment) : null;
      if (fieldKind(column) === 'file' && String(column.dataverseType ?? column.type).toLowerCase() !== 'image')
        throw notFoundRecordText(`No file attachment found for attribute: ${route.segment} EntityId: ${id}.`);
      return { status: 204 };
    }
    return {
      status: 200,
      headers: appliedHeader({ annotations: c.prefer?.annotations }),
      body: {
        '@odata.context': contextFor(c, `${mapping.entitySet}(${canonicalKey(mapping, route.key)})/${route.segment}`),
        ...httpProperty(c, mapping, route.segment, value, readDefinition),
      },
    };
  }

  async function getValue(c) {
    const navigation = propertyNavigation(c, c.mapping, c.route.segment);
    if (navigation?.many === false) throw methodNotAllowed(c.method);
    if (managedRead(c, c.mapping, c.route.segment))
      throw notAllowed(' $value on ComplexProperty is not supported.', true);
    // A raw value of an unknown property: Dataverse names the $value segment, not the property.
    if (readsNatively(c) && !navigation) assertValueSegment(c.mapping, c.route.segment);
    await sourceKey(c, c.mapping);
    const key = parentRow(c, c.mapping, 'read');
    assertValueSegment(c.mapping, c.route.segment);
    const value = await readProperty(c, c.mapping, key.row[c.mapping.idColumn], c.route.segment);
    // The service reads the answer of a stored query as JSON, and a raw value is none.
    if (value != null && readsNatively(c) && (c.url.searchParams.has('fetchXml') || c.url.searchParams.has('fetchxml')))
      throw new DataError(
        "Unexpected character encountered while parsing value: \ufeff. Path '', line 0, position 0.",
        500,
        'InternalServerError',
        // Without nosniff (live open25 raw.029, open26 lookupValue.019).
        { innerCode: '0x0', nosniff: false },
      );
    if (value == null) return { status: 204 };
    return {
      status: 200,
      body: readsNatively(c)
        ? rawText(value, columnType(c.mapping, c.route.segment) ?? MOMENTS[c.route.segment])
        : String(value),
    };
  }
  function assertValueSegment(mapping, segment) {
    if (!hasProperty(mapping, segment))
      throw new DataError(
        `The URI segment '$value' is invalid after the segment '${segment}'.`,
        400,
        'InvalidRequest',
        {
          innerCode: '0x80060888',
          route: true,
        },
      );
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

  // What a direct write of one property does where it is not a plain column write: the change to make, null for none, or
  // undefined for a plain one, and for any write that is not direct. Evidence: live open27 put.*, delete.*.
  // `key` reads the row when the answer needs it: the value is judged first, so a bad value of a missing row is refused as
  // a bad value (live open27 put.066, delete.018).
  function ownPropertyWrite(c, segment, key, node) {
    if (!c.dataverseHttpReader || c.portal) return undefined;
    const { mapping } = c;
    const value = node && node.type !== 'null' ? nodeValue(node) : null;
    if (segment === mapping.idColumn) return writeOwnId(c, key, value);
    const definition = readDefinition(mapping, segment);
    const declared = String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase();
    if (fieldKind(definition) === 'file' && declared !== 'image' && node) refuseFileWrite(value);
    // The platform derives the rate itself.
    // The write itself still happens.
    if (segment === 'exchangerate') return {};
    // The value of a formula column is not judged: a whole number for a decimal one answers 204 and is ignored (recorded
    // 2026-12-24, two runs), where an ordinary decimal column refuses it. The write reports it (dataverse-formula.mjs).
    if (sourceTypeOf(definition) === 3) return { [segment]: null };
    if (!LOOKUP_VALUE.test(segment)) return undefined;
    if (value !== null)
      throw invalid(
        `The property provided was of type ${clrTypeName(value)}, when the expected was of type System.Guid`,
        '0x80060888',
      );
    const column = lookupName(segment);
    // Clearing a lookup is judged on the row (live open27 put.077, delete.026 on a missing row answer 404).
    key();
    if (column === 'ownerid') throw invalid('Attribute: ownerid cannot be set to NULL');
    const navigation = Object.entries(store.relationshipsFor(mapping)).find(
      ([, rel]) => rel?.many === false && rel.from === column,
    )?.[0];
    return { [`${navigation ?? column}${BIND}`]: null };
  }
  // The value a property write sends, and whether it is an image.
  function sentPropertyValue(c, segment, node) {
    const definition = readDefinition(c.mapping, segment);
    const value = nodePropertyValue(c, segment, node, definition);
    return { value, image: Boolean(value) && String(definition?.dataverseType).toLowerCase() === 'image' };
  }
  // The value a property write sends, read as the column's type.
  function nodePropertyValue(c, segment, node, definition) {
    const { mapping } = c;
    const value = propertyValue(node, {
      name: segment,
      type: columnType(mapping, segment),
      entity: mapping.logicalName,
      state: fieldKind(definition) === 'choice' || ['state', 'status'].includes(definition?.dataverseType),
      choices: fieldKind(definition) === 'multichoice',
      money: fieldKind(definition) === 'money',
      now: stampMs(store, store.clock),
    });
    // A choice and a state are checked against their options as well (live open27 put.033, .037, .054).
    if (
      ['choice', 'multichoice'].includes(fieldKind(definition)) &&
      definition?.dataverseType !== 'status' &&
      value != null
    )
      store.coerceRecord(mapping, { [segment]: value }, writeOptions({ dataverseHttpReader: c.dataverseHttpReader }));
    return value;
  }
  async function writeProperty(c, segment, given, node) {
    const answer = await storeProperty(c, segment, given, node);
    if (c.dataverseHttpReader && !c.portal) assertWrittenOptions(c, segment);
    return answer;
  }
  async function storeProperty(c, segment, given, node) {
    const { mapping } = c;
    // A direct write repeats REQ_ID for a column it does not know (live open27 put.081, delete.030).
    assertPropertySegment(mapping, segment, Boolean(c.dataverseHttpReader) && !c.portal);
    assertUnversionedWrite(c);
    const direct = Boolean(c.dataverseHttpReader) && !c.portal;
    // The service reads and converts the value before it looks for the row (live open27 put.*, delete.018 on a missing
    // row); the row is still read, and its access checked, before anything is written.
    let found = direct ? null : parentRow(c, mapping, 'update');
    const row = () => (found ??= parentRow(c, mapping, 'update'));
    let value = given;
    const own = ownPropertyWrite(c, segment, row, node);
    if (own !== undefined) {
      if (own) await writeOwnColumn(c, row(), own);
      return writtenProperty(c, row(), node);
    }
    if (node) {
      const sent = sentPropertyValue(c, segment, node);
      value = sent.value;
      // An image written as it already is leaves the row alone (live open27 put.061).
      if (sent.image) {
        const held = await readProperty({ ...c, emptyBody: undefined }, mapping, row().row[mapping.idColumn], segment);
        if (held && (await sameImage(c, held, value))) {
          await runWrite(() => runHooks('sameImage', row().row, segment));
          return writtenProperty(c, row(), node);
        }
      }
    } else assertPropertyValue(mapping, segment, value);
    const key = row();
    await writeOwnColumn(c, key, { [segment]: value });
    return direct ? writtenProperty(c, key, node) : { status: 204 };
  }
  // A lookup is cleared through its navigation, as a record body clears it.
  const writeOwnColumn = (c, found, change) =>
    runWrite(async () => {
      const { mapping } = c;
      const key = await claimedParent(c, mapping, found, 'update');
      const data = await updateData(c, mapping, change, key.row);
      const options = updateOptions(c, c.fileChange ? { fileChange: c.fileChange } : {});
      await store.updateRecordAsync(mapping.logicalName, key.row[mapping.idColumn], data, c.identity, options);
      await afterWrite(c, mapping, { operation: 'update', id: key.row[mapping.idColumn] });
    });
  // A PUT that asks for a representation answers the columns the row holds, under the property's own context.
  function writtenProperty(c, key, node) {
    const { mapping } = c;
    if (!node || !c.prefer.representation || c.url.search) return { status: 204 };
    const id = key.row[mapping.idColumn];
    const written = entityBody(asWritten(c), mapping, id, entityParams(c, mapping), { allColumns: true });
    const body = { ...withoutNullColumns(written) };
    delete body['@odata.context'];
    return {
      status: 200,
      headers: writtenHeader(c.prefer),
      body: {
        '@odata.context': contextFor(c, `${mapping.entitySet}(${c.route.key})/${c.route.segment}`),
        '@odata.type': `#Microsoft.Dynamics.CRM.${mapping.logicalName}`,
        ...body,
      },
    };
  }

  // A lookup is written through its value or its reference, never as a property of its navigation's name.
  const writesNavigation = (c) =>
    Boolean(navigationOf(c.mapping, c.route.segment)) ||
    (Boolean(c.dataverseHttpReader) &&
      !c.portal &&
      fieldKind(readDefinition(c.mapping, c.route.segment)) === 'lookup' &&
      !LOOKUP_VALUE.test(c.route.segment));
  function putProperty(c) {
    if (writesNavigation(c)) throw methodNotAllowed(c.method);
    if (c.dataverseHttpReader && !c.portal) {
      const definition = readDefinition(c.mapping, c.route.segment);
      if (fieldKind(definition) === 'file') assertUploadOptions(c, definition.dataverseType);
      // A PUT without a body clears the property.
      if (c.emptyBody) return writeProperty(c, c.route.segment, null);
      assertPayloadMediaType(c.method, c.headers['content-type'], { set: '', area: 'property' });
      if (c.payload) {
        const node = readerOf(c).property(c.payload);
        // The value is untyped: a Decimal or Money number is written under IEEE754Compatible as well (live cov8-writes
        // writes.r8-ieee754-decimal-on-row.decimal.ct.put.number, .money.both.put.number).
        c.dataverseHttpReader.decimalsRead = true;
        return writeProperty(c, c.route.segment, undefined, node);
      }
    }
    const body = bodyOf(c.mapping.entitySet, c.body, c);
    assertPropertyBody(body);
    return writeProperty(c, c.route.segment, body.value);
  }

  function deleteProperty(c) {
    // A row of a collection named through its parent is not deleted there (live cov-writes writes.delete-via-navigation-item).
    if (c.route.kind === 'member' && readsNatively(c))
      throw new DataError(`Operation not supported on ${c.mapping.logicalName}`, 405, 'MethodNotAllowed', {
        httpStatus: 405,
        innerCode: '0x80060888',
        allow: 'NONE,OPTIONS,GET,HEAD,POST',
        nosniff: false,
        repeatRequestId: true,
      });
    if (writesNavigation(c)) throw methodNotAllowed(c.method);
    return writeProperty(c, c.route.segment, null);
  }

  function readNavigationPath(c) {
    const rel = readNavigation(c, c.mapping, c.route.segment);
    if (!rel && managedRead(c, c.mapping, c.route.segment)) assertManagedPath(c);
    // Nothing follows a column but its raw value, nor a segment the table has none of (live open40 path.columnMore, unknownMore).
    if (!rel) return requiredNavigation(c, c.route.property);
    if (rel.many !== false)
      throw new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
        innerCode: '0x80060888',
        route: true,
      });
    if (c.route.tail && !['$value', '$count'].includes(c.route.tail)) throw noResource(c);
    const target = store.resolveMapping(rel.entity);
    const name = c.route.property;
    if (c.route.raw && !readNavigation(c, target, name)) assertValueSegment(target, name);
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
    if (managedRead(c, mapping, segment)) {
      if (suffix === '$count') return { many: false };
      throw new DataError('The method or operation is not implemented.', 500, 'NotImplemented', {
        innerCode: '0x0',
        routing: true,
        exception: 'System.NotImplementedException',
      });
    }
    if (!hasSegment(mapping, segment))
      throw new DataError(
        `The URI segment '${suffix}' is invalid after the segment '${segment}'.`,
        400,
        'InvalidRequest',
        { innerCode: '0x80060888', route: true },
      );
    throw new DataError(
      `The segment '${suffix}' in the request URI is not valid. The segment '${segment}' refers to a primitive property, function, or service operation, so the only supported value from the next segment is '$value'.`,
      404,
      'UnknownResource',
      { httpStatus: 404, innerCode: '0x80060888', route: true },
    );
  }

  async function navigationCount(c) {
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
    const { target, rows } = relatedRows(c, c.mapping, key.row, rel);
    // The rows of the aggregate are counted, not those it is of (live q17w p.single.189).
    if (groupsRelated(c))
      return countAnswer(
        c,
        (await nativeApply(c, target, { ids: rows.map((row) => row[target.idColumn]) })).body.value.length,
      );
    return countAnswer(c, Math.min(rows.length, PAGE_CAP));
  }

  // The options of the rows a $ref names: those of one row, or of a collection without its stored queries.
  function readLinkedOptions(c, rel, linked) {
    if (rel.many === false) readRowOptions(linked, store.resolveMapping(rel.entity));
    if (rel.many !== false) {
      assertLinkOption(c);
      // Below a row neither $search nor $levels is known (live open25 refs.014, .017).
      whileReading(() => assertSearchOrLevels(c.url.searchParams, { segment: true }));
      for (const name of STORED_QUERIES) linked.url.searchParams.delete(name);
    }
  }
  async function singleRefAnswer(c, { native, linked, target, rows, link }) {
    return rows[0] && (!linked?.url.searchParams.get('$filter') || (await matchesFilter(linked, target, rows[0])))
      ? {
          status: 200,
          ...(native ? { headers: echoedPage(c) } : {}),
          body: { '@odata.context': contextFor(c, '$ref'), ...link(rows[0]) },
        }
      : { status: 204 };
  }
  // The links honour the query options and the page size of the related collection.
  async function pagedRefAnswer(c, { key, linked, target, rows, link, unlinked }) {
    const { mapping } = c;
    const parent = { mapping, id: key.row[mapping.idColumn] };
    const navigation = {
      ...(linked ?? c),
      mapping: target,
      navigation: { parent, name: c.route.segment, links: true },
    };
    const page = await collectionPage(navigation, target, {
      ids: rows.map((row) => row[target.idColumn]),
      nextBase: `${c.origin}/api/data/${c.version}/${mapping.entitySet}(${c.route.key})/${c.route.segment}/$ref`,
    });
    if (groupsRelated(c)) throw unlinked();
    const next = page.body['@odata.nextLink'];
    const body = {
      ...(metadataLevel(c) === 'none' ? {} : { '@odata.context': contextFor(c, 'Collection($ref)') }),
      ...(next ? { '@odata.nextLink': next } : {}),
      value: page.body.value.map(link),
    };
    // Links name their next page before the links (live open8 links.*).
    Object.defineProperty(body, KEEP_ORDER, { value: true });
    return { status: 200, headers: page.headers, body };
  }
  function getRef(c) {
    const { mapping } = c;
    const rel = requiredNavigation(c, '$ref');
    const native = readsNatively(c);
    // The options are those of the rows the links name.
    const linked = native && !rel.principal ? { ...c, url: new URL(c.url) } : null;
    if (linked) readLinkedOptions(c, rel, linked);
    // The owner's own table is none the platform reads, whatever the row (live open40 *.get.ownerRef).
    if (rel.principal && native)
      throw invalid(
        `The entity with a name = 'principal' with namemapping = 'Platform' was not found in the MetadataCache.LazyDynamicMetadataCache with version ${globalMetadataVersion(store)} and timestamp ${globalMetadataVersion(store)}`,
        '0x80041102',
      );
    const key = parentRow(c, mapping, 'read');
    const { target, rows } = relatedRows(c, mapping, key.row, rel);
    // An aggregate has no key to link to (live q17w p.single.153, .165).
    const unlinked = () =>
      new DataError('Object reference not set to an instance of an object.', 500, 'InternalError', {
        httpStatus: 500,
        innerCode: '0x0',
      });
    const link = (row) => ({ '@odata.id': entityUrl(c.origin, c.version, target.entitySet, row[target.idColumn]) });
    if (rel.many === false && groupsRelated(c)) throw unlinked();
    // A single-valued $ref answers the $ref context.
    if (rel.many === false) return singleRefAnswer(c, { native, linked, target, rows, link });
    const ordered = rel.intersect ? rows : sortRows(rows, [], { mapping: target });
    const { searchParams } = c.url;
    if (c.dataverseHttpReader && !c.portal && (searchParams.size || preferPaged(c)))
      return pagedRefAnswer(c, { key, linked, target, rows, link, unlinked });
    return { status: 200, body: { '@odata.context': contextFor(c, 'Collection($ref)'), value: ordered.map(link) } };
  }

  // A link without a key is still read as a path: its last segment has to name a set. A link that ends in a row id is
  // taken apart as text, whatever service it names, except that one on this service must name the request's version
  // (live cov2-cross version-ref-odataid-v90).
  function assertLinkedSet(c, link) {
    const text = link.toLowerCase();
    const outside = /^https?:\/\//i.test(link) && !text.startsWith(`${serviceRoot(c)}/`.toLowerCase());
    const keyed = /\([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\)$/i.test(link);
    if (outside && (!keyed || text.startsWith(`${c.origin}/`.toLowerCase())))
      throw invalid(`The URI '${link}' is not valid because it is not based on '${serviceRoot(c)}/'.`, '0x80060888');
    if (keyed) return;
    const segment = /(?:^|\/)([^/()?#]+)$/.exec(link)?.[1];
    if (segment && entitySetOwner(store.state.mappings, segment) === undefined) throw unrecognizedSegment(segment);
  }
  function writeRef(c) {
    const rel = requiredNavigation(c, '$ref');
    if (readsNatively(c) && rel.many !== false) assertLinkOption(c);
    const read = c.payload && c.dataverseHttpReader && !c.portal;
    const body = read ? null : bodyOf(c.mapping.entitySet, c.body, c);
    const target = store.resolveMapping(rel.entity);
    // The observed absolute-URI requirement covers one-to-many and many-to-many links and single-valued lookups; only an
    // elastic association (not observed) still takes a relative one.
    const allowRelative = c.method === 'POST' && rel.many !== false && isElastic(target);
    const link = read ? readerOf(c).reference(c.payload, { allowRelative }) : body['@odata.id'];
    if (!read) assertReferenceBody(body, { allowRelative });
    else assertLinkedSet(c, link);
    const ref = refOf(link);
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

  // The row a link names: an alternate key of the row it is of is resolved first, then this row is looked for, then the
  // other one (live open40 *.link, *.unlink).
  function linkedRow(c, target, id) {
    const key = lookupKey(c, c.mapping, c.route.key);
    if (!key.row && key.alternate?.[c.mapping.idColumn] === undefined && key.alternate)
      throw missingByKey(c, c.mapping, key);
    const row = rowOf(c, target, id);
    if (!row) throw notFoundRecord(target.logicalName, id);
    return row;
  }

  /** The two rows of a collection link, with the rights to link them. */
  function linkedPair(c, target, id) {
    const child = linkedRow(c, target, id);
    const parent = parentRow(c, c.mapping, 'appendto');
    authorize(c, target.logicalName, 'append', target, child);
    return { child, parent };
  }

  async function addCollectionRef(c, target, id) {
    const { mapping, route } = c;
    let { child, parent } = linkedPair(c, target, id);
    // The shared association pipeline (associationSteps), authorized above; changeAssociationRecord, not store.associate:
    // that one opens its own transaction, which would queue behind this one.
    await runWrite(async () => {
      // A one-to-many link is written into the related row, which is read again after a wait for it.
      const held =
        !navigationOf(mapping, route.segment).intersect &&
        (await store.claimRows([[target.logicalName, child[target.idColumn]]], { readsAgain: true }));
      if (held) ({ child, parent } = linkedPair(c, target, id));
      return drive(
        associationSteps(
          c,
          mapping.logicalName,
          parent.row[mapping.idColumn],
          route.segment,
          [child[target.idColumn]],
          true,
          { authorized: true, writeOptions: { partitionId: c.partitionId }, relatedPartitionId: child.partitionid },
        ),
      );
    });
    // A link asked for with its representation answers the linked row as an update does (live cov-writes/1797629102654
    // writes.prefer-representation-ref); without the preference it answers 204 (recorder relationsReads).
    if (!c.prefer?.representation || !readsNatively(c)) return { status: 204 };
    const linked = { ...c, mapping: target };
    const params = entityParams(linked, target);
    const body = withoutNullColumns(entityBody(linked, target, child[target.idColumn], params, { allColumns: true }));
    return { status: 200, headers: writtenHeader(c.prefer), body };
  }

  async function setLookupRef(c, ref) {
    const { mapping, route } = c;
    let parent = parentRow(c, mapping, 'update');
    await runWrite(async () => {
      parent = await claimedParent(c, mapping, parent, 'update');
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
    if (!c.prefer?.representation || !readsNatively(c)) return { status: 204 };
    return { status: 200, headers: writtenHeader(c.prefer), body: lookupRefRepresentation(c, ref, parent) };
  }
  // A lookup set by reference with its representation answers the updated row, in the context of the referenced set cast
  // to the row's type, and typed (live cov11-writes/1797704059126 writes.r11-lookup-ref-put-representation: 200,
  // "#pqwp_probes/Microsoft.Dynamics.CRM.pqwp_child/$entity" and "@odata.type"; .annotated with the annotations asked
  // for; .batch the same inside a change set; .plain 204).
  function lookupRefRepresentation(c, ref, parent) {
    const { mapping } = c;
    const id = parent.row[mapping.idColumn];
    const row = withoutNullColumns(entityBody(c, mapping, id, entityParams(c, mapping), { allColumns: true }));
    const { '@odata.context': context, ...rest } = row;
    const type = `Microsoft.Dynamics.CRM.${mapping.logicalName}`;
    return {
      '@odata.context': String(context).replace(`#${mapping.entitySet}/`, `#${ref.set}/${type}/`),
      '@odata.type': `#${type}`,
      ...rest,
    };
  }

  async function deleteRef(c) {
    const { mapping, route } = c;
    const rel = navigationOf(mapping, route.segment);
    // The name of a lookup column, in any case, as for the other methods.
    if (!rel && route.kind === 'ref' && hasOtherNavigation(mapping, route.segment.toLowerCase()))
      requiredNavigation(c, '$ref');
    if (!rel) throw noResource(c);
    if (rel.many === false) {
      const found = parentRow(c, mapping, 'update');
      await runWrite(async () => {
        const parent = await claimedParent(c, mapping, found, 'update');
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
    const target = store.resolveMapping(rel.entity);
    // A one-to-many link removed without its $id is looked for as a property of this table (live cov-writes
    // writes.delete-collection-ref-without-id).
    if (route.kind !== 'navigationRef' && !c.url.searchParams.has('$id') && !rel.intersect && readsNatively(c))
      throw invalid(
        `Unable to get property with name '${rel.to}' in entity ${mapping.logicalName} and model version 'Potassium'`,
        '0x80060888',
      );
    const ref = route.kind === 'navigationRef' ? null : refOf(c.url.searchParams.get('$id'), { urlKey: true });
    if (ref && ref.set !== target.entitySet)
      throw new DataError(
        `The value of $id '${encodeURIComponent(c.url.searchParams.get('$id'))}' is invalid.`,
        400,
        'InvalidRequest',
        { innerCode: '0x80060888', route: true },
      );
    const linked = ref ? ref.id : parseKey(route.targetKey)?.id;
    let { child, parent } = linkedPair(c, target, linked);
    await runWrite(async () => {
      // A one-to-many link is written into the related row, which is read again after a wait for it.
      const held =
        !rel.intersect && (await store.claimRows([[target.logicalName, child[target.idColumn]]], { readsAgain: true }));
      if (held) ({ child, parent } = linkedPair(c, target, linked));
      return drive(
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
      );
    });
    return { status: 204 };
  }

  function elasticTargetKey(item, text) {
    if (text == null) throw invalid(`The ${item.mapping.idColumn} property is required.`);
    return lookupKey(item, item.mapping, String(text));
  }

  // What the steps of the single message take for one target of an elastic bulk request.
  async function elasticBulkRow(c, target, deleted) {
    const { mapping, route } = c;
    const { item, text } = elasticTarget(c, target);
    if (route.name === 'CreateMultiple') {
      const data = await createData(item, mapping, target);
      return { item, operation: 'create', data, options: createOptions(item, {}, data) };
    }
    const key = elasticTargetKey(item, text);
    if (route.name === 'UpsertMultiple') return { item, ...(await elasticUpsertWrite(item, mapping, key, target)) };
    if (route.name === 'UpdateMultiple') {
      if (!key.row) throw missingForUpdate(item, mapping, key);
      authorize(item, mapping.logicalName, 'update', mapping, key.row);
      const data = await updateData(item, mapping, target, key.row);
      const options = updateOptions(item, { ifMatch: '*' });
      return { item, operation: 'update', id: key.row[mapping.idColumn], data, options };
    }
    const row = key.row && recordKey(mapping, key.row);
    if (!row || deleted.has(row)) throw notFoundRecord(mapping.logicalName, key.text);
    deleted.add(row);
    authorize(item, mapping.logicalName, 'delete', mapping, key.row);
    await beforeWrite(item, mapping, { operation: 'delete', existing: key.row });
    return { item, operation: 'delete', id: key.row[mapping.idColumn], options: updateOptions(item) };
  }

  // The steps of an elastic bulk message run stage by stage for all rows, so its rows are written in one pass.
  async function writeElasticBulk(c, targets, outcomes) {
    const { mapping, route } = c;
    const writes = [];
    const deleted = new Set();
    for (const [index, target] of targets.entries())
      await elasticOutcome(outcomes[index], async () => {
        writes.push({ ...(await elasticBulkRow(c, target, deleted)), outcome: outcomes[index] });
      });
    const written = await store.awaitRecordSteps(
      elasticBulkSteps(store, mapping, route.name.toLowerCase(), writes, c.identity, createOptions(c)),
    );
    for (const [index, { result, error }] of written.entries()) {
      const { item, operation, data, outcome } = writes[index];
      await elasticOutcome(outcome, async () => {
        if (error)
          await withKeyViolation(mapping, data ?? {}, async () => {
            throw error;
          });
        const upserted = route.name === 'UpsertMultiple';
        const id = (upserted ? result.row : result)[mapping.idColumn];
        await afterWrite(item, mapping, { operation, id });
        return upserted ? { created: result.created, id } : id;
      });
    }
  }

  // A target that is refused for its data leaves the request, and the other rows are written. Its error stays the one of the
  // single request. A step that fails ends the whole request, without a list of rows (recorded 2026-12-24, two runs).
  async function elasticBulk(c) {
    const { mapping, route } = c;
    const targets = targetsOf(c);
    refuseBulkTargets(mapping, route.name, targets);
    const outcomes = targets.map(() => ({}));
    await runWrite(() => writeElasticBulk(c, targets, outcomes));
    const failed = outcomes.flatMap(({ error }, index) => (error ? [{ error, index }] : []));
    if (failed.length) {
      const [{ error: first }] = failed;
      throw new DataError(first.message, first.status, first.code, {
        ...first.details,
        bulkApiErrorDetails: failed.map(({ error, index }) => ({
          RequestIndex: index,
          Id: targets[index][mapping.idColumn] ?? null,
          StatusCode: error.status ?? 400,
        })),
      });
    }
    const values = outcomes.map(({ value }) => value);
    return route.name === 'CreateMultiple'
      ? {
          status: 200,
          body: { '@odata.context': contextFor(c, 'Microsoft.Dynamics.CRM.CreateMultipleResponse'), Ids: values },
        }
      : { status: 204, upserted: values };
  }

  /* NOSONAR: retain original await boundaries for concurrent operations */ async function boundAction(call) {
    const { route } = call;
    const mapping = route.key == null && BULK_WRITES.has(route.name) ? bulkTable(call) : call.mapping;
    const c = mapping === call.mapping ? call : { ...call, mapping };
    const deletes = route.key == null && route.name === 'DeleteMultiple';
    if (deletes && !isElastic(mapping)) return deleteMultipleRefusal(c);
    // The steps of an elastic DeleteMultiple run with its rows (elastic-bulk.mjs).
    if (!deletes) assertPluginMessageAdmission(store, route.name, c, mapping.logicalName);
    if (route.key != null && c.dataverseHttpReader && !c.portal)
      throw new DataError(
        `Resource not found for the segment '${decodeURIComponent(c.url.pathname.split('/').at(-1))}'`,
        404,
        'UnknownEntity',
        { httpStatus: 404, innerCode: '0x80060888', route: true, repeatRequestId: true },
      );
    if (route.key != null) throw noResource(c);
    if (
      isElastic(mapping) &&
      ['CreateMultiple', 'UpdateMultiple', 'UpsertMultiple', 'DeleteMultiple'].includes(route.name)
    )
      return elasticBulk(c);
    if (route.name === 'CreateMultiple' || route.name === 'UpdateMultiple') return standardBulk(c);
    if (route.name === 'UpsertMultiple') {
      const targets = standardTargets(c);
      // A primary key goes in its column. A GUID in @odata.id makes the platform look for an alternate key
      // that is not defined.
      const texts = targets.map((target) => {
        if (target['@odata.id'] == null) return String(target[mapping.idColumn] ?? '');
        const id = refOf(target['@odata.id']).id;
        if (guidKey(id))
          throw invalid(
            `The specified key attributes are not a defined key for the ${mapping.logicalName} entity`,
            '0x80060890',
          );
        return id;
      });
      const creates = [],
        updates = [],
        created = new Set(),
        rowIds = [];
      const addTarget = (target, index) => {
        // A row named twice: UpdateMultiple merges the entries of an existing one, and CreateMultiple fails for a new one
        // (both recorded). A new row takes the values of the key that names it; an existing row keeps its own.
        // A target that names no key is a new row, whatever its columns hold (live open35 upsertBody).
        const key = texts[index] ? lookupKey(c, mapping, texts[index]) : { row: null, alternate: null };
        const values = { ...(key.row ? null : key.alternate), ...target };
        delete values['@odata.id'];
        if (key.row) {
          rowIds[index] = key.row[mapping.idColumn];
          updates.push({ ...values, [mapping.idColumn]: rowIds[index] });
        } else {
          creates.push(values);
          created.add(index);
        }
      };
      const classify = () => {
        for (const list of [creates, updates, rowIds]) list.length = 0;
        created.clear();
        withUpsertClassificationIndex(store, mapping, targets, texts, () => {
          for (const [index, target] of targets.entries()) addTarget(target, index);
        });
      };
      classify();
      // UpsertMultiple runs no steps of its own (registered UpsertMultiple steps do not fire): its main operation
      // (UpsertMultiple/30) runs the new records through the CreateMultiple pipeline, then the existing ones through
      // UpdateMultiple, whose message input carries ConcurrencyBehavior; both in its transaction, request and correlation,
      // under it as ParentContext (recorded native bulk).
      const tag = store.pluginSdkTag;
      const operation = () =>
        upsertMultipleOperation(c, mapping, targets, texts, { creates: (index) => created.has(index), tag });
      let main = operation(),
        newIds = [];
      await runWrite(async () => {
        // A row that this waited for can be gone, or its alternate key can name another one.
        while (await claimRows(mapping, rowIds)) {
          classify();
          main = operation();
        }
        const previousMain = store.pluginMainOperation;
        store.pluginMainOperation = main;
        try {
          if (creates.length) newIds = createdIds(await bulkWrite(c, false, creates, { delegated: true })) ?? [];
          if (updates.length) await bulkWrite(c, true, updates, { concurrencyBehavior: 0, delegated: true });
        } finally {
          store.pluginMainOperation = previousMain;
        }
      });
      // The Web API answers 204; the SOAP service builds the message's UpsertResponse results from the outcomes.
      let next = 0;
      const upserted = targets.map((_, index) =>
        created.has(index) ? { created: true, id: newIds[next++] } : { created: false, id: rowIds[index] },
      );
      return { status: 204, upserted };
    }
    throw noResource(c);
  }

  // The UpsertMultiple main operation of a Web API request (native bulk: UpsertMultiple/30/d1, PrimaryEntityName none,
  // InputParameters Targets (the submitted records) and tag, SharedVariables IsAutoTransact, AcceptLang and tag).
  function upsertMultipleOperation(c, mapping, targets, texts, { creates, tag }) {
    const empty = '00000000-0000-0000-0000-000000000000',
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
    const options = writeOptions({ dataverseHttpReader: c.dataverseHttpReader, sqlParameter: 0 });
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

  // Targets that all name one other table are written there: the message runs for the table of its rows, not for the
  // collection of the URL.
  function bulkTable(c) {
    const { Targets: targets } = c.body ?? {};
    if (!c.dataverseHttpReader || c.portal || isElastic(c.mapping) || !Array.isArray(targets)) return c.mapping;
    const types = new Set(targets.map((target) => String(target?.['@odata.type'] ?? '').replace(/^#/, '')));
    const [type] = types;
    const logical = types.size === 1 ? /^Microsoft\.Dynamics\.CRM\.(\w+)$/.exec(type)?.[1] : null;
    if (!logical || !Object.hasOwn(store.state.mappings, logical)) return c.mapping;
    const mapping = store.resolveMapping(logical);
    return isElastic(mapping) ? c.mapping : mapping;
  }
  function standardTargets(c) {
    let targets;
    if (c.dataverseHttpReader && !c.portal) {
      for (const key of Object.keys(c.body ?? {})) {
        if (key === 'Targets') {
          targets = targetsOf(c).map((target) => bulkPrimaryKey(target, c.mapping.idColumn));
          // An update finds its row by the link as well as by the primary key.
          if (c.route.name === 'UpdateMultiple')
            targets = targets.map((target) => {
              const id = target['@odata.id'] == null ? null : guidKey(refOf(target['@odata.id']).id);
              return id && target[c.mapping.idColumn] == null ? { ...target, [c.mapping.idColumn]: id } : target;
            });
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
      refuseDeleteMultiple(store, { mapping, rows, identity: c.identity, awaitIo: true, options: updateOptions(c) }),
    );
  }

  // Both HTTP and the synchronous SDK enter the same grouped plug-in pipeline.
  // HTTP keeps its payload/lookup grammar and awaits record hooks and webhooks.
  async function standardBulk(c) {
    const update = c.route.name === 'UpdateMultiple';
    const raw = standardTargets(c);
    const result = await runWrite(() => bulkWrite(c, update, raw));
    if (update) return { status: 204 };
    const ids = createdIds(result);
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
  function bulkStamp(c, mapping, data, { update, now, created, columns }) {
    return Object.fromEntries(
      Object.entries({
        ...store.systemColumnsFor(systemColumns(c, !update, columns), mapping, data),
        ...(update ? { modifiedon: now } : { createdon: now, modifiedon: now }),
        ...created,
      }).filter(([name, value]) => !notInTarget(name, value)),
    );
  }
  // A file or image column's own route changes its stored row without a record write: the row takes the next row version,
  // modifiedon and modifiedby, as any update does. Call it inside the store transaction that changes the column.
  function touchInternal(c, logical, row) {
    const mapping = store.resolveMapping(logical);
    store.touchRow(row, row, store.systemColumnsFor(systemColumns(internalContext(c), false), mapping, {}));
    changes.note?.(mapping.logicalName, row);
  }
  // A system job's change of a stored row: it takes the next row version, while modifiedon and modifiedby stay. Call it in a
  // store transaction.
  function systemChangeInternal(logical, rows, index, values) {
    store.mutateRow(logical, rows, index, { ...values, versionnumber: nextRowVersion(store) });
    changes.note?.(logical, rows[index]);
  }
  // The PreOperation stamps of an SDK CreateMultiple/UpdateMultiple's records (native sdkSurface: as a Web API bulk
  // request's; an update's are its modification stamps only). targets: the request's SDK entities.
  function bulkStampsInternal(c, logical, targets, update) {
    const context = internalContext(c),
      mapping = store.resolveMapping(logical),
      columns = stampColumns(),
      now = store.recordStamp();
    return targets.map((target) => {
      const data = store.normalizeRecord(mapping, sdkValueToRecord(target), context.identity, fieldsOf),
        created = {};
      if (!update && !('statecode' in data) && hasStateColumns(mapping)) created.statecode = 0;
      if (!update && !('statuscode' in data) && hasStateColumns(mapping)) {
        const status = defaultStatus(mapping);
        if (status !== undefined) created.statuscode = status;
      }
      const stamp = bulkStamp(context, mapping, { ...data, ...created }, { update, now, created, columns });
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

  // The organization service looks up the rows a bulk message names together: the refusal of a missing one names every
  // missing row of that table (recorded 2026-12-31, two runs, over SOAP). The Web API's bulk messages are not recorded.
  function bulkReferenceError(c, mapping, raw, error) {
    if (!c.sdkReferences || error.details?.innerCode !== '0x80040217') return error;
    const missing = [];
    for (const row of raw)
      for (const [key, link] of Object.entries(row)) {
        if (!key.endsWith(BIND) || !link) continue;
        const nav = key.slice(0, -BIND.length);
        const { set, id } = refOf(link);
        const target = mappingForSet(set);
        if (
          lookedUpTogether(navigationOf(mapping, nav)?.from ?? nav, target) &&
          !id.includes('=') &&
          !rowOf(c, target, id)
        )
          missing.push({ target, id });
      }
    const first = missing.find(({ id }) => id === error.details.id)?.target;
    if (!first) return error;
    const ids = missing.filter(({ target }) => target.logicalName === first.logicalName).map(({ id }) => id);
    return missingReferences(first, [...new Set(ids)]);
  }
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
      derived = [],
      sent = [];
    const columns = stampColumns();
    // Whole seconds, as a single write stamps them (touchRow, createdon ??= in data.mjs).
    const now = store.recordStamp();
    const seenIds = new Set(),
      derivedStatus = new Set();
    // Every check below reads the rows as the transactions that hold them leave them.
    if (update)
      await claimRows(
        mapping,
        raw.map((target) => target[mapping.idColumn]),
      );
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
      const prepare = () => (update ? updateData(c, mapping, target, existing) : createData(c, mapping, target));
      const data = await prepare().catch((error) => {
        throw bulkReferenceError(c, mapping, raw, error);
      });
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
      if (update && Object.hasOwn(input, 'statuscode') && !Object.hasOwn(target, 'statuscode'))
        derivedStatus.add(targets.length);
      // UpdateMultiple's Targets name the key (native bulk: the UpdateMultiple and bridged Update Targets at 10/20/40).
      targets.push({
        ...recordToSdkEntity(store, mapping.logicalName, update ? { ...input, [mapping.idColumn]: id } : input),
        id: id ?? '00000000-0000-0000-0000-000000000000',
      });
      derived.push(created);
      stamps.push(bulkStamp(c, mapping, data, { update, now, created, columns }));
      sent.push(new Set([...Object.keys(input), ...Object.keys(stamps.at(-1)), mapping.idColumn]));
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
      authorize: (operation, values, previous, written) => {
        // A new row without an owner is the caller's.
        if (previous) authorize(c, mapping.logicalName, operation, mapping, previous);
        else
          principals.authorize({
            user: c.user,
            entity: mapping.logicalName,
            operation,
            mapping,
            owner: ownerOf(values),
          });
        authorizeLookups(c, mapping, written);
      },
      write: async (_update, id, data, options) => {
        const added = Object.entries(data).filter(([name]) => !sent[options.targetIndex].has(name));
        const operation = update ? 'update' : 'create';
        assertWrittenColumns(c, mapping, operation, Object.fromEntries(added), { recordId: id });
        if (!update) {
          const defaults = derived[options.targetIndex] ?? {};
          for (const [name, value] of Object.entries(defaults)) if (!Object.hasOwn(data, name)) data[name] = value;
          derivedCreateColumns.set(data, defaults);
        }
        const write = (fn) =>
          readsNatively(c) ? translateKeyViolation(mapping, data, null, fn) : withKeyViolation(mapping, data, fn);
        const row = await write(() =>
          update
            ? store.updateRecordAsync(mapping.logicalName, id, data, c.identity, updateOptions(c, options, columns))
            : store.createRecordAsync(mapping.logicalName, data, c.identity, createOptions(c, options, data, columns)),
        );
        options.postWriteEffects.push(() =>
          afterWrite(c, mapping, { operation: update ? 'update' : 'create', id: row[mapping.idColumn] }),
        );
        return row;
      },
      ...(concurrencyBehavior === undefined ? {} : { concurrencyBehavior }),
      delegated,
      derivedStatus,
      metadata: fieldsOf,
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
    // POST on the count of a set or on a column of a record (live cov-writes writes.method-post-count, method-post-property).
    const template = readsNatively(c) && c.method === 'POST' && unmappedPostTemplate(c);
    if (template)
      return new DataError(`Unmapped Request found, PathTemplate:${template}, HttpVerb:POST`, 405, 'MethodNotAllowed', {
        httpStatus: 405,
        innerCode: '0x80060888',
        allow: template === UNMAPPED_COUNT ? 'GET,OPTIONS,GET,HEAD,POST' : RECORD_ALLOW.POST,
      });
    return methodNotAllowed(c.method);
  };
  const unmappedPostTemplate = (c) => {
    if (c.route.kind === 'count') return UNMAPPED_COUNT;
    if (c.route.kind === 'property' && !navigationOf(c.mapping, c.route.segment)) return '~/entityset/key/property';
    return null;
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
    readPayload(c);
    if (c.dataverseHttpReader) checkWriteHeaders(store, c);
    // Direct intersect writes are unavailable. Association and disassociation go through the endpoint's $ref.
    if (c.mapping.intersect) {
      const operation = WEB_API_OPERATION[c.route.kind]?.[c.method];
      // A row by its key: recorded 2026-12-25 with five tables. A property or a file of a row is not recorded.
      const verb = { create: 'Create', update: 'Update', delete: 'Delete' }[operation];
      if (c.route.kind === 'entity' && operation === 'retrieve')
        throw unsupportedEntityMethod('Retrieve', c.mapping.logicalName);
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
          verbs(c, {
            POST: createRelated,
            GET: getProperty,
            PUT: putProperty,
            PATCH: putProperty,
            DELETE: deleteProperty,
          }),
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
      case 'navigationMember':
        return verbs(c, { GET: getNavigationMember });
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
    const checks = extra.refusal || extra.ownerCheck || extra.keptRow;
    if (!hooks.list('afterPreValidation').length && !extra.afterPreValidation && !checks) return undefined;
    return (entity, operation, target, previous) => {
      if (extra.refusal) throw extra.refusal;
      extra.ownerCheck?.(target);
      if (extra.keptRow) throw new KeptRow(extra.keptRow);
      extra.afterPreValidation?.(entity, operation, target, previous);
      return drive(
        writeHooks('afterPreValidation', c, store.resolveMapping(entity), {
          operation,
          data: cloneStateData(target),
          existing: previous ? cloneStateData(previous) : null,
          businessRules: extra.businessRules,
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
      : store
          .tableRows(target.logicalName, { readOnly: true })
          .find((r) => guidKey(r[target.idColumn]) === guidKey(value.id));
    authorize(c, target.logicalName, 'appendto', target, row);
  }
  // A new owner of an internal update, as a lookup or a bind (SOAP Assign), under the checks bindOne makes for a Web API one:
  // Assign on the row, and the new owner reads the table.
  function authorizeOwnerChange(c, mapping, data, existing) {
    const owner = ownerOf(data);
    if (!owner || isOwner(existing, owner.id)) return;
    authorize(c, mapping.logicalName, OWNER_CHANGE, mapping, existing);
    assertOwnerReads(c, mapping, owner, false);
  }
  // appendTo on each looked-up row, then append on the table, of { id, logical_name } lookups (system lookups excluded).
  function authorizeLookups(c, mapping, data) {
    const lookups = Object.entries(data).filter(
      ([column, value]) => !LOOKUP_SYSTEM.has(column) && isLookupValue(value),
    );
    for (const [, value] of lookups) authorizeBoundRow(c, value);
    if (lookups.length) authorize(c, mapping.logicalName, 'append', mapping);
  }
  /**
   * The lookup authorisation of a Restore Target override: assign on the table and appendTo on the owner row for an owner,
   * which a create does not ask, and for the other lookups what authorizeLookups asks. Exposed on the records API.
   */
  function authorizeLookupValues(c, mapping, data) {
    if (isLookupValue(data.ownerid)) {
      authorize(c, mapping.logicalName, OWNER_CHANGE, mapping);
      authorizeBoundRow(c, data.ownerid);
    }
    authorizeLookups(c, mapping, data);
  }
  /** Authorizes a message's binds and normalises them to /set(key). For an existing row, validate the
   * caller's Target as a PATCH before the message adds its internal columns. */
  function authorizeRowBinds(c, logical, target, existing = null) {
    const mapping = store.resolveMapping(logical);
    if (existing) assertNoDeepUpdate(mapping, target);
    const data = existing ? payload(mapping, target, true) : target;
    bindsOf(c, mapping, data, existing);
    authorizeAppend(c, mapping, boundColumns(data));
    return data;
  }
  // The stored row a write addresses, as the hooks' `existing`; the store write itself checks the caller's identity.
  const existingRow = (mapping, id, partitionId, missing = (table, key) => notFoundRecord(table.logicalName, key)) => {
    const rows = store.tableRows(mapping.logicalName, { readOnly: true });
    const row = rows[store.rowIndex(mapping, rows, id, partitionId === undefined ? {} : { partitionId })];
    if (!row) throw missing(mapping, id);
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
   * - createPayload's body rules (annotation and system-column filtering, overriddencreatedon) do not apply, and deep insert
   *   only with options.relatedRows (a local backend service), which then apply to the related rows;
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
  // Whether an internal write asks for the privileges of its lookups: one the caller has not authorized, and one of a
  // plug-in's service, whose user's roles decide. The table permissions of a portal write have decided its lookups.
  const asksLookups = (c, authorized, authorizeOwner) =>
    Boolean(c.user) && (!authorized || (authorizeOwner && !c.portal));
  // The portal's own refusal comes before the one of the visitor's mapped user, who has no Create then either (recorded
  // 2026-12-26, two runs, the portal Web API with enhanced authorization).
  function assertPortalCreate(c, mapping, data, extra) {
    if (!c.portal || !c.identity || store.createsThroughParent(extra)) return;
    if (extra.webApiCreate === true) store.webApiCreatedRows.add(data);
    store.assertCreateOffered(mapping, data, c.identity);
  }
  function authorizeCreateSteps(c, mapping, data, { authorized, authorizeOwner, relatedRows, extra }) {
    if (c.user && !authorized) deferCreateRefusal(c, mapping, data);
    if (asksLookups(c, authorized, authorizeOwner)) authorizeLookups(c, mapping, data);
    if (relatedRows) authorizeLinks(c, mapping, data, null);
    if (authorizeOwner) assertPortalCreate(c, mapping, data, extra);
    if (c.user && (!authorized || authorizeOwner)) deferCreatedRow(c, mapping, data);
  }
  function* createSteps(
    c,
    logical,
    data,
    {
      authorized = false,
      authorizeOwner = false,
      writeOptions: extra = {},
      sync = false,
      postWriteEffects,
      relatedRows = false,
      upsert = false,
    },
  ) {
    const mapping = store.resolveMapping(logical);
    if (relatedRows) data = relatedBody(mapping, data, upsert);
    authorizeCreateSteps(c, mapping, data, { authorized, authorizeOwner, relatedRows, extra });
    if (relatedRows) yield* deepPayload(c, mapping, data, (...info) => writeHooks('beforeWrite', ...info));
    derivedCreateColumns.set(data, defaultCreateState(mapping, data));
    const hookInfo = {
      operation: 'create',
      data,
      existing: null,
      sync,
      linkedKeys: (relatedRows && linkedKeys.get(data)) || assertNestedCreates(c, mapping, data),
      // The rows of a bulk message keep their errors before its steps.
      businessRules: postWriteEffects ? undefined : {},
    };
    yield* writeHooks('beforeWrite', c, mapping, hookInfo);
    if (hookInfo.keep) keptRows.set(data, hookInfo.keep);
    const write = sync ? store.createRecord : store.createRecordAsync;
    const options = createOptions(actorOf(c), { ...extra, businessRules: hookInfo.businessRules }, data);
    if (hookInfo.platformLookups?.length) options.platformLookups = hookInfo.platformLookups;
    const row = yield {
      name: 'store',
      value: keepingRow(c, mapping, data, () =>
        withKeyViolation(mapping, data, () => write.call(store, mapping.logicalName, data, c.identity ?? {}, options)),
      ),
    };
    if (hookInfo.keep) return row;
    if (postWriteEffects)
      postWriteEffects.push((options) =>
        drive(writeHooks('afterWrite', c, mapping, { operation: 'create', id: row[mapping.idColumn], sync }), options),
      );
    else yield* writeHooks('afterWrite', c, mapping, { operation: 'create', id: row[mapping.idColumn], sync });
    return row;
  }

  // The related rows in the body of a write of a local backend service (a flow's connector sends its body to the Web API):
  // the parties the platform takes from an activity, and none but those in an upsert that creates its row. The caller keeps
  // its body: preparing the related rows changes them.
  function relatedBody(mapping, data, upsert) {
    if (upsert) assertNoRelatedRows(mapping, partyReplacement(mapping, data)?.body ?? data);
    return { ...acceptedPartyBody(mapping, data) };
  }
  // A lookup value of an SDK write, { id, logical_name }, is no related row.
  function assertNoRelatedRows(mapping, data) {
    const references = ([, value]) => value && typeof value === 'object' && Object.hasOwn(value, 'logical_name');
    assertNoDeepUpdate(mapping, Object.fromEntries(Object.entries(data).filter((entry) => !references(entry))));
  }
  // The links a write of a local backend service binds, with the checks of a Web API body, which a user's roles decide.
  function authorizeLinks(c, mapping, data, existing) {
    if (!c.user || c.rolesApply === false) return;
    const columns = Object.fromEntries(
      Object.entries(data).filter(([key, value]) => key.endsWith(BIND) && (value !== null || existing)),
    );
    bindsOf(c, mapping, columns, existing);
    authorizeAppend(c, mapping, boundColumns(columns));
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
  function authorizeUpdateSteps(c, mapping, data, { existing, authorized, authorizeOwner, relatedRows }) {
    if (relatedRows) authorizeLinks(c, mapping, data, existing);
    if (c.user && !authorized) authorize(c, mapping.logicalName, 'update', mapping, existing);
    if (asksLookups(c, authorized, authorizeOwner)) authorizeLookups(c, mapping, data);
    if (c.user && (!authorized || authorizeOwner)) authorizeOwnerChange(c, mapping, data, existing);
  }
  function* updateSteps(
    c,
    logical,
    id,
    data,
    {
      authorized = false,
      authorizeOwner = false,
      writeOptions: extra = {},
      partitionId,
      sync = false,
      postWriteEffects,
      stateRules = false,
      relatedRows = false,
    },
  ) {
    const mapping = store.resolveMapping(logical);
    const replacement = relatedRows ? partyReplacement(mapping, data) : null;
    if (replacement) data = replacement.body;
    if (relatedRows) assertNoRelatedRows(mapping, data);
    const held = sync ? null : store.claimRow(logical, id);
    if (held) yield { name: 'row', value: held };
    const existing = existingRow(mapping, id, partitionId);
    authorizeUpdateSteps(c, mapping, data, { existing, authorized, authorizeOwner, relatedRows });
    delete data[mapping.idColumn];
    const businessRules = postWriteEffects ? undefined : {};
    const hookInfo = { operation: 'update', data, existing, sync, businessRules };
    yield* writeHooks('beforeWrite', c, mapping, hookInfo);
    // An SDK UpdateMultiple checks a status reason against the stored state and derives a missing one, as the Web API does.
    if (stateRules) applyStateStatus(mapping, data, existing);
    const write = sync ? store.updateRecord : store.updateRecordAsync;
    const options = updateOptions(actorOf(c), {
      ...(partitionId === undefined ? {} : { partitionId }),
      ...extra,
      businessRules,
    });
    if (hookInfo.platformLookups?.length) options.platformLookups = hookInfo.platformLookups;
    const row = yield {
      name: 'store',
      value: withKeyViolation(mapping, data, () =>
        write.call(store, mapping.logicalName, id, data, c.identity ?? {}, options),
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
    if (replacement) {
      authorizeParties(c, mapping, replacement);
      yield* replaceParties(c, mapping, existing[mapping.idColumn], replacement, sync);
    }
    return row;
  }

  /**
   * The Upsert of an elastic row that a plug-in sends: the rules of createInternal for a new row and of updateInternal for
   * an existing one, and the steps of Upsert. `id` is a primary key or a store key text. Answers { created, row }.
   */
  function elasticUpsertInternal(c, logical, id, data, options = {}) {
    const context = internalContext(c);
    const run = () => drive(elasticUpsertInternalSteps(context, logical, id, data, options), options);
    return traced(context, 'upsert', logical, id, options, () => data, run);
  }
  function* elasticUpsertInternalSteps(
    c,
    logical,
    id,
    data,
    { authorizeOwner = false, writeOptions: extra = {}, sync = false },
  ) {
    const mapping = store.resolveMapping(logical);
    const partition = data.partitionid == null ? {} : { partitionId: data.partitionid };
    const rows = store.tableRows(mapping.logicalName);
    const existing = cloneStateData(rows[store.rowIndex(mapping, rows, id, partition)] ?? null);
    if (asksLookups(c, true, authorizeOwner)) authorizeLookups(c, mapping, data);
    if (c.user && authorizeOwner) {
      if (existing) authorizeOwnerChange(c, mapping, data, existing);
      else authorizeCreatedRow(c, mapping, data);
    }
    const operation = existing ? 'update' : 'create';
    yield* writeHooks('beforeWrite', c, mapping, { operation, data, existing, sync });
    const write = sync ? store.elasticUpsertRecord : store.elasticUpsertRecordAsync;
    const given = { ...partition, ...extra };
    const options = existing ? updateOptions(actorOf(c), given) : createOptions(actorOf(c), given, data);
    const result = yield {
      name: 'store',
      value: withKeyViolation(mapping, data, () =>
        write.call(store, mapping.logicalName, id, data, c.identity ?? {}, options),
      ),
    };
    yield* writeHooks('afterWrite', c, mapping, { operation, id: result.row[mapping.idColumn], sync });
    return result;
  }

  /** Deletes one row through the Web API delete rules: delete authorization, the hooks, updateOptions (cascaded rows). */
  function removeInternal(c, logical, id, options = {}) {
    const context = internalContext(c);
    const remove = () => drive(removeSteps(context, logical, id, options), options);
    return traced(context, 'delete', logical, id, options, undefined, remove);
  }
  function* removeSteps(c, logical, id, { authorized = false, writeOptions: extra = {}, partitionId, sync = false }) {
    const mapping = store.resolveMapping(logical);
    const held = sync ? null : store.claimRow(logical, id);
    if (held) yield { name: 'row', value: held };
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
  // Every write of a one-to-many link needs the update permission on the child's lookup, from whichever side it comes
  // (recorded 2026-12-24, two runs: $ref, Associate and Disassociate). The answer never depends on the stored link.
  // A many-to-many link asks Append and Append To on both rows, from either side, also when it is removed; the callers have
  // asked one pair (recorded 2026-12-25, two runs, as a user with each right taken away alone).
  function assertPairPrivileges(c, { mapping, rel, id, relatedIds }) {
    // A web role membership that no change has stored yet has its mapping from the site tables only.
    if (!c.user || !withoutPrivileges(store.resolveMapping(rel.intersect.entity))) return;
    const target = store.resolveMapping(rel.entity);
    const row = (table, key) => (key ? store.findByKey(table, key, { readOnly: true }) : undefined);
    authorize(c, mapping.logicalName, 'append', mapping, row(mapping, id));
    for (const relatedId of relatedIds) authorize(c, target.logicalName, 'appendto', target, row(target, relatedId));
  }
  function assertLinkWrites(c, { mapping, rel, id, relatedIds }) {
    if (rel?.intersect) return assertPairPrivileges(c, { mapping, rel, id, relatedIds });
    if (!rel) return;
    const [child, column, ids] =
      rel.many === false ? [mapping.logicalName, rel.from, [id]] : [rel.entity, rel.to, relatedIds];
    for (const childId of ids)
      if (!canWriteLink(c, child, column, childId)) throw denied('update', c.user, column, child);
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
      // With write, the relationship as its caller resolved it: { mapping, rel, id, relatedIds }.
      link = null,
    },
  ) {
    let mapping = store.resolveMapping(logical);
    const operation = associate ? 'associate' : 'disassociate';
    const { partitionId, sdkResponseToken, portalRequest } = extra;
    // An SDK request's related reference has the SDK's own refusal (reference-target.mjs).
    const relatedRow = (table, relatedId) =>
      existingRow(table, relatedId, relatedPartitionId, suppliedParameters ? missingReference : undefined);
    if (!write && !sync) {
      // The row that gets the lookup of a one-to-many link; everything below reads the rows after a wait for it.
      const named = navigationOf(mapping, navigation);
      const referencing = named?.many === false ? [[logical, id]] : relatedIds.map((each) => [named?.entity, each]);
      if (named && !named.intersect) yield { name: 'store', value: store.claimRows(referencing, { readsAgain: true }) };
    }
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
      const related = relatedIds.map((relatedId) => relatedRow(target, relatedId));
      if (c.user && !authorized) {
        authorize(c, mapping.logicalName, rel.many === false ? 'append' : 'appendto', mapping, existing);
        for (const row of related)
          authorize(c, target.logicalName, rel.many === false ? 'appendto' : 'append', target, row);
      }
    }
    assertLinkWrites(c, link ?? { mapping, rel, id: rowId, relatedIds });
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
          yield {
            name: 'store',
            value: store.retrieveMultipleOperation(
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
                awaitIo: !sync,
              },
            ),
          };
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
        const related = relatedIds.map((relatedId) => relatedRow(target, relatedId));
        if (c.user && !authorized) {
          authorize(c, mapping.logicalName, rel.many === false ? 'append' : 'appendto', mapping, existing);
          for (const row of related)
            authorize(c, target.logicalName, rel.many === false ? 'appendto' : 'append', target, row);
        }
        // A step may have named another relationship or other rows.
        assertLinkWrites(c, { mapping, rel, id: rowId, relatedIds });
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
   * columns), applied to the row before the store's Retrieve plug-in steps see it. Returns the store's answer
   * (null when absent); getOptions (sdkColumns, sdkResponseToken, skipPluginRead) pass to store.get. Authorization is the
   * caller's: the SDK service checks its explicit grants first.
   */
  // A virtual table is never read from its local mirror here: handlers.virtualProviders (set by
  // dataverse-virtual-providers.mjs) answers the provider's synchronous retrieveSync or refuses with 501.
  function readInternal(c, logical, id, options = {}) {
    const context = internalContext(c);
    return traced(context, 'retrieve', logical, id, { sync: !options.awaitIo }, undefined, () =>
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
    const reader = { ...context, sdkRead: true };
    answer.entities = answer.entities.map((row) => maskFetched(reader, mapping, row, info));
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
      { single: single === true },
    );
    return row;
  }

  // The options of a direct request whose route reads no rows of its own (dataverse-route-options.mjs).
  function assertRouteOptions(c, mapping, parseExpand) {
    const { method, route, url } = c;
    const params = url.searchParams;
    const reading = method === 'GET';
    switch (route.kind) {
      case 'collection':
        if (reading && !ordersOwnOptions(c)) assertCollectionReadOptions(c, url, params);
        return;
      case 'entity':
        // A write reads the options of the row it answers.
        if (method === 'PATCH') {
          if (c.prefer.representation)
            readRowOptions({ ...c, mapping, readLookup: lookupReader(c), parseExpand }, mapping);
          else assertSelectExpandText(params);
        }
        return;
      case 'ref':
        if (method === 'POST' || method === 'PUT') assertSelectExpandText(params);
        return;
      case 'count':
      case 'navigationCount':
        if (reading) readCountOptions(c, mapping);
        return;
      case 'property':
      case 'member':
      case 'value':
        assertPropertyRouteOptions(c, mapping);
    }
  }
  // The options of a route to one property of a row: a lookup or navigation reads none of its own, a column its type's.
  function assertPropertyRouteOptions(c, mapping) {
    const { method, route, url } = c;
    const params = url.searchParams;
    const reading = method === 'GET';
    const lookup = fieldKind(readDefinition(mapping, route.segment)) === 'lookup' && !LOOKUP_VALUE.test(route.segment);
    if (lookup || navigationOf(mapping, route.segment)) {
      if (reading && namesStoredQuery(params) && route.kind !== 'value')
        checkQuery(url, { nativeSyntax: true, reading: true });
      return;
    }
    // A write checks them once the value is stored (assertWrittenOptions).
    if (!reading) return;
    if (route.kind === 'property' && url.search && isManagedProperty(readDefinition(mapping, route.segment)))
      throw invalid('query parameters not supported on complex type.', '0x80060888');
    if (columnType(mapping, route.segment) === undefined) return;
    whileReading(() => {
      assertSelectExpandText(params, propertyEdmType(mapping, route.segment));
      assertBesideStoredQuery(params);
    });
  }
  // A system value has the type of its value (live open26 lookupValue.014-.018: createdon is Edm.DateTimeOffset).
  function propertyEdmType(mapping, segment) {
    const file = fieldKind(readDefinition(mapping, segment)) === 'file';
    return `Edm.${file ? 'Binary' : (columnType(mapping, segment) ?? SYSTEM_TYPES[segment] ?? 'String')}`;
  }
  // The options of a property write are read for its answer, after the value is stored (live open42 write.*, open44 write.*).
  function assertWrittenOptions(c, segment) {
    if (c.method === 'PUT' || c.method === 'PATCH')
      whileReading(() => assertSelectExpandText(c.url.searchParams, propertyEdmType(c.mapping, segment)));
  }
  // A count is a number: no option may name a property of the rows it counts.
  function readCountOptions(c, mapping) {
    const { searchParams } = c.url;
    whileReading(() => {
      assertCountOptions(searchParams, { segment: c.route.kind === 'navigationCount' });
      if (searchParams.get('$skiptoken') && !decodeTrackedToken(searchParams.get('$skiptoken'))) pageOffset(c.url, 1);
      assertSelectExpandText(searchParams, 'Edm.Int32');
      checkQuery(c.url, { nativeSyntax: true, deferSkip: true, reading: true });
      assertOptionValues(c.url);
      assertCountFilter(c.url);
      const unknown = (_mapping, name) => {
        throw invalid(`Could not find a property named '${name}' on type 'Edm.Int32'.`, '0x80060888');
      };
      const model = {
        ...nativeModel(c),
        definition: () => undefined,
        navigation: () => null,
        hasColumn: () => false,
        navigations: () => [],
        assertColumn: unknown,
        assertMember: unknown,
      };
      const reading = { aliases: aliasesOf(searchParams), limits: ODATA_LIMITS };
      const steps = searchParams.has('$apply') ? readNativeApply(searchParams.get('$apply'), reading) : null;
      const grouped = steps && bindApply(steps, mapping, model);
      const items = searchParams.get('$orderby') ? readNativeOrder(searchParams.get('$orderby'), reading) : [];
      bindOrder(items, mapping, { ...model, grouped });
      assertNoSkip(c.url);
      assertTopAndCount(c.url);
    });
  }

  function requestContext(ctx) {
    const native = readsNatively(ctx);
    if (!native) checkQuery(ctx.url, { nativeSyntax: Boolean(ctx.dataverseHttpReader) });
    const mapping = mappingForSet(ctx.route.set);
    const parseExpand = createExpandParser('dataverse');
    if (native) assertRouteOptions(ctx, mapping, parseExpand);
    const c = {
      ...ctx,
      mapping,
      parseExpand,
      identity: ctx.portal ? ctx.identity : { ...ctx.identity, dataverseWebApi: true },
      // Binding a filter asks about every path, including every occurrence of the same column.
      // Keep the declared navigations for this read only. Inferred ones still check the caller each time.
      navigationProjections: ctx.method === 'GET' ? new Map() : undefined,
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
    return c;
  }

  const handlers = {
    payloadModel,
    projectRow: readProjection,
    createInternal,
    authorizeLookupValues,
    authorizeRowBinds,
    // The operand refusal of a column of the table, as a filter, order or aggregate operand of this caller (c.user, c.unmasked).
    operandRefusal: (c, logical, column) => operandRefusalOf(c, logical, [column]),
    bulkStampsInternal,
    touchInternal,
    systemChangeInternal,
    effectColumnsAs,
    owningColumns,
    updateInternal,
    /**
     * Refuses what a write refuses of these values of a body, whatever the stored row and the other values are. It reads no
     * row, so it does not check that the rows of an activity's parties exist.
     */
    assertValuesInternal(logical, values, { update = false } = {}) {
      const mapping = store.resolveMapping(logical);
      if (update) {
        const key = partyCollectionKey(mapping, values);
        assertNoRelatedRows(mapping, key && partyRules(mapping).partyLists ? { ...values, [key]: null } : values);
      }
      const isValue = ([name, value]) =>
        typeof value !== 'object' ||
        (Array.isArray(value) && fieldKind(store.fieldDefinition(logical, name)) === 'multichoice');
      store.coerceRecord(mapping, Object.fromEntries(Object.entries(values).filter(isValue)), writeOptions());
    },
    /** Refuses a name of a create body that is no property of the table, as the Web API refuses it. */
    assertPropertiesInternal(logical, names) {
      const mapping = store.resolveMapping(logical);
      const [unknown] = unknownNames(mapping, names);
      if (unknown !== undefined) throw unknownProperty(unknown, mapping);
    },
    /** The names of a create body that are no property of the table. */
    unknownPropertiesInternal: (logical, names) => unknownNames(store.resolveMapping(logical), names),
    elasticUpsertInternal,
    removeInternal,
    associateInternal,
    disassociateInternal,
    readInternal,
    projectInternal,
    projectFetchedInternal,
    secureInternal,
    checkCollectionOptionsInternal,
    linkedNavigationsInternal,
    /** The properties that a whole row answers, the empty ones included. */
    rowPropertiesInternal: (logical) => columnNamesOf(store.resolveMapping(logical)).names,
    // The columns a table declares as the Web API reads them (Solution schema plus system lookups): SDK reads from plug-ins
    // check their queried columns against these (local-organization-service.mjs).
    readFields: (logical) => readFieldsOf(logical),
    // Each request reads in its own row scope (data.mjs withRequestRows): rows a source hook lists stay with it.
    handle(ctx) {
      const run = async () => {
        const c = requestContext(ctx);
        const { mapping } = c;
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
            'x-ms-session-token': sessionToken(store, mapping.logicalName),
          };
        return response;
      };
      return typeof store.withRequestRows === 'function' ? store.withRequestRows(run) : run();
    },
    // Restore the previous live pipeline when this API closes.
    close: () => {
      unbindPipeline();
      changes.close();
    },
  };
  // The organization's internal write and read entries, for callers that hold only the store (the SDK bridge of a CLR
  // plug-in, the flow Dataverse connector, the portal /_api and forms).
  const unbindPipeline = bindStoreHook(store, 'recordPipeline', handlers);
  return handlers;
}
