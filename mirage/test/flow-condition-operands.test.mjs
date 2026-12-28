// @test-kind compatibility: Microsoft Learn logic-apps-control-flow-conditional-statement#json-definition: the designer exports a condition as { "and": [ { "contains": [...] } ] }, an object group with one row
// Condition objects of If and Until: the and/or groups take one or more operands and stop at the deciding one, the and()
// and or() expression functions keep their arity, and the static inspection refuses what the runtime refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { executeFlowDefinition, inspectFlowDefinition, inspectFlowExpression } from '../lib/flow-runtime.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const FLOWS = [
  ['22222222-2222-4222-8222-222222222221', 'SingleAndFlow', 'and'],
  ['22222222-2222-4222-8222-222222222222', 'SingleOrFlow', 'or'],
];

const reply = (ok) => ({ type: 'Response', kind: 'Button', inputs: { statusCode: 200, body: { ok } }, runAfter: {} });

function buttonFlow(operator) {
  return {
    $schema:
      'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#',
    contentVersion: '1.0.0.0',
    triggers: {
      manual: {
        type: 'Request',
        kind: 'Button',
        inputs: { schema: { type: 'object', properties: { flag: { type: 'boolean' } } } },
      },
    },
    actions: {
      Check: {
        type: 'If',
        runAfter: {},
        expression: { [operator]: [{ equals: ["@triggerBody()?['flag']", true] }] },
        actions: { Yes: reply(true) },
        else: { actions: { No: reply(false) } },
      },
    },
  };
}

async function solutionWithFlows(directory) {
  const solution = path.join(directory, 'solution');
  await fs.mkdir(path.join(solution, 'Other'), { recursive: true });
  await fs.mkdir(path.join(solution, 'Workflows'), { recursive: true });
  const roots = FLOWS.map(([id]) => `<RootComponent type="29" id="{${id}}" behavior="0" />`).join('');
  await fs.writeFile(
    path.join(solution, 'Other', 'Solution.xml'),
    `<ImportExportXml><SolutionManifest><UniqueName>ContosoFlows</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed><Publisher><UniqueName>Contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher><RootComponents>${roots}</RootComponents></SolutionManifest></ImportExportXml>`,
  );
  for (const [id, name, operator] of FLOWS) {
    const file = path.join(solution, 'Workflows', `${name}-${id}.json`);
    await fs.writeFile(
      `${file}.data.xml`,
      `<Workflow WorkflowId="{${id}}" Name="${name}"><JsonFileName>/Workflows/${name}-${id}.json</JsonFileName><Type>1</Type><Category>5</Category><Mode>0</Mode><Scope>4</Scope><StateCode>1</StateCode><StatusCode>2</StatusCode><PrimaryEntity>none</PrimaryEntity></Workflow>`,
    );
    await fs.writeFile(
      file,
      JSON.stringify({
        schemaVersion: '1.0.0.0',
        properties: { connectionReferences: {}, definition: buttonFlow(operator) },
      }),
    );
  }
  return solution;
}

test('exported single-row and/or conditions run both branches from the flow-run route', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-condition-operands-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const portal = path.join(directory, 'portal');
  await fs.mkdir(portal);
  await fs.writeFile(
    path.join(portal, 'website.yml'),
    'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
  );
  const sim = await createSimulator({
    sourceDir: portal,
    solutionRoots: [await solutionWithFlows(directory)],
    stateFile: path.join(directory, 'state.json'),
    port: 0,
  });
  ownedFixture(t).add(() => sim.close());
  const headers = { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf };
  const catalogue = await (await fetch(`${sim.url}/_sim/api/operations`, { headers })).json();
  for (const [id] of FLOWS) {
    const entry = (catalogue.items ?? catalogue.operations).find((operation) => operation.id === id);
    assert.equal(entry.contract.supported, true);
    await fetch(`${sim.url}/_sim/api/operations/${encodeURIComponent(`cloud-flow:${id}`)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ mode: 'exported' }),
    });
    for (const flag of [true, false]) {
      const response = await fetch(`${sim.url}/_sim/api/flow-runs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ processId: id, input: { flag } }),
      });
      const run = await response.json();
      assert.equal(response.status, 201, JSON.stringify(run));
      assert.equal(run.status, 'Succeeded');
      assert.deepEqual(run.response.body, { ok: flag });
    }
  }
});

// A recurrence trigger answers no caller, so the result carries every action status.
const scheduled = (actions) => ({
  triggers: { daily: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } },
  actions,
});
const check = (expression) => scheduled({ Check: { type: 'If', expression, actions: {} } });
const MISSING = "@triggerBody()['missing']";

