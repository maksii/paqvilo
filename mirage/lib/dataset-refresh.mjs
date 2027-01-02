// Which rows of a dataset other data needs, for `refreshDataset` and `takeBackDatasets` (data-generation.mjs).
import { guidKey } from './dataverse-values.mjs';
import { readRecordValues } from './record-tables.mjs';
import { referenceTable } from './record-values.mjs';

// The dropped rows a value refers to: a lookup object names its table, a plain GUID column does not.
function referenced(value, byKey, rowKey) {
  if (value === null || value === undefined) return [];
  if (typeof value === 'object') {
    if (Array.isArray(value) || value.id === null || value.id === undefined) return [];
    const target = String(referenceTable(value) ?? '').toLowerCase();
    return (byKey.get(rowKey(value.id)) ?? []).filter((entry) => !target || entry.table === target);
  }
  return typeof value === 'string' && guidKey(value) ? (byKey.get(guidKey(value)) ?? []) : [];
}

/** Which of the `rows` that are about to go other data refers to, and what those refer to in turn. */
export function referencedRows(state, rows, { idColumnOf, rowKey }) {
  const needed = new Set();
  const going = new Map(rows.map((entry) => [`${entry.table}\n${entry.key}`, entry]));
  const byKey = Map.groupBy(rows, ({ key }) => key);
  const visit = (row, idColumn) => {
    for (const [column, value] of Object.entries(row)) {
      if (column === idColumn) continue;
      for (const entry of referenced(value, byKey, rowKey)) needed.add(entry);
    }
  };
  for (const [table, stored] of Object.entries(state.tables)) {
    const idColumn = idColumnOf(state, table);
    for (const row of readRecordValues(stored))
      if (!going.has(`${table}\n${rowKey(row[idColumn])}`)) visit(row, idColumn);
  }
  const { identity, contactRoles = [] } = state.simulator ?? {};
  visit({ identity: identity?.contactId ?? identity?.id });
  for (const { contactId } of contactRoles) visit({ contactId });
  // A Set also visits the entries added while it is read.
  for (const { table, row } of needed) visit(row, idColumnOf(state, table));
  return needed;
}
