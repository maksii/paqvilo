// The rows of a state as layers: what was there first, and on it each dataset in the order of `provenance.datasetSlices`. A
// state records which columns each dataset supplies to which rows, and the values only for a row with more than one source.
// Every change of the datasets (a start, a refresh, one that is taken back, another order) works the rows that it concerns out
// again from that, so a kept state has the rows of a new one. What a person changed stays where no dataset changed.
//
// A receipt holds it as `added`, one JSON text for each table, because a copy of the state shares a text:
//   patches   whether the dataset writes into rows that are there
//   supplied  [[added columns or null, patched columns or null, "key\nkey…"], …]
//   sources   [[key, added row or null, patched row or null], …], a row as [values] or [values, pack of its dates]
// `provenance.datasetsOver` has the rows that were there first, as [[key, [values, pack]], …].
import { isDeepStrictEqual } from 'node:util';
import { FILE_PACK } from './dataset-file.mjs';
import { amongIds, datesOf, entriesOf, forgetDates, stopDates, takeSeeds } from './record-date-log.mjs';
import { sourceRow } from './record-date-layers.mjs';
import { rowKeyOf } from './record-date-rows.mjs';
import {
  appendStoredRecord,
  batchRecordEdits,
  pagedRecordsOf,
  readRecordValues,
  rowVersionFloor,
} from './record-tables.mjs';
import { referenceTable } from './record-values.mjs';
import { cloneStateData } from './state-clone.mjs';
import { DATASET_ERRORS, datasetError } from './dataset-error.mjs';

const own = (value, key) => (value != null && Object.hasOwn(value, key) ? value[key] : undefined);
const PARTS = ['added', 'patched'];
const byKey = (text, entryOf) => new Map(text ? JSON.parse(text).map(([key, ...rest]) => [key, entryOf(rest)]) : []);
const textOf = (rows, listOf) => JSON.stringify([...rows].map(([key, entry]) => [key, ...listOf(entry)]));

/** The columns that a row supplies; the ID stays, and a row keeps its version until something changes it. */
const columnsOf = (row, idColumn) =>
  Object.keys(row).filter((name) => name !== idColumn && name !== 'versionnumber' && row[name] !== undefined);

// Many rows have the same columns, so they share one entry `{ added, patched }`.
function claimPool() {
  const pool = new Map();
  return (added, patched) => {
    const name = JSON.stringify([added, patched]);
    if (!pool.has(name)) pool.set(name, { added, patched });
    return pool.get(name);
  };
}

function suppliedIn(text) {
  const claims = new Map();
  for (const [added, patched, keys] of text ? JSON.parse(text) : []) {
    const entry = { added, patched };
    for (const key of keys.split('\n')) claims.set(key, entry);
  }
  return claims;
}
function suppliedText(claims) {
  const groups = new Map();
  for (const [key, { added, patched }] of claims) {
    const name = JSON.stringify([added, patched]);
    if (!groups.has(name)) groups.set(name, [added, patched, []]);
    groups.get(name)[2].push(key);
  }
  return JSON.stringify([...groups.values()].map(([added, patched, keys]) => [added, patched, keys.join('\n')]));
}

const cached = (read) => {
  const tables = new Map();
  return Object.assign(
    (table) => {
      if (!tables.has(table)) tables.set(table, read(table));
      return tables.get(table);
    },
    { tables },
  );
};

/** One applied dataset: `claims(table)` are its columns by row key, and `sources(table)` its values of the shared rows. */
function layerOf(id, { packId, options, added }) {
  return {
    id,
    isFile: packId === FILE_PACK,
    patches: added.patches,
    temporary: options?.temporary === true,
    names: Object.keys(added.supplied),
    claims: cached((table) => suppliedIn(own(added.supplied, table))),
    sources: cached((table) => byKey(own(added.sources, table), ([row, patch]) => ({ added: row, patched: patch }))),
  };
}

const layersOf = (state) =>
  (state.provenance?.datasetSlices ?? []).map((id) => layerOf(id, state.provenance.datasetSliceDetails[id]));
const rowsBelow = (state) => cached((table) => byKey(own(state.provenance?.datasetsOver, table), ([row]) => row));

const BELOW = { id: null, part: 'added' };
/**
 * Who supplies each column of one row: `below` are the columns that were there first (or null), and `layers` the datasets
 * that have the row, in their order. Answers `winners` as `Map(column -> { id, part })`, or null without a row; `steps`, what
 * each part wrote; `open`, whether the next dataset fills the row of a file; and `leftOut`, the datasets whose row did not count
 * while the row was the one of the file `file`.
 */
function compose(below, layers) {
  const row = {
    winners: below && new Map(below.map((column) => [column, BELOW])),
    steps: [],
    open: false,
    leftOut: [],
  };
  const write = (from, columns, adds) => {
    const isDated = row.winners?.has('modifiedon') ?? false;
    row.winners ??= new Map();
    for (const column of columns) row.winners.set(column, from);
    row.steps.push({ from, columns, adds, isDated });
  };
  const take = (layer, part, columns) => {
    const from = { id: layer.id, part };
    if (!row.winners) {
      write(from, columns, true);
      row.file = layer.isFile ? layer : null;
      row.open = layer.isFile && layer.patches;
    } else if (part === 'patched') write(from, columns, false);
    else if (row.open && !layer.temporary) {
      const open = columns.filter((column) => !row.winners.has(column));
      write(from, open, false);
      row.open = false;
      row.file = null;
    } else if (row.file && row.file !== layer) row.leftOut.push(layer);
  };
  for (const { layer, claim } of layers) for (const part of PARTS) if (claim[part]) take(layer, part, claim[part]);
  return row;
}

const claimsOn = (layers, table, key) =>
  layers.flatMap((layer) => {
    const claim = layer.claims(table).get(key);
    return claim ? [{ layer, claim }] : [];
  });

