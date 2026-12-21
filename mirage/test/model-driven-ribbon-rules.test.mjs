// @test-kind unproven: invented classic command exports exercise the local rule model without a native recording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createFormClientRuntime, evaluateRibbonRules } from '../lib/model-driven/client-runtime.mjs';
import { parseRibbonCommands } from '../lib/model-driven/solution.mjs';

const primary = '<CrmParameter Value="PrimaryControl"/>';
const script = '$webresource:x_/commands.js';
function parse({ parameters = primary, rule = 'CustomRule', kind = 'EnableRule', extra = '' } = {}) {
  return parseRibbonCommands(`<RibbonDiffXml>
    <Button Id="x.Form.Review" Command="x.Review"/>
    <CommandDefinition Id="x.Review">
      <${kind}s><${kind} Id="x.Check"/></${kind}s>
      <Actions><JavaScriptFunction Library="${script}" FunctionName="Demo.go">${parameters}</JavaScriptFunction></Actions>
    </CommandDefinition>
    <RuleDefinitions><${kind}s><${kind} Id="x.Check">
      <FormStateRule State="Existing"/>
      <${rule} Library="${script}" FunctionName="Demo.check" ${extra}>${parameters}</${rule}>
    </${kind}></${kind}s></RuleDefinitions>
  </RibbonDiffXml>`)[0];
}

function fixture(Demo, extras = {}) {
  const selected = new Set(['b']);
  return createFormClientRuntime({
    table: { entity: 'x_item', fields: {}, idColumn: 'itemid', nameColumn: 'label' },
    record: { itemid: 'a' },
    form: {},
    controlNames: () => [],
    extensions: {
      trusted: true,
      resources: [{ name: 'x_/commands.js', type: 'script', url: '/_apps/resources/ribbon-test.js' }],
    },
    environment: {
      location: { origin: 'http://127.0.0.1:1234', href: 'http://127.0.0.1:1234/main.aspx' },
      document: { createElement: () => ({}), head: { append: (node) => node.onload() } },
    },
    scope: { Demo },
    ribbonGrid: () => ({
      rows: [
        { itemid: 'a', label: 'First' },
        { itemid: 'b', label: 'Second' },
      ],
      selected,
    }),
    ...extras,
  });
}

test('exported placement keeps custom rules off unrelated pages and excludes hidden buttons', () => {
  const commands = parseRibbonCommands(`<RibbonDiffXml><CustomActions>
    <CustomAction Location="Mscrm.HomepageGrid.x_item.MainTab.Actions.Controls._children">
      <CommandUIDefinition><Button Id="x.Form.Shared" Command="x.Run"/></CommandUIDefinition>
    </CustomAction>
    <CustomAction Location="Mscrm.SubGrid.x_item.MainTab.Actions.Controls._children">
      <CommandUIDefinition><Button Id="x.Other" Command="x.Run"/></CommandUIDefinition>
    </CustomAction>
    <CustomAction Location="Mscrm.Form.x_item.MainTab.Actions.Controls._children">
      <CommandUIDefinition><Button Id="x.Hidden" Command="x.Run"/></CommandUIDefinition>
    </CustomAction>
    <HideCustomAction Location="x.Hidden" HideActionId="x.Hide"/>
  </CustomActions></RibbonDiffXml>`);
  assert.deepEqual(
    commands.map(({ id, locations }) => [id, locations]),
    [
      ['x.Form.Shared', ['grid']],
      ['x.Other', []],
    ],
  );
});

test('a custom enable clause requires a supported handler, parameters and matching built-in rules', () => {
  const command = parse();
  assert.equal(command.supported, true);
  assert.equal(evaluateRibbonRules(command.enableRules, { existing: true }), false);
  const pending = [];
  assert.equal(evaluateRibbonRules(command.enableRules, { existing: false }, pending), false);
  assert.deepEqual(pending, []);
  assert.equal(evaluateRibbonRules(command.enableRules, { existing: true }, pending), true);
  assert.equal(pending[0].library, script);
  assert.equal(pending[0].functionName, 'Demo.check');
  assert.deepEqual(pending[0].parameters, [{ kind: 'crm', value: 'PrimaryControl' }]);
  assert.equal(parse({ kind: 'DisplayRule' }).supported, false);
  assert.equal(parse({ rule: 'OtherRule' }).supported, false);
  assert.equal(parse({ parameters: '<CrmParameter Value="Unsupported"/>' }).supported, false);
});

