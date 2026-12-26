// Works out what a move of record dates changes, without changing anything (record-dates.mjs): which rows, which columns, and
// each value before and after.
import { createHash } from 'node:crypto';
import { DataError } from './data-error.mjs';
import { dateColumns } from './record-date-columns.mjs';
import { ABSENT, AUDIT_DETAILS, keyText } from './record-date-log.mjs';
import { keyedRows, openTable } from './record-date-rows.mjs';
import { selectedKeys } from './record-date-select.mjs';
import { historyLookups, isPlatformTable } from './record-date-tables.mjs';
import { addDuration, parseDuration, parseWhen } from './time-calendar.mjs';
import {
  assertInRange,
  dateMs,
  distanceShift,
  durationShift,
  inRange,
  isNever,
  kindOf,
  LOCAL_KIND,
  shiftRow,
  writeInstant,
  writeLike,
} from './record-date-values.mjs';

const invalid = (message, details) => new DataError(message, 400, 'InvalidMove', details);
const list = (names) => names.join(', ');
const wholeSecond = (ms) => Math.floor(ms / 1000) * 1000;

/** The changed values of several tables, by position. Later steps see what earlier ones changed. */
export function createDraft({ store, metadataFields, exclude }) {
  const tables = new Map();
  const never = new Set();
  const place = (table, index, column) => `${table.name}\u0001${index}\u0001${column}`;
  const open = (name) => {
    if (!tables.has(name))
      tables.set(name, {
        name,
        handle: openTable(store, name),
        columns: name === AUDIT_DETAILS ? null : dateColumns({ store, metadataFields, exclude }, name),
        cells: new Map(),
        changed: new Set(),
        history: false,
      });
    return tables.get(name);
  };
  return {
    open,
    /** The value of a cell now: the drafted one, else the stored one. */
    value(table, index, row, column) {
      const drafted = table.cells.get(column)?.after[index];
      if (drafted !== undefined) return drafted;
      return Object.hasOwn(row, column) ? row[column] : ABSENT;
    },
    set(table, index, row, column, after) {
      if (!table.cells.has(column)) table.cells.set(column, { before: [], after: [] });
      const cell = table.cells.get(column);
      if (cell.before[index] === undefined) cell.before[index] = Object.hasOwn(row, column) ? row[column] : ABSENT;
      cell.after[index] = after;
      table.changed.add(index);
      never.delete(place(table, index, column));
    },
    tables: () => [...tables.values()].filter((table) => table.changed.size),
    /** Notes a date that stands for never, which a move leaves (isNever); one that this move wrote is none of these. */
    leave(table, index, column) {
      if (table.cells.get(column)?.after[index] === undefined) never.add(place(table, index, column));
    },
    left: () => never.size,
  };
}

const qualified = (names = []) =>
  names.map((name) => {
    const [first, second] = name.toLowerCase().split('.');
    return second === undefined ? { column: first } : { table: first, column: second };
  });
const names = (entries, table, column) =>
  entries.some((entry) => entry.column === column && (entry.table === undefined || entry.table === table));

/** Which columns of a table one move takes. */
function columnChoice(move, table) {
  const wanted = move.columns && qualified(move.columns);
  const left = qualified(move.exclude);
  const anchor = (move.newest ?? move.at ?? move.spread)?.column;
  const only = move.at && !move.at.keep;
  const cache = new Map();
  const takes = (column) => {
    if (names(left, table.name, column)) return false;
    if (column === anchor) return true;
    if (only) return false;
    return wanted ? names(wanted, table.name, column) : table.columns.byDefault(column);
  };
  return {
    anchor,
    takes(column) {
      if (!cache.has(column)) cache.set(column, takes(column));
      return cache.get(column);
    },
    leaves: (column) => names(left, table.name, column),
  };
}

