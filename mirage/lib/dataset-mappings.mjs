// The table mappings that the datasets of a state supply. As for the rows (dataset-layers.mjs), the state records all that each
// dataset supplies, so that one that is taken back takes its part along: the mapping is merged again from what the sources and
// the other datasets state, as in a new state.
//
// A receipt holds it as `added.mapped`, one JSON text with the mappings of the base preset and of the dataset itself.
// `provenance.datasetMappingsOver` has the mappings that were there first, but for those that the sources give again, and
// `provenance.datasetRowsOver` the IDs of the rows that were in a table before anybody described it.
import { isDeepStrictEqual } from 'node:util';
import {
  apiRelationships,
  applyCustomColumns,
  isApiTable,
  restoreApiRelationships,
} from './dataverse-custom-columns.mjs';
import { DATASET_ERRORS, datasetError } from './dataset-error.mjs';
import { rekeyClaims, suppliedRows } from './dataset-layers.mjs';
import {
  assertRowsHaveKey,
  assertSameIdentity,
  isGuess,
  isLeftMapping,
  isStated,
  isStoredKey,
  keySource,
  lacksKey,
  leftMapping,
  mergedMapping,
  refuseRowsWithout,
  statingDataset,
  storedKey,
} from './mapping-statements.mjs';
import { keyText } from './record-date-log.mjs';
import { readRecordValues } from './record-tables.mjs';
import { sourceMappings } from './referenced-tables.mjs';
import { cloneStateData } from './state-clone.mjs';

const own = (value, key) => (value != null && Object.hasOwn(value, key) ? value[key] : undefined);
const mappedBy = ({ added }) => (added?.mapped ? JSON.parse(added.mapped) : []);
const namesOf = (receipt) => mappedBy(receipt).flatMap((mappings) => Object.keys(mappings));
const appliedNames = (state) =>
  new Set(Object.values(state.provenance?.datasetSliceDetails ?? {}).flatMap((receipt) => namesOf(receipt)));

// What a start reads from the sources comes from them again. A base preset brings copies of it.
const isSupplied = (mapping) => !mapping.metadataSources && mapping.inferred !== true;

const noteFirst = (state, table, mapping) => {
  state.provenance = {
    ...state.provenance,
    datasetMappingsOver: { ...state.provenance?.datasetMappingsOver, [table]: cloneStateData(mapping) },
  };
};

// The rows that a new state has without a mapping too. Later ones are those of a dataset or of a person.
function noteRows(state, table) {
  const rows = own(state.tables, table);
  if (!rows?.length) return;
  const keys = Array.from(readRecordValues(rows), (row) => keyText(own(row, `${table}id`)));
  state.provenance = {
    ...state.provenance,
    datasetRowsOver: { ...state.provenance?.datasetRowsOver, [table]: keys.join('\n') },
  };
}

// The IDs are needed while a dataset describes the table, and while it has the mapping that one left.
function forgetRows(state, tables, staying) {
  const { datasetRowsOver: noted, datasetSliceDetails: details } = state.provenance;
  if (!noted) return;
  const described = new Set(staying.flatMap((id) => namesOf(details[id])));
  const isOver = (table) => tables.has(table) && !described.has(table) && !isLeftMapping(own(state.mappings, table));
  const left = Object.entries(noted).filter(([table]) => !isOver(table));
  state.provenance = { ...state.provenance, datasetRowsOver: Object.fromEntries(left) };
  if (!left.length) delete state.provenance.datasetRowsOver;
}

// Keeps what lies beneath the datasets: the mapping that the first dataset with the table finds, unless the sources give it
// again, and what is merged later without a receipt.
function noteBeneath(state, table, mapping, { isSlice, isApplied }) {
  if (isSlice) {
    const existing = own(state.mappings, table);
    const isOwn = existing && !existing.metadataSources && !isGuess(existing) && !isStoredKey(existing);
    if (isOwn && !isApplied) noteFirst(state, table, existing);
    if (!existing) noteRows(state, table);
    return;
  }
  if (!isApplied) return;
  const first = own(state.provenance.datasetMappingsOver, table);
  noteFirst(state, table, first ? mergedMapping(first, mapping) : mapping);
}

