// @test-kind observation: recorded live 2026-12-22, at least two equal runs: a visitor reaches one row through two parents of a many-to-many permission path, read by a subgrid, Liquid FetchXML, portal Web API FetchXML and OData, with the query a PreValidation step received
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';

const id = (kind, n = 1) => `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [CONTACT, CUSTOMER] = [id(1), id(2)];
const [O1, O2] = [id(3, 1), id(3, 2)];
const [T1, T2] = [id(4, 1), id(4, 2)];
const FIELDS = '<attribute name="x_name"/><attribute name="x_orderid"/><order attribute="x_name"/>';
const query = (distinct = ' distinct="false"', inner = '') =>
  `<fetch mapping="logical" version="1.0"${distinct}><entity name="x_order">${FIELDS}${inner}</entity></fetch>`;
const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const permission = (entity, scope, extra) => ({
  id: `read-${entity}`,
  entity,
  scope,
  roles: ['Lead'],
  operations: ['read'],
  ...extra,
});
const intersect = { entity: 'x_order_team', from: 'x_orderid', to: 'x_teamid' };

const initial = () => ({
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid', fields: { fullname: text } },
    x_customer: {
      entitySet: 'x_customers',
      idColumn: 'x_customerid',
      nameColumn: 'x_name',
      fields: { x_name: text },
      relationships: {
        x_customer_orders: { entity: 'x_order', from: 'x_customerid', to: 'x_customerref', many: true },
      },
    },
    x_team: {
      entitySet: 'x_teams',
      idColumn: 'x_teamid',
      nameColumn: 'x_name',
      fields: { x_name: text, x_leadid: lookup('contact') },
    },
    x_order: {
      entitySet: 'x_orders',
      idColumn: 'x_orderid',
      nameColumn: 'x_name',
      fields: { x_name: text, x_customerref: lookup('x_customer'), statecode: { dataverseType: 'state' } },
      relationships: {
        x_customerref: { entity: 'x_customer', from: 'x_customerref', to: 'x_customerid', many: false },
        x_order_team: { entity: 'x_team', from: 'x_orderid', to: 'x_teamid', many: true, intersect },
      },
    },
    x_order_team: { entitySet: 'x_order_teamset', idColumn: 'x_order_teamid', intersect: true },
  },
  tables: {
    contact: [{ contactid: CONTACT, fullname: 'Lead' }],
    x_customer: [{ x_customerid: CUSTOMER, x_name: 'C1' }],
    x_team: [
      { x_teamid: T1, x_name: 'T1', x_leadid: CONTACT },
      { x_teamid: T2, x_name: 'T2', x_leadid: CONTACT },
    ],
    x_order: [
      { x_orderid: O1, x_name: 'O1', x_customerref: CUSTOMER, statecode: 0 },
      { x_orderid: O2, x_name: 'O2', x_customerref: CUSTOMER, statecode: 0 },
    ],
    x_order_team: [
      { x_order_teamid: id(5, 1), x_orderid: O1, x_teamid: T1 },
      { x_order_teamid: id(5, 2), x_orderid: O1, x_teamid: T2 },
      { x_order_teamid: id(5, 3), x_orderid: O2, x_teamid: T1 },
    ],
  },
  permissions: [
    permission('x_team', 'contact', { field: 'x_leadid' }),
    permission('x_order', 'parent', {
      parentPermissionId: 'read-x_team',
      relationship: { entity: 'x_team', from: 'x_orderid', to: 'x_teamid', many: true, intersect },
    }),
    permission('x_customer', 'global'),
  ],
  settings: { permissionMode: 'enforce' },
  simulator: {
    permissionSource: 'configured',
    componentSchemas: {
      customer: {
        entity: 'x_customer',
        mode: 100000001,
        fields: [{ name: 'x_name', label: 'Name' }],
        layout: [
          {
            name: 'tab',
            columns: [
              {
                sections: [
                  {
                    name: 'section',
                    rows: [
                      [
                        { name: 'x_name' },
                        {
                          id: 'Orders',
                          type: 'subgrid',
                          relationship: 'x_customer_orders',
                          entity: 'x_order',
                          fields: [{ name: 'x_name' }],
                          fetchXml: query(),
                        },
                      ],
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  },
});

async function start(t, { observed, edit, observe = false } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'scoped-distinct-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  const setting = (name, value) => `- adx_name: ${name}\n  adx_value: "${value}"`;
  const files = {
    'website.yml': `adx_websiteid: ${id(9)}\nadx_name: Contoso`,
    'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
    'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
    'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'home.webtemplate.source.html':
      `{% if request.params.id %}{% entityform name: "Customer" %}{% else %}{% fetchxml q %}${query()}{% endfetchxml %}` +
      '<main>{% for o in q.results.entities %}{{ o.x_name }};{% endfor %}</main><pre>{{ q.xml }}</pre>{% endif %}',
    'customer.basicform.yml':
      'adx_entityformid: customer\nadx_name: Customer\nadx_entityname: x_customer\nadx_mode: 100000001',
    'sitesetting.yml': [
      setting('Webapi/x_order/enabled', 'true'),
      setting('Webapi/x_order/fields', 'x_orderid,x_name'),
      setting('Webapi/error/innererror', 'true'),
    ].join('\n'),
  };
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(sourceDir, file), content);
  const state = initial();
  edit?.(state);
  const app = await createSimulator({
    sourceDir,
    watch: false,
    projectRoot: root,
    initial: state,
    ...(observed ? { observed: { evidence: 'Invented fixture', ...observed } } : {}),
  });
  owned.add(() => app.close());
  const seen = [];
  if (observe)
    app.store.setPluginPipeline(
      (context) => {
        if (context.stage === 10) seen.push(context.query);
      },
      (context) => context.entity === 'x_order' && context.operation === 'retrievemultiple',
    );
  const headers = signInHeaders(app, CONTACT, { roles: ['Lead'] });
  const html = async (route) => (await fetch(app.url + route, { headers })).text();
  const api = async (options) => {
    const response = await fetch(`${app.url}/_api/x_orders?${options}`, { headers });
    const body = await response.json();
    return response.status === 200 ? body.value.map((row) => row.x_name) : [response.status, body];
  };
  return {
    seen,
    api,
    fetchApi: (xml) => api(`fetchXml=${encodeURIComponent(xml)}`),
    async page() {
      const page = await html('/');
      return {
        names: /<main>([^]*?)<\/main>/.exec(page)[1],
        xml: /<pre>([^]*?)<\/pre>/.exec(page)[1],
      };
    },
    async subgrid() {
      const page = await html(`/?id=${CUSTOMER}`);
      const encoded = /data-view-layouts="([^"]*)"/.exec(page.slice(page.indexOf('class="entity-grid subgrid')))[1];
      const [layout] = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      const response = await fetch(`${app.url}/_services/entity-subgrid-data.json/${id(9)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', __RequestVerificationToken: app.csrf, ...headers },
        body: JSON.stringify({
          base64SecureConfiguration: layout.Base64SecureConfiguration,
          sortExpression: '',
          search: '',
          page: 1,
          pageSize: 10,
        }),
      });
      const data = await response.json();
      return [data.Records.map((row) => row.Id), data.ItemCount, data.PageCount, data.MoreRecords];
    },
  };
}

