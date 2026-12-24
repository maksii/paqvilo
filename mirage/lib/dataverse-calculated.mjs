import { cloneStateData } from './state-clone.mjs';
import { validateDerivedColumns, derivedColumnsOf } from './derived-columns.mjs';
// Calculated columns (SourceType 1) in the Dataverse API: computed on read; a written value is ignored.
//
// A column is calculated when its metadata says SourceType 1 (exported column facts sit under columnMetadata). On every read
// the store's computed-column seam (store.setComputedColumns) answers the value computed from the row, so $filter, $orderby,
// $apply, FetchXML and the property route all see it (ctx.user is null: the platform computes the column):
//   1. a trusted pack's calculatedColumns['<table>.<column>'](row, ctx) wins;
//   2. else the FormulaDefinition is parsed into a small expression tree and evaluated;
//   3. else (no definition, or a node outside the supported subset) the value is null and CALCULATED_UNSUPPORTED is
//      reported once per column. A value is never guessed.
//
// Supported FormulaDefinition subset (element local names, case-insensitive, prefixes ignored). The root is a <Formula>
// wrapper with one expression, or the expression itself:
//   <Constant Value="2" Type="number|string|boolean|datetime|null"/>   (Type omitted: a number when numeric, else text)
//   <Field Name="x_amount"/>  same row;  <Field Name="x_parentid.x_rate"/>  one hop through an N:1 lookup
//   <Add>, <Subtract>, <Multiply>, <Divide>  numbers; <Concat> text (null is empty)
//   <If> condition, then, else?;  <Equal>, <NotEqual>, <GreaterThan>, <GreaterEqual>, <LessThan>, <LessEqual>, <And>, <Or>,
//   <Not>, <IsNull>
//   <AddDays|AddHours|AddWeeks|AddMonths|AddYears> date, amount;  <DiffInDays|DiffInHours|DiffInMinutes|DiffInWeeks|
//   DiffInMonths|DiffInYears> from, to
// The designer's native FormulaDefinition is Windows Workflow XAML (an Activity root: ConditionSequence, EvaluateExpression,
// GetEntityProperty / SetEntityProperty). calculated-xaml.mjs compiles its supported subset and runs it on read; a designer
// formula outside that subset reports CALCULATED_UNSUPPORTED, and a pack override supplies its value.
// The computed value keeps the column's type (native, hosted captures 2026-11-26, two runs): a decimal or money column is
// rounded to its precision (Accuracy, default 2; half away from zero is assumed), a whole number column to an integer.
// Expressions nest at most 64 deep; a deeper definition reports CALCULATED_UNSUPPORTED (parse and evaluation recurse).
// describe(api) is contract: the designer subset reproduces the captured formulas only; it is behaviour only when the installed
// api's pack calculatedColumns cover every calculated column of the store.
// Arithmetic and comparison of numbers are exact decimals (exact-numeric.mjs), as Dataverse decimal and money columns are.
import { compareNumeric, isExactNumeric, roundNumeric } from './exact-numeric.mjs';
import { FxError, decimalArithmetic } from './power-fx.mjs';
import { parseSolutionXml } from './solution-xml.mjs';
import { packCheck, registerPackExport } from './pack-exports.mjs';
import { onceReporter, packOverrides } from './dataverse-addon-common.mjs';
import { currentRequest } from './request-context.mjs';
import { compileCalculatedXaml, isCalculatedXaml, isUnsupported, runCalculatedXaml } from './calculated-xaml.mjs';

const CALCULATED = 1;
const MAX_DEPTH = 64;
const MAX_CHAIN = 5;
const DAY = 86_400_000;
const OPERATIONS = [
  'Constant',
  'Field',
  'Add',
  'Subtract',
  'Multiply',
  'Divide',
  'Concat',
  'If',
  'Equal',
  'NotEqual',
  'GreaterThan',
  'GreaterEqual',
  'LessThan',
  'LessEqual',
  'And',
  'Or',
  'Not',
  'IsNull',
  'AddDays',
  'AddHours',
  'AddWeeks',
  'AddMonths',
  'AddYears',
  'DiffInDays',
  'DiffInHours',
  'DiffInMinutes',
  'DiffInWeeks',
  'DiffInMonths',
  'DiffInYears',
];

