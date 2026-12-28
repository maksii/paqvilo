// @test-kind compatibility: message sessions and subscription rules of the local bus, https://learn.microsoft.com/azure/service-bus-messaging/message-sessions, .../topic-filters and .../service-bus-dead-letter-queues
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { messagingSettings } from '../lib/messaging-settings.mjs';
import { startEndpoints } from './support/azure-endpoints.mjs';

const MESSAGING = {
  local: {
    kind: 'local-queue',
    queues: {
      steps: { requiresSession: true, lockDurationMs: 5000, maxDeliveryCount: 2, deadLetterOnExpiration: true },
      plain: {},
    },
    topics: {
      events: {
        subscriptions: { all: {}, ordered: { requiresSession: true }, east: { filters: [{ sessionId: 'east' }] } },
      },
    },
  },
};
async function withBroker(t) {
  const clock = fixedClock();
  const { broker, store } = await startEndpoints(t, {
    clock,
    providers: { azureEndpoints: false, messaging: MESSAGING },
  });
  return { clock, broker, bus: broker.bus, store };
}
const bodies = (messages) => messages.map(({ body }) => body);
const send = (broker, ...items) =>
  broker.publish(
    'steps',
    items.map(([body, sessionId, options]) => ({ body, sessionId, ...options })),
  );
const lockLost = { code: 'SessionLockLost' };

test('a session has one holder, who alone receives its messages', async (t) => {
  const { broker } = await withBroker(t);
  await send(broker, [1, 'A'], [2, 'B'], [3, 'A']);
  await assert.rejects(broker.receive('steps'), { code: 'InvalidOperation' });
  await assert.rejects(broker.acceptSession('plain', { sessionId: 'A' }), { code: 'InvalidOperation' });
  const a = await broker.acceptSession('steps'),
    b = await broker.acceptSession('steps');
  assert.deepEqual([a.sessionId, b.sessionId], ['A', 'B']);
  await assert.rejects(broker.acceptSession('steps', { sessionId: 'A' }), { code: 'SessionCannotBeLocked' });
  await assert.rejects(broker.acceptSession('steps'), { code: 'Timeout' });
  assert.deepEqual(bodies(await broker.receive('steps', { maxMessages: 9, session: a.lockToken })), [1, 3]);
  assert.deepEqual(bodies(await broker.receive('steps', { maxMessages: 9, session: b.lockToken })), [2]);
});

test('renewal extends the session and its messages; a lost session counts a delivery and a released one does not', async (t) => {
  const { broker, bus, clock } = await withBroker(t);
  await send(broker, ['x', 'A']);
  let session = await broker.acceptSession('steps', { sessionId: 'A' });
  const take = async () => (await broker.receive('steps', { session: session.lockToken }))[0];
  let message = await take();
  await assert.rejects(broker.renewLock(message.lockToken), { code: 'InvalidOperation' });
  clock.advance(4000);
  const until = await broker.renewSession(session.lockToken);
  assert.equal(until, new Date(clock.now() + 5000).toISOString());
  clock.advance(4000);
  assert.equal(await broker.releaseSession(session.lockToken), true);
  await assert.rejects(broker.complete(message.lockToken), { code: 'MessageLockLost' });

  session = await broker.acceptSession('steps', { sessionId: 'A' });
  message = await take();
  assert.equal(message.deliveryCount, 1, 'the released delivery does not count');
  clock.advance(5000);
  await assert.rejects(take(), lockLost);
  await assert.rejects(broker.renewSession(session.lockToken), lockLost);
  assert.equal(await broker.releaseSession(session.lockToken), false);
  assert.equal(bus.holdsSession(session.lockToken), false);
  session = await broker.acceptSession('steps', { sessionId: 'A' });
  message = await take();
  assert.equal(message.deliveryCount, 2);
  await broker.complete(message.lockToken);
  await broker.releaseSession(session.lockToken);
});

test('a session state outlives its messages and locks; a session without one leaves nothing behind', async (t) => {
  const { broker, bus, store, clock } = await withBroker(t);
  const rows = () => store.state.tables.paqvilo_queuesession;
  let session = await broker.acceptSession('steps', { sessionId: 'A' });
  assert.equal(bus.sessionState(session.lockToken), null);
  await bus.setSessionState(session.lockToken, 'c3RhdGU=');
  await broker.releaseSession(session.lockToken);
  assert.equal(rows().length, 1);
  assert.deepEqual(bus.sessionIds('steps'), ['A']);
  assert.deepEqual(bus.sessionIds('steps', { updatedAfter: clock.now() }), []);
  assert.deepEqual(bus.sessionIds('steps', { updatedAfter: clock.now() - 1 }), ['A']);
  session = await broker.acceptSession('steps', { sessionId: 'A' });
  assert.equal(bus.sessionState(session.lockToken), 'c3RhdGU=');
  await bus.setSessionState(session.lockToken, null);
  await broker.releaseSession(session.lockToken);
  assert.deepEqual(rows(), []);
  await assert.rejects(bus.setSessionState(session.lockToken, 'eA=='), lockLost);
  // Nobody releases a session whose lock ended: the next accepted one clears it away.
  for (const sessionId of ['B', 'C', 'D']) {
    await broker.acceptSession('steps', { sessionId });
    clock.advance(5000);
  }
  assert.deepEqual(
    rows().map(({ sessionid }) => sessionid),
    ['D'],
  );
});

