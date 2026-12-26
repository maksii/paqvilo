// @test-kind contract: the in-process broker over the local message bus: declared queues, topics and subscriptions (https://learn.microsoft.com/azure/service-bus-messaging/service-bus-queues-topics-subscriptions) with synthetic messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { messagingSettings } from '../lib/messaging-settings.mjs';
import { startEndpoints } from './support/azure-endpoints.mjs';

const MESSAGING = {
  local: {
    kind: 'local-queue',
    queues: {
      orders: { maxDeliveryCount: 2, lockDurationMs: 5000 },
      expiring: { deadLetterOnExpiration: true },
      unique: { duplicateDetection: true },
    },
    topics: {
      events: {
        subscriptions: {
          billing: { filters: [{ to: 'billing' }] },
          urgent: { filters: [{ properties: { priority: 1 } }, { label: 'urgent' }] },
          audit: {},
        },
      },
      quiet: {},
    },
  },
};
async function withBroker(t, options = {}) {
  const clock = fixedClock();
  const { broker, notes, store } = await startEndpoints(t, {
    clock,
    providers: { azureEndpoints: false, messaging: MESSAGING },
    ...options,
  });
  return { clock, broker, notes, store };
}
/** Counts the saves of the state from now on. */
function countSaves(store) {
  const save = store.save.bind(store);
  const saves = { count: 0 };
  store.save = (...args) => {
    saves.count += 1;
    return save(...args);
  };
  return saves;
}
const bodies = (messages) => messages.map(({ body }) => body);
const lost = { code: 'MessageLockLost' };

test('a topic copies a message to every subscription with a matching filter', async (t) => {
  const { broker } = await withBroker(t);
  const sent = await broker.publish('events', [
    { body: 1, to: 'billing' },
    { body: 2, to: 'Billing' },
    { body: 3, properties: { priority: 1 } },
    { body: 4, label: 'urgent', to: 'billing' },
  ]);
  assert.deepEqual(
    sent.map(({ sequenceNumber }) => sequenceNumber),
    [1, 2, 3, 4],
  );
  const received = async (name) =>
    bodies(await broker.receive(`events/subscriptions/${name}`, { mode: 'receiveAndDelete', maxMessages: 10 }));
  assert.deepEqual(await received('billing'), [1, 4], 'a filter compares To with its case');
  assert.deepEqual(await received('urgent'), [3, 4]);
  assert.deepEqual(await received('audit'), [1, 2, 3, 4]);
  await broker.publish('quiet', { body: 'nobody listens' });
  await assert.rejects(broker.receive('events'), { code: 'NotAllowed' });
  await assert.rejects(broker.publish('events/subscriptions/audit', { body: 1 }), { code: 'NotAllowed' });
  await assert.rejects(broker.publish('missing', { body: 1 }), { code: 'EntityNotFound' });
  assert.equal(broker.resolve('ORDERS').name, 'orders', 'entity names compare without case');
});

// @test-kind observation: settlement outcomes, delivery counts and dead-letter reasons recorded from Azure Service Bus with its .NET client on 2026-12-22.
test('settlements, lock loss and the delivery limit behave as the service does', async (t) => {
  const { broker, clock } = await withBroker(t);
  await broker.publish('orders', { body: 'a', properties: { kept: 1 } });
  const [first] = await broker.receive('orders');
  await broker.abandon(first.lockToken, { properties: { attempt: 'one' } });
  assert.equal(await broker.abandon(first.lockToken), false, 'an abandon without a lock is no failure');
  await assert.rejects(broker.complete(first.lockToken), lost);
  const [second] = await broker.receive('orders');
  assert.deepEqual([second.sequenceNumber, second.deliveryCount], [first.sequenceNumber, 2]);
  assert.deepEqual(second.properties, { kept: 1, attempt: 'one' });
  clock.advance(4000);
  await broker.renewLock(second.lockToken);
  clock.advance(4000);
  await broker.bus.renewLock(second.lockToken);
  clock.advance(5000);
  for (const settle of ['complete', 'defer', 'deadLetter', 'renewLock'])
    await assert.rejects(broker[settle](second.lockToken), lost, settle);
  assert.equal(await broker.abandon(second.lockToken), false);

  const [dead] = await broker.receive('orders/$deadletterqueue');
  assert.deepEqual(
    [dead.deadLetterReason, dead.deadLetterDescription, dead.deliveryCount],
    ['MaxDeliveryCountExceeded', 'Message could not be consumed after 2 delivery attempts.', 3],
  );
  await broker.complete(dead.lockToken);

  await broker.publish('orders', { body: 'b' });
  const [bad] = await broker.receive('orders');
  await broker.deadLetter(bad.lockToken, {
    reason: 'invalid',
    description: 'not an order',
    properties: { by: 'test' },
  });
  const [letter] = await broker.receive('orders/$DeadLetterQueue');
  assert.deepEqual([letter.deadLetterReason, letter.deadLetterDescription], ['invalid', 'not an order']);
  assert.equal(letter.properties.by, 'test');
});

