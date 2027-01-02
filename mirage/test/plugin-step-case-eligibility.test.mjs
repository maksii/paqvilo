// @test-kind contract: Paqvilo `cases` of an operation entry: what cannot be decided stops a request only where the step runs in it
// A step that its filter leaves out, and a step that runs in its own job, change nothing for the request and for the other
// steps. That Dataverse filters UpdateMultiple on the columns of any Target is documented; `cases` exist only here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { elasticBulkSteps } from '../lib/elastic-bulk.mjs';
import { executeBulkRecords } from '../lib/plugin-bulk.mjs';
import { recordToSdkEntity } from '../lib/plugin-sdk-entity.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { disableSteps, pluginFixture, pluginId, stepXml } from './plugin-fixture.mjs';

const ADMIN = { admin: true };
const HANDLER = { mode: 'handler' };
const BY_KIND = { mode: 'placeholder', cases: [{ when: 'fx_kind eq 3', ...HANDLER }] };
const BROKEN = { mode: 'placeholder', cases: [{ when: 'fx_kind/any(o:o/id eq 1)', ...HANDLER }] };
const MIXED = [
  { fx_title: 'a', fx_kind: 3 },
  { fx_title: 'b', fx_kind: 1 },
];
const text = { type: 'string' };

/**
 * A runtime with steps { n, operation, body, ...registration } of the invented assembly. The pack handler of a step logs
 * 'step n' and then runs `body`.
 */
async function runtime(t, steps, table = {}) {
  const fixture = await pluginFixture(t, { simulator: false });
  await disableSteps(fixture.solution, 3, 11);
  const operations = {},
    handlers = [];
  for (const { n, operation = HANDLER, body = '', ...registration } of steps) {
    const file = path.join(fixture.solution, 'SdkMessageProcessingSteps', `${pluginId(n)}.xml`);
    await fs.writeFile(file, stepXml(n, registration));
    operations[`plugin-step:${pluginId(n)}`] = operation;
    handlers.push(
      `'${pluginId(n)}':(context)=>{const service=context.organizationService(null);service.create('fx_log',{fx_name:'step ${n}'});${body}}`,
    );
  }
  const pack = path.join(fixture.dir, 'eligibility-pack.mjs');
  await fs.writeFile(
    pack,
    `export default {id:'invented-eligibility',name:'Invented',description:'Invented',matches:()=>true,presets:()=>({}),pluginSteps:{${handlers.join(',')}}};`,
  );
  const app = await createSimulator({
    sourceDir: fixture.portal,
    solutionRoots: [fixture.solution],
    projectRoot: fixture.dir,
    watch: false,
    operations,
    dataPacks: [{ id: 'invented-eligibility', module: pack }],
    initial: {
      version: 1,
      mappings: {
        fx_widget: {
          ...table,
          entitySet: 'fx_widgets',
          idColumn: 'fx_widgetid',
          fields: { fx_title: text, fx_note: text, fx_kind: { type: 'number' } },
        },
        fx_log: { entitySet: 'fx_logs', idColumn: 'fx_logid', fields: { fx_name: text } },
      },
      tables: { fx_widget: [], fx_log: [] },
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'enforce' },
    },
  });
  ownedFixture(t).add(() => app.close());
  const { store } = app;
  const bulk = (operation, rows, options) =>
    store.transact(() =>
      executeBulkRecords({
        store,
        entity: 'fx_widget',
        operation,
        targets: rows.map((row) => recordToSdkEntity(store, 'fx_widget', row, { allColumns: true, target: true })),
        identity: ADMIN,
        authorize() {},
        ...options,
      }),
    );
  return {
    store,
    createMultiple: (rows = MIXED, options = {}) => bulk('createmultiple', rows, options),
    create: (values, options) => store.create('fx_widget', values, ADMIN, options),
    /** Stores `rows` and answers a function that sends `values` for each of them in one UpdateMultiple. */
    async stored(rows = MIXED) {
      const ids = [];
      for (const row of rows) ids.push((await store.create('fx_widget', row, ADMIN)).fx_widgetid);
      return Object.assign(
        (values) =>
          bulk(
            'updatemultiple',
            ids.map((fx_widgetid) => ({ fx_widgetid, ...values })),
          ),
        {
          ids,
        },
      );
    },
    column: (name) => store.tableRows('fx_widget').map((row) => row[name] ?? null),
    /** The steps that ran, once every job has ended. */
    async ran() {
      await app.settle();
      return store
        .tableRows('fx_log')
        .map((row) => row.fx_name)
        .toSorted((a, b) => a.localeCompare(b));
    },
    async failedJobs() {
      await app.settle();
      const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
      return diagnostics
        .filter((entry) => entry.code === 'PLUGIN_ASYNC_FAILED')
        .map((entry) => [entry.stepId, entry.error.code]);
    },
  };
}