function assertColumn(tables, { table: owner, column }) {
  const candidates = tables.filter((table) => owner === undefined || table.name === owner);
  for (const table of candidates)
    if (table.columns.derived(column))
      throw invalid(
        `${table.name}.${column} is calculated by the platform, so it cannot be moved. Move the dates it reads.`,
        {
          table: table.name,
          column,
        },
      );
  const known = candidates.filter((table) => table.columns.has(column));
  if (known.some((table) => table.columns.declared.includes(column))) return;
  if (known.length) throw invalid(`${known[0].name}.${column} holds no dates.`, { table: known[0].name, column });
  // A column without a definition is known by its values.
  for (const table of candidates)
    for (const row of table.handle.rows()) if (row && table.columns.kindOf(column, row[column])) return;
  throw new DataError(
    `No date column ${column} in ${list(candidates.map(({ name }) => name)) || owner}.`,
    404,
    'ColumnNotFound',
    { column },
  );
}

const PAIRS = [
  ['start', 'end'],
  ['begin', 'end'],
  ['from', 'to'],
];
/** The columns of the platform where the start never passes the end. */
const ENDS = [
  ['scheduledstart', 'scheduledend'],
  ['actualstart', 'actualend'],
];
/** The names a column's other end can have, each with whether it is the end: scheduledstart and scheduledend. */
const partnersOf = (column) =>
  PAIRS.flatMap(([start, end]) => [
    ...(column.includes(start) ? [[column.replace(start, end), true]] : []),
    ...(column.includes(end) ? [[column.replace(end, start), false]] : []),
  ]);

