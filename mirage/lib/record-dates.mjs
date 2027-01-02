// Moves of record dates (mirage/docs/time.md): plan, apply and undo, and the dates of packs that `asOf` keeps fresh.
//
// A move is a platform operation on stored values: no plug-in, flow or audit row, and no new `modifiedon`. A changed row takes
// a new row version, so ETags, change tracking, search, rollups and open pages see it. The clock is never read here: the
// caller passes the server time. Every change runs in the transaction that the caller opened.
import { DataError } from './data-error.mjs';
import { dateColumns } from './record-date-columns.mjs';
import { fixedColumns, layersOf, valuesOn } from './record-date-layers.mjs';
import {
  ABSENT,
  amongIds,
  AUDIT_DETAILS,
  chunkWriter,
  datesOf,
  entriesOf,
  joinedMove,
  keepDates,
} from './record-date-log.mjs';
import { assertAlternateKeys, DUPLICATE_KEY } from './record-date-keys.mjs';
import { createDraft, createPlanner, describeDraft } from './record-date-plan.mjs';
import { keyedRows, rowKeyOf } from './record-date-rows.mjs';
import { createSeedTime, freshSources, moveFreshRows } from './record-date-seeds.mjs';
import { isPlatformTable } from './record-date-tables.mjs';
import { timeSettings } from './simulation-settings.mjs';

const plainColumns = Object.freeze({ kindOf: () => null, byDefault: () => true });
const numberOf = ({ id }) => Number(id.slice(1));

/**
 * The moves of one store. `settings` is what timeSettings() answers, or null; `packs` are the loaded packs, whose `time`
 * declaration counts where the settings say nothing. The result is also `store.recordDates`, where presets and datasets find
 * it when they store their rows.
 */
