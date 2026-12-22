// Work-queue messages (lib/dataverse-addon-workqueues.mjs) over HTTP: enqueue, dequeue (priority, FIFO, delay and expiry, FetchXML),
// clear, SLA computation and processing history.
// @test-kind contract: Paqvilo's designed work-queue behaviour; the simulated answers and error texts are guesses listed in the module.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { ownerColumns } from '../lib/dataverse-security.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { tokenFor as applicationToken } from './support/dataverse-fixtures.mjs';

const APP_ID = '55555555-5555-5555-5555-555555555555';
const SECRET_VAR = 'PAQVILO_WORKQUEUE_SECRET';
const VERSION = 'v9.2';
const T0 = '2026-10-20T10:00:00.000Z';
const T1 = '2026-10-20T10:01:00.000Z';
const T2 = '2026-10-20T10:02:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const PAST = '2000-01-01T00:00:00.000Z';
const MINUTE = 60000;

const queueId = (n) => `e1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// A record parameter of the untyped base type names its table (recorded natively on 2026-12-17).
const ITEM_TYPE = { '@odata.type': 'Microsoft.Dynamics.CRM.workqueueitem' };
const itemId = (n) => `f1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const Q = {
  main: queueId(1),
  paused: queueId(2),
  order: queueId(3),
  delay: queueId(4),
  fetch: queueId(5),
  clear: queueId(6),
  other: queueId(7),
  sla: queueId(8),
  nosla: queueId(9),
  waiting: queueId(10),
};
const I = {
  x: itemId(1),
  y: itemId(2),
  z: itemId(3),
  delayed: itemId(4),
  expired: itemId(5),
  ok: itemId(6),
  f1: itemId(7),
  f2: itemId(8),
  c1: itemId(9),
  c2: itemId(10),
  o1: itemId(11),
  inSla: itemId(12),
  atRisk: itemId(13),
  out: itemId(14),
  done: itemId(15),
  noSla: itemId(16),
  waitDelayed: itemId(17),
  waitExpired: itemId(18),
};

const queue = (id, extra) => ({
  workqueueid: id,
  name: `Invented queue ${id.slice(-2)}`,
  statecode: 0,
  statuscode: 1,
  inputschematype: 0,
  ...extra,
});
const item = (id, queueOf, extra) => ({
  workqueueitemid: id,
  workqueueid: queueOf,
  statecode: 0,
  statuscode: 0,
  priority: 1,
  createdon: T0,
  ...extra,
});

const SEED_QUEUES = [
  queue(Q.main, { defaultitemtimetoliveinminutes: 60, slathresholdinpercentage: 50, inputschematype: 1 }),
  queue(Q.paused, { statuscode: 3 }),
  queue(Q.order),
  queue(Q.delay),
  queue(Q.fetch),
  queue(Q.clear),
  queue(Q.other),
  queue(Q.sla, { defaultitemtimetoliveinminutes: 60 }),
  queue(Q.nosla),
  queue(Q.waiting),
];
const SEED_ITEMS = [
  item(I.x, Q.order, { priority: 2, createdon: T0, name: 'x' }),
  item(I.y, Q.order, { priority: 1, createdon: T1, name: 'y' }),
  item(I.z, Q.order, { priority: 1, createdon: T2, name: 'z' }),
  item(I.delayed, Q.delay, { delayuntil: FUTURE }),
  item(I.expired, Q.delay, { expirydate: PAST }),
  item(I.ok, Q.delay, { priority: 5 }),
  item(I.f1, Q.fetch, {}),
  item(I.f2, Q.fetch, { statecode: 1, statuscode: 1 }),
  item(I.c1, Q.clear, {}),
  item(I.c2, Q.clear, {}),
  item(I.o1, Q.other, {}),
  item(I.inSla, Q.sla, { expirydate: FUTURE, slathresholddate: FUTURE, slastatus: 0 }),
  item(I.atRisk, Q.sla, { expirydate: FUTURE, slathresholddate: PAST, slastatus: 0 }),
  item(I.out, Q.sla, { expirydate: PAST, slathresholddate: PAST, slastatus: 0 }),
  item(I.done, Q.sla, { statecode: 2, statuscode: 2, expirydate: PAST, slastatus: 1 }),
  item(I.noSla, Q.nosla, { slastatus: 1 }),
  item(I.waitDelayed, Q.waiting, { delayuntil: FUTURE }),
  item(I.waitExpired, Q.waiting, { expirydate: PAST }),
];

