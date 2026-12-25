// How Dataverse runs a query with one hierarchy condition (under, eq-or-under, above, eq-or-above).
//
// Recorded 2026-12-25 through the Dataverse Web API, two runs each (list-bg-enhanced hierarchy, hierarchy2, hierarchy3 and
// hierarchy4, 110 queries). The database joins the rows of the hierarchy to the table, so the condition leaves its filter and
// every row must meet it, also when the query puts it beside other parts in an `or`:
//   or(H, any link)  answers  H and the link;   or(and(H, x), y)  answers  H and (x or y).
// It stays in its filter (the rows are those that the query describes)
// - when the table or the link it belongs to holds a second hierarchy condition, not-under included,
// - when it stands in an `or` filter with another condition (a link or a nested filter is no condition),
// - when the table or the link it belongs to has a link-entity of its own outside its filters, or the query aggregates.
// not-under alone always stays. In a link that only tests for rows (any, not any, all, not all, exists, in,
// matchfirstrowusingcrossapply) the join is no valid SQL: the query fails.
// Not recorded: a portal's own conversion of an OData $filter; Mirage evaluates that one as written.
import { DataError } from './data-error.mjs';
import { CRM_FUNCTIONS, HIERARCHY_OPERATORS } from './dataverse-conditions.mjs';

/** The one hierarchy condition that leaves its filter, or null. `found`: { operator, among } of each hierarchy condition. */
function joinedCondition(found) {
  if (found.length !== 1 || found[0].operator === 'not-under') return null;
  return found[0].stays ? null : found[0].condition;
}

// ---- FetchXML

function hierarchyConditions(filter, out = []) {
  const conditions = filter.children.filter((child) => child.name === 'condition');
  const stays = filter.attrs.type === 'or' && conditions.length > 1;
  for (const condition of conditions)
    if (HIERARCHY_OPERATORS.has(condition.attrs.operator))
      out.push({ condition, operator: condition.attrs.operator, stays });
  for (const child of filter.children) if (child.name === 'filter') hierarchyConditions(child, out);
  return out;
}

/** The hierarchy condition of an entity or link-entity that Dataverse joins instead of testing it in its filter, or null. */
export function joinedHierarchyCondition(node) {
  if (node.children.some((child) => child.name === 'link-entity')) return null;
  return joinedCondition(
    node.children.filter((child) => child.name === 'filter').flatMap((filter) => hierarchyConditions(filter)),
  );
}

// A filter without the condition; null when nothing is left. The other nodes stay the ones of the query.
function filterWithout(filter, condition) {
  const children = [];
  for (const child of filter.children) {
    const kept = child.name === 'filter' ? filterWithout(child, condition) : child;
    if (kept && kept !== condition) children.push(kept);
  }
  return children.length ? { ...filter, children } : null;
}

/** The filters of an entity as Dataverse runs them: the joined condition first, then what is left of its filters. */
export function filtersWithJoinedHierarchy(node, condition) {
  const left = node.children
    .filter((child) => child.name === 'filter')
    .map((filter) => filterWithout(filter, condition));
  return [{ name: 'filter', attrs: { type: 'and' }, children: [condition], text: '' }, ...left.filter(Boolean)];
}

/** Whether the condition stands below an `or` with another part, so that joining it leaves out rows. */
export function joinNarrowsFilter(node, condition) {
  const holds = (filter) =>
    filter.children.some((child) => child === condition || (child.name === 'filter' && holds(child)));
  const narrows = (filter) =>
    holds(filter) &&
    ((filter.attrs.type === 'or' && filter.children.length > 1) ||
      filter.children.some((child) => child.name === 'filter' && narrows(child)));
  return node.children.some((child) => child.name === 'filter' && narrows(child));
}

// ---- OData

const operatorOf = (node) => (node.type === 'crm' ? CRM_FUNCTIONS[node.name]?.operator : null);
const isGroup = (node) => ['and', 'or', 'not'].includes(node.type);
// A lambda and a comparison through a lookup become links; every other test is a condition.
const isCondition = (node, variable) => {
  if (isGroup(node) || node.type === 'lambda') return false;
  const own = variable ? 2 : 1;
  return ![node.left, node.right, ...(node.args ?? [])].some(
    (part) => part?.type === 'path' && part.segments.length > own,
  );
};
const partsOf = (node) => [node.left, node.right, node.operand].filter(Boolean);

function hierarchyFunctions(node, variable, out = []) {
  if (!isGroup(node)) return out;
  const parts = partsOf(node);
  const stays = node.type === 'or' && parts.filter((part) => isCondition(part, variable)).length > 1;
  for (const part of parts) {
    const operator = operatorOf(part);
    if (HIERARCHY_OPERATORS.has(operator)) out.push({ condition: part, operator, stays });
    else hierarchyFunctions(part, variable, out);
  }
  return out;
}

/** The hierarchy function of a filter, or of the body of a lambda with `variable`, that Dataverse joins, or null. */
export function joinedHierarchyFunction(tree, variable = null) {
  return joinedCondition(hierarchyFunctions({ type: 'and', left: tree }, variable));
}

/** The filter as Dataverse runs it: the joined function and what is left of the filter. */
export function filterWithJoinedHierarchy(tree, condition) {
  const without = (node) => {
    if (node === condition) return null;
    if (!isGroup(node)) return node;
    if (node.type === 'not') {
      const operand = without(node.operand);
      return operand && { ...node, operand };
    }
    const [left, right] = [without(node.left), without(node.right)];
    return left && right ? { ...node, left, right } : (left ?? right);
  };
  const rest = without(tree);
  return rest ? { type: 'and', left: condition, right: rest } : condition;
}

/** Whether the function stands below an `or`, so that joining it leaves out rows. */
export function joinNarrowsExpression(tree, condition) {
  const holds = (node) => node === condition || (isGroup(node) && partsOf(node).some(holds));
  const narrows = (node) => isGroup(node) && holds(node) && (node.type === 'or' || partsOf(node).some(narrows));
  return narrows(tree);
}

// ---- Answers

/** The database's refusal of a joined hierarchy condition inside a link that only tests for rows. */
export const hierarchyInTestError = (type) =>
  new DataError(
    ` Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: ${type === 'in' ? 1033 : 156}`,
    500,
    'FetchXmlExecutionFailure',
    { innerCode: '0x80044150', httpStatus: 500 },
  );

/** The finding of a query that answers fewer rows than its `or` says, because Dataverse joins the hierarchy condition. */
export const hierarchyJoinedFinding = ({ table, column, operator }) => ({
  code: 'HIERARCHY_CONDITION_JOINED',
  severity: 'warning',
  table,
  column,
  message: `A query on ${table} puts one hierarchy condition (${operator} on ${column}) into an or filter. Dataverse joins that condition to the whole query, so a row must meet it even when another part of the or matches, and rows are missing without an error. Mirage answers the same rows. Read the ids below or above the row in a query of their own and use them with in, or write the hierarchy condition twice in the same or filter.`,
});