/** The keys of the rows of dataset files that the next dataset with the same rows fills. */
export function openFileRows(state, table) {
  const layers = layersOf(state);
  const keys = new Set(layers.filter(({ isFile }) => isFile).flatMap((layer) => [...layer.claims(table).keys()]));
  const below = rowsBelow(state)(table);
  return new Set([...keys].filter((key) => !below.has(key) && compose(null, claimsOn(layers, table, key)).open));
}

/**
 * Answers `(table, key)`: whether an applied dataset supplies the row, also when a person deleted it since. The datasets
 * `without` do not count.
 */
export function suppliedRows(state, without = []) {
  const layers = layersOf(state).filter(({ id }) => !without.includes(id));
  return (table, key) => layers.some((layer) => layer.claims(table).has(key));
}

/** Whether the target was available when the dataset that now supplies a lookup applied. A row deleted by a person
 * still counts for this check, but a later dataset cannot supply the target for an earlier one. With `before`
 * check only whether a lookup moved before its target. */
export function lookupAvailability(state, { before, transferred } = {}) {
  const previous = before && layersOf({ provenance: before });
  const layers = layersOf(state);
  const below = rowsBelow(state);
  return (table, key, column, target, targetKey, has) => {
    if (below(target).has(targetKey)) return true;
    const first = layers.findIndex((layer) => layer.claims(target).has(targetKey));
    if (first < 0) return previous !== undefined || has(target, targetKey);
    if (first === 0) return true;
    const original = below(table).get(key)?.[0];
    const { winners } = compose(original ? Object.keys(original) : null, claimsOn(layers, table, key));
    const supplier = winners?.get(column)?.id;
    if (supplier == null || layers.findIndex(({ id }) => id === supplier) >= first) return true;
    if (transferred?.get(target)?.has(targetKey)) return false;
    // The former first supplier can have moved or dropped the target. Check its claims before the whole change.
    if (!previous) return false;
    const position = previous.findIndex(({ id }) => id === supplier);
    return !previous.some((layer, index) => index < position && layer.claims(target).has(targetKey));
  };
}

/** A new state checks a lookup when its dataset writes it, even when a later patch replaces it. Check those
 * writes from the recorded sources too. An additive row that never wrote the column has no such dependency. */
export function unresolvedPatchedLookups(state, { rowKey, has }) {
  const layers = layersOf(state);
  const patches = layers.slice(1).filter((layer) => layer.patches);
  const below = rowsBelow(state);
  const byId = new Map(layers.map((layer) => [layer.id, layer]));
  const dangling = [];
  const check = (table, key, layer, field, value) => {
    if (value?.id == null || Array.isArray(value)) return;
    const target = referenceTable(value);
    if (!target) return;
    const name = String(target).toLowerCase();
    const id = rowKey(value.id);
    if (below(name).has(id)) return;
    const first = layers.findIndex((entry) => entry.claims(name).has(id));
    if (first < 0 ? has(name, id) : first <= layers.indexOf(layer)) return;
    // A row deleted by a person has no lookup to check.
    if (has(table, key)) dangling.push({ table, id: key, field, target, value: value.id });
  };
  const checkOverwritten = (table, key) => {
    const original = below(table).get(key)?.[0];
    const { steps, winners } = compose(original ? Object.keys(original) : null, claimsOn(layers, table, key));
    for (const { from, columns } of steps) {
      const layer = byId.get(from.id);
      const source = layer.sources(table).get(key)[from.part][0];
      for (const field of columns) if (winners.get(field) !== from) check(table, key, layer, field, source[field]);
    }
  };
  for (const table of new Set(patches.flatMap(({ names }) => names))) {
    const keys = new Set(patches.flatMap((layer) => [...layer.sources(table).keys()]));
    for (const key of keys) checkOverwritten(table, key);
  }
  return dangling;
}

// A later patch can hide a duplicate alternate key. Restore the earlier values only where the
// later layers wrote, so the other columns, including local edits, stay as they are.
function beforePatch(state, table, earlier, later, { idColumnOf, rowKey, prepare }) {
  const idColumn = idColumnOf(state, table);
  const below = rowsBelow(state)(table);
  const byId = new Map(earlier.map((entry) => [entry.id, entry]));
  const project = (row) => {
    const key = rowKey(row[idColumn]);
    const changes = claimsOn(later, table, key);
    if (!changes.length) return row;
    const base = below.get(key);
    const columns = base ? columnsOf(base[0], idColumn) : null;
    const prior = claimsOn(earlier, table, key);
    const { winners } = compose(columns, prior);
    if (!winners) return null;
    const values = { ...row };
    const final = compose(columns, [...prior, ...changes]);
    for (const [name, from] of final.winners) {
      const was = winners.get(name);
      if (!was) delete values[name];
      else if (was.id !== from.id) {
        const [original, pack] = was.id === null ? base : byId.get(was.id).sources(table).get(key)[was.part];
        values[name] =
          pack === undefined
            ? original[name]
            : prepare({ tables: { [table]: [original] } }, pack).tables[table][0][name];
      }
    }
    return values;
  };
  return {
    *[Symbol.iterator]() {
      for (const row of readRecordValues(state.tables[table] ?? [])) {
        const values = project(row);
        if (values) yield values;
      }
    },
  };
}

/** For each patch of a shared row, the table before the patch if its earlier datasets need another check. */
export function* beforePatches(state, context, check) {
  const layers = layersOf(state);
  for (const [index, layer] of layers.entries()) {
    if (!index || !layer.patches) continue;
    const earlier = layers.slice(0, index);
    // A dataset with no rows can still introduce a key. Take the mapping just before the patch.
    const id = earlier.at(-1).id;
    for (const table of layer.names) {
      if (!check(id, table, layer.id) || !layer.sources(table).size) continue;
      yield { id, table, rows: beforePatch(state, table, earlier, layers.slice(index), context) };
    }
  }
}

