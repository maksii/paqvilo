// Dataverse TDS SQL evaluator (read-only subset). Pure: no store, protocol or HTTP knowledge.
// Runs parseBatch() statements against a catalog and a scan callback.
//
// executeBatch(sql, { catalog, scan, params, principal, signal, now, statement })
//   statement  optional async (statement, run) wrapper per statement (a trace span): it must await run(), which resolves
//              { rowCount, resultSets } (the result sets this statement added); statement.source is { text, redacted }.
//   catalog    { tables: Map<lowercase logical name, { logicalName, columns: [{ name, sqlType, length, precision, scale, nullable }] }> }
//              (the shape buildCatalog returns, see dataverse-tds-catalog.mjs)
//   scan       async (logicalName, { columns, pushdown }) -> row objects keyed by catalog column names.
//              pushdown is null or { filters, top, orderBy } (see pushdownOf): predicates the scan may apply.
//              columns is the catalog columns the statement reads, always with the id column.
//   params     sp_executesql parameters such as { "@p1": 5 }. Visible in every batch.
//   paramTypes the SQL type each parameter was sent as, { "@p1": { name: "DECIMAL", length: 10, scale: 2 } }; optional.
//   userId, organizationName  what CURRENT_USER, DB_NAME() and sys.databases answer.
//   principal  accepted, not read here.
//   maskedColumns  (logicalName) -> Set of catalog column names the caller reads masked (column security), or null. Such
//              a column is never a WHERE, ON, GROUP BY, HAVING, ORDER BY, DISTINCT/set-operation or aggregate operand
//              (COUNT excepted), nor one of INTERSECT, EXCEPT, OVER (PARTITION BY, ORDER BY) or PIVOT: the refusal is
//              maskedOperand() (0x80041155), as on the Web API. FIRST_VALUE, LAST_VALUE, LAG, LEAD, UNPIVOT and a
//              checksum in the select list work on the mask and give a masked value.
//   signal     AbortSignal, checked between rows (error 3617).
//   tupleBudget  intermediate rows one statement may build in joins (default 1,000,000); error 40000 past it. A join on
//              equal columns counts only the pairs whose columns are equal.
//   now        Date or () => Date, used by GETDATE and friends.
// Returns { resultSets: [{ columns: [{ name, type, length, precision, scale, nullable }], rows: [[...values]] }], rowCount }.
// rowCount is @@ROWCOUNT after the last statement. Values follow the model in dataverse-tds-sql-functions.mjs.
// A column reference takes its catalog type; other columns take a type inferred from their values.
//
// Semantics chosen where the docs are silent:
//   - GO ends a batch: DECLAREd variables do not survive it (error 137), as in T-SQL. Parameters do.
//   - @@ROWCOUNT is updated after each statement: the rows a SELECT returned (or the rows a variable assignment
//     read), and 0 after DECLARE and SET of a variable.
//   - SET of an option holds until the end of the batch (dataverse-tds-sql-session.mjs).
//   - Declared types that CAST converts (CAST_TYPES) are applied to assigned values.
//   - Error numbers and messages follow SQL Server, written from memory. What the Dataverse endpoint answers in their place
//     is recorded: endpointError (dataverse-tds-refusals.mjs) turns them into 40000 and 40001, with `endpoint` as the text.
//   - A batch is checked before its first statement runs (dataverse-tds-sql-check.mjs).
// ponytail: a value with no static type (scalar subquery, unknown function) takes its kind from the JS value.
// ponytail: CONTAINS is a case-insensitive substring test, with no full-text semantics.
// ponytail: LIKE builds a RegExp per evaluation; no cache.

import { maskedOperand } from './dataverse-fls.mjs';
import { splitBatches } from './dataverse-tds-sql-lexer.mjs';
import { equalityKey, foldText, likeTokens, likeTokensMatch } from './dataverse-values.mjs';
import { matchIndex, matchKey, matchSet, sameKind } from './dataverse-tds-sql-match.mjs';
import { parseBatch } from './dataverse-tds-sql-parser.mjs';
import { checkBatch } from './dataverse-tds-sql-check.mjs';
import { RUNTIME_ERRORS } from './dataverse-tds-refusals.mjs';
import {
  fail,
  outputName,
  pivotKept,
  queryNames,
  sourceNames,
  sourcesOf,
  TABLE_FUNCTIONS,
  tableOf,
  unpivotKept,
} from './dataverse-tds-sql-sources.mjs';
import { applySetting, defaultSettings } from './dataverse-tds-sql-session.mjs';
import { checkWindows, evalWindows, windowCalls, WINDOW_FUNCTIONS } from './dataverse-tds-sql-window.mjs';
import {
  callFunction,
  castValue,
  coerceValue,
  commonType,
  compareValues,
  FUNCTIONS,
  formatDecimal,
  parseDecimal,
  returnType,
  systemVariable,
  toFloat,
} from './dataverse-tds-sql-functions.mjs';

// Aggregate calls group rows (aggregateValue). GROUPING_ID is unsupported (195).
const AGGREGATES = new Set([
  'APPROX_COUNT_DISTINCT',
  'AVG',
  'CHECKSUM_AGG',
  'COUNT',
  'COUNT_BIG',
  'GROUPING',
  'GROUPING_ID',
  'MAX',
  'MIN',
  'STDEV',
  'STDEVP',
  'STRING_AGG',
  'SUM',
  'VAR',
  'VARP',
]);
// Function names the evaluator answers itself; every other call is a scalar function.
const OWN_FUNCTIONS = new Set([...AGGREGATES, ...WINDOW_FUNCTIONS.keys(), 'CONTAINS']);
// Functions whose value changes per call, and functions that return one of their operands in the operands' common type.
const VOLATILE = new Set(['NEWID', 'NEWSEQUENTIALID', 'RAND']);
const CHOOSING = new Set(['CHOOSE', 'COALESCE', 'IIF', 'ISNULL']);
const CHECKSUMS = new Set(['CHECKSUM', 'BINARY_CHECKSUM']);
const INT_MAX = 2147483647;
const NVARCHAR_MAX_CHARS = 4000;
const MONEY_SCALE = 4;
const DATETIME2_SCALE = 7; // the default of datetime2; the recording names the type only
// Row loops yield to the event loop every YIELD_STEPS steps, so timers and client cancels run during a long evaluation.
const YIELD_STEPS = 4096;
// Intermediate rows one statement may build in joins (cross and join candidates).
const TUPLE_BUDGET = 1000000;

const lower = (value) => String(value).toLowerCase();
const isNull = (value) => value === null || value === undefined;
const isDec = (value) => value !== null && typeof value === 'object' && 'decimal' in value;
const queryOf = (node) => (node.type === 'Select' || node.type === 'SetOperation' ? node : node.query);

// Yields every YIELD_STEPS steps, then checks the abort signal (error 3617).
async function tick(st) {
  st.steps += 1;
  if (st.steps >= st.yieldAt) {
    st.yieldAt = st.steps + YIELD_STEPS;
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (st.signal?.aborted) fail(3617, 'Query was cancelled by the user.');
}

// Counts one intermediate row of the running statement; past the budget the statement is refused (error 40000).
function spend(st) {
  st.tuples += 1;
  if (st.tuples > st.tupleBudget)
    fail(40000, `The statement exceeded its budget of ${st.tupleBudget} intermediate rows.`);
}

export async function executeBatch(
  sql,
  {
    catalog,
    scan,
    params = {},
    paramTypes = {},
    principal: _principal,
    signal,
    now,
    collation = 'CI_AI',
    statement: around = null,
    tupleBudget = TUPLE_BUDGET,
    maskedColumns = () => null,
    userId = null,
    organizationName = null,
  } = {},
) {
  const { statements } = parseBatch(sql);
  const batches = splitBatches(sql, { temporaryNames: true });
  const groups = groupStatements(statements, batches);
  const st = {
    catalog,
    scan,
    signal,
    now,
    collation,
    steps: 0,
    yieldAt: YIELD_STEPS,
    tuples: 0,
    tupleBudget,
    scanCache: new Map(),
    settings: defaultSettings(),
    maskedColumns,
    referenced: null,
    session: { rowCount: 0 },
    vars: null,
    ctx: null,
    paramTypes,
    subqueries: null,
    volatileCalls: 0,
    userId,
    organizationName,
    tableVariables: null,
  };
  const tableVariables = groups.map((group) =>
    checkBatch(group, st, { known: OWN_FUNCTIONS, variableTable: tableOfVariable }),
  );
  const resultSets = [];
  for (const [i, batch] of batches.entries()) {
    for (let run = 0; run < batch.repeat; run += 1) {
      if (run > 0) await new Promise((resolve) => setImmediate(resolve));
      st.tableVariables = tableVariables[i];
      await runBatchRepeat(st, params, groups[i], resultSets, around);
    }
  }
  return { resultSets, rowCount: st.session.rowCount };
}

// A table variable: the endpoint refuses INSERT, so it holds no rows.
function tableOfVariable({ name, columns }) {
  const described = columns.map((column) => {
    const { type, ...rest } = metaOfTypeNode(column.dataType);
    return { name: column.name, sqlType: type, nullable: true, ...rest };
  });
  return { logicalName: lower(name), columns: described, rows: [] };
}

// One run of a batch: fresh settings, fresh variables seeded with the parameters, then its statements in order.
async function runBatchRepeat(st, params, statements, resultSets, around) {
  await tick(st);
  st.vars = new Map();
  st.settings = defaultSettings();
  for (const [name, value] of Object.entries(params)) {
    const key = name.startsWith('@') ? name : `@${name}`;
    st.vars.set(lower(key), { name: key, type: st.paramTypes[name], value });
  }
  for (const statement of statements) await runStatementOperation(statement, st, resultSets, around);
}

function groupStatements(statements, batches) {
  // A statement belongs to the last batch that starts at or before its line.
  const groups = batches.map(() => []);
  let index = 0;
  for (const statement of statements) {
    while (index + 1 < batches.length && batches[index + 1].line <= statement.line) index += 1;
    groups[index].push(statement);
  }
  return groups;
}

function runStatementOperation(statement, st, resultSets, around) {
  if (!around) return runStatement(statement, st, resultSets);
  // The caller's wrapper (a trace span per statement) runs it and reads what it produced.
  return around(statement, async () => {
    const before = resultSets.length;
    await runStatement(statement, st, resultSets);
    return { rowCount: st.session.rowCount, resultSets: resultSets.slice(before) };
  });
}

async function runStatement(statement, st, resultSets) {
  await tick(st);
  st.tuples = 0;
  if (st.settings.skips.size && statement.type !== 'Option') return;
  // One ctx per statement: functions read @@ROWCOUNT, the caller, the settings of the batch and seeded state from it.
  const { dateFirst, dateOrder, language } = st.settings;
  st.ctx = {
    dateFirst,
    dateOrder,
    language,
    now: st.now,
    rowCount: st.session.rowCount,
    collation: st.collation,
    userId: st.userId,
    organizationName: st.organizationName,
  };
  st.referenced = referencedColumns(statement);
  // A SELECT that assigns variables may change what its subqueries read, so it keeps no subquery result.
  st.subqueries = statement.columns?.some((column) => column.kind === 'Assign') ? null : new Map();
  const run = STATEMENTS[statement.type] ?? runQuery;
  await run(statement, st, resultSets);
}

// The statements that are no query. The declarations of a table variable and of a cursor do nothing here.
const STATEMENTS = {
  Declare: runDeclare,
  Set: runSet,
  If: runIf,
  Block: ({ statements }, st, resultSets) => runStatements(statements, st, resultSets),
  Try: runTry,
  Option: runOption,
  DeclareTable: async () => {},
  DeclareCursor: async () => {},
};

async function runStatements(statements, st, resultSets) {
  for (const statement of statements) await runStatement(statement, st, resultSets);
}

async function runDeclare(statement, st) {
  for (const variable of statement.variables) {
    const key = lower(variable.name);
    if (st.vars.has(key)) {
      fail(
        134,
        `The variable name '${variable.name}' has already been declared. Variable names must be unique within a query batch or stored procedure.`,
      );
    }
    const value = variable.value ? await evalExpr(variable.value, rootEnv(), st) : null;
    st.vars.set(key, { name: variable.name, type: variable.dataType, value: typedValue(variable.dataType, value) });
  }
  st.session.rowCount = 0;
}

async function runSet(statement, st) {
  setVar(st, statement.name, await evalExpr(statement.value, rootEnv(), st));
  st.session.rowCount = 0;
}

async function runOption({ settings }, st) {
  for (const { name, value } of settings)
    applySetting(st.settings, name, typeof value === 'boolean' ? value : await evalExpr(value, rootEnv(), st));
}

async function runIf({ condition, consequent, alternate }, st, resultSets) {
  bindColumns(condition, rootEnv());
  const holds = truth(await evalExpr(condition, rootEnv(), st)) === true;
  if (holds) await runStatement(consequent, st, resultSets);
  else if (alternate) await runStatement(alternate, st, resultSets);
}

// CATCH takes the errors of a running query. A refusal, a cancelled query and column security end the batch.
async function runTry({ statements, handler }, st, resultSets) {
  try {
    await runStatements(statements, st, resultSets);
  } catch (error) {
    if (!RUNTIME_ERRORS.has(error?.number)) throw error;
    await runStatements(handler, st, resultSets);
  }
}

async function runQuery(statement, st, resultSets) {
  const result = await evalQuery(statement, null, st);
  if (result.columns === null) {
    st.session.rowCount = result.rowCount;
    return;
  }
  for (const column of result.columns) {
    if (column.type === 'varbinary' || column.type === 'binary') {
      fail(40000, `The data type ${column.type} is not supported.`);
    }
  }
  const { columnsOnly, rowLimit } = st.settings;
  const rows = columnsOnly ? [] : result.rows.slice(0, rowLimit || undefined);
  resultSets.push({ columns: result.columns, rows });
  st.session.rowCount = rows.length;
}

function setVar(st, name, value) {
  const variable = st.vars.get(lower(name));
  if (!variable) fail(137, `Must declare the scalar variable "${name}".`);
  variable.value = typedValue(variable.type, value);
}

// Declared types that CAST can convert. Other declared types keep the value as assigned.
const CAST_TYPES = new Set([
  'INT',
  'BIGINT',
  'SMALLINT',
  'TINYINT',
  'BIT',
  'DECIMAL',
  'NUMERIC',
  'MONEY',
  'SMALLMONEY',
  'FLOAT',
  'REAL',
  'VARCHAR',
  'NVARCHAR',
  'CHAR',
  'NCHAR',
  'DATETIME',
  'SMALLDATETIME',
  'UNIQUEIDENTIFIER',
  'BINARY',
  'VARBINARY',
  'DATE',
  'TIME',
  'DATETIME2',
  'DATETIMEOFFSET',
]);
// A declared variable holds its value converted to its type: DECLARE @s nvarchar(3) = 'abcdef' holds 'abc'.
function typedValue(type, value) {
  if (!type || !CAST_TYPES.has(type.name)) return value;
  const bare = (type.name === 'CHAR' || type.name === 'NCHAR') && type.length === null; // a bare char in DECLARE is char(1)
  return castValue(value, bare ? `${type.name}(1)` : typeText(type));
}

const rootEnv = () => ({ frames: [], parent: null });

// Frames pair a template (alias, column names, catalog types) with one row's values, or null when null-extended.
function envOf(templates, tuple, outer) {
  return { frames: templates.map((t, i) => ({ t, vals: tuple ? tuple[i] : null })), parent: outer };
}

// masked: per column, whether its value comes from a column the caller reads masked (see readsMasked), or null.
// label is the alias as written, for messages.
function templateOf(alias, names, types, masked = null) {
  return { alias: lower(alias), label: alias, names, lower: names.map(lower), types, masked };
}

// Column security, the Web API rule (dataverse-records.mjs operandRefusalOf, api.fieldSecurity.maskedFor): whether node
// reads a column the caller reads masked. COUNT only counts presence, so its argument does not count. projection: a
// select-list expression, where only aggregate arguments and the partition and order of a window function count (the list
// itself shows the masked value).
// Subqueries are checked when they run; their outer references resolve through the scope chain.
function readsMasked(node, env, projection = false) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((item) => readsMasked(item, env, projection));
  if (node.type === 'ColumnRef') {
    if (projection) return false;
    const ref = resolveColumn(env, node.parts);
    return ref.t.masked?.[ref.i] === true;
  }
  const aggregate = node.type === 'FunctionCall' && AGGREGATES.has(node.name.toUpperCase());
  const counts = aggregate && node.name.toUpperCase() === 'COUNT' && !node.distinct;
  return Object.entries(node).some(([key, value]) => {
    if (key === 'query' || key === 'subquery' || (counts && key === 'args')) return false;
    return readsMasked(value, env, projection && !aggregate && key !== 'over');
  });
}

