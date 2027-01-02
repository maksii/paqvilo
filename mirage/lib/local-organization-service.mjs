import { inspect } from 'node:util';
import { cloneStateData } from './state-clone.mjs';
import { parseXmlDocument } from './fetchxml-engine.mjs';
import { DataError } from './data-error.mjs';
import { executeBulkRecords, executeBulkRecordsAsync } from './plugin-bulk.mjs';
import { associationBinding, executeAssociation, executeAssociationAsync } from './plugin-association.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { fieldKind } from './dataverse-values.mjs';
import { isElastic, recordKey } from './dataverse-elastic.mjs';
import { odataToSdkQuery, sdkQueryParameters } from './plugin-query.mjs';
import { rolePrivileges } from './dataverse-link-privileges.mjs';
import { isOwnParties, listedParties } from './dataverse-activity-parties.mjs';
import { canonicalSdkId, sdkValueToRecord } from './plugin-sdk-values.mjs';
export { sdkValueToRecord };
import { pluginStoreScope } from './plugin-execution-lifetime.mjs';
import { withoutPrivileges } from './dataverse-security.mjs';
import { assertParentCustomer, missingLookup, missingReference, writtenReferenceTable } from './reference-target.mjs';

const fail = (message, code = 'LocalOrganizationServiceUnsupported', status = 501) => {
  throw new DataError(message, status, code);
};
// Use the same XML grammar for service grants, SDK dispatch and the query engine.
export function sdkFetchTables(xml) {
  let fetch;
  try {
    fetch = parseXmlDocument(xml, { root: 'fetch' });
  } catch (error) {
    // The organization service answers a query that is not XML as the Dataverse Web API does (live 2026-12-22, a plug-in
    // FetchExpression).
    if (error.details?.malformedXml)
      throw new DataError('Invalid XML.', 400, 'InvalidRequest', { innerCode: '0x80040201' });
    throw error;
  }
  const root = fetch.children.find((node) => node.name === 'entity');
  if (!root?.attrs.name) fail('FetchXML entity is missing.');
  const tables = [root.attrs.name];
  function collectLinks(node) {
    for (const child of node.children) {
      if (child.name === 'link-entity') tables.push(child.attrs.name);
      collectLinks(child);
    }
  }
  collectLinks(root);
  return tables;
}

// A missing row, in the words and code an SDK caller receives (recorded native sdkSurface: Update of a missing row).
// A refusal raised before the write starts (plugin transaction semantics: data.mjs markPluginTransactionFailure).
const beforeWrite = (check) => {
  try {
    return check();
  } catch (error) {
    if (error instanceof DataError) error.details = { ...error.details, refusedBeforeWrite: true };
    throw error;
  }
};
const notFound = (store, entity, id) => {
  throw new DataError(
    `Entity '${store.resolveMapping(entity).logicalName}' With Id = ${id?.id ?? id?.value ?? id} Does Not Exist`,
    404,
    'NotFound',
    { innerCode: '0x80040217' },
  );
};
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const own = (o, k) => o != null && Object.hasOwn(o, k);
const CHOICE_KINDS = new Set(['choice', 'multichoice']);
const RESERVED_NAMES = new Set(['constructor', 'prototype', '__proto__']);

// The first sentence is the released text of this refusal, which a project may match.
/** Refuses an object or a list that is no value, no reference and no related row. */
export const unsupportedGraph = () =>
  fail(
    'Backend deep writes require an explicit security adapter. ' +
      'The object value is no reference and no related row of the table.',
  );

function validateGraphReference(key, value, entity, values, { store, localIdentity, authorize, operation }) {
  const mapping = store.resolveMapping(entity);
  const write = { operation, columns: Object.keys(values) };
  const table = writtenReferenceTable(store, mapping, key, { name: value.logical_name, id: value.id }, write);
  if (!table) unsupportedGraph();
  value.logical_name = table;
  const target = store.resolveMapping(value.logical_name);
  assertParentCustomer(mapping, key, target.logicalName);
  const partition = value.partitionid ?? values[`${key}pid`];
  const reference = storeKeyOf(store, value.logical_name, value, partition);
  const found = store.get(value.logical_name, reference, localIdentity, { skipPluginRead: true });
  if (found) {
    authorize(value.logical_name, 'read', found);
    value.id = found[target.idColumn];
    if (isElastic(target)) {
      value.partitionid = found.partitionid ?? null;
      values[`${key}pid`] = value.partitionid;
    }
    return;
  }
  if (isElastic(target) && partition == null && !value.keyAttributes) {
    authorize(value.logical_name, 'read');
    value.partitionid = null;
    values[`${key}pid`] = null;
    return;
  }
  throw missingLookup(mapping, key, target, value.id ?? reference, operation);
}

