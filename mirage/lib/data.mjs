import { assertKnownOptions } from './known-options.mjs';
import { remainingPageTop } from './dataverse-top.mjs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve, basename } from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { getEnvironmentData, setEnvironmentData } from 'node:worker_threads';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual, types as utilTypes } from 'node:util';
import { clonePrivateState, cloneStateData } from './state-clone.mjs';
import { field, scalar, ownMember, formattedAnnotation, lookupAnnotation } from './record-values.mjs';
import { coerceValue, holdsSeveral, withColumnLimits } from './record-value-coercion.mjs';
import { assertRelatedRecords } from './dataverse-payload-reader.mjs';
import { clusteredRows } from './dataverse-aggregates.mjs';
import fsSync from 'node:fs';
import { tmpdir } from 'node:os';
import { RecordPageSession, pagedRecordsOf, readRecordValues } from './record-tables.mjs';
import { recordSources } from './record-sources.mjs';
import { compactRecordGraph } from './record-compaction.mjs';
import { privateRecordEqual } from './record-clone.mjs';
import { collectRecordGarbage, waitOutSharingHold } from './record-file-lease.mjs';
import { syncDirectory } from './record-page-file.mjs';
import { encodeRecordReferences } from './record-state.mjs';
import { releaseStamps, stampMs, systemClock, systemIds } from './runtime-clock.mjs';
import { createSeedTime } from './record-date-seeds.mjs';
import { createTimeCalendar } from './time-calendar.mjs';
import { currentRequest, nextMoment } from './request-context.mjs';
import { requestWaits } from './open-requests.mjs';
import {
  nativeFormPartyRows,
  nativeFormPartyTarget,
  savedLinkUpdate,
  takeNativeFormContactAssociation,
} from './native-form-association.mjs';
import { identityOf } from './object-identity.mjs';
import { recordPresetRules } from './pack-rules.mjs';
import { nextRowVersion, stampSeededVersions, withRowVersion } from './dataverse-changes.mjs';
import { recordPresetVersion } from './preset-version.mjs';
import { permissionRules } from './permission-rules.mjs';
import { PLATFORM_TABLES, SITE_MEMBERSHIPS } from './platform-tables.mjs';
import { emptyPermissionParent, membershipMapping } from './site-tables.mjs';
import { RULE_OPERATORS } from './rule-keys.mjs';
import { ruleApplies } from './rule-switches.mjs';
import {
  builtinPresets,
  resolvePreset,
  compactBuiltinPresets,
  applyPresetSections,
  identifyPresetRows,
  presetChoices,
} from './presets.mjs';
import { assertStateVersion, emptyState, reconcilePermissionDiagnostics, STATE_VERSION } from './state-import.mjs';
export { emptyState };
import { expressionOperator, packStoreScope } from './extensions.mjs';

import { DataError } from './data-error.mjs';
import { parseEntityReference, parseKeySegment } from './entity-reference.mjs';
import {
  activeAlternateKeys,
  alternateKeyAttributes,
  alternateKeyValues,
  alternateKeyKinds,
  alternateKeyOf,
  duplicateAlternateKey,
} from './alternate-key-values.mjs';
import { currencyRow, moneyDigits, organizationCurrency } from './money-digits.mjs';
import { organizationRecord } from './organization-context.mjs';
import { platformTable } from './dataverse-implicit-relationships.mjs';
import { assertElasticRecord, isElastic, samePartition, recordKey, sessionToken } from './dataverse-elastic.mjs';
import { unpublishedRow } from './dataverse-unpublished.mjs';
import { columnOptions, editedChoices, withEditedOptions } from './column-options.mjs';
import {
  completeElasticMappings,
  customerAddressColumns,
  inheritedNavigation,
  relationshipsOf,
  standardCollectionOwner,
  standardFields,
  standardTableDef,
  webApiRelationships,
} from './dataverse-standard.mjs';
import { cascadeAction } from './relationship-cascade.mjs';
import { ownershipOf, traceDecision } from './dataverse-security.mjs';
import { countWork, trackWork, workOf } from './work-counter.mjs';
import {
  mappingsAdoptedSince,
  mappingsChangedInPlace,
  mappingsClock,
  mappingsCommitted,
  mappingsDigestedSince,
  mappingsRestoredInPlace,
} from './metadata-version.mjs';
import { StateStorage } from './state-storage.mjs';
import {
  lockCompanion,
  recoverWriterLock,
  releaseWriterLock,
  takeWriterLock,
  writerLockBusyMessage,
} from './transactional-files.mjs';
import { RowTransaction, validateRowIndex, assignRowValues } from './row-transaction.mjs';
import { withServices, withoutServices } from './service-state.mjs';
import {
  LazyBackup,
  isReadersContainer,
  StateTracker,
  detachMember,
  stateTrackingChecks,
  untracked,
  untrackedEntries,
  untrackedMember,
  untrackedValues,
} from './state-tracking.mjs';
import { differsFromFingerprint, jsonChunks, stateDigest, stateFingerprint } from './state-stream.mjs';
import {
  asksPartyRights,
  belongsToActivity,
  partyCollection,
  sentParties,
  stampActivityAddresses,
} from './dataverse-activity-parties.mjs';
import { afterStart, isStarting } from './start-writes.mjs';
import { StartupBaseline } from './startup-baseline.mjs';
import { deltaTables, durableState, journalEntries, sectionDelta, stateDelta } from './state-delta.mjs';
import { validatePersonaCatalog } from './persona-catalog.mjs';
import {
  fetchLimitsOf,
  platformValues,
  validatePlatformOverrides,
  assertAttachmentPolicy,
  stampActivityAttachment,
  stampActivityUpdate,
  stampActivityCreate,
  stampAttachmentSize,
  storeNoteName,
} from './platform-settings.mjs';
import { platformConfig, applyPlatformConfig } from './platform-config.mjs';
import { validateExperimentPresets } from './experiment-presets.mjs';
import {
  isExactNumeric,
  decimalParts,
  compareNumeric,
  sumNumeric,
  multiplyNumeric,
  parseNumericLiteral,
} from './exact-numeric.mjs';
import {
  odataToSdkQuery,
  readPagingCookie,
  sameSdkQuery,
  webApiFetchExpression,
  webApiFetchToQuery,
} from './plugin-query.mjs';
import { pluginStepBypassed } from './plugin-bypass.mjs';
import {
  anyLinksWith,
  compilePermissionFetchXml,
  grantsRight,
  belowInactiveParent,
  decidingGrants,
  filledLookup,
  isAnonymous,
  holdsNoPermissionRow,
  holdsOnlyIgnoredCustomAccess,
  liquidJoinPermissions,
  unlinkedScopeGrant,
  isListedLookupJoin,
  opensForAnonymous,
  isOuterLink,
  openViewJoins,
  DIRECT_PARENT_OF_READ,
  isParentOfRead,
  LOOKUP_READ_ANCESTOR,
  PARENT_OF_READ,
  parentRight,
  contactLookupPaths,
  opensEveryRow,
  permissionPathTables,
  repeatedPermissionJoins,
  serializePermissionFetchXml,
} from './permission-query.mjs';
import { recordedRequest } from './inactive-parent.mjs';
import { PERMISSION_OPERATIONS } from './permission-shape.mjs';
import { fetchRight, rightOperation } from './liquid-fetch-rights.mjs';
import {
  compileCustomTablePermission,
  customTablePermissionFilter,
  customTablePermissionDefinition,
} from './custom-table-permission.mjs';
import { expandLambdas, filterLambdas, lambdaTables, refusesNestedLambda } from './lambda-permissions.mjs';
import { rebindPermissionQuery } from './permission-query-mutation.mjs';
import { assertPortalAggregateOrders, inferredFetchTables, preparePortalFetchXml } from './portal-fetchxml.mjs';
import { zoneOffsetFunction } from './portal-query-time-zone.mjs';
import { providerFetchQuery, providerODataFetch, providerODataRequest } from './portal-provider-query.mjs';
import {
  compileODataPermissionQuery,
  longParentPaths,
  refuseLongPath,
  authoredScalarODataFetch,
  estimatedLinks,
  permissionGrantColumn,
  isUnrecordedConversion,
} from './odata-permission-query.mjs';
import {
  allJoins,
  appendJoins,
  expandedListXml,
  expandedRelationshipName,
  expandTree,
  hasRecordedText,
  isNested,
  isRecordedNesting,
  keyedQueries,
  listJoins,
  permissionFilters,
  relatedRowsXml,
  withoutExpansion,
} from './odata-expand-query.mjs';
import {
  emptyExpandFinding,
  emptyPathFinding,
  passesLinkLimit,
  PERMISSION_LIMIT_CODE,
  refusedPathFinding,
  reportReadLimit,
  UNCOUNTED_LIST_PATHS,
  uncountedListFinding,
} from './permission-limit.mjs';
import { assertPortalFetchXmlTransport } from './portal-fetch-transport.mjs';
import { awaitPluginIo, drivePluginIo } from './plugin-io.mjs';
import {
  executeSdkFetch,
  pluginOperationDepth,
  recordToSdkEntity,
  recordToSdkReadEntity,
  sdkQueryParameters,
} from './plugin-clr.mjs';
import { isCoveredBySecurity } from './dataverse-fls.mjs';
import { queryExpressionToFetch, fetchResultToSdkCollection } from './plugin-sdk-query.mjs';
import { sdkValueToRecord } from './local-organization-service.mjs';
import { leadsToOneTable, withOwnerNavigation } from './reference-target.mjs';
import { relationshipTables } from './relationship-tables.mjs';
import { handoffPluginResponse } from './plugin-response.mjs';
import {
  assertPluginExecutionActive,
  assertTransactionAllowed,
  executionFrames,
  pluginInvocationDepth,
  pluginInvocationSdkParent,
  stepChoices,
} from './plugin-execution-lifetime.mjs';
import { asyncCallerParent, recordRequestRootChange, workflowOperationParent } from './plugin-sdk-parent.mjs';
import { runStateMessage } from './plugin-platform-messages.mjs';
import {
  storeOperationFields,
  hasStoreOperationContext,
  outsideStoreOperations,
  storeOperationValue,
  setStoreOperationValue,
  withStoreOperationContext,
} from './store-operation-context.mjs';
import {
  assertLinkBudget,
  executeFetch,
  gridParentOf,
  parseFetchXml,
  planFetch,
  structuralIntersects,
  xmlEscapeAttribute,
} from './fetchxml-engine.mjs';
import { isStepName } from './plugin-step-names.mjs';
import { fetchColumnReads, odataColumnReads } from './query-column-reads.mjs';
import {
  columnValue,
  compileFilter,
  compileODataPredicate,
  evaluateApply,
  expressionPaths,
  outerLambdas,
  parseApply,
  parseExpand,
  parseODataExpression,
  parseOrderBy,
  parseSelect,
  sortRows,
} from './odata-query.mjs';
import {
  fieldKind,
  formattedValue,
  isLookupProperty,
  formatDotNetDate,
  primaryNameColumn,
  primaryNameValue,
  GUID_PATTERN,
  isoUtc,
  choiceOptions,
  valuesEqual,
  looksLikeDate,
  guidKey,
  foldText,
  padless,
  makeSortKey,
  compareSortKeys,
  statusReasonError,
  entitySetOwners,
} from './dataverse-values.mjs';

// The {RANDSTRING:n} segment of an autonumber value: n characters, upper-case letters and digits in turn (live cov8-operations
// 1797663719365 r8-autonumber-column rows: R-V9F7, F6T8Z0, H3Q7D1). The service's values are random; this stand-in is derived
// from the column, the sequence number and the place, so a replay is repeatable. A length over six is stored without a check
// (.invalid.row: 201) and generates that many characters (assumed).
function randomSegment(seed, length) {
  const digest = createHash('sha256').update(seed).digest();
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  return Array.from({ length: Math.max(0, length) }, (_unused, index) => {
    const byte = digest[index % digest.length];
    return index % 2 === 0 ? letters[byte % letters.length] : String(byte % 10);
  }).join('');
}
export { DataError };
export { compileFilter } from './odata-query.mjs';

// Lookups whose target the platform does not check on write (data.mjs bind coercion and validateBindings, the Web API bind
// check): an administrator registers a step impersonating a systemuser that does not exist (recorded native n6-registration,
// two captures: 204). The column keeps the unresolved id.
const UNCHECKED_LOOKUPS = { sdkmessageprocessingstep: { impersonatinguserid: 'systemuser' } };
// The platform writes an activity's parties with the activity create: no visitor permission applies to them.
const PLATFORM_PARTY_WRITER = Object.freeze({ admin: true });
// The parties that a visitor sends are written by the same navigation names as through Dataverse (partyid_contact).
const VISITOR_PARTY_WRITER = Object.freeze({ admin: true, dataverse: true });
// The rights of the recorded permission on activityparty that lets a visitor store parties.
const PARTY_PERMISSION_RIGHTS = ['read', 'create', 'update', 'append', 'appendTo'];
// activityparty.participationtypemask: Owner (9) and Regarding (8).
const ACTIVITY_OWNER_PARTY = 9,
  ACTIVITY_REGARDING_PARTY = 8;
export const uncheckedLookup = (table, column, target) => UNCHECKED_LOOKUPS[table]?.[column] === target;
const clone = cloneStateData;
// A table or mapping of the state: handed out to the running transaction, or only read (state-tracking.mjs).
const memberOf = (container, name, readOnly) => (readOnly ? untrackedMember(container, name) : container[name]);
/**
 * The state a journaled transaction began on, once it was promoted (DataStore#promoteRowTransaction) while the store
 * tracked its state: the lazy backup opened at the promotion, with the journal undone on it. Every table the journal
 * wrote was handed out before the promotion (a row operation hands its table out), so that backup holds its own copy
 * of it and the undo never reaches a table shared with the live state.
 */
class PromotedBackup {
  constructor(backup, transaction, whole) {
    this.backup = backup;
    this.transaction = transaction;
    this.whole = whole; // stateTrackingChecks: the whole-copy result this backup must equal
  }
  // Undoes the journal on a state of the backup: the tables the journal wrote become private copies first.
  #undone(state) {
    for (const table of new Set(this.transaction.entries.map((entry) => entry.table)))
      if (own(state.tables, table)) detachMember(state.tables, table, clonePrivateState);
    return this.transaction.rollback(state);
  }
  restore() {
    const state = this.transaction.rollback(this.backup.restore());
    if (this.whole && !privateRecordEqual(state, this.whole))
      throw new Error('State tracking: a promoted backup differs from the whole copy');
    return state;
  }
  view() {
    return this.#undone(this.backup.view());
  }
  readersState() {
    return this.#undone(this.backup.readersState());
  }
  equals(state) {
    return privateRecordEqual(state, this.restore());
  }
}
// A rollback backup is a whole copy of the state, or a lazy one (state-tracking.mjs) that copied only what the
// transaction reached.
// A row deep-inserted into a collection belongs to the row it is inserted under: a bind of its own on that lookup is ignored
// (live cov-writes writes.deep-insert-nested-bind).
function withoutParentBind(relationships, value, column) {
  const navigations = Object.keys(relationships).filter(
    (name) => relationships[name]?.many === false && relationships[name].from === column,
  );
  const binds = new Set([column, ...navigations].map((name) => name + '@odata.bind'));
  return Object.fromEntries(Object.entries(value).filter(([key]) => !binds.has(key)));
}
// Everything that started while a transaction ran keeps its frame for as long as it lives: the timer of a waiting flow
// run, a worker, a socket. The frame lets go of the state here, so none of them keeps a version of the tables in memory.
const closeFrame = (frame) => {
  frame.closed = true;
  frame.working = frame.base = frame.tracker = frame.callbacks = frame.detach = frame.isolate = frame.adopt = null;
};
// The sequence of the last logged metadata write (state.dataverse.metadataLog), which the metadata version is kept for.
const lastMetadataSeq = (state) => untrackedMember(state.dataverse, 'metadataLog')?.at(-1)?.seq ?? 0;
const lazyBackup = (backup) => backup instanceof LazyBackup || backup instanceof PromotedBackup;
// Closes the lazy backup a replaced rollback point held (a promoted one closes the backup it wraps); a whole copy has nothing to close.
const closeBackup = (backup) => {
  const lazy = backup instanceof PromotedBackup ? backup.backup : backup;
  if (lazy instanceof LazyBackup) lazy.close();
};
const restoreOf = (backup) => (lazyBackup(backup) ? backup.restore() : clonePrivateState(backup));
// The fingerprint of a plain JSON file whose restored state was changed before any stage: one no state has.
const NO_FINGERPRINT = Object.freeze({ digest: '', length: -1 });
// As restoreOf, for a caller that never changes a whole copy.
const restoredBase = (backup) => (lazyBackup(backup) ? backup.restore() : backup);
const backupView = (backup) => (lazyBackup(backup) ? backup.view() : backup);
const unchangedSince = (state, backup) =>
  lazyBackup(backup) ? backup.equals(state) : privateRecordEqual(state, backup);
// Per async context, the transaction frame of each DataStore (see DataStore#transact).
const transactionFrames = new AsyncLocalStorage();
// The transaction frame that plain transact calls of this async context join (DataStore#joinTransaction).
const joinedFrames = new AsyncLocalStorage();
const portalRowSources = new AsyncLocalStorage();
// Rows one organization request reads for a table a platform service answers per read (store.requestRowTables;
// sharepoint-document-table.mjs): request-local, never stored, never seen by another request.
const requestRowSources = new AsyncLocalStorage();
// One offset function per observed portal query zone (lib/portal-query-time-zone.mjs); its quarter-hour cache is shared.
const portalZones = new Map();
// The comparable key of a provider row id (data.mjs providerOrder).
const providerRowKey = (value) => guidKey(scalar(value)) ?? String(scalar(value) ?? '').toLowerCase();
const lookupColumn = (name) => /^_(.+)_value$/.exec(name)?.[1] ?? name;

// Dataverse has no composite indexes or ordering on lookup columns for elastic tables. A composite OData
// order answered this error on 2026-12-27. The code and text for a lookup or FetchXML order are modelled.
function assertElasticOrder(store, mapping, columns, options) {
  if (!columns.length) return;
  const first = lookupColumn(columns[0]);
  const definition =
    store.fieldDefinition(mapping.logicalName, first, options.columnMetadata ?? options.metadata) ??
    standardFields(mapping.logicalName)[first];
  if (columns.length > 1 || isLookupProperty(mapping, first, definition))
    throw new DataError(
      'The order by query does not have a corresponding composite index that it can be served from.',
      400,
      'InvalidRequest',
      { innerCode: '0x80048d0b' },
    );
}

function assertElasticFetch(store, mapping, plan, options) {
  if (plan.links.length)
    throw new DataError('Link entities are not supported', 400, 'InvalidRequest', { innerCode: '0x80048d0b' });
  const aliases = new Map();
  const orders = [];
  for (const { name, attrs } of plan.root.children) {
    if (name === 'attribute' && attrs.alias) aliases.set(attrs.alias, attrs.name);
    if (name === 'order') orders.push(attrs);
  }
  const columns = orders.map(({ attribute, alias }) => attribute ?? aliases.get(alias));
  assertElasticOrder(store, mapping, columns, options);
}

// Whether a negated text function takes the rows without a value: in every read of the Dataverse dialect and every portal
// request (recorded 2026-12-22, two runs, for the Dataverse and the portal Web API). The extended dialect keeps them unknown.
const negatedTextMatchesNull = (options) => options.portalRequest === true || options.dialect === 'dataverse';
// A filter followed only by groupby or aggregate steps that aggregate (dec17-portal spare-more apply-groupby-aggregate
// and apply-aggregate-sum, runs a and b); a filter before a plain groupby is not recorded.
function filteredAggregate(steps) {
  const rest = steps.slice(1);
  return (
    steps.length > 1 &&
    steps[0].kind === 'filter' &&
    rest.every((step) => ['groupby', 'aggregate'].includes(step.kind)) &&
    rest.some((step) => step.kind === 'aggregate' || step.aggregates?.length)
  );
}
// The portal answers filter(...) followed by groupby or aggregate steps with one empty object per matching row and no
// aggregate (hosted session F1 follow-up (2) 2026-11-27, runs a and b, nav-followup-nested
// control:apply-lookup-filter-count and control:apply-collection-any-count: value [{}, {}]; its FetchXML asks for
// aggregate="true" with no aggregate attribute; dec17-portal spare-more apply-groupby-aggregate and
// apply-aggregate-sum, runs a and b: a column filter then groupby/$count or sum and max answered the same). Null for
// any other $apply.
function portalApplyAnswer(steps, rows, applyContext, options) {
  if (options.portalRequest === true && navigationGroupby(steps)) return navigationGroups(steps, rows, applyContext);
  if (options.portalRequest === true && filteredAggregate(steps))
    return { value: evaluateApply([steps[0]], rows, applyContext).rows.map(() => ({})), rowsOnly: true };
  if (options.portalRequest === true && !options.dataSummary && rowsOnlyApply(steps)) {
    const matched = steps[0].kind === 'filter' ? evaluateApply([steps[0]], rows, applyContext).rows : rows;
    return { value: matched.map(() => ({})), rowsOnly: true };
  }
  return null;
}
// A filter then a groupby whose every property is a path through a navigation (dec17-portal
// r9-spare-listed-ab-1797673201428 apply-groupby-navigation-path before and restored).
function navigationGroupby(steps) {
  const [filter, group, ...rest] = steps;
  return (
    filter?.kind === 'filter' &&
    group?.kind === 'groupby' &&
    rest.length === 0 &&
    group.properties?.length > 0 &&
    group.properties.every((path) => path.length > 1)
  );
}
// The portal answers it with the groups of the filtered rows that have the related row, each named
// <related table>_<column> with its AttributeName annotation, and no aggregate value: before, no filtered item was linked
// and the answer was []; restored, two of three were linked to one probe and the answer was one group without $count.
function navigationGroups([filter, group], rows, applyContext) {
  const linked = evaluateApply([filter], rows, applyContext).rows.filter((row) =>
    group.properties.every((path) => applyContext.joins(row, path)),
  );
  const keys = group.properties.map((path) => [
    path,
    `${applyContext.targetLogicalName(path.slice(0, -1))}_${path.at(-1)}`,
  ]);
  const groups = new Map();
  for (const row of linked) {
    const values = keys.map(([path]) => scalar(applyContext.pathValue(row, path)) ?? null);
    const id = JSON.stringify(values);
    if (!groups.has(id))
      groups.set(
        id,
        Object.fromEntries(
          keys.flatMap(([path, key], index) => [
            [`${key}@OData.Community.Display.V1.AttributeName`, path.at(-1)],
            [key, values[index]],
          ]),
        ),
      );
  }
  return { value: [...groups.values()], rowsOnly: true };
}
// Every $apply of groupby or aggregate steps, after an optional filter, answers one empty
// object per matching row (dec17-portal spare-more3-a-1797646605273 and spare-more3-b-1797646665599 apply-plain-groupby
// filtered and unfiltered and apply-aggregate-without-filter; r2-probe-window-ab-1797640660728 filter then plain groupby).
function rowsOnlyApply(steps) {
  const rest = steps[0]?.kind === 'filter' ? steps.slice(1) : steps;
  return rest.length > 0 && rest.every((step) => ['groupby', 'aggregate'].includes(step.kind));
}
/**
 * Whether $apply groups by the row key, filters by the primary name and reads no other column: the index of the name then
 * answers the query, by name and key (live open36 group.2, .3 and fetch.key).
 */
function readsNameIndex(steps, mapping) {
  const group = steps.find((step) => step.kind === 'groupby');
  const filter = steps.find((step) => step.kind === 'filter');
  const own = (path) => path.length === 1 && [mapping.idColumn, mapping.nameColumn].includes(path[0]);
  return Boolean(
    filter &&
    group?.properties?.some((path) => path[0] === mapping.idColumn) &&
    expressionPaths(filter.ast).some((path) => path[0] === mapping.nameColumn) &&
    [
      ...expressionPaths(filter.ast),
      ...group.properties,
      ...(group.aggregates ?? []).flatMap(({ path }) => (path ? [path] : [])),
    ].every(own),
  );
}
const portalZoneOffset = (zone) => {
  if (!portalZones.has(zone)) portalZones.set(zone, zoneOffsetFunction(zone));
  return portalZones.get(zone);
};
// The frame a new one of `store` opens in. Closed frames of the same store are left out: the new one hides them, and a
// timer that arms the next one inside its own transaction would otherwise add one ancestor each time.
const enclosingFrame = (store) => {
  let frame = transactionFrames.getStore();
  while (frame?.closed && frame.store === store) frame = frame.parent;
  return frame;
};
const transactionFrameOf = (store, { closed = false } = {}) => {
  for (let frame = transactionFrames.getStore(); frame; frame = frame.parent)
    if (frame.store === store && (closed || !frame.closed)) return frame;
  // A read step can open its lane in a CLR RPC after the enclosing operation has already suspended.
  // AsyncLocalStorage.enterWith affects the RPC's descendants only. Its awaiting caller still owns the
  // same operation context and must keep reading the SDK write from that lane until the read finishes.
  const lane = store.isolatedCount && storeOperationValue(store, 'pluginReadLane');
  return lane && !lane.closed ? lane.frame : null;
};
// The row changes a read lane's SDK writes left (DataStore#openReadLane): per table, rows created, columns changed or
// removed, and rows deleted, keyed by the table's primary key.
function laneChanges(base, next) {
  const changes = [];
  for (const table of new Set([...Object.keys(base.tables ?? {}), ...Object.keys(next.tables ?? {})]))
    collectLaneTableChanges(base, next, table, changes);
  return changes;
}

function collectLaneTableChanges(base, next, table, changes) {
  const before = base.tables?.[table] ?? [],
    after = next.tables?.[table] ?? [];
  if (before === after) return;
  const mapping = next.mappings?.[table] ?? base.mappings?.[table],
    idColumn = mapping?.idColumn ?? `${table}id`,
    elastic = isElastic(mapping),
    // An elastic row is its id within its (case-sensitive) partition.
    keyOf = (row) => {
      const id = String(row?.[idColumn] ?? '').toLowerCase();
      return elastic ? JSON.stringify([id, row?.partitionid ?? null]) : id;
    },
    old = new Map([...before].map((row) => [keyOf(row), row])),
    seen = new Set();
  for (const row of after) {
    const key = keyOf(row),
      previous = old.get(key);
    seen.add(key);
    collectLaneRowChange({ table, keyOf, key }, row, previous, changes);
  }
  for (const key of old.keys()) if (!seen.has(key)) changes.push({ table, keyOf, key, remove: true });
}

function collectLaneRowChange(address, row, previous, changes) {
  if (!previous) {
    changes.push({ ...address, create: cloneStateData(row) });
    return;
  }
  if (isDeepStrictEqual({ ...previous }, { ...row })) return;
  const set = {};
  for (const [column, value] of Object.entries(row))
    if (!isDeepStrictEqual(previous[column], value)) set[column] = cloneStateData(value);
  const unset = Object.keys(previous).filter((column) => !Object.hasOwn(row, column));
  changes.push({ ...address, set, unset });
}
// A read lane or a waiting plug-in can have allocated the same versions as a concurrent writer. Move its
// allocated range as a unit so repeated edits and the event images retain the SDK calls' original order.
function rebaseVersions(state, base, pending) {
  const start = base.rowVersion ?? 0;
  const end = pending?.rowVersion;
  if (!Number.isFinite(end)) return;
  const current = state.rowVersion ?? 0;
  if (current <= start || end <= start) {
    state.rowVersion = Math.max(current, end);
    return;
  }
  const count = end - start;
  nextRowVersion({ state }, current + (count - 1));
  const shifted = new WeakSet();
  return (image) => {
    const version = image?.versionnumber;
    if (!Number.isSafeInteger(version) || version <= start || version > end || shifted.has(image)) return;
    shifted.add(image);
    image.versionnumber = current + (version - start);
  };
}

// An event can hold the pending row itself. Copy its fields to the merged state before shifting that image.
function rebaseEventVersions(shift, events) {
  if (!shift) return;
  for (const event of events) {
    shift(event.previous);
    shift(event.row);
  }
}

// Applies a read lane's row changes onto the store's current state, inside the lane's own commit transaction.
function applyLaneChanges(store, changes, shift) {
  const state = store.state;
  for (const change of changes) {
    shift?.(change.create ?? change.set);
    state.tables[change.table] ??= [];
    applyLaneChange(store, change, state.tables[change.table]);
  }
  store.rowIndexes = null;
}

// The files a lane's SDK calls put on their rows or released: a row holds only its file's id, the content is kept beside
// the tables.
function applyLaneFiles(state, base, committed) {
  const before = base.dataverse?.files ?? {},
    after = committed.dataverse?.files ?? {};
  for (const id of Object.keys(before)) if (!Object.hasOwn(after, id)) delete state.dataverse?.files?.[id];
  for (const [id, entry] of Object.entries(after)) {
    if (Object.hasOwn(before, id)) continue;
    state.dataverse ??= {};
    state.dataverse.files ??= {};
    state.dataverse.files[id] = cloneStateData(entry);
  }
}

function applyLaneChange(store, change, rows) {
  const index = rows.findIndex((row) => change.keyOf(row) === change.key);
  if (change.create) {
    if (index < 0) store.insertRow(change.table, rows, change.create);
    else {
      for (const column of Object.keys(rows[index])) delete rows[index][column];
      Object.assign(rows[index], change.create);
    }
    return;
  }
  if (change.remove) {
    if (index >= 0) store.removeRow(change.table, rows, index);
    return;
  }
  const row = rows[index];
  if (!row) return;
  Object.assign(row, change.set);
  for (const column of change.unset) delete row[column];
}
const NAMED_TABLES = 5;
/** A whole-state replacement was prepared from a state that has changed since, in `tables` where they are known. */
function replacementConflict(tables = []) {
  const names = tables.slice(0, NAMED_TABLES).join(', ');
  const of = names && ` of ${names}`;
  const more = tables.length > NAMED_TABLES ? ` and ${tables.length - NAMED_TABLES} more` : '';
  return new DataError(
    `Records${of}${more} changed while this change was prepared; nothing was applied. Repeat the action to use the current records.`,
    409,
    'StateConflict',
  );
}
// A CLR callback's Web API request is an independent transaction. Merge only the waiting writer's delta
// onto the latest committed state. Two writers touching the same row (or the same non-table section)
// conflict; a rollback must never undo a successful callback, even when the CLR sandbox timed out.
const callbackQueue = Symbol('callbackQueue');
// The external request that runs beside a waiting CLR step (runPluginCallback): every transaction it opens uses that
// step's callback queue.
const callbackRequests = new AsyncLocalStorage();
// The message that runs, of DataStore#startAgainAfterWait: a part of a request that can begin again after a wait for a row.
const messages = new AsyncLocalStorage();
const openMessage = (store) => {
  let message = messages.getStore();
  while (message && (message.closed || message.store !== store)) message = message.outer;
  return message ?? null;
};
// `did`: 'wrote' (rows of the running transaction) or 'acted' (something that cannot be taken back: a commit, a plug-in step).
const noteInMessage = (did) => {
  for (let message = messages.getStore(); message; message = message.outer) message[did] = true;
};
function callbackConflict() {
  throw new DataError(
    'A concurrent Web API request changed data in use by the waiting plug-in or flow run.',
    409,
    'StateConflict',
  );
}

// How long an update or delete waits for a row that another transaction holds: requests to the database usually time out
// at 120 seconds (Microsoft Learn, "Scalable Customization Design in Dataverse", SQL timeouts).
const ROW_WAIT_MS = 120_000;
// The error of a database request that waited too long (Microsoft Learn, "Troubleshoot Dataverse bulk operation errors" and
// "Troubleshoot Dataverse plug-ins", which names blocking by another transaction as its most common cause).
const rowWaitExpired = () =>
  new DataError(
    ' Sql error: SQL timeout expired. CRM ErrorCode: -2147204783 Sql ErrorCode: -2146232060 Sql Number: -2',
    500,
    'RowWaitExpired',
    { innerCode: '0x80044151', httpStatus: 500 },
  );
const conflictAfterWait = () =>
  new DataError(
    'A concurrent request changed a row that this message had read before it waited for that row.',
    409,
    'StateConflict',
  );
// Ends one attempt of a message (DataStore#startAgainAfterWait); nobody outside it receives this error.
const startsAgain = () => new DataError('The message starts again after its wait for a row.', 503, 'StartsAgain');
const storedRow = (state, { logicalName, idColumn }, id) => {
  const wanted = String(scalar(id) ?? '').toLowerCase();
  for (const row of untracked(state).tables?.[logicalName] ?? [])
    if (String(scalar(row[idColumn]) ?? '').toLowerCase() === wanted) return row;
  return null;
};

// The transaction with a waiting step that `frame` runs beside, or one that this one runs beside, that has begun to write
// the row `key`. Waiting goes outwards only: such a transaction never waits for one that runs beside it, so no two wait
// for each other. Nor does a request that `outer` can have asked for wait, for it or for one that it runs beside: that one
// ends after it.
function rowHolder(frame, key, caller) {
  for (let outer = frame.queue?.holder; outer && !outer.closed; outer = outer.queue?.holder) {
    if (canHaveAsked(outer, caller)) return null;
    if (outer.rows?.has(key) || hasChanged(outer, key)) return outer;
  }
  return null;
}
// Whether `frame` changed or removed the row `key`, also where its code edited the row itself and never named it (claimRow).
function hasChanged({ base, working }, key) {
  if (!base || !working) return false;
  const [table, id] = [key.slice(0, key.indexOf('/')), key.slice(key.indexOf('/') + 1)],
    [before, after] = [base, working].map((state) => untracked(state));
  if (before.tables?.[table] === after.tables?.[table]) return false;
  const mapping = { logicalName: table, idColumn: after.mappings?.[table]?.idColumn ?? `${table}id` };
  const row = storedRow(before, mapping, id);
  return row !== null && !privateRecordEqual(row, storedRow(after, mapping, id));
}
// Whether the request `caller` can be made for the transaction `holder`, by what its step waits for. A request with the
// correlation id of the wait is. A service can call back without it, so while one is asked any request can be its own,
// except one that began before and one of a page in a browser.
function canHaveAsked(holder, { correlationId, fromPage, began }) {
  if (fromPage) return false;
  for (const wait of holder.waits ?? [])
    if (began > wait.began && (wait.service || (correlationId && wait.correlationId === correlationId))) return true;
  return false;
}

// The rows of a merged table, private to the merge; the row objects stay the ones of the committed state until replaced.
function mergedRows({ merged, owned }, table) {
  if (!owned.has(table)) {
    owned.add(table);
    const rows = merged.tables[table];
    if (!rows) merged.tables[table] = [];
    else merged.tables[table] = pagedRecordsOf(rows) ? clonePrivateState(rows) : rows.slice();
  }
  return merged.tables[table];
}

function rebasePluginRow(store, merge, { table, key, keyOf, remove }) {
  const { base, pending, merged } = merge,
    matches = (row) => keyOf(row) === key,
    rows = mergedRows(merge, table),
    index = rows.findIndex(matches);
  if (!key || !privateRecordEqual(base.tables[table]?.find(matches), rows[index])) callbackConflict();
  if (remove) {
    rows.splice(index, 1);
    store.rowIndexes?.delete(rows);
    return;
  }
  const row = clonePrivateState(pending.tables[table].find(matches));
  merge.shift?.(row);
  const mapping = merged.mappings[table];
  if (mapping?.alternateKeys?.length) store.assertAlternateKeys(mapping, row, rows, index);
  if (index < 0) rows.push(row);
  else rows[index] = row;
  store.rowIndexes?.delete(rows);
}

const isPlainMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/**
 * One section of the state after both sides changed it. The entries of its maps (a stored file, the details of an audit
 * row, a flow run) are apart from each other as rows are; one entry changed on both sides is a conflict. An autonumber
 * counter goes on from the higher side: the two sides never took the same number (DataStore#applyAutoNumbers).
 */
function mergedSection(states, name, depth = 0) {
  const [base, pending, committed] = states;
  if (privateRecordEqual(base, pending)) return committed;
  if (privateRecordEqual(base, committed)) return pending;
  if (name.startsWith('settings.autoNumberSequences.')) return Math.max(Number(pending ?? 0), Number(committed ?? 0));
  // Two creates may initialize the same empty file map. Identical settings edits can instead be two
  // allocations of the same sequence number, so never coalesce settings.
  if (!name.startsWith('settings') && privateRecordEqual(pending, committed)) return committed;
  if (depth === 2 || !isPlainMap(pending) || !isPlainMap(committed) || !(base == null || isPlainMap(base)))
    callbackConflict();
  const merged = new Map(Object.entries(committed));
  for (const key of new Set([...Object.keys(base ?? {}), ...Object.keys(pending)])) {
    const entry = [base, pending, committed].map((state) => ownMember(state, key)),
      value = mergedSection(entry, `${name}.${key}`, depth + 1);
    if (value === undefined) merged.delete(key);
    else merged.set(key, value);
  }
  return Object.fromEntries(merged);
}

/**
 * The committed state with the waiting transaction's own changes. It shares what neither side changed (and the side that
 * did) with `committed` and `pending`: only a fork of it (StateTracker.fork) or a copy may be changed.
 */
function rebaseAfterCallbacks(store, events, ...states) {
  const [base, pending, committed] = states.map((state) => untracked(state)),
    merged = { ...committed, tables: { ...committed.tables } };
  for (const section of new Set([...Object.keys(base), ...Object.keys(pending)])) {
    if (section === 'tables' || section === 'rowVersion') continue;
    const value = mergedSection([base[section], pending[section], committed[section]], section);
    if (value === undefined) delete merged[section];
    else merged[section] = value;
  }
  const shift = rebaseVersions(merged, base, pending);
  const merge = { base, pending, merged, shift, owned: new Set() };
  for (const change of laneChanges(base, pending)) rebasePluginRow(store, merge, change);
  rebaseEventVersions(shift, events);
  return merged;
}
// Why the any or all of a portal $filter can depend on rows that the visitor may not read (PERMISSION_LAMBDA_UNCHECKED).
const LAMBDA_ON_OTHER_ROWS = 'The portal checks the table permission and the condition on separate rows',
  LAMBDA_WITHOUT_PERMISSION = 'Inside $expand the portal does not check the table permission';
// Tracing (trace-store.mjs): a read inside one of these spans is already covered and opens no store span of its own.
const COVERED_READS = new Set(['dataverse', 'store', 'read', 'bulk']);
const READ_LABEL = { retrieve: 'Retrieve', retrievemultiple: 'RetrieveMultiple', fetchxml: 'FetchXml' };
const FETCH_ENTITY = /<entity\s+name\s*=\s*["']([^"']{1,128})["']/;
const rowCountOf = (value) => {
  if (Array.isArray(value?.value)) return value.value.length;
  if (Array.isArray(value?.entities)) return value.entities.length;
  return value == null ? 0 : 1;
};
const own = (obj, key) => Object.hasOwn(obj, key);
/** An elastic row that an upsert replaces keeps its owner unless the payload names one (recorded 2026-12-22, two runs). */
function keepOwner(row, previous) {
  if (!previous || own(row, 'ownerid')) return;
  for (const name of ['ownerid', 'owninguser', 'owningteam', 'owningbusinessunit'])
    if (own(previous, name)) row[name] = clone(previous[name]);
}
const pluginValueAbsent = (value) => value == null || value === '';
// A lookup a platform step stamped (the default transaction currency) is no portal visitor's association: the binding
// checks leave it out on update as on create (dec17-portal r7-spare-config-ab-1797662242300
// negative-money-formatted-value:patch listed.a and listed.b: a money value patched without Append on transactioncurrency
// answered 204).
function withoutPlatformLookups(input, options, identity) {
  if (identity?.dataverse || !options?.platformLookups?.length) return input;
  const rest = { ...input };
  for (const name of options.platformLookups) delete rest[name];
  return rest;
}
// Row columns a write's Target never shows: the row version, and empty on-behalf/team ownership lookups
// (native Create Targets carry an empty modifiedonbehalfby, never an empty createdonbehalfby or owningteam).
export const notInTarget = (name, value) =>
  name === 'versionnumber' || (value == null && (name === 'createdonbehalfby' || name === 'owningteam'));
// Update stamps the platform adds to the Target after PreValidation (native PreOperation/PostOperation Update).
const UPDATE_TARGET_STAMPS = ['modifiedon', 'modifiedby', 'modifiedonbehalfby'];
// Web API Update: a string column written null or '' reaches the Target as ''; Create keeps null (nullSemantics).
// A portal /_api write reaches the organization as an SDK Entity: a column sent as '' stays '' in the Target, null stays
// null. The row stores null either way.
function blankTextColumns(store, mapping, input, options, operation) {
  const webApi = options.dataverseWebApi === true;
  if (!webApi && options.portalRequest !== true) return [];
  return Object.keys(input).filter(
    (name) =>
      (input[name] === '' || (webApi && operation === 'update' && input[name] === null)) &&
      fieldKind(store.fieldDefinition(mapping.logicalName, name, options.metadata)) === 'string',
  );
}
/**
 * Whether the row on the other side of `reference` outlasts the solution row that is deleted. An unmanaged solution leaves its
 * components (Learn "Create a solution"): only its list of them and its patches go.
 */
const outlastsSolution = (mapping, row, { entity, column }) =>
  mapping.logicalName === 'solution' &&
  row.ismanaged !== true &&
  column === 'solutionid' &&
  entity !== 'solutioncomponent';
const ACTIVITY_VIEW = 'activitypointer';
// The lookups that every table carries: a write binds them by the name of their column.
const SYSTEM_BIND_NAVIGATIONS = new Set([
  'ownerid',
  'owninguser',
  'owningteam',
  'owningbusinessunit',
  'createdby',
  'modifiedby',
  'createdonbehalfby',
  'modifiedonbehalfby',
  'transactioncurrencyid',
]);
// A table derived from activitypointer, whose rows are activities.
const platformActivity = (mapping) =>
  mapping.logicalName !== ACTIVITY_VIEW && standardTableDef(mapping.logicalName)?.isActivity === true;
// A note written with a body is a document (recorded portal run demo-a, notes-read-documentbody); a body the storage
// routing moved to its provider leaves the key in its place. A note created without one has size 0 (live cov5-writes
// writes.r5-annotation-download-no-document.setup.read).
// The note names its object's table, and a body written by an update without a type is application/octet-stream (live
// cov6-writes writes.r6-note-update-and-nav-create: a note created through the navigation, then given a body by PATCH).
// An update that empties the body (null or '') leaves no document of size 0, its file name and type kept (live
// cov12-writes/1797712228306 writes.r12-note-attachment-removed-by-patch, .documentbody and .empty-body).
const markDocument = (row, written, created = false) => {
  if (written.documentbody || written.__blobkey) {
    row.isdocument = true;
    if (!created) row.mimetype ??= 'application/octet-stream';
  } else if (created) row.filesize ??= 0;
  else if (Object.hasOwn(written, 'documentbody') && row.__blobkey == null) {
    row.isdocument = false;
    row.filesize = 0;
  }
  const object = row.objectid?.logical_name;
  if (typeof object === 'string' && object) row.objecttypecode = object;
};

function assertPortalUpdateStatus(store, m, previous, changes, options) {
  if (!options.portalRequest || !options.odataErrorDetails || !Number.isInteger(changes.statuscode)) return;
  if (own(changes, 'statecode') && !Number.isInteger(changes.statecode)) return;
  const message = statusReasonError(
    m,
    {
      [m.idColumn]: previous[m.idColumn],
      statecode: changes.statecode ?? previous.statecode,
      statuscode: changes.statuscode,
    },
    store.fieldDefinition(m.logicalName, 'statecode', options.metadata),
    store.fieldDefinition(m.logicalName, 'statuscode', options.metadata),
  );
  if (message) throw new DataError(message, 400, 'InvalidStateCodeStatusCode', { innerCode: '0x80048408' });
}
function committedPluginParent(store, mapping, operation, target, row, options) {
  const tag = store.pluginSdkTag,
    values = {
      ...(tag === undefined ? {} : { tag }),
      // A main operation's own Update (Assign, SetState, Merge: omitConcurrencyBehavior) has none, also for its jobs
      // (native sdkMessages, soapMessages, mergeAccount).
      ...(operation === 'update' && !options.omitConcurrencyBehavior
        ? { ConcurrencyBehavior: { $type: 'ConcurrencyBehavior', value: options.pluginConcurrencyBehavior ?? 0 } }
        : {}),
      ...(operation === 'create' && options.sdkFromSandbox === true ? { FromSandbox: true } : {}),
    };
  return {
    primaryId: row[mapping.idColumn],
    // Preserve the pre-PostOperation baseline without imposing the SDK codec
    // on ordinary writes. Only an admitted asynchronous observer needs it.
    target: { ...clone(target), [mapping.idColumn]: row[mapping.idColumn] },
    inputParameters: { $type: 'ParameterCollection', values },
    sharedVariables: { $type: 'ParameterCollection', values: tag === undefined ? {} : { tag } },
    childSharedVariables: {
      $type: 'ParameterCollection',
      values: {
        // The native SharedVariables order: IsAutoTransact, AcceptLang, tag, DefaultsAddedFlag.
        IsAutoTransact: true,
        AcceptLang: options.pluginAcceptLanguage ?? '',
        ...(tag === undefined ? {} : { tag }),
        ...(operation === 'create' ? { DefaultsAddedFlag: true } : {}),
      },
    },
  };
}

// Native corpus (pipelineEffects): an asynchronous step sees the operation as it stood when PostOperation began.
// Target edits, OutputParameters and SharedVariables written by synchronous PostOperation steps do not reach it, so
// the queued event keeps the pre-PostOperation parameters and the async run populates the system outputs itself.
function prePostOperationFrame(frame) {
  return {
    inputParameters: clone(frame?.inputParameters),
    outputParameters: clone(frame?.outputParameters),
    sharedVariables: clone(frame?.sharedVariables),
  };
}
const queuedFrame = (frame, before, asyncSourceParent) => ({
  ...frame,
  ...before,
  systemOutputsPopulated: false,
  asyncSourceParent,
});

/** `invalidName` marks the error for a caller that shows it in another place (previewQuery in liquid.mjs). */
const invalidName = (name, ...details) =>
  Object.assign(new DataError(`Invalid entity or field name: ${name}`, 400, 'InvalidRequest', ...details), {
    invalidName: true,
  });
const safeName = (name) => {
  if (!/^[\w.-]+$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name)) throw invalidName(name);
  return name;
};
const comparable = (value) => {
  const v = scalar(value);
  return String(typeof v === 'boolean' ? Number(v) : v)
    .replace(
      /^(?:\{([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\}|\(([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\))$/i, // NOSONAR: regex kept: a rewrite would change matches or captures
      (_match, braced, parenthesized) => braced ?? parenthesized,
    )
    .toLowerCase();
};
const equal = (a, b) => (a == null || b == null ? a == null && b == null : comparable(a) === comparable(b));
// Mirror equal(): missing and null match one another, never the strings 'null' or 'undefined'.
function pluginMatch(value) {
  if (!Array.isArray(value)) return (raw) => equal(raw, value);
  const wanted = new Set();
  let hasNull = false;
  try {
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) continue;
      const candidate = value[i];
      if (candidate == null) hasNull = true;
      else wanted.add(comparable(candidate));
    }
  } catch {
    // A non-coercible candidate may never be reached. Preserve the original comparison order and errors.
    return (raw) => value.some((candidate) => equal(raw, candidate));
  }
  return (raw) => (raw == null ? hasNull : wanted.size > 0 && wanted.has(comparable(raw)));
}
// A related expression returns permitted rows in table order, even across repeated or out-of-order edges.
// For a batch, order only the linked rows against a shared index of the permission-filtered target array.
function pluginRelatedTargets(targets, parentCount) {
  if (parentCount > 1) {
    const positions = new Map();
    for (let i = 0; i < targets.length; i++) positions.set(targets[i], i);
    if (positions.size === targets.length)
      return (linked) =>
        [...linked].filter((row) => positions.has(row)).toSorted((a, b) => positions.get(a) - positions.get(b));
  }
  // Preserve multiplicity when the very same row object occurs at several target positions.
  return (linked) => targets.filter((row) => linked.has(row));
}
// A polymorphic reference must match its table as well as its ID. Untyped lookups keep the ID-only rule.
function lookupMatchesTable(row, column, logical) {
  const reference = field(row, column);
  const table = reference?.logical_name ?? reference?.logicalName ?? row[`_${column}_value${lookupAnnotation}`];
  return !table || !logical || String(table).toLowerCase() === logical.toLowerCase();
}

function matchingTargets(rows, relationship, sourceTable) {
  if (relationship.many === false || !sourceTable) return rows;
  return rows.filter((item) => lookupMatchesTable(item, relationship.to, sourceTable));
}

function navigationTargets(rows, row, rel, target, sourceLogical) {
  if (!isElastic(target) || rel.many !== false) return matchingTargets(rows, rel, sourceLogical);
  const partition = row[`${rel.from}pid`] ?? columnValue(row, rel.from)?.partitionid;
  return rows.filter((candidate) => samePartition(candidate.partitionid, partition));
}

const insertSorted = (list, value) => {
  if (!list.length || list.at(-1) < value) {
    list.push(value);
    return;
  }
  let low = 0,
    high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle] < value) low = middle + 1;
    else high = middle;
  }
  list.splice(low, 0, value);
};
/**
 * Ascending row positions by a derived key, for one row array. Unique keys keep
 * one scalar position; only duplicate keys retain a position array.
 * keyOf(row) answers a string key, null (the row can never match) or undefined (the row
 * cannot be keyed: a `wild` index keeps it in a list that every lookup also scans; any other
 * index becomes `linear` and callers scan). The maintenance methods answer false when the
 * owner should drop the index instead of updating it.
 *
 * Positions are kept as slots: a row keeps the slot it was indexed at, a removal marks its slot dead in a Fenwick tree of
 * live slots, and a lookup maps a slot to its row position by counting the live slots before it (O(log n)). A removal is
 * therefore O(log n), not a shift of every later position, so a cascade delete of n rows stays O(n log n). Until the first
 * removal a slot is its position; the slots are renumbered once half of them are dead or the tree is full.
 */
class RowKeyIndex {
  constructor(rows, keyOf, { frame, wild = false, work = null } = {}) {
    this.keyOf = keyOf;
    this.frame = frame;
    // The owning store's work counters (DataStore#work): the build visits every row, get() is one lookup.
    this.work = work;
    if (work) work.rowsVisited += rows.length;
    this.wildSlots = wild ? [] : null;
    this.map = new Map();
    this.linear = false;
    this.length = rows.length;
    this.slots = rows.length; // the next slot
    this.live = null; // Fenwick tree (1-based) of live slots, from the first removal on
    this.dead = 0;
    for (let index = 0; index < rows.length; index++)
      if (!this.place(keyOf(rows[index]), index)) {
        this.linear = true;
        this.map.clear();
        break;
      }
  }
  // The row position of a slot: the number of live slots before it.
  position(slot) {
    if (!this.dead) return slot;
    let count = 0;
    for (let i = slot; i > 0; i -= i & -i) count += this.live[i];
    return count;
  }
  // The slot of a row position: the (position + 1)-th live slot (Fenwick descent).
  slotOf(position) {
    if (!this.dead) return position;
    const tree = this.live,
      size = tree.length - 1;
    let slot = 0,
      remaining = position + 1;
    for (let step = 1 << Math.floor(Math.log2(size)); step; step >>= 1)
      if (slot + step <= size && tree[slot + step] < remaining) {
        slot += step;
        remaining -= tree[slot];
      }
    return slot;
  }
  // Renumbers every slot to its row position and drops the tree.
  compact() {
    const renumber = (list) => {
      for (let i = 0; i < list.length; i++) list[i] = this.position(list[i]);
    };
    this.map.forEach((list, key) => {
      if (typeof list === 'number') this.map.set(key, this.position(list));
      else renumber(list);
    });
    if (this.wildSlots) renumber(this.wildSlots);
    this.slots = this.length;
    this.live = null;
    this.dead = 0;
  }
  /** The positions of the rows that cannot be keyed (a wild index), ascending; null for another index. */
  get wild() {
    return this.wildSlots && this.dead ? this.wildSlots.map((slot) => this.position(slot)) : this.wildSlots;
  }
  // Indexes key at slot.
  place(key, slot) {
    if (key === null) return true;
    if (key === undefined) {
      if (!this.wildSlots) return false;
      insertSorted(this.wildSlots, slot);
      return true;
    }
    const list = this.map.get(key);
    if (list === undefined) this.map.set(key, slot);
    else if (typeof list === 'number') this.map.set(key, list <= slot ? [list, slot] : [slot, list]);
    else insertSorted(list, slot);
    return true;
  }
  add(key, index) {
    return this.place(key, this.slotOf(index));
  }
  delete(key, index) {
    const slot = this.slotOf(index);
    let list;
    if (key === undefined) list = this.wildSlots;
    else if (key === null) list = null;
    else list = this.map.get(key);
    if (typeof list === 'number') {
      if (list === slot) this.map.delete(key);
      return;
    }
    const at = list ? list.indexOf(slot) : -1;
    if (at < 0) return;
    list.splice(at, 1);
    if (!list.length && key != null) this.map.delete(key);
    else if (list.length === 1 && key != null) this.map.set(key, list[0]);
  }
  get(key) {
    if (this.work) this.work.indexLookups++;
    const slots = this.map.get(key);
    if (slots === undefined) return [];
    if (typeof slots === 'number') return [this.position(slots)];
    return this.dead ? slots.map((slot) => this.position(slot)) : slots;
  }
  appended(rows, row) {
    if (this.linear || this.length !== rows.length - 1) return false;
    if (this.live && this.slots >= this.live.length - 1) this.compact();
    const slot = this.slots++;
    if (this.live) for (let i = slot + 1; i < this.live.length; i += i & -i) this.live[i]++;
    this.length = rows.length;
    return this.place(this.keyOf(row), slot);
  }
  moved(rows, index, previousRow, row, previousKey) {
    if (this.linear || this.length !== rows.length) return false;
    // undefined is a valid captured wild key. A default parameter would
    // re-read the already-mutated/null previous row and lose that distinction.
    if (arguments.length < 5) previousKey = this.keyOf(previousRow);
    const key = this.keyOf(row);
    if (key === previousKey) return true;
    if (previousKey === undefined && !this.wildSlots) return false;
    this.delete(previousKey, index);
    return this.add(key, index);
  }
  removed(rows, index, row) {
    if (this.linear || this.length !== rows.length + 1) return false;
    const slot = this.slotOf(index);
    this.delete(this.keyOf(row), index);
    if (!this.live) {
      // Every slot before the first removal is live: the tree is built in O(n), with room to append as many again.
      const size = Math.max(16, this.slots * 2),
        tree = new Int32Array(size + 1);
      for (let i = 1; i <= size; i++) {
        if (i <= this.slots) tree[i] += 1;
        const parent = i + (i & -i);
        if (parent <= size) tree[parent] += tree[i];
      }
      this.live = tree;
    }
    for (let i = slot + 1; i < this.live.length; i += i & -i) this.live[i]--;
    this.dead++;
    this.length = rows.length;
    if (this.dead * 2 > this.slots) this.compact();
    return true;
  }
}
const primaryKeyFns = new Map();
/** Primary-key index key: string ids only (other values keep the linear coercive scan). */
const primaryKeyOf = (column) => {
  let keyOf = primaryKeyFns.get(column);
  if (typeof keyOf !== 'function') {
    keyOf = (row) => {
      const value = row?.[column];
      return typeof value === 'string' ? comparable(value) : undefined;
    };
    primaryKeyFns.set(column, keyOf);
  }
  return keyOf;
};
/**
 * Elastic row key: the comparable primary key with the partition (null when absent), so the same id in two partitions
 * is two keys. Undefined for a non-string id or partition, which the index cannot answer: the lookup scans.
 */
const elasticKeyOf = (id, partition) => {
  if (typeof id !== 'string' || (partition != null && typeof partition !== 'string')) return undefined;
  return JSON.stringify([comparable(id), partition ?? null]);
};
/**
 * Key-segment lookup index key (findByKey): a bucket that every valuesEqual match shares. Only
 * plain non-date strings are bucketed (GUID key, else collation-folded text); other values are
 * `undefined` and stay in the index's always-scanned list. Candidates are verified with valuesEqual.
 */
const keySegmentOf = (names, collation, kinds) => (row) => {
  const parts = [];
  let wild = false;
  for (const name of names) {
    const value = field(row, name);
    const bucket = keySegmentBucket(value, collation, kinds[name]);
    if (bucket === null) return null;
    if (bucket === undefined) wild = true;
    else parts.push(bucket);
  }
  return wild ? undefined : JSON.stringify(parts);
};
const keySegmentBucket = (value, collation, kind) => {
  if (value == null || isExactNumeric(value)) return value == null ? null : undefined;
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? (value.id ?? value.value ?? value) : value;
  if (raw == null) return null;
  if (
    typeof raw !== 'string' ||
    (kind && !['string', 'guid', 'lookup'].includes(kind)) ||
    (kind !== 'string' && looksLikeDate(raw))
  )
    return undefined;
  const guid = guidKey(raw);
  if (guid) return `g${guid}`;
  // Trailing spaces do not tell two texts apart (live open35 patch.space).
  const folded = foldText(padless(raw), collation);
  // A non-GUID that folds to a GUID can compare equal to a raw GUID via
  // text equality. Keep it wild so a g-bucket cannot hide that match.
  if (guidKey(folded)) return undefined;
  return `t${folded}`;
};
// A key that was removed and is put back stands at the end: the own properties of `current` go back in the order of
// `keys`, which are its keys. An object with a fixed property keeps the order it has, and so does a stored row: each
// change of one is stored at once, and a row stored without its key column costs its table the key index.
const restoreKeyOrder = (current, keys) => {
  const now = Object.keys(current);
  let index = now.length === keys.length ? 0 : -1;
  while (index >= 0 && index < keys.length && now[index] === keys[index]) index++;
  if (index < 0 || index === keys.length || utilTypes.isProxy(current)) return;
  const members = keys.map((key) => Object.getOwnPropertyDescriptor(current, key));
  if (!members.every((member) => member?.configurable)) return;
  for (let moved = index; moved < keys.length; moved++) delete current[keys[moved]];
  for (let moved = index; moved < keys.length; moved++) Object.defineProperty(current, keys[moved], members[moved]);
};
/**
 * Restore `current` to `saved` in place, keeping the identity of tables, rows and sections that callers hold, and the
 * order of the keys of `saved`.
 */
const restoreInPlace = (current, saved) => {
  // A frozen part is shared by the copies of the state (state-clone.mjs clonePrivateState): it is put back, not written to.
  if (Object.isFrozen(saved)) return saved;
  if (Object.isFrozen(current)) return clone(saved);
  if (Array.isArray(current) && Array.isArray(saved)) {
    for (let i = 0; i < saved.length; i++) current[i] = restoreInPlace(current[i], saved[i]);
    current.length = saved.length;
    return current;
  }
  if (
    current &&
    saved &&
    typeof current === 'object' &&
    typeof saved === 'object' &&
    !Array.isArray(current) &&
    !Array.isArray(saved)
  ) {
    for (const key of Object.keys(current)) if (!own(saved, key)) delete current[key];
    const keys = Object.keys(saved);
    for (const key of keys) current[key] = restoreInPlace(current[key], saved[key]);
    restoreKeyOrder(current, keys);
    return current;
  }
  return clone(saved);
};
// A table restored in place: each record goes back into the object that holds it now, never into whichever object stands
// at its position. A caller that holds a row (a running pipeline, the undo journal) keeps the record it had.
const restoreRowsInPlace = (current, saved, idColumn) => {
  if (!Array.isArray(current) || !Array.isArray(saved) || pagedRecordsOf(current))
    return restoreInPlace(current, saved);
  const same = (row, other) => row?.[idColumn] === other?.[idColumn] && row?.partitionid === other?.partitionid;
  if (current.length === saved.length && saved.every((row, i) => same(row, current[i])))
    return restoreInPlace(current, saved);
  const held = new Map(),
    keyOf = (row) => (row?.[idColumn] == null ? null : `${row[idColumn]}\u0000${row.partitionid ?? ''}`);
  for (const row of current) {
    const key = keyOf(row);
    if (key === null) continue;
    if (held.has(key)) held.get(key).push(row);
    else held.set(key, [row]);
  }
  const rows = saved.map((row) => {
    const holder = held.get(keyOf(row))?.shift();
    return holder ? restoreInPlace(holder, row) : clone(row);
  });
  for (let i = 0; i < rows.length; i++) current[i] = rows[i];
  current.length = rows.length;
  return current;
};
const restoreTableInPlace = (state) => (current, saved, table) =>
  restoreRowsInPlace(current, saved, untrackedMember(state.mappings ?? {}, table)?.idColumn ?? `${table}id`);
// A section of the state restored in place; `tables` restores row by row (restoreRowsInPlace).
const restoreSectionInPlace = (state, key, saved) => {
  const tables = state[key];
  if (key !== 'tables' || !tables) return restoreInPlace(tables, saved);
  const restoreTable = restoreTableInPlace(state);
  for (const table of Object.keys(tables)) if (!own(saved, table)) delete tables[table];
  for (const [table, rows] of Object.entries(saved)) tables[table] = restoreTable(tables[table], rows, table);
  restoreKeyOrder(tables, Object.keys(saved));
  return tables;
};
// Every section of `saved` restored in place; a section that is not in it is removed.
const restoreSectionsInPlace = (state, saved) => {
  for (const key of Object.keys(state)) if (!own(saved, key)) delete state[key];
  for (const [key, value] of Object.entries(saved)) state[key] = restoreSectionInPlace(state, key, value);
  return state;
};
// restoreInPlace from either kind of rollback backup. A LazyBackup restores what it copied; anything else was never
// handed out, so it is as the backup recorded it.
const restoreBackupInPlace = (state, backup) => {
  if (backup instanceof PromotedBackup) {
    restoreBackupInPlace(state, backup.backup);
    backup.transaction.rollback(state, restoreInPlace);
    return state;
  }
  if (!(backup instanceof LazyBackup)) return restoreSectionsInPlace(state, backup);
  return backup.restoreInto(state, { restoreMember: restoreInPlace, restoreTable: restoreTableInPlace(state) });
};
/**
 * A first page (no cursor) or the rows strictly after the cursor, in the same order sortRows
 * gives a public page (keys, then the primary-key tie breaker, then input position), returning the
 * first `limit` of them. `before` counts the rows up to and including the cursor, which is the offset
 * the page continues from. The cursor is { id, values } (the previous page's last order-column values,
 * as cursorText wrote them, by path, and its primary key): the page resumes after that tuple, so a
 * cursor row deleted or filtered out since skips nothing. A bare id (or values that cannot be read
 * back, see cursorValue) resumes after that row while it is still in the result; null otherwise, and
 * the caller then uses the offset. `work`, when given, is a store's work counters: row keying and cursor searches add to rowsVisited.
 */
export function keysetPage(
  rows,
  specs,
  {
    mapping,
    valueOf,
    definition,
    lookupName,
    collation = 'CI_AI',
    work = null,
    rawChoice = false,
    labelCursor = false,
  },
  cursor,
  limit,
) {
  // Resolve each order path once, lazily so an empty result does not introduce metadata checks.
  const definitions = [];
  const definitionAt = (i) => {
    if (!Object.hasOwn(definitions, i)) definitions[i] = definition(specs[i].path);
    return definitions[i];
  };
  // The implicit partition order on a tracked elastic read is an identity comparison. Name collation
  // would collapse case, accents and trailing spaces, losing rows that also share the same key and version.
  const partition = isElastic(mapping) ? specs.findIndex(({ path }) => path[0] === 'partitionid') : -1;
  const sortKey = (value, i) =>
    i === partition && value != null
      ? { t: 'partition', v: value }
      : makeSortKey(value, { definition: definitionAt(i), lookupName, rawChoice });
  const primaryKey = (id) => makeSortKey(id, { definition: { dataverseType: 'primarykey' } });
  const keyed = (row, index) => ({
    row,
    index,
    keys: specs.map((spec, i) => sortKey(valueOf(row, spec.path), i)),
    pk: primaryKey(row?.[mapping.idColumn]),
  });
  // Some direct HTTP continuations filter by the label carried in the cookie, then still order by value.
  // That can skip or repeat rows, so the label comparison requires explicit site evidence.
  const labelColumns =
    labelCursor && cursor?.values
      ? specs.map(
          ({ path }, i) =>
            path.length === 1 && own(cursor.values, path[0] + 'name') && fieldKind(definitionAt(i)) === 'choice',
        )
      : null;
  const cursorKey = (key, i) => (labelColumns?.[i] ? makeSortKey(key?.v, { definition: definitionAt(i) }) : key);
  const compare = (a, b, againstCursor = false) => {
    for (let i = 0; i < specs.length; i++) {
      const result = againstCursor
        ? compareSortKeys(cursorKey(a.keys[i], i), cursorKey(b.keys[i], i), collation)
        : compareSortKeys(a.keys[i], b.keys[i], collation);
      if (result) return specs[i].descending ? -result : result;
    }
    return compareSortKeys(a.pk, b.pk, collation) || a.index - b.index;
  };
  const afterId = cursor !== null && typeof cursor === 'object' ? cursor.id : cursor;
  let cursorIndex;
  const cursorRow = () => {
    if (cursorIndex === undefined) {
      cursorIndex = rows.findIndex((row) => equal(row[mapping.idColumn], afterId));
      if (work) work.rowsVisited += cursorIndex < 0 ? rows.length : cursorIndex + 1;
    }
    return cursorIndex < 0 ? null : rows[cursorIndex];
  };
  const saved = cursor?.values
    ? specs.map((spec, i) => {
        const value = cursorValue(cursor.values, spec.path, definitionAt(i), mapping, lookupName);
        // A cookie without the marker of an empty text (encodeSkipToken) reads as null; the cursor row, while it is there,
        // tells which one it was.
        const row = value === null && i !== partition ? cursorRow() : null;
        return row && valueOf(row, spec.path) === '' ? '' : value;
      })
    : null;
  // The saved tuple stands in for the cursor row; index Infinity puts that row itself (same key and id) before it.
  let last = null;
  if (saved && !saved.includes(undefined))
    last = { index: Infinity, keys: saved.map(sortKey), pk: primaryKey(afterId) };
  else if (cursor != null) {
    const row = cursorRow();
    if (!row) return null;
    last = keyed(row, cursorIndex);
  }
  if (work) work.rowsVisited += rows.length;
  return selectPageRows(rows, limit, last, keyed, compare);
}

// An ordered run needs only its first page (ascending) or a rolling last page (descending).
// On the first reversal, keep the best page and compact another page of candidates at a time.
// Sorting a batch preserves the native sort's fast paths for runs and ties without keying the full table.
function selectPageRows(rows, limit, last, keyed, compare) {
  const page = [];
  let after = 0,
    previous,
    descending,
    ordered = true,
    worst;
  function compact() {
    page.sort(/* NOSONAR: sort this bounded buffer in place before dropping off-page entries */ compare);
    if (page.length > limit) page.length = limit;
    worst = page.at(-1);
  }
  function retain(entry) {
    if (ordered && previous) {
      const smaller = compare(entry, previous) < 0;
      descending ??= smaller;
      ordered = descending === smaller;
    }
    if (ordered) {
      if (descending || page.length < limit) page[after % limit] = entry;
      previous = entry;
    } else if (!worst || compare(entry, worst) < 0) {
      page.push(entry);
      if (page.length > 2 * limit) compact();
    }
  }
  for (let index = 0; index < rows.length; index++) {
    if (index === last?.index) continue;
    const entry = keyed(rows[index], index);
    if (last && compare(entry, last, true) <= 0) continue;
    if (limit > 0) retain(entry);
    after++;
  }
  if (!ordered && (!worst || page.length > limit)) compact();
  const selected =
    ordered && descending ? page.map((_, i) => page[(after - 1 - i) % limit].row) : page.map((entry) => entry.row);
  return { before: rows.length - after, rows: selected };
}
/** The text a paging cookie carries for an order-column value: "" for null, a lookup's id, a choice's value, exact digits. */
export function cursorText(value) {
  let raw = value;
  if (isExactNumeric(value)) raw = value.value;
  else if (value !== null && typeof value === 'object') raw = value.id ?? value.value ?? null;
  return raw == null ? '' : String(raw);
}
/**
 * The order-column value a paging cookie saved (cursorText), read back in the column's type so its sort key equals
 * the row's own. undefined when it cannot be read back exactly; keysetPage then resumes after the cursor row by id.
 */
// ponytail: multi-segment paths, multi-select choices, untyped columns and lookups without a single N:1 target fall
// back to the cursor row; a typed cursor per path kind is the upgrade.
function cursorValue(values, path, definition, mapping, lookupName) {
  const name = path.join('/');
  if (path.length !== 1) return undefined;
  const kind = fieldKind(definition);
  if (!own(values, name)) return cursorLabel(values, name, definition, kind);
  const text = values[name];
  if (text?.empty) return '';
  // An elastic table has its partition column whether or not its source declares it.
  if (text && name === 'partitionid' && isElastic(mapping)) return text;
  if (text === '' || text == null) return null;
  if (['integer', 'number', 'decimal', 'money', 'double'].includes(kind))
    return decimalParts(text) ? parseNumericLiteral(text) : undefined;
  if (kind === 'boolean') return text === 'true' || text === '1';
  if (kind === 'choice') return Number.isFinite(Number(text)) ? Number(text) : undefined;
  if (kind === 'lookup') return cursorLookup(text, name, mapping, lookupName);
  if (['string', 'datetime', 'primarykey', 'guid'].includes(kind)) return text;
  return undefined;
}
function cursorLabel(values, name, definition, kind) {
  // Dataverse orders _x_value by the parent's display name. The cookie stores that text as xname,
  // so resume by its original label even if the last row is gone (live cov14-odata-query lookup.deleted).
  if (kind === 'lookup') {
    const lookup = /^_(.+)_value$/.exec(name)?.[1];
    const label = lookup && values[lookup + 'name'];
    return typeof label === 'string' && label !== '' ? { id: null, name: label } : undefined;
  }
  // HTTP choice cookies carry a label. Only a unique match can stand in for a deleted cursor row.
  if (!['choice', 'boolean'].includes(kind) || !own(values, name + 'name')) return undefined;
  const label = values[name + 'name'];
  if (label === '') return null;
  const choices = Array.isArray(definition?.options) ? definition.options : [];
  const options = kind === 'boolean' ? [false, true] : choices.map((option) => option.value);
  const matches = options.filter((value) => formattedValue(value, definition) === label);
  return matches.length === 1 ? matches[0] : undefined;
}
function cursorLookup(text, name, mapping, lookupName) {
  // A bare _x_value path reads the lookup id (columnValue); the lookup column itself sorts by the target's name.
  if (/^_.+_value$/.test(name)) return text;
  const targets = Object.values(mapping.relationships ?? {}).filter(
    (item) => item?.many === false && item.from === name,
  );
  // A polymorphic lookup's id names no table, and a target that is gone has no name to sort by.
  const reference = targets.length === 1 && targets[0].entity ? { id: text, logical_name: targets[0].entity } : null;
  return reference && (!lookupName || lookupName(reference) != null) ? reference : undefined;
}
const splitTop = (text, separator = ',') => {
  const out = [];
  let start = 0,
    depth = 0,
    quote = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      const next = topQuoteState(quote, text[i + 1]);
      quote = next.quote;
      if (next.escaped) {
        i++;
        continue;
      }
    }
    if (quote) continue;
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === separator && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
};

function topQuoteState(quote, next) {
  if (quote && next === "'") return { quote, escaped: true };
  return { quote: !quote, escaped: false };
}

// Standard tables whose rows are business data or records of runs. No definition of a table, form, view, flow, step or
// connection is read from one (DataStore#definitionsRevision); a standard table that is not named here may hold some.
const ROW_TABLES = new Set([
  'account',
  'activityparty',
  'activitypointer',
  'annotation',
  'appointment',
  'asyncoperation',
  'contact',
  'customeraddress',
  'email',
  'flowrun',
  'incident',
  'lead',
  'letter',
  'opportunity',
  'phonecall',
  'plugintracelog',
  'task',
  'workflowlog',
]);
// The tables of Power Pages and of Microsoft solutions: a site, an app or a definition can be read from their rows.
const SOURCE_TABLE = /^(?:adx|mspp|msdyn\w*|mserp|mscrm|powerpage\w*)_/;

// A loaded state with the findings of this start (state-delta.mjs durableSection: the file keeps none).
function withFindings(state, importDiagnostics) {
  if (!state?.simulator || typeof state.simulator !== 'object') return state;
  return { ...state, simulator: { ...state.simulator, importDiagnostics: [...importDiagnostics] } };
}
function normalizeState(
  state,
  presetLibrary = builtinPresets,
  platform = state?.simulator?.platformDefaults,
  owned = false,
) {
  // A seed in code can name an earlier version: nothing but its author wrote it. Files and imports are checked as they are read.
  if (state?.version > STATE_VERSION) assertStateVersion(state);
  const empty = emptyState();
  const result = {
    ...empty,
    ...(owned ? (value) => value : (value) => cloneStateData(value, { forkTables: true }))(
      state ? { ...state, presets: compactBuiltinPresets(state.presets ?? {}, presetLibrary) } : state,
    ),
    settings: { ...empty.settings, ...state?.settings },
    version: STATE_VERSION,
  };
  // A section written as null starts empty, like one that the state lacks.
  for (const section of Object.keys(empty)) result[section] ??= empty[section];
  validatePlatformOverrides(result.simulator?.platformOverrides);
  validateExperimentPresets(result.simulator?.experimentPresets);
  if (result.personaCatalog !== undefined)
    result.personaCatalog = validatePersonaCatalog(result.personaCatalog, 'State');
  validateStateShape(result);
  validateStateTables(result);
  validateStateMappings(result);
  // A preset can replace mappings after the organization seeded the standard tables.
  if (result.dataverse) completeElasticMappings(result.mappings);
  validateStatePermissions(result);
  validateStatePlugins(result);
  return reconcilePermissionDiagnostics(applyPlatformConfig(result, platform));
}

function validateStateShape(result) {
  for (const key of ['mappings', 'tables', 'presets'])
    if (!result[key] || Array.isArray(result[key]) || typeof result[key] !== 'object')
      throw new DataError(`${key} must be an object`);
  for (const key of ['permissions', 'plugins'])
    if (!Array.isArray(result[key])) throw new DataError(`${key} must be an array`);
  if (!['enforce', 'permissive'].includes(result.settings.permissionMode))
    throw new DataError('Unknown permissionMode');
  if (
    result.settings.associationPermissions !== undefined &&
    !['enforce', 'compatibility'].includes(result.settings.associationPermissions)
  )
    throw new DataError('Unknown associationPermissions mode');
}

/** One check for each part of a stored state that a preset can replace: the entry of a list, or [name, value] of a map. */
export const STATE_ENTRY_CHECKS = Object.freeze({
  plugins: (rule, ids) => validatePlugin(rule, ids),
  permissions: (rule) => validatePermissionRule(rule),
  configuredPermissions: (rule) => validateKeptPermission(rule),
  datasetPermissions: (entry) => validateStatePermissions({ permissions: [], datasetPermissions: single(entry) }),
  tables: (entry) => validateStateTables({ tables: single(entry) }),
  mappings: (entry) => validateStateMappings({ mappings: single(entry) }),
  personaCatalog: (catalog) => validatePersonaCatalog(catalog, 'State'),
});
const single = (entry) => Object.fromEntries([entry]);

function validateStateTables(result) {
  for (const [name, rows] of untrackedEntries(result.tables)) {
    safeName(name);
    if (!Array.isArray(rows)) throw new DataError(`Table ${name} must be an array`);
    if (pagedRecordsOf(rows)) continue;
    for (const row of rows)
      if (!row || Array.isArray(row) || typeof row !== 'object') throw new DataError(`Invalid row in ${name}`);
  }
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function validateStateMappings(result) {
  for (const [name, m] of untrackedEntries(result.mappings)) {
    safeName(name);
    if (m.entitySet) safeName(m.entitySet);
    if (m.idColumn) safeName(m.idColumn);
  }
  const entitySets = new Set();
  for (const [name, m] of untrackedEntries(result.mappings)) {
    if (m.entitySet) {
      if (entitySets.has(m.entitySet)) throw new DataError(`Duplicate entitySet ${m.entitySet}`);
      entitySets.add(m.entitySet);
    }
    for (const [nav, rel] of Object.entries(m.relationships ?? {})) {
      safeName(nav);
      if (!rel.entity || !rel.from || !rel.to) throw new DataError(`Relationship ${name}.${nav} needs entity/from/to`);
      safeName(rel.entity);
      safeName(rel.from);
      safeName(rel.to);
    }
  }
}

function validateStatePermissions(result) {
  for (const rule of result.permissions) validatePermissionRule(rule);
  for (const rule of result.configuredPermissions ?? []) validateKeptPermission(rule);
  for (const slice of Object.values(result.datasetPermissions ?? {})) {
    if (typeof slice?.websiteId !== 'string' || !Array.isArray(slice.permissions))
      throw new DataError('Dataset permissions require a website scope and a permission list.');
    for (const rule of slice.permissions) {
      if (!rule?.id || rule.imported) throw new DataError('A dataset permission requires a local permission ID.');
      validatePermissionRule(rule);
    }
  }
}

function validatePermissionRule(rule) {
  if (!rule.entity) throw new DataError('Permission requires entity');
  if (rule.entity !== '*') safeName(rule.entity);
  validatePermissionScope(rule);
  if (rule.operations && !Array.isArray(rule.operations)) throw new DataError('Permission operations must be an array');
  for (const op of rule.operations ?? [])
    if (!PERMISSION_OPERATIONS.includes(op)) throw new DataError(`Unknown permission operation ${op}`);
  if (rule.roles && !Array.isArray(rule.roles)) throw new DataError('Permission roles must be an array');
  if (
    rule.enabled !== false &&
    rule.scope === 'parent' &&
    (!rule.relationship?.entity || !rule.relationship.from || !rule.relationship.to)
  )
    throw new DataError('Parent permission requires relationship entity/from/to');
}

// A rule that another grant source leaves out is compiled when it counts again, and its scope is checked then.
const validateKeptPermission = (rule) => validatePermissionRule({ ...rule, enabled: false });

function validatePermissionScope(rule) {
  if (
    rule.enabled !== false &&
    !['global', 'contact', 'account', 'self', 'parent', 'custom'].includes(rule.scope ?? 'global')
  )
    throw new DataError(`Unsupported permission scope ${rule.scope}`);
  if (rule.enabled !== false && rule.scope === 'custom') {
    if (!rule.imported) throw new DataError('Custom Access requires an exported permission.');
    customTablePermissionFilter(rule.permissionFetchXml, rule.entity);
  }
}

// Members every object literal inherits from Object.prototype, and the legacy __define*__/__lookup*__ accessors.
const OBJECT_PROTOTYPE_MEMBERS = new Set([
  'constructor',
  '__proto__',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
]);
const LEGACY_ACCESSOR_NAME = /^__(?:define|lookup)[A-Za-z]*__$/;
// A path segment is an identifier that cannot reach a prototype member. An unknown root evaluates to undefined.
function checkPluginPathSegment(segment) {
  if (!/^\w+$/.test(segment) || OBJECT_PROTOTYPE_MEMBERS.has(segment) || LEGACY_ACCESSOR_NAME.test(segment))
    throw new DataError(`Invalid plugin path segment ${segment}`);
}
function checkPluginPath(path) {
  for (const segment of path.slice(1).split('.')) checkPluginPathSegment(segment);
}

function checkPluginExpression(expr) {
  if (typeof expr === 'string' && expr.startsWith('$')) {
    checkPluginPath(expr);
    return;
  }
  if (!expr || typeof expr !== 'object' || Array.isArray(expr) || own(expr, 'literal')) return;
  if (!RULE_OPERATORS.includes(expr.op) && !expressionOperator(expr.op))
    throw new DataError(`Unsupported plugin expression ${expr.op}`);
  if (expr.args && !Array.isArray(expr.args)) throw new DataError('Expression args must be an array');
  for (const arg of expr.args ?? []) checkPluginExpression(arg);
  if (['find', 'findMany'].includes(expr.op)) validatePluginFindExpression(expr);
}

function validatePluginFindExpression(expr) {
  if (!expr.match || typeof expr.match !== 'object' || Array.isArray(expr.match) || !Object.keys(expr.match).length)
    throw new DataError('Plugin find requires explicit matching fields');
  for (const [key, value] of Object.entries(expr.match)) {
    safeName(key);
    checkPluginExpression(value);
  }
}

function validateStatePlugins(result) {
  const pluginIds = new Set();
  for (const plugin of result.plugins) validatePlugin(plugin, pluginIds);
}

/* NOSONAR */ export function validatePlugin(plugin, pluginIds = new Set()) {
  if (!plugin.entity) throw new DataError('Plugin requires entity');
  if (plugin.id) {
    if (pluginIds.has(plugin.id)) throw new DataError(`Duplicate plugin id ${plugin.id}`);
    pluginIds.add(plugin.id);
  }
  if (plugin.operations && !Array.isArray(plugin.operations)) throw new DataError('Plugin operations must be an array');
  for (const operation of plugin.operations ?? [])
    if (!['create', 'update', 'delete'].includes(operation))
      throw new DataError(`Unknown plugin operation ${operation}`);
  if (plugin.when) compileFilter(plugin.when);
  if (plugin.validate && !Array.isArray(plugin.validate)) throw new DataError('Plugin validate must be an array');
  for (const validation of plugin.validate ?? []) validatePluginRuleDefinition(validation);
  validatePluginValues(plugin.values);
  for (const bag of [plugin.defaults, plugin.set]) validatePluginExpressionBag(bag);
  if (plugin.secondary && !Array.isArray(plugin.secondary)) throw new DataError('Plugin secondary must be an array');
  for (const action of plugin.secondary ?? []) validateSecondaryAction(action);
  if (
    plugin.pluginSteps !== undefined &&
    (!Array.isArray(plugin.pluginSteps) ||
      !plugin.pluginSteps.length ||
      plugin.pluginSteps.some(
        (id) => !isStepName(id) && (typeof id !== 'string' || !GUID_PATTERN.test(id) || id !== id.toLowerCase()),
      ))
  )
    throw new DataError(
      'Plugin pluginSteps must be a non-empty array of lowercase unbraced step GUIDs or step names (type/message/table)',
    );
  if (plugin.after !== undefined) validateDelayedPlugin(plugin);
}

// A delayed rule (`after: { delayMs }`, rule-followups.mjs) applies after its write committed: it cannot reject that write.
function validateDelayedPlugin(plugin) {
  const delayMs = plugin.after?.delayMs;
  if (
    !plugin.after ||
    typeof plugin.after !== 'object' ||
    !Number.isInteger(delayMs) ||
    delayMs < 0 ||
    delayMs > 600000
  )
    throw new DataError('Plugin after requires { delayMs } in whole milliseconds from 0 to 600000');
  if (!plugin.id) throw new DataError('A delayed plugin (after) requires an id');
  if (plugin.validate?.length) throw new DataError('A delayed plugin (after) cannot validate the committed write');
  if ((plugin.operations ?? ['create', 'update']).includes('delete'))
    throw new DataError('A delayed plugin (after) runs on create or update only');
}

function validatePluginRuleDefinition(validation) {
  if (validation.pattern) new RegExp(validation.pattern); // NOSONAR: constructor validates the pattern or has side effects
  if (validation.assert) compileFilter(validation.assert);
  if (validation.field) safeName(validation.field);
  // Dataverse reports plugin exceptions as ISV aborted (0x80040265) unless
  // the simulated plugin names the platform error it reproduces.
  if (validation.innerCode != null && !/^0x[0-9a-f]{8}$/i.test(String(validation.innerCode)))
    throw new DataError('Plugin validation innerCode must be a 0x-prefixed 8-digit hex code');
  if (validation.oneOf != null && !Array.isArray(validation.oneOf))
    throw new DataError('Plugin validation oneOf must be an array');
  for (const bound of ['min', 'max'])
    if (validation[bound] != null && Number.isNaN(compareNumeric(validation[bound], 0)))
      throw new DataError(`Plugin validation ${bound} must be a number`);
}

function validatePluginValues(values) {
  if (values === undefined) return;
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw new DataError('Plugin values must map names to expressions');
  for (const [name, expr] of Object.entries(values)) {
    // The name is a segment of the path that reads it.
    checkPluginPathSegment(name);
    checkPluginExpression(expr);
  }
}

function validatePluginExpressionBag(bag) {
  for (const [key, expr] of Object.entries(bag ?? {})) {
    safeName(key);
    checkPluginExpression(expr);
  }
}

// The file operations of a secondary action, by their name in the native file store.
const SECONDARY_FILE_OPERATIONS = Object.freeze({ uploadFile: 'upload', deleteFile: 'delete' });
const BASE64_CONTENT = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SECONDARY_OPERATIONS = new Set(['create', 'update', 'delete', ...Object.keys(SECONDARY_FILE_OPERATIONS)]);

function validateSecondaryFile(action) {
  if (!action.match || typeof action.column !== 'string')
    throw new DataError(`Secondary ${action.operation} requires match and column`);
  safeName(action.column);
  if (action.operation !== 'uploadFile') return;
  if (action.fileName === undefined || own(action, 'content') === own(action, 'contentBase64'))
    throw new DataError('Secondary uploadFile requires fileName and one of content and contentBase64');
  for (const name of ['fileName', 'contentType', 'content', 'contentBase64']) checkPluginExpression(action[name]);
}

function validateSecondaryAction(action) {
  if (action.requireMatch != null && typeof action.requireMatch !== 'boolean')
    throw new DataError('Secondary requireMatch must be a boolean');
  if (action.foreach) checkPluginExpression(action.foreach);
  if (!action.entity || !SECONDARY_OPERATIONS.has(action.operation))
    throw new DataError('Secondary action requires entity and create/update/delete/uploadFile/deleteFile operation');
  if (own(SECONDARY_FILE_OPERATIONS, action.operation)) validateSecondaryFile(action);
  if (action.operation !== 'create' && !action.match) throw new DataError('Secondary update/delete requires match');
  for (const bag of [action.match, action.set]) validatePluginExpressionBag(bag);
}

// Temporary record directories of stores without a state file, by directory.
// closeRecordStorage() removes an entry; process exit removes what remains.
const temporaryRecordDirectories = new Map();
const ownedTemporaryRecordDirectory = (directory) =>
  dirname(directory) === fsSync.realpathSync.native(tmpdir()) &&
  basename(directory).startsWith('paqvilo-record-state-');
function removeTemporaryRecordDirectories() {
  for (const [directory, session] of temporaryRecordDirectories)
    try {
      session.deref()?.close();
      if (ownedTemporaryRecordDirectory(directory)) fsSync.rmSync(directory, { recursive: true, force: true });
    } catch {
      // Best effort: the process is exiting and an open handle keeps the files.
    }
  temporaryRecordDirectories.clear();
}

function traceRetentionError(original, persistence) {
  const failure = new AggregateError([original, persistence], persistence.message, { cause: original });
  failure.code = persistence.code ?? 'PluginTracePersistenceFailed';
  failure.status = failure.statusCode = persistence.status ?? persistence.statusCode ?? 500;
  failure.persistenceFailure = true;
  return failure;
}

/** An update that names a state without a status reason takes the default one of that state. */
function stampDefaultStatus(mapping, row, data) {
  if (!own(data, 'statecode') || own(data, 'statuscode')) return;
  const status = mapping.stateStatusDefaults?.[scalar(row.statecode)];
  if (status !== undefined) row.statuscode = clone(status);
}

function concurrencyBehaviorOption(options) {
  if (options.omitConcurrencyBehavior) return { concurrencyBehavior: null };
  if (options.pluginConcurrencyBehavior === undefined) return {};
  return { concurrencyBehavior: options.pluginConcurrencyBehavior };
}

/* NOSONAR */ function permissionRuleAllows(store, rule, { row, mapping, identity, memo, nextChain, operation }) {
  const scope = rule.scope ?? 'global';
  if (scope === 'global') return true;
  if (!row) return false;
  if (scope === 'custom') return memo.customFilter(rule, mapping)(row);
  const unbound = unboundParentCreate(store, operation, row, rule, identity);
  if (unbound != null) return unbound;
  // Below an inactive permission. A row further down the chain asks its parent row for the filled lookup.
  if (belowInactiveParent(rule)) return nextChain.size === 1 || field(row, rule.observedOrphanParent.field) != null;
  if (filledLookup(rule)) return field(row, filledLookup(rule)) != null;
  if (rule.identityRelationship) return permissionIdentityRelationshipAllows(store, rule, row, identity, memo);
  const column = permissionGrantColumn(rule, mapping.idColumn);
  if (scope === 'contact' || scope === 'account') {
    if (ownerlessCreate(store, rule, { operation, row, column, identity })) return true;
    if (!lookupMatchesTable(row, column, scope)) return false;
  }
  const value = scalar(field(row, column));
  if (scope === 'self' || scope === 'contact')
    return Boolean(identity.contactId || identity.id) && equal(value, identity.contactId ?? identity.id);
  if (scope === 'account') return Boolean(identity.accountId) && equal(value, identity.accountId);
  if (scope === 'parent') return permissionParentAllows(store, rule, { row, identity, memo, nextChain, operation });
  throw new DataError(`Unsupported permission scope ${scope}`);
}

const RIGHT_NAMES = {
  read: 'Read',
  create: 'Create',
  update: 'Write',
  delete: 'Delete',
  append: 'Append',
  appendTo: 'Append To',
};
const EVERY_RIGHT = Object.keys(RIGHT_NAMES);
// The rights of the two permissions of the recorded moves by a PUT of a lookup's $ref that leave the named row unchecked,
// parent then child (setsReferenceUnchecked): every right on both, or only those below (recorded 2026-12-24, two runs each).
const UNCHECKED_MOVE_RIGHTS = [
  [EVERY_RIGHT, EVERY_RIGHT],
  [
    ['read', 'append'],
    ['read', 'update', 'appendTo'],
  ],
];
// The same with enhanced authorization, where Dataverse then refuses a row outside the mapped user's scope (recorded 2026-12-26,
// two runs each).
const ENHANCED_MOVE_RIGHTS = [
  [EVERY_RIGHT, EVERY_RIGHT],
  [EVERY_RIGHT.filter((right) => right !== 'read'), EVERY_RIGHT],
];
// The creates without the contact or the account of the visitor that are recorded, two runs each: the scope and the exact
// rights of the permission, and whether the visitor is signed in. By default the create is a Web API request that names no
// other row; `binds` admits a row of another lookup, `form` a basic form on a page. The signed-in visitors held a Self permission on
// contact with Read, Append and Append To. A further recorded combination is one more line here.
const RECORDED_UNBOUND_CREATES = [
  { scope: 'contact', signedIn: true, rights: EVERY_RIGHT, binds: true },
  { scope: 'contact', signedIn: true, rights: EVERY_RIGHT.filter((right) => right !== 'delete'), form: true },
  { scope: 'contact', signedIn: true, rights: ['create', 'read', 'update'] },
  { scope: 'contact', signedIn: true, rights: ['create', 'read'] },
  { scope: 'contact', signedIn: true, rights: ['create'] },
  { scope: 'contact', signedIn: false, rights: EVERY_RIGHT },
  { scope: 'account', signedIn: false, rights: EVERY_RIGHT },
];
/** A party that holds only columns and binds, as the recorded ones. */
const isPlainParty = (party) =>
  party !== null &&
  typeof party === 'object' &&
  !Array.isArray(party) &&
  Object.values(party).every((value) => value === null || typeof value !== 'object');
const exactRights = (rule, rights) => EVERY_RIGHT.every((right) => grantsRight(rule, right) === rights.includes(right));
const recordedVisitors = (rule, identity) =>
  RECORDED_UNBOUND_CREATES.filter(({ scope, signedIn }) => scope === rule.scope && signedIn === !isAnonymous(identity));
const recordedUnboundCreate = (rule, identity) =>
  recordedVisitors(rule, identity).find(({ rights }) => exactRights(rule, rights));

// A Create whose row leaves the contact or account lookup of a Contact- or Account-scope grant empty. The portal admits the
// recorded ones under standard authorization (RECORDED_UNBOUND_CREATES); the scope then limits later reads and writes: the
// visitor cannot read, change or delete the row. In every other state the row still needs its contact or account.
// observed.contactScopeUnboundCreate: "admit" admits every such portal create of a Contact scope.
function ownerlessCreate(store, rule, { operation, row, column, identity }) {
  if (!creatingRow(store, operation, row) || field(row, column) != null) return false;
  if (store.observed?.contactScopeUnboundCreate === 'admit' && rule.scope === 'contact') return true;
  return !unrecordedOwnerlessCreate(store, rule, { operation, row, identity }).length;
}

/** What keeps a create without the visitor's contact or account from being a recorded one; empty for a recorded one. */
function unrecordedOwnerlessCreate(store, rule, { operation, row, identity }) {
  const visitors = recordedVisitors(rule, identity);
  const recorded = recordedUnboundCreate(rule, identity);
  const rights = EVERY_RIGHT.filter((right) => grantsRight(rule, right)).map((right) => RIGHT_NAMES[right]);
  const permission = `the permission ${rule.name ?? rule.id}`;
  return [
    [
      store.webApiCreatedRows.has(row) || (identity.basicForm && (!recorded || recorded.form)),
      identity.basicForm
        ? 'a basic form saves the row with these rights'
        : 'the create is no Web API request and no basic form of a page',
    ],
    [!store.enhancedAuthorization(), 'the site uses enhanced authorization'],
    [visitors.length > 0, `the visitor is signed in and ${permission} has Account scope`],
    [!visitors.length || recorded, `${permission} gives exactly ${rights.join(', ')}`],
    [operation === 'create' || !recorded || recorded.binds, 'the row names a row of another lookup'],
  ].flatMap(([known, fact]) => (known ? [] : [fact]));
}

// The Create of a row, and the Append To its own lookup binds need while that Create validates them: an unbound create
// admitted under a Contact or a Parent scope (ownerlessCreate, unboundParentCreate) binds its other lookups too (dec17-portal
// scope-item-contact-parent, runs a and b: contact.a/b create-parent bound the probe without a contact, contactread.a/b
// create-contact bound the contact without a probe; both 204).
function creatingRow(store, operation, row) {
  return operation === 'create' || (operation === 'appendTo' && row != null && row === store.bindingCreatedRow);
}

function permissionIdentityRelationshipAllows(store, rule, row, identity, memo) {
  const relationship = rule.identityRelationship;
  const mapping = store.resolveMapping(relationship.entity);
  const identityId = relationship.entity === 'account' ? identity.accountId : (identity.contactId ?? identity.id);
  if (!identityId) return false;
  const person = memo.lookup(mapping.logicalName, mapping.idColumn, identityId);
  if (!person.length) return false;
  const people = new Set(person);
  return memo.related(row, relationship, mapping.logicalName, rule.entity).some((target) => people.has(target));
}

/**
 * How many levels below the top permission of its chain a Create without a parent is recorded for a signed-in visitor
 * (2026-12-24, two runs each). 'inactive' is a permission that is switched off.
 */
const UNBOUND_CREATE_LEVELS = { global: 1, contact: 1, account: 2, self: 2, inactive: 2 };
/**
 * The same for a visitor who is not signed in (2026-12-24, two runs), by POST /_api. Every permission of the chain gave the
 * visitor all rights.
 */
const ANONYMOUS_CREATE_LEVELS = { account: 2, self: 1 };
function createsWithoutSignIn(store, rule, identity) {
  if (identity.requestPart || store.enhancedAuthorization()) return false;
  if (store.observed?.parentScopeUnboundCreate) return false;
  const { scope, levels, chain = [] } = permissionChainTop(store, rule);
  return (
    levels <= (ANONYMOUS_CREATE_LEVELS[scope] ?? 0) &&
    chain.every(
      (permission) =>
        PERMISSION_OPERATIONS.every((operation) => grantsRight(permission, operation)) &&
        store.rules(permission.entity, 'read', identity).includes(permission),
    )
  );
}
// A Create whose row names no parent through a Parent-scope grant's lookup. The portal admits it in the recorded cases, and
// the scope then limits later reads and writes (dataverse-parity.md "Parent-scope create"). Any other chain still needs the
// parent. For a visitor who is not signed in: directly below an inactive permission and createsWithoutSignIn.
// observed.parentScopeUnboundCreate: parent-required refuses it, global-chain admits it under a Global root at any level, for
// every visitor, and under no other active root.
// Null: this rule decides nothing about the row.
function unboundParentCreate(store, operation, row, rule, identity) {
  const { from, intersect } = rule.relationship ?? {};
  if (rule.scope !== 'parent' || !from || intersect || !creatingRow(store, operation, row)) return null;
  if (field(row, from) != null) return null;
  const mode = store.observed?.parentScopeUnboundCreate;
  if (mode === 'parent-required') return false;
  if (belowInactiveParent(rule)) return true;
  const { scope, levels } = permissionChainTop(store, rule);
  if (scope === 'inactive') {
    if (!rule.observedOrphanAncestor) return null;
    // Opened by observed.tablePermissionOrphans: unrestricted, for every visitor and at any level.
    if (!rule.observedOrphanAncestor.recorded) return true;
  } else if (mode === 'global-chain') return scope === 'global' || null;
  // Recorded under standard authorization only.
  else if (store.enhancedAuthorization()) return null;
  if (isAnonymous(identity)) return createsWithoutSignIn(store, rule, identity) || null;
  return levels <= (UNBOUND_CREATE_LEVELS[scope] ?? 0) || null;
}
/**
 * The first permission above a Parent scope that has another one: its scope, how many levels it is above `rule`, and the
 * permissions from `rule` up to it.
 */
function permissionChainTop(store, rule) {
  const chain = [];
  let current = rule;
  while (current && (current.scope ?? 'global') === 'parent') {
    if (chain.includes(current)) return {};
    chain.push(current);
    if (belowInactiveParent(current)) return { scope: 'inactive', levels: chain.length };
    const parentId = current.parentPermissionId ?? current.parentId;
    current =
      parentId == null ? null : permissionRules(store).find((p) => p.enabled !== false && equal(p.id, parentId));
  }
  return current ? { scope: current.scope ?? 'global', levels: chain.length, chain: [...chain, current] } : {};
}

const observedContactPath = (store) =>
  store.observed?.enhancedReadGrants?.some((entry) => entry.state === 'missing') && store.enhancedAuthorization()
    ? contactLookupPaths(permissionRules(store))
    : undefined;

const isGlobal = (rule) => (rule.scope ?? 'global') === 'global';
function permissionParentAllows(store, rule, { row, identity, memo, nextChain, operation }) {
  const relationship = rule.relationship;
  if (!relationship?.entity || !relationship.from || !relationship.to)
    throw new DataError('Parent permission requires relationship entity/from/to');
  const mapping = store.resolveMapping(relationship.entity);
  return memo.related(row, relationship, mapping.logicalName, rule.entity).some((parent) =>
    store.allowed(
      mapping.logicalName,
      parentRight(operation, rule, {
        direct: nextChain.size === 1,
        signedIn: !isAnonymous(identity),
        contactPath: memo.contactPath,
      }),
      parent,
      identity,
      nextChain,
      rule.parentPermissionId ?? rule.parentId,
      memo,
    ),
  );
}

function runMutationObservers(store, event, details) {
  for (const observer of details.messageEvent ? [] : (store.mutationObservers ?? [])) {
    const matched = observer.matches ? observer.matches(clone(event)) : true;
    if (matched && typeof matched.then === 'function') {
      Promise.resolve(matched).catch(() => {});
      throw new DataError('Mutation observer matchers cannot return a promise.', 500, 'InvalidMutationObserver');
    }
    if (!matched) continue;
    store.ensureReadSnapshot();
    const result = observer.fn(clone(event));
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw new DataError('Mutation observers cannot return a promise.', 500, 'InvalidMutationObserver');
    }
  }
}

function selectProjectionItem(selected, state, kind, name) {
  safeName(name);
  if (kind === 'sections') {
    if (own(state, name)) selected[name] = state[name];
    return;
  }
  selected[kind] ??= {};
  if (own(state[kind], name)) selected[kind][name] = state[kind][name];
}

function alternateKeyMatchesNames(alternate, names) {
  const attributes = (alternate.attributes ?? alternate.keyAttributes ?? [])
    .map((name) => String(name).toLowerCase())
    .sort();
  return attributes.length === names.length && attributes.every((name, index) => name === names[index]);
}

/**
 * Whether the native-classic OData lane converts this portal read: a first-page collection query of $select, $filter,
 * $orderby and $count, or the keyed primary-key projection. The other shapes the hosted portal serves (keyed reads,
 * navigation collections, $expand with nested options, $top, odata.maxpagesize and continuation pages: hosted session
 * F1, API-02b, two runs) run the modeled pipeline, which applies the same table permissions row by row; only its backend
 * permission FetchXML is the local one. Navigation and lambda paths in $filter: DataStore#modeledODataNavigation.
 */
function nativeScalarODataRead(p, paging, options) {
  if (
    options.portalPrimaryKeyProjection === true &&
    typeof options.id === 'string' &&
    GUID_PATTERN.test(options.id) &&
    !paging &&
    !options.ids &&
    Object.keys(p).length === 1 &&
    Object.hasOwn(p, '$select')
  )
    return true;
  if (paging && (paging.offset !== 0 || paging.pageSize !== 5000 || paging.preferenceApplied)) return false;
  if (options.id != null || options.ids) return false;
  if (Object.keys(p).some((key) => !['$select', '$filter', '$orderby', '$count'].includes(key))) return false;
  return p.$count === undefined || ['true', 'false'].includes(p.$count);
}

/** Adds the setting behind a refusal of the native-classic OData lane; the text of a hosted refusal stays as recorded. */
function namesODataPipeline(error) {
  const setting = {
    ODataPermissionQueryUnsupported:
      'observed.odataPermissionQueryPipeline is "native-classic"; "modeled" answers such a read',
    PermissionGrantOrderUnqualified: 'observed.odataPermissionGrantOrder has the order',
  }[error.code];
  if (setting) error.message += ` (${setting}.)`;
  return error;
}

const dataverseFields = (options) => (options.dataverseWebApi ? options.metadata : null);

// The rows of a collection expansion as projectRow writes them.
function projectedChildren(store, ctx, spec, linked, includeKeys) {
  // Like the rows of the page, their children carry an unselected order column the first of them holds.
  // One query reads the children of every row, so the first child of the page decides for all of them.
  if (spec.orderColumn && spec.select && linked.length) spec.added ??= store.childOrderColumns(linked[0], spec);
  const columns = spec.added?.length ? [...spec.select, ...spec.added] : spec.select;
  return linked.map((item) => store.projectRow(ctx, spec.target, item, columns, spec.expand, includeKeys));
}

// The targets the intersect rows of one row reach, each once, in the order the rows reach them.
function joinedTargets(edges, targets, targetKey) {
  const out = [],
    seen = new Set();
  for (const edge of edges)
    for (const item of targets.get(targetKey(edge)) ?? [])
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
  return out;
}

// A table name with neither a mapping nor local rows: a site's virtual table, the owner of a standard collection name or a
// platform table ({ platform }).
function unmappedTable(store, entity) {
  const site = store.virtualTable(entity);
  if (site) return { logical: site.mapping.logicalName, mapping: site.mapping };
  const alias = standardCollectionOwner(store.state.mappings, entity);
  const platform = alias ? null : platformTable(entity);
  if (platform) return { platform };
  if (!alias) throw new DataError(`No mapping or local table for ${entity}`, 404, 'UnknownEntity');
  return { logical: alias, mapping: store.state.mappings[alias] };
}

// The key of the ETags of rows without a stored version (DataStore.etag), new in every process.
// One key for the threads of this process: a copy of the state in a worker (dataverse-read-workers.mjs) gives the same versions.
const ROW_VERSION_KEY = getEnvironmentData('paqvilo.rowVersionKey') ?? randomBytes(32);
setEnvironmentData('paqvilo.rowVersionKey', ROW_VERSION_KEY);

const hostEnded = () => new DataError('The host of this state has ended: the change is not saved.', 503, 'HostEnded');

export class DataStore {
  static {
    for (const name of storeOperationFields)
      Object.defineProperty(this.prototype, name, {
        configurable: true,
        get() {
          assertPluginExecutionActive(this);
          return storeOperationValue(this, name);
        },
        set(value) {
          assertPluginExecutionActive(this);
          setStoreOperationValue(this, name, value);
        },
      });
  }
  hasOperationContext() {
    return hasStoreOperationContext(this);
  }
  withOperationContext(fn, options) {
    assertPluginExecutionActive(this);
    return withStoreOperationContext(this, fn, options);
  }
  // A host that composes state in several stages can publish its first checkpoint with
  // its startup preset. A failed switch must preserve a previous file or its absence.
  #deferFirstCheckpoint;
  #callbackWrites;
  // Commits of the local Azure services keep an order of their own (serviceTransact).
  #serviceQueue = Promise.resolve();
  #servicesQueued = 0;
  // Held while a commit is written and published: two transactions that ran beside each other commit one after the other.
  #commitHold = null;
  // The transaction that changes the committed state in place, until something has to commit beside it.
  #inPlace = null;
  // Commits that may have changed more than the part of the services.
  #recordCommits = 0;
  // The owning simulator ends saves before releasing its file, or sooner if finishWrites() gives up.
  #transactionsEnded = 0;
  #transactionsStarted = 0;
  #savesEnded = false;
  // How to end each wait for a row (#waitForRow), and why a new one ends at once (refuseRowWaits).
  #rowWaits = new Set();
  #rowWaitRefusals = new Set();
  #pendingSaves = new Set();
  // Those who keep a copy of the committed state (followCommits).
  #followers = new Set();
  // What the journal holds until the host's start completes (startup-baseline.mjs), and whether a stage left its save
  // to a later one.
  #startup = null;
  #startupUnsaved = false;
  #startupDelta = null;
  // Tables whose rows changed in memory only (transact `derivedTables`): the file still has other rows at their positions.
  #unsavedTables = new Set();
  #compaction = null;
  /** @type {Promise<void> | null} */
  #compacting = null;
  #compactionTimer = null;
  #compactionDeferred = false;
  #compactionStopped = false;
  constructor({
    file = null,
    state = emptyState(),
    presetLibrary = builtinPresets,
    platform = state?.simulator?.platformDefaults,
    persistence,
    storageAdapter = null,
    clock = systemClock,
    ids = systemIds,
    unpublished = false,
    deferFirstCheckpoint = false,
    ownedState = false,
    // Reports a lock left after a successful save or reclaimed from an ended writer. Reclaims are kept in lockRecoveries.
    onLockRecovery = null,
    // Receives a STATE_COMPACTION_FAILED diagnostic when an idle rewrite of the state file fails, once until one succeeds.
    onCompactionFailure = null,
    ...unknown
  } = {}) {
    assertKnownOptions('new DataStore(options)', unknown, [
      'file',
      'state',
      'presetLibrary',
      'platform',
      'persistence',
      'storageAdapter',
      'clock',
      'ids',
      'unpublished',
      'deferFirstCheckpoint',
      'ownedState',
      'onLockRecovery',
      'onCompactionFailure',
    ]);
    this.file = file;
    this.onLockRecovery = onLockRecovery;
    this.onCompactionFailure = onCompactionFailure;
    this.lockRecoveries = [];
    // The record pipeline's time and GUID source (runtime-clock.mjs); createOrganizationRuntime shares it with its API.
    this.clock = clock;
    this.ids = ids;
    this.unpublished = unpublished;
    if (deferFirstCheckpoint && !unpublished)
      throw new Error('Only an unpublished store can defer its first checkpoint.');
    this.#deferFirstCheckpoint = deferFirstCheckpoint;
    this.presetLibrary = presetLibrary;
    this.platformConfig = platformConfig(platform);
    // Hosts can adopt an already-detached composition result. Ordinary callers
    // retain the constructor's detached-input contract.
    this.state = normalizeState(state, this.presetLibrary, this.platformConfig, ownedState);
    this.persistedDigest = null;
    this.persistenceOptions = persistence;
    this.storageAdapter = storageAdapter;
    this.storage = file ? new StateStorage(file, persistence) : null;
    this.queue = Promise.resolve(); // NOSONAR: constructor timing must not change
    // Advances with every committed change (transact), so consumers such as OData
    // paging can bind to the data without digesting the whole state per request.
    this.revision = 0;
    this.definitionCommits = 0;
    // The transactions that failed: their rows were put back, as they were or as copies.
    this.rollbacks = 0;
    // The reads that followed more than the committed state (noteOutsideRead).
    this.outsideReads = 0;
    this.isolatedCount = 0;
    // The rows that a portal Web API request creates (ownerlessCreate).
    this.webApiCreatedRows = new WeakSet();
    trackWork(this);
  }
  /**
   * The work done so far, for tests that bound an operation by its work instead of its time: rowsVisited (rows iterated
   * by table scans and index builds) and indexLookups (key-index probes). A copy: callers cannot change the counts.
   */
  get work() {
    return { ...workOf(this) };
  }
  // Only isolated transactions (see transact) divert reads and writes of `state` to
  // a private working copy, and only inside their own async context. Everything else
  // reads and writes the committed copy, so the default path is unchanged.
  get state() {
    assertPluginExecutionActive(this);
    if (this.isolatedCount) {
      const frame = transactionFrameOf(this);
      if (frame?.store === this && frame.working) return frame.working;
    }
    return this._state;
  }
  set state(value) {
    assertPluginExecutionActive(this);
    const frame = transactionFrameOf(this);
    if (frame && value !== this.state) frame.replaced = true;
    if (frame?.working) frame.working = value;
    else this._state = value;
  }
  /**
   * A key that changes whenever the data a query reads may have changed: committed
   * store changes and a new site-table provider value (a reloaded portal).
   */
  dataRevision() {
    const site = this.virtualTables?.() ?? null;
    if (site !== this.siteTablesSeen) {
      this.siteTablesSeen = site;
      this.siteRevision = (this.siteRevision ?? 0) + 1;
    }
    return `${this.revision}.${this.siteRevision ?? 0}`;
  }
  /**
   * A key that changes whenever a commit may have changed one of `tables` (or the site tables, or the
   * state graph itself). Incremental row transactions name the tables they touched; any other commit
   * advances every table. Derived indexes (security) rebuild only when their own tables change.
   */
  tablesRevision(tables) {
    const site = this.dataRevision().split('.')[1];
    const state = identityOf(this.state);
    if (this.tablesStateSeen !== state) {
      this.tablesStateSeen = state;
      this.tableEpoch = (this.tableEpoch ?? 0) + 1;
    }
    let key = `${this.tableEpoch ?? 0}.${site}`;
    for (const table of tables) key += `.${this.tableRevisions?.get(table) ?? 0}`;
    return key;
  }
  /**
   * A key that changes whenever the definitions of tables, forms, views, flows and steps may have changed: every commit but
   * one that is proven to have changed only rows of business tables and records of runs (#changedOnlyRows). No definition is
   * read from those.
   */
  definitionsRevision() {
    return `${this.definitionCommits}.${this.dataRevision().split('.')[1]}`;
  }
  /**
   * The definitions of the state this caller reads, as a key for what is derived of them: null while a transaction may be
   * changing that state, so that only the committed definitions have one. A read that wrote nothing yet reads those.
   */
  definitionsKey() {
    const committed = this.#settling || !this.transactionPending() || this.isUnmodifiedRead();
    return committed ? this.#committedDefinitions() : null;
  }
  // What derives something again on the committed definitions, before the next transaction can change them.
  #whenSettled = new Set();
  #settling = false;
  /**
   * For a memo that derived something of the definitions inside a transaction, where nothing may be kept: `derive` runs
   * once, on the committed definitions, before the next transaction begins, so that one finds them derived. Its failure
   * is left to the next reader.
   */
  whenSettled(derive) {
    this.#whenSettled.add(derive);
  }
  #settleDefinitions() {
    if (!this.#whenSettled.size) return;
    const waiting = [...this.#whenSettled];
    this.#whenSettled.clear();
    this.#settling = true;
    try {
      for (const derive of waiting)
        try {
          derive();
        } catch {
          /* the next reader derives it again and reports the failure */
        }
    } finally {
      this.#settling = false;
    }
  }
  #committedDefinitions() {
    return `${this.definitionsRevision()}|${identityOf(this.state)}`;
  }
  /**
   * Advance revision after a commit; `tables` names what an incremental commit touched (null: anything), `onlyRows` says
   * that it changed no definition.
   */
  committed(tables = null, { onlyRows = false } = {}) {
    this.revision++;
    if (!onlyRows) this.definitionCommits++;
    // The embedding server's observer (server.mjs: a visitor read that committed data is not dispatched again).
    this.onCommitted?.();
    if (tables === null) {
      this.tableEpoch = (this.tableEpoch ?? 0) + 1;
      this.#unnamedCommit = this.revision;
      return;
    }
    this.tableRevisions ??= new Map();
    for (const table of tables) {
      this.tableRevisions.set(table, (this.tableRevisions.get(table) ?? 0) + 1);
      this.#tableCommits.set(table, this.revision);
    }
  }
  // The revision of the last commit to each table, and of the last one that named no tables.
  #tableCommits = new Map();
  #unnamedCommit = 0;
  /** The tables written after `revision`, by name; none when a commit since then did not name its tables. */
  #tablesCommittedSince(revision) {
    if (this.#unnamedCommit > revision) return [];
    return [...this.#tableCommits]
      .filter(([, last]) => last > revision)
      .map(([table]) => table)
      .sort((a, b) => a.localeCompare(b));
  }
  /**
   * `prepare(state)` sees the loaded state before it is validated and answers `{ state, save }`: the state to use, and
   * whether to write it back (pack-rules.mjs brings stored pack rules in line with the loaded packs there). It
   * must not change the state it is given. `importDiagnostics` are the findings about the current sources: those of an
   * earlier start are not taken from the file.
   */
  async init({
    restoredState,
    restoredStorage,
    importDiagnostics = [],
    prepare = (state) => ({ state, save: false }),
    ...unknown
  } = {}) {
    assertKnownOptions('store.init(options)', unknown, [
      'restoredState',
      'restoredStorage',
      'importDiagnostics',
      'prepare',
    ]);
    const restore = (loaded) => {
      const prepared = prepare(loaded);
      const state = withFindings(prepared.state, importDiagnostics);
      this.state = normalizeState(state, this.presetLibrary, this.platformConfig, true);
      return prepared.save;
    };
    if (this.storageAdapter) {
      if (restore(await this.storageAdapter.load(this.state))) await this.save();
      return this;
    }
    if (this.file) await this.restoreFile(restore, { restoredState, restoredStorage });
    return this;
  }
  /** Load the state file through `restore`, or write the initial state when there is none. */
  async restoreFile(restore, { restoredState, restoredStorage }) {
    this.ensureStorage();
    // A lock left by a writer that has ended is reclaimed (and reported) at start; any other lock stays.
    await recoverWriterLock(this.file, { onReclaim: (entry) => this.reportLockRecovery(entry) });
    try {
      if (restoredState !== undefined) {
        if (!(restoredStorage instanceof StateStorage) || restoredStorage.file !== this.file)
          throw new TypeError('Restored state must use this file storage.');
        await restoredStorage.assertUnchanged();
        this.storage = restoredStorage;
      }
      const loaded = restoredState ?? (await this.storage.load());
      // Before anything changes the state: the first stage of a start then writes what it changed, once.
      this.storage.noteSections(loaded);
      this.#openStartupBaseline(loaded);
      const changed = restore(loaded);
      this.persistedDigest = this.storage.digest;
      if (this.storage.recordSession) this.recordSession = this.storage.recordSession;
      if (changed) await this.#saveRestored();
    } catch (error) {
      // A missing state file is the only "no saved state yet" case; missing record pages are not.
      if (error.code !== 'ENOENT' || fsSync.existsSync(this.file)) throw error;
      this.persistedDigest = null;
      await this.save();
    }
  }
  /**
   * What `prepare` changed is saved at once, but a store that a host still composes leaves it to the stages of the
   * start: a start that is refused has then changed nothing in the file. A journal is compared with the state that was
   * loaded; the digest of a plain JSON file is one no state has, so the first stage that saves writes the file.
   */
  async #saveRestored() {
    if (!this.unpublished) return this.save();
    this.#startupUnsaved = true;
    if (!this.#startup) this.startupDigest = { file: this.file, digest: this.persistedDigest, value: NO_FINGERPRINT };
  }
  recordContext() {
    const now = (this.clock ?? systemClock).now();
    return {
      records: recordSources(() => this.ensureRecordSession()),
      // How the rows of a preset or dataset get their dates (record-date-seeds.mjs).
      time:
        this.recordDates?.seedTime(now) ??
        createSeedTime(
          { store: this, calendar: createTimeCalendar({ zone: this.querySettings().timeZoneOffsetMinutes }) },
          now,
        ),
    };
  }
  ensureRecordSession() {
    if (!this.recordSession) {
      const directory = this.file
        ? resolve(this.file) + '.records'
        : fsSync.mkdtempSync(join(tmpdir(), 'paqvilo-record-state-'));
      this.recordSession = new RecordPageSession(directory, { stateOwner: this.file ?? undefined });
      if (!this.file) {
        this.temporaryRecordDirectory = this.recordSession.directory;
        if (!temporaryRecordDirectories.size) process.once('exit', removeTemporaryRecordDirectories);
        temporaryRecordDirectories.set(this.temporaryRecordDirectory, new WeakRef(this.recordSession));
      }
    }
    return this.recordSession;
  }
  /** Only the simulator that owns this store ends its writes. A shared host and an embedded store may outlive a drain. */
  async closeHostStorage() {
    this.refuseRowWaits();
    if (!this.#savesEnded && this.transactionPending()) await this.finishWrites();
    this.#savesEnded = true;
    // A manual compact or save can still be publishing outside the transaction queues.
    if (this.#commitHold) await this.#commitHold.promise;
    if (this.#pendingSaves.size) await Promise.allSettled(this.#pendingSaves);
    this.closeRecordStorage();
  }
  closeRecordStorage() {
    this.#endCompaction();
    this.#closeStartupBaseline();
    clearInterval(this.recordRetirementTimer);
    this.recordRetirementTimer = null;
    const errors = [];
    for (const session of new Set([
      this.recordSession,
      this.storage?.recordSession,
      ...(this.retiredRecordSessions ?? []),
    ]))
      try {
        session?.close();
      } catch (error) {
        errors.push(error);
      }
    // Retain every owner for a retry and keep temporary files while any handle
    // failed to close. One failure must not strand later sessions and leases.
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Record storage sessions failed to close');
    this.retiredRecordSessions?.clear();
    this.recordSession = null;
    if (this.temporaryRecordDirectory) {
      const directory = this.temporaryRecordDirectory;
      if (!ownedTemporaryRecordDirectory(directory))
        throw new Error('Temporary record directory is outside its owned root');
      fsSync.rmSync(directory, { recursive: true, force: true });
      this.temporaryRecordDirectory = null;
      temporaryRecordDirectories.delete(directory);
      if (!temporaryRecordDirectories.size) process.off('exit', removeTemporaryRecordDirectories);
    }
  }
  /** Release record pages and remove a temporary record directory (closeRecordStorage). A request that waits for a row ends. */
  close() {
    this.refuseRowWaits();
    this.closeRecordStorage();
  }
  /**
   * Run `fn(lease)` once earlier transactions settle; no transaction starts until
   * it does. A transaction requested meanwhile first calls `lease.onContention()`
   * once, synchronously, so `fn` can copy what it still reads from live state
   * and settle; `lease.contended` is already true if that request preceded `fn`.
   */
  readLease(fn) {
    const lease = { contended: false, onContention: null };
    this.readLeases ??= new Set();
    this.readLeases.add(lease);
    const run = this.queue.then(() => fn(lease)).finally(() => this.readLeases.delete(lease));
    this.queue = run.catch(() => {});
    return run;
  }
  contendReadLeases() {
    for (const lease of this.readLeases ?? [])
      if (!lease.contended) {
        lease.contended = true;
        lease.onContention?.();
      }
  }
  /**
   * Stream a detached, consistent JSON export to `consume(chunks)` (an iterable of
   * strings) without a second copy of plain tables. Sections are copied and paged
   * tables forked; plain rows are encoded in place under a read lease. A
   * transaction requested meanwhile first copies the rows not yet encoded, then
   * runs while the export continues from that copy. `adjust(sections)` may edit
   * the copied sections; `project` is the jsonChunks projection. `external()` opens the bytes a storage provider holds
   * for this state (dataverse-storage-routing.mjs openExport): the export then carries them inline, and `chunks` is an
   * asynchronous iterable.
   */
  exportState(consume, { adjust, project, external: openExternal } = {}) {
    let writing,
      external = null;
    return this.readLease(async (lease) => {
      // An export is a portable checkpoint. Keep launch-only service settings out of it too.
      const state = this.companionScope?.project?.(this.state) ?? this.state;
      const { tables = {}, ...rest } = state,
        sections = cloneStateData(rest, { forkTables: true }),
        order = Object.keys(state),
        sources = Object.entries(tables).map(([name, rows]) => ({
          name,
          rows: pagedRecordsOf(rows) ? pagedRecordsOf(rows).fork() : rows,
          live: !pagedRecordsOf(rows),
          offset: 0,
        }));
      this.snapshotRevisions ??= new WeakMap();
      this.snapshotRevisions.set(sections, this.revision);
      adjust?.(sections);
      external = openExternal?.() ?? null;
      let table = 0,
        row = 0,
        failure = null;
      // Copy every row not yet encoded: the rest of the current table and all later ones.
      const detach = () => {
        for (let index = table; index < sources.length; index++) {
          const source = sources[index];
          if (!source.live) continue;
          const from = index === table ? row : 0;
          source.rows = cloneStateData(source.rows.slice(from));
          source.offset = from;
          source.live = false;
        }
      };
      const options = project ? { project } : {};
      /* NOSONAR: single-pass routine, splitting it would change shared state */ function* chunks() {
        let text = '{',
          first = true;
        // A copy that failed during contention ends the export at its next chunk.
        const flush = function* () {
          yield text;
          text = '';
          if (failure) throw failure;
        };
        const append = function* (encoded) {
          for (const chunk of encoded) {
            text += chunk;
            if (text.length >= 65536) yield* flush();
          }
        };
        const member = function* (key, value) {
          const encoded = jsonChunks(value, options),
            head = encoded.next();
          // A section that encodes to nothing (undefined) is omitted, as in JSON.
          if (head.done) return;
          text += (first ? '' : ',') + JSON.stringify(key) + ':';
          first = false;
          yield* append([head.value]);
          yield* append(encoded);
        };
        // An item without the members its storage provider holds; those follow as a function, which the reader awaits.
        const detached = function* ({ rest, load }) {
          const encoded = [...jsonChunks(rest, options)].join('');
          text += encoded.slice(0, -1);
          yield* flush();
          yield async () => (encoded === '{}' ? '' : ',') + JSON.stringify(await load()).slice(1);
        };
        // The Dataverse section, whose files may be held by a storage provider.
        const dataverse = function* (section) {
          text += (first ? '' : ',') + '"dataverse":{';
          first = true;
          const { files = {}, ...others } = section;
          for (const [name, value] of Object.entries(others)) yield* member(name, value);
          text += (first ? '' : ',') + '"files":{';
          first = true;
          for (const [id, entry] of Object.entries(files)) {
            const held = external.file(entry);
            if (!held) {
              yield* member(id, entry);
              continue;
            }
            text += (first ? '' : ',') + JSON.stringify(id) + ':';
            first = false;
            yield* detached(held);
          }
          text += '}}';
          first = false;
        };
        for (const key of order) {
          if (key !== 'tables') {
            if (external && key === 'dataverse' && sections.dataverse?.files) yield* dataverse(sections.dataverse);
            else if (Object.hasOwn(sections, key)) yield* member(key, sections[key]);
            continue;
          }
          text += (first ? '' : ',') + '"tables":{';
          first = false;
          for (table = 0; table < sources.length; table++) {
            const source = sources[table];
            text += (table ? ',' : '') + JSON.stringify(source.name) + ':';
            const routed = external?.tables.has(source.name);
            if (pagedRecordsOf(source.rows) && !routed) yield* append(jsonChunks(source.rows, options));
            else {
              const length = source.offset + source.rows.length;
              text += '[';
              for (row = 0; row < length; row++) {
                const stored = source.rows[row - source.offset],
                  held = routed ? external.row(source.name, stored) : null;
                if (row) text += ',';
                if (held) yield* detached(held);
                else text += [...jsonChunks(stored, options)].join('') || 'null';
                if (text.length >= 65536) yield* flush();
              }
              text += ']';
            }
          }
          table = sources.length;
          text += '}';
        }
        yield text + '}';
      }
      async function* loaded() {
        for (const chunk of chunks()) yield typeof chunk === 'function' ? await chunk() : chunk;
      }
      let released;
      const contention = new Promise((resolve) => (released = resolve));
      lease.onContention = () => {
        // The requesting transaction is unrelated to this export and never sees its failure.
        try {
          detach();
        } catch (error) {
          failure = error;
        }
        released();
      };
      if (lease.contended) lease.onContention();
      writing = consume(external ? loaded() : chunks());
      await Promise.race([writing, contention]);
    })
      .then(() => writing)
      .finally(() => external?.close());
  }
  snapshot(projection, options) {
    const source = projection === undefined ? this.state : this.projectionOf(projection);
    const snapshot = cloneStateData(source, options);
    this.snapshotRevisions ??= new WeakMap();
    this.snapshotRevisions.set(snapshot, this.revision);
    return snapshot;
  }
  /** The live (uncopied) sections, tables and mappings a snapshot projection names. Callers must not mutate it. */
  projectionOf(projection) {
    if (!projection || typeof projection !== 'object' || Array.isArray(projection))
      throw new DataError('Snapshot projection must name sections, tables or mappings');
    const selected = {};
    for (const [kind, names] of Object.entries(projection)) {
      if (!['sections', 'tables', 'mappings'].includes(kind) || !Array.isArray(names))
        throw new DataError('Invalid snapshot projection');
      for (const name of names) selectProjectionItem(selected, this.state, kind, name);
    }
    return selected;
  }
  // Provenance is local to this store and never serialized into state files.
  snapshotRevision(snapshot) {
    return this.snapshotRevisions?.get(snapshot);
  }
  snapshotDigest() {
    return stateDigest(this.state);
  }
  tableCounts() {
    return Object.fromEntries(untrackedEntries(this.state.tables ?? {}).map(([name, rows]) => [name, rows.length]));
  }
  summary() {
    const selected = this.snapshot({
      sections: ['version', 'settings', 'simulator', 'mappings', 'permissions', 'plugins'],
      tables: ['contact'],
    });
    selected.presets = Object.fromEntries(
      Object.entries(this.state.presets ?? {}).map(([id, preset]) => [
        id,
        {
          name: preset.name,
          description: preset.description,
          userConfigured: preset.userConfigured,
          builtin: preset.builtin,
          builtinVersion: preset.builtinVersion,
          configurationPreset: preset.configurationPreset,
        },
      ]),
    );
    selected.tableCounts = this.tableCounts();
    return selected;
  }
  async save({ checkpoint = false, ...unknown } = {}) {
    assertKnownOptions('store.save(options)', unknown, ['checkpoint']);
    assertPluginExecutionActive(this);
    let pending;
    try {
      if (this.#savesEnded) throw hostEnded();
      if (this.#deferFirstCheckpoint) return;
      const frame = transactionFrameOf(this);
      if (frame?.store === this && frame.initializing && !frame.closed && (!frame.committing || frame.deferSave))
        return;
      pending = this.#saveState(this.state, { checkpoint });
      this.#pendingSaves.add(pending);
      return await pending;
    } catch (error) {
      // A failed publication is never a business rejection. In particular it
      // must not retry and retain elastic/independent writes in the catch path.
      if (error && typeof error === 'object' && Object.isExtensible(error)) {
        error.persistenceFailure = true;
        throw error;
      }
      throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), { persistenceFailure: true });
    } finally {
      this.#pendingSaves.delete(pending);
    }
  }
  /** A plain view of `state` as the file keeps it: without launch-only values and findings made again at every start. */
  #keptState(state) {
    const plain = untracked(state);
    return durableState(this.companionScope?.project?.(plain) ?? plain);
  }
  // The row operations of the current transaction, and its changed sections as `state` (#keptState) holds them.
  async *#rowOperations(state) {
    const transaction = this.rowTransaction;
    for await (const entry of transaction.changes()) {
      if (entry.op !== 'section') {
        yield entry;
        continue;
      }
      // A projected section (companionScope) is not the one the transaction began on.
      const value = state[entry.key],
        projected = Boolean(this.companionScope?.project) && value !== entry.value,
        before = projected ? undefined : transaction.sectionBefore(entry.key);
      yield* sectionDelta(entry.key, before, value, this.storage.sections);
    }
  }
  /**
   * Copies what the committed state still shares with a transaction that runs on (PartView): a commit beside it writes
   * whole tables, and the transaction may change them meanwhile. True when there was such a transaction.
   */
  #settleReaders() {
    const state = this._state,
      shared = [state, state.tables, state.mappings, state.dataverse, state.simulator].filter(isReadersContainer);
    for (const container of shared) for (const name of Object.keys(container)) Reflect.get(container, name);
    return shared.length > 0;
  }
  /** `operations` with the tables that an earlier commit left unsaved written whole, as `state` holds them now. */
  async *#withUnsavedTables(operations, state) {
    const unsaved = [...this.#unsavedTables].filter((table) => Object.hasOwn(state.tables, table));
    yield* journalEntries(unsaved.map((table) => ({ op: 'replace-table', table, rows: state.tables[table] })));
    for await (const entry of operations) if (!unsaved.includes(entry.table)) yield entry;
  }
  // Asked for while a start is not complete, which can save the stage later, with another transaction.
  #wholeSaveDue = false;
  /** The transaction in progress, with those around it, writes the state whole. */
  #requireCheckpoint() {
    for (let boundary = this.pluginRollbackBoundary; boundary; boundary = boundary.parent) boundary.checkpoint = true;
    this.#wholeSaveDue ||= this.unpublished;
  }
  /** The journal operations of the commit in progress, or null when it writes a checkpoint. */
  #journalOperations(state) {
    if (this.#wholeSaveDue || this.pluginRollbackBoundary?.checkpoint) return null;
    if (!this.storage.journal) return null;
    const rows = this.rowTransaction;
    // Until a start completes, only its baseline knows what the file holds.
    if (!this.#startup) {
      // A row journal of the projected variable table names rows the file does not hold.
      if (rows && !(this.companionScope?.project && rows.touchedTables().has('environmentvariablevalue')))
        return this.#rowOperations(state);
      if (!this.#deltaBaseline()) return null;
    }
    const changes =
      this.#startupDelta ??
      stateDelta(this.#keptState(this.#startup?.view() ?? this.#deltaBaseline()), state, {
        file: this.storage.sections,
      });
    // An empty callback without options saves what was written to the state outside a transaction: only a checkpoint can.
    if (!changes.length && !this.#startup && this.pluginRollbackBoundary?.graph) return null;
    this.deltaTables = deltaTables(changes);
    return journalEntries(changes);
  }
  // A committing transaction that did not journal its rows still knows the durable state it began on: its persistence
  // backup. A replacement of the state (a preset, an import) has none to compare.
  #deltaBaseline() {
    const boundary = this.pluginRollbackBoundary;
    if (!boundary?.deltaCommit || !boundary.persistenceBackup || transactionFrameOf(this)?.store !== this) return null;
    if (boundary.graph && boundary.graph !== this.state) return null;
    return backupView(boundary.persistenceBackup);
  }
  // The state file whose folder this store made, and where the pages of its record tables belong (#recordDirectory).
  #saveTarget = null;
  /**
   * Makes the folder of the state file and answers the real path of `<file>.records` beside it, once per file: every
   * journaled commit asks. `again`: the folder was removed meanwhile.
   */
  async #recordDirectory({ again = false } = {}) {
    const target = resolve(this.file);
    if (!again && this.#saveTarget?.file === target) return this.#saveTarget.recordDirectory;
    await mkdir(dirname(this.file), { recursive: true });
    const intendedRecords = target + '.records';
    const recordDirectory = fsSync.existsSync(intendedRecords)
      ? fsSync.realpathSync.native(intendedRecords)
      : join(fsSync.realpathSync.native(dirname(intendedRecords)), basename(intendedRecords));
    this.#saveTarget = { file: target, recordDirectory };
    return recordDirectory;
  }
  /* `live` is the graph the store goes on with when `liveState` is a copy of it for the file. */
  /* NOSONAR */ async #saveState(
    liveState = this.state,
    { compaction = null, checkpoint = compaction !== null, live = liveState } = {},
  ) {
    if (this.storageAdapter || this.#unsavedTables.size) this.#settleReaders();
    const selectedState = this.#keptState(liveState);
    if (this.storageAdapter) {
      const started = performance.now();
      // An unpromoted row transaction names the tables it wrote, so the adapter rehashes only those.
      await this.storageAdapter.save(
        selectedState,
        this.rowTransaction && !this.rowTransaction.promoted ? { tables: this.rowTransaction.touchedTables() } : {},
      );
      this.recordSave(performance.now() - started, 'simulation');
      return;
    }
    if (!this.file) return;
    this.ensureStorage();
    const saveStarted = performance.now();
    const recordDirectory = await this.#recordDirectory();
    // A store that created pages before a state file was bound (an in-memory
    // session) moves them next to the file on its first save.
    if (this.recordSession && this.recordSession.directory !== recordDirectory) {
      await this.storage.assertUnchanged();
      const migrated = await compactRecordGraph(selectedState, recordDirectory, { stateOwner: this.file });
      if (!migrated) {
        // No published table uses the foreign session. Later tables start in
        // the file's own directory instead of being migrated on every save.
        this.retiredRecordSessions ??= new Set();
        this.retiredRecordSessions.add(this.recordSession);
        this.recordSession = null;
        this.scheduleRecordRetirement();
      } else {
        const previous = this.recordSession;
        // Point the manager at its unpublished destination for this recursive
        // save; the state graph itself remains on the preceding live pages.
        this.recordSession = migrated.session;
        let published = false;
        try {
          await this.#saveState(migrated.state, { compaction, checkpoint, live: liveState });
          published = migrated.publish();
          if (published) {
            this.storage.recordSession = migrated.session;
            this.retiredRecordSessions ??= new Set();
            this.retiredRecordSessions.add(previous);
            this.scheduleRecordRetirement();
            return;
          }
        } finally {
          if (!published) {
            this.recordSession = previous;
            migrated.session.close();
          }
        }
        // Records changed while the copy was saved: copy the live tables again.
        return this.#saveState(liveState, { compaction, checkpoint });
      }
    }
    // The writer lock (transactional-files.mjs) names this process; a lock whose writer has ended is reclaimed first.
    let lock, temp;
    let writeFailed = false;
    let writeFailure;
    let cleanupFailure;
    try {
      await (async () => {
        const takeLock = () => takeWriterLock(this.file, { onReclaim: (entry) => this.reportLockRecovery(entry) });
        const taken = await takeLock().catch(async (error) => {
          // The folder was removed since an earlier save made it: it is made again, as before every save, then the lock.
          if (error.code !== 'ENOENT' || fsSync.existsSync(dirname(resolve(this.file)))) throw error;
          await this.#recordDirectory({ again: true });
          return takeLock();
        });
        if (taken.busy) throw new DataError(writerLockBusyMessage(taken.busy), 409, 'StateConflict');
        lock = taken;
        // Named by the lock's owner, so a reclaim of this lock discards exactly this unpublished checkpoint.
        temp = lockCompanion(this.file, lock.owner, 'tmp');

        await this.storage.assertUnchanged();
        this.deltaTables = null;
        const changes = checkpoint ? null : this.#journalOperations(selectedState),
          operations = changes && this.#withUnsavedTables(changes, selectedState);
        // A journal that may not grow further asks for a checkpoint (StateStorage#limitBytes).
        if (operations && (await this.storage.appendChanges(operations, { state: selectedState })) !== false) {
          this.#unsavedTables.clear();
          this.persistedDigest = this.storage.digest;
          this.recordSave(performance.now() - saveStarted, 'journal');
          return;
        }
        const whole = this.#settleReaders() ? this.#keptState(liveState) : selectedState;
        const prepared = await this.storage.prepareCheckpoint(temp, whole, { signal: compaction });
        await waitOutSharingHold(this.file, async () => {
          compaction?.throwIfAborted();
          // Recheck immediately before every replacement to catch non-cooperating edits
          // made while the temporary snapshot was being prepared or another program held the file.
          await this.storage.assertUnchanged();
          await this.storage.keepOriginal();
          await rename(temp, this.file);
        });
        syncDirectory(dirname(this.file));
        await this.storage.checkpointCommitted(prepared);
        this.#wholeSaveDue = false;
        this.#unsavedTables.clear();
        this.persistedDigest = this.storage.digest;
        if (compaction) this.lastCompaction = { durationMs: performance.now() - saveStarted };
        else this.recordSave(performance.now() - saveStarted, 'checkpoint');
      })();
    } catch (error) {
      writeFailed = true;
      writeFailure = error;
    } finally {
      if (temp) await rm(temp, { force: true }).catch(() => {});
      // Remove only the lock this save created; another process's lock is never removed here.
      if (lock)
        try {
          await releaseWriterLock(this.file, lock);
        } catch (error) {
          cleanupFailure = error;
        }
    }
    if (writeFailed && cleanupFailure) {
      throw new AggregateError([writeFailure, cleanupFailure], 'Local state save and lock cleanup failed', {
        cause: writeFailure,
      });
    }
    if (writeFailed) throw writeFailure;
    // The write is durable. Rolling memory back here would make the next update start from an older state.
    if (cleanupFailure)
      this.#reportLockWarning({
        code: 'WRITER_LOCK_RELEASE_FAILED',
        severity: 'warning',
        lock: this.file + '.lock',
        message: `Saved ${this.file}, but could not release ${this.file}.lock (${cleanupFailure.code ?? 'I/O error'}). The next write or restart will try to reclaim it.`,
      });
    // An isolated transaction saves its working copy, which replaces the committed state only after the save.
    this.#openStartupBaseline(live);
    this.#scheduleCompaction();
  }
  /**
   * Until the start completes, every stage and save is compared with what the file holds: from here on, `state`. A plain
   * JSON file has no journal to add to; its stages compare digests (transact).
   */
  #openStartupBaseline(state) {
    this.#startup?.close();
    this.#startup =
      this.unpublished && this.storage?.journal
        ? new StartupBaseline(state, { ...this.#tracking(), copy: (whole) => this.copyState(whole) })
        : null;
  }
  #closeStartupBaseline() {
    this.#startup?.close();
    this.#startup = null;
  }
  #tracking() {
    return {
      clone: clonePrivateState,
      equal: privateRecordEqual,
      count: (kind, value) => this.countBackupCopy(kind, value),
    };
  }
  /**
   * A journal grows with every commit. Once its transactions take half the bytes they may, the checkpoint is rewritten
   * in an idle moment, without holding the process open. A transaction requested meanwhile ends the rewrite and runs.
   */
  #scheduleCompaction() {
    if (this.#compactionTimer || this.#compactionStopped || this.unpublished || !this.storage?.compactionDue) return;
    if (isStarting()) {
      if (this.#compactionDeferred) return;
      this.#compactionDeferred = true;
      void afterStart(() => {
        this.#compactionDeferred = false;
        this.#scheduleCompaction();
      });
      return;
    }
    const started = this.#transactionsStarted;
    this.#compactionTimer = setTimeout(() => {
      this.#compactionTimer = null;
      // A write since then, also one that has ended, starts the idle time again: a pause between the writes of a flow is not
      // an idle moment, and the next of them would end a rewrite that has already copied the sections of the state.
      if (this.transactionPending() || started !== this.#transactionsStarted) this.#scheduleCompaction();
      else this.#compacting = this.#compactWhenIdle();
    }, this.storage.compactionIdleMs);
    this.#compactionTimer.unref();
  }
  async #compactWhenIdle() {
    const controller = new AbortController();
    this.#compaction = controller;
    try {
      await this.readLease(async (lease) => {
        lease.onContention = () => controller.abort();
        if (lease.contended) controller.abort();
        await this.#holding(async () => {
          controller.signal.throwIfAborted();
          if (this.storage?.compactionDue) await this.#saveState(this._state, { compaction: controller.signal });
        });
      });
      this.compactionError = null;
    } catch (error) {
      // The journal stays valid and complete. A changed or locked file is reported by the next write that meets it.
      if (controller.signal.aborted) this.#scheduleCompaction();
      else this.#compactionFailed(error);
    } finally {
      this.#compaction = null;
    }
  }
  #compactionFailed(error) {
    const repeated = Boolean(this.compactionError);
    this.compactionError = error;
    if (repeated) return;
    try {
      this.onCompactionFailure?.({
        code: 'STATE_COMPACTION_FAILED',
        severity: 'warning',
        file: this.file,
        message: `The state file ${this.file} could not be rewritten in an idle moment (${error.message}). Its journal is complete and nothing is lost, but the file keeps growing until a rewrite succeeds; it is tried again after the next write.`,
      });
    } catch {
      /* observer only */
    }
  }
  /** Ends idle compaction for good and waits for one in progress; a host awaits it before it closes the store. */
  async stopCompaction() {
    this.#compactionStopped = true;
    this.#endCompaction();
    await this.#compacting;
  }
  #endCompaction() {
    clearTimeout(this.#compactionTimer);
    this.#compactionTimer = null;
    this.#compaction?.abort();
  }
  reportLockRecovery(entry) {
    this.lockRecoveries.push(entry);
    this.#reportLockWarning(entry);
  }
  #reportLockWarning(entry) {
    try {
      this.onLockRecovery?.(entry);
    } catch {
      /* observer only */
    }
  }
  recordSave(durationMs, mode) {
    this.lastSave = { durationMs: Math.round(durationMs * 100) / 100, mode };
    // Observers cannot turn a durable commit into a rolled-back request.
    try {
      this.onSave?.({ ...this.lastSave });
    } catch {
      /* observer only */
    }
  }
  ensureStorage() {
    // An embedded store may bind a file after starting in memory; never keep the CAS of another file.
    if (!this.storage || this.storage.file !== this.file) {
      this.storage = new StateStorage(this.file, this.persistenceOptions);
      this.persistedDigest = null;
    }
  }
  digest(raw) {
    return createHash('sha256').update(raw).digest('hex');
  }
  async readPersistedDigest() {
    this.ensureStorage();
    return this.storage.persistedDigest();
  }
  /** Record identity (docs/design/tracing.md, D-R3-1): the first row a Dataverse operation addresses names its current
   * `dataverse` span (a create as soon as its id is assigned, before its plug-in stages run, so the stage and step spans
   * and every later span read it). A span that already names a record, or names another table, is left as it is. */
  traceRecord(logical, id) {
    const span = this.traces?.enabled ? this.traces.current() : null;
    if (span?.kind === 'dataverse' && span.recordId == null && id != null && span.entity === logical)
      span.setEntity(logical, scalar(id));
  }
  /** The tracing of one commit (docs/design/tracing.md): a commit event on the current span; end(...) records the staged
   * events and the save. null without a current span: a commit outside any span (job bookkeeping, startup) opens none. */
  traceCommit() {
    const current = this.traces?.enabled ? this.traces.current() : null;
    if (!current) return null;
    return {
      fail: (error) =>
        traceDecision(current, 'commit', { message: 'Save failed', attributes: { error: error?.code ?? 'Error' } }),
      end: ({ attributes }) => traceDecision(current, 'commit', { attributes }),
    };
  }
  /** Serialize reads that may invoke backend plugin writes. Pure reads do not
   * change the persisted state or its revision. Invoke this only at a request
   * boundary; nested SDK reads already use their caller's synchronous frame. */
  readOperation(fn, { allowPluginCallback = false, duringCommit = false, ...unknown } = {}) {
    assertKnownOptions('store.readOperation(read, options)', unknown, ['allowPluginCallback', 'duringCommit']);
    // A companion can query the portal before its caller returns. The request keeps a read boundary
    // of its own for observer writes and sees the committed snapshot, as the organization Web API does.
    if (allowPluginCallback) {
      const callback = this.tryPluginCallback(fn, { read: true });
      if (callback) return callback;
    }
    const queued = () => this.transact(fn, { skipSaveIfUnchanged: true, cloneResult: false, lazyReadSnapshot: true });
    return this.#composing && !this.inTransaction() ? this.#readBeside(fn, queued, duringCommit) : queued();
  }
  // The open transaction reads need not wait for (transact `concurrentReads`), from its call until it settles.
  #composing = null;
  /**
   * A read while such a transaction runs: it sees the committed state, which nothing changes until the commit replaces
   * it, instead of waiting for the whole transaction. Once the commit is being written only a `duringCommit` read (its
   * caller checks afterwards that the state is still current) starts here. A read that turns out to write is run again
   * from the queue.
   */
  async #readBeside(fn, queued, duringCommit) {
    const composing = this.#composing;
    await composing.promise;
    if (composing.frame.closed || (composing.frame.committing && !duringCommit)) return queued();
    const frame = { store: this, working: this._state, readOnly: true, writes: false };
    const refuse = () => {
      frame.writes = true;
      throw new DataError('This read changes data and has to wait for the running transaction.', 409, 'ReadNeedsQueue');
    };
    const answer = await this.withOperationContext(
      async () => {
        frame.parent = enclosingFrame(this);
        transactionFrames.enterWith(frame);
        this.stateTracker = null;
        this.rowTransaction = null;
        this.committedEventCandidates = [];
        this.pluginInTransaction = false;
        this.pluginRollbackBoundary = { backup: null, eventCount: 0, ensureSnapshot: refuse };
        this.isolatedCount = (this.isolatedCount ?? 0) + 1;
        try {
          const value = await fn();
          frame.writes ||= this.committedEventCandidates.length > 0;
          return { value };
        } catch (error) {
          return { error };
        } finally {
          this.isolatedCount -= 1;
          closeFrame(frame);
        }
      },
      { fresh: true },
    );
    if (frame.writes) return queued();
    if (answer.error) throw answer.error;
    return answer.value;
  }
  /** True inside a read that runs beside a transaction (readOperation): it reads the state `revision` names. */
  readsCommitted() {
    const frame = this.isolatedCount ? transactionFrameOf(this) : null;
    return Boolean(frame?.readOnly) && frame.working === this._state;
  }
  /**
   * Resolve provider reads before the synchronous query engine evaluates and authorizes the rows. `params` are the OData
   * options of a collection read. When the read's own table is virtual and no join, expansion or permission path of the
   * read needs that table too, its provider receives the portal's translated query and its answer stands as returned
   * (providerAnswered; hosted session F1, DATA-01d); every other virtual table of the read is read whole.
   */
  async withPortalReadSources(identity, read, fn) {
    // Tables whose rows a platform service answers per read (store.portalReadRowSources: logical name -> async
    // ({ table, id, fetchXml, params }, identity) -> rows or null; sharepoint-document-table.mjs) join the read's request-local
    // scope.
    const tables = new Map();
    for (const [logical, rowsOf] of this.portalReadRowSources ?? []) {
      const rows = await rowsOf(read, identity);
      if (rows) tables.set(logical, rows);
    }
    if (!tables.size) return this.withProviderReadSources(identity, read, fn);
    return portalRowSources.run({ store: this, tables, answered: null }, () =>
      this.withProviderReadSources(identity, read, fn),
    );
  }
  async withProviderReadSources(
    identity,
    {
      table,
      id = null,
      fetchXml,
      expand,
      navigation,
      queryPaths,
      right,
      params = null,
      onProviderRows = null,
      uncheckedRows = false,
    },
    fn,
  ) {
    const source = this.recordPipeline?.virtualProviders;
    if (!source) return fn();
    const permitted = (logical, operation = 'read') =>
      identity?.admin ||
      uncheckedRows ||
      this.state.settings.permissionMode === 'permissive' ||
      this.rules(logical, operation, identity).length;
    const requests = new Map();
    const reads = new Map();
    const ownLogical = this.portalReadOwnTable({ table, id, fetchXml, navigation, params });
    let ownUses = 0;
    const uses = new Map();
    const expansions = new Map();
    const add = (logical, key = null) => {
      const mapping = this.resolveMapping(logical);
      if (mapping.logicalName === ownLogical) ownUses++;
      uses.set(mapping.logicalName, (uses.get(mapping.logicalName) ?? 0) + 1);
      if (source.status(mapping.logicalName).virtual) requests.set(mapping.logicalName, { mapping, id: key });
      return mapping;
    };
    const addRead = (logical, key = null, operation = 'read') => {
      const mapping = add(logical, key);
      reads.set(`${mapping.logicalName}\u0000${operation}`, [mapping.logicalName, operation]);
      return mapping;
    };
    const admitted =
      fetchXml != null
        ? this.collectPortalFetchReadSources(fetchXml, { right, identity }, permitted, addRead)
        : this.collectPortalNavigationReadSources(
            { table, id, expand, navigation, queryPaths },
            permitted,
            addRead,
            (logical, spec) => expansions.set(logical, spec),
          );
    if (!admitted) return fn();
    if (!identity?.admin && this.state.settings.permissionMode !== 'permissive')
      this.addPortalPermissionSources(identity, reads.values(), add);
    if (!requests.size) return fn();
    const own = ownUses === 1 && requests.has(ownLogical) ? ownLogical : null;
    // A virtual table the read only expands into, once, receives that expansion's options (portalExpansionRequest).
    for (const logical of expansions.keys()) if (uses.get(logical) !== 1) expansions.delete(logical);
    return this.runWithPortalProviderRows(
      identity,
      source,
      requests,
      own,
      { fetchXml, params, right, onProviderRows, expansions },
      fn,
    );
  }
  /** Run `fn` with the provider rows of a portal read's virtual tables in scope (withProviderReadSources). */
  async runWithPortalProviderRows(
    identity,
    source,
    requests,
    own,
    { fetchXml, params, right, onProviderRows, expansions = null },
    fn,
  ) {
    const { tables, answered } = await this.loadPortalProviderRows(identity, source, requests, own, {
      fetchXml,
      params,
      right,
      expansions,
    });
    if (onProviderRows) for (const [logical, rows] of tables) onProviderRows(logical, rows);
    if (!tables.size) return fn();
    // Rows a platform service put in the scope already (withPortalReadSources) stay visible to this read.
    const outer = portalRowSources.getStore();
    if (outer?.store === this)
      for (const [logical, rows] of outer.tables) if (!tables.has(logical)) tables.set(logical, rows);
    try {
      return await portalRowSources.run({ store: this, tables, answered }, fn);
    } finally {
      tables.clear();
    }
  }
  /** The logical name of the table a portal read reads itself (a FetchXML root, an OData collection or keyed read), or null. */
  portalReadOwnTable({ table, id, fetchXml, navigation, params }) {
    let own = null;
    if (fetchXml != null) own = parseFetchXml(fetchXml).children.find((node) => node.name === 'entity')?.attrs.name;
    else if (!navigation && table && (id != null || params)) own = table;
    return own ? this.resolveMapping(own).logicalName : null;
  }
  /** Provider rows of a portal read's virtual tables, and the answer of its own table `own` (withPortalReadSources). */
  async loadPortalProviderRows(identity, source, requests, own, { fetchXml, params, right, expansions = null }) {
    const userId = this.portalApplicationUserContext(identity).userId;
    const tables = new Map();
    let answered = null;
    for (const [logical, { mapping, id: key }] of requests) {
      const isOwn = logical === own;
      const expansion = !isOwn && key == null ? expansions?.get(logical) : null;
      let request = null;
      if (isOwn && key == null) request = this.portalProviderRequest(identity, { fetchXml, params, mapping, right });
      else if (expansion) request = this.portalExpansionRequest(identity, expansion, mapping, right);
      const rows = await source.readPortalRows(mapping, key, { request, userId });
      if (rows === null) continue;
      tables.set(logical, rows);
      if (isOwn)
        answered = { logical, single: key != null, ids: rows.map((row) => providerRowKey(row[mapping.idColumn])) };
    }
    return { tables, answered };
  }
  /**
   * The request a collection-valued $expand into a virtual table hands its provider: the expansion's own $select,
   * $filter, $orderby and $top, as the platform passes them (hosted session F1 follow-up (2) 2026-11-27, runs a and b,
   * nav-followup-nested: one provider query for every parent with the nested conditions and order; the portal applies
   * none of them, projectRow). A table the read also reads otherwise is read whole instead.
   * ponytail: the platform's query also carried the inner link to the parent table and a page size shared by every
   * parent (page 1/5000, or 0/<$top>); the QueryExpression here is the expansion's own query without that link.
   */
  portalExpansionRequest(identity, spec, mapping, right) {
    const params = {};
    for (const [key, value] of [
      ['$select', spec.select],
      ['$filter', spec.filter],
      ['$orderby', spec.orderby],
      ['$top', spec.top],
    ])
      if (value != null) params[key] = value;
    return this.portalProviderRequest(identity, { fetchXml: null, params, mapping, right });
  }
  /** Whether a portal $expand into `target` reads provider rows that stand as the provider returned them (projectRow). */
  portalProviderExpansion(target) {
    const scope = portalRowSources.getStore();
    return (
      scope?.store === this &&
      scope.tables.has(target.logicalName) &&
      Boolean(this.recordPipeline?.virtualProviders?.status(target.logicalName).virtual)
    );
  }
  /** The translated query a portal read hands its virtual table's provider (lib/portal-provider-query.mjs). */
  portalProviderRequest(identity, { fetchXml, params, mapping, right }) {
    const base = providerODataRequest(fetchXml == null ? params : null);
    const authored = fetchXml ?? providerODataFetch(params, mapping);
    let query = null;
    if (authored)
      try {
        query = providerFetchQuery(this, this.previewPermissionFetchXml(authored, identity, { right }).xml, mapping);
      } catch {
        query = null;
      }
    return { ...base, query };
  }
  /** The provider answer of this portal read's own virtual table ({ logical, single, ids }), or null. */
  portalProviderAnswer(logical) {
    const scope = portalRowSources.getStore();
    return scope?.store === this && scope.answered?.logical === logical ? scope.answered : null;
  }
  /** Rows of a provider answer in the order the provider returned them. */
  providerOrder(rows, answered, idColumn) {
    const index = new Map(answered.ids.map((id, position) => [id, position]));
    const at = (row) => index.get(providerRowKey(row?.[idColumn])) ?? Number.MAX_SAFE_INTEGER;
    return [...rows].sort((left, right) => at(left) - at(right));
  }
  /**
   * A portal FetchXML read of a provider-answered virtual table: the provider's rows as returned (hosted session F1,
   * DATA-01d: no local filter, order, top, paging or projection, a total record count of 0, no more records). The rows
   * still pass the read's table permissions, links and column security: the query that evaluates them keeps the root's
   * links and drops its filters, orders, paging and attribute list.
   */
  providerAnsweredFetch(xml, identity, options, answered) {
    return drivePluginIo(this.providerAnsweredFetchSteps(xml, identity, options, answered));
  }
  *providerAnsweredFetchSteps(xml, identity, options, answered) {
    const fetch = parseFetchXml(xml);
    for (const name of ['top', 'count', 'page', 'paging-cookie', 'returntotalrecordcount', 'distinct'])
      delete fetch.attrs[name];
    const root = fetch.children.find((node) => node.name === 'entity');
    root.children = [
      { name: 'all-attributes', attrs: {}, children: [], text: '' },
      ...root.children.filter((node) => node.name === 'link-entity'),
    ];
    const result = yield* awaitPluginIo(
      this.fetchXmlRecords(serializePermissionFetchXml(fetch), identity, {
        ...options,
        providerAnswered: true,
      }),
    );
    const mapping = this.resolveMapping(root.attrs.name);
    return Object.assign(result, {
      entities: this.providerOrder(result.entities ?? [], answered, mapping.idColumn),
      more_records: false,
      paging_cookie: null,
      total_record_count: 0,
      total_record_count_limit_exceeded: false,
      providerAnswered: true,
    });
  }
  /** A portal OData read of a provider-answered virtual table (see providerAnsweredFetch); $expand still applies. */
  providerAnsweredQuery(entity, p, identity, paging, options, answered) {
    return drivePluginIo(this.providerAnsweredQuerySteps(entity, p, identity, paging, options, answered));
  }
  *providerAnsweredQuerySteps(entity, p, identity, paging, options, answered) {
    const neutral = p.$expand == null ? {} : { $expand: p.$expand };
    const result = yield* awaitPluginIo(
      this.queryRecords(entity, neutral, identity, paging, { ...options, providerAnswered: true }),
    );
    const mapping = this.resolveMapping(entity);
    result.value = this.providerOrder(result.value ?? [], answered, mapping.idColumn);
    if (String(p.$count).toLowerCase() === 'true') result['@odata.count'] = 0;
    result.totalRecordCount = 0;
    return result;
  }
  collectPortalFetchReadSources(xml, { right, identity }, permitted, addRead) {
    const fetch = parseFetchXml(xml);
    const root = fetch.children.find((node) => node.name === 'entity')?.attrs.name;
    const { operation } = this.liquidFetchPermissionOptions({ right }, identity, fetch);
    if (!root || !permitted(this.resolveMapping(root).logicalName, operation)) return false;
    const visit = (node) => {
      if (node.name === 'link-entity' && node.attrs.name && permitted(this.resolveMapping(node.attrs.name).logicalName))
        addRead(node.attrs.name);
      for (const child of node.children) visit(child);
    };
    addRead(root, null, operation);
    visit(fetch);
    return true;
  }
  collectPortalNavigationReadSources({ table, id, expand, navigation, queryPaths }, permitted, addRead, noteExpansion) {
    const root = addRead(table, id);
    if (!permitted(root.logicalName)) return false;
    const related = (mapping, name) => {
      const relationship = ownMember(mapping.relationships, name);
      if (!relationship || !permitted(this.resolveMapping(relationship.entity).logicalName)) return null;
      return addRead(relationship.entity);
    };
    // A single-valued $expand into a provider-backed table reads null on the portal and calls no provider (hosted session
    // F1 follow-up 2026-11-27, runs a and b; lib/webapi-handler.mjs nullProviderLookups).
    const providerLookup = (mapping, name) => {
      const relationship = ownMember(mapping.relationships, name);
      return (
        relationship?.many === false &&
        Boolean(
          this.recordPipeline?.virtualProviders?.status(this.resolveMapping(relationship.entity).logicalName).virtual,
        )
      );
    };
    const visit = (mapping, specs) => {
      for (const spec of specs) {
        if (providerLookup(mapping, spec.navigation)) continue;
        const target = related(mapping, spec.navigation);
        if (target && this.recordPipeline?.virtualProviders?.status(target.logicalName).virtual)
          noteExpansion?.(target.logicalName, spec);
        if (target) visit(target, spec.expand);
      }
    };
    const expanded = navigation ? related(root, navigation) : root;
    if (expanded && expand) visit(expanded, parseExpand(expand));
    if (expanded && queryPaths?.length) this.collectPortalQueryPathSources(expanded, queryPaths, permitted, addRead);
    return true;
  }
  /** Tables on the navigation paths a query follows from `owner` (navigation segments only), when every one is readable. */
  collectPortalQueryPathSources(owner, paths, permitted, addRead) {
    for (const path of paths) {
      let current = owner;
      const tables = [];
      for (const name of path) {
        const relationship = ownMember(current.relationships, name);
        if (!relationship) break;
        const target = this.resolveMapping(relationship.entity);
        if (!permitted(target.logicalName)) break;
        tables.push(target.logicalName);
        current = target;
      }
      if (tables.length === path.length) for (const table of tables) addRead(table);
    }
  }
  /** The grants of `reads` ([table, operation]) and of every parent permission they lead to, each with its next step. */
  *portalPermissionSteps(identity, reads) {
    const seen = new Set();
    const contactPath = observedContactPath(this);
    const pending = [...reads];
    while (pending.length) {
      const [logical, operation, permissionId, above = false] = pending.pop();
      const key = `${logical}\u0000${operation}\u0000${permissionId ?? ''}\u0000${above}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const grants = this.rules(logical, operation, identity).filter(
        (rule) => !permissionId || equal(rule.id, permissionId),
      );
      if (grants.some(opensEveryRow)) continue;
      for (const grant of grants) {
        const right = parentRight(operation, grant, { direct: !above, signedIn: !isAnonymous(identity), contactPath });
        const parent = this.portalParentPermissionSource(grant, identity, right);
        if (parent) pending.push([...parent, true]);
        yield { grant, parent, direct: !above };
      }
    }
  }
  /** Materialize provider-backed ancestors without changing which parent grant the visitor can exercise. */
  addPortalPermissionSources(identity, reads, add) {
    for (const { grant, parent } of this.portalPermissionSteps(identity, reads)) {
      // A provider-backed intersect or identity table on the generated path is read fresh, as the parent is.
      for (const table of permissionPathTables(grant)) add(table);
      if (parent) add(parent[0]);
    }
  }
  /**
   * The joined tables a query of the Liquid tag reads through a parent permission of its root table, by link: the visitor
   * has no Read there, but the root's Parent scope passes through a permission on it. The Liquid tag returned lines joined
   * to their orders in that case, where the portal Web API refuses the join (recorded 2026-12-22, two runs). Only rows in
   * the scope of that permission are read (queryContext).
   */
  joinedParentGrants(plan, identity, options) {
    const joined = new Map();
    if (options.liquidTag !== true || identity.admin || this.state.settings.permissionMode === 'permissive')
      return joined;
    const { operation = 'read' } = this.liquidFetchPermissionOptions(options, identity, plan.fetch);
    if (operation !== 'read' || !plan.links.length) return joined;
    const parents = new Map();
    const root = this.resolveMapping(plan.root.attrs.name).logicalName;
    const permissions = permissionRules(this);
    for (const { parent, direct } of this.portalPermissionSteps(identity, [[root, operation]])) {
      if (!parent || !direct) continue;
      const [table, , permissionId] = parent;
      // A permission without Read that has a parent permission itself is not recorded in such a join.
      if (permissions.some(({ id, scope }) => scope === 'parent' && equal(id, permissionId))) continue;
      parents.set(table, [...(parents.get(table) ?? []), permissionId]);
    }
    for (const link of plan.links) {
      const table = this.resolveMapping(link.attrs.name).logicalName;
      if (parents.has(table) && !this.rules(table, 'read', identity).length) joined.set(link, parents.get(table));
    }
    return joined;
  }
  /** The table, right and permission a Parent scope reads next; null when the visitor holds no such parent permission. */
  portalParentPermissionSource(grant, identity, right) {
    if (grant.scope !== 'parent' || grant.observedOrphanParent) return null;
    // Such a query joins no parent row.
    if (filledLookup(grant)) return null;
    const logical = grant.relationship?.entity;
    if (!logical) return null;
    const permissionId = grant.parentPermissionId ?? grant.parentId;
    if (!this.rules(logical, right, identity).some((rule) => !permissionId || equal(rule.id, permissionId)))
      return null;
    return [logical, right, permissionId];
  }
  /** Provider snapshots never enter the stored rows or the write path. */
  portalReadRows(logical, options) {
    const scope = portalRowSources.getStore();
    return (scope?.store === this ? scope.tables.get(logical) : undefined) ?? this.tableRows(logical, options);
  }
  /** Only a host-owned store with no published readers may initialize in place.
   * Nested saves are deferred; a failed stage discards this store and leaves its
   * durable checkpoint authoritative. Public transactions retain isolation.
   * `deferSave: true` is for a stage that a later one completes: a start that resets and adds again what the file
   * already holds is compared with the file once, by the first later stage without it. */
  initialize(fn, { publishFirstCheckpoint = false, deferSave = false } = {}) {
    if (!this.unpublished || this.initializationFailed)
      throw new Error('Private initialization requires an unpublished, usable store.');
    const firstCheckpoint = this.#deferFirstCheckpoint && publishFirstCheckpoint;
    if (firstCheckpoint) this.#deferFirstCheckpoint = false;
    return this.transact(fn, {
      isolated: true,
      cloneResult: false,
      skipSaveIfUnchanged: !firstCheckpoint || this.persistedDigest !== null,
      privateInitialization: !this.storageAdapter,
      deferSave: deferSave && !this.storageAdapter,
    });
  }
  isInitializing() {
    const frame = transactionFrameOf(this);
    return frame?.store === this && frame.initializing && !frame.closed;
  }
  completeInitialization() {
    if (this.#deferFirstCheckpoint) throw new Error('The first checkpoint has not been published.');
    if (this.#startupUnsaved) throw new Error('A stage of this start left its save to a later one.');
    this.unpublished = false;
    this.startupDigest = null;
    this.#closeStartupBaseline();
    this.#scheduleCompaction();
  }
  // A read hook that may run arbitrary plug-in code first captures its rollback
  // snapshot. Metadata consumers may reuse read inputs only before that point.
  isUnmodifiedRead() {
    const frame = transactionFrameOf(this),
      boundary = this.pluginRollbackBoundary;
    return (
      frame?.store === this &&
      !frame.closed &&
      typeof boundary?.ensureSnapshot === 'function' &&
      boundary.backup === null
    );
  }
  /**
   * Whether the stored rows of `tables` are the committed ones: no transaction is open, or the open one journals its rows and
   * wrote none of these tables yet.
   */
  tablesSettled(tables) {
    if (!this.transactionPending()) return true;
    const running = this.rowTransaction;
    if (!running || running.promoted || this.isolatedCount) return false;
    const touched = running.touchedTables();
    return !tables.some((table) => touched.has(table));
  }
  /**
   * Tells `follower.committed({ changes, tables, onlyRows })` what each commit changed, as operations of state-delta.mjs
   * that turn the state before it into the one after it, right after it took effect and before anything can read it.
   * `follower.wanted()` says whether the next commit is of interest. A commit whose changes nothing names is not told: the
   * revision then moved without a word, as it does for a change outside a transaction. Returns a function that ends this.
   */
  followCommits(follower) {
    this.#followers.add(follower);
    return () => this.#followers.delete(follower);
  }
  async #followedChanges() {
    const by = [...this.#followers].filter((follower) => follower.wanted());
    if (!by.length) return null;
    const rows = this.rowTransaction;
    if (rows && !rows.promoted) {
      const changes = await rows.committedChanges();
      return changes && { by, changes };
    }
    const before = this.#deltaBaseline();
    return before && { by, changes: stateDelta(before, untracked(this.state)) };
  }
  /** How many transactions were queued so far: two equal answers have none between them. */
  transactionsStarted() {
    return this.#transactionsStarted;
  }
  /**
   * Called by what makes an answer follow more than the committed state: a plug-in step on a read, a table provider, the time,
   * or a finding that the read reports. Such an answer is never kept (dataverse-read-cache.mjs).
   */
  noteOutsideRead() {
    this.outsideReads++;
  }
  /** True while any transaction of this store is queued or running, in any async context. */
  transactionPending() {
    return (this.transactionsQueued ?? 0) + this.#servicesQueued > 0;
  }
  /**
   * Waits for the queued and running transactions, for a host that ends: nobody else may wait for one (the log row of a
   * refused write, the work of a request whose client is gone). A transaction that itself waits for something else does
   * not hold the host: once no transaction has ended for `idleMs` and none is being saved, this answers false, and the
   * store saves nothing any more, because the state file may belong to another host then.
   */
  async finishWrites({ idleMs = 5000 } = {}) {
    while (this.transactionPending()) {
      const ended = this.#transactionsEnded;
      let timer;
      const idle = new Promise((resolve) => (timer = setTimeout(resolve, idleMs)));
      await Promise.race([Promise.all([this.queue, this.#serviceQueue]), idle]);
      clearTimeout(timer);
      if (
        this.transactionPending() &&
        ended === this.#transactionsEnded &&
        !this.#commitHold &&
        !this.#pendingSaves.size
      ) {
        this.#savesEnded = true;
        this.refuseRowWaits();
        return false;
      }
    }
    return true;
  }
  /** True inside an open transaction of this store in this async context: a new transact here would queue behind it. */
  inTransaction() {
    const frame = transactionFrameOf(this);
    return frame?.store === this && !frame.closed;
  }
  /**
   * Runs fn so that every transaction it opens joins the open one of this async context, for code that opens its own (a
   * message handler, a file upload) and is awaited inside a transaction: queued behind that one it would wait for itself.
   */
  joinTransaction(fn) {
    return this.inTransaction() ? joinedFrames.run(transactionFrameOf(this), fn) : fn();
  }
  /** A whole copy of the state (the current one by default), counted in the store's work (stateCopies). */
  copyState(state = this.state) {
    countWork(this, 'stateCopies', 1);
    return clonePrivateState(state);
  }
  /**
   * Whether the transaction that commits, one that wrote the state where it is, leaves the mappings other than it found
   * them. Its own code can change a mapping where it is and log no metadata write (a project on store.state.mappings),
   * and the metadata version compares the members of the mappings by identity (metadata-version.mjs). A journaled or
   * tracked transaction compares the mappings it took with the copies made then, or uses the comparison of its commit:
   * `named`, the tracked commit found that only tables differ. A transaction that copied the whole state compares all
   * mappings with that copy.
   */
  #mappingsEdited(boundary, rows, named) {
    if (rows && !rows.promoted) return rows.mappingsChanged();
    const backup = boundary.persistenceBackup,
      mappings = this.state.mappings;
    if (!backup) return false;
    if (backup instanceof LazyBackup) return !named && !backup.sameMembers('mappings', mappings);
    return !privateRecordEqual(mappings, backupView(backup).mappings);
  }
  /**
   * After the rollback of a failed transaction, with `logged`, the sequence of the last logged metadata write that the
   * transaction saw when it failed. A write that the committed state does not have leaves its sequence to the next
   * metadata write: the rollback took it back, or it was made on a private copy that is not published. The metadata
   * version is kept by that sequence (metadata-version.mjs): the next read digests the mappings again.
   */
  #metadataWritesTakenBack(logged) {
    if (lastMetadataSeq(this._state) !== logged) mappingsChangedInPlace(this);
  }
  /**
   * At the commit of a transaction during which the version of some store came to know a member of its mappings by
   * another object (frame.mappingsRead), before its tracking ends: the mappings that its code could change where they
   * are after the metadata version was read in it are compared by their text with what the version knows of them
   * (metadata-version.mjs mappingsCommitted). A transaction on a private copy has the mappings it took compared, once
   * the version of this store came to know a member so while it ran: they are its copies. One that writes the state
   * where it is (`inPlace`) has all of them compared once the mappings were digested while it ran, which follows a
   * write that was logged or said: a later write can take that one back and say nothing, and the commit then finds the
   * mappings as they began. Any other transaction compares nothing.
   */
  #settleMappings(frame, inPlace) {
    const since = frame.mappingsRead,
      mappings = this.state.mappings;
    if (!mappings) return;
    if (inPlace) {
      if (mappingsDigestedSince(this, since)) mappingsCommitted(this, mappings);
      return;
    }
    if (!mappingsAdoptedSince(this, since)) return;
    const taken = frame.tracker?.reached('mappings') ?? null;
    // The copies that an earlier working copy took are members of this one (#workingCopy).
    const earlier = frame.takenMappings ?? [];
    mappingsCommitted(this, mappings, taken && earlier.reduce((all, names) => all.union(names), taken));
  }
  /** A rollback backup of the state as it is now: lazy while this transaction tracks the state, else a whole copy. */
  backupState() {
    const tracker = this.stateTracker;
    return (tracker?.covers(this.state) ? tracker.backup() : null) ?? this.copyState();
  }
  countBackupCopy(kind, value) {
    countWork(this, 'backupMembers', 1);
    if (kind === 'tables' && Array.isArray(value)) countWork(this, 'backupRows', value.length);
  }
  ensureReadSnapshot() {
    this.promoteRowTransaction();
    this.pluginRollbackBoundary?.ensureSnapshot?.();
  }
  // A CLR step can call a service that reads the organization before returning. Keep the existing working
  // objects (the pipeline holds references into them) and expose the transaction's starting state to other readers.
  // A flow run does the same before it waits for a service, a pack handler or a retry (connector-runtime.mjs).
  // `correlationId` is the one that the step gives to what it calls; `service`: it waits for a service that can call back
  // without any. Such a request does not wait for the rows of this transaction (claimRow). Answers how to end the wait.
  isolatePluginTransaction({ correlationId = null, service = false } = {}) {
    this.ensureReadSnapshot();
    const frame = transactionFrameOf(this);
    frame?.isolate?.();
    if (!frame || (!service && !correlationId)) return () => {};
    const wait = { correlationId: String(correlationId ?? '').toLowerCase(), service, began: nextMoment() };
    const waits = (frame.waits ??= new Set());
    waits.add(wait);
    return () => void waits.delete(wait);
  }
  // Only external record requests can use this queue. Each gets the normal transaction, with a private
  // working copy and its own commit. The waiting transaction owns the main queue until its callbacks drain.
  tryPluginCallback(fn, { read = false } = {}) {
    const writes = this.#callbackWrites;
    if (!writes || writes.closed || this.inTransaction()) return;
    const options = read ? { skipSaveIfUnchanged: true, cloneResult: false } : { incremental: true };
    return this.transact(fn, { isolated: true, ...options, pluginVisible: false, [callbackQueue]: writes });
  }
  /**
   * Runs an external request that opens its own transactions (a $batch, a message) beside a transaction whose CLR step
   * waits. Answers undefined when no step waits or the caller is inside a transaction. `fn` writes only through
   * transact: the waiting transaction does not see any other change.
   */
  runPluginCallback(fn) {
    const writes = this.#callbackWrites;
    if (!writes || writes.closed || this.inTransaction()) return;
    // The parts of a request (a $batch) began when it did.
    const request = { store: this, writes, closed: false, began: nextMoment() };
    return callbackRequests
      .run(request, async () => fn())
      .finally(() => {
        request.closed = true;
      });
  }
  /** The callback queue of the current external request; null once the step has returned or the request has ended. */
  #requestCallbackQueue() {
    const request = callbackRequests.getStore();
    return request?.store === this && !request.closed && !request.writes.closed ? request.writes : null;
  }
  /** When the request that runs began, for all its parts and messages (a $batch); null outside one. */
  #requestBegan() {
    const arrived = currentRequest()?.began;
    if (arrived) return arrived;
    const request = callbackRequests.getStore();
    return request?.store === this && !request.closed ? request.began : null;
  }
  // The next number of each autonumber column that a waiting transaction took numbers from and has not committed. It and
  // the requests beside it take their numbers from one row, as in Dataverse, where a number is not given out again.
  #takenNumbers(working) {
    const numbers = this.#callbackWrites?.numbers ?? new Map(),
      committed = untracked(this._state).settings?.autoNumberSequences;
    for (const [key, next] of Object.entries(untracked(working).settings?.autoNumberSequences ?? {}))
      if (next !== committed?.[key]) numbers.set(key, Math.max(next, numbers.get(key) ?? 0));
    return numbers;
  }
  async #finishPluginCallbacks(writes) {
    writes.closed = true;
    // A request can have joined the queue meanwhile.
    for (let queue = null; queue !== writes.queue;) {
      queue = writes.queue;
      await queue;
    }
    this.#callbackWrites = writes.previous;
  }
  /**
   * Names a row that the running transaction updates or deletes. As in Dataverse, where a transaction keeps the write lock
   * of a row until it ends (Microsoft Learn, "Scalable Customization Design: Database transactions"), a request beside a
   * waiting step that writes a row of that step's transaction waits until the transaction has ended: then this answers a
   * promise, else null. A request that the step itself can have asked for never waits for it (rowHolder): it is answered at
   * once, and the transaction of the step fails with the conflict. The caller reads the row after it. A write inside another write or a step does not wait, because
   * its caller holds objects of the working state; there the conflict of rebaseAfterCallbacks stays.
   */
  claimRow(entity, id, { readsAgain = false } = {}) {
    const frame = transactionFrameOf(this);
    if (!frame || frame.readOnly || frame.initializing) return null;
    // An attempt that has ended writes no more, also when its code caught the error.
    const ended = openMessage(this)?.ended;
    if (ended) throw ended;
    const mapping = this.resolveMapping(entity, { readOnly: true });
    const key = `${mapping.logicalName}/${String(scalar(id) ?? '').toLowerCase()}`;
    const nested = frame.writing > 0 || this.pluginParentContext || pluginInvocationDepth(this) > 0;
    if (!nested && !frame.callbacks && rowHolder(frame, key, this.#callerOf(frame)))
      return this.#waitForRow(frame, { key, mapping, id, readsAgain });
    frame.rows ??= new Set();
    frame.rows.add(key);
    return null;
  }
  // Code that caught the end of its attempt, to record a failure for instance, commits nothing: the message starts again.
  #assertAttemptOpen(service) {
    const ended = openMessage(this)?.ended;
    if (ended && !service) throw ended;
  }
  /**
   * Before its commit: waits for the rows that the transaction changed without naming them (claimRow), because its code
   * edited a row itself. Then its message starts again as after any other wait, or a change of the same row is the conflict.
   */
  async #claimChangedRows(frame) {
    if (!frame.queue.holder || !frame.base || frame.readOnly || frame.callbacks) return;
    const caller = this.#callerOf(frame);
    const heldRow = () => {
      const [base, working] = [frame.base, frame.working].map((state) => untracked(state));
      for (const { table, key, create } of laneChanges(base, working)) {
        const row = `${table}/${isElastic(working.mappings[table]) ? JSON.parse(key)[0] : key}`;
        if (!create && !frame.rows?.has(row) && rowHolder(frame, row, caller)) return row;
      }
      return null;
    };
    for (let held = heldRow(); held; held = heldRow()) await this.waitForChangedRow(frame, held);
  }
  /** The wait for a row that the transaction `frame` has changed already. */
  waitForChangedRow(frame, key) {
    return this.#waitForRow(frame, { key, readsAgain: true });
  }
  /** What tells for whom the request of `frame` is made. */
  #callerOf(frame) {
    const request = currentRequest();
    return {
      correlationId: request?.correlationId?.toLowerCase(),
      fromPage: request?.fromPage === true,
      began: openMessage(this)?.began ?? this.#requestBegan() ?? frame.began,
    };
  }
  /** Runs an asynchronous update or delete of a row once no other transaction holds it (claimRow). */
  #writeClaimed(entity, id, steps) {
    let held;
    try {
      held = this.claimRow(entity, typeof id === 'function' ? id() : id);
    } catch (error) {
      return Promise.reject(error);
    }
    // After a wait an alternate key may name another row, which something else can hold.
    return held ? held.then(() => this.#writeClaimed(entity, id, steps)) : this.awaitRecordSteps(steps);
  }
  /**
   * Ends every wait for a row (claimRow) now with the error that `failure()` makes, and each later one at once, until the
   * returned function is called: for a host that ends, or a reset that drops what these requests would write.
   */
  refuseRowWaits(failure = hostEnded) {
    const refusal = () => failure();
    this.#rowWaitRefusals.add(refusal);
    for (const stop of this.#rowWaits) stop(refusal());
    return () => this.#rowWaitRefusals.delete(refusal);
  }
  /**
   * Waits for the rows `rows`, each [table, id], until no other transaction holds one: a wait can change those that were free
   * before it. Answers whether it waited. A caller that then reads and decides again says so with `readsAgain`; for another
   * one a change of the row is a conflict where the message cannot start again (startAgainAfterWait).
   */
  async claimRows(rows, { readsAgain = false } = {}) {
    let waited = false;
    for (let again = true; again;) {
      again = false;
      for (const [entity, id] of rows) {
        const held = this.claimRow(entity, id, { readsAgain });
        if (!held) continue;
        again = waited = true;
        await held;
      }
    }
    return waited;
  }
  /**
   * Runs `fn(attempt)`, one message: it reads rows, decides, and then writes. When a write has to wait for a row (claimRow)
   * and the message has done nothing yet that cannot be taken back, this attempt ends and `fn` runs again after the wait, so
   * everything that it read, authorized and computed is read and decided again. `fn` must accept to be run more than once.
   * A message that has run a plug-in step or committed goes on instead; with `strict` it fails with a conflict when the
   * row it waited for has changed.
   */
  startAgainAfterWait(fn, { strict = false } = {}) {
    const frame = transactionFrameOf(this),
      outer = openMessage(this);
    if (outer && Object.is(outer.frame, frame) && !outer.wrote && !outer.acted) {
      outer.strict ||= strict;
      return fn(0);
    }
    const began = outer?.began ?? this.#requestBegan() ?? nextMoment();
    const attempt = (number, waited) => {
      const message = { store: this, frame, outer, began, strict: strict || outer?.strict === true, waited };
      const settle = (failed, outcome) => {
        message.closed = true;
        if (!message.ended) {
          if (failed) throw outcome;
          return outcome;
        }
        // Its code caught the error and did something else.
        if (message.acted || (message.wrote && Object.is(message.endedIn, frame))) throw conflictAfterWait();
        return attempt(number + 1, message.waited);
      };
      let answer;
      try {
        answer = messages.run(message, () => fn(number));
      } catch (error) {
        return settle(true, error);
      }
      if (typeof answer?.then !== 'function') return settle(false, answer);
      return answer.then(
        (value) => settle(false, value),
        (error) => settle(true, error),
      );
    };
    return attempt(0, 0);
  }
  /**
   * The running message does something outside the store, so it does not start again (startAgainAfterWait). With
   * `projectCode` a handler of the project runs: what it reads and then writes is its own decision, never a conflict.
   */
  noteOutsideEffect({ projectCode = false } = {}) {
    noteInMessage('acted');
    if (!projectCode) return;
    for (let message = messages.getStore(); message; message = message.outer) message.strict = false;
  }
  /** The message that can start again when `frame` waits for a row, or null. */
  #messageToRepeat(frame, boundary) {
    if (boundary.elasticWrites?.size || boundary.independentCommit) return null;
    for (let message = openMessage(this); message; message = message.outer)
      if (!message.closed && !message.acted && (!Object.is(message.frame, frame) || !message.wrote)) return message;
    return null;
  }
  /** The last entry of the main queue that `frame` belongs to. */
  #placeOf(frame) {
    let top = frame;
    while (top.queue?.holder) top = top.queue.holder;
    return top.place;
  }
  /**
   * Gives an isolated transaction copies of its own of the state it began on and of its working state, which share what it
   * did not touch with the committed state: then others may change that state where it is before this one goes on.
   */
  #ownState(boundary, frame) {
    this.promoteRowTransaction();
    const working = this.copyState(frame.working),
      independent = boundary.independentCommit ? this.copyState(backupView(boundary.backup)) : null;
    frame.tracker?.release();
    frame.tracker = this.stateTracker = null;
    this.rowIndexes = null;
    frame.working = working;
    frame.base = boundary.persistenceBackup = this.copyState(frame.base);
    boundary.backup = independent ?? frame.base;
  }
  async #waitForRow(frame, { key, mapping, id, readsAgain }) {
    const { pluginRollbackBoundary: boundary } = this,
      message = this.#messageToRepeat(frame, boundary),
      // Its transaction ends with the attempt, and nothing of it is kept.
      discarded = message !== null && !Object.is(message.frame, frame),
      compares = !message && !readsAgain && openMessage(this)?.strict,
      before = compares ? storedRow(frame.base, mapping, id) : null,
      began = performance.now();
    // An error of the database ends the whole transaction, also when the caller catches it.
    const fail = (error) => {
      boundary.transactionFailure = error;
      throw error;
    };
    const failure = await this.#untilFree(frame, key, boundary, { discarded, waited: message?.waited ?? 0 });
    if (failure) fail(failure);
    if (message) {
      message.waited += performance.now() - began;
      message.ended = startsAgain();
      message.endedIn = frame;
      if (discarded) fail(message.ended);
    }
    frame.adopt();
    frame.rows ??= new Set();
    frame.rows.add(key);
    if (message) throw message.ended;
    if (compares && !privateRecordEqual(before, storedRow(frame.base, mapping, id))) fail(conflictAfterWait());
  }
  /** Waits for the holders of the row `key`; answers the error that ended the wait, or null. */
  async #untilFree(frame, key, boundary, { discarded, waited }) {
    const stopped = Promise.withResolvers(),
      timer = setTimeout(() => stopped.resolve(rowWaitExpired()), Math.max(0, ROW_WAIT_MS - waited));
    this.#rowWaits.add(stopped.resolve);
    const refusal = [...this.#rowWaitRefusals][0];
    if (refusal) stopped.resolve(refusal());
    // The listener that the request came in by has closed: nobody gets the answer.
    const signal = currentRequest()?.signal,
      closed = () => stopped.resolve(hostEnded());
    if (signal?.aborted) closed();
    signal?.addEventListener('abort', closed, { once: true });
    const caller = this.#callerOf(frame);
    const free = requestWaits(`the lock of a row of ${key.split('/', 1)[0]}`);
    try {
      for (let holder = rowHolder(frame, key, caller); holder; holder = rowHolder(frame, key, caller)) {
        // It leaves its own queue, so requests that the holder's step waits for still run.
        const turn = discarded ? holder.ended.then(() => null) : this.#turnAfter(holder, boundary, frame);
        if (discarded) frame.leaveQueue?.();
        const failure = await Promise.race([stopped.promise, turn]);
        if (failure || discarded) return failure;
      }
      return null;
    } finally {
      free();
      clearTimeout(timer);
      signal?.removeEventListener('abort', closed);
      this.#rowWaits.delete(stopped.resolve);
    }
  }
  /**
   * The turn of `frame` after `holder`, which it waits for; its own place lasts until it has ended (frame.leaveQueue).
   *
   * It goes on right after the holder. The place of the holder in its queue stays taken until then (transact): a transaction
   * queued behind the holder may change the committed state in place, and this one still compares with the rows it began on.
   * The holder can have waited itself. Then work that is queued meanwhile goes first, or requests for one row that keep
   * coming would hold it back without end: this one takes the last place of the main queue, with a state of its own.
   */
  #turnAfter(holder, boundary, frame) {
    const ended = Promise.withResolvers(),
      place = this.#placeOf(holder),
      queues = holder.waited && this.queue !== place;
    if (queues) this.#ownState(boundary, frame);
    const turn = (queues ? this.queue : (holder.waiters ?? holder.ended)).then(() => null),
      own = turn.then(() => ended.promise);
    if (queues) this.queue = own;
    else holder.waiters = own;
    frame.leaveQueue?.();
    frame.leaveQueue = ended.resolve;
    frame.queue = queues ? this : holder.queue;
    frame.place = queues ? own : place;
    frame.waited = !queues;
    return turn;
  }
  /** Puts a transaction on the state that others committed beside it, or only its rollback point when it failed. */
  #rebase(boundary, frame, succeeded, { goesOn = false } = {}) {
    if (!frame.base) return;
    // replaceState saves the new state whole, also when a service made its transaction leave the committed state.
    if (frame.lazy && frame.replaced) boundary.deltaCommit = false;
    if (this._state === frame.base) return;
    // A read that changed nothing keeps what it read, once it has ended: one that goes on may write.
    const mayOnlyRead = succeeded && !goesOn && frame.lazy && frame.unsavedIfUnchanged && !boundary.independentCommit;
    if (mayOnlyRead && !this.committedEventCandidates.length && unchangedSince(this.state, boundary.backup)) return;
    if (succeeded) this.promoteRowTransaction();
    this.rowIndexes = null;
    const committed = this._state,
      independent = boundary.independentCommit ? boundary.backup : null,
      pending = frame.working;
    boundary.persistenceBackup = boundary.backup = committed;
    if (independent) {
      // Only a failed outer transaction publishes these events independently. On success the full batch owns them.
      const retained = succeeded ? [] : this.committedEventCandidates.slice(0, boundary.eventCount);
      boundary.backup = this.#rebased(frame, backupView(independent), retained);
    }
    if (!succeeded) return;
    frame.working = this.#workingCopy(frame, this.#rebased(frame, pending, this.committedEventCandidates));
    // The callback changed the state in place, so its commit can still journal the difference.
    if (boundary.graph === pending) boundary.graph = frame.working;
  }
  /** `state`, which began on the frame's base, with what was committed since. */
  #rebased(frame, state, events) {
    const [base, pending, committed] = [frame.base, state, this._state].map((value) => untracked(value));
    // Where only services committed, everything else is still what the transaction began on.
    const rest =
      frame.recordCommits === this.#recordCommits
        ? withoutServices(pending)
        : rebaseAfterCallbacks(
            this,
            events,
            withoutServices(base),
            withoutServices(pending),
            withoutServices(committed),
          );
    return withServices(rest, { base, pending, committed, replaced: frame.replaced });
  }
  /** Keeps other commits out until the returned function is called. The caller waited until nobody else holds them. */
  #holdCommits() {
    const hold = (this.#commitHold = Promise.withResolvers());
    return () => {
      this.#commitHold = null;
      hold.resolve();
    };
  }
  async #holding(fn) {
    while (this.#commitHold) await this.#commitHold.promise;
    const release = this.#holdCommits();
    try {
      return await fn();
    } finally {
      release();
    }
  }
  /**
   * A write of a local Azure service (service-state.mjs). It is a transaction of its own that never waits for another one:
   * a Dataverse transaction that runs meanwhile neither sees it, nor saves early, nor takes it back when it fails. `fn`
   * is synchronous and changes only the services' part of the state. `nested: true` joins the caller's transaction
   * instead, for a post that belongs to it.
   */
  serviceTransact(fn, { nested = false } = {}) {
    if (this.unpublished || (nested && this.inTransaction()))
      return this.transact(fn, { incremental: true, nested: true });
    return this.#inServiceOrder(() =>
      this.transactionsQueued
        ? this.transact(fn, {
            incremental: true,
            isolated: true,
            pluginVisible: false,
            [callbackQueue]: { queue: Promise.resolve(), service: true },
          })
        : this.transact(fn, { incremental: true }),
    );
  }
  /** Reads the committed state of the services in order with their writes, and commits nothing. `fn` is synchronous. */
  async serviceRead(fn, { nested = false } = {}) {
    if (this.unpublished || (nested && this.inTransaction()))
      return this.transact(fn, { nested: true, skipSaveIfUnchanged: true, cloneResult: false, lazyReadSnapshot: true });
    if (!this.transactionPending() && !this.inTransaction()) return fn();
    return this.#inServiceOrder(async () => {
      while (this.#commitHold) await this.#commitHold.promise;
      this.#inPlace?.detach();
      const frame = { store: this, working: this._state, readOnly: true };
      this.isolatedCount++;
      try {
        return transactionFrames.run(frame, fn);
      } finally {
        this.isolatedCount--;
        closeFrame(frame);
      }
    });
  }
  /** Runs `fn` after the services' work before it, and outside the transaction of the caller, which its listeners never join. */
  #inServiceOrder(fn) {
    this.#servicesQueued++;
    this.#transactionsStarted++;
    const run = this.#serviceQueue
      .then(() => transactionFrames.run(undefined, () => outsideStoreOperations(fn)))
      .finally(() => this.#servicesQueued--);
    this.#serviceQueue = run.catch(() => {});
    return run;
  }
  // A private copy of `state` for the transaction to work on; `state` itself stays as it is (StateTracker.fork).
  #workingCopy(frame, state) {
    // The copies of mappings that the working copy so far took stay members of the next one (#settleMappings).
    const taken = frame.tracker?.reached('mappings');
    if (taken?.size) {
      frame.takenMappings ??= [];
      frame.takenMappings.push(taken);
    }
    frame.tracker?.release();
    frame.tracker = this.stateTracker = StateTracker.fork(state, this.#tracking());
    return frame.tracker?.state ?? this.copyState(state);
  }
  promoteRowTransaction() {
    if (!this.rowTransaction) return;
    const transaction = this.rowTransaction,
      tracker = this.stateTracker,
      lazy = tracker?.covers(this.state) && transaction.state === this.state ? tracker.backup() : null;
    // While the store tracks its state the promotion copies what the transaction reached so far, and from then on
    // what it reaches; otherwise the whole state, with the journal undone on that copy.
    if (lazy) {
      const whole = stateTrackingChecks.verify
        ? clonePrivateState(transaction.rollback(clonePrivateState(this.state)))
        : null;
      this.pluginRollbackBoundary.backup = new PromotedBackup(lazy, transaction, whole);
    } else this.pluginRollbackBoundary.backup = transaction.rollback(this.copyState());
    this.pluginRollbackBoundary.persistenceBackup ??= this.pluginRollbackBoundary.backup;
    transaction.promoted = true;
    this.rowTransaction = null;
  }
  /**
   * `nested: true` joins the transaction this store already runs in the same async
   * context (no snapshot, commit, persist or event dispatch of its own); outside one
   * it is a normal transaction. A plain call inside an open isolated transaction joins
   * it the same way. `isolated: true` keeps the changes private to the
   * async context until the commit, so concurrent readers see the committed state.
   * `pluginVisible: false` keeps an isolated boundary out of the plug-in pipeline's IsInTransaction: a single request
   * that runs atomically for itself (a top-level custom API or SOAP message) still starts outside the transaction at
   * PreValidation, as natively; a $batch changeset stays visible.
   * `tracked: true` is for a caller whose callback reaches the state only through this store while the transaction
   * runs (the job runners; a trusted handler is fenced to its invocation the same way): its rollback backup then copies
   * only the tables and mappings the transaction reaches (state-tracking.mjs) instead of the whole state. A reference to
   * a row, table or mapping kept from before the transaction is outside that backup, so a callback that may use one
   * must not ask for it. Use a plain transaction when different tables or mappings share mutable nested objects
   * in memory. A plain transaction copies the whole state first.
   * `incremental: true` is for a callback that writes tables only through the row operations of this store (insertRow,
   * insertRowAt, mutateRow, writeRow, removeRow): its rollback point is a journal of them, with copies of the other
   * sections (row-transaction.mjs). A table that the callback removes from `state.tables` or replaces there, and a row
   * that it changes without a row operation, is not taken back when it fails; code that may write so runs after
   * promoteRowTransaction, or in a transaction without this option.
   * `checkpoint: true` is for one that replaces the state: the commit writes the new state whole, so the file does not
   * keep the replaced rows. Inside another transaction it is the outer one's commit.
   * `derivedTables` (a Set, with `incremental`) names tables whose rows every start derives from the sources again: a
   * commit that wrote rows of these tables only does not save. The next save writes such a table whole, because the
   * journal addresses rows by position.
   * `concurrentReads: true` is for an isolated transaction that takes long (a source reload): readOperation answers from
   * the committed state meanwhile instead of waiting behind it.
   */
  transact(
    fn,
    {
      skipSaveIfUnchanged = false,
      cloneResult = true,
      lazyReadSnapshot = false,
      incremental = false,
      nested = false,
      isolated = false,
      privateInitialization = false,
      pluginVisible = true,
      sdkRequest = false,
      tracked = false,
      concurrentReads = false,
      deferSave = false,
      checkpoint = false,
      derivedTables = null,
      [callbackQueue]: owner = this,
    } = {},
  ) {
    // ponytail: a nested throw that the caller catches keeps that call's partial writes;
    // only the outermost transaction rolls back.
    // A frame that has finished (closed) no longer joins: its async continuations run later.
    // Inside an open isolated changeset a plain transact joins it too: every write made while
    // the changeset runs belongs to that changeset (Dataverse changesets are atomic).
    if (this.#savesEnded) return Promise.reject(hostEnded());
    assertPluginExecutionActive(this);
    assertTransactionAllowed(this);
    const active = transactionFrameOf(this);
    const service = owner.service === true,
      joins = nested || active?.working || (active && Object.is(joinedFrames.getStore(), active));
    if (!service && joins && active?.store === this && !active.closed)
      return (async () => {
        // A read beside a transaction joins further reads; anything else needs the queue. A read operation that anything
        // else joins may write from here on: its snapshot is taken first, so the commit saves the write, a failure rolls
        // it back and isUnmodifiedRead answers false.
        if ((active.readOnly || active.lazy) && !(skipSaveIfUnchanged && lazyReadSnapshot)) this.ensureReadSnapshot();
        if (checkpoint) this.#requireCheckpoint();
        const result = await fn();
        return cloneResult ? clone(result) : result;
      })();
    if (privateInitialization && (!this.unpublished || this.initializationFailed))
      throw new Error('Private initialization requires an unpublished, usable store.');
    const requestQueue = owner === this ? this.#requestCallbackQueue() : null;
    if (requestQueue) {
      owner = requestQueue;
      // Isolation is the queue's need here, not the request's: a plain transaction stays invisible to IsInTransaction.
      if (!isolated) pluginVisible = false;
      isolated = true;
    }
    this.#assertAttemptOpen(service);
    this.contendReadLeases();
    const frame = { store: this, working: null, initializing: privateInitialization, deferSave, tracker: null };
    frame.queue = owner;
    Object.assign(frame, { began: nextMoment(), lazy: lazyReadSnapshot, unsavedIfUnchanged: skipSaveIfUnchanged });
    let releaseCommits = null;
    const composing = isolated && concurrentReads ? { frame, ...Promise.withResolvers() } : null;
    if (composing) this.#composing = composing;
    // Queued and running transactions (transactionPending): an independent read does not queue behind one.
    this.transactionsQueued = (this.transactionsQueued ?? 0) + 1;
    this.#transactionsStarted++;
    const hasTurn = requestWaits('an earlier transaction of the local data');
    const run = owner.queue.then(() =>
      this.withOperationContext(
        /* NOSONAR: single-pass routine, splitting it would change shared state */ async () => {
          hasTurn();
          while (this.#commitHold) await this.#commitHold.promise;
          if (service) {
            releaseCommits = this.#holdCommits();
            this.#inPlace?.detach();
          }
          assertPluginExecutionActive(this);
          let startupDigest = null;
          try {
            if (privateInitialization) startupDigest = this.#startupDigestNow();
          } catch (error) {
            closeFrame(frame);
            this.#failStartup();
            throw error;
          }
          frame.parent = enclosingFrame(this);
          if (owner === this && !this.inTransaction() && !privateInitialization) this.#settleDefinitions();
          transactionFrames.enterWith(frame);
          composing?.resolve();
          // An isolated transaction works on a private copy of the committed state and publishes it at commit: a fork that
          // copies the tables and mappings it takes. A write that bypasses transact is lost at commit, and an
          // independent plugin commit inside it persists the working copy.
          const previousTracker = this.stateTracker;
          this.stateTracker = null;
          // Nothing changes the committed state where it is now: this transaction has the queue, and one that waits left it
          // (detach). What is known of these definitions holds for what a tracker finds untouched (StateTracker#began).
          // One that changes it where it is runs alone: whatever began beside an earlier transaction, and compares with
          // rows shared with this state (frame.base), has ended (#finishPluginCallbacks, #waitForRow).
          const began = this.#committedDefinitions();
          const begin = (tracker) => {
            if (tracker) tracker.began = began;
            return tracker;
          };
          frame.revision = this.revision;
          frame.recordCommits = this.#recordCommits;
          frame.mappingsRead = mappingsClock();
          if (isolated && !privateInitialization) frame.base = this._state;
          if (privateInitialization) frame.working = this._state;
          else if (isolated) {
            frame.working = this.#workingCopy(frame, this._state);
            begin(frame.tracker);
          }
          // A tracked or journaled transaction on the committed state records what it hands out (state-tracking.mjs):
          // a tracked one backs up only the tables and mappings it reached, a journaled one only the mappings (its rows
          // are journaled). Every other transaction copies as before.
          else if (!lazyReadSnapshot && (tracked || incremental))
            frame.tracker = this.stateTracker = begin(StateTracker.install(this._state, this.#tracking()));
          // Arbitrary extension callbacks retain the established full rollback
          // boundary. Core CRUD/declarative handlers use the bounded undo journal.
          // The isolated state getter activates inside the callback below. Journal the same working copy from
          // the start so section edits survive a restart without exposing pending values to outside readers.
          const rowTransaction = incremental ? new RowTransaction(this, { state: frame.working ?? this._state }) : null;
          const previousRows = this.rowTransaction;
          this.rowTransaction = rowTransaction;
          // The committed graph is already the rollback copy of an isolated
          // working graph. A second whole-state clone cannot improve isolation.
          let backup = null;
          if (!privateInitialization && isolated) backup = this._state;
          else if (!privateInitialization && !lazyReadSnapshot && !rowTransaction) backup = this.backupState();
          const boundary = {
            backup,
            sdkRequest,
            independentCommit: false,
            eventCount: 0,
            // Whether the commit may journal its difference from persistenceBackup (#deltaBaseline).
            deltaCommit: (tracked || incremental || isolated || !lazyReadSnapshot) && !checkpoint,
            checkpoint,
            // A callback without these options may also replace the state: then the commit writes a checkpoint.
            graph: tracked || incremental || isolated || lazyReadSnapshot ? null : this._state,
          };
          boundary.persistenceBackup = boundary.backup;
          if (lazyReadSnapshot)
            boundary.ensureSnapshot = () => {
              if (boundary.backup !== null) return;
              // Code that may write runs from here on: what it takes is copied first.
              frame.tracker ??= this.stateTracker = begin(StateTracker.install(this._state, this.#tracking()));
              boundary.backup = this.backupState();
              boundary.persistenceBackup = boundary.backup;
              boundary.deltaCommit = true;
            };
          const previousBoundary = this.pluginRollbackBoundary,
            previousTransaction = this.pluginInTransaction;
          boundary.parent = previousBoundary;
          const previousEvents = this.committedEventCandidates;
          this.committedEventCandidates = [];
          this.pluginRollbackBoundary = boundary;
          this.pluginInTransaction = isolated && (pluginVisible || previousTransaction === true);
          // Leaves the committed state to others, who then see and change it without this transaction's own changes. The
          // working objects stay (the pipeline holds references into them).
          const detach = () => {
            if (isolated) return;
            // Also a read: it may write later, through rows it holds already.
            this.promoteRowTransaction();
            boundary.ensureSnapshot?.();
            const backup = boundary.persistenceBackup;
            frame.working = this._state;
            this._state = lazyBackup(backup) ? backup.readersState() : this.copyState(backup);
            frame.base = this._state;
            this.isolatedCount++;
            isolated = true;
            pluginVisible = false;
          };
          // The transaction writes the committed state where it is, also once it has left that state to others (detach).
          const writesInPlace = !isolated && !privateInitialization;
          if (writesInPlace) {
            const inContext = AsyncLocalStorage.snapshot();
            frame.detach = () => inContext(detach);
            this.#inPlace = frame;
          }
          // Goes on from what is committed now, with the changes made so far (#waitForRow).
          frame.adopt = () => {
            this.#rebase(boundary, frame, true, { goesOn: true });
            frame.base = this._state;
            frame.revision = this.revision;
            frame.recordCommits = this.#recordCommits;
          };
          frame.isolate = () => {
            if (frame.callbacks || privateInitialization || !boundary.persistenceBackup) return;
            detach();
            frame.callbacks = {
              previous: this.#callbackWrites,
              queue: Promise.resolve(),
              numbers: this.#takenNumbers(frame.working),
              holder: frame,
            };
            this.#callbackWrites = frame.callbacks;
          };
          try {
            if (isolated) this.isolatedCount = (this.isolatedCount ?? 0) + 1;
            let result,
              succeeded = false;
            try {
              result = await fn();
              if (!boundary.transactionFailure) await this.#claimChangedRows(frame);
              succeeded = !boundary.transactionFailure;
            } finally {
              if (frame.callbacks) await this.#finishPluginCallbacks(frame.callbacks);
              if (!releaseCommits) {
                while (this.#commitHold) await this.#commitHold.promise;
                releaseCommits = this.#holdCommits();
              }
              this.#rebase(boundary, frame, succeeded);
            }
            if (boundary.transactionFailure) throw boundary.transactionFailure;
            // Derived state of whole-table replacements, written in this transaction (dataverse-rollup.mjs).
            this.beforeTransactionCommit?.({ isolated });
            this.companionScope?.assertState?.(this.state);
            this.restorePluginTraceLogs(boundary);
            const staged = this.stageOnCommit(this.committedEventCandidates);
            // A stage of a private initialization writes the state where it is and keeps no copy of the mappings to
            // compare them with: the next read of the metadata version digests them again.
            if (privateInitialization) mappingsChangedInPlace(this);
            else if (mappingsClock() !== frame.mappingsRead) this.#settleMappings(frame, writesInPlace);
            // The callback and the commit stagers have written everything: the containers are plain data for the save.
            frame.tracker?.release();
            // A result that cannot be detached must fail before any durable save or event publication.
            // Reads can opt out to keep nonenumerable SDK, paging and column metadata on their own projection.
            if (cloneResult) result = clone(result);
            // A read that changed nothing leaves the committed state as it is, also when something committed beside it.
            let publish = isolated && !lazyReadSnapshot;
            let followed = null;
            if (
              staged.length ||
              !skipSaveIfUnchanged ||
              boundary.independentCommit ||
              (privateInitialization && this.#startupChanged(startupDigest, frame)) ||
              (boundary.backup !== null && !unchangedSince(this.state, boundary.backup))
            ) {
              frame.committing = true;
              // A commit beside a waiting step that changes nothing leaves the message free to start again.
              const empty =
                frame.queue?.holder && !staged.length && !boundary.independentCommit && boundary.backup !== null;
              if (!empty || !unchangedSince(this.state, boundary.backup)) noteInMessage('acted');
              publish = isolated;
              const unsaved = derivedTables && !staged.length && !boundary.independentCommit;
              if (!unsaved || !this.#leaveUnsaved(derivedTables, rowTransaction)) await this.#saveCommit();
              // A journaled commit names the tables it wrote; a tracked one the tables that differ from its backup.
              let changed = null,
                difference = null;
              if (rowTransaction && !rowTransaction.promoted && !isolated) changed = rowTransaction.touchedTables();
              else if (!rowTransaction && boundary.persistenceBackup instanceof LazyBackup) {
                difference = boundary.persistenceBackup.difference(this.state);
                changed = difference?.sections.size === 0 ? difference.tables : null;
              } else if (this.deltaTables) changed = this.deltaTables;
              this.deltaTables = null;
              // A mapping that was changed where it is, with no metadata write logged, reads differently from here on.
              if (writesInPlace && this.#mappingsEdited(boundary, rowTransaction, !rowTransaction && changed !== null))
                mappingsChangedInPlace(this);
              followed = await this.#followedChanges();
              const onlyRows = !isolated && this.#changedOnlyRows(rowTransaction?.difference() ?? difference);
              this.committed(changed, { onlyRows });
              if (followed) Object.assign(followed, { tables: changed, onlyRows });
            } else if (privateInitialization && this.file) await this.storage.assertUnchanged();
            if (publish) this.#publish(frame, service);
            for (const follower of followed?.by ?? []) follower.committed(followed);
            if (privateInitialization) this.#startupStageEnded(startupDigest, frame);
            this.dispatchCommittedEvents(this.committedEventCandidates);
            this.afterStagedCommit(staged);
            for (const note of boundary.commitNotes ?? [])
              try {
                note();
              } catch {
                /* a note never changes the outcome */
              }
            return result;
          } catch (error) {
            const logged = lastMetadataSeq(frame.working ?? this._state);
            if (!rowTransaction?.promoted) rowTransaction?.rollback();
            frame.tracker?.release();
            this.rowIndexes = null;
            const rollback = error.persistenceFailure ? boundary.persistenceBackup : boundary.backup;
            // Elastic main operations commit independently, even inside a failed changeset or a failed PostOperation.
            // An isolated request (SOAP or custom API) can run PreValidation outside its transaction: keep those
            // completed SDK writes and events together. A visible changeset still rolls back as a unit. Trace facts are
            // platform diagnostics, not business writes.
            const keepElastic = Boolean(boundary.elasticWrites?.size),
              keepIndependent = boundary.independentCommit && (!isolated || !pluginVisible),
              keepTraces = Boolean(boundary.pluginTraceRows?.size);
            const retaining =
              !privateInitialization && !error.persistenceFailure && (keepElastic || keepIndependent || keepTraces);
            if (!privateInitialization && rollback !== null) {
              // Retained rows are added to a fork: the durable state shares what the transaction never reached.
              if (isolated || (retaining && lazyBackup(rollback)))
                this.state = this.#workingCopy(frame, restoredBase(rollback));
              else this.state = restoreOf(rollback);
            }
            this.#metadataWritesTakenBack(logged);
            if (retaining) this.#openRetention(frame, boundary);
            this.rollbacks++;
            this.afterTransactionRollback?.();
            for (const note of boundary.rollbackNotes ?? [])
              try {
                note(error);
              } catch {
                /* a note never changes the failure */
              }
            if (privateInitialization) {
              this.#failStartup();
              throw error;
            }
            if (!retaining) throw error;
            const retainedTraces = this.restorePluginTraceLogs(boundary);
            if (keepElastic || keepIndependent || retainedTraces)
              try {
                const events = keepIndependent ? this.committedEventCandidates.slice(0, boundary.eventCount) : [];
                await this.#commitRetained(
                  frame,
                  isolated,
                  keepElastic ? this.#restoreElasticWrites(boundary, events) : events,
                );
              } catch (saveError) {
                if (!isolated) this.state = restoreOf(boundary.persistenceBackup);
                this.#metadataWritesTakenBack(logged);
                this.rowIndexes = null;
                if (keepTraces) throw traceRetentionError(error, saveError);
                throw saveError;
              }
            throw error;
          } finally {
            if (rowTransaction?.promoted || (!rowTransaction && (!skipSaveIfUnchanged || boundary.backup !== null)))
              this.rowIndexes = null;
            frame.tracker?.release();
            this.stateTracker = previousTracker;
            this.rowTransaction = previousRows;
            this.pluginRollbackBoundary = previousBoundary;
            this.pluginInTransaction = previousTransaction;
            this.committedEventCandidates = previousEvents;
            if (isolated) this.isolatedCount -= 1;
            if (Object.is(this.#inPlace, frame)) this.#inPlace = null;
            closeFrame(frame);
          }
        },
        { fresh: true },
      ),
    );
    const settled = () => {
      releaseCommits?.();
      this.transactionsQueued--;
      this.#transactionsEnded++;
      if (!composing) return;
      composing.resolve();
      // A later transaction of this kind can have been queued meanwhile.
      if (Object.is(this.#composing, composing)) this.#composing = null;
    };
    frame.ended = run.then(settled, settled);
    // Those that waited for one of its rows go on in its place (#waitForRow).
    const done = frame.ended.then(async () => {
      await frame.waiters;
      frame.leaveQueue?.();
    });
    if (owner.holder) {
      const left = Promise.withResolvers();
      frame.leaveQueue = left.resolve;
      owner.queue = Promise.race([done, left.promise]);
    } else {
      owner.queue = done;
      frame.place = done;
    }
    return run;
  }
  /**
   * Whether `difference`, what a commit is proven to have changed (null: nothing is proven), is nothing but rows of business
   * tables and records of runs: no mapping, choice, setting or other section, and no row that a definition is read from.
   */
  #changedOnlyRows(difference) {
    if (!difference) return false;
    const { tables, sections, before } = difference;
    const withoutRuns = (simulator) => ({ ...simulator, flowRuns: null });
    const runsOnly = () => privateRecordEqual(withoutRuns(this.state.simulator), withoutRuns(before('simulator')));
    return (
      [...sections].every((key) => key === 'simulator' && runsOnly()) &&
      [...tables].every((table) => ROW_TABLES.has(table) || this.#holdsCustomRows(table))
    );
  }
  // A table of a publisher that the state maps and no standard or site definition describes.
  #holdsCustomRows(table) {
    return (
      /^[a-z\d]+_/.test(table) &&
      Boolean(untrackedMember(this.state.mappings, table)) &&
      !SOURCE_TABLE.test(table) &&
      !standardTableDef(table) &&
      !this.virtualTable(table)
    );
  }
  /** Makes the working copy of an isolated transaction the committed state. */
  #publish(frame, service = false) {
    this._state = frame.working;
    if (!service) this.#recordCommits++;
  }
  async #saveCommit() {
    const commit = this.traceCommit();
    try {
      await this.save();
    } catch (error) {
      commit?.fail(error);
      throw error;
    }
    commit?.end({
      attributes: {
        eventsStaged: this.committedEventCandidates.length,
        saveMs: this.lastSave?.durationMs ?? null,
        saveMode: this.lastSave?.mode ?? null,
      },
    });
  }
  /** Notes the written tables for the next save. False when the transaction wrote anything but rows of `derivedTables`. */
  #leaveUnsaved(derivedTables, transaction) {
    if (!transaction || transaction.promoted) return false;
    const written = transaction.touchedTables();
    if (!written.isSubsetOf(derivedTables)) return false;
    this.saveLater(written);
    return true;
  }
  /** Names tables whose rows changed in memory only: the next save writes them whole. */
  saveLater(tables) {
    for (const table of tables) this.#unsavedTables.add(table);
  }
  // What a rolled-back transaction keeps is journaled as the difference from the durable state, never as the row journal
  // of the transaction itself: that one holds the aborted writes.
  #openRetention(frame, boundary) {
    this.rowTransaction = null;
    if (!this.stateTracker?.covers(this.state)) {
      frame.tracker = this.stateTracker = StateTracker.install(this.state, this.#tracking());
      boundary.persistenceBackup ??= this.backupState();
    }
    boundary.deltaCommit = true;
  }
  /** Puts back the elastic rows of a rolled-back transaction and answers the events to keep with `events`. */
  #restoreElasticWrites(boundary, events) {
    for (const { mapping, row, removed } of boundary.elasticWrites.values()) {
      const rows = (this.state.tables[mapping.logicalName] ??= []),
        index = this.rowIndex(mapping, rows, recordKey(mapping, row));
      if (removed) {
        if (index >= 0) rows.splice(index, 1);
      } else if (index >= 0) rows[index] = clone(row);
      else rows.push(clone(row));
    }
    this.state.rowVersion = Math.max(this.state.rowVersion ?? 0, boundary.elasticVersion ?? 0);
    return [...new Set([...events, ...(boundary.elasticEvents ?? [])])];
  }
  async #commitRetained(frame, isolated, events) {
    noteInMessage('acted');
    const staged = this.stageOnCommit(events);
    frame.tracker?.release();
    await this.save();
    const followed = await this.#followedChanges();
    this.committed();
    if (isolated) this.#publish(frame);
    for (const follower of followed?.by ?? []) follower.committed(followed);
    this.dispatchCommittedEvents(events);
    this.afterStagedCommit(staged);
  }
  /** The digest a plain JSON file's stage is compared with; a journal has a baseline instead (#openStartupBaseline). */
  #startupDigestNow() {
    if (!this.file || this.#startup) return null;
    const cached = this.startupDigest;
    if (cached?.file === this.file && cached.digest === this.persistedDigest) return cached.value;
    return stateFingerprint(this.#keptState(this._state), { sortKeys: true });
  }
  /** Whether a stage has to save. A stage that leaves this to a later one only counts as a change of the state. */
  #startupChanged(digest, { deferSave }) {
    if (deferSave) return true;
    if (this.#startup) {
      this.#startupDelta = stateDelta(this.#keptState(this.#startup.view()), this.#keptState(this.state), {
        file: this.storage.sections,
      });
      return this.#startupDelta.length > 0;
    }
    if (digest === null) return true;
    const state = this.#keptState(this.state);
    // A stage that leaves the first checkpoint to a later one is not saved now, so its state is read whole here, as a
    // save reads it. Any other is read no further than the text the digest was taken of: the save reads the rest.
    if (this.#deferFirstCheckpoint) return stateDigest(state, { sortKeys: true }) !== digest.digest;
    return differsFromFingerprint(state, digest, { sortKeys: true });
  }
  #startupStageEnded(digest, { deferSave }) {
    this.#startupDelta = null;
    this.#startupUnsaved = deferSave;
    // An unsaved stage has not advanced the durable state: the next one is compared with the same digest.
    this.startupDigest =
      digest !== null && (deferSave || this.#deferFirstCheckpoint)
        ? { file: this.file, digest: this.persistedDigest, value: digest }
        : null;
  }
  #failStartup() {
    this.initializationFailed = true;
    this.unpublished = false;
    this._state = emptyState();
    this.startupDigest = null;
    this.#startupDelta = null;
    this.#closeStartupBaseline();
  }
  /** Rewrite a streamed checkpoint without copying the in-memory state. Queued
   * with writes; call during an idle period to bound append-journal disk usage. */
  compact() {
    if (this.#savesEnded) return Promise.reject(hostEnded());
    this.contendReadLeases();
    const run = this.queue.then(() => this.#holding(() => this.#compactRecords()));
    this.queue = run.catch(() => {});
    return run;
  }
  async #compactRecords() {
    if (this.#savesEnded) throw hostEnded();
    const oldSession = this.recordSession ?? this.storage?.recordSession;
    if (!oldSession) return this.save({ checkpoint: true });
    const compacted = await compactRecordGraph(untracked(this.state), oldSession.directory, oldSession.ownerKey);
    if (!compacted) return this.save({ checkpoint: true });
    let published = false;
    try {
      await this.#saveState(compacted.state, { checkpoint: true, live: this.state });
      // Records changed while the checkpoint was written: keep and persist the live tables.
      if (!compacted.publish()) return await this.#saveState(this.state, { checkpoint: true });
      published = true;
      this.recordSession = compacted.session;
      if (this.storage) this.storage.recordSession = compacted.session;
      this.startupDigest = null;
      this.retiredRecordSessions ??= new Set();
      this.retiredRecordSessions.add(oldSession);
      this.scheduleRecordRetirement();
      await this.collectRecordStorage();
    } finally {
      if (!published) {
        compacted.session.close();
        await this.collectRecordStorage();
      }
    }
  }
  retireRecordSessions() {
    for (const session of this.retiredRecordSessions ?? []) {
      if (session.hasLiveTables()) continue;
      try {
        session.close();
        this.retiredRecordSessions.delete(session);
      } catch (error) {
        this.recordCleanupError = error;
      }
    }
    if (!this.retiredRecordSessions?.size) {
      clearInterval(this.recordRetirementTimer);
      this.recordRetirementTimer = null;
    }
  }
  /** Close retired sessions now; recheck the ones that still back live tables
   * every 2 s (without holding the process open) until none remain. */
  scheduleRecordRetirement() {
    this.retireRecordSessions();
    if (!this.retiredRecordSessions?.size || this.recordRetirementTimer) return;
    this.recordRetirementTimer = setInterval(() => this.retireRecordSessions(), 2000);
    this.recordRetirementTimer.unref();
  }
  /* NOSONAR: single-pass routine, splitting it would change shared state */ async collectRecordStorage() {
    const session = this.recordSession;
    if (!session?.ownedDirectory) {
      this.recordGarbageCollection = { skipped: 'unverified-directory' };
      return this.recordGarbageCollection;
    }
    let matches;
    try {
      matches = this.recordStorageDirectoryMatches(session);
    } catch {
      // An unreadable directory is a mismatch: collection never fails a committed publication.
      matches = false;
    }
    if (!matches) {
      this.recordGarbageCollection = { skipped: 'directory-identity' };
      return this.recordGarbageCollection;
    }
    let lock;
    try {
      if (this.file) {
        const taken = await takeWriterLock(this.file, { onReclaim: (entry) => this.reportLockRecovery(entry) });
        if (taken.busy) return { skipped: 'active-writer' };
        lock = taken;
        await this.storage.assertUnchanged();
      }
      const encoded = encodeRecordReferences({ op: 'section', key: 'state', value: untracked(this.state) });
      const published = new Set(
        (encoded.recordRefs ?? []).flatMap((reference) => reference.table.files.map((file) => file.name)),
      );
      this.recordGarbageCollection = await collectRecordGarbage(session.directory, published);
      return this.recordGarbageCollection;
    } catch (error) {
      // Collection follows a committed checkpoint. Its failure must not turn a
      // successful publication into a business rollback against newer disk data.
      this.recordCleanupError = error;
      return { skipped: 'collection-failed', code: error.code ?? 'RecordCleanup' };
    } finally {
      if (lock)
        try {
          await releaseWriterLock(this.file, lock);
        } catch (error) {
          this.recordCleanupError = error;
        }
    }
  }
  recordStorageDirectoryMatches(session) {
    if (!this.file) return true;
    const intended = resolve(this.file) + '.records';
    return !fsSync.lstatSync(intended).isSymbolicLink() && fsSync.realpathSync.native(intended) === session.directory;
  }
  // Row writes go through writeRow/mutateRow/insertRow/removeRow, which keep every cached
  // row index of that array (rowIndexes: rows -> Map<name, RowKeyIndex>) current.
  writeRow(table, rows, index, row) {
    validateRowIndex(rows, index);
    noteInMessage('wrote');
    this.stateTracker?.reach('tables', table, rows);
    const indexes = this.rowIndexes?.get(rows),
      previous = indexes?.size ? rows[index] : undefined;
    if (this.rowTransaction) this.rowTransaction.set(table, rows, index, row);
    else Object.defineProperty(rows, index, { value: row, enumerable: true, configurable: true, writable: true });
    if (indexes?.size)
      for (const [name, entry] of indexes) if (!entry.moved(rows, index, previous, row)) indexes.delete(name);
  }
  mutateRow(table, rows, index, values) {
    assertPluginExecutionActive(this);
    validateRowIndex(rows, index);
    noteInMessage('wrote');
    // A row operation hands its table out first: an open backup copies it before the write, also when the caller
    // holds `rows` from before the transaction.
    this.stateTracker?.reach('tables', table, rows);
    const indexes = this.rowIndexes?.get(rows),
      keys = indexes?.size ? [...indexes].map(([name, entry]) => [name, entry, entry.keyOf(rows[index])]) : null;
    if (this.rowTransaction) this.rowTransaction.mutate(table, rows, index, values);
    else assignRowValues(rows.at(index), values);
    for (const [name, entry, previous] of keys ?? [])
      if (!entry.moved(rows, index, null, rows[index], previous)) indexes.delete(name);
  }
  insertRow(table, rows, row) {
    assertPluginExecutionActive(this);
    noteInMessage('wrote');
    this.stateTracker?.reach('tables', table, rows);
    const complete = this.beforeRowMembershipChange?.(table, rows, row, rows.length);
    if (this.rowTransaction) this.rowTransaction.insert(table, rows, rows.length, row);
    else rows.push(row);
    const indexes = this.rowIndexes?.get(rows);
    if (indexes?.size) for (const [name, entry] of indexes) if (!entry.appended(rows, row)) indexes.delete(name);
    complete?.();
  }
  /** A row that a write creates. It takes the organization's next version, unless the writer has given it one. */
  insertCreatedRow(table, rows, row) {
    this.insertRow(table, rows, withRowVersion(this, row));
  }
  /**
   * The object that `rows` holds for `row`, which was just written at `index`. A paged table holds a copy: only a change of
   * that one is stored, so it takes over what the running operation noted about `row`.
   */
  storedRow(rows, row, index = -1) {
    if (!pagedRecordsOf(rows)) return row;
    const stored = rows.at(index);
    for (const noted of [executionFrames, stepChoices, this.pluginFrames, this.pluginMainTargets])
      if (noted?.has(row)) noted.set(stored, noted.get(row));
    return stored;
  }
  /** System-owned plug-in trace facts survive a business rollback. Never retain another table this way. */
  appendPluginTraceLog(row) {
    this.state.tables.plugintracelog ??= [];
    this.insertRow('plugintracelog', this.state.tables.plugintracelog, row);
    let boundary = this.pluginRollbackBoundary;
    while (boundary?.parent) boundary = boundary.parent;
    if (boundary) {
      boundary.pluginTraceRows ??= new Map();
      boundary.pluginTraceRows.set(row.plugintracelogid, clone(row));
    }
  }
  /** Reconcile diagnostic facts after a savepoint rollback without duplicating traces already in its snapshot. */
  restorePluginTraceLogs(boundary) {
    while (boundary?.parent) boundary = boundary.parent;
    if (!boundary?.pluginTraceRows?.size || !this.state.mappings?.plugintracelog) return false;
    const rows = (this.state.tables.plugintracelog ??= []),
      ids = new Set(rows.map((row) => row.plugintracelogid));
    let restored = false;
    for (const [id, row] of boundary.pluginTraceRows) {
      if (ids.has(id)) continue;
      this.insertRow('plugintracelog', rows, clone(row));
      ids.add(id);
      restored = true;
    }
    return restored;
  }
  removeRow(table, rows, index) {
    assertPluginExecutionActive(this);
    validateRowIndex(rows, index);
    noteInMessage('wrote');
    this.stateTracker?.reach('tables', table, rows);
    const indexes = this.rowIndexes?.get(rows),
      removed = rows[index];
    const complete = this.beforeRowMembershipChange?.(table, rows, removed);
    if (this.rowTransaction) this.rowTransaction.remove(table, rows, index);
    else rows.splice(index, 1);
    if (indexes?.size)
      for (const [name, entry] of indexes) if (!entry.removed(rows, index, removed)) indexes.delete(name);
    complete?.();
  }
  /**
   * Brings the rows of a table to `next`, in that order, through the row operations of the running transaction. Rows of
   * the table that `next` contains are left alone; the others are removed, written or inserted at their place.
   */
  arrangeRows(table, next, keyOf) {
    const rows = (this.state.tables[table] ??= []),
      wanted = new Set(next.map(keyOf));
    for (let index = rows.length - 1; index >= 0; index--)
      if (!wanted.has(keyOf(rows[index]))) this.removeRow(table, rows, index);
    next.forEach((row, index) => {
      if (index < rows.length && keyOf(rows[index]) === keyOf(row)) {
        if (rows[index] !== row) this.writeRow(table, rows, index, row);
        return;
      }
      const moved = rows.findIndex((other, position) => position > index && keyOf(other) === keyOf(row));
      if (moved >= 0) this.removeRow(table, rows, moved);
      this.insertRowAt(table, rows, index, row);
    });
    while (rows.length > next.length) this.removeRow(table, rows, rows.length - 1);
  }
  insertRowAt(table, rows, index, row) {
    if (index === rows.length) return this.insertRow(table, rows, row);
    assertPluginExecutionActive(this);
    noteInMessage('wrote');
    this.stateTracker?.reach('tables', table, rows);
    const complete = this.beforeRowMembershipChange?.(table, rows, row, index);
    if (this.rowTransaction) this.rowTransaction.insert(table, rows, index, row);
    else rows.splice(index, 0, row);
    // The cached indexes know rows appended at the end, not in between: the next lookup builds them again.
    this.rowIndexes?.delete(rows);
    complete?.();
  }
  /**
   * The cached index `name` of a row array (see RowKeyIndex), built on first use and
   * rebuilt when the array length no longer matches. A `scoped` index lives only for the
   * current transaction frame, so direct row edits between transactions cannot leave it stale;
   * outside a transaction it returns null and callers scan.
   */
  rowKeyIndex(rows, name, keyOf, { scoped = false, wild = false } = {}) {
    let frame;
    if (scoped) {
      frame = transactionFrameOf(this);
      if (!frame || frame?.store !== this || frame.closed) return null;
    }
    this.rowIndexes ??= new WeakMap();
    let indexes = this.rowIndexes.get(rows);
    if (!indexes) {
      indexes = new Map();
      this.rowIndexes.set(rows, indexes);
    }
    let entry = indexes.get(name);
    if (!entry || entry.length !== rows.length || entry.frame !== frame) {
      entry = new RowKeyIndex(rows, keyOf, { frame, wild, work: workOf(this) });
      indexes.set(name, entry);
    }
    return entry;
  }
  /** Drop one cached index after a failed validity check, so the next lookup rebuilds it. */
  dropRowKeyIndex(rows, name) {
    this.rowIndexes?.get(rows)?.delete(name);
  }
  rowIndex(mapping, rows, id, options = {}) {
    if (isElastic(mapping)) return this.elasticRowIndex(mapping, rows, id, options);
    return this.rowPositions(mapping, rows, id)?.[0] ?? -1;
  }
  /**
   * The position of the elastic row whose primary key equals `id` in its partition, or -1. Answered through the
   * index keyed by primary key and partition, which the row choke points keep current like the primary-key index.
   */
  elasticRowIndex(mapping, rows, id, options) {
    const key = typeof id === 'string' && id.includes('=') ? parseKeySegment(id) : null;
    const primary = key?.[mapping.idColumn] ?? id;
    const partition = key?.partitionid ?? options.partitionId ?? null;
    const column = mapping.idColumn,
      indexName = options.scoped ? 'elasticRowUid' : 'elasticRowKey',
      lookup = elasticKeyOf(primary, partition),
      scan = () => {
        countWork(this, 'rowsVisited', rows.length);
        return rows.flatMap((row, index) =>
          equal(row[column], primary) && samePartition(row.partitionid, partition) ? [index] : [],
        );
      };
    const positions =
      lookup === undefined
        ? scan()
        : // Scoped (uniqueness checks) as in rowPositions: rebuilt per transaction, so it never answers a stale miss.
          this.indexedPositions(rows, `${indexName}\u0000${column}`, {
            keyOf: (row) => elasticKeyOf(row?.[column], row?.partitionid),
            key: lookup,
            scan,
            scoped: options.scoped === true,
          });
    return positions[0] ?? -1;
  }
  /**
   * Ascending positions of the rows whose key in the cached index `name` equals `key` (keyOf maps a row to its key).
   * A hit is checked against its row; a stale index is rebuilt once, and `scan` answers when the index cannot.
   */
  indexedPositions(rows, name, { keyOf, key, scan, scoped = false }) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const entry = this.rowKeyIndex(rows, name, keyOf, { scoped });
      if (!entry || entry.linear) return scan();
      const found = entry.get(key);
      // Validity check on hit: a position whose row no longer carries the key means the
      // array changed outside the row choke points; rebuild once.
      if (found.every((index) => rows[index] !== undefined && entry.keyOf(rows[index]) === key)) return found;
      this.dropRowKeyIndex(rows, name);
    }
    return scan();
  }
  /**
   * Ascending positions of the rows whose primary key equals `id` (the store's coercive
   * equality), through the primary-key index; null-safe linear scan for non-string ids.
   */
  rowPositions(mapping, rows, id, { scoped = false } = {}) {
    const paged = pagedRecordsOf(rows)?.primaryPositions(mapping.idColumn, id);
    if (paged !== undefined && paged !== null) return paged;
    const column = mapping.idColumn,
      linear = () => {
        countWork(this, 'rowsVisited', rows.length);
        return rows.flatMap((row, index) => (equal(row[column], id) ? [index] : []));
      };
    // Non-string identifiers keep the coercive comparison of the linear scan.
    if (typeof id !== 'string') return linear();
    // A scoped index (uniqueness checks) is rebuilt per transaction, so it never answers a stale miss across writes.
    return this.indexedPositions(rows, `${scoped ? 'uid' : 'id'}\u0000${column}`, {
      keyOf: primaryKeyOf(column),
      key: comparable(id),
      scan: linear,
      scoped,
    });
  }
  /**
   * The stored rows of a local table whose primary key is one of `ids` (string ids), in table
   * order; null when the caller must scan (site/expiring tables, non-string keys).
   */
  primaryKeySubset(mapping, ids, { portalRequest = false } = {}) {
    const name = mapping.logicalName,
      rows = portalRequest ? this.portalReadRows(name, { readOnly: true }) : this.tableRows(name, { readOnly: true });
    if (rows !== untrackedMember(this.state.tables, name) || !ids.every((id) => typeof id === 'string')) return null;
    if (
      !pagedRecordsOf(rows)?.keyTree &&
      this.rowKeyIndex(rows, `id\u0000${mapping.idColumn}`, primaryKeyOf(mapping.idColumn)).linear
    )
      return null;
    const positions = new Set();
    for (const id of ids) for (const position of this.rowPositions(mapping, rows, id)) positions.add(position);
    return [...positions].sort((a, b) => a - b).map((position) => rows[position]);
  }
  /** A synchronous SDK request has its own atomic write, unless its caller
   * already participates in the plugin transaction. Independent PreValidation
   * requests commit before a later primary-operation rejection. */
  sdkMutation(fn) {
    if (!this.hasOperationContext()) return this.withOperationContext(() => this.sdkMutation(fn));
    this.openReadLane();
    const savepoint = this.sdkSavepoint();
    try {
      const result = fn();
      savepoint.commit();
      return result;
    } catch (error) {
      savepoint.rollback();
      this.markPluginTransactionFailure(error);
      throw error;
    } finally {
      savepoint.close();
    }
  }
  /** sdkMutation for an SDK call on the asynchronous pipeline (a flow Dataverse action, data.mjs createRecordAsync): the
   * same savepoint, held until fn's promise settles. The caller runs inside the store's transaction queue (the flow run's
   * transaction), so no other write interleaves while the call awaits its I/O. `joined` commits the call with that
   * transaction, also outside a plug-in. */
  async sdkMutationAsync(fn, options) {
    if (!this.hasOperationContext()) return this.withOperationContext(() => this.sdkMutationAsync(fn, options));
    const savepoint = this.sdkSavepoint(options);
    try {
      const result = await fn();
      savepoint.commit();
      return result;
    } catch (error) {
      savepoint.rollback();
      this.markPluginTransactionFailure(error);
      throw error;
    } finally {
      savepoint.close();
    }
  }
  /** A Retrieve or RetrieveMultiple step's SDK write commits in a transaction of its own (native readNested: the
   * children persist after the read's own fault). A read outside any transaction (pluginReadOnly: none of its own, and
   * never one borrowed from another request) opens a private lane at its first SDK write: from then on the read works on
   * a copy of the committed state, so the step sees its own writes while other operations do not. When the read ends
   * (closeReadLane) the rows its SDK writes left, its committed events and its trace rows commit in one transaction queued
   * behind the open ones, rebased onto the state they leave: created rows are inserted, changed columns set, deleted rows
   * removed. ponytail: the lane copies the state once (O(state) per lane, only for a read whose step writes) and keeps
   * last-writer-wins columns; a row another transaction deleted meanwhile is not recreated by a column change. */
  openReadLane() {
    if (this.pluginReadOnly !== true || this.pluginRollbackBoundary || this.pluginReadLane) return;
    // What the lane began on is a backup of its own copy: other requests go on changing the committed state in place, and
    // a row they add meanwhile is not one the lane removed.
    const working = this.copyState(this._state),
      tracker = StateTracker.install(working, this.#tracking()),
      base = tracker?.backup() ?? this.copyState(working),
      frame = { store: this, working, initializing: false, parent: transactionFrames.getStore() },
      boundary = { backup: null, independentCommit: false, eventCount: 0, parent: null };
    const lane = {
      base,
      tracker,
      frame,
      boundary,
      previous: {
        frame: frame.parent,
        stateTracker: this.stateTracker,
        rowTransaction: this.rowTransaction,
        committedEventCandidates: this.committedEventCandidates,
      },
    };
    this.isolatedCount = (this.isolatedCount ?? 0) + 1;
    transactionFrames.enterWith(frame);
    this.pluginReadLane = lane;
    this.pluginRollbackBoundary = boundary;
    this.pluginReadOnly = false;
    this.stateTracker = tracker;
    this.rowTransaction = null;
    this.committedEventCandidates = [];
  }
  /** Ends the lane `closeReadLane` finds opened since `previous` (the lane before the read began): `failure` is the read's
   * own error, after which only the SDK writes that completed (and its trace rows) commit, plus what a rollback note
   * stages on its own (stageFaultedRead). */
  closeReadLane(previous, failure = null) {
    const lane = this.pluginReadLane;
    if (!lane || lane === previous || lane.closed) return;
    lane.closed = true;
    const { boundary, frame } = lane,
      base = backupView(lane.base),
      committed = boundary.independentCommit ? backupView(boundary.backup) : null,
      events = failure
        ? (this.committedEventCandidates ?? []).slice(0, boundary.eventCount)
        : [...(this.committedEventCandidates ?? [])],
      traces = [...(boundary.pluginTraceRows?.values() ?? [])].map((row) => clone(row));
    closeFrame(frame);
    this.isolatedCount--;
    transactionFrames.enterWith(lane.previous.frame);
    this.pluginReadLane = previous ?? null;
    this.pluginRollbackBoundary = null;
    this.pluginReadOnly = true;
    this.stateTracker = lane.previous.stateTracker;
    this.rowTransaction = lane.previous.rowTransaction;
    this.committedEventCandidates = lane.previous.committedEventCandidates;
    this.rowIndexes = null;
    if (failure)
      for (const note of boundary.rollbackNotes ?? [])
        try {
          note(failure);
        } catch {
          /* a note never changes the failure */
        }
    const changes = committed ? laneChanges(base, committed) : [];
    lane.tracker?.release();
    if (!changes.length && !events.length && !traces.length) return;
    const commit = this.withOperationContext(
      () =>
        this.transact(
          () => {
            if (frame.commitIdentity) transactionFrameOf(this).commitIdentity = frame.commitIdentity;
            const shift = rebaseVersions(this.state, base, committed);
            applyLaneChanges(this, changes, shift);
            rebaseEventVersions(shift, events);
            if (changes.length) applyLaneFiles(this.state, base, committed);
            for (const row of traces) {
              const rows = (this.state.tables.plugintracelog ??= []);
              if (!rows.some((value) => value.plugintracelogid === row.plugintracelogid))
                this.insertRow('plugintracelog', rows, row);
            }
            this.committedEventCandidates.push(...events);
          },
          { skipSaveIfUnchanged: true, tracked: true },
        ),
      { fresh: true },
    );
    const tracked = commit
      .catch((error) => {
        this.committedEventErrors ??= [];
        this.committedEventErrors.push({ code: error.code ?? 'ReadLaneCommitError', message: error.message });
        throw error;
      })
      .finally(() => this.readLaneCommits.delete(tracked));
    tracked.catch(() => {});
    this.readLaneCommits ??= new Set();
    this.readLaneCommits.add(tracked);
  }
  /** Resolves once the read lanes closed so far committed (rejects with a lane's commit failure). */
  async settleReadLanes() {
    await Promise.all(this.readLaneCommits ?? []);
  }
  // One SDK call's savepoint (sdkMutation, sdkMutationAsync): commit, rollback, then close.
  sdkSavepoint({ joined = this.pluginInTransaction === true } = {}) {
    assertPluginExecutionActive(this);
    this.assertPluginTransactionActive();
    this.ensureReadSnapshot();
    const previousBoundary = this.pluginRollbackBoundary,
      previousRows = this.rowTransaction;
    const pluginCaller = Boolean(this.pluginParentContext || pluginInvocationDepth(this) > 0);
    const mappingsRead = mappingsClock();
    const previousFailures = [];
    if (!pluginCaller || !joined)
      for (let parent = previousBoundary; parent; parent = parent.parent)
        previousFailures.push([parent, parent.transactionFailure]);
    // A nested RowTransaction is the call's savepoint: it journals the call's row writes instead of copying the
    // whole state first. Handler code that may write arbitrary state promotes it (promoteRowTransaction), which
    // fills boundary.backup with the complete pre-call copy. Without that the call's rollback takes back what a
    // journal does (row-transaction.mjs): no table removed or replaced, no row changed without a row operation.
    const savepoint = new RowTransaction(this);
    const boundary = {
      backup: null,
      independentCommit: false,
      eventCount: this.committedEventCandidates?.length ?? 0,
      parent: previousBoundary,
    };
    this.pluginRollbackBoundary = boundary;
    this.rowTransaction = savepoint;
    // The rollback point moves past this call. The backup it replaces is closed unless commit still uses it (persistenceBackup).
    const advance = () => {
      const replaced = previousBoundary.backup;
      previousBoundary.backup = this.backupState();
      if (replaced !== previousBoundary.persistenceBackup) closeBackup(replaced);
    };
    return {
      commit: () => {
        this.assertPluginTransactionActive();
        this.rowTransaction = previousRows;
        // A transaction dedicated to one SDK request commits the whole request. An
        // intermediate write (e.g. the parent of a deep insert) cannot move its rollback point.
        if (!joined && previousBoundary && !previousBoundary.sdkRequest) {
          advance();
          previousBoundary.independentCommit = true;
          previousBoundary.eventCount = this.committedEventCandidates?.length ?? 0;
        }
      },
      rollback: () => {
        this.rowTransaction = previousRows;
        // Keep table/row references held by an enclosing synchronous pipeline
        // intact while removing every failed request's transactional write.
        if (boundary.backup !== null) restoreBackupInPlace(this.state, boundary.backup);
        else savepoint.rollback(this.state, restoreInPlace);
        this.stateTracker?.restored();
        // The mappings are the same objects with what they held before the call (metadata-version.mjs).
        mappingsRestoredInPlace(this, mappingsRead);
        this.rowIndexes = null;
        this.restorePluginTraceLogs(boundary);
        if (this.committedEventCandidates) this.committedEventCandidates.length = boundary.eventCount;
        // A flow or an independent PreValidation step may handle a failed request. Its transaction failure
        // stays with that request. A nested SDK call that joined an active plug-in transaction still aborts it.
        for (const [parent, failure] of previousFailures) {
          if (failure === undefined) delete parent.transactionFailure;
          else parent.transactionFailure = failure;
        }
        if (!joined && boundary.independentCommit && previousBoundary) {
          advance();
          previousBoundary.independentCommit = true;
          previousBoundary.eventCount = boundary.eventCount;
        }
      },
      close: () => {
        savepoint.close();
        // The call is over, so nothing goes back to its rollback point. Left open, it would copy every table the rest of
        // the transaction reaches and keep those copies until the end.
        closeBackup(boundary.backup);
        closeBackup(boundary.persistenceBackup);
        this.pluginRollbackBoundary = previousBoundary;
        this.rowTransaction = previousRows;
      },
    };
  }
  /** A failed OrganizationService operation terminates its synchronous caller's
   * transaction. Savepoints retain rollback precision, but cannot make a caught
   * service fault into a successful outer operation. */
  markPluginTransactionFailure(cause) {
    if (cause?.code === 'LocalPluginExecutionExpired' || transactionFrameOf(this, { closed: true })?.closed) return;
    // A request refused before it wrote anything leaves the transaction usable for a plug-in that catches the fault: a
    // missing row (recorded native sdkSurface: Update of a missing id faults 0x80040217), an unknown column (0x80041103) and
    // an Update or Delete privilege refusal, which natively comes before any step (runAsSecond); a refused Create does not.
    if (cause?.code === 'NotFound' || cause?.details?.innerCode === '0x80040217' || cause?.details?.refusedBeforeWrite)
      return;
    // A local limitation (501: the plug-in receives a NotSupportedException, never a native fault) is not a native abort:
    // its savepoint rolled the call back and the caller's transaction stays usable, so later calls are not reported as
    // the native 0x8009000c.
    if (cause instanceof DataError && cause.status === 501) return;
    if (
      !this.pluginInTransaction ||
      !this.pluginRollbackBoundary ||
      !(this.pluginParentContext || pluginInvocationDepth(this) > 0)
    )
      return;
    const failure = new DataError(
      'ISV code reduced the open transaction count. Custom plug-ins should not catch exceptions from OrganizationService calls and continue processing.',
      400,
      'PluginTransactionAborted',
      { innerCode: '0x8009000c', cause: cause?.message ?? String(cause) },
    );
    for (let boundary = this.pluginRollbackBoundary; boundary; boundary = boundary.parent)
      boundary.transactionFailure ??= failure;
  }
  assertPluginTransactionActive() {
    for (let boundary = this.pluginRollbackBoundary; boundary; boundary = boundary.parent)
      if (boundary.transactionFailure) throw boundary.transactionFailure;
  }
  checkpointElastic(mapping, row, removed = false) {
    if (!isElastic(mapping)) return;
    const key = `${mapping.logicalName}\u0000${recordKey(mapping, row)}`;
    for (let boundary = this.pluginRollbackBoundary; boundary; boundary = boundary.parent) {
      boundary.elasticWrites ??= new Map();
      boundary.elasticWrites.set(key, { mapping, row: clone(row), removed });
      boundary.elasticVersion = this.state.rowVersion ?? 0;
    }
    this.elasticCommitSequence = (this.elasticCommitSequence ?? 0) + 1;
  }
  /**
   * Keeps the write of an elastic row and its committed event, which no rollback takes back. `event` records it. A bulk
   * message takes the event of a row when the PostOperation steps of the row start (elastic-bulk.mjs).
   */
  commitElastic(mapping, row, options, event, removed = false) {
    const record = () => {
      event();
      this.keepElasticEvent(mapping);
    };
    if (options.bulkRow) options.bulkRow.hold(record);
    else record();
    this.checkpointElastic(mapping, row, removed);
  }
  /** What the committed event of a row that a bulk message of an elastic table writes says about that message. */
  bulkRowEvent({ bulkRow }, frame) {
    if (!bulkRow) return { frame };
    return { fromBulk: true, frame: { ...frame, bulkOrigin: true, delegatedSourceOperation: bulkRow.parent(40) } };
  }
  /** The last committed event of an elastic table stays when the open transactions roll back. */
  keepElasticEvent(mapping) {
    const lastEvent = this.committedEventCandidates?.at(-1);
    if (lastEvent?.entity !== mapping.logicalName) return;
    for (let boundary = this.pluginRollbackBoundary; boundary; boundary = boundary.parent) {
      boundary.elasticEvents ??= [];
      boundary.elasticEvents.push(lastEvent);
    }
  }
  /** Opaque key for pairing in-transaction work with its eventual committed events, even when only a
   * retained subset commits. A read lane carries the same key into the transaction that rebases its writes. */
  commitIdentity() {
    const frame = transactionFrameOf(this);
    if (!frame) return null;
    frame.commitIdentity ??= Object.freeze({});
    return frame.commitIdentity;
  }
  setCommittedEvents(provider) {
    this.committedEvents = typeof provider === 'function' ? provider : null;
  }
  addCommittedEvents(provider) {
    if (typeof provider !== 'function') throw new DataError('Committed event consumer must be a function.');
    this.committedEventConsumers ??= new Set();
    this.committedEventConsumers.add(provider);
    return () => this.committedEventConsumers.delete(provider);
  }
  /** A commit stager runs synchronously inside the committing transaction, right before its save, with that commit's
   * events (read-only) and the sequence their dispatch will carry: rows it writes commit or roll back with the events'
   * rows. A function it returns runs after the commit (never after a failed one). A throwing stager fails the commit. */
  addCommitStager(fn) {
    if (typeof fn !== 'function' || fn.constructor?.name === 'AsyncFunction')
      throw new DataError('Commit stagers must be synchronous functions.', 400, 'InvalidCommitStager');
    this.commitStagers ??= new Set();
    this.commitStagers.add(fn);
    return () => this.commitStagers.delete(fn);
  }
  stageOnCommit(events) {
    if (!events?.length || !this.commitStagers?.size) return [];
    const sequence = (this.committedEventSequence ?? 0) + 1,
      after = [];
    /* NOSONAR */ for (const stage of [...this.commitStagers]) {
      const done = stage(events, { sequence });
      if (typeof done === 'function') after.push(done);
    }
    return after;
  }
  afterStagedCommit(after) {
    for (const done of after)
      try {
        done();
      } catch (error) {
        this.committedEventErrors ??= [];
        this.committedEventErrors.push({ code: error.code ?? 'CommitStagerError', message: error.message });
        if (this.committedEventErrors.length > 50) this.committedEventErrors.shift();
      }
  }
  /** Synchronous storage observers stage derived local state inside the current transaction. */
  addMutationObserver(fn, { matches } = {}) {
    if (
      typeof fn !== 'function' ||
      fn.constructor?.name === 'AsyncFunction' ||
      (matches !== undefined && (typeof matches !== 'function' || matches.constructor?.name === 'AsyncFunction'))
    )
      throw new DataError(
        'Mutation observers and their matchers must be synchronous functions.',
        400,
        'InvalidMutationObserver',
      );
    const observer = { fn, matches };
    this.mutationObservers ??= new Set();
    this.mutationObservers.add(observer);
    return () => this.mutationObservers.delete(observer);
  }
  /** Synchronous delete admission runs before plug-ins and cascading writes, including SDK deletes. */
  addDeleteGuard(fn) {
    if (typeof fn !== 'function' || fn.constructor?.name === 'AsyncFunction')
      throw new DataError('Delete guards must be synchronous functions.', 400, 'InvalidDeleteGuard');
    this.deleteGuards ??= new Set();
    this.deleteGuards.add(fn);
    return () => this.deleteGuards.delete(fn);
  }
  /** The record stamp (createdon, modifiedon) now, in whole seconds, held across a small backward step of the wall clock
   * (runtime-clock.mjs stampMs) so a later write never looks older. */
  recordStamp() {
    return isoUtc(stampMs(this, this.clock));
  }
  /** When and in which order an operation's PostOperation began: native creates its asynchronous jobs then, so a nested
   * operation's job is created after its caller's (corpus depth.json: job createdon and ids rise with Depth). */
  operationMark() {
    this.operationSequence = (this.operationSequence ?? 0) + 1;
    return { at: this.clock.now(), sequence: this.operationSequence };
  }
  /** The span (or request-context ids) current when `event` was recorded (tracing), or null. */
  stagingSpan(event) {
    return (event && typeof event === 'object' && this.stagingSpans?.get(event)) || null;
  }
  /** Tells the storage observers of a row that changed outside a record operation, which no step and no flow follows. */
  noteRowChange(entity, row, attributes) {
    runMutationObservers(this, { entity, operation: 'update', row: clone(row), submittedAttributes: attributes }, {});
  }
  /** The stored row of `row` now: a step of the same operation that updates the row stores another object. */
  currentRow(entity, row) {
    const mapping = this.resolveMapping(entity, { readOnly: true }),
      rows = this.tableRows(mapping.logicalName, { readOnly: true }),
      index = this.rowIndex(mapping, rows, row[mapping.idColumn], { partitionId: row.partitionid });
    return index < 0 ? row : rows[index];
  }
  // `rowAfterSteps` of a committed event: the row with what synchronous PostOperation steps wrote to it, only when they
  // changed it. `row` stays the operation's own result, which asynchronous steps read.
  #rowAfterSteps(entity, operation, row, { messageEvent } = {}) {
    if (messageEvent || !this.commitStagers?.size || !['create', 'update'].includes(operation)) return {};
    const current = this.currentRow(entity, row);
    return current === row || isDeepStrictEqual(current, row) ? {} : { rowAfterSteps: clone(current) };
  }
  // The modes that steps with cases chose for the record, which its asynchronous jobs and delayed rules keep.
  #stepCasesOf(row, records) {
    const choices = stepChoices.get(row);
    const rows = (records ?? []).map((record) => stepChoices.get(record) ?? {});
    return {
      ...(choices && Object.keys(choices).length ? { stepCases: clone(choices) } : {}),
      ...(rows.some((entry) => Object.keys(entry).length) ? { rowStepCases: clone(rows) } : {}),
    };
  }
  recordCommittedEvent(entity, operation, row, attributes, details = {}) {
    if (
      !this.mutationObservers?.size &&
      (!(this.committedEvents || this.committedEventConsumers?.size || this.commitStagers?.size) ||
        !this.committedEventCandidates)
    )
      return;
    const depth = pluginOperationDepth(this);
    // correlationId is the request's (request-context.mjs), a separate field: the per-root-event chain ids stay as they are.
    const event = {
      entity,
      operation,
      row: clone(row),
      ...this.#rowAfterSteps(entity, operation, row, details),
      submittedAttributes: [...attributes],
      ...clone(details),
      ...this.#stepCasesOf(row, details.records),
      frame: clone(details.frame ?? this.pluginFrames?.get(row) ?? {}),
      chain: this.flowChain ? clone(this.flowChain) : null,
      correlationId: currentRequest()?.correlationId ?? null,
      operationMark: details.operationMark ?? this.operationMark(),
      // The SDK run-as user and the platform main operation's user at the write: its asynchronous jobs run as them.
      executionUserId: this.pluginExecutionUserId ?? null,
      platformUserId: this.pluginPlatformUserId ?? null,
      // The Depth of a nested operation, which its background classic workflows continue from.
      ...(depth > 1 ? { operationDepth: depth } : {}),
    };
    // The operation's synchronous caller chain, for its asynchronous jobs' ParentContext (plugin-sdk-parent.mjs
    // asynchronousParentChain): a named message's steps see it directly, a record operation under its main operation.
    if (event.frame && typeof event.frame === 'object' && event.frame.asyncCallerParent === undefined)
      event.frame.asyncCallerParent = asyncCallerParent(
        workflowOperationParent(this, depth) ?? this.pluginParentContext ?? pluginInvocationSdkParent(this),
      );
    // The staging span (tracing): kept beside the event, never in it (the event is persisted in asyncoperation.data), so a
    // job staged from it remembers it as its parent (committed-work.mjs stage, stagingSpan).
    const staging = this.traces?.enabled ? (this.traces.current() ?? currentRequest()) : null;
    if (staging?.traceId) {
      this.stagingSpans ??= new WeakMap();
      this.stagingSpans.set(event, staging);
    }
    runMutationObservers(this, event, details);
    if (
      (this.committedEvents || this.committedEventConsumers?.size || this.commitStagers?.size) &&
      this.committedEventCandidates
    )
      this.committedEventCandidates.push(event);
  }
  dispatchCommittedEvents(events) {
    if (!events.length) return;
    const captured = clone(events),
      commitIdentity = transactionFrameOf(this)?.commitIdentity,
      providers = [this.committedEvents, ...(this.committedEventConsumers ?? [])].filter(Boolean),
      sequence = (this.committedEventSequence = (this.committedEventSequence ?? 0) + 1);
    this.committedEventDispatches ??= new Set();
    const delivery = new Promise((resolve) =>
      queueMicrotask(() => {
        for (const provider of providers)
          try {
            provider(clone(captured), { sequence, commitIdentity });
          } catch (error) {
            this.committedEventErrors ??= [];
            this.committedEventErrors.push({
              code: error.code ?? 'CommittedEventConsumerError',
              message: error.message,
              sequence,
            });
            if (this.committedEventErrors.length > 50) this.committedEventErrors.shift();
          }
        resolve();
      }),
    ).finally(() => this.committedEventDispatches.delete(delivery));
    this.committedEventDispatches.add(delivery);
  }
  async flushCommittedEvents() {
    while (this.committedEventDispatches?.size) await Promise.all(this.committedEventDispatches);
  }
  /** Whether nothing but a service, whose writes the commit keeps, committed since `revision` in the open transaction. */
  #isCurrent(revision) {
    if (revision === this.revision) return true;
    const frame = transactionFrameOf(this);
    return revision >= frame.revision && revision < this.revision && frame.recordCommits === this.#recordCommits;
  }
  /** Runtime composition may omit an unused result; inputs and default snapshots remain detached. */
  async replaceState(
    state,
    {
      expectedSnapshot,
      expectedDigest,
      expectedRevision,
      returnSnapshot = true,
      cloneInput = true,
      skipSaveIfUnchanged = false,
      // Inside a transaction this replacement joins it (the caller built the state from that transaction's state).
      nested = false,
      ...unknown
    } = {},
  ) {
    assertKnownOptions('store.replaceState(state, options)', unknown, [
      'expectedSnapshot',
      'expectedDigest',
      'expectedRevision',
      'returnSnapshot',
      'cloneInput',
      'skipSaveIfUnchanged',
      'nested',
    ]);
    return this.transact(
      () => {
        if (expectedRevision !== undefined && !this.#isCurrent(expectedRevision))
          throw replacementConflict(this.#tablesCommittedSince(expectedRevision));
        if (expectedDigest !== undefined && this.snapshotDigest() !== expectedDigest) throw replacementConflict();
        if (expectedSnapshot !== undefined && JSON.stringify(this.snapshot()) !== expectedSnapshot)
          throw replacementConflict();
        const next = normalizeState(state, this.presetLibrary, this.platformConfig, !cloneInput);
        // Replacement never edits the old graph. Retain it as the rollback input
        // instead of copying it on the successful path; failed saves still restore
        // a detached copy through the ordinary transaction rollback.
        const boundary = this.pluginRollbackBoundary;
        const frame = transactionFrameOf(this);
        if (frame?.store === this && frame.initializing) {
          // No readers have been published. A failed initialization discards
          // the store, so its superseded graph need not survive the streamed
          // commit as a rollback input. The durable file remains authoritative.
          this._state = next;
        } else {
          boundary.backup ??= this.state;
          boundary.persistenceBackup ??= this.state;
        }
        this.state = next;
        // A replaced state (preset apply, import, reset) is stamped from the clock again, not held at the old state's stamps.
        releaseStamps(this);
        this.onCommit(() => this.replacedListeners?.forEach((listener) => listener()));
        return returnSnapshot ? this.state : undefined;
      },
      { cloneResult: returnSnapshot, lazyReadSnapshot: true, skipSaveIfUnchanged, nested },
    );
  }
  /**
   * Read-only tables a host derives from the portal export (site components,
   * web role memberships): provider() -> { tables: { logical: { mapping, rows } },
   * relationships: { logical: { navigation: rel } } }. Local mappings and rows win.
   */
  setSiteTables(provider) {
    this.virtualTables = typeof provider === 'function' ? provider : null;
  }
  /**
   * The site's observed platform behaviour (createSimulator `observed`,
   * lib/project-config.mjs observedConfig). rules() reads anonymousDataAccess.
   */
  setObserved(observed) {
    this.observed = observed ?? null;
  }
  /** The site's authorization bridge (portal-authorization.mjs): rules(), get() and queryContext() call it. */
  setPortalAuthorization(bridge) {
    this.portalAuthorization = bridge ?? null;
  }
  /** Exported registrations use the explicitly selected trusted execution mode. */
  setPluginPipeline(provider, active = () => true, requiresCheckpoint = () => true) {
    if (typeof provider !== 'function') throw new DataError('Plugin pipeline must be a function.');
    // What a step does outside the store cannot be taken back (startAgainAfterWait).
    this.pluginPipeline = new Proxy(provider, {
      apply(target, self, context) {
        noteInMessage('acted');
        return Reflect.apply(target, self, context);
      },
    });
    this.pluginPipelineActive = (context = {}) => {
      const runs =
        !provider.steps && pluginStepBypassed(provider, context, provider.diagnostic) ? false : active(context);
      if (runs && String(context.operation).startsWith('retrieve')) this.noteOutsideRead();
      return runs;
    };
    this.pluginPipelineRequiresCheckpoint = requiresCheckpoint;
  }
  /**
   * The record-write drivers. createSteps/updateSteps/removeSteps/upsertSteps (and the cascade and commit steps they delegate
   * to) yield each exportedPluginPhase argument list, or a function for an embedded platform message that accepts
   * the driver's awaitIo flag. runRecordSteps runs a phase synchronously: a synchronous
   * service endpoint step posts through the synchronous I/O bridge (createRecord, the SDK drive inside a plug-in).
   * awaitRecordSteps passes awaitIo, so such a step answers a promise that is awaited before the write continues (createRecordAsync,
   * every HTTP-driven write and the async create/update/upsert/remove). A failed phase is thrown into the generator at its yield,
   * so both drivers fail, roll back and restore pluginInTransaction exactly as one synchronous call does.
   */
  runRecordSteps(steps) {
    if (!this.hasOperationContext()) return this.withOperationContext(() => this.runRecordSteps(steps));
    let next = steps.next();
    while (!next.done) {
      let answer,
        failed = false;
      try {
        answer = typeof next.value === 'function' ? next.value(false) : this.exportedPluginPhase(...next.value);
      } catch (error) {
        answer = error;
        failed = true;
      }
      next = failed ? steps.throw(answer) : steps.next(answer);
    }
    return next.value;
  }
  async awaitRecordSteps(steps) {
    if (!this.hasOperationContext()) return this.withOperationContext(() => this.awaitRecordSteps(steps));
    // Counted for claimRow: these steps keep rows of the working state while they wait.
    const frame = transactionFrameOf(this) ?? {};
    frame.writing = (frame.writing ?? 0) + 1;
    try {
      let next = steps.next();
      while (!next.done) {
        let answer,
          failed = false;
        try {
          answer = typeof next.value === 'function' ? next.value(true) : this.exportedPluginPhase(...next.value, true);
          if (typeof answer?.then === 'function') answer = await answer;
        } catch (error) {
          answer = error;
          failed = true;
        }
        next = failed ? steps.throw(answer) : steps.next(answer);
      }
      return next.value;
    } finally {
      frame.writing--;
    }
  }
  /** Runs fn(error) when the outermost open transaction rolls back: the note for a post that already left the process and
   * cannot be withdrawn (dataverse-webhooks.mjs SERVICE_ENDPOINT_SENT_BEFORE_ROLLBACK). Outside a transaction it does nothing. */
  /** A read whose PostOperation synchronous step faulted still queues its asynchronous steps (native readNested): inside a
   * transaction the event joins it and, when that transaction rolls back with the fault, is staged in a queued transaction
   * of its own; outside one it is staged on its own at once. */
  stageFaultedRead(entity, operation, record, details) {
    if (!this.commitStagers?.size) return;
    const readEvent = clone(details),
      readRecord = clone(record),
      stage = () =>
        this.transact(() => this.recordCommittedEvent(entity, operation, readRecord, [], readEvent), {
          skipSaveIfUnchanged: true,
        }).catch((error) => {
          this.committedEventErrors ??= [];
          this.committedEventErrors.push({ code: error.code ?? 'CommitStagerError', message: error.message });
        });
    if (!this.committedEventCandidates) return void stage();
    readEvent.frame.asyncCallerParent ??= asyncCallerParent(
      this.pluginParentContext ?? pluginInvocationSdkParent(this),
    );
    this.recordCommittedEvent(entity, operation, record, [], clone(readEvent));
    this.onRollback(stage);
  }
  onRollback(fn) {
    let boundary = this.pluginRollbackBoundary;
    while (boundary?.parent) boundary = boundary.parent;
    if (boundary) {
      boundary.rollbackNotes ??= [];
      boundary.rollbackNotes.push(fn);
    }
  }
  /** Runs fn() in a transaction of its own after the open one, which it does not join: for an onRollback note that writes,
   * because the transaction is still open while it rolls back. `options` are those of transact. */
  transactLater(fn, options) {
    return transactionFrames.run(undefined, () => outsideStoreOperations(() => this.transact(fn, options)));
  }
  /** Calls listener() after each committed replaceState (reset, preset, import); returns a function that ends that. */
  onReplaced(listener) {
    this.replacedListeners ??= new Set();
    this.replacedListeners.add(listener);
    return () => this.replacedListeners.delete(listener);
  }
  /**
   * Hears of rows that the platform writes again without a record operation (record-dates.mjs), inside their transaction.
   * listener(table, columns) answers note(before, after) for each such row of the table, or null.
   */
  onRestamped(listener) {
    this.restampListeners ??= new Set();
    this.restampListeners.add(listener);
    return () => this.restampListeners.delete(listener);
  }
  /** Runs fn() once the outermost open transaction has committed (dataverse-virtual-providers.mjs: an enlisted provider's
   * commit). Outside a transaction it does nothing. */
  onCommit(fn) {
    let boundary = this.pluginRollbackBoundary;
    while (boundary?.parent) boundary = boundary.parent;
    if (boundary) {
      boundary.commitNotes ??= [];
      boundary.commitNotes.push(fn);
    }
  }
  /* NOSONAR */ exportedPluginPhase(
    mapping,
    operation,
    stage,
    target,
    row,
    previous,
    identity,
    changedAttributes,
    options = {},
    awaitIo = false,
  ) {
    // A step on an elastic table runs in the transaction of the plug-in that sent the request, and in none without one
    // (recorded 2026-12-24 for an Upsert, two runs).
    if (stage !== 10 && !isElastic(mapping)) this.pluginInTransaction = true;
    if (operation === 'update') changedAttributes = Object.keys(target ?? {});
    if (stage === 10) {
      // A Delete runs on the stored row itself, which can still hold the choices of an earlier operation.
      if (operation === 'delete') stepChoices.delete(row);
      if (options.stepChoices) stepChoices.set(row, options.stepChoices);
    }
    // The merged bulk driver already ran every selected source step. Public
    // custom-logic bypass instead remains a per-step ownership decision.
    if (options.skipPluginPipeline) return;
    const stepsRun = (bypassCustomPlugins) =>
      this.pluginPipelineActive({
        entity: mapping.logicalName,
        operation,
        bypassCustomPlugins,
        bypassStepIds: options.bypassStepIds,
      });
    // A request that bypasses its synchronous custom steps (MSCRM.BypassCustomPluginExecution, CustomSync) still
    // queues its asynchronous ones (native bypassHeaders): with a step catalogue its phases run, without those steps, so
    // the jobs keep the request's frame (tag, request identity, inputs).
    if (this.skipExportedPluginPhase(mapping, operation, stage, options, stepsRun)) return;
    if (
      this.rowTransaction &&
      this.pluginPipelineRequiresCheckpoint({
        entity: mapping.logicalName,
        operation,
        stage,
        changedAttributes,
        bypassCustomPlugins: options.bypassCustomPlugins,
        bypassStepIds: options.bypassStepIds,
      })
    ) {
      // Trusted external handlers may mutate arbitrary state, including nested
      // SDK transactions. Promote only when one actually executes, preserving
      // their independent PreValidation commit/rollback semantics.
      this.promoteRowTransaction();
    }
    const id = row[mapping.idColumn],
      targetPrimary = target?.[mapping.idColumn];
    if (operation === 'update' && options.preValidationSourceOperation === 'upsert' && !options.frameworkInputTarget)
      options.frameworkInputTarget = clone(target);
    const checked = this.pluginPipeline && options.authorizeStepColumns && stage !== 40 && operation !== 'delete';
    const before = checked ? clone(target) : null;
    const finish = (answer) => {
      this.afterPluginPhase(mapping, operation, stage, target, row, options, id, answer, targetPrimary);
      if (before) this.noteStepColumns(target, before);
    };
    const frame = this.pluginPipeline?.({
      entity: mapping.logicalName,
      operation,
      stage,
      target,
      record: row,
      previous,
      identity,
      changedAttributes,
      portalRequest: options.portalRequest === true,
      ...(options.inheritedPortalCall ? { inheritedPortalCall: options.inheritedPortalCall } : {}),
      sdkFromSandbox: options.sdkFromSandbox === true,
      acceptLanguage: options.pluginAcceptLanguage ?? '',
      ...(options.frameworkInputTarget ? { frameworkInputTarget: options.frameworkInputTarget } : {}),
      ...(stage !== 10 && this.pluginMainTargets?.has(row) ? { mainTarget: this.pluginMainTargets.get(row) } : {}),
      ...(options.preValidationSourceOperation
        ? { preValidationSourceOperation: options.preValidationSourceOperation }
        : {}),
      ...(options.targetKeyAttributes ? { targetKeyAttributes: options.targetKeyAttributes } : {}),
      // A record a bulk message delegates runs only its own message's steps (plugin-single-multiple.mjs).
      ...(options.bulkOrigin ? { bulkOrigin: true } : {}),
      // A row of a bulk message on an elastic table (elastic-bulk.mjs).
      ...(options.bulkRow
        ? { bulkOrigin: true, bulkParent: options.bulkRow.parent(stage), inheritsRequestTag: false }
        : {}),
      ...concurrencyBehaviorOption(options),
      bypassStepIds: options.bypassStepIds,
      bypassCustomPlugins: options.bypassCustomPlugins,
      bypassCustomAsync: options.bypassCustomAsync === true,
      systemParameters: options.systemParameters,
      ...(awaitIo ? { awaitIo: true } : {}),
    });
    if (typeof frame?.then === 'function') return frame.then(finish);
    finish(frame);
  }
  /** Keeps the columns that the steps of a stage added to the Target or changed in it. */
  noteStepColumns(target, before) {
    this.pluginStepColumns ??= new WeakMap();
    const columns = this.pluginStepColumns.get(target) ?? new Set();
    for (const [name, value] of Object.entries(target))
      if (!own(before, name) || !isDeepStrictEqual(value, before[name])) columns.add(name);
    this.pluginStepColumns.set(target, columns);
  }
  /**
   * The caller's column security on the columns that PreValidation and PreOperation steps set, after both stages (recorded
   * 2026-12-24, two runs, for a lookup: the step's column is checked as one the caller sent).
   */
  authorizeStepColumns(mapping, operation, target, previous, options) {
    const columns = [...(this.pluginStepColumns?.get(target) ?? [])].filter((name) => own(target, name));
    if (columns.length)
      options.authorizeStepColumns?.(
        mapping,
        operation,
        Object.fromEntries(columns.map((name) => [name, target[name]])),
        previous,
      );
  }
  /**
   * Append and AppendTo for the lookups that PreValidation steps add to a Create, as for the lookups the caller sends. The
   * lookups that a PreOperation step adds need neither (both recorded 2026-12-24, two runs).
   */
  authorizeAddedLookups(mapping, target, sent, options) {
    const added = [...(this.pluginStepColumns?.get(target) ?? [])].filter(
      (name) => own(target, name) && !own(sent, name),
    );
    if (added.length)
      options.authorizeStepLookups?.(mapping, Object.fromEntries(added.map((name) => [name, target[name]])));
  }
  skipExportedPluginPhase(mapping, operation, stage, options, stepsRun) {
    if (
      this.pluginPipeline &&
      (stepsRun(options.bypassCustomPlugins) ||
        (options.bypassCustomPlugins === true &&
          this.pluginPipeline.steps &&
          stepsRun(options.bypassCustomAsync === true)))
    )
      return false;
    if (
      stage === 40 &&
      this.pluginMainOperation?.namedMessage &&
      ownershipOf(mapping.logicalName, null, mapping) === 'user'
    )
      recordRequestRootChange(this, this.pluginMainOperation.context?.values?.RequestId?.value, {
        table: mapping.logicalName,
      });
    return true;
  }
  /* NOSONAR */ afterPluginPhase(mapping, operation, stage, target, row, options, id, frame, targetPrimary) {
    // NOSONAR: preserve the public positional method signature
    if (frame) {
      this.pluginFrames ??= new WeakMap();
      this.pluginFrames.set(row, frame);
    }
    if (stage === 40) handoffPluginResponse(this, operation, mapping.logicalName, frame, options.sdkResponseToken);
    if (!equal(row[mapping.idColumn], id))
      throw new DataError('Plugin target cannot replace the primary key.', 400, 'LocalPluginInvalid');
    if (stage !== 40 && operation !== 'delete')
      this.applyPluginTarget(mapping, operation, stage, target, row, options, { id, targetPrimary });
  }
  /**
   * The activityparty rows of an activity a portal service creates, written with the record (no message of their own):
   * each given party, then the platform's Owner (9) and Regarding (8) parties of the record. Hosted F3 (runs a/b): a
   * portal comment's parties are Sender = the contact, To = the regarding record's owner, Owner and Regarding.
   */
  insertServiceParties(mapping, row, serviceParties, { owned = true } = {}) {
    const parties = this.resolveMapping('activityparty');
    const table = (this.state.tables[parties.logicalName] ??= []);
    const activity = { id: row[mapping.idColumn], logical_name: mapping.logicalName };
    const reference = (value, fallback) => {
      const id = scalar(value?.id ?? value);
      const logical = value?.logical_name ?? fallback;
      return id && logical ? { id: String(id).toLowerCase(), logical_name: logical } : null;
    };
    const owner = owned ? reference(row.ownerid, row.owneridtype ?? 'systemuser') : null;
    const regarding = reference(row.regardingobjectid, row.regardingobjecttypecode);
    const entries = [
      ...serviceParties.map((party) => [party.partyid, party.mask]),
      ...(owner ? [[owner, ACTIVITY_OWNER_PARTY]] : []),
      ...(regarding ? [[regarding, ACTIVITY_REGARDING_PARTY]] : []),
    ];
    for (const [partyid, mask] of entries) {
      const input = { activityid: activity, partyid: clone(partyid), participationtypemask: mask };
      const partyRow = {
        ...this.normalizeRecord(parties, input, PLATFORM_PARTY_WRITER),
        [parties.idColumn]: this.ids.uuid(),
      };
      this.validateBindings(parties, input, partyRow, PLATFORM_PARTY_WRITER);
      this.insertCreatedRow(parties.logicalName, table, partyRow);
    }
  }
  /**
   * An activity that changes its regarding row changes its Regarding (8) party with it: the old one goes, the new row's
   * comes, none when the regarding is cleared; the Owner party stays (live cov10-writes/1797692952815
   * writes.r10-activity-reregard-parties.parties and .clear.parties).
   */
  restateRegardingParty(mapping, row) {
    const parties = this.resolveMapping('activityparty');
    const table = (this.state.tables[parties.logicalName] ??= []);
    const id = String(row[mapping.idColumn]).toLowerCase();
    for (let index = table.length - 1; index >= 0; index--) {
      const party = table[index];
      if (
        Number(party.participationtypemask) === ACTIVITY_REGARDING_PARTY &&
        belongsToActivity(party, id, mapping.logicalName)
      )
        this.removeRow(parties.logicalName, table, index);
    }
    this.insertServiceParties(mapping, row, [], { owned: false });
  }
  /**
   * The parties of an email that a visitor creates through the portal Web API, which are no column of it. Recorded 2027-01-01,
   * two runs, for a signed-in visitor: without a table permission on activityparty the email is refused, and with a Global one
   * that has PARTY_PERMISSION_RIGHTS they are stored. Null for every other permission, which is not recorded.
   */
  visitorParties(mapping, data, identity, options) {
    if (options.webApiCreate !== true || !asksPartyRights(mapping.logicalName)) return null;
    const parties = data?.[partyCollection(mapping.logicalName)];
    if (!Array.isArray(parties) || !parties.length || !parties.every(isPlainParty)) return null;
    if (identity?.admin || identity?.dataverse || !this.associationEnforced()) return null;
    const held = (right) => this.rules('activityparty', right, identity);
    const whole = PARTY_PERMISSION_RIGHTS.every((right) => held(right).some(({ scope }) => scope === 'global'));
    return whole || !EVERY_RIGHT.some((right) => held(right).length) ? parties : null;
  }
  /** Stores them with the row, after the association of the two tables and that of each row they bind was checked. */
  insertVisitorParties(mapping, row, sent, identity) {
    const parties = this.resolveMapping('activityparty');
    const activityid = { id: row[mapping.idColumn], logical_name: mapping.logicalName };
    this.assertAssociationPermissions(mapping, row, parties, { activityid }, identity);
    const table = (this.state.tables[parties.logicalName] ??= []);
    for (const party of sentParties(mapping.logicalName, sent)) {
      const input = { ...party, activityid };
      const partyRow = {
        ...this.normalizeRecord(parties, input, VISITOR_PARTY_WRITER),
        [parties.idColumn]: this.ids.uuid(),
      };
      this.validateBindings(parties, input, partyRow, VISITOR_PARTY_WRITER);
      if (partyRow.partyid) this.assertPartyBind(parties, partyRow, identity);
      this.insertCreatedRow(parties.logicalName, table, partyRow);
    }
  }
  /** The row that a visitor's party names is an association like any other bind (validateBindings). */
  assertPartyBind(parties, partyRow, identity) {
    const target = this.resolveMapping(partyRow.partyid.logical_name);
    const bound = this.findByKey(target, partyRow.partyid.id, { readOnly: true });
    this.assertAssociationPermissions(parties, partyRow, target, bound, identity);
    const rights = [
      [target, 'appendTo', bound],
      [parties, 'append', null],
    ];
    this.assertMappedUserLink(rights, identity);
  }
  applyPluginTarget(mapping, operation, stage, target, row, options, { id, targetPrimary }) {
    const normalized = this.normalizePluginTarget(mapping, target, options, row);
    const retainsEmpty =
      operation === 'create' &&
      stage === 10 &&
      targetPrimary === '00000000-0000-0000-0000-000000000000' &&
      normalized[mapping.idColumn] === targetPrimary;
    if (normalized[mapping.idColumn] !== undefined && !equal(normalized[mapping.idColumn], id) && !retainsEmpty)
      throw new DataError('Plugin target cannot replace the primary key.', 400, 'LocalPluginInvalid');
    const blanks = Object.keys(normalized).filter((name) => target[name] === '' && normalized[name] === null);
    Object.assign(target, normalized);
    for (const name of blanks) target[name] = '';
    if (stage === 10) {
      this.pluginMainTargets ??= new WeakMap();
      this.pluginMainTargets.set(row, clone(target));
    }
    if (retainsEmpty) delete normalized[mapping.idColumn];
    // A party list column in a Target is never a stored column (the activity's parties are rows of their own).
    for (const name of this.partyTargetColumns?.get(row) ?? []) delete normalized[name];
    // A Target's references carry no names (native Create/Update Targets: Name null). A reference a step returns is
    // stored named from the referenced row (the name a read gives it, namedReferences); the Target keeps Name null.
    // Other writes may store a bare id or an unnamed reference, which reads name the same way. A referenced row without
    // a primary name (or a missing one) leaves the reference as the step returned it.
    for (const [name, value] of Object.entries(normalized))
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        value.name == null &&
        value.id != null &&
        typeof value.logical_name === 'string'
      ) {
        this.nameReferenceColumn(normalized, name, [value.logical_name]);
        if (normalized[name]?.name === '') normalized[name] = value;
      }
    Object.assign(row, normalized);
    if (options.coerce) this.assertStateStatus(mapping, row, options);
  }
  /**
   * The database keeps each option of a multi-select choice once, in ascending order, whatever the order written (live
   * 2026-12-17 open52 column.*). A PreValidation Target shows the order written, every later Target, image and read the
   * stored one (recorded Create contexts of open51 row.3).
   */
  orderChoices(mapping, options, ...records) {
    for (const record of records)
      for (const [name, value] of Object.entries(record)) {
        if (
          !holdsSeveral(value) ||
          fieldKind(this.fieldDefinition(mapping.logicalName, name, options.metadata)) !== 'multichoice'
        )
          continue;
        const stored = choiceOptions(value);
        if (!stored.some((option) => Number.isNaN(option)))
          record[name] = Array.isArray(value) ? stored : stored.join(',');
      }
  }
  normalizePluginTarget(mapping, target, options, row) {
    const normalized = this.normalizeRecord(mapping, target);
    // A plug-in Target carries SDK values, not Web API wire input: a DateOnly column holds a DateTime and a choices
    // column an option array (OptionSetValueCollection), stored as the Web API's comma-separated values.
    if (options.dataverseWebApi)
      for (const [key, value] of Object.entries(normalized))
        if (
          Array.isArray(value) &&
          fieldKind(this.fieldDefinition(mapping.logicalName, key, options.metadata)) === 'multichoice'
        )
          normalized[key] = value.join(',');
    if (options.coerce)
      this.coerceRecord(
        mapping,
        normalized,
        { ...options, dataverseWebApi: false, dataverseHttpReader: undefined, odataErrorDetails: false },
        row,
      );
    return normalized;
  }
  virtualTable(name) {
    const tables = this.virtualTables?.()?.tables;
    if (!tables) return null;
    if (own(tables, name)) return tables[name];
    return Object.values(tables).find((table) => table.mapping.entitySet === name) ?? null;
  }
  /** Runs `fn` in a request-local row scope (setRequestRows); an enclosing scope of this store is kept. */
  withRequestRows(fn) {
    if (requestRowSources.getStore()?.store === this) return fn();
    return requestRowSources.run({ store: this, tables: new Map() }, fn);
  }
  /** The rows this request reads for `logical` (one of requestRowTables); false outside a request scope. */
  setRequestRows(logical, rows) {
    const scope = requestRowSources.getStore();
    if (scope?.store !== this) return false;
    scope.tables.set(logical, rows);
    return true;
  }
  /**
   * Rows of a table: a virtual site table when the host supplies one, else local data. `readOnly` is for a caller that
   * keeps no row and changes none: the transaction then does not take the table (state-tracking.mjs).
   */
  tableRows(logical, { readOnly = false } = {}) {
    if (this.requestRowTables?.has(logical)) {
      const scope = requestRowSources.getStore();
      if (scope?.store === this && scope.tables.has(logical)) return scope.tables.get(logical);
    }
    if (this.computedTables?.has(logical)) {
      const computed = this.computedTables.get(logical);
      if (typeof computed !== 'function') throw new TypeError('Computed table provider must be a function.');
      return computed();
    }
    const local = own(this.state.tables, logical) ? memberOf(this.state.tables, logical, readOnly) : undefined;
    const rows = this.virtualTable(logical)?.rows ?? local ?? [];
    // Elastic tables only: rows past their time to live are hidden from every reader (dataverse-elastic.mjs installs expiryFilter).
    return this.expiryFilter && untrackedMember(this.state.mappings, logical)?.tableType === 'Elastic'
      ? this.expiryFilter(logical, rows)
      : rows;
  }
  /**
   * Whether `logical` is the web role membership intersect of the site (site-tables.mjs), derived from the export and the
   * personas or already stored locally.
   */
  siteMembership(logical) {
    return Boolean(
      this.virtualTable(logical)?.mapping?.siteMembership || this.state.mappings?.[logical]?.siteMembership,
    );
  }
  /**
   * Stores the derived web role memberships as local data before a portal association changes one: from then on the
   * stored rows are the memberships (site-tables.mjs contactRoleAssignments), so personas, Liquid user.roles, table
   * permissions and the Web API read the change, and it persists with the rest of local data. Inside the write's
   * transaction. Local mode only: with live data the memberships stay read-only (assertWritable).
   */
  storeSiteMembership(logical) {
    if (own(this.state.tables, logical) || this.liveData() || !this.siteMembership(logical)) return;
    const derived = this.virtualTable(logical);
    // No site with this data model derives it: the Solutions or the sources only name it.
    if (!derived) {
      this.state.tables[logical] = [];
      return;
    }
    this.#addPlatformMapping(logical, clone(derived.mapping));
    // Row by row: a journaled state file takes the rows of a new table from the row operations only.
    const rows = [];
    this.state.tables[logical] = rows;
    for (const row of derived.rows) this.insertRow(logical, rows, clone(row));
  }
  // A mapping that the runtime declares itself is no schema change of a user: the storage adapter accepts it at every
  // simulation level (simulation-persistence.mjs platformMapping).
  #addPlatformMapping(logical, mapping) {
    this.state.mappings ??= {};
    if (this.state.mappings[logical]) return;
    this.state.mappings[logical] = mapping;
    this.storageAdapter?.platformMapping(logical, mapping);
  }
  #platformMapping(logical) {
    return PLATFORM_TABLES[logical](this.state.mappings?.contact?.idColumn ?? 'contactid');
  }
  /** The mapping of a table that the runtime keeps rows in, added with its empty table when the data does not define it. */
  ensurePlatformTable(logical) {
    this.#addPlatformMapping(logical, this.#platformMapping(logical));
    this.state.tables ??= {};
    this.state.tables[logical] ??= [];
    return this.resolveMapping(logical);
  }
  /** Names these mappings to the storage adapter before any is added: an imported state can already have them. */
  declarePlatformTables() {
    if (!this.storageAdapter) return;
    for (const logical of Object.keys(PLATFORM_TABLES))
      this.storageAdapter.platformMapping(logical, this.#platformMapping(logical));
    for (const logical of SITE_MEMBERSHIPS) {
      const mapping = this.virtualTable(logical)?.mapping ?? membershipMapping(logical);
      if (mapping.siteMembership) this.storageAdapter.platformMapping(logical, clone(mapping));
    }
  }
  liveData() {
    return this.state.simulator?.mode === 'live';
  }
  /**
   * Site tables are derived from the export; local writes to them aren't simulated. The organization changes the site's
   * components (model-driven/site-component-tables.mjs); what a portal answers to such a write is not recorded.
   */
  assertWritable(logical, identity) {
    if (this.computedTables?.has(logical))
      throw new DataError(`${logical} rows are computed and cannot be written.`, 501, 'NotImplemented');
    const fromSite = !identity?.admin && this.state.mappings?.[logical]?.siteComponents === true;
    if (fromSite || this.virtualTable(logical))
      throw new DataError(
        `${logical} rows come from the portal export and are read-only locally.`,
        501,
        'NotImplemented',
      );
  }
  /**
   * The lowercase names a table filter value stands for: the logical name and the entity set name of the mapped
   * table it names either way (any case), else the value itself.
   */
  entityNames(name) {
    const wanted = String(name ?? '')
      .trim()
      .toLowerCase();
    for (const [logical, mapping] of untrackedEntries(this.state.mappings ?? {}))
      if (logical.toLowerCase() === wanted || String(mapping?.entitySet ?? '').toLowerCase() === wanted)
        return [logical.toLowerCase(), ...(mapping?.entitySet ? [String(mapping.entitySet).toLowerCase()] : [])];
    return [wanted];
  }
  /** The mapping of a table by its logical or set name. `readOnly`: as for tableRows, for a caller that changes nothing of it. */
  resolveMapping(entity, { readOnly = false } = {}) {
    // A missing or empty name matches no table; an absent logical name is an invalid argument, not a table lookup.
    if (typeof entity !== 'string' || entity === '') throw invalidName(entity, { innerCode: '0x80040203' });
    safeName(entity);
    let logical = entity;
    let m = own(this.state.mappings, entity) ? memberOf(this.state.mappings, entity, readOnly) : undefined;
    if (!m) {
      // The scan reads every mapping; only the one it finds is handed out (state-tracking.mjs). Of tables sharing a set name
      // the last registered takes it (dataverse-values.mjs entitySetOwner).
      const kept = entitySetOwners(this.state.mappings);
      const name =
        kept && !kept.nullish
          ? kept.owners.get(entity)
          : untrackedEntries(this.state.mappings).findLast(([, value]) => value.entitySet === entity)?.[0];
      if (name) {
        logical = name;
        m = memberOf(this.state.mappings, name, readOnly);
      }
    }
    if (!m && !own(this.state.tables, logical)) {
      const found = unmappedTable(this, entity);
      if (found.platform) return found.platform;
      logical = found.logical;
      m = found.mapping;
    }
    const resolved = {
      logicalName: logical,
      entitySet: m?.entitySet ?? logical,
      idColumn: m?.idColumn ?? `${logical}id`,
      relationships: m?.relationships ?? {},
      ...m,
    };
    const extra = this.virtualTables?.()?.relationships?.[logical];
    if (extra) resolved.relationships = { ...extra, ...m?.relationships };
    return resolved;
  }
  /**
   * The empty contact or account lookup that keeps a visitor's Contact- or Account-scope permission off this row, as
   * { rule, scope, column }; null when there is none.
   */
  emptyOwnerColumn(mapping, row, identity) {
    for (const rule of this.rules(mapping.logicalName, 'read', identity)) {
      if (rule.scope !== 'contact' && rule.scope !== 'account') continue;
      const column = permissionGrantColumn(rule, mapping.idColumn);
      if (field(row, column) == null) return { rule, scope: rule.scope, column };
    }
    return null;
  }
  /** The finding about a new row that its visitor cannot read because it names no contact or account; null without one. */
  hiddenCreateFinding(mapping, id, identity) {
    const row = this.findByKey(mapping, id, { readOnly: true });
    if (!row || this.allowed(mapping.logicalName, 'read', row, identity)) return null;
    const empty = this.emptyOwnerColumn(mapping, row, identity);
    if (!empty) return null;
    const { rule, scope, column } = empty;
    const needs = ['append', 'appendTo'].every((right) => grantsRight(rule, right))
      ? ''
      : ' For that the permission also needs Append and Append To.';
    const bind = isAnonymous(identity)
      ? `Only a signed-in visitor can bind ${column} to their ${scope}.`
      : `Bind ${column} to the ${scope} of the visitor in the request.${needs}`;
    return {
      code: 'WEBAPI_CREATED_ROW_HIDDEN',
      severity: 'warning',
      table: mapping.logicalName,
      column,
      message: `The visitor created a row of ${mapping.logicalName} that they cannot read, change or delete, because its ${scope} column ${column} is empty and their table permission has ${scope === 'account' ? 'Account' : 'Contact'} scope. The portal admits this create. ${bind}`,
    };
  }
  enhancedAuthorization() {
    return this.portalAuthorization?.describe().model === 'enhanced';
  }
  /**
   * The permissions that give `identity` an operation on a table, or that a read may pass through (parentRight).
   * `ownerless` adds the recorded permissions that let a visitor without a contact create a row (createRules).
   */
  rules(entity, operation, identity = {}, { ownerless = false } = {}) {
    const enhanced = isParentOfRead(operation) && this.enhancedAuthorization();
    // The chains that are not recorded without Read also need it in the mapped security role. In the recorded ones the role is
    // not asked: a generated role without Read on the parent table answered as one with it (2026-12-26, two runs).
    const readThrough = enhanced && operation === LOOKUP_READ_ANCESTOR;
    if (readThrough || (enhanced && operation === PARENT_OF_READ)) operation = 'read';
    // "Disable anonymous access", a tenant governance
    // control that the export can't show: observed.anonymousDataAccess "blocked" keeps
    // anonymous visitors from reading Dataverse data even when a table permission grants
    // the Anonymous Users role; they can still write data.
    if (
      (operation === 'read' || isParentOfRead(operation)) &&
      this.observed?.anonymousDataAccess === 'blocked' &&
      !identity.admin &&
      !identity.id &&
      !identity.contactId
    )
      return [];
    const roleIds = new Set((identity.roleIds ?? []).map((id) => String(id).toLowerCase()));
    let implicitRoles = ['Anonymous Users'];
    if (identity.roleSource === 'memberships') implicitRoles = [];
    else if (identity.id || identity.contactId) implicitRoles = ['Authenticated Users'];
    const roles = new Set([...(identity.roles ?? []), ...implicitRoles]);
    const anonymous = isAnonymous(identity);
    const permissions = permissionRules(this);
    const onTable = (p) => p.enabled !== false && (p.entity === entity || p.entity === '*');
    const held = (p) =>
      identity.roleSource === 'memberships' && (p.imported || p.roleIds?.length)
        ? (p.roleIds ?? []).some((id) => roleIds.has(String(id).toLowerCase()))
        : !p.roles?.length || p.roles.some((r) => roles.has(r));
    const alone = (rule) => () => !permissions.some((other) => other !== rule && onTable(other) && held(other));
    const granted = permissions.filter(
      (p) =>
        onTable(p) &&
        (p.scope !== 'custom' || this.portalAuthorization?.customAccessEnabled?.()) &&
        grantsRight(p, operation, { enhanced }) &&
        recordedRequest(p, operation, identity, alone(p)) &&
        held(p),
    );
    // Enhanced authorization: a grant also needs the Dataverse privilege of its mapped security role (portal-authorization.mjs).
    const usable = this.portalAuthorization
      ? this.portalAuthorization.filterRules(granted, entity, operation, identity, readThrough)
      : granted;
    // First which permissions decide, then what they give a visitor without a contact: one that gives nothing still closes
    // the rights that it shares with a permission directly below an inactive one.
    const deciding = decidingGrants(usable, operation);
    if (!anonymous) return deciding;
    return deciding.filter(
      (p) =>
        this.grantsWithoutContact(p, operation, identity) || (ownerless && Boolean(recordedUnboundCreate(p, identity))),
    );
  }
  /** The permissions that may admit a new row; for the row of a Web API request also the recorded ones without a contact. */
  createRules(mapping, row, identity) {
    return this.rules(mapping.logicalName, 'create', identity, { ownerless: this.webApiCreatedRows.has(row) });
  }
  /**
   * Whether a table permission counts for a visitor without a contact. For a read, the
   * Contact, Account and Self scopes and parent chains rooted in them count: the portal
   * compares with the empty id (visitorId), so a list answers 200 without rows and a read by
   * id 403 90040120 (recorded 2026-12-24, two runs). They give no change and no delete (recorded,
   * two runs), and of the creates only the recorded ones of createRules and those without a
   * parent below them (createsWithoutSignIn). A permission directly below an inactive one gives
   * each of its rights (recorded 2026-12-24, two runs), where recordedRequest lets it count.
   */
  grantsWithoutContact(rule, operation, visitor, seen = new Set()) {
    const scope = rule.scope ?? 'global';
    if (scope === 'global' || scope === 'custom') return true;
    if (['contact', 'account', 'self'].includes(scope)) return operation === 'read' || isParentOfRead(operation);
    if (rule.observedOrphanParent?.field) return true;
    if (scope !== 'parent' || seen.has(rule.id)) return false;
    if (operation === 'create' && createsWithoutSignIn(this, rule, visitor)) return true;
    seen.add(rule.id);
    const parentId = rule.parentPermissionId ?? rule.parentId;
    const parent =
      parentId == null ? null : permissionRules(this).find((p) => p.enabled !== false && equal(p.id, parentId));
    return Boolean(parent) && this.grantsWithoutContact(parent, operation, visitor, seen);
  }
  /**
   * Per-evaluation indexes and results for table-permission checks. Parent
   * and identity scopes look rows up by key instead of scanning every parent
   * and intersect row for every child (rows x parents x edges). A memo is
   * only valid while the store state is unchanged, so it never outlives one
   * rows() call or one top-level allowed() call.
   */
  permissionMemo({ portalRead = false } = {}) {
    const indexes = new Map(),
      results = new WeakMap(),
      rules = new Map(),
      customFilters = new WeakMap();
    const lookup = (logical, column, value) => {
      const key = `${logical}\u0000${column}`;
      if (!indexes.has(key)) {
        const index = new Map();
        const rows = portalRead
          ? this.portalReadRows(logical, { readOnly: true })
          : this.tableRows(logical, { readOnly: true });
        for (const item of rows) {
          const raw = field(item, column);
          if (raw == null) continue;
          const itemKey = comparable(raw);
          if (!index.has(itemKey)) index.set(itemKey, []);
          index.get(itemKey).push(item);
        }
        indexes.set(key, index);
      }
      return value == null ? [] : (indexes.get(key).get(comparable(value)) ?? []);
    };
    return {
      lookup,
      results,
      contactPath: observedContactPath(this),
      customFilter: (rule, mapping) => {
        if (!customFilters.has(rule)) {
          const filter = customTablePermissionFilter(rule.permissionFetchXml, mapping.logicalName);
          const predicate = compileCustomTablePermission(filter, {
            table: mapping.logicalName,
            definition: (attribute) => customTablePermissionDefinition(mapping, attribute),
            settings: this.querySettings(),
            now: this.clock.now(),
          });
          customFilters.set(rule, predicate);
        }
        return customFilters.get(rule);
      },
      rules: (entity, operation, identity) => {
        const key = `${entity}\u0000${operation}`;
        if (!rules.has(key)) rules.set(key, this.rules(entity, operation, identity));
        return rules.get(key);
      },
      /** Targets related to `row` through `rel` (direct lookup or intersect table). */
      related: (row, rel, targetLogical, sourceLogical) => {
        const value = field(row, rel.from);
        if (value == null) return [];
        if (!rel.intersect) {
          if (!lookupMatchesTable(row, rel.from, targetLogical)) return [];
          return matchingTargets(lookup(targetLogical, rel.to, value), rel, sourceLogical);
        }
        const edgeTable = this.resolveMapping(rel.intersect.entity).logicalName;
        const out = [];
        for (const edge of lookup(edgeTable, rel.intersect.from, value)) {
          const target = field(edge, rel.intersect.to);
          if (target != null) out.push(...lookup(targetLogical, rel.to, target));
        }
        return out;
      },
    };
  }
  allowed(
    entity,
    operation,
    row,
    identity = {},
    chain = new Set(),
    permissionId = null,
    memo = this.permissionMemo({ portalRead: operation === 'read' }),
  ) {
    if (identity.admin || this.state.settings.permissionMode === 'permissive') return true;
    const mapping = this.resolveMapping(entity);
    const visit = `${mapping.logicalName}:${scalar(row?.[mapping.idColumn])}:${operation}:${permissionId ?? '*'}`;
    if (chain.has(visit)) throw new DataError('Cyclic parent table permission', 400, 'InvalidPermission');
    const rowId = row?.[mapping.idColumn];
    const cacheKey = rowId == null ? null : `${mapping.logicalName}\u0000${operation}\u0000${permissionId ?? '*'}`;
    const cached = row && typeof row === 'object' ? memo.results.get(row) : null;
    if (cacheKey != null && cached?.has(cacheKey)) return cached.get(cacheKey);
    const nextChain = new Set([...chain, visit]);
    const rules =
      operation === 'create' && this.webApiCreatedRows.has(row)
        ? this.createRules(mapping, row, identity)
        : memo.rules(mapping.logicalName, operation, identity);
    const result = rules
      .filter((rule) => !permissionId || equal(rule.id, permissionId))
      .some((rule) => permissionRuleAllows(this, rule, { row, mapping, identity, memo, nextChain, operation }));
    if (cacheKey != null && row && typeof row === 'object') {
      let answers = memo.results.get(row);
      if (!answers) {
        answers = new Map();
        memo.results.set(row, answers);
      }
      answers.set(cacheKey, result);
    }
    return result;
  }
  /** Why a create without the visitor's contact or account is refused although the hosted site may accept it, or ''. */
  ownerlessCreateHint(mapping, operation, row, identity) {
    if (!creatingRow(this, operation, row) || !row || this.observed?.contactScopeUnboundCreate != null) return '';
    // Also a permission that gives this visitor nothing (rules leaves it out), as a Contact one without a contact.
    const held = permissionRules(this).filter(
      (rule) =>
        rule.enabled !== false &&
        grantsRight(rule, 'create') &&
        !holdsNoPermissionRow([rule], mapping.logicalName, identity),
    );
    for (const rule of held) {
      const { scope } = rule,
        column = permissionGrantColumn(rule, mapping.idColumn);
      if ((scope !== 'contact' && scope !== 'account') || field(row, column) != null) continue;
      const facts = unrecordedOwnerlessCreate(this, rule, { operation, row, identity }).join(' and ');
      if (!facts) continue;
      const bind = isAnonymous(identity)
        ? `Only a signed-in visitor can bind ${column} to their ${scope}`
        : `Bind ${column} to the ${scope} of the visitor`;
      const setting =
        scope === 'contact' && !isAnonymous(identity)
          ? ' To accept such rows here, set observed.contactScopeUnboundCreate to admit.'
          : '';
      return `. The new row leaves its ${scope} column ${column} empty. The hosted site may accept it: Mirage refuses because this case is not recorded (${facts}). ${bind}: without it the visitor cannot read the row afterwards.${setting}`;
    }
    return '';
  }
  assertAllowed(entity, operation, row, identity, related) {
    const memo = this.permissionMemo({ portalRead: operation === 'read' }),
      mapping = this.resolveMapping(entity, { readOnly: true });
    if (this.allowed(entity, operation, row, identity, new Set(), null, memo))
      this.tracePermission(entity, operation, identity, memo, { result: 'allow' });
    else {
      const permissions = this.rules(entity, operation, identity).map((grant) => {
        const permission = { id: grant.id, name: grant.name ?? grant.id, scope: grant.scope ?? 'global' };
        for (const key of ['field', 'relationship', 'relationshipName', 'parentPermissionId'])
          if (grant[key]) permission[key] = grant[key];
        if (permission.scope === 'parent' && grant.relationship)
          permission.parentLink = {
            childColumn: grant.relationship.from ?? null,
            value: scalar(row?.[grant.relationship.from]) ?? null,
            parentTable: grant.relationship.entity ?? null,
            parentColumn: grant.relationship.to ?? null,
            ...(grant.relationship.intersect ? { intersect: grant.relationship.intersect } : {}),
          };
        return permission;
      });
      const descriptions = permissions.map((grant) => {
        let relationship = grant.relationshipName;
        if (relationship == null) {
          if (typeof grant.relationship === 'string') relationship = grant.relationship;
          else if (grant.relationship)
            relationship = `${entity}.${grant.relationship.from} → ${grant.relationship.entity}.${grant.relationship.to}`;
          else relationship = null;
        }
        return `${grant.name} (${grant.scope})${relationship ? ' relationship ' + relationship : ''}`;
      });
      const message =
        `Table permission denies ${operation} on ${entity}` +
        (descriptions.length ? ': ' + descriptions.join('; ') : '');
      const model = this.portalAuthorization?.describe().model ?? 'standard';
      this.traceDenial({ table: entity, operation, model, permissions, message });
      throw new DataError(message, 403, 'PermissionDenied', {
        operation,
        table: entity,
        permissions,
        permissionDiagnostic: {
          code: 'TABLE_PERMISSION_DENIED',
          severity: 'warning',
          operation,
          table: entity,
          permissions,
          message: message + this.ownerlessCreateHint(mapping, operation, row, identity),
          model,
        },
        ...(related ? { related } : {}),
      });
    }
  }
  /** A table permission denial (tracing): an event on the current span, else a dedicated permission span with status denied. */
  traceDenial({ table, operation, model, permissions, message }) {
    const traces = this.traces;
    if (!traces?.enabled) return;
    const attributes = {
      table,
      operation,
      result: 'deny',
      model,
      permissions: permissions.map((grant) => grant.name),
      code: 'TABLE_PERMISSION_DENIED',
    };
    const current = traces.current();
    if (current) traceDecision(current, 'permission', { message, attributes });
    else
      traces
        .start({ kind: 'permission', name: `Deny ${operation} ${table}`, module: 'security', operation, entity: table })
        .event('permission', { message, attributes })
        .end({ status: 'denied', error: { code: 'PermissionDenied', message } });
  }
  /**
   * One permission event on the current span (tracing, docs/design/tracing.md): an allowed assertAllowed decision
   * (facts { result: 'allow' }; a denial is traceDenial) or one permission-filtering read call (facts { result: 'filtered',
   * rows, allowed }), never one per row. The table's rules come from `memo`, so a call that evaluated them computes them once.
   */
  tracePermission(entity, operation, identity, memo, facts) {
    const span = this.traces?.enabled ? this.traces.current() : null;
    if (!span) return;
    const table = this.resolveMapping(entity).logicalName;
    traceDecision(span, 'permission', {
      attributes: {
        table,
        operation,
        ...facts,
        model: this.portalAuthorization?.describe().model ?? 'standard',
        permissions: memo.rules(table, operation, identity ?? {}).map((grant) => grant.name ?? grant.id),
      },
    });
  }
  /** tracePermission for a filtering read: `rows` were considered, `allowed` of them are visible (admin and permissive record none). */
  traceFiltered(entity, identity, rows, allowed, memo) {
    if (!this.traces?.enabled || identity?.admin || this.state.settings.permissionMode === 'permissive') return;
    const facts = { result: 'filtered', rows: pagedRecordsOf(rows)?.present ?? rows.length, allowed };
    // The one-row reads of a lookup that a list read follows row by row are one event of that read (lookupReads).
    if (memo?.lookupReads?.add(entity, facts, memo)) return;
    this.tracePermission(entity, 'read', identity, memo, facts);
  }
  /**
   * The permission reads of the lookups one list read follows row by row (a $filter, $orderby or $expand over a
   * navigation). Each source row reads the one row its lookup names, so an event for each would be an event per row of
   * the list (tracing.md, decision 8). `report` gives one `filtered` event for each table instead: the rows read through
   * the lookups, each one once, and how many of them the permission allowed. After it, a read is an event of its own again.
   */
  lookupReads(identity) {
    if (!this.traces?.enabled || identity?.admin || this.state.settings.permissionMode === 'permissive') return null;
    const tables = new Map();
    let current = null,
      open = true;
    return {
      /** Runs `read`, the read of the row that `value` names in `table`. */
      of: (table, value, read) => {
        const outer = current;
        current = open ? { table, value } : null;
        try {
          return read();
        } finally {
          current = outer;
        }
      },
      /** Takes the facts of the read in progress; false for any other read, which is an event of its own. */
      add: (table, facts, memo) => {
        if (current?.table !== table) return false;
        let reads = tables.get(table);
        if (!reads) {
          reads = { values: new Set(), rows: 0, allowed: 0, memo };
          tables.set(table, reads);
        }
        if (!reads.values.has(current.value)) {
          reads.values.add(current.value);
          reads.rows += facts.rows;
          reads.allowed += facts.allowed;
        }
        return true;
      },
      report: () => {
        open = false;
        for (const [table, { rows, allowed, memo }] of tables)
          this.tracePermission(table, 'read', identity, memo, { result: 'filtered', rows, allowed });
        tables.clear();
      },
    };
  }
  /** `memo`: the permission memo of the query these rows belong to (queryContext), which may read many small subsets. */
  rows(entity, identity = {}, subset, memo = this.permissionMemo({ portalRead: true }), { borrow = false } = {}) {
    const m = this.resolveMapping(entity);
    const rows = subset ?? this.tableRows(m.logicalName);
    // A read-only admin list can slice a dense paged table without loading every row. Sparse tables must skip holes.
    const dense =
      borrow &&
      identity.admin &&
      this.rows === DataStore.prototype.rows &&
      this.allowed === DataStore.prototype.allowed &&
      this.permittedRows === DataStore.prototype.permittedRows &&
      pagedRecordsOf(rows)?.present === rows.length;
    const kept = dense ? rows : this.permittedRows(m, rows, identity, memo);
    this.traceFiltered(m.logicalName, identity, rows, kept.length, memo);
    return kept;
  }
  permittedRows(m, rows, identity, memo) {
    if (this.allowed === DataStore.prototype.allowed) {
      if (identity.admin || this.state.settings.permissionMode === 'permissive') return rows.filter(() => true);
      const length = rows.length;
      let present = false;
      for (let index = 0; index < length; index++)
        if (index in rows) {
          present = true;
          break;
        }
      if (!present) return [];
      const rules = memo.rules(m.logicalName, 'read', identity);
      if (!rules.length) return [];
      if ((rules[0].scope ?? 'global') === 'global') return rows.filter(() => true);
    }
    return rows.filter((r) => this.allowed(m.logicalName, 'read', r, identity, new Set(), null, memo));
  }
  /** Exact permission-filtered count without materializing the visible rows; one `filtered` permission event per call. */
  rowCount(entity, identity = {}, subset) {
    const m = this.resolveMapping(entity);
    const rows = subset ?? this.tableRows(m.logicalName);
    const unrestricted = identity.admin || this.state.settings.permissionMode === 'permissive';
    const memo = unrestricted ? null : this.permissionMemo({ portalRead: true });
    const count = this.permittedCount(m, rows, identity, unrestricted, memo);
    this.traceFiltered(m.logicalName, identity, rows, count, memo);
    return count;
  }
  permittedCount(m, rows, identity, unrestricted, memo) {
    const length = rows.length;
    const storedCount = pagedRecordsOf(rows)?.present;
    if (storedCount === 0 || (unrestricted && storedCount !== undefined)) return storedCount;
    // A missing grant and an unconditional first grant cannot depend on row
    // contents. Keep custom per-row authorization hooks on the ordinary path.
    const fastCount = this.fastPermittedCount(m, rows, identity, unrestricted, memo, storedCount, length);
    if (fastCount !== undefined) return fastCount;
    return this.countPermissionMatches(m, rows, identity, unrestricted, memo, length);
  }
  fastPermittedCount(m, rows, identity, unrestricted, memo, storedCount, length) {
    if (unrestricted || this.allowed !== DataStore.prototype.allowed) return undefined;
    let present = false;
    for (let index = 0; index < length; index++)
      if (index in rows) {
        present = true;
        break;
      }
    if (!present) return 0;
    const rules = memo.rules(m.logicalName, 'read', identity);
    if (!rules.length) return 0;
    if ((rules[0].scope ?? 'global') !== 'global') return undefined;
    if (storedCount !== undefined) return storedCount;
    let count = 0;
    for (let index = 0; index < length; index++) if (index in rows) count++;
    return count;
  }
  countPermissionMatches(m, rows, identity, unrestricted, memo, length) {
    let count = 0;
    for (let index = 0; index < length; index++)
      if (
        index in rows &&
        (unrestricted || this.allowed(m.logicalName, 'read', rows[index], identity, new Set(), null, memo))
      )
        count++;
    return count;
  }
  relationshipMatches(row, target, rel, sourceTable) {
    if (!rel.intersect) {
      return (
        lookupMatchesTable(target, rel.to, sourceTable) &&
        field(row, rel.from) != null &&
        equal(field(row, rel.from), field(target, rel.to))
      );
    }
    const mapping = this.resolveMapping(rel.intersect.entity);
    return this.tableRows(mapping.logicalName).some(
      (edge) =>
        field(row, rel.from) != null &&
        field(target, rel.to) != null &&
        equal(field(row, rel.from), field(edge, rel.intersect.from)) &&
        equal(field(target, rel.to), field(edge, rel.intersect.to)),
    );
  }
  /**
   * A copy of a stored row as a portal read receives it: computed columns (setComputedColumns) hold their computed value,
   * and each single-valued lookup is an entity reference { id, logical_name, name } named by the target's primary name
   * (a stored bare id resolves through the N:1 relationship; a polymorphic one through the target that holds the id).
   */
  portalReadRow(m, row) {
    return this.namedReferences(
      m,
      this.computedColumns(m.logicalName) ? this.withComputed(m.logicalName, [row])[0] : row,
    );
  }
  /** A copy of the row whose single-valued lookups are named entity references, as portalReadRow names them. */
  namedReferences(m, row) {
    const out = { ...row };
    const byColumn = new Map();
    for (const rel of Object.values(m.relationships ?? {}))
      if (rel?.many === false && rel.from && rel.from !== m.idColumn && rel.entity)
        byColumn.set(rel.from, [...(byColumn.get(rel.from) ?? []), rel.entity]);
    for (const [column, entities] of byColumn) this.nameReferenceColumn(out, column, entities);
    return out;
  }
  /* NOSONAR */ nameReferenceColumn(out, column, entities) {
    const value = out[column];
    if (value == null || value === '' || (typeof value === 'object' && (Array.isArray(value) || value.name != null)))
      return;
    const id = typeof value === 'object' ? value.id : value;
    if (id == null) return;
    const wanted = typeof value === 'object' && value.logical_name ? [value.logical_name] : entities;
    for (const logical of wanted) {
      let target;
      try {
        target = this.resolveMapping(logical);
      } catch {
        continue;
      }
      const rows = this.portalReadRows(target.logicalName, { readOnly: true }),
        hit = rows[this.rowIndex(target, rows, id)];
      if (!hit && wanted.length > 1) continue;
      out[column] = {
        ...(typeof value === 'object' ? value : {}),
        id,
        logical_name: target.logicalName,
        name: hit ? (primaryNameValue(target, hit) ?? '') : '',
      };
      break;
    }
  }
  get(entity, id, identity = {}, options = {}) {
    if (!this.hasOperationContext()) return this.withOperationContext(() => this.get(entity, id, identity, options));
    return this.tracedRead(
      'retrieve',
      entity,
      () => ({ id }),
      options,
      () => this.readRecord(entity, id, identity, options),
      id,
    );
  }
  /**
   * One store span per read call that no Dataverse, store or Liquid read span already covers (docs/design/tracing.md):
   * entity, operation, rowCount and portalRequest; the query is captured only at level full. A FetchXML read is operation
   * retrievemultiple with attribute query: 'fetchxml' (the label stays FetchXml).
   */
  tracedRead(operation, entity, input, options, read, recordId = null) {
    const traces = this.traces;
    if (!traces?.enabled || COVERED_READS.has(traces.current()?.kind)) return read();
    return traces.wrap(
      {
        kind: 'store',
        name: `${READ_LABEL[operation]} ${entity ?? ''}`.trim(),
        module: 'dataverse',
        operation: operation === 'fetchxml' ? 'retrievemultiple' : operation,
        entity,
        recordId: recordId == null ? null : String(scalar(recordId)),
        attributes: {
          portalRequest: options.portalRequest === true,
          ...(operation === 'fetchxml' ? { query: 'fetchxml' } : {}),
        },
        input,
      },
      (span) => {
        const result = read();
        const count = (value) => {
          span.set({ rowCount: rowCountOf(value) });
          return value;
        };
        return typeof result?.then === 'function' ? result.then(count) : count(result);
      },
    );
  }
  readRecord(entity, id, identity = {}, options = {}) {
    return drivePluginIo(this.readRecordSteps(entity, id, identity, options));
  }
  *readPluginPhase(options, context) {
    if (options.awaitIo) context.awaitIo = true;
    return yield* awaitPluginIo(this.pluginPipeline(context));
  }
  /* NOSONAR */ *readRecordSteps(entity, id, identity, options) {
    const m = this.resolveMapping(entity, { readOnly: true });
    // The answer is a copy of the stored row, so this read alone gives a step's transaction nothing to copy or compare.
    const sourceRows = () =>
      options.portalRequest
        ? this.portalReadRows(m.logicalName, { readOnly: true })
        : this.tableRows(m.logicalName, { readOnly: true });
    const read = (key, columns = options.sdkColumns) => {
      const rows = options.readRow ? null : sourceRows();
      let row = options.readRow ? options.readRow(key) : rows[this.rowIndex(m, rows, key, options)];
      if (!row) return null;
      this.traceRecord(m.logicalName, row[m.idColumn]);
      this.assertAllowed(m.logicalName, 'read', row, identity);
      options.authorizeRead?.(row);
      // A portal read (forms, Liquid entity reads) sees what a Dataverse read answers: computed columns hold their value and
      // lookups are entity references carrying the target's primary name.
      if (options.portalRequest) row = this.portalReadRow(m, row);
      // Column security of the reading principal (portal-authorization.mjs maskRow): the mapped user (enhanced model) or, for a
      // portal request, the site's application user; secured columns are null or answer their masking rule.
      if (this.portalAuthorization)
        row = this.portalAuthorization.maskRow(identity, m.logicalName, row, {
          portalRequest: options.portalRequest === true,
        });
      return options.project ? options.project(clone(row), key, columns) : clone(row);
    };
    if (
      !options.skipPluginRead &&
      this.pluginPipeline &&
      this.pluginPipelineActive({
        entity: m.logicalName,
        operation: 'retrieve',
        bypassCustomPlugins: options.bypassCustomPlugins === true,
        bypassStepIds: options.bypassStepIds,
      })
    ) {
      this.ensureReadSnapshot();
      const originalId =
        typeof id === 'string' && GUID_PATTERN.test(id)
          ? id
          : (() => {
              const rows = sourceRows();
              return rows[this.rowIndex(m, rows, id, options)]?.[m.idColumn] ?? '00000000-0000-0000-0000-000000000000';
            })();
      const record = { [m.idColumn]: originalId },
        columns = clone(options.sdkColumns ?? { allColumns: true, columns: [] }),
        related = options.sdkRelatedEntities ?? [],
        holder = {
          target: clone(options.sdkTarget ?? { $type: 'EntityReference', logicalName: m.logicalName, id: originalId }),
          // A Web API $expand's RelatedEntitiesQuery (dataverse-records.mjs expandRelatedEntities).
          relatedEntitiesQuery: {
            $type: 'RelationshipQueryCollection',
            values: related.map(({ relationship, query }) => clone({ relationship, query })),
          },
        },
        previousReadOnly = this.pluginReadOnly,
        previousLane = this.pluginReadLane;
      this.pluginReadOnly = !this.pluginRollbackBoundary;
      try {
        yield* this.readPluginPhase(options, {
          entity: m.logicalName,
          operation: 'retrieve',
          stage: 10,
          record,
          identity,
          columns,
          holder,
          changedAttributes: [],
          ...(options.readInitialFrame ? { initialFrame: options.readInitialFrame } : {}),
          bypassCustomPlugins: options.bypassCustomPlugins === true,
          bypassStepIds: options.bypassStepIds,
          portalRequest: options.portalRequest === true,
          sdkFromSandbox: options.sdkFromSandbox === true,
        });
        yield* this.readPluginPhase(options, {
          entity: m.logicalName,
          operation: 'retrieve',
          stage: 20,
          record,
          identity,
          columns,
          holder,
          changedAttributes: [],
          bypassCustomPlugins: options.bypassCustomPlugins === true,
          bypassStepIds: options.bypassStepIds,
          portalRequest: options.portalRequest === true,
          sdkFromSandbox: options.sdkFromSandbox === true,
        });
        if (
          holder.target?.$type !== 'EntityReference' ||
          holder.target.logicalName !== m.logicalName ||
          typeof holder.target.id !== 'string'
        )
          throw new DataError(
            'Retrieve Target must retain its bound logical table and an ID.',
            501,
            'LocalPluginQueryUnsupported',
          );
        if (typeof columns.allColumns !== 'boolean' || !Array.isArray(columns.columns ?? []))
          throw new DataError('Retrieve requires a valid ColumnSet.', 400, 'LocalPluginQueryUnsupported');
        // A caller without the read privilege is refused here, after PreValidation and PreOperation (recorded native
        // privilegeSecond; dataverse-records.mjs).
        options.beforeMainRead?.();
        const row = read(options.resolveTarget ? options.resolveTarget(holder.target) : holder.target.id, columns);
        if (!row) return null;
        Object.assign(record, row, { [m.idColumn]: originalId });
        holder.entity = recordToSdkReadEntity(this, m.logicalName, row, columns);
        // The rows of a portal's $expand are not recorded here.
        const collections = related.filter(({ collection }) => collection);
        if (collections.length)
          holder.entity.relatedEntities = collections.map(({ relationship, collection }) => ({
            relationship: clone(relationship),
            entities: collection(row),
          }));
        let responseFrame;
        try {
          responseFrame = yield* this.readPluginPhase(options, {
            entity: m.logicalName,
            operation: 'retrieve',
            stage: 40,
            record,
            identity,
            columns,
            holder,
            changedAttributes: [],
            bypassCustomPlugins: options.bypassCustomPlugins === true,
            bypassStepIds: options.bypassStepIds,
            portalRequest: options.portalRequest === true,
            sdkFromSandbox: options.sdkFromSandbox === true,
          });
        } catch (error) {
          // Native readNested (two captures): a Retrieve whose PostOperation synchronous step faults answers the fault,
          // yet its asynchronous Retrieve steps still run with the read's result (OutputParameters.BusinessEntity). The
          // read completed outside the failing request, so its event is staged on its own, with the frame at the throw.
          this.stageFaultedRead(m.logicalName, 'retrieve', record, {
            target: {},
            columns,
            holder,
            identity,
            frame: error?.pluginFrame ?? {},
            messageEvent: true,
            bypassCustomAsync: options.bypassCustomAsync === true,
            bypassStepIds: options.bypassStepIds,
          });
          throw error;
        }
        handoffPluginResponse(this, 'retrieve', m.logicalName, responseFrame, options.sdkResponseToken);
        if (
          holder.entity?.$type !== 'Entity' ||
          holder.entity.logicalName !== m.logicalName ||
          !equal(holder.entity.id, row[m.idColumn])
        )
          throw new DataError('Retrieve output must preserve record identity.', 501, 'LocalPluginQueryUnsupported');
        // Native runs asynchronous Retrieve steps after the read, with its Target, ColumnSet and result (recorded
        // readAsync), as RetrieveMultiple's (a message event; a read outside a transaction stages it on its own).
        const readEvent = clone({
          target: {},
          columns,
          holder,
          identity,
          frame: responseFrame ?? {},
          messageEvent: true,
          bypassCustomAsync: options.bypassCustomAsync === true,
          bypassStepIds: options.bypassStepIds,
        });
        if (this.committedEventCandidates) this.recordCommittedEvent(m.logicalName, 'retrieve', record, [], readEvent);
        else if (this.commitStagers?.size)
          this.transact(() => this.recordCommittedEvent(m.logicalName, 'retrieve', clone(record), [], readEvent), {
            skipSaveIfUnchanged: true,
          }).catch((error) => {
            this.committedEventErrors ??= [];
            this.committedEventErrors.push({
              code: error.code ?? 'CommitStagerError',
              message: error.message,
            });
          });
        return {
          ...Object.fromEntries(Object.entries(row).filter(([, value]) => value === null)),
          ...Object.fromEntries(
            (options.preserveProperties ?? [])
              .filter((key) => Object.hasOwn(row, key))
              .map((key) => [key, clone(row[key])]),
          ),
          ...sdkValueToRecord(holder.entity),
          [m.idColumn]: row[m.idColumn],
          ...(isElastic(m) ? { partitionid: row.partitionid ?? null } : {}),
        };
      } catch (error) {
        this.closeReadLane(previousLane, error);
        throw error;
      } finally {
        this.closeReadLane(previousLane);
        this.pluginReadOnly = previousReadOnly;
      }
    }
    // options.project (records readInternal): the shared read projection over a copy of the stored row.
    const row = read(id);
    if (!row) return null;
    if (options.sdkColumns)
      return {
        ...sdkValueToRecord(recordToSdkEntity(this, m.logicalName, row, options.sdkColumns)),
        [m.idColumn]: row[m.idColumn],
        ...(isElastic(m) ? { partitionid: row.partitionid ?? null } : {}),
      };
    return row;
  }
  /**
   * A portal $apply groupby by a lookup's wire name (_x_value) reaches Dataverse as an attribute of that name, which the
   * table does not have: 400 9004010D with cdscode 0x80041103, with or without $select, once the column list allows the
   * name (dec17-portal r10-spare-apply-ab-1797681037161 apply-groupby-lookup-value, phases both.a/b and wire.a/b; unlisted
   * it is the 403 90040101 of the select-less read).
   */
  refuseLookupGroupby(m, steps, metadata) {
    for (const step of steps)
      for (const property of step.kind === 'groupby' ? (step.properties ?? []) : []) {
        const name = property.length === 1 ? property[0] : null;
        const type =
          name && /^_.+_value$/.test(name) && this.fieldDefinition(m.logicalName, name, metadata)?.dataverseType;
        if (['lookup', 'customer', 'owner'].includes(type))
          throw new DataError(
            `'${m.logicalName}' entity doesn't contain attribute with Name = '${name}' and NameMapping = 'Logical'.`,
            400,
            'InvalidFetchXml',
            { innerCode: '0x80041103', entity: m.logicalName, attribute: name },
          );
      }
  }
  /** Field metadata from explicit mappings or a caller-supplied solution metadata resolver. */
  fieldDefinition(logical, attribute, metadata) {
    if (!attribute) return undefined;
    const lookup = /^_(.+)_value$/.exec(attribute);
    const name = lookup ? lookup[1] : attribute;
    const find = (fields) =>
      fields && typeof fields === 'object'
        ? (ownMember(fields, name) ??
          fields[Object.keys(fields).find((key) => key.toLowerCase() === name.toLowerCase())])
        : undefined;
    let mapping;
    try {
      mapping = this.resolveMapping(logical);
    } catch {
      mapping = null;
    }
    const external = typeof metadata === 'function' ? metadata(mapping?.logicalName ?? logical) : null;
    const field = find(external) ?? find(mapping?.fields) ?? find(mapping?.fieldMetadata);
    return withEditedOptions(mapping, name.toLowerCase(), field, () => editedChoices(this.state));
  }
  /** Solution sources can omit lookup display columns or identify them through AttributeOf. */
  fetchLookupDisplayField(mapping, attribute, metadata) {
    const name = String(attribute ?? '').toLowerCase();
    if (!name.endsWith('name') || name === 'name' || name.startsWith('__sim')) return null;
    const relationships = Object.values(mapping.relationships ?? {});
    if (name === mapping.nameColumn || name === mapping.idColumn || relationships.some((rel) => rel?.from === name))
      return null;
    const display = this.fieldDefinition(mapping.logicalName, name, metadata);
    const attributeOf =
      display?.attributeOf ?? display?.columnMetadata?.attributeOf ?? display?.dataverseMetadata?.AttributeOf;
    if (
      display &&
      (fieldKind(display) !== 'string' ||
        (attributeOf == null &&
          (display.validForCreate !== false ||
            display.validForUpdate !== false ||
            standardFields(mapping.logicalName)[name]?.validForUpdate !== false)))
    )
      return null;
    const lookup = (column) => {
      if (
        !column ||
        column === mapping.idColumn ||
        (attributeOf != null && String(attributeOf).toLowerCase() !== column)
      )
        return null;
      const definition = this.fieldDefinition(mapping.logicalName, column, metadata);
      const related = relationships.filter((rel) => rel?.many === false && rel.from === column && !rel.intersect);
      // Without a definition or a relationship, a typed stored value identifies the lookup, as in webapi-format.mjs.
      const storedLookup = () =>
        !definition &&
        this.tableRows(mapping.logicalName, { readOnly: true }).some((row) => columnValue(row, column)?.logical_name);
      if (fieldKind(definition) !== 'lookup' && !related.length && !storedLookup()) return null;
      const targets = [].concat(
        definition?.targets ?? definition?.lookupTargets ?? [],
        definition?.target ?? [],
        related.map((rel) => rel.entity),
      );
      return { column, targets: [...new Set(targets)] };
    };
    // A real lookup ending in "yomi" can itself own an ordinary name companion.
    const regular = lookup(name.slice(0, -4));
    if (regular || !name.endsWith('yominame')) return regular;
    const phonetic = lookup(name.slice(0, -8));
    if (!phonetic) return null;
    const phoneticColumns = new Map();
    for (const target of phonetic.targets) {
      const column = ['yomifullname', 'yominame'].find(
        (candidate) =>
          fieldKind(this.fieldDefinition(target, candidate, metadata) ?? standardFields(target)[candidate]) ===
          'string',
      );
      if (column) phoneticColumns.set(target, column);
    }
    return phoneticColumns.size ? { ...phonetic, phoneticColumns } : null;
  }
  /** `visible(logical, row)`: the row as the reader of the query receives it (portal-authorization.mjs rowReader). */
  currentLookupDisplay(row, logical, { column, targets, phoneticColumns }, visible) {
    const source = visible(logical, row);
    const reference = columnValue(source, column);
    const id = scalar(reference);
    if (typeof id !== 'string' || !id) return undefined;
    const typed = reference?.logical_name ?? reference?.logicalName ?? source[`_${column}_value${lookupAnnotation}`];
    if (typed && targets.length && !targets.includes(typed)) return undefined;
    for (const entity of typed ? [typed] : targets) {
      let mapping;
      try {
        mapping = this.resolveMapping(entity);
      } catch {
        continue;
      }
      const rows = this.portalReadRows(mapping.logicalName, { readOnly: this.readsOnly });
      const index = this.rowIndex(mapping, rows, id, {
        partitionId: row[`${column}pid`] ?? reference?.partitionid,
      });
      if (index >= 0) {
        const [target] = this.withComputed(mapping.logicalName, [rows[index]]);
        const defaultName = standardTableDef(mapping.logicalName)?.primaryNameAttribute;
        const name = phoneticColumns
          ? phoneticColumns.get(entity)
          : primaryNameColumn(mapping, mapping.logicalName, defaultName);
        return name ? (visible(mapping.logicalName, target)[name] ?? undefined) : undefined;
      }
    }
    return undefined;
  }
  /** Fiscal calendar settings: explicit settings win over the organization row. */
  fiscalSettings(settings = this.state.settings ?? {}) {
    const explicit = ['fiscalCalendarStart', 'fiscalPeriodType', 'fiscalPeriodsPerYear'].some(
      (key) => settings[key] != null && settings[key] !== '',
    );
    if (explicit)
      return {
        fiscalCalendarStart: settings.fiscalCalendarStart,
        fiscalPeriodType: settings.fiscalPeriodType,
        fiscalPeriodsPerYear: settings.fiscalPeriodsPerYear,
      };
    const organizations = this.state.tables?.organization ?? [];
    if (organizations.length !== 1) return {};
    const [organization] = organizations;
    return {
      fiscalCalendarStart: scalar(organization.fiscalcalendarstart) ?? undefined,
      fiscalPeriodType: scalar(organization.fiscalperiodtype) ?? undefined,
    };
  }
  /**
   * Query evaluation settings: collation, local time zone and fiscal calendar. A portal request (options.portalRequest)
   * on a site with observed.portalQueryTimeZone also carries userLocalTimeZone, the zone its UserLocal date conditions
   * evaluate in (dataverse-conditions.mjs conditionTimeZone).
   */
  querySettings(options = {}) {
    const settings = this.state.settings ?? {};
    const platform = platformValues(this.state);
    const zone = options.portalRequest === true ? this.observed?.portalQueryTimeZone : null;
    return {
      collation: settings.collation ?? 'CI_AI',
      timeZoneOffsetMinutes: Number(settings.timeZoneOffsetMinutes ?? 0),
      ...(zone ? { userLocalTimeZone: portalZoneOffset(zone) } : {}),
      languageCode: settings.languageCode,
      // The organisation fiscal calendar (lib/fiscal-calendar.mjs): simulator settings, else
      // the FiscalCalendarStart and FiscalPeriodType of a single local organization row.
      ...this.fiscalSettings(settings),
      // Local bound on intermediate FetchXML join rows (FETCH_LIMITS.joinRows by default).
      fetchJoinRowLimit: platform.FetchJoinRowLimit,
      fetchLimits: fetchLimitsOf(platform),
      // "strict" rejects FetchXML columns that complete Solution metadata lacks.
      fetchColumnValidation: settings.fetchColumnValidation,
    };
  }
  /**
   * Query-local, immutable caches of this identity's readable rows and
   * relationship indexes. Never share them across requests or mutations.
   */
  /**
   * A mapping's relationships as this caller reads them. A Dataverse caller (identity.dataverse) also gets the standard
   * navigations the mapping lacks (relationshipsOf); a portal caller gets the mapping's own, unchanged.
   */
  relationshipsFor(mapping, identity) {
    const relationships = relationshipsOf(
      this,
      mapping.logicalName,
      mapping.relationships ?? {},
      Boolean(identity?.dataverse),
    );
    return identity?.dataverseWebApi ? webApiRelationships(mapping.logicalName, relationships, mapping) : relationships;
  }
  /**
   * Registers (or, with null, removes) a computed-column provider under a name: { columnsOf(logical) -> [column],
   * compute(logical, column, { row, stored }) -> value, sortable?(logical, column) -> boolean }. row is the read copy
   * (other computed columns read computed), stored the stored row. Calculated and formula columns register here.
   */
  setComputedColumns(name, provider) {
    this.computedProviders ??= new Map();
    if (provider) this.computedProviders.set(name, provider);
    else this.computedProviders.delete(name);
    this.computedMemo = null;
  }
  /** Map column -> provider of a table's computed columns, memoised per tablesRevision (metadata and mappings). */
  computedColumns(logical) {
    if (!this.computedProviders?.size) return null;
    const key = this.tablesRevision([]);
    if (this.computedMemo?.key !== key) this.computedMemo = { key, tables: new Map() };
    if (!this.computedMemo.tables.has(logical)) {
      const columns = new Map();
      for (const provider of this.computedProviders.values())
        for (const column of provider.columnsOf(logical) ?? []) if (!columns.has(column)) columns.set(column, provider);
      this.computedMemo.tables.set(logical, columns.size ? columns : null);
    }
    return this.computedMemo.tables.get(logical);
  }
  /**
   * Read copies of rows whose computed columns hold their computed value (lazy, once per copy); rows of a table
   * without computed columns are returned as they are. A computed column that reads itself (a cycle) reads null.
   */
  // ponytail: one shallow copy per row of a table with computed columns per query that can read one (readsComputed); an
  // index of computed values keyed by row version is the upgrade if such tables grow large.
  withComputed(logical, rows) {
    const columns = this.computedColumns(logical);
    if (!columns) return rows;
    return rows.map((stored) => {
      const row = { ...stored };
      for (const [column, provider] of columns) {
        let busy = false;
        const settle = (value) => {
          Object.defineProperty(row, column, { value, writable: true, enumerable: true, configurable: true });
          return value;
        };
        Object.defineProperty(row, column, {
          enumerable: true,
          configurable: true,
          get: () => {
            if (busy) return null;
            busy = true;
            try {
              return settle(provider.compute(logical, column, { row, stored }) ?? null);
            } finally {
              busy = false;
            }
          },
          set: settle,
        });
      }
      return row;
    });
  }
  /**
   * Whether a query can read a computed column of the table, so that it needs withComputed copies. `columnReads()`
   * (query-column-reads.mjs) answers what the query names; without it, or in doubt, it can. The key, the primary name, the
   * currency and the keys of relationships are read without being named.
   */
  readsComputed(mapping, columnReads) {
    const columns = this.computedColumns(mapping.logicalName);
    const reads = columns && columnReads?.();
    if (!reads || reads.wholeRows(mapping.logicalName)) return true;
    const implicit = new Set([
      mapping.idColumn,
      mapping.nameColumn,
      standardTableDef(mapping.logicalName)?.primaryNameAttribute,
      'transactioncurrencyid',
      ...Object.values(mapping.relationships ?? {}).map((rel) => rel?.from),
    ]);
    return [...columns.keys()].some((column) => {
      if (implicit.has(column) || reads.names(column)) return true;
      if (!reads.navigates) return false;
      const definition = this.fieldDefinition(mapping.logicalName, column);
      return !definition || fieldKind(definition) === 'lookup';
    });
  }
  /** One column of one row as every query reads it: the computed value for a computed column, else the stored value. */
  fieldValue(logical, row, column) {
    const name = this.resolveMapping(logical).logicalName;
    return this.computedColumns(name)?.has(column)
      ? this.withComputed(name, [row])[0][column]
      : columnValue(row, column);
  }
  /** False for a computed column whose order the platform ignores (a calculated column over a parent or another calculated column). */
  sortableColumn(logical, column) {
    const provider = this.computedColumns(logical)?.get(column);
    return provider?.sortable ? provider.sortable(logical, column) !== false : true;
  }
  /** A read changes no row, unless a store of its own decides row access: a transaction then copies the tables it reads. */
  get readsOnly() {
    return this.allowed === DataStore.prototype.allowed;
  }
  queryContext(identity = {}, options = {}) {
    // Enhanced authorization: the visitor's field security profiles mask every read (portal-authorization.mjs rowMasker).
    const portalMask = !options.backendRowsMask && this.portalAuthorization?.rowMasker(identity);
    if (portalMask) options = { ...options, backendRowsMask: portalMask };
    const portalSource = options.portalRequest === true && portalRowSources.getStore()?.store === this;
    const readOnly = this.readsOnly;
    const sourceRows = (name) =>
      portalSource ? this.portalReadRows(name, { readOnly }) : this.tableRows(name, { readOnly });
    const readable =
      options.fetchCache &&
      !portalSource &&
      !options.backendRowsFilter &&
      !options.backendRowsMask &&
      !options.uncheckedRows
        ? options.fetchCache.readable(this, identity)
        : new Map();
    // Row filters are read-only (the security read filter, or a backend profile that copies the row
    // itself), so they receive the stored row. `subset` restricts one read to known rows (id reads).
    // Computed columns (setComputedColumns) read their computed value in every query engine: filter, order, $apply,
    // FetchXML conditions, orders, aggregates and the projection all see withComputed rows, never the stored value. A
    // query that can read no computed column of a table (options.columnReads) gets its stored rows, uncopied.
    // backendRowsMask(name) returns null or a function giving the row as this caller may evaluate it (column security nulls
    // the columns it cannot read), so no predicate, order, aggregate, join or lambda at any depth sees a hidden value.
    const masks = new Map();
    const maskOf = (name) => {
      if (!masks.has(name)) masks.set(name, options.backendRowsMask?.(name) ?? null);
      return masks.get(name);
    };
    // The rows behind their masked copies, for the one order that reads hidden values (expandedRows).
    const unmasked = options.ordersHiddenChildren === true ? new WeakMap() : null;
    const masked = (mask, row) => {
      const copy = mask(row);
      if (copy !== row) unmasked?.set(copy, row);
      return copy;
    };
    const computedRead = new Map();
    const readsComputed = (name) => {
      if (!computedRead.has(name)) {
        const mapping = this.resolveMapping(name);
        // Row parts and masks take a row of their own to change.
        const changesRows = Boolean(options.rowParts?.(mapping) || maskOf(name));
        computedRead.set(name, changesRows || this.readsComputed(mapping, options.columnReads));
      }
      return computedRead.get(name);
    };
    const backend = (name, rows, listedRows = null) => {
      countWork(this, 'rowsVisited', rows.length);
      const kept =
        listedRows ??
        (options.backendRowsFilter ? rows.filter((row) => options.backendRowsFilter(name, row) === true) : rows);
      if (!readsComputed(name)) return kept;
      let computed = this.withComputed(name, kept);
      const parts = options.rowParts?.(this.resolveMapping(name));
      if (parts) computed = computed.map(parts);
      const mask = maskOf(name);
      return mask ? computed.map((row) => masked(mask, row)) : computed;
    };
    const readCopies = (rows) => {
      const paged = pagedRecordsOf(rows);
      if (!paged) return rows;
      const out = [];
      for (let index = 0; index < paged.length; index++) if (paged.id(index)) out.push(paged.raw(index));
      return out;
    };
    // One permission memo per query: a lookup followed row by row reads one-row subsets, and each would index the parent
    // tables of a Parent-scope permission again.
    const permissionMemos = new Map();
    const permissionMemo = (portalRead) => {
      if (!permissionMemos.has(portalRead)) {
        const memo = this.permissionMemo({ portalRead });
        if (options.lookupReads) memo.lookupReads = options.lookupReads;
        permissionMemos.set(portalRead, memo);
      }
      return permissionMemos.get(portalRead);
    };
    const visibleRows = (name, subset) => {
      const source = subset ?? sourceRows(name),
        paged = pagedRecordsOf(source);
      // Query filters, calculations and masks are read-only. Decode private
      // values directly instead of retaining a mutable facade for every row.
      // Public rows() and custom authorization hooks keep stored-row semantics.
      if (!paged || this.allowed !== DataStore.prototype.allowed)
        return this.rows(name, identity, source, permissionMemo(true));
      const memo = permissionMemo(options.portalRequest === true);
      let unrestricted = identity.admin || this.state.settings.permissionMode === 'permissive';
      if (!unrestricted && paged.present) {
        const rules = memo.rules(name, 'read', identity);
        if (!rules.length) {
          this.traceFiltered(name, identity, source, 0, memo);
          return [];
        }
        unrestricted = (rules[0].scope ?? 'global') === 'global';
      }
      const rows = readCopies(source),
        kept = unrestricted
          ? rows
          : rows.filter((row) => this.allowed(name, 'read', row, identity, new Set(), null, memo));
      this.traceFiltered(name, identity, source, kept.length, memo);
      return kept;
    };
    // A whole stored table for a caller whom no table permission limits: its row filter can hold the answer already.
    const wholeTable = (name) => {
      const listed = options.backendRowsFilter?.ofTable;
      if (listed && identity.admin && this.allowed === DataStore.prototype.allowed) {
        const source = sourceRows(name),
          kept = pagedRecordsOf(source) ? null : listed(name, source);
        if (kept) {
          this.traceFiltered(name, identity, source, source.length, permissionMemo(true));
          return backend(name, source, kept);
        }
      }
      return backend(name, visibleRows(name));
    };
    const rowsOfParentGrants = (name, permissionIds, source) => {
      const memo = permissionMemo(true);
      const kept = readCopies(source).filter((row) =>
        permissionIds.some((id) => this.allowed(name, DIRECT_PARENT_OF_READ, row, identity, new Set(), id, memo)),
      );
      this.traceFiltered(name, identity, source, kept.length, memo);
      return kept;
    };
    const readRows = (logical, node, subset) => {
      const name = this.resolveMapping(logical).logicalName;
      if (options.uncheckedRows && !subset) {
        if (!readable.has(name)) readable.set(name, backend(name, readCopies(sourceRows(name))));
        return readable.get(name);
      }
      if (options.uncheckedRows || options.permissionLinkNodes?.has(node) || options.rawQueryNodes?.has(node))
        return backend(name, readCopies(subset ?? sourceRows(name)));
      // Not kept in `readable`: another query of this render reads the table without the joined root's permission.
      const parentIds = options.joinedParentGrants?.get(node);
      if (parentIds) return backend(name, rowsOfParentGrants(name, parentIds, subset ?? sourceRows(name)));
      if (subset) return backend(name, visibleRows(name, subset));
      if (readable.has(name)) return readable.get(name);
      // One render's queries share these rows (fetchCache): stored rows stay apart from the copies a later query needs.
      const stored = `${name}\u0000stored`;
      if (!readsComputed(name)) {
        if (!readable.has(stored)) readable.set(stored, wholeTable(name));
        return readable.get(stored);
      }
      readable.set(name, readable.has(stored) ? this.withComputed(name, readable.get(stored)) : wholeTable(name));
      return readable.get(name);
    };
    const key = (value) => {
      const raw = scalar(value);
      return raw == null || raw === '' ? null : comparable(raw);
    };
    let uncheckedContext;
    const navigateUnchecked = (...step) => {
      uncheckedContext ??= this.queryContext(identity, { ...options, uncheckedRows: true });
      return uncheckedContext.navigate(...step);
    };
    const indexes = new Map();
    const indexBy = (cacheKey, rows, column) => {
      if (!indexes.has(cacheKey)) {
        const index = new Map();
        for (const row of rows) {
          const value = key(columnValue(row, column));
          if (value == null) continue;
          if (!index.has(value)) index.set(value, []);
          index.get(value).push(row);
        }
        indexes.set(cacheKey, index);
      }
      return indexes.get(cacheKey);
    };
    // A lookup followed row by row reads the one row it names, and many rows name the same one. The answer for a key is
    // kept for the query where it depends on the key alone: the stored rows that the store's own permission check
    // allows. It is read each time where the host filters the rows, where the query takes copies of them (computed
    // columns, row parts, masks) and where a subclass decides the permission. A kept answer reports its permission read
    // like a read (traceFiltered); null when the table has no key index.
    const lookupRows = new Map(),
      keptLookups = new Map();
    const keepsLookupRows = (name) => {
      if (!keptLookups.has(name)) {
        const copies =
          readsComputed(name) &&
          Boolean(this.computedColumns(name) || options.rowParts?.(this.resolveMapping(name)) || maskOf(name));
        keptLookups.set(
          name,
          !options.backendRowsFilter &&
            !copies &&
            this.rows === DataStore.prototype.rows &&
            this.permittedRows === DataStore.prototype.permittedRows &&
            this.allowed === DataStore.prototype.allowed,
        );
      }
      return keptLookups.get(name);
    };
    const readLookupTarget = (target, value) => {
      const name = target.logicalName,
        known = lookupRows.get(name)?.get(value);
      if (known) {
        if (!options.uncheckedRows)
          this.traceFiltered(name, identity, known.subset, known.rows.length, permissionMemo(true));
        return [...known.rows];
      }
      const subset = this.primaryKeySubset(target, [value], options);
      if (!subset) return null;
      const rows = readRows(name, undefined, subset);
      if (keepsLookupRows(name)) {
        if (!lookupRows.has(name)) lookupRows.set(name, new Map());
        lookupRows.get(name).set(value, { subset, rows: [...rows] });
      }
      return rows;
    };
    const lookupTarget = (target, value) =>
      options.lookupReads
        ? options.lookupReads.of(target.logicalName, value, () => readLookupTarget(target, value))
        : readLookupTarget(target, value);
    const related = (row, rel, sourceLogical) => {
      // The owner navigation is typed as the base of users and teams, which has the key only.
      if (rel.principal) {
        const id = scalar(columnValue(row, rel.from));
        return id == null ? [] : [{ ownerid: id }];
      }
      // The table itself belongs to the organization; no row of it holds the key.
      if (rel.organization)
        return readRows('organization').filter(
          (item) => item.organizationid === organizationRecord(this)?.organizationid,
        );
      const target = this.resolveMapping(rel.entity);
      if (!rel.intersect && !lookupMatchesTable(row, rel.from, target.logicalName)) return [];
      const value = key(columnValue(row, rel.from));
      if (value == null) return [];
      if (!rel.intersect && rel.to === target.idColumn && !isElastic(target)) {
        const rows = lookupTarget(target, value);
        if (rows) return rows;
      }
      const targets = indexBy(`t\u0000${target.logicalName}\u0000${rel.to}`, readRows(target.logicalName), rel.to);
      if (!rel.intersect) return navigationTargets(targets.get(value) ?? [], row, rel, target, sourceLogical);
      const edgeMapping = this.resolveMapping(rel.intersect.entity);
      const edges = indexBy(
        `e\u0000${edgeMapping.logicalName}\u0000${rel.intersect.from}`,
        this.tableRows(edgeMapping.logicalName, { readOnly }),
        rel.intersect.from,
      );
      return joinedTargets(edges.get(value) ?? [], targets, (edge) => key(columnValue(edge, rel.intersect.to)));
    };
    const names = new Map(),
      requestedNames = new Map();
    const currentName = (mapping, identifier) => {
      const logical = mapping.logicalName;
      if (!requestedNames.has(logical)) requestedNames.set(logical, new Map());
      const namesOf = requestedNames.get(logical);
      if (namesOf.has(identifier)) return namesOf.get(identifier);
      const rows = sourceRows(logical);
      const positions = pagedRecordsOf(rows)?.primaryPositions(mapping.idColumn, identifier);
      const found = positions
        ? positions.slice(-1).map((position) => rows[position])
        : this.primaryKeySubset(mapping, [identifier], { portalRequest: portalSource });
      if (found) {
        // The ordinary index retains the last duplicate's label. Cache only
        // requested IDs; label formatting must not decode a complete target.
        namesOf.set(identifier, found.length ? primaryNameValue(mapping, found.at(-1)) : undefined);
        return namesOf.get(identifier);
      }
      if (!names.has(logical)) {
        const index = new Map();
        for (const row of rows) {
          const id = key(row[mapping.idColumn]);
          if (id != null) index.set(id, primaryNameValue(mapping, row));
        }
        names.set(logical, index);
      }
      return names.get(logical).get(identifier);
    };
    // The name a lookup's target has now; the name stored with the reference (which a rename leaves behind) stands in for
    // a target that is gone or unknown.
    const lookupName = (reference) => {
      if (!reference) return undefined;
      const saved = reference.name ?? undefined,
        logical = reference.logical_name ?? reference.logicalName,
        identifier = key(reference.id);
      if (!logical || identifier == null) return saved;
      let mapping;
      try {
        mapping = this.resolveMapping(logical);
      } catch {
        return saved;
      }
      // A reference to an elastic row carries no partition, so its id alone cannot pick the row.
      if (saved !== undefined && isElastic(mapping)) return saved;
      return currentName(mapping, identifier) ?? saved;
    };
    // A filter asks for the definition of its columns at each row it reads; a query reads one version of them.
    const definitions = new Map();
    // Navigation, lambda and scalar paths share the same relationship projection for this query and caller.
    const projections = new Map();
    const relationships = (mapping) => {
      const name = mapping.logicalName;
      if (!projections.has(name)) projections.set(name, this.relationshipsFor(mapping, identity));
      return projections.get(name);
    };
    return {
      dialect: options.dialect ?? 'extended',
      odataNullEquality: options.odataNullEquality === true,
      // A Dataverse Web API read: the filter semantics of the service itself (odata-query.mjs).
      nativeQuery: options.nativeQuery === true,
      reportHierarchyJoin: this.reportHierarchyJoin,
      readLookup: options.readLookup,
      // A portal Web API text `ne` also matches a stored null (odata-query.mjs compare), not one that a computed column
      // or Dataverse field security produced.
      textInequalityMatchesNull:
        options.portalRequest === true
          ? (mapping, row, column) =>
              !this.computedColumns(mapping.logicalName)?.has(column) &&
              this.portalAuthorization?.canReadRawColumn(
                identity,
                mapping.logicalName,
                column,
                row[mapping.idColumn],
              ) !== false
          : undefined,
      // A `not` of a text function takes the rows without a value (odata-query.mjs string).
      negatedTextMatchesNull: negatedTextMatchesNull(options),
      // A portal Web API all lambda is false over an empty collection (odata-query.mjs lambda).
      lambdaAllNeedsRows: options.portalRequest === true,
      // The columns column security hides from the caller or the visitor: (row) => hidden?, or null. No condition matches one
      // (odata-query.mjs, fetchxml-engine.mjs), so `null` and a negated condition do not tell which rows it is hidden in.
      hiddenColumn: options.backendRowsMask
        ? (mapping, column) => maskOf(mapping.logicalName)?.hiddenColumn?.(column) ?? null
        : undefined,
      unmaskedRow: (row) => unmasked?.get(row) ?? row,
      readRows,
      related,
      navigateUnchecked,
      navigate: (mapping, row, name) => {
        const rel =
          relationships(mapping)[name] ??
          (options.nativeQuery === true ? options.readLookup?.(mapping, name) : undefined);
        if (!rel) return null;
        const target = this.resolveMapping(rel.entity);
        if (row == null)
          return rel.many === false
            ? { mapping: target, value: null, many: false }
            : { mapping: target, value: [], many: true };
        const rows = related(row, rel, mapping.logicalName);
        return rel.many === false
          ? { mapping: target, value: rows[0] ?? null, many: false }
          : { mapping: target, value: rows, many: true };
      },
      definition: (logical, attribute) => {
        const key = `${logical}\u0000${attribute}`;
        if (!definitions.has(key)) definitions.set(key, this.fieldDefinition(logical, attribute, options.metadata));
        return definitions.get(key);
      },
      // columnMetadata: the organization schema an SDK caller's column checks use (local-organization-service.mjs), without
      // changing how its values are coerced or formatted.
      column: (logical, attribute) => this.columnStatus(logical, attribute, options.columnMetadata ?? options.metadata),
      lookupName,
      identity,
      relationships,
      settings: this.querySettings(options),
      now: this.clock.now(),
    };
  }
  /**
   * Whether a table has a column: "known" (field metadata, a relationship column, the
   * primary key, or a stored row when the metadata isn't complete), "unknown" (the
   * mapping declares schemaComplete and none of those name it) or "unverified"
   * (incomplete metadata and no stored row has it).
   */
  /* NOSONAR: retain repeated overridable metadata reads and their evaluation order. */ columnStatus(
    logical,
    attribute,
    metadata,
  ) {
    let mapping;
    try {
      mapping = this.resolveMapping(logical);
    } catch {
      return 'unverified';
    }
    const name = String(attribute ?? '');
    if (!name) return 'unverified';
    const lower = name.toLowerCase();
    if (name === mapping.idColumn) return 'known';
    if (Object.keys(this.fieldDefinitions(mapping.logicalName, metadata)).some((key) => key.toLowerCase() === lower))
      return 'known';
    if (Object.values(mapping.relationships ?? {}).some((rel) => String(rel?.from ?? '').toLowerCase() === lower))
      return 'known';
    // Dataverse's virtual name columns, which Solution XML doesn't list: <lookup>name and
    // <lookup>yominame, and <choice|status|state|two-options>name (statecodename).
    const virtual = /^(.+?)(yominame|name)$/.exec(lower);
    if (virtual) {
      const definitions = this.fieldDefinitions(mapping.logicalName, metadata);
      const baseKey = Object.keys(definitions).find((key) => key.toLowerCase() === virtual[1]);
      const kind = baseKey ? fieldKind(definitions[baseKey]) : null;
      const lookup =
        kind === 'lookup' ||
        Object.values(mapping.relationships ?? {}).some(
          (rel) => rel?.many === false && String(rel.from ?? '').toLowerCase() === virtual[1],
        );
      if (lookup || (virtual[2] === 'name' && ['choice', 'multichoice', 'boolean'].includes(kind))) return 'known';
    }
    if (mapping.schemaComplete === true) return 'unknown';
    // Stored columns per table, rebuilt only after the data changes.
    const revision = this.dataRevision();
    this.storedColumns ??= new Map();
    let entry = this.storedColumns.get(mapping.logicalName);
    if (/* NOSONAR */ !entry || entry.revision !== revision) {
      // NOSONAR: retain the existing falsy-value guard and short circuit
      const columns = new Set();
      for (const row of this.tableRows(mapping.logicalName, { readOnly: true }))
        for (const key of Object.keys(row)) columns.add(key);
      entry = { revision, columns };
      this.storedColumns.set(mapping.logicalName, entry);
    }
    return entry.columns.has(name) ? 'known' : 'unverified';
  }
  /** Resolve a $orderby/$apply path from a root row (single-valued navigation only). */
  pathValue(ctx, mapping, row, segments) {
    let current = row,
      currentMapping = mapping;
    for (const segment of segments.slice(0, -1)) {
      const navigation = ctx.navigate(currentMapping, current, segment);
      if (!navigation || navigation.many)
        throw new DataError(
          `Navigation ${segment} must be a single-valued navigation property`,
          400,
          'UnsupportedQuery',
        );
      current = navigation.value;
      currentMapping = navigation.mapping;
      if (current == null) return undefined;
    }
    return columnValue(current, segments.at(-1));
  }
  pathMapping(ctx, mapping, segments) {
    let currentMapping = mapping;
    for (const segment of segments) {
      const rel = ctx.relationships(currentMapping)[segment] ?? ctx.readLookup?.(currentMapping, segment);
      if (!rel)
        throw new DataError(
          `No relationship mapping for ${currentMapping.logicalName}.${segment}`,
          400,
          'MissingRelationship',
        );
      currentMapping = this.resolveMapping(rel.entity);
    }
    return currentMapping;
  }
  pathDefinition(ctx, mapping, segments) {
    const target = this.pathMapping(ctx, mapping, segments.slice(0, -1));
    return ctx.definition(target.logicalName, segments.at(-1));
  }
  /** The $filter of one $expand. */
  expandPredicate(ctx, spec, target, query) {
    const expression = parseODataExpression(spec.filter, query);
    const lambdas = query.lambdaReads?.(expression, spec.navigation, target);
    return compileODataPredicate(expression, target, { ...ctx, ...lambdas });
  }
  /** Compile nested $expand options once per query. */
  prepareExpand(ctx, mapping, specs, query, portalPrimaryOrder = false) {
    return specs.map((spec) => {
      const rel = ctx.relationships(mapping)[spec.navigation] ?? ctx.readLookup?.(mapping, spec.navigation);
      if (!rel)
        throw new DataError(
          `No relationship mapping for ${mapping.logicalName}.${spec.navigation}`,
          400,
          'MissingRelationship',
        );
      const target = this.resolveMapping(rel.entity);
      const ordersHidden = query.ordersHiddenChildren === true && rel.many !== false;
      return {
        navigation: spec.navigation,
        sourceLogical: mapping.logicalName,
        rel,
        target,
        predicate: spec.filter ? this.expandPredicate(ctx, spec, target, query) : null,
        order: parseOrderBy(spec.orderby, query),
        primaryOrder:
          (query.dataverseExpand || portalPrimaryOrder) &&
          rel.many !== false &&
          (!rel.intersect || (query.dataverseExpand && target.logicalName === mapping.logicalName)) &&
          !spec.orderby,
        top: spec.top == null ? null : boundedInt(spec.top, '$top'),
        select: spec.ref ? [target.idColumn] : parseSelect(spec.select),
        // The rows a page's separate query of ordered children starts from, when they are not the page's own.
        picked: query.pickedParents?.get(spec.navigation) ?? null,
        orderColumn: query.childOrderColumn ? (name) => query.childOrderColumn(target, name, ordersHidden) : null,
        ordersHidden,
        expand: this.prepareExpand(ctx, target, spec.expand ?? [], {
          ...query,
          pickedParents: undefined,
          ordersHiddenChildren: false,
          lambdaReads: undefined,
        }),
        providerRows: rel.many !== false && this.portalProviderExpansion(target),
      };
    });
  }
  projectRow(ctx, mapping, row, select, expand, includeKeys = false, moreChildren) {
    // Dataverse always returns the primary key, selected or not.
    const out = project(
      row,
      includeKeys && Array.isArray(select) && !select.includes(mapping.idColumn)
        ? [...select, mapping.idColumn]
        : select,
    );
    for (const spec of expand) {
      const linked =
        spec.picked?.has(row[mapping.idColumn]) === false ? [] : this.expandedRows(ctx, row, spec, moreChildren);
      if (spec.rel.many === false)
        out[spec.navigation] = linked[0]
          ? this.projectRow(ctx, spec.target, linked[0], spec.select, spec.expand, includeKeys)
          : null;
      else out[spec.navigation] = projectedChildren(this, ctx, spec, linked, includeKeys);
    }
    return out;
  }
  childOrderColumns(first, spec) {
    return spec.order
      .filter(({ path }) => path.length === 1 && !spec.select.includes(path[0]) && first[path[0]] != null)
      .map(({ path }) => path[0])
      .filter((name) => spec.orderColumn(name));
  }
  /** The rows of one $expand of `row`, after its nested $filter, $orderby and $top. */
  expandedRows(ctx, row, spec, moreChildren) {
    let linked = ctx.related(row, spec.rel, spec.sourceLogical);
    // A portal expansion into a virtual table keeps the provider's rows as returned: its options went to the provider.
    if (spec.providerRows) return linked;
    if (spec.predicate) linked = linked.filter(spec.predicate);
    if (spec.order.length || spec.primaryOrder)
      linked = sortRows(linked, spec.order, {
        mapping: spec.target,
        // The children of a direct Dataverse collection read take the stored order of a column hidden from the caller, whose
        // values stay null (recorded 2026-12-23, two runs). Every other order reads the hidden column as null.
        valueOf: (item, path) =>
          this.pathValue(ctx, spec.target, spec.ordersHidden && path.length === 1 ? ctx.unmaskedRow(item) : item, path),
        definition: (path) => this.pathDefinition(ctx, spec.target, path),
        lookupName: ctx.lookupName,
        collation: ctx.settings.collation,
        tieBreak: spec.primaryOrder || Boolean(spec.orderColumn),
      });
    if (spec.top != null) {
      // Only the root projection asks whether a visible filtered child was cut off. A virtual provider owns its own page.
      if (
        moreChildren &&
        spec.top > 0 &&
        linked.length > spec.top &&
        spec.expand.length &&
        spec.rel.many !== false &&
        !spec.rel.intersect
      )
        moreChildren.add(spec.navigation);
      linked = linked.slice(0, spec.top);
    }
    return linked;
  }
  /**
   * OData collection query. options.dialect "dataverse" applies the public
   * Web API grammar; the default "extended" dialect serves internal reads.
   */
  query(entity, params = {}, identity = {}, paging, options = {}) {
    if (!this.hasOperationContext())
      return this.withOperationContext(() => this.query(entity, params, identity, paging, options));
    return this.tracedRead(
      'retrievemultiple',
      entity,
      () => params,
      options,
      () => this.queryRecords(entity, params, identity, paging, options),
    );
  }
  /**
   * Whether a native-classic portal OData read with navigation or lambda paths in $filter runs the modeled pipeline: the
   * hosted portal served such filters one and two lookups deep and any/all over a child collection, with the rows its
   * table permissions allow (hosted session F1, API-02b, runs a and b; its backend query joined the authored path and the
   * permission filter). A portal path into a provider-backed (virtual) table is refused before this, 500 9004010D
   * (lib/webapi-handler.mjs assertNoProviderJoin); other callers keep the native refusal for it.
   */
  modeledODataNavigation(mapping, p) {
    if (p.$filter == null || String(p.$filter).trim() === '') return false;
    let paths;
    try {
      const aliases = Object.fromEntries(Object.entries(p).filter(([key]) => key.startsWith('@')));
      paths = expressionPaths(parseODataExpression(p.$filter, { dialect: 'dataverse', aliases }));
    } catch {
      return false;
    }
    const providers = this.recordPipeline?.virtualProviders;
    let navigates = false;
    for (const segments of paths) {
      let current = mapping;
      for (const segment of segments) {
        const rel = current.relationships?.[segment];
        if (!rel) break;
        navigates = true;
        current = this.resolveMapping(rel.entity);
        if (providers?.status(current.logicalName).virtual) return false;
      }
    }
    return navigates;
  }
  /** The query the portal sends to Dataverse for a collection read of $select, $filter and $orderby. */
  portalODataQuery(mapping, params, identity, options, compile = {}) {
    const scalarParams = { ...params };
    delete scalarParams.$count;
    const resolveAttribute = (table, attribute) => {
      const lookup = /^_(.+)_value$/.exec(attribute);
      return lookup && fieldKind(this.fieldDefinition(table, attribute, options.metadata)) === 'lookup'
        ? lookup[1]
        : attribute;
    };
    const isText = (attribute) =>
      [null, 'string'].includes(fieldKind(this.fieldDefinition(mapping.logicalName, attribute, options.metadata)));
    // The scalar writer checks parsed paths. A slash in a quoted literal is part of its value.
    return compileODataPermissionQuery(
      authoredScalarODataFetch(mapping.logicalName, scalarParams, { resolveAttribute, isText }),
      {
        permissions: permissionRules(this),
        identity,
        mappings: this.state.mappings,
        rules: this.rules.bind(this),
        contactPath: observedContactPath(this),
        bypass: this.state.settings.permissionMode === 'permissive',
        grantOrder: this.observed?.odataPermissionGrantOrder,
        sameTableParentAnchor: this.observed?.odataSameTableParentAnchor,
        globalGrantParentPaths: this.observed?.odataGlobalGrantParentPaths,
        resolveAttribute,
        columnType: (table, attribute) => fieldKind(this.fieldDefinition(table, attribute, options.metadata)),
        returnTotal: params.$count === 'true',
        ...compile,
      },
    );
  }
  /**
   * The query of the native-classic pipeline. Null, with a finding, for a read whose conversion no recording shows: the
   * modeled pipeline answers it. A read that the hosted site refuses for another reason stays refused.
   */
  nativeODataQuery(mapping, params, identity, options) {
    try {
      return this.portalODataQuery(mapping, params, identity, options);
    } catch (error) {
      if (!isUnrecordedConversion(error)) throw namesODataPipeline(error);
      this.assertODataPaths(mapping, identity, options);
      options.reportUncheckedRead?.({
        code: 'ODATA_PERMISSION_QUERY_MODELED',
        severity: 'warning',
        table: mapping.logicalName,
        reason: error.details.path,
        message:
          `The modeled pipeline answered a list of ${mapping.logicalName}, because it has ${error.details.path}. ` +
          'No recording shows the query that a hosted site sends then, so observed.odataPermissionQueryPipeline ' +
          '"native-classic" does not convert it. The rows follow the table permissions.',
      });
      return null;
    }
  }
  /** The refusals of a list that do not depend on its $filter or on the order of its permissions. */
  assertODataPaths(mapping, identity, options) {
    try {
      this.portalODataQuery(mapping, { $select: mapping.idColumn }, identity, options, { anyGrantOrder: true });
    } catch (error) {
      if (!isUnrecordedConversion(error)) throw namesODataPipeline(error);
    }
  }
  /** Whether a plug-in step sees the query of this portal collection read. */
  observesPortalCollection(mapping, options) {
    return (
      this.state.settings.permissionMode !== 'permissive' &&
      options.id == null &&
      !options.skipPluginRead &&
      Boolean(this.pluginPipeline) &&
      this.pluginPipelineActive({
        entity: mapping.logicalName,
        operation: 'retrievemultiple',
        bypassCustomPlugins: options.bypassCustomPlugins === true,
        bypassStepIds: options.bypassStepIds,
      })
    );
  }
  /**
   * The same query for a plug-in step of the default pipeline (recorded 2026-12-22, two runs: distinct="false" and the
   * permission as a nested filter link of type "any"). Null for a read or a permission path without a recorded
   * conversion: its steps get the query of the modeled pipeline.
   */
  observedODataQuery(mapping, params, identity, options) {
    try {
      return this.portalODataQuery(mapping, params, identity, options, { anyGrantOrder: true });
    } catch (error) {
      if (error instanceof DataError) return null;
      throw error;
    }
  }
  /**
   * The query of a list with $expand for a plug-in step of the default pipeline, with the join of each lookup, and of every
   * $expand when one is inside another (recorded 2026-12-23 and 2026-12-24). Null when a part of its text is not recorded:
   * its steps get the query without the $expand.
   */
  expandedODataQuery(mapping, params, identity, options, paging) {
    const { $expand, ...scalar } = params;
    if (
      !$expand ||
      options.portalRequest !== true ||
      identity.admin ||
      this.observed?.odataPermissionQueryPipeline === 'native-classic' ||
      !nativeScalarODataRead(scalar, paging, options) ||
      !this.observesPortalCollection(mapping, options) ||
      this.modeledODataNavigation(mapping, scalar)
    )
      return null;
    const tree = expandTree(this, mapping, parseExpand($expand));
    if ((isNested(tree) && !isRecordedNesting(tree)) || !hasRecordedText(tree)) return null;
    const joins = this.permissionJoins(listJoins(tree), identity);
    const query = this.observedODataQuery(mapping, scalar, identity, options);
    if (!query || !this.hasRecordedFilters(joins)) return null;
    const columns = this.expandColumns(options);
    return {
      shown: { $type: 'FetchExpression', query: expandedListXml(query.xml, joins, columns) },
      authored: (edited) =>
        withoutExpansion(edited, this.permissionListQuery(mapping.logicalName, identity), joins, columns),
    };
  }
  hasRecordedFilters(joins) {
    return allJoins(joins).every((join) => join.query && !join.query.unrecorded.length);
  }
  /** The columns that a query reads for an $expand: the selected ones and, in a join, the primary key after them. */
  expandColumns(options) {
    return ({ entity, spec }, joined = true) => {
      const selected = parseSelect(spec.select).map((name) => {
        const lookup = /^_(.+)_value$/.exec(name);
        return lookup && fieldKind(this.fieldDefinition(entity, name, options.metadata)) === 'lookup'
          ? lookup[1]
          : name;
      });
      return [...new Set([...selected, ...(joined ? [this.resolveMapping(entity).idColumn] : [])])];
    };
  }
  /**
   * The RelatedEntitiesQuery of a read by ID with $expand, one query for each $expand (recorded 2026-12-23 and 2026-12-24).
   * Empty when the text of one of them is not recorded.
   */
  relatedEntitiesQueries(mapping, $expand, identity, options = {}) {
    if (!$expand || !this.pluginPipeline || !this.sendsListQuery(mapping.logicalName, identity)) return [];
    const tree = expandTree(this, mapping, parseExpand($expand));
    if ((isNested(tree) && !isRecordedNesting(tree)) || !hasRecordedText(tree)) return [];
    const queries = this.permissionJoins(keyedQueries(tree), identity);
    if (!this.hasRecordedFilters(queries)) return [];
    const columns = this.expandColumns(options);
    return queries.map((node) => ({
      relationship: {
        $type: 'Relationship',
        schemaName: expandedRelationshipName(this, mapping.logicalName, node),
        primaryEntityRole: node.kind === 'lookup' ? 'Referencing' : 'Referenced',
      },
      query: { $type: 'FetchExpression', query: relatedRowsXml(node, columns) },
    }));
  }
  queryRecords(entity, params = {}, identity = {}, paging, options = {}) {
    return drivePluginIo(this.queryRecordsSteps(entity, params, identity, paging, options));
  }
  /* NOSONAR */ *queryRecordsSteps(entity, params, identity, paging, options) {
    const p = params instanceof URLSearchParams ? Object.fromEntries(params) : params;
    if (p.fetchXml || p.fetchxml) return this.queryCore(entity, params, identity, paging, options);
    // Column security of the reading principal on every returned row (portal-authorization.mjs maskRow), as get() and fetchXml().
    // A filter, order or $apply over a column it reads masked is refused first (assertOperands, 0x80041155).
    if (this.portalAuthorization && !options.portalMasked) {
      const logical = this.resolveMapping(entity).logicalName;
      this.portalAuthorization.assertOperands(identity, logical, {
        portalRequest: options.portalRequest === true,
        params,
      });
      const result = yield* awaitPluginIo(
        this.query(entity, params, identity, paging, { ...options, portalMasked: true }),
      );
      const masking = { portalRequest: options.portalRequest === true, resolved: new Map() };
      if (Array.isArray(result?.value))
        result.value = result.value.map((row) => this.portalAuthorization.maskRow(identity, logical, row, masking));
      return result;
    }
    const mapping = this.resolveMapping(entity);
    const answered =
      options.portalRequest === true && !options.providerAnswered && p.$apply == null
        ? this.portalProviderAnswer(mapping.logicalName)
        : null;
    if (answered?.single === (options.id != null))
      return this.providerAnsweredQuery(entity, p, identity, paging, options, answered);
    const nativeOData = this.observed?.odataPermissionQueryPipeline === 'native-classic';
    const scalarOData =
      options.portalRequest === true &&
      !identity.admin &&
      nativeScalarODataRead(p, paging, options) &&
      (nativeOData || this.observesPortalCollection(mapping, options)) &&
      !this.modeledODataNavigation(mapping, p);
    // The keyed route has already run Retrieve. Its scalar projection uses the local indexed row reader
    // without dispatching a second RetrieveMultiple or manufacturing a native collection query.
    if (scalarOData && options.id != null) return this.queryCore(entity, params, identity, paging, options);
    const compiled = nativeOData ? 'nativeODataQuery' : 'observedODataQuery';
    const permissionQuery = scalarOData ? this[compiled](mapping, p, identity, options) : null;
    if (permissionQuery) {
      // The query selects no key, and the answer has the key and the ETag of each row, as without a step.
      const webApiOptions = {
        ...options,
        profile: 'webapi',
        keepsRowKey: options.includeKeys === true,
        returnTotal: Boolean(paging) || p.$count === 'true',
      };
      const answer = yield* this.limitedPermissionFetch(permissionQuery.xml, identity, webApiOptions, permissionQuery);
      const result = { value: answer.entities };
      if (p.$count === 'true') result['@odata.count'] = answer.total_record_count;
      if (paging)
        result.paging = {
          nextOffset: answer.entities.length,
          moreRecords: answer.more_records,
          totalCount: answer.total_record_count,
        };
      Object.defineProperty(result, 'permissionQuery', { value: permissionQuery, configurable: true });
      return result;
    }
    // This explicit portal transport uses the supported scalar OData adapter to
    // expose modeled permission-expanded input to observers. Proprietary native
    // OData-to-QueryBase conversion, navigation and aggregation are not inferred.
    if (
      options.portalRequest === true &&
      !identity.admin &&
      this.state.settings.permissionMode !== 'permissive' &&
      !paging &&
      options.id == null &&
      !options.ids &&
      !options.skipPluginRead &&
      this.pluginPipeline &&
      this.pluginPipelineActive({
        entity: mapping.logicalName,
        operation: 'retrievemultiple',
        bypassCustomPlugins: options.bypassCustomPlugins === true,
        bypassStepIds: options.bypassStepIds,
      }) &&
      Object.keys(p).every((key) => ['$select', '$filter', '$orderby', '$top', '$count'].includes(key)) &&
      String(p.$top ?? '') !== '0' &&
      (p.$count === undefined || ['true', 'false'].includes(p.$count)) &&
      !Object.values(p).some((value) => String(value).includes('/'))
    ) {
      const scalarParams = { ...p };
      delete scalarParams.$count;
      const sdkQuery = odataToSdkQuery(mapping.logicalName, scalarParams, this, { nullsMatch: true });
      const answer = yield* awaitPluginIo(
        this.fetchXml(queryExpressionToFetch(sdkQuery, this), identity, {
          ...options,
          profile: 'webapi',
          returnTotal: p.$count === 'true',
        }),
      );
      const result = { value: answer.entities };
      if (p.$count === 'true') result['@odata.count'] = answer.total_record_count;
      Object.defineProperty(result, 'permissionQuery', {
        value: { ...answer.permissionQuery, transport: 'modeled-scalar-odata-adapter' },
        configurable: true,
      });
      return result;
    }
    if (
      !this.pluginPipeline ||
      !this.pluginPipelineActive({
        entity: mapping.logicalName,
        operation: 'retrievemultiple',
        bypassCustomPlugins: options.bypassCustomPlugins === true,
        bypassStepIds: options.bypassStepIds,
      })
    )
      return this.queryCore(entity, params, identity, paging, options);
    if (options.skipPluginRead) return this.queryCore(entity, params, identity, paging, options);
    const original =
      options.sdkQuery ??
      odataToSdkQuery(mapping.logicalName, params, this, {
        nullsMatch: negatedTextMatchesNull(options),
      });
    const expanded = options.sdkQuery ? null : this.expandedODataQuery(mapping, p, identity, options, paging);
    // A Web API collection GET shows its steps the query as FetchXML (recorded native reads); an edited one is read back.
    const shown =
      (!options.sdkQuery &&
        options.webApiFetchQuery &&
        webApiFetchExpression(original, this, options.webApiFetchQuery)) ||
      expanded?.shown ||
      original;
    return this.retrieveMultipleOperation(
      mapping.logicalName,
      shown,
      identity,
      (query) =>
        this.executePluginQuery({
          query,
          shown,
          original,
          authored: expanded?.authored,
          mapping,
          entity,
          params,
          identity,
          paging,
          options,
          paramsObject: p,
        }),
      'value',
      options.sdkResponseToken,
      {
        ...options,
        preserveProperties: parseExpand(p.$expand, 0, options.dataverseExpand ? 'dataverse' : undefined).map(
          (item) => item.navigation,
        ),
      },
    );
  }
  /* NOSONAR */ executePluginQuery({
    query,
    shown,
    original,
    authored,
    mapping,
    entity,
    params,
    identity,
    paging,
    options,
    paramsObject,
  }) {
    if (shown.$type === 'FetchExpression' && query.$type === 'FetchExpression') {
      const edited = query.query !== shown.query;
      const xml = edited && authored ? authored(query.query) : query.query;
      if (!xml)
        throw this.reboundPluginQuery(
          query,
          options,
          'A RetrieveMultiple plugin cannot change the joins of $expand or the filters of the table permissions.',
        );
      query = edited ? webApiFetchToQuery(xml, this) : original;
    }
    if (!['QueryExpression', 'QueryByAttribute'].includes(query.$type) || query.entityName !== mapping.logicalName)
      throw this.reboundPluginQuery(
        query,
        options,
        'A RetrieveMultiple plugin cannot change the bound query table or query language.',
      );
    if (sameSdkQuery(query, original)) {
      const answer = this.queryCore(entity, params, identity, paging, { ...options, captureRootIds: true });
      return this.withPluginQueryColumns(answer, shown, original, query);
    }
    const projectedQuery = clone(query);
    const preserveFilter = sameSdkQuery(query.criteria, original.criteria);
    if (preserveFilter) projectedQuery.criteria = { operatorName: 'And', conditions: [], filters: [] };
    const converted = { ...paramsObject };
    const rewritten = sdkQueryParameters(projectedQuery);
    for (const key of ['$select', '$filter', '$orderby', '$top']) {
      if (key === '$filter' && preserveFilter) continue;
      delete converted[key];
      if (rewritten[key] !== undefined) converted[key] = rewritten[key];
    }
    if (!query.columnSet?.allColumns && !query.columnSet?.columns?.length) converted.$select = mapping.idColumn;
    if (converted.$select && !converted.$select.split(',').includes(mapping.idColumn))
      converted.$select += ',' + mapping.idColumn;
    const answer = this.queryCore(entity, converted, identity, paging, options);
    return this.withPluginQueryColumns(answer, shown, original, query);
  }
  withPluginQueryColumns(answer, shown, original, query) {
    return shown === original ? answer : Object.defineProperty(answer, 'sdkColumnSet', { value: query.columnSet });
  }
  retrieveMultipleOperation(entity, original, identity, execute, key, responseToken, options = {}) {
    if (!this.hasOperationContext())
      return this.withOperationContext(() =>
        this.retrieveMultipleOperation(entity, original, identity, execute, key, responseToken, options),
      );
    return drivePluginIo(this.retrieveMultipleSteps(entity, original, identity, execute, key, responseToken, options));
  }
  /* NOSONAR */ *retrieveMultipleSteps(entity, original, identity, execute, key, responseToken, options) {
    const mapping = this.resolveMapping(entity),
      query = clone(original),
      record = { [mapping.idColumn]: '00000000-0000-0000-0000-000000000000' },
      previousReadOnly = this.pluginReadOnly,
      previousLane = this.pluginReadLane;
    if (
      !identity.admin &&
      this.state.settings.permissionMode !== 'permissive' &&
      !this.rules(entity, 'read', identity).length
    )
      throw new DataError('Table permission denies read on ' + entity, 403, 'PermissionDenied');
    this.ensureReadSnapshot();
    this.pluginReadOnly = !this.pluginRollbackBoundary;
    try {
      yield* this.readPluginPhase(options, {
        entity,
        operation: 'retrievemultiple',
        stage: 10,
        query,
        record,
        identity,
        changedAttributes: [],
        ...(options.readInitialFrame ? { initialFrame: options.readInitialFrame } : {}),
        bypassCustomPlugins: options.bypassCustomPlugins === true,
        bypassStepIds: options.bypassStepIds,
        portalRequest: options.portalRequest === true,
      });
      if (
        options.portalRequest === true &&
        options.queryTransport !== 'source-derived-scalar-odata' &&
        query.$type === 'FetchExpression' &&
        this.observed?.fetchPreOperationSerialization?.[entity] === 'compact'
      )
        query.query = serializePermissionFetchXml(parseFetchXml(query.query), 0, false);
      yield* this.readPluginPhase(options, {
        entity,
        operation: 'retrievemultiple',
        stage: 20,
        query,
        record,
        identity,
        changedAttributes: [],
        bypassCustomPlugins: options.bypassCustomPlugins === true,
        bypassStepIds: options.bypassStepIds,
        portalRequest: options.portalRequest === true,
      });
      options.beforeMainRead?.();
      // Column security of an SDK caller's rows, before the steps read them; a FetchXML answer has it already.
      const secured = (result) => {
        if (key === 'value') options.projectAnswer?.(result);
        return result;
      };
      const answer = secured(yield* awaitPluginIo(execute(query))),
        collection =
          key === 'entities'
            ? fetchResultToSdkCollection(this, entity, answer, recordToSdkEntity, {
                hiddenId: answer.sdkHiddenId,
                rootColumns: query.columnSet,
              })
            : {
                $type: 'EntityCollection',
                entities: (answer[key] ?? []).map((row, index) =>
                  recordToSdkReadEntity(
                    this,
                    entity,
                    answer.sdkRootIds?.[index] === undefined
                      ? row
                      : { ...row, [mapping.idColumn]: row[mapping.idColumn] ?? answer.sdkRootIds[index] },
                    answer.sdkColumnSet ?? query.columnSet ?? { allColumns: false, columns: [] },
                  ),
                ),
                entityName: entity,
                minActiveRowVersion: '-1',
                moreRecords: Boolean(answer['@odata.nextLink'] ?? answer.more_records),
                pagingCookie:
                  answer.paging_cookie ??
                  readPagingCookie(
                    query,
                    mapping.idColumn,
                    (answer[key] ?? []).map((row, index) => row[mapping.idColumn] ?? answer.sdkRootIds?.[index]),
                    // The page's $orderby values precede the key, as in the HTTP skiptoken (native-r2 faults); a secured
                    // column's values never travel in a cookie.
                    (answer.paging?.order ?? []).filter(
                      (column) =>
                        !isCoveredBySecurity(
                          (name) => this.fieldDefinition(entity, name, options.metadata),
                          column.name.replace(/^_(.+)_value$/, '$1'),
                        ),
                    ),
                  ),
                totalRecordCount: answer['@odata.count'] ?? answer.total_record_count ?? -1,
              };
      const responseFrame = yield* this.readPluginPhase(options, {
        entity,
        operation: 'retrievemultiple',
        stage: 40,
        query,
        collection,
        record,
        identity,
        changedAttributes: [],
        bypassCustomPlugins: options.bypassCustomPlugins === true,
        bypassStepIds: options.bypassStepIds,
        portalRequest: options.portalRequest === true,
      });
      handoffPluginResponse(this, 'retrievemultiple', mapping.logicalName, responseFrame, responseToken);
      if (
        collection.$type !== 'EntityCollection' ||
        !Array.isArray(collection.entities) ||
        collection.entities.some((e) => e.$type !== 'Entity' || e.logicalName !== entity)
      )
        throw new DataError(
          'RetrieveMultiple output must preserve the bound EntityCollection.',
          501,
          'LocalPluginQueryUnsupported',
        );
      // Native runs asynchronous RetrieveMultiple steps after the read, with its query and result (a message event:
      // flows and mutation observers ignore it). A read outside a transaction stages it in its own queued transaction.
      const readEvent = clone({
        target: {},
        query,
        collection,
        identity,
        frame: responseFrame ?? {},
        messageEvent: true,
        bypassCustomAsync: options.bypassCustomAsync === true,
        bypassStepIds: options.bypassStepIds,
      });
      if (this.committedEventCandidates) {
        this.recordCommittedEvent(entity, 'retrievemultiple', record, [], readEvent);
        // The read itself completed outside the transaction (IsInTransaction false): a later rollback of the
        // enclosing request does not withdraw its asynchronous job (native faults: a failed Upsert's existence read
        // still ran its asynchronous RetrieveMultiple step).
        if (this.commitStagers?.size) {
          const deferred = clone(readEvent),
            readRecord = clone(record);
          deferred.frame.asyncCallerParent ??= asyncCallerParent(
            this.pluginParentContext ?? pluginInvocationSdkParent(this),
          );
          this.onRollback(() =>
            this.transact(() => this.recordCommittedEvent(entity, 'retrievemultiple', readRecord, [], deferred), {
              skipSaveIfUnchanged: true,
            }).catch((error) => {
              this.committedEventErrors ??= [];
              this.committedEventErrors.push({
                code: error.code ?? 'CommitStagerError',
                message: error.message,
              });
            }),
          );
        }
      } else if (this.commitStagers?.size)
        this.transact(() => this.recordCommittedEvent(entity, 'retrievemultiple', clone(record), [], readEvent), {
          skipSaveIfUnchanged: true,
        }).catch((error) => {
          this.committedEventErrors ??= [];
          this.committedEventErrors.push({ code: error.code ?? 'CommitStagerError', message: error.message });
        });
      const sourceRows = answer[key] ?? [];
      const sourceById = new Map(
        sourceRows.map((row, index) => [row[mapping.idColumn] ?? answer.sdkRootIds?.[index], row]),
      );
      answer[key] = collection.entities.map((e) => {
        const source = sourceById.get(e.id),
          row = {
            ...Object.fromEntries(Object.entries(source ?? {}).filter(([, value]) => value === null)),
            ...Object.fromEntries(
              (options.preserveProperties ?? [])
                .filter((name) => Object.hasOwn(source ?? {}, name))
                .map((name) => [name, clone(source[name])]),
            ),
            ...sdkValueToRecord(e),
          };
        // The SDK main result includes its primary Attribute independently of
        // the public transport's selected fields. Preserve that projection
        // while retaining a deliberate changed primary output from a plugin.
        const hiddenKey = answer.sdkHiddenId && !options.keepsRowKey;
        if ((hiddenKey || (source && !own(source, mapping.idColumn))) && equal(row[mapping.idColumn], e.id))
          delete row[mapping.idColumn];
        return row;
      });
      Object.defineProperty(answer, 'sdkCollection', { value: clone(collection), configurable: true });
      if (key === 'value') {
        if (Object.hasOwn(answer, '@odata.count')) answer['@odata.count'] = collection.totalRecordCount;
        if (collection.moreRecords !== Boolean(answer['@odata.nextLink']))
          throw new DataError(
            'Changing OData continuation requires an explicit paging adapter.',
            501,
            'LocalPluginQueryUnsupported',
          );
      } else {
        answer.more_records = collection.moreRecords;
        answer.paging_cookie = collection.pagingCookie;
        answer.total_record_count = collection.totalRecordCount;
      }
      return answer;
    } catch (error) {
      this.closeReadLane(previousLane, error);
      throw error;
    } finally {
      this.closeReadLane(previousLane);
      this.pluginReadOnly = previousReadOnly;
    }
  }
  queryCore(entity, params = {}, identity = {}, paging, options = {}) {
    const m = this.resolveMapping(entity);
    const p = params instanceof URLSearchParams ? Object.fromEntries(params) : { ...params };
    if (p.fetchXml || p.fetchxml) {
      const result = this.fetchXml(p.fetchXml ?? p.fetchxml, identity, options);
      const page = (r) => ({ value: r.entities, '@odata.count': r.total_record_count });
      return result?.then ? result.then(page) : page(result);
    }
    const dialect = options.dialect ?? 'extended';
    const aliases = Object.fromEntries(Object.entries(p).filter(([key]) => key.startsWith('@')));
    this.validateQueryOptions(p);
    this.assertQueryReadable(entity, m, identity);
    // A table whose platform RetrieveMultiple plug-in refuses some queries (sharepoint-document-table.mjs).
    this.tableReadGuards?.get(m.logicalName)?.({ filter: p.$filter ?? null });
    const queryOptions = {
      dialect,
      aliases,
      dataverseExpand: options.dataverseExpand === true,
      childOrderColumn: options.childOrderColumn,
      pickedParents: options.pickedParents,
      ordersHiddenChildren: options.ordersHiddenChildren,
      nativeSyntax: options.nativeQuery === true,
      relatedOrder: options.portalRequest === true,
    };
    // A row filter of the host reads whole rows.
    const columnReads = () => (options.backendRowFilter ? null : odataColumnReads(p, queryOptions));
    // The lookups this read follows row by row report their permission reads once for each table (lookupReads).
    const lookupReads = this.lookupReads(identity);
    const ctx = this.queryContext(identity, { ...options, dialect, columnReads, lookupReads });
    try {
      return this.queryOrdered(m, p, queryOptions, ctx, { dialect, paging, options });
    } finally {
      lookupReads?.report();
    }
  }
  queryOrdered(m, p, queryOptions, ctx, { dialect, paging, options }) {
    const rows = this.queryRows(m, p, queryOptions, ctx, options);
    const authoredOrder = parseOrderBy(p.$orderby, queryOptions);
    // Tracked paging supplies its own version and partition order. It is not a client query.
    if (isElastic(m) && !paging?.tracked && dialect === 'dataverse' && !options.portalRequest)
      assertElasticOrder(
        this,
        m,
        authoredOrder.map(({ path }) => path[0]),
        options,
      );
    // Ordering on a calculated column over a parent or another calculated column is
    // ignored without an error.
    const order = authoredOrder
      .map((spec) => (options.nativeQuery ? this.nativeOrder(ctx, m, spec, p.$expand) : spec))
      .filter((spec) => spec.path.length !== 1 || this.sortableColumn(m.logicalName, spec.path[0]));
    // An order through a navigation is kept on the joined link, which the platform applies after the table's own orders.
    if (options.nativeQuery && order.some((spec) => spec.path.length > 1))
      order.sort((a, b) => Number(a.path.length > 1) - Number(b.path.length > 1));
    const sortOptions = {
      mapping: m,
      rawChoice: options.dataverseWebApi === true && options.choiceLabels !== true,
      labelCursor: options.dataverseWebApi === true && this.observed?.dataverseChoiceCursor === 'label',
      // A direct query orders a lookup property by the related row's name, as an order on the lookup column.
      valueOf: (row, path) =>
        this.pathValue(ctx, m, row, ctx.nativeQuery ? [...path.slice(0, -1), lookupColumn(path.at(-1))] : path),
      definition: (path) => this.pathDefinition(ctx, m, path),
      lookupName: ctx.lookupName,
      collation: ctx.settings.collation,
    };
    if (p.$apply) return this.queryApplyCore(m, p, order, sortOptions, ctx, queryOptions, { rows, options });
    return this.queryPagedCore(m, p, order, sortOptions, ctx, queryOptions, { rows, paging, options });
  }
  // An order through a lookup navigation the query does not expand has no link of its own: the platform reads its column on
  // the table itself, the related key as the lookup's name.
  nativeOrder(ctx, mapping, spec, expand) {
    const [navigation, column] = spec.path;
    // One the table declares reads its own column even when the query expands it (live open24 order.*).
    const declared = Object.hasOwn(mapping.relationships ?? {}, navigation);
    const expanded = new RegExp(String.raw`(?:^|[,)])\s*${navigation}\b`).test(expand ?? '');
    if (spec.path.length !== 2 || (expanded && !(declared && this.pathDefinition(ctx, mapping, [column])))) return spec;
    const target = this.pathMapping(ctx, mapping, [navigation]);
    if (column === target.idColumn) {
      const { from = navigation } = ctx.relationships(mapping)[navigation] ?? {};
      return { ...spec, path: [from] };
    }
    return this.pathDefinition(ctx, mapping, [column]) ? { ...spec, path: [column] } : spec;
  }
  validateQueryOptions(params) {
    for (const key of Object.keys(params)) {
      if (key.startsWith('@')) {
        continue;
      }
      if (
        key.startsWith('$') &&
        !['$filter', '$select', '$expand', '$orderby', '$top', '$skip', '$count', '$apply'].includes(key)
      )
        throw new DataError(`Unsupported OData option ${key}`, 400, 'UnsupportedQuery');
    }
  }
  assertQueryReadable(entity, mapping, identity) {
    if (
      !identity.admin &&
      this.state.settings.permissionMode !== 'permissive' &&
      !this.rules(mapping.logicalName, 'read', identity).length
    )
      throw new DataError(`Table permission denies read on ${entity}`, 403, 'PermissionDenied', {
        operation: 'read',
        table: mapping.logicalName,
      });
  }
  queryRows(mapping, p, queryOptions, ctx, options) {
    // Single-record and id-list reads find their rows through the primary-key index before
    // the row-security filter, instead of filtering the whole table.
    let subset = null;
    if (options.id != null || options.ids)
      subset = this.primaryKeySubset(mapping, options.id != null ? [options.id] : [...options.ids], options);
    let rows = ctx.readRows(mapping.logicalName, undefined, subset ?? undefined);
    if (options.backendRowFilter) rows = rows.filter((row) => options.backendRowFilter(clone(row)) === true);
    // Single-record and navigation routes restrict the readable rows first.
    if (options.id != null) rows = rows.filter((row) => equal(row[mapping.idColumn], options.id));
    if (isElastic(mapping) && Object.hasOwn(options, 'partitionId'))
      rows = rows.filter((row) => samePartition(row.partitionid, options.partitionId));
    if (options.ids) {
      const wanted = new Set([...options.ids].map(comparable));
      rows = rows.filter((row) => wanted.has(comparable(row[mapping.idColumn])));
    }
    // The platform reads $apply instead of $filter when a request has both.
    if (p.$filter != null && String(p.$filter).trim() !== '' && !(options.nativeQuery === true && p.$apply)) {
      const expression = parseODataExpression(p.$filter, queryOptions);
      const lambdas = this.lambdaReads(expression, mapping, ctx, options);
      const joinsTables = options.nativeQuery === true && this.expandsLookup(mapping, p.$expand, ctx);
      rows = rows.filter(compileODataPredicate(expression, mapping, { ...ctx, ...lambdas, joinsTables }));
    }
    return rows;
  }
  /** Whether an $expand names a lookup, whose table a direct Dataverse read joins to the rows. */
  expandsLookup(mapping, expand, ctx) {
    if (!expand) return false;
    const relationships = ctx.relationships(mapping);
    return parseExpand(expand, 0, 'dataverse').some(({ navigation }) => relationships[navigation]?.many === false);
  }
  /** The permissions and relationships that decide which rows the lambdas of a $filter read (lambda-permissions.mjs). */
  lambdaTables({ identity, relationships }) {
    return lambdaTables(
      (table) => this.rules(table, 'read', identity),
      (table, navigation) => {
        const link = relationships(this.resolveMapping(table))[navigation];
        return link
          ? { table: this.resolveMapping(link.entity).logicalName, manyToMany: Boolean(link.intersect) }
          : null;
      },
    );
  }
  /** The lambdas of a list's $filter that read rows without their table permission, for compileODataPredicate. */
  lambdaReads(expression, mapping, ctx, options) {
    if (!this.opensUncheckedReads(options, ctx.identity) || !outerLambdas(expression).length) return {};
    const tables = this.lambdaTables(ctx);
    if (refusesNestedLambda(expression, mapping.logicalName, tables))
      throw new DataError(
        'The portal Web API refuses any or all around another any or all over a table with a Contact permission.',
        400,
        'InvalidQuery',
        { phase: 'backend', innerCode: '0x80060888' },
      );
    const { ownTable, ...lambdas } = filterLambdas(expression, mapping.logicalName, tables);
    this.reportLambdas(lambdas.uncheckedLambdas, mapping, ctx, options, LAMBDA_ON_OTHER_ROWS);
    const tests = ownTable.map((navigation) => this.pointsAtReadableRow(mapping, navigation, ctx, options));
    return { ...lambdas, readableRow: (row) => tests.every((test) => test(row)) };
  }
  /** Whether a row points at a permitted row of its own table: the test of an `any` over the rows that point at it. */
  pointsAtReadableRow(mapping, navigation, ctx, options) {
    const { logicalName: table } = mapping;
    const { from, to } = ctx.relationships(mapping)[navigation];
    options.reportUncheckedRead?.({
      code: 'PERMISSION_LAMBDA_OWN_TABLE',
      severity: 'warning',
      table,
      message: `The $filter tests with any the rows of ${table} that point at each row through ${to}. The portal then keeps a row only when its own ${to} leads to a row that the visitor may read, so rows can be missing although the visitor may read them and the matching row. Ask for the matching rows with a $filter on ${table} itself and read ${to} from the answer.`,
    });
    const above = { entity: table, from: to, to: from, many: false };
    return (row) => ctx.related(row, above, table).length > 0;
  }
  /** The same for the $filter of each $expand directly in a list. */
  expandLambdaReads(ctx, mapping, options) {
    if (options.id != null || options.ids || !this.opensUncheckedReads(options, ctx.identity)) return undefined;
    return (expression, navigation, target) => {
      const lambdas = new Set(expandLambdas(expression, mapping.logicalName, navigation, this.lambdaTables(ctx)));
      this.reportLambdas(lambdas, target, ctx, options, LAMBDA_WITHOUT_PERMISSION);
      return { uncheckedLambdas: lambdas };
    };
  }
  /** Tells the developer which tables a visitor can test beyond the rows that table permissions let them read. */
  reportLambdas(lambdas, mapping, ctx, options, reason) {
    const tables = new Set(
      [...lambdas].map(
        (node) =>
          ctx.navigate(this.pathMapping(ctx, mapping, node.path.slice(0, -1)), null, node.path.at(-1))?.mapping
            .logicalName,
      ),
    );
    for (const table of tables)
      if (table && !this.rules(table, 'read', ctx.identity).some(opensEveryRow))
        options.reportUncheckedRead?.({
          code: 'PERMISSION_LAMBDA_UNCHECKED',
          severity: 'warning',
          table,
          message: `The $filter tests rows of ${table} with any or all. ${reason}, so the result can depend on rows that the visitor may not read. Remove the condition where that matters, and do not rely on table permissions to keep such values secret.`,
        });
  }
  queryApplyCore(m, p, order, sortOptions, ctx, queryOptions, { rows, options }) {
    if (options.portalRequest === true)
      this.refuseLookupGroupby(m, parseApply(p.$apply, queryOptions), options.metadata);
    for (const key of options.nativeQuery === true ? [] : ['$select', '$expand', '$skip'])
      if (own(p, key)) throw new DataError(`OData $apply can't be combined with ${key}`, 400, 'UnsupportedQuery');
    let steps = parseApply(p.$apply, queryOptions);
    // Of several filter steps the platform keeps the last (live open5 apply.*.two).
    if (options.nativeQuery === true) {
      const last = steps.findLast((step) => step.kind === 'filter');
      steps = steps.filter((step) => step.kind !== 'filter' || step === last);
    }
    if (options.nativeQuery === true) {
      rows = clusteredRows(rows, m.idColumn);
      if (readsNameIndex(steps, m)) rows = sortRows(rows, [{ path: [m.nameColumn] }], sortOptions);
    }
    const applyContext = {
      ...ctx,
      mapping: m,
      pathValue: (row, segments) => this.pathValue(ctx, m, row, segments),
      pathDefinition: (segments) => this.pathDefinition(ctx, m, segments),
      joins: (row, segments) => {
        const links = segments.slice(0, -1);
        return this.pathValue(ctx, m, row, [...links, this.pathMapping(ctx, m, links).idColumn]) != null;
      },
      targetLogicalName: (segments) => this.pathMapping(ctx, m, segments).logicalName,
    };
    const portalAnswer = portalApplyAnswer(steps, rows, applyContext, options);
    if (portalAnswer) return portalAnswer;
    const applied = evaluateApply(steps, rows, applyContext);
    let values = applied.rows;
    if (order.length) values = this.sortAppliedQuery(values, order, steps, sortOptions, ctx, m);
    if (!order.length && options.dialect === 'dataverse')
      values = this.sortAppliedGroups(values, steps, sortOptions, ctx, m);
    if (p.$top != null) values = values.slice(0, boundedInt(p.$top, '$top'));
    return { value: clone(values) };
  }
  sortAppliedQuery(values, order, steps, sortOptions, ctx, mapping) {
    const aggregateAliases = new Set(
      steps.flatMap((step) => (step.aggregates ?? []).map((aggregate) => aggregate.alias)),
    );
    for (const spec of order)
      if (aggregateAliases.has(spec.path.join('/')))
        throw new DataError('The query node SingleValueOpenPropertyAccess is not supported', 400, 'UnsupportedQuery');
    return sortRows(values, order, {
      ...sortOptions,
      valueOf: (row, path) => row[path.join('/')],
      definition: (path) => (path.length === 1 ? ctx.definition(mapping.logicalName, path[0]) : undefined),
      tieBreak: false,
    });
  }
  sortAppliedGroups(values, steps, sortOptions, ctx, mapping) {
    const groupKeys = steps
      .filter((step) => step.kind === 'groupby')
      .flatMap((step) => step.properties ?? [])
      .filter((path) => path.length === 1 || ctx.nativeQuery)
      .map((path) => ({ path, descending: false }));
    if (!groupKeys.length) return values;
    // Two text or whole number columns order by the second, then the first (live open37).
    const simple = ({ path }) =>
      path.length === 1 && ['string', 'integer'].includes(fieldKind(this.pathDefinition(ctx, mapping, path)));
    if (ctx.nativeQuery && groupKeys.length === 2 && groupKeys.every(simple)) groupKeys.reverse();
    // Each row is a group of its own beside its key: they keep the order they are read in (live open35 group.3).
    if (ctx.nativeQuery && groupKeys.some(({ path }) => path.length === 1 && path[0] === mapping.idColumn))
      return values;
    return sortRows(values, groupKeys, {
      ...sortOptions,
      // One group column orders by its label, several by their stored values.
      ...(ctx.nativeQuery ? { rawChoice: groupKeys.length > 1 } : {}),
      valueOf: (row, path) =>
        row[
          path.length === 1
            ? path[0]
            : `${this.pathMapping(ctx, mapping, path.slice(0, -1)).logicalName}_${path.at(-1)}`
        ],
      definition: (path) => this.pathDefinition(ctx, mapping, path),
      tieBreak: false,
    });
  }
  /* NOSONAR */ queryPagedCore(m, p, order, sortOptions, ctx, queryOptions, { rows, paging, options }) {
    const count = rows.length,
      publicCount = paging ? Math.min(count, 5000) : count;
    // A continuation that names the previous page's last row resumes after that row (key-set
    // paging), so a later page neither re-sorts the whole result nor shifts after a concurrent write.
    // A tracked elastic first page must use the same ordinal partition order as its continuations.
    // Use the same bounded selection for a small first page. Offset-only requests still need their prefix.
    const elastic = isElastic(m);
    const keyset =
      paging &&
      (!elastic || paging.tracked) &&
      (paging.after != null || (paging.offset === 0 && (elastic || paging.pageSize * 2 < count)))
        ? keysetPage(rows, order, { ...sortOptions, work: workOf(this) }, paging.after, paging.pageSize)
        : null;
    if (keyset) rows = keyset.rows;
    // Public pages always have a deterministic primary-key tie breaker.
    else if (order.length || paging)
      rows = sortRows(rows, order, {
        ...sortOptions,
        tieBreak: Boolean(paging),
      });
    let skip;
    if (keyset) skip = keyset.before;
    else if (paging) skip = paging.offset;
    else skip = boundedInt(p.$skip ?? 0, '$skip');
    let totalLimit = count;
    if (paging && p.$top != null) {
      const requested = boundedInt(p.$top, '$top');
      let limit = requested;
      if (paging.relatedTop) limit += skip;
      else if (options.dataverseWebApi && paging.after)
        limit = skip + remainingPageTop(requested, paging.pageSize, paging.offset);
      totalLimit = Math.min(count, limit);
    }
    let top;
    if (paging) top = Math.min(paging.pageSize, Math.max(totalLimit - skip, 0));
    else top = p.$top == null ? rows.length : boundedInt(p.$top, '$top');
    rows = keyset ? rows.slice(0, top) : rows.slice(skip, skip + top);
    const select = parseSelect(p.$select);
    // Dataverse adds a scalar order column to the page projection only when the first row carries a value.
    // Read it through the normal secured query and projection, without changing the authored $select context.
    if (select && rows.length && options.includeOrderColumn) {
      for (const { path } of order) {
        if (
          path.length === 1 &&
          !select.includes(path[0]) &&
          options.includeOrderColumn(path[0]) &&
          sortOptions.valueOf(rows[0], path) != null
        )
          select.push(path[0]);
      }
    }
    const expand = this.prepareExpand(
      ctx,
      m,
      parseExpand(p.$expand, 0, queryOptions.dataverseExpand ? 'dataverse' : undefined),
      { ...queryOptions, lambdaReads: this.expandLambdaReads(ctx, m, options) },
      options.portalRequest === true,
    );
    const values = rows.map((row) =>
      this.projectRow(ctx, m, row, select, expand, options.includeKeys === true, options.moreChildren),
    );
    const answer = {
      value: clone(values),
      ...(String(p.$count) === 'true' ? { '@odata.count': publicCount } : {}),
      ...(paging
        ? {
            paging: {
              nextOffset: skip + values.length,
              // The last row's key for observed keyset paging links (webapi-handler.mjs); absent otherwise.
              ...(options.portalRequest === true && this.observed?.webApiPagingCursor === 'keyset'
                ? { lastId: rows.at(-1)?.[m.idColumn] ?? null }
                : {}),
              moreRecords: skip + values.length < (options.portalRequest && paging.relatedTop ? count : totalLimit),
              totalCount: count,
              // The page's first and last order-column values (cursorText), which the paging cookie carries so the
              // next page resumes after the last row's values (keysetPage), not after a row that may be gone. A visitor who
              // may not see one of them gets none: the page then resumes after that row.
              ...(rows.length && order.length && !this.ordersByConcealed(ctx, m, order, options)
                ? {
                    order: order.map(({ path }) => {
                      const first = sortOptions.valueOf(rows[0], path);
                      const last = sortOptions.valueOf(rows.at(-1), path);
                      return {
                        name: path.join('/'),
                        first: options.dataverseWebApi && first == null ? null : cursorText(first),
                        last: options.dataverseWebApi && last == null ? null : cursorText(last),
                        ...(options.dataverseWebApi && /^_.+_value$/.test(path.at(-1))
                          ? { firstName: ctx.lookupName?.(first) ?? null, lastName: ctx.lookupName?.(last) ?? null }
                          : {}),
                        ...(last === '' ? { lastEmpty: true } : {}),
                      };
                    }),
                  }
                : {}),
            },
          }
        : {}),
    };
    if (options.captureRootIds)
      Object.defineProperty(answer, 'sdkRootIds', { value: rows.map((row) => row[m.idColumn]) });
    return answer;
  }
  /**
   * The navigation that a `<navigation>@odata.bind` of a write names, as { relationship, field }: refuses one that the table does not
   * have and one that leads to a collection. `relationship` is undefined for a lookup column without one.
   */
  bindNavigation(mapping, navigation, identity = {}, metadata = null) {
    const relationships = this.relationshipsFor(mapping, identity),
      relationship = relationships[navigation] ?? inheritedNavigation(this, mapping.logicalName, navigation);
    // Navigation names are case-sensitive: a bind on a name no relationship declares (a column name, another casing) is
    // the OData undeclared-property error, as the Web API payload check answers it. The system lookups every table
    // carries (owner, audit, currency) bind on their column name. ponytail: a mapping that declares no relationship for
    // a lookup column (no navigation metadata to judge by) keeps binding on that column's exact name; a relationship
    // over the column makes its navigation the only name.
    // A lookup column: typed so in the mapping, or named by a partner one-to-many relationship of another table.
    const lookupKind =
      !relationship &&
      (['lookup', 'customer', 'owner'].includes(
        String(mapping.fields?.[navigation]?.dataverseType ?? mapping.fields?.[navigation]?.type ?? '').toLowerCase(),
      ) ||
        fieldKind(metadata?.(mapping.logicalName)?.[navigation]) === 'lookup' ||
        untrackedValues(this.state.mappings ?? {}).some((other) =>
          Object.values(other?.relationships ?? {}).some(
            (rel) =>
              rel?.many === true && !rel.intersect && rel.to === navigation && rel.entity === mapping.logicalName,
          ),
        ));
    const undeclaredLookup = lookupKind && !Object.values(relationships).some((rel) => rel?.from === navigation);
    if (!relationship && !SYSTEM_BIND_NAVIGATIONS.has(navigation) && !undeclaredLookup)
      throw new DataError(
        `Error identified in Payload provided by the user for Entity :'${mapping.entitySet ?? mapping.logicalName}'  ---->  InnerException : Microsoft.OData.ODataException: An undeclared property '${navigation}' which only has property annotations in the payload but no property value was found in the payload. In OData, only declared navigation properties and declared named streams can be represented as properties without values`,
        400,
        'InvalidLookup',
        { innerCode: '0x80048d19' },
      );
    if (relationship?.many)
      throw new DataError(`Collection binding ${navigation}@odata.bind is not supported`, 400, 'InvalidLookup');
    return { relationship, field: relationship?.from ?? navigation };
  }
  // `metadata` are the column definitions of a Dataverse write, the standard columns included.
  /* NOSONAR */ normalizeRecord(mapping, data, identity = {}, metadata = null, pendingParent) {
    const row = clone(data);
    for (const [key, value] of Object.entries(row)) {
      safeName(key.replace(/@odata\.bind$/, ''));
      if (key.endsWith('@odata.bind')) {
        const navigation = key.slice(0, -11),
          { relationship, field } = this.bindNavigation(mapping, navigation, identity, metadata);
        if (Object.hasOwn(row, field))
          throw new DataError(
            `Lookup field ${field} and navigation binding cannot both be supplied`,
            400,
            'InvalidLookup',
          );
        if (value === null) {
          row[field] = null;
          if (relationship && isElastic(this.resolveMapping(relationship.entity))) row[`${field}pid`] = null;
          delete row[key];
          continue;
        }
        const reference = parseEntityReference(value);
        if (!reference) throw new DataError(`Invalid lookup binding ${key}`);
        let target = this.resolveMapping(reference.set);
        // A link to activitypointers names the activity row of whichever activity table holds it (live cov9-writes/1797673579065
        // writes.r9-attachment-create-with-body binds objectid_activitypointer to /activitypointers(<email>), read back as an email).
        const activity = target.logicalName === ACTIVITY_VIEW ? this.activityOf(reference.id) : null;
        if (activity) target = activity.mapping;
        if (leadsToOneTable(relationship) && relationship.entity !== target.logicalName && !activity) {
          // The navigation decides the table. The set of the link only has to exist (dataverse-records.mjs bindOne).
          const expected = this.resolveMapping(relationship.entity);
          reportBindSet(this, mapping, navigation, target, expected);
          target = expected;
        }
        const hit =
          isElastic(target) && !reference.id.includes('=')
            ? this.get(
                target.logicalName,
                reference.id,
                { admin: true },
                { partitionId: row[`${field}pid`], skipPluginRead: true },
              )
            : (this.findByKey(target, reference.id, { readOnly: true }) ??
              pendingParent?.(target, reference.id, field));
        // Elastic lookups without the custom partition are allowed to persist, but remain unresolved.
        // Never substitute a record from another partition (or its display name).
        if (!hit && isElastic(target) && !reference.id.includes('=') && row[`${field}pid`] == null) {
          row[field] = { id: reference.id, logical_name: target.logicalName, partitionid: null, name: '' };
          row[`${field}pid`] = null;
          delete row[key];
          continue;
        }
        if (!hit && !reference.id.includes('=') && uncheckedLookup(mapping.logicalName, field, target.logicalName)) {
          row[field] = { id: reference.id.toLowerCase(), logical_name: target.logicalName, name: '' };
          delete row[key];
          continue;
        }
        if (!hit) throw new DataError(`Lookup target ${value} does not exist`, 400, 'InvalidLookup');
        row[field] = {
          id: hit[target.idColumn],
          logical_name: target.logicalName,
          name: primaryNameValue(target, hit) ?? '',
          ...(isElastic(target) ? { partitionid: hit.partitionid ?? null } : {}),
        };
        if (isElastic(target)) row[`${field}pid`] = hit.partitionid ?? null;
        delete row[key];
      }
    }
    return row;
  }
  /** The activity row an activitypointer id names: { mapping, row } of the activity table that holds it, else null. For reading. */
  activityOf(id) {
    if (parseKeySegment(id)) return null;
    for (const [name, { logicalName }] of untrackedEntries(this.state.mappings ?? {})) {
      if (logicalName === ACTIVITY_VIEW || standardTableDef(logicalName)?.isActivity !== true) continue;
      const mapping = this.state.mappings[name];
      const row = this.findByKey(mapping, id, { readOnly: true });
      if (row) return { mapping, row };
    }
    return null;
  }
  /**
   * Resolve a key segment: a primary key (GUID with or without braces) or an
   * alternate key (attr='v',attr2=1) declared in mapping.alternateKeys. `readOnly` as for tableRows.
   */
  findByKey(mapping, key, { portalRequest = false, readOnly = false } = {}) {
    const rows = portalRequest
      ? this.portalReadRows(mapping.logicalName, { readOnly })
      : this.tableRows(mapping.logicalName, { readOnly });
    const parts = parseKeySegment(key);
    if (!parts) return rows[this.rowIndex(mapping, rows, key)];
    const names = Object.keys(parts).sort(/* NOSONAR: preserve default string coercion */);
    if (isElastic(mapping) && names.length === 1 && names[0] === mapping.idColumn)
      return rows[this.rowIndex(mapping, rows, parts[mapping.idColumn])];
    // Only an Active key (its index job succeeded) resolves rows; Pending and Failed keys do not exist for lookups.
    const declared = (mapping.alternateKeys ?? [])
      .filter((alternate) => (alternate.indexStatus ?? 'Active') === 'Active')
      .some((alternate) => alternateKeyMatchesNames(alternate, names));
    if (!declared && !(names.length === 1 && names[0] === mapping.idColumn))
      throw new DataError(
        `The key attribute(s) ${names.join(', ')} don't match an alternate key declared for ${mapping.logicalName}.`,
        400,
        'InvalidKey',
        { innerCode: '0x80040203', undeclaredKey: true },
      );
    const collation = this.querySettings().collation;
    const kinds = Object.fromEntries(
      names.map((name) => [name, fieldKind(this.fieldDefinition(mapping.logicalName, name))]),
    );
    const matches = (row) =>
      names.every((name) =>
        isElastic(mapping) && name === 'partitionid'
          ? samePartition(row[name], parts[name])
          : valuesEqual(field(row, name), parts[name], { collation, kind: kinds[name] }),
      );
    // Within one transaction (UpsertMultiple, key upserts) candidates come from the key-segment index.
    const indexed = this.findIndexedKeyRow(mapping, rows, names, parts, collation, kinds, matches);
    if (indexed.used) return indexed.row;
    countWork(this, 'rowsVisited', rows.length);
    return rows.find(matches);
  }
  findIndexedKeyRow(mapping, rows, names, parts, collation, kinds, matches) {
    const literal = names.map((name) => keySegmentBucket(parts[name], collation, kinds[name]));
    if (isElastic(mapping) || !literal.every((bucket) => typeof bucket === 'string')) return { used: false };
    const name = `ks\u0000${JSON.stringify([collation, names, kinds])}`;
    const index = this.rowKeyIndex(rows, name, keySegmentOf(names, collation, kinds), { scoped: true, wild: true });
    if (!index) return findScopedUpsertKey({ store: this, rows, names, kinds, collation, literal, name, matches });
    if (index.linear) return { used: false };
    const bucketed = index.get(JSON.stringify(literal));
    const candidates = index.wild.length ? [...new Set([...bucketed, ...index.wild])].sort((a, b) => a - b) : bucketed;
    let first;
    for (const position of candidates) {
      const row = rows[position];
      if (row !== undefined && matches(row)) {
        first = row;
        break;
      }
      if (bucketed.includes(position)) {
        first = null;
        break;
      }
    }
    if (first !== null) return { used: true, row: first };
    this.dropRowKeyIndex(rows, name);
    return { used: false };
  }
  evaluate(expr, context) {
    if (typeof expr === 'string' && expr.startsWith('$')) {
      const [root, ...parts] = expr.slice(1).split('.');
      return parts.reduce((value, part) => ownMember(value, part), ownMember(context, root));
    }
    if (!expr || typeof expr !== 'object' || Array.isArray(expr)) return clone(expr);
    if (own(expr, 'literal')) return clone(expr.literal);
    const args = (expr.args ?? []).map((a) => this.evaluate(a, context));
    return this.evaluatePluginOperator(expr, context, args);
  }
  evaluatePluginOperator(expr, context, args) {
    switch (expr.op) {
      case 'concat':
        return args.map((a) => a ?? '').join('');
      case 'coalesce':
        return args.find((v) => v != null && v !== '');
      case 'lower':
        return String(args[0] ?? '').toLowerCase();
      case 'upper':
        return String(args[0] ?? '').toUpperCase();
      case 'sum':
        return args.some(isExactNumeric)
          ? sumNumeric(args.map((a) => a ?? 0))
          : args.reduce((n, a) => n + Number(a ?? 0), 0);
      case 'multiply':
        return args.some(isExactNumeric)
          ? multiplyNumeric(args.map((a) => a ?? 0))
          : args.reduce((n, a) => n * Number(a ?? 0), 1);
      case 'uuid':
        return this.ids.uuid();
      case 'sequence': {
        return this.evaluateSequence(args);
      }
      case 'now': // a value a plug-in writes to a row: held as record stamps are (runtime-clock.mjs stampMs)
        return new Date(stampMs(this, this.clock)).toISOString();
      case 'split':
        return String(args[0] ?? '')
          .split(args[1] ?? ',')
          .map((s) => s.trim())
          .filter(Boolean);
      case 'join':
        return this.evaluateJoin(args);
      case 'length':
        return this.evaluateLength(args);
      case 'lookup': {
        return this.evaluateLookup(args, context);
      }
      case 'related': {
        return this.evaluateRelated(args, context);
      }
      case 'find': {
        return this.evaluateFind(expr, args, context);
      }
      case 'findMany': {
        return this.evaluateFindMany(expr, args, context);
      }
      case 'reference': {
        return this.evaluateReference(args, context);
      }
      default: {
        return this.evaluateExtensionOperator(expr, context, args);
      }
    }
  }
  evaluateSequence(args) {
    const scope = safeName(String(args[0]));
    const prefix = String(args[1] ?? '');
    const width = Number(args[2] ?? 6);
    if (!/^[a-z0-9 _-]{0,32}$/i.test(prefix) || !Number.isInteger(width) || width < 1 || width > 12)
      throw new DataError('Plugin sequence requires a bounded prefix and width', 400, 'InvalidPlugin');
    const counters = (this.state.settings.pluginSequences ??= {});
    const next = Number(counters[scope] ?? 0) + 1;
    if (!Number.isSafeInteger(next) || next >= 10 ** width)
      throw new DataError('Plugin sequence exhausted configured width', 400, 'InvalidPlugin');
    counters[scope] = next;
    return prefix + String(next).padStart(width, '0');
  }
  evaluateJoin(args) {
    if (!Array.isArray(args[0])) throw new DataError('Plugin join requires an array', 400, 'InvalidPlugin');
    return args[0].map((value) => scalar(value)).join(args[1] ?? ', ');
  }
  evaluateLength(args) {
    if (!Array.isArray(args[0])) throw new DataError('Plugin length requires an array', 400, 'InvalidPlugin');
    return args[0].length;
  }
  evaluateLookup(args, context) {
    const record = this.get(safeName(String(args[0])), scalar(args[1]), context.identity, { skipPluginRead: true });
    if (!record) throw new DataError('Plugin lookup target does not exist', 400, 'InvalidLookup');
    return clone(args[2] ? field(record ?? {}, safeName(String(args[2]))) : record);
  }
  evaluateRelated(args, context) {
    const mapping = this.resolveMapping(safeName(String(args[0])));
    const relationshipName = safeName(String(args[2]));
    const relationship = mapping.relationships?.[relationshipName];
    if (!relationship)
      throw new DataError('Plugin relationship is not declared in entity metadata', 400, 'MissingRelationship');
    const multiple = Array.isArray(args[1]),
      ids = multiple ? args[1] : [args[1]],
      result = [];
    if (ids.length > 1024) throw new DataError('Plugin related exceeds 1024 parent records', 400, 'InvalidPlugin');
    const selectTargets = pluginRelatedTargets(this.rows(relationship.entity, context.identity), ids.length);
    const relatedIndex = this.permissionMemo();
    const targetLogical = this.resolveMapping(relationship.entity).logicalName;
    for (const id of ids)
      this.collectRelatedRecords({
        id,
        args,
        context,
        mapping,
        relationship,
        multiple,
        selectTargets,
        relatedIndex,
        targetLogical,
        result,
      });
    return clone(result);
  }
  collectRelatedRecords({
    id,
    args,
    context,
    mapping,
    relationship,
    multiple,
    selectTargets,
    relatedIndex,
    targetLogical,
    result,
  }) {
    const parent = this.get(mapping.logicalName, scalar(id), context.identity, { skipPluginRead: true });
    if (!parent) throw new DataError('Plugin relationship parent does not exist', 400, 'InvalidLookup');
    const linked = new Set(relatedIndex.related(parent, relationship, targetLogical, mapping.logicalName));
    for (const row of selectTargets(linked)) {
      const value = args[3] ? field(row, safeName(String(args[3]))) : row;
      result.push(multiple ? { parentId: parent[mapping.idColumn], record: value } : value);
    }
    if (result.length > 1024) throw new DataError('Plugin related exceeds 1024 records', 400, 'InvalidPlugin');
  }
  evaluateFind(expr, args, context) {
    const mapping = this.resolveMapping(safeName(String(args[0])));
    const matches = Object.entries(expr.match ?? {}).map(([key, value]) => [
      safeName(key),
      this.evaluate(value, context),
    ]);
    if (!matches.length) throw new DataError('Plugin find requires explicit matching fields', 400, 'InvalidPlugin');
    const memo = this.permissionMemo(),
      candidates = this.tableRows(mapping.logicalName).filter((row) =>
        matches.every(([key, value]) => equal(field(row, key), value)),
      ),
      record = candidates.find((row) =>
        this.allowed(mapping.logicalName, 'read', row, context.identity, new Set(), null, memo),
      );
    this.traceFiltered(mapping.logicalName, context.identity, candidates, record ? 1 : 0, memo);
    let selected = null;
    if (record) selected = args[1] ? field(record, safeName(String(args[1]))) : record;
    return clone(selected);
  }
  evaluateFindMany(expr, args, context) {
    const mapping = this.resolveMapping(safeName(String(args[0])));
    const matches = Object.entries(expr.match ?? {}).map(([key, value]) => [
      safeName(key),
      pluginMatch(this.evaluate(value, context)),
    ]);
    if (!matches.length) throw new DataError('Plugin findMany requires explicit matching fields', 400, 'InvalidPlugin');
    const memo = this.permissionMemo(),
      candidates = this.tableRows(mapping.logicalName).filter((row) =>
        matches.every(([key, matchesValue]) => matchesValue(field(row, key))),
      ),
      records = candidates.filter((row) =>
        this.allowed(mapping.logicalName, 'read', row, context.identity, new Set(), null, memo),
      );
    this.traceFiltered(mapping.logicalName, context.identity, candidates, records.length, memo);
    if (records.length > 1024) throw new DataError('Plugin findMany exceeds 1024 records', 400, 'InvalidPlugin');
    return clone(records.map((row) => (args[1] ? field(row, safeName(String(args[1]))) : row)));
  }
  evaluateReference(args, context) {
    const mapping = this.resolveMapping(safeName(String(args[0])));
    const id = scalar(args[1]);
    const record =
      mapping.logicalName === context.entity && equal(id, context.record[mapping.idColumn])
        ? context.record
        : this.get(mapping.logicalName, id, context.identity, { skipPluginRead: true });
    if (!record) throw new DataError('Plugin reference target does not exist', 400, 'InvalidLookup');
    return { id, logical_name: mapping.logicalName, name: primaryNameValue(mapping, record) ?? '' };
  }
  evaluateExtensionOperator(expr, context, args) {
    const operator = expressionOperator(expr.op);
    if (operator)
      return operator({
        store: this,
        storeScope: packStoreScope(this),
        context,
        args,
        expression: expr,
        fail: (message, status, code) => {
          throw new DataError(message, status, code);
        },
      });
    throw new DataError(`Unsupported plugin expression ${expr.op}`, 400, 'InvalidPlugin');
  }
  /**
   * `target` is the Target of the write; `written` is the row object that its steps run on, when `row` is a copy of it;
   * `options` are those of the write, for the steps that it bypasses.
   */
  applyPlugins(entity, operation, row, previous, identity, { target = {}, written = row, options = {} } = {}) {
    const { bypassCustomPlugins, bypassStepIds } = options;
    const subject = { entity, operation, record: written, target, bypassCustomPlugins, bypassStepIds };
    // The steps that run after the rules choose their mode first, so no rule changes the choice it stands aside for.
    this.settlePluginStepCases?.(subject);
    const context = {
      entity,
      record: row,
      previous: previous ?? {},
      identity,
      now: new Date(stampMs(this, this.clock)).toISOString(),
    };
    const secondary = [];
    for (const p of untrackedMember(this.state, 'plugins').filter(
      (p) =>
        ruleApplies(this, p) &&
        // A delayed rule applies from its own job once the write committed (rule-followups.mjs).
        !p.after &&
        (p.entity === entity || p.entity === '*') &&
        (p.operations ?? ['create', 'update']).includes(operation),
    )) {
      const started = performance.now(),
        changes = [];
      const evaluated = (result, extra = {}) =>
        this.ruleEvaluated({
          rule: String(p.id ?? p.name ?? 'plugin'),
          table: entity,
          operation,
          result,
          changes,
          secondaryEffects: result === 'applied' ? (p.secondary ?? []).length : 0,
          durationMs: Math.round((performance.now() - started) * 100) / 100,
          ...extra,
        });
      if (p.when && !compileFilter(p.when, this.clock.now())(row)) {
        evaluated('skipped');
        continue;
      }
      // A rule that models registered plug-in steps stands aside while every one of them runs an implementation of its
      // own (decided per evaluation: a /_sim/ mode choice changes it at once). Without an organization hook it applies.
      if (p.pluginSteps?.length && p.pluginSteps.every((id) => this.pluginStepExecutes?.(id, subject) === true)) {
        evaluated('skipped', { reason: 'pluginStepsExecuting', pluginSteps: [...p.pluginSteps] });
        continue;
      }
      let scoped;
      try {
        scoped = this.ruleContext(p, context);
        this.applyRule(p, row, scoped, changes, entity);
      } catch (error) {
        evaluated('rejected', { error: { code: error.code ?? 'PLUGIN_ERROR', message: error.message } });
        throw error;
      }
      evaluated('applied');
      secondary.push(...(p.secondary ?? []).map((action) => ({ action, context: scoped })));
    }
    return secondary;
  }
  /**
   * The context one rule evaluates in. A rule with `values` gets its own copy that holds them ($values.<name>), so no
   * other rule reads them and nothing stores them. A later value can read an earlier one.
   */
  ruleContext(rule, context) {
    if (!rule.values) return context;
    const scoped = { ...context, values: {} };
    for (const [name, expr] of Object.entries(rule.values)) scoped.values[name] = this.evaluate(expr, scoped);
    return scoped;
  }
  /**
   * One declarative plugin rule's evaluation { rule, table, operation, result: applied|skipped|rejected, changes,
   * secondaryEffects, durationMs, error?, reason?, pluginSteps? } (D-M-4): a `rule` event on the current span, then
   * onRuleEvaluated (the host's `plugin` log line), so both come from this one hook. Trace level off costs one property
   * read here.
   */
  ruleEvaluated(evaluation) {
    const span = this.traces?.enabled ? this.traces.current() : null;
    // Under a bulk span the evaluations of every row are one rule event and the span's `rules` counts (traceDecision).
    traceDecision(span, 'rule', {
      message: `${evaluation.rule} ${evaluation.result}`,
      attributes: {
        rule: evaluation.rule,
        table: evaluation.table,
        operation: evaluation.operation,
        result: evaluation.result,
        changes: evaluation.changes,
        secondaryEffects: evaluation.secondaryEffects,
        ...(evaluation.reason ? { reason: evaluation.reason, pluginSteps: evaluation.pluginSteps } : {}),
        ...(evaluation.error ? { code: evaluation.error.code, message: evaluation.error.message } : {}),
      },
    });
    try {
      this.onRuleEvaluated?.(evaluation, span);
    } catch {
      /* an observer failure never affects the write */
    }
  }
  // The defaults, set and validate parts of one plugin rule on row; the names it assigns are pushed to changes.
  applyRule(p, row, context, changes, entity) {
    this.applyRuleDefaults(p, row, context, changes);
    this.applyRuleSet(p, row, context, changes);
    if (changes.includes('ownerid')) this.applyRuleOwner(row, changes, entity);
    for (const validation of p.validate ?? []) this.validatePluginRule(p, validation, row, entity);
  }
  applyRuleDefaults(p, row, context, changes) {
    for (const [key, expr] of Object.entries(p.defaults ?? {}))
      if (row[key] == null) {
        safeName(key);
        row[key] = this.evaluate(expr, context);
        changes.push(key);
      }
  }
  applyRuleSet(p, row, context, changes) {
    for (const [key, expr] of Object.entries(p.set ?? {})) {
      safeName(key);
      row[key] = this.evaluate(expr, context);
      if (!changes.includes(key)) changes.push(key);
    }
  }
  // The owning user or team and business unit follow the owner that the rule named, except a column it wrote itself.
  applyRuleOwner(row, changes, entity) {
    const columns = this.recordPipeline?.owningColumns?.(this.resolveMapping(entity), row.ownerid, row) ?? {};
    for (const [name, value] of Object.entries(columns)) if (!changes.includes(name)) row[name] = value;
  }
  /* NOSONAR */ validatePluginRule(p, validation, row, entity) {
    const value = field(row, validation.field ?? '');
    let valid = true;
    if (validation.required) valid = value != null && value !== '';
    if (validation.pattern) valid = valid && new RegExp(validation.pattern).test(String(value ?? ''));
    // An absent value passes min, max and unique here; `required` is the rule that demands presence.
    const absent = pluginValueAbsent(value);
    if (validation.min != null) valid = valid && (absent || compareNumeric(value, validation.min) >= 0);
    if (validation.max != null) valid = valid && (absent || compareNumeric(value, validation.max) <= 0);
    if (validation.oneOf) valid = valid && validation.oneOf.some((item) => equal(item, value));
    if (validation.assert) valid = valid && compileFilter(validation.assert, this.clock.now())(row);
    if (validation.unique && !absent) {
      const mapping = this.resolveMapping(entity);
      valid = valid && this.isUniquePluginValue(mapping, validation, row, value);
    }
    if (valid) return;
    throw new DataError(
      validation.message ?? `Plugin ${p.id ?? 'validation'} rejected ${validation.field ?? 'record'}`,
      400,
      'PluginValidation',
      {
        innerCode: String(validation.innerCode ?? '0x80040265').toLowerCase(),
        ...(typeof validation.message === 'string' && validation.message.trim()
          ? { declaredValidationMessage: true }
          : {}),
      },
    );
  }
  isUniquePluginValue(mapping, validation, row, value) {
    return !(this.state.tables[mapping.logicalName] ?? []).some(
      (candidate) =>
        !equal(candidate[mapping.idColumn], row[mapping.idColumn]) && equal(field(candidate, validation.field), value),
    );
  }
  /**
   * Who the rows of a rule's secondary actions are written as: a function (mapping, values, previous) that gives the system
   * columns of a direct create (no `previous`) or update by the user of this write. A writer that passes only the columns of
   * its own row has stamped that user on the row. Undefined where the write names no user, as for a write of the store alone.
   */
  effectColumnsOf(options, row) {
    if (own(options, 'effectColumns') || !options.systemColumns) return options.effectColumns;
    return this.recordPipeline?.effectColumnsAs?.(row.modifiedby, row.modifiedonbehalfby);
  }
  applySecondary(effects, effectColumns) {
    for (const { action, context } of effects) this.applySecondaryAction(action, context, effectColumns);
  }
  applySecondaryAction(action, context, effectColumns) {
    if (action.foreach) {
      const items = this.evaluate(action.foreach, context);
      if (!Array.isArray(items) || items.length > 1024)
        throw new DataError('Plugin foreach requires an array of at most 1024 items', 400, 'InvalidPlugin');
      const { foreach, ...nested } = action;
      this.applySecondary(
        items.map((item, index) => ({ action: nested, context: { ...context, item, index } })),
        effectColumns,
      );
      return;
    }
    const mapping = this.resolveMapping(action.entity);
    const targets = (this.state.tables[mapping.logicalName] ??= []);
    if (own(SECONDARY_FILE_OPERATIONS, action.operation))
      return this.applySecondaryFile(action, context, mapping, targets);
    const values = Object.fromEntries(
      Object.entries(action.set ?? {}).map(([key, value]) => [safeName(key), this.evaluate(value, context)]),
    );
    const write = { action, context, mapping, targets, values, effectColumns };
    if (action.operation === 'create') this.applySecondaryCreate(write);
    else if (action.operation === 'update' || action.operation === 'delete') this.applySecondaryUpdate(write);
    else throw new DataError(`Unsupported secondary operation ${action.operation}`, 400, 'InvalidPlugin');
  }
  applySecondaryCreate({ action, context, mapping, targets, values, effectColumns }) {
    if (action.match) {
      const matches = Object.fromEntries(
        Object.entries(action.match).map(([key, value]) => [key, this.evaluate(value, context)]),
      );
      if (targets.some((target) => Object.entries(matches).every(([key, value]) => equal(field(target, key), value))))
        return;
    }
    this.insertCreatedRow(mapping.logicalName, targets, {
      [mapping.idColumn]: this.ids.uuid(),
      ...this.createdEffectColumns(mapping, values, effectColumns),
      ...values,
    });
  }
  // The system columns of a row that a secondary action creates, as createSteps gives them to a row of its own. The link
  // rows of a many-to-many relationship have none. What the action sets itself is written over them.
  createdEffectColumns(mapping, values, effectColumns) {
    if (mapping.intersect) return {};
    const columns = { ...effectColumns?.(mapping, values, null) };
    const state = values.statecode ?? columns.statecode ?? mapping.recordDefaults?.statecode;
    const status = mapping.stateStatusDefaults?.[scalar(state)] ?? mapping.recordDefaults?.statuscode;
    if (state !== undefined) columns.statecode ??= clone(state);
    if (status !== undefined) columns.statuscode ??= clone(status);
    const appUser = this.observed?.portalApplicationUser;
    if (appUser)
      columns.createdby ??= {
        id: this.observed.portalApplicationUserId ?? null,
        logical_name: 'systemuser',
        name: appUser,
      };
    columns.createdon = values.createdon ?? this.recordStamp();
    columns.modifiedon = columns.createdon;
    return columns;
  }
  updatedEffectColumns(mapping, values, effectColumns, previous) {
    if (mapping.intersect) return {};
    const columns = this.touchRow(previous, {}, effectColumns?.(mapping, values, previous));
    const status = own(values, 'statecode') ? mapping.stateStatusDefaults?.[scalar(values.statecode)] : undefined;
    return status === undefined ? columns : { ...columns, statuscode: clone(status) };
  }
  // Whether a row is one the action's `match` names.
  secondaryMatcher(action, context, targets) {
    if (!action.match) throw new DataError('Secondary update/delete requires match');
    const matches = Object.entries(action.match).map(([key, value]) => [key, this.evaluate(value, context)]);
    const matched = (target) => matches.every(([key, value]) => equal(field(target, key), value));
    if (action.requireMatch && !targets.some(matched))
      throw new DataError('The backend action cannot find a matching related record', 400, 'InvalidPlugin');
    return matched;
  }
  // The content goes through the native file store, with the checks of an upload. Like every secondary action it runs
  // as the platform, so no table privilege or column security applies.
  applySecondaryFile(action, context, mapping, targets) {
    const files = this.recordPipeline?.organizationApi?.records?.fileContentSyncInternal;
    if (!files) throw new DataError('File columns need an organization file store.', 501, 'InvalidPlugin');
    const ids = targets.filter(this.secondaryMatcher(action, context, targets)).map((row) => row[mapping.idColumn]);
    const operation = SECONDARY_FILE_OPERATIONS[action.operation];
    const content = operation === 'upload' ? this.secondaryFileContent(action, context) : {};
    for (const id of ids)
      files(
        { identity: { admin: true }, userId: null, caller: null, authorized: true },
        { operation, entity: mapping.logicalName, id, column: action.column, ...content },
      );
  }
  secondaryFileContent(action, context) {
    const value = (name) => (own(action, name) ? this.evaluate(action[name], context) : undefined);
    const encoded = value('contentBase64');
    if (encoded !== undefined && !(typeof encoded === 'string' && BASE64_CONTENT.test(encoded)))
      throw new DataError('Secondary uploadFile contentBase64 is not base64', 400, 'InvalidPlugin');
    return {
      fileName: value('fileName'),
      contentType: value('contentType') ?? null,
      bytes: encoded === undefined ? Buffer.from(String(value('content') ?? '')) : Buffer.from(encoded, 'base64'),
    };
  }
  applySecondaryUpdate({ action, context, mapping, targets, values, effectColumns }) {
    const matched = this.secondaryMatcher(action, context, targets);
    for (let index = targets.length - 1; index >= 0; index--)
      if (matched(targets[index])) {
        if (action.operation === 'delete') this.removeRow(mapping.logicalName, targets, index);
        else
          this.mutateRow(mapping.logicalName, targets, index, {
            ...this.updatedEffectColumns(mapping, values, effectColumns, targets[index]),
            ...values,
          });
      }
  }
  /**
   * The lookups a portal write's relationship checks cover, with the value the pipeline left. `sentOnly` (Create and
   * Update): only the lookups the request sends. Native (captured 2026-11-23 through the portal /_api, Create and
   * Update): the portal checks the request's lookups against table permissions before Dataverse runs the pipeline, so a
   * lookup only a server-side plug-in sets or changes is not checked (the write succeeds without AppendTo for it), while
   * the same lookup sent by the client is refused (90040106). Without it every lookup the Target carries is checked.
   */
  pluginBindingInput(mapping, input, target, identity, { sentOnly = false } = {}) {
    const relationships = this.relationshipsFor(mapping, identity);
    const attributeOf = (key) =>
      key.endsWith('@odata.bind') ? (relationships[key.slice(0, -11)]?.from ?? key.slice(0, -11)) : key;
    const sent = Object.entries(input).filter(([key]) => own(target, attributeOf(key)));
    if (!sentOnly) return { ...Object.fromEntries(sent), ...target };
    const attributes = new Set(sent.map(([key]) => attributeOf(key)));
    return {
      ...Object.fromEntries(sent),
      ...Object.fromEntries(Object.entries(target).filter(([name]) => attributes.has(name))),
    };
  }
  /**
   * Checks the lookups that `input` sets. `nativeContactAssociation` and `pendingParent` belong to a create; `lookupReference`
   * says that a PUT of the lookup's `$ref` wrote it where the named row is not checked (setsReferenceUnchecked).
   */
  validateBindings(
    mapping,
    input,
    row,
    identity,
    previous = null,
    { nativeContactAssociation = null, pendingParent, lookupReference = false } = {},
  ) {
    const relationships = withOwnerNavigation(this.relationshipsFor(mapping, identity), input, row, identity);
    // A portal rule: a Dataverse write has already refused the binds its tables do not have.
    if (this.associationEnforced() && !identity?.dataverse)
      for (const key of Object.keys(input).filter((key) => key.endsWith('@odata.bind')))
        if (!relationships[key.slice(0, -11)])
          throw new DataError('Lookup binding requires a known navigation relationship', 400, 'MissingRelationship');
    const changed = new Set(
      Object.keys(input).map((key) =>
        key.endsWith('@odata.bind') ? (relationships[key.slice(0, -11)]?.from ?? key.slice(0, -11)) : key,
      ),
    );
    const bound = [];
    const context = { identity, previous, nativeContactAssociation, pendingParent, lookupReference, bound };
    for (const relationship of this.scopeBareLookups(mapping, relationships, changed, row, previous))
      this.validateBindingRelationship(mapping, relationship, changed, row, context);
    // Dataverse sees the write after the portal has checked all its lookups.
    for (const { targetMapping, target } of bound.filter(({ emptied }) => !emptied))
      this.assertMappedUserLink(
        [
          [targetMapping, 'appendTo', target],
          [mapping, 'append', null],
        ],
        identity,
      );
    this.assertMappedUserReads(mapping, previous, row, identity);
  }
  /**
   * The relationships to validate. A polymorphic lookup has one single-valued relationship per target table, all with the
   * same `from`; a bare id names no table, so the relationship whose table holds it stands for the lookup.
   */
  scopeBareLookups(mapping, relationships, changed, row, previous) {
    const dropped = new Set();
    for (const group of this.polymorphicGroups(mapping, relationships, changed).values()) {
      const holder = this.bareLookupHolder(group, row, previous);
      if (holder) for (const relationship of group.filter((item) => item !== holder)) dropped.add(relationship);
    }
    return Object.values(relationships).filter((relationship) => !dropped.has(relationship));
  }
  polymorphicGroups(mapping, relationships, changed) {
    const groups = new Map();
    for (const relationship of Object.values(relationships)) {
      if (relationship.many === true || relationship.from === mapping.idColumn || !changed.has(relationship.from))
        continue;
      groups.set(relationship.from, [...(groups.get(relationship.from) ?? []), relationship]);
    }
    return new Map([...groups].filter(([, group]) => group.length > 1));
  }
  /** The one relationship of a group that holds a bare id, or null: a typed value, or no table (or two) holding it. */
  bareLookupHolder(group, row, previous) {
    const { from } = group[0];
    const bound = field(row, from) ?? field(previous ?? {}, from);
    const id = scalar(bound);
    if (id == null || bound?.logical_name) return null;
    const holders = group.filter((relationship) => this.bindingTargetHolds(relationship, row, id));
    if (holders.length > 1)
      throw new DataError('Lookup value names records in more than one target table', 400, 'InvalidLookup');
    return holders[0] ?? null;
  }
  bindingTargetHolds(relationship, row, id) {
    const target = this.resolveMapping(relationship.entity);
    const rows = this.tableRows(target.logicalName, { readOnly: true });
    return this.rowIndex(target, rows, id, { partitionId: row[`${relationship.from}pid`] }) >= 0;
  }
  validateBindingRelationship(mapping, relationship, changed, row, context) {
    const { identity, previous, nativeContactAssociation, pendingParent, lookupReference, bound: links } = context;
    // Primary-key joins describe table inheritance, not a visitor-authored
    // lookup. The generated key is visible to plug-ins before those related
    // platform rows exist and must not be admitted as an association.
    if (relationship.many === true || relationship.from === mapping.idColumn || !changed.has(relationship.from)) return;
    const id = scalar(field(row, relationship.from) ?? field(previous ?? {}, relationship.from));
    if (id == null) return;
    const targetMapping = this.resolveMapping(relationship.entity);
    // Polymorphic lookups (annotation objectid, customerid, regardingobjectid) have one
    // relationship per target table: only the one naming the bound table applies .
    const bound = field(row, relationship.from) ?? field(previous ?? {}, relationship.from);
    if (
      bound?.logical_name &&
      String(bound.logical_name).toLowerCase() !== String(targetMapping.logicalName).toLowerCase()
    )
      return;
    const candidates = this.tableRows(targetMapping.logicalName, { readOnly: this.readsOnly });
    const target =
      candidates[
        this.rowIndex(targetMapping, candidates, id, {
          partitionId: row[`${relationship.from}pid`] ?? bound?.partitionid,
        })
      ] ?? pendingParent?.(targetMapping, id, relationship.from);
    if (!target && isElastic(targetMapping) && row[`${relationship.from}pid`] == null && bound?.partitionid == null)
      return;
    if (!target && uncheckedLookup(mapping.logicalName, relationship.from, targetMapping.logicalName)) return;
    if (!target) throw new DataError('Lookup target does not exist', 400, 'InvalidLookup');
    if (lookupReference) {
      this.assertAssociationPermissions(mapping, previous, targetMapping, target, identity, { sourceOnly: true });
      links.push({ targetMapping, target, emptied: false });
      return;
    }
    // A configured form's server-owned current-contact stamp is not an
    // explicit visitor lookup. Target existence, other fields and plugin
    // changes still follow the same validation path.
    if (!(
      nativeContactAssociation &&
      String(relationship.from).toLowerCase() === nativeContactAssociation?.column &&
      targetMapping.logicalName === 'contact' &&
      String(id).toLowerCase() === nativeContactAssociation.contactId
    )) {
      // An emptied lookup: the row was appended as it stood before the change. The organization does not check it.
      const emptied = field(row, relationship.from) == null;
      this.assertBindingTarget(mapping, emptied ? (previous ?? row) : row, targetMapping, target, identity);
      links.push({ targetMapping, target, emptied });
    }
  }
  /**
   * The rights that Dataverse asks of the visitor's mapped user for a link, after the portal has checked the table
   * permissions: with enhanced authorization the portal writes as that user. It is the other pair of rights than the
   * portal's (assertAssociationPermissions), so a link needs Append and Append To on both tables: a lookup Append To on the
   * named row and Append on the written table, a many-to-many link Append on the row of the request and Append To on the
   * other one, also when it is removed. Emptying a lookup asks nothing. Recorded 2026-12-25 through the portal's Web API with
   * each right taken away alone; the forms and server logic write as the same user. `rights`: [mapping, operation, row].
   */
  assertMappedUserLink(rights, identity) {
    if (!this.associationEnforced() || !this.enhancedAuthorization() || identity?.dataverse) return;
    if (!this.enforcesPermissions()) return;
    for (const [mapping, operation, row] of rights)
      this.portalAuthorization.assertPrivilege(identity, mapping, operation, row);
  }
  /**
   * What Dataverse asks of the visitor's mapped user for a create or an update, signed in or not: Read on the written table,
   * whatever the scope of its permission. An update that a Parent scope gives and that changes the lookup to the parent row
   * also needs Read on the row as it is now, so a visitor cannot empty that lookup, which takes the row away from them. A
   * delete asks neither. Recorded 2026-12-26, two runs each, through the portal's Web API with enhanced authorization, the
   * first also in a basic form; under standard authorization these writes are accepted. That another permission only reads the
   * changed row is not recorded: the visitor also needs Write on it, as it is now.
   */
  assertMappedUserReads(mapping, previous, row, identity) {
    if (!this.enhancedAuthorization() || identity?.dataverse || identity?.admin) return;
    if (!this.enforcesPermissions()) return;
    this.portalAuthorization.assertWriterReads(identity, mapping, { create: !previous });
    if (!previous || !this.associationEnforced() || !this.leavesParentRow(mapping, previous, row, identity)) return;
    if (!this.updatesThroughParent(mapping, previous, row, identity)) return;
    this.portalAuthorization.assertPrivilege(identity, mapping, 'read', row);
    this.assertAllowed(mapping.logicalName, 'update', row, identity);
  }
  /** Whether an update changes the lookup to the parent row of a Parent scope that gives the visitor the right to it. */
  leavesParentRow(mapping, previous, row, identity) {
    return this.rules(mapping.logicalName, 'update', identity).some(
      ({ scope, relationship }) =>
        scope === 'parent' &&
        relationship?.from &&
        !equal(scalar(field(row, relationship.from)), scalar(field(previous, relationship.from))),
    );
  }
  /** The same for a many-to-many link; not for a caller that asks for the portal's own checks only (option `portalChecks`). */
  assertMappedUserPair({ mapping, row, targetMapping, target, options, identity }) {
    if (options.portalChecks === true) return;
    const rights = [
      [mapping, 'append', row],
      [targetMapping, 'appendTo', target],
    ];
    this.assertMappedUserLink(rights, identity);
  }
  /**
   * Whether lookup bindings and associations check Append/Append To: the explicit `associationPermissions` setting, else
   * on whenever the table permissions come from a portal export, because the portal always checks them (and
   * buildPermissionModel reports an exported model as enforcing). `compatibility` keeps the read-or-AppendTo check.
   */
  associationEnforced() {
    const mode = this.state.settings?.associationPermissions;
    if (mode !== undefined) return mode === 'enforce';
    return (permissionRules(this) ?? []).some((rule) => rule.imported === true);
  }
  /**
   * Binding a lookup (create, update or $ref) or associating records checks the table permissions of both tables.
   * Without association enforcement, the binding still needs read or AppendTo access to the target.
   */
  assertBindingTarget(mapping, row, targetMapping, target, identity) {
    if (this.associationEnforced())
      return this.assertAssociationPermissions(mapping, row, targetMapping, target, identity);
    if (
      !this.allowed(targetMapping.logicalName, 'read', target, identity) &&
      !this.allowed(targetMapping.logicalName, 'appendTo', target, identity)
    )
      this.assertAllowed(targetMapping.logicalName, 'appendTo', target, identity, mapping.logicalName);
  }
  /**
   * Whether a PUT of the `$ref` of the lookup `relationship` leaves the row that it names unchecked, where a bind of the same
   * lookup is checked (option `lookupReference`). Recorded 2026-12-24 under standard authorization for a signed-in visitor
   * and a `row` in reach through a Parent permission of this lookup, directly below a Contact permission, with the two sets
   * of rights of UNCHECKED_MOVE_RIGHTS (two runs each), and with enhanced authorization ENHANCED_MOVE_RIGHTS, where Dataverse
   * checks the row (validateBindings). Other sets were not recorded.
   */
  setsReferenceUnchecked(mapping, row, relationship, identity) {
    if (!row || !identity?.contactId || !this.associationEnforced()) return false;
    return (this.enhancedAuthorization() ? ENHANCED_MOVE_RIGHTS : UNCHECKED_MOVE_RIGHTS).some(
      ([parentRights, childRights]) => {
        const parents = this.rules(relationship.entity, 'append', identity).filter(
          (rule) => rule.scope === 'contact' && exactRights(rule, parentRights),
        );
        return this.rules(mapping.logicalName, 'update', identity).some(
          (rule) =>
            rule.scope === 'parent' &&
            exactRights(rule, childRights) &&
            equal(rule.relationship?.from, relationship.from) &&
            parents.some(({ id }) => equal(id, rule.parentPermissionId)) &&
            this.allowed(mapping.logicalName, 'update', row, identity, new Set(), rule.id),
        );
      },
    );
  }
  /**
   * Power Pages table permissions define Append as attaching another record to the specified record and Append To as
   * appending the specified record to another record (Learn, mspp_entitypermission). An association therefore needs
   * Append To on the table of the request (the row that holds the lookup, or the URL row of a $ref) and Append on the
   * related table; read on the related row isn't required. Native, captured 2026-11-23 through the portal /_api for a
   * lookup bind on create and update, single- and collection-valued $ref and a many-to-many $ref: either missing grant
   * is 403 90040106 "...associate or disassociate table <related> to <request table>".
   */
  assertAssociationPermissions(mapping, row, targetMapping, target, identity, { sourceOnly = false } = {}) {
    for (const [logical, operation, record, related] of [
      [mapping.logicalName, 'appendTo', row, targetMapping.logicalName],
      ...(sourceOnly ? [] : [[targetMapping.logicalName, 'append', target, mapping.logicalName]]),
    ]) {
      const check = () => {
        try {
          this.assertAllowed(logical, operation, record, identity, related);
        } catch (error) {
          if (error?.code === 'PermissionDenied')
            error.details = {
              ...error.details,
              association: { table: targetMapping.logicalName, to: mapping.logicalName },
            };
          throw error;
        }
      };
      // A Create whose row scope waits for its synchronous PostOperation step (createSteps) checks its own row's grant
      // then too; the related record's grant does not depend on the new row and is checked here.
      if (record === this.deferredRowBindingChecks?.row) this.deferredRowBindingChecks.checks.push(check);
      else check();
    }
  }
  /**
   * The scope check of an updated row. A Parent scope is checked on the row before the change only (recorded 2026-12-24, two
   * runs: a visitor may empty the lookup of an own row and loses it); the association rights guard a new parent row.
   */
  assertUpdatedRow(mapping, previous, row, identity) {
    if (this.associationEnforced() && this.updatesThroughParent(mapping, previous, row, identity)) return;
    this.assertAllowed(mapping.logicalName, 'update', row, identity);
  }
  updatesThroughParent(mapping, previous, row, identity) {
    const memo = this.permissionMemo();
    const lookups = new Set(
      Object.values(this.relationshipsFor(mapping, identity)).flatMap(({ many, from }) =>
        many === true ? [] : [from],
      ),
    );
    // Only a lookup that the table's relationships know has its association checked (validateBindings).
    const guarded = (column) =>
      lookups.has(column) ||
      field(row, column) == null ||
      equal(scalar(field(row, column)), scalar(field(previous, column)));
    return this.rules(mapping.logicalName, 'update', identity).some(
      ({ id, scope, relationship }) =>
        scope === 'parent' &&
        guarded(relationship?.from) &&
        this.allowed(mapping.logicalName, 'update', previous, identity, new Set(), id, memo),
    );
  }
  /**
   * What Dataverse asks for a list of notes, also as fetchXml, with enhanced authorization: Read on the parent table of the
   * note in the mapped user's security role, although a single note and the rows of another child table do without it. Below
   * a Global permission it asks nothing, nor beside a Global permission on notes. Recorded 2026-12-26, two runs, below a
   * Contact and a Global permission; every other scope is refused as the Contact one. A Liquid page lists them (recorded).
   */
  assertNotesListed(logical, identity = {}) {
    if (logical !== 'annotation' || !this.enhancedAuthorization()) return;
    if (identity.admin || this.state.settings?.permissionMode === 'permissive') return;
    if (this.rules('annotation', 'read', identity).some(opensEveryRow)) return;
    for (const { parent } of this.portalPermissionSteps(identity, [['annotation', 'read']])) {
      if (!parent) continue;
      const [table, right, permissionId] = parent;
      const permission = this.rules(table, right, identity).find(({ id }) => equal(id, permissionId));
      if (permission && !opensEveryRow(permission))
        this.portalAuthorization.assertPrivilege(identity, this.resolveMapping(table), 'read');
    }
  }
  /**
   * The refusal of a new row whose lookup names a parent row that a Parent scope does not reach: the portal refuses the
   * association, not the create (recorded 2026-12-24, two runs). Null when the association is allowed.
   */
  parentAssociationDenial(mapping, row, identity) {
    if (!this.associationEnforced()) return null;
    for (const rule of this.createRules(mapping, row, identity)) {
      const { scope, relationship } = rule;
      if (this.webApiCreatedRows.has(row) && recordedUnboundCreate(rule, identity)) {
        // Recorded with these creates: another contact or account than the visitor's is refused as an association.
        const link = { entity: scope, from: permissionGrantColumn(rule, mapping.idColumn) };
        const refused = this.associationDenial(mapping, row, link, identity);
        if (refused) return refused;
      }
      if (scope !== 'parent' || relationship?.intersect || !relationship?.from) continue;
      if (!this.parentOpensCreate(rule, identity)) continue;
      const denial = this.associationDenial(mapping, row, relationship, identity);
      if (denial) return denial;
    }
    return null;
  }
  /**
   * Whether the parent permission of `rule` lets a create reach the check of its lookup. Without Read that was recorded with
   * enhanced authorization only (2026-12-26, two runs): elsewhere such a create keeps its own refusal.
   */
  parentOpensCreate(rule, identity) {
    const right = this.enhancedAuthorization()
      ? parentRight('create', rule, { direct: true, signedIn: !isAnonymous(identity) })
      : 'read';
    return this.rules(rule.relationship.entity, right, identity).some(({ id }) => equal(id, rule.parentPermissionId));
  }
  /** The refusal of the association of `row` with the row that its lookup names now, or null. */
  associationDenial(mapping, row, relationship, identity) {
    const value = field(row, relationship.from),
      targetMapping = this.resolveMapping(relationship.entity);
    if (value == null || !lookupMatchesTable(row, relationship.from, targetMapping.logicalName)) return null;
    const target = this.findByKey(targetMapping, scalar(value), { readOnly: true });
    if (!target) return null;
    try {
      this.assertAssociationPermissions(mapping, row, targetMapping, target, identity);
      return null;
    } catch (error) {
      if (error?.code !== 'PermissionDenied') throw error;
      return error;
    }
  }
  /** Dataverse row version for @odata.etag and If-Match checks. */
  etag(row) {
    if (row?.versionnumber != null) return `W/"${scalar(row.versionnumber)}"`;
    // Rows without a stored version (an organization gives its seeded rows one: dataverse-changes.mjs) get a content-derived version that changes
    // whenever the row changes (Dataverse increments versionnumber instead).
    // The content holds columns the caller may not read: the key keeps a guess
    // of their values from being checked outside this process.
    const digest = createHmac('sha256', ROW_VERSION_KEY)
      .update(JSON.stringify(row ?? {}))
      .digest('hex');
    return `W/"${Number.parseInt(digest.slice(0, 13), 16)}"`;
  }
  /**
   * Alternate keys (mapping.alternateKeys: [{ name, attributes }]) are unique
   * indexes in Dataverse. Keys with an empty column are not compared here.
   */
  assertAlternateKeys(mapping, row, rows, ownIndex) {
    const keys = activeAlternateKeys(mapping);
    if (!keys.length) return;
    const collation = this.querySettings().collation;
    for (const key of keys) {
      const attributes = alternateKeyAttributes(key);
      if (!attributes.length) continue;
      const values = alternateKeyValues(row, attributes);
      if (values.some((value) => value == null || value === '')) continue;
      // Within one transaction the key-tuple index makes bulk creates and key upserts O(1) per row.
      const kinds = alternateKeyKinds(mapping, attributes);
      const name = `ak\u0000${JSON.stringify([collation, attributes, kinds])}`,
        keyOf = alternateKeyOf(attributes, collation, kinds),
        wanted = keyOf(row);
      const index = this.rowKeyIndex(rows, name, keyOf, { scoped: true });
      const candidates = index?.get(wanted);
      if (candidates?.every((position) => rows[position] !== undefined && keyOf(rows[position]) === wanted)) {
        const clash = candidates.some(
          (position) => position !== ownIndex && !equal(rows[position][mapping.idColumn], row[mapping.idColumn]),
        );
        if (clash) throw duplicateAlternateKey(key, attributes, values);
        continue;
      }
      if (index) this.dropRowKeyIndex(rows, name);
      countWork(this, 'rowsVisited', rows.length);
      const clash = rows.some(
        (other, index) =>
          index !== ownIndex && !equal(other[mapping.idColumn], row[mapping.idColumn]) && keyOf(other) === wanted,
      );
      if (clash) throw duplicateAlternateKey(key, attributes, values);
    }
  }
  /** If-Match / If-None-Match semantics of Dataverse PATCH, PUT and DELETE. */
  assertPrecondition(mapping, row, { ifMatch, ifNoneMatch } = {}) {
    if (ifNoneMatch != null && String(ifNoneMatch).trim() === '*' && row)
      throw new DataError('A record with matching key values already exists.', 412, 'PreconditionFailed', {
        innerCode: '0x80040237',
      });
    if (ifMatch == null || !row) return;
    const wanted = new Set(
      String(ifMatch)
        .split(',')
        .map((tag) => tag.trim()),
    );
    if (wanted.has('*')) return;
    if (wanted.has(this.etag(row))) return;
    // A change that is not published has a version of its own, which the answer of its write names.
    const changed = unpublishedRow(this, mapping.logicalName);
    if (!changed || !wanted.has(this.etag(changed(row))))
      throw new DataError(
        "The version of the existing record doesn't match the RowVersion property provided.",
        412,
        'PreconditionFailed',
        { innerCode: '0x80060882' },
      );
  }
  /** All field definitions for a table (explicit mapping plus caller metadata). `readOnly`: as for resolveMapping. */
  fieldDefinitions(logical, metadata, options) {
    let mapping;
    try {
      mapping = this.resolveMapping(logical, options);
    } catch {
      mapping = null;
    }
    const external = typeof metadata === 'function' ? metadata(mapping?.logicalName ?? logical) : null;
    return {
      ...(mapping?.idColumn ? { [mapping.idColumn]: { dataverseType: 'primarykey' } } : {}),
      ...(mapping?.nameColumn && mapping.nameColumn !== mapping.idColumn
        ? { [mapping.nameColumn]: { dataverseType: 'nvarchar' } }
        : {}),
      ...mapping?.fieldMetadata,
      ...mapping?.fields,
      ...external,
    };
  }
  /** Autonumber columns follow AutoNumberFormat with a transactional counter (seed 1000). */
  applyAutoNumbers(mapping, row, options = {}) {
    for (const [name, definition] of Object.entries(this.fieldDefinitions(mapping.logicalName, options.metadata))) {
      const format = definition?.autoNumberFormat;
      if (!format || (row[name] != null && row[name] !== '')) continue;
      const counters = (this.state.settings.autoNumberSequences ??= {});
      const key = `${mapping.logicalName}.${name}`,
        taken = this.#callbackWrites?.numbers;
      const value = Math.max(
        Number(counters[key] ?? this.state.settings.autoNumberSeeds?.[key] ?? definition.autoNumberSeed ?? 1000),
        taken?.get(key) ?? -Infinity,
      );
      if (!Number.isSafeInteger(value)) throw new DataError('Autonumber sequence is invalid', 400, 'InvalidAutoNumber');
      counters[key] = value + 1;
      taken?.set(key, value + 1);
      let random = 0;
      row[name] = format
        .replace(/\{SEQNUM:(\d+)\}/g, (_all, width) => String(value).padStart(Number(width), '0'))
        .replace(/\{RANDSTRING:(\d+)\}/g, (_all, width) =>
          randomSegment(`${key}\u0000${value}\u0000${random++}`, Number(width)),
        )
        .replace(/\{DATETIMEUTC:([^}]+)\}/g, (_all, pattern) => formatDotNetDate(this.clock.now(), pattern, 0));
    }
  }
  /**
   * Typed Web API payload validation from field metadata: Dataverse rejects
   * wrong JSON types, stores empty text as null, enforces text MaxLength,
   * rounds decimals to their precision and stores UTC instants.
   * `held` is the stored row of an update, which names the currency when `row` does not.
   */
  coerceRecord(mapping, row, options = {}, held = null) {
    // The service converts an instant it did not recognize to the smallest one, and refuses that after every other value.
    let belowMinimum;
    for (const [key, value] of Object.entries(row)) {
      if (key.includes('@') || value == null) continue;
      const definition = this.fieldDefinition(mapping.logicalName, key, options.metadata);
      if (!definition) {
        if (isExactNumeric(value))
          throw new DataError(
            'Exact numeric storage requires imported numeric column metadata for ' + mapping.logicalName + '.' + key,
            501,
            'NumericMetadataRequired',
          );
        continue;
      }
      try {
        row[key] = coerceValue(mapping.logicalName, key, value, this.writtenDefinition(definition, row, held), {
          ...options,
          numericLexeme: options.odataNumberLexemes?.[key],
        });
      } catch (error) {
        if (!options.dataverseHttpReader || !error.details?.dateTimeBelowMinimum) throw error;
        belowMinimum ??= error;
      }
    }
    if (belowMinimum) throw belowMinimum;
    return row;
  }
  /** The definition a written value is converted by: the options of a choice, the decimals of a money column. */
  writtenDefinition(definition, row, held) {
    definition = withColumnLimits(definition);
    if (fieldKind(definition) !== 'money') return this.choiceDefinition(definition);
    // Rounded once, to the digits of the PrecisionSource: 2 has those of the row's currency (recorded 2026-12-24, two runs).
    const currency = () =>
      currencyRow(this, row.transactioncurrencyid ?? held?.transactioncurrencyid) ?? organizationCurrency(this);
    return { ...definition, precision: moneyDigits(this, definition, currency) };
  }
  /** A choice column the metadata API created keeps its options in its column facts or in a global choice. */
  choiceDefinition(definition) {
    const custom = definition.columnMetadata?.isManaged === false && definition.columnMetadata.isCustomizable === true;
    if (!['choice', 'multichoice'].includes(fieldKind(definition)) || (definition.options && !custom))
      return definition;
    const options = columnOptions(this, definition);
    return options ? { ...definition, options } : definition;
  }
  /** Separate deep-insert payloads and collection binds from scalar columns. */
  splitDeepInsert(mapping, data, identity = {}) {
    const input = {},
      nested = [],
      collectionBinds = [],
      relationships = this.relationshipsFor(mapping, identity);
    for (const [key, value] of Object.entries(data ?? {})) {
      if (key.endsWith('@odata.bind')) {
        const navigation = key.slice(0, -11),
          rel = relationships[navigation];
        if (Array.isArray(value)) {
          if (!rel || rel.many === false)
            throw new DataError(
              `Collection binding ${key} requires a collection-valued navigation property`,
              400,
              'InvalidLookup',
            );
          collectionBinds.push({ navigation, rel, refs: value });
          continue;
        }
        input[key] = value;
        continue;
      }
      const rel = relationships[key];
      assertRelatedRecords(mapping, key, rel, value);
      if (rel && value && typeof value === 'object' && !(own(value, 'id') && own(value, 'logical_name'))) {
        nested.push({ navigation: key, rel, value });
        continue;
      }
      input[key] = value;
    }
    return { input, nested, collectionBinds };
  }
  createRecord(entity, data, identity = {}, options = {}) {
    return this.runRecordSteps(this.createSteps(entity, data, identity, options));
  }
  /** createRecord on the asynchronous pipeline (awaitRecordSteps): a promise of the created row. */
  createRecordAsync(entity, data, identity = {}, options = {}) {
    const steps = () => this.awaitRecordSteps(this.createSteps(entity, data, identity, options));
    // A row that a collection binds gets its lookup written, so another transaction can hold it.
    const collections = Object.keys(data ?? {}).filter(
      (name) => name.endsWith('@odata.bind') && Array.isArray(data[name]),
    );
    if (!collections.length || !transactionFrameOf(this)) return steps();
    const relationships = this.relationshipsFor(this.resolveMapping(entity), identity);
    const bound = collections.flatMap((name) => {
      const relationship = relationships[name.slice(0, -'@odata.bind'.length)];
      if (!relationship || relationship.many === false || relationship.intersect) return [];
      const ids = data[name].map((value) => parseEntityReference(value)?.id).filter(Boolean);
      return ids.map((id) => [relationship.entity, id]);
    });
    return this.claimRows(bound, { readsAgain: true }).then(steps);
  }
  *createSteps(entity, data, identity = {}, options = {}) {
    const inherited = this.pluginInTransaction;
    try {
      return yield* this.createStepsCore(entity, data, identity, options);
    } finally {
      this.pluginInTransaction = inherited;
    }
  }
  *createStepsCore(entity, data, identity = {}, options = {}) /* NOSONAR */ {
    const m = this.resolveMapping(entity);
    // Entity.Id, response capture and derived source columns belong to this
    // one message. Each deep-insert child has its own identity and Attributes.
    const childOptions = { ...options };
    delete childOptions.sdkCreateId;
    delete childOptions.sdkResponseToken;
    delete childOptions.derivedCreateColumns;
    delete childOptions.authorizeEffectiveWrite;
    delete childOptions.afterPreValidation;
    delete childOptions.authorizeStepLookups;
    delete childOptions.activityParties;
    delete childOptions.pendingParent;
    delete childOptions.bulkRow;
    delete childOptions.stepChoices;
    delete childOptions.emptyText;
    // Resolve against the submitted child before a collection insert adds its parent lookup to a copy.
    const optionsForChild = (child) => {
      const derived = options.derivedChildColumns?.(child);
      return derived ? { ...childOptions, derivedCreateColumns: derived } : childOptions;
    };
    const nativeContactAssociation = takeNativeFormContactAssociation(m.logicalName, identity);
    // The parties a portal service writes with an activity it creates (a portal comment's sender and recipient).
    const serviceParties = Array.isArray(options.activityParties) ? options.activityParties : [];
    this.assertWritable(m.logicalName, identity);
    const rows = (this.state.tables[m.logicalName] ??= []);
    const visitorParties = this.visitorParties(m, data, identity, options);
    if (visitorParties) {
      data = { ...data };
      delete data[partyCollection(m.logicalName)];
    }
    const { input, nested, collectionBinds } = this.splitDeepInsert(m, data, identity);
    let row = { ...this.normalizeRecord(m, input, identity, dataverseFields(options), options.pendingParent) };
    const blanks = blankTextColumns(this, m, row, options, 'create');
    if (options.coerce) this.coerceRecord(m, row, options);
    const pluginTarget = clone(row);
    const emptyText = (options.emptyText ?? []).filter((name) => pluginTarget[name] === null);
    for (const name of [...blanks, ...emptyText]) pluginTarget[name] = '';
    for (const [name, value] of Object.entries(options.derivedCreateColumns ?? {}))
      if (isDeepStrictEqual(pluginTarget[name], value)) delete pluginTarget[name];
    // A basic form's current-contact activity party travels in the create's Target as the party list column (hosted F2);
    // the column is never a stored value: its activityparty rows are written with the record below.
    if (nativeContactAssociation?.party) {
      pluginTarget[nativeContactAssociation.column] = nativeFormPartyTarget(nativeContactAssociation);
      this.partyTargetColumns ??= new WeakMap();
      this.partyTargetColumns.set(row, [nativeContactAssociation.column]);
    }
    if (serviceParties.length) {
      const columns = [...new Set(serviceParties.map((party) => party.column))];
      for (const column of columns)
        pluginTarget[column] = serviceParties
          .filter((party) => party.column === column)
          .map((party) => ({ partyid: clone(party.partyid) }));
      const targets = (this.partyTargetColumns ??= new WeakMap());
      targets.set(row, [...(targets.get(row) ?? []), ...columns]);
    }
    // Caller-owned audit and ownership columns (Dataverse layer); merged after coercion, only when passed.
    const systemColumns = this.systemColumnsFor(options.systemColumns, m, input);
    if (systemColumns) Object.assign(row, systemColumns);
    if (row[m.idColumn] != null) {
      const value = row[m.idColumn];
      // Worded as the conversion of a column value (coerceRecord), which the Web API paths run before this.
      const refuse = () =>
        new DataError(
          `Cannot convert the literal '${String(value)}' to the expected type 'Edm.Guid'.`,
          400,
          'InvalidValue',
          {
            innerCode: '0x80048d19',
          },
        );
      row[m.idColumn] = this.storedPrimaryKey(m, value, options.metadata, refuse);
      if (own(pluginTarget, m.idColumn)) pluginTarget[m.idColumn] = row[m.idColumn];
    }
    const suppliedPrimary = row[m.idColumn] != null,
      suppliedEmptyPrimary = !isElastic(m) && row[m.idColumn] === '00000000-0000-0000-0000-000000000000';
    if (
      options.sdkCreateId != null &&
      (typeof options.sdkCreateId !== 'string' || !GUID_PATTERN.test(options.sdkCreateId))
    )
      throw new DataError('Create requires a GUID Entity.Id.', 400, 'InvalidArgument', { innerCode: '0x80040203' });
    const seededId = options.sdkCreateId && options.sdkCreateId !== '00000000-0000-0000-0000-000000000000';
    if (seededId && suppliedPrimary && !suppliedEmptyPrimary && !equal(row[m.idColumn], options.sdkCreateId))
      throw new DataError('Entity Id must be the same as the value set in property bag', 400, 'InvalidArgument', {
        innerCode: '0x80040203',
      });
    for (const [key, value] of Object.entries(m.recordDefaults ?? {}))
      if (key !== 'statuscode' && !own(row, key)) {
        row[safeName(key)] = clone(value);
        // Two-option defaults reach the PreValidation Target, and so do a standard table's choice defaults; the state
        // follows from PreOperation (native mergeAccount account Create/10; probe Create/10: the two-option default).
        if (
          key !== 'statecode' &&
          (standardTableDef(m.logicalName) ||
            fieldKind(this.fieldDefinition(m.logicalName, key, options.metadata)) === 'boolean')
        )
          pluginTarget[key] = clone(value);
      }
    if (m.logicalName === 'annotation') markDocument(row, row, true);
    const changedAttributes = Object.keys(pluginTarget);
    if (!own(row, 'statuscode')) {
      const status = m.stateStatusDefaults?.[scalar(row.statecode)] ?? m.recordDefaults?.statuscode;
      if (status !== undefined) row.statuscode = clone(status);
    }
    if (options.coerce) this.assertStateStatus(m, row, options);
    // The portal writes as the site's application user: rows it creates carry that user as createdby
    // (observed.portalApplicationUser). Its id is not exported.
    const appUser = this.observed?.portalApplicationUser;
    if (appUser && !own(row, 'createdby'))
      row.createdby = { id: this.observed?.portalApplicationUserId ?? null, logical_name: 'systemuser', name: appUser };
    if (seededId) row[m.idColumn] = options.sdkCreateId;
    row[m.idColumn] ??= this.ids.uuid();
    // A caller's empty primary Attribute remains visible to PreValidation,
    // while the operation and Target Entity.Id already have an allocated GUID.
    if (suppliedEmptyPrimary && !seededId) row[m.idColumn] = this.ids.uuid();
    this.traceRecord(m.logicalName, row[m.idColumn]);
    if (isElastic(m)) assertElasticRecord(row);
    const assertUniqueIdentity = () => {
      if (
        isElastic(m)
          ? this.rowIndex(m, rows, row[m.idColumn], { partitionId: row.partitionid, scoped: true }) >= 0
          : // A row the platform adds names its own new id (generatedIdentity): the kept index answers without a rebuild.
            this.rowPositions(m, rows, row[m.idColumn], { scoped: !options.generatedIdentity }).length > 0
      )
        throw new DataError('A record with matching key values already exists.', 412, 'DuplicateRecord', {
          innerCode: '0x80040237',
        });
    };
    // A duplicate primary key is refused after PreValidation and PreOperation, at the main operation (recorded native
    // privilege: Create 10 and 20 run, then 412 0x80040237); assertUniqueIdentity runs again before the row is stored.
    const throughParent = this.createsThroughParent(options);
    if (options.webApiCreate === true) this.webApiCreatedRows.add(row);
    if (!throughParent) this.assertCreateOffered(m, row, identity);
    row.createdon ??= this.recordStamp();
    row.modifiedon ??= row.createdon;
    const derivedTargetColumns = new Set(
      [
        ...Object.keys(systemColumns ?? {}),
        ...Object.keys(options.derivedCreateColumns ?? {}),
        'createdon',
        'modifiedon',
      ].filter((name) => !own(pluginTarget, name)),
    );
    this.applyAutoNumbers(m, row, options);
    // The table-level Create gate above precedes all handlers. Row scope is
    // checked after trusted declarative effects establish any membership links.
    // Top-level stage10 SDK requests commit independently; stages20/40 and
    // nested stage10 requests participate in their caller transaction.
    // Preserve the request's original rollback boundary for portal row-scope denials.
    // SDK PreValidation writes otherwise advance that boundary independently.
    let deniedCreateBoundary;
    if (
      !identity.admin &&
      this.state.settings.permissionMode !== 'permissive' &&
      this.pluginPipeline &&
      this.pluginPipelineActive({ entity: m.logicalName, operation: 'create' }) &&
      this.pluginPipelineRequiresCheckpoint({
        entity: m.logicalName,
        operation: 'create',
        stage: 10,
        changedAttributes,
      })
    ) {
      this.promoteRowTransaction();
      this.ensureReadSnapshot();
      if (this.pluginRollbackBoundary) deniedCreateBoundary = { ...this.pluginRollbackBoundary };
    }
    const originalTarget = clone(pluginTarget);
    yield [m, 'create', 10, pluginTarget, row, null, identity, changedAttributes, options];
    options.afterPreValidation?.(m.logicalName, 'create', pluginTarget, null);
    this.authorizeAddedLookups(m, pluginTarget, originalTarget, options);
    this.orderChoices(m, options, pluginTarget, row);
    // Dataverse turns the empty text of a form into null before PreOperation (recorded 2027-01-01, two runs).
    for (const name of emptyText) if (pluginTarget[name] === '') pluginTarget[name] = null;
    // Showing authored inputs before platform stamps must not change their
    // established stored values when no observer edits that input column.
    for (const [name, value] of Object.entries(systemColumns ?? {}))
      if (
        own(originalTarget, name) &&
        !isDeepStrictEqual(originalTarget[name], value) &&
        isDeepStrictEqual(pluginTarget[name], originalTarget[name])
      ) {
        pluginTarget[name] = clone(value);
        row[name] = clone(value);
      }
    if (suppliedEmptyPrimary && pluginTarget[m.idColumn] === '00000000-0000-0000-0000-000000000000')
      throw new DataError('Expected non-empty Guid.', 400, 'InvalidArgument', { innerCode: '0x80040203' });
    // Dataverse allocates Entity.Id before PreValidation, then materializes the
    // generated primary-key Attribute for PreOperation and PostOperation.
    // Repeated native qualification: a pre10 Entity.Id change supplies the key
    // only when the caller did not supply a primary-key Attribute. Otherwise
    // the supplied Attribute restores Entity.Id at the stage20 transition.
    // An empty pre10 Id requests a fresh allocation, not the original GUID.
    const phaseFrame = this.pluginFrames?.get(row),
      phaseTarget = phaseFrame?.inputParameters?.values?.Target;
    if (!isElastic(m) && phaseTarget?.$type === 'Entity') {
      if (!suppliedPrimary) {
        if (!GUID_PATTERN.test(phaseTarget.id ?? ''))
          throw new DataError('Create requires a GUID target identity after PreValidation.', 400, 'LocalPluginInvalid');
        row[m.idColumn] = phaseTarget.id === '00000000-0000-0000-0000-000000000000' ? this.ids.uuid() : phaseTarget.id;
      }
      phaseTarget.id = row[m.idColumn];
    }
    pluginTarget[m.idColumn] ??= row[m.idColumn];
    for (const name of derivedTargetColumns)
      if (!own(pluginTarget, name) && own(row, name) && !notInTarget(name, row[name]))
        pluginTarget[name] = clone(row[name]);
    // Deep insert: single-valued navigation records are created first and bound.
    const parentBindChecks = [];
    for (const item of nested.filter((entry) => entry.rel.many === false)) {
      const target = this.resolveMapping(item.rel.entity);
      if (Array.isArray(item.value))
        throw new DataError(`Single-valued navigation ${item.navigation} requires an object`, 400, 'InvalidLookup');
      const link = options.resolveChildBinds?.(target, item.value, item.rel, m, row);
      if (link) parentBindChecks.push(link.verify);
      const childCreate = optionsForChild(item.value);
      const child = yield* this.createSteps(
        target.logicalName,
        item.value,
        identity,
        link ? { ...childCreate, pendingParent: link.pendingParent } : childCreate,
      );
      row[item.rel.from] = {
        id: child[target.idColumn],
        logical_name: target.logicalName,
        name: primaryNameValue(target, child) ?? '',
      };
    }
    yield [m, 'create', 20, pluginTarget, row, null, identity, changedAttributes, options];
    this.authorizeStepColumns(m, 'create', pluginTarget, null, options);
    this.orderChoices(m, options, row);
    emptyPermissionParent(m.logicalName, 'create', row, pluginTarget);
    options.mainOperation?.(m, 'create', row, null, pluginTarget, { identity, options });
    // The platform's customer address rows of an account or contact: their ids are on the row, never in a Create
    // Target (native mergeAccount). ponytail: the address rows are stored directly, without a pipeline of their own.
    const addresses = isElastic(m)
      ? []
      : customerAddressColumns(m.logicalName).filter(({ column }) => row[column] == null && !own(pluginTarget, column));
    for (const { column } of addresses) row[column] = this.ids.uuid();
    const effectColumns = this.effectColumnsOf(options, row);
    const effects = this.applyPlugins(m.logicalName, 'create', row, null, identity, { target: pluginTarget, options });
    stampActivityAttachment(
      m.logicalName,
      row,
      (ref) => this.activityOf(ref.id)?.row.subject,
      () => this.ids.uuid(),
    );
    stampActivityCreate(m.logicalName, row, platformActivity(m));
    storeNoteName(m.logicalName, row);
    assertAttachmentPolicy(this.state, m.logicalName, row);
    stampAttachmentSize(m.logicalName, row);
    assertUniqueIdentity();
    this.assertAlternateKeys(m, row, rows, -1);
    options.authorizeEffectiveWrite?.(m.logicalName, 'create', row, null);
    for (const verify of parentBindChecks) verify();
    this.insertCreatedRow(m.logicalName, rows, row);
    row = this.storedRow(rows, row);
    // The activity's parties belong to its create, as the platform writes them: no message of their own (hosted F2: the
    // create is the only Create the pipeline sees).
    if (nativeContactAssociation?.party) {
      const parties = this.resolveMapping('activityparty');
      const table = (this.state.tables[parties.logicalName] ??= []);
      const party = {
        entity: m.logicalName,
        contactId: nativeContactAssociation.contactId,
        participationtypemask: nativeContactAssociation.party.mask,
      };
      for (const input of nativeFormPartyRows(party, row[m.idColumn], row, nativeContactAssociation.party.mappings)) {
        const partyRow = {
          ...this.normalizeRecord(parties, input, PLATFORM_PARTY_WRITER),
          [parties.idColumn]: this.ids.uuid(),
        };
        // A party that names no existing record fails the activity create, as a bound lookup does.
        this.validateBindings(parties, input, partyRow, PLATFORM_PARTY_WRITER);
        this.insertCreatedRow(parties.logicalName, table, partyRow);
      }
    }
    if (serviceParties.length) this.insertServiceParties(m, row, serviceParties);
    if (addresses.length && this.state.mappings?.customeraddress) {
      const table = (this.state.tables.customeraddress ??= []);
      for (const { column, n } of addresses)
        this.insertCreatedRow('customeraddress', table, {
          customeraddressid: row[column],
          parentid: { id: row[m.idColumn], logical_name: m.logicalName },
          parentidtypecode: m.logicalName,
          objecttypecode: m.logicalName,
          addressnumber: n,
        });
    }
    this.applySecondary(effects, effectColumns);
    const assertCreateScope = () => {
      if (throughParent) return;
      try {
        this.assertAllowed(m.logicalName, 'create', row, identity);
      } catch (cause) {
        if (deniedCreateBoundary) Object.assign(this.pluginRollbackBoundary, deniedCreateBoundary);
        throw this.parentAssociationDenial(m, row, identity) ?? cause;
      }
    };
    // A row scope not yet met may depend on rows a synchronous PostOperation step of this Create writes in its
    // transaction (a Parent-scope grant through a membership child row): the check then follows stage 40, and its
    // denial rolls back those writes with the row. Without such a step the check stays here.
    const scopeAfterPostOperation =
      !isElastic(m) &&
      this.pluginPipeline &&
      !this.allowed(m.logicalName, 'create', row, identity) &&
      this.pluginPipelineActive({
        entity: m.logicalName,
        operation: 'create',
        bypassCustomPlugins: options.bypassCustomPlugins,
        bypassStepIds: options.bypassStepIds,
      }) &&
      this.pluginPipelineRequiresCheckpoint({
        entity: m.logicalName,
        operation: 'create',
        stage: 40,
        changedAttributes,
        bypassCustomPlugins: options.bypassCustomPlugins,
        bypassStepIds: options.bypassStepIds,
      });
    if (!scopeAfterPostOperation) assertCreateScope();
    // Normalization drops raw navigation names; retain them for relationship validation.
    const bindingInput = this.pluginBindingInput(m, input, pluginTarget, identity, { sentOnly: true });
    // Runtime audit/ownership stamps are not visitor-authored associations.
    // Keep explicit input and any plugin change subject to the normal checks.
    for (const [name, value] of Object.entries(systemColumns ?? {}))
      if (!own(input, name) && isDeepStrictEqual(bindingInput[name], value) && isDeepStrictEqual(row[name], value))
        delete bindingInput[name];
    // A lookup a platform step stamped (the default transaction currency) is no portal visitor's association either.
    if (!identity?.dataverse) for (const name of options.platformLookups ?? []) delete bindingInput[name];
    // The lookup a single-valued deep insert set is an association like a bound one.
    for (const { rel } of nested) if (rel.many === false) bindingInput[rel.from] = row[rel.from];
    const outerRowBindingChecks = this.deferredRowBindingChecks;
    const rowBindingChecks = scopeAfterPostOperation ? { row, checks: [] } : null;
    this.deferredRowBindingChecks = rowBindingChecks;
    const outerCreatedRow = this.bindingCreatedRow;
    this.bindingCreatedRow = row;
    try {
      this.validateBindings(m, bindingInput, row, identity, null, {
        nativeContactAssociation,
        pendingParent: options.pendingParent,
      });
    } finally {
      this.deferredRowBindingChecks = outerRowBindingChecks;
      this.bindingCreatedRow = outerCreatedRow;
    }
    if (visitorParties) this.insertVisitorParties(m, row, visitorParties, identity);
    // Deep insert/bind into collection-valued navigation properties.
    for (const item of nested.filter((entry) => entry.rel.many !== false)) {
      const target = this.resolveMapping(item.rel.entity);
      for (const value of Array.isArray(item.value) ? item.value : [item.value]) {
        options.resolveChildBinds?.(target, value, item.rel, m, row);
        if (item.rel.intersect) {
          const child = yield* this.createSteps(target.logicalName, value, identity, optionsForChild(value));
          this.changeAssociationRecord(
            m.logicalName,
            row[m.idColumn],
            item.navigation,
            child[target.idColumn],
            identity,
            true,
            childOptions,
          );
        } else
          yield* this.createSteps(
            target.logicalName,
            {
              ...withoutParentBind(this.relationshipsFor(target, identity), value, item.rel.to),
              [item.rel.to]: {
                id: scalar(row[item.rel.from]),
                logical_name: m.logicalName,
                name: primaryNameValue(m, row) ?? '',
              },
            },
            identity,
            optionsForChild(value),
          );
      }
    }
    for (const bind of collectionBinds)
      for (const value of bind.refs) {
        const reference = parseEntityReference(value);
        if (!reference)
          throw new DataError(`Invalid lookup binding ${bind.navigation}@odata.bind`, 400, 'InvalidLookup');
        const target = this.resolveMapping(reference.set);
        if (target.logicalName !== this.resolveMapping(bind.rel.entity).logicalName)
          throw new DataError(
            `Lookup binding target does not match navigation ${bind.navigation}`,
            400,
            'InvalidLookup',
          );
        this.changeAssociationRecord(
          m.logicalName,
          row[m.idColumn],
          bind.navigation,
          reference.id,
          identity,
          true,
          options,
        );
      }
    // A Web API activity create, one of a flow or a plug-in (platformParties), or an email created through the portal Web API
    // (recorded 2027-01-01, two runs), gets the platform's Owner and Regarding parties beside the caller's, and an email its
    // addresses
    // (live cov9-writes/1797673579065 writes.r9-task-create-regarding-contact.parties: Owner 9 and Regarding 8;
    // writes.r9-email-draft-with-activity-parties.expand: the three given parties and Owner). An email a platform process
    // writes has only its own parties (power-pages-invitation-processes, hosted F4).
    if (
      (options.dataverseHttpReader ||
        options.platformParties ||
        (options.webApiCreate === true && asksPartyRights(m.logicalName))) &&
      !nativeContactAssociation?.party &&
      !serviceParties.length &&
      platformActivity(m) &&
      this.state.mappings?.activityparty
    )
      this.insertServiceParties(m, row, []);
    stampActivityAddresses(this, m.logicalName, row, m.idColumn);
    // Native asynchronous Create snapshots include materialized defaults and
    // main-operation fields, as they stood before PostOperation ran (never the row version or empty on-behalf/team
    // lookups).
    for (const [name, value] of Object.entries(row))
      if (
        !notInTarget(name, value) &&
        !(pluginTarget[name] === '' && value === null) &&
        !addresses.some(({ column }) => column === name)
      )
        pluginTarget[name] = clone(value);
    const asyncSourceParent = committedPluginParent(this, m, 'create', pluginTarget, row, options),
      asyncTarget = clone(pluginTarget),
      beforePost = prePostOperationFrame(this.pluginFrames?.get(row)),
      operationMark = this.operationMark();
    // Values the main operation derived after PreOperation (exchangerate, <money>_base) belong to the Target the
    // asynchronous steps see (native crud: asynchronous Create Target carries them).
    const queuedTarget = beforePost.inputParameters?.values?.Target;
    if (queuedTarget?.$type === 'Entity') {
      const missing = Object.fromEntries(
        Object.entries(asyncTarget).filter(([name]) => !own(queuedTarget.attributes ?? {}, name)),
      );
      if (Object.keys(missing).length) {
        queuedTarget.attributes ??= {};
        Object.assign(
          queuedTarget.attributes,
          recordToSdkEntity(this, m.logicalName, missing, { allColumns: true, target: true }).attributes,
        );
      }
    }
    if (isElastic(m))
      this.commitElastic(m, row, options, () =>
        this.recordCommittedEvent(m.logicalName, 'create', row, Object.keys(pluginTarget), {
          target: pluginTarget,
          previous: null,
          identity,
          bypassCustomAsync: options.bypassCustomAsync === true,
          bypassStepIds: options.bypassStepIds,
          ...this.bulkRowEvent(options, { ...this.pluginFrames?.get(row), asyncSourceParent }),
        }),
      );
    yield [m, 'create', 40, pluginTarget, row, null, identity, changedAttributes, options];
    if (scopeAfterPostOperation) {
      assertCreateScope();
      try {
        for (const check of rowBindingChecks.checks) check();
      } catch (cause) {
        if (deniedCreateBoundary) Object.assign(this.pluginRollbackBoundary, deniedCreateBoundary);
        throw cause;
      }
    }
    if (!isElastic(m) && !options.deferCommittedEvent)
      this.recordCommittedEvent(m.logicalName, 'create', row, Object.keys(asyncTarget), {
        target: asyncTarget,
        previous: null,
        identity,
        operationMark,
        bypassCustomAsync: options.bypassCustomAsync === true,
        bypassStepIds: options.bypassStepIds,
        frame: queuedFrame(this.pluginFrames?.get(row), beforePost, asyncSourceParent),
      });
    return row;
  }
  async create(entity, data, identity = {}, options = {}) {
    return this.transact(() => this.createRecordAsync(entity, data, identity, options), { incremental: true });
  }
  updateRecord(entity, id, data, identity = {}, options = {}) {
    return this.runRecordSteps(this.updateSteps(entity, id, data, identity, options));
  }
  /** updateRecord on the asynchronous pipeline: a promise of the updated row. */
  updateRecordAsync(entity, id, data, identity = {}, options = {}) {
    return this.#writeClaimed(entity, id, this.updateSteps(entity, id, data, identity, options));
  }
  *updateSteps(entity, id, data, identity = {}, options = {}) {
    const inherited = this.pluginInTransaction;
    try {
      return yield* this.updateStepsCore(entity, id, data, identity, options);
    } finally {
      this.pluginInTransaction = inherited;
    }
  }
  *updateStepsCore(entity, id, data, identity = {}, options = {}) {
    const m = this.resolveMapping(entity);
    this.assertWritable(m.logicalName, identity);
    const rows = (this.state.tables[m.logicalName] ??= []);
    const index = this.rowIndex(m, rows, id, { ...options, partitionId: options.partitionId ?? data.partitionid });
    if (index < 0) throw new DataError('Record not found', 404, 'NotFound');
    this.traceRecord(m.logicalName, rows[index][m.idColumn]);
    this.assertPrecondition(m, rows[index], options);
    this.assertAllowed(m.logicalName, 'update', rows[index], identity);
    const relationships = this.relationshipsFor(m, identity);
    for (const [name, value] of Object.entries(data))
      if (own(relationships, name)) assertRelatedRecords(m, name, relationships[name], value, { update: true });
    const changes = this.normalizeRecord(m, data, identity, dataverseFields(options));
    if (isElastic(m) && own(changes, 'partitionid') && !samePartition(changes.partitionid, rows[index].partitionid))
      throw new DataError('The partitionid value of an elastic table row cannot be changed.', 400, 'InvalidRequest');
    const blanks = blankTextColumns(this, m, changes, options, 'update');
    // Only after update authorization. Other readers retain their conversion and validation errors.
    assertPortalUpdateStatus(this, m, rows[index], changes, options);
    if (options.coerce) this.coerceRecord(m, changes, options, rows[index]);
    if (isElastic(m)) assertElasticRecord(changes);
    const input = {
      ...rows[index],
      ...changes,
      [m.idColumn]: rows[index][m.idColumn],
    };
    const row = this.touchRow(rows[index], input, this.systemColumnsFor(options.systemColumns, m, input, rows[index]));
    if (m.logicalName === 'annotation') markDocument(row, data);
    stampDefaultStatus(m, row, data);
    stampActivityUpdate(row, changes, rows[index], m.logicalName, platformActivity(m));
    if (options.coerce) this.assertStateStatus(m, row, options);
    this.assertUpdatedRow(m, rows[index], row, identity);
    this.validateBindings(m, withoutPlatformLookups(data, options, identity), row, identity, rows[index], {
      lookupReference: options.lookupReference,
    });
    // The form's emptied texts (form-service.mjs keepChangedColumns) show as a blank text does.
    const emptied = (options.emptyText ?? []).filter((name) => changes[name] === null);
    for (const name of [...blanks, ...emptied]) changes[name] = '';
    // A file or image route changes columns of the row that its Target can leave out (dataverse-files.mjs updateFile).
    Object.assign(row, options.fileChange?.row);
    Object.assign(changes, options.fileChange?.target);
    for (const name of options.fileChange?.hidden ?? []) delete changes[name];
    return yield* this.commitUpdateSteps(m, rows, index, row, identity, changes, options, data);
  }
  /** The systemColumns option: a plain object, or a function (mapping, row, previous) => columns evaluated per row; `previous` is
   * the stored row that an update changes. */
  systemColumnsFor(option, mapping, row, previous) {
    return typeof option === 'function' ? option(mapping, row, previous) : option;
  }
  /** A row without a version (a store without an organization, or a portal write) gets none here while the store has no counter: see etag(). */
  touchRow(previous, row, systemColumns = null) {
    row.modifiedon = this.recordStamp();
    if (systemColumns) Object.assign(row, systemColumns);
    return this.updateRowVersion(previous, row, systemColumns);
  }
  updateRowVersion(previous, row, systemColumns) {
    // A caller that takes the row version itself (Dataverse's org-wide counter) keeps its value.
    if (systemColumns && 'versionnumber' in systemColumns) return row;
    if (this.state.rowVersion != null) {
      row.versionnumber = nextRowVersion(this, previous.versionnumber);
      return row;
    }
    // A store without an organization counter keeps its per-row increments and exact Int64 versions.
    if (isExactNumeric(previous.versionnumber)) {
      const version = sumNumeric([previous.versionnumber, 1], 'Int64');
      if (compareNumeric(version, '9223372036854775807') > 0)
        throw new DataError('Stored row version exceeds Int64.', 500, 'NumericVersionOverflow');
      row.versionnumber = version;
      return row;
    }
    const version = Number(scalar(previous.versionnumber));
    if (previous.versionnumber != null && Number.isSafeInteger(version)) row.versionnumber = version + 1;
    return row;
  }
  /** Commit an updated row: update plugins, unique alternate keys, secondary effects. */
  /* NOSONAR */ commitUpdate(mapping, rows, index, row, identity, target, options = {}, rawInput = {}) {
    // NOSONAR: preserve the public positional method signature
    return this.runRecordSteps(this.commitUpdateSteps(mapping, rows, index, row, identity, target, options, rawInput));
  }
  *commitUpdateSteps(mapping, rows, index, row, identity, target, options = {}, rawInput = {}) /* NOSONAR */ {
    const previous = clone(rows[index]);
    const authorizedWrite = target !== undefined;
    target ??= Object.fromEntries(
      Object.entries(row).filter(([key, value]) => !isDeepStrictEqual(value, previous[key])),
    );
    const changedAttributes = Object.keys(target);
    const stagedDefaults = Object.keys(row).filter(
      (key) => !own(target, key) && !isDeepStrictEqual(row[key], previous[key]),
    );
    // A named message's main-operation Update (plugin-platform-messages.mjs) has no PreValidation stage natively.
    if (!options.skipPreValidation)
      yield [mapping, 'update', 10, target, row, previous, identity, changedAttributes, options];
    options.afterPreValidation?.(mapping.logicalName, 'update', target, previous);
    this.orderChoices(mapping, options, target, row);
    // An owner change (a Web API ownerid bind, the Assign main operation) adds the new owner's business unit to the
    // Target after PreValidation; Assign's Target also names the owning user or team (native ownerAndState,
    // sdkMessages). The platform changes the owner on behalf of the caller: the saved row's modifiedonbehalfby is the
    // calling user, which Assign's Target shows and a Web API Update's stamped Target does not.
    const idOf = (value) => String(value?.id ?? value ?? '').toLowerCase(),
      // Only where the write maintains the owner columns (the Dataverse layer's system columns derive them from ownerid).
      ownerChanged =
        authorizedWrite &&
        own(target, 'ownerid') &&
        idOf(previous.ownerid) !== idOf(row.ownerid) &&
        idOf(row.owninguser ?? row.owningteam) === idOf(row.ownerid),
      onBehalf = ownerChanged && own(row, 'modifiedonbehalfby') && row.modifiedby != null;
    if (ownerChanged)
      for (const name of options.assignOwner
        ? ['owninguser', 'owningteam', 'owningbusinessunit']
        : ['owningbusinessunit'])
        if (row[name] != null && !own(target, name)) target[name] = clone(row[name]);
    // Native Assign's Target names the new owner: ownerid and owneridyominame carry the assignee's primary name.
    // A store that maps no table for the owner (a test store) leaves the reference unnamed.
    let assigneeName = null;
    if (ownerChanged && options.assignOwner) {
      let owner = null;
      try {
        owner = this.resolveMapping(row.ownerid.logical_name);
      } catch (error) {
        if (error.code !== 'UnknownEntity') throw error;
      }
      if (owner) {
        assigneeName = primaryNameValue(owner, this.findByKey(owner, row.ownerid.id, { readOnly: true })) ?? '';
        target.ownerid = { ...clone(row.ownerid), name: assigneeName };
      }
    }
    if (onBehalf && options.assignOwner) row.modifiedonbehalfby = clone(row.modifiedby);
    for (const name of UPDATE_TARGET_STAMPS)
      if (authorizedWrite && !own(target, name) && own(row, name)) target[name] = clone(row[name]);
    if (assigneeName !== null) target.owneridyominame = assigneeName;
    // A write of a date-time value also stamps the row's time zone rule version (native Update 20/40 and async).
    if (
      authorizedWrite &&
      !own(target, 'timezoneruleversionnumber') &&
      own(row, 'timezoneruleversionnumber') &&
      Object.keys(target).some(
        (name) =>
          !['createdon', 'modifiedon', 'overriddencreatedon'].includes(name) &&
          target[name] != null &&
          fieldKind(this.fieldDefinition(mapping.logicalName, name, options.metadata)) === 'datetime',
      )
    )
      target.timezoneruleversionnumber = clone(row.timezoneruleversionnumber);
    yield [mapping, 'update', 20, target, row, previous, identity, changedAttributes, options];
    // An emptied text stays an empty text in the Target; the row stores null, as it does on every other write.
    for (const name of options.emptyText ?? []) if (row[name] === '') row[name] = null;
    this.authorizeStepColumns(mapping, 'update', target, previous, options);
    this.orderChoices(mapping, options, row);
    // A nested SDK request may patch or delete this row, or shift its position.
    // The outer update owns its current Target and staged system/default values;
    // untouched saved fields belong to the latest row, not the pre-plugin copy.
    index = this.rowIndex(mapping, rows, row[mapping.idColumn], {
      ...options,
      partitionId: row.partitionid ?? options.partitionId,
    });
    if (index < 0) throw new DataError('Record not found', 404, 'NotFound');
    const latest = rows[index];
    // A row created through the collection of its parent has the rights of a child of it before the link is stored.
    const reached = options.createdLink ? { ...latest, ...options.createdLink } : latest;
    const checked = authorizedWrite && !this.writesThroughParent(options);
    if (checked) this.assertAllowed(mapping.logicalName, 'update', reached, identity);
    const merged = clone(latest);
    for (const key of new Set([...stagedDefaults, ...Object.keys(target)])) {
      if (own(row, key)) merged[key] = clone(row[key]);
      else delete merged[key];
    }
    for (const key of Object.keys(row)) delete row[key];
    Object.assign(row, merged);
    if (!isDeepStrictEqual(latest, previous))
      this.touchRow(latest, row, this.systemColumnsFor(options.systemColumns, mapping, row, latest));
    if (onBehalf) row.modifiedonbehalfby = clone(row.modifiedby);
    if (authorizedWrite && this.pluginPipeline) {
      if (checked) this.assertUpdatedRow(mapping, reached, row, identity);
      // Only the caller's bindings are authorized: platform stamps and lookups a plug-in sets
      // or changes in the Target are not visitor-authored associations.
      const bindingInput = this.pluginBindingInput(mapping, rawInput, target, identity, { sentOnly: true });
      const bindings = withoutPlatformLookups(bindingInput, options, identity);
      const { lookupReference } = options;
      this.validateBindings(mapping, bindings, row, identity, latest, { lookupReference });
    }
    emptyPermissionParent(mapping.logicalName, 'update', row, target);
    options.mainOperation?.(mapping, 'update', row, latest, target, { identity, options });
    // The derived currency columns the main operation wrote reach the stage-40 and asynchronous Targets of a written money
    // column (native currency and nullSemantics: Update/40 and async end with them; stages 10 and 20 do not).
    const moneyKeys = authorizedWrite
      ? Object.keys(target).filter(
          (name) =>
            !name.endsWith('_base') &&
            fieldKind(this.fieldDefinition(mapping.logicalName, name, options.metadata)) === 'money',
        )
      : [];
    const derivedTarget = {};
    for (const name of moneyKeys)
      if (!own(target, `${name}_base`) && (own(row, `${name}_base`) || own(previous, `${name}_base`)))
        derivedTarget[`${name}_base`] = clone(row[`${name}_base`] ?? null);
    if (
      moneyKeys.length &&
      own(row, 'exchangerate') &&
      !own(target, 'exchangerate') &&
      !isDeepStrictEqual(row.exchangerate, previous.exchangerate)
    )
      derivedTarget.exchangerate = clone(row.exchangerate);
    Object.assign(target, derivedTarget);
    const effectColumns = this.effectColumnsOf(options, row);
    const effects = this.applyPlugins(mapping.logicalName, 'update', row, rows[index], identity, { target, options });
    storeNoteName(mapping.logicalName, row, previous);
    // Declarative plugins mutate the row directly, independently of Target. Only changed columns reach the
    // attachment policy, so files already stored are not revalidated.
    const effectiveChanges = Object.fromEntries(
      Object.entries(row).filter(([key, value]) => !isDeepStrictEqual(value, previous[key])),
    );
    assertAttachmentPolicy(this.state, mapping.logicalName, row, { ...target, ...effectiveChanges });
    stampAttachmentSize(mapping.logicalName, row, effectiveChanges);
    this.assertAlternateKeys(mapping, row, rows, index);
    options.authorizeEffectiveWrite?.(mapping.logicalName, 'update', row, latest);
    this.writeRow(mapping.logicalName, rows, index, row);
    row = this.storedRow(rows, row, index);
    this.applySecondary(effects, effectColumns);
    if (
      (options.dataverseHttpReader || options.platformParties) &&
      platformActivity(mapping) &&
      this.state.mappings?.activityparty &&
      idOf(row.regardingobjectid) !== idOf(previous.regardingobjectid)
    )
      this.restateRegardingParty(mapping, row);
    // Natively an Update that sets statecode runs the SetStateDynamicEntity pipeline inside its main operation, one
    // level deeper (recorded Web API PATCH statecode); the SetState message's own Update does not.
    if (options.stateMessage !== false && own(rawInput, 'statecode') && this.pluginPipeline)
      yield (awaitIo) =>
        runStateMessage(
          this,
          mapping,
          row,
          identity,
          { ...options, previousRow: previous, awaitIo },
          { target, previous },
        );
    // The asynchronous copy adds platform modification stamps without changing
    // the synchronous partial Target or its qualified core-parent projection.
    const asyncTargetBaseline = Object.fromEntries(
      [mapping.idColumn, 'modifiedon', 'modifiedby', 'modifiedonbehalfby']
        .filter((name) => own(row, name))
        .map((name) => [name, clone(row[name])]),
    );
    const committedTarget = () => ({ ...asyncTargetBaseline, ...clone(target) });
    const asyncSourceParent = committedPluginParent(this, mapping, 'update', target, row, options),
      asyncTarget = committedTarget(),
      submitted = Object.keys(target),
      beforePost = prePostOperationFrame(this.pluginFrames?.get(row)),
      operationMark = this.operationMark();
    // The asynchronous steps read the Target the queued frame holds, so the derived values join it as Create's do.
    const queuedTarget = beforePost.inputParameters?.values?.Target;
    if (queuedTarget?.$type === 'Entity' && Object.keys(derivedTarget).length) {
      const missing = Object.fromEntries(
        Object.entries(derivedTarget).filter(([name]) => !own(queuedTarget.attributes ?? {}, name)),
      );
      if (Object.keys(missing).length) {
        queuedTarget.attributes ??= {};
        Object.assign(
          queuedTarget.attributes,
          recordToSdkEntity(this, mapping.logicalName, missing, { allColumns: true, target: true }).attributes,
        );
      }
    }
    if (isElastic(mapping))
      this.commitElastic(mapping, row, options, () =>
        this.recordCommittedEvent(mapping.logicalName, 'update', row, Object.keys(target), {
          target: committedTarget(),
          previous,
          identity,
          ...(options.omitConcurrencyBehavior ? { omitConcurrencyBehavior: true } : {}),
          bypassCustomAsync: options.bypassCustomAsync === true,
          bypassStepIds: options.bypassStepIds,
          ...this.bulkRowEvent(options, { ...this.pluginFrames?.get(row), asyncSourceParent }),
        }),
      );
    yield [mapping, 'update', 40, target, row, previous, identity, changedAttributes, options];
    if (!isElastic(mapping) && !options.deferCommittedEvent)
      this.recordCommittedEvent(mapping.logicalName, 'update', row, submitted, {
        target: asyncTarget,
        previous,
        identity,
        ...(options.omitConcurrencyBehavior ? { omitConcurrencyBehavior: true } : {}),
        operationMark,
        bypassCustomAsync: options.bypassCustomAsync === true,
        bypassStepIds: options.bypassStepIds,
        frame: queuedFrame(this.pluginFrames?.get(row), beforePost, asyncSourceParent),
      });
    return row;
  }
  /**
   * A coerced write's status reason must belong to its status (Dataverse
   * InvalidStateCodeStatusCode, 0x80048408) when the statuscode metadata says which
   * statecode each status reason belongs to.
   */
  assertStateStatus(mapping, row, options = {}) {
    if (row.statuscode == null) return;
    const definition = this.fieldDefinition(mapping.logicalName, 'statuscode', options.metadata);
    const statuses = (definition?.statuses ?? definition?.options ?? []).filter((option) => option?.state != null);
    if (!statuses.length) return;
    const status = statuses.find((option) => Number(option.value) === Number(scalar(row.statuscode)));
    const state = scalar(row.statecode);
    if (!status || (state != null && Number(status.state) !== Number(state)))
      throw new DataError(
        'State code is invalid or state code is valid but status code is invalid for a specified state code.',
        400,
        'InvalidStateCodeStatusCode',
        { innerCode: '0x80048408' },
      );
  }
  async update(entity, id, data, identity = {}, options = {}) {
    return this.transact(() => this.updateRecordAsync(entity, id, data, identity, options), { incremental: true });
  }
  /**
   * PATCH semantics: update an existing record, or create it with the
   * supplied key. If-Match prevents creation; If-None-Match: * prevents update.
   * The key is a primary key or the key text of findByKey. A create by another
   * key takes the key columns the data lacks from it and gets a new primary key.
   */
  async upsert(entity, id, data, identity = {}, options = {}) {
    return this.transact(() => this.upsertRecordAsync(entity, id, data, identity, options), { incremental: true });
  }
  upsertRecord(entity, id, data, identity = {}, options = {}) {
    return this.runRecordSteps(this.upsertSteps(entity, id, data, identity, options));
  }
  /** upsertRecord on the asynchronous pipeline: a promise of { created, row }. */
  upsertRecordAsync(entity, id, data, identity = {}, options = {}) {
    // The steps begin after a wait, so they decide between a create and an update on the rows of that moment.
    const steps = this.upsertSteps(entity, id, data, identity, options);
    return this.#writeClaimed(entity, () => this.upsertKey(this.resolveMapping(entity), id).id, steps);
  }
  *upsertSteps(entity, id, data, identity = {}, options = {}) {
    const m = this.resolveMapping(entity);
    if (isElastic(m)) return yield* this.elasticUpsertSteps(entity, id, data, identity, options);
    const key = this.upsertKey(m, id);
    const rows = this.state.tables[m.logicalName] ?? [];
    // A key text that found no row names no primary key.
    const absent = key.columns && key.id == null;
    const existing = absent
      ? undefined
      : rows[this.rowIndex(m, rows, key.id, { ...options, partitionId: options.partitionId ?? data.partitionid })];
    this.assertPrecondition(m, existing ?? null, options);
    if (existing || options.ifMatch != null)
      return {
        created: false,
        row: yield* this.updateSteps(entity, absent ? id : key.id, data, identity, options),
      };
    const values = absent
      ? { ...key.columns, ...data }
      : { ...data, [m.idColumn]: key.id == null ? key.id : this.upsertPrimaryKey(m, key.id, id, options.metadata) };
    return {
      created: true,
      row: yield* this.createSteps(entity, values, identity, options),
    };
  }
  /**
   * The row that an upsert addresses. A key text of another key than the primary one is answered by its columns and,
   * when a row holds them, by that row's primary key. findByKey refuses a key that is not declared.
   */
  upsertKey(mapping, id) {
    const parts = typeof id === 'string' ? parseKeySegment(id) : null;
    if (!parts) return { id };
    const primary =
      Object.hasOwn(parts, mapping.idColumn) &&
      Object.keys(parts).every((name) => name === mapping.idColumn || (name === 'partitionid' && isElastic(mapping)));
    if (primary) return { id: parts[mapping.idColumn], partitionid: parts.partitionid };
    const row = this.findByKey(mapping, id, { readOnly: true });
    return { id: row?.[mapping.idColumn], partitionid: row?.partitionid, columns: parts };
  }
  /** The primary key of a row that an upsert creates, refused as the Web API refuses such a key. */
  upsertPrimaryKey(mapping, value, key, metadata) {
    return this.storedPrimaryKey(
      mapping,
      value,
      metadata,
      () => new DataError(`The key ${key} is not a valid GUID.`, 400, 'InvalidQuery'),
    );
  }
  /**
   * A primary key that a caller names for a new row. A uniqueidentifier column stores a GUID, without braces; `refuse`
   * words the answer to any other value. A column of another type, or of none, keeps the value.
   */
  storedPrimaryKey(mapping, value, metadata, refuse) {
    if (typeof value === 'string' && GUID_PATTERN.test(value)) return value;
    if (fieldKind(this.fieldDefinition(mapping.logicalName, mapping.idColumn, metadata)) !== 'guid') return value;
    const bare = /^\{(.*)\}$/s.exec(String(value))?.[1];
    if (bare !== undefined && GUID_PATTERN.test(bare)) return bare;
    throw refuse();
  }
  /** Elastic Upsert replaces the payload and runs the steps of Upsert and UpsertMultiple, not those of Create or Update. */
  elasticUpsertRecord(entity, id, data, identity = {}, options = {}) {
    return this.runRecordSteps(this.elasticUpsertSteps(entity, id, data, identity, options));
  }
  /** elasticUpsertRecord on the asynchronous pipeline. */
  elasticUpsertRecordAsync(entity, id, data, identity = {}, options = {}) {
    return this.awaitRecordSteps(this.elasticUpsertSteps(entity, id, data, identity, options));
  }
  /** The place of the row that an elastic upsert replaces, -1 for a new one. */
  upsertIndex(mapping, rows, key, data, options) {
    if (key.columns && key.id == null) return -1;
    const partitionId = key.partitionid ?? options.partitionId ?? data.partitionid;
    return this.rowIndex(mapping, rows, key.id, { ...options, partitionId });
  }
  *elasticUpsertSteps(entity, id, data, identity = {}, options = {}) {
    const mapping = this.resolveMapping(entity);
    this.assertWritable(mapping.logicalName, identity);
    const rows = (this.state.tables[mapping.logicalName] ??= []);
    const key = this.upsertKey(mapping, id);
    const found = this.upsertIndex(mapping, rows, key, data, options);
    let previous = found < 0 ? null : rows[found];
    this.assertPrecondition(mapping, previous, options);
    if (!previous && options.ifMatch != null) throw new DataError('Record not found', 404, 'NotFound');
    // The upsert replaces the row, so it keeps the values of the key that names it, as the Web API upsert writes them.
    const values = { ...data, ...key.columns };
    this.assertAllowed(mapping.logicalName, previous ? 'update' : 'create', previous ?? values, identity);
    const row = this.normalizeRecord(mapping, values, identity, dataverseFields(options));
    const named = key.id ?? row[mapping.idColumn];
    row[mapping.idColumn] =
      previous?.[mapping.idColumn] ??
      (named == null ? this.ids.uuid() : this.upsertPrimaryKey(mapping, named, id ?? named, options.metadata));
    const partition = previous ? previous.partitionid : key.partitionid;
    row.partitionid ??= partition ?? options.partitionId ?? null;
    if ((previous || partition != null) && !samePartition(row.partitionid, partition))
      throw new DataError('The partitionid value of an elastic table row cannot be changed.', 400, 'InvalidRequest');
    if (options.coerce) this.coerceRecord(mapping, row, options);
    assertElasticRecord(row);
    row.modifiedon = this.recordStamp();
    row.createdon = previous?.createdon ?? row.modifiedon;
    if (previous?.createdby) row.createdby = clone(previous.createdby);
    keepOwner(row, previous);
    const systemColumns = this.systemColumnsFor(options.systemColumns, mapping, row);
    Object.assign(row, systemColumns);
    const target = clone(row),
      attributes = Object.keys(values);
    yield [mapping, 'upsert', 10, target, row, previous, identity, attributes, options];
    yield [mapping, 'upsert', 20, target, row, previous, identity, attributes, options];
    // Another row of the same UpsertMultiple may have written this one since.
    const index = this.rowIndex(mapping, rows, row[mapping.idColumn], { ...options, partitionId: row.partitionid });
    previous = index < 0 ? null : rows[index];
    this.authorizeStepColumns(mapping, previous ? 'update' : 'create', target, previous, options);
    this.validateBindings(mapping, data, row, identity, previous);
    this.assertAlternateKeys(mapping, row, rows, index);
    if (index < 0) this.insertCreatedRow(mapping.logicalName, rows, row);
    else {
      this.updateRowVersion(previous, row, systemColumns);
      this.writeRow(mapping.logicalName, rows, index, row);
    }
    this.commitElastic(mapping, row, options, () =>
      this.recordElasticUpsert(mapping, row, { target, previous, identity, attributes, options }),
    );
    yield [mapping, 'upsert', 40, target, row, previous, identity, attributes, options];
    return { created: previous === null, row };
  }
  /** The committed event of a row that elasticUpsertSteps wrote. */
  recordElasticUpsert(mapping, row, { target, previous, identity, attributes, options }) {
    this.recordCommittedEvent(mapping.logicalName, previous ? 'update' : 'create', row, attributes, {
      target,
      previous,
      identity,
      bypassCustomAsync: options.bypassCustomAsync === true,
      bypassStepIds: options.bypassStepIds,
      // Only the steps of this message run, not those of the create or the update that the row change is.
      pluginMessage: 'upsert',
      ...this.bulkRowEvent(options, {
        ...this.pluginFrames?.get(row),
        sessionToken: sessionToken(this, mapping.logicalName),
      }),
    });
  }
  async remove(entity, id, identity = {}, options = {}) {
    return this.transact(() => this.removeRecordAsync(entity, id, identity, options), { incremental: true });
  }
  /** Synchronous only inside a caller-owned transaction, including backend SDK RPC. */
  removeRecord(entity, id, identity = {}, options = {}) {
    return this.runRecordSteps(this.removeSteps(entity, id, identity, options));
  }
  /** removeRecord on the asynchronous pipeline: a promise of the deleted row. */
  removeRecordAsync(entity, id, identity = {}, options = {}) {
    return this.#writeClaimed(entity, id, this.removeSteps(entity, id, identity, options));
  }
  *removeSteps(entity, id, identity = {}, options = {}) {
    const inherited = this.pluginInTransaction;
    try {
      return yield* this.removeStepsCore(entity, id, identity, options);
    } finally {
      this.pluginInTransaction = inherited;
    }
  }
  *removeStepsCore(entity, id, identity = {}, options = {}) {
    const m = this.resolveMapping(entity);
    this.assertWritable(m.logicalName, identity);
    const rows = (this.state.tables[m.logicalName] ??= []);
    const index = this.rowIndex(m, rows, id, options);
    if (index < 0) throw new DataError('Record not found', 404, 'NotFound');
    this.traceRecord(m.logicalName, rows[index][m.idColumn]);
    this.assertPrecondition(m, rows[index], options);
    this.assertAllowed(m.logicalName, 'delete', rows[index], identity);
    // Dataverse deletes hand the deleted rows (children first, root last) to the recycle bin; portal deletes never collect them.
    if (identity?.dataverse && this.recycleDeleted) {
      const deleted = [];
      const result = yield* this.deleteRowSteps(m, rows[index], identity, new Set(), { ...options, deleted });
      this.recycleDeleted(deleted, identity);
      return result;
    }
    return yield* this.deleteRowSteps(m, rows[index], identity, new Set(), options);
  }
  /**
   * Delete a row with the delete behaviour of every one-to-many relationship that
   * references it (relationship.cascade.delete, the Solution's CascadeDelete):
   * "Cascade" deletes the referencing rows, whose own relationships apply in turn;
   * "RemoveLink" clears their lookup through the update pipeline; "Restrict" refuses
   * the delete while one exists (CannotDeleteDueToAssociation, 0x80040227, 405 as the
   * Dataverse Web API documents it); "NoCascade" leaves them. A relationship without
   * imported configuration uses RemoveLink, Dataverse's default for a referential
   * relationship, and is recorded in cascadeDiagnostics(). Intersect rows of
   * many-to-many relationships go with the row. Cascaded changes are the platform's
   * own, so table permissions aren't checked for them; delete and update plugins run.
   */
  deleteRow(mapping, row, identity, deleting, options = {}) {
    return this.runRecordSteps(this.deleteRowSteps(mapping, row, identity, deleting, options));
  }
  *deleteRowSteps(mapping, row, identity, deleting, options = {}) {
    const key = `${mapping.logicalName}\u0000${recordKey(mapping, row)}`;
    if (deleting.has(key)) return row;
    for (const guard of this.deleteGuards ?? []) {
      const result = guard({ entity: mapping.logicalName, row: clone(row), identity: clone(identity) });
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {});
        throw new DataError('Delete guards cannot return a promise.', 500, 'InvalidDeleteGuard');
      }
    }
    deleting.add(key);
    const target = { [mapping.idColumn]: row[mapping.idColumn] },
      attributes = Object.keys(target);
    yield [mapping, 'delete', 10, target, row, row, identity, attributes, options];
    yield [mapping, 'delete', 20, target, row, row, identity, attributes, options];
    // A nested SDK write can replace the saved root during PreValidation or
    // PreOperation. Authorize that current row before any cascade or main
    // effect, without replacing the captured row used by this message's images.
    if (options.authorizeEffectiveWrite?.preflight) {
      const currentRows = this.state.tables[mapping.logicalName] ?? [];
      const currentIndex = this.rowIndex(mapping, currentRows, recordKey(mapping, row));
      if (currentIndex < 0) throw new DataError('Record not found', 404, 'NotFound');
      options.authorizeEffectiveWrite.preflight(mapping.logicalName, 'delete', currentRows[currentIndex], null);
    }
    const effects = this.applyPlugins(mapping.logicalName, 'delete', clone(row), row, identity, {
      target,
      written: row,
      options,
    });
    yield* this.deleteReferencedRowSteps(mapping, row, identity, deleting, options);
    this.deleteIntersectRows(mapping, row, identity, deleting);
    const rows = this.state.tables[mapping.logicalName] ?? [];
    const index = this.rowIndex(mapping, rows, recordKey(mapping, row));
    if (options.authorizeEffectiveWrite && index < 0) throw new DataError('Record not found', 404, 'NotFound');
    if (index >= 0) {
      options.authorizeEffectiveWrite?.(mapping.logicalName, 'delete', rows[index], null);
      this.removeRow(mapping.logicalName, rows, index);
      options.deleted?.push({ logicalName: mapping.logicalName, row: clone(row) });
      this.rowDeleted?.(mapping.logicalName, row[mapping.idColumn]);
    }
    this.applySecondary(effects, options.effectColumns);
    if (isElastic(mapping)) {
      const event = () =>
        this.recordCommittedEvent(mapping.logicalName, 'delete', row, attributes, {
          target,
          previous: row,
          identity,
          bypassCustomAsync: options.bypassCustomAsync === true,
          bypassStepIds: options.bypassStepIds,
          ...(options.bulkRow ? this.bulkRowEvent(options, this.pluginFrames?.get(row)) : {}),
        });
      this.commitElastic(mapping, row, options, event, true);
    }
    const operationMark = this.operationMark();
    yield [mapping, 'delete', 40, target, row, row, identity, attributes, options];
    if (!isElastic(mapping))
      this.recordCommittedEvent(mapping.logicalName, 'delete', row, attributes, {
        target,
        previous: row,
        identity,
        operationMark,
        bypassCustomAsync: options.bypassCustomAsync === true,
        bypassStepIds: options.bypassStepIds,
      });
    return row;
  }
  *deleteReferencedRowSteps(mapping, row, identity, deleting, options) {
    for (const reference of this.referencesTo(mapping.logicalName, identity, deleting))
      yield* this.deleteChildrenForReference(mapping, row, reference, identity, deleting, options);
    // An activity is also a row of the activity view, whose relationships go with it: its parties are deleted through
    // activitypointer_activity_parties, the one that cascades (live cov10-writes/1797692952815
    // writes.r10-email-party-resolved-record.delete.parties: none left).
    if (platformActivity(mapping) && this.state.mappings?.[ACTIVITY_VIEW])
      for (const reference of this.referencesTo(ACTIVITY_VIEW, identity, deleting))
        yield* this.deleteChildrenForReference(mapping, row, reference, identity, deleting, options);
  }
  *deleteChildrenForReference(mapping, row, reference, identity, deleting, options) {
    const configured = cascadeAction(reference.cascade, 'delete');
    if (configured === 'NoCascade' || outlastsSolution(mapping, row, reference)) return;
    const target = scalar(field(row, reference.targetColumn ?? mapping.idColumn));
    if (target == null) return;
    const candidates = this.state.tables[reference.entity] ?? [];
    const children = this.referencingPositions(deleting, reference.entity, reference.column, target)
      .map((position) => candidates[position])
      .filter((child) => {
        const value = field(child, reference.column);
        if (value && typeof value === 'object' && value.logical_name && value.logical_name !== mapping.logicalName)
          return false;
        return !reference.polymorphic || Boolean(value?.logical_name);
      });
    if (!children.length) return;
    const behaviour = configured ?? 'RemoveLink';
    if (configured == null) this.noteCascadeDefault(mapping.logicalName, reference);
    if (behaviour === 'Restrict') throw this.restrictedDeleteError(mapping, row, reference, children[0]);
    if (behaviour !== 'Cascade' && behaviour !== 'RemoveLink') return;
    const childMapping = this.resolveMapping(reference.entity);
    for (const child of children)
      yield* this.deleteChildRowSteps(childMapping, child, reference, behaviour, identity, deleting, options);
  }
  // The refusal of a delete that a Restrict relationship holds, in the native text (hosted captures 2026-11-26, two runs:
  // 405 0x80040227 naming the deleted table and id, then the first restricting row and the relationship). Object type codes
  // come from the table's exported metadata, else the organization's metadata service (store.objectTypeCode, set by
  // dataverse-organization.mjs). A store without either answers the first sentence alone.
  restrictedDeleteError(mapping, row, reference, child) {
    const childMapping = this.resolveMapping(reference.entity);
    const code = (target) => target.dataverseMetadata?.ObjectTypeCode ?? this.objectTypeCode?.(target.logicalName);
    const id = (target, value) => String(scalar(field(value, target.idColumn)) ?? '').toLowerCase();
    const parent = code(mapping),
      restricting = code(childMapping);
    const details =
      parent == null || restricting == null
        ? ''
        : ` Deleting records from ${mapping.logicalName} (ObjectTypeCode: ${parent})\r\nfor Id(s) : ${id(mapping, row)}\r\n` +
          'Exception : Cascade Delete failed due to cascade restrict relation. Details below : \r\n' +
          `Restricting entity ${childMapping.logicalName} (ObjectTypeCode: ${restricting}) has Id: ${id(childMapping, child)}` +
          ` and is collected by Relationship with name: ${reference.schemaName ?? reference.column}.\r\n`;
    return new DataError(
      'The object you tried to delete is associated with another object and cannot be deleted.' + details,
      405,
      'CannotDeleteDueToAssociation',
      { innerCode: '0x80040227', table: reference.entity, relationship: reference.schemaName ?? null },
    );
  }
  *deleteChildRowSteps(childMapping, child, reference, behaviour, identity, deleting, options) {
    const rows = this.state.tables[reference.entity];
    const index = this.rowIndex(childMapping, rows, recordKey(childMapping, child));
    if (index < 0) return;
    if (behaviour === 'Cascade') {
      yield* this.deleteRowSteps(childMapping, rows[index], identity, deleting, {
        systemColumns: options.systemColumns,
        effectColumns: options.effectColumns,
        deleted: options.deleted,
      });
      return;
    }
    const input = { ...rows[index], [reference.column]: null };
    const next = this.touchRow(
      rows[index],
      input,
      this.systemColumnsFor(options.systemColumns, childMapping, input, rows[index]),
    );
    const { effectColumns } = options;
    yield* this.commitUpdateSteps(childMapping, rows, index, next, identity, undefined, { effectColumns });
  }
  deleteIntersectRows(mapping, row, identity, deleting) {
    const graph = this.relationshipGraph(deleting);
    graph.intersects ??= relationshipTables(this, identity).intersects;
    for (const [owner, rel] of graph.intersects) this.deleteIntersectEdges(mapping, row, owner, rel, deleting);
  }
  deleteIntersectEdges(mapping, row, owner, relationship, deleting) {
    if (!this.state.tables[relationship.intersect.entity]?.length) return;
    const sides = [];
    if (owner === mapping.logicalName) sides.push([relationship.intersect.from, scalar(field(row, relationship.from))]);
    if (relationship.entity === mapping.logicalName)
      sides.push([relationship.intersect.to, scalar(field(row, relationship.to))]);
    for (const [column, value] of sides) {
      if (value == null) continue;
      const { entity } = relationship.intersect;
      for (const index of this.referencingPositions(deleting, entity, column, value).toReversed())
        this.removeRow(entity, this.state.tables[entity], index);
    }
  }
  /**
   * Ascending positions of the rows of `table` whose `column` holds `value`, for one delete operation (`scope`, see
   * relationshipGraph). The first lookup of a column scans the table; a cascade that asks again for its next row is
   * answered by an index built then, so the operation reads the table at most twice.
   */
  referencingPositions(scope, table, column, value) {
    const rows = this.state.tables[table] ?? [],
      valueOf = (row) => scalar(field(row, column)),
      scan = () => {
        countWork(this, 'rowsVisited', rows.length);
        return rows.flatMap((row, index) => (equal(valueOf(row), value) ? [index] : []));
      };
    const graph = this.relationshipGraph(scope),
      name = `reference\u0000${column}`,
      lookup = `${table}\u0000${column}`;
    if (!graph.lookups.has(lookup)) {
      graph.lookups.add(lookup);
      // An index left by an earlier operation may miss rows edited in place since.
      this.dropRowKeyIndex(rows, name);
      return scan();
    }
    return this.indexedPositions(rows, name, {
      keyOf: (row) => {
        const held = row == null ? null : valueOf(row);
        return held == null ? null : comparable(held);
      },
      key: comparable(value),
      scan,
      scoped: true,
    });
  }
  /**
   * One-to-many relationships whose lookup references `logical`, from either side's
   * mapping (the child's single-valued lookup or the parent's collection), once per
   * referencing table and lookup column: { entity, column, targetColumn, cascade, schemaName }.
   */
  referencesTo(logical, identity = {}, scope) {
    const graph = scope ? this.relationshipGraph(scope) : null;
    if (graph?.references.has(logical)) return graph.references.get(logical);
    const references = this.referencesByTable(identity, logical).get(logical) ?? [];
    graph?.references.set(logical, references);
    return references;
  }
  /**
   * referencesTo of every table (or of `only`): Map logical -> references. The Map and its arrays are the caller's own (an
   * extension or a project's test may sort or extend what the store gave it). The references in them are the store's kept
   * ones (relationship-tables.mjs), read-only and shared with every caller; they are derived again once a relationship
   * differs. A reference only reads what it shares with its mapping (`cascade`).
   */
  referencesByTable(identity = {}, only) {
    const { references } = relationshipTables(this, identity);
    if (only !== undefined) return new Map(references.has(only) ? [[only, [...references.get(only)]]] : []);
    const own = new Map();
    for (const [logical, kept] of references) own.set(logical, [...kept]);
    return own;
  }
  /**
   * The relationship graph one delete operation walks: referencesTo per table and the
   * many-to-many intersect list, kept for the operation's `scope` (its cascade's
   * `deleting` set), so a cascade tree reads them as they were when it first asked.
   */
  relationshipGraph(scope) {
    this.relationshipGraphs ??= new WeakMap();
    let graph = this.relationshipGraphs.get(scope);
    if (!graph) {
      graph = { references: new Map(), intersects: null, lookups: new Set() };
      this.relationshipGraphs.set(scope, graph);
    }
    return graph;
  }
  noteCascadeDefault(logical, reference) {
    this.defaultedCascades ??= new Map();
    const key = `${reference.entity}\u0000${reference.column}\u0000${logical}`;
    if (!this.defaultedCascades.has(key))
      this.defaultedCascades.set(key, {
        code: 'CASCADE_DELETE_DEFAULTED',
        table: logical,
        referencing: reference.entity,
        column: reference.column,
        relationship: reference.schemaName ?? null,
        message: `No imported CascadeDelete for ${reference.entity}.${reference.column} -> ${logical}; RemoveLink, the Dataverse default for a referential relationship, was applied.`,
      });
  }
  /** Relationships whose delete behaviour defaulted to RemoveLink (no imported cascade). */
  cascadeDiagnostics() {
    return [...(this.defaultedCascades?.values() ?? [])];
  }
  async associate(entity, id, navigation, targetId, identity = {}, options = {}) {
    return this.changeAssociation(entity, id, navigation, targetId, identity, true, options);
  }
  async disassociate(entity, id, navigation, targetId, identity = {}, options = {}) {
    return this.changeAssociation(entity, id, navigation, targetId, identity, false, options);
  }
  async changeAssociation(entity, id, navigation, targetId, identity, associate, options = {}) {
    return this.transact(
      () => this.changeAssociationRecordAsync(entity, id, navigation, targetId, identity, associate, options),
      { incremental: true },
    );
  }
  changeAssociationRecord(entity, id, navigation, targetId, identity, associate, options = {}) {
    return this.runRecordSteps(
      this.changeAssociationSteps(entity, id, navigation, targetId, identity, associate, options),
    );
  }
  /** changeAssociationRecord on the asynchronous pipeline (awaitRecordSteps): the referencing row's update steps await a
   * synchronous service endpoint step's post (a flow Relate/Unrelate rows action, the Web API $ref). */
  changeAssociationRecordAsync(entity, id, navigation, targetId, identity, associate, options = {}) {
    const steps = this.changeAssociationSteps(entity, id, navigation, targetId, identity, associate, options),
      relationship = this.relationshipsFor(this.resolveMapping(entity), identity)[safeName(navigation)];
    // A one-to-many link is written into the related row.
    if (!relationship || relationship.many === false || relationship.intersect) return this.awaitRecordSteps(steps);
    return this.#writeClaimed(relationship.entity, targetId, steps);
  }
  *changeAssociationSteps(entity, id, navigation, targetId, identity, associate, options = {}) {
    const context = this.authorizedAssociation(entity, id, navigation, targetId, identity, options);
    yield* this.applyAssociationSteps({ ...context, associate, identity, options });
    return {
      associated: associate,
      entity: context.mapping.logicalName,
      recordId: id,
      navigation,
      targetId,
    };
  }
  /**
   * The association's rows and relationship once its table permissions allow it: Append To and Append (or the
   * intersect rules), then Write on the request's row, in the native order. The portal Web API runs this before its
   * navigation field check and the pipeline (webapi-handler reference), and the write repeats it.
   */
  authorizedAssociation(entity, id, navigation, targetId, identity, options = {}) {
    const mapping = this.resolveMapping(entity);
    const relationship = this.relationshipsFor(mapping, identity)[safeName(navigation)];
    if (!relationship) throw new DataError('Association navigation has no mapping', 400, 'MissingRelationship');
    if (relationship.many === false)
      throw new DataError('Use a lookup binding for a single-valued navigation', 400, 'InvalidAssociation');
    // tableRows: the rows of an export-derived site table (a web role component) are association endpoints too.
    // An elastic endpoint is addressed as every record read addresses it: by id and partition.
    const endpoint = (table, key, partitionId) => {
      const rows = this.tableRows(table.logicalName);
      return rows[this.rowIndex(table, rows, key, { partitionId })];
    };
    const row = endpoint(mapping, id, options.partitionId);
    if (!row) throw new DataError('Association source record not found', 404, 'NotFound');
    const targetMapping = this.resolveMapping(relationship.entity);
    const stored = endpoint(targetMapping, targetId);
    if (!stored) throw new DataError('Association target record not found', 404, 'NotFound');
    // The rights of a row that the same request created are those it has as a child of the request's row.
    const linked = options.createdRow === true && !relationship.intersect;
    const target = linked ? { ...stored, [relationship.to]: clone(row[relationship.from]) } : stored;
    const edgeMapping = relationship.intersect ? this.resolveMapping(relationship.intersect.entity) : null;
    // A Solution N:N declaration marks its implicit intersect table even when
    // that table has no Entity.xml. Portal association rights belong to the
    // endpoints; direct CRUD and project-configured edge tables keep their own
    // permissions. Do not infer this contract from an arbitrary collection map.
    const nativeIntersect =
      edgeMapping?.intersect === true &&
      edgeMapping.userConfigured !== true &&
      relationship.type === 'many-to-many' &&
      Boolean(relationship.schemaName);
    this.authorizeAssociation({
      mapping,
      row,
      targetMapping,
      target,
      relationship,
      nativeIntersect,
      options,
      identity,
    });
    const context = { mapping, row, target, stored, targetMapping, edgeMapping, relationship, nativeIntersect };
    // A portal $ref removing a web role membership checks the association rights only (hosted session F1, AUTH-03c).
    if (options.associationOnly === true) return context;
    // After the association check (native order): Write on the request's row. The removal of a many-to-many link through the
    // portal's Web API does not ask it (option `removedPair`; recorded 2026-12-25, two runs).
    const withoutWrite = relationship.intersect
      ? nativeIntersect && options.removedPair === true
      : this.unlinksThroughParent(options) || options.savedLink === true;
    if (!withoutWrite) this.assertAssociationSourceWrite(mapping, row, identity);
    // Dataverse sees the link after the portal's own checks, the listed columns included (option `portalChecks`: those only).
    if (nativeIntersect) this.assertMappedUserPair({ mapping, row, targetMapping, target, options, identity });
    // Another export-derived intersect is read-only locally; the web role memberships are stored on their first change
    // (storeSiteMembership).
    if (relationship.intersect && (this.liveData() || !this.siteMembership(edgeMapping.logicalName)))
      this.assertWritable(edgeMapping.logicalName);
    return context;
  }
  /**
   * Whether the right of the visitor on a parent row decides a write through its one-to-many collection, so that the rights on
   * the child row are not all asked (option `parentDecides`). Recorded 2026-12-24, two runs, for a signed-in visitor whose
   * permission on the parent table has the Contact scope, under standard authorization. Another scope of the parent and
   * enhanced authorization are not recorded: the rights on both rows are asked there. For a create below a Global permission
   * see createsBelowGlobalParent.
   */
  parentDecides(operation, mapping, row, identity) {
    if (!row || !identity?.contactId || this.enhancedAuthorization()) return false;
    return this.rules(mapping.logicalName, operation, identity).some(
      ({ id, scope }) =>
        scope === 'contact' && this.allowed(mapping.logicalName, operation, row, identity, new Set(), id),
    );
  }
  /**
   * The same for a create below a Global permission. Recorded 2026-12-24, two runs, under standard authorization, for a
   * signed-in contact and for a visitor who is not signed in, where that permission on the parent table gave every right, and the child table had no permission, or
   * only a Parent one below that permission with every right except Create. With Create too it cannot give less.
   */
  createsBelowGlobalParent(mapping, childTable, identity) {
    if (!(isAnonymous(identity) || identity.contactId) || this.enhancedAuthorization()) return false;
    const holds = (rule, rights) => rights.every((right) => grantsRight(rule, right));
    const parents = this.rules(mapping.logicalName, 'update', identity).filter(
      (rule) => isGlobal(rule) && holds(rule, PERMISSION_OPERATIONS),
    );
    if (!parents.length) return false;
    const onChild = permissionRules(this).filter((rule) => !holdsNoPermissionRow([rule], childTable, identity));
    const besidesCreate = PERMISSION_OPERATIONS.filter((right) => right !== 'create');
    return (
      onChild.length === 0 ||
      (onChild.length === 1 &&
        holds(onChild[0], besidesCreate) &&
        this.rules(childTable, 'read', identity).includes(onChild[0]) &&
        parents.some(({ id }) => equal(id, onChild[0].parentPermissionId)))
    );
  }
  /**
   * The same for a create below an Account permission. Recorded 2026-12-24 and 2026-12-25, two runs each, under standard
   * authorization, for a signed-in contact: Create is asked on neither table, with every other right on the parent table
   * and on the child table in a Parent permission below it, each the visitor's only permission on its table.
   * With no Parent permission on the child table a 204 was recorded only beside another permission of the visitor on that
   * table, so the rights on both rows are asked there.
   */
  createsBelowAccountParent(mapping, relationship, row, identity) {
    if (!row || !identity?.contactId || this.enhancedAuthorization()) return false;
    const rights = PERMISSION_OPERATIONS.filter((right) => right !== 'create');
    // The one permission of the visitor on a table, with the scope and the rights of the recording.
    const only = (table, scope) => {
      const own = permissionRules(this).filter((rule) => !holdsNoPermissionRow([rule], table, identity));
      const recorded =
        own.length === 1 && own[0].scope === scope && rights.every((right) => grantsRight(own[0], right));
      return recorded && this.rules(table, 'read', identity).includes(own[0]) ? own[0] : null;
    };
    const [parent, child] = [only(mapping.logicalName, 'account'), only(relationship.entity, 'parent')];
    return Boolean(
      parent &&
      child &&
      equal(child.relationship?.from, relationship.to) &&
      equal(parent.id, child.parentPermissionId) &&
      this.allowed(mapping.logicalName, 'update', row, identity, new Set(), parent.id),
    );
  }
  /** Whether table permissions and the roles of mapped users decide; the permissive mode lets every local identity write. */
  enforcesPermissions() {
    return this.state.settings?.permissionMode !== 'permissive';
  }
  /** Refuses a create on a table where no table permission gives the visitor Create, before anything else looks at the row. */
  assertCreateOffered(mapping, row, identity) {
    if (identity.admin || !this.enforcesPermissions()) return;
    if (!this.createRules(mapping, row, identity).length)
      this.assertAllowed(mapping.logicalName, 'create', row, identity);
  }
  /** Create on the table, or Write on the stored `row` of an update: what a write asks before it looks at its body. */
  assertWriteOffered(mapping, row, identity) {
    if (identity.admin || !this.enforcesPermissions()) return;
    if (row) this.assertAllowed(mapping.logicalName, 'update', row, identity);
    else if (!this.rules(mapping.logicalName, 'create', identity, { ownerless: true }).length)
      this.assertAllowed(mapping.logicalName, 'create', {}, identity);
  }
  /**
   * Whether a create without Append To is refused only after the steps of the table ran: every permission that gives Create
   * has Parent scope, and a step of the create may write the row that connects it. Not recorded with a bind.
   */
  bindRefusedAfterSteps(mapping, identity) {
    const create = this.rules(mapping.logicalName, 'create', identity, { ownerless: true });
    return (
      create.length > 0 &&
      create.every((rule) => rule.scope === 'parent') &&
      !this.rules(mapping.logicalName, 'appendTo', identity).length
    );
  }
  /**
   * Append To on the table whose row a bind changes, which the portal asks before it looks for the row that the bind names;
   * with `ofRow` on `row` as it is stored. Where associations are enforced only (associationEnforced).
   */
  assertBindOffered(mapping, row, targetMapping, identity, { ofRow = false } = {}) {
    if (identity.admin || !this.enforcesPermissions() || !this.associationEnforced()) return;
    if (!ofRow && this.rules(mapping.logicalName, 'appendTo', identity).length) return;
    this.assertAssociationPermissions(mapping, row ?? {}, targetMapping, null, identity, { sourceOnly: true });
  }
  /**
   * Whether a write creates a row through the collection of a parent that decides it: with Write on the parent, and without
   * Read, Append and Append To on it or a right on the new row's table.
   */
  createsThroughParent(options) {
    return options.createdRow === true && options.parentDecides === true;
  }
  /**
   * Whether a write removes a child row from the collection of a parent that decides it: with Append To on the parent and
   * Append on the child, and without Write on one of them or Read on the parent. Without association enforcement Write
   * stays required.
   */
  unlinksThroughParent(options) {
    return options.removedLink === true && options.parentDecides === true && this.associationEnforced();
  }
  /**
   * Whether a Parent scope gives a right on a child row of the addressed row. That row's own permission is asked as for a
   * read of the child (parentRight), but only a Contact one needs no Read: nothing else is recorded for these writes. Other
   * writes of a child still need it.
   */
  grantsBelow(operation, { mapping, row, targetMapping, target, relationship, identity }) {
    const { logicalName } = mapping;
    if (relationship.intersect || !this.relationshipMatches(row, target, relationship, logicalName)) return false;
    const signedIn = !isAnonymous(identity);
    return this.rules(targetMapping.logicalName, operation, identity).some((rule) => {
      const { scope, relationship: link, parentPermissionId, parentId } = rule;
      if (scope !== 'parent' || link?.entity !== logicalName || link.intersect || link.from !== relationship.to)
        return false;
      const right = parentRight('read', rule, { direct: true, signedIn, collectionWrite: true });
      return this.allowed(logicalName, right, row, identity, new Set(), parentPermissionId ?? parentId);
    });
  }
  /**
   * Whether the Parent scope of a many-to-many relationship gives Append on a row that the same save has just created and
   * now links to `row` by that relationship. Recorded 2026-12-24, two runs, for a parent permission with Contact scope.
   */
  appendsCreatedRow({ mapping, row, targetMapping, relationship, options, identity }) {
    if (options.createdRow !== true || !relationship.intersect || this.enhancedAuthorization()) return false;
    const { logicalName } = mapping,
      { entity, from, to } = relationship.intersect;
    const contactScoped = new Set(
      this.rules(logicalName, 'read', identity)
        .filter(({ scope }) => scope === 'contact')
        .map(({ id }) => id),
    );
    return this.rules(targetMapping.logicalName, 'append', identity).some(
      ({ scope, relationship: link, parentPermissionId }) =>
        scope === 'parent' &&
        link?.entity === logicalName &&
        link.intersect?.entity === entity &&
        link.intersect.from === to &&
        link.intersect.to === from &&
        contactScoped.has(parentPermissionId) &&
        this.allowed(logicalName, 'read', row, identity, new Set(), parentPermissionId),
    );
  }
  /**
   * Whether a write through the collection of a parent does without Write on the child row. savedLink: the Associate of a
   * link that the create of the child has already stored (a subgrid's create dialog).
   */
  writesThroughParent(options) {
    return options.savedLink === true || this.createsThroughParent(options) || this.unlinksThroughParent(options);
  }
  /**
   * Write on the row whose collection a request changes. The portal reports its absence as 403 90040103 "...create records
   * for <table> table." (captured 2026-11-23; for a many-to-many link too, recorded 2026-12-25, two runs).
   */
  assertAssociationSourceWrite(mapping, row, identity) {
    try {
      this.assertAllowed(mapping.logicalName, 'update', row, identity);
    } catch (error) {
      if (error?.code === 'PermissionDenied') error.details = { ...error.details, associationSourceWrite: true };
      throw error;
    }
  }
  /** The same rights as the create asked for its lookup: Append To on the child and Append on the parent. */
  assertSavedLink({ mapping, row, targetMapping, target, relationship, identity }) {
    const child = { mapping: targetMapping, row: { ...target, [relationship.to]: clone(row[relationship.from]) } };
    const parent = { mapping, row };
    this.assertBindingTarget(child.mapping, child.row, parent.mapping, parent.row, identity);
  }
  authorizeAssociation({ mapping, row, targetMapping, target, relationship, nativeIntersect, options, identity }) {
    if (!relationship.intersect && this.createsThroughParent(options)) return;
    if (!relationship.intersect && options.savedLink === true)
      return this.assertSavedLink({ mapping, row, targetMapping, target, relationship, identity });
    if (this.unlinksThroughParent(options)) {
      const sourceOnly = this.grantsBelow('append', { mapping, row, targetMapping, target, relationship, identity });
      if (sourceOnly)
        return this.assertAssociationPermissions(mapping, row, targetMapping, target, identity, { sourceOnly });
    }
    if (!nativeIntersect) return this.assertBindingTarget(mapping, row, targetMapping, target, identity);
    const sourceOnly = this.appendsCreatedRow({ mapping, row, targetMapping, relationship, options, identity });
    try {
      this.assertAssociationPermissions(mapping, row, targetMapping, target, identity, { sourceOnly });
    } catch (error) {
      if (
        options.portalRequest === true &&
        mapping.logicalName === targetMapping.logicalName &&
        error?.code === 'PermissionDenied'
      )
        error.details = {
          ...error.details,
          portalSelfNnAssociation: { schema: relationship.schemaName, table: mapping.logicalName },
        };
      throw error;
    }
  }
  *applyAssociationSteps(context) {
    if (context.relationship.intersect) this.applyIntersectAssociationSteps(context);
    else yield* this.applyCollectionAssociationSteps(context);
  }
  applyIntersectAssociationSteps({ row, target, edgeMapping, relationship, associate, identity, nativeIntersect }) {
    const link = relationship.intersect;
    this.storeSiteMembership(edgeMapping.logicalName);
    const edges = (this.state.tables[edgeMapping.logicalName] ??= []);
    const values = {
      [link.from]: scalar(field(row, relationship.from)),
      [link.to]: scalar(field(target, relationship.to)),
    };
    const existing = edges.filter((edge) =>
      Object.entries(values).every(([key, value]) => equal(field(edge, key), value)),
    );
    if (associate) {
      const edge = { [edgeMapping.idColumn]: this.ids.uuid(), ...values };
      if (!nativeIntersect) this.assertAllowed(edgeMapping.logicalName, 'create', edge, identity);
      if (!existing.length) this.insertCreatedRow(edgeMapping.logicalName, edges, edge);
      return;
    }
    if (!nativeIntersect && !existing.length) this.assertAllowed(edgeMapping.logicalName, 'delete', values, identity);
    for (const edge of nativeIntersect ? [] : existing)
      this.assertAllowed(edgeMapping.logicalName, 'delete', edge, identity);
    const removed = new Set(existing);
    for (let index = edges.length - 1; index >= 0; index--)
      if (removed.has(edges[index])) this.removeRow(edgeMapping.logicalName, edges, index);
  }
  /** The value that linking or unlinking a row through a collection writes into its lookup, or undefined for no write. */
  collectionReference({ row, stored: target, relationship, mapping, associate, options }) {
    const linked = () => this.relationshipMatches(row, target, relationship, mapping.logicalName);
    // A link that is stored already keeps its reference, so that every step sees the lookup as the create stored it.
    if (associate)
      return clone(options.savedLink === true && linked() ? target[relationship.to] : row[relationship.from]);
    // A Dataverse collection $ref DELETE writes null even when this lookup is empty or names another row.
    const clears =
      options.clearLookup === true || (options.touchNullLookup === true && field(target, relationship.to) === null);
    return clears || linked() ? null : undefined;
  }
  *applyCollectionAssociationSteps(context) {
    const { stored: target, targetMapping, relationship, identity, options } = context;
    if (relationship.to === targetMapping.idColumn)
      throw new DataError('Collection mapping cannot reassign a target primary key', 400, 'InvalidAssociation');
    const throughParent = this.writesThroughParent(options);
    if (!throughParent) this.assertAllowed(targetMapping.logicalName, 'update', context.target, identity);
    const value = this.collectionReference(context);
    if (value === undefined) return;
    const rows = this.state.tables[targetMapping.logicalName];
    const input = { ...target, [relationship.to]: value };
    const next = this.touchRow(
      target,
      input,
      this.systemColumnsFor(options.systemColumns, targetMapping, input, target),
    );
    if (!throughParent) this.assertUpdatedRow(targetMapping, context.target, next, identity);
    if (!throughParent) this.assertMappedUserReads(targetMapping, context.target, next, identity);
    const relinkTarget = {
      [relationship.to]: clone(value),
      [targetMapping.idColumn]: target[targetMapping.idColumn],
    };
    const update = this.commitUpdateSteps(targetMapping, rows, rows.indexOf(target), next, identity, relinkTarget, {
      effectColumns: this.effectColumnsOf(options, next),
      bypassCustomPlugins: options.bypassCustomPlugins === true,
      bypassCustomAsync: options.bypassCustomAsync === true,
      bypassStepIds: options.bypassStepIds,
      ...(options.omitConcurrencyBehavior ? { omitConcurrencyBehavior: true } : {}),
      ...(options.removedLink === true ? { removedLink: true } : {}),
      ...(options.parentDecides === true ? { parentDecides: true } : {}),
      // The Update inside the Associate of a portal is the same portal call: it runs as the application user (recorded
      // 2026-12-24, two runs, for a subgrid's create dialog; the Web API and Disassociate are not recorded).
      ...(options.portalRequest === true ? { portalRequest: true } : {}),
      ...(options.savedLink === true ? { savedLink: true } : {}),
      ...(options.createdRow === true ? { createdRow: true, createdLink: { [relationship.to]: value } } : {}),
    });
    yield* options.savedLink === true ? savedLinkUpdate(update) : update;
  }
  /** startup: the tables a declared pack DATA file owns keep the file's rows (pack DATA is authoritative at startup). */
  async applyPreset(
    name,
    { generatedPresets = this.presetLibrary, returnSnapshot = true, startup = false, ...unknown } = {},
  ) {
    assertKnownOptions('store.applyPreset(name, options)', unknown, ['generatedPresets', 'returnSnapshot', 'startup']);
    const preset = resolvePreset(this.state, name, generatedPresets, this.recordContext());
    if (!preset)
      throw new DataError(
        `Unknown preset ${name}. ${presetChoices(name, { state: this.state, library: generatedPresets })}`,
        404,
      );
    if (startup) this.presetSituation = preset.timeSituation ?? null; // time-control.mjs settle
    if (preset.personaCatalog !== undefined) validatePersonaCatalog(preset.personaCatalog, `Preset ${name}`);
    identifyPresetRows(name, preset, this.state.mappings);
    const owned = startup ? this.storageAdapter?.dataOwned : null;
    const transaction = () =>
      this.transact(
        () => {
          const fileRows = owned ? Object.entries(this.state.tables ?? {}).filter(([table]) => owned(table)) : [];
          const retained = this.storageAdapter?.retainPresetSchema?.(this.state, preset.tables);
          applyPresetSections(this.state, preset, { owned: true, stays: owned });
          recordPresetRules(this.state, name, preset, [generatedPresets, builtinPresets]);
          recordPresetVersion(this.state, name, preset, [generatedPresets, builtinPresets], { merges: true });
          if (fileRows.length) this.state.tables ??= {};
          for (const [table, rows] of fileRows) this.state.tables[table] = rows;
          this.state = normalizeState(this.state, this.presetLibrary, this.platformConfig, true);
          releaseStamps(this); // as replaceState: the applied preset is stamped from the clock again
          if (startup || this.state.rowVersion != null)
            stampSeededVersions(this.state, Object.keys(preset.tables ?? {}), { retained });
          return returnSnapshot ? this.state : undefined;
        },
        { cloneResult: returnSnapshot },
      );
    // A preset's table mappings are declared schema, accepted at every simulation level (simulation-persistence.mjs).
    return this.storageAdapter ? this.storageAdapter.presetApplication(transaction) : transaction();
  }
  /**
   * Evaluate FetchXML for an identity. options.profile "webapi" applies the
   * Dataverse schema strictly (public /_api?fetchXml=); the default "portal"
   * profile models Liquid/list/lookup execution through the portal.
   */
  liquidFetchPermissionOptions({ right, profile }, identity, query) {
    if (this.observed?.liquidFetchRights === 'read-only' || profile === 'webapi') return {};
    if (rightOperation(right) === 'read') return { operation: 'read' };
    if (identity.admin || this.state.settings.permissionMode === 'permissive') return { operation: 'read' };
    const fetch = typeof query === 'string' ? parseFetchXml(query) : query;
    const root = fetch.children.find(({ name }) => name === 'entity');
    if (!root?.attrs.name) return { operation: 'read' };
    const table = this.resolveMapping(root.attrs.name).logicalName;
    const joins = (node) => node.children.some((child) => child.name === 'link-entity' || joins(child));
    return fetchRight(right, {
      table,
      grants: this.heldGrants(table, identity),
      native: this.observed?.liquidFetchRights === 'native-classic',
      signedIn: !isAnonymous(identity),
      joins: joins(root),
      aggregate: /^(?:true|1)$/i.test(fetch.attrs.aggregate ?? ''),
      enhanced: this.enhancedAuthorization(),
    });
  }
  /** Every table permission of the visitor on a table, whatever right it grants. */
  heldGrants(table, identity) {
    return [...new Set(PERMISSION_OPERATIONS.flatMap((operation) => this.rules(table, operation, identity)))];
  }
  /**
   * How the Liquid tag writes the permissions of a joined table into the query. The default pipeline also checks the rows of
   * the table; native-classic relies on the query alone. The native-classic Web API names its links itself
   * (linkedPermissionOrdinals).
   */
  linkedPermissionOptions(identity, options) {
    const view = options.portalView ?? options.gridView;
    return {
      writeLinkedPermissions:
        options.liquidTag === true ||
        (options.authoredPortalFetchXml === true && this.observed?.tablePermissionQueryPipeline !== 'native-classic'),
      checksAnyLinks: !this.opensUncheckedReads(options, identity),
      portalView: view ? { ...view, openLinks: (root) => this.openViewLinks(root, identity, options) } : null,
      rowsChecked: this.observed?.tablePermissionQueryPipeline !== 'native-classic',
      tableOf: (name) => this.resolveMapping(name).logicalName,
      opensLink: (link, root) => this.opensLiquidLink(link, root, identity, options),
      opensInAnyLink: (link) => this.opensInAnyLink(link, identity, options),
      opensSelfLink: (link, root) => this.opensSelfLink(link, root, identity, options),
      leavesSelfOut: (link, root) => this.leavesSelfOut(link, root, identity, options),
      emptyAccount:
        options.liquidTag === true &&
        !isAnonymous(identity) &&
        this.readsByStandardModel(options) &&
        this.portalAuthorization?.enhancedDataModel?.() !== true,
      principalExists: (table, id) => {
        if (!own(this.state.mappings, table)) return false;
        const mapping = this.resolveMapping(table);
        const rows =
          this.primaryKeySubset(mapping, [id]) ??
          this.tableRows(mapping.logicalName).filter((row) => equal(row[mapping.idColumn], id));
        return rows.length > 0;
      },
    };
  }
  /**
   * Whether a portal read reaches rows that table permissions do not cover, as recorded for the standard permission model
   * (2026-12-23, two runs): in Liquid a joined table without a permission to read it, in Liquid and the Web API a link with
   * link-type="any" in a filter and the condition of an any or all lambda. Only a signed-in contact was recorded: for a
   * visitor who is not signed in the permission is asked.
   */
  opensUncheckedReads(options, identity) {
    return !isAnonymous(identity) && this.readsByStandardModel(options);
  }
  /**
   * Whether the contacts that a query joins by a lookup of the listed table are read whole although the visitor holds a Self
   * permission only: in Liquid and a Web API fetchXml without a sign-in, and in Liquid on the enhanced data model for a
   * signed-in contact too (leavesSelfOut), below a Global permission on the listed table (recorded 2027-01-01, two runs).
   */
  opensSelfLink(link, root, identity, options) {
    const isApi = options.authoredPortalFetchXml === true && options.profile === 'webapi';
    const withoutSignIn =
      isAnonymous(identity) && (options.liquidTag === true || isApi) && this.readsByStandardModel(options);
    const opens = withoutSignIn
      ? this.joinsListedContact(link, root, identity)
      : this.leavesSelfOut(link, root, identity, options);
    const grants = opens ? this.rules('contact', 'read', identity) : [];
    return grants.length > 0 && grants.every(({ scope }) => scope === 'self');
  }
  /**
   * Whether Liquid leaves a Self permission on contact out of this join, so that only the visitor's other permissions filter
   * it: on the enhanced data model, by a lookup of a listed table under a Global permission. The standard data model writes the
   * Self permission into the join (both recorded 2027-01-01, two runs each, signed in).
   */
  leavesSelfOut(link, root, identity, options) {
    return (
      options.liquidTag === true &&
      this.readsByStandardModel(options) &&
      this.portalAuthorization?.enhancedDataModel?.() === true &&
      this.joinsListedContact(link, root, identity)
    );
  }
  /** Whether a link joins contacts by a lookup of the listed table, which the visitor reads by a Global permission. */
  joinsListedContact(link, root, identity) {
    return (
      this.resolveMapping(link.attrs.name).logicalName === 'contact' &&
      this.joinsByLookup(link, root) &&
      this.rules(this.resolveMapping(root.attrs.name).logicalName, 'read', identity).some(isGlobal)
    );
  }
  /** The links of a portal query that get no permission filter and no row check because of a link-type="any" link. */
  uncheckedAnyLinks(tree, identity, options) {
    if (!this.opensUncheckedReads(options, identity)) return [];
    return anyLinksWith(tree, (link) => this.opensInAnyLink(link, identity, options));
  }
  /**
   * Whether a link that stands directly inside an any link is read without a permission in Liquid and a Web API fetchXml:
   * an inner one to a table that a signed-in contact reads by Contact permissions only, or holds no permission row for
   * (recorded 2026-12-23 and 2026-12-24, behind a many-to-many pair and behind a lookup).
   */
  opensInAnyLink(link, identity, options) {
    const authored = options.liquidTag === true || options.authoredPortalFetchXml === true;
    if (!authored || !this.opensUncheckedReads(options, identity)) return false;
    if ((link.attrs['link-type'] ?? 'inner') !== 'inner') return false;
    const table = this.resolveMapping(link.attrs.name).logicalName;
    if (holdsNoPermissionRow(permissionRules(this), table, identity)) return true;
    const grants = this.rules(table, 'read', identity);
    return grants.length > 0 && grants.every((grant) => grant.scope === 'contact');
  }
  /**
   * Whether the visitor's web roles hold a table permission with Read on a table, also one that gives nothing: an ignored
   * Custom Access permission, one below it, or one whose parent is missing.
   */
  holdsReadRow(table, identity) {
    const permissions = permissionRules(this).filter((rule) => grantsRight(rule, 'read'));
    return !holdsNoPermissionRow(permissions, table, identity);
  }
  /**
   * Whether a Liquid query reads the table of `link` without a permission. Recorded for a signed-in contact without a
   * permission on the table, or without Read on it (2026-12-23, two runs), and with an ignored Custom Access permission on
   * the table of a lookup, below a Global permission on the listed table (2026-12-24, two runs). For a visitor who is not
   * signed in, a table without a permission of their web role (liquidJoinPermissions) is open in the joins of
   * opensForAnonymous.
   */
  opensLiquidLink(link, root, identity, options) {
    if (options.liquidTag !== true || !this.readsByStandardModel(options)) return false;
    const mappingOf = ({ attrs }) => this.resolveMapping(attrs.name);
    const table = mappingOf(link).logicalName;
    const permissions = liquidJoinPermissions(permissionRules(this), identity);
    const isUnheld = (name) => holdsNoPermissionRow(permissions, name, identity);
    if (isAnonymous(identity)) {
      const scopesOf = (node) =>
        this.rules(mappingOf(node).logicalName, 'read', identity).map((rule) =>
          isGlobal(rule) ? 'global' : rule.scope,
        );
      return (
        isUnheld(table) &&
        opensForAnonymous(link, root, {
          mappingOf,
          scopesOf: (node) => (node !== root && isUnheld(mappingOf(node).logicalName) ? null : scopesOf(node)),
        })
      );
    }
    const readable = permissions.filter((rule) => grantsRight(rule, 'read'));
    if (holdsNoPermissionRow(readable, table, identity)) return true;
    const [listed, joined] = [root, link].map(mappingOf);
    return (
      this.rules(listed.logicalName, 'read', identity).some(isGlobal) &&
      isListedLookupJoin(link, root, { listed, joined }) &&
      holdsOnlyIgnoredCustomAccess(permissions, table, identity)
    );
  }
  /** Whether a query is a portal read under the standard permission model. Enhanced authorization was not recorded. */
  readsByStandardModel(options) {
    return (
      (options.liquidTag === true || options.authoredPortalFetchXml === true || options.portalWebApiQuery === true) &&
      !this.portalAuthorization?.customAccessEnabled?.()
    );
  }
  /**
   * The links of a grid's view whose rows are read without a table permission (openViewJoins), or null for another query.
   * `portalView` is the view of a grid for which something is recorded, `gridView` that of any other grid; `joinReads` is
   * what is recorded (JOINED_TABLE_READS in native-services.mjs). Enhanced authorization was not recorded.
   */
  openViewLinks(root, identity, options) {
    if (!options.portalView && !options.gridView) return null;
    const reads = this.portalAuthorization?.customAccessEnabled?.() ? null : options.joinReads;
    return openViewJoins(root, {
      tableOf: (name) => this.resolveMapping(name).logicalName,
      mappings: this.state.mappings,
      grid: reads ? 'unchecked' : null,
      nestedJoins: reads?.chain || reads?.innerChain ? 'unchecked' : null,
      recorded: (link, place) => this.recordedViewJoin(reads, link, { ...place, root }, identity),
      opens: (link) => this.readsWithoutRowCheck(link, identity),
    });
  }
  /** Whether what is recorded for a grid holds for this link of its view, its visitor and the permission on its table. */
  recordedViewJoin(reads, link, { nested, outerChain, kind, path, root }, identity) {
    const direct = isOuterLink(link) ? 'outer' : 'inner';
    // Of a visitor who is not signed in, only joins of the listed table are recorded.
    if (isAnonymous(identity)) return kind === 'direct' && this.recordedForAnonymous(reads, link, direct, identity);
    if (nested) return this.recordedViewChain(reads, path, outerChain, identity);
    let states = reads[direct];
    // With a join below it or a filter in it, such an inner join is left to a Global permission.
    const plain = !link.children.some(({ name }) => name === 'link-entity' || name === 'filter');
    if (direct === 'inner' && reads.innerAlone && !plain) states = [];
    if (kind === 'direct' && plain && reads.byLookup && this.joinsByLookup(link, root))
      states = [...states, ...reads.byLookup];
    // These kinds of join are recorded for fewer grids, under their own names.
    if (kind === 'listedTable' || kind === 'manyToMany') states = reads[kind]?.[direct];
    if (kind === 'anyFilter') states = reads.anyFilter;
    return this.holdsViewState(states, link, identity);
  }
  /** Whether a link joins the listed table to the row of one of its lookups. */
  joinsByLookup(link, root) {
    const [listed, joined] = [root, link].map(({ attrs }) => this.resolveMapping(attrs.name));
    return isListedLookupJoin(link, root, { listed, joined });
  }
  /**
   * Whether the last join of a chain, `path` from the listed table on, is recorded as open for a signed-in visitor. A chain of
   * outer joins is, for the CSV download of a subgrid only behind a table that is read whole (chainFromGlobal). A chain with an
   * inner join is recorded two joins deep and without a filter in a join, to a second table under Contact scope. `innerChain`
   * names what the first one may be (JOINED_TABLE_READS).
   */
  recordedViewChain(reads, path, outerChain, identity) {
    const first = this.resolveMapping(path[0].attrs.name).logicalName;
    const fromGlobal = this.rules(first, 'read', identity).some(opensEveryRow);
    if (outerChain) {
      if (reads.chainFromGlobal && !fromGlobal) return false;
      return this.holdsViewState(reads.chain, path.at(-1), identity);
    }
    if (path.length !== 2 || path.some((link) => link.children.some(({ name }) => name === 'filter'))) return false;
    let forms = ['behindContact'];
    if (fromGlobal) {
      const endsThere = !path[1].children.some(({ name }) => name === 'link-entity');
      forms = endsThere ? ['behindGlobal', 'pairBehindGlobal'] : ['behindGlobal'];
    }
    if (!forms.some((form) => reads.innerChain?.includes(form))) return false;
    return path.every((link) => this.holdsViewState(['contact'], link, identity));
  }
  /**
   * Whether a join of the listed table is recorded as open for a visitor who is not signed in: an outer join of the lookup
   * dialog to a table that no permission of theirs covers, and in a plain view a join without links or a filter of its own,
   * to a table without a permission of any web role: outer or inner in a grid, outer in the downloads of a list.
   */
  recordedForAnonymous(reads, link, direct, identity) {
    if (direct === 'outer' && this.holdsViewState(reads.anonymousOuter, link, identity)) return true;
    const plain = !link.children.some((child) => child.name === 'filter' || child.name === 'link-entity');
    return (
      Boolean(reads.anonymousUnheld?.includes(direct)) &&
      plain &&
      !this.holdsAnyRow(this.resolveMapping(link.attrs.name).logicalName)
    );
  }
  /** Whether any web role has a table permission row for a table. */
  holdsAnyRow(table) {
    return permissionRules(this).some(({ entity }) => [table, '*'].includes(entity));
  }
  /** Whether the visitor holds on the table of `link` one of `states` (JOINED_TABLE_READS), or a Global permission. */
  holdsViewState(states, link, identity) {
    if (!states) return false;
    const table = this.resolveMapping(link.attrs.name).logicalName;
    if (holdsNoPermissionRow(permissionRules(this), table, identity)) return states.includes('none');
    const grants = this.rules(table, 'read', identity);
    if (grants.some(opensEveryRow)) return true;
    if (!grants.length && unlinkedScopeGrant(permissionRules(this), table, identity))
      return states.includes('unlinked');
    const scopes = [...new Set(grants.map((grant) => grant.scope))].sort((a, b) => a.localeCompare(b));
    return states.includes(scopes.join('+'));
  }
  /** Whether the query alone holds the permissions of a table it reads, as under native-classic, so its rows are not checked. */
  readsWithoutRowCheck(node, identity) {
    if (this.observed?.tablePermissionQueryPipeline !== 'native-classic') return false;
    // An "all" link asks whether any row exists before its filter applies, so the filter of the permissions in the link
    // cannot hide one: the rows of a table with scoped permissions are checked instead.
    if (node.attrs['link-type'] === 'all') {
      const table = this.resolveMapping(node.attrs.name).logicalName;
      if (this.holdsReadRow(table, identity) && !this.rules(table, 'read', identity).some(isGlobal)) return false;
    }
    // Retain the store predicate for Custom Access even if an observed legacy pipeline is configured
    // and a trusted query observer replaces the compiler's root/linked filters.
    return !(
      this.portalAuthorization?.customAccessEnabled?.() &&
      this.rules(node.attrs.name, 'read', identity).some((rule) => rule.scope === 'custom')
    );
  }
  /**
   * Whether the rows of a table are checked for a visitor who is not signed in, in every pipeline, unless they hold a Global
   * permission on it. A condition of theirs compares with the empty id, and a row that really holds that id stays closed (what
   * a hosted site does with such a row is not recorded). Without a permission, only the joins of opensLiquidLink and
   * recordedForAnonymous are open.
   */
  checksForAnonymous(node, identity) {
    if (!isAnonymous(identity)) return false;
    return !this.rules(this.resolveMapping(node.attrs.name).logicalName, 'read', identity).some(opensEveryRow);
  }
  /** The tables of a native-classic query whose rows are not checked. */
  nativeQueryNodes(plan, permissionLinkNodes, identity, options) {
    const open = this.openViewLinks(plan.root, identity, options);
    const links = open ? plan.links.filter((link) => permissionLinkNodes.has(link) || open.has(link)) : plan.links;
    return new Set(
      [plan.root, ...links].filter(
        (node) =>
          this.readsWithoutRowCheck(node, identity) && (open?.has(node) || !this.checksForAnonymous(node, identity)),
      ),
    );
  }
  preparePortalFetchXml(xml, identity, options) {
    const webapi = options.profile === 'webapi';
    const authored = options.liquidTag === true || options.authoredPortalFetchXml === true;
    const linkTypes =
      (webapi ? this.observed?.webApiFetchXmlLinkTypes : this.observed?.liquidFetchXmlLinkTypes) ??
      (authored ? 'portal-classic' : undefined);
    return preparePortalFetchXml(xml, {
      linkTypes: identity.admin ? undefined : linkTypes,
      profile: webapi ? 'webapi' : 'liquid',
      dropsTop: options.authoredPortalFetchXml ? !identity.admin : options.liquidTag === true,
      objectModel: !identity.admin,
    });
  }
  /** The author's links whose rows the portal reads without a table permission. */
  uncheckedLinks(plan, permissionLinkNodes, identity, options) {
    if (!options.permissionQuery?.permissionGranted) return [];
    const open = this.openViewLinks(plan.root, identity, options);
    if (open) return [...open.keys()].filter((link) => !permissionLinkNodes.has(link));
    const any = new Set(this.uncheckedAnyLinks(plan.fetch, identity, options));
    return plan.links.filter(
      (link) =>
        !permissionLinkNodes.has(link) &&
        (any.has(link) ||
          this.opensSelfLink(link, plan.root, identity, options) ||
          this.opensLiquidLink(link, plan.root, identity, options)),
    );
  }
  /**
   * `error` with the finding for the developer (reportReadLimit). Every portal read that table permissions push over the limit
   * fails through here. `cause` is the refusal of the query when `error` replaces it.
   */
  withLimitFinding(error, { table, query, note, diagnostic, cause = error }) {
    const finding = this.permissionJoinFinding(table, query, cause, note);
    error.details = { ...error.details, permissionDiagnostic: finding };
    return reportReadLimit(error, diagnostic);
  }
  /** The limit that the joins and filter links of the query itself pass, without those of table permissions. */
  ownLinkLimit({ authoredXml, authoredLinkCount }) {
    const limits = this.querySettings().fetchLimits;
    // A list gives no query of its author: its own joins are those of the view and of $expand.
    if (!authoredXml)
      return authoredLinkCount > limits.links
        ? { setting: 'QueryLinkEntityLimit', limit: limits.links, totalLinks: authoredLinkCount }
        : null;
    try {
      assertLinkBudget(parseFetchXml(authoredXml), { limits });
      return null;
    } catch (error) {
      if (!passesLinkLimit(error)) throw error;
      return error.details;
    }
  }
  permissionJoinFinding(table, permissionQuery, error, note = '') {
    const own = this.ownLinkLimit(permissionQuery);
    const passed = own ?? error.details;
    const limit = passed.limit ?? this.querySettings().fetchLimits.links;
    const repeatedJoins = repeatedPermissionJoins(permissionQuery.grantPaths, permissionRules(this));
    const repeated = repeatedJoins
      .map((group) => ` These permissions each add the same join: ${group.permissions.join(', ')}.`)
      .join('');
    return {
      code: PERMISSION_LIMIT_CODE,
      severity: 'warning',
      table,
      authoredLinks: permissionQuery.authoredLinkCount,
      generatedLinks: permissionQuery.permissionLinkCount,
      totalLinks: permissionQuery.totalLinkCount,
      limit,
      setting: passed.setting,
      ordinaryLinks: error.details.ordinaryLinks,
      filterLinks: error.details.filterLinks,
      grantPaths: permissionQuery.grantPaths,
      repeatedJoins,
      message: own
        ? `The query has too many joins of its own: its ${own.totalLinks} joins and filter links pass ${own.setting} (${limit}) without any table permission. Remove joins from the query.`
        : `Table permissions expanded ${permissionQuery.authoredLinkCount} authored links to ${permissionQuery.totalLinkCount} total links; the limit that was passed is ${passed.setting} (${limit}). Replace several permissions by one, or remove joins from the query.${repeated}${note}`,
    };
  }
  /**
   * The portal sends an OData list with a filter for each path of the table permissions. Over the limit of joins and filter
   * links that query fails (recorded 2026-12-23 with 28 Parent permissions of one step, two runs; other paths are inferred
   * from their links). Each lookup in $expand is one join more, with the filters of its table's permissions inside (recorded
   * 2026-12-23). A permission whose filter has no recorded form is not counted; `report` then gets a finding for a list with
   * many permissions. `expands`: the joins of $expand (listJoins).
   */
  assertListQuery(entity, identity = {}, expands = [], report) {
    if (!this.sendsListQuery(entity, identity)) return;
    this.assertParentPaths(entity, identity);
    const joins = this.permissionJoins(expands, identity);
    const tables = [...new Set(allJoins(joins).map((join) => this.resolveMapping(join.entity).logicalName))].join(', ');
    const note = tables
      ? ` The portal sends an OData list with filter links for each permission of the table and of the tables in $expand (${tables}), so this list fails.`
      : ' The portal sends an OData list with filter links for each permission, so the table cannot be listed.';
    this.assertListLinks(entity, identity, joins, { note, report });
  }
  /**
   * The visitor's Parent paths that are too long for a list of the table over the portal Web API (longParentPaths). None
   * with enhanced authorization, for which no such list is recorded.
   */
  parentPathsOfList(entity, identity) {
    if (this.enhancedAuthorization()) return { refused: [], empty: [], alone: false };
    return longParentPaths(this.resolveMapping(entity).logicalName, {
      permissions: permissionRules(this),
      identity,
      rules: this.rules.bind(this),
      contactPath: observedContactPath(this),
      globalGrantParentPaths: this.observed?.odataGlobalGrantParentPaths,
    });
  }
  /** Dataverse refuses a list whose $filter follows four or more lookups for one Parent path. */
  assertParentPaths(entity, identity, options) {
    const { refused } = this.parentPathsOfList(entity, identity);
    if (!refused.length) return;
    try {
      refuseLongPath(refused);
    } catch (error) {
      const table = this.resolveMapping(entity).logicalName;
      error.details = { ...error.details, permissionDiagnostic: refusedPathFinding(table, refused, options) };
      throw error;
    }
  }
  /**
   * Whether a list of the table answers no row because the visitor reads it only through Parent paths of three lookups to a
   * Global permission. `report` gets a finding, also when another permission stands beside such a path.
   */
  listsNoRow(entity, identity, report) {
    if (!this.sendsListQuery(entity, identity)) return false;
    const { empty, alone } = this.parentPathsOfList(entity, identity);
    if (empty.length) report?.(emptyPathFinding(this.resolveMapping(entity).logicalName, empty, alone));
    return alone;
  }
  /**
   * Whether an $expand shows no row of the table: its rows follow the paths of the table as a list of it does, in a list and in
   * a read by ID, and a path that Dataverse refuses fails the request (recorded 2027-01-01, two runs on each of two sites).
   */
  expandsNoRow(entity, identity, report) {
    if (!this.sendsListQuery(entity, identity)) return false;
    this.assertParentPaths(entity, identity, { expanded: true });
    const { empty, alone } = this.parentPathsOfList(entity, identity);
    if (alone) report?.(emptyExpandFinding(this.resolveMapping(entity).logicalName, empty));
    return alone;
  }
  /** `joins` with the query of the permissions of each table, without the tables that a provider answers. */
  permissionJoins(joins, identity) {
    return joins
      .filter(({ entity }) => !this.portalProviderAnswer(this.resolveMapping(entity).logicalName))
      .map((join) => ({
        ...join,
        query: this.permissionListQuery(join.entity, identity),
        inner: this.permissionJoins(join.inner ?? [], identity),
      }));
  }
  /**
   * The rows of an $expand of a collection. In a list they are a list of their own, whose joins to the listed rows hold no
   * filters: one for a one-to-many $expand (recorded 2026-12-23, two runs), two through the intersect table for a many-to-many
   * one (recorded 2026-12-23, two runs). For one row the filters travel in the read of that row, without a join (one-to-many
   * recorded 2026-12-23, two runs; many-to-many and a lookup 2026-12-24, two runs). `parents`: { entity, from, to } of each join.
   * Each lookup of `inner`, the $expand inside this one, is a join of the read of one row, and the filters of the table stand
   * `copies` times in it (recorded 2026-12-24, two runs).
   */
  assertChildrenQuery(entity, identity = {}, { kind, parents = [], inner = [], copies = 1 }, report) {
    if (!this.sendsListQuery(entity, identity)) return;
    const nested = this.permissionJoins(inner, identity);
    const joins = [...parents.map((parent) => ({ ...parent, type: 'inner', query: null })), ...nested];
    const join = [...parents, ...allJoins(nested)].map((item) => `a join to ${item.entity} and `).join('');
    const note = ` The portal reads ${kind === 'lookup' ? 'the row' : 'the rows'} of a ${kind} $expand with ${join}filter links for each permission, so this $expand fails.`;
    this.assertListLinks(entity, identity, joins, { note, report, copies });
  }
  sendsListQuery(entity, identity) {
    if (identity.admin || this.state.settings.permissionMode === 'permissive') return false;
    return !this.portalProviderAnswer(this.resolveMapping(entity).logicalName);
  }
  /** The query of a list with the filters whose form is known; `unrecorded` holds the other permissions. Null without a grant. */
  permissionListQuery(entity, identity) {
    const table = this.resolveMapping(entity);
    try {
      return this.portalODataQuery(
        table,
        { $select: table.idColumn },
        identity,
        {},
        { anyGrantOrder: true, grantOrder: undefined, skipUnrecorded: true },
      );
    } catch (error) {
      if (error instanceof DataError) return null;
      throw error;
    }
  }
  /**
   * One finding for each table of a list whose permissions could not all be counted, when the list has many of them or when
   * its `joins`, the links that are counted and the estimate for the others pass the limit together.
   */
  reportUncountedLists(queries, report, joins = 0) {
    if (!report) return;
    const limit = this.querySettings().fetchLimits.linksAndFilters;
    const paths = queries.reduce((sum, query) => sum + query.paths, 0);
    const countedLinks = queries.reduce((sum, query) => sum + query.countedLinks, 0);
    const uncountedLinks = queries.flatMap((query) => query.uncounted).reduce((sum, { links }) => sum + links, 0);
    const estimatedLinks = joins + countedLinks + uncountedLinks;
    if (paths <= UNCOUNTED_LIST_PATHS && estimatedLinks <= limit) return;
    const tables = new Map(queries.filter((query) => query.uncounted.length).map((query) => [query.table, query]));
    for (const { table, paths: held, uncounted } of tables.values())
      report(
        uncountedListFinding({
          table,
          paths: held,
          uncounted,
          countedLinks,
          estimatedLinks,
          limit,
        }),
      );
  }
  /** The permissions of a table whose rows an unrecorded kind of $expand reads: none of them is counted. */
  reportUncountedExpand(entity, identity = {}, reason, report) {
    if (!this.sendsListQuery(entity, identity)) return;
    const table = this.resolveMapping(entity).logicalName;
    const grants = this.rules(table, 'read', identity);
    if (grants.some(opensEveryRow)) return;
    const uncounted = grants.map((grant) => ({
      permission: grant.name ?? grant.id,
      reason,
      links: estimatedLinks(grant, permissionRules(this)),
    }));
    this.reportUncountedLists([{ table, paths: grants.length, uncounted, countedLinks: 0 }], report);
  }
  /** `joins`: see appendJoins. The filters of the read table stand `copies` times. */
  assertListLinks(entity, identity, joins, { note, report, copies = 1 }) {
    const query = this.permissionListQuery(entity, identity);
    if (!query) return;
    const fetch = parseFetchXml(query.xml);
    const root = fetch.children.find((node) => node.name === 'entity');
    root.children = [...root.children.filter((node) => node.name !== 'filter'), ...permissionFilters(query, copies)];
    appendJoins(root, joins);
    const every = allJoins(joins);
    const filtered = [{ entity, query, copies }, ...every.filter((join) => join.query)];
    try {
      assertLinkBudget(fetch, {
        limits: this.querySettings().fetchLimits,
        linkBudgetError: this.observed?.fetchLinkBudgetError,
      });
    } catch (error) {
      if (!passesLinkLimit(error)) throw error;
      const generated = filtered.reduce((sum, item) => sum + item.query.permissionLinkCount * (item.copies ?? 1), 0);
      const tables = new Set(filtered.map((item) => this.resolveMapping(item.entity).logicalName));
      const counts = {
        authoredLinkCount: every.length,
        permissionLinkCount: generated,
        totalLinkCount: every.length + generated,
        grantPaths: [...tables].flatMap(
          (name) => this.recordCheckQuery(this.resolveMapping(name), '', identity).grantPaths,
        ),
      };
      throw this.withLimitFinding(error, { table: this.resolveMapping(entity).logicalName, query: counts, note });
    }
    this.reportUncountedLists(
      filtered.map(({ query: item, copies: times = 1 }) => ({
        table: item.table,
        paths: item.globalPermissionGranted ? 0 : item.grantIds.length,
        uncounted: item.unrecorded.map((entry) => ({ ...entry, links: entry.links * times })),
        countedLinks: item.permissionLinkCount * times,
      })),
      report,
      every.length,
    );
  }
  /**
   * The portal checks a read of one row with a query that has a join for each path of the table permissions. Over the join
   * budget that query fails, whichever row is read (recorded 2026-12-23, two runs).
   */
  assertRecordCheckQuery(entity, id, identity = {}, { diagnostic } = {}) {
    if (identity.admin || this.state.settings.permissionMode === 'permissive') return;
    const mapping = this.resolveMapping(entity);
    const query = this.recordCheckQuery(mapping, id, identity);
    try {
      planFetch(parseFetchXml(query.xml), { profile: 'webapi', limits: this.querySettings().fetchLimits });
    } catch (error) {
      if (!passesLinkLimit(error)) throw error;
      const note = ' The portal checks each read of one row with this query, so no row of the table can be read by ID.';
      const refusal = new DataError(
        'An unexpected error occurred while processing the request',
        500,
        'PortalQueryAdmissionFailure',
        { phase: 'native-api-admission' },
      );
      throw this.withLimitFinding(refusal, { table: mapping.logicalName, query, note, diagnostic, cause: error });
    }
  }
  recordCheckQuery(mapping, id, identity) {
    const key = xmlEscapeAttribute(mapping.idColumn);
    return compilePermissionFetchXml(
      `<fetch><entity name="${xmlEscapeAttribute(mapping.logicalName)}"><attribute name="${key}"/><filter type="and"><condition attribute="${key}" operator="eq" value="${xmlEscapeAttribute(String(id))}"/></filter></entity></fetch>`,
      {
        permissions: permissionRules(this),
        identity,
        mappings: this.state.mappings,
        rules: this.rules.bind(this),
        contactPath: observedContactPath(this),
      },
    );
  }
  previewPermissionFetchXml(xml, identity = {}, options = {}) {
    const authoredXml = xml,
      native = !identity.admin && this.observed?.tablePermissionQueryPipeline === 'native-classic';
    xml = this.preparePortalFetchXml(xml, identity, options);
    const preview = compilePermissionFetchXml(xml, {
      permissions: permissionRules(this),
      identity,
      mappings: this.state.mappings,
      rules: this.rules.bind(this),
      contactPath: observedContactPath(this),
      bypass: this.state.settings.permissionMode === 'permissive',
      grantOrder: this.observed?.tablePermissionGrantOrder,
      defaultGlobalDistinct: options.liquidTag !== true,
      forceScopedDistinct: !identity.admin,
      seedAliasesFromAuthoredLinks: native || options.liquidTag === true,
      liquidTag: options.liquidTag === true,
      ...this.linkedPermissionOptions(identity, options),
      ...this.liquidFetchPermissionOptions(options, identity, xml),
    });
    preview.authoredXml = authoredXml;
    return preview;
  }
  fetchXml(xml, identity = {}, options = {}) {
    if (!this.hasOperationContext()) return this.withOperationContext(() => this.fetchXml(xml, identity, options));
    return this.tracedRead(
      'fetchxml',
      this.traces?.enabled && typeof xml === 'string' ? (FETCH_ENTITY.exec(xml)?.[1] ?? null) : null,
      () => xml,
      options,
      () => this.fetchXmlRecords(xml, identity, options),
    );
  }
  fetchXmlRecords(xml, identity = {}, options = {}) {
    return drivePluginIo(this.fetchXmlRecordsSteps(xml, identity, options));
  }
  /* NOSONAR */ *fetchXmlRecordsSteps(xml, identity, options) {
    // Column security of the reading principal on every returned row, link-entity and aliased column included
    // (portal-authorization.mjs maskRow), as get() and query().
    // A condition, order, aggregate or distinct over a column it reads masked is refused first (assertOperands, 0x80041155).
    if (this.portalAuthorization && !options.portalMasked) {
      const root = parseFetchXml(xml).children.find((node) => node.name === 'entity')?.attrs.name;
      if (root)
        this.portalAuthorization.assertOperands(identity, root, {
          portalRequest: options.portalRequest === true,
          fetchXml: xml,
        });
      const result = yield* awaitPluginIo(this.fetchXml(xml, identity, { ...options, portalMasked: true })),
        info = result?.columns;
      const logical = info?.root ?? root;
      const masking = { portalRequest: options.portalRequest === true, fetch: info ?? null, resolved: new Map() };
      if (Array.isArray(result?.entities) && logical)
        result.entities = result.entities.map((row) =>
          this.portalAuthorization.maskRow(identity, logical, row, masking),
        );
      return result;
    }
    const authoredXml = xml;
    if (options.portalRequest === true) xml = this.preparePortalFetchXml(xml, identity, options);
    const authoredFetch = parseFetchXml(xml);
    const entity = authoredFetch.children.find((node) => node.name === 'entity')?.attrs.name;
    if (
      options.portalRequest === true &&
      !options.providerAnswered &&
      entity &&
      !/^(?:true|1)$/i.test(authoredFetch.attrs.aggregate ?? '')
    ) {
      const answered = this.portalProviderAnswer(this.resolveMapping(entity).logicalName);
      if (answered && !answered.single) return this.providerAnsweredFetch(xml, identity, options, answered);
    }
    // Observers may mutate data inside a read transaction before its revision advances.
    // Keep every plugin invocation and discard cached row inputs at that boundary.
    if (
      options.fetchCache &&
      this.pluginPipeline &&
      this.pluginPipelineActive({
        entity,
        operation: 'retrievemultiple',
        bypassCustomPlugins: options.bypassCustomPlugins === true,
        bypassStepIds: options.bypassStepIds,
      })
    ) {
      options.fetchCache.invalidate(this);
      options = { ...options, fetchCache: undefined };
    }
    const nativeAdmission =
      options.portalRequest === true &&
      !identity.admin &&
      this.observed?.tablePermissionQueryPipeline === 'native-classic';
    let linkedPermissionOrdinals = [];
    if (nativeAdmission && options.profile === 'webapi') {
      // The native API checks authored tables and the expanded execution budget
      // before admitting RetrieveMultiple. Liquid admits its expanded query and
      // encounters backend budgets after PreOperation instead.
      let authored;
      try {
        authored = planFetch(authoredFetch, {
          profile: 'webapi',
          limits: this.querySettings().fetchLimits,
          linkBudgetError: this.observed?.fetchLinkBudgetError,
        });
      } catch (cause) {
        if (cause.details?.innerCode === '0x8004430d')
          throw new DataError(
            'An unexpected error occurred while processing the request',
            500,
            'PortalQueryAdmissionFailure',
            { phase: 'native-api-admission' },
          );
        throw cause;
      }
      const mappingOf = new Map(
        [authored.root, ...authored.links].map((node) => [node, this.resolveMapping(node.attrs.name)]),
      );
      const intersects = structuralIntersects(authored, mappingOf);
      const unchecked = new Set(this.uncheckedAnyLinks(authored.fetch, identity, options));
      linkedPermissionOrdinals = authored.links.flatMap((link, index) =>
        intersects.has(link) || unchecked.has(link) ? [] : [index],
      );
      const names = new Set([
        authored.root.attrs.name,
        ...linkedPermissionOrdinals.map((index) => authored.links[index].attrs.name),
      ]);
      if (this.state.settings.permissionMode !== 'permissive')
        for (const name of names)
          if (!this.rules(name, 'read', identity).length)
            throw new DataError('Table permission denies read on ' + name, 403, 'PermissionDenied', {
              operation: 'read',
              table: name,
            });
    }
    // The portal runs every scoped read with distinct="true", also when the author wrote false: a subgrid, Liquid and the
    // Web API returned a row once that two permission paths reach (recorded 2026-10-16 and 2026-12-22).
    // A Web API read and the Liquid tag keep the authored value under a Global grant (recorded 2026-10-16, 2026-12-22).
    const permissionQuery = compilePermissionFetchXml(xml, {
      permissions: permissionRules(this),
      identity,
      mappings: this.state.mappings,
      rules: this.rules.bind(this),
      contactPath: observedContactPath(this),
      // The criterion of a button is asked without the visitor's permission (recorded 2026-12-24, two runs). Its caller
      // may tell the visitor only whether the button is offered.
      bypass: this.state.settings.permissionMode === 'permissive' || options.uncheckedRows === true,
      linkedPermissionOrdinals,
      grantOrder: this.observed?.tablePermissionGrantOrder,
      defaultDistinct: true,
      defaultGlobalDistinct: options.profile !== 'webapi' && options.liquidTag !== true,
      forceScopedDistinct: options.portalRequest === true && !identity.admin,
      seedAliasesFromAuthoredLinks: nativeAdmission || options.liquidTag === true,
      liquidTag: options.liquidTag === true,
      ...this.linkedPermissionOptions(identity, options),
      ...(options.portalRequest === true ? this.liquidFetchPermissionOptions(options, identity, xml) : {}),
    });
    permissionQuery.authoredXml = authoredXml;
    if (options.liquidTag) permissionQuery.diagnostics.push(...inferredFetchTables(authoredFetch, this.state.mappings));
    const forced = permissionQuery.diagnostics.find((entry) => entry.code === 'PERMISSION_QUERY_DISTINCT_FORCED');
    if (forced) options.diagnostic?.({ ...forced, severity: 'info', table: entity });
    // Liquid reports the diagnostics of its result itself.
    for (const entry of permissionQuery.diagnostics)
      if (['PERMISSION_ANY_LINK_UNCHECKED', 'PERMISSION_VIEW_JOIN_UNCHECKED'].includes(entry.code))
        options.reportUncheckedRead?.(entry);
    const result = yield* this.#limitedPermissionFetch(authoredFetch, identity, options, permissionQuery);
    return options.portalRequest === true && options.profile !== 'webapi'
      ? Object.assign(result, {
          permission_granted: permissionQuery.permissionGranted,
          global_permission_granted: permissionQuery.globalPermissionGranted,
          rules_exist: true,
        })
      : result;
  }
  *limitedPermissionFetch(xml, identity, options, permissionQuery) {
    return yield* this.#limitedPermissionFetch(parseFetchXml(xml), identity, options, permissionQuery);
  }
  /** Runs the query of a read; a portal read that a limit refuses reports the finding of its error (reportReadLimit). */
  *#limitedPermissionFetch(fetch, identity, options, permissionQuery) {
    try {
      return yield* awaitPluginIo(this.#executePermissionFetch(fetch, identity, options, permissionQuery));
    } catch (error) {
      if (!options.portalRequest) throw error;
      if (!permissionQuery.permissionLinkCount || !passesLinkLimit(error))
        throw reportReadLimit(error, options.diagnostic);
      const table = fetch.children.find((node) => node.name === 'entity')?.attrs.name;
      // The query of an OData read does not hold the paths of its permissions.
      const grantPaths =
        permissionQuery.grantPaths ?? this.recordCheckQuery(this.resolveMapping(table), '', identity).grantPaths;
      const query = { ...permissionQuery, grantPaths };
      throw this.withLimitFinding(error, { table, query, diagnostic: options.diagnostic });
    }
  }
  executePermissionFetchXml(xml, identity, options, permissionQuery) {
    return this.#executePermissionFetch(parseFetchXml(xml), identity, options, permissionQuery);
  }
  // Only the authored tree is shared. Compiled or rewritten XML must be validated independently.
  #executePermissionFetch(fetch, identity, options, permissionQuery) {
    const entity = fetch.children.find((node) => node.name === 'entity')?.attrs.name;
    const nativeAdmission =
      options.portalRequest === true &&
      !identity.admin &&
      this.observed?.tablePermissionQueryPipeline === 'native-classic';
    const executionOptions = { ...options, permissionQuery };
    if (nativeAdmission && options.profile === 'webapi' && permissionQuery.transport !== 'source-derived-scalar-odata')
      assertPortalFetchXmlTransport(permissionQuery.xml, this.observed?.webApiFetchXmlTransport);
    if (nativeAdmission && options.profile === 'webapi' && permissionQuery.transport !== 'source-derived-scalar-odata')
      planFetch(parseFetchXml(permissionQuery.xml), {
        profile: 'webapi',
        limits: this.querySettings().fetchLimits,
        generatedLinkOrdinals: permissionQuery.generatedLinkOrdinals,
        linkBudgetError: this.observed?.fetchLinkBudgetError,
      });
    const aggregate = /^(?:true|1)$/i.test(fetch.attrs.aggregate ?? '');
    if (
      (nativeAdmission ||
        (permissionQuery.operation ?? 'read') !== 'read' ||
        (options.liquidTag === true && !identity.admin && aggregate)) &&
      options.profile !== 'webapi' &&
      !permissionQuery.permissionGranted
    ) {
      // A denied Liquid root returns its normalized authored XML and an empty
      // result, without a Dataverse invocation or a generated DISTINCT default.
      // A count over no row would still be one row (recorded 2026-12-23, two runs: an aggregate returns none).
      executionOptions.noBackendAdmission = true;
      return Object.assign(this.fetchXmlCore(permissionQuery.xml, identity, executionOptions), {
        entities: [],
        more_records: false,
        paging_cookie: null,
        total_record_count: 0,
        total_record_count_limit_exceeded: false,
        xml: permissionQuery.xml,
        permissionQuery: {
          qualification: permissionQuery.qualification,
          authoredLinkCount: permissionQuery.authoredLinkCount,
          permissionLinkCount: 0,
          totalLinkCount: permissionQuery.authoredLinkCount,
          diagnostics: permissionQuery.diagnostics,
        },
        backendAdmission: 'denied-before-dataverse',
      });
    }
    // Generated-link privileges belong to the compiler's exact structural tree.
    // Never reuse traversal ordinals after an observer inserts, replaces or
    // rearranges authored links. Query value filters at the root can still vary.
    const execute = (source) => {
      const rebound = rebindPermissionQuery(permissionQuery, source);
      const result = executeSdkFetch(this, source, (prepared) =>
        this.fetchXmlCore(prepared, identity, { ...executionOptions, permissionQuery: rebound }),
      );
      return Object.assign(result, {
        xml: nativeAdmission && options.profile !== 'webapi' ? permissionQuery.xml : source,
        executedXml: source,
        permissionQuery: {
          qualification: permissionQuery.qualification,
          authoredLinkCount: permissionQuery.authoredLinkCount,
          permissionLinkCount: permissionQuery.permissionLinkCount,
          totalLinkCount: permissionQuery.totalLinkCount,
          authoredLinkOrdinals: permissionQuery.authoredLinkOrdinals,
          diagnostics: permissionQuery.diagnostics,
        },
      });
    };
    if (
      options.skipPluginRead ||
      !entity ||
      !this.pluginPipeline ||
      !this.pluginPipelineActive({
        entity,
        operation: 'retrievemultiple',
        bypassCustomPlugins: options.bypassCustomPlugins === true,
        bypassStepIds: options.bypassStepIds,
      })
    )
      return options.sdkResult || options.keepsRowKey
        ? execute(permissionQuery.xml)
        : Object.assign(this.fetchXmlCore(permissionQuery.xml, identity, executionOptions), {
            xml: permissionQuery.xml,
            permissionQuery: {
              qualification: permissionQuery.qualification,
              authoredLinkCount: permissionQuery.authoredLinkCount,
              permissionLinkCount: permissionQuery.permissionLinkCount,
              totalLinkCount: permissionQuery.totalLinkCount,
              authoredLinkOrdinals: permissionQuery.authoredLinkOrdinals,
              diagnostics: permissionQuery.diagnostics,
            },
          });
    return this.retrieveMultipleOperation(
      entity,
      identity.admin && options.sdkQuery ? options.sdkQuery : { $type: 'FetchExpression', query: permissionQuery.xml },
      identity,
      (query) => {
        if (identity.admin && options.sdkQuery && sameSdkQuery(query, options.sdkQuery))
          return execute(permissionQuery.xml);
        let source = null;
        if (['QueryExpression', 'QueryByAttribute'].includes(query.$type)) {
          const expression =
            query.$type === 'QueryByAttribute'
              ? {
                  ...query,
                  $type: 'QueryExpression',
                  linkEntities: [],
                  criteria: {
                    operatorName: 'And',
                    filters: [],
                    conditions: (query.attributes ?? []).map((attributeName, index) => ({
                      attributeName,
                      operatorName: 'Equal',
                      values: [query.values?.[index]],
                    })),
                  },
                }
              : query;
          source = queryExpressionToFetch(expression, this);
        } else if (query.$type === 'FetchExpression') source = query.query;
        if (!source || parseFetchXml(source).children.find((node) => node.name === 'entity')?.attrs.name !== entity)
          throw this.reboundPluginQuery(
            query,
            options,
            'A RetrieveMultiple observer cannot change the bound query table or type.',
          );
        return execute(source);
      },
      'entities',
      options.sdkResponseToken,
      { ...options, queryTransport: permissionQuery.transport },
    );
  }
  /* NOSONAR */ fetchXmlCore(xml, identity = {}, options = {}) {
    const tableLimits = this.querySettings().fetchLimits;
    let profile = 'portal';
    if (options.sdkResult === true && options.portalRequest !== true) profile = 'sdk';
    else if (options.profile === 'webapi') profile = 'webapi';
    const planOptions = {
      profile,
      liquid: options.portalRequest === true && options.liquidTag === true && profile !== 'webapi',
      dataverseWebApi: options.dataverseWebApi === true && options.portalRequest !== true,
      addsOrderColumns:
        options.portalRequest === true
          ? options.authoredPortalFetchXml === true || options.liquidTag === true
          : options.dataverseWebApi === true,
      portalFileNames: options.portalRequest === true && options.authoredPortalFetchXml === true,
      preferredPage: options.preferredPage === true,
      noAttributes: options.actionCriterion === true,
      limits: options.noBackendAdmission
        ? {
            ...tableLimits,
            links: Number.MAX_SAFE_INTEGER,
            linksAndFilters: Number.MAX_SAFE_INTEGER,
            conditionsAndLinks: Number.MAX_SAFE_INTEGER,
            linkDepth: Number.MAX_SAFE_INTEGER,
          }
        : tableLimits,
      generatedAnyAllAliases: options.permissionQuery?.generatedAnyAllAliases ?? [],
      generatedLinkOrdinals: options.permissionQuery?.generatedLinkOrdinals ?? [],
      // A direct Dataverse read reports its counts (live cov-fetchxml link.sixteen, link.filter-links-budget).
      linkBudgetError:
        options.dataverseWebApi === true && options.portalRequest !== true
          ? 'reported-counts'
          : this.observed?.fetchLinkBudgetError,
      ...(identity?.dataverse ? { dataverseIdentity: true } : {}),
    };
    // observed portalFetchIdentityOperators "application-user" (hosted F1 DATA-02b): the identity operators of a portal
    // query compare with the site's application user, the principal portal queries run as.
    const applicationUser =
      options.portalRequest === true &&
      !identity?.dataverse &&
      this.observed?.portalFetchIdentityOperators === 'application-user'
        ? this.portalApplicationUserContext(identity)
        : null;
    const buildPlan = () => planFetch(parseFetchXml(xml), planOptions);
    const validated = options.fetchCache
      ? options.fetchCache.plan(JSON.stringify([xml, planOptions]), buildPlan)
      : buildPlan();
    // The check of the tables of the query that runs, after its steps (local-organization-service.mjs fetch).
    options.beforeFetch?.(xml);
    // A visitor who may not read the table gets an empty result without that check (recorded 2026-12-23, two runs).
    if (
      options.portalRequest === true &&
      options.liquidTag === true &&
      options.permissionQuery?.permissionGranted !== false
    )
      assertPortalAggregateOrders(validated);
    // Syntax and admission errors precede table lookup, including an unmapped root. Specialize the validated
    // plan without mutating the render cache; the count attribute has already passed integer validation.
    const rootMapping = this.resolveMapping(validated.root.attrs.name);
    // The backend query of a table whose platform RetrieveMultiple plug-in refuses some queries runs that check
    // (sharepoint-document-table.mjs); a denied portal root never reaches the backend.
    if (!options.noBackendAdmission)
      this.tableReadGuards?.get(rootMapping.logicalName)?.({ fetchRoot: validated.root });
    const elastic = isElastic(rootMapping);
    if (elastic && !options.portalRequest) assertElasticFetch(this, rootMapping, validated, options);
    const count = Number(validated.fetch.attrs.count);
    const plan = elastic
      ? {
          ...validated,
          limits: { ...validated.limits, pageSize: 500, totalRecordCount: 500 },
          pageSize: count ? Math.min(count, 500) : 500,
          totalRecordCountLimit: 500,
        }
      : validated;
    // The portal does not send a Liquid query of a table that the visitor may not read: its count is 0, not -1 (recorded).
    if (plan.liquid && !identity.admin && options.permissionQuery?.permissionGranted === false) plan.returnTotal = true;
    // Native Liquid keeps an omitted returntotalrecordcount omitted in its
    // exposed query and returns -1; no count is injected.
    if (
      options.portalRequest === true &&
      options.profile !== 'webapi' &&
      options.permissionQuery &&
      this.observed?.tablePermissionQueryPipeline === 'native-classic' &&
      plan.fetch.attrs.returntotalrecordcount == null
    )
      plan.returnTotal = false;
    // Web API $count=true counts the matching rows like returntotalrecordcount.
    if (options.returnTotal === true && plan.top == null && !plan.aggregate) plan.returnTotal = true;
    const permissionLinkNodes = new Set(
      (options.permissionQuery?.generatedLinkOrdinals ?? []).map((index) => plan.links[index]).filter(Boolean),
    );
    const nativeBackend =
      options.portalRequest === true &&
      this.observed?.tablePermissionQueryPipeline === 'native-classic' &&
      options.permissionQuery?.permissionGranted;
    let rawQueryNodes = nativeBackend ? this.nativeQueryNodes(plan, permissionLinkNodes, identity, options) : undefined;
    const unchecked = this.uncheckedLinks(plan, permissionLinkNodes, identity, options);
    // Recorded for a signed-in contact only: for any other visitor the rows stay checked (checksForAnonymous).
    if (options.permissionQuery?.opensRoot && !isAnonymous(identity)) unchecked.push(plan.root);
    if (unchecked.length) rawQueryNodes = new Set([...(rawQueryNodes ?? []), ...unchecked]);
    // The pairs of a many-to-many join of a view are read whole only where that is recorded.
    const openView = unchecked.length ? this.openViewLinks(plan.root, identity, options) : null;
    const openPairs = new Set(unchecked.filter((link) => openView?.get(link)));
    // An OData filter beside the FetchXML names its columns outside the plan.
    const columnReads = () => (options.rootODataFilter ? null : fetchColumnReads(plan, rootMapping.logicalName));
    // The platform adds a subgrid's parent link itself, so its table needs no grant of the visitor.
    const parentLink = gridParentOf(plan, options.gridParent)?.link;
    const backendLinks = parentLink ? new Set([...permissionLinkNodes, parentLink]) : permissionLinkNodes;
    const ctx = this.queryContext(identity, {
      ...options,
      permissionLinkNodes: backendLinks,
      joinedParentGrants: this.joinedParentGrants(plan, identity, options),
      rawQueryNodes,
      columnReads,
    });
    // Scalar OData adapters also execute FetchXML internally. Only the authored
    // Liquid and portal API inputs qualify for portal FetchXML value rules.
    const portalAuthoredFetch =
      options.portalRequest === true &&
      (options.liquidTag === true || options.authoredPortalFetchXml === true) &&
      !plan.dataverseIdentity;
    const visibleRow = this.portalAuthorization?.rowReader?.(identity) ?? ((_logical, row) => row);
    // The column security of the caller, which a Dataverse Web API or SDK read passes; a visitor's is ctx.hiddenColumn.
    const callerMask = options.portalRequest === true ? null : (options.backendRowsMask ?? null);
    // A lookup's virtual name column (<lookup>name, <lookup>yominame) reads the referenced row's current name, in
    // conditions and orders as in the projection (contact ParentCustomerIdName is a readable column, Microsoft Learn contact
    // table reference): in authored portal FetchXML, through the visitor's column security, and in every query that is not a
    // portal request (SDK, plug-in and store queries). Portal scalar OData translated to FetchXML keeps stored values.
    let lookupNames = null;
    if (portalAuthoredFetch) lookupNames = visibleRow;
    else if (options.portalRequest !== true) lookupNames = (_logical, row) => row;
    const lookupDisplays = new Map();
    const lookupDisplayField = (mapping, attribute) => {
      const key = `${mapping.logicalName}\u0000${attribute}`;
      if (!lookupDisplays.has(key))
        lookupDisplays.set(key, this.fetchLookupDisplayField(mapping, attribute, options.metadata));
      return lookupDisplays.get(key);
    };
    const answer = executeFetch(plan, {
      mapping: (name) => this.resolveMapping(name),
      // A Web API $filter sent with fetchXml is ANDed to the root's rows (dataverse-records.mjs fetchXmlPage).
      rootRowFilter: options.rootODataFilter
        ? compileODataPredicate(
            parseODataExpression(options.rootODataFilter, { dialect: 'dataverse', nativeSyntax: true }),
            rootMapping,
            ctx,
          )
        : undefined,
      relationships: ctx.relationships,
      nativeGridIntersection: options.nativeGridIntersection,
      gridParent: options.gridParent,
      // An outer join to the virtual table of web roles leaves its columns empty, for an administrator too (recorded
      // 2026-12-31, two runs). An inner join was not recorded.
      readableRows: (logical, node, ...more) =>
        options.noBackendAdmission || (logical === 'mspp_webrole' && node?.name === 'link-entity' && isOuterLink(node))
          ? []
          : ctx.readRows(logical, node, ...more),
      noBackendAdmission: options.noBackendAdmission === true,
      // The portal writes the permission of a many-to-many target into the target's link and nothing into the link of the
      // intersect table, so an outer join keeps the pair (recorded 2026-12-23, two runs).
      openStructuralEdges: portalAuthoredFetch && this.readsByStandardModel(options),
      openGridPairs: openPairs,
      nativeLiquidStructuralEndpoints:
        portalAuthoredFetch && nativeBackend && options.liquidTag === true && profile === 'portal',
      omitLookupDisplayProjection:
        portalAuthoredFetch && this.observed?.portalFetchLookupDisplayProjection === 'omit-scalars',
      typedNullInequality: portalAuthoredFetch || options.portalRequest !== true,
      // A null that a computed column or Dataverse field security produced is not a stored null (fetchxml-engine.mjs ne).
      canMatchStoredNull: (mapping, row, attribute) =>
        !this.computedColumns(mapping.logicalName)?.has(attribute) &&
        (callerMask !== null ||
          this.portalAuthorization?.canReadRawColumn(
            identity,
            mapping.logicalName,
            attribute,
            row[mapping.idColumn],
          ) !== false),
      // Recorded for Dataverse Web API and SDK queries. A visitor under enhanced authorization follows the same rule.
      hiddenColumn: (mapping, attribute) =>
        callerMask
          ? (callerMask(mapping.logicalName)?.hiddenColumn?.(attribute) ?? null)
          : (ctx.hiddenColumn?.(mapping, attribute) ?? null),
      permissionLink: (node) => permissionLinkNodes.has(node),
      // A portal puts the parents of a Parent permission, and a many-to-many scope, into the query as links of the root.
      rootHasPermissionLink:
        options.portalRequest === true &&
        this.rules(rootMapping.logicalName, 'read', identity).some(
          (rule) => rule.scope === 'parent' || rule.identityRelationship,
        ),
      reportHierarchyJoin: this.reportHierarchyJoin,
      permissionTerminalConditions: options.permissionQuery?.generatedTerminalConditions ?? [],
      nativePagingCookies:
        options.portalRequest === true && this.observed?.tablePermissionQueryPipeline === 'native-classic',
      tableRows: (logical) => this.tableRows(logical, { readOnly: this.readsOnly }),
      datasourceRows: (source, logical) => this.readDatasourceRows(source, logical, identity, plan, options),
      definition: lookupNames
        ? (logical, attribute) =>
            ctx.definition(logical, attribute) ??
            (lookupDisplayField(this.resolveMapping(logical), attribute) ? { dataverseType: 'nvarchar' } : undefined)
        : ctx.definition,
      column: lookupNames
        ? (logical, attribute) =>
            lookupDisplayField(this.resolveMapping(logical), attribute) ? 'known' : ctx.column(logical, attribute)
        : ctx.column,
      lookupDisplayField: lookupNames
        ? (mapping, attribute) => {
            const field = lookupDisplayField(mapping, attribute);
            return field ? (row) => this.currentLookupDisplay(row, mapping.logicalName, field, lookupNames) : null;
          }
        : undefined,
      sortable: (logical, attribute) => this.sortableColumn(logical, attribute),
      concealedColumn: this.concealedColumnOf(identity, options),
      allowAggregateNameOrder: options.allowAggregateNameOrder,
      lookupName: ctx.lookupName,
      identity: applicationUser ? { ...identity, portalApplicationUser: applicationUser } : identity,
      settings: ctx.settings,
      now: ctx.now,
      platformLanguageCode: options.platformLanguageCode,
      equalRows: options.fetchCache
        ? (rows, column, value) => options.fetchCache.equalRows(rows, column, value)
        : undefined,
    });
    // Column security of an SDK caller's rows, before a RetrieveMultiple step or the SDK types read them.
    options.projectAnswer?.(answer);
    return answer;
  }
  /** Whether an OData read of a visitor orders by a column whose stored value the visitor may not see. */
  ordersByConcealed(ctx, mapping, order, options) {
    const concealed = this.concealedColumnOf(ctx.identity, { portalRequest: options.portalRequest });
    return (
      Boolean(concealed) &&
      order.some(({ path }) =>
        concealed(
          this.pathMapping(ctx, mapping, path.slice(0, -1)).logicalName,
          path.at(-1).replace(/^_(.+)_value$/, '$1'),
        ),
      )
    );
  }
  /**
   * (table, column) => whether the caller of a FetchXML read may not see the stored values of a column: the test of a Dataverse
   * Web API or SDK read (options.concealedColumn), of a visitor, or of both.
   */
  concealedColumnOf(identity, options) {
    const visitor = this.portalAuthorization?.concealedColumn?.(identity, {
      portalRequest: options.portalRequest === true,
    });
    const caller = options.concealedColumn;
    if (!visitor || !caller) return visitor ?? caller;
    return (logical, column) => caller(logical, column) || visitor(logical, column);
  }
  /**
   * The error of a RetrieveMultiple whose plug-in rebound its query to another table. Hosted session F1 (DATA-01e, two runs,
   * Liquid and the portal Web API): a PreOperation plug-in that replaced a portal query with a QueryExpression on a virtual
   * table failed in the backend's SQL execution of the bound table (Web API 500 9004010D, cdscode 0x80044150; Liquid
   * "Exception has been thrown by the target of an invocation."). Any other rebind, and every non-portal one, has no
   * native evidence and stays the local 501 LocalPluginQueryUnsupported with `message`.
   */
  reboundPluginQuery(query, options, message) {
    let target = null;
    if (['QueryExpression', 'QueryByAttribute'].includes(query?.$type)) target = query.entityName;
    else if (query?.$type === 'FetchExpression')
      try {
        target = parseFetchXml(query.query).children.find((node) => node.name === 'entity')?.attrs.name ?? null;
      } catch {
        target = null;
      }
    if (
      options?.portalRequest === true &&
      target &&
      this.recordPipeline?.virtualProviders?.status(this.resolveMapping(target).logicalName)?.virtual
    )
      return new DataError('Generic SQL error.', 500, 'PluginQueryBackendFailure', { innerCode: '0x80044150' });
    return new DataError(message, 501, 'LocalPluginQueryUnsupported');
  }
  /**
   * { userId, businessUnitId } of the principal a portal query runs as (portal-authorization.mjs readerUser: the site's
   * application user in the standard model, the mapped user in the enhanced one). Before the application user exists its id
   * is null and its business unit is the organization's root business unit, where the site creates it.
   */
  portalApplicationUserContext(identity) {
    const user = this.portalAuthorization?.readerUser?.(identity) ?? null;
    const unit =
      scalar(user?.businessunitid) ??
      this.tableRows('businessunit').find((row) => scalar(row.parentbusinessunitid) == null)?.businessunitid ??
      null;
    return { userId: user?.systemuserid ?? null, businessUnitId: unit };
  }
  readDatasourceRows(source, logical, identity, plan, options) {
    const rows =
      (identity?.dataverse ? this.datasourceRows?.(source, logical, identity, { plan, options }) : undefined) ?? [];
    const kept = options.backendRowsFilter
      ? rows.filter((row) => options.backendRowsFilter(logical, row) === true)
      : rows;
    const mask = options.backendRowsMask?.(logical);
    return mask ? kept.map(mask) : kept;
  }
}

function boundedInt(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new DataError(`${name} must be a non-negative integer`);
  return n;
}
function project(row, select) {
  if (!select || select === '*') return clone(row);
  const out = new Map();
  for (const key of Array.isArray(select) ? select : splitTop(select)) {
    out.set(key, field(row, key) ?? null);
    if (key.startsWith('_') && key.endsWith('_value')) {
      const lookup = row[key.slice(1, -6)];
      if (lookup && typeof lookup === 'object' && own(lookup, 'id')) {
        out.set(key + formattedAnnotation, lookup.name ?? '');
        if (lookup.logical_name) out.set(key + lookupAnnotation, lookup.logical_name);
      }
    }
  }
  return Object.fromEntries(out);
}

/** Reports a lookup bind whose link names the entity set of another table; Dataverse accepts it without a trace. */
export function reportBindSet(store, mapping, navigation, named, expected) {
  if (named.logicalName === expected.logicalName) return;
  store.onFinding?.({
    code: 'BIND_ENTITY_SET_UNEXPECTED',
    severity: 'warning',
    table: mapping.logicalName,
    navigation,
    entitySet: named.entitySet,
    expectedEntitySet: expected.entitySet,
    message:
      `${navigation}@odata.bind on ${mapping.logicalName} names the entity set ${named.entitySet}, but the lookup points to ` +
      `${expected.entitySet}. Dataverse reads the ID in ${expected.entitySet} and ignores the name.`,
  });
}

// Internal synchronous UpsertMultiple classification scope. Only the record handler's
// closed classification callback may use this bridge; arbitrary callbacks can mutate rows.
const upsertLookupScopes = new WeakMap();
const upsertMethods = [
  'findByKey',
  'tableRows',
  'virtualTable',
  'querySettings',
  'fiscalSettings',
  'fieldDefinition',
  'resolveMapping',
  'findIndexedKeyRow',
  'rowKeyIndex',
  'dropRowKeyIndex',
];
const upsertDescriptors = new Map(
  ['state', ...upsertMethods].map((name) => [name, Object.getOwnPropertyDescriptor(DataStore.prototype, name)]),
);
const upsertProviders = new Map(
  ['virtualTables', 'expiryFilter', 'observed'].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(DataStore.prototype, name),
  ]),
);
const upsertPrototypeParent = Object.getPrototypeOf(DataStore.prototype);
const upsertPrototypeDescriptors = Object.getOwnPropertyDescriptors(DataStore.prototype);
const upsertPrototypeKeys = Reflect.ownKeys(upsertPrototypeDescriptors);
const ownData = (object, name) => {
  const descriptor = Object.getOwnPropertyDescriptor(object, name);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor : null;
};
function inertUpsertGraph(root, budget) {
  const seen = new WeakSet(),
    pending = [root];
  while (pending.length) {
    const value = pending.pop();
    if (value === null || value === undefined || ['string', 'number', 'boolean', 'bigint'].includes(typeof value))
      continue;
    if (typeof value !== 'object' || utilTypes.isProxy(value)) return false;
    if (seen.has(value)) continue;
    seen.add(value);
    if (!visitInertUpsertObject(value, pending, budget)) return false;
  }
  return true;
}
function visitInertUpsertObject(value, pending, budget) {
  const prototype = Object.getPrototypeOf(value);
  if (Array.isArray(value) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    return false;
  const array = Array.isArray(value);
  const length = array ? Object.getOwnPropertyDescriptor(value, 'length').value : 0;
  // Refuse large arrays before allocating their list of keys.
  if (array && length > budget.remaining) return false;
  const keys = Reflect.ownKeys(value);
  budget.remaining -= keys.length;
  if (budget.remaining < 0 || (array && keys.length - 1 !== length)) return false;
  return enqueueInertUpsertProperties(value, keys, pending);
}
function enqueueInertUpsertProperties(value, keys, pending) {
  for (const name of keys) {
    if (
      Array.isArray(value) &&
      name !== 'length' &&
      (typeof name !== 'string' || !/^(?:0|[1-9]\d*)$/.test(name) || Number(name) >= 4294967295)
    )
      return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return false;
    if (typeof name === 'symbol') return false;
    pending.push(descriptor.value);
  }
  return true;
}
function isAsciiString(value) {
  if (typeof value !== 'string') return false;
  for (let index = 0; index < value.length; index++) if (value.codePointAt(index) > 0x7f) return false;
  return true;
}
function sameUpsertPrototype() {
  if (Object.getPrototypeOf(DataStore.prototype) !== upsertPrototypeParent) return false;
  const prototypeKeys = Reflect.ownKeys(DataStore.prototype);
  if (prototypeKeys.length !== upsertPrototypeKeys.length) return false;
  for (const name of upsertPrototypeKeys) {
    const expected = upsertPrototypeDescriptors[name];
    const actual = Object.getOwnPropertyDescriptor(DataStore.prototype, name);
    if (
      !actual ||
      actual.value !== expected.value ||
      actual.get !== expected.get ||
      actual.set !== expected.set ||
      actual.writable !== expected.writable ||
      actual.enumerable !== expected.enumerable ||
      actual.configurable !== expected.configurable
    )
      return false;
  }
  return true;
}
function sameUpsertMethodDescriptors(store) {
  for (const [name, expected] of upsertDescriptors) {
    if (Object.getOwnPropertyDescriptor(store, name)) return false;
    const actual = Object.getOwnPropertyDescriptor(DataStore.prototype, name);
    if (!actual || actual.value !== expected.value || actual.get !== expected.get || actual.set !== expected.set)
      return false;
  }
  for (const [name, expected] of upsertProviders) {
    const actual = Object.getOwnPropertyDescriptor(DataStore.prototype, name);
    if (
      actual?.value !== expected?.value ||
      actual?.get !== expected?.get ||
      actual?.set !== expected?.set ||
      Boolean(actual) !== Boolean(expected)
    )
      return false;
  }
  return true;
}
function isStandardUpsertStore(store) {
  if (
    !store ||
    typeof store !== 'object' ||
    utilTypes.isProxy(store) ||
    Object.getPrototypeOf(store) !== DataStore.prototype
  )
    return false;
  if (!sameUpsertPrototype()) return false;
  return sameUpsertMethodDescriptors(store);
}
function findScopedUpsertKey({ store, rows, names, kinds, collation, literal, name, matches }) {
  const scoped = upsertLookupScopes.get(store);
  if (
    scoped?.active &&
    scoped.rows === rows &&
    names.length === 1 &&
    names[0] === scoped.key &&
    kinds[scoped.key] === 'string' &&
    typeof collation === 'string'
  ) {
    let cached = scoped.indexes.get(name);
    if (!cached) {
      cached = new RowKeyIndex(rows, keySegmentOf(names, collation, kinds), { work: workOf(store) });
      scoped.indexes.set(name, cached);
    }
    if (!cached.linear) {
      const [position] = cached.get(JSON.stringify(literal));
      if (position === undefined) return { used: true, row: undefined };
      const row = rows[position];
      if (row !== undefined && matches(row)) return { used: true, row };
      return { used: false };
    }
  }
  return { used: false };
}
// The state without the rows of other tables, which no lookup of this one reads: an organization's security and message
// tables outweigh most requests.
function inertUpsertState(state, logical, budget) {
  const plain = (value) =>
    value &&
    typeof value === 'object' &&
    !utilTypes.isProxy(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
  const tables = plain(state) && ownData(state, 'tables')?.value;
  const rows = plain(tables) && ownData(tables, logical)?.value;
  // A paged table is a proxy of the store's own over JSON records: eligibleUpsertRows reads all it needs to check.
  const paged = Boolean(rows && pagedRecordsOf(rows));
  if (!rows || (utilTypes.isProxy(rows) && !paged) || !Array.isArray(rows)) return false;
  // Checking what a lookup reads must not cost more than the scans the index replaces.
  budget.remaining += budget.targets * rows.length;
  return (
    Reflect.ownKeys(state).every((name) => {
      const entry = ownData(state, name);
      return typeof name === 'string' && entry && (name === 'tables' || inertUpsertGraph(entry.value, budget));
    }) &&
    (paged || inertUpsertGraph(rows, budget))
  );
}
function eligibleUpsertGraphs(store, stateSlot, mapping, targets, texts, budget) {
  const observed = Object.getOwnPropertyDescriptor(store, 'observed');
  if (observed && (!Object.hasOwn(observed, 'value') || !inertUpsertGraph(observed.value, budget))) return null;
  const state = stateSlot.value;
  if (
    !inertUpsertGraph(mapping, budget) ||
    !inertUpsertState(state, mapping?.logicalName, budget) ||
    !inertUpsertGraph(targets, budget) ||
    !inertUpsertGraph(texts, budget)
  )
    return null;
  return state;
}
function eligibleUpsertKey(texts) {
  let key;
  for (const text of texts) {
    if (typeof text !== 'string') return null;
    let parts;
    try {
      parts = parseKeySegment(text);
    } catch {
      return null;
    }
    if (!parts) return null;
    const names = Object.keys(parts);
    if (names.length !== 1 || !isAsciiString(parts[names[0]]) || !/^[^=]+=\s*'/.test(text)) return null;
    const name = names[0];
    if (!/^[a-z][a-z0-9_]*$/.test(name) || name.endsWith('_value') || (key !== undefined && key !== name)) return null;
    key = name;
  }
  return key ?? null;
}
function eligibleUpsertRows(state, mapping, key) {
  const source = ownData(state.mappings, mapping.logicalName)?.value;
  const rows = ownData(state.tables, mapping.logicalName)?.value;
  if (!source || !Array.isArray(rows) || !source.fields || !ownData(source.fields, key)) return null;
  const definition = ownData(source.fields, key).value;
  if (
    !definition ||
    typeof (definition.dataverseType ?? definition.type) !== 'string' ||
    fieldKind(definition) !== 'string'
  )
    return null;
  // An array that got here holds data properties only (inertUpsertState).
  for (const row of readRecordValues(rows)) {
    if (!row || typeof row !== 'object') return null;
    const value = ownData(row, key),
      id = ownData(row, mapping.idColumn);
    // A row without a value in the key column answers no key; the index leaves it out.
    if (value?.value != null && !isAsciiString(value.value)) return null;
    if (!id || typeof id.value !== 'string') return null;
  }
  return rows;
}
function upsertLookupEligibility(store, mapping, targets, texts) {
  if (!isStandardUpsertStore(store)) return null;
  const stateSlot = ownData(store, '_state'),
    isolated = ownData(store, 'isolatedCount');
  if (!stateSlot || isolated?.value !== 0 || transactionFrameOf(store)) return null;
  // Every organization has an expiry filter and every site a table provider. Neither changes the rows of a table that is
  // not theirs, and a lookup that reads other rows than these leaves the index (findScopedUpsertKey).
  for (const name of ['virtualTables', 'expiryFilter']) {
    const d = Object.getOwnPropertyDescriptor(store, name);
    if (d && !Object.hasOwn(d, 'value')) return null;
  }
  // Limit visited descriptors by batch size and reject oversized arrays before enumeration.
  if (!Array.isArray(texts) || utilTypes.isProxy(texts) || Object.getPrototypeOf(texts) !== Array.prototype)
    return null;
  const textLength = Object.getOwnPropertyDescriptor(texts, 'length').value;
  if (textLength < 32) return null;
  const budget = { remaining: 1024 * textLength, targets: textLength };
  const state = eligibleUpsertGraphs(store, stateSlot, mapping, targets, texts, budget);
  if (!state || state.state != null || state.tableRows != null || !state.tables || !state.mappings) return null;
  if (!Array.isArray(targets) || !Array.isArray(texts) || texts.length !== targets.length) return null;
  const key = eligibleUpsertKey(texts);
  if (!key) return null;
  if (
    !mapping ||
    typeof mapping !== 'object' ||
    typeof mapping.logicalName !== 'string' ||
    typeof mapping.idColumn !== 'string' ||
    isElastic(mapping)
  )
    return null;
  const rows = eligibleUpsertRows(state, mapping, key);
  if (rows === null) return null;
  return { rows, key, indexes: new Map(), active: true };
}
export function withUpsertClassificationIndex(store, mapping, targets, texts, classify) {
  // Even a rejected nested scope must not observe an outer scope's cached answers.
  const previous = upsertLookupScopes.get(store);
  // A nested callback could invalidate the outer guard. Resume it disabled.
  if (previous) previous.active = false;
  upsertLookupScopes.delete(store);
  try {
    const scope = upsertLookupEligibility(store, mapping, targets, texts);
    if (scope) upsertLookupScopes.set(store, scope);
    return classify();
  } finally {
    upsertLookupScopes.delete(store);
    if (previous) upsertLookupScopes.set(store, previous);
  }
}
