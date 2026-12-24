// Dataverse TDS (SQL) catalog: the columns the read-only SQL endpoint exposes for each store table,
// and how a Web API formatted row projects onto those SQL column names.
import { FORMATTED, LOOKUP_LOGICAL } from './webapi-format.mjs';
import { unreadableField } from './dataverse-metadata.mjs';
import { relationshipsOf, standardFields } from './dataverse-standard.mjs';
import { decimalParts, decimalText, isExactNumeric, roundNumeric } from './exact-numeric.mjs';

// ponytail: fixed lengths for text and the synthesized name columns; the endpoint's real lengths are not documented.
// Text without a maxLength and the name columns are nvarchar(4000); a longer result value widens its column.
const TEXT_LENGTH = 4000;
const LOOKUP_NAME_LENGTH = 4000;
const CHOICE_NAME_LENGTH = 4000;
const MAX = -1; // nvarchar(max): multi-line text.
const TEXT_TYPES = new Set(['nvarchar', 'string', 'text', 'textarea', 'email', 'entityname']);
const MEMO_TYPES = new Set(['memo', 'ntext']);
const CHOICE_TYPES = new Set(['picklist', 'state', 'status']);
// customer and owner are polymorphic: they have a `<x>type` column with the type code of the table (recorded for ownerid).
const POLYMORPHIC = new Set(['customer', 'owner']);
const LOOKUP_TYPES = new Set(['lookup', ...POLYMORPHIC]);

// The columns the endpoint adds to a lookup follow a live organization (recorded for account and an own table):
// `<x>name`; `<x>yominame` for one that names a person or an organization; `<x>dsc`, on the owner of every table and on
// these lookups of the standard tables.
const YOMI_TARGETS = new Set(['systemuser', 'team', 'account', 'contact', 'externalparty']);
const DSC_TARGETS = new Set(['systemuser', 'team', 'account', 'contact', 'transactioncurrency']);
// A table without a Yomi name of its own kind takes the name; the text of the column is not recorded.
const NAMED_YOMI_TARGETS = new Set(['systemuser', 'team', 'contact', 'externalparty']);
const NO_NAME_COLUMNS = new Set(['owninguser', 'owningteam']);
const PREFIXED = /^[a-z][a-z0-9]{0,7}_/;
// Targets of the lookups every table has, for a definition that does not name them.
const TARGETS = {
  ownerid: ['systemuser', 'team'],
  createdby: ['systemuser'],
  createdonbehalfby: ['systemuser'],
  modifiedby: ['systemuser'],
  modifiedonbehalfby: ['systemuser'],
  createdbyexternalparty: ['externalparty'],
  modifiedbyexternalparty: ['externalparty'],
};
// The added columns of these are not named after their column.
const NAME_BASES = {
  slaid: 'sla',
  donotsendmm: 'donotsendmarketingmaterial',
  'account.masterid': 'masteraccountid',
  'contact.masterid': 'mastercontactid',
};
// At the end of every table, after the columns in the order of their names. Their texts are not recorded, so they are NULL.
const LAST_COLUMNS = ['crm_moneyformatstring', 'crm_priceformatstring'];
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

const column = (
  name,
  sqlType,
  source,
  { length = null, precision = null, scale = null, nullable = true, kind } = {},
) => ({
  name,
  sqlType,
  length,
  precision,
  scale,
  nullable,
  source,
  ...(kind && { kind }),
});

const namesOf = (base, kind, attribute) =>
  column(`${base}name`, 'nvarchar', { kind, attribute }, { length: LOOKUP_NAME_LENGTH });

