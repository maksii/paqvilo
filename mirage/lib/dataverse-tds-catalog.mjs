// Dataverse TDS (SQL) catalog: the columns the read-only SQL endpoint exposes for each store table,
// and how a Web API formatted row projects onto those SQL column names.
import { FORMATTED, LOOKUP_LOGICAL } from './webapi-format.mjs';
import { relationshipsOf } from './dataverse-standard.mjs';
import { decimalParts, decimalText, isExactNumeric, roundNumeric } from './exact-numeric.mjs';

// ponytail: fixed lengths for text and the synthesized name columns; the endpoint's real lengths are not documented.
// Text without a maxLength and the name columns are nvarchar(4000); a longer result value widens its column.
const TEXT_LENGTH = 4000;
const LOOKUP_NAME_LENGTH = 4000;
const TYPE_LENGTH = 64;
const CHOICE_NAME_LENGTH = 4000;
const MAX = -1; // nvarchar(max): multi-line text.
const TEXT_TYPES = new Set(['nvarchar', 'string', 'text', 'textarea', 'email', 'entityname']);
const MEMO_TYPES = new Set(['memo', 'ntext']);
const CHOICE_TYPES = new Set(['picklist', 'state', 'status']);
// customer and owner are polymorphic: the docs do not list the `<x>type` column; it is emitted as a guess.
const POLYMORPHIC = new Set(['customer', 'owner']);
const LOOKUP_TYPES = new Set(['lookup', ...POLYMORPHIC]);
// [sqlType, precision, scale]. Money is decimal(19,4); datetime is UTC.
const SCALAR = {
  int: ['int'],
  integer: ['int'],
  bigint: ['bigint'],
  bit: ['bit'],
  boolean: ['bit'],
  datetime: ['datetime'],
  float: ['float', 53],
  double: ['float', 53],
  money: ['money', 19, 4],
  uniqueidentifier: ['uniqueidentifier'],
  primarykey: ['uniqueidentifier'],
};

const column = (name, sqlType, source, { length = null, precision = null, scale = null, nullable = true } = {}) => ({
  name,
  sqlType,
  length,
  precision,
  scale,
  nullable,
  source,
});

// SQL columns for one Dataverse column; [] when the endpoint does not expose it (file, image, multi-select, partylist, virtual, ...).
function columnsOf(name, def) {
  const raw = String(def?.dataverseType ?? def?.type ?? 'nvarchar').toLowerCase();
  const plain = { kind: 'attribute', attribute: name };
  if (LOOKUP_TYPES.has(raw)) {
    const attribute = `_${name}_value`;
    const columns = [
      column(name, 'uniqueidentifier', { kind: 'attribute', attribute }),
      column(`${name}name`, 'nvarchar', { kind: 'lookupName', attribute }, { length: LOOKUP_NAME_LENGTH }),
    ];
    if (POLYMORPHIC.has(raw))
      columns.push(column(`${name}type`, 'nvarchar', { kind: 'lookupType', attribute }, { length: TYPE_LENGTH }));
    return columns;
  }
  const choice = CHOICE_TYPES.has(raw) || (Array.isArray(def?.options) && (raw === 'int' || raw === 'integer'));
  if (choice) {
    return [
      column(name, 'int', plain),
      column(`${name}name`, 'nvarchar', { kind: 'choiceName', attribute: name }, { length: CHOICE_NAME_LENGTH }),
    ];
  }
  if (TEXT_TYPES.has(raw)) return [column(name, 'nvarchar', plain, { length: def?.maxLength ?? TEXT_LENGTH })];
  if (MEMO_TYPES.has(raw)) return [column(name, 'nvarchar', plain, { length: MAX })];
  if (raw === 'decimal' || raw === 'numeric')
    return [column(name, 'decimal', plain, { precision: 38, scale: def?.precision ?? 2 })];
  const scalar = SCALAR[raw];
  if (!scalar) return [];
  const [sqlType, precision = null, scale = null] = scalar;
  return [column(name, sqlType, plain, { precision, scale })];
}

/**
 * Catalog of the store's tables the SQL endpoint exposes. Tables are keyed by lowercase logical name.
 * Virtual tables (isVirtual or dataSourceId) and private mappings without a routable entity set are skipped.
 * metadataFields(logical) and metadata(logical) are optional field-definition sources, merged over the mapping's fields.
 */
