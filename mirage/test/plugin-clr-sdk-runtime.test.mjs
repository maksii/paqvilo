// @test-kind compatibility: an original DLL compiled against the official Microsoft.Xrm.Sdk and Microsoft.Crm.Sdk.Proxy casts typed message responses, catches FaultException<OrganizationServiceFault> and resolves the documented plug-in services; no native capture of these calls yet
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createChangeLog } from '../lib/dataverse-changes.mjs';
import { runAtomic } from '../lib/dataverse-transaction-context.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { dispatchSdkCall, prepareClrRuntime } from '../lib/plugin-clr.mjs';
import { pluginCatalogue, runPluginPhase } from '../lib/exported-plugins.mjs';
import { ownedFixture, makeTemporaryDirectory, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import childProcess from 'node:child_process';
import { createTraceStore } from '../lib/trace-store.mjs';
import { createLocalMessageBus, messagingSettings } from '../lib/message-bus.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { stringifyExactJson } from '../lib/exact-numeric.mjs';
import { once } from 'node:events';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { attachClrSteps } from './fixtures/plugin-pipeline.mjs';
import { ownedClrRuntime } from './support/clr-workspace.mjs';

const objectId = '71000000-0000-0000-0000-000000000001';
// The response class follows the request class, as the recorded native sdkSurface scenario shows: WhoAmIRequest answers
// Microsoft.Crm.Sdk.Messages.WhoAmIResponse, new OrganizationRequest("WhoAmI") the base Microsoft.Xrm.Sdk.OrganizationResponse.
const SOURCE = `using System;using System.ServiceModel;using Microsoft.Xrm.Sdk;using Microsoft.Xrm.Sdk.Messages;using Microsoft.Xrm.Sdk.Metadata;using Microsoft.Xrm.Sdk.PluginTelemetry;using Microsoft.Crm.Sdk.Messages;
namespace Invented {public sealed class Probe:IPlugin {
static void Check(bool ok,string what){if(!ok)throw new InvalidPluginExecutionException("Probe failed: "+what);}
public void Execute(IServiceProvider p){
var c=(IPluginExecutionContext)p.GetService(typeof(IPluginExecutionContext));if((string)((Entity)c.InputParameters["Target"])["x_name"]!="probe")return;
var trace=(ITracingService)p.GetService(typeof(ITracingService));
var s=((IOrganizationServiceFactory)p.GetService(typeof(IOrganizationServiceFactory))).CreateOrganizationService(c.UserId);
var who=(WhoAmIResponse)s.Execute(new WhoAmIRequest());Check(who.UserId==c.UserId,"typed WhoAmI");
var untyped=s.Execute(new OrganizationRequest("WhoAmI"));Check(untyped.GetType()==typeof(OrganizationResponse)&&untyped.Results.Contains("UserId"),"untyped WhoAmI answers "+untyped.GetType().FullName);
var version=(RetrieveVersionResponse)s.Execute(new RetrieveVersionRequest());Check(version.Version=="9.2.99.1","RetrieveVersion "+version.Version);
var entity=(RetrieveEntityResponse)s.Execute(new RetrieveEntityRequest{LogicalName="x_item",EntityFilters=EntityFilters.Entity});Check(entity.EntityMetadata.LogicalName=="x_item","RetrieveEntity metadata");
var batch=new ExecuteMultipleRequest{Requests=new OrganizationRequestCollection(),Settings=new ExecuteMultipleSettings{ContinueOnError=true,ReturnResponses=true}};
var child=new Entity("x_item");child["x_name"]="batched";batch.Requests.Add(new CreateRequest{Target=child});batch.Requests.Add(new DeleteRequest{Target=new EntityReference("x_item",new Guid("80000000-0000-0000-0000-000000000009"))});
var multiple=(ExecuteMultipleResponse)s.Execute(batch);Check(multiple.IsFaulted&&multiple.Responses.Count==2,"ExecuteMultiple items");
Check(multiple.Responses[0].Response is CreateResponse&&((CreateResponse)multiple.Responses[0].Response).id!=Guid.Empty,"ExecuteMultiple typed item response");
Check(multiple.Responses[1].Fault.ErrorCode==unchecked((int)0x80040217),"ExecuteMultiple item fault");
try{s.Retrieve("x_nope",Guid.NewGuid(),new Microsoft.Xrm.Sdk.Query.ColumnSet(true));Check(false,"unknown table read");}catch(FaultException<OrganizationServiceFault> fault){trace.Trace("fault {0:x8}",fault.Detail.ErrorCode);}
var logger=(ILogger)p.GetService(typeof(ILogger));logger.LogInformation("Probe {Name} logged","invented");
Check(p.GetService(typeof(IEnvironmentVariableService))==null&&p.GetService(typeof(IOrganizationService))==null&&p.GetService(typeof(System.Collections.IList))==null,"unbound services are null");Check(p.GetService(typeof(IFeatureControlService))!=null&&p.GetService(typeof(IManagedIdentityService))!=null,"feature control and managed identity services");
var notifier=(IServiceEndpointNotificationService)p.GetService(typeof(IServiceEndpointNotificationService));notifier.Execute(new EntityReference("serviceendpoint",new Guid("76000000-0000-0000-0000-000000000001")),c);
try{notifier.Execute(new EntityReference("serviceendpoint",new Guid("76000000-0000-0000-0000-000000000002")),c);Check(false,"failing endpoint");}catch(FaultException<OrganizationServiceFault> fault){trace.Trace("endpoint fault {0:x8}",fault.Detail.ErrorCode);}
trace.Trace("probe completed");
}}}`;

// With `pooled`, the test that is given, one host runs every execution of the probe and ends before the folder of that
// test goes (support/clr-workspace.mjs: the host is a closer of the test, and its folder must be a remover). Without it
// every execution has its own host, as the organization of the last test starts them.
async function prepareProbe(root, sourceText, profile, pooled) {
  const sdk = clrSdk(),
    proxy = path.join(path.dirname(sdk), 'Microsoft.Crm.Sdk.Proxy.dll'),
    source = path.join(root, 'Probe.cs'),
    assembly = path.join(root, 'Probe.dll');
  await fs.writeFile(source, sourceText);
  compileClr(source, assembly, {
    references: [sdk, proxy, 'System.ServiceModel.dll', 'System.Runtime.Serialization.dll'],
  });
  const user = profile.userId;
  const runtime = await prepareClrRuntime({
    trust: 'execute-local-assembly',
    root,
    assembly: path.basename(assembly),
    typeName: 'Invented.Probe',
    sdkRoot: path.dirname(sdk),
    sdkAssembly: path.basename(sdk),
    cacheRoot: path.join(root, 'cache'),
    persistentHost: Boolean(pooled),
    serviceProfile: profile,
    context: { executionUserId: user, initiatingUserId: user, organizationId: user, businessUnitId: user },
  });
  return pooled ? ownedClrRuntime(pooled, runtime) : runtime;
}

// @test-kind compatibility: Learn database transactions, synchronous PreOperation joins the transaction but an outermost PreValidation does not
test(
  'a rejected Create leaves an SDK SetState committed only from top-level PreValidation',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-sdk-state-'));
    ownedFixture(t).remove(() => removeFixtureDirectory(root));
    const id = '72000000-0000-4000-8000-000000000001';
    const source = `using System;
using System.ServiceModel;
using Microsoft.Xrm.Sdk;
using Microsoft.Crm.Sdk.Messages;
namespace Invented {
  public sealed class Probe : IPlugin {
    public void Execute(IServiceProvider provider) {
      var c = (IPluginExecutionContext)provider.GetService(typeof(IPluginExecutionContext));
      if (c.MessageName == "SetStateDynamicEntity") throw new InvalidPluginExecutionException("PostOperation refused");
      var factory = (IOrganizationServiceFactory)provider.GetService(typeof(IOrganizationServiceFactory));
      var service = factory.CreateOrganizationService(c.UserId);
      var target = new EntityReference("x_item", new Guid("${id}"));
      try {
        service.Execute(new SetStateRequest {
          EntityMoniker = target, State = new OptionSetValue(1), Status = new OptionSetValue(2)
        });
      } catch (FaultException<OrganizationServiceFault> fault) {
        if (!fault.Message.Contains("PostOperation refused")) throw;
        ((Entity)c.InputParameters["Target"])["x_name"] = "caught";
        return;
      }
      var changed = service.Retrieve(target.LogicalName, target.Id, new Microsoft.Xrm.Sdk.Query.ColumnSet("statecode"));
      if (changed.GetAttributeValue<OptionSetValue>("statecode").Value != 1)
        throw new InvalidPluginExecutionException("SetState had no effect");
      throw new InvalidPluginExecutionException("Rejected after SetState at " + c.Stage + " transaction=" + c.IsInTransaction);
    }
  }
}`;
    const runtime = await prepareProbe(
      root,
      source,
      {
        userId: objectId,
        evidence: 'Invented SetState probe',
        grants: [{ entity: 'x_item', operations: ['read', 'update'] }],
      },
      t,
    );
    for (const [stage, boundary, refuseState] of [
      [10, 'plain', false],
      [20, 'plain', false],
      [10, 'changeset', false],
      [10, 'request', false],
      [20, 'request', false],
      [10, 'plain', true],
      [20, 'plain', true],
    ]) {
      const state = emptyState();
      state.mappings.x_item = {
        entitySet: 'x_items',
        idColumn: 'x_itemid',
        fields: { statecode: { dataverseType: 'state' }, statuscode: { dataverseType: 'status' } },
      };
      state.tables.x_item = [{ x_itemid: id, statecode: 0, statuscode: 1 }];
      const store = new DataStore({ state });
      const step = {
        id: '73000000-0000-4000-8000-000000000002',
        entity: 'x_item',
        message: 'Create',
        stage,
        rank: 1,
        mode: 0,
        typeName: 'Invented.Probe',
        enabled: true,
        assemblyId: 'invented',
        supportedDeployment: 0,
        filteringAttributes: [],
        images: [],
      };
      const steps = [step];
      if (refuseState)
        steps.push({
          ...step,
          id: '73000000-0000-4000-8000-000000000003',
          message: 'SetStateDynamicEntity',
          stage: 40,
        });
      await attachClrSteps(t, { store, steps, runtime });
      const changes = createChangeLog(store);
      ownedFixture(t).add(changes.close);
      const revision = changes.current();
      const create = () => store.create('x_item', { x_name: 'refuse' }, { admin: true });
      const result =
        boundary === 'plain'
          ? create()
          : runAtomic({ store, changes }, create, { pluginVisible: boundary === 'changeset' });
      const joined = boundary === 'changeset' || stage === 20;
      if (refuseState && !joined) {
        await result;
        assert.deepEqual(
          store.tableRows('x_item').map((row) => row.x_name),
          [undefined, 'caught'],
        );
      } else {
        await assert.rejects(
          result,
          refuseState
            ? (error) => error.details?.innerCode === '0x8009000c'
            : new RegExp('Rejected after SetState at ' + stage + ' transaction=' + (joined ? 'True' : 'False')),
        );
        assert.equal(store.tableRows('x_item').length, 1);
      }
      const item = store.tableRows('x_item').find((row) => row.x_itemid === id);
      assert.deepEqual([item.statecode, item.statuscode], !joined && !refuseState ? [1, 2] : [0, 1]);
      if (!refuseState)
        assert.deepEqual(await changes.since('x_item', revision), { changed: joined ? [] : [id], deleted: [] });
    }
  },
);