const localName = (name) => String(name).split(':').pop().toLowerCase();
const elements = (node) => (node?.children ?? []).filter((item) => !item.name.startsWith('#'));
const attr = (node, name) =>
  Object.entries(node.attrs ?? {}).find(([key]) => localName(key) === name.toLowerCase())?.[1];
const refId = (value) => (value !== null && typeof value === 'object' ? value.id : value);
const isThenable = (value) => value !== null && typeof value === 'object' && typeof value.then === 'function';

class Unsupported extends Error {}
const unsupported = (message) => {
  throw new Unsupported(message);
};

// ---- Parser: FormulaDefinition text -> expression tree

const ARITY = {
  add: [2, Infinity],
  subtract: [2, 2],
  multiply: [2, Infinity],
  divide: [2, 2],
  concat: [1, Infinity],
  if: [2, 3],
  equal: [2, 2],
  notequal: [2, 2],
  greaterthan: [2, 2],
  greaterequal: [2, 2],
  lessthan: [2, 2],
  lessequal: [2, 2],
  and: [1, Infinity],
  or: [1, Infinity],
  not: [1, 1],
  isnull: [1, 1],
  adddays: [2, 2],
  addhours: [2, 2],
  addweeks: [2, 2],
  addmonths: [2, 2],
  addyears: [2, 2],
  diffindays: [2, 2],
  diffinhours: [2, 2],
  diffinminutes: [2, 2],
  diffinweeks: [2, 2],
  diffinmonths: [2, 2],
  diffinyears: [2, 2],
};

function constantOf(node) {
  const text = attr(node, 'Value') ?? node.text.trim();
  const type = String(attr(node, 'Type') ?? '').toLowerCase();
  if (type === 'null') return null;
  if (type === 'string') return text;
  if (type === 'boolean') return ['1', 'true'].includes(text.toLowerCase());
  if (type === 'datetime') {
    if (Number.isNaN(Date.parse(text))) unsupported(`Constant '${text}' is not a date.`);
    return new Date(text).toISOString();
  }
  if (type === 'number' || (!type && text !== '' && Number.isFinite(Number(text)))) {
    if (!Number.isFinite(Number(text))) unsupported(`Constant '${text}' is not a number.`);
    return Number(text);
  }
  if (type) unsupported(`Constant type '${type}' is not supported.`);
  return text;
}

function parseNode(node, depth = 0) {
  if (depth >= MAX_DEPTH) unsupported(`The formula nests deeper than ${MAX_DEPTH} expressions.`);
  const kind = localName(node.name);
  if (kind === 'constant') return { kind, value: constantOf(node) };
  if (kind === 'field') {
    const name = String(attr(node, 'Name') ?? '')
      .trim()
      .toLowerCase();
    const parts = name.split('.');
    if (!name || parts.length > 2 || parts.some((part) => !/^[a-z_][a-z0-9_]*$/.test(part)))
      unsupported(`Field '${name}' is not a column or a one-hop parent column.`);
    return parts.length === 2 ? { kind: 'parent', lookup: parts[0], column: parts[1] } : { kind, column: name };
  }
  const arity = ARITY[kind];
  if (!arity) unsupported(`Formula node <${node.name}> is not supported.`);
  const args = elements(node).map((child) => parseNode(child, depth + 1));
  if (args.length < arity[0] || args.length > arity[1])
    unsupported(`<${node.name}> takes ${arity[0]}${arity[1] === arity[0] ? '' : '+'} arguments.`);
  return { kind, args };
}

/**
 * Parses a FormulaDefinition into { ast } (the subset grammar), { program } (designer XAML, calculated-xaml.mjs) or
 * { unsupported: reason }. Exported for tests and the model-driven host.
 */
