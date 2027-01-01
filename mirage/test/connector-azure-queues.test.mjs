// @test-kind contract+security: local Azure Queue Storage actions, visibility, scope and receipt handling.
// Invented fixture data. Action shapes follow https://learn.microsoft.com/en-us/connectors/azurequeues/.
import assert from 'node:assert/strict';
import test from 'node:test';
import { auditQuery, auditText } from '../lib/audit-log.mjs';
import { azureQueueConnectors } from '../lib/connector-azure-queues.mjs';
import { connectionSettings } from '../lib/connector-runtime.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { executeFlowDefinition, inspectFlowDefinition } from '../lib/flow-runtime.mjs';
import { closeProviders, composeProviders } from '../lib/organization-providers.mjs';
import { fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { redactSecrets } from '../lib/sim-messaging-routes.mjs';
import { createTraceStore } from '../lib/trace-store.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const connectorId = 'shared_azurequeues';
const storageAccountName = 'exampleorders';
const queueName = 'order-events';
const connection = (parameters = {}) => ({
  provider: 'azure-queues',
  connector: connectorId,
  settings: { parameters: { account: storageAccountName, queue: queueName, ...parameters } },
});
const messages = (answer) => answer.body.QueueMessagesList.QueueMessage;
const deletion = (row) => ({ messageId: row.MessageId, popreceipt: row.PopReceipt });

async function organization(t, extra = {}) {
  const clock = fixedClock();
  const store = await new DataStore({ state: emptyState(), clock, ids: sequentialIds() }).init();
  const notes = [];
  const providers = await composeProviders({
    store,
    clock,
    config: { connections: connectionSettings({ orders: connection(), ...extra }) },
    diagnostic: (note) => notes.push(note),
  });
  ownedFixture(t).add(() => closeProviders(providers));
  const { connectors } = providers;
  const call = async (operationId, parameters, connectionId = 'orders') =>
    connectors.invoke({
      connectorId,
      operationId,
      parameters: {
        ...(operationId.endsWith('_V2') ? { storageAccountName } : {}),
        ...(operationId.startsWith('ListQueues') ? {} : { queueName }),
        ...parameters,
      },
      connection: connectors.resolve({ connectorId, connectionId }),
    });
  return { call, clock, connectors, store, notes };
}

test('imported OpenApiConnection flow enqueues an invented event, receives and acknowledges it', async (t) => {
  const { store, connectors, call, clock } = await organization(t);
  store.state.tables.connectionreference = [{ connectionreferencelogicalname: 'queue-ref', connectionid: 'orders' }];
  const connectionReferences = { inbox: { connection: { connectionReferenceLogicalName: 'queue-ref' } } };
  function action(operationId, parameters, previous) {
    return {
      type: 'OpenApiConnection',
      inputs: {
        host: { apiId: '/providers/Microsoft.PowerApps/apis/' + connectorId, connectionName: 'inbox', operationId },
        parameters: { storageAccountName, queueName, ...parameters },
      },
      ...(previous ? { runAfter: { [previous]: ['Succeeded'] } } : {}),
    };
  }
  const first = "@first(body('receive')?['QueueMessagesList']?['QueueMessage'])";
  const definition = {
    triggers: { request: { type: 'Request', kind: 'powerpages' } },
    actions: {
      create: action('PutQueue_V2'),
      send: action('PutMessage_V2', { message: "@triggerBody()?['event']" }, 'create'),
      receive: action('GetMessages_V2', {}, 'send'),
      acknowledge: action(
        'DeleteMessage_V2',
        {
          messageId: first + "?['MessageId']",
          popreceipt: first + "?['PopReceipt']",
        },
        'receive',
      ),
      reply: {
        type: 'Response',
        inputs: { body: first + "?['MessageText']" },
        runAfter: { acknowledge: ['Succeeded'] },
      },
    },
  };
  const contract = inspectFlowDefinition(definition, {}, { connectors, connectionReferences });
  assert.equal(contract.supported, true, contract.errors.join(' '));
  const event = JSON.stringify({ id: 'order-12', eventType: 'Example.OrderPlaced', data: { quantity: 2 } });
  const result = await executeFlowDefinition({ definition, connectors, store, connectionReferences, input: { event } });
  assert.deepEqual(result, { status: 200, body: event });
  clock.advance(30_000);
  assert.deepEqual(messages(await call('GetMessages_V2')), []);
});

test('only explicitly configured local queues are available, one per connection', async (t) => {
  assert.deepEqual(azureQueueConnectors({}), []);
  for (const params of [
    { account: 'invalid!' },
    { account: undefined },
    { queue: 'a--b' },
    { queue: undefined },
    { container: 'uploads' },
  ])
    assert.throws(() => connectionSettings({ orders: connection(params) }), /azure-queues/);
  const { call, notes } = await organization(t, {
    second: connection({ account: 'otheraccount' }),
    alias: connection(),
  });
  assert.deepEqual((await call('ListQueues_V2')).body, []);
  await assert.rejects(call('PutMessage_V2', { message: 'unknown' }), { code: 'QueueNotFound' });
  const endpoint = 'https://exampleorders.queue.core.windows.net/';
  const created = await call('PutQueue_V2', { storageAccountName: endpoint });
  assert.equal(created.statusCode, 201);
  assert.equal(created.body, queueName);
  assert.deepEqual((await call('ListQueues', {}, 'alias')).body, [{ Name: queueName }]);
  assert.deepEqual((await call('ListQueues_V2', { storageAccountName: 'otheraccount' }, 'second')).body, []);
  await assert.rejects(call('PutQueue_V2', { queueName: 'unbound' }), { status: 403 });
  for (const account of [
    endpoint + '?sig=example-data',
    'otheraccount',
    'exampleorders.queue.core.windows.net',
    undefined,
  ])
    await assert.rejects(call('ListQueues_V2', { storageAccountName: account }), { status: 403 });
  await assert.rejects(call('ListQueues', { storageAccountName }), { status: 400 });
  assert.doesNotMatch(JSON.stringify(notes), /example-data/);
});

test('competing receives, redelivery and acknowledgement use only the latest receipt', async (t) => {
  const { call, clock, store, notes } = await organization(t);
  store.traces = createTraceStore({ settings: { level: 'full' } });
  await call('PutQueue');
  await call('PutMessage', { message: 'test one' });
  assert.equal((await call('PutQueue_V2')).statusCode, 204);
  const reads = await Promise.all([call('GetMessages'), call('GetMessages_V2')]);
  const rows = reads.flatMap(messages);
  assert.equal(rows.length, 1);
  const [first] = rows;
  assert.equal(first.MessageText, 'test one');
  assert.equal(first.InsertionTime, 'Thu, 01 Jan 2026 00:00:00 GMT');
  assert.equal(first.TimeNextVisible, 'Thu, 01 Jan 2026 00:00:30 GMT');
  assert.equal(first.ExpirationTime, 'Thu, 08 Jan 2026 00:00:00 GMT');
  clock.advance(29_999);
  assert.deepEqual(messages(await call('GetMessages_V2')), []);
  clock.advance(1);
  const [next] = messages(await call('GetMessages_V2', { visibilitytimeout: '1' }));
  assert.equal(next.MessageId, first.MessageId);
  assert.notEqual(next.PopReceipt, first.PopReceipt);
  await assert.rejects(call('DeleteMessage_V2', deletion(first)), { code: 'PopReceiptMismatch' });
  clock.advance(1001);
  assert.equal((await call('DeleteMessage', deletion(next))).statusCode, 204);
  await assert.rejects(call('DeleteMessage', deletion(next)), { code: 'MessageNotFound' });
  const traces = JSON.stringify(store.traces.export({}));
  assert.ok(traces.includes('GetMessages_V2'));
  for (const row of [first, next]) {
    const query = 'popreceipt=' + row.PopReceipt;
    const evidence = [
      notes,
      traces,
      auditText(query),
      auditText(JSON.stringify(row)),
      auditQuery(row),
      redactSecrets({ row, ...deletion(row) }),
    ];
    assert.equal(JSON.stringify(evidence).includes(row.PopReceipt), false);
  }
});

test('read bounds, explicit batches, seven-day expiry and UTF-8 byte limits', async (t) => {
  const { call, clock, store } = await organization(t);
  await call('PutQueue_V2');
  const text = 'é'.repeat(32 * 1024);
  await assert.rejects(call('PutMessage_V2', { message: text + '!' }), { code: 'MessageTooLarge' });
  await assert.rejects(call('PutMessage_V2', { message: {} }), { status: 400 });
  await call('PutMessage_V2', { message: text });
  await call('PutMessage_V2', { message: 'YWJj' });
  for (const parameters of [
    { numofmessages: 0 },
    { numofmessages: '33' },
    { visibilitytimeout: '1.5' },
    { visibilitytimeout: 604801 },
    { visibilitytimeout: false },
  ])
    await assert.rejects(call('GetMessages_V2', parameters), { status: 400 });
  const rows = messages(await call('GetMessages_V2', { numofmessages: '32', visibilitytimeout: '604800' }));
  assert.deepEqual(
    rows.map((row) => row.MessageText),
    [text, 'YWJj'],
  );
  assert.equal(JSON.stringify(store.state.simulator.azureQueues).includes(rows[0].PopReceipt), false);
  clock.advance(604800000);
  assert.deepEqual(messages(await call('GetMessages_V2')), []);
  await assert.rejects(call('DeleteMessage_V2', deletion(rows[0])), { code: 'MessageNotFound' });
});

test('listing queues and an empty receive commit nothing', async (t) => {
  const { call, clock, store } = await organization(t);
  const unchanged = async (...args) => {
    const revision = store.dataRevision();
    const answer = await call(...args);
    assert.equal(store.dataRevision(), revision);
    return answer;
  };
  assert.deepEqual((await unchanged('ListQueues_V2')).body, []);
  await call('PutQueue_V2');
  assert.deepEqual((await unchanged('ListQueues_V2')).body, [{ Name: queueName }]);
  assert.deepEqual(messages(await unchanged('GetMessages_V2')), []);
  await assert.rejects(call('GetMessages_V2', { numofmessages: 33 }), { status: 400 });
  await call('PutMessage_V2', { message: 'one' });
  assert.equal(messages(await call('GetMessages_V2')).length, 1);
  assert.deepEqual(messages(await unchanged('GetMessages_V2')), [], 'the message is hidden');
  clock.advance(31_000);
  assert.equal(messages(await call('GetMessages_V2')).length, 1);
});