// @test-kind observation: scheduling, cancellation, deferral and expiry recorded from Azure Service Bus with its .NET client on 2026-12-22.
test('scheduled, deferred and expiring messages behave as the service does', async (t) => {
  const { broker, clock } = await withBroker(t);
  const due = new Date(clock.now() + 60_000);
  const later = await broker.schedule('orders', { body: 'later' }, due);
  const never = await broker.schedule('orders', { body: 'never' }, due);
  await broker.cancelScheduled('orders', never);
  await broker.cancelScheduled('orders', never);
  await assert.rejects(broker.cancelScheduled('orders', 99), { code: 'MessageNotFound' });
  const past = await broker.schedule('orders', { body: 'past' }, new Date(clock.now() - 1000));
  const [now, ...none] = await broker.receive('orders', { maxMessages: 10 });
  assert.deepEqual([now.body, now.sequenceNumber, none.length], ['past', past, 0]);
  await broker.complete(now.lockToken);
  clock.advance(60_000);
  const [active] = await broker.receive('orders');
  assert.equal(active.body, 'later');
  assert.ok(active.sequenceNumber > past && active.sequenceNumber !== later, 'activation gives a new number');

  await broker.defer(active.lockToken);
  assert.deepEqual(await broker.receive('orders'), []);
  const [deferred] = await broker.receiveDeferred('orders', [active.sequenceNumber]);
  await assert.rejects(broker.receiveDeferred('orders', [active.sequenceNumber]), { code: 'MessageNotFound' });
  await broker.complete(deferred.lockToken);

  await broker.publish('expiring', { body: 'short', timeToLiveMs: 1000 });
  await broker.publish('orders', { body: 'dropped', timeToLiveMs: 1000 });
  clock.advance(1000);
  const [expired] = await broker.receive('expiring/$deadletterqueue');
  assert.deepEqual(
    [expired.deadLetterReason, expired.deadLetterDescription],
    ['TTLExpiredException', 'The message expired and was dead lettered.'],
  );
  assert.deepEqual(await broker.receive('orders/$deadletterqueue'), [], 'only where the entity asks for it');
});

test('duplicate detection keeps one of two messages with one id, only where it is declared', async (t) => {
  const { broker } = await withBroker(t);
  for (const entity of ['unique', 'orders']) {
    await broker.publish(entity, { body: 1, messageId: 'm' });
    await broker.publish(entity, { body: 2, messageId: 'm' });
  }
  assert.deepEqual(bodies(await broker.receive('unique', { maxMessages: 5 })), [1]);
  assert.deepEqual(bodies(await broker.receive('orders', { maxMessages: 5 })), [1, 2]);
});

test('a subscriber completes, retries and settles itself, and whenIdle waits for it', async (t) => {
  const { broker, notes } = await withBroker(t);
  const seen = [];
  broker.subscribe('orders', {
    maxConcurrentCalls: 2,
    async handler(message, actions) {
      seen.push([message.body, message.deliveryCount]);
      if (message.body === 'fails') throw new Error('invented failure');
      if (message.body === 'bad') await actions.deadLetter({ reason: 'invalid' });
    },
  });
  assert.equal(broker.idle(), true);
  await broker.publish('orders', [{ body: 'good' }, { body: 'fails' }, { body: 'bad' }]);
  assert.equal(await broker.whenIdle(), true);
  assert.deepEqual(seen.sort(), [
    ['bad', 1],
    ['fails', 1],
    ['fails', 2],
    ['good', 1],
  ]);
  const dead = broker.peek('orders/$deadletterqueue').map(({ body, deadLetterReason }) => [body, deadLetterReason]);
  assert.deepEqual(dead.sort(), [
    ['bad', 'invalid'],
    ['fails', 'MaxDeliveryCountExceeded'],
  ]);
  assert.deepEqual([...new Set(notes.map(({ code }) => code))], ['MESSAGE_RECEIVE_FAILED']);
  assert.ok(!JSON.stringify(notes).includes('invented failure'), 'a handler error text stays out of diagnostics');
  await broker.publish('events', { body: 'x' });
  await broker.receive('events/subscriptions/audit');
  assert.equal(broker.idle(['events/subscriptions/audit']), false, 'a lock another consumer holds counts');
  assert.equal(await broker.whenIdle({ entities: ['events/subscriptions/audit'], timeoutMs: 40 }), false);
});