export function parseCalculatedFormula(text) {
  if (!text || !String(text).trim()) return { unsupported: 'The column has no FormulaDefinition.' };
  if (isCalculatedXaml(text)) return compileCalculatedXaml(text);
  try {
    let root = parseSolutionXml(text);
    if (localName(root.name) === 'formula') {
      const inner = elements(root);
      if (inner.length !== 1) unsupported('<Formula> holds exactly one expression.');
      root = inner[0];
    }
    return { ast: parseNode(root) };
  } catch (error) {
    return {
      unsupported:
        error instanceof Unsupported ? error.message : `The FormulaDefinition is not readable XML: ${error.message}`,
    };
  }
}

// ---- Evaluator

const asNumber = (value) => {
  if (value === null || value === undefined) return null;
  if (isExactNumeric(value)) return value;
  let number;
  if (typeof value === 'number') number = value;
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value);
  else number = Number.NaN;
  if (!Number.isFinite(number)) unsupported(`'${value}' is not a number.`);
  return number;
};
const asDate = (value) => {
  if (value === null || value === undefined) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) unsupported(`'${value}' is not a date.`);
  return new Date(time);
};
const comparable = (value) => {
  if (value === null || value === undefined) return null;
  if (isExactNumeric(value)) return value;
  if (typeof value === 'object') return refId(value) == null ? null : String(refId(value)).toLowerCase();
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}/.test(value))
    return Date.parse(value);
  return value;
};
function compare(kind, left, right) {
  const a = comparable(left),
    b = comparable(right);
  // Numbers compare by their exact decimal digits (store exact-numeric values included).
  if (
    [a, b].every((value) => typeof value === 'number' || isExactNumeric(value)) &&
    [a, b].some(/* NOSONAR */ isExactNumeric)
  ) {
    // NOSONAR: preserve callback identity and iteration arguments
    const order = compareNumeric(a, b);
    return {
      equal: order === 0,
      notequal: order !== 0,
      greaterthan: order > 0,
      greaterequal: order >= 0,
      lessthan: order < 0,
      lessequal: order <= 0,
    }[kind];
  }
  if (kind === 'equal') return a === b;
  if (kind === 'notequal') return a !== b;
  if (a === null || b === null) return false;
  if (kind === 'greaterthan') return a > b;
  if (kind === 'greaterequal') return a >= b;
  if (kind === 'lessthan') return a < b;
  return a <= b;
}
function addMonths(date, months) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const last = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, last));
  return result;
}
// Whole units, truncated toward zero; months and years count calendar boundaries. Native DIFFIN* rounding is a guess.
function diff(kind, from, to) {
  const ms = to - from;
  if (kind === 'diffindays') return Math.trunc(ms / DAY);
  if (kind === 'diffinhours') return Math.trunc(ms / 3_600_000);
  if (kind === 'diffinminutes') return Math.trunc(ms / 60_000);
  if (kind === 'diffinweeks') return Math.trunc(ms / (7 * DAY));
  const months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth();
  return kind === 'diffinmonths' ? months : Math.trunc(months / 12);
}

// Evaluates an expression against the stored row; ctx.related(lookup) is the parent row or null. Null in arithmetic and dates
// yields null (no guessed zero). Divide by zero yields null.
function evaluate(node, row, ctx) {
  const { kind } = node;
  if (kind === 'constant') return node.value;
  if (kind === 'field') return row[node.column] ?? null;
  if (kind === 'parent') return ctx.related(node.lookup)?.[node.column] ?? null;
  if (kind === 'if' || kind === 'and' || kind === 'or') return evaluateLogic(node, row, ctx);
  const values = node.args.map((arg) => evaluate(arg, row, ctx));
  if (kind === 'not') return values[0] !== true;
  if (kind === 'isnull') return values[0] === null || values[0] === undefined || values[0] === '';
  if (kind === 'concat') return concatenate(values);
  if (kind in { equal: 1, notequal: 1, greaterthan: 1, greaterequal: 1, lessthan: 1, lessequal: 1 })
    return compare(kind, values[0], values[1]);
  if (kind.startsWith('add') && kind !== 'add') return evaluateDateAdd(kind, values);
  if (kind.startsWith('diffin')) return evaluateDateDiff(kind, values);
  return evaluateArithmetic(kind, values);
}

