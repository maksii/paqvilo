// @test-kind contract+security: a local Dataverse reference shares a role-scoped identity across exported flows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { sourceOrganizationExtensions } from '../lib/source-organization-extensions.mjs';
import { operationCatalogue } from '../lib/operation-catalogue.mjs';
import { connectionSettings, createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createOutbox } from '../lib/outbox.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const OWNER = '7a5e0000-0000-4000-8000-0000000000b1';
const RESTRICTED = '7a5e0000-0000-4000-8000-0000000000b2';
const REF = 'x_local';
const DV = 'shared_commondataserviceforapps';
const local = (objectId) => ({ provider: 'dataverse', principal: { objectId } });
const action = (operationId, parameters, after, connectionName = 'dv') => ({
  type: 'OpenApiConnection',
  ...(after ? { runAfter: { [after]: ['Succeeded'] } } : {}),
  inputs: { host: { apiId: '/apis/' + DV, operationId, connectionName }, parameters },
});

function workflow(id) {
  return {
    active: true,
    name: id,
    file: '/invented/' + id + '.json',
    definition: {
      properties: {
        connectionReferences: { dv: { connection: { connectionReferenceLogicalName: REF } } },
        definition: {
          triggers: {
            row: {
              ...action('SubscribeWebhookTrigger', {
                'subscriptionRequest/message': 1,
                'subscriptionRequest/entityname': 'x_widget',
                'subscriptionRequest/scope': 4,
              }),
              type: 'OpenApiConnectionWebhook',
            },
          },
          actions: {
            list: action('ListRecords', { entityName: 'x_widgets' }),
            log: action('CreateRecord', { entityName: 'x_audits', 'item/x_name': id }, 'list'),
            mark: action(
              'UpdateRecord',
              {
                entityName: 'x_widgets',
                recordId: "@triggerOutputs()?['body/x_widgetid']",
                'item/x_name': 'Marked',
              },
              'log',
            ),
          },
        },
      },
    },
  };
}

async function setup(t, count) {
  const state = emptyState();
  for (const name of ['x_widget', 'x_audit']) {
    state.mappings[name] = {
      logicalName: name,
      entitySet: name + 's',
      idColumn: name + 'id',
      nameColumn: 'x_name',
      fields: { x_name: { type: 'string' } },
    };
    state.tables[name] = [];
  }
  const store = await new DataStore({ state }).init();
  const core = await createOrganizationRuntime({
    store,
    settings: dataverseSettings({
      enabled: false,
      users: [
        { objectId: OWNER, domainname: 'owner@example.test', fullname: 'Flow Owner', roles: ['System Administrator'] },
        { objectId: RESTRICTED, domainname: 'limited@example.test', fullname: 'Caller', roles: [] },
      ],
    }),
    extensions: await sourceOrganizationExtensions(),
  });
  ownedFixture(t).add(() => core.close());
  const principals = store.recordPipeline.organizationApi.principals;
  const owner = principals.byObjectId(OWNER).systemuserid;
  const caller = principals.byObjectId(RESTRICTED).systemuserid;
  const workflows = new Map();
  for (let i = 0; i < count; i++) {
    const id = '7a5e0000-0000-4000-8000-0000000000' + String(i).padStart(2, '0');
    workflows.set(id, workflow(id));
  }
  const identities = new Map();
  const notes = [];
  const connections = connectionSettings({ [REF]: local(OWNER), x_other: local(RESTRICTED) });
  const outbox = createOutbox({ store });
  const connectors = createConnectorRuntime({ store, connections, outbox });
  const operations = () =>
    operationCatalogue({ portal: {}, workflows, handlers: { flowIdentities: identities }, connectors });
  const backend = await createOrganizationBackend({
    store,
    operations,
    workflows: () => workflows,
    identities: () => identities,
    connectors,
    diagnostic: (note) => notes.push(note),
  });
  ownedFixture(t).add(() => backend.close());
  const create = async () => {
    await store.create('x_widget', { x_name: 'Created' }, { admin: true, id: caller, systemUserId: caller });
    await backend.settle();
    return store.tableRows('x_audit');
  };
  return { workflows, operations, identities, store, notes, owner, caller, create, outbox };
}

