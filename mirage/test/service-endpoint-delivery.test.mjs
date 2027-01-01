// @test-kind unproven: local model of service endpoint (web hook) delivery; no native capture cited
// Service endpoint contracts 2, 5, 6 and opt-in event captures (7, 9) delivered to the local message bus.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { install as installRegistration } from '../lib/dataverse-plugin-registration.mjs';
import { serviceEndpointDelivery } from '../lib/dataverse-webhooks.mjs';
import { createLocalMessageBus, messagingSettings } from '../lib/message-bus.mjs';
import { createTraceStore } from '../lib/trace-store.mjs';
import { wireRegisteredSteps } from './support/service-endpoint-pipeline.mjs';

const WIDGET = '77777777-7777-4777-8777-777777777701';
const ENDPOINT = '77777777-7777-4777-8777-777777777702';
const STEP = '77777777-7777-4777-8777-777777777703';
// The 30 RemoteExecutionContext properties of a native asynchronous record web hook payload (dataverse-recorder crud,
// async and upsert captures), including the caller's Entra object ids and user agent.
const PROPERTIES = [
  'BusinessUnitId',
  'CorrelationId',
  'Depth',
  'InitiatingUserAgent',
  'InitiatingUserAzureActiveDirectoryObjectId',
  'InitiatingUserId',
  'InputParameters',
  'IsExecutingOffline',
  'IsInTransaction',
  'IsOfflinePlayback',
  'IsolationMode',
  'MessageName',
  'Mode',
  'OperationCreatedOn',
  'OperationId',
  'OrganizationId',
  'OrganizationName',
  'OutputParameters',
  'OwningExtension',
  'ParentContext',
  'PostEntityImages',
  'PreEntityImages',
  'PrimaryEntityId',
  'PrimaryEntityName',
  'RequestId',
  'SecondaryEntityName',
  'SharedVariables',
  'Stage',
  'UserAzureActiveDirectoryObjectId',
  'UserId',
];

function fixtureState() {
  const state = emptyState();
  state.mappings.x_widget = {
    logicalName: 'x_widget',
    entitySet: 'x_widgets',
    idColumn: 'x_widgetid',
    nameColumn: 'x_name',
    userConfigured: true,
    fields: { x_name: { dataverseType: 'nvarchar' } },
    relationships: {},
  };
  state.tables.x_widget = [];
  return state;
}

// endpoints: providers.messaging.endpoints; bus false: no messaging provider.
async function world(
  t,
  { mode = 1, contract = 2, endpoints = { [ENDPOINT]: 'local/x-queue' }, bus: withBus = true, fields = {} } = {},
) {
  const store = await new DataStore({ state: fixtureState() }).init();
  const diagnostics = [];
  const diagnostic = (entry) => diagnostics.push(entry);
  const api = await startDataverseApi({
    store,
    settings: dataverseSettings({ enabled: true }),
    log: () => {},
    extensions: [...EXTENSIONS],
  });
  const messageId = store.tableRows('sdkmessage').find((row) => row.name === 'Create').sdkmessageid;
  const filterId = store
    .tableRows('sdkmessagefilter')
    .find((row) => row.sdkmessageid === messageId && row.primaryobjecttypecode === 'x_widget').sdkmessagefilterid;
  await store.create(
    'serviceendpoint',
    {
      serviceendpointid: ENDPOINT,
      name: 'Invented queue',
      contract,
      connectionmode: 1,
      authtype: 2,
      authvalue: 'invented-sas-key',
      ...fields,
    },
    { admin: true },
  );
  const register = (id, stage) =>
    store.create(
      'sdkmessageprocessingstep',
      {
        sdkmessageprocessingstepid: id,
        name: `Invented queue step ${stage}`,
        sdkmessageid: messageId,
        sdkmessagefilterid: filterId,
        eventhandler: { id: ENDPOINT, logical_name: 'serviceendpoint' },
        stage,
        mode,
        rank: 1,
        statecode: 0,
        supporteddeployment: 0,
      },
      { admin: true },
    );
  await register(STEP, 40);
  const bus = createLocalMessageBus({ store });
  const messaging = {
    bus,
    settings: messagingSettings({ endpoints }),
    organizationUri: 'https://invented.example.test',
  };
  const webhooks = serviceEndpointDelivery(store, withBus ? { messaging } : undefined);
  const runner = wireRegisteredSteps(store, webhooks, diagnostic);
  ownedFixture(t).add(async () => {
    await runner.close();
    await api.close();
  });
  const job = () => store.tableRows('asyncoperation').find((row) => row.owningextensionid?.id === STEP);
  return { store, bus, runner, diagnostics, job, register };
}

