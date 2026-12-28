// How many rows each local table holds and about how many bytes they take as JSON, for the runtime status and the
// bootstrap report. Large tables are sampled and a stored paged table is never read in full.
import { pagedRecordsOf } from './record-tables.mjs';
import { recordDescriptorOf } from './record-state.mjs';

const SAMPLED_ROWS = 100;
const STATUS_TABLES = 20;

/** Bytes of `count` rows as JSON: exact up to SAMPLED_ROWS, else extrapolated from evenly spaced rows. */
function approximateBytes(count, rowAt) {
  const sampled = Math.min(count, SAMPLED_ROWS);
  let bytes = 0;
  for (let index = 0; index < sampled; index++)
    bytes += Buffer.byteLength(JSON.stringify(rowAt(Math.floor((index * count) / sampled))) ?? '');
  return sampled ? Math.round((bytes / sampled) * count) : 0;
}

/** Rows and compressed bytes of each page file the stored tables use: one file can hold pages of several tables. */
function pageFiles(descriptors) {
  const files = new Map();
  for (const { records, files: used } of descriptors)
    for (const { name, prefix } of used) {
      const file = files.get(name) ?? { rows: 0, bytes: 0 };
      files.set(name, { rows: file.rows + records, bytes: Math.max(file.bytes, prefix.bytes) });
    }
  return files;
}

function tableSize(rows, files) {
  // A paged table of a state file read without its pages: its descriptor counts the rows, and each page file counts
  // toward its tables by their rows.
  const stored = recordDescriptorOf(rows);
  if (stored) {
    const share = ({ name }) => (files.get(name).bytes * stored.records) / (files.get(name).rows || 1);
    return {
      rows: stored.records,
      approximateBytes: Math.round(stored.files.reduce((total, file) => total + share(file), 0)),
      paged: true,
      compressed: true,
    };
  }
  const paged = pagedRecordsOf(rows);
  if (paged)
    return {
      rows: paged.present,
      approximateBytes: approximateBytes(paged.length, (index) => paged.raw(index)),
      paged: true,
    };
  return { rows: rows.length, approximateBytes: approximateBytes(rows.length, (index) => rows[index]), paged: false };
}

/** `{ rows, approximateBytes, inMemoryBytes, tables }`, largest table first. Paged tables are outside `inMemoryBytes`. */
export function tableSizes(stateTables = {}) {
  const files = pageFiles(
    Object.values(stateTables)
      .map((table) => recordDescriptorOf(table))
      .filter(Boolean),
  );
  const tables = Object.entries(stateTables)
    .map(([logicalName, rows]) => ({ logicalName, ...tableSize(rows, files) }))
    .filter((table) => table.rows)
    .sort((a, b) => b.approximateBytes - a.approximateBytes || (a.logicalName < b.logicalName ? -1 : 1));
  const total = (items, key) => items.reduce((sum, item) => sum + item[key], 0);
  return {
    rows: total(tables, 'rows'),
    approximateBytes: total(tables, 'approximateBytes'),
    inMemoryBytes: total(
      tables.filter((table) => !table.paged),
      'approximateBytes',
    ),
    tables,
  };
}

/** The bounded form for the runtime status: the totals, the number of tables with rows and the largest of them. */
export function largestTables(stateTables) {
  const { tables, ...totals } = tableSizes(stateTables);
  return { ...totals, tableCount: tables.length, largest: tables.slice(0, STATUS_TABLES) };
}
