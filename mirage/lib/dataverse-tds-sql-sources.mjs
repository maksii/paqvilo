// Row sources of the TDS evaluator that are not a query: the tables a name stands for, the functions that return rows and
// the column names every source has before it runs. No rows of the store pass through here.
import { systemView } from './dataverse-tds-catalog.mjs';
import { SQL_PLACE } from './dataverse-tds-sql-lexer.mjs';

const lower = (value) => String(value).toLowerCase();
const TEXT_LENGTH = 4000;

export function fail(number, message, endpoint) {
  throw { number, message, class: 16, state: 1, ...(endpoint && { endpoint }) }; // NOSONAR: thrown value is part of the error contract
}

// A refusal's endpoint text with the place its node starts at, when the parser noted one.
export const placedText = (text, node) =>
  node[SQL_PLACE] ? `${text} Line:${node[SQL_PLACE].line}, Position:${node[SQL_PLACE].position}` : text;

const JSON_TYPES = { string: 1, number: 2, boolean: 3 };
function jsonType(value) {
  if (value === null) return 0;
  if (Array.isArray(value)) return 4;
  return JSON_TYPES[typeof value] ?? 5;
}
function jsonText(value) {
  if (value === null || typeof value === 'string') return value;
  return JSON.stringify(value);
}

// OPENJSON without a schema: one row per member. ponytail: a nested value is written again, not cut from the text.
function openJson([text]) {
  if (text === null) return [];
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return fail(13609, 'JSON text is not properly formatted.');
  }
  if (value === null || typeof value !== 'object') return fail(13609, 'JSON text is not properly formatted.');
  return Object.entries(value).map(([key, item]) => [key, jsonText(item), jsonType(item)]);
}

function stringSplit([text, separator]) {
  if (typeof separator !== 'string' || separator.length !== 1)
    fail(214, "Procedure expects parameter 'separator' of type 'nchar(1)/nvarchar(1)'.");
  return text === null ? [] : text.split(separator).map((part) => [part]);
}

// Functions in FROM: how many arguments they take, the columns they return and their rows from text arguments.
export const TABLE_FUNCTIONS = new Map([
  [
    'OPENJSON',
    {
      args: 1,
      names: ['key', 'value', 'type'],
      types: [{ type: 'nvarchar', length: TEXT_LENGTH }, { type: 'nvarchar', length: -1 }, { type: 'tinyint' }],
      rows: openJson,
    },
  ],
  ['STRING_SPLIT', { args: 2, names: ['value'], types: [{ type: 'nvarchar', length: -1 }], rows: stringSplit }],
]);

/**
 * The table a TableRef names: a table of the catalog, a view of its metadata or a table variable. The last two carry their
 * `rows`; a catalog table is read through the scan.
 */
export function tableOf(source, st) {
  const schema = source.schema === null ? null : lower(source.schema);
  if (source.name.startsWith('@')) return tableVariable(source, st);
  const table =
    schema === null || schema === 'dbo'
      ? st.catalog.tables.get(lower(source.name))
      : systemView(st.catalog, schema, source.name, st.organizationName);
  if (table) return table;
  return fail(208, `Invalid object name '${source.name}'.`, placedText(`Invalid table name ${source.name}.`, source));
}

function tableVariable({ name }, st) {
  return st.tableVariables.get(lower(name)) ?? fail(1087, `Must declare the table variable "${name}".`);
}

// FROM sources in evaluation order: each entry's source, then its joins.
export function sourcesOf(select) {
  return (select.from ?? []).flatMap((entry) => [entry.source, ...entry.joins.map((join) => join.source)]);
}

// Output names of a query, computed without running it. Derived tables need them before their rows exist,
// so a CROSS APPLY over zero rows still has its columns.
export function queryNames(query, st) {
  if (query.type === 'SetOperation') return queryNames(query.left, st);
  return query.columns.flatMap((column) => queryColumnNames(column, query, st));
}

export const outputName = (column) =>
  column.alias ?? (column.expr.type === 'ColumnRef' ? column.expr.parts.at(-1) : '');

function queryColumnNames(column, query, st) {
  if (column.kind === 'Assign') return [];
  if (column.kind === 'Expr') return [outputName(column)];
  const qualifier = column.qualifier === null ? null : lower(column.qualifier);
  return sourcesOf(query)
    .filter((source) => qualifier === null || lower(source.alias ?? source.name) === qualifier)
    .flatMap((source) => sourceNames(source, st));
}

export function sourceNames(source, st) {
  if (source.type === 'Derived') return queryNames(source.query, st);
  if (source.type === 'Values') return source.columns;
  if (source.type === 'TableFunction') return TABLE_FUNCTIONS.get(source.name).names;
  if (source.type === 'Pivot') return [...pivotKept(source, sourceNames(source.source, st)), ...source.values];
  if (source.type === 'Unpivot')
    return [...unpivotKept(source, sourceNames(source.source, st)), source.value, source.name];
  return tableOf(source, st).columns.map((column) => column.name);
}

// The columns of an UNPIVOT's source that stay: all but the ones that become rows.
export function unpivotKept({ columns }, names) {
  const used = new Set(columns.map(lower));
  return names.filter((name) => !used.has(lower(name)));
}

// The columns of a PIVOT's source that stay: all but the aggregated one and the one whose values become columns.
export function pivotKept({ aggregate, column }, names) {
  const used = new Set(
    [column, ...aggregate.args].filter((node) => node.type === 'ColumnRef').map((node) => lower(node.parts.at(-1))),
  );
  return names.filter((name) => !used.has(lower(name)));
}
