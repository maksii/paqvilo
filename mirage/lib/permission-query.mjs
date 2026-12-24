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
 * What a read asks of the permissions above a Parent scope. Rule callbacks receive these names in place of an operation.
 * PARENT_OF_READ asks for Read. DIRECT_PARENT_OF_READ asks a Contact permission for no right at all, and any other one for
 * Read. In both cases the parent permission must be enabled and held by the visitor, and its scope filters the child rows.
 */
const PARENT_OF_READ = 'parent-of-read';
export const DIRECT_PARENT_OF_READ = 'direct-parent-of-read';
export const isParentOfRead = (right) => right === PARENT_OF_READ || right === DIRECT_PARENT_OF_READ;
const isLookup = (relationship) => Boolean(relationship) && !relationship.intersect && relationship.many !== true;
/**
 * What `operation` on a row under the Parent permission `grant` asks of its parent permission. Without Read there, only
 * this read is recorded (2026-12-22, two runs): a signed-in visitor, one step by a lookup to a Contact permission.
 * `direct`: `grant` is on the table that is read, not further up its chain.
 */
export function parentRight(operation, grant, { direct = false, signedIn = false } = {}) {
  if (operation === 'read' && direct && signedIn && isLookup(grant.relationship)) return DIRECT_PARENT_OF_READ;
  return operation === 'read' || isParentOfRead(operation) ? PARENT_OF_READ : 'read';
}
/** Whether the rights of a permission answer an operation, or what a read asks of a parent permission. */
export const grantsRight = (grant, right) =>
  (right === DIRECT_PARENT_OF_READ && grant.scope === 'contact') ||
  (grant.operations ?? ['read']).includes(isParentOfRead(right) ? 'read' : right);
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
 * that lost its link-type, which is refused with every link inside it (recorded 2026-12-23, two runs). A link inside an
 * any link was not recorded and keeps its permission.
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
    bypass = false,
    maxPathDepth = 32,
    linkedPermissionOrdinals = [],
    grantOrder,
    unscopedCreate = false,
    defaultDistinct = true,
    defaultGlobalDistinct = defaultDistinct,
    forceScopedDistinct = false,
    seedAliasesFromAuthoredLinks = false,
    liquidTag = false,
    writeLinkedPermissions = false,
    rowsChecked = false,
    tableOf = (name) => name,
    opensLink = () => false,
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
    principalExists,
    checksAnyLinks,
    portalView,
    authoredLinkCount: [...walk(tree)].filter((element) => element.name === 'link-entity').length,
    authoredLinks: [...walk(tree)].filter((element) => element.name === 'link-entity'),
    generatedNodes: new Set(),
    diagnostics: [],
    grantPaths: [],
    normalizeQuery: false,
  };
  if (bypass || identity.admin) return finishPermissionQuery(context, true);
  context.uncheckedLinks = new Set(
    checksAnyLinks ? anyFilterLinks(tree).filter((link) => opensLink(link, root)) : uncheckedFilterLinks(tree),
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
  // The Liquid Create right asserts table creation
  // eligibility and executes the authored read without scoped permission joins.
  // The caller opts into this contract only for its Liquid lane.
  if (unscopedCreate && operation === 'create') {
    if (grantOrder && grantOrder.normalizedGraphHash !== permissionOrderGraphFingerprint(permissions))
      throw new DataError(
        'Observed permission order does not match the current source graph.',
        501,
        'PermissionGrantOrderUnqualified',
      );
    return finishPermissionQuery(context, grants.length > 0, grants);
  }
  if (grantOrder) {
    if (grantOrder.normalizedGraphHash !== permissionOrderGraphFingerprint(permissions))
      throw new DataError(
        'Observed permission order does not match the current source graph.',
        501,
        'PermissionGrantOrderUnqualified',
      );
    grants = orderPermissionGrants(context, root.attrs.name, grants);
  }
  // The classic API lane constrains each authored linked table using
  // existential paths to its principal. The Liquid tag does so for a table under
  // Contact permissions, or Parent permissions of a contact (recorded 2026-12-22).
  // These paths come from source permissions, never a recorded query template.
  for (const ordinal of linkedPermissionOrdinals)
    compileLinkedPermission(context, ordinal, (entity, selected) => orderPermissionGrants(context, entity, selected));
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
export const anyFilterLinks = (tree) => filterLinks(tree).filter((link) => link.attrs['link-type'] === 'any');
/** These links and every link inside them. */
const withNestedLinks = (links) =>
  links.flatMap((link) => [...walk(link)].filter((element) => element.name === 'link-entity'));
/** Tells the developer which joined tables a visitor can test beyond the rows that table permissions let them read. */
function reportAnyLinks(context, grants) {
  if (!grants.length) return;
  const links = anyFilterLinks(context.tree).filter((link) => context.uncheckedLinks.has(link));
  const tables = new Set(links.map((link) => context.tableOf(link.attrs.name)));
  for (const table of tables)
    if (!selectPermissionGrants(context, table, 'read').some(opensEveryRow))
      context.diagnostics.push({
        code: 'PERMISSION_ANY_LINK_UNCHECKED',
        severity: 'warning',
        table,
        message: `The query tests rows of ${table} with link-type="any" in a filter. The portal applies no table permission there, so the result can depend on rows that the visitor may not read. Remove the condition, or join ${table} outside the filter under a table permission with Read.`,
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
/**
 * What the portal does with the rows of a table that the view of a grid joins, by the kind of join: 'unchecked' reads them
 * without a table permission, 'checked' keeps the permission. null is not recorded: the pipeline decides, so the default one
 * checks the rows and native-classic does not.
 */
const VIEW_JOIN_READS = {
  direct: 'unchecked', // from the listed table to another table (recorded 2026-12-23)
  listedTable: null, // from the listed table back to itself
  nested: 'unchecked', // from such a joined table on to another table, outer at every level (recorded 2026-12-24, two runs)
  manyToMany: null, // to open it, the engine must read all pairs too (openStructuralEdges in data.mjs)
  filter: null,
};
const isIntersectLink = (node) => /^(?:true|1)$/i.test(node.attrs.intersect ?? '');
// A FetchXML join without a link-type is an inner join.
export const isOuterLink = (node) => /^outer$/i.test(node.attrs['link-type'] ?? '');
/** `ownerKind` is the kind of the join that this one stands in: below a kind that is not recorded, neither is this one. */
function viewJoinKind({ link, owner, inFilter }, root, { tableOf, ownerKind }) {
  if (inFilter) return 'filter';
  if (isIntersectLink(link) || isIntersectLink(owner)) return 'manyToMany';
  if (tableOf(link.attrs.name) === tableOf(root.attrs.name)) return 'listedTable';
  if (owner === root) return 'direct';
  return VIEW_JOIN_READS[ownerKind] ? 'nested' : ownerKind;
}
/**
 * The links of a grid's view whose rows are read without a table permission, each with whether that is recorded. `grid` is
 * what is recorded for the grid, in the words of VIEW_JOIN_READS, and `nestedJoins` the same for its joins inside a join.
 * `recorded` tells whether that holds for one link, with its visitor and its table; a join inside a join is recorded only
 * where it and every join around it are outer joins. `opens` tells whether the pipeline reads a link without a check where
 * nothing is recorded.
 */
export function openViewJoins(
  root,
  { tableOf, grid = null, nestedJoins = grid, recorded = () => true, opens = () => false },
) {
  const open = new Map();
  const kinds = new Map();
  // The links that are outer joins inside outer joins only, up to the listed table.
  const outer = new Set([root]);
  for (const join of linksBelow(root)) {
    const kind = viewJoinKind(join, root, { tableOf, ownerKind: kinds.get(join.owner) });
    kinds.set(join.link, kind);
    if (outer.has(join.owner) && isOuterLink(join.link)) outer.add(join.link);
    const nested = kind === 'nested';
    let read = nested ? nestedJoins : grid;
    if (read === 'unchecked' && ((nested && !outer.has(join.link)) || !recorded(join.link, nested))) read = null;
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
  const reported = joins.filter((link) => !onlyLeadsOn(pairs, link) && !hasCheckedPairs(pairs, link));
  for (const [table, links] of Map.groupBy(reported, (link) => tableOf(link.attrs.name))) {
    if (selectPermissionGrants(context, table, 'read').some(opensEveryRow)) continue;
    const reason = links.some((link) => open.get(link))
      ? 'The portal applies no table permission to a joined table of a list or a subgrid, their Excel downloads, the CSV download and the calendar of a list, an entityview, or a lookup or associate dialog'
      : 'With tablePermissionQueryPipeline native-classic, Mirage applies no table permission to this join, and what a hosted site does here is not recorded';
    context.diagnostics.push({
      code: 'PERMISSION_VIEW_JOIN_UNCHECKED',
      severity: 'warning',
      table,
      view: portalView.name,
      message: `The view "${portalView.name}" joins ${table}. ${reason}, so every signed-in visitor of the list can see or test the rows of ${table} that it joins. To hide them, remove the join and its columns from the view.`,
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
  if (context.normalizeQuery && permissionGranted && !(unscopedCreate && operation === 'create')) {
    writeDistinct(context, grantIds);
    if (context.liquidTag) writeLiquidQueryDefaults(tree);
  }
  return {
    xml: context.normalizeQuery ? serializePermissionFetchXml(tree) : context.xml,
    authoredXml: context.xml,
    authoredLinkCount: context.authoredLinkCount,
    permissionLinkCount,
    totalLinkCount: context.authoredLinkCount + permissionLinkCount,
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

function compileLinkedPermission(context, ordinal, orderedGrants) {
  if (context.uncheckedLinks.has(context.authoredLinks[ordinal])) return;
  const link = context.authoredLinks[ordinal];
  if (!link) throw new DataError('Authored permission link ordinal is invalid.', 400, 'InvalidPermission');
  const linkedGrants = orderedGrants(link.attrs.name, selectPermissionGrants(context, link.attrs.name, 'read'));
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
      missing: principalMissing(context, grant),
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

/** Whether the path of a grant ends at a contact or account row of the visitor that the data does not hold. */
function principalMissing(context, grant) {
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
  const byId = new Map(context.permissions.map((grant) => [key(grant.id), grant]));
  const aliases = new Set([...walk(context.tree)].map((element) => element.attrs.alias).filter(Boolean));
  const sequence = new Map();
  if (context.seedAliasesFromAuthoredLinks)
    for (const link of context.authoredLinks.filter((link) => link.attrs.alias))
      sequence.set(link.attrs.name, (sequence.get(link.attrs.name) ?? 0) + 1);
  const state = { aliases, sequence, byId, links: [], conditions: [], seenPaths: new Set(), accepted: [] };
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
    terminal;
  while (current) {
    const currentKey = key(current.id);
    if (seen.has(currentKey) || descriptors.length > context.maxPathDepth)
      throw new DataError('Cyclic or excessive parent table permission path.', 400, 'InvalidPermission');
    seen.add(currentKey);
    const step = permissionPathStep(context, state, current, descriptors);
    if (step.terminal) {
      terminal = step.terminal;
      break;
    }
    if (step.next) {
      current = step.next;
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

function permissionPathStep(context, state, current, descriptors) {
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
  if (scope === 'parent') return parentPermissionStep(context, state, current, descriptors);
  if (scope === 'global')
    return { terminal: { attribute: primaryPermissionKey(context, current.entity), operator: 'not-null' } };
  if (!['contact', 'account', 'self'].includes(scope)) return {};
  const value = visitorId(context.identity, scope);
  if (!value) return {};
  return { terminal: identityPermissionTerminal(context, current, scope, value, descriptors) };
}

function parentPermissionStep(context, state, current, descriptors) {
  const relationship = current.relationship;
  const parent = state.byId.get(key(current.parentPermissionId ?? current.parentId));
  const right = parentRight(context.operation, current, {
    direct: descriptors.length === 0,
    signedIn: !isAnonymous(context.identity),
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
  return { next: parent };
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