function mergeOne(state, table, mapping, source) {
  const stored = own(state.mappings, table);
  const existing = isLeftMapping(stored) && !state.tables?.[table]?.length ? undefined : stored;
  const ofState = (property) => keySource(state, table, property);
  if (existing) assertSameIdentity(table, { mapping: existing, source: ofState }, { mapping, source });
  const merged = existing ? mergedMapping(existing, mapping) : cloneStateData(mapping);
  assertRowsHaveKey(state, table, existing, merged, source);
  // A later dataset can replace a guess. Earlier rows then supply the former key as an ordinary column.
  const keys = [existing?.idColumn ?? `${table}id`, merged.idColumn ?? `${table}id`];
  if (keys[0] !== keys[1] && state.tables?.[table]?.length && state.provenance?.datasetSlices?.length)
    rekeyClaims(state, table, keys);
  state.mappings[table] = merged;
  if (!existing || (isGuess(existing) && !isGuess(mapping) && statingDataset(state, table) === undefined))
    return 'defined';
  return !isStated(existing, 'idColumn') && isStated(mapping, 'idColumn') ? 'keys' : null;
}

/**
 * Merge mappings: generated definitions under existing (explicit edits win), but for what the existing ones only guess.
 * `source` names the owner for a message, and `isSlice` says that it is a dataset with a receipt. Answers the tables that the
 * owner defines now (`defined`), those that it gave only the key (`keys`), and all that it supplies (`mapped`).
 */
export function mergeMappings(state, mappings = {}, source, { isSlice = false } = {}) {
  const result = { defined: [], keys: [], mapped: {} };
  const applied = appliedNames(state);
  for (const [table, mapping] of Object.entries(mappings)) {
    if (own(state.mappings, table)?.userConfigured === true) continue;
    if (isSupplied(mapping) && isSlice) result.mapped[table] = mapping;
    if (isSupplied(mapping)) noteBeneath(state, table, mapping, { isSlice, isApplied: applied.has(table) });
    const part = mergeOne(state, table, mapping, source);
    if (part) result[part].push(table);
  }
  return result;
}

/** The parts of a receipt about the `merged` mappings; a refresh also names the tables from `earlier`. */
export function mappingRecord(merged, earlier = {}) {
  const named = (before = [], lists = []) => [...new Set([...before, ...lists.flat()])];
  const mappings = named(
    earlier.mappings,
    merged.map(({ defined }) => defined),
  );
  const keys = named(
    earlier.keys,
    merged.map((part) => part.keys),
  ).filter((table) => !mappings.includes(table));
  const mapped = merged.map((part) => part.mapped).filter((tables) => Object.keys(tables).length);
  return {
    ...(mappings.length ? { mappings } : {}),
    ...(keys.length ? { keys } : {}),
    ...(mapped.length ? { mapped: JSON.stringify(mapped) } : {}),
  };
}

// The receipt without what it says about who defined the `tables`.
function withoutTables(receipt, tables) {
  const added = { ...receipt.added };
  for (const list of ['mappings', 'keys']) {
    const left = added[list]?.filter((table) => !tables.has(table));
    if (left?.length) added[list] = left;
    else delete added[list];
  }
  return { ...receipt, added };
}

// The mapping of a table beneath the datasets: what was there first, with what the sources state.
function firstMapping(state, table, sourceOf) {
  const first = own(state.provenance.datasetMappingsOver, table);
  const given = sourceOf(table);
  if (first) return given ? mergedMapping(first, given) : cloneStateData(first);
  if (!given) return undefined;
  // The column facts for the portal Web API, which the next import writes again.
  const existing = own(state.mappings, table);
  if (existing?.fieldMetadataSource === 'solution')
    for (const name of ['fieldMetadata', 'schemaComplete', 'fieldMetadataSource'])
      if (existing[name] !== undefined) given[name] = cloneStateData(existing[name]);
  return given;
}

