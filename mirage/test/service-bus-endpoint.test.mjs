// @test-kind contract: the local Service Bus endpoint's AMQP 1.0 behaviour (https://learn.microsoft.com/azure/service-bus-messaging/service-bus-amqp-protocol-guide and .../service-bus-amqp-request-response) with synthetic messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  array,
  CODE,
  decodeMessage,
  described,
  encode,
  encoded,
  encodeMessage,
  sym,
  uuid,
} from '../lib/amqp-client.mjs';
import { createServiceBusEmulatorBus } from '../lib/message-bus.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { ENTITY_STATE } from '../lib/service-bus-endpoint.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { amqpConnection, busToken, SAS_TOKEN_TYPE, startEndpoints } from './support/azure-endpoints.mjs';

const MESSAGING = {
  local: {
    kind: 'local-queue',
    queues: { orders: { maxDeliveryCount: 3 }, short: { lockDurationMs: 1000 } },
    topics: { events: { subscriptions: { billing: { filters: [{ to: 'billing' }] }, audit: {} } } },
  },
};
const ACCEPTED = described(CODE.accepted, []);
const message = (body, properties = []) => encodeMessage({ properties, body: Buffer.from(body) });
const text = (delivery) => delivery.body.toString('utf8');
async function open(t, options) {
  const fixture = await startEndpoints(t, { providers: { messaging: MESSAGING }, ...options });
  const url = new URL(fixture.serviceBus.Endpoint);
  return { ...fixture, port: Number(url.port), key: fixture.serviceBus.SharedAccessKey };
}
async function signedIn(t, options) {
  const fixture = await open(t, options);
  const response = Buffer.from(`\0RootManageSharedAccessKey\0${fixture.key}`);
  return { ...fixture, amqp: await amqpConnection(t, { port: fixture.port, mechanism: 'PLAIN', response }) };
}

test('a message sent to a topic with To reaches the matching subscription', async (t) => {
  const { amqp } = await signedIn(t);
  const sender = await amqp.link('events', { role: 'sender' });
  assert.equal(sender.attach[10], 262_144, 'the link states the largest message');
  const outcome = await sender.send(message('invoice', ['m-1', null, 'billing', 'created']));
  assert.equal(outcome.descriptor, CODE.accepted);
  await sender.send(message('parcel', ['m-2', null, 'shipping']));
  const receiver = await amqp.link('events/Subscriptions/billing');
  receiver.grant(10);
  const got = await receiver.receive();
  assert.deepEqual([text(got), got.properties[0], got.properties[2]], ['invoice', 'm-1', 'billing']);
  assert.equal(got.annotations['x-opt-enqueue-sequence-number'], 1);
  assert.equal((await receiver.settle(got.id, ACCEPTED)).descriptor, CODE.accepted);
  receiver.grant(10, { drain: true });
  assert.equal((await receiver.drained()).fields[6], 0, 'a drained link has no credit left and got nothing more');
});

