// @test-kind contract: Paqvilo's preflight grant list (mirage/docs/capabilities-and-preflight.md) names exactly the backend grants the local Dataverse flow actions check
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';
import { flowGrants, flowStepGrants } from '../lib/flow-grants.mjs';

const PARENT = '77777777-7777-4777-8777-0000000002a1',
  CHILD = '77777777-7777-4777-8777-0000000002a2',
  TAG = '77777777-7777-4777-8777-0000000002a3',
  OWNER = '77777777-7777-4777-8777-0000000002a4';
const API = '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps';
const lookup = (schemaName, entity, column) => ({ schemaName, entity, from: column, to: column, many: false });

function createStore() {
  const table = (entitySet, idColumn, fields, relationships = {}) => ({ entitySet, idColumn, fields, relationships });
  const name = { x_name: { type: 'string' } };
  return new DataStore({
    state: {
      version: 1,
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'enforce' },
      mappings: {
        x_owner: table('x_owners', 'x_ownerid', name),
        x_parent: table(
          'x_parents',
          'x_parentid',
          { ...name, x_ownerid: { type: 'lookup' } },
          {
            x_ownerid: lookup('x_owner_parents', 'x_owner', 'x_ownerid'),
            x_parent_children: {
              schemaName: 'x_parent_children',
              entity: 'x_child',
              from: 'x_parentid',
              to: 'x_parentid',
              many: true,
            },
            x_parent_tags: {
              schemaName: 'x_parent_tags',
              entity: 'x_tag',
              from: 'x_parentid',
              to: 'x_tagid',
              many: true,
              intersect: { entity: 'x_parent_tag', from: 'x_parentid', to: 'x_tagid' },
            },
          },
        ),
        x_child: table('x_children', 'x_childid', { ...name, x_parentid: { type: 'lookup' } }),
        x_tag: table('x_tags', 'x_tagid', name),
        x_parent_tag: table('x_parent_tags', 'x_parent_tagid', {
          x_parentid: { type: 'guid' },
          x_tagid: { type: 'guid' },
        }),
      },
      tables: {
        x_owner: [{ x_ownerid: OWNER, x_name: 'owner' }],
        x_parent: [{ x_parentid: PARENT, x_name: 'parent', x_ownerid: null }],
        x_child: [{ x_childid: CHILD, x_name: 'child', x_parentid: null }],
        x_tag: [{ x_tagid: TAG, x_name: 'tag' }],
        x_parent_tag: [],
      },
    },
  });
}

const step = (operationId, parameters) => ({
  type: 'OpenApiConnection',
  inputs: { host: { apiId: API, operationId }, parameters },
});
const chain = (steps) =>
  Object.fromEntries(
    steps.map(([name, action], index) => [
      name,
      { ...action, runAfter: index ? { [steps[index - 1][0]]: ['Succeeded'] } : {} },
    ]),
  );
const recurrence = { daily: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } };

// Each case is one kind of access; its grants are exactly the listed ones.
const CASES = {
  create: [
    [
      'Add',
      step('CreateRecord', {
        entityName: 'x_parents',
        'item/x_name': 'new',
        'item/x_ownerid@odata.bind': `x_owners(${OWNER})`,
      }),
    ],
  ],
  get: [['Get', step('GetItem', { entityName: 'x_parents', recordId: PARENT })]],
  expand: [['List', step('ListRecords', { entityName: 'x_parents', $expand: 'x_parent_children($select=x_name)' })]],
  fetchExpand: [
    [
      'List',
      step('ListRecords', {
        entityName: 'x_parents',
        fetchXml: '<fetch><entity name="x_parent"><attribute name="x_name"/></entity></fetch>',
        $expand: 'x_ownerid($select=x_name)',
      }),
    ],
  ],
  fetch: [
    [
      'Fetch',
      step('ListRecords', {
        entityName: 'x_children',
        fetchXml:
          '<fetch><entity name="x_child"><attribute name="x_name"/><link-entity name="x_parent" from="x_parentid" to="x_parentid" link-type="outer"/></entity></fetch>',
      }),
    ],
  ],
  // An upsert of an existing row reads and updates it; of a missing row, creates it.
  upsert: [
    ['Keep', step('UpdateRecord', { entityName: 'x_parents', recordId: PARENT, 'item/x_name': 'kept' })],
    ['Insert', step('UpdateRecord', { entityName: 'x_parents', recordId: OWNER, 'item/x_name': 'inserted' })],
  ],
  change: [
    ['Change', step('UpdateOnlyRecord', { entityName: 'x_parents', recordId: PARENT, 'item/x_name': 'changed' })],
    ['Remove', step('DeleteRecord', { entityName: 'x_tags', recordId: TAG })],
  ],
  relateLookup: [
    [
      'Relate',
      step('AssociateEntities', {
        entityName: 'x_parents',
        recordId: PARENT,
        associationEntityRelationship: 'x_parent_children',
        '@odata.id': `x_children(${CHILD})`,
      }),
    ],
    [
      'Unrelate',
      step('DisassociateEntities', {
        entityName: 'x_parents',
        recordId: PARENT,
        associationEntityRelationship: 'x_parent_children',
        $id: `x_children(${CHILD})`,
      }),
    ],
  ],
  relateIntersect: [
    [
      'Relate',
      step('AssociateEntities', {
        entityName: 'x_parents',
        recordId: PARENT,
        associationEntityRelationship: 'x_parent_tags',
        '@odata.id': `x_tags(${TAG})`,
      }),
    ],
    [
      'Unrelate',
      step('DisassociateEntities', {
        entityName: 'x_parents',
        recordId: PARENT,
        associationEntityRelationship: 'x_parent_tags',
        $id: `x_tags(${TAG})`,
      }),
    ],
  ],
};