// The datasets that stay define the `affected` tables again, in their order, without the rows. Answers their mappings and
// receipts, and in `steps` the mappings that each dataset finds and completes, by its ID.
function definedAgain(state, staying, affected, sourceOf) {
  const { datasetSliceDetails: details } = state.provenance;
  const receipts = Object.fromEntries(staying.map((id) => [id, withoutTables(details[id], affected)]));
  // As in a new state, each dataset finds only the receipts of those before it: a refusal names who stated the other value.
  const before = {};
  const again = { mappings: {}, tables: {}, provenance: { ...state.provenance, datasetSliceDetails: before } };
  for (const table of affected) {
    const first = firstMapping(state, table, sourceOf);
    if (first) again.mappings[table] = first;
  }
  const steps = {};
  for (const id of staying) {
    const receipt = receipts[id];
    const merged = mappedBy(receipt).map((mappings) => {
      const wanted = Object.entries(mappings).filter(([table]) => affected.has(table));
      return mergeMappings(again, Object.fromEntries(wanted), () => `the dataset '${id}'`, { isSlice: true });
    });
    const { mappings, keys } = mappingRecord(merged, receipt.added);
    receipt.added = { ...receipt.added, ...(mappings ? { mappings } : {}), ...(keys ? { keys } : {}) };
    before[id] = receipt;
    steps[id] = { ...again.mappings };
  }
  return { mappings: again.mappings, receipts, steps };
}

// Whether a new state has the rows of a table without a mapping: each is one that was there first, or one of a dataset.
function isUndescribed(state, table, former, isOfDataset) {
  const guess = `${table}id`;
  if (lacksKey(state, table, [former, guess])) return false;
  const first = new Set(own(state.provenance.datasetRowsOver, table)?.split('\n'));
  return Array.from(readRecordValues(own(state.tables, table) ?? [])).every(
    (row) => first.has(keyText(own(row, guess))) || isOfDataset(table, keyText(own(row, former))),
  );
}

// Gives a table the mapping `next`, or none. Answers the key that stays because rows have their ID only there.
function settleTable(state, table, next, isOfDataset) {
  const existing = state.mappings[table];
  const former = existing.idColumn ?? `${table}id`;
  const isKept = lacksKey(state, table, [former, next?.idColumn ?? `${table}id`]) > 0;
  if (next) state.mappings[table] = isKept ? storedKey(next, former) : next;
  else if (!isUndescribed(state, table, former, isOfDataset))
    state.mappings[table] = leftMapping({ ...existing, idColumn: former });
  else {
    delete state.mappings[table];
    if (!state.tables[table]?.length) delete state.tables[table];
  }
  return isKept ? former : undefined;
}

function affectedTables(state, supplied, tables) {
  const isAffected = (table) => {
    const mapping = own(state.mappings, table);
    return mapping && tables(table) && mapping.userConfigured !== true && !isApiTable(mapping);
  };
  return new Set(supplied.filter((table) => isAffected(table)));
}

// Follow any additional active key definitions while rebuilding the remaining layers.
function followedTables(state, affected, keyed) {
  const followed = new Set(affected);
  if (keyed.length) {
    const applied = appliedNames(state);
    for (const table of keyed) if (applied.has(table)) followed.add(table);
  }
  return followed;
}

/**
 * Takes the mappings of the datasets `ids` back, whose rows are gone and whose receipts are still there. `tables` limits it
 * to some. A table that still has rows by a key that nobody else states keeps this key, as its rows have no other ID; the next
 * statement replaces it once these rows are gone. The same goes for the mapping of a table that nobody else describes, unless
 * a new state has all its rows without one. Answers the kept keys as [{ dataset, table, idColumn }].
 */