const asyncStep = (n, message, more) => ({ n, message, stage: 40, mode: 1, ...more });

test('the job of an asynchronous step fails for mixed Targets, whatever other steps are registered', async (t) => {
  const others = {
    none: [],
    'a synchronous step of the message': [{ n: 25, stage: 40, message: 'CreateMultiple' }],
    'a synchronous step of each record': [{ n: 25, stage: 40 }],
    'an asynchronous step of the message': [asyncStep(25, 'CreateMultiple')],
  };
  for (const [name, steps] of Object.entries(others))
    await t.test(name, async (t) => {
      const app = await runtime(t, [asyncStep(24, 'CreateMultiple', { operation: BY_KIND }), ...steps]);
      await app.createMultiple();
      assert.deepEqual(app.column('fx_title'), ['a', 'b']);
      assert.deepEqual([...new Set(await app.ran())], steps.length ? ['step 25'] : []);
      assert.deepEqual(await app.failedJobs(), [[pluginId(24), 'LocalPluginCaseMixed']]);
    });
});

test('a step of UpdateMultiple refuses mixed Targets only when a Target has a column of its filter', async (t) => {
  const app = await runtime(t, [
    { n: 26, stage: 20, message: 'UpdateMultiple', attributes: 'fx_note', operation: BY_KIND },
  ]);
  const update = await app.stored();
  await update({ fx_title: 'changed' });
  assert.deepEqual(app.column('fx_title'), ['changed', 'changed']);
  await assert.rejects(update({ fx_title: 'again', fx_note: 'sent' }), { code: 'LocalPluginCaseMixed' });
  assert.deepEqual(app.column('fx_title'), ['changed', 'changed']);
  assert.deepEqual(app.column('fx_note'), [null, null]);
  assert.deepEqual(await app.ran(), []);
});

test('an asynchronous step of UpdateMultiple that its filter leaves out has no job beside a synchronous step', async (t) => {
  const app = await runtime(t, [
    asyncStep(26, 'UpdateMultiple', { attributes: 'fx_note', operation: BY_KIND }),
    { n: 27, stage: 40, message: 'UpdateMultiple' },
  ]);
  const update = await app.stored();
  await update({ fx_title: 'changed' });
  assert.deepEqual(app.column('fx_title'), ['changed', 'changed']);
  assert.deepEqual(await app.ran(), ['step 27']);
  assert.deepEqual(await app.failedJobs(), []);
});

test('an earlier step can bring a step in or leave it out; the case is chosen from the values as they were sent', async (t) => {
  const edit = (attributes) => `return {targets:context.targets.map((item)=>({...item,attributes:${attributes}}))}`;
  const steps = (body) => [
    { n: 30, stage: 20, message: 'UpdateMultiple', body },
    { n: 31, stage: 20, rank: 2, message: 'UpdateMultiple', attributes: 'fx_note', operation: BY_KIND },
  ];
  await t.test('brought in: stored kind 3 chooses, not the 1 of the earlier step', async (t) => {
    const app = await runtime(t, steps(edit(`{...item.attributes,fx_note:'added',fx_kind:1}`)));
    await (
      await app.stored([MIXED[0]])
    )({ fx_title: 'changed' });
    assert.deepEqual(app.column('fx_kind'), [1]);
    assert.deepEqual(await app.ran(), ['step 30', 'step 31']);
  });
  await t.test('brought in with mixed Targets: refused', async (t) => {
    const app = await runtime(t, steps(edit(`{...item.attributes,fx_note:'added',fx_kind:3}`)));
    await assert.rejects((await app.stored())({ fx_title: 'changed' }), { code: 'LocalPluginCaseMixed' });
    assert.deepEqual(app.column('fx_title'), ['a', 'b']);
  });
  await t.test('left out with mixed Targets: accepted', async (t) => {
    const app = await runtime(t, steps(edit(`{fx_title:item.attributes.fx_title}`)));
    await (
      await app.stored()
    )({ fx_title: 'changed', fx_note: 'removed' });
    assert.deepEqual(app.column('fx_title'), ['changed', 'changed']);
    assert.deepEqual(await app.ran(), ['step 30']);
  });
});

test('the job keeps the case of the values as they were sent when a synchronous step changes the column', async (t) => {
  const app = await runtime(t, [
    {
      ...{ n: 32, stage: 40, message: 'UpdateMultiple', attributes: 'fx_title' },
      body: `for(const item of context.targets)service.update('fx_widget',item.id,{fx_kind:1})`,
    },
    asyncStep(33, 'UpdateMultiple', { attributes: 'fx_title', operation: BY_KIND }),
  ]);
  const update = await app.stored([MIXED[0], MIXED[0]]);
  await update({ fx_title: 'changed' });
  assert.deepEqual(app.column('fx_kind'), [1, 1]);
  assert.deepEqual(await app.ran(), ['step 32', 'step 33']);
});

