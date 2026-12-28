// @test-kind contract: what a commit does to a waiting system job is saved, and rolled back, with that commit in every state format
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { committedJobs } from '../lib/committed-work.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createAsyncPluginRunner } from '../lib/plugin-async.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { createScheduler, fixedClock } from '../lib/runtime-clock.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (n) => `41000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ENDPOINT = id(1);
const ITEM = id(2);
const admin = { admin: true };
const FORMATS = [
  ['a journal', 0],
  ['plain JSON', Number.MAX_SAFE_INTEGER],
];
const step = (n, extra) => ({
  id: id(100 + n),
  enabled: true,
  name: `Invented step ${n}`,
  entity: 'x_item',
  message: 'Create',
  stage: 40,
  mode: 1,
  rank: n,
  supportedDeployment: 0,
  filteringAttributes: [],
  images: [],
  ...extra,
});
const PLUGIN = { typeName: 'Invented.Create', assemblyId: 'invented' };

function initialState(endpoint) {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    fields: { x_name: { dataverseType: 'nvarchar' } },
  };
  state.tables.x_item = [];
  state.tables.serviceendpoint = [{ serviceendpointid: ENDPOINT, contract: 8, authtype: 0, url: endpoint }];
  return state;
}

async function stateFile(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'job-state-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  return path.join(root, 'state.json');
}

/** An organization over a state file; `ran` lists what its two plug-in steps and its web hook step did. */
async function organization(t) {
  const file = await stateFile(t),
    ran = [];
  const receiver = createServer((request, response) => {
    request.resume().on('end', () => {
      ran.push('webhook');
      response.writeHead(200).end();
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(
    () =>
      new Promise((resolve) => {
        receiver.close(resolve);
        receiver.closeAllConnections();
      }),
  );
  const handlers = new Map([['Invented.Create', () => void ran.push('plugin')]]);
  const items = pluginCatalogue({
    plugins: { steps: [step(1, PLUGIN), step(2, PLUGIN), step(3, { serviceEndpointId: ENDPOINT })] },
    handlers,
  });
  const start = async (journalThresholdBytes) => {
    const clock = fixedClock(),
      scheduler = createScheduler({ clock, manual: true });
    const store = await new DataStore({
      state: initialState(`http://127.0.0.1:${receiver.address().port}/hook`),
      file,
      clock,
      persistence: { journalThresholdBytes },
    }).init();
    const backend = await createOrganizationBackend({ store, items: () => items, handlers, scheduler });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await backend.close();
      store.close();
    };
    ownedFixture(t).add(close);
    committedJobs(store).resume();
    const settle = async () => {
      await scheduler.runDue();
      await backend.asyncPluginRunner.drain();
    };
    const jobs = () => store.tableRows('asyncoperation').map((job) => `${job.statecode}/${job.statuscode}`);
    return { store, settle, jobs, close };
  };
  return { file, ran, start };
}

for (const [format, threshold] of FORMATS) {
  test(`jobs canceled by the delete of their row stay canceled after a restart (${format})`, async (t) => {
    const { ran, start } = await organization(t);
    const first = await start(threshold);
    await first.store.create('x_item', { x_itemid: ITEM, x_name: 'waiting' }, admin);
    assert.deepEqual(first.jobs(), ['0/0', '0/0', '0/0']);
    await first.store.remove('x_item', ITEM, admin);
    assert.deepEqual(first.jobs(), ['3/32', '3/32', '3/32']);
    await first.close();
    const second = await start(threshold);
    assert.deepEqual(second.jobs(), ['3/32', '3/32', '3/32']);
    for (const job of second.store.tableRows('asyncoperation'))
      assert.equal(job.friendlymessage, 'This system job was canceled because a referenced record was deleted.');
    await second.settle();
    assert.deepEqual(ran, []);
    assert.deepEqual(second.jobs(), ['3/32', '3/32', '3/32']);
  });

  test(`a delete that cannot be saved leaves the jobs of its row waiting, and they run once (${format})`, async (t) => {
    const { ran, start } = await organization(t);
    const { store, settle, jobs } = await start(threshold);
    await store.create('x_item', { x_itemid: ITEM, x_name: 'waiting' }, admin);
    const save = t.mock.method(store, 'save', async () => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
    await assert.rejects(store.remove('x_item', ITEM, admin), { code: 'ENOSPC' });
    save.mock.restore();
    assert.equal(store.tableRows('x_item').length, 1);
    assert.deepEqual(jobs(), ['0/0', '0/0', '0/0']);
    await settle();
    assert.deepEqual(ran.toSorted(), ['plugin', 'plugin', 'webhook']);
    assert.deepEqual(jobs(), ['3/30', '3/30', '3/30']);
  });

  test(`jobs that are not kept as rows leave the file with their deleted row (${format})`, async (t) => {
    const file = await stateFile(t);
    const store = await new DataStore({
      state: initialState('http://127.0.0.1:9/hook'),
      file,
      persistence: { journalThresholdBytes: threshold },
    }).init();
    ownedFixture(t).add(() => store.close());
    store.scheduler = createScheduler({ clock: fixedClock(), manual: true });
    const handlers = new Map([['Invented.Create', () => {}]]);
    const items = pluginCatalogue({ plugins: { steps: [step(1, PLUGIN)] }, handlers });
    const runner = createAsyncPluginRunner({
      store,
      items: () => items,
      handlers,
      runtimes: new Map(),
      diagnostic() {},
      systemJobs: () => false,
    });
    await store.create('x_item', { x_itemid: ITEM, x_name: 'waiting' }, admin);
    const saved = async () => (await readStateFile(file)).tables.asyncoperation.length;
    assert.equal(await saved(), 1);
    await store.remove('x_item', ITEM, admin);
    assert.equal(await saved(), 0);
    await runner.close();
  });

  test(`a suspended job that a record change wakes is saved as Ready (${format})`, async (t) => {
    const file = await stateFile(t);
    const state = initialState('http://127.0.0.1:9/hook');
    state.tables.x_item = [{ x_itemid: ITEM, x_name: 'before' }];
    state.tables.asyncoperation = [1, 2].map((n) => ({
      asyncoperationid: id(200 + n),
      operationtype: 10,
      statecode: 1,
      statuscode: 10,
      data: JSON.stringify({ kind: 'probe', wakes: n === 2 }),
    }));
    const store = await new DataStore({
      state,
      file,
      persistence: { journalThresholdBytes: threshold },
    }).init();
    ownedFixture(t).add(() => store.close());
    store.scheduler = createScheduler({ clock: fixedClock(), manual: true });
    const jobs = committedJobs(store);
    jobs.register('probe', async () => {}, { diagnostic() {} });
    store.addCommitStager(() => jobs.wake((_row, payload) => payload.wakes));
    const states = (rows) => rows.map((job) => `${job.statecode}/${job.statuscode}`);
    const save = t.mock.method(store, 'save', async () => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
    await assert.rejects(store.update('x_item', ITEM, { x_name: 'unsaved' }, admin), { code: 'ENOSPC' });
    save.mock.restore();
    assert.deepEqual(states(store.tableRows('asyncoperation')), ['1/10', '1/10']);
    await store.update('x_item', ITEM, { x_name: 'after' }, admin);
    assert.deepEqual(states(store.tableRows('asyncoperation')), ['1/10', '0/0']);
    assert.deepEqual(states((await readStateFile(file)).tables.asyncoperation), ['1/10', '0/0']);
  });
}
