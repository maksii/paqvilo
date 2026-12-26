// @test-kind contract: Paqvilo's own flow expression diagnostics (400 for bad data, 501 for unimplemented functions)
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inspectFlowDefinition,
  inspectFlowExpression,
  resolveFlowValue,
  executeFlowDefinition,
  evaluateFlowTriggerConditions,
  runTrackedFlow,
  inspectFlowTrigger,
} from '../lib/flow-runtime.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createHostFlowRuns } from '../lib/flow-runs.mjs';
import { runExportedCloudFlow } from '../lib/exported-operations.mjs';
import { stringifyExactJson } from '../lib/exact-numeric.mjs';

const state = () => ({ input: {}, variables: {}, parameters: {}, results: {}, items: [] });
const definition = (conditions) => ({
  triggers: { request: { type: 'Request', kind: 'Http', conditions } },
  actions: { Reply: { type: 'Response', inputs: { body: 'accepted' } } },
});

test('pure expression diagnostics validate syntax, known functions and arity without evaluating dynamic inputs', () => {
  for (const expression of [
    "@contains(triggerBody()?['unknown'], 'x')",
    "StArTsWiTh('A','a')",
    "@substring('abc', 1)",
    "@ticks(parameters('captured'))",
  ])
    assert.deepEqual(inspectFlowExpression(expression), { supported: true, diagnostics: [] });
  for (const [expression, pattern] of [
    ["@concat('x',)", /argument is missing/],
    ['@unknownProvider()', /Unsupported local flow function/],
    ["@endsWith('x')", /argument count/],
    ['@createArray()', /argument count/],
    ['@coalesce()', /argument count/],
    ['@constructor()', /Unsupported|Unsafe/],
    [null, /must be a string/],
    ['@triggerBody()' + '.x'.repeat(6000), /nesting/],
  ]) {
    const result = inspectFlowExpression(expression);
    assert.equal(result.supported, false);
    assert.match(result.diagnostics[0].message, pattern);
    assert.equal(result.diagnostics[0].code, 'LocalFlowUnsupported');
  }
});

test('a function that no local run can answer is refused by its marker, and a failure with other wording is not refused', () => {
  const [diagnostic] = inspectFlowExpression('@unknownProvider()').diagnostics;
  assert.equal(diagnostic.unsupportedFunction, 'unknownProvider');
  assert.deepEqual(Object.keys(diagnostic), ['code', 'message']);
  const refused = inspectFlowDefinition(
    flowWithAction('Loop', { type: 'Foreach', foreach: '@listCallbackUrl()', actions: {} }),
  );
  assert.equal(refused.supported, false);
  assert.match(
    refused.errors.join('\n'),
    /Unsupported expression in Loop: Unsupported local flow function: listCallbackUrl/,
  );
  for (const inputs of ["@concat('x',)", "@endsWith('x')"])
    assert.equal(inspectFlowDefinition(flowWithAction('Compose', { type: 'Compose', inputs })).supported, true, inputs);
});

test('ticks retains seven fractional digits and the exact .NET epoch across the supported UTC ISO range', () => {
  const ticks = (value) => resolveFlowValue(`@ticks('${value}')`, state());
  for (const [value, expected] of [
    ['0001-01-01T00:00:00Z', '0'],
    ['0001-01-01T00:00:00.0000001Z', '1'],
    ['1970-01-01T00:00:00Z', '621355968000000000'],
    ['1970-01-01T00:00:00.1234567Z', '621355968001234567'],
    ['9999-12-31T23:59:59.9999999Z', '3155378975999999999'],
  ])
    assert.equal(stringifyExactJson(ticks(value)), expected);
  assert.equal(
    resolveFlowValue("@sub(ticks('2026-01-01T00:00:00.0000002Z'), ticks('2026-01-01T00:00:00.0000001Z'))", state()),
    1,
  );
  assert.equal(resolveFlowValue("@div(ticks('0001-01-01T00:00:00.0000003Z'),2)", state()), 1);
  assert.equal(
    resolveFlowValue("@greater(ticks('2024-02-29T00:00:00Z'),ticks('2024-02-28T23:59:59.9999999Z'))", state()),
    true,
  );
});

test('ticks rejects normalized calendar overflows and explicitly refuses unevidenced non-UTC formats', () => {
  for (const value of [
    '0000-01-01T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '1900-02-29T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-01-01T24:00:00Z',
  ])
    assert.throws(
      () => resolveFlowValue(`@ticks('${value}')`, state()),
      (error) => error.code === 'LocalFlowExpression',
    );
  for (const value of [
    '2026-01-01',
    '2026-01-01T00:00:00',
    '2026-01-01T00:00:00+00:00',
    '2026-01-01T00:00:00.12345678Z',
  ])
    assert.throws(
      () => resolveFlowValue(`@ticks('${value}')`, state()),
      (error) => error.code === 'LocalFlowUnsupported',
    );
  assert.throws(() => resolveFlowValue('@ticks(0)', state()), /UTC ISO/);
});

