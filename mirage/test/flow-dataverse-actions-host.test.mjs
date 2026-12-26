// @test-kind contract: Paqvilo's flow identity grants and Dataverse connector actions (mirage/docs/operations.md, Dataverse provider)
// Through a running host: a flow's Dataverse connector PerformUnboundAction and PerformBoundAction run a pack
// custom API inside the run's change slot (the run owns it, so the handler joins its transaction instead of waiting on
// it), as the flow profile's systemuser with an execute grant naming the message. The flow designer exports action names
// with the Web API namespace and a grant names the message as documented or qualified; preflight lists the grants needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const UNBOUND = '77777777-7777-4777-8777-0000000000d1',
  BOUND = '77777777-7777-4777-8777-0000000000d2';
const USER = '77777777-7777-4777-8777-0000000000d3',
  WIDGET = '77777777-7777-4777-8777-0000000000d4',
  NOBODY = '77777777-7777-4777-8777-0000000000d5';
const DV = '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps';
const button = { manual: { type: 'Request', kind: 'Button', inputs: { schema: {} } } };
const flowFiles = (id, name, action, after = ['Succeeded', 'Failed']) => ({
  [`Workflows/${name}.json`]: JSON.stringify({
    properties: {
      definition: {
        triggers: button,
        actions: {
          Act: {
            type: 'OpenApiConnection',
            runAfter: {},
            inputs: { host: { apiId: DV, operationId: action.operationId }, parameters: action.parameters },
          },
          Reply: {
            type: 'Response',
            runAfter: { Act: after },
            inputs: { statusCode: 200, body: { status: "@actions('Act')['status']", outputs: "@outputs('Act')" } },
          },
        },
      },
    },
  }),
  [`Workflows/${name}.json.data.xml`]: `<Workflow WorkflowId="{${id}}" Name="${name}" Category="5" OnDemand="1" StateCode="1" JsonFileName="/Workflows/${name}.json" />`,
});
const customApi = (name, bound) => ({
  [`customapis/${name}/customapi.xml`]: `<customapi uniquename="${name}"><bindingtype>${bound ? 1 : 0}</bindingtype>${bound ? '<boundentitylogicalname>x_widget</boundentitylogicalname>' : ''}<isfunction>0</isfunction><name>${name}</name></customapi>`,
  [`customapis/${name}/customapirequestparameters/${name}.Text/customapirequestparameter.xml`]: `<customapirequestparameter uniquename="Text"><name>${name}.Text</name><type>10</type><isoptional>0</isoptional></customapirequestparameter>`,
  [`customapis/${name}/customapiresponseproperties/${name}.Result/customapiresponseproperty.xml`]: `<customapiresponseproperty uniquename="Result"><name>${name}.Result</name><type>10</type></customapiresponseproperty>`,
});
// prefix is the namespace of the exported action names.
const solutionFiles = (prefix, after) => ({
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedFlowActions</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  ...customApi('x_Echo', false),
  ...customApi('x_Close', true),
  ...flowFiles(
    UNBOUND,
    'Unbound',
    {
      operationId: 'PerformUnboundAction',
      parameters: { actionName: prefix + 'x_Echo', 'item/Text': 'hi' },
    },
    after,
  ),
  ...flowFiles(BOUND, 'Bound', {
    operationId: 'PerformBoundAction',
    parameters: { entityName: 'x_widgets', recordId: WIDGET, actionName: prefix + 'x_Close', 'item/Text': 'bye' },
  }),
});

async function host(t, profile, { prefix = '', after } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-dv-actions-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (dir, entries) => {
    for (const [name, text] of Object.entries(entries)) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), text);
    }
  };
  await write(path.join(root, 'solution'), solutionFiles(prefix, after));
  await write(path.join(root, 'portal'), {
    'website.yml': 'adx_websiteid: 77777777-7777-4777-8777-0000000000d6\nadx_name: Invented actions',
  });
  const pack = {
    id: 'fx-flow-actions',
    name: 'Invented',
    description: 'Invented',
    matches: () => true,
    presets: () => ({}),
    flowIdentities: { [UNBOUND]: profile, [BOUND]: profile },
    customApis: {
      x_Echo: async (ctx) => ({ outputs: { Result: 'echo:' + ctx.inputs.Text } }),
      x_Close: async (ctx) => ({ outputs: { Result: 'close:' + ctx.inputs.Text } }),
    },
  };
  const sim = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    watch: false,
    packs: [pack],
    initial: {
      version: 1,
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'enforce' },
      tables: {
        x_widget: [{ x_widgetid: WIDGET, x_name: 'Invented widget' }],
        systemuser: [
          { systemuserid: USER, fullname: 'Invented flow owner', domainname: 'owner@example.test', isdisabled: false },
        ],
      },
      mappings: {
        x_widget: { entitySet: 'x_widgets', idColumn: 'x_widgetid', fields: { x_name: { type: 'string' } } },
      },
    },
  });
  ownedFixture(t).add(() => sim.close());
  const call = async (method, suffix, payload) => {
    const response = await fetch(sim.url + '/_sim/api' + suffix, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf },
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: await response.json() };
  };
  for (const id of [UNBOUND, BOUND])
    assert.equal(
      (await call('PATCH', '/operations/' + encodeURIComponent('cloud-flow:' + id), { mode: 'exported' })).status,
      200,
    );
  return { sim, call, run: (processId) => call('POST', '/flow-runs', { processId }) };
}

