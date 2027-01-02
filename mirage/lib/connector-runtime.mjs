// Connector runtime: one seam that resolves a flow action (or another caller) to a local connection and invokes a provider.
//
// Resolution chain (each failed hop is a coded error, never an implicit success):
//   action host.{apiId, operationId, connectionName}
//     -> workflow properties.connectionReferences[connectionName].connection.connectionReferenceLogicalName
//     -> connectionreference row (connectionreferencelogicalname) -> connectionid
//     -> project connections[connectionid] -> { connector, provider, principal, settings }
//     -> provider.invoke(request, context)
// An action without a connection reference (the built-in Http action) uses connections[<connectorId>] when declared,
// otherwise the connector's built-in provider. A per-flow principal (pack flowIdentities) overrides a connection principal; the
// principal of the trigger's connection (triggerProfile) serves only an action that names no connection.
//
// Results use the flow output envelope { statusCode, headers?, body, nextLink? }. Diagnostics never carry parameter
// values, URLs, headers or bodies.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import http from './node-builtins.mjs';
import { keepIdleConnections } from './idle-connections.mjs';
import { DataError } from './data-error.mjs';
import { compileDefinition, markConnectorDataverseSpan, validateDefinition } from './connector-definition.mjs';
import { OUTBOX_OPERATIONS, outboxMessage } from './connector-outbox.mjs';
import { isLoopbackUrl, loopbackFetch } from './dataverse-webhooks.mjs';
import { runOwned } from './dataverse-transaction-context.mjs';
import { DEAD_LETTER_SUFFIX } from './message-bus.mjs';
import { contentBytes, contentFields } from './service-bus-message.mjs';
import { connectorPartyBody, isOwnParties } from './dataverse-activity-parties.mjs';
import { localOrganizationService, validateServiceProfile } from './local-organization-service.mjs';
import { expandedLink, FETCH_EXPAND_MANY, withFetchColumns } from './dataverse-fetch-options.mjs';
import { parseDataverseTop } from './dataverse-top.mjs';
import { EMPTY_SELECT } from './dataverse-route-options.mjs';
import { parseFetchXml, xmlSpacing } from './fetchxml-engine.mjs';
import { parseExpand, parseSelect } from './odata-query.mjs';
import { isElastic, samePartition } from './dataverse-elastic.mjs';
import { scalar } from './dataverse-values.mjs';
import { createWebApiFormatter, shapeOwnerAnnotations } from './webapi-format.mjs';
import { httpRow, linkNavigations } from './dataverse-json-response.mjs';
import { contextUrl } from './dataverse-url.mjs';
import { registerSettingParser } from './setting-parser-registry.mjs';
import { CONNECTION_REFERENCE, connectionsSettingParser } from './connection-settings.mjs';
import { registerPackExport } from './pack-exports.mjs';
import { createScheduler, MAX_TIMER_DELAY, stampMs, storeScheduler } from './runtime-clock.mjs';
import {
  applyResponsePolicies,
  assertContinuationOrigin,
  buildContinuation,
  buildRequest,
  OAUTH_FLOWS,
  rewrite,
  scriptRuns,
} from './custom-connector.mjs';
import { createScriptHost, SDK_MISSING, UNTRUSTED } from './custom-connector-script.mjs';
import { flowVault } from './flow-vault.mjs';
import { packFlowActions } from './flow-actions.mjs';
import { effectiveEnvironmentVariables } from './secret-resolver.mjs';
import { recordHttpError, statusFromHttp } from './trace-store.mjs';
import { stringifyExactJson } from './exact-numeric.mjs';
import { contentText, headerValue, isContentObject, readContent, sendContent } from './http-content.mjs';
import { cloneStateData } from './state-clone.mjs';
import { sentHeaders } from './sent-header-names.mjs';

// Own properties only, for the maps keyed by flow-author, connector or request text: a name such as constructor, __proto__
// or toString is then not found, and a write defines that name as data instead of replacing a prototype.
const ownValue = (map, key) => (map && Object.hasOwn(map, key) ? map[key] : null);
const setOwn = (map, key, value) => {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
  return value;
};

export const DATAVERSE_CONNECTOR = 'shared_commondataserviceforapps';
const CODES = {
  ConnectorNotConfigured: 501,
  ConnectorNotSimulated: 501,
  ConnectionNotBound: 409,
  ConnectionUnauthorized: 401,
  PermissionDenied: 403,
  OperationUnsupported: 501,
  ProviderUnavailable: 503,
  ProviderTimeout: 504,
  ProviderFailed: 502,
};
const connectorError = (code, message) => new DataError(message, CODES[code], code);
// noAnswer: { kind, host? }, why an Http or connector action of a flow got no answer (flow-template-errors.mjs httpActionFailure).
const fail = (code, message, noAnswer) => {
  throw Object.assign(connectorError(code, message), noAnswer && { noAnswer });
};
// The span error of a provider's own exception (connector-runtime invoke): its code (else the mapped one), message and cause.
const providerFailure = (error, mapped, secure) => ({
  code: typeof error?.code === 'string' && error.code ? error.code : mapped.code,
  message: (!secure && (typeof error === 'string' ? error : error?.message)) || mapped.message,
  status: mapped.status,
  ...(!secure && error?.cause && typeof error.cause === 'object'
    ? { cause: { code: error.cause.code ?? error.cause.name ?? 'Error', message: String(error.cause.message ?? '') } }
    : {}),
});
// The span error of a provider answer of 400 or more: its body's error code and message (an OData/ARM { error: { code,
// message } } or a flat { code, message }); a sealed call (secure) keeps only the status.
function answerError(answer, secure) {
  const status = answer.statusCode,
    body = answer.body;
  let inner = null;
  if (body && typeof body === 'object') inner = body.error && typeof body.error === 'object' ? body.error : body;
  const generic = { code: 'Http' + status, message: `The connector answered status ${status}.` };
  if (secure || !inner) return generic;
  return {
    code: typeof inner.code === 'string' && inner.code ? inner.code : generic.code,
    message: typeof inner.message === 'string' && inner.message ? inner.message : generic.message,
  };
}
const same = (a, b) => a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase();
const isMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// Rows of a paged table are facades that native cloning refuses.
const clone = (value) => (value === undefined ? null : cloneStateData(value));

/** The connector id at the end of an action apiId (`/providers/Microsoft.PowerApps/apis/<id>`). */
export const connectorOf = (apiId) =>
  String(apiId ?? '')
    .split('/')
    .findLast(Boolean) ?? '';
/** The connection reference logical name a flow's connectionReferences entry names, or null. */
export const referenceOf = (connectionReferences, connectionName) => {
  const entry = connectionName == null ? null : connectionReferences?.[connectionName];
  return entry?.connection?.connectionReferenceLogicalName ?? entry?.connectionReferenceLogicalName ?? null;
};

const capability = (
  name,
  { level = 'behaviour', operations, requires = [], principal = 'none', stateOwner = 'none', lifecycle = 'per-call' },
) => ({
  name,
  version: 1,
  kind: 'provider',
  level,
  operations: [...operations],
  requires,
  principal,
  stateOwner,
  lifecycle,
});

// ---- built-in providers

// The Dataverse connector operations and
// their parameter keys: one table read by the provider and by the flow interpreter's allowlist (flow-runtime.mjs), so the
// inspect and invoke paths accept the same parameters. item: whether `item/<column>` keys carry row values. A row write also
// takes the whole row as one expression in `item` (recorded 2027-01-01, two runs, for "Add a new row").
// Every record operation runs through the SDK service of the flow's principal (local-organization-service.mjs), which writes
// and reads through the organization's internal entries (store.recordPipeline); nothing here writes the store directly.
// Out of scope (listed in the capability record at inventory): GetRelevantRows (no relevance search), PerformBackgroundOperation,
// the *WithOrganization variants (other environments) and InvokeMCP*.
const FULL_METADATA = 'x-ms-odata-metadata-full';
export const DATAVERSE_OPERATION_SPEC = Object.freeze({
  CreateRecord: { parameters: ['entityName', 'item', FULL_METADATA], item: true, level: 'behaviour' },
  // Native "Upsert a row": updates the row with this id, or creates it with this id when it does not exist.
  UpdateRecord: { parameters: ['entityName', 'recordId', 'item', FULL_METADATA], item: true, level: 'behaviour' },
  // Native "Update a row": the row must exist (NotFound otherwise).
  UpdateOnlyRecord: { parameters: ['entityName', 'recordId', 'item', FULL_METADATA], item: true, level: 'behaviour' },
  DeleteRecord: { parameters: ['entityName', 'recordId', 'partitionId'], level: 'behaviour' },
  GetItem: { parameters: ['entityName', 'recordId', '$select', 'partitionId', FULL_METADATA], level: 'behaviour' },
  // fetchXml runs through the SDK service's secured fetch(); $expand reads each related table through the SDK service
  // (grants, predicates, the Web API read projection); pages of 5,000 rows continue through $skiptoken / @odata.nextLink.
  ListRecords: {
    parameters: [
      'entityName',
      '$select',
      '$filter',
      '$orderby',
      '$top',
      '$expand',
      'fetchXml',
      '$skiptoken',
      FULL_METADATA,
    ],
    level: 'behaviour',
  },
  AssociateEntities: {
    parameters: ['entityName', 'recordId', 'associationEntityRelationship', '@odata.id'],
    level: 'behaviour',
  },
  DisassociateEntities: {
    parameters: ['entityName', 'recordId', 'associationEntityRelationship', '$id'],
    level: 'behaviour',
  },
  GetEntityFileImageFieldContent: {
    parameters: ['entityName', 'recordId', 'fileImageFieldName', 'size'],
    level: 'contract',
  },
  UpdateEntityFileImageFieldContent: {
    parameters: ['entityName', 'recordId', 'fileImageFieldName', 'item', 'x-ms-file-name'],
    level: 'contract',
  },
  PerformBoundAction: { parameters: ['entityName', 'actionName', 'recordId'], item: true, level: 'contract' },
  PerformUnboundAction: { parameters: ['actionName'], item: true, level: 'contract' },
  // The ChangeSet scope (flow-runtime.mjs): its Create/Update/Upsert/Delete requests in one SDK savepoint.
  ExecuteChangeset: { parameters: ['requests'], level: 'behaviour' },
});
const DATAVERSE_OPERATIONS = Object.keys(DATAVERSE_OPERATION_SPEC);
export const CHANGESET_OPERATIONS = Object.freeze(['CreateRecord', 'UpdateRecord', 'UpdateOnlyRecord', 'DeleteRecord']);
/** The parameter keys an operation accepts: { allowed(key) } from DATAVERSE_OPERATION_SPEC, or null for an unknown operation. */
export function dataverseParameters(operationId) {
  const spec = Object.hasOwn(DATAVERSE_OPERATION_SPEC, operationId) ? DATAVERSE_OPERATION_SPEC[operationId] : null;
  return spec && { allowed: (key) => spec.parameters.includes(key) || (spec.item === true && key.startsWith('item/')) };
}
const PARTY_FIELD = 'activitypointer_activity_parties';
/**
 * The own fields (`item/<name>`) of a row action that its operation does not define, so the flow cannot be turned on, whatever the
 * value is (recorded 2027-01-01, two runs each): related rows of "Add a new row", "Update a row" and "Upsert a row", and a column
 * that the table does not have of "Add a new row". The parties of an activity have a field, under the name of the base table only.
 * A table that no source has tells nothing. Answers { related, columns }.
 */
function unknownFields(store, operationId, parameters) {
  const table = ROW_WRITES.has(operationId) && store ? dataverseLogicalName(store, parameters?.entityName) : null;
  if (!table) return { related: [], columns: [] };
  const relationships = store.relationshipsFor(store.resolveMapping(table), { admin: true, dataverse: true });
  const names = Object.keys(parameters)
    .filter((key) => key.startsWith('item/'))
    .map((key) => key.slice(5));
  const fields = withoutPartyField(relationships, table, names);
  const isRelated = (name) => Object.hasOwn(relationships, name);
  const unknown =
    operationId === 'CreateRecord' ? (store.recordPipeline?.unknownPropertiesInternal?.(table, fields) ?? []) : [];
  const shown = (name) => `item/${name}`;
  return { related: fields.filter(isRelated).map(shown), columns: unknown.map(shown) };
}
/** The names of a row without the "Activity Parties" field, for an activity that has one. */
export const withoutPartyField = (relationships, table, names) =>
  isOwnParties(Object(relationships[`${table}_activity_parties`]))
    ? names.filter((name) => name !== PARTY_FIELD)
    : names;
// A related row URL (@odata.id / $id): relative (`x_items(<id>)`, `/api/data/v9.2/x_items(<id>)`) or on a loopback origin
// (this local organization). Any other origin is refused: the row of another organization is never related here.
export function relatedRow(store, value) {
  const bad = (message) => {
    throw new DataError(message, 400, 'LocalFlowExpression');
  };
  if (typeof value !== 'string' || !value) bad('The related row URL is missing.');
  let path = value;
  if (/^https?:/i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      bad('The related row URL is invalid.');
    }
    if (!isLoopbackUrl(url.href) && url.origin !== organizationOrigin(store))
      bad('The related row URL names another organization; only this local organization is related.');
    path = url.pathname;
  }
  const match = /(?:^|\/)([a-z_]\w*)\(\{?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\}?\)\/?$/i.exec(path);
  if (!match) bad('The related row URL must end with <entity set>(<row id>).');
  return { logicalName: store.resolveMapping(match[1]).logicalName, id: match[2].toLowerCase() };
}
const LIST_PAGE = 5000;
// ListRecords $expand: each expanded navigation reads its table once through the SDK service (explicit read grants and their
// predicates, the Web API read projection), then attaches the rows whose `to` column matches the parent's `from` column;
// the parent's $select applies after the match. A many-to-many navigation needs its intersect rows: 501.
// ponytail: one read of the whole related table per navigation and page; a keyed SDK read when related tables grow large.
function expandRows(store, service, entity, rows, specs, select) {
  const mapping = store.resolveMapping(entity),
    relationships = store.relationshipsFor(mapping, { dataverse: true });
  for (const spec of specs) {
    const rel = expandedRelationship(relationships, spec.navigation, mapping);
    const query = Object.fromEntries(
      [
        ['$filter', spec.filter],
        ['$orderby', spec.orderby],
      ].filter(([, v]) => v != null),
    );
    const targets = service.query(rel.entity, query).value;
    // Retain the join keys before the nested projection drops lookup columns or their companion partition IDs.
    const targetMapping = store.resolveMapping(rel.entity);
    const keys = targets.map((target) => joinKey(target, rel.to, targetMapping, mapping, rel.many !== false));
    const targetsById = groupById(keys);
    expandRows(store, service, rel.entity, targets, spec.expand, spec.select);
    for (const row of rows) {
      const from = joinKey(row, rel.from, mapping, targetMapping, rel.many === false);
      let linked = (from.id == null ? [] : (targetsById.get(String(from.id).toLowerCase()) ?? []))
        .filter((i) => samePartition(keys[i].partition, from.partition))
        .map((i) => targets[i]);
      if (spec.top != null) linked = linked.slice(0, Number(spec.top));
      row[spec.navigation] = rel.many === false ? (linked[0] ?? null) : linked;
    }
  }
  if (select && select !== '*')
    rows.splice(
      0,
      rows.length,
      ...rows.map((row) =>
        selected(
          mapping,
          row,
          select,
          specs.map((s) => s.navigation),
        ),
      ),
    );
}
// The indexes of the join keys by their id without case, in order, so a parent finds its rows without reading every one.
function groupById(keys) {
  const groups = new Map();
  for (const [index, { id }] of keys.entries()) {
    if (id == null) continue;
    const key = String(id).toLowerCase(),
      group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  }
  return groups;
}
function joinKey(row, name, mapping, other, lookup) {
  const value = row[name];
  let partition;
  if (lookup && isElastic(other)) partition = row[`${name}pid`] ?? value?.partitionid;
  if (!lookup && isElastic(mapping)) partition = row.partitionid;
  return { id: scalar(value), partition };
}
/** The relationship that `$expand` of a flow action reads; refuses one that is not there and one that Mirage does not run. */
export function expandedRelationship(relationships, navigation, mapping) {
  const rel = Object.hasOwn(relationships, navigation) ? relationships[navigation] : null;
  if (!rel) throw new DataError(`No relationship ${navigation} on ${mapping.logicalName}.`, 400, 'LocalFlowExpression');
  if (rel.intersect)
    throw new DataError(
      `Expanding the many-to-many relationship ${navigation} is not run by local flow actions.`,
      501,
      'LocalFlowUnsupported',
    );
  return rel;
}
// A selected lookup property (_<name>_value) names the stored lookup column <name>.
const lookupColumn = (name) => /^_(.+)_value$/.exec(name)?.[1] ?? name;
const identityColumns = (mapping) => (isElastic(mapping) ? [mapping.idColumn, 'partitionid'] : [mapping.idColumn]);
function includeRowIdentity(mapping, select) {
  const columns = typeof select === 'string' ? parseSelect(select) : null;
  if (!columns) return select;
  for (const key of identityColumns(mapping)) if (!columns.includes(key)) columns.push(key);
  return columns.join(',');
}
const selected = (mapping, row, select, navigations) => {
  const keep = new Set([
    ...parseSelect(select).flatMap((name) => [name, lookupColumn(name)]),
    ...identityColumns(mapping),
    ...navigations,
  ]);
  return Object.fromEntries(Object.entries(row).filter(([key]) => keep.has(key.split('@')[0])));
};
// The rows of the Dataverse connector's answers and of its row trigger's body are Dataverse Web API rows, as the connector
// returns them (Microsoft Learn power-automate/dataverse get-row-id and list-rows; power-apps/developer/data-platform webapi
// web-api-properties#lookup-properties and query/select-columns#include-formatted-values-in-results): lookup, owner and
// customer columns as _<name>_value with their lookuplogicalname, associatednavigationproperty and FormattedValue
// annotations, choice, state and status columns as integers with a FormattedValue, the table id column and the row's
// @odata.etag. The shared Web API formatter (webapi-format.mjs) shapes the stored-shape row the SDK service answered, after
// that service's read projection (column security, computed columns); FetchXML rows keep the Web API FetchXML shape.
// What each action answers was recorded 2027-01-01, two runs: addresses name the organization and the version of the Web API
// that the connector uses, v9.1, and v9.2 for "Update a row" (UpdateOnlyRecord). A connector can also run without a listening
// Dataverse host; its addresses then have no host.
const ROW_VERSION = 'v9.1',
  UPDATED_ROW_VERSION = 'v9.2';
