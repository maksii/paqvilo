import { messageCollection, refId, ref } from './dataverse-message-context.mjs';
import { organizationRecord } from './organization-context.mjs';
import { keepsRecordUnits, ownsAcrossUnits } from './organization-settings.mjs';
// Simulated Dataverse security messages: role privileges, team membership, privilege and share lookups, parent users, the
// business unit hierarchy, access-team templates and the Microsoft Entra ID user lookups, through the registered operations.
// Registered as extension operations (dataverse-operations.mjs).
// The built-in RetrieveUserPrivileges and RetrievePrincipalAccess stay in dataverse-api.mjs and are not registered here.
import { DataError } from './data-error.mjs';
import { parseEntityReference } from './entity-reference.mjs';
import { principalAccessesOf } from './plugin-platform-messages.mjs';
import { objectTypeCode } from './dataverse-metadata.mjs';
import { assertNoParentLoop } from './dataverse-hierarchy.mjs';
import {
  ACCESS_RIGHTS,
  DEPTH,
  assertCanJoinTeam,
  assertTeamCanHoldRoles,
  businessUnitOf,
  grantAccess,
  grantNewRole,
  isKeptByReplace,
  listsPrivilege,
  ownerColumns,
  ownershipOf,
  privilegeName,
  revokeAccess,
  seedTablePrivileges,
  setBusinessUnit,
  teamsOfUser,
  uuidV5,
} from './dataverse-security.mjs';
import { AUDIT_ACTION, writeAudit } from './dataverse-audit.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { RECORD_FILTER_DEPTH } from './record-filter.mjs';
import { metadataCacheMiss } from './dataverse-operation-signatures.mjs';
import { sqlGuidSortKey } from './dataverse-values.mjs';
import { joinSolution } from './dataverse-metadata-relationships.mjs';

// PrivilegeDepth enum values: Basic 0, Local 1, Deep 2, Global 3. Accepts the name or the number.
const DEPTH_ENUM = ['Basic', 'Local', 'Deep', 'Global'];
const ACCESS_TEAM = 1;
// The privilege check each access right needs (authorize operation).
const RIGHT_OPERATION = {
  Read: 'read',
  Write: 'write',
  Append: 'append',
  AppendTo: 'appendto',
  Create: 'create',
  Delete: 'delete',
  Share: 'share',
  Assign: 'assign',
};
const TEAM_TEMPLATE_FIELDS = {
  teamtemplateid: 'uniqueidentifier',
  teamtemplatename: 'nvarchar',
  objecttypecode: 'int',
  defaultaccessrightsmask: 'int',
  issystem: 'bit',
  description: 'nvarchar',
};
const TEAM_TEMPLATE_SCHEMA = { tables: { teamtemplate: { logicalName: 'teamtemplate', schemaName: 'TeamTemplate' } } };
const RECORD_TEAM_PARAMS = [
  ['Record', 'mscrm.crmbaseentity'],
  ['TeamTemplate', 'mscrm.teamtemplate'],
];

const key = (value) => String(value ?? '').toLowerCase();
const sameId = (a, b) => key(a) === key(b);
const tableOf = (store, logical) => (store.state.tables[logical] ??= []);
const listOf = (value) => {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  return [value];
};
const body = (c) => (typeof c.body === 'string' ? JSON.parse(c.body || '{}') : (c.body ?? {}));
const notFound = (logical, id) => new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id });
// Refusals carry the Dataverse inner code; InvalidArgument (0x80040203) is the default for an argument the platform rejects.
const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });

function maskOf(depth) {
  const name = /^\d+$/.test(String(depth))
    ? DEPTH_ENUM[Number(depth)]
    : DEPTH_ENUM.find((n) => n.toLowerCase() === String(depth).toLowerCase());
  if (!name) throw invalid(`Invalid privilege depth ${depth}.`);
  return DEPTH[name];
}
// 16 is a record-filter grant (PrivilegeDepth RecordFilter; record-filter.mjs).
const depthName = (mask) =>
  Number(mask) === RECORD_FILTER_DEPTH
    ? 'RecordFilter'
    : (Object.keys(DEPTH).find((name) => DEPTH[name] === Number(mask)) ?? 'Basic');
const accessNames = (mask) =>
  Object.keys(ACCESS_RIGHTS)
    .filter((right) => Number(mask) & ACCESS_RIGHTS[right])
    .map((right) => `${right}Access`)
    .join(', ') || 'None';
const principalType = (store, id) =>
  `#Microsoft.Dynamics.CRM.${tableOf(store, 'systemuser').some((u) => sameId(u.systemuserid, id)) ? 'systemuser' : 'team'}`;

function removeWhere(rows, predicate) {
  for (let i = rows.length - 1; i >= 0; i--) if (predicate(rows[i])) rows.splice(i, 1);
}

// A Boolean function parameter, as a value or as its text.
const isTrue = (value) => value === true || value === 'true';

// RolePrivilege entries for a set of lowercase role ids.
// A privilege Mirage made for its own tables beside the organization's supplied ones (`localonly`) is no privilege the
// organization lists (live operations-functions RetrieveAadUserPrivileges.success).
function entriesOf(store, roleIds) {
  const roles = new Map(tableOf(store, 'role').map((r) => [key(r.roleid), r]));
  const privileges = new Map(tableOf(store, 'privilege').map((p) => [key(p.privilegeid), p]));
  return tableOf(store, 'roleprivileges')
    .filter((g) => roleIds.has(key(refId(g.roleid))) && !privileges.get(key(refId(g.privilegeid)))?.localonly)
    .map((g) => ({
      Depth: depthName(g.privilegedepthmask),
      PrivilegeId: refId(g.privilegeid),
      BusinessUnitId: refId(roles.get(key(refId(g.roleid)))?.businessunitid) ?? null,
      PrivilegeName: privileges.get(key(refId(g.privilegeid)))?.name ?? '',
      ...recordFilterOf(store, refId(g.recordfilterid)),
    }));
}

// Entries in SQL Server uniqueidentifier order of their PrivilegeId.
const inKeyOrder = (entries) =>
  entries
    .map((entry) => ({ entry, order: sqlGuidSortKey(entry.PrivilegeId) ?? '' }))
    .sort((a, b) => (a.order < b.order ? -1 : Number(a.order > b.order)))
    .map(({ entry }) => entry);
// A RolePrivilege without a record filter carries the empty id and name (recorded native RetrieveAadUserPrivileges).
const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';
const NO_RECORD_FILTER = { RecordFilterId: EMPTY_GUID, RecordFilterUniqueName: '' };
// The wire RolePrivilege of a security-model entry, whose RecordFilterId is null without a filter.
// The platform lists a user's privileges by PrivilegeId (live gaps ops.retrieve-user-privileges).
export const byPrivilegeId = (a, b) => {
  const [x, y] = [String(a.PrivilegeId).toLowerCase(), String(b.PrivilegeId).toLowerCase()];
  return x < y ? -1 : Number(x > y);
};
export const asRolePrivilege = (p) => ({
  ...p,
  RecordFilterId: p.RecordFilterId ?? NO_RECORD_FILTER.RecordFilterId,
  RecordFilterUniqueName: p.RecordFilterUniqueName ?? NO_RECORD_FILTER.RecordFilterUniqueName,
});
function recordFilterOf(store, id) {
  if (!id) return NO_RECORD_FILTER;
  const filter = tableOf(store, 'recordfilter').find((row) => sameId(row.recordfilterid, id));
  return { RecordFilterId: id, RecordFilterUniqueName: filter?.uniquename ?? '' };
}

// Privileges named by id or name must exist (recorded native RetrieveUserPrivilegeByPrivilege*.absent and
// RetrieveAadUserSetOfPrivilegesBy*.absent check them before the user; the bound RetrieveUserSetOfPrivilegesBy* read the user first).
function assertPrivilegesExist(store, values, by) {
  const rows = tableOf(store, 'privilege');
  for (const value of values) {
    const found =
      by === 'id' ? rows.some((p) => sameId(p.privilegeid, value)) : rows.some((p) => p.name === String(value));
    if (!found) throw invalid(`The privilege(${value}) does not exist.`);
  }
}

