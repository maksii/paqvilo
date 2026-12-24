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

// @test-kind observation: hosted workflow depth (two captures), scenarios B3a and B3b: a step below a workflow that a request started sees 2 and below its child 3; the run below a plug-in step follows Learn IExecutionContext.Depth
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

const LOOP_MESSAGE =
  'This workflow job was canceled because the workflow that started it included an infinite loop. Correct the workflow logic and try again. For information about workflow logic, see Help.';

// @test-kind observation: hosted workflow depth (two captures), scenario B3d BACKGROUND: 8 jobs at Depth 1, 3, ..., 15; the last ends 3/31 with errorcode -2147204734, retrycount 0 and no postponeuntil
test('a loop of a background workflow and a plug-in runs eight jobs, and the last one fails without a retry', async (t) => {
  const depths = [];
  const { store, create, settle, jobs } = await workflowOrganization(t, loop(depths));
  await create({ x_name: 'start' });
  await settle();
  assert.deepEqual(depths, [2, 4, 6, 8, 10, 12, 14, 16]);
  const ran = jobs(1);
  assert.deepEqual(
    ran.map((job) => job.depth),
    [1, 3, 5, 7, 9, 11, 13, 15],
  );
  assert.deepEqual(
    ran.map((job) => [job.statecode, job.statuscode]),
    [...Array(7).fill([3, 30]), [3, 31]],
  );
  assert.equal(new Set(ran.map((job) => job.correlationid)).size, 1, 'one CorrelationId through the whole chain');
  const { errorcode, retrycount, postponeuntil, friendlymessage, message } = ran.at(-1);
  assert.deepEqual([errorcode, retrycount, postponeuntil, friendlymessage], [-2147204734, 0, null, LOOP_MESSAGE]);
  assert.ok(message.startsWith('Plugin Trace:'));
  assert.ok(
    message.endsWith(
      `Error Message:\r\n\r\nSystem.ServiceModel.FaultException\`1[Microsoft.Xrm.Sdk.OrganizationServiceFault]: ${LOOP_MESSAGE}`,
    ),
  );
  // The refused step rolls its note back: the start and one widget of each succeeded job.
  assert.deepEqual([store.tableRows('x_widget').length, store.tableRows('x_note').length], [8, 7]);
});

// A step on x_note that creates one more note, until a note named `last` at the Depth `at` runs `finish`.
const chain = (at, finish) => ({
  steps: [pluginStep(1, 'Invented.Chain', 'x_note', { stage: 40 })],
  stepHandlers: {
    'Invented.Chain': ({ context, organizationService }) => {
      const service = organizationService(null);
      if (context.Depth < at) service.create('x_note', { x_name: `level ${context.Depth + 1}` });
      else finish?.(service);
    },
  },
});
const atTheLimit = {
  'no call': null,
  'a create': (service) => service.create('x_parent', { x_name: 'one more' }),
  // Hosted: twice below a request; below a background job one capture only.
  'a retrieve': (service) =>
    service.fetch('<fetch><entity name="x_widget"><attribute name="x_name"/></entity></fetch>'),
};

// @test-kind observation: hosted workflow depth, scenario B3d LIMIT: Depth 12 runs and 13 is refused in a synchronous chain, 16 and 17 inside a background job (two captures; the Retrieve inside a job is seen in one)
test('one more request at the highest Depth is refused, with or without a step on it', async (t) => {
  for (const [name, finish] of Object.entries(atTheLimit)) {
    const direct = await workflowOrganization(t, chain(12, finish));
    const answer = await direct.request('POST', '/x_notes', { x_name: 'level 1' });
    assert.equal(answer.status, finish ? 400 : 204, `${name} at Depth 12`);
    if (finish) assert.equal(answer.json.error.code, '0x80044182');
    assert.equal(direct.notes().length, finish ? 0 : 12);

    const workflows = [workflow(1, note('level 2'), { triggeroncreate: true })];
    const inJob = await workflowOrganization(t, { workflows, ...chain(16, finish) });
    await inJob.create({ x_name: 'start' });
    await inJob.settle();
    assert.equal(inJob.jobs(1)[0].statuscode, finish ? 31 : 30, `${name} at Depth 16 inside a job`);
    assert.equal(inJob.notes().length, finish ? 0 : 15);
    // The limit of the job does not reach a later request.
    if (finish) assert.equal((await inJob.request('POST', '/x_notes', { x_name: 'level 1' })).status, 400);
  }
});