export function takeBackMappings(state, ids, { portal, metadata, tables = () => true, recheck }) {
  const { datasetSlices = [], datasetSliceDetails: details } = state.provenance;
  const going = new Set(ids);
  const affected = affectedTables(
    state,
    ids.flatMap((id) => namesOf(details[id])),
    tables,
  );
  const staying = datasetSlices.filter((id) => !going.has(id));
  // A slice with rows alone can uncover a repeated key that a later patch hides. Check it
  // only if the earlier datasets already had the key before that patch.
  const keyed = recheck
    ? ids
        .flatMap((id) => Object.keys(details[id].added.supplied))
        .filter((table) => own(state.mappings, table)?.alternateKeys?.length)
    : [];
  if (!affected.size && !keyed.length) return [];
  const followed = followedTables(state, affected, keyed);
  const { mappings, receipts, steps } = definedAgain(state, staying, followed, sourceMappings(portal, metadata));
  if (recheck) {
    const seen = new Map(staying.map((id) => [id, mappingsAt(state, followed, steps[id])]));
    recheck(affected, seen);
  }
  if (!affected.size) return [];
  const created = apiRelationships(state.mappings);
  const isOfDataset = suppliedRows(state, ids);
  storeReceipts(state, { ...details, ...receipts }, staying);
  const kept = [];
  for (const table of affected) {
    const former = state.mappings[table].idColumn ?? `${table}id`;
    const idColumn = settleTable(state, table, own(mappings, table), isOfDataset);
    const next = own(state.mappings, table)?.idColumn ?? `${table}id`;
    if (former !== next) rekeyClaims(state, table, [former, next]);
    const dataset = ids.find((id) => namesOf(details[id]).includes(table));
    if (idColumn !== undefined) kept.push({ dataset, table, idColumn });
  }
  restoreApiRelationships(state.mappings, created);
  forgetRows(state, affected, staying);
  return kept;
}

// What lies beneath the datasets is only known for the tables that one of the `staying` still supplies.
function storeReceipts(state, details, staying) {
  const left = new Set(staying.flatMap((id) => namesOf(details[id])));
  const over = Object.entries(state.provenance.datasetMappingsOver ?? {}).filter(([table]) => left.has(table));
  state.provenance = {
    ...state.provenance,
    datasetSliceDetails: details,
    datasetMappingsOver: Object.fromEntries(over),
  };
  if (!over.length) delete state.provenance.datasetMappingsOver;
}

// What a list of mappings says about one table.
const saidAbout = (list, table) => list.flatMap((mappings) => own(mappings, table) ?? []);

/** The rows and mapping statements that can affect a table's keys before a patch. */
export function beforePatchSteps({ datasetSlices, datasetSliceDetails }, patch, table) {
  const steps = [];
  for (const id of datasetSlices) {
    if (id === patch) break;
    const receipt = datasetSliceDetails[id];
    const rows = Object.hasOwn(receipt.added.supplied, table);
    const mappings = saidAbout(mappedBy(receipt), table);
    if (rows || mappings.length) steps.push({ id, rows, mappings });
  }
  return steps;
}

// The receipt of a dataset that has the mappings `supplied` now, and the tables about which it says something else.
function remapped(receipt, supplied) {
  const before = mappedBy(receipt);
  // As the receipt has them: without what JSON leaves out.
  const text = JSON.stringify(supplied);
  const mapped = JSON.parse(text);
  const names = new Set([...before, ...mapped].flatMap((mappings) => Object.keys(mappings)));
  const { mapped: _former, ...added } = receipt.added; // NOSONAR: binding is excluded from the rest object
  return {
    receipt: { ...receipt, added: { ...added, ...(mapped.length ? { mapped: text } : {}) } },
    changed: [...names].filter((table) => !isDeepStrictEqual(saidAbout(before, table), saidAbout(mapped, table))),
  };
}

/**
 * The mappings when applied datasets supply others, as in a new state with the same datasets in the same order. `changes` maps
 * the ID of each to the list of its new mappings. A table for which two datasets state different keys is refused. Stores the new
 * receipts, and answers `affected`, the tables whose mapping has to be worked out again; `mappings`, the new ones (none for a
 * table that nobody describes any more); and `seenBy(id)`, all mappings as the dataset finds and completes them in a new state.
 * A start can also give the profile's new order, including datasets that it is about to insert.
 * settleMappings() puts the new ones in force.
 */
