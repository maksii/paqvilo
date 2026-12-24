// @test-kind observation: recorded live 2026-12-23, runs a and b: two Parent permissions with the same join, in Liquid and in the portal Web API as fetchXml, as an OData list and by id
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { buildPermissionModel } from '../lib/permissions.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (tail) => `00000000-0000-4000-8000-0000000000${tail}`;
const contact = { id: id('0c'), logical_name: 'contact' };
const visitor = { contactId: contact.id, id: contact.id, roles: ['Member'] };
const parent = (tail) => ({ id: id(tail), logical_name: 'x_parent' });
const table = (entitySet, idColumn) => ({ entitySet, idColumn, nameColumn: 'x_name' });
const liquid = { portalRequest: true, liquidTag: true };

/** Each child permission is [parent permission, lookup column]; the child permissions hold no web role of their own. */
function open(t, columns, children) {
  const state = {
    mappings: {
      x_child: table('x_children', 'x_childid'),
      x_parent: table('x_parents', 'x_parentid'),
      contact: table('contacts', 'contactid'),
    },
    tables: {
      contact: [{ contactid: contact.id }],
      x_parent: [
        { x_parentid: id('a1'), ...Object.fromEntries(columns.map((column) => [column, contact])) },
        { x_parentid: id('a2') },
      ],
      x_child: [
        { x_childid: id('b1'), x_name: 'Both', x_parent: parent('a1'), x_p1: parent('a1') },
        { x_childid: id('b2'), x_name: 'First', x_p1: parent('a1') },
        { x_childid: id('b3'), x_name: 'Second', x_p2: parent('a1') },
        { x_childid: id('b4'), x_name: 'Theirs', x_parent: parent('a2') },
      ],
    },
    permissions: [
      ...columns.map((field) => ({
        id: `parent-${field}`,
        entity: 'x_parent',
        scope: 'contact',
        field,
        roles: ['Member'],
        operations: ['read'],
      })),
      ...children.map(([column, from], index) => ({
        id: `child-${index}`,
        name: `Child ${index}`,
        entity: 'x_child',
        scope: 'parent',
        parentPermissionId: `parent-${column}`,
        operations: ['read'],
        relationship: { entity: 'x_parent', from, to: 'x_parentid', many: false },
      })),
    ],
    plugins: [],
    settings: { permissionMode: 'enforce' },
  };
  const { permissions } = buildPermissionModel({ records: [] }, state);
  const store = new DataStore({ state: { ...state, permissions } });
  t.after(() => store.close());
  return store;
}

const recorded = [
  ['x_c1', 'x_parent'],
  ['x_c1', 'x_p1'],
  ['x_c2', 'x_parent'],
  ['x_c2', 'x_p2'],
];

const portalFiles = {
  'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
  'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'Enabled.sitesetting.yml': 'adx_name: Webapi/x_child/enabled\nadx_value: true',
  'Fields.sitesetting.yml': 'adx_name: Webapi/x_child/fields\nadx_value: x_childid,x_name,x_parent',
};
const twoPermissions = [
  ['x_c1', 'x_parent'],
  ['x_c2', 'x_parent'],
];
const authoredList =
  '<fetch><entity name="x_child"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>';

