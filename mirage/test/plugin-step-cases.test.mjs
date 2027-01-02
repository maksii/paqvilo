// @test-kind contract: Paqvilo `cases` of an operation entry: the record of each execution chooses the mode of a registered plug-in step
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { caseFindings, caseRuleFindings } from '../lib/plugin-step-cases.mjs';
import { validateOperationOverrides } from '../lib/operation-catalogue.mjs';
import { executeBulkRecords } from '../lib/plugin-bulk.mjs';
import { recordToSdkEntity } from '../lib/plugin-sdk-entity.mjs';
import { resolvedOperations, withStepsNotRun } from '../lib/plugin-step-report.mjs';
import { runOperationsCommand } from '../operations-command.mjs';
import { runningSummary } from '../lib/running-summary.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { disableSteps, originalStepSimulator, pluginFixture, pluginId, stepXml } from './plugin-fixture.mjs';

const ADMIN = { admin: true };
const REAL = { when: 'fx_kind eq 3 or fx_kind eq 4', mode: 'handler' };
const key = (n) => `plugin-step:${pluginId(n)}`;
const byKind = (mode = 'placeholder') => ({ mode, cases: [REAL] });
const MAPPING = {
  entitySet: 'fx_widgets',
  idColumn: 'fx_widgetid',
  fields: { fx_title: { type: 'string' }, fx_note: { type: 'string' }, fx_kind: { type: 'number' } },
};
// A rule that models step n: it writes the note the step would write.
const ruleOf = (n, operations, extra = {}) => ({
  id: `models-${n}`,
  entity: 'fx_widget',
  operations,
  pluginSteps: [pluginId(n)],
  secondary: [{ entity: 'fx_log', operation: 'create', set: { fx_name: `rule ${n}` } }],
  ...extra,
});

async function findings(app, code) {
  const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
  return diagnostics.filter((entry) => entry.code === code);
}

/**
 * A runtime with the given steps ({ n, ...registration }) of the invented assembly. Each has a pack handler, which stands
 * for the real code, that logs 'step n'. `log()` answers what ran since the last call, and `found(code)` the findings.
 */
async function runtime(t, { steps, operations, rules = [], handlers = {} }) {
  const fixture = await pluginFixture(t, { simulator: false });
  await disableSteps(fixture.solution, 3, 11);
  for (const { n, ...registration } of steps)
    await fs.writeFile(
      path.join(fixture.solution, 'SdkMessageProcessingSteps', `${pluginId(n)}.xml`),
      stepXml(n, registration),
    );
  const bodies = steps.map(
    ({ n }) =>
      `${JSON.stringify(pluginId(n))}:(context)=>{${handlers[n] ?? ''};context.organizationService(null).create('fx_log',{fx_name:'step ${n}'})}`,
  );
  const pack = path.join(fixture.dir, 'cases-pack.mjs');
  await fs.writeFile(
    pack,
    `export default {id:'invented-cases',name:'Invented cases',description:'Invented',matches:()=>true,presets:()=>({}),pluginSteps:{${bodies.join(',')}}};`,
  );
  const app = await createSimulator({
    sourceDir: fixture.portal,
    solutionRoots: [fixture.solution],
    projectRoot: fixture.dir,
    watch: false,
    operations,
    dataPacks: [{ id: 'invented-cases', module: pack }],
    initial: {
      version: 1,
      mappings: {
        fx_widget: MAPPING,
        fx_log: { entitySet: 'fx_logs', idColumn: 'fx_logid', fields: { fx_name: { type: 'string' } } },
      },
      tables: { fx_widget: [], fx_log: [] },
      permissions: [],
      plugins: rules,
      settings: { permissionMode: 'enforce' },
    },
  });
  ownedFixture(t).add(() => app.close());
  let seen = 0;
  const log = () => {
    const rows = app.store.tableRows('fx_log').map((row) => row.fx_name);
    return rows.slice(seen, (seen = rows.length));
  };
  const found = (code) => findings(app, code);
  const create = (values) => app.store.create('fx_widget', values, ADMIN);
  return Object.assign(app, { log, found, create });
}

