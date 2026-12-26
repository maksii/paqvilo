/*
 * Which rows the any and all lambdas of a portal Web API $filter read, for a signed-in visitor under standard authorization.
 *
 * The portal sends each lambda as it is written, over every related row, and adds one more test to the whole filter: the row
 * needs a related row that the visitor may read. So the condition is also tested on rows that the visitor may not read
 * (recorded alone and joined with `and` 2026-12-23, inside `or` and `not` 2026-12-24, two runs each). In the $filter of an
 * $expand it adds no test (2026-12-24, two runs).
 *
 * Every other lambda reads only the rows that the table permissions give, because the hosted answer is not recorded.
 */
import { outerLambdas } from './odata-query.mjs';

const conjuncts = (ast) => (ast.type === 'and' ? [...conjuncts(ast.left), ...conjuncts(ast.right)] : [ast]);

/**
 * The permissions of the tables that a filter reads. `grants(table)`: the Read permissions of the visitor;
 * `follow(table, navigation)`: the related table and whether the relationship is many-to-many, or null.
 */
export function lambdaTables(grants, follow) {
  return {
    follow,
    everyRow: (table) => grants(table).some((grant) => (grant.scope ?? 'global') === 'global'),
    contactOnly: (table) => {
      const held = grants(table);
      return held.length > 0 && held.every((grant) => grant.scope === 'contact');
    },
  };
}

/** The collection with a Contact permission that all these lambdas read with plain conditions, or null. */
function contactCollection(lambdas, table, tables) {
  const [navigation] = lambdas[0]?.path ?? [];
  const same = lambdas.every(
    ({ path, body }) => path.length === 1 && path[0] === navigation && body && !outerLambdas(body).length,
  );
  const target = same && navigation ? tables.follow(table, navigation) : null;
  // Between rows of one table the hosted site adds another test (overOwnTable).
  return target && target.table !== table && tables.contactOnly(target.table) ? target : null;
}

/** Whether the rows of the lambdas inside this `or` or `not` are recorded. */
function recordedCombination(node, table, tables) {
  const target = contactCollection(outerLambdas(node), table, tables);
  if (!target) return false;
  if (tables.everyRow(table) && !target.manyToMany) return true;
  const negatedAny = node.type === 'not' && node.operand.type === 'lambda' && node.operand.kind === 'any';
  return negatedAny && (tables.everyRow(table) || tables.contactOnly(table));
}

/** Whether this is an `any` over the rows that point at the listed row through a lookup of its own table (filterLambdas). */
function overOwnTable({ type, kind, path, body }, table, tables) {
  if (type !== 'lambda' || kind !== 'any' || path.length !== 1 || !body) return false;
  const target = tables.follow(table, path[0]);
  return target?.table === table && !target.manyToMany && tables.contactOnly(table);
}

/**
 * The lambdas of a list's $filter that read every related row (`uncheckedLambdas`), and those whose collection needs a row
 * that the visitor may read before the filter matches (`readableLambdas`).
 *
 * `ownTable`: the navigations of an `any` over the rows that point at the listed row through a lookup of the same table with a
 * Contact permission. The portal keeps a row only when it points at a permitted row itself (recorded 2026-12-24, two runs, for
 * a $filter that is this `any`). Whether it also finds a row through a foreign one that points at it, and the same `any`
 * beside other conditions, are not recorded: the condition reads permitted rows only, and the row's own lookup is asked too.
 */
export function filterLambdas(ast, table, tables) {
  const unchecked = new Set(),
    readable = [],
    ownTable = [];
  for (const part of conjuncts(ast)) {
    if (overOwnTable(part, table, tables)) {
      ownTable.push(part.path[0]);
      continue;
    }
    if (part.type !== 'lambda' && !recordedCombination(part, table, tables)) continue;
    const lambdas = outerLambdas(part);
    for (const lambda of lambdas) unchecked.add(lambda);
    readable.push(lambdas[0]);
  }
  return { uncheckedLambdas: unchecked, readableLambdas: readable, ownTable };
}

/**
 * Whether the hosted site refuses the $filter: a lambda directly around one over a table with a Contact permission, where the
 * tables above it are open (recorded 2026-12-24, two runs).
 */
export function refusesNestedLambda(ast, table, tables) {
  const inner = ast.type === 'lambda' ? ast.body : null;
  if (inner?.type !== 'lambda' || ast.path.length !== 1 || inner.path.length !== 2) return false;
  const middle = tables.follow(table, ast.path[0]);
  if (!middle || middle.manyToMany || !tables.everyRow(table) || !tables.everyRow(middle.table)) return false;
  const target = contactCollection([{ ...inner, path: inner.path.slice(1) }], middle.table, tables);
  return Boolean(target) && !target.manyToMany;
}

/** The lambdas that read every related row in the $filter of an $expand of `navigation` in a list of `table`. */
export function expandLambdas(ast, table, navigation, tables) {
  const child = tables.follow(table, navigation);
  const lambdas = outerLambdas(ast);
  const plain = ast.type === 'lambda' || lambdas.every(({ kind }) => kind === 'any');
  if (!plain || !child || child.manyToMany || !tables.everyRow(table) || !tables.everyRow(child.table)) return [];
  const target = contactCollection(lambdas, child.table, tables);
  return target && !target.manyToMany ? lambdas : [];
}