// The refusal for a masked operand (0x80041155), as the Web API answers it; the endpoint reports it as error 50000.
function assertUnmasked(node, env, projection = false) {
  if (readsMasked(node, env, projection)) throw maskedOperand();
}

// The template flags of a table's columns the caller reads masked (st.maskedColumns), or null when there are none.
function maskedFlags(table, st) {
  if (table.rows) return null; // a metadata view or a table variable, not a table of the organization
  const masked = st.maskedColumns(table.logicalName);
  return masked?.size ? table.columns.map((column) => masked.has(column.name)) : null;
}

// A table source. A masked column is text whatever its type, because the mask replaces characters of the value.
function tableTemplate(source, table, st) {
  const masked = maskedFlags(table, st);
  const types = table.columns.map((column, i) => {
    const meta = metaOfColumn(column);
    if (!masked?.[i]) return meta;
    return { ...(STRING_TYPES.has(meta.type) ? meta : { type: 'nvarchar', length: NVARCHAR_MAX_CHARS }), masked: true };
  });
  return templateOf(
    source.alias ?? source.name,
    table.columns.map((c) => c.name),
    types,
    masked,
  );
}

function metaOfColumn(column) {
  return {
    ...(column.kind && { kind: column.kind }),
    type: column.sqlType,
    length: column.length ?? undefined,
    precision: column.precision ?? undefined,
    scale: column.scale ?? undefined,
    nullable: column.nullable,
    precise: column.sqlType === 'datetime' || undefined, // a stored date and time is a datetime2 on the wire (recorded)
  };
}

// Columns a statement reads: a column reference anywhere names one; a star (also of CHECKSUM), a PIVOT, which groups by
// the columns it does not name, and an UNPIVOT, which keeps them, read them all (null).
function referencedColumns(statement) {
  const names = new Set();
  let all = false;
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (value === null || typeof value !== 'object') return;
    if (value.type === 'ColumnRef') names.add(lower(value.parts.at(-1)));
    if (value.kind === 'Star' || ['Pivot', 'Unpivot'].includes(value.type) || isRowChecksum(value)) all = true;
    Object.values(value).forEach(walk);
  };
  walk(statement);
  return all ? null : names;
}

// CHECKSUM(*) and BINARY_CHECKSUM(*), which read every column of the row.
const isRowChecksum = ({ type, star, name }) => type === 'FunctionCall' && star && !AGGREGATES.has(name.toUpperCase());

// The clauses of a SELECT with the columns of its sources in place of the star of CHECKSUM(*), so that binding, grouping
// and column security see each of them.
function withRowChecksums(select, templates) {
  const { columns, where, groupBy, having, orderBy } = select;
  if (!hasRowChecksum([columns, where, groupBy, having, orderBy])) return select;
  const expand = (node) => {
    if (node === null || typeof node !== 'object' || node.type === 'Select' || node.type === 'SetOperation')
      return node;
    if (Array.isArray(node)) return node.map(expand);
    if (isRowChecksum(node)) {
      const args = templates.flatMap((t) => t.names.map((name) => ({ type: 'ColumnRef', parts: [t.label, name] })));
      return { ...node, star: false, args };
    }
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, expand(value)]));
  };
  return { ...select, ...expand({ columns, where, groupBy, having, orderBy }) };
}

const hasRowChecksum = (node) =>
  node !== null &&
  typeof node === 'object' &&
  (isRowChecksum(node) ||
    Object.entries(node).some(([key, value]) => key !== 'query' && key !== 'subquery' && hasRowChecksum(value)));

async function scanTable(table, st, pushdown = null) {
  if (table.rows) return table.rows;
  const names = table.columns.map((c) => c.name);
  const columns =
    st.referenced === null
      ? names
      : names.filter((name) => st.referenced.has(name) || lower(name) === lower(table.idColumn));
  const key = JSON.stringify([table.logicalName, columns, pushdown], (_, v) => (typeof v === 'bigint' ? `${v}n` : v));
  if (!st.scanCache.has(key)) {
    await tick(st);
    const rows = await st.scan(table.logicalName, { columns, pushdown });
    st.scanCache.set(
      key,
      rows.map((row) => names.map((name) => row?.[name] ?? null)),
    );
  }
  return st.scanCache.get(key);
}

// Pushdown. The scan may narrow rows by the single-table predicates below; the evaluator still applies
// the whole WHERE. A predicate is pushed only where the server keeps every row SQL keeps. exact means it keeps
// exactly the rows SQL keeps, which TOP needs. Text is never compared for equality: SQL pads trailing spaces
// and OData does not. Text is pushed only without cased letters, where no collation changes the result.
// ponytail: date and time columns are not pushed (SQL rounds datetime to 1/300 s; string-to-date conversion).
const NUMERIC = new Set(['int', 'bigint', 'decimal', 'float', 'money']);
const PUSH_OP = { '=': '=', '<>': '<>', '!=': '<>', '<': '<', '<=': '<=', '>': '>', '>=': '>=' };
const FLIP = { '=': '=', '<>': '<>', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IN = 50;
const caseless = (s) => s.toLowerCase() === s.toUpperCase();

function conjunctsOf(node) {
  return node.type === 'Binary' && node.operator === 'AND'
    ? [...conjunctsOf(node.left), ...conjunctsOf(node.right)]
    : [node];
}

// A literal or declared variable's value; undefined for anything else.
function pushOperand(node, st) {
  if (node.type === 'Literal')
    return node.kind === 'string' || node.kind === 'number' || node.kind === 'null' ? literalValue(node) : undefined;
  if (node.type === 'Variable') return st.vars?.get(lower(node.name))?.value;
  return undefined;
}

// The value to push for a column of this SQL type, or undefined when SQL would convert or compare it differently.
function pushableValue(sqlType, value) {
  const plainNumber = typeof value === 'number' && Number.isFinite(value) && !String(value).includes('e');
  switch (sqlType) {
    case 'int':
      return pushIntValue(value);
    case 'bigint':
      return pushBigIntValue(value);
    case 'decimal':
    case 'money':
      return pushDecimalValue(value, plainNumber);
    case 'float':
      return plainNumber ? value : undefined;
    case 'bit':
      return pushBitValue(value);
    case 'uniqueidentifier':
      return typeof value === 'string' && GUID.test(value) ? value.toLowerCase() : undefined;
    case 'nvarchar':
      return typeof value === 'string' && caseless(value) ? value : undefined;
    default:
      return undefined;
  }
}

function pushIntValue(value) {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= INT_MAX ? value : undefined;
}

function pushBigIntValue(value) {
  return (typeof value === 'number' && Number.isSafeInteger(value)) || typeof value === 'bigint' ? value : undefined;
}

function pushDecimalValue(value, plainNumber) {
  if (isDec(value) && /^-?\d+(\.\d+)?$/.test(value.decimal)) return value;
  return plainNumber || typeof value === 'bigint' ? value : undefined;
}

function pushBitValue(value) {
  if (typeof value === 'boolean') return value;
  return value === 0 || value === 1 ? value === 1 : undefined;
}

// The catalog column a node reads when it is a plain attribute of this table; else null.
function tableColumn(node, source, table) {
  if (node.type !== 'ColumnRef' || node.parts.length > 2) return null;
  const parts = node.parts.map(lower);
  if (parts.length === 2 && parts[0] !== lower(source.alias ?? source.name)) return null;
  const column = table.columns.find((c) => c.name === parts.at(-1));
  return column?.source?.kind === 'attribute' ? column : null;
}

// A comparison of a plain column with a pushable value. Only = and <> keep the column's type rules simple.
function compareFilter(column, operator, value) {
  if (value === undefined) return null;
  if (column.sqlType === 'nvarchar')
    return operator === '<>' ? { column: column.name, op: operator, value, exact: false } : null;
  if (column.sqlType === 'bit' || column.sqlType === 'uniqueidentifier') {
    return operator === '=' || operator === '<>'
      ? { column: column.name, op: operator, value, exact: operator === '=' }
      : null;
  }
  return NUMERIC.has(column.sqlType) ? { column: column.name, op: operator, value, exact: operator === '=' } : null;
}

function filterOf(node, source, table, st) {
  if (node.type === 'IsNull') {
    const column = tableColumn(node.operand, source, table);
    return column ? { column: column.name, op: node.negated ? 'not-null' : 'is-null', exact: true } : null;
  }
  if (node.type === 'Binary') return filterComparison(node, source, table, st);
  if (node.type === 'In') return filterIn(node, source, table, st);
  if (node.type === 'Like') return filterLike(node, source, table, st);
  return null;
}

function filterComparison(node, source, table, st) {
  if (!PUSH_OP[node.operator]) return null;
  let column = tableColumn(node.left, source, table);
  let operator = PUSH_OP[node.operator];
  let operand = node.right;
  if (!column) {
    column = tableColumn(node.right, source, table);
    operator = FLIP[PUSH_OP[node.operator]];
    operand = node.left;
  }
  if (!column) return null;
  return compareFilter(column, operator, pushableValue(column.sqlType, pushOperand(operand, st)));
}

function filterIn(node, source, table, st) {
  if (node.negated || node.subquery || node.list.length > MAX_IN) return null;
  const column = tableColumn(node.operand, source, table);
  if (!column || column.sqlType === 'nvarchar') return null;
  const values = node.list.map((item) => pushableValue(column.sqlType, pushOperand(item, st)));
  return values.includes(undefined) ? null : { column: column.name, op: 'in', values, exact: true };
}

function filterLike(node, source, table, st) {
  if (node.negated || node.escape) return null;
  const column = tableColumn(node.operand, source, table);
  const pattern = pushOperand(node.pattern, st);
  const match = typeof pattern === 'string' ? /^([^%_[\]^]+)%$/.exec(pattern) : null;
  if (column?.sqlType !== 'nvarchar' || !match || !caseless(match[1])) return null;
  return { column: column.name, op: 'prefix', value: match[1], exact: true };
}

// The pushdown for a single-table SELECT, or null. Joins, derived sources and aggregation keep the scan whole.
function pushdownOf(select, grouped, st) {
  if (select.from?.length !== 1 || select.from[0].joins.length || select.from[0].source.type !== 'TableRef')
    return null;
  if (select.columns.some((column) => column.kind === 'Assign')) return null;
  const { source } = select.from[0];
  const table = tableOf(source, st);
  if (table.rows) return null;
  const conjuncts = select.where ? conjunctsOf(select.where) : [];
  const filters = conjuncts.map((node) => filterOf(node, source, table, st)).filter(Boolean);
  const allExact = filters.length === conjuncts.length && filters.every((f) => f.exact);

  // TOP narrows only when the server's rows are exactly SQL's, and when the order (if any) is the server's too.
  let top = null;
  let orderBy = null;
  const count = select.top && !select.top.percent ? pushOperand(select.top.count, st) : undefined;
  const whole = select.distinct || grouped || windowCalls([select.columns, select.orderBy]).length > 0;
  if (Number.isInteger(count) && count >= 1 && count <= INT_MAX && !whole && allExact) {
    const items = select.orderBy ?? [];
    const sorted = items.map((item) => {
      const column = isNull(item.ordinal) ? tableColumn(item.expr, source, table) : null;
      const aliased = select.columns.some((c) => c.kind === 'Expr' && c.alias && lower(c.alias) === column?.name);
      return column && NUMERIC.has(column.sqlType) && !aliased
        ? { column: column.name, desc: item.direction === 'DESC' }
        : null;
    });
    if (!sorted.includes(null)) {
      top = count;
      orderBy = sorted.length ? sorted : null;
    }
  }
  return filters.length || top !== null ? { filters, top, orderBy } : null;
}

function columnsNamed(frames, qualifier, name) {
  const hits = [];
  for (const frame of frames) {
    if (qualifier !== null && frame.t.alias !== qualifier) continue;
    const i = frame.t.lower.indexOf(name);
    if (i >= 0) hits.push({ t: frame.t, i, vals: frame.vals });
  }
  return hits;
}

// Resolves a column reference through the scope chain: the nearest scope with a match wins.
function resolveColumn(env, parts) {
  const name = lower(parts.at(-1));
  const qualifier = parts.length >= 2 ? lower(parts.at(-2)) : null;
  const probes = [];
  let known = qualifier === null;
  for (let scope = env; scope; scope = scope.parent) {
    if (scope.probe) probes.push(scope.probe);
    known ||= scope.frames.some((frame) => frame.t.alias === qualifier);
    const hits = columnsNamed(scope.frames, qualifier, name);
    if (hits.length === 1) {
      for (const probe of probes) probe.outer = true; // see subqueryResult
      return hits[0];
    }
    if (hits.length > 1) fail(209, `Ambiguous column name '${parts.at(-1)}'.`);
  }
  if (!known) fail(4104, `The multi-part identifier "${parts.join('.')}" could not be bound.`);
  return fail(207, `Invalid column name '${parts.at(-1)}'.`);
}

// Checks every column reference under node without evaluating it, so unknown names fail even with no rows.
// Subqueries are skipped: they bind when they run.
function bindColumns(node, env) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) bindColumns(item, env);
    return;
  }
  if (node.type === 'ColumnRef') {
    resolveColumn(env, node.parts);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'query' && key !== 'subquery') bindColumns(value, env);
  }
}

