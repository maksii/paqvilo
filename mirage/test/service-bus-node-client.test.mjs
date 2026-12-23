// @test-kind compatibility: the frames that @azure/service-bus 7.10 for Node.js sends (AMQP 1.0 with its rhea transport), written with this repository's own codec: https://learn.microsoft.com/azure/service-bus-messaging/service-bus-amqp-request-response
import test from 'node:test';
import assert from 'node:assert/strict';
import { CODE, described, encodeMessage, int, sym, uint } from '../lib/amqp-client.mjs';
import { amqpConnection, busToken, SAS_TOKEN_TYPE, startEndpoints } from './support/azure-endpoints.mjs';

const MESSAGING = {
  local: {
    kind: 'local-queue',
    queues: { orders: {}, steps: { requiresSession: true }, short: { requiresSession: true, lockDurationMs: 1000 } },
    topics: { events: { subscriptions: { billing: { filters: [{ to: 'billing' }] }, all: {} } } },
  },
};
const ACCEPTED = described(CODE.accepted, []);
const FILTER = 'com.microsoft:session-filter';
const TIMEOUT = 'com.microsoft:timeout';
const text = (delivery) => delivery.body.toString('utf8');
const message = (body, { id = null, to = null, session } = {}) =>
  encodeMessage({
    properties: [id, null, to, ...(session ? [...Array(7).fill(null), session] : [])],
    body: Buffer.from(body),
  });
/** Signs in as the client does: SASL ANONYMOUS, then a token for each address through a link without a target address. */
async function nodeClient(t) {
  const fixture = await startEndpoints(t, { providers: { messaging: MESSAGING } });
  const { port } = new URL(fixture.serviceBus.Endpoint);
  const amqp = await amqpConnection(t, { port: Number(port), mechanism: 'ANONYMOUS' });
  const cbs = await amqp.requests('$cbs', { byName: true });
  const allow = async (address) => {
    const resource = `sb://127.0.0.1:${port}/${address}`;
    const { applicationProperties } = await cbs.call(
      { operation: 'put-token', name: resource, type: SAS_TOKEN_TYPE },
      busToken(resource, { key: fixture.serviceBus.SharedAccessKey }),
    );
    return applicationProperties['status-code'];
  };
  const management = async (address) => {
    await allow(`${address}/$management`);
    const { call } = await amqp.requests(`${address}/$management`);
    return async (operation, body) => {
      const reply = await call({ operation: `com.microsoft:${operation}` }, new Map(Object.entries(body)));
      const { statusCode: status, errorCondition: condition } = reply.applicationProperties;
      return { status, condition, body: reply.body };
    };
  };
  return { ...fixture, amqp, allow, management };
}
const sessionLink = (amqp, address, id, { wait = 20_000, ...options } = {}) =>
  amqp.link(address, {
    filter: new Map([[sym(FILTER), id]]),
    properties: new Map([[sym(TIMEOUT), uint(wait)]]),
    ...options,
  });
const dead = (broker, entity) =>
  broker.peek(`${entity}/$deadletterqueue`).map(({ body, deadLetterReason }) => [body, deadLetterReason]);

test('the reply of a request goes to the link that its reply-to names when the link has no target address', async (t) => {
  const { amqp, allow } = await nodeClient(t);
  assert.equal(await allow('orders'), 202);
  assert.equal(await allow('events'), 202);
  const sender = await amqp.link('orders', { role: 'sender' });
  assert.equal((await sender.send(message('hello'))).descriptor, CODE.accepted);
  assert.equal(await allow('events/Subscriptions/billing'), 202);
  const topic = await amqp.link('events', { role: 'sender' });
  await topic.send(message('for billing', { to: 'billing' }));
  await topic.send(message('for others', { to: 'shipping' }));
  for (const [address, expected] of [
    ['orders', ['hello']],
    ['events/Subscriptions/billing', ['for billing']],
  ]) {
    await allow(address);
    const receiver = await amqp.link(address);
    receiver.grant(5);
    const got = await receiver.receive();
    assert.deepEqual([text(got)], expected);
    assert.equal((await receiver.settle(got.id, ACCEPTED)).descriptor, CODE.accepted);
    receiver.grant(5, { drain: true });
    await receiver.drained();
  }
});

