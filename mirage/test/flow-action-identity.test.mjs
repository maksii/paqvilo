// @test-kind unproven: each Dataverse action of a cloud flow acts as the identity of its own connection, and the connection of the trigger decides only the trigger; no hosted run of a flow with two connections is recorded
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (n) => `7a5e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [FLOW, CHILD, READER, WRITER, QUEUE, CONTACT, ABSENT] = [1, 2, 11, 12, 21, 22, 99].map(id);
const DATAVERSE = '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps';
const references = Object.fromEntries(
  ['read', 'write'].map((name) => [
    name,
    {
      api: { name: 'shared_commondataserviceforapps' },
      connection: { connectionReferenceLogicalName: `x_${name}` },
    },
  ]),
);
const call = (connectionName, operationId, parameters) => ({
  type: 'OpenApiConnection',
  inputs: { host: { apiId: DATAVERSE, operationId, ...(connectionName ? { connectionName } : {}) }, parameters },
});
const after = (action, name, ...statuses) => ({ ...action, runAfter: { [name]: statuses } });
const log = (name, connection = 'write') =>
  call(connection, 'CreateRecord', { entityName: 'x_logs', 'item/x_name': name });
const rowTrigger = {
  Added: {
    ...call('read', 'SubscribeWebhookTrigger', {
      'subscriptionRequest/message': 1,
      'subscriptionRequest/entityname': 'x_request',
      'subscriptionRequest/scope': 4,
    }),
    type: 'OpenApiConnectionWebhook',
  },
};
const button = { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object', properties: {} } } } };

const workflow = (key, name, triggers, actions) => ({
  [`Workflows/${name}.json`]: JSON.stringify({
    properties: { connectionReferences: references, definition: { triggers, actions } },
  }),
  [`Workflows/${name}.json.data.xml`]: `<Workflow WorkflowId="{${key}}" Name="${name}" Category="5" StateCode="1" JsonFileName="/Workflows/${name}.json" />`,
});
const column = (name, type) =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName></attribute>`;
const table = (name) => ({
  [`Entities/${name}/Entity.xml`]: `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${name}s</EntitySetName><OwnershipTypeMask>UserOwned</OwnershipTypeMask><attributes>${column(name + 'id', 'primarykey')}${column('x_name', 'nvarchar')}</attributes></entity></EntityInfo></Entity>`,
});
const role = (key, name, privileges) => ({
  [`Roles/${name}.xml`]: `<Role id="{${key}}" name="${name}"><RolePrivileges>${privileges.map((item) => `<RolePrivilege name="${item}" level="Global" />`).join('')}</RolePrivileges></Role>`,
});
const SOLUTION = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  ...table('x_request'),
  ...table('x_log'),
  ...role(id(31), 'Invented reader', ['prvReadx_request', 'prvWritex_request']),
  ...role(id(32), 'Invented writer', ['prvCreatex_log', 'prvReadx_log', 'prvReadx_request']),
};
const grant = (entity, ...operations) => ({ entity, operations });
const profile = (userId, ...grants) => ({ userId, evidence: 'Invented', grants });
const READS = profile(READER, grant('x_request', 'read', 'update'));
const WRITES = profile(WRITER, grant('x_log', 'create', 'read'));
const named = (identity) => ({ provider: 'dataverse', principal: { pack: 'invented', identity } });
const local = (objectId) => ({ provider: 'dataverse', principal: { objectId } });
const PACK_CONNECTIONS = { x_read: named('reader'), x_write: named('writer') };