// Role ids (lowercase) a user holds directly or through its team memberships.
function roleIdsOfUser(store, userId) {
  const teams = new Set(teamsOfUser(store, userId));
  const direct = tableOf(store, 'systemuserroles')
    .filter((r) => sameId(refId(r.systemuserid), userId))
    .map((r) => key(refId(r.roleid)));
  const viaTeams = tableOf(store, 'teamroles')
    .filter((t) => teams.has(key(refId(t.teamid))))
    .map((t) => key(refId(t.roleid)));
  return new Set([...direct, ...viaTeams]);
}

function systemuserOf(store, id) {
  const found = tableOf(store, 'systemuser').find((u) => sameId(u.systemuserid, id));
  if (!found) throw notFound('systemuser', id);
  return found;
}

// The Entra functions read their object id first (live list-bg-enhanced c-look *.zero, 2026-12-25).
function assertDirectoryObjectId(id) {
  if (sameId(id, EMPTY_GUID)) throw invalid('Expected non-empty Guid.');
}
// The Entra ID object id is the lookup key for the AAD functions. An id that Entra does not know is refused (live
// list-bg-enhanced c-look *.old and *.random, 2026-12-25). On 2026-12-17 the same request for the same id answered an empty
// list (operations-functions RetrieveAadUserRoles.absent): the platform changed, not the kind of id. An Entra object without
// a Dataverse user is not recorded; Mirage knows no such object, so it answers as for an unknown id.
function systemuserByAad(store, directoryObjectId) {
  const found = tableOf(store, 'systemuser').find((u) => sameId(u.azureactivedirectoryobjectid, directoryObjectId));
  if (!found)
    throw new DataError(
      `The User Object Id (${key(directoryObjectId)}) does not exist. Ensure User account exists in AAD or Microsoft Entra ID.`,
      400,
      'InvalidRequest',
      { innerCode: '0x80041d28' },
    );
  return found;
}

// The SYSTEM user (seeded with the System Administrator role, dataverse-security.mjs): the identity of internal reads.
// The simulator's own SYSTEM user, which holds System Administrator; a supplied row of the same name may hold no role
// (live operations-functions RetrieveAadUserRoles.success).
function systemUser(store) {
  const organizationId = organizationRecord(store)?.organizationid;
  const own = organizationId ? uuidV5(organizationId, 'systemuser:SYSTEM') : null;
  const users = tableOf(store, 'systemuser');
  const found = users.find((u) => own && sameId(u.systemuserid, own)) ?? users.find((u) => u.fullname === 'SYSTEM');
  if (!found) throw notFound('systemuser', 'SYSTEM');
  return found;
}

// Whether the caller may read the row of a user.
function mayReadUser(principals, caller, row) {
  try {
    principals.authorize({ user: caller, entity: 'systemuser', operation: 'read', row });
    return true;
  } catch (error) {
    if (error.status === 403) return false;
    throw error;
  }
}

// A role row of RetrieveAadUserRoles: the columns that hold a value, with the user's link columns before the first managed
// property (or last).
function linkedRole(row, user) {
  const linked = {
    su_x002e_systemuserid: user.systemuserid,
    su_x002e_azureactivedirectoryobjectid: user.azureactivedirectoryobjectid ?? null,
    su_x002e_fullname: user.fullname ?? null,
  };
  const out = {};
  let placed = false;
  for (const [name, value] of Object.entries(row)) {
    if (value === null) continue;
    if (!placed && value?.ManagedPropertyLogicalName !== undefined) {
      Object.assign(out, linked);
      placed = true;
    }
    out[name] = value;
  }
  return placed ? out : Object.assign(out, linked);
}

function privilegeRow(store, privilegeId) {
  const found = tableOf(store, 'privilege').find((p) => sameId(p.privilegeid, privilegeId));
  if (!found) throw notFound('privilege', privilegeId);
  return found;
}

// A privilege argument is a RolePrivilege PrivilegeId (Edm.Guid) in lists, or a privilege entity reference in RemovePrivilegeRole.
function privilegeIdOf(api, value) {
  return value?.privilegeid ?? targetRef(api, value).id;
}

// Every entry of a Privileges list is checked before the first write: one unknown privilege or depth refuses the whole list.
function grantsOf(store, list) {
  return listOf(list).map((entry) => ({
    privilege: privilegeRow(store, refId(entry.PrivilegeId)),
    mask: maskOf(entry.Depth),
  }));
}

function upsertGrant(store, roleId, { privilege, mask }) {
  const rows = tableOf(store, 'roleprivileges');
  const existing = rows.find(
    (g) => sameId(refId(g.roleid), roleId) && sameId(refId(g.privilegeid), privilege.privilegeid),
  );
  if (existing) existing.privilegedepthmask = mask;
  else
    rows.push({
      roleprivilegeid: uuidV5(roleId, privilege.privilegeid),
      roleid: ref('role', roleId),
      privilegeid: ref('privilege', privilege.privilegeid),
      privilegedepthmask: mask,
    });
}

// Takes from a role each privilege whose id `revoked` confirms.
function revokeGrants(store, roleId, revoked) {
  removeWhere(
    tableOf(store, 'roleprivileges'),
    (g) => sameId(refId(g.roleid), roleId) && revoked(refId(g.privilegeid)),
  );
}

// Names listed in the refusal of a role or of its privileges. One was recorded; the limit and more than one are not.
const MISSING_LISTED = 5;
// The common end of the two refusals below (recorded 2026-12-23, two runs): who tried what, and the privileges it lacks.
function lackedPrivileges(user, action, missing) {
  const listed = missing.slice(0, MISSING_LISTED).map((g) => `${g.name}(${g.id})/${depthName(g.mask)}/${g.unit} \r\n`);
  return (
    `Calling user (systemuserid=${user.systemuserid}, UserBU=${refId(user.businessunitid) ?? ''}) attempted ` +
    `action='${action}' doesn't have ${missing.length} privilege(s). Please add missing privilege(s) to user either by ` +
    'assigning a role with those privileges or by adding user to a team with the privileges for the action to succeed. ' +
    `First ${listed.length} missed role privilege(s) in format PrivilegeName(PrivilegeId)/Depth/BusinessUnitId are: ` +
    `${listed.join('')}.`
  );
}

// RoleUpdateValidationFailure (0x80048d3c): a role update may add, raise, lower or remove a privilege only at a depth the
// caller holds. The action AddPrivileges is recorded; the other two are named after their messages.
export const roleUpdateDenied = (user, action, missing) =>
  new DataError(
    'Add/Update/Removal of privilege(s) on a Role requires calling user to have the privilege(s) being modified. ' +
      lackedPrivileges(user, action, missing),
    403,
    'PrivilegeDenied',
    { innerCode: '0x80048d3c' },
  );

// AssignRoleValidationFailure (0x80048d3b).
const roleAssignmentDenied = (user, action, missing) =>
  new DataError(
    'Assigning or Removing a role of User/Team requires the calling user to have all the privilege(s) of a role being ' +
      'assigned/removed. Refer to the following link for more details: https://go.microsoft.com/fwlink/?linkid=2248640. ' +
      lackedPrivileges(user, action, missing),
    403,
    'PrivilegeDenied',
    { innerCode: '0x80048d3b' },
  );
// The action such a refusal names. The ones that take a role from a user or a member from a team are named after the others.
const LINK_ACTIONS = {
  systemuserroles_association: { give: 'PreAssignUserRoleChecks', take: 'PreRemoveUserRoleChecks' },
  teamroles_association: { give: 'PreAssignTeamRoleChecks', take: 'PreRemoveTeamRoleChecks' },
  teammembership_association: { give: 'PreAddMembersChecks', take: 'PreRemoveMembersChecks' },
};
const linkAction = (link, associate) => LINK_ACTIONS[link][associate ? 'give' : 'take'];

// A caller gives or takes a role only when it holds each of the role's privileges, at the depth and from the business unit
// `unit` the role reaches there (Learn "Assign a security role to a user": no role with more privileges than the assigner's).
// SYSTEM, an explicit local grant and a portal's own writes are not limited by a user's roles.
const limitedByRoles = (c) => Boolean(c.user) && !c.portal && c.rolesApply !== false;
function assertCallerHoldsRoles(api, c, roleIds, unit, action) {
  if (!limitedByRoles(c) || !roleIds.length) return;
  const missing = api.principals.missingGrants(c.user, api.principals.roleGrants(roleIds, unit));
  if (missing.length) throw roleAssignmentDenied(c.user, action, missing);
}
// Giving or taking a role needs prvAssignRole besides the rights on the two rows (recorded 2026-12-23, two runs).
function assertCallerAssignsRoles(api, c) {
  if (!limitedByRoles(c)) return;
  const granted = api.principals.privileges(c.user).get('prvAssignRole') > 0;
  if (!granted) throw api.principals.deniedError(c.user, 'prvAssignRole', 'role');
}
const rolesOfTeam = (store, teamId) =>
  tableOf(store, 'teamroles')
    .filter((link) => sameId(refId(link.teamid), teamId))
    .map((link) => refId(link.roleid));