test('an expired message takes the waiting messages of its session along', async (t) => {
  const { broker, clock } = await withBroker(t);
  await send(broker, [1, 'A', { timeToLiveMs: 1000 }], [2, 'A'], [3, 'B']);
  clock.advance(1500);
  const session = await broker.acceptSession('steps');
  assert.equal(session.sessionId, 'B');
  assert.deepEqual(bodies(broker.peek('steps/$deadletterqueue')), [1, 2]);
  // The dead-letter queue is read without a session.
  assert.deepEqual(bodies(await broker.receive('steps/$deadletterqueue', { maxMessages: 5 })), [1, 2]);
});

test('a copy without a session goes to the dead-letter queue of the subscription that requires one', async (t) => {
  const { broker } = await withBroker(t);
  await broker.publish('events', [{ body: 'none' }, { body: 'one', sessionId: 'east' }]);
  assert.deepEqual(bodies(broker.peek('events/subscriptions/all')), ['none', 'one']);
  assert.deepEqual(bodies(broker.peek('events/subscriptions/east')), ['one'], 'a filter compares the session');
  assert.deepEqual(bodies(broker.peek('events/subscriptions/ordered')), ['one']);
  const [dead] = broker.peek('events/subscriptions/ordered/$deadletterqueue');
  assert.deepEqual(
    [dead.body, dead.deadLetterReason, dead.deadLetterDescription],
    ['none', 'Session ID is null', "Session enabled entity doesn't allow a message whose session identifier is null."],
  );
  await assert.rejects(broker.publish('steps', { body: 'none' }), { code: 'InvalidOperation' });
});

test('a waiting receiver gets a session as soon as a message arrives, and gives it back when it has gone', async (t) => {
  const { broker, bus } = await withBroker(t);
  const waiting = broker.acceptSession('steps', { waitMs: 15_000 });
  await send(broker, ['x', 'A']);
  const session = await waiting;
  assert.equal(session.sessionId, 'A');
  const gone = new AbortController();
  const other = broker.acceptSession('steps', { waitMs: 15_000, signal: gone.signal });
  gone.abort();
  assert.equal(await other, null);
  await broker.releaseSession(session.lockToken);
  assert.equal(bus.sessionIds('steps').length, 1);
  assert.equal((await broker.acceptSession('steps')).sessionId, 'A');
});

test('rules with an action give a subscription one copy each, and the other matching rules one together', async (t) => {
  const { broker, bus, store } = await withBroker(t);
  const rule = (name, expression, action = null) => ({
    name,
    filter: { type: 'sql', expression },
    action,
    createdOn: 1,
  });
  await bus.changeRules('events/subscriptions/all', () => [
    rule('plain-1', 'n > 0'),
    rule('plain-2', 'n > 1'),
    rule('double', 'n > 1', "SET n = n * 2; SET sys.To = p('route'); REMOVE route"),
    rule('never', 'n > 100', 'SET n = 0'),
  ]);
  await broker.publish('events', { body: 'x', properties: { n: 5, route: 'west' } });
  assert.deepEqual(
    broker.peek('events/subscriptions/all').map(({ to, properties }) => [to ?? null, properties]),
    [
      [null, { n: 5, route: 'west' }],
      ['west', { n: 10, RuleName: 'double' }],
    ],
  );
  assert.equal(store.state.tables.paqvilo_queuerule.length, 1, 'changed rules are part of the state');
  assert.equal(bus.rules('events/subscriptions/east')[0].filter.type, 'correlation');
  assert.throws(() => bus.rules('steps'), { code: 'InvalidOperation' });
});

test('requiresSession is a switch of a queue or subscription', () => {
  const settings = (queue) => ({ local: { kind: 'local-queue', queues: { steps: queue } } });
  assert.equal(messagingSettings(settings({ requiresSession: true })).local.queues.steps.requiresSession, true);
  assert.throws(() => messagingSettings(settings({ requiresSession: 'yes' })), /requiresSession/);
});
