// The Table service REST operations over the entities the flow Tables connector uses (azure-table-store.mjs), entity group
// transactions included. https://learn.microsoft.com/rest/api/storageservices/table-service-rest-api
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { AzureStorageError, storageFailureOf } from './azure-storage-errors.mjs';
import { bodyOf, integerParameter, xml, xmlReply } from './azure-storage-http.mjs';
import {
  byKeys,
  checkEntity,
  deleteEntity,
  ETAG,
  rowId,
  typesOf,
  validKey,
  writeEntity,
} from './azure-table-store.mjs';
import { entityJson, parseEntity, readEntity, tableFilter } from './azure-table-values.mjs';

const MAX_ENTITY = 4 * 1024 * 1024; // a 1 MiB entity, escaped
const MAX_BATCH = 4 * 1024 * 1024;
const MAX_BATCH_OPERATIONS = 100;
// Header names inside a batch reply, which a client can read with their case.
const INNER_HEADERS = Object.freeze({
  etag: 'ETag',
  location: 'Location',
  dataserviceid: 'DataServiceId',
  'content-type': 'Content-Type',
  'preference-applied': 'Preference-Applied',
});
const PAGE = 1000;
const fail = (code, detail) => new AzureStorageError(code, detail);
const VALID_TABLE = /^[A-Za-z][A-Za-z0-9]{2,62}$/;

export const tableError = ({ code, message }, requestId) => ({
  headers: { 'content-type': 'application/json;odata=minimalmetadata;streaming=true;charset=utf-8' },
  body: JSON.stringify({
    'odata.error': {
      code,
      message: { lang: 'en-US', value: `${message}\nRequestId:${requestId}\nTime:${new Date().toISOString()}` },
    },
  }),
});

/** `Name`, `Name()`, `Tables('x')` or `Name(PartitionKey='a',RowKey='b')` → { name, id?, keys? }. */
function addressOf(segment) {
  const [match, name, inside] = /^([^()]*)(?:\((.*)\))?$/s.exec(segment) ?? [];
  if (!match) throw fail('InvalidUri');
  if (!inside) return { name };
  const text = "'((?:[^']|'')*)'";
  const unquote = (value) => value.replaceAll("''", "'");
  const table = new RegExp(`^${text}$`).exec(inside);
  if (table) return { name, id: unquote(table[1]) };
  const entity = new RegExp(String.raw`^PartitionKey=${text},\s*RowKey=${text}$`, 's').exec(inside);
  if (!entity) throw fail('InvalidUri');
  return { name, keys: { PartitionKey: unquote(entity[1]), RowKey: unquote(entity[2]) } };
}
// Continuation tokens as the service writes them: `1!<length>!<Base64 with - for =>`.
function encodeKey(value) {
  const text = Buffer.from(value).toString('base64').replaceAll('=', '-');
  return `1!${text.length}!${text}`;
}
function decodeKey(value) {
  if (!value) return '';
  const [, length, text] = /^1!(\d{1,5})!([A-Za-z0-9+/]*-{0,2})$/.exec(value) ?? [];
  if (text?.length !== Number(length)) throw fail('InvalidInput', 'The continuation token is not valid.');
  return Buffer.from(text.replaceAll('-', '='), 'base64').toString();
}
function checkKeys({ PartitionKey, RowKey }) {
  for (const key of [PartitionKey, RowKey]) {
    if (typeof key !== 'string') throw fail('InvalidInput');
    if (key.length > 512) throw fail('PropertyValueTooLarge');
    if (!validKey(key)) throw fail('OutOfRangeInput');
  }
}

function kindOf({ name, id, keys }) {
  if (name === 'Tables') return id === undefined ? 'tables' : 'table';
  return keys ? 'entity' : 'collection';
}

function batchParts(body) {
  const boundary = /boundary="?([^"\s;]+)/i.exec(body.slice(0, 1024))?.[1];
  if (!boundary) throw fail('InvalidInput', 'The local Table endpoint accepts a batch with one change set.');
  const parts = body.split(`--${boundary}`).slice(1, -1);
  if (!parts.length) throw fail('InvalidInput', 'A batch holds 1-100 operations.');
  return parts;
}