/** The rows of a table have another key column now: the former one is a column of their datasets, and the new one is none. */
export function rekeyClaims(state, table, [former, next]) {
  const swap = (columns) => columns?.map((name) => (name === next ? former : name));
  const details = { ...state.provenance.datasetSliceDetails };
  for (const [id, receipt] of Object.entries(details)) {
    const text = own(receipt.added.supplied, table);
    if (!text) continue;
    const groups = JSON.parse(text).map(([added, patched, keys]) => [swap(added) ?? null, swap(patched) ?? null, keys]);
    const supplied = { ...receipt.added.supplied, [table]: JSON.stringify(groups) };
    details[id] = { ...receipt, added: { ...receipt.added, supplied } };
  }
  state.provenance = { ...state.provenance, datasetSliceDetails: details };
}

/**
 * What the project added to the rows of the dataset files among `ids`, as `Map(row key -> columns)`. The key column of the table
 * changes from `former` to `next`, and the keys are those by the new one.
 */
export function projectColumns(state, ids, table, { keys: [former, next], rowKey }) {
  const layers = layersOf(state);
  const files = new Map(
    layers.filter(({ id, isFile, patches }) => ids.includes(id) && isFile && patches).map((layer) => [layer.id, layer]),
  );
  const columns = new Map();
  if (!files.size) return columns;
  const below = rowsBelow(state)(table);
  for (const row of readRecordValues(own(state.tables, table) ?? [])) {
    const key = rowKey(own(row, former));
    const claims = claimsOn(layers, table, key);
    if (below.has(key) || !claims.length) continue;
    const { winners, steps } = compose(null, claims);
    if (!files.has(steps[0]?.from.id)) continue;
    const added = Object.entries(row).filter(
      ([name]) => !winners.has(name) && ![former, next, 'versionnumber'].includes(name),
    );
    if (added.length)
      columns.set(rowKey(own(row, next) ?? own(row, former)), cloneStateData(Object.fromEntries(added)));
  }
  return columns;
}

/** The rows of one applied dataset in a table, each with the columns and values that the dataset supplies. */
export function valuesOfDataset(state, id, table, { idColumn, rowKey }) {
  const layer = layersOf(state).find((entry) => entry.id === id);
  const values = [];
  const claims = layer.claims(table);
  const sources = layer.sources(table);
  if (!claims.size) return values;
  for (const row of readRecordValues(own(state.tables, table) ?? [])) {
    const claim = claims.get(rowKey(own(row, idColumn)));
    const source = sources.get(rowKey(own(row, idColumn)));
    if (source) values.push(...PARTS.flatMap((part) => source[part]?.slice(0, 1) ?? []));
    else if (claim) values.push(only(row, [...(claim.added ?? []), ...(claim.patched ?? [])], idColumn));
  }
  return values;
}

/** The rows that a dataset file hides of another dataset: `hides(file, layer, table, key, values)` for each. */
export function eachHiddenRow(state, hides) {
  const layers = layersOf(state);
  const below = rowsBelow(state);
  for (const table of new Set(layers.filter(({ isFile }) => isFile).flatMap(({ names }) => names)))
    for (const key of new Set(layers.flatMap((layer) => [...layer.sources(table).keys()]))) {
      if (below(table).has(key)) continue;
      const { file, leftOut } = compose(null, claimsOn(layers, table, key));
      if (file)
        for (const layer of leftOut) hides(file, layer, table, key, layer.sources(table).get(key)?.added?.[0] ?? {});
    }
}

/**
 * The order of the applied datasets for a profile that names `ids`. A new one comes before the next one of the profile that
 * the state has, else it is the last. Datasets that the profile does not name stay where they are.
 */
export function profileOrder(applied, ids) {
  const known = new Set(applied);
  const wanted = ids.filter((id) => known.has(id));
  const named = new Set(wanted);
  const order = applied.map((id) => (named.has(id) ? wanted.shift() : id));
  for (const [index, id] of ids.entries()) {
    if (known.has(id)) continue;
    const later = new Set(ids.slice(index + 1));
    const next = order.findIndex((other) => later.has(other));
    order.splice(next < 0 ? order.length : next, 0, id);
  }
  return order;
}

/** The order of the applied datasets for the `datasets` of a profile, and with `added`, the ID of one that comes to them. */
export function orderFor(state, datasets, added) {
  const applied = state.provenance?.datasetSlices ?? [];
  const named = new Set(added === undefined ? applied : [...applied, added]);
  return profileOrder(
    applied,
    datasets.map(({ id }) => id).filter((id) => named.has(id)),
  );
}
/** Whether the applied datasets have the order of the profile. */
export const isInOrder = (state, datasets) =>
  isDeepStrictEqual(state.provenance?.datasetSlices ?? [], orderFor(state, datasets));

// Where the rows of a table are. A paged table knows its IDs; its index keeps them in their stored case and without braces.
function rowPositions(rows, idColumn, rowKey) {
  const paged = pagedRecordsOf(rows);
  const isIndexed = paged?.keyTree && paged.keyColumn === idColumn;
  let positions;
  return (key) => {
    const found = isIndexed ? paged.primaryPositions(idColumn, key)?.[0] : undefined;
    if (found !== undefined || (isIndexed && !paged.looseBraceKeys)) return found;
    if (!positions) {
      positions = new Map();
      let index = 0;
      for (const row of readRecordValues(rows)) {
        const id = rowKey(own(row, idColumn));
        if (!positions.has(id)) positions.set(id, index);
        index++;
      }
    }
    return positions.get(key);
  };
}