const organizationOrigin = (store) => store.recordPipeline?.organizationApi?.webOrigin ?? '';
const withoutEmptyColumns = (row) => {
  const empty = new Set(Object.keys(row).filter((key) => !key.includes('@') && row[key] === null));
  return Object.fromEntries(Object.entries(row).filter(([key]) => !empty.has(key.split('@')[0])));
};
// The navigations that a row links: of a whole row all, of selected columns those of its lookups, and what it expands.
function rowNavigations(store, mapping, row, expand, select) {
  const relationships = mapping.relationships ?? {},
    columns = parseSelect(select);
  if (!columns || columns.includes('*'))
    return store.recordPipeline?.linkedNavigationsInternal?.(mapping.logicalName) ?? Object.keys(relationships);
  const lookups = Object.keys(row).flatMap((key) => {
    const column = /^_(.+)_value$/.exec(key)?.[1];
    if (!column) return [];
    const named = Object.keys(relationships).find(
      (name) => relationships[name].many === false && relationships[name].from === column,
    );
    return row[`${key}@Microsoft.Dynamics.CRM.associatednavigationproperty`] ?? named ?? [];
  });
  return new Set([...lookups, ...expand.map((spec) => spec.navigation)]);
}
function dataverseConnectorRows(store, full = false, version = ROW_VERSION) {
  const origin = organizationOrigin(store),
    fullRowContext = { headers: { accept: 'application/json;odata.metadata=full' }, origin, version };
  const settings = store.state?.settings ?? {};
  const readFields = store.recordPipeline?.readFields;
  // The columns of a table are asked for each value of a row. Shaping an answer is synchronous and writes nothing, so they
  // are read once per table for one answer; the next one reads them again.
  let answerFields = null;
  const answered = (shape) => {
    if (answerFields) return shape();
    answerFields = new Map();
    try {
      return shape();
    } finally {
      answerFields = null;
    }
  };
  const columnsOf =
    readFields &&
    ((logical) => {
      if (!answerFields) return readFields(logical);
      if (!answerFields.has(logical)) answerFields.set(logical, readFields(logical));
      return answerFields.get(logical);
    });
  const formatter = createWebApiFormatter({
    store,
    metadata: columnsOf,
    formatting: { ...settings, currencySymbol: settings.currencySymbol ?? '$' },
  });
  const owned = (out) => {
    shapeOwnerAnnotations(out);
    return out;
  };
  const readDefinition = (mapping, key) => store.fieldDefinition(mapping.logicalName, key, columnsOf);
  const annotate = (row, mapping, expand, select) => {
    // Keep the connector's values. The Web API also converts numbers to HTTP serialization tokens.
    const annotated = httpRow(fullRowContext, mapping, { ...row }, readDefinition);
    for (const key of Object.keys(annotated)) if (key.includes('@odata.')) row[key] = annotated[key];
    if (row['@odata.id']) linkNavigations(row, row['@odata.id'], rowNavigations(store, mapping, row, expand, select));
  };
  const present = (row, mapping, expand, select) => {
    if (full) annotate(row, mapping, expand, select);
    // The partition participates in the ETag and row address even when the caller omitted it from $select.
    if (isElastic(mapping) && parseSelect(select)?.includes('partitionid') === false) delete row.partitionid;
    const relationships = mapping.relationships ?? {};
    for (const spec of expand) {
      const value = row[spec.navigation];
      const relationship = relationships[spec.navigation];
      if (!value || !relationship) continue;
      const target = formatter.mappingFor(relationship.entity);
      for (const item of Array.isArray(value) ? value : [value]) present(item, target, spec.expand ?? [], spec.select);
    }
    return row;
  };
  const shapedRow = (entity, value, expand, select) => {
    const mapping = formatter.mappingFor(entity);
    const row = owned(formatter.formatEntity(value, mapping, { etag: true, expand }));
    return present(row, mapping, expand, select);
  };
  const row = (entity, value, expand = [], select) =>
    value == null || typeof value !== 'object' ? value : answered(() => shapedRow(entity, value, expand, select));
  // The body of an action that answers one row. A whole row leaves its empty columns out; `created` is the answer of an
  // upsert that created its row, which lists them as null. Not recorded: an empty column that $select names, null here.
  const body = (entity, value, { select, created = false } = {}) => {
    const { entitySet, logicalName } = formatter.mappingFor(entity),
      columns = parseSelect(select);
    let answer = row(entity, value, [], select);
    if (created) {
      const names = store.recordPipeline?.rowPropertiesInternal?.(logicalName) ?? [];
      answer = { ...Object.fromEntries(names.map((name) => [name, null])), ...answer };
    } else if (!columns) answer = withoutEmptyColumns(answer);
    const shape = entitySet + (columns ? `(${columns.join(',')})` : '') + '/$entity';
    return { '@odata.context': contextUrl(origin, version, shape), ...answer };
  };
  return {
    row,
    body,
    /** The body of an action that wrote a row: what synchronous steps wrote to it after the write is in it. */
    written: (entity, value, options) => body(entity, clone(store.currentRow(entity, value)), options),
    rows: (entity, values, expand, select) => answered(() => values.map((value) => row(entity, value, expand, select))),
    fetched: (answer) =>
      answer.columns
        ? answered(() => answer.entities.map((entry) => owned(formatter.formatFetchRow(entry, answer.columns))))
        : answer.entities,
  };
}
/** One row of a Dataverse connector answer or row trigger body (dataverseConnectorRows). */
export const dataverseConnectorRow = (store, entity, row) => dataverseConnectorRows(store).row(entity, row);
// The SDK service writes through the organization's internal entries (store.recordPipeline): a flow Dataverse action runs
// the Web API write rules on the asynchronous pipeline (createAsync/updateAsync/removeAsync): its synchronous plug-in steps
// and service endpoint posts are awaited in process, and its record hooks finish before the action answers.
// Relate/unrelate use the service's associateAsync/disassociateAsync: with an organization it runs
// store.recordPipeline.associateInternal / disassociateInternal (asynchronous drive, write hooks) with the explicit-grant check
// and plug-in stages as its write (plugin-association.mjs executeAssociationAsync); without one, executeAssociationAsync alone,
// so a synchronous service endpoint step's post is awaited in process. Files and bound/unbound actions need organization entries
// (store.recordPipeline.fileContentInternal, executeMessageInternal); without them they answer OperationUnsupported (501).
// The span operation of a Dataverse connector call (docs/design/tracing.md span model, D-R3-9): the canonical Dataverse
// verb. UpdateRecord ("Update a row") is an update; when it created the missing row its span says so with created: true.
const DATAVERSE_SPAN_OPERATION = Object.freeze({
  CreateRecord: 'create',
  UpdateRecord: 'update',
  UpdateOnlyRecord: 'update',
  DeleteRecord: 'delete',
  GetItem: 'retrieve',
  ListRecords: 'retrievemultiple',
  AssociateEntities: 'associate',
  DisassociateEntities: 'disassociate',
  GetEntityFileImageFieldContent: 'retrieve',
  UpdateEntityFileImageFieldContent: 'update',
  ExecuteChangeset: 'changeset',
});
// The logical name of a connector entityName (an entity set name), or null when it names no table.
function dataverseLogicalName(store, entityName) {
  if (typeof entityName !== 'string') return null;
  try {
    return store.resolveMapping(entityName, { readOnly: true }).logicalName ?? null;
  } catch {
    return null;
  }
}
// The full-level input of a Dataverse connector span: the written values (item and item/<column> parameters) as item, the
// other parameters (table, record id, query options, FetchXML, action name) as they are.
function dataverseInput(p) {
  const item = {},
    rest = {};
  for (const [key, value] of Object.entries(p))
    if (key === 'item' && isMap(value)) {
      for (const [column, cell] of Object.entries(value)) setOwn(item, column, cell);
    } else if (key.startsWith('item/')) setOwn(item, key.slice(5), value);
    else setOwn(rest, key, value);
  return Object.keys(item).length ? { ...rest, item } : rest;
}
// A column named __proto__ is refused as an invalid name, as constructor and prototype already are (data.mjs safeName): a
// row write would otherwise set a prototype instead of a column.
function refuseProtoColumn(values) {
  if (Object.hasOwn(values, '__proto__'))
    throw new DataError('Invalid entity or field name: __proto__', 400, 'InvalidRequest');
  return values;
}
// What a Dataverse connector answer says: its status, the written or read row's id, and the row count of a list.
function dataverseFacts(store, entity, answer) {
  const body = answer?.body,
    rows = Array.isArray(body?.value) ? body.value : null;
  let id = null;
  if (!rows && isMap(body) && entity)
    try {
      const value = body[store.resolveMapping(entity).idColumn];
      id = value == null ? null : String(value);
    } catch {
      id = null;
    }
  let rowCount = null;
  if (rows) rowCount = rows.length;
  else if (Array.isArray(body?.responses)) rowCount = body.responses.length;
  return {
    statusCode: answer?.statusCode ?? null,
    id,
    rowCount,
    ...(rows ? { moreRecords: Boolean(answer?.nextLink ?? body?.['@odata.nextLink']) } : {}),
  };
}

function updateDataverseRecord(service, store, entity, p, values, rows) {
  let exists = true;
  try {
    service.get(entity, p.recordId);
  } catch (error) {
    if (error.code !== 'NotFound') throw error;
    exists = false;
  }
  if (exists)
    return service
      .updateAsync(entity, p.recordId, values)
      .then((row) => ({ statusCode: 200, body: rows.written(entity, row) }));
  return service
    .createAsync(entity, { ...values, [store.resolveMapping(entity).idColumn]: p.recordId }, { upsert: true })
    .then((row) => ({ statusCode: 201, body: rows.written(entity, row, { created: true }) }));
}

// $select lookup properties (_<name>_value) read their lookup column; the answer names it _<name>_value again.
/** The columns that "Get a row by ID" reads, or undefined for all of them. Refuses what is no list of names. */
export function itemColumns({ $select }) {
  if ($select != null && typeof $select !== 'string')
    throw new DataError('GetItem select columns require a comma-separated string.', 400, 'LocalFlowExpression');
  return parseSelect($select)?.map(lookupColumn);
}
function getDataverseItem(service, entity, p, rows) {
  const selected = itemColumns(p);
  return {
    statusCode: 200,
    body: rows.body(
      entity,
      service.get(
        entity,
        p.recordId,
        selected ? { allColumns: false, columns: selected } : undefined,
        p.partitionId != null ? { partitionId: p.partitionId } : {},
      ),
      { select: p.$select },
    ),
  };
}

