// What the Liquid filters `currency` and `base_currency` print (recorded 2026-12-24, two runs): the text of Dataverse's
// formatted value.
import { baseCurrencyRow } from './dataverse-security.mjs';
import { fieldsWithStandard } from './dataverse-standard.mjs';
import { fieldKind } from './dataverse-values.mjs';
import { exactNumeric } from './exact-numeric.mjs';
import { organizationRecord } from './organization-context.mjs';
import { statedMoneyText } from './webapi-format.mjs';

const idOf = (value) => (value && typeof value === 'object' ? value.id : value);

/** The organization's base currency: its row, else the symbol of the settings. */
export const baseCurrency = (store) =>
  baseCurrencyRow(store, organizationRecord(store)?.organizationid) ?? {
    currencysymbol: store.state.settings.currencySymbol ?? '$',
  };

/** An amount (NetDecimal) as Dataverse's formatted value of a money column states it in `currency`. */
const amountText = (amount, definition, currency) =>
  statedMoneyText(exactNumeric(amount.toFixedString(), 'Decimal', { collapse: false }), definition, currency);

/** The text of an amount in the base currency, with the decimals of that currency. */
export const baseCurrencyText = (amount, currency) =>
  amountText(amount, { dataverseType: 'money', precisionSource: 2 }, currency);

/** A stored row whatever the visitor may read: the site reads the currency itself. */
function storedRow(store, table, id) {
  const mapping = store.resolveMapping(table);
  const rows = store.tableRows(mapping.logicalName);
  return rows[store.rowIndex(mapping, rows, id)] ?? null;
}

/** The definition of a money column, by the columns of the Solutions (`metadata`), of the standard tables and of the mapping. */
function moneyDefinition(store, metadata, table, column) {
  const fields = (logical) => fieldsWithStandard(store, logical, metadata?.entities?.[logical]?.fields);
  const definition = store.fieldDefinition(table, column, fields);
  return fieldKind(definition) === 'money' ? definition : null;
}

/** An amount in the base currency has the decimals of its column, except when the column takes those of the currency. */
const inBaseCurrency = (definition) =>
  Number(definition.precisionSource) === 2 ? definition : { ...definition, precisionSource: 0 };

/**
 * How the filter `currency` writes an amount for a column of `record` ({ row, table, id }): a function of the amount, or
 * null for a column that holds no money. The symbol is that of the base currency for the `_base` companion of a money
 * column, else that of the record's currency, none without one. The decimals are those of the column's formatted value:
 * PrecisionSource 0 has the precision of the column and 2 that of the currency. PrecisionSource 1 (the organization's) is
 * not recorded for the filter: it follows Mirage's formatted value. The query need not select the currency of the record.
 * `read(table, id)` reads a row that is not in the store (live mode).
 */
export async function recordMoneyFormat({ store, metadata, read = null }, { row, table, id }, column) {
  const name = String(column ?? '').toLowerCase();
  const definition = moneyDefinition(store, metadata, table, name);
  const companion = name.endsWith('_base') && moneyDefinition(store, metadata, table, name.slice(0, -'_base'.length));
  const base = baseCurrency(store);
  if (companion) return (amount) => amountText(amount, inBaseCurrency(definition ?? companion), base);
  if (!definition) return null;
  const find = read ?? ((logical, key) => storedRow(store, logical, key));
  const held = idOf(row.transactioncurrencyid ?? (id == null ? null : await find(table, id))?.transactioncurrencyid);
  const own = held == null ? null : await find('transactioncurrency', held);
  const isBase = own != null && own.transactioncurrencyid === base.transactioncurrencyid;
  const currency = { ...own, currencysymbol: own?.currencysymbol ?? '' };
  return (amount) => amountText(amount, isBase ? inBaseCurrency(definition) : definition, currency);
}
