// @test-kind contract+security: opt-in Table Storage V2 actions with synthetic data, local scope and optimistic concurrency.
// Operation identifiers and key parameters follow https://learn.microsoft.com/en-us/connectors/azuretables/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { connectionSettings } from '../lib/connection-settings.mjs';
import { composeProviders, closeProviders } from '../lib/organization-providers.mjs';
import { inspectFlowDefinition, executeFlowDefinition } from '../lib/flow-runtime.mjs';

const connectorId = 'shared_azuretables';
const account = 'samplefiles';
const tableName = 'Events';
const keys = { PartitionKey: 'portal', RowKey: '001' };
const entity = { ...keys, State: 'open', Count: 1 };
function connection(table = tableName, storage = account) {
  return { provider: 'azure-tables', connector: connectorId, settings: { parameters: { account: storage, table } } };
}
async function fixture(t, connections = { [connectorId]: connection() }) {
  const store = await new DataStore({ state: emptyState(), clock: fixedClock(), ids: sequentialIds() }).init();
  const notes = [];
  const providers = await composeProviders({
    store,
    config: { connections: connectionSettings(connections) },
    diagnostic: (x) => notes.push(x),
  });
  ownedFixture(t).add(() => closeProviders(providers));
  const { connectors } = providers;
  const call = async (action, fields = {}, connectionId = connectorId) => {
    const target = action === 'CreateTable' ? { TableName: tableName } : { tableName };
    const parameters = { storageAccountName: account, ...(action === 'GetTables' ? {} : target), ...fields };
    return connectors.invoke({
      connectorId,
      operationId: action + '_V2',
      connection: connectors.resolve({ connectorId, connectionId }),
      parameters,
    });
  };
  return { store, connectors, call, notes };
}

