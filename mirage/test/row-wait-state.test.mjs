// @test-kind contract: a request that waits for a row of another one neither loses nor undoes what others commit meanwhile, decides on the rows as they are after the wait, and ends with its host.
import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChangeLog } from '../lib/dataverse-changes.mjs';
import { DataError } from '../lib/data-error.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { parseDataverseRoute, parsePrefer } from '../lib/dataverse-odata.mjs';
import { createRecordHandlers } from '../lib/dataverse-records.mjs';
import { createPrincipals, ensureSecurityModel } from '../lib/dataverse-security.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { HELD_TASK, heldRow, portalWithHeldTask, waiters } from './support/held-row.mjs';

const id = (n) => '00300000-0000-4000-8000-' + String(n).padStart(12, '0');
const admin = { admin: true };
const TABLES = ['x_task', 'x_other'];

function invented() {
  const state = emptyState();
  for (const table of TABLES) {
    const fields = { x_name: {}, x_note: {} };
    state.mappings[table] = { entitySet: table + 's', idColumn: table + 'id', fields };
    state.tables[table] = [1, 2, 3].map((n) => ({
      [table + 'id']: id(n),
      x_name: `${table} ${n}`,
      x_note: null,
      versionnumber: 1,
    }));
  }
  return state;
}
const update = (store, table, n, values) => store.updateRecordAsync(table, id(n), values, admin);
const remove = (store, table, n) => store.removeRecordAsync(table, id(n), admin);
const create = (store, table, n, values) => store.createRecordAsync(table, { [table + 'id']: id(n), ...values }, admin);
const rowsOf = (store) =>
  Object.fromEntries(
    TABLES.map((table) => [
      table,
      store.tableRows(table).map((row) => [Number(row[table + 'id'].slice(-2)), row.x_name, row.x_note ?? null]),
    ]),
  );

/** A transaction that names task 1 "Held" and whose step then waits until `release` is called. */
const heldTask = (store, after) => heldRow(store, () => update(store, 'x_task', 1, { x_name: 'Held' }), after);

async function savedStore(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-row-wait-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'state.json');
  const store = await new DataStore({ state: invented(), file, persistence: { journalThresholdBytes: 0 } }).init();
  owned.add(() => store.close());
  /** The rows in memory, once a new store has read the same ones from the file. */
  const settledRows = async () => {
    const rows = rowsOf(store);
    await store.close();
    const reopened = await new DataStore({ file }).init();
    owned.add(() => reopened.close());
    assert.deepEqual(rowsOf(reopened), rows, 'the state file holds what is in memory');
    return rows;
  };
  return { store, settledRows };
}

// What a request does before it writes the held row.
const BEFORE = {
  'reads another table': (store) => store.state.tables.x_other.length,
  'writes a row of another table': (store) => update(store, 'x_other', 2, { x_note: 'request' }),
  'writes another row of the same table': (store) => update(store, 'x_task', 2, { x_note: 'request' }),
};
// What a transaction does that was queued before the holder ended.
const QUEUED = {
  'a journaled update': [
    { incremental: true },
    async (store) => {
      await update(store, 'x_other', 2, { x_name: 'Queued' });
      await update(store, 'x_task', 3, { x_name: 'Queued' });
    },
  ],
  'a delete and a create': [
    { incremental: true },
    async (store) => {
      await remove(store, 'x_other', 3);
      await create(store, 'x_other', 9, { x_name: 'Queued' });
      await remove(store, 'x_task', 3);
    },
  ],
  'a rule that changes rows where they are': [
    {},
    (store) => {
      for (const table of TABLES) store.state.tables[table][2].x_name = 'Queued';
    },
  ],
  'a tracked job': [{ tracked: true }, (store) => update(store, 'x_other', 3, { x_name: 'Queued' })],
};

