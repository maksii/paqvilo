// Window functions of the TDS evaluator: ROW_NUMBER, RANK, DENSE_RANK, LAG and LEAD over the rows of one SELECT. They are
// worked out after WHERE, GROUP BY and HAVING and before DISTINCT, ORDER BY and TOP. An aggregate with OVER, a frame and
// the other window functions are refused (not recorded).
import { fail } from './dataverse-tds-sql-sources.mjs';

// The fewest and most arguments of each.
export const WINDOW_FUNCTIONS = new Map([
  ['ROW_NUMBER', [0, 0]],
  ['RANK', [0, 0]],
  ['DENSE_RANK', [0, 0]],
  ['LAG', [1, 3]],
  ['LEAD', [1, 3]],
]);

// Every window call under node, subqueries excepted: they have their own rows.
export function windowCalls(node) {
  if (!node || typeof node !== 'object') return [];
  const own = node.over ? [node] : [];
  return own.concat(
    Object.entries(node).flatMap(([key, value]) => (key === 'query' || key === 'subquery' ? [] : windowCalls(value))),
  );
}

// A window function stands with OVER in the select list or ORDER BY, and not inside another one.
export function checkWindows({ columns, where, groupBy, having, orderBy }) {
  if (windowCalls([where, groupBy, having]).length)
    fail(4108, 'Windowed functions can only appear in the SELECT or ORDER BY clauses.');
  for (const call of windowCalls([columns, orderBy])) checkWindow(call);
}

function checkWindow({ name, args, over }) {
  const key = name.toUpperCase();
  const arity = WINDOW_FUNCTIONS.get(key);
  if (!arity) fail(40000, `${key} with an OVER clause is not supported by the local Dataverse SQL endpoint.`);
  const [least, most] = arity;
  const expected = most > least ? `${least} to ${most}` : least;
  if (args.length < least || args.length > most)
    fail(174, `The ${key.toLowerCase()} function requires ${expected} argument(s).`);
  if (!over.orderBy.length) fail(4112, `The function '${key}' must have an OVER clause with ORDER BY.`);
  if (windowCalls([args, over.partitionBy, over.orderBy]).length)
    fail(4109, 'Windowed functions cannot be used in the context of another windowed function or aggregate.');
}

/**
 * Sets env.windows (call -> value) of every unit. evaluate(node, env) reads an expression, keyOf(value) is the equality key
 * of PARTITION BY and compare(a, b, order) orders entries by their keys, as ORDER BY does.
 */
export async function evalWindows(calls, units, { evaluate, keyOf, compare }) {
  for (const { env } of units) env.windows = new Map();
  for (const call of calls) {
    const order = call.over.orderBy.map((term) => ({ desc: term.direction === 'DESC' }));
    for (const rows of await partitionsOf(call, units, { evaluate, keyOf })) {
      rows.sort((a, b) => compare(a, b, order));
      const valueOf = rowValues(call, rows, { evaluate, same: (a, b) => compare(a, b, order) === 0 });
      for (const [i, row] of rows.entries()) row.env.windows.set(call, await valueOf(i));
    }
  }
}

async function partitionsOf({ over }, units, { evaluate, keyOf }) {
  const partitions = new Map();
  for (const { env } of units) {
    const partition = [];
    for (const node of over.partitionBy) partition.push(keyOf(await evaluate(node, env)));
    const keys = [];
    for (const { expr } of over.orderBy) keys.push(await evaluate(expr, env));
    const id = JSON.stringify(partition);
    if (!partitions.has(id)) partitions.set(id, []);
    partitions.get(id).push({ env, keys });
  }
  return partitions.values();
}

// The value of a call for the row at a position of its ordered partition.
function rowValues(call, rows, { evaluate, same }) {
  const name = call.name.toUpperCase();
  if (name === 'ROW_NUMBER') return (i) => BigInt(i + 1);
  if (name === 'RANK' || name === 'DENSE_RANK') return ranks(rows, same, name === 'DENSE_RANK');
  return neighbour(call, rows, evaluate, name === 'LAG' ? -1 : 1);
}

function ranks(rows, same, dense) {
  const values = [];
  let distinct = 0;
  for (const i of rows.keys()) {
    if (i > 0 && same(rows[i - 1], rows[i])) {
      values.push(values[i - 1]);
      continue;
    }
    distinct += 1;
    values.push(BigInt(dense ? distinct : i + 1));
  }
  return (i) => values[i];
}

function neighbour({ args: [value, offset, fallback] }, rows, evaluate, direction) {
  return async (i) => {
    const { env } = rows[i];
    const distance = offset ? Number(await evaluate(offset, env)) : 1;
    if (!Number.isInteger(distance) || distance < 0)
      fail(8730, 'Offset parameter for Lag and Lead functions cannot be a negative value.');
    const row = rows[i + direction * distance];
    if (row) return evaluate(value, row.env);
    return fallback ? evaluate(fallback, env) : null;
  };
}