// Whether node is an aggregate of the groups of its SELECT; one with OVER is a window function.
const isAggregate = (node) => node.type === 'FunctionCall' && !node.over && AGGREGATES.has(node.name.toUpperCase());

// Any aggregate call in the tree, subqueries included (ON clauses forbid aggregates even inside subqueries).
function hasAggregate(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasAggregate);
  if (isAggregate(node)) return true;
  return Object.values(node).some(hasAggregate);
}

function containsAggregate(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(containsAggregate);
  if (isAggregate(node)) return true;
  return Object.entries(node).some(([key, value]) => key !== 'query' && key !== 'subquery' && containsAggregate(value));
}

async function evalQuery(query, outer, st) {
  if (query.type === 'SetOperation') return evalSetOperation(query, outer, st);
  return evalSelect(query, outer, st);
}

// The result of a subquery or derived table that may run once per outer row. One that read nothing of the outer row and
// called no function whose value changes per call gives every row the same answer, so it runs once per statement.
async function subqueryResult(query, env, st) {
  if (env === null || !st.subqueries) return evalQuery(query, env, st);
  const known = st.subqueries.get(query);
  if (known) return known;
  const probe = { outer: false };
  const volatileCalls = st.volatileCalls;
  const result = await evalQuery(query, { frames: [], parent: env, probe }, st);
  if (!probe.outer && st.volatileCalls === volatileCalls) {
    result.fixed = true;
    st.subqueries.set(query, result);
  }
  return result;
}

// value IN the single column of a subquery's result: true, false, null (UNKNOWN), or undefined to compare row by row.
function isMember(value, result, st) {
  if (!result.fixed) return undefined;
  result.members ??= matchSet(
    result.rows.map((row) => row[0]),
    st.ctx,
  );
  return result.members.has(value);
}

// The type of each output column of a set operation: the type both sides have in common. A side without a static type
// takes the type of its values. A masked value converts to nothing but text.
function unionTypes(left, right, masked) {
  const typed = (side, i) => {
    if (side.raw[i]) return side.raw[i];
    const values = side.rows.map((row) => row[i]);
    return values.every(isNull) ? null : inferMeta(values);
  };
  return left.names.map((_, i) => {
    const [a, b] = [typed(left, i), typed(right, i)];
    if (!a || !b) return a ?? b;
    return masked[i] && a.type !== b.type ? { type: 'nvarchar', length: -1 } : commonType([a, b]);
  });
}

// Rows of one side with their values in the output types. A masked value stays as the caller may read it.
function unionRows(side, types) {
  const converts = types.map((type, i) => type?.type !== side.raw[i]?.type && side.masked?.[i] !== true);
  if (!converts.includes(true)) return side.rows;
  return side.rows.map((row) => row.map((value, i) => (converts[i] ? coerceValue(value, types[i]) : value)));
}

async function evalSetOperation(node, outer, st) {
  const left = await evalQuery(node.left, outer, st);
  const right = await evalQuery(node.right, outer, st);
  if (left.names.length !== right.names.length) {
    fail(
      205,
      'All queries combined using a UNION, INTERSECT or EXCEPT operator must have an equal number of expressions in their target lists.',
    );
  }
  // Column security: a set operation without ALL compares rows, as DISTINCT does, so no output may be masked.
  const masked = left.masked?.map((flag, i) => flag || right.masked?.[i] === true) ?? [];
  const raw = unionTypes(left, right, masked);
  let entries = [...unionRows(left, raw), ...unionRows(right, raw)].map((out) => ({ out }));
  if (!node.all) {
    if (masked.some(Boolean)) throw maskedOperand();
    entries = combine(node.operator, entries, left.rows.length, st);
  }
  const order = orderItems(node.orderBy, left.names);
  if (order.some((item) => item.expr)) {
    fail(
      104,
      'ORDER BY items must appear in the select list if the statement contains a UNION, INTERSECT or EXCEPT operator.',
    );
  }
  if (order.some((item) => masked[item.index])) throw maskedOperand();
  for (const entry of entries) entry.keys = order.map((item) => entry.out[item.index]);
  if (order.length) entries.sort((a, b) => compareEntries(a, b, order, st));
  const rows = (await pageOf(node.page, entries, outer, st)).map((entry) => entry.out);
  return {
    names: left.names,
    raw,
    masked,
    rows,
    columns: finishColumns(left.names, raw, rows),
    rowCount: rows.length,
  };
}

// The distinct rows of UNION, INTERSECT or EXCEPT. The first `size` entries are the left side.
function combine(operator, entries, size, st) {
  if (operator === 'UNION') return dedupe(entries, (entry) => entry.out, st);
  const keyOfRow = ({ out }) => JSON.stringify(out.map((value) => keyOf(value, st)));
  const right = new Set(entries.slice(size).map(keyOfRow));
  const wanted = operator === 'INTERSECT';
  const kept = entries.slice(0, size).filter((entry) => right.has(keyOfRow(entry)) === wanted);
  return dedupe(kept, (entry) => entry.out, st);
}

// The rows OFFSET ... FETCH leaves of the ordered ones.
async function pageOf(page, rows, outer, st) {
  if (!page) return rows;
  const count = async (node) => {
    const value = await evalExpr(node, { frames: [], parent: outer }, st);
    return isNull(value) ? Number.NaN : toNumber(value);
  };
  const offset = await count(page.offset);
  if (!(offset >= 0)) fail(10742, 'The offset specified in a OFFSET clause may not be negative.'); // NOSONAR: NaN fails too
  if (!page.fetch) return rows.slice(offset);
  const fetch = await count(page.fetch);
  if (!(fetch >= 1)) fail(10744, 'The number of rows provided for a FETCH clause must be greater then zero.'); // NOSONAR: NaN fails too
  return rows.slice(offset, offset + fetch);
}

// ORDER BY items: an output position (ordinal, or an output name) or an expression evaluated per row.
function orderItems(orderBy, names) {
  return (orderBy ?? []).map((item) => {
    const desc = item.direction === 'DESC';
    if (!isNull(item.ordinal)) {
      if (item.ordinal < 1 || item.ordinal > names.length) {
        fail(
          149,
          `The ORDER BY position number ${item.ordinal} is out of range of the number of items in the select list.`,
        );
      }
      return { desc, index: item.ordinal - 1 };
    }
    if (item.expr.type === 'ColumnRef' && item.expr.parts.length === 1) {
      const named = names.flatMap((name, index) => (lower(name) === lower(item.expr.parts[0]) ? [index] : []));
      if (named.length > 1) fail(209, `Ambiguous column name '${item.expr.parts[0]}'.`);
      if (named.length === 1) return { desc, index: named[0] };
    }
    return { desc, expr: item.expr };
  });
}

function compareEntries(a, b, order, st) {
  for (let k = 0; k < order.length; k += 1) {
    const x = a.keys[k];
    const y = b.keys[k];
    // NULL sorts first ascending; descending reverses the whole order, so NULLs come last.
    let c;
    if (isNull(x) && isNull(y)) c = 0;
    else if (isNull(x)) c = -1;
    else if (isNull(y)) c = 1;
    else c = compareValues(x, y, st.ctx);
    if (c !== 0) return order[k].desc ? -c : c;
  }
  return 0;
}

// ---- Static types. A type is { type, length?, precision?, scale? }; 'null' is a bare NULL and
// null means unknown, where the value-based inference (inferMeta) applies instead.
const STRING_TYPES = new Set(['nvarchar', 'varchar']);
const NUMERIC_PRECEDENCE = {
  float: 5,
  real: 5,
  decimal: 4,
  numeric: 4,
  money: 3,
  bigint: 2,
  int: 1,
  smallint: 1,
  tinyint: 1,
  bit: 1,
};
const COMPARISON_OPS = new Set(['AND', 'OR', '=', '<>', '!=', '<', '>', '<=', '>=', '!<', '!>']);
const AGGREGATE_ARITY = {
  APPROX_COUNT_DISTINCT: 1,
  CHECKSUM_AGG: 1,
  GROUPING: 1,
  COUNT: 1,
  COUNT_BIG: 1,
  SUM: 1,
  AVG: 1,
  MIN: 1,
  MAX: 1,
  STDEV: 1,
  STDEVP: 1,
  VAR: 1,
  VARP: 1,
  STRING_AGG: 2,
};
const UNSUPPORTED_AGGREGATES = new Set(['GROUPING_ID']);
const DATE_KINDS = new Set(['date', 'time', 'datetime2', 'datetimeoffset']);

// A declared, cast or converted type (parser shape { name, length, scale }) as a static type.
function metaOfTypeNode(t) {
  const name = lower(t.name);
  const length = String(t.length).toUpperCase() === 'MAX' || t.length === -1 ? -1 : (t.length ?? null);
  if (DATE_KINDS.has(name)) return { type: 'datetime', precise: true, kind: name };
  if (name === 'decimal' || name === 'numeric')
    return { type: 'decimal', precision: length ?? 18, scale: t.scale ?? 0 };
  if (name === 'money') return { type: 'money', precision: 19, scale: 4 };
  if (name === 'binary') return { type: 'binary', length: length ?? 1 };
  if (name === 'varbinary') return { type: 'varbinary', length: length ?? 30 };
  const alias = { char: 'varchar', nchar: 'nvarchar', real: 'float', smalldatetime: 'datetime' }[name] ?? name;
  return STRING_TYPES.has(alias) ? { type: alias, length } : { type: alias };
}

function literalMeta(node) {
  switch (node.kind) {
    case 'null':
      return { type: 'null' };
    case 'string':
      return { type: 'nvarchar', length: Math.max(node.value.length, 1) };
    case 'binary':
      return { type: 'varbinary', length: Math.max(Math.ceil((node.text.length - 2) / 2), 1) };
    case 'number': {
      if (node.numberType === 'int' || node.numberType === 'bigint')
        return { type: node.numberType, precision: literalPrecision(node) };
      if (node.numberType === 'decimal') {
        const p = parseDecimal(literalValue(node).decimal);
        return { type: 'decimal', precision: Math.max(digitCount(p.coef), p.scale, 1), scale: p.scale };
      }
      return { type: 'float' };
    }
    default:
      return null;
  }
}

// Precision and scale of an operand in decimal arithmetic (int literals carry their digit count).
const precisionOf = (m) => {
  if (m.type === 'decimal' || m.type === 'money') return { p: m.precision ?? 38, s: m.scale ?? 0 };
  return { p: m.precision ?? (m.type === 'bigint' ? 19 : 10), s: 0 };
};

