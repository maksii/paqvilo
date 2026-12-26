// @test-kind observation: recorded live 2026-12-23, two equal runs: with an explicit Webapi/<table>/fields list that leaves the primary key out, $select, $filter and $expand($select) on the key answer 403 90040101, and every row still carries it
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec2301-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ITEM = G(1);
const GROUP = G(11);
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const parent = { entity: 'x_group', from: 'x_groupref', to: 'x_groupid', many: false };
const children = { entity: 'x_item', from: 'x_groupid', to: 'x_groupref', many: true };

const initial = (roles) => ({
  mappings: {
    x_item: {
      entitySet: 'x_items',
      idColumn: 'x_itemid',
      nameColumn: 'x_name',
      fields: { x_name: text, x_groupref: { dataverseType: 'lookup', targets: ['x_group'] } },
      relationships: { x_groupref: parent },
    },
    x_group: {
      entitySet: 'x_groups',
      idColumn: 'x_groupid',
      nameColumn: 'x_name',
      fields: { x_name: text },
      relationships: { x_group_items: children },
    },
  },
  tables: {
    x_item: [{ x_itemid: ITEM, x_name: 'N1', x_groupref: { id: GROUP, logical_name: 'x_group' } }],
    x_group: [{ x_groupid: GROUP, x_name: 'Group' }],
  },
  permissions: ['x_item', 'x_group'].map((entity) => ({
    id: entity,
    entity,
    scope: 'global',
    roles: ['Member'],
    operations: ['read', 'create'],
  })),
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(99), contactId: G(99), roles },
    live: {},
    endpoints: [],
  },
});

const start = (t, { items = 'x_name', groups = 'x_name', roles = ['Member'] } = {}) =>
  startPortalSite(t, {
    settings: {
      'Webapi/x_item/enabled': 'true',
      'Webapi/x_item/fields': items,
      'Webapi/x_group/enabled': 'true',
      'Webapi/x_group/fields': groups,
    },
    initial: initial(roles),
    name: 'unlisted-key',
  });

const refused = (answer, column, table) => {
  assert.deepEqual([answer.status, answer.json.error.code], [403, '90040101']);
  assert.equal(answer.json.error.message, `Attribute ${column} in table ${table} is not enabled for Web Api.`);
};
const fetchXml = (body) =>
  `/_api/x_items?fetchXml=${encodeURIComponent(`<fetch><entity name="x_item">${body}</entity></fetch>`)}`;
const NAME = '<attribute name="x_name"/>';

test('a request that names an unlisted key is refused, and an implicit read still carries it', async (t) => {
  const call = await start(t);
  for (const query of ['$select=x_itemid', '$select=x_name,x_itemid', `$select=x_name&$filter=x_itemid eq ${ITEM}`])
    refused(await call(`/_api/x_items?${query}`), 'x_itemid', 'x_item');
  refused(await call('/_api/x_items?$select=x_name&$expand=x_groupref($select=x_groupid)'), 'x_groupid', 'x_group');
  for (const route of ['/_api/x_items?$select=x_name', '/_api/x_items']) {
    const { status, json } = await call(route);
    assert.equal(status, 200);
    assert.deepEqual([json.value[0].x_itemid, json.value[0].x_name], [ITEM, 'N1']);
  }
  const keyed = await call(`/_api/x_items(${ITEM})?$select=x_name`);
  assert.deepEqual([keyed.status, keyed.json.x_itemid], [200, ITEM]);
});

test('a visitor without a table permission gets that refusal before the one of the key', async (t) => {
  const call = await start(t, { roles: [] });
  const { status, json } = await call('/_api/x_items?$select=x_itemid');
  assert.deepEqual([status, json.error.code], [403, '90040120']);
});

test('a listed key can be named, also beside a star, and a star beside a name does not list it', async (t) => {
  for (const items of ['x_itemid,x_name', 'x_itemid,*']) {
    const { status, json } = await (await start(t, { items }))('/_api/x_items?$select=x_itemid');
    assert.deepEqual([status, json.value[0].x_itemid], [200, ITEM], items);
  }
  for (const items of ['x_name,*', '*,x_name', 'x_name, *', '*,', '*,*'])
    refused(await (await start(t, { items }))('/_api/x_items?$select=x_itemid'), 'x_itemid', 'x_item');
});

// @test-kind observation: recorded live 2026-12-23, two equal runs: $orderby, a lambda, a lookup path and FetchXML on an unlisted key answer as $select and $filter do
test('every other way to name an unlisted key is refused as $select is', async (t) => {
  const call = await start(t);
  for (const route of [
    '/_api/x_items?$select=x_name&$orderby=x_itemid',
    fetchXml(`${NAME}<attribute name="x_itemid"/>`),
    fetchXml(`${NAME}<order attribute="x_itemid"/>`),
    fetchXml(`${NAME}<filter><condition attribute="x_itemid" operator="eq" value="${ITEM}"/></filter>`),
  ]) {
    const answer = await call(route);
    assert.equal(answer.status, 403, route);
    refused(answer, 'x_itemid', 'x_item');
  }
  const lambda = encodeURIComponent(`x_group_items/any(o:o/x_itemid eq ${ITEM})`);
  refused(await call(`/_api/x_groups?$select=x_name&$filter=${lambda}`), 'x_itemid', 'x_item');
  const path = encodeURIComponent(`x_groupref/x_groupid eq ${GROUP}`);
  refused(await call(`/_api/x_items?$select=x_name&$filter=${path}`), 'x_groupid', 'x_group');
});

