// Azure Table Storage managed connector actions. Account endpoints are identifiers only.
// https://learn.microsoft.com/en-us/connectors/azuretables/
import {
  byKeys,
  checkEntity,
  deleteEntity,
  ETAG as etag,
  KEYS as keys,
  printable,
  rowId,
  validKey as keyPart,
  validProperty as property,
  validValue,
  writeEntity,
} from './azure-table-store.mjs';
import { validateTableConnection } from './connection-settings.mjs';
import { DataError } from './data-error.mjs';
import { parseODataExpression } from './odata-query.mjs';
import { cloneStateData } from './state-clone.mjs';

const requestId = 'x-ms-client-request-id';
const point = ['tableName', ...keys];
const write = [...point, 'entity'];
const fields = new Map([
  ['CreateTable_V2', ['TableName']],
  ['GetTable_V2', ['tableName']],
  ['GetTables_V2', []],
  ['DeleteTable_V2', ['tableName']],
  ['GetEntities_V2', ['tableName', '$filter', '$select']],
  ['GetEntity_V2', [...point, '$select']],
  ['CreateEntity_V2', ['tableName', 'entity']],
  ['DeleteEntity_V2', [...point, 'If-Match']],
  ['MergeEntity_V2', [...write, 'If-Match']],
  ['ReplaceEntity_V2', [...write, 'If-Match']],
  ['InsertMergeEntity_V2', write],
  ['InsertReplaceEntity_V2', write],
]);
const invalid = () => new DataError('Invalid Table Storage action parameters.');
const unsupported = () => new DataError('Unsupported Table Storage query.', 501, 'NotImplemented');
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

function checkScope(binding, op, p) {
  const allowed = fields.get(op);
  if (
    !allowed ||
    !object(p) ||
    Object.keys(p).some((k) => k !== 'storageAccountName' && k !== requestId && !allowed.includes(k))
  )
    throw invalid();
  if (p[requestId] !== undefined && (!printable(p[requestId]) || p[requestId].length > 1024)) throw invalid();
  if (!binding.accounts.includes(p.storageAccountName))
    throw new DataError('Account outside the local table connection.', 403, 'PermissionDenied');
  if (op === 'GetTables_V2') return;
  const table = op === 'CreateTable_V2' ? p.TableName : p.tableName;
  if (typeof table !== 'string' || table.toLowerCase() !== binding.table)
    throw new DataError('Table outside the local connection.', 403, 'PermissionDenied');
}

const operator = new Map([
  ['eq', (a, b) => a === b],
  ['ne', (a, b) => a !== b],
  ['lt', (a, b) => a < b],
  ['le', (a, b) => a <= b],
  ['gt', (a, b) => a > b],
  ['ge', (a, b) => a >= b],
]);
function comparison({ type, left, right, op }) {
  const compare = operator.get(op);
  if (type !== 'compare' || !compare || left.type !== 'path' || left.segments.length !== 1) throw unsupported();
  const [column] = left.segments;
  if (!property(column) || right.type !== 'literal' || !['string', 'boolean', 'number'].includes(right.kind))
    throw unsupported();
  return (row) =>
    Object.hasOwn(row, column) && typeof row[column] === typeof right.value && compare(row[column], right.value);
}
function condition(source) {
  if (source === undefined) return () => true;
  let count = 0;
  function compile(node) {
    if (node.type === 'not') {
      const inner = compile(node.operand);
      return (row) => !inner(row);
    }
    if (node.type === 'and' || node.type === 'or') {
      const a = compile(node.left),
        b = compile(node.right);
      return node.type === 'and' ? (row) => a(row) && b(row) : (row) => a(row) || b(row);
    }
    if (++count > 15) throw unsupported();
    return comparison(node);
  }
  if (typeof source !== 'string' || !source.trim()) throw unsupported();
  try {
    return compile(parseODataExpression(source));
  } catch {
    throw unsupported();
  }
}
function projection(select) {
  if (select === undefined) return (row) => ({ ...row });
  if (typeof select !== 'string' || select.length > 65536) throw unsupported();
  const columns = select.split(',').map((name) => name.trim());
  if (columns.length > 255 || !columns.every(property)) throw unsupported();
  return (row) =>
    Object.fromEntries([...columns, etag].filter((name) => Object.hasOwn(row, name)).map((name) => [name, row[name]]));
}
function query(rows, p) {
  const filter = condition(p.$filter),
    project = projection(p.$select);
  const matches = Object.values(rows).filter((row) => filter(row));
  if (matches.length > 1000)
    throw new DataError('Table pagination is unavailable. Narrow the filter.', 501, 'NotImplemented');
  matches.sort(byKeys);
  return { statusCode: 200, body: { value: matches.map(project) } };
}