function arithMeta(op, a, b) {
  if (!a || !b) return null;
  if (a.type === 'null') return b.type === 'null' ? { type: 'int' } : b;
  if (b.type === 'null') return a;
  if (a.type === 'datetime' || b.type === 'datetime') return dateArithMeta(op);
  if (op === '+' && ((a.type === 'varbinary' && b.type === 'int') || (b.type === 'varbinary' && a.type === 'int')))
    return { type: 'int' };
  if (STRING_TYPES.has(a.type) || STRING_TYPES.has(b.type)) return stringArithMeta(op, a, b);
  if (!NUMERIC_PRECEDENCE[a.type] || !NUMERIC_PRECEDENCE[b.type]) return null;
  return numericArithMeta(op, a, b);
}

function dateArithMeta(op) {
  return op === '+' || op === '-' ? { type: 'datetime' } : null;
}

function stringArithMeta(op, a, b) {
  if (STRING_TYPES.has(a.type) && STRING_TYPES.has(b.type)) return op === '+' ? { type: 'nvarchar' } : null;
  const other = STRING_TYPES.has(a.type) ? b : a;
  return NUMERIC_PRECEDENCE[other.type] ? other : null;
}

function numericArithMeta(op, a, b) {
  const best = NUMERIC_PRECEDENCE[a.type] >= NUMERIC_PRECEDENCE[b.type] ? a : b;
  const kind = KIND_OF_TYPE[best.type];
  if (kind === 'float') return { type: 'float' };
  if (kind === 'decimal') {
    if (best.type === 'money') return { type: 'money', precision: 19, scale: 4 };
    const x = precisionOf(a);
    const y = precisionOf(b);
    const { s, p } = capShape(decimalShape(op, { scale: x.s, precision: x.p }, { scale: y.s, precision: y.p }));
    return { type: 'decimal', precision: p, scale: s };
  }
  return { type: [a, b].some((m) => KIND_OF_TYPE[m.type] === 'bigint') ? 'bigint' : 'int' };
}

function functionMeta(node, env, st) {
  const name = node.name.toUpperCase();
  if (name === 'ROW_NUMBER') return { type: 'bigint' };
  if (name === 'PERCENT_RANK' || name === 'CUME_DIST') return { type: 'float' };
  if (WINDOW_FUNCTIONS.has(name)) return typeOf(node.args[0], env, st);
  if (AGGREGATES.has(name)) return aggregateMeta(node, env, st);
  const fn = FUNCTIONS.get(name);
  if (!fn) return null;
  const argMetas = node.args.map((arg) => typeOf(arg, env, st));
  if (argMetas.includes(null)) return null;
  // CONVERT and TRY_CONVERT name their type in the first argument, so that argument must be a string literal.
  const isConvert = name === 'CONVERT' || name === 'TRY_CONVERT';
  if (isConvert && !(node.args[0]?.type === 'Literal' && node.args[0].kind === 'string')) return null;
  try {
    return returnType(name, argMetas, isConvert ? { target: node.args[0].value } : {});
  } catch {
    return null;
  }
}

const AGGREGATE_TYPES = {
  APPROX_COUNT_DISTINCT: { type: 'bigint' },
  CHECKSUM_AGG: { type: 'int' },
  COUNT: { type: 'int' },
  COUNT_BIG: { type: 'bigint' },
  GROUPING: { type: 'tinyint' },
  STRING_AGG: { type: 'nvarchar', length: -1 },
};
function aggregateMeta(node, env, st) {
  const name = node.name.toUpperCase();
  if (AGGREGATE_TYPES[name]) return AGGREGATE_TYPES[name];
  if (UNSUPPORTED_AGGREGATES.has(name)) return null;
  if (name.startsWith('STDEV') || name.startsWith('VAR')) return { type: 'float' };
  const arg = typeOf(node.args[0], env, st);
  if (!arg) return null;
  if (name === 'MIN' || name === 'MAX') return arg.type === 'null' ? { type: 'int' } : arg;
  const kind = arg.type === 'null' ? 'int' : (KIND_OF_TYPE[arg.type] ?? 'float');
  if (kind === 'decimal') {
    if (arg.type === 'money') return { type: 'money', precision: 19, scale: 4 };
    return name === 'SUM'
      ? { type: 'decimal', precision: 38, scale: arg.scale ?? 0 }
      : { type: 'decimal', precision: 38, scale: Math.max(arg.scale ?? 0, 6) };
  }
  return { type: kind };
}

const SYSTEM_VARIABLE_TYPES = {
  '@@DATEFIRST': { type: 'tinyint' },
  '@@LANGUAGE': { type: 'nvarchar', length: 128 },
  '@@ROWCOUNT': { type: 'int' },
  '@@VERSION': { type: 'nvarchar' },
};

// Static type of an expression, or null when it is not known statically (scalar subqueries, unknown functions).
function typeOf(node, env, st) {
  switch (node.type) {
    case 'Literal':
      return literalMeta(node);
    case 'ColumnRef': {
      const ref = resolveColumn(env, node.parts);
      return ref.t.types?.[ref.i] ?? null;
    }
    case 'Variable': {
      const variable = st.vars.get(lower(node.name));
      return variable?.type ? metaOfTypeNode(variable.type) : null;
    }
    case 'GlobalVariable':
      return SYSTEM_VARIABLE_TYPES[node.name.toUpperCase()] ?? null;
    case 'Unary':
      return node.operator === 'NOT' ? { type: 'bit' } : typeOf(node.operand, env, st);
    case 'Binary':
      if (COMPARISON_OPS.has(node.operator)) return { type: 'bit' };
      return arithMeta(node.operator, typeOf(node.left, env, st), typeOf(node.right, env, st));
    case 'Quantified':
    case 'IsNull':
    case 'In':
    case 'Between':
    case 'Like':
    case 'Exists':
      return { type: 'bit' };
    case 'Cast':
    case 'Convert':
      return metaOfTypeNode(node.targetType);
    case 'Case':
      return commonType([
        ...node.whens.map((w) => typeOf(w.then, env, st)),
        node.elseExpr ? typeOf(node.elseExpr, env, st) : { type: 'null' },
      ]);
    case 'FunctionCall':
      return functionMeta(node, env, st);
    case 'Subquery':
      return subqueryMeta(node.query, env, st);
    default:
      return null;
  }
}

// Static type of a scalar subquery: its single select column, bound over base-table sources only (null otherwise).
function subqueryMeta(query, env, st) {
  if (query.type !== 'Select' || query.columns.length !== 1 || query.columns[0].kind !== 'Expr') return null;
  const sources = sourcesOf(query);
  if (!sources.every((s) => s.type === 'TableRef')) return null;
  const templates = sources.map((s) => tableTemplate(s, tableOf(s, st), st));
  const expr = query.columns[0].expr;
  const inner = envOf(templates, null, env);
  bindColumns(expr, inner);
  return typeOf(expr, inner, st);
}

// Static string type of an operand when it meets varbinary: a non-N literal is varchar, unknown strings nvarchar.
function textTypeOf(node, env, st) {
  if (node.type === 'Literal' && node.kind === 'string') return node.national ? 'nvarchar' : 'varchar';
  return typeOf(node, env, st)?.type ?? 'nvarchar';
}

// ---- Aggregates over one group of rows. NULLs are ignored; COUNT(*) counts rows.
function distinctValues(values, st) {
  const seen = new Set();
  return values.filter((v) => {
    const key = JSON.stringify(keyOf(v, st));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The text of a value where text is expected (STRING_AGG, LIKE, CONTAINS), as an implicit conversion gives it.
const asText = (value) => castValue(value, 'nvarchar(max)');

// STRING_AGG(expr, sep) WITHIN GROUP (ORDER BY ...): NULLs are skipped; without WITHIN GROUP the group's row order holds.
async function stringAgg(node, group, st) {
  const order = (node.withinGroup ?? []).map((term) => ({ desc: term.direction === 'DESC' }));
  const items = [];
  for (const tuple of group.tuples) {
    await tick(st);
    const env = envOf(group.templates, tuple, group.outer);
    const v = await evalExpr(node.args[0], env, st);
    if (isNull(v)) continue;
    const keys = [];
    for (const term of node.withinGroup ?? []) keys.push(await evalExpr(term.expr, env, st));
    items.push({ v, keys });
  }
  if (!items.length) return null;
  items.sort((a, b) => compareEntries(a, b, order, st));
  const sep = await evalExpr(node.args[1], group.env, st);
  return items.map((i) => asText(i.v)).join(isNull(sep) ? '' : asText(sep));
}

/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function aggregateValue(
  node,
  group,
  st,
) {
  const name = node.name.toUpperCase();
  if (UNSUPPORTED_AGGREGATES.has(name)) fail(195, `'${name}' is not supported in Dataverse SQL.`);
  if (node.star) return name === 'COUNT_BIG' ? BigInt(group.tuples.length) : group.tuples.length;
  if (name === 'STRING_AGG') return stringAgg(node, group, st);
  if (name === 'GROUPING') return groupingOf(node, group);
  const values = [];
  for (const tuple of group.tuples) {
    await tick(st);
    values.push(await evalExpr(node.args[0], envOf(group.templates, tuple, group.outer), st));
  }
  return aggregateOf(node, values, group.env, st);
}

// The value of an aggregate over the values of its argument. env types the argument.
function aggregateOf(node, values, env, st) {
  const name = node.name.toUpperCase();
  let vals = values.filter((value) => !isNull(value));
  if (node.distinct || name === 'APPROX_COUNT_DISTINCT') vals = distinctValues(vals, st);
  if (name === 'APPROX_COUNT_DISTINCT') return BigInt(vals.length);
  if (name === 'COUNT') return vals.length;
  if (name === 'COUNT_BIG') return BigInt(vals.length);
  if (!vals.length) return null;
  if (name === 'CHECKSUM_AGG') return vals.reduce((sum, value) => sum ^ castValue(value, 'int'), 0);
  if (name === 'MIN' || name === 'MAX') return extremeOf(name, vals, st);
  if (name.startsWith('VAR') || name.startsWith('STDEV')) return deviationOf(name, vals);
  return sumOrAvg(name, vals, typeOf(node.args[0], env, st) ?? inferMeta(vals));
}

function extremeOf(name, vals, st) {
  let best = vals[0];
  for (const v of vals) {
    const c = compareValues(v, best, st.ctx);
    if (name === 'MIN' ? c < 0 : c > 0) best = v;
  }
  return best;
}

function deviationOf(name, vals) {
  const xs = vals.map((v) => toNumber(v));
  const n = xs.length;
  const sample = name === 'VAR' || name === 'STDEV';
  if (sample && n < 2) return null;
  const mean = xs.reduce((sum, x) => sum + x, 0) / n;
  const variance = xs.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (sample ? n - 1 : n);
  return name.startsWith('STDEV') ? Math.sqrt(variance) : variance;
}

// GROUPING(expr): 1 in a row that WITH ROLLUP adds over all values of the expression, else 0.
function groupingOf({ args: [expr] }, { env, groupBy }) {
  if (!groupBy.some((item) => sameExpr(item, expr, env)))
    fail(8161, 'Argument 1 of the GROUPING function does not match any of the expressions in the GROUP BY clause.');
  return env.rolled?.some((item) => sameExpr(item, expr, env)) ? 1 : 0;
}

// SUM and AVG take numbers only, and CHECKSUM_AGG no text.
function checkSummed(node, env, st) {
  if (!node || typeof node !== 'object') return;
  const name = node.type === 'FunctionCall' ? node.name.toUpperCase() : '';
  if (name === 'SUM' || name === 'AVG') {
    const type = typeOf(node.args[0], env, st)?.type;
    if (type && type !== 'null' && !KIND_OF_TYPE[type])
      fail(8117, `Operand data type ${type} is invalid for ${lower(name)} operator.`);
  }
  if (name === 'CHECKSUM_AGG') {
    const type = typeOf(node.args[0], env, st)?.type;
    if (STRING_TYPES.has(type)) fail(8117, `Operand data type ${type} is invalid for checksum_agg operator.`);
  }
  for (const [key, value] of Object.entries(node))
    if (key !== 'query' && key !== 'subquery') checkSummed(value, env, st);
}

// SUM and AVG by the argument's static kind: int and bigint stay integral (AVG divides as integers),
// decimal and money are exact, anything else is float.
function sumOrAvg(name, vals, meta) {
  const avg = name === 'AVG';
  const kind = meta.type === 'null' ? 'int' : (KIND_OF_TYPE[meta.type] ?? 'float');
  if (kind === 'int' || kind === 'bigint') return integerSumOrAvg(vals, kind, avg);
  if (kind === 'decimal') return decimalSumOrAvg(vals, meta, avg);
  const total = vals.reduce((t, v) => t + toNumber(v), 0);
  return avg ? total / vals.length : total;
}

function integerSumOrAvg(vals, kind, avg) {
  const sum = vals.reduce(
    (total, value) => total + (typeof value === 'boolean' ? BigInt(Number(value)) : BigInt(value)),
    0n,
  );
  const result = avg ? sum / BigInt(vals.length) : sum;
  const [min, max] = INT_BOUNDS[kind];
  if (result < min || result > max) fail(8115, `Arithmetic overflow error converting expression to data type ${kind}.`);
  return kind === 'bigint' ? result : Number(result);
}

function decimalSumOrAvg(vals, meta, avg) {
  const parts = vals.map((value) => parseDecimal(isDec(value) ? value.decimal : String(value)));
  const scale = Math.max(meta.scale ?? 0, ...parts.map((part) => part.scale));
  const total = parts.reduce((sum, part) => sum + scaleUp(part.coef, part.scale, scale), 0n);
  if (!avg) {
    if (digitCount(total) > 38) fail(8115, 'Arithmetic overflow error converting numeric to data type numeric.');
    return { decimal: formatDecimal({ coef: total, scale }) };
  }
  const resultScale = meta.type === 'money' ? 4 : Math.max(scale, 6);
  const coef = (total * 10n ** BigInt(resultScale - scale)) / BigInt(vals.length);
  return { decimal: formatDecimal({ coef, scale: resultScale }) };
}

// ---- Grouping checks. Errors are raised before any row is produced.
function hasSubquery(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasSubquery);
  if (node.query || node.subquery || node.type === 'Subquery' || node.type === 'Exists' || node.type === 'Quantified')
    return true;
  return Object.values(node).some(hasSubquery);
}

function checkAggregate(node) {
  const name = node.name.toUpperCase();
  if (node.star) return;
  if (AGGREGATE_ARITY[name] !== undefined && node.args.length !== AGGREGATE_ARITY[name]) {
    fail(174, `The ${name.toLowerCase()} function requires ${AGGREGATE_ARITY[name]} argument(s).`);
  }
  if (windowCalls(node.args).length)
    fail(4109, 'Windowed functions cannot be used in the context of another windowed function or aggregate.');
  if (containsAggregate(node.args) || hasSubquery(node.args)) {
    fail(130, 'Cannot perform an aggregate function on an expression containing an aggregate or a subquery.');
  }
}

// Walks every aggregate call in the tree (subqueries are checked when they run).
function checkAggregates(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach(checkAggregates);
    return;
  }
  if (isAggregate(node)) {
    checkAggregate(node);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'query' && key !== 'subquery') checkAggregates(value);
  }
}

