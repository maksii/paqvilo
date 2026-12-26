// @test-kind observation: dec17-portal item-probe-lookup-ab-1797637184112 (paqvilo-developer webapi-contract-parity), listed and noappend phases of runs a and b: POST <set>(<id>)/<lookup>/$ref answered 204 like PUT, and pqpcf_Probe@odata.bind answered 403 90040101 "Attribute pqpcf_Probe in table pqpcf_item is not enabled for Web Api." while pqpcf_probe was listed (observed webApiFieldListCase exact); invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec1901-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SETTINGS = {
  'Webapi/x_task/enabled': 'true',
  'Webapi/x_task/fields': 'x_name,x_owner',
  'Webapi/x_crew/enabled': 'true',
  'Webapi/x_crew/fields': 'x_name',
};
const state = () => ({
  mappings: {
    x_crew: { entitySet: 'x_crews', idColumn: 'x_crewid', nameColumn: 'x_name' },
    x_task: {
      entitySet: 'x_tasks',
      idColumn: 'x_taskid',
      nameColumn: 'x_name',
      fields: {
        x_name: { dataverseType: 'nvarchar', maxLength: 100 },
        x_owner: { dataverseType: 'lookup', targets: ['x_crew'] },
      },
      relationships: { x_owner: { entity: 'x_crew', from: 'x_owner', to: 'x_crewid', many: false } },
    },
  },
  tables: {
    x_crew: [{ x_crewid: G(11), x_name: 'Crew' }],
    x_task: [{ x_taskid: G(1), x_name: 'Task' }],
  },
  permissions: [
    {
      id: 'tasks',
      entity: 'x_task',
      scope: 'global',
      roles: ['Member'],
      operations: ['read', 'update', 'append', 'appendTo'],
    },
    {
      id: 'crews',
      entity: 'x_crew',
      scope: 'global',
      roles: ['Member'],
      operations: ['read', 'append', 'appendTo'],
    },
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
const owner = (call) => call.rows('x_task')[0].x_owner?.id ?? call.rows('x_task')[0].x_owner;

test('a POST to a single-valued navigation $ref sets the lookup as PUT does', async (t) => {
  const call = await startPortalSite(t, { settings: SETTINGS, initial: state(), name: 'ref-post' });
  const posted = await call(`/_api/x_tasks(${G(1)})/x_owner/$ref`, {
    method: 'POST',
    body: { '@odata.id': `/_api/x_crews(${G(11)})` },
  });
  assert.equal(posted.status, 204, JSON.stringify(posted.json));
  assert.equal(owner(call), G(11));
  // A keyed single-valued $ref still refuses POST.
  const keyed = await call(`/_api/x_tasks(${G(1)})/x_owner(${G(11)})/$ref`, {
    method: 'POST',
    body: { '@odata.id': `/_api/x_crews(${G(11)})` },
  });
  assert.notEqual(keyed.status, 204);
});

// @test-kind observation: dec17-portal item-probe-lookup-ab-1797637184112 on the site that observes it; without the setting recorded 2026-12-22, two runs: with only x_region listed, a correct x_Region@odata.bind answered 403 90040101
test('the Web API field listing matches a bind navigation exactly, with and without the observed setting', async (t) => {
  const bind = { 'x_Owner@odata.bind': `/x_crews(${G(11)})` };
  const exact = await startPortalSite(t, {
    settings: SETTINGS,
    initial: state(),
    observed: { webApiFieldListCase: 'exact', evidence: 'invented site' },
    name: 'list-case',
  });
  const refused = await exact(`/_api/x_tasks(${G(1)})`, { method: 'PATCH', body: bind });
  assert.equal(refused.status, 403);
  assert.equal(refused.json?.error?.code, '90040101');
  assert.equal(refused.json?.error?.message, 'Attribute x_Owner in table x_task is not enabled for Web Api.');
  const fallback = await startPortalSite(t, { settings: SETTINGS, initial: state(), name: 'list-case-default' });
  const navigation = await fallback(`/_api/x_tasks(${G(1)})`, { method: 'PATCH', body: bind });
  assert.equal(navigation.status, 403);
  assert.equal(navigation.json?.error?.code, '90040101');
  assert.equal(navigation.json?.error?.message, 'Attribute x_Owner in table x_task is not enabled for Web Api.');
  assert.equal(owner(exact), undefined);
  assert.equal(owner(fallback), undefined);
});
