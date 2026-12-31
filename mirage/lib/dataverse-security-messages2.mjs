import { messageCollection } from './dataverse-message-context.mjs';
import { organizationRecord } from './organization-context.mjs';
// Simulated Dataverse security messages, second set: owner reassignment, owner-to-access team conversion, team business units
// and group sync, shared links, Entra object id privilege reads, the user hierarchy, team-derived privileges, masked columns,
// the delegation, privilege checker, consent and inherited-access messages, and the internal-only channel and sync messages.
// Registered from dataverse-extensions.mjs. The response shapes follow the documented complex types.
import { randomUUID } from 'node:crypto';
import { DataError } from './data-error.mjs';
import { registerAddon, registerInternalMessage } from './dataverse-addon-common.mjs';
import { metadataCacheMiss } from './dataverse-operation-signatures.mjs';
import { objectTypeCode } from './dataverse-metadata.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { parseXmlDocument, planFetch } from './fetchxml-engine.mjs';
import {
  ACCESS_RIGHTS,
  DEPTH,
  assertTeamCanOwn,
  businessUnitOf,
  dataverseIdentity,
  grantAccess,
  grantNewRole,
  ownerColumns,
  ownershipOf,
  parseAccessMask,
  revokeAccess,
  teamsOfUser,
  uuidV5,
} from './dataverse-security.mjs';
import { relationshipsOf, standardFields } from './dataverse-standard.mjs';
import {
  authorizeTarget,
  body,
  callerWriteOptions,
  csdlOf,
  entriesOf,
  inKeyOrder,
  invalid,
  assertPrivilegesExist,
  key,
  listOf,
  notFound,
  refId,
  roleIdsOfUser,
  roleUpdateDenied,
  sameId,
  assertDirectoryObjectId,
  systemuserByAad,
  systemuserOf,
  tableOf,
  targetRef,
} from './dataverse-security-messages.mjs';

// Columns of a stored privilege row that RetrievePrivilegeSet does not answer.
const PRIVILEGE_SET_HIDDEN = new Set(['versionnumber', 'overwritetime', 'localonly']);
const OWNER_TEAM = 0,
  ACCESS_TEAM = 1;
const ADMIN_ROLE = 'System Administrator';
const ALL_RIGHTS_TEXT = Object.keys(ACCESS_RIGHTS)
  .map((right) => `${right}Access`)
  .join(', ');
// OwnershipTypes: UserOwned 1, BusinessOwned 4, OrganizationOwned 8.
const OWNERSHIP_MASK = { user: 1, business: 4, org: 8 };
// The depth a principal needs on a row: its own row (or a row of a team it is in) at user level, else its business unit,
// a child unit, or the organization.
function depthOf(store, subject, row, isUser) {
  const owner = key(refId(row.ownerid));
  const own = isUser
    ? owner === key(subject?.systemuserid) || teamsOfUser(store, subject?.systemuserid).map(key).includes(owner)
    : owner === key(subject?.teamid);
  if (own) return { code: 0, name: 'UserLevel' };
  const unit = key(refId(row.owningbusinessunit));
  const mine = key(refId(subject?.businessunitid));
  if (unit === mine) return { code: 1, name: 'BusinessUnitLevel' };
  return { code: 3, name: 'OrganizationLevel' };
}
// The access document's depth lines: the rights the user level gives, then, for a row the principal does not own, the rights
// that need the deeper level (live gaps ops.retrieve-principal-access-info, a user owning the row; live operations-functions
// RetrievePrincipalAccessInfo.team.success, a team in the row's business unit not owning it).
function depthMessages(depth, granted) {
  if (depth.name === 'UserLevel')
    return [`UserLevelMinimumPrivilegeDepthRequired = ${granted}`, 'EntityUserGroupRights = None'];
  return [
    'UserLevelMinimumPrivilegeDepthRequired = None',
    'EntityUserGroupRights = None',
    `${depth.name}MinimumPrivilegeDepthRequiredRights = ${ALL_RIGHTS_TEXT}`,
  ];
}
const RESET_ROLES = new Set([ADMIN_ROLE, 'System Customizer']);
// The owner rights of a shared authorization (owneraccess): every right but Create.
const OWNER_RIGHTS = ['Read', 'Write', 'Append', 'AppendTo', 'Delete', 'Share', 'Assign'].reduce(
  (mask, right) => mask | ACCESS_RIGHTS[right],
  0,
);
// privilegecheckerlog.privilegedepth (Basic 0, Local 1, Deep 2, Global 3) to the role privilege depth mask. Other values are skipped.
const CHECK_DEPTH_MASK = [DEPTH.Basic, DEPTH.Local, DEPTH.Deep, DEPTH.Global];
const CONSENT_PROPERTIES = [
  'tenantId',
  'redirectUrl',
  'parameterConsentLinks',
  'principalType',
  'principalId',
  'consentLink',
  'firstPartyLoginUri',
  'customParameters',
];
const consentProperties = CONSENT_PROPERTIES.map((p) => `<Property Name="${p}" Type="Edm.String" />`).join('\n  ');
const CONSENT_COMPLEX = `<ComplexType Name="GetConsentLinkResponse">\n  ${consentProperties}\n</ComplexType>`;
const lookup = (logical, id) => (id == null ? null : { id, logical_name: logical, name: '' });
const teamOf = (store, id) => {
  const found = tableOf(store, 'team').find((t) => sameId(t.teamid, id));
  if (!found) throw notFound('team', id);
  return found;
};
// A shared link is a team row that shows the rights in sharelinkqualifier, and an entry in state.dataverse.sharedLinks keyed by
// that row's id: { token, logical, id, mask, grantees }. The token is random and lives in the entry only, so no read of the
// team table (which most users may read) gives what GrantAccessUsingSharedLink needs; the entry also decides the record and the
// rights, whatever the row says later. ponytail: the team table stands in for a link table, which is not in the standard set.
const isLink = (team) => team.sharelinkqualifier != null;
const sharedLinks = (store) => {
  store.state.dataverse ??= {};
  store.state.dataverse.sharedLinks ??= {};
  return store.state.dataverse.sharedLinks;
};
// Link rows of an earlier version have no entry and list their grantees on the row. They get an entry without a token: the old
// link is refused, and the next GenerateSharedLink gives a new one.
function adoptLinkRows(store) {
  for (const team of store.state.tables.team ?? []) {
    if (!isLink(team) || store.state.dataverse?.sharedLinks?.[key(team.teamid)]) continue;
    sharedLinks(store)[key(team.teamid)] = {
      token: null,
      logical: team.regardingobjecttypecode,
      id: refId(team.regardingobjectid),
      mask: Number(team.sharelinkqualifier),
      grantees: team.grantees ?? [],
    };
    delete team.grantees;
  }
}
const linkRowExists = (store, teamId) =>
  (store.state.tables.team ?? []).some((team) => isLink(team) && sameId(team.teamid, teamId));
