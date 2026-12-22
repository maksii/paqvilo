// @test-kind contract: the local Table endpoint's REST contract (https://learn.microsoft.com/rest/api/storageservices/table-service-rest-api) over synthetic entities shared with the flow Tables connector.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { startEndpoints } from './support/azure-endpoints.mjs';

const JSON_TYPE = { 'content-type': 'application/json', accept: 'application/json;odata=minimalmetadata' };
const QUIET = { ...JSON_TYPE, prefer: 'return-no-content' };
async function withTable(t, options) {
  const { table, ...rest } = await startEndpoints(t, options);
  const call = (method, path, body, headers = JSON_TYPE) =>
    table(method, path, {
      headers,
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  assert.equal((await call('POST', '/Tables', { TableName: 'Orders' })).status, 201);
  return { call, ...rest };
}
const at = (partition, row) =>
  `/Orders(PartitionKey='${encodeURIComponent(partition)}',RowKey='${encodeURIComponent(row)}')`;
const failure = (reply) => [reply.status, reply.json()['odata.error'].code];
const ask = (filter, more = '') => `/Orders()?$filter=${encodeURIComponent(filter)}${more}`;
const rows = (reply) => reply.json().value.map((row) => row.RowKey);

test('entities insert, merge, replace, read with their types and delete', async (t) => {
  const { call } = await withTable(t);
  const entity = `{"PartitionKey":"p","RowKey":"it''s","Name":"a","Whole":2.0,"Big":"5000000000","Big@odata.type":"Edm.Int64","Due":"2026-01-02T03:04:05Z","Due@odata.type":"Edm.DateTime","None":null}`;
  const added = await call('POST', '/Orders', entity.replace("''", "'"));
  assert.equal(added.status, 201);
  const got = await call('GET', at('p', "it''s"));
  assert.match(got.text, /"Whole":2\.0\b/, 'a double keeps its fraction');
  const row = got.json();
  assert.deepEqual(
    [row.Big, row['Big@odata.type'], row['Due@odata.type']],
    ['5000000000', 'Edm.Int64', 'Edm.DateTime'],
  );
  assert.ok(!('None' in row), 'a null property is not stored');
  assert.equal(got.headers.etag, added.headers.etag);
  assert.equal((await call('MERGE', at('p', "it''s"), { Name: 'b' })).status, 204);
  assert.deepEqual((await call('GET', `${at('p', "it''s")}?$select=Name,Big`)).json().Big, '5000000000');
  assert.equal((await call('PUT', at('p', "it''s"), { Name: 'c' })).status, 204);
  assert.ok(!('Big' in (await call('GET', at('p', "it''s"))).json()), 'a replace drops the other properties');
  assert.equal((await call('DELETE', at('p', "it''s"), undefined, { ...JSON_TYPE, 'if-match': '*' })).status, 204);
  const plain = await call('GET', '/Tables', undefined, { accept: 'application/json;odata=nometadata' });
  assert.deepEqual(plain.json(), { value: [{ TableName: 'Orders' }] });
});

// @test-kind observation: statuses, error codes, ETag form and error body recorded from Azure Table Storage with its .NET client on 2026-12-22.
test('conflicts, stale versions, limits and missing entities answer as the service does', async (t) => {
  const { call } = await withTable(t, { clock: fixedClock() });
  const exists = await call('POST', '/Tables', { TableName: 'orders' });
  assert.deepEqual(failure(exists), [409, 'TableAlreadyExists']);
  assert.equal(exists.headers['x-ms-error-code'], undefined, 'the code is in the body only');
  assert.equal(exists.reason, 'Conflict');
  const one = { PartitionKey: 'p', RowKey: '1' };
  const added = await call('POST', '/Orders', one, QUIET);
  assert.equal(added.status, 204);
  assert.match(added.headers.etag, /^W\/"datetime'2026-01-01T00%3A00%3A00\.\d{7}Z'"$/);
  const changed = await call('PUT', at('p', '1'), { N: 1 });
  assert.notEqual(changed.headers.etag, added.headers.etag, 'a standing clock still gives each version its own ETag');
  const stale = { ...JSON_TYPE, 'if-match': added.headers.etag };
  const row = (RowKey, more) => ({ PartitionKey: 'p', RowKey, ...more });
  for (const [reply, expected] of [
    [call('POST', '/Orders', one, QUIET), [409, 'EntityAlreadyExists']],
    [call('PUT', at('p', '1'), {}, stale), [412, 'UpdateConditionNotSatisfied']],
    [call('DELETE', at('p', '1'), undefined, stale), [412, 'UpdateConditionNotSatisfied']],
    [call('MERGE', at('p', '9'), {}, { ...JSON_TYPE, 'if-match': '*' }), [404, 'ResourceNotFound']],
    [call('GET', at('p', '9')), [404, 'ResourceNotFound']],
    [call('POST', '/Orders', row('a/b')), [400, 'OutOfRangeInput']],
    [call('POST', '/Orders', row('2', { Text: 'x'.repeat(40_000) })), [400, 'PropertyValueTooLarge']],
    [call('POST', '/None', one), [404, 'TableNotFound']],
    [call('DELETE', "/Tables('None')"), [404, 'ResourceNotFound']],
  ])
    assert.deepEqual(failure(await reply), expected);
});

test('$filter compares typed values and pages continue where they stopped', async (t) => {
  const { call } = await withTable(t);
  const day = (n) => `2026-01-0${n}T00:00:00Z`;
  for (const n of [1, 2, 3, 4])
    await call('POST', '/Orders', {
      PartitionKey: 'p',
      RowKey: `r${n}`,
      N: n,
      Big: `${5_000_000_000 + n}`,
      'Big@odata.type': 'Edm.Int64',
      Due: day(n),
      'Due@odata.type': 'Edm.DateTime',
      Even: n % 2 === 0,
      Name: n === 1 ? "O'One" : `n${n}`,
    });
  for (const [filter, expected] of [
    ["PartitionKey eq 'p' and RowKey ge 'r3'", ['r3', 'r4']],
    ['N gt 1 and N le 3', ['r2', 'r3']],
    ['Big ge 5000000004L', ['r4']],
    [`Due lt datetime'${day(2)}'`, ['r1']],
    ["Name eq 'O''One'", ['r1']],
    ['Even', ['r2', 'r4']],
    ['not (Even eq true) or N eq 4', ['r1', 'r3', 'r4']],
    ["N eq '1'", []],
    ['Missing ne 1', []],
  ])
    assert.deepEqual(rows(await call('GET', ask(filter))), expected, filter);
  for (const filter of ['N eq', '(N eq 1', 'N eq 1 N eq 2', "N eq date'x'", 'N ~ 1'])
    assert.deepEqual(failure(await call('GET', ask(filter))), [400, 'InvalidInput'], filter);

  const first = await call('GET', '/Orders()?$top=3');
  const token = first.headers['x-ms-continuation-nextrowkey'];
  assert.deepEqual(rows(first), ['r1', 'r2', 'r3']);
  const query = `NextPartitionKey=${encodeURIComponent(first.headers['x-ms-continuation-nextpartitionkey'])}&NextRowKey=${encodeURIComponent(token)}`;
  assert.deepEqual(rows(await call('GET', `/Orders()?$top=3&${query}`)), ['r4']);
});

// @test-kind observation: the continuation token form recorded from Azure Table Storage with its .NET client on 2026-12-22.
test('a continuation token is the counted Base64 of the next key', async (t) => {
  const { call } = await withTable(t);
  for (const RowKey of ['r1', 'r2']) await call('POST', '/Orders', { PartitionKey: 'p', RowKey });
  const { headers } = await call('GET', '/Orders()?$top=1');
  assert.deepEqual(
    [headers['x-ms-continuation-nextpartitionkey'], headers['x-ms-continuation-nextrowkey']],
    ['1!4!cA--', '1!4!cjI-'],
  );
});

const CRLF = '\r\n';
function batchBody(operations) {
  const lines = ['--batch_1', 'Content-Type: multipart/mixed; boundary=changeset_1', ''];
  for (const [method, target, body = {}, headers = {}] of operations)
    lines.push(
      '--changeset_1',
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      '',
      `${method} http://127.0.0.1/devstoreaccount1${target} HTTP/1.1`,
      'Content-Type: application/json',
      'Prefer: return-no-content',
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      '',
      JSON.stringify(body),
    );
  return [...lines, '--changeset_1--', '--batch_1--', ''].join(CRLF);
}

// @test-kind observation: batch statuses, codes and failing positions recorded from Azure Table Storage with its .NET client on 2026-12-22.
test('an entity group transaction keeps all of its changes or none', async (t) => {
  const { call } = await withTable(t);
  const batch = (operations) =>
    call('POST', '/$batch', batchBody(operations), {
      ...JSON_TYPE,
      'content-type': 'multipart/mixed; boundary=batch_1',
    });
  const add = (RowKey, PartitionKey = 'p') => ['POST', '/Orders', { PartitionKey, RowKey }];
  const done = await batch([add('1'), add('2'), ['MERGE', at('p', '3'), { N: 1 }]]);
  assert.equal(done.status, 202);
  assert.equal(done.text.match(/HTTP\/1\.1 204 No Content/g).length, 3);
  const many = Array.from({ length: 101 }, (_, n) => add(`m${n}`));
  for (const [operations, status, code, index] of [
    [[add('4'), add('1')], 409, 'EntityAlreadyExists', 1],
    [[add('4'), ['PUT', at('p', '1'), {}, { 'If-Match': `W/"datetime'x'"` }]], 412, 'UpdateConditionNotSatisfied', 1],
    [[add('4'), ['DELETE', at('p', '9'), {}, { 'If-Match': '*' }]], 404, 'ResourceNotFound', 1],
    [[add('4'), add('5', 'q')], 400, 'CommandsInBatchActOnDifferentPartitions', 1],
    [[add('4'), add('4')], 400, 'InvalidDuplicateRow', 1],
    [many, 400, 'InvalidInput', 99],
    [[['POST', '/None', { PartitionKey: 'p', RowKey: '4' }]], 404, 'TableNotFound', 0],
  ]) {
    const reply = await batch(operations);
    assert.equal(reply.status, 202, code);
    assert.equal(reply.text.match(/HTTP\/1\.1 \d/g).length, 1, 'a failure is the only inner reply');
    assert.match(reply.text, new RegExp(`HTTP/1\\.1 ${status} [^]*"code":"${code}"[^]*"value":"${index}:`));
  }
  assert.deepEqual(rows(await call('GET', '/Orders()')), ['1', '2', '3'], 'failed transactions left nothing');
});

// @test-kind compatibility: the reply headers of Microsoft's sample response (https://learn.microsoft.com/rest/api/storageservices/performing-entity-group-transactions), which @azure/data-tables for Node.js reads by name and case.
test('an insert without a reply body names its entity, also inside a transaction', async (t) => {
  const { call, account } = await withTable(t);
  const alone = await call('POST', '/Orders', { PartitionKey: "it's", RowKey: 'a b' }, QUIET);
  assert.equal(alone.status, 204);
  assert.ok(
    alone.headers.location.endsWith(`/${account}/Orders(PartitionKey='it''s',RowKey='a%20b')`),
    alone.headers.location,
  );
  assert.equal(alone.headers.dataserviceid, alone.headers.location);
  const batch = batchBody([
    ['POST', '/Orders', { PartitionKey: 'p', RowKey: '1' }],
    ['MERGE', at('p', '2'), { N: 1 }],
  ]);
  const { text } = await call('POST', '/$batch', batch, {
    accept: 'application/json',
    'content-type': 'multipart/mixed; boundary=batch_1',
  });
  const [, inserted, merged] = text.split('HTTP/1.1 204 No Content');
  assert.match(inserted, /\r\nLocation: http:.*Orders\(PartitionKey='p',RowKey='1'\)\r\n/);
  assert.match(inserted, /\r\nDataServiceId: http:.*RowKey='1'\)\r\n/);
  for (const part of [inserted, merged]) assert.match(part, /\r\nETag: W\/"datetime'/);
  assert.doesNotMatch(merged, /Location/);
});

// @test-kind compatibility: @azure/data-tables for Node.js writes { value: '7', type: 'Int32' } as the text "7" with the type beside it.
test('numbers written as text beside their type are stored as numbers', async (t) => {
  const { call } = await withTable(t);
  const typed = (value, type) => ({ PartitionKey: 'p', RowKey: '1', N: value, 'N@odata.type': `Edm.${type}` });
  for (const [value, type, stored] of [
    ['7', 'Int32', '7'],
    ['-2147483648', 'Int32', '-2147483648'],
    ['3', 'Double', '3.0'],
    ['1.5e3', 'Double', '1500.0'],
  ]) {
    assert.equal((await call('PUT', at('p', '1'), typed(value, type))).status, 204, value);
    assert.match((await call('GET', at('p', '1'))).text, new RegExp(`"N":${stored.replaceAll('.', '\\.')}[,}]`));
  }
  for (const [value, type] of [
    ['7.5', 'Int32'],
    ['2147483648', 'Int32'],
    ['', 'Int32'],
    ['seven', 'Double'],
    ['1e999', 'Double'],
    ['true', 'Boolean'],
  ])
    assert.deepEqual(failure(await call('PUT', at('p', '1'), typed(value, type))), [400, 'InvalidInput'], value);
});

test('a flow and the endpoint see the same entities', async (t) => {
  const connectorId = 'shared_azuretables';
  const parameters = { account: 'contosofiles', table: 'Orders' };
  const { call, providers } = await withTable(t, {
    connections: { [connectorId]: { provider: 'azure-tables', connector: connectorId, settings: { parameters } } },
  });
  const { connectors } = providers;
  const invoke = (operationId, fields) =>
    connectors.invoke({
      connectorId,
      operationId,
      connection: connectors.resolve({ connectorId, connectionId: connectorId }),
      parameters: { storageAccountName: 'contosofiles', tableName: 'Orders', ...fields },
    });
  await invoke('CreateEntity_V2', { entity: { PartitionKey: 'p', RowKey: 'flow', State: 'open' } });
  assert.equal((await call('GET', at('p', 'flow'))).json().State, 'open');
  await call('MERGE', at('p', 'flow'), { State: 'closed' });
  const read = await invoke('GetEntity_V2', { PartitionKey: 'p', RowKey: 'flow' });
  assert.equal(read.body.State, 'closed');
});