// Same expression for GROUP BY and DISTINCT matching, at every depth: column references compare by what they resolve to,
// function and variable names without case, and parentheses do not count. A subquery compares by its text.
const NAMED_NODES = new Set(['FunctionCall', 'Variable', 'GlobalVariable']);
function sameExpr(a, b, env) {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameExpr(x, b[i], env));
  if (a.type !== b.type) return false;
  if (a.type === 'ColumnRef') {
    return sameColumn(resolveColumn(env, a.parts), resolveColumn(env, b.parts));
  }
  if (a.query || a.subquery) return JSON.stringify(a) === JSON.stringify(b);
  return Object.keys({ ...a, ...b }).every((key) => {
    if (key === 'bracketed') return true;
    if (key === 'name' && NAMED_NODES.has(a.type)) return lower(a.name) === lower(b.name);
    return sameExpr(a[key], b[key], env);
  });
}

// Outside an aggregate, every column must be a GROUP BY expression (8120). Subqueries are not checked.
function checkGrouped(node, groupExprs, clause, env) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) checkGrouped(item, groupExprs, clause, env);
    return;
  }
  if (isAggregate(node)) return;
  if (groupExprs.some((g) => sameExpr(g, node, env))) return;
  if (node.type === 'ColumnRef') {
    const { t, i } = resolveColumn(env, node.parts);
    fail(
      8120,
      `Column '${t.label}.${t.names[i]}' is invalid in the ${clause} because it is not contained in either an aggregate function or the GROUP BY clause.`,
    );
  }
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'query' && key !== 'subquery') checkGrouped(value, groupExprs, clause, env);
  }
}

// The groups of the rows that pass WHERE. Without GROUP BY all rows form one group, even when there are none.
// Each group is a unit: an env (its representative row, with .group) and that row's tuple.
async function groupUnits(select, rel, tuples, outer, st) {
  const groups = new Map();
  if (!select.groupBy) groups.set('[]', []);
  for (const tuple of tuples) {
    const key = [];
    for (const g of select.groupBy ?? [])
      key.push(keyOf(await evalExpr(g, envOf(rel.templates, tuple, outer), st), st));
    const id = JSON.stringify(key);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(tuple);
  }
  const unitOf = (members, rolled = null) => {
    const tuple = members[0] ?? null;
    const env = envOf(rel.templates, tuple, outer);
    env.rolled = rolled;
    env.group = { templates: rel.templates, tuples: members, outer, env, groupBy: select.groupBy ?? [] };
    return { env, tuple };
  };
  const units = [...groups.values()].map((members) => unitOf(members));
  return select.withRollup ? [...units, ...rollups(select.groupBy, groups, unitOf)] : units;
}

// WITH ROLLUP: one more row per group of the first n expressions, for every n below all of them. No rows give none.
function rollups(groupBy, groups, unitOf) {
  const units = [];
  for (let size = groupBy.length - 1; size >= 0; size -= 1) {
    const wider = new Map();
    for (const [id, members] of groups) {
      const key = JSON.stringify(JSON.parse(id).slice(0, size));
      wider.set(key, [...(wider.get(key) ?? []), ...members]);
    }
    for (const members of wider.values()) units.push(unitOf(members, groupBy.slice(size)));
  }
  return units;
}

// Whether node is a GROUP BY expression that the row of env rolls up, so its value is NULL. A subquery reads the rolled-up
// columns of the row around it the same way.
function isRolledUp(node, env) {
  if (env.rolled?.some((item) => sameExpr(item, node, env))) return true;
  if (node.type !== 'ColumnRef') return false;
  for (let scope = env.parent; scope; scope = scope.parent) {
    const columns = scope.rolled?.filter((item) => item.type === 'ColumnRef') ?? [];
    if (!columns.length) continue;
    const ref = resolveColumn(env, node.parts);
    if (columns.some((item) => sameColumn(resolveColumn(scope, item.parts), ref))) return true;
  }
  return false;
}
const sameColumn = (a, b) => a.t === b.t && a.i === b.i;

/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function evalSelect(
  written,
  outer,
  st,
) {
  let select = written;
  const grouped = Boolean(select.groupBy || select.having || containsAggregate([select.columns, select.orderBy]));
  if (select.groupBy && containsAggregate(select.groupBy))
    fail(144, 'An aggregate may not appear in the GROUP BY clause.');
  if (select.where && containsAggregate(select.where)) {
    fail(
      147,
      'An aggregate may not appear in the WHERE clause unless it is in a subquery contained in a HAVING or SELECT clause and the column being aggregated is an outer reference.',
    );
  }
  checkWindows(select);
  checkAggregates([select.columns, select.having, select.orderBy]);
  const rel = select.from
    ? await buildFrom(select.from, outer, st, pushdownOf(select, grouped, st))
    : { templates: [], tuples: [[]] };
  if (st.settings.columnsOnly) rel.tuples = [];
  select = withRowChecksums(select, rel.templates);
  const bindEnv = envOf(rel.templates, null, outer);
  const isAssign = select.columns.some((column) => column.kind === 'Assign');
  if (isAssign && !select.columns.every((column) => column.kind === 'Assign')) {
    fail(
      141,
      'A SELECT statement that assigns a value to a variable must not be combined with data-retrieval operations.',
    );
  }
  const plan = [];
  const names = [];
  const raw = [];
  const masked = [];
  for (const column of select.columns) {
    if (column.kind === 'Star') {
      const qualifier = column.qualifier === null ? null : lower(column.qualifier);
      if (qualifier !== null && !rel.templates.some((t) => t.alias === qualifier)) {
        fail(4104, `The multi-part identifier "${column.qualifier}.*" could not be bound.`);
      }
      rel.templates.forEach((t, ti) => {
        if (qualifier !== null && t.alias !== qualifier) return;
        t.names.forEach((name, i) => {
          if (grouped) {
            // a grouped star is a list of column references, so each column is checked against GROUP BY
            const expr = { type: 'ColumnRef', parts: [t.alias, name] };
            plan.push({ kind: 'expr', expr });
            raw.push(typeOf(expr, bindEnv, st));
          } else {
            plan.push({ kind: 'value', ti, i });
            raw.push(t.types?.[i] ?? null);
          }
          masked.push(t.masked?.[i] === true);
          names.push(name);
        });
      });
    } else if (column.kind === 'Expr') {
      bindColumns(column.expr, bindEnv);
      plan.push({ kind: 'expr', expr: column.expr });
      names.push(outputName(column));
      raw.push(typeOf(column.expr, bindEnv, st));
      masked.push(readsMasked(column.expr, bindEnv));
    } else {
      bindColumns(column.expr, bindEnv);
      plan.push({ kind: 'assign', name: column.name, expr: column.expr });
    }
  }
  if (select.where) bindColumns(select.where, bindEnv);
  if (select.groupBy) bindColumns(select.groupBy, bindEnv);
  if (select.having) bindColumns(select.having, bindEnv);
  const order = orderItems(select.orderBy, names);
  bindColumns(
    order.filter((item) => item.expr).map((item) => item.expr),
    bindEnv,
  );
  if (select.distinct) {
    // With DISTINCT, ORDER BY may only use select-list items: a column by name, or an expression equal to one.
    const listed = (expr) =>
      expr.type === 'ColumnRef'
        ? names.some((name) => lower(name) === lower(expr.parts.at(-1))) ||
          select.columns.some(
            (column) =>
              column.kind === 'Expr' &&
              column.expr.type === 'ColumnRef' &&
              lower(column.expr.parts.at(-1)) === lower(expr.parts.at(-1)),
          )
        : select.columns.some((column) => column.kind === 'Expr' && sameExpr(column.expr, expr, bindEnv));
    if (order.some((item) => item.expr && !listed(item.expr))) {
      fail(145, 'ORDER BY items must appear in the select list if SELECT DISTINCT is specified.');
    }
  }
  if (grouped) {
    const groupExprs = select.groupBy ?? [];
    for (const item of plan) if (item.expr) checkGrouped(item.expr, groupExprs, 'select list', bindEnv);
    if (select.having) checkGrouped(select.having, groupExprs, 'HAVING clause', bindEnv);
    for (const item of order) if (item.expr) checkGrouped(item.expr, groupExprs, 'ORDER BY clause', bindEnv);
  }
  // Column security: a masked column is no operand (readsMasked); the select list may show it, not aggregate it.
  for (const item of plan) if (item.expr) assertUnmasked(item.expr, bindEnv, true);
  for (const clause of [select.where, select.groupBy, select.having]) assertUnmasked(clause, bindEnv);
  for (const item of order) if (item.expr ? readsMasked(item.expr, bindEnv) : masked[item.index]) throw maskedOperand();
  if (select.distinct && masked.some(Boolean)) throw maskedOperand();
  checkSummed([plan, order, select.having], bindEnv, st);

  const kept = [];
  for (const tuple of rel.tuples) {
    await tick(st);
    if (select.where && truth(await evalExpr(select.where, envOf(rel.templates, tuple, outer), st)) !== true) continue;
    kept.push(tuple);
  }
  const units = grouped
    ? await havingUnits(select, await groupUnits(select, rel, kept, outer, st), st)
    : kept.map((tuple) => ({ env: envOf(rel.templates, tuple, outer), tuple }));
  await windowValues([plan, order], units, st);

  const produced = [];
  for (const { env, tuple } of units) {
    await tick(st);
    if (isAssign) {
      const keys = [];
      for (const item of order) keys.push(await evalExpr(item.expr, env, st));
      produced.push({ env, keys });
      continue;
    }
    const out = [];
    for (const item of plan)
      out.push(item.kind === 'value' ? valueAt(tuple, item) : await evalExpr(item.expr, env, st));
    const keys = [];
    for (const item of order) keys.push(item.expr ? await evalExpr(item.expr, env, st) : out[item.index]);
    produced.push({ out, keys });
  }
  if (isAssign) return assignRows(select, plan, order, produced, outer, st);

  // Order of effects: DISTINCT, then ORDER BY, then TOP or OFFSET (T-SQL applies TOP after sorting).
  let entries = produced;
  if (select.distinct) entries = dedupe(entries, (entry) => entry.out, st);
  if (order.length) entries.sort((a, b) => compareEntries(a, b, order, st));
  if (select.top) entries = entries.slice(0, await topLimit(select.top, outer, st, entries.length));
  entries = await pageOf(select.page, entries, outer, st);
  const rows = entries.map((entry) => entry.out);
  return { names, raw, masked, rows, columns: finishColumns(names, raw, rows), rowCount: rows.length };
}

async function havingUnits(select, units, st) {
  if (!select.having) return units;
  const kept = [];
  for (const unit of units) {
    await tick(st);
    if (truth(await evalExpr(select.having, unit.env, st)) === true) kept.push(unit);
  }
  return kept;
}

async function windowValues(nodes, units, st) {
  const calls = windowCalls(nodes);
  if (!calls.length) return;
  await evalWindows(calls, units, {
    evaluate: async (node, env) => {
      await tick(st);
      return evalExpr(node, env, st);
    },
    keyOf: (value) => keyOf(value, st),
    compare: (a, b, order) => compareEntries(a, b, order, st),
    aggregate: async (call, values, env) => {
      st.steps += values.length;
      await tick(st);
      return aggregateOf(call, values, env, st);
    },
  });
}

// SELECT @v = expr: the rows assign in their order, each reading what the one before it assigned, so the last row of the
// ordered and limited rows decides. TOP is read before the first assignment.
async function assignRows(select, plan, order, rows, outer, st) {
  if (order.length) rows.sort((a, b) => compareEntries(a, b, order, st));
  const limit = st.settings.rowLimit || rows.length;
  const count = Math.min(limit, select.top ? await topLimit(select.top, outer, st, rows.length) : rows.length);
  const assigning = await pageOf(select.page, rows.slice(0, count), outer, st);
  for (const { env } of assigning) {
    await tick(st);
    for (const item of plan) setVar(st, item.name, await evalExpr(item.expr, env, st));
  }
  return { columns: null, rows: [], rowCount: assigning.length };
}