// A reset and a state import replace the team rows but keep state.dataverse: an entry whose row is gone is no link any more.
function settleLinks(store) {
  adoptLinkRows(store);
  for (const teamId of Object.keys(store.state.dataverse?.sharedLinks ?? {}))
    if (!linkRowExists(store, teamId)) delete store.state.dataverse.sharedLinks[teamId];
}
/** The stored links as a state export shows them: without their tokens. An imported link needs GenerateSharedLink again. */
export const withoutLinkTokens = (links) =>
  links && Object.fromEntries(Object.entries(links).map(([id, link]) => [id, { ...link, token: null }]));
// The stored links of a record ([team id, entry]), for one set of rights when `mask` is given.
const linksOf = (store, { logical, id, mask = null }) =>
  Object.entries(store.state.dataverse?.sharedLinks ?? {}).filter(
    ([teamId, link]) =>
      sameId(link.id, id) &&
      link.logical === logical &&
      (mask === null || link.mask === mask) &&
      linkRowExists(store, teamId),
  );
// The refusal for a URL without a live shared link is a guess.
const noSharedLink = () => invalid('The URL does not carry a shared link.');
// The link a record URL carries, as [team id, entry]: the token names it. A record named in the URL must be the link's record.
const LINK_PARAMETERS = new Set(['sharelink', 'sharedlink']);
function linkOfUrl(store, value) {
  if (!URL.canParse(String(value ?? ''))) return undefined;
  const query = [...new URL(String(value)).searchParams].map(([name, text]) => [name.toLowerCase(), text]);
  const token = query.find(([name]) => LINK_PARAMETERS.has(name))?.[1];
  const named = Object.fromEntries(query);
  if (!token) return undefined;
  return Object.entries(store.state.dataverse?.sharedLinks ?? {}).find(
    ([teamId, link]) =>
      link.token === token &&
      (named.etn == null || named.etn === link.logical) &&
      (named.id == null || sameId(named.id.replace(/[{}]/g, ''), link.id)) &&
      linkRowExists(store, teamId),
  );
}
const ownsRows = (store, id) =>
  Object.entries(store.state.mappings).some(
    ([logical, mapping]) =>
      ownershipOf(logical, null, mapping) === 'user' &&
      tableOf(store, logical).some((r) => sameId(refId(r.ownerid), id)),
  );

// A systemuser or team reference: an entity reference object, an "@odata.id" such as "systemusers(<guid>)", or a bare id.
function principalOf(store, value, label) {
  const text = value?.['@odata.id'];
  const match = text ? /\(\s*'?([0-9a-f-]{36})'?\s*\)\s*$/i.exec(text) : null;
  const id = match ? match[1] : refId(value?.systemuserid ?? value?.teamid ?? value?.ownerid ?? value);
  if (id == null || typeof id === 'object') throw invalid(`${label} is required.`);
  const user = tableOf(store, 'systemuser').find((u) => sameId(u.systemuserid, id));
  if (user) return { id: user.systemuserid, logical_name: 'systemuser' };
  const team = tableOf(store, 'team').find((t) => sameId(t.teamid, id));
  if (team) return { id: team.teamid, logical_name: 'team' };
  throw notFound('systemuser', id);
}

const objectTypeArg = (value) => {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(Number(value))) throw invalid(`Invalid object type ${value}.`);
  return Number(value);
};

