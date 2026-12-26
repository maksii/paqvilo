// @test-kind contract: Paqvilo's own simulator administration, CLI, configuration and runtime behaviour
// /_sim/api/messages and /_sim/api/outbox over a plain loopback http server with a stub api object.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { messagingTopology } from '../lib/messaging-topology.mjs';
import { createLocalMessageBus, messagingSettings } from '../lib/message-bus.mjs';
import { createOutbox } from '../lib/outbox.mjs';
import { createMessagingRoutes, redactSecrets } from '../lib/sim-messaging-routes.mjs';
import { serveRoutes } from './support/route-server.mjs';

const CSRF = 'invented-csrf-token';

async function serve(t, providers, csrf = () => CSRF) {
  const store = await new DataStore({ state: emptyState() }).init();
  const api = { store, providers: providers(store) };
  const routes = createMessagingRoutes({ api, csrf });
  const origin = await serveRoutes(t, routes);
  const call = async (method, path, headers = {}) => {
    const response = await fetch(origin + path, { method, headers });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return { api, call };
}

const withBus = (store) => {
  const bus = createLocalMessageBus({ store });
  const outbox = createOutbox({ store });
  return {
    messaging: { bus, settings: messagingSettings({ endpoints: { 'Invented queue': 'local/x-mapped' } }) },
    outbox,
  };
};

// @test-kind contract+security: message peeks redact credentials
test('GET /_sim/api/messages lists entities with stats and peeks one entity with its dead-letter queue, credentials redacted', async (t) => {
  const { api, call } = await serve(t, withBus);
  const { bus } = api.providers.messaging;
  const body = {
    InputParameters: [
      {
        key: 'Target',
        value: {
          Attributes: [
            { key: 'authvalue', value: 'invented-sas-key' },
            { key: 'name', value: 'kept' },
          ],
        },
      },
    ],
    connectionString: 'invented-connection',
  };
  await bus.send('x-queue', body, { messageId: 'm1' });
  await bus.send('x-queue', { n: 2 }, { messageId: 'm2' });
  const [locked] = await bus.receive('x-queue');
  await bus.deadLetter(locked.lockToken, { reason: 'Invented' });

  const list = await call('GET', '/_sim/api/messages');
  assert.equal(list.status, 200);
  assert.equal(list.body.configured, true);
  assert.deepEqual(
    list.body.entities.map((item) => item.entity),
    ['x-mapped', 'x-queue'],
  );
  assert.deepEqual(list.body.entities.find((item) => item.entity === 'x-queue').stats, {
    active: 1,
    locked: 0,
    scheduled: 0,
    deadLettered: 1,
  });

  const dead = await call('GET', `/_sim/api/messages?entity=${encodeURIComponent('x-queue/$deadletterqueue')}`);
  assert.equal(dead.status, 200);
  assert.equal(dead.body.messages.length, 1);
  const text = JSON.stringify(dead.body);
  assert.ok(!text.includes('invented-sas-key') && !text.includes('invented-connection'), text);
  assert.match(text, /"kept"/);
  assert.equal((await call('GET', '/_sim/api/messages?entity=x-queue')).body.messages.length, 1);
});

// @test-kind security: queue inspection redacts credential text in broker fields while preserving routing metadata in storage
test('message peeks redact credentials in broker metadata without altering delivery', async (t) => {
  const { api, call } = await serve(t, withBus);
  const { bus } = api.providers.messaging;
  const broker = {
    label: 'Order SharedAccessKey=invented-label',
    correlationId: 'secret=invented-id',
    contentType: 'text/plain;token=invented-type',
    to: 'queue?sig=invented-to',
    replyTo: 'response?sig=invented-reply',
  };
  await bus.send('x-orders', 'content', broker);
  const peek = await call('GET', '/_sim/api/messages?entity=x-orders');
  assert.equal(peek.status, 200);
  assert.match(peek.body.messages[0].label, /Order SharedAccessKey=\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(peek.body.messages), /invented-/);
  const [delivered] = await bus.receive('x-orders');
  for (const [key, value] of Object.entries(broker)) assert.equal(delivered[key], value);
});

// @test-kind contract+security: purging requires the CSRF header
test('DELETE /_sim/api/messages/<entity> needs the CSRF header and purges only that entity', async (t) => {
  const { api, call } = await serve(t, withBus);
  const { bus } = api.providers.messaging;
  await bus.send('x-queue', { n: 1 });
  await bus.send('x-other', { n: 2 });
  assert.equal((await call('DELETE', '/_sim/api/messages/x-queue')).status, 403);
  assert.equal(bus.peek('x-queue').length, 1);
  const purged = await call('DELETE', '/_sim/api/messages/x-queue', { 'x-sim-csrf': CSRF });
  assert.equal(purged.status, 200);
  assert.deepEqual(purged.body, { entity: 'x-queue', purged: 1 });
  assert.equal(bus.peek('x-queue').length, 0);
  assert.equal(bus.peek('x-other').length, 1);
});

test('a declared queue is counted and purged under one name, whatever the case of the names that lead to it', async (t) => {
  const { api, call } = await serve(t, (store) => {
    const settings = messagingSettings({
      local: { kind: 'local-queue', queues: { orders: {} } },
      endpoints: { 'Invented queue': 'local/Orders' },
    });
    return { messaging: { bus: createLocalMessageBus({ store, topology: messagingTopology(settings) }), settings } };
  });
  const { bus } = api.providers.messaging;
  await bus.send('Orders', { n: 1 });
  await bus.send('orders', { n: 2 });
  await api.store.transact(() => {
    api.store.state.tables.paqvilo_queuemessage[0].entity = 'ORDERS'; // stored before the queue was declared
  });
  const { entities } = (await call('GET', '/_sim/api/messages')).body;
  assert.deepEqual(
    entities.map(({ entity, stats }) => [entity, stats.active]),
    [['orders', 2]],
  );
  assert.equal((await call('GET', '/_sim/api/messages?entity=Orders')).body.messages.length, 2);
  const purged = await call('DELETE', '/_sim/api/messages/Orders', { 'x-sim-csrf': CSRF });
  assert.deepEqual(purged.body, { entity: 'Orders', purged: 2 });
});

test('GET /_sim/api/outbox filters by correlationId, channel and since', async (t) => {
  const { api, call } = await serve(t, withBus);
  const { outbox } = api.providers;
  await outbox.capture({ channel: 'email', to: ['a@example.test'], subject: 'One', correlationId: 'c-1' });
  await outbox.capture({ channel: 'teams', to: ['b@example.test'], subject: 'Two', correlationId: 'c-2' });
  assert.equal((await call('GET', '/_sim/api/outbox')).body.entries.length, 2);
  assert.deepEqual(
    (await call('GET', '/_sim/api/outbox?correlationId=c-1')).body.entries.map((entry) => entry.subject),
    ['One'],
  );
  assert.deepEqual(
    (await call('GET', '/_sim/api/outbox?channel=teams')).body.entries.map((entry) => entry.subject),
    ['Two'],
  );
  assert.equal((await call('GET', '/_sim/api/outbox?since=2999-01-01T00:00:00Z')).body.entries.length, 0);
  assert.equal((await call('POST', '/_sim/api/outbox', { 'x-sim-csrf': CSRF })).status, 405);
});

// @test-kind contract+security: outbox summaries omit message bodies; one detail returns the redacted message
test('the outbox loads compact summaries and reads full captured content only on demand', async (t) => {
  const { api, call } = await serve(t, withBus);
  const tail = 'complete content';
  const entry = await api.providers.outbox.capture({
    channel: 'email',
    to: ['fixture@example.test'],
    subject: 'Invented message',
    body: `Authorization: Bearer invented-secret\n${'x'.repeat(100000)}${tail}`,
    correlationId: 'c-detail',
  });
  const summary = await call('GET', '/_sim/api/outbox?summary=1&correlationId=c-detail');
  assert.equal(summary.status, 200);
  assert.deepEqual(
    summary.body.entries.map(({ id, subject }) => [id, subject]),
    [[entry.id, 'Invented message']],
  );
  assert.equal(Object.hasOwn(summary.body.entries[0], 'body'), false);
  assert.equal(Object.hasOwn(summary.body.entries[0], 'attachments'), false);
  const detail = await call('GET', '/_sim/api/outbox/' + encodeURIComponent(entry.id));
  assert.equal(detail.status, 200);
  assert.equal(detail.body.id, entry.id);
  assert.ok(detail.body.body.endsWith(tail));
  assert.doesNotMatch(detail.body.body, /invented-secret/);
  const all = await call('GET', '/_sim/api/outbox');
  assert.equal(all.body.entries[0].body, detail.body.body, 'existing consumers still receive the full entries');
  assert.ok(JSON.stringify(summary.body).length < JSON.stringify(all.body).length / 100);
  assert.equal((await call('GET', '/_sim/api/outbox/expired')).status, 404);
});

test('the message inventory distinguishes external routes from shared local queues with the same name', async (t) => {
  const { api, call } = await serve(t, (store) => ({
    messaging: {
      bus: createLocalMessageBus({ store }),
      buses: {
        alias: createLocalMessageBus({ store, id: 'alias' }),
        broker: { async send() {} },
      },
      settings: messagingSettings({
        alias: { kind: 'local-queue' },
        broker: { kind: 'pack:fixture/broker' },
        unavailable: { kind: 'pack:fixture/unavailable' },
        endpoints: {
          Local: 'local/overlap',
          Alias: 'alias/alias-queue',
          External: 'broker/overlap',
          SecondEndpoint: 'broker/overlap',
          MissingBroker: 'unavailable/other-queue',
        },
      }),
    },
  }));
  await api.providers.messaging.buses.alias.send('alias-queue', { fixture: true });
  await api.providers.messaging.bus.send('overlap', { fixture: true });
  // Indexed inventory is a single read of local queue state, including declared empty queues.
  api.providers.messaging.bus.stats = () => {
    assert.fail('inventory must use the bulk counts');
  };
  const list = await call('GET', '/_sim/api/messages');
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.body.entities.map(({ entity, provider, management, stats }) => [entity, provider, management, stats?.active]),
    [
      ['alias-queue', undefined, undefined, 1],
      ['overlap', undefined, undefined, 1],
      ['overlap', 'broker', 'external', undefined],
      ['other-queue', 'unavailable', 'external', undefined],
    ],
  );
});

