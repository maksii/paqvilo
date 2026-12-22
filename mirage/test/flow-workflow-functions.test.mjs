// @test-kind contract: Paqvilo's designed local model of the documented decode, union, workflow() and result() expression functions and of the trigger concurrency and disabled static result settings (mirage/docs/operations.md), on invented flows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createScheduler, fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createHostFlowRuns } from '../lib/flow-runs.mjs';
import {
  executeFlowDefinition,
  inspectFlowDefinition,
  inspectFlowExpression,
  inspectFlowTrigger,
  resolveFlowValue,
  runTrackedFlow,
} from '../lib/flow-runtime.mjs';

const value = (expression) =>
  resolveFlowValue(expression, { input: {}, variables: {}, parameters: {}, results: {}, items: [] });
const invalid = (expression) =>
  assert.throws(
    () => value(expression),
    (error) => error.status === 400 && error.code === 'LocalFlowExpression',
    expression,
  );
const button = (actions) => ({ triggers: { manual: { type: 'Request', kind: 'Button' } }, actions });
const START = Date.parse('2026-01-01T00:00:00.000Z');

test('base64ToString and decodeBase64 decode base64 text as UTF-8 and refuse invalid base64', () => {
  assert.equal(value("@base64ToString('aGVsbG8=')"), 'hello');
  assert.equal(value("@decodeBase64('aGVsbG8=')"), 'hello');
  assert.equal(value("@{base64ToString('w6l0w6k=')}"), 'été');
  assert.equal(value("@base64ToString('')"), '');
  invalid("@base64ToString('a$b=')");
  invalid("@decodeBase64('aGVsbG8')");
  invalid('@base64ToString(12)');
});

// @test-kind observation: three runs of a connection-less probe flow in one hosted Power Automate environment, compared by hand: decodeUriComponent answered 'a b c' for 'a+b%20c', '100%' for '100%', U+FFFD followed by '%A' for '%E0%A4%A' and U+FFFD for '%FF', all Succeeded, and failed for a null and for a number argument.
test('decodeUriComponent decodes escape sequences, keeps malformed ones and refuses a non-string', () => {
  assert.equal(value("@decodeUriComponent('https%3A%2F%2Fcontoso.com')"), 'https://contoso.com');
  assert.equal(value("@decodeUriComponent('a%20b%C3%A9')"), 'a bé');
  assert.equal(value("@decodeUriComponent('a+b%20c')"), 'a b c');
  assert.equal(value("@decodeUriComponent('100%')"), '100%');
  assert.equal(value("@decodeUriComponent('%E0%A4%A')"), '�%A');
  assert.equal(value("@decodeUriComponent('%FF')"), '�');
  invalid('@decodeUriComponent(null)');
  invalid('@decodeUriComponent(5)');
});

// @test-kind observation: three runs of a connection-less probe flow in one hosted Power Automate environment, compared by hand: union of two arrays holding the same object with another key order answered the one item with the key order of the last array ({"b":2,"a":1}); arrays answered their distinct items in order of first appearance, objects merged with the later value winning, and an array with an object, a null argument and two strings failed. The position of a replaced item among several was not measured.
test('union keeps the first position and the last instance of equal array items and merges objects with the later value winning', () => {
  assert.equal(
    JSON.stringify(
      value('@union(json(\'[{"a":1,"b":2},"x"]\'), createArray(\'y\'), createArray(json(\'{"b":2,"a":1}\')))'),
    ),
    '[{"b":2,"a":1},"x","y"]',
  );
  assert.deepEqual(value('@union(createArray(1, 2, 3), createArray(1, 2, 10, 101))'), [1, 2, 3, 10, 101]);
  assert.deepEqual(value('@union(json(\'[{"a":1},{"a":1},true]\'), json(\'[{"a":1},1,"x"]\'), createArray(\'x\'))'), [
    { a: 1 },
    true,
    1,
    'x',
  ]);
  assert.deepEqual(value('@union(json(\'{"a":1,"b":2}\'), json(\'{"b":3,"c":4}\'))'), { a: 1, b: 3, c: 4 });
  invalid('@union(createArray(1), json(\'{"a":1}\'))');
  invalid('@union(createArray(1), null)');
  invalid("@union('ab', 'cd')");
});

