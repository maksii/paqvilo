import { organizationRecord } from './organization-context.mjs';
// Simulated Dataverse security model: organization, business units, roles, privileges
// and the depth-based checks the Dataverse layer runs before it calls the store.
import { correctApplicationUsers } from './corrections-roles.mjs';
import { DataError } from './data-error.mjs';
import { withRowVersion } from './dataverse-changes.mjs';
import { countWork } from './work-counter.mjs';
import { standardTable } from './solution-standard.mjs';
import { ownershipKind, relationshipsOf, standardTableDef } from './dataverse-standard.mjs';
import { cascadeAction } from './relationship-cascade.mjs';
import { guidKey } from './dataverse-values.mjs';
import { isDeepStrictEqual } from 'node:util';
import { uuidV5 } from './uuid-v5.mjs';
import { untrackedEntries, untrackedMember } from './state-tracking.mjs';
import { archiveFolder } from './solution-component-types.mjs';
import { RECORD_FILTER_DEPTH, recordFilterAdmits } from './record-filter.mjs';

export { uuidV5 };

export const ACCESS_RIGHTS = {
  Read: 1,
  Write: 2,
  Append: 4,
  AppendTo: 16,
  Create: 32,
  Delete: 65536,
  Share: 262144,
  Assign: 524288,
};
export const DEPTH = { Basic: 1, Local: 2, Deep: 4, Global: 8 };
const PRIVILEGE_PREFIX = {
  Create: 'prvCreate',
  Read: 'prvRead',
  Write: 'prvWrite',
  Delete: 'prvDelete',
  Append: 'prvAppend',
  AppendTo: 'prvAppendTo',
  Assign: 'prvAssign',
  Share: 'prvShare',
};
export const ACCESS_MODE = {
  ReadWrite: 0,
  Administrative: 1,
  Read: 2,
  SupportUser: 3,
  NonInteractive: 4,
  DelegatedAdmin: 5,
};

const OPERATION_RIGHT = {
  read: 'Read',
  create: 'Create',
  update: 'Write',
  write: 'Write',
  delete: 'Delete',
  append: 'Append',
  appendto: 'AppendTo',
  assign: 'Assign',
  share: 'Share',
};
const ORGANIZATION_EXCLUDED = new Set(['Assign', 'Share']);
const ROLE_NAMES = ['System Administrator', 'System Customizer', 'Basic User'];
// The template of each built-in role: the same id in every organization (live list-bg-enhanced c-look roles and roletemplates,
// 2026-12-25, two runs). A role that no template made has none.
const ROLE_TEMPLATES = {
  'System Administrator': '627090ff-40a3-4053-8790-584edc5be201',
  'System Customizer': '119f245c-3cc8-4b62-b31c-d1a046ced15d',
  'Basic User': '236750cd-45ae-4939-ab12-b24b920ced93',
};
// Miscellaneous privileges (no table). Granted at Global to System Administrator and System Customizer only,
// except the System Administrator only privileges: the two bypass privileges, prvBulkDelete (a system administrator has
// BulkDelete by default; other users, System Customizer included, must be granted it) and prvPortalApplication (recorded
// 2026-12-25: System Customizer and Basic User lack it).
const SYSTEM_ADMINISTRATOR_ONLY = new Set([
  'prvBypassCustomPlugins',
  'prvBypassCustomBusinessLogic',
  'prvBulkDelete',
  'prvPortalApplication',
]);

// Under a bulk span (one span per bulk message or BulkDelete job; docs/design/tracing.md, D-R3-11) the per-row permission
// decisions and commits are never one event each: the first of each type is one event (`permission` result 'evaluated',
// `commit`; a first denial keeps its own deny event with the reason), and the running counts are the span's structured
// attributes `permissions` { evaluated, allowed, denied, filtered, tables } and `commits` { count, failed, eventsStaged };
// declarative `rule` and `business-rule` evaluations likewise ({ count, failed, tables, ids } as `rules`, `businessRules`).
const bulkTallies = new WeakMap();
/**
 * Records one permission decision or commit (`type` 'permission' | 'commit', its event attributes and message) on span: an
 * aggregate on a bulk span, else one event. Returns span.
 */
export function traceDecision(span, type, { attributes = {}, message } = {}) {
  if (!span) return span;
  if (span.kind !== 'bulk') return span.event(type, { message, attributes });
  let tally = bulkTallies.get(span);
  if (!tally) {
    tally = {
      permissions: { evaluated: 0, allowed: 0, denied: 0, filtered: 0, tables: [] },
      first: new Set(),
    };
    bulkTallies.set(span, tally);
  }
  if (type === 'permission') return tracePermissionDecision(span, tally, attributes, message);
  return traceAggregatedDecision(span, tally, type, attributes, message);
}
function tracePermissionDecision(span, tally, attributes, message) {
  const counts = tally.permissions,
    result = attributes.result;
  counts.evaluated++;
  if (result === 'allow') counts.allowed++;
  else if (result === 'deny') counts.denied++;
  else if (result === 'filtered') counts.filtered++;
  if (attributes.table && !counts.tables.includes(attributes.table) && counts.tables.length < 100)
    counts.tables.push(attributes.table);
  if (!tally.first.has('permission')) {
    tally.first.add('permission');
    span.event('permission', {
      attributes: {
        result: 'evaluated',
        table: attributes.table,
        operation: attributes.operation,
        model: attributes.model,
        aggregated: true,
      },
    });
  }
  if (result === 'deny' && !tally.first.has('deny')) {
    tally.first.add('deny');
    span.event('permission', { message, attributes });
  }
  return span.set({ permissions: counts });
}
function traceAggregatedDecision(span, tally, type, attributes, message) {
  // A commit, a declarative rule or a business rule: { count, failed, tables, ids (the first ten records) } under the
  // attribute TALLIED names (a commit also sums eventsStaged).
  const counts = (tally[type] ??= {
    count: 0,
    failed: 0,
    ...(type === 'commit' ? { eventsStaged: 0 } : { tables: [], ids: [] }),
  });
  counts.count++;
  if (attributes.error || attributes.mode === 'error' || attributes.result === 'rejected') counts.failed++;
  if (type === 'commit') counts.eventsStaged += Number(attributes.eventsStaged) || 0;
  else {
    if (attributes.table && !counts.tables.includes(attributes.table) && counts.tables.length < 100)
      counts.tables.push(attributes.table);
    if (attributes.recordId != null && counts.ids.length < 10) counts.ids.push(String(attributes.recordId));
  }
  if (!tally.first.has(type)) {
    tally.first.add(type);
    span.event(type, { message, attributes: { ...attributes, aggregated: true } });
  }
  return span.set({ [TALLIED[type] ?? `${type}s`]: counts });
}
const TALLIED = { commit: 'commits', rule: 'rules', 'business-rule': 'businessRules' };
const GLOBAL_PRIVILEGES = [
  'prvActOnBehalfOfAnotherUser',
  'prvPortalApplication',
  'prvBypassCustomPlugins',
  'prvBypassCustomBusinessLogic',
  'prvBulkDelete',
  'prvReadRecordAuditHistory',
  'prvReadAuditSummary',
  'prvDeleteRecordChangeHistory',
  'prvReadRelationship',
  'prvReadEntityKey',
  'prvReadOptionSet',
  'prvReadCustomization',
  'prvCreateEntity',
  'prvReadEntity',
  'prvWriteEntity',
  'prvDeleteEntity',
  'prvCreateAttribute',
  'prvReadAttribute',
  'prvWriteAttribute',
  'prvDeleteAttribute',
  'prvReadbackgroundoperation',
  'prvWritebackgroundoperation',
  'prvExportCustomization',
  'prvImportCustomization',
  'prvSendAppNotification',
  // No table checks these three. Their depths are not recorded beyond Global.
  'prvCreateSharePointData',
  'prvReadSharePointData',
  'prvWriteSharePointData',
];
// What reads definitions (dataverse-definition-privileges.mjs). They exist at Global only, and Basic User has them too (live
// list-bg-enhanced c-meta, 2026-12-25, two runs).
const DEFINITION_READS = new Set([
  'prvReadEntity',
  'prvReadAttribute',
  'prvReadRelationship',
  'prvReadEntityKey',
  'prvReadOptionSet',
  'prvReadCustomization',
]);
// The privileges for SharePoint that a role has from the platform (recorded 2026-12-24, two runs): each import puts them into
// the roles of its ZIP, and ReplacePrivilegesRole leaves them.
const SHAREPOINT_PRIVILEGES = [
  'prvCreateSharePointData',
  'prvReadSharePointData',
  'prvWriteSharePointData',
  'prvReadSharePointDocument',
];
// What a new role has, all at Global (the same recording; the names are also on Learn, "Web API Functions and Actions Sample").
const NEW_ROLE_PRIVILEGES = [
  ...SHAREPOINT_PRIVILEGES,
  'prvReadPluginAssembly',
  'prvReadPluginType',
  'prvReadSdkMessage',
  'prvReadSdkMessageProcessingStep',
  'prvReadSdkMessageProcessingStepImage',
];
const KEPT_BY_REPLACE = new Set(SHAREPOINT_PRIVILEGES.map((name) => name.toLowerCase()));
export const isKeptByReplace = (privilege) => KEPT_BY_REPLACE.has(String(privilege?.name).toLowerCase());
/** Gives a role that a request created the privileges that every new role has. */
export function grantNewRole(store, roleid) {
  for (const name of NEW_ROLE_PRIVILEGES) {
    const id = storedPrivilegeId(store, name);
    if (!id) continue; // a store of a few tables has no plug-in tables, for one
    insertMissing(store, rowsOf(store, 'roleprivileges'), 'roleprivilegeid', {
      roleprivilegeid: uuidV5(roleid, id),
      roleid: lookupRow(store, 'role', roleid),
      privilegeid: lookupRow(store, 'privilege', id),
      privilegedepthmask: DEPTH.Global,
    });
  }
}
// The spelling the organization's own privilege list gives a name (native lists prvReadbackgroundoperation, recorded in
// RetrieveMetadataChanges and RetrieveUserPrivileges), so table metadata names the privilege the organization has.
const GLOBAL_SPELLINGS = new Map(GLOBAL_PRIVILEGES.map((name) => [name.toLowerCase(), name]));
export const organizationPrivilegeName = (name) => GLOBAL_SPELLINGS.get(String(name).toLowerCase()) ?? name;
const DEPTH_NAMES = ['Global', 'Deep', 'Local', 'Basic'];
const DEFAULT_OTC = 10000;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// team.membershiptype: the Entra group match for a group team (Members and guests is the default).
export const TEAM_MEMBERSHIP = { MembersAndGuests: 0, Members: 1, Owners: 2, Guests: 3 };
const DEFAULT_HIERARCHY_DEPTH = 3;
const HIERARCHY_LIMIT = 100;

const TEXT = 'nvarchar',
  INT = 'int',
  BOOL = 'bit',
  LOOKUP = 'lookup',
  GUID = 'uniqueidentifier';
const nn = (target, from, to, via) => ({ entity: target, from, to, many: true, intersect: { entity: via, from, to } });
// ponytail: systemuser and team are user-owned in Dataverse; they are treated as organization-owned here.
const TABLE_DEFS = {
  organization: {
    set: 'organizations',
    id: 'organizationid',
    name: 'name',
    schemaName: 'Organization',
    fields: {
      organizationid: GUID,
      name: TEXT,
      uniquename: TEXT,
      friendlyname: TEXT,
      isauditenabled: BOOL,
      isduplicatedetectionenabled: BOOL,
      localeid: INT,
      languagecode: INT,
      fullnameconventioncode: INT,
    },
  },
  businessunit: {
    set: standardTable('businessunit').entitySet,
    id: 'businessunitid',
    name: 'name',
    schemaName: 'BusinessUnit',
    fields: { businessunitid: GUID, name: TEXT, parentbusinessunitid: LOOKUP, organizationid: LOOKUP },
  },
  systemuser: {
    set: standardTable('systemuser').entitySet,
    id: 'systemuserid',
    name: 'fullname',
    schemaName: 'SystemUser',
    fields: {
      systemuserid: GUID,
      fullname: TEXT,
      domainname: TEXT,
      internalemailaddress: TEXT,
      applicationid: GUID,
      azureactivedirectoryobjectid: GUID,
      accessmode: INT,
      isdisabled: BOOL,
      businessunitid: LOOKUP,
      organizationid: LOOKUP,
      parentsystemuserid: LOOKUP,
    },
    relationships: { systemuserroles_association: nn('role', 'systemuserid', 'roleid', 'systemuserroles') },
  },
  // teamtype: 0 Owner, 1 Access, 2 Security group, 3 Office group. Access teams own no records and hold no roles.
  team: {
    set: standardTable('team').entitySet,
    id: 'teamid',
    name: 'name',
    schemaName: 'Team',
    fields: {
      teamid: GUID,
      name: TEXT,
      businessunitid: LOOKUP,
      organizationid: LOOKUP,
      teamtype: INT,
      membershiptype: INT,
      azureactivedirectoryobjectid: GUID,
      administratorid: LOOKUP,
      teamtemplateid: LOOKUP,
      systemmanaged: BOOL,
      isdefault: BOOL,
    },
    relationships: {
      teammembership_association: nn('systemuser', 'teamid', 'systemuserid', 'teammembership'),
      teamroles_association: nn('role', 'teamid', 'roleid', 'teamroles'),
    },
    alternateKeys: [
      { name: 'team_aadobjectid_membershiptype', attributes: ['azureactivedirectoryobjectid', 'membershiptype'] },
    ],
  },
  // isinherited: 0 Team privileges only, 1 Direct User (Basic) access level and Team privileges (the default).
  role: {
    set: 'roles',
    id: 'roleid',
    name: 'name',
    schemaName: 'Role',
    // organizationid is a plain id column of role (the organization's $metadata and its role reads).
    fields: {
      roleid: GUID,
      name: TEXT,
      businessunitid: LOOKUP,
      organizationid: GUID,
      isinherited: INT,
      roletemplateid: LOOKUP,
    },
    relationships: { roleprivileges_association: nn('privilege', 'roleid', 'privilegeid', 'roleprivileges') },
  },
  roletemplate: {
    set: 'roletemplates',
    id: 'roletemplateid',
    name: 'name',
    schemaName: 'RoleTemplate',
    fields: { roletemplateid: GUID, name: TEXT },
  },
  systemuserroles: {
    set: 'systemuserrolescollection',
    id: 'systemuserroleid',
    schemaName: 'SystemUserRoles',
    fields: { systemuserroleid: GUID, systemuserid: LOOKUP, roleid: LOOKUP },
  },
  teammembership: {
    set: 'teammemberships',
    id: 'teammembershipid',
    schemaName: 'TeamMembership',
    fields: { teammembershipid: GUID, systemuserid: LOOKUP, teamid: LOOKUP },
  },
  teamroles: {
    set: 'teamrolescollection',
    id: 'teamroleid',
    schemaName: 'TeamRoles',
    fields: { teamroleid: GUID, teamid: LOOKUP, roleid: LOOKUP },
  },
  roleprivileges: {
    set: 'roleprivilegescollection',
    id: 'roleprivilegeid',
    schemaName: 'RolePrivileges',
    fields: { roleprivilegeid: GUID, roleid: LOOKUP, privilegeid: LOOKUP, privilegedepthmask: INT },
  },
  privilege: {
    set: 'privileges',
    id: 'privilegeid',
    name: 'name',
    schemaName: 'Privilege',
    fields: {
      privilegeid: GUID,
      name: TEXT,
      accessright: INT,
      canbebasic: BOOL,
      canbelocal: BOOL,
      canbedeep: BOOL,
      canbeglobal: BOOL,
      canbeentityreference: BOOL,
      canbeparententityreference: BOOL,
      canberecordfilter: BOOL,
    },
  },
  principalobjectaccess: {
    set: 'principalobjectaccessset',
    id: 'principalobjectaccessid',
    schemaName: 'PrincipalObjectAccess',
    fields: {
      principalobjectaccessid: GUID,
      principalid: LOOKUP,
      objectid: GUID,
      objecttypecode: TEXT,
      accessrightsmask: INT,
      inheritedaccessrightsmask: INT,
    },
  },
  transactioncurrency: {
    set: 'transactioncurrencies',
    id: 'transactioncurrencyid',
    name: 'currencyname',
    schemaName: 'TransactionCurrency',
    fields: {
      transactioncurrencyid: GUID,
      currencyname: TEXT,
      isocurrencycode: TEXT,
      currencysymbol: TEXT,
      currencyprecision: INT,
      exchangerate: 'decimal',
      organizationid: LOOKUP,
    },
  },
};

export const baseCurrencyId = (organizationId) => uuidV5(organizationId, 'transactioncurrency:base');

const key = (value) => guidKey(value) ?? String(value ?? '').toLowerCase();
const sameId = (a, b) => key(a) === key(b);
const byPrivilegeId = (a, b) => {
  if (a.PrivilegeId < b.PrivilegeId) return -1;
  return a.PrivilegeId > b.PrivilegeId ? 1 : 0;
};
// How an owner who does not read the table is refused; `team` is null for a user (an access team: live cov3-writes
// writes.owner-access-team).
function ownerRefusal(idx, team) {
  if (team && Number(team.teamtype ?? 0) === ACCESS_TEAM) return { status: 400, innerCode: '0x80048340' };
  return !team || idx.teamRoles.get(key(team.teamid))?.length
    ? { status: 403, innerCode: '0x80040299' }
    : { status: 400, innerCode: '0x80042f0a' };
}
// The unit of an owner as the refusal of a create names it; an owner whose row names no stored unit gets no such part.
const inBusinessUnit = (store, unitId) => {
  const unit = store.tableRows('businessunit', { readOnly: true }).find((row) => sameId(row.businessunitid, unitId));
  return unit ? ` in Business Unit: ${unit.name} (Id=${unitId})` : '';
};
const refId = (value) => (value !== null && typeof value === 'object' ? value.id : value) ?? undefined;
const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const rootId = (organizationId) => uuidV5(organizationId, 'businessunit:root');
// Impersonation: the caller differs from the user the write is made as.
const onBehalf = (user, caller) => Boolean(caller) && key(caller.systemuserid) !== key(user.systemuserid);
// Keeps only the keys a mapping declares, when it declares fields at all.
const declaredOnly = (values, mapping) =>
  mapping?.fields
    ? Object.fromEntries(Object.entries(values).filter(([name]) => Object.hasOwn(mapping.fields, name)))
    : values;
// Privilege names to ids of one table, kept until it gains or loses a row. A store replaces the array when it rewrites it.
const privilegeIds = new WeakMap();
function storedPrivilegeId(store, name) {
  // Only read: the names and ids of the rows, of which the caller gets one id.
  const tables = store?.state?.tables,
    rows = tables && untrackedMember(tables, 'privilege');
  if (!rows) return undefined;
  let known = privilegeIds.get(rows);
  if (known?.size !== rows.length) {
    known = { size: rows.length, ids: new Map(rows.map((row) => [privilegeKey(row.name), key(row.privilegeid)])) };
    privilegeIds.set(rows, known);
  }
  return known.ids.get(privilegeKey(name));
}
/** The id of a privilege: the stored row of that name (an imported organization keeps its own ids), else one made from the name. */
export function privilegeId(organizationId, name, store) {
  return storedPrivilegeId(store, name) ?? uuidV5(organizationId, `privilege:${name}`);
}

/** Whether the organization has a privilege of this name: a store of a few tables has no solution privileges, for one. */
export const listsPrivilege = (store, name) => storedPrivilegeId(store, name) !== undefined;

/** Microsoft's miscellaneous Merge privilege is present in imported catalogues, not the minimal local role templates. */
export function requireMergePrivilege(store, principals, user, logical) {
  if (!listsPrivilege(store, 'prvMerge')) return;
  const granted = principals.privileges(user).get('prvMerge') > 0;
  if (!granted) throw principals.deniedError(user, 'prvMerge', logical);
}

/** privilegeName('Read', 'Account') or privilegeName('read', 'Account') -> 'prvReadAccount'. */
export function privilegeName(operation, schemaName) {
  const right = OPERATION_RIGHT[operation] ?? operation;
  if (!PRIVILEGE_PREFIX[right]) throw new DataError(`Unknown privilege operation ${operation}`, 400, 'InvalidRequest');
  return PRIVILEGE_PREFIX[right] + schemaName;
}

/**
 * 'user' | 'org'. Table object ownership, then mapping ownership, then an ownerid field marks user-owned, then the
 * standard table reference (account, contact: UserOwned) for a standard table whose Solution export declares neither.
 */
export function ownershipOf(logical, table, mapping) {
  if (TABLE_DEFS[logical]) return 'org';
  return (
    ownershipKind(table?.ownership) ??
    ownershipKind(mapping?.ownership) ??
    (Object.hasOwn(mapping?.fields ?? {}, 'ownerid') ? 'user' : undefined) ??
    ownershipKind(standardTableDef(logical)?.ownershipType) ??
    'org'
  );
}

// A built-in table the standard reference declares business-owned. ownershipOf keeps 'org' for these (organizationid
// and the metadata answer are org-level); grants scope their rows by business unit, as admissionRow describes.
function businessOwned(logical) {
  return Boolean(TABLE_DEFS[logical]) && standardTableDef(logical)?.ownershipType === 'BusinessOwned';
}

// The row as the grants test it. A business-owned row has no owner: its business unit is its own businessunitid, so
// only the Global, Local and Deep levels admit it, by unit geometry. Other rows are tested as they are.
function admissionRow(logical, row) {
  return businessOwned(logical) ? { ...row, ownerid: null, owningbusinessunit: row.businessunitid ?? null } : row;
}

// The table of the role templates: OwnershipType None in Microsoft's table reference, so without privileges of its own, and
// no user changes a template. A project can have a table of this name with another ID column.
const isRoleTemplates = (logical, mapping) =>
  logical === 'roletemplate' && mapping?.idColumn === TABLE_DEFS.roletemplate.id;

/** Dataverse OwnershipType name for metadata: the standard file's value for a standard table; else the ten security tables report BusinessOwned. */
export function ownershipTypeName(logical, table, mapping) {
  const standard = standardTableDef(logical)?.ownershipType;
  if (standard && !table?.ownership) return standard;
  if (isRoleTemplates(logical, mapping)) return 'None';
  if (TABLE_DEFS[logical]) return 'BusinessOwned';
  return ownershipOf(logical, table, mapping) === 'user' ? 'UserOwned' : 'OrganizationOwned';
}

