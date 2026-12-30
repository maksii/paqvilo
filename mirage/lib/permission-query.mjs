import { DataError } from './data-error.mjs';
import { parseXmlDocument, structuralIntersects, xmlEscapeAttribute } from './fetchxml-engine.mjs';
import { createHash } from 'node:crypto';
import { customTablePermissionFilter } from './custom-table-permission.mjs';

const key = (value) =>
  String(value?.id ?? value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const node = (name, attrs = {}, children = []) => ({ name, attrs, children, text: '' });

/**
 * What a request asks of each permission above a Parent scope. Rule callbacks receive these names in place of an operation. In
 * every case the parent permission must be enabled and held by the visitor, and its scope filters the child rows.
 */
export const PARENT_OF_READ = 'parent-of-read'; // Read.
// The first permission above the one of the table: for a read, for another right, for a write through the parent's collection.
export const DIRECT_PARENT_OF_READ = 'direct-parent-of-read';
const DIRECT_LOOKUP_READ = 'direct-lookup-read';
const DIRECT_PARENT_OF_WRITE = 'direct-parent-of-write';
const PARENT_OF_COLLECTION_WRITE = 'parent-of-collection-write';
// The second one above it: below it a permission with Read, or one without.
const TOP_OF_CHAIN = 'top-of-chain';
// Keep a signed-in lookup read distinct from a write as it continues past the second parent.
const TOP_OF_READ_CHAIN = 'top-of-read-chain';
export const LOOKUP_READ_ANCESTOR = 'lookup-read-ancestor';
const TOP_ABOVE_NO_READ = 'top-above-no-read';
const NOT_RECORDED = 'not-recorded'; // No permission answers it.
const PARENT_RIGHTS = new Set([
  PARENT_OF_READ,
  DIRECT_PARENT_OF_READ,
  DIRECT_LOOKUP_READ,
  DIRECT_PARENT_OF_WRITE,
  PARENT_OF_COLLECTION_WRITE,
  TOP_OF_CHAIN,
  TOP_OF_READ_CHAIN,
  LOOKUP_READ_ANCESTOR,
  TOP_ABOVE_NO_READ,
  NOT_RECORDED,
]);
export const isParentOfRead = (right) => PARENT_RIGHTS.has(right);
const isLookup = (relationship) => Boolean(relationship) && !relationship.intersect && relationship.many !== true;
const hasRead = (grant) => (grant.operations ?? ['read']).includes('read');
const permissionsById = (permissions) => new Map(permissions.map((rule) => [key(rule.id), rule]));

// One evaluation can check the same path for many rows and at each OData hop. Reuse the compiler's
// index when available. Row checks need no index until the first direct signed-in lookup.
export function contactLookupPaths(permissions) {
  const checked = new Map();
  let index;
  return (grant, byId) => {
    index ??= byId ?? permissionsById(permissions);
    if (!checked.has(grant)) checked.set(grant, contactLookupChain(grant, index));
    return checked.get(grant);
  };
}

// A missing mapped Read was observed between a Contact permission and a descendant on distinct tables.
// Qualify the entire path from the requested table before allowing that observation at an ancestor.
function contactLookupChain(grant, byId) {
  const tables = new Set();
  let current = grant;
  while (current.enabled !== false && hasRead(current) && !tables.has(current.entity)) {
    if (current.scope === 'contact') return !current.identityRelationship;
    if (current.scope !== 'parent' || belowInactiveParent(current) || !isLookup(current.relationship)) return false;
    tables.add(current.entity);
    const parent = byId.get(key(current.parentPermissionId ?? current.parentId));
    if (!parent || current.relationship.entity !== parent.entity) return false;
    current = parent;
  }
  return false;
}
/**
 * What `operation` on a row under the Parent permission `grant` asks of its parent permission. Further up a chain `operation` is
 * the answer for the step below. Without Read, this is recorded (two runs each) for a signed-in visitor and lookups:
 * a read one step below a Contact permission (2026-12-22) or below a Global or Account one with every other right (2026-12-24);
 * reads and writes in a chain of three permissions from a Contact one, and of notes below one, with every right but Read on the
 * first, the middle one or both (2026-12-24 and 2026-12-25).
 * `direct`: `grant` is on the table of the request, not further up its chain. `collectionWrite`: the read stands for a write
 * through the collection of the parent row.
 */
export function parentRight(
  operation,
  grant,
  { direct = false, signedIn = false, collectionWrite = false, contactPath, byId } = {},
) {
  const lookup = signedIn && isLookup(grant.relationship);
  // A lookup to the same table is not recorded for a write or further up a chain.
  const recorded = lookup && grant.relationship.entity !== grant.entity;
  if (isParentOfRead(operation)) return rightFurtherUp(operation, grant, recorded);
  if (operation !== 'read') return recorded && direct ? DIRECT_PARENT_OF_WRITE : 'read';
  if (!lookup || !direct) return PARENT_OF_READ;
  if (collectionWrite) return PARENT_OF_COLLECTION_WRITE;
  return contactPath?.(grant, byId) ? DIRECT_LOOKUP_READ : DIRECT_PARENT_OF_READ;
}
function rightFurtherUp(below, grant, recorded) {
  if (!hasRead(grant)) return recorded ? TOP_ABOVE_NO_READ : NOT_RECORDED;
  if (!recorded) return PARENT_OF_READ;
  if (below === DIRECT_LOOKUP_READ) return TOP_OF_READ_CHAIN;
  if (below === TOP_OF_READ_CHAIN || below === LOOKUP_READ_ANCESTOR) return LOOKUP_READ_ANCESTOR;
  return below === DIRECT_PARENT_OF_WRITE || below === DIRECT_PARENT_OF_READ ? TOP_OF_CHAIN : PARENT_OF_READ;
}
const RIGHTS_WITHOUT_READ = ['create', 'update', 'delete', 'append', 'appendTo'];
// The scopes whose permission does without Read when it has every other right.
const SCOPES_WITHOUT_READ = {
  [DIRECT_PARENT_OF_READ]: ['global', 'account', 'parent'],
  [DIRECT_PARENT_OF_WRITE]: ['contact', 'parent'],
  [TOP_OF_CHAIN]: ['contact'],
  [TOP_OF_READ_CHAIN]: ['contact'],
  [TOP_ABOVE_NO_READ]: ['contact'],
};
// The same on a site with enhanced authorization (recorded 2026-12-26, two runs): writes also below a Global or Account one,
// and directly below a Contact one with any rights. The other rights of a request are asked by themselves (Append for a link).
const ENHANCED_SCOPES_WITHOUT_READ = {
  ...SCOPES_WITHOUT_READ,
  [DIRECT_PARENT_OF_WRITE]: ['global', 'account', 'parent'],
  [PARENT_OF_COLLECTION_WRITE]: ['global', 'account'],
};
/** Whether a parent permission without Read is recorded to let the rows below it be read or written. */
function passesWithoutRead(grant, right, enhanced) {
  if (right === DIRECT_LOOKUP_READ) right = DIRECT_PARENT_OF_READ;
  const { scope = 'global', operations = ['read'] } = grant;
  if (scope === 'contact' && (right === DIRECT_PARENT_OF_READ || right === PARENT_OF_COLLECTION_WRITE)) return true;
  if (enhanced && scope === 'contact' && right === DIRECT_PARENT_OF_WRITE) return true;
  const scopes = enhanced ? ENHANCED_SCOPES_WITHOUT_READ : SCOPES_WITHOUT_READ;
  return (
    scopes[right]?.includes(scope) === true &&
    !belowInactiveParent(grant) &&
    !filledLookup(grant) &&
    RIGHTS_WITHOUT_READ.every((other) => operations.includes(other))
  );
}
/**
 * Whether the rights of a permission answer an operation, or what a read asks of a parent permission. `enhanced`: the site
 * uses enhanced authorization.
 */
export function grantsRight(grant, right, { enhanced = false } = {}) {
  if (passesWithoutRead(grant, right, enhanced)) return true;
  if (right === NOT_RECORDED || (right === TOP_ABOVE_NO_READ && grant.scope !== 'contact')) return false;
  return isParentOfRead(right) ? hasRead(grant) : (grant.operations ?? ['read']).includes(right);
}
/** Whether each right of this permission meets every row of its table: its parent permission is inactive (inactive-parent.mjs). */
export const belowInactiveParent = (grant) => Boolean(grant.observedOrphanParent?.field);
/**
 * The permissions that decide which rows a right reaches, from those that give it. One directly below an inactive parent adds
 * no condition to the filter: alone it leaves the filter empty, which means every row, and beside another permission with the
 * same right only the rows of that one are left (reads, writes and deletes: recorded 2026-12-24, two runs; Append and
 * Append To follow the rule unrecorded). Create is not recorded beside another permission with Create: each one admits rows.
 */
export function decidingGrants(grants, right) {
  if (right === 'create' || isParentOfRead(right)) return grants;
  const others = grants.filter((grant) => !belowInactiveParent(grant));
  return others.length ? others : grants;
}
const EMPTY_ID = '00000000-0000-0000-0000-000000000000';
/** Whether a request comes from a visitor who is not signed in. */
export const isAnonymous = (identity) => !identity.admin && !identity.id && !identity.contactId;
/**
 * The id that a Contact, Account or Self permission compares its column with, or null. For a visitor who is not signed in the
 * portal sends the empty id, so the condition stands and matches nothing (recorded 2026-12-24, two runs, for each of the
 * three scopes). A signed-in visitor without an account is not recorded.
 */
export function visitorId(identity, scope) {
  const own = scope === 'account' ? identity.accountId : (identity.contactId ?? identity.id);
  return own || (isAnonymous(identity) ? EMPTY_ID : null);
}
/** The lookup column that each right of this permission only asks to be filled, further below an inactive permission. */
export const filledLookup = (grant) => grant.observedOrphanAncestor?.field;
/** Whether the rights of a permission cover every row of its table. */
export const opensEveryRow = (grant) => (grant.scope ?? 'global') === 'global' || belowInactiveParent(grant);

// XmlWriter shape of native FetchExpression requests. Unknown
// attributes retain source order after known fields; their native ordering
// needs qualification when a project introduces a new query contract.
const attributeOrder = {
  fetch: [
    'mapping',
    'version',
    'count',
    'page',
    'paging-cookie',
    'utc-offset',
    'aggregate',
    'distinct',
    'min-active-row-version',
    'output-format',
    'returntotalrecordcount',
    'no-lock',
    'top',
  ],
  entity: ['name', 'alias'],
  attribute: ['name', 'alias', 'aggregate', 'groupby', 'dategrouping', 'usertimezone', 'distinct'],
  order: ['attribute', 'alias', 'descending', 'entityname'],
  filter: ['type', 'hint', 'isquickfindfields'],
  condition: ['entityname', 'attribute', 'operator', 'value', 'valueof', 'uiname', 'uitype', 'uihidden'],
  'link-entity': ['name', 'from', 'to', 'alias', 'link-type', 'visible', 'intersect'],
};
const escapeText = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function serializePermissionFetchXml(element, depth = 0, pretty = true) {
  const rank = attributeOrder[element.name] ?? [];
  const attrs = Object.entries(element.attrs)
    .sort(
      ([left], [right]) =>
        (rank.includes(left) ? rank.indexOf(left) : rank.length) -
        (rank.includes(right) ? rank.indexOf(right) : rank.length),
    )
    .map(
      ([name, value]) =>
        ` ${name}="${xmlEscapeAttribute(value).replaceAll('\r', '&#xD;').replaceAll('\n', '&#xA;').replaceAll('\t', '&#x9;')}"`,
    )
    .join('');
  const pad = pretty ? '  '.repeat(depth) : '',
    opening = `${pad}<${element.name}${attrs}`;
  let text = '';
  if (element.name === 'value') text = escapeText(element.text ?? '');
  else if (element.text?.trim()) text = escapeText(element.text);
  if (!element.children.length) return text ? `${opening}>${text}</${element.name}>` : `${opening} />`;
  const newline = pretty ? '\r\n' : '';
  return `${opening}>${text}${newline}${element.children.map((child) => serializePermissionFetchXml(child, depth + 1, pretty)).join(newline)}${newline}${pad}</${element.name}>`;
}
const walk = function* (element) {
  yield element;
  for (const child of element.children) yield* walk(child);
};
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, item]) => [name, canonical(item)]),
    );
  return value;
};
/** Without `recorded`: that is what Mirage knows about the live site, not a part of the permissions. */
function orphanParentFingerprint({ recorded, ...parent }) {
  return parent;
}
export function permissionOrderGraphFingerprint(permissions) {
  const graph = permissions
    .map((permission) => ({
      id: key(permission.id),
      name: permission.name ?? null,
      entity: permission.entity,
      scope: permission.scope ?? 'global',
      enabled: permission.enabled !== false,
      operations: [...(permission.operations ?? ['read'])].sort(), // NOSONAR: preserve default string coercion in fingerprints
      roles: [...(permission.roles ?? [])].sort(), // NOSONAR: preserve default string coercion in fingerprints
      roleIds: (permission.roleIds ?? []).map(key).sort(),
      imported: Boolean(permission.imported),
      field: permission.field ?? null,
      parentPermissionId: key(permission.parentPermissionId ?? permission.parentId) || null,
      relationship: permission.relationship ?? null,
      identityRelationship: permission.identityRelationship ?? null,
      observedOrphanParent: permission.observedOrphanParent
        ? orphanParentFingerprint(permission.observedOrphanParent)
        : null,
      ...(permission.observedUnlinkedParent && { observedUnlinkedParent: permission.observedUnlinkedParent }),
      ...(permission.scope === 'custom' && { permissionFetchXml: permission.permissionFetchXml ?? null }),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256')
    .update(JSON.stringify(canonical(graph)))
    .digest('hex');
}

/**
 * The links that get no permission filter: a link with link-type="any" in a filter, which is sent as written, and a link
 * that lost its link-type, which is refused with every link inside it (recorded 2026-12-23, two runs). Of the links inside
 * an any link, anyLinksWith names those that get none either.
 */
const uncheckedFilterLinks = (tree) =>
  filterLinks(tree).flatMap((link) => {
    const type = link.attrs['link-type'];
    if (type === undefined) return withNestedLinks([link]);
    return type === 'any' ? [link] : [];
  });

/**
 * Compile the root table's effective grants into executable FetchXML. The shape
 * models captured Power Pages outer permission joins, rather than claiming a
 * version-independent native SQL/query rewrite. Authored linked tables are not
 * independent permission roots; the caller selects their lane-specific policy.
 * SDK/internal reads must bypass this portal-only compiler.
 */
export function compilePermissionFetchXml(
  xml,
  {
    permissions = [],
    identity = {},
    mappings = {},
    operation = 'read',
    rules,
    contactPath,
    bypass = false,
    maxPathDepth = 32,
    linkedPermissionOrdinals = [],
    grantOrder,
    unscopedCreate = false,
    findings = [],
    defaultDistinct = true,
    defaultGlobalDistinct = defaultDistinct,
    forceScopedDistinct = false,
    seedAliasesFromAuthoredLinks = false,
    liquidTag = false,
    writeLinkedPermissions = false,
    rowsChecked = false,
    tableOf = (name) => name,
    opensLink = () => false,
    opensInAnyLink = () => false,
    principalExists = () => true,
    checksAnyLinks = true,
    portalView = null,
  } = {},
) {
  const tree = parseXmlDocument(xml, { root: 'fetch' });
  const root = tree.children.find((element) => element.name === 'entity');
  if (!root?.attrs.name) throw new DataError('FetchXML entity is required.', 400, 'InvalidFetchXml');
  const context = {
    xml,
    tree,
    root,
    permissions,
    identity,
    mappings,
    operation,
    rules,
    contactPath,
    grantOrder,
    unscopedCreate,
    defaultDistinct,
    defaultGlobalDistinct,
    forceScopedDistinct,
    seedAliasesFromAuthoredLinks,
    liquidTag,
    maxPathDepth,
    rowsChecked,
    tableOf,
    opensLink,
    opensInAnyLink,
    principalExists,
    checksAnyLinks,
    portalView,
    authoredLinks: [...walk(tree)].filter((element) => element.name === 'link-entity'),
    generatedNodes: new Set(),
    diagnostics: [...findings],
    grantPaths: [],
    normalizeQuery: false,
  };
  if (bypass || identity.admin) return finishPermissionQuery(context, true);
  context.uncheckedLinks = new Set(
    checksAnyLinks
      ? anyFilterLinks(tree).filter((link) => opensLink(link, root))
      : [...uncheckedFilterLinks(tree), ...anyLinksWith(tree, opensInAnyLink)],
  );
  context.normalizeQuery = true;
  // Native scoped FetchExpression serialization supplies these defaults and
  // writes order nodes before filters. Explicit DISTINCT is retained unless
  // the caller selects the scoped portal contract.
  tree.attrs.mapping ??= 'logical';

  const rank = { attribute: 0, 'all-attributes': 0, 'no-attrs': 0, order: 1, filter: 2, 'link-entity': 3 };
  root.children.sort((left, right) => (rank[left.name] ?? 4) - (rank[right.name] ?? 4));
  context.availableRoles = new Set(identity.roles ?? []);
  context.availableIds = new Set((identity.roleIds ?? []).map(key));
  let grants = selectPermissionGrants(context, root.attrs.name, operation);
  if (grantOrder && grantOrder.normalizedGraphHash !== permissionOrderGraphFingerprint(permissions))
    throw new DataError(
      'Observed permission order does not match the current source graph.',
      501,
      'PermissionGrantOrderUnqualified',
    );
  // The Liquid Create right asserts table creation
  // eligibility and executes the authored read without scoped permission joins.
  // The caller opts into this contract only for its Liquid lane.
  if (unscopedCreate && operation === 'create') return finishPermissionQuery(context, grants.length > 0, grants);
  grants = orderPermissionGrants(context, root.attrs.name, grants);
  // The classic API lane constrains each authored linked table using
  // existential paths to its principal. The Liquid tag does so for a table under
  // Contact permissions, or Parent permissions of a contact (recorded 2026-12-22).
  // These paths come from source permissions, never a recorded query template.
  for (const ordinal of linkedPermissionOrdinals) compileLinkedPermission(context, ordinal);
  if (writeLinkedPermissions && grants.length) writeLinkFilters(context);
  reportAnyLinks(context, grants);
  reportViewJoins(context, grants);
  if (grants.some((grant) => (grant.scope ?? 'global') === 'global'))
    return finishPermissionQuery(context, true, grants);
  return compileScopedPermissionPaths(context, grants, rank);
}

/**
 * The portal sends a granted query of the Liquid fetchxml tag with its page written out and neq as ne. A query that has a
 * count, a page or a top keeps what it says (recorded 2026-12-22, two runs).
 */
function writeLiquidQueryDefaults(tree) {
  if (['count', 'page', 'top'].every((name) => tree.attrs[name] == null))
    Object.assign(tree.attrs, { count: '5000', page: '1' });
  for (const element of walk(tree))
    if (element.name === 'condition' && element.attrs.operator === 'neq') element.attrs.operator = 'ne';
}
const filterLinks = (tree) =>
  [...walk(tree)]
    .filter((element) => element.name === 'filter')
    .flatMap((filter) => filter.children.filter((child) => child.name === 'link-entity'));
/** The links with link-type="any" that stand in a filter. */
const anyFilterLinks = (tree) => filterLinks(tree).filter((link) => link.attrs['link-type'] === 'any');
/**
 * Each link with link-type="any" in a filter of the listed table, and each link that stands directly inside one and that
 * `opens` takes.
 */
export function anyLinksWith(tree, opens) {
  const linksOf = (node) => node.children.filter((child) => child.name === 'link-entity');
  const filtered = (node) =>
    node.children
      .filter((child) => child.name === 'filter')
      .flatMap((filter) => [...linksOf(filter), ...filtered(filter)]);
  const root = tree.children.find((child) => child.name === 'entity');
  const listed = new Set(filtered(root).filter((link) => link.attrs['link-type'] === 'any'));
  return anyFilterLinks(tree).flatMap((link) => [link, ...(listed.has(link) ? linksOf(link).filter(opens) : [])]);
}
/** These links and every link inside them. */
const withNestedLinks = (links) =>
  links.flatMap((link) => [...walk(link)].filter((element) => element.name === 'link-entity'));
/** Tells the developer which joined tables a visitor can test beyond the rows that table permissions let them read. */
function reportAnyLinks(context, grants) {
  if (!grants.length) return;
  const links = anyLinksWith(context.tree, () => true).filter((link) => context.uncheckedLinks.has(link));
  const tables = new Set(links.map((link) => context.tableOf(link.attrs.name)));
  for (const table of tables)
    if (!selectPermissionGrants(context, table, 'read').some(opensEveryRow))
      context.diagnostics.push({
        code: 'PERMISSION_ANY_LINK_UNCHECKED',
        severity: 'warning',
        table,
        message: `The query tests rows of ${table} through a link with link-type="any" in a filter. The portal applies no table permission there, so the result can depend on rows that the visitor may not read. Remove the condition, or join ${table} outside the filter under a table permission with Read.`,
      });
}
/** Every link below a table node, with the table node it joins and whether it stands in a filter or in a link of one. */
function* linksBelow(node, owner = node, inFilter = false) {
  for (const child of node.children) {
    const isLink = child.name === 'link-entity';
    if (isLink) yield { link: child, owner, inFilter };
    yield* linksBelow(child, isLink ? child : owner, inFilter || child.name === 'filter');
  }
}
/** The proven many-to-many joins of the query (structuralIntersects), and the table node that each link joins. */
function manyToManyJoins({ root, mappings, tableOf }) {
  const joins = [...linksBelow(root)];
  const plan = {
    links: joins.map(({ link }) => link),
    parentOf: new Map(joins.map(({ link, owner }) => [link, owner])),
  };
  const mappingOf = (node) => {
    const logicalName = tableOf(node.attrs.name);
    return { ...mappings[logicalName], logicalName };
  };
  const intersects = structuralIntersects(plan, new Map([root, ...plan.links].map((node) => [node, mappingOf(node)])));
  return { intersects, parentOf: plan.parentOf };
}
/**
 * Whether a link only leads through the intersect table of a proven many-to-many join, which needs no permission of its
 * own: it goes on to the other table and returns no column.
 */
function onlyLeadsOn({ intersects }, link) {
  const has = (name) => link.children.some((child) => child.name === name);
  return intersects.has(link) && has('link-entity') && !has('attribute');
}
/**
 * Whether a link of a view belongs to a proven many-to-many join whose pairs are checked: the engine reads only the pairs
 * whose far row the visitor may read (fetchxml-engine.mjs), so neither the pair nor the row behind it is open. A join of a
 * table to itself that is entered from the far column has its near row checked instead.
 */
function hasCheckedPairs({ intersects, parentOf }, link) {
  const checked = (node) => {
    const proven = intersects.get(node);
    return proven !== undefined && node.attrs.from === proven.relation.intersect.from;
  };
  const parent = parentOf.get(link);
  return checked(link) || (checked(parent) && parent.children.includes(link));
}
/**
 * Whether a link has the form in which a visitor who is not signed in was recorded to read a table without a permission in
 * Liquid (2026-12-24, two runs): an outer join of the listed table, or a link with link-type="any" in its filter, by two
 * columns that are no lookup relationship. `listed` and `joined` are the mappings of the two tables.
 */
export function isRecordedAnonymousLink(link, root, { listed, joined }) {
  const { from, to, 'link-type': type } = link.attrs;
  if (!from || !to || from === joined.idColumn || to === listed.idColumn) return false;
  if (root.children.includes(link)) return isOuterLink(link);
  const filters = (node) => node.children.filter((child) => child.name === 'filter');
  const inFilter = (filter) => filter.children.includes(link) || filters(filter).some(inFilter);
  return type === 'any' && filters(root).some(inFilter);
}
/**
 * Whether a link joins the listed table to the row of one of its lookups, outer or inner. In this form Liquid was recorded
 * to read a table without a permission without a sign-in too, and one with an ignored permission (2026-12-24, two runs).
 */
export function isListedLookupJoin(link, root, { listed, joined }) {
  const { from, to, 'link-type': type = 'inner' } = link.attrs;
  const leads = (relationship) =>
    isLookup(relationship) &&
    relationship.entity === joined.logicalName &&
    relationship.from === to &&
    relationship.to === from;
  return (
    root.children.includes(link) &&
    /^(?:inner|outer)$/i.test(type) &&
    from === joined.idColumn &&
    Object.values(listed.relationships ?? {}).some(leads)
  );
}
/**
 * Whether a link joins the table of the link around it, mapped as `near`, to the row of one of its lookups or to its child
 * rows. `joined` is the mapping of the linked table.
 */
export function isRowJoin(link, near, joined) {
  const { from, to } = link.attrs;
  const leads = (table, other, column, target) =>
    target === other.idColumn &&
    Object.values(table.relationships ?? {}).some(
      (relationship) =>
        isLookup(relationship) &&
        relationship.entity === other.logicalName &&
        relationship.from === column &&
        relationship.to === target,
    );
  return leads(near, joined, to, from) || leads(joined, near, from, to);
}
/**
 * Whether the only table permission row with Read that counts for the visitor on a table (holdsNoPermissionRow) is a Custom
 * Access one that standard authorization ignores, or a Parent one directly below such a one. `permissions` are those of all
 * tables. One that is switched off, or that Mirage closed for another reason too, does not count as such a one.
 */
export function holdsOnlyIgnoredCustomAccess(permissions, table, identity) {
  const closedOnlyBy = (rule, code) => rule.disabledCode === code && !rule.disabledReasons && !rule.switchedOff;
  const isIgnored = (rule) =>
    rule.scope === 'custom' && closedOnlyBy(rule, 'PERMISSION_CUSTOM_ACCESS_REQUIRES_ENABLED_AUTHORIZATION');
  const counted = permissions.filter(
    (rule) => grantsRight(rule, 'read') && !holdsNoPermissionRow([rule], table, identity),
  );
  if (counted.length !== 1) return false;
  const [only] = counted;
  if (only.scope !== 'parent' || !closedOnlyBy(only, 'PERMISSION_PARENT_DISABLED')) return isIgnored(only);
  return permissions.some((rule) => isIgnored(rule) && key(rule.id) === key(only.parentPermissionId));
}
/**
 * Whether the visitor's web roles really hold no table permission row for a table: none of any scope or right, enabled or
 * not. A Custom Access permission that does not apply, one below another that does not apply or whose parent is inactive or
 * missing, and one without Read are rows, so a join that is recorded for no permission at all stays checked for them. A row
 * of Parent scope counts for every visitor, as does a row without a web role of its own: below a parent that does not apply,
 * a Parent permission takes no web role from it.
 */
export function holdsNoPermissionRow(permissions, table, identity) {
  const ids = new Set((identity.roleIds ?? []).map((roleId) => String(roleId).toLowerCase()));
  const names = new Set(identity.roles ?? []);
  names.add(isAnonymous(identity) ? 'Anonymous Users' : 'Authenticated Users');
  return !permissions.some(
    (permission) =>
      (permission.entity === table || permission.entity === '*') &&
      (permission.scope === 'parent' ||
        Boolean(permission.parentPermissionId) ||
        !(permission.roles?.length || permission.roleIds?.length) ||
        permission.roles?.some((name) => names.has(name)) ||
        permission.roleIds?.some((roleId) => ids.has(String(roleId).toLowerCase()))),
  );
}
const CLOSED_BY_MIRAGE = new Set([
  'PERMISSION_ROOT_ROLE_MISSING',
  'PERMISSION_PARENT_DISABLED',
  'PERMISSION_RELATIONSHIP_UNRESOLVED',
]);
/**
 * The permissions that count for the visitor on a joined table in Liquid. Left out, where every permission of the chain is
 * active: an exported one of a chain without any web role, with or without Read (recorded 2026-12-25, two runs: Global,
 * Contact, Account, and Parent below a Global one), a Global one of the state without a web role, and a Parent one whose
 * chain names web roles, none of them the visitor's (recorded 2026-12-24, two runs, for a parent of the same web role and one
 * without a web role). Any other permission of the state without a web role is a local rule for everybody, so it counts.
 *
 * For a visitor who is not signed in, a switched-off permission whose chain names no web role of theirs is left out too, and
 * so is a Parent one without a web role of its own below it, or one directly below a switched-off Global permission that
 * names its web roles (recorded 2026-12-25, two runs). `inactiveSourceParent` stands for the inactive permissions of the
 * export above a permission; they are not in `permissions`.
 */
export function liquidJoinPermissions(permissions, identity) {
  const byId = permissionsById(permissions);
  const hasRoles = (rule) => Boolean(rule.roles?.length || rule.roleIds?.length);
  // Mirage closes an exported permission without a web role, those below it, and one whose relationship it does not know. On
  // the site they are active.
  const isClosedWithoutRole = (rule) =>
    rule.withoutWebRole === true && !rule.switchedOff && CLOSED_BY_MIRAGE.has(rule.disabledCode);
  const isActive = (rule) =>
    (rule.enabled !== false && !rule.disabledCode && !rule.switchedOff) || isClosedWithoutRole(rule);
  // The web roles alone decide: the scope of a Parent permission would count for everybody.
  const isOfOthers = ({ entity, roles, roleIds }) =>
    holdsNoPermissionRow([{ entity, roles, roleIds }], entity, identity);
  // Switched off by a person, not closed by Mirage.
  const isSwitchedOff = (rule) => rule.enabled === false && (rule.switchedOff || !rule.disabledCode);
  const hasNoOwnRole = (rule) => (rule.ownRoleIds ? !rule.ownRoleIds.length : rule.inheritedRoles || !hasRoles(rule));
  /** The permission and those above it; null where one is missing or they form a cycle. */
  const chainOf = (rule) => {
    const chain = new Set();
    for (let at = rule; at && !chain.has(at); at = byId.get(key(at.parentPermissionId))) {
      chain.add(at);
      if (!at.parentPermissionId) return [...chain];
      if (byId.has(key(at.parentPermissionId))) continue;
      return at.inactiveSourceParent ? [...chain, { ...at.inactiveSourceParent, enabled: false }] : null;
    }
    return null;
  };
  const isSwitchedOffForVisitor = (rule) => {
    const chain = isAnonymous(identity) && chainOf(rule);
    if (!chain || !chain.filter(hasRoles).every(isOfOthers)) return false;
    if (isSwitchedOff(rule) || (hasNoOwnRole(rule) && chain.some(isSwitchedOff))) return true;
    // A web role of its own is recorded only directly below a switched-off Global permission of that role.
    const above = chain[1];
    return Boolean(
      rule.scope === 'parent' &&
      above &&
      isSwitchedOff(above) &&
      (above.scope ?? 'global') === 'global' &&
      rule.roles?.every((role) => above.roles?.includes(role)),
    );
  };
  const counts = (rule) => {
    if (!rule.parentPermissionId)
      return hasRoles(rule) || !isActive(rule) || !(rule.withoutWebRole || (rule.scope ?? 'global') === 'global');
    const chain = new Set();
    for (let at = rule; at; at = at.parentPermissionId && byId.get(key(at.parentPermissionId))) {
      if (chain.has(at) || !isActive(at)) return true;
      chain.add(at);
      // A missing parent.
      if (at.parentPermissionId && !byId.has(key(at.parentPermissionId))) return true;
    }
    const named = [...chain].filter(hasRoles);
    return named.length ? !named.every(isOfOthers) : ![...chain].every((at) => at.withoutWebRole);
  };
  return permissions.filter((rule) => !isSwitchedOffForVisitor(rule) && counts(rule));
}
/**
 * What the portal does with the rows of a table that the view of a grid joins, by the kind of join: 'unchecked' reads them
 * without a table permission, where that is recorded for the grid and the table; 'checked' keeps the permission. null is not
 * recorded: the pipeline decides, so the default one checks the rows and native-classic does not.
 */
const VIEW_JOIN_READS = {
  direct: 'unchecked', // from the listed table to another table (recorded 2026-12-23)
  listedTable: 'unchecked', // from the listed table back to itself (recorded 2026-12-24, two runs)
  nested: 'unchecked', // from such a joined table on to another table, outer at every level (recorded 2026-12-24, two runs)
  manyToMany: 'unchecked', // the pair of a many-to-many join, both of one link type (recorded 2026-12-24, two runs)
  anyFilter: 'unchecked', // a link with link-type="any" in a filter of the listed table (recorded 2026-12-24, two runs)
  filter: null,
  unrecorded: null,
};
const isIntersectLink = (node) => /^(?:true|1)$/i.test(node.attrs.intersect ?? '');
// A FetchXML join without a link-type is an inner join.
export const isOuterLink = (node) => /^outer$/i.test(node.attrs['link-type'] ?? '');
const linksOf = (node) => node.children.filter((child) => child.name === 'link-entity');
/** Whether a link in a filter stands directly in a filter of the listed table, asks for any row and has no links of its own. */
const isLoneAnyLink = ({ link, owner }, root) =>
  owner === root && link.attrs['link-type'] === 'any' && !linksOf(link).length;
/**
 * Whether a link to an intersect table leads from the listed table along a many-to-many relationship (`intersects`, the
 * proven ones) to one other table and ends there, both links of one type.
 */
function isManyToManyPair({ link, owner }, root, { tableOf, intersects }) {
  const [far, ...others] = linksOf(link);
  const pair = owner === root && far && !others.length && isOuterLink(far) === isOuterLink(link);
  return (
    Boolean(pair) &&
    intersects.has(link) &&
    !linksOf(far).length &&
    tableOf(far.attrs.name) !== tableOf(root.attrs.name)
  );
}
/** `ownerKind` is the kind of the join that this one stands in: below a kind that is not recorded, neither is this one. */
function viewJoinKind(join, root, { tableOf, intersects, ownerKind }) {
  const { link, owner, inFilter } = join;
  const listed = () => tableOf(link.attrs.name) === tableOf(root.attrs.name);
  if (inFilter) return isLoneAnyLink(join, root) && !listed() ? 'anyFilter' : 'filter';
  if (isIntersectLink(link)) return isManyToManyPair(join, root, { tableOf, intersects }) ? 'manyToMany' : 'unrecorded';
  if (isIntersectLink(owner)) return ownerKind === 'manyToMany' ? 'manyToMany' : 'unrecorded';
  if (owner === root) return listed() ? 'listedTable' : 'direct';
  return !listed() && (ownerKind === 'direct' || ownerKind === 'nested') ? 'nested' : 'unrecorded';
}
/**
 * The links of a grid's view whose rows are read without a table permission, each with whether that is recorded. `grid` is
 * what is recorded for the grid, in the words of VIEW_JOIN_READS, and `nestedJoins` the same for its joins inside a join.
 * `recorded` tells whether that holds for one link, with its visitor and its table; it gets whether the link is a join inside
 * a join, whether it and every join around it are outer joins, its kind and the links that lead to it, itself the last one.
 * `opens` tells whether the pipeline reads a link without a check where nothing is recorded.
 */
export function openViewJoins(
  root,
  { tableOf, mappings, grid = null, nestedJoins = grid, recorded = () => true, opens = () => false },
) {
  const open = new Map();
  const kinds = new Map();
  const { intersects } = manyToManyJoins({ root, mappings, tableOf });
  // The links that are outer joins inside outer joins only, up to the listed table.
  const outer = new Set([root]);
  // The links that lead from the listed table to each one, itself the last one.
  const paths = new Map([[root, []]]);
  for (const join of linksBelow(root)) {
    const kind = viewJoinKind(join, root, { tableOf, intersects, ownerKind: kinds.get(join.owner) });
    kinds.set(join.link, kind);
    const path = [...paths.get(join.owner), join.link];
    paths.set(join.link, path);
    if (outer.has(join.owner) && isOuterLink(join.link)) outer.add(join.link);
    const nested = kind === 'nested';
    let read = nested ? nestedJoins : grid;
    // The pair of a many-to-many join has no permission of its own: what holds for the far table holds for both links.
    const judged = kind === 'manyToMany' && isIntersectLink(join.link) ? linksOf(join.link)[0] : join.link;
    if (read === 'unchecked' && !recorded(judged, { nested, outerChain: outer.has(join.link), kind, path }))
      read = null;
    const reads = [read, VIEW_JOIN_READS[kind]];
    const shown = reads.every((value) => value === 'unchecked');
    if (shown || (!reads.includes('checked') && opens(join.link))) open.set(join.link, shown);
  }
  return open;
}
/** Tells the developer which joined tables of a view every visitor of the grid can read. */
function reportViewJoins(context, grants) {
  const { portalView, root, authoredLinks, tableOf } = context;
  if (!portalView || !grants.length) return;
  const open = portalView.openLinks(root);
  // The links that the grid adds itself, to its parent row for example, are no joins of the view.
  const joins = [...open.keys()].filter((link) => !portalView.addedLinks?.includes(authoredLinks.indexOf(link)));
  if (!joins.length) return;
  const pairs = manyToManyJoins(context);
  // A pair that is recorded as open is read whole (openStructuralEdge in data.mjs).
  const reported = joins.filter(
    (link) => !onlyLeadsOn(pairs, link) && (open.get(link) || !hasCheckedPairs(pairs, link)),
  );
  for (const [table, links] of Map.groupBy(reported, (link) => tableOf(link.attrs.name))) {
    if (selectPermissionGrants(context, table, 'read').some(opensEveryRow)) continue;
    const reason = links.some((link) => open.get(link))
      ? 'The portal applies no table permission to a joined table of a list or a subgrid, their Excel and CSV downloads, the calendar of a list, an entityview, or a lookup or associate dialog'
      : 'With tablePermissionQueryPipeline native-classic, Mirage applies no table permission to this join, and what a hosted site does here is not recorded';
    const who = isAnonymous(context.identity)
      ? 'every visitor of the list, also one who is not signed in,'
      : 'every signed-in visitor of the list';
    context.diagnostics.push({
      code: 'PERMISSION_VIEW_JOIN_UNCHECKED',
      severity: 'warning',
      table,
      view: portalView.name,
      message: `The view "${portalView.name}" joins ${table}. ${reason}, so ${who} can see or test the rows of ${table} that it joins. To hide them, remove the join and its columns from the view.`,
    });
  }
}
/** The distinct attribute the portal sends: forced under scoped grants, else a default of the lane that asks for one. */
function writeDistinct(context, grantIds) {
  const { tree, diagnostics, forceScopedDistinct, defaultDistinct, defaultGlobalDistinct } = context;
  if (meetsEveryRow(grantIds)) return;
  const global = grantIds.some((grant) => (grant.scope ?? 'global') === 'global');
  if (forceScopedDistinct && !global) {
    if (/^(?:false|0)$/i.test(String(tree.attrs.distinct ?? '')))
      diagnostics.push({
        code: 'PERMISSION_QUERY_DISTINCT_FORCED',
        message:
          'The query says distinct="false", but the portal sends distinct="true" under a permission that is not Global.',
      });
    tree.attrs.distinct = 'true';
  } else if (defaultDistinct && (defaultGlobalDistinct || !global)) tree.attrs.distinct ??= 'true';
}
/** A query that a permission directly below an inactive parent opens has no distinct and no join (recorded 2026-12-23, two runs). */
const meetsEveryRow = (grants) => grants.some(belowInactiveParent);
function finishPermissionQuery(context, permissionGranted, grantIds = []) {
  const { tree, root, forceScopedDistinct, operation, unscopedCreate } = context;
  // Every row of the root table, without a permission in the query and without distinct.
  const opensRoot = context.normalizeQuery && permissionGranted && unscopedCreate && operation === 'create';
  if (
    context.normalizeQuery &&
    permissionGranted &&
    !grantIds.some((grant) => (grant.scope ?? 'global') === 'global') &&
    !meetsEveryRow(grantIds) &&
    !forceScopedDistinct &&
    /^(?:false|0)$/i.test(String(tree.attrs.distinct ?? ''))
  )
    context.diagnostics.push({
      code: 'PERMISSION_QUERY_DISTINCT_FALSE_UNQUALIFIED',
      message:
        'Captured scoped queries qualify the default distinct=true shape; explicit distinct=false remains authored and unqualified.',
    });
  const finalLinks = [...walk(tree)].filter((element) => element.name === 'link-entity');
  const permissionLinkCount = context.generatedNodes.size;
  if (context.normalizeQuery && permissionGranted) {
    if (!opensRoot) writeDistinct(context, grantIds);
    if (context.liquidTag) writeLiquidQueryDefaults(tree);
  }
  return {
    operation,
    opensRoot,
    xml: context.normalizeQuery ? serializePermissionFetchXml(tree) : context.xml,
    authoredXml: context.xml,
    authoredLinkCount: context.authoredLinks.length,
    permissionLinkCount,
    totalLinkCount: context.authoredLinks.length + permissionLinkCount,
    generatedLinkOrdinals: finalLinks.flatMap((element, index) => (context.generatedNodes.has(element) ? [index] : [])),
    authoredLinkOrdinals: context.authoredLinks.map((link) => finalLinks.indexOf(link)),
    generatedLinkAliases: finalLinks
      .filter((element) => context.generatedNodes.has(element))
      .map((element) => element.attrs.alias)
      .filter(Boolean),
    generatedTerminalConditions: root.children
      .filter((element) => element.permissionFilter)
      .flatMap((element) =>
        [...walk(element)].filter((child) => child.name === 'condition').map((child) => ({ ...child.attrs })),
      ),
    permissionGranted,
    globalPermissionGranted: permissionGranted && grantIds.some((grant) => (grant.scope ?? 'global') === 'global'),
    grantIds: grantIds.map((grant) => grant.id),
    qualification: 'modeled',
    diagnostics: context.diagnostics,
    grantPaths: context.grantPaths,
    multiplicativePaths: context.grantPaths.filter((path) => path.multiplicative),
  };
}

function selectPermissionGrants(context, entity, right) {
  const { rules, identity, permissions } = context;
  if (rules) return rules(entity, right, identity);
  const selected = permissions.filter((grant) =>
    isSelectedGrant(grant, entity, right, identity, context.availableRoles, context.availableIds),
  );
  return decidingGrants(selected, right);
}

function isSelectedGrant(grant, entity, right, identity, availableRoles, availableIds) {
  return (
    grant.enabled !== false &&
    (grant.entity === entity || grant.entity === '*') &&
    grantsRight(grant, right) &&
    (identity.roleSource === 'memberships' && (grant.imported || grant.roleIds?.length)
      ? (grant.roleIds ?? []).some((role) => availableIds.has(key(role)))
      : !grant.roles?.length || grant.roles.some((role) => availableRoles.has(role)))
  );
}

function orderPermissionGrants(context, entity, selectedGrants) {
  const { grantOrder } = context;
  if (!grantOrder) return selectedGrants;
  const groups = grantOrder.tables?.[entity];
  if (groups) {
    const ranks = new Map(groups.flatMap((group, index) => group.map((id) => [key(id), index])));
    if (selectedGrants.some((grant) => !ranks.has(key(grant.id))))
      throw new DataError(
        'Observed permission order does not cover a selected source grant.',
        501,
        'PermissionGrantOrderUnqualified',
      );
    return [...selectedGrants].sort((a, b) => ranks.get(key(a.id)) - ranks.get(key(b.id)));
  }
  if (selectedGrants.length > 1 && !selectedGrants.some((grant) => (grant.scope ?? 'global') === 'global'))
    throw new DataError(
      'Multiple grants have no observed order for this table.',
      501,
      'PermissionGrantOrderUnqualified',
    );
  return selectedGrants;
}

function compileLinkedPermission(context, ordinal) {
  if (context.uncheckedLinks.has(context.authoredLinks[ordinal])) return;
  const link = context.authoredLinks[ordinal];
  if (!link) throw new DataError('Authored permission link ordinal is invalid.', 400, 'InvalidPermission');
  const linkedGrants = orderPermissionGrants(
    context,
    link.attrs.name,
    selectPermissionGrants(context, link.attrs.name, 'read'),
  );
  if (linkedGrants.some(opensEveryRow)) return;
  if (!addLinkedAlternatives(context, link, linkedGrants))
    throw new DataError('Table permission denies the authored linked table.', 403, 'PermissionDenied', {
      operation: 'read',
      table: link.attrs.name,
    });
}

/**
 * Writes the permissions of a joined table into its link, unless one of them is Global or the visitor holds none
 * (Contact, Account and Parent permissions recorded 2026-12-22 and 2026-12-23, two runs each; Self and Custom ones follow
 * the same shape). Without a permission to read the table, Liquid returns all its rows (recorded 2026-12-23, two runs).
 * When the visitor meets none of them, as an Account permission without an account, the link matches no row. A caller that
 * checks the rows itself gets the recorded shape only: local data may lack the contact or account row that shape needs.
 */
function writeLinkFilters(context) {
  const open = new Set(),
    closed = new Set();
  const pairs = manyToManyJoins(context);
  /** Whether a link without a usable permission gets no filter. Notes its table for the findings. */
  const staysOpen = (link, table) => {
    if (onlyLeadsOn(pairs, link)) return true;
    const opened = context.opensLink(link, context.root);
    (opened ? open : closed).add(table);
    return opened;
  };
  for (const link of context.authoredLinks) {
    if (context.uncheckedLinks.has(link)) continue;
    const table = context.tableOf(link.attrs.name);
    const grants = selectPermissionGrants(context, table, 'read');
    if (!grants.length && staysOpen(link, table)) continue;
    if (needsLinkFilter(context, grants) && !addLinkedAlternatives(context, link, grants))
      addLinkFilter(link, [node('condition', { attribute: primaryPermissionKey(context, table), operator: 'null' })]);
  }
  reportOpenLinks(context, open);
  if (context.liquidTag) reportClosedLinks(context, closed);
}

function reportOpenLinks(context, tables) {
  for (const table of tables)
    context.diagnostics.push({
      code: 'PERMISSION_JOIN_WITHOUT_READ',
      severity: 'warning',
      table,
      message: `The query joins ${table}, which no table permission lets the visitor read. Liquid on the portal then returns all its rows. Add a table permission with Read on ${table} for the visitor's web role, or remove the join.`,
    });
}

function reportClosedLinks(context, tables) {
  for (const table of tables)
    context.diagnostics.push({
      code: 'PERMISSION_JOIN_NOT_RECORDED',
      severity: 'warning',
      table,
      message: `The query joins ${table}, which no table permission lets the visitor read. What a hosted site shows of ${table} in this query is not recorded, and it can be every row. Mirage shows none. Add a table permission with Read on ${table} for the visitor's web role, or remove the join.`,
    });
}

function needsLinkFilter(context, grants) {
  if (!grants.length) return !context.rowsChecked;
  if (grants.some(opensEveryRow)) return false;
  return !(context.rowsChecked && grants.some((grant) => principalMissing(context, grant)));
}

/** The portal writes filters before links, in a link as in the entity: the filter precedes the author's nested links. */
function addLinkFilter(link, children) {
  const nested = link.children.findIndex((child) => child.name === 'link-entity');
  link.children.splice(nested < 0 ? link.children.length : nested, 0, node('filter', { type: 'and' }, children));
}

/** Adds the filter with one existential path per grant to a link; false when no grant has a path. */
function addLinkedAlternatives(context, link, linkedGrants) {
  const alternatives = [],
    seen = new Set();
  for (const grant of linkedGrants) {
    const result = linkedAlternative(context, link, grant);
    if (!result) continue;
    const signature = JSON.stringify(result.alternative);
    if (seen.has(signature)) continue;
    seen.add(signature);
    alternatives.push(result.alternative);
    context.grantPaths.push(...result.grantPaths);
    for (const element of walk(result.alternative))
      if (element.name === 'link-entity') context.generatedNodes.add(element);
  }
  if (!alternatives.length) return false;
  addLinkFilter(link, [node('filter', { type: 'or' }, alternatives)]);
  return true;
}

function linkedAlternative(context, link, grant) {
  if (grant.scope === 'custom')
    return {
      alternative: customTablePermissionFilter(grant.permissionFetchXml, grant.entity),
      grantPaths: [{ ...describeGrantPath(grant, []), authoredTable: link.attrs.name }],
    };
  let firstSelection = true;
  const single = compilePermissionFetchXml(
    `<fetch><entity name="${xmlEscapeAttribute(context.tableOf(link.attrs.name))}" /></fetch>`,
    {
      permissions: context.permissions,
      identity: context.identity,
      mappings: context.mappings,
      maxPathDepth: context.maxPathDepth,
      contactPath: context.contactPath,
      rules: (entity, right) => {
        if (firstSelection) {
          firstSelection = false;
          return [grant];
        }
        return selectPermissionGrants(context, entity, right);
      },
    },
  );
  if (!single.permissionGranted) return null;
  const singleRoot = parseXmlDocument(single.xml, { root: 'fetch' }).children.find(
    (element) => element.name === 'entity',
  );
  const terminal = [...walk(singleRoot)].find((element) => element.name === 'condition');
  const path = singleRoot.children.find((element) => element.name === 'link-entity');
  const ancestor = linkedGrantAncestor(grant, context.permissions);
  if (!terminal || !ancestor) return null;
  const last = normalizeLinkedPath(path);
  const principal = ancestor.scope === 'account' ? 'account' : 'contact';
  const condition = node(
    'condition',
    Object.fromEntries(Object.entries(terminal.attrs).filter(([name]) => name !== 'entityname')),
    structuredClone(terminal.children),
  );
  return {
    alternative: makeLinkedAlternative(path, last, terminal, ancestor, condition, {
      name: principal,
      idColumn: primaryPermissionKey(context, principal),
      missing: principalMissing(context, ancestor),
    }),
    grantPaths: single.grantPaths.map((item) => ({ ...item, authoredTable: link.attrs.name, multiplicative: false })),
  };
}

function linkedGrantAncestor(grant, permissions) {
  let ancestor = grant;
  const visited = new Set();
  while (ancestor?.scope === 'parent' && !ancestor.observedOrphanParent) {
    if (visited.has(key(ancestor.id))) break;
    visited.add(key(ancestor.id));
    ancestor = permissions.find(
      (candidate) => key(candidate.id) === key(ancestor.parentPermissionId ?? ancestor.parentId),
    );
  }
  return ancestor;
}

/**
 * Whether local data lacks the contact or account row that the filter of this permission ends at. In the Liquid tag a visitor
 * who is not signed in needs none: the portal writes the whole filter with the empty id (recorded 2026-12-25, two runs).
 */
function principalMissing(context, grant) {
  if (context.liquidTag && isAnonymous(context.identity)) return false;
  const { scope, identityRelationship, observedOrphanParent } = linkedGrantAncestor(grant, context.permissions) ?? {};
  if (!['contact', 'account'].includes(scope) || identityRelationship || observedOrphanParent) return false;
  const { accountId, contactId, id } = context.identity;
  const value = scope === 'account' ? accountId : (contactId ?? id);
  return !value || !context.principalExists(scope, value);
}

function normalizeLinkedPath(path) {
  let last = path;
  if (!path) return last;
  for (;;) {
    delete last.attrs.alias;
    last.attrs['link-type'] = last === path ? 'any' : 'inner';
    const next = last.children.find((element) => element.name === 'link-entity');
    if (!next) break;
    last = next;
  }
  return last;
}

// The path ends in a link to the visitor's own contact or account row. Local data may lack that row; the last column is
// then compared with its id instead, which selects the same rows.
function makeLinkedAlternative(path, last, terminal, ancestor, condition, principal) {
  let alternative = path;
  if (
    ancestor.identityRelationship ||
    ancestor.scope === 'self' ||
    principal.missing ||
    ancestor.observedOrphanParent ||
    (ancestor.scope ?? 'global') === 'global'
  ) {
    const filter = node('filter', {}, [condition]);
    if (last) last.children.push(filter);
    else alternative = condition;
    return alternative;
  }
  const principalKey = principal.idColumn;
  const principalLink = node(
    'link-entity',
    { name: principal.name, from: principalKey, to: terminal.attrs.attribute, 'link-type': path ? 'inner' : 'any' },
    [
      node('filter', {}, [
        node(
          'condition',
          {
            attribute: principalKey,
            operator: terminal.attrs.operator,
            ...(terminal.attrs.value != null ? { value: terminal.attrs.value } : {}),
          },
          structuredClone(terminal.children),
        ),
      ]),
    ],
  );
  if (last) last.children.push(principalLink);
  else alternative = principalLink;
  return alternative;
}

function compileScopedPermissionPaths(context, grants, rank) {
  const aliases = new Set([...walk(context.tree)].map((element) => element.attrs.alias).filter(Boolean));
  const sequence = new Map();
  if (context.seedAliasesFromAuthoredLinks)
    for (const link of context.authoredLinks.filter((link) => link.attrs.alias))
      sequence.set(link.attrs.name, (sequence.get(link.attrs.name) ?? 0) + 1);
  const state = { aliases, sequence, links: [], conditions: [], seenPaths: new Set(), accepted: [] };
  // The recorded query keeps the permission filter without a condition. No other permission is here then (decidingGrants).
  const open = grants.filter(belowInactiveParent);
  state.accepted.push(...open);
  context.grantPaths.push(...open.map((grant) => describeGrantPath(grant, [])));
  if (!open.length) for (const grant of grants) addScopedGrantPath(context, state, grant);
  if (!state.accepted.length) return finishPermissionQuery(context, false);
  const permissionFilter = node('filter', { type: 'and' }, [
    node('filter', { type: 'or', hint: 'union' }, state.conditions),
  ]);
  permissionFilter.permissionFilter = true;
  const firstLink = context.root.children.findIndex((element) => element.name === 'link-entity');
  if (firstLink < 0) context.root.children.push(permissionFilter);
  else context.root.children.splice(firstLink, 0, permissionFilter);
  context.root.children.push(...state.links);
  context.root.children.sort((left, right) => (rank[left.name] ?? 4) - (rank[right.name] ?? 4));
  return finishPermissionQuery(context, true, state.accepted);
}

function addScopedGrantPath(context, state, grant) {
  if (grant.scope === 'custom') {
    const filter = customTablePermissionFilter(grant.permissionFetchXml, grant.entity);
    const signature = JSON.stringify(filter);
    if (state.seenPaths.has(signature)) return;
    state.seenPaths.add(signature);
    state.accepted.push(grant);
    context.grantPaths.push(describeGrantPath(grant, []));
    state.conditions.push(filter);
    return;
  }
  const path = permissionGrantPath(context, state, grant);
  if (!path) return;
  // Equal paths are not merged: each permission adds its joins and its condition (recorded 2026-12-24, two runs).
  state.accepted.push(grant);
  context.grantPaths.push(describeGrantPath(grant, path.descriptors));
  const joins = buildPermissionJoins(context, state, path.descriptors);
  state.conditions.push(
    node('condition', { ...(joins.terminalAlias ? { entityname: joins.terminalAlias } : {}), ...path.terminal }),
  );
  if (joins.first) state.links.push(joins.first);
}

function permissionGrantPath(context, state, grant) {
  const descriptors = [],
    seen = new Set();
  let current = grant,
    right = context.operation,
    terminal;
  while (current) {
    const currentKey = key(current.id);
    if (seen.has(currentKey) || descriptors.length > context.maxPathDepth)
      throw new DataError('Cyclic or excessive parent table permission path.', 400, 'InvalidPermission');
    seen.add(currentKey);
    const step = permissionPathStep(context, state, current, { descriptors, right });
    if (step.terminal) {
      terminal = step.terminal;
      break;
    }
    if (step.next) {
      ({ next: current, right } = step);
      continue;
    }
    break;
  }
  if (terminal) return { descriptors, terminal };
  context.diagnostics.push({
    code: 'PERMISSION_QUERY_PATH_UNRESOLVED',
    permissionId: grant.id,
    message: 'This grant has no complete enabled path to an applicable identity or global ancestor.',
  });
  return null;
}

function permissionPathStep(context, state, current, path) {
  const { descriptors } = path;
  const scope = current.scope ?? 'global';
  // Two levels below an inactive permission a query asks for a filled lookup and joins nothing (recorded 2026-12-23: the rows
  // and the query of Liquid in two runs, the query of fetchXml in one).
  if (filledLookup(current)) return { terminal: { attribute: filledLookup(current), operator: 'not-null' } };
  if (current.observedOrphanParent?.field) {
    context.diagnostics.push({
      code: 'PERMISSION_OBSERVED_ORPHAN_UNRESTRICTED',
      permissionId: current.id,
      message:
        'An explicitly observed inactive-parent profile replaced the missing identity path with a not-null parent lookup.',
    });
    return { terminal: { attribute: current.observedOrphanParent.field, operator: 'not-null' } };
  }
  if (scope === 'parent') return parentPermissionStep(context, state, current, path);
  if (scope === 'global')
    return { terminal: { attribute: primaryPermissionKey(context, current.entity), operator: 'not-null' } };
  if (!['contact', 'account', 'self'].includes(scope)) return {};
  const value = visitorId(context.identity, scope);
  if (!value) return {};
  return { terminal: identityPermissionTerminal(context, current, scope, value, descriptors) };
}

function parentPermissionStep(context, state, current, { descriptors, right: below }) {
  const relationship = current.relationship;
  state.byId ??= permissionsById(context.permissions);
  const parent = state.byId.get(key(current.parentPermissionId ?? current.parentId));
  const right = parentRight(below, current, {
    direct: descriptors.length === 0,
    signedIn: !isAnonymous(context.identity),
    contactPath: context.contactPath,
    byId: state.byId,
  });
  if (
    !parent ||
    parent.enabled === false ||
    !relationship?.entity ||
    !relationship.from ||
    !relationship.to ||
    relationship.entity !== parent.entity ||
    !selectPermissionGrants(context, parent.entity, right).some((candidate) => key(candidate.id) === key(parent.id))
  )
    return {};
  descriptors.push(relationship);
  return { next: parent, right };
}

function identityPermissionTerminal(context, current, scope, value, descriptors) {
  if (current.identityRelationship) {
    descriptors.push(current.identityRelationship);
    return { attribute: primaryPermissionKey(context, current.identityRelationship.entity), operator: 'eq', value };
  }
  let attribute = current.field;
  if (attribute == null) attribute = defaultIdentityPermissionField(context, current, scope);
  return { attribute, operator: 'eq', value };
}

function defaultIdentityPermissionField(context, current, scope) {
  if (scope === 'self') return primaryPermissionKey(context, current.entity);
  if (scope === 'account') return 'parentcustomerid';
  return 'contactid';
}

function primaryPermissionKey(context, entity) {
  return context.mappings[entity]?.idColumn ?? `${entity}id`;
}

/**
 * Tables that one grant's own path step reads besides its table and its parent grant's table, as the generated joins
 * (permissionJoin, permissionIntersectJoin) and the local evaluator follow them: the intersect of a many-to-many Parent
 * relationship, and the identity table of an identity relationship with its intersect. Global, Custom Access and
 * observed-orphan grants follow no relationship.
 */
export function permissionPathTables(grant) {
  const scope = grant?.scope ?? 'global';
  if (scope === 'global' || scope === 'custom' || grant.observedOrphanParent?.field) return [];
  const identity = grant.identityRelationship;
  if (identity) return [identity.entity, identity.intersect?.entity].filter(Boolean);
  if (scope !== 'parent') return [];
  return [grant.relationship?.intersect?.entity].filter(Boolean);
}

/**
 * The permissions of the queried table that add the same join, by name or else by id. The portal sends a join for each of
 * them (recorded 2026-12-23, two runs).
 */
export function repeatedPermissionJoins(grantPaths, permissions) {
  const names = new Map(permissions.map((grant) => [key(grant.id), grant.name || grant.id])),
    groups = new Map();
  for (const { grantId, tables, links, authoredTable } of grantPaths) {
    if (authoredTable || !links.length) continue;
    const signature = JSON.stringify(links);
    const group = groups.get(signature) ?? { tables, permissions: [] };
    group.permissions.push(names.get(key(grantId)) ?? grantId);
    groups.set(signature, group);
  }
  return [...groups.values()].filter((group) => group.permissions.length > 1);
}
function describeGrantPath(grant, descriptors) {
  return {
    grantId: grant.id,
    tables: [grant.entity, ...descriptors.map((relation) => relation.entity)],
    links: descriptors.map(({ entity, from, to, many, intersect }) => ({
      entity,
      from,
      to,
      many: many === true,
      ...(intersect ? { intersect: { entity: intersect.entity, from: intersect.from, to: intersect.to } } : {}),
    })),
    multiplicative: descriptors.some((relation) => relation.many === true || Boolean(relation.intersect)),
  };
}

function buildPermissionJoins(context, state, descriptors) {
  let first, last, terminalAlias;
  for (const relationship of descriptors) {
    const result = permissionJoin(context, state, relationship);
    if (last) last.children.push(result.first);
    else first = result.first;
    last = result.last;
    terminalAlias = result.terminalAlias;
  }
  return { first, terminalAlias };
}

function permissionJoin(context, state, relationship) {
  if (!relationship.intersect) {
    const terminalAlias = nextPermissionAlias(state, relationship.entity);
    const join = node('link-entity', {
      name: relationship.entity,
      from: relationship.to,
      to: relationship.from,
      alias: terminalAlias,
      'link-type': 'outer',
    });
    context.generatedNodes.add(join);
    return { first: join, last: join, terminalAlias };
  }
  return permissionIntersectJoin(context, state, relationship);
}

function permissionIntersectJoin(context, state, relationship) {
  const edge = relationship.intersect;
  if (!edge.entity || !edge.from || !edge.to)
    throw new DataError('Permission intersect relationship is incomplete.', 400, 'InvalidPermission');
  const intersection = node('link-entity', {
    name: edge.entity,
    from: edge.from,
    to: relationship.from,
    'link-type': 'outer',
    visible: 'false',
    intersect: 'true',
  });
  const terminalAlias = nextPermissionAlias(state, relationship.entity);
  const join = node('link-entity', {
    name: relationship.entity,
    from: relationship.to,
    to: edge.to,
    alias: terminalAlias,
    'link-type': 'outer',
  });
  intersection.children.push(join);
  context.generatedNodes.add(intersection);
  context.generatedNodes.add(join);
  return { first: intersection, last: join, terminalAlias };
}

function nextPermissionAlias(state, entity) {
  let index = state.sequence.get(entity) ?? 0,
    result;
  do {
    result = `generated_alias_${entity}_${index++}`;
  } while (state.aliases.has(result));
  state.sequence.set(entity, index);
  state.aliases.add(result);
  return result;
}