function evaluateLogic(node, row, ctx) {
  if (node.kind === 'if') {
    const [condition, then, otherwise] = node.args;
    if (evaluate(condition, row, ctx) === true) return evaluate(then, row, ctx);
    if (otherwise) return evaluate(otherwise, row, ctx);
    return null;
  }
  if (node.kind === 'and') return node.args.every((arg) => evaluate(arg, row, ctx) === true);
  return node.args.some((arg) => evaluate(arg, row, ctx) === true);
}

function concatenate(values) {
  return values
    .map((value) => {
      if (value === null || value === undefined) return '';
      if (typeof value === 'object') return String(value.name ?? refId(value) ?? '');
      return String(value);
    })
    .join('');
}

function evaluateDateAdd(kind, values) {
  const date = asDate(values[0]),
    amount = asNumber(values[1]);
  if (date === null || amount === null) return null;
  if (kind === 'addmonths') return addMonths(date, Math.trunc(amount)).toISOString();
  if (kind === 'addyears') return addMonths(date, Math.trunc(amount) * 12).toISOString();
  const unit = { adddays: DAY, addhours: 3_600_000, addweeks: 7 * DAY }[kind];
  return new Date(date.getTime() + amount * unit).toISOString();
}

function evaluateDateDiff(kind, values) {
  const from = asDate(values[0]),
    to = asDate(values[1]);
  return from === null || to === null ? null : diff(kind, from, to);
}

function evaluateArithmetic(kind, values) {
  const numbers = values.map(asNumber);
  if (numbers.includes(null)) return null;
  // Exact decimal arithmetic (power-fx.mjs decimalArithmetic over exact-numeric.mjs); divide by zero is null.
  if (kind === 'add') return numbers.reduce((a, b) => decimalArithmetic('+', a, b));
  if (kind === 'subtract') return decimalArithmetic('-', numbers[0], numbers[1]);
  if (kind === 'multiply') return numbers.reduce((a, b) => decimalArithmetic('*', a, b));
  const quotient = decimalArithmetic('/', numbers[0], numbers[1]);
  return quotient instanceof FxError ? null : quotient;
}

// ---- Pack export

/** Validates a pack's calculatedColumns export: '<table>.<column>' keys mapping to synchronous functions. Returns the map. */
export function validateCalculatedColumns(map) {
  return validateDerivedColumns(map, 'calculatedColumns');
}

// ---- Extension

const states = new WeakMap();

function stateOf(api) {
  if (!states.has(api))
    states.set(api, { overrides: {}, reporter: onceReporter(), parsed: new Map(), depth: 0, provider: null });
  return states.get(api);
}

const report = (state, entry) => state.reporter.report(entry, `${entry.code}\u0000${entry.table}\u0000${entry.column}`);

/** The calculated columns of a table as { name: formulaDefinition }. */
function calculatedColumnsOf(api, logical) {
  return derivedColumnsOf(api, logical, CALCULATED);
}

// The parent row as a read copy: its own calculated columns read computed (store.withComputed), never stale.
function storedRow(store, logical, id) {
  if (id === null || id === undefined) return null;
  let mapping;
  try {
    mapping = store.resolveMapping(logical);
  } catch {
    return null;
  }
  const rows = store.tableRows(mapping.logicalName);
  const row = rows[store.rowIndex(mapping, rows, refId(id))] ?? null;
  return row && store.withComputed(mapping.logicalName, [row])[0];
}

// The parent row behind a lookup column of the row: the lookup's own logical_name first, else the N:1 relationship.
// The platform computes calculated columns itself, so the parent is read without the caller's read privilege (recorded
// 2026-12-23, two runs).
function relatedRow(store, mapping, row, lookup, table = null) {
  const value = row[lookup];
  if (value === null || value === undefined) return null;
  const target =
    (typeof value === 'object' && value.logical_name) ||
    table ||
    Object.values(mapping.relationships ?? {}).find((rel) => rel.many === false && rel.from === lookup)?.entity;
  return target ? storedRow(store, target, value) : null;
}

