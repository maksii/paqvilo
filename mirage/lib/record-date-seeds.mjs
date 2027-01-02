// The dates of rows that a preset or a dataset stores (record-dates.mjs): `{ $time: '-1h' }` becomes a date when the row is
// stored, and with `asOf` the dates move by the days since the pack was written. The values of the pack stay in the state, so
// each start works the new ones out from them (record-date-layers.mjs).
import { DataError } from './data-error.mjs';
import { dateColumns } from './record-date-columns.mjs';
import {
  dayOfDate,
  fixedColumns,
  freshValues,
  layersOf,
  shiftTexts,
  sourceOf,
  valuesOn,
  withOrigin,
} from './record-date-layers.mjs';
import {
  ABSENT,
  chunkWriter,
  datesOf,
  entriesIn,
  entriesOf,
  keepDates,
  keyText,
  leaveSeeds,
  mapEntries,
  movedCells,
} from './record-date-log.mjs';
import { keyedRows, rowKeyOf } from './record-date-rows.mjs';
import { dateMs, dayNumber, LOCAL_KIND, writeInstant } from './record-date-values.mjs';
import { materializeRecordSource, recordSourceOf } from './record-sources.mjs';
import { batchRecordEdits, pagedRecordsOf } from './record-tables.mjs';
import { createTimeCalendar, parseWhen } from './time-calendar.mjs';

const isTimeValue = (value) => value !== null && typeof value === 'object' && Object.hasOwn(value, '$time');
const wholeSecond = (ms) => Math.floor(ms / 1000) * 1000;

function solve(value, { now, calendar, kind, place }) {
  const names = Object.keys(value);
  let reason = null;
  if (names.length > 1) reason = `$time stands alone, without ${names.filter((name) => name !== '$time').join(', ')}`;
  else if (kind === null) reason = 'the column holds no dates';
  if (!reason)
    try {
      return writeInstant(wholeSecond(parseWhen(value.$time, { now, calendar })), kind, calendar);
    } catch (error) {
      reason = error.message;
    }
  throw new DataError(`${place()}: ${reason}`, 400, 'InvalidTime');
}

/** Whether rows need a pass: a stream always does, and a paged table knows whether it ever stored a `$time`. */
function hasTimeValue(rows) {
  if (recordSourceOf(rows)) return true;
  const paged = pagedRecordsOf(rows);
  if (paged) return paged.timeValues;
  for (const row of rows) for (const name in row) if (isTimeValue(row[name])) return true;
  return false;
}

/**
 * Prepares the rows of presets and datasets at the server time `now`. `context.asOf(pack)` is the date a pack was written for;
 * without one only `$time` counts.
 */