/** The SchemaName of a built-in security table that the standard file may not list; undefined for another table. */
export const securitySchemaName = (logical) => TABLE_DEFS[logical]?.schemaName;

// A table's SchemaName: its Solution schema entry, else the mapping's dataverseMetadata (a Solution or metadata-API table keeps it there),
// else the security table, else the standard file, else the capitalised logical name.
const schemaNameOf = (logical, table, mapping) =>
  table?.schemaName ??
  mapping?.dataverseMetadata?.schemaName ??
  TABLE_DEFS[logical]?.schemaName ??
  standardTableDef(logical)?.schemaName ??
  capitalize(logical);
// Privilege noun where it differs from the table SchemaName: systemuser privileges are prvReadUser, prvWriteUser, and so on.
// Notes are prvReadNote and email templates prvReadEmailTemplate. activitypointer is the Activity noun (see privilegeNounOf).
const PRIVILEGE_NOUN = {
  systemuser: 'User',
  annotation: 'Note',
  template: 'EmailTemplate',
  activitypointer: 'Activity',
  sharepointdocument: 'SharePointDocument',
};
// Platform tables the simulator's modules seed (not Solution content), by their documented SchemaName.
const PLATFORM_NOUN = {
  asyncoperation: 'AsyncOperation',
  bulkdeleteoperation: 'BulkDeleteOperation',
  bulkdeletefailure: 'BulkDeleteFailure',
  backgroundoperation: 'BackgroundOperation',
  audit: 'Audit',
  customapi: 'CustomAPI',
  customapirequestparameter: 'CustomAPIRequestParameter',
  customapiresponseproperty: 'CustomAPIResponseProperty',
  duplicaterule: 'DuplicateRule',
  duplicaterulecondition: 'DuplicateRuleCondition',
  fieldsecurityprofile: 'FieldSecurityProfile',
  fieldpermission: 'FieldPermission',
  principalobjectattributeaccess: 'PrincipalObjectAttributeAccess',
  savedquery: 'SavedQuery',
  userquery: 'UserQuery',
  teamtemplate: 'TeamTemplate',
  queueitem: 'QueueItem',
  environmentvariablevalue: 'EnvironmentVariableValue',
  sdkmessageprocessingstepsecureconfig: 'SdkMessageProcessingStepSecureConfig',
  plugintracelog: 'PluginTraceLog',
  sharedworkspace: 'SharedWorkspace',
};
// Core-authored identity and platform state stays owned by the organization
// even when a Solution/config supplied its mapping before bootstrap.
export const isOrganizationTable = (logical) =>
  Object.hasOwn(TABLE_DEFS, logical) || Object.hasOwn(PLATFORM_NOUN, logical);
// Intersect tables own no privileges; Dataverse checks the parent table's (the table whose relationship they serve).
// Activity parties follow their activity: the Activity privileges, tested against the activity row (see parentRowOf).
// The other None-owned tables below take their parent's privileges too (OwnershipType None with a lookup to the parent; the
// privilege mapping itself is assumed). Their privileges are not seeded (tableInfo).
const INTERSECT_PARENT = {
  systemuserroles: 'systemuser',
  teammembership: 'team',
  teamroles: 'team',
  roleprivileges: 'role',
  activityparty: 'activitypointer',
  calendarrule: 'calendar',
  appmodulecomponent: 'appmodule',
  attributemaskingrule: 'maskingrule',
  workflowlog: 'workflow',
  activitymimeattachment: 'activitypointer',
  solutioncomponent: 'solution',
  solutioncomponentdefinition: 'solution',
  dependency: 'solution',
  // None-owned tables and queue membership (intersect rows), each under its parent's privileges.
  queuemembership: 'queue',
  postregarding: 'post',
  privilegecheckerlog: 'privilegecheckerrun',
  knowledgearticleviews: 'knowledgearticle',
  processstage: 'workflow',
  reportcategory: 'report',
  rollupfield: 'metric',
  duplicaterecord: 'duplicaterule',
  columnmapping: 'importmap',
  picklistmapping: 'importmap',
  lookupmapping: 'importmap',
  ownermapping: 'importmap',
  importentitymapping: 'importmap',
  transformationmapping: 'importmap',
  transformationparametermapping: 'importmap',
  msdyn_aiconfiguration: 'msdyn_aimodel',
};
// Timezone tables are platform reads open to every enabled user without a privilege (assumed; not documented). The
// privilege catalogue declares no privileges of its own (EntityDefinitions: OwnershipType None, Privileges []) and no parent
// gates it, so the platform has no privilege to demand for reading it; writes stay refused.
const PUBLIC_READ = new Set(['timezonedefinition', 'timezonerule', 'timezonelocalizedname', 'privilege']);
// A many-to-many table has no privileges: every user reads all its rows, whatever the user may read of the two linked tables
// (read live 2026-12-25: 17 tables, as a user who reads both, one or none of them; a user without any role was not tried). The
// ones of the security tables follow INTERSECT_PARENT. A mapping that names an owner is an ordinary table.
export const withoutPrivileges = (mapping) =>
  mapping?.intersect === true &&
  !INTERSECT_PARENT[mapping.logicalName] &&
  ownershipOf(mapping.logicalName, undefined, mapping) === 'org';
// Customer addresses follow their parent account or contact (objecttypecode). Without a row (create, lists) either parent's privilege passes.
// ponytail: create (no row) checks either parent's privilege, not the body's parent; records would need to pass the body to narrow it.
const FOLLOWS_PARENT = new Set(['activityparty', 'customeraddress']);
const ADDRESS_PARENTS = ['account', 'contact'];
// Activity tables (isActivity in the standard file) check the activitypointer privileges: prvReadActivity, prvCreateActivity, and so on.
const isActivityTable = (logical) => standardTableDef(logical)?.isActivity === true;
// So do custom activity tables (hosted session F1: a site granted the permissions of one through them), known by their key.
const isActivityOf = (logical, table, mapping) =>
  logical !== 'activitypointer' &&
  (isActivityTable(logical) || table?.isActivity === true || mapping?.idColumn === 'activityid');
const privilegeParent = (logical, table, mapping) =>
  INTERSECT_PARENT[logical] ?? (isActivityOf(logical, table, mapping) ? 'activitypointer' : undefined);
// The one resolver for a table's privilege noun. Callers that have the Solution schema entry pass it as `table`; the mapping
// (which a Solution import fills with dataverseMetadata.schemaName) is enough on its own.
export const privilegeNounOf = (logical, table, mapping) => {
  const parent = privilegeParent(logical, table, mapping);
  return parent
    ? privilegeNounOf(parent)
    : (PRIVILEGE_NOUN[logical] ?? PLATFORM_NOUN[logical] ?? schemaNameOf(logical, table, mapping));
};
// The Solution schema entry of a table; `schema` is the schema itself or a function returning it.
const schemaTableOf = (schema, logical) => (typeof schema === 'function' ? schema() : schema)?.tables?.[logical];

// Platform tables get only the Basic User depths listed here, per right; every other right on them is none for Basic User.
// System Job (AsyncOperation) is user-owned, so Basic reads only its own rows and its teams'. The userquery depths and the
// savedquery Global read are assumed (a published Basic User baseline lists userquery Read, Write and Create at Basic).
const PLATFORM_BASIC = {
  asyncoperation: { Read: DEPTH.Basic },
  userquery: {
    Create: DEPTH.Basic,
    Read: DEPTH.Basic,
    Write: DEPTH.Basic,
    Delete: DEPTH.Basic,
    Append: DEPTH.Basic,
    AppendTo: DEPTH.Basic,
    Assign: DEPTH.Basic,
    Share: DEPTH.Basic,
  },
  savedquery: { Read: DEPTH.Global },
};
// Everything else in PLATFORM_NOUN gets no Basic User grant: bulkdeleteoperation, bulkdeletefailure,
// backgroundoperation, audit (its reads are the miscellaneous prvReadAuditSummary and prvReadRecordAuditHistory, administrators only),
// the custom API tables, duplicaterule(condition), the field security tables, teamtemplate, queueitem, environmentvariablevalue
// (organization depth for the administrators only; those depths are assumed), the secure configuration table (see ADMIN_ONLY_TABLES)
// and the plug-in trace log, which the administrators and the customizer read (Learn: Tracing and logging).
const PLATFORM_TABLES = new Set(Object.keys(PLATFORM_NOUN));

function mappingFor(logical, def) {
  return {
    logicalName: logical,
    entitySet: def.set,
    idColumn: def.id,
    ...(def.name ? { nameColumn: def.name } : {}),
    userConfigured: true,
    // Seeded for the Dataverse API only: the portal Web API resolver ignores these sets (webapi-handler resolveSet).
    dataverseOnly: true,
    fields: Object.fromEntries(Object.entries(def.fields).map(([field, type]) => [field, { dataverseType: type }])),
    relationships: def.relationships ?? {},
    ...(def.alternateKeys ? { alternateKeys: def.alternateKeys } : {}),
  };
}

// These indexes live only for a synchronous seed inside the caller's transaction.
// Never retain indexes across administrator edits, replacement or rollback.
const seedFrames = new WeakMap(),
  seedRows = new WeakMap();
function rowsOf(store, logical) {
  const rows = (store.state.tables[logical] ??= []);
  const frame = seedFrames.get(store),
    def = TABLE_DEFS[logical];
  if (frame && def && !seedRows.has(rows)) {
    const index = new Map();
    for (const row of rows) {
      const id = key(row[def.id]);
      const existing = index.get(id);
      if (existing && !isDeepStrictEqual(seedIdentity(existing), seedIdentity(row)))
        throw new DataError(
          `Conflicting equivalent IDs in security table ${logical}: two rows with the ID ${id} differ. The state is left as it is. Reset it with paqvilo mirage reset, or correct the rows where your own data has them.`,
          409,
          'SecuritySeedIdentityConflict',
        );
      if (!existing) index.set(id, row);
    }
    seedRows.set(rows, index);
    frame.push(rows);
  }
  return rows;
}
// Compare reference IDs too, while retaining every administrator-controlled value.
function seedIdentity(value) {
  if (Array.isArray(value)) return value.map(seedIdentity);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, seedIdentity(item)]));
  return guidKey(value) ?? value;
}
function withSeedIndexes(store, fn) {
  if (seedFrames.has(store)) return fn();
  const frame = [];
  seedFrames.set(store, frame);
  try {
    return fn();
  } finally {
    for (const rows of frame) seedRows.delete(rows);
    seedFrames.delete(store);
  }
}

// Seeding is insert-only: an existing row is never rewritten, so administrator edits survive a re-seed.
// `id` is the key of the row's id, for a caller that has it already. Without a `store` the row takes no version.
function insertMissing(store, rows, idColumn, row, id = key(row[idColumn])) {
  const index = seedRows.get(rows);
  if (index ? !index.has(id) : !rows.some((r) => sameId(r[idColumn], row[idColumn]))) {
    rows.push(store ? withRowVersion(store, row) : row);
    index?.set(id, row);
  }
}

function removeWhere(rows, predicate) {
  for (let i = rows.length - 1; i >= 0; i--) if (predicate(rows[i])) rows.splice(i, 1);
}

/** The organization's base currency row, found by its id (never by position: a portal table may list other currencies first). */
export function baseCurrencyRow(store, organizationId) {
  if (!GUID_RE.test(organizationId ?? '')) return null;
  const id = baseCurrencyId(organizationId);
  return (store.state.tables.transactioncurrency ?? []).find((row) => sameId(row.transactioncurrencyid, id)) ?? null;
}

// `readOnly`: for a caller that changes nothing of the row (DataStore#tableRows).
function rowOf(store, logical, id, { readOnly = false } = {}) {
  const def = TABLE_DEFS[logical];
  // Accept a stored lookup object as well as a bare id (systemuser.businessunitid is a lookup).
  id = refId(id);
  const rows = seedFrames.has(store) ? rowsOf(store, logical) : store.tableRows(logical, { readOnly });
  const index = seedRows.get(rows);
  const row = index ? index.get(key(id)) : rows.find((r) => sameId(r[def.id], id));
  if (!row) throw new DataError(`${logical} ${id} does not exist.`, 404, 'NotFound');
  return row;
}

const refOf = (logical, row) => ({
  id: row[TABLE_DEFS[logical].id],
  logical_name: logical,
  name: row[TABLE_DEFS[logical].name] ?? '',
});
const lookupRow = (store, logical, id) => refOf(logical, rowOf(store, logical, id, { readOnly: true }));

/** Refuses a table whose rows own no other row. */
export function assertOwnerTable(logical) {
  if (logical !== 'systemuser' && logical !== 'team')
    throw new DataError(`Owner must be a systemuser or team, not ${logical}.`, 400, 'InvalidRequest');
}
/** Owner columns for a row owned by a systemuser or team: ownerid, the matching owning column (the other null) and the owner's business unit. */
export function ownerColumns(store, ownerRef) {
  const logical = ownerRef?.logical_name;
  assertOwnerTable(logical);
  const ref = lookupRow(store, logical, ownerRef.id);
  const row = rowOf(store, logical, ownerRef.id, { readOnly: true });
  return {
    ownerid: ref,
    owninguser: logical === 'systemuser' ? ref : null,
    owningteam: logical === 'team' ? ref : null,
    owningbusinessunit: refId(row.businessunitid) ? lookupRow(store, 'businessunit', row.businessunitid) : null,
  };
}

// Roles are given by built-in name or by GUID.
const roleIdOf = (organizationId, role) =>
  GUID_RE.test(role) ? role.toLowerCase() : uuidV5(organizationId, `role:${role}`);

// An existing mapping (from a Solution or the user) is left exactly as it is: no flags, no dataverseOnly.
export function seedMappings(store) {
  for (const [logical, def] of Object.entries(TABLE_DEFS)) {
    const mapping = (store.state.mappings[logical] ??= mappingFor(logical, def));
    if (logical === 'roletemplate' && !isRoleTemplates(logical, mapping)) continue;
    rowsOf(store, logical);
  }
}

function linkRole(store, userId, roleId) {
  const rows = rowsOf(store, 'systemuserroles');
  const frame = seedFrames.get(store),
    pair = key(userId) + '/' + key(roleId);
  if (frame && !frame.roleLinks)
    frame.roleLinks = new Set(rows.map((row) => key(refId(row.systemuserid)) + '/' + key(refId(row.roleid))));
  if (
    frame
      ? frame.roleLinks.has(pair)
      : rows.some((r) => sameId(refId(r.systemuserid), userId) && sameId(refId(r.roleid), roleId))
  )
    return;
  const row = {
    systemuserroleid: uuidV5(userId, roleId),
    systemuserid: lookupRow(store, 'systemuser', userId),
    roleid: lookupRow(store, 'role', roleId),
  };
  rows.push(withRowVersion(store, row));
  seedRows.get(rows)?.set(key(row.systemuserroleid), row);
  frame?.roleLinks.add(pair);
}

function addUser(store, organizationId, id, fields, roles) {
  insertMissing(store, rowsOf(store, 'systemuser'), 'systemuserid', {
    systemuserid: id,
    ...fields,
    isdisabled: false,
    businessunitid: lookupRow(store, 'businessunit', rootId(organizationId)),
    organizationid: lookupRow(store, 'organization', organizationId),
  });
  userCalendar(store, organizationId, id);
  for (const role of roles) linkRole(store, id, roleIdByName(store, organizationId, role));
  return id;
}

// Every user has a calendar: the platform creates it with the user, one weekly rule over every day of the week that names
// an inner calendar of one 24-hour available span (a recorded user calendar, read with GETs of calendars and their rules).
const ALL_DAYS = 'FREQ=WEEKLY;INTERVAL=1;BYDAY=SU,MO,TU,WE,TH,FR,SA';
const CALENDAR_GROUP = 'FC5769FC-4DE9-445d-8F4E-6E9869E60857';
const calendarIdOf = (userId) => uuidV5(userId, 'calendar');
function userCalendar(store, organizationId, userId) {
  const user = rowOf(store, 'systemuser', userId);
  if (user && !user.calendarid) writeCalendar(store, organizationId, user);
}
// A reset keeps the users and removes their calendars, which are written again.
function restoreUserCalendars(store, organizationId) {
  const present = new Set(rowsOf(store, 'calendar').map((row) => key(row.calendarid)));
  for (const user of rowsOf(store, 'systemuser')) {
    const named = refId(user.calendarid);
    if (named && !present.has(key(named)) && sameId(named, calendarIdOf(user.systemuserid)))
      writeCalendar(store, organizationId, user);
  }
}
function writeCalendar(store, organizationId, user) {
  const userId = user.systemuserid;
  const ref = (logical, id) => ({ id, logical_name: logical, name: '' });
  const scope = {
    businessunitid: ref('businessunit', rootId(organizationId)),
    organizationid: ref('organization', organizationId),
  };
  const outer = calendarIdOf(userId),
    inner = uuidV5(userId, 'calendar:inner');
  const calendars = rowsOf(store, 'calendar'),
    rules = rowsOf(store, 'calendarrule');
  for (const [calendarid, type] of [
    [inner, -1],
    [outer, 0],
  ])
    insertMissing(store, calendars, 'calendarid', {
      calendarid,
      type,
      name: null,
      description: null,
      isshared: false,
      primaryuserid: userId,
      ...scope,
    });
  insertMissing(store, rules, 'calendarruleid', {
    calendarruleid: uuidV5(inner, 'calendarrule'),
    calendarid: ref('calendar', inner),
    rank: 0,
    timezonecode: -1,
    duration: 1440,
    offset: 0,
    timecode: 0,
    subcode: 1,
    effort: 1,
    issimple: true,
    ...scope,
  });
  insertMissing(store, rules, 'calendarruleid', {
    calendarruleid: uuidV5(outer, 'calendarrule'),
    calendarid: ref('calendar', outer),
    innercalendarid: ref('calendar', inner),
    rank: 2,
    timezonecode: 92,
    duration: 1440,
    pattern: ALL_DAYS,
    starttime: '2000-01-01T00:00:00Z',
    isselected: true,
    isvaried: false,
    groupdesignator: CALENDAR_GROUP,
    ...scope,
  });
  user.calendarid = ref('calendar', outer);
}

// A role named by a user is a built-in role, a GUID, or a role row of that name (a Solution role keeps its Solution id).
function roleIdByName(store, organizationId, role) {
  if (GUID_RE.test(role) || ROLE_NAMES.includes(role)) return roleIdOf(organizationId, role);
  return rowsOf(store, 'role').find((row) => key(row.name) === key(role))?.roleid ?? roleIdOf(organizationId, role);
}

// The isinherited of a role that states none (Learn entities/role): direct user access level and team privileges.
const INHERITED_DEFAULT = 1;
// Privilege depth names of a Solution role file -> privilegedepthmask (Basic 1, Local 2, Deep 4, Global 8).
const depthMaskOf = (depth) =>
  DEPTH[Object.keys(DEPTH).find((name) => key(name) === key(depth))] ??
  (Number.isInteger(Number(depth)) && Object.values(DEPTH).includes(Number(depth)) ? Number(depth) : null);
// The privilege rows of each role and the privileges by id while one importSolutionSecurity runs, so that it reads
// roleprivileges once and not for each role. The roles it changes are written together at its end.
const grantIndexes = new WeakMap();
function withGrantIndex(store, fn) {
  const ofRole = new Map();
  for (const row of rowsOf(store, 'roleprivileges')) {
    const role = key(refId(row.roleid));
    if (ofRole.has(role)) ofRole.get(role).push(row);
    else ofRole.set(role, [row]);
  }
  const index = { ofRole, changed: new Set(), privileges: new Map() };
  for (const row of rowsOf(store, 'privilege')) index.privileges.set(key(row.privilegeid), row);
  grantIndexes.set(store, index);
  try {
    const result = fn();
    writeChangedGrants(store, index);
    return result;
  } finally {
    grantIndexes.delete(store);
  }
}
function writeChangedGrants(store, { ofRole, changed }) {
  if (!changed.size) return;
  const rows = rowsOf(store, 'roleprivileges');
  // The rows of a role stand together, so they are taken out in runs.
  let end = rows.length;
  while (end > 0) {
    let start = end;
    while (start > 0 && changed.has(key(refId(rows[start - 1].roleid)))) start--;
    if (start < end) rows.splice(start, end - start);
    end = start - 1;
  }
  for (const role of changed) for (const row of ofRole.get(role)) rows.push(row);
  seedRows.delete(rows); // the seed index no longer matches the rewritten rows
}
const grantRowsOf = (store, roleId) =>
  grantIndexes.has(store)
    ? (grantIndexes.get(store).ofRole.get(key(roleId)) ?? [])
    : rowsOf(store, 'roleprivileges').filter((g) => sameId(refId(g.roleid), roleId));
const grantSignature = (rows) =>
  rows
    .map(
      (g) =>
        `${key(refId(g.privilegeid))}:${g.privilegedepthmask}${refId(g.recordfilterid) ? ':' + key(refId(g.recordfilterid)) : ''}`,
    )
    .sort()
    .join('|');

// Outside a Solution import (e.g. a generated portal role), resolve a batch in one pass. As in rowOf,
// keep the first matching row, and discard the lookup before the next edit of the catalogue.
function matchingPrivileges(store, grants) {
  const wanted = new Set(grants.map((grant) => key(grant.privilegeid)));
  const matched = new Map();
  for (const row of store.tableRows('privilege')) {
    const id = key(row.privilegeid);
    if (wanted.delete(id)) matched.set(id, row);
    if (!wanted.size) break;
  }
  return matched;
}

// A role file can list a privilege more than once, and a role has one row of it: the same grant again adds nothing. What the
// platform does with one privilege at two depths is not recorded, so these are refused.
export function grantsByPrivilege(grants, { role, nameOf }) {
  const merged = new Map();
  for (const grant of grants) {
    const id = key(grant.privilegeid),
      known = merged.get(id);
    if (!known) merged.set(id, grant);
    else if (known.mask !== grant.mask || !sameId(known.recordFilterId, grant.recordFilterId)) {
      const depths = grants.filter((other) => key(other.privilegeid) === id).map((other) => depthName(other.mask));
      throw new DataError(
        `Role ${role.name} has the privilege ${nameOf(grant)} at different depths: ${[...new Set(depths)].join(', ')}. A role has a privilege once. Correct the role file, or the table permissions where the role is generated for a web role.`,
        409,
        'SecuritySeedIdentityConflict',
      );
    }
  }
  return [...merged.values()];
}