const create = (store, id = WIDGET) => store.create('x_widget', { x_widgetid: id, x_name: 'alpha' }, { admin: true });

test('a contract 2 async step sends exactly one message per committed event, with the RemoteExecutionContext and listener properties', async (t) => {
  const { store, bus, runner, job } = await world(t);
  await create(store);
  await create(store, '77777777-7777-4777-8777-777777777799');
  await runner.drain();
  const messages = bus.peek('x-queue');
  assert.equal(messages.length, 2);
  const [first] = messages;
  assert.deepEqual(Object.keys(first.body), PROPERTIES);
  assert.equal(first.body.MessageName, 'Create');
  assert.equal(first.body.PrimaryEntityName, 'x_widget');
  assert.equal(first.body.PrimaryEntityId, WIDGET);
  assert.equal(first.body.IsInTransaction, false);
  assert.equal(first.messageId, first.body.OperationId);
  assert.deepEqual(first.properties, {
    organizationUri: 'https://invented.example.test',
    callingUser: first.body.UserId,
    initiatingUser: first.body.InitiatingUserId,
    entity: 'x_widget',
    requestName: 'Create',
  });
  assert.equal(job().statuscode, 30, 'the System Job succeeded');
});

test('a rolled-back write sends nothing', async (t) => {
  const { store, bus, runner } = await world(t);
  await assert.rejects(
    store.transact(() => {
      store.createRecord('x_widget', { x_widgetid: WIDGET, x_name: 'alpha' }, { admin: true });
      throw new Error('invented rollback');
    }),
  );
  await runner.drain();
  assert.equal(bus.peek('x-queue').length, 0);
  assert.equal(store.tableRows('x_widget').length, 0);
});

test('a sync contract 5 step sends inside the transaction: a commit keeps the message, a failing transaction takes it away', async (t) => {
  const { store, bus } = await world(t, { mode: 0, contract: 5, endpoints: { 'Invented queue': 'local/x-topic' } });
  await assert.rejects(
    store.transact(() => {
      store.createRecord('x_widget', { x_widgetid: WIDGET, x_name: 'alpha' }, { admin: true });
      throw new Error('invented rollback');
    }),
  );
  await store.transact(() => {}); // any send queued outside the transaction would have run by now
  assert.equal(bus.peek('x-topic').length, 0, 'the rolled-back transaction left no message');
  await create(store);
  const [message] = bus.peek('x-topic');
  assert.equal(message.body.IsInTransaction, true);
  assert.equal(message.properties.requestName, 'Create');
  assert.equal(bus.peek('x-topic').length, 1);
});

// @test-kind contract+security: Paqvilo reports an unmapped endpoint and keeps its authentication value out of diagnostics
test('an unmapped endpoint is reported and its System Job Failed, never dropped silently', async (t) => {
  const { store, bus, runner, diagnostics, job } = await world(t, { endpoints: {} });
  await create(store);
  await runner.drain();
  assert.equal(bus.peek('x-queue').length, 0);
  assert.equal(job().statuscode, 31);
  assert.match(job().message, /no providers\.messaging\.endpoints mapping/);
  const note = diagnostics.find((entry) => entry.code === 'SERVICE_ENDPOINT_UNMAPPED');
  assert.equal(note.endpointId, ENDPOINT);
  assert.ok(!JSON.stringify(diagnostics).includes('invented-sas-key'), 'no authvalue in diagnostics');
});