test('ten activated flows execute through one local logical name with no per-flow grants or connection rows', async (t) => {
  const { workflows, operations, owner, create, notes, store } = await setup(t, 10);
  assert.deepEqual(
    operations().map((item) => item.mode),
    Array(10).fill('exported'),
  );
  const rows = await create();
  assert.equal(notes.filter((n) => n.code === 'FLOW_TRIGGER_COMPLETED').length, 10, JSON.stringify(notes));
  assert.deepEqual(rows.map((row) => row.x_name).sort(), [...workflows.keys()]);
  assert.ok(rows.every((row) => row.createdby.id === owner));
  assert.equal(store.tableRows('x_widget')[0].modifiedby.id, owner);
});

test('a per-flow override wins and an unbound external connector keeps its flow a placeholder', async (t) => {
  const { workflows, operations, identities, caller, create } = await setup(t, 2);
  const [first, second] = [...workflows.keys()];
  identities.set(first, {
    userId: caller,
    evidence: 'Explicit exception',
    grants: [
      { entity: 'x_widget', operations: ['read', 'update'] },
      { entity: 'x_audit', operations: ['read', 'create'] },
    ],
  });
  const properties = workflows.get(second).definition.properties;
  properties.connectionReferences.mail = { connectionReferenceLogicalName: REF };
  properties.definition.actions.log.inputs.host = {
    apiId: '/apis/x_mail',
    operationId: 'Send',
    connectionName: 'mail',
  };
  assert.deepEqual(
    operations().map((item) => item.mode),
    ['exported', 'placeholder'],
  );
  assert.deepEqual(
    (await create()).map((row) => row.createdby.id),
    [caller],
  );
});

// @test-kind contract: a chat or mail action that only sends needs no connection (mirage/docs/messaging-and-outbox.md)
test('a row flow with an unbound chat or mail connection runs when it only sends, and stays a placeholder when it reads or waits', async (t) => {
  const { workflows, operations, create, store, outbox, notes } = await setup(t, 5);
  // The deployment binds the chat reference to a connection that the project does not name, and the mail one to none.
  store.state.tables.connectionreference = [
    { connectionreferencelogicalname: 'x_chat', connectionid: 'teams-test', connectorid: '/apis/shared_teams' },
  ];
  const calls = [
    ['shared_teams', 'PostMessageToConversation', { 'body/recipient': 'a@example.test', 'body/messageBody': 'Hello' }],
    [
      'shared_office365',
      'SendEmailV2',
      { 'emailMessage/To': 'a@example.test', 'emailMessage/Subject': 'S', 'emailMessage/Body': 'Hello' },
    ],
    ['shared_teams', 'GetMessagesFromChannel', { groupId: 'team-1', channelId: 'channel-1' }],
    ['shared_teams', 'PostCardAndWaitForResponse', { 'body/recipient': 'a@example.test', 'body/messageBody': '{}' }],
  ];
  const flows = [...workflows.values()].map((item) => item.definition.properties);
  const add = (flow, [connector, operationId, parameters]) => {
    const name = connector === 'shared_teams' ? 'x_chat' : 'x_mail';
    flow.connectionReferences[connector] = { connection: { connectionReferenceLogicalName: name } };
    flow.definition.actions[operationId] = {
      type: 'OpenApiConnection',
      runAfter: { list: ['Succeeded'] },
      inputs: { host: { apiId: '/apis/' + connector, operationId, connectionName: connector }, parameters },
    };
  };
  for (const [index, call] of calls.entries()) add(flows[index], call);
  // The last flow sends and reads over the same connection.
  add(flows[4], calls[0]);
  add(flows[4], calls[2]);
  assert.deepEqual(
    operations().map((item) => item.mode),
    ['exported', 'exported', 'placeholder', 'placeholder', 'placeholder'],
  );
  const rows = await create();
  assert.equal(notes.filter((n) => n.code === 'FLOW_TRIGGER_COMPLETED').length, 2, JSON.stringify(notes));
  assert.deepEqual(rows.map((row) => row.x_name).sort(), [...workflows.keys()].slice(0, 2));
  assert.deepEqual(
    outbox
      .list({})
      .map(({ channel, state, source }) => [channel, state, source.id])
      .sort(),
    [
      ['outlook', 'queued', 'shared_office365/SendEmailV2'],
      ['teams', 'queued', 'shared_teams/PostMessageToConversation'],
    ],
  );
});

test('a restricted trigger or action cannot borrow a different reference’s roles', async (t) => {
  const { workflows, operations, create, notes } = await setup(t, 2);
  const [first, second] = [...workflows.values()].map((item) => item.definition.properties);
  first.connectionReferences.dv.connection.connectionReferenceLogicalName = 'x_other';
  second.connectionReferences.write = { connectionReferenceLogicalName: 'x_other' };
  second.definition.actions.log.inputs.host.connectionName = 'write';
  assert.deepEqual(
    operations().map((item) => item.mode),
    ['exported', 'exported'],
  );
  assert.deepEqual(await create(), []);
  assert.equal(notes.filter((n) => n.code === 'FLOW_TRIGGER_FAILED').length, 2, JSON.stringify(notes));
});