const owner = (grants) => ({ userId: USER, evidence: 'Invented flow owner', grants });

test('PerformUnboundAction and PerformBoundAction run a pack custom API inside the flow run and answer its response', async (t) => {
  const { run } = await host(
    t,
    owner([
      { entity: 'x_widget', operations: ['read'] },
      { message: 'x_Echo', operations: ['execute'] },
      { message: 'x_Close', operations: ['execute'] },
    ]),
  );
  const unbound = await run(UNBOUND);
  assert.equal(unbound.status, 201, JSON.stringify(unbound.body));
  assert.deepEqual(unbound.body.response.body, {
    status: 'Succeeded',
    outputs: { statusCode: 200, body: { Result: 'echo:hi' } },
  });
  const bound = await run(BOUND);
  assert.equal(bound.status, 201, JSON.stringify(bound.body));
  assert.deepEqual(bound.body.response.body, {
    status: 'Succeeded',
    outputs: { statusCode: 200, body: { Result: 'close:bye' } },
  });
});

test('without an execute grant, or with a profile user that is no systemuser, the action fails 403 and never runs as SYSTEM', async (t) => {
  const { run } = await host(t, owner([{ entity: 'x_widget', operations: ['read'] }]));
  const denied = await run(UNBOUND);
  assert.equal(denied.body.response.body.status, 'Failed');
  assert.equal(denied.body.response.body.outputs.error.code, 'LocalBackendPermissionDenied');
  const { run: runAsNobody } = await host(t, {
    userId: NOBODY,
    evidence: 'Invented',
    grants: [{ message: 'x_Echo', operations: ['execute'] }],
  });
  const nobody = await runAsNobody(UNBOUND);
  assert.equal(nobody.body.response.body.outputs.error.code, 'LocalBackendIdentityRequired');
});

const read = { entity: 'x_widget', operations: ['read'] };
const execute = (message) => ({ message, operations: ['execute'] });
const qualified = { prefix: 'Microsoft.Dynamics.CRM.' };

test('bare and qualified message grants run the qualified action names a flow exports', async (t) => {
  for (const grants of [
    [read, execute('x_Echo'), execute('x_Close')],
    [read, execute('Microsoft.Dynamics.CRM.x_Echo'), execute('microsoft.dynamics.crm.X_CLOSE')],
  ]) {
    const { run } = await host(t, owner(grants), qualified);
    for (const id of [UNBOUND, BOUND]) {
      const answer = await run(id);
      assert.equal(answer.status, 201, JSON.stringify(answer.body));
      assert.equal(answer.body.response.body.status, 'Succeeded', JSON.stringify(answer.body.response.body));
    }
  }
});

test('a grant for another message does not authorize a qualified action name', async (t) => {
  const { sim, run } = await host(t, owner([read, execute('x_Close'), execute('x_Echo2')]), qualified);
  const denied = await run(UNBOUND);
  assert.equal(denied.body.response.body.status, 'Failed');
  assert.equal(denied.body.response.body.outputs.error.code, 'LocalBackendPermissionDenied');
  // A flow that does not handle the refusal: the request that started the run answers it.
  const { sim: strict, run: runStrict } = await host(t, owner([read, execute('x_Echo2')]), {
    ...qualified,
    after: ['Succeeded'],
  });
  const refused = await runStrict(UNBOUND);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'LocalBackendPermissionDenied');
  assert.match(refused.body.error.message, /at Act: Local backend profile denied execute on .*x_Echo\./);
  const kept = await (await fetch(`${strict.url}/_sim/api/flow-runs/${refused.body.runId}`)).json();
  assert.equal(kept.status, 'Failed');
  // The action's own refusal is the 403 an organization message call answers.
  await assert.rejects(
    async () =>
      sim.store.recordPipeline.executeMessageInternal({
        principal: owner([execute('x_Close')]),
        name: 'Microsoft.Dynamics.CRM.x_Echo',
      }),
    { status: 403, code: 'LocalBackendPermissionDenied' },
  );
});

test('preflight lists the grants each flow needs', async (t) => {
  const { call } = await host(t, owner([read]), qualified);
  const report = await call('GET', '/preflight');
  const details = (id) => report.body.requirements.find((row) => row.id === 'cloud-flow:' + id).details;
  assert.deepEqual(details(UNBOUND), { grants: [execute('x_Echo')], unresolved: [] });
  assert.deepEqual(details(BOUND), { grants: [read, execute('x_Close')], unresolved: [] });
});