/** `within(table, key)`: whether a move may take that row; without it any. */
export function createPlanner(context, { draft = createDraft(context), within = null } = {}) {
  const { store, calendar, now } = context;

  // A date that stands for never is none: it stays, and nothing is counted from it.
  const dateOf = (table, index, row, column) => {
    const value = draft.value(table, index, row, column);
    const kind = table.columns.kindOf(column, value);
    if (isNever(value, kind, calendar)) return null;
    const ms = kind && dateMs(value);
    return kind && ms !== null ? { column, value, ms, kind: kindOf(value, kind) } : null;
  };
  const staysForever = (table, index, row, column) => {
    const value = draft.value(table, index, row, column);
    return isNever(value, table.columns.kindOf(column, value), calendar);
  };
  const put = (table, index, row, cell, ms) => {
    const { column, value } = cell;
    assertInRange(ms, { table: table.name, id: table.handle.keyAt(index), column, value });
    if (ms !== cell.ms) draft.set(table, index, row, column, writeLike(value, ms));
  };

  // A move of one end only must not put it on the wrong side of the other: the other end then keeps its distance.
  const crosses = ({ cell, ms }, other, isEnd) => {
    if (!other || other.kind !== cell.kind) return false;
    const [first, last] = isEnd ? [cell.ms, other.ms] : [other.ms, cell.ms];
    const [start, end] = isEnd ? [ms, other.ms] : [other.ms, ms];
    return first <= last && start > end;
  };
  const keepPairs = (table, index, row, choice, moved, shift) => {
    for (const entry of moved)
      for (const [column, isEnd] of partnersOf(entry.cell.column)) {
        if (!Object.hasOwn(row, column) || moved.some(({ cell }) => cell.column === column)) continue;
        const { cell } = entry;
        const other = dateOf(table, index, row, column);
        if (!crosses(entry, other, isEnd)) continue;
        if (choice.leaves(column) || table.columns.excluded(column))
          throw invalid(
            `Moving ${table.name}.${cell.column} of ${table.handle.keyAt(index)} would put its start after its end, and ${column} is excluded. Move both, or choose another time.`,
            { table: table.name, column: cell.column },
          );
        put(table, index, row, other, shift[other.kind](other.ms));
      }
  };

  // A date set where none was has no distance to keep, so the other end cannot follow it. Asked after the last step, which
  // can still set the other end.
  const newEnds = [];
  const assertEnds = () => {
    for (const { table, index, row, column } of newEnds)
      for (const [first, last] of ENDS) {
        if (column !== first && column !== last) continue;
        const [start, end] = [first, last].map((name) => dateOf(table, index, row, name));
        if (!start || start.kind !== end?.kind || start.ms <= end.ms) continue;
        throw invalid(
          `The move would put ${table.name}.${first} of ${table.handle.keyAt(index)} after its ${last}. Move both, or choose another time.`,
          { table: table.name, column },
        );
      }
  };

  const moveRow = (table, index, row, choice, shift) => {
    const cells = [];
    for (const column of Object.keys(row)) {
      if (!choice.takes(column)) continue;
      const cell = dateOf(table, index, row, column);
      if (cell) cells.push(cell);
      else if (staysForever(table, index, row, column)) draft.leave(table, index, column);
    }
    const times = shiftRow(cells, shift);
    cells.forEach((cell, at) => put(table, index, row, cell, times[at]));
    keepPairs(
      table,
      index,
      row,
      choice,
      cells.map((cell, at) => ({ cell, ms: times[at] })),
      shift,
    );
  };

  const when = (text) => {
    try {
      return parseWhen(text, { now, calendar });
    } catch (error) {
      throw invalid(error.message);
    }
  };
  const target = ({ ago, at }) => {
    const ms = at === undefined ? addDuration(now, { ...parseDuration(ago), sign: -1 }, calendar) : when(at);
    if (!inRange(ms)) throw invalid(`${ago ?? at} lies outside the dates the platform stores.`);
    return wholeSecond(ms);
  };

  const tableNames = (move) => {
    if (!move.tables)
      return Object.keys(store.state.tables).filter(
        (name) => !isPlatformTable(name) && openTable(store, name).length > 0,
      );
    for (const name of move.tables)
      if (!Object.hasOwn(store.state.tables, name) && !Object.hasOwn(store.state.mappings ?? {}, name))
        throw new DataError(`There is no table ${name}.`, 404, 'TableNotFound', { table: name });
    return move.tables;
  };

  // Among some rows only, one that somebody deleted since is no mistake in the move.
  const refuseMissing = (table, missing) => {
    if (missing.size && !within)
      throw new DataError(`There is no ${table} record ${list([...missing].slice(0, 5))}.`, 404, 'RecordNotFound', {
        table,
        ids: [...missing],
      });
  };

  async function selection(move) {
    const tables = tableNames(move).map(draft.open);
    const anchor = (move.newest ?? move.at ?? move.spread)?.column;
    for (const entry of [...qualified(move.columns), ...(anchor ? [{ column: anchor }] : [])])
      assertColumn(tables, entry);
    const selected = [];
    for (const table of tables) {
      const keys = await selectedKeys(context, table.name, move);
      const chosen = [];
      let index = 0;
      const missing = new Set(keys?.named);
      for (const row of table.handle.rows()) {
        const key = row && table.handle.keyAt(index);
        if (key) missing.delete(key.split('\u0001')[0]);
        if (key && (!keys || keys.has(key)) && (!within || within(table.name, key))) chosen.push(index);
        index++;
      }
      refuseMissing(table.name, missing);
      selected.push({ table, choice: columnChoice(move, table), chosen });
    }
    return selected;
  }

  /** Calls `visit(table, index, row, choice)` for the chosen rows, in stored order. */
  const each = (selected, visit) => {
    for (const { table, choice, chosen } of selected) {
      let next = 0,
        index = 0;
      for (const row of table.handle.rows()) {
        if (next === chosen.length) break;
        if (chosen[next] === index) {
          next++;
          visit(table, index, row, choice);
        }
        index++;
      }
    }
  };
  const anchors = (selected) => {
    const found = [];
    let left = false;
    each(selected, (table, index, row, { anchor }) => {
      const cell = dateOf(table, index, row, anchor);
      if (cell) found.push({ table: table.name, index, ms: cell.ms, kind: cell.kind });
      else if (staysForever(table, index, row, anchor)) {
        left = true;
        draft.leave(table, index, anchor);
      }
    });
    // Among some rows only, a move that finds nothing leaves them as they are.
    if (!found.length && !within)
      throw invalid(
        `No chosen record has a ${left ? 'date to move' : 'value'} in ${selected[0].choice.anchor}.${left ? ' A 9999-12-31 stands for "never" and stays.' : ''}`,
        { column: selected[0].choice.anchor },
      );
    return found;
  };

  // Each kind answers `(table, index, row) => shift` for the rows it moves, null for a row that stays.
  const kinds = {
    shift(text) {
      const shift = durationShift(parseDuration(text), calendar);
      return () => shift;
    },
    newest(settings, selected) {
      const newest = anchors(selected).reduce((best, entry) => (entry.ms > best.ms ? entry : best), { ms: -Infinity });
      if (!newest.kind) return () => null;
      const shift = distanceShift(newest.ms, target(settings), newest.kind, calendar);
      return () => shift;
    },
    at(settings) {
      const to = target(settings);
      return (table, index, row) => {
        const cell = dateOf(table, index, row, settings.column);
        if (cell) return distanceShift(cell.ms, to, cell.kind, calendar);
        const held = draft.value(table, index, row, settings.column);
        const never = staysForever(table, index, row, settings.column);
        if (held !== null && held !== ABSENT && held !== '' && !never)
          throw invalid(`${table.name}.${settings.column} of ${table.handle.keyAt(index)} holds no date.`, {
            table: table.name,
            column: settings.column,
          });
        // A record without a value, or with one that stands for never, gets one.
        const kind = table.columns.kindOf(settings.column, null) ?? LOCAL_KIND;
        const text = writeInstant(to, kind, calendar);
        if (never && dateMs(text) === dateMs(held)) draft.leave(table, index, settings.column);
        else {
          newEnds.push({ table, index, row, column: settings.column });
          draft.set(table, index, row, settings.column, text);
        }
        return null;
      };
    },
    spread(settings, selected) {
      const places = spreadPlaces(anchors(selected), settings);
      return (table, index, row) => {
        const to = places.get(table.name)?.[index];
        if (to === undefined) return null;
        const cell = dateOf(table, index, row, settings.column);
        return distanceShift(cell.ms, to, cell.kind, calendar);
      };
    },
  };

  function spreadPlaces(found, { last, from, to, mode = 'even', seed }) {
    const end = to === undefined ? wholeSecond(now) : target({ at: to });
    const start = from === undefined ? target({ ago: last }) : target({ at: from });
    if (start >= end) throw invalid('The window of spread ends before it starts.');
    const keyOf = new Map();
    const key = (entry) => {
      const table = draft.open(entry.table);
      if (!keyOf.has(entry)) keyOf.set(entry, table.handle.keyAt(entry.index));
      return keyOf.get(entry);
    };
    if (!found.length) return new Map();
    found.sort(
      (a, b) => a.ms - b.ms || (key(a) < key(b) ? -1 : Number(key(a) > key(b))) || (a.table < b.table ? -1 : 1),
    );
    const oldest = found[0].ms,
      span = found.at(-1).ms - oldest;
    const place = (entry, index) => {
      let part = found.length > 1 ? index / (found.length - 1) : 1;
      if (mode === 'scale') part = span ? (entry.ms - oldest) / span : 1;
      return wholeSecond(start + part * (end - start));
    };
    const times = found.map(place);
    if (seed !== undefined) shuffle(times, String(seed));
    const places = new Map();
    found.forEach((entry, index) => {
      if (!places.has(entry.table)) places.set(entry.table, []);
      places.get(entry.table)[entry.index] = times[index];
    });
    return places;
  }

  async function plan(move) {
    const kind = ['shift', 'newest', 'at', 'spread'].find((name) => move[name] !== undefined);
    const selected = await selection(move);
    const shiftOf = kinds[kind](move[kind], selected);
    const history = historyOf(move) ? createHistory(move, selected) : null;
    each(selected, (table, index, row, choice) => {
      const shift = shiftOf(table, index, row);
      if (!shift) return;
      moveRow(table, index, row, choice, shift);
      history?.follow(table.name, table.handle.keyAt(index), shift);
    });
    history?.move();
  }

  // What was written about a record keeps its place in the record's life, so it moves when the creation of the record does.
  const historyOf = ({ history, columns, at }) =>
    history !== false &&
    (at && !at.keep ? at.column === 'createdon' : !columns || names(qualified(columns), undefined, 'createdon'));

  function createHistory(move, selected) {
    const direct = new Map(selected.map(({ table, chosen }) => [table.name, new Set(chosen)]));
    const tables = Object.keys(store.state.tables)
      .filter((name) => !Array.isArray(move.history) || move.history.includes(name))
      .map((name) => ({ name, lookups: historyLookups(store, name) }))
      .filter(({ name, lookups }) => lookups.length && openTable(store, name).length > 0);
    const parents = new Map();
    const moved = new Map();
    const follow = (table, key, shift) => {
      if (tables.length) parents.set(key.split('\u0001')[0], { table, shift });
    };
    const parentOf = (row, lookups) => {
      for (const lookup of lookups) {
        const value = row[lookup] ?? row[`_${lookup}_value`];
        const parent = value == null ? undefined : parents.get(keyText(value.id ?? value));
        const target = value?.logical_name;
        if (parent && (!target || target === parent.table)) return parent;
      }
      return null;
    };
    const step = ({ name, lookups }) => {
      const table = draft.open(name);
      const choice = columnChoice({ exclude: move.exclude }, table);
      const done = moved.get(name) ?? new Set();
      moved.set(name, done);
      let index = -1,
        added = 0;
      for (const row of table.handle.rows()) {
        index++;
        if (!row || done.has(index) || direct.get(name)?.has(index)) continue;
        if (within && !within(name, table.handle.keyAt(index))) continue;
        const parent = parentOf(row, lookups);
        if (!parent) continue;
        done.add(index);
        added++;
        table.history = !direct.has(name);
        moveRow(table, index, row, choice, parent.shift);
        const key = table.handle.keyAt(index);
        if (name === 'audit') audited.set(key, parent);
        else follow(name, key, parent.shift);
      }
      return added;
    };
    const audited = new Map();
    return {
      follow,
      move() {
        // Notes of an appointment about the record follow the appointment.
        while (tables.reduce((added, table) => added + step(table), 0));
        if (audited.size) moveDetails(move, audited);
      },
    };
  }

  // An audit row tells the old and new dates of its record.
  function moveDetails(move, audited) {
    const details = draft.open(AUDIT_DETAILS);
    details.history = true;
    const changed = (table, choice, path, value, shift) => {
      const column = path.slice(9);
      const kind = choice.takes(column) ? table.columns.kindOf(column, value) : null;
      const ms = kind && dateMs(value);
      if (!kind || ms === null || isNever(value, kind, calendar)) return value;
      const to = shift[kindOf(value, kind)](ms);
      return inRange(to) && to !== ms ? writeLike(value, to) : value;
    };
    for (const { index, key, row } of keyedRows(details.handle)) {
      const parent = audited.get(key);
      if (!parent) continue;
      const table = draft.open(parent.table);
      const choice = columnChoice(
        move.columns ? { columns: move.columns, exclude: move.exclude } : { exclude: move.exclude },
        table,
      );
      for (const [path, value] of Object.entries(row)) {
        const next = changed(table, choice, path, value, parent.shift);
        if (next !== value) draft.set(details, index, row, path, next);
      }
    }
  }

  return { draft, plan, assertEnds };
}