function entityValues(identity, entity) {
  if (!object(entity)) throw invalid();
  const values = {};
  for (const [name, value] of Object.entries(entity)) {
    if (keys.has(name)) {
      if (value !== identity[name]) throw invalid();
      continue;
    }
    if (!property(name) || name === 'Timestamp') throw invalid();
    if (value === null) continue;
    if (!validValue(value)) throw invalid();
    values[name] = value;
  }
  return values;
}
function writeRow(store, op, table, p, identity) {
  const merge = op === 'MergeEntity_V2' || op === 'InsertMergeEntity_V2';
  const row = writeEntity(store, table, { identity, values: entityValues(identity, p.entity), merge });
  const headers = { ETag: row[etag] };
  return op === 'CreateEntity_V2'
    ? { statusCode: 201, headers, body: { ...row } }
    : { statusCode: 204, headers, body: null };
}
function precondition(op, previous, match) {
  if (!previous && !['CreateEntity_V2', 'InsertMergeEntity_V2', 'InsertReplaceEntity_V2'].includes(op))
    throw new DataError('Entity not found.', 404, 'ResourceNotFound');
  if (previous && op === 'CreateEntity_V2') throw new DataError('Entity already exists.', 409, 'EntityAlreadyExists');
  if (match === undefined && !['MergeEntity_V2', 'ReplaceEntity_V2'].includes(op)) return;
  if (typeof match !== 'string' || !match) throw invalid();
  checkEntity(previous, match);
}
function pointAction(store, op, table, p) {
  const { PartitionKey, RowKey } = (op === 'CreateEntity_V2' ? p.entity : p) ?? {};
  if (!keyPart(PartitionKey) || !keyPart(RowKey)) throw invalid();
  const key = rowId(PartitionKey, RowKey);
  const previous = table.rows[key];
  precondition(op, previous, p['If-Match']);
  if (op === 'GetEntity_V2')
    return { statusCode: 200, headers: { ETag: previous[etag] }, body: projection(p.$select)(previous) };
  if (op === 'DeleteEntity_V2') {
    deleteEntity(table, key);
    return { statusCode: 204, body: null };
  }
  return writeRow(store, op, table, p, { PartitionKey, RowKey });
}
const READS = new Set(['GetTables_V2', 'GetTable_V2', 'GetEntities_V2', 'GetEntity_V2']);
function tablesOf(store, op) {
  if (READS.has(op)) return store.state.simulator?.azureTables ?? {};
  const simulator = (store.state.simulator ??= {});
  simulator.azureTables ??= {};
  return simulator.azureTables;
}
function act(store, binding, op, p) {
  const tables = tablesOf(store, op);
  const current = tables[binding.key];
  const TableName = current?.TableName ?? p.TableName;
  const metadata = { TableName, 'odata.id': binding.endpoint + "/Tables('" + TableName + "')" };
  if (op === 'GetTables_V2') return { statusCode: 200, body: { value: current ? [metadata] : [] } };
  if (op === 'CreateTable_V2') {
    if (current) throw new DataError('Table already exists.', 409, 'TableAlreadyExists');
    tables[binding.key] = { TableName, rows: {} };
    return { statusCode: 201, body: metadata };
  }
  if (!current) throw new DataError('Table not found.', 404, 'TableNotFound');
  if (op === 'GetTable_V2') return { statusCode: 200, body: metadata };
  if (op === 'DeleteTable_V2') {
    delete tables[binding.key];
    return { statusCode: 204, body: null };
  }
  return op === 'GetEntities_V2' ? query(current.rows, p) : pointAction(store, op, current, p);
}

function tableBindings(connections) {
  const entries = new Map();
  for (const [id, entry] of Object.entries(connections ?? {})) {
    if (entry?.provider !== 'azure-tables') continue;
    validateTableConnection(entry, 'connection');
    const { account, table } = entry.settings.parameters;
    const endpoint = 'https://' + account + '.table.core.windows.net';
    entries.set(id, {
      table: table.toLowerCase(),
      key: account + '/' + table.toLowerCase(),
      endpoint,
      accounts: [account, endpoint, endpoint + '/'],
    });
  }
  return entries;
}
export function azureTableConnectors(connections, store) {
  const bindings = tableBindings(connections);
  if (bindings.size === 0) return [];
  const operations = [...fields.keys()];
  const capability = {
    name: 'azure-tables',
    version: 1,
    kind: 'provider',
    level: 'behaviour',
    operations: [
      ...operations.map((name) => ({ name, level: 'behaviour' })),
      { name: 'nativeTableParity', level: 'contract' },
    ],
    requires: ['store'],
    principal: 'none',
    stateOwner: 'state:simulator.azureTables',
    lifecycle: 'per-call',
  };
  async function invoke({ operationId, parameters }, { connectionId, signal }) {
    const binding = bindings.get(connectionId);
    if (!binding) throw new DataError('A local table connection is required.', 409, 'ConnectionNotBound');
    if (!store?.transact) throw new DataError('A local store is required.', 503, 'ProviderUnavailable');
    checkScope(binding, operationId, parameters);
    signal?.throwIfAborted();
    const call = () => {
      signal?.throwIfAborted();
      const response = act(store, binding, operationId, parameters);
      const id = parameters[requestId];
      if (id !== undefined) response.headers = { ...response.headers, [requestId]: id };
      return response;
    };
    // Table Storage takes no part in the transaction of the flow's Dataverse rows.
    return READS.has(operationId) ? cloneStateData(await store.serviceRead(call)) : store.serviceTransact(call);
  }
  return [{ id: capability.name, connectors: ['shared_azuretables'], operations, capability, invoke }];
}
