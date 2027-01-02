// The dates that `asOf` keeps fresh and the moves on top of them (record-dates.mjs). Every value is worked out from the one
// that was written first, never from the last one, so any number of starts adds nothing up.
import { ABSENT, datesOf, entriesOf, movedCells } from './record-date-log.mjs';
import { dateMs, daysShift, inRange, isNever, kindOf, LOCAL_KIND, shiftRow, writeLike } from './record-date-values.mjs';

/** The number of the day that a date (`2026-11-30`) names, as dayNumber() counts. */
export const dayOfDate = (date) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

/**
 * The texts of one row moved by whole days. A 9999-12-31 stays: it stands for "never", not for a day. So does a value that
 * would leave the dates of the platform.
 */
export function shiftTexts(values, days, columns, calendar) {
  if (!days) return values;
  const shift = daysShift(days, calendar);
  const cells = [];
  for (const [name, text] of Object.entries(values)) {
    const ms = dateMs(text);
    const kind = columns.kindOf(name, text) ?? LOCAL_KIND;
    if (ms === null || isNever(text, kind, calendar) || !inRange(ms + days * 86_400_000)) continue;
    cells.push({ name, text, ms, kind: kindOf(text, kind) });
  }
  const moved = shiftRow(cells, shift);
  const result = { ...values };
  cells.forEach(({ name, text }, index) => {
    if (inRange(moved[index])) result[name] = writeLike(text, moved[index]);
  });
  return result;
}

// `2026-11-30@20650`: a value that was right on that day, not on the date of its pack.
function splitOrigin(cell) {
  const at = typeof cell === 'string' ? cell.indexOf('@') : -1;
  return at < 0 ? [cell, null] : [cell.slice(0, at), Number(cell.slice(at + 1))];
}
export const withOrigin = (text, day) => (splitOrigin(text)[1] === null ? `${text}@${day}` : text);

/** For each source of a table, the columns among `names` that stay when the days pass. A pack that is not loaded says nothing. */
export function fixedColumns(context, table, names) {
  const { sources, tables } = datesOf(context.store.state).asOf;
  const { fixed } = tables[table];
  return Object.fromEntries(
    Object.entries(fixed).map(([number, known]) => {
      const { pack } = sources[number];
      if (!context.knows(pack)) return [number, known.filter((name) => names.includes(name))];
      const columns = context.columnsFor(pack, table);
      return [number, names.filter((name) => !columns.byDefault(name))];
    }),
  );
}

export const sourceOf = (entry) => Number(entry.cells[0]);

/**
 * The `values` of a row as its pack wrote them, and the pack: `[values, pack]`. A date that was right on a later day, or that
 * something changed since, is a `$time`, so that it is the same when the row is prepared again.
 */
export function sourceRow(values, record, entry, sources) {
  const row = { ...values };
  record.columns.forEach((column, index) => {
    if (row[column] == null) return;
    const [text, own] = splitOrigin(entry.cells[index + 1]);
    row[column] = typeof text === 'string' && own === null ? text : { $time: row[column] };
  });
  return [row, sources[sourceOf(entry)].pack];
}

/** The values of an `asOf` entry on the day of its source, by column. `fixed` is the one of the record, or a newer one. */
export function freshValues(record, entry, { date, day }, fixed, columns, calendar) {
  const still = fixed[sourceOf(entry)];
  const groups = new Map();
  const values = {};
  record.columns.forEach((column, index) => {
    const [text, own] = splitOrigin(entry.cells[index + 1]);
    if (text === undefined) return;
    values[column] = text;
    if (typeof text !== 'string' || still.includes(column)) return;
    const from = own ?? dayOfDate(date);
    if (!groups.has(from)) groups.set(from, {});
    groups.get(from)[column] = text;
  });
  for (const [from, group] of groups) Object.assign(values, shiftTexts(group, day - from, columns, calendar));
  return values;
}

/** The values before or after a move (`side`) of one entry, as they are on `day`. */
export function valuesOn(record, entry, side, day, columns, calendar) {
  const values = Object.fromEntries(
    Object.entries(movedCells(record, entry)).map(([column, cell]) => [column, cell[side]]),
  );
  if (entry.day === null || day === null || day === entry.day) return values;
  const still = record.fixed[entry.source];
  const floating = Object.fromEntries(Object.entries(values).filter(([column]) => !still.includes(column)));
  return { ...values, ...shiftTexts(floating, day - entry.day, columns, calendar) };
}

const valueIn = (row, column) => (Object.hasOwn(row, column) ? row[column] : ABSENT);
const holds = (row, values) => Object.entries(values).every(([column, value]) => valueIn(row, column) === value);

/**
 * What the rows of a table hold when nobody changed them: `asOf` and the moves on top of it. Null for a table without `asOf`
 * rows. `below` is the ID of a move: only what lies under it counts.
 */
export function layersOf(state, table, { columns, calendar, below = null }) {
  const { asOf, moves } = datesOf(state);
  const record = asOf?.tables[table];
  if (!record) return null;
  const entries = entriesOf(record);
  const end = moves.findIndex((move) => move.id === below);
  const layers = moves
    .slice(0, end < 0 ? moves.length : end)
    .filter((move) => move.tables[table])
    .map((move) => ({ record: move.tables[table], entries: entriesOf(move.tables[table]) }));
  const dayOf = (key, sources = asOf.sources) => {
    const entry = entries.get(key);
    return entry && sources[sourceOf(entry)].day;
  };
  /** The values of a row with these sources and fixed columns, or null for a row that `asOf` does not know. */
  const expected = (key, sources = asOf.sources, fixed = record.fixed) => {
    const entry = entries.get(key);
    if (!entry) return null;
    const source = sources[sourceOf(entry)];
    const values = freshValues(record, entry, source, fixed, columns, calendar);
    for (const layer of layers) {
      const moved = layer.entries.get(key);
      if (moved && moved.day !== null)
        Object.assign(values, valuesOn(layer.record, moved, 'after', source.day, columns, calendar));
    }
    return values;
  };
  return {
    expected,
    dayOf,
    /** The day whose dates an unchanged row holds, with its source; null for a changed row and one that `asOf` does not know. */
    floating(key, row) {
      const values = expected(key);
      return values !== null && holds(row, values) ? { day: dayOf(key), source: sourceOf(entries.get(key)) } : null;
    },
  };
}
