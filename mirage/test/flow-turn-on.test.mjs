// @test-kind observation: recorded in hosted environments with two runs each, 2026-12-31 for a name that the flow does not have and 2027-01-01 for the rest: cloud flows turned on through the Dataverse Web API. The recorded texts of the template errors also have a line and a column, which Mirage leaves out.
// Which cloud flows turn on through the Dataverse API, and the text of each refusal.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const id = (number) => `7a5e0000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const CLIENT = id(900);
const API = '/providers/Microsoft.PowerApps/apis/';
const DATAVERSE = API + 'shared_commondataserviceforapps';
const USERS = API + 'shared_office365users';
const REFERENCES = { dv: ['x_shareddv', DATAVERSE], people: ['x_sharedpeople', USERS] };

const then = (action, ...names) => ({
  ...action,
  runAfter: Object.fromEntries(names.map((name) => [name, ['Succeeded']])),
});
const compose = (inputs) => ({ type: 'Compose', inputs });
const scope = (actions) => ({ type: 'Scope', actions });
const each = (actions, foreach = '@createArray(1,2)') => ({ type: 'Foreach', foreach, actions });
const until = (expression, actions) => ({ type: 'Until', expression, limit: { count: 2, timeout: 'PT1M' }, actions });
const initialize = (...names) => ({
  type: 'InitializeVariable',
  inputs: { variables: names.map((name) => ({ name, type: 'integer', value: 1 })) },
});
const parse = { type: 'ParseJson', inputs: { content: { v: 1 }, schema: { type: 'object' } } };
const call = (operationId, parameters, connectionName = 'dv') => ({
  type: 'OpenApiConnection',
  inputs: { host: { apiId: REFERENCES[connectionName][1], operationId, connectionName }, parameters },
});
const start = (number) => ({ type: 'Workflow', inputs: { host: { workflowReferenceName: id(number) }, body: {} } });
// `Reader` beside `Other`.
const beside = (reader) => ({ Start: compose('start'), Other: then(parse, 'Start'), Reader: then(reader, 'Start') });
const inner = { In: compose('in') };

const offPath = (read, name = 'Reader', place = 'either be') =>
  `The template validation failed: 'The inputs of template action '${name}' cannot reference action '${read}'. Action '${read}' must ${place} in 'runAfter' path or within a scope action on the 'runAfter' path of action '${name}', or be a Trigger.'.`;
const undefinedAction = (read, name) =>
  `The template validation failed: 'The action(s) '${read}' referenced by 'inputs' in action '${name}' are not defined in the template.'.`;
const twice = (name, listed = '') =>
  `A variable must only be initialized once. The variables '${name}' are initialized in two or more of these actions '${listed}'.`;
const noParameter = (name) =>
  `Flow save failed with code 'WorkflowOperationParametersExtraParameter' and message 'The API operation does not contain a definition for parameter '${name}'.'.`;
const wrapped = (message, code = 'InvalidFlow') =>
  `Flow client error returned with status code "BadRequest" and details "${JSON.stringify({ error: { code, message } })}".`;

const finish = (value) =>
  then({ type: 'Terminate', inputs: { runStatus: 'Failed', runError: { code: 'x', message: value } } }, 'First');
