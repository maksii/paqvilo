// The Depth that plug-ins see below classic workflow runs. Schemas, names and ids are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { write } from './support/designer-steps.mjs';
import {
  literal,
  note,
  pluginStep,
  postpone,
  startChild,
  workflow,
  workflowId,
  workflowOrganization,
} from './support/workflow-organization.mjs';
import { settleCommittedWork } from '../lib/committed-work.mjs';
import { workflowAssemblies } from '../lib/clr-workflow-assemblies.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { clrSolution } from './support/clr-solution.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';

// Records the Depth of every note that is created, by its name.
const recorder =
  (depths) =>
  ({ target, context }) => {
    (depths[target.x_name] ??= []).push(context.Depth);
  };
// A step that creates a row of the standard table `table` with the subject `text`.
const noteOn = (table, text) => literal('String', text, 'text') + write('Create', table, 'subject', 'text');
const createBeside = (store, table, name) =>
  store.sdkMutation(() => store.createRecord(table, { x_name: name }, { admin: true }));

// @test-kind observation: hosted F2 state 0, s0a and s0b (workflow.json execute:realtime): the operation of a real-time workflow that a request started has Depth 2
test("a plug-in step on a real-time workflow's write sees Depth 2", async (t) => {
  const depths = {};
  const { create } = await workflowOrganization(t, {
    workflows: [workflow(1, note('real-time'), { mode: 1, triggeroncreate: true })],
    steps: [pluginStep(1, 'Invented.Depth', 'x_note')],
    stepHandlers: { 'Invented.Depth': recorder(depths) },
  });
  await create({ x_name: 'direct' }, 'x_notes');
  await create({ x_name: 'trigger' });
  await create({ x_name: 'direct' }, 'x_notes');
  assert.deepEqual(depths, { direct: [1, 1], 'real-time': [2] });
});

// @test-kind compatibility: Learn IExecutionContext.Depth ("Every time a running plug-in or Workflow issues a message request to the Web services that triggers another plug-in or Workflow to execute, the Depth property value of the execution context is increased"); the background and child values are not recorded
test('each workflow run and each plug-in below it adds one to the Depth', async (t) => {
  const depths = {};
  const organization = await workflowOrganization(t, {
    workflows: [
      workflow(1, note('background') + startChild(3) + startChild(4), { triggeroncreate: true }),
      workflow(2, note('real-time') + startChild(3), { mode: 1, triggeroncreate: true }),
      workflow(3, note('real-time child'), { mode: 1, subprocess: true }),
      workflow(4, note('background child'), { subprocess: true }),
      workflow(5, null, { mode: 1, triggeroncreate: true }),
    ],
    handlers: new Map([[workflowId(5), ({ api: { store } }) => void createBeside(store, 'x_note', 'handler')]]),
    steps: [
      pluginStep(1, 'Invented.Depth', 'x_note'),
      pluginStep(2, 'Invented.AsyncDepth', 'x_note', { stage: 40, mode: 1 }),
      pluginStep(3, 'Invented.CreateWidget', 'x_parent', { stage: 40 }),
    ],
    stepHandlers: {
      'Invented.Depth': recorder(depths),
      'Invented.AsyncDepth': () => {},
      'Invented.CreateWidget': ({ organizationService }) =>
        void organizationService(null).create('x_widget', { x_name: 'by step' }),
    },
  });
  const { create, settle, store } = organization;
  await create({ x_name: 'trigger' });
  await settle();
  assert.deepEqual(depths, {
    'real-time': [2],
    'real-time child': [3, 3],
    handler: [2],
    background: [2],
    'background child': [3],
  });
  const jobDepths = store
    .tableRows('asyncoperation')
    .filter((row) => row.operationtype === 1)
    .map((row) => row.depth);
  assert.deepEqual(
    jobDepths.sort(),
    [2, 2, 2, 3, 3, 3],
    'asynchronous steps keep the depth of the write that queued them',
  );

  // Below a plug-in step, a background run starts one deeper.
  for (const name of Object.keys(depths)) delete depths[name];
  await create({ x_name: 'parent' }, 'x_parents');
  await settle();
  assert.deepEqual([depths.background, depths['background child']], [[3], [4]]);
});

// @test-kind observation: hosted F2 state 0, s0a and s0b (workflow.json execute:realtime): Depth 2 below a real-time workflow, so a step that ends at a Depth above 1 does nothing there
test('a step that ends at a Depth above 1 runs for a direct create and not below a real-time workflow', async (t) => {
  const { create, notes } = await workflowOrganization(t, {
    workflows: [workflow(1, note('real-time'), { mode: 1, triggeroncreate: true })],
    steps: [pluginStep(1, 'Invented.Guarded', 'x_note')],
    stepHandlers: {
      'Invented.Guarded': ({ target, context }) =>
        context.Depth > 1 ? undefined : { target: { x_name: `${target.x_name} (stamped)` } },
    },
  });
  await create({ x_name: 'direct' }, 'x_notes');
  await create({ x_name: 'trigger' });
  assert.deepEqual(notes(), ['direct (stamped)', 'real-time']);
});

