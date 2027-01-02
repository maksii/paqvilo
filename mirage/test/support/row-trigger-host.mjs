// One invented organization with a row-triggered cloud flow, whose rows are written through its local Web API.
import { DataStore, emptyState } from '../../lib/data.mjs';
import { startDataverseApi } from '../../lib/dataverse-api.mjs';
import { testSigningKey } from './signed-in-dataverse.mjs';
import { createOrganizationRuntime } from '../../lib/dataverse-organization.mjs';
import { dataverseSettings } from '../../lib/dataverse-settings.mjs';
import { createHostFlowRuns } from '../../lib/flow-runs.mjs';
import { operationCatalogue } from '../../lib/operation-catalogue.mjs';
import { createOrganizationBackend } from '../../lib/organization-backend.mjs';
import { sourceOrganizationExtensions } from '../../lib/source-organization-extensions.mjs';
import { pluginCatalogue } from '../../lib/exported-plugins.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';

const FLOW = '7a5e0000-0000-4000-8000-000000000011',
  OWNER = '7a5e0000-0000-4000-8000-000000000012',
  APP = '7a5e0000-0000-4000-8000-000000000013',
  CHILD = '7a5e0000-0000-4000-8000-000000000014',
  DATAVERSE = '/apis/shared_commondataserviceforapps',
  SECRET = 'PAQVILO_TEST_ROW_TRIGGER_SECRET';
const COLUMNS = {
  x_row: { x_name: 'string', x_note: 'string', x_count: 'integer', x_parent: 'lookup' },
  x_log: { x_name: 'string', x_trigger: 'memo' },
};

/** A "Run a child flow" action for the `child` of rowTriggerHost. */
export const callChild = (runAfter = {}) => ({
  type: 'Workflow',
  runAfter,
  inputs: { host: { workflowReferenceName: CHILD }, body: {} },
});
/** A "Create a row" action of the Dataverse connector. */
export const addRow = (table, columns, runAfter = {}) => ({
  type: 'OpenApiConnection',
  runAfter,
  inputs: {
    host: { apiId: DATAVERSE, operationId: 'CreateRecord' },
    parameters: {
      entityName: table + 's',
      ...Object.fromEntries(Object.entries(columns).map(([name, value]) => ['item/' + name, value])),
    },
  },
});
const LOG = {
  Log: addRow('x_log', { x_name: "@triggerOutputs()?['body/SdkMessage']", x_trigger: '@string(trigger())' }),
};

// The synchronous steps of x_row on Create: `steps` is { <stage>: handler }.
function createSteps(steps) {
  const registered = Object.keys(steps).map((stage) => ({
      id: `7a5e0000-0000-4000-8000-0000000001${stage}`,
      name: 'Invented Create ' + stage,
      entity: 'x_row',
      message: 'Create',
      stage: Number(stage),
      enabled: true,
      rank: 1,
      mode: 0,
      typeName: 'Contoso.Create' + stage,
      assemblyId: 'contoso',
      supportedDeployment: 0,
      filteringAttributes: [],
      images: [],
    })),
    handlers = new Map(registered.map(({ typeName, stage }) => [typeName, steps[stage]]));
  return {
    handlers,
    items: () =>
      pluginCatalogue({ plugins: { steps: registered }, handlers, overrides: {}, uploadedAssemblies: 'placeholder' }),
  };
}

/**
 * `trigger` { message, columns?, filter?, conditions? } and `actions` of the flow, which logs its trigger by default; `child` is the
 * definition of its child flow, `steps` are synchronous plug-in steps { <stage>: handler } on the Create of x_row and `rules` data
 * pack rules. Answers
 * { api(method, path, body?), create(row), settle(), turn(on), starts(), runs(), notes, store, owner }: starts() are the logged triggers since the
 * last call, as { message, body }.
 */