function withoutFetchPage(attrs) {
  const valuePattern = /\s*=\s*(["'])[^"']*\1/y;
  for (const match of attrs.matchAll(/page/gi)) {
    if (match.index === 0 || !/\s/.test(attrs[match.index - 1])) continue;
    valuePattern.lastIndex = match.index + 4;
    const value = valuePattern.exec(attrs);
    if (!value) continue;
    let start = match.index;
    while (start > 0 && /\s/.test(attrs[start - 1])) start--;
    return attrs.slice(0, start) + attrs.slice(match.index + 4 + value[0].length);
  }
  return attrs;
}
// A comment can contain another fetch tag. Change only the opening tag that the XML reader found.
function fetchPage(xml, page) {
  const root = parseFetchXml(xml);
  if (root.attrs.top != null) return xml;
  const { start, contentStart } = xmlSpacing.get(root);
  const end = contentStart - (xml[contentStart - 2] === '/' ? 2 : 1);
  const attrs = withoutFetchPage(xml.slice(start + '<fetch'.length, end));
  return `${xml.slice(0, start)}<fetch${attrs} page="${page}"${xml.slice(end)}`;
}
// A many-to-one expansion beside FetchXML is an outer link. The SDK read checks grants for every linked table.
function fetchExpansion(store, entity, expand) {
  if (!expand) return '';
  const mapping = store.resolveMapping(entity);
  const relationships = store.relationshipsFor(mapping, { dataverse: true });
  const links = parseExpand(expand).map((item) => {
    const relationship = expandedRelationship(relationships, item.navigation, mapping);
    if (relationship.many !== false)
      throw new DataError(FETCH_EXPAND_MANY, 400, 'InvalidQuery', { innerCode: '0x80060888' });
    return expandedLink(store, item, relationship, lookupColumn);
  });
  return links.join('');
}

/** Check the options before reading rows. Return the combined query for a FetchXML read, or null for OData alone. */
export function checkListQuery(store, entity, p) {
  // The connector sends the options to the Web API, which refuses an unknown name (recorded for $filter 2026-12-24, two runs).
  const options = ['$filter', '$orderby', '$top', '$select', '$expand'].filter((key) => (p[key] ?? '') !== '');
  store.recordPipeline?.checkCollectionOptionsInternal?.(
    entity,
    Object.fromEntries(options.map((key) => [key, p[key]])),
  );
  if (p.fetchXml == null) return null;
  // List rows uses the Web API rules beside FetchXML (recorded 2027-01-02, two runs).
  if (p.$select === '' && !p.$expand)
    throw new DataError(EMPTY_SELECT, 400, 'InvalidQuery', { innerCode: '0x80060888' });
  const xml = withFetchColumns(String(p.fetchXml), {
    orderby: p.$orderby,
    links: fetchExpansion(store, entity, p.$expand),
    select: p.$select,
    columnOf: lookupColumn,
  });
  return {
    xml,
    options: { rootODataFilter: p.$filter, dataverseWebApi: options.length > 0 },
    top: parseDataverseTop(p.$top),
  };
}
function listDataverseRecords(store, service, entity, p, shape) {
  const page = p.$skiptoken == null ? 1 : Number(/pagenumber="(\d+)"/.exec(String(p.$skiptoken))?.[1]);
  /* NOSONAR: operand can be NaN or undefined, the negated test differs */ if (!(page >= 1))
    throw new DataError('The skip token is not one a List rows answer issued.', 400, 'LocalFlowExpression');
  const answer = (rows, more, rest = {}) => {
    const cookie = `<cookie pagenumber="${page + 1}" />`;
    const link = more ? `${store.resolveMapping(entity).entitySet}?$skiptoken=${encodeURIComponent(cookie)}` : null;
    return {
      statusCode: 200,
      body: { ...rest, value: rows, ...(link ? { '@odata.nextLink': link } : {}) },
      ...(link ? { nextLink: link } : {}),
    };
  };
  const query = checkListQuery(store, entity, p);
  if (query) {
    const fetched = service.fetch(fetchPage(query.xml, page), query.options);
    const rows = shape.fetched(fetched);
    if (query.top == null) return answer(rows, fetched.more_records === true);
    // The FetchXML plan caps the requested count at the table's page size (500 on elastic tables).
    const remaining = Math.max(0, query.top - (page - 1) * fetched.columns.pageSize);
    return answer(rows.slice(0, remaining), fetched.more_records === true && remaining > rows.length);
  }
  const q = {};
  for (const key of ['$filter', '$orderby', '$top', ...(p.$expand ? [] : ['$select'])])
    if (p[key] !== undefined) q[key] = p[key];
  if (q.$select != null) q.$select = includeRowIdentity(store.resolveMapping(entity), q.$select);
  const { value: all, ...rest } = service.query(entity, q);
  const rows = all.slice((page - 1) * LIST_PAGE, page * LIST_PAGE);
  const expand = p.$expand ? parseExpand(p.$expand) : [];
  if (p.$expand) expandRows(store, service, entity, rows, expand, p.$select);
  return answer(shape.rows(entity, rows, expand, p.$select), all.length > page * LIST_PAGE, rest);
}

function associateDataverseEntities(store, service, operationId, entity, p) {
  const related = relatedRow(store, operationId === 'AssociateEntities' ? p['@odata.id'] : p.$id);
  return service[operationId === 'AssociateEntities' ? 'associateAsync' : 'disassociateAsync'](
    entity,
    String(p.recordId ?? ''),
    { $type: 'Relationship', schemaName: p.associationEntityRelationship },
    {
      $type: 'EntityReferenceCollection',
      values: [{ $type: 'EntityReference', logicalName: related.logicalName, id: related.id }],
    },
  ).then(() => ({ statusCode: 204, body: {} }));
}

// The file columns and the messages of the organization open transactions of their own. In a flow run that joined its
// caller's transaction they join it too, and they do not wait for the change slot: its holder can wait for this run.
const inRun = (store, fn) =>
  store.inTransaction?.() && store.joinTransaction ? runOwned(() => store.joinTransaction(fn)) : fn();

function runDataverseFileAction(store, operationId, context, entity, p, notWired) {
  const entry = store.recordPipeline?.fileContentInternal;
  if (typeof entry !== 'function') notWired('A Dataverse file or image column action');
  return inRun(store, () =>
    entry({
      principal: context.principal,
      operation: operationId === 'GetEntityFileImageFieldContent' ? 'download' : 'upload',
      entity,
      id: p.recordId,
      column: p.fileImageFieldName,
      size: p.size ?? null,
      content: p.item ?? null,
      fileName: p['x-ms-file-name'] ?? null,
    }),
  );
}

function runDataverseBoundAction(store, operationId, context, entity, p, values, notWired) {
  const entry = store.recordPipeline?.executeMessageInternal;
  if (typeof entry !== 'function') notWired('A Dataverse bound or unbound action');
  return inRun(store, () =>
    entry({
      principal: context.principal,
      // The designer exports the namespace-qualified name; messages are registered by their bare names.
      name: p.actionName.replace(/^Microsoft\.Dynamics\.CRM\./i, ''),
      target: operationId === 'PerformBoundAction' ? { entity, id: p.recordId } : null,
      parameters: values,
    }),
  );
}

/** Refuses the requests of a changeset that are no list of row writes. */
export function assertChangeset(requests) {
  if (
    !Array.isArray(requests) ||
    !requests.length ||
    requests.some((request) => !isMap(request) || !CHANGESET_OPERATIONS.includes(request.operationId))
  )
    throw new DataError(
      'A changeset holds only Add, Update, Upsert and Delete row requests.',
      400,
      'LocalFlowExpression',
    );
}
function executeDataverseChangeset(store, service, p, context, run) {
  const requests = p.requests;
  assertChangeset(requests);
  return store
    .sdkMutationAsync(async () => {
      store.promoteRowTransaction();
      const joined = store.pluginInTransaction;
      store.pluginInTransaction = true;
      try {
        const responses = [];
        for (const request of requests)
          responses.push({
            name: request.name ?? null,
            ...(await run(service, request.operationId, request.parameters ?? {}, context)),
          });
        return responses;
      } finally {
        store.pluginInTransaction = joined;
      }
    })
    .then((responses) => ({ statusCode: 200, body: { responses } }));
}

function traceDataverseCall(traces, operationId, p, context, call, store, entity) {
  return traces.wrap(
    {
      kind: 'dataverse',
      name: `${operationId}${entity ? ' ' + entity : ''}`,
      module: 'dataverse',
      operation: DATAVERSE_SPAN_OPERATION[operationId] ?? 'action',
      entity,
      recordId: p.recordId == null ? null : String(p.recordId),
      attributes: {
        operationId,
        connector: 'commondataserviceforapps',
        ...(p.fetchXml != null ? { query: 'fetchxml' } : {}),
        ...(p.actionName ? { message: String(p.actionName) } : {}),
      },
      ...(context.secure ? {} : { input: () => dataverseInput(p) }),
    },
    (span) => {
      markConnectorDataverseSpan(span);
      const answered = (answer) => {
        const facts = dataverseFacts(store, entity, answer);
        if (facts.id && !span.recordId) span.setEntity(span.entity, facts.id);
        span.set({
          statusCode: facts.statusCode,
          ...(facts.rowCount == null ? {} : { rowCount: facts.rowCount }),
          ...(operationId === 'UpdateRecord' && facts.statusCode === 201 ? { created: true } : {}),
        });
        if (!context.secure) span.output(() => facts);
        return answer;
      };
      const answer = call();
      return typeof answer?.then === 'function' ? answer.then(answered) : answered(answer);
    },
  );
}

function invokeDataverseFlow(store, diagnostic, run, { operationId, parameters, nextLink }, context) {
  if (!context.principal)
    throw new DataError(
      'Dataverse flow actions require an explicit project backend identity/security profile.',
      409,
      'LocalBackendIdentityRequired',
    );
  const spec = dataverseParameters(operationId);
  const p = nextLink
    ? { ...parameters, $skiptoken: new URL(nextLink, 'http://localhost/').searchParams.get('$skiptoken') }
    : (parameters ?? {});
  if (!spec) throw new DataError('Unsupported local Dataverse flow operation.', 501, 'LocalFlowUnsupported');
  for (const key of Object.keys(p))
    if (!spec.allowed(key))
      throw new DataError(`Unsupported Dataverse parameter ${operationId}/${key}.`, 501, 'LocalFlowUnsupported');
  const call = () =>
    run(localOrganizationService(store, context.principal, undefined, { diagnostic }), operationId, p, context);
  const traces = store?.traces;
  if (!traces?.enabled) return call();
  const entity = dataverseLogicalName(store, p.entityName);
  return traceDataverseCall(traces, operationId, p, context, call, store, entity);
}

const DATAVERSE_READS = new Set(['GetItem', 'ListRecords']),
  ROW_WRITES = new Set(['CreateRecord', 'UpdateRecord', 'UpdateOnlyRecord']),
  ORGANIZATION_REQUESTS = new Set([
    'GetEntityFileImageFieldContent',
    'UpdateEntityFileImageFieldContent',
    'PerformBoundAction',
    'PerformUnboundAction',
  ]);
const NAMES = {
  entityName: 'Dataverse action entityName is missing.',
  actionName: 'The action name is missing.',
  associationEntityRelationship: 'The relationship name is missing.',
};
/** Refuses a Dataverse action without the table, message or relationship that its operation is about. */
export function assertNamed(operationId, parameters) {
  const named = {
    entityName: !['PerformUnboundAction', 'ExecuteChangeset'].includes(operationId),
    actionName: ['PerformBoundAction', 'PerformUnboundAction'].includes(operationId),
    associationEntityRelationship: ['AssociateEntities', 'DisassociateEntities'].includes(operationId),
  };
  for (const [name, message] of Object.entries(NAMES))
    if (named[name] && (typeof parameters[name] !== 'string' || !parameters[name]))
      throw new DataError(message, 400, 'LocalFlowExpression');
}
/** Whether an operation writes a row from its item fields. */
export const writesRow = (operationId) => ROW_WRITES.has(operationId);
/** Refuses a whole row (`item`) of a row write that is no object. */
export function assertRowItem(operationId, parameters) {
  if (writesRow(operationId) && Object.hasOwn(parameters, 'item') && !isMap(parameters.item))
    throw new DataError('The item of a row action must be an object.', 400, 'LocalFlowExpression');
}
function dataverseProvider(store, diagnostic) {
  const notWired = (what) => {
    throw new DataError(
      `${what} needs the organization's in-process entry, which this runtime does not provide.`,
      501,
      'OperationUnsupported',
    );
  };
  const run = (service, operationId, p, context) => {
    const entity = p.entityName;
    assertNamed(operationId, p);
    assertRowItem(operationId, p);
    const written = refuseProtoColumn({
      ...(isMap(p.item) ? p.item : {}),
      ...Object.fromEntries(
        Object.entries(p)
          .filter(([k]) => k.startsWith('item/'))
          .map(([k, v]) => [k.slice(5), v]),
      ),
    });
    const table = ROW_WRITES.has(operationId) ? dataverseLogicalName(store, entity) : null;
    const values = table ? connectorPartyBody(store, table, written) : written;
    // A row that "Add a new row" gets with a name that the table does not have (recorded 2027-01-01, two runs).
    if (table && operationId === 'CreateRecord') {
      const relationships = store.relationshipsFor(store.resolveMapping(table), { admin: true, dataverse: true });
      const names = withoutPartyField(relationships, table, Object.keys(values));
      store.recordPipeline?.assertPropertiesInternal?.(table, names);
    }
    // An action that does not set the option answers as with Yes, whether its flow reads the metadata or not (recorded
    // 2027-01-01, two runs).
    // FetchXML has its own projection independent of this setting.
    const full = p[FULL_METADATA] ?? true;
    if (typeof full !== 'boolean')
      throw new DataError('Return Full Metadata requires a boolean.', 400, 'LocalFlowExpression');
    const rows = dataverseConnectorRows(
      store,
      full,
      operationId === 'UpdateOnlyRecord' ? UPDATED_ROW_VERSION : ROW_VERSION,
    );
    switch (operationId) {
      // Row writes run on the asynchronous pipeline (a flow action is not nested inside a plug-in): a synchronous service
      // endpoint step's post is awaited in process, so Mirage keeps serving while it waits and an in-process receiver answers.
      case 'CreateRecord':
        return service
          .createAsync(entity, values)
          .then((row) => ({ statusCode: 201, body: rows.written(entity, row) }));
      case 'UpdateOnlyRecord':
        return service
          .updateAsync(entity, p.recordId, values)
          .then((row) => ({ statusCode: 200, body: rows.written(entity, row) }));
      case 'UpdateRecord': {
        return updateDataverseRecord(service, store, entity, p, values, rows);
      }
      case 'DeleteRecord':
        return service
          .removeAsync(entity, p.recordId, p.partitionId != null ? { partitionId: p.partitionId } : {})
          .then(() => ({ statusCode: 204, body: {} }));
      case 'GetItem': {
        return getDataverseItem(service, entity, p, rows);
      }
      case 'ListRecords': {
        // 5,000 rows per page; without the pagination setting the answer carries
        // @odata.nextLink, whose skip token ($skiptoken) the next List rows call passes back.
        // Assumed: the skip token's format (a paging cookie with the page number) and the nextLink's host (relative here).
        return listDataverseRecords(store, service, entity, p, rows);
      }
      case 'AssociateEntities':
      case 'DisassociateEntities': {
        return associateDataverseEntities(store, service, operationId, entity, p);
      }
      case 'GetEntityFileImageFieldContent':
      case 'UpdateEntityFileImageFieldContent': {
        return runDataverseFileAction(store, operationId, context, entity, p, notWired);
      }
      case 'PerformBoundAction':
      case 'PerformUnboundAction': {
        return runDataverseBoundAction(store, operationId, context, entity, p, values, notWired);
      }
      case 'ExecuteChangeset': {
        // One SDK savepoint: a failed request rolls back every earlier request of the changeset. The savepoint is promoted to
        // a full state copy because each request is itself a nested SDK call whose row journal ends with it.
        // ponytail: O(state) copy per changeset; a nested row journal in DataStore.sdkMutation would make it O(rows written).
        // Each request joins that savepoint (pluginInTransaction) instead of committing on its own.
        return executeDataverseChangeset(store, service, p, context, run);
      }
      default:
        throw new DataError('Unsupported local Dataverse flow operation.', 501, 'LocalFlowUnsupported');
    }
  };
  return {
    id: 'dataverse',
    connectors: [DATAVERSE_CONNECTOR],
    operations: DATAVERSE_OPERATIONS,
    capability: capability('dataverse', {
      operations: [
        ...DATAVERSE_OPERATIONS.map((name) => ({ name, level: DATAVERSE_OPERATION_SPEC[name].level })),
        ...['GetRelevantRows', 'PerformBackgroundOperation', 'InvokeMCP'].map((name) => ({ name, level: 'inventory' })),
      ],
      requires: ['store'],
      principal: 'required',
      stateOwner: 'store',
    }),
    invoke(request, context) {
      // Tracing (docs/design/tracing.md): one dataverse span per call, under the connector span. Its store reads (pre-images,
      // projections) and the organization's internal entries it drives open none of their own (data.mjs COVERED_READS,
      // dataverse-records.mjs traced), so a changeset or an upsert is one span too.
      // Module dataverse with the canonical operation (D-R3-9), so module/operation/entity filters find flow writes; the
      // connector span above it stays module connectors. At level full the written values and the query are its input and
      // { statusCode, id, rowCount, moreRecords } its output (none for a sealed run: context.secure).
      const call = () => invokeDataverseFlow(store, diagnostic, run, request, context);
      // An action of a flow run is a request of its own (flow-runtime.mjs flowCommit). Files and messages commit as any
      // request for them does, in the organization's entry.
      if (!context.commit || ORGANIZATION_REQUESTS.has(request.operationId)) return call();
      return DATAVERSE_READS.has(request.operationId) ? store.readOperation(call) : context.commit(call);
    },
  };
}

// URL rewrites (custom-connector.mjs): the longest matching prefix wins, applied before the loopback check.
export { rewrite };
function appendHttpQueries(url, queries) {
  try {
    const parsed = new URL(url);
    for (const [key, value] of Object.entries(queries)) parsed.searchParams.append(key, contentText(value));
    return parsed.href;
  } catch {
    fail('ProviderFailed', 'The http request uri is invalid.', { kind: 'uri' });
  }
}
// The Http action request: method, uri, headers, body, queries (nextLink replaces uri for later pages, on the uri's host
// only: assertContinuationOrigin, the rule custom connector pages use).
/* NOSONAR */ function httpRequest({ parameters, nextLink }, settings) {
  const p = parameters ?? {};
  let raw = p.uri ?? p.url;
  if (typeof raw !== 'string' || !raw) fail('ProviderFailed', 'The http request uri is missing.');
  if (nextLink)
    try {
      raw = assertContinuationOrigin(nextLink, raw, settings?.rewrites).href;
    } catch (error) {
      fail(CODES[error.code] ? error.code : 'ProviderFailed', error.message);
    }
  let url = rewrite(raw, settings?.rewrites);
  if (!nextLink && isMap(p.queries)) url = appendHttpQueries(url, p.queries);
  const headers = isMap(p.headers)
    ? Object.fromEntries(Object.entries(p.headers).map(([k, v]) => [k, contentText(v)]))
    : {};
  const authorization = httpAuthorization(p.authentication);
  if (authorization !== null && headerValue(headers, 'authorization') === undefined)
    headers.Authorization = authorization;
  return {
    method: String(nextLink ? 'GET' : (p.method ?? 'GET')).toUpperCase(),
    url,
    headers,
    body: httpBody(p.body, headers),
  };
}
// Text goes as it is, a content object as its bytes and anything else as JSON; headers take the type unless they name one.
function httpBody(body, headers) {
  let sent = body ?? undefined;
  if (isContentObject(body)) sent = sendContent(body, headers);
  else if (sent !== undefined && typeof body !== 'string') {
    if (headerValue(headers, 'content-type') === undefined) headers['content-type'] = 'application/json';
    sent = stringifyExactJson(body);
  }
  return sent;
}
// The Http action's own authentication: Basic (UTF-8 user name and password) and Raw (the header value) are sent. Every other
// type needs an identity this runtime does not have; the flow contract warns about it (flow-runtime.mjs).
export const HTTP_AUTHENTICATION_TYPES = Object.freeze(['basic', 'raw']);
function httpAuthorization(authentication) {
  if (!isMap(authentication)) return null;
  const text = (value) => (value == null ? '' : contentText(value)),
    type = String(authentication.type).toLowerCase();
  if (type === 'basic')
    return (
      'Basic ' +
      Buffer.from(`${text(authentication.username)}:${text(authentication.password)}`, 'utf8').toString('base64')
    );
  return type === 'raw' && authentication.value != null ? text(authentication.value) : null;
}
const nextLinkOf = (body) => (isMap(body) ? (body['@odata.nextLink'] ?? body.nextLink ?? undefined) : undefined);

// The budget of a loopback call and of an asynchronous operation when the caller supplies no timeoutMs (a flow passes its
// action deadline; a Code App or Canvas call passes none).
export const DEFAULT_CONNECTOR_TIMEOUT_MS = 120000;
// A budget in milliseconds: a non-finite one takes the default. A budget above the timer limit is kept whole; armDeadline
// arms it in steps.
const timeBudgetMs = (value) => Math.max(1, Number.isFinite(value) ? value : DEFAULT_CONNECTOR_TIMEOUT_MS);
// Calls fire after budget ms. setTimeout fires a longer delay at once, so each step is at most the timer limit and arms
// the next one for what remains. The returned function clears the step that is pending.
function armDeadline(fire, budget) {
  let timer = null;
  const arm = (remaining) => {
    const step = Math.min(remaining, MAX_TIMER_DELAY);
    timer = setTimeout(() => (step < remaining ? arm(remaining - step) : fire()), step);
  };
  arm(budget);
  return () => clearTimeout(timer);
}

// The answer of a data pack's connector operation or http fixture. It is project code the call would otherwise wait on
// without end: one that has not settled within the call's budget fails the call with ProviderTimeout, and the call stops
// waiting for it. What it throws is passed on.
async function packAnswer(call, context, what) {
  let disarm;
  const expired = new Promise((_resolve, reject) => {
    disarm = armDeadline(
      () =>
        reject(
          Object.assign(connectorError('ProviderTimeout', what + ' did not answer within the action time limit.'), {
            noAnswer: { kind: 'timeout' },
          }),
        ),
      timeBudgetMs(context?.timeoutMs),
    );
  });
  const pending = Promise.resolve().then(call);
  // It may still reject after its call stopped waiting: that rejection has no call left to report it.
  pending.catch(() => {});
  try {
    return await Promise.race([pending, expired]);
  } finally {
    disarm();
  }
}

// The rejection loopbackFetch gives for a redirect answer (dataverse-webhooks.mjs), on the error or on its cause.
const isRedirectRefusal = (error) => error?.code === 'LoopbackRedirect' || error?.cause?.code === 'LoopbackRedirect';

// Throws the failure of a loopback call, classified by the state of its signals: the budget's own deadline is a timeout,
// the caller's cancellation is not.
function failLoopbackCall(error, deadline, callerSignal) {
  if (deadline.signal.aborted)
    fail('ProviderTimeout', 'The local http service did not answer within the action time limit.', { kind: 'timeout' });
  if (callerSignal?.aborted) throw aborted(callerSignal);
  if (isRedirectRefusal(error))
    fail('ProviderFailed', 'The local http service answered with a redirect; redirects are refused.');
  const tls = String(error?.cause?.code).startsWith('ERR_SSL_');
  fail('ProviderUnavailable', 'The local http service is unreachable.', tls ? { kind: 'tls' } : undefined);
}

// A flow run that joined its caller's transaction keeps it open while it waits; any other run holds none (flow-runtime.mjs
// flowCommit). Before a wait for something outside it (a service, a pack handler, a script, a retry), record requests of
// others get to commit beside that transaction, as beside a waiting CLR step.
const waitOutside = (store, facts) => (store?.inTransaction?.() ? store.isolatePluginTransaction?.(facts) : undefined);
/** Calls something outside the run, which can call back before it answers (data.mjs isolatePluginTransaction). */
export async function askOutside(store, correlationId, call) {
  const answered = waitOutside(store, { correlationId, service: true });
  try {
    return await call();
  } finally {
    answered?.();
  }
}

// A URL that no service answers anywhere: text that is no URL, or a host of the reserved domain .invalid (RFC 2606).
function unreachable(url) {
  if (!URL.canParse(url)) return { kind: 'uri' };
  const { hostname } = new URL(url);
  return hostname.endsWith('.invalid') ? { kind: 'host', host: hostname } : undefined;
}

// Sends one built request to a loopback URL (the http provider and compiled custom connectors share it).
async function sendLoopback({ method, url, headers, body }, context) {
  if (!isLoopbackUrl(url))
    fail(
      'ProviderUnavailable',
      'The http provider reaches only loopback URLs; declare a connection rewrite to a local service.',
      unreachable(url),
    );
  // A timer rather than AbortSignal.timeout, so the budget is a setTimeout that is cleared once the call settles.
  const deadline = new AbortController();
  const disarm = armDeadline(() => deadline.abort(), timeBudgetMs(context.timeoutMs));
  const signal = AbortSignal.any([deadline.signal, ...(context.signal ? [context.signal] : [])]);
  let response, bytes;
  try {
    response = await loopbackFetch(url, {
      method,
      headers: { ...headers, ...context.traceHeaders },
      ...(body === undefined || ['GET', 'HEAD'].includes(method) ? {} : { body }),
      signal,
    });
    bytes = await response.arrayBuffer();
  } catch (error) {
    failLoopbackCall(error, deadline, context.signal);
  } finally {
    disarm();
  }
  // The Http action of a flow; a code app, a canvas app and a custom connector read the answer in their own way.
  const flowAction = context.httpAction === true && context.caller === 'flow';
  let answer;
  try {
    // A flow computes with exact numbers; a code app or canvas call reads plain JSON.
    answer = readContent(new Uint8Array(bytes), response.headers.get('content-type'), {
      exact: context.caller === 'flow',
      raw: context.rawContent === true,
      flow: flowAction,
    });
  } catch {
    fail('ProviderFailed', 'The local http service answered with invalid JSON.');
  }
  const nextLink = nextLinkOf(answer);
  return {
    statusCode: response.status,
    headers: flowAction ? sentHeaders(response) : Object.fromEntries(response.headers),
    body: answer,
    ...(nextLink ? { nextLink } : {}),
  };
}
// The GET of an asynchronous operation's status URL (202 + Location): resolved against the request URI (followAsync passes a
// later Location already resolved against the previous status URL), then the connection rewrites; only loopback
// (sendLoopback) or a pack http fixture answers it. The answer carries statusUrl, the base of the next relative Location. The headers
// the native engine sends with a status poll are not known; none are forwarded here, so no credential reaches the status URL.
const statusUrlOf = (location, { parameters }) => new URL(location, parameters?.uri ?? parameters?.url).href;
const pollRequest = (statusUrl, settings) => ({
  method: 'GET',
  url: rewrite(statusUrl, settings?.rewrites),
  headers: {},
});
function httpProvider() {
  return {
    id: 'http',
    outside: true,
    connectors: ['http'],
    operations: ['Http'],
    capability: capability('http', { operations: ['Http'], requires: ['loopback-network'] }),
    invoke: (request, context) =>
      sendLoopback(httpRequest(request, context.settings), { ...context, httpAction: true }),
    async poll(location, request, context) {
      const statusUrl = statusUrlOf(location, request);
      return {
        ...(await sendLoopback(pollRequest(statusUrl, context.settings), { ...context, httpAction: true })),
        statusUrl,
      };
    },
  };
}

function fixtureProvider(fixtures) {
  return {
    id: 'fixture',
    outside: true,
    connectors: ['http'],
    operations: ['Http'],
    capability: capability('fixture', { operations: ['Http'], requires: ['pack:httpFixtures'] }),
    async invoke(request, context) {
      return (
        (await fixtureAnswer(fixtures, httpRequest(request, context.settings), context)) ??
        fail('ConnectorNotConfigured', 'No pack http fixture matches this request.')
      );
    },
    async poll(location, request, context) {
      const statusUrl = statusUrlOf(location, request);
      return {
        ...((await fixtureAnswer(fixtures, pollRequest(statusUrl, context.settings), context)) ??
          fail('ConnectorNotConfigured', 'No pack http fixture matches the status request.')),
        statusUrl,
      };
    },
  };
}
// The pack httpFixtures answer of a built request, or null when no fixture matches.
async function fixtureAnswer(fixtures, req, context) {
  const fixture = fixtures.find((f) => (f.method === '*' || same(f.method, req.method)) && f.url.test(req.url));
  if (!fixture) return null;
  const answer = await packAnswer(
    () => fixture.respond(structuredClone(req)),
    context,
    'The pack http fixture ' + fixture.id,
  );
  if (!isMap(answer)) fail('ProviderFailed', 'The http fixture returned no response object.');
  const nextLink = nextLinkOf(answer.body);
  return {
    statusCode: answer.status ?? 200,
    headers: answer.headers ?? {},
    body: answer.body ?? null,
    ...(nextLink ? { nextLink } : {}),
  };
}

// A compiled Solution custom connector (custom-connector.mjs) at contract: the operation's request is built from the
// OpenAPI definition and its request policy templates (in order), then answered by its C# script (scriptOperations, through
// the local .NET SDK: custom-connector-script.mjs), or by a matching pack http fixture, or sent to a loopback URL after the
// connection rewrites; the Response policy templates apply to the answer. Credentials come only from env:/variable:
// references in the connection settings (auth: { apiKey } | { username, password } | { token } | { clientId, clientSecret });
// connection parameters from settings.parameters; @environmentVariables("n") reads the effective non-secret value. A later
// page (nextLink) and an asynchronous status URL go through buildContinuation (same host only, auth and request policies
// reapplied). The OAuth client credentials flow posts to the definition's tokenUrl (after the rewrites, loopback or pack
// fixture only); its token is cached in this provider's memory until expires_in. The authorization code flow (accessCode)
// uses the token a sign-in stored for the connection (oauth.begin: loopback redirect with PKCE, RFC 7636) and refreshes it
// with its refresh token; tokens live sealed in the connection's state (connectionTokens), never in config or diagnostics.
// The preflight note of a trusted script: its host build reaches the network once (custom-connector-script.mjs).
const SCRIPT_RESTORE =
  'CONNECTOR_SCRIPT_NUGET_RESTORE: the first build of the trusted script host restores Newtonsoft.Json and Microsoft.Extensions.Logging.Abstractions from nuget.org (not loopback; offline it fails); the host runs with your user rights, unsandboxed.';

/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ function customConnectorProvider(
  connector,
  fixtures,
  store,
  { tokens, scripts, now, diagnostic = () => {}, pendingSignIns },
) {
  const cached = new Map();
  const send = (req, context) =>
    Promise.resolve(fixtureAnswer(fixtures, req, context)).then((answer) => answer ?? sendLoopback(req, context));
  const form = (grant, credentials, extra) =>
    new URLSearchParams({
      grant_type: grant,
      client_id: credentials.clientId,
      ...(credentials.clientSecret != null ? { client_secret: credentials.clientSecret } : {}),
      ...extra,
    }).toString();
  async function tokenRequest(body, context) {
    const req = {
      method: 'POST',
      url: rewrite(connector.auth.tokenUrl, context.settings?.rewrites),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    };
    const answer = await send(req, context);
    if (answer.statusCode >= 300 || typeof answer.body?.access_token !== 'string')
      fail('ConnectionUnauthorized', 'The OAuth token endpoint issued no access token.');
    return answer.body;
  }
  const scope = () => (connector.auth.scopes.length ? { scope: connector.auth.scopes.join(' ') } : {});
  async function withToken(credentials, context) {
    const auth = connector.auth;
    if (auth.type !== 'oauth' || credentials.token != null || !OAUTH_FLOWS.includes(auth.flow)) return credentials;
    if (!auth.tokenUrl) fail('ConnectionUnauthorized', 'The OAuth flow needs a tokenUrl in the definition.');
    const time = context.clock?.now?.() ?? now();
    if (auth.flow === 'accessCode') {
      const key = context.connectionId ?? connector.name,
        current = await tokens.latest(key);
      if (!current) return credentials;
      if (current.expiresAt == null || current.expiresAt > time + 5000)
        return { ...credentials, token: current.access_token };
      if (!current.refresh_token || credentials.clientId == null) {
        await tokens.set(key, null);
        return credentials;
      }
      // The refresh token grant (RFC 6749 section 6); a rotated refresh token replaces the old one.
      const body = await tokenRequest(
        form('refresh_token', credentials, { refresh_token: current.refresh_token, ...scope() }),
        context,
      );
      await tokens.set(key, {
        access_token: body.access_token,
        refresh_token: body.refresh_token ?? current.refresh_token,
        expiresAt: tokenExpiry(body, time),
      });
      return { ...credentials, token: body.access_token };
    }
    if (credentials.clientId == null || credentials.clientSecret == null)
      fail(
        'ConnectionUnauthorized',
        'The OAuth client credentials flow needs clientId and clientSecret references and a tokenUrl in the definition.',
      );
    const key = auth.tokenUrl + '\n' + credentials.clientId,
      hit = cached.get(key);
    if (hit && hit.expires > time) return { ...credentials, token: hit.token };
    const body = await tokenRequest(form('client_credentials', credentials, scope()), context);
    cached.set(key, { token: body.access_token, expires: time + (Number(body.expires_in) || 0) * 1000 });
    return { ...credentials, token: body.access_token };
  }
  const variables = () => (store?.state ? effectiveEnvironmentVariables(store.state) : {});
  const reference = (value) => {
    if (typeof value !== 'string' || !CONNECTION_REFERENCE.test(value)) return value;
    const [kind, name] = [value.slice(0, value.indexOf(':')), value.slice(value.indexOf(':') + 1)];
    if (kind === 'env') return process.env[name] ?? null;
    const entry = variables()[name.toLowerCase()];
    return entry && !entry.secret ? (entry.value ?? null) : null;
  };
  const resolved = (map) =>
    Object.fromEntries(
      Object.entries(isMap(map) ? map : {})
        .map(([k, v]) => [k, reference(v)])
        .filter(([, v]) => v != null),
    );
  const environment = (name) => {
    const entry = variables()[String(name).toLowerCase()];
    return entry && !entry.secret ? (entry.value ?? null) : null;
  };
  // Script operations run only for a script the project trusts (connectorScripts) and with the .NET SDK: otherwise they are not
  // served and name the gap (CONNECTOR_SCRIPT_UNTRUSTED before CONNECTOR_SCRIPT_SDK_MISSING); nothing is built for them.
  const scripted = (operationId) => scriptRuns(connector, operationId);
  const gap = !connector.script
    ? null
    : !scripts.trusts(connector.name, connector.script) // NOSONAR: preserve lazy branch evaluation and coercion
      ? UNTRUSTED
      : !scripts.available() // NOSONAR: preserve lazy branch evaluation and coercion
        ? SDK_MISSING
        : null;
  const gapMessage = () =>
    gap === UNTRUSTED ? scripts.untrusted(connector.name, connector.script) : scripts.missing();
  const sdkMissing = gap !== null;
  const operations = connector.blocked
    ? []
    : Object.keys(connector.operations).filter((id) => !(sdkMissing && scripted(id)));
  if (connector.script && !connector.blocked && !sdkMissing)
    scripts.prepare(connector.script, connector.name).catch((error) =>
      diagnostic({
        code: 'CONNECTOR_SCRIPT_BUILD_FAILED',
        connector: connector.name,
        error: { code: error.code ?? 'ProviderFailed', message: error.message },
      }),
    );
  const level = connector.blocked ? 'inventory' : 'contract';
  async function request(operationId, parameters, nextLink, context) {
    let req, connection;
    try {
      connection = {
        parameters: resolved(context.settings?.parameters),
        environment,
        credentials: await withToken(resolved(context.settings?.auth), context),
      };
      req = nextLink
        ? buildContinuation(connector, operationId, nextLink, parameters ?? {}, connection, context.settings?.rewrites)
        : buildRequest(connector, operationId, parameters ?? {}, connection);
    } catch (error) {
      fail(CODES[error.code] ? error.code : 'ProviderFailed', error.message);
    }
    if (req.body instanceof FormData) {
      const encoded = new Response(req.body);
      req.headers['content-type'] = encoded.headers.get('content-type');
      req.body = new Uint8Array(await encoded.arrayBuffer());
    }
    return { req, connection };
  }
  // The loopback (or fixture) exchange of one request after the connection rewrites.
  const exchange = (req, context) => send({ ...req, url: rewrite(req.url, context.settings?.rewrites) }, context);
  return {
    id: 'custom-connector:' + connector.name,
    outside: true,
    connectors: connector.connectorIds,
    operations,
    blocked: connector.blocked,
    // Compile warnings that apply to a connection without a static token (an OAuth flow that is not run locally).
    tokenWarnings: (connector.diagnostics ?? []).filter((entry) => entry.severity === 'warning' && entry.tokenOnly),
    oauth:
      connector.auth.type === 'oauth'
        ? {
            flow: connector.auth.flow,
            begin: (connectionId, settings, options) =>
              beginAuthorization(connector, connectionId, settings, {
                ...options,
                resolved,
                tokens,
                now,
                tokenRequest: options.tokenRequest ?? tokenRequest,
                form,
                scope,
                pendingSignIns,
              }),
          }
        : null,
    reason: (operationId) => (sdkMissing && scripted(operationId) && !connector.blocked ? gapMessage() : null),
    capability: {
      ...capability('custom-connector:' + connector.name, {
        level,
        operations: [
          ...Object.keys(connector.operations).map((name) => ({
            name,
            level: sdkMissing && scripted(name) ? 'inventory' : level,
          })),
          ...connector.policies.map((p) => ({
            name: 'policy:' + p.templateId,
            level: p.supported ? 'contract' : 'inventory',
          })),
          ...(connector.script
            ? [
                {
                  name: 'script',
                  level: sdkMissing ? 'inventory' : level,
                  reason: sdkMissing ? gapMessage() : SCRIPT_RESTORE,
                },
              ]
            : []),
        ],
        requires: ['loopback-network', ...(connector.script ? ['dotnet-sdk'] : [])],
      }),
      ...(connector.blocked ? { reason: connector.blocked.code } : sdkMissing ? { reason: gap } : {}), // NOSONAR: preserve lazy branch evaluation and coercion
    },
    async invoke({ operationId, parameters, nextLink }, context) {
      const { req, connection } = await request(operationId, parameters, nextLink, context);
      // The script replaces the backend request; Context.SendAsync goes through the same rewrites, fixtures and loopback rule.
      // Tracing: the script runs in a dotnet child process, which no span context crosses; the connector span (current here)
      // is marked script: true, and the script's SendAsync requests carry its trace headers (sendLoopback).
      if (scripted(operationId) && !nextLink) store?.traces?.current()?.set({ script: true });
      const answer =
        scripted(operationId) && !nextLink
          ? await scripts.run({
              connector: connector.name,
              script: connector.script,
              operationId,
              correlationId: context.correlationId ?? null,
              request: req,
              timeoutMs: context.timeoutMs ?? DEFAULT_CONNECTOR_TIMEOUT_MS,
              signal: context.signal ?? null,
              exact: context.caller === 'flow',
              // The script reads the answer's own bytes, never a content object.
              send: (outgoing) => exchange(outgoing, { ...context, rawContent: true }),
            })
          : await exchange(req, context);
      return applyResponsePolicies(connector, operationId, answer, connection);
    },
    async poll(location, { operationId, parameters }, context) {
      const { req, connection } = await request(operationId, parameters, location, context);
      return {
        ...applyResponsePolicies(connector, operationId, await exchange(req, context), connection),
        statusUrl: req.url,
      };
    },
  };
}

// The authorization code sign-in of one connection (OpenAPI 2.0 flow accessCode): a one-time loopback redirect listener
// (http://127.0.0.1:<port>/callback, RFC 8252 section 7.3) receives the code, which is exchanged with the PKCE verifier
// (RFC 7636, S256). Deliberate difference: the native consent redirect (the connector's own redirect URL) is replaced by the loopback one.
// Answers { authorizeUrl, redirectUri, expiresAt, completion }; completion resolves { connectionId, expiresAt } once signed in.
async function beginAuthorization(
  connector,
  connectionId,
  settings,
  { resolved, tokens, now, tokenRequest, form, scope, pendingSignIns, timeoutMs = 10 * 60000 },
) {
  const auth = connector.auth,
    credentials = resolved(settings.auth);
  if (!auth.authorizationUrl || !auth.tokenUrl)
    fail(
      'ConnectionUnauthorized',
      'The authorization code flow needs authorizationUrl and tokenUrl in the definition.',
    );
  if (credentials.clientId == null)
    fail(
      'ConnectionUnauthorized',
      'The authorization code flow needs a clientId reference in the connection settings.',
    );
  const encode = (bytes) => bytes.toString('base64url');
  const verifier = encode(randomBytes(32)),
    challenge = encode(createHash('sha256').update(verifier).digest()),
    state = encode(randomBytes(16));
  const server = keepIdleConnections(http.createServer());
  // A forgotten sign-in never keeps the process alive; the host's close() cancels it through pendingSignIns.
  server.unref();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const redirectUri = `http://127.0.0.1:${server.address().port}/callback`,
    expiresAt = new Date(Date.now() + timeoutMs).toISOString();
  const url = new URL(rewrite(auth.authorizationUrl, settings.rewrites));
  for (const [k, v] of Object.entries({
    response_type: 'code',
    client_id: credentials.clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...scope(),
  }))
    url.searchParams.set(k, v);
  // Every page this sign-in writes; the listener's connections close only after each of them has finished.
  const pages = new Set();
  const page = (res, status, text) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    pages.add(
      new Promise((resolve) => {
        res.once('finish', resolve);
        res.once('close', resolve);
      }),
    );
    res.end(`<!doctype html><title>Mirage connection</title><p>${text}</p>`);
  };
  // The token exchange of a callback runs under controller's signal; inFlight holds the callback answers still running.
  const controller = new AbortController(),
    inFlight = new Set();
  let timer,
    settled = false,
    committing = false,
    drained = null;
  const completion = new Promise((resolve, reject) => {
    // Settles the sign-in once and aborts the token request it may still run.
    // The listener closes after its written pages.
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      controller.abort();
      clearTimeout(timer);
      drained = closeListener(server, [...pages]).then(() => pendingSignIns.delete(record));
      error ? reject(error) : resolve(value);
    };
    // Once the token write has started, the sign-in finishes as signed in: a cancel, expiry or refusal is ignored.
    const stop = (error) => {
      if (!committing) finish(error);
    };
    const exchange = async (res, code) => {
      const body = await tokenRequest(
        form('authorization_code', credentials, { code, redirect_uri: redirectUri, code_verifier: verifier }),
        { settings, timeoutMs: 10000, signal: controller.signal },
      );
      // A sign-in that settled while the exchange ran (cancelled, expired or refused) stores no token.
      if (settled) return;
      const stored = storedToken(body, now());
      committing = true;
      await tokens.set(connectionId, stored);
      page(res, 200, 'The connection is signed in. You can close this window.');
      finish(null, {
        connectionId,
        expiresAt: expiryText(stored.expiresAt),
      });
    };
    const answer = async (req, res) => {
      const query = callbackQuery(req.url, redirectUri);
      if (query === undefined) return page(res, 400, 'The request target is not valid.');
      if (query === null) return page(res, 404, 'Not found.');
      if (query.get('state') !== state) return page(res, 400, 'The sign-in answer does not belong to this request.');
      if (query.get('error')) {
        page(res, 400, 'The sign-in was refused.');
        return stop(new DataError('The authorization server refused the sign-in.', 401, 'ConnectionUnauthorized'));
      }
      try {
        await exchange(res, query.get('code') ?? '');
      } catch (error) {
        if (!res.headersSent) page(res, 401, 'The sign-in could not be completed.');
        finish(exchangeFailure(error));
      }
    };
    const cancel = () => {
      stop(
        new DataError(
          'The connection sign-in was cancelled because the runtime is closing.',
          503,
          'ConnectionAuthorizationCancelled',
        ),
      );
    };
    // Waits for the callback answers still running, then for the listener to close (finish).
    const record = { cancel, drained: () => Promise.allSettled(inFlight).then(() => drained) };
    pendingSignIns.add(record);
    timer = setTimeout(
      () =>
        stop(new DataError('The connection sign-in was not completed in time.', 408, 'ConnectionAuthorizationExpired')),
      timeoutMs,
    );
    timer.unref?.();
    server.on('request', (req, res) => {
      // A failed answer ends its own request only: an unhandled rejection would end the whole runtime.
      const run = answer(req, res)
        .catch(() => {
          if (res.headersSent) res.destroy();
          else page(res, 500, 'The request could not be answered.');
        })
        .finally(() => inFlight.delete(run));
      inFlight.add(run);
    });
  });
  completion.catch(() => {});
  return { authorizeUrl: url.href, redirectUri, expiresAt, completion, listener: server };
}

