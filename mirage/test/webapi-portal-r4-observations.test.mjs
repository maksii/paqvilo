// @test-kind observation: dec17-portal r4-spare-a-1797651277754 and r4-spare-b-1797651408711 (key-segment-undeclared-alternate-key:alternate 400 9004010A without a trailing period, prefer-malformed:get 500 9004010D without cdscode) and r4-demo-a-1797651533296 and r4-demo-b-1797651598687 (write-lookup-value-alias:patch 400 9004010D cdscode 0x80060888), paqvilo-developer webapi-contract-parity; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec1905-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SETTINGS = {
  'Webapi/x_task/enabled': 'true',
  'Webapi/x_task/fields': 'x_name,x_owner,_x_owner_value',
  'Webapi/x_crew/enabled': 'true',
  'Webapi/x_crew/fields': 'x_name',
};
const grant = (entity, operations) => ({ id: entity, entity, scope: 'global', roles: ['Member'], operations });
const SIMULATOR = { mode: 'local', pageMode: 'local', identityScope: 'configured', live: {}, endpoints: [] };
const TASK_FIELDS = {
  x_name: { dataverseType: 'nvarchar', maxLength: 100 },
  x_owner: { dataverseType: 'lookup', targets: ['x_crew'] },
};
const state = () => ({
  mappings: {
    x_crew: { entitySet: 'x_crews', idColumn: 'x_crewid', nameColumn: 'x_name' },
    x_task: {
      entitySet: 'x_tasks',
      idColumn: 'x_taskid',
      nameColumn: 'x_name',
      fields: TASK_FIELDS,
      relationships: { x_owner: { entity: 'x_crew', from: 'x_owner', to: 'x_crewid', many: false } },
    },
  },
  tables: { x_crew: [{ x_crewid: G(11), x_name: 'Crew' }], x_task: [{ x_taskid: G(1), x_name: 'Task one' }] },
  permissions: [
    grant('x_task', ['read', 'create', 'update', 'append', 'appendTo']),
    grant('x_crew', ['read', 'append', 'appendTo']),
  ],
  settings: { permissionMode: 'enforce' },
  simulator: { ...SIMULATOR, identity: { id: G(99), contactId: G(99), roles: ['Member'] } },
});
const start = (t) => startPortalSite(t, { settings: SETTINGS, initial: state(), name: 'r4' });

test('a key segment naming no declared alternate key answers 400 9004010A without a trailing period', async (t) => {
  const call = await start(t);
  const answer = await call("/_api/x_tasks(x_name='Task one')?$select=x_name");
  assert.equal(answer.status, 400, JSON.stringify(answer.json));
  assert.deepEqual(answer.json, {
    error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' },
  });
  // The primary key named in the segment still reads the row.
  const named = await call(`/_api/x_tasks(x_taskid=${G(1)})?$select=x_name`);
  assert.equal(named.status, 200, JSON.stringify(named.json));
  assert.equal(named.json.x_name, 'Task one');
});

test('a Prefer header with an unterminated quoted-string answers 500 9004010D without cdscode', async (t) => {
  const call = await start(t);
  const answer = await call('/_api/x_tasks?$select=x_name&$top=1', {
    headers: { Prefer: 'odata.include-annotations="*' },
  });
  assert.equal(answer.status, 500, JSON.stringify(answer.json));
  assert.deepEqual(answer.json, { error: { code: '9004010D', message: 'Common Data Service error occurred.' } });
  const wellFormed = await call('/_api/x_tasks?$select=x_name&$top=1', {
    headers: { Prefer: 'odata.include-annotations="*"' },
  });
  assert.equal(wellFormed.status, 200, JSON.stringify(wellFormed.json));
});

test("a lookup's _x_value property written with a record id is refused with 0x80060888 and changes nothing", async (t) => {
  const call = await start(t);
  for (const [method, route] of [
    ['PATCH', `/_api/x_tasks(${G(1)})`],
    ['POST', '/_api/x_tasks'],
  ]) {
    const answer = await call(route, { method, body: { x_name: 'Changed', _x_owner_value: G(11) } });
    assert.equal(answer.status, 400, `${method} ${JSON.stringify(answer.json)}`);
    assert.deepEqual(answer.json, {
      error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x80060888' },
    });
  }
  assert.deepEqual(
    call.rows('x_task').map((row) => [row.x_name, row.x_owner ?? null]),
    [['Task one', null]],
  );
});