test('Create: the first matching case chooses the mode, and the rule runs only for the records of the others', async (t) => {
  const app = await runtime(t, {
    steps: [{ n: 20, stage: 20 }],
    operations: { [key(20)]: byKind() },
    rules: [ruleOf(20, ['create'])],
  });
  for (const [kind, expected] of [
    [3, 'step 20'],
    [4, 'step 20'],
    [1, 'rule 20'],
    [undefined, 'rule 20'],
    [null, 'rule 20'],
  ]) {
    await app.create({ fx_title: 'Any', ...(kind === undefined ? {} : { fx_kind: kind }) });
    assert.deepEqual(app.log(), [expected], String(kind));
  }
});

test('Update: the stored value counts when the Target lacks the column, and the new value when it has it', async (t) => {
  const app = await runtime(t, {
    steps: [{ n: 21, stage: 20, message: 'Update' }],
    operations: { [key(21)]: byKind() },
    rules: [ruleOf(21, ['update'])],
  });
  const row = await app.create({ fx_title: 'Any', fx_kind: 3 });
  const update = (values) => app.store.update('fx_widget', row.fx_widgetid, values, ADMIN);
  await update({ fx_title: 'Without the column' });
  assert.deepEqual(app.log(), ['step 21']);
  await update({ fx_kind: 1 });
  assert.deepEqual(app.log(), ['rule 21']);
  await update({ fx_title: 'Now another kind is stored' });
  assert.deepEqual(app.log(), ['rule 21']);
  await update({ fx_kind: 4 });
  assert.deepEqual(app.log(), ['step 21']);
});

test('Delete: the deleted row chooses', async (t) => {
  const app = await runtime(t, {
    steps: [{ n: 22, stage: 20, message: 'Delete' }],
    operations: { [key(22)]: byKind() },
    rules: [ruleOf(22, ['delete'])],
  });
  for (const [kind, expected] of [
    [3, 'step 22'],
    [1, 'rule 22'],
  ]) {
    const row = await app.create({ fx_title: 'Any', fx_kind: kind });
    await app.store.remove('fx_widget', row.fx_widgetid, ADMIN);
    assert.deepEqual(app.log(), [expected]);
  }
});

// @test-kind security: the choice of a refused delete must not decide the next delete of the same row
test('a refused delete leaves no choice behind', async (t) => {
  const rejected = { mode: 'mock', status: 400, body: { error: { message: 'Kind 3 stays' } } };
  const app = await runtime(t, {
    steps: [{ n: 22, stage: 20, message: 'Delete' }],
    operations: { [key(22)]: { mode: 'placeholder', cases: [{ when: 'fx_kind eq 3', ...rejected }] } },
  });
  const row = await app.create({ fx_title: 'Any', fx_kind: 1 });
  const remove = () => app.store.remove('fx_widget', row.fx_widgetid, ADMIN);
  await app.store.update('fx_widget', row.fx_widgetid, { fx_kind: 3 }, ADMIN);
  await assert.rejects(remove(), /Kind 3 stays/);
  // The same row object, changed in place.
  app.store.tableRows('fx_widget')[0].fx_kind = 1;
  await remove();
  assert.equal(app.store.tableRows('fx_widget').length, 0);
});

test('targetHas and targetLacks ask for the columns of the Target, not for stored ones', async (t) => {
  const app = await runtime(t, {
    steps: [{ n: 21, stage: 20, message: 'Update' }],
    operations: {
      [key(21)]: {
        mode: 'placeholder',
        cases: [
          { targetHas: ['fx_note'], targetLacks: ['fx_title'], message: 'Update', stage: 20, mode: 'handler' },
          { targetHas: ['fx_title'], mode: 'mock', body: { target: { fx_note: 'from the case' } } },
        ],
      },
    },
  });
  const row = await app.create({ fx_title: 'Any', fx_note: 'stored', fx_kind: 3 });
  const update = (values) => app.store.update('fx_widget', row.fx_widgetid, values, ADMIN);
  await update({ fx_note: 'x' });
  assert.deepEqual(app.log(), ['step 21']);
  assert.equal((await update({ fx_title: 'x', fx_note: 'y' })).fx_note, 'from the case');
  await update({ fx_kind: 1 });
  assert.deepEqual(app.log(), []);
});