// An uninstall restores a role or field security profile from its layer stack (dataverse-solution-messages.mjs popLayers
// through SECURITY_LAYERS: the layer below, or the component, its grants and its user/team associations removed with the last layer).
/**
 * Replaces a role's roleprivileges with grants ([{ privilegeid, mask }]) and returns the role's new grant signature (the
 * `applied` mark of its securityrole layer). Shared by importSolutionSecurity and the uninstall restore.
 */
export function applyRoleGrants(store, roleid, grants) {
  const index = grantIndexes.get(store);
  const role = grants.length ? lookupRow(store, 'role', roleid) : null;
  const privileges = index?.privileges ?? (grants.length > 1 ? matchingPrivileges(store, grants) : null);
  const privilegeOf = ({ privilegeid }) => {
    const privilege = privileges?.get(key(privilegeid));
    return privilege ? refOf('privilege', privilege) : lookupRow(store, 'privilege', privilegeid);
  };
  const single = grantsByPrivilege(grants, { role, nameOf: (grant) => privilegeOf(grant).name });
  const written = single.map((grant) => ({
    roleprivilegeid: uuidV5(roleid, grant.privilegeid),
    roleid: { ...role },
    privilegeid: privilegeOf(grant),
    privilegedepthmask: grant.mask,
    ...(grant.recordFilterId
      ? {
          recordfilterid: {
            id: grant.recordFilterId,
            logical_name: 'recordfilter',
            name: grant.recordFilterName ?? '',
          },
        }
      : {}),
  }));
  if (index) {
    index.ofRole.set(key(roleid), written);
    index.changed.delete(key(roleid)); // one that changes again is written last
    index.changed.add(key(roleid));
  } else {
    const rows = rowsOf(store, 'roleprivileges');
    removeWhere(rows, (g) => sameId(refId(g.roleid), roleid));
    for (const row of written) rows.push(row);
    seedRows.delete(rows); // the seed index no longer matches the rewritten rows
  }
  return grantSignature(written);
}

/** Removes a role row, its roleprivileges and its user/team role associations (the last managed layer was uninstalled). */
export function removeRoleGrants(store, roleid) {
  for (const table of ['roleprivileges', 'systemuserroles', 'teamroles'])
    removeWhere(rowsOf(store, table), (g) => sameId(refId(g.roleid), roleid));
  removeWhere(rowsOf(store, 'role'), (r) => sameId(r.roleid, roleid));
  for (const table of ['roleprivileges', 'systemuserroles', 'teamroles', 'role']) seedRows.delete(rowsOf(store, table));
}

const permissionSignature = (store, profileId) =>
  rowsOf(store, 'fieldpermission')
    .filter((p) => sameId(refId(p.fieldsecurityprofileid), profileId))
    .map(
      (p) =>
        `${key(p.entityname)}:${key(p.attributelogicalname)}:${p.canread}:${p.cancreate}:${p.canupdate}:${p.canreadunmasked}`,
    )
    .sort()
    .join('|');

const PERMISSION_RIGHTS = ['canread', 'cancreate', 'canupdate', 'canreadunmasked'];
const sameRights = (one, other) => PERMISSION_RIGHTS.every((right) => one[right] === other[right]);
// A profile file can list a permission more than once, as a role file a privilege (grantsByPrivilege): the same permission
// again adds nothing, and one ID with another column or other rights is refused.
function permissionsById(permissions, profileId, name) {
  const merged = new Map();
  for (const permission of permissions) {
    const id = permission.id ?? uuidV5(profileId, `${permission.entity}:${permission.attribute}`);
    const known = merged.get(key(id));
    if (!known) merged.set(key(id), { ...permission, id });
    else if (
      key(known.entity) !== key(permission.entity) ||
      key(known.attribute) !== key(permission.attribute) ||
      !sameRights(known, permission)
    )
      throw new DataError(
        `Column security profile ${name} lists the permission ${id} more than once with different content: for ${known.entity}.${known.attribute} and for ${permission.entity}.${permission.attribute}. A permission has one column and one set of rights. Correct the profile file.`,
        409,
        'SecuritySeedIdentityConflict',
      );
  }
  return [...merged.values()];
}

// Two IDs for one column: with equal rights it is one permission stated twice, of which the first stays, because access and
// the export go by the column and not by the ID. With other rights the profile contradicts itself.
function permissionsByColumn(permissions, name) {
  const merged = new Map();
  for (const permission of permissions) {
    const column = `${key(permission.entity)}.${key(permission.attribute)}`;
    const known = merged.get(column);
    if (!known) merged.set(column, permission);
    else if (!sameRights(known, permission))
      throw new DataError(
        `Column security profile ${name} has two permissions with different rights for the column ${column}: ${known.id} and ${permission.id}. A profile has one permission for a column. Correct the profile file.`,
        409,
        'SecuritySeedIdentityConflict',
      );
  }
  return [...merged.values()];
}

const statedPermissions = (permissions, profileId, name) =>
  permissionsByColumn(permissionsById(permissions, profileId, name), name);

/** Replaces a field security profile's fieldpermission rows and returns its permission signature (the layer's `applied` mark). */
function applyProfilePermissions(store, profileId, permissions) {
  const rows = rowsOf(store, 'fieldpermission');
  const profile = rowOfId(store, 'fieldsecurityprofile', profileId);
  const ref = { id: profileId, logical_name: 'fieldsecurityprofile', name: profile?.name };
  const single = statedPermissions(permissions, profileId, profile?.name ?? profileId);
  removeWhere(rows, (p) => sameId(refId(p.fieldsecurityprofileid), profileId));
  for (const permission of single) {
    rows.push({
      fieldpermissionid: permission.id,
      fieldsecurityprofileid: ref,
      entityname: permission.entity,
      attributelogicalname: permission.attribute,
      canread: permission.canread,
      cancreate: permission.cancreate,
      canupdate: permission.canupdate,
      canreadunmasked: permission.canreadunmasked,
      ismanaged: profile?.ismanaged === true,
    });
  }
  return permissionSignature(store, profileId);
}

/** Removes a field security profile row, its fieldpermission rows and its systemuserprofiles/teamprofiles associations. */
function removeProfile(store, profileId) {
  for (const table of ['fieldpermission', 'systemuserprofiles', 'teamprofiles'])
    removeWhere(rowsOf(store, table), (p) => sameId(refId(p.fieldsecurityprofileid), profileId));
  removeWhere(rowsOf(store, 'fieldsecurityprofile'), (p) => sameId(p.fieldsecurityprofileid, profileId));
}

const rowNamed = (store, table, column, name) => rowsOf(store, table).find((row) => key(row[column]) === key(name));
const rowOfId = (store, table, id) => rowsOf(store, table).find((row) => sameId(row[`${table}id`], id));
// The rule or link that a Solution names, whose file holds no id: the row of that name, or the one its import wrote and that was
// renamed since. One that is not there gets the same id at each start of a source.
const MASKING_NAME = { maskingrule: 'name', attributemaskingrule: 'uniquename' };
const maskingId = (store, org, table, name) =>
  rowNamed(store, table, MASKING_NAME[table], name)?.[`${table}id`] ??
  Object.values(store.state.dataverse?.managedLayers ?? {}).find(
    (record) => record.kind === table && key(record.name) === key(name),
  )?.logical ??
  uuidV5(org, `${table}:${key(name)}`);
// The rule of a link: the file of a link names only the folder of its rule.
function ruleOfLink(store, org, folder) {
  const isOfFolder = (name) => key(archiveFolder(name)) === key(folder);
  const row =
    rowNamed(store, 'maskingrule', 'name', folder) ??
    rowsOf(store, 'maskingrule').find(({ name }) => isOfFolder(name)) ??
    Object.values(store.state.dataverse?.managedLayers ?? {}).find(
      (record) => record.kind === 'maskingrule' && isOfFolder(record.name),
    );
  const id = row?.maskingruleid ?? row?.logical ?? maskingId(store, org, 'maskingrule', folder);
  return { id, logical_name: 'maskingrule', name: row?.name ?? folder };
}
// ImportSolution gives it a new id (recorded 2026-12-24, two runs), also where it was deleted: its layers move there.
function importedMaskingId(store, org, table, name, solutionId) {
  const known = maskingId(store, org, table, name);
  if (!solutionId || rowOfId(store, table, known)) return known;
  const id = store.ids.uuid();
  const layers = store.state.dataverse?.managedLayers ?? {};
  const record = layers[layerKey(org, table, known)];
  if (record) {
    delete layers[layerKey(org, table, known)];
    layers[layerKey(org, table, id)] = { ...record, logical: id };
  }
  return id;
}

// A component of one row. Its signature is the list of what its Solution defines, as JSON.
const rowSecurity = (table, columns) => ({
  row: (store, id) => rowOfId(store, table, id),
  signature: (store, id) => {
    const row = rowOfId(store, table, id);
    return JSON.stringify(columns.map((name) => refId(row?.[name]) ?? null));
  },
  apply(store, id, body) {
    insertMissing(store, rowsOf(store, table), `${table}id`, { [`${table}id`]: id });
    Object.assign(rowOfId(store, table, id), body);
    return this.signature(store, id);
  },
  // What a definition says of each part, to compare it with the one of the next start.
  parts: (id, body) => Object.fromEntries(columns.map((name) => [name, refId(body[name]) ?? null])),
  only: (body, isChanged) => Object.fromEntries(Object.entries(body).filter(([name]) => isChanged(name))),
  remove: (store, id) => removeWhere(rowsOf(store, table), (row) => sameId(row[`${table}id`], id)),
});
// A short mark of a list of privileges or permissions in any order, without the ones that the platform adds to an import.
const grantsMark = (id, grants) =>
  uuidV5(
    key(id),
    grants
      .filter((grant) => !grant.ofPlatform)
      .map((grant) => JSON.stringify(grant))
      .sort()
      .join('|'),
  );
// A role or profile: its own row and the rows of what it gives. A body is { row, grants }.
const grantingSecurity = (table, columns, { apply, remove, signature }) => {
  const own = rowSecurity(table, columns);
  return {
    row: own.row,
    columns,
    signature: (store, id) => JSON.stringify([signature(store, id), ...JSON.parse(own.signature(store, id))]),
    apply(store, id, { row, grants }) {
      if (row) own.apply(store, id, row);
      if (grants && rowOfId(store, table, id)) apply(store, id, grants);
      return this.signature(store, id);
    },
    parts: (id, { row, grants }) => ({ ...own.parts(id, row), grants: grantsMark(id, grants) }),
    only: ({ row, grants }, isChanged) => ({
      row: own.only(row, isChanged),
      ...(isChanged('grants') ? { grants } : {}),
    }),
    remove,
  };
};

/** The one security-layer table: how popLayers restores a lower layer's body ([apply]) or removes the component ([remove]). */
export const SECURITY_LAYERS = Object.freeze({
  securityrole: grantingSecurity('role', ['name', 'description', 'isinherited'], {
    apply: applyRoleGrants,
    remove: removeRoleGrants,
    signature: (store, id) => grantSignature(grantRowsOf(store, id)),
  }),
  fieldsecurityprofile: grantingSecurity('fieldsecurityprofile', ['name', 'description'], {
    apply: applyProfilePermissions,
    remove: removeProfile,
    signature: permissionSignature,
  }),
  maskingrule: rowSecurity('maskingrule', [
    'regularexpression',
    'maskedcharacter',
    'name',
    'displayname',
    'description',
  ]),
  attributemaskingrule: rowSecurity('attributemaskingrule', ['entityname', 'attributelogicalname', 'maskingruleid']),
});
const SECURITY_TABLE = { securityrole: 'role' };
/** The table of a component of SECURITY_LAYERS. */
export const securityTableOf = (kind) => SECURITY_TABLE[kind] ?? kind;
const layerKey = (org, kind, id) => key(uuidV5(org, `${kind}:${id}`));
const layerRecord = (store, org, kind, id) => store.state.dataverse?.managedLayers?.[layerKey(org, kind, id)];

// Whether the component is still as its last import left it.
function isUnchanged(applied, present) {
  const now = JSON.parse(present);
  return JSON.parse(applied).every((member, index) => member === now[index]);
}

// Applies a definition to a present component and keeps the columns it does not state. The mark keeps what it said of these
// columns before, so a value that a person gave them still counts as a change at the next start. Answers the new mark.
function applyStated(store, kind, id, { applied, body, unstated }) {
  const security = SECURITY_LAYERS[kind];
  const row = rowOfId(store, securityTableOf(kind), id);
  const kept = Object.fromEntries(unstated.filter((name) => row[name] !== undefined).map((name) => [name, row[name]]));
  const earlier = applied ? JSON.parse(applied) : [];
  const mark = JSON.parse(security.apply(store, id, body));
  Object.assign(row, kept);
  for (const name of unstated) {
    const at = security.columns.indexOf(name) + 1; // the grants come first
    if (at < earlier.length) mark[at] = earlier[at];
  }
  return JSON.stringify(mark);
}

// Applies the definition of a source to a present component that no person changed: only the parts that the source says
// otherwise than at the last start (`defined`), so what an import wrote over the others stays. A component that only an
// import wrote has no `defined`, and a row can lack a column: the source gives these.
function applyChanged(store, { kind, applied, defined }, id, body) {
  const security = SECURITY_LAYERS[kind];
  const said = security.parts(id, body);
  const row = security.row(store, id);
  const isChanged = (name) =>
    Object.hasOwn(said, name) && (said[name] !== defined?.[name] || (name !== 'grants' && row[name] === undefined));
  return Object.keys(said).some(isChanged) ? security.apply(store, id, security.only(body, isChanged)) : applied;
}

// Applies a definition to the component of `record`, unless a person changed that one: then only an import with `unstated` does.
function applyDefinition(store, record, id, { body, managed, imported, unstated }) {
  const security = SECURITY_LAYERS[record.kind];
  const present = Boolean(security.row(store, id));
  const { applied } = record;
  const customized = applied != null && present && !isUnchanged(applied, security.signature(store, id));
  if (present && unstated) record.applied = applyStated(store, record.kind, id, { applied, body, unstated });
  else if (!customized)
    record.applied = present && !imported ? applyChanged(store, record, id, body) : security.apply(store, id, body);
  // What a source says is only noted once it is applied: a changed component takes it at the first start after the change is undone.
  if (!imported && !customized) record.defined = security.parts(id, body);
  record.activeOnTop = customized && !(managed && unstated); // a managed definition that won over the change has none on top
}

// A managed definition is a layer on the component's stack; it is applied unless the component was changed after its last
// import (an unmanaged layer on top, activeOnTop), which stays. A component whose row is gone comes back whole: a role without
// its privileges, or a column without its mask, is not what the Solution defines. An unmanaged definition is applied the same
// way but adds no layer. `unstated` (the columns that the definition does not name) marks one that wins over a change: what it
// names is applied, and the rest stays.
function pushSecurityLayer(store, org, kind, id, name, managed, { solutionid, body, imported, unstated = null }) {
  let dataverse = store.state.dataverse;
  if (dataverse == null) {
    dataverse = {};
    store.state.dataverse = dataverse;
  }
  let layers = dataverse.managedLayers;
  if (layers == null) {
    layers = {};
    dataverse.managedLayers = layers;
  }
  const record = (layers[layerKey(org, kind, id)] ??= {
    kind,
    logical: id,
    name,
    stack: [],
    activeOnTop: false,
    seq: 0,
  });
  applyDefinition(store, record, id, { body, managed, imported, unstated });
  const entry = { solutionid, version: null, body, seq: 0 };
  const at = record.stack.findIndex((item) => sameId(item.solutionid, solutionid));
  if (managed) {
    if (at >= 0) record.stack[at] = entry;
    else record.stack.push(entry);
  }
}

const SECURITY_LABEL = { role: 'role', fieldsecurityprofile: 'column security profile' };
// A finding for each name that an imported role or profile shares with another one of its business unit: they stay two, as
// their ids differ.
function nameConflicts(store, table, imported) {
  if (!imported.size) return [];
  const named = new Map();
  for (const row of rowsOf(store, table)) {
    const name = JSON.stringify([key(refId(row.businessunitid)), key(row.name)]);
    named.set(name, [...(named.get(name) ?? []), row]);
  }
  return [...named.values()]
    .filter((rows) => rows.length > 1 && rows.some((row) => imported.has(key(row[`${table}id`]))))
    .map((rows) => {
      const ids = rows.map((row) => row[`${table}id`]);
      return {
        code: 'SOLUTION_SECURITY_NAME_CONFLICT',
        severity: 'warning',
        [table === 'role' ? 'role' : 'profile']: rows[0].name,
        ids,
        message: `${rows.length} ${SECURITY_LABEL[table]}s are named ${rows[0].name} and have different ids: ${ids.join(', ')}. Each stays a component of its own, and a setting that names one can mean either. Give them different names, or the same id if they are one.`,
      };
    });
}

/** Whether a Solution source defines anything that importSolutionSecurity imports. */
export const hasSolutionSecurity = (source) =>
  ['securityRoles', 'fieldSecurityProfiles', 'maskingRules', 'maskingRuleLinks'].some((name) => source?.[name]?.length);

/**
 * Imports Solution security definitions (solution-inventory.mjs securityDefinitions) into the security tables:
 * - a role row under the root business unit, keeping the Solution's role id, with its roleprivileges resolved by privilege name;
 *   an unknown privilege name is skipped and reported (SOLUTION_ROLE_PRIVILEGE_UNKNOWN), never granted; a name that another role
 *   of another id has is reported (SOLUTION_SECURITY_NAME_CONFLICT), as it is of a profile;
 * - a field security profile row, keeping its Solution id, with its fieldpermission rows;
 * - a masking rule row and the row of each link to a column. Their files have no ids: a row is found by its name.
 * Users and teams get the roles and profiles from project data (settings users' roles, /_sim/, the Web API associations).
 * A managed definition is a layer on the role's stack (state.dataverse.managedLayers, kind securityrole): a new definition
 * replaces the privilege set (the platform's replace behavior for custom security roles) unless the
 * role was changed after the last import (AddPrivilegesRole, ReplacePrivilegesRole, an update: an unmanaged layer on top), which
 * stays. An unmanaged definition of a Solution source is applied when the role is new, deleted or unchanged since its last
 * import. ImportSolution (`solutionId`) of an unmanaged role, or of a managed one over a role that no managed Solution has,
 * replaces its name, privileges and a stated description or isinherited, whatever changed since, and keeps the ones it does not
 * state (recorded 2026-12-24, two runs each; the name was not tried). Profiles and masking rules were not recorded: they
 * follow the rule of a source. Returns the diagnostics.
 */
export function importSolutionSecurity(
  store,
  organizationId,
  { securityRoles = [], fieldSecurityProfiles = [], maskingRules = [], maskingRuleLinks = [] } = {},
  { solutionId = null } = {},
) {
  const org = organizationId,
    root = rootId(org);
  const diagnostics = [];
  const privileges = new Map(rowsOf(store, 'privilege').map((row) => [key(row.name), row]));
  if (securityRoles.length)
    withGrantIndex(store, () => {
      for (const role of securityRoles) importSecurityRole(store, org, root, role, solutionId, privileges, diagnostics);
    });
  for (const profile of fieldSecurityProfiles) importSecurityProfile(store, org, solutionId, profile);
  diagnostics.push(
    ...nameConflicts(store, 'role', new Set(securityRoles.map((role) => importedRoleId(org, role)))),
    ...nameConflicts(
      store,
      'fieldsecurityprofile',
      new Set(fieldSecurityProfiles.map((profile) => importedProfileId(org, profile))),
    ),
  );
  for (const rule of maskingRules) importMaskingRule(store, org, solutionId, rule);
  for (const link of maskingRuleLinks) importMaskingRuleLink(store, org, solutionId, link);
  return diagnostics;
}
// Whether a managed Solution other than `solutionid` has a layer of the component.
const isOwned = (store, org, kind, id, solutionid) =>
  Boolean(layerRecord(store, org, kind, id)?.stack.some((entry) => !sameId(entry.solutionid, solutionid)));
// What an import writes about the Solution of a component. Only a managed one owns it: an unmanaged Solution lists it. A
// component that a managed Solution has stays managed (recorded for a role, 2026-12-24, two runs).
function ownerOf(store, org, kind, id, { managed, solution }, solutionId) {
  if (managed === true) return { ismanaged: true, ...(solutionId ? { solutionid: solutionId } : {}) };
  if (isOwned(store, org, kind, id, solutionId ?? solution ?? null)) return { ismanaged: true };
  return { ismanaged: false, ...(solutionId ? { solutionid: null } : {}) };
}
function importMaskingRule(store, org, solutionId, rule) {
  const id = importedMaskingId(store, org, 'maskingrule', rule.name, solutionId);
  pushSecurityLayer(store, org, 'maskingrule', id, rule.name, rule.managed === true, {
    solutionid: solutionId ?? rule.solution ?? null,
    imported: Boolean(solutionId),
    body: {
      name: rule.name,
      displayname: rule.displayName === undefined ? rule.name : rule.displayName, // null: the file has an emptied one
      description: rule.description ?? null,
      regularexpression: rule.regularExpression,
      maskedcharacter: rule.maskedCharacter,
      ...ownerOf(store, org, 'maskingrule', id, rule, solutionId),
    },
  });
}
// A link whose rule is not known keeps its row, so the column reads null (dataverse-fls.mjs ruleOf) and never clear. It
// replaces no link that the column has.
function importMaskingRuleLink(store, org, solutionId, link) {
  const ofColumn = (row) => key(row.entityname) === link.entity && key(row.attributelogicalname) === link.attribute;
  if (!link.rule && rowsOf(store, 'attributemaskingrule').some(ofColumn)) return;
  const id = importedMaskingId(store, org, 'attributemaskingrule', link.name, solutionId);
  pushSecurityLayer(store, org, 'attributemaskingrule', id, link.name, link.managed === true, {
    solutionid: solutionId ?? link.solution ?? null,
    imported: Boolean(solutionId),
    body: {
      uniquename: link.name,
      entityname: link.entity,
      attributelogicalname: link.attribute,
      maskingruleid: link.rule ? ruleOfLink(store, org, link.rule) : null,
      ...ownerOf(store, org, 'attributemaskingrule', id, link, solutionId),
    },
  });
}
const importedRoleId = (org, role) =>
  key(role.id ?? '') && GUID_RE.test(role.id) ? key(role.id) : roleIdOf(org, role.name);