function parsedFormula(state, table, column, formula) {
  const key = `${table}.${column}\u0000${formula}`;
  if (!state.parsed.has(key)) state.parsed.set(key, parseCalculatedFormula(formula));
  return state.parsed.get(key);
}

// The tables a lookup column can point to: its declared targets and its N:1 relationship (relatedRow reads one of them).
function lookupTargets(api, table, lookup) {
  const store = api.store;
  const mapping = store.resolveMapping(table);
  const declared = store.fieldDefinitions(table, api.metadataFields)?.[lookup]?.targets ?? [];
  const related = Object.values(mapping.relationships ?? {})
    .filter((rel) => rel.many === false && rel.from === lookup)
    .map((rel) => rel.entity);
  const targets = new Set();
  for (const target of [...declared, ...related]) {
    try {
      targets.add(store.resolveMapping(target).logicalName);
    } catch {
      // A target without a mapping has no rows to read.
    }
  }
  return [...targets];
}

// The [table, column] pairs a parsed formula reads: the row's own columns and, through a lookup, the related table's.
function readsOf(api, logical, { ast, program }) {
  const reads = [];
  const related = (lookup, table, column) => {
    for (const target of table ? [table] : lookupTargets(api, logical, lookup)) reads.push([target, column]);
  };
  for (const read of program?.reads ?? [])
    if (read.lookup === null) reads.push([logical, read.column]);
    else related(read.lookup, read.table, read.column);
  const collect = (node) => {
    if (node.kind === 'field') reads.push([logical, node.column]);
    if (node.kind === 'parent') related(node.lookup, null, node.column);
    for (const arg of node.args ?? []) collect(arg);
  };
  if (ast) collect(ast);
  return reads;
}

// The number of calculated columns in the longest chain a column reads through, itself included (a pack override or an
// unsupported formula counts as one); a cycle is Infinity. Memoised per table revision (metadata and mappings).
function chainDepth(api, state, table, column) {
  const revision = api.store.tablesRevision([]);
  if (state.chains?.revision !== revision) state.chains = { revision, depths: new Map() };
  const { depths } = state.chains;
  const visiting = new Set();
  const depthOf = (logical, name) => {
    const key = `${logical}.${name}`;
    if (depths.has(key)) return depths.get(key);
    if (visiting.has(key)) return Infinity;
    visiting.add(key);
    const calculated = calculatedColumnsOf(api, logical);
    const reads = state.overrides[key]
      ? []
      : readsOf(api, logical, parsedFormula(state, logical, name, calculated[name]));
    let depth = 1;
    for (const [target, read] of reads)
      if (Object.hasOwn(calculatedColumnsOf(api, target), read)) depth = Math.max(depth, 1 + depthOf(target, read));
    visiting.delete(key);
    depths.set(key, depth);
    return depth;
  };
  return depthOf(table, column);
}

// row is the read copy: a chained calculated column reads computed (a column reading itself reads null).
// Now() is the time of the request in whole seconds, the same for every row of one answer (recorded 2026-12-23, two runs).
// A job has one context for its whole run, so its reads take the time as it is.
const answerTimes = new WeakMap();
function answerTime(store) {
  const request = currentRequest();
  const now = () => Math.floor(store.clock.now() / 1000) * 1000;
  if (request?.mode !== 'sync') return now();
  if (!answerTimes.has(request)) answerTimes.set(request, now());
  return answerTimes.get(request);
}