// ownerid is polymorphic also where the definition calls it a plain lookup.
function lookupColumns(name, base, targets, { polymorphic, standard }) {
  const attribute = `_${name}_value`;
  const columns = [column(name, 'uniqueidentifier', { kind: 'attribute', attribute })];
  if (NO_NAME_COLUMNS.has(name)) return columns;
  columns.push(namesOf(base, 'lookupName', attribute));
  if (targets.some((target) => YOMI_TARGETS.has(target)))
    columns.push(
      column(`${base}yominame`, 'nvarchar', { kind: 'lookupYomiName', attribute }, { length: LOOKUP_NAME_LENGTH }),
    );
  if (polymorphic) columns.push(column(`${base}type`, 'int', { kind: 'lookupType', attribute }));
  const described = standard && !PREFIXED.test(name) && targets.some((target) => DSC_TARGETS.has(target));
  if (name === 'ownerid' || described) columns.push(column(`${base}dsc`, 'int', { kind: 'unrecorded', attribute }));
  return columns;
}

// SQL columns for one Dataverse column; [] when the endpoint does not expose it (file, image, multi-select, partylist, virtual, ...).
// A column that no read returns is left out; the label of a yes/no column stays (both recorded for isprivate
// of account, the value of the label not).
// written: the column's name as it is defined, which a few standard columns spell with capitals.
function columnsOf(written, field, logical, related) {
  const name = written.toLowerCase();
  const standard = standardFields(logical)?.[written];
  const def = field ?? standard ?? { dataverseType: 'lookup' };
  const hidden = unreadableField(def) || unreadableField(standard);
  const base = NAME_BASES[`${logical}.${name}`] ?? NAME_BASES[name] ?? name;
  // The Web API answers an ID column of a standard table as a value, also where a relationship leads from it.
  const isId = standard?.dataverseType === 'uniqueidentifier';
  const raw = isId ? 'uniqueidentifier' : String(def?.dataverseType ?? def?.type ?? 'nvarchar').toLowerCase();
  const plain = { kind: 'attribute', attribute: written };
  if (hidden) {
    if (SCALAR[raw]?.[0] !== 'bit') return [];
    return [column(`${base}name`, 'nvarchar', { kind: 'unrecorded', attribute: name }, { length: CHOICE_NAME_LENGTH })];
  }
  if (name === 'regardingobjecttypecode')
    return [column(name, 'int', { kind: 'lookupType', attribute: '_regardingobjectid_value' })];
  if (LOOKUP_TYPES.has(raw)) {
    const targets = [...(def?.targets ?? []), ...(related ?? []), ...(TARGETS[name] ?? [])];
    const polymorphic = POLYMORPHIC.has(raw) || name === 'ownerid';
    return lookupColumns(name, base, targets, { polymorphic, standard: !PREFIXED.test(logical) });
  }
  const choice = CHOICE_TYPES.has(raw) || (Array.isArray(def?.options) && (raw === 'int' || raw === 'integer'));
  if (choice) {
    return [
      column(name, 'int', plain),
      column(`${base}name`, 'nvarchar', { kind: 'choiceName', attribute: name }, { length: CHOICE_NAME_LENGTH }),
    ];
  }
  if (SCALAR[raw]?.[0] === 'bit') {
    const label = column(
      `${base}name`,
      'nvarchar',
      { kind: 'choiceName', attribute: written },
      { length: CHOICE_NAME_LENGTH },
    );
    return [column(name, 'bit', plain), label];
  }
  if (TEXT_TYPES.has(raw)) return [column(name, 'nvarchar', plain, { length: def?.maxLength ?? TEXT_LENGTH })];
  if (raw === 'image') return [column(name, 'nvarchar', { kind: 'unrecorded', attribute: name }, { length: MAX })];
  if (MEMO_TYPES.has(raw)) return [column(name, 'nvarchar', plain, { length: MAX })];
  if (raw === 'decimal' || raw === 'numeric')
    return [column(name, 'decimal', plain, { precision: 38, scale: def?.precision ?? 2 })];
  const scalar = SCALAR[raw];
  if (!scalar) return [];
  const [sqlType, precision = null, scale = null] = scalar;
  const kind = name === 'versionnumber' ? 'rowversion' : undefined;
  return [column(name, sqlType, plain, { precision, scale, kind })];
}