const importedProfileId = (org, profile) =>
  profile.id && GUID_RE.test(profile.id) ? key(profile.id) : uuidV5(org, `fieldsecurityprofile:${key(profile.name)}`);
/** The roles and profiles that importSolutionSecurity imports, as the solution components addSolutionComponents takes. */
export function securityComponents(organizationId, { securityRoles = [], fieldSecurityProfiles = [] }) {
  const component = (kind, type, id) => ({ kind, logical: kind, name: id, id, type });
  return [
    ...securityRoles.map((role) => component('role', 20, importedRoleId(organizationId, role))),
    ...fieldSecurityProfiles.map((profile) =>
      component('fieldsecurityprofile', 70, importedProfileId(organizationId, profile)),
    ),
  ];
}
// Which solution owns a role or profile is no change of a person: it follows the import also when the rest stays.
function importGranting(store, org, kind, id, definition, solutionId, { row, grants, stated }) {
  const table = securityTableOf(kind);
  const owner = ownerOf(store, org, kind, id, definition, solutionId);
  // An import wins over what a person changed. How a managed one updates a changed component that is managed is not recorded.
  const wins = solutionId && (definition.managed !== true || !isOwned(store, org, kind, id, null));
  pushSecurityLayer(store, org, kind, id, definition.name, definition.managed === true, {
    solutionid: solutionId ?? definition.solution ?? null,
    imported: Boolean(solutionId),
    body: { row: { name: definition.name, description: definition.description ?? null, ...row, ...owner }, grants },
    ...(wins ? { unstated: Object.keys(stated).filter((name) => stated[name] == null) } : {}),
  });
  Object.assign(rowOfId(store, table, id), owner);
}
// The four privileges for SharePoint; one that the ZIP names keeps the depth it has there.
function addSharePointGrants(grants, privileges) {
  for (const name of SHAREPOINT_PRIVILEGES) {
    const found = privileges.get(key(name));
    if (found && !grants.some((grant) => sameId(grant.privilegeid, found.privilegeid)))
      grants.push({ privilegeid: found.privilegeid, mask: DEPTH.Global, ofPlatform: true });
  }
}
function importSecurityRole(store, org, root, role, solutionId, privileges, diagnostics) {
  const grants = [];
  const names = new Map();
  for (const privilege of role.privileges ?? []) {
    const found = privileges.get(key(privilege.name)),
      mask = depthMaskOf(privilege.depth);
    if (!found || mask == null) {
      diagnostics.push({
        code: 'SOLUTION_ROLE_PRIVILEGE_UNKNOWN',
        severity: 'warning',
        role: role.name,
        privilege: privilege.name,
        message: `Role ${role.name}: ${found ? 'depth ' + privilege.depth + ' is not Basic, Local, Deep or Global' : 'privilege ' + privilege.name + ' does not exist in this organization'}; it is not granted.`,
      });
      continue;
    }
    grants.push({ privilegeid: found.privilegeid, mask });
    names.set(found.privilegeid, found.name);
  }
  const id = importedRoleId(org, role);
  // A source puts nothing into its roles. One that ImportSolution brought too keeps what the import put there.
  if (solutionId || layerRecord(store, org, 'securityrole', id)?.imported) addSharePointGrants(grants, privileges);
  importGranting(store, org, 'securityrole', id, role, solutionId, {
    stated: { description: role.description, isinherited: role.isInherited },
    row: {
      isinherited: role.isInherited ?? INHERITED_DEFAULT,
      businessunitid: lookupRow(store, 'businessunit', root),
      organizationid: org,
    },
    // Checked here too, as a role that a person changed does not take the definition.
    grants: grantsByPrivilege(grants, { role, nameOf: ({ privilegeid }) => names.get(privilegeid) ?? privilegeid }),
  });
  if (solutionId) layerRecord(store, org, 'securityrole', id).imported = true;
}
function importSecurityProfile(store, org, solutionId, profile) {
  // The definition replaces the profile's permissions, as a managed import replaces a role's privileges.
  const id = importedProfileId(org, profile);
  importGranting(store, org, 'fieldsecurityprofile', id, profile, solutionId, {
    stated: { description: profile.description },
    grants: statedPermissions(profile.permissions ?? [], id, profile.name),
  });
}

function applicationUser(store, settings, app) {
  return addUser(
    store,
    settings.organizationId,
    uuidV5(settings.organizationId, `systemuser:app:${app.appId}`),
    {
      fullname: app.displayName ?? app.appId,
      applicationid: app.appId,
      azureactivedirectoryobjectid: uuidV5(app.appId, 'sp'),
      domainname: `${app.appId}@${settings.tenantId}`,
      accessmode: ACCESS_MODE.NonInteractive,
    },
    app.roles ?? [],
  );
}

// Same fixed namespace dataverse-settings.mjs uses for its default objectId.
const USER_NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

// A settings user without objectId gets a stable id from the tenant (or organization) GUID and its domain name;
// without a GUID namespace the fixed namespace above is used, so this never throws for a missing GUID.
function interactiveObjectId(settings, user) {
  if (user.objectId) return user.objectId;
  const domain = (user.domainname ?? user.upn ?? '').toLowerCase();
  if (!domain) throw new DataError('A settings user needs an objectId, domainname or upn.', 400, 'InvalidRequest');
  const tenant = settings.tenantId ?? settings.organizationId;
  return GUID_RE.test(tenant ?? '')
    ? uuidV5(tenant, `user:${domain}`)
    : uuidV5(USER_NAMESPACE, `paqvilo-dataverse-user:${domain}`);
}

function interactiveUser(store, settings, user) {
  const oid = interactiveObjectId(settings, user),
    domain = user.domainname ?? user.upn ?? '';
  return addUser(
    store,
    settings.organizationId,
    uuidV5(settings.organizationId, `systemuser:oid:${oid}`),
    {
      fullname: user.fullname ?? user.displayName ?? user.upn ?? oid,
      domainname: domain,
      internalemailaddress: domain,
      azureactivedirectoryobjectid: oid,
      accessmode: user.accessmode ?? ACCESS_MODE.ReadWrite,
      // Entra group object ids; private, not a declared column. Group teams with a matching id make the user a member.
      azureactivedirectorygroupids: user.groups ?? [],
    },
    user.roles ?? [],
  );
}

/** Picker eligibility: an enabled, non-application user with an Entra object id (SYSTEM has none). */
export function isInteractiveUser(row) {
  return Boolean(
    !row.applicationid &&
    row.accessmode !== ACCESS_MODE.NonInteractive &&
    !row.isdisabled &&
    row.azureactivedirectoryobjectid,
  );
}

/**
 * Whether a table has privileges of its own. Tables the standard file marks OwnershipType None (privilege,
 * principalobjectaccess, customeraddress, ...) have none. Platform tables keep theirs: the simulator's modules (custom API,
 * team templates, audit) check them.
 */
export const hasTablePrivileges = (logical, mapping) =>
  standardTableDef(logical)?.ownershipType !== 'None'
    ? !isRoleTemplates(logical, mapping)
    : PLATFORM_TABLES.has(logical);

/** Table list for privilege generation: mapped tables, the ten security tables and schema tables. */
function tableInfo(store, schema) {
  const source = typeof schema === 'function' ? schema() : schema;
  const byName = new Map(Object.values(source?.tables ?? {}).map((t) => [t.logicalName, t]));
  const names = new Set([...Object.keys(store.state.mappings), ...Object.keys(TABLE_DEFS), ...byName.keys()]);
  return [...names]
    .filter(
      (logical) =>
        !INTERSECT_PARENT[logical] &&
        hasTablePrivileges(logical, untrackedMember(store.state.mappings, logical)) &&
        !withoutPrivileges({ ...untrackedMember(store.state.mappings, logical), logicalName: logical }),
    )
    .map((logical) => {
      const mapping = untrackedMember(store.state.mappings, logical),
        meta = mapping?.dataverseMetadata;
      // A table made through the metadata API has no schema entry: its SchemaName is kept on the mapping.
      const table = byName.get(logical) ?? (meta?.schemaName ? { schemaName: meta.schemaName } : undefined);
      return {
        logical,
        own: ownershipOf(logical, byName.get(logical), mapping),
        schemaName: privilegeNounOf(logical, table, mapping),
        created: meta?.createdByMetadataApi === true,
        activity: isActivityOf(logical, table, mapping),
      };
    });
}

// System Customizer sees only the rows it creates in account, contact and the activity tables: Basic there, Global elsewhere.
const CUSTOMIZER_BASIC = new Set(['account', 'contact']);
// The secure configuration table holds a step's secret text and the service endpoint table its keys: only system administrators
// read or write them (Learn: Write a plug-in; ServiceEndpoint).
const ADMIN_ONLY_TABLES = new Set(['sdkmessageprocessingstepsecureconfig', 'serviceendpoint']);
/** Built-in role templates: admins Global on everything; Basic User Basic on user-owned, Global Read on org-owned. */
function templateGrants(p) {
  if (!p.right && SYSTEM_ADMINISTRATOR_ONLY.has(p.name)) return [['System Administrator', DEPTH.Global]];
  if (ADMIN_ONLY_TABLES.has(p.table)) return [['System Administrator', DEPTH.Global]];
  const customizer =
    p.right && (CUSTOMIZER_BASIC.has(p.table) || p.activity || isActivityTable(p.table)) ? DEPTH.Basic : DEPTH.Global;
  const admins = [
    ['System Administrator', DEPTH.Global],
    ['System Customizer', customizer],
  ];
  if (!p.right) return DEFINITION_READS.has(p.name) ? [...admins, ['Basic User', DEPTH.Global]] : admins;
  // Assumed: a table made at run time (metadata API or Solution import) gets the admin and customizer roles only; Basic User needs a grant.
  if (p.created) return admins;
  if (PLATFORM_TABLES.has(p.table)) {
    const depth = PLATFORM_BASIC[p.table]?.[p.right];
    return depth ? [...admins, ['Basic User', depth]] : admins;
  }
  // Basic User depths are a heuristic (Basic on user-owned, Global Read on org-owned), not a documented per-table list.
  if (p.own === 'user') return [...admins, ['Basic User', DEPTH.Basic]];
  // Every share in the organization is listed here, so Basic User gets no Global Read on it.
  return p.right === 'Read' && p.table !== 'principalobjectaccess' ? [...admins, ['Basic User', DEPTH.Global]] : admins;
}

// prvAssignRole gives and takes security roles (recorded 2026-12-23, two runs).
const hasRight = (table, right) =>
  table.own === 'user' || !ORGANIZATION_EXCLUDED.has(right) || (table.logical === 'role' && right === 'Assign');
/** The privileges a table gets: eight for user-owned tables, six for organization-owned ones (no Assign or Share). */
function tablePrivilegesOf(table) {
  return Object.keys(ACCESS_RIGHTS)
    .filter((right) => hasRight(table, right))
    .map((right) => ({
      right,
      name: privilegeName(right, table.schemaName),
      own: table.own,
      table: table.logical,
      created: table.created,
      activity: table.activity,
    }));
}

const roleIdsOf = (organizationId) =>
  Object.fromEntries(ROLE_NAMES.map((role) => [role, roleIdOf(organizationId, role)]));

// The grants of a privilege to the built-in roles with their row ids, kept for the process by organization and privilege
// name together with everything else they follow from: the privilege's id and the facts templateGrants reads. Every seed of
// an organization grants the same privileges (at each start, and again for the tables of a reload), so a later one
// neither weighs the templates nor derives the ids again. Only ids and depths are kept, no row. The map is emptied when
// it holds its bound of organizations.
const grantPlans = new Map(),
  GRANT_PLAN_ORGANIZATIONS = 8;
const samePlanFacts = (plan, id, p) =>
  plan.id === id &&
  plan.right === p.right &&
  plan.own === p.own &&
  plan.table === p.table &&
  plan.created === p.created &&
  plan.activity === p.activity;
function grantPlan(org, roleIds, id, p) {
  let plans = grantPlans.get(org);
  if (!plans) {
    if (grantPlans.size >= GRANT_PLAN_ORGANIZATIONS) grantPlans.clear();
    plans = new Map();
    grantPlans.set(org, plans);
  }
  const known = plans.get(p.name);
  if (known && samePlanFacts(known, id, p)) return known;
  const grants = templateGrants(p).map(([role, depth]) => {
    const grantId = uuidV5(roleIds[role], id);
    return { role, depth, id: grantId, key: key(grantId) };
  });
  const { right, own, table, created, activity } = p;
  const plan = { id, right, own, table, created, activity, key: key(id), grants };
  plans.set(p.name, plan);
  return plan;
}

// Insert-only: privileges and role grants that already exist are left as they are, so this is idempotent.
function grantPrivileges(store, org, privileges, { seeding = false } = {}) {
  // An imported privilege carries its native row id. Beside such a list, what Mirage seeds for its own tables works here but is
  // no privilege of the organization: `localonly` (private, not a declared column) keeps it out of native counts and lists.
  const localonly = seeding && rowsOf(store, 'privilege').some((row) => row.privilegerowid);
  const roleIds = roleIdsOf(org);
  const ids = privileges.map((p) => privilegeId(org, p.name, store));
  // A role's row does not change while its grants are written: its reference is read at the first grant that names it
  // (a missing role is refused there) and every grant row gets a copy of its own.
  const roleRefs = new Map();
  const roleRef = (role) => {
    if (!roleRefs.has(role)) roleRefs.set(role, lookupRow(store, 'role', roleIds[role]));
    return { ...roleRefs.get(role) };
  };
  for (const [at, p] of privileges.entries()) {
    const id = ids[at],
      userOwned = p.own === 'user',
      plan = grantPlan(org, roleIds, id, p);
    insertMissing(
      store,
      rowsOf(store, 'privilege'),
      'privilegeid',
      {
        privilegeid: id,
        name: p.name,
        accessright: p.right ? ACCESS_RIGHTS[p.right] : 0,
        canbebasic: userOwned,
        canbelocal: userOwned,
        canbedeep: userOwned,
        canbeglobal: true,
        canbeentityreference: false,
        canbeparententityreference: false,
        canberecordfilter: false,
        ...(localonly ? { localonly } : {}),
      },
      plan.key,
    );
    grantToRoles(store, id, plan.grants, roleRef);
  }
}
// The role grants of one privilege, whose row exists. The privilege's reference is read once, as each grant would read it.
function grantToRoles(store, id, grants, roleRef) {
  if (!grants.length) return;
  const rows = rowsOf(store, 'roleprivileges');
  let privilegeRef;
  for (const grant of grants) {
    const roleid = roleRef(grant.role);
    privilegeRef ??= lookupRow(store, 'privilege', id);
    insertMissing(
      store,
      rows,
      'roleprivilegeid',
      { roleprivilegeid: grant.id, roleid, privilegeid: { ...privilegeRef }, privilegedepthmask: grant.depth },
      grant.key,
    );
  }
}

// The roles, field security profiles and masking rules of the Solution sources (buildSolutionSchema).
function seedSolutionSecurity(store, org, source) {
  if (!hasSolutionSecurity(source)) return;
  let dataverse = store.state.dataverse;
  if (dataverse == null) {
    dataverse = {};
    store.state.dataverse = dataverse;
  }
  dataverse.securityDiagnostics = importSolutionSecurity(store, org, source);
}

/**
 * What a start takes from changed Solution sources, for a reload of them (`source` is the schema that comes into force): the
 * privileges of the tables that are new, and the roles, profiles and masking rules. The users, the built-in roles and the
 * privileges that a person took from them stay as they are until a start.
 */
export function refreshSolutionSecurity(store, organizationId, source) {
  return store.transact(() =>
    withSeedIndexes(store, () => {
      const known = new Set(rowsOf(store, 'privilege').map((row) => key(row.name)));
      const added = tableInfo(store, source)
        .flatMap(tablePrivilegesOf)
        .filter(({ name }) => !known.has(key(name)));
      grantPrivileges(store, organizationId, added, { seeding: true });
      seedSolutionSecurity(store, organizationId, source);
    }),
  );
}

function seedSecurity(store, settings, schema) {
  const org = settings.organizationId,
    root = rootId(org),
    name = settings.friendlyName ?? settings.uniqueName;
  seedMappings(store);
  // At a later start this row only lends the stored one its columns (withSeededOrganization), so it takes no version.
  insertMissing(null, rowsOf(store, 'organization'), 'organizationid', {
    organizationid: org,
    name,
    uniquename: settings.uniqueName,
    friendlyname: name,
    hierarchysecurityenabled: settings.hierarchySecurity?.enabled === true,
    hierarchysecuritydepth: settings.hierarchySecurity?.depth ?? DEFAULT_HIERARCHY_DEPTH,
    isauditenabled: settings.auditing === true,
    isduplicatedetectionenabled: settings.duplicateDetection !== false,
    localeid: settings.localeId ?? 1033,
    languagecode: settings.localeId ?? 1033,
    // The full name order (dataverse-person-name.mjs); the observed environment reports 1, First Name.
    fullnameconventioncode: 1,
  });
  insertMissing(store, rowsOf(store, 'businessunit'), 'businessunitid', {
    businessunitid: root,
    name: settings.uniqueName,
    parentbusinessunitid: null,
    organizationid: lookupRow(store, 'organization', org),
  });
  // A business unit's default owner team carries the unit's name. A unit has one: a supplied default team of the root unit
  // stands for it (live operations-actions setup.team answers one).
  const suppliedDefault = rowsOf(store, 'team').some(
    (t) => t.isdefault === true && sameId(refId(t.businessunitid), root),
  );
  if (!suppliedDefault)
    insertMissing(store, rowsOf(store, 'team'), 'teamid', {
      teamid: uuidV5(root, 'team:default'),
      name: settings.uniqueName,
      teamtype: 0,
      membershiptype: 0,
      isdefault: true,
      systemmanaged: false,
      businessunitid: lookupRow(store, 'businessunit', root),
      organizationid: lookupRow(store, 'organization', org),
    });
  // The organization's base currency: money columns report it as _transactioncurrencyid_value.
  insertMissing(store, rowsOf(store, 'transactioncurrency'), 'transactioncurrencyid', {
    transactioncurrencyid: baseCurrencyId(org),
    currencyname: 'Base currency',
    isocurrencycode: settings.currencyCode ?? 'USD',
    currencysymbol: settings.currencySymbol ?? '$',
    currencyprecision: 2,
    exchangerate: 1,
    organizationid: lookupRow(store, 'organization', org),
  });
  const roleIds = {};
  for (const role of ROLE_NAMES) {
    roleIds[role] = roleIdOf(org, role);
    if (isRoleTemplates('roletemplate', store.state.mappings.roletemplate))
      insertMissing(store, rowsOf(store, 'roletemplate'), 'roletemplateid', {
        roletemplateid: ROLE_TEMPLATES[role],
        name: role,
      });
    insertMissing(store, rowsOf(store, 'role'), 'roleid', {
      roleid: roleIds[role],
      name: role,
      businessunitid: lookupRow(store, 'businessunit', root),
      organizationid: org,
      isinherited: 1,
    });
    // Also for the row of a role that a data pack brings.
    const row = rowOf(store, 'role', roleIds[role]);
    if (row.roletemplateid === undefined)
      row.roletemplateid = { id: ROLE_TEMPLATES[role], logical_name: 'roletemplate' };
  }
  const privileges = GLOBAL_PRIVILEGES.map((name) => ({ right: null, name, own: null }));
  for (const table of tableInfo(store, schema)) privileges.push(...tablePrivilegesOf(table));
  grantPrivileges(store, org, privileges, { seeding: true });
  // Before any user names them.
  seedSolutionSecurity(store, org, typeof schema === 'function' ? schema() : schema);
  // SYSTEM runs internal reads that need no caller privilege (dataverse-security-messages.mjs), so it holds System Administrator.
  const systemUserId = addUser(
    store,
    org,
    uuidV5(org, 'systemuser:SYSTEM'),
    { fullname: 'SYSTEM', accessmode: ACCESS_MODE.NonInteractive },
    ['System Administrator'],
  );
  const userIds = {};
  for (const app of settings.applications ?? []) userIds[app.appId] = applicationUser(store, settings, app);
  for (const user of settings.users ?? [])
    userIds[interactiveObjectId(settings, user)] = interactiveUser(store, settings, user);
  restoreUserCalendars(store, org);
  return { organizationId: org, rootBusinessUnitId: root, systemUserId, roleIds, userIds };
}

/** Seeds the security tables. Async because store.transact is queued. */
export function ensureSecurityModel(store, settings, { schema } = {}) {
  return store.transact(() => {
    if (!GUID_RE.test(settings?.organizationId ?? ''))
      throw new DataError('A GUID organizationId is required.', 400, 'InvalidRequest');
    return withSeedIndexes(store, () => seedSecurity(store, settings, schema));
  });
}

/**
 * Seeded rows (presets, data packs, imported states) bypass the create pipeline, where Dataverse records who created a
 * row and, on a user- or team-owned table, its owner and the owner's business unit (OwnerId is SystemRequired). Rows that
 * lack them get what an internal create gets here: the organization's SYSTEM user (createInternal without a caller) and its
 * business unit. Only columns the table declares are filled: createdby/modifiedby, and the owner columns on user- and
 * team-owned tables. Values a row carries are kept. Idempotent; returns the number of rows changed.
 */
export function stampSeededOwnership(store, settings, { schema } = {}) {
  return store.transact(() => {
    const org = key(settings?.organizationId);
    const systemId = uuidV5(org, 'systemuser:SYSTEM');
    if (!rowOf(store, 'systemuser', systemId)) return 0;
    const user = lookupRow(store, 'systemuser', systemId);
    const owner = ownerColumns(store, { id: systemId, logical_name: 'systemuser' });
    let changed = 0;
    for (const { logical, own } of tableInfo(store, schema)) {
      // Looking hands no table out (state-tracking.mjs): only one with a row to fill counts as taken by this transaction.
      const rows = untrackedMember(store.state.tables, logical);
      if (TABLE_DEFS[logical] || !rows?.length) continue;
      const columns = seededOwnershipColumns(store, schema, logical, own);
      if (!columns) continue;
      if (rows.some((row) => lacksSeededOwnership(row, columns, user, owner)))
        changed += stampSeededRows(store.state.tables[logical], columns, user, owner);
    }
    return changed;
  });
}