test('without providers the GETs answer configured false and the purge 404', async (t) => {
  const { call } = await serve(t, () => ({ messaging: null, outbox: null }));
  assert.deepEqual((await call('GET', '/_sim/api/messages')).body, { configured: false, entities: [], endpoints: {} });
  assert.deepEqual((await call('GET', '/_sim/api/outbox')).body, { configured: false, entries: [] });
  assert.equal((await call('DELETE', '/_sim/api/messages/x-queue', { 'x-sim-csrf': CSRF })).status, 404);
  assert.equal((await call('GET', '/_sim/api/other')).status, 404, 'other paths are left to the host');
});

// @test-kind contract+security: redactSecrets replaces credential values
test('redactSecrets replaces credential values and DataContract pairs only', () => {
  assert.deepEqual(
    redactSecrets({
      authvalue: 'k',
      nested: [
        { key: 'AuthValue', value: 'k' },
        { key: 'x_name', value: 'v' },
      ],
      plain: 'v',
    }),
    {
      authvalue: '[redacted]',
      nested: [
        { key: 'AuthValue', value: '[redacted]' },
        { key: 'x_name', value: 'v' },
      ],
      plain: 'v',
    },
  );
});

// @test-kind contract+security: redactSecrets covers credential suffixes and pair forms
test('redactSecrets covers credential suffixes and pair forms, keeping sharedaccesskeyname and the bare key field', () => {
  const context = {
    Target: {
      sastoken: 's1',
      saskey: 's3',
      authvalue: 'a1',
      authorization: 'Bearer b1',
      sharedaccesskeyname: 'invented-key-name',
      'x-functions-key': 'f1',
      key: 'kept',
      Pairs: [
        { key: 'sastoken', value: 's2' },
        { key: 'sharedaccesskeyname', value: 'invented-key-name' },
        { key: 'name', value: 'kept' },
      ],
    },
  };
  assert.deepEqual(redactSecrets(context).Target, {
    sastoken: '[redacted]',
    saskey: '[redacted]',
    authvalue: '[redacted]',
    authorization: '[redacted]',
    sharedaccesskeyname: 'invented-key-name',
    'x-functions-key': '[redacted]',
    key: 'kept',
    Pairs: [
      { key: 'sastoken', value: '[redacted]' },
      { key: 'sharedaccesskeyname', value: 'invented-key-name' },
      { key: 'name', value: 'kept' },
    ],
  });
});