// @test-kind contract: Paqvilo's providers.messaging.endpoints mapping
test('an unmapped sync step fails the operation and rolls it back', async (t) => {
  const { store } = await world(t, { mode: 0, endpoints: {} });
  await assert.rejects(create(store), /no providers\.messaging\.endpoints mapping/);
  assert.equal(store.tableRows('x_widget').length, 0);
});

// @test-kind contract: Paqvilo does not simulate a contract 2 job without a messaging provider
test('without a messaging provider a contract 2 job is Canceled', async (t) => {
  const { store, runner, diagnostics, job } = await world(t, { bus: false });
  await create(store);
  await runner.drain();
  assert.equal(job().statuscode, 32);
  assert.match(job().message, /messaging provider/);
  assert.ok(
    diagnostics.some((entry) => entry.code === 'WEBHOOK_NOT_DELIVERED' && entry.reason === 'contract-not-simulated'),
  );
});

// @test-kind contract: Event Hubs capture requires an explicit local mapping and a JSON endpoint
test('an ordinary queue mapping does not enable Event Hubs capture', async (t) => {
  const { store, runner, diagnostics, job } = await world(t, { contract: 7 });
  await create(store);
  await runner.drain();
  assert.equal(job().statuscode, 32);
  const skipped = diagnostics.find((entry) => entry.code === 'WEBHOOK_NOT_DELIVERED');
  assert.match(skipped.message, /contract 7 is not supported/);
  assert.equal(job().message, skipped.message);
  assert.ok(!JSON.stringify(diagnostics).includes('invented-sas-key'));
});

const gridMapping = { [ENDPOINT]: 'local/event-grid/widgets' };
const hubMapping = { [ENDPOINT]: 'local/event-hub/widgets' };

// @test-kind contract: the local bus must keep distinct steps that share an operation and destination
test('local event captures retain both stages of the same operation', async (t) => {
  const before = '77777777-7777-4777-8777-777777777704';
  for (const [contract, endpoints, fields] of [
    [9, gridMapping, { schematype: 2 }],
    [7, hubMapping, { messageformat: 2 }],
  ]) {
    const { store, bus, register } = await world(t, { mode: 0, contract, fields, endpoints });
    await register(before, 20);
    await create(store);
    const messages = bus.peek(endpoints[ENDPOINT].slice('local/'.length));
    const contexts = messages.map(({ body }) => (contract === 9 ? body.data : body));
    assert.deepEqual(
      contexts.map((data) => data.Stage),
      [20, 40],
    );
    assert.equal(contexts[0].OperationId, contexts[1].OperationId);
    const ids = [before, STEP].map((step) => `${contexts[0].OperationId}:${step}`);
    assert.deepEqual(
      messages.map((message) => message.messageId),
      ids,
    );
    if (contract === 9)
      assert.deepEqual(
        messages.map((message) => message.body.id),
        ids,
      );
  }
});

// @test-kind unproven: local mapping of Dataverse activity to a publisher-side Event Grid envelope
test('a committed step publishes one Event Grid event with operation time, identity and execution context', async (t) => {
  const { store, runner, bus, job } = await world(t, {
    contract: 9,
    fields: { schematype: 1, messageformat: 2 },
    endpoints: gridMapping,
  });
  await create(store);
  await runner.drain();
  assert.equal(job().statuscode, 30);
  const messages = bus.peek('event-grid/widgets');
  assert.equal(messages.length, 1);
  const [{ messageId, contentType, body }] = messages;
  assert.equal(contentType, 'application/json');
  const [{ data }] = body;
  assert.deepEqual(Object.keys(data), PROPERTIES);
  assert.equal(messageId, `${data.OperationId}:${STEP}`);
  assert.deepEqual(body, [
    {
      id: messageId,
      eventType: 'Dataverse.Create',
      subject: `/tables/x_widget/${WIDGET}`,
      eventTime: new Date(job().createdon).toISOString(),
      dataVersion: '1.0',
      data,
    },
  ]);
  assert.ok(!JSON.stringify(messages).includes('invented-sas-key'));
});

