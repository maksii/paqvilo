// @test-kind contract: simulator identity registration, reseeding and local plug-in diagnostics use invented rows
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, basename, join } from 'node:path';
import test from 'node:test';
import { DataStore, emptyState } from '../lib/data.mjs';
import { seedManagedIdentityRows } from '../lib/dataverse-managed-identity.mjs';
import { parseDataverseRoute, parsePrefer } from '../lib/dataverse-odata.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { organizationPrincipalContext } from '../lib/dataverse-principal-context.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { dispatchSdkCall, prepareClrRuntime } from '../lib/plugin-clr.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { attachClrSteps } from './fixtures/plugin-pipeline.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { ORDINARY_CLR_TIMEOUT_MS } from './fixtures/clr-budget.mjs';

const ADMIN = '77777777-7777-4777-8777-000000000010';
const CLIENT = '88888888-8888-4888-8888-000000000020';
const ASSEMBLY = '99999999-9999-4999-8999-000000000030';
const PACKAGE = 'aaaaaaab-aaaa-4aaa-8aaa-000000000040';
const IDENTITY = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000050';

test('a version 2 Dataverse identity stays bound across reseed and simulator registration changes', async (t) => {
  const store = await new DataStore({ state: emptyState() }).init();
  const settings = dataverseSettings({
    enabled: false,
    users: [
      { objectId: ADMIN, domainname: 'admin@example.test', fullname: 'Fixture', roles: ['System Administrator'] },
    ],
  });
  const org = await createOrganizationRuntime({ store, settings });
  ownedFixture(t).add(() => org.close());
  const principal = organizationPrincipalContext(store, org.principals.byObjectId(ADMIN));
  const call = (method, path, body) => {
    const url = new URL('http://organization.example.test/api/data/v9.2/' + path);
    return org.records.handle({
      method,
      url,
      origin: url.origin,
      version: 'v9.2',
      route: parseDataverseRoute(url.pathname),
      prefer: parsePrefer('return=representation'),
      headers: {},
      body,
      requestId: org.ids.uuid(),
      ...principal,
    });
  };
  // Microsoft Learn set-up-managed-identity, step 4. This binding uses a caller-provided id.
  const identity = await call('POST', 'managedidentities', {
    managedidentityid: IDENTITY,
    applicationid: CLIENT,
    tenantid: org.tenantId,
    subjectscope: 1,
    version: 2,
    credentialsource: 2,
  });
  assert.equal(identity.status, 201);
  const created = await call('POST', 'pluginassemblies', {
    pluginassemblyid: ASSEMBLY,
    name: 'Fixture.Assembly',
    version: '1.0.0.0',
    isolationmode: 2,
  });
  assert.equal(created.status, 201);
  const assembly = `pluginassemblies(${ASSEMBLY})`;
  const bound = await call('PATCH', assembly, { 'managedidentityid@odata.bind': `/managedidentities(${IDENTITY})` });
  assert.equal(bound.body._managedidentityid_value, IDENTITY);
  await org.reseed();
  assert.equal(store.tableRows('managedidentity').length, 1);
  const runtime = { clientId: CLIENT, displayName: 'Local endpoint' };
  await store.transact(() => {
    store.state.dataverse.managedIdentities = [runtime];
  });
  await org.reseed();
  const rows = store.tableRows('managedidentity');
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.managedidentityid === IDENTITY).version, 2);
  const seeded = rows.find((row) => row.name === runtime.displayName);
  assert.equal(seeded.applicationid, CLIENT);
  await call('PATCH', `managedidentities(${seeded.managedidentityid})`, { version: 2, subjectscope: 2 });
  await org.reseed();
  const updated = store.tableRows('managedidentity').find((row) => row.managedidentityid === seeded.managedidentityid);
  assert.equal(updated.version, 2);
  assert.equal(updated.subjectscope, 2);
  // Dataverse permits applicationid edits. Unregistering still retires the simulator's record by its original id.
  const changed = await call('PATCH', `managedidentities(${seeded.managedidentityid})`, { applicationid: ADMIN });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.applicationid, ADMIN);
  await store.transact(() => {
    store.state.dataverse.managedIdentities = [];
  });
  await org.reseed();
  assert.deepEqual(
    store.tableRows('managedidentity').map((row) => row.managedidentityid),
    [IDENTITY],
  );
  assert.equal((await call('GET', assembly)).body._managedidentityid_value, IDENTITY);
  assert.equal((await call('GET', `managedidentities(${IDENTITY})`)).body.version, 2);
  const service = serviceCall(store);
  assert.equal(service.binding, 'assembly');
  assert.equal(service.reason, 'bound');
  // Microsoft Learn ManagedIdentity table, SubjectScope option 1, including the published spelling.
  const scope = org.metadata.retrieveAttributeResponse('managedidentity', 'subjectscope').AttributeMetadata;
  assert.equal(
    scope.OptionSet.Options.find((option) => option.Value === 1).Label.UserLocalizedLabel.Label,
    'EnviornmentScope',
  );
});