export async function rowTriggerHost(
  t,
  { message, columns, filter, conditions, actions = LOG, child, steps = {}, rules = [] },
) {
  const state = emptyState();
  for (const [name, fields] of Object.entries(COLUMNS)) {
    state.mappings[name] = {
      logicalName: name,
      entitySet: name + 's',
      idColumn: name + 'id',
      nameColumn: 'x_name',
      fields: Object.fromEntries(
        Object.entries(fields).map(([column, type]) => [
          column,
          type === 'lookup' ? { type, target: name, targets: [name] } : { type },
        ]),
      ),
      relationships:
        name === 'x_row' ? { x_Parent: { entity: 'x_row', from: 'x_parent', to: 'x_rowid', many: false } } : {},
    };
    state.tables[name] = [];
  }
  state.plugins = rules;
  const store = await new DataStore({ state }).init();
  process.env[SECRET] = 'Invented secret';
  t.after(() => delete process.env[SECRET]);
  const organization = await createOrganizationRuntime({
    store,
    extensions: await sourceOrganizationExtensions(),
    settings: dataverseSettings({
      enabled: true,
      applications: [
        {
          appId: APP,
          displayName: 'Invented client',
          secretEnvironmentVariable: SECRET,
          roles: ['System Administrator'],
        },
      ],
    }),
  });
  ownedFixture(t).add(() => organization.close());
  const parameters = {
    'subscriptionRequest/message': message,
    'subscriptionRequest/entityname': 'x_row',
    'subscriptionRequest/scope': 4,
    ...(columns ? { 'subscriptionRequest/filteringattributes': columns } : {}),
    ...(filter ? { 'subscriptionRequest/filterexpression': filter } : {}),
  };
  const trigger = {
    type: 'OpenApiConnectionWebhook',
    inputs: { host: { apiId: DATAVERSE, operationId: 'SubscribeWebhookTrigger' }, parameters },
    ...(conditions ? { conditions: conditions.map((expression) => ({ expression })) } : {}),
  };
  const definition = { properties: { definition: { triggers: { Row: trigger }, actions } } },
    workflow = { name: 'Invented row flow', file: '/invented/flow.json', active: true, definition },
    workflows = new Map([[FLOW, workflow]]),
    identities = new Map([
      [
        FLOW,
        {
          userId: OWNER,
          evidence: 'Invented flow owner',
          grants: [
            { entity: 'x_row', operations: ['read', 'create'] },
            { entity: 'x_log', operations: ['read', 'create'] },
          ],
        },
      ],
    ]),
    notes = [],
    runs = createHostFlowRuns({
      store,
      flowOf: (id) => (child && id === CHILD ? { definition: child, mode: 'exported' } : null),
    });
  runs.attach({ store });
  t.after(() => runs.close());
  const backend = await createOrganizationBackend({
    store,
    ...createSteps(steps),
    diagnostic: (note) => notes.push(note),
    operations: () => operationCatalogue({ portal: {}, workflows, handlers: { flowIdentities: identities } }),
    workflows: () => workflows,
    identities: () => identities,
  });
  ownedFixture(t).add(() => backend.close());
  const transport = await startDataverseApi({ organization, signingKey: testSigningKey() });
  ownedFixture(t).add(() => transport.close());
  const token = await fetch(transport.authority + '/oauth2/v2.0/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APP,
      client_secret: process.env[SECRET],
      scope: transport.origin + '/.default',
    }),
  }).then((response) => response.json());
  const api = async (method, route, body, type = 'application/json') => {
    const response = await fetch(`${transport.origin}/api/data/v9.2/${route}`, {
      method,
      headers: {
        authorization: `Bearer ${token.access_token}`,
        ...(body === undefined ? {} : { 'content-type': type }),
      },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      id: /\(([\da-f-]{36})\)/.exec(response.headers.get('odata-entityid') ?? '')?.[1],
      text,
    };
  };
  let seen = 0;
  return {
    api,
    owner: OWNER,
    notes,
    store,
    runs: () => runs.list({}),
    settle: () => backend.settle(),
    turn: (on) => {
      workflow.active = on;
    },
    create: async (row) => {
      const { id, status, text } = await api('POST', 'x_rows', row);
      if (status !== 204) throw new Error(`The row was not created: ${status} ${text}`);
      return id;
    },
    starts: async () => {
      await backend.settle();
      const rows = store.tableRows('x_log'),
        found = rows.slice(seen).map((row) => ({ message: row.x_name, ...JSON.parse(row.x_trigger) }));
      seen = rows.length;
      return found;
    },
  };
}
