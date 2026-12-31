import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { organizationRecord } from './organization-context.mjs';
// Plug-in registration through the Dataverse API. Seeds sdkmessage and
// sdkmessagefilter, mirrors the Solution's registrations into rows, and checks writes to the registration tables with
// the documented errors. A row runs nothing by itself: overlayRegisteredSteps decides which steps join the pipeline. Seeding is insert-or-replace
// by id, so reseeding is idempotent and the Solution's rows win on reseed.
import { DataError } from './data-error.mjs';
import { withUnchangedMetadata } from './dataverse-addon-common.mjs';
import { ownershipTypeName, uuidV5 } from './dataverse-security.mjs';
import { standardTableDef } from './dataverse-standard.mjs';
import { untrackedEntries, untrackedMember } from './state-tracking.mjs';
import { customMessageRows, processActionRows } from './custom-process-actions.mjs';
import { pluginUnsupported } from './plugin-message-admission.mjs';
import {
  CUSTOMIZED_PLATFORM_MESSAGES,
  SDK_MESSAGES,
  PLATFORM_SDK_MESSAGES,
  PRIVATE_PLATFORM_MESSAGES_UNRECORDED,
  REQUEST_NAMES,
  requestMessage,
} from './dataverse-sdk-message-catalogue.mjs';
import { InvalidAssembly, inspectAssembly, inspectPackage, inspectSigningCertificate } from './clr-assembly-reader.mjs';
import { isWebhookUrl, loopbackFetch, serviceEndpointRoute, skippedEndpointMessage } from './dataverse-webhooks.mjs';
import { tracedFetch } from './trace-hosts.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { isFromSource, withKeptChanges } from './kept-source-columns.mjs';
import { projectOwnership } from './plugin-bypass.mjs';
import { stepConstructorSettings, copyStepConstructorSettings } from './plugin-constructor-configuration.mjs';

const NAMESPACE = uuidV5('6ba7b811-9dad-11d1-80b4-00c04fd430c8', 'paqvilo-dataverse'); // same as dataverse-api.mjs DATAVERSE_NAMESPACE
const SIXTEEN_MB = 16 * 1024 * 1024;
// The platform SDK messages with their native sdkmessage ids and flags (dataverse-sdk-message-catalogue.mjs), and the
// private platform messages the native corpus names without recording their ids. Messages a Microsoft solution installs are
// environment content, not platform constants.
const PLATFORM_MESSAGES = PLATFORM_SDK_MESSAGES;
const PRIVATE_UNRECORDED = new Set(PRIVATE_PLATFORM_MESSAGES_UNRECORDED);
// Native per-table filters of a custom table (proven for a user-owned and an organization-owned one) follow its
// capabilities. Every table: data, state, retention and archive messages (IsValidStateTransition takes no custom step on
// a custom table). Custom tables add DeleteMultiple and the legacy bulk messages. User- or team-owned tables add the
// ownership and sharing messages. Standard tables whose native filters were recorded use STANDARD_TABLE_FILTERS instead;
// other standard tables reuse this template (mergeable ones add Merge), which is not proven for them.
const TABLE_MESSAGES = [
  'Create',
  'CreateMultiple',
  'Delete',
  'Retrieve',
  'RetrieveMultiple',
  'Update',
  'UpdateMultiple',
  'SetState',
  'SetStateDynamicEntity',
  'Retain',
  'BulkRetain',
  'PurgeRetainedContent',
  'RollbackRetain',
  'ValidateRetentionConfig',
  'IsValidStateTransition',
  'Archive',
  'BulkArchive',
  'PurgeArchivedContent',
  'ValidateArchiveConfig',
];
const CUSTOM_TABLE_MESSAGES = ['DeleteMultiple', 'CreateMultipleLegacy', 'UpdateMultipleLegacy'];
const OWNED_TABLE_MESSAGES = [
  'Assign',
  'GrantAccess',
  'ModifyAccess',
  'RevokeAccess',
  'RetrievePrincipalAccess',
  'RetrieveSharedPrincipalsAndAccess',
];
const MERGEABLE = new Set(['account', 'contact', 'lead', 'incident']);
const NO_CUSTOM_STEP_MESSAGES = new Set(['IsValidStateTransition']);
// Native filter sets of standard tables, as [message, iscustomprocessingstepallowed, availability] (native sdkmessagefilter
// rows): account has the template's messages with every one allowed (IsValidStateTransition included) and server-only
// ownership, sharing, IsValidStateTransition and Merge filters; transactioncurrency has eight filters and refuses
// Retrieve/RetrieveMultiple steps.
const ACCOUNT_SERVER_FILTERS = new Set([
  'Assign',
  'GrantAccess',
  'ModifyAccess',
  'RevokeAccess',
  'IsValidStateTransition',
  'Merge',
]);
const STANDARD_TABLE_FILTERS = {
  account: [
    'Archive',
    'Assign',
    'BulkArchive',
    'BulkRetain',
    'Create',
    'CreateMultiple',
    'Delete',
    'GrantAccess',
    'IsValidStateTransition',
    'Merge',
    'ModifyAccess',
    'PurgeArchivedContent',
    'PurgeRetainedContent',
    'Retain',
    'Retrieve',
    'RetrieveMultiple',
    'RetrievePrincipalAccess',
    'RetrieveSharedPrincipalsAndAccess',
    'RevokeAccess',
    'RollbackRetain',
    'SetState',
    'SetStateDynamicEntity',
    'Update',
    'UpdateMultiple',
    'ValidateArchiveConfig',
    'ValidateRetentionConfig',
  ].map((message) => [message, true, ACCOUNT_SERVER_FILTERS.has(message) ? 0 : 2]),
  // Native filter catalogue round 2 (native-filters-2); contact's three adx_ filters are Power Pages solution content.
  contact: [
    ['Assign', true, 0],
    ['Create', true, 2],
    ['CreateMultiple', true, 2],
    ['Delete', true, 2],
    ['GrantAccess', true, 0],
    ['IsValidStateTransition', true, 0],
    ['Merge', true, 0],
    ['ModifyAccess', true, 0],
    ['Retrieve', true, 2],
    ['RetrieveMultiple', true, 2],
    ['RetrievePrincipalAccess', true, 2],
    ['RetrieveSharedPrincipalsAndAccess', true, 2],
    ['RevokeAccess', true, 0],
    ['SetState', true, 2],
    ['SetStateDynamicEntity', true, 2],
    ['Update', true, 2],
    ['UpdateMultiple', true, 2],
  ],
  task: [
    ['Assign', true, 0],
    ['Create', true, 2],
    ['CreateMultiple', true, 2],
    ['Delete', true, 2],
    ['GrantAccess', true, 0],
    ['Handle', true, 2],
    ['ModifyAccess', true, 0],
    ['Retrieve', true, 2],
    ['RetrieveMultiple', true, 2],
    ['RetrievePrincipalAccess', true, 2],
    ['RetrieveSharedPrincipalsAndAccess', true, 2],
    ['RevokeAccess', true, 0],
    ['Route', true, 2],
    ['SetState', true, 2],
    ['SetStateDynamicEntity', true, 2],
    ['Update', true, 2],
    ['UpdateMultiple', true, 2],
  ],
  systemuser: [
    ['Create', true, 0],
    ['Delete', true, 0],
    ['InviteUser', false, 0],
    ['PromoteToAdmin', false, 2],
    ['ReassignObjects', false, 0],
    ['RemoveParent', false, 0],
    ['Retrieve', false, 2],
    ['RetrieveAllChildUsers', false, 2],
    ['RetrieveMultiple', false, 2],
    ['RetrieveTeams', false, 2],
    ['RetrieveUserSettings', false, 2],
    ['SetBusiness', false, 0],
    ['SetDevErrors', false, 0],
    ['SetParent', false, 0],
    ['SetState', true, 0],
    ['SetStateDynamicEntity', true, 0],
    ['Update', true, 0],
    ['UpdateUserSettings', false, 2],
  ],
  team: [
    ['AddMembers', true, 0],
    ['Archive', true, 2],
    ['ConvertOwnerTeamToAccessTeam', false, 0],
    ['Create', true, 0],
    ['Delete', true, 0],
    ['RemoveMembers', true, 0],
    ['Retrieve', true, 2],
    ['RetrieveMembers', false, 2],
    ['RetrieveMultiple', true, 2],
    ['SetParent', false, 0],
    ['SyncGroupMembersToTeam', false, 0],
    ['Update', true, 0],
  ],
  transactioncurrency: [
    ['Create', true, 0],
    ['Delete', true, 0],
    ['Retrieve', false, 2],
    ['RetrieveExchangeRate', true, 2],
    ['RetrieveMultiple', false, 2],
    ['SetState', true, 0],
    ['SetStateDynamicEntity', true, 0],
    ['Update', true, 0],
  ],
};
// Native filter sets of table kinds (native filter catalogue round 2): an N:N intersect table takes custom steps on
// RetrieveMultiple only; an elastic table has data, bulk, Upsert, change-tracking, retention and archive filters (no state or
// sharing messages; Assign and RetrievePrincipalAccess when owned); a virtual table has its data filters. All allow custom
// steps with server-only availability.
const INTERSECT_MESSAGES = ['RetrieveMultiple'];
const ELASTIC_MESSAGES = [
  'Archive',
  'BulkArchive',
  'BulkRetain',
  'Create',
  'CreateMultiple',
  'CreateMultipleLegacy',
  'Delete',
  'DeleteMultiple',
  'PurgeArchivedContent',
  'PurgeRetainedContent',
  'Retain',
  'Retrieve',
  'RetrieveEntityChanges',
  'RetrieveMultiple',
  'RollbackRetain',
  'Update',
  'UpdateMultiple',
  'UpdateMultipleLegacy',
  'Upsert',
  'UpsertMultiple',
  'UpsertMultipleLegacy',
  'ValidateArchiveConfig',
  'ValidateRetentionConfig',
];
const VIRTUAL_MESSAGES = [
  'Create',
  'CreateMultipleLegacy',
  'Delete',
  'Retrieve',
  'RetrieveEntityChanges',
  'RetrieveMultiple',
  'Update',
  'UpdateMultipleLegacy',
];
// The 'none' (no table) filters native has for platform messages (the catalogue's none flags), as message:
// [iscustomprocessingstepallowed, availability, unfiltered]. The allowed flag governs a step registered on that filter. A step
// registered with no filter is accepted on any existing message (Upsert, Merge and RetrieveEntityChanges included, whose 'none'
// filters refuse custom steps) except where unfiltered is false: native refuses a global WhoAmI or RetrieveVersion step
// (0x80044187). Whether other messages whose 'none' filter refuses custom steps (ExecuteMultiple, ...) refuse a global step is
// not captured; they accept it.
const NONE_FILTERS = Object.fromEntries(
  Object.entries(PLATFORM_MESSAGES)
    .filter(([, message]) => message.none)
    .map(([name, { none }]) => [name, ['WhoAmI', 'RetrieveVersion'].includes(name) ? [...none, false] : [...none]]),
);
const EXTERNAL_MESSAGES = ['OnExternalCreated', 'OnExternalUpdated', 'OnExternalDeleted'];
const STAGE_NAME = { 10: 'PreValidation', 20: 'PreOperation', 40: 'PostOperation' };
// Mirage's own system tables and intersect tables take no custom processing step.
const NO_CUSTOM_STEP = new Set(['organization', 'privilege', 'roleprivileges']);
// Read-only from the API: only Retrieve, RetrieveMultiple, Associate and Disassociate are documented for these tables.
const READ_ONLY = new Set(['sdkmessage', 'sdkmessagefilter']);
const VERB = { create: 'Create', update: 'Update', delete: 'Delete' };
// The message property each image reads; Create uses its native response Id.
const IMAGE_PROPERTIES = {
  Assign: ['Target'],
  Create: ['Id'],
  CreateMultiple: ['Targets'],
  Delete: ['Target'],
  DeleteMultiple: ['Targets'],
  DeliverIncoming: ['EmailId'],
  GrantAccess: ['Target'],
  DeliverPromote: ['EmailId'],
  Merge: ['Target', 'SubordinateId'],
  Retrieve: ['Target'],
  Route: ['Target'],
  Send: ['FaxId', 'EmailId', 'TemplateId'],
  SetState: ['EntityMoniker'],
  SetStateDynamicEntity: ['EntityMoniker'],
  Update: ['Target'],
  UpdateMultiple: ['Targets'],
};
const ADMIN_ROLES = new Set(['System Administrator', 'System Customizer']);
const IMPERSONATE = 'prvSetImpersonatingUserIdOnSdkMessageProcessingStep';
const STAGE_TEXT =
  'Invalid plug-in registration stage. Steps can only be modified in stages BeforeMainOperationOutsideTransaction, BeforeMainOperationInsideTransaction, AfterMainOperationInsideTransaction and AfterMainOperationOutsideTransaction.';
const KNOWN_MESSAGE_IDS = new Map(Object.entries(SDK_MESSAGES).map(([id, name]) => [name, id]));

