// What the moves of record dates leave in the state (`state.recordDates`): for each move the values before and after it, and
// for the rows that `asOf` keeps fresh the values their pack wrote. One string holds up to a thousand rows, so a copy of the
// state shares them and 200,000 rows add no 200,000 objects.
//
//   moves: [{ id, label, source, at, tables: { <table>: { columns, fixed, over, rows, values, chunks } } }]
//   asOf: { sources: [{ pack, date, day }], tables: { <table>: { columns, fixed, rows, chunks } } }
//
// A line of a move is its row key and, for each column, the value before and after. `20650:0*` before the key marks a row that
// `asOf` keeps moving: the values are those of that day, and the number is the one of the row's source. A line of `asOf` is its row key, the number of its source and one
// value for each column. `fixed` lists, by source, the columns that do not move with the days, and `over` names the earlier moves
// whose values the move changed again.
import { guidKey } from './dataverse-values.mjs';
import { readRecordValues } from './record-tables.mjs';
import { untrackedMember } from './state-tracking.mjs';

const CHUNK_ROWS = 1024;
const ROW = '\n';
const CELL = '\t';
/** The old and new values of audit rows, a table of its own here (record-date-rows.mjs). */
export const AUDIT_DETAILS = 'audit details';
/** A column that the row did not have. */
export const ABSENT = Symbol('absent');
const ABSENT_TEXT = '~';
const NULL_TEXT = '!';
const EMPTY_TEXT = '"';

const cellText = (value) => {
  if (value === undefined) return '';
  if (value === ABSENT) return ABSENT_TEXT;
  if (value === '') return EMPTY_TEXT;
  return value === null ? NULL_TEXT : value;
};
const cellValue = (text) => {
  if (text === '') return undefined;
  if (text === ABSENT_TEXT) return ABSENT;
  if (text === EMPTY_TEXT) return '';
  return text === NULL_TEXT ? null : text;
};
const escaped = (key) => (/[\t\n%*]/.test(key) ? encodeURIComponent(key).replaceAll('*', '%2A') : key);
const unescaped = (text) => (text.includes('%') ? decodeURIComponent(text) : text);

export const keyText = (value) => guidKey(value) ?? String(value).toLowerCase();
/** Collects lines into chunks. */
export function chunkWriter(chunks = []) {
  let lines = [];
  const flush = () => {
    if (lines.length) chunks.push(lines.join(ROW));
    lines = [];
  };
  return {
    /** `at`: the `{ day, source }` of a row that `asOf` keeps moving. */
    add(key, cells, at = null) {
      const mark = at === null || at.day === null ? '' : `${at.day}:${at.source}*`;
      lines.push([mark + escaped(key), ...cells.map(cellText)].join(CELL));
      if (lines.length === CHUNK_ROWS) flush();
    },
    finish() {
      flush();
      return chunks;
    },
  };
}

function* lines(chunks) {
  for (const chunk of chunks) yield* chunk.split(ROW);
}

const headOf = (head) => {
  const mark = head.indexOf('*');
  if (mark < 0) return { key: unescaped(head), day: null, source: null };
  const [day, source] = head.slice(0, mark).split(':').map(Number);
  return { key: unescaped(head.slice(mark + 1)), day, source };
};
/** One line as `{ key, day, source, cells }`. */
function parsed(line) {
  const [head, ...cells] = line.split(CELL);
  return { ...headOf(head), cells: cells.map(cellValue) };
}
/** Every entry of one table, in order. */
export function* entriesIn(record) {
  for (const line of lines(record?.chunks ?? [])) yield parsed(line);
}

/** The entries of one table by row key. A line is parsed when it is read. */
export function entriesOf(record) {
  const byKey = new Map();
  for (const line of lines(record?.chunks ?? [])) {
    const end = line.indexOf(CELL);
    byKey.set(headOf(end < 0 ? line : line.slice(0, end)).key, line);
  }
  return {
    size: byKey.size,
    has: (key) => byKey.has(key),
    get(key) {
      const line = byKey.get(key);
      return line === undefined ? null : parsed(line);
    },
  };
}

/** The before and after values of a move's entry, by column. */
export function movedCells(record, entry) {
  const cells = {};
  record.columns.forEach((column, index) => {
    const before = entry.cells[index * 2];
    if (before !== undefined) cells[column] = { before, after: entry.cells[index * 2 + 1] };
  });
  return cells;
}

/** The record with `change(entry)` in place of each entry; an entry becomes null to leave it out. Null when none is left. */
export function mapEntries(record, change) {
  const writer = chunkWriter();
  let rows = 0,
    same = true;
  for (const entry of entriesIn(record)) {
    const next = change(entry);
    if (next !== entry) same = false;
    if (!next) continue;
    rows++;
    writer.add(next.key, next.cells, next);
  }
  if (same) return record;
  return rows ? { ...record, rows, chunks: writer.finish() } : null;
}