// @test-kind observation: delivery tags, annotations, header counts and settlement answers recorded from Azure Service Bus with its .NET client on 2026-12-22.
test('deliveries carry the service annotations and each outcome is confirmed', async (t) => {
  // The broker reads the time of the store: the test moves it, from now on.
  const clock = fixedClock(Date.now());
  const { amqp, broker } = await signedIn(t, { clock });
  const sender = await amqp.link('orders', { role: 'sender' });
  await sender.send(message('a'));
  const receiver = await amqp.link('orders');
  receiver.grant(10);
  const first = await receiver.receive();
  assert.deepEqual([first.settled, first.tag.length, first.header[4]], [false, 16, 0]);
  assert.deepEqual(Object.keys(first.annotations).sort(), [
    'x-opt-enqueued-time',
    'x-opt-locked-until',
    'x-opt-message-state',
    'x-opt-sequence-number',
  ]);
  const properties = new Map([['attempt', 'one']]);
  const abandoned = await receiver.settle(first.id, described(CODE.modified, [null, null, properties]));
  assert.equal(abandoned.descriptor, CODE.modified);
  const second = await receiver.receive();
  assert.deepEqual([second.header[4], second.applicationProperties.attempt], [1, 'one']);
  const info = new Map([
    [sym('DeadLetterReason'), 'invalid'],
    [sym('DeadLetterErrorDescription'), 'not an order'],
  ]);
  const error = described(CODE.error, [sym('com.microsoft:dead-letter'), null, info]);
  await receiver.settle(second.id, described(CODE.rejected, [error]));
  const dead = await amqp.link('orders/$DeadLetterQueue', { settled: true });
  dead.grant(1);
  const letter = await dead.receive();
  assert.deepEqual(
    [
      letter.settled,
      letter.applicationProperties.DeadLetterReason,
      letter.applicationProperties.DeadLetterErrorDescription,
    ],
    [true, 'invalid', 'not an order'],
  );
  assert.deepEqual(broker.peek('orders/$deadletterqueue'), [], 'receive-and-delete removes the message');

  const brief = await amqp.link('short');
  brief.grant(1);
  await broker.publish('short', { body: 'late' });
  const late = await brief.receive();
  clock.advance(1000); // the lock of one second has run out
  const refused = await brief.settle(late.id, ACCEPTED);
  assert.equal(refused.descriptor, CODE.rejected);
  assert.equal(refused.value[0].value[0], 'com.microsoft:message-lock-lost');
});

// @test-kind observation: SASL, $cbs and attach answers recorded from Azure Service Bus with its .NET client on 2026-12-22, except EXTERNAL, which the local endpoint does not offer.
test('claims-based security grants entities one by one', async (t) => {
  const { port, key } = await open(t);
  const amqp = await amqpConnection(t, { port });
  assert.deepEqual(amqp.mechanisms, ['MSSBCBS', 'PLAIN', 'ANONYMOUS']);
  const denied = await amqp.link('orders');
  assert.deepEqual([denied.attach[5] ?? null, denied.error[0]], [null, 'amqp:unauthorized-access']);
  const cbs = await amqp.requests('$cbs');
  const put = async (path, token = busToken(`amqps://127.0.0.1/${path}`, { key }), type = SAS_TOKEN_TYPE) => {
    const name = `amqps://127.0.0.1/${path}`;
    const { applicationProperties: reply } = await cbs.call({ operation: 'put-token', type, name }, token);
    return [reply['status-code'], reply['error-condition']];
  };
  assert.deepEqual(await put('orders'), [202, undefined]);
  assert.ok((await amqp.link('orders')).grant, 'the granted entity attaches');
  assert.equal((await amqp.link('short')).error[0], 'amqp:unauthorized-access', 'another entity stays closed');
  assert.deepEqual(await put('missing'), [404, 'amqp:not-found']);
  assert.deepEqual(await put('events/Subscriptions/none'), [202, undefined]);
  assert.equal((await amqp.link('events/Subscriptions/none')).error[0], 'amqp:not-found');
  assert.deepEqual(await put('orders', busToken('amqps://127.0.0.1/orders', { key: 'wrong' })), [
    401,
    'com.microsoft:auth-failed',
  ]);
});

// @test-kind security: only a token or password made with the endpoint's own key, for this resource and time, is accepted.
test('wrong, expired and foreign credentials are refused without showing the key', async (t) => {
  const { port, key } = await open(t);
  for (const response of [`\0RootManageSharedAccessKey\0wrong`, `\0other\0${key}`, '', 'x']) {
    const refused = await amqpConnection(t, { port, mechanism: 'PLAIN', response: Buffer.from(response) });
    assert.equal(refused.outcome, 1);
  }
  const amqp = await amqpConnection(t, { port, mechanism: 'ANONYMOUS' });
  assert.equal((await amqp.link('orders')).error[0], 'amqp:unauthorized-access');
  const cbs = await amqp.requests('$cbs');
  const name = 'amqps://127.0.0.1/orders';
  for (const [token, type = SAS_TOKEN_TYPE] of [
    [busToken(name, { key, expires: Date.now() - 1000 })],
    [busToken('amqps://127.0.0.1/order', { key })],
    [busToken(name, { key, keyName: 'Other' })],
    ['SharedAccessSignature sr=%&sig=%&se=x&skn=%'],
    ['nonsense'],
    ['invented.jwt.token', 'jwt'],
  ]) {
    const reply = await cbs.call({ operation: 'put-token', type, name }, token);
    assert.equal(reply.applicationProperties['status-code'], 401);
    assert.ok(!reply.payload.includes(key));
  }
  assert.equal((await amqp.link('orders')).error[0], 'amqp:unauthorized-access');
});