// @test-kind security: a rule that changes the deciding column must not skip or repeat the code that validates the record
test('a step after the write keeps the mode chosen before the rules, whatever they or other steps change', async (t) => {
  const app = await runtime(t, {
    steps: [
      { n: 20, stage: 40, rank: 1 },
      { n: 21, stage: 40, mode: 1 },
    ],
    operations: { [key(20)]: byKind(), [key(21)]: byKind() },
    rules: [
      { id: 'changes-kind', entity: 'fx_widget', operations: ['create'], set: { fx_kind: 1 } },
      ruleOf(20, ['create']),
      ruleOf(21, ['create'], { after: { delayMs: 0 } }),
    ],
  });
  await app.create({ fx_title: 'Any', fx_kind: 3 });
  await app.settle();
  assert.deepEqual(app.log().sort(), ['step 20', 'step 21']);
  await app.create({ fx_title: 'Any', fx_kind: 2 });
  await app.settle();
  assert.deepEqual(app.log().sort(), ['rule 20', 'rule 21']);
});

// @test-kind security: a condition that cannot be evaluated must refuse the write instead of skipping the step
test('a condition that fails refuses the write', async (t) => {
  const app = await runtime(t, {
    steps: [{ n: 20, stage: 20 }],
    operations: { [key(20)]: { mode: 'placeholder', cases: [{ when: 'fx_kind/any(o:o/id eq 1)', mode: 'handler' }] } },
  });
  await assert.rejects(app.create({ fx_title: 'Any', fx_kind: 3 }), { code: 'LocalPluginCaseFailed' });
  assert.equal(app.store.tableRows('fx_widget').length, 0);
});

test('a multiple message: the steps of each record choose for it, and a step of the message refuses mixed Targets', async (t) => {
  const app = await runtime(t, {
    steps: [
      { n: 20, stage: 20 },
      { n: 24, stage: 40, message: 'CreateMultiple' },
    ],
    operations: { [key(20)]: byKind(), [key(24)]: byKind() },
    rules: [ruleOf(20, ['create']), ruleOf(24, ['create'])],
  });
  const bulk = (...kinds) =>
    app.store.transact(() =>
      executeBulkRecords({
        store: app.store,
        entity: 'fx_widget',
        operation: 'createmultiple',
        targets: kinds.map((fx_kind) =>
          recordToSdkEntity(app.store, 'fx_widget', { fx_title: 'Any', fx_kind }, { allColumns: true, target: true }),
        ),
        identity: ADMIN,
        authorize() {},
      }),
    );
  await bulk(3, 4);
  assert.deepEqual(app.log().sort(), ['step 20', 'step 20', 'step 24']);
  await bulk(1, 2);
  assert.deepEqual(app.log().sort(), ['rule 20', 'rule 20', 'rule 24', 'rule 24']);
  await assert.rejects(bulk(3, 1), { code: 'LocalPluginCaseMixed' });
  assert.deepEqual(app.log(), []);
  // A single Create runs the step of CreateMultiple too.
  await app.create({ fx_title: 'Any', fx_kind: 3 });
  assert.deepEqual(app.log().sort(), ['step 20', 'step 24']);
});

test('UpdateMultiple: the stored value of each row chooses, also for the asynchronous step of the message', async (t) => {
  const app = await runtime(t, {
    steps: [
      { n: 21, stage: 20, message: 'Update' },
      { n: 25, stage: 40, message: 'UpdateMultiple', mode: 1 },
    ],
    operations: { [key(21)]: byKind(), [key(25)]: byKind() },
    rules: [ruleOf(21, ['update']), ruleOf(25, ['update'])],
  });
  const rows = [];
  for (const fx_kind of [3, 4, 1]) rows.push(await app.create({ fx_title: 'Any', fx_kind }));
  const update = async (...targets) => {
    await app.store.transact(() =>
      executeBulkRecords({
        store: app.store,
        entity: 'fx_widget',
        operation: 'updatemultiple',
        targets: targets.map(({ fx_widgetid }) =>
          recordToSdkEntity(app.store, 'fx_widget', { fx_widgetid, fx_title: 'x' }, { allColumns: true, target: true }),
        ),
        identity: ADMIN,
        authorize() {},
      }),
    );
    await app.settle();
    return app.log().sort();
  };
  assert.deepEqual(await update(rows[0], rows[1]), ['step 21', 'step 21', 'step 25']);
  assert.deepEqual(await update(rows[2]), ['rule 21', 'rule 25']);
  // The job of a mixed message fails; the rule ran for the record that the real code leaves out.
  assert.deepEqual(await update(rows[0], rows[2]), ['rule 21', 'rule 25', 'step 21']);
  assert.match((await app.found('PLUGIN_ASYNC_FAILED'))[0].message, /choose different modes/);
});