// The unknown function, the condition that fails and the one that is a text: recorded on hosted flows, 2026-12-23, two runs.
test('all trigger conditions must be boolean true; malformed or unsupported conditions are never silently false', () => {
  const accepted = definition([{ expression: "@equals(triggerBody()?['enabled'],true)" }, { expression: '@true' }]);
  assert.equal(inspectFlowTrigger(accepted).supported, true);
  assert.equal(evaluateFlowTriggerConditions(accepted, { input: { enabled: true } }), true);
  assert.equal(evaluateFlowTriggerConditions(accepted, { input: { enabled: false } }), false);
  for (const conditions of [
    null,
    ['@true'],
    [{ expression: 'true' }],
    [{ expression: '@listCallbackUrl()' }],
    [{ expression: '@{true}' }],
    [{ expression: '@true', extra: true }],
    Array(101).fill({ expression: '@true' }),
  ])
    assert.equal(inspectFlowTrigger(definition(conditions)).supported, false);
  assert.throws(
    () =>
      evaluateFlowTriggerConditions(
        definition([{ expression: '@false' }, { expression: "@triggerBody()['missing']" }]),
        { input: {} },
      ),
    /property 'missing' doesn't exist, available properties are ''/,
  );
  assert.equal(evaluateFlowTriggerConditions(definition([{ expression: "@'true'" }]), { input: {} }), false);
  const unknown = definition([{ expression: '@unknown()' }]);
  assert.equal(inspectFlowTrigger(unknown).supported, true);
  assert.throws(() => evaluateFlowTriggerConditions(unknown, { input: {} }), {
    code: 'InvalidTemplate',
    message:
      "The template language expression evaluation failed: 'The template function 'unknown' is not defined or not valid.'.",
  });
});

test('false conditions create no tracked run, action response, provider call or identity callback', async () => {
  let starts = 0,
    callbacks = 0,
    wrapped = 0;
  const d = definition([{ expression: '@false' }]);
  const result = await runTrackedFlow({
    runs: {
      start: () => {
        starts++;
        throw Error('must not start');
      },
    },
    processId: 'invented',
    definition: d,
    input: {},
    onRun: () => callbacks++,
    wrap: () => wrapped++,
  });
  assert.deepEqual(result, { status: 'Skipped', reason: 'TriggerConditionFalse' });
  assert.deepEqual([starts, callbacks, wrapped], [0, 0, 0]);
  assert.deepEqual(executeFlowDefinition({ definition: d, input: {} }), result);
  d.triggers.request.conditions = [{ expression: "@equals('a')" }];
  await assert.rejects(runTrackedFlow({ runs: { start: () => starts++ }, definition: d, input: {} }), /argument count/);
  assert.equal(starts, 0);
});

test('whole flow date comparisons distinguish adjacent ticks and preserve exact response JSON', async () => {
  const d = definition([
    { expression: "@greater(ticks(triggerBody()['instant']),ticks('2026-01-01T00:00:00.0000001Z'))" },
  ]);
  d.actions.Reply.inputs.body = "@ticks(triggerBody()['instant'])";
  const response = await executeFlowDefinition({ definition: d, input: { instant: '2026-01-01T00:00:00.0000002Z' } });
  assert.equal(response.status, 200);
  assert.equal(stringifyExactJson(response.body), '639028224000000002');
  assert.equal(
    executeFlowDefinition({ definition: d, input: { instant: '2026-01-01T00:00:00.0000001Z' } }).status,
    'Skipped',
  );
});

test('Power Pages condition false remains a valid HTTP acknowledgement with and without tracked history', async (t) => {
  for (const tracked of [false, true]) {
    const store = await new DataStore({ state: emptyState() }).init();
    const runs = tracked ? createHostFlowRuns({ store }) : null;
    if (runs) {
      runs.attach({ store });
      ownedFixture(t).add(() => runs.close());
    }
    const id = '10000000-0000-4000-8000-000000000001';
    const d = definition([{ expression: '@false' }]);
    d.triggers.request.kind = 'powerpages';
    const result = await runExportedCloudFlow({
      record: { processId: id },
      workflows: new Map([[id, { definition: { properties: { definition: d } } }]]),
      store,
      input: {},
    });
    assert.deepEqual(result, { status: 202, body: { status: 'Skipped', reason: 'TriggerConditionFalse' } });
    assert.equal(runs?.list().length ?? 0, 0);
  }
});

