// @test-kind contract: runtime clocks, built-in fields and portal access avoid loading unrelated importers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { trackModules } from './module-loading.mjs';

test('the clock and built-in fields do not load authorization, Solution import or plug-in execution', async (t) => {
  const loaded = trackModules(t);

  const { sequentialIds } = await import('../lib/runtime-clock.mjs');
  assert.match(sequentialIds().uuid(), /^[\da-f]{8}-[\da-f]{4}-5/);
  const { standardFields } = await import('../lib/dataverse-standard.mjs');
  assert.equal(standardFields('account').accountid.dataverseType, 'primarykey');

  for (const name of ['dataverse-security', 'solution-schema', 'plugin-clr'])
    assert.ok(!loaded(name), `loaded ${name}`);
});

test('resolving a visitor’s roles and page path does not load the portal importer', async (t) => {
  const loaded = trackModules(t);
  const { portalWebRoles } = await import('../lib/permissions.mjs');
  const { pageAccess } = await import('../lib/page-access.mjs');
  const portal = {
    records: [{ kind: 'webrole', id: 'a', mspp_name: 'Member' }],
    pages: [{ id: 'home', url: '/home/' }],
  };
  assert.equal(portalWebRoles(portal)[0].name, 'Member');
  assert.equal(pageAccess(portal, '//Home?test=1#title').allowed, true);
  assert.equal(loaded('importer'), false);
});

test('companion options resolve persistence without loading providers or the organization runtime', async (t) => {
  const loaded = trackModules(t);
  const { companionOptions } = await import('../lib/companion-options.mjs');
  const stateFile = 'state.json';
  assert.equal(companionOptions({ stateFile }).stateDir, process.cwd());
  assert.equal(companionOptions({ stateFile, simulation: { level: 'dry-run' } }).stateDir, undefined);
  for (const name of ['organization-host', 'storage-provider', 'connector-runtime', 'dataverse-api'])
    assert.ok(!loaded(name), `loaded ${name}`);
});

test('connector rows keep owner annotations without loading the record service or CLR', async (t) => {
  const loaded = trackModules(t);
  const { dataverseConnectorRow } = await import('../lib/connector-runtime.mjs');
  const store = {
    resolveMapping: (logicalName) => ({ logicalName, idColumn: logicalName + 'id' }),
    fieldDefinition: () => null,
    primaryKeySubset: () => [],
  };
  const owner = { id: 'example', name: 'Example', logical_name: 'systemuser' };
  const row = dataverseConnectorRow(store, 'sample', { ownerid: owner, owninguser: owner });
  assert.equal(row['_ownerid_value@Microsoft.Dynamics.CRM.associatednavigationproperty'], 'ownerid');
  assert.equal(row['_owninguser_value@OData.Community.Display.V1.FormattedValue'], undefined);
  for (const name of ['dataverse-records', 'data', 'plugin-clr']) assert.ok(!loaded(name), `loaded ${name}`);
});

// @test-kind tooling: requesting acceptance helpers or validating capture options does not require a local simulator.
test('the acceptance API and shell capture validate options without loading the simulator', async (t) => {
  const loaded = trackModules(t, '.');
  const { renderSweep } = await import('../acceptance-api.mjs');
  await assert.rejects(renderSweep({ site: 'synthetic', limit: 0 }), /limit must be a positive integer/);
  const { captureShell } = await import('../capture-shell.mjs');
  await assert.rejects(captureShell({ timeout: -1 }), /--timeout must be an integer/);
  assert.equal(loaded('server'), false);
});