// Own keys only: a name such as constructor or toString is a key of every object, so it is no entry of a table here.
const own = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined);
const platformMessage = (name) => own(PLATFORM_MESSAGES, name);
const localMessageId = (name) => uuidV5(NAMESPACE, `sdkmessage:${name}`);
const messageId = (requestName) => {
  const name = requestMessage(requestName);
  return platformMessage(name)?.id ?? KNOWN_MESSAGE_IDS.get(name) ?? localMessageId(name); // the id of a non-platform message is a guess
};
// The local ids an earlier release gave messages whose id is recorded now, and request names that are no message, with the
// message that replaces each.
const REPLACED_MESSAGES = new Map(
  [...Object.keys(PLATFORM_MESSAGES), ...REQUEST_NAMES]
    .filter((name) => localMessageId(name) !== messageId(name))
    .map((name) => [localMessageId(name), requestMessage(name)]),
);
const filterId = (org, message, table) => uuidV5(org, `sdkmessagefilter:${message}:${table}`);
// A lookup is stored as its id (Solution rows) or as { id, logical_name, name } (rows the API wrote).
const idOfValue = (value) => (value !== null && typeof value === 'object' ? value.id : value);
const same = (a, b) => {
  const [x, y] = [idOfValue(a), idOfValue(b)];
  return x != null && y != null && String(x).toLowerCase() === String(y).toLowerCase();
};
const fail = (message, innerCode) => new DataError(message, 400, 'InvalidRequest', { innerCode });
// Records do not check required columns; the 0x80040203 invalid-argument default is a guess. A step without a message or
// handler answers native's 0x80040200 "<column> is missing." (registration round 2).
const required = (column) => fail(`The '${column}' attribute is required.`, '0x80040203');
const missing = (column) => fail(`${column} is missing.`, '0x80040200');
const notFound = (logical, id) =>
  new DataError(`Entity '${logical}' With Id = ${id} Does Not Exist`, 404, 'NotFound', { innerCode: '0x80040217' });
// ponytail: a linear scan per lookup; index the registration tables by id if their row counts grow.
const rowById = (store, logical, column, id) =>
  id == null ? null : (store.tableRows(logical).find((row) => same(row[column], id)) ?? null);
const organizationOf = (store) => String(organizationRecord(store)?.organizationid ?? '').toLowerCase();
/** The organization id that the ids of messages, filters and images are made of. */
export const registrationOrganization = (api) =>
  organizationOf(api.store) || String(api.settings?.organizationId ?? '').toLowerCase();
const idOf = (bind) => /\(([^()]*)\)\s*$/.exec(String(bind))?.[1].replace(/[{}]/g, '').toLowerCase() ?? null;

// A lookup's id: the nav@odata.bind the write carries, else the column (data first, then the existing row).
function ref(data, existing, column, nav = column) {
  const bind = data[`${nav}@odata.bind`];
  if (bind !== undefined) return bind === null ? null : idOf(bind);
  return idOfValue(data[column] !== undefined ? data[column] : (existing?.[column] ?? null));
}
// A column's value after the write: the payload, else the existing row.
const valueOf = (data, existing, column) => (data[column] !== undefined ? data[column] : (existing?.[column] ?? null));

// The step's handler: the polymorphic eventhandler navigation the write names, else the eventhandler or plugintypeid column.
function handlerOf(data, existing) {
  for (const table of ['plugintype', 'serviceendpoint']) {
    const bind = data[`eventhandler_${table}@odata.bind`];
    if (bind) return { id: idOf(bind), table };
  }
  return { id: ref(data, existing, 'eventhandler') ?? ref(data, existing, 'plugintypeid'), table: null };
}

// The attribute logical names a table's steps may filter or image on: the standard and mapped columns, the metadata
// service's columns (platform columns such as modifiedon and statecode, and the primary key), lower-cased.
const columnsOf = (store, table) => {
  const mapping = own(store.state.mappings ?? {}, table);
  return new Set(
    [
      ...Object.keys(standardTableDef(table)?.attributes ?? {}),
      ...Object.keys(mapping?.fields ?? {}),
      ...Object.keys(store.platformFields?.(table) ?? {}),
      ...(mapping?.idColumn ? [mapping.idColumn] : []),
    ].map((name) => name.toLowerCase()),
  );
};

// Assembly facts without the content: the major and minor from version, the culture and public key token from FullName.
const versionParts = (version) => {
  const [major, minor] = String(version ?? '').split('.');
  return [
    Number.isInteger(Number(major)) && major !== '' ? Number(major) : null,
    Number.isInteger(Number(minor)) && minor !== '' ? Number(minor) : null,
  ];
};
function assemblyFacts(assembly) {
  const [major, minor] = versionParts(assembly.version);
  return {
    major,
    minor,
    culture: /(?:^|,)\s*Culture=([^,]+)/i.exec(assembly.fullName ?? '')?.[1].trim() ?? 'neutral',
    publickeytoken: /PublicKeyToken=([^,\s]+)/i.exec(assembly.fullName ?? '')?.[1] ?? null,
  };
}

// The message rows: the platform messages (catalogue flags), the private ones without recorded ids, every registered
// name and every custom API (private ones flagged). A name outside the catalogue takes server-only availability and the
// default flags.
function messageRows(store, org, names, availability) {
  const apis = customMessageRows(store);
  const privateApis = new Set(apis.filter((api) => api.isprivate === true).map((api) => api.uniquename));
  const apiNames = new Set(store.tableRows('customapi').map((api) => api.uniquename));
  const platformNames = new Set([...Object.keys(PLATFORM_MESSAGES), ...PRIVATE_UNRECORDED]);
  const all = new Set([...platformNames, ...names, ...apis.map((api) => api.uniquename).filter(Boolean)]);
  return [...all].map((name) => {
    const platform = platformMessage(name);
    return {
      sdkmessageid: messageId(name),
      name,
      availability: own(availability, name.toLowerCase())?.message ?? platform?.availability ?? 0,
      isactive: true,
      isprivate: privateApis.has(name) || platform?.isprivate === true || PRIVATE_UNRECORDED.has(name),
      workflowsdkstepenabled: platform?.workflowsdkstepenabled === true,
      autotransact: platform?.autotransact ?? true,
      customizationlevel: platformNames.has(name) && !CUSTOMIZED_PLATFORM_MESSAGES.has(name) ? 0 : 1,
      categoryname: apiNames.has(name) ? 'CustomAPI' : (platform?.categoryname ?? null),
      isvalidforexecuteasync: null,
      organizationid: org,
    };
  });
}

// The messages a table's filters cover (see TABLE_MESSAGES).
function tableMessages(logical, mapping) {
  const owned = ['UserOwned', 'TeamOwned'].includes(ownershipTypeName(logical, null, mapping));
  const external = mapping.isVirtual || mapping.dataSourceId ? EXTERNAL_MESSAGES : [];
  if (mapping.intersect) return INTERSECT_MESSAGES;
  if (mapping.tableType === 'Elastic')
    return [...ELASTIC_MESSAGES, ...(owned ? ['Assign', 'RetrievePrincipalAccess'] : [])];
  if (mapping.isVirtual || mapping.dataSourceId) return [...VIRTUAL_MESSAGES, ...external];
  return [
    ...TABLE_MESSAGES,
    ...(standardTableDef(logical) ? [] : CUSTOM_TABLE_MESSAGES),
    ...(owned ? OWNED_TABLE_MESSAGES : []),
    ...(MERGEABLE.has(logical) ? ['Merge'] : []),
    ...(logical === 'transactioncurrency' ? ['RetrieveExchangeRate'] : []),
  ];
}

const filterRow = (org, availability, message, logical, allowed, defaultAvailability = 0) => ({
  sdkmessagefilterid: filterId(org, message, logical),
  sdkmessageid: messageId(message),
  primaryobjecttypecode: logical,
  secondaryobjecttypecode: 'none',
  iscustomprocessingstepallowed: allowed,
  isvisible: true,
  availability: own(own(availability, message.toLowerCase())?.filters ?? {}, logical) ?? defaultAvailability,
  organizationid: org,
});

// The filter rows of a table that no source states an availability for, kept for the process by everything they are made
// of: the organization, the table and the facts of its mapping that tableMessages and the custom-step flag read. Every seed
// of every store builds the same rows (at a start, after the extensions install and for each table created later), so a
// later one copies them and neither derives their ids nor looks their messages up. A store gets its own copies. The map
// is emptied when it reaches its bound.
const tableFilters = new Map(),
  TABLE_FILTERS = 4096;
function tableFiltersKey(org, logical, mapping) {
  if (own(STANDARD_TABLE_FILTERS, logical)) return `${org}\n${logical}`;
  // A value of `intersect` that is no boolean would be a value of the rows.
  if (mapping.intersect && mapping.intersect !== true) return null;
  const owned = ['UserOwned', 'TeamOwned'].includes(ownershipTypeName(logical, null, mapping));
  const facts = [owned, mapping.intersect, mapping.tableType === 'Elastic', mapping.isVirtual || mapping.dataSourceId];
  return `${org}\n${logical}\n${facts.map((fact) => (fact ? 1 : 0)).join('')}`;
}
function keepTableFilters(key, rows, first) {
  if (tableFilters.size >= TABLE_FILTERS) tableFilters.clear();
  tableFilters.set(
    key,
    rows.slice(first).map((row) => Object.freeze({ ...row })),
  );
}

// Adds the filter rows of one table to `rows`: those of STANDARD_TABLE_FILTERS, else one per message of tableMessages.
function addTableFilters(rows, filter, logical, mapping) {
  const standard = own(STANDARD_TABLE_FILTERS, logical);
  if (standard)
    for (const [message, allowed, available] of standard) rows.push(filter(message, logical, allowed, available));
  else
    for (const message of tableMessages(logical, mapping))
      rows.push(
        filter(
          message,
          logical,
          !NO_CUSTOM_STEP.has(logical) &&
            (mapping.intersect || mapping.tableType === 'Elastic' || !NO_CUSTOM_STEP_MESSAGES.has(message)),
        ),
      );
}

// The filter rows: one per (message, table) for every mapping (STANDARD_TABLE_FILTERS, else tableMessages), the native
// 'none' filters (NONE_FILTERS), and one per custom API (customApiFilterRow).
function filterRows(store, org, availability) {
  const rows = [];
  const filter = (...parts) => filterRow(org, availability, ...parts);
  // No source states an availability: the rows of a table are those of every such seed (tableFilters).
  const plain = Object.getOwnPropertyNames(availability).length === 0;
  for (const [logical, mapping] of untrackedEntries(store.state.mappings ?? {})) {
    const key = plain ? tableFiltersKey(org, logical, mapping) : null;
    const known = key === null ? undefined : tableFilters.get(key);
    if (known) {
      for (const row of known) rows.push({ ...row });
      continue;
    }
    const first = rows.length;
    addTableFilters(rows, filter, logical, mapping);
    if (key !== null) keepTableFilters(key, rows, first);
  }
  for (const [message, [allowed, available]] of Object.entries(NONE_FILTERS))
    rows.push(filter(message, 'none', allowed, available));
  for (const api of customMessageRows(store)) rows.push(customApiFilterRow(org, api));
  return rows;
}

// Whole lists of seed rows, kept for the process by everything they are made of (messageListKey, filterListKey). Every
// seed of every organization builds the same lists, twice at each start, so a later one takes the kept list: its rows
// are frozen and never stored, a store gets its own copies (upsert with `shared`). The maps are emptied at their bound.
const seedLists = { messages: new Map(), filters: new Map() },
  SEED_LISTS = 32;
const isFlatRow = (row) => Object.values(row).every((value) => value === null || typeof value !== 'object');
function keptSeedList(lists, key, build) {
  if (key === null) return { rows: build(), shared: false };
  let rows = lists.get(key);
  if (!rows) {
    rows = build();
    // A row that holds an object would share it between the stores that copy the row.
    if (!rows.every(isFlatRow)) return { rows, shared: false };
    for (const row of rows) Object.freeze(row);
    Object.freeze(rows);
    if (lists.size >= SEED_LISTS) lists.clear();
    lists.set(key, rows);
  }
  return { rows, shared: true };
}

// What the message rows are made of when no source states an availability and the organization has no custom API or
// process action: the organization and the names. null for any other seed, which builds its rows.
function messageListKey(store, org, names, availability) {
  if (Object.getOwnPropertyNames(availability).length) return null;
  if (customMessageRows(store).length || store.tableRows('customapi').length) return null;
  return names.every((name) => typeof name === 'string') ? JSON.stringify([org, names]) : null;
}

// What a custom API's filter row is made of (customApiFilterRow); null when a value is of a kind the row would keep.
function customApiFilterFacts(api) {
  const bound = api.boundentitylogicalname || 'none';
  if (typeof api.uniquename !== 'string' || typeof bound !== 'string') return null;
  return [api.uniquename, bound, Number(api.allowedcustomprocessingsteptype ?? 0) !== 0];
}

// What the filter rows are made of when no source states an availability: the organization, each table in its order with
// the facts of its mapping (tableFiltersKey), and each custom API. null for any other seed, which builds its rows.
function filterListKey(store, org, availability) {
  if (Object.getOwnPropertyNames(availability).length) return null;
  const tables = untrackedEntries(store.state.mappings ?? {}).map(([logical, mapping]) =>
    tableFiltersKey(org, logical, mapping),
  );
  const apis = customMessageRows(store).map(customApiFilterFacts);
  return tables.includes(null) || apis.includes(null) ? null : JSON.stringify([org, tables, apis]);
}

const messageList = (store, org, names, availability) =>
  keptSeedList(seedLists.messages, messageListKey(store, org, names, availability), () =>
    messageRows(store, org, names, availability),
  );
const filterList = (store, org, availability) =>
  keptSeedList(seedLists.filters, filterListKey(store, org, availability), () => filterRows(store, org, availability));

// A custom API's one filter: its bound table, or none. Steps are allowed unless the API's policy is 0.
function customApiFilterRow(org, api) {
  const table = api.boundentitylogicalname || 'none';
  return {
    sdkmessagefilterid: filterId(org, api.uniquename, table),
    sdkmessageid: messageId(api.uniquename),
    primaryobjecttypecode: table,
    secondaryobjecttypecode: 'none',
    iscustomprocessingstepallowed: Number(api.allowedcustomprocessingsteptype ?? 0) !== 0,
    isvisible: true,
    availability: 0,
    organizationid: org,
  };
}