const rowAt = (rows, index) => pagedRecordsOf(rows)?.raw(index) ?? rows[index];
// The table that takes `rows`. Rows a pack streamed into paged storage (`records.table()`) keep the whole table there.
export function targetRows(state, table, rows, idColumn) {
  const current = own(state.tables, table);
  const paged = pagedRecordsOf(rows);
  if (current && (!paged || pagedRecordsOf(current))) return current;
  const target = paged ? paged.session.from(current ?? [], { primaryKey: idColumn }) : [];
  state.tables[table] = target;
  return target;
}

/** Removes the rows at the sorted `indexes`, in runs, so a paged table rewrites few pages. */
function removeAt(rows, indexes) {
  const runs = [];
  for (const index of indexes) {
    const last = runs.at(-1);
    if (last && last.start + last.count === index) last.count++;
    else runs.push({ start: index, count: 1 });
  }
  batchRecordEdits(rows, () => {
    for (const { start, count } of runs.toReversed()) rows.splice(start, count);
  });
}

const addTo = (map, name, value) => {
  if (!map.has(name)) map.set(name, new Set());
  map.get(name).add(value);
};

/** What the parts of the datasets wrote, for the record dates (takeSeeds): by part the added rows and the written columns. */
export function dateRecorder() {
  const parts = new Map();
  const partOf = ({ id, part }) => {
    const name = JSON.stringify([id, part]);
    if (!parts.has(name)) parts.set(name, { added: new Map(), written: new Map() });
    return parts.get(name);
  };
  return {
    added: (from, table, key) => addTo(partOf(from).added, table, key),
    written(from, table, key, columns) {
      const { written } = partOf(from);
      if (!written.has(table)) written.set(table, new Map());
      written.get(table).set(key, new Set([...(written.get(table).get(key) ?? []), ...columns]));
    },
    /** `state` took the rows of `body` from this part. What a dataset wrote over a date that `asOf` moves stands still. */
    register(state, from, body) {
      const { added, written } = partOf(from);
      const patched = from.part === 'patched';
      if (patched) for (const [table, columns] of written) stopDates(state, table, columns);
      takeSeeds(state, body, {
        added: (table) => added.get(table) ?? new Set(),
        written: (table) => written.get(table),
        patched,
      });
    },
  };
}

/** The values of one part for the rows that need them, with the dates of today. `entries` are `{ table, source }`. */
function preparedRows(entries, prepare, keyOf) {
  const groups = new Map();
  for (const { table, source } of entries) {
    const pack = source.length > 1 ? source[1] : undefined;
    if (!groups.has(pack)) groups.set(pack, {});
    const tables = groups.get(pack);
    tables[table] ??= [];
    tables[table].push(source[0]);
  }
  const rows = new Map();
  const bodies = [];
  for (const [pack, tables] of groups) {
    const plain = { tables };
    const body = pack === undefined ? plain : prepare(plain, pack);
    for (const [table, list] of Object.entries(body.tables))
      for (const row of readRecordValues(list)) rows.set(`${table}\n${keyOf(table, row)}`, row);
    bodies.push(body);
  }
  return { rows, bodies };
}

const nameOf = ({ id, part }) => JSON.stringify([id, part]);
const only = (row, columns, idColumn) =>
  Object.fromEntries([idColumn, ...columns].filter((name) => row[name] !== undefined).map((name) => [name, row[name]]));

// A row as its source wrote it. The dates that `asOf` moves are in the state as the pack wrote them.
const entries = new WeakMap();
function sourceOf(state, table, row) {
  const { asOf } = datesOf(state);
  const record = asOf?.tables[table];
  if (record && !entries.has(record)) entries.set(record, entriesOf(record));
  const entry = record && entries.get(record).get(rowKeyOf(state.mappings?.[table], table)(row));
  const values = { ...row };
  delete values.versionnumber;
  return entry ? sourceRow(values, record, entry, asOf.sources) : [values];
}

const withText = (texts, { tables }, text) => {
  const result = { ...texts };
  for (const [table, rows] of tables)
    if (rows.size) result[table] = text(rows);
    else delete result[table];
  return result;
};

/** One change of the datasets of a state: see stackDatasets(). */
class DatasetChange {
  constructor(state, change) {
    Object.assign(this, { next: new Map(), keepsEdits: () => false, stays: () => false, needed: () => [] }, change);
    this.state = state;
    this.before = layersOf(state);
    this.applied = new Map(this.before.map((layer) => [layer.id, layer]));
    this.fresh = new Map();
    for (const [id, layer] of this.next)
      if (layer)
        this.fresh.set(id, {
          ...layer,
          claims: cached(() => new Map()),
          sources: cached(() => new Map()),
          // The rows that others have too.
          values: cached(() => new Map()),
        });
    // A second look at rows that earlier steps of a refresh kept. Read the receipts separately so the previous
    // owners are still known when a later dataset has taken over one of these rows.
    this.after = this.recheck ? layersOf(state) : this.order.map((id) => this.fresh.get(id) ?? this.applied.get(id));
    this.below = rowsBelow(state);
    this.dates = dateRecorder();
    this.plans = new Map();
    // The new rows by row list, as two tables can share one.
    this.placed = cached(() => new Map());
    // The rows whose dates are registered again.
    this.stale = new Map();
    this.datesOf = cached((table) => this.dated?.(state, table));
    this.answer = {
      records: {},
      floor: 0,
      appended: new Map(),
      edited: [],
      removed: {},
      replaced: {},
      kept: [],
      uncovered: [],
      transferred: [],
    };
  }