// @test-kind unproven: the local model holds a JSON number as one value, so an integer and a float literal of the same value are one union item; a hosted flow answered three items (integer 1, float 1.0, string '1') for this expression, and the local answer has two
test('union treats an integer and a float of the same value as one item and keeps a string apart', () => {
  assert.deepEqual(value("@union(createArray(1), createArray(1.0, '1'))"), [1, '1']);
});

test('the new functions are known to the expression inspection', () => {
  for (const source of [
    "@base64ToString('aGVsbG8=')",
    "@decodeBase64('aGVsbG8=')",
    "@decodeUriComponent('a')",
    '@union(createArray(1), createArray(2), createArray(3))',
    "@workflow()?['tags']?['flowDisplayName']",
    "@result('Try')",
  ])
    assert.equal(inspectFlowExpression(source).supported, true, source);
  assert.equal(inspectFlowExpression('@union(createArray(1))').supported, false);
  assert.equal(inspectFlowExpression("@workflow('x')").supported, false);
  assert.equal(inspectFlowExpression('@result()').supported, false);
});

// A tracked run through the run store, with one invented connector operation.
async function setup(t, definition) {
  const clock = fixedClock(START);
  const store = await new DataStore({ state: emptyState(), clock, ids: sequentialIds() }).init();
  const scheduler = createScheduler({ clock, manual: true });
  ownedFixture(t).add(() => scheduler.close());
  const pack = {
    id: 'wf-pack',
    connectors: {
      'shared_wf-5fapi': {
        operations: {
          Op: async () => {
            clock.advance(250);
            return { statusCode: 200, body: { secret: 'invented-secret-output' } };
          },
        },
      },
    },
  };
  const connectors = createConnectorRuntime({ store, scheduler, clock, packs: [pack] });
  const FLOW = '{AAAAAAAA-1111-4222-8333-000000000001}';
  const flow = { definition, mode: 'exported', connectors };
  const runs = createHostFlowRuns({
    store,
    clock,
    scheduler,
    approvals: connectors.approvals,
    flowOf: () => flow,
  });
  runs.attach({});
  ownedFixture(t).add(() => runs.close());
  return {
    store,
    clock,
    runs,
    start: () =>
      runTrackedFlow({
        runs,
        processId: FLOW,
        name: 'Invented display name',
        trigger: 'Test',
        definition,
        input: {},
        store,
        connectors,
      }),
  };
}
const op = (runAfter = {}, extra = {}) => ({
  type: 'OpenApiConnection',
  runAfter,
  inputs: { host: { apiId: '/providers/Microsoft.PowerApps/apis/shared_wf-5fapi', operationId: 'Op' }, parameters: {} },
  ...extra,
});

// @test-kind observation: three runs of a connection-less probe flow in one hosted Power Automate environment, compared by hand: workflow() answered name = a flow resource GUID that is not the Dataverse workflowid, tags.logicAppName = that name, tags.xrmWorkflowId = the workflowid, tags.environmentName = the environment id, run.name = the run id (the same in every action of a run, another one in each run) and run.id = a resource path ending in run.name. Locally name stays the process id (a Solution export carries no flow resource id), and the id, location and run id formats stay local values.
test('workflow() answers the flow id, display name, local environment and current run id', async (t) => {
  const definition = button({
    First: { type: 'Compose', inputs: "@workflow()?['run']" },
    Reply: {
      type: 'Response',
      runAfter: { First: ['Succeeded'] },
      inputs: {
        statusCode: 200,
        body: {
          first: "@outputs('First')",
          workflow: '@workflow()',
          link: "@{concat('https://make.powerautomate.com/environments/', workflow()?['tags']?['environmentName'], '/flows/', workflow()?['name'], '/runs/', workflow()?['run']?['name'])}",
        },
      },
    },
  });
  const { store, start } = await setup(t, definition);
  const answer = await start();
  const runId = store.state.tables.flowrun[0].flowrunid;
  const environment = store.state.dataverse?.environmentId ?? 'local';
  const id = 'aaaaaaaa-1111-4222-8333-000000000001';
  assert.deepEqual(answer.body.workflow, {
    id: '/workflows/' + id,
    name: id,
    type: 'Microsoft.Logic/workflows',
    location: 'local',
    run: { id: '/workflows/' + id + '/runs/' + runId, name: runId, type: 'Microsoft.Logic/workflows/runs' },
    tags: {
      flowDisplayName: 'Invented display name',
      environmentName: environment,
      logicAppName: id,
      xrmWorkflowId: id,
    },
  });
  assert.deepEqual(answer.body.first, answer.body.workflow.run, 'every action of one run reads the same run');
  assert.equal(
    answer.body.link,
    'https://make.powerautomate.com/environments/' + environment + '/flows/' + id + '/runs/' + runId,
  );
  const again = await start();
  assert.notEqual(again.body.workflow.run.name, runId, 'another run has another run id');
  // An untracked run without a flow identity has no flow name, and still one run id for the whole run.
  const bare = () =>
    executeFlowDefinition({
      definition: button({
        One: { type: 'Compose', inputs: '@workflow()' },
        Two: { type: 'Compose', runAfter: { One: ['Succeeded'] }, inputs: "@workflow()?['run']" },
      }),
      input: {},
      store,
      context: { background: true },
    }).actions;
  const { One, Two } = bare();
  assert.equal(One.outputs.name, null);
  assert.equal(One.outputs.tags.xrmWorkflowId, null);
  assert.match(One.outputs.run.name, /^[\da-f-]{36}$/);
  assert.equal(One.outputs.run.id, '/workflows//runs/' + One.outputs.run.name);
  assert.deepEqual(Two.outputs, One.outputs.run);
  assert.notEqual(bare().One.outputs.run.name, One.outputs.run.name);
});