test('argument type errors answer 400 LocalFlowExpression, and unimplemented or empty-delimiter cases stay 501', () => {
  for (const source of [
    'and(1,true)',
    'not(1)',
    'if(1,1,2)',
    "length(json('{}'))",
    "contains(1,'a')",
    'toLower(null)',
    "replace(1,'a','b')",
  ])
    assert.throws(
      () => resolveFlowValue('@' + source, state()),
      (error) => error.status === 400 && error.code === 'LocalFlowExpression',
      source,
    );
  assert.throws(
    () => resolveFlowValue("@split('a','')", state()),
    (error) => error.status === 501 && error.code === 'LocalFlowUnsupported',
  );
});

// @test-kind observation: a hosted Power Automate environment, recorded 2026-12-22 as the replay cases flow-definition/upstream-property-case#alone:property and #alone:getProperty, ran a flow whose Compose calls a function that the language does not have and failed only that action, with the error code and message asserted here. The code BadRequest of an action whose expression failed was recorded 2026-12-23, two runs. The other places of the name in an action's inputs follow that rule, and the warning is Mirage's own.
test('a function that the language does not have fails only its action and is named in a warning', () => {
  const definition = {
    triggers: { manual: { type: 'Request', kind: 'Button' } },
    actions: {
      Whole: { type: 'Compose', inputs: "@property(triggerBody(), 'a')" },
      Text: {
        type: 'Compose',
        runAfter: { Whole: ['Failed'] },
        inputs: "Stamp @{concat('x', InventedFunction('yyyy'))}",
      },
      Sum: { type: 'Compose', runAfter: { Text: ['Failed'] }, inputs: '@add(1, inventedNumber())' },
      After: { type: 'Compose', runAfter: { Sum: ['Failed'] }, inputs: 'caught' },
    },
  };
  const { supported, errors, warnings } = inspectFlowDefinition(definition);
  assert.deepEqual([supported, errors], [true, []]);
  assert.deepEqual(
    warnings.map(({ code, severity, actions }) => ({ code, severity, actions })),
    [{ code: 'FLOW_FUNCTION_UNKNOWN', severity: 'warning', actions: ['Whole', 'Text', 'Sum'] }],
  );
  assert.match(warnings[0].message, /property \(Whole\), InventedFunction \(Text\), inventedNumber \(Sum\)/);
  const { status, actions } = executeFlowDefinition({ definition, input: { a: 1 }, context: { background: true } });
  assert.equal(status, 'Succeeded');
  for (const [action, name] of [
    ['Whole', 'property'],
    ['Text', 'InventedFunction'],
    ['Sum', 'inventedNumber'],
  ]) {
    assert.deepEqual(actions[action], {
      status: 'Failed',
      code: 'BadRequest',
      error: {
        code: 'InvalidTemplate',
        message: `Unable to process template language expressions in action '${action}' inputs at line '0' and column '0': 'The template function '${name}' is not defined or not valid.'.`,
      },
    });
    const mocked = inspectFlowDefinition(definition, { [action]: { mode: 'mock' } });
    assert.ok(!mocked.warnings[0].actions.includes(action));
  }
});

// In the inputs of an action a missing action name refuses the flow, and listCallbackUrl() only fails the action (recorded on
// hosted flows, 2026-12-24, two runs).
test('the flow contract reports an unsupported function in any expression of an unmocked action', () => {
  const unsupported = {
    inputs: { type: 'Compose', inputs: '@body()' },
    interpolated: { type: 'Compose', inputs: 'Call @{body()}' },
    conditionObject: {
      type: 'If',
      expression: { equals: ['@listCallbackUrl()', '2026'] },
      actions: { Reply: { type: 'Response', inputs: { body: 'ok' } } },
    },
    foreach: { type: 'Foreach', foreach: '@listCallbackUrl()', actions: {} },
    select: {
      type: 'Select',
      inputs: { from: '@createArray(1)', select: { value: '@body()' } },
    },
  };
  for (const [name, action] of Object.entries(unsupported)) {
    const d = flowWithAction(name, action);
    const inspected = inspectFlowDefinition(d);
    assert.equal(inspected.supported, false, name);
    assert.match(
      inspected.errors.join('\n'),
      new RegExp(`Unsupported expression in ${name}: .*(listCallbackUrl|'body' must have)`),
      name,
    );
    assert.equal(inspectFlowDefinition(d, { [name]: { mode: 'mock' } }).supported, true, name);
    assert.equal(inspectFlowDefinition(d, { [name]: { mode: 'disabled' } }).supported, true, name);
  }
  const escaped = flowWithAction('escaped', {
    type: 'Compose',
    inputs: "Use @@{formatDateTime(utcNow(),'yyyy')} as text",
  });
  assert.equal(inspectFlowDefinition(escaped).supported, true);
});

function flowWithAction(name, action) {
  return {
    triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object', properties: {} } } } },
    actions: { [name]: action },
  };
}
