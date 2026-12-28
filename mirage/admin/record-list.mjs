// Searching and sorting the rows of the record table. The runtime does both before it pages; the page uses the same
// search when it holds all rows. No imports of the runtime and no DOM.
import { comparableNumber, compareNumbers, numberText } from './exact-json.mjs';

/** Whether a value of a row, at any depth, contains `needle` (lower case). Column names and structure never match. */
export function valueContains(value, needle) {
  if (typeof value === 'string') return value.toLowerCase().includes(needle);
  if (value === null || value === undefined) return false;
  if (typeof value !== 'object') return String(value).toLowerCase().includes(needle);
  const number = numberText(value);
  if (number !== null) return number.toLowerCase().includes(needle);
  return Object.keys(value).some((key) => valueContains(value[key], needle));
}

const LOOKUP_COLUMN = /^_(.+)_value$/;
const isEmpty = (value) => value === null || value === undefined || value === '';
// What a cell is sorted by: a number by its value, a lookup by its name or ID, an option by its label, else its text.
function sortKey(value) {
  if (isEmpty(value) || numberText(value) !== null) return value;
  if (typeof value !== 'object') return String(value);
  const shown = [value.name, value.id, value.label, value.value].find((item) => !isEmpty(item));
  if (shown === undefined) return JSON.stringify(value);
  return typeof shown === 'object' ? sortKey(shown) : String(shown);
}
function cell(row, column) {
  if (Object.hasOwn(row, column)) return row[column];
  // `_owner_value` is the ID of the lookup `owner`, as the Web API names it.
  const lookup = row[LOOKUP_COLUMN.exec(column)?.[1]];
  return lookup && typeof lookup === 'object' ? lookup.id : lookup;
}
function compareKeys(a, b) {
  if (a.number !== null && b.number !== null) return compareNumbers(a.number, b.number);
  if (a.number !== null || b.number !== null) return a.number === null ? 1 : -1;
  return a.key.localeCompare(b.key);
}

/** What a row is sorted by in one column. */
export const rowSortKey = (row, column) => sortKey(cell(row, column));

/** The rows ordered by one column: numbers before texts, empty values last in both directions, equal rows as they came. */
export function sortRows(rows, column, order) {
  const direction = order === 'desc' ? -1 : 1;
  return rows
    .map((row) => {
      const key = rowSortKey(row, column);
      return { row, key, number: comparableNumber(key) };
    })
    .sort((a, b) => {
      if (isEmpty(a.key) || isEmpty(b.key)) return Number(isEmpty(a.key)) - Number(isEmpty(b.key));
      return compareKeys(a, b) * direction;
    })
    .map(({ row }) => row);
}
