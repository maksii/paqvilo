// The filter rows of a Dataverse row trigger: how the trigger host reads them, and what they name that the schema does not have.
import { CASE_SENSITIVE } from './dataverse-values.mjs';
import { inverseShadowsColumn } from './dataverse-standard.mjs';
import { compileODataPredicate, parseODataExpression } from './odata-query.mjs';

function filterContext(store, userId) {
  const query = store.queryContext({ admin: true, id: userId }, { dialect: 'dataverse', odataNullEquality: true });
  return { ...query, negatedTextMatchesNull: false, settings: { ...query.settings, collation: CASE_SENSITIVE } };
}
const parsedFilter = (trigger) =>
  parseODataExpression(trigger.filter, { dialect: 'dataverse', textFunctionsCompare: true });

// Filter rows are no $filter (recorded 2026-12-23): `startswith(...) eq false` counts, letter case matters, and a row without the
// value meets neither a text function nor its negation, while `ne` a text takes it. A column is found in any letter case (recorded
// 2027-01-01, two runs).
export function triggerFilter(trigger, store, userId, mapping) {
  const filter = parsedFilter(trigger);
  for (const { segments, collection } of conditionPaths(filter))
    if (!collection && segments.length === 1) segments[0] = segments[0].toLowerCase();
  return compileODataPredicate(filter, mapping, filterContext(store, userId));
}

// The paths that a condition reads in the row. The ones inside any() and all() belong to the related rows.
function conditionPaths(node) {
  if (node.type === 'path') return [{ segments: node.segments, collection: false }];
  if (node.type === 'lambda') return [{ segments: node.path, collection: true }];
  if (node.type === 'crm') return [{ segments: String(node.params.PropertyName?.value).split('/'), collection: false }];
  return [node.left, node.right, node.operand, ...(node.args ?? []), ...(node.values ?? [])]
    .filter((part) => part?.type)
    .flatMap(conditionPaths);
}

/** Whether the table has a column of this name, also one that the platform gives every table. */
export function isColumn(mapping, name, { store, ctx = filterContext(store, null) }) {
  if (ctx.definition(mapping.logicalName, name) || inverseShadowsColumn(mapping, name)) return true;
  return Boolean(store.fetchLookupDisplayField(mapping, name));
}

// What the platform does not find in a path, as { name, exists }, or null. A path through a relationship has no property for it,
// also when the relationship exists (recorded 2027-01-01, two runs).
function unknownName({ segments, collection }, root, scope) {
  if (!collection && segments.length > 1)
    return { name: segments[0], exists: Boolean(scope.ctx.relationships(root)[segments[0]]) };
  let mapping = root;
  for (const [depth, name] of segments.entries()) {
    const relationship = scope.ctx.relationships(mapping)[name];
    const last = depth === segments.length - 1;
    if (!relationship) return !collection && last && isColumn(mapping, name, scope) ? null : { name, exists: false };
    if (!last) mapping = scope.store.resolveMapping(relationship.entity, { readOnly: true });
  }
  return null;
}

/**
 * The names in readable filter rows that the subscription does not find, each as { name, exists }: `exists` marks a relationship
 * that the schema has and filter rows cannot follow.
 */
export function unknownFilterNames(trigger, store, mapping) {
  const scope = { store, ctx: filterContext(store, null) };
  return conditionPaths(parsedFilter(trigger))
    .map((path) => unknownName(path, mapping, scope))
    .filter(Boolean);
}