  run() {
    if (this.recheck) {
      this.rechecked = new Map(this.after.map((layer) => [layer.id, layer]));
      for (const { table, id, dataset } of this.recheck) {
        const key = this.rowKey(id);
        const layer = this.rechecked.get(dataset);
        layer.claims(table).delete(key);
        layer.sources(table).delete(key);
        this.planOf(table).todo.add(key);
      }
    }
    for (const layer of this.fresh.values())
      for (const given of layer.parts)
        for (const [table, rows] of Object.entries(given.body.tables ?? {})) this.takeRows(layer, given, table, rows);
    this.planAppliedRows();
    const works = [...this.plans].flatMap(([table, { todo }]) =>
      [...todo].map((key) => this.workOf(table, key)).filter(Boolean),
    );
    const changes = works.filter((work) => this.isChanged(work));
    const prepared = this.prepareOthers(changes);
    const drops = changes.filter((work) => !work.is.winners);
    for (const work of changes) if (work.is.winners) this.changeRow(work, prepared);
    this.writeEdits();
    const gone = this.dropRows(drops);
    for (const work of works) this.count(work, gone);
    this.registerDates(prepared, gone);
    for (const layer of this.fresh.values()) this.keepSources(layer);
    this.store(works);
    return {
      ...this.answer,
      laterThan: (id) => this.laterThan(id),
      supplies: (id, table, key, field) => this.composed(table, key).winners?.get(field)?.id === id,
    };
  }

  composed(table, key, claims = claimsOn(this.after, table, key)) {
    const source = this.below(table).get(key)?.[0];
    const below = source ? columnsOf(source, this.idColumnOf(this.state, table)) : null;
    return compose(below, claims);
  }

  laterThan(id) {
    const later = new Set(this.order.slice(this.order.indexOf(id) + 1));
    if (!later.size) return null;
    return (table, key) => {
      const claims = claimsOn(this.after, table, key);
      if (!claims.some(({ layer }) => later.has(layer.id))) return null;
      const { winners, steps } = this.composed(table, key, claims);
      return {
        isRow: steps[0].adds && later.has(steps[0].from.id),
        columns: new Set([...winners].filter(([, from]) => later.has(from.id)).map(([name]) => name)),
      };
    };
  }

  planOf(table) {
    if (!this.plans.has(table)) this.plans.set(table, { todo: new Set(), edits: [], returns: [] });
    const plan = this.plans.get(table);
    const rows = own(this.state.tables, table) ?? [];
    if (plan.rows !== rows)
      Object.assign(plan, {
        rows,
        placed: this.placed(rows),
        positionOf: rowPositions(rows, this.idColumnOf(this.state, table), this.rowKey),
      });
    return plan;
  }

  // The rows of the datasets that change, and with another order those that have more than one source.
  planAppliedRows() {
    const plan = (layer, keysOf) => {
      for (const table of layer.names)
        for (const key of keysOf(table).keys()) {
          const { todo, placed } = this.planOf(table);
          // A person had deleted a row that is new now.
          if (placed.has(key)) addTo(this.stale, table, key);
          else todo.add(key);
        }
    };
    for (const id of this.next.keys())
      if (this.applied.has(id)) plan(this.applied.get(id), this.applied.get(id).claims);
    const stay = new Set(this.order);
    const earlier = this.before.map(({ id }) => id).filter((id) => stay.has(id));
    const later = this.order.filter((id) => this.applied.has(id));
    if (!isDeepStrictEqual(earlier, later)) for (const layer of this.before) plan(layer, layer.sources);
  }

  isSupplied(table, key) {
    return (
      this.below(table).has(key) ||
      this.before.some((layer) => !this.next.has(layer.id) && layer.claims(table).has(key))
    );
  }

  // New rows that no other source has go to the end of the table. The others are noted, and worked out later.
  takeRows(layer, { part, body: _body, report }, table, rows) {
    const idColumn = this.idColumnOf(this.state, table);
    const target = targetRows(this.state, table, rows, idColumn);
    const plan = this.planOf(table);
    const counts = own(report, table) ?? (report[table] = { added: 0, alreadyPresent: 0 });
    if (part === 'patched') counts.patched = 0;
    const from = { id: layer.id, part };
    const claimOf = claimPool();
    const claims = layer.claims(table);
    const projectHas = layer.projectColumns?.(table);
    const append = (key, row, index) => {
      const mine = projectHas?.get(key);
      if (!mine) appendStoredRecord(target, rows, index);
      else target.push(cloneStateData(part === 'added' ? { ...row, ...mine } : { ...mine, ...row }));
    };
    const place = (key, row, index, columns) => {
      const at = plan.placed.get(key);
      if (at !== undefined) {
        // Its base preset, or an earlier row of it, has just added the row.
        const current = rowAt(target, at);
        target[at] = { ...current, ...cloneStateData(row), [idColumn]: current[idColumn] };
        this.dates.written(from, table, key, columns);
        return 'patched';
      }
      plan.placed.set(key, target.length);
      append(key, row, index);
      this.answer.appended.set(target, (this.answer.appended.get(target) ?? 0) + 1);
      this.dates.added(from, table, key);
      return 'added';
    };
    const note = (key, row, isClaimed) => {
      const known = layer.values(table).get(key) ?? { added: null, patched: null };
      layer.values(table).set(key, { ...known, [part]: { ...known[part], ...row } });
      plan.todo.add(key);
      if (!isClaimed && plan.positionOf(key) === undefined) return 'added';
      return part === 'patched' ? 'patched' : 'alreadyPresent';
    };
    const take = (row, index) => {
      const id = own(row, idColumn);
      if (id == null)
        throw datasetError(
          DATASET_ERRORS.keyMissing,
          `Cannot merge ${table} row without ${idColumn} (row ${index} of the supplied rows).`,
          { table, row: index, idColumn },
        );
      const key = this.rowKey(id);
      const claim = claims.get(key);
      if (part === 'added' && claim) return 'alreadyPresent';
      // A dataset that only adds does not take a column of the project over.
      const mine = part === 'added' ? projectHas?.get(key) : undefined;
      const columns = columnsOf(row, idColumn).filter((name) => !mine || !Object.hasOwn(mine, name));
      claims.set(key, claimOf(...claimed(part, claim, columns)));
      this.answer.floor = Math.max(this.answer.floor, rowVersionFloor(row.versionnumber));
      const isNoted =
        !plan.placed.has(key) &&
        (plan.todo.has(key) || this.isSupplied(table, key) || plan.positionOf(key) !== undefined);
      return isNoted ? note(key, row, claim !== undefined) : place(key, row, index, columns);
    };
    batchRecordEdits(target, () => {
      let index = 0;
      for (const row of readRecordValues(rows)) counts[take(row, index++)]++;
    });
  }

