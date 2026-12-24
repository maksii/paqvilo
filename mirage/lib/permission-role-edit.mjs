// The web roles in an edit of a table permission (/_sim/api/permissions). A permission can name them twice: by ID in
// `roleIds`, which decide for the local copy of an exported permission, and by name in `roles`.
import { isDeepStrictEqual } from 'node:util';
import { DataError } from './data-error.mjs';

const LISTED = 20;
const refusal = (message, parameter) => Object.assign(new DataError(message), { parameter });
const key = (value) => value.replace(/[{}]/g, '').toLowerCase();

function listOf(value, name) {
  const list = value ?? [];
  if (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string'))
    throw refusal(`Permission ${name} must be a list of text.`, name);
  return list;
}

function unknownRole(name, webRoles) {
  const names = webRoles.map((role) => role.name);
  const more = names.length > LISTED ? ` and ${names.length - LISTED} more` : '';
  const known = names.length ? `Its active web roles: ${names.slice(0, LISTED).join(', ')}${more}.` : 'It has none.';
  return refusal(`The website has no active web role ${JSON.stringify(name)}. ${known}`, 'roles');
}

/** The web role that a name, or an ID in the place of a name, stands for. */
function roleNamed(name, webRoles) {
  const found = webRoles.filter((role) => role.name === name || role.id === key(name));
  if (!found.length) throw unknownRole(name, webRoles);
  if (found.length > 1)
    throw refusal(
      `The website has ${found.length} web roles named ${JSON.stringify(name)}. Use roleIds instead.`,
      'roles',
    );
  return found[0].id;
}

/** Which of the two lists an edit decides about. The editor sends the whole definition, so an unchanged list is no edit. */
function editedLists(value, previous, body) {
  const has = (name) => Object.hasOwn(body, name);
  const removed = (name) => !has(name) && Boolean(body.$remove?.includes(name));
  const changed = (name) => !isDeepStrictEqual(value[name], previous?.[name]);
  const names = has('roles') || removed('roles') || removed('roleIds');
  const ids = has('roleIds') && (changed('roleIds') || !names);
  return { ids, names: names && (changed('roles') || !has('roleIds')) && !(ids && removed('roles')) };
}

function assertSameRoles(named, roleIds, webRoles) {
  const listed = new Set(roleIds.map(key));
  const active = webRoles.filter((role) => listed.has(role.id)).map((role) => role.id);
  if (!isDeepStrictEqual(new Set(named), new Set(active)))
    throw refusal('roles and roleIds name different web roles. Send only one of them.', 'roles');
}

/** A new list of web roles replaces all that Mirage noted about the earlier one. */
function forgetNotes(value, previous, body) {
  for (const name of ['unresolvedRoleIds', 'ownRoleIds', 'inheritedRoles'])
    if (!Object.hasOwn(body, name) || isDeepStrictEqual(body[name], previous?.[name])) delete value[name];
}

/**
 * Applies an edit (`body`, a PATCH with `$remove`, or a new permission) of the web roles to `value`, so that `roles` and
 * `roleIds` say the same. `previous`: the stored permission, `webRoles`: the active web roles of its website. A local rule
 * that only names its web roles needs no IDs.
 */
export function applyRoleEdit(value, previous, body, webRoles) {
  const edited = editedLists(value, previous, body);
  if (!edited.ids && !edited.names) return;
  if (edited.ids || value.imported) forgetNotes(value, previous, body);
  if (!value.imported && (edited.ids || !previous?.roleIds?.length)) return;
  const named = edited.names
    ? [...new Set(listOf(value.roles, 'roles').map((name) => roleNamed(name, webRoles)))]
    : null;
  // Without any web role a local rule is open to every visitor.
  if (!value.imported && !named.length)
    throw refusal('This rule names its web roles in roleIds. Change or remove roleIds too.', 'roles');
  const roleIds = edited.ids ? listOf(value.roleIds, 'roleIds') : named;
  if (named) assertSameRoles(named, roleIds, webRoles);
  value.roleIds = roleIds;
  const listed = new Set(value.roleIds.map(key));
  value.roles = webRoles.filter((role) => listed.has(role.id)).map((role) => role.name);
}
