/*
 * Parent permissions below a permission that is switched off (inactive) in the portal export.
 *
 * Recorded on a hosted site with the chain account permission <- step <- leaf (2026-12-23): the conditions of a chain end at
 * the inactive level.
 * - The level directly below it asks for nothing: every row is open to each visitor who holds that permission.
 *   Each right has its own filter, made from the permissions that give it. Beside another permission with the same right it
 *   adds nothing: only the rows of the other one are left (reads, writes and deletes: 2026-12-24, two runs). So
 *   another permission with only Read hides rows that the visitor can still change and delete.
 * - Each level further down asks for a filled lookup to the level above it (recorded for three levels).
 * - A permission without a web role of its own lives from the role of its parent only while that parent is active. Directly
 *   below the inactive level it has no effect, and neither has a permission below it.
 * - Read, write and delete reach the same rows (2026-12-24, two runs that agree). A right on the parent row of an association
 *   comes only from an active permission on that table.
 * Two runs agree on the rows of each case. How often each query was seen: mirage/docs/dataverse-parity.md#inactive-parents.
 *
 * Recorded chains: the inactive permission has the Account scope, or it has the Parent scope directly below an active one with
 * the Account scope; at most three permissions, and the lowest one has a web role of its own. Without a sign-in only the
 * second chain, directly below the inactive permission: through /_api and Liquid, and, with no other permission of the
 * visitor on the table, through a list, a subgrid, a basic form and the Delete and Deactivate of the two grids
 * (2026-12-24, two runs). Below an inactive Contact permission only
 * the create of an insert form. Below an inactive Global permission only its direct child, with and without a sign-in, through
 * /_api and Liquid: reads, changes, deletes and creates.
 *
 * observed.tablePermissionOrphans: by default Mirage opens what is recorded. "unrestricted" also opens the cases below that
 * say so. "closed" keeps the tables closed.
 */
const quoted = (rule) => `"${rule.name || rule.id}"`;
const NOT_KNOWN = 'what the live site does then is not recorded.';

function unknownRelationship({ rule }) {
  const relationship = rule.relationshipName
    ? `No selected Solution defines its relationship "${rule.relationshipName}"`
    : 'It names no relationship';
  return `${relationship}, so Mirage cannot tell which rows of ${rule.entity} the live site shows.`;
}
const connects = (relationship, from, to) =>
  relationship.type === 'one-to-many' &&
  relationship.referencingEntity === from.entity &&
  relationship.referencedEntity === to.entity;

const active = (permission) => permission.enabled !== false;
const isGlobal = (permission) => (permission.scope ?? 'global') === 'global';
/**
 * Whether the relationship is the recorded many-to-many one: directly below an inactive Account permission, and the child gives
 * only Read (2026-12-24, two runs, for a visitor who is signed in, through /_api and Liquid).
 */
function recordedManyToMany({ relationship, rule, parent, inactive, above }) {
  if (above || relationship?.type !== 'many-to-many' || inactive.scope !== 'account') return false;
  const { entity1, entity2 } = relationship;
  const joins = (one, two) => one === rule.entity && two === parent.entity;
  return (joins(entity1, entity2) || joins(entity2, entity1)) && (rule.operations ?? ['read']).join() === 'read';
}
/** Whether the live site was recorded below this inactive permission. `higher`: the permissions above it, the nearest first. */
function recordedInactive({ inactive, higher, above }) {
  if (inactive.scope === 'account') return true;
  if (isGlobal(inactive)) return !above;
  return inactive.scope === 'parent' && higher.length === 1 && higher[0].scope === 'account' && active(higher[0]);
}
function unknownScope({ inactive, higher }) {
  const scope = String(inactive.scope ?? 'global');
  const [next] = higher;
  const state = next && active(next) ? 'active' : 'inactive';
  const place = next ? ` below the ${state} permission ${quoted(next)} with the ${next.scope} scope` : '';
  return `${quoted(inactive)} has the ${scope} scope${place}, and ${NOT_KNOWN}`;
}

/**
 * The cases that no recording covers, each with its own condition. They stay closed; remove an entry when a recording shows
 * that the live site opens the table there too. `unrestricted`: whether that setting opens the case, as before.
 */