// @test-kind contract+security: a missing simulator CSRF token fails closed
test('DELETE fails closed when the simulator has no CSRF token, even without a header', async (t) => {
  const { api, call } = await serve(t, withBus, () => undefined);
  const { bus } = api.providers.messaging;
  await bus.send('x-queue', { n: 1 });
  assert.equal((await call('DELETE', '/_sim/api/messages/x-queue')).status, 403);
  assert.equal((await call('DELETE', '/_sim/api/messages/x-queue', { 'x-sim-csrf': '' })).status, 403);
  assert.equal(bus.peek('x-queue').length, 1);
});

test('a query value that cannot be read is refused with its parameter, not read as another one', async (t) => {
  const { api, call } = await serve(t, withBus);
  for (let n = 0; n < 3; n++) await api.providers.messaging.bus.send('x-queue', { n }, { messageId: `m${n}` });
  const parameter = async (path) => {
    const { status, body } = await call('GET', path);
    assert.deepEqual([status, body.error?.code], [400, 'InvalidQueryParameter'], path);
    return body.error.parameter;
  };
  for (const max of ['0', '-1', 'two', '1.5'])
    for (const entity of ['', '&entity=x-queue'])
      assert.equal(await parameter(`/_sim/api/messages?max=${max}${entity}`), 'max');
  assert.equal(await parameter('/_sim/api/outbox?summary=maybe'), 'summary');
  const peeked = async (max) =>
    (await call('GET', `/_sim/api/messages?entity=x-queue&max=${max}`)).body.messages.length;
  assert.deepEqual([await peeked('2'), await peeked(''), await peeked('5000')], [2, 3, 3]);

  await api.providers.outbox.capture({ channel: 'email', to: [], subject: 'Hello', body: 'Long text' });
  const hasBody = async (summary) =>
    Object.hasOwn((await call('GET', `/_sim/api/outbox?summary=${summary}`)).body.entries[0], 'body');
  for (const value of ['1', 'true']) assert.equal(await hasBody(value), false, value);
  for (const value of ['0', 'false', '']) assert.equal(await hasBody(value), true, value);
});