// Stops the listener accepting at once. Its connections close once the written pages have finished, so the browser has each
// page in full; the promise answers when the listener has closed.
function closeListener(server, pages) {
  const closed = new Promise((resolve) => server.close(() => resolve()));
  return Promise.allSettled(pages).then(() => {
    server.closeAllConnections();
    return closed;
  });
}

// The failure a callback reports: a coded error as it is, any other error as a failed token exchange.
const exchangeFailure = (error) =>
  error.code ? error : connectorError('ConnectionUnauthorized', 'The token exchange failed.');

// The token a successful exchange stores; expires_in counts from the answer time `at`.
function storedToken(body, at) {
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token ?? null,
    expiresAt: tokenExpiry(body, at),
  };
}

// The time a token answer expires, or null when it names none or one that is no date (expires_in "soon").
function tokenExpiry(body, at) {
  const expiresAt = body.expires_in ? at + Number(body.expires_in) * 1000 : null;
  return isDateTime(expiresAt) ? expiresAt : null;
}
const isDateTime = (ms) => ms != null && !Number.isNaN(new Date(ms).getTime());
const expiryText = (expiresAt) => (expiresAt == null ? null : new Date(expiresAt).toISOString());

// The query of a request to the sign-in's redirect address: null for another path, undefined for a target that is no URL.
function callbackQuery(target, redirectUri) {
  let url;
  try {
    url = new URL(target, redirectUri);
  } catch {
    return undefined;
  }
  return url.pathname === '/callback' ? url.searchParams : null;
}