// @test-kind compatibility: Learn write-custom-azure-aware-plugin posts a modified context using the official SDK
test(
  'an Azure-aware DLL posts to a JSON queue and topic with distinct contexts and rollback',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-sdk-bus-'));
    ownedFixture(t).remove(() => removeFixtureDirectory(root));
    const endpointId = '76000000-0000-4000-8000-000000000011';
    const topicId = '76000000-0000-4000-8000-000000000013';
    const source = `using System;
using Microsoft.Xrm.Sdk;
namespace Invented {
  public sealed class Probe : IPlugin {
    public void Execute(IServiceProvider provider) {
      var c = (IPluginExecutionContext)provider.GetService(typeof(IPluginExecutionContext));
      var notifier = (IServiceEndpointNotificationService)provider.GetService(typeof(IServiceEndpointNotificationService));
      var endpoint = new EntityReference("serviceendpoint", new Guid(c.Mode == 0 ? "${endpointId}" : "${topicId}"));
      c.SharedVariables["number"] = 9007199254740993L;
      foreach (string marker in new [] { "first", "second" }) {
        c.SharedVariables["marker"] = marker;
        if (notifier.Execute(endpoint, c) != null)
          throw new InvalidPluginExecutionException("Unexpected listener response");
      }
      if ((string)((Entity)c.InputParameters["Target"])["x_name"] == "reject")
        throw new InvalidPluginExecutionException("Rejected after posting");
    }
  }
}`;
    const runtime = await prepareProbe(
      root,
      source,
      {
        userId: objectId,
        evidence: 'Invented Service Bus probe',
        grants: [{ entity: 'x_item', operations: ['read', 'create'] }],
      },
      t,
    );
    const state = emptyState();
    state.mappings.x_item = { entitySet: 'x_items', idColumn: 'x_itemid' };
    state.tables.x_item = [];
    state.tables.serviceendpoint = [
      {
        serviceendpointid: endpointId,
        name: 'Invented queue',
        contract: 6,
        messageformat: 2,
        authvalue: 'invented-auth-value',
        url: 'https://unused.example.test/',
      },
      { serviceendpointid: topicId, name: 'Invented topic', contract: 5, messageformat: 2 },
    ];
    const store = await new DataStore({ state }).init();
    const bus = createLocalMessageBus({ store });
    const step = {
      id: '73000000-0000-4000-8000-000000000012',
      entity: 'x_item',
      message: 'Create',
      stage: 20,
      rank: 1,
      mode: 0,
      typeName: 'Invented.Probe',
      enabled: true,
      assemblyId: 'invented',
      supportedDeployment: 0,
      filteringAttributes: [],
      images: [],
    };
    const asyncStep = { ...step, id: '73000000-0000-4000-8000-000000000014', stage: 40, mode: 1 };
    const { backend } = await attachClrSteps(t, {
      store,
      steps: [step, asyncStep],
      runtime,
      messaging: () => ({
        bus,
        settings: messagingSettings({ endpoints: { [endpointId]: 'local/items', 'Invented topic': 'local/updates' } }),
      }),
    });
    const create = (name) => store.create('x_item', { x_name: name }, { admin: true });
    await assert.rejects(create('reject'), /Rejected after posting/);
    assert.deepEqual(bus.peek('items'), []);
    const traces = createTraceStore({ settings: { level: 'full' } });
    store.traces = traces;
    const request = traces.start({ kind: 'http', name: 'POST /invented/items' });
    await traces.run(request, () => create('accept'));
    request.end();
    await backend.settle();
    const posts = bus.peek('items');
    assert.equal(posts.length, 2);
    assert.notEqual(posts[0].messageId, posts[1].messageId);
    assert.equal(posts[0].body.OperationId, posts[1].body.OperationId);
    assert.deepEqual(
      posts.map(({ body }) => body.SharedVariables.find((pair) => pair.key === 'marker').value),
      ['first', 'second'],
    );
    assert.equal(posts[0].properties.requestName, 'Create');
    assert.equal(posts[0].body.Stage, 20);
    assert.equal(posts[0].contentType, 'application/json');
    assert.match(stringifyExactJson(posts[0].body.SharedVariables), /9007199254740993/);
    assert.doesNotMatch(JSON.stringify(posts), /invented-auth-value|unused\.example\.test/);
    const { spans } = traces.tree(request.traceId);
    const sends = spans.filter(
      (span) => span.attributes?.transport === 'servicebus' && span.attributes.queue === 'items',
    );
    assert.deepEqual(sends.map((span) => span.attributes.messageId).sort(), posts.map((post) => post.messageId).sort());
    assert.doesNotMatch(JSON.stringify(spans), /invented-auth-value|unused\.example\.test/);
    const updates = bus.peek('updates');
    assert.equal(updates.length, 2);
    assert.equal(updates[0].body.Mode, 1);
    assert.equal(updates[0].body.Stage, 40);
    assert.equal(
      store.tableRows('asyncoperation').find((job) => job.owningextensionid?.id === asyncStep.id)?.statuscode,
      30,
    );
  },
);