const variableTwice = { First: initialize('total'), Second: then(initialize('total'), 'First') };
const readOther = beside(compose("@body('Other')"));
// [label, actions, the text of the refusal or null]
const DEFINITIONS = [
  ['outputs() of a parallel action', beside(compose("@outputs('Other')")), offPath('Other')],
  ['actions() of a parallel action', beside(compose("@actions('Other')")), offPath('Other')],
  ...['outputs', 'actions'].map((name) => [
    `${name}() of a later action in the loop`,
    { Each: each({ Reader: compose(`@${name}('Later')`), Later: then(parse, 'Reader') }) },
    offPath('Later'),
  ]),
  [
    'the condition of an If',
    beside({ type: 'If', expression: { and: [{ equals: ["@body('Other')?['v']", 1] }] }, actions: inner }),
    offPath('Other'),
  ],
  [
    'the expression of a Switch',
    beside({ type: 'Switch', expression: "@body('Other')?['v']", cases: { One: { case: 1, actions: inner } } }),
    offPath('Other'),
  ],
  ['the list of a Foreach', beside(each(inner, "@createArray(body('Other')?['v'])")), offPath('Other')],
  [
    'the condition of an Until',
    beside(until("@equals(body('Other')?['v'], 1)", inner)),
    offPath('Other', 'Reader', 'exist in current scope, either be'),
  ],
  [
    'body() of the action itself',
    { Reader: compose("@body('Reader')") },
    "The template validation failed: 'The 'inputs' property of template action 'Reader' is not valid. The action cannot reference itself.'.",
  ],
  ['body() of the scope around it', { Box: scope({ Reader: compose("@body('Box')") }) }, offPath('Box')],
  ['body() of the Foreach around it', { Box: each({ Reader: compose("@body('Box')") }) }, offPath('Box')],
  [
    'body() of the Until around it',
    { Box: until('@equals(1,1)', { Reader: compose("@body('Box')") }) },
    offPath('Box'),
  ],
  ['after the Foreach', { Box: each({ Inner: parse }), Reader: then(compose("@body('Inner')"), 'Box') }, null],
  [
    'after the Until',
    { Box: until('@equals(1,1)', { Inner: parse }), Reader: then(compose("@body('Inner')"), 'Box') },
    null,
  ],
  ['after the Scope', { Box: scope({ Inner: parse }), Reader: then(compose("@body('Inner')"), 'Box') }, null],
  [
    'two spellings of a variable',
    { First: initialize('total'), Second: then(initialize('Total'), 'First') },
    twice('Total'),
  ],
  ['a variable that one action lists twice', { First: initialize('total', 'total') }, twice('total', 'First')],
  ['a reference, then a variable', { ...readOther, ...variableTwice }, offPath('Other')],
  ['a variable, then a reference', { ...variableTwice, ...readOther }, offPath('Other')],
  [
    'two references',
    {
      Start: compose('start'),
      Other: then(parse, 'Start'),
      Reader_Z: then(compose("@body('Other')"), 'Start'),
      Reader_A: then(compose("@body('Other')"), 'Start'),
    },
    offPath('Other', 'Reader_Z'),
  ],
  [
    'an unknown action and a variable',
    { ...variableTwice, Reader: compose("@body('Nowhere')") },
    undefinedAction('Nowhere', 'Reader'),
  ],
  [
    'a reference, then an unknown action',
    { ...readOther, Reader_2: compose("@body('Nowhere')") },
    undefinedAction('Nowhere', 'Reader_2'),
  ],
  [
    'outputs() of an unknown action',
    { First: compose('a'), Finish: finish("value [@{outputs('Other')}]") },
    undefinedAction('Other', 'Finish'),
  ],
  [
    'an unknown variable',
    { First: initialize('total'), Finish: finish("value [@{variables('other')}]") },
    "The inputs of workflow run action 'Finish' of type 'Terminate' are not valid. The variable 'other' must be initialized before it can be used inside action 'Finish'.",
  ],
];

const rows = [{ x_name: 'Child' }];
const row = '@json(\'{"x_name":"Parent"}\')';
const party = [{ participationtypemask: 3, addressused: 'copy@example.invalid' }];
const change = (operationId, entityName, item) => call(operationId, { entityName, recordId: id(950), ...item });
// [label, action, the field of the refusal or null]
const FIELDS = [
  [
    'a column that the table does not have',
    call('CreateRecord', { entityName: 'x_logs', 'item/x_lost': 'a' }),
    'item/x_lost',
  ],
  [
    'the parties under the name of the activity',
    call('CreateRecord', { entityName: 'emails', 'item/email_activity_parties': party }),
    'item/email_activity_parties',
  ],
  [
    'the parties under the name of the base table',
    call('CreateRecord', { entityName: 'emails', 'item/activitypointer_activity_parties': party }),
    null,
  ],
  ...['UpdateOnlyRecord', 'UpdateRecord'].flatMap((operationId) => [
    [
      `rows in ${operationId}`,
      change(operationId, 'x_requests', { 'item/x_request_logs': rows }),
      'item/x_request_logs',
    ],
    [`a row in ${operationId}`, change(operationId, 'x_logs', { 'item/x_requestid': row }), 'item/x_requestid'],
    [
      `rows in the whole item of ${operationId}`,
      change(operationId, 'x_requests', { item: '@json(\'{"x_request_logs":[{"x_name":"Child"}]}\')' }),
      null,
    ],
  ]),
  ['a literal item', call('CreateRecord', { entityName: 'x_logs', item: { x_name: 'a' } }), null],
  [
    'an unknown column in the whole item',
    call('CreateRecord', { entityName: 'x_logs', item: '@json(\'{"x_lost":"a"}\')' }),
    null,
  ],
];

