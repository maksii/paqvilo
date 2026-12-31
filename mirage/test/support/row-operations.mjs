// The row operations of a DataStore, each on the first row of the table `things` whose rows have the id column `id`.
export const rowOperations = {
  writeRow: (store, rows) => store.writeRow('things', rows, 0, { id: 'z' }),
  mutateRow: (store, rows) => store.mutateRow('things', rows, 0, { name: 'changed' }),
  insertRow: (store, rows) => store.insertRow('things', rows, { id: 'c' }),
  insertRowAt: (store, rows) => store.insertRowAt('things', rows, 0, { id: 'c' }),
  removeRow: (store, rows) => store.removeRow('things', rows, 0),
};
export const idsOf = (rows) => rows.map((row) => row.id);