function sourceAvailability(plugins) {
  const metadata = Object.create(null);
  const add = (name) => (metadata[String(name).toLowerCase()] ??= { filters: Object.create(null) });
  const messages = new Map((plugins.messages ?? []).map((message) => [String(message.id).toLowerCase(), message.name]));
  for (const message of plugins.messages ?? []) {
    const record = add(message.name);
    if ([0, 1, 2].includes(message.availability)) record.message = message.availability;
    Object.assign(record.filters, message.filterAvailability ?? {});
  }
  for (const filter of plugins.messageFilters ?? []) addFilterAvailability(filter, messages, add);
  for (const step of plugins.steps ?? []) addStepAvailability(step, add);
  return Object.fromEntries(
    Object.entries(metadata).map(([name, record]) => [
      name,
      { ...record, filters: Object.fromEntries(Object.entries(record.filters)) },
    ]),
  );
}

function addFilterAvailability(filter, messages, add) {
  const name =
    messages.get(String(filter.messageId).toLowerCase()) ?? own(SDK_MESSAGES, String(filter.messageId).toLowerCase());
  if (name && [0, 1, 2].includes(filter.availability)) add(name).filters[filter.entity] = filter.availability;
}

function addStepAvailability(step, add) {
  if (!step.message) return;
  const record = add(step.message);
  if ([0, 1, 2].includes(step.messageAvailability)) record.message = step.messageAvailability;
  if ([0, 1, 2].includes(step.filterAvailability)) record.filters[step.entity ?? 'none'] = step.filterAvailability;
}

/**
 * The Solution's registrations as rows (solution-metadata plugins, from importSolutionPlugins). Keyed by table; an
 * assembly carries the exported bytes solution-metadata read and checked. Steps keep their facts even when unsupported: overlayRegisteredSteps decides what runs.
 */
export function solutionPluginRows(plugins, { organizationId } = {}) {
  const org = organizationId;
  const assemblies = plugins?.assemblies ?? [];
  const assemblyById = new Map(assemblies.map((assembly) => [assembly.id, assembly]));
  const rows = { pluginassembly: [], plugintype: [], sdkmessageprocessingstep: [], sdkmessageprocessingstepimage: [] };
  for (const assembly of assemblies) rows.pluginassembly.push(solutionAssemblyRow(assembly, org));
  for (const type of plugins?.types ?? []) rows.plugintype.push(solutionTypeRow(type, assemblyById, org));
  for (const step of plugins?.steps ?? []) {
    rows.sdkmessageprocessingstep.push(solutionStepRow(step, org));
    appendSolutionImageRows(rows, step, org);
  }
  return rows;
}

const describedBy = ({ description }) => (description === undefined ? {} : { description });

function solutionAssemblyRow(assembly, org) {
  const facts = assemblyFacts(assembly);
  return {
    pluginassemblyid: assembly.id,
    name: assembly.name,
    ...describedBy(assembly),
    version: assembly.version ?? null,
    ...facts,
    isolationmode: assembly.isolationMode ?? 2,
    sourcetype: assembly.sourceType ?? 0,
    // The exported .dll bytes (solution-metadata.mjs), so its steps run them like uploaded content.
    ...(assembly.content ? { content: assembly.content } : {}),
    organizationid: org,
  };
}

function solutionTypeRow(type, assemblyById, org) {
  const assembly = assemblyById.get(type.assemblyId);
  const facts = assembly ? assemblyFacts(assembly) : {};
  return {
    plugintypeid: type.id,
    typename: type.name,
    name: type.name,
    friendlyname: type.friendlyName ?? type.name,
    plugintypeexportkey: type.id,
    pluginassemblyid: type.assemblyId ?? null,
    assemblyname: assembly?.name ?? null,
    version: assembly?.version ?? null,
    culture: facts.culture ?? null,
    publickeytoken: facts.publickeytoken ?? null,
    organizationid: org,
  };
}

function solutionStepRow(step, org) {
  const message = step.message ? messageId(step.message) : null;
  const entity = step.entity && step.entity !== 'none' ? step.entity : null;
  return {
    sdkmessageprocessingstepid: step.id,
    ...solutionStepMetadata(step),
    ...solutionStepConfiguration(step),
    filteringattributes: (step.filteringAttributes ?? []).join(',') || null,
    ...solutionStepState(step),
    ...solutionStepLinks(step, org, message, entity),
    organizationid: org,
  };
}

function solutionStepMetadata(step) {
  return {
    name: step.name ?? step.id,
    ...describedBy(step),
    stage: step.stage ?? null,
    mode: step.mode ?? 0,
    rank: step.rank ?? 1,
    supporteddeployment: step.supportedDeployment ?? 0,
  };
}

function solutionStepConfiguration(step) {
  return {
    ...(Object.hasOwn(stepConstructorSettings(step), 'unsecureConfiguration')
      ? { configuration: stepConstructorSettings(step).unsecureConfiguration }
      : {}),
    // An imported step has no secure configuration (N3 solution trial: sdkmessageprocessingstepsecureconfigid null after
    // import, the plug-in constructed with secure null); a trusted descriptor may still supply local secure text.
    ...(step.customizationLevel != null ? { customizationlevel: step.customizationLevel } : {}),
  };
}

function solutionStepState(step) {
  return {
    statecode: step.enabled === false ? 1 : 0,
    statuscode: step.enabled === false ? 2 : 1,
  };
}

function solutionStepLinks(step, org, message, entity) {
  return {
    sdkmessageid: message,
    sdkmessagefilterid: entity && message ? filterId(org, step.message, entity) : null,
    eventhandler: step.typeId ?? step.serviceEndpointId ?? step.eventHandlerId ?? null,
    plugintypeid: step.typeId ?? null,
    impersonatinguserid: step.impersonatingUserId ?? null,
  };
}

function appendSolutionImageRows(rows, step, org) {
  const images = (step.images ?? []).map((image) => solutionImageRow(step, image, org));
  // Two images of one type and alias are one row: the last one.
  rows.sdkmessageprocessingstepimage.push(
    ...new Map(images.map((row) => [row.sdkmessageprocessingstepimageid, row])).values(),
  );
}

function solutionImageRow(step, image, org) {
  const imageAliasOf = (item) => item.alias || item.name;
  // A shared alias (pre and post image of one name) keys the id by the image type too; a unique alias keeps its id.
  const shared = (step.images ?? []).filter((other) => imageAliasOf(other) === imageAliasOf(image)).length > 1;
  return {
    sdkmessageprocessingstepimageid: uuidV5(
      org,
      shared
        ? `sdkmessageprocessingstepimage:${step.id}:${image.type ?? 0}:${imageAliasOf(image)}`
        : `sdkmessageprocessingstepimage:${step.id}:${imageAliasOf(image)}`,
    ),
    sdkmessageprocessingstepid: step.id,
    name: image.name || image.alias,
    entityalias: image.alias || image.name,
    imagetype: image.type ?? 0,
    attributes: (image.attributes ?? []).join(',') || null,
    // The exported MessagePropertyName; without it, Create images read the response Id property and others Target.
    messagepropertyname: solutionImageMessagePropertyName(step, image),
    organizationid: org,
  };
}

function solutionImageMessagePropertyName(step, image) {
  return image.messagePropertyName ?? (step.message === 'Create' && (image.type ?? 0) !== 0 ? 'Id' : 'Target');
}

