// @test-kind observation: hosted F2 session as documented in mirage/docs/dataverse-plugins.md (Portal context: a portal call reports IsPortalsClientCall true and PortalsContactId the signed-in contact in its asynchronous jobs) and a read-only hosted observation (records an asynchronous PostOperation step wrote during a portal Web API update show the portal contact as their creator); its UserId and InitiatingUserId are the site's host application user, as the same documented capture reports for asynchronous jobs
// Invented schema; the portal authorization is a stub of portal-authorization.mjs (readerUser, principalId,
// applicationUserId) as in plugin-portal-caller.test.mjs. The portal write takes the store write options a portal Web
// API update passes (webapi-handler.mjs writeOptions portalRequest).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import { DataStore, emptyState } from '../lib/data.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { prepareClrRuntime } from '../lib/plugin-clr.mjs';
import { portalRecordWrites } from '../lib/portal-record-writes.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { createScheduler, fixedClock } from '../lib/runtime-clock.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';

const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const APP_USER = id(0xa1),
  MAPPED_USER = id(0xb1),
  SERVICE_USER = id(1),
  CONTACT = '20000000-0000-4000-8000-000000000001',
  EMPTY = '00000000-0000-0000-0000-000000000000';
const visitor = { id: CONTACT, contactId: CONTACT, roles: [] };

function portalStore() {
  const state = emptyState();
  for (const entity of ['widget', 'audit']) {
    state.mappings[entity] = { entitySet: entity + 's', idColumn: entity + 'id' };
    state.tables[entity] = [];
  }
  state.tables.systemuser = [
    { systemuserid: APP_USER, fullname: '# Portals-invented' },
    { systemuserid: MAPPED_USER, fullname: 'Mapped visitor' },
    { systemuserid: SERVICE_USER, fullname: 'Service user' },
  ];
  state.settings = { ...state.settings, permissionMode: 'permissive' };
  const store = new DataStore({ state });
  store.portalAuthorization = {
    describe: () => ({ model: 'enhanced' }),
    assertWriterReads: () => {},
    principalId: () => MAPPED_USER,
    readerUser: () => ({ systemuserid: MAPPED_USER }),
    applicationUserId: () => APP_USER,
  };
  return store;
}

const asyncStep = (typeName) => ({
  id: id(2),
  entity: 'widget',
  message: 'Create',
  stage: 40,
  mode: 1,
  typeName,
  enabled: true,
  rank: 1,
  assemblyId: 'invented',
  supportedDeployment: 0,
  filteringAttributes: [],
  images: [],
});

const queuedFrame = (store) => {
  const job = store.tableRows('asyncoperation').at(-1);
  return v8.deserialize(Buffer.from(JSON.parse(job.data).event, 'base64')).frame;
};

test("a portal create's queued asynchronous job keeps the portal call's contact on its frame", async (t) => {
  const store = portalStore(),
    scheduler = createScheduler({ clock: fixedClock(), manual: true });
  const handlers = new Map([['Invented.Noop', () => {}]]);
  const items = pluginCatalogue({ plugins: { steps: [asyncStep('Invented.Noop')] }, handlers });
  const backend = await createOrganizationBackend({ store, scheduler, items: () => items, handlers });
  ownedFixture(t).add(() => backend.close());
  await store.transact(() =>
    portalRecordWrites(store, { portalRequest: true }).create('widget', { title: 'From the portal' }, visitor),
  );
  const portal = queuedFrame(store);
  assert.equal(portal.portalCallContactId, CONTACT);
  assert.equal(portal.portalCallerUserId, APP_USER);
  await scheduler.runDue();
  await store.create('widget', { title: 'From the service' }, { admin: true, systemUserId: SERVICE_USER });
  const service = queuedFrame(store);
  assert.equal(service.portalCallContactId ?? null, null);
  assert.equal(service.portalCallerUserId ?? null, null);
  await scheduler.runDue();
});

