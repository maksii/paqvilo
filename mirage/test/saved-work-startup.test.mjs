// @test-kind contract: Paqvilo's restart contract: work an earlier process saved runs once every step, runner and flow run store of the new process is ready, on every host
// Invented Solution, pack and rows. A gate holds the start after its saves, so a job that starts before the host is ready
// always runs too early, whatever the size of the state.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { createSimulator } from '../server.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { committedJobs } from '../lib/committed-work.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { createAsyncPluginRunner } from '../lib/plugin-async.mjs';
import { createScheduler, fixedClock } from '../lib/runtime-clock.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrId, clrProject } from './support/clr-solution.mjs';

const FLOW = clrId(500);
const ROW = { item: clrId(601), order: clrId(602), note: clrId(603) };
const API = '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps';
const flow = {
  properties: {
    connectionReferences: { dv: { connection: { connectionReferenceLogicalName: 'x_shared' } } },
    definition: {
      triggers: {
        row: {
          type: 'OpenApiConnectionWebhook',
          inputs: {
            host: { apiId: API, operationId: 'SubscribeWebhookTrigger', connectionName: 'dv' },
            parameters: {
              'subscriptionRequest/message': 1,
              'subscriptionRequest/entityname': 'x_note',
              'subscriptionRequest/scope': 4,
            },
          },
        },
      },
      actions: {
        Pause: { type: 'Wait', runAfter: {}, inputs: { interval: { count: 1, unit: 'Hour' } } },
        Rename: {
          type: 'OpenApiConnection',
          runAfter: { Pause: ['Succeeded'] },
          inputs: {
            host: { apiId: API, operationId: 'UpdateRecord', connectionName: 'dv' },
            parameters: { entityName: 'x_notes', recordId: "@triggerBody()?['x_noteid']", 'item/x_name': 'Resumed' },
          },
        },
      },
    },
  },
};
const fields = { x_name: { dataverseType: 'nvarchar' }, x_done: { dataverseType: 'bit' } };
const mapping = (name) => ({
  entitySet: name + 's',
  idColumn: name + 'id',
  nameColumn: 'x_name',
  fields: { [name + 'id']: { dataverseType: 'uniqueidentifier' }, ...fields },
});
const pack = `export default { id: 'contoso-pack', name: 'Contoso', description: 'Invented rows', matches: () => true,
  presets: () => ({ contoso: ${JSON.stringify({
    name: 'Contoso',
    description: 'Invented rows',
    mappings: Object.fromEntries(['x_item', 'x_order', 'x_note'].map((name) => [name, mapping(name)])),
    tables: { x_item: [], x_order: [], x_note: [] },
    plugins: [
      { id: 'ready', entity: 'x_order', operations: ['create'], after: { delayMs: 1 }, set: { x_name: 'Ready' } },
    ],
  })} }),
  flowIdentities: ${JSON.stringify({
    [FLOW]: {
      userId: clrId(400),
      evidence: 'Invented',
      grants: [{ entity: 'x_note', operations: ['read', 'update'] }],
    },
  })} };\n`;
const project = {
  types: ['MarkDone'],
  source: `public sealed class MarkDone : Step {
    protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
      var row = new Entity(ctx.PrimaryEntityName, ctx.PrimaryEntityId); row["x_done"] = true; svc.Update(row);
    }
  }`,
  steps: [
    { n: 20, type: 'MarkDone', message: 'Create', entity: 'x_item', mode: 1 },
    { n: 21, type: 'MarkDone', message: 'Update', entity: 'x_order', attributes: 'x_name' },
    { n: 22, type: 'MarkDone', message: 'Update', entity: 'x_note', attributes: 'x_name' },
  ],
  files: {
    'pack.mjs': pack,
    'other/website.yml': 'adx_websiteid: other\nadx_name: Second invented site',
    'solution/Workflows/Pause.json': JSON.stringify(flow),
    'solution/Workflows/Pause.json.data.xml': `<Workflow WorkflowId="{${FLOW}}" Name="Pause" Category="5" StateCode="1" JsonFileName="/Workflows/Pause.json" />`,
  },
};

// Holds a start after each save of its private initialization, until every job that started meanwhile has ended.
function holdStartupSaves(t) {
  const initialize = DataStore.prototype.initialize;
  let held = 0;
  t.mock.method(DataStore.prototype, 'initialize', async function (...args) {
    const result = await initialize.apply(this, args);
    held++;
    for (let turn = 0; turn < 50; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
      await this.scheduler?.drain();
    }
    return result;
  });
  return () => held;
}

