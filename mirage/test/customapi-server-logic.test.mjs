// @test-kind unproven: local Server Logic model informed by https://olashyn.dev/server-logic-custom-apis/, without a hosted replay
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { install } from '../lib/dataverse-customapi.mjs';
import { organizationCustomApi, runExportedServerLogic } from '../lib/exported-operations.mjs';
import { pluginInvocationSdkParent } from '../lib/plugin-execution-lifetime.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { attachClrSteps } from './fixtures/plugin-pipeline.mjs';

const id = (n) => `43000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const empty = '00000000-0000-0000-0000-000000000000';
const name = 'invented_ReportCaller';
// A declared argument of the same name remains ordinary input. It cannot select the session contact.
const payload = { portalContactId: id(10) };

async function callerPlugin(root) {
  const sdk = clrSdk();
  const source = path.join(root, 'Caller.cs');
  const assembly = path.join(root, 'Caller.dll');
  await fs.writeFile(
    source,
    `using System;
using Microsoft.Xrm.Sdk;
namespace Invented {
  public sealed class Caller : IPlugin {
    public void Execute(IServiceProvider services) {
      var c = (IPluginExecutionContext2)services.GetService(typeof(IPluginExecutionContext));
      c.OutputParameters["Reply"] = String.Join("|", c.IsPortalsClientCall, c.PortalsContactId, c.UserId, c.InitiatingUserId);
    }
  }
}`,
  );
  compileClr(source, assembly, { references: [sdk] });
  return {
    trust: 'execute-local-assembly',
    root,
    assembly: path.basename(assembly),
    typeName: 'Invented.Caller',
    sdkRoot: path.dirname(sdk),
    sdkAssembly: path.basename(sdk),
    cacheRoot: path.join(root, 'cache'),
    serviceProfile: { userId: id(1), evidence: 'Invented caller', grants: [] },
    context: {
      executionUserId: id(1),
      initiatingUserId: id(1),
      organizationId: id(1),
      businessUnitId: id(1),
      mainOperationStepId: id(2),
      mainOperationStepEvidence: 'Invented caller step',
    },
  };
}

async function fixture(t, clr) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paq-server-logic-caller-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const handler = (ctx) => {
    const parent = pluginInvocationSdkParent(f.store).values;
    assert.equal(ctx.inputs.portalContactId, payload.portalContactId);
    assert.equal(ctx.caller.systemuserid, parent.UserId.value);
    assert.equal(ctx.isPortalsClientCall, parent.IsPortalsClientCall);
    assert.equal(ctx.portalsContactId, parent.PortalsContactId.value);
    const reply = [ctx.isPortalsClientCall, ctx.portalsContactId, parent.UserId.value, parent.InitiatingUserId.value];
    return { outputs: { Reply: reply.join('|') } };
  };
  const f = await contractModuleFixture(t, {
    tables: {
      customapi: [
        {
          customapiid: id(1),
          uniquename: name,
          bindingtype: 0,
          isfunction: false,
          allowedcustomprocessingsteptype: clr ? 0 : 2,
          ...(clr ? { plugintypeid: id(1) } : {}),
        },
      ],
      customapirequestparameter: [
        { customapirequestparameterid: id(4), customapiid: id(1), uniquename: 'portalContactId', type: 10 },
      ],
      customapiresponseproperty: [
        { customapiresponsepropertyid: id(3), customapiid: id(1), uniquename: 'Reply', type: 10 },
      ],
      plugintype: [{ plugintypeid: id(1), typename: 'Invented.Caller', pluginassemblyid: id(1) }],
      pluginassembly: [{ pluginassemblyid: id(1), name: 'Caller' }],
    },
    extension: {
      name: 'customapi',
      async install(api, options) {
        await install(api, options).ready;
      },
    },
    options: clr
      ? { pluginRuntimes: new Map([[id(1), await callerPlugin(root)]]) }
      : { handlers: new Map([[name.toLowerCase(), { handler }]]) },
  });
  const principal = f.store.tableRows('systemuser').find((user) => user.applicationid).systemuserid;
  const steps = [];
  if (!clr) {
    const post = {
      id: id(5),
      enabled: true,
      entity: null,
      message: name,
      stage: 40,
      mode: 0,
      rank: 1,
      supportedDeployment: 0,
      filteringAttributes: [],
      images: [],
      typeName: 'Invented.Post',
      assemblyId: id(1),
      customApi: { name, bindingType: 0, allowedCustomProcessingStepType: 2, isFunction: false },
    };
    await attachClrSteps(t, {
      store: f.store,
      steps: [post],
      handlers: new Map([
        [
          post.typeName,
          ({ context }) => {
            const parent = pluginInvocationSdkParent(f.store).values;
            assert.equal(parent.IsPortalsClientCall, context.IsPortalsClientCall);
            assert.equal(parent.PortalsContactId.value, context.PortalsContactId);
            steps.push(
              [context.IsPortalsClientCall, context.PortalsContactId, context.UserId, context.InitiatingUserId].join(
                '|',
              ),
            );
          },
        ],
      ]),
    });
  }
  const organization = { store: f.store, api: f.api, registry: f.api.registry };
  const services = { invokeCustomApi: organizationCustomApi(organization, { principal }) };
  const file = path.join(root, 'logic.js');
  await fs.writeFile(
    file,
    `function post(){return Server.Connector.Dataverse.InvokeCustomApi('post','invented_ReportCaller',Server.Context.Body);}
function summary(){return post();}`,
  );
  async function invoke(operation, identity) {
    const response = JSON.parse(
      await runExportedServerLogic({
        record: { name: 'invented', file: await fs.realpath(file) },
        portal: { settings: {}, website: { name: 'Invented', id: id(8) } },
        store: f.store,
        body: JSON.stringify(payload),
        identity,
        method: operation === 'post' ? 'POST' : 'GET',
        operation,
        timeout: 30000,
        services,
      }),
    );
    assert.equal(response.StatusCode, 200, JSON.stringify(response));
    return JSON.parse(response.Body).Reply.toLowerCase();
  }
  const direct = async () => (await f.json(await f.request('POST', '/' + name, payload), 200)).Reply.toLowerCase();
  return { principal, invoke, direct, steps };
}

for (const clr of [false, true]) {
  test(
    `Server Logic supplies the visitor separately from the ${clr ? 'CLR' : 'JavaScript'} Custom API principal`,
    { skip: clr && CLR_SKIP },
    async (t) => {
      const { principal, invoke, direct, steps } = await fixture(t, clr);
      const expected = (portal, contact) => [portal, contact, principal, principal].join('|');
      assert.equal(await invoke('post', { id: id(6), contactId: id(7) }), expected(true, id(7)));
      assert.equal(await invoke('summary', { id: id(9) }), expected(true, id(9)));
      assert.equal(await invoke('post', { id: null }), expected(true, empty));
      assert.equal(await direct(), expected(false, empty));
      if (!clr)
        assert.deepEqual(steps, [
          expected(true, id(7)),
          expected(true, id(9)),
          expected(true, empty),
          expected(false, empty),
        ]);
    },
  );
}