describe('dataverse work-queue messages over HTTP', () => {
  const clock = fixedClock(Date.parse('2026-10-20T10:03:04.567Z'));
  let api;
  let store;
  let token;

  before(async () => {
    process.env[SECRET_VAR] = 'workqueue-secret';
    store = await new DataStore({ state: emptyState(), clock }).init();
    const settings = dataverseSettings({
      enabled: true,
      applications: [
        {
          appId: APP_ID,
          displayName: 'Workqueue app',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
      ],
    });
    api = await startDataverseApi({ store, settings, clock: clock.now, log: () => {}, extensions: EXTENSIONS });
    token = await applicationToken(api, APP_ID, SECRET_VAR);
    await store.transact(() => {
      store.state.tables.workqueue ??= [];
      store.state.tables.workqueue.push(...SEED_QUEUES);
      store.state.tables.workqueueitem ??= [];
      store.state.tables.workqueueitem.push(...SEED_ITEMS);
    });
  });

  after(async () => {
    delete process.env[SECRET_VAR];
    await api?.close();
  });

  // A bound call on a queue (or item) row: POST <entitySet>(<id>)/Microsoft.Dynamics.CRM.<name>.
  async function call(set, id, name, body = {}) {
    const result = await fetch(`${api.origin}/api/data/${VERSION}/${set}(${id})/Microsoft.Dynamics.CRM.${name}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await result.text();
    return { status: result.status, body: text ? JSON.parse(text) : null };
  }
  const queueCall = (id, name, body) => call('workqueues', id, name, body);
  const itemCall = (id, name, body) => call('workqueueitems', id, name, body);
  const rowOf = (logical, pk, id) => store.state.tables[logical].find((row) => row[pk] === id);
  const itemsIn = (queueOf) => store.state.tables.workqueueitem.filter((row) => row.workqueueid === queueOf);

  it('every work-queue message is declared in $metadata', async () => {
    const metadata = await (
      await fetch(`${api.origin}/api/data/${VERSION}/$metadata`, { headers: { authorization: `Bearer ${token}` } })
    ).text();
    for (const name of [
      'EnqueueWorkQueueItem',
      'Dequeue',
      'ClearWorkQueue',
      'ComputeSlaWorkQueueItem',
      'AddWorkQueueItemProcessingHistoryEntry',
    ]) {
      assert.match(metadata, new RegExp(`Name="${name}"`), name);
    }
    assert.match(metadata, /Name="EnqueueWorkQueueItemResponse"/);
  });

  it('enqueue creates a queued item with TTL expiry and an SLA threshold', async (t) => {
    const wallBefore = Date.now();
    let wallNow = wallBefore;
    const wall = t.mock.method(Date, 'now', () => wallNow);
    let before, after, result;
    try {
      before = clock.now();
      result = await queueCall(Q.main, 'EnqueueWorkQueueItem', {
        workQueueItem: { ...ITEM_TYPE, name: 'job 1', input: '{"a":1}', priority: 2 },
      });
      // The HTTP response is the protocol gate: enqueue has finished before wall time moves backwards.
      wallNow -= MINUTE;
      after = clock.now();
    } finally {
      wall.mock.restore();
    }
    assert.equal(wallNow, wallBefore - MINUTE, 'the controlled wall-clock rollback occurred');
    assert.equal(result.status, 200);
    assert.match(result.body.workQueueItemId, /^[0-9a-f-]{36}$/);
    assert.equal(result.body.workQueueItemRecord, undefined);
    const row = rowOf('workqueueitem', 'workqueueitemid', result.body.workQueueItemId);
    assert.equal(row.workqueueid, Q.main);
    assert.equal(row.statecode, 0);
    assert.equal(row.statuscode, 0);
    assert.equal(row.priority, 2);
    assert.equal(row.requeuecount, 0);
    assert.equal(row.retrycount, 0);
    assert.equal(row.slastatus, 1);
    const created = Date.parse(row.createdon);
    t.diagnostic(
      JSON.stringify({
        kind: 'workqueue-fixture-clock',
        before,
        after,
        created,
        expiry: Date.parse(row.expirydate),
        slaThreshold: Date.parse(row.slathresholddate),
        createdFinite: Number.isFinite(created),
        wallBefore,
        wallAfter: wallNow,
      }),
    );
    assert.ok(created >= before && created <= after);
    assert.equal(row.createdon, new Date(before).toISOString());
    assert.equal(Date.parse(row.expirydate), before + 60 * MINUTE);
    assert.equal(Date.parse(row.slathresholddate), before + 30 * MINUTE);
    // TTL 60 minutes; the threshold is 50 percent of the TTL after creation.
    assert.ok(Date.parse(row.expirydate) >= before + 60 * MINUTE && Date.parse(row.expirydate) <= after + 60 * MINUTE);
    assert.ok(
      Date.parse(row.slathresholddate) >= before + 30 * MINUTE &&
        Date.parse(row.slathresholddate) <= after + 30 * MINUTE,
    );
  });

  it('the default API and store clock follow controlled wall-clock corrections', async (t) => {
    let wallNow = Date.parse('2026-10-20T12:00:00.789Z');
    const wall = t.mock.method(Date, 'now', () => wallNow);
    let defaultApi;
    try {
      const defaultStore = await new DataStore({ state: emptyState() }).init();
      defaultApi = await startDataverseApi({
        store: defaultStore,
        settings: dataverseSettings({ enabled: true }),
        log: () => {},
        extensions: EXTENSIONS,
      });
      const current = () => {
        assert.equal(defaultApi.organization.clock(), wallNow);
        assert.equal(defaultStore.clock.now(), wallNow);
      };
      current();
      wallNow -= MINUTE;
      current();
      wallNow += 2 * MINUTE;
      current();
    } finally {
      try {
        await defaultApi?.close();
      } finally {
        wall.mock.restore();
      }
    }
  });

  it('returnCreated returns the record', async () => {
    const result = await queueCall(Q.main, 'EnqueueWorkQueueItem', {
      workQueueItem: { ...ITEM_TYPE, name: 'job 2' },
      returnCreated: true,
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.workQueueItemRecord.workqueueitemid, result.body.workQueueItemId);
    assert.equal(result.body.workQueueItemRecord.name, 'job 2');
    assert.match(result.body['@odata.context'], /#Microsoft\.Dynamics\.CRM\.EnqueueWorkQueueItemResponse$/);
  });

  it('enqueue on a paused queue fails', async () => {
    const result = await queueCall(Q.paused, 'EnqueueWorkQueueItem', {
      workQueueItem: { ...ITEM_TYPE, name: 'job 3' },
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, '0x80040203');
    assert.equal(result.body.error.message, 'Work queue paused or stopped');
  });

  it('enqueue rejects input that is not JSON on a Json queue, and a duplicate uniqueidbyqueue', async () => {
    const badJson = await queueCall(Q.main, 'EnqueueWorkQueueItem', {
      workQueueItem: { ...ITEM_TYPE, input: '{not json' },
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.error.code, '0x80040203');
    const first = await queueCall(Q.main, 'EnqueueWorkQueueItem', {
      workQueueItem: { ...ITEM_TYPE, uniqueidbyqueue: 'dup-1' },
    });
    assert.equal(first.status, 200);
    const second = await queueCall(Q.main, 'EnqueueWorkQueueItem', {
      workQueueItem: { ...ITEM_TYPE, uniqueidbyqueue: 'dup-1' },
    });
    assert.equal(second.status, 400);
    assert.equal(second.body.error.code, '0x80040237');
  });

  it('dequeue picks priority then FIFO, marks the item Processing, then answers 204 when empty', async () => {
    const order = [];
    for (let i = 0; i < 3; i += 1) {
      const result = await queueCall(Q.order, 'Dequeue', { request: '{}' });
      assert.equal(result.status, 200);
      order.push(result.body.workqueueitemid);
    }
    assert.deepEqual(order, [I.y, I.z, I.x]);
    const taken = rowOf('workqueueitem', 'workqueueitemid', I.y);
    assert.equal(taken.statecode, 1);
    assert.equal(taken.statuscode, 1);
    assert.equal(typeof taken.processingstarttime, 'string');
    assert.equal(taken.processinguser.logical_name, 'systemuser');
    assert.equal((await queueCall(Q.order, 'Dequeue', { request: '{}' })).status, 204);
  });

  // A wall clock stepped back between two enqueues (lab night medium-20261119 saw ~1 s steps on WSL) never stamps the
  // later item older, so Dequeue still serves the earlier enqueued one first.
  it('dequeue stays FIFO across a wall clock stepped back between two enqueues', async () => {
    const stepped = queueId(11);
    await store.transact(() => {
      store.state.tables.workqueue.push(queue(stepped));
      // A finished item dated after the clock (an imported state) does not pin the stamps of new items.
      store.state.tables.workqueueitem.push(
        item(itemId(90), stepped, { statecode: 2, statuscode: 2, createdon: FUTURE }),
      );
    });
    const enqueue = async (name) =>
      (await queueCall(stepped, 'EnqueueWorkQueueItem', { workQueueItem: { ...ITEM_TYPE, name } })).body
        .workQueueItemId;
    const earlier = await enqueue('earlier');
    assert.equal(rowOf('workqueueitem', 'workqueueitemid', earlier).createdon, new Date(clock.now()).toISOString());
    clock.advance(-1000);
    try {
      const later = await enqueue('later');
      const served = [];
      for (let i = 0; i < 2; i += 1)
        served.push((await queueCall(stepped, 'Dequeue', { request: '{}' })).body.workqueueitemid);
      assert.deepEqual(served, [earlier, later]);
    } finally {
      clock.advance(1000);
    }
  });

  it('dequeue skips delayed and expired items', async () => {
    const result = await queueCall(Q.delay, 'Dequeue', {});
    assert.equal(result.status, 200);
    assert.equal(result.body.workqueueitemid, I.ok);
    assert.equal((await queueCall(Q.delay, 'Dequeue', {})).status, 204);
    assert.equal(rowOf('workqueueitem', 'workqueueitemid', I.delayed).statecode, 0);
    assert.equal(rowOf('workqueueitem', 'workqueueitemid', I.expired).statecode, 0);
  });

  it('dequeue honours a FetchXML query, returns only Queued items and requires workqueueid', async () => {
    const query = (entity, attribute = 'workqueueid') =>
      `<fetch><entity name="${entity}"><attribute name="workqueueitemid"/><filter><condition attribute="${attribute}" operator="eq" value="${Q.fetch}"/></filter></entity></fetch>`;
    const request = (xml) => ({ request: JSON.stringify({ query: xml }) });
    const first = await queueCall(Q.fetch, 'Dequeue', request(query('workqueueitem')));
    assert.equal(first.status, 200);
    assert.equal(first.body.workqueueitemid, I.f1, 'I.f2 is Processing and must be skipped');
    assert.equal((await queueCall(Q.fetch, 'Dequeue', request(query('workqueueitem')))).status, 204);
    const otherEntity = await queueCall(Q.fetch, 'Dequeue', request(query('workqueue')));
    assert.equal(otherEntity.status, 400);
    assert.equal(otherEntity.body.error.code, '0x80040203');
    const noQueueCondition = await queueCall(Q.fetch, 'Dequeue', request(query('workqueueitem', 'name')));
    assert.equal(noQueueCondition.status, 400);
    assert.equal(noQueueCondition.body.error.message, 'Invalid FetchXML');
  });

  it('a dequeue query may join as many tables as the platform settings allow', async () => {
    const joins = Array.from(
      { length: 16 },
      (_, n) => `<link-entity name="workqueue" from="workqueueid" to="workqueueid" alias="l${n}"/>`,
    ).join('');
    const query = `<fetch><entity name="workqueueitem"><attribute name="workqueueitemid"/><filter><condition attribute="workqueueid" operator="eq" value="${Q.fetch}"/></filter>${joins}</entity></fetch>`;
    const dequeue = async () => (await queueCall(Q.fetch, 'Dequeue', { request: JSON.stringify({ query }) })).status;
    assert.equal(await dequeue(), 400);
    const { simulator } = store.state;
    store.state.simulator = { ...simulator, platformDefaults: { QueryLinkEntityLimit: 20 } };
    try {
      assert.equal(await dequeue(), 204, 'no item of the queue is left');
    } finally {
      store.state.simulator = simulator;
    }
  });

  it("clear removes only that queue's items and answers isDeletionGoingAsync false", async () => {
    const result = await queueCall(Q.clear, 'ClearWorkQueue', {});
    assert.equal(result.status, 200);
    assert.equal(result.body.isDeletionGoingAsync, false);
    assert.equal(itemsIn(Q.clear).length, 0);
    assert.equal(itemsIn(Q.other).length, 1);
  });

  it('compute SLA sets In, AtRisk and Out, leaves Processed items alone, and NotSet without a TTL', async () => {
    assert.equal((await queueCall(Q.sla, 'ComputeSlaWorkQueueItem', {})).status, 204);
    const status = (id) => rowOf('workqueueitem', 'workqueueitemid', id).slastatus;
    assert.equal(status(I.inSla), 1);
    assert.equal(status(I.atRisk), 2);
    assert.equal(status(I.out), 3);
    assert.equal(status(I.done), 1, 'a Processed item keeps its status');
    assert.equal((await queueCall(Q.nosla, 'ComputeSlaWorkQueueItem', {})).status, 204);
    assert.equal(status(I.noSla), 0, 'no TTL: NotSet');
  });

  it('processing history appends each entry to executioncontext', async () => {
    const entry = { '@odata.type': '#Microsoft.Dynamics.CRM.expando', name: 'attempt', processingresult: 'ok' };
    assert.equal((await itemCall(I.x, 'AddWorkQueueItemProcessingHistoryEntry', { item: entry })).status, 204);
    assert.equal(
      (await itemCall(I.x, 'AddWorkQueueItemProcessingHistoryEntry', { item: { ...entry, name: 'retry' } })).status,
      204,
    );
    const history = JSON.parse(rowOf('workqueueitem', 'workqueueitemid', I.x).executioncontext);
    assert.equal(history.length, 2);
    assert.equal(history[0].name, 'attempt');
    assert.equal(history[1].name, 'retry');
    assert.equal(typeof history[1].createdon, 'string');
  });

  it('parallel consumers never claim the same item and parallel unique ids create only one row', async () => {
    const created = await queueCall(Q.other, 'EnqueueWorkQueueItem', {
      workQueueItem: { ...ITEM_TYPE, uniqueidbyqueue: 'parallel-claim' },
    });
    assert.equal(created.status, 200);
    const claims = await Promise.all(Array.from({ length: 4 }, () => queueCall(Q.other, 'Dequeue', {})));
    const ids = claims.filter((result) => result.status === 200).map((result) => result.body.workqueueitemid);
    assert.equal(ids.length, 2, 'the seeded and newly enqueued item are claimed once each');
    assert.equal(new Set(ids).size, 2);
    const duplicates = await Promise.all(
      Array.from({ length: 3 }, () =>
        queueCall(Q.main, 'EnqueueWorkQueueItem', {
          workQueueItem: { ...ITEM_TYPE, uniqueidbyqueue: 'parallel-unique' },
        }),
      ),
    );
    assert.deepEqual(duplicates.map((result) => result.status).sort(), [200, 400, 400]);
    assert.equal(itemsIn(Q.main).filter((row) => row.uniqueidbyqueue === 'parallel-unique').length, 1);
  });

  it('an item created as a row is dequeued, computed and cleared like an enqueued one', async () => {
    const mixed = queueId(12);
    const send = async (method, path, body) => {
      const result = await fetch(`${api.origin}/api/data/${VERSION}/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          prefer: 'return=representation',
        },
        body: JSON.stringify(body),
      });
      assert.equal(result.status, 201, await result.clone().text());
      return result.json();
    };
    await send('POST', 'workqueues', { workqueueid: mixed, name: 'Row queue', defaultitemtimetoliveinminutes: 60 });
    const createRow = async (columns) =>
      (await send('POST', 'workqueueitems', { ...columns, 'workqueueid@odata.bind': `/workqueues(${mixed})` }))
        .workqueueitemid;
    const first = await createRow({ name: 'first', uniqueidbyqueue: 'row-1' });
    const second = await createRow({ name: 'second', expirydate: FUTURE });
    const third = await createRow({ name: 'third', expirydate: PAST });
    const duplicate = await queueCall(mixed, 'EnqueueWorkQueueItem', {
      workQueueItem: { ...ITEM_TYPE, uniqueidbyqueue: 'row-1' },
    });
    assert.equal(duplicate.body.error.code, '0x80040237');
    const plain = await queueCall(mixed, 'Dequeue', {});
    assert.equal(plain.status, 200);
    assert.equal(plain.body.workqueueitemid, first);
    const query = `<fetch><entity name="workqueueitem"><attribute name="workqueueitemid"/><filter><condition attribute="workqueueid" operator="eq" value="${mixed}"/></filter></entity></fetch>`;
    const queried = await queueCall(mixed, 'Dequeue', { request: JSON.stringify({ query }) });
    assert.equal(queried.status, 200);
    assert.equal(queried.body.workqueueitemid, second);
    assert.equal((await queueCall(mixed, 'Dequeue', {})).status, 204, 'the third item has expired');
    assert.equal((await queueCall(mixed, 'ComputeSlaWorkQueueItem')).status, 204);
    assert.equal(rowOf('workqueueitem', 'workqueueitemid', third).slastatus, 3);
    assert.equal((await queueCall(mixed, 'ClearWorkQueue')).status, 200);
    for (const id of [first, second, third]) assert.equal(rowOf('workqueueitem', 'workqueueitemid', id), undefined);
  });

  it('FetchXML consumers skip delayed/expired rows and reject a scalar request', async () => {
    const request = JSON.stringify({
      query: `<fetch><entity name="workqueueitem"><attribute name="workqueueitemid"/><filter><condition attribute="workqueueid" operator="eq" value="${Q.waiting}"/></filter></entity></fetch>`,
    });
    assert.equal((await queueCall(Q.waiting, 'Dequeue', { request })).status, 204);
    assert.equal((await queueCall(Q.waiting, 'Dequeue', { request: 'null' })).status, 400);
    assert.equal((await queueCall(Q.main, 'EnqueueWorkQueueItem', { workQueueItem: 'invalid' })).status, 400);
  });
});