test('invalid or unknown local users never acquire a default identity', () => {
  for (const entry of [
    local('SYSTEM'),
    { ...local(OWNER), provider: 'http' },
    { provider: 'dataverse', principal: { objectId: OWNER, dataverseSecurity: 'system' } },
  ])
    assert.throws(() => connectionSettings({ x: entry }), /principal/);
  const connectors = createConnectorRuntime({ connections: connectionSettings({ x: local(OWNER) }) });
  assert.throws(() => connectors.resolve({ connectorId: DV, connectionId: 'x' }), { code: 'ConnectionUnauthorized' });
});

test('a catalogue connection binds an imported workflow and preflight, without mutating its exported reference', async (t) => {
  const { default: fs } = await import('node:fs/promises');
  const { default: os } = await import('node:os');
  const { default: path } = await import('node:path');
  const { makeTemporaryDirectory } = await import('../testing/owned-fixture.mjs');
  const { createSimulator } = await import('../server.mjs');
  const { loadConfig } = await import('../../lense/config.mjs');
  const { runtimeOptions } = await import('../lib/config-keys.mjs');
  const { loadOrganizationSources } = await import('../lib/solution-runtime-source.mjs');
  const { composeHostDescription } = await import('../lib/organization-host.mjs');
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-local-binding-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const id = '7a5e0000-0000-4000-8000-000000000022';
  const config = path.join(root, 'paqvilo.config.yml');
  await fs.mkdir(path.join(root, 'web-pages'));
  for (const [name, text] of Object.entries({
    'website.yml': 'adx_websiteid: site\nadx_name: Invented',
    'paqvilo.config.yml': JSON.stringify({
      sites: {
        example: {
          source: '.',
          environments: { local: { url: 'http://127.0.0.1:9' } },
          mirage: {
            dataverse: {
              users: [
                {
                  objectId: OWNER,
                  domainname: 'owner@example.test',
                  fullname: 'Flow owner',
                  roles: ['System Administrator'],
                },
              ],
            },
            connections: { [REF.toUpperCase()]: local(OWNER) },
          },
        },
      },
    }),
    'Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Binding</UniqueName><Version>1.0</Version></SolutionManifest></ImportExportXml>',
    'Other/Customizations.xml': `<ImportExportXml><connectionreferences><connectionreference connectionreferencelogicalname="${REF}"><connectorid>/apis/${DV}</connectorid></connectionreference></connectionreferences></ImportExportXml>`,
    'Workflows/flow.json': JSON.stringify(workflow(id).definition),
    'Workflows/flow.json.data.xml': `<Workflow WorkflowId="${id}" Name="Flow"><StateCode>1</StateCode></Workflow>`,
  })) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const { mirageConfig } = await loadConfig({ config });
  const options = runtimeOptions({ catalogue: mirageConfig });
  const sources = await loadOrganizationSources({ solutionRoots: [root] });
  const description = await composeHostDescription({ sources, config: options });
  ownedFixture(t).add(() => description.close());
  const check = (report) =>
    assert.equal(report.requirements.find((row) => row.id === 'connectionreference:' + REF)?.status, 'satisfied');
  check(await description.preflight({ env: {} }));
  const sim = await createSimulator({
    ...options,
    port: 0,
    watch: false,
    solutionRoots: [root],
    sourceDir: root,
    initial: {
      ...emptyState(),
      mappings: {
        x_widget: { entitySet: 'x_widgets', idColumn: 'x_widgetid' },
        x_audit: { entitySet: 'x_audits', idColumn: 'x_auditid' },
      },
      tables: { x_widget: [], x_audit: [] },
    },
  });
  ownedFixture(t).add(() => sim.close());
  check(await sim.preflight());
  const reference = sim.store
    .tableRows('connectionreference')
    .find((row) => row.connectionreferencelogicalname === REF);
  assert.equal(reference.connectionid, null);
  await sim.store.create('x_widget', { x_name: 'Created' }, { admin: true });
  await sim.settle();
  assert.deepEqual(
    sim.store.tableRows('x_audit').map((row) => row.x_name),
    [id],
    JSON.stringify(sim.state().diagnostics.filter((d) => /FLOW/.test(d.code))),
  );
});
