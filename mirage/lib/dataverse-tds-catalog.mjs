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

// The columns the endpoint adds to a lookup follow a live organization (recorded for account, contact, systemuser, task,
// annotation and an own table): `<x>name`; `<x>yominame` for one that names a person or an organization; `<x>dsc`, on the
// owner of every table and on a lookup of a standard table that leads to these tables only.
const YOMI_TARGETS = new Set(['systemuser', 'team', 'account', 'contact', 'externalparty']);
const DSC_TARGETS = new Set(['systemuser', 'team', 'account', 'contact']);
// Columns that lead elsewhere and have one all the same.
const DSC_COLUMNS = new Set(['systemuser.businessunitid', 'systemuser.organizationid']);
// The yomi name of a user is its name (recorded for users and contacts); that of an account is empty (recorded for a
// parent account).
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
  'contact.accountid': ['account'],
  'contact.parentcontactid': ['contact'],
};
// Lookups and yes/no columns that stand without a name column.
const PLAIN = new Set([
  'annotation.objectid',
  'systemuser.calendarid',
  'systemuser.defaultfilterspopulated',
  'systemuser.isemailaddressapprovedbyo365admin',
  'systemuser.issyncwithdirectory',
]);
// The yes/no columns no read returns that keep their label. The label is that of false in every recorded row.
const HIDDEN_LABELS = new Set(['isprivate', 'iscompressed']);
const HIDDEN_LABEL = 'No';
// Columns of the Web API that the endpoint leaves out.
const isLeftOut = (logical, name, type) => logical === 'contact' && type === 'money' && name.endsWith('_base');
// The added columns of these are not named after their column.
const NAME_BASES = {
  slaid: 'sla',
  donotsendmm: 'donotsendmarketingmaterial',
  'account.masterid': 'masteraccountid',
  'contact.masterid': 'mastercontactid',
};
// After the columns in the order of their names, at the end of an own table and of a standard table with money columns: the
// format of the currency of the row. Recorded for the euro with two decimals; a row without a currency is not recorded.
const LAST_COLUMNS = ['crm_moneyformatstring', 'crm_priceformatstring'];
const CURRENCY = '_transactioncurrencyid_value';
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

const named = (base, attribute) =>
  column(`${base}name`, 'nvarchar', { kind: 'choiceName', attribute }, { length: CHOICE_NAME_LENGTH });

const constant = (name, sqlType, value, options) =>
  column(name, sqlType, { kind: 'constant', attribute: null, value }, options);

// Whether a lookup of a table has a `<x>dsc` column, which is 0 in every row, also in one without a value.
function hasDsc(logical, name, targets, hasMoney) {
  if (name === 'ownerid') return true;
  if (PREFIXED.test(logical) || PREFIXED.test(name)) return false;
  if (name === 'transactioncurrencyid') return hasMoney;
  return DSC_COLUMNS.has(`${logical}.${name}`) || (targets.length > 0 && targets.every((t) => DSC_TARGETS.has(t)));
}

// ownerid is polymorphic also where the definition calls it a plain lookup.
function lookupColumns(name, base, targets, { polymorphic, logical, hasMoney }) {
  const attribute = `_${name}_value`;
  const columns = [column(name, 'uniqueidentifier', { kind: 'attribute', attribute })];
  if (NO_NAME_COLUMNS.has(name) || PLAIN.has(`${logical}.${name}`)) return columns;
  columns.push(namesOf(base, 'lookupName', attribute));
  if (targets.some((target) => YOMI_TARGETS.has(target)))
    columns.push(
      column(`${base}yominame`, 'nvarchar', { kind: 'lookupYomiName', attribute }, { length: LOOKUP_NAME_LENGTH }),
    );
  if (polymorphic) columns.push(column(`${base}type`, 'int', { kind: 'lookupType', attribute }));
  if (hasDsc(logical, name, targets, hasMoney)) columns.push(constant(`${base}dsc`, 'int', 0));
  return columns;
}