test('the command line lists the cases, and a mode set there is for every record', async (t) => {
  const app = await runtime(t, { steps: [{ n: 20, stage: 20 }], operations: { [key(20)]: byKind() } });
  const run = async (...args) => {
    let text = '';
    const status = await runOperationsCommand([...args, '--origin', app.url], {
      stdout: { write: (chunk) => (text += chunk) },
      stderr: { write: (chunk) => (text += chunk) },
    });
    assert.equal(status, 0, text);
    return text;
  };
  assert.ok(
    (await run('list')).includes(`${key(20)} by record: case 1 (when ${REAL.when}): handler; otherwise: placeholder`),
  );
  await run('set', key(20), '--mode', 'handler');
  assert.doesNotMatch(await run('list'), /by record/);
  await app.create({ fx_kind: 1 });
  assert.deepEqual(app.log(), ['step 20']);
});

// @test-kind security: findings and traces name the condition and never a value of the record
test('each execution says which case matched, without a value of the record', async (t) => {
  const app = await runtime(t, {
    steps: [{ n: 20, stage: 20 }],
    operations: { [key(20)]: byKind() },
  });
  await app.create({ fx_title: 'Secret title', fx_kind: 3 });
  const [matched] = await app.found('PLUGIN_STEP_CASE');
  assert.deepEqual(matched.stepCase, { case: 1, condition: `when ${REAL.when}`, mode: 'handler' });
  assert.equal(matched.severity, 'info');
  await app.create({ fx_title: 'Secret title', fx_kind: 1 });
  const found = await app.found('PLUGIN_STEP_CASE');
  assert.equal(found.length, 2);
  assert.ok(found.some((entry) => entry.stepCase.case === null && entry.message.startsWith('No case matches')));
  assert.equal((await app.found('PLUGIN_STEP_PLACEHOLDER'))[0].stepCase.mode, 'placeholder');
  assert.doesNotMatch(JSON.stringify(found), /Secret title/);
  const spans = app.store.traces.spans({ kind: 'plugin-step' }).items.map((span) => span.attributes);
  assert.equal(spans[0].case, 1);
  assert.equal(spans[0].caseCondition, `when ${REAL.when}`);
});