test('messaging settings refuse unclear entity declarations', () => {
  const parse = (local) => () => messagingSettings({ local: { kind: 'local-queue', ...local } });
  for (const [local, expected] of [
    [{ queues: { orders: { maxDeliveryCount: 0 } } }, /queues\.orders\.maxDeliveryCount/],
    [{ queues: { orders: { deadLetterOnExpiration: 'yes' } } }, /deadLetterOnExpiration must be a boolean/],
    [{ queues: { 'a/b': {} } }, /queues names/],
    [{ queues: { orders: {} }, topics: { Orders: {} } }, /already declares/],
    [{ topics: { events: { subscriptions: { a: { filters: [{}] } } } } }, /at least one field/],
    [{ topics: { events: { subscriptions: { a: { filters: [{ sql: '1=1' }] } } } } }, /Unknown .*'sql'/],
  ])
    assert.throws(parse(local), expected);
});

// @test-kind compatibility: a dead-letter queue is read by a normal receiver (https://learn.microsoft.com/azure/service-bus-messaging/service-bus-dead-letter-queues).
test('a deferred message that is dead-lettered is received from the dead-letter queue', async (t) => {
  const { broker, clock } = await withBroker(t);
  const { bus } = broker;
  async function deferred(entity, options) {
    await broker.publish(entity, { body: 'set aside', ...options });
    const [first] = await broker.receive(entity);
    await broker.defer(first.lockToken);
    return first.sequenceNumber;
  }
  const again = async (entity, number) => (await broker.receiveDeferred(entity, [number]))[0].lockToken;
  const ways = {
    DeadLettered: async () => broker.deadLetter(await again('orders', await deferred('orders'))),
    MaxDeliveryCountExceeded: async () => broker.abandon(await again('orders', await deferred('orders'))),
    'MaxDeliveryCountExceeded after an expired lock': async () => {
      await again('orders', await deferred('orders'));
      clock.advance(5000);
    },
    TTLExpiredException: async () => {
      await deferred('expiring', { timeToLiveMs: 1000 });
      clock.advance(1000);
    },
  };
  for (const [way, run] of Object.entries(ways)) {
    await run();
    const letters = `${way === 'TTLExpiredException' ? 'expiring' : 'orders'}/$deadletterqueue`;
    assert.equal(bus.ready(letters), true, way);
    const [letter] = await bus.receive(letters, { amqp: true });
    assert.deepEqual([letter.body, letter.setAside], ['set aside', null], way);
    assert.equal(letter.deadLetterReason, way.split(' ')[0]);
    // A message deferred in the dead-letter queue itself stays set aside, also after an abandon.
    await broker.defer(letter.lockToken);
    assert.deepEqual(await broker.receive(letters), []);
    await broker.abandon(await again(letters, letter.sequenceNumber));
    assert.deepEqual(await broker.receive(letters), []);
    await broker.complete(await again(letters, letter.sequenceNumber));
  }
  await deferred('orders');
  const delivered = Promise.withResolvers();
  broker.subscribe('orders/$deadletterqueue', { handler: (message) => delivered.resolve(message.body) });
  const [{ sequenceNumber }] = broker.peek('orders');
  await broker.deadLetter(await again('orders', sequenceNumber));
  assert.equal(await delivered.promise, 'set aside', 'a waiting consumer gets it too');
});

test('a subscription goes on when the state cannot be saved while a message is settled', async (t) => {
  const { broker, clock, notes, store } = await withBroker(t);
  const refused = Promise.withResolvers(),
    delivered = Promise.withResolvers();
  const save = store.save.bind(store);
  let calls = 0,
    failures = 0;
  const unhandled = [];
  const listen = (error) => unhandled.push(error);
  process.on('unhandledRejection', listen);
  t.after(() => process.off('unhandledRejection', listen));
  const subscription = broker.subscribe('orders', {
    handler(message) {
      calls += 1;
      if (calls > 1) return delivered.resolve(message.deliveryCount);
      store.save = async () => {
        failures += 1;
        if (failures === 2) refused.resolve(); // neither complete nor abandon is stored
        throw Object.assign(new Error('invented full disk'), { code: 'ENOSPC' });
      };
      return undefined;
    },
  });
  await broker.publish('orders', { body: 'a' });
  await refused.promise;
  await new Promise((resolve) => setImmediate(resolve));
  store.save = save;
  assert.deepEqual(unhandled, []);
  assert.deepEqual([...new Set(notes.map(({ code }) => code))], ['MESSAGE_RECEIVE_FAILED']);
  clock.advance(5000);
  assert.equal(await delivered.promise, 2, 'the message returns when its lock has expired');
  await subscription.close();
});

