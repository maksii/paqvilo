// @test-kind contract: Paqvilo's Dataverse List rows connector paging, FetchXML and $expand through the SDK service grants, answered as Web API rows
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { inspectFlowDefinition } from '../lib/flow-runtime.mjs';

// Dataverse List rows with fetchXml, $expand and 5,000-row pages continued through $skiptoken / @odata.nextLink.
const ops = ['read', 'create', 'update', 'delete'];
const id = (n) => `77777777-7777-4777-8777-${String(n).padStart(12, '0')}`;
const hidden = (row) => row.x_name !== 'c-hidden';
const profile = {
  userId: id(100),
  evidence: 'Invented flow owner',
  grants: [
    { entity: 'x_parent', operations: ops },
    { entity: 'x_child', operations: ['read'], predicate: hidden },
  ],
};
const PARENTS = 5001;
function setup(extraGrants = [], secrets = []) {
  const parents = Array.from({ length: PARENTS }, (_, i) => ({
    x_parentid: id(1000 + i),
    x_name: 'p' + String(i).padStart(5, '0'),
  }));
  const children = [
    { x_childid: id(201), x_name: 'c-shown', x_parentid: id(1000) },
    { x_childid: id(202), x_name: 'c-hidden', x_parentid: id(1000) },
  ];
  const store = new DataStore({
    state: {
      version: 1,
      mappings: {
        x_parent: {
          entitySet: 'x_parents',
          idColumn: 'x_parentid',
          fields: { x_name: { type: 'string' } },
          relationships: {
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
        },
        x_child: {
          entitySet: 'x_children',
          idColumn: 'x_childid',
          fields: { x_name: { type: 'string' }, x_parentid: { type: 'lookup' } },
        },
        x_secret: { entitySet: 'x_secrets', idColumn: 'x_secretid', fields: { x_name: { type: 'string' } } },
      },
      tables: { x_parent: parents, x_child: children, x_secret: secrets },
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'enforce' },
    },
  });
  const connectors = createConnectorRuntime({ store });
  const principal = { ...profile, grants: [...profile.grants, ...extraGrants] };
  const list = (parameters, extra = {}) =>
    connectors.invoke({
      connectorId: 'shared_commondataserviceforapps',
      operationId: 'ListRecords',
      parameters: { entityName: 'x_parents', ...parameters },
      context: { principal },
      ...extra,
    });
  return { connectors, list };
}

test('List rows answers 5,000 rows with an @odata.nextLink whose skip token reads the next page; pagination follows it', async () => {
  const { list } = setup();
  const first = await list({ $orderby: 'x_name', 'x-ms-odata-metadata-full': false });
  assert.equal(Object.hasOwn(first.body.value[0], '@odata.id'), false);
  assert.equal(first.body.value.length, 5000);
  assert.equal(first.nextLink, first.body['@odata.nextLink']);
  const skiptoken = new URL(first.nextLink, 'http://localhost/').searchParams.get('$skiptoken');
  const second = await list({ $orderby: 'x_name', $skiptoken: skiptoken });
  assert.deepEqual(
    [second.body.value.length, second.body.value[0].x_name, second.nextLink, second.body['@odata.nextLink']],
    [1, 'p05000', undefined, undefined],
  );
  const all = await list({ $orderby: 'x_name' }, { pagination: { minimumItemCount: 100000 } });
  assert.deepEqual([all.body.value.length, all.nextLink, all.body['@odata.nextLink']], [PARENTS, undefined, undefined]);
  await assert.rejects(async () => list({ $skiptoken: 'invented' }), { status: 400, code: 'LocalFlowExpression' });
});

// @test-kind observation: recorded 2026-12-22, two runs: a $filter of the Dataverse Web API that negates a text function or compares it with false; an invented table
test('a $filter of List rows reads the text functions as the Dataverse Web API does', async () => {
  const secrets = ['Alpha', 'Beta', null].map((x_name, i) => ({ x_secretid: id(300 + i), x_name }));
  const { list } = setup([{ entity: 'x_secret', operations: ['read'] }], secrets);
  const names = async ($filter) =>
    (await list({ entityName: 'x_secrets', $filter })).body.value.map((row) => row.x_name ?? null);
  assert.deepEqual(await names("startswith(x_name,'a') eq false"), ['Alpha']);
  assert.deepEqual(await names("not startswith(x_name,'a')"), ['Beta', null]);
});

test('fetchXml runs through the secured SDK fetch with the same paging', async () => {
  const { list } = setup();
  const xml =
    '<fetch page="9"><entity name="x_parent"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>';
  const first = await list({ fetchXml: xml });
  assert.deepEqual(
    [first.body.value.length, first.body.value[0].x_name, Boolean(first.nextLink)],
    [5000, 'p00000', true],
  );
  const skiptoken = new URL(first.nextLink, 'http://localhost/').searchParams.get('$skiptoken');
  const second = await list({ fetchXml: xml, $skiptoken: skiptoken });
  assert.deepEqual([second.body.value.length, second.body.value[0].x_name, second.nextLink], [1, 'p05000', undefined]);
  // The child predicate filters fetched rows; a table without a read grant is refused.
  const children = await list({
    entityName: 'x_children',
    fetchXml: '<fetch><entity name="x_child"><attribute name="x_name"/></entity></fetch>',
  });
  assert.deepEqual(
    children.body.value.map((r) => r.x_name),
    ['c-shown'],
  );
  await assert.rejects(
    async () => list({ entityName: 'x_secrets', fetchXml: '<fetch><entity name="x_secret"/></fetch>' }),
    { status: 403, code: 'LocalBackendPermissionDenied' },
  );
  await assert.rejects(async () => list({ fetchXml: xml, $filter: "x_name eq 'p1'" }), { status: 400 });
});