const NOT_RECORDED = [
  { when: ({ relationship }) => !relationship, why: unknownRelationship, unrestricted: () => false },
  {
    when: (facts) => facts.relationship.type === 'many-to-many' && !recordedManyToMany(facts),
    why: ({ rule, parent }) =>
      `Its relationship from ${rule.entity} to ${parent.entity} is many-to-many, and ${NOT_KNOWN}`,
    unrestricted: ({ above }) => Boolean(above),
  },
  {
    // The lookup is on the parent table.
    when: (facts) => !recordedManyToMany(facts) && !connects(facts.relationship, facts.rule, facts.parent),
    why: ({ rule, parent }) =>
      `Its relationship is no lookup from ${rule.entity} to ${parent.entity}, and ${NOT_KNOWN}`,
    unrestricted: ({ above }) => Boolean(above),
  },
  {
    when: ({ rule }) => !(rule.operations ?? ['read']).includes('read'),
    why: ({ rule }) => `${quoted(rule)} does not give Read, and ${NOT_KNOWN}`,
    unrestricted: () => true,
  },
  {
    when: ({ enhancedAuthorization }) => enhancedAuthorization,
    why: () => `The site uses enhanced authorization, and ${NOT_KNOWN}`,
    unrestricted: () => true,
  },
  {
    when: ({ above }) => above?.effect === 'unknown' || above?.manyToMany,
    why: ({ parent }) => `For its parent permission ${quoted(parent)}, ${NOT_KNOWN}`,
    unrestricted: () => true,
  },
  {
    // The permissions above `rule` up to the inactive one, that one, and those above it.
    when: ({ above, higher }) => (above?.depth ?? 0) + 2 + higher.length > 3,
    why: () => `The chain has more than three permissions, and ${NOT_KNOWN}`,
    unrestricted: () => true,
  },
  {
    when: ({ above, ownRoleIds }) => above && !ownRoleIds.length,
    why: ({ rule }) => `${quoted(rule)} has no active web role of its own, and ${NOT_KNOWN}`,
    unrestricted: () => true,
  },
  {
    // The last one: a case that has only this gap is recorded for an insert form (insertFormOnly).
    when: (facts) => !recordedInactive(facts),
    why: unknownScope,
    unrestricted: () => true,
  },
];
/** An insert form below an inactive Contact permission is recorded, with an empty parent lookup (2026-12-24, two runs). */
const insertFormOnly = ({ rule, inactive, above, setting }, gap) =>
  setting !== 'unrestricted' &&
  gap === NOT_RECORDED.at(-1) &&
  !above &&
  inactive.scope === 'contact' &&
  gives(rule, 'create');

// The parts of a portal that ask the permissions in a way of their own. A request without one is /_api or Liquid.
const FORM = 'form',
  SERVICE = 'service';
/** The identity of a visitor who saves a form. */
export const throughForm = (identity) => ({ ...identity, requestPart: FORM });
/** The identity of a visitor who reaches rows through a list, a form that is shown, or another service. */
export const throughService = (identity) => ({ ...identity, requestPart: SERVICE });
const isSignedIn = (identity) => Boolean(identity?.contactId || identity?.id);
/**
 * Marks the request of a visitor who is not signed in through a list, a subgrid, a basic form or the Delete and Deactivate
 * of a grid: the parts of the portal that are recorded without a sign-in. `table` is the table of that list or form, the
 * only one that the mark opens. The request still names its part (throughService, throughForm).
 */
export const throughGridOrBasicForm = (identity, table) =>
  isSignedIn(identity) ? identity : { ...identity, gridOrBasicFormTable: table };
const SERVICE_PATHS = [
  // Every path of the portal's own services, without /_api and the administration.
  /^\/_(?!api\/|_?sim(?:\/|$))/i,
  /^\/__?sim\/forms\//i,
  /^\/_api\/(?:serverlogics|summarization|search)\//i,
  /^\/(?:file|image)\/download\.aspx/i,
];
/** The identity of a visitor for the path of the request. */
export const throughPath = (path, identity) =>
  SERVICE_PATHS.some((pattern) => pattern.test(path ?? '')) ? throughService(identity) : identity;

const EVERYONE = 'everyone',
  SIGNED_IN = 'signed in',
  API_AND_LIQUID = '/_api and Liquid',
  INSERT_FORM = 'insert form';
/** The rights that were recorded below an inactive Global permission. */
const GLOBAL_CHILD_RIGHTS = new Set(['read', 'create', 'update', 'delete']);
/** For whom an open permission is recorded; undefined with "unrestricted", which opens it for every request. */
function recordedFor({ above, inactive, setting }, formOnly) {
  if (setting === 'unrestricted') return undefined;
  if (formOnly) return INSERT_FORM;
  if (isGlobal(inactive)) return API_AND_LIQUID;
  return above || inactive.scope !== 'parent' ? SIGNED_IN : EVERYONE;
}
/**
 * Whether a permission below an inactive one is recorded for this right, visitor and part of the portal. `alone` tells
 * whether the visitor holds no other permission on the table.
 */