const unitOfRow = (store, logical, id) =>
  refId(tableOf(store, logical).find((row) => sameId(row[`${logical}id`], id))?.businessunitid) ?? null;
// Members of an owner team gain what its roles give, so adding one needs those privileges too (recorded 2026-12-23, two
// runs). Removing one from a team with other privileges is not recorded; it follows the same rule here.
const assertCallerHoldsTeamRoles = (api, c, teamId, associate) =>
  assertCallerHoldsRoles(
    api,
    c,
    rolesOfTeam(api.store, teamId),
    unitOfRow(api.store, 'team', teamId),
    linkAction('teammembership_association', associate),
  );

// The many-to-many links that hand a role's privileges on: the intersect table and the navigation property (the same name on
// both sides), and the tables each links.
const LINK_OF_TABLE = {
  systemuserroles: 'systemuserroles_association',
  teamroles: 'teamroles_association',
  teammembership: 'teammembership_association',
};
const LINK_TABLES = {
  systemuserroles_association: ['systemuser', 'role'],
  teamroles_association: ['team', 'role'],
  teammembership_association: ['team', 'systemuser'],
};

// One pair of a link: { systemuser | team, role | systemuser } ids.
function assertRoleLink(api, c, link, ids, associate) {
  if (link === 'teammembership_association') return assertCallerHoldsTeamRoles(api, c, ids.team, associate);
  assertCallerAssignsRoles(api, c);
  if (link === 'teamroles_association' && associate) assertTeamCanHoldRoles(api.store, ids.team);
  const holder = link === 'teamroles_association' ? 'team' : 'systemuser';
  assertCallerHoldsRoles(api, c, [ids.role], unitOfRow(api.store, holder, ids[holder]), linkAction(link, associate));
  if (holder === 'systemuser' && associate) assertRoleOfUnit(api.store, ids);
}

// A user holds only roles of its own business unit (recorded).
function assertRoleOfUnit(store, { systemuser, role }) {
  const userUnit = unitOfRow(store, 'systemuser', systemuser),
    roleUnit = unitOfRow(store, 'role', role);
  if (!userUnit || !roleUnit || sameId(userUnit, roleUnit)) return;
  if (ownsAcrossUnits(store)) return;
  throw invalid(
    "Cannot associate security role because the security role's Business Unit is not the same as the user's Business Unit. " +
      `Details: userid=${key(systemuser)}, userBU=${key(userUnit)}, roleId=${key(role)}, roleBU=${key(roleUnit)}`,
    '0x80041409',
  );
}

// After a user's move the rows it owns take its business unit in a system job, whether or not the user has a role then
// (recorded). The job changes the unit and the row version only; until it ran, the rows have the unit the user left.
const UNIT_JOB = { name: 'Update business unit for all records to Owner Business Unit', operationtype: 95 };
async function startUnitJob(api, c, userId) {
  if (keepsRecordUnits(api.store)) return;
  // A restart runs the job again from its row: rows that have the unit already stay as they are.
  const saved = { work: 'ownedUnits', input: userId };
  await api.systemJob?.({ ...UNIT_JOB, callerId: (c.user ?? c.caller)?.systemuserid, saved }, () =>
    moveOwnedUnits(api, userId),
  );
}
const moveOwnedUnits = (api, userId) =>
  api.change(() => api.store.transact(() => refreshOwnedUnits(api, userId), { isolated: true }));
function refreshOwnedUnits(api, userId) {
  const { store } = api;
  const unit = unitOfRow(store, 'systemuser', userId);
  if (!unit) return;
  for (const [logical, mapping] of Object.entries(store.state.mappings)) {
    if (ownershipOf(logical, null, mapping) !== 'user') continue;
    const rows = store.state.tables[logical] ?? [];
    for (let index = 0; index < rows.length; index++) {
      const current = refId(rows[index].owningbusinessunit);
      if (!current || sameId(current, unit) || !sameId(refId(rows[index].ownerid), userId)) continue;
      api.records.systemChangeInternal(logical, rows, index, { owningbusinessunit: ref('businessunit', unit) });
    }
  }
}
// An ordinary update of a user's business unit starts the same job (one recorded run). Its roles stay until that is settled.
function followUnitUpdate(api, c, mapping, { operation, row, previous }) {
  const unit = refId(row?.businessunitid);
  if (mapping.logicalName !== 'systemuser' || operation !== 'update' || !unit) return;
  if (sameId(unit, refId(previous.businessunitid))) return;
  const start = async () => {
    try {
      await startUnitJob(api, c, row.systemuserid);
    } catch (error) {
      api.log?.('dataverse business unit job failed', { message: error?.message });
    }
  };
  if (api.store.inTransaction()) api.store.onCommit(start);
  else void start();
}

// The row ids that a create binds through a collection navigation ("<navigation>@odata.bind": ["/roles(<id>)", ...]).
const boundIds = (data, navigation) =>
  listOf(data[`${navigation}@odata.bind`])
    .map((value) => parseEntityReference(value)?.id)
    .filter(Boolean);
// The business unit a new user or team is created in, when the payload names one.
const boundUnit = (data) =>
  refId(data.businessunitid) ?? parseEntityReference(data['businessunitid@odata.bind'])?.id ?? null;

// A new user, team or role can carry its links: the same rule holds for them.
function assertCreatedLinks(api, c, logical, data) {
  const roles = (link, unit) => {
    const ids = boundIds(data, link);
    if (ids.length) assertCallerAssignsRoles(api, c);
    assertCallerHoldsRoles(api, c, ids, unit, linkAction(link, true));
  };
  if (logical === 'team') roles('teamroles_association', boundUnit(data));
  if (logical !== 'systemuser') return;
  roles('systemuserroles_association', boundUnit(data));
  for (const teamId of boundIds(data, 'teammembership_association')) assertCallerHoldsTeamRoles(api, c, teamId, true);
}

function guardRoleLinks(api, c, mapping, { operation, data, existing }) {
  const logical = mapping.logicalName;
  if (operation === 'associate' || operation === 'disassociate') {
    const link = key(data?.relationship);
    const tables = LINK_TABLES[link];
    if (!tables?.includes(logical)) return;
    const other = tables.find((table) => table !== logical);
    assertRoleLink(api, c, link, { [logical]: existing[`${logical}id`], [other]: data.id }, operation === 'associate');
  } else if (operation === 'create') assertCreatedLinks(api, c, logical, data ?? {});
  else if (operation === 'delete') guardLinkRows(api, c, mapping, { operation, previous: existing });
}

// A write of a link row itself (/systemuserrolescollection, ...) gives and takes the same as the association, and a write of a
// role's privilege row is a role update. An update takes what the row gave before and gives what it says now.
function guardLinkRows(api, c, mapping, { operation, row, previous }) {
  const link = LINK_OF_TABLE[mapping.logicalName];
  const given = operation === 'delete' ? null : row,
    taken = operation === 'create' ? null : previous;
  if (link) {
    const idsOf = (pair) => Object.fromEntries(LINK_TABLES[link].map((table) => [table, refId(pair[`${table}id`])]));
    for (const [pair, associate] of [
      [taken, false],
      [given, true],
    ].filter(([row]) => row)) {
      const ids = idsOf(pair);
      assertHolderWritable(api, c, link, ids);
      assertRoleLink(api, c, link, ids, associate);
    }
  } else if (mapping.logicalName === 'roleprivileges' && limitedByRoles(c)) {
    if (taken) assertPrivilegeRow(api, c, taken, 0);
    if (given) assertPrivilegeRow(api, c, given, Number(given.privilegedepthmask ?? 0));
  }
}