test('$expand reads related rows through the SDK service grants and keeps $select', async () => {
  const { list, connectors } = setup();
  const query = {
    $filter: `x_parentid eq ${id(1000)}`,
    $select: 'x_name',
    $expand: 'x_parent_children($select=x_name)',
  };
  const full = await list(query);
  const expanded = full.body.value[0].x_parent_children;
  assert.equal(expanded.length, 1);
  assert.equal(expanded[0]['@odata.id'], `/api/data/v9.2/x_children(${id(201)})`);
  assert.equal(expanded[0]['@odata.type'], '#Microsoft.Dynamics.CRM.x_child');
  assert.equal(Object.hasOwn(expanded[0], '_x_parentid_value'), false);
  const answer = await list({ ...query, 'x-ms-odata-metadata-full': false });
  // Web API rows: the row and each expanded collection row carry their @odata.etag.
  const [parent] = answer.body.value,
    [child] = parent.x_parent_children;
  assert.match(parent['@odata.etag'], /^W\/"\d+"$/);
  assert.match(child['@odata.etag'], /^W\/"\d+"$/);
  assert.deepEqual(answer.body.value, [
    {
      '@odata.etag': parent['@odata.etag'],
      x_parentid: id(1000),
      x_name: 'p00000',
      x_parent_children: [{ '@odata.etag': child['@odata.etag'], x_childid: id(201), x_name: 'c-shown' }],
    },
  ]);
  await assert.rejects(async () => list({ $expand: 'x_parent_tags' }), { status: 501, code: 'LocalFlowUnsupported' });
  await assert.rejects(async () => list({ $expand: 'x_missing' }), { status: 400 });
  const denied = { ...profile, grants: [profile.grants[0]] };
  await assert.rejects(
    async () =>
      connectors.invoke({
        connectorId: 'shared_commondataserviceforapps',
        operationId: 'ListRecords',
        parameters: { entityName: 'x_parents', $top: 1, $expand: 'x_parent_children' },
        context: { principal: denied },
      }),
    { status: 403, code: 'LocalBackendPermissionDenied' },
  );
  // Inspection accepts the parameters; relevance search stays unsupported.
  const def = {
    triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: {} } } },
    actions: {
      L: {
        type: 'OpenApiConnection',
        runAfter: {},
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps',
            operationId: 'ListRecords',
          },
          parameters: {
            entityName: 'x_parents',
            $expand: 'x_parent_children',
            fetchXml: '<fetch/>',
            $skiptoken: 'x',
            'x-ms-odata-metadata-full': false,
          },
        },
      },
    },
  };
  assert.deepEqual(inspectFlowDefinition(def, {}, { connectors, principal: profile }).errors, []);
  await assert.rejects(
    async () =>
      connectors.invoke({
        connectorId: 'shared_commondataserviceforapps',
        operationId: 'GetRelevantRows',
        parameters: { search: 'p' },
        context: { principal: profile },
      }),
    { status: 501 },
  );
});

test('$expand finds the related rows of a page without comparing every pair', async (t) => {
  const SIZE = 400,
    parents = Array.from({ length: SIZE }, (_, i) => ({ x_parentid: id(1000 + i), x_name: 'p' + i })),
    // Two children for each parent but the last, in another order than the parents, and one without a parent.
    children = Array.from({ length: 2 * SIZE - 2 }, (_, i) => ({
      x_childid: id(5000 + i),
      x_name: 'c' + i,
      x_parentid: id(1000 + ((((SIZE - 2 - i) % (SIZE - 1)) + (SIZE - 1)) % (SIZE - 1))),
    }));
  children.push({ x_childid: id(9000), x_name: 'orphan', x_parentid: null });
  const relationship = { schemaName: 'x_parent_children', entity: 'x_child', from: 'x_parentid', to: 'x_parentid' };
  const store = await new DataStore({
    state: {
      version: 1,
      mappings: {
        x_parent: {
          entitySet: 'x_parents',
          idColumn: 'x_parentid',
          fields: { x_name: { type: 'string' } },
          relationships: { x_parent_children: { ...relationship, many: true } },
        },
        x_child: {
          entitySet: 'x_children',
          idColumn: 'x_childid',
          fields: { x_name: { type: 'string' }, x_parentid: { type: 'lookup', target: 'x_parent' } },
        },
      },
      tables: { x_parent: parents, x_child: children },
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'enforce' },
    },
  }).init();
  const connectors = createConnectorRuntime({ store });
  const lowered = t.mock.method(String.prototype, 'toLowerCase');
  const list = (expand) =>
    connectors.invoke({
      connectorId: 'shared_commondataserviceforapps',
      operationId: 'ListRecords',
      parameters: { entityName: 'x_parents', $expand: expand },
      context: {
        principal: {
          userId: id(100),
          evidence: 'Invented flow owner',
          grants: ['x_parent', 'x_child'].map((entity) => ({ entity, operations: ['read'] })),
        },
      },
    });
  const { body } = await list('x_parent_children($select=x_name)');
  const calls = lowered.mock.callCount();
  lowered.mock.restore();
  for (const [index, row] of body.value.entries()) {
    const expected = children.filter((child) => child.x_parentid === row.x_parentid).map((child) => child.x_name);
    assert.deepEqual(
      row.x_parent_children.map((child) => child.x_name),
      expected,
    );
    assert.equal(expected.length, index === SIZE - 1 ? 0 : 2);
  }
  assert.ok(calls < SIZE * children.length, `${calls} name comparisons`);
  const first = await list('x_parent_children($select=x_name;$top=1)');
  assert.deepEqual(
    first.body.value.map((row) => row.x_parent_children.length),
    body.value.map((row) => Math.min(1, row.x_parent_children.length)),
  );
});
