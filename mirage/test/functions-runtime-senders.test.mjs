// @test-kind contract: functions on the runtime's Service Bus receive what an exported cloud flow and a compiled plug-in send; a Node worker stands in for .NET functions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connectRuntimeServiceBus } from '../lib/functions-service-bus.mjs';
import { prepareClrRuntime } from '../lib/plugin-clr.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { attachClrSteps } from './fixtures/plugin-pipeline.mjs';
import { startEndpoints } from './support/azure-endpoints.mjs';
import { startAzureRuntime } from './support/azure-runtime.mjs';
import { start } from './support/functions-host-fixture.mjs';

const USER = '77777777-7777-4777-8777-0000000000d1';
const FLOW = '77777777-7777-4777-8777-0000000000d2';
const ENDPOINT = '77777777-7777-4777-8777-0000000000d3';
const STEP = '77777777-7777-4777-8777-0000000000d4';
const ITEM = { entitySet: 'x_items', idColumn: 'x_itemid' };
// The entities of the triggers in functions-fake-worker.mjs.
const local = {
  kind: 'local-queue',
  queues: { batch: {}, manual: {}, held: {}, poison: {}, off: {} },
  topics: { topic: { subscriptions: { all: {}, filtered: { filters: [{ to: 'billing' }] } } } },
};

/** The functions as a companion of the runtime with these endpoints. */
async function functions(t, endpoints) {
  const connectionString = endpoints.connectionStrings().serviceBus;
  const running = await start(t, {
    createDispatcher: ({ failed, signal }) => connectRuntimeServiceBus({ connectionString, failed, signal }),
  });
  // Before the runtime closes, which would end the host's connection.
  ownedFixture(t).add(() => running.host.close());
  return running;
}

test('a cloud flow sends to the functions that subscribe to a topic', async (t) => {
  const flow = {
    properties: {
      definition: {
        triggers: {
          row: {
            type: 'OpenApiConnectionWebhook',
            inputs: {
              host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'SubscribeWebhookTrigger' },
              parameters: {
                'subscriptionRequest/message': 1,
                'subscriptionRequest/entityname': 'x_item',
                'subscriptionRequest/scope': 4,
              },
            },
          },
        },
        actions: {
          send: {
            type: 'OpenApiConnection',
            inputs: {
              host: { apiId: '/apis/shared_servicebus', operationId: 'SendMessage' },
              parameters: {
                entityName: 'topic',
                'message/ContentData': "flow @{triggerBody()?['x_name']}",
                'message/ContentType': 'text/plain',
                'message/To': 'billing',
              },
            },
          },
        },
      },
    },
  };
  const startRuntime = await startAzureRuntime(t, {
    providers: { azureEndpoints: true, messaging: { local } },
    packs: [
      {
        id: 'invented-senders',
        name: 'Invented',
        description: 'The identity of the invented flow',
        matches: () => true,
        presets: () => ({}),
        flowIdentities: {
          [FLOW]: { userId: USER, evidence: 'Invented', grants: [{ entity: 'x_item', operations: ['read'] }] },
        },
      },
    ],
    initial: { version: 1, tables: { x_item: [] }, mappings: { x_item: ITEM }, permissions: [], plugins: [] },
  });
  const workflows = path.join(startRuntime.root, 'solution', 'Workflows');
  await fs.mkdir(workflows);
  await fs.writeFile(path.join(workflows, 'send.json'), JSON.stringify(flow));
  await fs.writeFile(
    path.join(workflows, 'send.json.data.xml'),
    `<Workflow WorkflowId="${FLOW}" Name="Invented sender"><StateCode>1</StateCode></Workflow>`,
  );
  const runtime = await startRuntime();
  const { drain, log } = await functions(t, runtime.azureEndpoints);
  await runtime.store.create('x_item', { x_name: 'seven' }, { admin: true });
  await runtime.settle();
  assert.equal((await drain()).idle, true);
  assert.deepEqual((await log()).toSorted(), ['all:flow seven:1', 'filtered:flow seven']);
});

const PLUGIN = `using System;
using Microsoft.Xrm.Sdk;
namespace Invented {
  public sealed class Sender : IPlugin {
    public void Execute(IServiceProvider provider) {
      var context = (IPluginExecutionContext)provider.GetService(typeof(IPluginExecutionContext));
      var notifier = (IServiceEndpointNotificationService)provider.GetService(typeof(IServiceEndpointNotificationService));
      context.SharedVariables["marker"] = "from the plug-in";
      notifier.Execute(new EntityReference("serviceendpoint", new Guid("${ENDPOINT}")), context);
      if ((string)((Entity)context.InputParameters["Target"])["x_name"] == "reject")
        throw new InvalidPluginExecutionException("Rejected after posting");
    }
  }
}`;

/** The compiled plug-in, ready to run. */
async function plugin(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-functions-plugin-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  const source = path.join(root, 'Sender.cs');
  await fs.writeFile(source, PLUGIN);
  const sdk = clrSdk();
  compileClr(source, path.join(root, 'Sender.dll'), { references: [sdk] });
  return prepareClrRuntime({
    trust: 'execute-local-assembly',
    root,
    assembly: 'Sender.dll',
    typeName: 'Invented.Sender',
    sdkRoot: path.dirname(sdk),
    sdkAssembly: path.basename(sdk),
    cacheRoot: path.join(root, 'cache'),
    serviceProfile: { userId: USER, evidence: 'Invented', grants: [{ entity: 'x_item', operations: ['create'] }] },
    context: { executionUserId: USER, initiatingUserId: USER, organizationId: USER, businessUnitId: USER },
  });
}

test('a plug-in posts to a function, unless its operation is rolled back', { skip: CLR_SKIP }, async (t) => {
  const { store, endpoints, providers } = await startEndpoints(t, {
    providers: { messaging: { local, endpoints: { [ENDPOINT]: 'local/batch' } } },
  });
  store.state.mappings.x_item = ITEM;
  store.state.tables.x_item = [];
  store.state.tables.serviceendpoint = [
    { serviceendpointid: ENDPOINT, name: 'Functions', contract: 2, messageformat: 2 },
  ];
  const { drain, log } = await functions(t, endpoints);
  const step = {
    id: STEP,
    entity: 'x_item',
    message: 'Create',
    stage: 20,
    rank: 1,
    mode: 0,
    typeName: 'Invented.Sender',
    enabled: true,
    assemblyId: 'invented',
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
  };
  await attachClrSteps(t, {
    store,
    steps: [step],
    runtime: await plugin(t),
    messaging: () => providers.messaging,
  });
  const create = (name) => store.create('x_item', { x_name: name }, { admin: true });
  await assert.rejects(create('reject'), /Rejected after posting/);
  await create('accept');
  assert.equal((await drain()).idle, true);
  const received = (await log()).map((entry) => JSON.parse(entry.slice('batch:'.length)));
  assert.deepEqual(
    received.map((body) => [
      body.MessageName,
      body.PrimaryEntityName,
      body.SharedVariables.find(({ key }) => key === 'marker').value,
    ]),
    [['Create', 'x_item', 'from the plug-in']],
  );
});
