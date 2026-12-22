// @test-kind contract: Paqvilo's capture-only `outbox` connector provider (mirage/docs/messaging-and-outbox.md); parameter keys follow the Teams, Office 365 Outlook, Outlook.com and Mail connector references
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { connectionSettings, createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { OUTBOX_OPERATIONS } from '../lib/connector-outbox.mjs';
import { createOutbox } from '../lib/outbox.mjs';
import { parseExactJson } from '../lib/exact-numeric.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const FLOW = '7b0b0000-0000-4000-8000-000000000001';
const api = (name) => '/providers/Microsoft.PowerApps/apis/' + name;
const step = (connector, operationId, parameters, after) => ({
  type: 'OpenApiConnection',
  runAfter: after ? { [after]: ['Succeeded'] } : {},
  inputs: { host: { apiId: api(connector), connectionName: connector, operationId }, parameters },
});
const reference = (logicalName) => ({ connection: { connectionReferenceLogicalName: logicalName } });
const outboxConnection = (connector) => ({ connector, provider: 'outbox', evidence: 'Invented local capture' });

async function host(t, connections, more = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'connector-outbox-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': 'adx_websiteid: 7b0b0000-0000-4000-8000-000000000002\nadx_name: Contoso',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>ContosoChat</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Workflows/Notify.json': JSON.stringify({
      properties: {
        connectionReferences: { shared_teams: reference('x_chat'), shared_office365: reference('x_mail') },
        definition: {
          triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: {} } } },
          actions: {
            Chat: step('shared_teams', 'PostMessageToConversation', {
              poster: 'Flow bot',
              location: 'Channel',
              'body/recipient/groupId': 'team-1',
              'body/recipient/channelId': 'channel-1',
              'body/messageBody': '<p>Invented</p>',
            }),
            Mail: step(
              'shared_office365',
              'SendEmailV2',
              {
                'emailMessage/To': 'a@example.test;b@example.test',
                'emailMessage/Subject': "@{outputs('Chat')?['body/id']}",
                'emailMessage/Body': '<p>Hi</p>',
              },
              'Chat',
            ),
          },
        },
      },
    }),
    'solution/Workflows/Notify.json.data.xml': `<Workflow WorkflowId="{${FLOW}}" Name="Notify" Category="5" OnDemand="1" StateCode="1" JsonFileName="/Workflows/Notify.json" />`,
  };
  for (const [name, text] of Object.entries({ ...files, ...more })) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const sim = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    watch: false,
    connections,
  });
  ownedFixture(t).add(() => sim.close());
  const call = async (method, suffix, payload) => {
    const response = await fetch(sim.url + '/_sim/api' + suffix, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  await call('PATCH', '/operations/' + encodeURIComponent('cloud-flow:' + FLOW), { mode: 'exported' });
  return { call, run: () => call('POST', '/flow-runs', { processId: FLOW }) };
}

test('a flow run records its chat and mail actions in the outbox without a pack', async (t) => {
  const { call, run } = await host(t, {
    x_chat: outboxConnection('shared_teams'),
    x_mail: outboxConnection('shared_office365'),
  });
  const answer = await run();
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(answer.body.status, 'Succeeded');
  const [chat] = (await call('GET', '/outbox?channel=teams')).body.entries;
  assert.deepEqual(
    { to: chat.to, from: chat.from, body: chat.body, state: chat.state, source: chat.source },
    {
      to: ['team-1/channel-1'],
      from: 'Flow bot',
      body: '<p>Invented</p>',
      state: 'queued',
      source: { kind: 'connector', id: 'shared_teams/PostMessageToConversation' },
    },
  );
  const [mail] = (await call('GET', '/outbox?channel=outlook')).body.entries;
  assert.deepEqual(mail.to, ['a@example.test', 'b@example.test']);
  // The chat action answers the message id.
  assert.equal(mail.subject, chat.id);
});

// @test-kind observation: hosted cloud flows recorded 2026-12-22: outputs('<child flow>') reads Body, body and BODY, StatusCode and statusCode alike; the outbox entry is the local capture of the post
test("a parent flow reads ?['Body'] and ?['body'] of its child flow and posts to that Teams channel", async (t) => {
  const PARENT = '7b0b0000-0000-4000-8000-000000000011',
    CHILD = '7b0b0000-0000-4000-8000-000000000012',
    outputs = (names) => Object.fromEntries(names.map((name) => [name, `@outputs('Get_Channel')?['${name}']`]));
  const trigger = { manual: { type: 'Request', kind: 'Button', inputs: { schema: {} } } };
  const parent = {
    Get_Channel: { type: 'Workflow', inputs: { host: { workflowReferenceName: CHILD }, body: {} } },
    Post: step(
      'shared_teams',
      'PostMessageToChannelV3',
      { groupId: 'team-1', channelId: "@outputs('Get_Channel')?['Body']", 'body/content': '<p>Invented</p>' },
      'Get_Channel',
    ),
    Reply: {
      type: 'Response',
      runAfter: { Post: ['Succeeded'] },
      inputs: { statusCode: 200, body: outputs(['Body', 'body', 'BODY', 'StatusCode', 'statusCode']) },
    },
  };
  const child = {
    Response: { type: 'Response', kind: 'Http', inputs: { statusCode: 200, body: 'general-channel' } },
  };
  const files = (name, id, actions, connectionReferences = {}) => ({
    [`solution/Workflows/${name}.json`]: JSON.stringify({
      properties: { connectionReferences, definition: { triggers: trigger, actions } },
    }),
    [`solution/Workflows/${name}.json.data.xml`]: `<Workflow WorkflowId="{${id}}" Name="${name}" Category="5" OnDemand="1" StateCode="1" JsonFileName="/Workflows/${name}.json" />`,
  });
  const { call } = await host(
    t,
    { x_chat: outboxConnection('shared_teams') },
    { ...files('Parent', PARENT, parent, { shared_teams: reference('x_chat') }), ...files('Child', CHILD, child) },
  );
  for (const id of [PARENT, CHILD])
    await call('PATCH', '/operations/' + encodeURIComponent('cloud-flow:' + id), { mode: 'exported' });
  const answer = await call('POST', '/flow-runs', { processId: PARENT });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(answer.body.status, 'Succeeded');
  assert.deepEqual(answer.body.response.body, {
    Body: 'general-channel',
    body: 'general-channel',
    BODY: 'general-channel',
    StatusCode: 200,
    statusCode: 200,
  });
  const { entries } = (await call('GET', '/outbox?channel=teams')).body;
  assert.deepEqual(
    entries.map(({ to, body, source }) => [to, body, source]),
    [[['team-1/general-channel'], '<p>Invented</p>', { kind: 'connector', id: 'shared_teams/PostMessageToChannelV3' }]],
  );
});

test('connections accept provider: outbox', () => {
  const connections = { x_chat: outboxConnection('shared_teams') };
  assert.deepEqual(connectionSettings(connections), connections);
});

async function runtime(connections) {
  const store = await new DataStore({ state: emptyState() }).init();
  const outbox = createOutbox({ store });
  const connectors = createConnectorRuntime({ store, outbox, connections });
  const send = (connectorId, operationId, parameters) =>
    connectors.invoke({ connectorId, operationId, parameters, connection: connectors.resolve({ connectorId }) });
  return { connectors, outbox, send };
}
const everyConnector = Object.fromEntries(
  Object.keys(OUTBOX_OPERATIONS).map((connector) => [connector, outboxConnection(connector)]),
);

test('every listed send action of the four connectors is captured on its channel', async () => {
  const { outbox, send } = await runtime(everyConnector);
  const chat = { 'body/recipient': 'a@example.test', 'body/messageBody': 'Invented' };
  const mail = { 'emailMessage/To': 'a@example.test', 'emailMessage/Subject': 'S', 'emailMessage/Body': 'B' };
  for (const [connector, operations] of Object.entries(OUTBOX_OPERATIONS))
    for (const operationId of operations) {
      const parameters = connector === 'shared_teams' ? chat : mail;
      const answer = await send(connector, operationId, parameters);
      assert.equal(answer.statusCode, 200, operationId);
    }
  const channels = Object.groupBy(outbox.list({}), (entry) => entry.channel);
  assert.equal(channels.teams.length, OUTBOX_OPERATIONS.shared_teams.length);
  assert.equal(
    channels.outlook.length,
    OUTBOX_OPERATIONS.shared_office365.length + OUTBOX_OPERATIONS.shared_outlook.length,
  );
  assert.equal(channels.email.length, OUTBOX_OPERATIONS.shared_sendmail.length);
});

test('recipients, bodies and attachments are read from flat and nested parameters', async () => {
  const { outbox, send } = await runtime(everyConnector);
  const last = async (...args) => {
    const answer = await send(...args);
    return { answer, entry: outbox.get(outbox.list({}).at(-1).id) };
  };
  const mail = await last('shared_sendmail', 'SendEmailV3', {
    'request/to': 'a@example.test, b@example.test',
    'request/cc': 'c@example.test',
    'request/bcc': 'd@example.test',
    'request/subject': 'Invented',
    'request/text': '<p>Hi</p>',
    'request/files': Buffer.from('invented').toString('base64'),
    'request/filenames': 'note.txt',
  });
  assert.equal(mail.answer.body, null);
  assert.deepEqual(
    [mail.entry.to, mail.entry.cc, mail.entry.bcc, mail.entry.bodyType],
    [['a@example.test', 'b@example.test'], ['c@example.test'], ['d@example.test'], 'html'],
  );
  assert.deepEqual([mail.entry.attachments[0].name, mail.entry.attachments[0].size], ['note.txt', 8]);
  const shared = await last('shared_office365', 'SharedMailboxSendEmailV2', {
    emailMessage: {
      MailboxAddress: 'team@example.test',
      To: 'a@example.test',
      Subject: 'Invented',
      Body: '<p>Hi</p>',
      Attachments: [{ Name: 'a.bin', ContentBytes: { '$content-type': 'application/x-invented', $content: 'AAE=' } }],
    },
  });
  assert.equal(shared.entry.from, 'team@example.test');
  assert.deepEqual(
    [shared.entry.attachments[0].contentType, shared.entry.attachments[0].size],
    ['application/x-invented', 2],
  );
  const plain = await last('shared_outlook', 'SendEmail', {
    'emailMessage/To': 'a@example.test',
    'emailMessage/Subject': 'Invented',
    'emailMessage/Body': 'Plain',
  });
  assert.equal(plain.entry.bodyType, 'text');
  const nested = await last('shared_teams', 'PostMessageToConversation', {
    body: { recipient: { groupId: 'team-1', channelId: 'channel-1' }, subject: 'Topic', messageBody: 'Invented' },
  });
  assert.deepEqual([nested.entry.to, nested.entry.subject], [['team-1/channel-1'], 'Topic']);
  const card = await last('shared_teams', 'PostCardToConversation', {
    'body/recipient': 'a@example.test;b@example.test',
    'body/messageBody': { type: 'AdaptiveCard' },
  });
  assert.deepEqual([card.entry.to.length, card.entry.bodyType], [2, 'text']);
  assert.equal(card.entry.body, '{"type":"AdaptiveCard"}');
  const self = await last('shared_teams', 'PostMessageToSelf', { contentType: 'text', content: 'Note' });
  assert.deepEqual([self.entry.to, self.entry.body, self.entry.bodyType], [[], 'Note', 'text']);
});

test('a captured message keeps the digits of an exact number', async () => {
  const { outbox, send } = await runtime(everyConnector);
  await send('shared_office365', 'SendEmailV2', {
    'emailMessage/To': 'a@example.test',
    'emailMessage/Subject': parseExactJson('9007199254740993'),
    'emailMessage/Body': { count: parseExactJson('9007199254740993') },
  });
  const [entry] = outbox.list({});
  assert.match(JSON.stringify(entry), /"9007199254740993"/);
  assert.doesNotMatch(JSON.stringify(entry), /DataverseNumeric/);
});

test('a send without a recipient, subject or message fails and records nothing', async () => {
  const { outbox, send } = await runtime(everyConnector);
  for (const [connector, operationId, parameters] of [
    ['shared_teams', 'PostMessageToConversation', { 'body/messageBody': 'Invented' }],
    ['shared_teams', 'PostMessageToConversation', { 'body/recipient': 'a@example.test' }],
    ['shared_office365', 'SendEmailV2', { 'emailMessage/Subject': 'S', 'emailMessage/Body': 'B' }],
    ['shared_office365', 'SendEmailV2', { 'emailMessage/To': 'a@example.test', 'emailMessage/Body': 'B' }],
    ['shared_sendmail', 'SendEmailV3', { 'request/to': 'a@example.test', 'request/subject': 'S' }],
  ])
    await assert.rejects(async () => send(connector, operationId, parameters), { status: 400, code: 'ProviderFailed' });
  assert.deepEqual(outbox.list({}), []);
});

test('the outbox provider serves a connector only when a connection names it', async () => {
  const bare = await runtime({});
  assert.equal(bare.connectors.supports('shared_teams', 'PostMessageToConversation'), false);
  assert.throws(() => bare.connectors.resolve({ connectorId: 'shared_teams' }), { code: 'ConnectorNotConfigured' });
  const { connectors } = await runtime(everyConnector);
  assert.equal(connectors.supports('shared_teams', 'PostCardAndWaitForResponse', 'outbox'), false);
});

test('a reference is bound by its own outbox connection, not by one of another connector', async () => {
  const { connectors } = await runtime({
    x_chat: outboxConnection('shared_teams'),
    x_local: { provider: 'dataverse' },
  });
  const resolve = (connectorId, logicalName) =>
    connectors.resolve({
      connectorId,
      connectionName: 'ref',
      connectionReferences: { ref: reference(logicalName) },
    });
  assert.equal(resolve('shared_teams', 'x_chat').provider, 'outbox');
  assert.throws(() => resolve('shared_office365', 'x_chat'), { code: 'ConnectionNotBound' });
  assert.throws(() => resolve('shared_teams', 'x_local'), { code: 'ConnectionNotBound' });
  assert.throws(() => resolve('shared_teams', 'x_other'), { code: 'ConnectionNotBound' });
});