// The columns that name a table hold its type code; that of a lookup has no name beside it (recorded for these four).
const LOOKUP_TYPE_CODES = {
  regardingobjecttypecode: '_regardingobjectid_value',
  objectidtypecode: '_objectid_value',
};
const TABLE_CODES = new Set(['activitytypecode', 'objecttypecode']);
function tableNameColumns(name) {
  if (LOOKUP_TYPE_CODES[name]) return [column(name, 'int', { kind: 'lookupType', attribute: LOOKUP_TYPE_CODES[name] })];
  if (!TABLE_CODES.has(name)) return null;
  return [column(name, 'int', { kind: 'tableCode', attribute: name }), named(name, name)];
}

// The column of a text, an image, a number, a date or an ID; [] for a type the endpoint does not have.
function valueColumns(raw, name, def, plain) {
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

// SQL columns for one Dataverse column; [] when the endpoint does not expose it (file, image, multi-select, partylist, virtual, ...).
// A column that no read returns is left out; the label of a few yes/no columns stays.
// written: the column's name as it is defined, which a few standard columns spell with capitals.
function columnsOf(written, field, logical, { related, hasMoney }) {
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
    return HIDDEN_LABELS.has(name)
      ? [constant(`${base}name`, 'nvarchar', HIDDEN_LABEL, { length: CHOICE_NAME_LENGTH })]
      : [];
  }
  if (isLeftOut(logical, name, raw)) return [];
  const tableNames = raw === 'entityname' ? tableNameColumns(name) : null;
  if (tableNames) return tableNames;
  if (LOOKUP_TYPES.has(raw)) {
    const own = TARGETS[`${logical}.${name}`] ?? TARGETS[name] ?? [];
    const targets = [...(def?.targets ?? []), ...(related ?? []), ...own];
    const polymorphic = POLYMORPHIC.has(raw) || name === 'ownerid';
    return lookupColumns(name, base, targets, { polymorphic, logical, hasMoney });
  }
  const choice = CHOICE_TYPES.has(raw) || (Array.isArray(def?.options) && (raw === 'int' || raw === 'integer'));
  if (choice) return [column(name, 'int', plain), named(base, name)];
  const columns = valueColumns(raw, name, def, plain);
  const key = `${logical}.${name}`;
  if (SCALAR[raw]?.[0] === 'bit' && !PLAIN.has(key)) columns.push(named(base, written));
  if (DSC_COLUMNS.has(key)) columns.push(constant(`${name}dsc`, 'int', 0));
  return columns;
}

