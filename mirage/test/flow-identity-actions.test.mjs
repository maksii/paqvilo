// @test-kind contract: a flow that runs as a local user (flowIdentities objectId, or a connection of that user) performs bound and unbound actions with the user's security roles (mirage/docs/operations.md, Dataverse provider); a profile with explicit grants still needs an execute grant
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (n) => `44444444-4444-4444-8444-4444444445${String(n).padStart(2, '0')}`;
const [BOUND, UNBOUND, GUARDED, DO_WORK, TALLY, ACCOUNT, CONNECTED, UNDEFINED] = [1, 2, 3, 4, 5, 6, 7, 8].map(id);
const USER = '99999999-9999-4999-8999-999999999501';
const DATAVERSE = 'shared_commondataserviceforapps';
const ADMIN = 'System Administrator';

const flow = (flowId, name, operationId, parameters, reference) => ({
  [`Workflows/${name}.json`]: JSON.stringify({
    properties: {
      connectionReferences: reference
        ? { dv: { connection: { connectionReferenceLogicalName: reference }, api: { name: DATAVERSE } } }
        : {},
      definition: {
        triggers: { manual: { type: 'Request', kind: 'Http', inputs: { schema: {} } } },
        actions: {
          Act: {
            type: 'OpenApiConnection',
            runAfter: {},
            inputs: {
              host: {
                apiId: `/providers/Microsoft.PowerApps/apis/${DATAVERSE}`,
                operationId,
                ...(reference ? { connectionName: 'dv' } : {}),
              },
              parameters,
            },
          },
        },
      },
    },
  }),
  [`Workflows/${name}.json.data.xml`]: `<Workflow WorkflowId="{${flowId}}" Name="${name}"><Category>5</Category><StateCode>1</StateCode><JsonFileName>/Workflows/${name}.json</JsonFileName></Workflow>`,
});
const processAction = (actionId, name, table) => ({
  [`Workflows/${name}-${actionId}.xaml.data.xml`]: `<Workflow WorkflowId="{${actionId}}" Name="${name}"><Type>1</Type><StateCode>1</StateCode><Category>3</Category><PrimaryEntity>${table}</PrimaryEntity><UniqueName>${name}</UniqueName></Workflow>`,
});
const bound = {
  entityName: 'accounts',
  actionName: 'Microsoft.Dynamics.CRM.x_DoWork',
  recordId: "@triggerBody()?['accountId']",
};
const files = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>',
  ...processAction(DO_WORK, 'DoWork', 'account'),
  ...processAction(TALLY, 'Tally', 'none'),
  'customapis/x_Guarded/customapi.xml':
    '<customapi uniquename="x_Guarded"><bindingtype>0</bindingtype><isfunction>0</isfunction><name>x_Guarded</name><executeprivilegename>prvCreateAccount</executeprivilegename></customapi>',
  ...flow(BOUND, 'Bound', 'PerformBoundAction', bound),
  ...flow(UNBOUND, 'Unbound', 'PerformUnboundAction', { actionName: 'x_Tally' }),
  ...flow(GUARDED, 'Guarded', 'PerformUnboundAction', { actionName: 'x_Guarded' }),
  ...flow(UNDEFINED, 'Undefined', 'PerformUnboundAction', { actionName: 'x_Undefined' }),
  ...flow(CONNECTED, 'Connected', 'PerformBoundAction', bound, 'x_dataverse'),
};

/** run(flow) → the flow run's answer, with the flows running as identity and USER having these roles. */
async function host(t, { roles, identity = { objectId: USER } }) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-identity-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const flows = [BOUND, UNBOUND, GUARDED, UNDEFINED];
  const app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: [root],
    dataverse: {
      enabled: true,
      port: 0,
      users: [{ domainname: 'flow.owner@contoso.test', fullname: 'Flow Owner', objectId: USER, roles }],
    },
    connections: { x_dataverse: { connector: DATAVERSE, provider: 'dataverse', principal: { objectId: USER } } },
    watch: false,
    port: 0,
    packs: [
      {
        id: 'contoso-flows',
        name: 'Contoso',
        description: 'Invented',
        matches: () => true,
        presets: () => ({}),
        operationDefaults: Object.fromEntries(
          [...flows, CONNECTED].map((key) => [`cloud-flow:${key}`, { mode: 'exported' }]),
        ),
        flowIdentities: Object.fromEntries(flows.map((key) => [key, identity])),
        customApis: { x_Guarded: async () => ({ outputs: {} }), x_Undefined: async () => ({ outputs: {} }) },
      },
    ],
    initial: { version: 1, tables: { account: [{ accountid: ACCOUNT, name: 'Contoso', statecode: 0 }] } },
  });
  ownedFixture(t).add(() => app.close());
  return async (processId) => {
    const response = await fetch(`${app.url}/_sim/api/flow-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify({ processId, input: { accountId: ACCOUNT } }),
    });
    const { error, ...body } = await response.json();
    return { status: response.status, run: body.status, code: error?.code, message: error?.message };
  };
}
const succeeded = { status: 201, run: 'Succeeded', code: undefined, message: undefined };

test('a flow that runs as a user performs the actions that the roles of the user allow', async (t) => {
  const run = await host(t, { roles: [ADMIN] });
  for (const flowId of [BOUND, UNBOUND, GUARDED, CONNECTED]) assert.deepEqual(await run(flowId), succeeded, flowId);
  const undefinedApi = await run(UNDEFINED);
  assert.match(undefinedApi.message, /Resource not found .*'x_Undefined'.* neither a Solution nor a customapi row/);
});

test('a bound action needs read access to its row, and a guarded one its execute privilege', async (t) => {
  const run = await host(t, { roles: [] });
  for (const flowId of [BOUND, CONNECTED]) {
    const refused = await run(flowId);
    assert.equal(refused.run, undefined);
    assert.match(refused.message, /at Act: Principal user .*roleCount=0.* is missing prvReadAccount privilege/);
  }
  const guarded = await run(GUARDED);
  assert.match(guarded.message, /at Act: .*prvCreateAccount/);
  assert.equal(guarded.run, undefined);
});

test('a user who may read only own rows cannot perform an action on the row of another', async (t) => {
  const run = await host(t, { roles: ['Basic User'] });
  assert.match((await run(BOUND)).message, /does not have ReadAccess right\(s\) for record with id/);
  assert.deepEqual(await run(UNBOUND), succeeded);
});

test('explicit grants without execute are refused, whatever the roles of the user are', async (t) => {
  const grants = [{ entity: 'account', operations: ['read'] }];
  const run = await host(t, { roles: [ADMIN], identity: { userId: USER, evidence: 'Invented', grants } });
  for (const [flowId, name] of [
    [BOUND, 'x_DoWork'],
    [UNBOUND, 'x_Tally'],
  ])
    assert.deepEqual(await run(flowId), {
      status: 403,
      run: undefined,
      code: 'LocalBackendPermissionDenied',
      message: `Local triggered flow actions failed at Act: Local backend profile denied execute on ${name}.`,
    });
});