function valueAt(tuple, item) {
  const vals = tuple[item.ti];
  return vals ? (vals[item.i] ?? null) : null;
}

async function topLimit(top, outer, st, total) {
  const value = await evalExpr(top.count, { frames: [], parent: outer }, st);
  const n = isNull(value) ? Number.NaN : toNumber(value);
  if (!(n >= 0)) fail(8016, 'The TOP or FETCH clause contains an invalid value.'); // NOSONAR: operand can be NaN or undefined, the negated test differs
  return top.percent ? Math.ceil((total * n) / 100) : Math.floor(n);
}

function dedupe(list, rowOf, st) {
  const seen = new Set();
  return list.filter((item) => {
    const key = JSON.stringify(rowOf(item).map((value) => keyOf(value, st)));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Equality key for DISTINCT, UNION and GROUP BY: NULLs equal each other; strings compare under the organization
// collation through equalityKey (CI_AI folds case and accents), unless caseSensitive.
function keyOf(value, st) {
  if (isNull(value)) return ['z'];
  if (typeof value === 'boolean') return ['n', value ? '1' : '0'];
  if (typeof value === 'number' || typeof value === 'bigint') return ['n', String(value)];
  if (isDec(value)) {
    const p = decParts(value);
    const frac = stripTrailingCharacter(p.frac, '0');
    return ['n', (p.neg ? '-' : '') + p.int + (frac ? `.${frac}` : '')];
  }
  if (value instanceof Date) return ['d', String(value.getTime())];
  const text = String(value);
  return [
    's',
    st.ctx?.caseSensitive ? text : equalityKey(stripTrailingCharacter(text, ' '), st.ctx?.collation ?? 'CI_AI'),
  ];
}

function stripTrailingCharacter(text, character) {
  let end = text.length;
  while (end > 0 && text[end - 1] === character) end--;
  return text.slice(0, end);
}

function decParts(value) {
  const text = value.decimal;
  const neg = text.startsWith('-');
  const [int, frac = ''] = text.replace(/^[+-]/, '').split('.');
  return { neg, int: int || '0', frac };
}

function formatDec({ neg, int, frac }, scale) {
  return (neg ? '-' : '') + int + (scale > 0 ? `.${frac.padEnd(scale, '0')}` : '');
}

// The kinds the endpoint sends in another type than their own (dataverse-tds-wire-columns.mjs).
const WIRE_KINDS = new Set(['datetimeoffset', 'time', 'rowversion']);
// Result column metadata. Static types win; a column without one infers from its values, and a bare NULL is int.
// Strings without a static length take the longest value.
function finishColumns(names, raw, rows) {
  return names.map((name, i) => {
    const values = rows.map((row) => row[i]);
    let meta = raw[i]?.type === 'null' ? { type: 'int' } : { ...(raw[i] ?? inferMeta(values)) };
    if (meta.type === 'decimal' || meta.type === 'money') rescaleColumn(rows, i, meta);
    if (STRING_TYPES.has(meta.type)) meta.length = stringLength(meta.length, values);
    if (meta.type === 'datetime' && meta.precise) meta = { ...meta, type: 'datetime2', scale: DATETIME2_SCALE };
    const column = { name, type: meta.type, nullable: (meta.nullable ?? true) || values.some(isNull) };
    if (WIRE_KINDS.has(meta.kind)) column.kind = meta.kind;
    for (const key of ['length', 'precision', 'scale']) {
      if (isNull(meta[key])) continue;
      if (key !== 'length' && !['decimal', 'money', 'datetime2'].includes(meta.type)) continue;
      column[key] = meta[key];
    }
    if (
      column.type === 'nvarchar' &&
      (column.length === -1 || column.length === 'max' || column.length > NVARCHAR_MAX_CHARS)
    ) {
      column.length = 'max';
    }
    return column;
  });
}

// A declared length grows to the longest value it holds; the max form (-1 or 'max') stays as it is.
function stringLength(declared, values) {
  if (declared === -1 || declared === 'max') return declared;
  return Math.max(declared ?? 0, inferLength(values));
}

function inferLength(values) {
  return values.filter((value) => !isNull(value)).reduce((max, value) => Math.max(max, String(value).length), 1);
}

function inferMeta(values) {
  const present = values.filter((value) => !isNull(value));
  const first = present[0];
  if (first === undefined) return { type: 'nvarchar', length: 1 };
  if (typeof first === 'boolean') return { type: 'bit' };
  if (typeof first === 'bigint') return { type: 'bigint' };
  if (typeof first === 'number')
    return { type: Number.isInteger(first) && Math.abs(first) <= INT_MAX ? 'int' : 'float' };
  if (first instanceof Date) return { type: 'datetime' };
  if (isDec(first)) return { type: 'decimal', precision: 38, scale: 0 };
  return { type: 'nvarchar', length: inferLength(present) };
}

// Pads every decimal value in the column to one scale, the largest any value needs, with a precision that holds them.
// Money is fixed at four places and its values round to them, so SUM and AVG of money stay money(19,4).
function rescaleColumn(rows, i, meta) {
  const money = meta.type === 'money';
  const scale = money
    ? MONEY_SCALE
    : rows.reduce((max, row) => (isDec(row[i]) ? Math.max(max, decParts(row[i]).frac.length) : max), meta.scale ?? 0);
  meta.scale = scale;
  for (const row of rows) {
    if (!isDec(row[i])) continue;
    row[i] = money ? roundedDecimal(row[i].decimal, scale) : { decimal: formatDec(decParts(row[i]), scale) };
    if (!money) meta.precision = Math.min(38, Math.max(meta.precision ?? 0, integerDigits(row[i]) + scale));
  }
}

const integerDigits = (value) => {
  const { int } = decParts(value);
  return int === '0' ? 0 : int.length;
};

// A decimal text rounded half away from zero to `scale` places.
function roundedDecimal(text, scale) {
  const parts = parseDecimal(text);
  return { decimal: formatDecimal({ coef: scaleDown(parts.coef, parts.scale, scale), scale }) };
}

async function buildFrom(from, outer, st, pushdown = null) {
  let rel = { templates: [], tuples: [[]] };
  for (const entry of from) {
    let part = await sourceRel(
      entry.source,
      outer,
      st,
      from.length === 1 && entry.joins.length === 0 ? pushdown : null,
    );
    for (const join of entry.joins) part = await joinRel(part, join, outer, st);
    rel = await crossRel(rel, part, st);
  }
  return rel;
}

// A relation: templates (one per source) and tuples (one value array or null per template).
async function sourceRel(source, outer, st, pushdown = null) {
  if (source.type === 'Derived') {
    const result = await subqueryResult(source.query, outer, st);
    const template = templateOf(source.alias, result.names, result.raw, result.masked);
    return { templates: [template], tuples: result.rows.map((row) => [row]) };
  }
  if (source.type === 'Values') return valuesRel(source, outer, st);
  if (source.type === 'TableFunction') return functionRel(source, outer, st);
  if (source.type === 'Pivot') return pivotRel(source, outer, st);
  if (source.type === 'Unpivot') return unpivotRel(source, outer, st);
  const table = tableOf(source, st);
  const template = tableTemplate(source, table, st);
  const { masked } = template;
  const rows = await scanTable(table, st, pushdown);
  const shown = (row) => (masked ? row.map((value, i) => (masked[i] ? asText(value) : value)) : row);
  return { templates: [template], tuples: rows.map((row) => [shown(row)]) };
}

// (VALUES (...), (...)) AS q(names). A value of a masked column of the row around it stays masked.
async function valuesRel({ rows: written, alias, columns }, outer, st) {
  const env = { frames: [], parent: outer };
  if (written.some((row) => row.length !== written[0].length))
    fail(10709, 'The number of columns for each row in a table value constructor must be the same.');
  if (written[0].length !== columns.length)
    fail(
      written[0].length > columns.length ? 8158 : 8159,
      `'${alias}' has ${written[0].length > columns.length ? 'more' : 'fewer'} columns than were specified in the column list.`,
    );
  bindColumns(written, env);
  for (const row of written) assertUnmasked(row, env, true);
  const masked = columns.map((_, i) => written.some((row) => readsMasked(row[i], env)));
  const types = columns.map((_, i) => commonType(written.map((row) => typeOf(row[i], env, st))));
  const tuples = [];
  for (const row of written) {
    const values = [];
    for (const [i, node] of row.entries()) values.push(coerceValue(await evalExpr(node, env, st), types[i]));
    tuples.push([values]);
  }
  return { templates: [templateOf(alias, columns, types, masked)], tuples };
}

// OPENJSON(text) and STRING_SPLIT(text, separator). What they cut out of a masked column of the row around them is masked.
async function functionRel({ name, args, alias }, outer, st) {
  const env = { frames: [], parent: outer };
  const { names, types, rows } = TABLE_FUNCTIONS.get(name);
  bindColumns(args, env);
  assertUnmasked(args, env, true);
  const values = [];
  for (const arg of args) {
    const value = await evalExpr(arg, env, st);
    values.push(isNull(value) ? null : asText(value));
  }
  const masked = names.map(() => readsMasked(args, env));
  return { templates: [templateOf(alias ?? name, names, types, masked)], tuples: rows(values).map((row) => [row]) };
}

// source PIVOT (aggregate FOR column IN ([a], [b])): one row per group of the columns the clause does not name, with the
// aggregate over the group's rows whose column has each value. Column security: every one of these columns is an operand.
async function pivotRel(pivot, outer, st) {
  const rel = await sourceRel(pivot.source, outer, st);
  const env = envOf(rel.templates, null, outer);
  const { aggregate, column, values } = pivot;
  if (!AGGREGATES.has(aggregate.name.toUpperCase()) || aggregate.star)
    fail(40000, 'PIVOT needs an aggregate of a column.');
  const label = rel.templates[0].label;
  const kept = pivotKept(pivot, sourceNames(pivot.source, st)).map((name) => ({
    type: 'ColumnRef',
    parts: [label, name],
  }));
  checkAggregates(aggregate);
  bindColumns([aggregate, column, kept], env);
  assertUnmasked([aggregate, column, kept], env);
  checkSummed(aggregate, env, st);
  const units = await groupUnits({ groupBy: kept }, rel, rel.tuples, outer, st);
  const tuples = [];
  for (const { env: groupEnv } of units) {
    const row = [];
    for (const node of kept) row.push(await evalExpr(node, groupEnv, st));
    for (const value of values) row.push(await pivotValue(aggregate, column, value, groupEnv.group, st));
    tuples.push([row]);
  }
  const valueType = typeOf(aggregate, env, st);
  const types = [...kept.map((node) => typeOf(node, env, st)), ...values.map(() => valueType)];
  return { templates: [templateOf(pivot.alias, sourceNames(pivot, st), types)], tuples };
}

// source UNPIVOT (value FOR name IN ([a], [b])): one row per row of the source and listed column that is not NULL, with the
// kept columns, the value and the name of its column. The value of a masked column stays masked, and so does the output.
async function unpivotRel(unpivot, outer, st) {
  const rel = await sourceRel(unpivot.source, outer, st);
  const env = envOf(rel.templates, null, outer);
  const [{ label }] = rel.templates;
  const refs = (names) => names.map((name) => resolveColumn(env, [label, name]));
  const listed = refs(unpivot.columns);
  const kept = refs(unpivotKept(unpivot, sourceNames(unpivot.source, st)));
  const typeAt = ({ t, i }) => t.types?.[i] ?? null;
  const maskedAt = ({ t, i }) => t.masked?.[i] === true;
  const masked = listed.some(maskedAt);
  const types = listed.map(typeAt);
  const other = masked ? -1 : types.findIndex((type) => type && types[0] && type.type !== types[0].type);
  if (other >= 0)
    fail(
      8167,
      `The type of column "${unpivot.columns[other]}" conflicts with the type of other columns specified in the UNPIVOT list.`,
    );
  const valueType = commonType(types);
  const tuples = [];
  for (const [row] of rel.tuples) {
    for (const [k, { i }] of listed.entries()) {
      await tick(st);
      spend(st);
      if (isNull(row[i])) continue;
      tuples.push([[...kept.map((ref) => row[ref.i]), coerceValue(row[i], valueType), unpivot.columns[k]]]);
    }
  }
  const template = templateOf(
    unpivot.alias,
    sourceNames(unpivot, st),
    [...kept.map(typeAt), valueType, { type: 'nvarchar', length: 128 }],
    [...kept.map(maskedAt), masked, false],
  );
  return { templates: [template], tuples };
}

async function pivotValue(aggregate, column, value, group, st) {
  const tuples = [];
  for (const tuple of group.tuples) {
    await tick(st);
    const own = await evalExpr(column, envOf(group.templates, tuple, group.outer), st);
    if (compareOp('=', own, value, st) === true) tuples.push(tuple);
  }
  return aggregateValue(aggregate, { ...group, tuples }, st);
}

/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function joinRel(
  left,
  join,
  outer,
  st,
) {
  if (windowCalls(join.on).length) fail(4108, 'Windowed functions can only appear in the SELECT or ORDER BY clauses.');
  if (join.on && hasAggregate(join.on)) {
    fail(
      147,
      'An aggregate may not appear in the ON clause unless it is in a subquery contained in a HAVING clause or select list, and the column being aggregated is an outer reference.',
    );
  }
  if (join.type === 'Apply') {
    const template = templateOf(join.source.alias, queryNames(join.source.query, st), null);
    const out = [];
    for (const lt of left.tuples) {
      const result = await subqueryResult(join.source.query, envOf(left.templates, lt, outer), st);
      template.masked = result.masked;
      template.types = result.raw;
      if (result.rows.length === 0 && join.kind === 'OUTER') out.push([...lt, null]);
      for (const row of result.rows) {
        await tick(st);
        spend(st);
        out.push([...lt, row]);
      }
    }
    return { templates: [...left.templates, template], tuples: out };
  }
  const right = await sourceRel(join.source, outer, st);
  const templates = [...left.templates, ...right.templates];
  if (join.on) {
    bindColumns(join.on, envOf(templates, null, outer));
    assertUnmasked(join.on, envOf(templates, null, outer));
  }
  const candidates = await equalPairs(left, right, join, templates, outer, st);
  const rightHit = right.tuples.map(() => false);
  const out = [];
  for (const [i, lt] of left.tuples.entries()) {
    let hit = false;
    await tick(st);
    for (const j of candidates ? candidates(i) : right.tuples.keys()) {
      await tick(st);
      spend(st);
      const candidate = [...lt, ...right.tuples[j]];
      const matched =
        join.kind === 'CROSS' || truth(await evalExpr(join.on, envOf(templates, candidate, outer), st)) === true;
      if (matched) {
        hit = true;
        rightHit[j] = true;
        out.push(candidate);
      }
    }
    if (!hit && (join.kind === 'LEFT' || join.kind === 'FULL')) out.push([...lt, ...right.templates.map(() => null)]);
  }
  if (join.kind === 'RIGHT' || join.kind === 'FULL') {
    right.tuples.forEach((rt, j) => {
      if (!rightHit[j]) out.push([...left.templates.map(() => null), ...rt]);
    });
  }
  return { templates, tuples: out };
}

// The right rows that can join a left row, from the column equalities every pair must meet (`a.x = b.y AND ...`), or null
// when the ON clause has none that keys can decide. The whole ON clause still decides each pair.
async function equalPairs(left, right, join, templates, outer, st) {
  if (!join.on) return null;
  const env = envOf(templates, null, outer);
  const pairs = conjunctsOf(join.on)
    .map((node) => columnPair(node, env, left.templates, right.templates))
    .filter(Boolean);
  const leftKeys = left.tuples.map(() => []);
  const rightKeys = right.tuples.map(() => []);
  for (const [a, b] of pairs) {
    const x = await columnKeys(left.tuples, a, st);
    const y = await columnKeys(right.tuples, b, st);
    if (!sameKind([...x, ...y])) continue;
    x.forEach((key, i) => leftKeys[i].push(key));
    y.forEach((key, j) => rightKeys[j].push(key));
  }
  const keyed = leftKeys[0]?.length > 0 && rightKeys[0]?.length > 0;
  return keyed ? matchIndex(leftKeys, rightKeys) : null;
}

// A comparison of a left column with a right one, as [left item, right item] for valueAt; null for any other condition.
function columnPair(node, env, left, right) {
  if (node.type !== 'Binary' || node.operator !== '=') return null;
  if (node.left.type !== 'ColumnRef' || node.right.type !== 'ColumnRef') return null;
  const refs = [resolveColumn(env, node.left.parts), resolveColumn(env, node.right.parts)];
  const itemIn = (templates) =>
    refs.map(({ t, i }) => ({ ti: templates.indexOf(t), i })).filter((item) => item.ti >= 0);
  const [a, b] = [itemIn(left), itemIn(right)];
  return a.length === 1 && b.length === 1 ? [a[0], b[0]] : null;
}

async function columnKeys(tuples, item, st) {
  const keys = [];
  for (const tuple of tuples) {
    await tick(st);
    keys.push(matchKey(valueAt(tuple, item), st.ctx));
  }
  return keys;
}

async function crossRel(a, b, st) {
  const tuples = [];
  for (const x of a.tuples) {
    for (const y of b.tuples) {
      await tick(st);
      spend(st);
      tuples.push([...x, ...y]);
    }
  }
  return { templates: [...a.templates, ...b.templates], tuples };
}

// Three-valued logic. truth() maps a value to true, false or null (UNKNOWN).
function truth(value) {
  if (isNull(value)) return null;
  if (typeof value === 'boolean') return value;
  return toNumber(value) !== 0;
}

const not3 = (value) => (value === null ? null : !value);
const and3 = (a, b) => {
  if (a === false || b === false) return false;
  if (a === null || b === null) return null;
  return true;
};
const or3 = (a, b) => {
  if (a === true || b === true) return true;
  if (a === null || b === null) return null;
  return false;
};

function toNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return Number(value);
  if (isDec(value)) return Number(value.decimal);
  return Number(value);
}

// Comparison with UNKNOWN for NULL operands. Ordering and collation come from compareValues.
// tA and tB are the operands' static types, used when a string meets varbinary.
function compareOp(op, a, b, st, tA = null, tB = null) {
  if (isNull(a) || isNull(b)) return null;
  // Two strings compare under the organization collation: CI_AI folds accents as well as case.
  const fold = (v) => (typeof v === 'string' && !st.ctx.caseSensitive ? foldText(v, st.ctx.collation ?? 'CI_AI') : v);
  const c =
    typeof a === 'string' && typeof b === 'string'
      ? compareValues(fold(a), fold(b), st.ctx, tA, tB)
      : compareValues(a, b, st.ctx, tA, tB);
  switch (op) {
    case '=':
      return c === 0;
    case '<>':
    case '!=':
      return c !== 0;
    case '<':
      return c < 0;
    case '!<':
      return c >= 0;
    case '>':
      return c > 0;
    case '!>':
      return c <= 0;
    case '<=':
      return c <= 0;
    default:
      return c >= 0; // ">="
  }
}

// Arithmetic. Each operand has a kind: int, bigint, decimal, float. The result kind is the highest rank
// of the operands (int < bigint < decimal < float); a string takes the kind of the other operand.
// `ma` and `mb` are the operands' static types (see typeOf); a float column divides as float even when integral.
const NUM_RANK = { int: 0, bigint: 1, decimal: 2, float: 3 };
const INT_BOUNDS = { int: [-(2n ** 31n), 2n ** 31n - 1n], bigint: [-(2n ** 63n), 2n ** 63n - 1n] };
const BITWISE = new Set(['&', '|', '^']);
const OP_NAME = { '*': 'multiply', '/': 'divide', '%': 'modulo', '-': 'subtract', '+': 'add' };

// Kind of an operand: from its static type when known, else from the JS value.
const KIND_OF_TYPE = {
  int: 'int',
  smallint: 'int',
  tinyint: 'int',
  bit: 'int',
  bigint: 'bigint',
  decimal: 'decimal',
  numeric: 'decimal',
  money: 'decimal',
  float: 'float',
  real: 'float',
};
const numKind = (v, meta) => {
  if (meta && KIND_OF_TYPE[meta.type]) return KIND_OF_TYPE[meta.type];
  if (typeof v === 'boolean') return 'int';
  if (typeof v === 'bigint') return 'bigint';
  if (isDec(v)) return 'decimal';
  return Number.isInteger(v) ? 'int' : 'float';
};
const digitCount = (coef) => (coef < 0n ? -coef : coef).toString().length;
const scaleUp = (coef, from, to) => coef * 10n ** BigInt(to - from);
// Rescales an exact coefficient to fewer places, rounding half away from zero (SQL decimal cap).
function scaleDown(coef, from, to) {
  if (to >= from) return scaleUp(coef, from, to);
  const div = 10n ** BigInt(from - to);
  const neg = coef < 0n;
  const abs = neg ? -coef : coef;
  let q = abs / div;
  if ((abs % div) * 2n >= div) q += 1n;
  return neg ? -q : q;
}

// Converts an operand to the working form of `kind`: a JS number (float), { coef, scale, precision } (decimal) or BigInt.
function operandAs(v, kind, prec = null) {
  if (kind === 'float') return floatOperand(v);
  if (kind === 'decimal') return decimalOperand(v, prec);
  if (typeof v === 'string') return BigInt(castValue(v, kind));
  return BigInt(typeof v === 'boolean' ? Number(v) : v);
}

function floatOperand(value) {
  if (typeof value === 'string') return toFloat(value, 'nvarchar');
  return Number(isDec(value) ? value.decimal : value);
}

function decimalOperand(value, prec) {
  if (typeof value === 'string') return parsedDecimalOperand(parseDecimal(value), true);
  if (isDec(value)) return parsedDecimalOperand(parseDecimal(value.decimal), false);
  // An integer literal is decimal(digits, 0) in a non-parameterized query; other integers are decimal(10, 0) or (19, 0).
  return {
    coef: BigInt(typeof value === 'boolean' ? Number(value) : value),
    scale: 0,
    precision: prec ?? (typeof value === 'bigint' ? 19 : 10),
  };
}

function parsedDecimalOperand(parsed, failOnNull) {
  if (!parsed && failOnNull) fail(8114, 'Error converting data type nvarchar to numeric.');
  return { ...parsed, precision: Math.max(digitCount(parsed.coef), parsed.scale, 1) };
}

// Result scale and precision of decimal arithmetic per SQL Server (+, -, *, /; % follows the modulo rule), before the 38 cap.
function decimalShape(op, { scale: s1, precision: p1 }, { scale: s2, precision: p2 }) {
  if (op === '+' || op === '-') {
    const s = Math.max(s1, s2);
    return { s, p: Math.max(p1 - s1, p2 - s2) + s + 1 };
  }
  if (op === '*') return { s: s1 + s2, p: p1 + p2 + 1 };
  if (op === '/') {
    const s = Math.max(6, s1 + p2 + 1);
    return { s, p: p1 - s1 + s2 + s };
  }
  const s = Math.max(s1, s2); // %
  return { s, p: Math.min(p1 - s1, p2 - s2) + s }; // modulo precision rule is assumed, not observed
}

// Caps precision at 38 and keeps min(scale, 6) fraction digits.
function capShape({ s, p }) {
  if (p <= 38) return { s, p };
  return { s: Math.max(38 - (p - s), Math.min(s, 6)), p: 38 };
}

function decimalArith(op, x, y) {
  const shape = decimalShape(op, x, y);
  const s = shape.s;
  let coef;
  if (op === '+' || op === '-') {
    const a = scaleUp(x.coef, x.scale, s);
    const b = scaleUp(y.coef, y.scale, s);
    coef = op === '+' ? a + b : a - b;
  } else if (op === '*') {
    coef = x.coef * y.coef;
  } else if (op === '/') {
    coef = (x.coef * 10n ** BigInt(s + y.scale - x.scale)) / y.coef; // truncates toward zero, as SQL does
  } else {
    coef = scaleUp(x.coef, x.scale, s) % scaleUp(y.coef, y.scale, s);
  }
  const capped = capShape(shape);
  if (capped.s !== s) coef = scaleDown(coef, s, capped.s);
  if (digitCount(coef) > capped.p) fail(8115, 'Arithmetic overflow error converting numeric to data type numeric.');
  return { decimal: formatDecimal({ coef, scale: capped.s }) };
}

function integerArith(op, x, y, kind) {
  let r;
  if (op === '+') r = x + y;
  else if (op === '-') r = x - y;
  else if (op === '*') r = x * y;
  else if (op === '/') r = x / y;
  else r = x % y;
  const [min, max] = INT_BOUNDS[kind];
  if (r < min || r > max) fail(8115, `Arithmetic overflow error converting expression to data type ${kind}.`);
  return kind === 'bigint' ? r : Number(r);
}

// Date arithmetic: datetime +/- a number of days (fractions allowed). datetime - datetime gives a datetime:
// 1900-01-01 moved by the difference, as SQL Server does.
function dateArith(op, a, b) {
  const isDate = (v) => v instanceof Date;
  const days = (v) => {
    if (typeof v === 'string') return toFloat(v, 'nvarchar');
    return Number(isDec(v) ? v.decimal : v);
  };
  if (isDate(a) && isDate(b)) {
    if (op !== '-') fail(206, 'Operand type clash: datetime is incompatible with datetime.');
    const ms = Date.UTC(1900, 0, 1) + (a.getTime() - b.getTime());
    if (!(ms >= DATETIME_MIN && ms <= DATETIME_MAX))
      fail(517, "Adding a value to a 'datetime' column caused an overflow.");
    return new Date(ms);
  }
  if (op !== '+' && op !== '-') fail(8117, `Operand data type datetime is invalid for ${OP_NAME[op] ?? op} operator.`);
  if (!isDate(a) && (op === '-' || !isDate(b)))
    fail(206, 'Operand type clash: datetime is incompatible with the operand.');
  const [base, delta] = isDate(a) ? [a, b] : [b, a];
  const ms = Math.round(base.getTime() + (op === '-' ? -1 : 1) * days(delta) * 86400000);
  if (!(ms >= DATETIME_MIN && ms <= DATETIME_MAX))
    fail(517, "Adding a value to a 'datetime' column caused an overflow.");
  return new Date(ms);
}
const DATETIME_MIN = Date.UTC(1753, 0, 1);
const DATETIME_MAX = Date.UTC(9999, 11, 31, 23, 59, 59, 997);

// `hints` carries the decimal precision of integer literal operands (see literalPrecision).
function isZeroDivisor(kind, y) {
  if (kind === 'float') return y === 0;
  if (kind === 'decimal') return y.coef === 0n;
  return y === 0n;
}
function arith(op, a, b, ma = null, mb = null, hints = {}) {
  if (isNull(a) || isNull(b)) return null;
  if (op === '+' && typeof a === 'string' && typeof b === 'string') return a + b;
  if (op === '+' && Buffer.isBuffer(a) && mb?.type === 'int') {
    a = castValue(a, 'int');
    ma = { type: 'int' };
  }
  if (op === '+' && Buffer.isBuffer(b) && ma?.type === 'int') {
    b = castValue(b, 'int');
    mb = { type: 'int' };
  }
  rejectBinaryArithmetic(op, a, b);
  if (a instanceof Date || b instanceof Date) return dateArith(op, a, b);
  assertArithmeticOperator(op);
  return numericArith(op, a, b, ma, mb, hints);
}

function rejectBinaryArithmetic(op, a, b) {
  if (Buffer.isBuffer(a) || Buffer.isBuffer(b))
    fail(
      402,
      `The data types varbinary and ${typeof a === 'string' || typeof b === 'string' ? 'nvarchar' : 'int'} are incompatible in the ${OP_NAME[op] ?? op} operator.`,
    );
}

function assertArithmeticOperator(op) {
  if (!['+', '-', '*', '/', '%', ...BITWISE].includes(op)) fail(40000, `operator ${op} is not implemented.`);
}

function numericArith(op, a, b, ma, mb, hints) {
  const kind = arithmeticKind(a, b, ma, mb);
  if (BITWISE.has(op) && (kind === 'float' || kind === 'decimal'))
    fail(402, `The ${OP_NAME[op] ?? 'bitwise'} operator is not valid for a ${kind} operand.`);
  const x = operandAs(a, BITWISE.has(op) ? 'bigint' : kind, hints.a ?? null);
  const y = operandAs(b, BITWISE.has(op) ? 'bigint' : kind, hints.b ?? null);
  if ((op === '/' || op === '%') && isZeroDivisor(kind, y)) {
    fail(8134, 'Divide by zero error encountered.');
  }
  if (BITWISE.has(op)) return bitwiseArith(op, x, y, kind);
  if (kind === 'float') return floatArith(op, x, y);
  if (kind === 'decimal') return decimalArith(op, x, y);
  return integerArith(op, x, y, kind);
}

function arithmeticKind(a, b, ma, mb) {
  const kindA = typeof a === 'string' ? null : numKind(a, ma);
  const kindB = typeof b === 'string' ? null : numKind(b, mb);
  if (kindA === null && kindB === null) return intText(a) && intText(b) ? 'int' : 'float';
  if (kindA === null) return kindB;
  if (kindB === null) return kindA;
  return NUM_RANK[kindA] >= NUM_RANK[kindB] ? kindA : kindB;
}

function bitwiseArith(op, x, y, kind) {
  let result;
  if (op === '&') result = x & y;
  else if (op === '|') result = x | y;
  else result = x ^ y;
  return kind === 'bigint' ? result : Number(result);
}

function floatArith(op, x, y) {
  let result;
  if (op === '+') result = x + y;
  else if (op === '-') result = x - y;
  else if (op === '*') result = x * y;
  else if (op === '/') result = x / y;
  else result = x % y;
  if (!Number.isFinite(result)) fail(8115, 'Arithmetic overflow error converting expression to data type float.');
  return result;
}
const intText = (s) => /^\s*[+-]?\d+\s*$/.test(s);

// Precision of an integer literal (2 -> 1, 250 -> 3, -2 -> 1); null for anything else.
function literalPrecision(node) {
  if (node.type === 'Unary' && node.operator !== 'NOT') return literalPrecision(node.operand);
  if (node.type !== 'Literal' || node.kind !== 'number' || (node.numberType !== 'int' && node.numberType !== 'bigint'))
    return null;
  return String(BigInt(node.text)).length;
}

function unary(op, value) {
  if (op === 'NOT') return not3(truth(value));
  if (isNull(value)) return null;
  if (op === '+') return value;
  if (op === '~') return typeof value === 'bigint' ? ~value : ~toNumber(value);
  if (typeof value === 'bigint') return -value;
  if (isDec(value)) return { decimal: value.decimal.startsWith('-') ? value.decimal.slice(1) : `-${value.decimal}` };
  return -toNumber(value);
}

function literalValue(node) {
  switch (node.kind) {
    case 'null':
      return null;
    case 'string':
      return node.value;
    case 'number':
      if (node.numberType === 'int') return Number(node.text);
      if (node.numberType === 'bigint') return BigInt(node.text);
      if (node.numberType === 'decimal') return { decimal: node.text.startsWith('.') ? `0${node.text}` : node.text };
      return Number(node.text);
    case 'binary': {
      // 0x literals are varbinary; an odd digit count pads with a leading zero
      const hex = node.text.slice(2);
      return Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
    }
    default:
      return fail(40000, `literal kind ${node.kind} is not implemented.`);
  }
}

// What the conversion of a CAST or CONVERT depends on beside the value: its type and the date order of the batch.
const castOptions = ({ operand }, env, st) => ({
  fromType: textTypeOf(operand, env, st),
  kind: typeOf(operand, env, st)?.kind,
  dateOrder: st.ctx.dateOrder,
});

// CAST and CONVERT take the type as text, e.g. "nvarchar(max)" or "decimal(10,2)".
function typeText(targetType) {
  const { name, length, scale } = targetType;
  let size = '';
  if (length !== null) size = scale === null ? `(${length})` : `(${length},${scale})`;
  return `${name.toLowerCase()}${size}`;
}

const likeRegexes = new Map();
// Tokenize before collation folding so an accented escape remains distinct from a literal.
// A dangling escape produces an invalid pattern, which LIKE treats as a non-match.
// Keep insensitive matching after accent folding: whole strings and individual pattern tokens can lowercase
// differently (for example Greek final sigma), so literals and sets compare case-insensitively per character.
function likeRegex(pattern, escape, collation) {
  const key = JSON.stringify([pattern, escape, collation]);
  if (!likeRegexes.has(key)) {
    // ponytail: cleared when full; an LRU is the upgrade if pattern variety ever shows in profiles.
    if (likeRegexes.size >= 4096) likeRegexes.clear();
    const tokens = likeTokens(pattern, { escape, fold: (text) => foldText(text, collation), ignoreCase: true });
    likeRegexes.set(key, tokens && { test: (value) => likeTokensMatch(tokens, value) });
  }
  return likeRegexes.get(key);
}

function singleColumn(result) {
  if (result.names.length !== 1) {
    fail(
      116,
      'Only one expression can be specified in the select list when the subquery is not introduced with EXISTS.',
    );
  }
  return result;
}

/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function evalExpr(
  node,
  env,
  st,
) {
  if (isRolledUp(node, env)) return null;
  switch (node.type) {
    case 'Literal':
      return literalValue(node);
    case 'ColumnRef': {
      const ref = resolveColumn(env, node.parts);
      return ref.vals ? (ref.vals[ref.i] ?? null) : null;
    }
    case 'Variable': {
      const variable = st.vars.get(lower(node.name));
      if (!variable) fail(137, `Must declare the scalar variable "${node.name}".`);
      return variable.value;
    }
    case 'GlobalVariable':
      return systemVariable(node.name, st.ctx);
    case 'Unary':
      return unary(node.operator, await evalExpr(node.operand, env, st));
    case 'Binary': {
      const a = await evalExpr(node.left, env, st);
      const b = await evalExpr(node.right, env, st);
      switch (node.operator) {
        case 'AND':
          return and3(truth(a), truth(b));
        case 'OR':
          return or3(truth(a), truth(b));
        case '=':
        case '<>':
        case '!=':
        case '<':
        case '>':
        case '<=':
        case '>=':
        case '!<':
        case '!>':
          return compareOp(node.operator, a, b, st, textTypeOf(node.left, env, st), textTypeOf(node.right, env, st));
        default:
          return arith(node.operator, a, b, typeOf(node.left, env, st), typeOf(node.right, env, st), {
            a: literalPrecision(node.left),
            b: literalPrecision(node.right),
          });
      }
    }
    case 'Quantified': {
      const value = await evalExpr(node.left, env, st);
      const result = singleColumn(await subqueryResult(node.query, env, st));
      let unknown = false;
      for (const row of result.rows) {
        const r = compareOp(node.operator, value, row[0], st);
        if (node.quantifier === 'ANY') {
          if (r === true) return true;
          if (r === null) unknown = true;
        } else {
          if (r === false) return false;
          if (r === null) unknown = true;
        }
      }
      if (node.quantifier === 'ANY') return unknown ? null : false;
      return unknown ? null : true;
    }
    case 'IsNull': {
      const isNil = isNull(await evalExpr(node.operand, env, st));
      return isNil !== node.negated;
    }
    case 'In': {
      const value = await evalExpr(node.operand, env, st);
      const valueType = textTypeOf(node.operand, env, st);
      const items = [];
      const itemTypes = [];
      if (node.subquery) {
        const listed = singleColumn(await subqueryResult(queryOf(node.subquery), env, st));
        const member = isMember(value, listed, st);
        if (member !== undefined) return node.negated ? not3(member) : member;
        for (const row of listed.rows) items.push(row[0]);
      } else {
        for (const item of node.list) {
          items.push(await evalExpr(item, env, st));
          itemTypes.push(textTypeOf(item, env, st));
        }
      }
      let found = false;
      let unknown = false;
      for (const [k, item] of items.entries()) {
        const r = compareOp('=', value, item, st, valueType, itemTypes[k] ?? 'nvarchar');
        if (r === true) {
          found = true;
          break;
        }
        if (r === null) unknown = true;
      }
      const result = found ? true : unknown ? null : false; // NOSONAR: preserve lazy branch evaluation and coercion
      return node.negated ? not3(result) : result;
    }
    case 'Between': {
      const value = await evalExpr(node.operand, env, st);
      const low = await evalExpr(node.low, env, st);
      const high = await evalExpr(node.high, env, st);
      const valueType = textTypeOf(node.operand, env, st);
      const result = and3(
        compareOp('>=', value, low, st, valueType, textTypeOf(node.low, env, st)),
        compareOp('<=', value, high, st, valueType, textTypeOf(node.high, env, st)),
      );
      return node.negated ? not3(result) : result;
    }
    case 'Like': {
      const value = await evalExpr(node.operand, env, st);
      const pattern = await evalExpr(node.pattern, env, st);
      const escape = node.escape ? await evalExpr(node.escape, env, st) : null;
      if (isNull(value) || isNull(pattern) || (node.escape && isNull(escape))) return null;
      const escapeChar = node.escape ? String(escape) : null;
      if (escapeChar !== null && escapeChar.length !== 1)
        fail(506, `The invalid escape character "${escapeChar}" was specified in a LIKE predicate.`);
      const compiled = likeRegex(asText(pattern), escapeChar, st.collation);
      const matched = compiled?.test(foldText(asText(value), st.collation)) ?? false;
      return node.negated ? !matched : matched;
    }
    case 'Exists':
      return (await subqueryResult(queryOf(node.subquery), env, st)).rows.length > 0;
    case 'Subquery': {
      const result = singleColumn(await subqueryResult(node.query, env, st));
      if (result.rows.length > 1) {
        fail(
          512,
          'Subquery returned more than 1 value. This is not permitted when the subquery follows =, !=, <, <= , >, >= or when the subquery is used as an expression.',
        );
      }
      return result.rows.length ? result.rows[0][0] : null;
    }
    case 'Case': {
      const subject = node.operand ? await evalExpr(node.operand, env, st) : null;
      for (const { when, then } of node.whens) {
        const value = await evalExpr(when, env, st);
        const hit = node.operand ? compareOp('=', subject, value, st) === true : truth(value) === true;
        if (hit) return coerceValue(await evalExpr(then, env, st), typeOf(node, env, st));
      }
      return node.elseExpr ? coerceValue(await evalExpr(node.elseExpr, env, st), typeOf(node, env, st)) : null;
    }
    case 'Cast': {
      const value = await evalExpr(node.operand, env, st);
      const spec = typeText(node.targetType);
      if (node.tryCast) return callFunction('TRY_CONVERT', [spec, value], st.ctx);
      return castValue(value, spec, castOptions(node, env, st));
    }
    case 'Convert': {
      const value = await evalExpr(node.operand, env, st);
      const spec = typeText(node.targetType);
      const style = node.style ? await evalExpr(node.style, env, st) : undefined;
      if (node.tryConvert)
        return callFunction('TRY_CONVERT', style === undefined ? [spec, value] : [spec, value, style], st.ctx);
      return castValue(value, spec, { ...castOptions(node, env, st), style });
    }
    case 'FunctionCall': {
      const name = node.name.toUpperCase();
      if (node.over) return env.windows.get(node);
      if (AGGREGATES.has(name)) {
        if (!env.group) fail(40000, 'aggregate outside a grouped query is not implemented.'); // unreachable: grouping is decided per SELECT
        return aggregateValue(node, env.group, st);
      }
      const args = [];
      for (const arg of node.args) args.push(await evalExpr(arg, env, st));
      if (name === 'CONTAINS') {
        // ponytail: substring match only; no full-text semantics
        const [column, text] = args;
        if (isNull(column) || isNull(text)) return null;
        const haystack = asText(column);
        const needle = asText(text);
        return st.ctx.caseSensitive ? haystack.includes(needle) : haystack.toLowerCase().includes(needle.toLowerCase());
      }
      if (VOLATILE.has(name)) st.volatileCalls += 1;
      // A checksum depends on the type of a value, which the value alone does not tell.
      const ctx = CHECKSUMS.has(name)
        ? { ...st.ctx, argumentTypes: node.args.map((arg) => typeOf(arg, env, st)) }
        : st.ctx;
      const result = callFunction(node.name, args, ctx);
      return CHOOSING.has(name) ? coerceValue(result, typeOf(node, env, st)) : result;
    }
    default:
      return fail(40000, `expression ${node.type} is not implemented.`);
  }
}