  /** What becomes of one row: `was` and `is` say who supplied its columns, and who does now. Null for one of nobody. */
  workOf(table, key) {
    const plan = this.planOf(table);
    const index = plan.positionOf(key);
    const row = index === undefined ? null : rowAt(plan.rows, index);
    const idColumn = this.idColumnOf(this.state, table);
    const below = this.below(table);
    const earlier = claimsOn(this.before, table, key);
    const isPatched = claimsOn(this.after, table, key).some(({ claim }) => claim.patched);
    const isBelow = below.has(key) || Boolean(row && !earlier.length);
    if (isBelow && !below.has(key) && isPatched) below.set(key, sourceOf(this.state, table, row));
    this.dropClaims(table, key, { isBelow, isDeleted: !row });
    const later = claimsOn(this.after, table, key);
    if (isBelow && !below.has(key)) return null;
    const columns = below.has(key) ? columnsOf(below.get(key)[0], idColumn) : null;
    const was = compose(columns, earlier);
    const is = compose(columns, later);
    const first = was.steps[0]?.adds ? was.steps[0].from.id : null;
    // A refresh or take-back can leave an identical row to a later dataset, behind a lookup that needs it.
    if ((this.recheck || this.next.has(first)) && is.steps[0]?.adds && is.steps[0].from.id !== first)
      this.answer.transferred.push({ table, key });
    const isShared = later.length + (columns ? 1 : 0) > 1;
    if (isShared) for (const { layer, claim } of later) this.shareRow(layer, claim, { table, key, row, idColumn });
    return { table, key, idColumn, index, row, was, is, first, isShared };
  }

  // What was there first is never replaced by rows that only add, so they need no record. And when a person deleted a row
  // whose values the state does not know, it comes back with a refresh of its dataset.
  dropClaims(table, key, { isBelow, isDeleted }) {
    for (const { layer, claim } of claimsOn(this.after, table, key)) {
      const claims = layer.claims(table);
      if (isBelow && claim.added)
        if (claim.patched) claims.set(key, { added: null, patched: claim.patched });
        else claims.delete(key);
      else if (isDeleted && !this.fresh.has(layer.id) && !layer.sources(table).has(key)) claims.delete(key);
    }
  }

  // The values of a dataset are recorded from the time on that another source has the row too.
  shareRow(layer, claim, { table, key, row, idColumn }) {
    const sources = layer.sources(table);
    if (this.fresh.has(layer.id)) sources.set(key, { added: null, patched: null });
    else if (!sources.has(key)) {
      const source = (part) => claim[part] && sourceOf(this.state, table, only(row, claim[part], idColumn));
      sources.set(key, { added: source('added'), patched: source('patched') });
    }
  }

  isChanged(work) {
    const { row, was, is, first } = work;
    const isNew = ({ id }) => this.next.has(id);
    // The dataset that added the row has no column in it when it gave only the ID, or when others wrote over all of its own.
    const suppliers = new Set([first, ...Array.from(was.winners?.values() ?? [], ({ id }) => id)]);
    if (row) {
      const going = [...suppliers].filter((id) => this.next.get(id) === null);
      // Each of them hears of the row.
      if (going.map((id) => this.stays(id, work)).some(Boolean)) {
        this.leaveRow(work, going);
        return false;
      }
    }
    // A refresh restores a deleted row even when an earlier dataset supplies all its columns.
    if (!row) return this.after.some((layer) => isNew(layer) && layer.claims(work.table).has(work.key));
    if (!is.winners || this.next.has(first)) return true;
    const names = new Set([...was.winners.keys(), ...is.winners.keys()]);
    return [...names].some((name) => {
      const to = is.winners.get(name);
      return was.winners.get(name)?.id !== to?.id || isNew(to);
    });
  }

  // A changed row stays when its datasets go: from now on it was there first, and the others write into it at most.
  leaveRow({ table, key, idColumn, row, was }, going) {
    const names = Object.keys(row).filter((name) => !was.winners.has(name) || going.includes(was.winners.get(name).id));
    const [values, ...pack] = sourceOf(this.state, table, only(row, names, idColumn));
    const hidden = going.map((id) => this.applied.get(id).sources(table).get(key)?.added).find(Boolean);
    this.below(table).set(key, [{ ...hidden?.[0], ...values }, ...(pack.length ? pack : (hidden ?? []).slice(1))]);
    this.dropClaims(table, key, { isBelow: true });
  }

  // The values of the datasets that did not change, and of the rows that were there first.
  prepareOthers(changes) {
    const wanted = new Map();
    const want = (from, table, source) => {
      if (!wanted.has(nameOf(from))) wanted.set(nameOf(from), []);
      wanted.get(nameOf(from)).push({ table, source });
    };
    for (const { table, key, is } of changes) {
      if (!is.winners) continue;
      if (this.below(table).has(key)) want(BELOW, table, this.below(table).get(key));
      for (const { from } of is.steps)
        if (!this.next.has(from.id)) want(from, table, this.applied.get(from.id).sources(table).get(key)[from.part]);
    }
    const keyOf = (table, row) => this.rowKey(own(row, this.idColumnOf(this.state, table)));
    return new Map([...wanted].map(([name, list]) => [name, preparedRows(list, this.prepare, keyOf)]));
  }