function computeColumn(api, state, c, mapping, row, column, formula) {
  const table = mapping.logicalName;
  // A copy of the parent row: a pack function cannot mutate the stored row outside the write journal.
  const ctx = {
    table,
    column,
    user: c.user ?? null,
    related: (lookup, hint = null) => cloneStateData(relatedRow(api.store, mapping, row, lookup, hint)),
  };
  const override = state.overrides[`${table}.${column}`];
  if (override) {
    const value = override(cloneStateData(row), ctx);
    if (!isThenable(value)) return value ?? null;
    report(state, {
      code: 'CALCULATED_UNSUPPORTED',
      table,
      column,
      message: 'The pack calculatedColumns function returned a promise; calculated columns are computed synchronously.',
    });
    return null;
  }
  const parsed = parsedFormula(state, table, column, formula);
  // A chain of calculated columns is at most 5 deep, decided from the definitions alone (never from which columns a read
  // copy already settled). The live depth only guards recursion the definitions do not show (a lookup to an undeclared target).
  const chain = chainDepth(api, state, table, column);
  if (chain > MAX_CHAIN || state.depth >= MAX_DEPTH) {
    report(state, {
      code: 'CALCULATED_UNSUPPORTED',
      table,
      column,
      message:
        chain === Infinity
          ? 'The column is calculated through a cycle of calculated columns. The column reads as null.'
          : `The column is calculated through more than ${MAX_CHAIN} chained calculated columns. The column reads as null.`,
    });
    return null;
  }
  state.depth++;
  try {
    if (parsed.unsupported) unsupported(parsed.unsupported);
    const value = parsed.program
      ? runCalculatedXaml(parsed.program, { ...ctx, row, now: () => answerTime(api.store) })
      : evaluate(parsed.ast, row, ctx);
    return typedValue(api, table, column, value ?? null);
  } catch (error) {
    // A value outside the subset names its reason. Any other evaluation failure is confined to this column of this row:
    // a stored value one caller wrote never fails another caller's read of the table (the text of the error is not
    // reported, since it can carry row data).
    const reason =
      error instanceof Unsupported || isUnsupported(error)
        ? error.message
        : `The formula could not be evaluated for a row (${error?.name ?? 'Error'}).`;
    report(state, {
      code: 'CALCULATED_UNSUPPORTED',
      table,
      column,
      message: `${reason} The column reads as null; supply a pack calculatedColumns['${table}.${column}'] function.`,
    });
    return null;
  } finally {
    state.depth--;
  }
}

// A calculated money value keeps the digits of its result: the precision of the column shows in the formatted value only
// (recorded 2026-12-24, two runs: 0.125, 0.625 and 1.005 in a column of precision 2 and PrecisionSource 2, rows in the base
// currency). Not recorded: a row in another currency, the other precision sources, and a result of more than the four digits
// that money has on the wire.
const MONEY_PLACES = 4;
// A computed number in the column's type: a decimal rounded to the column's precision (Accuracy), a whole number to an
// integer. A plain number stays a plain number; an exact decimal stays exact.
function typedValue(api, table, column, value) {
  if (typeof value !== 'number' && !isExactNumeric(value)) return value;
  const definition = api.store.fieldDefinitions(table, api.metadataFields)?.[column] ?? {};
  const facts = { ...definition, ...definition.columnMetadata };
  const type = String(facts.dataverseType ?? facts.type ?? '').toLowerCase();
  let places;
  if (['int', 'integer', 'bigint', 'whole'].includes(type)) places = 0;
  else if (type === 'money') places = MONEY_PLACES;
  else if (type === 'decimal') {
    const precision = Number(facts.precision ?? facts.Precision ?? 2);
    places = Number.isInteger(precision) ? Math.min(10, Math.max(0, precision)) : 2;
  } else return value;
  // roundNumeric answers a plain number when it holds the digits exactly, else an exact decimal.
  const rounded = roundNumeric(value, places, type === 'money' ? 'Money' : 'Decimal');
  if (!isExactNumeric(rounded)) return rounded;
  return typeof value === 'number' || places === 0 ? Number(rounded.value) : rounded;
}

// Sorting is disabled on a calculated column that references a parent column, another calculated column or Now()
// (Learn "Define calculated columns"); such an order is ignored.
function sortable(api, state, logical, column) {
  const calculated = calculatedColumnsOf(api, logical);
  const { ast, program } = parsedFormula(state, logical, column, calculated[column]);
  if (program)
    return (
      !program.usesNow && program.reads.every((read) => read.lookup === null && !Object.hasOwn(calculated, read.column))
    );
  const blocked = (node) =>
    node.kind === 'parent' ||
    (node.kind === 'field' && Object.hasOwn(calculated, node.column)) ||
    (node.args ?? []).some(blocked);
  return !ast || !blocked(ast);
}