// @test-kind observation: hosted workflow depth (two captures): an asynchronous step on a request's Create runs at 1, a step on its own write at 2
test('an asynchronous step runs at Depth 1, and a step on its own write at Depth 2', async (t) => {
  const seen = [];
  const { create, settle } = await workflowOrganization(t, {
    steps: [
      pluginStep(1, 'Invented.Later', 'x_widget', { stage: 40, mode: 1 }),
      pluginStep(2, 'Invented.Step', 'x_note', { stage: 20 }),
    ],
    stepHandlers: {
      'Invented.Later': ({ context, organizationService }) => {
        seen.push(['asynchronous', context.Depth]);
        organizationService(null).create('x_note', { x_name: 'below' });
      },
      'Invented.Step': ({ context }) => void seen.push(['step', context.Depth]),
    },
  });
  await create({ x_name: 'row' });
  await settle();
  assert.deepEqual(seen, [
    ['asynchronous', 1],
    ['step', 2],
  ]);
});

// @test-kind unproven: local model of what the captures do not show: an on-demand run ends a loop as a triggered one, and an asynchronous step that a job queues above Depth 12 runs, but its own requests keep the limit of 12
test('an on-demand run ends a loop as a triggered one, and an asynchronous step above Depth 12 still runs', async (t) => {
  const seen = [];
  const { store, create, send, settle, jobs } = await workflowOrganization(t, {
    workflows: [workflow(1, note('level 2'), { ondemand: true })],
    ...chain(16, (service) => service.create('x_parent', { x_name: 'one more' })),
  });
  const id = await create({ x_name: 'row' });
  await send('POST', `/workflows(${workflowId(1)})/Microsoft.Dynamics.CRM.ExecuteWorkflow`, { EntityId: id });
  await settle();
  const [job] = jobs(1);
  assert.deepEqual([job.statecode, job.statuscode, job.errorcode, job.depth], [3, 31, -2147204734, 1]);
  assert.deepEqual([job.friendlymessage, job.message.startsWith('Plugin Trace:')], [LOOP_MESSAGE, true]);
  assert.deepEqual(store.tableRows('x_note'), []);

  const { steps, stepHandlers } = chain(14);
  const deep = await workflowOrganization(t, {
    workflows: [workflow(1, note('level 2'), { triggeroncreate: true })],
    steps: [...steps, pluginStep(2, 'Invented.Later', 'x_note', { stage: 40, mode: 1 })],
    stepHandlers: { ...stepHandlers, 'Invented.Later': ({ context }) => void seen.push(context.Depth) },
  });
  await deep.create({ x_name: 'start' });
  await deep.settle();
  assert.deepEqual(
    seen.sort((a, b) => a - b),
    Array.from({ length: 13 }, (_, n) => n + 2),
  );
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

const solutionWorkflow = (n, name, table, mode, steps, flags = '<TriggerOnCreate>1</TriggerOnCreate>') => ({
  [`solution/Workflows/${name}.xaml`]: workflow(n, steps).xaml,
  [`solution/Workflows/${name}.xaml.data.xml`]: `<Workflow WorkflowId="{${workflowId(n)}}" Name="${name}"><XamlFileName>/Workflows/${name}.xaml</XamlFileName><Type>1</Type><Category>0</Category><Mode>${mode}</Mode><Scope>4</Scope><RunAs>1</RunAs>${flags}<PrimaryEntity>${table}</PrimaryEntity><StateCode>1</StateCode><StatusCode>2</StatusCode></Workflow>`,
});
// Two C# steps: one writes its Depth on the new task, one creates an account.
async function waitUntil(done) {
  for (const deadline = Date.now() + 20_000; !done(); await new Promise((resolve) => setTimeout(resolve, 10)))
    assert.ok(Date.now() < deadline, 'the expected state was not reached');
}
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

// @test-kind observation: hosted workflow depth (two captures), scenario B3d REAL-TIME: the sixth cycle answers 400 0x80040265 with the loop text, everything is rolled back, and six processsession rows (1/6) stay
test(
  'a loop of a real-time workflow and a compiled plug-in refuses the request and keeps a session of each run',
  { skip: CLR_SKIP },
  async (t) => {
    const log = '<TriggerOnCreate>1</TriggerOnCreate><SyncWorkflowLogOnFailure>1</SyncWorkflowLogOnFailure>';
    const { app, call } = await clrSolution(t, {
      types: ['Stamp', 'CreateAccount'],
      source: CLR_STEPS,
      steps: [{ n: 51, type: 'CreateAccount', entity: 'task', stage: 40 }],
      files: solutionWorkflow(1, 'RealTime', 'account', 1, noteOn('task', 'cycle'), log),
    });
    const refused = await call('POST', 'accounts', { name: 'start' });
    assert.equal(refused.status, 400);
    const { error } = await refused.json();
    assert.deepEqual([error.code, error.message], ['0x80040265', LOOP_MESSAGE]);
    const rows = (table) => app.store.tableRows(table).length;
    assert.deepEqual([rows('task'), rows('account'), rows('asyncoperation')], [0, 0, 0]);
    await waitUntil(() => rows('processsession') === 6);
    for (const session of app.store.tableRows('processsession'))
      assert.deepEqual([session.statecode, session.statuscode, session.comments], [1, 6, LOOP_MESSAGE]);
  },
);

// Writes what the step or activity sees: the Depth, message, mode and CorrelationId, and the chain of a step's parents.
const CLR_CONTEXTS = `
  public class Stamp : Step {
    protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
      var text = ctx.Depth + "|" + ctx.CorrelationId;
      for (var parent = ctx.ParentContext; parent != null; parent = parent.ParentContext)
        text += "|" + parent.MessageName + " " + parent.PrimaryEntityName + " " + parent.Stage + " at " + parent.Depth;
      ((Entity)ctx.InputParameters["Target"])["description"] = text;
    }
  }
  public sealed class Report : System.Activities.CodeActivity {
    public System.Activities.InArgument<string> Label { get; set; }
    protected override void Execute(System.Activities.CodeActivityContext context) {
      var ctx = context.GetExtension<Microsoft.Xrm.Sdk.Workflow.IWorkflowContext>();
      var service = context.GetExtension<IOrganizationServiceFactory>().CreateOrganizationService(ctx.UserId);
      var row = new Entity("phonecall");
      row["subject"] = Label.Get(context);
      row["description"] = ctx.Depth + "|" + ctx.CorrelationId + "|" + ctx.MessageName + "|" + ctx.Mode;
      service.Create(row);
    }
  }`;
const labelled = (label, ...children) =>
  literal('String', label, 'label') +
  `<mxswa:ActivityReference AssemblyQualifiedName="Contoso.Plugins.Report, Contoso.Plugins, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null" DisplayName="Report"><mxswa:ActivityReference.Arguments><InArgument x:TypeArguments="x:String" x:Key="Label">[DirectCast(label, System.String)]</InArgument></mxswa:ActivityReference.Arguments></mxswa:ActivityReference>` +
  noteOn('task', label) +
  children.map((n) => startChild(n).replace('x_widget', 'account')).join('');

// @test-kind observation: hosted workflow depth (two captures), scenarios B3a to B3c: Depth, MessageName, CorrelationId and ParentContext of activities, jobs and steps, and the answers of ExecuteWorkflow
test('activities, jobs and steps of a workflow chain see the recorded contexts', { skip: CLR_SKIP }, async (t) => {
  const child = '<Subprocess>1</Subprocess>',
    onDemand = '<OnDemand>1</OnDemand>';
  const { app, call } = await clrSolution(t, {
    types: ['Stamp', 'Report'],
    references: [...workflowAssemblies(), 'System.Activities.dll', 'System.Xaml.dll'],
    source: CLR_CONTEXTS,
    steps: [{ n: 50, type: 'Stamp', entity: 'task', stage: 20 }],
    files: {
      ...solutionWorkflow(1, 'Background', 'account', 0, labelled('background', 3, 4)),
      ...solutionWorkflow(2, 'RealTime', 'account', 1, labelled('real-time', 5, 6)),
      ...solutionWorkflow(3, 'BackgroundBackground', 'account', 0, labelled('background > background'), child),
      ...solutionWorkflow(4, 'BackgroundRealTime', 'account', 1, labelled('background > real-time'), child),
      ...solutionWorkflow(5, 'RealTimeRealTime', 'account', 1, labelled('real-time > real-time'), child),
      ...solutionWorkflow(6, 'RealTimeBackground', 'account', 0, labelled('real-time > background'), child),
      ...solutionWorkflow(7, 'OnDemand', 'account', 0, labelled('on demand'), onDemand),
      ...solutionWorkflow(8, 'OnDemandRealTime', 'account', 1, labelled('on demand real-time'), onDemand),
    },
  });
  const { store } = app;
  // What the runs since the last call wrote, by label: [activity Depth, message, mode, step Depth, step parents], and the
  // CorrelationIds of all of them.
  const written = () => {
    const correlations = new Set();
    const steps = new Map();
    for (const { subject, description } of store.tableRows('task').splice(0)) {
      const [depth, correlation, ...parents] = description.split('|');
      correlations.add(correlation);
      steps.set(subject, [depth, parents]);
    }
    const runs = {};
    for (const { subject, description } of store.tableRows('phonecall').splice(0)) {
      const [depth, correlation, message, mode] = description.split('|');
      correlations.add(correlation);
      runs[subject] = [depth, message, mode, ...steps.get(subject)].flat().join(', ');
    }
    return { runs, correlations: [...correlations] };
  };
  const own = (depth) => `Create task 30 at ${depth}`;
  const above = (depth) => `${own(depth)}, Create account 40 at ${depth}, Create account 30 at ${depth}`;

  assert.equal((await call('POST', 'accounts', { name: 'row' })).status, 204);
  await settleCommittedWork(store, []);
  const { runs, correlations } = written();
  assert.deepEqual(runs, {
    background: `1, Create, 1, 2, ${own(2)}`,
    'background > background': `2, ExecuteWorkflow, 1, 3, ${own(3)}`,
    'background > real-time': `2, ExecuteWorkflow, 0, 3, ${own(3)}`,
    'real-time': `1, Create, 0, 2, ${above(2)}`,
    'real-time > real-time': `2, ExecuteWorkflow, 0, 3, ${above(3)}`,
    'real-time > background': `2, ExecuteWorkflow, 1, 3, ${own(3)}`,
  });
  assert.equal(correlations.length, 1);
  const jobs = () => store.tableRows('asyncoperation').map((job) => [job.name, job.depth, job.correlationid]);
  assert.deepEqual(jobs().sort(), [
    ['Background', 1, correlations[0]],
    ['BackgroundBackground', 2, correlations[0]],
    ['RealTimeBackground', 2, correlations[0]],
  ]);

  store.tableRows('asyncoperation').splice(0);
  const EntityId = store.tableRows('account')[0].accountid;
  const execute = (n) =>
    call('POST', `workflows(${workflowId(n)})/Microsoft.Dynamics.CRM.ExecuteWorkflow`, { EntityId });
  const started = await execute(7);
  assert.equal(started.status, 200);
  assert.match((await started.json()).asyncoperationid, /^[0-9a-f-]{36}$/);
  await settleCommittedWork(store, []);
  await waitUntil(() => store.tableRows('asyncoperation')[0].statecode === 3);
  const demanded = written();
  assert.deepEqual(demanded.runs, { 'on demand': `1, ExecuteWorkflow, 1, 2, ${own(2)}` });
  assert.deepEqual(jobs(), [['OnDemand', 1, demanded.correlations[0]]]);
  assert.equal(demanded.correlations.length, 1);

  const realtime = await execute(8);
  assert.deepEqual([realtime.status, await realtime.text()], [204, '']);
  assert.equal(written().runs['on demand real-time'].startsWith('1, ExecuteWorkflow, 0, 2, '), true);
  assert.equal(jobs().length, 1);
});

// @test-kind compatibility: Learn "Understand the execution context" (IWorkflowContext implements IExecutionContext) and IExecutionContext.Depth; hosted workflow depth has the activity of a run that a request started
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