test('a request whose reply has no receiver is refused and changes nothing', async (t) => {
  const { amqp, allow, broker } = await nodeClient(t);
  await allow('orders/$management');
  const sender = await amqp.link('orders/$management', { role: 'sender' });
  const later = encodeMessage({ body: Buffer.from('later') });
  const request = encodeMessage({
    properties: ['r-1', null, null, null, 'no-such-link'],
    applicationProperties: { operation: 'com.microsoft:schedule-message' },
    body: new Map([['messages', [new Map([['message', later]])]]]),
  });
  const outcome = await sender.send(request);
  assert.equal(outcome.descriptor, CODE.rejected);
  assert.equal(outcome.value[0].value[0], 'amqp:invalid-field');
  assert.deepEqual(broker.peek('orders'), []);
});

test('a receiver reads the id that the broker gave a message without one', async (t) => {
  const { amqp, allow, broker } = await nodeClient(t);
  await allow('orders');
  const sender = await amqp.link('orders', { role: 'sender' });
  for (const id of [null, 'mine', 7]) await sender.send(message('body', { id }));
  const stored = broker.peek('orders').map(({ messageId }) => messageId);
  const receiver = await amqp.link('orders', { settled: true });
  receiver.grant(3);
  const ids = [];
  while (ids.length < 3) ids.push((await receiver.receive()).properties[0]);
  assert.match(ids[0], /^[0-9a-f-]{36}$/);
  assert.equal(ids[0], stored[0]);
  assert.deepEqual(ids.slice(1), ['mine', 7]);
});

test('an oversized message gets an outcome before its link ends', async (t) => {
  const { amqp, allow } = await nodeClient(t);
  await allow('orders');
  const sender = await amqp.link('orders', { role: 'sender' });
  const outcome = await sender.send(message('x'.repeat(300_000)));
  assert.equal(outcome.descriptor, CODE.rejected);
  assert.equal(outcome.value[0].value[0], 'amqp:link:message-size-exceeded');
  assert.equal((await sender.detached()).fields[2].value[0], 'amqp:link:message-size-exceeded');
});

test('a session receiver gets the messages of one session, in order, with its lock, state and renewal', async (t) => {
  const { amqp, allow, management, broker } = await nodeClient(t);
  await allow('steps');
  const sender = await amqp.link('steps', { role: 'sender' });
  for (const [body, session] of [
    ['a1', 'A'],
    ['b1', 'B'],
    ['a2', 'A'],
  ])
    await sender.send(message(body, { session }));
  const before = Date.now();
  const next = await sessionLink(amqp, 'steps', null);
  const [source, properties] = [next.attach[5].value, next.attach[13]];
  assert.equal(source[0], 'steps');
  assert.equal(source[7][FILTER], 'A', 'the session with the oldest message');
  const ticks = properties['com.microsoft:locked-until-utc'];
  const lockedUntil = Number((ticks - 621355968000000000n) / 10_000n);
  assert.ok(lockedUntil > before && lockedUntil < before + 120_000, String(lockedUntil));
  const taken = await sessionLink(amqp, 'steps', 'A');
  assert.equal(taken.error[0], 'com.microsoft:session-cannot-be-locked');

  next.grant(5);
  const first = await next.receive(),
    second = await next.receive();
  assert.deepEqual([text(first), text(second), first.properties[10]], ['a1', 'a2', 'A']);
  assert.equal((await next.settle(first.id, ACCEPTED)).descriptor, CODE.accepted);

  const call = await management('steps');
  const session = { 'session-id': 'A' };
  assert.equal((await call('get-session-state', session)).body['session-state'], null);
  assert.equal(
    (await call('set-session-state', { ...session, 'session-state': Buffer.from('{"step":1}') })).status,
    200,
  );
  assert.equal((await call('get-session-state', session)).body['session-state'].toString(), '{"step":1}');
  assert.ok((await call('renew-session-lock', session)).body.expiration.getTime() >= lockedUntil);
  const peeked = await call('peek-message', { ...session, 'from-sequence-number': 0n, 'message-count': 5 });
  assert.equal(peeked.body.messages.length, 1, 'the other session stays out of the list');
  const other = await call('get-session-state', { 'session-id': 'B' });
  assert.deepEqual([other.status, other.condition], [410, 'com.microsoft:session-lock-lost']);
  const listed = await call('get-message-sessions', {
    'last-updated-time': new Date(253402300800000),
    skip: int(0),
    top: int(9),
  });
  assert.deepEqual(listed.body['sessions-ids'], ['A', 'B']);

  // Closing gives the message back without a counted delivery, and the state stays.
  next.detach();
  await next.detached();
  const again = await sessionLink(amqp, 'steps', 'A');
  again.grant(1);
  const redelivered = await again.receive();
  assert.deepEqual([text(redelivered), redelivered.header[4]], ['a2', 0]);
  assert.equal((await call('get-session-state', session)).body['session-state'].toString(), '{"step":1}');
  assert.equal(broker.peek('steps').length, 2);
});

