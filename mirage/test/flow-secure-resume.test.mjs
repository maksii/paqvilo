// Secured outputs are sealed in the run journal (AES-256-GCM, key file under the state directory), so a run resumes
// after a host restart over the same state directory; a Wait inside a loop suspends with its iteration's journal key and
// resumes at that iteration.
// @test-kind contract: Paqvilo's own run journal and its resume (mirage/docs/operations.md, flow runs, waits and approvals), on invented flows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createScheduler, fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createHostFlowRuns } from '../lib/flow-runs.mjs';
import { runTrackedFlow } from '../lib/flow-runtime.mjs';
import { VAULT_KEY_FILE } from '../lib/flow-vault.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const FLOW = '77777777-7777-4777-8777-0000000000a5';
const manual = { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object' } } } };
const api = (operationId) => ({ host: { apiId: '/providers/Microsoft.PowerApps/apis/x_vault', operationId } });
const wait = { type: 'Wait', inputs: { interval: { count: 1, unit: 'Minute' } } };

// One host: a store over `state`, its scheduler, connector runtime and run store on `stateDirectory`.
async function host(t, { state, definition, operations, stateDirectory, input = {} }) {
  const clock = fixedClock(),
    store = await new DataStore({ state, clock, ids: sequentialIds() }).init();
  const scheduler = createScheduler({ clock, manual: true });
  const connectors = createConnectorRuntime({
    store,
    scheduler,
    clock,
    packs: [{ id: 'x-pack', connectors: { x_vault: { operations } } }],
  });
  const runs = createHostFlowRuns({
    store,
    clock,
    scheduler,
    stateDirectory,
    flowOf: () => ({ definition, mode: 'exported', connectors }),
  });
  runs.attach({});
  const close = () => {
    runs.close();
    scheduler.close();
  };
  ownedFixture(t).add(close);
  return {
    store,
    scheduler,
    runs,
    close,
    start: () =>
      runTrackedFlow({
        runs,
        processId: FLOW,
        trigger: 'Test',
        definition,
        input,
        store,
        connectors,
        context: { background: true },
      }),
  };
}

test('a run with secured outputs resumes after a restart over the same state directory', async (t) => {
  const stateDirectory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-secure-resume-'));
  ownedFixture(t).remove(() => fs.rm(stateDirectory, { recursive: true, force: true }));
  const received = [];
  const operations = {
    Issue: () => ({ statusCode: 200, body: { token: 'invented-secret-token' } }),
    Use: (request) => {
      received.push(request.parameters.token);
      return { statusCode: 200, body: {} };
    },
  };
  const definition = {
    triggers: manual,
    actions: {
      issue: {
        type: 'OpenApiConnection',
        runtimeConfiguration: { secureData: { properties: ['outputs'] } },
        inputs: { ...api('Issue'), parameters: {} },
      },
      pause: { ...wait, runAfter: { issue: ['Succeeded'] } },
      use: {
        type: 'OpenApiConnection',
        runAfter: { pause: ['Succeeded'] },
        inputs: { ...api('Use'), parameters: { token: "@body('issue')?['token']" } },
      },
    },
  };
  const first = await host(t, { state: emptyState(), definition, operations, stateDirectory });
  const answer = await first.start();
  assert.equal(answer.status, 'Waiting');
  assert.deepEqual(first.runs.get(answer.runId).journal.issue, { status: 'Succeeded', secure: true });
  const saved = JSON.stringify(first.store.state);
  assert.ok(!saved.includes('invented-secret-token'), 'the secure output is sealed in state');
  const key = await fs.readFile(path.join(stateDirectory, VAULT_KEY_FILE), 'utf8');
  assert.ok(!saved.includes(key.trim()), 'the key is never in state');
  first.close();

  // A new runtime over the same state and state directory resumes the run with the clear output.
  const second = await host(t, { state: JSON.parse(saved), definition, operations, stateDirectory });
  await second.scheduler.advance(60000);
  assert.equal(second.runs.get(answer.runId).status, 'Succeeded');
  assert.deepEqual(received, ['invented-secret-token']);
});

// @test-kind security: what a trigger with secured outputs received must stay out of the state in clear text, as the secured outputs of an action do; a run whose sealed input cannot be opened must not go on without it.
test('the input of a trigger with secured outputs is sealed in state and opened by the resume', async (t) => {
  const stateDirectory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-secure-input-'));
  ownedFixture(t).remove(() => fs.rm(stateDirectory, { recursive: true, force: true }));
  const received = [];
  const operations = {
    Use: (request) => {
      received.push(request.parameters.token);
      return { statusCode: 200, body: {} };
    },
  };
  const secured = (properties) => ({
    triggers: {
      manual: {
        type: 'Request',
        kind: 'Http',
        inputs: { schema: {} },
        ...(properties ? { runtimeConfiguration: { secureData: { properties } } } : {}),
      },
    },
    actions: {
      pause: wait,
      use: {
        type: 'OpenApiConnection',
        runAfter: { pause: ['Succeeded'] },
        inputs: { ...api('Use'), parameters: { token: "@triggerBody()?['token']" } },
      },
    },
  });
  const input = { token: 'invented-secret-input' };
  const suspended = async (definition, directory) => {
    const first = await host(t, { state: emptyState(), definition, operations, stateDirectory: directory, input });
    const { runId, status } = await first.start();
    assert.equal(status, 'Waiting');
    const saved = JSON.stringify(first.store.state);
    first.close();
    const second = await host(t, { state: JSON.parse(saved), definition, operations, stateDirectory: directory });
    await second.scheduler.advance(60000);
    return { saved, run: second.runs.get(runId), after: JSON.stringify(second.store.state) };
  };
  const sealed = await suspended(secured(['outputs']), stateDirectory);
  assert.ok(!sealed.saved.includes('invented-secret-input'));
  assert.equal(sealed.run.status, 'Succeeded');
  assert.deepEqual(received, ['invented-secret-input']);
  assert.ok(!sealed.after.includes('sealedInput'), 'an ended run keeps no input');
  // Without a state directory the key is gone with its process.
  const lost = await suspended(secured(['outputs']), null);
  assert.deepEqual([lost.run.status, received.length], ['Failed', 1]);
  assert.match(JSON.stringify(lost.run), /NotResumable.*SecureOutputs \(trigger\)/);
  // The same run without the setting shows that the state would hold the input.
  assert.ok((await suspended(secured(null), stateDirectory)).saved.includes('invented-secret-input'));
});

// @test-kind security: what a trigger with secured outputs received must not reach the state, the traces or the diagnostics through the message of a step that fails on it.
test('a step that fails on the input of a secured trigger does not quote it', async (t) => {
  const token = "@triggerBody()?['token']";
  const failing = {
    wait: { type: 'Wait', inputs: { until: { timestamp: token } } },
    zone: { type: 'Compose', inputs: `@convertTimeZone('2026-01-01',${token.slice(1)},'UTC')` },
    unit: { type: 'Compose', inputs: `@addToTime('2026-01-01',1,${token.slice(1)})` },
  };
  const run = async (action, runtimeConfiguration) => {
    const definition = {
      triggers: { manual: { type: 'Request', kind: 'Http', inputs: { schema: {} }, ...runtimeConfiguration } },
      actions: { failing: action },
    };
    const input = { token: 'invented-secret-input' };
    const unit = await host(t, { state: emptyState(), definition, operations: {}, stateDirectory: null, input });
    const answer = await unit.start().then(
      (value) => JSON.stringify(value),
      (error) => error.message,
    );
    return answer + JSON.stringify(unit.store.state);
  };
  const secured = { runtimeConfiguration: { secureData: { properties: ['outputs'] } } };
  for (const [name, action] of Object.entries(failing)) {
    const kept = await run(action, secured);
    assert.ok(kept.includes('(hidden)') && !kept.includes('invented-secret-input'), name);
    assert.ok((await run(action, {})).includes('invented-secret-input'), `${name}: an open run names the value`);
  }
});

test('a Wait in iteration 3 suspends there and the resume continues at iteration 3', async (t) => {
  const recorded = [];
  const operations = {
    Record: (request) => {
      recorded.push(request.parameters.n);
      return { statusCode: 200, body: {} };
    },
  };
  const definition = {
    triggers: manual,
    actions: {
      each: {
        type: 'Foreach',
        foreach: [1, 2, 3, 4],
        actions: {
          check: { type: 'If', expression: { equals: ['@item()', 3] }, actions: { pause: wait } },
          log: {
            type: 'OpenApiConnection',
            runAfter: { check: ['Succeeded'] },
            inputs: { ...api('Record'), parameters: { n: '@item()' } },
          },
        },
      },
    },
  };
  const unit = await host(t, { state: emptyState(), definition, operations, stateDirectory: null });
  const answer = await unit.start();
  assert.equal(answer.status, 'Waiting');
  assert.equal(answer.suspended.actionPath, 'each/check/pause#3');
  assert.deepEqual(recorded, [1, 2]);
  await unit.scheduler.advance(60000);
  const run = unit.runs.get(answer.runId);
  assert.equal(run.status, 'Succeeded');
  assert.deepEqual(recorded, [1, 2, 3, 4], 'iterations 1 and 2 replay from the journal; 3 and 4 run once');
  assert.deepEqual(Object.keys(run.journal).sort(), [
    'each/check/pause#3',
    'each/log',
    'each/log#2',
    'each/log#3',
    'each/log#4',
  ]);
});