for (const holder of ['commits', 'fails'])
  for (const [first, before] of Object.entries(BEFORE))
    for (const [name, [options, write]] of Object.entries(QUEUED))
      test(`the holder ${holder}, a request that ${first} waits, and ${name} was queued: all are kept`, async (t) => {
        // The same work one after the other says what has to be there.
        const serial = new DataStore({ state: invented() });
        if (holder === 'commits') await update(serial, 'x_task', 1, { x_name: 'Held' });
        await before(serial);
        await update(serial, 'x_task', 1, { x_note: 'request' });
        await write(serial);

        const { store, settledRows } = await savedStore(t);
        const { run, release } = await heldTask(store, () => {
          if (holder === 'fails') throw new Error('Refused');
        });
        const queued = store.transact(() => write(store), options);
        const waits = waiters(t, store);
        const request = store.tryPluginCallback(async () => {
          await before(store);
          await update(store, 'x_task', 1, { x_note: 'request' });
        });
        await waits;
        release();
        const outcomes = await Promise.allSettled([run, request, queued]);
        assert.deepEqual(
          outcomes.map(({ status }) => status),
          [holder === 'fails' ? 'rejected' : 'fulfilled', 'fulfilled', 'fulfilled'],
        );
        assert.deepEqual(await settledRows(), rowsOf(serial));
        assert.deepEqual([store.isolatedCount, store.transactionsQueued], [0, 0]);
      });

test('two waiting requests, a commit beside the step and a queued write are all kept', async (t) => {
  const { store, settledRows } = await savedStore(t);
  const { run, release } = await heldTask(store);
  await store.tryPluginCallback(() => update(store, 'x_other', 1, { x_note: 'service' }));
  const queued = store.transact(() => update(store, 'x_other', 3, { x_name: 'Queued' }), { incremental: true });
  const waits = waiters(t, store, 2);
  const requests = [1, 2].map((n) =>
    store.tryPluginCallback(async () => {
      await update(store, 'x_other', n, { x_name: `request ${n}` });
      const note = store.tableRows('x_task')[0].x_note ?? '';
      await update(store, 'x_task', 1, { x_note: `${note}${n}` });
    }),
  );
  await waits;
  release();
  await Promise.all([run, queued, ...requests]);
  assert.deepEqual(await settledRows(), {
    x_task: [
      [1, 'Held', '2'],
      [2, 'x_task 2', null],
      [3, 'x_task 3', null],
    ],
    x_other: [
      [1, 'request 1', 'service'],
      [2, 'request 2', null],
      [3, 'Queued', null],
    ],
  });
});

test('a request goes on with a waiting step of its own, and whoever waits for that one goes behind work that is queued', async (t) => {
  const { store, settledRows } = await savedStore(t);
  const { run, release } = await heldTask(store);
  const order = [];
  const queued = store.transact(
    async () => {
      order.push('queued');
      await update(store, 'x_other', 3, { x_name: 'Queued' });
    },
    { incremental: true },
  );
  const waits = waiters(t, store),
    waiting = Promise.withResolvers(),
    step = Promise.withResolvers();
  const first = store.tryPluginCallback(async () => {
    await update(store, 'x_other', 1, { x_name: 'first' });
    await update(store, 'x_task', 1, { x_note: 'first' });
    store.isolatePluginTransaction();
    waiting.resolve();
    await step.promise;
    order.push('first');
  });
  await waits;
  release();
  await waiting.promise;
  t.mock.restoreAll();
  const waitsAgain = waiters(t, store);
  const second = store.tryPluginCallback(async () => {
    assert.equal(store.state.tables.x_other.length, 3);
    await update(store, 'x_other', 2, { x_name: 'second' });
    await update(store, 'x_task', 1, { x_name: 'second' });
    order.push('second');
  });
  await waitsAgain;
  step.resolve();
  await Promise.all([run, first, second, queued]);
  assert.deepEqual(order, ['first', 'queued', 'second']);
  assert.deepEqual(await settledRows(), {
    x_task: [
      [1, 'second', 'first'],
      [2, 'x_task 2', null],
      [3, 'x_task 3', null],
    ],
    x_other: [
      [1, 'first', null],
      [2, 'second', null],
      [3, 'Queued', null],
    ],
  });
});

