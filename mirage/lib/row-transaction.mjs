import { clonePrivateState } from './state-clone.mjs';
import {
  assignRecordValues,
  materializeRecord,
  pagedRecordsOf,
  recordIdOf,
  restoreRecordRow,
} from './record-tables.mjs';
import { privateRecordEqual, privateRecordEqualAsync } from './record-clone.mjs';
import { isReadersContainer, untracked, untrackedEntries, untrackedMember } from './state-tracking.mjs';

const cloneSection = clonePrivateState;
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
  const { lazy } = transaction;
  if (lazy) {
    restoreLazySections(transaction, target, restoreSection);
    return;
  }
  for (const key of Object.keys(target))
    if (key !== 'tables' && !Object.hasOwn(transaction.metadata, key)) delete target[key];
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

// The sections a transaction recorded lazily (RowTransaction#lazy): only what it reached is restored.
function restoreLazySections({ lazy, state }, target, restoreSection) {
  if (target === state || isReadersContainer(target)) lazy.restoreInto(target, { restoreMember: restoreSection });
  else lazy.restoreOnto(target);
}

// How many rows an operation of the journal adds.
const ROWS_ADDED = { insert: 1, delete: -1 };

/** Undo entries retain only replaced rows. The other sections are recorded
 * separately; table arrays and unchanged row bodies are never cloned.
 *
 * While the store tracks its state for the running transaction (state-tracking.mjs), no section is copied up front:
 * `lazy` copies a section, or one member of a large one, when it is first handed out. Otherwise `metadata` holds copies.
 *
 * What a rollback takes back: the row operations of the store (DataStore#insertRow, insertRowAt, mutateRow, writeRow,
 * removeRow), every section but `tables`, and a table that was added. No table is copied, so a table that is removed
 * from `state.tables` or replaced there, and a row that is changed, added or removed without a row operation, stay
 * as that code left them. Code that may write any state therefore never runs on a journal: the store makes a whole
 * rollback point of it first (DataStore#promoteRowTransaction), before a handler, a mutation observer or a CLR step
 * runs and when an SDK call begins inside it. */
export class RowTransaction {
  constructor(store, { state = store.state } = {}) {
    this.store = store;
    this.state = state;
    this.undo = [];
    this.entries = [];
    const tracker = store.stateTracker;
    this.lazy = tracker?.covers(state) ? tracker.backup({ tables: false }) : null;
    // The names of the sections, in the state's order (rollback re-adds removed sections in this order).
    this.names = Object.keys(state).filter((key) => key !== 'tables');
    this.metadata = this.lazy
      ? {}
      : clonePrivateState(Object.fromEntries(this.names.map((key) => [key, untrackedMember(state, key)])));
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
    for (const key of this.#removedSections()) yield { op: 'remove-section', key };
    yield* this.sectionChanges(quantum);
    this.compared = true;
  }
  #removedSections() {
    return this.names.filter((key) => !Object.hasOwn(this.state, key));
  }
  // What has to be compared to know whether section `key` changed: [now, before] pairs, or null when it certainly did.
  #openPairs(key, value) {
    return this.lazy ? this.lazy.openPairs(key, value) : [[value, this.metadata[key]]];
  }
  /** The sections that differ from their copies, in state order. */
  async *sectionChanges(quantum) {
    for (const [key, value] of untrackedEntries(this.state)) {
      if (key === 'tables') continue;
      const pairs = this.#openPairs(key, value);
      let equal = pairs !== null;
      // Section copies come from cloneStateData, which never defines symbol keys.
      for (const [now, before] of pairs ?? [])
        equal &&= await privateRecordEqualAsync(now, before, {
          quantum,
          stats: this.comparison,
          symbolFreeRight: true,
        });
      if (equal) continue;
      this.changedSections.add(key);
      yield { op: 'section', key, value: untracked(value) };
    }
  }
  // Finds the sections that changed when the commit was not journaled: a store without a file, or with a plain JSON one.
  #compareSections() {
    for (const [key, value] of untrackedEntries(this.state)) {
      if (key === 'tables') continue;
      const equal = this.#openPairs(key, value)?.every(([now, before]) =>
        privateRecordEqual(now, before, { symbolFreeRight: true }),
      );
      if (!equal) this.changedSections.add(key);
    }
    this.compared = true;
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
    return [
      ...added.map((table) => ({ op: 'table', table })),
      ...this.entries,
      ...this.#removedSections().map((key) => ({ op: 'remove-section', key })),
      ...[...this.changedSections].map((key) => ({
        op: 'section',
        key,
        value: untracked(untrackedMember(this.state, key)),
      })),
    ];
  }
  /** The value section `key` had when the transaction began, to read only; undefined when it had none. */
  sectionBefore(key) {
    return this.lazy ? this.lazy.before(key) : this.metadata[key];
  }
  /**
   * Whether the mappings differ from those the transaction began on: what the comparison of the commit found, or, when
   * the commit made none (a store without a journal), the mappings the transaction took compared with their copies.
   */
  mappingsChanged() {
    if (this.compared) return this.changedSections.has('mappings');
    const { mappings } = this.state;
    if (this.lazy) return !this.lazy.sameMembers('mappings', mappings);
    return !privateRecordEqual(mappings, this.metadata.mappings, { symbolFreeRight: true });
  }
  /** A finished savepoint is never rolled back again: its lazily recorded sections stop collecting copies. */
  close() {
    this.lazy?.close();
  }
  /**
   * What the journal of this commit proves that it changed, as LazyBackup#difference (state-tracking.mjs): the tables and
   * the other sections, without the row version counter. null when it proves nothing.
   */
  difference() {
    if (this.promoted || this.#removedSections().length) return null;
    if (!this.compared) this.#compareSections();
    return {
      tables: this.touchedTables(),
      sections: new Set([...this.changedSections].filter((key) => key !== 'rowVersion')),
      before: (key) => this.sectionBefore(key),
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