test('a persisted simulator mapping updates its previous choice label and retires a prior tenant seed', () => {
  const store = { state: emptyState() };
  const identities = [{ clientId: CLIENT, displayName: 'Fixture' }];
  const [before] = seedManagedIdentityRows(store, { tenantId: ADMIN, identities });
  delete store.state.dataverse.seededManagedIdentityIds;
  const field = store.state.mappings.managedidentity.fields.subjectscope;
  field.options[1].label = 'EnvironmentScope';
  const rows = seedManagedIdentityRows(store, { tenantId: PACKAGE, identities });
  assert.equal(field.options[1].label, 'EnviornmentScope');
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].managedidentityid, before.managedidentityid);
  field.options[1].label = 'Custom scope';
  seedManagedIdentityRows(store, { tenantId: PACKAGE, identities });
  assert.equal(field.options[1].label, 'Custom scope');
});

test('a retired simulator id can be reused by an independently created Dataverse record', () => {
  const store = { state: emptyState() };
  const tenantId = ADMIN;
  const identities = [{ clientId: CLIENT, displayName: 'Fixture' }];
  const [before] = seedManagedIdentityRows(store, { tenantId, identities });
  const rows = seedManagedIdentityRows(store, { tenantId });
  assert.equal(rows.length, 0);
  const replacement = { ...before, name: 'Created separately', version: 2 };
  rows.push({ ...replacement });
  assert.deepEqual(seedManagedIdentityRows(store, { tenantId }), [replacement]);
  assert.deepEqual(seedManagedIdentityRows(store, { tenantId, identities }), [replacement]);
  assert.deepEqual(seedManagedIdentityRows(store, { tenantId }), [replacement]);
});

function serviceCall(store, explicitId) {
  const diagnostics = [];
  const scopes = ['sensitive-scope'];
  const args = explicitId ? [{ $type: 'Guid', value: explicitId }, scopes] : [scopes];
  assert.throws(
    () =>
      dispatchSdkCall({
        store,
        assemblyId: ASSEMBLY,
        message: { method: 'IManagedIdentityService.AcquireToken', arguments: args },
        diagnostic: (entry) => diagnostics.push(entry),
      }),
    { code: 'LocalPluginManagedIdentityUnavailable', status: 501 },
  );
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].code, 'PLUGIN_CLR_MANAGED_IDENTITY');
  assert.doesNotMatch(JSON.stringify(diagnostics), /sensitive-scope|bbbbbbbb|88888888/i);
  return diagnostics[0];
}