// The columns in the endpoint's order: by name, ordinal and in upper case, so `_` follows the letters. A name that a
// lookup or choice adds wins over a definition of the same name.
function inOrder(columns, last) {
  const byName = new Map();
  for (const item of columns)
    if (!byName.has(item.name) || item.source.kind !== 'attribute') byName.set(item.name, item);
  const keyed = [...byName.values()].map((item) => ({ item, key: item.name.toUpperCase() }));
  keyed.sort((a, b) => (a.key < b.key ? -1 : 1));
  const source = byName.has('transactioncurrencyid')
    ? { kind: 'currencyFormat', attribute: CURRENCY }
    : { kind: 'unrecorded', attribute: null };
  return [
    ...keyed.map(({ item }) => item),
    ...last.map((name) => column(name, 'nvarchar', source, { length: TEXT_LENGTH })),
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

const hasMoneyColumn = (fields) =>
  Object.values(fields ?? {}).some((def) => (def?.dataverseType ?? def?.type) === 'money');

// The columns of one table, in order.
function tableColumns(store, logical, { idColumn, relationships }, fields) {
  const key = logical.toLowerCase();
  const related = lookupTargets(store, logical, relationships);
  const hasMoney = hasMoneyColumn(standardFields(key)) || hasMoneyColumn(fields);
  const columns = [
    column(idColumn, 'uniqueidentifier', { kind: 'attribute', attribute: idColumn }, { nullable: false }),
  ];
  const add = (name, def) =>
    columns.push(...columnsOf(name, def, key, { related: related.get(name.toLowerCase()), hasMoney }));
  for (const [name, def] of Object.entries(fields)) if (name !== idColumn && !name.includes('@')) add(name, def);
  // Those the field definitions don't have (a standard table's lookup) get their columns too.
  const present = new Set(columns.map((c) => c.name));
  for (const name of related.keys()) if (!present.has(name)) add(name, null);
  return inOrder(columns, hasMoney || PREFIXED.test(key) ? LAST_COLUMNS : []);
}

/**
 * Catalog of the store's tables the SQL endpoint exposes. Tables are keyed by lowercase logical name.
 * Virtual tables (isVirtual or dataSourceId) and private mappings without a routable entity set are skipped.
 * metadataFields(logical) and metadata(logical) are optional field-definition sources, merged over the mapping's fields.
 * typeCode(logical) is the object type code of a table, for `owneridtype`; currency(id) the row of a currency.
 */
export function buildCatalog({ store, metadataFields, metadata, typeCode = () => null, currency = () => null }) {
  const tables = new Map();
  for (const [logical, mapping] of Object.entries(store.state.mappings ?? {})) {
    if (!mapping.entitySet || mapping.isVirtual || mapping.dataSourceId) continue;
    const fields = { ...store.fieldDefinitions(logical, metadataFields), ...metadata?.(logical) };
    const { entitySet, idColumn } = mapping;
    const logicalName = logical.toLowerCase();
    const columns = tableColumns(store, logical, mapping, fields);
    tables.set(logicalName, { logicalName, entitySet, idColumn, typeCode, currency, columns });
  }
  return { tables };
}

// The format of an amount in a currency: positive, negative and zero, with a zero-width space after the symbol.
function currencyFormat(currency) {
  if (!currency?.currencysymbol) return null;
  const symbol = `"${currency.currencysymbol}"\u200B`;
  const digits = Number(currency.currencyprecision ?? 2);
  const decimals = digits > 0 ? `.${'0'.repeat(digits)}` : '';
  const amount = `${symbol}###,###,###,##0${decimals}`;
  return `${amount};(${amount});${symbol}0${decimals}`;
}

const textOf = (formatted, { attribute }) => formatted[`${attribute}${FORMATTED}`] ?? null;
const targetOf = (formatted, { attribute }) => formatted[`${attribute}${LOOKUP_LOGICAL}`];
// The value of a column by the kind of its source; a plain column of the row is not among them.
const PROJECTED = {
  unrecorded: () => null,
  constant: (formatted, { value }) => value,
  lookupName: textOf,
  choiceName: textOf,
  lookupYomiName: (formatted, source) =>
    NAMED_YOMI_TARGETS.has(targetOf(formatted, source)) ? textOf(formatted, source) : null,
  lookupType: (formatted, source, { typeCode }) => {
    const target = targetOf(formatted, source);
    return target ? typeCode(target) : null;
  },
  tableCode: (formatted, { attribute }, { typeCode }) =>
    formatted[attribute] ? (typeCode(formatted[attribute]) ?? null) : null,
  currencyFormat: (formatted, { attribute }, { currency }) =>
    formatted[attribute] ? currencyFormat(currency(formatted[attribute])) : null,
};
/** Whether a column has its value from an attribute of the row. */
export const readsAttribute = ({ source }) => source.kind !== 'unrecorded' && source.kind !== 'constant';

/**
 * One store row as SQL columns, from its Web API formatted row. Lookup and choice names come from the
 * FormattedValue annotations; a polymorphic type from the lookuplogicalname annotation. A plain column the
 * formatted row omits falls back to the store row. A column of kind `unrecorded` is NULL.
 */
export function projectRow(table, storeRow, formatted) {
  const row = {};
  for (const { name, source } of table.columns) {
    const { kind, attribute } = source;
    if (PROJECTED[kind]) row[name] = PROJECTED[kind](formatted, source, table);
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