const tryCatch = (catchActions) =>
  button({
    Try: {
      type: 'Scope',
      actions: {
        Ok: { type: 'Compose', inputs: 'fine' },
        Bad: { type: 'Compose', runAfter: { Ok: ['Succeeded'] }, inputs: '@div(1, 0)' },
        Never: { type: 'Compose', runAfter: { Bad: ['Succeeded'] }, inputs: 'never' },
        Branch: {
          type: 'If',
          runAfter: { Ok: ['Succeeded'] },
          expression: { equals: [1, 1] },
          actions: { Inner: { type: 'Compose', inputs: 'nested' } },
        },
      },
    },
    Catch: { type: 'Scope', runAfter: { Try: ['Failed', 'TimedOut'] }, actions: catchActions },
  });

// @test-kind observation: three runs of a connection-less probe flow in one hosted Power Automate environment, compared by hand: result() of a scope answered a succeeded Compose with code OK and its outputs; a Compose whose int() expression failed with status Failed, code BadRequest, error code InvalidTemplate and no outputs; and the Compose after it, skipped by runAfter, with code ActionSkipped, error code ActionConditionFailed, the skip message asserted here and no outputs; every entry carried clientTrackingId = workflow().run.name. The message around the reason is the one hosted flows gave on 2026-12-22; the reason is the local one, and the division failure here stands for the measured conversion failure.
test('result() answers the direct children of a completed Scope for a Catch scope to filter', () => {
  const definition = tryCatch({
    Failures: {
      type: 'Query',
      inputs: { from: "@result('Try')", where: "@equals(item()?['status'], 'Failed')" },
    },
    Message: {
      type: 'Compose',
      runAfter: { Failures: ['Succeeded'] },
      inputs: "@first(body('Failures'))?['error']?['message']",
    },
    All: { type: 'Compose', inputs: "@result('Try')" },
    Run: { type: 'Compose', inputs: "@workflow()?['run']?['name']" },
  });
  const store = new DataStore({ state: emptyState(), clock: fixedClock(START), ids: sequentialIds() });
  // The Catch scope handles the failure, so the run succeeds and answers its actions.
  const run = executeFlowDefinition({ definition, input: {}, store, context: { background: true } });
  assert.equal(run.status, 'Succeeded');
  const all = run.actions.All.outputs;
  const time = new Date(START).toISOString().replace('Z', '0000Z');
  assert.deepEqual(
    all.map((item) => item.name),
    ['Ok', 'Bad', 'Never', 'Branch'],
  );
  assert.deepEqual(all[0], {
    name: 'Ok',
    outputs: 'fine',
    startTime: time,
    endTime: time,
    status: 'Succeeded',
    code: 'OK',
    clientTrackingId: run.actions.Run.outputs,
  });
  assert.equal(typeof all[0].clientTrackingId, 'string');
  assert.deepEqual(all[1], {
    name: 'Bad',
    startTime: time,
    endTime: time,
    clientTrackingId: run.actions.Run.outputs,
    code: 'BadRequest',
    status: 'Failed',
    error: {
      code: 'InvalidTemplate',
      message:
        "Unable to process template language expressions in action 'Bad' inputs at line '0' and column '0': 'Division by zero.'.",
    },
  });
  assert.deepEqual(all[2], {
    name: 'Never',
    startTime: time,
    endTime: time,
    clientTrackingId: run.actions.Run.outputs,
    code: 'ActionSkipped',
    status: 'Skipped',
    error: {
      code: 'ActionConditionFailed',
      message:
        "The execution of template action 'Never' is skipped: the 'runAfter' condition for action 'Bad' is not satisfied. Expected status values 'Succeeded' and actual value 'Failed'.",
    },
  });
  assert.equal(all[3].status, 'Succeeded');
  assert.ok(!all.some((item) => item.name === 'Inner'), 'only direct children');
  assert.deepEqual(
    run.actions.Failures.outputs.body.map((item) => item.name),
    ['Bad'],
  );
  assert.match(run.actions.Message.outputs, /Division by zero/);
});
test('result() refuses an unknown or unfinished scope, an Until and a loop without a turn', () => {
  const store = new DataStore({ state: emptyState(), clock: fixedClock(START), ids: sequentialIds() });
  const run = (actions) =>
    executeFlowDefinition({ definition: button(actions), input: {}, store, context: { background: true } });
  const failure = (actions, name) => {
    const outputs = run({
      ...actions,
      After: { type: 'Compose', runAfter: { [name]: ['Failed'] }, inputs: 'caught' },
    }).actions;
    return outputs[name].error;
  };
  assert.equal(failure({ Read: { type: 'Compose', inputs: "@result('Missing')" } }, 'Read').code, 'InvalidTemplate');
  const inner = run({
    Try: { type: 'Scope', actions: { Self: { type: 'Compose', inputs: "@result('Try')" } } },
    After: { type: 'Compose', runAfter: { Try: ['Failed'] }, inputs: 'caught' },
  }).actions;
  assert.equal(inner.Self.error.code, 'InvalidTemplate');
  const each = { Each: { type: 'Compose', inputs: 1 } };
  for (const [Loop, reason] of [
    [{ type: 'Until', expression: '@true', limit: { count: 1 }, actions: each }, /Until action is not approximated/],
    [{ type: 'Foreach', foreach: "@json('[]')", actions: each }, /took no turn is not approximated/],
  ]) {
    const { Read } = run({
      Loop,
      Read: { type: 'Compose', runAfter: { Loop: ['Succeeded'] }, inputs: "@result('Loop')" },
      After: { type: 'Compose', runAfter: { Read: ['Failed'] }, inputs: 'caught' },
    }).actions;
    assert.equal(Read.error.code, 'LocalFlowUnsupported');
    assert.match(Read.error.message, reason);
  }
});