export function redefinedMappings(state, changes, { portal, metadata }, order = state.provenance.datasetSlices) {
  const { datasetSlices, datasetSliceDetails } = state.provenance;
  const details = { ...datasetSliceDetails };
  const applied = appliedNames(state);
  const tables = new Set();
  for (const [id, bodies] of changes) {
    const mapped = bodies
      .map((mappings = {}) =>
        Object.entries(mappings).filter(
          ([table, mapping]) => isSupplied(mapping) && own(state.mappings, table)?.userConfigured !== true,
        ),
      )
      .filter((entries) => entries.length)
      .map((entries) => Object.fromEntries(entries));
    const { receipt, changed } = remapped(own(details, id) ?? { added: {} }, mapped);
    details[id] = receipt;
    for (const table of changed) {
      noteBeneath(state, table, null, { isSlice: true, isApplied: applied.has(table) });
      tables.add(table);
    }
  }
  // A dataset with rows alone can move across one that states a mapping, even if the latter stays in place.
  const kept = order.filter((id) => datasetSlices.includes(id));
  for (const [index, id] of kept.entries()) {
    if (datasetSlices[index] === id) continue;
    for (const table of namesOf(details[id])) tables.add(table);
    for (const table of Object.keys(details[id].added.supplied)) if (applied.has(table)) tables.add(table);
  }
  const names = [...new Set([...tables, ...order.flatMap((id) => namesOf(details[id]))])];
  const known = affectedTables(state, names, () => true);
  // All tables that a dataset describes are followed, and only the changed ones get another mapping.
  const followed = new Set(names.filter((table) => known.has(table) || !own(state.mappings, table)));
  const next = { mappings: state.mappings, provenance: { ...state.provenance, datasetSliceDetails: details } };
  const { mappings, receipts, steps } = definedAgain(next, order, followed, sourceMappings(portal, metadata));
  storeReceipts(state, { ...details, ...receipts }, order);
  return {
    order,
    mappings,
    affected: new Set([...followed].filter((table) => tables.has(table))),
    seenBy(id) {
      return mappingsAt(state, followed, steps[id]);
    },
  };
}

// The table definitions in force at one step of the profile.
function mappingsAt(state, followed, step) {
  const seen = { ...state.mappings };
  for (const table of followed) {
    delete seen[table];
    if (own(step, table)) seen[table] = cloneStateData(step[table]);
  }
  // The columns that the metadata API added are there for every dataset.
  applyCustomColumns({ mappings: seen, dataverse: cloneStateData(state.dataverse) });
  return seen;
}

// The state of the index of a key that is still the same. The sources do not have it.
function keepIndexes({ alternateKeys: former = [] }, { alternateKeys: keys = [] }) {
  for (const key of keys) {
    const same = former.find(
      ({ name, attributes }) => name === key.name && isDeepStrictEqual(attributes, key.attributes),
    );
    if (same?.indexStatus !== undefined) key.indexStatus ??= same.indexStatus;
  }
}

/**
 * Gives the `tables` their mapping of redefinedMappings(). Rows of other datasets that do not have the new key are refused, as
 * in a new state; for rows of a person the former key stays when nobody states another one. `isOfDataset(table, key)` tells
 * them apart.
 */
export function settleMappings(state, tables, { mappings, order }, isOfDataset) {
  const created = apiRelationships(state.mappings);
  for (const table of tables) {
    const next = own(mappings, table);
    const existing = own(state.mappings, table);
    const former = existing?.idColumn ?? `${table}id`;
    const key = next?.idColumn ?? `${table}id`;
    const ofDataset = (row) => isOfDataset(table, keyText(own(row, former)));
    if (lacksKey(state, table, [former, key])) {
      if (isStated(next, 'idColumn'))
        refuseRowsWithout(state, table, [former, key], () => keySource({ ...state, mappings }, table));
      refuseDatasetRows(state, table, [former, key], ofDataset);
    }
    if (next && existing) keepIndexes(existing, next);
    if (existing) settleTable(state, table, next, isOfDataset);
    else if (next) state.mappings[table] = next;
  }
  forgetRows(state, new Set(tables), order);
  restoreApiRelationships(state.mappings, created);
  applyCustomColumns(state);
}

function refuseDatasetRows(state, table, [former, key], ofDataset) {
  const rows = Array.from(readRecordValues(state.tables[table])).filter(
    (row) => ofDataset(row) && lacksKey({ tables: { [table]: [row] } }, table, [former, key]),
  ).length;
  if (rows)
    throw datasetError(
      DATASET_ERRORS.keyMissing,
      `Nothing states the primary key '${former}' of the table ${table} any more, and ${rows} ${rows === 1 ? 'row' : 'rows'} of other datasets have no '${key}'. State mappings.${table}.idColumn in the dataset that these rows come from.`,
      { table, idColumn: key, rows },
    );
}