for (const reads of ['a read operation', 'a request that may only read'])
  test(`${reads} that writes a row after a wait keeps what the holder committed`, async (t) => {
    const { store, settledRows } = await savedStore(t);
    const held = async () => {
      await update(store, 'x_task', 1, { x_name: 'Held' });
      await update(store, 'x_other', 2, { x_name: 'Held' });
    };
    const { run, release } = await heldRow(store, held);
    const work = async () => {
      assert.equal(store.state.tables.x_task.length + store.state.tables.x_other.length, 6);
      const write = () => update(store, 'x_task', 1, { x_note: 'request' });
      await store.transact(write, { nested: true, incremental: true });
    };
    const waits = waiters(t, store);
    const request =
      reads === 'a read operation'
        ? store.runPluginCallback(() => store.readOperation(work))
        : store.tryPluginCallback(work, { read: true });
    await waits;
    release();
    await Promise.all([run, request]);
    const { x_task, x_other } = await settledRows();
    assert.deepEqual(x_task[0], [1, 'Held', 'request']);
    assert.deepEqual(x_other[1], [2, 'Held', null]);
  });

test('requests for one row that keep coming do not hold back work that was queued before them', async (t) => {
  const { store, settledRows } = await savedStore(t);
  const { run, release } = await heldRow(store, () => update(store, 'x_task', 1, { x_name: 'Held' }));
  let ended = 0,
    endedBefore = null;
  const queued = store.transact(
    async () => {
      endedBefore = ended;
      await update(store, 'x_other', 3, { x_name: 'Queued' });
    },
    { incremental: true },
  );
  const requests = [];
  const numbers = [];
  // Each one begins the next while its own step waits, so there is always one that waits for the row.
  const outside = AsyncResource.bind((fn) => fn());
  const request = (number) => {
    numbers.push(number);
    const started = store.tryPluginCallback(async () => {
      await update(store, 'x_other', 1 + (number % 2), { x_note: `request ${number}` });
      await update(store, 'x_task', 1, { x_note: `request ${number}` });
      store.isolatePluginTransaction();
      if (endedBefore === null && number < 50) {
        const waits = waiters(t, store);
        outside(() => request(number + 1));
        await waits;
      }
      ended++;
    });
    requests.push(started);
  };
  const waits = waiters(t, store);
  request(1);
  await waits;
  release();
  await Promise.all([run, queued]);
  for (let index = 0; index < requests.length; index++) await requests[index];
  assert.equal(endedBefore, 1, 'only the request that waited for the holder itself went first');
  const { x_task, x_other } = await settledRows();
  const last = numbers.at(-1);
  assert.deepEqual(x_task[0], [1, 'Held', `request ${last}`]);
  assert.deepEqual(x_other[2], [3, 'Queued', null]);
  assert.equal(x_other[last % 2][2], `request ${last}`);
});

test('a queued read that writes and a compaction begin after the request that waited', async (t) => {
  const { store, settledRows } = await savedStore(t);
  const { run, release } = await heldTask(store);
  const read = store.readOperation(async () => {
    store.ensureReadSnapshot();
    await update(store, 'x_other', 2, { x_name: 'Read' });
  });
  const compacted = store.compact();
  const waits = waiters(t, store);
  const request = store.tryPluginCallback(async () => {
    await update(store, 'x_other', 1, { x_name: 'request' });
    await update(store, 'x_task', 1, { x_note: 'request' });
  });
  await waits;
  release();
  await Promise.all([run, read, compacted, request]);
  assert.deepEqual((await settledRows()).x_other, [
    [1, 'request', null],
    [2, 'Read', null],
    [3, 'x_other 3', null],
  ]);
});

test('every part of a request with several transactions is kept beside a queued write', async (t) => {
  const { store, settledRows } = await savedStore(t);
  const { run, release } = await heldTask(store);
  const queued = store.transact(() => update(store, 'x_other', 3, { x_name: 'Queued' }), { incremental: true });
  const waits = waiters(t, store);
  // A $batch: one change set, then a single write.
  const batch = store.runPluginCallback(async () => {
    await store.transact(
      async () => {
        await update(store, 'x_other', 1, { x_note: 'part 1' });
        await update(store, 'x_task', 1, { x_note: 'part 2' });
      },
      { isolated: true, incremental: true },
    );
    await store.transact(() => update(store, 'x_other', 2, { x_note: 'part 3' }), { incremental: true });
  });
  await waits;
  release();
  await Promise.all([run, queued, batch]);
  const { x_task, x_other } = await settledRows();
  assert.deepEqual(x_task[0], [1, 'Held', 'part 2']);
  assert.deepEqual(x_other, [
    [1, 'x_other 1', 'part 1'],
    [2, 'x_other 2', 'part 3'],
    [3, 'Queued', null],
  ]);
});