// @test-kind observation: a hosted Power Automate environment, recorded 2026-12-22 as the replay case flow-definition/upstream-property-case#loop, answered one entry for each action directly in the loop, whose outputs hold the result of that action in the one turn it took. The order of several turns, the nested loop and the skipped action follow that shape and are not recorded.
test('result() of a Foreach lists the turns of each action directly in it', () => {
  const store = new DataStore({ state: emptyState(), clock: fixedClock(START), ids: sequentialIds() });
  const loops = (runtimeConfiguration) =>
    executeFlowDefinition({
      definition: button({
        Loop: {
          type: 'Foreach',
          foreach: '@createArray(2, 0, 1)',
          ...(runtimeConfiguration ? { runtimeConfiguration } : {}),
          actions: {
            Divide: { type: 'Compose', inputs: "@div(4, items('Loop'))" },
            Next: { type: 'Compose', runAfter: { Divide: ['Succeeded'] }, inputs: "@outputs('Divide')" },
            Inner: {
              type: 'Foreach',
              foreach: "@createArray('a', 'b')",
              actions: { Name: { type: 'Compose', inputs: "@concat(items('Inner'), items('Loop'))" } },
            },
            Names: { type: 'Compose', runAfter: { Inner: ['Succeeded'] }, inputs: "@result('Inner')" },
          },
        },
        Read: { type: 'Compose', runAfter: { Loop: ['Failed'] }, inputs: "@result('Loop')" },
      }),
      input: {},
      store,
      context: { background: true },
    }).actions.Read.outputs;
  for (const settings of [undefined, { concurrency: { repetitions: 3 } }]) {
    const all = loops(settings);
    assert.deepEqual(
      all.map((entry) => [Object.keys(entry).join(), entry.name]),
      ['Divide', 'Next', 'Inner', 'Names'].map((name) => ['name,outputs', name]),
    );
    const [divide, next, , names] = all.map((entry) => entry.outputs);
    assert.deepEqual(
      divide.map(({ name, status, outputs, error }) => [name, status, outputs, error?.code]),
      [
        ['Divide', 'Succeeded', 2, undefined],
        ['Divide', 'Failed', undefined, 'InvalidTemplate'],
        ['Divide', 'Succeeded', 4, undefined],
      ],
    );
    assert.deepEqual(
      next.map(({ status, code }) => [status, code]),
      [
        ['Succeeded', 'OK'],
        ['Skipped', 'ActionSkipped'],
        ['Succeeded', 'OK'],
      ],
    );
    assert.deepEqual(
      names.map(({ outputs: [{ outputs }] }) => outputs.map((turn) => turn.outputs)),
      [
        ['a2', 'b2'],
        ['a0', 'b0'],
        ['a1', 'b1'],
      ],
    );
  }
});

