// A row that a dataset file declares belongs to the file: a start and a refresh write its columns. A preset that supplies
// the same columns of the same row has no effect there, which a start, inspect, preflight and compare-data report.
import { plural } from '../../lense/findings.mjs';
import { readDatasetFile } from './dataset-file.mjs';
import { presetBody } from './pack-rules.mjs';
import { readRecordValues } from './record-tables.mjs';
import { guidKey } from './dataverse-values.mjs';

const own = (value, key) => (value != null && Object.hasOwn(value, key) ? value[key] : undefined);
const keyOf = (id) => guidKey(id) ?? String(id);
const SHOWN = 3;

/**
 * Whether the rows of a dataset win over those of others: those of a file, unless its item says patchRows: false. A
 * temporary dataset never writes into a row that is there, because taking it back could not restore the row.
 */
export const ownsRows = ({ file, patchRows, temporary }) => Boolean(file) && !temporary && patchRows !== false;

/** Whether a dataset writes its columns into rows that are there: as it says, else when its rows are those of a file. */
export const patchesRows = (item, fragment) => item.patchRows ?? fragment.patchRows ?? ownsRows(item);

/** The fragment of a dataset file, or null for one that cannot be read, which a start refuses in its own words. */
export function fragmentOf(item) {
  try {
    return readDatasetFile(item).slice;
  } catch {
    return null;
  }
}

// By character code, as the names are written.
const compareNames = (a, b) => Number(a > b) - Number(a < b);

function tableCollision(rows, supplied, idColumn) {
  const declared = new Map(Array.from(readRecordValues(rows), (row) => [keyOf(own(row, idColumn)), row]));
  const ids = [];
  const columns = new Set();
  for (const row of readRecordValues(supplied)) {
    const id = own(row, idColumn);
    const other = id == null ? undefined : declared.get(keyOf(id));
    const shared = Object.keys(other ?? {}).filter((column) => column !== idColumn && own(row, column) !== undefined);
    if (!shared.length) continue;
    ids.push(id);
    for (const column of shared) columns.add(column);
  }
  return ids.length
    ? { rows: ids.length, ids: ids.slice(0, SHOWN), columns: [...columns].toSorted(compareNames) }
    : null;
}

/** The rows of `tables` of a preset that a dataset file also declares: `{ preset, dataset, table, rows, ids, columns }`. */
export function datasetCollisions(preset, tables, datasets) {
  return datasets.filter(ownsRows).flatMap((item) => {
    const fragment = fragmentOf(item);
    return Object.entries(fragment?.tables ?? {}).flatMap(([table, rows]) => {
      const idColumn = fragment.mappings?.[table]?.idColumn ?? `${table}id`;
      const found = tableCollision(rows, own(tables, table) ?? [], idColumn);
      return found ? [{ preset, dataset: item.id, table, ...found }] : [];
    });
  });
}

const finding = ({ preset, dataset, table, rows, ids, columns }) => ({
  code: 'DATASET_ROW_COLLISION',
  severity: 'warning',
  preset,
  dataset,
  table,
  rows,
  ids,
  columns,
  message: `The preset '${preset}' and the dataset '${dataset}' both supply ${plural(rows, 'row')} of ${table} (${ids.join(', ')}${rows > ids.length ? ', …' : ''}) with ${columns.join(', ')}. The values of the dataset are used. Take these columns out of the preset; columns that the dataset does not have can stay.`,
});

/**
 * The findings for a start with `preset`. A report runs no factory of a pack, so of a preset that generates its rows it
 * says what the saved `state` recorded when the preset was applied.
 */
export function collisionFindings({ state, libraries, preset, datasets }) {
  const files = datasets.filter(ownsRows);
  if (!preset || !files.length) return [];
  const body = presetBody(state ?? { presets: {} }, libraries, preset, { declaredOnly: true });
  if (!body?.generator) return datasetCollisions(preset, body?.tables, files).map(finding);
  return (state?.provenance?.datasetCollisions ?? [])
    .filter((item) => item.preset === preset && files.some(({ id }) => id === item.dataset))
    .map(finding);
}