// The mutable step fields a row carries. Stored values are read back in the form solutionPluginRows writes them.
const lowerList = (value) =>
  String(value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
function mutableOf(row, images) {
  return {
    enabled: Number(row.statecode ?? 0) === 0,
    stage: Number(row.stage),
    mode: Number(row.mode ?? 0),
    rank: Number(row.rank),
    supportedDeployment: Number(row.supporteddeployment ?? 0),
    ...(row.customizationlevel != null ? { customizationLevel: Number(row.customizationlevel) } : {}),
    filteringAttributes: lowerList(row.filteringattributes),
    impersonatingUserId: idOfValue(row.impersonatinguserid)
      ? String(idOfValue(row.impersonatinguserid)).toLowerCase()
      : null,
    images: images.map((image) => ({
      name: image.name ?? '',
      alias: image.entityalias ?? '',
      type: Number(image.imagetype ?? 0),
      // The message property whose record the image holds (Target, SubordinateId, Id, ...), read at run time.
      ...(image.messagepropertyname ? { messagePropertyName: String(image.messagepropertyname) } : {}),
      attributes: lowerList(image.attributes),
    })),
  };
}

// A step the Dataverse API registered, shaped like importSolutionPlugins' steps. A web hook step (eventhandler is a service endpoint)
// has no plug-in type and carries serviceEndpointId instead.
function stepFromRow(store, row, images, contractOf) {
  const id = String(row.sdkmessageprocessingstepid).toLowerCase();
  const message = rowById(store, 'sdkmessage', 'sdkmessageid', row.sdkmessageid);
  const filter = rowById(store, 'sdkmessagefilter', 'sdkmessagefilterid', row.sdkmessagefilterid);
  const type = rowById(store, 'plugintype', 'plugintypeid', row.plugintypeid ?? row.eventhandler);
  // A web hook step's eventhandler is its service endpoint. The endpoint's secrets stay in the row; the step carries only its id.
  const endpoint = type ? null : rowById(store, 'serviceendpoint', 'serviceendpointid', row.eventhandler);
  const assembly = rowById(store, 'pluginassembly', 'pluginassemblyid', type?.pluginassemblyid);
  const entity = filter && filter.primaryobjecttypecode !== 'none' ? filter.primaryobjecttypecode : null;
  const ownership = projectOwnership(store.observed?.businessLogicOwnership, id);
  const step = {
    id,
    name: row.name ?? id,
    typeId: type?.plugintypeid ?? null,
    typeName: type?.typename ?? null,
    origin: 'dataverse-api',
    sourceFile: null,
    messageId: message ? String(message.sdkmessageid).toLowerCase() : null,
    message: message?.name ?? null,
    messageEvidence: 'dataverse-row',
    messageSourceFile: null,
    entity,
    ...(ownership ? { bypassOwnership: ownership } : {}),
    // A step on a 'none' filter is unfiltered, like one registered with no filter.
    messageFilterId: entity ? String(filter.sdkmessagefilterid).toLowerCase() : null,
    // A filter that is not there (its table is missing) leaves the step without a table: it must not run for each one.
    unfiltered: entity === null && (Boolean(filter) || idOfValue(row.sdkmessagefilterid) == null),
    typeSourceFile: null,
    assemblyId: assembly?.pluginassemblyid ?? null,
    assemblyName: assembly?.name ?? null,
    assemblySourceFile: null,
    serviceEndpointId: endpoint ? String(endpoint.serviceendpointid).toLowerCase() : null,
    stageName: STAGE_NAME[Number(row.stage)] ?? `Stage ${row.stage ?? 'unknown'}`,
    ...mutableOf(row, images),
    ...contractOf(message?.name),
  };
  return { ...step, unsupported: pluginUnsupported(step) };
}

// The API's extension policy belongs to its message, including an unbound API. A draft process action keeps its contract: its
// name answers as an unknown operation, not as a message whose steps cannot run. Answers the contract of a message name; the
// APIs and actions are read once for all the steps of a list, and not at all for a list without steps.
function customApiContracts(store) {
  let byName = null;
  const read = () => {
    const apis = new Map();
    for (const api of [...store.tableRows('customapi'), ...processActionRows(store, { drafts: true })]) {
      const name = String(api.uniquename).toLowerCase();
      if (!apis.has(name)) apis.set(name, api);
    }
    return apis;
  };
  return (name) => {
    byName ??= read();
    const api = byName.get(String(name).toLowerCase());
    return api
      ? {
          customApi: {
            name: api.uniquename,
            bindingType: Number(api.bindingtype ?? 0),
            allowedCustomProcessingStepType: Number(api.allowedcustomprocessingsteptype ?? 0),
            isFunction: api.isfunction === true,
          },
        }
      : {};
  };
}

/**
 * The plug-in steps the pipeline runs when the Dataverse API is on. Rows are the source of truth:
 * - a Solution step whose row matches the seeded row (and its images) keeps its Solution object unchanged, so zero API writes
 *   gives the Solution's own list;
 * - a Solution step whose row changed takes the row's mutable fields (enabled, stage, mode, rank, filtering attributes,
 *   images, supported deployment, impersonation, name), and one with another message, table or handler is a registered step;
 * - a Solution step whose row was deleted is dropped;
 * - a row with no Solution step is a registered step (stepFromRow).
 * ponytail: recomputed on every call; memoise on store.dataRevision() if step counts grow (it does not bump inside a transaction).
 */
export function overlayRegisteredSteps(plugins, store) {
  const org = organizationOf(store);
  const stepRows = store.tableRows('sdkmessageprocessingstep');
  const imageRows = store.tableRows('sdkmessageprocessingstepimage');
  const rowOf = (id) => stepRows.find((row) => same(row.sdkmessageprocessingstepid, id)) ?? null;
  const imagesOf = (id) => imageRows.filter((row) => same(row.sdkmessageprocessingstepid, id));
  const seeded = solutionPluginRows(plugins, { organizationId: org });
  const seededStep = new Map(
    seeded.sdkmessageprocessingstep.map((row) => [String(row.sdkmessageprocessingstepid).toLowerCase(), row]),
  );
  const norm = (value) => (value == null ? '' : String(value).toLowerCase());
  const sameFields = (row, expected) =>
    Object.keys(expected).every(
      (key) =>
        key === 'description' || // it changes nothing of what runs
        (key === 'configuration' ? row[key] === expected[key] : norm(row[key]) === norm(expected[key])),
    );
  // Another message, table or handler makes it another step: its row says all of it.
  const isMoved = (row, expected) =>
    ['sdkmessageid', 'sdkmessagefilterid', 'eventhandler'].some(
      (key) => norm(idOfValue(row[key])) !== norm(expected[key]),
    );
  // A Solution step whose bare EventHandler named no exported plug-in type (eventHandlerId) resolves against the organization's
  // rows: a serviceendpoint row makes it a service endpoint step, a plugintype row of a registered assembly a plug-in step;
  // with neither it stays unsupported (handler unresolved).
  const resolved = (step) => {
    if (!step.eventHandlerId || step.serviceEndpointId || step.assemblyId) return step;
    const endpoint = rowById(store, 'serviceendpoint', 'serviceendpointid', step.eventHandlerId);
    const type = endpoint ? null : rowById(store, 'plugintype', 'plugintypeid', step.eventHandlerId);
    const assembly = rowById(store, 'pluginassembly', 'pluginassemblyid', type?.pluginassemblyid);
    if (!endpoint && !assembly) return step;
    const next = endpoint
      ? { ...step, serviceEndpointId: String(endpoint.serviceendpointid).toLowerCase() }
      : {
          ...step,
          typeId: String(type.plugintypeid).toLowerCase(),
          typeName: type.typename ?? null,
          assemblyId: String(assembly.pluginassemblyid).toLowerCase(),
          assemblyName: assembly.name ?? null,
        };
    return copyStepConstructorSettings(step, { ...next, unsupported: pluginUnsupported(next) });
  };
  // A step whose plug-in type lives in an assembly with uploaded content carries that assembly's id: the pipeline runs the
  // stored bytes (plugin-uploaded.mjs). A Solution step without uploaded content is unchanged.
  const uploaded = (step) => {
    const type = rowById(store, 'plugintype', 'plugintypeid', step.typeId);
    const assembly = rowById(store, 'pluginassembly', 'pluginassemblyid', type?.pluginassemblyid ?? step.assemblyId);
    return typeof assembly?.content === 'string' && assembly.content !== '' && step.typeName && !step.serviceEndpointId
      ? copyStepConstructorSettings(step, {
          ...step,
          uploadedAssemblyId: String(idOfValue(assembly.pluginassemblyid)).toLowerCase(),
        })
      : step;
  };
  const contractOf = customApiContracts(store);
  const steps = [],
    solutionIds = new Set();
  for (const source of plugins?.steps ?? []) {
    const step = copyStepConstructorSettings(source, {
        ...resolved(source),
        ...contractOf(source.message),
      }),
      id = String(step.id).toLowerCase();
    solutionIds.add(id);
    const row = rowOf(id);
    if (!row) continue;
    const images = imagesOf(id),
      expectedImages = seeded.sdkmessageprocessingstepimage.filter((image) =>
        same(image.sdkmessageprocessingstepid, id),
      );
    const unchanged =
      sameFields(row, seededStep.get(id)) &&
      images.length === expectedImages.length &&
      expectedImages.every((expected) => {
        const actual = images.find((image) =>
          same(image.sdkmessageprocessingstepimageid, expected.sdkmessageprocessingstepimageid),
        );
        return actual && sameFields(actual, expected);
      });
    if (unchanged) {
      steps.push(step);
      continue;
    }
    if (isMoved(row, seededStep.get(id))) {
      steps.push(stepFromRow(store, row, images, contractOf));
      continue;
    }
    const next = { ...step, name: row.name ?? step.name, ...mutableOf(row, images) };
    steps.push({ ...next, unsupported: pluginUnsupported(next) });
  }
  for (const row of stepRows) {
    const id = String(row.sdkmessageprocessingstepid).toLowerCase();
    if (!solutionIds.has(id)) steps.push(stepFromRow(store, row, imagesOf(id), contractOf));
  }
  return { ...plugins, steps: steps.map(uploaded) };
}

// Insert-or-replace by id: a row with the same id is removed first, so the seeded rows match the Solution on every reseed.
// Rows built here for the call (fresh) are stored as they are; others are copied: rows of a kept list (shared, flat rows
// that other stores are given too) one level deep, any other row whole. The last of several rows with one id wins.
function upsert(store, logical, idColumn, rows, { fresh = false, shared = false } = {}) {
  const idOf = (row) => String(row[idColumn]).toLowerCase();
  // Two outcomes that need no comparison by id, for rows whose ids differ from each other: the table holds exactly these
  // rows, each at its place, so nothing changes; or it is empty (a new organization), so every row is added in its order.
  // The first only reads the table: a transaction that backs up what it takes (state-tracking.mjs) then copies none of it.
  if (holdsInPlace(untrackedMember(store.state.tables, logical) ?? [], rows, shared, idOf)) return;
  store.state.tables[logical] ??= [];
  const table = store.state.tables[logical];
  const stored = (row) => storedSeedRow(row, fresh, shared);
  if (!table.length && shared && distinctIds(rows, shared, idOf)) {
    for (const row of rows) store.insertRow(logical, table, stored(row));
    return;
  }
  const next = new Map(rows.map((row) => [idOf(row), row])),
    kept = new Set();
  // A row that is the same already keeps its place: a later seed of the same catalogue then changes nothing.
  for (let i = table.length - 1; i >= 0; i--) {
    const id = idOf(table[i]);
    if (!next.has(id)) continue;
    if (!kept.has(id) && isDeepStrictEqual(table[i], next.get(id))) kept.add(id);
    else store.removeRow(logical, table, i);
  }
  for (const [id, row] of next) if (!kept.has(id)) store.insertRow(logical, table, stored(row));
}
function storedSeedRow(row, fresh, shared) {
  if (shared) return { ...row };
  return fresh ? row : structuredClone(row);
}

// Whether no two of the rows have one id. A kept list never changes, so its answer is kept with it.
const listIdsDistinct = new WeakMap();
function distinctIds(rows, shared, idOf) {
  const known = shared ? listIdsDistinct.get(rows) : undefined;
  if (known !== undefined) return known;
  const distinct = new Set(rows.map(idOf)).size === rows.length;
  if (shared) listIdsDistinct.set(rows, distinct);
  return distinct;
}

// Whether the table holds a row equal to each of `rows` at the same place and no other row, with ids that all differ: by
// id each row is then found once, unchanged, and the upsert neither removes nor adds one.
function holdsInPlace(table, rows, shared, idOf) {
  if (!table.length || table.length !== rows.length) return false;
  for (let i = 0; i < rows.length; i++) if (!isDeepStrictEqual(table[i], rows[i])) return false;
  return distinctIds(rows, shared, idOf);
}

// Whether a table holds a row that `matches`, read without taking the table: a transaction that backs up what it takes
// (state-tracking.mjs) then copies none of it. What this reads is never handed to a row operation: inside a transaction
// that keeps its changes private it is the committed table, so a row is changed in the table taken from the state.
const holdsRow = (store, logical, matches) => (untrackedMember(store.state.tables, logical) ?? []).some(matches);

// Removes the rows of a table that `matches`, from the table of the running transaction.
function removeRows(store, logical, matches) {
  if (!holdsRow(store, logical, matches)) return;
  const rows = store.state.tables[logical];
  for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i])) store.removeRow(logical, rows, i);
}

// A saved state keeps no message row under a replaced id: its steps move to the message that replaces it.
function replaceMessages(store) {
  removeRows(store, 'sdkmessage', (row) => REPLACED_MESSAGES.has(String(row.sdkmessageid).toLowerCase()));
  // Also without such a row: a step can come from a data pack.
  const replaced = (step) => REPLACED_MESSAGES.has(String(idOfValue(step.sdkmessageid)).toLowerCase());
  if (!holdsRow(store, 'sdkmessageprocessingstep', replaced)) return;
  const steps = store.state.tables.sdkmessageprocessingstep;
  for (const [index, step] of steps.entries()) {
    const name = REPLACED_MESSAGES.get(String(idOfValue(step.sdkmessageid)).toLowerCase());
    if (!name) continue;
    const { sdkmessageid: value } = step;
    const id = messageId(name);
    store.mutateRow('sdkmessageprocessingstep', steps, index, {
      sdkmessageid:
        value !== null && typeof value === 'object' ? { ...value, id, ...(value.name ? { name } : {}) } : id,
    });
  }
}

// The Solution's rows as a start writes them, with the columns that a person changed; a reset (`restore`) keeps none of these.
function sourcePluginRows(store, plugins, org, restore) {
  const rows = solutionPluginRows(plugins, { organizationId: org });
  const managed = new Set(plugins.managed);
  for (const logical of Object.keys(rows)) {
    const idOf = (row) => String(row[`${logical}id`]).toLowerCase();
    const stored = new Map(restore ? [] : store.tableRows(logical).map((row) => [idOf(row), row]));
    // An image belongs to the Solution of its step.
    const isManaged = (row) => managed.has(row.sdkmessageprocessingstepid ?? idOf(row));
    rows[logical] = rows[logical].map((row) =>
      withKeptChanges({ ...row, ismanaged: isManaged(row) }, stored.get(idOf(row))),
    );
  }
  return rows;
}

// Seeds sdkmessage and sdkmessagefilter, then the Solution rows when given. Runs inside a store transaction.
const seed = (api, plugins = null, rows = {}) =>
  withUnchangedMetadata(api, () => seedRegistrations(api, plugins, rows));
function seedRegistrations(api, plugins, solutionRows) {
  const { store } = api;
  const org = registrationOrganization(api);
  const stepMessages = (plugins?.steps ?? []).map((step) => step.message).filter(Boolean);
  const names = [...(api.registry?.names?.() ?? []), ...stepMessages].map((name) => requestMessage(name));
  replaceMessages(store);
  const availability = plugins ? sourceAvailability(plugins) : (store.state.dataverse?.pluginSourceAvailability ?? {});
  if (plugins) {
    store.state.dataverse ??= {};
    store.state.dataverse.pluginSourceAvailability = availability;
  }
  const messages = messageList(store, org, names, availability);
  upsert(store, 'sdkmessage', 'sdkmessageid', messages.rows, { fresh: true, shared: messages.shared });
  // A table's derived filters go with the table (a dropped table keeps none); custom API filters re-added below stay.
  const mappings = store.state.mappings ?? {};
  removeRows(
    store,
    'sdkmessagefilter',
    ({ primaryobjecttypecode: table }) => table !== 'none' && !Object.hasOwn(mappings, table),
  );
  const derived = filterList(store, org, availability);
  upsert(store, 'sdkmessagefilter', 'sdkmessagefilterid', derived.rows, { fresh: true, shared: derived.shared });
  store.state.dataverse ??= {};
  store.state.dataverse.customApiMessages = rememberedApiNames(store);
  for (const [logical, rows] of Object.entries(solutionRows)) upsert(store, logical, `${logical}id`, rows);
  addTypeExportKeys(store);
}

/**
 * Adds the message and filter rows that the steps of an imported Solution name and the organization lacks, as a source adds
 * them at a start. Without its filter a step would run for every table.
 */
export function addStepMessages(api, plugins) {
  const { store } = api;
  const org = registrationOrganization(api);
  const availability = sourceAvailability(plugins);
  const known = (logical, id) => rowById(store, logical, `${logical}id`, id);
  for (const { message, entity } of plugins.steps) {
    if (!message) continue;
    const id = messageId(message);
    if (!known('sdkmessage', id)) {
      const row = messageRows(store, org, [requestMessage(message)], availability).find((item) =>
        same(item.sdkmessageid, id),
      );
      store.insertRow('sdkmessage', store.state.tables.sdkmessage, row);
    }
    if (entity && !known('sdkmessagefilter', filterId(org, message, entity)))
      store.insertRow(
        'sdkmessagefilter',
        store.state.tables.sdkmessagefilter,
        filterRow(org, availability, message, entity, true),
      );
  }
}

// A plug-in type that an earlier release or a data pack wrote has no export key yet (keepTypeExportKey).
function addTypeExportKeys(store) {
  // Only read while every type has its key: the table is taken from the state for a type that gets one.
  const types = untrackedMember(store.state.tables, 'plugintype') ?? [];
  if (types.every((type) => (type.plugintypeexportkey ?? null) !== null)) return;
  for (const type of store.state.tables.plugintype ?? [])
    type.plugintypeexportkey ??= typeExportKey(
      type,
      rowById(store, 'pluginassembly', 'pluginassemblyid', type.pluginassemblyid),
    );
}

// Re-derives the sdkmessage and sdkmessagefilter rows from the current tables (a table created or dropped at runtime gets or
// loses its filters); the caller's store transaction holds the change.
export function resyncMessageFilters(api) {
  seed(api);
}

const typesOfAssembly = (store, assemblyId) =>
  store.tableRows('plugintype').filter((type) => same(type.pluginassemblyid, assemblyId));
const assembliesOfPackage = (store, packageId) =>
  store.tableRows('pluginassembly').filter((assembly) => same(assembly.packageid, packageId));
const stepsOfType = (store, typeId) =>
  store
    .tableRows('sdkmessageprocessingstep')
    .filter((step) => same(step.eventhandler, typeId) || same(step.plugintypeid, typeId));
// A component that steps reference is not deleted (native registration round 2: deleting a plug-in type with a step answers
// 0x8004f01f and the step survives; Learn: no assembly or package is unregistered while steps depend on it). The assembly
// and package refusals reuse the type's native form.
const SCHEMA = { pluginpackage: 'PluginPackage', pluginassembly: 'PluginAssembly', plugintype: 'PluginType' };
const dependentSteps = (logical, id, count) =>
  fail(
    `The ${SCHEMA[logical]}(${String(id).toLowerCase()}) component cannot be deleted because it is referenced by ${count} other components. For a list of referenced components, use the RetrieveDependenciesForDeleteRequest.`,
    '0x8004f01f',
  );