// A pack connector's outbox: it records what a stand-in for a messaging connector (Teams, Outlook, e-mail) would send
// as a capture-only outbox entry (outbox.mjs; nothing is sent), joining the flow's transaction when one is open.
const connectorOutbox = (outbox, request, context) =>
  outbox
    ? Object.freeze({
        capture: (entry = {}) =>
          outbox.capture(
            {
              ...entry,
              correlationId: entry.correlationId ?? context?.correlationId ?? null,
              source: { kind: 'connector', id: request.connectorId + '/' + request.operationId },
            },
            { nested: true },
          ),
      })
    : null;
// The chat and mail actions that only send are captured, never sent: by default, or by `provider: outbox` on a project
// connection.
function outboxProvider(outbox) {
  const operations = [...new Set(Object.values(OUTBOX_OPERATIONS).flat())];
  return {
    id: 'outbox',
    connectors: Object.keys(OUTBOX_OPERATIONS),
    operations: null, // per connector, checked in supportsOperation
    capability: capability('outbox', { operations, stateOwner: 'outbox' }),
    supportsOperation: (connectorId, operationId) => Boolean(OUTBOX_OPERATIONS[connectorId]?.includes(operationId)),
    async invoke(request, context) {
      const capture = connectorOutbox(outbox, request, context)?.capture;
      if (!capture) fail('ProviderUnavailable', 'The outbox provider needs the organization outbox.');
      const entry = await capture(outboxMessage(request.connectorId, request.operationId, request.parameters));
      // Teams answers the message id; the mail actions answer no content.
      return { statusCode: 200, body: request.connectorId === 'shared_teams' ? { id: entry.id } : null };
    },
  };
}
// Providers that never are a connector's default for all its operations: a project connection names them, and the outbox
// also takes the operations that only send.
const EXPLICIT_PROVIDERS = new Set(['fixture', 'outbox']);
// The chat and mail connectors, whose project connection may be keyed by connection ID, logical name or connector ID.
const isMessaging = (connectorId) => Object.hasOwn(OUTBOX_OPERATIONS, connectorId);
/** The connection IDs by logical name in lower case; null where two keys differ by case only. */
function connectionIdsByName(connections) {
  const ids = new Map();
  for (const id of Object.keys(connections)) {
    const key = id.toLowerCase();
    ids.set(key, ids.has(key) ? null : id);
  }
  return ids;
}
// A reference row that names another connector than the action rules every local connection out.
const rowServes = (row, connectorId) => !row?.connectorid || connectorOf(row.connectorid) === connectorId;
function packProvider(pack, outbox = null) {
  const connectors = Object.keys(pack.connectors);
  const operations = [...new Set(connectors.flatMap((id) => Object.keys(pack.connectors[id].operations)))];
  return {
    id: 'pack:' + pack.id,
    outside: true,
    connectors,
    operations: null, // per connector, checked in supportsOperation
    capability: capability('pack:' + pack.id, { operations, requires: ['pack:' + pack.id] }),
    supportsOperation: (connectorId, operationId) =>
      Object.hasOwn(pack.connectors[connectorId]?.operations ?? {}, operationId),
    async invoke(request, { commit: _commit, ...context }) {
      const answer = await packAnswer(
        () =>
          pack.connectors[request.connectorId].operations[request.operationId](
            structuredClone({
              connectorId: request.connectorId,
              operationId: request.operationId,
              parameters: request.parameters ?? {},
              ...(request.nextLink ? { nextLink: request.nextLink } : {}),
            }),
            { ...context, outbox: connectorOutbox(outbox, request, context) },
          ),
        context,
        'The pack connector operation ' + request.connectorId + '.' + request.operationId,
      );
      if (!isMap(answer) || !Number.isInteger(answer.statusCode))
        fail('ProviderFailed', 'The pack connector returned no { statusCode, body } result.');
      return answer;
    },
  };
}

// Local mechanics are behaviour; parity with the native connector (status codes, full output envelope) is contract only.
const levelled = (operations, parity) => [
  ...operations.map((name) => ({ name, level: 'behaviour' })),
  { name: parity, level: 'contract' },
];
const param = (p, key, wrapper) => {
  const value = p[key];
  if (value != null) return value;
  if (!wrapper) return undefined;
  return p[`${wrapper}/${key}`] ?? (isMap(p[wrapper]) ? p[wrapper][key] : undefined);
};

// Approvals (shared_approvals): CreateAnApproval (approvalType + ApprovalCreationInput), StartAndWaitForAnApproval
// (approvalType + WebhookApprovalCreationInput), WaitForAnApproval (approvalName). Output field names follow the documented
// TextSuggestionApprovalCreationOutput (name, title, details, outcome, requestDate, completionDate, responses[] with
// responder, requestDate, responseDate, approverResponse, comments); "Approve"/"Reject" are case-sensitive.
// Assumed: the outputs of the dynamic operations and their status codes. The per-type completion rules follow the
// product documentation (completionOf).
// A waiting operation answers { suspended: { kind: 'approval', id, timeoutAt, assignedTo } }; only a caller that sets
// context.canSuspend (the flow run store integration) receives it, any other caller gets 501 FlowSuspendNotWired.
const APPROVAL_OPERATIONS = ['CreateAnApproval', 'StartAndWaitForAnApproval', 'WaitForAnApproval'];
// Power Automate runs end after 30 days.
const DEFAULT_WAIT_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1000;
// A Map, not an object: a Custom response option is flow-author text and may be named like an Object.prototype member.
const APPROVAL_STATUS = new Map([
  ['Approve', 'Approved'],
  ['Reject', 'Rejected'],
]);
const approvalsOf = (store) => {
  store.state.simulator ??= {};
  store.state.simulator.approvals ??= {};
  return store.state.simulator.approvals;
};
// Own keys only: a name such as __proto__ or constructor is not an approval.
const approvalNamed = (all, id) => (all && Object.hasOwn(all, id) ? all[id] : null);
const APPROVAL_TYPES = new Set(['Basic', 'AwaitAll', 'Custom', 'CustomAwaitAll']);
const isCustomType = (type) => type === 'Custom' || type === 'CustomAwaitAll';
const answeredBy = (approval) => approval.answeredBy ?? [];
const acceptedOutcomesOf = (approval) =>
  isCustomType(approval.type) ? (approval.options ?? []) : [...APPROVAL_STATUS.keys()];