// @test-kind security: neither overload can issue tokens or include scope text or requested ids in trace inputs
test('the host diagnoses only its registered bindings and refuses both managed identity overloads', () => {
  const assembly = { pluginassemblyid: ASSEMBLY, packageid: { id: PACKAGE } };
  const pkg = { pluginpackageid: PACKAGE };
  const identity = { managedidentityid: IDENTITY, credentialsource: 2, statecode: 0 };
  const spans = [];
  const store = {
    state: { tables: { pluginassembly: [assembly], pluginpackage: [pkg], managedidentity: [identity] } },
    traces: {
      enabled: true,
      wrap: (spec, run) => {
        spans.push({ ...spec, input: spec.input?.() });
        return run();
      },
    },
  };
  assert.equal(serviceCall({ state: { tables: {} } }).reason, 'assembly-unavailable');
  assert.equal(serviceCall(store).reason, 'unbound');
  pkg.managedidentityid = { id: IDENTITY };
  const matched = serviceCall(store, IDENTITY.toUpperCase());
  assert.equal(matched.reason, 'bound');
  assert.equal(matched.binding, 'package');
  assert.equal(serviceCall(store, CLIENT).reason, 'different-identity');
  identity.statecode = 1;
  assert.equal(serviceCall(store).reason, 'inactive');
  identity.statecode = 0;
  identity.credentialsource = 0;
  assert.equal(serviceCall(store).reason, 'credential-source');
  assembly.managedidentityid = CLIENT;
  assert.equal(serviceCall(store).reason, 'conflicting-bindings');
  delete pkg.managedidentityid;
  assert.equal(serviceCall(store).reason, 'missing-row');
  assert.equal(spans.length, 7);
  assert.doesNotMatch(JSON.stringify(spans), /sensitive-scope|bbbbbbbb|88888888/i);
});

// @test-kind security: a compiled plug-in with a bound assembly receives the local unsupported-service error
test(
  'a registered CLR step reports its own binding and cannot acquire an Azure token',
  { skip: CLR_SKIP },
  async (t) => {
    const sdk = clrSdk();
    const root = await makeTemporaryDirectory(join(tmpdir(), 'paq-clr-identity-'));
    ownedFixture(t).remove(() => rm(root, { recursive: true, force: true }));
    const source = join(root, 'Identity.cs');
    await writeFile(
      source,
      `using System;
using Microsoft.Xrm.Sdk;
namespace Fixture {
  public sealed class Probe : IPlugin {
    public void Execute(IServiceProvider provider) {
      var service = (IManagedIdentityService)provider.GetService(typeof(IManagedIdentityService));
      try { service.AcquireToken(new[] { "sensitive-scope" }); }
      catch (NotSupportedException e) {
        if (e.Message.Contains("LocalPluginManagedIdentityUnavailable")) return;
        throw;
      }
      throw new InvalidPluginExecutionException("Unexpected token service success");
    }
  }
}`,
    );
    compileClr(source, join(root, 'Identity.dll'), { references: [sdk] });
    const runtime = await prepareClrRuntime({
      trust: 'execute-local-assembly',
      root,
      assembly: 'Identity.dll',
      typeName: 'Fixture.Probe',
      sdkRoot: dirname(sdk),
      sdkAssembly: basename(sdk),
      cacheRoot: join(root, 'cache'),
      timeoutMs: ORDINARY_CLR_TIMEOUT_MS,
      serviceProfile: { userId: ADMIN, evidence: 'Invented local caller', grants: [] },
      context: { executionUserId: ADMIN, initiatingUserId: ADMIN, organizationId: ADMIN, businessUnitId: ADMIN },
    });
    const state = emptyState();
    state.mappings.x_item = {
      entitySet: 'x_items',
      idColumn: 'x_itemid',
      fields: { x_name: { dataverseType: 'nvarchar' } },
    };
    state.tables.x_item = [];
    state.tables.pluginassembly = [{ pluginassemblyid: ASSEMBLY, managedidentityid: IDENTITY }];
    state.tables.managedidentity = [{ managedidentityid: IDENTITY, statecode: 0, credentialsource: 2 }];
    const store = new DataStore({ state });
    const entries = [];
    await attachClrSteps(t, {
      store,
      runtime,
      diagnostic: (entry) => entries.push(entry),
      steps: [
        {
          id: '30000000-0000-4000-8000-000000000081',
          enabled: true,
          entity: 'x_item',
          message: 'Create',
          stage: 20,
          rank: 1,
          mode: 0,
          supportedDeployment: 0,
          filteringAttributes: [],
          images: [],
          typeName: 'Fixture.Probe',
          assemblyId: ASSEMBLY,
        },
      ],
    });
    await store.create('x_item', { x_name: 'Fixture' }, { admin: true });
    const diagnostic = entries.find((entry) => entry.code === 'PLUGIN_CLR_MANAGED_IDENTITY');
    assert.equal(diagnostic?.reason, 'bound');
    assert.equal(diagnostic.binding, 'assembly');
    assert.doesNotMatch(JSON.stringify(entries), /sensitive-scope/i);
  },
);