const people = { Read: call('MyProfile_V2', {}, 'people') };
const answer = { Answer: { type: 'Response', kind: 'PowerApp', inputs: { statusCode: 200, body: {} } } };
const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName></attribute>`;
const table = (name, more = '') => ({
  [`Entities/${name}/Entity.xml`]: `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${name}s</EntitySetName><OwnershipTypeMask>UserOwned</OwnershipTypeMask><attributes>${attribute(name + 'id', 'primarykey')}${attribute('x_name', 'nvarchar')}${more}</attributes></entity></EntityInfo></Entity>`,
});
const flow = (number, actions, { name = `Flow ${number}`, source = 'embedded' } = {}) => ({
  [`Workflows/${number}.json`]: JSON.stringify({
    properties: {
      connectionReferences: Object.fromEntries(
        Object.entries(REFERENCES).map(([key, [logicalName]]) => [
          key,
          { runtimeSource: source, connection: { connectionReferenceLogicalName: logicalName } },
        ]),
      ),
      definition: {
        triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object' } } } },
        actions,
      },
    },
  }),
  [`Workflows/${number}.json.data.xml`]: `<Workflow WorkflowId="{${id(number)}}" Name="${name}" Category="5" StateCode="0" StatusCode="1" JsonFileName="/Workflows/${number}.json" />`,
});
const numbered = (cases, first) =>
  cases.map(([label, actions, expected], index) => [first + index, label, actions, expected]);
const definitions = numbered(DEFINITIONS, 100);
const fields = numbered(
  FIELDS.map(([label, action, field]) => [label, { Row: action }, field]),
  200,
);
const [INVOKER, EMBEDDED, CALLS_INVOKER, CALLS_EMBEDDED, UNBOUND, MOCKED, ODD] = [300, 301, 302, 303, 304, 305, 306];
const files = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedRequests</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'Other/Customizations.xml': `<ImportExportXml><connectionreferences>${Object.values(REFERENCES)
    .map(
      ([name, connector]) =>
        `<connectionreference connectionreferencelogicalname="${name}"><connectionreferencedisplayname>${name}</connectionreferencedisplayname><connectorid>${connector}</connectorid></connectionreference>`,
    )
    .join('')}</connectionreferences></ImportExportXml>`,
  'Other/Relationships/x_request.xml':
    '<EntityRelationships><EntityRelationship Name="x_request_logs"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>x_log</ReferencingEntityName><ReferencedEntityName>x_request</ReferencedEntityName><ReferencingAttributeName>x_requestid</ReferencingAttributeName></EntityRelationship></EntityRelationships>',
  ...table('x_request'),
  ...table('x_log', attribute('x_requestid', 'lookup')),
  ...Object.assign({}, ...[...definitions, ...fields].map(([number, , actions]) => flow(number, actions))),
  ...flow(INVOKER, answer, { name: 'Invented child', source: 'invoker' }),
  ...flow(EMBEDDED, answer),
  ...flow(CALLS_INVOKER, { Child: start(INVOKER) }),
  ...flow(CALLS_EMBEDDED, { Child: start(EMBEDDED) }),
  ...flow(UNBOUND, people),
  ...flow(MOCKED, people),
  ...flow(ODD, { Choose: { type: 'Switch', expression: 'a', cases: { one: null } } }),
};

let root, app, token;
before(async () => {
  root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-turn-on-'));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, 'solution', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    operations: {
      [`cloud-flow:${id(MOCKED)}`]: {
        mode: 'exported',
        steps: { Read: { mode: 'mock', status: 'Succeeded', outputs: {} } },
      },
    },
  });
  const { secret } = await (
    await fetch(app.url + '/_sim/api/dataverse/applications', {
      method: 'POST',
      headers: { 'x-sim-csrf': app.csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ appId: CLIENT, displayName: 'Invented client', roles: ['System Administrator'] }),
    })
  ).json();
  const form = {
    grant_type: 'client_credentials',
    client_id: CLIENT,
    client_secret: secret,
    scope: app.dataverse.origin + '/.default',
  };
  const answered = await fetch(app.dataverse.authority + '/oauth2/v2.0/token', {
    method: 'POST',
    body: new URLSearchParams(form),
  });
  token = (await answered.json()).access_token;
});
after(async () => {
  await app?.close();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

async function api(method, target, body) {
  const response = await fetch(`${app.dataverse.origin}/api/data/v9.2/${target}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
