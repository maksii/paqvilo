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
 * observed.tablePermissionOrphans: by default Mirage does the same. "unrestricted" also opens the cases below that say so,
 * as before the recording. "closed" keeps the tables closed.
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

/**
 * The cases that no recording covers, each with its own condition. They stay closed; remove an entry when a recording shows
 * that the live site opens the table there too. `unrestricted`: whether that setting opens the case, as before.
 */
const NOT_RECORDED = [
  { when: ({ relationship }) => !relationship, why: unknownRelationship, unrestricted: () => false },
  {
    when: ({ relationship }) => relationship.type === 'many-to-many',
    why: ({ rule, parent }) =>
      `Its relationship from ${rule.entity} to ${parent.entity} is many-to-many, and ${NOT_KNOWN}`,
    unrestricted: ({ above }) => Boolean(above),
  },
  {
    // The lookup is on the parent table.
    when: ({ relationship, rule, parent }) => !connects(relationship, rule, parent),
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
    when: ({ above }) => above?.effect === 'unknown',
    why: ({ parent }) => `For its parent permission ${quoted(parent)}, ${NOT_KNOWN}`,
    unrestricted: () => true,
  },
];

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
  const anonymous = (permission) => (permission.roleIds ?? []).some((roleId) => anonymousRoleIds.has(roleId));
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
  if (above.depth > 1)
    return `A chain this deep is not recorded. By the recorded rule the live site shows ${rows} ${holders}, if the lookups above are filled too.${changes(facts)}`;
  if (!facts.ownRoleIds.length)
    return `${quoted(rule)} has no active web role of its own, which is not recorded here. By the recorded rule it has the role of ${quoted(parent)}, and the live site shows ${rows} ${holders}.${changes(facts)}`;
  return `The live site then shows ${rows} ${holders}.${changes(facts)}`;
}

/**
 * A web role for visitors who are not signed in gives them each right of the permission too (directly below the inactive one:
 * 2026-12-24, two runs). `anonymousReads`: the tenant lets them read data; they can write either way.
 */
function withoutSignIn({ rule, anonymousRole, anonymousReads }, effect) {
  if (!anonymousRole || (effect !== 'all' && effect !== 'filled')) return '';
  const verbs = [...(anonymousReads ? ['read'] : []), ...changeVerbs(rule)];
  const rows = verbs.length ? `${listed(verbs)} these rows` : '';
  const can = [rows, gives(rule, 'create') ? 'create new ones' : ''].filter(Boolean).join(' and ');
  return (
    can &&
    `${effect === 'all' ? ' Visitors' : ' By the recorded rule visitors'} who are NOT signed in can ${can} too, because ${quoted(rule)} has the web role "${anonymousRole}". Remove this role if they should not.`
  );
}

/** Why Mirage keeps the permission closed although the live site opens it, or null. */
function closedBecause({ rule, parent, above, setting, switchedOff, closed }) {
  if (switchedOff) return `the local copy of ${quoted(rule)} is switched off`;
  if (closed) return `another finding closes ${quoted(rule)}`;
  if (setting === 'closed') return 'observed.tablePermissionOrphans is "closed"';
  return above && !above.open ? `its parent permission ${quoted(parent)} is closed in Mirage` : null;
}

function mirageAnswer(facts, effect, open) {
  if (effect === 'none') return '';
  if (!open) {
    const reason = effect === 'unknown' ? null : closedBecause(facts);
    return reason ? ` Mirage keeps the table closed, because ${reason}.` : ' Mirage keeps this permission closed.';
  }
  return effect === 'unknown'
    ? ' Mirage opens it, because observed.tablePermissionOrphans is "unrestricted".'
    : ' Mirage does the same.';
}

/**
 * What the inactive permission `inactive` does to the permission `rule` below it: `{ open, effect, depth, inactive, message }`.
 * The other facts: `parent` (the direct parent permission), `above` (what this function gave for that parent, or null when it
 * is the inactive one), `ownRoleIds` (the active web roles that the export gives the permission itself), `relationship` (its
 * relationship metadata), `anonymousRole` (the name of its web role for visitors who are not signed in), `anonymousReads`
 * (whether these can read data at all), `enhancedAuthorization`, `setting` (observed.tablePermissionOrphans), `switchedOff`
 * (the local copy was switched off in the administration) and `closed` (Mirage has closed the permission for another reason).
 */
export function accessBelowInactive(facts) {
  const { rule, inactive, above } = facts;
  const depth = (above?.depth ?? 0) + 1;
  const gap = NOT_RECORDED.find((item) => item.when(facts));
  const effect = effectOf(facts, gap);
  const allowed = effect !== 'none' && (!gap || (facts.setting === 'unrestricted' && gap.unrestricted(facts)));
  const open = allowed && closedBecause(facts) === null;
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
    message: `${place} is switched off in the portal export. ${liveSite(facts, effect, gap)}${withoutSignIn(facts, effect)}${mirageAnswer(facts, effect, open)} ${advice}`,
  };
}

/** Why a permission stays closed whose parent permission Mirage does not find: `exported` tells whether the export has it. */
export function missingParentReason(rule, exported) {
  if (!rule.parentPermissionId) return 'The parent-scope permission names no parent permission.';
  if (exported)
    return `The parent permission of ${quoted(rule)} is in the portal export but not in the local permissions. Mirage keeps this permission closed.`;
  return `The parent permission of ${quoted(rule)} (${rule.parentPermissionId}) is not in this portal export, so Mirage cannot tell which rows it covers and keeps this permission closed. Export the parent permission too.`;
}