const LINKED = (body) =>
  `/_api/x_groups?fetchXml=${encodeURIComponent(
    `<fetch><entity name="x_group">${NAME}<link-entity name="x_item" from="x_groupref" to="x_groupid" alias="i">${body}</link-entity></entity></fetch>`,
  )}`;
const COUNTED = encodeURIComponent(
  '<fetch aggregate="true"><entity name="x_item"><attribute name="x_itemid" alias="n" aggregate="count"/></entity></fetch>',
);

// @test-kind observation: recorded live 2026-12-23, two equal runs: each route names the unlisted key of one table, and the refusal names that key and its own table; with the key in the list the same route answers 200
test('a key is refused in a second order, a link, an aggregate and every option of an expansion', async (t) => {
  const own = [
    '/_api/x_items?$select=x_name&$orderby=x_name,x_itemid',
    `/_api/x_items?fetchXml=${COUNTED}`,
    LINKED('<attribute name="x_itemid"/>'),
    LINKED(`<filter><condition attribute="x_itemid" operator="eq" value="${ITEM}"/></filter>`),
    LINKED('<order attribute="x_itemid"/>'),
    ...['$select=x_itemid', `$select=x_name;$filter=x_itemid eq ${ITEM}`, '$select=x_name;$orderby=x_itemid'].map(
      (options) => `/_api/x_groups?$select=x_name&$expand=x_group_items(${encodeURIComponent(options)})`,
    ),
  ];
  const parents = [
    '/_api/x_items?$select=x_name&$orderby=x_groupref/x_groupid',
    ...[`$filter=x_groupid eq ${GROUP}`, '$orderby=x_groupid'].map(
      (option) => `/_api/x_items?$select=x_name&$expand=x_groupref(${encodeURIComponent(`$select=x_name;${option}`)})`,
    ),
  ];
  const unlisted = await start(t);
  for (const route of own) refused(await unlisted(route), 'x_itemid', 'x_item');
  for (const route of parents) refused(await unlisted(route), 'x_groupid', 'x_group');
  const listed = await start(t, { items: 'x_itemid,x_name', groups: 'x_groupid,x_name' });
  // A list takes no order for a single-valued expansion: 400 0x80060888 (recorded in the joins session, two callers).
  const ordered = parents.pop();
  for (const route of [...own, ...parents]) assert.equal((await listed(route)).status, 200, route);
  assert.equal((await listed(ordered)).status, 400, ordered);
});

test('a request that does not name the key needs no listing of it, a link by the key included', async (t) => {
  const call = await start(t);
  const lookup =
    '<link-entity name="x_group" from="x_groupid" to="x_groupref" alias="g"><attribute name="x_name"/></link-entity>';
  for (const route of [
    LINKED(NAME),
    fetchXml(NAME + lookup),
    `/_api/x_groups?$select=x_name&$filter=${encodeURIComponent("x_group_items/any(o:o/x_name eq 'N1')")}`,
    `/_api/x_items?$select=x_name&$filter=${encodeURIComponent("x_groupref/x_name eq 'Group'")}`,
    '/_api/x_groups?$select=x_name&$expand=x_group_items($select=x_name)',
  ]) {
    const { status, json } = await call(route);
    assert.deepEqual([status, json.value.length], [200, 1], route);
  }
  const keyed = await call(`/_api/x_items(${ITEM})`);
  assert.deepEqual([keyed.status, keyed.json.x_itemid], [200, ITEM]);
});

test('a property read asks for all columns whatever the list names, and $value asks for its column', async (t) => {
  const group = `/_api/x_groups(${GROUP})`;
  const answers = async (list) => {
    const call = await start(t, { groups: list });
    for (const property of ['x_groupid', 'x_name', 'x_group_items'])
      refused(await call(`${group}/${property}`), 'All Columns', 'x_group');
    return call;
  };
  refused(await (await answers('x_name'))(`${group}/x_groupid/$value`), 'x_groupid', 'x_group');
  const value = await fetch(`${(await answers('x_groupid,x_name')).url}${group}/x_groupid/$value`);
  assert.deepEqual([value.status, await value.text()], [200, GROUP]);
});

test('a POST that sends an unlisted key is refused and creates nothing', async (t) => {
  const call = await start(t);
  const body = { x_groupid: G(12), x_name: 'New' };
  refused(await call('/_api/x_groups', { method: 'POST', body }), 'x_groupid', 'x_group');
  assert.equal(call.rows('x_group').length, 1);
});