// The creator and owner columns stampSeededOwnership fills on a table's rows; null when the table gets none.
function seededOwnershipColumns(store, schema, logical, own) {
  // Only columns the table declares (mapping fields or field metadata, Solution attributes): a seeded row never gains
  // a column its table does not have.
  const mapping = untrackedMember(store.state.mappings, logical);
  // The simulated platform's own tables (dataverseOnly stand-ins: message catalogue, solutions, processes, custom
  // APIs) are seeded by the runtime, not by a dataset; a table made through the metadata API is a business table.
  if (mapping?.dataverseOnly === true && mapping.dataverseMetadata?.createdByMetadataApi !== true) return null;
  const attributes = (typeof schema === 'function' ? schema() : schema)?.tables?.[logical]?.attributes;
  const declared = (name) =>
    [mapping?.fields, mapping?.fieldMetadata, attributes].some((columns) => columns && Object.hasOwn(columns, name));
  const [created, modified] = [declared('createdby'), declared('modifiedby')];
  const ownedRow = own === 'user' && declared('ownerid');
  if (!created && !modified && !ownedRow) return null;
  return { created, modified, ownedRow, declared };
}

// The columns one seeded row lacks, with the values an internal create gives them.
function missingSeededOwnership(row, { created, modified, ownedRow, declared }, user, owner) {
  const missing = {};
  if (created && row.createdby == null) missing.createdby = user;
  if (modified && row.modifiedby == null) missing.modifiedby = user;
  // ownerid decides the owner columns as one: a row that names its owner keeps its own owning columns.
  if (ownedRow && row.ownerid == null)
    for (const [name, value] of Object.entries(owner)) if (name === 'ownerid' || declared(name)) missing[name] = value;
  return missing;
}

const lacksSeededOwnership = (row, ...seeded) =>
  Boolean(row) && typeof row === 'object' && Object.keys(missingSeededOwnership(row, ...seeded)).length > 0;

// Fills the missing creator and owner columns of a table's rows in place; returns the number of rows changed.
function stampSeededRows(rows, columns, user, owner) {
  let changed = 0;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!lacksSeededOwnership(row, columns, user, owner)) continue;
    rows[index] = { ...row, ...structuredClone(missingSeededOwnership(row, columns, user, owner)) };
    changed++;
  }
  return changed;
}

/**
 * Gives a table created after seeding its standard privileges and role grants. Idempotent. The table must have a mapping
 * (or appear in the schema) and the security model must already be seeded.
 */
export function seedTablePrivileges(store, settings, logical, { schema } = {}) {
  return store.transact(() => grantTablePrivileges(store, settings.organizationId, logical, { schema }));
}

/** Synchronous: the caller's transaction (createTable, the Solution import) grants them, so a table is never without them. */
export function grantTablePrivileges(store, organizationId, logical, { schema } = {}) {
  const table = tableInfo(store, schema).find((t) => t.logical === logical);
  if (!table) throw new DataError(`${logical} is not a known table.`, 404, 'NotFound');
  const privileges = tablePrivilegesOf(table);
  withSeedIndexes(store, () => grantPrivileges(store, organizationId, privileges));
  return privileges.map((p) => p.name);
}

/** Removes a table's privileges and the role grants on them. Call before its mapping is deleted (the names come from the mapping). */
export function revokeTablePrivileges(store, organizationId, logical) {
  const table = tableInfo(store).find((t) => t.logical === logical);
  if (!table) return;
  const ids = new Set(tablePrivilegesOf(table).map((p) => privilegeId(organizationId, p.name, store)));
  removeWhere(rowsOf(store, 'roleprivileges'), (g) => ids.has(key(refId(g.privilegeid))));
  removeWhere(rowsOf(store, 'privilege'), (p) => ids.has(key(p.privilegeid)));
}

/**
 * Creates or updates an application user and links its roles (names or role GUIDs). Returns systemuserid.
 * `tracked: true` is for a caller that knows the user does not exist yet: the rollback backup then copies only the
 * tables this reaches (DataStore#transact) instead of the whole state. A call that may change nothing keeps the default.
 */
export function createApplicationUser(store, settings, app, { tracked = false } = {}) {
  const create = () => applicationUser(store, settings, app);
  return tracked ? store.transact(create, { tracked: true }) : store.transact(create);
}

/**
 * Applies the corrections of application users that `plans` hold (corrections-roles.mjs), after it took back those of an
 * earlier start: the state remembers them in dataverse.correctedUserRoles.
 */
export function correctUserRoles(store, plans) {
  const links = (userId) => rowsOf(store, 'systemuserroles').filter((row) => sameId(refId(row.systemuserid), userId));
  const users = {
    find: (name) =>
      rowsOf(store, 'systemuser')
        .filter((row) => row.applicationid)
        .filter((row) => [row.applicationid, row.fullname].some((value) => key(value) === key(name)))
        .map((row) => ({ id: key(row.systemuserid), name: row.fullname })),
    roles: () => rowsOf(store, 'role').map((row) => ({ id: key(row.roleid), name: row.name })),
    held: (userId) => links(userId).map((row) => key(refId(row.roleid))),
    change(userId, { added, removed }) {
      if (!rowOf(store, 'systemuser', userId)) return;
      const rows = rowsOf(store, 'systemuserroles');
      removeWhere(rows, (row) => sameId(refId(row.systemuserid), userId) && removed.includes(key(refId(row.roleid))));
      seedRows.delete(rows); // the seed index no longer matches the rewritten rows
      for (const roleId of added) if (rowOf(store, 'role', roleId)) linkRole(store, userId, roleId);
    },
  };
  const { correctedUserRoles, ...dataverse } = store.state.dataverse ?? {};
  const kept = correctApplicationUsers(plans, users, correctedUserRoles);
  if (kept.length || correctedUserRoles)
    store.state.dataverse = kept.length ? { ...dataverse, correctedUserRoles: kept } : dataverse;
}

export function assignRoles(store, { systemuserid, roleIds = [] }) {
  return store.transact(() => {
    for (const roleId of roleIds) linkRole(store, systemuserid, roleId);
    return { systemuserid, roleIds };
  });
}

const ALL_RIGHTS = Object.values(ACCESS_RIGHTS).reduce((mask, right) => mask | right, 0);

/** 'ReadAccess, WriteAccess' or a positive integer made of known bits -> AccessRights mask; throws on an unknown name or bit, or an empty list. */
export function parseAccessMask(value) {
  const invalid = (text) =>
    new DataError(`Invalid access mask ${text}.`, 400, 'InvalidRequest', { innerCode: '0x80040203' });
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value > 0 && value <= ALL_RIGHTS && (value & ~ALL_RIGHTS) === 0) return value;
    throw invalid(value);
  }
  let mask = 0;
  for (const name of String(value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)) {
    const right = ACCESS_RIGHTS[name.replace(/Access$/, '')];
    if (!right || name === 'None')
      throw new DataError(`Invalid access right '${name}'.`, 400, 'InvalidRequest', { innerCode: '0x80040203' });
    mask |= right;
  }
  if (!mask) throw invalid(`'${value ?? ''}'`);
  return mask;
}

const shareOf = (store, target, principal) =>
  rowsOf(store, 'principalobjectaccess').find(
    (r) =>
      sameId(r.objectid, target.id) &&
      key(r.objecttypecode) === key(target.logical) &&
      sameId(refId(r.principalid), principal.id),
  );

/**
 * Share `target` ({ logical, id }) with `principal` ({ id, logical_name: systemuser | team }) at `mask`.
 * GrantAccess ORs the mask into an existing share; ModifyAccess (replace) sets it.
 */
// Share rows change through the store's row operations, so a share is an incremental (journaled) write
// that advances only the principalobjectaccess revision: the security index keeps everything but its shares.
export function grantAccess(store, share, options) {
  return store.transact(() => grantAccessNow(store, share, options), { incremental: true });
}

/** grantAccess inside the caller's own transaction (a plug-in's SDK GrantAccess/ModifyAccess, plugin-platform-messages.mjs). */
export function grantAccessNow(store, { target, principal, mask }, { replace = false } = {}) {
  const existing = shareOf(store, target, principal);
  if (existing) {
    const rows = rowsOf(store, 'principalobjectaccess');
    store.mutateRow('principalobjectaccess', rows, rows.indexOf(existing), {
      accessrightsmask: replace ? mask : Number(existing.accessrightsmask) | mask,
    });
    cascadeShare(store, target, principal, 'share');
    return existing;
  }
  const logical = key(principal.logical_name) === 'team' ? 'team' : 'systemuser';
  const row = {
    principalobjectaccessid: uuidV5(target.id, `share:${logical}:${principal.id}`),
    principalid: lookupRow(store, logical, principal.id),
    objectid: String(target.id).toLowerCase(),
    objecttypecode: target.logical,
    accessrightsmask: mask,
    inheritedaccessrightsmask: 0,
  };
  store.insertRow('principalobjectaccess', rowsOf(store, 'principalobjectaccess'), row);
  cascadeShare(store, target, principal, 'share');
  return row;
}

export const modifyAccess = (store, args) => grantAccess(store, args, { replace: true });

export function revokeAccess(store, share) {
  return store.transact(() => revokeAccessNow(store, share), { incremental: true });
}

/** revokeAccess inside the caller's own transaction. A share that also carries inherited access keeps that part. */
export function revokeAccessNow(store, { target, principal }) {
  const rows = rowsOf(store, 'principalobjectaccess');
  const existing = shareOf(store, target, principal),
    index = rows.indexOf(existing);
  if (index >= 0) {
    if (Number(existing.inheritedaccessrightsmask ?? 0))
      store.mutateRow('principalobjectaccess', rows, index, { accessrightsmask: 0 });
    else store.removeRow('principalobjectaccess', rows, index);
    cascadeShare(store, target, principal, 'unshare');
  }
  return index >= 0;
}

// Cascaded access (Microsoft Learn "Configure table relationship cascading behavior"): the rows that reference a row
// through a one-to-many relationship whose action cascades (Cascade: every child, Active: statecode 0, UserOwned: owned
// by the parent's owner) inherit its access as principalobjectaccess.inheritedaccessrightsmask, beside any direct share.
// Share and Unshare pass a principal's access on; Reparent gives a re-parented row the access of its new parent (its
// owner and the principals it is shared with). The relationship rules allow one cascading parent per row.
// ponytail: the children's own GrantAccess/RevokeAccess pipelines are not run (native cascade pipelines are uncaptured).
const CASCADING = new Set(['Cascade', 'Active', 'UserOwned']);
// The rights a reparent cascade carries (every AccessRights value but Create, Learn "About the reparent action").
const INHERITABLE = Object.values(ACCESS_RIGHTS).reduce((mask, right) => mask | right, 0) & ~ACCESS_RIGHTS.Create;
const effectiveShareMask = (row) =>
  row ? Number(row.accessrightsmask ?? 0) | Number(row.inheritedaccessrightsmask ?? 0) : 0;

/** The rows referencing `target` ({ logical, id }) through relationships whose `action` cascade applies. */
function cascadedChildren(store, target, action) {
  let mapping;
  try {
    mapping = store.resolveMapping(target.logical);
  } catch {
    return [];
  }
  const parent = store.tableRows(mapping.logicalName).find((row) => sameId(row[mapping.idColumn], target.id));
  if (!parent) return [];
  const children = [];
  for (const reference of store.referencesTo(mapping.logicalName, { admin: true })) {
    const behaviour = cascadeAction(reference.cascade, action);
    const linked = refId(parent[reference.targetColumn ?? mapping.idColumn]);
    if (!CASCADING.has(behaviour) || linked == null) continue;
    const childMapping = store.resolveMapping(reference.entity);
    for (const child of store.tableRows(reference.entity)) {
      if (!cascadedChildMatches(child, reference, mapping, linked, behaviour, parent)) continue;
      children.push({ logical: childMapping.logicalName, id: child[childMapping.idColumn] });
    }
  }
  return children;
}
function cascadedChildMatches(child, reference, mapping, linked, behaviour, parent) {
  const link = child[reference.column];
  if (link && typeof link === 'object' && link.logical_name && link.logical_name !== mapping.logicalName) return false;
  // A multi-table lookup names its table: a bare id references none.
  if (reference.polymorphic && !link?.logical_name) return false;
  if (refId(link) == null || !sameId(refId(link), linked)) return false;
  if (behaviour === 'Active' && Number(child.statecode?.value ?? child.statecode ?? 0) !== 0) return false;
  if (behaviour === 'UserOwned' && !sameId(refId(child.ownerid), refId(parent.ownerid))) return false;
  return true;
}

/** Sets the access `principal` inherits on `target`; 0 removes it (and the row when no direct share remains). */
function setInheritedAccess(store, target, principal, mask) {
  const rows = rowsOf(store, 'principalobjectaccess');
  const existing = shareOf(store, target, principal);
  if (existing) {
    if (Number(existing.inheritedaccessrightsmask ?? 0) === mask) return;
    if (!mask && !Number(existing.accessrightsmask ?? 0))
      store.removeRow('principalobjectaccess', rows, rows.indexOf(existing));
    else store.mutateRow('principalobjectaccess', rows, rows.indexOf(existing), { inheritedaccessrightsmask: mask });
    return;
  }
  if (!mask) return;
  const logical = key(principal.logical_name) === 'team' ? 'team' : 'systemuser';
  store.insertRow('principalobjectaccess', rows, {
    principalobjectaccessid: uuidV5(target.id, `share:${logical}:${principal.id}`),
    principalid: lookupRow(store, logical, principal.id),
    objectid: String(target.id).toLowerCase(),
    objecttypecode: target.logical,
    accessrightsmask: 0,
    inheritedaccessrightsmask: mask,
  });
}

/** Share/Unshare cascade: the children of `target` inherit what `principal` now holds on it, recursively. */
function cascadeShare(store, target, principal, action, visited = new Set([key(target.id)])) {
  const mask = effectiveShareMask(shareOf(store, target, principal));
  for (const child of cascadedChildren(store, target, action)) {
    if (visited.has(key(child.id))) continue;
    visited.add(key(child.id));
    setInheritedAccess(store, child, principal, mask);
    cascadeShare(store, child, principal, action, visited);
  }
}

/**
 * Reparent cascade: `target` ({ logical, id }) now references `parent` ({ logical, id }, or null): its inherited access
 * becomes the new parent's (the owner with the inheritable rights, each share at its effective mask), and its own
 * reparent-cascading children follow it. Runs inside the caller's transaction.
 */
export function reparentAccess(store, target, parent, visited = new Set([key(target.id)])) {
  const granted = new Map();
  if (parent) collectParentAccess(store, parent, granted);
  removeStaleInheritedAccess(store, target, granted);
  applyInheritedAccess(store, target, granted);
  for (const child of cascadedChildren(store, target, 'reparent')) {
    if (visited.has(key(child.id))) continue;
    visited.add(key(child.id));
    reparentAccess(store, child, target, visited);
  }
}
function collectParentAccess(store, parent, granted) {
  const parentMapping = store.resolveMapping(parent.logical),
    parentRow = store
      .tableRows(parentMapping.logicalName)
      .find((row) => sameId(row[parentMapping.idColumn], parent.id));
  const owner = parentRow?.ownerid;
  if (refId(owner) != null && ['systemuser', 'team'].includes(owner.logical_name ?? 'systemuser'))
    granted.set(key(refId(owner)), {
      principal: { id: refId(owner), logical_name: owner.logical_name ?? 'systemuser' },
      mask: INHERITABLE,
    });
  for (const share of rowsOf(store, 'principalobjectaccess'))
    if (sameId(share.objectid, parent.id) && key(share.objecttypecode) === key(parentMapping.logicalName)) {
      const id = key(refId(share.principalid)),
        mask = effectiveShareMask(share) | (granted.get(id)?.mask ?? 0);
      granted.set(id, {
        principal: { id: refId(share.principalid), logical_name: share.principalid?.logical_name ?? 'systemuser' },
        mask,
      });
    }
}
function removeStaleInheritedAccess(store, target, granted) {
  /* NOSONAR */ for (const share of [...rowsOf(store, 'principalobjectaccess')])
    if (
      sameId(share.objectid, target.id) &&
      key(share.objecttypecode) === key(target.logical) &&
      Number(share.inheritedaccessrightsmask ?? 0) &&
      !granted.has(key(refId(share.principalid)))
    )
      setInheritedAccess(
        store,
        target,
        { id: refId(share.principalid), logical_name: share.principalid?.logical_name ?? 'systemuser' },
        0,
      );
}
function applyInheritedAccess(store, target, granted) {
  for (const { principal, mask } of granted.values()) setInheritedAccess(store, target, principal, mask);
}

// Derived indexes per store: the principal/role/privilege part is rebuilt only when one of its tables
// commits a change (store.tablesRevision), the share part only when principalobjectaccess does.
const indexes = new WeakMap();
const CORE_TABLES = Object.freeze([
  'systemuser',
  'team',
  'role',
  'privilege',
  'roleprivileges',
  'systemuserroles',
  'teammembership',
  'teamroles',
  'businessunit',
  'organization',
]);
const SHARE_TABLES = Object.freeze(['principalobjectaccess']);
// Stores without per-table counters (older embedders) fall back to the whole-data revision.
const revisionOf = (store, tables) =>
  typeof store.tablesRevision === 'function'
    ? `${store.tablesRevision(tables)}.${store.state.dataverse?.organizationId ?? ''}`
    : store.dataRevision();

function buildShares(store) {
  const shares = new Map(),
    rows = store.tableRows('principalobjectaccess', { readOnly: true });
  countWork(store, 'rowsVisited', rows.length);
  for (const s of rows) {
    const k = key(s.objectid);
    if (!shares.has(k)) shares.set(k, []);
    // Inherited (cascaded) access counts beside the direct share.
    shares.get(k).push({ principal: key(refId(s.principalid)), mask: effectiveShareMask(s) });
  }
  return shares;
}

// Privilege names compare by this key. The seeding writes some privileges under a second spelling (the lower-case table part of
// the miscellaneous list), and the access check derives the camel-case one; both name the same privilege.
const privilegeKey = (name) => String(name ?? '').toLowerCase();
// Every seeded spelling of a privilege name, as the index holds them under the key.
const spellingsOf = (idx, name) => idx.spellings.get(privilegeKey(name)) ?? [];

// The privilege depths a principal holds, enumerated by seeded name. get and has take any spelling, so a derived name answers
// whichever spelling the role was granted, with the deepest grant among that privilege's spellings.
class PrivilegeDepths extends Map {
  #folded = new Map();
  constructor(entries = []) {
    super(entries);
    for (const [name, depth] of this) {
      const k = privilegeKey(name);
      this.#folded.set(k, Math.max(this.#folded.get(k) ?? depth, depth));
    }
  }
  get(name) {
    return this.#folded.get(privilegeKey(name));
  }
  has(name) {
    return this.#folded.has(privilegeKey(name));
  }
}

function buildIndex(store) {
  const idx = {
    users: new Map(),
    teamRows: new Map(),
    byOid: new Map(),
    byApp: new Map(),
    byDomain: new Map(),
    roles: new Map(),
    privNames: new Map(),
    localPrivileges: new Set(),
    spellings: new Map(),
    grants: new Map(),
    direct: new Map(),
    teams: new Map(),
    teamRoles: new Map(),
    children: new Map(),
    roleSets: new Map(),
    grantSets: new Map(),
    chains: new Map(),
    // Manager hierarchy: the direct reports of each user, and per manager the reports it reaches.
    reports: new Map(),
    managed: new Map(),
    shares: new Map(),
    // Record filters are read from the store when a record-filter grant admits a row (record-filter.mjs).
    store,
  };
  const add = (map, k, v) => {
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(v);
  };
  indexUsers(store, idx);
  indexTeamsAndRoles(store, idx);
  indexPrivilegesAndGrants(store, idx, add);
  indexDirectRolesAndMemberships(store, idx, add);
  // Group teams (type 2 security or 3 office group) have members derived from the user's Entra group ids, not from teammembership rows.
  indexGroupMemberships(store, idx, add);
  for (const t of store.tableRows('teamroles', { readOnly: true }))
    add(idx.teamRoles, key(refId(t.teamid)), key(refId(t.roleid)));
  indexBusinessUnitChildren(store, idx, add);
  for (const [id, user] of idx.users) {
    const manager = key(refId(user.parentsystemuserid));
    if (manager) add(idx.reports, manager, id);
  }
  idx.hierarchy = hierarchySecurityOf(organizationRecord(store));
  return idx;
}
// The hierarchical security model of the organization row. The hierarchysecurity* columns are the ones that state files written
// before the platform's columns were read hold. The position model excludes the manager model and is not simulated.
function hierarchySecurityOf(org) {
  const enabled = org?.ishierarchicalsecuritymodelenabled ?? org?.hierarchysecurityenabled,
    depth = Number(org?.maxdepthforhierarchicalsecuritymodel ?? org?.hierarchysecuritydepth);
  return {
    enabled: enabled === true && org.usepositionhierarchy !== true,
    depth: Number.isInteger(depth) && depth > 0 ? depth : DEFAULT_HIERARCHY_DEPTH,
  };
}
function indexUsers(store, idx) {
  for (const u of store.tableRows('systemuser')) {
    idx.users.set(key(u.systemuserid), u);
    if (u.azureactivedirectoryobjectid) idx.byOid.set(key(u.azureactivedirectoryobjectid), u);
    if (u.applicationid) idx.byApp.set(key(u.applicationid), u);
    if (u.domainname) idx.byDomain.set(key(u.domainname), u);
  }
}
function indexTeamsAndRoles(store, idx) {
  for (const t of store.tableRows('team')) idx.teamRows.set(key(t.teamid), t);
  for (const r of store.tableRows('role')) idx.roles.set(key(r.roleid), r);
}
// Only values of these rows are kept, not the rows: a transaction does not take the tables for the index.
function indexPrivilegesAndGrants(store, idx, add) {
  for (const p of store.tableRows('privilege', { readOnly: true })) {
    idx.privNames.set(key(p.privilegeid), p.name);
    if (p.localonly) idx.localPrivileges.add(key(p.privilegeid));
    add(idx.spellings, privilegeKey(p.name), p.name);
  }
  for (const g of store.tableRows('roleprivileges', { readOnly: true }))
    add(idx.grants, key(refId(g.roleid)), {
      privilegeId: key(refId(g.privilegeid)),
      mask: Number(g.privilegedepthmask),
      recordFilterId: key(refId(g.recordfilterid)) || null,
    });
}
function indexDirectRolesAndMemberships(store, idx, add) {
  for (const a of store.tableRows('systemuserroles', { readOnly: true }))
    add(idx.direct, key(refId(a.systemuserid)), key(refId(a.roleid)));
  for (const m of store.tableRows('teammembership', { readOnly: true }))
    add(idx.teams, key(refId(m.systemuserid)), key(refId(m.teamid)));
}
/* NOSONAR */ function indexGroupMemberships(store, idx, add) {
  const groupTeams = new Map();
  for (const t of store.tableRows('team')) {
    if (Number(t.teamtype) >= 2 && t.azureactivedirectoryobjectid)
      add(groupTeams, key(t.azureactivedirectoryobjectid), key(t.teamid));
  }
  for (const u of store.tableRows('systemuser')) {
    for (const groupId of u.isdisabled === true ? [] : (u.azureactivedirectorygroupids ?? [])) {
      for (const teamId of groupTeams.get(key(groupId)) ?? []) {
        if (!(idx.teams.get(key(u.systemuserid)) ?? []).includes(teamId)) add(idx.teams, key(u.systemuserid), teamId);
      }
    }
  }
}
function indexBusinessUnitChildren(store, idx, add) {
  for (const b of store.tableRows('businessunit')) {
    if (refId(b.parentbusinessunitid)) add(idx.children, key(refId(b.parentbusinessunitid)), key(b.businessunitid));
  }
}

