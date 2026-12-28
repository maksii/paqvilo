// Table Storage entities in simulator.azureTables, shared by the flow Tables connector and the local Table endpoint. A row
// holds plain JSON values, as the connector returns them; the EDM types a JSON value cannot show (Int64, Double, DateTime,
// Guid, Binary) that an SDK client sent are kept beside the rows in `types`.
import { DataError } from './data-error.mjs';

export const ETAG = 'odata.etag';
export const KEYS = new Set(['PartitionKey', 'RowKey']);
export const validProperty = (name) =>
  /^[A-Za-z_]\w{0,254}$/.test(name) && !['__proto__', 'constructor', 'prototype'].includes(name);
export const printable = (value) => typeof value === 'string' && value.isWellFormed() && !/\p{Cc}/u.test(value);
export const validKey = (value) => printable(value) && value.length <= 1024 && !/[\\/#?]/.test(value);
export const validValue = (value) => {
  if (typeof value === 'string') return value.isWellFormed() && value.length <= 32768;
  return typeof value === 'boolean' || Number.isFinite(value);
};
export const rowId = (PartitionKey, RowKey) => JSON.stringify([PartitionKey, RowKey]);

function ordinal(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
export const byKeys = (a, b) => ordinal(a.PartitionKey, b.PartitionKey) || ordinal(a.RowKey, b.RowKey);
export const typesOf = (table, row) => table.types?.[rowId(row.PartitionKey, row.RowKey)] ?? {};

const TICK = /^(.*?)(?:\.(\d{1,7}))?Z$/;
/** A time in the 100 ns form the service writes (seven decimals), always later than the table's previous one: the ETag is
 * made from it, so no two versions of an entity share one even when the clock stands still. */
function nextStamp(table, now) {
  const iso = (ticks) =>
    new Date(Number(ticks / 10_000n)).toISOString().replace('Z', `${String(ticks % 10_000n).padStart(4, '0')}Z`);
  const [, seconds, fraction = ''] = TICK.exec(table.stamp ?? '1970-01-01T00:00:00Z');
  const last = BigInt(Date.parse(`${seconds}Z`)) * 10_000n + BigInt(fraction.padEnd(7, '0'));
  const current = BigInt(now) * 10_000n;
  table.stamp = iso(current > last ? current : last + 1n);
  return table.stamp;
}

/** Writes identity plus values (validated by the caller) with a new ETag and Timestamp; merge keeps the other properties. */
export function writeEntity(store, table, { identity, values, types = {}, merge = false }) {
  const id = rowId(identity.PartitionKey, identity.RowKey),
    previous = table.rows[id];
  const row = merge && previous ? { ...previous } : { ...identity };
  const kept = merge ? { ...table.types?.[id] } : {};
  for (const [name, value] of Object.entries(values)) {
    row[name] = value;
    delete kept[name];
  }
  Object.assign(kept, types);
  row.Timestamp = nextStamp(table, store.clock.now());
  row[ETAG] = `W/"datetime'${encodeURIComponent(row.Timestamp)}'"`;
  if (Object.keys(row).length > 256 || Buffer.byteLength(JSON.stringify(row)) > 1048576)
    throw new DataError('Entity exceeds local Table Storage limits.', 400, 'EntityTooLarge');
  table.rows[id] = row;
  if (table.types) delete table.types[id];
  if (Object.keys(kept).length) {
    table.types ??= {};
    table.types[id] = kept;
  }
  return row;
}
export function deleteEntity(table, id) {
  delete table.rows[id];
  if (table.types) delete table.types[id];
}
/** expected: an If-Match value, or undefined when the operation takes none. */
export function checkEntity(previous, expected) {
  if (!previous) throw new DataError('Entity not found.', 404, 'ResourceNotFound');
  if (expected !== undefined && expected !== '*' && expected !== previous[ETAG])
    throw new DataError('The entity has changed.', 412, 'UpdateConditionNotSatisfied');
}