// A custom API's message and filters are the parents of the steps registered on them: while one of those steps is left, the
// Web API refuses the delete (native, probe NP-9: 405, 0x80040227, the restricting SdkMessageProcessingStep named in the text).
function refuseApiWithStep(store, existing) {
  const message = messageId(existing.uniquename);
  const filters = store.tableRows('sdkmessagefilter').filter((row) => same(row.sdkmessageid, message));
  const step = store
    .tableRows('sdkmessageprocessingstep')
    .find(
      (row) =>
        same(row.sdkmessageid, message) ||
        filters.some((filter) => same(filter.sdkmessagefilterid, row.sdkmessagefilterid)),
    );
  if (!step) return;
  throw new DataError(
    `The object you tried to delete is associated with another object and cannot be deleted. Restricting entity SdkMessageProcessingStep (ObjectTypeCode: 4608) has Id: ${String(step.sdkmessageprocessingstepid).toLowerCase()}.`,
    405,
    'MethodNotAllowed',
    { innerCode: '0x80040227' },
  );
}

// A plug-in type or assembly with steps is not deleted; a package-owned assembly is deleted only with its package
// (0x80081117). The store's cascade then removes the types of a deleted assembly. A package removes its assemblies and
// their types itself (they are platform rows of the package).
function guardDelete(store, logical, existing) {
  if (logical === 'customapi') return refuseApiWithStep(store, existing);
  if (logical === 'pluginassembly' && ref({}, existing, 'packageid') != null)
    throw fail('Unable to delete plug-in assembly as it is part of plugin package', '0x80081117');
  let types = [];
  if (logical === 'pluginpackage')
    types = assembliesOfPackage(store, existing.pluginpackageid).flatMap((assembly) =>
      typesOfAssembly(store, assembly.pluginassemblyid),
    );
  else if (logical === 'pluginassembly') types = typesOfAssembly(store, existing.pluginassemblyid);
  else if (logical === 'plugintype') types = [existing];
  const steps = types.reduce((count, type) => count + stepsOfType(store, type.plugintypeid).length, 0);
  if (steps) throw dependentSteps(logical, existing[`${logical}id`], steps);
  if (logical === 'pluginpackage') removePackageRows(store, existing.pluginpackageid, () => true);
}

// Removes the package's assembly and type rows that drop(assembly | type) selects, without the record pipeline.
function removePackageRows(store, packageId, drop) {
  for (const assembly of assembliesOfPackage(store, packageId)) {
    const gone = drop(assembly);
    const types = store.state.tables.plugintype ?? [];
    for (let i = types.length - 1; i >= 0; i--)
      if (same(types[i].pluginassemblyid, assembly.pluginassemblyid) && (gone || drop(types[i])))
        store.removeRow('plugintype', types, i);
    if (!gone) continue;
    const assemblies = store.state.tables.pluginassembly;
    store.removeRow('pluginassembly', assemblies, assemblies.indexOf(assembly));
  }
}

// The content's identity. The bytes are read, never loaded. Content that is not an assembly, or declares no plug-in and
// no workflow activity, is refused.
function assemblyContent(content) {
  let facts = null;
  try {
    facts = inspectAssembly(Buffer.from(content, 'base64'));
  } catch (error) {
    if (!(error instanceof InvalidAssembly)) throw error;
  }
  // The code and text follow the documented error table. ponytail: the TypeDef scan is re-run per plugintype write; cache per assembly id if it shows up.
  if (!facts?.types.some((type) => type.isPlugin || type.isWorkflowActivity))
    throw fail(
      'Plug-in assembly does not contain the required types or assembly content cannot be updated.',
      '0x8004418b',
    );
  return facts;
}

// An assembly's identity for uniqueness: name, culture, public key token, major and minor version.
function assemblyKey(row) {
  const [major, minor] = versionParts(row.version);
  const token = String(row.publickeytoken ?? '').toLowerCase();
  return [
    String(row.name ?? '').toLowerCase(),
    String(row.culture ?? 'neutral').toLowerCase(),
    token === 'null' ? '' : token,
    `${row.major ?? major}.${row.minor ?? minor}`,
  ].join('|');
}
const base64Bytes = (content) => {
  let padding = 0;
  if (content.endsWith('==')) padding = 2;
  else if (content.endsWith('=')) padding = 1;
  return Math.floor((content.length * 3) / 4) - padding;
};

// The identity of an assembly a refusal names: the row's identity columns, else the identity its content carries (a
// content-only create is refused before the content sets the columns), else "unknown" for the name and the version.
function refusedAssemblyIdentity(row) {
  let { name, version, culture, publickeytoken } = row;
  if (name == null && typeof row.content === 'string' && row.content !== '') {
    try {
      const facts = assemblyContent(row.content);
      ({ name, version, culture } = facts);
      publickeytoken = facts.publicKeyToken;
    } catch {
      // Unreadable content: the identity stays unknown.
    }
  }
  name ??= 'unknown';
  return {
    name,
    fullName: `${name}, Version=${version ?? 'unknown'}, Culture=${culture ?? 'neutral'}, PublicKeyToken=${publickeytoken ?? 'null'}`,
  };
}

const SANDBOX_ISOLATION = 2;
const EXTERNAL_ISOLATION = 3;
const unsupportedSourceType = () =>
  fail('The given plugin assembly source type is not supported for isolated plugin assemblies.', '0x8004417D');
/**
 * Refuses an isolation mode other than Sandbox, the only one online. An assembly of its own was recorded on 2026-12-23 in two
 * runs: a create without the column is refused like None (1), also with a source type of its own, and External (3) with the
 * text of the source type. A change of an existing one (2026-12-24, two runs) answers None with the text that a change of an
 * assembly of a package has (N3 package trial), External as the create does, and null with the rule of the column.
 */
function assertSandboxIsolation(data, existing) {
  const row = { ...existing, ...data };
  const packaged = ref(data, existing, 'packageid') != null;
  const mode = data.isolationmode ?? null;
  if (mode === null && (packaged || (existing && data.isolationmode === undefined))) return;
  if (mode === null && existing) throw fail('Attribute: isolationmode cannot be set to NULL', '0x80040203');
  if (Number(mode) === SANDBOX_ISOLATION) return;
  if (!packaged && Number(mode) === EXTERNAL_ISOLATION) throw unsupportedSourceType();
  const { name, fullName } = refusedAssemblyIdentity(row);
  throw new DataError(
    packaged || existing
      ? `Action failed for assembly '${fullName}': No publisher is found, assembly must be registered in isolation.`
      : `'${name}' is not allowed to be registered in full-trust mode, assembly must be registered in isolation.`,
    403,
    'Forbidden',
    { innerCode: '0x80040256' },
  );
}

function validateAssembly({ store, data, existing }) {
  const val = (column) => valueOf(data, existing, column);
  // Codes and texts follow the documented error table (PluginAssemblyContentSizeExceeded, InvalidAssemblySourceType).
  if (typeof val('content') === 'string') validateAssemblyContentSize(val('content'));
  assertSandboxIsolation(data, existing);
  if (data.sourcetype !== undefined && data.sourcetype !== null && Number(data.sourcetype) !== 0)
    throw unsupportedSourceType();
  // Supplied content sets the identity, so a content-only create works. Strong-name signing is required unless a package owns it.
  if (typeof data.content === 'string' && data.content !== '') {
    const facts = assemblyContent(data.content);
    Object.assign(data, {
      name: facts.name,
      version: facts.version,
      culture: facts.culture,
      publickeytoken: facts.publicKeyToken,
      major: facts.major,
      minor: facts.minor,
    });
    if (!facts.strongNamed && ref(data, existing, 'packageid') == null)
      throw fail('Plug-in assembly is not strong name signed.', '0x80081114');
  }
  for (const column of ['name', 'version']) if (val(column) == null || val(column) === '') throw required(column);
  const keyOf = assemblyKey;
  const key = keyOf({ ...existing, ...data });
  const self = existing?.pluginassemblyid;
  if (store.tableRows('pluginassembly').some((row) => !same(row.pluginassemblyid, self) && keyOf(row) === key))
    throw fail(
      'Plug-in assembly fullnames must be unique (ignoring the version build and revision number).',
      '0x8004417B',
    );
}

/** The checks of an upload that an assembly of an imported Solution has to pass too: `row` as registered, `bytes` of its file. */
export function assertImportedAssembly(row, bytes = 0) {
  assertContentSize(bytes);
  assertSandboxIsolation(row);
}

const validateAssemblyContentSize = (content) => assertContentSize(base64Bytes(content));
function assertContentSize(bytes) {
  if (bytes > SIXTEEN_MB)
    throw fail(
      `The assembly content size '${bytes} bytes' has exceeded the maximum value allowed for isolated plug-ins '${SIXTEEN_MB} bytes'.`,
      '0x8004418f',
    );
}

// Native's OData payload reader refuses a fractional rank with the inner conversion error and this stack (native registration
// probes round 2, 'Reg2: rank 1.5'; one capture). A non-numeric rank keeps the short text, which is not captured.
const RANK_PAYLOAD_FRAMES =
  '\r\n' +
  '   at Microsoft.OData.ODataPayloadValueConverter.ConvertFromPayloadValue(Object value, IEdmTypeReference edmTypeReference)\r\n' +
  '   --- End of inner exception stack trace ---\r\n' +
  '   at Microsoft.OData.ODataPayloadValueConverter.ConvertFromPayloadValue(Object value, IEdmTypeReference edmTypeReference)\r\n' +
  '   at Microsoft.Crm.Extensibility.ODataV4.CrmPrimitivePayloadValueConverter.ConvertFromPayloadValue(Object value, IEdmTypeReference edmTypeReference)\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightReaderUtils.ConvertValue(Object value, IEdmPrimitiveTypeReference primitiveTypeReference, ODataMessageReaderSettings messageReaderSettings, Boolean validateNullValue, String propertyName, ODataPayloadValueConverter converter)\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightPropertyAndValueDeserializer.ReadPrimitiveValue(Boolean insideJsonObjectValue, IEdmPrimitiveTypeReference expectedValueTypeReference, Boolean validateNullValue, String propertyName)\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightPropertyAndValueDeserializer.ReadNonEntityValueImplementation(String payloadTypeName, IEdmTypeReference expectedTypeReference, PropertyAndAnnotationCollector propertyAndAnnotationCollector, CollectionWithoutExpectedTypeValidator collectionValidator, Boolean validateNullValue, Boolean isTopLevelPropertyValue, Boolean insideResourceValue, String propertyName, Nullable`1 isDynamicProperty)\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightResourceDeserializer.ReadEntryDataProperty(IODataJsonLightReaderResourceState resourceState, IEdmProperty edmProperty, String propertyTypeName)\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightResourceDeserializer.ReadPropertyWithValue(IODataJsonLightReaderResourceState resourceState, String propertyName, Boolean isDeltaResourceSet)\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightResourceDeserializer.<>c__DisplayClass9_0.<ReadResourceContent>b__0(PropertyParsingResult propertyParsingResult, String propertyName)\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightDeserializer.ProcessProperty(PropertyAndAnnotationCollector propertyAndAnnotationCollector, Func`2 readPropertyAnnotationValue, Action`2 handleProperty)\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightResourceDeserializer.ReadResourceContent(IODataJsonLightReaderResourceState resourceState)\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightReader.StartReadingResource()\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightReader.ReadResourceSetItemStart(PropertyAndAnnotationCollector propertyAndAnnotationCollector, SelectedPropertiesNode selectedProperties)\r\n' +
  '   at Microsoft.OData.JsonLight.ODataJsonLightReader.ReadAtStartImplementationSynchronously(PropertyAndAnnotationCollector propertyAndAnnotationCollector)\r\n' +
  '   at Microsoft.OData.ODataReaderCore.ReadImplementation()\r\n' +
  '   at Microsoft.OData.ODataReaderCore.InterceptException[T](Func`1 action)\r\n' +
  '   at Microsoft.AspNet.OData.Formatter.Deserialization.ODataReaderExtensions.ReadResourceOrResourceSet(ODataReader reader)\r\n' +
  '   at Microsoft.Crm.Extensibility.CrmODataEntityDeserializer.Read(ODataMessageReader messageReader, Type type, ODataDeserializerContext readContext)\r\n' +
  '   at Microsoft.AspNet.OData.Formatter.ODataInputFormatterHelper.ReadFromStream(Type type, Object defaultValue, IEdmModel model, ODataVersion version, Uri baseAddress, IWebApiRequestMessage internalRequest, Func`1 getODataRequestMessage, Func`2 getEdmTypeDeserializer, Func`2 getODataPayloadDeserializer, Func`1 getODataDeserializerContext, Action`1 registerForDisposeAction, Action`1 logErrorAction).';
const INT32_PAYLOAD_FAULT =
  /Cannot convert the literal '[^']*' to the expected type 'Edm\.Int32'\. ---> Microsoft\.OData\.ODataException: Cannot convert a value of type 'Edm\.\w+' to the expected target type 'Edm\.Int32'\.$/;