// A workflow that creates a note and a plug-in step that creates the next widget from it.
const loop = (depths) => ({
  workflows: [workflow(1, note('cycle'), { triggeroncreate: true })],
  steps: [pluginStep(1, 'Invented.Loop', 'x_note', { stage: 40 })],
  stepHandlers: {
    'Invented.Loop': ({ context, organizationService }) => {
      depths.push(context.Depth);
      organizationService(null).create('x_widget', { x_name: 'next' });
    },
  },
});

// @test-kind compatibility: Learn IExecutionContext.Depth (each request of a running plug-in or workflow is one deeper, and the platform ends the loop at its maximum); the job state after the fault is the recorded one of any failing step
test('a loop of a background workflow and a plug-in raises the Depth on each cycle and stops at the limit', async (t) => {
  const depths = [];
  const { create, settle, jobs } = await workflowOrganization(t, loop(depths));
  await create({ x_name: 'start' });
  await settle();
  assert.deepEqual(depths, [2, 4, 6, 8, 10, 12]);
  assert.deepEqual(
    jobs(1).map((job) => job.statuscode),
    [30, 30, 30, 30, 30, 30, 10],
    'the write whose plug-in step would pass Depth 12 fails the step of the workflow, which suspends the job',
  );
  assert.match(jobs(1).at(-1).friendlymessage, /included an infinite loop/);
});

// @test-kind unproven: local model of a run that waits: it continues at the Depth it started with, also after a restart
test('a run that waited, and an on-demand run, write at the Depth they started with', async (t) => {
  const clock = fixedClock(Date.parse('2026-03-02T09:00:00.000Z'));
  const depths = {};
  const options = {
    clock,
    workflows: [
      workflow(1, postpone('2026-03-02T09:05:00Z') + note('waited'), { triggeroncreate: true }),
      workflow(2, note('on demand') + postpone('2026-03-02T09:05:00Z') + note('later'), { ondemand: true }),
    ],
    steps: [
      pluginStep(1, 'Invented.Depth', 'x_note'),
      pluginStep(2, 'Invented.CreateWidget', 'x_parent', { stage: 40 }),
    ],
    stepHandlers: {
      'Invented.Depth': recorder(depths),
      'Invented.CreateWidget': ({ organizationService }) =>
        void organizationService(null).create('x_widget', { x_name: 'by step' }),
    },
  };
  const first = await workflowOrganization(t, options);
  await first.create({ x_name: 'parent' }, 'x_parents');
  const [{ x_widgetid: id }] = first.store.tableRows('x_widget');
  await first.send('POST', `/workflows(${workflowId(2)})/Microsoft.Dynamics.CRM.ExecuteWorkflow`, { EntityId: id });
  await first.settle();
  assert.deepEqual(depths, { 'on demand': [2] });
  const second = await workflowOrganization(t, { ...options, state: first.store.snapshot() });
  clock.advance(6 * 60_000);
  await second.create({ x_name: 'direct' }, 'x_notes');
  await second.settle();
  assert.deepEqual(depths, { 'on demand': [2], direct: [1], waited: [3], later: [2] });
});

// @test-kind contract: a failed run leaves the Depth of the next request as it was
test('a failed real-time run does not change the Depth of later requests', async (t) => {
  const depths = {};
  const { create, request } = await workflowOrganization(t, {
    workflows: [workflow(1, null, { mode: 1, triggeroncreate: true })],
    handlers: new Map([
      [
        workflowId(1),
        ({ api: { store } }) => {
          createBeside(store, 'x_note', 'before the failure');
          throw new Error('Invented failure');
        },
      ],
    ]),
    steps: [pluginStep(1, 'Invented.Depth', 'x_note')],
    stepHandlers: { 'Invented.Depth': recorder(depths) },
  });
  assert.equal((await request('POST', '/x_widgets', { x_name: 'trigger' })).status, 400);
  await create({ x_name: 'direct' }, 'x_notes');
  assert.deepEqual(depths, { 'before the failure': [2], direct: [1] });
});

const solutionWorkflow = (n, name, table, mode, steps) => ({
  [`solution/Workflows/${name}.xaml`]: workflow(n, steps).xaml,
  [`solution/Workflows/${name}.xaml.data.xml`]: `<Workflow WorkflowId="{${workflowId(n)}}" Name="${name}"><XamlFileName>/Workflows/${name}.xaml</XamlFileName><Type>1</Type><Category>0</Category><Mode>${mode}</Mode><Scope>4</Scope><RunAs>1</RunAs><TriggerOnCreate>1</TriggerOnCreate><PrimaryEntity>${table}</PrimaryEntity><StateCode>1</StateCode><StatusCode>2</StatusCode></Workflow>`,
});
// Two C# steps: one writes its Depth on the new task, one creates an account.
const CLR_STEPS = `
  public class Stamp : Step {
    protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
      ((Entity)ctx.InputParameters["Target"])["description"] = ctx.Depth.ToString();
    }
  }
  public class CreateAccount : Step {
    protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
      var account = new Entity("account"); account["name"] = "by plug-in"; svc.Create(account);
    }
  }`;