// @test-kind observation: management statuses and conditions recorded from Azure Service Bus with its .NET client on 2026-12-22.
test('management requests schedule, cancel, peek, defer, renew and settle', async (t) => {
  const { amqp, broker } = await signedIn(t);
  const management = await amqp.requests('orders/$management');
  const call = async (name, body) => {
    const reply = await management.call({ operation: `com.microsoft:${name}` }, new Map(Object.entries(body)));
    const { statusCode, errorCondition } = reply.applicationProperties;
    return { status: statusCode, condition: errorCondition, body: reply.body };
  };
  const long = (...numbers) => array(numbers.map(BigInt));
  const empty = await call('peek-message', { 'from-sequence-number': 0n, 'message-count': 5 });
  assert.deepEqual([empty.status, empty.condition], [204, 'com.microsoft:message-not-found']);
  const annotations = new Map([[sym('x-opt-scheduled-enqueue-time'), new Date(Date.now() + 3_600_000)]]);
  const scheduled = encodeMessage({ annotations, properties: ['s-1'], body: Buffer.from('later') });
  const sent = await call('schedule-message', { messages: [new Map([['message', scheduled]])] });
  const [number] = sent.body['sequence-numbers'];
  assert.equal(
    (await call('peek-message', { 'from-sequence-number': 0n, 'message-count': 5 })).body.messages.length,
    1,
  );
  assert.equal((await call('cancel-scheduled-message', { 'sequence-numbers': long(number) })).status, 200);
  assert.deepEqual(broker.peek('orders'), []);
  const unknown = await call('receive-by-sequence-number', { 'sequence-numbers': long(99) });
  assert.deepEqual([unknown.status, unknown.condition], [500, 'com.microsoft:message-not-found']);

  // The same entity and lock through the in-process API and the protocol.
  await broker.publish('orders', { body: 'shared' });
  const [locked] = await broker.receive('orders');
  assert.equal((await call('renew-lock', { 'lock-tokens': array([uuid(locked.lockToken)]) })).status, 200);
  const settle = (status) =>
    call('update-disposition', { 'disposition-status': status, 'lock-tokens': array([uuid(locked.lockToken)]) });
  assert.equal((await settle('defered')).status, 200);
  const deferred = await call('receive-by-sequence-number', {
    'sequence-numbers': long(locked.sequenceNumber),
    'receiver-settle-mode': 1,
  });
  assert.equal(deferred.body.messages.length, 1);
  const late = await settle('completed');
  assert.deepEqual([late.status, late.condition], [410, 'com.microsoft:message-lock-lost']);
  assert.equal((await call('no-such-operation', {})).status, 501);
});

test('batches and large messages arrive whole and an oversized one is refused', async (t) => {
  const { amqp, broker } = await signedIn(t);
  const sender = await amqp.link('orders', { role: 'sender' });
  const batch = Buffer.concat(['one', 'two'].map((body) => encode(described(CODE.data, message(body)))));
  await sender.send(batch, { format: 0x80013700 });
  assert.deepEqual(
    broker.peek('orders').map(({ body }) => body),
    ['one', 'two'],
  );
  const large = 'x'.repeat(200_000);
  await broker.publish('orders', { body: large });
  const receiver = await amqp.link('orders', { settled: true });
  receiver.grant(3);
  await receiver.receive();
  await receiver.receive();
  assert.equal(text(await receiver.receive()), large);
  sender.transfer(message('x'.repeat(262_144)));
  assert.equal((await sender.detached()).fields[2].value[0], 'amqp:link:message-size-exceeded');
  const again = await amqp.link('orders', { role: 'sender' });
  assert.equal((await again.send(message(large))).descriptor, CODE.accepted, 'the connection stays usable');
});