test('an HTTP-triggered workflow creates a table, adds an entity, and returns its selected columns', async (t) => {
  const { store, connectors } = await fixture(t);
  const action = (operationId, fields, after) => ({
    type: 'OpenApiConnection',
    inputs: {
      host: { apiId: '/apis/' + connectorId, operationId },
      parameters: { storageAccountName: account, ...fields },
    },
    ...(after ? { runAfter: { [after]: ['Succeeded'] } } : {}),
  });
  const definition = {
    triggers: { request: { type: 'Request', kind: 'Http' } },
    actions: {
      create: action('CreateTable_V2', { TableName: tableName }),
      insert: action(
        'CreateEntity_V2',
        { tableName: "@body('create')?['TableName']", entity: '@triggerBody()' },
        'create',
      ),
      read: action(
        'GetEntity_V2',
        {
          tableName,
          PartitionKey: "@body('insert')?['PartitionKey']",
          RowKey: "@body('insert')?['RowKey']",
          $select: 'State,Count',
        },
        'insert',
      ),
      reply: {
        type: 'Response',
        inputs: { body: { value: "@body('read')?['Count']", state: "@body('read')?['State']" } },
        runAfter: { read: ['Succeeded'] },
      },
    },
  };
  const contract = inspectFlowDefinition(definition, {}, { connectors });
  assert.deepEqual(contract.errors, []);
  assert.deepEqual(await executeFlowDefinition({ definition, input: entity, store, connectors }), {
    status: 200,
    body: { value: 1, state: 'open' },
  });
});
test('table lifecycle respects the named connection and never exposes a sibling table or account', async (t) => {
  const { call, notes } = await fixture(t, {
    [connectorId]: connection(),
    other: connection('Hidden'),
    remote: connection('Events', 'sampleelse'),
    alias: connection('events'),
  });
  assert.deepEqual((await call('GetTables')).body.value, []);
  await assert.rejects(call('GetTable'), { status: 404 });
  const created = await call('CreateTable', { 'x-ms-client-request-id': 'demo-id' });
  assert.equal(created.statusCode, 201);
  assert.equal(created.headers['x-ms-client-request-id'], 'demo-id');
  assert.equal((await call('GetTable', { tableName: 'EVENTS' }, 'alias')).body.TableName, tableName);
  await assert.rejects(call('CreateTable'), { status: 409 });
  await call('CreateTable', { TableName: 'Hidden' }, 'other');
  assert.deepEqual(
    (await call('GetTables')).body.value.map((x) => x.TableName),
    [tableName],
  );
  await assert.rejects(call('GetTable', { tableName: 'Hidden' }), { status: 403 });
  await assert.rejects(call('GetTable', { storageAccountName: 'sampleelse' }, 'remote'), { status: 404 });
  await assert.rejects(call('GetTable', { storageAccountName: 'https://private.invalid' }), { status: 403 });
  assert.equal(
    (await call('GetTable', { storageAccountName: 'https://samplefiles.table.core.windows.net/' })).statusCode,
    200,
  );
  assert.equal((await call('DeleteTable')).statusCode, 204);
  await assert.rejects(call('GetEntities'), { status: 404 });
  assert.equal((await call('GetTable', { tableName: 'Hidden' }, 'other')).statusCode, 200);
  assert.doesNotMatch(JSON.stringify(notes), /private\.invalid|Hidden/);
});
test('merge keeps omitted fields, replacement removes them and concurrent writes reject stale ETags', async (t) => {
  const { call } = await fixture(t);
  await call('CreateTable');
  const first = await call('CreateEntity', { entity });
  assert.equal(first.statusCode, 201);
  await assert.rejects(call('CreateEntity', { entity }), { status: 409 });
  const update = { ...keys, 'If-Match': first.headers.ETag, entity: { Count: 2, State: null } };
  const written = await call('MergeEntity', update);
  assert.equal(written.statusCode, 204);
  const read = await call('GetEntity', keys);
  assert.equal(read.body.State, 'open');
  assert.equal(read.body.Count, 2);
  assert.notEqual(read.headers.ETag, first.headers.ETag);
  assert.ok(read.body.Timestamp > first.body.Timestamp);
  assert.equal(written.headers.ETag, read.body['odata.etag']);
  await assert.rejects(call('MergeEntity', update), { status: 412 });
  await assert.rejects(call('ReplaceEntity', update), { status: 412 });
  const selected = await call('GetEntities', {
    $filter: "PartitionKey eq 'portal' and Count ge 2",
    $select: 'RowKey,State,Count',
  });
  assert.deepEqual(selected.body.value, [
    { RowKey: '001', State: 'open', Count: 2, 'odata.etag': written.headers.ETag },
  ]);
  await assert.rejects(call('DeleteEntity', { ...keys, 'If-Match': first.headers.ETag }), { status: 412 });
  await call('ReplaceEntity', { ...update, 'If-Match': '*' });
  assert.equal((await call('GetEntity', keys)).body.State, undefined);
  await call('DeleteEntity', keys);
  await assert.rejects(call('GetEntity', keys), { status: 404 });
  await assert.rejects(call('MergeEntity', update), { status: 404 });
});
test('upserts, partition and row ordering, escaped quotes, typed filters, and projection', async (t) => {
  const { call } = await fixture(t);
  await call('CreateTable');
  for (const row of ['003', '001', '002'])
    await call('InsertMergeEntity', { ...keys, RowKey: row, entity: { Count: Number(row), Text: "O'Brien" } });
  await call('InsertMergeEntity', { ...keys, entity: { Changed: true } });
  await call('InsertReplaceEntity', { ...keys, RowKey: '002', entity: { Count: 2 } });
  await call('InsertReplaceEntity', { ...keys, PartitionKey: 'Portal', entity: { Count: 11 } });
  const values = async (params) => (await call('GetEntities', params)).body.value;
  assert.deepEqual(
    (await values({})).map((x) => x.Count),
    [11, 1, 2, 3],
  );
  const filtered = await values({
    $filter: "PartitionKey eq 'portal' and (Changed eq true or Count ge 2) and Text eq 'O''Brien'",
    $select: 'RowKey,Count',
  });
  assert.deepEqual(
    filtered.map((x) => x.RowKey),
    ['001', '003'],
  );
  assert.ok(filtered.every((x) => !Object.hasOwn(x, 'Text')));
  assert.deepEqual(await values({ $filter: "Count eq '3'" }), []);
  assert.deepEqual(
    (await values({ $filter: 'not (Count lt 10)' })).map((x) => x.Count),
    [11],
  );
  await assert.rejects(values({ $filter: Array(16).fill('Count ge 1').join(' and ') }), { status: 501 });
  await assert.rejects(values({ $filter: 'Text eq unquoted' }), { status: 501 });
  await assert.rejects(values({ $filter: "contains(Text,'Br')" }), { status: 501 });
});
test('invalid, conflicting or oversize data leaves the original entity unchanged', async (t) => {
  const { call } = await fixture(t);
  await call('CreateTable');
  const created = await call('CreateEntity', { entity });
  for (const fields of [
    { State: {} },
    { Timestamp: 'invalid', RowKey: 'different' },
    { 'unsafe-key': 2 },
    { bad: 'x'.repeat(32769) },
  ]) {
    await assert.rejects(call('InsertMergeEntity', { ...keys, entity: fields }));
  }
  await assert.rejects(call('GetEntity', { ...keys, unknown: true }), { status: 400 });
  await assert.rejects(call('GetEntity', { ...keys, 'x-ms-client-request-id': 'first\nsecond' }), { status: 400 });
  await assert.rejects(call('MergeEntity', { ...keys, entity: { Count: 5 } }), { status: 400 });
  await assert.rejects(call('CreateEntity', { entity: { ...entity, PartitionKey: '/path' } }), { status: 400 });
  assert.equal((await call('GetEntity', keys)).headers.ETag, created.headers.ETag);
});
test('provider requires explicit local settings and rejects credentials, bad table names and unknown options', async (t) => {
  const { connectors } = await fixture(t, {});
  assert.equal(connectors.supports(connectorId, 'CreateEntity_V2'), false);
  for (const name of ['12', '123', 'bad.name', 'events-table', 'tables', 'a'.repeat(64)])
    assert.throws(() => connectionSettings({ c: connection(name) }));
  const c = connection();
  assert.throws(() => connectionSettings({ c: { ...c, settings: { ...c.settings, auth: { token: 'env:UNUSED' } } } }));
  assert.throws(() => connectionSettings({ c: connection(tableName, 'https://test.invalid') }));
});

test('reads commit nothing', async (t) => {
  const { store, call } = await fixture(t);
  const revision = store.dataRevision();
  assert.deepEqual((await call('GetTables')).body.value, []);
  assert.equal(store.dataRevision(), revision);
  await call('CreateTable');
  await call('CreateEntity', { entity });
  const written = store.dataRevision();
  assert.equal((await call('GetTables')).body.value.length, 1);
  assert.equal((await call('GetTable')).body.TableName, tableName);
  assert.equal((await call('GetEntities')).body.value.length, 1);
  const found = await call('GetEntity', keys);
  assert.equal(found.body.State, 'open');
  found.body.State = 'changed by the caller';
  assert.equal((await call('GetEntity', keys)).body.State, 'open');
  assert.equal(store.dataRevision(), written);
});