export function createRecordDates({
  store,
  settings = null,
  calendar,
  metadataFields = null,
  diagnostic = null,
  packs = [],
}) {
  const declared = new Map();
  // While a site starts: the rows that its preset and datasets stored, as tests of a row key by table.
  let anew = null;
  // And the dates of `$time` in them, to work out at another time, by table and key.
  let relative = new Map();
  const own = settings?.exclude ?? [];
  const exclude = [...own];
  const addPacks = (list) => {
    anew ??= new Map();
    for (const pack of list) {
      const time = timeSettings(pack.time);
      declared.set(pack.id, time);
      for (const name of time?.exclude ?? []) if (!exclude.includes(name)) exclude.push(name);
    }
  };
  addPacks(packs);
  const context = {
    store,
    metadataFields,
    exclude,
    calendar,
    isPlatformTable,
    diagnostic,
    /** The date the rows of a pack were written for, and when it counts; null for none. */
    asOf: (pack) => settings?.asOf ?? declared.get(pack)?.asOf ?? null,
    /** The date columns of a table as the rows of a pack see them: its own exclusions count, not those of other packs. */
    columnsFor: (pack, table, mappings) =>
      dateColumns(
        { store, metadataFields, mappings, exclude: [...own, ...(declared.get(pack)?.exclude ?? [])] },
        table,
      ),
    /** Whether the runtime has loaded the pack: a preset of the project has none. */
    knows: (pack) => pack === null || declared.has(pack),
    starting: () => anew !== null,
    /** The state took rows of these tables from a preset or a dataset (forgetReplaced, sliceRecorder). */
    stored(names, { added, kept = {} } = {}, solved = []) {
      if (!anew) return;
      for (const [table, rows] of solved) relative.set(table, new Map([...(relative.get(table) ?? []), ...rows]));
      for (const name of names) {
        if (kept[name] === true) continue;
        const stayed = kept[name] && amongIds(kept[name]);
        const test = added ? amongIds(added(name)) : (key) => !stayed?.(key);
        anew.set(name, [...(anew.get(name) ?? []), test]);
      }
    },
  };
  const moves = () => datesOf(store.state).moves;

  async function draftOf(list, now, within = null) {
    const planner = createPlanner({ ...context, now }, { within });
    for (const move of list) await planner.plan(move);
    planner.assertEnds();
    assertAlternateKeys(store, planner.draft);
    return planner.draft;
  }

  /** Writes a draft: rows with new row versions, and a note for everything that keeps something about these rows. */
  function write(draft) {
    for (const table of draft.tables()) {
      const columns = [...table.cells].map(([name]) => name);
      const listeners = [...(store.restampListeners ?? [])]
        .map((listener) => (table.name === AUDIT_DETAILS ? null : listener(table.name, columns)))
        .filter(Boolean);
      const edits = function* () {
        for (const index of [...table.changed].sort((a, b) => a - b)) {
          const values = {};
          for (const [column, { before, after }] of table.cells)
            if (after[index] !== undefined && after[index] !== before[index]) values[column] = after[index];
          if (Object.keys(values).length) yield [index, values];
        }
      };
      table.handle.write(
        edits(),
        listeners.length
          ? (before, after) => {
              for (const listener of listeners) listener(before, after);
            }
          : undefined,
      );
    }
  }

  const valuesBefore = (table, index) => {
    const values = {};
    for (const [column, { before }] of table.cells) if (before[index] !== undefined) values[column] = before[index];
    return values;
  };

  /** What undo needs, one record for each table. */
  function logOf(draft) {
    return Object.fromEntries(
      draft.tables().map((table) => {
        const columns = [...table.cells.keys()];
        const cells = [...table.cells.values()];
        const layers = table.columns && layersOf(store.state, table.name, { columns: table.columns, calendar });
        const writer = chunkWriter();
        const { over, note } = overlapped(table.name);
        let index = -1,
          rows = 0,
          values = 0;
        for (const row of table.handle.rows()) {
          index++;
          if (!table.changed.has(index)) continue;
          const key = table.handle.keyAt(index);
          const at = layers?.floating(key, row) ?? null;
          rows++;
          note(key, at?.day ?? null, valuesBefore(table, index));
          const line = cells.flatMap(({ before, after }) => {
            if (before[index] !== undefined) values++;
            return [before[index], after[index]];
          });
          writer.add(key, line, at);
        }
        const fixed = layers ? fixedColumns(context, table.name, columns) : {};
        return [table.name, { columns, fixed, over: [...over], rows, values, chunks: writer.finish() }];
      }),
    );
  }

  function assertOpenTransaction() {
    if (!store.inTransaction()) throw new Error('Record dates change inside a transaction of the store.');
  }

  const columnsOf = (table) =>
    table === AUDIT_DETAILS ? plainColumns : dateColumns({ store, metadataFields, exclude }, table);
  const overlappedBy = (id, active) =>
    active
      .filter((move) => Object.values(move.tables).some((record) => record.over.includes(id)))
      .map((move) => move.id);

  /** The active moves whose values a draft changes again, so that they can only be undone after it. */
  function overlapped(name) {
    const columns = columnsOf(name);
    const layers = moves()
      .filter((move) => move.tables[name])
      .map((move) => ({ id: move.id, record: move.tables[name], entries: entriesOf(move.tables[name]) }));
    const over = new Set();
    /** Hears of each changed row: its key, the day it floats on and the values before the change. */
    const note = (key, day, before) => {
      for (const { id, record, entries } of layers) {
        const entry = over.has(id) ? null : entries.get(key);
        if (!entry) continue;
        const after = valuesOn(record, entry, 'after', day, columns, calendar);
        if (Object.entries(before).some(([column, value]) => Object.hasOwn(after, column) && after[column] === value))
          over.add(id);
      }
    };
    return { over, note };
  }

  /** What the rows of a table hold before and after a move, on the day they stand on. */
  function sidesOf(move, table) {
    const record = move.tables[table];
    const columns = columnsOf(table);
    const layers = table === AUDIT_DETAILS ? null : layersOf(store.state, table, { columns, calendar, below: move.id });
    return (key, entry) => {
      const day = entry.day === null ? null : (layers?.dayOf(key) ?? null);
      const [after, before] = ['after', 'before'].map((side) => valuesOn(record, entry, side, day, columns, calendar));
      // On a later day the value underneath is what `asOf` and the moves below say, to the hour.
      return { after, before, beneath: entry.day !== null && day !== entry.day ? layers?.expected(key) : null };
    };
  }

  function undoTable(draft, move, table, gone) {
    const entries = entriesOf(move.tables[table]);
    const sides = sidesOf(move, table);
    const open = draft.open(table);
    let kept = 0,
      found = 0;
    for (const { index, key, row } of keyedRows(open.handle)) {
      const entry = entries.get(key);
      if (!entry) continue;
      found++;
      const { after, before, beneath } = sides(key, entry);
      for (const [column, value] of Object.entries(after)) {
        if (draft.value(open, index, row, column) !== value) kept++;
        else draft.set(open, index, row, column, beneath?.[column] ?? before[column]);
      }
    }
    gone.count += entries.size - found;
    return kept;
  }

  /**
   * For the rows of a table that were stored again, by key: `solved`, what `$time` was at `now`, and `after`, the dates that
   * `move` gave and that still count: those of `$time`, and those whose value is what it was before the move.
   */
  function heldRows(open, move, { now, stored }) {
    const record = move?.tables[open.name],
      entries = entriesOf(record),
      sides = record && sidesOf(move, open.name),
      relative = stored.relative.get(open.name);
    const rows = new Map();
    for (const { index, key, row } of record || relative ? keyedRows(open.handle) : []) {
      if (!stored.has(open.name, key)) continue;
      const entry = entries.get(key);
      const solved = relative?.get(key)?.(now) ?? {};
      const { before, after } = entry ? sides(key, entry) : { after: {} };
      const counts = ([column]) => Object.hasOwn(solved, column) || valueOf(row, column) === before[column];
      rows.set(key, { index, row, solved, after: Object.fromEntries(Object.entries(after).filter(counts)) });
    }
    return rows;
  }

  /**
   * The dates of rows that were stored again. Those that still count stay (heldRows). Every other one is planned at `now`,
   * among all of these rows as they were at that time.
   */
  async function redraft(list, move, { now, stored }) {
    const planned = createDraft(context);
    const held = new Map();
    const setAll = (draft, table, side) => {
      for (const { index, row, [side]: dates } of held.get(table).values())
        for (const [column, value] of Object.entries(dates))
          if (value !== valueOf(row, column)) draft.set(draft.open(table), index, row, column, value);
    };
    for (const table of Object.keys(store.state.tables).filter((name) => stored.has(name, null))) {
      held.set(table, heldRows(planned.open(table), move, { now, stored }));
      setAll(planned, table, 'solved');
    }
    const planner = createPlanner({ ...context, now }, { draft: planned, within: stored.has });
    for (const step of list) await planner.plan(step);

    const draft = createDraft(context);
    for (const table of planned.tables()) takePlanned(draft, table, held.get(table.name));
    for (const table of held.keys()) setAll(draft, table, 'after');
    return draft;
  }

  function chosenMoves({ id, all, ids }) {
    const active = moves();
    const chosen = ids ? active.filter((move) => ids.includes(move.id)) : active;
    if (!chosen.length) throw new DataError('There is no move of record dates to undo.', 409, 'NothingToUndo');
    if (all || ids) {
      for (const move of chosen) {
        const kept = overlappedBy(move.id, active).filter((later) => !chosen.some((entry) => entry.id === later));
        if (kept.length) throw overlappedError(move.id, kept);
      }
      return chosen.toReversed();
    }
    const move = id === undefined ? active.at(-1) : active.find((entry) => entry.id === id);
    if (!move)
      throw new DataError(
        `There is no active move ${id}. Active: ${active.map((entry) => entry.id).join(', ')}.`,
        404,
        'MoveNotFound',
      );
    const later = overlappedBy(move.id, active);
    if (later.length) throw overlappedError(move.id, later);
    return [move];
  }

  let earlier = null; // the move of the situation as this start found it
  const settingMove = () => moves().find((move) => move.source === 'setting') ?? null;

  const api = {
    /** What the moves would change. Reads only. */
    plan: async (list, { now }) => describeDraft(await draftOf(list, now)),

    /** Once the state is loaded and before a preset replaces rows of it. */
    remember() {
      anew = new Map();
      earlier = settingMove();
    },

    /** Ends what remember() and addPacks() began: the rows stored since and the move they had, or null for no row at all. */
    storedAnew() {
      const [tables, move, own] = [anew, earlier, relative];
      anew = earlier = null;
      relative = new Map();
      if (!tables?.size) return null;
      return {
        move,
        relative: own,
        // Without a key: whether any row of the table was.
        has: (table, key) => Boolean(tables.get(table)?.some((test) => key === null || test(key))),
      };
    },

    /**
     * Moves only the rows of `stored` (storedAnew) with the situation of the settings, as part of its one move (redraft).
     * `now`: the time the state started with the situation.
     */
    async applyAgain(list, { now, label, stored }) {
      assertOpenTransaction();
      const active = settingMove(),
        known = stored.move ?? active;
      const draft = await redraft(list, known, { now, stored });
      assertAlternateKeys(store, draft);
      const described = describeDraft(draft);
      if (!described.rows) return described;
      const section = datesOf(store.state);
      const tables = { ...active?.tables };
      for (const [table, record] of Object.entries(logOf(draft))) tables[table] = joinedMove(tables[table], record);
      write(draft);
      const { id, at } = known ?? { id: `m${section.next}`, at: new Date(now).toISOString() };
      const move = { id, label, source: 'setting', at, tables };
      keepDates(store.state, {
        ...section,
        next: Math.max(section.next, numberOf(move) + 1),
        moves: [...section.moves.filter((entry) => entry !== active), move].sort((a, b) => numberOf(a) - numberOf(b)),
      });
      return { id, ...described };
    },

    /** Applies moves as one step of the undo stack. A step that changes nothing leaves no entry. */
    async apply(list, { now, label = null, source = 'request', within = null }) {
      assertOpenTransaction();
      const draft = await draftOf(list, now, within);
      const described = describeDraft(draft);
      const at = new Date(now).toISOString();
      if (!described.rows) return { id: null, label, source, at, ...described };
      const section = datesOf(store.state);
      const id = `m${section.next}`;
      const move = { id, label, source, at, tables: logOf(draft) };
      write(draft);
      keepDates(store.state, { ...section, next: section.next + 1, moves: [...section.moves, move] });
      return { id, label, source, at, ...described };
    },

    /**
     * Takes back one move (`id`, else the last one), those of `ids` or all of them, newest first. A value that somebody changed since keeps the change (`kept`), a deleted row stays deleted (`gone`).
     */
    async undo({ id, all = false, ids = null, dryRun = false } = {}) {
      if (!dryRun) assertOpenTransaction();
      const chosen = chosenMoves({ id, all, ids });
      const draft = createDraft(context);
      const gone = { count: 0 };
      let kept = 0;
      const undone = new Set();
      for (const move of chosen) {
        undone.add(move.id);
        for (const table of Object.keys(move.tables)) kept += undoTable(draft, move, table, gone);
      }
      assertAlternateKeys(store, draft);
      const described = describeDraft(draft);
      if (!dryRun) {
        write(draft);
        const section = datesOf(store.state);
        keepDates(store.state, { ...section, moves: section.moves.filter((move) => !undone.has(move.id)) });
      }
      return { ids: [...undone], kept, gone: gone.count, ...described };
    },

    /**
     * The IDs of the move of the situation that the state started with, and of the later ones, which may stand on it. `stored`
     * (storedAnew) knows it when a preset has just replaced all of its rows.
     */
    sinceSituation(stored) {
      const first = stored?.move ?? settingMove();
      return first
        ? moves()
            .filter((move) => numberOf(move) >= numberOf(first))
            .map((move) => move.id)
        : [];
    },

    /** Whether a row is one that the moves `ids` hold. */
    rowsOf(ids) {
      const held = new Map();
      for (const move of moves().filter((entry) => ids.includes(entry.id)))
        for (const [table, record] of Object.entries(move.tables))
          held.set(table, [...(held.get(table) ?? []), entriesOf(record)]);
      return (table, key) => Boolean(held.get(table)?.some((entries) => entries.has(key)));
    },

    /** The active moves, newest first. */
    list() {
      const active = moves();
      return active
        .map((move) => ({
          id: move.id,
          label: move.label,
          source: move.source,
          at: move.at,
          tables: Object.keys(move.tables),
          rows: sum(move, 'rows'),
          values: sum(move, 'values'),
          overlappedBy: overlappedBy(move.id, active),
        }))
        .reverse();
    },

    /** Moves the rows of `asOf` to the day of `now`: once at each start. Answers what it changed, or null for nothing. */
    async start({ now }) {
      const sources = freshSources(context, now);
      if (!sources) return null;
      const run = () => {
        const draft = createDraft(context);
        const section = moveFreshRows(context, draft, sources);
        assertAlternateKeys(store, draft);
        const described = describeDraft(draft);
        write(draft);
        keepDates(store.state, section);
        return described;
      };
      return api.orReport(() =>
        store.inTransaction() ? run() : store.transact(run, { tracked: true, cloneResult: false }),
      );
    },

    /** Tells of a row with a new version whether only the days that `asOf` counts, and moves on top of them, changed it. */
    onlyMoved() {
      const tables = new Map();
      return (table, row) => {
        if (!tables.has(table))
          tables.set(table, layersOf(store.state, table, { columns: dateColumns(context, table), calendar }));
        const key = tables.get(table) && rowKeyOf(store.state.mappings?.[table], table)(row);
        return Boolean(key) && tables.get(table).floating(key, row) !== null;
      };
    },

    /**
     * A change that a start makes by itself. One that would give two records the same alternate key does not stop the start: the
     * dates stay as they are, and a finding says why.
     */
    async orReport(work) {
      try {
        return await work();
      } catch (error) {
        if (error.code !== DUPLICATE_KEY) throw error;
        diagnostic?.({ code: 'RECORD_DATES_NOT_MOVED', message: error.message, ...error.details });
        return null;
      }
    },

    /** The packs of another site of a shared organization, before their rows are stored; then start() moves the kept ones. */
    addPacks,

    /** The dates that packs declare for their own data, as `{ pack, date, apply }`; none counts beside the setting `asOf`. */
    packDates: () =>
      settings?.asOf ? [] : [...declared].flatMap(([pack, time]) => (time?.asOf ? [{ pack, ...time.asOf }] : [])),

    /** What recordContext() hands to presets and datasets. */
    seedTime: (now) => createSeedTime(context, now),
  };
  store.recordDates = api;
  return api;
}