test('a subgrid, a page and the Web API return a row once that two permission paths reach', async (t) => {
  for (const observed of [undefined, { tablePermissionQueryPipeline: 'native-classic' }])
    await t.test(observed ? 'native-classic' : 'default', async (t) => {
      const site = await start(t, { observed });
      assert.deepEqual(await site.subgrid(), [[O1, O2], 2, 1, false]);
      const page = await site.page();
      assert.equal(page.names, 'O1;O2;');
      assert.match(page.xml, /^<fetch[^>]* distinct="true"/);
      assert.deepEqual(await site.fetchApi(query()), ['O1', 'O2']);
      assert.deepEqual(await site.fetchApi(query(' distinct="true"')), ['O1', 'O2']);
      assert.deepEqual(await site.fetchApi(query('')), ['O1', 'O2']);
      assert.deepEqual(await site.api('$select=x_name&$orderby=x_name'), ['O1', 'O2']);
    });
});

const linkOf = (node) => node.children.filter((child) => child.name === 'link-entity');
const root = (xml) => {
  const fetch = parseXmlDocument(xml, { root: 'fetch' });
  return { fetch: { ...fetch.attrs }, entity: fetch.children[0] };
};

test('a PreValidation step receives the query the portal sends for each read', async (t) => {
  const site = await start(t, { observe: true });
  const incoming = async (read) => {
    site.seen.length = 0;
    await read();
    assert.equal(site.seen.length, 1);
    assert.equal(site.seen[0].$type, 'FetchExpression');
    return root(site.seen[0].query);
  };
  const authored = { mapping: 'logical', version: '1.0', distinct: 'true' };
  const joined = ({ entity }) => {
    const permission = entity.children.findLast((child) => child.name === 'filter');
    assert.deepEqual({ ...permission.children[0].attrs }, { type: 'or', hint: 'union' });
    assert.deepEqual(
      { ...permission.children[0].children[0].attrs },
      {
        entityname: 'generated_alias_x_team_0',
        attribute: 'x_leadid',
        operator: 'eq',
        value: CONTACT,
      },
    );
    const [intersection] = linkOf(entity);
    assert.deepEqual(
      { ...intersection.attrs },
      {
        name: 'x_order_team',
        from: 'x_orderid',
        to: 'x_orderid',
        'link-type': 'outer',
        visible: 'false',
        intersect: 'true',
      },
    );
    assert.deepEqual(
      { ...linkOf(intersection)[0].attrs },
      {
        name: 'x_team',
        from: 'x_teamid',
        to: 'x_teamid',
        alias: 'generated_alias_x_team_0',
        'link-type': 'outer',
      },
    );
  };
  const columns = ({ entity }) =>
    entity.children.filter((child) => child.name === 'attribute').map((child) => child.attrs.name);

  const grid = await incoming(site.subgrid);
  assert.deepEqual(grid.fetch, { ...authored, count: '10', page: '1', returntotalrecordcount: 'true' });
  assert.deepEqual(columns(grid), ['x_name', 'x_orderid', 'statecode']);
  joined(grid);
  for (const [read, page] of [
    [site.page, { count: '5000', page: '1' }],
    [() => site.fetchApi(query()), {}],
  ]) {
    const { fetch, entity } = await incoming(read);
    assert.deepEqual(fetch, { ...authored, ...page });
    joined({ entity });
  }

  const { fetch, entity } = await incoming(() => site.api('$select=x_name&$orderby=x_name'));
  assert.equal(fetch.distinct, 'false');
  assert.deepEqual(linkOf(entity), []);
  const links = [];
  const collect = (node) => {
    if (node.name === 'link-entity') links.push([node.attrs.name, node.attrs['link-type']]);
    node.children.forEach(collect);
  };
  collect(entity);
  assert.deepEqual(links, [
    ['x_order_team', 'any'],
    ['x_team', 'inner'],
  ]);
});