/** Fisher and Yates with numbers that follow from the seed. */
function shuffle(values, seed) {
  let state = createHash('sha256').update(seed).digest().readUInt32LE(0);
  const random = () => {
    // mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  for (let index = values.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [values[index], values[other]] = [values[other], values[index]];
  }
}

/** What a draft changes, for a person: tables, columns, counts, and the oldest and newest date before and after. */
export function describeDraft(draft) {
  const tables = draft.tables().map((table) => ({
    table: table.name,
    rows: table.changed.size,
    ...(table.history ? { history: true } : {}),
    columns: [...table.cells]
      .map(([name, cell]) => ({ name, ...ranges(cell) }))
      .filter(({ values }) => values)
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
  }));
  return {
    tables,
    rows: tables.reduce((sum, { rows }) => sum + rows, 0),
    values: tables.reduce((sum, { columns }) => sum + columns.reduce((count, { values }) => count + values, 0), 0),
    ...(draft.left() ? { never: draft.left() } : {}),
  };
}

function ranges({ before, after }) {
  let values = 0;
  const edges = { before: {}, after: {} };
  const note = (edge, value) => {
    const ms = dateMs(value);
    if (ms === null) return;
    if (edge.low === undefined || ms < edge.low) Object.assign(edge, { low: ms, oldest: value });
    if (edge.high === undefined || ms > edge.high) Object.assign(edge, { high: ms, newest: value });
  };
  before.forEach((value, index) => {
    values++;
    note(edges.before, value);
    note(edges.after, after[index]);
  });
  const pick = (name) => ({ before: edges.before[name] ?? null, after: edges.after[name] ?? null });
  return { values, oldest: pick('oldest'), newest: pick('newest') };
}