// The user or team of a link row, unless it is gone and only its link is left: a change of the link changes that row.
function assertHolderWritable(api, c, link, ids) {
  const [holder] = LINK_TABLES[link];
  const exists = tableOf(api.store, holder).some((row) => sameId(row[`${holder}id`], ids[holder]));
  if (limitedByRoles(c) && exists) authorizeTarget(api, c, holder, ids[holder]);
}

function assertPrivilegeRow(api, c, row, mask) {
  const roleId = refId(row.roleid),
    privilegeId = refId(row.privilegeid);
  if (!roleId || !privilegeId) return;
  authorizeTarget(api, c, 'role', roleId);
  const privilege = privilegeRow(api.store, privilegeId);
  assertCallerHoldsChanges(api, c, mask ? 'AddPrivileges' : 'RemovePrivilege', roleId, [{ privilege, mask }]);
}

// A role's grant of one privilege ({ mask, recordFilterId }), or undefined.
function roleGrantOf(store, roleId, privilegeId) {
  const grant = tableOf(store, 'roleprivileges').find(
    (g) => sameId(refId(g.roleid), roleId) && sameId(refId(g.privilegeid), privilegeId),
  );
  return grant && { mask: Number(grant.privilegedepthmask), recordFilterId: key(refId(grant.recordfilterid)) || null };
}

// The changes a Replace makes: its new grants, plus each privilege the role holds now that the new set drops (mask 0). The ones
// for SharePoint stay.
function replaceChanges(store, roleId, grants) {
  const kept = new Set(grants.map((g) => key(g.privilege.privilegeid)));
  const dropped = tableOf(store, 'roleprivileges')
    .filter((g) => sameId(refId(g.roleid), roleId) && !kept.has(key(refId(g.privilegeid))))
    .map((g) => tableOf(store, 'privilege').find((p) => sameId(p.privilegeid, refId(g.privilegeid))))
    .filter((privilege) => privilege && !isKeptByReplace(privilege))
    .map((privilege) => ({ privilege, mask: 0 }));
  return [...grants, ...dropped];
}

// Each change needs the caller to hold the privilege at the role's current depth and at the depth it ends with, from the
// role's business unit. A grant the role already has at the same depth needs nothing.
function assertCallerHoldsChanges(api, c, action, roleId, changes) {
  const { store, principals } = api;
  const unit = key(unitOfRow(store, 'role', roleId));
  const missing = changes.flatMap(({ privilege, mask }) => {
    const current = roleGrantOf(store, roleId, privilege.privilegeid);
    if ((current?.mask ?? 0) === mask) return [];
    const needed = [...(mask ? [{ mask, recordFilterId: null }] : []), ...(current ? [current] : [])];
    const grants = needed.map((grant) => ({ ...grant, id: privilege.privilegeid, name: privilege.name, unit }));
    // One entry for a privilege: the depth it ends with, else the one it has.
    return principals.missingGrants(c.user, grants).slice(0, 1);
  });
  if (missing.length) throw roleUpdateDenied(c.user, action, missing);
}

// Access origin for RetrieveAccessOrigin, in the documented order (security-sharing-assigning#determine-why-a-user-has-access).
function accessOriginOf(store, { principal, teams, logical, objectId, row }) {
  const owner = refId(row.ownerid);
  if (sameId(owner, principal)) return `PrincipalId is object owner (${objectId})`;
  const ownerTeam = teams.find((t) => sameId(t, owner));
  if (ownerTeam) return `PrincipalId is member of team (${ownerTeam}) who is object owner (${objectId})`;
  const shares = tableOf(store, 'principalobjectaccess').filter(
    (s) => sameId(s.objectid, objectId) && sameId(s.objecttypecode, logical),
  );
  if (shares.some((s) => sameId(refId(s.principalid), principal)))
    return `PrincipalId has direct poa access to object (${objectId})`;
  for (const share of shares) {
    const team = teams.find((t) => sameId(t, refId(share.principalid)));
    if (team) return `PrincipalId is member of team (${team}) who has poa access to object (${objectId})`;
  }
  return 'Access origin could not be found. Access does not come from POA table or object ownership.';
}

// Team membership the platform refuses: Entra and office group teams (teamtype 2 and 3), and a business unit's default team.
function assertTeamAcceptsMembers(store, target) {
  // The router passes the row of an entity-bound target; the lookup covers a caller that passes only the id.
  const row = target.row ?? tableOf(store, 'team').find((t) => sameId(t.teamid, target.id));
  if (Number(row?.teamtype) >= 2) {
    throw invalid(
      `Team with Id = ${target.id} has type ${row.teamtype}. It's not allowed to add members to Microsoft Entra security group teams or office group teams.`,
      '0x80040208',
    );
  }
  // The wording of the default team refusal is a guess; 0x8004830B is the documented code.
  if (row?.isdefault === true)
    throw invalid(
      `Team with Id = ${target.id} is the default team of its business unit; members cannot be added to or removed from it.`,
      '0x8004830B',
    );
}

// Members are systemuser references; the @odata.type is required, or the platform cannot tell a user from a team.
function membersOf(c) {
  return listOf(body(c).Members).map((m) => {
    const id = m?.ownerid ?? m?.systemuserid;
    if (!/systemuser$/i.test(String(m?.['@odata.type'] ?? '')) || !id)
      throw invalid('EdmEntityObject passed should have the key property value set.');
    return id;
  });
}

function addMember(store, teamId, userId) {
  const rows = tableOf(store, 'teammembership');
  if (rows.some((m) => sameId(refId(m.teamid), teamId) && sameId(refId(m.systemuserid), userId))) return;
  rows.push({
    teammembershipid: uuidV5(teamId, userId),
    systemuserid: ref('systemuser', userId),
    teamid: ref('team', teamId),
  });
}

// Entity id from { "@odata.id": "widgets(<guid>)" } or a bare reference string.
function targetRef(api, value) {
  // A typed reference: { "@odata.type": "Microsoft.Dynamics.CRM.<table>", "<table>id": "<guid>" }.
  const typed = /^#?Microsoft\.Dynamics\.CRM\.([a-z_][a-z0-9_]*)$/i.exec(String(value?.['@odata.type'] ?? ''));
  if (typed && value?.['@odata.id'] == null) {
    let mapping;
    try {
      mapping = api.store.resolveMapping(typed[1]);
    } catch {
      throw invalid('Invalid argument.');
    }
    const id = /^[0-9a-f-]{36}$/i.exec(String(value[mapping.idColumn] ?? ''))?.[0];
    if (!id) throw invalid('Invalid argument.');
    return { mapping, id };
  }
  const text = String(value?.['@odata.id'] ?? value ?? '');
  const match = /(?<![a-z0-9_])\d*([a-z_][a-z0-9_]*)\(\s*'?([0-9a-f-]{36})'?\s*\)\s*$/i.exec(text);
  if (!match) throw invalid('Invalid argument.');
  return { mapping: api.store.resolveMapping(match[1]), id: match[2] };
}

// The teamtemplate mapping and table, which every install and reset must have (the platform table always exists).
// Insert-only and idempotent. The privileges come from seedSecurity, which runs after install and reset.
function seedTeamTemplateTable(store) {
  store.state.mappings.teamtemplate ??= {
    logicalName: 'teamtemplate',
    entitySet: 'teamtemplates',
    idColumn: 'teamtemplateid',
    nameColumn: 'teamtemplatename',
    userConfigured: true,
    // Seeded for the Dataverse API only, as in dataverse-security.mjs.
    dataverseOnly: true,
    fields: Object.fromEntries(
      Object.entries(TEAM_TEMPLATE_FIELDS).map(([field, type]) => [field, { dataverseType: type }]),
    ),
    relationships: {},
  };
  tableOf(store, 'teamtemplate');
}

/**
 * Seeds the teamtemplate table and its privileges. Insert-only and idempotent: an existing mapping or row is left as it is.
 * Called before the record-team operations, and by tests that need a template to exist.
 */
export async function ensureTeamTemplates(store) {
  seedTeamTemplateTable(store);
  const org = organizationRecord(store);
  return seedTablePrivileges(store, { organizationId: org?.organizationid }, 'teamtemplate', {
    schema: TEAM_TEMPLATE_SCHEMA,
  });
}

function templateOf(store, teamTemplateId) {
  const found = tableOf(store, 'teamtemplate').find((t) => sameId(t.teamtemplateid, teamTemplateId));
  if (!found) throw notFound('teamtemplate', teamTemplateId);
  return found;
}

