import { cloneStateData } from './state-clone.mjs';
import {
  assignRecordValues,
  materializeRecord,
  pagedRecordsOf,
  recordIdOf,
  restoreRecordRow,
} from './record-tables.mjs';
import { identityOf } from './object-identity.mjs';
import { privateRecordEqual, privateRecordEqualAsync } from './record-clone.mjs';
import {
  partContainer,
  partEquals,
  isReadersContainer,
  restorePartInPlace,
  restorePartOnto,
  untracked,
  untrackedEntries,
} from './state-tracking.mjs';

const cloneSection = (value) => cloneStateData(value, { forkTables: true });
const sectionEqual = (left, right) => privateRecordEqual(left, right, { symbolFreeRight: true });
// As it was, to the order of its members: one that a call removed and added again stands at the end, which reads as
// another text and gives the mappings another version.
const sectionAsItWas = (now, saved) => privateRecordEqual(now, saved, { symbolFreeRight: true, ordered: true });

export function validateRowIndex(rows, index, insertion = false) {
  if (
    !Array.isArray(rows) ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= rows.length + Number(insertion) ||
    (!insertion && !Object.hasOwn(rows, index))
  )
    throw new RangeError('Row index must identify an own array element.');
}
export function assignRowValues(row, values) {
  if (assignRecordValues(row, values)) return;
  for (const [key, value] of Object.entries(values))
    Object.defineProperty(row, key, { value, enumerable: true, configurable: true, writable: true });
}
function replaceRow(rows, index, row) {
  validateRowIndex(rows, index);
  Object.defineProperty(rows, index, { value: row, enumerable: true, configurable: true, writable: true });
}
function tableRows(target, table) {
  const rows = Object.getOwnPropertyDescriptor(target.tables, table)?.value;
  if (!Array.isArray(rows)) throw new TypeError('Rollback table must be an own row array.');
  return rows;
}

function restoreTransactionSections(transaction, target, restoreSection) {
  const part = transaction.mappingsPart;
  for (const key of Object.keys(target))
    if (key !== 'tables' && !(part && key === 'mappings') && !Object.hasOwn(transaction.metadata, key))
      delete target[key];
  if (part) restoreMappings(transaction, part, target, restoreSection);
  for (const [key, value] of Object.entries(transaction.metadata)) {
    if (restoreSection && Object.hasOwn(target, key)) {
      if (!sectionAsItWas(target[key], value)) target[key] = restoreSection(target[key], value);
      continue;
    }
    // Another state object gets its own copy: this transaction can be undone on it again.
    const restored = target === transaction.state ? value : cloneSection(value);
    Object.defineProperty(target, key, { value: restored, enumerable: true, configurable: true, writable: true });
  }
}

// The mappings a transaction recorded lazily (RowTransaction#mappingsPart): only the mappings it reached are restored.
function restoreMappings(transaction, part, target, restoreSection) {
  const current = Object.getOwnPropertyDescriptor(target, 'mappings')?.value,
    container = current && typeof current === 'object' && !Array.isArray(current);
  let restored;
  if (target !== transaction.state && !isReadersContainer(current))
    restored = restorePartOnto(part, container ? current : null, cloneSection);
  else if (container) {
    restorePartInPlace(part, current, { fresh: cloneSection, restoreMember: restoreSection });
    return;
  } else restored = partContainer(part, cloneSection);
  Object.defineProperty(target, 'mappings', { value: restored, enumerable: true, configurable: true, writable: true });
}

// How many rows an operation of the journal adds.
const ROWS_ADDED = { insert: 1, delete: -1 };

/** Undo entries retain only replaced rows. Metadata is small and captured
 * separately; table arrays and unchanged row bodies are never cloned.
 *
 * `reuse` (a transaction-level journal): a section copy that the previous journaled commit proved
 * deep-equal to the committed section (changes() compares every section anyway) is reused instead
 * of cloned again, while the store has committed nothing since and the section object is the same.
 * Mappings are nearly all of the section bytes, so ordinary row writes stop copying them per write.
 * The copy is single-use: a failed or promoted transaction leaves nothing to reuse. Like the journal,
 * this relies on sections changing only inside store transactions.
 *
 * While the store tracks its state for the running transaction (state-tracking.mjs), `mappings`, nearly all of
 * the section bytes, is not copied at all: `mappingsPart` copies a mapping when it is first handed out.
 *
 * What a rollback takes back: the row operations of the store (DataStore#insertRow, insertRowAt, mutateRow, writeRow,
 * removeRow), every section but `tables`, and a table that was added. No table is copied, so a table that is removed
 * from `state.tables` or replaced there, and a row that is changed, added or removed without a row operation, stay
 * as that code left them. Code that may write any state therefore never runs on a journal: the store makes a whole
 * rollback point of it first (DataStore#promoteRowTransaction), before a handler, a mutation observer or a CLR step
 * runs and when an SDK call begins inside it. */