/** Rights shared with the user directly or through a team membership, as an AccessRights mask. */
function sharedMask(idx, uid, rowId) {
  const shares = idx.shares.get(key(rowId));
  if (!shares) return 0;
  const principals = new Set([uid, ...teamsOf(idx, uid)]);
  let mask = 0;
  for (const share of shares) if (principals.has(share.principal)) mask |= share.mask;
  return mask;
}

/** Whether a share gives the user `right` on the row, keyed by `idColumn`. */
function sharedWith(idx, uid, row, idColumn, right) {
  return (
    idx.shares.size > 0 && row[idColumn] != null && (sharedMask(idx, uid, row[idColumn]) & ACCESS_RIGHTS[right]) !== 0
  );
}

function indexOf(store) {
  const core = revisionOf(store, CORE_TABLES),
    shares = revisionOf(store, SHARE_TABLES);
  let hit = indexes.get(store);
  if (hit?.core !== core) {
    hit = { core, shares: null, idx: buildIndex(store) };
    indexes.set(store, hit);
  }
  if (hit.shares !== shares) {
    hit.idx.shares = buildShares(store);
    hit.shares = shares;
  }
  return hit.idx;
}

const teamsOf = (idx, uid) => idx.teams.get(uid) ?? [];

/** Role ids of the user's direct roles and of the teams it belongs to. */
function rolesOf(idx, uid) {
  if (!idx.roleSets.has(uid)) {
    const set = new Set(idx.direct.get(uid) ?? []);
    for (const team of teamsOf(idx, uid)) for (const role of idx.teamRoles.get(team) ?? []) set.add(role);
    idx.roleSets.set(uid, set);
  }
  return idx.roleSets.get(uid);
}

// Whether a role gives team privileges only (isinherited 0): its privileges reach team-owned rows and are not the members' own.
const servesTeamOnly = (idx, roleId) => Number(idx.roles.get(roleId)?.isinherited ?? 1) === 0;

/**
 * Adds the grants a team's own roles give (privilege name -> { id, bu, depth, teamOnly, teamRows }) to `into`. Members and the
 * team subject share it. `teamRows`: a grant of team privileges only that reaches the team's rows alone. That is Basic; at
 * every other depth such a grant reaches what one with member inheritance does (recorded 2026-12-23, two runs).
 */
function teamGrants(idx, teamId, into) {
  const bu = key(refId(idx.teamRows.get(teamId)?.businessunitid));
  for (const role of idx.teamRoles.get(teamId) ?? []) {
    const teamOnly = servesTeamOnly(idx, role);
    for (const g of idx.grants.get(role) ?? []) {
      const name = idx.privNames.get(g.privilegeId);
      if (!name) continue;
      if (!into.has(name)) into.set(name, []);
      const teamRows = teamOnly && (g.mask === DEPTH.Basic || g.mask === RECORD_FILTER_DEPTH);
      into.get(name).push({ id: teamId, bu, depth: g.mask, teamOnly, teamRows, recordFilterId: g.recordFilterId });
    }
  }
  return into;
}

/**
 * Privilege grants of a user, kept apart by source. direct: privilege name -> highest depth mask over the
 * user's direct roles. team: privilege name -> one entry per team grant ({ id, bu, depth }), where bu is the team's business unit.
 */
function grantsOf(idx, uid) {
  if (!idx.grantSets.has(uid)) {
    const direct = new Map(),
      team = new Map(),
      filtered = new Map();
    for (const role of idx.direct.get(uid) ?? []) addDirectGrants(idx, role, direct, filtered);
    for (const teamId of teamsOf(idx, uid)) teamGrants(idx, teamId, team);
    idx.grantSets.set(uid, { direct, team, filtered });
  }
  return idx.grantSets.get(uid);
}

// One direct role's grants: depth grants keep the highest depth per privilege; record-filter grants (16) collect their
// filters apart, since 16 is not a deeper depth than Global.
function addDirectGrants(idx, role, direct, filtered) {
  for (const g of idx.grants.get(role) ?? []) {
    const name = idx.privNames.get(g.privilegeId);
    if (!name) continue;
    if (g.mask !== RECORD_FILTER_DEPTH) direct.set(name, Math.max(direct.get(name) ?? 0, g.mask));
    else if (filtered.has(name)) filtered.get(name).add(g.recordFilterId);
    else filtered.set(name, new Set([g.recordFilterId]));
  }
}

// A record-filter grant admits the rows one of its filters selects for the user; a grant without a stored filter admits
// none (record-filter.mjs). activitypointer roots the filters of every activity table.
function recordFilterGrantAdmits(idx, user, filterIds, logical, row) {
  if (!logical) return false;
  // Its conditions can name the time.
  idx.store.noteOutsideRead?.();
  const filters = idx.store.tableRows('recordfilter') ?? [];
  const activity = logical !== 'activitypointer' && isActivityMapping(idx.store, logical);
  return [...filterIds].some((filterId) => {
    const filter = filterId && filters.find((candidate) => sameId(candidate.recordfilterid, filterId));
    return Boolean(
      filter &&
      recordFilterAdmits(filter.fetchxml, { store: idx.store, userId: user?.systemuserid, logical, activity }, row),
    );
  });
}
const isActivityMapping = (store, logical) => {
  if (isActivityTable(logical)) return true;
  try {
    return store.resolveMapping(logical)?.idColumn === 'activityid';
  } catch {
    return false;
  }
};

/** Privilege name -> depth as RetrieveUserPrivileges reports it: the direct depth, or Basic for team-only grants. */
function privilegeMapOf(idx, uid) {
  const { direct, team, filtered } = grantsOf(idx, uid);
  const map = new Map(direct);
  for (const name of team.keys()) map.set(name, Math.max(map.get(name) ?? 0, DEPTH.Basic));
  for (const name of filtered.keys()) if (!map.has(name)) map.set(name, RECORD_FILTER_DEPTH);
  return new PrivilegeDepths(map);
}

function privilegeCountOf(idx, uid) {
  const { direct, team, filtered } = grantsOf(idx, uid);
  let count = direct.size;
  for (const name of new Set([...team.keys(), ...filtered.keys()])) if (!direct.has(name)) count++;
  return count;
}

function chainOf(idx, root) {
  if (!idx.chains.has(root)) {
    const out = new Set(),
      stack = [root];
    while (stack.length) {
      const id = stack.pop();
      if (out.has(id)) continue;
      out.add(id);
      stack.push(...(idx.children.get(id) ?? []));
    }
    idx.chains.set(root, out);
  }
  return idx.chains.get(root);
}

/**
 * Business unit of a row: its owningbusinessunit, else the business unit of its owner (systemuser or team).
 * Returns a lowercase id, or '' when neither exists.
 */
function rowBusinessUnit(idx, row) {
  const explicit = refId(row.owningbusinessunit);
  if (explicit) return key(explicit);
  const owner = key(refId(row.ownerid));
  return key(refId((idx.users.get(owner) ?? idx.teamRows.get(owner))?.businessunitid));
}

// Business unit scope: Local = the same unit, Deep = the unit and its children. An unknown unit admits nothing.
function buAdmits(idx, depth, rowBu, anchorBu) {
  if (!rowBu || !anchorBu) return false;
  return depth >= DEPTH.Deep ? chainOf(idx, anchorBu).has(rowBu) : rowBu === anchorBu;
}

// Whether a grant of `depth`, held from business unit `anchor`, covers a role grant of `mask` that reaches from `unit`.
function depthCovers(idx, depth, anchor, mask, unit) {
  if (depth === RECORD_FILTER_DEPTH || depth < DEPTH.Basic) return false;
  if (depth >= DEPTH.Global) return true;
  if (mask > depth) return false;
  return mask < DEPTH.Local || buAdmits(idx, depth, unit, anchor);
}

/**
 * Whether the user holds a role grant ({ name, mask, recordFilterId, unit }) itself or through a team. A team role of team
 * privileges only is no privilege of the member. A record-filter grant is covered by the same filter or by Global depth.
 */
function holdsGrant(idx, user, { name, mask, recordFilterId, unit }) {
  const uid = key(user.systemuserid),
    { direct, team, filtered } = grantsOf(idx, uid),
    own = key(refId((idx.users.get(uid) ?? user).businessunitid)),
    byFilter = mask === RECORD_FILTER_DEPTH && Boolean(recordFilterId);
  return spellingsOf(idx, name).some(
    (spelling) =>
      depthCovers(idx, direct.get(spelling) ?? 0, own, mask, unit) ||
      (byFilter && filtered.get(spelling)?.has(recordFilterId)) ||
      (team.get(spelling) ?? []).some(
        (grant) =>
          !grant.teamOnly &&
          (depthCovers(idx, grant.depth, grant.bu, mask, unit) ||
            (byFilter && grant.depth === RECORD_FILTER_DEPTH && grant.recordFilterId === recordFilterId)),
      ),
  );
}

// Whether the user or one of its teams owns the row. Every depth admits such a row, whatever business unit it belongs to.
function ownsRow(idx, uid, row) {
  const owner = key(refId(row.ownerid));
  return Boolean(owner) && (owner === uid || teamsOf(idx, uid).includes(owner));
}

// A direct grant admits a row: Basic = the user's own rows and rows owned by its teams; Local/Deep = those and the rows of the
// user's business unit; Global = all.
function directAdmits(idx, user, depth, row) {
  if (depth >= DEPTH.Global || ownsRow(idx, key(user.systemuserid), row)) return true;
  if (depth < DEPTH.Local) return false;
  return buAdmits(idx, depth, rowBusinessUnit(idx, row), key(refId(user.businessunitid)));
}

// A list at Local or Deep selects the user's own rows by their business unit, so a row that still has the unit the user left is
// read by its id and not listed (recorded for Local, between a move and the system job that refreshes the unit).
function directLists(idx, user, depth, row) {
  const own = key(refId(row.ownerid)) === key(user.systemuserid);
  if (!own || depth < DEPTH.Local || depth >= DEPTH.Global) return directAdmits(idx, user, depth, row);
  return buAdmits(idx, depth, rowBusinessUnit(idx, row), key(refId(user.businessunitid)));
}

// A team grant admits a row: Basic = rows owned by the team; Local/Deep/Global = by the team's business unit, whoever owns the
// row. Member inheritance (isinherited 1) adds the rows of the member `uid` at Basic only: at Local and Deep a member of another
// unit does not read its own row (recorded 2026-12-23, two runs). The rows of the member's other teams are not recorded: this
// grant does not reach them. The team as the subject passes no uid.
// A grant that keeps to the team's rows (teamRows) reaches just those; a record filter narrows them as any other grant.
function teamAdmits(idx, team, row, logical, uid = '') {
  const owner = key(refId(row.ownerid));
  if (team.teamRows && owner !== team.id) return false;
  if (team.depth === RECORD_FILTER_DEPTH)
    return recordFilterGrantAdmits(idx, null, [team.recordFilterId], logical, row);
  if (team.teamRows) return true;
  if (team.depth >= DEPTH.Global || owner === team.id) return true;
  if (team.depth < DEPTH.Local) return Boolean(uid) && owner === uid;
  return buAdmits(idx, team.depth, rowBusinessUnit(idx, row), team.bu);
}

// Whether a Create grant lets `user` create a row for this owner. The row has no columns yet, so a record filter is not tested;
// the owner still has to be the team when the grant keeps to the team's rows.
function createAdmits(grant, row) {
  if (grant.parties) return grant.parties.every((party) => partyCreates(party, row, grant.parties[0].user));
  if (grant.teamRows && key(refId(row.ownerid)) !== grant.teamRows) return false;
  return grant.recordFilter === true || grant.admits(row);
}
// Under impersonation a row for the impersonated user counts as each party's own; for another owner both need the row.
function partyCreates({ user, grants }, row, impersonated) {
  const own = key(refId(row.ownerid)) === key(impersonated.systemuserid);
  const tested = own ? { ownerid: { id: user.systemuserid, logical_name: 'systemuser' } } : row;
  return grants.some((grant) => createAdmits(grant, tested));
}

/**
 * Each grant the user holds for one privilege, with its row test. An effective principal (impersonation) holds one grant:
 * the lower depth, admitting only rows that both the impersonated user and the caller admit.
 */
// `hierarchy` adds the manager-hierarchy grants; callers set it only when a row (or a row filter) is in play.
function grantsNamed(idx, user, name, { hierarchy = false, logical = null } = {}) {
  const own = ownGrantsNamed(idx, user, name, hierarchy, logical);
  if (!user.impersonator) return own;
  const caller = ownGrantsNamed(idx, user.impersonator, name, hierarchy, logical);
  if (!own.length || !caller.length) return [];
  return [
    {
      depth: Math.min(deepest(own), deepest(caller)),
      direct: own.some((g) => g.direct) && caller.some((g) => g.direct),
      // Either side reaching rows only through record filters keeps the row test on every table.
      recordFilter: filterOnly(own) || filterOnly(caller),
      admits: (row) => own.some((g) => g.admits(row)) && caller.some((g) => g.admits(row)),
      parties: [
        { user, grants: own },
        { user: user.impersonator, grants: caller },
      ],
    },
  ];
}

/**
 * Whether one of `grants` (of grantsNamed) or a share gives the row's `right`. Under impersonation both users need the row,
 * each by a grant of its own or by a share with it or its teams: a share with one of them says nothing about the other.
 */
function reachesRow(idx, user, grants, { row, logical, idColumn, right, shares = true, listing = false }) {
  const tested = admissionRow(logical, row);
  const reaches = (party) =>
    party.grants.some((g) => (listing && g.lists ? g.lists(tested) : g.admits(tested))) ||
    (shares && sharedWith(idx, key(party.user.systemuserid), row, idColumn, right));
  if (!user.impersonator) return reaches({ user, grants });
  return grants.some((grant) => grant.parties.every(reaches));
}

/**
 * reachesRow for the many rows of one read. Roles admit a row by its owner and its business unit alone, so they are asked
 * once for each pair of them; a record filter reads other columns, and a share names the row itself.
 */
function rowsReached(idx, user, grants, test) {
  const each = (row) => reachesRow(idx, user, grants, { row, ...test });
  const byOwner =
    !businessOwned(test.logical) &&
    !grants.some((g) => g.recordFilter || g.parties?.some((party) => party.grants.some((held) => held.recordFilter)));
  // Under impersonation a share counts for one of the two users only.
  if (!byOwner || (user.impersonator && idx.shares.size)) return each;
  const uid = key(user.systemuserid),
    owners = new Map();
  const reached = (row) => {
    const owner = refId(row.ownerid),
      unit = refId(row.owningbusinessunit);
    let units = owners.get(owner);
    if (!units) {
      units = new Map();
      owners.set(owner, units);
    }
    let admitted = units.get(unit);
    if (admitted === undefined) {
      admitted = reachesRow(idx, user, grants, { row, ...test, shares: false });
      units.set(unit, admitted);
    }
    return admitted || sharedWith(idx, uid, row, test.idColumn, test.right);
  };
  // What the answers of this filter follow besides the row: a list of rows it admitted is good while this key is.
  const revision = `${revisionOf(idx.store, CORE_TABLES)}|${revisionOf(idx.store, SHARE_TABLES)}`;
  return Object.assign(reached, { revision, follows: [...CORE_TABLES, ...SHARE_TABLES] });
}

function ownGrantsNamed(idx, user, name, hierarchy = false, logical = null) {
  const uid = key(user.systemuserid),
    { direct, team, filtered } = grantsOf(idx, uid),
    spellings = spellingsOf(idx, name),
    out = [];
  const depths = spellings.filter((s) => direct.has(s)).map((s) => direct.get(s));
  if (depths.length) {
    const depth = Math.max(...depths);
    out.push({
      depth,
      direct: true,
      admits: (row) => directAdmits(idx, user, depth, row),
      lists: (row) => directLists(idx, user, depth, row),
    });
  }
  // A record-filter grant reaches the rows its filters select: depth 0 here, so no caller reads it as a Global grant.
  const filterIds = new Set(spellings.flatMap((s) => [...(filtered.get(s) ?? [])]));
  if (filterIds.size)
    out.push({
      depth: 0,
      direct: true,
      recordFilter: true,
      admits: (row) => recordFilterGrantAdmits(idx, user, filterIds, logical, row),
    });
  for (const grant of spellings.flatMap((s) => team.get(s) ?? [])) {
    out.push({
      depth: grant.depth === RECORD_FILTER_DEPTH ? 0 : grant.depth,
      direct: false,
      recordFilter: grant.depth === RECORD_FILTER_DEPTH,
      teamRows: grant.teamRows ? grant.id : null,
      admits: (row) => teamAdmits(idx, grant, row, logical, uid),
    });
  }
  const manager = hierarchy ? managerGrant(idx, user, name) : null;
  if (manager) out.push(manager);
  return out;
}

// Whether the user holds a privilege as its own, at any depth: by a role of its own, or by a team role with member inheritance.
// Team privileges only (isinherited 0) and record filters serve the rows they name and nothing else.
function holdsAsOwn(idx, uid, name) {
  const { direct, team } = grantsOf(idx, uid);
  return spellingsOf(idx, name).some(
    (spelling) =>
      direct.has(spelling) ||
      (team.get(spelling) ?? []).some((grant) => !grant.teamOnly && grant.depth !== RECORD_FILTER_DEPTH),
  );
}

// Manager hierarchy (the organization's hierarchical security model): Read, Write, Append and AppendTo. It widens the rows of a
// privilege and gives none: the manager holds the privilege of the operation, and Read on the table, as its own.
const MANAGER_RIGHTS = ['prvAppendTo', 'prvAppend', 'prvWrite', 'prvRead'];

function managerGrant(idx, user, name) {
  const prefix = idx.hierarchy.enabled ? MANAGER_RIGHTS.find((p) => name.startsWith(p)) : undefined;
  if (!prefix) return null;
  const uid = key(user.systemuserid);
  if (![name, `prvRead${name.slice(prefix.length)}`].every((held) => holdsAsOwn(idx, uid, held))) return null;
  if (managedReports(idx, user).size) reportManagerRows(idx.store);
  return { depth: DEPTH.Deep, direct: false, admits: (row) => managerAdmits(idx, user, prefix, row) };
}

// The stores that have reported what the manager hierarchy leaves out.
const managerRowsReported = new WeakSet();
function reportManagerRows(store) {
  if (!store.onFinding || managerRowsReported.has(store)) return;
  managerRowsReported.add(store);
  store.onFinding({
    code: 'MANAGER_HIERARCHY_OWN_ROWS_ONLY',
    severity: 'warning',
    message:
      'The manager hierarchy is on. In Mirage a manager reaches only the rows that a report owns itself. By the Microsoft ' +
      'documentation a manager also reaches the rows that a team of the report owns and the rows shared with the report or ' +
      'its teams. No recording confirms this, so Mirage refuses these rows. Dataverse may show them.',
  });
}

/**
 * The reports whose rows a manager reaches, each with its level, down to the configured depth.
 * ManagersMustBeInSameOrParentBusinessUnitAsReports (default true): a report counts only when its unit is the manager's or
 * below it; the reports under it are still walked. A cycle of managers ends at the repeated user.
 */
function managedReports(idx, user) {
  const manager = key(user.systemuserid);
  if (idx.managed.has(manager)) return idx.managed.get(manager);
  const reached = new Map(),
    seen = new Set([manager]),
    unit = key(refId((idx.users.get(manager) ?? user).businessunitid));
  let frontier = [manager];
  for (let level = 1; level <= idx.hierarchy.depth && frontier.length; level++) {
    frontier = frontier.flatMap((id) => idx.reports.get(id) ?? []).filter((id) => !seen.has(id));
    for (const report of frontier) {
      seen.add(report);
      if (!buAdmits(idx, DEPTH.Deep, key(refId(idx.users.get(report)?.businessunitid)), unit)) continue;
      reached.set(report, level);
    }
  }
  idx.managed.set(manager, reached);
  return reached;
}

// Level 1 = direct report (all four rights); levels 2..depth = nondirect reports in the chain (Read only). Only the rows that
// the report owns itself: those of its teams and the shared ones are documented and not recorded.
function managerAdmits(idx, user, prefix, row) {
  const level = managedReports(idx, user).get(key(refId(row.ownerid)));
  return level === 1 || (level !== undefined && prefix === 'prvRead');
}

/**
 * A table's rows by the parent that `link` (a lookup column of `logical`) names: the parent of each row and the children of
 * each parent, as keys. One pass over the table; `trees` (a Map one query owns, or null) keeps it for the query's next row.
 */
