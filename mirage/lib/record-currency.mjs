// The symbol that the Liquid filter `currency` prints for a money column of a record (recorded 2026-12-24, two runs).
import { baseCurrencyRow } from './dataverse-security.mjs';
import { fieldsWithStandard } from './dataverse-standard.mjs';
import { fieldKind } from './dataverse-values.mjs';
import { organizationRecord } from './organization-context.mjs';

const idOf = (value) => (value && typeof value === 'object' ? value.id : value);

/** The symbol of the organization's base currency. */
export const baseCurrencySymbol = (store) =>
  baseCurrencyRow(store, organizationRecord(store)?.organizationid)?.currencysymbol ??
  store.state.settings.currencySymbol;

/** A stored row whatever the visitor may read: the site reads the currency itself. */
function storedRow(store, table, id) {
  const mapping = store.resolveMapping(table);
  const rows = store.tableRows(mapping.logicalName);
  return rows[store.rowIndex(mapping, rows, id)] ?? null;
}

/** Whether a column holds money, by the columns of the Solutions (`metadata`), of the standard tables and of the mapping. */
function isMoney(store, metadata, table, column) {
  const fields = (logical) => fieldsWithStandard(store, logical, metadata?.entities?.[logical]?.fields);
  return fieldKind(store.fieldDefinition(table, column, fields)) === 'money';
}

/**
 * The symbol for a column of `record` ({ row, table, id }): null for a column that holds no money, the base currency for the
 * `_base` companion of a money column, else the currency of the record, '' without one. The query need not select the
 * currency of the record. `read(table, id)` reads a row that is not in the store (live mode).
 */
export async function recordCurrencySymbol({ store, metadata, read = null }, { row, table, id }, column) {
  const name = String(column ?? '').toLowerCase();
  if (name.endsWith('_base') && isMoney(store, metadata, table, name.slice(0, -'_base'.length)))
    return baseCurrencySymbol(store) ?? '$';
  if (!isMoney(store, metadata, table, name)) return null;
  const find = read ?? ((logical, key) => storedRow(store, logical, key));
  const held = idOf(row.transactioncurrencyid ?? (id == null ? null : await find(table, id))?.transactioncurrencyid);
  return held == null ? '' : ((await find('transactioncurrency', held))?.currencysymbol ?? '');
}
