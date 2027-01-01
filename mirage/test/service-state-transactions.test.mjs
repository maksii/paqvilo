// @test-kind contract: the local Azure services take no part in a Dataverse transaction (docs/azure-sdk-endpoints.md, "State"): their writes commit beside one that runs, stay when it fails, and never save its own changes early
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { QUEUE_MESSAGE_TABLE, QUEUE_SEQUENCE_TABLE } from '../lib/service-state.mjs';
import { pagedRecordsOf } from '../lib/record-tables.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { stateTrackingChecks } from '../lib/state-tracking.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { startEndpoints } from './support/azure-endpoints.mjs';

test.before(() => {
  stateTrackingChecks.verify = true;
});
test.after(() => {
  stateTrackingChecks.verify = false;
});

const JSON_ENTITY = { 'content-type': 'application/json', accept: 'application/json;odata=nometadata' };
const message = (text) => ({ body: `<QueueMessage><MessageText>${text}</MessageText></QueueMessage>` });
const code = (reply) => reply.headers['x-ms-error-code'];
const value = (reply, name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(reply.text)?.[1];

function accounts(rows = 2) {
  const state = emptyState();
  state.mappings.account = { logicalName: 'account', entitySet: 'accounts', idColumn: 'accountid', fields: {} };
  state.tables.account = Array.from({ length: rows }, (_, index) => ({ accountid: `a${index}`, name: 'before' }));
  return state;
}
async function fixture(t, { file = false, persistence, state = accounts(), ...options } = {}) {
  if (!file) return startEndpoints(t, { store: await new DataStore({ state }).init(), ...options });
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'service-state-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'state.json');
  const store = await new DataStore({ file: target, state, persistence }).init();
  ownedFixture(t).add(() => store.close());
  /** What a restart would read now. */
  const restarted = () => readStateFile(target);
  return { ...(await startEndpoints(t, { store, ...options })), restarted, target };
}

const rename = (store, name) => store.mutateRow('account', store.tableRows('account'), 0, { name });
const names = (state) => state.tables.account.map((row) => row.name);
/** A transaction that changes a row, waits (as a synchronous step does for a service), changes one more and ends. */
async function waiting(store, { options = { incremental: true }, before = () => {}, after = () => {} } = {}) {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const run = store.transact(async () => {
    rename(store, 'waiting');
    before();
    entered.resolve();
    await release.promise;
    store.insertRow('account', store.tableRows('account'), { accountid: 'late', name: 'after the wait' });
    after();
  }, options);
  run.catch(() => {});
  await entered.promise;
  return {
    end: () => {
      release.resolve();
      return run;
    },
  };
}
const fail = () => {
  throw new Error('Refused after the wait');
};

const kinds = {
  incremental: { incremental: true },
  tracked: { tracked: true },
  plain: {},
  isolated: { isolated: true },
};
for (const [kind, options] of Object.entries(kinds))
  for (const fails of [false, true])
    test(`writes to every service commit beside ${kind} work that ${fails ? 'fails' : 'succeeds'} later`, async (t) => {
      const { store, blob, queue, table, providers } = await fixture(t);
      const bus = providers.messaging.bus;
      const work = await waiting(store, { options, after: fails ? fail : undefined });
      assert.equal((await blob('PUT', '/files?restype=container')).status, 201);
      const put = await blob('PUT', '/files/a.txt', { body: 'hi', headers: { 'x-ms-blob-type': 'BlockBlob' } });
      assert.equal(put.status, 201);
      assert.equal((await queue('PUT', '/jobs')).status, 201);
      assert.equal((await queue('POST', '/jobs/messages', message('one'))).status, 201);
      const created = await table('POST', '/Tables', { headers: JSON_ENTITY, body: '{"TableName":"Jobs"}' });
      assert.equal(created.status, 201);
      await bus.send('orders', { number: 1 });
      // Each one also reads what is committed, without the changes of the open work.
      assert.equal((await blob('GET', '/files/a.txt')).text, 'hi');
      assert.equal(value(await queue('GET', '/jobs/messages?peekonly=true'), 'MessageText'), 'one');
      assert.deepEqual((await table('GET', '/Tables', { headers: JSON_ENTITY })).json().value, [{ TableName: 'Jobs' }]);
      const [received] = await bus.receive('orders');
      assert.deepEqual(received.body, { number: 1 });
      await bus.complete(received.lockToken);
      await bus.send('orders', { number: 2 });
      assert.deepEqual(names(store.state), ['before', 'before']);

      if (fails) await assert.rejects(work.end(), /Refused after the wait/);
      else await work.end();
      assert.deepEqual(names(store.state), fails ? ['before', 'before'] : ['waiting', 'before', 'after the wait']);
      assert.equal((await blob('GET', '/files/a.txt')).text, 'hi');
      assert.equal(value(await queue('GET', '/jobs/messages'), 'MessageText'), 'one');
      assert.equal((await table('GET', "/Tables('Jobs')", { headers: JSON_ENTITY })).status, 200);
      const [second] = await bus.receive('orders');
      assert.deepEqual([second.body, second.sequenceNumber], [{ number: 2 }, 2]);
      assert.equal(store.isolatedCount, 0);
    });

for (const [mode, persistence] of Object.entries({ checkpoint: undefined, journal: { journalThresholdBytes: 0 } }))
  test(`a restart (${mode}) finds the write of a service and nothing of the work that still waits`, async (t) => {
    const { store, queue, restarted, providers } = await fixture(t, { file: true, persistence, state: accounts(400) });
    await queue('PUT', '/jobs');
    // The open work goes on changing rows while the service's commit is written.
    let writing = true;
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const work = store.transact(
      async () => {
        rename(store, 'waiting');
        entered.resolve();
        for (let index = 0; writing; index = (index + 1) % 400) {
          store.state.tables.account[index].name = 'leaked';
          await new Promise(setImmediate);
        }
        await release.promise;
      },
      { tracked: true },
    );
    await entered.promise;
    for (let round = 0; round < 5; round++) {
      assert.equal((await queue('POST', '/jobs/messages', message(`text ${round}`))).status, 201);
      const saved = await restarted();
      assert.equal(new Set(names(saved)).has('leaked') || new Set(names(saved)).has('waiting'), false);
      assert.equal(Object.values(saved.simulator.azureQueues)[0].length, round + 1);
    }
    await providers.messaging.bus.send('orders', 'kept');
    writing = false;
    release.resolve();
    await work;
    const saved = await restarted();
    assert.ok(names(saved).includes('leaked'));
    assert.equal(Object.values(saved.simulator.azureQueues)[0].length, 5);
    assert.deepEqual(
      saved.tables[QUEUE_MESSAGE_TABLE].map((row) => row.entity),
      ['orders'],
    );
    assert.deepEqual(saved, store.snapshot());
  });

test('a whole state file that a service writes holds nothing that the open work changes meanwhile', async (t) => {
  const state = accounts();
  state.tables.untouched = [{ untouchedid: 'u1', name: 'before' }];
  const { store, queue, restarted } = await fixture(t, { file: true, state });
  let changeInside;
  const work = await waiting(store, {
    options: { tracked: true },
    before: () => {
      const inside = AsyncLocalStorage.snapshot();
      changeInside = () => inside(() => void (store.state.tables.untouched[0].name = 'leaked'));
    },
  });
  const prepare = store.storage.prepareCheckpoint;
  store.storage.prepareCheckpoint = function (...args) {
    changeInside();
    return prepare.apply(this, args);
  };
  await queue('PUT', '/jobs');
  store.storage.prepareCheckpoint = prepare;
  assert.equal((await restarted()).tables.untouched[0].name, 'before');
  await work.end();
  assert.equal((await restarted()).tables.untouched[0].name, 'leaked');
});

for (const [kind, options] of Object.entries(kinds))
  test(`${kind} work that a service wrote beside still journals only its difference`, async (t) => {
    const { store, queue, restarted } = await fixture(t, { file: true, persistence: { journalThresholdBytes: 0 } });
    await queue('PUT', '/jobs');
    const work = await waiting(store, { options });
    await queue('POST', '/jobs/messages', message('one'));
    assert.equal(store.lastSave.mode, 'journal');
    await work.end();
    assert.equal(store.lastSave.mode, 'journal');
    assert.deepEqual(await restarted(), store.snapshot());
  });

test('a rollback keeps the write of a service in the state file as well', async (t) => {
  const { store, queue, restarted } = await fixture(t, { file: true, persistence: { journalThresholdBytes: 0 } });
  const work = await waiting(store, { after: fail });
  await queue('PUT', '/jobs');
  await assert.rejects(work.end(), /Refused/);
  const saved = await restarted();
  assert.deepEqual([names(saved), Object.values(saved.simulator.azureQueues)], [['before', 'before'], [[]]]);
  await store.transact(() => rename(store, 'later'), { incremental: true });
  assert.deepEqual(await restarted(), store.snapshot());
});

test('a compaction and a snapshot during the wait hold the committed state', async (t) => {
  const { store, queue, restarted } = await fixture(t, { file: true, persistence: { journalThresholdBytes: 0 } });
  const work = await waiting(store);
  await queue('PUT', '/jobs');
  assert.deepEqual(names(store.snapshot()), ['before', 'before']);
  assert.equal(Object.keys(store.snapshot().simulator.azureQueues).length, 1);
  await work.end();
  await store.compact();
  assert.deepEqual(await restarted(), store.snapshot());
});

test('conditions are judged between concurrent requests while work waits', async (t) => {
  const clock = fixedClock();
  const { store, blob, queue, table, providers } = await fixture(t, { clock });
  await blob('PUT', '/files?restype=container');
  await queue('PUT', '/jobs');
  await queue('POST', '/jobs/messages', message('only'));
  await table('POST', '/Tables', { headers: JSON_ENTITY, body: '{"TableName":"Jobs"}' });
  const work = await waiting(store);
  const statuses = async (...requests) => (await Promise.all(requests)).map((reply) => reply.status).sort();

  const block = { 'x-ms-blob-type': 'BlockBlob' };
  const create = (body) => blob('PUT', '/files/a.txt', { body, headers: { ...block, 'if-none-match': '*' } });
  assert.deepEqual(await statuses(create('1'), create('2')), [201, 409]);
  const { etag } = (await blob('HEAD', '/files/a.txt')).headers;
  const replace = (body) => blob('PUT', '/files/a.txt', { body, headers: { ...block, 'if-match': etag } });
  assert.deepEqual(await statuses(replace('3'), replace('4')), [201, 412]);

  const entity = (body) => ({ headers: JSON_ENTITY, body: JSON.stringify(body) });
  const insert = () => table('POST', '/Jobs', entity({ PartitionKey: 'p', RowKey: 'r', count: 0 }));
  assert.deepEqual(await statuses(insert(), insert()), [201, 409]);
  const at = "/Jobs(PartitionKey='p',RowKey='r')";
  const tag = (await table('GET', at, { headers: JSON_ENTITY })).headers.etag;
  const merge = (count) => {
    const request = entity({ count });
    return table('PUT', at, { ...request, headers: { ...request.headers, 'if-match': tag } });
  };
  clock.advance(1000);
  assert.deepEqual(await statuses(merge(1), merge(2)), [204, 412]);

  const receive = () => queue('GET', '/jobs/messages?visibilitytimeout=30');
  const got = (await Promise.all([receive(), receive()])).map((reply) => value(reply, 'MessageText'));
  assert.deepEqual(got.filter(Boolean), ['only']);
  const { bus } = providers.messaging;
  await bus.send('orders', 'only');
  const locked = await Promise.all([bus.receive('orders'), bus.receive('orders')]);
  assert.equal(locked.flat().length, 1);
  await work.end();
  assert.equal(value(await receive(), 'MessageText'), undefined, 'the message stays hidden');
  await bus.complete(locked.flat()[0].lockToken);
  assert.equal(bus.stats('orders').active ?? 0, 0);
});

test('an entity group transaction commits whole or not at all while work waits', async (t) => {
  const { store, table } = await fixture(t);
  await table('POST', '/Tables', { headers: JSON_ENTITY, body: '{"TableName":"Jobs"}' });
  const work = await waiting(store);
  const batch = (...keys) => {
    const parts = keys.flatMap((key) => [
      '--change',
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      '',
      'POST http://127.0.0.1/devstoreaccount1/Jobs HTTP/1.1',
      'Content-Type: application/json',
      'Prefer: return-no-content',
      '',
      JSON.stringify({ PartitionKey: 'p', RowKey: key }),
    ]);
    const body = [
      '--batch',
      'Content-Type: multipart/mixed; boundary=change',
      '',
      ...parts,
      '--change--',
      '--batch--',
      '',
    ];
    return table('POST', '/$batch', {
      headers: { 'content-type': 'multipart/mixed; boundary=batch' },
      body: body.join('\r\n'),
    });
  };
  const keys = async () =>
    (await table('GET', '/Jobs()', { headers: JSON_ENTITY })).json().value.map((row) => row.RowKey);
  assert.match((await batch('1', '2')).text, /HTTP\/1\.1 204/);
  assert.match((await batch('3', '1')).text, /HTTP\/1\.1 409/);
  assert.deepEqual(await keys(), ['1', '2']);
  await work.end();
  assert.deepEqual(await keys(), ['1', '2']);
});

test('a write that needs a Dataverse row still waits for the open work, also when a message starts it', async (t) => {
  const messaging = { local: { kind: 'local-queue', queues: { orders: {} } } };
  const { store, broker, providers } = await fixture(t, { providers: { messaging } });
  const seen = [];
  const handled = Promise.withResolvers();
  const subscription = await broker.subscribe('orders', {
    handler: async () => {
      seen.push(names(store.state));
      await store.transact(() => rename(store, 'from the consumer'), { incremental: true });
      seen.push(names(store.state));
      handled.resolve();
    },
  });
  ownedFixture(t).add(() => subscription?.close?.());
  // The waiting code itself sends, so the consumer starts beside its open transaction.
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const work = store.transact(
    async () => {
      rename(store, 'waiting');
      await providers.messaging.bus.send('orders', 'go');
      entered.resolve();
      await release.promise;
    },
    { incremental: true },
  );
  await entered.promise;
  while (!seen.length) await new Promise(setImmediate);
  assert.deepEqual(seen, [['before', 'before']]);
  release.resolve();
  await work;
  await handled.promise;
  assert.deepEqual(seen[1], ['from the consumer', 'before']);
});

test('what a send from open work starts does not join that work', async (t) => {
  const { store, providers } = await fixture(t);
  const { bus } = providers.messaging;
  const started = Promise.withResolvers();
  t.after(bus.onChange(() => setImmediate(() => started.resolve(store.inTransaction()))));
  const joined = await store.transact(
    async () => {
      await bus.send('orders', 'x');
      return started.promise;
    },
    { incremental: true },
  );
  assert.equal(joined, false);
});

test('a reset, an import and a preset that run while a service writes decide what is left', async (t) => {
  const { store, queue } = await fixture(t);
  const replacement = () => ({ ...accounts(1), simulator: {} });
  // The service wrote to a queue of before the replacement: a replaced state is the one that was asked for.
  await queue('PUT', '/old');
  let work = await waiting(store, { after: () => void (store.state = replacement()) });
  await queue('POST', '/old/messages', message('x'));
  await work.end();
  assert.deepEqual([names(store.state), store.state.simulator?.azureQueues], [['before'], undefined]);
  // replaceState compares the revision: writes of a service are no reason to refuse it, another commit is.
  const { revision } = store;
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  work = store.transact(
    async () => {
      entered.resolve();
      await release.promise;
      await store.replaceState(replacement(), { expectedRevision: revision, nested: true });
    },
    { isolated: true },
  );
  await entered.promise;
  assert.equal((await queue('PUT', '/during')).status, 201);
  assert.ok(store.revision > revision);
  release.resolve();
  await work;
  assert.deepEqual(names(store.state), ['before']);
});

test('a replacement that a service wrote beside is saved whole, so the file keeps no replaced row', async (t) => {
  const { store, queue, restarted, target } = await fixture(t, {
    file: true,
    persistence: { journalThresholdBytes: 0 },
  });
  const replace = () => store.replaceState(accounts(1), { nested: true });
  const replacements = [
    ['PUT', { isolated: true, checkpoint: true }],
    ['PUT', { cloneResult: false, lazyReadSnapshot: true }],
    ['GET', { cloneResult: false, lazyReadSnapshot: true }],
  ];
  for (const [method, options] of replacements) {
    await store.transact(() => rename(store, 'replaced'), { incremental: true });
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const work = store.transact(async () => {
      entered.resolve();
      await release.promise;
      await replace();
    }, options);
    await entered.promise;
    await queue(method, method === 'PUT' ? '/jobs' : '/jobs/messages'); // a receive only reads
    release.resolve();
    await work;
    assert.equal((await fs.readFile(target, 'utf8')).includes('replaced'), false);
    assert.deepEqual(await restarted(), store.snapshot());
  }
});

test('a write that arrives after a replacement started but touched nothing the replacement had is kept', async (t) => {
  const { store, queue } = await fixture(t);
  const work = await waiting(store, { after: () => void (store.state = accounts(1)) });
  await queue('PUT', '/new');
  await work.end();
  assert.equal(Object.keys(store.state.simulator.azureQueues).length, 1);
});

test('a post that belongs to the open work and one from outside keep one numbering', async (t) => {
  for (const fails of [false, true]) {
    const { store, providers } = await fixture(t);
    const { bus } = providers.messaging;
    await bus.send('orders', 'first');
    const work = await waiting(store, {
      before: () => {
        bus.sendInTransaction('orders', 'joined', { messageId: 'j1' });
        bus.sendInTransaction('orders', 'twice', { messageId: 'same' });
      },
      after: fails ? fail : undefined,
    });
    await bus.send('orders', 'outside');
    await bus.send('orders', 'twice, outside', { messageId: 'same' });
    if (fails) await assert.rejects(work.end(), /Refused/);
    else await work.end();
    await bus.send('orders', 'last');
    const held = bus.peek('orders').map((item) => [item.sequenceNumber, item.body]);
    const expected = [
      [1, 'first'],
      [2, 'outside'],
      [3, 'twice, outside'],
    ];
    assert.deepEqual(held.slice(0, 3), expected);
    assert.deepEqual(
      held.slice(3).map(([, body]) => body),
      fails ? ['last'] : ['joined', 'last'],
    );
    const numbers = held.map(([number]) => number);
    assert.deepEqual(
      numbers,
      [...new Set(numbers)].sort((a, b) => a - b),
    );
    assert.equal(store.state.tables[QUEUE_SEQUENCE_TABLE].length, 1);
  }
});

test('sessions and the copies of a topic fit together when the open work posted as well', async (t) => {
  const local = {
    kind: 'local-queue',
    queues: { steps: { requiresSession: true } },
    topics: { events: { subscriptions: { all: {} } } },
  };
  const { store, providers } = await fixture(t, { providers: { messaging: { local } } });
  const { bus } = providers.messaging;
  await bus.send('steps', 'a1', { sessionId: 'a' });
  const work = await waiting(store, {
    before: () => {
      bus.sendInTransaction('steps', 'b1', { sessionId: 'b' });
      bus.sendInTransaction('events', 'joined');
    },
  });
  const session = await bus.acceptSession('steps');
  assert.equal(session.sessionId, 'a');
  await bus.send('events', 'outside');
  await work.end();
  assert.equal((await bus.acceptSession('steps')).sessionId, 'b', 'the first session is still locked');
  assert.deepEqual(
    bus.peek('events/subscriptions/all').map((item) => [item.sequenceNumber, item.body]),
    [
      [1, 'outside'],
      [2, 'joined'],
    ],
  );
  const origins = store.state.tables[QUEUE_MESSAGE_TABLE].filter((row) => row.entity.startsWith('events'));
  assert.deepEqual(
    origins.map((row) => row.enqueuesequencenumber),
    [1, 2],
  );
});

test('one message that the open work and a consumer both settle is a conflict, and the settled one stays', async (t) => {
  const { store, providers } = await fixture(t);
  const { bus } = providers.messaging;
  await bus.send('orders', 'x');
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const work = store.transact(
    async () => {
      rename(store, 'waiting');
      await bus.receive('orders', { mode: 'receiveAndDelete', nested: true });
      entered.resolve();
      await release.promise;
    },
    { incremental: true },
  );
  await entered.promise;
  const [taken] = await bus.receive('orders', { mode: 'receiveAndDelete' });
  assert.equal(taken.body, 'x');
  release.resolve();
  await assert.rejects(work, { code: 'StateConflict' });
  assert.deepEqual([names(store.state), bus.peek('orders')], [['before', 'before'], []]);
});

test('the actions of a flow commit on their own and stay when its transaction fails', async (t) => {
  const bound = (connector, provider, more) => ({
    connector,
    provider,
    settings: { parameters: { account: 'contoso', ...more } },
  });
  const { store, providers } = await fixture(t, {
    providers: { messaging: { local: { kind: 'local-queue', queues: { orders: {} } } } },
    connections: {
      shared_azurequeues: bound('shared_azurequeues', 'azure-queues', { queue: 'jobs' }),
      shared_azuretables: bound('shared_azuretables', 'azure-tables', { table: 'Rows' }),
    },
  });
  const { connectors } = providers;
  const invoke = async (connectorId, operationId, parameters, connectionId) => {
    const connection = connectors.resolve({ connectorId, connectionId });
    return (await connectors.invoke({ connectorId, operationId, connection, parameters })).body;
  };
  const storage = (connectorId) => (operationId, parameters) =>
    invoke(connectorId, operationId, { storageAccountName: 'contoso', ...parameters }, connectorId);
  const queues = storage('shared_azurequeues'),
    tables = storage('shared_azuretables');
  const run = store.transact(
    async () => {
      rename(store, 'from the flow');
      await queues('PutQueue_V2', { queueName: 'jobs' });
      await queues('PutMessage_V2', { queueName: 'jobs', message: 'one' });
      const got = await queues('GetMessages_V2', { queueName: 'jobs' });
      assert.equal(got.QueueMessagesList.QueueMessage[0].MessageText, 'one');
      const key = { PartitionKey: 'p', RowKey: 'r' };
      await tables('CreateTable_V2', { TableName: 'Rows' });
      await tables('CreateEntity_V2', { tableName: 'Rows', entity: key });
      assert.equal((await tables('GetEntity_V2', { tableName: 'Rows', ...key })).RowKey, 'r');
      const content = { entityName: 'orders', message: { ContentData: 'eA==' } };
      await invoke('shared_servicebus', 'SendMessage', content);
      const read = await invoke('shared_servicebus', 'GetMessagesFromQueueWithPeekLock', { queueName: 'orders' });
      assert.equal(read.length, 1);
      fail();
    },
    { tracked: true },
  );
  await assert.rejects(run, /Refused/);
  const { azureQueues, azureTables } = store.state.simulator;
  assert.deepEqual(names(store.state), ['before', 'before']);
  assert.equal(Object.values(azureQueues)[0].length, 1);
  assert.match(JSON.stringify(azureTables), /"RowKey":"r"/);
  assert.equal(providers.messaging.bus.peek('orders').length, 1);
});

test('work that only reads keeps what it read, and what it writes after a service wrote stays its own', async (t) => {
  for (const fails of [false, true]) {
    const { store, queue } = await fixture(t);
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers(),
      written = Promise.withResolvers(),
      finish = Promise.withResolvers();
    const reading = store.transact(
      async () => {
        entered.resolve();
        await release.promise;
        assert.equal(store.state.simulator?.azureQueues, undefined);
        store.pluginRollbackBoundary.ensureSnapshot();
        rename(store, 'written late');
        written.resolve();
        await finish.promise;
        if (fails) fail();
      },
      { skipSaveIfUnchanged: true, lazyReadSnapshot: true },
    );
    reading.catch(() => {});
    await entered.promise;
    assert.equal((await queue('PUT', '/jobs')).status, 201);
    release.resolve();
    await written.promise;
    assert.deepEqual(names(store.state), ['before', 'before']);
    finish.resolve();
    if (fails) await assert.rejects(reading, /Refused/);
    else await reading;
    assert.deepEqual(names(store.state), [fails ? 'before' : 'written late', 'before']);
    assert.equal(Object.keys(store.state.simulator.azureQueues).length, 1);
  }
});

test('a read that a service wrote beside keeps the rows it holds private when it writes late', async (t) => {
  for (const fails of [false, true]) {
    const { store, queue } = await fixture(t);
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const reading = store.readOperation(async () => {
      const rows = store.tableRows('account');
      entered.resolve();
      await release.promise;
      store.ensureReadSnapshot();
      store.insertRow('account', rows, { accountid: 'late', name: 'late' });
      if (fails) fail();
    });
    reading.catch(() => {});
    await entered.promise;
    await queue('PUT', '/jobs');
    release.resolve();
    if (fails) await assert.rejects(reading, /Refused/);
    else await reading;
    assert.deepEqual(names(store.state), fails ? ['before', 'before'] : ['before', 'before', 'late']);
    assert.equal(Object.keys(store.state.simulator.azureQueues).length, 1);
  }
});

test('a read whose commit stages work keeps what a service wrote beside it', async (t) => {
  const { store, queue, restarted } = await fixture(t, { file: true, persistence: { journalThresholdBytes: 0 } });
  store.addCommitStager((events) => {
    for (const { type } of events)
      store.insertRow('account', store.tableRows('account'), { accountid: 'job', name: type });
    return () => {};
  });
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const reading = store.readOperation(async () => {
    entered.resolve();
    await release.promise;
    store.committedEventCandidates.push({ type: 'staged' });
  });
  await entered.promise;
  await queue('PUT', '/jobs');
  release.resolve();
  await reading;
  assert.deepEqual(names(store.state), ['before', 'before', 'staged']);
  assert.equal(Object.keys(store.state.simulator.azureQueues).length, 1);
  assert.deepEqual(await restarted(), store.snapshot());
});

test('work that wrote nothing leaves what a service wrote beside it', async (t) => {
  const { store, queue } = await fixture(t);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const reading = store.transact(
    async () => {
      entered.resolve();
      await release.promise;
      return names(store.state);
    },
    { skipSaveIfUnchanged: true, lazyReadSnapshot: true },
  );
  await entered.promise;
  assert.equal((await queue('PUT', '/jobs')).status, 201);
  const { revision } = store;
  release.resolve();
  assert.deepEqual(await reading, ['before', 'before']);
  assert.equal(store.revision, revision);
  assert.equal(Object.keys(store.state.simulator.azureQueues).length, 1);
});

test('paged tables: messages and rows on record pages stay on them', async (t) => {
  const { store, providers, restarted } = await fixture(t, {
    file: true,
    state: accounts(50),
    persistence: { journalThresholdBytes: 0 },
  });
  const { bus } = providers.messaging;
  await bus.send('orders', 'first');
  await store.transact(() => {
    for (const [table, id] of [
      ['account', 'accountid'],
      [QUEUE_MESSAGE_TABLE, `${QUEUE_MESSAGE_TABLE}id`],
    ])
      store.state.tables[table] = store.ensureRecordSession().from(store.state.tables[table], { primaryKey: id });
  });
  const work = await waiting(store, { before: () => bus.sendInTransaction('orders', 'joined') });
  await bus.send('orders', 'outside');
  await work.end();
  assert.deepEqual(
    bus.peek('orders').map((item) => [item.sequenceNumber, item.body]),
    [
      [1, 'first'],
      [2, 'outside'],
      [3, 'joined'],
    ],
  );
  assert.deepEqual([names(store.state)[0], names(store.state).length], ['waiting', 51]);
  assert.ok(pagedRecordsOf(store.state.tables.account));
  assert.ok(pagedRecordsOf(store.state.tables[QUEUE_MESSAGE_TABLE]));
  assert.deepEqual(await restarted(), store.snapshot());
});

test('two pieces of work and many writes of services end with every change', async (t) => {
  const { store, queue, providers } = await fixture(t);
  const { bus } = providers.messaging;
  await queue('PUT', '/jobs');
  const work = Array.from({ length: 20 }, (_, index) =>
    store.transact(
      async () => {
        store.insertRow('account', store.tableRows('account'), { accountid: `n${index}`, name: `n${index}` });
        await new Promise(setImmediate);
      },
      index % 2 ? { incremental: true } : { isolated: true },
    ),
  );
  const writes = Array.from({ length: 20 }, (_, index) =>
    index % 2 ? bus.send('orders', index) : queue('POST', '/jobs/messages', message(index)),
  );
  await Promise.all([...work, ...writes]);
  assert.equal(store.state.tables.account.length, 22);
  assert.equal(bus.peek('orders', { maxMessages: 50 }).length, 10);
  assert.equal(Object.values(store.state.simulator.azureQueues)[0].length, 10);
  assert.equal(code(await queue('GET', '/none/messages')), 'QueueNotFound');
  assert.deepEqual([store.transactionsQueued, store.isolatedCount], [0, 0]);
});