const rankPayloadTail = (value) => {
  if (Number.isNaN(Number(value))) return '';
  const valueType = typeof value === 'number' ? 'Edm.Decimal' : 'Edm.String';
  return ` ---> Microsoft.OData.ODataException: Cannot convert a value of type '${valueType}' to the expected target type 'Edm.Int32'.${RANK_PAYLOAD_FRAMES}`;
};
// The SQL error native appends to the duplicate key sentence (native-trial and native-trial-r2 n3-package, byte-identical).
// The per-request connection ids and the routing destination (an environment value) are composed by duplicateKeyTail.
const SQL_INSERT_FRAMES =
  '\r\n' +
  'The statement has been terminated.\r\n' +
  '   at Microsoft.Crm.CrmDbConnection.HandleExecutionException(Exception exception, String commandText, IDbConnection connection, IDbCommand command, IDbTransaction transaction, Boolean isOpen, Int32 commandTimeout, IConnectionRetryPolicy localRetryPolicy, Int32& retryCount)\r\n' +
  '   at Microsoft.Crm.CrmDbConnection.InternalExecuteWithRetry[TResult,TArg](Func`2 executeMethod, IDbCommand command, TArg arg, IConnectionRetryPolicy retryPolicy)\r\n' +
  '   at Microsoft.Crm.CrmDbConnection.InternalExecuteWithRetry[TResult](Func`1 executeMethod, IDbCommand command, IConnectionRetryPolicy retryPolicy)\r\n' +
  '   at Microsoft.Crm.CrmDbConnection.<>c__238`1.<InternalExecuteNonQuery>b__238_0(ValueTuple`8 args)\r\n' +
  '   at Microsoft.Xrm.Telemetry.XrmTelemetryExtensions.Execute[T,TArg](ILogger logger, XrmTelemetryActivityType activityType, Func`2 func, TArg arg)\r\n' +
  '   at Microsoft.Crm.CrmDbConnection.InternalExecuteNonQuery[TArg](IDbCommand command, Action`1 actionForLoggingAdditionalCustomDimensions, TArg arg, ICrmTransaction crmTransaction, IConnectionRetryPolicy retryPolicy, Int32 sourceLineNumber, String memberName, String sourceFilePath)\r\n' +
  '   at Microsoft.Crm.CrmDbConnection.ExecuteNonQueryInTransactionAbstract(IDbCommand command, ICrmTransaction crmTransaction, Int32 sourceLineNumber, String memberName, String sourceFilePath)\r\n' +
  '   at Microsoft.Crm.Platform.Server.DataEngine.SqlDataAccessManager.ExecuteNonQuery(IDbCommand command, ISqlExecutionContext context, Int32 sourceLineNumber, String memberName, String sourceFilePath)\r\n' +
  '   at Microsoft.Crm.BusinessEntities.BusinessProcessObject.ExecuteNonQueryAbstract(IDbCommand command, ISqlExecutionContext context)\r\n' +
  '   at Microsoft.Crm.BusinessEntities.BusinessProcessObject.ExecuteNonQueryAbstract(IDbCommand command, ExecutionContext context)\r\n' +
  '   at Microsoft.Crm.Platform.SolutionAwareComponents.CreateInstanceActionBase.ExecuteCreate(IDbCommand command, ExecutionContext context)\r\n';
const duplicateKeyTail = (store) =>
  `${SQL_INSERT_FRAMES}ClientConnectionId:${store.ids.uuid()}\r\nError Number:2627,State:1,Class:14\r\nClientConnectionId before routing:${store.ids.uuid()}\r\nRouting Destination:localhost,1433`;

// A plug-in package (dependent assemblies, Microsoft Learn): the content is a NuGet package; each lib/ assembly that declares
// an IPlugin type is registered as a pluginassembly row of the package (packageid, no strong name needed) with a plugintype row
// per plug-in type (workflow activities are not supported in packages). Registration inspects the bytes; a registered step
// runs them (plugin-uploaded.mjs, with the package's other lib/ assemblies as dependencies). Native (N3 package trial)
// accepts a PATCH of the name or version, contrary to Microsoft Learn; registers package-owned assemblies with source type 4
// (file store), sandbox isolation and the literal public key token 'null' when unsigned; refuses a second package whose
// assembly duplicates a registered one (0x80040265, the database unique key); and drops plug-in types the new content no
// longer declares. An update that drops an assembly or type that steps use is refused (Learn; 0x8004418b, the documented
// "required types / content cannot be updated" error, is a guess).
function validatePackage({ store, data, existing, operation }) {
  const val = (column) => valueOf(data, existing, column);
  const content = typeof data.content === 'string' && data.content !== '' ? data.content : null;
  const facts = content ? inspectPackageContent(content) : null;
  const plugins = facts?.assemblies.filter((assembly) => assembly.types.some((type) => type.isPlugin)) ?? [];
  if (content && !plugins.length) throw packageContentError();
  if (plugins.some((assembly) => !assembly.statesTargetFramework)) throw targetFrameworkError();
  setPackageCreateIdentity(operation, facts, data, val);
  validatePackageNameAndVersion(val);
  // Native (N3 package trial) reads package_name as the uniquename plus '.nupkg' on create, and a renaming PATCH sets both
  // name and uniquename. The default copying name into a missing uniquename is unproven (NATIVE package-edge-cases); no
  // update derives package_name, native was not observed changing it.
  setPackageUniqueName(data, existing, operation, val);
  if (!facts) return;
  const packageId = String(existing?.pluginpackageid ?? (data.pluginpackageid ??= store.ids.uuid())).toLowerCase();
  const org = organizationOf(store);
  removeDroppedPackageRows(store, packageId, plugins);
  for (const assembly of plugins) upsertPackageAssembly(store, packageId, org, assembly);
}

function setPackageCreateIdentity(operation, facts, data, val) {
  if (operation !== 'create' || !facts) return;
  if (val('name') == null || val('name') === '') data.name = facts.id;
  if (val('version') == null || val('version') === '') data.version = facts.version;
}

function validatePackageNameAndVersion(val) {
  for (const column of ['name', 'version']) if (val(column) == null || val(column) === '') throw required(column);
}

function setPackageUniqueName(data, existing, operation, val) {
  if (operation === 'create') {
    if (data.uniquename == null || data.uniquename === '') data.uniquename = val('name');
    data.package_name = `${data.uniquename}.nupkg`;
  } else if (
    operation === 'update' &&
    data.name !== undefined &&
    data.name !== existing?.name &&
    data.uniquename === undefined
  ) {
    data.uniquename = data.name;
  }
}

function inspectPackageContent(content) {
  try {
    return inspectPackage(Buffer.from(content, 'base64'));
  } catch (error) {
    if (!(error instanceof InvalidAssembly)) throw error;
    return null;
  }
}

function packageContentError() {
  return fail(
    'Plug-in assembly does not contain the required types or assembly content cannot be updated.',
    '0x8004418b',
  );
}

// Recorded on an upload (2026-12-23 and 2026-12-24, two runs of eight packages); .NETFramework,Version=v4.6.2 is
// accepted. What another framework answers is not recorded, so only a missing attribute is refused.
function targetFrameworkError() {
  return fail(
    'This plugin assembly targets version is null that is not supported. Rebuild this assembly using .NET Framework version 4.8 and try again.',
    '0x80040265',
  );
}

function packagePluginTypes(assembly) {
  return assembly.types.filter((type) => type.isPlugin).map((type) => type.fullName);
}

function removeDroppedPackageRows(store, packageId, plugins) {
  const next = new Map(plugins.map((assembly) => [assembly.name.toLowerCase(), assembly]));
  const dropped = new Set();
  for (const assembly of assembliesOfPackage(store, packageId)) {
    const kept = next.get(String(assembly.name).toLowerCase());
    if (!kept) dropped.add(assembly);
    for (const type of typesOfAssembly(store, assembly.pluginassemblyid))
      if (!kept || !packagePluginTypes(kept).includes(type.typename)) {
        if (stepsOfType(store, type.plugintypeid).length) throw packageContentError();
        dropped.add(type);
      }
  }
  removePackageRows(store, packageId, (row) => dropped.has(row));
}

function upsertPackageAssembly(store, packageId, org, assembly) {
  const current = assembliesOfPackage(store, packageId).find(
    (row) => String(row.name).toLowerCase() === assembly.name.toLowerCase(),
  );
  const assemblyId = String(current?.pluginassemblyid ?? store.ids.uuid()).toLowerCase();
  const identity = {
    version: assembly.version,
    culture: assembly.culture,
    publickeytoken: assembly.publicKeyToken ?? 'null',
  };
  assertPackageAssemblyUnique(store, assembly, assemblyId, identity);
  upsert(store, 'pluginassembly', 'pluginassemblyid', [
    {
      ...current,
      pluginassemblyid: assemblyId,
      name: assembly.name,
      ...identity,
      major: assembly.major,
      minor: assembly.minor,
      isolationmode: 2,
      sourcetype: 4,
      content: assembly.bytes.toString('base64'),
      packageid: packageId,
      organizationid: org,
    },
  ]);
  const types = typesOfAssembly(store, assemblyId);
  upsert(
    store,
    'plugintype',
    'plugintypeid',
    packagePluginTypes(assembly).map((typename) =>
      packageTypeRow(types, typename, assembly, assemblyId, org, identity, store),
    ),
  );
}

function assertPackageAssemblyUnique(store, assembly, assemblyId, identity) {
  const duplicate = store
    .tableRows('pluginassembly')
    .some(
      (row) =>
        !same(row.pluginassemblyid, assemblyId) &&
        assemblyKey(row) ===
          assemblyKey({ name: assembly.name, ...identity, major: assembly.major, minor: assembly.minor }),
    );
  if (duplicate)
    throw fail(
      `Cannot insert duplicate key exception when executing non-query: System.Data.SqlClient.SqlCommand Exception: System.Data.SqlClient.SqlException (0x80131904): Violation of UNIQUE KEY constraint 'UQ_PluginAssemblyBase_AssemblyMetadata'. Cannot insert duplicate key in object 'dbo.PluginAssemblyBase'. The duplicate key value is (${assembly.name}, ${assembly.major}, ${assembly.minor}, ${assembly.culture}, ${identity.publickeytoken}, fd140aae-4df4-11dd-bd17-0019b9312238, 0, Jan  1 1900 12:00AM).${duplicateKeyTail(store)}`,
      '0x80040265',
    );
}

function packageTypeRow(types, typename, assembly, assemblyId, org, identity, store) {
  const type = types.find((row) => row.typename === typename);
  return {
    ...type,
    plugintypeexportkey: packageTypeExportKey({ name: assembly.name, ...identity }, typename),
    plugintypeid: String(type?.plugintypeid ?? store.ids.uuid()).toLowerCase(),
    typename,
    name: type?.name ?? typename,
    friendlyname: type?.friendlyname ?? typename,
    pluginassemblyid: assemblyId,
    assemblyname: assembly.name,
    ...identity,
    isworkflowactivity: false,
    organizationid: org,
  };
}

/**
 * The export key of a type in a plug-in package. Recorded on 2026-12-23 in three uploads: 64 upper-case hexadecimal digits, one
 * per type, the same after the package is deleted and its file uploaded again under another package id, and another one for a
 * type of the same name in another package. How Dataverse computes it is not known, so the value here is Mirage's own.
 */
const packageTypeExportKey = (assembly, typename) =>
  createHash('sha256')
    .update(JSON.stringify([assembly.name, assembly.culture ?? 'neutral', assembly.publickeytoken ?? 'null', typename]))
    .digest('hex')
    .toUpperCase();
// A plug-in type of a plain assembly has its own id as its export key.
const typeExportKey = ({ plugintypeid, typename }, assembly) =>
  assembly?.packageid == null ? String(plugintypeid).toLowerCase() : packageTypeExportKey(assembly, typename);

// A key sent on create or by an update changes nothing.
function keepTypeExportKey(store, data, existing, assembly) {
  delete data.plugintypeexportkey;
  if (existing?.plugintypeexportkey != null) return;
  const plugintypeid = existing?.plugintypeid ?? (data.plugintypeid ??= store.ids.uuid());
  const typename = valueOf(data, existing, 'typename');
  data.plugintypeexportkey = typeExportKey({ plugintypeid, typename }, assembly);
}

function validateType({ store, data, existing }) {
  const typename = valueOf(data, existing, 'typename');
  if (!typename) throw required('typename');
  const assemblyId = ref(data, existing, 'pluginassemblyid');
  if (
    assemblyId &&
    store
      .tableRows('plugintype')
      .some(
        (row) =>
          !same(row.plugintypeid, existing?.plugintypeid) &&
          same(row.pluginassemblyid, assemblyId) &&
          row.typename === typename,
      )
  )
    throw fail(
      'Multiple plug-in types from the same assembly and with the same typename are not allowed.',
      '0x8004417C',
    );
  const friendlyName = valueOf(data, existing, 'friendlyname');
  if (
    typeof friendlyName === 'string' &&
    friendlyName &&
    store
      .tableRows('plugintype')
      .some(
        (row) =>
          !same(row.plugintypeid, existing?.plugintypeid) &&
          String(row.friendlyname ?? '').toLowerCase() === friendlyName.toLowerCase(),
      )
  )
    throw new DataError('A record with matching key values already exists.', 412, 'DuplicateRecord', {
      innerCode: '0x80040237',
    });
  // The read-only columns come from the assembly (isworkflowactivity needs the content).
  const assembly = rowById(store, 'pluginassembly', 'pluginassemblyid', assemblyId);
  keepTypeExportKey(store, data, existing, assembly);
  if (assembly)
    Object.assign(data, {
      assemblyname: assembly.name,
      version: assembly.version,
      culture: assembly.culture,
      publickeytoken: assembly.publickeytoken,
    });
  // With content, the type must be one of the assembly's plug-in or workflow activity types (native registration round 2:
  // a type that does not implement IPlugin is "not found" among them), and isworkflowactivity comes from it. A package-owned
  // assembly takes any typename (native trial n3-package: 204); the next package content update drops a type its content
  // does not declare (validatePackage).
  if (assembly?.packageid != null) data.isworkflowactivity = false;
  else if (assembly && typeof assembly.content === 'string' && assembly.content !== '') {
    const types = assemblyContent(assembly.content).types.filter((type) => type.isPlugin || type.isWorkflowActivity);
    const type = types.find((candidate) => candidate.fullName === typename);
    if (!type)
      throw fail(
        `PluginType [${typename}] not found in PluginAssembly [${assembly.name}, Version=${assembly.version}, Culture=${assembly.culture ?? 'neutral'}, PublicKeyToken=${assembly.publickeytoken ?? 'null'}] which has a total of [${types.length}] plugin/workflow activity types.`,
        '0x8004418b',
      );
    data.isworkflowactivity = type.isWorkflowActivity;
  }
}