test('closing the store ends the wait for a row at once, also a later one, and nothing keeps the process', () => {
  const script = `
    import { DataStore, emptyState } from ${JSON.stringify(new URL('../lib/data.mjs', import.meta.url).href)};
    const admin = { admin: true }, state = emptyState();
    state.mappings.x_task = { entitySet: 'x_tasks', idColumn: 'x_taskid', fields: { x_note: {} } };
    state.tables.x_task = [{ x_taskid: 'a', versionnumber: 1 }];
    const store = new DataStore({ state });
    const write = () => store.updateRecordAsync('x_task', 'a', { x_note: 'x' }, admin);
    const waiting = Promise.withResolvers();
    store.transact(async () => {
      await write();
      store.isolatePluginTransaction();
      waiting.resolve();
      await new Promise(() => {});
    }, { incremental: true });
    await waiting.promise;
    const answers = [1, 2].map((n) =>
      store.tryPluginCallback(() => write().catch(() => 'caught')).then(
        () => 'saved',
        (error) => [n, error.status, error.code],
      ),
    );
    // The first one waits then, and the second one starts to wait when that one has ended.
    await store.serviceTransact(() => {});
    store.close();
    console.log(JSON.stringify(await Promise.all(answers)));`;
  const started = performance.now();
  const { stdout, stderr, status } = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(stdout), [
    [1, 503, 'HostEnded'],
    [2, 503, 'HostEnded'],
  ]);
  assert.ok(performance.now() - started < 60_000, 'the wait of 120 seconds has left no timer');
});

test('a refusal of row waits ends with the call that takes it back', async () => {
  const store = new DataStore({ state: invented() });
  const { run, release } = await heldTask(store);
  const admit = store.refuseRowWaits(() => new Error('Invented refusal'));
  const write = () => store.tryPluginCallback(() => update(store, 'x_task', 1, { x_note: 'request' }));
  await assert.rejects(write(), /Invented refusal/);
  admit();
  const waited = write();
  release();
  await Promise.all([run, waited]);
  assert.deepEqual(rowsOf(store).x_task[0], [1, 'Held', 'request']);
});

/** The portal of portalWithHeldTask with a second PATCH that waits for the row. */
async function portalWaiting(t, options) {
  const held = await portalWithHeldTask(t, options);
  const waits = waiters(t, held.app.store);
  const second = held.patch({ x_note: 'written' });
  await waits;
  return { ...held, second };
}

test('closing the runtime answers a request that waits for a row while the step it waits for still runs', async (t) => {
  const { app, first, second, release } = await portalWaiting(t);
  const closed = app.close();
  const [status] = await second;
  assert.equal(status, 503);
  release();
  assert.equal((await first)[0], 204);
  await closed;
});

test('a reset answers a request that waits for a row, and the rows are the ones of the start', async (t) => {
  const { app, first, second, release } = await portalWaiting(t);
  const reset = fetch(app.url + '/_sim/api/reset', { method: 'POST', headers: { 'x-sim-csrf': app.csrf } });
  const [status] = await second;
  assert.equal(status, 409);
  release();
  assert.equal((await first)[0], 204);
  const answer = await reset;
  assert.equal(answer.status, 200, await answer.text());
  assert.equal(
    app.store.tableRows('x_task').some((row) => row.x_note === 'written' || row.x_name === 'Second'),
    false,
  );
});

// A portal does not create a row by its key.
test('a portal PATCH that waited for a row which was then deleted answers 404, as one without the row does', async (t) => {
  const { app, first, second, release } = await portalWaiting(t, {
    afterStep: (store) => store.removeRecordAsync('x_task', HELD_TASK, admin),
  });
  release();
  await first;
  const [status, text] = await second;
  assert.equal(status, 404, text);
  assert.deepEqual(app.store.tableRows('x_task'), []);
});

