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
  const { broker, notes } = await startEndpoints(t, {
    clock,
    providers: { azureEndpoints: false, messaging: MESSAGING },
    ...options,
  });
  return { clock, broker, notes };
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
