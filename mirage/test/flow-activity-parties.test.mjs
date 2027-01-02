// @test-kind unproven: the related rows of a flow's Dataverse "Add a new row" and "Update a row" follow the Web API (Microsoft Learn: Power Automate "Use relationships to modify rows", "ActivityParty entity"); the tests that cite a recording name it
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { flowGrants } from '../lib/flow-grants.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (n) => `55555555-5555-4555-8555-5555555555${String(n).padStart(2, '0')}`;
const [FLOW, USER, QUEUE, CONTACT, OTHER, MAIL, OID, ROLE, ABSENT] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(id);
const DATAVERSE = '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps';
const [FROM, TO, CC, OWNER] = [1, 2, 3, 9];

const call = (operationId, parameters) => ({
  type: 'OpenApiConnection',
  inputs: { host: { apiId: DATAVERSE, operationId }, parameters },
});
const party = (participationtypemask, row) => ({ participationtypemask, 'partyid@odata.bind': row });
const mail = (parties, extra = {}) =>
  call('CreateRecord', {
    entityName: 'emails',
    'item/subject': 'Hello',
    'item/activitypointer_activity_parties': parties,
    ...extra,
  });
const QUEUE_TO_CONTACT = [party(FROM, `queues(${QUEUE})`), party(TO, `contacts(${CONTACT})`)];
const chained = (actions) => {
  const names = Object.keys(actions);
  return Object.fromEntries(
    names.map((name, i) => [name, { ...actions[name], runAfter: i ? { [names[i - 1]]: ['Succeeded'] } : {} }]),
  );
};
const entity = (name, attributes) =>
  `<Entity><Name LocalizedName="${name}" OriginalName="${name}">${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${name}s</EntitySetName><OwnershipTypeMask>UserOwned</OwnershipTypeMask><attributes><attribute PhysicalName="${name}id"><Type>primarykey</Type><Name>${name}id</Name><LogicalName>${name}id</LogicalName></attribute><attribute PhysicalName="x_name"><Type>nvarchar</Type><Name>x_name</Name><LogicalName>x_name</LogicalName><MaxLength>100</MaxLength><DisplayMask>PrimaryName</DisplayMask></attribute>${attributes}</attributes></entity></EntityInfo></Entity>`;
const RELATIONSHIP =
  '<EntityRelationships><EntityRelationship Name="x_order_x_line"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>x_line</ReferencingEntityName><ReferencedEntityName>x_order</ReferencedEntityName><ReferencingAttributeName>x_orderid</ReferencingAttributeName><EntityRelationshipRoles><EntityRelationshipRole><NavigationPropertyName>x_orderid</NavigationPropertyName><RelationshipRoleType>1</RelationshipRoleType></EntityRelationshipRole><EntityRelationshipRole><NavigationPropertyName>x_order_x_line</NavigationPropertyName><RelationshipRoleType>0</RelationshipRoleType></EntityRelationshipRole></EntityRelationshipRoles></EntityRelationship></EntityRelationships>';

const grant = (name, ...operations) => ({ entity: name, operations });
// The whole row of "Add a new row" as one expression, the form in which Power Automate takes related rows.
const whole = (entityName, row) => call('CreateRecord', { entityName, item: `@json('${JSON.stringify(row)}')` });
const GRANTS = [
  grant('email', 'create', 'read', 'update'),
  grant('queue', 'read'),
  grant('contact', 'read'),
  { message: 'SendEmail', operations: ['execute'] },
];