test(
  'an asynchronous original CLR step of a portal create reports IsPortalsClientCall and the contact; a service create does not',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-async-portal-'));
    let backend;
    ownedFixture(t).add(async () => {
      await backend?.close();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const sdk = clrSdk(),
      source = path.join(root, 'AsyncPortal.cs'),
      assembly = path.join(root, 'AsyncPortal.dll');
    await fs.writeFile(
      source,
      `using System;using Microsoft.Xrm.Sdk;
namespace Invented {public sealed class AsyncPortal:IPlugin {public void Execute(IServiceProvider p){
var c=(IPluginExecutionContext2)p.GetService(typeof(IPluginExecutionContext));
if(c.Mode!=1||c.Stage!=40)throw new Exception("Expected an asynchronous PostOperation context");
var s=((IOrganizationServiceFactory)p.GetService(typeof(IOrganizationServiceFactory))).CreateOrganizationService(null);
var row=new Entity("audit");
row["title"]=((Entity)c.InputParameters["Target"]).GetAttributeValue<string>("title");
row["portal"]=c.IsPortalsClientCall;row["contact"]=c.PortalsContactId.ToString();
row["user"]=c.UserId.ToString();row["initiating"]=c.InitiatingUserId.ToString();
s.Create(row);
}}}`,
    );
    compileClr(source, assembly, { references: [sdk, 'System.Runtime.Serialization.dll'] });
    const runtime = await prepareClrRuntime({
      trust: 'execute-local-assembly',
      root,
      assembly: 'AsyncPortal.dll',
      typeName: 'Invented.AsyncPortal',
      sdkRoot: path.dirname(sdk),
      sdkAssembly: path.basename(sdk),
      cacheRoot: path.join(root, 'cache'),
      serviceProfile: {
        userId: SERVICE_USER,
        evidence: 'Invented asynchronous portal context',
        grants: [{ entity: 'audit', operations: ['create'] }],
      },
      persistentHost: true,
      context: { initiatingUserId: SERVICE_USER, organizationId: SERVICE_USER, businessUnitId: SERVICE_USER },
    });
    const store = portalStore(),
      scheduler = createScheduler({ clock: fixedClock(), manual: true });
    const step = asyncStep('Invented.AsyncPortal'),
      handlers = new Map(),
      runtimes = new Map([[step.id, runtime]]),
      descriptors = new Map([[step.id, runtime.descriptor]]);
    const items = pluginCatalogue({
      plugins: { steps: [step] },
      handlers,
      runtimes,
      descriptors,
      overrides: { ['plugin-step:' + step.id]: { mode: 'clr' } },
    });
    backend = await createOrganizationBackend({
      store,
      scheduler,
      items: () => items,
      handlers,
      runtimes,
      descriptors,
    });

    await store.transact(() =>
      portalRecordWrites(store, { portalRequest: true }).create('widget', { title: 'From the portal' }, visitor),
    );
    await scheduler.runDue();
    await store.create('widget', { title: 'From the service' }, { admin: true, systemUserId: SERVICE_USER });
    await scheduler.runDue();

    const jobs = store.tableRows('asyncoperation');
    assert.deepEqual(
      jobs.map((job) => job.statuscode),
      [30, 30],
      jobs.map((job) => job.message).join('\n'),
    );
    const audit = Object.fromEntries(store.tableRows('audit').map((row) => [row.title, row]));
    const portal = audit['From the portal'],
      service = audit['From the service'];
    t.diagnostic(JSON.stringify({ portal, service }));
    assert.equal(portal.portal, true);
    assert.equal(String(portal.contact).toLowerCase(), CONTACT);
    // UserId and InitiatingUserId: the portal call's host application user, as its synchronous steps report.
    assert.equal(String(portal.user).toLowerCase(), APP_USER);
    assert.equal(String(portal.initiating).toLowerCase(), APP_USER);
    assert.equal(service.portal, false);
    assert.equal(String(service.contact).toLowerCase(), EMPTY);
    assert.equal(String(service.user).toLowerCase(), SERVICE_USER);
  },
);

// @test-kind unproven: a real-time workflow's operation keeps its portal call's facts (hosted F2 state 0 s0a/s0b, its
// synchronous steps); its asynchronous jobs are assumed to keep them as a direct portal call's jobs do
test("a real-time workflow operation of a portal call queues its asynchronous job with the call's contact", async (t) => {
  const store = portalStore(),
    scheduler = createScheduler({ clock: fixedClock(), manual: true });
  const handlers = new Map([['Invented.Noop', () => {}]]);
  const items = pluginCatalogue({ plugins: { steps: [asyncStep('Invented.Noop')] }, handlers });
  const backend = await createOrganizationBackend({ store, scheduler, items: () => items, handlers });
  ownedFixture(t).add(() => backend.close());
  await store.create(
    'widget',
    { title: 'From the workflow' },
    { admin: true, systemUserId: SERVICE_USER },
    { inheritedPortalCall: { contactId: CONTACT, callerUserId: APP_USER } },
  );
  const frame = queuedFrame(store);
  assert.equal(frame.portalCallContactId, CONTACT);
  assert.equal(frame.portalCallerUserId, APP_USER);
  await scheduler.runDue();
});