// The system-managed access team for one template and one record, or null before the first member is added.
const accessTeamOf = (store, teamTemplateId, recordId) =>
  tableOf(store, 'team').find(
    (t) =>
      t.systemmanaged === true &&
      sameId(refId(t.teamtemplateid), teamTemplateId) &&
      sameId(refId(t.regardingobjectid), recordId),
  ) ?? null;

// The store write options of a row the caller changes: the caller is stamped as modifiedby, and the row version advances.
export const callerWriteOptions = (api, c) => ({
  systemColumns: (mapping) =>
    api.principals.systemColumns({ user: c.user, caller: c.onBehalfOf ?? c.caller, mapping, create: false }),
});

// Owned records of a user move to `to` (a systemuser or team reference). The caller needs Assign on each row, and each row is
// written through the store, which advances its version and stamps the caller.
function reassignOwned(api, c, fromId, to) {
  const { store } = api;
  for (const [logical, mapping] of Object.entries(store.state.mappings)) {
    if (ownershipOf(logical, null, mapping) !== 'user') continue;
    for (const row of tableOf(store, logical)) {
      if (!sameId(refId(row.ownerid), fromId)) continue;
      api.principals.authorize({ user: c.user, entity: logical, operation: 'assign', row, mapping });
      store.updateRecord(
        logical,
        row[mapping.idColumn],
        ownerColumns(store, to),
        c.identity,
        callerWriteOptions(api, c),
      );
    }
  }
}

/** The caller needs access to the stored row a message reads or changes, not only the privilege at some depth. */
export function authorizeTarget(api, c, logical, id, operation = 'write') {
  const row = tableOf(api.store, logical).find((candidate) => sameId(candidate[`${logical}id`], id));
  if (!row) throw notFound(logical, id);
  const mapping = api.store.resolveMapping(logical);
  api.principals.authorize({ user: c.user, entity: logical, operation, row, mapping });
}