// The response options of a Custom approval (a semicolon-separated text or a list).
const responseOptionsOf = (p, wrapper) => {
  const value = param(p, 'responseOptions', wrapper);
  const list = Array.isArray(value) ? value : String(value ?? '').split(';');
  return list.map((option) => String(option).trim()).filter(Boolean);
};
// The approval type and its response options. A type the provider does not model, or a Custom type without options, is
// refused at creation.
const approvalTypeOf = (p, wrapper) => {
  const type = p.approvalType ?? 'Basic';
  const options = responseOptionsOf(p, wrapper);
  if (!APPROVAL_TYPES.has(type))
    throw new DataError(`The approval type ${String(type)} is not supported.`, 400, 'ProviderFailed');
  if (isCustomType(type) && options.length === 0)
    throw new DataError('The Custom approval types need responseOptions.', 400, 'ProviderFailed');
  return { type, options };
};
// The assignees of a semicolon-separated list: trimmed, empty entries dropped, and a name repeated in another letter case
// kept once (its first spelling), so one responder never answers two assignees.
const assigneesOf = (text) => {
  const seen = new Set();
  return text
    .split(';')
    .map((name) => name.trim())
    .filter((name) => {
      const key = name.toLowerCase();
      if (!name || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};
// The identities a responder answers as: the email or the id (case-insensitive), or the plain value given.
const identityKeysOf = (responder) =>
  (isMap(responder) ? [responder.email, responder.id] : [responder])
    .filter((key) => key != null && String(key).trim() !== '')
    .map((key) => String(key).trim().toLowerCase());
const hasIdentity = (responder) => identityKeysOf(responder).length > 0;
// The assignee a response answers as: the named responder, or the only assignee when the response names none.
const answeringAssignee = (approval, responder) => {
  if (!hasIdentity(responder)) {
    if (approval.assignedTo.length === 1) return approval.assignedTo[0];
    throw new DataError(
      `The responder is required: the approval is assigned to ${approval.assignedTo.join(', ')}.`,
      400,
      'InvalidRequest',
    );
  }
  const keys = identityKeysOf(responder);
  const assignee = approval.assignedTo.find((name) => keys.includes(name.toLowerCase()));
  if (!assignee)
    throw new DataError('The responder is not assigned to this approval.', 403, 'ApprovalResponderNotAssigned');
  return assignee;
};
// The outcome that completes an approval after a response, or null while it stays Pending. Basic and Custom complete on
// the first response; AwaitAll completes on a Reject or once every assignee approved; CustomAwaitAll completes once every
// assignee answered, with the responses joined as its outcome.
const completionOf = (approval, outcome) => {
  const everyoneAnswered = approval.assignedTo.every((name) => answeredBy(approval).includes(name));
  if (approval.type === 'AwaitAll')
    return outcome === 'Reject' || everyoneAnswered ? { outcome, status: APPROVAL_STATUS.get(outcome) } : null;
  if (approval.type === 'CustomAwaitAll') {
    if (!everyoneAnswered) return null;
    return { outcome: approval.responses.map((r) => r.approverResponse).join(', '), status: 'Completed' };
  }
  return { outcome, status: APPROVAL_STATUS.get(outcome) ?? 'Completed' };
};
const approvalOutputs = (a) => ({
  statusCode: 200,
  body: {
    name: a.id,
    title: a.title,
    details: a.details,
    itemLink: a.itemLink,
    itemLinkDescription: a.itemLinkDescription,
    requestDate: a.requestDate,
    completionDate: a.completionDate ?? null,
    outcome: a.outcome ?? null,
    responses: structuredClone(a.responses),
  },
});
const responderOf = (value) =>
  isMap(value)
    ? { id: value.id ?? null, displayName: value.displayName ?? null, email: value.email ?? null }
    : { id: null, displayName: String(value ?? ''), email: String(value ?? '').includes('@') ? String(value) : null };

function approvalsProvider(store, { now, uuid }) {
  const requireStore = () =>
    store?.transact ? store : fail('ProviderUnavailable', 'The approvals provider needs the organization store.');
  const write = (fn) => requireStore().transact(() => fn(approvalsOf(store)), { nested: true, tracked: true });
  // A stored date, held across a small backward step of the wall clock (runtime-clock.mjs stampMs).
  const stamp = () => new Date(stampMs(store, now)).toISOString();
  const canWait = (context) => context.canSuspend || fail501();
  const fail501 = () => {
    throw new DataError(
      'Waiting for an approval needs a flow run that can suspend; mock or disable this action.',
      501,
      'FlowSuspendNotWired',
    );
  };
  const suspended = (approval, context) => {
    canWait(context);
    return {
      statusCode: 202,
      body: { name: approval.id },
      suspended: { kind: 'approval', id: approval.id, timeoutAt: approval.timeoutAt, assignedTo: approval.assignedTo },
    };
  };
  const create = (p, wrapper, context) => {
    const title = param(p, 'title', wrapper),
      assignedTo = param(p, 'assignedTo', wrapper);
    if (typeof title !== 'string' || !title.trim()) fail('ProviderFailed', 'The approval title is missing.');
    if (typeof assignedTo !== 'string' || assigneesOf(assignedTo).length === 0)
      fail('ProviderFailed', 'The approval assignedTo is missing.');
    const { type, options } = approvalTypeOf(p, wrapper);
    const at = now(),
      id = uuid();
    const approval = {
      id,
      type,
      options,
      answeredBy: [],
      title,
      assignedTo: assigneesOf(assignedTo),
      details: param(p, 'details', wrapper) ?? null,
      itemLink: param(p, 'itemLink', wrapper) ?? null,
      itemLinkDescription: param(p, 'itemLinkDescription', wrapper) ?? null,
      status: 'Pending',
      responses: [],
      requestDate: stamp(),
      timeoutAt: new Date(at + Math.max(1, context.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)).toISOString(),
      runId: context.runId ?? null,
      actionPath: context.actionPath ?? null,
    };
    return write((all) => {
      all[id] = approval;
      return approval;
    });
  };
  const operations = {
    CreateAnApproval: async (p, context) => approvalOutputs(await create(p, 'ApprovalCreationInput', context)),
    StartAndWaitForAnApproval: async (p, context) => {
      canWait(context); // before the record is written
      return suspended(await create(p, 'WebhookApprovalCreationInput', context), context);
    },
    WaitForAnApproval: (p, context) => {
      const approval = approvalNamed(approvalsOf(requireStore()), p.approvalName);
      if (!approval) throw new DataError('The approval does not exist.', 404, 'ApprovalNotFound');
      return approval.status === 'Pending' ? suspended(approval, context) : approvalOutputs(approval);
    },
  };
  return {
    id: 'approvals',
    connectors: ['shared_approvals'],
    operations: APPROVAL_OPERATIONS,
    capability: capability('approvals', {
      operations: levelled(APPROVAL_OPERATIONS, 'nativeApprovalOutcomeShape'),
      requires: ['store', 'flow-runs'],
      stateOwner: 'state:simulator.approvals',
    }),
    invoke: async ({ operationId, parameters }, context) => operations[operationId](parameters ?? {}, context),
    get: (id) => {
      const approval = approvalNamed(store?.state?.simulator?.approvals, id);
      return approval ? structuredClone(approval) : null;
    },
    /** The outputs a completed approval gives its waiting action; null when it does not exist. */
    outputs: (id) => {
      const approval = approvalNamed(store?.state?.simulator?.approvals, id);
      return approval ? approvalOutputs(approval) : null;
    },
    list: ({ status } = {}) =>
      Object.values(store?.state?.simulator?.approvals ?? {})
        .filter((a) => !status || a.status === status)
        .map((a) => structuredClone(a)),
    /**
     * Records one assignee's response and completes the approval when its type says so. Returns the action outputs
     * { statusCode, body } with completed: true, or completed: false (statusCode 202) while the approval stays Pending.
     */
    async respond(id, { outcome, responder, comments = null } = {}) {
      return write((all) => {
        const approval = approvalNamed(all, id);
        if (!approval) throw new DataError('The approval does not exist.', 404, 'ApprovalNotFound');
        if (approval.status !== 'Pending')
          throw new DataError('The approval is already completed.', 409, 'ApprovalCompleted');
        const assignee = answeringAssignee(approval, responder);
        if (answeredBy(approval).includes(assignee))
          throw new DataError('The assignee has already responded to this approval.', 409, 'ApprovalAlreadyAnswered');
        const accepted = acceptedOutcomesOf(approval);
        if (!accepted.includes(outcome))
          throw new DataError(`The approval outcome must be one of: ${accepted.join(', ')}.`, 400, 'InvalidRequest');
        const at = stamp();
        approval.answeredBy = [...answeredBy(approval), assignee];
        approval.responses.push({
          responder: responderOf(hasIdentity(responder) ? responder : assignee),
          requestDate: approval.requestDate,
          responseDate: at,
          approverResponse: outcome,
          comments: comments == null ? null : String(comments),
        });
        const completed = completionOf(approval, outcome);
        if (completed) Object.assign(approval, { ...completed, completionDate: at });
        return { ...approvalOutputs(approval), statusCode: completed ? 200 : 202, completed: completed !== null };
      });
    },
    /** Marks a pending approval TimedOut or Cancelled (called by the flow run store); a completed one is left as is. */
    close(id, status) {
      if (!approvalNamed(store?.state?.simulator?.approvals, id)) return Promise.resolve(false);
      return write((all) => {
        const approval = approvalNamed(all, id);
        if (approval?.status !== 'Pending') return false;
        approval.status = status;
        approval.completionDate = stamp();
        return true;
      });
    },
  };
}

// Service Bus (shared_servicebus) queue actions over the local message bus (api.providers.messaging). Topic actions are
// not mapped.
// Assumed: the action status codes and that SendMessage/settlement answer an empty body.
// Broker metadata is separate from application Properties. A message can carry a SessionId; session actions and message expiry are not simulated.
const QUEUE_OPERATIONS = [
  'SendMessage',
  'SendMessages',
  'GetMessagesFromQueueWithPeekLock',
  'CompleteMessageInQueue',
  'AbandonMessageInQueue',
  'DeadLetterMessageInQueue',
];
// ContentData is base64 on the wire of the connector; a file that another action answered stands for its bytes too. Text that
// is not base64 is taken as it is, and so is text whose bytes would be no text although its content type says so: the word
// `test` is base64 too.
const TEXT_TYPE = /^(?:text\/|application\/(?:[a-z0-9.-]+\+)?(?:json|xml)\s*(?:;|$))/i;
function serviceBusContent(data, contentType) {
  if (isContentObject(data)) return contentFields(Buffer.from(sendContent(data, {})), contentType);
  if (typeof data !== 'string' || data === '') return { body: data ?? null };
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) return { body: data };
  if (TEXT_TYPE.test(contentType ?? '') && !isUtf8(bytes)) return { body: data };
  return contentFields(bytes, contentType);
}
const serviceBusMessage = (m) => ({
  ContentData: contentBytes(m)?.toString('base64') ?? null,
  ContentType: m.contentType ?? null,
  Label: m.label ?? null,
  CorrelationId: m.correlationId ?? null,
  To: m.to ?? null,
  ReplyTo: m.replyTo ?? null,
  SessionId: m.sessionId ?? null,
  ReplyToSessionId: m.replyToSessionId ?? null,
  Properties: m.properties ?? {},
  MessageId: m.messageId,
  SequenceNumber: m.sequenceNumber,
  LockToken: m.lockToken ?? null,
  ScheduledEnqueueTimeUtc: m.scheduledEnqueueTime ?? null,
});
// Service Bus takes no part in the transaction of the flow's Dataverse rows: every action commits at once.
function queueProvider(messaging) {
  const busOf = () =>
    (typeof messaging === 'function' ? messaging() : messaging) ??
    fail('ProviderUnavailable', 'No local message bus is configured (providers.messaging).');
  const entity = (name, type) => {
    if (typeof name !== 'string' || !name) fail('ProviderFailed', 'The queue or topic name is missing.');
    return type === 'DeadLetter' ? name + DEAD_LETTER_SUFFIX : name;
  };
  // An exported flow names the fields `message/ContentData` and so on; a `message` object and plain fields work too.
  const send = (bus, name, m) => {
    const field = (key) => param(m, key, 'message');
    const { body, ...content } = serviceBusContent(field('ContentData'), field('ContentType'));
    return bus.send(entity(name), body, {
      ...content,
      messageId: field('MessageId'),
      contentType: field('ContentType'),
      label: field('Label'),
      correlationId: field('CorrelationId'),
      to: field('To'),
      replyTo: field('ReplyTo'),
      sessionId: field('SessionId'),
      replyToSessionId: field('ReplyToSessionId'),
      properties: field('Properties') ?? {},
      scheduledEnqueueTime: field('ScheduledEnqueueTimeUtc'),
    });
  };
  const settled = { statusCode: 200, body: null };
  const operations = {
    SendMessage: async (bus, p) => {
      await send(bus, p.entityName, p);
      return settled;
    },
    // Assumed: the batch body; both a `messages` array and a single message's flat keys are accepted.
    SendMessages: async (bus, p) => {
      for (const m of Array.isArray(p.messages) ? p.messages : [p]) await send(bus, p.entityName, m);
      return settled;
    },
    GetMessagesFromQueueWithPeekLock: async (bus, p) => ({
      statusCode: 200,
      body: (
        await bus.receive(entity(p.queueName, p.queueType), {
          mode: 'peekLock',
          maxMessages: p.maxMessageCount ?? 20,
          amqp: true, // with the bytes a client sent
        })
      ).map(serviceBusMessage),
    }),
    CompleteMessageInQueue: async (bus, p) => {
      await bus.complete(p.lockToken);
      return settled;
    },
    AbandonMessageInQueue: async (bus, p) => {
      await bus.abandon(p.lockToken);
      return settled;
    },
    DeadLetterMessageInQueue: async (bus, p) => {
      await bus.deadLetter(p.lockToken, {
        reason: p.deadLetterReason,
        description: p.deadLetterErrorDescription,
      });
      return settled;
    },
  };
  return {
    id: 'memory-queue',
    connectors: ['shared_servicebus'],
    operations: QUEUE_OPERATIONS,
    capability: capability('memory-queue', {
      operations: levelled(QUEUE_OPERATIONS, 'nativeServiceBusParity'),
      requires: ['providers.messaging'],
      stateOwner: 'messaging',
    }),
    invoke: async ({ operationId, parameters }) => operations[operationId](busOf(), parameters ?? {}),
  };
}

// The internal `flow` connector of a child flow action (type Workflow): the caller's context.runChildFlow (the flow run
// lifecycle, flow-runtime.mjs runTrackedFlow) runs the target flow; without it the call is 501 ChildFlowNotWired.
export const CHILD_FLOW_CONNECTOR = 'flow';
function childFlowProvider() {
  return {
    id: 'flow',
    connectors: [CHILD_FLOW_CONNECTOR],
    operations: ['RunChildFlow'],
    capability: capability('flow', { operations: ['RunChildFlow'], requires: ['flow-runs'] }),
    invoke: ({ parameters }, context) => {
      if (typeof context.runChildFlow !== 'function')
        throw new DataError(
          'A child flow action needs the flow run store; mock or disable this action.',
          501,
          'ChildFlowNotWired',
        );
      return context.runChildFlow(parameters?.workflowReferenceName, parameters?.body ?? {});
    },
  };
}

// ---- retry policy

// Action retryPolicy: type fixed | exponential | none, count, interval as an ISO 8601 duration. Locally count is at most 4.
// ponytail: exponential waits interval * 2^(attempt-1) without the native random range or minimum/maximumInterval.
const DURATION = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/; // NOSONAR: regex kept: a rewrite would change matches or captures
/** Milliseconds of an ISO 8601 day-time duration (PnDTnHnMnS), or null. */
export function durationMs(value) {
  const parts = typeof value === 'string' && value !== 'P' && !value.endsWith('T') ? DURATION.exec(value) : null;
  return parts
    ? Math.round(
        (((Number(parts[1] ?? 0) * 24 + Number(parts[2] ?? 0)) * 60 + Number(parts[3] ?? 0)) * 60 +
          Number(parts[4] ?? 0)) *
          1000,
      )
    : null;
}
/** A validated retry policy { type, count, intervalMs }, or throws an Error naming the problem. */
export function parseRetryPolicy(value) {
  if (!isMap(value) || !['fixed', 'exponential', 'none'].includes(value.type))
    throw new Error('retryPolicy.type must be fixed, exponential or none');
  if (value.type === 'none') return { type: 'none', count: 0, intervalMs: 0 };
  if (Object.keys(value).some((key) => !['type', 'count', 'interval'].includes(key)))
    throw new Error('retryPolicy takes only type, count and interval');
  if (!Number.isInteger(value.count) || value.count < 1 || value.count > 4)
    throw new Error('retryPolicy.count must be an integer from 1 to 4');
  const intervalMs = durationMs(value.interval);
  if (intervalMs === null) throw new Error('retryPolicy.interval must be an ISO 8601 duration such as PT10S');
  if (intervalMs > 24 * 60 * 60 * 1000) throw new Error('retryPolicy.interval must be at most one day');
  return { type: value.type, count: value.count, intervalMs };
}
// Transient: a connectivity failure, or an answer of 408, 429 or 5xx.
const transient = (answer, error) =>
  error
    ? ['ProviderUnavailable', 'ProviderTimeout'].includes(error.code) ||
      ['TimeoutError', 'AbortError'].includes(error.name)
    : answer?.statusCode === 408 || answer?.statusCode === 429 || answer?.statusCode >= 500;
// The reason of an aborted signal as a coded error (a flow run's cancellation is FlowRunCancelled).
const aborted = (signal) =>
  signal.reason instanceof DataError
    ? signal.reason
    : new DataError('The connector call was cancelled.', 409, 'FlowRunCancelled');
const header = (headers, name) => Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
// Retry-After: delay-seconds or an HTTP date, in milliseconds; null when absent or invalid.
function retryAfterMs(value, now) {
  if (value == null || value === '') return null;
  if (/^\d+$/.test(String(value).trim())) return Number(value) * 1000;
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}
// ponytail: at most 100 status polls per operation; the run-level deadline normally ends a longer one first.
const MAX_POLLS = 100;

// ---- runtime

const triggerProfiles = new WeakSet();
/**
 * The profile of a trigger's connection, which a run carries. resolve() gives it only to an action that names no connection:
 * every other action has the identity of its own. It is a copy, because a pack can name one profile object for a connection
 * and in flowIdentities, where it does replace the identity of every action.
 */
export function triggerProfile(profile) {
  const copy = { ...profile };
  triggerProfiles.add(copy);
  return copy;
}

function principals(packs) {
  const result = [];
  for (const pack of packs)
    for (const [name, profile] of Object.entries(pack.connectionPrincipals ?? {}))
      result.push({ pack: pack.id, name, profile });
  return result;
}

function packFlowTriggers(packs) {
  const flowTriggers = {};
  for (const pack of packs)
    for (const [connectorId, ops] of Object.entries(pack.flowTriggers ?? {}))
      for (const [operationId, entry] of Object.entries(ops)) {
        if (ownValue(ownValue(flowTriggers, connectorId), operationId))
          throw new Error(
            `Data pack ${pack.id}: flowTriggers.${connectorId}.${operationId} is declared by more than one pack`,
          );
        const byOperation = ownValue(flowTriggers, connectorId) ?? setOwn(flowTriggers, connectorId, {});
        setOwn(byOperation, operationId, { pack: pack.id, ...entry });
      }
  return flowTriggers;
}

function connectorCallOnce(provider, request, ctx, context, followAsync) {
  return typeof provider.poll === 'function' && context.asyncPattern !== false
    ? () => Promise.resolve(provider.invoke(request, ctx)).then((first) => followAsync(provider, request, ctx, first))
    : () => provider.invoke(request, ctx);
}

function dispatchConnectorResponse({ provider, request, ctx, pagination, retry, span, retried, paginate, once }) {
  const first = retry?.count ? retried(once, retry, ctx, span) : once();
  if (!pagination?.minimumItemCount) return first;
  return typeof first?.then === 'function'
    ? first.then((value) => paginate(provider, request, ctx, value, pagination, span))
    : paginate(provider, request, ctx, first, pagination, span);
}

function dispatchConnectorCall({
  connectorId,
  operationId,
  method,
  path,
  parameters,
  connection,
  context,
  pagination,
  retry,
  span,
  traces,
  setResolved,
  setOperationId,
  validateOperation,
  definitions,
  connections,
  store,
  defaultProviderId,
  resolve,
  registry,
  supportsOperation,
  clock,
  now,
  followAsync,
  retried,
  paginate,
}) {
  const operation = validateOperation(connectorId, { operationId, method, path, parameters });
  if (operation) {
    operationId = operation.operationId;
    setOperationId(operationId);
  }
  if (
    !connection &&
    definitions.has(connectorId) &&
    !Object.hasOwn(connections, connectorId) &&
    !defaultProviderId(connectorId, operationId)
  )
    fail('ConnectorNotSimulated', 'The connector operation has a definition but no simulated behaviour.');
  const resolved = connection ?? resolve({ connectorId, operationId, principal: context.principal });
  setResolved(resolved);
  const provider = registry.get(resolved.provider);
  if (!provider) fail('ConnectorNotConfigured', 'The connection names a provider that is not registered.');
  if (!supportsOperation(provider, connectorId, operationId))
    fail(
      definitions.has(connectorId) ? 'ConnectorNotSimulated' : 'OperationUnsupported',
      provider.reason?.(operationId) ?? 'The provider does not implement this connector operation.',
    );
  const ctx = {
    ...context,
    principal: resolved.principal,
    settings: resolved.settings ?? {},
    clock: clock ?? { now },
    connectionId: resolved.connectionId ?? null,
    ...(span ? { traceHeaders: traces.headers(span) } : {}),
  };
  const request = { connectorId, operationId, parameters };
  const once = connectorCallOnce(provider, request, ctx, context, followAsync);
  const dispatch = () =>
    dispatchConnectorResponse({ provider, request, ctx, pagination, retry, span, retried, paginate, once });
  const run = () => (span ? traces.run(span, dispatch) : dispatch());
  // The providers that answer from outside the transaction.
  return provider.outside ? askOutside(store, ctx.correlationId, run) : run();
}

// The merged body: every page's items, and the body's continuation key(s) naming `link` (the latest page's), or none.
function linked(body, items, link) {
  const { '@odata.nextLink': odata, nextLink, ...rest } = body;
  return {
    ...rest,
    value: items,
    ...(link && odata !== undefined ? { '@odata.nextLink': link } : {}),
    ...(link && nextLink !== undefined ? { nextLink: link } : {}),
  };
}

/**
 * customConnectors: compiled Solution custom connectors (custom-connector.mjs customConnectorsOf), an array or a function
 * answering the current array (sources reload); useCustomConnectors() replaces it later. Pack flowActions and flowTriggers
 * exports are reachable through flowActions() and flowTriggers(connectorId, operationId).
 * stateDirectory: the runtime's private state directory (the vault key of sealed connection tokens, built custom connector
 * script hosts); dotnet: the .NET SDK command that runs custom connector scripts.
 */
export function createConnectorRuntime({
  store,
  connections = {},
  providers = [],
  packs = [],
  diagnostic = () => {},
  clock,
  ids = store?.ids,
  messaging = null,
  scheduler = null,
  customConnectors = [],
  stateDirectory = null,
  dotnet,
  trustedScripts = [],
  // The capture-only outbox (organization-host.mjs providers.outbox) that pack connectors record into.
  outbox = null,
} = {}) {
  const now = () => clock?.now?.() ?? store?.clock?.now?.() ?? Date.now();
  const uuid = () => ids?.uuid?.() ?? randomUUID();
  const approvals = approvalsProvider(store, { now, uuid });
  const registry = new Map();
  const add = (provider) => {
    if (registry.has(provider.id)) throw new Error('Ambiguous connector provider: ' + provider.id);
    registry.set(provider.id, provider);
  };
  const definitions = new Map();
  for (const pack of packs)
    for (const [id, document] of Object.entries(pack.connectorDefinitions ?? {})) {
      if (definitions.has(id))
        throw new Error(`Data pack ${pack.id}: connectorDefinitions.${id} is declared by more than one pack`);
      definitions.set(id, compileDefinition(document));
    }
  const validateOperation = (connectorId, request) => {
    const definition = definitions.get(connectorId);
    return definition ? validateDefinition(definition, request) : null;
  };
  const fixtures = packs.flatMap((pack) => pack.httpFixtures ?? []);
  // Connection OAuth tokens (authorization code flow) per connection id: sealed in state.simulator.connectionTokens (flow-vault.mjs),
  // or in this runtime's memory without a store. A change commits on its own, also inside a flow run (service-state.mjs):
  // a run that fails keeps the refresh token that the authorization server gave it in exchange for the old one.
  const vault = flowVault(stateDirectory),
    memoryTokens = new Map();
  const tokens = {
    get(id) {
      const sealed = store?.state ? ownValue(store.state.simulator?.connectionTokens, id) : memoryTokens.get(id);
      const token = sealed ? (vault.open(sealed) ?? null) : null;
      // An expiry that is no date is one that has passed: the next call fetches another token.
      return token?.expiresAt == null || isDateTime(token.expiresAt) ? token : { ...token, expiresAt: 0 };
    },
    /** The committed token of a connection, for a call: a flow run's own copy of the state can hold an older one. */
    latest: async (id) => (store?.serviceRead ? store.serviceRead(() => tokens.get(id)) : tokens.get(id)),
    set(id, value) {
      if (!store?.transact) {
        value ? memoryTokens.set(id, vault.seal(value)) : memoryTokens.delete(id);
        return Promise.resolve();
      }
      return store.serviceTransact(() => {
        store.state.simulator ??= {};
        store.state.simulator.connectionTokens ??= {};
        const all = store.state.simulator.connectionTokens;
        if (value) setOwn(all, id, vault.seal(value));
        else delete all[id];
      });
    },
  };
  const scripts = createScriptHost({ stateDirectory, command: dotnet, trusted: trustedScripts });
  // { cancel, drained } of every sign-in whose loopback listener or token exchange has not finished (beginAuthorization).
  const pendingSignIns = new Set();
  [
    dataverseProvider(store, diagnostic),
    httpProvider(),
    fixtureProvider(fixtures),
    queueProvider(messaging),
    approvals,
    childFlowProvider(),
    outboxProvider(outbox),
  ].forEach(add);
  let ownScheduler = null;
  const tasks = () => {
    if (scheduler != null) return scheduler;
    if (store) return storeScheduler(store);
    ownScheduler ??= createScheduler({ clock: { now } });
    return ownScheduler;
  };
  // A wait on the scheduler that the caller's signal (a run cancellation) ends at once.
  const pause = (ms, signal = null, name = 'connector-retry') =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(aborted(signal));
      waitOutside(store);
      const onAbort = () => {
        tasks().cancel(handle);
        reject(aborted(signal));
      };
      const handle = tasks().schedule(
        () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        ms,
        { name, real: true },
      );
      if (handle === null) return reject(connectorError('ProviderUnavailable', 'The runtime is closing.'));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  const retryDelay = (policy, attempt) =>
    policy.type === 'exponential' ? policy.intervalMs * 2 ** (attempt - 1) : policy.intervalMs;
  // Retries a provider call on ProviderUnavailable/ProviderTimeout or an HTTP 429/5xx answer; each attempt is reported
  // through context.onAttempt and the waits run on the scheduler (the store's one by default), never a bare timer.
  async function retried(call, policy, ctx, span = null) {
    for (let attempt = 1; ; attempt++) {
      if (ctx.signal?.aborted) throw aborted(ctx.signal);
      let answer, error;
      try {
        answer = await call();
      } catch (cause) {
        error = cause;
      }
      ctx.onAttempt?.({
        attempt,
        ...(error ? { code: error.code ?? 'ProviderFailed' } : { statusCode: answer?.statusCode ?? null }),
      });
      span?.set({ attempts: attempt });
      if (!transient(answer, error) || attempt > policy.count) {
        if (error) throw error;
        return answer;
      }
      span?.event('retry', {
        attributes: {
          attempt,
          ...(error ? { code: error.code ?? 'ProviderFailed' } : { statusCode: answer?.statusCode ?? null }),
        },
      });
      await pause(retryDelay(policy, attempt), ctx.signal);
    }
  }
  // The asynchronous operation pattern of HTTP-based providers (http, fixture, custom connectors): an answer of 202 with a
  // Location header is polled with GET after Retry-After (1 second by default) until a non-202 answer, which is the result.
  // The budget is context.timeoutMs when the caller supplies one, else DEFAULT_CONNECTOR_TIMEOUT_MS; the run's cancellation
  // ends it; context.asyncPattern false (the action's DisableAsyncPattern operation option) answers the 202 as is.
  // Assumed: a 202 without a Location header is answered as is. A relative Location resolves against the URI of the
  // response that carried it (RFC 9110 section 10.2.2): the first against the request, a later one against the previous
  // status URL (a provider's poll answers it as statusUrl).
  async function followAsync(provider, request, ctx, answer) {
    const started = Date.now(),
      budget = timeBudgetMs(ctx.timeoutMs);
    let base = null;
    /* NOSONAR */ for (let polls = 0; answer?.statusCode === 202 && header(answer.headers, 'location'); polls++) {
      if (polls >= MAX_POLLS)
        fail('ProviderTimeout', 'The asynchronous operation did not finish within ' + MAX_POLLS + ' status polls.');
      const wait = retryAfterMs(header(answer.headers, 'retry-after'), Date.now()) ?? 1000;
      if (Date.now() - started + wait > budget)
        fail('ProviderTimeout', 'The asynchronous operation did not finish within the action time limit.');
      await pause(wait, ctx.signal, 'connector-async-poll');
      const location = header(answer.headers, 'location');
      // A poll takes at most the timer limit; the operation's budget is checked here, between polls, unclamped.
      const { statusUrl, ...polled } = await provider.poll(base ? new URL(location, base).href : location, request, {
        ...ctx,
        timeoutMs: Math.min(MAX_TIMER_DELAY, Math.max(1, budget - (Date.now() - started))),
      });
      answer = polled;
      base = statusUrl ?? base;
    }
    return answer;
  }

  for (const pack of packs) if (pack.connectors !== undefined) add(packProvider(pack, outbox));
  for (const provider of providers) add(provider);
  const named = principals(packs);
  const flowActions = Object.freeze(packFlowActions(packs));
  const flowTriggers = packFlowTriggers(packs);
  // Compiled custom connectors follow the current sources: their providers are replaced when the compiled list changes.
  let customSource = customConnectors,
    customList = null,
    customIds = [];
  const syncCustom = () => {
    const list = (typeof customSource === 'function' ? customSource() : customSource) ?? [];
    if (list === customList) return;
    for (const id of customIds) registry.delete(id);
    customIds = [];
    customList = list;
    for (const connector of list) {
      const provider = customConnectorProvider(connector, fixtures, store, {
        tokens,
        scripts,
        now,
        diagnostic,
        pendingSignIns,
      });
      if (registry.has(provider.id)) {
        diagnostic({ code: 'CONNECTOR_CUSTOM_DUPLICATE', connector: connector.name });
        continue;
      }
      registry.set(provider.id, provider);
      customIds.push(provider.id);
    }
  };

  // The built-in or pack provider for a connector id (pack connectors never shadow built-ins).
  const defaultProvider = (connectorId) => {
    const owners = [...registry.values()].filter(
      (p) => !EXPLICIT_PROVIDERS.has(p.id) && p.connectors.includes(connectorId),
    );
    const builtIn = owners.find((p) => !p.id.startsWith('pack:'));
    if (!builtIn && owners.length > 1)
      fail(
        'ConnectorNotConfigured',
        'More than one pack declares this connector; bind it through a project connection.',
      );
    return builtIn ?? owners[0] ?? null;
  };
  const localReferences = connectionIdsByName(connections);
  const localReference = (logicalName) => localReferences.get(String(logicalName).toLowerCase());
  /** An action that only sends, of a connector that no pack or other provider serves, goes to the outbox. */
  const capturedByDefault = (connectorId, operationId) =>
    Boolean(outbox) && Boolean(OUTBOX_OPERATIONS[connectorId]?.includes(operationId)) && !defaultProvider(connectorId);
  const defaultProviderId = (connectorId, operationId) =>
    defaultProvider(connectorId)?.id ?? (capturedByDefault(connectorId, operationId) ? 'outbox' : null);
  const principalOf = (value, provider, connectorId) => {
    if (value == null) return null;
    if (value.objectId != null) {
      const user = store?.recordPipeline?.organizationApi?.principals?.byObjectId(value.objectId);
      if (provider !== 'dataverse' || connectorId !== DATAVERSE_CONNECTOR || !user || user.isdisabled)
        fail('ConnectionUnauthorized', 'A Dataverse connection requires an enabled local organization user.');
      return {
        userId: user.systemuserid,
        evidence: 'Dataverse connection user roles',
        grants: [],
        dataverseSecurity: user,
      };
    }
    const name = typeof value === 'string' ? value : value.identity,
      pack = typeof value === 'string' ? null : (value.pack ?? null);
    const found = named.filter((p) => p.name === name && (!pack || p.pack === pack));
    if (found.length !== 1)
      fail(
        'ConnectionUnauthorized',
        found.length
          ? 'The connection principal name is ambiguous; name its pack.'
          : 'The connection principal is not declared by a trusted pack.',
      );
    return found[0].profile;
  };
  const supportsOperation = (provider, connectorId, operationId) =>
    Boolean(provider) &&
    provider.connectors.includes(connectorId) &&
    (provider.supportsOperation
      ? provider.supportsOperation(connectorId, operationId)
      : provider.operations.includes(operationId));

  function resolve({
    apiId,
    connectorId = connectorOf(apiId),
    connectionName = null,
    connectionReferences,
    connectionId = null,
    principal = null,
    operationId = null,
  } = {}) {
    syncCustom();
    if (principal?.unresolved) fail('ConnectionUnauthorized', principal.unresolved);
    const referenceLogicalName = referenceOf(connectionReferences, connectionName);
    // Only a pack override may replace an action’s own binding.
    if (connectionName != null && triggerProfiles.has(principal)) principal = null;
    const result = (provider, connection, id) => {
      if (!registry.has(provider))
        fail('ConnectorNotConfigured', 'The connection names a provider that is not registered.');
      const resolvedPrincipal = principal ?? principalOf(connection?.principal, provider, connectorId);
      // A token-only connector warning applies while the connection declares no static token reference.
      const warnings = connection?.settings?.auth?.token ? [] : (registry.get(provider).tokenWarnings ?? []);
      return {
        ...(warnings.length ? { warnings } : {}),
        connectorId,
        referenceLogicalName,
        connectionId: id ?? null,
        provider,
        principal: resolvedPrincipal,
        settings: connection?.settings ?? {},
        bound: registry.get(provider).capability.principal !== 'required' || Boolean(resolvedPrincipal),
      };
    };
    const unbound = (message) => {
      if (principal && connectorId === DATAVERSE_CONNECTOR) return result('dataverse', null, null); // flowIdentities override
      fail('ConnectionNotBound', message);
    };
    const call = { connectorId, operationId };
    const selection = selectConnectionId(connectionId, connectionName, referenceLogicalName, call, unbound);
    if (selection.result) return selection.result;
    connectionId = selection.connectionId;
    if (connectionId != null) return resolveBoundConnection(connectionId, call, result, unbound);
    const provider = defaultProviderId(connectorId, operationId);
    if (!provider) fail('ConnectorNotConfigured', 'No local provider or project connection serves this connector.');
    return result(provider, null, selection.deployed ?? null);
  }

  function selectConnectionId(connectionId, connectionName, referenceLogicalName, call, unbound) {
    if (connectionId != null) return { connectionId };
    if (connectionName == null)
      return { connectionId: Object.hasOwn(connections, call.connectorId) ? call.connectorId : null };
    if (!referenceLogicalName)
      return { result: unbound('The action connection is not declared in the flow connectionReferences.') };
    const row = (store?.state?.tables?.connectionreference ?? []).find((item) =>
      same(item.connectionreferencelogicalname, referenceLogicalName),
    );
    const local = isMessaging(call.connectorId)
      ? messagingConnection(row, referenceLogicalName, call, unbound)
      : dataverseReference(row, referenceLogicalName, call);
    if (local) return local;
    if (!row?.connectionid) return { result: unbound('The connection reference has no bound connection id.') };
    return { connectionId: row.connectionid };
  }

  // A local Dataverse identity keyed by the logical name needs no deployment row. An explicit deployment still wins.
  function dataverseReference(row, logicalName, { connectorId }) {
    if (row?.connectionid || connectorId !== DATAVERSE_CONNECTOR || !rowServes(row, connectorId)) return null;
    const id = localReference(logicalName);
    return id && connections[id]?.provider === 'dataverse' ? { connectionId: id } : null;
  }

  /**
   * The connection of a chat or mail action, whether a deployment binds an ID or not. The entry of the connection ID comes
   * before that of the logical name, and that before the one of the connector; the first one decides, also when it does not
   * serve the action. Without an entry, an action that only sends is captured and null leaves the others refused.
   */
  function messagingConnection(row, logicalName, { connectorId, operationId }, unbound) {
    const other = 'The connection reference belongs to another connector.';
    if (!rowServes(row, connectorId)) return { result: unbound(other) };
    if (row?.connectionid && Object.hasOwn(connections, row.connectionid)) return { connectionId: row.connectionid };
    const named = localReference(logicalName);
    if (named === null) return { result: unbound('Two project connections have this logical name in another case.') };
    const id = named ?? (Object.hasOwn(connections, connectorId) ? connectorId : null);
    if (id !== null) {
      const provider = registry.get(connections[id]?.provider);
      return provider && !provider.connectors.includes(connectorId)
        ? { result: unbound('The provider of the project connection does not serve this connector.') }
        : { connectionId: id };
    }
    return capturedByDefault(connectorId, operationId) ? { connectionId: null, deployed: row?.connectionid } : null;
  }

  function resolveBoundConnection(connectionId, { connectorId, operationId }, result, unbound) {
    const connection = Object.hasOwn(connections, connectionId) ? connections[connectionId] : null;
    if (!connection) return unbound('The bound connection id is not declared in the project connections.');
    if (connection.connector && connection.connector !== connectorId)
      return unbound('The bound connection belongs to another connector.');
    return result(
      connection.provider ??
        defaultProviderId(connectorId, operationId) ??
        fail(
          definitions.has(connectorId) ? 'ConnectorNotSimulated' : 'ConnectorNotConfigured',
          'No provider serves this connector.',
        ),
      connection,
      connectionId,
    );
  }

  const supports = (connectorId, operationId, providerId) => {
    syncCustom();
    return supportsOperation(
      registry.get(providerId ?? defaultProviderId(connectorId, operationId)),
      connectorId,
      operationId,
    );
  };
  // Why a connector operation is not served, when a compiled custom connector says so (its blocking diagnostic).
  const unsupportedReason = (connectorId, operationId) => {
    syncCustom();
    const custom = customIds.map((id) => registry.get(id)).find((p) => p.connectors.includes(connectorId));
    if (!custom) {
      const definition = definitions.get(connectorId);
      if (!definition) return null;
      return definition.operations.has(operationId)
        ? 'ConnectorNotSimulated: the operation has no simulated behaviour.'
        : 'CONNECTOR_OPERATION_UNKNOWN: the connector definition has no such operation.';
    }
    if (custom.blocked) return `${custom.blocked.code}: ${custom.blocked.message}`;
    return custom.operations.includes(operationId)
      ? null
      : (custom.reason?.(operationId) ??
          `CONNECTOR_OPERATION_UNKNOWN: the custom connector has no operation ${operationId}.`);
  };

  /** Returns the result directly when the provider answers synchronously (built-in Dataverse), else a Promise. Always await it.
   * retry: a parseRetryPolicy result; the call is then always a Promise. */
  function invoke({
    connectorId,
    operationId,
    method,
    path,
    parameters = {},
    connection,
    context = {},
    pagination,
    retry = null,
  } = {}) {
    const started = now();
    syncCustom();
    let resolved;
    // Tracing (docs/design/tracing.md): one connector span per call (never per page or attempt); the provider runs inside it, so
    // Dataverse provider writes nest under it. context.secure (a sealed flow run) captures no parameters or result.
    const traces = store?.traces?.enabled ? store.traces : null,
      span =
        traces?.start({
          kind: 'connector',
          name: connectorId + '/' + (operationId ?? [method, path].filter(Boolean).join(' ')),
          module: 'connectors',
          operation: 'invoke',
          attributes: {
            connectorId: connectorId ?? null,
            operationId: operationId ?? null,
            caller: context.caller ?? null,
            runId: context.runId ?? null,
            actionPath: context.actionPath ?? null,
            ...(context.secure ? { secure: true } : {}),
          },
          ...(context.secure ? {} : { input: () => parameters }),
        }) ?? null;
    const facts = (status) => ({
      operationId: operationId ?? null,
      provider: resolved?.provider ?? null,
      connectionId: resolved?.connectionId ?? null,
      status,
    });
    const errorDetail = (error) => (error?.message ? `: ${error.message}` : '');
    const note = (status, error) =>
      diagnostic({
        code: 'CONNECTOR_INVOKE',
        // Human facts (Findings): the operation, the Dataverse table it names (entityName), a sentence.
        name: operationId ?? connectorId,
        entity: typeof parameters?.entityName === 'string' ? parameters.entityName : null,
        message: `${operationId ?? 'An operation'} of ${connectorId} answered ${status}${errorDetail(error)}.`,
        connectorId,
        operationId,
        reference: resolved?.referenceLogicalName ?? null,
        connectionId: resolved?.connectionId ?? null,
        provider: resolved?.provider ?? null,
        principalId: resolved?.principal?.userId ?? null,
        caller: context.caller ?? null,
        status,
        ...(error ? { error } : {}),
        durationMs: now() - started,
        correlationId: context.correlationId ?? null,
      });
    // A provider's own exception is answered as ProviderFailed (or ProviderTimeout) with the exception as its (non-enumerable)
    // cause; the span keeps the provider's own code (else the mapped one), message and cause (D-R3-4) and names the mapped
    // code. A sealed call (context.secure) keeps the mapped message, since the provider's may echo a sealed value.
    const failed = (error) => {
      let mapped;
      if (error instanceof DataError) mapped = error;
      else if (['TimeoutError', 'AbortError'].includes(error?.name))
        mapped = connectorError('ProviderTimeout', 'The connector provider timed out.');
      else mapped = connectorError('ProviderFailed', 'The connector provider failed.');
      if (mapped !== error)
        Object.defineProperty(mapped, 'cause', { value: error, configurable: true, writable: true });
      note(mapped.status, mapped.code);
      span
        ?.set({ ...facts(mapped.status), ...(mapped === error ? {} : { mappedCode: mapped.code }) })
        .fail(mapped === error ? error : providerFailure(error, mapped, context.secure));
      throw mapped;
    };
    // An answer of 400 or more records the provider's own error (its body's error code and message) on the span.
    const finish = (answer) => {
      note(answer?.statusCode ?? null);
      if (span) {
        if (!context.secure) span.output(() => answer);
        if (Number(answer?.statusCode) >= 400)
          recordHttpError(span, answer.statusCode, answerError(answer, context.secure));
        span.end({ status: statusFromHttp(answer?.statusCode), attributes: facts(answer?.statusCode ?? null) });
      }
      return answer;
    };
    let answer;
    try {
      answer = dispatchConnectorCall({
        connectorId,
        operationId,
        method,
        path,
        parameters,
        connection,
        context,
        pagination,
        retry,
        span,
        traces,
        setResolved: (value) => (resolved = value),
        setOperationId: (value) => (operationId = value),
        validateOperation,
        definitions,
        connections,
        store,
        defaultProviderId,
        resolve,
        registry,
        supportsOperation,
        clock,
        now,
        followAsync,
        retried,
        paginate,
      });
    } catch (error) {
      return failed(error);
    }
    return typeof answer?.then === 'function' ? answer.then(finish, failed) : finish(answer);
  }

  // Follow nextLink until minimumItemCount items or maxPages pages; a first page without nextLink stays synchronous.
  function paginate(provider, request, ctx, first, { minimumItemCount, maxPages = 10 }, span = null) {
    if (!first?.nextLink || !Array.isArray(first.body?.value)) return first;
    return (async () => {
      const items = [...first.body.value];
      let last = first,
        pages = 1;
      while (last.nextLink && items.length < minimumItemCount) {
        if (pages >= maxPages) {
          diagnostic({
            code: 'CONNECTOR_PAGINATION_TRUNCATED',
            connectorId: request.connectorId,
            operationId: request.operationId,
            pages,
            items: items.length,
            minimumItemCount,
            correlationId: ctx.correlationId ?? null,
          });
          return { ...first, body: linked(first.body, items, last.nextLink), nextLink: last.nextLink };
        }
        last = await provider.invoke({ ...request, nextLink: last.nextLink }, ctx);
        // A failed later page fails the action with that page's status and body, as a failed first page does.
        if (Number.isInteger(last?.statusCode) && (last.statusCode < 200 || last.statusCode > 299)) return last;
        if (!Array.isArray(last?.body?.value)) fail('ProviderFailed', 'A later page has no value array.');
        items.push(...last.body.value);
        pages++;
        span?.event('page', { attributes: { page: pages, items: items.length } }).set({ pages });
      }
      const { nextLink, ...rest } = first;
      return { ...rest, body: linked(first.body, items, null) };
    })();
  }
  const flowActionRecord = () =>
    Object.keys(flowActions).length
      ? [
          capability('flow-actions:pack', {
            level: 'contract',
            operations: Object.keys(flowActions).map((name) => ({ name, level: 'contract' })),
            requires: ['pack:flowActions'],
          }),
        ]
      : [];
  const flowTriggerRecord = () =>
    Object.keys(flowTriggers).length
      ? [
          capability('flow-triggers:pack', {
            level: 'contract',
            operations: Object.entries(flowTriggers).flatMap(([c, ops]) =>
              Object.keys(ops).map((o) => ({ name: `${c}/${o}`, level: 'contract' })),
            ),
            requires: ['pack:flowTriggers'],
          }),
        ]
      : [];
  return {
    resolve,
    supports,
    validateOperation,
    hasDefinition: (connectorId) => definitions.has(connectorId),
    invoke,
    unsupportedReason,
    /** The parameters of a Dataverse action that its operation does not define (unknownFields). */
    unknownFields: (operationId, parameters) => unknownFields(store, operationId, parameters),
    /** Pack flowActions handlers by action type (flow-actions.mjs). */
    flowActions: () => flowActions,
    /** The pack flowTriggers entry { pack, subscribe, unsubscribe, poll? } for a connector trigger operation, or null. */
    flowTriggers: (connectorId, operationId) => ownValue(ownValue(flowTriggers, connectorId), operationId),
    /** Replaces the compiled custom connectors (an array or a function answering the current array). */
    useCustomConnectors(value) {
      customSource = value;
      customList = null;
      syncCustom();
    },
    /** OAuth sign-in of a project connection whose custom connector uses the authorization code flow: authorize(connectionId)
     * answers { authorizeUrl, redirectUri, expiresAt, completion }; status(connectionId) answers { signedIn, expiresAt } (never a token). */
    oauth: {
      async authorize(connectionId, options = {}) {
        syncCustom();
        const connection = Object.hasOwn(connections, connectionId) ? connections[connectionId] : null;
        if (!connection) throw new DataError('No project connection has this id.', 404, 'ConnectionNotFound');
        const provider = registry.get(connection.provider ?? defaultProvider(connection.connector)?.id);
        if (provider?.oauth?.flow !== 'accessCode')
          throw new DataError(
            'This connection does not sign in with the OAuth authorization code flow.',
            400,
            'ConnectionNotAuthorizationCode',
          );
        return provider.oauth.begin(connectionId, connection.settings ?? {}, options);
      },
      status(connectionId) {
        const token = tokens.get(connectionId);
        return {
          connectionId,
          signedIn: Boolean(token),
          expiresAt: expiryText(token?.expiresAt),
          refreshable: Boolean(token?.refresh_token),
        };
      },
      /** Every project connection with its sign-in kind (accessCode when its custom connector uses the authorization code flow). */
      list() {
        syncCustom();
        return Object.entries(connections).map(([connectionId, connection]) => {
          const provider = registry.get(connection.provider ?? defaultProvider(connection.connector)?.id);
          const signIn = provider?.oauth?.flow === 'accessCode' ? 'accessCode' : null;
          return {
            connectionId,
            connector: connection.connector ?? null,
            provider: provider?.id ?? null,
            signIn,
            ...(signIn ? { signedIn: Boolean(tokens.get(connectionId)) } : {}),
          };
        });
      },
    },
    /** Approval records (state.simulator.approvals); respond() answers the outputs of the waiting action. */
    approvals: {
      get: approvals.get,
      outputs: approvals.outputs,
      list: approvals.list,
      respond: approvals.respond,
      close: approvals.close,
    },
    /** Cancels every pending sign-in: its completion rejects, and the close answers once each sign-in's loopback listener has
     * closed and its token exchange has returned. */
    async close() {
      const signIns = [...pendingSignIns];
      for (const { cancel } of signIns) cancel();
      await Promise.allSettled(signIns.map(({ drained }) => drained()));
    },
    providers: () => {
      syncCustom();
      return [...registry.values()].map((p) => ({
        id: p.id,
        connectors: [...p.connectors],
        operations: p.capability.operations,
        level: p.capability.level,
      }));
    },
    describe: () => {
      syncCustom();
      return [
        ...[...registry.values()].map((p) => structuredClone(p.capability)),
        ...flowActionRecord(),
        ...flowTriggerRecord(),
      ];
    },
  };
}

// ---- validators the project config and pack-export registries call

// The `connections` contract lives in connection-settings.mjs, so the config-load path validates it without this module.
export { connectionSettings } from './connection-settings.mjs';

const packFail = (packId, message) => {
  throw new Error(`Data pack ${packId}: ${message}`);
};
/** Per-export validators for the pack-export registry; each throws an Error naming the pack. */
export const CONNECTOR_PACK_EXPORTS = {
  connectorDefinitions: {
    check(value, packId) {
      if (!isMap(value)) packFail(packId, 'connectorDefinitions must map connector ids to Swagger 2.0 documents');
      for (const [id, document] of Object.entries(value)) {
        if (!/^[\w.-]{1,250}$/.test(id)) packFail(packId, `connectorDefinitions.${id} is not a connector id`);
        try {
          compileDefinition(document);
        } catch (error) {
          packFail(packId, `connectorDefinitions.${id}: ${error.message}`);
        }
      }
    },
  },
  connectors: {
    check(value, packId) {
      if (!isMap(value)) packFail(packId, 'connectors must map connector ids to { operations }');
      for (const [id, connector] of Object.entries(value)) {
        if (!/^[\w.-]{1,250}$/.test(id) || id === DATAVERSE_CONNECTOR || id === 'http' || id === CHILD_FLOW_CONNECTOR)
          packFail(packId, `connectors.${id} is not a pack connector id`);
        if (!isMap(connector) || !isMap(connector.operations) || Object.keys(connector).some((k) => k !== 'operations'))
          packFail(packId, `connectors.${id} must be { operations }`);
        for (const [operation, handler] of Object.entries(connector.operations))
          if (!operation.trim() || typeof handler !== 'function')
            packFail(packId, `connectors.${id}.operations.${operation} must be a function`);
      }
    },
  },
  httpFixtures: {
    check(value, packId) {
      if (!Array.isArray(value)) packFail(packId, 'httpFixtures must be an array');
      const ids = new Set();
      for (const fixture of value) {
        if (!isMap(fixture) || typeof fixture.id !== 'string' || !fixture.id.trim() || ids.has(fixture.id))
          packFail(packId, 'every http fixture needs a unique id');
        ids.add(fixture.id);
        if (typeof fixture.method !== 'string' || !/^(?:\*|[A-Za-z]+)$/.test(fixture.method))
          packFail(packId, `http fixture ${fixture.id} needs a method or *`);
        if (!(fixture.url instanceof RegExp) || fixture.url.global || fixture.url.sticky)
          packFail(packId, `http fixture ${fixture.id} url must be a RegExp without g or y flags`);
        if (typeof fixture.respond !== 'function')
          packFail(packId, `http fixture ${fixture.id} respond must be a function`);
      }
    },
  },
  connectionPrincipals: {
    check(value, packId) {
      if (!isMap(value)) packFail(packId, 'connectionPrincipals must map names to backend profiles');
      for (const [name, profile] of Object.entries(value)) {
        if (!name.trim()) packFail(packId, 'connectionPrincipals needs non-empty names');
        try {
          validateServiceProfile(profile);
        } catch {
          packFail(packId, `connectionPrincipals.${name} needs userId, evidence and explicit grants`);
        }
      }
    },
  },
};

registerSettingParser('connections', connectionsSettingParser);
for (const [name, spec] of Object.entries(CONNECTOR_PACK_EXPORTS)) registerPackExport(name, spec);
