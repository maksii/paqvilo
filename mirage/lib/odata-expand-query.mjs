// The queries that the portal sends for the $expand of an OData read: which tables a query joins, and how often the filters of
// their table permissions stand in it (recorded live 2026-12-24, two runs, unless another date is named).
import { parseXmlDocument } from './fetchxml-engine.mjs';
import { serializeODataPermissionQuery } from './odata-permission-query.mjs';

const parseFetchXml = (xml) => parseXmlDocument(xml, { root: 'fetch' });
const own = (value, key) => value != null && Object.hasOwn(value, key);
const entityOf = (fetch) => fetch.children.find((node) => node.name === 'entity');
const filtersOf = (query) => entityOf(parseFetchXml(query.xml)).children.filter((node) => node.name === 'filter');
const element = (name, attrs, children = []) => ({ name, attrs, text: '', children });

function expandKind(relationship) {
  if (!relationship) return null;
  if (relationship.intersect) return 'many-to-many';
  return relationship.many ? 'one-to-many' : 'lookup';
}

/** The parsed $expand with the relationship and the table of each navigation; `inner` holds the $expand inside it. */
export function expandTree(store, mapping, specs = []) {
  return specs.flatMap((spec) => {
    const relationship = own(mapping.relationships, spec.navigation) ? mapping.relationships[spec.navigation] : null;
    if (!relationship) return [];
    const target = store.resolveMapping(relationship.entity);
    return [
      {
        entity: target.logicalName,
        from: relationship.from,
        to: relationship.to,
        kind: expandKind(relationship),
        relationship,
        spec,
        inner: expandTree(store, target, spec.expand ?? []),
      },
    ];
  });
}

/** The schema name of the relationship of an $expand: a one-to-many navigation has it as its name by default. */
export function expandedRelationshipName(store, table, { entity, kind, relationship, spec }) {
  if (relationship.schemaName) return relationship.schemaName;
  if (kind === 'many-to-many') return relationship.intersect.entity;
  if (kind === 'one-to-many') return spec.navigation;
  const partners = Object.entries(store.resolveMapping(entity).relationships ?? {});
  const partner = partners.find(([, rel]) => rel.many && rel.entity === table && rel.to === relationship.from);
  return partner ? (partner[1].schemaName ?? partner[0]) : spec.navigation;
}

const flat = (nodes) => nodes.flatMap((node) => [node, ...flat(node.inner)]);
/** Whether an $expand holds another one. */
export const isNested = (nodes) => nodes.some((node) => node.inner.length);
/** Whether the queries of a nested $expand are recorded: none was with a many-to-many relationship. */
export const isRecordedNesting = (nodes) =>
  isNested(nodes) && flat(nodes).every((node) => node.kind !== 'many-to-many');
/**
 * Whether an $expand has three levels and begins with a one-to-many one. A read by ID refuses that, whatever the paths of the
 * tables are (recorded 2026-12-24, two runs).
 */
export const refusedByKey = (nodes) =>
  isRecordedNesting(nodes) &&
  nodes.some((node) => node.kind === 'one-to-many' && node.inner.some((inner) => inner.inner.length));
/** The tables that an $expand inside another one reads. */
export const nestedTables = (nodes) => new Set(flat(nodes.flatMap((node) => node.inner)).map((node) => node.entity));

const lookups = (nodes) => nodes.filter((node) => node.kind === 'lookup');
/** The $expand of one row without what is not asked for: a one-to-many $expand inside another one. */
const askedByKey = (nodes) => nodes.map((node) => ({ ...node, inner: askedByKey(lookups(node.inner)) }));

/** Whether one of two places lies in the other one and was reached by another navigation. */
const inOneBranch = (node, other) =>
  node.spec.navigation !== other.spec.navigation &&
  (flat(node.inner).includes(other) || flat(other.inner).includes(node));

/**
 * `nodes` with `copies`: the filters of a table stand in each place as often as $expand names the table, except that two
 * places of which one lies in the other, reached by two navigations, count once each. The rows of a
 * one-to-many $expand that no other is nested with have a query of their own, which does not count here. The listed table does
 * not count either. Two lookups to one table without nesting were not recorded.
 */
function withCopies(nodes) {
  const counted = isNested(nodes) ? flat(nodes) : lookups(nodes);
  const copies = (node) =>
    counted.filter((other) => other.entity === node.entity && !inOneBranch(node, other)).length || 1;
  const mark = (items) => items.map((node) => ({ ...node, copies: copies(node), inner: mark(node.inner) }));
  return mark(nodes);
}

