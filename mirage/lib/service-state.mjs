/**
 * The part of the state that belongs to the local Azure services: Blob, Queue and Table Storage and the local Service Bus,
 * and the OAuth tokens of the connections: an authorization server does not take a refresh back when a flow run fails.
 * These services take no part in a Dataverse transaction. Their writes have a queue of their own
 * (DataStore#serviceTransact), so one commits while a transaction waits, for example for the service that writes. This
 * module names the part and says how a transaction that ends later is put on what was committed meanwhile.
 */
import { DataError } from './data-error.mjs';
import { privateRecordEqual } from './record-clone.mjs';
import { cloneStateData } from './state-clone.mjs';

export const QUEUE_MESSAGE_TABLE = 'paqvilo_queuemessage';
export const QUEUE_SEQUENCE_TABLE = 'paqvilo_queuesequence';
export const QUEUE_SESSION_TABLE = 'paqvilo_queuesession';
export const QUEUE_RULE_TABLE = 'paqvilo_queuerule';
export const DEAD_LETTER_SUFFIX = '/$deadletterqueue';
const TABLES = [QUEUE_MESSAGE_TABLE, QUEUE_SEQUENCE_TABLE, QUEUE_SESSION_TABLE, QUEUE_RULE_TABLE];
const SIMULATOR_MEMBERS = ['azureBlobs', 'azureQueues', 'azureQueueMetadata', 'azureTables', 'connectionTokens'];

const conflict = () =>
  new DataError(
    'A local Azure service changed the same message, session or entry while this transaction ran. Nothing of the transaction was saved.',
    409,
    'StateConflict',
  );
const same = (left, right) => left === right || privateRecordEqual(left, right);
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function without(container, names) {
  if (!plain(container)) return container;
  const rest = { ...container };
  for (const name of names) delete rest[name];
  return rest;
}
function put(container, name, value) {
  if (value === undefined) delete container[name];
  else container[name] = value;
}
/** `container` with its members in the order of `source`; the ones that `source` does not have follow. */
function inOrderOf(source, container) {
  const kept = Object.keys(source ?? {}).filter((name) => Object.hasOwn(container, name));
  return { ...Object.fromEntries(kept.map((name) => [name, container[name]])), ...container };
}

/** `state` without the part of the services. Its members are shared, so the result is only read. */
export function withoutServices(state) {
  const rest = { ...state, tables: without(state.tables, TABLES), mappings: without(state.mappings, TABLES) };
  if (!Object.hasOwn(state, 'mappings')) delete rest.mappings;
  const simulator = without(state.simulator, SIMULATOR_MEMBERS);
  // A service may have made the section: without its own members there is none.
  if (simulator && Object.keys(simulator).length) rest.simulator = simulator;
  else delete rest.simulator;
  return rest;
}

/**
 * One value of the services after a transaction that began on `base`, holds `pending` and commits on `committed`.
 * What one side left alone is the other's. A transaction that replaced the state (a reset, an import, a preset) decides.
 */
function merged(base, pending, committed, replaced) {
  if (same(pending, base)) return committed;
  if (replaced || same(committed, base) || same(pending, committed)) return pending;
  if (!plain(pending) || !plain(committed) || (base !== undefined && !plain(base))) throw conflict();
  const result = { ...committed };
  for (const name of new Set([...Object.keys(base ?? {}), ...Object.keys(pending)]))
    put(result, name, merged(base?.[name], pending[name], committed[name], false));
  return result;
}

// ---- Service Bus rows. A synchronous step's post joins its transaction, so both sides can have changed the tables.
const rowsOf = (state, table) => state.tables?.[table] ?? [];
const rowKey = (table) => (row) => row[table + 'id'];
const mainEntity = (entity) =>
  entity.endsWith(DEAD_LETTER_SUFFIX) ? entity.slice(0, -DEAD_LETTER_SUFFIX.length) : entity;
/** The last sequence number an entity gave out: its counter, else the highest number its messages hold. */
function lastNumber(state, entity) {
  const counter = rowsOf(state, QUEUE_SEQUENCE_TABLE).find((row) => row.entity === entity);
  if (counter) return counter.sequencenumber;
  return rowsOf(state, QUEUE_MESSAGE_TABLE).reduce(
    (last, row) => (mainEntity(row.entity) === entity ? Math.max(last, row.sequencenumber) : last),
    0,
  );
}