test('the core AMQP client of the emulator provider works against the endpoint', async (t) => {
  const { port, key, broker } = await open(t);
  const env = {
    CONTOSO_BUS: `Endpoint=sb://127.0.0.1;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=${key};UseDevelopmentEmulator=true;`,
  };
  const bus = ownedClose(
    t,
    createServiceBusEmulatorBus({ settings: { connectionString: 'env:CONTOSO_BUS', amqpPort: port }, env }),
  );
  await bus.send('orders', { id: 1 });
  const [got] = await bus.receive('orders', { waitMs: 2000 });
  assert.deepEqual(got.body, { id: 1 });
  await bus.complete(got.lockToken);
  assert.equal(await broker.whenIdle({ entities: ['orders'] }), true);
});

// @test-kind security: untrusted bytes end their own connection only.
test('malformed frames close the connection and the endpoint keeps serving', async (t) => {
  const { amqp, port } = await signedIn(t);
  for (const bytes of ['GET / HTTP/1.1\r\n\r\n', 'AMQP\x03\x01\x00\x00\xff\xff\xff\xff\x02\x01\x00\x00']) {
    const socket = net.connect({ host: '127.0.0.1', port });
    const closed = new Promise((resolve) => socket.on('close', resolve));
    socket.on('error', () => {}).resume();
    socket.write(Buffer.from(bytes, 'latin1'));
    await closed;
  }
  const sender = await amqp.link('orders', { role: 'sender' });
  assert.equal((await sender.send(message('still here'))).descriptor, CODE.accepted);
});

// @test-kind security: the state of an entity is told only to a client that holds a token for it.
test('the entity state request needs a token for every entity it names', async (t) => {
  const { port, key, broker } = await open(t);
  await broker.publish('orders', { body: 'a' });
  const amqp = await amqpConnection(t, { port });
  const cbs = await amqp.requests('$cbs');
  const name = 'amqps://127.0.0.1/orders';
  await cbs.call({ operation: 'put-token', type: SAS_TOKEN_TYPE, name }, busToken(name, { key }));
  const management = await amqp.requests('orders/$management');
  const state = async (...entities) => {
    const { applicationProperties, body } = await management.call(
      { operation: ENTITY_STATE },
      new Map([['entities', entities]]),
    );
    return [applicationProperties.statusCode, body?.idle, body?.entities?.length];
  };
  assert.deepEqual(await state('orders'), [200, false, 1]);
  assert.equal((await state('orders', 'short'))[0], 401);
});