async function run(steps, grants) {
  const store = createStore();
  const definition = { triggers: recurrence, actions: chain(steps) };
  return executeFlowDefinition({
    definition,
    input: {},
    store,
    connectors: createConnectorRuntime({ store }),
    serviceProfile: { userId: PARENT, evidence: 'Invented flow owner', grants },
  });
}

test('the listed grants run every action, and each one of them is needed', async () => {
  for (const [name, steps] of Object.entries(CASES)) {
    const { grants, unresolved } = flowGrants(
      { triggers: recurrence, actions: chain(steps) },
      { store: createStore() },
    );
    assert.deepEqual(unresolved, [], name);
    const result = await run(steps, grants);
    for (const [action] of steps) assert.equal(result.actions[action].status, 'Succeeded', `${name} ${action}`);
    for (const grant of grants)
      for (const operation of grant.operations) {
        const reduced = grants.map((other) =>
          other === grant ? { ...other, operations: other.operations.filter((item) => item !== operation) } : other,
        );
        await assert.rejects(run(steps, reduced), /denied/, `${name} without ${grant.entity} ${operation}`);
      }
  }
});

test('"Update a row" needs create only for a row that is missing', async () => {
  const [Keep, Insert] = CASES.upsert;
  const listOf = (steps) =>
    flowGrants({ triggers: recurrence, actions: chain(steps) }, { store: createStore() }).grants;
  const grants = listOf([Keep]);
  assert.deepEqual(grants, [
    { entity: 'x_parent', operations: ['read', 'create', 'update'], onlyWhenMissing: ['create'] },
  ]);
  assert.equal((await run([Keep, Insert], grants)).actions.Insert.status, 'Succeeded');
  // A project whose rows always exist may leave the marked operation out.
  const unmarked = grants.map(({ entity, operations, onlyWhenMissing }) => ({
    entity,
    operations: operations.filter((operation) => !onlyWhenMissing.includes(operation)),
  }));
  assert.equal((await run([Keep], unmarked)).actions.Keep.status, 'Succeeded');
  await assert.rejects(run([Insert], unmarked), /denied create on x_parent/);
  // Another action that creates rows needs the grant in any case.
  assert.deepEqual(listOf([Keep, CASES.create[0]]), [
    { entity: 'x_owner', operations: ['read'] },
    { entity: 'x_parent', operations: ['read', 'create', 'update'] },
  ]);
});

test('a whole row as one expression is reported when only the run knows it, and its related rows need Create on their table', async () => {
  const add = (item) => [['Add', step('CreateRecord', { entityName: 'x_parents', item })]];
  const text = `'{"x_name":"new","x_parent_children":[{"x_name":"child"}]}'`;
  const grantsOf = (steps) => flowGrants({ triggers: recurrence, actions: chain(steps) }, { store: createStore() });
  assert.deepEqual(grantsOf(add(`@json(${text})`)), {
    grants: [
      { entity: 'x_child', operations: ['create'] },
      { entity: 'x_parent', operations: ['create'] },
    ],
    unresolved: [],
  });
  const steps = add(`@json(concat(${text}, substring(guid(), 0, 0)))`);
  const { grants, unresolved } = grantsOf(steps);
  assert.deepEqual(grants, [{ entity: 'x_parent', operations: ['create'] }]);
  assert.deepEqual(unresolved, [
    {
      action: 'Add',
      reason: 'The row is an expression, so the columns it writes and the rows it binds are not known.',
    },
  ]);
  await assert.rejects(run(steps, grants), /denied create on x_child/);
  const result = await run(steps, [...grants, { entity: 'x_child', operations: ['create'] }]);
  assert.equal(result.actions.Add.status, 'Succeeded');
});