export class RowTransaction {
  constructor(store, { reuse = false, state = store.state } = {}) {
    this.store = store;
    this.state = state;
    this.undo = [];
    this.entries = [];
    const cached = reuse ? store.sectionSnapshot : null;
    if (reuse) store.sectionSnapshot = null;
    const valid = cached?.state === identityOf(state) && cached.revision === store.revision;
    const reused = {},
      fresh = {};
    const tracker = store.stateTracker;
    this.mappingsPart = tracker?.covers(state) ? tracker.part('mappings') : null;
    for (const [key, value] of Object.entries(state)) {
      if (key === 'tables' || (key === 'mappings' && this.mappingsPart)) continue;
      const hit = valid ? cached.sections.get(key) : undefined;
      if (hit && hit.value === value) reused[key] = hit.copy;
      else fresh[key] = value;
    }
    const copies = cloneStateData(fresh, { forkTables: true });
    // Keep the state's section order (rollback re-adds removed sections in this order).
    this.metadata = Object.fromEntries(
      Object.keys(state)
        .filter((key) => key !== 'tables' && !(key === 'mappings' && this.mappingsPart))
        .map((key) => [key, Object.hasOwn(reused, key) ? reused[key] : copies[key]]),
    );
    this.unchanged = new Set();
    this.changedSections = new Set();
    this.compared = false;
    this.tables = new Set(Object.keys(state.tables));
    this.lengths = new Map(untrackedEntries(state.tables).map(([table, rows]) => [table, rows?.length]));
    this.snapshots = new Map();
    this.comparison = { visited: 0, pauses: 0 };
  }
  /** The array an undo writes to. Once promoted, the backup restores the state first and may have put another array
   * in the table's place; the journal's own is good only until then. */
  #undoRows(target, table, rows) {
    if (target !== this.state) return tableRows(target, table);
    return (this.promoted && target.tables[table]) || rows;
  }
  /** One private snapshot per paged table and transaction. Its single undo entry
   * restores every later operation on that table; row facades restore separately. */
  snapshot(table, rows) {
    const paged = pagedRecordsOf(rows);
    if (!paged) return false;
    if (!this.snapshots.has(paged)) {
      const snapshot = paged.fork();
      this.snapshots.set(paged, snapshot);
      this.undo.push((target) => {
        if (target !== this.state) return pagedRecordsOf(tableRows(target, table)).restore(snapshot);
        // The snapshot returns this paged array, also when a later write put another one in the table's place.
        if (Object.hasOwn(target.tables, table) && target.tables[table] !== rows) target.tables[table] = rows;
        pagedRecordsOf(rows).restore(snapshot);
      });
    }
    return true;
  }
  set(table, rows, index, row) {
    validateRowIndex(rows, index);
    const previous = rows.at(index);
    if (!this.snapshot(table, rows))
      this.undo.push((target) =>
        replaceRow(
          this.#undoRows(target, table, rows),
          index,
          target === this.state ? previous : materializeRecord(previous),
        ),
      );
    replaceRow(rows, index, row);
    this.entries.push({ op: 'set', table, index, row });
  }
  mutate(table, rows, index, values) {
    validateRowIndex(rows, index);
    const row = rows.at(index),
      previous = materializeRecord(row);
    if (this.snapshot(table, rows)) {
      // The facade keeps its identity: its value and record version return with the table.
      const version = recordIdOf(row);
      this.undo.push((target) => {
        if (target === this.state) restoreRecordRow(rows, row, previous, version);
      });
    } else
      this.undo.push((target) => {
        // A promoted journal undoes on the restored table, where a row removed since is a new object: address the place.
        const destination =
          target === this.state && !this.promoted ? row : this.#undoRows(target, table, rows).at(index);
        for (const key of Object.keys(destination)) delete destination[key];
        assignRowValues(destination, target === this.state ? previous : materializeRecord(previous));
      });
    assignRowValues(row, values);
    this.entries.push({ op: 'set', table, index, row });
  }
  insert(table, rows, index, row) {
    validateRowIndex(rows, index, true);
    if (!this.snapshot(table, rows)) this.undo.push((target) => this.#undoRows(target, table, rows).splice(index, 1));
    rows.splice(index, 0, row);
    this.entries.push({ op: 'insert', table, index, row });
  }
  remove(table, rows, index) {
    validateRowIndex(rows, index);
    const previous = rows.at(index);
    if (!this.snapshot(table, rows))
      this.undo.push((target) =>
        this.#undoRows(target, table, rows).splice(
          index,
          0,
          target === this.state ? previous : materializeRecord(previous),
        ),
      );
    rows.splice(index, 1);
    this.entries.push({ op: 'delete', table, index });
  }
  /**
   * Tables this transaction wrote through its row operations, tables it allocated or removed, and,
   * defensively, any table whose row count changed outside the row operations.
   */
  touchedTables() {
    const tables = new Set(this.entries.map((entry) => entry.table)),
      current = untracked(this.state.tables);
    for (const [table, length] of this.lengths) if (current[table]?.length !== length) tables.add(table);
    for (const table of Object.keys(current)) if (!this.tables.has(table)) tables.add(table);
    for (const table of this.tables) if (!Object.hasOwn(current, table)) tables.add(table);
    return tables;
  }
  /** Journal entries, then changed sections. Section comparison yields to the
   * event loop after each bounded quantum of visited objects (`comparison`
   * accumulates that work); the journal consumes this as an async iterable. */
  async *changes({ quantum } = {}) {
    // New tables may have been allocated before their first row operation.
    for (const table of Object.keys(this.state.tables)) if (!this.tables.has(table)) yield { op: 'table', table };
    for (const entry of this.entries) yield entry;
    for (const key of Object.keys(this.metadata))
      if (!Object.hasOwn(this.state, key)) yield { op: 'remove-section', key };
    if (this.mappingsPart && !Object.hasOwn(this.state, 'mappings')) yield { op: 'remove-section', key: 'mappings' };
    yield* this.sectionChanges(quantum);
    this.compared = true;
  }
  /** The sections that differ from their copies, in state order; a section proven equal is remembered as unchanged. */
  async *sectionChanges(quantum) {
    for (const [key, value] of Object.entries(this.state)) {
      if (key === 'tables') continue;
      if (key === 'mappings' && this.mappingsPart) {
        if (partEquals(this.mappingsPart, value, sectionEqual)) continue;
        this.changedSections.add(key);
        yield { op: 'section', key, value: untracked(value) };
        continue;
      }
      // Section copies come from cloneStateData, which never defines symbol keys.
      const equal = await privateRecordEqualAsync(value, this.metadata[key], {
        quantum,
        stats: this.comparison,
        symbolFreeRight: true,
      });
      if (equal) this.unchanged.add(key);
      else {
        this.changedSections.add(key);
        yield { op: 'section', key, value };
      }
    }
  }
  /** changes() as a list, without a second comparison once they were read; null when a table changed outside the journal. */
  async committedChanges() {
    if (!this.compared) await Array.fromAsync(this.changes());
    const current = untracked(this.state.tables),
      named = new Set(this.entries.map((entry) => entry.table)),
      added = Object.keys(current).filter((table) => !this.tables.has(table));
    // A new table that was filled beside the journal.
    const rowsOf = (table) =>
      this.entries.reduce((sum, entry) => sum + (entry.table === table ? (ROWS_ADDED[entry.op] ?? 0) : 0), 0);
    if (added.some((table) => current[table].length !== rowsOf(table))) return null;
    if ([...this.touchedTables()].some((table) => !named.has(table) && !added.includes(table))) return null;
    const known = this.mappingsPart ? [...Object.keys(this.metadata), 'mappings'] : Object.keys(this.metadata);
    return [
      ...added.map((table) => ({ op: 'table', table })),
      ...this.entries,
      ...known.filter((key) => !Object.hasOwn(this.state, key)).map((key) => ({ op: 'remove-section', key })),
      ...[...this.changedSections].map((key) => ({ op: 'section', key, value: untracked(this.state[key]) })),
    ];
  }
  /** The value section `key` had when the transaction began, to read only; undefined when it had none. */
  sectionBefore(key) {
    return key === 'mappings' && this.mappingsPart ? partContainer(this.mappingsPart, null) : this.metadata[key];
  }
  /**
   * Whether the mappings differ from those the transaction began on: what the comparison of the commit found, or, when
   * the commit made none (a store without a journal), the mappings the transaction took compared with their copies.
   */
  mappingsChanged() {
    if (this.compared) return this.changedSections.has('mappings');
    const mappings = this.state.mappings;
    if (this.mappingsPart) return !partEquals(this.mappingsPart, mappings, sectionEqual);
    return !sectionEqual(mappings, this.metadata.mappings);
  }
  /** A finished savepoint is never rolled back again: its lazily recorded mappings stop collecting copies. */
  close() {
    this.mappingsPart?.tracked.parts.delete(this.mappingsPart);
  }
  /**
   * Whether the journal of this commit proves that it changed nothing but rows of `isData(table)` tables (and the row
   * version counter): no mapping, choice, setting or other section.
   */
  changedOnlyRows(isData) {
    if (!this.compared || this.promoted) return false;
    if (Object.keys(this.metadata).some((key) => !Object.hasOwn(this.state, key))) return false;
    return (
      [...this.changedSections].every((key) => key === 'rowVersion') &&
      [...this.touchedTables()].every((table) => isData(table))
    );
  }
  /** After a fully compared commit: the section copies proven equal to the committed sections. */
  reusableSections() {
    if (!this.compared || this.promoted) return null;
    return {
      state: identityOf(this.state),
      sections: new Map([...this.unchanged].map((key) => [key, { value: this.state[key], copy: this.metadata[key] }])),
    };
  }
  /**
   * Undo every row operation and restore the sections. `restoreSection(current, saved)` (a savepoint
   * inside a running pipeline) restores only changed sections, in place, so held references stay valid. A section
   * whose members only changed their order is a changed one.
   */
  rollback(target = this.state, restoreSection = null) {
    for (let i = this.undo.length - 1; i >= 0; i--) this.undo[i](target);
    restoreTransactionSections(this, target, restoreSection);
    for (const table of Object.keys(target.tables)) if (!this.tables.has(table)) delete target.tables[table];
    if (target === this.state) this.store.state = this.state;
    return target;
  }
}