// @test-kind security: each work-queue item is checked against the caller's row privileges, and an enqueued item takes the caller as its owner.
describe('work-queue messages check the row privileges of each item', () => {
  const ADMIN_APP = '99999999-9999-4999-8999-999999999999';
  const BASIC_APP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ADMIN_SECRET = 'PAQVILO_WORKQUEUE_ADMIN_SECRET';
  const BASIC_SECRET = 'PAQVILO_WORKQUEUE_BASIC_SECRET';
  const MIXED = queueId(21);
  const ORDER = queueId(23);
  const STAMP = queueId(24);
  const ADMIN_QUEUE = queueId(25);
  const TYPED = queueId(26);
  let store;
  let secured;
  let adminToken;
  let basicToken;

  async function tokenFor(appId, secretVar) {
    const response = await fetch(`${secured.origin}/${secured.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: appId,
        client_secret: process.env[secretVar],
        scope: `${secured.origin}/.default`,
      }),
    });
    return (await response.json()).access_token;
  }

  // One request as a token holder; a 204 answer has no body.
  async function send(token, method, path, body) {
    const result = await fetch(`${secured.origin}/api/data/${VERSION}/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await result.text();
    return { status: result.status, body: text ? JSON.parse(text) : null };
  }
  const bound = (token, set, id, name, body = {}) =>
    send(token, 'POST', `${set}(${id})/Microsoft.Dynamics.CRM.${name}`, body);
  const enqueue = (token, queueOf, item) =>
    bound(token, 'workqueues', queueOf, 'EnqueueWorkQueueItem', { workQueueItem: { ...ITEM_TYPE, ...item } });
  const itemRow = (id) => store.state.tables.workqueueitem.find((row) => row.workqueueitemid === id);
  const itemsIn = (queueOf) => store.state.tables.workqueueitem.filter((row) => row.workqueueid === queueOf);
  const ownerOf = (row) => row.ownerid?.id ?? row.ownerid ?? null;

  before(async () => {
    process.env[ADMIN_SECRET] = 'workqueue-admin-secret';
    process.env[BASIC_SECRET] = 'workqueue-basic-secret';
    store = await new DataStore({ state: emptyState() }).init();
    const settings = dataverseSettings({
      enabled: true,
      applications: [
        {
          appId: ADMIN_APP,
          displayName: 'Queue admin',
          secretEnvironmentVariable: ADMIN_SECRET,
          roles: ['System Administrator'],
        },
        {
          appId: BASIC_APP,
          displayName: 'Queue basic',
          secretEnvironmentVariable: BASIC_SECRET,
          roles: ['Basic User'],
        },
      ],
    });
    secured = await startDataverseApi({ store, settings, log: () => {}, extensions: EXTENSIONS });
    adminToken = await tokenFor(ADMIN_APP, ADMIN_SECRET);
    basicToken = await tokenFor(BASIC_APP, BASIC_SECRET);
    // The Basic User owns the three queues, so it may read them (the queue read check of each message).
    const basicUser = store.state.tables.systemuser.find((row) => row.applicationid === BASIC_APP);
    const owner = ownerColumns(store, { id: basicUser.systemuserid, logical_name: 'systemuser' });
    await store.transact(() => {
      store.state.tables.workqueue ??= [];
      store.state.tables.workqueue.push(
        queue(MIXED, owner),
        queue(ORDER, owner),
        queue(STAMP, owner),
        queue(TYPED, owner),
      );
    });
  });

  after(async () => {
    delete process.env[ADMIN_SECRET];
    delete process.env[BASIC_SECRET];
    await secured?.close();
  });

  // @test-kind security: clear cannot remove queue items the caller may not delete
  it('clear refuses with 403 when an item is not deletable by the caller, and removes nothing', async () => {
    const adminItem = (await enqueue(adminToken, MIXED, { name: 'admin job' })).body.workQueueItemId;
    const basicItem = (await enqueue(basicToken, MIXED, { name: 'basic job' })).body.workQueueItemId;
    const refused = await bound(basicToken, 'workqueues', MIXED, 'ClearWorkQueue');
    assert.equal(refused.status, 403);
    assert.deepEqual(
      itemsIn(MIXED)
        .map((row) => row.workqueueitemid)
        .sort(),
      [adminItem, basicItem].sort(),
    );
    assert.equal((await bound(adminToken, 'workqueues', MIXED, 'ClearWorkQueue')).status, 200);
    assert.equal(itemsIn(MIXED).length, 0);
  });

  it('dequeue claims only an item the caller may write', async () => {
    const adminItem = (await enqueue(adminToken, ORDER, { name: 'admin first', priority: 1 })).body.workQueueItemId;
    const basicItem = (await enqueue(basicToken, ORDER, { name: 'basic second', priority: 2 })).body.workQueueItemId;
    const claim = await bound(basicToken, 'workqueues', ORDER, 'Dequeue', {});
    assert.equal(claim.status, 200);
    assert.equal(claim.body.workqueueitemid, basicItem);
    assert.equal(itemRow(basicItem).statecode, 1);
    assert.equal(itemRow(adminItem).statecode, 0);
  });

  // @test-kind security: a queue message checks the caller's read on the queue row first, so a Basic User gets 403 and no row changes.
  it('every queue message answers 403 for a Basic User on an admin-owned queue, and changes no row', async () => {
    const created = await send(adminToken, 'POST', 'workqueues', {
      workqueueid: ADMIN_QUEUE,
      name: 'Invented admin queue',
    });
    assert.equal(created.status, 204, JSON.stringify(created.body));
    const adminItem = (await enqueue(adminToken, ADMIN_QUEUE, { name: 'admin only' })).body.workQueueItemId;
    const unchanged = JSON.stringify([store.state.tables.workqueue, store.state.tables.workqueueitem]);
    const enqueued = await enqueue(basicToken, ADMIN_QUEUE, { name: 'basic intruder' });
    const dequeued = await bound(basicToken, 'workqueues', ADMIN_QUEUE, 'Dequeue', {});
    const cleared = await bound(basicToken, 'workqueues', ADMIN_QUEUE, 'ClearWorkQueue');
    assert.deepEqual([enqueued.status, dequeued.status, cleared.status], [403, 403, 403]);
    const computed = await bound(basicToken, 'workqueues', ADMIN_QUEUE, 'ComputeSlaWorkQueueItem');
    const noted = await bound(basicToken, 'workqueueitems', adminItem, 'AddWorkQueueItemProcessingHistoryEntry', {
      item: { '@odata.type': '#Microsoft.Dynamics.CRM.expando', name: 'intruder' },
    });
    assert.deepEqual([computed.status, noted.status], [403, 403]);
    assert.equal(itemRow(adminItem).statecode, 0);
    assert.equal(JSON.stringify([store.state.tables.workqueue, store.state.tables.workqueueitem]), unchanged);
  });

  // @test-kind security: the SLA computation and the history entry write only items the caller may write
  it('compute SLA refuses a queue with an item the caller may not write and changes none; own items are written', async () => {
    const shared = queueId(27);
    const basicUser = store.state.tables.systemuser.find((row) => row.applicationid === BASIC_APP);
    await store.transact(() => {
      store.state.tables.workqueue.push(
        queue(shared, {
          defaultitemtimetoliveinminutes: 60,
          ...ownerColumns(store, { id: basicUser.systemuserid, logical_name: 'systemuser' }),
        }),
      );
    });
    const own = (await enqueue(basicToken, shared, { name: 'own', expirydate: PAST })).body.workQueueItemId;
    assert.equal((await bound(basicToken, 'workqueues', shared, 'ComputeSlaWorkQueueItem')).status, 204);
    assert.equal(itemRow(own).slastatus, 3);
    const entry = { item: { '@odata.type': '#Microsoft.Dynamics.CRM.expando', name: 'attempt' } };
    const noted = await bound(basicToken, 'workqueueitems', own, 'AddWorkQueueItemProcessingHistoryEntry', entry);
    assert.equal(noted.status, 204);
    const later = (await enqueue(basicToken, shared, { name: 'own later', expirydate: PAST })).body.workQueueItemId;
    const foreign = (await enqueue(adminToken, shared, { name: 'admin job', expirydate: PAST })).body.workQueueItemId;
    assert.equal((await bound(basicToken, 'workqueues', shared, 'ComputeSlaWorkQueueItem')).status, 403);
    assert.deepEqual([itemRow(later).slastatus, itemRow(foreign).slastatus], [1, 1]);
    assert.equal((await bound(adminToken, 'workqueues', shared, 'ComputeSlaWorkQueueItem')).status, 204);
    assert.deepEqual([itemRow(later).slastatus, itemRow(foreign).slastatus], [3, 3]);
    // The row is read again inside the write: an item that a write queued before it removed answers 404.
    const { transact } = store;
    store.transact = (fn, options) => {
      store.transact = transact;
      return transact.call(
        store,
        () => {
          const rows = store.state.tables.workqueueitem;
          rows.splice(rows.indexOf(itemRow(foreign)), 1);
          return fn();
        },
        options,
      );
    };
    const gone = await bound(adminToken, 'workqueueitems', foreign, 'AddWorkQueueItemProcessingHistoryEntry', entry);
    assert.equal(gone.status, 404);
  });

  it('enqueue refuses a property the table does not have, and stamps the caller as the owner', async () => {
    const unknown = await enqueue(basicToken, STAMP, { name: 'bad job', notAColumn: 1 });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error.code, '0x80048d19');
    assert.equal(itemsIn(STAMP).length, 0);
    const adminId = (await enqueue(adminToken, STAMP, { name: 'admin job' })).body.workQueueItemId;
    const basicId = (await enqueue(basicToken, STAMP, { name: 'basic job' })).body.workQueueItemId;
    const adminRow = itemRow(adminId);
    assert.ok(ownerOf(adminRow), 'the administrator owns the item it enqueued');
    assert.ok(ownerOf(itemRow(basicId)), 'the caller owns the item it enqueued');
    assert.notEqual(ownerOf(itemRow(basicId)), ownerOf(adminRow));
    const spoofed = (await enqueue(basicToken, STAMP, { name: 'spoofed job', ownerid: adminRow.ownerid })).body
      .workQueueItemId;
    assert.equal(ownerOf(itemRow(spoofed)), ownerOf(itemRow(basicId)));
  });

  it('enqueue accepts a work item that carries @odata.type and stores no annotation key', async () => {
    const created = await enqueue(basicToken, TYPED, {
      '@odata.type': 'Microsoft.Dynamics.CRM.workqueueitem',
      name: 'typed job',
      priority: 3,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const row = itemRow(created.body.workQueueItemId);
    assert.equal(row.name, 'typed job');
    assert.equal(row.priority, 3);
    assert.deepEqual(
      Object.keys(row).filter((name) => name.includes('@')),
      [],
    );
  });

  it('enqueue refuses a bind on the queue or the owner with a 400 that names the annotation, and creates no item', async () => {
    const count = itemsIn(TYPED).length;
    const queueBind = await enqueue(basicToken, TYPED, {
      'workqueueid@odata.bind': `/workqueues(${TYPED})`,
      name: 'bound job',
    });
    const ownerBind = await enqueue(basicToken, TYPED, {
      'ownerid@odata.bind': '/systemusers(a1000000-0000-4000-8000-000000000001)',
      name: 'owned job',
    });
    assert.equal(queueBind.status, 400);
    assert.match(queueBind.body.error.message, /workqueueid@odata\.bind/);
    assert.doesNotMatch(queueBind.body.error.message, /is not a column/);
    assert.equal(ownerBind.status, 400);
    assert.match(ownerBind.body.error.message, /ownerid@odata\.bind/);
    assert.doesNotMatch(ownerBind.body.error.message, /is not a column/);
    assert.equal(itemsIn(TYPED).length, count);
  });
});