function validateImage({ store, data, existing }) {
  const val = (column) => valueOf(data, existing, column);
  const stepId = ref(data, existing, 'sdkmessageprocessingstepid');
  if (!stepId) throw required('sdkmessageprocessingstepid');
  for (const column of ['imagetype', 'messagepropertyname', 'entityalias'])
    if (val(column) == null || val(column) === '') throw required(column);
  const step = rowById(store, 'sdkmessageprocessingstep', 'sdkmessageprocessingstepid', stepId);
  if (!step) throw notFound('sdkmessageprocessingstep', stepId);
  const name = rowById(store, 'sdkmessage', 'sdkmessageid', step.sdkmessageid)?.name ?? '';
  const properties = own(IMAGE_PROPERTIES, name);
  if (!properties) throw fail(`Message '${name}' does not support image registration.`, '0x80044189');
  const type = Number(val('imagetype')),
    property = String(val('messagepropertyname'));
  const post = type === 1 || type === 2,
    pre = type === 0 || type === 2;
  // Native checks the image type before the property: a Create pre-image on Target is refused for its type.
  if ((['Create', 'CreateMultiple'].includes(name) && pre) || (name === 'Delete' && post))
    throw fail(`Message ${name} does not support this image type.`, '0x8004416d');
  if (!properties.includes(property))
    throw fail(`Message property name '${property}' is not valid on message ${name}.`, '0x8004416b');
  if (post && [10, 20].includes(Number(step.stage)))
    throw fail('PreEvent step registration does not support Post Image.', '0x8004416e');
  validateImageAttributes(store, data, existing, step, val);
}

function validateImageAttributes(store, data, existing, step, val) {
  // The selected attributes must be columns of the step's table (native registration round 2).
  const table = rowById(
    store,
    'sdkmessagefilter',
    'sdkmessagefilterid',
    step.sdkmessagefilterid,
  )?.primaryobjecttypecode;
  if (!table || table === 'none') return;
  const columns = columnsOf(store, table);
  const unknown = String(val('attributes') ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .find((attribute) => attribute && !columns.has(attribute));
  if (!unknown) return;
  const imageId = String(
    existing?.sdkmessageprocessingstepimageid ?? (data.sdkmessageprocessingstepimageid ??= store.ids.uuid()),
  ).toLowerCase();
  throw fail(
    `The step image '${val('entityalias')}' (id '${imageId}') references attribute '${unknown}', which does not exist on entity '${table}'. This step image is entity-specific, so a required solution dependency is likely missing or incomplete. Verify that all dependent solutions are installed and that the attribute exists on the entity.`,
    '0x80081119',
  );
}

function validateStep({ store, principals, c, data, existing, operation }) {
  const val = (column) => valueOf(data, existing, column);
  const core = validateStepCore({ store, data, existing, operation, val });
  const { messageRefId, filterRefId, stepId, handler, staged, stage, mode } = core;
  const message = rowById(store, 'sdkmessage', 'sdkmessageid', messageRefId);
  if (!message) throw notFound('sdkmessage', messageRefId);
  const messageName = message.name;
  validateStepMessage(store, messageName, stage, mode, staged, val, stepId);
  // A filtered step needs an existing filter that allows custom steps (an unknown filter is 404); native does not check
  // that the filter belongs to the step's message (a Merge step on an Update filter is accepted). A step with no filter is
  // accepted on any existing message except those whose 'none' filter refuses unfiltered steps (NONE_FILTERS).
  validateStepFilter(store, filterRefId, message, messageName, stepId, val);
  validateStepSecurity({ store, principals, c, data, existing, handler, val });
}

function validateStepCore({ store, data, existing, operation, val }) {
  // A managed level-zero (Microsoft registered) step is read-only (documented 0x8004419a); a local reading of the row's
  // flags, not publisher or ownership evidence. The step of a managed source stays open for changes, as its other rows do.
  const isLevelZero = existing?.ismanaged === true && Number(existing.customizationlevel) === 0;
  if (operation === 'update' && isLevelZero && !isFromSource(existing))
    throw fail('A Microsoft registered SDK message processing step cannot be modified.', '0x8004419a');
  const messageRefId = ref(data, existing, 'sdkmessageid');
  const filterRefId = ref(data, existing, 'sdkmessagefilterid');
  // Native error texts name the step; a create without a supplied id gets the id its row would take.
  const stepId = () =>
    String(
      existing?.sdkmessageprocessingstepid ?? (data.sdkmessageprocessingstepid ??= store.ids.uuid()),
    ).toLowerCase();
  const handler = handlerOf(data, existing);
  // plugintypeid holds the plug-in type the event handler names, as the solution import writes it.
  const named = handlerOf(data, null);
  if (named.id != null && data.plugintypeid == null && data['plugintypeid@odata.bind'] === undefined)
    data.plugintypeid = rowById(store, 'plugintype', 'plugintypeid', named.id)?.plugintypeid ?? null;
  if (operation === 'create' && data.rank === undefined) data.rank = 1; // the Plug-in Registration Tool sends rank; the default is 1
  // Native accepts a step without a stage (registration round 2); when such a step runs is not captured.
  for (const [column, present] of [
    ['sdkmessageid', messageRefId],
    ['plugintypeid', handler.id],
  ])
    if (present == null || present === '') throw missing(column);
  const staged = val('stage') != null && val('stage') !== '';
  const stage = Number(val('stage')),
    mode = Number(val('mode') ?? 0),
    rank = Number(val('rank'));
  // A whole-number column: native's OData payload reader refuses a fractional rank before any rule runs.
  if (!Number.isInteger(rank))
    throw fail(
      `Error identified in Payload provided by the user for Entity :'sdkmessageprocessingsteps', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : Microsoft.OData.ODataException: Cannot convert the literal '${val('rank')}' to the expected type 'Edm.Int32'.${rankPayloadTail(val('rank'))}`,
      '0x80048d19',
    );
  for (const [column, value, accepted] of [
    ['mode', mode, [0, 1]],
    ['supporteddeployment', Number(val('supporteddeployment') ?? 0), [0, 1, 2]],
  ])
    if (!accepted.includes(value))
      throw fail(
        `A validation error occurred. The value ${value} of '${column}' on record of type 'sdkmessageprocessingstep' is outside the valid range. Accepted Values: ${accepted.join(',')}`,
        '0x8004431a',
      );
  return { messageRefId, filterRefId, stepId, handler, staged, stage, mode };
}

function validateStepSecurity({ store, principals, c, data, existing, handler, val }) {
  if (ref(data, existing, 'sdkmessageprocessingstepsecureconfigid') && Number(val('supporteddeployment') ?? 0) !== 0)
    throw fail(
      'Only SdkMessageProcessingStep with ServerOnly supported deployment can have secure configuration.',
      '0x80044185',
    );
  const impersonates =
    ['impersonatinguserid', 'impersonatinguserid@odata.bind'].some((key) => key in data) &&
    ref(data, existing, 'impersonatinguserid');
  if (impersonates && c.user) {
    const allowed = principals.holdsRole(c.user, ...ADMIN_ROLES) || principals.privileges(c.user).has(IMPERSONATE);
    if (!allowed) throw principals.deniedError(c.user, IMPERSONATE, 'sdkmessageprocessingstep');
  }
  // A web hook step takes no configuration (documented); the text and code are guesses.
  validateStepWebhookConfig(store, handler, val);
}

function validateStepWebhookConfig(store, handler, val) {
  if (handler.table !== 'serviceendpoint' && !rowById(store, 'serviceendpoint', 'serviceendpointid', handler.id))
    return;
  if (val('configuration')) throw fail('A web hook step cannot have a configuration.', '0x80040203');
}

function validateStepMessage(store, messageName, stage, mode, staged, val, stepId) {
  const customApi = customMessageRows(store).find((row) => row.uniquename === messageName);
  if (customApi) {
    const policy = Number(customApi.allowedcustomprocessingsteptype ?? 0);
    if (policy === 0) throw fail('Custom Sdkmessageprocessingsteps are not allowed for this message.', '0x80090307');
    if (policy === 1 && mode !== 1)
      throw fail('Synchronous mode Sdkmessageprocessingsteps are not allowed on this message.', '0x80090306');
  }
  if (EXTERNAL_MESSAGES.includes(messageName) && (stage !== 40 || mode !== 1)) {
    throw fail('External virtual table events support only asynchronous PostOperation steps.', '0x80090303');
  }
  // Native accepts any whole rank, a negative one included.
  if (staged && ![10, 20, 40].includes(stage)) throw fail(STAGE_TEXT, '0x80044184');
  if (mode === 1 && stage !== 40)
    throw fail(
      `Asynchronous steps are only supported in AfterMainOperationInsideTransaction stages and AfterMainOperationOutsideTransaction stage. SdkMessageProcessingStep name '${val('name') ?? ''}', id '${stepId()}'.`,
      '0x80040203',
    );
}

function validateStepFilter(store, filterRefId, message, messageName, stepId, val) {
  const filter = rowById(store, 'sdkmessagefilter', 'sdkmessagefilterid', filterRefId);
  if (filterRefId && !filter) throw notFound('sdkmessagefilter', filterRefId);
  if (filter && filter.iscustomprocessingstepallowed !== true)
    throw fail(
      `Custom SdkMessageProcessingStep is not allowed on the specified message and entity. SdkMessageProcessingStepId: '${stepId()}', SdkMessageFilterId: '${filterRefId}'.`,
      '0x80044187',
    );
  if (!filter && own(NONE_FILTERS, messageName)?.[2] === false)
    throw fail(
      `Custom SdkMessageProcessingStep with Id: '${stepId()}' is not allowed on the message with SdkMessageId: '${String(message.sdkmessageid).toLowerCase()}'.`,
      '0x80044187',
    );
  validateStepAvailability(store, filter, message, messageName, val);
  validateStepFilterAttributes(store, filter, stepId, val);
  return filter;
}

function validateStepAvailability(store, filter, message, messageName, val) {
  // The supported deployment must agree with the availability of the step's filter (else its message): server-only (0)
  // takes deployment 0, client-only (1) deployment 1, both (2) any. A Solution's recorded availability wins. Checked before
  // the secure-configuration rule (native registration round 2 answers this error with secure configuration supplied).
  const sourced = store.state.dataverse?.pluginSourceAvailability?.[String(messageName).toLowerCase()];
  const availability = new Set([
    sourced?.filters?.[filter?.primaryobjecttypecode ?? 'none'] ?? (filter ? filter.availability : undefined),
    sourced?.message ?? (filter ? undefined : message.availability),
  ]);
  const deployment = Number(val('supporteddeployment') ?? 0);
  if ((deployment !== 0 && availability.has(0)) || (deployment !== 1 && availability.has(1)))
    throw fail('Supported deployment does not agree with message availability', '0x80040203');
}

function validateStepFilterAttributes(store, filter, stepId, val) {
  // The attributes must be columns of the filter's table (a missing dependency natively); any message is accepted. A padded
  // token is refused by its raw text (native: 'Id= PQWP_Integer ' answers 0x8004f036), so the tokens are not trimmed.
  const table = filter?.primaryobjecttypecode;
  if (!table || table === 'none') return;
  const columns = columnsOf(store, table);
  for (const attribute of String(val('filteringattributes') ?? '')
    .split(',')
    .filter((item) => item !== ''))
    if (!columns.has(attribute.toLowerCase()) || attribute !== attribute.trim())
      throw fail(
        `The dependent component Attribute (Id=${attribute}) does not exist.  Failure trying to associate it with SdkMessageProcessingStep (Id=${stepId()}) as a dependency. Missing dependency lookup type = AttributeNameLookup.`,
        '0x8004f036',
      );
}

// A web hook (contract 8) needs its endpoint URL and one of its three authentication types: WebhookKey (4),
// HttpHeader (5) or HttpQueryString (6). The codes and texts of these two errors are guesses.
const WEBHOOK_AUTH = new Set([4, 5, 6]);
function validateEndpoint({ data, existing }) {
  const val = (column) => valueOf(data, existing, column);
  if (Number(val('contract')) !== 8) return;
  if (val('url') == null || val('url') === '') throw required('url');
  if (val('authtype') == null) throw required('authtype');
  if (!WEBHOOK_AUTH.has(Number(val('authtype'))))
    throw fail(
      'The authentication type of a web hook must be WebhookKey, HttpHeader or HttpQueryString.',
      '0x80040203',
    );
}

const VALIDATORS = {
  pluginpackage: validatePackage,
  pluginassembly: validateAssembly,
  plugintype: validateType,
  sdkmessageprocessingstep: validateStep,
  sdkmessageprocessingstepimage: validateImage,
  serviceendpoint: validateEndpoint,
};

function registrationWrite(api) {
  const { store, principals } = api;
  return (c, mapping, { operation, data = {}, existing = null }) => {
    const logical = mapping.logicalName;
    if (operation !== 'create' && operation !== 'update' && operation !== 'delete') return;
    if (READ_ONLY.has(logical))
      throw fail(
        `The '${VERB[operation]}' method does not support entities of type '${logical}'. MessageProcessorCache returned MessageProcessor.Empty. `,
        '0x80040800',
      );
    if (operation === 'delete') return guardDelete(store, logical, existing);
    own(VALIDATORS, logical)?.({ store, principals, c, data, existing, operation });
  };
}

// A message a plug-in step is registered on stays, whatever the API it was named for: the step depends on it. A renamed API
// leaves its old name's message this way; deleting an API with a step on its message is refused (refuseApiWithStep).
function steppedMessageIds(store) {
  return new Set(
    store.tableRows('sdkmessageprocessingstep').map((step) => String(idOfValue(step.sdkmessageid)).toLowerCase()),
  );
}

// The API names remembered for the next sync: the current APIs, and the old names of renamed APIs whose message a step still
// uses. A kept name stays remembered until no step uses it; the sync that removes it runs on a custom API write or on the
// deletion of a step.
function rememberedApiNames(store) {
  const stepped = steppedMessageIds(store);
  const kept = (store.state.dataverse?.customApiMessages ?? []).filter(
    (name) => name && stepped.has(String(messageId(name)).toLowerCase()),
  );
  return [...new Set([...customMessageRows(store).map((api) => api.uniquename), ...kept])];
}

// A custom API is a message: creating one (Web API, SOAP, the Plug-in Registration Tool) gives it its sdkmessage row and
// its filter, so steps can be registered on it; renaming, rebinding or deleting it replaces or removes them. The rows of the
// API's previous and current names are dropped, then the catalogue is reseeded (insert-or-replace by id). The names in
// released are APIs whose rows were removed without the record pipeline; they count as previous names.
function syncCustomApiMessages(api, released = []) {
  const { store } = api;
  const current = new Set(
    customMessageRows(store)
      .map((row) => row.uniquename)
      .filter(Boolean),
  );
  const previous = [...(store.state.dataverse?.customApiMessages ?? []), ...released].filter(Boolean);
  const registered = new Set(api.registry?.names?.() ?? []);
  const stepped = steppedMessageIds(store);
  const gone = new Set(
    previous
      .filter((name) => !current.has(name) && !platformMessage(name) && !registered.has(name))
      .map(messageId)
      .filter((id) => !stepped.has(String(id).toLowerCase())),
  );
  const touched = new Set(
    [...previous, ...current].map(messageId).filter((id) => !stepped.has(String(id).toLowerCase())),
  );
  for (const [logical, idColumn, drop] of [
    ['sdkmessagefilter', 'sdkmessageid', touched],
    ['sdkmessage', 'sdkmessageid', gone],
  ]) {
    const table = store.state.tables[logical] ?? [];
    for (let i = table.length - 1; i >= 0; i--)
      if (drop.has(String(idOfValue(table[i][idColumn])).toLowerCase())) store.removeRow(logical, table, i);
  }
  seed(api);
}

// A kept name that no step uses any more: the deletion of its last step leaves one behind, and the sync removes its message.
function hasUnsteppedKeptName(store) {
  const kept = store.state.dataverse?.customApiMessages ?? [];
  if (kept.length === 0) return false;
  const current = new Set(customMessageRows(store).map((api) => api.uniquename));
  const stepped = steppedMessageIds(store);
  return kept.some((name) => name && !current.has(name) && !stepped.has(String(messageId(name)).toLowerCase()));
}

// A step's deletion can leave a kept name without a step. Inside a transaction the check and the sync wait for the commit, so
// a rolled-back delete keeps its step and its message.
function syncAfterStepDelete(api) {
  const syncIfUnstepped = () => {
    if (hasUnsteppedKeptName(api.store)) syncCustomApiMessages(api);
  };
  if (api.store.inTransaction()) api.store.onCommit(syncIfUnstepped);
  else syncIfUnstepped();
}

// The messages and filters of custom APIs removed without the record pipeline (a solution uninstall). The same sync as a
// record write runs, with the removed names as previous names; a message a step still uses stays.
export function releaseCustomApiMessages(api, names) {
  syncCustomApiMessages(api, names);
}

/**
 * An activated custom process action is a message like a custom API: after workflow rows were seeded or written, its message
 * and filter are added, or removed when no step uses them. The rows are synced only when the set of actions changed.
 */
export function syncProcessActionMessages(api) {
  const remembered = new Set(api.store.state.dataverse?.customApiMessages ?? []);
  if (processActionRows(api.store).some((row) => !remembered.has(row.uniquename)) || hasUnsteppedKeptName(api.store))
    syncCustomApiMessages(api);
}

/** Writes the messages of the operations that an extension registered after the messages were seeded. */
export function seedLaterMessages(api) {
  const { store } = api,
    lower = (name) => String(name ?? '').toLowerCase(),
    listed = new Set((store.state.tables.sdkmessage ?? []).map((row) => lower(row.name))),
    names = (api.registry?.names?.() ?? []).map(requestMessage).filter((name) => !listed.has(lower(name)));
  if (!listed.size || !names.length) return;
  const availability = store.state.dataverse?.pluginSourceAvailability ?? {},
    rows = messageRows(store, organizationOf(store), names, availability).filter((row) => names.includes(row.name));
  upsert(store, 'sdkmessage', 'sdkmessageid', rows, { fresh: true });
}

// Registered by dataverse-extensions.mjs. Seeds the messages and filters; the hooks validate the seven registration tables.
export function install(api) {
  api.recordHooks.add('beforeWrite', registrationWrite(api));
  // The Web API payload reader refuses a fractional whole number of a step before registrationWrite sees it; native answers
  // that refusal with the stack of RANK_PAYLOAD_FRAMES.
  api.recordHooks.add('payloadFault', (_c, mapping, error) => {
    if (mapping.logicalName === 'sdkmessageprocessingstep' && INT32_PAYLOAD_FAULT.test(error.message))
      error.message += RANK_PAYLOAD_FRAMES;
  });
  api.recordHooks.add('afterWrite', (_c, mapping, info) => {
    if (mapping.logicalName === 'customapi') syncCustomApiMessages(api);
    else if (mapping.logicalName === 'sdkmessageprocessingstep' && info?.operation === 'delete')
      syncAfterStepDelete(api);
  });
  api.registry?.register?.(triggerServiceEndpointCheck(api));
  api.registry?.register?.({
    name: 'GetPluginCertificateInfo',
    kind: 'function',
    binding: 'unbound',
    signature: {
      params: [
        ['ComponentName', 'Edm.String'],
        ['ComponentId', 'Edm.Guid'],
      ],
      response: [
        ['SubjectDN', 'Edm.String'],
        ['CertificateHash', 'Edm.String'],
        ['IssuerDN', 'Edm.String'],
        ['IsSelfSigned', 'Edm.Boolean'],
        ['CertificateSegment', 'Edm.String'],
        ['EncodedSubject', 'Edm.String'],
        ['EncodedIssuer', 'Edm.String'],
        ['CertificateSegmentV2', 'Edm.String'],
      ],
    },
    handle(c) {
      // Platform CSDL defines the response. An unsigned component has no signing certificate; strong-name keys are unrelated.
      // Native DN formatting, segment representation and errors are guesses. Inspection never executes the image or
      // asserts certificate/image trust; it identifies the CMS signer by issuer+serial, not the first certificate in its chain.
      const logical = String(c.params?.ComponentName ?? '').toLowerCase();
      if (!['pluginassembly', 'pluginpackage'].includes(logical))
        throw fail('ComponentName must be pluginassembly or pluginpackage.', '0x80040203');
      const mapping = api.store.resolveMapping(logical);
      const row = rowById(api.store, logical, mapping.idColumn, c.params?.ComponentId);
      if (!row) throw notFound(logical, c.params?.ComponentId);
      api.principals.authorize({ user: c.user, entity: logical, operation: 'read', row, mapping });
      const bytes = typeof row.content === 'string' ? Buffer.from(row.content, 'base64') : null;
      let certificate = null;
      try {
        if (bytes?.length) certificate = inspectSigningCertificate(bytes, { package: logical === 'pluginpackage' });
      } catch (error) {
        if (!(error instanceof InvalidAssembly)) throw error;
        throw fail(error.message, '0x80040203');
      }
      return {
        status: 200,
        body: {
          '@odata.context': contextUrl(c.origin, c.version, 'Microsoft.Dynamics.CRM.GetPluginCertificateInfoResponse'),
          SubjectDN: certificate?.subject ?? null,
          CertificateHash: certificate?.hash ?? null,
          IssuerDN: certificate?.issuer ?? null,
          IsSelfSigned: certificate?.selfSigned ?? null,
          CertificateSegment: certificate?.certificate ?? null,
          EncodedSubject: certificate?.encodedSubject ?? null,
          EncodedIssuer: certificate?.encodedIssuer ?? null,
          CertificateSegmentV2: certificate?.certificate ?? null,
        },
      };
    },
  });
  return api.store.transact(() => seed(api));
}

// TriggerServiceEndpointCheck: probes a web hook endpoint. Only a contract 8 (webhook) endpoint that isWebhookUrl accepts is
// contacted (the guard is shared with the webhook delivery in dataverse-webhooks.mjs); the probe is a POST answered with any 2xx.
// Queue (2, 6), Topic (5) and local Event Hub (7) and Event Grid (9) captures pass when routing succeeds.
// Nothing is sent for those checks. The probe body, headers and error texts are guesses.
const WEBHOOK_CONTRACT = 8;
const triggerServiceEndpointCheck = (api) => ({
  name: 'TriggerServiceEndpointCheck',
  kind: 'action',
  binding: 'entity',
  entity: 'serviceendpoint',
  async handle(ctx) {
    const row = ctx.target?.row;
    if (!row) throw fail('The web service endpoint was not found.', '0x80040217');
    const route = serviceEndpointRoute(api.providers?.messaging, row);
    if (route) {
      if (!route.target)
        throw fail('The service endpoint has no providers.messaging.endpoints mapping in the simulator.', '0x80040203');
      return { status: 204 };
    }
    if (Number(row.contract) !== WEBHOOK_CONTRACT)
      throw fail(skippedEndpointMessage(Number(row.contract)), '0x80040203');
    if (!isWebhookUrl(api.store, row.url))
      throw fail(
        'The endpoint check reaches only loopback URLs and the origins of webhookOrigins in the simulator.',
        '0x80040203',
      );
    const url = new URL(String(row.url));
    // The probe is an http-out span (the endpoint's answer, or the network failure, on it).
    const response = await tracedFetch(api.store.traces, {
      module: 'webhooks',
      operation: 'check',
      url,
      fetch: (target, init) => loopbackFetch(target, { ...init, origins: api.store.webhookOrigins }),
      attributes: { serviceEndpointId: row.serviceendpointid ?? null, contract: WEBHOOK_CONTRACT },
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ms-dynamics-request-name': 'TriggerServiceEndpointCheck' },
        body: JSON.stringify({ MessageName: 'TriggerServiceEndpointCheck' }),
        signal: AbortSignal.timeout(60_000),
      },
    }).catch(() => null);
    if (!response?.ok) throw fail('Endpoint unavailable', '0x80040265');
    return { status: 204 };
  },
});

