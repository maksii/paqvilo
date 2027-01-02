// Read-only site tables derived from the portal export and local personas:
// the site's components and its contact web role memberships.
//
// Enhanced data model: powerpagecomponent rows for every imported component and
// the documented N:N powerpagecomponent_mspp_webrole_contact (intersect
// powerpagecomponent_mspp_webrole_contact, powerpagecomponentid / contactid).
// Standard data model: adx_webrole rows, the N:N adx_webrole_contact
// (intersect adx_webrole_contact, adx_webroleid / contactid) and the N:N
// adx_entitypermission_webrole of table permissions and web roles.
// learn.microsoft.com/power-apps/developer/data-platform/reference/entities/powerpagecomponent
// and .../contact#BKMK_powerpagecomponent_mspp_webrole_contact.
import { createHash } from 'node:crypto';
import { SITE_MEMBERSHIPS } from './platform-tables.mjs';
import { portalField } from './portal-field.mjs';
import { readRecordValues } from './record-tables.mjs';

const chooseLazily = (condition, yes, no) => {
  if (condition()) return yes();
  return no();
};

const guidFrom = (text) => {
  const hex = createHash('sha256').update(text).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};
const normalizedId = (value) =>
  String(value?.id ?? value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const META = new Set(['kind', 'id', 'name', 'statecode', 'powerpagecomponenttype']);

const COMPONENT_FIELDS = {
  powerpagecomponentid: { dataverseType: 'uniqueidentifier' },
  name: { dataverseType: 'nvarchar', isPrimaryName: true },
  powerpagecomponenttype: { dataverseType: 'picklist' },
  content: { dataverseType: 'memo' },
  statecode: {
    dataverseType: 'state',
    options: [
      { value: 0, label: 'Active' },
      { value: 1, label: 'Inactive' },
    ],
  },
  statuscode: {
    dataverseType: 'status',
    options: [
      { value: 1, label: 'Active' },
      { value: 2, label: 'Inactive' },
    ],
  },
};
const WEBROLE_FIELDS = {
  adx_webroleid: { dataverseType: 'uniqueidentifier' },
  adx_name: { dataverseType: 'nvarchar', isPrimaryName: true },
  adx_description: { dataverseType: 'memo' },
  adx_authenticatedusersrole: { dataverseType: 'bit' },
  adx_anonymoususersrole: { dataverseType: 'bit' },
  statecode: {
    dataverseType: 'state',
    options: [
      { value: 0, label: 'Active' },
      { value: 1, label: 'Inactive' },
    ],
  },
  statuscode: {
    dataverseType: 'status',
    options: [
      { value: 1, label: 'Active' },
      { value: 2, label: 'Inactive' },
    ],
  },
};

// Enhanced data model: mspp_webrole, the Power Pages Management virtual table of web roles, holds the site's web roles.
// A hosted site's /_api/mspp_webroles returned these columns (session F1, summary-F1.md AUTH-03c) and, beyond them, the
// web roles of every site in the environment with their audit columns; locally the table holds this export's roles only.
const MSPP_WEBROLE_FIELDS = {
  mspp_webroleid: { dataverseType: 'uniqueidentifier' },
  mspp_name: { dataverseType: 'nvarchar', isPrimaryName: true },
  statecode: WEBROLE_FIELDS.statecode,
  statuscode: WEBROLE_FIELDS.statuscode,
};

/** The mspp_webrole site table of an enhanced data model export: { mapping, rows } or null. */
function webRoleTable(records, declared) {
  const rows = records
    .filter((record) => record.kind === 'webrole')
    .map((record) => ({
      mspp_webroleid: normalizedId(record.id),
      mspp_name: record.name ?? null,
      statecode: Number(record.statecode ?? 0),
      statuscode: Number(record.statecode ?? 0) === 1 ? 2 : 1,
    }));
  if (!rows.length) return null;
  return {
    mapping: {
      logicalName: 'mspp_webrole',
      entitySet: declared?.entitySet ?? 'mspp_webroles',
      idColumn: declared?.idColumn ?? 'mspp_webroleid',
      nameColumn: 'mspp_name',
      fields: { ...MSPP_WEBROLE_FIELDS, ...declared?.fields },
      relationships: {},
    },
    rows,
  };
}

// The set of a many-to-many table ends in "set" (powerpagecomponent_mspp_webrole_contactset, read live 2026-12-25). A mapping that
// was inferred from the rows of a data pack has the plural.
const membershipSetName = (intersect, stored) => (stored && stored !== `${intersect}s` ? stored : `${intersect}set`);
const ROLE_COLUMNS = {
  adx_webrole_contact: 'adx_webroleid',
  powerpagecomponent_mspp_webrole_contact: 'powerpagecomponentid',
};
/** The mapping of a web role membership table; `stored` is the one that the state has. */
export const membershipMapping = (intersect, stored) => ({
  logicalName: intersect,
  entitySet: membershipSetName(intersect, stored?.entitySet),
  idColumn: stored?.idColumn ?? `${intersect}id`,
  fields: {
    contactid: { dataverseType: 'uniqueidentifier' },
    [ROLE_COLUMNS[intersect]]: { dataverseType: 'uniqueidentifier' },
  },
  relationships: {},
  // The web role memberships: a permitted portal association stores them as local data (data.mjs storeSiteMembership).
  intersect: true,
  siteMembership: true,
});
// Whether nobody describes the table: neither a data pack nor a Solution.
const isUndescribed = (mapping) => !mapping || (mapping.inferred === true && !mapping.metadataSources);
/**
 * Gives stored web role memberships their mapping: rows of a data pack that declares none, or whose mapping was inferred from
 * the rows. A mapping of a data pack or a Solution stays.
 */
export function completeMembershipMappings(state) {
  for (const intersect of SITE_MEMBERSHIPS) {
    const mapping = state.mappings?.[intersect];
    if (!mapping?.siteMembership && state.tables?.[intersect] !== undefined && isUndescribed(mapping)) {
      state.mappings ??= {};
      state.mappings[intersect] = membershipMapping(intersect, mapping);
    }
  }
}

export function contactRoleIntersection(portal) {
  return portal.format === 'enhanced'
    ? { table: 'powerpagecomponent_mspp_webrole_contact', roleColumn: 'powerpagecomponentid' }
    : { table: 'adx_webrole_contact', roleColumn: 'adx_webroleid' };
}

/**
 * Before rows are merged into a membership table that local data does not hold yet, stores the assigned memberships in it:
 * the stored table is authoritative from then on, so the merged rows would otherwise replace the assignments.
 */
export function storeAssignedMemberships(state, tables) {
  for (const intersect of SITE_MEMBERSHIPS) {
    const assigned = state.simulator?.contactRoles ?? [];
    if (!tables?.[intersect]?.length || state.tables[intersect] !== undefined || !assigned.length) continue;
    const idColumn = state.mappings?.[intersect]?.idColumn ?? `${intersect}id`;
    state.tables[intersect] = assigned.map(({ contactId, roleId }) => ({
      [idColumn]: guidFrom(`${intersect}:${assignmentKey({ contactId, roleId })}`),
      contactid: normalizedId(contactId),
      [ROLE_COLUMNS[intersect]]: normalizedId(roleId),
    }));
  }
}

/** A stored intersection stays authoritative after its last membership is removed. */
export function contactRoleAssignments(portal, state) {
  const { table, roleColumn } = contactRoleIntersection(portal);
  const rows = state.tables?.[table];
  return rows === undefined
    ? (state.simulator?.contactRoles ?? [])
    : Array.from(readRecordValues(rows), (row) => ({ contactId: row.contactid, roleId: row[roleColumn] }));
}

const assignmentKey = ({ contactId, roleId }) => `${normalizedId(contactId)}:${normalizedId(roleId)}`;

function writeStoredContactRoles(portal, state, assignments, removed = new Set()) {
  const { table, roleColumn } = contactRoleIntersection(portal);
  const rows = state.tables?.[table];
  if (rows === undefined) return;
  const next = [];
  const stored = new Set();
  for (const row of readRecordValues(rows)) {
    const key = assignmentKey({ contactId: row.contactid, roleId: row[roleColumn] });
    if (removed.has(key)) continue;
    next.push(row);
    stored.add(key);
  }
  const idColumn = state.mappings?.[table]?.idColumn ?? `${table}id`;
  for (const assignment of assignments) {
    const key = assignmentKey(assignment);
    if (stored.has(key)) continue;
    next.push({
      [idColumn]: guidFrom(`${table}:${key}`),
      contactid: normalizedId(assignment.contactId),
      [roleColumn]: normalizedId(assignment.roleId),
    });
    stored.add(key);
  }
  state.tables[table] = next;
}

/** Apply an explicit persona configuration change without replacing unrelated stored associations. */
export function configureContactRoles(portal, state, assignments) {
  const simulator = (state.simulator ??= {});
  const assigned = new Set(assignments.map(assignmentKey));
  const removed = new Set((simulator.contactRoles ?? []).map(assignmentKey).filter((key) => !assigned.has(key)));
  writeStoredContactRoles(portal, state, assignments, removed);
  simulator.contactRoles = assignments;
}

/** Only active exported roles are editable. Keep unresolved associations and other contacts intact. */
export function editContactRoles(portal, state, { contactId, before, roleIds }, known) {
  const belongs = (row) => normalizedId(row.contactId) === contactId && known.has(normalizedId(row.roleId));
  const current = contactRoleAssignments(portal, state).filter(belongs);
  const saved = new Set(current.map((row) => normalizedId(row.roleId)));
  if (saved.size !== before.length || !before.every((id) => saved.has(id))) return false;
  const retained = new Set(roleIds);
  const removed = current.filter((row) => !retained.has(normalizedId(row.roleId)));
  const assignments = roleIds.map((roleId) => ({ contactId, roleId }));
  writeStoredContactRoles(portal, state, assignments, new Set(removed.map(assignmentKey)));
  const simulator = (state.simulator ??= {});
  simulator.contactRoles = [...(simulator.contactRoles ?? []).filter((row) => !belongs(row)), ...assignments];
  return true;
}

/** Add only the named grants. This leaves previously revoked legacy assignments unchanged. */
export function grantContactRoles(portal, state, assignments) {
  const simulator = (state.simulator ??= {});
  writeStoredContactRoles(portal, state, assignments);
  const configured = new Map((simulator.contactRoles ?? []).map((entry) => [assignmentKey(entry), entry]));
  for (const assignment of assignments) {
    const key = assignmentKey(assignment);
    if (!configured.has(key)) configured.set(key, assignment);
  }
  simulator.contactRoles = [...configured.values()];
}

/** Contact web role memberships: assigned memberships plus the configured persona's role names. */
function memberships(portal, state) {
  const roles = (portal.records ?? []).filter((record) => record.kind === 'webrole');
  const byName = new Map(
    roles.map((role) => [
      String(role.name ?? '')
        .trim()
        .toLowerCase(),
      normalizedId(role.id),
    ]),
  );
  const out = new Map();
  const add = (contactId, roleId) => {
    const contact = normalizedId(contactId),
      role = normalizedId(roleId);
    if (contact && role) out.set(`${contact}:${role}`, { contactId: contact, roleId: role });
  };
  for (const assignment of contactRoleAssignments(portal, state)) add(assignment.contactId, assignment.roleId);
  const identity = state.simulator?.identity ?? {};
  const contactId = identity.contactId ?? identity.id;
  if (contactId)
    for (const name of identity.roles ?? []) {
      const roleId = byName.get(
        String(name ?? '')
          .trim()
          .toLowerCase(),
      );
      if (roleId) add(contactId, roleId);
    }
  return [...out.values()];
}

// The web roles of the table permissions of a standard site. The export lists them on the permission under the name of the
// relationship; that name is also the intersect's and the navigation property's on both sides, and the entity set and ID
// column follow it (read from the relationship and table metadata of a standard data model organization, 2026-12-31).
const PERMISSION_ROLES = 'adx_entitypermission_webrole';
const permissionRolesMapping = (stored) => ({
  logicalName: PERMISSION_ROLES,
  entitySet: stored?.entitySet ?? `${PERMISSION_ROLES}set`,
  idColumn: stored?.idColumn ?? `${PERMISSION_ROLES}id`,
  fields: {
    adx_entitypermissionid: { dataverseType: 'uniqueidentifier' },
    adx_webroleid: { dataverseType: 'uniqueidentifier' },
  },
  relationships: {},
  intersect: true,
});
/** One row for each web role of each table permission; a role that the export does not have is left out. */
function permissionRoleRows(records, roleIds) {
  const rows = new Map();
  for (const record of records) {
    if (record.kind !== 'tablepermission') continue;
    const permission = normalizedId(record.id);
    for (const value of [portalField(record, 'entitypermission_webrole', []) ?? []].flat()) {
      const role = normalizedId(value?.adx_webroleid ?? value);
      if (permission && roleIds.has(role))
        rows.set(`${permission}:${role}`, {
          [`${PERMISSION_ROLES}id`]: guidFrom(`${PERMISSION_ROLES}:${permission}:${role}`),
          adx_entitypermissionid: permission,
          adx_webroleid: role,
        });
    }
  }
  return [...rows.values()];
}
const linkedId = (value) => normalizedId(value?.id ?? value);
/**
 * Rows of the link table in the local data replace the links of the export, all of them (buildSiteTables). The finding for
 * the permissions of a standard site that lose web roles so; `rows` are the local ones and `from` names who supplied them.
 */
export function replacedPermissionRoleFindings(portal, rows, from) {
  if (!rows?.length || portal?.format === 'enhanced') return [];
  const records = portal?.records ?? [];
  const derived = permissionRoleRows(
    records,
    new Set(records.filter((record) => record.kind === 'webrole').map((record) => normalizedId(record.id))),
  );
  const pair = (row) => `${linkedId(row.adx_entitypermissionid)}:${linkedId(row.adx_webroleid)}`;
  const kept = new Set(Array.from(readRecordValues(rows), pair));
  const lost = new Set(derived.filter((row) => !kept.has(pair(row))).map((row) => row.adx_entitypermissionid));
  if (!lost.size) return [];
  const total = new Set(derived.map((row) => row.adx_entitypermissionid)).size;
  const source = from.length ? from.join(' and ') : 'the local data (initial or saved state)';
  return [
    {
      code: 'PERMISSION_ROLE_LINKS_REPLACED',
      severity: 'warning',
      table: PERMISSION_ROLES,
      count: lost.size,
      total,
      suppliedBy: from,
      message: `The rows of ${PERMISSION_ROLES} from ${source} replace the web role links of the export: ${lost.size} of ${total} table permissions with web roles lost roles. Reads of that table (Dataverse API, FetchXML, Liquid) do not show them; the portal still applies the permissions of the export. Remove those rows so that Mirage derives the links (and reset a saved state that holds them), or supply the links of every permission.`,
    },
  ];
}
/** Who supplied the link rows of a state: the applied preset and datasets, as far as its receipts tell. */
export function permissionRoleSources(provenance = {}) {
  const { datasetSlices = [], datasetSliceDetails = {}, permissionRoleLinksPreset: preset } = provenance;
  return [
    ...(preset ? [`the preset '${preset}'`] : []),
    ...datasetSlices
      .filter((id) => datasetSliceDetails[id]?.added.supplied[PERMISSION_ROLES])
      .map((id) => `the dataset '${id}'`),
  ];
}
/** Records that the preset `name`, just applied to `state`, supplied link rows; another preset with tables replaces them. */
export function recordPermissionRoleSource(state, name, preset) {
  if (preset.tables?.[PERMISSION_ROLES]?.length) {
    state.provenance ??= {};
    state.provenance.permissionRoleLinksPreset = name;
  } else if (preset.tables) delete state.provenance?.permissionRoleLinksPreset;
}
const permissionRolesSide = (entity, from, to) => ({
  [PERMISSION_ROLES]: {
    entity,
    from,
    to,
    many: true,
    type: 'many-to-many',
    schemaName: PERMISSION_ROLES,
    partner: PERMISSION_ROLES,
    intersect: { entity: PERMISSION_ROLES, from, to },
  },
});

/**
 * Site tables for a portal and store state:
 * { tables: { logical: { mapping, rows } }, relationships: { logical: { navigation: rel } } }.
 * A table is only supplied while local data holds no rows of its own.
 */
export function buildSiteTables(portal, state) {
  const tables = {},
    relationships = {};
  const own = (logical) => (state.tables?.[logical] ?? []).length > 0;
  const declared = (logical) => state.mappings?.[logical];
  const records = portal.records ?? [];
  const enhanced = portal.format === 'enhanced';
  const [table, idColumn, nameColumn, setName, fields, intersect, rows] = enhanced
    ? [
        'powerpagecomponent',
        'powerpagecomponentid',
        'name',
        'powerpagecomponents',
        COMPONENT_FIELDS,
        'powerpagecomponent_mspp_webrole_contact',
        // Only site components are powerpagecomponent rows: the website (powerpagesite), its site
        // languages (powerpagesitelanguage) and code-site source files (powerpagessourcefile) are
        // other tables.
        records
          .filter((record) =>
            Number.isInteger(Number(record.powerpagecomponenttype ?? /^component:(\d+)$/.exec(record.kind ?? '')?.[1])),
          )
          .map((record) => {
            const type = Number(record.powerpagecomponenttype ?? /^component:(\d+)$/.exec(record.kind ?? '')?.[1]);
            const content = Object.fromEntries(
              Object.entries(record).filter(([key]) => !META.has(key) && !key.startsWith('_')),
            );
            return {
              powerpagecomponentid: normalizedId(record.id),
              name: record.name ?? null,
              ...(Number.isInteger(type) ? { powerpagecomponenttype: type } : {}),
              content: JSON.stringify(content),
              statecode: Number(record.statecode ?? 0),
              statuscode: Object.hasOwn(record._componentEnvelope ?? {}, 'statuscode')
                ? record._componentEnvelope.statuscode
                : chooseLazily(
                    () => Number(record.statecode ?? 0) === 1,
                    () => 2,
                    () => 1,
                  ),
            };
          }),
      ]
    : [
        'adx_webrole',
        'adx_webroleid',
        'adx_name',
        'adx_webroles',
        WEBROLE_FIELDS,
        'adx_webrole_contact',
        records
          .filter((record) => record.kind === 'webrole')
          .map((record) => ({
            adx_webroleid: normalizedId(record.id),
            adx_name: record.name ?? null,
            ...(record.adx_description != null ? { adx_description: record.adx_description } : {}),
            ...(record.adx_authenticatedusersrole != null
              ? { adx_authenticatedusersrole: Boolean(record.adx_authenticatedusersrole) }
              : {}),
            ...(record.adx_anonymoususersrole != null
              ? { adx_anonymoususersrole: Boolean(record.adx_anonymoususersrole) }
              : {}),
            statecode: Number(record.statecode ?? 0),
            statuscode: Number(record.statecode ?? 0) === 1 ? 2 : 1,
          })),
      ];
  const roleIds = new Set(
    records.filter((record) => record.kind === 'webrole').map((record) => normalizedId(record.id)),
  );
  if (!own(table) && rows.length)
    tables[table] = {
      mapping: {
        logicalName: table,
        entitySet: declared(table)?.entitySet ?? setName,
        idColumn: declared(table)?.idColumn ?? idColumn,
        nameColumn,
        fields: { ...fields, ...declared(table)?.fields },
        relationships: {},
      },
      rows,
    };
  const webRoles = enhanced && !own('mspp_webrole') ? webRoleTable(records, declared('mspp_webrole')) : null;
  if (webRoles) tables.mspp_webrole = webRoles;
  if (!Object.hasOwn(state.tables ?? {}, intersect))
    tables[intersect] = {
      mapping: membershipMapping(intersect, declared(intersect)),
      rows: memberships(portal, state)
        .filter((membership) => roleIds.has(membership.roleId))
        .map((membership) => ({
          [`${intersect}id`]: guidFrom(`${intersect}:${membership.contactId}:${membership.roleId}`),
          contactid: membership.contactId,
          [idColumn]: membership.roleId,
        })),
    };
  // The platform's N:N (its schema name is the intersect's): a portal $ref needs the endpoint tables' Append and Append
  // To, never a permission on the intersect itself.
  relationships.contact = {
    [intersect]: {
      entity: table,
      from: 'contactid',
      to: idColumn,
      many: true,
      type: 'many-to-many',
      schemaName: intersect,
      partner: intersect,
      intersect: { entity: intersect, from: 'contactid', to: idColumn },
    },
  };
  relationships[table] = {
    [intersect]: {
      entity: 'contact',
      from: idColumn,
      to: 'contactid',
      many: true,
      type: 'many-to-many',
      schemaName: intersect,
      partner: intersect,
      intersect: { entity: intersect, from: idColumn, to: 'contactid' },
    },
  };
  if (!enhanced) {
    if (!own(PERMISSION_ROLES))
      tables[PERMISSION_ROLES] = {
        mapping: permissionRolesMapping(declared(PERMISSION_ROLES)),
        rows: permissionRoleRows(records, roleIds),
      };
    relationships.adx_entitypermission = permissionRolesSide('adx_webrole', 'adx_entitypermissionid', 'adx_webroleid');
    Object.assign(
      relationships.adx_webrole,
      permissionRolesSide('adx_entitypermission', 'adx_webroleid', 'adx_entitypermissionid'),
    );
  }
  return { tables, relationships };
}
// Scope values: Global, Contact.
const EMPTIED_BY = { create: new Set([756150000, 756150001]), update: new Set([756150000]) };
/**
 * Empties the parent permission and its relationship of a table permission of the standard data model, as the site's own
 * plug-in step does before a create and before an update that sends the scope: with the scope Global, and in a create also
 * Contact. Any other write keeps them, also one that links a Global permission without sending its scope. The write succeeds
 * without a warning (recorded 2027-01-01 on a hosted site). The scopes Account and Self, and an update to Contact, are not
 * recorded and keep the link. `row` is the row to store, `sent` what the write sends.
 */
export function emptyPermissionParent(table, operation, row, sent) {
  if (table !== 'adx_entitypermission' || !Object.hasOwn(sent, 'adx_scope')) return;
  if (!EMPTIED_BY[operation].has(Number(row.adx_scope?.value ?? row.adx_scope))) return;
  for (const column of ['adx_parententitypermission', 'adx_parentrelationship'])
    for (const values of [row, sent]) if (Object.hasOwn(values, column)) values[column] = null;
}