test('a receiver that waits for any session gets the first one, or a timeout, and may leave while it waits', async (t) => {
  const { amqp, allow, broker } = await nodeClient(t);
  await allow('steps');
  const none = await sessionLink(amqp, 'steps', null, { wait: 50 });
  assert.equal(none.error[0], 'com.microsoft:timeout');
  const waiting = sessionLink(amqp, 'steps', null);
  await broker.publish('steps', { body: 'now', sessionId: 'late' });
  const link = await waiting;
  assert.equal(link.attach[5].value[7][FILTER], 'late');
  // A named session can be empty.
  assert.equal((await sessionLink(amqp, 'steps', 'empty')).attach[5].value[7][FILTER], 'empty');
});

test('messages and receivers without a session are refused on an entity that requires sessions', async (t) => {
  const { amqp, allow, broker } = await nodeClient(t);
  await allow('steps');
  const sender = await amqp.link('steps', { role: 'sender' });
  const outcome = await sender.send(message('lost'));
  assert.deepEqual([outcome.descriptor, outcome.value[0].value[0]], [CODE.rejected, 'amqp:not-allowed']);
  assert.equal((await amqp.link('steps')).error[0], 'amqp:not-allowed');
  assert.deepEqual(broker.peek('steps'), []);
  assert.equal((await amqp.link('steps/$deadletterqueue')).error, undefined, 'the dead-letter queue has no sessions');
});

test('a receiver whose session lock ends hears it, and the message counts as delivered', async (t) => {
  const { amqp, allow, broker } = await nodeClient(t);
  await allow('short');
  await broker.publish('short', { body: 'slow', sessionId: 'S' });
  const link = await sessionLink(amqp, 'short', 'S');
  link.grant(1);
  await link.receive();
  assert.equal((await link.detached()).fields[2].value[0], 'com.microsoft:session-lock-lost');
  const again = await sessionLink(amqp, 'short', 'S');
  again.grant(1);
  assert.equal((await again.receive()).header[4], 1);
});

test('rules of a subscription are listed, removed and added, and select and change its messages', async (t) => {
  const { allow, amqp, broker, management } = await nodeClient(t);
  const call = await management('events/Subscriptions/all');
  const page = { skip: int(0), top: int(100) };
  const rules = async () =>
    ((await call('enumerate-rules', page)).body?.rules ?? []).map(({ 'rule-description': { descriptor, value } }) => {
      assert.equal(descriptor, 0x0000013700000004);
      const [filter, action, name] = value;
      return [name, filter.descriptor, filter.value[0] ?? null, action.descriptor, action.value[0] ?? null];
    });
  assert.deepEqual(await rules(), [['$Default', 0x1370000007, null, 0x0000013700000005, null]]);
  assert.equal((await call('remove-rule', { 'rule-name': '$Default' })).status, 200);
  assert.equal((await call('enumerate-rules', page)).status, 204);
  const missing = await call('remove-rule', { 'rule-name': '$Default' });
  assert.deepEqual([missing.status, missing.condition], [404, 'amqp:not-found']);

  const add = (name, description) =>
    call('add-rule', { 'rule-name': name, 'rule-description': new Map(Object.entries(description)) });
  const expression = "quantity > 5 AND sys.Label = 'order'";
  const sql = {
    'sql-filter': new Map([['expression', expression]]),
    'sql-rule-action': new Map([['expression', "SET priority = 'high'; REMOVE draft"]]),
  };
  assert.equal((await add('large', sql)).status, 200);
  const correlation = new Map([
    ['to', 'east'],
    ['properties', new Map([['kind', int(1)]])],
  ]);
  assert.equal((await add('east', { 'correlation-filter': correlation })).status, 200);
  assert.deepEqual(await rules(), [
    ['large', 0x1370000006, expression, 0x0000013700000006, "SET priority = 'high'; REMOVE draft"],
    ['east', 0x1370000009, null, 0x0000013700000005, null],
  ]);
  const taken = await add('east', { 'correlation-filter': correlation });
  assert.deepEqual([taken.status, taken.condition], [409, 'com.microsoft:entity-already-exists']);
  const wrong = await add('wrong', { 'sql-filter': new Map([['expression', 'quantity >']]) });
  assert.deepEqual([wrong.status, wrong.condition], [400, 'amqp:invalid-field']);

  await allow('events');
  const sender = await amqp.link('events', { role: 'sender' });
  const send = (body, [to, label], applicationProperties) =>
    sender.send(encodeMessage({ properties: [body, null, to, label], applicationProperties, body: Buffer.from(body) }));
  await send('small', [null, 'order'], { quantity: 1 });
  await send('large', [null, 'order'], { quantity: 9, draft: true });
  await send('east', ['east'], { kind: 1 });
  await send('west', ['west'], { kind: 1 });
  assert.deepEqual(
    broker.peek('events/subscriptions/all').map(({ body, properties }) => [body, properties]),
    [
      ['large', { quantity: 9, priority: 'high', RuleName: 'large' }],
      ['east', { kind: 1 }],
    ],
  );
  const receiver = await amqp.link('events/Subscriptions/all', { settled: true });
  receiver.grant(1);
  assert.deepEqual((await receiver.receive()).applicationProperties, {
    quantity: 9,
    priority: 'high',
    RuleName: 'large',
  });
  await send('text', [null, 'order'], { quantity: 'many' });
  assert.equal(dead(broker, 'events/subscriptions/all').length, 1, 'a filter that cannot be evaluated dead-letters');
});