/** Runs the actions in one flow, with explicit grants or as a user with a role of these privileges. */
async function runFlow(t, actions, { grants = GRANTS, privileges, tables = {} } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-parties-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const definition = {
    triggers: { manual: { type: 'Request', kind: 'Http', inputs: { schema: {} } } },
    actions: chained(actions),
  };
  for (const [name, text] of Object.entries({
    'Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'Other/Relationships/x_order.xml': RELATIONSHIP,
    'Entities/x_order/Entity.xml': entity('x_order', ''),
    'Entities/x_line/Entity.xml': entity(
      'x_line',
      '<attribute PhysicalName="x_orderid"><Type>lookup</Type><Name>x_orderid</Name><LogicalName>x_orderid</LogicalName></attribute>',
    ),
    'Roles/Writer.xml': `<Role id="{${ROLE}}" name="Contoso writer"><RolePrivileges>${(privileges ?? [])
      .map((name) => `<RolePrivilege name="${name}" level="Global" />`)
      .join('')}</RolePrivileges></Role>`,
    'Workflows/Mail.json': JSON.stringify({ properties: { definition } }),
    'Workflows/Mail.json.data.xml': `<Workflow WorkflowId="{${FLOW}}" Name="Mail"><Category>5</Category><StateCode>1</StateCode><JsonFileName>/Workflows/Mail.json</JsonFileName></Workflow>`,
  })) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const users = [
    { domainname: 'flow.owner@contoso.test', fullname: 'Flow Owner', objectId: OID, roles: ['Contoso writer'] },
  ];
  const app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: [root],
    dataverse: { enabled: true, port: 0, users },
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
        flowIdentities: { [FLOW]: privileges ? { objectId: OID } : { userId: USER, evidence: 'Invented', grants } },
      },
    ],
    initial: {
      version: 1,
      tables: {
        queue: [{ queueid: QUEUE, name: 'Desk', emailaddress: 'desk@example.invalid' }],
        contact: [
          { contactid: CONTACT, fullname: 'Reader', emailaddress1: 'reader@example.invalid' },
          { contactid: OTHER, fullname: 'Second', emailaddress1: 'second@example.invalid' },
        ],
        systemuser: [{ systemuserid: USER, fullname: 'Flow user', isdisabled: false }],
        ...tables,
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const response = await fetch(`${app.url}/_sim/api/flow-runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ processId: FLOW, input: {} }),
  });
  const { error } = await response.json();
  const [run] = await app.flowRuns({ processId: FLOW });
  const { journal } = await (await fetch(`${app.url}/_sim/api/flow-runs/${run.id}`)).json();
  const rows = (table) => app.store.tableRows(table);
  const parties = () =>
    rows('activityparty')
      .map((row) => [row.participationtypemask, row.partyid?.id ?? null, row.addressused ?? null])
      .sort(([a], [b]) => a - b);
  return { app, run, error, rows, parties, body: (name) => journal?.[name]?.outputs?.body };
}
const callersOnly = (parties) => parties.filter(([mask]) => mask !== OWNER);
const SENT_PARTIES = [
  [FROM, QUEUE, 'desk@example.invalid'],
  [TO, CONTACT, 'reader@example.invalid'],
];

test('a flow creates an email with its parties and sends it', async (t) => {
  const { app, run, error, rows, parties, body } = await runFlow(t, {
    Mail: mail(QUEUE_TO_CONTACT),
    Send: call('PerformBoundAction', {
      entityName: 'emails',
      actionName: 'Microsoft.Dynamics.CRM.SendEmail',
      recordId: "@outputs('Mail')?['body/activityid']",
      'item/IssueSend': true,
    }),
  });
  assert.equal(run.status, 'Succeeded', error?.message);
  assert.deepEqual(callersOnly(parties()), SENT_PARTIES);
  assert.equal(parties().filter(([mask]) => mask === OWNER).length, 1);
  const [email] = rows('email');
  assert.deepEqual(
    [email.sender, email.torecipients, email.statecode, email.statuscode],
    ['desk@example.invalid', 'reader@example.invalid;', 1, 6],
  );
  // The answer is the row, without the rows created with it.
  const answer = body('Mail');
  assert.equal(answer.activityid, email.activityid);
  assert.equal(answer.sender, 'desk@example.invalid');
  assert.deepEqual(
    Object.keys(answer).filter((name) => /_activity_parties$/.test(name)),
    [],
  );
  const outbox = await (await fetch(`${app.url}/_sim/api/outbox`)).json();
  assert.equal((outbox.entries ?? outbox.messages ?? outbox).length, 1);
});

// @test-kind contract: a principal with explicit grants sends an email with its Update grant (mirage/docs/operations.md, Dataverse provider)
test('SendEmail needs the Update grant on email when the user has no role', async (t) => {
  const grants = [grant('email', 'read'), { message: 'SendEmail', operations: ['execute'] }];
  const Send = call('PerformBoundAction', {
    entityName: 'emails',
    actionName: 'SendEmail',
    recordId: MAIL,
    'item/IssueSend': true,
  });
  const { error, rows } = await runFlow(t, { Send }, { grants, tables: stored });
  assert.match(error.message, /prvWriteActivity/);
  assert.equal(rows('email')[0].statecode, 0);
});

test('a party without a row keeps the address it names, in item mode too', async (t) => {
  const { run, error, rows, parties } = await runFlow(t, {
    Mail: mail([
      ...QUEUE_TO_CONTACT,
      { participationtypemask: CC, addressused: 'guest@example.invalid', 'partyid@odata.bind': '' },
    ]),
  });
  assert.equal(run.status, 'Succeeded', error?.message);
  assert.deepEqual(callersOnly(parties()), [...SENT_PARTIES, [CC, null, 'guest@example.invalid']]);
  assert.equal(rows('email')[0].sender, 'desk@example.invalid');
});

// @test-kind contract: the grants that preflight lists for a flow (mirage/docs/capabilities-and-preflight.md, Flow grants)
test('the listed grants of a flow name the tables of its parties', async (t) => {
  const actions = {
    Mail: mail(QUEUE_TO_CONTACT),
    Send: call('PerformBoundAction', { entityName: 'emails', actionName: 'SendEmail', recordId: MAIL }),
  };
  const { app } = await runFlow(t, { Mail: actions.Mail });
  const needed = flowGrants({ triggers: {}, actions }, { store: app.store });
  const byName = (list) => Object.fromEntries(list.map((item) => [item.entity ?? item.message, item.operations]));
  assert.deepEqual(byName(needed.grants), {
    ...byName(GRANTS),
    email: ['read', 'create', 'update'],
  });
  assert.deepEqual(needed.unresolved, []);
  const expression = flowGrants({ triggers: {}, actions: { Mail: mail("@body('Parties')") } }, { store: app.store });
  assert.match(expression.unresolved[0].reason, /activitypointer_activity_parties are an expression/);
});

// @test-kind contract: the parties of an activity need no grant, rows that only name an activity do (mirage/docs/operations.md, Dataverse provider)
test('only the own parties of an activity go without a grant on activityparty', async (t) => {
  const person = { lastname: 'Reader', contact_activity_parties: [{ participationtypemask: TO }] };
  const Person = call('CreateRecord', { entityName: 'contacts', item: person });
  const actions = { Person: whole('contacts', person) };
  const { app, error, rows } = await runFlow(t, actions, { grants: [grant('contact', 'create', 'read')] });
  assert.match(error.message, /denied create on activityparty/);
  assert.equal(rows('contact').length, 2);
  const { grants } = flowGrants({ triggers: {}, actions: { Person } }, { store: app.store });
  assert.deepEqual(grants, [grant('activityparty', 'create'), grant('contact', 'create')]);
});

const stored = {
  email: [{ activityid: MAIL, subject: 'Draft', statecode: 0, statuscode: 1 }],
  activityparty: [
    {
      activitypartyid: id(20),
      activityid: { id: MAIL, logical_name: 'email' },
      partyid: { id: CONTACT, logical_name: 'contact' },
      participationtypemask: TO,
    },
    {
      activitypartyid: id(21),
      activityid: { id: MAIL, logical_name: 'email' },
      partyid: { id: USER, logical_name: 'systemuser' },
      participationtypemask: OWNER,
    },
  ],
};
test('"Update a row" replaces the parties of the caller and keeps the owner', async (t) => {
  const change = (parties) =>
    call('UpdateOnlyRecord', {
      entityName: 'emails',
      recordId: MAIL,
      'item/activitypointer_activity_parties': parties,
    });
  const { run, error, rows, parties } = await runFlow(
    t,
    { Change: change([party(TO, `contacts(${OTHER})`)]) },
    { tables: stored },
  );
  assert.equal(run.status, 'Succeeded', error?.message);
  assert.deepEqual(
    parties().map(([mask, row]) => [mask, row]),
    [
      [TO, OTHER],
      [OWNER, USER],
    ],
  );
  assert.equal(rows('email')[0].torecipients, 'second@example.invalid;');
});

// @test-kind contract: the Update grant on an activity covers its parties, for explicit grants and for roles (mirage/docs/operations.md, Dataverse provider)
test('an update of the parties needs the right to update the activity', async (t) => {
  const Change = call('UpdateOnlyRecord', {
    entityName: 'emails',
    recordId: MAIL,
    'item/activitypointer_activity_parties': [party(TO, `contacts(${OTHER})`)],
  });
  const contact = grant('contact', 'read');
  // Append To on Activity is asked as well (recorded 2027-01-01 for the Dataverse Web API, two runs).
  const roles = ['prvReadActivity', 'prvAppendActivity', 'prvAppendToActivity', 'prvReadContact', 'prvAppendToContact'];
  for (const [allowed, refused, message] of [
    [
      { grants: [grant('email', 'update', 'read'), contact] },
      { grants: [grant('email', 'read'), contact] },
      /denied update on email/,
    ],
    [{ privileges: [...roles, 'prvWriteActivity'] }, { privileges: roles }, /prvWriteActivity/],
  ]) {
    const changed = await runFlow(t, { Change }, { ...allowed, tables: stored });
    assert.equal(changed.run.status, 'Succeeded', changed.error?.message);
    assert.deepEqual(callersOnly(changed.parties()), [[TO, OTHER, 'second@example.invalid']]);
    const kept = await runFlow(t, { Change }, { ...refused, tables: stored });
    assert.match(kept.error.message, message);
    assert.equal(callersOnly(kept.parties())[0][1], CONTACT);
  }
});

test('a refused party of an update leaves the email and its parties as they were', async (t) => {
  const privileges = ['Create', 'Read', 'Write', 'Append', 'AppendTo'].map((name) => `prv${name}Activity`);
  const Change = call('UpdateOnlyRecord', {
    entityName: 'emails',
    recordId: MAIL,
    'item/subject': 'Changed',
    'item/activitypointer_activity_parties': [party(TO, `contacts(${OTHER})`)],
  });
  const { error, rows, parties } = await runFlow(
    t,
    { Change },
    { privileges: [...privileges, 'prvReadContact'], tables: stored },
  );
  assert.match(error.message, /prvAppendToContact/);
  assert.equal(rows('email')[0].subject, 'Draft');
  assert.deepEqual(
    parties().map(([mask, row]) => [mask, row]),
    [
      [TO, CONTACT],
      [OWNER, USER],
    ],
  );
});

test('a refused or missing party row leaves no email and no party', async (t) => {
  const without = (name) => GRANTS.filter((item) => item.entity !== name);
  for (const [options, parties, message] of [
    [{ grants: without('email') }, QUEUE_TO_CONTACT, /denied create on email/],
    [{ grants: without('contact') }, QUEUE_TO_CONTACT, /denied read on contact/],
    [{}, [party(TO, `contacts(${ABSENT})`)], /Does Not Exist/],
  ]) {
    const { error, rows } = await runFlow(t, { Mail: mail(parties) }, options);
    assert.match(error.message, message);
    assert.deepEqual([rows('email').length, rows('activityparty').length], [0, 0]);
  }
});

const ACTIVITY = [
  'prvCreateActivity',
  'prvReadActivity',
  'prvWriteActivity',
  'prvAppendActivity',
  'prvAppendToActivity',
];
const LINKED = ['prvReadQueue', 'prvAppendToQueue', 'prvReadContact', 'prvAppendToContact'];
test('the roles of a flow user decide on each party as on the Web API', async (t) => {
  const allowed = await runFlow(t, { Mail: mail(QUEUE_TO_CONTACT) }, { privileges: [...ACTIVITY, ...LINKED] });
  assert.equal(allowed.run.status, 'Succeeded', allowed.error?.message);
  assert.deepEqual(callersOnly(allowed.parties()), SENT_PARTIES);
  const refused = await runFlow(
    t,
    { Mail: mail(QUEUE_TO_CONTACT) },
    { privileges: [...ACTIVITY, ...LINKED].filter((name) => name !== 'prvAppendToContact') },
  );
  assert.match(refused.error.message, /prvAppendToContact/);
  assert.deepEqual([refused.rows('email').length, refused.rows('activityparty').length], [0, 0]);
});

const ORDERS = [grant('x_order', 'create', 'read', 'update'), grant('x_line', 'create', 'read', 'update')];
// @test-kind observation: recorded 2027-01-01 in a hosted environment, two runs: "Add a new row" with the whole item as one JSON expression creates and links the rows of a collection and of a single-valued navigation
test('a create writes the rows of collection and single-valued navigations', async (t) => {
  const { run, error, rows } = await runFlow(
    t,
    {
      Order: whole('x_orders', { x_name: 'One', x_order_x_line: [{ x_name: 'a' }, { x_name: 'b' }] }),
      Line: whole('x_lines', { x_name: 'One', x_orderid: { x_name: 'Parent' } }),
    },
    { grants: ORDERS },
  );
  assert.equal(run.status, 'Succeeded', error?.message);
  const names = new Map(rows('x_order').map((row) => [row.x_orderid, row.x_name]));
  assert.deepEqual(
    rows('x_line').map((row) => [row.x_name, names.get(row.x_orderid.id)]),
    [
      ['a', 'One'],
      ['b', 'One'],
      ['One', 'Parent'],
    ],
  );
});

test('related rows need Create on their table', async (t) => {
  const actions = { Order: whole('x_orders', { x_name: 'One', x_order_x_line: [{ x_name: 'a' }] }) };
  const grants = await runFlow(t, actions, { grants: ORDERS.slice(0, 1) });
  assert.match(grants.error.message, /denied create on x_line/);
  const own = ['prvCreatex_order', 'prvReadx_order', 'prvAppendTox_order'];
  const roles = await runFlow(t, actions, { privileges: own });
  assert.match(roles.error.message, /prvCreatex_line/i);
  assert.deepEqual([grants.rows('x_order').length, roles.rows('x_order').length], [0, 0]);
});

// @test-kind observation: recorded 2027-01-01 in a hosted environment, two runs each: "Update a row" with related rows that are no parties in its whole row fails with this text
test('an update refuses related rows that are no parties', async (t) => {
  const { error, rows } = await runFlow(
    t,
    {
      Change: call('UpdateOnlyRecord', {
        entityName: 'x_orders',
        recordId: MAIL,
        item: `@json('{"x_order_x_line":[{"x_name":"a"}]}')`,
      }),
    },
    { grants: ORDERS, tables: { x_order: [{ x_orderid: MAIL, x_name: 'One' }] } },
  );
  assert.match(error.message, /Deep update of navigation properties is not allowed/);
  assert.equal(rows('x_line').length, 0);
});

// @test-kind observation: recorded 2027-01-01 in a hosted environment, two runs each: a flow cannot be turned on while "Add a new row" gives related rows that are no parties as a field of their own
test('a flow with related rows in a field of their own does not run', async (t) => {
  const json = (value) => `@json('${JSON.stringify(value)}')`;
  for (const [entityName, field, value] of [
    ['x_orders', 'item/x_order_x_line', [{ x_name: 'a' }]],
    ['x_orders', 'item/x_order_x_line', json([{ x_name: 'a' }])],
    ['x_lines', 'item/x_orderid', json({ x_name: 'Parent' })],
  ]) {
    const Add = call('CreateRecord', { entityName, 'item/x_name': 'One', [field]: value });
    const { run, error, rows } = await runFlow(t, { Add }, { grants: ORDERS });
    const text = `Flow save failed with code 'WorkflowOperationParametersExtraParameter' and message 'The API operation does not contain a definition for parameter '${field}'.'.`;
    assert.equal(error.message, text);
    assert.notEqual(run?.status, 'Succeeded');
    assert.deepEqual([rows('x_order').length, rows('x_line').length], [0, 0]);
  }
});

// @test-kind observation: recorded 2027-01-01 in a hosted environment, two runs: a To party whose contact is missing fails the action with 404, NotFound, 0x80040217 and this text, and leaves no email
test('a party whose contact is missing fails the action and names the table', async (t) => {
  const { run, rows, body } = await runFlow(t, {
    Mail: mail([party(FROM, `queues(${QUEUE})`), party(TO, `contacts(${ABSENT})`)]),
  });
  const { action, status, code, statusCode } = run.failedAction;
  assert.deepEqual([action, status, code, statusCode], ['Mail', 'Failed', 'NotFound', 404]);
  assert.deepEqual(body('Mail').error, {
    code: '0x80040217',
    message: `Entity 'Contact' With Id = ${ABSENT} Does Not Exist`,
  });
  assert.deepEqual([rows('email').length, rows('activityparty').length], [0, 0]);
});

// @test-kind observation: recorded 2027-01-01 in a hosted environment, two runs of each step: the sender, the recipients and the parties of an email that a flow creates, changes and upserts
test('the parties of an email are the recorded ones for each form of the field', async (t) => {
  const json = (value) => `@json('${JSON.stringify(value)}')`;
  const copy = { participationtypemask: CC, addressused: 'copy@example.invalid' };
  const [from, to, cc, owner] = [...SENT_PARTIES, [CC, null, copy.addressused], [OWNER, USER, null]];
  const [sender, recipients] = ['desk@example.invalid', 'reader@example.invalid;'];
  const change = call('UpdateOnlyRecord', {
    entityName: 'emails',
    recordId: "@outputs('Mail')?['body/activityid']",
    'item/activitypointer_activity_parties': [party(TO, `contacts(${OTHER})`)],
  });
  const upsert = call('UpdateRecord', {
    entityName: 'emails',
    recordId: MAIL,
    'item/subject': 'Hello',
    'item/activitypointer_activity_parties': QUEUE_TO_CONTACT,
  });
  const second = [TO, OTHER, 'second@example.invalid'];
  for (const [label, actions, columns, expected] of [
    ['a list', { Mail: mail(QUEUE_TO_CONTACT) }, [sender, recipients], [from, to, owner]],
    ['an expression', { Mail: mail(json([...QUEUE_TO_CONTACT, copy])) }, [sender, recipients], [from, to, cc, owner]],
    ['only an address', { Mail: mail([copy]) }, [null, null], [cc, owner]],
    [
      'an invalid mask',
      { Mail: mail([QUEUE_TO_CONTACT[0], party(99, `contacts(${CONTACT})`)]) },
      [sender, null],
      [from, owner],
    ],
    [
      'another To',
      { Mail: mail(QUEUE_TO_CONTACT), Change: change },
      [null, 'second@example.invalid;'],
      [second, owner],
    ],
    ['an upsert of a new row', { Upsert: upsert }, [sender, recipients], [from, to, owner]],
  ]) {
    const { run, error, rows, parties } = await runFlow(t, actions);
    assert.equal(run.status, 'Succeeded', `${label}: ${error?.message}`);
    const [email] = rows('email');
    assert.deepEqual([email.sender ?? null, email.torecipients ?? null], columns, label);
    assert.deepEqual(parties(), expected, label);
  }
});