test('an Until condition group with one row ends the loop', async () => {
  const definition = scheduled({
    Init: { type: 'InitializeVariable', inputs: { variables: [{ name: 'done', type: 'boolean', value: false }] } },
    Loop: {
      type: 'Until',
      runAfter: { Init: ['Succeeded'] },
      expression: { and: [{ equals: ["@variables('done')", true] }] },
      limit: { count: 3 },
      actions: { Finish: { type: 'SetVariable', inputs: { name: 'done', value: true } } },
    },
  });
  assert.equal(inspectFlowDefinition(definition).supported, true);
  const result = await executeFlowDefinition({ definition, input: {} });
  assert.equal(result.actions.Loop.status, 'Succeeded');
  assert.deepEqual(result.actions.Loop.outputs, { conditionMet: true });
});

test('condition groups stop at the deciding operand and require booleans', async () => {
  const branch = async (expression) => {
    const definition = scheduled({
      Check: {
        type: 'If',
        expression,
        actions: { Yes: { type: 'Compose', inputs: 1 } },
        else: { actions: { No: { type: 'Compose', inputs: 0 } } },
      },
    });
    const result = await executeFlowDefinition({ definition, input: {} });
    return result.actions.Yes.status === 'Succeeded';
  };
  assert.equal(await branch({ and: [false, MISSING] }), false);
  assert.equal(await branch({ or: [true, MISSING] }), true);
  assert.equal(await branch({ AND: [true, { not: { or: [false] } }] }), true);
  assert.equal(await branch({ or: { equals: [1, 2] } }), false);
  assert.equal(await branch({ and: [true, true, { equals: [1, 1] }] }), true);
  await assert.rejects(
    branch({ and: [true, MISSING] }),
    /property 'missing' doesn't exist, available properties are ''/,
  );
  await assert.rejects(branch({ or: [false, "@'yes'"] }), /Boolean arguments required/);
});

test('the expression and() and or() keep two arguments, in the diagnostics, the contract and the run', async () => {
  for (const name of ['and', 'or']) {
    const expression = `@${name}(equals(1,1))`;
    const message = `Invalid argument count for ${name}`;
    assert.equal(inspectFlowExpression(expression).diagnostics[0].message, message);
    for (const definition of [check(expression), check({ not: [expression] })]) {
      const inspected = inspectFlowDefinition(definition);
      assert.equal(inspected.supported, false);
      assert.match(inspected.errors.join(), new RegExp(message));
      assert.throws(() => executeFlowDefinition({ definition, input: {} }), new RegExp(message));
    }
    assert.equal(inspectFlowDefinition(check({ [name]: [{ equals: [1, 1] }] })).supported, true);
  }
});

test('the contract refuses the condition operators and values that the runtime refuses', () => {
  for (const [expression, message] of [
    [{ and: [] }, /Invalid argument count for and/],
    [{ and: [{ equals: [1] }] }, /Invalid argument count for equals/],
    [{ or: [{ not: [true, false] }] }, /Invalid argument count for not/],
    [{ and: [{ or: [{ resembles: [1, 2] }] }] }, /Unsupported local flow function: resembles/],
    [{ not: { resembles: [1, 2] } }, /Unsupported local flow function: resembles/],
    [{ and: [false, { resembles: [1, 2] }] }, /Unsupported local flow function: resembles/],
    [{ equals: ['@listCallbackUrl()', 1] }, /Unsupported local flow function: listCallbackUrl/],
    [{ equals: [1, 1], greater: [2, 1] }, /Unsupported flow condition/],
    [{ and: [null] }, /Unsupported flow condition/],
    [undefined, /Unsupported flow condition/],
  ]) {
    for (const definition of [
      check(expression),
      scheduled({ Loop: { type: 'Until', expression, limit: { count: 1 }, actions: {} } }),
    ]) {
      if (expression === undefined && definition.actions.Loop) continue;
      const inspected = inspectFlowDefinition(definition);
      assert.equal(inspected.supported, false, JSON.stringify(expression));
      assert.match(inspected.errors.join(), message);
      assert.throws(() => executeFlowDefinition({ definition, input: {} }), message);
    }
  }
  // A malformed expression outside a condition keeps its runtime failure, which runAfter can route.
  const composed = scheduled({ Text: { type: 'Compose', inputs: '@and(true)' } });
  assert.equal(inspectFlowDefinition(composed).supported, true);
  // So does a function that the language does not have (recorded on hosted flows, 2026-12-23, two runs).
  assert.equal(inspectFlowDefinition(check({ equals: ['@resembles()', 1] })).supported, true);
  const mocked = check({ and: [] });
  assert.equal(inspectFlowDefinition(mocked, { Check: { mode: 'disabled' } }).supported, true);
});