test('result() omits the outputs of a secure action and keeps its timestamps across a resume', async (t) => {
  const definition = button({
    Try: {
      type: 'Scope',
      actions: {
        Note: { type: 'Compose', inputs: 'plain' },
        Call: op({ Note: ['Succeeded'] }, { runtimeConfiguration: { secureData: { properties: ['outputs'] } } }),
      },
    },
    Pause: {
      type: 'Wait',
      runAfter: { Try: ['Succeeded'] },
      inputs: { interval: { count: 1, unit: 'Minute' } },
    },
    Reply: {
      type: 'Response',
      runAfter: { Pause: ['Succeeded'] },
      inputs: { statusCode: 200, body: "@result('Try')" },
    },
  });
  const { store, clock, runs, start } = await setup(t, definition);
  const first = await start();
  assert.equal(first.status, 'Waiting');
  clock.advance(3600000);
  const resumed = await runs.resumeRun(first.runId, { status: 'Succeeded', outputs: {} });
  const t0 = new Date(START).toISOString().replace('Z', '0000Z'),
    t1 = new Date(START + 250).toISOString().replace('Z', '0000Z');
  assert.deepEqual(
    resumed.body.map(({ name, startTime, endTime, status }) => ({ name, startTime, endTime, status })),
    [
      { name: 'Note', startTime: t0, endTime: t0, status: 'Succeeded' },
      { name: 'Call', startTime: t0, endTime: t1, status: 'Succeeded' },
    ],
  );
  assert.equal(resumed.body[0].outputs, 'plain');
  assert.ok(!Object.hasOwn(resumed.body[1], 'outputs'));
  assert.ok(!Object.hasOwn(resumed.body[1], 'inputs'));
  assert.ok(!JSON.stringify(store.state.simulator).includes('invented-secret-output'));
});

const rowDefinition = (trigger = {}) => ({
  triggers: {
    row: {
      type: 'OpenApiConnectionWebhook',
      inputs: {
        host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'SubscribeWebhookTrigger' },
        parameters: {
          'subscriptionRequest/message': 1,
          'subscriptionRequest/entityname': 'widget',
          'subscriptionRequest/scope': 4,
        },
      },
      ...trigger,
    },
  },
  actions: { Note: { type: 'Compose', inputs: 1 } },
});

