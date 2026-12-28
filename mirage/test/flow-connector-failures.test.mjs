// @test-kind observation: recorded on hosted cloud flows with the Dataverse connector, 2026-12-24, two runs: what a refused call (400, 403, 404) and a call without an answer in 120 seconds hold, what runs after them, and what the scope around them holds
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createConnectorRuntime, DEFAULT_CONNECTOR_TIMEOUT_MS } from '../lib/connector-runtime.mjs';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';
import { dataverseAction, flowActionHost } from './support/flow-action-host.mjs';

const id = (n) => `44444444-4444-4444-8444-4444444447${String(n).padStart(2, '0')}`;
const [REFUSED, FORBIDDEN, MISSING, SILENT, NONE] = [1, 2, 3, 4, 5].map(id);
const NO_ANSWER =
  'Http request failed: the server did not respond within the timeout limit. Please see logic app limits at https://aka.ms/logic-apps-limits-and-config#http-limits.';

// The recorded flow: a scope with the call, an action after its failure and one after its time-out.
const recorded = (call) => ({
  Scope: {
    type: 'Scope',
    runAfter: {},
    actions: {
      Call: call,
      HasFailed: { type: 'Compose', runAfter: { Call: ['Failed'] }, inputs: 'failed' },
      HasTimedOut: { type: 'Compose', runAfter: { Call: ['TimedOut'] }, inputs: 'timed out' },
    },
  },
  Answer: {
    type: 'Response',
    runAfter: { Scope: ['Succeeded', 'Failed', 'TimedOut', 'Skipped'] },
    inputs: {
      statusCode: 200,
      body: {
        status: "@actions('Call')?['status']",
        code: "@actions('Call')?['code']",
        error: "@actions('Call')?['error']",
        outputs: "@outputs('Call')",
        body: "@body('Call')",
        scope: "@actions('Scope')",
        result: "@result('Scope')",
      },
    },
  },
});
const outcomes = ({ result }) =>
  result.map(({ name, status, code, error }) => [name, status, code, error?.code ?? null]);
const FAILED_SCOPE = { code: 'ActionFailed', message: 'An action failed. No dependent actions succeeded.' };
const customApi = (name, privilege) => ({
  [`customapis/${name}/customapi.xml`]: `<customapi uniquename="${name}"><bindingtype>0</bindingtype><isfunction>0</isfunction><name>${name}</name>${privilege ? `<executeprivilegename>${privilege}</executeprivilegename>` : ''}</customapi>`,
});

function assertNoAnswer(answer) {
  const { status, code, error, outputs, body, scope } = answer;
  assert.deepEqual(
    { status, code, error, outputs, body },
    {
      status: 'Failed',
      code: 'BadRequest',
      error: { code: 'BadRequest', message: NO_ANSWER },
      outputs: null,
      body: null,
    },
  );
  assert.deepEqual([scope.status, scope.error], ['Failed', FAILED_SCOPE]);
  assert.deepEqual(outcomes(answer), [
    ['Call', 'Failed', 'BadRequest', 'BadRequest'],
    ['HasFailed', 'Succeeded', 'OK', null],
    ['HasTimedOut', 'Skipped', 'ActionSkipped', 'ActionConditionFailed'],
  ]);
}

