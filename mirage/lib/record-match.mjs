// Which stored rows a record step of an acceptance flow means (mirage/acceptance.mjs).
import { guidKey } from './dataverse-values.mjs';

const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const idKey = (value) => guidKey(value) ?? String(value).toLowerCase();
const tableKey = (value) => String(value).toLowerCase();
const isEmpty = (value) => value === null || value === undefined;

// A stored lookup is an object with an id, or the id alone. Its other keys (a name, an annotation) never count.
function sameLookup(stored, expected) {
  if (expected === null) return isEmpty(stored);
  const wanted = plainObject(expected) ? expected : { id: expected };
  const id = plainObject(stored) ? stored.id : stored;
  if (isEmpty(id) || plainObject(id) || idKey(id) !== idKey(wanted.id)) return false;
  if (wanted.logical_name === undefined) return true;
  return plainObject(stored) && !isEmpty(stored.logical_name)
    ? tableKey(stored.logical_name) === tableKey(wanted.logical_name)
    : false;
}

/** Whether `value` can be compared with a lookup: an id, null for an empty one, or `{ id, logical_name? }`. */
export function isLookupMatch(value) {
  const text = (item) => typeof item === 'string' && item.trim() !== '';
  if (value === null || text(value)) return true;
  return (
    plainObject(value) &&
    text(value.id) &&
    (value.logical_name === undefined || text(value.logical_name)) &&
    Object.keys(value).every((key) => key === 'id' || key === 'logical_name')
  );
}

/**
 * Whether a stored row has what a step names. `fields` compares whole values as JSON text, `contains` a part of a text,
 * `lookups` the row a lookup refers to, and `empty` lists columns that are null or absent.
 */
export function matchesRecord(record, { fields, contains, lookups, empty }) {
  return (
    Object.entries(fields ?? {}).every(([name, value]) => JSON.stringify(record[name]) === JSON.stringify(value)) &&
    Object.entries(contains ?? {}).every(
      ([name, value]) => typeof record[name] === 'string' && typeof value === 'string' && record[name].includes(value),
    ) &&
    Object.entries(lookups ?? {}).every(([name, value]) => sameLookup(record[name], value)) &&
    (empty ?? []).every((name) => isEmpty(record[name]))
  );
}
