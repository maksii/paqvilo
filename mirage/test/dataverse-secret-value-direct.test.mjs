// @test-kind observation: recorded on hosted Dataverse, 2026-12-23, two runs: a direct Web API call of RetrieveEnvironmentVariableSecretValue, without its parameter and as a GET with one; invented variables
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const NAME = 'RetrieveEnvironmentVariableSecretValue';

test('a direct Web API call for a secret value is refused, and a malformed one says why', async (t) => {
  const send = jsonRequests(
    await signedInDataverse(t, {
      app: '10000000-0000-4000-8000-0000000000f7',
      secret: 'PAQVILO_SECRET_VALUE_DIRECT_TEST_SECRET',
      state: emptyState(),
    }),
  );
  const variable = { Type: 100000000, Value: 'plain' };
  assert.equal((await send('POST', 'UpsertEnvironmentVariable', { SchemaName: 'x_Plain', ...variable })).status, 204);
  for (const EnvironmentVariableName of ['x_Plain', 'x_Unknown', '']) {
    const { status, json } = await send('POST', NAME, { EnvironmentVariableName });
    assert.deepEqual([status, json.error.code, json.error.message], [403, '0x80040256', 'Access Denied.']);
  }
  const missing = await send('POST', NAME, {});
  assert.deepEqual([missing.status, missing.json.error.code], [400, '0x80048d19']);
  assert.match(missing.json.error.message, /The missing parameters are: EnvironmentVariableName\./);
  const read = await send('GET', `${NAME}(EnvironmentVariableName='x_Plain')`);
  assert.deepEqual(
    [read.status, read.json.error.code, read.json.error.message],
    [
      400,
      '0x80060888',
      `The request URI is not valid. The segment '${NAME}' cannot include key predicates, however it may end with empty parenthesis.`,
    ],
  );
});
