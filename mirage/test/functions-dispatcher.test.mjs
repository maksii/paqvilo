// @test-kind observation: queue, topic, settlement and dead-letter results recorded 2026-12-22 from a Standard Service Bus namespace with Azure.Messaging.ServiceBus 7.21.0 (two runs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { amqp, dataBody, messageBody } from '../lib/functions-amqp.mjs';
import { createLocalDispatcher } from '../lib/functions-dispatcher.mjs';

const message = (text, { to, annotations = {} } = {}) => ({
  properties: to ? { to: amqp('string', to) } : {},
  applicationProperties: {},
  annotations,
  body: dataBody(Buffer.from(text)),
});
const text = (item) => messageBody(item).toString();
const settled = async (bus) => {
  while (!bus.idle().idle) await new Promise(setImmediate);
  return bus.idle();
};
/** Subscribes and records every delivery; `act(message)` settles it, or leaves it to be returned. */
function reader(bus, target, act = ({ lockToken }) => bus.settle(lockToken, 'complete')) {
  const seen = [];
  bus.subscribe({
    ...target,
    async handler(messages) {
      for (const item of messages) {
        seen.push(item);
        await act(item);
      }
    },
  });
  return seen;
}
const waiting = (state, name) => state.entities.find((entity) => entity.name === name)?.waiting;

test('a To filter is case-sensitive and an unmatched message is dropped without an error', async () => {
  const bus = createLocalDispatcher({ filters: new Map([['orders/subscriptions/billing', 'billing']]) });
  const all = reader(bus, { topic: 'orders', subscription: 'all' });
  const billing = reader(bus, { topic: 'orders', subscription: 'billing' });
  await bus.send('ORDERS', [message('a', { to: 'billing' }), message('b', { to: 'BILLING' }), message('c')]);
  await settled(bus);
  assert.deepEqual([all.map(text), billing.map(text)], [['a', 'b', 'c'], ['a']]);
  const filtered = createLocalDispatcher({ filters: new Map([['orders/subscriptions/billing', 'billing']]) });
  reader(filtered, { topic: 'orders', subscription: 'billing' });
  await filtered.send('orders', [message('dropped')]);
  assert.equal((await settled(filtered)).unmatched, 1);
});

test('an abandoned message returns with its changes until its deliveries are used', async () => {
  const bus = createLocalDispatcher({ maxDeliveryCount: 2 });
  const seen = reader(bus, { queue: 'work' }, ({ lockToken, deliveryCount }) =>
    bus.settle(lockToken, 'abandon', { properties: { attempt: amqp('int', deliveryCount) } }),
  );
  await bus.send('work', [message('a')]);
  await settled(bus);
  assert.deepEqual(
    seen.map((item) => [item.deliveryCount, item.sequenceNumber, item.applicationProperties.attempt?.value]),
    [
      [1, 1, undefined],
      [2, 1, 1],
    ],
  );
  const [dead] = await (async (items) => (await settled(bus), items))(reader(bus, { queue: 'work/$DeadLetterQueue' }));
  assert.equal(dead.applicationProperties.DeadLetterReason.value, 'MaxDeliveryCountExceeded');
  assert.equal(
    dead.applicationProperties.DeadLetterErrorDescription.value,
    'Message could not be consumed after 2 delivery attempts.',
  );
});

// @test-kind compatibility: https://learn.microsoft.com/azure/service-bus-messaging/service-bus-dead-letter-queues: messages stay in a dead-letter queue until they are completed, and cannot be dead-lettered from it.
test('a dead-letter queue keeps its message however often its trigger fails', async () => {
  const bus = createLocalDispatcher({ maxDeliveryCount: 2 });
  reader(bus, { queue: 'work' }, () => {});
  const refused = [];
  const dead = reader(bus, { queue: 'work/$DeadLetterQueue' }, ({ lockToken }) => {
    if (dead.length === 2)
      assert.throws(
        () => bus.settle(lockToken, 'deadLetter'),
        (error) => refused.push(error.message),
      );
    if (dead.length === 5) bus.settle(lockToken, 'complete');
  });
  await bus.send('work', [message('a')]);
  const state = await settled(bus);
  // Two deliveries in the queue, the refused third, then those of the dead-letter queue.
  assert.deepEqual(
    dead.map((item) => [text(item), item.deliveryCount, item.applicationProperties.DeadLetterReason.value]),
    [4, 5, 6, 7, 8].map((count) => ['a', count, 'MaxDeliveryCountExceeded']),
  );
  assert.deepEqual(refused, ['A dead-lettered message cannot be dead-lettered again.']);
  assert.deepEqual(
    state.entities.map(({ name, waiting }) => [name, waiting]),
    [
      ['work', 0],
      ['work/$deadletterqueue', 0],
    ],
  );
});

test('dead-letter and defer take a message out of its queue, and a used lock is refused', async () => {
  const bus = createLocalDispatcher();
  const actions = { a: ['deadLetter', { reason: 'invented', description: 'why' }], b: ['defer'], c: ['complete'] };
  const seen = reader(bus, { queue: 'work' }, (item) => bus.settle(item.lockToken, ...actions[text(item)]));
  await bus.send('work', [message('a'), message('b'), message('c')]);
  const state = await settled(bus);
  assert.equal(waiting(state, 'work/$deadletterqueue'), 1);
  assert.equal(state.entities[0].deferred, 1);
  assert.throws(() => bus.settle(seen[2].lockToken, 'complete'), /LockToken .* not found/);
});

test('a scheduled message waits, gets a new sequence number and can be cancelled', async () => {
  const bus = createLocalDispatcher();
  const later = (ms) => ({ annotations: { 'x-opt-scheduled-enqueue-time': amqp('timestamp', Date.now() + ms) } });
  const seen = reader(bus, { queue: 'work' });
  const [cancelled] = await bus.send('work', [message('never', later(3_600_000))]);
  const [scheduled] = await bus.send('work', [message('soon', later(30))]);
  const [past] = await bus.send('work', [message('past', later(-1000))]);
  assert.equal(bus.idle().scheduled, 2);
  await bus.cancel('work', [cancelled]);
  await assert.rejects(bus.cancel('work', [999]), /No scheduled message/);
  while (seen.length < 2) await new Promise(setImmediate);
  assert.deepEqual(seen.map(text), ['past', 'soon']);
  assert.equal(seen[0].sequenceNumber, past);
  assert.ok(seen[1].sequenceNumber > scheduled);
  await bus.close();
});

// @test-kind contract: the dispatcher returns an unsettled message at once instead of waiting for a lock to expire, and keeps messages a worker sent before its triggers were known.
test('unsettled messages return, batches keep their size and early messages reach every subscription', async () => {
  const bus = createLocalDispatcher({ maxDeliveryCount: 3 });
  await bus.send('orders', [message('early')]);
  const one = reader(bus, { topic: 'orders', subscription: 'one' });
  const two = reader(bus, { topic: 'orders', subscription: 'two' }, () => {});
  while (one.length < 1 || two.length < 3) await new Promise(setImmediate);
  assert.equal(waiting(await settled(bus), 'orders/subscriptions/two/$deadletterqueue'), 1);
  const sizes = [];
  await bus.send(
    'many',
    ['a', 'b', 'c'].map((item) => message(item)),
  );
  bus.subscribe({
    queue: 'many',
    maxMessages: 2,
    async handler(messages) {
      sizes.push(messages.length);
      for (const { lockToken } of messages) bus.settle(lockToken, 'complete');
    },
  });
  await settled(bus);
  assert.deepEqual(sizes, [2, 1]);
  await bus.close();
  await assert.rejects(bus.send('many', []), /closed/);
});
