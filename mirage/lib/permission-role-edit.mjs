// The web roles in an edit of a table permission (/_sim/api/permissions). A permission can name them twice: by ID in
// `roleIds` and by name in `roles`. For the local copy of an exported permission the IDs decide. For a local rule it depends
// on the visitor: the IDs decide for the web roles of a contact, the names for web roles chosen by name.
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

function unknownRole(name, webRoles, parameter = 'roles') {
  const names = webRoles.map((role) => role.name);
  const more = names.length > LISTED ? ` and ${names.length - LISTED} more` : '';
  const known = names.length ? `Its active web roles: ${names.slice(0, LISTED).join(', ')}${more}.` : 'It has none.';
  return refusal(`The website has no active web role ${JSON.stringify(name)}. ${known}`, parameter);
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
  for (const name of ['unresolvedRoleIds', 'ownRoleIds', 'inheritedRoles', 'withoutWebRole'])
    if (!Object.hasOwn(body, name) || isDeepStrictEqual(body[name], previous?.[name])) delete value[name];
}

/** The two lists of an exported permission's local copy. An ID may name a web role that is inactive or missing now. */
function editCopy(value, edited, webRoles) {
  const named = edited.names
    ? [...new Set(listOf(value.roles, 'roles').map((name) => roleNamed(name, webRoles)))]
    : null;
  const roleIds = edited.ids ? listOf(value.roleIds, 'roleIds') : named;
  if (named) assertSameRoles(named, roleIds, webRoles);
  return roleIds;
}

/** The web roles of a local rule, which counts on every website: a name stands for the web role of each. */
function localRoles(list, parameter, webRoles) {
  return list.flatMap((entry) => {
    const found = webRoles.filter((role) => role.id === key(entry) || (parameter === 'roles' && role.name === entry));
    if (!found.length) throw unknownRole(entry, webRoles, parameter);
    return found.map((role) => role.id);
  });
}

/** The two lists of a local rule that has IDs. Without any web role it is open to every visitor. */
function editLocalRule(value, edited, webRoles) {
  const named = edited.names ? localRoles(listOf(value.roles, 'roles'), 'roles', webRoles) : null;
  const listed = edited.ids ? localRoles(listOf(value.roleIds, 'roleIds'), 'roleIds', webRoles) : named;
  if (!listed.length)
    throw refusal(
      'A local rule without web roles is open to every visitor. Send both lists empty for that, or remove roleIds to keep the names.',
      edited.ids ? 'roleIds' : 'roles',
    );
  const namesOf = (ids) => new Set(webRoles.filter((role) => ids.includes(role.id)).map((role) => role.name));
  if (named && !isDeepStrictEqual(namesOf(named), namesOf(listed)))
    throw refusal('roles and roleIds name different web roles. Send only one of them.', 'roles');
  return [...new Set(listed)];
}

/** Whether a local rule has IDs to keep in step. One that only names its web roles needs none. */
function hasRoleIds(value, previous, edited) {
  if (edited.ids && value.roleIds?.length) return true;
  return Boolean(previous?.roleIds?.length) && !(edited.ids && edited.names);
}

/**
 * Applies an edit (`body`, a PATCH with `$remove`, or a new permission) of the web roles to `value`, so that `roles` and
 * `roleIds` say the same. `previous`: the stored permission, `webRoles`: the active web roles of its website, for a local
 * rule those of every website. A local rule that only names its web roles needs no IDs.
 */
export function applyRoleEdit(value, previous, body, webRoles) {
  const edited = editedLists(value, previous, body);
  if (!edited.ids && !edited.names) return;
  if (!value.imported && !hasRoleIds(value, previous, edited)) return;
  forgetNotes(value, previous, body);
  value.roleIds = value.imported ? editCopy(value, edited, webRoles) : editLocalRule(value, edited, webRoles);
  const listed = new Set(value.roleIds.map(key));
  const names = webRoles.filter((role) => listed.has(role.id)).map((role) => role.name);
  value.roles = value.imported ? names : [...new Set(names)];
}