const withoutInner = (nodes) => nodes.map((node) => ({ ...node, inner: [] }));

/**
 * The joins of the query of a list. With an $expand inside another one, every $expand of the request is a join of it. What a
 * many-to-many $expand changes there is not recorded: then only the lookups of the first level are counted.
 */
export const listJoins = (nodes) => withCopies(isRecordedNesting(nodes) ? nodes : withoutInner(lookups(nodes)));

/** The $expand of one row: each has a query of its own, which joins the lookups inside it. */
export const keyedQueries = (nodes) =>
  isNested(nodes) && !isRecordedNesting(nodes) ? withCopies(withoutInner(nodes)) : withCopies(askedByKey(nodes));

/** The filters of `query` as they stand in one place: `copies` times, more than one inside an "and". */
export function permissionFilters(query, copies = 1) {
  if (!query) return [];
  const filters = Array.from({ length: copies }, () => filtersOf(query)).flat();
  return copies > 1 && filters.length ? [element('filter', { type: 'and' }, filters)] : filters;
}

/**
 * Adds a link-entity for each of `joins` to `parent`, numbered in document order: { entity, from, to, type, query, copies, inner }.
 * `columns(join)` gives the columns that the link reads. Answers the number of the next link.
 */
export function appendJoins(parent, joins, columns = () => [], first = 1) {
  let number = first;
  for (const join of joins) {
    const link = element(
      'link-entity',
      {
        name: join.entity,
        to: join.from,
        from: join.to,
        'link-type': join.type ?? 'outer',
        alias: `_LinkEntityAliasPrefix_${number}`,
      },
      [...columns(join).map((name) => element('attribute', { name })), ...permissionFilters(join.query, join.copies)],
    );
    parent.children.push(link);
    number = appendJoins(link, join.inner ?? [], columns, number + 1);
  }
  return number;
}

/** `joins` and all joins inside them. */
export const allJoins = (joins) => flat(joins.map((join) => ({ ...join, inner: join.inner ?? [] })));

/** Whether the text of an $expand is recorded: with $select and without $filter, $orderby and $top, at each level. */
export const hasRecordedText = (nodes) =>
  flat(nodes).every(({ spec }) => spec.select && spec.filter == null && spec.orderby == null && spec.top == null);

/** The query of a list with the joins of its $expand. */
export function expandedListXml(xml, joins, columns) {
  const fetch = parseFetchXml(xml);
  appendJoins(entityOf(fetch), joins, columns);
  return serializeODataPermissionQuery(fetch);
}

/** The query for the rows of one $expand of a row, as the Retrieve of that row holds it (recorded 2026-12-23, two runs). */
export function relatedRowsXml(node, columns) {
  const root = element('entity', { name: node.entity }, [
    ...columns(node, false).map((name) => element('attribute', { name })),
    ...permissionFilters(node.query, node.copies),
  ]);
  appendJoins(root, node.inner, columns);
  const attrs = {
    distinct: 'false',
    useraworderby: 'false',
    'no-lock': 'false',
    mapping: 'logical',
    page: '1',
    count: '5000',
  };
  return serializeODataPermissionQuery(element('fetch', attrs, [root]));
}

/**
 * The part of an expanded list query that the request wrote, after a plug-in step edited the query. Null when the step
 * changed a join of $expand or a filter of the permissions: the read adds those itself.
 */
export function withoutExpansion(edited, permissions, joins, columns) {
  const fetch = parseFetchXml(edited);
  const root = entityOf(fetch);
  if (!root) return null;
  const joined = element('entity', {});
  appendJoins(joined, joins, columns);
  const removed = (parent, child) => {
    const text = serializeODataPermissionQuery(child);
    const index = parent.children.findIndex((node) => serializeODataPermissionQuery(node) === text);
    if (index >= 0) parent.children.splice(index, 1);
    return index >= 0;
  };
  if (!joined.children.every((link) => removed(root, link))) return null;
  const [permission] = permissionFilters(permissions);
  if (permission && !removed(root, permission)) {
    // A filter of the request stands in one "and" with that of the permissions, which has no filter around a single term.
    const both = root.children.find((node) => node.name === 'filter');
    const single = permission.children.length === 1 ? permission.children[0] : permission;
    if (!both || !(removed(both, permission) || removed(both, single))) return null;
    if (!both.children.length) root.children.splice(root.children.indexOf(both), 1);
  }
  return serializeODataPermissionQuery(fetch);
}