// A bound row that is missing is named by the schema name of its table, as in the records pipeline (recorded 2027-01-01, two runs,
// for the contact of a party).
const missingBound = (store, entity, id) => {
  throw missingReference(store.resolveMapping(entity), id);
};
/** The entity set and the key that a lookup binding names, as [set, key]. */
export function boundRow(binding) {
  const match = /^\/?([a-z]\w*)\((.+)\)$/i.exec(binding ?? '');
  if (!match) fail('Unsupported backend lookup binding.');
  return [match[1], match[2]];
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function validateGraphValue(
  key,
  value,
  entity,
  values,
  { store, localIdentity, rawGet, isChoiceList, invalidChoice, authorize, operation, rolesDecide },
) {
  if (key.endsWith('@odata.bind')) {
    for (const binding of [value].flat()) {
      if (binding === null) continue;
      rawGet(...boundRow(binding), missingBound);
    }
    return;
  }
  // An empty name is recorded for a Create and an Update.
  const named = value?.logical_name || (value?.logical_name === '' && operation);
  if (typeof value === 'object' && named && (value.id || value.keyAttributes)) {
    validateGraphReference(key, value, entity, values, { store, localIdentity, authorize, operation });
    return;
  }
  if (Array.isArray(value) && isChoiceList(entity, key)) {
    const options = store.fieldDefinition(entity, key)?.options;
    if (value.some((option) => invalidChoice(options, option)))
      fail('Backend choices require source-valid Int32 option values.');
    return;
  }
  if (!value || typeof value !== 'object' || isExactNumeric(value)) return;
  const relationship = operation && relatedNavigation(store, entity, key);
  if (!relationship) unsupportedGraph();
  // The records pipeline refuses the related rows of an update, except the parties of an activity, and checks the roles of a
  // Dataverse user on each row. Explicit grants are checked here: Create on the table of a related row, and its own values.
  // The parties of an activity need no grant of their own: the one on the activity (create or update) was checked.
  if (rolesDecide) return;
  const partOfRow = isOwnParties(relationship);
  for (const row of [value].flat()) {
    if (!row || typeof row !== 'object') unsupportedGraph();
    if (!partOfRow) authorize(relationship.entity, 'create', row);
    for (const [name, item] of Object.entries(row))
      validateGraphValue(name, item, relationship.entity, row, {
        store,
        localIdentity,
        rawGet,
        isChoiceList,
        invalidChoice,
        authorize,
        operation: 'create',
      });
  }
}
// The relationship a body key names, when its value is a related row or a list of them. A choice column holds option values
// only: an object in it is never a related row, also when a relationship has the name of the column.
function relatedNavigation(store, entity, key) {
  if (key.includes('@') || CHOICE_KINDS.has(fieldKind(store.fieldDefinition(entity, key)))) return null;
  const relationships = store.relationshipsFor(store.resolveMapping(entity), { dataverse: true });
  return own(relationships, key) ? relationships[key] : null;
}

// Whether plain query options reach past the root table's own fields: an aggregate, or a navigation path.
function beyondRootFields(options) {
  const navigates = (name) => String(options[name] ?? '').includes('/');
  return options.$apply || navigates('$filter') || navigates('$select') || navigates('$orderby');
}

function queryVirtualRecords({
  awaitIo,
  entity,
  logical,
  params,
  unmask,
  allowed,
  records,
  context,
  virtualRead,
  store,
  requestOptions,
  sdkQuery,
  localIdentity,
  responseToken,
}) {
  const c = context();
  const execute = (queryParams) => {
    const virtual = virtualRead(entity, {
      request: {
        select: queryParams.$select ?? null,
        filter: queryParams.$filter ?? null,
        orderby: queryParams.$orderby ?? null,
        top: queryParams.$top == null ? null : Number(queryParams.$top),
      },
    });
    return {
      value: virtual.rows
        .filter((row) => !allowed || allowed(row))
        .map((row) => records.projectInternal(c, logical, row, { unmask, single: false })),
    };
  };
  if (
    !store.pluginPipeline ||
    !store.pluginPipelineActive({
      entity: logical,
      operation: 'retrievemultiple',
      bypassStepIds: requestOptions.bypassStepIds,
      bypassCustomPlugins: requestOptions.bypassCustomPlugins === true,
    })
  )
    return execute(params);
  return store.retrieveMultipleOperation(
    logical,
    sdkQuery ?? odataToSdkQuery(logical, params, store, { nullsMatch: true }),
    localIdentity,
    (query) => {
      if (!['QueryExpression', 'QueryByAttribute'].includes(query.$type) || query.entityName !== logical)
        fail('Virtual RetrieveMultiple must retain its bound table and query type.');
      return execute(sdkQueryParameters(query));
    },
    'value',
    responseToken,
    {
      awaitIo,
      bypassCustomPlugins: requestOptions.bypassCustomPlugins === true,
      bypassStepIds: requestOptions.bypassStepIds,
    },
  );
}

function runAssociationRecords({
  records,
  store,
  entity,
  id,
  relationship,
  related,
  associate,
  awaitIo,
  effectiveAssociation,
  localIdentity,
  savepoint,
  run,
  context,
  internal,
}) {
  if (!records) return savepoint(run);
  if (!uuid.test(id)) fail('SDK association requires a valid source ID.', 'LocalSdkRelationshipInput', 400);
  const { mapping, navigation, rel } = associationBinding(store, entity, relationship, related, localIdentity);
  const operation = associate ? 'associate' : 'disassociate';
  const [logical, rowId, via, ids] =
    rel.many !== false
      ? [mapping.logicalName, id, navigation, related.values.map((ref) => ref.id)]
      : [rel.entity, related.values[0].id, rel.partner, [id]];
  const entry = associate ? 'associateInternal' : 'disassociateInternal';
  const link = { mapping, rel, id, relatedIds: related.values.map((ref) => ref.id) };
  // records' association steps yield the write's promise without sync (dataverse-records.mjs associationSteps).
  if (awaitIo)
    return savepoint(() =>
      records[entry](context(), logical, rowId, via, ids, { authorized: true, write: run, effectiveAssociation, link }),
    );
  return savepoint(() =>
    internal(operation, entity, (opts) =>
      records[entry](context(), logical, rowId, via, ids, { ...opts, write: run, effectiveAssociation, link }),
    ),
  );
}

/** One part of an SDK alternate key: a scalar, or a lookup (the referenced row's id, as an EntityReference converts to). */
function sdkKeyPart(name, value) {
  if (!/^[a-z]\w*$/i.test(name) || RESERVED_NAMES.has(name)) fail('Invalid SDK key attribute.', 'InvalidKey', 400);
  if (typeof value === 'string') return `${name}=${uuid.test(value) ? value : "'" + value.replaceAll("'", "''") + "'"}`;
  if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') return `${name}=${value}`;
  if (value && typeof value === 'object' && uuid.test(value.id ?? '') && typeof value.logical_name === 'string')
    return `${name}=${value.id}`;
  return fail('SDK key attributes require scalar values.', 'InvalidKey', 400);
}

/** Preserve typed SDK alternate keys; an elastic primary key is scoped by its opaque partition. */
export function sdkRecordKey(store, entity, target, partitionId) {
  const mapping = store.resolveMapping(entity);
  const keys = target && typeof target === 'object' ? target.keyAttributes : null;
  if (keys && Object.keys(keys).length) {
    const values = Object.fromEntries(Object.entries(keys).map(([name, value]) => [name, sdkValueToRecord(value)]));
    if (isElastic(mapping) && !own(values, mapping.idColumn) && uuid.test(target.id ?? ''))
      values[mapping.idColumn] = target.id;
    return Object.entries(values)
      .map(([name, value]) => sdkKeyPart(name, value))
      .join(',');
  }
  const id = target && typeof target === 'object' ? (target.id ?? target.value) : target;
  return isElastic(mapping) && partitionId != null
    ? recordKey(mapping, { [mapping.idColumn]: id, partitionid: partitionId })
    : id;
}

/** The store key of a service target. A KeyAttributes target names its row through a declared alternate key (store.findByKey);
 * that row's primary key then takes the primary-key path, so authorisation and errors match the primary key. */
function storeKeyOf(store, entity, target, partitionId) {
  const key = sdkRecordKey(store, entity, target, partitionId);
  if (!Object.keys(target?.keyAttributes ?? {}).length) return key;
  const mapping = store.resolveMapping(entity);
  const row = store.findByKey(mapping, key, { readOnly: true });
  if (!row) notFound(store, entity, key);
  return sdkRecordKey(store, entity, row[mapping.idColumn], row.partitionid);
}

// assign and share are the SDK Assign and sharing privileges (prvAssign, prvShare); principals.authorize maps them by name.
const OPERATIONS = new Set(['read', 'create', 'update', 'delete', 'associate', 'disassociate', 'assign', 'share']);
const BULK_MESSAGES = new Set(['CreateMultiple', 'UpdateMultiple']);
const tableName = (value) => /^[a-z][a-z0-9_]*$/i.test(value ?? '');
const evidenced = (value) => typeof value === 'string' && Boolean(value.trim());
// Message names compare without the Web API namespace and without case: the flow designer writes
// Microsoft.Dynamics.CRM.<name>.
export const messageName = (name) => String(name).replace(/^Microsoft\.Dynamics\.CRM\./i, '');
const messageKey = (name) => messageName(name).toLowerCase();
/** Whether a profile may execute a message at all. The security roles of a Dataverse user (and SYSTEM) decide inside the
 * message, as on the Web API: its execute privilege and the rows it reads and writes. Any other profile needs a grant that
 * names the message. */
export const holdsMessageGrant = (profile, name) =>
  Boolean(profile.dataverseSecurity) ||
  profile.grants.some(
    (grant) =>
      typeof grant.message === 'string' &&
      messageKey(grant.message) === messageKey(name) &&
      grant.operations.includes('execute'),
  );
/** The check before a profile executes a message. */
export function authorizeMessage(profile, name) {
  if (!holdsMessageGrant(profile, name))
    fail(`Local backend profile denied execute on ${name}.`, 'LocalBackendPermissionDenied', 403);
}
// A message grant ({ message, operations: ['execute'] }) authorizes executeMessageInternal (dataverse-customapi.mjs).
const messageGrant = (grant) =>
  typeof grant?.message === 'string' &&
  Boolean(grant.message) &&
  grant.entity === undefined &&
  Array.isArray(grant.operations) &&
  grant.operations.length > 0 &&
  grant.operations.every((op) => op === 'execute') &&
  grant.predicate === undefined;
// Append and Append To are privileges of a role. An explicit grant has no such operation: a bind needs Read on the bound row.
const BIND_PRIVILEGE = /^append(?:to)?$/i;
/** What is wrong with a grant of a backend profile, with the value and the allowed ones; null for a valid grant. */
function grantProblem(grant) {
  if (messageGrant(grant)) return null;
  if (!grant || typeof grant !== 'object')
    return `${inspect(grant)} is not { entity, operations } or { message, operations: ['execute'] }.`;
  const { entity, message, operations, predicate } = grant;
  if (message !== undefined && entity === undefined)
    return `a grant on message ${inspect(message)} needs the message name and operations: ['execute'], without a predicate.`;
  if (!tableName(entity)) return `entity ${inspect(entity)} is not the logical name of a table.`;
  if (!Array.isArray(operations)) return `operations of ${entity} is ${inspect(operations)}, not a list.`;
  const unknown = operations.find((op) => !OPERATIONS.has(op));
  if (operations.some((op) => !OPERATIONS.has(op))) {
    const hint = BIND_PRIVILEGE.test(unknown) ? ' To bind a row, grant read on the table of that row.' : '';
    return `operation ${inspect(unknown)} on ${entity} is unknown. Allowed: ${[...OPERATIONS].join(', ')}.${hint}`;
  }
  if (predicate !== undefined && typeof predicate !== 'function')
    return `predicate of ${entity} is ${inspect(predicate)}, not a function.`;
  return null;
}
const invalidBulkTable = (table) =>
  !table ||
  !tableName(table.entity) ||
  table.tableType !== 'standard' ||
  !evidenced(table.evidence) ||
  !Array.isArray(table.messages) ||
  !table.messages.length ||
  table.messages.some((message) => !BULK_MESSAGES.has(message));

// The lower-case message names the organization's sdkmessagefilter rows cover for a table; null without a catalogue.
const lowerId = (value) => String(value && typeof value === 'object' ? value.id : (value ?? '')).toLowerCase();
export function messageFilters(store, entity) {
  const filters = store.tableRows('sdkmessagefilter');
  if (!filters.length) return null;
  const names = new Map(store.tableRows('sdkmessage').map((row) => [lowerId(row.sdkmessageid), row.name]));
  return new Set(
    filters
      .filter((row) => row.primaryobjecttypecode === entity)
      .map((row) => String(names.get(lowerId(row.sdkmessageid)) ?? '').toLowerCase()),
  );
}

function assertBulkAvailable(store, profile, entity, operation) {
  const message = operation === 'createmultiple' ? 'CreateMultiple' : 'UpdateMultiple';
  // Natively the table's sdkmessagefilter for the message makes it available (recorded native sdkSurface: a
  // plug-in's UpdateMultiple/CreateMultiple on custom tables); a profile's bulkTables entry is an optional extra.
  const granted = (profile.bulkTables ?? []).some(
    (table) => table.entity === entity && table.messages.includes(message),
  );
  const filters = granted ? null : messageFilters(store, entity);
  if (!granted && !filters?.has(message.toLowerCase())) {
    // A table whose filter catalogue lacks the message: the platform's MessageProcessor.Empty refusal (the recorded
    // native fault of Merge on a table without its filter; assumed the same for the bulk messages).
    if (filters?.size)
      throw new DataError(
        `The '${message}' method does not support entities of type '${entity}'. MessageProcessorCache returned MessageProcessor.Empty. `,
        400,
        'InvalidRequest',
        { innerCode: '0x80040800' },
      );
    fail(
      'Bulk requires explicit source-evidenced standard table and available SDK message capability.',
      'LocalPluginBulkUnsupported',
    );
  }
  // The elastic bulk semantics (per-target commits) are not implemented for SDK callers.
  if (tableName(entity) && isElastic(store.resolveMapping(entity)))
    fail('SDK bulk on an elastic table is not supported locally.', 'LocalPluginBulkUnsupported');
}

/** Explicit local backend grants are independent of portal roles. No default system user. */
export function validateServiceProfile(profile) {
  if (profile?.unresolved) fail(profile.unresolved, 'LocalBackendIdentityRequired', 409);
  if (!profile || !uuid.test(profile.userId ?? '') || !evidenced(profile.evidence) || !Array.isArray(profile.grants))
    fail(
      'A project-supplied backend user ID, evidence and explicit grants are required.',
      'LocalBackendIdentityRequired',
      409,
    );
  for (const grant of profile.grants) {
    const problem = grantProblem(grant);
    if (problem) fail(`Invalid local backend grant: ${problem}`, 'LocalBackendIdentityRequired', 409);
  }
  if (
    profile.privileges !== undefined &&
    (!Array.isArray(profile.privileges) ||
      profile.privileges.some((value) => typeof value !== 'string' || !/^prv[A-Za-z0-9]+$/.test(value)))
  )
    fail(
      'Local backend privileges must name explicit source-qualified privilege names.',
      'LocalBackendIdentityRequired',
      409,
    );
  const bulk = profile.bulkTables;
  if (
    bulk !== undefined &&
    (!Array.isArray(bulk) ||
      new Set(bulk.map((table) => table?.entity)).size !== bulk.length ||
      bulk.some(invalidBulkTable))
  )
    fail(
      'Bulk capabilities require unique source-evidenced standard tables and explicit supported message names.',
      'LocalBackendIdentityRequired',
      409,
    );
  return profile;
}

const MESSAGE_OF = { create: 'Create', update: 'Update', delete: 'Delete' };
// The organization has no such message for a many-to-many table, whoever asks (dataverse-records.mjs answers the same).
function assertPairMessage(logical, operation) {
  const message = MESSAGE_OF[operation];
  if (!message) return;
  throw new DataError(
    `The '${message}' method does not support entities of type '${logical}'. MessageProcessorCache returned MessageProcessor.Empty. `,
    400,
    'InvalidRequest',
    { innerCode: '0x80040800' },
  );
}
// The security roles of a Dataverse user decide.
function authorizeRoles(store, user, entity, operation, { row, pair, privilegeOnly = operation === 'create' }) {
  const principals = store.recordPipeline?.organizationApi?.principals;
  if (!principals)
    fail('A Dataverse run-as user needs the organization security model.', 'LocalBackendIdentityRequired', 409);
  // The owner of a new row is tested by the record pipeline (authorizeOwner), after the PreValidation steps.
  for (const asked of rolePrivileges(operation, { pair }))
    principals.authorize({
      user,
      entity,
      operation: asked,
      ...(privilegeOnly ? { privilegeOnly } : { row }),
    });
}
/** One explicit local backend grant check (the SDK service and the organization entries a flow connector calls with the
 * same profile: dataverse-files.mjs fileContentInternal, dataverse-customapi.mjs executeMessageInternal): a grant on the
 * table for the operation whose predicate (when it has one) accepts the row; otherwise 403 LocalBackendPermissionDenied. */
/** `link`: the row is a pair of a many-to-many link, whose table has no privileges for a user's roles to hold. `pair`: the row
 * is one end of such a link, which asks a user Append and Append To. */
export function authorizeGrant(store, profile, entity, operation, row, { link = false, pair = false } = {}) {
  const mapping = store.resolveMapping(entity);
  const logical = mapping.logicalName;
  // A plug-in service of a Dataverse user (plugin-clr.mjs dispatchSdkCallCore): that user's security roles decide, as the
  // Web API decides for its callers; the SYSTEM user is not checked.
  const security = profile.dataverseSecurity;
  if (security && withoutPrivileges(mapping)) {
    if (link) return logical;
    assertPairMessage(logical, operation);
  }
  if (security === 'system') return logical;
  if (security) {
    authorizeRoles(store, security, logical, operation, { row, pair });
    return logical;
  }
  const grants = profile.grants.filter((g) => g.entity === logical && g.operations.includes(operation));
  if (!grants.some((g) => !g.predicate || g.predicate(cloneStateData(row), operation) === true))
    fail(`Local backend profile denied ${operation} on ${logical}.`, 'LocalBackendPermissionDenied', 403);
  return logical;
}

/** Whether a profile may do the operation on the table at all, whatever the row (authorizeGrant decides for one row). */
export function holdsGrant(store, profile, entity, operation) {
  const mapping = store.resolveMapping(entity);
  const security = profile.dataverseSecurity;
  if (!security)
    return profile.grants.some((g) => g.entity === mapping.logicalName && g.operations.includes(operation));
  if (security === 'system' || withoutPrivileges(mapping)) return true;
  try {
    authorizeRoles(store, security, mapping.logicalName, operation, { privilegeOnly: true });
    return true;
  } catch (error) {
    if (!error.code) throw error;
    return false;
  }
}

/**
 * How far a grant that holdsGrant confirms reaches: null for every row of the table, else { depth, ownRow } as privilegeReach of
 * the security model answers it, with the depth 'Predicate' for explicit grants that each have a predicate.
 */
export function grantReach(store, profile, entity, operation) {
  const mapping = store.resolveMapping(entity);
  const security = profile.dataverseSecurity;
  if (!security) {
    const grants = profile.grants.filter((g) => g.entity === mapping.logicalName && g.operations.includes(operation));
    return grants.length && grants.every((g) => g.predicate) ? { depth: 'Predicate', ownRow: false } : null;
  }
  if (security === 'system' || withoutPrivileges(mapping)) return null;
  const { principals } = store.recordPipeline.organizationApi;
  const [asked] = rolePrivileges(operation);
  return principals.privilegeReach({ user: security, entity: mapping.logicalName, operation: asked });
}

/** Reports each effect of a synchronous record write that fails after the write returned (dataverse-records.mjs drive). */
export function reportDeferredEffects(deferred, { entity, operation, diagnostic }) {
  for (const effect of deferred)
    Promise.resolve(effect).catch((error) =>
      diagnostic?.({
        code: 'SDK_DEFERRED_EFFECT',
        severity: 'warning',
        entity,
        operation,
        message: `An asynchronous record hook of a synchronous SDK ${operation} failed after the call returned: ${String(error?.message ?? error)}`,
      }),
    );
}

/** The SDK IOrganizationService of an explicit local backend profile. Writes and reads go through the organization's
 * internal entries (records, default store.recordPipeline: dataverse-records.mjs createInternal/updateInternal/removeInternal/
 * readInternal) after the explicit-grant checks, so an SDK write runs the Web API rules (state defaults, record hooks, audit
 * and version columns, alternate-key answers) and an SDK read the shared read projection. createAsync, updateAsync and
 * removeAsync run the same writes on the asynchronous pipeline for a flow or an awaited CLR SDK call.
 * On the synchronous pipeline, a pre-operation (beforeWrite) record hook that answers a
 * promise refuses the write with 501 SdkAsyncPreOperationUnsupported before anything is stored; an afterWrite hook's
 * asynchronous remainder finishes after the call returns and its failure is reported to the diagnostic option as
 * SDK_DEFERRED_EFFECT. Reads take an unmask option (the request's UnMaskedData: Retrieve, RetrieveMultiple and FetchXML),
 * which unmasks only with CanReadUnmasked, as on the Web API. A virtual table is read through its provider's synchronous
 * operations (dataverse-virtual-providers.mjs readSync), never from its local mirror: 501 VirtualProviderMissing without a
 * provider, 501 SdkVirtualReadUnsupported without the synchronous operation. Without an organization on the store the
 * service writes the store directly (no organization rules exist). */
export function localOrganizationService(store, profile, records, { diagnostic = () => {}, requestOptions = {} } = {}) {
  const invocation = pluginStoreScope(store);
  store = invocation?.store ?? store;
  records ??= store.recordPipeline;
  validateServiceProfile(profile);
  // Bypass portal grants only AFTER the separate backend grant check below.
  const localIdentity = { id: profile.userId, admin: true };
  const authorize = (entity, operation, row, options) =>
    authorizeGrant(store, profile, entity, operation, row, options);
  // A Dataverse user's roles are tested on the owner a row has and on the owner it gets by their own rules (dataverse-records.mjs).
  const authorizeOwner = Boolean(profile.dataverseSecurity) && profile.dataverseSecurity !== 'system';
  const ownedAsBefore = (row, previous) =>
    authorizeOwner && previous
      ? { ...row, ownerid: previous.ownerid, owningbusinessunit: previous.owningbusinessunit }
      : row;
  // A grant contains the effective main write, including changes made by
  // PreOperation steps and declarative rules. This one-use capability belongs
  // to one service invocation, never a recursive child or a deferred effect.
  const effectiveWrite = (entity, operation, run) => {
    const logical = store.resolveMapping(entity).logicalName;
    let active = true,
      consumed = false;
    const assertScope = (actualEntity, actualOperation) => {
      if (!active || consumed || actualEntity !== logical || actualOperation !== operation)
        fail(
          'Local backend effective write authorization is outside its invocation.',
          'LocalBackendPermissionDenied',
          403,
        );
    };
    const check = (row, previous) => {
      if (operation === 'update') authorize(logical, operation, previous);
      authorize(logical, operation, operation === 'update' ? ownedAsBefore(row, previous) : row);
    };
    const authorizeEffectiveWrite = (actualEntity, actualOperation, row, previous) => {
      assertScope(actualEntity, actualOperation);
      consumed = true;
      check(row, previous);
    };
    // Delete cascades can themselves invoke privileged SDK writes. Check once
    // before admitting those effects, then consume the capability only at the
    // actual root removal, after all cascaded steps have finished.
    authorizeEffectiveWrite.preflight = (actualEntity, actualOperation, row, previous) => {
      assertScope(actualEntity, actualOperation);
      check(row, previous);
    };
    try {
      const result = run(authorizeEffectiveWrite);
      if (typeof result?.then === 'function')
        return result.finally(() => {
          active = false;
        });
      active = false;
      return result;
    } catch (error) {
      active = false;
      throw error;
    }
  };
  // One context per call: the record hooks key per-write state on it. The SDK user is the profile's systemuser (SYSTEM
  // when the organization has no such user); the explicit grants above have authorized the call.
  const context = () => ({
    identity: localIdentity,
    userId: profile.userId,
    caller: null,
    // The on-behalf-of user of a plug-in service (plugin-clr.mjs dispatchSdkCallCore): only the audit stamps name it,
    // the write is not impersonation (privileges stay the service user's).
    onBehalfOf: profile.onBehalfOfUserId
      ? (store.recordPipeline?.organizationApi?.principals?.byId(profile.onBehalfOfUserId) ?? null)
      : null,
    method: 'SDK',
    // SYSTEM and an explicit local grant are not limited by the security roles of the user the write names.
    rolesApply: Boolean(profile.dataverseSecurity) && profile.dataverseSecurity !== 'system',
    headers: { ...requestOptions.headers },
    bypassCustomPlugins: requestOptions.bypassCustomPlugins === true,
    bypassCustomAsync: requestOptions.bypassCustomAsync === true,
    bypassStepIds: requestOptions.bypassStepIds,
    systemParameters: requestOptions.systemParameters,
    sdkFromSandbox: requestOptions.sdkFromSandbox === true,
  });
  const internal = (operation, entity, run) => {
    const deferred = [];
    const result = run({ sync: true, deferred, authorized: true, authorizeOwner });
    reportDeferredEffects(deferred, { entity: store.resolveMapping(entity).logicalName, operation, diagnostic });
    return result;
  };
  // A virtual table's synchronous provider read ({ rows }), or null when the table is read locally.
  const virtualRead = (entity, options) =>
    records?.virtualProviders?.readSync(context(), store.resolveMapping(entity).logicalName, options) ?? null;
  const rawGet = (entity, id, missing = notFound) => {
    const row = store.get(entity, id, localIdentity, { skipPluginRead: true });
    if (!row) missing(store, entity, id);
    authorize(entity, 'read', row);
    return row;
  };
  const get = (entity, id, columns, { responseToken, partitionId, unmask = false, awaitIo = false } = {}) => {
    const key = storeKeyOf(store, entity, id, partitionId);
    const options = {
      awaitIo,
      sdkColumns: columns,
      sdkResponseToken: responseToken,
      bypassStepIds: requestOptions.bypassStepIds,
      bypassCustomPlugins: requestOptions.bypassCustomPlugins === true,
      sdkFromSandbox: requestOptions.sdkFromSandbox === true,
      ...(id?.$type === 'EntityReference' ? { sdkTarget: id } : {}),
      resolveTarget: (target) =>
        id && typeof id === 'object' && target.id !== id.id
          ? target.id
          : sdkRecordKey(store, entity, target, partitionId),
      authorizeRead: (row) => authorize(entity, 'read', row),
      ...(partitionId === undefined ? {} : { partitionId }),
    };
    const row = records
      ? records.readInternal(context(), entity, key, { ...options, unmask })
      : store.get(entity, key, localIdentity, options);
    const copy = (value) => {
      if (!value) notFound(store, entity, id);
      return cloneStateData(value);
    };
    return typeof row?.then === 'function' ? row.then(copy) : copy(row);
  };
  const isChoiceList = (entity, key) => {
    const definition = store.fieldDefinition(entity, key);
    return String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase() === 'multiselectpicklist';
  };
  const invalidChoice = (options, option) =>
    typeof option !== 'number' ||
    !Number.isInteger(option) ||
    option < -2147483648 ||
    option > 2147483647 ||
    (options?.length && !options.some((allowed) => Number(allowed.value) === option));
  // `operation` is 'create' or 'update'; an elastic Upsert and a bulk message pass none, because the refusals of their
  // references are not recorded.
  const writeGraph = (values, entity, operation) => {
    for (const [key, value] of Object.entries(values ?? {}))
      validateGraphValue(key, value, entity, values, {
        store,
        localIdentity,
        rawGet,
        isChoiceList,
        invalidChoice,
        authorize,
        operation,
        rolesDecide: Boolean(records && profile.dataverseSecurity),
      });
  };
  // The party lists of an activity (an email's to) as its collection of parties, which the records pipeline writes.
  const withParties = (entity, columns, id = null) =>
    records
      ? listedParties(
          store,
          store.resolveMapping(entity).logicalName,
          columns ?? {},
          id && canonicalSdkId(id?.id ?? id?.value ?? id),
        )
      : columns;
  // The explicit-grant checks of a write, shared by the synchronous and asynchronous drives; answer the store key.
  const prepareCreate = (entity, values, sdkCreateId, operation = 'create') => {
    const seeded = sdkCreateId && sdkCreateId !== '00000000-0000-0000-0000-000000000000';
    authorize(entity, 'create', seeded ? { ...values, [store.resolveMapping(entity).idColumn]: sdkCreateId } : values);
    writeGraph(values, entity, operation);
  };
  const prepareUpdate = (entity, id, values, operation = 'update') => {
    const key = storeKeyOf(store, entity, id, values.partitionid);
    const previous = store.get(entity, key, localIdentity, { skipPluginRead: true });
    if (!previous) notFound(store, entity, id);
    beforeWrite(() => {
      authorize(entity, 'update', previous);
      authorize(entity, 'update', ownedAsBefore({ ...previous, ...values }, previous));
    });
    writeGraph(values, entity, operation);
    return key;
  };
  const prepareRemove = (entity, id, partitionId) => {
    const key = storeKeyOf(store, entity, id, partitionId);
    const previous = store.get(entity, key, localIdentity, { skipPluginRead: true });
    if (!previous) notFound(store, entity, id);
    beforeWrite(() => authorize(entity, 'delete', previous));
    return key;
  };
  const association = (entity, id, relationship, related, associate, responseToken, awaitIo) => {
    const effectiveAssociation = {};
    const options = {
      store,
      entity,
      id,
      relationship,
      related,
      identity: localIdentity,
      authorize,
      associate,
      responseToken,
      bypassCustomPlugins: requestOptions.bypassCustomPlugins === true,
      bypassCustomAsync: requestOptions.bypassCustomAsync === true,
      bypassStepIds: requestOptions.bypassStepIds,
      onRebind: (binding) => Object.assign(effectiveAssociation, binding),
    };
    const run = () => (awaitIo ? executeAssociationAsync : executeAssociation)(options);
    const savepoint = awaitIo ? (fn) => store.sdkMutationAsync(fn) : (fn) => store.sdkMutation(fn);
    return runAssociationRecords({
      records,
      store,
      entity,
      id,
      relationship,
      related,
      associate,
      awaitIo,
      effectiveAssociation,
      localIdentity,
      savepoint,
      run,
      context,
      internal,
    });
  };
  const readGrants = (logical) => {
    // A Dataverse run-as user reads the rows its roles admit (the Web API read filter); SYSTEM reads every row.
    if (profile.dataverseSecurity === 'system') return [{}];
    if (profile.dataverseSecurity) {
      const filter = store.recordPipeline?.organizationApi?.principals?.readFilter({
        user: profile.dataverseSecurity,
        entity: logical,
      });
      return [{ predicate: filter ? (row) => filter(row) : undefined }];
    }
    const grants = profile.grants.filter((g) => g.entity === logical && g.operations.includes('read'));
    if (!grants.length) fail('Local backend profile denied read on ' + logical, 'LocalBackendPermissionDenied', 403);
    return grants;
  };
  const requestsExpansion = (params) =>
    params instanceof URLSearchParams ? params.has('$expand') : Boolean(params.$expand);
  // Query parameters as a plain object, whichever form the caller passed.
  const queryParameters = (params) => (params instanceof URLSearchParams ? Object.fromEntries(params) : params);
  // The row filter of predicate-backed grants; a grant without a predicate admits every row (no filter).
  const grantedRowFilter = (grants, parameters) => {
    if (grants.some((g) => !g.predicate)) return undefined;
    if (beyondRootFields(parameters))
      fail(
        'Predicate-backed queries support direct root fields only; navigation/aggregate needs a row-security adapter.',
      );
    return (row) => grants.some((g) => g.predicate(cloneStateData(row), 'read') === true);
  };
  // Column security projection of a plain collection answer, as the Web API applies it to each row.
  const projectAnswerRows = (answer, logical, unmask) => {
    if (!records || answer.sdkCollection || !Array.isArray(answer.value)) return;
    const c = context();
    for (const row of answer.value) records.projectInternal(c, logical, row, { unmask, single: false });
  };
  const executeMessage = (name, target, parameters, awaitIo) => {
    authorizeMessage(profile, name);
    const execute = awaitIo ? records?.executeSdkMessageAsyncInternal : records?.executeMessageSyncInternal;
    if (!execute)
      fail('Custom SDK messages require an organization message adapter.', 'LocalPluginSdkUnsupported', 501);
    const invoke = () =>
      execute({
        principal: profile,
        name,
        target,
        parameters,
        systemParameters: requestOptions.systemParameters,
        sdkFromSandbox: requestOptions.sdkFromSandbox === true,
        bypassCustomPlugins: requestOptions.bypassCustomPlugins === true,
        bypassCustomAsync: requestOptions.bypassCustomAsync === true,
        bypassStepIds: requestOptions.bypassStepIds,
      });
    return awaitIo ? store.sdkMutationAsync(invoke) : store.sdkMutation(invoke);
  };
  const service = {
    get,
    query(entity, params = {}, { responseToken, sdkQuery, unmask = false, awaitIo = false } = {}) {
      if (requestsExpansion(params)) fail('Backend query expansion requires an explicit security adapter.');
      const p = queryParameters(params);
      const logical = store.resolveMapping(entity).logicalName;
      const allowed = grantedRowFilter(readGrants(logical), p);
      const virtualStatus = records?.virtualProviders?.status?.(logical);
      if (virtualStatus?.virtual && !virtualStatus.fallback)
        return queryVirtualRecords({
          awaitIo,
          entity,
          logical,
          params: p,
          unmask,
          allowed,
          records,
          context,
          virtualRead,
          store,
          requestOptions,
          sdkQuery,
          localIdentity,
          responseToken,
        });
      // Column security as the Web API applies it: masked conditions refused, hidden columns evaluated as null.
      const secured = records?.secureInternal?.(context(), logical, { params, unmask, sdk: true }) ?? {};
      const answer = store.query(entity, params, localIdentity, undefined, {
        dialect: 'dataverse',
        awaitIo,
        sdkResponseToken: responseToken,
        sdkQuery,
        bypassStepIds: requestOptions.bypassStepIds,
        bypassCustomPlugins: requestOptions.bypassCustomPlugins === true,
        backendRowFilter: allowed,
        ...(records?.readFields ? { columnMetadata: records.readFields } : {}),
        ...secured,
        projectAnswer: (result) => projectAnswerRows(result, logical, unmask),
      });
      const project = (result) => {
        projectAnswerRows(result, logical, unmask);
        return result;
      };
      return typeof answer?.then === 'function' ? answer.then(project) : project(answer);
    },
    fetch(xml, { unmask = false, ...options } = {}) {
      if (typeof xml !== 'string') fail('FetchXML must be a string.');
      const tables = sdkFetchTables(xml);
      const grants = new Map();
      const admit = (names) => {
        for (const name of names) {
          const logical = store.resolveMapping(name).logicalName;
          if (!grants.has(logical)) grants.set(logical, readGrants(logical));
        }
        // A virtual table in the query is refused before the store reads its mirror (no request shape carries FetchXML).
        for (const name of names) virtualRead(name, { fetchXml: true });
      };
      admit(tables);
      const backendRowsFilter = (logical, row) =>
        (grants.get(logical) ?? []).some((g) => !g.predicate || g.predicate(cloneStateData(row), 'read') === true);
      // A List rows filter beside FetchXML is still a query operand under the caller's column permissions.
      if (options.rootODataFilter)
        records?.secureInternal?.(context(), tables[0], {
          params: { $filter: options.rootODataFilter },
          unmask,
          sdk: true,
        });
      const secured = records?.secureInternal?.(context(), tables[0], { fetchXml: xml, unmask, sdk: true }) ?? {};
      return store.fetchXml(
        xml,
        { ...localIdentity, dataverse: true, systemUserId: profile.userId },
        {
          ...options,
          bypassCustomPlugins: requestOptions.bypassCustomPlugins === true,
          bypassStepIds: requestOptions.bypassStepIds,
          backendRowsFilter,
          // A RetrieveMultiple step can link a table that the asked query does not name; the caller needs Read on it too.
          beforeFetch: (executed) => {
            if (executed !== xml) admit(sdkFetchTables(executed));
          },
          // Queried columns are checked against the organization schema, as the Dataverse Web API checks them.
          ...(records?.readFields ? { columnMetadata: records.readFields } : {}),
          ...secured,
          ...(records
            ? {
                projectAnswer: (answer) =>
                  records.projectFetchedInternal({ ...context(), unmasked: unmask === true }, tables[0], answer),
              }
            : {}),
        },
      );
    },
    create(entity, columns, { responseToken, sdkCreateId } = {}) {
      const values = withParties(entity, columns);
      prepareCreate(entity, values, sdkCreateId);
      return effectiveWrite(entity, 'create', (authorizeEffectiveWrite) =>
        store.sdkMutation(() =>
          records
            ? internal('create', entity, (options) =>
                records.createInternal(context(), entity, values, {
                  ...options,
                  relatedRows: true,
                  writeOptions: {
                    platformParties: true,
                    sdkResponseToken: responseToken,
                    sdkCreateId,
                    authorizeEffectiveWrite,
                    sdkFromSandbox: requestOptions.sdkFromSandbox === true,
                  },
                }),
              )
            : store.createRecord(entity, values, localIdentity, {
                ...requestOptions,
                coerce: true,
                sdkResponseToken: responseToken,
                sdkCreateId,
                authorizeEffectiveWrite,
              }),
        ),
      );
    },
    update(entity, id, columns, { responseToken, ifMatch, concurrencyBehavior } = {}) {
      const values = withParties(entity, columns, id);
      const key = prepareUpdate(entity, id, values);
      return effectiveWrite(entity, 'update', (authorizeEffectiveWrite) =>
        store.sdkMutation(() =>
          records
            ? internal('update', entity, (options) =>
                records.updateInternal(context(), entity, key, values, {
                  ...options,
                  relatedRows: true,
                  writeOptions: {
                    platformParties: true,
                    sdkResponseToken: responseToken,
                    authorizeEffectiveWrite,
                    sdkFromSandbox: requestOptions.sdkFromSandbox === true,
                    ...(ifMatch == null ? {} : { ifMatch }),
                    ...(concurrencyBehavior == null ? {} : { pluginConcurrencyBehavior: concurrencyBehavior }),
                  },
                }),
              )
            : store.updateRecord(entity, key, values, localIdentity, {
                ...requestOptions,
                coerce: true,
                sdkResponseToken: responseToken,
                authorizeEffectiveWrite,
                ...(ifMatch == null ? {} : { ifMatch }),
              }),
        ),
      );
    },
    // The Upsert of an elastic row (plugin-clr.mjs executeSdkMethod): one write with the steps of Upsert, not a Create or an
    // Update. Answers { created, row }, a promise of it with awaitIo.
    elasticUpsert(entity, target, values, { responseToken, awaitIo = false } = {}) {
      const key = sdkRecordKey(store, entity, target, values.partitionid);
      if (store.get(entity, key, localIdentity, { skipPluginRead: true })) prepareUpdate(entity, target, values, null);
      else prepareCreate(entity, values, target.id, null);
      const writeOptions = {
        sdkResponseToken: responseToken,
        sdkFromSandbox: requestOptions.sdkFromSandbox === true,
      };
      const localOptions = { ...requestOptions, ...writeOptions, coerce: true };
      if (awaitIo)
        return store.sdkMutationAsync(() =>
          records
            ? records.elasticUpsertInternal(context(), entity, key, values, { authorizeOwner, writeOptions })
            : store.elasticUpsertRecordAsync(entity, key, values, localIdentity, localOptions),
        );
      return store.sdkMutation(() =>
        records
          ? internal('upsert', entity, (options) =>
              records.elasticUpsertInternal(context(), entity, key, values, { ...options, writeOptions }),
            )
          : store.elasticUpsertRecord(entity, key, values, localIdentity, localOptions),
      );
    },
    // The Update a named message's main operation performs (plugin-platform-messages.mjs): the caller has authorized the
    // message; writeOptions shape its pipeline (skipPreValidation, omitConcurrencyBehavior, stateMessage).
    messageUpdate(entity, id, values, writeOptions = {}) {
      const key = sdkRecordKey(store, entity, id);
      const previous = store.get(entity, key, localIdentity, { skipPluginRead: true });
      if (!previous) notFound(store, entity, id);
      authorize(entity, 'update', previous);
      if (requestOptions.awaitIo)
        return store.sdkMutationAsync(() =>
          records
            ? records.updateInternal(context(), entity, key, values, { authorized: true, authorizeOwner, writeOptions })
            : store.updateRecordAsync(entity, key, values, localIdentity, {
                ...requestOptions,
                coerce: true,
                ...writeOptions,
              }),
        );
      return store.sdkMutation(() =>
        records
          ? internal('update', entity, (options) =>
              records.updateInternal(context(), entity, key, values, { ...options, writeOptions }),
            )
          : store.updateRecord(entity, key, values, localIdentity, {
              ...requestOptions,
              coerce: true,
              ...writeOptions,
            }),
      );
    },
    remove(entity, id, { responseToken, partitionId, ifMatch, concurrencyBehavior } = {}) {
      const key = prepareRemove(entity, id, partitionId);
      return effectiveWrite(entity, 'delete', (authorizeEffectiveWrite) =>
        store.sdkMutation(() =>
          records
            ? internal('delete', entity, (options) =>
                records.removeInternal(context(), entity, key, {
                  ...options,
                  writeOptions: {
                    sdkResponseToken: responseToken,
                    sdkFromSandbox: requestOptions.sdkFromSandbox === true,
                    authorizeEffectiveWrite,
                    ...(ifMatch == null ? {} : { ifMatch }),
                    ...(concurrencyBehavior == null ? {} : { pluginConcurrencyBehavior: concurrencyBehavior }),
                  },
                }),
              )
            : store.removeRecord(entity, key, localIdentity, {
                ...requestOptions,
                sdkResponseToken: responseToken,
                authorizeEffectiveWrite,
                ...(ifMatch == null ? {} : { ifMatch }),
              }),
        ),
      );
    },
    // The same writes on the asynchronous pipeline (a flow Dataverse action or an awaited CLR SDK call): the internal entries without sync, inside one awaited SDK savepoint (store.sdkMutationAsync), so a
    // synchronous service endpoint step's post is awaited in process (never on the synchronous I/O bridge) and the
    // afterWrite hooks finish before the call returns. Each answers a promise of the stored row.
    createAsync(entity, columns, { responseToken, sdkCreateId, upsert = false } = {}) {
      const values = withParties(entity, columns);
      prepareCreate(entity, values, sdkCreateId);
      return effectiveWrite(entity, 'create', (authorizeEffectiveWrite) =>
        store.sdkMutationAsync(() =>
          records
            ? records.createInternal(context(), entity, values, {
                authorized: true,
                authorizeOwner,
                relatedRows: true,
                upsert,
                writeOptions: {
                  platformParties: true,
                  sdkResponseToken: responseToken,
                  sdkCreateId,
                  authorizeEffectiveWrite,
                  sdkFromSandbox: requestOptions.sdkFromSandbox === true,
                },
              })
            : store.createRecordAsync(entity, values, localIdentity, {
                ...requestOptions,
                coerce: true,
                sdkResponseToken: responseToken,
                sdkCreateId,
                authorizeEffectiveWrite,
              }),
        ),
      );
    },
    updateAsync(entity, id, columns, { responseToken, ifMatch, concurrencyBehavior } = {}) {
      const values = withParties(entity, columns, id);
      const key = prepareUpdate(entity, id, values);
      return effectiveWrite(entity, 'update', (authorizeEffectiveWrite) =>
        store.sdkMutationAsync(() =>
          records
            ? records.updateInternal(context(), entity, key, values, {
                authorized: true,
                authorizeOwner,
                relatedRows: true,
                writeOptions: {
                  platformParties: true,
                  sdkResponseToken: responseToken,
                  sdkFromSandbox: requestOptions.sdkFromSandbox === true,
                  authorizeEffectiveWrite,
                  ...(ifMatch == null ? {} : { ifMatch }),
                  ...(concurrencyBehavior == null ? {} : { pluginConcurrencyBehavior: concurrencyBehavior }),
                },
              })
            : store.updateRecordAsync(entity, key, values, localIdentity, {
                ...requestOptions,
                coerce: true,
                sdkResponseToken: responseToken,
                authorizeEffectiveWrite,
                ...(ifMatch == null ? {} : { ifMatch }),
              }),
        ),
      );
    },
    removeAsync(entity, id, { responseToken, partitionId, ifMatch, concurrencyBehavior } = {}) {
      const key = prepareRemove(entity, id, partitionId);
      return effectiveWrite(entity, 'delete', (authorizeEffectiveWrite) =>
        store.sdkMutationAsync(() =>
          records
            ? records.removeInternal(context(), entity, key, {
                authorized: true,
                writeOptions: {
                  sdkResponseToken: responseToken,
                  sdkFromSandbox: requestOptions.sdkFromSandbox === true,
                  authorizeEffectiveWrite,
                  ...(ifMatch == null ? {} : { ifMatch }),
                  ...(concurrencyBehavior == null ? {} : { pluginConcurrencyBehavior: concurrencyBehavior }),
                },
              })
            : store.removeRecordAsync(entity, key, localIdentity, {
                ...requestOptions,
                sdkResponseToken: responseToken,
                authorizeEffectiveWrite,
                ...(ifMatch == null ? {} : { ifMatch }),
              }),
        ),
      );
    },
    // Associate/Disassociate: executeAssociation (explicit grants, the plug-in stages, the store association writes) runs as
    // the write of the organization's association pipeline (records.associateInternal/disassociateInternal), so the record
    // hooks (audit, security rules, committed work) see an SDK association exactly as a Web API $ref. A referencing (N:1)
    // relationship runs the hooks on the referenced row's collection partner, as the store write does.
    // associateAsync/disassociateAsync run the same steps on the asynchronous pipeline (a flow Relate/Unrelate rows action):
    // inside one awaited SDK savepoint, a synchronous service endpoint step's post is awaited in process, never on the bridge.
    associate(entity, id, relationship, related, associate = true, { responseToken } = {}) {
      return association(entity, id, relationship, related, associate, responseToken, false);
    },
    associateAsync(entity, id, relationship, related, { responseToken } = {}) {
      return association(entity, id, relationship, related, true, responseToken, true);
    },
    disassociateAsync(entity, id, relationship, related, { responseToken } = {}) {
      return association(entity, id, relationship, related, false, responseToken, true);
    },

    bulk(operation, targets, { responseToken, awaitIo = false } = {}) {
      const entity = targets?.[0]?.logicalName;
      assertBulkAvailable(store, profile, entity, operation);
      const entry = awaitIo ? (_operation, _entity, run) => run({ authorized: true, authorizeOwner }) : internal;
      const write = records
        ? (update, id, values, { postWriteEffects, ...writeOptions } = {}) =>
            entry(update ? 'update' : 'create', entity, (options) =>
              update
                ? records.updateInternal(context(), entity, id, values, {
                    ...options,
                    writeOptions,
                    postWriteEffects,
                    stateRules: true,
                  })
                : records.createInternal(context(), entity, values, { ...options, writeOptions, postWriteEffects }),
            )
        : undefined;
      const authorizeRow = (op, row, previous, written) => {
        if (previous) authorize(entity, op, previous);
        authorize(entity, op, ownedAsBefore(row, previous));
        writeGraph(written, entity);
      };
      const execute = awaitIo ? executeBulkRecordsAsync : executeBulkRecords;
      const savepoint = awaitIo ? (run) => store.sdkMutationAsync(run) : (run) => store.sdkMutation(run);
      return savepoint(() =>
        execute({
          store,
          entity,
          operation,
          targets: cloneStateData(targets),
          // The records' PreOperation stamps, as a Web API bulk request's (native sdkSurface CreateMultiple/UpdateMultiple).
          preOperationStamps: records?.bulkStampsInternal?.(context(), entity, targets, operation === 'updatemultiple'),
          identity: localIdentity,
          responseToken,
          bypassCustomPlugins: requestOptions.bypassCustomPlugins === true,
          bypassCustomAsync: requestOptions.bypassCustomAsync === true,
          bypassStepIds: requestOptions.bypassStepIds,
          systemParameters: requestOptions.systemParameters,
          // A plug-in's bulk request is marked FromSandbox, and its UpdateMultiple carries the SDK's ConcurrencyBehavior
          // (Default) at every stage (native sdkSurface CreateMultiple/UpdateMultiple at Depth 2).
          sdkFromSandbox: requestOptions.sdkFromSandbox === true,
          ...(operation === 'updatemultiple' ? { concurrencyBehavior: 0 } : {}),
          metadata: records?.readFields,
          write,
          runPostEffect: awaitIo
            ? undefined
            : (effect) => internal(operation === 'updatemultiple' ? 'update' : 'create', entity, effect),
          authorize: authorizeRow,
        }),
      );
    },
    /** Uploads, downloads or deletes the content of a file or image column (dataverse-files.mjs fileContentSyncInternal). */
    file(operation, entity, id, column, content = {}) {
      if (!records?.fileContentSyncInternal)
        fail('File columns need an organization file store.', 'LocalPluginSdkUnsupported', 501);
      const row = store.get(entity, id, localIdentity, { skipPluginRead: true });
      if (!row) notFound(store, entity, id);
      authorize(entity, operation === 'download' ? 'read' : 'update', row);
      // Column security is checked for a Dataverse user, as the roles above are; SYSTEM and an explicit grant pass it.
      const user = profile.dataverseSecurity;
      const c = { ...context(), ...(user && user !== 'system' ? { user } : { authorized: true }) };
      const run = () => records.fileContentSyncInternal(c, { ...content, operation, entity, id, column });
      return operation === 'download' ? run() : store.sdkMutation(run);
    },
    executeMessageSync: (name, target, parameters) => executeMessage(name, target, parameters, false),
    executeMessageAsync: (name, target, parameters) => executeMessage(name, target, parameters, true),
    mapping: (entity) => store.resolveMapping(entity),
    profile: {
      userId: profile.userId,
      evidence: profile.evidence,
      securityModel: 'Explicit project local backend grants; not inferred Dataverse security-role parity',
      pipeline: records
        ? {
            level: 'behaviour',
            asyncHookEffects: 'contract',
            description:
              'Create, Update, Delete and Retrieve run the organization record pipeline (state defaults, synchronous record hooks, audit and version columns, alternate-key answers, read projection). Synchronous service endpoint steps (web hooks, Service Bus emulator sends) post through the synchronous I/O bridge and fail the call when the post fails. An asynchronous pre-operation hook refuses the call (501 SdkAsyncPreOperationUnsupported); asynchronous post-operation remainders finish after the synchronous call returns (SDK_DEFERRED_EFFECT on failure).',
          }
        : {
            level: 'inventory',
            description: 'No organization on the store: writes go to the store without organization rules.',
          },
    },
  };
  for (const [name, operation] of Object.entries(service)) {
    if (typeof operation !== 'function') continue;
    const writes = [
      'create',
      'update',
      'remove',
      'createAsync',
      'updateAsync',
      'removeAsync',
      'associate',
      'associateAsync',
      'disassociateAsync',
      'bulk',
      'file',
      'executeMessageSync',
      'executeMessageAsync',
      'messageUpdate',
    ].includes(name);
    service[name] = (...args) => {
      try {
        invocation?.assertActive();
        const result = operation(...args);
        let returned;
        if (invocation && result?.then) returned = result.then((value) => invocation.snapshot(value));
        else if (invocation) returned = invocation.snapshot(result);
        else returned = result;
        return returned?.then
          ? returned.catch((error) => {
              if (writes) store.markPluginTransactionFailure?.(error);
              throw error;
            })
          : returned;
      } catch (error) {
        if (writes) store.markPluginTransactionFailure?.(error);
        throw error;
      }
    };
  }
  return service;
}