export function recordedRequest(grant, operation, identity, alone = () => false) {
  const recorded = grant.observedOrphanParent?.recorded ?? grant.observedOrphanAncestor?.recorded;
  if (!recorded || identity.admin) return true;
  const signedIn = isSignedIn(identity);
  if (grant.observedOrphanParent && grant.relationship?.intersect && [FORM, SERVICE].includes(identity.requestPart))
    return false;
  if (recorded === INSERT_FORM) return signedIn && operation === 'create' && identity.requestPart === FORM;
  const direct = ![FORM, SERVICE].includes(identity.requestPart);
  if (recorded === API_AND_LIQUID) return direct && GLOBAL_CHILD_RIGHTS.has(operation);
  if (signedIn) return true;
  return recorded === EVERYONE && (direct || (identity.gridOrBasicFormTable === grant.entity && alone()));
}

/** What the live site does: 'none', 'unknown', 'all' rows or the rows with a 'filled' lookup to the parent table. */
function effectOf(facts, gap) {
  const { above, ownRoleIds } = facts;
  if (above ? above.effect === 'none' : !ownRoleIds.length) return 'none';
  if (gap) return 'unknown';
  return above ? 'filled' : 'all';
}

const gives = (rule, operation) => (rule.operations ?? ['read']).includes(operation);
/** What a visitor can do with the rows of `rule`, without the rights that the permission `other` gives too. */
const changeVerbs = (rule, other) =>
  [
    ['update', 'change'],
    ['delete', 'delete'],
  ].flatMap(([operation, verb]) => (gives(rule, operation) && !(other && gives(other, operation)) ? [verb] : []));
const listed = (words) => [words.slice(0, -1).join(', '), words.at(-1)].filter(Boolean).join(' and ');
/** What the same rows are also open to. The portal checks a write and a delete as it checks a read. */
function changes({ rule }) {
  const verbs = listed(changeVerbs(rule));
  return verbs && ` They can also ${verbs} these rows.`;
}
/**
 * What the finding of `rule`, directly below an inactive permission, adds about the other open permissions with Read on the
 * same table: each closes only the rights that it gives itself. One that shows every row itself hides nothing.
 * `anonymousRoleIds`: the web roles for visitors who are not signed in; when both permissions have one, it holds for them too.
 */
export function besideOthers(rule, permissions, anonymousRoleIds) {
  const anonymous = (permission) =>
    ![SIGNED_IN, INSERT_FORM].includes(permission.observedOrphanParent?.recorded) &&
    (permission.roleIds ?? []).some((roleId) => anonymousRoleIds.has(roleId));
  return permissions
    .filter(
      (other) =>
        other !== rule &&
        other.enabled !== false &&
        other.entity === rule.entity &&
        gives(other, 'read') &&
        (other.scope ?? 'global') !== 'global' &&
        !other.observedOrphanParent,
    )
    .map((other) => {
      const verbs = listed(changeVerbs(rule, other));
      const open = verbs && `, but can still ${verbs} every row, also the hidden ones`;
      const without = verbs && anonymous(rule) && anonymous(other) ? ' So can visitors who are NOT signed in.' : '';
      return ` A visitor who also holds ${quoted(other)} sees only the rows of that permission${open}.${without}`;
    })
    .join('');
}

function liveSite(facts, effect, gap) {
  const { rule, parent, above, relationship } = facts;
  if (effect === 'none')
    return above
      ? `Its parent permission ${quoted(parent)} has no effect, so ${quoted(rule)} has none either.`
      : `${quoted(rule)} has no active web role of its own, so it has no effect.`;
  if (effect === 'unknown') return gap.why(facts);
  const holders = `to every visitor who holds the permission ${quoted(rule)}`;
  if (effect === 'all')
    return `The live site then shows ALL rows of ${rule.entity} ${holders} and no other one with Read on this table.${changes(facts)}`;
  const rows = `all rows of ${rule.entity} with a filled ${relationship.referencingAttribute} lookup, whoever they belong to,`;
  return `The live site then shows ${rows} ${holders}.${changes(facts)}`;
}

/**
 * A web role for visitors who are not signed in gives them each right of the permission too (directly below the inactive one:
 * 2026-12-24, two runs). `anonymousReads`: the tenant lets them read data; they can write either way.
 */
function withoutSignIn({ rule, anonymousRole, anonymousReads }, effect, recorded) {
  if (!anonymousRole || recorded === SIGNED_IN || (effect !== 'all' && effect !== 'filled')) return '';
  const verbs = [...(anonymousReads ? ['read'] : []), ...changeVerbs(rule)];
  const rows = verbs.length ? `${listed(verbs)} these rows` : '';
  const can = [rows, gives(rule, 'create') ? 'create new ones' : ''].filter(Boolean).join(' and ');
  return (
    can &&
    `${effect === 'all' ? ' Visitors' : ' By the recorded rule visitors'} who are NOT signed in can ${can} too, because ${quoted(rule)} has the web role "${anonymousRole}". Remove this role if they should not.`
  );
}