/** Runs the flow for one new x_request and answers { runs, rows(table), by(reference) }, `by` naming the user. */
async function runFlow(
  t,
  actions,
  { child = null, connections = PACK_CONNECTIONS, reader = READS, writer = WRITES, flowIdentities = {} } = {},
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-identity-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    ...SOLUTION,
    ...workflow(FLOW, 'Parent', rowTrigger, actions),
    ...(child ? workflow(CHILD, 'Child', button, child) : {}),
  };
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const user = (objectId, name) => ({
    domainname: `${name}@example.test`,
    fullname: `Invented ${name}`,
    objectId,
    roles: [`Invented ${name}`],
  });
  const app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    simulation: { level: 'dry-run' },
    solutionRoots: [root],
    projectRoot: root,
    watch: false,
    port: 0,
    dataverse: {
      enabled: true,
      tls: false,
      tds: { enabled: false },
      users: [user(READER, 'reader'), user(WRITER, 'writer')],
    },
    connections,
    operations: { [`cloud-flow:${FLOW}`]: { mode: 'exported' } },
    packs: [
      {
        id: 'invented',
        name: 'Invented',
        description: 'Invented',
        matches: () => true,
        presets: () => ({}),
        connectionPrincipals: { reader, writer },
        flowIdentities,
      },
    ],
    initial: {
      version: 1,
      tables: {
        queue: [{ queueid: QUEUE, name: 'Desk', emailaddress: 'desk@example.invalid' }],
        contact: [{ contactid: CONTACT, fullname: 'Invented', emailaddress1: 'contact@example.invalid' }],
        systemuser: [
          { systemuserid: READER, fullname: 'Pack reader', isdisabled: false },
          { systemuserid: WRITER, fullname: 'Pack writer', isdisabled: false },
        ],
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  await app.store.create('x_request', { x_name: 'First request' }, { admin: true });
  await app.settle();
  const rows = (name) => app.store.tableRows(name);
  const names = new Map(
    rows('systemuser').map((row) => [row.systemuserid, /(reader|writer)$/.exec(row.fullname ?? '')?.[1] ?? null]),
  );
  return {
    runs: await app.flowRuns({ processId: FLOW }),
    rows,
    by: (reference) => names.get(reference?.id ?? reference) ?? null,
  };
}
const written = ({ rows, by }) =>
  rows('x_log').map((row) => [row.x_name, by(row.createdby), by(row.modifiedby), by(row.ownerid)]);

const EVERYWHERE = {
  Mark: call('read', 'UpdateOnlyRecord', {
    entityName: 'x_requests',
    recordId: "@triggerOutputs()?['body/x_requestid']",
    'item/x_name': 'Marked',
  }),
  First: after(log('first'), 'Mark', 'Succeeded'),
  Group: after({ type: 'Scope', actions: { Scoped: log('scoped') } }, 'First', 'Succeeded'),
  Start: after(
    { type: 'Workflow', inputs: { host: { workflowReferenceName: CHILD }, body: {} } },
    'Group',
    'Succeeded',
  ),
  // No such row, so it fails.
  Break: after(
    call('read', 'UpdateOnlyRecord', { entityName: 'x_requests', recordId: ABSENT, 'item/x_name': 'None' }),
    'Start',
    'Succeeded',
  ),
  Handle: after({ type: 'Scope', actions: { Handled: log('handled') } }, 'Break', 'Failed'),
};
const CHILD_ACTIONS = {
  Nested: log('nested'),
  Answer: after({ type: 'Response', kind: 'PowerApp', inputs: { statusCode: 200, body: {} } }, 'Nested', 'Succeeded'),
};

for (const [kind, connections] of [
  ['pack principals', PACK_CONNECTIONS],
  ['local users', { x_read: local(READER), x_write: local(WRITER) }],
])
  test(`with two ${kind} every action writes as its own connection, in scopes, failure branches and child flows`, async (t) => {
    const flow = await runFlow(t, EVERYWHERE, { child: CHILD_ACTIONS, connections });
    const writer = ['writer', 'writer', 'writer'];
    assert.deepEqual(written(flow), [
      ['first', ...writer],
      ['scoped', ...writer],
      ['nested', ...writer],
      ['handled', ...writer],
    ]);
    const [request] = flow.rows('x_request');
    assert.deepEqual([request.x_name, flow.by(request.modifiedby)], ['Marked', 'reader']);
    assert.equal(flow.by(request.createdby), null, 'the row of the trigger is not the flow’s');
  });

test('an action does not borrow the grants of the trigger', async (t) => {
  const all = profile(READER, ...READS.grants, ...WRITES.grants);
  const flow = await runFlow(
    t,
    { Log: log('first') },
    { reader: all, writer: profile(WRITER, grant('x_log', 'read')) },
  );
  assert.deepEqual(written(flow), []);
  assert.deepEqual([flow.runs[0].status, flow.runs[0].failedAction.action], ['Failed', 'Log']);
});

test('an action whose connection has no identity does not run as the trigger', async (t) => {
  const all = profile(READER, ...READS.grants, ...WRITES.grants);
  for (const connections of [
    { x_read: named('reader') },
    { x_read: named('reader'), x_write: { provider: 'dataverse' } },
  ]) {
    const flow = await runFlow(t, { Log: log('first') }, { reader: all, connections });
    assert.deepEqual(written(flow), []);
    const [run] = flow.runs;
    assert.deepEqual([run.status, run.errorCode], ['Failed', 'LocalFlowUnsupported']);
    assert.match(run.errorMessage, /^Unbound connection reference x_write for action Log;/);
  }
});

// @test-kind contract: an action that names no connection runs as the identity of the trigger (mirage/docs/operations.md, Connections and connectors)
test('an action that names no connection runs as the trigger, a pack principal or a local user', async (t) => {
  const all = profile(READER, ...READS.grants, ...WRITES.grants);
  for (const [principal, name] of [
    [named('reader'), 'reader'],
    [local(WRITER), 'writer'],
  ]) {
    const flow = await runFlow(t, { Log: log('first', null) }, { reader: all, connections: { x_read: principal } });
    assert.deepEqual(written(flow), [['first', name, name, name]]);
  }
});

// @test-kind contract: a flowIdentities entry of a data pack replaces the identity of every connection of its flow (mirage/docs/operations.md, Connections and connectors)
test('the identity that a pack names for the flow still runs every action, also when a connection names the same one', async (t) => {
  const all = profile(READER, ...READS.grants, ...WRITES.grants);
  const flow = await runFlow(
    t,
    { Log: log('first'), Group: after({ type: 'Scope', actions: { Scoped: log('scoped') } }, 'Log', 'Succeeded') },
    { reader: all, flowIdentities: { [FLOW]: all } },
  );
  const reader = ['reader', 'reader', 'reader'];
  assert.deepEqual(written(flow), [
    ['first', ...reader],
    ['scoped', ...reader],
  ]);
});

const MAIL_GRANTS = [
  grant('email', 'create', 'read', 'update'),
  grant('queue', 'read'),
  grant('contact', 'read'),
  { message: 'SendEmail', operations: ['execute'] },
];
const MAIL = {
  Mail: call('write', 'CreateRecord', {
    entityName: 'emails',
    'item/subject': 'Hello',
    'item/activitypointer_activity_parties': [
      { participationtypemask: 1, 'partyid@odata.bind': `queues(${QUEUE})` },
      { participationtypemask: 2, 'partyid@odata.bind': `contacts(${CONTACT})` },
    ],
  }),
  Send: after(
    call('write', 'PerformBoundAction', {
      entityName: 'emails',
      actionName: 'Microsoft.Dynamics.CRM.SendEmail',
      recordId: "@outputs('Mail')?['body/activityid']",
      'item/IssueSend': true,
    }),
    'Mail',
    'Succeeded',
  ),
};

test('an email, its parties and its sending are checked and written as the connection of their action', async (t) => {
  const flow = await runFlow(t, MAIL, { writer: profile(WRITER, ...MAIL_GRANTS) });
  assert.equal(flow.runs[0].status, 'Succeeded', JSON.stringify(flow.runs[0].failedAction));
  const [email] = flow.rows('email');
  assert.deepEqual(
    [email.statecode, flow.by(email.createdby), flow.by(email.modifiedby), flow.by(email.ownerid)],
    [1, 'writer', 'writer', 'writer'],
  );
  const masks = flow.rows('activityparty').map((row) => row.participationtypemask);
  assert.ok(masks.includes(1) && masks.includes(2), String(masks));
});

test('the grants of the trigger help neither a party nor a sending', async (t) => {
  const reader = profile(READER, ...READS.grants, ...MAIL_GRANTS);
  const without = (entity, operation) =>
    MAIL_GRANTS.map((item) =>
      item.entity === entity ? { ...item, operations: item.operations.filter((name) => name !== operation) } : item,
    ).filter((item) => item.operations.length);
  for (const [entity, operation, action] of [
    ['queue', 'read', 'Mail'],
    ['email', 'update', 'Send'],
  ]) {
    const flow = await runFlow(t, MAIL, { reader, writer: profile(WRITER, ...without(entity, operation)) });
    assert.deepEqual([flow.runs[0].status, flow.runs[0].failedAction.action], ['Failed', action]);
  }
});
