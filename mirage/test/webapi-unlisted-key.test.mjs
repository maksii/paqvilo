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

// @test-kind unproven: $orderby, a lambda, a lookup path and FetchXML on an unlisted key follow the recorded rule of $select and $filter; only an aggregate on the key was recorded in FetchXML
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
