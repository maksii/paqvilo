// The number of decimals of a money value, by the PrecisionSource of its column (MoneyAttributeMetadata), and the currency
// that decides it. One rule for every write: the store rounds the value (data.mjs), dataverse-currency.mjs the base amount.
import { organizationRecord } from './organization-context.mjs';

const idOf = (value) =>
  String((value !== null && typeof value === 'object' ? value.id : value) ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const isCount = (value) => value != null && value !== '' && Number.isInteger(Number(value)) && Number(value) >= 0;

/** The row of a currency by its id (a lookup or a bare id), or null. */
export const currencyRow = (store, id) => {
  const key = idOf(id);
  return (key && store.tableRows('transactioncurrency').find((row) => idOf(row.transactioncurrencyid) === key)) || null;
};

/** The base currency of the organization: the one it names, else the first row; null when there is none. */
export function organizationCurrency(store) {
  const held = store.tableRows('organization')[0]?.basecurrencyid;
  return idOf(held) ? currencyRow(store, held) : (store.tableRows('transactioncurrency')[0] ?? null);
}

/**
 * The decimals of a money column: PrecisionSource 2 those of `currency` (a function that finds its row), 1 the
 * pricingdecimalprecision of the organization, 0 or none those of the column. What is not known falls back to the column, then 2.
 */
export function moneyDigits(store, definition, currency) {
  const source = Number(definition.precisionSource);
  let digits = null;
  if (source === 2) digits = currency()?.currencyprecision;
  else if (source === 1) digits = organizationRecord(store)?.pricingdecimalprecision;
  if (isCount(digits)) return Number(digits);
  return isCount(definition.precision) ? Number(definition.precision) : 2;
}
