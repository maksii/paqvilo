import { emptyState } from './state-import.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';
import { activePermissions, portalField as field, portalRecordName, webRoleParent } from './portal-field.mjs';
import { applyPlatformConfig } from './platform-config.mjs';
import { bootstrapPresetLibrary } from './presets.mjs';
import { TABLE_NAME, addReferencedTables } from './referenced-tables.mjs';

function addImportedPermission(record, { active, roles, permissions, importDiagnostics }) {
  const entity = field(record, 'entitylogicalname');
  if (!entity || !TABLE_NAME.test(entity)) {
    importDiagnostics.push({
      code: 'PERMISSION_ENTITY_UNRESOLVED',
      id: record.id,
      message: 'Exported table permission has no valid entity logical name and cannot be activated.',
    });
    return;
  }
  const scope = {
    756150000: 'global',
    756150001: 'contact',
    756150002: 'account',
    756150003: 'parent',
    756150004: 'self',
  }[field(record, 'scope')];
  const relationshipName = field(
    record,
    'contactrelationship',
    field(record, 'accountrelationship', field(record, 'parentrelationship')),
  );
  const exportedRoles = field(record, 'entitypermission_webrole', []) || [];
  const roleIds = Array.isArray(exportedRoles) ? exportedRoles : [exportedRoles];
  const resolvedRoles = roleIds
    .map((value) => (typeof value === 'object' ? (value.id ?? value.adx_webroleid ?? value.mspp_webroleid) : value))
    .filter(Boolean)
    .map((id) => roles.get(String(id).replace(/[{}]/g, '').toLowerCase()) || id);
  const unresolved = !scope || ['contact', 'account', 'parent'].includes(scope) || !resolvedRoles.length;
  let disabledReason = null,
    resolvedAtStart = false;
  if (!scope) disabledReason = 'The exported permission scope is unknown.';
  else if (['contact', 'account', 'parent'].includes(scope))
    disabledReason =
      'The export contains a relationship schema name but does not contain its Dataverse from/to column mapping. Configure field or relationship before enabling.';
  else if (!resolvedRoles.length) {
    // The permission model gives it the web roles of its parent permission (permissions.mjs takeParentRoles).
    const parent = webRoleParent(record, active);
    resolvedAtStart = parent !== null;
    disabledReason = parent
      ? `It has no web role of its own and takes those of its parent permission '${portalRecordName(parent) ?? parent.id}' once that one is open.`
      : 'No associated web role was exported; granting all users would broaden access.';
  }
  const permission = {
    id: record.id || field(record, 'entitypermissionid'),
    name: portalRecordName(record) ?? '',
    entity,
    roles: resolvedRoles,
    operations: [
      ['read', 'read'],
      ['create', 'create'],
      ['write', 'update'],
      ['delete', 'delete'],
      ['append', 'append'],
      ['appendto', 'appendTo'],
    ]
      .filter(([source]) => field(record, source, false) === true || field(record, source, false) === 1)
      .map(([, operation]) => operation),
    scope: scope || 'unresolved',
    enabled: !unresolved,
    relationshipName,
    parentPermissionId: field(record, 'parententitypermission'),
    imported: true,
    ...(disabledReason ? { disabledReason } : {}),
  };
  permissions.push(permission);
  if (unresolved && !resolvedAtStart)
    importDiagnostics.push({
      code: 'PERMISSION_MAPPING_REQUIRED',
      id: permission.id,
      entity,
      message: disabledReason,
    });
}

const roleNames = (portal) => new Map(portal.records.filter((r) => r.kind === 'webrole').map((r) => [r.id, r.name]));

/** The local copies of the exported table permissions, as a new state gets them. */
export function importedPermissions(portal) {
  const permissions = [];
  const active = activePermissions(portal);
  const context = { active, roles: roleNames(portal), permissions, importDiagnostics: [] };
  for (const record of active) addImportedPermission(record, context);
  return permissions;
}

/**
 * Export metadata supplies permissions; table identities come from imported solution
 * layers (`metadata` = importSolutionData result) when available, otherwise from the
 * documented Dataverse catalogue or the entity-set pluralization fallback (inferred).
 */
export function initialState(
  portal = requiredArgument('initialState(portal)', 'a portal (the importPortal result)'),
  { origin, packs, metadata, platform, ...unknown } = {},
) {
  assertKnownOptions('initialState(portal, options)', unknown, ['origin', 'packs', 'metadata', 'platform']);
  const state = emptyState();
  const { mappings, tables, permissions } = state;
  const importDiagnostics = [];
  const roles = roleNames(portal);
  const active = activePermissions(portal);
  for (const record of active) addImportedPermission(record, { active, roles, permissions, importDiagnostics });
  importDiagnostics.push(...addReferencedTables({ mappings, tables }, [portal], metadata));
  const anonymous = portal.records
    .filter((r) => r.kind === 'webrole' && field(r, 'anonymoususersrole', false))
    .map((r) => r.name);
  state.simulator = {
    mode: 'local',
    pageMode: 'local',
    identity: { id: null, name: 'Anonymous', roles: anonymous },
    live: { origin: origin || null, allowWrites: false },
    endpoints: [],
    componentSchemas: {},
    externalAssets: false,
    externalFrameOrigins: [],
    importDiagnostics,
  };
  // Generic empty tables plus every matching data-pack preset (lazy bodies
  // layered over the imported mappings/tables); see lib/presets.mjs.
  state.presets = bootstrapPresetLibrary({
    portal,
    metadata,
    mappings,
    tables,
    ...(packs ? { packs } : {}),
  });
  return applyPlatformConfig(state, platform);
}