const ORIGIN = 'http://127.0.0.1:5555';
const ADMIN_OID = id(31);
const SETTINGS = {
  organizationId: id(30),
  tenantId: 'tenant-test',
  uniqueName: 'inventedorg',
  friendlyName: 'Invented Org',
  version: '9.2.25041.00000',
  users: [{ objectId: ADMIN_OID, upn: 'admin@example.test', displayName: 'Admin', roles: ['System Administrator'] }],
};
/** The Dataverse Web API handlers on a store whose tasks have an alternate key; `send` answers [status, message]. */
async function organization() {
  const state = invented();
  Object.assign(state.mappings.x_task, {
    logicalName: 'x_task',
    nameColumn: 'x_name',
    alternateKeys: [{ name: 'x_task_code', attributes: ['x_code'] }],
    fields: Object.fromEntries(['x_name', 'x_note', 'x_code'].map((name) => [name, { dataverseType: 'nvarchar' }])),
    relationships: {},
  });
  for (const [index, row] of state.tables.x_task.entries()) row.x_code = `K-${index + 1}`;
  const store = new DataStore({ state });
  await ensureSecurityModel(store, SETTINGS);
  const known = createPrincipals(store, SETTINGS);
  // A row whose note is "closed" belongs to somebody else: nobody may write it.
  const authorize = (request) => {
    if (request.row?.x_note === 'closed') throw new DataError('Not yours.', 403, 'Forbidden');
    return known.authorize(request);
  };
  const principals = { ...known, authorize };
  const metadataFields = () => undefined;
  const change = (fn) => fn();
  const handlers = createRecordHandlers({ store, change, principals, metadataFields, changes: createChangeLog(store) });
  const user = principals.byObjectId(ADMIN_OID);
  const send = async (method, target, body, headers = {}) => {
    const url = new URL(`/api/data/v9.2/${target}`, ORIGIN);
    const answer = await handlers
      .handle({
        method,
        route: parseDataverseRoute(url.pathname),
        url,
        origin: ORIGIN,
        version: 'v9.2',
        prefer: parsePrefer(headers.prefer),
        headers,
        body,
        user,
        caller: user,
        identity: { admin: true, id: user.systemuserid, systemUserId: user.systemuserid },
        requestId: 'test',
      })
      .catch((error) => error);
    if (answer.status === undefined) throw answer;
    return answer.status;
  };
  return { store, send };
}
/** Sends `request` while a step holds task 1, then lets `after` run in that step and answers the status. */
async function sentWhileHeld(t, after, request) {
  const { store, send } = await organization();
  const { run, release } = await heldTask(store, () => after(store));
  const waits = waiters(t, store);
  const answer = send(...request);
  await waits;
  release();
  await run;
  const status = await answer;
  const rows = store.tableRows('x_task').map((row) => [Number(row.x_taskid.slice(-2)), row.x_code ?? null, row.x_note]);
  return { status, rows, store };
}
const gone = (store) => remove(store, 'x_task', 1);
const others = [
  [2, 'K-2', null],
  [3, 'K-3', null],
];
const representation = { prefer: 'return=representation' };

test('an upsert that waited for a row which was then deleted creates it', async (t) => {
  const request = ['PATCH', `x_tasks(${id(1)})`, { x_note: 'new' }, representation];
  const { status, rows } = await sentWhileHeld(t, gone, request);
  assert.equal(status, 201);
  assert.deepEqual(rows, [...others, [1, null, 'new']]);
});

test('an upsert by alternate key that waited creates the row the key names when it was deleted', async (t) => {
  const request = ['PATCH', "x_tasks(x_code='K-1')", { x_note: 'new' }, representation];
  const { status, rows } = await sentWhileHeld(t, gone, request);
  assert.equal(status, 201);
  assert.deepEqual(
    rows.map(([, code, note]) => [code, note]),
    [
      ['K-2', null],
      ['K-3', null],
      ['K-1', 'new'],
    ],
  );
});