function operations(api) {
  const { store } = api;
  // Every write is one store transaction inside the change queue: a refusal part-way through rolls the whole message back,
  // and the store revision moves so cached privilege indexes see the change. Isolated, so the helpers that open their own
  // store.transact (grantAccess, setBusinessUnit, seedTablePrivileges) join it: a plain nested transact would wait behind
  // this one and never finish. A throw discards the working copy.
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  const need = (c, privilege, entity) => {
    // A missing privilege reads undefined: only a positive depth grants it.
    const granted = api.principals.privileges(c.user).get(privilege) > 0;
    if (!granted) throw api.principals.deniedError(c.user, privilege, entity);
  };
  // A complex response carries its Web API context, as the other Dataverse modules' function responses do.
  const respond = (c, name, body) => ({
    status: 200,
    body: { '@odata.context': contextUrl(c.origin, c.version, `Microsoft.Dynamics.CRM.${name}Response`), ...body },
  });
  // Rows of a collection function, formatted as a GET on the table (the caller's $select, row privileges and lookup columns).
  // `user` is the principal the read runs as: the caller by default, the SYSTEM user for an operation that needs no privilege.
  const collectionOf = (c, logical, ids, user = c.user) => messageCollection(api, c, logical, ids, user);
  // Privileges a user holds directly or through team roles (team grants report Basic), filtered by a predicate.
  // Team membership changes, for the Web API (write answers a promise) and a plug-in's SDK Execute (a synchronous write).
  const afterWrite = (written, answer) => (typeof written?.then === 'function' ? written.then(() => answer) : answer);
  const addMembersTeam = (c, writeMembers) => {
    need(c, 'prvWriteTeam', 'team');
    const teamId = c.target.id,
      members = membersOf(c);
    assertTeamAcceptsMembers(store, c.target);
    authorizeTarget(api, c, 'team', teamId);
    members.forEach((id) => assertCanJoinTeam(store, id));
    assertCallerHoldsTeamRoles(api, c, teamId, true);
    return afterWrite(
      writeMembers(() => {
        for (const id of members) addMember(store, teamId, id);
      }),
      { status: 204 },
    );
  };
  const removeMembersTeam = (c, writeMembers) => {
    need(c, 'prvWriteTeam', 'team');
    const teamId = c.target.id,
      members = membersOf(c);
    assertTeamAcceptsMembers(store, c.target);
    authorizeTarget(api, c, 'team', teamId);
    assertCallerHoldsTeamRoles(api, c, teamId, false);
    return afterWrite(
      writeMembers(() => {
        removeWhere(
          tableOf(store, 'teammembership'),
          (m) => sameId(refId(m.teamid), teamId) && members.some((id) => sameId(refId(m.systemuserid), id)),
        );
      }),
      { status: 204 },
    );
  };
  // Unlike RetrieveUserPrivileges, these list the privileges of team roles that give team privileges only; ExcludeTeamBasic
  // leaves those out but for the ones at Global depth (recorded for RetrieveUserPrivilegeByPrivilegeName).
  const userPrivileges = (c, name, keep, requested) => {
    need(c, 'prvReadUser', 'systemuser');
    if (requested) assertPrivilegesExist(store, ...requested);
    if (!api.principals.byId(c.target.id)) throw notFound('systemuser', c.target.id);
    authorizeTarget(api, c, 'systemuser', c.target.id, 'read');
    return respond(c, name, {
      RolePrivileges: api.principals
        .retrieveUserPrivileges(c.target.id, {
          teamOnly: (mask) => mask === DEPTH.Global || !isTrue(c.params?.ExcludeTeamBasic),
        })
        .filter(keep)
        .map(asRolePrivilege)
        .sort(byPrivilegeId),
    });
  };
  // Checks shared by the record-team actions: the caller's privileges on systemuser and teamtemplate, the record, the template
  // (which must be for the record's table) and the caller's Share access on the record.
  const recordTeamContext = (c) => {
    need(c, 'prvReadUser', 'systemuser');
    need(c, 'prvReadTeamTemplate', 'teamtemplate');
    const { mapping, id } = targetRef(api, body(c).Record);
    const row = store.get(mapping.logicalName, id, c.identity);
    if (!row) throw notFound(mapping.logicalName, id);
    const template = templateOf(store, targetRef(api, body(c).TeamTemplate).id);
    if (Number(template.objecttypecode) !== objectTypeCode(mapping.logicalName))
      throw invalid(`The team template is not for the ${mapping.logicalName} table.`);
    api.principals.authorize({ user: c.user, entity: mapping.logicalName, operation: 'share', row, mapping });
    return { mapping, id, row, template };
  };

  return [
    {
      name: 'AddPrivilegesRole',
      kind: 'action',
      binding: 'entity',
      entity: 'role',
      // Declared by the role actions in dataverse-metadata.mjs (CSDL_ROLE_ACTIONS); an empty string adds no second declaration.
      csdl: '',
      handle: async (c) => {
        need(c, 'prvWriteRole', 'role');
        const roleId = c.target.id,
          grants = grantsOf(store, body(c).Privileges);
        authorizeTarget(api, c, 'role', roleId);
        assertCallerHoldsChanges(api, c, 'AddPrivileges', roleId, grants);
        // A caller that holds the privileges needs these two as well, in this order (recorded 2026-12-23, two runs). Whether
        // RemovePrivilegeRole and ReplacePrivilegesRole need them is not recorded.
        for (const name of ['prvReadSolution', 'prvWriteSolution'])
          if (listsPrivilege(store, name)) need(c, name, 'solution');
        await write(async () => {
          for (const grant of grants) upsertGrant(store, roleId, grant);
          joinSolution(api, c, 'role', roleId);
          await writeAudit(api, {
            entity: 'role',
            id: roleId,
            action: AUDIT_ACTION.addPrivilegesToRole,
            identity: c.identity,
          });
        });
        return { status: 204 };
      },
    },
    {
      name: 'RemovePrivilegeRole',
      kind: 'action',
      binding: 'entity',
      entity: 'role',
      handle: async (c) => {
        need(c, 'prvWriteRole', 'role');
        const roleId = c.target.id,
          privilege = privilegeRow(store, privilegeIdOf(api, body(c).Privilege));
        authorizeTarget(api, c, 'role', roleId);
        assertCallerHoldsChanges(api, c, 'RemovePrivilege', roleId, [{ privilege, mask: 0 }]);
        await write(async () => {
          revokeGrants(store, roleId, (id) => sameId(id, privilege.privilegeid));
          joinSolution(api, c, 'role', roleId);
          await writeAudit(api, {
            entity: 'role',
            id: roleId,
            action: AUDIT_ACTION.removePrivilegesFromRole,
            identity: c.identity,
          });
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'RemovePrivilegeRole', { bound: 'role', params: [['Privilege', 'mscrm.privilege']] }),
    },
    {
      name: 'ReplacePrivilegesRole',
      kind: 'action',
      binding: 'entity',
      entity: 'role',
      handle: async (c) => {
        need(c, 'prvWriteRole', 'role');
        const roleId = c.target.id,
          grants = grantsOf(store, body(c).Privileges);
        authorizeTarget(api, c, 'role', roleId);
        assertCallerHoldsChanges(api, c, 'ReplacePrivileges', roleId, replaceChanges(store, roleId, grants));
        const kept = new Set(
          tableOf(store, 'privilege')
            .filter(isKeptByReplace)
            .map((row) => key(row.privilegeid)),
        );
        await write(async () => {
          revokeGrants(store, roleId, (id) => !kept.has(key(id)));
          for (const grant of grants) upsertGrant(store, roleId, grant);
          joinSolution(api, c, 'role', roleId);
          await writeAudit(api, {
            entity: 'role',
            id: roleId,
            action: AUDIT_ACTION.replacePrivilegesInRole,
            identity: c.identity,
          });
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'ReplacePrivilegesRole', {
        bound: 'role',
        params: [['Privileges', 'Collection(mscrm.RolePrivilege)']],
      }),
    },
    {
      name: 'RetrieveRolePrivilegesRole',
      kind: 'function',
      binding: 'unbound',
      handle: (c) => {
        need(c, 'prvReadRole', 'role');
        const id = c.params?.RoleId;
        if (!id) throw invalid('RoleId is required.');
        authorizeTarget(api, c, 'role', id, 'read');
        return respond(c, 'RetrieveRolePrivilegesRole', { RolePrivileges: entriesOf(store, new Set([key(id)])) });
      },
      csdl: csdlOf('function', 'RetrieveRolePrivilegesRole', {
        params: [['RoleId', 'Edm.Guid']],
        response: ['RolePrivileges', 'Collection(mscrm.RolePrivilege)'],
      }),
    },
    {
      name: 'RetrieveUserPrivilegeByPrivilegeName',
      kind: 'function',
      binding: 'entity',
      entity: 'systemuser',
      acceptsTargetReference: true,
      handle: (c) =>
        userPrivileges(c, 'RetrieveUserPrivilegeByPrivilegeName', (p) => p.PrivilegeName === c.params?.PrivilegeName, [
          [c.params?.PrivilegeName],
          'name',
        ]),
      csdl: csdlOf('function', 'RetrieveUserPrivilegeByPrivilegeName', {
        bound: 'systemuser',
        params: [
          ['PrivilegeName', 'Edm.String'],
          ['ExcludeTeamBasic', 'Edm.Boolean'],
        ],
        response: ['RolePrivileges', 'Collection(mscrm.RolePrivilege)'],
      }),
    },
    {
      name: 'RetrieveUserPrivilegeByPrivilegeId',
      kind: 'function',
      binding: 'entity',
      entity: 'systemuser',
      acceptsTargetReference: true,
      handle: (c) =>
        userPrivileges(c, 'RetrieveUserPrivilegeByPrivilegeId', (p) => sameId(p.PrivilegeId, c.params?.PrivilegeId), [
          [c.params?.PrivilegeId],
          'id',
        ]),
      csdl: csdlOf('function', 'RetrieveUserPrivilegeByPrivilegeId', {
        bound: 'systemuser',
        params: [
          ['PrivilegeId', 'Edm.Guid'],
          ['ExcludeTeamBasic', 'Edm.Boolean'],
        ],
        response: ['RolePrivileges', 'Collection(mscrm.RolePrivilege)'],
      }),
    },
    {
      name: 'RetrieveUserSetOfPrivilegesByNames',
      kind: 'function',
      binding: 'entity',
      entity: 'systemuser',
      handle: (c) => {
        const names = listOf(c.params?.PrivilegeNames);
        return userPrivileges(c, 'RetrieveUserSetOfPrivilegesByNames', (p) => names.includes(p.PrivilegeName), [
          names,
          'name',
        ]);
      },
      csdl: csdlOf('function', 'RetrieveUserSetOfPrivilegesByNames', {
        bound: 'systemuser',
        params: [
          ['PrivilegeNames', 'Collection(Edm.String)'],
          ['ExcludeTeamBasic', 'Edm.Boolean'],
        ],
        response: ['RolePrivileges', 'Collection(mscrm.RolePrivilege)'],
      }),
    },
    {
      name: 'RetrieveUserSetOfPrivilegesByIds',
      kind: 'function',
      binding: 'entity',
      entity: 'systemuser',
      handle: (c) => {
        const requested = listOf(c.params?.PrivilegeIds);
        const ids = new Set(requested.map(key));
        return userPrivileges(c, 'RetrieveUserSetOfPrivilegesByIds', (p) => ids.has(key(p.PrivilegeId)), [
          requested,
          'id',
        ]);
      },
      csdl: csdlOf('function', 'RetrieveUserSetOfPrivilegesByIds', {
        bound: 'systemuser',
        params: [
          ['PrivilegeIds', 'Collection(Edm.Guid)'],
          ['ExcludeTeamBasic', 'Edm.Boolean'],
        ],
        response: ['RolePrivileges', 'Collection(mscrm.RolePrivilege)'],
      }),
    },
    {
      name: 'RetrieveTeamPrivileges',
      kind: 'function',
      binding: 'entity',
      entity: 'team',
      handle: (c) => {
        need(c, 'prvReadTeam', 'team');
        authorizeTarget(api, c, 'team', c.target.id, 'read');
        const roleIds = new Set(
          tableOf(store, 'teamroles')
            .filter((t) => sameId(refId(t.teamid), c.target.id))
            .map((t) => key(refId(t.roleid))),
        );
        return respond(c, 'RetrieveTeamPrivileges', { RolePrivileges: entriesOf(store, roleIds) });
      },
      csdl: csdlOf('function', 'RetrieveTeamPrivileges', {
        bound: 'team',
        response: ['RolePrivileges', 'Collection(mscrm.RolePrivilege)'],
      }),
    },
    {
      name: 'AddMembersTeam',
      kind: 'action',
      binding: 'entity',
      entity: 'team',
      handle: async (c) => addMembersTeam(c, write),
      // A plug-in's SDK Execute (AddMembersTeamRequest) writes inside its caller's transaction.
      sdk: (c) => addMembersTeam(c, c.sdkWrite),
      csdl: csdlOf('action', 'AddMembersTeam', {
        bound: 'team',
        params: [['Members', 'Collection(mscrm.systemuser)']],
      }),
    },
    {
      name: 'RemoveMembersTeam',
      kind: 'action',
      binding: 'entity',
      entity: 'team',
      handle: async (c) => removeMembersTeam(c, write),
      sdk: (c) => removeMembersTeam(c, c.sdkWrite),
      csdl: csdlOf('action', 'RemoveMembersTeam', {
        bound: 'team',
        params: [['Members', 'Collection(mscrm.systemuser)']],
      }),
    },
    {
      name: 'AddUserToRecordTeam',
      kind: 'action',
      binding: 'entity',
      entity: 'systemuser',
      handle: async (c) => {
        await write(() => ensureTeamTemplates(store));
        const { mapping, id, row, template } = recordTeamContext(c);
        const memberId = c.target.id,
          member = systemuserOf(store, memberId);
        // The member needs Basic (User) Read on the record's table; the message is the one the platform returns.
        if (
          /* NOSONAR: operand can be NaN or undefined, the negated test differs */ !(
            api.principals
              .privileges(member)
              .get(privilegeName('Read', api.principals.privilegeNoun(mapping.logicalName))) > 0
          )
        ) {
          // The code is a guess: PrincipalPrivilegeDenied 0x80040231.
          throw invalid(
            "You can't add the user to the access team because the user doesn't have sufficient privileges on the entity.",
            '0x80040231',
          );
        }
        // The caller must hold every right the template grants, on this record.
        for (const right of Object.keys(ACCESS_RIGHTS)) {
          if (Number(template.defaultaccessrightsmask) & ACCESS_RIGHTS[right])
            api.principals.authorize({
              user: c.user,
              entity: mapping.logicalName,
              operation: RIGHT_OPERATION[right],
              row,
              mapping,
            });
        }
        let accessTeamId;
        await write(async () => {
          assertCanJoinTeam(store, memberId);
          let team = accessTeamOf(store, template.teamtemplateid, id);
          if (!team) {
            // ponytail: one access team per (template, record); the platform's team naming and cascade rules are not modelled.
            const org = organizationRecord(store);
            team = {
              teamid: store.ids.uuid(),
              name: template.teamtemplatename ?? '',
              teamtype: ACCESS_TEAM,
              systemmanaged: true,
              teamtemplateid: ref('teamtemplate', template.teamtemplateid),
              regardingobjectid: ref(mapping.logicalName, id),
              businessunitid: ref('businessunit', businessUnitOf(store, row) || refId(member.businessunitid) || null),
              organizationid: ref('organization', org?.organizationid ?? null),
            };
            tableOf(store, 'team').push(team);
            await grantAccess(store, {
              target: { id, logical: mapping.logicalName },
              principal: { id: team.teamid, logical_name: 'team' },
              mask: Number(template.defaultaccessrightsmask),
            });
          }
          addMember(store, team.teamid, memberId);
          accessTeamId = team.teamid;
        });
        return respond(c, 'AddUserToRecordTeam', { AccessTeamId: accessTeamId });
      },
      csdl: csdlOf('action', 'AddUserToRecordTeam', {
        bound: 'systemuser',
        params: RECORD_TEAM_PARAMS,
        response: ['AccessTeamId', 'Edm.Guid'],
      }),
    },
    {
      name: 'RemoveUserFromRecordTeam',
      kind: 'action',
      binding: 'entity',
      entity: 'systemuser',
      handle: async (c) => {
        await write(() => ensureTeamTemplates(store));
        const { mapping, id, template } = recordTeamContext(c);
        const memberId = c.target.id;
        await write(async () => {
          const team = accessTeamOf(store, template.teamtemplateid, id);
          if (!team) return;
          const memberships = tableOf(store, 'teammembership');
          let removed = false;
          for (let index = memberships.length - 1; index >= 0; index--) {
            const member = memberships[index];
            if (sameId(refId(member.teamid), team.teamid) && sameId(refId(member.systemuserid), memberId)) {
              store.removeRow('teammembership', memberships, index);
              removed = true;
            }
          }
          if (!removed || memberships.some((member) => sameId(refId(member.teamid), team.teamid))) return;
          // Microsoft documents final-member removal as removing the team's
          // record share and deleting the system-managed access team. The
          // enclosing transaction publishes both removals together.
          await revokeAccess(store, {
            target: { id, logical: mapping.logicalName },
            principal: { id: team.teamid, logical_name: 'team' },
          });
          const teams = tableOf(store, 'team');
          store.removeRow('team', teams, teams.indexOf(team));
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'RemoveUserFromRecordTeam', { bound: 'systemuser', params: RECORD_TEAM_PARAMS }),
    },
    {
      name: 'SetBusinessSystemUser',
      kind: 'action',
      binding: 'entity',
      entity: 'systemuser',
      handle: async (c) => {
        need(c, 'prvWriteUser', 'systemuser');
        const userId = c.target.id,
          args = body(c);
        const unit = targetRef(api, args.BusinessUnit),
          principal = targetRef(api, args.ReassignPrincipal);
        if (!['systemuser', 'team'].includes(principal.mapping.logicalName))
          throw invalid('ReassignPrincipal must be a systemuser or a team.');
        authorizeTarget(api, c, 'systemuser', userId);
        await write(async () => {
          const moved = systemuserOf(store, userId),
            previousParent = refId(moved.parentsystemuserid) ?? null;
          // Awaited: an unknown or disabled business unit throws here and the whole message rolls back.
          // The moved rows are stamped with the caller as modifiedby, as a write the caller makes is.
          await setBusinessUnit(store, {
            userId,
            businessUnitId: unit.id,
            doNotMoveAllRecords: args.DoNotMoveAllRecords === true,
            ...callerWriteOptions(api, c),
          });
          // A user reassigned to itself keeps the owner of its records. Their business unit moves here, or with
          // DoNotMoveAllRecords in the system job below.
          if (!sameId(principal.id, userId))
            reassignOwned(api, c, userId, { id: principal.id, logical_name: principal.mapping.logicalName });
          // Direct reports outside the new hierarchy report to the user's previous manager; the user leaves a manager
          // whose business unit hierarchy no longer holds the new unit.
          const chain = api.principals.businessUnitChain(unit.id);
          if (
            previousParent &&
            !api.principals
              .businessUnitChain(refId(systemuserOf(store, previousParent).businessunitid))
              .has(key(unit.id))
          ) {
            moved.parentsystemuserid = null;
          }
          for (const report of tableOf(store, 'systemuser').filter((u) =>
            sameId(refId(u.parentsystemuserid), userId),
          )) {
            if (!chain.has(key(refId(report.businessunitid))))
              report.parentsystemuserid = previousParent ? ref('systemuser', previousParent) : null;
          }
        });
        await startUnitJob(api, c, userId);
        return { status: 204 };
      },
      csdl: csdlOf('action', 'SetBusinessSystemUser', {
        bound: 'systemuser',
        params: [
          ['BusinessUnit', 'mscrm.businessunit'],
          ['ReassignPrincipal', 'mscrm.crmbaseentity'],
          ['DoNotMoveAllRecords', 'Edm.Boolean'],
        ],
      }),
    },
    {
      name: 'RetrieveAadUserRoles',
      kind: 'function',
      binding: 'unbound',
      // The roles the user holds directly or through a team. No privilege is required (the reference lists none).
      handle: async (c) => {
        assertDirectoryObjectId(c.params?.DirectoryObjectId);
        const user = systemuserByAad(store, c.params?.DirectoryObjectId);
        const ids = roleIdsOfUser(store, user.systemuserid);
        // The role rows are read as SYSTEM, so the caller needs no prvReadRole; $select and the row formatting still apply.
        const res = await collectionOf(c, 'role', [...ids], systemUser(store));
        // Each row without its null columns, and the user's id, object id and name as the su link columns before the
        // managed properties (live operations-functions RetrieveAadUserRoles.success). The message needs no privilege, so a
        // caller who may not read the user gets the roles alone.
        if (Array.isArray(res?.body?.value) && mayReadUser(api.principals, c.user, user))
          res.body.value = res.body.value.map((row) => linkedRole(row, user));
        return res;
      },
      csdl: csdlOf('function', 'RetrieveAadUserRoles', {
        params: [['DirectoryObjectId', 'Edm.Guid']],
        returns: 'Collection(mscrm.role)',
      }),
    },
    {
      name: 'RetrieveAadUserPrivileges',
      kind: 'function',
      binding: 'unbound',
      handle: async (c) => {
        assertDirectoryObjectId(c.params?.DirectoryObjectId);
        const user = systemuserByAad(store, c.params?.DirectoryObjectId);
        const ids = roleIdsOfUser(store, user.systemuserid);
        // Listed in the clustered order of the privilege ids (live operations-functions RetrieveAadUserPrivileges.success).
        return respond(c, 'RetrieveAadUserPrivileges', { RolePrivileges: inKeyOrder(entriesOf(store, ids)) });
      },
      csdl: csdlOf('function', 'RetrieveAadUserPrivileges', {
        params: [['DirectoryObjectId', 'Edm.Guid']],
        response: ['RolePrivileges', 'Collection(mscrm.RolePrivilege)'],
      }),
    },
    {
      name: 'RetrieveSharedPrincipalsAndAccess',
      kind: 'function',
      binding: 'unbound',
      handle: async (c) => {
        const { mapping, id } = targetRef(api, c.params?.Target);
        // No Retrieve pipeline runs before it (recorded native webApiNamed).
        const row = store.get(mapping.logicalName, id, c.identity, { skipPluginRead: true });
        if (!row) throw notFound(mapping.logicalName, id);
        api.principals.authorize({ user: c.user, entity: mapping.logicalName, operation: 'read', row, mapping });
        const shares = tableOf(store, 'principalobjectaccess').filter(
          (s) => sameId(s.objectid, id) && sameId(s.objecttypecode, mapping.logicalName),
        );
        return respond(c, 'RetrieveSharedPrincipalsAndAccess', {
          PrincipalAccesses: shares.map((s) => {
            const principal = refId(s.principalid);
            return {
              AccessMask: accessNames(s.accessrightsmask),
              Principal: { '@odata.type': principalType(store, principal), ownerid: principal },
            };
          }),
        });
      },
      // Steps read PrincipalAccess[] (native webApiNamed RetrieveSharedPrincipalsAndAccess/40 OutputParameters).
      pluginOutputs: (body, c) => {
        const { mapping, id } = targetRef(api, c.params?.Target);
        return { PrincipalAccesses: principalAccessesOf(store, { logicalName: mapping.logicalName, id }) };
      },
      csdl: csdlOf('function', 'RetrieveSharedPrincipalsAndAccess', {
        params: [['Target', 'mscrm.crmbaseentity']],
        response: ['PrincipalAccesses', 'Collection(mscrm.PrincipalAccess)'],
      }),
    },
    {
      name: 'RetrieveAccessOrigin',
      kind: 'function',
      binding: 'unbound',
      handle: async (c) => {
        const p = c.params ?? {};
        let logical;
        try {
          logical = store.resolveMapping(p.LogicalName).logicalName;
        } catch {
          throw metadataCacheMiss(store, p.LogicalName, { mapping: 'Platform' });
        }
        const row = store.get(logical, p.ObjectId, c.identity);
        if (!row) throw notFound(logical, p.ObjectId);
        const teams = teamsOfUser(store, p.PrincipalId);
        return respond(c, 'RetrieveAccessOrigin', {
          Response: accessOriginOf(store, { principal: p.PrincipalId, teams, logical, objectId: p.ObjectId, row }),
        });
      },
      csdl: csdlOf('function', 'RetrieveAccessOrigin', {
        params: [
          ['ObjectId', 'Edm.Guid'],
          ['LogicalName', 'Edm.String'],
          ['PrincipalId', 'Edm.Guid'],
        ],
        response: ['Response', 'Edm.String'],
      }),
    },
    {
      name: 'SetParentSystemUser',
      kind: 'action',
      binding: 'entity',
      entity: 'systemuser',
      // Assumed: KeepChildUsers true leaves the direct reports under the user; false moves them to the user's former parent.
      handle: async (c) => {
        need(c, 'prvWriteUser', 'systemuser');
        const userId = c.target.id,
          args = body(c);
        const parentId = targetRef(api, args.Parent).id;
        if (typeof args.KeepChildUsers !== 'boolean') throw invalid('KeepChildUsers is required.');
        systemuserOf(store, parentId);
        authorizeTarget(api, c, 'systemuser', userId);
        assertNoParentLoop(store, 'systemuser', userId, parentId);
        await write(() => {
          const user = systemuserOf(store, userId),
            previousParent = refId(user.parentsystemuserid) ?? null;
          if (args.KeepChildUsers === false) {
            for (const child of tableOf(store, 'systemuser').filter((u) =>
              sameId(refId(u.parentsystemuserid), userId),
            )) {
              child.parentsystemuserid = previousParent ? ref('systemuser', previousParent) : null;
            }
          }
          user.parentsystemuserid = ref('systemuser', parentId);
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'SetParentSystemUser', {
        bound: 'systemuser',
        params: [
          ['Parent', 'mscrm.systemuser'],
          ['KeepChildUsers', 'Edm.Boolean'],
        ],
      }),
    },
    {
      name: 'RetrieveBusinessHierarchyBusinessUnit',
      kind: 'function',
      binding: 'entity',
      entity: 'businessunit',
      // An absent business unit answers an empty hierarchy (recorded native RetrieveBusinessHierarchyBusinessUnit).
      acceptsTargetReference: true,
      handle: async (c) => {
        need(c, 'prvReadBusinessUnit', 'businessunit');
        if (!c.target.row) return collectionOf(c, 'businessunit', []);
        const chain = api.principals.businessUnitChain(c.target.id);
        // The units answer the columns they hold: an empty column is left out (live operations-functions
        // RetrieveBusinessHierarchyBusinessUnit.businessunit.success).
        const result = await collectionOf(c, 'businessunit', [...chain]);
        const held = (row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
        return { ...result, body: { ...result.body, value: result.body.value.map(held) } };
      },
      csdl: csdlOf('function', 'RetrieveBusinessHierarchyBusinessUnit', {
        bound: 'businessunit',
        returns: 'Collection(mscrm.businessunit)',
      }),
    },
  ];
}

// CSDL for one operation: its binding parameter, parameters and return type. A response is a ComplexType named <Name>Response.
function csdlOf(kind, name, { bound = null, params = [], returns = null, response = null, complex = null }) {
  const tag = kind === 'action' ? 'Action' : 'Function';
  // A supplied supporting type supplements the response wrapper; both are referenced by the operation's model.
  const complexType = [
    complex,
    response
      ? `<ComplexType Name="${name}Response"><Property Name="${response[0]}" Type="${response[1]}" /></ComplexType>`
      : null,
  ]
    .filter(Boolean)
    .join('\n');
  const parts = bound ? [`<Parameter Name="entity" Type="mscrm.${bound}" Nullable="false" />`] : [];
  for (const [param, type] of params) parts.push(`<Parameter Name="${param}" Type="${type}" />`);
  if (response) returns = `mscrm.${name}Response`;
  if (returns) parts.push(`<ReturnType Type="${returns}" Nullable="false" />`);
  const head = `<${tag} Name="${name}"${bound ? ' IsBound="true"' : ''}>`;
  return [complexType, `${head}\n  ${parts.join('\n  ')}\n</${tag}>`].filter(Boolean).join('\n');
}

const roleObservers = new WeakMap();

export function close(api) {
  roleObservers.get(api)?.();
  roleObservers.delete(api);
}

// Registers the operations and the record hook of the role and team links (an access team holds no role, and a caller hands on
// only what it holds). The teamtemplate table exists from
// install on, so /teamtemplates answers before any record-team call (its privileges follow from the security seeding).
// Synchronous: runs before the first transaction, and the security seeding that follows saves the whole state.
export function install(api) {
  close(api);
  api.savedJobs = { ...api.savedJobs, ownedUnits: (userId) => moveOwnedUnits(api, userId) };
  api.recordHooks.add('beforeWrite', (c, mapping, write) => guardRoleLinks(api, c, mapping, write));
  api.recordHooks.add('mainOperation', (c, mapping, write) => guardLinkRows(api, c, mapping, write));
  api.recordHooks.add('mainOperation', (c, mapping, write) => followUnitUpdate(api, c, mapping, write));
  // Every created role, also the one of a plug-in, which runs no record hook.
  const unsubscribe = api.store.addMutationObserver(({ row }) => grantNewRole(api.store, key(row.roleid)), {
    matches: ({ entity, operation }) => entity === 'role' && operation === 'create',
  });
  roleObservers.set(api, unsubscribe);
  seedTeamTemplateTable(api.store);
  for (const op of operations(api)) api.registry.register(op);
}

// A store reset drops the mapping and the table: they come back before the security seeding runs.
export function reset(api) {
  return api.store.transact(() => seedTeamTemplateTable(api.store));
}

// Helpers shared with dataverse-security-messages2.mjs (its operations are registered from dataverse-extensions.mjs).
export {
  key,
  sameId,
  refId,
  tableOf,
  listOf,
  body,
  notFound,
  invalid,
  targetRef,
  entriesOf,
  inKeyOrder,
  assertPrivilegesExist,
  roleIdsOfUser,
  systemuserOf,
  assertDirectoryObjectId,
  systemuserByAad,
  csdlOf,
};

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
export function describe() {
  return {
    name: 'dataverse-security-messages',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason:
      'Role privileges, team membership, privilege and share lookups and the business unit hierarchy run against the security model.',
    operations: [
      {
        name: 'RetrieveUserPrivilegeByPrivilegeId',
        level: 'contract',
        reason: 'No test in mirage/test exercises it.',
      },
      {
        name: 'RetrieveUserSetOfPrivilegesByNames',
        level: 'contract',
        reason: 'No test in mirage/test exercises it.',
      },
      {
        name: 'RetrieveUserSetOfPrivilegesByIds',
        level: 'contract',
        reason: 'No test in mirage/test exercises it.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}
