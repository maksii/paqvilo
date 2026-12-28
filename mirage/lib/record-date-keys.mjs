// The alternate keys that a move of record dates could break (record-dates.mjs): two records may land on the same date, such as
// 29 and 31 January one month later. Every later write of these records would then be refused.
import {
  activeAlternateKeys,
  alternateKeyAttributes,
  alternateKeyKinds,
  alternateKeyOf,
  alternateKeyValues,
} from './alternate-key-values.mjs';
import { DataError } from './data-error.mjs';
import { ABSENT, AUDIT_DETAILS } from './record-date-log.mjs';
import { keyedRows } from './record-date-rows.mjs';
import { untrackedMember } from './state-tracking.mjs';

export const DUPLICATE_KEY = 'DuplicateKey';
const idOf = (key) => key.split('\u0001')[0];

/** A row as the draft leaves it, for the columns of a key. */
function draftedRow(table, index, row, columns) {
  const next = { ...row };
  for (const column of columns) {
    const value = table.cells.get(column)?.after[index];
    if (value === ABSENT) delete next[column];
    else if (value !== undefined) next[column] = value;
  }
  return next;
}

function assertKey(table, mapping, key, collation) {
  const columns = alternateKeyAttributes(key);
  if (!columns.some((column) => table.cells.has(column))) return;
  const keyOf = alternateKeyOf(columns, collation, alternateKeyKinds(mapping, columns));
  const seen = new Map();
  for (const { index, key: rowKey, row } of keyedRows(table.handle)) {
    const changed = table.changed.has(index),
      next = changed ? draftedRow(table, index, row, columns) : row,
      after = keyOf(next);
    if (after === null) continue;
    const before = changed ? keyOf(row) : after,
      first = seen.get(after);
    if (!first) seen.set(after, { id: idOf(rowKey), before });
    // Two records that were the same before are not the work of this step.
    else if (first.before !== before && first.id !== idOf(rowKey)) {
      const name = key.name ?? columns.join('_'),
        ids = [first.id, idOf(rowKey)];
      throw new DataError(
        `The ${table.name} records ${ids.join(' and ')} would both have ${columns.join(', ')} = ${alternateKeyValues(next, columns).join(', ')}, and the alternate key ${name} of ${table.name} allows that once. Nothing was changed.`,
        409,
        DUPLICATE_KEY,
        { table: table.name, key: name, ids },
      );
    }
  }
}

/** Refuses a draft that would give two records the same alternate key. */
export function assertAlternateKeys(store, draft) {
  const mappings = store.state.mappings ?? {};
  for (const table of draft.tables()) {
    const mapping = table.name === AUDIT_DETAILS ? null : untrackedMember(mappings, table.name);
    const keys = mapping ? activeAlternateKeys(mapping) : [];
    for (const key of keys) assertKey(table, mapping, key, store.querySettings().collation);
  }
}
