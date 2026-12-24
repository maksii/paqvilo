// Window functions of the TDS evaluator: functions and aggregates with OVER, over the rows of one SELECT. They are worked
// out after WHERE, GROUP BY and HAVING and before DISTINCT, ORDER BY and TOP. The accepted names, the frames and the
// refusals follow a live organization (recorded); RANK, DENSE_RANK and NTILE are unknown functions there.
import { fail } from './dataverse-tds-sql-sources.mjs';

// The fewest and most arguments of each function that needs OVER.
export const WINDOW_FUNCTIONS = new Map([
  ['ROW_NUMBER', [0, 0]],
  ['PERCENT_RANK', [0, 0]],
  ['CUME_DIST', [0, 0]],
  ['LAG', [1, 3]],
  ['LEAD', [1, 3]],
  ['FIRST_VALUE', [1, 1]],
  ['LAST_VALUE', [1, 1]],
]);
// Aggregates that take OVER. COUNT_BIG, STDEVP, VAR and VARP are not recorded with it; SQL Server takes them alike.
const WINDOW_AGGREGATES = new Set([
  'AVG',
  'CHECKSUM_AGG',
  'COUNT',
  'COUNT_BIG',
  'MAX',
  'MIN',
  'STDEV',
  'STDEVP',
  'SUM',
  'VAR',
  'VARP',
]);
const FRAMED_FUNCTIONS = new Set(['FIRST_VALUE', 'LAST_VALUE']);
// The rows without a written frame: all of them, or up to the last one that orders like the current row.
const WHOLE = { unit: 'ROWS', start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY };
const RUNNING = { unit: 'RANGE', start: Number.NEGATIVE_INFINITY, end: 0 };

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

function checkWindow({ name, args, star, over }) {
  const key = name.toUpperCase();
  const arity = WINDOW_FUNCTIONS.get(key) ?? (WINDOW_AGGREGATES.has(key) ? [1, 1] : null);
  if (!arity) fail(40000, `${key} with an OVER clause is not supported by the local Dataverse SQL endpoint.`);
  const [least, most] = arity;
  const expected = most > least ? `${least} to ${most}` : least;
  if (!star && (args.length < least || args.length > most))
    fail(174, `The ${key.toLowerCase()} function requires ${expected} argument(s).`);
  if (windowCalls([args, over.partitionBy, over.orderBy]).length)
    fail(4109, 'Windowed functions cannot be used in the context of another windowed function or aggregate.');
  checkFrame(key, over);
}

function checkFrame(key, { orderBy, frame }) {
  const ordered = WINDOW_FUNCTIONS.has(key);
  if (ordered && !orderBy.length) fail(4112, `The function '${key}' must have an OVER clause with ORDER BY.`);
  if (!frame) return;
  if (ordered && !FRAMED_FUNCTIONS.has(key)) fail(10752, `The function '${key}' may not have a window frame.`);
  if (!orderBy.length) fail(10756, 'Window frame with ROWS or RANGE must have an ORDER BY clause.');
}

/**
 * Sets env.windows (call -> value) of every unit. evaluate(node, env) reads an expression, keyOf(value) is the equality key
 * of PARTITION BY, compare(a, b, order) orders entries by their keys, as ORDER BY does, and aggregate(call, values, env)
 * is the value of an aggregate over the values of its argument.
 */
export async function evalWindows(calls, units, { evaluate, keyOf, compare, aggregate }) {
  for (const { env } of units) env.windows = new Map();
  for (const call of calls) {
    const order = call.over.orderBy.map((term) => ({ desc: term.direction === 'DESC' }));
    for (const rows of await partitionsOf(call, units, { evaluate, keyOf })) {
      rows.sort((a, b) => compare(a, b, order));
      const same = (a, b) => compare(a, b, order) === 0;
      const valueOf = await rowValues(call, rows, { evaluate, aggregate, peers: peersOf(rows, same) });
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

// The first and last position of the rows that order like each row.
function peersOf(rows, same) {
  const peers = [];
  for (const i of rows.keys()) {
    const group = i > 0 && same(rows[i - 1], rows[i]) ? peers[i - 1] : { first: i, last: i };
    group.last = i;
    peers.push(group);
  }
  return peers;
}

// The value of a call for the row at a position of its ordered partition.
async function rowValues(call, rows, { evaluate, aggregate, peers }) {
  switch (call.name.toUpperCase()) {
    case 'ROW_NUMBER':
      return (i) => BigInt(i + 1);
    case 'PERCENT_RANK':
      return (i) => (rows.length > 1 ? peers[i].first / (rows.length - 1) : 0);
    case 'CUME_DIST':
      return (i) => (peers[i].last + 1) / rows.length;
    case 'LAG':
      return neighbour(call, rows, evaluate, -1);
    case 'LEAD':
      return neighbour(call, rows, evaluate, 1);
    case 'FIRST_VALUE':
      return framed(call, peers, ([first]) => evaluate(call.args[0], rows[first].env));
    case 'LAST_VALUE':
      return framed(call, peers, ([, last]) => evaluate(call.args[0], rows[last].env));
    default:
      return overFrames(call, rows, { evaluate, aggregate, peers });
  }
}

// The first and last position of a row's frame; the first is past the last in an empty one.
function frameOf({ over: { orderBy, frame } }, peers, i) {
  const { unit, start, end } = frame ?? (orderBy.length ? RUNNING : WHOLE);
  const [first, last] = unit === 'RANGE' ? [peers[i].first, peers[i].last] : [i, i];
  return [Math.max(0, first + start), Math.min(peers.length - 1, last + end)];
}

const framed = (call, peers, valueOf) => (i) => {
  const frame = frameOf(call, peers, i);
  return frame[0] > frame[1] ? null : valueOf(frame);
};

// ponytail: every frame is aggregated anew, so a running total is quadratic in its partition; add and remove rows as the
// frame moves if large partitions ever need it. The query time limit bounds it.
async function overFrames(call, rows, { evaluate, aggregate, peers }) {
  const values = [];
  for (const { env } of rows) values.push(call.star ? 1 : await evaluate(call.args[0], env));
  let known = null;
  return async (i) => {
    const [first, last] = frameOf(call, peers, i);
    if (known?.first !== first || known.last !== last)
      known = { first, last, value: await aggregate(call, values.slice(first, last + 1), rows[i].env) };
    return known.value;
  };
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