export function buildCatalog({ store, metadataFields, metadata }) {
  const tables = new Map();
  for (const [logical, mapping] of Object.entries(store.state.mappings ?? {})) {
    if (!mapping.entitySet || mapping.isVirtual || mapping.dataSourceId) continue;
    const fields = { ...store.fieldDefinitions(logical, metadataFields), ...metadata?.(logical) };
    const idColumn = mapping.idColumn;
    const columns = [
      column(idColumn, 'uniqueidentifier', { kind: 'attribute', attribute: idColumn }, { nullable: false }),
    ];
    for (const [name, def] of Object.entries(fields)) {
      if (name === idColumn || name.includes('@')) continue;
      columns.push(...columnsOf(name.toLowerCase(), def));
    }
    // Lookups the relationships name but the field definitions don't (a standard table's lookup) get their columns too.
    const named = new Set(columns.map((c) => c.name));
    for (const rel of Object.values(relationshipsOf(store, logical, mapping.relationships))) {
      const name = String(rel?.from ?? '').toLowerCase();
      if (rel?.many !== false || !name || named.has(name) || name.includes('@')) continue;
      named.add(name);
      columns.push(...columnsOf(name, { dataverseType: 'lookup' }));
    }
    const key = logical.toLowerCase();
    tables.set(key, { logicalName: key, entitySet: mapping.entitySet, idColumn, columns });
  }
  return { tables };
}

/**
 * One store row as SQL columns, from its Web API formatted row. Lookup and choice names come from the
 * FormattedValue annotations; a polymorphic type from the lookuplogicalname annotation. A plain column the
 * formatted row omits falls back to the store row.
 */
export function projectRow(table, storeRow, formatted) {
  const row = {};
  for (const { name, source } of table.columns) {
    const { kind, attribute } = source;
    if (kind === 'lookupName' || kind === 'choiceName') row[name] = formatted[`${attribute}${FORMATTED}`] ?? null;
    else if (kind === 'lookupType') row[name] = formatted[`${attribute}${LOOKUP_LOGICAL}`] ?? null;
    else if (Object.hasOwn(formatted, attribute)) row[name] = formatted[attribute] ?? null;
    else row[name] = storeRow?.[attribute.replace(/^_(.+)_value$/, '$1')] ?? null;
  }
  return row;
}

const DATETIME_TEXT = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}\S*))?$/;
const TIME_ZONE = /(?:Z|[+-]\d{2}:\d{2})$/;
const MONEY_SCALE = 4;
const CONVERTED_TYPES = new Set(['datetime', 'money', 'decimal', 'bigint']);

// Date text of a row as a UTC Date. Text without a zone is UTC and text without a time is midnight.
function sqlDate(value) {
  const m = DATETIME_TEXT.exec(value);
  if (!m) return value;
  const time = m[2] ?? '00:00';
  const date = new Date(`${m[1]}T${time}${TIME_ZONE.test(time) ? '' : 'Z'}`);
  return Number.isNaN(date.getTime()) ? value : date;
}

// The exact decimal parts of a number or numeric text; null for anything else, such as the text of a masked column.
function numericParts(value) {
  if (!isExactNumeric(value) && !['number', 'bigint', 'string'].includes(typeof value)) return null;
  try {
    return decimalParts(value);
  } catch {
    return null;
  }
}

function sqlDecimal(value, scale) {
  const parts = numericParts(value);
  if (!parts) return value;
  const rounded = parts.scale > scale ? decimalParts(roundNumeric(decimalText(parts), scale)) : parts;
  const coefficient = rounded.coefficient * 10n ** BigInt(scale - rounded.scale);
  return { decimal: decimalText({ coefficient, scale }) };
}

function sqlBigint(value) {
  const parts = numericParts(value);
  return parts?.scale === 0 ? parts.coefficient : value;
}

/**
 * A projected row in the evaluator's value model (dataverse-tds-sql-functions.mjs): money and decimal as exact text of the
 * column scale, bigint as a BigInt, datetime as a UTC Date. An empty text in such a column is NULL; any other value the
 * column type cannot read, such as the text of a masked column, stays as it is.
 */
export function sqlRow(table, row) {
  for (const { name, sqlType, scale } of table.columns) {
    const value = row[name];
    if (value === null || value === undefined || !CONVERTED_TYPES.has(sqlType)) continue;
    if (value === '') row[name] = null;
    else if (sqlType === 'datetime') row[name] = sqlDate(value);
    else if (sqlType === 'money') row[name] = sqlDecimal(value, MONEY_SCALE);
    else if (sqlType === 'decimal') row[name] = sqlDecimal(value, scale ?? 0);
    else row[name] = sqlBigint(value);
  }
  return row;
}

// The metadata views the endpoint answers, with the one column of each that is recorded.
const SYSTEM_VIEWS = {
  'sys.databases': { column: 'name', values: (catalog, organizationName) => [organizationName] },
  'sys.tables': { column: 'name', values: (catalog) => [...catalog.tables.keys()] },
  'information_schema.tables': { column: 'TABLE_NAME', values: (catalog) => [...catalog.tables.keys()] },
};
const VIEW_NAME_LENGTH = 128;

/** A metadata view as a table that carries its rows, or null when the endpoint has none of that name. */
export function systemView(catalog, schema, name, organizationName = null) {
  const view = SYSTEM_VIEWS[`${schema}.${name}`.toLowerCase()];
  if (!view) return null;
  return {
    logicalName: name.toLowerCase(),
    columns: [{ name: view.column, sqlType: 'nvarchar', length: VIEW_NAME_LENGTH, nullable: true }],
    rows: view.values(catalog, organizationName).map((value) => [value]),
  };
}
