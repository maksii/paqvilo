/**
 * What a commit writes to the journal, as the difference between two states: the durable one a transaction began on and
 * the one it leaves. A transaction that journals its own rows (row-transaction.mjs) uses only the section part.
 *
 * A lazy backup (state-tracking.mjs) shares every table and mapping the transaction never reached with the live state, so
 * only reached ones are compared.
 */
import { pagedRecordsOf } from './record-tables.mjs';
import { equalInFile as equal } from './state-members.mjs';

/** What the file keeps of a section: findings about the current sources are made again at every start. */
function durableSection(key, value) {
  return key === 'simulator' && value?.importDiagnostics?.length ? { ...value, importDiagnostics: [] } : value;
}

/** The state as the file keeps it (durableSection), sharing everything with `state`. */
export function durableState(state) {
  const simulator = durableSection('simulator', state.simulator);
  return simulator === state.simulator ? state : { ...state, simulator };
}

/**
 * The operations of one section that differs, or none. `file` (FileSections) knows what the journal holds of it; without
 * it the section is written whole.
 */
export function sectionDelta(key, before, after, file) {
  const [previous, value] = [durableSection(key, before), durableSection(key, after)];
  if (file) return file.changes(key, previous, value);
  return equal(previous, value) ? [] : [{ op: 'section', key, value }];
}

function sameKeys(before, after, idColumn) {
  for (let index = 0; index < after.length; index++)
    if (before[index] !== after[index] && before[index]?.[idColumn] !== after[index]?.[idColumn]) return false;
  return true;
}

/** The changed positions of a table whose rows kept their places. */
function editedRows(table, before, after) {
  const entries = [];
  for (let index = 0; index < after.length; index++)
    if (!equal(before[index], after[index])) entries.push({ op: 'set', table, index, row: after[index] });
  return entries;
}

/** The rows between the equal ones both tables begin and end with. */
function changedRange(before, after) {
  let start = 0,
    endBefore = before.length,
    endAfter = after.length;
  const shorter = Math.min(endBefore, endAfter);
  while (start < shorter && equal(before[start], after[start])) start++;
  while (Math.min(endBefore, endAfter) > start && equal(before[endBefore - 1], after[endAfter - 1])) {
    endBefore--;
    endAfter--;
  }
  return { start, endBefore, endAfter };
}

/** The indexes of a longest run of `positions` that rises already. */
function risingIndexes(positions) {
  const ends = [], // ends[n]: the index that ends the lowest run of n + 1 positions
    previous = [];
  for (const [index, position] of positions.entries()) {
    let low = 0,
      high = ends.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (positions[ends[middle]] < position) low = middle + 1;
      else high = middle;
    }
    previous.push(ends[low - 1]);
    ends[low] = index;
  }
  const rising = new Set();
  for (let index = ends.at(-1); index !== undefined; index = previous[index]) rising.add(index);
  return rising;
}

/** Row operations that turn `before` into `after`. A row that moved is deleted and inserted at its new place. */
function rowEntries(table, before, after, idColumn) {
  if (before.length === after.length && sameKeys(before, after, idColumn)) return editedRows(table, before, after);
  const { start, endBefore, endAfter } = changedRange(before, after),
    places = new Map(),
    entries = [],
    // The rows of both tables between the common ends, by primary key: their index before and after.
    kept = [];
  for (let index = start; index < endAfter; index++) places.set(after[index]?.[idColumn], index);
  places.delete(undefined);
  for (let index = start; index < endBefore; index++) {
    const place = places.get(before[index]?.[idColumn]);
    if (place !== undefined) kept.push([index, place]);
  }
  const rising = risingIndexes(kept.map(([, place]) => place)),
    stays = new Map(kept.filter((_, index) => rising.has(index)).map(([index, place]) => [place, index])),
    staying = new Set(stays.values());
  for (let index = endBefore - 1; index >= start; index--)
    if (!staying.has(index)) entries.push({ op: 'delete', table, index });
  for (let index = start; index < endAfter; index++) {
    const row = after[index];
    if (!stays.has(index)) entries.push({ op: 'insert', table, index, row });
    else if (!equal(before[stays.get(index)], row)) entries.push({ op: 'set', table, index, row });
  }
  return entries;
}

/** The change of one table, or null when it is equal. A rewritten table keeps its rows, not an operation per row. */
function tableDelta(table, before, after, idColumn) {
  const whole = { op: 'replace-table', table, rows: after };
  if (!Array.isArray(before)) return whole;
  if (pagedRecordsOf(before) || pagedRecordsOf(after)) return equal(before, after) ? null : whole;
  const entries = rowEntries(table, before, after, idColumn);
  if (!entries.length) return null;
  return entries.length > after.length ? whole : { op: 'rows', table, entries };
}

/** The changes from `before` to `after`, in the form journalEntries() writes. Both hold plain containers. */
export function stateDelta(before, after, { file = null } = {}) {
  return [
    ...sectionChanges(before, after, file),
    ...tableChanges(before.tables ?? {}, after.tables ?? {}, after.mappings),
  ];
}

function sectionChanges(before, after, file) {
  const changes = [];
  for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) changes.push({ op: 'remove-section', key });
  for (const key of Object.keys(after)) {
    if (key === 'tables') continue;
    // A section holding null, or one that JSON omits, differs from one that is not there.
    if (Object.hasOwn(before, key)) changes.push(...sectionDelta(key, before[key], after[key], file));
    else changes.push({ op: 'section', key, value: durableSection(key, after[key]) });
  }
  return changes;
}

function tableChanges(old, tables, mappings) {
  const changes = [];
  for (const table of Object.keys(old)) if (!Object.hasOwn(tables, table)) changes.push({ op: 'remove-table', table });
  for (const table of Object.keys(tables)) {
    if (tables[table] === old[table]) continue;
    const change = tableDelta(table, old[table], tables[table], mappings?.[table]?.idColumn ?? `${table}id`);
    if (change) changes.push(change);
  }
  return changes;
}

/** The tables a delta names when it changes nothing else but the row version counter; null otherwise. */
export function deltaTables(changes) {
  if (!changes.every((change) => change.table !== undefined || change.key === 'rowVersion')) return null;
  return new Set(changes.flatMap((change) => change.table ?? []));
}

/** The journal operations of a delta: replay, checksums and torn-tail recovery are those of every other commit. */
export function* journalEntries(changes) {
  for (const change of changes) {
    if (change.op === 'rows') yield* change.entries;
    else if (change.op !== 'replace-table') yield change;
    else if (pagedRecordsOf(change.rows)) yield { op: 'table-value', table: change.table, value: change.rows };
    else {
      yield { op: 'table', table: change.table };
      for (let index = 0; index < change.rows.length; index++)
        yield { op: 'insert', table: change.table, index, row: change.rows[index] };
    }
  }
}