const CLR_REGISTRATIONS = [
  { n: 50, type: 'Stamp', entity: 'task', stage: 20 },
  { n: 51, type: 'CreateAccount', entity: 'contact', stage: 40 },
];
// Creates a row and answers the tasks that its workflows wrote, as [subject, Depth], and removes them.
async function tasksAfter({ app, call }, set, body) {
  const answer = await call('POST', set, body);
  assert.equal(answer.status, 204, await answer.text());
  await settleCommittedWork(app.store, []);
  return app.store
    .tableRows('task')
    .splice(0)
    .map((row) => [row.subject, row.description])
    .sort();
}

// @test-kind compatibility: Learn IExecutionContext.Depth (each request of a running plug-in or workflow is one deeper); hosted F2 state 0, s0a and s0b, is the run that a request starts
test('compiled plug-ins above and below a workflow see its Depth', { skip: CLR_SKIP }, async (t) => {
  const solution = await clrSolution(t, {
    types: ['Stamp', 'CreateAccount'],
    source: CLR_STEPS,
    steps: CLR_REGISTRATIONS,
    files: {
      ...solutionWorkflow(1, 'RealTime', 'account', 1, noteOn('task', 'real-time')),
      ...solutionWorkflow(2, 'Background', 'account', 0, noteOn('task', 'background')),
    },
  });
  const at = (depth) => [
    ['background', depth],
    ['real-time', depth],
  ];
  assert.deepEqual(await tasksAfter(solution, 'accounts', { name: 'direct' }), at('2'));
  assert.deepEqual(await tasksAfter(solution, 'contacts', { lastname: 'nested' }), at('3'));
});

// @test-kind compatibility: Learn IExecutionContext.Depth and "Best practices for real-time workflow processes" (an infinite loop fails with the message below); the Depth where a mixed loop ends is the recorded one of plug-ins
test(
  'a loop of a real-time workflow and a compiled plug-in refuses the request at the limit',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, call } = await clrSolution(t, {
      types: ['Stamp', 'CreateAccount'],
      source: CLR_STEPS,
      steps: [{ n: 51, type: 'CreateAccount', entity: 'task', stage: 40 }],
      files: solutionWorkflow(1, 'RealTime', 'account', 1, noteOn('task', 'cycle')),
    });
    const refused = await call('POST', 'accounts', { name: 'start' });
    assert.equal(refused.status, 400);
    const { error } = await refused.json();
    assert.equal(error.code, '0x80044182');
    assert.match(error.message, /included an infinite loop/);
    assert.deepEqual([app.store.tableRows('task').length, app.store.tableRows('account').length], [0, 0]);
  },
);

// @test-kind compatibility: Learn "Understand the execution context" (IWorkflowContext implements IExecutionContext) and IExecutionContext.Depth; the values of an activity are not recorded
test(
  'a custom workflow activity runs at the Depth of its workflow and writes one deeper',
  { skip: CLR_SKIP },
  async (t) => {
    const activity = `<mxswa:ActivityReference AssemblyQualifiedName="Contoso.Plugins.Report, Contoso.Plugins, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null" DisplayName="Report" />`;
    const solution = await clrSolution(t, {
      types: ['Stamp', 'CreateAccount', 'Report'],
      references: [...workflowAssemblies(), 'System.Activities.dll', 'System.Xaml.dll'],
      source: `${CLR_STEPS}
  public sealed class Report : System.Activities.CodeActivity {
    protected override void Execute(System.Activities.CodeActivityContext context) {
      var workflow = context.GetExtension<Microsoft.Xrm.Sdk.Workflow.IWorkflowContext>();
      var service = context.GetExtension<IOrganizationServiceFactory>().CreateOrganizationService(workflow.UserId);
      var task = new Entity("task"); task["subject"] = "activity at " + workflow.Depth; service.Create(task);
    }
  }`,
      steps: CLR_REGISTRATIONS,
      files: {
        ...solutionWorkflow(1, 'RealTime', 'account', 1, activity),
        ...solutionWorkflow(2, 'Background', 'account', 0, activity),
      },
    });
    const twice = (depth) => Array(2).fill([`activity at ${depth}`, String(depth + 1)]);
    assert.deepEqual(await tasksAfter(solution, 'accounts', { name: 'direct' }), twice(1));
    assert.deepEqual(await tasksAfter(solution, 'contacts', { lastname: 'nested' }), twice(2));
  },
);