  changeRow(work, prepared) {
    const { table, key, idColumn, index, row, is } = work;
    const valuesOf = (from) =>
      this.next.has(from.id)
        ? this.fresh.get(from.id).values(table).get(key)[from.part]
        : prepared.get(nameOf(from)).rows.get(`${table}\n${key}`);
    const writer = is.steps.findLast(
      ({ from, adds }) => this.next.has(from.id) && (adds || from.part === 'patched'),
    )?.from;
    const supplied = writer && valuesOf(writer);
    const values = row
      ? this.keptValues(work, valuesOf)
      : { [idColumn]: (supplied ?? valuesOf(is.steps[0].from))[idColumn] };
    for (const [name, from] of is.winners)
      if (!Object.hasOwn(values, name) && !this.isSame(work, name)) values[name] = valuesOf(from)[name];
    const result = cloneStateData(values);
    const plan = this.planOf(table);
    this.noteUncovered(work, result);
    if (row && isDeepStrictEqual(result, { ...row })) {
      // Written all the same when somebody holds the row, or when a nested value has another order of its keys.
      const isKept = pagedRecordsOf(plan.rows)?.canKeepPayload(index);
      if (!isKept || Object.keys(result).some((name) => !Object.is(result[name], row[name])))
        plan.edits.push({ index, row: result, isSame: true });
      return;
    }
    this.noteDates(work);
    const version = supplied?.versionnumber;
    if (version !== undefined) result.versionnumber = version;
    if (row)
      plan.edits.push({ table, key, index, before: row.versionnumber, row: result, isVersioned: version != null });
    else plan.returns.push(result);
  }

  // An identical lookup can now come from a dataset before its target. Check it without changing the row version.
  noteUncovered({ table, key, row, was, is }, result) {
    const columns = [...is.winners]
      .filter(([, { id }]) => id !== null && !this.next.has(id))
      .filter(([name, { id }]) => {
        const value = result[name];
        if (value?.id != null && referenceTable(value) && was.winners?.get(name)?.id !== id) return true;
        return !row || !isDeepStrictEqual(value, row[name]);
      })
      .map(([name]) => name);
    if (columns.length) this.answer.uncovered.push({ table, key, columns });
  }

  /** Whether the same dataset, which did not change, supplies the column of a row that is there. */
  isSame({ row, was, is }, name) {
    const to = is.winners.get(name);
    return Boolean(row && to) && was.winners.get(name)?.id === to.id && !this.next.has(to.id);
  }

  // The columns that stay as they are: those of datasets that did not change, and what a person added.
  keptValues(work, valuesOf) {
    const { table, key, idColumn, row, was, is, first } = work;
    const keepsOwn = !this.next.has(first) || this.keepsEdits(first);
    const dates = this.datesOf(table)?.(row) ?? {};
    const values = {};
    for (const [name, value] of Object.entries(row)) {
      const to = is.winners.get(name);
      const isOwn = keepsOwn && !was.winners.has(name) && (!to || to.part === 'added');
      if (name === idColumn || name === 'versionnumber' || isOwn) values[name] = value;
      // The row may still stand on the day of the last start; the other dates of it are those of today.
      else if (this.isSame(work, name)) values[name] = dates[name] === value ? valuesOf(to)[name] : value;
      else if (to) values[name] = valuesOf(to)[name];
      // A dataset that only adds does not take the column over.
      if (isOwn && to) this.leaveColumn(table, key, to, name);
    }
    return values;
  }

  leaveColumn(table, key, { id, part }, name) {
    const claims = (this.fresh.get(id) ?? this.applied.get(id)).claims(table);
    const claim = claims.get(key);
    claims.set(key, { ...claim, [part]: claim[part].filter((column) => column !== name) });
  }

  noteDates({ table, key, is }) {
    addTo(this.stale, table, key);
    if (this.below(table).has(key)) this.dates.added(BELOW, table, key);
    for (const { from, columns, adds, isDated } of is.steps)
      if (adds) this.dates.added(from, table, key);
      // Without a date of the last change, a later one shows that the row changed (record-date-seeds.mjs).
      else
        this.dates.written(from, table, key, isDated || from.part === 'patched' ? columns : [...columns, 'modifiedon']);
  }

  writeEdits() {
    for (const { rows, edits } of this.plans.values())
      batchRecordEdits(rows, () => {
        for (const { index, row } of edits) rows[index] = row;
      });
  }

  /** Removes the rows that no dataset supplies any more, but for those that other data needs. Answers the removed ones. */
  dropRows(drops) {
    const needed = new Set(drops.length ? this.needed(drops) : []);
    for (const { table, key, row, idColumn, first } of needed) {
      this.answer.kept.push({ table, id: row[idColumn], dataset: first });
      // A later refresh tries again.
      const layer = (this.rechecked ?? this.fresh).get(first);
      layer?.claims(table).set(key, this.applied.get(first).claims(table).get(key));
    }
    const gone = new Set(drops).difference(needed);
    const byTable = Map.groupBy(gone, ({ table }) => table);
    for (const [table, plan] of this.plans) this.finishTable(plan, byTable.get(table) ?? []);
    return { gone, needed };
  }

  finishTable({ rows, edits, returns }, gone) {
    const indexes = gone.map(({ index }) => index).toSorted((a, b) => a - b);
    removeAt(rows, indexes);
    let shift = 0;
    for (const edit of edits.toSorted((a, b) => a.index - b.index)) {
      while (shift < indexes.length && indexes[shift] < edit.index) shift++;
      edit.index -= shift;
    }
    for (const edit of edits) if (!edit.isSame) this.answer.edited.push({ ...edit, rows });
    if (!returns.length) return;
    batchRecordEdits(rows, () => returns.forEach((row) => rows.push(row)));
    this.answer.appended.set(rows, (this.answer.appended.get(rows) ?? 0) + returns.length);
  }