// @test-kind compatibility: decimal128 is an AMQP 1.0 type (types 1.6.15) and a property type of the Service Bus SDKs.
test('decimal values are stored, changed and delivered with their type and exact text', async (t) => {
  const { amqp, broker } = await signedIn(t);
  const decimal = encoded(Buffer.from('94303c00000000000000000000000004e2', 'hex')); // 12.50
  const priced = (body = 'a') => encodeMessage({ properties: ['m'], applicationProperties: { price: decimal }, body });
  const sender = await amqp.link('orders', { role: 'sender' });
  assert.equal((await sender.send(priced())).descriptor, CODE.accepted);
  assert.equal((await sender.send(priced(decimal))).descriptor, CODE.accepted, 'as the body');
  const batch = Buffer.concat(['b', 'c'].map((body) => encode(described(CODE.data, priced(body)))));
  assert.equal((await sender.send(batch, { format: 0x80013700 })).descriptor, CODE.accepted);
  const management = await amqp.requests('orders/$management');
  const operation = 'com.microsoft:schedule-message';
  const scheduled = await management.call(
    { operation },
    new Map([['messages', [new Map([['message', priced('d')]])]]]),
  );
  assert.equal(scheduled.applicationProperties.statusCode, 200);
  const stored = broker.peek('orders').map(({ body, properties }) => [body, properties.price]);
  assert.deepEqual(
    stored,
    ['a', '12.50', 'b', 'c', 'd'].map((body) => [body, '12.50']),
  );

  const receiver = await amqp.link('orders');
  receiver.grant(2);
  const [first, second] = [await receiver.receive(), await receiver.receive()];
  assert.ok(first.payload.includes(encode(decimal)), 'a client gets the typed value');
  assert.deepEqual([first.applicationProperties.price, second.body], ['12.50', '12.50']);
  const more = new Map([['discount', decimal]]);
  await receiver.settle(first.id, described(CODE.modified, [true, false, more]));
  await receiver.settle(second.id, described(CODE.modified, [true, true, more]));
  assert.deepEqual(
    broker.peek('orders', { max: 2 }).map(({ state, properties }) => [state, properties.discount]),
    [
      ['active', '12.50'],
      ['deferred', '12.50'],
    ],
  );
  receiver.grant(1);
  const again = await receiver.receive();
  assert.ok(again.payload.includes(encode(decimal)));
  const error = described(CODE.error, [sym('com.microsoft:dead-letter'), null, new Map([['Amount', decimal]])]);
  assert.equal((await receiver.settle(again.id, described(CODE.rejected, [error]))).descriptor, CODE.accepted);
  assert.equal(broker.peek('orders/$deadletterqueue')[0].properties.Amount, '12.50');
});

test('a dead-lettered message that was deferred reaches a client as an active one', async (t) => {
  const { amqp, broker } = await signedIn(t);
  await broker.publish('orders', { body: 'a' });
  const [first] = await broker.receive('orders');
  await broker.defer(first.lockToken);
  const [deferred] = await broker.receiveDeferred('orders', [first.sequenceNumber]);
  await broker.deadLetter(deferred.lockToken);
  const receiver = await amqp.link('orders/$deadletterqueue');
  receiver.grant(1);
  assert.equal((await receiver.receive()).annotations['x-opt-message-state'], 0);
});

test('a session on an entity without sessions and a transaction are refused with a reason, and the connection goes on', async (t) => {
  const { amqp, broker, port } = await signedIn(t);
  const session = (id) => new Map([[sym('com.microsoft:session-filter'), id]]);
  for (const filter of [session('A'), session(null)]) {
    const refused = await amqp.link('orders', { filter });
    assert.deepEqual(refused.error.slice(0, 2), [
      'amqp:not-allowed',
      'The entity does not require sessions. Declare it with requiresSession: true to accept a session.',
    ]);
  }
  const transaction = await amqp.link(null, { role: 'sender', coordinator: true });
  assert.deepEqual(transaction.error.slice(0, 2), [
    'amqp:not-implemented',
    'The local Service Bus endpoint does not support transactions.',
  ]);
  const sender = await amqp.link('orders', { role: 'sender' });
  const grouped = encodeMessage({ properties: ['m', ...Array(9).fill(null), 'A'], body: Buffer.from('in a session') });
  assert.equal((await sender.send(grouped)).descriptor, CODE.accepted);
  const other = new Map([[sym('apache.org:selector-filter:string'), 'x']]);
  const receiver = await amqp.link('orders', { filter: other });
  receiver.grant(1);
  const got = await receiver.receive();
  assert.deepEqual([text(got), decodeMessage(got.payload).properties[10]], ['in a session', 'A']);
  assert.equal(broker.peek('orders').length, 1);
  // Without a token the entity stays closed, whatever the filter.
  const stranger = await amqpConnection(t, { port });
  assert.equal((await stranger.link('orders', { filter: session('A') })).error[0], 'amqp:unauthorized-access');
});