function reset(api) {
  return api.store.transact(() => seed(api));
}

// Server-side extension that mirrors the Solution's plug-in registrations. Registered after the custom API extension, so the
// custom API messages exist when the rows are written. plugins is solution-metadata's plugins (importSolutionPlugins output).
// plugins may be a getter over the current sources (source-organization-extensions.mjs refresh). sync(api) reseeds inside the
// caller's transaction and removes the Solution rows an earlier seed wrote (state.dataverse.sourceSeeded) whose registration
// is gone from the sources; it returns { table: { added, changed, removed } }.
export function solutionPluginExtension(plugins) {
  const pluginsOf = () => (typeof plugins === 'function' ? plugins() : plugins);
  const sync = (api, { restore = false } = {}) => {
    const { store } = api,
      current = pluginsOf();
    store.state.dataverse ??= {};
    store.state.dataverse.sourceSeeded ??= {};
    const seeded = store.state.dataverse.sourceSeeded;
    const org = registrationOrganization(api);
    const rows = current ? sourcePluginRows(store, current, org, restore) : {};
    const changes = {};
    // Images before steps before types before assemblies, so no removed row is left pointing at a removed parent.
    for (const logical of [
      'sdkmessageprocessingstepimage',
      'sdkmessageprocessingstep',
      'plugintype',
      'pluginassembly',
    ]) {
      const idColumn = `${logical}id`,
        key = `plugin:${logical}`,
        next = new Set((rows[logical] ?? []).map((row) => String(row[idColumn]).toLowerCase()));
      const table = store.state.tables[logical] ?? [],
        present = new Map(table.map((row) => [String(row[idColumn]).toLowerCase(), row]));
      const counts = { added: 0, changed: 0, removed: 0 };
      for (let i = table.length - 1; i >= 0; i--) {
        const id = String(table[i][idColumn]).toLowerCase();
        if ((seeded[key] ?? []).includes(id) && !next.has(id)) {
          store.removeRow(logical, table, i);
          counts.removed += 1;
        }
      }
      for (const row of rows[logical] ?? []) {
        const existing = present.get(String(row[idColumn]).toLowerCase());
        if (!existing) counts.added += 1;
        else if (!isDeepStrictEqual(existing, row)) counts.changed += 1;
      }
      seeded[key] = [...next];
      changes[logical] = counts;
    }
    seed(api, current ?? null, rows);
    return changes;
  };
  const seedSolution = (api, options) =>
    api.store.transact(() => {
      sync(api, options);
    });
  return {
    name: 'dataverse-plugin-registration-solution',
    install: (api) => seedSolution(api),
    reset: (api) => seedSolution(api, { restore: true }),
    sync,
    describe: () => ({
      name: 'dataverse-plugin-registration-solution',
      version: 1,
      kind: 'dataverse-extension',
      level: 'behaviour',
      reason: "Mirrors the Solutions' plug-in registrations into the registration tables at startup and refresh.",
      requires: [],
      principal: 'none',
      stateOwner: 'store',
      lifecycle: 'in-process',
    }),
  };
}

/** Capability record; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'dataverse-plugin-registration',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason:
      'Seeds sdkmessage and sdkmessagefilter rows and validates writes to the registration tables; a row runs nothing by itself.',
    operations: [
      {
        name: 'TriggerServiceEndpointCheck',
        level: 'contract',
        reason:
          'Probes only loopback web hooks; queue and topic endpoints pass on a bus mapping without sending, and the probe body is a guess.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-plugin-registration', install, reset, describe };
