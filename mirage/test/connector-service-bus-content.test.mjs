// @test-kind compatibility: a flow writes ContentData as base64 and reads it with base64ToString (https://learn.microsoft.com/connectors/servicebus/ and Microsoft's tutorial for Service Bus with Logic Apps). Synthetic messages between the connector and an AMQP client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { CODE, described, encodeMessage } from '../lib/amqp-client.mjs';
import { amqpConnection, startEndpoints } from './support/azure-endpoints.mjs';

const local = {
  kind: 'local-queue',
  queues: { orders: {}, unique: { duplicateDetection: true } },
  topics: {
    events: { subscriptions: { invoices: { filters: [{ contentType: 'application/json', to: 'billing' }] } } },
  },
};
const base64 = (value) => Buffer.from(value).toString('base64');
async function open(t, options) {
  const fixture = await startEndpoints(t, { providers: { messaging: { local } }, ...options });
  const { store, broker, serviceBus } = fixture;
  const runtime = createConnectorRuntime({ store, messaging: () => broker.bus });
  const call = async (operationId, parameters) =>
    (await runtime.invoke({ connectorId: 'shared_servicebus', operationId, parameters, context: { caller: 'flow' } }))
      .body;
  const response = Buffer.from(`\0RootManageSharedAccessKey\0${serviceBus.SharedAccessKey}`);
  const port = Number(new URL(serviceBus.Endpoint).port);
  const amqp = await amqpConnection(t, { port, mechanism: 'PLAIN', response });
  return {
    ...fixture,
    call,
    amqp,
    bus: broker.bus,
    send: (ContentData, ContentType, more = {}) =>
      call('SendMessage', { entityName: 'orders', message: { ContentData, ContentType, ...more } }),
    /** What the flow reads from a queue, as ContentData; the messages are completed. */
    async read(queueType) {
      const messages = await call('GetMessagesFromQueueWithPeekLock', { queueName: 'orders', queueType });
      for (const { LockToken } of messages) await call('CompleteMessageInQueue', { lockToken: LockToken });
      return messages.map(({ ContentData }) => ContentData);
    },
    /** The body bytes that an SDK client receives. */
    async receive(entity = 'orders') {
      const receiver = await amqp.link(entity, { settled: true });
      receiver.grant(1);
      return (await receiver.receive()).body;
    },
  };
}

test('an SDK client receives the bytes behind the base64 of a flow, and other text as it is', async (t) => {
  const { send, receive, bus } = await open(t);
  const json = '{ "id": 1.0,\r\n  "name": "é" }\n';
  const binary = Buffer.from([0, 255, 254, 13]);
  for (const [data, type, bytes, body] of [
    [base64(json), 'application/json', json, { id: 1, name: 'é' }],
    [base64(json), 'application/vnd.contoso+json; charset=utf-8', json, { id: 1, name: 'é' }],
    [base64('{"id":'), 'application/json', '{"id":', '{"id":'],
    [base64('héllo'), 'text/plain', 'héllo', 'héllo'],
    [base64('no type'), undefined, 'no type', 'no type'],
    [base64(binary), 'application/octet-stream', binary, base64(binary)],
    [base64(binary), undefined, binary, base64(binary)],
    // A file as an Http action or another connector answers it.
    [{ '$content-type': 'application/pdf', $content: base64(binary) }, 'application/pdf', binary, base64(binary)],
    [{ $content: base64(json) }, 'application/json', json, { id: 1, name: 'é' }],
    // Not base64, or base64 only by accident: these bytes would be no text.
    ['flow seven', 'text/plain', 'flow seven', 'flow seven'],
    ['test', 'text/plain', 'test', 'test'],
    ['true', 'application/json', 'true', 'true'],
    ['{"id":1}', 'application/json', '{"id":1}', '{"id":1}'],
    ['eyJpZCI6MX0', 'application/json', 'eyJpZCI6MX0', 'eyJpZCI6MX0'], // no padding
    [{ id: 1 }, 'application/json', '{"id":1}', { id: 1 }],
    ['', 'text/plain', '', ''],
    [null, 'text/plain', '', null],
  ]) {
    await send(data, type);
    const [stored] = bus.peek('orders');
    assert.deepEqual(stored.body, body, String(data));
    assert.deepEqual(await receive(), Buffer.from(bytes), `${data} as ${type}`);
  }
});