async function turnOn(number) {
  const { status, body } = await api('PATCH', `workflows(${id(number)})`, { statecode: 1 });
  const { body: stored } = await api('GET', `workflows(${id(number)})?$select=statecode`);
  return [status, stored.statecode, body?.error?.code ?? null, body?.error?.message ?? null];
}
const ON = [204, 1, null, null];
const refused = (message) => [400, 0, '0x80060467', message];

test('a flow with a fault in its definition does not turn on, and the first fault is told', async () => {
  for (const [number, label, , text] of definitions)
    assert.deepEqual(await turnOn(number), text === null ? ON : refused(wrapped(text)), label);
});

test('a row action with a field that its operation does not have keeps the flow off', async () => {
  for (const [number, label, , field] of fields)
    assert.deepEqual(
      await turnOn(number),
      field === null ? ON : refused(wrapped(noParameter(field), 'InvalidOpenApiFlow')),
      label,
    );
});

test('a child flow with the connections of its caller turns on, and its parent does not', async () => {
  assert.deepEqual(await turnOn(INVOKER), ON);
  const message = `The workflow with id '${id(INVOKER)}', name Invented child cannot be used as a child workflow because child workflows only support embedded connections.`;
  assert.deepEqual(await turnOn(CALLS_INVOKER), refused(wrapped(message, 'ChildFlowUnsupportedForInvokerConnections')));
  assert.deepEqual(await turnOn(CALLS_EMBEDDED), ON);
});

test('a flow with a connector that has no connection does not turn on', async () => {
  assert.deepEqual(
    await turnOn(UNBOUND),
    refused(
      'A connector was imported, however the related connection references need connections created and then any dependent flows can be started.',
    ),
  );
});

// @test-kind contract: a mock replaces the action, so the flow needs no connection for it
test('a flow whose action without a connection is mocked turns on', async () => {
  assert.deepEqual(await turnOn(MOCKED), ON);
});

// @test-kind contract: a definition that cannot be judged has its own report, so looking for its connections does not fail the request
test('a flow whose definition cannot be judged answers the request to turn it on', async () => {
  assert.deepEqual(await turnOn(ODD), ON);
});

test('the connection of a reference is replaced through the API and never taken away', async () => {
  const columns = 'connectionid,connectionreferencedisplayname';
  const read = async () => {
    const filter = "connectionreferencelogicalname eq 'x_shareddv'";
    const { body } = await api('GET', `connectionreferences?$select=${columns}&$filter=${filter}`);
    return body.value[0];
  };
  const { connectionreferenceid } = await read();
  const patch = async (body) => (await api('PATCH', `connectionreferences(${connectionreferenceid})`, body)).status;
  assert.equal(await patch({ connectionid: 'invented-one' }), 204);
  for (const connectionid of [null, '']) {
    assert.equal(await patch({ connectionid }), 204);
    assert.equal((await read()).connectionid, 'invented-one');
  }
  assert.equal(await patch({ connectionid: 'invented-two' }), 204);
  assert.equal((await read()).connectionid, 'invented-two');
});
