// The shape of a table permission that a person, an imported state, a preset or a dataset brings. Compiling reads the fields
// before the store validates the state (data.mjs), so a field of another shape is refused first and nothing is written.
import { DataError } from './data-error.mjs';

export const PERMISSION_OPERATIONS = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
const PERMISSION_SCOPES = ['global', 'contact', 'account', 'self', 'parent', 'custom'];
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string';
const optional = (value, check) => value == null || check(value);
const texts = {
  expected: 'a list of text',
  check: (value) => Array.isArray(value) && value.every(isText),
};
const text = { expected: 'text', check: isText };
const flag = { expected: 'true or false', check: (value) => typeof value === 'boolean' };
const object = { expected: 'an object', check: isObject };
// An export can hold a number as a name, and a lookup object as the parent permission.
const label = { expected: 'text', check: (value) => isText(value) || typeof value === 'number' };
const reference = { expected: 'the ID of a permission', check: (value) => isText(value) || isText(value?.id) };
const namesOf = (names) => (value) => names.every((name) => optional(value[name], isText));
const join = {
  expected: 'an object with the names entity, from and to',
  check: (value) =>
    isObject(value) &&
    namesOf(['entity', 'from', 'to'])(value) &&
    optional(value.many, flag.check) &&
    optional(value.intersect, (intersect) => isObject(intersect) && namesOf(['entity', 'from', 'to'])(intersect)),
};
const FIELDS = {
  entity: text,
  name: label,
  operations: texts,
  roles: texts,
  roleIds: texts,
  ownRoleIds: texts,
  unresolvedRoleIds: texts,
  disabledReasons: texts,
  enabled: flag,
  imported: flag,
  inheritedRoles: flag,
  switchedOff: flag,
  userConfigured: flag,
  withoutWebRole: flag,
  field: text,
  relationshipName: text,
  websiteId: text,
  permissionFetchXml: text,
  disabledReason: text,
  disabledCode: text,
  parentPermissionId: reference,
  relationship: join,
  identityRelationship: join,
  provenance: object,
  observedOrphanParent: object,
  observedOrphanAncestor: object,
  observedUnlinkedParent: object,
  inactiveSourceParent: object,
};
const refusal = (message, parameter) => Object.assign(new DataError(message), { parameter });

/** Refuses (400) a permission with a field of another shape, or an unknown scope or operation. `null` means absent. */
export function assertPermissionShape(rule, where = '') {
  if (!isObject(rule)) throw refusal(`A permission must be an object${where}.`, 'permissions');
  for (const [name, { expected, check }] of Object.entries(FIELDS))
    if (!optional(rule[name], check)) throw refusal(`Permission ${name} must be ${expected}${where}.`, name);
  // `unresolved` is the scope of a closed copy whose exported scope Mirage does not know.
  const scopes = rule.enabled === false ? [...PERMISSION_SCOPES, 'unresolved'] : PERMISSION_SCOPES;
  if (!optional(rule.scope, (scope) => scopes.includes(scope)))
    throw refusal(
      `Permission scope must be one of ${PERMISSION_SCOPES.join(', ')}${where}: ${JSON.stringify(rule.scope)}.`,
      'scope',
    );
  const unknown = (rule.operations ?? []).find((operation) => !PERMISSION_OPERATIONS.includes(operation));
  if (unknown !== undefined)
    throw refusal(
      `Permission operations can be ${PERMISSION_OPERATIONS.join(', ')}${where}: ${JSON.stringify(unknown)}.`,
      'operations',
    );
}

/** Checks a whole list and names the permission that is refused. `source` says where the list comes from. */
export function assertPermissionList(permissions, source) {
  if (permissions == null) return;
  if (!Array.isArray(permissions)) throw refusal(`The permissions of ${source} must be a list.`, 'permissions');
  permissions.forEach((rule, index) => {
    const name = isObject(rule) && isText(rule.id) ? JSON.stringify(rule.id) : index + 1;
    assertPermissionShape(rule, ` (permission ${name} of ${source})`);
  });
}

/** Every permission list of a state that is about to replace the current one. */
export function assertStatePermissions(state) {
  assertPermissionList(state.permissions, 'the state');
  assertPermissionList(state.configuredPermissions, 'the state');
  for (const [id, slice] of Object.entries(state.datasetPermissions ?? {}))
    assertPermissionList(slice?.permissions, `the dataset ${id}`);
}

/** The lists that assertStatePermissions checked. */
export const statePermissionLists = (state) =>
  [
    state.permissions,
    state.configuredPermissions,
    ...Object.values(state.datasetPermissions ?? {}).map((slice) => slice?.permissions),
  ].filter(Boolean);