const WIRE = '_x_groupref_value';
const ODATA = [`$select=${WIRE}`, `$select=x_name&$filter=${WIRE} eq ${GROUP}`, `$select=x_name&$orderby=${WIRE}`];
const FETCHED = [
  '<attribute name="x_groupref"/>',
  `${NAME}<filter><condition attribute="x_groupref" operator="eq" value="${GROUP}"/></filter>`,
];
async function spelled(t, items, { odata, fetched, other = [] }) {
  const call = await start(t, { items });
  const check = async (route, column, listed) => {
    const answer = await call(route);
    if (listed) assert.equal(answer.status, 200, `${items} ${route}`);
    else refused(answer, column, 'x_item');
  };
  for (const query of ODATA) await check(`/_api/x_items?${query}`, WIRE, odata);
  for (const route of [...FETCHED.map(fetchXml), ...other]) await check(route, 'x_groupref', fetched);
}

test('the two names of a lookup are listed apart: x_groupref for FetchXML, _x_groupref_value for OData', async (t) => {
  await spelled(t, 'x_name,x_groupref', { odata: false, fetched: true });
  await spelled(t, `x_name,${WIRE}`, { odata: true, fetched: false });
  await spelled(t, 'x_name', { odata: false, fetched: false });
  await spelled(t, `x_name,x_groupref,${WIRE}`, { odata: true, fetched: true });
});

// @test-kind observation: recorded live 2026-12-23, two equal runs: an order, a grouping, countcolumn, valueof and a condition in a link are refused while only _<lookup>_value is listed
test('every other FetchXML use of a lookup needs its logical name in the list', async (t) => {
  const grouped = encodeURIComponent(
    '<fetch aggregate="true"><entity name="x_item"><attribute name="x_groupref" alias="g" groupby="true"/><attribute name="x_name" alias="n" aggregate="count"/></entity></fetch>',
  );
  const counted = encodeURIComponent(
    '<fetch aggregate="true"><entity name="x_item"><attribute name="x_groupref" alias="n" aggregate="countcolumn"/></entity></fetch>',
  );
  const other = [
    fetchXml(`${NAME}<order attribute="x_groupref"/>`),
    fetchXml(`${NAME}<filter><condition attribute="x_groupref" operator="eq" valueof="x_groupref"/></filter>`),
    LINKED('<filter><condition attribute="x_groupref" operator="not-null"/></filter>'),
    `/_api/x_items?fetchXml=${grouped}`,
    `/_api/x_items?fetchXml=${counted}`,
  ];
  await spelled(t, 'x_name,x_groupref', { odata: false, fetched: true, other });
  await spelled(t, `x_name,${WIRE}`, { odata: true, fetched: false, other });
});

// @test-kind observation: recorded live 2026-12-23, two equal runs: the refusal names an unlisted key that is counted before an unlisted lookup is grouped, and expanded child rows carry their lookup whatever order they have
test('a count before a grouping names the key, and expanded rows carry their lookup', async (t) => {
  const both = encodeURIComponent(
    '<fetch aggregate="true"><entity name="x_item"><attribute name="x_itemid" alias="n" aggregate="count"/><attribute name="x_groupref" alias="g" groupby="true"/></entity></fetch>',
  );
  refused(await (await start(t, { items: `x_name,${WIRE}` }))(`/_api/x_items?fetchXml=${both}`), 'x_itemid', 'x_item');
  for (const items of [`x_name,x_groupref,${WIRE}`, 'x_name,x_groupref']) {
    const call = await start(t, { items });
    for (const options of ['$select=x_name', '$select=x_name;$orderby=x_name']) {
      const { json } = await call(
        `/_api/x_groups?$select=x_name&$expand=x_group_items(${encodeURIComponent(options)})`,
      );
      assert.equal(json.value[0].x_group_items[0][WIRE], GROUP, `${items} ${options}`);
    }
  }
});

// @test-kind observation: recorded live 2026-12-23, two equal runs: $select=<a>&$orderby=_<lookup>_value answers <a> only, also when the first row has the lookup; a scalar order column is part of the row (dec17-portal recording, runs a and b)
test('a row carries a scalar column the request only orders by, and never a lookup', async (t) => {
  const call = await start(t, { items: `x_name,x_groupref,${WIRE}` });
  const columns = async (route) => {
    const { status, json } = await call(route);
    assert.equal(status, 200, route);
    return ['x_name', WIRE].filter((name) => Object.keys(json.value[0]).some((key) => key.split('@')[0] === name));
  };
  for (const direction of ['', '%20desc'])
    assert.deepEqual(await columns(`/_api/x_items?$select=x_name&$orderby=${WIRE}${direction}`), ['x_name']);
  assert.deepEqual(await columns(`/_api/x_items?$select=x_name,${WIRE}&$orderby=${WIRE}`), ['x_name', WIRE]);
  assert.deepEqual(await columns(`/_api/x_items?$select=${WIRE}&$orderby=x_name`), ['x_name', WIRE]);
  assert.deepEqual(await columns(fetchXml(`${NAME}<order attribute="x_groupref"/>`)), ['x_name']);
  assert.deepEqual(await columns(fetchXml('<attribute name="x_groupref"/><order attribute="x_name"/>')), [
    'x_name',
    WIRE,
  ]);
});