/** Puts the rows a transaction added, changed or removed in `table` on the committed ones. */
function mergedRows(table, { base, pending, committed }, { adjust = (row) => row, clashes }) {
  const key = rowKey(table),
    byKey = (state) => new Map([...rowsOf(state, table)].map((row) => [key(row), row])),
    before = byKey(base),
    after = byKey(pending),
    rows = cloneStateData(rowsOf(committed, table), { forkTables: true });
  const added = [...byKey(committed).values()].filter((row) => !before.has(key(row)));
  for (const [id, previous] of before) {
    const row = after.get(id);
    if (row && same(row, previous)) continue;
    const index = rows.findIndex((item) => key(item) === id);
    if (index < 0 || !same(rows[index], previous)) throw conflict();
    if (row) rows[index] = adjust(cloneStateData(row), previous);
    else rows.splice(index, 1);
  }
  for (const [id, row] of after)
    if (!before.has(id) && !added.some((other) => clashes(row, other))) rows.push(adjust(cloneStateData(row), null));
  return rows;
}

function mergedBus(states) {
  const { base, pending, committed } = states;
  const shifts = new Map();
  // Both sides counted on from the same number: the transaction's numbers follow the committed ones.
  const shiftOf = (entity) => {
    if (!shifts.has(entity)) shifts.set(entity, lastNumber(committed, entity) - lastNumber(base, entity));
    return shifts.get(entity);
  };
  const renumbered = (row, previous) => {
    const entity = mainEntity(row.entity),
      topic = entity.split('/subscriptions/')[0];
    if (row.sequencenumber !== previous?.sequencenumber) row.sequencenumber += shiftOf(entity);
    if (row.enqueuesequencenumber != null && row.enqueuesequencenumber !== previous?.enqueuesequencenumber)
      row.enqueuesequencenumber += shiftOf(topic);
    return row;
  };
  // The entity holds the message already: duplicate detection, as at a send.
  const repeated = (row, other) =>
    row.messageid === other.messageid && mainEntity(row.entity) === mainEntity(other.entity);
  const taken = (natural) => (row, other) => {
    if (natural(row) === natural(other)) throw conflict();
    return false;
  };
  const messages = mergedRows(QUEUE_MESSAGE_TABLE, states, { adjust: renumbered, clashes: repeated });
  const counters = cloneStateData([...rowsOf(committed, QUEUE_SEQUENCE_TABLE)]);
  for (const row of rowsOf(pending, QUEUE_SEQUENCE_TABLE)) {
    const { entity } = row,
      sequencenumber = lastNumber(pending, entity) + shiftOf(entity),
      counter = counters.find((item) => item.entity === entity);
    if (counter) counter.sequencenumber = sequencenumber;
    else counters.push({ ...cloneStateData(row), sequencenumber });
  }
  const sessionOf = (row) => JSON.stringify([row.entity, row.sessionid]);
  return {
    [QUEUE_MESSAGE_TABLE]: messages,
    [QUEUE_SEQUENCE_TABLE]: counters,
    [QUEUE_SESSION_TABLE]: mergedRows(QUEUE_SESSION_TABLE, states, { clashes: taken(sessionOf) }),
    [QUEUE_RULE_TABLE]: mergedRows(QUEUE_RULE_TABLE, states, { clashes: taken((row) => row.entity) }),
  };
}

function busTables(states, replaced) {
  const { base, pending, committed } = states,
    unchanged = (left, right) => TABLES.every((table) => same(left.tables?.[table], right.tables?.[table]));
  let source;
  if (unchanged(pending, base)) source = committed.tables;
  else if (replaced || unchanged(committed, base)) source = pending.tables;
  else source = mergedBus(states);
  return Object.fromEntries(TABLES.map((table) => [table, source?.[table]]));
}

/**
 * `rest` (a state without the services) with the part of the services that a transaction leaves: `base` is what it
 * began on, `pending` what it made of it, `committed` the current state. The result shares members with all of them: only
 * a fork or a copy of it may be changed.
 */
export function withServices(rest, { base, pending, committed, replaced = false }) {
  const result = { ...rest, tables: { ...rest.tables }, mappings: { ...rest.mappings } };
  if (pending.simulator || committed.simulator) result.simulator = { ...rest.simulator };
  for (const name of SIMULATOR_MEMBERS) {
    const value = merged(base.simulator?.[name], pending.simulator?.[name], committed.simulator?.[name], replaced);
    if (value !== undefined) result.simulator[name] = value;
  }
  for (const [table, rows] of Object.entries(busTables({ base, pending, committed }, replaced))) {
    put(result.tables, table, rows);
    put(
      result.mappings,
      table,
      merged(base.mappings?.[table], pending.mappings?.[table], committed.mappings?.[table], replaced),
    );
  }
  // A merge is no change of the schema: the metadata version and the simulation levels read the mappings in their order.
  result.mappings = inOrderOf(committed.mappings, result.mappings);
  return result;
}