test('a condition that fails belongs to its step: none for a step left out, the job for an asynchronous one', async (t) => {
  await t.test('an Update without the column of the filter', async (t) => {
    for (const stage of [10, 20, 40]) {
      const app = await runtime(t, [{ n: 28, stage, message: 'Update', attributes: 'fx_note', operation: BROKEN }]);
      const { ids } = await app.stored([MIXED[0]]);
      const update = (values) => app.store.update('fx_widget', ids[0], values, ADMIN);
      await update({ fx_title: 'changed' });
      assert.deepEqual(app.column('fx_title'), ['changed'], String(stage));
      await assert.rejects(async () => update({ fx_title: 'again', fx_note: 'sent' }), {
        code: 'LocalPluginCaseFailed',
      });
      assert.deepEqual(app.column('fx_title'), ['changed'], String(stage));
    }
  });
  for (const [message, send] of [
    ['Create', (app) => app.create(MIXED[0])],
    ['CreateMultiple', (app) => app.createMultiple([MIXED[0]])],
  ])
    await t.test(`an asynchronous step of ${message}`, async (t) => {
      const app = await runtime(t, [asyncStep(29, message, { operation: BROKEN })]);
      await send(app);
      assert.deepEqual(app.column('fx_title'), ['a']);
      assert.deepEqual(await app.failedJobs(), [[pluginId(29), 'LocalPluginCaseFailed']]);
    });
});

test('the steps of each record are decided before a step of the multiple message changes the column', async (t) => {
  const edited = `return {targets:context.targets.map((item)=>({...item,attributes:{...item.attributes,fx_kind:1}}))}`;
  const steps = (stage, single, multiple) => [
    { n: 40, stage, message: multiple, body: edited },
    { n: 41, stage, rank: 2, message: single, operation: BY_KIND },
  ];
  const both = ['step 40', 'step 41'];
  for (const stage of [10, 20]) {
    await t.test(`stage ${stage}: a single Update and an UpdateMultiple agree`, async (t) => {
      const app = await runtime(t, steps(stage, 'Update', 'UpdateMultiple'));
      const update = await app.stored([MIXED[0]]);
      await app.store.update('fx_widget', update.ids[0], { fx_title: 'single' }, ADMIN);
      assert.deepEqual(await app.ran(), both);
      await app.store.update('fx_widget', update.ids[0], { fx_kind: 3 }, ADMIN, { bypassCustomPlugins: true });
      await update({ fx_title: 'bulk' });
      assert.deepEqual(await app.ran(), ['step 40', 'step 40', 'step 41', 'step 41']);
      assert.deepEqual(app.column('fx_kind'), [1]);
    });
    await t.test(`stage ${stage}: CreateMultiple, each record by its own values`, async (t) => {
      const app = await runtime(t, steps(stage, 'Create', 'CreateMultiple'));
      await app.createMultiple();
      assert.deepEqual(await app.ran(), both);
    });
  }
  await t.test('a case can read the id of a new record', async (t) => {
    const operation = { mode: 'placeholder', cases: [{ when: 'fx_widgetid ne null', ...HANDLER }] };
    const app = await runtime(t, [{ n: 42, stage: 20, operation }]);
    await app.createMultiple();
    assert.deepEqual(await app.ran(), ['step 42', 'step 42']);
  });
  await t.test('an UpdateMultiple of an elastic table', async (t) => {
    const table = { logicalName: 'fx_widget', tableType: 'Elastic' };
    const app = await runtime(t, steps(20, 'Update', 'UpdateMultiple'), table);
    const { store } = app;
    const { ids } = await app.stored();
    const rows = ids.map((id) => ({ id, data: { fx_title: 'bulk' } }));
    await store.transact(() =>
      store.runRecordSteps(
        elasticBulkSteps(store, store.resolveMapping('fx_widget'), 'updatemultiple', rows, ADMIN, {}),
      ),
    );
    assert.deepEqual(app.column('fx_kind'), [1, 1]);
    assert.deepEqual(await app.ran(), both);
  });
});

test('a synchronous step that the request bypasses does not refuse the write for a condition that fails', async (t) => {
  for (const stage of [20, 40]) {
    const app = await runtime(t, [{ n: 43, stage, operation: BROKEN }]);
    for (const send of [
      (options) => app.create(MIXED[0], options),
      (options) => app.createMultiple([MIXED[0]], options),
    ]) {
      await assert.rejects(async () => send({}), { code: 'LocalPluginCaseFailed' });
      await assert.rejects(async () => send({ bypassStepIds: [pluginId(44)] }), { code: 'LocalPluginCaseFailed' });
      const before = app.column('fx_title').length;
      await send({ bypassCustomPlugins: true });
      await send({ bypassStepIds: [pluginId(43)] });
      assert.equal(app.column('fx_title').length, before + 2, String(stage));
    }
    assert.deepEqual(await app.ran(), []);
  }
});