// Rows of the user-owned tables (only the objectType table when given) that `from` owns move to `to`. The caller needs Assign on
// each row, so one refusal rolls back the whole message. ponytail: the platform's cascade of the reassignment is not modelled.
function reassignRows(api, c, from, to, objectType) {
  const { store } = api;
  if (to.logical_name === 'team') assertTeamCanOwn(store, to.id);
  const tables = Object.entries(store.state.mappings).filter(
    ([logical, mapping]) =>
      ownershipOf(logical, null, mapping) === 'user' && (objectType === null || objectTypeCode(logical) === objectType),
  );
  // The refusal for an object type that is not a user-owned table is a guess.
  if (objectType !== null && tables.length === 0)
    throw invalid(`The object type code ${objectType} is not a user-owned table.`);
  for (const [logical, mapping] of tables) {
    for (const row of tableOf(store, logical)) {
      if (!sameId(refId(row.ownerid), from.id)) continue;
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

// The rows a team owns move to the business unit, each written through the store's update so its version advances and the
// caller (the options' systemColumns) is stamped.
function moveTeamOwnedRecords(store, teamId, unitRef, identity, options) {
  for (const [logical, mapping] of Object.entries(store.state.mappings)) {
    if (ownershipOf(logical, null, mapping) !== 'user') continue;
    for (const row of tableOf(store, logical)) {
      if (sameId(refId(row.ownerid), teamId))
        store.updateRecord(logical, row[mapping.idColumn], { owningbusinessunit: unitRef }, identity, options);
    }
  }
}

// A shared-link row. The target's business unit and the organization are copied as the other team rows carry them.
function linkRow(store, { teamId, logical, id, mask, row }) {
  const org = organizationRecord(store);
  return {
    teamid: teamId,
    name: 'Shared link',
    teamtype: OWNER_TEAM,
    systemmanaged: false,
    sharelinkqualifier: String(mask),
    regardingobjectid: lookup(logical, id),
    regardingobjecttypecode: logical,
    businessunitid: lookup('businessunit', businessUnitOf(store, row) || null),
    organizationid: lookup('organization', org?.organizationid ?? null),
  };
}

const SHARE_QUERY_REFUSAL = 'The FetchXml query must select principalobjectaccess.';
// The FetchXml that selects the share rows to reset. A missing query or one on another table is the usual bad-parameter refusal;
// malformed XML fails in the parser with its own 400.
function shareFetchOf(c, store) {
  const xml = String(c.params?.FetchXml ?? '');
  if (!xml.trim()) throw invalid(SHARE_QUERY_REFUSAL);
  const fetch = parseXmlDocument(xml, { root: 'fetch' });
  planFetch(fetch, { profile: 'webapi', limits: store.querySettings().fetchLimits });
  if (fetch.children?.find((node) => node.name === 'entity')?.attrs?.name !== 'principalobjectaccess')
    throw invalid(SHARE_QUERY_REFUSAL);
  return xml;
}

export function install(api) {
  const { store } = api;
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  const need = (c, privilege, entity) => {
    // A missing privilege reads undefined: only a positive depth grants it.
    const granted = api.principals.privileges(c.user).get(privilege) > 0;
    if (!granted) throw api.principals.deniedError(c.user, privilege, entity);
  };
  const respond = (c, name, payload) => ({
    status: 200,
    body: { '@odata.context': contextUrl(c.origin, c.version, `Microsoft.Dynamics.CRM.${name}Response`), ...payload },
  });
  // Rows of a table by id, formatted as a GET on the table (the caller's $select, row privileges and lookup columns).
  const collectionOf = (c, logical, ids, user = c.user) => messageCollection(api, c, logical, ids, user);
  // The record a shared-link message names, read and checked against the caller's privilege for `operation`.
  const sharedTarget = (c, value, operation) => {
    const { mapping, id } = targetRef(api, value);
    const row = store.get(mapping.logicalName, id, c.identity);
    if (!row) throw notFound(mapping.logicalName, id);
    api.principals.authorize({ user: c.user, entity: mapping.logicalName, operation, row, mapping });
    return { mapping, id, row };
  };
  // The privilege-derived rights of an Entra object id: privileges through its systemuser's roles, filtered by `keep`.
  const aadPrivileges = (c, name, keep, requested) => {
    need(c, 'prvReadUser', 'systemuser');
    assertDirectoryObjectId(c.params?.DirectoryObjectId);
    assertPrivilegesExist(store, ...requested);
    const user = systemuserByAad(store, c.params?.DirectoryObjectId);
    return respond(c, name, { RolePrivileges: entriesOf(store, roleIdsOfUser(store, user.systemuserid)).filter(keep) });
  };
  const orgId = () => organizationRecord(store)?.organizationid ?? null;
  // The System Administrator role check of dataverse-fls.mjs; the privilege name in the refusal is a guess.
  const needSystemAdministrator = (c) => {
    if (!api.principals.holdsRole(c.user, ADMIN_ROLE))
      throw api.principals.deniedError(c.user, 'prvSystemAdministrator', 'organization');
  };
  // The System Administrator or System Customizer role gates ResetInheritedAccess. The refusal sentence is a guess.
  const needAdministratorOrCustomizer = (c) => {
    if (!api.principals.holdsRole(c.user, ...RESET_ROLES))
      throw new DataError(
        `Principal user (Id=${c.user.systemuserid}) is missing the System Administrator or System Customizer role for ResetInheritedAccess.`,
        403,
        'PrivilegeDenied',
        { innerCode: '0x80090432' },
      );
  };
  // The table holding the referencing (many) side of the relationship with this schema name, or null. ponytail: a many-to-many
  // relationship answers the other table.
  const relationshipTableOf = (schemaName) => {
    const wanted = key(schemaName);
    for (const logical of Object.keys(store.state.mappings)) {
      for (const rel of Object.values(relationshipsOf(store, logical))) {
        if (key(rel.schemaName) === wanted) return rel.many ? rel.entity : logical;
      }
    }
    return null;
  };
  // Inserts the delegated authorization when it is missing. Synchronous: call it inside write.
  const insertDelegation = (daId, name) => {
    const rows = tableOf(store, 'delegatedauthorization');
    if (!rows.some((d) => sameId(d.delegatedauthorizationid, daId))) {
      rows.push({
        delegatedauthorizationid: daId,
        name,
        statecode: 0,
        statuscode: 1,
        organizationid: lookup('organization', orgId()),
      });
    }
  };
  // The delegation team of an authorization, created with it when missing. Synchronous: call it inside write.
  // teamtype 1 is a guess. ponytail: the team gets no members and no roles.
  const delegationTeamOf = (c, daId) => {
    const teams = tableOf(store, 'team');
    const found = teams.find((t) => sameId(refId(t.delegatedauthorizationid), daId));
    if (found) return found;
    const team = {
      teamid: uuidV5(daId, 'delegation:team'),
      name: `Delegation ${daId}`,
      teamtype: 1,
      systemmanaged: true,
      delegatedauthorizationid: lookup('delegatedauthorization', daId),
      businessunitid: lookup('businessunit', refId(c.user.businessunitid)),
      organizationid: lookup('organization', orgId()),
    };
    teams.push(team);
    return team;
  };
  // The connection instance a consent message names: read, checked for write. Returns the stored row.
  const connectionOf = (c) => {
    const id = c.target.id;
    const row = store.get('connectioninstance', id, c.identity);
    if (!row) throw notFound('connectioninstance', id);
    api.principals.authorize({
      user: c.user,
      entity: 'connectioninstance',
      operation: 'write',
      row,
      mapping: store.resolveMapping('connectioninstance'),
    });
    return tableOf(store, 'connectioninstance').find((r) => sameId(r.connectioninstanceid, id));
  };
  // RetrievePrincipalAccessInfo, bound to systemuser and to team: the rights the principal holds on one row, as the
  // platform's access document (live gaps ops.retrieve-principal-access-info, a user owning the row). The depth names
  // of a principal that does not own the row are a guess.
  const accessInfo = ({ isUser, principal, logical, row, mapping, caller }) => {
    const subject = isUser ? systemuserOf(store, principal) : teamOf(store, principal);
    const rights = (shares) =>
      isUser
        ? api.principals.principalAccess({ user: subject, entity: logical, row, shares })
        : api.principals.teamAccess({ team: subject, entity: logical, row, shares });
    const role = rights(false);
    const granted = rights(true);
    const holders = new Set([key(principal), ...(isUser ? teamsOfUser(store, principal).map(key) : [])]);
    let shared = 0;
    for (const share of tableOf(store, 'principalobjectaccess'))
      if (sameId(refId(share.objectid), row[mapping.idColumn]) && holders.has(key(refId(share.principalid))))
        shared |= Number(share.accessrightsmask ?? 0);
    const sharedText = Object.entries(ACCESS_RIGHTS)
      .filter(([, mask]) => shared & mask)
      .map(([right]) => `${right}Access`)
      .join(', ');
    const owner = row.ownerid;
    const ownerType = owner?.logical_name === 'team' ? 9 : 8;
    const ownership = ownershipOf(logical, null, mapping);
    const depth = depthOf(store, subject, row, isUser);
    // CallerInfo describes the calling user, whatever principal is asked about (live operations-functions
    // RetrievePrincipalAccessInfo.team.success: an administrator asking about a team).
    const callerRow = caller ?? (isUser ? subject : null);
    const roles = callerRow ? api.principals.roles(callerRow) : [];
    return {
      CallerPrincipal: { PrincipalId: key(principal), Type: isUser ? 8 : 9, IsUserPrincipal: isUser },
      OwnerPrincipal: owner
        ? { PrincipalId: key(refId(owner)), Type: ownerType, IsUserPrincipal: ownerType === 8 }
        : null,
      ObjectId: key(row[mapping.idColumn]),
      ObjectTypeCode: mapping.dataverseMetadata?.ObjectTypeCode ?? objectTypeCode(logical),
      EntityName: logical,
      ObjectBusinessUnitId: refId(row.owningbusinessunit) == null ? null : key(refId(row.owningbusinessunit)),
      RightsToCheck: ALL_RIGHTS_TEXT,
      RoleAccessRights: role,
      PoaAccessRights: sharedText || 'None',
      HsmAccessRights: 'None',
      GrantedAccessRights: granted,
      RecordFilterAccessRights: 'None',
      RecordFilterAccessInfo: null,
      MinimumDepth: depth.code,
      Messages: depthMessages(depth, granted),
      EntityOwnershipTypeMask: OWNERSHIP_MASK[ownership] ?? 0,
      CallerInfo: {
        IsSystemUser: false,
        IsSupportUser: false,
        IsAdministrator: roles.some((r) => r.name === ADMIN_ROLE),
        IsCustomizer: false,
        IsDisabled: callerRow?.isdisabled === true,
        IsIntegrationUser: false,
        Teams: null,
        Roles: null,
      },
      ReadOnlyState: 'UserAndOrgFullAccess',
      IsHsmEnabled: false,
      HsmInfo: null,
      AccessOrigin: null,
    };
  };
  const principalAccessInfo = (entity) => ({
    name: 'RetrievePrincipalAccessInfo',
    kind: 'function',
    binding: 'entity',
    entity,
    // The table name is resolved before the principal is read (recorded native RetrievePrincipalAccessInfo.absent).
    acceptsTargetReference: true,
    handle: async (c) => {
      const isUser = entity === 'systemuser';
      need(c, isUser ? 'prvReadUser' : 'prvReadTeam', entity);
      const name = String(c.params?.EntityName ?? '');
      let logical;
      try {
        logical = store.resolveMapping(name).logicalName;
      } catch {
        throw metadataCacheMiss(store, name, { mapping: 'Logical', lazy: true });
      }
      const id = c.params?.ObjectId;
      const row = store.get(logical, id, c.identity);
      if (!row) throw notFound(logical, id);
      const mapping = store.resolveMapping(logical);
      const info = accessInfo({ isUser, principal: c.target.id, logical, row, mapping, caller: c.user });
      return respond(c, 'RetrievePrincipalAccessInfo', { AccessInfo: JSON.stringify(info) });
    },
    csdl: csdlOf('function', 'RetrievePrincipalAccessInfo', {
      bound: entity,
      params: [
        ['ObjectId', 'Edm.Guid'],
        ['EntityName', 'Edm.String'],
      ],
      response: ['AccessInfo', 'Edm.String'],
    }),
  });

  const operations = [
    {
      name: 'ConvertOwnerTeamToAccessTeam',
      kind: 'action',
      binding: 'entity',
      entity: 'team',
      handle: async (c) => {
        need(c, 'prvWriteTeam', 'team');
        const teamId = c.target.id,
          team = teamOf(store, teamId);
        authorizeTarget(api, c, 'team', teamId);
        // Both refusals' wording and code are guesses.
        if (Number(team.teamtype ?? 0) !== OWNER_TEAM) throw invalid(`Team with Id = ${teamId} is not an owner team.`);
        if (ownsRows(store, teamId))
          throw invalid(`Team with Id = ${teamId} owns records and cannot be converted to an access team.`);
        await write(() => {
          teamOf(store, teamId).teamtype = ACCESS_TEAM;
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'ConvertOwnerTeamToAccessTeam', { bound: 'team' }),
    },
    {
      name: 'ReassignObjectsOwner',
      kind: 'action',
      binding: 'unbound',
      handle: async (c) => {
        const args = body(c);
        const from = principalOf(store, args.FromPrincipal, 'FromPrincipal');
        const to = principalOf(store, args.ToPrincipal, 'ToPrincipal');
        const objectType = objectTypeArg(args.objectType);
        await write(() => reassignRows(api, c, from, to, objectType));
        return { status: 204 };
      },
      csdl: csdlOf('action', 'ReassignObjectsOwner', {
        params: [
          ['FromPrincipal', 'mscrm.crmbaseentity'],
          ['ToPrincipal', 'mscrm.crmbaseentity'],
          ['objectType', 'Edm.Int32'],
        ],
      }),
    },
    {
      name: 'ReassignObjectsSystemUser',
      kind: 'action',
      binding: 'entity',
      entity: 'systemuser',
      handle: async (c) => {
        const args = body(c);
        const from = { id: systemuserOf(store, c.target.id).systemuserid, logical_name: 'systemuser' };
        const to = principalOf(store, args.ReassignPrincipal, 'ReassignPrincipal');
        const objectType = objectTypeArg(args.objectType);
        await write(() => reassignRows(api, c, from, to, objectType));
        return { status: 204 };
      },
      csdl: csdlOf('action', 'ReassignObjectsSystemUser', {
        bound: 'systemuser',
        params: [
          ['ReassignPrincipal', 'mscrm.crmbaseentity'],
          ['objectType', 'Edm.Int32'],
        ],
      }),
    },
    {
      name: 'ResetInheritedAccess',
      kind: 'function',
      binding: 'unbound',
      handle: async (c) => {
        needAdministratorOrCustomizer(c);
        // The share rows the FetchXml selects, by principalobjectaccessid.
        const selected = new Set(
          store
            .fetchXml(shareFetchOf(c, store), c.identity)
            .entities.map((share) => key(share.principalobjectaccessid)),
        );
        await write(() => {
          const shares = tableOf(store, 'principalobjectaccess');
          const indexes = shares.flatMap((share, index) =>
            selected.has(key(share.principalobjectaccessid)) ? [index] : [],
          );
          for (const index of indexes)
            store.mutateRow('principalobjectaccess', shares, index, { inheritedaccessrightsmask: 0 });
        });
        return respond(c, 'ResetInheritedAccess', {
          ResetInheritedAccessResponse:
            'The job to reset inherited access was created successfully. ExecutionMode: Synchronous.',
        });
      },
      csdl: csdlOf('function', 'ResetInheritedAccess', {
        params: [['FetchXml', 'Edm.String']],
        response: ['ResetInheritedAccessResponse', 'Edm.String'],
      }),
    },
    {
      name: 'GenerateSharedLink',
      kind: 'action',
      binding: 'unbound',
      handle: async (c) => {
        const args = body(c);
        const { mapping, id, row } = sharedTarget(c, args.Target, 'share');
        const mask = parseAccessMask(args.SharedRights);
        let token = null;
        await write(() => {
          adoptLinkRows(store);
          let [, link] = linksOf(store, { logical: mapping.logicalName, id, mask })[0] ?? [];
          if (!link) {
            const teamId = store.ids.uuid();
            tableOf(store, 'team').push(linkRow(store, { teamId, logical: mapping.logicalName, id, mask, row }));
            link = { token: null, logical: mapping.logicalName, id, mask, grantees: [] };
            sharedLinks(store)[key(teamId)] = link;
          }
          link.token ??= randomUUID();
          token = link.token;
        });
        // The link's URL shape is a guess; the loopback form carries the record and the token.
        const url = `${c.origin}/main.aspx?etn=${mapping.logicalName}&id=${id}&sharedlink=${token}`;
        return respond(c, 'GenerateSharedLink', { Response: url });
      },
      csdl: csdlOf('action', 'GenerateSharedLink', {
        params: [
          ['Target', 'mscrm.crmbaseentity'],
          ['SharedRights', 'Edm.String'],
        ],
        response: ['Response', 'Edm.String'],
      }),
    },
    {
      name: 'GrantAccessUsingSharedLink',
      kind: 'action',
      binding: 'unbound',
      handle: async (c) => {
        const [, link] = linkOfUrl(store, body(c).RecordUrlWithSharedLink) ?? [];
        if (!link) throw noSharedLink();
        const { logical, id, mask } = link;
        const row = store.get(logical, id, c.identity);
        if (!row) throw notFound(logical, id);
        // The caller gains the link's rights on the record; the caller is recorded as a grantee for RevokeSharedLink.
        await write(() => {
          // A revocation that ran before this write has ended the link.
          const [, live] = linkOfUrl(store, body(c).RecordUrlWithSharedLink) ?? [];
          if (!live) throw noSharedLink();
          grantAccess(store, {
            target: { id, logical },
            principal: { id: c.user.systemuserid, logical_name: 'systemuser' },
            mask,
          });
          live.grantees = [...new Set([...live.grantees, key(c.user.systemuserid)])];
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'GrantAccessUsingSharedLink', { params: [['RecordUrlWithSharedLink', 'Edm.String']] }),
    },
    {
      name: 'RetrieveSharedLinks',
      kind: 'function',
      binding: 'unbound',
      handle: async (c) => {
        const { mapping, id } = sharedTarget(c, c.params?.Target, 'read');
        return collectionOf(
          c,
          'team',
          linksOf(store, { logical: mapping.logicalName, id }).map(([teamId]) => teamId),
        );
      },
      csdl: csdlOf('function', 'RetrieveSharedLinks', {
        params: [['Target', 'mscrm.crmbaseentity']],
        returns: 'Collection(mscrm.team)',
      }),
    },
    {
      name: 'RevokeSharedLink',
      kind: 'action',
      binding: 'unbound',
      handle: async (c) => {
        const args = body(c);
        const { mapping, id } = sharedTarget(c, args.Target, 'share');
        const mask = parseAccessMask(args.SharedRights);
        await write(() => {
          adoptLinkRows(store);
          const [teamId, link] = linksOf(store, { logical: mapping.logicalName, id, mask })[0] ?? [];
          if (!link) return;
          // ponytail: a grantee loses the whole share on the record, not only the rights the link carried.
          for (const grantee of link.grantees) {
            revokeAccess(store, {
              target: { id, logical: mapping.logicalName },
              principal: { id: grantee, logical_name: 'systemuser' },
            });
          }
          const teams = tableOf(store, 'team');
          teams.splice(
            teams.findIndex((team) => sameId(team.teamid, teamId)),
            1,
          );
          delete sharedLinks(store)[teamId];
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'RevokeSharedLink', {
        params: [
          ['Target', 'mscrm.crmbaseentity'],
          ['SharedRights', 'Edm.String'],
        ],
      }),
    },
    {
      name: 'RetrieveAadUserSetOfPrivilegesByIds',
      kind: 'function',
      binding: 'unbound',
      handle: async (c) => {
        const requested = listOf(c.params?.PrivilegeIds);
        const ids = new Set(requested.map(key));
        return aadPrivileges(c, 'RetrieveAadUserSetOfPrivilegesByIds', (p) => ids.has(key(p.PrivilegeId)), [
          requested,
          'id',
        ]);
      },
      csdl: csdlOf('function', 'RetrieveAadUserSetOfPrivilegesByIds', {
        params: [
          ['DirectoryObjectId', 'Edm.Guid'],
          ['PrivilegeIds', 'Collection(Edm.Guid)'],
        ],
        response: ['RolePrivileges', 'Collection(mscrm.RolePrivilege)'],
      }),
    },
    {
      name: 'RetrieveAadUserSetOfPrivilegesByNames',
      kind: 'function',
      binding: 'unbound',
      handle: async (c) => {
        const names = listOf(c.params?.PrivilegeNames);
        return aadPrivileges(c, 'RetrieveAadUserSetOfPrivilegesByNames', (p) => names.includes(p.PrivilegeName), [
          names,
          'name',
        ]);
      },
      csdl: csdlOf('function', 'RetrieveAadUserSetOfPrivilegesByNames', {
        params: [
          ['DirectoryObjectId', 'Edm.Guid'],
          ['PrivilegeNames', 'Collection(Edm.String)'],
        ],
        response: ['RolePrivileges', 'Collection(mscrm.RolePrivilege)'],
      }),
    },
    {
      name: 'RetrieveAllChildUsersSystemUser',
      kind: 'function',
      binding: 'entity',
      entity: 'systemuser',
      // An absent manager has no child users (recorded native RetrieveAllChildUsersSystemUser).
      acceptsTargetReference: true,
      handle: async (c) => {
        need(c, 'prvReadUser', 'systemuser');
        if (!c.target.row) return collectionOf(c, 'systemuser', []);
        const user = systemuserOf(store, c.target.id);
        // Every user under the manager, at any depth; the user itself is not listed.
        return collectionOf(c, 'systemuser', [...dataverseIdentity(store, user).userHierarchy(user.systemuserid)]);
      },
      csdl: csdlOf('function', 'RetrieveAllChildUsersSystemUser', {
        bound: 'systemuser',
        returns: 'Collection(mscrm.systemuser)',
      }),
    },
    {
      name: 'RetrieveMaskedAttributesForEntity',
      kind: 'function',
      binding: 'unbound',
      handle: async (c) => {
        const logical = String(c.params?.EntityLogicalName ?? '');
        if (!logical) throw invalid('EntityLogicalName is required.');
        // A table that does not exist is the platform's object-not-found (recorded native RetrieveMaskedAttributesForEntity).
        if (!Object.hasOwn(store.state.mappings ?? {}, logical) && !store.virtualTable?.(logical))
          throw new DataError('The specified object was not found.', 404, 'NotFound', { innerCode: '0x80040217' });
        // ponytail: the masking rules are listed whatever the caller's privileges; the platform filters by them.
        const names = tableOf(store, 'attributemaskingrule')
          .filter((r) => sameId(r.entityname, logical))
          .map((r) => r.attributelogicalname);
        return respond(c, 'RetrieveMaskedAttributesForEntity', { AttributeLogicalNames: names });
      },
      csdl: csdlOf('function', 'RetrieveMaskedAttributesForEntity', {
        params: [['EntityLogicalName', 'Edm.String']],
        response: ['AttributeLogicalNames', 'Collection(Edm.String)'],
      }),
    },
    {
      name: 'RetrieveUsersPrivilegesThroughTeams',
      kind: 'function',
      binding: 'entity',
      entity: 'systemuser',
      handle: async (c) => {
        need(c, 'prvReadUser', 'systemuser');
        const user = systemuserOf(store, c.target.id);
        authorizeTarget(api, c, 'systemuser', user.systemuserid, 'read');
        // ponytail: ExcludeOrgDisabledPrivileges and IncludeSetupUserFiltering are not applied. Team grants report Basic, as in
        // RetrieveUserPrivileges.
        const teams = new Set(teamsOfUser(store, user.systemuserid));
        const roleIds = new Set(
          tableOf(store, 'teamroles')
            .filter((t) => teams.has(key(refId(t.teamid))))
            .map((t) => key(refId(t.roleid))),
        );
        return respond(c, 'RetrieveUsersPrivilegesThroughTeams', {
          RolePrivileges: entriesOf(store, roleIds).map((p) => ({ ...p, Depth: 'Basic' })),
        });
      },
      csdl: csdlOf('function', 'RetrieveUsersPrivilegesThroughTeams', {
        bound: 'systemuser',
        params: [
          ['ExcludeOrgDisabledPrivileges', 'Edm.Boolean'],
          ['IncludeSetupUserFiltering', 'Edm.Boolean'],
        ],
        response: ['RolePrivileges', 'Collection(mscrm.RolePrivilege)'],
      }),
    },
    {
      name: 'RetrievePrivilegeSet',
      kind: 'function',
      binding: 'collection',
      entity: 'privilege',
      // Projected from the stored rows without the records layer: the seeded roles hold no read grant on the privilege table,
      // so a formatted read would be refused for every caller. ponytail: lookup columns are not formatted. The organization's
      // privileges only, in clustered key order, each with its version as etag and its set columns in stored order, without
      // the version and overwrite time (live operations-functions RetrievePrivilegeSet.privilege.empty).
      handle: async (c) => {
        const mapping = store.resolveMapping('privilege');
        const rows = new Map(tableOf(store, 'privilege').map((p) => [key(p.privilegeid), p]));
        const entries = inKeyOrder(
          [...rows.values()].filter((p) => !p.localonly).map((p) => ({ PrivilegeId: p.privilegeid })),
        );
        const value = entries.map(({ PrivilegeId }) => {
          const row = rows.get(key(PrivilegeId));
          const out = row.versionnumber == null ? {} : { '@odata.etag': `W/"${row.versionnumber}"` };
          for (const [name, item] of Object.entries(row))
            if (item != null && !PRIVILEGE_SET_HIDDEN.has(name) && !name.includes('@')) out[name] = item;
          return out;
        });
        return { status: 200, body: { '@odata.context': contextUrl(c.origin, c.version, mapping.entitySet), value } };
      },
      csdl: '<Function Name="RetrievePrivilegeSet" IsBound="true">\n  <Parameter Name="entity" Type="Collection(mscrm.privilege)" Nullable="false" />\n  <ReturnType Type="Collection(mscrm.privilege)" Nullable="false" />\n</Function>',
    },
    {
      name: 'SetParentTeam',
      kind: 'action',
      binding: 'entity',
      entity: 'team',
      handle: async (c) => {
        need(c, 'prvWriteTeam', 'team');
        const args = body(c),
          teamId = c.target.id;
        authorizeTarget(api, c, 'team', teamId);
        const unitId = targetRef(api, args.BusinessUnit).id;
        const unit = tableOf(store, 'businessunit').find((b) => sameId(b.businessunitid, unitId));
        if (!unit) throw notFound('businessunit', unitId);
        if (unit.isdisabled === true)
          throw new DataError('The business unit is disabled.', 400, 'InvalidRequest', { innerCode: '0x8004032d' });
        const unitRef = lookup('businessunit', unit.businessunitid);
        await write(() => {
          teamOf(store, teamId).businessunitid = unitRef;
          if (args.DoNotMoveAllRecords !== true)
            moveTeamOwnedRecords(store, teamId, unitRef, c.identity, callerWriteOptions(api, c));
        });
        // ponytail: a business unit's default team is not kept in place, and the moved team's members are not changed.
        return { status: 204 };
      },
      csdl: csdlOf('action', 'SetParentTeam', {
        bound: 'team',
        params: [
          ['BusinessUnit', 'mscrm.businessunit'],
          ['DoNotMoveAllRecords', 'Edm.Boolean'],
        ],
      }),
    },
    {
      name: 'SyncGroupMembersToTeam',
      kind: 'action',
      binding: 'entity',
      entity: 'team',
      handle: async (c) => {
        need(c, 'prvWriteTeam', 'team');
        const teamId = c.target.id,
          team = teamOf(store, teamId);
        authorizeTarget(api, c, 'team', teamId);
        // The refusal for a team that is not an Entra group team is a guess.
        if (Number(team.teamtype ?? 0) < 2 || !team.azureactivedirectoryobjectid)
          throw invalid(`Team with Id = ${teamId} is not a Microsoft Entra group team.`);
        const group = key(team.azureactivedirectoryobjectid);
        await write(() => {
          // Members are the enabled users whose token carries the group's object id; the same rule as syncGroupMembership.
          const members = tableOf(store, 'systemuser')
            .filter((u) => u.isdisabled !== true && listOf(u.azureactivedirectorygroupids).map(key).includes(group))
            .map((u) => u.systemuserid);
          const rows = tableOf(store, 'teammembership');
          for (let i = rows.length - 1; i >= 0; i--) {
            if (sameId(refId(rows[i].teamid), teamId) && !members.some((id) => sameId(id, refId(rows[i].systemuserid))))
              rows.splice(i, 1);
          }
          for (const id of members) {
            if (rows.some((m) => sameId(refId(m.teamid), teamId) && sameId(refId(m.systemuserid), id))) continue;
            rows.push({
              teammembershipid: uuidV5(teamId, `member:${key(id)}`),
              systemuserid: lookup('systemuser', id),
              teamid: lookup('team', teamId),
            });
          }
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'SyncGroupMembersToTeam', { bound: 'team' }),
    },
    {
      name: 'CreateAsyncJobToRevokeInheritedAccess',
      kind: 'action',
      binding: 'unbound',
      handle: async (c) => {
        needSystemAdministrator(c);
        const schema = String(body(c).RelationshipSchema ?? '').trim();
        if (!schema) throw invalid('RelationshipSchema is required.');
        // The refusal for a relationship that does not exist is a guess.
        if (!relationshipTableOf(schema)) throw invalid(`The relationship ${schema} does not exist.`);
        // The operation type is not known (null). The job clears the inherited rights of the share rows on the referencing table's records.
        // ponytail: one level only; the cascade through related tables is not walked.
        await api.systemJob(
          { name: 'RevokeInheritedAccess', operationtype: null, callerId: (c.caller ?? c.user).systemuserid },
          async () => {
            const referencing = relationshipTableOf(schema),
              idColumn = store.resolveMapping(referencing).idColumn;
            const ids = new Set(tableOf(store, referencing).map((r) => key(r[idColumn])));
            await write(() => {
              for (const share of tableOf(store, 'principalobjectaccess'))
                if (ids.has(key(refId(share.objectid)))) share.inheritedaccessrightsmask = 0;
            });
            return 'Inherited access revoked.';
          },
        );
        return { status: 204 };
      },
      csdl: csdlOf('action', 'CreateAsyncJobToRevokeInheritedAccess', {
        params: [['RelationshipSchema', 'Edm.String']],
      }),
    },
    principalAccessInfo('systemuser'),
    principalAccessInfo('team'),
    {
      name: 'GrantDelegatedAccess',
      kind: 'action',
      binding: 'unbound',
      handle: async (c) => {
        const args = body(c);
        const daId = targetRef(api, args.delegatedauthorization).id;
        if (!tableOf(store, 'delegatedauthorization').some((d) => sameId(d.delegatedauthorizationid, daId)))
          throw notFound('delegatedauthorization', daId);
        const { mapping, id } = sharedTarget(c, args.target, 'share');
        // The owner-access mask and the Share privilege gate are guesses. Without owneraccess the team gets Read only.
        const mask = args.owneraccess === true ? OWNER_RIGHTS : ACCESS_RIGHTS.Read;
        await write(() => {
          const team = delegationTeamOf(c, daId);
          grantAccess(store, {
            target: { id, logical: mapping.logicalName },
            principal: { id: team.teamid, logical_name: 'team' },
            mask,
          });
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'GrantDelegatedAccess', {
        params: [
          ['delegatedauthorization', 'mscrm.delegatedauthorization'],
          ['target', 'mscrm.crmbaseentity'],
          ['owneraccess', 'Edm.Boolean'],
        ],
      }),
    },
    {
      name: 'ProvisionDelegation',
      kind: 'action',
      binding: 'unbound',
      handle: async (c) => {
        need(c, 'prvCreateTeam', 'team');
        // The argument is an entity body. A missing authorization is created; its team is created with it.
        const entity = body(c).delegatedauthorization ?? {};
        const daId = refId(entity.delegatedauthorizationid) ?? store.ids.uuid();
        let team;
        await write(() => {
          insertDelegation(daId, entity.name ?? 'Delegation');
          team = delegationTeamOf(c, daId);
        });
        const { body: rows } = await collectionOf(c, 'team', [team.teamid]);
        return {
          status: 200,
          body: { '@odata.context': contextUrl(c.origin, c.version, 'teams/$entity'), ...rows.value[0] },
        };
      },
      csdl: csdlOf('action', 'ProvisionDelegation', {
        params: [['delegatedauthorization', 'mscrm.delegatedauthorization']],
        returns: 'mscrm.team',
      }),
    },
    {
      name: 'RetrieveAppsWithDelegatedAccessPermissions',
      kind: 'action',
      binding: 'unbound',
      handle: async (c) => {
        const cloud = body(c).cloud;
        // The refusal for a cloud that is not an integer is a guess.
        if (cloud === undefined || !Number.isInteger(Number(cloud))) throw invalid('cloud must be an integer.');
        // ponytail: no app registry is modelled, so no app holds delegated permissions.
        return {
          status: 200,
          body: {
            // The apps are expando entities (recorded native RetrieveAppsWithDelegatedAccessPermissions).
            '@odata.context': contextUrl(c.origin, c.version, 'expando'),
            value: [],
          },
        };
      },
      csdl: csdlOf('action', 'RetrieveAppsWithDelegatedAccessPermissions', {
        params: [['cloud', 'Edm.Int32']],
        returns: 'Collection(mscrm.crmbaseentity)',
      }),
    },
    {
      name: 'CreateRoleWithPrivilegeCheckerRun',
      kind: 'action',
      binding: 'entity',
      entity: 'privilegecheckerrun',
      handle: async (c) => {
        need(c, 'prvCreateRole', 'role');
        const args = body(c),
          runId = c.target.id;
        // The refusals for a PrivilegeCheckerRunId that is not the bound run, and for a missing RoleName, are guesses.
        if (!sameId(args.PrivilegeCheckerRunId, runId))
          throw invalid('PrivilegeCheckerRunId must be the bound privilegecheckerrun.');
        if (!args.RoleName) throw invalid('RoleName is required.');
        authorizeTarget(api, c, 'privilegecheckerrun', runId, 'read');
        // Privilege checks (checktype 1) of the run, one mask per privilege; the highest depth wins for a repeated privilege.
        const masks = new Map();
        for (const log of tableOf(store, 'privilegecheckerlog')) {
          if (
            !sameId(refId(log.privilegecheckerrunid), runId) ||
            Number(log.checktype ?? 1) !== 1 ||
            log.checkedprivilege == null
          )
            continue;
          const mask = CHECK_DEPTH_MASK[Number(log.privilegedepth)];
          if (mask === undefined) continue;
          const privilegeId = refId(log.checkedprivilege);
          masks.set(key(privilegeId), {
            id: privilegeId,
            mask: Math.max(masks.get(key(privilegeId))?.mask ?? 0, mask),
          });
        }
        // A new role takes only what the caller holds, as a role update does (AddPrivilegesRole).
        const unit = refId(c.user.businessunitid);
        const names = new Map(tableOf(store, 'privilege').map((row) => [key(row.privilegeid), row.name]));
        const missing = api.principals.missingGrants(
          c.user,
          [...masks].map(([id, { mask }]) => ({
            id,
            name: names.get(id),
            mask,
            recordFilterId: null,
            unit: key(unit),
          })),
        );
        if (missing.length) throw roleUpdateDenied(c.user, 'AddPrivileges', missing);
        const roleId = store.ids.uuid();
        await write(() => {
          tableOf(store, 'role').push({
            roleid: roleId,
            name: args.RoleName,
            businessunitid: lookup('businessunit', unit),
            organizationid: lookup('organization', orgId()),
            isinherited: 1,
          });
          for (const { id, mask } of masks.values()) {
            tableOf(store, 'roleprivileges').push({
              roleprivilegeid: uuidV5(roleId, id),
              roleid: lookup('role', roleId),
              privilegeid: lookup('privilege', id),
              privilegedepthmask: mask,
            });
          }
          grantNewRole(store, key(roleId));
        });
        return respond(c, 'CreateRoleWithPrivilegeCheckerRun', { RoleId: roleId });
      },
      csdl: csdlOf('action', 'CreateRoleWithPrivilegeCheckerRun', {
        bound: 'privilegecheckerrun',
        params: [
          ['PrivilegeCheckerRunId', 'Edm.Guid'],
          ['RoleName', 'Edm.String'],
        ],
        response: ['RoleId', 'Edm.Guid'],
      }),
    },
    {
      name: 'GetConsentLink',
      kind: 'action',
      binding: 'entity',
      entity: 'connectioninstance',
      // The redirect url is validated before the connection instance is read (recorded native GetConsentLink).
      acceptsTargetReference: true,
      handle: async (c) => {
        const redirectUrl = String(body(c).redirectUrl ?? '');
        if (!URL.canParse(redirectUrl)) throw invalid('Redirect url is invalid: ', '0x80040265');
        connectionOf(c);
        // The link shape and the property values are guesses. No request leaves the simulator; the link names this loopback origin.
        return respond(c, 'GetConsentLink', {
          tenantId: api.settings?.tenantId ?? null,
          redirectUrl,
          parameterConsentLinks: '[]',
          principalType: 'User',
          principalId: c.user.systemuserid,
          consentLink: `${c.origin}/consent/${c.target.id}?redirect_uri=${encodeURIComponent(redirectUrl)}`,
          firstPartyLoginUri: null,
          customParameters: null,
        });
      },
      csdl: csdlOf('action', 'GetConsentLink', {
        bound: 'connectioninstance',
        params: [['redirectUrl', 'Edm.String']],
        complex: CONSENT_COMPLEX,
        returns: 'mscrm.GetConsentLinkResponse',
      }),
    },
    {
      name: 'ConfirmConsentCode',
      kind: 'action',
      binding: 'entity',
      entity: 'connectioninstance',
      handle: async (c) => {
        connectionOf(c);
        const code = body(c).code;
        if (!code) throw invalid('code is required.');
        // The status value is a guess. The code itself is never stored.
        await write(() => {
          tableOf(store, 'connectioninstance').find((r) =>
            sameId(r.connectioninstanceid, c.target.id),
          ).connectionstatus = JSON.stringify([{ status: 'Connected' }]);
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'ConfirmConsentCode', { bound: 'connectioninstance', params: [['code', 'Edm.String']] }),
    },
  ];
  for (const op of operations) api.registry.register(op);
  settleLinks(store);
  // The rights of a link are read-only on its team row (team.sharelinkqualifier), and a deleted row ends its link.
  api.recordHooks.add('beforeWrite', (c, mapping, { operation, data }) => {
    if (mapping.logicalName === 'team' && data && ['create', 'update'].includes(operation))
      delete data.sharelinkqualifier;
  });
  api.recordHooks.add('afterWrite', (c, mapping, { operation, id }) => {
    if (mapping.logicalName === 'team' && operation === 'delete' && store.state.dataverse?.sharedLinks)
      delete store.state.dataverse.sharedLinks[key(id)];
  });

  // Internal-only messages (dataverse-addon-common.mjs): each keeps its native signature and answers 501 unless a pack
  // handles it.
  // https://learn.microsoft.com/dotnet/api/microsoft.crm.sdk.messages.addchannelaccessprofileprivilegesrequest
  registerInternalMessage(api, {
    name: 'AddChannelAccessProfilePrivileges',
    kind: 'action',
    binding: 'unbound',
    csdl: csdlOf('action', 'AddChannelAccessProfilePrivileges', {
      params: [
        ['ChannelAccessProfileId', 'Edm.Guid'],
        ['Privileges', 'Collection(mscrm.ChannelAccessProfilePrivilege)'],
      ],
    }),
  });
  // https://learn.microsoft.com/dotnet/api/microsoft.crm.sdk.messages.retrievechannelaccessprofileprivilegesrequest
  registerInternalMessage(api, {
    name: 'RetrieveChannelAccessProfilePrivileges',
    kind: 'function',
    binding: 'unbound',
    // The profile is read before the internal message runs.
    precheck: (c) => {
      const id = c.params?.ChannelAccessProfileId;
      const row = api.store.state.mappings?.channelaccessprofile
        ? api.store.get('channelaccessprofile', id, c.identity)
        : null;
      if (row) return undefined;
      return new DataError(`Entity 'channelaccessprofile' With Id = ${id} Does Not Exist`, 404, 'NotFound', {
        innerCode: '0x80040217',
      });
    },
    csdl: csdlOf('function', 'RetrieveChannelAccessProfilePrivileges', {
      params: [['ChannelAccessProfileId', 'Edm.Guid']],
      response: ['ChannelAccessProfile', 'mscrm.ChannelAccessProfileWithPrivileges'],
    }),
  });
  // https://learn.microsoft.com/power-apps/developer/data-platform/webapi/reference/retrieveprincipalsyncattributemappings
  // The organization's server-side synchronization attribute mappings (syncattributemapping rows), by id. The principal is
  // not read: an absent one answers the same list (live operations-functions RetrievePrincipalSyncAttributeMappings.*).
  const syncMappings = () =>
    [...(api.store.state.tables.syncattributemapping ?? [])]
      .sort((a, b) => String(a.syncattributemappingid).localeCompare(String(b.syncattributemappingid)))
      .map((row) => {
        const logical = typeof row.entitytypecode === 'string' ? row.entitytypecode : null;
        const label = (name) => (logical && name ? (standardFields(logical)[name]?.label ?? '') : '');
        return {
          AttributeMappingId: row.syncattributemappingid,
          MappingName: row.mappingname ?? null,
          AttributeCrmName: row.attributecrmname ?? null,
          AttributeExchangeName: row.attributeexchangename ?? null,
          SyncDirection: row.syncdirection ?? 0,
          DefaultSyncDirection: row.defaultsyncdirection ?? 0,
          AllowedSyncDirection: row.allowedsyncdirection ?? 0,
          IsComputed: row.iscomputed === true,
          EntityTypeCode: logical ? objectTypeCode(logical) : (row.entitytypecode ?? 0),
          ComputedProperties: String(row.computedproperties ?? '')
            .split(',')
            .map((name) => name.trim())
            .filter(Boolean),
          AttributeCrmDisplayName: label(row.attributecrmname),
          AttributeExchangeDisplayName: row.attributeexchangedisplayname ?? '',
        };
      });
  for (const entity of ['systemuser', 'team']) {
    registerAddon(api, {
      name: 'RetrievePrincipalSyncAttributeMappings',
      kind: 'function',
      binding: 'entity',
      entity,
      acceptsTargetReference: true,
      handle: async () => ({ AttributeMappings: syncMappings() }),
      csdl: csdlOf('function', 'RetrievePrincipalSyncAttributeMappings', {
        bound: entity,
        response: ['AttributeMappings', 'Collection(mscrm.AttributeMapping)'],
      }),
    });
  }
}

/** Runs on every reseed (a reset, a state import) inside the change queue. */
export const reset = (api) => settleLinks(api.store);

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
export function describe() {
  return {
    name: 'dataverse-security-messages2',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    operations: [
      {
        name: 'RetrieveAppsWithDelegatedAccessPermissions',
        level: 'contract',
        reason: 'No app registry is modelled, so the answer is always empty.',
      },
      {
        name: 'GetConsentLink',
        level: 'contract',
        reason: 'The link shape and property values are guesses; no request leaves the simulator.',
      },
      {
        name: 'ConfirmConsentCode',
        level: 'contract',
        reason: 'The status value is a guess; the code is never stored.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}