test('the administration takes cases, refuses what cannot run and lists them', async (t) => {
  const app = await runtime(t, { steps: [{ n: 20, stage: 20 }], operations: { [key(20)]: byKind() } });
  const patch = async (value) => {
    const response = await fetch(`${app.url}/__sim/api/operations/${encodeURIComponent(key(20))}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify(value),
    });
    return { status: response.status, value: await response.json() };
  };
  const clr = await patch({ mode: 'placeholder', cases: [{ when: 'fx_kind eq 3', mode: 'clr' }] });
  assert.equal(clr.status, 409);
  assert.match(JSON.stringify(clr.value), /cases\[0\]: No explicitly trusted CLR descriptor/);
  assert.equal((await patch({ mode: 'placeholder', cases: [{ when: 'foo(', mode: 'handler' }] })).status, 409);
  const changed = await patch({ mode: 'handler', cases: [{ when: 'fx_kind eq 9', mode: 'disabled' }] });
  assert.equal(changed.status, 200);
  const item = changed.value.items.find((entry) => entry.key === key(20));
  assert.deepEqual(item.cases, [{ case: 1, condition: 'when fx_kind eq 9', mode: 'disabled' }]);
  assert.equal(runningSummary({ instance: {}, operations: [item] }).plugins.steps['by record'], 1);
  await app.create({ fx_kind: 9 });
  await app.create({ fx_kind: 3 });
  assert.deepEqual(app.log(), ['step 20']);
});

test('a case that needs an assembly the step does not have stops the start, as a clr step does', async (t) => {
  await assert.rejects(
    runtime(t, {
      steps: [{ n: 20, stage: 20 }],
      operations: { [key(20)]: { mode: 'placeholder', cases: [{ when: 'fx_kind eq 3', mode: 'clr' }] } },
    }),
    /cases\[0\]: No explicitly trusted CLR descriptor/,
  );
});

test('a start reports unknown columns, cases that never match and rules on another table', async (t) => {
  const app = await runtime(t, {
    steps: [{ n: 20, stage: 20 }],
    operations: {
      [key(20)]: {
        mode: 'placeholder',
        cases: [
          { when: 'fx_sort eq 3', mode: 'handler' },
          { message: 'Update', mode: 'handler' },
        ],
      },
    },
    rules: [{ ...ruleOf(20, ['create']), entity: 'fx_log' }],
  });
  const [unknown] = await app.found('PLUGIN_STEP_CASE_COLUMN_UNKNOWN');
  assert.match(unknown.message, /^Case 1 .* names fx_sort, which fx_widget does not have/);
  assert.match((await app.found('PLUGIN_STEP_CASE_UNREACHABLE'))[0].message, /^Case 2 .* never matches: .* Create/);
  assert.equal((await app.found('PLUGIN_RULE_STEP_CASES_UNUSED'))[0].rule, 'models-20');
});

test('inspect names a step with cases, and what is wrong with them', async () => {
  const plugins = {
    steps: [
      {
        ...{ id: pluginId(20), name: 'Step', typeName: 'Invented.Type', assemblyId: 'a', enabled: true },
        ...{ message: 'Create', entity: 'fx_widget', stage: 20, rank: 1, mode: 0, supportedDeployment: 0 },
        filteringAttributes: [],
      },
    ],
  };
  const metadata = { plugins, diagnostics: [], entities: { fx_widget: { fields: { fx_kind: { type: 'number' } } } } };
  const resolved = await resolvedOperations({
    sources: { metadata, workflows: new Map() },
    runtime: { kind: 'dataverse-api' },
    projectRoot: process.cwd(),
    operations: {
      [key(20)]: {
        mode: 'mock',
        cases: [
          { when: 'fx_sort eq 3', mode: 'placeholder' },
          { when: 'fx_kind eq 3', mode: 'disabled' },
        ],
      },
    },
  });
  assert.deepEqual(resolved.diagnostics, []);
  const found = withStepsNotRun(resolved.sourceFindings([]), resolved.operations);
  assert.deepEqual(
    found.map((entry) => entry.code),
    ['PLUGIN_STEP_CASE_COLUMN_UNKNOWN', 'PLUGIN_STEP_SIMULATED'],
  );
  assert.match(found[1].message, /case 2 \(when fx_kind eq 3\): disabled; otherwise: mock/);
  const [item] = resolved.operations;
  const [runs] = withStepsNotRun([], [{ ...item, configuration: { cases: [REAL] }, cases: [{ case: 1 }] }]);
  assert.equal(runs.code, 'PLUGIN_STEP_BY_RECORD');
  assert.equal(runs.severity, 'info');
});

test('the findings of cases', () => {
  const step = (cases, registration = {}) => ({
    id: 's',
    name: 'Step',
    message: 'Update',
    stage: 20,
    entity: 'x_request',
    configuration: { cases },
    ...registration,
  });
  const columns = () => ({ idColumn: 'x_requestid', names: new Set(['x_requestid', 'x_kind', 'x_parent']) });
  const codes = (...args) =>
    caseFindings([step(...args)], columns).map((entry) => [entry.case, entry.code.replace('PLUGIN_STEP_CASE_', '')]);
  const real = { when: 'x_kind eq 3', mode: 'clr' };
  assert.deepEqual(codes([real, { when: "_x_parent_value eq 'a' or x_parent/id eq 'b'", mode: 'clr' }]), []);
  assert.deepEqual(codes([real, { ...real, mode: 'mock' }]), [[2, 'UNREACHABLE']]);
  assert.deepEqual(codes([{ stage: 40, mode: 'clr' }]), [[1, 'UNREACHABLE']]);
  assert.deepEqual(codes([{ targetHas: ['x_kind'], targetLacks: ['x_kind'], mode: 'clr' }]), [[1, 'UNREACHABLE']]);
  assert.deepEqual(codes([{ targetHas: ['x_kind'], mode: 'clr' }], { message: 'Delete' }), [[1, 'UNREACHABLE']]);
  assert.deepEqual(codes([{ targetHas: ['x_typo'], mode: 'clr' }]), [[1, 'COLUMN_UNKNOWN']]);
  // An export does not name the platform's own columns of a standard table.
  assert.deepEqual(codes([{ when: "name eq 'a'", mode: 'clr' }], { entity: 'account' }), []);
  assert.deepEqual(
    caseRuleFindings([{ id: 'r', entity: 'x_request', pluginSteps: ['s'] }], () => step([real])),
    [],
  );
});

test('the shape of cases is checked', () => {
  const refuse = (cases, message, name = key(20)) =>
    assert.throws(() => validateOperationOverrides({ [name]: { mode: 'placeholder', cases } }), message);
  const real = { when: 'x_kind eq 3', mode: 'clr' };
  validateOperationOverrides({ [key(20)]: { mode: 'placeholder', cases: [real] } });
  refuse([], /1 to 50 cases/);
  refuse(Array(51).fill(real), /1 to 50 cases/);
  refuse([{ mode: 'clr' }], /cases\[0\]: A case needs a condition/);
  refuse([real, { when: 'x_kind eq 4' }], /cases\[1\]: Operation mode must be/);
  refuse([{ ...real, mode: 'exported' }], /cases\[0\]: Plugin steps do not use exported mode/);
  refuse([{ ...real, rule: 'x' }], /cases\[0\]: Unknown case field 'rule'/);
  refuse([{ ...real, message: 'Retrieve' }], /message must be/);
  refuse([{ ...real, stage: 30 }], /stage must be/);
  refuse([{ ...real, targetHas: 'x_kind' }], /targetHas must list/);
  refuse([real], /Unknown operation configuration field 'cases'/, 'cloud-flow:1');
});

const STAMP = `using System; using Microsoft.Xrm.Sdk;
namespace Invented.WidgetRules { public class Validate : IPlugin { public void Execute(IServiceProvider services) {
  var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
  ((Entity)context.InputParameters["Target"])["fx_note"] = "from the real code";
} } }`;

test('the compiled code runs for the records of its case only', { skip: CLR_SKIP }, async (t) => {
  const fixture = await pluginFixture(t, { simulator: false });
  await disableSteps(fixture.solution, 4, 11);
  const app = await originalStepSimulator(
    t,
    fixture,
    {
      version: 1,
      mappings: { fx_widget: MAPPING },
      tables: { fx_widget: [] },
      permissions: [],
      plugins: [
        {
          id: 'models-3',
          entity: 'fx_widget',
          operations: ['create'],
          pluginSteps: [pluginId(3)],
          set: { fx_note: 'from the rule' },
        },
      ],
      settings: { permissionMode: 'enforce' },
    },
    { source: STAMP, evidence: 'Invented' },
  );
  const response = await fetch(`${app.url}/__sim/api/operations/${encodeURIComponent(key(3))}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ mode: 'placeholder', cases: [{ when: 'fx_kind in (3,4)', mode: 'clr' }] }),
  });
  assert.equal(response.status, 200, await response.text());
  const note = async (fx_kind) => (await app.store.create('fx_widget', { fx_kind }, ADMIN)).fx_note;
  assert.equal(await note(3), 'from the real code');
  assert.equal(await note(1), 'from the rule');
  const executed = await findings(app, 'PLUGIN_STEP_CLR_EXECUTED');
  assert.deepEqual(
    executed.map((entry) => entry.stepCase),
    [{ case: 1, condition: 'when fx_kind in (3,4)', mode: 'clr' }],
  );
});