test('an empty receive does not save the state, and nothing that becomes due is missed', async (t) => {
  const { broker, clock, store } = await withBroker(t);
  const { bus } = broker;
  const saves = countSaves(store);
  const quiet = async (entity, options) => {
    const before = saves.count;
    assert.deepEqual(await bus.receive(entity, options), []);
    assert.equal(saves.count, before, entity);
  };
  await quiet('orders');
  await quiet('orders', { waitMs: 60 });
  await quiet('orders/$deadletterqueue');
  await assert.rejects(bus.receive('orders', { maxMessages: 0 }), { code: 'InvalidRequest' });

  // A receive takes its place behind a send that nobody has awaited yet.
  const [, [first]] = await Promise.all([bus.send('orders', 1), bus.receive('orders')]);
  assert.equal(first.body, 1);
  await quiet('orders'); // locked
  clock.advance(5000);
  const [again] = await bus.receive('orders');
  assert.equal(again.deliveryCount, 2, 'the lock expired');
  clock.advance(5000);
  assert.equal((await bus.receive('orders/$deadletterqueue'))[0].body, 1, 'the main queue fills the dead-letter queue');

  const due = new Date(clock.now() + 1000);
  await bus.send('orders', 'later', { scheduledEnqueueTime: due });
  await bus.send('events', 'topic', { scheduledEnqueueTime: due });
  await quiet('orders');
  await quiet('events/subscriptions/audit');
  clock.advance(1000);
  assert.deepEqual(bodies(await bus.receive('orders')), ['later']);
  assert.deepEqual(bodies(await bus.receive('events/subscriptions/audit')), ['topic']);
});

test('every way to the bus finds a declared entity whatever the case of its name', async (t) => {
  const { broker, clock, store } = await withBroker(t);
  const { bus } = broker;
  await bus.send('Orders', 1);
  await bus.sendBatch('ORDERS', [{ body: 2 }]);
  await store.transact(() => void bus.sendInTransaction('oRders', 3));
  assert.deepEqual(bus.entities(), ['orders']);
  assert.equal(bus.stats('Orders').active, 3);
  assert.deepEqual([...bus.statsByEntity(['Orders']).keys()], ['orders']);
  assert.equal(bus.ready('ORDERS'), true);
  assert.deepEqual(bodies(bus.peek('Orders')), [1, 2, 3]);
  const [first] = await bus.receive('Orders');
  assert.equal(first.entity, 'orders');
  await bus.defer(first.lockToken);
  const [deferred] = await bus.receiveDeferred('ORDERS', [first.sequenceNumber]);
  await bus.deadLetter(deferred.lockToken);
  assert.deepEqual(bodies(await bus.receive('Orders/$DeadLetterQueue')), [1]);
  const later = await bus.send('Orders', 4, { scheduledEnqueueTime: clock.now() + 1000 });
  await bus.cancelScheduled('ORDERS', [later.sequenceNumber]);
  await bus.send('Events', { id: 5 });
  assert.deepEqual(bodies(await bus.receive('EVENTS/Subscriptions/Audit')), [{ id: 5 }]);
  await bus.send('Undeclared', 6);
  assert.deepEqual([bus.stats('Undeclared').active, bus.stats('undeclared').active], [1, 0], 'other names are kept');
});

test('messages stored before a queue was declared with another case are delivered', async (t) => {
  const { broker, store } = await withBroker(t);
  const { bus } = broker;
  await bus.sendBatch('orders', [{ body: 'old' }, { body: 'older letter' }]);
  await store.transact(() => {
    const rows = store.state.tables.paqvilo_queuemessage;
    rows[0].entity = 'Orders';
    Object.assign(rows[1], { entity: 'Orders/$deadletterqueue' });
  });
  await bus.send('orders', 'new');
  assert.deepEqual([bus.stats('orders').active, bus.stats('orders').deadLettered], [2, 1]);
  assert.equal(bus.ready('orders'), true);
  const received = await bus.receive('orders', { maxMessages: 5 });
  assert.deepEqual(bodies(received).sort(), ['new', 'old']);
  assert.equal(new Set(received.map(({ sequenceNumber }) => sequenceNumber)).size, 2);
  assert.deepEqual(bodies(await bus.receive('orders/$deadletterqueue')), ['older letter']);
  assert.deepEqual([...new Set(store.state.tables.paqvilo_queuemessage.map(({ entity }) => entity))].sort(), [
    'orders',
    'orders/$deadletterqueue',
  ]);
});