// @test-kind contract+security: explicit SDK posts require a compatible local mapping and an active store transaction
test('SDK queue posts reject incompatible endpoints and never dispatch through a network bus', async (t) => {
  const id = '76000000-0000-4000-8000-000000000015';
  const state = emptyState();
  state.tables.serviceendpoint = [{ serviceendpointid: id, contract: 2, messageformat: 2 }];
  const store = await new DataStore({ state }).init();
  const bus = createLocalMessageBus({ store });
  const messaging = { bus, settings: messagingSettings({ endpoints: { [id]: 'local/items' } }) };
  const backend = await createOrganizationBackend({ store, messaging });
  ownedFixture(t).add(() => backend.close());
  const post = () =>
    dispatchSdkCall({
      store,
      message: {
        method: 'IServiceEndpointNotificationService.Execute',
        arguments: [
          { $type: 'EntityReference', logicalName: 'serviceendpoint', id },
          JSON.stringify({ MessageName: 'Create', PrimaryEntityName: 'x_item' }),
        ],
      },
    });
  const unsupported = (error) => error.code === 'LocalPluginSdkUnsupported';
  assert.throws(post, /active store transaction/);
  await store.transact(() => {
    const endpoint = store.tableRows('serviceendpoint')[0];
    for (const messageformat of [1, 3, null]) {
      endpoint.messageformat = messageformat;
      assert.throws(post, unsupported);
    }
    endpoint.messageformat = 2;
    messaging.settings.endpoints = {};
    assert.throws(post, unsupported);
    const unexpected = () => assert.fail('unexpected external send');
    messaging.buses = {
      remote: { descriptor: { kind: 'servicebus-emulator' }, send: unexpected, sendInTransaction: unexpected },
    };
    messaging.settings.endpoints[id] = 'remote/items';
    assert.throws(post, unsupported);
    assert.deepEqual(bus.peek('items'), []);
    messaging.settings.endpoints[id] = 'local/items';
    assert.equal(post(), null);
  });
  assert.equal(bus.peek('items').length, 1);
});