// @test-kind unproven: the local CloudEvents envelope wraps the synchronous context and joins a store transaction
test('CloudEvents capture honors rollback and the synchronous SDK drive', async (t) => {
  const { store, bus } = await world(t, {
    mode: 0,
    contract: 9,
    fields: { schematype: 2 },
    endpoints: gridMapping,
  });
  const write = () => store.createRecord('x_widget', { x_widgetid: WIDGET, x_name: 'alpha' }, { admin: true });
  await assert.rejects(
    store.transact(() => {
      write();
      throw new Error('rollback probe');
    }),
    /rollback probe/,
  );
  assert.deepEqual(bus.peek('event-grid/widgets'), []);
  await store.transact(write);
  const [message] = bus.peek('event-grid/widgets');
  assert.equal(message.contentType, 'application/cloudevents+json');
  const { data, time } = message.body;
  assert.equal(data.IsInTransaction, true);
  assert.equal(data.OperationCreatedOn, `/Date(${Date.parse(time)})/`);
  assert.deepEqual(message.body, {
    specversion: '1.0',
    id: `${data.OperationId}:${STEP}`,
    subject: `/tables/x_widget/${WIDGET}`,
    source: data.OrganizationId ? `/dataverse/${data.OrganizationId}` : '/dataverse',
    time,
    type: 'Dataverse.Create',
    datacontenttype: 'application/json',
    data,
  });
});

// @test-kind contract: JSON Event Hubs captures preserve the execution context without an Event Grid envelope
test('an Event Hubs mapping captures a JSON execution context', async (t) => {
  const { store, runner, bus, job } = await world(t, {
    contract: 7,
    fields: { messageformat: 2 },
    endpoints: hubMapping,
  });
  store.traces = createTraceStore();
  await create(store);
  await runner.drain();
  assert.equal(job().statuscode, 30);
  const [send] = store.traces.spans({ kind: 'eventhub', module: 'messaging' }).items;
  assert.equal(send.attributes.channel, 'hub');
  const [message] = bus.peek('event-hub/widgets');
  assert.equal(message.contentType, 'application/json');
  assert.equal(message.messageId, `${message.body.OperationId}:${STEP}`);
  assert.deepEqual(Object.keys(message.body), PROPERTIES);
  assert.equal(message.body.PrimaryEntityId, WIDGET);
});

// @test-kind contract+security: full traces distinguish local event captures and omit endpoint authentication
test('an awaited synchronous step traces the event envelope and no endpoint credentials', async (t) => {
  const { store, bus } = await world(t, {
    mode: 0,
    contract: 9,
    fields: { schematype: 1, url: 'https://events.example.test/unused?key=invented-query-value' },
    endpoints: gridMapping,
  });
  const traces = createTraceStore({ settings: { level: 'full' } });
  store.traces = traces;
  const request = traces.start({ kind: 'http', name: 'POST /invented/widgets' });
  await traces.run(request, () => create(store));
  request.end();
  const { spans } = traces.tree(request.traceId);
  const send = spans.find((span) => span.kind === 'eventgrid');
  assert.equal(send.module, 'messaging');
  assert.equal(send.attributes.transport, 'eventgrid');
  assert.equal(send.attributes.external, false);
  assert.equal(send.input.contentType, 'application/json');
  assert.deepEqual(send.input.body, bus.peek('event-grid/widgets')[0].body);
  assert.equal(
    spans.some((span) => span.kind === 'http-out'),
    false,
  );
  assert.doesNotMatch(JSON.stringify(spans), /invented-sas-key|invented-query-value/);
});