/** A running site over the state; `read` asks its portal Web API as the visitor, `page` returns the text of a page. */
async function openSite(t, state, pipeline, files = {}, options = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-repeated-joins-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  for (const [file, text] of Object.entries({ ...portalFiles, ...files }))
    await fs.writeFile(path.join(directory, file), text);
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    ...options,
    ...(pipeline
      ? { observed: { tablePermissionQueryPipeline: pipeline, evidence: 'Invented site of the permission joins' } }
      : {}),
    initial: { ...structuredClone(state), version: 1 },
  });
  ownedFixture(t).add(() => app.close());
  const { cookieHeader: cookie } = app.signIn(contact.id, { roles: ['Member'] });
  const api = async (route) => {
    const response = await fetch(`${app.url}/_api/${route}`, { headers: { cookie } });
    return { status: response.status, body: await response.json() };
  };
  const read = (route) => api(`x_children${route}`);
  const page = async (route) => {
    const response = await fetch(app.url + route, { headers: { cookie } });
    assert.equal(response.status, 200);
    // Without the line end that the site adds to a page of a bare web template.
    return (await response.text()).replace(/\r\n$/, '');
  };
  /** The answer to the data request of the entity list on a page. */
  const list = async (route) => {
    const layouts = /data-view-layouts="([^"]+)"/.exec(await page(route))?.[1];
    assert.ok(layouts, 'the page renders the list');
    const [view] = JSON.parse(Buffer.from(layouts, 'base64').toString('utf8'));
    const response = await fetch(`${app.url}/_services/entity-grid-data.json/site`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', __RequestVerificationToken: app.portalToken },
      body: JSON.stringify({ base64SecureConfiguration: view.Base64SecureConfiguration, page: 1, pageSize: 10 }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { app, api, read, page, list };
}

for (const pipeline of [null, 'native-classic'])
  test(`the portal Web API answers a read under two permissions with the same join (${pipeline ?? 'default'})`, async (t) => {
    const { state } = open(t, ['x_c1', 'x_c2'], twoPermissions);
    const { read } = await openSite(t, state, pipeline);

    const byQuery = await read(`?fetchXml=${encodeURIComponent(authoredList)}`);
    assert.equal(byQuery.status, 200);
    assert.deepEqual(
      byQuery.body.value.map((row) => row.x_name),
      ['Both'],
    );
    const annotation = '.OData.Community.Display.V1.CurrentEntityField';
    assert.deepEqual(
      Object.entries(byQuery.body).filter(([name]) => name.endsWith(annotation)),
      [0, 1].map((index) => [`@generated_alias_x_parent_${index}${annotation}`, 'x_parent']),
    );

    const list = await read('?$select=x_name&$orderby=x_name&$count=true');
    assert.equal(list.status, 200);
    assert.equal(list.body['@odata.count'], 1);
    const own = await read(`(${id('b1')})?$select=x_name`);
    assert.deepEqual([own.status, own.body.x_name], [200, 'Both']);
    const other = await read(`(${id('b4')})?$select=x_name`);
    assert.equal(other.status, 403);
    assert.equal(other.body.error.code, '90040120');
    assert.equal(other.body.error.message, "You don't have permission to read the x_child table.");
  });

test('fetchXml sends a join and an OData list a filter for each of two permissions with the same join', (t) => {
  const store = open(t, ['x_c1', 'x_c2'], twoPermissions);
  const columns = twoPermissions.map(([column]) => column);
  const joined =
    '<filter type="and"><filter type="or" hint="union">' +
    columns
      .map(
        (column, index) =>
          `<condition entityname="generated_alias_x_parent_${index}" attribute="${column}" operator="eq" value="${contact.id}" />`,
      )
      .join('') +
    '</filter></filter>' +
    columns
      .map(
        (_, index) =>
          `<link-entity name="x_parent" from="x_parentid" to="x_parent" alias="generated_alias_x_parent_${index}" link-type="outer" />`,
      )
      .join('') +
    '</entity></fetch>';
  const selected = '<entity name="x_child"><attribute name="x_name" /><order attribute="x_name" />';
  const webapi = { portalRequest: true, profile: 'webapi', authoredPortalFetchXml: true };
  for (const [options, head] of [
    [liquid, '<fetch mapping="logical" count="5000" page="1" distinct="true">'],
    [webapi, '<fetch mapping="logical" distinct="true">'],
  ])
    assert.equal(store.fetchXml(authoredList, visitor, options).xml.replace(/>\s+</g, '><'), head + selected + joined);

  const alternatives = columns.map(
    (column) =>
      '<filter type="and"><condition attribute="x_parent" operator="not-null" /><filter type="and">' +
      '<link-entity name="x_parent" to="x_parent" from="x_parentid" link-type="any"><filter type="and">' +
      `<condition attribute="${column}" operator="eq" value="{${contact.id.toUpperCase()}}" />` +
      '</filter></link-entity></filter></filter>',
  );
  const query = store.portalODataQuery(
    store.resolveMapping('x_child'),
    { $select: 'x_name', $orderby: 'x_name', $count: 'true' },
    visitor,
    { portalRequest: true },
    { anyGrantOrder: true },
  );
  assert.equal(
    query.xml,
    '<fetch distinct="false" useraworderby="true" no-lock="false" mapping="logical" page="1" count="5000" ' +
      'returntotalrecordcount="true"><entity name="x_child"><attribute name="x_name" />' +
      `<filter type="or">${alternatives.join('')}</filter><order attribute="x_name" descending="false" /></entity></fetch>`,
  );
});

// @test-kind observation: recorded live 2026-12-23 and 2026-12-24, two runs: four Parent permissions without a web role of their own, two of them with the same join
test('each Parent permission adds a join, also when two of them add the same one', (t) => {
  const store = open(t, ['x_c1', 'x_c2'], recorded);
  const condition = (index, column) =>
    `<condition entityname="generated_alias_x_parent_${index}" attribute="${column}" operator="eq" value="${contact.id}" />`;
  const link = (index, lookup) =>
    `<link-entity name="x_parent" from="x_parentid" to="${lookup}" alias="generated_alias_x_parent_${index}" link-type="outer" />`;
  const list = store.fetchXml(
    '<fetch><entity name="x_child"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>',
    visitor,
    liquid,
  );
  assert.equal(
    list.xml.replace(/>\s+</g, '><'),
    '<fetch mapping="logical" count="5000" page="1" distinct="true"><entity name="x_child">' +
      '<attribute name="x_name" /><order attribute="x_name" /><filter type="and"><filter type="or" hint="union">' +
      recorded.map(([column], index) => condition(index, column)).join('') +
      '</filter></filter>' +
      recorded.map(([, lookup], index) => link(index, lookup)).join('') +
      '</entity></fetch>',
  );
  assert.deepEqual(
    list.entities.map((row) => row.x_name),
    ['Both', 'First', 'Second'],
  );
  const count = store.fetchXml(
    '<fetch aggregate="true"><entity name="x_child"><attribute name="x_childid" alias="total" aggregate="count"/></entity></fetch>',
    visitor,
    liquid,
  );
  assert.equal(count.entities[0].total, 3);
});

// @test-kind observation: recorded live 2026-12-23: direct Dataverse reads by an administrator, the mixed queries and those of 20 joins twice, the others once
test('Dataverse counts repeated joins each time and filter links together with joins', (t) => {
  const store = open(t, ['x_c1'], []);
  const joins = (count, type = '') =>
    `<link-entity name="x_parent" from="x_parentid" to="x_parent"${type}/>`.repeat(count);
  const nested = (count) =>
    '<link-entity name="x_parent" from="x_parentid" to="x_parentid">'.repeat(count) + '</link-entity>'.repeat(count);
  const filters = (count) => `<filter>${joins(count, ' link-type="any"')}</filter>`;
  const read = (body) =>
    store.fetchXml(
      `<fetch><entity name="x_child"><attribute name="x_childid"/>${body}</entity></fetch>`,
      { admin: true, dataverse: true },
      { dataverseWebApi: true },
    );
  for (const body of [joins(15), filters(27), filters(12) + joins(15)]) assert.doesNotThrow(() => read(body));
  for (const [body, message] of [
    [joins(16), 'Number of link entity: 16 exceed limit 15. isReport=False.'],
    [nested(8) + joins(8), 'Number of link entity: 16 exceed limit 15. isReport=False.'],
    [joins(20), 'Number of link entity: 16 exceed limit 15. isReport=False.'],
    [nested(5).repeat(4), 'Number of link entity: 16 exceed limit 15. isReport=False.'],
    [filters(28), 'Number of link entity: 0, Number of link filter: 28 exceed limit 27. isReport=False.'],
    [filters(60), 'Number of link entity: 0, Number of link filter: 28 exceed limit 27. isReport=False.'],
    [filters(20) + joins(20), 'Number of link entity: 16 exceed limit 15. isReport=False.'],
    [joins(20) + filters(20), 'Number of link entity: 16 exceed limit 15. isReport=False.'],
    [filters(20) + joins(15), 'Number of link entity: 15, Number of link filter: 13 exceed limit 27. isReport=False.'],
    [joins(15) + filters(20), 'Number of link entity: 15, Number of link filter: 13 exceed limit 27. isReport=False.'],
    [filters(13) + joins(15), 'Number of link entity: 15, Number of link filter: 13 exceed limit 27. isReport=False.'],
  ])
    assert.throws(
      () => read(body),
      (error) => error.status === 400 && error.details.innerCode === '0x8004430d' && error.message === message,
      message,
    );
});

const joinedList = authoredList.replace(
  '</entity>',
  '<link-entity name="x_kind" from="x_kindid" to="x_kind" alias="kind" link-type="outer"><attribute name="x_name"/></link-entity></entity>',
);
const authoredCount =
  '<fetch aggregate="true"><entity name="x_child"><attribute name="x_childid" alias="total" aggregate="count"/></entity></fetch>';
const printed = (query, value) =>
  `{% fetchxml q %}${query}{% endfetchxml %}first[${value}]loop[{% for row in q.results.entities %}row;{% endfor %}]xml[{{ q.xml }}]`;
const limitPages = {
  rows: printed(authoredList, '{{ q.results.entities.size }}'),
  joined: printed(joinedList, '{{ q.results.entities.size }}'),
  count: printed(authoredCount, '{{ q.results.entities[0].total }}'),
  list: "{% include 'entity_list' key: 'Children' %}",
  one: `{% assign row = entities['x_child']['${id('b1')}'] %}one[{{ row.x_name }}]{% if row %}found{% else %}absent{% endif %}`,
};
const limitFiles = {
  'Fields.sitesetting.yml': 'adx_name: Webapi/x_child/fields\nadx_value: x_childid,x_name,x_parent,x_kind',
  'KindEnabled.sitesetting.yml': 'adx_name: Webapi/x_kind/enabled\nadx_value: true',
  'KindFields.sitesetting.yml': 'adx_name: Webapi/x_kind/fields\nadx_value: x_kindid,x_name',
  'Children.list.yml': `adx_entitylistid: ${id('e1')}\nadx_name: Children\nadx_entityname: x_child`,
  ...Object.fromEntries(
    Object.entries(limitPages).flatMap(([name, source]) => [
      [
        `${name}.webpage.yml`,
        `adx_webpageid: ${name}\nadx_name: ${name}\nadx_partialurl: ${name}\nadx_parentpageid: home\nadx_pagetemplateid: ${name}`,
      ],
      [
        `${name}.pagetemplate.yml`,
        `adx_pagetemplateid: ${name}\nadx_webtemplateid: ${name}\nadx_usewebsiteheaderandfooter: false`,
      ],
      [`${name}.webtemplate.yml`, `adx_webtemplateid: ${name}\nadx_name: ${name}`],
      [`${name}.webtemplate.source.html`, source],
    ]),
  ),
};

/**
 * A site with `count` Parent permissions through one lookup, whose parent permissions grant `parentOperations`, and a table
 * with a Global permission to join. `edit` changes the state before the site starts.
 */
function openLimitSite(t, count, pipeline, options, parentOperations = ['read'], edit = undefined) {
  const columns = Array.from({ length: count }, (_, index) => `x_c${index + 1}`);
  const { state } = open(
    t,
    columns,
    columns.map((column) => [column, 'x_parent']),
  );
  for (const permission of state.permissions)
    if (permission.entity === 'x_parent') permission.operations = parentOperations;
  const kind = { entity: 'x_kind', from: 'x_kind', to: 'x_kindid', many: false };
  state.mappings.x_kind = table('x_kinds', 'x_kindid');
  state.mappings.x_child = {
    ...state.mappings.x_child,
    fields: { x_kind: { dataverseType: 'lookup', targets: ['x_kind'] } },
    relationships: { x_kind: kind },
  };
  state.tables.x_kind = [{ x_kindid: id('d1'), x_name: 'Kind' }];
  state.tables.x_child[0].x_kind = { id: id('d1'), logical_name: 'x_kind' };
  state.permissions.push({
    id: 'kinds',
    entity: 'x_kind',
    scope: 'global',
    roles: ['Member'],
    operations: ['read'],
  });
  edit?.(state);
  return openSite(t, state, pipeline, limitFiles, options);
}
const invocationError = 'Liquid error: Exception has been thrown by the target of an invocation.';
const budgetError = {
  status: 400,
  body: { error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x8004430d' } },
};
const checkError = {
  status: 500,
  body: { error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' } },
};
const byFetch = (query) => `?fetchXml=${encodeURIComponent(query)}`;
const generated = (html) => (html.match(/<link-entity name="x_parent"/g) ?? []).length;
async function budgetFindings(app) {
  const listed = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
  return (listed.diagnostics ?? listed).filter(({ code }) => code === 'PERMISSION_LINK_BUDGET_EXCEEDED');
}

/** The OData lists that send filters in place of joins. */
async function assertPlainLists(read) {
  const list = await read('?$select=x_name&$count=true');
  assert.deepEqual([list.status, list.body['@odata.count'], list.body.value.length], [200, 1, 1]);
  const filtered = await read("?$select=x_name&$filter=x_name eq 'Both'");
  assert.deepEqual([filtered.status, filtered.body.value.length], [200, 1]);
}
/** The same, and a list with a lookup in $expand: the one join of the query. */
async function assertLists(read) {
  await assertPlainLists(read);
  const expanded = await read('?$select=x_name&$expand=x_kind($select=x_name)');
  assert.deepEqual([expanded.status, expanded.body.value[0].x_kind.x_name], [200, 'Kind']);
}
/** An authored join counts with the joins of the permissions. */
async function assertOverBudget({ read, page }, query, name) {
  assert.deepEqual(await read(byFetch(query)), budgetError);
  const html = await page(`/${name}/`);
  assert.ok(html.startsWith(`first[${invocationError}]loop[${invocationError}]xml[<fetch `), html);
  return generated(html);
}

for (const pipeline of [null, 'native-classic']) {
  const label = pipeline ?? 'default';
  // @test-kind observation: recorded live 2026-12-23, two runs: fifteen Parent permissions through one lookup, and one authored join
  test(`fifteen Parent permissions work in every read, and an authored join is the sixteenth (${label})`, async (t) => {
    const site = await openLimitSite(t, 15, pipeline);
    const { app, read, page } = site;
    await assertLists(read);
    const own = await read(`(${id('b1')})?$select=x_name`);
    assert.deepEqual([own.status, own.body.x_name], [200, 'Both']);
    assert.equal((await read(`(${id('b4')})?$select=x_name`)).status, 403);
    assert.equal((await read(byFetch(authoredList))).body.value.length, 1);
    assert.equal((await read(byFetch(authoredCount))).body.value[0].total, 1);
    const rows = await page('/rows/');
    assert.ok(rows.startsWith('first[1]loop[row;]xml[<fetch '), rows);
    assert.equal(generated(rows), 15);
    assert.ok((await page('/count/')).startsWith('first[1]loop[row;]'));
    assert.equal(await page('/one/'), 'one[Both]found');
    assert.deepEqual(await budgetFindings(app), []);
    assert.equal(await assertOverBudget(site, joinedList, 'joined'), 15);
  });

  // @test-kind observation: recorded live 2026-12-23, two runs: sixteen Parent permissions through one lookup
  test(`with sixteen Parent permissions only the OData list still answers (${label})`, async (t) => {
    const site = await openLimitSite(t, 16, pipeline);
    const { app, read, page } = site;
    await assertLists(read);
    assert.deepEqual(await budgetFindings(app), []);
    for (const row of ['b1', 'b4']) assert.deepEqual(await read(`(${id(row)})?$select=x_name`), checkError);
    // The reads by ID of all rows are one entry: its path has no key.
    const byId = await budgetFindings(app);
    assert.deepEqual(
      byId.map(({ path, count }) => [path.endsWith('(<id>)'), count]),
      [[true, 2]],
    );
    assert.equal(await page('/one/'), 'one[]absent');
    const findings = await budgetFindings(app);
    assert.equal(findings.length, 2);
    for (const { table: name, authoredLinks, generatedLinks, setting, limit, repeatedJoins } of findings) {
      assert.deepEqual([name, authoredLinks, generatedLinks], ['x_child', 0, 16]);
      assert.deepEqual([setting, limit], ['QueryLinkEntityLimit', 15]);
      assert.equal(repeatedJoins[0].permissions.length, 16);
    }
    assert.equal(await assertOverBudget(site, authoredList, 'rows'), 16);
    assert.equal(await assertOverBudget(site, authoredCount, 'count'), 16);
  });
}

for (const [name, count, operations] of [
  // Seventeen permissions, and Parent permissions that grant only Write: recorded in two runs each.
  ['seventeen Parent permissions', 17, ['read']],
  ['sixteen Parent permissions whose parents grant only Write', 16, ['update']],
])
  // @test-kind observation: recorded live 2026-12-23: seventeen permissions, and parents that grant only Write, two runs each
  test(`${name} answer every read as sixteen do`, async (t) => {
    const site = await openLimitSite(t, count, null, {}, operations);
    await assertLists(site.read);
    for (const row of ['b1', 'b4']) assert.deepEqual(await site.read(`(${id(row)})?$select=x_name`), checkError);
    assert.equal(await site.page('/one/'), 'one[]absent');
    assert.equal(await assertOverBudget(site, authoredList, 'rows'), count);
    assert.equal(await assertOverBudget(site, authoredCount, 'count'), count);
    assert.ok((await budgetFindings(site.app)).every(({ generatedLinks }) => generatedLinks === count));
  });

// @test-kind observation: recorded live 2026-12-23, two runs: fifteen Parent permissions whose parents grant only Write
test('fifteen Parent permissions whose parents grant only Write work in every read', async (t) => {
  const { read, page } = await openLimitSite(t, 15, null, {}, ['update']);
  await assertLists(read);
  assert.equal((await read(`(${id('b1')})?$select=x_name`)).status, 200);
  assert.equal((await read(byFetch(authoredList))).body.value.length, 1);
  assert.ok((await page('/rows/')).startsWith('first[1]loop[row;]'));
  assert.equal(await page('/one/'), 'one[Both]found');
});

// @test-kind observation: recorded live 2026-12-23: the entity list of a page under sixteen Parent permissions in two runs, under two seen once
test('an entity list over the join limit renders and its data request answers the text of Dataverse', async (t) => {
  const allowed = await openLimitSite(t, 2);
  const listed = await allowed.list('/list/');
  assert.deepEqual([listed.status, listed.body.Records.length, listed.body.ItemCount], [200, 1, 1]);
  const { app, list } = await openLimitSite(t, 16);
  assert.deepEqual(await list('/list/'), {
    status: 500,
    body: { InternalServerError: 500, Message: 'Number of link entity: 16 exceed limit 15. isReport=False.' },
  });
  const findings = await budgetFindings(app);
  assert.deepEqual(
    findings.map(({ path: route, generatedLinks }) => [route, generatedLinks]),
    [['/_services/entity-grid-data.json/site', 16]],
  );
});

/** A Parent permission on the child for each lead column of its teams, over a Contact permission on the team. */
const teamPermissions = (paths) =>
  [1, 2].slice(0, paths).flatMap((number) => [
    {
      id: `team-${number}`,
      entity: 'x_team',
      scope: 'contact',
      field: `x_lead${number}`,
      roles: ['Member'],
      operations: ['read'],
    },
    {
      id: `row-${number}`,
      entity: 'x_child',
      scope: 'parent',
      parentPermissionId: `team-${number}`,
      roles: ['Member'],
      operations: ['read'],
      relationship: { entity: 'x_team', from: 'x_childid', to: 'x_child', many: true },
    },
  ]);

// @test-kind observation: recorded live 2026-12-23, two runs: two Parent permissions through a relationship whose parent is on the many side
test('two paths over a parent on the many side list a row once and count each combination of paths', async (t) => {
  const { state } = open(t, [], []);
  const team = (tail, child, ...leads) => ({
    x_teamid: id(tail),
    x_child: { id: id(child), logical_name: 'x_child' },
    x_lead1: leads.includes(1) ? contact : null,
    x_lead2: leads.includes(2) ? contact : null,
  });
  state.mappings.x_team = table('x_teams', 'x_teamid');
  state.tables.x_child = ['b5', 'b6', 'b7', 'b8'].map((tail) => ({ x_childid: id(tail), x_name: `Row ${tail}` }));
  // The first row has two teams that the visitor leads twice, the last one none.
  state.tables.x_team = [team('f1', 'b5', 1, 2), team('f2', 'b5', 1, 2), team('f3', 'b6', 1), team('f4', 'b7', 2)];
  state.permissions = teamPermissions(2);
  const { read, page, list } = await openSite(t, state, null, limitFiles);
  const rows = ['Row b5', 'Row b6', 'Row b7'];
  const names = ({ body }) => body.value.map((row) => row.x_name);
  const odata = await read('?$select=x_name&$orderby=x_name&$count=true');
  assert.deepEqual([names(odata), odata.body['@odata.count']], [rows, 3]);
  assert.deepEqual(names(await read(byFetch(authoredList))), rows);
  assert.equal((await list('/list/')).body.ItemCount, 3);
  const html = await page('/rows/');
  assert.ok(html.startsWith('first[3]loop[row;row;row;]'), html);
  assert.equal((html.match(/<link-entity name="x_team"[^>]*link-type="outer"/g) ?? []).length, 2);
  assert.match(html, /<fetch [^>]*distinct="true"/);
  assert.equal((await read(byFetch(authoredCount))).body.value[0].total, 6);
  assert.ok((await page('/count/')).startsWith('first[6]loop[row;]'));
});

// @test-kind observation: recorded live 2026-12-23, two runs: the count is the full product of the outer joins, filtered by the permissions, and a row query lists the child once
test('the count of one child under paths over its teams is the product of the joins', (t) => {
  const count =
    '<fetch aggregate="true"><entity name="x_child"><attribute name="x_childid" alias="total" aggregate="count"/></entity></fetch>';
  const webapi = { portalRequest: true, profile: 'webapi', authoredPortalFetchXml: true };
  // Each team is written as the numbers of the leads that are the visitor.
  for (const [paths, teams, expected] of [
    [2, ['12'], 1],
    [2, ['12', '12'], 4],
    [2, ['12', '12', '12'], 9],
    [2, ['1', ''], 2],
    [2, ['1', '', ''], 3],
    [2, ['1', '2'], 3],
    [2, ['12', ''], 3],
    [1, ['1'], 1],
    [1, ['1', '1'], 2],
    [1, ['1', '1', '1'], 3],
    [1, ['1', '', ''], 1],
  ]) {
    const store = open(t, [], []);
    const { state } = store;
    state.mappings.x_team = table('x_teams', 'x_teamid');
    state.tables.x_child = [{ x_childid: id('b5'), x_name: 'Row' }];
    state.tables.x_team = teams.map((leads, index) => ({
      x_teamid: id(`f${index}`),
      x_child: { id: id('b5'), logical_name: 'x_child' },
      x_lead1: leads.includes('1') ? contact : null,
      x_lead2: leads.includes('2') ? contact : null,
    }));
    state.permissions = teamPermissions(paths);
    const label = `${paths} permissions, teams ${JSON.stringify(teams)}`;
    for (const lane of [liquid, webapi]) {
      assert.equal(store.fetchXml(count, visitor, lane).entities[0].total, expected, label);
      assert.equal(store.fetchXml(authoredList, visitor, lane).entities.length, 1, label);
    }
  }
});

// @test-kind observation: recorded live 2026-12-23, two runs: sixteen Parent permissions through sixteen lookups answer as sixteen through one
test('Parent permissions through different lookups count as those through one lookup', (t) => {
  const across = (count) => {
    const columns = Array.from({ length: count }, (_, index) => `x_c${index + 1}`);
    return open(
      t,
      columns,
      columns.map((column, index) => [column, `x_p${index + 1}`]),
    );
  };
  const names = (rows) => rows.map((row) => row.x_name);
  assert.deepEqual(names(across(15).fetchXml(authoredList, visitor, liquid).entities), ['Both', 'First', 'Second']);
  const store = across(16);
  assert.throws(
    () => store.fetchXml(authoredList, visitor, liquid),
    ({ details }) => details.innerCode === '0x8004430d' && details.ordinaryLinks === 16,
  );
  const list = store.portalODataQuery(
    store.resolveMapping('x_child'),
    { $select: 'x_name', $orderby: 'x_name' },
    visitor,
    { portalRequest: true },
    { anyGrantOrder: true },
  );
  const lookups = [...list.xml.matchAll(/<link-entity name="x_parent" to="(\w+)"/g)].map(([, to]) => to);
  assert.deepEqual(
    lookups,
    Array.from({ length: 16 }, (_, index) => `x_p${index + 1}`),
  );
});

// @test-kind observation: recorded live 2026-12-23, two runs: two Parent permissions whose paths begin with the same join
test('two permission paths that begin with the same join do not share it', (t) => {
  const store = open(
    t,
    ['x_c1', 'x_c2'],
    [
      ['x_c1', 'x_p1'],
      ['x_c2', 'x_p2'],
    ],
  );
  const { state } = store;
  state.mappings.x_line = table('x_lines', 'x_lineid');
  const line = (tail, child) => ({
    x_lineid: id(tail),
    x_name: `Line ${child}`,
    x_child: { id: id(child), logical_name: 'x_child' },
  });
  state.tables.x_line = ['b1', 'b2', 'b3', 'b4'].map((child, index) => line(`e${index}`, child));
  state.tables.x_child[0].x_p2 = parent('a1');
  for (const index of [0, 1])
    state.permissions.push({
      ...state.permissions.find((permission) => permission.id === `child-${index}`),
      id: `line-${index}`,
      name: `Line ${index}`,
      entity: 'x_line',
      parentPermissionId: `child-${index}`,
      relationship: { entity: 'x_child', from: 'x_child', to: 'x_childid', many: false },
    });
  const lines = (body) => `<fetch${body}</entity></fetch>`;
  const list = store.fetchXml(
    lines('><entity name="x_line"><attribute name="x_name"/><order attribute="x_name"/>'),
    visitor,
    liquid,
  );
  assert.deepEqual(
    list.entities.map((row) => row.x_name),
    ['Line b1', 'Line b2', 'Line b3'],
  );
  assert.deepEqual(
    [...list.xml.matchAll(/<link-entity name="(\w+)"[^>]*alias="(\w+)"/g)].map(([, , alias]) => alias).sort(),
    ['x_child_0', 'x_child_1', 'x_parent_0', 'x_parent_1'].map((name) => `generated_alias_${name}`),
  );
  const count = lines(
    ' aggregate="true"><entity name="x_line"><attribute name="x_lineid" alias="total" aggregate="count"/>',
  );
  assert.equal(store.fetchXml(count, visitor, liquid).entities[0].total, 3);
  // The join of the reader is not used for a path and keeps its own filter.
  const joined = store.fetchXml(
    lines(
      '><entity name="x_line"><attribute name="x_name"/><link-entity name="x_child" from="x_childid" to="x_child" alias="o1"><attribute name="x_name"/></link-entity>',
    ),
    visitor,
    liquid,
  );
  assert.equal(joined.entities.length, 3);
  assert.match(joined.xml, /alias="o1"[^>]*>\s*<attribute name="x_name" \/>\s*<filter/);
  assert.deepEqual(
    [...joined.xml.matchAll(/alias="generated_alias_(x_child_\d)"/g)].map(([, alias]) => alias),
    ['x_child_1', 'x_child_2'],
  );
});

// @test-kind observation: recorded live 2026-12-23, two runs: two Parent permissions over the same many-to-many relationship, and two whose paths begin alike and end in different tables
test('two permission paths over one many-to-many relationship, or with different ends, share no join', (t) => {
  const { state } = open(t, ['x_c1'], []);
  const team = (tail, ...leads) => ({
    x_teamid: id(tail),
    x_lead1: leads.includes(1) ? contact : null,
    x_lead2: leads.includes(2) ? contact : null,
  });
  const teams = {
    entity: 'x_team',
    from: 'x_childid',
    to: 'x_teamid',
    many: true,
    intersect: { entity: 'x_child_team', from: 'x_childid', to: 'x_teamid' },
  };
  const grant = (key, entity, scope, extra) => ({
    id: key,
    entity,
    scope,
    operations: ['read'],
    roles: ['Member'],
    ...extra,
  });
  Object.assign(state.mappings, {
    x_team: table('x_teams', 'x_teamid'),
    x_line: table('x_lines', 'x_lineid'),
    x_child_team: { entitySet: 'x_child_teams', idColumn: 'x_child_teamid', isIntersect: true },
  });
  state.mappings.x_child.relationships = { x_teams: teams };
  state.tables.x_team = [team('f1', 1), team('f2', 2), team('f3')];
  // Both leads reach the first child, one lead each the next two and none the last.
  state.tables.x_child_team = [
    ['b1', 'f1'],
    ['b1', 'f2'],
    ['b2', 'f1'],
    ['b3', 'f2'],
    ['b4', 'f3'],
  ].map(([child, member], index) => ({ x_child_teamid: id(`d${index}`), x_childid: id(child), x_teamid: id(member) }));
  state.tables.x_child[1].x_team = { id: id('f1'), logical_name: 'x_team' };
  state.tables.x_line = ['b1', 'b2', 'b4'].map((child, index) => ({
    x_lineid: id(`e${index}`),
    x_name: `Line ${child}`,
    x_child: { id: id(child), logical_name: 'x_child' },
  }));
  const leads = [1, 2].map((number) => grant(`team-${number}`, 'x_team', 'contact', { field: `x_lead${number}` }));
  const aliases = (xml) => [...xml.matchAll(/alias="generated_alias_(\w+)"/g)].map(([, alias]) => alias).sort();
  const run = (permissions, root) => {
    const store = new DataStore({ state: { ...state, permissions } });
    t.after(() => store.close());
    const list = store.fetchXml(
      `<fetch><entity name="${root}"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>`,
      visitor,
      liquid,
    );
    const count = `<fetch aggregate="true"><entity name="${root}"><attribute name="${root}id" alias="total" aggregate="count"/></entity></fetch>`;
    return {
      names: list.entities.map((row) => row.x_name),
      total: store.fetchXml(count, visitor, liquid).entities[0].total,
      links: (list.xml.match(/<link-entity/g) ?? []).length,
      aliases: aliases(list.xml),
    };
  };

  const many = [1, 2].map((number) =>
    grant(`row-${number}`, 'x_child', 'parent', { parentPermissionId: `team-${number}`, relationship: teams }),
  );
  assert.deepEqual(run([...leads, ...many], 'x_child'), {
    names: ['Both', 'First', 'Second'],
    // Two teams in two joins are four pairs, and three of them have a lead.
    total: 5,
    links: 4,
    aliases: ['x_team_0', 'x_team_1'],
  });

  const up = (entity, from, to) => ({ entity, from, to, many: false });
  const ends = [
    grant('parent', 'x_parent', 'contact', { field: 'x_c1' }),
    leads[0],
    grant('child-parent', 'x_child', 'parent', {
      parentPermissionId: 'parent',
      relationship: up('x_parent', 'x_parent', 'x_parentid'),
    }),
    grant('child-team', 'x_child', 'parent', {
      parentPermissionId: 'team-1',
      relationship: up('x_team', 'x_team', 'x_teamid'),
    }),
    ...['child-parent', 'child-team'].map((parentPermissionId) =>
      grant(`line-${parentPermissionId}`, 'x_line', 'parent', {
        parentPermissionId,
        relationship: up('x_child', 'x_child', 'x_childid'),
      }),
    ),
  ];
  assert.deepEqual(run(ends, 'x_line'), {
    names: ['Line b1', 'Line b2'],
    total: 2,
    links: 4,
    aliases: ['x_child_0', 'x_child_1', 'x_parent_0', 'x_team_0'],
  });
});

/** `count` contact columns of the parent table, and a Parent permission through one lookup for each. */
const sameLookup = (count) => {
  const columns = Array.from({ length: count }, (_, index) => `x_c${index + 1}`);
  return [columns, columns.map((column) => [column, 'x_parent'])];
};

for (const pipeline of [null, 'native-classic'])
  // @test-kind observation: recorded live 2026-12-23, two runs: 28 Parent permissions of one step fail and 27 still answer
  test(`an OData list with more than 27 filter links of permissions is refused (${pipeline ?? 'default'})`, async (t) => {
    const allowed = await openLimitSite(t, 27, pipeline);
    await assertPlainLists(allowed.read);
    assert.deepEqual(await budgetFindings(allowed.app), []);
    const { app, read } = await openLimitSite(t, 28, pipeline);
    for (const options of ['', '&$count=true', "&$filter=x_name eq 'Both'"])
      assert.deepEqual(await read(`?$select=x_name${options}`), budgetError, options);
    const [finding] = await budgetFindings(app);
    assert.deepEqual(
      [finding.setting, finding.limit, finding.generatedLinks, finding.repeatedJoins[0].permissions.length],
      ['FetchLinkAndFilterLimit', 27, 28, 28],
    );
  });

/** A line under the child table with a Parent permission of two steps for each of `count` paths, or a Global one. */
function openLineSite(t, count, pipeline, scope = 'parent') {
  const { state } = open(t, ...sameLookup(count));
  const up = { entity: 'x_child', from: 'x_child', to: 'x_childid', many: false };
  state.mappings.x_child.relationships = {
    x_lines: { entity: 'x_line', from: 'x_childid', to: 'x_child', many: true },
  };
  state.mappings.x_line = {
    ...table('x_lines', 'x_lineid'),
    fields: { x_child: { dataverseType: 'lookup', targets: ['x_child'] } },
    relationships: { x_child: up },
  };
  state.tables.x_line = [{ x_lineid: id('e1'), x_name: 'Line', x_child: { id: id('b1'), logical_name: 'x_child' } }];
  const line = { entity: 'x_line', scope, roles: ['Member'], operations: ['read'] };
  for (let index = 0; index < (scope === 'global' ? 1 : count); index++)
    state.permissions.push({
      ...line,
      id: `line-${index}`,
      ...(scope === 'parent' && { parentPermissionId: `child-${index}`, relationship: up }),
    });
  return openSite(t, state, pipeline, {
    'LineEnabled.sitesetting.yml': 'adx_name: Webapi/x_line/enabled\nadx_value: true',
    'LineFields.sitesetting.yml': 'adx_name: Webapi/x_line/fields\nadx_value: x_lineid,x_name,x_child',
    'lines.webpage.yml':
      'adx_webpageid: lines\nadx_name: lines\nadx_partialurl: lines\nadx_parentpageid: home\nadx_pagetemplateid: lines',
    'lines.pagetemplate.yml':
      'adx_pagetemplateid: lines\nadx_webtemplateid: lines\nadx_usewebsiteheaderandfooter: false',
    'lines.webtemplate.yml': 'adx_webtemplateid: lines\nadx_name: lines',
    'lines.webtemplate.source.html': `{% fetchxml q %}${lineList}{% endfetchxml %}[{{ q.results.entities.size }}]`,
  });
}
const lineList = '<fetch><entity name="x_line"><attribute name="x_name"/></entity></fetch>';
const LINES = 'x_lines?$select=x_name';
const EXPANDED = `${LINES}&$expand=x_child($select=x_name)`;

for (const pipeline of [null, 'native-classic'])
  // @test-kind observation: recorded live 2026-12-23: Parent permissions of two steps, 8 to 10 in every read in two runs and 7 with $expand in three
  test(`a path of two steps costs two joins in a query and three filter links in a list (${pipeline ?? 'default'})`, async (t) => {
    const reads = async (count) => {
      const { api, page } = await openLineSite(t, count, pipeline);
      const answers = [LINES, `${LINES}&$count=true`, `x_lines?fetchXml=${encodeURIComponent(lineList)}`, EXPANDED];
      const [list, counted, fetched, expanded] = await Promise.all(answers.map(api));
      const keyed = await api(`x_lines(${id('e1')})?$select=x_name`);
      return { list, counted, fetched, expanded, keyed, html: await page('/lines/') };
    };
    const seven = await reads(7);
    for (const answer of ['list', 'counted', 'fetched', 'keyed']) assert.equal(seven[answer].status, 200, answer);
    assert.equal(seven.html, '[1]');
    assert.deepEqual(seven.expanded, budgetError);
    for (const count of [8, 9, 10]) {
      const { list, counted, fetched, expanded, keyed, html } = await reads(count);
      for (const answer of [list, counted])
        if (count < 10) assert.equal(answer.status, 200, String(count));
        else assert.deepEqual(answer, budgetError);
      assert.deepEqual([fetched, expanded], [budgetError, budgetError], String(count));
      assert.deepEqual([keyed.status, keyed.body.error.code], [500, '9004010A'], String(count));
      assert.equal(html, `[${invocationError}]`, String(count));
    }
  });

// @test-kind unproven: the recorded query has one join for the lookup in $expand and the filter links of both tables, 27 in all; the counts next to the limit follow from it
test('a lookup in $expand adds one join and the filters of its table to a list', async (t) => {
  const six = await openLineSite(t, 6);
  assert.equal((await six.api(EXPANDED)).body.value[0].x_child.x_name, 'Both');
  assert.equal((await (await openLineSite(t, 26, null, 'global')).api(EXPANDED)).status, 200);
  const { app, api } = await openLineSite(t, 27, null, 'global');
  assert.equal((await api(LINES)).status, 200);
  assert.deepEqual(await api(EXPANDED), budgetError);
  const [finding] = await budgetFindings(app);
  assert.deepEqual(
    [finding.table, finding.authoredLinks, finding.generatedLinks, finding.repeatedJoins[0].permissions.length],
    ['x_line', 1, 27, 27],
  );
  assert.match(finding.message, /tables in \$expand \(x_child\)/);
  // The rows of a collection are not joined.
  assert.equal((await api('x_children?$select=x_name&$expand=x_lines($select=x_name)')).status, 200);
});

// @test-kind observation: recorded live 2026-12-24, two runs: a lookup in the $expand of a list with 26 and 27 paths of one step on the expanded table, and with 6 and 7 paths of two steps on the listed one beside as many of one step
test('the filter links of a lookup in $expand and of the listed table count together with the join', async (t) => {
  for (const [count, scope, works] of [
    [26, 'global', true],
    [27, 'global', false],
    [6, 'parent', true],
    [7, 'parent', false],
  ]) {
    const answer = await (await openLineSite(t, count, null, scope)).api(EXPANDED);
    if (works) assert.deepEqual([answer.status, answer.body.value[0].x_child.x_name], [200, 'Both'], String(count));
    else assert.deepEqual(answer, budgetError, String(count));
  }
});

// @test-kind observation: recorded live 2026-12-24, two runs: the next link of a one-to-many $expand with 2 and with 26 paths, called as given and without its $filter
test('the next link of an expanded list is refused, and one finding for the relationship names the list to use', async (t) => {
  const refused = {
    status: 403,
    body: {
      error: { code: '90040101', message: 'Attribute All Columns in table x_parent is not enabled for Web Api.' },
    },
  };
  for (const count of [2, 26]) {
    const { app, api } = await openParentSite(t, count);
    const { body } = await api('x_parents?$select=x_name&$expand=x_children($select=x_name)');
    for (const row of body.value) {
      const link = new URL(row['x_children@odata.nextLink']);
      assert.equal(link.pathname, `/_api/x_parents(${row.x_parentid})/x_children`);
      const paths = Array.from(
        { length: count },
        (_, index) => `(_x_parent_value  ne null and x_parent/_x_c${index + 1}_value  eq ${contact.id})`,
      );
      assert.deepEqual(
        [...link.searchParams],
        [
          ['$select', 'x_name'],
          ['$filter', paths.join(' or ')],
        ],
      );
      const address = link.pathname.slice('/_api/'.length);
      for (const query of [link.search, '?$select=x_name', ''])
        assert.deepEqual(await api(address + query), refused, query);
    }
    const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
    const found = diagnostics.filter(({ code }) => code === 'WEBAPI_COLLECTION_ADDRESS_REFUSED');
    assert.deepEqual(
      found.map((entry) => [entry.table, entry.path, entry.count]),
      [['x_child', '/_api/x_parents(<id>)/x_children', 3 * body.value.length]],
    );
    assert.match(found[0].message, /list x_child with a filter on its lookup, .*\$filter=_x_parent_value eq <id>/);
  }
});

/**
 * Parents with children, one-to-many and many-to-many, that need one of `count` Parent permissions of one step. Every visitor
 * reads the parents, or a visitor with one of `own` Parent permissions of one step.
 */
function openParentSite(t, count, own = 0) {
  const { state } = open(t, ...sameLookup(count));
  const intersect = { entity: 'x_parent_child', from: 'x_parentid', to: 'x_childid' };
  state.mappings.x_parent_child = { entitySet: 'x_parent_children', idColumn: 'x_parent_childid', isIntersect: true };
  state.tables.x_parent_child = [{ x_parent_childid: id('f1'), x_parentid: id('a1'), x_childid: id('b1') }];
  state.mappings.x_parent.relationships = {
    x_children: { entity: 'x_child', from: 'x_parentid', to: 'x_parent', many: true },
    x_linked: { entity: 'x_child', from: 'x_parentid', to: 'x_childid', many: true, intersect },
  };
  state.mappings.x_child.relationships = {
    x_parent: { entity: 'x_parent', from: 'x_parent', to: 'x_parentid', many: false },
  };
  for (const row of state.tables.x_parent) row.x_name = 'Parent';
  const read = { roles: ['Member'], operations: ['read'] };
  if (!own) state.permissions.push({ ...read, id: 'all', entity: 'x_parent', scope: 'global' });
  state.mappings.x_top = table('x_tops', 'x_topid');
  state.tables.x_top = [{ x_topid: id('d1') }];
  for (const row of state.tables.x_parent) row.x_top = { id: id('d1'), logical_name: 'x_top' };
  const relationship = { entity: 'x_top', from: 'x_top', to: 'x_topid', many: false };
  for (let index = 1; index <= own; index++) {
    state.tables.x_top[0][`x_t${index}`] = contact;
    state.permissions.push(
      { ...read, id: `top-${index}`, entity: 'x_top', scope: 'contact', field: `x_t${index}` },
      {
        ...read,
        id: `own-${index}`,
        entity: 'x_parent',
        scope: 'parent',
        parentPermissionId: `top-${index}`,
        relationship,
      },
    );
  }
  return openSite(t, state, undefined, {
    'ParentEnabled.sitesetting.yml': 'adx_name: Webapi/x_parent/enabled\nadx_value: true',
    'ParentFields.sitesetting.yml': 'adx_name: Webapi/x_parent/fields\nadx_value: x_parentid,x_name',
  });
}

// @test-kind observation: recorded live 2026-12-23: the children of a one-to-many $expand cost one join and their filter links in a list, and only the filter links by ID; a lookup in the $expand of one row answers with 27 paths
test('a one-to-many $expand adds one join to the filters of its rows', async (t) => {
  const children = 'x_parents?$select=x_name&$expand=x_children($select=x_name)';
  const one = `x_parents(${id('a1')})?$select=x_name&$expand=x_children($select=x_name)`;
  assert.equal((await (await openParentSite(t, 26)).api(children)).status, 200);
  const { app, api } = await openParentSite(t, 27);
  assert.equal((await api('x_children?$select=x_name')).status, 200);
  for (const read of [children, `${children}&$filter=x_name ne null`])
    assert.deepEqual(await api(read), budgetError, read);
  assert.deepEqual(
    (await api(one)).body.x_children.map((row) => row.x_name),
    ['Both'],
  );
  const [finding] = await budgetFindings(app);
  assert.deepEqual([finding.table, finding.authoredLinks, finding.generatedLinks], ['x_child', 1, 27]);
  assert.match(finding.message, /one-to-many \$expand with a join to x_parent/);
  const more = await openParentSite(t, 28);
  for (const read of [children, one]) assert.deepEqual(await more.api(read), budgetError, read);
  // The lookup of one row is read with a query of its own.
  const line = `x_lines(${id('e1')})?$select=x_name&$expand=x_child($select=x_name)`;
  assert.equal((await (await openLineSite(t, 27, null, 'global')).api(line)).status, 200);
});

// @test-kind observation: recorded live 2026-12-23, two runs: the rows of a many-to-many $expand cost two joins and their filter links in a list; by ID 25 and 26 filter links answer
test('a many-to-many $expand adds two joins to the filters of its rows in a list', async (t) => {
  const list = 'x_parents?$select=x_name&$expand=x_linked($select=x_name)';
  const one = `x_parents(${id('a1')})?$select=x_name&$expand=x_linked($select=x_name)`;
  const names = ({ status, body }) => [status, body.x_linked?.map((row) => row.x_name)];
  const works = await openParentSite(t, 25);
  const listed = await works.api(list);
  assert.deepEqual([listed.status, listed.body.value[0].x_linked.map((row) => row.x_name)], [200, ['Both']]);
  assert.deepEqual(names(await works.api(one)), [200, ['Both']]);
  const { app, api } = await openParentSite(t, 26);
  assert.deepEqual(names(await api(one)), [200, ['Both']]);
  assert.deepEqual(await budgetFindings(app), []);
  assert.deepEqual(await api(list), budgetError);
  const [finding, ...rest] = await budgetFindings(app);
  assert.deepEqual(rest, []);
  assert.deepEqual([finding.table, finding.ordinaryLinks, finding.filterLinks], ['x_child', 2, 26]);
  assert.match(finding.message, /many-to-many \$expand with a join to x_parent_child and a join to x_parent/);
});

// @test-kind observation: recorded live 2026-12-24, two runs: a many-to-many and a lookup $expand of one row with 27 and 28 paths of one step
test('a many-to-many and a lookup $expand of one row are refused with 28 filter links', async (t) => {
  const linked = `x_parents(${id('a1')})?$select=x_name&$expand=x_linked($select=x_name)`;
  const line = `x_lines(${id('e1')})?$select=x_name&$expand=x_child($select=x_name)`;
  const kinds = {
    'many-to-many': [(count) => openParentSite(t, count), linked, ({ x_linked: [row] }) => row],
    lookup: [(count) => openLineSite(t, count, null, 'global'), line, ({ x_child: row }) => row],
  };
  for (const [kind, [site, read, related]] of Object.entries(kinds)) {
    const works = await site(27);
    const answer = await works.api(read);
    assert.deepEqual([answer.status, related(answer.body).x_name], [200, 'Both'], kind);
    assert.deepEqual(await budgetFindings(works.app), [], kind);
    const { app, api } = await site(28);
    assert.deepEqual(await api(read), budgetError, kind);
    const [finding, ...rest] = await budgetFindings(app);
    assert.deepEqual(rest, [], kind);
    assert.deepEqual([finding.table, finding.ordinaryLinks, finding.filterLinks], ['x_child', 0, 28], kind);
    assert.match(finding.message, new RegExp(`of a ${kind} \\$expand with filter links`), kind);
  }
});

// @test-kind observation: recorded live 2026-12-23 and 2026-12-24, two runs or more: $expand of one row and of a list with paths of two steps
test('an $expand counts three filter links for each path of two steps of its table and none of the listed table', async (t) => {
  const line = `x_lines(${id('e1')})?$select=x_name&$expand=x_child($select=x_name)`;
  const child = `x_children(${id('b1')})?$select=x_name&$expand=x_lines($select=x_name)`;
  const list = 'x_children?$select=x_name&$expand=x_lines($select=x_name)';
  // 21 filter links and a join, beside 7 filter links of the listed rows.
  const seven = await openLineSite(t, 7);
  assert.equal((await seven.api(line)).body.x_child.x_name, 'Both');
  assert.deepEqual(
    (await seven.api(list)).body.value.map((row) => row.x_lines.map((item) => item.x_name)),
    [['Line']],
  );
  const nine = await openLineSite(t, 9);
  assert.equal((await nine.api(child)).body.x_lines[0].x_name, 'Line');
  const ten = await openLineSite(t, 10);
  assert.deepEqual(await ten.api(child), budgetError);
  // The check of the row itself has 18 and 20 joins.
  for (const { api } of [nine, ten]) assert.deepEqual(await api(line), checkError);
});

// @test-kind observation: recorded live 2026-12-24, two runs: a table whose Webapi fields setting is * refuses each read, so no list has a next link
test('a table with * as its columns refuses a list, an $expand, a $filter, a read by ID and the next link', async (t) => {
  const { state } = open(t, ['x_c1'], [['x_c1', 'x_parent']]);
  for (const row of state.tables.x_parent) row.x_name = 'Parent';
  state.mappings.x_parent.relationships = {
    x_children: { entity: 'x_child', from: 'x_parentid', to: 'x_parent', many: true },
  };
  const { api } = await openSite(t, state, null, {
    'ParentEnabled.sitesetting.yml': 'adx_name: Webapi/x_parent/enabled\nadx_value: true',
    'ParentFields.sitesetting.yml': "adx_name: Webapi/x_parent/fields\nadx_value: '*'",
  });
  const row = `x_parents(${id('a1')})`;
  for (const read of [
    'x_parents?$select=x_name',
    'x_parents?$select=x_name&$expand=x_children($select=x_name)',
    'x_parents?$select=x_name&$filter=x_name ne null',
    `${row}?$select=x_name`,
    `${row}/x_children?$select=x_name`,
    `${row}/x_children?$select=x_name&$filter=(_x_parent_value  ne null and x_parent/_x_c1_value  eq ${contact.id})`,
  ])
    assert.deepEqual(
      await api(read),
      {
        status: 403,
        body: { error: { code: '90040122', message: 'You are unauthorized to process this request.' } },
      },
      read,
    );
});

const ONE_STEP = {
  // The parent row holds the lookup to its child.
  'to a table that points at its children': [
    { entity: 'x_parent', from: 'x_childid', to: 'x_down', many: true },
    ({ x_parent: [parentRow] }) => (parentRow.x_down = { id: id('b1'), logical_name: 'x_child' }),
  ],
  'within one table': [
    { entity: 'x_child', from: 'x_up', to: 'x_childid', many: false },
    ({ x_child: [below, , , top] }) => (below.x_up = { id: top.x_childid, logical_name: 'x_child' }),
  ],
};
for (const [name, [relationship, link]] of Object.entries(ONE_STEP))
  // @test-kind observation: recorded live 2026-12-24, two runs: 2, 27 and 28 paths of one step to a table that points at its children, and as many within one table
  test(`a permission path ${name} costs one filter link in a list and one join elsewhere`, async (t) => {
    const own = relationship.entity === 'x_child';
    const open = (count) =>
      openLimitSite(t, count, null, {}, ['read'], (state) => {
        link(state.tables);
        for (const permission of state.permissions)
          if (permission.entity === 'x_child') Object.assign(permission, { relationship });
          else if (own && permission.entity === 'x_parent') permission.entity = 'x_child';
        if (own)
          for (const column of Object.keys(state.tables.x_parent[0]).filter((key) => /^x_c\d+$/.test(key)))
            state.tables.x_child[3][column] = contact;
      });
    const names = own ? ['Both', 'Theirs'] : ['Both'];
    const lists = ['?$select=x_name', '?$select=x_name&$count=true', "?$select=x_name&$filter=x_name eq 'Both'"];
    for (const count of [2, 27]) {
      const { app, read } = await open(count);
      const [all, counted, filtered] = await Promise.all(lists.map(read));
      assert.deepEqual(all.body.value?.map((row) => row.x_name).sort(), names);
      assert.equal(counted.body['@odata.count'], names.length);
      assert.equal(filtered.body.value.length, 1);
      assert.deepEqual(await budgetFindings(app), []);
    }
    for (const count of [27, 28]) {
      const { read, page, list } = await open(count);
      if (count === 28) for (const query of lists) assert.deepEqual(await read(query), budgetError, query);
      for (const row of ['b1', 'b2']) assert.deepEqual(await read(`(${id(row)})?$select=x_name`), checkError);
      for (const query of [authoredList, authoredCount]) assert.deepEqual(await read(byFetch(query)), budgetError);
      // Liquid and the entity list were not recorded within one table.
      if (own) continue;
      assert.equal(await page('/one/'), 'one[]absent');
      assert.deepEqual(await list('/list/'), {
        status: 500,
        body: { InternalServerError: 500, Message: 'Number of link entity: 16 exceed limit 15. isReport=False.' },
      });
    }
  });

// @test-kind observation: recorded live 2026-12-23, two runs: 7 Parent permissions of one step on the listed table and 21 filter links on the children answer
test('the permissions of the listed table do not count in the query of the rows of an $expand', async (t) => {
  const { app, api } = await openParentSite(t, 21, 7);
  const { status, body } = await api('x_parents?$select=x_name&$expand=x_children($select=x_name)');
  assert.deepEqual([status, body.value.map((row) => row.x_children.length)], [200, [1, 0]]);
  assert.deepEqual(await budgetFindings(app), []);
});

// @test-kind unproven: inferred from the number of links of each path and the limit that Dataverse was measured with; the many-to-many path was not recorded through the portal
test('an OData list counts three filter links for a path of two steps and two for a many-to-many path', (t) => {
  const refused = (count, shape) => {
    const store = open(t, ...sameLookup(count));
    const { state } = store;
    const root = shape(state, count);
    try {
      store.assertListQuery(root, visitor);
      return null;
    } catch ({ details }) {
      return [details.innerCode, details.setting];
    }
  };
  const path = (index, entity, parentPermissionId, relationship) => ({
    id: `${entity}-${index}`,
    entity,
    scope: 'parent',
    parentPermissionId,
    roles: ['Member'],
    operations: ['read'],
    relationship,
  });
  const twoSteps = (state, count) => {
    state.mappings.x_line = table('x_lines', 'x_lineid');
    const up = { entity: 'x_child', from: 'x_child', to: 'x_childid', many: false };
    for (let index = 0; index < count; index++) state.permissions.push(path(index, 'x_line', `child-${index}`, up));
    return 'x_line';
  };
  const manyToMany = (state, count) => {
    state.mappings.x_note = table('x_notes', 'x_noteid');
    state.mappings.x_note_parent = { entitySet: 'x_note_parents', idColumn: 'x_note_parentid', isIntersect: true };
    const through = {
      entity: 'x_parent',
      from: 'x_noteid',
      to: 'x_parentid',
      many: true,
      intersect: { entity: 'x_note_parent', from: 'x_noteid', to: 'x_parentid' },
    };
    for (let index = 0; index < count; index++)
      state.permissions.push(path(index, 'x_note', `parent-x_c${index + 1}`, through));
    return 'x_note';
  };
  const limit = ['0x8004430d', 'FetchLinkAndFilterLimit'];
  assert.deepEqual([refused(9, twoSteps), refused(10, twoSteps)], [null, limit]);
  assert.deepEqual([refused(13, manyToMany), refused(14, manyToMany)], [null, limit]);
});

/** Two more Parent permissions of the child, through a many-to-many relationship with the parent table. */
function addManyToManyPaths(state) {
  const intersect = { entity: 'x_child_parent', from: 'x_childid', to: 'x_parentid' };
  state.mappings.x_child_parent = { entitySet: 'x_child_parents', idColumn: 'x_child_parentid', isIntersect: true };
  state.tables.x_child_parent = [{ x_child_parentid: id('f1'), x_childid: id('b1'), x_parentid: id('a1') }];
  for (const number of [1, 2])
    state.permissions.push({
      id: `linked-${number}`,
      entity: 'x_child',
      scope: 'parent',
      parentPermissionId: `parent-x_c${number}`,
      roles: ['Member'],
      operations: ['read'],
      relationship: { entity: 'x_parent', from: 'x_childid', to: 'x_parentid', many: true, intersect },
    });
}

for (const pipeline of [null, 'native-classic'])
  // @test-kind observation: recorded live 2026-12-24, two runs: 23 and 24 permissions of one step beside two many-to-many ones, in every read
  test(`permissions of one step and many-to-many ones count together (${pipeline ?? 'default'})`, async (t) => {
    const lists = ['?$select=x_name', '?$select=x_name&$count=true', "?$select=x_name&$filter=x_name eq 'Both'"];
    for (const [count, joins] of [
      [23, 27],
      [24, 28],
    ]) {
      const site = await openLimitSite(t, count, pipeline, {}, ['read'], addManyToManyPaths);
      for (const query of lists) {
        const answer = await site.read(query);
        if (count === 24) assert.deepEqual(answer, budgetError, query);
        else assert.deepEqual([answer.status, answer.body.value.map((row) => row.x_name)], [200, ['Both']], query);
      }
      assert.deepEqual(await site.read(`(${id('b1')})?$select=x_name`), checkError);
      assert.equal(await assertOverBudget(site, authoredList, 'rows'), joins - 2);
      assert.deepEqual(await site.list('/list/'), {
        status: 500,
        body: { InternalServerError: 500, Message: 'Number of link entity: 16 exceed limit 15. isReport=False.' },
      });
      const findings = await budgetFindings(site.app);
      const [listed] = findings.filter(({ path: route }) => route.startsWith('/_services/'));
      assert.equal(listed.generatedLinks, joins);
    }
  });

// @test-kind observation: recorded live 2026-12-24, two runs: 6 permissions of two steps and a lookup in $expand, 25 links in all
test('six permissions of two steps answer a list with a lookup in $expand', async (t) => {
  const { app, api } = await openLineSite(t, 6);
  for (const query of [EXPANDED, `${EXPANDED}&$count=true`]) {
    const { status, body } = await api(query);
    assert.deepEqual([status, body.value.map((row) => row.x_child.x_name)], [200, ['Both']], query);
  }
  assert.deepEqual(await budgetFindings(app), []);
});

const fourPaths = {
  'two through the same lookup': [
    ['x_c1', 'x_parent'],
    ['x_c2', 'x_parent'],
    ['x_c3', 'x_p1'],
    ['x_c4', 'x_p2'],
  ],
  'two that are the same path': [
    ['x_c1', 'x_parent'],
    ['x_c1', 'x_parent'],
    ['x_c3', 'x_p1'],
    ['x_c4', 'x_p2'],
  ],
};
for (const [name, paths] of Object.entries(fourPaths))
  // @test-kind observation: recorded live 2026-12-24, two runs: the queries of four Parent permissions, two of them through one lookup or with one path
  test(`four Parent permissions, ${name}, are not merged in any query`, async (t) => {
    const { state } = open(t, ['x_c1', 'x_c2', 'x_c3', 'x_c4'], paths);
    const { app, read, page, list } = await openSite(t, state, null, limitFiles);
    const sent = [];
    app.store.setPluginPipeline(
      ({ stage, query }) => {
        if (stage === 10) sent.push(query.query.replace(/>\s+</g, '><'));
      },
      ({ operation, entity }) => operation === 'retrievemultiple' && entity === 'x_child',
    );
    const query = async (run) => {
      sent.length = 0;
      await run();
      assert.equal(sent.length, 1);
      return sent[0];
    };
    const condition = ([column], index) =>
      `<condition entityname="generated_alias_x_parent_${index}" attribute="${column}" operator="eq" value="${contact.id}" />`;
    const link = ([, lookup], index) =>
      `<link-entity name="x_parent" from="x_parentid" to="${lookup}" alias="generated_alias_x_parent_${index}" link-type="outer" />`;
    const filter = `<filter type="or" hint="union">${paths.map(condition).join('')}</filter>`;
    const links = `${paths.map(link).join('')}</entity></fetch>`;
    const byId = app.store.recordCheckQuery(app.store.resolveMapping('x_child'), id('b1'), visitor).xml;
    const flat = {
      liquid: await query(() => page('/rows/')),
      fetchXml: await query(() => read(byFetch(authoredList))),
      list: await query(() => list('/list/')),
      byId: byId.replace(/>\s+</g, '><'),
    };
    for (const [key, xml] of Object.entries(flat)) {
      assert.ok(xml.includes(filter), `${key}: ${xml}`);
      assert.ok(xml.endsWith(links), `${key}: ${xml}`);
      assert.equal(xml.match(/<link-entity /g).length, 4, key);
    }

    const any = ([column, lookup]) =>
      `<filter type="and"><condition attribute="${lookup}" operator="not-null" /><filter type="and">` +
      `<link-entity name="x_parent" to="${lookup}" from="x_parentid" link-type="any"><filter type="and">` +
      `<condition attribute="${column}" operator="eq" value="{${contact.id.toUpperCase()}}" />` +
      '</filter></link-entity></filter></filter>';
    const [first, second, third, fourth] = paths.map(any);
    const or = (...parts) => `<filter type="or">${parts.join('')}</filter>`;
    const nested = or(or(or(first, second), third), fourth);
    const plain = await query(() => read('?$select=x_name'));
    assert.ok(plain.includes(`<attribute name="x_name" />${nested}`), plain);
    const filtered = await query(() => read("?$select=x_name&$filter=x_name eq 'Both'"));
    const reader = '<condition attribute="x_name" operator="eq" value="Both" />';
    assert.ok(filtered.includes(`<attribute name="x_name" /><filter type="and">${reader}${nested}</filter>`), filtered);
    // The rows are not doubled.
    const names = (await read('?$select=x_name&$orderby=x_name')).body.value.map((row) => row.x_name);
    assert.deepEqual(names, [...new Set(names)]);
    assert.ok(names.includes('Both'));
    assert.deepEqual(
      (await read(byFetch(authoredList))).body.value.map((row) => row.x_name),
      names,
    );
  });

const equals = (name, operator = 'eq') => `<condition attribute="x_name" operator="${operator}" value="${name}" />`;
const starts = equals('R%', 'like');
const group = (type, ...parts) => `<filter type="${type}">${parts.join('')}</filter>`;
/** The $filter, its part of the query and the rows of the list; R07 is foreign. */
const readerFilters = [
  ["x_name eq 'R01' or x_name eq 'R03'", group('or', equals('R01'), equals('R03')), ['R01', 'R03']],
  [
    "x_name eq 'R01' or x_name eq 'R03' or x_name eq 'R07'",
    group('or', equals('R07'), group('or', equals('R01'), equals('R03'))),
    ['R01', 'R03'],
  ],
  [
    "startswith(x_name,'R') and (x_name eq 'R01' or x_name eq 'R07')",
    group('and', starts, group('or', equals('R01'), equals('R07'))),
    ['R01'],
  ],
  [
    "x_name eq 'R07' or x_name eq 'R03' and startswith(x_name,'R')",
    group('or', equals('R07'), group('and', equals('R03'), starts)),
    ['R03'],
  ],
  ["startswith(x_name,'R') and x_name ne 'R01'", group('and', starts, equals('R01', 'ne')), ['R02', 'R03', 'R04']],
  ["x_name eq 'R04'", equals('R04'), ['R04']],
];

// @test-kind observation: recorded live 2026-12-24, two runs: the query and the rows of an OData list with $filter under four Parent permissions
test('an OData list writes the filter of the request before that of the permissions', async (t) => {
  const paths = fourPaths['two through the same lookup'];
  const { state } = open(t, ['x_c1', 'x_c2', 'x_c3', 'x_c4'], paths);
  const child = (name, tail, lookup, up) => ({ x_childid: id(tail), x_name: name, [lookup]: parent(up) });
  state.tables.x_child = [
    child('R01', 'b1', 'x_parent', 'a1'),
    child('R02', 'b2', 'x_parent', 'a1'),
    child('R03', 'b3', 'x_p1', 'a1'),
    child('R04', 'b4', 'x_p2', 'a1'),
    child('R07', 'b7', 'x_parent', 'a2'),
  ];
  const { app, read } = await openSite(t, state, null);
  const sent = [];
  app.store.setPluginPipeline(
    ({ stage, query }) => {
      if (stage === 10) sent.push(query.query);
    },
    ({ operation, entity }) => operation === 'retrievemultiple' && entity === 'x_child',
  );
  const any = ([column, lookup]) =>
    group(
      'and',
      `<condition attribute="${lookup}" operator="not-null" />`,
      group(
        'and',
        `<link-entity name="x_parent" to="${lookup}" from="x_parentid" link-type="any">${group('and', `<condition attribute="${column}" operator="eq" value="{${contact.id.toUpperCase()}}" />`)}</link-entity>`,
      ),
    );
  const [first, second, third, fourth] = paths.map(any);
  const permissions = group('or', group('or', group('or', first, second), third), fourth);
  for (const [filter, expected, rows] of readerFilters) {
    const { status, body } = await read(
      `?$select=x_name&$orderby=x_name&$count=true&$filter=${encodeURIComponent(filter)}`,
    );
    assert.equal(status, 200, filter);
    assert.deepEqual([body.value.map((row) => row.x_name), body['@odata.count']], [rows, rows.length], filter);
    assert.equal(
      sent.pop(),
      '<fetch distinct="false" useraworderby="true" no-lock="false" mapping="logical" page="1" count="5000" ' +
        'returntotalrecordcount="true"><entity name="x_child"><attribute name="x_name" />' +
        `${group('and', expected, permissions)}<order attribute="x_name" descending="false" /></entity></fetch>`,
      filter,
    );
  }
});

// @test-kind observation: recorded live 2026-12-24, two runs: 23 permissions of one step beside two many-to-many ones answer in an OData list, and 24 beside two fail
test('a many-to-many path costs two links of an OData list beside paths of one step', (t) => {
  const answers = (count) => {
    const store = open(t, ...sameLookup(count));
    const { state } = store;
    state.mappings.x_note = table('x_notes', 'x_noteid');
    state.mappings.x_note_parent = { entitySet: 'x_note_parents', idColumn: 'x_note_parentid', isIntersect: true };
    const step = { entity: 'x_parent', from: 'x_parent', to: 'x_parentid', many: false };
    const intersect = { entity: 'x_note_parent', from: 'x_noteid', to: 'x_parentid' };
    const through = { ...step, from: 'x_noteid', many: true, intersect };
    const paths = [...Array(count).fill(step), through, through];
    for (const [index, relationship] of paths.entries())
      state.permissions.push({
        id: `x_note-${index}`,
        entity: 'x_note',
        scope: 'parent',
        parentPermissionId: `parent-x_c${(index % count) + 1}`,
        roles: ['Member'],
        operations: ['read'],
        relationship,
      });
    try {
      store.assertListQuery('x_note', visitor);
      return true;
    } catch ({ details }) {
      assert.deepEqual([details.innerCode, details.setting], ['0x8004430d', 'FetchLinkAndFilterLimit']);
      return false;
    }
  };
  assert.deepEqual([answers(23), answers(24)], [true, false]);
});

// @test-kind observation: recorded live 2026-12-23 and 2026-12-24, two runs: the filter of an OData list with more than two permissions, and the flat one of a query with joins
test('an OData list nests the or of more than two permissions to the left', (t) => {
  const store = open(t, ...sameLookup(3));
  const { xml } = store.portalODataQuery(
    store.resolveMapping('x_child'),
    { $select: 'x_name' },
    visitor,
    { portalRequest: true },
    { anyGrantOrder: true },
  );
  assert.match(xml, /<attribute name="x_name" \/><filter type="or"><filter type="or">(?!<filter type="or">)/);
  assert.equal((xml.match(/<filter type="or">/g) ?? []).length, 2);
  // The inner pair ends before the third permission begins.
  const [, pair, third] =
    /<filter type="or"><filter type="or">(.*)<\/filter>(<filter type="and">.*)<\/filter><\/entity>/.exec(xml);
  const columns = (text) => [...text.matchAll(/attribute="(x_c\d)"/g)].map(([, column]) => column);
  assert.deepEqual([columns(pair), columns(third)], [['x_c1', 'x_c2'], ['x_c3']]);
  const joined = store.fetchXml(authoredList, visitor, liquid).xml;
  assert.equal((joined.match(/<filter type="or"/g) ?? []).length, 1);
});

/** A table with a Global permission and a lookup to the child table, which has `count` Parent permissions. */
function openReferenceSite(t, count, pipeline) {
  const { state } = open(t, ...sameLookup(count));
  const child = (tail) => ({ id: id(tail), logical_name: 'x_child' });
  state.mappings.x_ref = {
    ...table('x_refs', 'x_refid'),
    fields: { x_child: { dataverseType: 'lookup', targets: ['x_child'] } },
    relationships: { x_child: { entity: 'x_child', from: 'x_child', to: 'x_childid', many: false } },
  };
  state.tables.x_ref = [
    { x_refid: id('d1'), x_name: 'Own', x_child: child('b1') },
    { x_refid: id('d2'), x_name: 'Foreign', x_child: child('b4') },
  ];
  state.permissions.push({ id: 'refs', entity: 'x_ref', scope: 'global', roles: ['Member'], operations: ['read'] });
  return openSite(t, state, pipeline, {
    ...referencePages,
    'RefEnabled.sitesetting.yml': 'adx_name: Webapi/x_ref/enabled\nadx_value: true',
    'RefFields.sitesetting.yml': 'adx_name: Webapi/x_ref/fields\nadx_value: x_refid,x_name,x_child',
  });
}
const referenceJoin = (type) =>
  `<fetch><entity name="x_ref"><attribute name="x_name"/><order attribute="x_name"/><link-entity name="x_child" from="x_childid" to="x_child" alias="c" link-type="${type}"><attribute name="x_name"/></link-entity></entity></fetch>`;
const referenceCount =
  '<fetch aggregate="true"><entity name="x_ref"><attribute name="x_refid" alias="total" aggregate="count"/><link-entity name="x_child" from="x_childid" to="x_child" alias="c"/></entity></fetch>';
const referencePages = {
  'refs.webpage.yml':
    'adx_webpageid: refs\nadx_name: refs\nadx_partialurl: refs\nadx_parentpageid: home\nadx_pagetemplateid: refs',
  'refs.pagetemplate.yml': 'adx_pagetemplateid: refs\nadx_webtemplateid: refs\nadx_usewebsiteheaderandfooter: false',
  'refs.webtemplate.yml': 'adx_webtemplateid: refs\nadx_name: refs',
  'refs.webtemplate.source.html': `{% fetchxml q %}${referenceJoin('inner')}{% endfetchxml %}[{{ q.results.entities.size }}]`,
};

for (const pipeline of [null, 'native-classic'])
  // @test-kind observation: recorded live 2026-12-23, two runs: 13 Parent permissions on a joined table work, 14 and 15 fail
  test(`each permission of a joined table costs two links, and $expand of it still works (${pipeline ?? 'default'})`, async (t) => {
    const reads = async (count) => {
      const { api, page } = await openReferenceSite(t, count, pipeline);
      const fetched = [referenceJoin('inner'), referenceJoin('outer'), referenceCount].map((xml) =>
        api(`x_refs?fetchXml=${encodeURIComponent(xml)}`),
      );
      const expanded = await api('x_refs?$select=x_name&$orderby=x_name&$expand=x_child($select=x_name)');
      assert.equal(expanded.status, 200, JSON.stringify(expanded.body));
      assert.deepEqual(
        expanded.body.value.map((row) => [row.x_name, row.x_child?.x_name ?? null]),
        [
          ['Foreign', null],
          ['Own', 'Both'],
        ],
      );
      return { fetched: await Promise.all(fetched), html: await page('/refs/') };
    };
    const { fetched, html } = await reads(13);
    assert.deepEqual(
      fetched.map(({ status, body }) => [status, body.value.length, body.value[0].total ?? null]),
      [
        [200, 1, null],
        [200, 2, null],
        [200, 1, 1],
      ],
    );
    assert.equal(html, '[1]');
    for (const count of [14, 15]) {
      const over = await reads(count);
      assert.deepEqual(over.fetched, [budgetError, budgetError, budgetError], String(count));
      assert.equal(over.html, `[${invocationError}]`, String(count));
    }
  });

// @test-kind observation: recorded live 2026-12-23, two runs: one web role for each path, and half of the parent permissions without Read
test('permission paths of different web roles, half of them without Read on the parent, each add their join', (t) => {
  const across = (count) => {
    const store = open(t, ...sameLookup(count));
    const role = (key) => `Role ${key}`;
    for (const permission of store.state.permissions) {
      const number =
        permission.entity === 'x_parent'
          ? Number(permission.field.slice('x_c'.length))
          : Number(permission.id.slice('child-'.length)) + 1;
      permission.roles = [role(number)];
      if (permission.entity === 'x_parent' && number % 2) permission.operations = ['update'];
    }
    const roles = Array.from({ length: count }, (_, index) => role(index + 1));
    return () => store.fetchXml(authoredList, { ...visitor, roles }, liquid);
  };
  const { entities, xml } = across(15)();
  assert.deepEqual(
    entities.map((row) => row.x_name),
    ['Both'],
  );
  assert.equal(generated(xml), 15);
  assert.throws(across(16), ({ details }) => details.innerCode === '0x8004430d' && details.ordinaryLinks === 16);
});

// @test-kind contract: the details of the error hold the size of the whole query and the setting that was passed; the text stops at the limit
test('the error of a refused query holds its full counts and the limit that was passed', (t) => {
  const store = open(t, ['x_c1'], []);
  const links = (count, type = '') =>
    `<link-entity name="x_parent" from="x_parentid" to="x_parent"${type}/>`.repeat(count);
  const refused = (joins, filters) => {
    const body = `<filter>${links(filters, ' link-type="any"')}</filter>${links(joins)}`;
    const query = `<fetch><entity name="x_child"><attribute name="x_childid"/>${body}</entity></fetch>`;
    try {
      store.fetchXml(query, { admin: true, dataverse: true }, { dataverseWebApi: true });
    } catch ({ details }) {
      return [details.ordinaryLinks, details.filterLinks, details.totalLinks, details.setting, details.limit];
    }
    return null;
  };
  assert.deepEqual(refused(20, 20), [20, 20, 40, 'QueryLinkEntityLimit', 15]);
  assert.deepEqual(refused(15, 20), [15, 20, 35, 'FetchLinkAndFilterLimit', 27]);
  assert.deepEqual(refused(0, 60), [0, 60, 60, 'FetchLinkAndFilterLimit', 27]);
  assert.equal(refused(15, 12), null);
});

// @test-kind unproven: the two limits are local settings of their own; the combined limit of an organization with a raised join limit is not recorded
test('a raised join limit works up to the limit of joins and filter links, which has a setting of its own', async (t) => {
  const evidence = 'Invented organization setting';
  const open = (count, platform) => openLimitSite(t, count, null, { platform: { ...platform, evidence } });
  const works = async ({ app, read, page }) => {
    assert.equal((await read(`(${id('b1')})?$select=x_name`)).status, 200);
    assert.equal((await read(byFetch(authoredList))).body.value.length, 1);
    assert.ok((await page('/rows/')).startsWith('first[1]loop[row;]'));
    assert.equal(await page('/one/'), 'one[Both]found');
    assert.deepEqual(await budgetFindings(app), []);
  };
  await works(await open(16, { QueryLinkEntityLimit: 50 }));
  await works(await open(50, { QueryLinkEntityLimit: 50, FetchLinkAndFilterLimit: 50 }));

  const refused = await open(50, { QueryLinkEntityLimit: 50 });
  assert.deepEqual(await refused.read(byFetch(authoredList)), budgetError);
  assert.deepEqual(await refused.read(`(${id('b1')})?$select=x_name`), checkError);
  const findings = await budgetFindings(refused.app);
  assert.equal(findings.length, 2);
  for (const { setting, limit, message } of findings) {
    assert.deepEqual([setting, limit], ['FetchLinkAndFilterLimit', 27]);
    assert.match(message, /the limit that was passed is FetchLinkAndFilterLimit \(27\)\./);
  }
});

// @test-kind contract: a direct call of the store gets the text of the budget and the finding with the counts; a visitor gets neither
test('the sixteenth Parent permission exceeds the join budget and the finding names the permissions with the same join', (t) => {
  const columns = Array.from({ length: 15 }, (_, index) => `x_c${index + 1}`);
  const same = columns.map((column) => [column, 'x_parent']);
  const query = '<fetch><entity name="x_child"><attribute name="x_name"/></entity></fetch>';
  const allowed = open(t, columns, same).fetchXml(query, visitor, liquid);
  assert.equal(allowed.permissionQuery.permissionLinkCount, 15);
  assert.deepEqual(
    allowed.entities.map((row) => row.x_name),
    ['Both'],
  );
  const findings = [];
  assert.throws(
    () =>
      open(t, columns, [...same, ['x_c1', 'x_p1']]).fetchXml(query, visitor, {
        ...liquid,
        diagnostic: (finding) => findings.push(finding),
      }),
    { message: 'Number of link entities in query exceeded maximum limit.' },
  );
  const finding = findings.find(({ code }) => code === 'PERMISSION_LINK_BUDGET_EXCEEDED');
  assert.equal(finding.generatedLinks, 16);
  assert.equal(finding.limit, 15);
  const names = same.map((_, index) => `Child ${index}`);
  assert.deepEqual(finding.repeatedJoins, [{ tables: ['x_child', 'x_parent'], permissions: names }]);
  assert.ok(finding.message.endsWith(` These permissions each add the same join: ${names.join(', ')}.`));
});

/** A site whose Web API and Liquid reads of one table are kept as a plug-in step sees them, and its check of a read by ID. */
async function openQuerySite(t, state, entity) {
  const list = `<fetch><entity name="${entity}"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>`;
  const count = `<fetch aggregate="true"><entity name="${entity}"><attribute name="${entity}id" alias="n" aggregate="count"/></entity></fetch>`;
  const { app, api } = await openSite(t, state, null, {
    'ParentEnabled.sitesetting.yml': 'adx_name: Webapi/x_parent/enabled\nadx_value: true',
    'ParentFields.sitesetting.yml': 'adx_name: Webapi/x_parent/fields\nadx_value: x_parentid,x_name',
  });
  const { entitySet } = state.mappings[entity];
  const names = (rows) => rows.map((row) => row.x_name);
  const sent = [];
  app.store.setPluginPipeline(
    ({ stage, query }) => {
      if (stage === 10 && query.query) sent.push(query.query.replace(/>\s+</g, '><'));
    },
    ({ operation, entity: read }) => operation === 'retrievemultiple' && read === entity,
  );
  const odata = async (options) => {
    sent.length = 0;
    const { status, body } = await api(`${entitySet}?$select=x_name&$orderby=x_name${options}`);
    assert.equal(status, 200);
    return { names: names(body.value), count: body['@odata.count'], queries: [...sent] };
  };
  const byFetchXml = async (query) => {
    sent.length = 0;
    const { status, body } = await api(`${entitySet}${byFetch(query)}`);
    assert.equal(status, 200);
    return { value: body.value, queries: [...sent] };
  };
  const inLiquid = (query) => app.store.fetchXml(query, visitor, liquid);
  const compact = (xml) => xml.replace(/>\s+</g, '><');
  const check = (row) => compact(app.store.recordCheckQuery(app.store.resolveMapping(entity), row, visitor).xml);
  return { api, entitySet, odata, byFetchXml, inLiquid, compact, check, list, count, names };
}
const comparison = (attribute, value, joined = '') =>
  `<condition ${joined}attribute="${attribute}" operator="eq" value="${value}" />`;
const braced = `{${contact.id.toUpperCase()}}`;
const listQuery = (entity, filter, count = false) =>
  `<fetch distinct="false" useraworderby="true" no-lock="false" mapping="logical" page="1" count="5000"${count ? ' returntotalrecordcount="true"' : ''}>` +
  `<entity name="${entity}"><attribute name="x_name" />${filter}<order attribute="x_name" descending="false" /></entity></fetch>`;
/** The query with one outer join for each path, in Liquid or in the Web API. */
const joinQuery = (attributes, entity, columns, permissions) =>
  `<fetch mapping="logical" ${attributes}distinct="true"><entity name="${entity}">${columns}${permissions}</entity></fetch>`;
const namedRows = '<attribute name="x_name" /><order attribute="x_name" />';
const countedRows = (entity) => `<attribute name="${entity}id" alias="n" aggregate="count" />`;
const paged = 'count="5000" page="1" ';
const totalled = 'aggregate="true" ';
const outer = (from, to) =>
  [0, 1]
    .map(
      (index) =>
        `<link-entity name="x_parent" from="${from}" to="${to}" alias="generated_alias_x_parent_${index}" link-type="outer" />`,
    )
    .join('');
const joinedComparison = (index) =>
  comparison(`x_c${index + 1}`, contact.id, `entityname="generated_alias_x_parent_${index}" `);
const union = (conditions) => group('and', `<filter type="or" hint="union">${conditions.join('')}</filter>`);

/** Compares every read of `entity` with the recorded queries: `any` holds the filter of a list, `joins` that of a query. */
async function assertRecordedQueries(site, entity, { any, joins, rows, narrowed, own, foreign }) {
  const { api, entitySet, odata, byFetchXml, check, list, count, names } = site;
  assert.deepEqual(await odata('&$count=true'), {
    names: rows,
    count: rows.length,
    queries: [listQuery(entity, any, true)],
  });
  assert.deepEqual((await odata('')).queries, [listQuery(entity, any)]);
  const [option, condition, found] = narrowed;
  const filtered = await odata(`&$filter=${option}`);
  assert.deepEqual(filtered.names, found);
  assert.deepEqual(filtered.queries, [listQuery(entity, group('and', condition, any))]);
  const listed = await byFetchXml(list);
  assert.deepEqual(names(listed.value), rows);
  assert.deepEqual(listed.queries, [joinQuery('', entity, namedRows, joins)]);
  const total = await byFetchXml(count);
  assert.equal(total.value[0].n, rows.length);
  assert.deepEqual(total.queries, [joinQuery(totalled, entity, countedRows(entity), joins)]);
  const key = `${entity}id`;
  assert.equal(
    check(own),
    joinQuery('', entity, `<attribute name="${key}" />`, group('and', comparison(key, own)) + joins),
  );
  assert.equal((await api(`${entitySet}(${own})?$select=x_name`)).status, 200);
  const denied = await api(`${entitySet}(${foreign})?$select=x_name`);
  assert.deepEqual([denied.status, denied.body.error.code], [403, '90040120']);
}

// @test-kind observation: recorded live 2026-12-24, two runs: the queries and rows of two Parent permissions whose parent table points at its children
test('a list, fetchXml, Liquid and a read by ID send the recorded queries for a parent that points at its children', async (t) => {
  const { state } = open(t, ['x_c1', 'x_c2'], twoPermissions);
  const relationship = { entity: 'x_parent', from: 'x_childid', to: 'x_down', many: true };
  for (const permission of state.permissions)
    if (permission.entity === 'x_child') Object.assign(permission, { relationship });
  const down = (tail) => ({ id: id(tail), logical_name: 'x_child' });
  state.tables.x_child = ['BOTH', 'R01', 'R02', 'R03'].map((name, index) => ({
    x_childid: id(`b${index + 1}`),
    x_name: name,
  }));
  state.tables.x_parent = [
    { x_parentid: id('a1'), x_c1: contact, x_c2: contact, x_down: down('b1') },
    { x_parentid: id('a2'), x_c1: contact, x_down: down('b2') },
    { x_parentid: id('a3'), x_c2: contact, x_down: down('b3') },
    { x_parentid: id('a4'), x_down: down('b4') },
  ];
  const any = group(
    'or',
    ...['x_c1', 'x_c2'].map((column) =>
      group(
        'and',
        '<link-entity name="x_parent" to="x_childid" from="x_down" link-type="any"><filter type="and" anyallalias="x_parent1">' +
          `<condition attribute="x_parentid" operator="not-null" />${comparison(column, braced)}</filter></link-entity>`,
      ),
    ),
  );
  const joins = union([joinedComparison(0), joinedComparison(1)]) + outer('x_down', 'x_childid');
  const rows = ['BOTH', 'R01', 'R02'];
  const site = await openQuerySite(t, state, 'x_child');
  await assertRecordedQueries(site, 'x_child', {
    any,
    joins,
    rows,
    narrowed: ["x_name eq 'R02'", comparison('x_name', 'R02'), ['R02']],
    own: id('b1'),
    foreign: id('b4'),
  });
  const { inLiquid, compact, list, count, names } = site;
  const shown = inLiquid(list);
  assert.deepEqual(names(shown.entities), rows);
  assert.equal(compact(shown.xml), joinQuery(paged, 'x_child', namedRows, joins));
  const total = inLiquid(count);
  assert.equal(total.entities[0].n, 3);
  assert.equal(compact(total.xml), joinQuery(paged + totalled, 'x_child', countedRows('x_child'), joins));
});

// @test-kind observation: recorded live 2026-12-24, two runs: the queries and rows of two Parent permissions within one table, each below a Contact permission
test('a list, fetchXml and a read by ID send the recorded queries for a permission path within one table', async (t) => {
  const { state } = open(t, ['x_c1', 'x_c2'], twoPermissions);
  const relationship = { entity: 'x_parent', from: 'x_up', to: 'x_parentid', many: false };
  const [first, second, below, belowSecond] = state.permissions;
  for (const permission of [below, belowSecond]) Object.assign(permission, { entity: 'x_parent', relationship });
  state.permissions.splice(0, 4, first, below, second, belowSecond);
  state.tables.x_parent = [
    ['P01', { x_c1: contact }],
    ['P02', { x_c2: contact }],
    ['PB', { x_c1: contact, x_c2: contact }],
    ['U01', { x_up: parent('a1') }],
    ['U02', { x_up: parent('a2') }],
    ['UB', { x_up: parent('a3') }],
    ['X', {}],
  ].map(([x_name, columns], index) => ({ x_parentid: id(`a${index + 1}`), x_name, ...columns }));
  const up = (column) =>
    group(
      'and',
      '<condition attribute="x_up" operator="not-null" />',
      group(
        'and',
        `<link-entity name="x_parent" to="x_up" from="x_parentid" link-type="any">${group('and', comparison(column, braced))}</link-entity>`,
      ),
    );
  // or(or(or(c1, below 1), c2), below 2), with the conditions of a filter before its inner filters.
  const any = group(
    'or',
    group('or', comparison('x_c2', braced), group('or', comparison('x_c1', braced), up('x_c1'))),
    up('x_c2'),
  );
  const conditions = ['x_c1', 'x_c2'].flatMap((column, index) => [
    comparison(column, contact.id),
    joinedComparison(index),
  ]);
  await assertRecordedQueries(await openQuerySite(t, state, 'x_parent'), 'x_parent', {
    any,
    joins: union(conditions) + outer('x_parentid', 'x_up'),
    rows: ['P01', 'P02', 'PB', 'U01', 'U02', 'UB'],
    narrowed: [
      "startswith(x_name,'U')",
      '<condition attribute="x_name" operator="like" value="U%" />',
      ['U01', 'U02', 'UB'],
    ],
    own: id('a4'),
    foreign: id('a7'),
  });
});