// A loopback web hook receiver in its own process (the synchronous I/O bridge posts while this thread waits).
const RECEIVER = `import http from 'node:http';
const log = [];
http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    if (req.url === '/__log') { res.writeHead(200); res.end(JSON.stringify(log)); return; }
    log.push({ path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    res.writeHead(req.url.endsWith('/500') ? 500 : 200); res.end('');
  });
}).listen(0, '127.0.0.1', function () { process.send(this.address().port); });
`;
async function receiver(root) {
  const file = path.join(root, 'receiver.mjs');
  await fs.writeFile(file, RECEIVER);
  // The receiver reports its port over the IPC channel and stops when the test disconnects it.
  const child = childProcess.fork(file, [], { stdio: 'inherit' });
  const [port] = await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(([code]) => Promise.reject(new Error('receiver exited with ' + code))),
  ]);
  const origin = 'http://127.0.0.1:' + port;
  return {
    origin,
    log: () => fetch(origin + '/__log').then((response) => response.json()),
    stop: () => (child.exitCode === null && child.signalCode === null ? (child.kill(), once(child, 'exit')) : null),
  };
}

test(
  'an original DLL casts typed message responses, catches organization faults and uses the plug-in services',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-sdk-runtime-'));
    let hook, organization;
    // The organization closes, the receiver stops and the probe's host ends before their folder is removed: the folder
    // is a remover, which runs after every closer of the test.
    ownedFixture(t).add(async () => {
      await organization?.close();
      await hook?.stop();
    });
    ownedFixture(t).remove(() => removeFixtureDirectory(root));
    hook = await receiver(root);

    const state = emptyState();
    state.mappings.x_item = { entitySet: 'x_items', idColumn: 'x_itemid' };
    state.tables.x_item = [];
    state.tables.serviceendpoint = [
      {
        serviceendpointid: '76000000-0000-0000-0000-000000000001',
        name: 'Invented hook',
        url: hook.origin + '/hook',
        authtype: 5,
        authvalue: '',
        contract: 8,
      },
      {
        serviceendpointid: '76000000-0000-0000-0000-000000000002',
        name: 'Invented failing hook',
        url: hook.origin + '/500',
        authtype: 5,
        authvalue: '',
        contract: 8,
      },
    ];
    const store = await new DataStore({ state }).init();
    organization = await createOrganizationRuntime({
      store,
      settings: dataverseSettings({
        enabled: true,
        version: '9.2.99.1',
        users: [
          { objectId, domainname: 'probe@invented.test', fullname: 'Invented probe', roles: ['System Administrator'] },
        ],
      }),
    });
    const user = store.tableRows('systemuser').find((row) => row.fullname === 'Invented probe').systemuserid;
    const profile = {
      userId: user,
      evidence: 'Invented SDK runtime probe',
      grants: [{ entity: 'x_item', operations: ['read', 'create', 'update', 'delete'] }],
    };
    // No dependencies: the runtime supplies Microsoft.Crm.Sdk.Proxy from the SDK folder, as the sandbox does.
    const runtime = await prepareProbe(root, SOURCE, profile);
    assert.ok(runtime.files.some((file) => path.basename(file.path) === 'Microsoft.Crm.Sdk.Proxy.dll'));
    const step = {
        id: '73000000-0000-0000-0000-000000000001',
        name: 'Invented probe',
        assemblyId: 'invented-probe',
        enabled: true,
        entity: 'x_item',
        message: 'Create',
        stage: 10,
        rank: 1,
        mode: 0,
        supportedDeployment: 0,
        filteringAttributes: [],
        images: [],
        typeName: 'Invented.Probe',
      },
      runtimes = new Map([[step.id, runtime]]),
      notes = [];
    const items = pluginCatalogue({
      plugins: { steps: [step] },
      runtimes,
      overrides: { ['plugin-step:' + step.id]: { mode: 'clr' } },
    });
    store.setPluginPipeline((context) =>
      runPluginPhase({ ...context, store, runtimes, items, diagnostic: (note) => notes.push(note) }),
    );
    store.traces = createTraceStore({ settings: { level: 'summary' } });
    const request = store.traces.start({ kind: 'http', name: 'POST /invented', module: 'portal' });
    await store.traces.run(request, () =>
      dispatchSdkCall({
        store,
        profile,
        message: {
          method: 'Execute',
          userId: user,
          arguments: [
            {
              $type: 'OrganizationRequest',
              requestName: 'Create',
              parameters: {
                $type: 'ParameterCollection',
                values: {
                  Target: {
                    $type: 'Entity',
                    logicalName: 'x_item',
                    id: '00000000-0000-0000-0000-000000000000',
                    attributes: { x_name: 'probe' },
                  },
                },
              },
            },
          ],
        },
      }),
    );
    request.end();
    // Tracing: the step span carries the ILogger entries as telemetry events, and every SDK and service call is an sdk-call span.
    const { spans } = store.traces.tree(request.traceId);
    const stepSpan = spans.find((span) => span.kind === 'plugin-step');
    assert.deepEqual(
      stepSpan.events.filter((event) => event.type === 'telemetry').map((event) => event.message),
      ['Probe invented logged'],
    );
    const calls = spans
      .filter((span) => span.kind === 'sdk-call' && span.parentSpanId === stepSpan.spanId)
      .map((span) => span.name);
    for (const name of ['WhoAmI', 'RetrieveEntity', 'ExecuteMultiple', 'IServiceEndpointNotificationService.Execute'])
      assert.ok(calls.includes(name), name);
    const traces = notes.filter((note) => note.code === 'PLUGIN_CLR_TRACE').map((note) => note.message);
    // The unknown table reaches the plug-in as FaultException<OrganizationServiceFault> with the code the local Web API answers
    // for the same failure (0x8006088a); the native SDK code for an unknown table is not captured.
    assert.deepEqual(traces, ['fault 8006088a', 'endpoint fault 80040265', 'probe completed']);
    // IServiceEndpointNotificationService.Execute posted the plug-in's RemoteExecutionContext to the web hook.
    const posts = await hook.log();
    assert.deepEqual(
      posts.map((post) => post.path),
      ['/hook', '/500'],
    );
    assert.equal(posts[0].body.MessageName, 'Create');
    assert.equal(posts[0].body.PrimaryEntityName, 'x_item');
    assert.equal(posts[0].body.Stage, 10);
    assert.equal(posts[0].headers['x-ms-dynamics-request-name'], 'Create');
    assert.deepEqual(
      notes.filter((note) => note.code === 'PLUGIN_CLR_TELEMETRY').map(({ level, message }) => ({ level, message })),
      [{ level: 'Information', message: 'Probe invented logged' }],
    );
    // The PreValidation step's ExecuteMultiple Create committed with the probe row.
    assert.deepEqual(
      store
        .tableRows('x_item')
        .map((row) => row.x_name)
        .sort(),
      ['batched', 'probe'],
    );
  },
);