/** route(request) of the Table service; origin() is the endpoint's own address, for metadata links. */
export function tableRoutes({ store, origin }) {
  const tables = () => store.state.simulator?.azureTables ?? {};
  const keyOf = (account, table) => `${account}/${table.toLowerCase()}`;
  const find = (account, table) => {
    const key = keyOf(account, table);
    return Object.hasOwn(tables(), key) ? tables()[key] : null;
  };
  const existing = (account, table) => {
    const found = find(account, table);
    if (!found) throw fail('TableNotFound');
    return found;
  };
  const change = (fn) =>
    store.transact(
      () => {
        const simulator = (store.state.simulator ??= {});
        simulator.azureTables ??= {};
        return fn(simulator.azureTables);
      },
      { incremental: true, nested: true },
    );
  // odata=nometadata leaves out every annotation; full metadata is answered as minimal.
  const wantsMetadata = ({ headers }) => !/odata=nometadata/i.test(headers.accept ?? '');
  const json = (request, status, body, headers = {}) => {
    const metadata = wantsMetadata(request);
    return {
      status,
      headers: {
        'content-type': `application/json;odata=${metadata ? 'minimalmetadata' : 'nometadata'};streaming=true;charset=utf-8`,
        ...headers,
      },
      body: JSON.stringify(body),
    };
  };
  const context = (request, suffix) =>
    wantsMetadata(request) ? { 'odata.metadata': `${origin()}/${request.account}/$metadata#${suffix}` } : {};
  const noContent = ({ headers }) => /return-no-content/i.test(headers.prefer ?? '');
  const applied = (request) =>
    request.headers.prefer ? { 'preference-applied': noContent(request) ? 'return-no-content' : 'return-content' } : {};
  // --- Tables
  function listTables(request) {
    const { account, query } = request;
    const matches = tableFilter(query.get('$filter'));
    const names = Object.entries(tables())
      .filter(([key]) => key.startsWith(`${account}/`))
      .map(([, { TableName }]) => ({ TableName }))
      .filter((item) => matches(item, {}))
      .sort((a, b) => (a.TableName < b.TableName ? -1 : 1));
    const after = decodeKey(query.get('NextTableName') ?? ''),
      size = integerParameter(query, '$top', { min: 1, max: PAGE, fallback: PAGE });
    const rest = names.filter(({ TableName }) => TableName > after);
    const page = rest.slice(0, size);
    return json(
      request,
      200,
      { ...context(request, 'Tables'), value: page },
      rest.length > size ? { 'x-ms-continuation-NextTableName': encodeKey(page.at(-1).TableName) } : {},
    );
  }
  function createTable(request, _address, body) {
    const TableName = readEntity(body).TableName;
    if (typeof TableName !== 'string' || !VALID_TABLE.test(TableName) || TableName.toLowerCase() === 'tables')
      throw fail('InvalidResourceName');
    return change((all) => {
      const key = keyOf(request.account, TableName);
      if (Object.hasOwn(all, key)) throw fail('TableAlreadyExists');
      all[key] = { TableName, rows: {} };
      if (noContent(request)) return { status: 204, headers: applied(request) };
      return json(request, 201, { ...context(request, 'Tables/@Element'), TableName }, applied(request));
    });
  }
  const getTable = (request, { id }) =>
    json(request, 200, { ...context(request, 'Tables/@Element'), TableName: existing(request.account, id).TableName });
  const deleteTable = ({ account }, { id }) =>
    change((all) => {
      if (!find(account, id)) throw fail('ResourceNotFound');
      delete all[keyOf(account, id)];
      return { status: 204 };
    });

  // --- Entities. Each write is synchronous, so an entity group transaction runs its writes inside one store transaction.
  const selected = (query) => {
    const names = (query.get('$select') ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    return names.length && !names.includes('*') ? names : null;
  };
  function queryEntities(request, { name }) {
    const { account, query } = request,
      table = existing(account, name);
    const matches = tableFilter(query.get('$filter')),
      select = selected(query),
      metadata = wantsMetadata(request),
      size = integerParameter(query, '$top', { min: 1, max: PAGE, fallback: PAGE });
    const start = query.has('NextPartitionKey')
      ? { PartitionKey: decodeKey(query.get('NextPartitionKey')), RowKey: decodeKey(query.get('NextRowKey') ?? '') }
      : null;
    const rows = Object.values(table.rows)
      .filter((row) => (!start || byKeys(row, start) >= 0) && matches(row, typesOf(table, row)))
      .sort(byKeys);
    const next = rows[size];
    return json(
      request,
      200,
      {
        ...context(request, table.TableName),
        value: rows.slice(0, size).map((row) => entityJson(table, row, { select, metadata })),
      },
      next
        ? {
            'x-ms-continuation-NextPartitionKey': encodeKey(next.PartitionKey),
            'x-ms-continuation-NextRowKey': encodeKey(next.RowKey),
          }
        : {},
    );
  }
  function getEntity(request, { name, keys }) {
    const table = existing(request.account, name),
      row = table.rows[rowId(keys.PartitionKey, keys.RowKey)];
    checkEntity(row);
    const entity = entityJson(table, row, { select: selected(request.query), metadata: wantsMetadata(request) });
    return json(request, 200, { ...context(request, `${table.TableName}/@Element`), ...entity }, { etag: row[ETAG] });
  }
  function insertEntity(request, { name }, body) {
    const table = existing(request.account, name),
      entity = readEntity(body);
    const { PartitionKey, RowKey } = entity;
    if (PartitionKey === undefined || RowKey === undefined) throw fail('PropertiesNeedValue');
    checkKeys(entity);
    const { values, types } = parseEntity(entity);
    if (Object.hasOwn(table.rows, rowId(PartitionKey, RowKey))) throw fail('EntityAlreadyExists');
    const row = writeEntity(store, table, { identity: { PartitionKey, RowKey }, values, types });
    const headers = { etag: row[ETAG], ...applied(request) };
    if (noContent(request)) {
      const literal = (key) => `'${encodeURIComponent(key.replaceAll("'", "''"))}'`;
      const location = `${origin()}/${request.account}/${table.TableName}(PartitionKey=${literal(PartitionKey)},RowKey=${literal(RowKey)})`;
      return { status: 204, headers: { ...headers, location, dataserviceid: location } };
    }
    const reply = entityJson(table, row, { metadata: wantsMetadata(request) });
    return json(request, 201, { ...context(request, `${table.TableName}/@Element`), ...reply }, headers);
  }
  const write =
    (merge) =>
    (request, { name, keys }, body) => {
      const table = existing(request.account, name),
        expected = request.headers['if-match'],
        entity = readEntity(body);
      checkKeys(keys);
      for (const key of ['PartitionKey', 'RowKey'])
        if (entity[key] !== undefined && entity[key] !== keys[key]) throw fail('InvalidInput');
      // Without If-Match this is an insert-or-merge or insert-or-replace.
      if (expected !== undefined) checkEntity(table.rows[rowId(keys.PartitionKey, keys.RowKey)], expected);
      const row = writeEntity(store, table, { identity: keys, ...parseEntity(entity), merge });
      return { status: 204, headers: { etag: row[ETAG] } };
    };
  function removeEntity(request, { name, keys }) {
    const table = existing(request.account, name),
      id = rowId(keys.PartitionKey, keys.RowKey);
    if (request.headers['if-match'] === undefined) throw fail('MissingRequiredHeader', 'If-Match is required.');
    checkEntity(table.rows[id], request.headers['if-match']);
    deleteEntity(table, id);
    return { status: 204 };
  }
  // Upserts need both permissions, as the caller cannot tell which of the two happens.
  const writeNeeds = ({ headers }) => (headers['if-match'] === undefined ? 'au' : 'u');
  const entityWrites = {
    'POST collection': { needs: () => 'a', run: insertEntity },
    'PUT entity': { needs: writeNeeds, run: write(false) },
    'PATCH entity': { needs: writeNeeds, run: write(true) },
    'MERGE entity': { needs: writeNeeds, run: write(true) },
    'DELETE entity': { needs: () => 'd', run: removeEntity },
  };
  const allow = (granted, needs) => {
    if (granted !== null && [...needs].some((letter) => !granted.includes(letter)))
      throw fail('AuthorizationPermissionMismatch');
  };

  // --- Entity group transactions
  /** Runs a change set in the open transaction; at(index) hears which operation is running. */
  function runGroup(request, parts, { granted, at }) {
    const rows = new Set(),
      only = request.query.get('tn');
    let group = null;
    if (parts.length > MAX_BATCH_OPERATIONS) {
      at(MAX_BATCH_OPERATIONS - 1); // the operation the service names
      throw fail('InvalidInput');
    }
    const operations = parts.map((part, index) => {
      at(index);
      const item = batchOperation(request, part);
      const { address, operation } = item,
        table = address.name.toLowerCase();
      allow(granted, operation.needs(item.request));
      if (only !== null && table !== only.toLowerCase()) throw fail('AuthorizationPermissionMismatch');
      const { PartitionKey, RowKey } = address.keys ?? readEntity(item.body);
      group ??= `${table}/${PartitionKey}`;
      if (group !== `${table}/${PartitionKey}`) throw fail('CommandsInBatchActOnDifferentPartitions');
      if (rows.has(RowKey)) throw fail('InvalidDuplicateRow');
      rows.add(RowKey);
      return item;
    });
    return operations.map((item, index) => {
      at(index);
      return item.operation.run(item.request, item.address, item.body);
    });
  }
  function batchOperation(request, part) {
    const [, inner = ''] = splitHead(part);
    const [head, body = ''] = splitHead(inner);
    const [line, ...lines] = head.split(/\r?\n/);
    const [, method, target] = /^([A-Z]+) (\S+) HTTP\/1\.1$/.exec(line) ?? [];
    if (!method) throw fail('InvalidInput', 'A batch operation is not a valid HTTP request.');
    const url = new URL(target, 'http://127.0.0.1');
    const [account, segment = ''] = url.pathname.slice(1).split('/').map(decodeURIComponent);
    if (account !== request.account) throw fail('InvalidInput');
    const headers = Object.fromEntries(
      lines.map((text) => {
        const at = text.indexOf(':');
        return [text.slice(0, at).trim().toLowerCase(), text.slice(at + 1).trim()];
      }),
    );
    const address = addressOf(segment);
    const operation = entityWrites[`${method} ${address.keys ? 'entity' : 'collection'}`];
    if (!operation) throw fail('NotImplemented', 'A batch holds entity writes only.');
    return { request: { ...request, headers, query: url.searchParams }, address, body: body.trimEnd(), operation };
  }
  // The batch itself always answers 202. A failure is its only inner reply, and nothing of the change set is kept.
  async function runBatch(request, body, granted) {
    const parts = batchParts(body);
    let index = 0;
    const at = (position) => {
      index = position;
    };
    try {
      return batchReply(await change(() => runGroup(request, parts, { granted, at })));
    } catch (error) {
      const failure = storageFailureOf(error);
      if (failure.status === 500) throw error;
      // The SDK reads the failed operation's position from the front of the message.
      const reply = tableError({ ...failure, message: `${index}:${failure.message}` }, randomUUID());
      return batchReply([{ status: failure.status, ...reply }]);
    }
  }
  function batchReply(replies) {
    const batch = `batchresponse_${randomUUID()}`,
      changes = `changesetresponse_${randomUUID()}`;
    const parts = replies.map(({ status, headers = {}, body = '' }) =>
      [
        `--${changes}`,
        'Content-Type: application/http',
        'Content-Transfer-Encoding: binary',
        '',
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}`,
        ...Object.entries(headers).map(([name, value]) => `${INNER_HEADERS[name] ?? name}: ${value}`),
        '',
        body,
      ].join('\r\n'),
    );
    const head = [`--${batch}`, `Content-Type: multipart/mixed; boundary=${changes}`, '', ''].join('\r\n');
    return {
      status: 202,
      headers: { 'content-type': `multipart/mixed; boundary=${batch}` },
      body: `${head}${parts.join('\r\n')}\r\n--${changes}--\r\n--${batch}--\r\n`,
    };
  }

  // Operations by `<method> <kind>`: { type: SAS resource type, needs(request), run(request, address, body) }.
  const operations = {
    'GET tables': { type: 'c', needs: () => 'l', run: listTables },
    'POST tables': { type: 'c', needs: () => 'c', run: createTable },
    'GET table': { type: 'c', needs: () => 'l', run: getTable },
    'DELETE table': { type: 'c', needs: () => 'd', run: deleteTable },
    'GET collection': { type: 'o', needs: () => 'r', run: queryEntities },
    'GET entity': { type: 'o', needs: () => 'r', run: getEntity },
    ...Object.fromEntries(
      Object.entries(entityWrites).map(([id, { needs, run }]) => [
        id,
        { type: 'o', needs, run: (...args) => change(() => run(...args)) },
      ]),
    ),
  };

  return function route(request) {
    const { query, path, headers } = request;
    const segment = path.join('/');
    if (segment === '$batch')
      return {
        access: { type: 'o', permission: 'raud', table: query.get('tn') ?? '' },
        run: async (req, granted) => runBatch(request, (await bodyOf(req, MAX_BATCH)).toString('utf8'), granted),
      };
    if (!segment && query.get('comp') === 'properties' && request.method === 'GET')
      return {
        access: { type: 's', permission: 'r' },
        run: () => xmlReply(200, xml('StorageServiceProperties', [xml('Cors', [])])),
      };
    // A POST may name the real method, for clients that cannot send MERGE.
    const method = (request.method === 'POST' && headers['x-http-method']) || request.method;
    const address = addressOf(segment),
      id = `${method} ${kindOf(address)}`;
    const operation = segment && !query.has('comp') && Object.hasOwn(operations, id) ? operations[id] : null;
    const needs = operation?.needs(request) ?? 'r';
    return {
      access: { type: operation?.type ?? 'o', permission: needs, table: address.name },
      async run(req, granted) {
        if (!operation) throw fail('NotImplemented', `The local Table endpoint does not support ${id}.`);
        allow(granted, needs);
        return operation.run(request, address, (await bodyOf(req, MAX_ENTITY)).toString('utf8'));
      },
    };
  };
}
function splitHead(text) {
  const match = /\r?\n\r?\n/.exec(text);
  return match
    ? [text.slice(0, match.index).trim(), text.slice(match.index + match[0].length).trimStart()]
    : [text.trim()];
}
