// A row of a dataset file that hides the row of a dataset applied after it. Such a dataset fills the columns that the file
// does not have (dataset-layers.mjs). Where it cannot, its row is left out whole: a column that only it
// has is then without a value, which a start, inspect, preflight and compare-data report. An empty value of the file (null) is a value: the hosted row is empty there.
import { plural } from '../../lense/findings.mjs';
import { fragmentOf, patchesRows } from './dataset-collisions.mjs';
import { columnsWithValue, isHosted, lossReason, lostColumnCounter } from './dataset-columns.mjs';
import { guidKey } from './dataverse-values.mjs';
import { presetBody } from './pack-rules.mjs';
import { finishRecordSources } from './record-sources.mjs';
import { readRecordValues } from './record-tables.mjs';
import { declaredDataset, startupDataset } from './startup-dataset.mjs';

const own = (value, key) => (value != null && Object.hasOwn(value, key) ? value[key] : undefined);
const keyOf = (id) => guidKey(id) ?? String(id).toLowerCase();

/** Reads the rows whose ID a dataset file has: `shared(tables)` answers `{ table, idColumn, key, row }` for each. */
function rowsSharedWithFiles(sources) {
  const idColumns = new Map();
  const wanted = new Set();
  const read = (tables) =>
    Object.entries(tables ?? {})
      .filter(([table]) => idColumns.has(table))
      .flatMap(([table, rows]) => {
        const idColumn = idColumns.get(table);
        return Array.from(readRecordValues(rows), (row) => ({
          table,
          idColumn,
          key: `${table}\n${keyOf(own(row, idColumn))}`,
          row,
        }));
      });
  for (const { fragment } of sources.filter(({ item }) => item.file)) {
    for (const table of Object.keys(fragment.tables ?? {}))
      idColumns.set(table, own(fragment.mappings, table)?.idColumn ?? `${table}id`);
    for (const { key } of read(fragment.tables)) wanted.add(key);
  }
  return (tables) => read(tables).filter(({ key }) => wanted.has(key));
}

// Composes those rows as a start does, from the preset and the datasets in their order. `file` is what a row that a file
// added says about it: a row that a preset or another dataset added stays theirs.
function composedLosses(tables, sources) {
  const shared = rowsSharedWithFiles(sources);
  const composed = new Map(shared(tables).map(({ key, row }) => [key, { row, file: null }]));
  const counter = lostColumnCounter();
  for (const { item, fragment } of sources) {
    const writes = patchesRows(item, fragment) === true;
    const temporary = item.temporary === true;
    const file = item.file ? { dataset: item.id, hosted: isHosted(fragment.provenance), writes, temporary } : null;
    for (const { table, idColumn, key, row } of shared(fragment.tables)) {
      const present = composed.get(key);
      if (!present) composed.set(key, { row, file });
      else if (writes) composed.set(key, { row: { ...present.row, ...row }, file: present.file });
      else if (present.file?.writes && !temporary) composed.set(key, { row: { ...row, ...present.row }, file: null });
      else if (present.file)
        counter.add(
          {
            dataset: present.file.dataset,
            hosted: present.file.hosted,
            reason: lossReason(present.file),
            hidden: item.id,
            table,
            id: row[idColumn],
          },
          columnsWithValue(row, idColumn),
          present.row,
        );
    }
  }
  return counter.list();
}

const WAYS = {
  temporaryFile: ({ dataset }) => `take temporary: true from '${dataset}' (a file that stays is filled)`,
  fileKeepsRows: ({ dataset, hidden }) =>
    `take patchRows: false from '${dataset}' ('${hidden}' then fills the columns that the file does not have)`,
  temporaryRows: ({ hidden }) =>
    `take temporary: true from '${hidden}' (a temporary dataset changes no row that is there)`,
};

function message({ dataset, hidden, table, hosted, rows, id, columns, reason }) {
  const list = columns.join(', ');
  const place = hosted ? `mirage.hostedData.${dataset}.tables.${table}.columns and capture again` : 'the file';
  return (
    `The dataset '${dataset}' has ${plural(rows, 'row')} of ${table} that the later dataset '${hidden}' has too (such as ${id}). ` +
    `The rows of '${hidden}' are left out whole, so nothing supplies ${list}. Add the columns to ${place}, or ${WAYS[reason]({ dataset, hidden })}.`
  );
}
const finding = ({ hosted, reason, ...lost }) => ({
  code: 'DATASET_COLUMNS_LOST',
  severity: 'warning',
  ...lost,
  message: message({ hosted, reason, ...lost }),
});

/** Whether a dataset of these, in their order, can have a row that the file of an earlier one hides. */
export function canHide(datasets) {
  const writes = (item) => patchesRows(item, (item.file && fragmentOf(item)) || {}) === true;
  return datasets.some(
    (item, index) =>
      item.file &&
      datasets.slice(index + 1).some((later) => !writes(later) && (later.temporary || item.temporary || !writes(item))),
  );
}

/** The findings that the state recorded when the datasets were applied (recordLostColumns in dataset-columns.mjs). */
export function recordedLostColumns(state, datasets) {
  const ids = new Set(datasets.map(({ id }) => id));
  return (state?.provenance?.datasetLostColumns ?? [])
    .filter(({ dataset, hidden }) => ids.has(dataset) && ids.has(hidden))
    .map(finding);
}

/**
 * The findings for a start with `preset` and `datasets`. `kept` says that the start keeps the datasets that the saved
 * `state` has. What it recorded answers for those, and for a preset or dataset that a function of a pack makes: a report
 * runs none.
 */
export function lostColumnFindings({ state, kept, libraries, preset, datasets, packs }) {
  const recorded = recordedLostColumns(state, datasets);
  if (!canHide(datasets)) return kept ? recorded : [];
  const body = preset && presetBody(state ?? { presets: {} }, libraries, preset, { declaredOnly: true });
  const sources = datasets.map((item) => ({ item, fragment: declaredDataset(packs, item) }));
  if (body?.generator || sources.some(({ fragment }) => !fragment || fragment.base)) return recorded;
  const findings = composedLosses(body?.tables, sources).map(finding);
  if (!kept) return findings;
  const applied = new Set(state?.provenance?.datasetSlices);
  return [...recorded, ...findings.filter(({ hidden }) => !applied.has(hidden))];
}

/** The same with the rows that the preset and the datasets make: this runs their functions. */
export async function generatedLostColumns({ libraries, preset, datasets, packs, portal, metadata }) {
  if (!canHide(datasets)) return [];
  const bodyOf = async (id) => finishRecordSources((await presetBody({ presets: {} }, libraries, id)) ?? {});
  const sources = [];
  for (const item of datasets) {
    const fragment = finishRecordSources((await startupDataset(packs, item, { portal, metadata })).fragment);
    // The preset that a fragment names adds its rows first, and never over others.
    if (fragment.base)
      sources.push({
        item: { id: item.id, patchRows: false, temporary: item.temporary },
        fragment: { tables: (await bodyOf(fragment.base)).tables },
      });
    sources.push({ item, fragment });
  }
  return composedLosses(preset && (await bodyOf(preset)).tables, sources).map(finding);
}
