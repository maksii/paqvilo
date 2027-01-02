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
  parents[0].x_bossid = id(1001);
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
          fields: { x_name: { type: 'string' }, x_bossid: { type: 'lookup', target: 'x_parent' } },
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
          relationships: { parent: { entity: 'x_parent', from: 'x_parentid', to: 'x_parentid', many: false } },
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
  return { connectors, list, store };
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
  assert.deepEqual((await list({ fetchXml: xml, $filter: "x_name eq 'p1'" })).body.value, []);
  await assert.rejects(async () => list({ fetchXml: xml, $filter: 'x_name eq' }), { status: 400 });
});

// @test-kind observation: Power Automate List rows, two runs on 2027-01-02, list-options Control, SelectSame, FilterNone, SelectFilter and TopReverse
test('List rows adds columns to FetchXML, intersects filters and orders before taking the top rows', async () => {
  const { list } = setup();
  const fetchXml =
    '<fetch><entity name="x_parent"><attribute name="x_name"/><order attribute="x_name"/>' +
    '<filter><condition attribute="x_name" operator="lt" value="p00003"/></filter></entity></fetch>';
  const rows = async (options) => (await list({ fetchXml, ...options })).body.value;
  const names = async (options) => (await rows(options)).map((row) => row.x_name);
  assert.deepEqual(await names({}), ['p00000', 'p00001', 'p00002']);
  assert.deepEqual(await names({ $filter: "x_name eq 'p00003'" }), []);
  assert.deepEqual(await names({ $filter: "x_name eq 'p00001'", $select: 'x_name' }), ['p00001']);
  assert.deepEqual(await names({ $orderby: 'x_name desc', $top: 1 }), ['p00002']);
});

// @test-kind observation: Power Automate List rows, two runs on 2027-01-02, list-options-extra OrderMissing, FilterMissing, SelectMissing, WithTopInXml, WithCount, EmptySelect and ExpandMany
test('List rows can order, select and filter by columns outside FetchXML and rejects an empty selection or a collection expansion', async () => {
  const { list } = setup();
  const fetchXml = '<fetch><entity name="x_parent"><attribute name="x_parentid"/></entity></fetch>';
  const rows = async (options) => (await list({ fetchXml, ...options })).body.value;
  assert.deepEqual(
    (await rows({ $orderby: 'x_name desc', $top: 1 })).map((row) => row.x_name),
    ['p05000'],
  );
  const $filter = "x_name eq 'p00001'";
  assert.deepEqual(
    (await rows({ $filter })).map((row) => [row.x_parentid, row.x_name]),
    [[id(1001), undefined]],
  );
  assert.deepEqual(
    (await rows({ $filter, $select: 'x_name' })).map((row) => row.x_name),
    ['p00001'],
  );
  for (const attr of ['top', 'count']) {
    const result = await list({ fetchXml: fetchXml.replace('<fetch>', `<fetch ${attr}="2">`), $top: 1 });
    assert.deepEqual([result.body.value.length, result.nextLink], [1, undefined]);
  }
  for (const options of [{ $select: '' }, { $expand: 'x_parent_children($select=x_name)' }])
    await assert.rejects(rows(options), { status: 400, details: { innerCode: '0x80060888' } });
});

test('a mixed query keeps the read predicate and projects a selected lookup as a Web API property', async () => {
  const { list } = setup();
  const children = await list({
    entityName: 'x_children',
    fetchXml: '<fetch><entity name="x_child"><attribute name="x_name"/></entity></fetch>',
    $select: '_x_parentid_value',
    $expand: 'parent($select=x_name)',
    $top: 2,
  });
  assert.deepEqual(
    children.body.value.map((row) => [row.x_name, row._x_parentid_value, row['_LinkEntityAliasPrefixparent.x_name']]),
    [['c-shown', id(1000), 'p00000']],
  );
});

test('List rows adds a root selection even when a linked table selects every column', async () => {
  const { list } = setup();
  const fetchXml =
    '<fetch><entity name="x_child"><attribute name="x_childid"/>' +
    '<link-entity name="x_parent" from="x_parentid" to="x_parentid" alias="p"><all-attributes/></link-entity>' +
    '</entity></fetch>';
  const { body } = await list({ entityName: 'x_children', fetchXml, $select: 'x_name' });
  assert.deepEqual(
    body.value.map((row) => [row.x_name, row['p.x_name']]),
    [['c-shown', 'p00000']],
  );
});