test('a correlation filter without custom properties is listed with an empty map of them', async (t) => {
  const { management } = await nodeClient(t);
  const call = await management('events/Subscriptions/billing');
  const listed = async () =>
    (await call('enumerate-rules', { skip: int(0), top: int(100) })).body.rules.map((rule) => {
      const [filter, action, name] = rule['rule-description'].value;
      return [name, action.descriptor, filter.value[2], filter.value[8]];
    });
  // The official Node.js and .NET clients fail on null in that place.
  assert.deepEqual(await listed(), [['filter-1', 0x0000013700000005, 'billing', {}]]);
  const added = await call('add-rule', {
    'rule-name': 'urgent',
    'rule-description': new Map([
      ['correlation-filter', new Map([['to', 'urgent']])],
      ['sql-rule-action', new Map([['expression', "SET priority = 'high'"]])],
    ]),
  });
  assert.equal(added.status, 200);
  assert.deepEqual((await listed())[1], ['urgent', 0x0000013700000006, 'urgent', {}]);
});

test('the outcomes of a receiver come before the end of its link, and never after the end of its session', async (t) => {
  const { amqp, allow, broker } = await nodeClient(t);
  await allow('orders');
  await broker.publish('orders', [{ body: 1 }, { body: 2 }, { body: 3 }]);
  const receiver = await amqp.link('orders');
  receiver.grant(3);
  const ids = [];
  while (ids.length < 3) ids.push((await receiver.receive()).id);
  // One disposition for all of them, and the detach right behind it.
  amqp.send(described(CODE.disposition, [true, uint(ids[0]), uint(ids[2]), false, ACCEPTED]));
  receiver.detach();
  await receiver.detached();
  const outcomes = amqp.frames.filter(({ code, fields }) => code === CODE.disposition && !fields[0]);
  assert.deepEqual(
    outcomes.map(({ fields }) => fields[1]),
    ids,
  );
  assert.deepEqual(broker.peek('orders'), []);
});

test('a reply that comes after its link has closed is not sent on the handle of that link', async (t) => {
  const { amqp, allow, broker, store } = await nodeClient(t);
  await allow('orders/$management');
  const { sender, receiver } = await amqp.requests('orders/$management');
  const free = Promise.withResolvers(),
    write = store.serviceTransact.bind(store);
  store.serviceTransact = (...args) => free.promise.then(() => write(...args)); // the request waits for it
  const later = encodeMessage({
    body: Buffer.from('later'),
    annotations: new Map([[sym('x-opt-scheduled-enqueue-time'), new Date(Date.now() + 600_000)]]),
  });
  const handle = receiver.attach[1];
  const answered = sender.send(
    encodeMessage({
      properties: ['r-1', null, null, null, receiver.attach[6].value[0]],
      applicationProperties: { operation: 'com.microsoft:schedule-message' },
      body: new Map([['messages', [new Map([['message', later]])]]]),
    }),
  );
  await allow('orders'); // answered after the request has started
  receiver.detach();
  await receiver.detached();
  free.resolve();
  assert.equal((await answered).descriptor, CODE.accepted);
  assert.equal(broker.peek('orders').length, 1);
  const own = amqp.frames.filter(({ code, fields }) => code === CODE.transfer && fields[0] === handle);
  assert.deepEqual(own, []);
});