export function createSeedTime(context, now) {
  const { store, calendar } = context;
  const today = dayNumber(now, calendar);

  // `solved` hears of the rows with a `$time`, and how to work out their dates at another time.
  function prepareTable(table, rows, { pack, asOf, mappings, identify, solved: onSolved }) {
    const columns = context.columnsFor?.(pack, table, mappings) ?? dateColumns({ store, mappings }, table);
    const mapping = store.state.mappings?.[table] ?? mappings?.[table];
    const keyOf = rowKeyOf(mapping, table);
    const names = ['modifiedon'];
    const writer = chunkWriter();
    const days = asOf ? today - dayOfDate(asOf.date) : 0;
    let index = -1,
      registered = 0;
    // A preset row without an ID gets the one it is applied with.
    const keyAt = (row, at) => {
      const id = keyOf(row) ?? identify?.(table, at);
      return id && keyText(id);
    };
    /** The row with its `$time` values solved, and their columns. */
    const solvedRow = (row) => {
      const at = index;
      const solved = Object.keys(row).filter((column) => isTimeValue(row[column]));
      if (!solved.length && !asOf) return { next: row, solved };
      const place = (column) => () => `${table}.${column} (row ${at})`;
      const datesAt = (ms) =>
        Object.fromEntries(
          solved.map((column) => {
            const kind = columns.kindOf(column, null) ?? (columns.has(column) ? null : LOCAL_KIND);
            return [column, solve(row[column], { now: ms, calendar, kind, place: place(column) })];
          }),
        );
      const next = { ...row, ...datesAt(now) };
      const key = solved.length && onSolved ? keyAt(next, at) : null;
      if (key) onSolved(key, datesAt);
      return { next, solved };
    };
    const position = (column) => {
      const at = names.indexOf(column);
      return at < 0 ? names.push(column) - 1 : at;
    };
    const project = (row) => {
      index++;
      if (!row || typeof row !== 'object') return row; // refused where it is stored
      const { next, solved } = solvedRow(row);
      if (!asOf) return next;
      // `modifiedon` is always known, also when the row has none: an update sets it.
      const line = [ABSENT];
      const moving = {};
      for (const [column, value] of Object.entries(next)) {
        if (!columns.kindOf(column, value) || dateMs(value) === null) continue;
        const own = solved.includes(column);
        line[position(column)] = own ? withOrigin(value, today) : value;
        if (!own && columns.byDefault(column)) moving[column] = value;
      }
      Object.assign(next, shiftTexts(moving, days, columns, calendar));
      const key = keyAt(next, index);
      if (asOf.apply === 'start' && key) {
        registered++;
        writer.add(key, ['0', ...Array.from(line)]);
      }
      return next;
    };
    const prepared = materializeRecordSource(rows, project);
    if (!registered) return { rows: prepared, record: null };
    const fixed = names.filter((name) => !columns.byDefault(name));
    return { rows: prepared, record: { columns: names, fixed, rows: registered, chunks: writer.finish() } };
  }

  const datedBy = (pack) => {
    const declared = context.asOf?.(pack) ?? null;
    return declared?.apply === 'never' ? null : declared;
  };
  return {
    /** A function of a row that answers the dates which `asOf` gave it, by column; null for a table without any. */
    dated(state, table) {
      const [first] = datesOf(state).moves;
      const layers = layersOf(state, table, {
        columns: dateColumns(context, table),
        calendar,
        below: first?.id ?? null,
      });
      const keyOf = rowKeyOf(state.mappings?.[table], table);
      return layers && ((row) => layers.expected(keyOf(row)));
    },
    /** The creation date of a row that has none: now, which `asOf` must not move as it moves the dates of the pack. */
    stampOf: (pack) =>
      datedBy(pack) ? { $time: 'now' } : new Date(wholeSecond(now)).toISOString().replace('.000Z', 'Z'),
    /** The body with its dates; the same object when there is nothing to do. `mappings` are definitions beside the body's. */
    prepare(body, { pack = null, mappings = {}, identify } = {}) {
      const asOf = datedBy(pack);
      const tables = {},
        records = {},
        solved = context.starting?.() ? new Map() : null;
      for (const [table, rows] of Object.entries(body?.tables ?? {})) {
        // A start never rewrites the DATA files of a project (simulation), and platform rows are no data of the pack.
        const moves =
          asOf && rows.length !== 0 && !context.isPlatformTable(table) && !store.storageAdapter?.dataOwned?.(table)
            ? asOf
            : null;
        if (!moves && !hasTimeValue(rows)) continue;
        const { rows: prepared, record } = prepareTable(table, rows, {
          pack,
          asOf: moves,
          mappings: { ...mappings, ...body.mappings },
          identify,
          solved: solved && ((key, datesAt) => solved.set(table, (solved.get(table) ?? new Map()).set(key, datesAt))),
        });
        tables[table] = prepared;
        if (record) records[table] = record;
      }
      const next = Object.keys(tables).length ? { ...body, tables: { ...body.tables, ...tables } } : body;
      const seeds = Object.keys(records).length
        ? { source: { pack, date: asOf.date, day: today }, records, context }
        : null;
      const names = Object.keys(next?.tables ?? {});
      if (names.length)
        leaveSeeds(next, (state, options) => {
          if (seeds) registerRows(state, seeds, options);
          context.stored?.(names, options, solved ?? []);
        });
      return next;
    },
  };
}

function sourceNumber(sources, wanted) {
  const at = sources.findIndex(
    (entry) => entry.pack === wanted.pack && entry.date === wanted.date && entry.day === wanted.day,
  );
  return at < 0 ? sources.push(wanted) - 1 : at;
}

