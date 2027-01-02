// The columns without a value because a dataset file hides the row of a later dataset: counted for the state here, and for a
// profile in dataset-lost-columns.mjs.
import { eachHiddenRow } from './dataset-layers.mjs';
import { readRecordValues } from './record-tables.mjs';

const own = (value, key) => (value != null && Object.hasOwn(value, key) ? value[key] : undefined);

const byCode = (a, b) => Number(a > b) - Number(a < b);

/** Counts the lost columns by file, hidden dataset and table. */
export function lostColumnCounter() {
  const groups = new Map();
  return {
    /** `supplied` are the columns with a value of the row that is left out, and `row` is the one that stays. */
    add({ dataset, hidden, table, id, hosted, reason }, supplied, row) {
      const lost = supplied.filter((column) => own(row, column) === undefined);
      if (!lost.length) return;
      const name = JSON.stringify([dataset, hidden, table]);
      if (!groups.has(name))
        groups.set(name, { dataset, hidden, table, hosted, reason, rows: 0, id, columns: new Set() });
      const group = groups.get(name);
      group.rows++;
      for (const column of lost) group.columns.add(column);
    },
    list: () => [...groups.values()].map((group) => ({ ...group, columns: [...group.columns].toSorted(byCode) })),
  };
}

/** The columns of a row that have a value, without its ID and version. */
export const columnsWithValue = (row, idColumn) =>
  Object.keys(row).filter((column) => column !== idColumn && column !== 'versionnumber' && row[column] != null);

/** Whether the file was drafted from the hosted site (compare-data), and not written by hand. */
export const isHosted = (provenance) => provenance?.generatedBy !== undefined;

/** Why a dataset could not fill the row of a file: the file is temporary, or its item says patchRows: false, or the dataset is. */
export function lossReason({ writes, temporary }) {
  if (temporary) return 'temporaryFile';
  return writes ? 'temporaryRows' : 'fileKeepsRows';
}

/** Notes in the state which columns have no value because a dataset file hides the row that has one (dataset-lost-columns.mjs). */
export function recordLostColumns(state, { idColumnOf, rowKey }) {
  const hidden = new Map();
  eachHiddenRow(state, (file, layer, table, key, values) => {
    if (!hidden.has(table)) hidden.set(table, new Map());
    const rows = hidden.get(table);
    rows.set(key, [...(rows.get(key) ?? []), { file, layer, values }]);
  });
  const counter = lostColumnCounter();
  for (const [table, rows] of hidden) {
    const idColumn = idColumnOf(state, table);
    for (const row of readRecordValues(own(state.tables, table) ?? [])) {
      const id = own(row, idColumn);
      for (const { file, layer, values } of rows.get(rowKey(id)) ?? [])
        counter.add(
          {
            dataset: file.id,
            hosted: isHosted(state.provenance.datasetSliceDetails[file.id].provenance),
            reason: lossReason({ writes: file.patches, temporary: file.temporary }),
            hidden: layer.id,
            table,
            id,
          },
          columnsWithValue(values, idColumn),
          row,
        );
    }
  }
  const lost = counter.list();
  if (lost.length) state.provenance.datasetLostColumns = lost;
  else delete state.provenance?.datasetLostColumns;
}
