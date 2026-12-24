// @test-kind observation: recorded on hosted flows, 2026-12-23, two runs: the error of an Http action that got no answer, that its code is the code of the error, and that it has no outputs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';

// The Http action X on `uri`, and what result() says of it inside the scope S.
async function call(uri, { inputs = {}, action = {}, timeoutMs } = {}) {
  const runtime = createConnectorRuntime({}),
    connectors = timeoutMs
      ? { ...runtime, invoke: (request) => runtime.invoke({ ...request, context: { ...request.context, timeoutMs } }) }
      : runtime;
  const { actions } = await executeFlowDefinition({
    definition: {
      triggers: { manual: { type: 'Request', kind: 'Button' } },
      actions: {
        S: {
          type: 'Scope',
          actions: { X: { type: 'Http', inputs: { method: 'GET', uri, retryPolicy: { type: 'none' } }, ...action } },
        },
        Read: { type: 'Compose', runAfter: { S: ['Failed'] }, inputs: "@result('S')[0]" },
      },
    },
    input: { address: 'no address', ...inputs },
    connectors,
    context: { background: true },
  });
  return { X: actions.X, entry: actions.Read.outputs };
}
async function plainService(t, answer) {
  const server = http.createServer(answer);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `127.0.0.1:${server.address().port}`;
}

test('an Http action without an answer has the error of the service and no outputs', async (t) => {
  const plain = await plainService(t, (_request, response) => response.end('plain')),
    silent = await plainService(t, () => {});
  const unknown = ['UnresolvableHostName', "The provided host name 'no-such-host.invalid' could not be resolved."];
  for (const [uri, [code, message], options] of [
    ['https://no-such-host.invalid/', unknown],
    ['http://no-such-host.invalid/', unknown],
    [
      `https://${plain}/`,
      [
        'BadRequest',
        "Http request failed as there is an error: 'The SSL connection could not be established, see inner exception.'.",
      ],
    ],
    [
      `http://${silent}/`,
      [
        'BadRequest',
        'Http request failed: the server did not respond within the timeout limit. Please see logic app limits at https://aka.ms/logic-apps-limits-and-config#http-limits.',
      ],
      { timeoutMs: 50 },
    ],
    [
      "@triggerBody()['address']",
      [
        'BadRequest',
        "The provided 'Http' action URI '*sanitized*' is not valid. The URI must be a well formed absolute URI not referencing local host or UNC path.",
      ],
    ],
  ]) {
    const { X, entry } = await call(uri, options);
    assert.deepEqual(X, { status: 'Failed', code, error: { code, message } }, uri);
    assert.deepEqual([entry.code, entry.error, 'outputs' in entry], [code, { code, message }, false], uri);
  }
});

// @test-kind security: a run with secure data does not name the host of its call in the error
test('a run with secure data does not name the host that could not be resolved', async () => {
  const { X } = await call('https://no-such-host.invalid/', {
    action: { runtimeConfiguration: { secureData: { properties: ['inputs'] } } },
  });
  assert.equal(X.error.code, 'UnresolvableHostName');
  assert.equal(X.error.message.includes('no-such-host'), false);
});