test('an upsert by alternate key that waited writes the row that has the key now', async (t) => {
  const moved = async (store) => {
    await update(store, 'x_task', 1, { x_code: 'K-0' });
    await update(store, 'x_task', 2, { x_code: 'K-1' });
  };
  const { status, rows } = await sentWhileHeld(t, moved, ['PATCH', "x_tasks(x_code='K-1')", { x_note: 'new' }]);
  assert.equal(status, 204);
  assert.deepEqual(rows, [
    [1, 'K-0', null],
    [2, 'K-1', 'new'],
    [3, 'K-3', null],
  ]);
});

for (const [headers, target, expected] of [
  [{ 'if-match': '*' }, `x_tasks(${id(1)})`, 404],
  [{ 'if-match': 'W/"1"' }, `x_tasks(${id(1)})`, 404],
  [{ 'if-none-match': '*' }, "x_tasks(x_code='K-1')", 404],
])
  test(`a PATCH of ${target} with ${JSON.stringify(headers)} creates nothing when the row was deleted`, async (t) => {
    const { status, rows } = await sentWhileHeld(t, gone, ['PATCH', target, { x_note: 'new' }, headers]);
    assert.equal(status, expected);
    assert.deepEqual(rows, others);
  });

test('If-None-Match: * creates the row once it was deleted, and is refused while it is there', async (t) => {
  const request = ['PATCH', `x_tasks(${id(1)})`, { x_note: 'new' }, { 'if-none-match': '*' }];
  const created = await sentWhileHeld(t, gone, request);
  assert.deepEqual([created.status, created.rows], [204, [...others, [1, null, 'new']]]);
  t.mock.restoreAll();
  const refused = await sentWhileHeld(t, () => {}, request);
  assert.deepEqual([refused.status, refused.rows], [412, [[1, 'K-1', null], ...others]]);
});

test('a write of one column that waited for a row which was then deleted answers 404', async (t) => {
  const request = ['PUT', `x_tasks(${id(1)})/x_note`, { value: 'new' }];
  const { status, rows } = await sentWhileHeld(t, gone, request);
  assert.deepEqual([status, rows], [404, others]);
});

for (const request of [
  ['PATCH', `x_tasks(${id(1)})`, { x_name: 'new' }],
  ['PATCH', `x_tasks(${id(1)})`, { x_name: 'new' }, { 'if-match': '*' }],
  ['PUT', `x_tasks(${id(1)})/x_name`, { value: 'new' }],
  ['DELETE', `x_tasks(${id(1)})`],
  [
    'POST',
    'x_tasks/Microsoft.Dynamics.CRM.UpdateMultiple',
    { Targets: [{ '@odata.type': 'Microsoft.Dynamics.CRM.x_task', x_taskid: id(1), x_name: 'new' }] },
  ],
])
  test(`${request[0]} ${request[1]} ${JSON.stringify(request[3] ?? {})} asks for the rights on the row as it is after the wait`, async (t) => {
    const closed = (store) => update(store, 'x_task', 1, { x_note: 'closed' });
    const { status, store } = await sentWhileHeld(t, closed, request);
    assert.equal(status, 403);
    assert.deepEqual(rowsOf(store).x_task[0], [1, 'Held', 'closed']);
  });

test('UpsertMultiple creates the row that was deleted while it waited, and updates the others', async (t) => {
  const Targets = [1, 2].map((n) => ({
    '@odata.type': 'Microsoft.Dynamics.CRM.x_task',
    x_taskid: id(n),
    x_note: 'new',
  }));
  const request = ['POST', 'x_tasks/Microsoft.Dynamics.CRM.UpsertMultiple', { Targets }];
  const { status, rows } = await sentWhileHeld(t, gone, request);
  assert.ok([200, 204].includes(status), String(status));
  assert.deepEqual(rows, [
    [2, 'K-2', 'new'],
    [3, 'K-3', null],
    [1, null, 'new'],
  ]);
});

test('an upsert of a store without an organization waits as well, and creates the deleted row', async (t) => {
  const store = new DataStore({ state: invented() });
  const { run, release } = await heldTask(store, () => gone(store));
  const waits = waiters(t, store);
  const upsert = store.tryPluginCallback(() => store.upsertRecordAsync('x_task', id(1), { x_note: 'new' }, admin));
  await waits;
  release();
  await run;
  assert.equal((await upsert).created, true);
  assert.deepEqual(rowsOf(store).x_task.at(-1), [1, undefined, 'new']);
});