/** What the finding adds when the permission has that web role and only signed-in visitors are recorded. */
function signInNeeded({ rule, anonymousRole }, open, recorded) {
  if (!open || !anonymousRole || recorded !== SIGNED_IN) return '';
  return ` What visitors who are NOT signed in can do on the live site then is not recorded, and Mirage opens nothing for them. ${quoted(rule)} has the web role "${anonymousRole}": remove this role if they should not reach these rows.`;
}

/** Why Mirage keeps the permission closed although the live site opens it, or null. */
function closedBecause({ rule, parent, above, setting, switchedOff, closed }) {
  if (switchedOff) return `the local copy of ${quoted(rule)} is switched off`;
  if (closed) return `another finding closes ${quoted(rule)}`;
  if (setting === 'closed') return 'observed.tablePermissionOrphans is "closed"';
  return above && !above.open ? `its parent permission ${quoted(parent)} is closed in Mirage` : null;
}

function mirageAnswer(facts, effect, open, recorded) {
  if (effect === 'none') return '';
  if (open && recorded && recordedManyToMany(facts))
    return ' Over a many-to-many relationship this is recorded for reads through /_api and Liquid and a visitor who is signed in. Mirage opens the table for these and keeps it closed for everything else.';
  if (open && recorded === INSERT_FORM)
    return ` Only an insert form is recorded: a visitor who is signed in creates a row there when the lookup to ${facts.parent.entity} stays empty. Mirage opens this form and keeps everything else closed.`;
  if (!open) {
    const reason = effect === 'unknown' ? null : closedBecause(facts);
    return reason ? ` Mirage keeps the table closed, because ${reason}.` : ' Mirage keeps this permission closed.';
  }
  if (recorded === API_AND_LIQUID)
    return ' This is recorded for /_api and Liquid. Mirage opens the table for these and keeps it closed for everything else.';
  return effect === 'unknown'
    ? ' Mirage opens it, because observed.tablePermissionOrphans is "unrestricted".'
    : ' Mirage does the same.';
}

/**
 * What the inactive permission `inactive` does to the permission `rule` below it:
 * `{ open, effect, depth, inactive, recorded, manyToMany, formOnly, message }`.
 * The other facts: `parent` (the direct parent permission), `above` (what this function gave for that parent, or null when it
 * is the inactive one), `ownRoleIds` (the active web roles that the export gives the permission itself), `relationship` (its
 * relationship metadata), `higher` (the permissions above the inactive one in the export, the nearest first),
 * `anonymousRole` (the name of its web role for visitors who are not signed in), `anonymousReads` (whether these can read
 * data at all), `enhancedAuthorization`, `setting` (observed.tablePermissionOrphans), `switchedOff`
 * (the local copy was switched off in the administration) and `closed` (Mirage has closed the permission for another reason).
 */
export function accessBelowInactive(facts) {
  const { rule, inactive, above } = facts;
  const depth = (above?.depth ?? 0) + 1;
  const gap = NOT_RECORDED.find((item) => item.when(facts));
  const effect = effectOf(facts, gap);
  const formOnly = insertFormOnly(facts, gap);
  const allowed =
    effect !== 'none' && (!gap || formOnly || (facts.setting === 'unrestricted' && gap.unrestricted(facts)));
  const open = allowed && closedBecause(facts) === null;
  const recorded = recordedFor(facts, formOnly);
  const place = above
    ? `The permission ${quoted(inactive)}, ${depth} levels above ${quoted(rule)},`
    : `The parent permission ${quoted(inactive)} of ${quoted(rule)}`;
  const advice =
    effect === 'none'
      ? `Switch ${quoted(inactive)} on if visitors need ${quoted(rule)}.`
      : `Switch ${quoted(rule)} off too, or switch ${quoted(inactive)} on.`;
  return {
    open,
    effect,
    depth,
    inactive,
    recorded,
    manyToMany: recordedManyToMany(facts),
    formOnly: open && formOnly,
    message: `${place} is switched off in the portal export. ${liveSite(facts, effect, gap)}${withoutSignIn(facts, effect, recorded)}${mirageAnswer(facts, effect, open, recorded)}${signInNeeded(facts, open, recorded)} ${advice}`,
  };
}

/** Why a permission stays closed whose parent permission Mirage does not find: `exported` tells whether the export has it. */
export function missingParentReason(rule, exported) {
  if (!rule.parentPermissionId) return 'The parent-scope permission names no parent permission.';
  if (exported)
    return `The parent permission of ${quoted(rule)} is in the portal export but not in the local permissions. Mirage keeps this permission closed.`;
  return `The parent permission of ${quoted(rule)} (${rule.parentPermissionId}) is not in this portal export, so Mirage cannot tell which rows it covers and keeps this permission closed. Export the parent permission too.`;
}
