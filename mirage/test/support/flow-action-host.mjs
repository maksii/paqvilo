// A simulator with cloud flows of an invented Solution that run as one user, started over the administration API.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../../testing/owned-fixture.mjs';

const USER = '99999999-9999-4999-8999-999999999601';
const DOMAIN = 'flow.owner@contoso.test';
/** The systemuser row that Mirage makes of the user of the flows. */
export const FLOW_OWNER = '362f032b-7aed-5ee5-b3db-8e3ed82e9649';

/** An action of the Dataverse connector. */
export const dataverseAction = (operationId, parameters, extra = {}) => ({
  type: 'OpenApiConnection',
  runAfter: {},
  inputs: {
    host: { apiId: '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps', operationId },
    parameters,
  },
  ...extra,
});

const SOLUTION =
  '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>';
const workflowFiles = ([id, actions], index) => {
  const file = `Workflows/Flow${index}.json`,
    definition = { triggers: { manual: { type: 'Request', kind: 'Http', inputs: { schema: {} } } }, actions };
  return [
    [file, JSON.stringify({ properties: { connectionReferences: {}, definition } })],
    [
      `${file}.data.xml`,
      `<Workflow WorkflowId="{${id}}" Name="Flow${index}"><Category>5</Category><StateCode>1</StateCode><JsonFileName>/${file}</JsonFileName></Workflow>`,
    ],
  ];
};

/** flows: { flow id: actions }. Returns run(flow id, input) → the body of the flow's Response. */
export async function flowActionHost(
  t,
  { flows, files = {}, roles = ['System Administrator'], pack = {}, ...options },
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-actions-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const written = [
    ['Other/Solution.xml', SOLUTION],
    ...Object.entries(files),
    ...Object.entries(flows).flatMap(workflowFiles),
  ];
  for (const [name, text] of written) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const each = (value) => Object.fromEntries(Object.keys(flows).map((id) => value(id)));
  const app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: [root],
    dataverse: {
      enabled: true,
      port: 0,
      users: [{ domainname: DOMAIN, fullname: 'Flow Owner', objectId: USER, roles }],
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
        operationDefaults: each((id) => [`cloud-flow:${id}`, { mode: 'exported' }]),
        flowIdentities: each((id) => [id, { objectId: USER }]),
        ...pack,
      },
    ],
    initial: { version: 1, tables: {} },
    ...options,
  });
  ownedFixture(t).add(() => app.close());
  return async (processId, input = {}) => {
    const response = await fetch(`${app.url}/_sim/api/flow-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify({ processId, input }),
    });
    const answer = await response.json();
    assert.equal(answer.status, 'Succeeded', JSON.stringify(answer));
    return answer.response?.body ?? answer.body ?? answer;
  };
}