// @test-kind contract: a step on the read must not change its rows, whichever query it receives
test('a collection read returns the same rows with and without a step that sees its query', async (t) => {
  const edit = (state) => {
    // A second path to the same rows, and a lookup path the portal's own conversion does not cover.
    state.permissions.push(
      permission('x_order', 'contact', { id: 'own', field: 'x_ownerref' }),
      permission('x_order', 'account', { id: 'company', field: 'x_companyref' }),
    );
    state.mappings.x_order.fields.x_ownerref = lookup('contact');
    state.tables.x_order.push(
      { x_orderid: id(3, 3), x_name: 'O3', x_ownerref: CONTACT, statecode: 0 },
      { x_orderid: id(3, 4), x_name: null, x_ownerref: CONTACT, statecode: 1 },
      { x_orderid: id(3, 5), x_name: 'hidden', statecode: 0 },
    );
  };
  const plain = await start(t, { edit });
  const observed = await start(t, { edit, observe: true });
  for (const options of [
    '$select=x_name&$orderby=x_name',
    "$select=x_name&$orderby=x_name&$filter=x_name ne 'O1'",
    '$select=x_name&$orderby=x_name&$filter=x_name ne null',
    "$select=x_name&$orderby=x_name desc&$filter=x_name eq 'O1' or x_name eq 'O3'",
    "$select=x_name&$orderby=x_name&$filter=contains(x_name,'O')",
    '$select=x_name&$orderby=x_name&$top=2',
  ]) {
    const expected = await plain.api(options);
    assert.deepEqual(await observed.api(options), expected, options);
    assert.ok(!expected.includes('hidden'), options);
  }
  assert.ok(observed.seen.length >= 6);
});