function treeOf(store, logical, link, trees = null) {
  const name = `${logical}.${link}`;
  if (trees?.has(name)) return trees.get(name);
  const idColumn = store.state.mappings[logical]?.idColumn ?? `${logical}id`;
  const parents = new Map(),
    children = new Map();
  for (const row of store.tableRows(logical)) {
    const id = key(row[idColumn]),
      parent = key(refId(row[link]));
    if (!parents.has(id)) parents.set(id, parent);
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(id);
  }
  const tree = { parents, children };
  trees?.set(name, tree);
  return tree;
}
/** The keys above or below `startKey` in the tree of `link`, at most HIERARCHY_LIMIT levels away. */
function walkTree(store, logical, link, startKey, up, trees = null) {
  const { parents, children } = treeOf(store, logical, link, trees);
  return up ? walkTreeUp(parents, startKey) : walkTreeDown(children, startKey);
}
function walkTreeUp(parents, startKey) {
  const out = new Set();
  let current = startKey;
  for (let n = 0; n < HIERARCHY_LIMIT; n++) {
    const parent = parents.get(current);
    if (!parent || out.has(parent)) break;
    out.add(parent);
    current = parent;
  }
  return out;
}
function walkTreeDown(children, startKey) {
  const out = new Set();
  let frontier = startKey ? [startKey] : [];
  for (let level = 0; frontier.length && level < HIERARCHY_LIMIT; level++) {
    const next = [];
    for (const id of frontier.flatMap((parent) => children.get(parent) ?? [])) {
      if (id === startKey || out.has(id)) continue;
      out.add(id);
      next.push(id);
    }
    frontier = next;
  }
  return out;
}

// The self-referencing hierarchical relationship of a table: its parent lookup column. systemuser uses its manager column.
function hierarchyLinkOf(store, logical) {
  if (logical === 'systemuser') return 'parentsystemuserid';
  // Both sides of a self relationship match: the many-to-one side (many false) holds the lookup column in from; the one-to-many side's to.
  const rel = Object.values(relationshipsOf(store, logical)).find((r) => r.hierarchical && r.entity === logical);
  if (!rel) return null;
  return rel.many === false ? rel.from : rel.to;
}

/**
 * The identity.dataverse object for the conditions layer: the caller's user id, business unit and team ids, plus
 * hierarchy(logical, idColumn, id, mode, trees) (null when the table has no hierarchical relationship) and
 * userHierarchy(userId), which lists the user's reports at any level. The walk follows the table's own parent lookup, not
 * idColumn. `trees` is a Map a query that asks for many rows of one table owns, so the table is read once.
 */
export function dataverseIdentity(store, user) {
  return {
    userId: user.systemuserid,
    businessUnitId: refId(user.businessunitid) ?? null,
    teamIds: teamsOfUser(store, user.systemuserid),
    hierarchy(logical, idColumn, id, mode, trees = null) {
      const link = hierarchyLinkOf(store, logical);
      if (!link) return null;
      const startKey = key(refId(id)),
        set = walkTree(store, logical, link, startKey, mode === 'above' || mode === 'eq-or-above', trees);
      if (mode === 'eq-or-under' || mode === 'eq-or-above') set.add(startKey);
      return set;
    },
    userHierarchy: (userId) => walkTree(store, 'systemuser', 'parentsystemuserid', key(userId), false),
  };
}

/**
 * Sets the organization's hierarchical security model (enabled, depth). Depth is the number of levels of read-only access
 * below a manager.
 */
export function setHierarchySecurity(store, organizationId, { enabled, depth = DEFAULT_HIERARCHY_DEPTH } = {}) {
  return store.transact(() => {
    if (!Number.isInteger(depth) || depth < 1)
      throw new DataError(`Invalid hierarchy depth ${depth}.`, 400, 'InvalidRequest');
    const row = rowOf(store, 'organization', organizationId);
    row.hierarchysecurityenabled = enabled === true;
    row.hierarchysecuritydepth = depth;
    row.ishierarchicalsecuritymodelenabled = row.hierarchysecurityenabled;
    row.maxdepthforhierarchicalsecuritymodel = depth;
    return { enabled: row.hierarchysecurityenabled, depth };
  });
}

const deepest = (grants) => grants.reduce((max, g) => Math.max(max, g.depth), 0);
// Grants that reach rows only through record filters: those apply on organization-owned tables too.
const filterOnly = (grants) => grants.length > 0 && grants.every((g) => g.recordFilter);

const depthName = (mask) =>
  mask === RECORD_FILTER_DEPTH ? 'RecordFilter' : (DEPTH_NAMES.find((name) => mask & DEPTH[name]) ?? 'Basic');

/** The PrivilegeDenied (0x80040220) error for a user without a privilege on an entity. Counts default to 0. */
export function privilegeDeniedError(
  user,
  name,
  entity,
  { roleCount = 0, privilegeCount = 0, objectTypeCode = DEFAULT_OTC, displayName = entity, store } = {},
) {
  const uid = user.systemuserid,
    orgId = refId(user.organizationid);
  const privId = orgId ? privilegeId(orgId, name, store) : '';
  return new DataError(
    `Principal user (Id=${uid}, type=8, roleCount=${roleCount}, privilegeCount=${privilegeCount}, accessMode=${user.accessmode ?? 0}), is missing ${name} privilege (Id=${privId}) on OTC=${objectTypeCode} for entity '${entity}' (LocalizedName='${displayName}'). context.Caller=${uid}. Consider adding missed privilege to one of the principal (user/team) roles.`,
    403,
    'PrivilegeDenied',
    { innerCode: '0x80040220', privilege: name, entity },
  );
}

// The display name of a table in a refusal, as the organization's metadata gives it.
const displayNameOf = (store, logical) =>
  store?.recordPipeline?.organizationApi?.metadata?.displayName?.(logical) ?? logical;

function privilegeDenied(idx, settings, user, logical, name, schema) {
  const uid = key(user.systemuserid);
  return privilegeDeniedError(user, name, logical, {
    roleCount: rolesOf(idx, uid).size,
    privilegeCount: privilegeCountOf(idx, uid),
    objectTypeCode: settings?.objectTypeCode?.(logical) ?? DEFAULT_OTC,
    displayName: schema?.displayName ?? displayNameOf(settings?.store, logical),
    store: settings?.store,
  });
}

// The level a refusal advises (its name spelled as the platform spells it) and the minimum depth in the details: a row in the
// user's unit, or in another one (recorded for both; how the two units relate is not).
function levelOf(idx, user, logical, row) {
  const unit = rowBusinessUnit(idx, admissionRow(logical, row));
  return !unit || unit === key(refId(user.businessunitid))
    ? { name: 'BusinessUnitLevel', depth: 1 }
    : { name: 'ParentBusinesUnitLevel', depth: 2 };
}

const EMPTY_ID = '00000000-0000-0000-0000-000000000000';
const principalDetail = (id, type) => ({ PrincipalId: id, Type: type, IsUserPrincipal: type === 8 });

// The details at the end of an access refusal, in the platform's order (recorded for a refused create). The members Mirage has
// no value for are left out: messages, caller information, record filter rights, read-only state.
function accessDetails(idx, settings, { user, right, row, id, logical }) {
  const ownerId = refId(row.ownerid);
  const ownerType = idx.users.has(key(ownerId)) ? 8 : 9;
  // A row that does not exist yet is reached by nothing.
  const reached = right === 'Create' ? 'None' : undefined;
  return JSON.stringify({
    CallerPrincipal: principalDetail(user.systemuserid, 8),
    OwnerPrincipal: ownerId ? principalDetail(ownerId, ownerType) : undefined,
    ObjectId: id,
    ObjectTypeCode: settings.objectTypeCode?.(logical),
    EntityName: logical,
    ObjectBusinessUnitId: rowBusinessUnit(idx, admissionRow(logical, row)) || undefined,
    RightsToCheck: `${right}Access`,
    RoleAccessRights: reached,
    PoaAccessRights: reached,
    HsmAccessRights: reached,
    GrantedAccessRights: reached,
    MinimumDepth: levelOf(idx, user, logical, row).depth,
    EntityOwnershipTypeMask: ownerId ? 1 : undefined,
    IsHsmEnabled: idx.hierarchy.enabled,
  });
}

/** The AccessDenied (0x80048306) error for a user who holds the privilege but not the right on this row. A row to be created has no id yet. */
function accessDenied(idx, settings, { user, operation, row, idColumn, logical }) {
  const right = OPERATION_RIGHT[operation] ?? operation;
  const id = row[idColumn] ?? EMPTY_ID;
  const level = levelOf(idx, user, logical, row);
  const name = displayNameOf(settings.store, logical);
  const page = `${settings.store.recordPipeline?.organizationApi?.webOrigin ?? 'http://localhost'}/main.aspx?forceUCI=1&pagetype=entityrecord&etn=${logical}&id=${id}`;
  return new DataError(
    `user with id ${user.systemuserid} does not have ${right}Access right(s) for record with id ${id} of entity ${name}. ` +
      `Consider assigning a role with the level ${level.name} to the user or team. For further troubleshooting, please work ` +
      `with a system administrator to use the Access Checker tool on this record: ${page}. ` +
      `More details: ${accessDetails(idx, settings, { user, right, row, id, logical })}`,
    403,
    'AccessDenied',
    { innerCode: '0x80048306' },
  );
}

// Team rules. The records layer calls these before an owner assignment, a role association or a membership write.
const teamTypeOf = (store, teamId) => Number(rowOf(store, 'team', teamId).teamtype ?? 0);
const ACCESS_TEAM = 1;

/** An access team cannot own records (0x80048340). */
export function assertTeamCanOwn(store, teamId) {
  if (teamTypeOf(store, teamId) === ACCESS_TEAM)
    throw new DataError('An access team cannot own records.', 400, 'InvalidRequest', { innerCode: '0x80048340' });
}

/** An access team cannot hold security roles (0x80048331). */
export function assertTeamCanHoldRoles(store, teamId) {
  if (teamTypeOf(store, teamId) === ACCESS_TEAM)
    throw new DataError('An access team cannot be assigned security roles.', 400, 'InvalidRequest', {
      innerCode: '0x80048331',
    });
}

const NO_CALLER = '00000000-0000-0000-0000-000000000000';
/**
 * The platform's text for a disabled user (0x80040225, recorded): `impersonating` is the user on whose behalf that user was
 * to act, `caller` the user who asks about it.
 */
export function disabledUserText(user, { impersonating = null, caller = NO_CALLER }) {
  const licensed = user.islicensed === true ? 'True' : 'False',
    acting = impersonating ? `ImpersonatingSystemUserId=${impersonating}. ` : '';
  return (
    `The specified user(Id = ${user.systemuserid}) is disabled. Consider enabling this user. Additional Details: ` +
    `User IsDisabled=True, IsLicensed=${licensed}. ${acting}OriginalCaller=${caller} is different.`
  );
}
/**
 * Refuses work with a disabled user. The organization's own SYSTEM and integration users are disabled as they are and run its
 * work.
 */
export function assertUserEnabled(store, user, origin) {
  if (user.isdisabled !== true || user.fullname === 'SYSTEM') return;
  const { systemuserid, integrationuserid } = organizationRecord(store) ?? {};
  if ([systemuserid, integrationuserid].some((own) => own && sameId(refId(own), user.systemuserid))) return;
  throw new DataError(disabledUserText(user, origin), 400, 'Disabled', { innerCode: '0x80040225', httpStatus: 400 });
}

/** A disabled user cannot join a team (0x80048d36). */
export function assertCanJoinTeam(store, systemuserid) {
  if (rowOf(store, 'systemuser', systemuserid).isdisabled === true)
    throw new DataError('A disabled user cannot be added to a team.', 400, 'InvalidRequest', {
      innerCode: '0x80048d36',
    });
}

/** Lowercase ids of the teams a user belongs to: teammembership rows plus group teams matched through the user's Entra group ids. */
export function teamsOfUser(store, systemuserid) {
  return [...teamsOf(indexOf(store), key(systemuserid))];
}

/** Lowercase id of the business unit a row belongs to (its owningbusinessunit, else its owner's), or '' when neither exists. */
export function businessUnitOf(store, row) {
  return rowBusinessUnit(indexOf(store), row);
}

/**
 * Just-in-time group team membership from the token's Entra group ids: a group team (security or office) whose object id is
 * in `groupIds` gets a teammembership row, and one the user has left loses it. Owner and access memberships are never touched.
 * A disabled user joins no group team. ponytail: membershiptype (Members, Owners, Guests) is not matched; any member type
 * matches by object id.
 */
export function syncGroupMembership(store, user, groupIds = []) {
  return store.transact(() => {
    const uid = key(user.systemuserid),
      wanted = new Set(groupIds.map(key));
    const userRow = rowOf(store, 'systemuser', uid);
    userRow.azureactivedirectorygroupids = [...wanted];
    const groupTeams = rowsOf(store, 'team').filter((t) => Number(t.teamtype) >= 2 && t.azureactivedirectoryobjectid);
    const isGroupMember = (team) => userRow.isdisabled !== true && wanted.has(key(team.azureactivedirectoryobjectid));
    const memberships = rowsOf(store, 'teammembership');
    for (let i = memberships.length - 1; i >= 0; i--) {
      if (!sameId(refId(memberships[i].systemuserid), uid)) continue;
      const team = groupTeams.find((t) => sameId(t.teamid, refId(memberships[i].teamid)));
      if (team && !isGroupMember(team)) memberships.splice(i, 1);
    }
    const teamIds = [];
    for (const team of groupTeams) {
      if (!isGroupMember(team)) continue;
      teamIds.push(key(team.teamid));
      insertMissing(store, memberships, 'teammembershipid', {
        teammembershipid: uuidV5(team.teamid, `member:${uid}`),
        systemuserid: lookupRow(store, 'systemuser', uid),
        teamid: lookupRow(store, 'team', team.teamid),
      });
    }
    return { systemuserid: uid, teamIds };
  });
}

/**
 * SetBusinessSystemUser: moves a user to a business unit. Removes the user's role assignments (the default
 * DoNotRemoveRolesOnChangeBusinessUnit = false) and, unless doNotMoveAllRecords, moves the business unit of the records the
 * user owns. A disabled business unit is refused (0x8004032d). systemColumns, a function of the mapping, supplies the
 * audit columns of each moved row (the caller as modifiedby); without it the rows keep their audit columns.
 * The user leaves the default team of the old unit for the one of the new unit; its other teams stay (recorded).
 * ponytail: a unit made at run time has no default team here, and users join none before a move. ReassignPrincipal (owned
 * records reassigned to another principal) and the manager reparenting of reports are the caller's.
 */
export function setBusinessUnit(store, { userId, businessUnitId, doNotMoveAllRecords = false, systemColumns } = {}) {
  return store.transact(() => {
    const user = rowOf(store, 'systemuser', userId),
      unit = rowOf(store, 'businessunit', businessUnitId);
    if (unit.isdisabled === true)
      throw new DataError('The business unit is disabled.', 400, 'InvalidRequest', { innerCode: '0x8004032d' });
    const uid = key(user.systemuserid),
      unitRef = lookupRow(store, 'businessunit', unit.businessunitid);
    removeUserRoleAssignments(store, uid);
    if (!doNotMoveAllRecords) moveUserOwnedRecords(store, uid, unitRef, systemColumns);
    moveToDefaultTeam(store, uid, key(refId(user.businessunitid)), key(unitRef.id));
    user.businessunitid = unitRef;
    return { systemuserid: uid, businessUnitId: unitRef.id };
  });
}
function moveToDefaultTeam(store, uid, from, to) {
  if (from === to) return;
  const defaultTeams = (unit) =>
    rowsOf(store, 'team')
      .filter((team) => team.isdefault === true && sameId(refId(team.businessunitid), unit))
      .map((team) => key(team.teamid));
  const left = defaultTeams(from),
    memberships = rowsOf(store, 'teammembership');
  for (let i = memberships.length - 1; i >= 0; i--)
    if (sameId(refId(memberships[i].systemuserid), uid) && left.includes(key(refId(memberships[i].teamid))))
      memberships.splice(i, 1);
  for (const teamId of defaultTeams(to))
    insertMissing(store, memberships, 'teammembershipid', {
      teammembershipid: uuidV5(teamId, `member:${uid}`),
      systemuserid: lookupRow(store, 'systemuser', uid),
      teamid: lookupRow(store, 'team', teamId),
    });
}
function removeUserRoleAssignments(store, uid) {
  const roles = rowsOf(store, 'systemuserroles');
  for (let i = roles.length - 1; i >= 0; i--) if (sameId(refId(roles[i].systemuserid), uid)) roles.splice(i, 1);
}
// Each owned row is written through the store's update, so its version advances and the change is audited like any other write.
// The platform writes the business unit as part of the change the caller already authorised, so the write runs as the platform
// (admin), not under row security; the caller's audit columns, when given, are stamped on each row.
function moveUserOwnedRecords(store, uid, unitRef, systemColumns) {
  for (const [logical, mapping] of untrackedEntries(store.state.mappings)) {
    if (ownershipOf(logical, null, mapping) !== 'user') continue;
    for (const row of store.state.tables[logical] ?? []) {
      if (sameId(refId(row.ownerid), uid))
        store.updateRecord(
          logical,
          row[mapping.idColumn],
          { owningbusinessunit: unitRef },
          { admin: true },
          { systemColumns },
        );
    }
  }
}

/**
 * The parent row a follows-parent row belongs to, as { logical, row }: an activity party's activity (found in the activity
 * tables by activityid, or the lookup's logical name), a customer address's account or contact (parentid, named by
 * objecttypecode). null when the parent is not in the store.
 */
function parentRowOf(store, logical, row) {
  const find = (table, id) => {
    const idColumn =
      store.state.mappings[table]?.idColumn ?? standardTableDef(table)?.primaryIdAttribute ?? `${table}id`;
    // A row keyed by the id is found through the primary key index; the scan also finds a row by its activityid.
    const mapping = store.state.mappings[table];
    const keyed =
      mapping && typeof id === 'string' ? store.primaryKeySubset({ ...mapping, logicalName: table }, [id]) : null;
    const hit =
      keyed?.[0] ?? (store.state.tables[table] ?? []).find((r) => sameId(r[idColumn], id) || sameId(r.activityid, id));
    return hit ? { logical: table, row: hit } : null;
  };
  if (logical === 'activityparty') {
    const id = refId(row.activityid);
    if (!id) return null;
    const named = row.activityid?.logical_name;
    const tables = named
      ? [named]
      : Object.keys(store.state.mappings).filter((t) => t !== 'activitypointer' && isActivityTable(t));
    for (const table of tables) {
      const hit = find(table, id);
      if (hit) return hit;
    }
    return null;
  }
  const id = refId(row.parentid),
    table = row.objecttypecode ?? row.parentid?.logical_name;
  return id && table ? find(String(table), id) : null;
}

/**
 * The principal kind an access token stands for: 'delegated' (a user signed in through a client: idtyp user, or an scp claim)
 * or 'application' (client credentials, managed identity: idtyp app, or appid/azp without scp). Every issuer path of
 * dataverse-auth.mjs (authorization code, device code, password, on-behalf-of, refresh, federated client assertions) mints
 * idtyp; a claim set with neither idtyp nor a client id (an in-process caller naming a user) is delegated.
 */
export function tokenKind(claims = {}) {
  if (claims.idtyp === 'user' || claims.scp != null) return 'delegated';
  if (claims.idtyp === 'app' || claims.appid != null || claims.azp != null) return 'application';
  return 'delegated';
}

// Native trial n6-registration: a principal without privileges registering a step is refused naming prvReadSolution,
// not prvCreateSdkMessageProcessingStep. operation:table -> [privilege, its table].
const CHECKED_FIRST = { 'create:sdkmessageprocessingstep': ['prvReadSolution', 'solution'] };

// The refusal a gate answers for a call with no identity: the Web API answers a request with no access token 401 Unauthorized
// (reason missing). A null or undefined subject is refused here, never dereferenced.
const unauthenticated = () =>
  new DataError('The request carries no access token.', 401, 'Unauthorized', { reason: 'missing' });
const requireSubject = (subject) => {
  if (subject == null) throw unauthenticated();
  return subject;
};