/** Puts the cells of a seed record in the order of `columns`, which takes the ones it lacks. */
const aligned = (record, columns) => {
  const places = record.columns.map((column) => {
    const at = columns.indexOf(column);
    return at < 0 ? columns.push(column) - 1 : at;
  });
  return (cells) => {
    const line = [];
    cells.forEach((cell, index) => {
      if (cell !== undefined) line[places[index]] = cell;
    });
    return Array.from(line);
  };
};

/** Solves `$time` for a state without a store (mergeDataset): `asOf` needs a runtime. */
export const stateSeedTime = (state, now) =>
  createSeedTime(
    {
      store: { state, fieldDefinitions: () => ({}), computedColumns: () => null },
      calendar: createTimeCalendar({ zone: state.settings?.timeZoneOffsetMinutes ?? null }),
    },
    now,
  );

/** The known rows of a table with the new ones of a seed record, and the lines of rows that were known already. */
function joinedRecord(known, record, number, { keys, written, patched, stays }) {
  const columns = [...(known?.columns ?? [])];
  const align = aligned(record, columns);
  const held = entriesOf(known);
  const writer = chunkWriter();
  const patches = new Map();
  let rows = 0;
  for (const { key, cells } of entriesIn(record)) {
    const id = key.split('\u0001')[0];
    const mine = written?.get(id);
    const line = align(
      cells.slice(1).map((cell, index) => (!mine || mine.has(record.columns[index]) ? cell : undefined)),
    );
    if (held.has(key)) {
      if (mine) patches.set(key, line);
    } else if (!keys || keys.has(id) || (mine && !patched)) {
      rows++;
      writer.add(key, [number, ...line]);
    }
  }
  const next = {
    columns,
    fixed: {
      ...Object.fromEntries(
        Object.entries(known?.fixed ?? {}).map(([source, names]) => [
          source,
          [...names, ...columns.slice(known.columns.length).filter((name) => stays(source, name))],
        ]),
      ),
      [number]: [...new Set([...(known?.fixed[number] ?? []), ...record.fixed])],
    },
    rows: (known?.rows ?? 0) + rows,
    chunks: [...(known?.chunks ?? []), ...writer.finish()],
  };
  return { next, patches };
}

/**
 * Registers the rows that the state took from a prepared body (takeSeeds), so that later starts move them. `added(table)`
 * answers the keys of the rows that were new (null: all of them), and `written(table)` the columns that went into other rows,
 * as `Map(key -> Set)`. `patched` says that the body changed other rows too.
 */
function registerRows(state, seeds, { added = () => null, written, patched = false } = {}) {
  const section = datesOf(state);
  const sources = [...(section.asOf?.sources ?? [])];
  const tables = { ...section.asOf?.tables };
  const number = String(sourceNumber(sources, seeds.source));
  for (const [table, record] of Object.entries(seeds.records)) {
    const stays = (source, name) => !seeds.context.columnsFor(sources[source].pack, table).byDefault(name);
    const { next, patches } = joinedRecord(tables[table], record, number, {
      keys: added(table),
      written: written?.(table),
      patched,
      stays,
    });
    const left = patches.size ? patchedRecord(state, table, next, patches, { ...seeds, sources }) : next;
    if (left.rows) tables[table] = left;
  }
  keepDates(state, { ...section, asOf: { sources, tables } });
}