const hosts = {
  portal: () => ({}),
  project: () => ({ sourceDir: undefined, runtime: { kind: 'dataverse-api' } }),
  'shared organization': (dir) => ({ additionalPortals: [{ sourceDir: path.join(dir, 'other') }] }),
};

// Answers start(options): this host over one project, whose state file each start continues.
async function restartable(t, optionsOf) {
  const { dir, options } = await clrProject(t, project);
  return async (extra = {}) => {
    const app = await createSimulator({
      ...options,
      preset: 'contoso',
      presetMode: 'bootstrap',
      ...optionsOf(dir),
      ...extra,
    });
    ownedFixture(t).add(() => app.close());
    return app;
  };
}

async function lostWork(app) {
  const response = await fetch(app.url + '/_sim/api/diagnostics', { headers: { 'x-sim-csrf': app.csrf } });
  const { diagnostics } = await response.json();
  return diagnostics
    .filter(({ code }) => /PLACEHOLDER|_FAILED|SKIPPED/.test(code))
    .map(({ code, message, error }) => [code, message, error?.code]);
}

for (const [name, optionsOf] of Object.entries(hosts)) {
  test(`saved jobs of an earlier process run after the start is complete: ${name}`, { skip: CLR_SKIP }, async (t) => {
    const start = await restartable(t, optionsOf);
    // Nothing runs a due task of a manual scheduler here, so the jobs of these rows are still saved when the process ends.
    const first = await start({ scheduler: createScheduler({ manual: true }) });
    await first.store.create('x_item', { x_itemid: ROW.item, x_name: 'New' }, { admin: true });
    await first.store.create('x_order', { x_orderid: ROW.order, x_name: 'New' }, { admin: true });
    await first.store.create('x_note', { x_noteid: ROW.note, x_name: 'New' }, { admin: true });
    await first.close();
    assert.equal(first.store.state.tables.asyncoperation.filter((row) => row.statecode === 0).length, 3);

    const held = holdStartupSaves(t);
    // A start that fails (its port is taken) leaves the saved jobs for the next one.
    const taken = http.createServer().listen(0, '127.0.0.1');
    await once(taken, 'listening');
    await assert.rejects(start({ port: taken.address().port }), { code: 'EADDRINUSE' });
    taken.close();
    const app = await start();
    assert.ok(held() > 0, 'the start passed the gate');
    await app.settle();
    const row = (table) => app.store.tableRows(table)[0];
    assert.deepEqual(
      {
        asynchronousStep: row('x_item').x_done,
        delayedRule: row('x_order').x_name,
        stepOfDelayedRule: row('x_order').x_done,
        flowRuns: app.store.tableRows('flowrun').map((run) => run.status),
        jobs: app.store.tableRows('asyncoperation').map((job) => [job.statecode, job.statuscode]),
        lost: await lostWork(app),
      },
      {
        asynchronousStep: true,
        delayedRule: 'Ready',
        stepOfDelayedRule: true,
        flowRuns: ['Waiting'],
        jobs: [[3, 30]],
        lost: [],
      },
    );
  });

  test(
    `a flow wait that ended while the process was down resumes after the start: ${name}`,
    { skip: CLR_SKIP },
    async (t) => {
      const start = await restartable(t, optionsOf);
      const clock = fixedClock(Date.now() - 2 * 3600000);
      const scheduler = createScheduler({ manual: true, clock });
      const first = await start({ scheduler, clock });
      await first.store.create('x_note', { x_noteid: ROW.note, x_name: 'New' }, { admin: true });
      await scheduler.runDue();
      assert.deepEqual(
        first.store.tableRows('flowrun').map((run) => run.status),
        ['Waiting'],
      );
      await first.close();

      const held = holdStartupSaves(t);
      const app = await start();
      assert.ok(held() > 0, 'the start passed the gate');
      await app.settle();
      const [note] = app.store.tableRows('x_note');
      assert.deepEqual(
        {
          flowRuns: app.store.tableRows('flowrun').map((run) => run.status),
          written: note.x_name,
          stepOfTheWrite: note.x_done,
          lost: await lostWork(app),
        },
        { flowRuns: ['Succeeded'], written: 'Resumed', stepOfTheWrite: true, lost: [] },
      );
    },
  );
}

