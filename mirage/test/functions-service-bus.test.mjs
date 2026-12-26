// @test-kind contract: the local Functions host on the runtime's own Service Bus endpoint: synthetic messages of in-process senders and of AMQP clients, over a real loopback connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CODE, encodeMessage } from '../lib/amqp-client.mjs';
import { amqp, dataBody, messageBody } from '../lib/functions-amqp.mjs';
import { connectRuntimeServiceBus } from '../lib/functions-service-bus.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { amqpConnection, startEndpoints } from './support/azure-endpoints.mjs';
import { start } from './support/functions-host-fixture.mjs';

const QUEUES = { batch: {}, manual: {}, held: { lockDurationMs: 1000 }, poison: { maxDeliveryCount: 3 }, off: {} };
const TOPICS = { topic: { subscriptions: { all: {}, filtered: { filters: [{ to: 'billing' }] } } } };

async function runtime(t, queues = QUEUES) {
  const { endpoints, broker, serviceBus } = await startEndpoints(t, {
    providers: { messaging: { local: { kind: 'local-queue', queues, topics: TOPICS } } },
  });
  return { endpoints, broker, serviceBus, connectionString: endpoints.connectionStrings().serviceBus };
}
/** A host with the functions of functions-fake-worker.mjs on a runtime's endpoint. The host closes before the endpoint. */
async function open(t, options = {}) {
  let running = null;
  ownedFixture(t).add(() => running?.host.close());
  const fixture = await runtime(t);
  const { connectionString } = fixture;
  running = await start(t, {
    createDispatcher: ({ failed, signal }) => connectRuntimeServiceBus({ connectionString, failed, signal }),
    ...options,
  });
  return { ...fixture, ...running };
}
/** The adapter alone, without a host. */
async function adapter(t, queues) {
  const owner = ownedFixture(t);
  let bus = null;
  owner.add(() => bus?.close());
  const fixture = await runtime(t, queues);
  bus = await connectRuntimeServiceBus({ connectionString: fixture.connectionString });
  return { ...fixture, bus };
}
// Waits for an observed state; the runner's --test-timeout is the hang guard.
async function until(read) {
  for (;;) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const message = (text, properties = {}) => ({
  properties,
  applicationProperties: {},
  annotations: {},
  body: dataBody(Buffer.from(text)),
});
const textOf = (item) => messageBody(item).toString('utf8');

test('messages of the runtime, of an SDK client and of an output binding all reach the triggers', async (t) => {
  const { broker, serviceBus, call, log, drain, launched, connectionString } = await open(t);
  assert.equal(
    launched.env.PAQVILO_FUNCTIONS_SERVICE_BUS,
    connectionString,
    'the SDK clients of the project use it too',
  );
  await broker.publish('topic', { body: { id: 1 } });
  const response = Buffer.from(`\0RootManageSharedAccessKey\0${serviceBus.SharedAccessKey}`);
  const client = await amqpConnection(t, {
    port: Number(new URL(serviceBus.Endpoint).port),
    mechanism: 'PLAIN',
    response,
  });
  const sender = await client.link('topic', { role: 'sender' });
  const sent = encodeMessage({ properties: ['m-1', null, 'billing'], body: Buffer.from('sdk') });
  assert.equal((await sender.send(sent)).descriptor, CODE.accepted);
  assert.equal((await call('POST', '/api/orders/7', 'payload')).status, 202);
  const state = await drain();
  assert.equal(state.idle, true);
  assert.deepEqual((await log()).sort(), [
    'all:first:1',
    'all:sdk:1',
    'all:second:1',
    'all:{"id":1}:1',
    'filtered:sdk',
  ]);
  assert.deepEqual(broker.peek('topic/subscriptions/all'), []);
});

test('an output binding to an entity that is not declared fails its function, and later sends work', async (t) => {
  const { call, drain, log, lines } = await open(t, {
    env: { Topic: 'elsewhere', 'AzureWebJobs.Subscriber.Disabled': 'true' },
  });
  assert.equal((await call('POST', '/api/orders/7', 'payload')).status, 500);
  assert.ok(lines.some((line) => /^error Failed Orders: .*elsewhere/.test(line)));
  await call('POST', '/admin/functions/Timer');
  await drain();
  const entries = await log();
  assert.equal(entries[0], 'timer:false');
  assert.equal(entries.slice(1).join('+').replaceAll('batch:', ''), 'a+{"b":1}');
});

test('manual settlement, delivery counts and the dead-letter queue follow the declaration', async (t) => {
  const { broker, log, drain, lines } = await open(t);
  await broker.publish('manual', { body: 'm' });
  await broker.publish('poison', { body: 'p' });
  const state = await drain();
  assert.deepEqual((await log()).sort(), ['manual:1:0:9', 'manual:2:0:9', 'poison', 'poison', 'poison']);
  const [dead, ...more] = broker.peek('poison/$deadletterqueue');
  assert.deepEqual([dead.deadLetterReason, more.length], ['MaxDeliveryCountExceeded', 0]);
  assert.ok(state.entities.every(({ waiting, running }) => waiting === 0 && running === 0));
  assert.deepEqual(
    lines.filter((line) => line.includes('was not settled')),
    [],
  );
});

test('a batch trigger takes what the queue holds, and each message once', async (t) => {
  const { broker, log, drain } = await open(t);
  const bodies = Array.from({ length: 30 }, (_, index) => `b${index}`);
  await broker.publish(
    'batch',
    bodies.map((body) => ({ body })),
  );
  await drain();
  const received = (await log()).flatMap((entry) => entry.replace(/^batch:/, '').split('+'));
  assert.deepEqual(received, bodies);
});

test('a scheduled message does not hold a drain back and runs when it is due', async (t) => {
  const { broker, log, drain } = await open(t);
  await broker.schedule('manual', { body: 'later' }, new Date(Date.now() + 3_600_000));
  await broker.schedule('topic', { body: 'soon' }, new Date(Date.now() + 200));
  const state = await drain();
  assert.equal(state.entities.find(({ name }) => name === 'manual').scheduled, 1);
  await until(async () => (await log()).includes('all:soon:1'));
});

test('a lock is renewed while its function runs', async (t) => {
  const { broker, call, log, drain } = await open(t);
  await broker.publish('held', { body: 'x' });
  const lockedUntil = async () => broker.peek('held')[0]?.lockedUntil;
  const first = await until(lockedUntil);
  await until(async () => Date.parse(await lockedUntil()) >= Date.parse(first) + 1000);
  assert.equal(broker.peek('held')[0].deliveryCount, 1, 'the message was not delivered again');
  await call('POST', '/api/release');
  await drain();
  assert.deepEqual(await log(), ['held']);
});

test('a host that closes returns the messages of functions it cuts off', async (t) => {
  const { broker, call, host } = await open(t);
  await broker.publish('held', { body: 'x' });
  await until(async () => (await call('GET', '/admin/drain')).json().functions.Held === 1);
  await host.close();
  const [left] = broker.peek('held');
  assert.deepEqual([left.lockedUntil, left.deliveryCount], [null, 1]);
});

test('the host ends when the endpoint of its runtime is gone', async (t) => {
  const ended = Promise.withResolvers();
  const { endpoints, call } = await open(t, { onExit: ended.resolve });
  const { processId } = (await call('GET', '/admin/host/status')).json();
  await endpoints.close();
  assert.ok((await ended.promise) instanceof Error);
  assert.throws(() => process.kill(processId, 0), { code: 'ESRCH' });
});

test('a trigger on an entity that is not declared fails the start and names the function', async (t) => {
  const queues = Object.fromEntries(Object.entries(QUEUES).filter(([name]) => name !== 'held'));
  const { connectionString } = await runtime(t, queues);
  await assert.rejects(
    start(t, {
      createDispatcher: ({ failed, signal }) => connectRuntimeServiceBus({ connectionString, failed, signal }),
    }),
    /^Error: Service Bus trigger of Held: /,
  );
});

test('defer, dead-letter and changed properties arrive as the receiver gave them', async (t) => {
  const { bus, broker } = await adapter(t);
  const properties = { attempt: amqp('int', 1), by: amqp('string', 'test') };
  await bus.subscribe({
    queue: 'manual',
    async handler([item]) {
      const action = textOf(item);
      await bus.settle(item.lockToken, action, { properties, reason: 'invalid', description: 'not an order' });
      await assert.rejects(bus.settle(item.lockToken, 'complete'), /not found/);
    },
  });
  await bus.send('manual', [message('defer', { messageId: amqp('string', 'd-1') }), message('deadLetter')]);
  bus.start();
  const state = await until(async () => {
    const current = await bus.idle();
    return current.idle && current;
  });
  assert.deepEqual(state.entities, [
    { name: 'manual', trigger: true, waiting: 0, running: 0, deferred: 1, scheduled: 0 },
  ]);
  const [deferred] = broker.peek('manual');
  assert.deepEqual([deferred.messageId, deferred.properties], ['d-1', { attempt: 1, by: 'test' }]);
  const [dead] = broker.peek('manual/$deadletterqueue');
  assert.deepEqual(
    [dead.deadLetterReason, dead.deadLetterDescription, dead.properties.by],
    ['invalid', 'not an order', 'test'],
  );
});

test('nothing is received before start, and a large send is split below the size limit', async (t) => {
  const { bus } = await adapter(t);
  const received = [];
  await bus.subscribe({
    queue: 'batch',
    maxMessages: 10,
    async handler(messages) {
      for (const item of messages) {
        received.push(textOf(item).length);
        await bus.settle(item.lockToken, 'complete');
      }
    },
  });
  const sizes = [100_000, 120_000, 90_000, 200_000, 10];
  await bus.send(
    'batch',
    sizes.map((size) => message('x'.repeat(size))),
  );
  assert.deepEqual([(await bus.idle()).entities[0].waiting, received], [sizes.length, []]);
  bus.start();
  await until(async () => (await bus.idle()).idle);
  assert.deepEqual(received, sizes);
  await assert.rejects(bus.send('batch', [message('x'.repeat(300_000))]));
  await bus.send('batch', [message('after a refused message')]);
  await until(() => received.length === sizes.length + 1);
});

// @test-kind security: the host signs in to a loopback endpoint only, so a real namespace in the settings is never reached.
test('a connection string of another host is refused before any connection', async () => {
  for (const endpoint of ['sb://contoso.example.test:5671/', 'sb://127.0.0.1/', 'http://127.0.0.1:5672/', ''])
    await assert.rejects(
      connectRuntimeServiceBus({ connectionString: `Endpoint=${endpoint};SharedAccessKey=invented` }),
      (error) => /must name a loopback endpoint/.test(error.message) && !error.message.includes('invented'),
    );
});