test('custom rules and actions use the same typed arguments and selection context', async () => {
  const calls = [];
  const take = (...args) => {
    calls.push(args);
    return false;
  };
  const runtime = fixture({ check: take, go: take });
  const command = parse({
    extra: 'InvertResult="true"',
    parameters: `${primary}<StringParameter Value="review"/><IntParameter Value="3"/>
      <BoolParameter Value="1"/><DecimalParameter Value="1.25"/><CrmParameter Value="FirstPrimaryItemId"/>
      <CrmParameter Value="SelectedEntityTypeName"/><CrmParameter Value="SelectedControlSelectedItemIds"/>
      <CrmParameter Value="SelectedControlSelectedItemReferences"/><CrmParameter Value="SelectedControlAllItemCount"/>
      <CrmParameter Value="SelectedControlUnselectedItemIds"/><CrmParameter Value="SelectedControl"/>`,
  });
  const results = [];
  const clauses = [command.enableRules[0].clauses[1]];
  await runtime.evaluateRibbon([{ clauses, update: (enabled) => results.push(enabled) }], ['b']);
  await runtime.command(command, ['b']);
  assert.deepEqual(results, [true]);
  assert.equal(calls.length, 2);
  for (const args of calls) {
    assert.equal(args[0], runtime.formContext);
    assert.deepEqual(args.slice(1, -1), [
      'review',
      3,
      true,
      1.25,
      'a',
      'x_item',
      ['b'],
      [{ Id: 'b', Name: 'Second', TypeName: 'x_item' }],
      2,
      ['a'],
    ]);
    assert.equal(args.at(-1).getGrid().getSelectedRows().get(0).data.entity.getPrimaryAttributeValue(), 'Second');
  }
  assert.equal(calls[0].at(-1), calls[1].at(-1));
});

test('a pending rule does not delay its siblings, expires at ten seconds and cannot override a refresh', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  const later = Promise.withResolvers();
  const check = parse().enableRules[0].clauses[1];
  const results = [];
  const entry = (name, ...clauses) => ({
    clauses,
    update: (enabled, reason, hidden) => results.push([name, enabled, reason, hidden]),
  });
  const outcome = [pending.promise, true, later.promise, false];
  const runtime = fixture({ check: () => outcome.shift() });
  await runtime.evaluateRibbon([entry('slow', check), entry('fast', check)]);
  await setImmediate();
  assert.deepEqual(results, [['fast', true, undefined, false]]);
  t.mock.timers.tick(9999);
  await setImmediate();
  assert.equal(results.length, 1);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(results[1], ['slow', false, 'The exported enable rule timed out.', true]);
  await runtime.evaluateRibbon([entry('stale', check)]);
  await runtime.evaluateRibbon([entry('fresh', check)]);
  later.resolve(true);
  pending.reject(new Error('late failure'));
  await setImmediate();
  assert.deepEqual(results.slice(2), [['fresh', false, undefined, true]]);
});

test('combined rules wait for pending results even when another callback throws synchronously', async () => {
  const pending = Promise.withResolvers();
  const runtime = fixture({
    check: () => pending.promise,
    fail: () => {
      throw new Error('unavailable');
    },
  });
  const check = parse().enableRules[0].clauses[1];
  const answers = [];
  await runtime.evaluateRibbon([
    {
      clauses: [check, { ...check, functionName: 'Demo.fail' }],
      update: (...result) => answers.push(result),
    },
  ]);
  await setImmediate();
  assert.deepEqual(answers, []);
  pending.resolve(true);
  await setImmediate();
  assert.deepEqual(answers, [[false, 'The exported enable rule could not run.', false]]);
});

test('rejection, invalid results and missing functions never enable an inverted or combined rule', async () => {
  const check = parse({ extra: 'InvertResult="true"' }).enableRules[0].clauses[1];
  for (const Demo of [
    {
      check: async () => {
        throw new Error('failed');
      },
    },
    { check: () => undefined },
    {},
  ]) {
    const runtime = fixture({ ...Demo, allow: () => true });
    const result = Promise.withResolvers();
    const clauses = [{ ...check, functionName: 'Demo.allow', InvertResult: 'false' }, check];
    await runtime.evaluateRibbon([{ clauses, update: (enabled, reason) => result.resolve({ enabled, reason }) }]);
    const value = await result.promise;
    assert.equal(value.enabled, false);
    assert.ok(value.reason);
  }
});

// @test-kind security: an untrusted or unavailable imported rule cannot invoke a function present in the global scope.
test('custom rules require a trusted imported script and a live runtime', async () => {
  const calls = [];
  const check = parse().enableRules[0].clauses[1];
  for (const extensions of [{ trusted: false }, { trusted: true, resources: [] }]) {
    const runtime = fixture({ check: () => calls.push('called') }, { extensions });
    await runtime.evaluateRibbon([{ clauses: [check], update: (enabled) => calls.push(enabled) }]);
    await setImmediate();
    runtime.destroy();
    assert.throws(() => runtime.formContext.ui.refreshRibbon(), /disposed/);
  }
  assert.deepEqual(calls, [false, false]);
});