test('a flow reads the base64 of the exact bytes, whoever sent the message', async (t) => {
  const { amqp, call, send, read, bus } = await open(t);
  const spaced = '{ "id": 2.50 }';
  const sender = await amqp.link('orders', { role: 'sender' });
  const data = (bytes, type = 'application/json') =>
    sender.send(encodeMessage({ properties: ['m', null, null, null, null, null, type], body: bytes }));
  await data(Buffer.from(spaced));
  await data(Buffer.from([0, 255]), 'application/octet-stream');
  await data(Buffer.alloc(0));
  await data('an AMQP value');
  await data({ id: 3 });
  assert.deepEqual(
    await read(),
    [spaced, [0, 255], '', 'an AMQP value', '{"id":3}'].map((value) => base64(value)),
  );
  // Sent by a flow: the same text comes back, also from a batch and after a retry and a dead letter.
  await call('SendMessages', {
    entityName: 'orders',
    messages: [{ ContentData: base64(spaced), ContentType: 'application/json' }, { ContentData: 'not base64' }],
  });
  const [first, second] = await call('GetMessagesFromQueueWithPeekLock', { queueName: 'orders' });
  await call('AbandonMessageInQueue', { lockToken: second.LockToken });
  await call('DeadLetterMessageInQueue', { lockToken: first.LockToken });
  assert.deepEqual(await read(), [base64('not base64')]);
  assert.deepEqual(await read('DeadLetter'), [base64(spaced)]);
  await send(null);
  await send('');
  assert.deepEqual(await read(), [null, '']);
  // From a plug-in or web hook, whose body is an object.
  await bus.send('orders', { MessageName: 'Create' });
  assert.deepEqual(await read(), [base64('{"MessageName":"Create"}')]);
});

test('filters, duplicate detection and scheduling treat a flow message as before', async (t) => {
  const clock = { at: Date.now(), now: () => clock.at };
  const { call, receive, bus, amqp } = await open(t, { clock });
  const message = { ContentData: base64('{"id": 1}'), ContentType: 'application/json', To: 'billing', MessageId: 'm' };
  await call('SendMessage', { entityName: 'events', message });
  assert.deepEqual(await receive('events/subscriptions/invoices'), Buffer.from('{"id": 1}'));
  const later = { ...message, ScheduledEnqueueTimeUtc: new Date(clock.now() + 60_000).toISOString() };
  await call('SendMessage', { entityName: 'events', message: later });
  clock.at += 60_000;
  assert.deepEqual(await receive('events/subscriptions/invoices'), Buffer.from('{"id": 1}'), 'kept until it is due');
  for (let count = 0; count < 2; count += 1) await call('SendMessage', { entityName: 'unique', message });
  assert.equal(bus.stats('unique').active, 1);
  const receiver = await amqp.link('unique');
  receiver.grant(1);
  const got = await receiver.receive();
  assert.deepEqual([got.properties[0], got.properties[2], got.properties[6]], ['m', 'billing', 'application/json']);
  assert.equal((await receiver.settle(got.id, described(CODE.accepted, []))).descriptor, CODE.accepted);
});

test('a flow sends and reads the session of a message', async (t) => {
  const { send, call, broker, receive } = await open(t);
  await send(base64('x'), 'text/plain', { SessionId: 'A', ReplyToSessionId: 'B' });
  const [{ sessionId, replyToSessionId }] = broker.peek('orders');
  assert.deepEqual([sessionId, replyToSessionId], ['A', 'B']);
  const [message] = await call('GetMessagesFromQueueWithPeekLock', { queueName: 'orders' });
  assert.deepEqual([message.SessionId, message.ReplyToSessionId], ['A', 'B']);
  await call('CompleteMessageInQueue', { lockToken: message.LockToken });
  await send(base64('y'), 'text/plain');
  assert.equal((await receive()).toString(), 'y');
});