  count(work, { gone }) {
    const { table, row, is, first, isShared } = work;
    if (!row || (!this.next.has(first) && !(this.recheck && gone.has(work)))) return;
    const isReplaced = is.steps[0]?.from.id === first && !isShared && !this.keepsEdits(first);
    const kind = gone.has(work) ? 'removed' : 'replaced';
    if (kind === 'replaced' && !isReplaced) return;
    const counts = (this.answer[kind][first] ??= {});
    counts[table] = (counts[table] ?? 0) + 1;
  }

  // The dates that `asOf` moves: those of the changed rows are registered again, from the lowest source up.
  registerDates(prepared, { gone }) {
    for (const { table, key } of gone) addTo(this.stale, table, key);
    for (const [table, keys] of this.stale) forgetDates(this.state, table, amongIds(keys));
    const register = (from, bodies = []) => {
      for (const body of bodies) this.dates.register(this.state, from, body);
    };
    register(BELOW, prepared.get(nameOf(BELOW))?.bodies);
    for (const { id, parts } of this.after)
      if (parts) for (const { part, body } of parts) register({ id, part }, [body]);
      else for (const part of PARTS) register({ id, part }, prepared.get(nameOf({ id, part }))?.bodies);
  }

  // The values of a new dataset for the rows that others have too, with the dates as its pack wrote them.
  keepSources({ parts, claims, sources, values }) {
    for (const [table, rows] of sources.tables)
      for (const { part, body } of parts) {
        const keys = new Set([...rows.keys()].filter((key) => claims(table).get(key)?.[part]));
        if (!keys.size) continue;
        const { mappings, settings } = this.state;
        const aside = { mappings, settings, tables: {} };
        takeSeeds(aside, body, { added: (name) => (name === table ? keys : new Set()) });
        const idColumn = this.idColumnOf(this.state, table);
        for (const key of keys) {
          const row = only(values(table).get(key)[part], claims(table).get(key)[part], idColumn);
          rows.set(key, { ...rows.get(key), [part]: sourceOf(aside, table, row) });
        }
      }
  }

  // A row with one source needs no values in the records.
  dropSources(works) {
    for (const { table, key } of works) {
      const later = claimsOn(this.after, table, key);
      if (!later.length) this.below(table).delete(key);
      if (later.length + (this.below(table).has(key) ? 1 : 0) < 2)
        for (const { layer } of later) layer.sources(table).delete(key);
    }
  }

  /** Writes the record of each dataset: into the receipts of the applied ones, and for a new one into the answer. */
  storeRecords() {
    const details = { ...this.state.provenance?.datasetSliceDetails };
    for (const { id, patches, claims, sources } of this.after) {
      const isNew = this.fresh.has(id);
      const added = isNew ? {} : details[id].added;
      const record = {
        patches,
        supplied: withText(added.supplied, claims, suppliedText),
        sources: withText(added.sources, sources, (rows) => textOf(rows, (row) => [row.added, row.patched])),
      };
      if (isNew) this.answer.records[id] = record;
      else details[id] = { ...details[id], added: { ...added, ...record } };
    }
    return details;
  }

  store(works) {
    const { state } = this;
    this.dropSources(works);
    const details = this.storeRecords();
    const over = withText(state.provenance?.datasetsOver, this.below, (rows) => textOf(rows, (row) => [row]));
    if (!state.provenance && !Object.keys(over).length) return;
    const provenance = { ...state.provenance, datasetsOver: over };
    if (!Object.keys(over).length) delete provenance.datasetsOver;
    if (Object.keys(details).length) provenance.datasetSliceDetails = details;
    state.provenance = provenance;
  }
}

/** The claim `[added, patched]` on a row with a further part. A base preset adds rows before the dataset writes into them. */
function claimed(part, claim, columns) {
  if (part === 'added') return [columns, null];
  const patched = [...new Set([...(claim?.patched ?? []), ...columns])];
  return [claim?.added?.filter((name) => !columns.includes(name)) ?? null, patched];
}

/**
 * Changes the datasets of a state. `next` maps the ID of each dataset that changes to its new content, `{ id, isFile, patches,
 * temporary, parts }`, or to null when it goes; `parts` are `{ part, body, report }`, with the rows to add or to write into
 * others. `order` has the IDs in their new order. A dataset with `projectColumns(table)` gets those of projectColumns() in the
 * rows that it adds.
 * With `recheck` instead of `next`, tries again to drop the listed `kept` rows against the final data of a refresh.
 *
 * `keepsEdits(id)` says that the rows of the dataset keep the columns that a person added. `stays(id, { table, key, row })`
 * says that a row of a dataset that goes stays as it is. `needed(rows)` answers which of the rows that no dataset supplies
 * any more other data needs; those stay. `prepare(body, pack)` gives a body the dates of today, and `dated(state, table)`
 * the function that answers what the dates of a row are when nobody changed them.
 *
 * Answers `records`, the rows part of the receipt of each new dataset; `appended`, the number of new rows by row list;
 * `floor`, the highest version that a new row gave; `edited`, the changed rows as
 * `{ rows, index, table, key, before, isVersioned }`, without a new version unless the dataset gave one; `removed` and
 * `replaced`, the counts by dataset and table; `kept`, the rows that stay because other data needs them; `uncovered`, the
 * columns that now have the value of a dataset that did not change, as `{ table, key, columns }`; `transferred`, the rows
 * that a different dataset now adds, as `{ table, key }`; and `laterThan(id)`, null for
 * the last dataset, else a function `(table, key)` that says what the datasets after it supply: `columns`, and with `isRow` the
 * row itself. `supplies(id, table, key, field)` tests which dataset supplies one column of the result.
 */
export const stackDatasets = (state, change) => new DatasetChange(state, change).run();