// @test-kind contract: a job without a ready host stays Ready with no attempt counted, and is neither pending nor cancelled
test('a held runner starts no job, reports none as pending and runs it once it is ready', async (t) => {
  const store = await new DataStore({ state: emptyState() }).init();
  ownedFixture(t).add(() => store.scheduler?.close());
  const jobs = committedJobs(store);
  let ready = false;
  const ran = [];
  jobs.holdUntil(() => ready);
  jobs.register('invented', async ({ id }) => {
    ran.push(id);
    await store.transact(() => {
      store.state.tables.asyncoperation = [];
    });
  });
  let begin;
  await store.transact(() => {
    begin = jobs.stage([{ kind: 'invented', event: {} }]);
  });
  begin();
  jobs.resume();
  await jobs.drain();
  assert.deepEqual([ran.length, jobs.pending(), store.tableRows('asyncoperation')[0].statecode], [0, 0, 0]);
  ready = true;
  jobs.start();
  await jobs.drain();
  assert.deepEqual([ran.length, jobs.pending(), store.tableRows('asyncoperation').length], [1, 0, 0]);
});

// @test-kind contract: the asynchronous step runner never treats a step the host has not registered yet as a placeholder
test('an asynchronous step whose host is not ready keeps its job instead of cancelling it', async (t) => {
  const store = await new DataStore({
    state: {
      ...emptyState(),
      mappings: { x_item: { entitySet: 'x_items', idColumn: 'x_itemid' } },
      tables: { x_item: [], asyncoperation: [] },
    },
  }).init();
  ownedFixture(t).add(() => store.scheduler?.close());
  const step = {
    id: clrId(20),
    name: 'Invented step',
    entity: 'x_item',
    message: 'Create',
    enabled: true,
    stage: 40,
    rank: 1,
    mode: 1,
    typeName: 'Contoso.Plugins.MarkDone',
    assemblyId: clrId(1),
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
  };
  const notes = [],
    ran = [];
  const handlers = new Map([[step.id, () => void ran.push(true)]]);
  let ready = true;
  const runner = createAsyncPluginRunner({
    store,
    // Until the host is ready, the catalogue knows no handler for the step.
    items: () => pluginCatalogue({ plugins: { steps: [step] }, ...(ready ? { handlers } : {}) }),
    handlers,
    runtimes: new Map(),
    systemJobs: () => true,
    ready: () => ready,
    diagnostic: (note) => notes.push(note.code),
  });
  await store.create('x_item', { x_itemid: ROW.item }, { admin: true });
  ready = false;
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
  const [job] = store.tableRows('asyncoperation');
  assert.deepEqual([job.statecode, JSON.parse(job.data).attempts, ran.length, notes], [0, undefined, 0, []]);
  ready = true;
  await runner.close();
  assert.deepEqual([ran.length, store.tableRows('asyncoperation')[0].statuscode], [1, 30]);
});

// @test-kind contract: a Dataverse API that composes its own organization resumes saved jobs once, after its extensions registered their runners
test('a standalone Dataverse API runs a saved job once, after its organization is composed', async (t) => {
  const store = await new DataStore({ state: emptyState() }).init();
  await store.transact(() => {
    committedJobs(store).stage([{ kind: 'invented', event: {} }]);
  });
  const ran = [];
  let composed = false;
  // Holds the composition after its commit, until every job that started meanwhile has ended.
  const transact = store.transact.bind(store);
  store.transact = async (fn, options) => {
    const outermost = !store.inTransaction();
    const result = await transact(fn, options);
    if (!outermost || composed) return result;
    for (let turn = 0; turn < 50; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
      await store.scheduler?.drain();
    }
    composed = true;
    return result;
  };
  const runner = {
    name: 'invented-runner',
    install: (api) => {
      committedJobs(api.store).register('invented', async ({ id }) => {
        ran.push(composed);
        await transact(() => {
          const rows = store.state.tables.asyncoperation;
          store.removeRow(
            'asyncoperation',
            rows,
            rows.findIndex((row) => row.asyncoperationid === id),
          );
        });
      });
    },
  };
  const api = await startDataverseApi({
    store,
    settings: dataverseSettings({ enabled: true, port: 0 }),
    extensions: [...EXTENSIONS, runner],
  });
  ownedFixture(t).add(() => api.close());
  await store.scheduler.drain();
  assert.deepEqual(ran, [true]);
});