// The columns in the endpoint's order: by name, ordinal and in upper case, so `_` follows the letters. A name that a
// lookup or choice adds wins over a definition of the same name.
function inOrder(columns) {
  const byName = new Map();
  for (const item of columns)
    if (!byName.has(item.name) || item.source.kind !== 'attribute') byName.set(item.name, item);
  const keyed = [...byName.values()].map((item) => ({ item, key: item.name.toUpperCase() }));
  keyed.sort((a, b) => (a.key < b.key ? -1 : 1));
  return [
    ...keyed.map(({ item }) => item),
    ...LAST_COLUMNS.map((name) =>
      column(name, 'nvarchar', { kind: 'unrecorded', attribute: null }, { length: TEXT_LENGTH }),
    ),
  ];
}

// Lookups the relationships of a table name, with their targets.
function lookupTargets(store, logical, relationships) {
  const related = new Map();
  for (const rel of Object.values(relationshipsOf(store, logical, relationships))) {
    const name = String(rel?.from ?? '').toLowerCase();
    if (rel?.many !== false || !name || name.includes('@')) continue;
    related.set(name, [...(related.get(name) ?? []), String(rel.entity ?? '').toLowerCase()]);
  }
  return related;
}

/**
 * Catalog of the store's tables the SQL endpoint exposes. Tables are keyed by lowercase logical name.
 * Virtual tables (isVirtual or dataSourceId) and private mappings without a routable entity set are skipped.
 * metadataFields(logical) and metadata(logical) are optional field-definition sources, merged over the mapping's fields.
 * typeCode(logical) is the object type code of a table, for `owneridtype`.
 */
export function buildCatalog({ store, metadataFields, metadata, typeCode = () => null }) {
  const tables = new Map();
  for (const [logical, mapping] of Object.entries(store.state.mappings ?? {})) {
    if (!mapping.entitySet || mapping.isVirtual || mapping.dataSourceId) continue;
    const fields = { ...store.fieldDefinitions(logical, metadataFields), ...metadata?.(logical) };
    const idColumn = mapping.idColumn;
    const key = logical.toLowerCase();
    const related = lookupTargets(store, logical, mapping.relationships);
    const columns = [
      column(idColumn, 'uniqueidentifier', { kind: 'attribute', attribute: idColumn }, { nullable: false }),
    ];
    for (const [name, def] of Object.entries(fields)) {
      if (name === idColumn || name.includes('@')) continue;
      columns.push(...columnsOf(name, def, key, related.get(name.toLowerCase())));
    }
    // Those the field definitions don't have (a standard table's lookup) get their columns too.
    const named = new Set(columns.map((c) => c.name));
    for (const [name, targets] of related) if (!named.has(name)) columns.push(...columnsOf(name, null, key, targets));
    tables.set(key, { logicalName: key, entitySet: mapping.entitySet, idColumn, typeCode, columns: inOrder(columns) });
  }
  return { tables };
}

/**
 * One store row as SQL columns, from its Web API formatted row. Lookup and choice names come from the
 * FormattedValue annotations; a polymorphic type from the lookuplogicalname annotation. A plain column the
 * formatted row omits falls back to the store row. A column of kind `unrecorded` is NULL.
 */
export function projectRow(table, storeRow, formatted) {
  const row = {};
  for (const { name, source } of table.columns) {
    const { kind, attribute } = source;
    const target = formatted[`${attribute}${LOOKUP_LOGICAL}`];
    if (kind === 'unrecorded') row[name] = null;
    else if (kind === 'lookupName' || kind === 'choiceName') row[name] = formatted[`${attribute}${FORMATTED}`] ?? null;
    else if (kind === 'lookupYomiName')
      row[name] = NAMED_YOMI_TARGETS.has(target) ? (formatted[`${attribute}${FORMATTED}`] ?? null) : null;
    else if (kind === 'lookupType') row[name] = target ? table.typeCode(target) : null;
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