const valueOf = (row, column) => (Object.hasOwn(row, column) ? row[column] : ABSENT);
/** Drafts what a plan moved, without the dates of heldRows() that it was made with or that still count. */
function takePlanned(draft, { name, cells, history, changed }, rows) {
  const open = draft.open(name);
  open.history = history;
  for (const { index, key, row } of keyedRows(open.handle)) {
    if (!changed.has(index)) continue;
    const { after = {}, solved = {} } = rows?.get(key) ?? {};
    for (const [column, cell] of cells) {
      const value = cell.after[index];
      if (value !== undefined && value !== solved[column] && !Object.hasOwn(after, column))
        draft.set(open, index, row, column, value);
    }
  }
}

const sum = (move, name) => Object.values(move.tables).reduce((total, record) => total + record[name], 0);
const overlappedError = (id, later) =>
  new DataError(
    `Move ${id} cannot be undone alone: ${later.join(', ')} moved the same dates again. Undo ${later.length > 1 ? 'them' : 'it'} first, or undo all.`,
    409,
    'MoveOverlapped',
    { id, overlappedBy: later },
  );

/**
 * The settings with the situations that packs declare: one of the settings replaces a pack's one of the same name. Null when
 * neither says anything about time.
 */
export function withPackSituations(settings, packs = []) {
  const declared = packs.map((pack) => timeSettings(pack.time)).filter(Boolean);
  if (!settings && !declared.length) return null;
  const base = settings ?? timeSettings({});
  return { ...base, situations: Object.assign({}, ...declared.map(({ situations }) => situations), base.situations) };
}