test('a row trigger accepts a concurrency runs limit, since committed-event runs execute one at a time', () => {
  for (const runs of [1, 25, 100])
    assert.deepEqual(
      inspectFlowTrigger(rowDefinition({ runtimeConfiguration: { concurrency: { runs } } })).errors,
      [],
      String(runs),
    );
  for (const setting of [
    { concurrency: { runs: 0 } },
    { concurrency: { runs: 101 } },
    { concurrency: { runs: 1.5 } },
    { concurrency: { runs: 1, maximumWaitingRuns: 10 } },
    { concurrency: { maximumWaitingRuns: 10 } },
    { concurrency: { runs: 1 }, staticResult: { staticResultOptions: 'Disabled', name: 'X0' } },
    {},
  ])
    assert.match(
      inspectFlowTrigger(rowDefinition({ runtimeConfiguration: setting })).errors.join(' '),
      /Unsupported source trigger setting: runtimeConfiguration/,
      JSON.stringify(setting),
    );
  // The Request trigger keeps refusing it: its runs start on demand, concurrently.
  const request = button({ Note: { type: 'Compose', inputs: 1 } });
  request.triggers.manual.runtimeConfiguration = { concurrency: { runs: 1 } };
  assert.equal(inspectFlowTrigger(request).supported, false);
});

// @test-kind observation: a hosted Power Automate environment, recorded 2026-12-22 as the replay case flow-definition/upstream-property-case#child:http-secured-trigger, ran a flow whose HTTP request trigger secures its outputs. The refused settings are Mirage's own limit: they are not recorded.
test('an HTTP request trigger accepts secured outputs and no other secured data', () => {
  const errors = (kind, runtimeConfiguration) =>
    inspectFlowTrigger({
      triggers: { manual: { type: 'Request', kind, inputs: { schema: {} }, runtimeConfiguration } },
      actions: { Note: { type: 'Compose', inputs: 1 } },
    }).errors;
  const secured = (...properties) => ({ secureData: { properties } });
  assert.deepEqual(errors('Http', secured('outputs')), []);
  for (const [kind, setting] of [
    ['Http', secured('inputs')],
    ['Http', secured('inputs', 'outputs')],
    ['Http', { ...secured('outputs'), concurrency: { runs: 1 } }],
    ['Button', secured('outputs')],
  ])
    assert.match(
      errors(kind, setting).join(' '),
      /Unsupported source trigger setting: runtimeConfiguration/,
      kind + JSON.stringify(setting),
    );
});

test('an action accepts a Disabled static result and still runs; an Enabled one stays refused', () => {
  const disabled = { staticResult: { staticResultOptions: 'Disabled', name: 'Note0' } };
  const definition = button({
    Note: { type: 'Compose', inputs: 'ran', runtimeConfiguration: disabled },
    Call: {
      type: 'OpenApiConnection',
      runAfter: { Note: ['Succeeded'] },
      inputs: {
        host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'ListRecords' },
        parameters: { entityName: 'widgets' },
      },
      runtimeConfiguration: {
        staticResult: { staticResultOptions: 'Disabled', name: 'Call0' },
        secureData: { properties: ['outputs'] },
      },
    },
    Loop: {
      type: 'Foreach',
      foreach: '@createArray(1)',
      runAfter: { Note: ['Succeeded'] },
      runtimeConfiguration: { ...disabled, concurrency: { repetitions: 1 } },
      actions: {},
    },
  });
  const contract = inspectFlowDefinition(definition, {});
  assert.deepEqual(
    contract.errors.filter((e) => /setting/.test(e)),
    [],
  );
  const store = new DataStore({ state: emptyState(), clock: fixedClock(START), ids: sequentialIds() });
  const run = executeFlowDefinition({
    definition: button({ Note: definition.actions.Note }),
    input: {},
    store,
    context: { background: true },
  });
  assert.equal(run.actions.Note.outputs, 'ran');
  for (const runtimeConfiguration of [
    { staticResult: { staticResultOptions: 'Enabled', name: 'Note0' } },
    { staticResult: { name: 'Note0' } },
    { staticResult: { staticResultOptions: 'Disabled', name: 'Note0', extra: true } },
    { staticResult: { staticResultOptions: 'Disabled', name: 'Note0' }, paginationPolicy: { minimumItemCount: 5 } },
  ])
    assert.match(
      inspectFlowDefinition(button({ Note: { type: 'Compose', inputs: 1, runtimeConfiguration } }), {}).errors.join(
        ' ',
      ),
      /Unsupported action setting Note\/runtimeConfiguration/,
      JSON.stringify(runtimeConfiguration),
    );
});