test('List rows inserts the requested options in the entity even beside comments and whitespace', async () => {
  const { list } = setup();
  const fetchXml =
    '<fetch><!-- <entity name="x_child"/> --><entity name="x_child"><attribute name="x_childid"/></entity ></fetch>';
  const { body } = await list({
    entityName: 'x_children',
    fetchXml,
    $select: 'x_name',
    $expand: 'parent($select=x_name)',
  });
  assert.deepEqual(
    body.value.map((row) => [row.x_name, row['_LinkEntityAliasPrefixparent.x_name']]),
    [['c-shown', 'p00000']],
  );
});

test('List rows maps a lookup property in the expansion of a self-closing FetchXML entity', async () => {
  const { list } = setup();
  const { body } = await list({
    entityName: 'x_children',
    fetchXml: '<fetch><entity name="x_child"/></fetch>',
    $select: 'x_name',
    $expand: 'parent($select=_x_bossid_value)',
  });
  assert.deepEqual(
    body.value.map((row) => [row.x_name, row['_LinkEntityAliasPrefixparent.x_bossid']]),
    [['c-shown', id(1001)]],
  );
});

test('List rows preserves quoted conjunctions in a FetchXML expansion filter', async () => {
  const { list } = setup();
  const fetchXml = '<fetch><entity name="x_child"><attribute name="x_name"/></entity></fetch>';
  const parent = async (filter) => {
    const $expand = `parent($select=x_name;$filter=${filter})`;
    const { body } = await list({ entityName: 'x_children', fetchXml, $expand });
    return body.value.map((row) => row['_LinkEntityAliasPrefixparent.x_name']);
  };
  assert.deepEqual(await parent("x_name ne 'alpha and beta'"), ['p00000']);
  assert.deepEqual(await parent("x_name eq 'it''s this and that' or x_name eq 'p00000'"), ['p00000']);
  assert.deepEqual(await parent("x_name ne 'alpha or beta' and x_name ne 'p00000'"), [undefined]);
});

test('List rows stops following FetchXML pages as soon as the combined query reaches $top', async () => {
  const { list } = setup();
  const fetchXml =
    '<fetch count="2"><entity name="x_parent"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>';
  const result = await list({ fetchXml, $top: 3 }, { pagination: { minimumItemCount: 6 } });
  assert.deepEqual(
    result.body.value.map((row) => row.x_name),
    ['p00000', 'p00001', 'p00002'],
  );
  assert.equal(result.nextLink, undefined);
});

test('List rows applies $top across the 500-row FetchXML pages of an elastic table', async () => {
  const rows = Array.from({ length: 510 }, (_, i) => ({
    x_secretid: id(i + 1),
    x_name: String(i),
    partitionid: 'one',
  }));
  const { list, store } = setup([{ entity: 'x_secret', operations: ['read'] }], rows);
  const mapping = store.state.mappings.x_secret;
  mapping.tableType = 'Elastic';
  mapping.fields.partitionid = { type: 'string' };
  const query = {
    entityName: 'x_secrets',
    fetchXml:
      '<fetch><entity name="x_secret"><attribute name="x_name"/><order attribute="x_secretid"/></entity></fetch>',
    $top: 505,
  };
  const first = await list(query);
  assert.equal(first.body.value.length, 500);
  const $skiptoken = new URL(first.nextLink, 'http://localhost/').searchParams.get('$skiptoken');
  const second = await list({ ...query, $skiptoken });
  assert.deepEqual(
    second.body.value.map((row) => row.x_name),
    ['500', '501', '502', '503', '504'],
  );
  assert.equal(second.nextLink, undefined);
  const all = await list(query, { pagination: { minimumItemCount: 600 } });
  assert.deepEqual(
    all.body.value.map((row) => row.x_name),
    rows.slice(0, 505).map((row) => row.x_name),
  );
  assert.equal(all.nextLink, undefined);
});

test('List rows pages the actual FetchXML root after a commented fetch tag', async () => {
  const { list } = setup();
  const fetchXml =
    '<!-- <fetch> --><fetch count="2"><entity name="x_parent"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>';
  const result = await list({ fetchXml, $top: 5 }, { pagination: { minimumItemCount: 6 } });
  assert.deepEqual(
    result.body.value.map((row) => row.x_name),
    ['p00000', 'p00001', 'p00002', 'p00003', 'p00004'],
  );
  assert.equal(result.nextLink, undefined);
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
  assert.equal(expanded[0]['@odata.id'], `/api/data/v9.1/x_children(${id(201)})`);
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
