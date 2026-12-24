// @test-kind observation: recorded on hosted cloud flows, 2026-12-24, two runs: what PerformUnboundAction RetrieveEnvironmentVariableSecretValue answers for usable, expired, disabled and missing secrets, a vault without a role, a variable without a value, a Text variable and an unknown, empty or null name, and what the failed action holds
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const FLOW = '44444444-4444-4444-8444-444444444601';
const USER = '99999999-9999-4999-8999-999999999601';
// The systemuser row that Mirage makes of USER; an allow list names it.
const OWNER = '362f032b-7aed-5ee5-b3db-8e3ed82e9649';
const VARIABLE = 'PAQVILO_TEST_FLOW_SECRET';
const VALUE = 'invented-flow-secret-5b2e';
const UNREADABLE = ['0x80040216', 'Error occurred while reading secret. See server logs for details.'];

const definition = {
  triggers: { manual: { type: 'Request', kind: 'Http', inputs: { schema: {} } } },
  actions: {
    Get: {
      type: 'OpenApiConnection',
      runAfter: {},
      inputs: {
        host: {
          apiId: '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps',
          operationId: 'PerformUnboundAction',
        },
        parameters: {
          actionName: 'RetrieveEnvironmentVariableSecretValue',
          'item/EnvironmentVariableName': "@triggerBody()?['name']",
        },
      },
    },
    Answer: {
      type: 'Response',
      runAfter: { Get: ['Succeeded', 'Failed'] },
      inputs: {
        statusCode: 200,
        body: {
          status: "@actions('Get')?['status']",
          statusCode: "@outputs('Get')?['statusCode']",
          body: "@body('Get')",
          error: "@actions('Get')?['error']",
        },
      },
    },
  },
};
const reference = (name) => `https://contoso-vault.vault.azure.net/secrets/${name}`;
const variable = (name, value, type = 100000005) => ({
  [`environmentvariabledefinitions/${name}/environmentvariabledefinition.xml`]: `<environmentvariabledefinition schemaname="${name}"><displayname default="${name}"/><type>${type}</type><secretstore>0</secretstore>${value ? `<defaultvalue>${value}</defaultvalue>` : ''}</environmentvariabledefinition>`,
});
const files = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>',
  'Workflows/Read.json': JSON.stringify({ properties: { connectionReferences: {}, definition } }),
  'Workflows/Read.json.data.xml': `<Workflow WorkflowId="{${FLOW}}" Name="Read"><Category>5</Category><StateCode>1</StateCode><JsonFileName>/Workflows/Read.json</JsonFileName></Workflow>`,
  ...variable('x_Usable', reference('usable')),
  ...variable('x_Expired', reference('expired')),
  ...variable('x_Disabled', reference('disabled')),
  ...variable('x_Deleted', reference('deleted')),
  ...variable('x_NoRole', reference('no-role')),
  ...variable('x_Empty', ''),
  ...variable('x_Text', 'plain', 100000000),
};
const entry = (extra) => ({ source: 'environment', variable: VARIABLE, allow: [OWNER], ...extra });

/** read(name) → what the flow answers about its action. */
async function host(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-secret-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  process.env[VARIABLE] = VALUE;
  t.after(() => delete process.env[VARIABLE]);
  const app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: [root],
    dataverse: {
      enabled: true,
      port: 0,
      users: [
        {
          domainname: 'flow.owner@contoso.test',
          fullname: 'Flow Owner',
          objectId: USER,
          roles: ['System Administrator'],
        },
      ],
    },
    secrets: {
      'contoso-vault/usable': entry(),
      'contoso-vault/expired': entry({ expiresOn: '2020-01-01T00:00:00Z' }),
      'contoso-vault/disabled': entry({ disabled: true }),
      'contoso-vault/no-role': entry({ allow: [] }),
    },
    watch: false,
    port: 0,
    packs: [
      {
        id: 'contoso-flows',
        name: 'Contoso',
        description: 'Invented',
        matches: () => true,
        presets: () => ({}),
        operationDefaults: { [`cloud-flow:${FLOW}`]: { mode: 'exported' } },
        flowIdentities: { [FLOW]: { objectId: USER } },
      },
    ],
    initial: { version: 1, tables: {} },
  });
  ownedFixture(t).add(() => app.close());
  const row = app.store.tableRows('systemuser').find((user) => user.domainname === 'flow.owner@contoso.test');
  assert.equal(row.systemuserid, OWNER);
  return async (input) => {
    const response = await fetch(`${app.url}/_sim/api/flow-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify({ processId: FLOW, input }),
    });
    const answer = await response.json();
    assert.equal(answer.status, 'Succeeded', JSON.stringify(answer));
    return answer.response?.body ?? answer.body ?? answer;
  };
}

test('a flow reads a usable and an expired secret, by a name in any case', async (t) => {
  const read = await host(t);
  for (const name of ['x_Usable', 'X_USABLE', 'x_Expired']) {
    const answer = await read({ name });
    assert.deepEqual([answer.status, answer.statusCode, answer.error ?? null], ['Succeeded', 200, null], name);
    assert.equal(answer.body.EnvironmentVariableSecretValue, VALUE, name);
  }
});

test('every refusal is an answer with status 400, and the action has no error of its own', async (t) => {
  const read = await host(t);
  for (const [name, code, message] of [
    ['x_Disabled', ...UNREADABLE],
    ['x_Deleted', ...UNREADABLE],
    ['x_NoRole', ...UNREADABLE],
    ['x_Empty', ...UNREADABLE],
    ['x_Text', '0x80040216', "Unsupported secret type '100000000' found."],
    ['x_Missing', '0x80040216', "No environment variable definition was found with schema name 'x_Missing'"],
    ['', '0x80040203', 'Expected non-empty string.'],
  ])
    assert.deepEqual(
      await read({ name }),
      { status: 'Failed', statusCode: 400, body: { error: { code, message } }, error: null },
      name,
    );
  const { body, ...rest } = await read({});
  assert.deepEqual(rest, { status: 'Failed', statusCode: 400, error: null });
  assert.equal(body.error.code, '0x80048d19');
  assert.ok(
    body.error.message.startsWith(
      "Error identified in Payload provided by the user for Entity :'', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : Microsoft.OData.ODataException: A null value was found for the property named 'EnvironmentVariableName', which has the expected type 'Edm.String[Nullable=False]'.",
    ),
    body.error.message,
  );
});

// @test-kind contract: a resumed run and a mock read the same failed action as the run that made the call
test('a refused read has no error after a resume and as a mock', async () => {
  const outputs = { statusCode: 400, body: { error: { code: UNREADABLE[0], message: UNREADABLE[1] } } };
  const run = (options) => executeFlowDefinition({ definition, input: { name: 'x_Usable' }, ...options });
  for (const options of [
    { context: { replay: ['Get'], journal: { Get: { status: 'Failed', outputs } } } },
    { steps: { Get: { mode: 'mock', status: 'Failed', outputs } } },
  ])
    assert.deepEqual((await run(options)).body, {
      status: 'Failed',
      statusCode: 400,
      body: outputs.body,
      error: null,
    });
});
