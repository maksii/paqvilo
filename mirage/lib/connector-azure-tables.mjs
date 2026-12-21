// Azure Table Storage managed connector actions. Account endpoints are identifiers only.
// https://learn.microsoft.com/en-us/connectors/azuretables/
import { validateTableConnection } from './connection-settings.mjs';
import { DataError } from './data-error.mjs';
import { parseODataExpression } from './odata-query.mjs';

const requestId = 'x-ms-client-request-id';
const keys = new Set(['PartitionKey', 'RowKey']);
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
const property = (name) =>
  /^[A-Za-z_]\w{0,254}$/.test(name) && !['__proto__', 'constructor', 'prototype'].includes(name);
const printable = (value) => typeof value === 'string' && value.isWellFormed() && !/\p{Cc}/u.test(value);
const keyPart = (value) => printable(value) && value.length <= 1024 && !/[\\/#?]/.test(value);
const etag = 'odata.etag';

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
function ordinal(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
function query(rows, p) {
  const filter = condition(p.$filter),
    project = projection(p.$select);
  const matches = Object.values(rows).filter((row) => filter(row));
  if (matches.length > 1000)
    throw new DataError('Table pagination is unavailable. Narrow the filter.', 501, 'NotImplemented');
  matches.sort((a, b) => ordinal(a.PartitionKey, b.PartitionKey) || ordinal(a.RowKey, b.RowKey));
  return { statusCode: 200, body: { value: matches.map(project) } };
}

function validValue(value) {
  if (typeof value === 'string') return value.isWellFormed() && value.length <= 32768;
  return typeof value === 'boolean' || Number.isFinite(value);
}
function assignProperties(row, entity) {
  if (!object(entity)) throw invalid();
  for (const [name, value] of Object.entries(entity)) {
    if (keys.has(name)) {
      if (value !== row[name]) throw invalid();
      continue;
    }
    if (!property(name) || name === 'Timestamp') throw invalid();
    if (value === null) continue;
    if (!validValue(value)) throw invalid();
    row[name] = value;
  }
}
function writeRow(store, op, rows, key, previous, p, identity) {
  const merge = op === 'MergeEntity_V2' || op === 'InsertMergeEntity_V2';
  const row = merge && previous ? { ...previous } : identity;
  assignProperties(row, p.entity);
  const earliest = previous ? Date.parse(previous.Timestamp) + 1 : 0;
  row.Timestamp = new Date(Math.max(store.clock.now(), earliest)).toISOString();
  row[etag] = 'W/"' + store.ids.uuid() + '"';
  if (Object.keys(row).length > 256 || Buffer.byteLength(JSON.stringify(row)) > 1048576)
    throw new DataError('Entity exceeds local Table Storage limits.', 400, 'EntityTooLarge');
  rows[key] = row;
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
  if (match !== '*' && match !== previous[etag])
    throw new DataError('The entity has changed.', 412, 'UpdateConditionNotSatisfied');
}
function pointAction(store, op, rows, p) {
  const { PartitionKey, RowKey } = (op === 'CreateEntity_V2' ? p.entity : p) ?? {};
  if (!keyPart(PartitionKey) || !keyPart(RowKey)) throw invalid();
  const key = JSON.stringify([PartitionKey, RowKey]);
  const previous = rows[key];
  precondition(op, previous, p['If-Match']);
  if (op === 'GetEntity_V2')
    return { statusCode: 200, headers: { ETag: previous[etag] }, body: projection(p.$select)(previous) };
  if (op === 'DeleteEntity_V2') {
    delete rows[key];
    return { statusCode: 204, body: null };
  }
  return writeRow(store, op, rows, key, previous, p, { PartitionKey, RowKey });
}
function act(store, binding, op, p) {
  const simulator = (store.state.simulator ??= {});
  const tables = (simulator.azureTables ??= {});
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
  return op === 'GetEntities_V2' ? query(current.rows, p) : pointAction(store, op, current.rows, p);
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
    return store.transact(
      () => {
        signal?.throwIfAborted();
        const response = act(store, binding, operationId, parameters);
        const id = parameters[requestId];
        if (id !== undefined) response.headers = { ...response.headers, [requestId]: id };
        return response;
      },
      { nested: true },
    );
  }
  return [{ id: capability.name, connectors: ['shared_azuretables'], operations, capability, invoke }];
}
