// @test-kind contract: a standard operation without a handler answers 501 naming it, on every call shape, while a mistyped name and a message without a Web API operation keep the Web API's not-found; invented schema
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { PLATFORM_OPERATIONS } from '../lib/dataverse-operation-contracts.mjs';
import { SOAP_MESSAGES } from '../lib/dataverse-soap.mjs';
import { unsimulatedOperation } from '../lib/dataverse-unsimulated-operations.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000a7';
const SECRET = 'PAQVILO_UNSIMULATED_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000a7';
const NOT_SIMULATED = /^The standard operation '(\w+)' is not simulated by Mirage\.$/;

async function start(t, options = {}) {
  const state = emptyState();
  state.mappings.z_item = { logicalName: 'z_item', entitySet: 'z_items', idColumn: 'z_itemid', fields: {} };
  state.tables.z_item = [{ z_itemid: ITEM }];
  const { api, token } = await signedInDataverse(t, { app: APP, secret: SECRET, state, ...options });
  return { api, token, web: jsonRequests({ api, token }) };
}

const row = `z_items(${ITEM})`;
const bound = (path, name) => `${path}/Microsoft.Dynamics.CRM.${name}`;

test('a standard operation without a handler answers 501 naming it, unbound and bound, action or function', async (t) => {
  const { web } = await start(t);
  for (const [method, path, name] of [
    ['POST', 'CloseIncident', 'CloseIncident'],
    ['GET', 'WinOpportunity()', 'WinOpportunity'],
    ['GET', 'GetQuantityDecimal', 'GetQuantityDecimal'],
    ['POST', bound(row, 'CloseQuote'), 'CloseQuote'],
    ['GET', bound(row, 'RetrieveProductProperties()'), 'RetrieveProductProperties'],
    ['POST', bound('z_items', 'CancelContract'), 'CancelContract'],
    ['GET', bound('z_items', 'CalculateTotalTimeIncident()'), 'CalculateTotalTimeIncident'],
  ]) {
    const answer = await web(method, path, method === 'POST' ? {} : undefined);
    assert.equal(answer.status, 501, `${method} ${path}: ${answer.text}`);
    assert.equal(NOT_SIMULATED.exec(answer.json.error.message)?.[1], name, `${method} ${path}`);
  }
});

test('no operation Mirage runs is listed as not simulated', () => {
  const contracts = PLATFORM_OPERATIONS.map(([, attributes]) => attributes.Name);
  for (const name of contracts) assert.equal(unsimulatedOperation(name), null, name);
  assert.deepEqual(
    SOAP_MESSAGES.filter((name) => unsimulatedOperation(name)),
    [],
  );
});

// @test-kind observation: recorded live 2026-12-22, two equal runs: five message names that are no Web API operation answer 404 0x80060888 and are absent from $metadata
test('a message that only the SDK or the platform uses is not found', async (t) => {
  const { web } = await start(t);
  const metadata = await web('GET', '$metadata');
  assert.equal(metadata.status, 200);
  for (const [method, path, name] of [
    ['POST', 'Send', 'Send'],
    ['POST', 'Import', 'Import'],
    ['GET', 'UtcTimeFromLocalTime()', 'UtcTimeFromLocalTime'],
    ['POST', 'ExecuteFetch', 'ExecuteFetch'],
    ['GET', bound(row, 'RetrieveMembersTeam()'), 'RetrieveMembersTeam'],
  ]) {
    const answer = await web(method, path, method === 'POST' ? {} : undefined);
    assert.equal(answer.status, 404, `${method} ${path}: ${answer.text}`);
    assert.equal(answer.json.error.code, '0x80060888', path);
    assert.match(answer.json.error.message, /Resource not found for the segment '/);
    assert.doesNotMatch(metadata.text, new RegExp(`<(?:Action|Function)(?:Import)? Name="${name}"`), name);
  }
});

test('a mistyped name and a message that is no Web API operation keep the not-found', async (t) => {
  const { web } = await start(t);
  for (const [method, path, segment] of [
    ['POST', 'DefinitelyATypo', 'DefinitelyATypo'],
    ['GET', 'DefinitelyATypo()', 'DefinitelyATypo'],
    ['POST', bound(row, 'DefinitelyATypo'), 'Microsoft.Dynamics.CRM.DefinitelyATypo'],
    ['POST', 'closeincident', 'closeincident'],
    ['POST', 'Create', 'Create'],
    ['POST', 'Microsoft.Dynamics.CRM.CloseIncident', 'Microsoft.Dynamics.CRM.CloseIncident'],
  ]) {
    const answer = await web(method, path, method === 'POST' ? {} : undefined);
    assert.equal(answer.status, 404, `${method} ${path}: ${answer.text}`);
    assert.equal(answer.json.error.code, '0x80060888', path);
    assert.match(answer.json.error.message, new RegExp(`segment '${RegExp.escape(segment)}'`), path);
  }
});

test('a $batch part calling an unsimulated operation answers 501 in its part', async (t) => {
  const { api, token } = await start(t);
  const body = `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nPOST ${api.origin}/api/data/v9.2/CloseIncident HTTP/1.1\r\nContent-Type: application/json\r\n\r\n{}\r\n--b--\r\n`;
  const response = await fetch(`${api.origin}/api/data/v9.2/$batch`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'multipart/mixed;boundary=b' },
    body,
  });
  const text = await response.text();
  assert.match(text, /HTTP\/1\.1 501 Not Implemented/);
  assert.match(text, /The standard operation 'CloseIncident' is not simulated by Mirage\./);
});

test('a registered operation answers for itself whatever its name', async (t) => {
  const provider = {
    install: ({ registry }) =>
      registry.register({ name: 'CloseIncident', kind: 'action', binding: 'unbound', handle: () => undefined }),
  };
  const { web } = await start(t, { extensions: [...EXTENSIONS, provider] });
  const answer = await web('POST', 'CloseIncident', {});
  assert.equal(answer.status, 204, answer.text);
});