/**
 * install(api, { calculatedColumns, diagnostic }): calculatedColumns is the pack export (validateCalculatedColumns), diagnostic
 * receives each diagnostic once. Exposes api.calculatedColumns = { columnsOf(table), compute(table, row), diagnostics(), describe() }.
 */
function install(api, options = {}) {
  const state = stateOf(api);
  state.overrides = validateCalculatedColumns(options.calculatedColumns ?? packOverrides(api, 'calculatedColumns'));
  state.reporter = onceReporter(options.diagnostic ?? api.diagnostic ?? null);
  api.calculatedColumns = {
    columnsOf: (table) => calculatedColumnsOf(api, table),
    compute(table, row, c = {}) {
      const mapping = api.store.resolveMapping(table);
      return Object.fromEntries(
        Object.entries(calculatedColumnsOf(api, mapping.logicalName)).map(([column, formula]) => [
          column,
          computeColumn(api, state, c, mapping, row, column, formula),
        ]),
      );
    },
    diagnostics: () => [...state.reporter.diagnostics],
    describe: () => describe(api),
  };
  // One computed-value source for every read (store.setComputedColumns): Web API, FetchXML, $filter, $orderby, $apply,
  // the property route and the portal read the computed value; the platform computes it, so the pack ctx.user is null.
  state.provider = {
    columnsOf: (logical) => Object.keys(calculatedColumnsOf(api, logical)),
    compute: (logical, column, { row }) => {
      const mapping = api.store.resolveMapping(logical);
      return computeColumn(api, state, {}, mapping, row, column, calculatedColumnsOf(api, logical)[column]);
    },
    sortable: (logical, column) => sortable(api, state, logical, column),
  };
  api.store.setComputedColumns('dataverse-calculated', state.provider);
  api.recordHooks.add('beforeWrite', (c, mapping, { operation, data }) => {
    if (operation === 'delete' || !data) return;
    const calculated = calculatedColumnsOf(api, mapping.logicalName);
    // Native (captured 2026-11-23, Dataverse Web API and the portal /_api): a create or update that includes a
    // calculated column answers 204 and ignores its value; an update with only calculated columns changes no stored
    // column, though modifiedon and versionnumber advance as for an empty update. The value is computed on read.
    for (const column of Object.keys(data)) {
      if (!Object.hasOwn(calculated, column.toLowerCase())) continue;
      delete data[column];
      report(state, {
        code: 'CALCULATED_WRITE_IGNORED',
        table: mapping.logicalName,
        column,
        message: 'A write included this calculated column; its value was ignored, as the platform ignores it.',
      });
    }
  });
}

// Reseed: parsed formulas and the once-per-column diagnostics start again (the metadata may have changed).
function reset(api) {
  const state = stateOf(api);
  state.parsed.clear();
  state.reporter.clear();
  state.depth = 0;
  state.chains = null;
  if (state.provider) api.store.setComputedColumns('dataverse-calculated', state.provider);
}

/** Capability record: contract, or behaviour when the installed api's pack overrides cover every calculated column. */
function describe(api = null) {
  const overrides = api ? (states.get(api)?.overrides ?? {}) : {};
  // Without overrides every possible column set has the contract level.
  const columns =
    api && Object.keys(overrides).length
      ? Object.keys(api.store.state.mappings ?? {}).flatMap((table) =>
          Object.keys(calculatedColumnsOf(api, table)).map((column) => `${table}.${column}`),
        )
      : [];
  return {
    name: 'dataverse-calculated',
    version: 1,
    kind: 'dataverse-extension',
    level: columns.length > 0 && columns.every((key) => key in overrides) ? 'behaviour' : 'contract',
    operations: OPERATIONS,
    requires: ['metadata:FormulaDefinition'],
    principal: 'platform',
    stateOwner: 'none',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-calculated', install, reset, describe };

registerPackExport('calculatedColumns', {
  key: (key) => key.toLowerCase(),
  check: packCheck(validateCalculatedColumns),
});
