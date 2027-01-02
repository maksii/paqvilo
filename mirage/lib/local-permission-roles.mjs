// The web roles of a local table permission that has `roleIds`. The IDs count for the web roles of a contact, and the names
// in `roles` for web roles chosen by name. An edit keeps the two lists in step (permission-role-edit.mjs). They differ
// once the export gives a web role another name: compiling then grants the rule only to the web roles that both name.
import { DataError } from './data-error.mjs';

const ROLES_CONTRADICT = 'PERMISSION_ROLES_CONTRADICT';
const key = (value) => String(value).replace(/[{}]/g, '').toLowerCase();
const namesOf = (roles) => new Set(roles.map((role) => role.name));
const sameSet = (left, right) => left.size === right.size && [...left].every((entry) => right.has(entry));
const hasRoleIds = (rule) => !rule.imported && Boolean(rule.roleIds?.length);

/**
 * Whether `roles` and `roleIds` name different web roles. `webRoles`: the active ones of every website. A name and an ID that
 * are both unknown can stand for the same inactive web role.
 */
function contradicts(rule, webRoles) {
  const ids = new Set(rule.roleIds.map(key));
  const listed = namesOf(webRoles.filter((role) => ids.has(role.id)));
  const active = namesOf(webRoles);
  const named = new Set(rule.roles.filter((name) => active.has(name)));
  if (!sameSet(listed, named)) return true;
  const known = new Set(webRoles.map((role) => role.id));
  return rule.roles.some((name) => !active.has(name)) && [...ids].every((roleId) => known.has(roleId));
}

/**
 * Refuses (400) a list with a local permission whose `roles` and `roleIds` name different web roles. `complete`: false while
 * other websites of the organization still start, so that an unknown ID can be one of theirs.
 */
export function assertLocalRoles(permissions, webRoles, source, complete = true) {
  const known = new Set(webRoles.map((role) => role.id));
  for (const rule of permissions ?? []) {
    if (!hasRoleIds(rule) || !rule.roles?.length) continue;
    if (!complete && !rule.roleIds.every((roleId) => known.has(key(roleId)))) continue;
    if (contradicts(rule, webRoles))
      throw Object.assign(
        new DataError(
          `roles and roleIds name different web roles (permission ${JSON.stringify(rule.id ?? rule.entity)} of ${source}). Keep only one of them.`,
        ),
        { parameter: 'roles' },
      );
  }
}

/** What the rule grants on a website with the web roles `own`: `{ roles, roleIds }`, both empty for nobody. */
function commonRoles(rule, own, webRoles) {
  const ids = new Set(rule.roleIds.map(key));
  const byId = own.filter((role) => ids.has(role.id));
  const names = rule.roles?.length ? new Set(rule.roles) : namesOf(webRoles.filter((role) => ids.has(role.id)));
  const common = byId.filter((role) => names.has(role.name));
  const dropped = new Set(byId.filter((role) => !common.includes(role)).map((role) => role.id));
  return {
    roles: [...namesOf(common)],
    // As the web roles of a visitor are written, so that `{ID}` and capitals count for the same web role.
    roleIds: common.length ? rule.roleIds.map(key).filter((roleId) => !dropped.has(roleId)) : [],
  };
}

/** What to tell about the rule, or null when its lists agree: on this website it can still be closed, for a role of another. */
function finding(rule, webRoles, closed) {
  const ids = `roleIds (${rule.roleIds.join(', ')})`;
  let why;
  if (!rule.roles?.length) {
    const listed = new Set(rule.roleIds.map(key));
    if (webRoles.some((role) => listed.has(role.id))) return null;
    why = `${ids} names no active web role`;
  } else if (contradicts(rule, webRoles)) why = `roles (${rule.roles.join(', ')}) and ${ids} name different web roles`;
  else return null;
  const now = closed ? 'No visitor gets it' : 'Only the web roles in both lists get it';
  return `Local table permission ${JSON.stringify(rule.name ?? rule.id)}: ${why}. ${now}. Edit the permission in /_sim/ and set its web roles, in roles or in roleIds.`;
}

/**
 * Lets each local rule with IDs in `permissions` count for the web roles of both lists. `own`: the web roles of this website,
 * `webRoles`: of every website. `disable(rule, code, message)` closes a rule and reports it. A rule without names gets them.
 */
export function applyLocalRoles(permissions, { own, webRoles, disable, diagnostics }) {
  for (const rule of permissions.filter(hasRoleIds)) {
    const { roles, roleIds } = commonRoles(rule, own, webRoles);
    const message = finding(rule, webRoles, !roles.length);
    if (roles.length) {
      if (message) diagnostics.push({ code: ROLES_CONTRADICT, id: rule.id, entity: rule.entity, message });
      Object.assign(rule, { roles, roleIds });
    } else if (message) disable(rule, ROLES_CONTRADICT, message);
    else if (rule.enabled !== false)
      Object.assign(rule, {
        enabled: false,
        disabledReason: 'The permission names no active web role of this website.',
        disabledCode: ROLES_CONTRADICT,
      });
  }
}