// @test-kind contract: an incompatible Event Grid endpoint is canceled and does not fall back to a plain queue
test('an XML event registration cannot publish to a JSON capture', async (t) => {
  const { store, runner, bus, job } = await world(t, {
    contract: 9,
    fields: { messageformat: 3, schematype: 1 },
    endpoints: gridMapping,
  });
  await create(store);
  await runner.drain();
  assert.equal(job().statuscode, 32);
  assert.match(job().message, /contract 9 is not supported.*JSON/);
  assert.deepEqual(bus.peek('event-grid/widgets'), []);
});

// @test-kind contract: the simulator checks routing without making a delivery
test('TriggerServiceEndpointCheck accepts mapped queues and compatible local event captures', async () => {
  const store = await new DataStore({ state: emptyState() }).init();
  const bus = createLocalMessageBus({ store });
  const action = async (providers) => {
    const ops = [];
    await installRegistration({
      store: new DataStore({ state: emptyState() }),
      recordHooks: { add() {} },
      registry: { register: (op) => ops.push(op) },
      principals: {},
      // The registration seed makes its ids from the organization id.
      settings: { organizationId: '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f' },
      providers,
    });
    const op = ops.find((item) => item.name === 'TriggerServiceEndpointCheck');
    return (row) => op.handle({ target: { id: 'row', row }, body: {}, user: { systemuserid: 'x' } });
  };
  const probe = await action({
    messaging: { bus, settings: messagingSettings({ endpoints: { [ENDPOINT]: 'local/x-queue' } }) },
  });
  for (const contract of [2, 5, 6])
    assert.deepEqual(await probe({ serviceendpointid: ENDPOINT, contract }), { status: 204 }, `contract ${contract}`);
  // Each refusal is the check's own, named by its text: another failed request is a 400 too.
  const refusedFor = (text) => (error) => error.status === 400 && error.message.includes(text);
  await assert.rejects(
    probe({ serviceendpointid: '77777777-7777-4777-8777-777777777700', contract: 2 }),
    refusedFor('has no providers.messaging.endpoints mapping'),
  );
  await assert.rejects(
    probe({ serviceendpointid: ENDPOINT, contract: 7 }),
    refusedFor('endpoint contract 7 is not supported without local/event-hub/<name>'),
  );
  await assert.rejects(
    (await action({ messaging: null }))({ serviceendpointid: ENDPOINT, contract: 2 }),
    refusedFor('endpoint contract 2 requires a messaging provider'),
  );
  assert.equal(bus.peek('x-queue').length, 0, 'the check sends nothing');
  const grid = { serviceendpointid: ENDPOINT, contract: 9, schematype: 2 };
  const hub = { serviceendpointid: ENDPOINT, contract: 7, messageformat: 2 };
  const gridProbe = await action({ messaging: { bus, settings: messagingSettings({ endpoints: gridMapping }) } });
  const hubProbe = await action({ messaging: { bus, settings: messagingSettings({ endpoints: hubMapping }) } });
  assert.deepEqual(await gridProbe(grid), { status: 204 });
  assert.deepEqual(await hubProbe(hub), { status: 204 });
  await assert.rejects(gridProbe(hub), /contract 7 is not supported/);
  await assert.rejects(gridProbe({ ...grid, schematype: null }), /contract 9 is not supported/);
  await assert.rejects(hubProbe({ ...hub, messageformat: 1 }), /contract 7 is not supported/);
  const external = {
    id: 'local',
    send: () => assert.fail('no external send'),
    descriptor: { kind: 'servicebus-emulator' },
  };
  const refused = await action({
    messaging: { bus: external, settings: messagingSettings({ endpoints: gridMapping }) },
  });
  await assert.rejects(refused(grid), /contract 9 is not supported/);
  assert.deepEqual(bus.peek('event-grid/widgets'), []);
  assert.deepEqual(bus.peek('event-hub/widgets'), []);
});
