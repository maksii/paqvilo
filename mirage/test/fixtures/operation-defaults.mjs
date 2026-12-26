// An invented Solution: a Draft row flow, two activated ones on the same connection reference, and a registered plug-in
// step on an exported assembly. The pack gives the first two flows an identity; a rule models the step.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../api.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';
import { buildAssembly } from '../clr-assembly-fixture.mjs';

const id = (n) => `d6200000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const DRAFT = id(1),
  ACTIVE = id(2),
  STEP = id(3),
  OTHER = id(8);
const USER = id(4);
export const draftFlow = 'cloud-flow:' + DRAFT,
  activeFlow = 'cloud-flow:' + ACTIVE,
  otherFlow = 'cloud-flow:' + OTHER,
  step = 'plugin-step:' + STEP;
export const enabled = { mode: 'exported', activation: 'local-enabled' };

const API = '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps';
const dataverse = (operationId, parameters) => ({
  host: { apiId: API, operationId, connectionName: 'dv' },
  parameters,
});
const flow = (processId, name, state) => ({
  [`solution/Workflows/${name}.json`]: JSON.stringify({
    properties: {
      connectionReferences: { dv: { connection: { connectionReferenceLogicalName: 'x_shared' } } },
      definition: {
        triggers: {
          row: {
            type: 'OpenApiConnectionWebhook',
            inputs: dataverse('SubscribeWebhookTrigger', {
              'subscriptionRequest/message': 1,
              'subscriptionRequest/entityname': 'x_order',
              'subscriptionRequest/scope': 4,
            }),
          },
        },
        actions: {
          log: {
            type: 'OpenApiConnection',
            runAfter: {},
            inputs: dataverse('CreateRecord', { entityName: 'x_logs', 'item/x_name': name }),
          },
        },
      },
    },
  }),
  [`solution/Workflows/${name}.json.data.xml`]: `<Workflow WorkflowId="{${processId}}" Name="${name}" Category="5" StateCode="${state}" JsonFileName="/Workflows/${name}.json" />`,
});
const ASSEMBLY = 'Contoso.Orders';
const files = {
  'portal/website.yml': 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
  'portal/web-pages/home/Home.webpage.yml':
    'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_title: Home\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  [`solution/PluginAssemblies/${ASSEMBLY}/${ASSEMBLY}.xml`]: `<PluginAssembly PluginAssemblyId="{${id(6)}}"><Name>${ASSEMBLY}</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><FileName>/PluginAssemblies/${ASSEMBLY}/${ASSEMBLY}.dll</FileName><PluginTypes><PluginType PluginTypeId="{${id(7)}}"><TypeName>${ASSEMBLY}.Stamp</TypeName></PluginType></PluginTypes></PluginAssembly>`,
  [`solution/SdkMessageProcessingSteps/${STEP}.xml`]: `<SdkMessageProcessingStep SdkMessageProcessingStepId="{${STEP}}"><Name>Stamp order</Name><PluginTypeId>${id(7)}</PluginTypeId><SdkMessageName>Create</SdkMessageName><PrimaryEntity>x_order</PrimaryEntity><Stage>20</Stage><Rank>1</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment><StateCode>0</StateCode></SdkMessageProcessingStep>`,
  ...flow(DRAFT, 'Draft', 0),
  ...flow(ACTIVE, 'Active', 1),
  ...flow(OTHER, 'Other', 1),
};

export const linkedRule = {
  id: 'stamp-order',
  entity: 'x_order',
  operations: ['create'],
  pluginSteps: [STEP],
  set: { x_note: 'from the linked rule' },
};
/** The pack of the fixture; `exports` adds or replaces members. */
export const contoso = (exports) => ({
  id: 'contoso',
  name: 'Contoso',
  description: 'Invented',
  matches: () => true,
  presets: () => ({}),
  flowIdentities: Object.fromEntries(
    [DRAFT, ACTIVE].map((processId) => [
      processId,
      {
        userId: USER,
        evidence: 'Invented',
        grants: [
          { entity: 'x_order', operations: ['read'] },
          { entity: 'x_log', operations: ['create'] },
        ],
      },
    ]),
  ),
  ...exports,
});

const field = { type: 'string' };
const initial = {
  version: 1,
  mappings: {
    x_order: {
      entitySet: 'x_orders',
      idColumn: 'x_orderid',
      nameColumn: 'x_name',
      fields: { x_name: field, x_note: field },
    },
    x_log: { entitySet: 'x_logs', idColumn: 'x_logid', nameColumn: 'x_name', fields: { x_name: field } },
  },
  tables: { x_order: [], x_log: [] },
  permissions: [],
  plugins: [linkedRule, { id: 'second', entity: 'x_order', operations: ['create'], set: { x_name: 'second rule' } }],
  settings: { permissionMode: 'enforce' },
};

/** Writes the sources and answers `start(options)`: a runtime with calls to its administration API. */
export async function operationFixture(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-operation-defaults-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  await fs.writeFile(
    path.join(root, `solution/PluginAssemblies/${ASSEMBLY}/${ASSEMBLY}.dll`),
    buildAssembly({
      name: ASSEMBLY,
      typeRefs: ['System.Object', 'Microsoft.Xrm.Sdk.IPlugin'],
      typeDefs: [{ full: `${ASSEMBLY}.Stamp`, base: 'System.Object', interfaces: ['Microsoft.Xrm.Sdk.IPlugin'] }],
    }),
  );
  const start = async (options) => {
    const app = await createSimulator({
      sourceDir: path.join(root, 'portal'),
      solutionRoots: [path.join(root, 'solution')],
      projectRoot: root,
      initial: structuredClone(initial),
      uploadedAssemblies: 'clr',
      port: 0,
      watch: false,
      ...options,
    });
    owned.add(() => app.close());
    const base = (app.adminOrigin ?? app.url) + '/_sim/api';
    const call = async (route, method = 'GET', body) => {
      const { csrf } = await (await fetch(base + (options.runtime ? '/status' : '/state?summary=1'))).json();
      const response = await fetch(base + route, {
        method,
        headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, value: await response.json() };
    };
    const mode = async (key) => (await call('/operations')).value.items.find((item) => item.key === key)?.mode;
    /** Create an order; answers its note and name, and the names of the flows that logged it. */
    const order = async () => {
      const row = await app.store.create('x_order', { x_name: 'Order' }, { admin: true });
      await app.settle();
      const logs = app.store.tableRows('x_log').map((entry) => entry.x_name);
      return { note: row.x_note ?? null, name: row.x_name, logs: logs.sort() };
    };
    return Object.assign(app, { call, mode, order });
  };
  return { root, start };
}