/** Principal and privilege checks for the Dataverse layer. Read-only apart from the cached index. */
export function createPrincipals(store, settings = {}) {
  const idx = () => indexOf(store);
  const denial = { ...settings, store };
  const uidOf = (user) => key(typeof user === 'string' ? user : user?.systemuserid);
  // The privilege noun, resolved as seeding resolves it: the Solution schema (settings.schema unless the call passes one) and the store's mapping.
  const nounFor = (logical, schema) =>
    privilegeNounOf(logical, schemaTableOf(schema ?? settings.schema, logical), store.state.mappings[logical]);

  function missingPrivilege(index, user, operation, logical, name, schema) {
    // A privilege native checks before the table's own; it is named only when the request is refused anyway.
    const [first, table] = CHECKED_FIRST[`${operation}:${logical}`] ?? [];
    if (first && !grantsNamed(index, user, first).length) return privilegeDenied(index, denial, user, table, first);
    return privilegeDenied(index, denial, user, logical, name, schema);
  }
  // The access check of a row to be created: a grant must reach a row of this owner, the user without one.
  function assertCreates(index, user, grants, { owner, idColumn, logical }) {
    const row = { ownerid: refId(owner) ? owner : { id: user.systemuserid, logical_name: 'systemuser' } };
    if (!grants.some((grant) => createAdmits(grant, row)))
      throw accessDenied(index, denial, { user, operation: 'create', row, idColumn, logical });
  }

  // Grants that pass the privilege check. A user-owned row is tested against each grant; org-owned rows need no row test.
  // A create without a stored row is tested by the owner the row will have: `owner`, else the user. `privilegeOnly` leaves that
  // test to the caller, who does not know the owner yet or asks for the privilege alone.
  function gate(user, entity, operation, options = {}) {
    const { row, mapping, schema, filter = false, owner = null, privilegeOnly = false } = options;
    const m = mapping ?? store.resolveMapping(entity),
      logical = m.logicalName,
      index = idx();
    // A follows-parent row is tested as its parent row, by the parent table's privilege. Without a parent, a customer address
    // checks either parent's privilege at table level, so System Administrator still passes.
    const parent = row && FOLLOWS_PARENT.has(logical) ? parentRowOf(store, logical, row) : null;
    if (parent) return gate(user, parent.logical, operation, { row: parent.row });
    if (operation === 'read' && (PUBLIC_READ.has(logical) || isRoleTemplates(logical, m) || withoutPrivileges(m)))
      return { m, grants: [], depth: DEPTH.Global };
    const nouns =
      logical === 'customeraddress' ? ADDRESS_PARENTS.map((p) => privilegeNounOf(p)) : [nounFor(logical, schema)];
    const names = nouns.map((noun) => privilegeName(operation, noun)),
      name = names[0];
    const ownership = ownershipOf(logical, schema, m);
    const owned = ownership === 'user';
    const grants = names.flatMap((n) =>
      grantsNamed(index, user, n, { hierarchy: (Boolean(row) || filter) && owned, logical }),
    );
    if (!grants.length) throw missingPrivilege(index, user, operation, logical, name, schema);
    const business = businessOwned(logical);
    const idColumn = m.idColumn ?? `${logical}id`;
    if (operation === 'create' && !row && owned && !privilegeOnly)
      assertCreates(index, user, grants, { owner, idColumn, logical });
    if (!row || (ownership === 'org' && !business && !filterOnly(grants)))
      return { m, grants, depth: deepest(grants), privilege: name };
    const admitting = grants.filter((g) => g.admits(admissionRow(logical, row)));
    if (admitting.length) return { m, grants: admitting, depth: deepest(admitting), privilege: name };
    if (!reachesRow(index, user, grants, { row, logical, idColumn, right: OPERATION_RIGHT[operation] ?? operation }))
      throw accessDenied(index, denial, { user, operation, row, idColumn, logical });
    return { m, grants, depth: deepest(grants), privilege: name };
  }

  return {
    byId: (id) => idx().users.get(key(id)) ?? null,
    /** The privilege noun of a table as the checks name it (prvRead<noun>), the same resolution the seeding uses. */
    privilegeNoun: (logical, schema) => nounFor(logical, schema),
    byObjectId: (oid) => idx().byOid.get(key(oid)) ?? null,
    byApplicationId: (appId) => idx().byApp.get(key(appId)) ?? null,
    byDomainName: (name) => idx().byDomain.get(key(name)) ?? null,

    /**
     * Claims -> { user, reason }. reason: 'unknown' | 'disabled' | null. The token kind decides the lookup: a delegated token
     * (user sign-in, on-behalf-of, federated user) resolves its user by oid (by upn only when it carries no oid) and never falls
     * back to the client's application user; an application token resolves the application user by appid/azp only.
     */
    resolve(claims = {}) {
      const index = idx();
      const appId = claims.appid ?? claims.azp,
        upn = claims.upn ?? claims.preferred_username;
      let user;
      if (tokenKind(claims) === 'delegated') {
        if (claims.oid) user = index.byOid.get(key(claims.oid)) ?? null;
        else if (upn) user = index.byDomain.get(key(upn)) ?? null;
        else user = null;
      } else user = appId ? (index.byApp.get(key(appId)) ?? null) : null;
      if (!user) return { user: null, reason: 'unknown' };
      return { user, reason: user.isdisabled === true ? 'disabled' : null };
    },

    roles(user) {
      requireSubject(user);
      const index = idx();
      return [...rolesOf(index, uidOf(user))]
        .map((id) => index.roles.get(id))
        .filter(Boolean)
        .map((r) => ({ roleid: r.roleid, name: r.name }));
    },

    /** Whether `user` holds one of the roles named; of an effective principal, both the user and the one acting for it. */
    holdsRole(user, ...names) {
      const held = this.roles(user).some(({ name }) => names.includes(name));
      return held && (!user.impersonator || this.holdsRole(user.impersonator, ...names));
    },

    privileges(user) {
      requireSubject(user);
      const map = privilegeMapOf(idx(), uidOf(user));
      if (!user.impersonator) return map;
      // Effective principal: a privilege counts only when the caller holds it too, at the lower depth.
      const callerMap = privilegeMapOf(idx(), uidOf(user.impersonator));
      return new PrivilegeDepths(
        [...map]
          .filter(([name]) => callerMap.has(name))
          .map(([name, depth]) => [name, Math.min(depth, callerMap.get(name))]),
      );
    },

    /**
     * What roles give a member of business unit `unit` (default: each role's own unit), as missingGrants reads it:
     * [{ id, name, mask, recordFilterId, unit }]. Privileges the organization does not list (localonly) are left out.
     */
    roleGrants(roleIds, unit = null) {
      const index = idx();
      return [...roleIds].map(key).flatMap((roleId) => {
        const from = key(unit ?? refId(index.roles.get(roleId)?.businessunitid));
        return (index.grants.get(roleId) ?? [])
          .filter((g) => index.privNames.has(g.privilegeId) && !index.localPrivileges.has(g.privilegeId))
          .map((g) => ({
            id: g.privilegeId,
            name: index.privNames.get(g.privilegeId),
            mask: g.mask,
            recordFilterId: g.recordFilterId,
            unit: from,
          }));
      });
    },

    /** The grants the user may not hand on: those it does not hold at that depth and business unit. Under impersonation both users need them. */
    missingGrants(user, grants) {
      requireSubject(user);
      const index = idx();
      const parties = user.impersonator ? [user, user.impersonator] : [user];
      return grants.filter((grant) => !parties.every((party) => holdsGrant(index, party, grant)));
    },

    /** The id of a privilege and how many the organization has, as a refusal states them. */
    privilegeFacts(name) {
      const index = idx();
      return {
        id: privilegeId(settings.organizationId, name, store),
        total: index.privNames.size - index.localPrivileges.size,
      };
    },

    /** The 403 privilege refusal for `user`, stating the user's own role and privilege counts and the table's object type code. */
    deniedError(user, name, logical) {
      requireSubject(user);
      return privilegeDenied(idx(), denial, user, logical, name);
    },

    businessUnitChain(businessUnitId) {
      return new Set(chainOf(idx(), key(businessUnitId)));
    },

    /** Business unit of a row as a lookup: its owningbusinessunit, else its owner's. null when neither exists. */
    ownerBusinessUnit(row) {
      const id = rowBusinessUnit(idx(), row);
      return id ? lookupRow(store, 'businessunit', id) : null;
    },

    /**
     * Throws PrivilegeDenied (0x80040220) or AccessDenied (0x80048306); returns the depth.
     * assign with a team `target` also checks that the team can own records (an access team cannot).
     */
    authorize(options) {
      requireSubject(options?.user);
      // Tracing: the decision is an event on the current span (docs/design/tracing.md), never a span of its own.
      // At level off the store is never asked for its current span (one property read).
      const span = store.traces?.enabled ? store.traces.current() : null;
      const decided = (result, facts) =>
        traceDecision(span, 'permission', {
          attributes: { table: options.entity, operation: options.operation, result, model: 'dataverse', ...facts },
        });
      let depth, privilege;
      try {
        ({ depth, privilege } = gate(options.user, options.entity, options.operation, options));
        if (options.operation === 'assign' && options.target?.logical_name === 'team')
          assertTeamCanOwn(store, options.target.id);
      } catch (error) {
        decided('deny', { depth: null, privilege: error.details?.privilege ?? null, code: error.code ?? null });
        throw error;
      }
      decided('allow', { depth, privilege: privilege ?? null });
      return depth;
    },

    /**
     * How far a privilege that the user holds reaches: null when it reaches every row of the table, else { depth, ownRow }.
     * `depth` is Basic, Local or Deep, 'RecordFilter' for the rows of record filters, or 'Team' for the rows a team owns;
     * `ownRow` says whether a create reaches a row of the user itself. Throws PrivilegeDenied without the privilege.
     */
    privilegeReach({ user, entity, operation, mapping }) {
      requireSubject(user);
      const { m, grants } = gate(user, entity, operation, { mapping, privilegeOnly: true });
      const logical = m.logicalName;
      if (!grants.length) return null;
      const perRow = businessOwned(logical) || FOLLOWS_PARENT.has(logical) || filterOnly(grants);
      if (ownershipOf(logical, undefined, m) === 'org' && !perRow) return null;
      const wide = grants.filter((grant) => !grant.teamRows && !grant.recordFilter);
      if (deepest(wide) >= DEPTH.Global) return null;
      const own = { ownerid: { id: user.systemuserid, logical_name: 'systemuser' } };
      const ownRow = operation === 'create' && grants.some((grant) => createAdmits(grant, own));
      if (wide.length) return { depth: depthName(deepest(wide)), ownRow };
      return { depth: filterOnly(grants) ? 'RecordFilter' : 'Team', ownRow };
    },

    /** The user acting as `user` under `caller`: privileges and rows are the intersection of both users' (see grantsNamed). */
    effectivePrincipal(caller, user) {
      requireSubject(caller);
      requireSubject(user);
      return sameId(caller.systemuserid, user.systemuserid) ? user : { ...user, impersonator: caller };
    },

    /**
     * null when no row filter is needed (Global direct depth or organization-owned table). A privilege Mirage seeds for its own
     * tables beside the organization's imported list (localonly) is no privilege of the organization: no read lists, counts or
     * pages by it (live cov4-odata-query large.*: privileges as the organization holds them). An app is read only when it is
     * published (recorded 2026-12-24, two runs), unless `unpublished` asks for all (RetrieveUnpublished).
     */
    readFilter(options = {}) {
      const filter = this.tableReadFilter(options);
      const logical = store.resolveMapping(options.entity)?.logicalName;
      const isUnpublished = (row) => row.componentstate === 1;
      let isHidden = null;
      if (logical === 'privilege' && idx().localPrivileges.size) isHidden = (row) => row.localonly;
      else if (logical === 'appmodule' && !options.unpublished && store.state.tables.appmodule?.some(isUnpublished))
        isHidden = isUnpublished;
      return isHidden ? (row) => !isHidden(row) && (!filter || filter(row)) : filter;
    },

    /**
     * The row filter of the caller's read grants on a table; null when none is needed. `single`: the filter of a read by id,
     * which reaches the caller's own rows in every business unit (directLists).
     */
    tableReadFilter({ user, entity, mapping, schema, single = false } = {}) {
      requireSubject(user);
      const { m, grants } = gate(user, entity, 'read', { mapping, schema, filter: true });
      if (FOLLOWS_PARENT.has(m.logicalName)) {
        // Each row is read if its parent row is; an orphan row is shown only to a Global direct grant (administrators).
        const canRead = (parent) => {
          try {
            gate(user, parent.logical, 'read', { row: parent.row });
            return true;
          } catch {
            return false;
          }
        };
        return (row) => {
          const parent = parentRowOf(store, m.logicalName, row);
          return parent ? canRead(parent) : grants.some((g) => g.direct && g.depth >= DEPTH.Global);
        };
      }
      if (ownershipOf(m.logicalName, schema, m) === 'org' && !businessOwned(m.logicalName) && !filterOnly(grants))
        return null;
      if (grants.some((g) => g.direct && g.depth >= DEPTH.Global)) return null;
      const index = idx(),
        idColumn = m.idColumn ?? `${m.logicalName}id`;
      const listed = { logical: m.logicalName, idColumn, right: 'Read', listing: !single };
      return rowsReached(index, user, grants, listed);
    },

    /**
     * Store system columns for a write: audit lookups, the impersonating caller (null when none) and,
     * on user-owned tables, the owner trio for `owner` ({ id, logical_name } of a systemuser or team),
     * the caller on create. These are written whether or not the mapping declares the columns.
     */
    systemColumns({ user, caller = null, mapping, schema, owner = null, create = true } = {}) {
      requireSubject(user);
      const userRef = lookupRow(store, 'systemuser', user.systemuserid);
      const callerRef =
        caller && !sameId(caller.systemuserid, user.systemuserid)
          ? lookupRow(store, 'systemuser', caller.systemuserid)
          : null;
      const columns = create
        ? { createdby: userRef, modifiedby: userRef, createdonbehalfby: callerRef, modifiedonbehalfby: callerRef }
        : { modifiedby: userRef, modifiedonbehalfby: callerRef };
      if (ownershipOf(mapping.logicalName, schema, mapping) !== 'user') return columns;
      if (owner || create)
        Object.assign(columns, ownerColumns(store, owner ?? { id: user.systemuserid, logical_name: 'systemuser' }));
      return columns;
    },

    ownershipDefaults({ user, caller, mapping, schema } = {}) {
      requireSubject(user);
      const ref = lookupRow(store, 'systemuser', user.systemuserid);
      const defaults = { createdby: ref, modifiedby: ref };
      if (onBehalf(user, caller)) defaults.createdonbehalfby = lookupRow(store, 'systemuser', caller.systemuserid);
      if (ownershipOf(mapping.logicalName, schema, mapping) === 'user') {
        Object.assign(defaults, ownerColumns(store, { id: user.systemuserid, logical_name: 'systemuser' }));
      }
      return declaredOnly(defaults, mapping);
    },

    modifiedBy({ user, caller } = {}) {
      requireSubject(user);
      const values = { modifiedby: lookupRow(store, 'systemuser', user.systemuserid) };
      if (onBehalf(user, caller)) values.modifiedonbehalfby = lookupRow(store, 'systemuser', caller.systemuserid);
      return values;
    },

    // Direct roles only: the privilege cannot be inherited through a team.
    canImpersonate(user) {
      requireSubject(user);
      return grantsOf(idx(), uidOf(user)).direct.has('prvActOnBehalfOfAnotherUser');
    },

    /**
     * The refusal of acting as `target`, or null. Recorded 2026-12-25 (list-bg-enhanced caller3, five runs): the user a portal
     * with enhanced authorization maps a visitor to has no licence, and only an application user whose role holds
     * prvPortalApplication (System Administrator, Portal Application User) may act as it. That check comes before the one of
     * prvActOnBehalfOfAnotherUser, which every other user needs alone.
     */
    impersonationRefusal(caller, target) {
      const held = grantsOf(idx(), uidOf(caller)).direct;
      const portalUser = Number(target.systemmanagedusertype?.value ?? target.systemmanagedusertype) === 1;
      if (portalUser && !(caller.applicationid && held.has('prvPortalApplication')))
        return new DataError(
          `The user(Id = ${target.systemuserid}, accessMode = ${target.accessmode ?? 0}) has not been assigned any License. Please contact your system administrator to assign license to this user for the action to succeed. Additional Details: User IsDisabled=${target.isdisabled === true ? 'True' : 'False'}, IsLicensed=False. ImpersonatingSystemUserId=${caller.systemuserid}. OriginalCaller=00000000-0000-0000-0000-000000000000 is different.`,
          403,
          'UserNotAssignedLicense',
          { innerCode: '0x8004d24b' },
        );
      if (held.has('prvActOnBehalfOfAnotherUser')) return null;
      const id = privilegeId(refId(caller.organizationid), 'prvActOnBehalfOfAnotherUser', store);
      return new DataError(
        `contextUserId=${caller.systemuserid} is missing privilege prvActOnBehalfOfAnotherUser(PrivilegeId: ${id}, Parameter'user'=${target.systemuserid}, callerId=${target.systemuserid})`,
        403,
        'PrivilegeDenied',
        { innerCode: '0x8004a110', privilege: 'prvActOnBehalfOfAnotherUser' },
      );
    },

    /**
     * One entry per role-privilege grant: direct roles at their depth, team roles at Basic; de-duplicated by privilege, business
     * unit and depth. A team role of team privileges only is not the user's own: `teamOnly` says by the depth mask which of its
     * grants are listed too. One at Global keeps that depth (recorded).
     */
    retrieveUserPrivileges(userId, { teamOnly = () => false } = {}) {
      requireSubject(userId);
      const index = idx(),
        uid = uidOf(userId),
        out = [],
        seen = new Set();
      const emit = (roleId, fromTeam) => {
        const ofTeamOnly = fromTeam && servesTeamOnly(index, roleId);
        const listed = (mask) => !ofTeamOnly || teamOnly(mask);
        const depthOf = (mask) => (fromTeam && !(ofTeamOnly && mask === DEPTH.Global) ? 'Basic' : depthName(mask));
        const businessUnitId = refId(index.roles.get(roleId)?.businessunitid) ?? null;
        for (const g of index.grants.get(roleId) ?? []) {
          const name = index.privNames.get(g.privilegeId);
          if (!name || index.localPrivileges.has(g.privilegeId) || !listed(g.mask)) continue;
          const Depth = depthOf(g.mask);
          const dedupe = `${g.privilegeId}|${businessUnitId}|${Depth}|${g.recordFilterId ?? ''}`;
          if (seen.has(dedupe)) continue;
          seen.add(dedupe);
          out.push({
            Depth,
            PrivilegeId: g.privilegeId,
            BusinessUnitId: businessUnitId,
            PrivilegeName: name,
            RecordFilterId: g.recordFilterId ?? null,
            RecordFilterUniqueName: g.recordFilterId
              ? (index.store
                  .tableRows('recordfilter')
                  ?.find((filter) => sameId(filter.recordfilterid, g.recordFilterId))?.uniquename ?? null)
              : null,
          });
        }
      };
      for (const roleId of index.direct.get(uid) ?? []) emit(roleId, false);
      for (const teamId of teamsOf(index, uid))
        for (const roleId of index.teamRoles.get(teamId) ?? []) emit(roleId, true);
      // Native lists them by privilege id (live gaps ops.retrieve-user-privileges).
      return out.sort(byPrivilegeId);
    },

    /** Comma-separated AccessRights flags on this row, Create included, or 'None' (recorded). Shares count per right unless
     * shares is false (the rights the roles alone give). */
    principalAccess({ user, entity, row, mapping, schema, shares = true } = {}) {
      requireSubject(user);
      const index = idx(),
        m = mapping ?? store.resolveMapping(entity),
        owned = ownershipOf(m.logicalName, schema, m) === 'user',
        scoped = owned || businessOwned(m.logicalName),
        flags = [];
      const idColumn = m.idColumn ?? `${m.logicalName}id`;
      for (const right of Object.keys(ACCESS_RIGHTS)) {
        const grants = grantsNamed(index, user, privilegeName(right, nounFor(m.logicalName, schema)), {
          hierarchy: Boolean(row) && owned,
          logical: m.logicalName,
        });
        if (!grants.length) continue;
        if (
          !row ||
          (!scoped && !filterOnly(grants)) ||
          reachesRow(index, user, grants, { row, logical: m.logicalName, idColumn, right, shares })
        )
          flags.push(`${right}Access`);
      }
      return flags.length ? flags.join(', ') : 'None';
    },

    /** Team subject: the team's own roles (teamroles, team depth) and shares to the team. No membership, no manager hierarchy.
     * Create is listed on every row: no recording asks about a row that is not the team's. */
    teamAccess({ team, entity, row, mapping, schema, shares = true } = {}) {
      requireSubject(team);
      const index = idx(),
        m = mapping ?? store.resolveMapping(entity),
        scoped = ownershipOf(m.logicalName, schema, m) === 'user' || businessOwned(m.logicalName),
        flags = [];
      const idColumn = m.idColumn ?? `${m.logicalName}id`,
        teamId = key(team.teamid),
        grants = teamGrants(index, teamId, new Map());
      for (const right of Object.keys(ACCESS_RIGHTS)) {
        const list = spellingsOf(index, privilegeName(right, nounFor(m.logicalName, schema))).flatMap(
          (s) => grants.get(s) ?? [],
        );
        if (!list.length) continue;
        if (
          right === 'Create' ||
          !row ||
          (!scoped && !list.every((g) => g.depth === RECORD_FILTER_DEPTH)) ||
          list.some((g) => teamAdmits(index, g, admissionRow(m.logicalName, row), m.logicalName)) ||
          (shares && sharedWith(index, teamId, row, idColumn, right))
        )
          flags.push(`${right}Access`);
      }
      return flags.length ? flags.join(', ') : 'None';
    },

    /**
     * Refuses an owner none of whose roles reads the table, naming that owner and `caller` only as the caller (recorded): 403
     * 0x80040299 for a user and for a team with roles, 400 0x80042f0a for a team without any and 0x80048340 for an access team.
     * `create`: the text of a new row, which wraps the refusal and names the owner's business unit.
     */
    assertOwnerReads({ owner, mapping, caller, create = false, objectTypeCode = DEFAULT_OTC, displayName }) {
      const index = idx(),
        logical = mapping.logicalName,
        name = privilegeName('read', nounFor(logical)),
        id = key(owner.id),
        team = owner.logical_name === 'team' ? index.teamRows.get(id) : null,
        user = team ? null : index.users.get(id);
      if (!team && !user) return;
      const grants = team ? teamGrants(index, id, new Map()) : null;
      const reads = team
        ? spellingsOf(index, name).some((spelling) => grants.get(spelling)?.length)
        : grantsNamed(index, user, name).length;
      if (reads) return;
      const unitId = key(refId((team ?? user).businessunitid)),
        label = displayName ?? logical;
      const principal = team
        ? `Principal team (Id=${id}, type=9, teamType=${teamTypeOf(store, team.teamid)}, privilegeCount=${grants.size}, ` +
          `MetadataCachePrivilegesCount=${index.privNames.size - index.localPrivileges.size}, businessUnitId=${unitId})`
        : `Principal user (Id=${id}, type=8, roleCount=${rolesOf(index, id).size}, ` +
          `privilegeCount=${privilegeCountOf(index, id)}, accessMode=${user.accessmode ?? 0})`;
      const message =
        `${create ? 'Read Privilege Check For Owner failed with exception: ' : ''}${principal}, is missing ${name} privilege (Id=${privilegeId(refId(caller.organizationid), name, store)}) ` +
        `on OTC=${objectTypeCode} for entity '${logical}' (LocalizedName='${label}')${create ? inBusinessUnit(store, unitId) : ''}. ` +
        `context.Caller=${key(caller.systemuserid)}. Consider adding missed privilege to one of the principal (user/team) roles.`;
      const { status, innerCode } = ownerRefusal(index, team);
      throw new DataError(message, status, 'PrivilegeDenied', {
        innerCode,
        httpStatus: status,
        privilege: name,
        entity: logical,
        messageArguments: [name, label, team ? 'team' : 'user', id, String(objectTypeCode), 'Caller'],
      });
    },

    /** Organization subject: every right but Assign and Share on organization-owned tables and rows; nothing on user-owned ones. */
    organizationAccess({ entity, mapping, schema } = {}) {
      const m = mapping ?? store.resolveMapping(entity);
      if (ownershipOf(m.logicalName, schema, m) !== 'org') return 'None';
      return Object.keys(ACCESS_RIGHTS)
        .filter((right) => !ORGANIZATION_EXCLUDED.has(right))
        .map((right) => `${right}Access`)
        .join(', ');
    },
  };
}