test('a refused call has the answer of Dataverse in its outputs and no error of its own', async (t) => {
  const run = await flowActionHost(t, {
    roles: ['Basic User'],
    files: customApi('x_Guarded', 'prvCreateRole'),
    pack: { customApis: { x_Guarded: async () => ({ outputs: {} }) } },
    flows: {
      [REFUSED]: recorded(
        dataverseAction('PerformUnboundAction', {
          actionName: 'RetrieveEnvironmentVariableSecretValue',
          'item/EnvironmentVariableName': 'x_Missing',
        }),
      ),
      [FORBIDDEN]: recorded(dataverseAction('PerformUnboundAction', { actionName: 'x_Guarded' })),
      [MISSING]: recorded(dataverseAction('GetItem', { entityName: 'accounts', recordId: NONE })),
    },
  });
  for (const [flow, statusCode, code, dataverseCode, message] of [
    [
      REFUSED,
      400,
      'BadRequest',
      '0x80040216',
      /^No environment variable definition was found with schema name 'x_Missing'$/,
    ],
    [FORBIDDEN, 403, 'Forbidden', '0x80040220', /^Principal user .* is missing prvCreateRole privilege/],
    [MISSING, 404, 'NotFound', '0x80040217', new RegExp(`^Entity 'account' With Id = ${NONE} Does Not Exist$`, 'i')],
  ]) {
    const answer = await run(flow);
    assert.deepEqual([answer.status, answer.code, answer.error], ['Failed', code, null]);
    assert.equal(answer.outputs.statusCode, statusCode);
    assert.equal('error' in answer.outputs, false);
    assert.deepEqual(answer.outputs.body, answer.body);
    assert.deepEqual(Object.keys(answer.body.error), ['code', 'message']);
    assert.equal(answer.body.error.code, dataverseCode);
    assert.match(answer.body.error.message, message);
    // The scope failed although the action after the failure succeeded.
    assert.deepEqual([answer.scope.status, answer.scope.error], ['Failed', FAILED_SCOPE]);
    assert.deepEqual(outcomes(answer), [
      ['Call', 'Failed', code, null],
      ['HasFailed', 'Succeeded', 'OK', null],
      ['HasTimedOut', 'Skipped', 'ActionSkipped', 'ActionConditionFailed'],
    ]);
  }
});

test('a plug-in that outlives the 120 seconds gives the action no answer, and the action failed', async (t) => {
  let entered;
  const called = new Promise((resolve) => (entered = resolve));
  const run = await flowActionHost(t, {
    files: customApi('x_Wait'),
    pack: {
      customApis: {
        x_Wait: () => {
          entered();
          return new Promise(() => {});
        },
      },
    },
    flows: { [SILENT]: recorded(dataverseAction('PerformUnboundAction', { actionName: 'x_Wait' })) },
  });
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  const pending = run(SILENT);
  await called;
  mock.timers.tick(120_000);
  assertNoAnswer(await pending);
});

// @test-kind contract: a connector of a data pack fails as the recorded Dataverse connector does, also after a resume and as a mock, and the time limit of the action does not end the call
test('a connector of a data pack without an answer, and one that refuses, fail in the same way', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let answer = () => new Promise(() => {});
  const connectors = createConnectorRuntime({
    packs: [{ id: 'x-pack', connectors: { x_widgets: { operations: { List: () => answer() } } } }],
  });
  const actions = recorded({
    type: 'OpenApiConnection',
    runAfter: {},
    limit: { timeout: 'PT20S' },
    inputs: {
      host: { apiId: '/providers/Microsoft.PowerApps/apis/x_widgets', operationId: 'List' },
      parameters: {},
    },
  });
  const definition = { triggers: { manual: { type: 'Request', kind: 'Http', inputs: { schema: {} } } }, actions };
  const execute = async (options = {}) =>
    (await executeFlowDefinition({ definition, input: {}, connectors, ...options })).body;
  const journal = {};
  const record = { journal: (path, entry) => (journal[path] = entry) };
  // The same action read from the journal of a run that waited, and from a mock.
  const again = async (check) => {
    const [[path, { status, outputs }]] = Object.entries(journal).filter(([key]) => key.endsWith('Call'));
    check(await execute({ context: { replay: [path], journal: { [path]: { status, outputs } } } }));
    check(await execute({ steps: { [path]: { mode: 'mock', status, outputs } } }));
  };

  let settled = false;
  const pending = execute(record).finally(() => (settled = true));
  await new Promise((resolve) => setImmediate(resolve));
  mock.timers.tick(DEFAULT_CONNECTOR_TIMEOUT_MS - 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'limit.timeout does not end the call');
  mock.timers.tick(1);
  assertNoAnswer(await pending);
  await again(assertNoAnswer);

  const refusal = {
    statusCode: 404,
    headers: { 'x-ms-request-id': '1' },
    body: { error: { code: 'x', message: 'y' } },
  };
  answer = async () => refusal;
  const check = ({ status, code, error, outputs }) =>
    assert.deepEqual([status, code, error, outputs], ['Failed', 'NotFound', null, refusal]);
  check(await execute(record));
  await again(check);
});