test('an invalid grant is refused with its value and the allowed ones', async () => {
  const [Add] = CASES.create;
  const bound = [
    { entity: 'x_parent', operations: ['create'] },
    { entity: 'x_owner', operations: ['read'] },
  ];
  assert.equal((await run([Add], bound)).actions.Add.status, 'Succeeded');
  const allowed = 'Allowed: read, create, update, delete, associate, disassociate, assign, share.';
  for (const [grant, message] of [
    [
      { entity: 'x_parent', operations: ['create', 'append'] },
      `operation 'append' on x_parent is unknown. ${allowed} To bind a row, grant read on the table of that row.`,
    ],
    [
      { entity: 'x_owner', operations: ['appendTo'] },
      `operation 'appendTo' on x_owner is unknown. ${allowed} To bind a row, grant read on the table of that row.`,
    ],
    [{ entity: 'x_owner', operations: ['write'] }, `operation 'write' on x_owner is unknown. ${allowed}`],
    [{ entity: 'x_owner', operations: [undefined] }, `operation undefined on x_owner is unknown. ${allowed}`],
    [{ entity: 'x_owner', operations: 'read' }, "operations of x_owner is 'read', not a list."],
    [{ entity: 'x owner', operations: ['read'] }, "entity 'x owner' is not the logical name of a table."],
    [
      { message: 'x_Echo', operations: ['read'] },
      "a grant on message 'x_Echo' needs the message name and operations: ['execute'], without a predicate.",
    ],
    [{ entity: 'x_owner', operations: ['read'], predicate: 'mine' }, "predicate of x_owner is 'mine', not a function."],
    [null, "null is not { entity, operations } or { message, operations: ['execute'] }."],
  ])
    await assert.rejects(run([Add], [...bound, grant]), { message: `Invalid local backend grant: ${message}` });
});

test('the list names intersect tables, the trigger table and nested actions, skips mocks and reports expressions', () => {
  const definition = {
    triggers: {
      row: {
        type: 'OpenApiConnectionWebhook',
        inputs: {
          host: { apiId: API, operationId: 'SubscribeWebhookTrigger' },
          parameters: {
            'subscriptionRequest/message': 1,
            'subscriptionRequest/entityname': 'x_owner',
            'subscriptionRequest/scope': 4,
          },
        },
      },
    },
    actions: {
      Gate: {
        type: 'If',
        expression: { equals: [1, 1] },
        actions: { Relate: CASES.relateIntersect[0][1] },
        else: { actions: { Get: CASES.get[0][1] } },
      },
      Mocked: step('DeleteRecord', { entityName: 'x_children', recordId: CHILD }),
      Dynamic: step('GetItem', { entityName: "@triggerBody()?['table']", recordId: CHILD }),
      Named: step('PerformUnboundAction', { actionName: "@{triggerBody()?['name']}" }),
      Elsewhere: step('PerformUnboundAction', { actionName: 'Microsoft.Dynamics.CRM.x_Echo' }),
      Bound: step('PerformBoundAction', { entityName: 'x_tags', recordId: TAG, actionName: 'x_Close' }),
      Download: step('GetEntityFileImageFieldContent', {
        entityName: 'x_children',
        recordId: CHILD,
        fileImageFieldName: 'x_photo',
      }),
      Upload: step('UpdateEntityFileImageFieldContent', {
        entityName: 'x_children',
        recordId: CHILD,
        fileImageFieldName: 'x_photo',
      }),
    },
  };
  assert.deepEqual(flowGrants(definition, { store: createStore(), steps: { Mocked: { mode: 'mock' } } }), {
    grants: [
      { entity: 'x_child', operations: ['read', 'update'] },
      { entity: 'x_owner', operations: ['read'] },
      { entity: 'x_parent', operations: ['read', 'associate'] },
      { entity: 'x_parent_tag', operations: ['create'] },
      { entity: 'x_tag', operations: ['read', 'associate'] },
      { message: 'x_Close', operations: ['execute'] },
      { message: 'x_Echo', operations: ['execute'] },
    ],
    unresolved: [
      { action: 'Dynamic', reason: 'The table is not known.' },
      { action: 'Named', reason: 'The action name is an expression.' },
    ],
  });
});

test('one grant inspection checks repeated queries once, retaining each refusal and reading changes next time', () => {
  const store = createStore();
  const list = (name) =>
    step('ListRecords', {
      entityName: 'x_parents',
      fetchXml: `<fetch><entity name="x_parent"><attribute name="${name}"/></entity></fetch>`,
    });
  const actions = chain([
    ['First', list('x_name')],
    ['Other', list('x_other')],
    ['Again', list('x_name')],
    ['OtherAgain', list('x_other')],
  ]);
  let calls = 0;
  let missing = true;
  store.fetchXml = (xml) => {
    calls++;
    if (missing && xml.includes('x_other')) throw new Error('Invalid field');
  };
  const refusals = () =>
    flowStepGrants({ actions }, { store })
      .filter(({ refused }) => refused.length)
      .map(({ action }) => action);
  assert.deepEqual(refusals(), ['Other', 'OtherAgain']);
  assert.equal(calls, 2);
  missing = false;
  assert.deepEqual(refusals(), []);
  assert.equal(calls, 4);
});
