import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';
import { addDatasetPermissions, isDatasetPermission, portalWebsiteId } from './dataset-permissions.mjs';
import { permissionRules } from './permission-rules.mjs';
import { configuredRules } from './permission-source.mjs';
import { applyLocalRoles } from './local-permission-roles.mjs';
import { portalField, portalRecordName } from './portal-field.mjs';
import { portalRecordsOfKind } from './portal-records.mjs';
import { accountWebRoleIds } from './platform-changes.mjs';
import { guidKey, lookupColumnValue } from './dataverse-values.mjs';
import { standardRelationship } from './dataverse-standard.mjs';
import { contactRoleAssignments } from './site-tables.mjs';
import { COMPONENT_KINDS } from './portal-component-types.mjs';
import { readRecordValues } from './record-tables.mjs';
import { grantsRight } from './permission-query.mjs';
import { accessBelowInactive, besideOthers, missingParentReason } from './inactive-parent.mjs';
import {
  compileCustomTablePermission,
  customTablePermissionDefinition,
  customTablePermissionFilter,
  CUSTOM_ACCESS_ENABLED_STATE,
} from './custom-table-permission.mjs';

const id = (value) =>
  guidKey(value?.id ?? value) ??
  String(value?.id ?? value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const scalar = (value) => (value && typeof value === 'object' ? (value.id ?? value.value) : value);
const truth = (value) => value === true || value === 1 || (typeof value === 'string' && value.toLowerCase() === 'true');
const operations = [
  ['read', 'read'],
  ['create', 'create'],
  ['write', 'update'],
  ['delete', 'delete'],
  ['append', 'append'],
  ['appendto', 'appendTo'],
];
const scopes = {
  756150000: 'global',
  756150001: 'contact',
  756150002: 'account',
  756150003: 'parent',
  756150004: 'self',
  756150005: 'custom',
};
const clone = (value) => structuredClone(value);

export function portalWebRoles(portal) {
  return portalRecordsOfKind(portal, 'webrole')
    .filter((record) => Number(scalar(portalField(record, 'statecode', 0))) !== 1)
    .map((record) => ({
      id: id(record.id),
      name: record.name ?? portalField(record, 'name'),
      authenticated: truth(portalField(record, 'authenticatedusersrole')),
      anonymous: truth(portalField(record, 'anonymoususersrole')),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function membershipsForRoles(portal, personas) {
  const byName = new Map();
  for (const { name, id } of portalWebRoles(portal)) byName.set(name, byName.has(name) ? null : id);
  const memberships = [];
  for (const persona of personas)
    for (const name of persona.roles ?? []) {
      const roleId = byName.get(name);
      if (!roleId) throw new Error(`Web role '${name}' is absent or ambiguous in the selected portal export.`);
      memberships.push({
        contactId: id(persona.contactId ?? persona.id),
        roleId,
      });
    }
  return memberships;
}

const contactsById = (state) =>
  new Map(
    (state.tables?.contact ?? []).map((contact) => [
      id(contact[state.mappings?.contact?.idColumn ?? 'contactid']),
      contact,
    ]),
  );
// Normalizing only removes characters, so text as long as the key differs from it at most in case.
const isId = (value, key) =>
  typeof value === 'string' && value.length === key.length ? value.toLowerCase() === key : id(value) === key;

// Memberships are organization-wide. Only an explicit link to a different website explains
// an unexported role. These rows never supply roles or grants to the selected portal.
function otherWebsiteRoles(portal, state) {
  const site = portalWebsiteId(portal);
  const other = new Set();
  if (!site) return other;
  const enhanced = portal.format === 'enhanced';
  const table = enhanced ? 'powerpagecomponent' : 'adx_webrole';
  const website = enhanced ? 'powerpagesite' : 'adx_website';
  for (const row of readRecordValues(state.tables?.[table] ?? [])) {
    if (enhanced && COMPONENT_KINDS[scalar(row.powerpagecomponenttype)] !== 'webrole') continue;
    const lookup = lookupColumnValue(row, website + 'id');
    if (lookup?.logical_name && lookup.logical_name !== website) continue;
    const owner = id(scalar(lookup));
    const role = id(row[table + 'id']);
    if (role && owner && owner !== site) other.add(role);
  }
  return other;
}

export function membershipModel(
  portal,
  state,
  { contacts = contactsById(state), assignments = contactRoleAssignments(portal, state) } = {},
) {
  const webRoles = portalWebRoles(portal),
    roles = new Map(webRoles.map((role) => [role.id, role]));
  const memberships = [],
    diagnostics = [],
    seen = new Set();
  const membershipsByContact = new Map();
  let otherRoles;
  const belongsElsewhere = (roleId) => {
    otherRoles ??= otherWebsiteRoles(portal, state);
    return otherRoles.has(roleId);
  };
  for (const assignment of assignments) {
    const contactId = id(assignment.contactId),
      roleId = id(assignment.roleId),
      key = contactId + ':' + roleId;
    const active = contacts.has(contactId) && Number(scalar(contacts.get(contactId)?.statecode) ?? 0) === 0;
    if (!active || !roles.has(roleId)) {
      if (active && belongsElsewhere(roleId)) continue;
      diagnostics.push({
        code: 'PERSONA_MEMBERSHIP_UNRESOLVED',
        contactId,
        roleId,
        message: active
          ? 'Assigned web role does not exist in the selected portal export.'
          : 'Assigned contact does not exist or is inactive in local data.',
      });
      continue;
    }
    if (!seen.has(key)) {
      const assigned = membershipsByContact.get(contactId) ?? [];
      assigned.push(roleId);
      membershipsByContact.set(contactId, assigned);
      memberships.push({ contactId, roleId });
      seen.add(key);
    }
  }
  return { webRoles, roles, contacts, memberships, membershipsByContact, diagnostics };
}

/** Local contact membership resolution; browser live permissions are independent. */
export function resolvePortalIdentity(portal, state, selected = state.simulator?.identity ?? {}, suppliedModel) {
  selected ??= {};
  const model = suppliedModel ?? membershipModel(portal, state),
    contactId = id(selected.contactId ?? selected.id),
    contact = model.contacts.get(contactId);
  if (selected.roleSource !== 'memberships') return overridePortalIdentity(selected, model);
  return membershipPortalIdentity(state, model, contactId, contact);
}

/**
 * The identity of one request, always from the current rows: the selected contact's row (`contactOf`, by normalized id)
 * and that contact's role assignments. The contact table is not read, so a request costs the same whatever its size;
 * findings about other contacts' assignments stay with buildPermissionModel.
 */
export function resolveRequestIdentity(portal, state, selected, contactOf) {
  const contactId = selected.roleSource === 'memberships' ? id(selected.contactId ?? selected.id) : '';
  const contact = contactId ? contactOf(contactId) : undefined;
  const assignments = contactId
    ? contactRoleAssignments(portal, state).filter((assignment) => isId(assignment.contactId, contactId))
    : [];
  const contacts = new Map(contact ? [[contactId, contact]] : []);
  return resolvePortalIdentity(portal, state, selected, membershipModel(portal, state, { contacts, assignments }));
}

function overridePortalIdentity(selected, model) {
  // admin is an internal storage capability; stale membership IDs are not manual grants.
  const { admin: ignoredAdmin, roleIds: ignoredRoleIds, ...override } = clone(selected); // NOSONAR: binding is excluded from the rest object or is a placeholder
  const roles = [...new Set(selected.roles ?? [])],
    roleIds = [];
  for (const role of roles) {
    const matches = model.webRoles.filter((candidate) => candidate.name === role || candidate.id === id(role));
    if (matches.length === 1) roleIds.push(matches[0].id);
  }
  return { ...override, roleSource: 'override', roles, roleIds, diagnostics: [] };
}

function membershipDetails(model, contactId, contact) {
  const authenticated = Boolean(contact && Number(scalar(contact.statecode) ?? 0) === 0);
  const roleIds = new Set(
    model.webRoles.filter((role) => (authenticated ? role.authenticated : role.anonymous)).map((role) => role.id),
  );
  if (authenticated) for (const roleId of model.membershipsByContact.get(contactId) ?? []) roleIds.add(roleId);
  const parent = contact?.parentcustomerid ?? contact?._parentcustomerid_value;
  const parentType =
    parent?.logical_name ?? contact?.['_parentcustomerid_value@Microsoft.Dynamics.CRM.lookuplogicalname'];
  const accountId = authenticated && (!parentType || parentType === 'account') ? id(scalar(parent)) || null : null;
  const roles = [...roleIds].map((roleId) => model.roles.get(roleId)?.name).filter(Boolean);
  const name = authenticated
    ? (contact.fullname ?? [contact.firstname, contact.lastname].filter(Boolean).join(' ')) || contactId
    : 'Anonymous';
  return { authenticated, accountId, name, roles, roleIds };
}

function membershipPortalIdentity(state, model, contactId, contact) {
  const { authenticated, accountId, name, roles, roleIds } = membershipDetails(model, contactId, contact);
  // Web roles of the persona's parent account are reported, not applied (platform-changes.mjs accountWebRoleIds).
  const accountRoles = accountId
    ? accountWebRoleIds(state, accountId).filter((roleId) => model.roles.has(roleId) && !roleIds.has(roleId))
    : [];
  return {
    id: authenticated ? contactId : null,
    contactId: authenticated ? contactId : null,
    accountId,
    name,
    fullname: authenticated ? (contact.fullname ?? '') : null,
    roles,
    roleIds: [...roleIds],
    roleSource: 'memberships',
    diagnostics: [
      ...model.diagnostics,
      ...(contactId && !authenticated
        ? [
            {
              code: 'PERSONA_CONTACT_UNAVAILABLE',
              contactId,
              message: 'The selected local contact is missing or inactive; anonymous permissions apply.',
            },
          ]
        : []),
      ...(accountRoles.length
        ? [
            {
              code: 'PERSONA_ACCOUNT_ROLES_NOT_APPLIED',
              contactId,
              accountId,
              roleIds: accountRoles,
              roles: accountRoles.map((roleId) => model.roles.get(roleId)?.name).filter(Boolean),
              message:
                "Web roles associated with the persona's parent account are not applied, as on a hosted site: an account-linked web role was absent from Liquid user.roles and its Global read granted nothing, 13 and 48 minutes after the association and after a fresh sign-in (hosted session F1). The 2017 Adxstudio portal source gave contacts their parent account's web roles; current Power Pages does not (mirage/docs/dataverse-parity.md, Platform changes).",
            },
          ]
        : []),
    ],
  };
}

function membershipPersonas(model) {
  return Array.from(model.contacts, ([contactId, contact]) => {
    const { authenticated, accountId, name, roles, roleIds } = membershipDetails(model, contactId, contact);
    return { contactId, name, accountId, roles, roleIds: [...roleIds], active: Boolean(authenticated && contactId) };
  });
}

/** The administration views need current memberships and personas, not a new permission tree. */
export function personaModel(portal, state) {
  const model = membershipModel(portal, state);
  const { webRoles, memberships, diagnostics } = model;
  return { webRoles, memberships, diagnostics, personas: membershipPersonas(model) };
}

function exportedPermissions(portal, webRoles) {
  const byRole = new Map(webRoles.map((role) => [role.id, role.name]));
  return (portal.records ?? [])
    .filter((record) => record.kind === 'tablepermission')
    .map((record) => {
      const roleValues = portalField(record, 'entitypermission_webrole', []) ?? [];
      const roleIds = (Array.isArray(roleValues) ? roleValues : [roleValues]).map((value) =>
        id(typeof value === 'object' ? (value.id ?? value.adx_webroleid ?? value.mspp_webroleid) : value),
      );
      const scopeValue = scalar(portalField(record, 'scope'));
      const scope = scopes[scopeValue] ?? 'unresolved';
      return {
        id: id(record.id),
        name: portalRecordName(record) ?? record.id,
        entity: portalField(record, 'entitylogicalname'),
        scope,
        sourceScope: scopeValue,
        ...(scope === 'custom' && { permissionFetchXml: portalField(record, 'permissionfetchxml') }),
        operations: operations.filter(([field]) => truth(portalField(record, field))).map(([, operation]) => operation),
        roles: roleIds.map((roleId) => byRole.get(roleId) ?? roleId),
        roleIds,
        relationshipName: ['contact', 'account', 'parent'].includes(scope)
          ? portalField(record, `${scope}relationship`)
          : undefined,
        parentPermissionId: id(portalField(record, 'parententitypermission')) || null,
        imported: true,
        provenance: {
          type: 'portal-export',
          file: record.file ?? record._file ?? record.source?.path ?? null,
          recordId: record.id,
        },
        enabled: Number(scalar(portalField(record, 'statecode', 0))) !== 1,
      };
    });
}

/**
 * The relationship a permission names: the Solutions' one, else the platform's own (account_parent_account), which every
 * organization has whether or not a selected Solution contains its tables.
 */
export const scopeRelationship = (relationships, name) =>
  relationships[String(name ?? '').toLowerCase()] ?? standardRelationship(name);

function descriptor(rel, permission, target, mappings) {
  return resolveScopedRelationship(rel, permission, target, mappings)?.descriptor ?? null;
}

/**
 * Resolve the relationship a scoped grant names into a join descriptor from the
 * permission's table to `target` (contact, account or the parent permission's table).
 * A many-to-one lookup on the permission's table also yields `field`.
 */
export function resolveScopedRelationship(rel, permission, target, mappings = {}) {
  if (!rel) return null;
  if (rel.type === 'one-to-many') return oneToManyScope(rel, permission, target, mappings);
  if (rel.type === 'many-to-many') return manyToManyScope(rel, permission, target, mappings);
  return null;
}

function oneToManyScope(rel, permission, target, mappings) {
  if (rel.referencingEntity === permission.entity && rel.referencedEntity === target)
    return {
      field: rel.referencingAttribute,
      descriptor: {
        entity: target,
        from: rel.referencingAttribute,
        to: rel.referencedAttribute ?? mappings[target]?.idColumn,
      },
    };
  if (rel.referencedEntity === permission.entity && rel.referencingEntity === target)
    return {
      descriptor: {
        entity: target,
        from: rel.referencedAttribute ?? mappings[permission.entity]?.idColumn,
        to: rel.referencingAttribute,
        many: true,
      },
    };
  return null;
}

function manyToManyScope(rel, permission, target, mappings) {
  const first = rel.entity1 === permission.entity && rel.entity2 === target,
    second = rel.entity2 === permission.entity && rel.entity1 === target;
  if (!first && !second) return null;
  return {
    descriptor: {
      entity: target,
      from: mappings[permission.entity]?.idColumn ?? permission.entity + 'id',
      to: mappings[target]?.idColumn ?? target + 'id',
      intersect: {
        entity: rel.intersectEntity,
        from: first ? rel.attribute1 : rel.attribute2,
        to: first ? rel.attribute2 : rel.attribute1,
      },
    },
  };
}

/** Compile an explicit grant ledger and hierarchy. Unresolved source grants fail closed. */
// The opt-in replay of a Parent-scope permission exported with a parent permission and no relationship name (dec17-portal
// r2-item-parent-ab-1797642739716 norel.a and norel.b: the list read every row, the parent's $expand read its children,
// keyed reads and the lookup bind answered 500 9004010A). Only an enabled exported parent qualifies; a relationship name
// that resolves to nothing stays closed.
function unlinkedParentReplay(rule, parent, observed) {
  return (
    observed?.tablePermissionParentWithoutRelationship === 'unfiltered-collections' &&
    rule.imported === true &&
    rule.scope === 'parent' &&
    !rule.relationshipName &&
    !rule.observedOrphanParent &&
    parent != null &&
    parent.enabled !== false &&
    rule.enabled !== false
  );
}

/**
 * The parent links followed for the web role of a permission that has none, and why they lead to none. `find` returns a
 * permission by its ID.
 */
function missingParentRole(rule, find) {
  const seen = new Set();
  const names = [];
  const answer = (why) => `, and its parent permission ${names.join(', below ')}, ${why}`;
  for (let at = rule; at.parentPermissionId;) {
    const parentId = id(at.parentPermissionId);
    const parent = find(parentId);
    names.push(`'${parent?.name ?? parentId}'`);
    if (!parent) return answer('is not in this portal export');
    if (seen.has(parentId)) return answer('is part of a cycle');
    if (parent.enabled === false && parent.roleIds?.length) return answer('is inactive or closed');
    seen.add(parentId);
    at = parent;
  }
  return answer('has none either');
}
const isResolved = ({ metadataSource, field, relationship, identityRelationship }) =>
  Boolean(metadataSource || field || relationship || identityRelationship);
/**
 * Whether a person switched this permission off, so that it stays off. Mirage closes one with a reason, or before a Solution
 * first resolves its relationship, and opens it again when nothing speaks against it. `switchedOff` marks a decision of the
 * administration, also about a permission that Mirage had closed.
 */
export function isSwitchedOff(rule) {
  if (rule.enabled !== false || rule.switchedOff === true) return rule.enabled === false;
  if (rule.disabledCode) return false;
  if (!rule.imported) return true;
  return !rule.disabledReason && (!['contact', 'account', 'parent'].includes(rule.scope) || isResolved(rule));
}
/** An open permission keeps no earlier reason: with one, a later `enabled: false` would look like a closing by Mirage. */
export function forgetClosing(rule) {
  for (const name of ['switchedOff', 'disabledReason', 'disabledCode', 'disabledReasons']) delete rule[name];
}
/**
 * Whether a permission that is no copy of an exported one still has no relationship for its scope. Only exported ones are
 * checked for it again, so this one must stay closed: a hosted site fails its reads.
 */
const staysUnresolved = (rule) =>
  rule.enabled === false &&
  !rule.imported &&
  rule.disabledCode === 'PERMISSION_RELATIONSHIP_UNRESOLVED' &&
  !isResolved(rule);
/** Opens a permission that Mirage closed, so that every reason is checked again. */
function reopen(rule) {
  forgetClosing(rule);
  if (rule.enabled === false) rule.enabled = true;
}
/**
 * Takes over the decision of an administration edit (`body`, a PATCH with `$remove`) about whether the permission is on.
 * `previous`: the stored permission. The editor sends a permission that Mirage had closed back with the reason of Mirage:
 * that is no decision. Any other reason is one of the person.
 */
export function applyPermissionEdit(value, previous, body) {
  const names = (name) => Object.hasOwn(body, name);
  if (!names('enabled') && !body.$remove?.includes('enabled')) return;
  const own = value.enabled === false && names('disabledReason') ? body.disabledReason : undefined;
  const reasons = [previous?.disabledReason, ...(previous?.disabledReasons ?? [])];
  if (own && previous?.enabled === false && !isSwitchedOff(previous) && reasons.includes(own)) return;
  forgetClosing(value);
  if (value.enabled === false) Object.assign(value, { switchedOff: true }, own && { disabledReason: own });
}
const union = (...lists) => [...new Set(lists.flatMap((list) => list ?? []).map(id))];

// The column permission profiles of `portal` that leave the setting for all columns empty.
const inheritedColumnDefaults = (portal) =>
  (portal.records ?? [])
    .filter(
      (record) =>
        Number(portalField(record, 'statecode', 0)) !== 1 &&
        portalField(record, 'tablename') &&
        portalField(record, 'columnpermissionprofile_webrole') &&
        portalField(record, 'allcolumnpermissions') == null,
    )
    .map((record) => ({
      code: 'COLUMN_PERMISSION_DEFAULT_INHERITED',
      id: record.id,
      entity: portalField(record, 'tablename'),
      file: record.file ?? record._file ?? record.source?.path ?? null,
      message:
        'The optional All Column Permissions setting is empty. Unspecified columns retain table-level operations; explicit child-column restrictions and Web API enabled fields still apply.',
    }));

// Repeated source links can produce duplicate paths in a site's generated filter. Keep the original
// permission semantics: only a capture can establish which privileges the site's mapped role holds.
function repeatedReadLinks(permissions, byId, diagnostics) {
  const repeated = [];
  for (const rule of permissions) {
    if (rule.enabled === false || rule.scope !== 'parent' || !grantsRight(rule, 'read')) continue;
    const parent = byId.get(id(rule.parentPermissionId));
    const roleIds = rule.ownRoleIds?.filter((roleId) => parent?.roleIds?.includes(roleId));
    if (roleIds?.length) repeated.push({ id: rule.id, entity: rule.entity, roleIds });
  }
  if (repeated.length)
    diagnostics.push({
      code: 'PERMISSION_REPEATED_WEB_ROLE_LINKS',
      severity: 'warning',
      repeated,
      message:
        `${repeated.length} child Read permission(s) explicitly link a web role also held by the parent permission. ` +
        'Check the mapped role for duplicate record filter paths and missing Read privileges. Record any confirmed differences in observed.enhancedReadGrants.',
    });
}

export function buildPermissionModel(
  portal = requiredArgument('buildPermissionModel(portal, state)', 'a portal (the importPortal result)'),
  state = requiredArgument('buildPermissionModel(portal, state)', 'a runtime state'),
  {
    relationships = {},
    source = state.simulator?.permissionSource ?? 'configured',
    shared = false,
    observed = portal.observed ?? {},
    webRoles,
    ...unknown
  } = {},
) {
  assertKnownOptions('buildPermissionModel(portal, state, options)', unknown, [
    'relationships',
    'source',
    'shared',
    'observed',
    'webRoles',
  ]);
  if (!['configured', 'exported', 'combined'].includes(source)) throw new Error('Unknown permissionSource.');
  const identityModel = membershipModel(portal, state),
    configured = clone(configuredRules(state).filter((rule) => !isDatasetPermission(rule))),
    exported = exportedPermissions(portal, identityModel.webRoles);
  const existing = new Map(configured.filter((rule) => rule.imported).map((rule) => [id(rule.id), rule]));
  const permissions =
    source === 'configured'
      ? configured
      : exported
          .filter((rule) => rule.enabled)
          .map((rule) => {
            const merged = { ...existing.get(rule.id), ...rule };
            // Recompile source grants rather than retaining a previous runtime
            // failure reason after metadata/role associations were repaired.
            forgetClosing(merged);
            delete merged.ownRoleIds;
            delete merged.unresolvedRoleIds;
            delete merged.inheritedRoles;
            // The scope comes from the export: a stored unlinked-parent replay marker would turn a permission the source
            // now exports with another scope back into Parent scope (dec17-portal r9-spare-norel-ab-1797675539190: the
            // restored Global permission read as Parent scope after a restart on the state of the Parent-scope phase).
            delete merged.observedUnlinkedParent;
            delete merged.withoutWebRole;
            return merged;
          });
  if (source === 'combined')
    permissions.push(
      ...configured
        .filter((rule) => !rule.imported)
        .map((rule) => ({
          ...rule,
          provenance: rule.provenance ?? { type: 'local-configuration' },
        })),
    );
  // Compile only the opted-in slice grants for this website. The ordinary local rules still obey permissionSource.
  addDatasetPermissions(permissions, portal, state, shared);
  const byId = new Map(permissions.map((rule) => [id(rule.id), rule])),
    sourceDefinitions = new Map(exported.map((rule) => [rule.id, rule])),
    inactiveSourceParents = new Map(
      [...sourceDefinitions.values()].filter((rule) => rule.enabled === false).map((rule) => [rule.id, rule]),
    ),
    diagnostics = [...identityModel.diagnostics, ...inheritedColumnDefaults(portal)],
    switchedOff = new Set(permissions.filter(isSwitchedOff)),
    closed = new Set(),
    visiting = new Set(),
    visited = new Set();
  permissions.filter((rule) => !switchedOff.has(rule) && !staysUnresolved(rule)).forEach(reopen);
  // The first reason is the root cause; later checks add context without hiding it.
  const disable = (rule, code, message, details = {}) => {
    closed.add(rule);
    if (switchedOff.has(rule)) {
      diagnostics.push({ code, id: rule.id, entity: rule.entity, ...details, message });
      return;
    }
    if (rule.enabled === false && rule.disabledReason && rule.disabledCode) {
      rule.disabledReasons ??= [rule.disabledReason];
      if (!rule.disabledReasons.includes(message)) rule.disabledReasons.push(message);
      return;
    }
    rule.enabled = false;
    rule.disabledReason = message;
    rule.disabledCode = code;
    diagnostics.push({ code, id: rule.id, entity: rule.entity, ...details, message });
  };
  applyLocalRoles(permissions, {
    own: identityModel.webRoles,
    webRoles: webRoles ?? identityModel.webRoles,
    disable,
    diagnostics,
  });
  const enhancedAuthorization =
    Number(scalar(portalField(portal.website ?? {}, 'enhancedauthorization'))) === CUSTOM_ACCESS_ENABLED_STATE;
  // The web roles linked to a child itself. The roles of its parent, which it can hold too, are not among them.
  const ownRoleLinks = (rule) => {
    const exportedIds = sourceDefinitions.get(id(rule.id))?.roleIds ?? [];
    // A missing web role counts only while the export still gives it to the permission.
    const missing = union(rule.unresolvedRoleIds).filter((roleId) => exportedIds.includes(roleId));
    return union(rule.ownRoleIds ?? (rule.inheritedRoles ? [] : rule.roleIds), missing).filter(Boolean);
  };
  // Only the web roles that the export gives the child itself count, not those a local copy inherited.
  const ownExportedRoles = (rule) => {
    const local = new Set(rule.ownRoleIds);
    return (sourceDefinitions.get(rule.id)?.roleIds ?? []).filter(
      (roleId) => identityModel.roles.has(roleId) && local.has(roleId),
    );
  };
  // What the export's inactive permissions do to the permissions below them (inactive-parent.mjs), by permission.
  const belowInactive = new Map();
  /** The permissions above this one in the export, the nearest first. */
  const exportedAncestors = (rule) => {
    const found = [];
    for (let current = rule; current?.scope === 'parent' && !found.includes(current);) {
      current = sourceDefinitions.get(id(current.parentPermissionId));
      if (current && !found.includes(current)) found.push(current);
      else break;
    }
    return found;
  };
  const compileBelowInactive = (rule, parent) => {
    const found = belowInactive.get(parent) ?? null;
    // A later check can have closed the parent permission.
    const above = found && { ...found, open: found.open && parent.enabled !== false };
    const relationship = scopeRelationship(relationships, rule.relationshipName);
    const ownRoleIds = ownExportedRoles(rule);
    const switchedOffInExport = above?.inactive ?? parent;
    if (!above) {
      // Kept with the permission: the inactive ones are not in the list (liquidJoinPermissions).
      const roleIds = union(...[parent, ...exportedAncestors(parent)].map((other) => other.roleIds)).filter((roleId) =>
        identityModel.roles.has(roleId),
      );
      const roles = roleIds.map((roleId) => identityModel.roles.get(roleId).name);
      rule.inactiveSourceParent = { scope: parent.scope, roleIds, roles };
    }
    const access = accessBelowInactive({
      rule,
      parent,
      above,
      inactive: switchedOffInExport,
      higher: exportedAncestors(switchedOffInExport),
      ownRoleIds,
      relationship,
      anonymousRole: identityModel.webRoles.find((role) => role.anonymous && ownRoleIds.includes(role.id))?.name,
      anonymousReads: observed?.anonymousDataAccess !== 'blocked',
      enhancedAuthorization,
      setting: observed?.tablePermissionOrphans,
      switchedOff: switchedOff.has(rule),
      closed: closed.has(rule),
    });
    belowInactive.set(rule, access);
    const { open, inactive, recorded, formOnly, message } = access;
    const details = {
      severity: 'warning',
      file: sourceDefinitions.get(rule.id)?.provenance.file ?? null,
      permission: rule.name ?? rule.id,
      parentPermissionId: id(rule.parentPermissionId),
      inactiveParent: inactive.name,
    };
    const closedCode = above ? 'PERMISSION_PARENT_DISABLED' : 'PERMISSION_PARENT_MISSING';
    if (!open) {
      disable(rule, closedCode, message, details);
      return { open: false };
    }
    if (above) {
      rule.observedOrphanAncestor = { permissionId: inactive.id, ...(recorded && { recorded }) };
      if (above.depth === 1 && relationship.type === 'one-to-many' && relationship.referencingEntity === rule.entity)
        rule.observedOrphanAncestor.field = relationship.referencingAttribute;
    } else {
      delete rule.inheritedRoles;
      rule.roleIds = ownRoleIds;
      rule.roles = ownRoleIds.map((roleId) => identityModel.roles.get(roleId).name);
      rule.observedOrphanParent = {
        parentPermissionId: parent.id,
        source: 'inactive-exported-parent',
        ...(recorded && { recorded }),
      };
    }
    access.finding = {
      code: formOnly ? closedCode : 'PERMISSION_OBSERVED_ORPHAN_UNRESTRICTED',
      id: rule.id,
      entity: rule.entity,
      ...details,
      message,
    };
    return { open: true };
  };
  // Child (parent-scope) grants inherit their parent's roles (Microsoft: "These roles are
  // inherited from the parent table permission").
  // settings.childPermissionRoles = "intersect" keeps only roles also on the parent.
  const childRoleMode = state.settings?.childPermissionRoles === 'intersect' ? 'intersect' : 'inherit';
  // An exported permission of another scope with a parent permission and no web role of its own takes the web roles of its
  // parent, and keeps its own scope and rights (recorded 2026-12-31 for a Global one, two runs, standard authorization).
  const takesParentRoles = (rule) =>
    rule.scope !== 'parent' && Boolean(rule.parentPermissionId) && !ownRoleLinks(rule).length;
  const takeParentRoles = (rule) => {
    const parent = byId.get(id(rule.parentPermissionId));
    if (parent) compile(parent);
    const roleIds = parent && parent.enabled !== false ? (parent.roleIds ?? []) : [];
    rule.ownRoleIds = [];
    rule.roleIds = [...roleIds];
    rule.roles = roleIds.map((roleId) => identityModel.roles.get(roleId)?.name ?? roleId);
    if (roleIds.length) rule.inheritedRoles = true;
    else delete rule.inheritedRoles;
  };
  // The web roles that an earlier compilation took from a parent permission are none of its own. Each compilation works
  // them out again, so a permission whose parent link is gone keeps only its own.
  const forgetParentRoles = (rule) => {
    if (!rule.inheritedRoles && !Array.isArray(rule.ownRoleIds)) return;
    rule.roleIds = ownRoleLinks(rule);
    rule.roles = rule.roleIds.map((roleId) => identityModel.roles.get(roleId)?.name ?? roleId);
    delete rule.ownRoleIds;
    delete rule.inheritedRoles;
  };
  const missingRoleReason = (rule) =>
    'No web role is associated with this permission' +
    (rule.parentPermissionId
      ? missingParentRole(rule, (parentId) => byId.get(parentId) ?? sourceDefinitions.get(parentId))
      : '') +
    '; Power Pages requires at least one web role for a table permission to take effect.';
  const counts = new Map();
  for (const rule of permissions) counts.set(id(rule.id), (counts.get(id(rule.id)) ?? 0) + 1);
  for (const rule of permissions)
    if (counts.get(id(rule.id)) > 1)
      disable(
        rule,
        'PERMISSION_ID_AMBIGUOUS',
        'More than one permission source defines this ID. Resolve the conflicting export or local definitions before enabling it.',
      );
  /* NOSONAR: single-pass routine, splitting it would change shared state */ function compile(rule) {
    const key = id(rule.id);
    if (visited.has(key)) return;
    if (visiting.has(key)) {
      disable(rule, 'PERMISSION_PARENT_CYCLE', 'The permission hierarchy contains a cycle.');
      return;
    }
    visiting.add(key);
    rule.id = key;
    delete rule.observedOrphanParent;
    delete rule.observedOrphanAncestor;
    delete rule.inactiveSourceParent;
    if (rule.withoutWebRole) delete rule.withoutWebRole;
    // A recompile starts from the exported Parent scope again.
    if (rule.observedUnlinkedParent) {
      rule.scope = 'parent';
      delete rule.observedUnlinkedParent;
    }
    if (rule.imported && !Array.isArray(rule.roleIds)) {
      rule.roleIds = (rule.roles ?? []).flatMap((name) => {
        const matches = identityModel.webRoles.filter((role) => role.name === name);
        return matches.length === 1 ? [matches[0].id] : [];
      });
      // Its names are lost below; later starts must still know that it had one.
      if (rule.roles?.length && !rule.roleIds.length) rule.withoutWebRole = false;
      // A new copy names its web roles. One that is inactive at the first start is known from the export.
      rule.unresolvedRoleIds = (sourceDefinitions.get(key)?.roleIds ?? []).filter(
        (roleId) => !identityModel.roles.has(roleId),
      );
    }
    if (!rule.imported && rule.scope === 'parent') {
      const parent = byId.get(id(rule.parentPermissionId));
      if (!parent)
        disable(
          rule,
          'PERMISSION_PARENT_MISSING',
          'A local parent grant must reference an existing parent permission.',
        );
      else {
        compile(parent);
        if (parent.enabled === false)
          disable(rule, 'PERMISSION_PARENT_DISABLED', 'The parent permission is disabled or unresolved.');
        else if (parent.scope === 'custom')
          disable(
            rule,
            'PERMISSION_CUSTOM_ACCESS_CHILD_UNSUPPORTED',
            'A child permission rooted in Custom Access requires separate qualification.',
          );
        if (!rule.roles?.length) {
          rule.roles = clone(parent.roles ?? []);
          rule.inheritedRoles = true;
        }
        if (
          !rule.relationship?.entity ||
          !rule.relationship.from ||
          !rule.relationship.to ||
          rule.relationship.entity !== parent.entity
        )
          disable(
            rule,
            'PERMISSION_RELATIONSHIP_UNRESOLVED',
            'The local child relationship must connect to its parent permission table.',
          );
      }
    }
    if (rule.imported) {
      if (rule.scope === 'unresolved' || !rule.entity)
        disable(
          rule,
          'PERMISSION_UNRESOLVED',
          rule.scope === 'unresolved'
            ? `The exported scope '${rule.sourceScope ?? 'missing'}' is not supported by the local permission evaluator. Version-specific Custom Access and other unknown scopes require qualification.`
            : 'The source permission has no supported table.',
        );
      if (rule.scope === 'custom') {
        const original = sourceDefinitions.get(id(rule.id));
        if (Number(scalar(portalField(portal.website ?? {}, 'enhancedauthorization'))) !== CUSTOM_ACCESS_ENABLED_STATE)
          disable(
            rule,
            'PERMISSION_CUSTOM_ACCESS_REQUIRES_ENABLED_AUTHORIZATION',
            'Custom Access requires enabled enhanced authorization.',
          );
        else if (original?.scope !== 'custom')
          disable(rule, 'PERMISSION_CUSTOM_ACCESS_SOURCE_UNRESOLVED', 'Custom Access requires an exported permission.');
        else {
          rule.permissionFetchXml = original.permissionFetchXml;
          try {
            const filter = customTablePermissionFilter(rule.permissionFetchXml, rule.entity);
            compileCustomTablePermission(filter, {
              table: rule.entity,
              definition: (attribute) => customTablePermissionDefinition(state.mappings?.[rule.entity], attribute),
            });
          } catch (error) {
            disable(rule, 'PERMISSION_CUSTOM_ACCESS_FILTER_UNSUPPORTED', error.message);
            const dropped = error.details?.hostedJoinDropped;
            // Security decision: Mirage keeps the refusal; the live site would widen access (session F1, AUTH-02e).
            if (dropped)
              diagnostics.push({
                code: 'PERMISSION_CUSTOM_ACCESS_HOSTED_JOIN_DROPPED',
                severity: 'warning',
                id: rule.id,
                entity: rule.entity,
                hostedGrants: dropped.grants,
                message:
                  dropped.grants === 'every-row'
                    ? `Custom Access permission '${rule.name ?? rule.id}' filters ${rule.entity} only through link-entity joins. A hosted Power Pages site drops the joins and generates an empty record filter, so the live site grants this permission's privileges on every ${rule.entity} row; Mirage refuses the permission instead. Move the predicate onto ${rule.entity} columns.`
                    : `Custom Access permission '${rule.name ?? rule.id}' combines a root filter with link-entity joins on ${rule.entity}. A hosted Power Pages site drops the joins and keeps only the root filter, so the live site grants this permission on every row the root filter matches; Mirage refuses the permission instead. Move the linked predicate onto ${rule.entity} columns.`,
              });
          }
        }
      }
      // Web-role associations are alternative grants. An unavailable role
      // cannot authorize anyone, but must not revoke another exact source ID.
      const inheritsRoles = takesParentRoles(rule);
      if (inheritsRoles) takeParentRoles(rule);
      else forgetParentRoles(rule);
      const assignedRoles = rule.roles ?? [],
        // The missing web roles stay known, so that they count again when they are back.
        assignedIds = rule.scope === 'parent' ? union(rule.roleIds) : union(rule.roleIds, rule.unresolvedRoleIds),
        linkedIds = rule.scope === 'parent' || inheritsRoles ? ownRoleLinks(rule) : assignedIds,
        unresolvedIds = linkedIds.filter((roleId) => !identityModel.roles.has(roleId));
      // Configured states keep the source links of a child in ownRoleIds across recompiles, also those to missing roles:
      // a child whose web roles are all missing is not one without web roles.
      if (rule.scope === 'parent') rule.ownRoleIds = linkedIds;
      rule.roleIds = assignedIds.filter((roleId) => identityModel.roles.has(roleId));
      rule.unresolvedRoleIds = unresolvedIds;
      // Neither the export nor the state gives it a web role of its own (liquidJoinPermissions).
      if (rule.withoutWebRole !== false && !linkedIds.length && sourceDefinitions.get(key)?.roleIds?.length === 0)
        rule.withoutWebRole = true;
      if (unresolvedIds.length)
        diagnostics.push({
          code: 'PERMISSION_ROLE_ID_UNRESOLVED',
          id: rule.id,
          entity: rule.entity,
          roleIds: unresolvedIds,
          message:
            'These source web-role IDs are absent or inactive and cannot grant access: ' +
            unresolvedIds.join(', ') +
            '. Other exact active source role associations remain eligible.',
        });
      rule.roles = rule.roleIds.map((roleId) => identityModel.roles.get(roleId).name);
      if (assignedRoles.length && !rule.roleIds.length && rule.scope !== 'parent')
        disable(
          rule,
          'PERMISSION_ROLE_ID_UNRESOLVED',
          'The imported grant does not resolve to exact active exported web-role IDs.',
        );
      let parent = rule.scope === 'parent' ? byId.get(id(rule.parentPermissionId)) : null;
      if (rule.scope === 'parent') {
        const parentId = id(rule.parentPermissionId);
        // Only an exact inactive exported permission qualifies; a missing export, an unknown relationship and a cycle stay
        // closed.
        const inactive = parent ? null : inactiveSourceParents.get(parentId);
        if (parent) compile(parent);
        const below = inactive || belowInactive.has(parent) ? compileBelowInactive(rule, parent ?? inactive) : null;
        // The finding gives the reason.
        if (inactive || below?.open === false) parent ??= inactive;
        else if (!parent)
          disable(rule, 'PERMISSION_PARENT_MISSING', missingParentReason(rule, sourceDefinitions.has(parentId)));
        else if (parent.enabled === false)
          disable(rule, 'PERMISSION_PARENT_DISABLED', 'The source parent permission is disabled or unresolved.');
        else if (parent.scope === 'custom')
          disable(
            rule,
            'PERMISSION_CUSTOM_ACCESS_CHILD_UNSUPPORTED',
            'A child permission rooted in Custom Access requires separate qualification.',
          );
        else {
          const own = linkedIds.filter((roleId) => identityModel.roles.has(roleId)),
            inherited = parent.roleIds ?? [];
          const outside = own.filter((role) => !inherited.includes(role));
          const effective =
            childRoleMode === 'intersect' && linkedIds.length
              ? own.filter((role) => inherited.includes(role))
              : [...inherited];
          if (outside.length)
            diagnostics.push({
              code: 'PERMISSION_CHILD_ROLE_NOT_ON_PARENT',
              id: rule.id,
              entity: rule.entity,
              roleIds: outside,
              message:
                "One or more roles applied to this child permission aren't available to its parent table permission; they cannot grant access through the parent: " +
                outside.map((role) => identityModel.roles.get(role)?.name ?? role).join(', '),
            });
          if (childRoleMode === 'inherit' && own.length && (outside.length || own.length !== inherited.length))
            diagnostics.push({
              code: 'PERMISSION_CHILD_ROLES_INHERITED',
              id: rule.id,
              entity: rule.entity,
              ownRoleIds: own,
              message:
                "Child permission roles are inherited from the parent permission; this child's own web-role links do not narrow access. Set settings.childPermissionRoles to 'intersect' to evaluate only roles shared with the parent.",
            });
          rule.roleIds = effective;
          rule.roles = effective.map((role) => identityModel.roles.get(role)?.name ?? role);
          rule.inheritedRoles = childRoleMode === 'inherit' || !linkedIds.length;
          if (!effective.length)
            disable(
              rule,
              'PERMISSION_CHILD_ROLES_UNAVAILABLE',
              "None of this child permission's web roles is available to its parent permission.",
            );
        }
      }
      // Without its parent permission a relationship cannot be checked, and the reason above says so.
      if (['contact', 'account'].includes(rule.scope) || parent) {
        if (source !== 'configured' && rule.userConfigured !== true) {
          delete rule.field;
          delete rule.relationship;
          delete rule.identityRelationship;
          delete rule.metadataSource;
        }
        const target = parent?.entity ?? (rule.scope === 'account' ? 'account' : 'contact');
        const rel = scopeRelationship(relationships, rule.relationshipName);
        let resolved = descriptor(rel, rule, target, state.mappings ?? {});
        if (
          !resolved?.entity ||
          !resolved.from ||
          !resolved.to ||
          (resolved.intersect && (!resolved.intersect.entity || !resolved.intersect.from || !resolved.intersect.to))
        )
          resolved = null;
        if (resolved) {
          if (rule.scope === 'parent') rule.relationship = resolved;
          else if (rel.type === 'one-to-many' && rel.referencingEntity === rule.entity)
            rule.field = rel.referencingAttribute;
          else rule.identityRelationship = resolved;
          rule.metadataSource = rel.source;
          if (rule.observedOrphanParent) rule.observedOrphanParent.field = resolved.from;
        }
        const identityRelationship = rule.identityRelationship;
        if (unlinkedParentReplay(rule, parent, observed)) {
          // observed.tablePermissionParentWithoutRelationship unfiltered-collections: a Parent-scope grant whose export
          // names a parent permission but no relationship is no row filter. Collection reads (lists, $expand) read every
          // row of the table; a single-row read or write fails (webapi-handler assertUnlinkedParentGrant).
          rule.scope = 'global';
          rule.observedUnlinkedParent = { parentPermissionId: parent.id };
          diagnostics.push({
            code: 'PERMISSION_OBSERVED_UNLINKED_PARENT',
            id: rule.id,
            entity: rule.entity,
            parentPermissionId: parent.id,
            message:
              'The evidence-backed unlinked-parent profile reproduces native access broadening: a Parent-scope permission without a relationship reads every row in collections, and a single-row read or update fails with 500.',
          });
        } else if (
          rule.scope === 'parent'
            ? !rule.relationship?.entity || !rule.relationship.from || !rule.relationship.to
            : !rule.field && (!identityRelationship?.entity || !identityRelationship.from || !identityRelationship.to)
        ) {
          let message;
          if (!rule.relationshipName) message = 'The exported permission has no relationship name for its scope.';
          else if (!rel)
            message = `No selected solution layer or documented Dataverse relationship defines '${rule.relationshipName}'.`;
          else
            message = `Relationship '${rel.schemaName ?? rule.relationshipName}' does not connect '${rule.entity}' to '${target}'.`;
          disable(rule, 'PERMISSION_RELATIONSHIP_UNRESOLVED', message);
        }
      }
      if (!rule.roles?.length) disable(rule, 'PERMISSION_ROOT_ROLE_MISSING', missingRoleReason(rule));
    }
    // A check after the one of the inactive parent can still close the permission: only now is it known to be open.
    const opened = belowInactive.get(rule)?.finding;
    if (opened && rule.enabled !== false) diagnostics.push(opened);
    visiting.delete(key);
    visited.add(key);
  }
  for (const rule of permissions) compile(rule);
  if (enhancedAuthorization) repeatedReadLinks(permissions, byId, diagnostics);
  // Only now is it known which of the other permissions are open.
  const anonymousRoleIds = new Set(identityModel.webRoles.filter((role) => role.anonymous).map((role) => role.id));
  for (const [rule, { effect, finding }] of belowInactive)
    if (finding && effect === 'all') finding.message += besideOthers(rule, permissions, anonymousRoleIds);
  const tree = permissions.map((rule) => ({
    id: rule.id,
    parentId: rule.scope === 'parent' || rule.ownRoleIds?.length === 0 ? rule.parentPermissionId : null,
    name: rule.name ?? rule.entity,
    entity: rule.entity,
    scope: rule.scope,
    roles: rule.roles ?? [],
    operations: (rule.operations ?? []).filter((operation) => grantsRight(rule, operation)),
    enabled: rule.enabled !== false,
    inheritedRoles: Boolean(rule.inheritedRoles),
    ...(rule.observedOrphanParent ? { observedOrphanParent: clone(rule.observedOrphanParent) } : {}),
    ...(rule.observedOrphanAncestor ? { observedOrphanAncestor: clone(rule.observedOrphanAncestor) } : {}),
    ...(rule.ownRoleIds?.length ? { ownRoleIds: rule.ownRoleIds } : {}),
    relationshipName: rule.relationshipName,
    disabledReason: rule.disabledReason,
    ...(rule.disabledCode ? { disabledCode: rule.disabledCode } : {}),
    ...(rule.disabledReasons?.length > 1 ? { disabledReasons: rule.disabledReasons } : {}),
    provenance: rule.provenance ?? (rule.imported ? { type: 'portal-export' } : { type: 'local-configuration' }),
  }));
  return {
    source,
    permissions,
    tree,
    webRoles: identityModel.webRoles,
    memberships: identityModel.memberships,
    personas: membershipPersonas(identityModel),
    diagnostics,
    settings: { associationPermissions: associationMode(source, state, permissions) },
  };
}

/** The warnings of `mirage inspect` about exported permissions below an inactive parent permission, each with its file. */
export function inactiveParentFindings(portal, { mappings, relationships }) {
  const state = { mappings, tables: {}, permissions: [], settings: {}, simulator: {} };
  return buildPermissionModel(portal, state, { relationships, source: 'exported' }).diagnostics.filter(
    (finding) => finding.inactiveParent,
  );
}

/**
 * The portal always checks Append/Append To: grants from a portal export enforce them unless a configured model
 * explicitly asks for compatibility; only locally authored grants default to compatibility.
 */
function associationMode(source, state, permissions) {
  if (source !== 'configured') return 'enforce';
  const configured = state.settings?.associationPermissions;
  if (configured !== undefined) return configured;
  return permissions.some((rule) => rule.imported === true) ? 'enforce' : 'compatibility';
}

/**
 * The table permissions that each give a signed-in contact every one of `rights` on a table. For an answer that is recorded
 * only for a visitor with these rights: with fewer, or without a sign-in, there is none.
 */
export function grantsOfEvery(store, entity, rights, identity = {}) {
  if (!identity.contactId) return [];
  const [first, ...others] = rights.map((right) => store.rules(entity, right, identity));
  return first.filter((grant) => others.every((grants) => grants.includes(grant)));
}

/** The table permission that a Parent scope permission is below, or null. */
export function parentGrant(store, grant) {
  const id = String(grant.parentPermissionId ?? grant.parentId ?? '').toLowerCase();
  const found = permissionRules(store).find((item) => String(item.id).toLowerCase() === id);
  return found && found.enabled !== false ? found : null;
}

/**
 * Power Pages document control permissions (Learn, configure/manage-sharepoint-documents, step 5): the parent table
 * permission needs Read and Append To (Write to upload); the child permission on Document Location needs Read to list,
 * Create, Write and Append to upload, and Delete to delete. `location` is the record's active document location, or null
 * before the first upload creates it (the child permission is then tested against that prospective location).
 * Returns { list, upload, delete } for `identity` through the store's table-permission evaluation.
 */
export function portalDocumentAccess(store, { entity, row, location = null }, identity = {}) {
  const LOCATION = 'sharepointdocumentlocation';
  const mapping = store.resolveMapping(entity);
  const child = location ?? {
    regardingobjectid: { id: row?.[mapping.idColumn], logical_name: mapping.logicalName },
    statecode: 0,
  };
  const can = (logical, operation, target) => Boolean(target) && store.allowed(logical, operation, target, identity);
  const parent = can(mapping.logicalName, 'read', row) && can(mapping.logicalName, 'appendTo', row);
  return {
    list: parent && can(LOCATION, 'read', child),
    upload:
      parent &&
      can(mapping.logicalName, 'update', row) &&
      ['create', 'update', 'append'].every((operation) => can(LOCATION, operation, child)),
    delete: parent && can(LOCATION, 'delete', child),
  };
}