// A later slice wrote some columns of rows that an earlier one brought: those columns now start from its values. The row may
// still stand on the day of the last start, and the new values then go there too: the next pass moves the row as a whole.
function patchedRecord(state, table, record, patches, { source, sources, context }) {
  const modified = record.columns.indexOf('modifiedon');
  const merged = mapEntries(record, (entry) => {
    const patch = patches.get(entry.key);
    if (!patch) return entry;
    const cells = [...entry.cells];
    patch.forEach((cell, index) => {
      if (cell === undefined || (index === modified && cell === ABSENT)) return;
      cells[index + 1] = withOrigin(cell, dayOfDate(source.date));
    });
    return { ...entry, cells };
  });
  const entries = entriesOf(merged);
  const columns = dateColumns(context, table);
  const keyOf = rowKeyOf(state.mappings?.[table], table);
  const rows = state.tables[table];
  batchRecordEdits(rows, () => {
    for (let index = 0; index < rows.length; index++) {
      const row = pagedRecordsOf(rows)?.raw(index) ?? rows[index];
      const patch = patches.get(keyOf(row));
      const entry = patch && entries.get(keyOf(row));
      const at = entry && sources[sourceOf(entry)];
      if (!at || at.day === source.day) continue;
      const values = freshValues(merged, entry, at, merged.fixed, columns, context.calendar);
      const written = merged.columns.filter(
        (column, position) => patch[position] !== undefined && values[column] !== ABSENT,
      );
      rows[index] = { ...row, ...Object.fromEntries(written.map((column) => [column, values[column]])) };
    }
  });
  return merged;
}

/** The sources and fixed columns of `asOf` on the day of `now`; null when every row stands there already. */
export function freshSources(context, now) {
  const { asOf } = datesOf(context.store.state);
  if (!asOf) return null;
  const today = dayNumber(now, context.calendar);
  const sources = asOf.sources.map((source) => {
    const declared = context.asOf(source.pack);
    return declared?.apply === 'start' ? { ...source, date: declared.date, day: today } : source;
  });
  let changed = sources.some(
    (source, index) => source.date !== asOf.sources[index].date || source.day !== asOf.sources[index].day,
  );
  const tables = new Map();
  for (const [table, record] of Object.entries(asOf.tables)) {
    const fixed = fixedColumns(context, table, record.columns);
    const same = Object.entries(fixed).every(
      ([number, names]) => names.toSorted().join() === record.fixed[number].toSorted().join(),
    );
    if (!same) changed = true;
    tables.set(table, { columns: dateColumns(context, table), fixed });
  }
  return changed ? { sources, tables } : null;
}

/**
 * Drafts the rows of `asOf` on their new day and answers the section that goes with them. A row that somebody changed keeps
 * its dates from now on, and what the moves know about it is settled at the day it stands on.
 */
export function moveFreshRows({ store, calendar }, draft, { sources, tables }) {
  const section = datesOf(store.state);
  const records = {};
  let { moves } = section;
  for (const [table, { columns, fixed }] of tables) {
    const record = section.asOf.tables[table];
    const layers = layersOf(store.state, table, { columns, calendar });
    const open = draft.open(table);
    const fresh = new Set();
    const place = (index, row, values) => {
      for (const [column, value] of Object.entries(values))
        if (value !== ABSENT && value !== row[column]) draft.set(open, index, row, column, value);
    };
    for (const { index, key, row } of keyedRows(open.handle)) {
      if (layers.floating(key, row) === null) continue;
      fresh.add(key);
      place(index, row, layers.expected(key, sources, fixed));
    }
    const left = mapEntries({ ...record, fixed }, (entry) => (fresh.has(entry.key) ? entry : null));
    if (left) records[table] = left;
    if (fresh.size !== record.rows)
      moves = settled(moves, table, { fresh, layers, columns, calendar, state: store.state });
  }
  return { ...section, moves, asOf: { sources, tables: records } };
}

function settled(moves, table, { fresh, layers, columns, calendar, state }) {
  return moves.map((move) => {
    const record = move.tables[table];
    if (!record) return move;
    const beneath = layersOf(state, table, { columns, calendar, below: move.id });
    const next = mapEntries(record, (entry) => {
      if (entry.day === null || fresh.has(entry.key)) return entry;
      const day = layers.dayOf(entry.key) ?? entry.day;
      if (day === entry.day) return { ...entry, day: null };
      const after = valuesOn(record, entry, 'after', day, columns, calendar);
      const before = { ...valuesOn(record, entry, 'before', day, columns, calendar) };
      const under = beneath.expected(entry.key) ?? {};
      const moved = movedCells(record, entry);
      const cells = record.columns.flatMap((column) =>
        moved[column] ? [under[column] ?? before[column], after[column]] : [undefined, undefined],
      );
      return { ...entry, day: null, cells };
    });
    return { ...move, tables: { ...move.tables, [table]: next } };
  });
}
