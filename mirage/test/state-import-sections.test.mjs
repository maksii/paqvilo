// @test-kind contract: a state import refuses a file that is no state, and a state without the sections that later releases added works like a new one (mirage/docs/state-storage.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hostRoutes } from '../lib/admin-routes.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { startAdminHosts } from './support/admin-hosts.mjs';

const MISSING = '77777777-7777-4777-8777-0000000000d1';
const APPLICATION = { appId: MISSING, displayName: 'Contoso client' };
// These stop or replace the runtime, or wait for an external party.
const SKIPPED = new Set(['/shutdown', '/reload', '/reset', '/state/import', '/live/connect']);

/** Every read of the administration and every write to its Dataverse section, with names that nothing has. */
async function assertAdministrationWorks({ name, call }, label) {
  for (const route of hostRoutes(name).filter(({ path: route }) => !SKIPPED.has(route)))
    for (const [method, operation] of Object.entries(route.methods)) {
      if (method === '*' || (method !== 'GET' && !route.path.startsWith('/dataverse'))) continue;
      const { status, body } = await call(
        method,
        '/api' + route.path.replaceAll(/\{\w+\+?\}/g, 'invented'),
        operation.body ? { body: {} } : {},
      );
      assert.ok(status < 500 || status === 501, `${label}: ${method} ${route.path} ${JSON.stringify(body?.error)}`);
    }
  assert.equal((await call('GET', '/api/dataverse')).status, 200, label);
  for (const method of ['PATCH', 'DELETE']) {
    const absent = await call(method, `/api/dataverse/applications/${MISSING}`, method === 'PATCH' ? { body: {} } : {});
    assert.equal(absent.status, 404, `${label}: ${method} ${JSON.stringify(absent.body)}`);
  }
  const created = await call('POST', '/api/dataverse/applications', { body: APPLICATION });
  assert.equal(created.status, 201, `${label}: ${JSON.stringify(created.body)}`);
}

test('an import that is no state, or has a section of another shape, is refused and changes nothing', async (t) => {
  const [{ sim, call }] = await startAdminHosts(t);
  assert.equal((await call('POST', '/api/dataverse/applications', { body: APPLICATION })).status, 201);
  const before = sim.store.snapshot();
  const state = (await call('GET', '/api/state/export')).body;
  for (const imported of [
    {},
    { version: 1 },
    { settings: { permissionMode: 'permissive' }, dataverse: { applications: [] } },
    { ...state, tables: null },
    { ...state, dataverse: [] },
    { ...state, datasetPermissions: 'oops' },
    { ...state, provenance: 'oops' },
    { ...state, dataverse: { ...state.dataverse, applications: { client: APPLICATION } } },
    { ...state, dataverse: { ...state.dataverse, applications: [null] } },
    { ...state, dataverse: { ...state.dataverse, managedIdentities: 'client' } },
    { ...state, dataverse: { ...state.dataverse, passwords: [] } },
    { ...state, dataverse: { ...state.dataverse, sourceSeeded: 'client' } },
    { ...state, dataverse: { ...state.dataverse, customApiMessages: {} } },
    { ...state, dataverse: { ...state.dataverse, sourceSolutionComponents: { baseline: [] } } },
    { ...state, simulator: { ...state.simulator, importDiagnostics: {} } },
  ]) {
    const refused = await call('POST', '/api/state/import', { body: imported });
    const label = JSON.stringify(imported).slice(0, 80);
    assert.equal(refused.status, 400, label);
    assert.equal(refused.body.error.code, 'InvalidRequest', label);
    assert.deepEqual(sim.store.snapshot(), before, label);
  }
  assert.match((await call('POST', '/api/state/import', { body: {} })).body.error.message, /no tables.*state\/export/);
});

test('an import without the sections that later releases added leaves an administration that works', async (t) => {
  const [host] = await startAdminHosts(t);
  const state = (await host.call('GET', '/api/state/export')).body;
  const { dataverse, ...portalOnly } = state;
  const { applications, ...registered } = dataverse;
  assert.ok(Array.isArray(applications));
  for (const [label, imported] of Object.entries({
    'no Dataverse section': portalOnly,
    'no applications': { ...state, dataverse: registered },
    'null sections': { ...state, plugins: null, permissions: null, presets: null, dataverse: { applications: null } },
    'empty source components': { ...state, dataverse: { ...registered, sourceSolutionComponents: {} } },
    // A label the administration shows; a request to the portal once ended the process on it.
    'an unknown policy label': { ...state, simulator: { ...state.simulator, contentPolicySource: [] } },
    'tables only': { tables: state.tables },
  })) {
    const done = await host.call('POST', '/api/state/import', { body: imported });
    assert.equal(done.status, 200, `${label}: ${JSON.stringify(done.body)}`);
    assert.equal(
      host.sim.store.state.dataverse.organizationId,
      dataverse.organizationId,
      `${label}: the organization keeps its identity`,
    );
    await assertAdministrationWorks(host, label);
  }
});

test('a state file without the sections that later releases added starts both hosts', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-sections-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const started = await startAdminHosts(t);
  for (const [index, option] of ['portal', 'standalone'].entries()) {
    const { dataverse: _dataverse, ...state } = started[index].sim.store.snapshot();
    for (const [label, saved] of Object.entries({
      'no Dataverse section': state,
      'null sections': { ...state, plugins: null, permissions: null, dataverse: { applications: null } },
      'tables only': { tables: {} },
    })) {
      const stateFile = path.join(root, `${option}-${label.replaceAll(' ', '-')}.json`);
      await fs.writeFile(stateFile, JSON.stringify(saved));
      const hosts = await startAdminHosts(t, { [option]: { stateFile, simulation: undefined } });
      await assertAdministrationWorks(hosts[index], `${option}, ${label}`);
      for (const { sim } of hosts) await sim.close();
    }
  }
});