/** One record of a move with the rows of another one, which has none of its rows. */
export function joinedMove(known, record) {
  if (!known) return record;
  const columns = [...new Set([...known.columns, ...record.columns])];
  const places = record.columns.map((column) => columns.indexOf(column) * 2);
  const writer = chunkWriter();
  for (const entry of entriesIn(record)) {
    const cells = new Array(columns.length * 2).fill(undefined);
    entry.cells.forEach((cell, index) => (cells[places[index >> 1] + (index % 2)] = cell));
    writer.add(entry.key, cells, entry);
  }
  return {
    columns,
    fixed: Object.fromEntries(
      [...new Set([...Object.keys(known.fixed), ...Object.keys(record.fixed)])].map((source) => [
        source,
        [...new Set([...(known.fixed[source] ?? []), ...(record.fixed[source] ?? [])])],
      ]),
    ),
    over: [...new Set([...known.over, ...record.over])],
    rows: known.rows + record.rows,
    values: known.values + record.values,
    chunks: [...known.chunks, ...writer.finish()],
  };
}

/**
 * Forgets what the state knows about rows that something replaces: all of a table, or those `drops(key)` accepts. A move that
 * has no row left is gone, and so is the section without a move and without `asOf` rows.
 */
export function forgetDates(state, table, drops = null) {
  const section = state.recordDates;
  if (!section) return;
  const without = (tables) => {
    if (!Object.hasOwn(tables, table)) return tables;
    const { [table]: record, ...rest } = tables;
    const left = drops ? mapEntries(record, (entry) => (drops(entry.key) ? null : entry)) : null;
    return left ? { ...tables, [table]: left } : rest;
  };
  const moves = section.moves
    .map((move) => ({ ...move, tables: without(move.tables) }))
    .filter((move) => Object.keys(move.tables).length);
  const asOf = section.asOf && { ...section.asOf, tables: without(section.asOf.tables) };
  keepDates(state, { ...section, moves, asOf });
}

const recordOf = (key) => key.split('\u0001')[0];

/** The rows of `asOf` no longer know the dates in these columns, `Map(row ID -> Set)`: those stand still, and the others move. */
export function stopDates(state, table, columns) {
  const { asOf, moves, next } = datesOf(state);
  const record = asOf?.tables[table];
  if (!record || !columns?.size) return;
  const stopped = mapEntries(record, (entry) => {
    const own = columns.get(recordOf(entry.key));
    if (!record.columns.some((column) => own?.has(column))) return entry;
    // The first cell is the source of the row.
    return {
      ...entry,
      cells: entry.cells.map((cell, index) => (own.has(record.columns[index - 1]) ? undefined : cell)),
    };
  });
  keepDates(state, { next, moves, asOf: { ...asOf, tables: { ...asOf.tables, [table]: stopped } } });
}
/** Rows by the IDs of their records. */
export const amongIds = (ids) => (key) => ids.has(recordOf(key));

/** The IDs of the rows of a table that are not among `rows`, which replaced them. */
function leftBeside(state, table, rows) {
  const stored = untrackedMember(state.tables, table);
  if (!stored || stored === rows) return new Set();
  const column = state.mappings?.[table]?.idColumn ?? `${table}id`;
  const idsOf = (list) => new Set(Array.from(readRecordValues(list), (row) => keyText(row?.[column])));
  return idsOf(stored).difference(idsOf(rows));
}

/**
 * Forgets the rows that a preset replaced in `state`, or left out. Answers by table the IDs of the rows that stayed beside
 * those of the preset (a host keeps rows of its solutions), or true when all of them did (`stays`).
 */
export function forgetReplaced(state, body, stays = null) {
  const kept = {};
  for (const [table, rows] of Object.entries(seeds.get(body)?.tables ?? body.tables ?? {})) {
    if (stays?.(table)) {
      kept[table] = true;
      continue;
    }
    const left = leftBeside(state, table, rows);
    if (left.size) kept[table] = left;
    const remains = amongIds(left);
    forgetDates(state, table, left.size ? (key) => !remains(key) : null);
  }
  const { moves, asOf } = datesOf(state);
  for (const table of new Set([...moves, asOf ?? { tables: {} }].flatMap((entry) => Object.keys(entry.tables))))
    if (table !== AUDIT_DETAILS && !Object.hasOwn(state.tables, table)) forgetDates(state, table);
  return kept;
}

/** Stores the section, or removes it when it says nothing. */
export function keepDates(state, { next, moves, asOf }) {
  const fresh = asOf && Object.keys(asOf.tables).length ? asOf : null;
  if (!moves.length && !fresh) delete state.recordDates;
  else state.recordDates = { next, moves, ...(fresh ? { asOf: fresh } : {}) };
}

// What registers the rows of a preset or dataset whose dates were prepared (record-date-seeds.mjs), by its body.
const seeds = new WeakMap();
export const leaveSeeds = (body, take) => seeds.set(body, { take, tables: { ...body.tables } });
/** Says that `state` took the rows of `body`. */
export const takeSeeds = (state, body, options) => seeds.get(body)?.take(state, options);

export const datesOf = (state) => state.recordDates ?? { next: 1, moves: [], asOf: null };
