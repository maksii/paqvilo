// The stored rows that a move of record dates reads and writes: by position, with a new row version for each change
// (record-dates.mjs).
import { nextRowVersion } from './dataverse-changes.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { scalar } from './dataverse-values.mjs';
import { ABSENT, AUDIT_DETAILS, keyText } from './record-date-log.mjs';
import { batchRecordEdits, pagedRecordsOf, readRecordValues } from './record-tables.mjs';
import { untrackedMember } from './state-tracking.mjs';

/** The key of a stored row: its ID and, in an elastic table, its partition. Null for a row without an ID. */
export function rowKeyOf(mapping, table) {
  const column = mapping?.idColumn ?? `${table}id`,
    elastic = isElastic(mapping);
  return (row) => {
    const id = row?.[column];
    if (id === null || id === undefined || id === '') return null;
    return elastic && row.partitionid != null ? `${keyText(id)}\u0001${row.partitionid}` : keyText(id);
  };
}

// At a start the counter can still be behind the versions that the rows of the state carry.
function versionAfter(store, previous) {
  const version = nextRowVersion(store),
    known = Number(scalar(previous));
  if (!Number.isSafeInteger(known) || version > known) return version;
  store.state.rowVersion = known;
  return nextRowVersion(store);
}

/** The rows of AUDIT_DETAILS have the columns `oldValue.<column>` and `newValue.<column>`. */
function auditDetails(store) {
  const details = store.state.dataverse?.auditDetails ?? {};
  const ids = Object.keys(details);
  const flat = (detail) => {
    const row = {};
    for (const side of ['oldValue', 'newValue'])
      for (const [column, value] of Object.entries(detail?.[side] ?? {})) row[`${side}.${column}`] = value;
    return row;
  };
  return {
    length: ids.length,
    *rows() {
      for (const id of ids) yield flat(details[id]);
    },
    keyAt: (index) => keyText(ids[index]),
    write(edits) {
      for (const [index, values] of edits) {
        const detail = { ...details[ids[index]] };
        for (const [path, value] of Object.entries(values)) {
          const [side, column] = [path.slice(0, 8), path.slice(9)];
          detail[side] = { ...detail[side], [column]: value };
        }
        details[ids[index]] = detail;
      }
    },
  };
}

/** The rows of an opened table that have a key, in stored order, as `{ index, key, row }`. */
export function* keyedRows(handle) {
  let index = -1;
  for (const row of handle.rows()) {
    index++;
    const key = row && handle.keyAt(index);
    if (key) yield { index, key, row };
  }
}

/** The stored rows of a table for reading in order and for writing changed values by position. */
export function openTable(store, table) {
  if (table === AUDIT_DETAILS) return auditDetails(store);
  // Reading hands nothing out, so a transaction backs up only the tables that a move changes.
  const stored = untrackedMember(store.state.tables, table) ?? [];
  const mapping = untrackedMember(store.state.mappings, table);
  const paged = pagedRecordsOf(stored);
  const keyOf = rowKeyOf(mapping, table);
  const at = (rows, index) => (pagedRecordsOf(rows) ? pagedRecordsOf(rows).raw(index) : rows[index]);
  return {
    length: stored.length,
    rows: () => readRecordValues(stored),
    keyAt: (index) => keyOf(paged ? paged.raw(index) : stored[index]),
    /** Writes `[index, values]` pairs, each as a new row with a new row version; `note(before, after)` hears of each. */
    write(edits, note) {
      const rows = store.state.tables[table];
      batchRecordEdits(rows, () => {
        for (const [index, values] of edits) {
          const before = at(rows, index);
          const after = { ...before };
          for (const [column, value] of Object.entries(values))
            if (value === ABSENT) delete after[column];
            else after[column] = value;
          if (before.versionnumber !== null && before.versionnumber !== undefined)
            after.versionnumber = versionAfter(store, before.versionnumber);
          store.writeRow(table, rows, index, after);
          note?.(before, after);
        }
      });
    },
  };
}
