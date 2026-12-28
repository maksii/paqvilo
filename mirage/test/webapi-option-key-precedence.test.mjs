// @test-kind observation: dec17-portal spare-more2-a-1797640261018 and spare-more2-b-1797640448536 (paqvilo-developer webapi-contract-parity): GET /_api/<set not enabled>?$select=..&$skip=1 answered 400 9004010B "The $skip query parameter is not supported" before the table's 404, and GET /_api/<set>({<guid>}) answered 400 9004010A "An unexpected error occurred while processing the request"; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec1903-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SETTINGS = { 'Webapi/x_bin/enabled': 'true', 'Webapi/x_bin/fields': 'x_name' };
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const state = () => ({
  mappings: {
    x_bin: { entitySet: 'x_bins', idColumn: 'x_binid', nameColumn: 'x_name', fields: { x_name: text } },
    x_closed: { entitySet: 'x_closeds', idColumn: 'x_closedid', nameColumn: 'x_name', fields: { x_name: text } },
  },
  tables: { x_bin: [{ x_binid: G(1), x_name: 'Bin' }], x_closed: [{ x_closedid: G(2), x_name: 'Closed' }] },
  permissions: [
    { id: 'bins', entity: 'x_bin', scope: 'global', roles: ['Member'], operations: ['read'] },
    { id: 'closed', entity: 'x_closed', scope: 'global', roles: ['Member'], operations: ['read'] },
  ],
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(99), contactId: G(99), roles: ['Member'] },
    live: {},
    endpoints: [],
  },
});
const code = (answer) => [answer.status, answer.json?.error?.code];

test('an unsupported query option is refused before a table the Web API does not enable', async (t) => {
  const call = await startPortalSite(t, { settings: SETTINGS, initial: state(), name: 'option-precedence' });
  const skipped = await call('/_api/x_closeds?$select=x_name&$skip=1');
  assert.deepEqual(code(skipped), [400, '9004010B']);
  assert.equal(skipped.json.error.message, 'The $skip query parameter is not supported');
  assert.deepEqual(code(await call('/_api/x_closeds?$select=x_name')), [404, '9004010C']);
});

test('a GUID key in braces is an unreadable request', async (t) => {
  const call = await startPortalSite(t, { settings: SETTINGS, initial: state(), name: 'key-braces' });
  assert.deepEqual(code(await call(`/_api/x_bins({${G(1)}})?$select=x_name`)), [400, '9004010A']);
  assert.equal((await call(`/_api/x_bins(${G(1)})?$select=x_name`)).status, 200);
});
