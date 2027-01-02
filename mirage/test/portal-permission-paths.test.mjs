// @test-kind observation: recorded 2026-12-22 on a Power Pages site with standard authorization, two runs that agree: aggregates over rows that two many-to-many permission paths reach, and a Parent scope whose parent permission grants no Read, in Liquid and the portal Web API; names are invented
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { compileODataPermissionQuery, odataPermissionPathFeatures } from '../lib/odata-permission-query.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';

const id = (kind, n = 1) => `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CONTACT = id(1);
const [O1, O2] = [id(3, 1), id(3, 2)];
const [L1, L2] = [id(6, 1), id(6, 2)];
const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const table = (name, fields, more) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  fields: { x_name: text, ...fields },
  ...more,
});
const contact = { entitySet: 'contacts', idColumn: 'contactid', fields: { fullname: text } };
const permission = (entity, scope, operations, extra) => ({
  id: `on-${entity}`,
  entity,
  scope,
  roles: ['Lead'],
  operations,
  ...extra,
});
const fetchOf = (entity, body, attributes = '') =>
  `<fetch${attributes}><entity name="${entity}">${body}</entity></fetch>`;

/**
 * One portal. Its home page answers `queries[q]` as rows of the query's columns, with the query the portal ran, and
 * `pages[q]` as plain Liquid. `fields` replaces the Web API columns of a table.
 */
async function start(
  t,
  { initial, queries = {}, pages = {}, observed, fields = {}, associationPermissions = 'enforce', files: more = {} },
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'permission-paths-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  const setting = (name, value) => `- adx_name: ${name}\n  adx_value: "${value}"`;
  const liquidQuery = ({ xml, columns }) =>
    `{% fetchxml q %}${xml}{% endfetchxml %}<main>{% for r in q.results.entities %}` +
    `${columns.map((column) => `{{ r["${column}"] }}`).join('|')};{% endfor %}</main><pre>{{ q.xml }}</pre>`;
  const branches = [
    ...Object.entries(queries).map(([name, query]) => [name, liquidQuery(query)]),
    ...Object.entries(pages).map(([name, source]) => [name, `<main>${source}</main>`]),
  ].map(([name, source]) => `{% when "${name}" %}${source}`);
  const files = {
    'website.yml': `adx_websiteid: ${id(9)}\nadx_name: Contoso`,
    'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
    'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
    'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'home.webtemplate.source.html': `{% case request.params.q %}${branches.join('')}{% endcase %}`,
    'sitesetting.yml': Object.entries(initial.mappings)
      .flatMap(([name, mapping]) => [
        setting(`Webapi/${name}/enabled`, 'true'),
        setting(
          `Webapi/${name}/fields`,
          fields[name] ??
            [mapping.idColumn, ...Object.keys(mapping.fields), ...Object.keys(mapping.relationships ?? {})].join(','),
        ),
      ])
      .join('\n'),
    ...more,
  };
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(sourceDir, file), content);
  const app = await createSimulator({
    sourceDir,
    watch: false,
    projectRoot: root,
    observed: observed && { ...observed, evidence: 'recorded 2026-12-22, two runs' },
    initial: {
      ...initial,
      settings: { permissionMode: 'enforce', associationPermissions },
      simulator: { permissionSource: 'configured' },
    },
  });
  owned.add(() => app.close());
  const session = signInHeaders(app, CONTACT, { roles: ['Lead'] });
  // A list answers its rows, one record its first column, a refusal its status, code and message.
  const read = async (route, columns = ['x_name'], headers = session) => {
    const response = await fetch(`${app.url}/_api/${route}`, { headers });
    const body = await response.json();
    if (response.status !== 200) return [response.status, body.error.code, body.error.message];
    const values = (row) => columns.map((column) => String(row[column])).join('|');
    return body.value ? body.value.map(values) : values(body);
  };
  const render = async (name) => (await fetch(`${app.url}/?q=${name}`, { headers: session })).text();
  const main = (html) => /<main>([^]*?)<\/main>/.exec(html)[1];
  return {
    app,
    session,
    read,
    count: async (route) =>
      (await (await fetch(`${app.url}/_api/${route}`, { headers: session })).json())['@odata.count'],
    fetchApi: (name) => {
      const { set, xml, columns } = queries[name];
      return read(`${set}?fetchXml=${encodeURIComponent(xml)}`, columns);
    },
    liquid: async (name) =>
      main(await render(name))
        .split(';')
        .filter(Boolean),
    page: async (name) => main(await render(name)),
    // q.xml on one line, as the recordings are written.
    executed: async (name) =>
      /<pre>([^]*?)<\/pre>/
        .exec(await render(name))[1]
        .replaceAll(/>\s+</g, '><')
        .replaceAll(CONTACT, 'VISITOR'),
    async write(method, route, body) {
      const token = /value="([^"]+)"/.exec(
        await (await fetch(`${app.url}/_layout/tokenhtml`, { headers: session })).text(),
      )[1];
      const response = await fetch(`${app.url}/_api/${route}`, {
        method,
        headers: { ...session, 'content-type': 'application/json', __RequestVerificationToken: token },
        ...(body && { body: JSON.stringify(body) }),
      });
      if (response.ok) return response.status;
      const { error } = await response.json();
      return [response.status, error.code, error.message];
    },
  };
}

test('an aggregate counts a row once per permission path that reaches it', async (t) => {
  // The visitor leads two teams. D1 belongs to both, D2 to one, D3 to none.
  const intersect = { entity: 'x_deal_team', from: 'x_dealid', to: 'x_teamid' };
  const relationship = { entity: 'x_team', from: 'x_dealid', to: 'x_teamid', many: true, intersect };
  const [T1, T2] = [id(4, 1), id(4, 2)];
  const deal = (n, x_amount, x_kind) => ({ x_dealid: id(5, n), x_name: `D${n}`, x_amount, x_kind });
  const query = (columns, body, attributes = ' aggregate="true"') => ({
    set: 'x_deals',
    columns,
    xml: fetchOf('x_deal', body, attributes),
  });
  const total = (attributes) => query(['n'], `<attribute alias="n" ${attributes}/>`);
  const site = await start(t, {
    initial: {
      mappings: {
        contact,
        x_team: table('x_team', { x_lead: lookup('contact') }),
        x_deal: table(
          'x_deal',
          { x_amount: { dataverseType: 'int' }, x_kind: text },
          { relationships: { x_deal_team: relationship } },
        ),
        x_deal_team: { entitySet: 'x_deal_teamset', idColumn: 'x_deal_teamid', intersect: true, fields: {} },
      },
      tables: {
        contact: [{ contactid: CONTACT, fullname: 'Lead' }],
        x_team: [T1, T2].map((x_teamid) => ({ x_teamid, x_lead: CONTACT })),
        x_deal: [deal(1, 10, 'a'), deal(2, 5, 'b'), deal(3, 7, 'a')],
        x_deal_team: [
          [1, T1],
          [1, T2],
          [2, T1],
        ].map(([n, x_teamid], index) => ({ x_deal_teamid: id(8, index + 1), x_dealid: id(5, n), x_teamid })),
      },
      permissions: [
        permission('x_team', 'contact', ['read'], { field: 'x_lead' }),
        permission('x_deal', 'parent', ['read'], { parentPermissionId: 'on-x_team', relationship }),
      ],
    },
    queries: {
      rows: query(['x_name'], '<attribute name="x_name"/><order attribute="x_name"/>', ''),
      count: total('name="x_dealid" aggregate="count"'),
      countcolumn: total('name="x_dealid" aggregate="countcolumn"'),
      distinct: total('name="x_dealid" aggregate="countcolumn" distinct="true"'),
      sum: total('name="x_amount" aggregate="sum"'),
      avg: total('name="x_amount" aggregate="avg"'),
      groups: query(
        ['k', 'n'],
        '<attribute name="x_kind" alias="k" groupby="true"/><attribute name="x_dealid" alias="n" aggregate="count"/><order alias="k"/>',
      ),
    },
  });
  for (const [name, recorded] of Object.entries({
    rows: ['D1', 'D2'],
    count: ['3'],
    countcolumn: ['3'],
    distinct: ['2'],
    sum: ['25'],
    avg: ['8'],
    groups: ['a|2', 'b|1'],
  }))
    for (const lane of ['liquid', 'fetchApi']) assert.deepEqual(await site[lane](name), recorded, `${name}, ${lane}`);
  // OData filters through the teams instead of joining them.
  assert.equal(await site.count('x_deals?$select=x_name&$count=true'), 2);
  assert.equal(
    await site.executed('count'),
    '<fetch mapping="logical" count="5000" page="1" aggregate="true" distinct="true"><entity name="x_deal">' +
      '<attribute name="x_dealid" alias="n" aggregate="count" /><filter type="and"><filter type="or" hint="union">' +
      '<condition entityname="generated_alias_x_team_0" attribute="x_lead" operator="eq" value="VISITOR" /></filter></filter>' +
      '<link-entity name="x_deal_team" from="x_dealid" to="x_dealid" link-type="outer" visible="false" intersect="true">' +
      '<link-entity name="x_team" from="x_teamid" to="x_teamid" alias="generated_alias_x_team_0" link-type="outer" />' +
      '</link-entity></entity></fetch>',
  );
});

// @test-kind observation: recorded 2026-12-24 on two Power Pages sites with standard authorization, two runs each: one Contact-scope permission with every right and no setting; names are invented
test('a Web API create without the contact writes a row that the visitor cannot see, and a finding names the column', async (t) => {
  const [OTHER, SEEN] = [id(1, 2), id(3, 9)];
  const every = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
  const site = await start(t, {
    initial: {
      mappings: {
        contact,
        x_order: table(
          'x_order',
          { x_visitor: lookup('contact') },
          { relationships: { x_Visitor: { entity: 'contact', from: 'x_visitor', to: 'contactid', many: false } } },
        ),
      },
      tables: {
        contact: [{ contactid: CONTACT, fullname: 'Lead' }, { contactid: OTHER }],
        x_order: [{ x_orderid: SEEN, x_name: 'Seen', x_visitor: CONTACT }],
      },
      permissions: [
        permission('x_order', 'contact', every, { field: 'x_visitor' }),
        permission('contact', 'self', ['read', 'append'], {}),
      ],
    },
  });
  const rows = () => site.app.store.state.tables.x_order;
  const post = (body) => site.write('POST', 'x_orders', { x_name: 'New', ...body });
  for (let run = 0; run < 2; run += 1) assert.equal(await post(), 204);
  const [, hidden] = rows();
  assert.equal(hidden.x_visitor ?? null, null);
  assert.deepEqual(await site.read(`x_orders(${hidden.x_orderid})?$select=x_name`), [
    403,
    '90040120',
    "You don't have permission to read the x_order table.",
  ]);
  assert.deepEqual(await site.write('DELETE', `x_orders(${hidden.x_orderid})`), [
    403,
    '90040104',
    'You don’t have permission to delete x_order table.',
  ]);
  assert.equal(await post({ 'x_Visitor@odata.bind': `/contacts(${CONTACT})` }), 204);
  assert.deepEqual(await post({ 'x_Visitor@odata.bind': `/contacts(${OTHER})` }), [
    403,
    '90040106',
    'You don’t have permission to associate or disassociate table contact to x_order',
  ]);
  assert.equal(rows().length, 4);
  const { diagnostics } = await (await fetch(`${site.app.url}/_sim/api/diagnostics`)).json();
  const findings = diagnostics.filter((finding) => finding.code === 'WEBAPI_CREATED_ROW_HIDDEN');
  assert.deepEqual(
    findings.map((finding) => [finding.severity, finding.table, finding.column]),
    [['warning', 'x_order', 'x_visitor']],
  );
  assert.match(findings[0].message, /Bind x_visitor to the contact of the visitor/);
});

// @test-kind observation: recorded 2026-12-24 on one Power Pages site with standard authorization, two runs: a visitor who is not signed in, one permission with every right in Contact or in Account scope, given to the web role of such visitors; names are invented
for (const scope of ['contact', 'account'])
  test(`a visitor who is not signed in creates a row without the ${scope} and never sees one`, async (t) => {
    const EMPTY = id(3, 9);
    const every = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
    const owner = { contact, account: { entitySet: 'accounts', idColumn: 'accountid', fields: { name: text } } };
    const site = await start(t, {
      initial: {
        mappings: {
          ...owner,
          x_order: table(
            'x_order',
            { x_owner: lookup(scope) },
            { relationships: { x_Owner: { entity: scope, from: 'x_owner', to: `${scope}id`, many: false } } },
          ),
        },
        tables: {
          contact: [{ contactid: CONTACT, fullname: 'Lead' }],
          account: [{ accountid: CONTACT, name: 'Contoso' }],
          x_order: [
            { x_orderid: O1, x_name: 'Bound', x_owner: CONTACT },
            { x_orderid: EMPTY, x_name: 'Empty' },
          ],
        },
        permissions: [
          permission('x_order', scope, every, { field: 'x_owner' }),
          permission('contact', 'self', every, {}),
        ].map((grant) => ({ ...grant, roles: ['Anonymous Users'] })),
      },
      files: {
        'webrole.yml': `- adx_webroleid: ${id(8)}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true`,
      },
    });
    const ask = async (method, route, body) => {
      const response = await fetch(`${site.app.url}/_api/${route}`, {
        method,
        headers: { 'content-type': 'application/json', __RequestVerificationToken: site.app.csrf },
        body: body && JSON.stringify(body),
      });
      const answer = await response.text();
      const json = answer ? JSON.parse(answer) : null;
      return [response.status, json?.error?.code ?? json?.value ?? null];
    };
    const rows = () => site.app.store.state.tables.x_order;
    assert.deepEqual(await ask('POST', 'x_orders', { x_name: 'New' }), [204, null]);
    assert.equal(rows().length, 3);
    assert.equal(rows()[2].x_owner ?? null, null);
    const bound = { x_name: 'New', 'x_Owner@odata.bind': `/${scope}s(${CONTACT})` };
    assert.deepEqual(await ask('POST', 'x_orders', bound), [403, '90040106']);
    assert.deepEqual(await ask('GET', 'x_orders?$select=x_name'), [200, []]);
    const xml = encodeURIComponent('<fetch><entity name="x_order"><attribute name="x_name"/></entity></fetch>');
    assert.deepEqual(await ask('GET', `x_orders?fetchXml=${xml}`), [200, []]);
    for (const { x_orderid: key } of rows()) {
      assert.deepEqual(await ask('GET', `x_orders(${key})?$select=x_name`), [403, '90040120']);
      assert.deepEqual(await ask('PATCH', `x_orders(${key})`, { x_name: 'Changed' }), [403, '90040102']);
      assert.deepEqual(await ask('DELETE', `x_orders(${key})`), [403, '90040104']);
    }
    assert.deepEqual(
      rows().map((row) => row.x_name),
      ['Bound', 'Empty', 'New'],
    );
    // Self scope: the visitor has no contact, so no contact is open.
    assert.deepEqual(await ask('GET', 'contacts?$select=fullname'), [200, []]);
    assert.deepEqual(await ask('PATCH', `contacts(${CONTACT})`, { fullname: 'Changed' }), [403, '90040102']);
    assert.deepEqual(await ask('DELETE', `contacts(${CONTACT})`), [403, '90040104']);
    const { diagnostics } = await (await fetch(`${site.app.url}/_sim/api/diagnostics`)).json();
    const [hidden, ...more] = diagnostics.filter((finding) => finding.code === 'WEBAPI_CREATED_ROW_HIDDEN');
    assert.deepEqual([hidden.table, hidden.column, more.length], ['x_order', 'x_owner', 0]);
    assert.match(hidden.message, new RegExp(`Only a signed-in visitor can bind x_owner to their ${scope}`));
  });

// @test-kind observation: recorded on a Power Pages site with standard authorization, two runs: a signed-in visitor, one Contact permission with these rights, and Self with Read, Append and Append To on contact; names are invented
for (const [rights, bound] of [
  [['create'], 403],
  [['create', 'read'], 403],
  [['create', 'read', 'update'], 403],
  [['create', 'read', 'update', 'append', 'appendTo'], 204],
])
  test(`a create without the contact needs Create only, and its bind more: ${rights.join(', ')}`, async (t) => {
    const site = await start(t, {
      initial: {
        mappings: {
          contact,
          x_order: table(
            'x_order',
            { x_visitor: lookup('contact') },
            { relationships: { x_Visitor: { entity: 'contact', from: 'x_visitor', to: 'contactid', many: false } } },
          ),
        },
        tables: { contact: [{ contactid: CONTACT, fullname: 'Lead' }], x_order: [] },
        permissions: [
          permission('x_order', 'contact', rights, { field: 'x_visitor' }),
          permission('contact', 'self', ['read', 'append', 'appendTo'], {}),
        ],
      },
    });
    const rows = () => site.app.store.state.tables.x_order;
    if (!rights.includes('read')) assert.equal((await site.read('x_orders?$select=x_name'))[1], '90040120');
    assert.equal(await site.write('POST', 'x_orders', { x_name: 'New' }), 204);
    assert.equal(rows()[0].x_visitor ?? null, null);
    const own = { x_name: 'Own', 'x_Visitor@odata.bind': `/contacts(${CONTACT})` };
    const answer = await site.write('POST', 'x_orders', own);
    assert.deepEqual(
      answer,
      bound === 204
        ? 204
        : [403, '90040106', 'You don’t have permission to associate or disassociate table contact to x_order'],
    );
    assert.equal(rows().length, bound === 204 ? 2 : 1);
    if (bound === 204) assert.equal((await site.write('DELETE', `x_orders(${rows()[1].x_orderid})`))[1], '90040104');
    const { diagnostics } = await (await fetch(`${site.app.url}/_sim/api/diagnostics`)).json();
    const hidden = diagnostics.filter((finding) => finding.code === 'WEBAPI_CREATED_ROW_HIDDEN');
    assert.equal(hidden.length, rights.includes('read') ? 1 : 0);
    if (hidden.length)
      assert.equal(hidden[0].message.includes('the permission also needs Append and Append To'), bound !== 204);
  });

// @test-kind contract: a create without the contact in a state that is not recorded is refused, and the finding says why and what to do
test('a refused create without the contact names the unrecorded rights, the contact column and the setting', async (t) => {
  const site = await start(t, {
    initial: orderLines(['create', 'read', 'delete']),
  });
  const denials = async () => {
    const { diagnostics } = await (await fetch(`${site.app.url}/_sim/api/diagnostics`)).json();
    return diagnostics.filter((finding) => finding.code === 'TABLE_PERMISSION_DENIED').map(({ message }) => message);
  };
  assert.deepEqual(await site.write('POST', 'x_orders', { x_name: 'New' }), notCreatable);
  const [message] = await denials();
  assert.match(message, /contact column x_visitor empty/);
  assert.match(message, /may accept it: Mirage refuses because this case is not recorded/);
  assert.match(message, /the permission on-x_order gives exactly Read, Create, Delete\)/);
  assert.match(message, /Bind x_visitor to the contact of the visitor/);
  assert.match(message, /set observed\.contactScopeUnboundCreate to admit/);
  // A row that names the contact has another reason.
  assert.notEqual(
    await site.write('POST', 'x_orders', { x_name: 'New', 'x_Visitor@odata.bind': `/contacts(${CONTACT})` }),
    204,
  );
  assert.ok((await denials()).slice(1).every((text) => !text.includes('not recorded')));
});

const lineToOrder = { entity: 'x_order', from: 'x_order', to: 'x_orderid', many: false };
const joinOrder =
  '<link-entity name="x_order" from="x_orderid" to="x_order" alias="o"><attribute name="x_name"/></link-entity>';
const named = '<attribute name="x_name"/><order attribute="x_name"/>';
const lineQueries = {
  lines: { set: 'x_lines', columns: ['x_name'], xml: fetchOf('x_line', named) },
  joined: { set: 'x_lines', columns: ['x_name', 'o.x_name'], xml: fetchOf('x_line', named + joinOrder) },
  orders: { set: 'x_orders', columns: ['x_name'], xml: fetchOf('x_order', named) },
};
/** Permission A on x_order (Contact scope, `rights`) and B on x_line (Parent scope through A). O1 is the visitor's. */
const orderLines = (rights, { lineRights = ['read'], order = {}, more = {} } = {}) => ({
  mappings: {
    contact,
    x_order: table(
      'x_order',
      { x_visitor: lookup('contact') },
      { relationships: { x_Visitor: { entity: 'contact', from: 'x_visitor', to: 'contactid', many: false } } },
    ),
    x_line: table('x_line', { x_order: lookup('x_order') }, { relationships: { x_Order: lineToOrder } }),
    ...more.mappings,
  },
  tables: {
    contact: [{ contactid: CONTACT, fullname: 'Lead' }],
    x_order: [
      { x_orderid: O1, x_name: 'O1', x_visitor: CONTACT },
      { x_orderid: O2, x_name: 'O2' },
    ],
    x_line: [
      { x_lineid: L1, x_name: 'L1', x_order: O1 },
      { x_lineid: L2, x_name: 'L2', x_order: O2 },
    ],
    ...more.tables,
  },
  permissions: [
    permission('x_order', 'contact', rights, { field: 'x_visitor', ...order }),
    permission('x_line', 'parent', lineRights, { parentPermissionId: 'on-x_order', relationship: lineToOrder }),
    ...(more.permissions ?? []),
  ],
});
// The recorded site words its refusals this way and accepts an order without a contact.
const RECORDED_SITE = { contactScopeUnboundCreate: 'admit' };
const CLASSIC = { tablePermissionQueryPipeline: 'native-classic', odataPermissionQueryPipeline: 'native-classic' };
const unreadable = (name) => [403, '90040120', `You don't have permission to read the ${name} table.`];
const notUpdatable = [403, '90040102', 'You don’t have permission to update x_order table.'];
const notCreatable = [403, '90040103', 'You don’t have permission to create records for x_order table.'];
const notAssociable = [
  403,
  '90040106',
  'You don’t have permission to associate or disassociate table contact to x_order',
];

const parentFilter = (alias) =>
  '<filter type="and"><filter type="or" hint="union">' +
  `<condition entityname="${alias}" attribute="x_visitor" operator="eq" value="VISITOR" /></filter></filter>`;
const parentLink = (alias) =>
  `<link-entity name="x_order" from="x_orderid" to="x_order" alias="${alias}" link-type="outer" />`;
// The permission on the order that grants Read, as the portal writes it into the author's own join.
const orderFilter =
  '<filter type="and"><filter type="or"><link-entity name="contact" from="contactid" to="x_visitor" link-type="any">' +
  '<filter><condition attribute="contactid" operator="eq" value="VISITOR" /></filter></link-entity></filter></filter>';
const executedLines = (own, alias) =>
  '<fetch mapping="logical" count="5000" page="1" distinct="true"><entity name="x_line"><attribute name="x_name" />' +
  `<order attribute="x_name" />${parentFilter(alias)}${own}${parentLink(alias)}</entity></fetch>`;

for (const [pipeline, settings] of Object.entries({ default: {}, 'native-classic': CLASSIC }))
  for (const [state, rights] of Object.entries({
    'Write only': ['update'],
    'Write and Read': ['update', 'read'],
    'Create only': ['create'],
    nothing: [],
  }))
    test(`a Parent scope reads through a parent permission with ${state} (${pipeline} pipeline)`, async (t) => {
      const readable = rights.includes('read');
      const site = await start(t, {
        initial: orderLines(rights),
        queries: lineQueries,
        pages: {
          entities:
            `{{ entities['x_line']['${L1}'].x_name }}|{{ entities['x_line']['${L1}'].x_order.name }}|` +
            `{{ entities['x_line']['${L2}'].x_name }}|{{ entities['x_order']['${O1}'].x_name }}`,
        },
        observed: { ...RECORDED_SITE, ...settings },
      });
      const ifReadable = (rows) => (readable ? rows : unreadable('x_order'));

      // The lines, in every state.
      assert.deepEqual(await site.read('x_lines?$select=x_name'), ['L1']);
      assert.deepEqual(await site.fetchApi('lines'), ['L1']);
      assert.deepEqual(await site.liquid('lines'), ['L1']);
      assert.equal(await site.executed('lines'), executedLines('', 'generated_alias_x_order_0'));
      assert.equal(await site.read(`x_lines(${L1})?$select=x_name`), 'L1');
      assert.deepEqual(await site.read(`x_lines(${L2})?$select=x_name`), unreadable('x_line'));

      // The orders, and the lines with their order. Only the Liquid join needs no Read on the order.
      assert.deepEqual(await site.read('x_orders?$select=x_name'), ifReadable(['O1']));
      assert.deepEqual(await site.read(`x_orders(${O1})?$select=x_name`), ifReadable('O1'));
      assert.deepEqual(await site.fetchApi('orders'), ifReadable(['O1']));
      assert.deepEqual(await site.read('x_lines?$select=x_name&$expand=x_Order($select=x_name)'), ifReadable(['L1']));
      assert.deepEqual(await site.fetchApi('joined'), ifReadable(['L1|O1']));
      assert.deepEqual(await site.liquid('joined'), ['L1|O1']);
      assert.equal(
        await site.executed('joined'),
        executedLines(
          '<link-entity name="x_order" from="x_orderid" to="x_order" alias="o"><attribute name="x_name" />' +
            `${readable ? orderFilter : ''}</link-entity>`,
          'generated_alias_x_order_1',
        ),
      );
      assert.deepEqual(await site.liquid('orders'), readable ? ['O1'] : []);
      if (!readable)
        assert.equal(
          await site.executed('orders'),
          '<fetch mapping="logical"><entity name="x_order"><attribute name="x_name" /><order attribute="x_name" /></entity></fetch>',
        );
      assert.equal(await site.page('entities'), readable ? 'L1|O1||O1' : 'L1|O1||');

      // Each write of the order asks its own right.
      const patch = (key) => site.write('PATCH', `x_orders(${key})`, { x_name: 'Changed' });
      assert.deepEqual(await patch(O1), rights.includes('update') ? 204 : notUpdatable);
      assert.deepEqual(await patch(O2), notUpdatable);
      const creates = rights.includes('create');
      assert.deepEqual(await site.write('POST', 'x_orders', { x_name: 'New' }), creates ? 204 : notCreatable);
      assert.deepEqual(
        await site.write('POST', 'x_orders', { x_name: 'New', 'x_Visitor@odata.bind': `/contacts(${CONTACT})` }),
        creates ? notAssociable : notCreatable,
      );
    });

test('an order bound to a contact without Append To is refused in the same words by both association checks', async (t) => {
  for (const associationPermissions of ['enforce', 'compatibility']) {
    const site = await start(t, { initial: orderLines(['create', 'append', 'appendTo']), associationPermissions });
    const order = { x_name: 'New', 'x_Visitor@odata.bind': `/contacts(${CONTACT})` };
    assert.deepEqual(await site.write('POST', 'x_orders', order), notAssociable, associationPermissions);
    assert.equal(site.app.store.tableRows('x_order').length, 2);
  }
});

test('the fields setting must name the lookup property that $select reads', async (t) => {
  const refused = [403, '90040101', 'Attribute _x_order_value in table x_line is not enabled for Web Api.'];
  for (const [listed, answer] of [
    ['x_name,x_order', refused],
    ['x_name,x_order,_x_order_value', [O1]],
  ]) {
    const site = await start(t, { initial: orderLines([]), fields: { x_line: listed } });
    assert.deepEqual(await site.read('x_lines?$select=_x_order_value', ['_x_order_value']), answer, listed);
  }
});

// @test-kind security+observation: the scope, the role and the state of a parent permission without Read still decide which child rows a visitor sees; a row of another visitor's parent, or of none, stays hidden in every lane; a parent table that the visitor may not read is not filtered where Liquid joins it (recorded 2026-12-23, two runs, replayed by portal-dataverse-query/upstream-scoped-joins noread)
test('a parent permission without Read still hides the rows outside its scope', async (t) => {
  const x_second = lookup('x_order');
  const stray = { x_lineid: id(6, 3), x_name: 'L3' };
  const states = {
    'in scope': { order: {}, seen: ['L1'] },
    'another role': { order: { roles: ['Auditor'] }, seen: [] },
    // A disabled parent permission disables the child permission with it.
    disabled: { order: { enabled: false }, seen: [], refused: unreadable('x_line') },
  };
  for (const rights of [[], ['update', 'create', 'delete', 'append', 'appendTo']])
    for (const [state, { order, seen, refused }] of Object.entries(states)) {
      const label = `${state}, parent rights: ${rights.join(', ') || 'none'}`;
      const initial = orderLines(rights, { order });
      initial.mappings.x_line.fields.x_second = x_second;
      // L1 also names an order of somebody else. The hosted site shows it where Liquid joins a table without Read.
      initial.tables.x_line[0].x_second = O2;
      initial.tables.x_line.push(stray);
      const second = joinOrder.replace('to="x_order"', 'to="x_second"');
      const site = await start(t, {
        initial,
        queries: {
          ...lineQueries,
          second: { ...lineQueries.joined, xml: fetchOf('x_line', named + second) },
          secondOuter: {
            ...lineQueries.joined,
            xml: fetchOf('x_line', named + second.replace('alias="o"', 'alias="o" link-type="outer"')),
          },
        },
        pages: {
          // One render shares the rows it read: the join must not open the orders to the queries beside it.
          shared: ['orders', 'joined', 'orders']
            .map((name) => `{% fetchxml q %}${lineQueries[name].xml}{% endfetchxml %}{{ q.results.entities.size }};`)
            .join(''),
          line: `{{ entities['x_line']['${L2}'].x_name }}{{ entities['x_line']['${stray.x_lineid}'].x_name }}`,
        },
      });
      assert.deepEqual(await site.read('x_lines?$select=x_name'), refused ?? seen, label);
      assert.deepEqual(await site.read("x_lines?$select=x_name&$filter=x_name eq 'L2'"), refused ?? [], label);
      if (!refused) assert.equal(await site.count('x_lines?$select=x_name&$count=true'), seen.length, label);
      assert.deepEqual(await site.fetchApi('lines'), refused ?? seen, label);
      assert.deepEqual(await site.liquid('lines'), seen, label);
      for (const key of [L2, stray.x_lineid])
        assert.deepEqual(await site.read(`x_lines(${key})?$select=x_name`), unreadable('x_line'), label);
      assert.equal(await site.page('line'), '', label);
      assert.deepEqual(await site.liquid('joined'), seen.length ? ['L1|O1'] : [], label);
      assert.deepEqual(await site.liquid('second'), seen.length ? ['L1|O2'] : [], label);
      assert.deepEqual(await site.liquid('secondOuter'), seen.length ? ['L1|O2'] : [], label);
      assert.equal(await site.page('shared'), `0;${seen.length};0;`, label);
      assert.deepEqual(await site.read('x_lines?$select=x_name', ['x_name'], {}), unreadable('x_line'), label);
    }
});

// @test-kind security+observation: online-behaviour-parity list-bi-noread (2026-12-25, two runs) and list-x-rights 4 (2026-12-24): a write, a delete and an association of the visitor's child row do without Read on a parent permission with every other right. Not recorded with fewer rights: refused, and nothing changes
test('writes through a Parent scope need Read or every other right on the parent permission', async (t) => {
  const all = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
  for (const [rights, allowed] of [
    [[], false],
    [['update'], false],
    [all.filter((right) => right !== 'read' && right !== 'delete'), false],
    [all.filter((right) => right !== 'read'), true],
    [all, true],
  ]) {
    const site = await start(t, { initial: orderLines(rights, { lineRights: all }) });
    const rows = () =>
      site.app.store.tableRows('x_line').map(({ x_name, x_order }) => [x_name, x_order?.id ?? x_order]);
    const before = rows();
    const bind = { 'x_Order@odata.bind': `/x_orders(${O1})` };
    for (const [method, route, body, code] of [
      ['PATCH', `x_lines(${L1})`, { x_name: 'Changed' }, '90040102'],
      ['PATCH', `x_lines(${L1})`, bind, '90040102'],
      ['POST', 'x_lines', { x_name: 'New', ...bind }, '90040103'],
      ['DELETE', `x_lines(${L1})`, undefined, '90040104'],
    ]) {
      const answer = await site.write(method, route, body);
      if (allowed) assert.equal(answer, 204, `${method} ${route}`);
      else assert.deepEqual(answer.slice(0, 2), [403, code], `${method} ${route}, parent rights: ${rights}`);
    }
    if (!allowed) assert.deepEqual(rows(), before);
    // The other visitor's line is out of scope whatever the rights are.
    assert.equal((await site.write('DELETE', `x_lines(${L2})`))[0], 403);
  }
});

// @test-kind security+observation: online-behaviour-parity list-bk-enhancedread (2026-12-26, two runs): with enhanced authorization a signed-in visitor reads the rows below a Contact permission without Read too; a Global one with fewer rights and a visitor who is not signed in are not recorded and stay closed, and a blocked anonymous visitor reads nothing
test('enhanced authorization and blocked anonymous access keep their rule for the parent permission', async (t) => {
  const { app } = await start(t, { initial: orderLines(['update']) });
  const { store } = app;
  const visitor = { contactId: CONTACT, roles: ['Lead'] };
  const names = (identity) => store.rows('x_line', identity).map((row) => row.x_name);
  assert.deepEqual(names(visitor), ['L1']);
  const { portalAuthorization } = store;
  store.portalAuthorization = { describe: () => ({ model: 'enhanced' }), filterRules: (granted) => granted };
  assert.deepEqual(names(visitor), ['L1']);
  await store.transact(() => {
    store.state.permissions[0].scope = 'global';
  });
  assert.deepEqual([names(visitor), names({})], [[], []]);
  store.portalAuthorization = portalAuthorization;
  await store.transact(() => {
    for (const rule of store.state.permissions) rule.roles = [];
  });
  // Only a signed-in visitor was recorded without that Read.
  assert.deepEqual(names({}), []);
  await store.transact(() => {
    store.state.permissions[0].operations = ['read'];
  });
  assert.deepEqual(names({}), ['L1', 'L2']);
  store.setObserved({ ...store.observed, anonymousDataAccess: 'blocked' });
  assert.deepEqual(names({}), []);
});

const toLine = { entity: 'x_line', from: 'x_line', to: 'x_lineid', many: false };
const noteEdges = { entity: 'x_note_line', from: 'x_noteid', to: 'x_lineid' };
const throughEdges = { entity: 'x_line', from: 'x_noteid', to: 'x_lineid', many: true, intersect: noteEdges };
/** Permission C on x_note (Parent scope through B on x_line), above it `line` in place of B. N1 leads to L1, N2 to L2. */
function notesBelowLines(orderRights, lineRights, relationship, line) {
  const note = (n, x_line) => ({ x_noteid: id(7, n), x_name: `N${n}`, x_line });
  const edge = (n, x_lineid) => ({ x_note_lineid: id(8, n), x_noteid: id(7, n), x_lineid });
  const initial = orderLines(orderRights, {
    lineRights,
    more: {
      mappings: {
        x_note: table('x_note', { x_line: lookup('x_line') }, { relationships: { x_note_line: throughEdges } }),
        x_note_line: { entitySet: 'x_note_lineset', idColumn: 'x_note_lineid', intersect: true, fields: {} },
      },
      tables: { x_note: [note(1, L1), note(2, L2)], x_note_line: [edge(1, L1), edge(2, L2)] },
      permissions: [permission('x_note', 'parent', ['read'], { parentPermissionId: 'on-x_line', relationship })],
    },
  });
  if (line) {
    initial.mappings.x_line.fields.x_visitor = lookup('contact');
    initial.tables.x_line[0].x_visitor = CONTACT;
    initial.permissions[1] = line;
  }
  return initial;
}
const noteQueries = {
  ...lineQueries,
  notes: { set: 'x_notes', columns: ['x_name'], xml: fetchOf('x_note', named) },
  joined: {
    set: 'x_notes',
    columns: ['x_name', 'o.x_name'],
    xml: fetchOf('x_note', `${named}<link-entity name="x_line" from="x_lineid" to="x_line">${joinOrder}</link-entity>`),
  },
};

// @test-kind security+observation: online-behaviour-parity list-x-rights 5 (2026-12-24) and list-bi-noread (2026-12-25), two runs: in a chain of three from a Contact permission, Read may be missing on the root, on the middle or on both, for reads and writes; the root's scope still decides
test('a chain of lookups needs Read or every other right on each parent permission', async (t) => {
  const all = ['read', ...WITHOUT_READ];
  for (const [orderRights, lineRights, allowed] of [
    [all, all, true],
    [WITHOUT_READ, all, true],
    [all, WITHOUT_READ, true],
    [WITHOUT_READ, WITHOUT_READ, true],
    [['update'], all, false],
    [all, ['update'], false],
  ]) {
    const label = `rights on the order: ${orderRights}, on the line: ${lineRights}`;
    const initial = notesBelowLines(orderRights, lineRights, toLine);
    initial.permissions.at(-1).operations = all;
    initial.mappings.x_note.relationships.x_Line = toLine;
    const site = await start(t, { initial, queries: noteQueries });
    const seen = allowed ? ['N1'] : [];
    assert.deepEqual(await site.read('x_notes?$select=x_name'), seen, label);
    assert.deepEqual(await site.fetchApi('notes'), seen, label);
    assert.deepEqual(await site.liquid('notes'), seen, label);
    for (const [set, rights] of [
      ['x_order', orderRights],
      ['x_line', lineRights],
    ])
      if (!rights.includes('read'))
        assert.deepEqual(await site.read(`${set}s?$select=x_name`), unreadable(set), `${label}: ${set} stays closed`);
    const rows = () => site.app.store.tableRows('x_note').map((row) => row.x_name);
    const [own, foreign] = [1, 2].map((n) => `x_notes(${id(7, n)})`);
    for (const [method, value] of [['PATCH', { x_name: 'Changed' }], ['DELETE']])
      assert.equal((await site.write(method, foreign, value))[0], 403, `${label}: ${method} of another visitor's`);
    const create = { x_name: 'New', 'x_Line@odata.bind': `/x_lines(${L1})` };
    for (const [method, route, value, after] of [
      ['PATCH', own, { x_name: 'Changed' }, ['Changed', 'N2']],
      ['POST', 'x_notes', create, ['Changed', 'N2', 'New']],
      ['DELETE', own, undefined, ['N2', 'New']],
    ]) {
      const answer = await site.write(method, route, value);
      if (allowed) assert.equal(answer, 204, `${label}: ${method} ${JSON.stringify(answer)}`);
      else assert.equal(answer[0], 403, `${label}: ${method}`);
      assert.deepEqual(rows(), allowed ? after : ['N1', 'N2'], `${label}: ${method}`);
    }
  }
});

// @test-kind security+unproven: with fewer rights than every one but Read, a longer chain needs Read at each step, and a many-to-many step always
test('a chain with fewer rights and a many-to-many step need Read on every parent permission', async (t) => {
  const contactLine = (rights) => permission('x_line', 'contact', rights, { field: 'x_visitor' });
  for (const [kind, relationship, line, shown] of [
    ['a chain of lookups', toLine, null, false],
    ['a chain through a many-to-many step', throughEdges, null, false],
    ['one many-to-many step to a Contact permission', throughEdges, contactLine, false],
    ['one lookup to a Contact permission', toLine, contactLine, true],
  ])
    for (const [orderRights, lineRights] of [
      [['read'], ['read']],
      ...(line ? [] : [[['update'], ['read']]]),
      [['read'], ['update']],
    ]) {
      const complete = orderRights.includes('read') && lineRights.includes('read');
      const label = `${kind}, rights on the order: ${orderRights}, on the line: ${lineRights}`;
      const site = await start(t, {
        initial: notesBelowLines(orderRights, lineRights, relationship, line?.(lineRights)),
        queries: noteQueries,
      });
      const seen = complete || shown;
      assert.deepEqual(await site.read('x_notes?$select=x_name'), seen ? ['N1'] : [], label);
      assert.deepEqual(await site.fetchApi('notes'), seen ? ['N1'] : [], label);
      assert.deepEqual(await site.liquid('notes'), seen ? ['N1'] : [], label);
      assert.deepEqual(await site.read(`x_notes(${id(7, 2)})?$select=x_name`), unreadable('x_note'), label);
      if (!line) assert.deepEqual(await site.liquid('joined'), complete ? ['N1|O1'] : [], label);
    }
});

/** B on x_line below a permission of another scope: O1 is the visitor's order and that of the visitor's account. */
const ACCOUNT = id(3, 1);
const toPerson = { entity: 'contact', from: 'x_person', to: 'contactid', many: false };
const WITHOUT_READ = ['update', 'create', 'delete', 'append', 'appendTo'];
const higher = {
  Global: (rights) => permission('x_order', 'global', rights),
  Account: (rights) => permission('x_order', 'account', rights, { field: 'x_account' }),
  Self: (rights) => permission('contact', 'self', rights),
};
function linesBelow(root, { relationship = lineToOrder, lineRights = ['read'] } = {}) {
  const initial = orderLines([], { lineRights });
  initial.mappings.account = { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name', fields: {} };
  initial.tables.account = [{ accountid: ACCOUNT, name: 'Contoso' }];
  initial.tables.contact[0].parentcustomerid = { id: ACCOUNT, logicalName: 'account' };
  initial.mappings.x_order.fields.x_account = lookup('account');
  initial.tables.x_order[0].x_account = ACCOUNT;
  initial.mappings.x_line.fields.x_person = lookup('contact');
  initial.tables.x_line[0].x_person = CONTACT;
  // A line without an order.
  initial.tables.x_line.push({ x_lineid: id(6, 3), x_name: 'L3' });
  const [, line] = initial.permissions;
  initial.permissions = [root, { ...line, parentPermissionId: root.id, relationship }];
  return initial;
}

// @test-kind security+unproven: without Read on a parent permission only a chain of three permissions by lookups from a Contact one is recorded, so every other chain stays closed for reads, joins and writes
test('a chain of another shape needs Read on every parent permission', async (t) => {
  const all = ['read', ...WITHOUT_READ];
  const reversed = { entity: 'x_line_order', from: 'x_lineid', to: 'x_orderid' };
  const orderEdges = { entity: 'x_order', from: 'x_lineid', to: 'x_orderid', many: true, intersect: reversed };
  const below = (root, relationship) => (initial, rights) => {
    const from = linesBelow(root(rights.order), { relationship, lineRights: rights.line });
    initial.permissions.splice(0, 2, ...from.permissions);
    Object.assign(initial.mappings, { account: from.mappings.account, x_order: from.mappings.x_order });
    initial.mappings.x_line.fields = from.mappings.x_line.fields;
    for (const name of ['account', 'contact', 'x_order', 'x_line']) initial.tables[name] = from.tables[name];
  };
  const throughOrders = (initial) => {
    initial.mappings.x_line_order = {
      entitySet: 'x_line_orderset',
      idColumn: 'x_line_orderid',
      intersect: true,
      fields: {},
    };
    initial.tables.x_line_order = [{ x_line_orderid: id(9, 1), x_lineid: L1, x_orderid: O1 }];
    initial.permissions[1].relationship = orderEdges;
  };
  // A line below a line of the visitor.
  const withinLines = (initial, { order }) => {
    initial.mappings.x_line.fields = {
      ...initial.mappings.x_line.fields,
      x_above: lookup('x_line'),
      x_visitor: lookup('contact'),
    };
    const top = { x_lineid: id(6, 3), x_name: 'L3', x_visitor: CONTACT };
    initial.tables.x_line[0].x_above = top.x_lineid;
    initial.tables.x_line.push(top);
    initial.permissions[0] = permission('x_line', 'contact', order, { id: 'line-top', field: 'x_visitor' });
    Object.assign(initial.permissions[1], {
      parentPermissionId: 'line-top',
      relationship: { entity: 'x_line', from: 'x_above', to: 'x_lineid', many: false },
    });
  };
  // A table between the line and the order.
  const fourth = (initial, { part }) => {
    const toPart = { entity: 'x_part', from: 'x_part', to: 'x_partid', many: false };
    initial.mappings.x_part = table(
      'x_part',
      { x_order: lookup('x_order') },
      { relationships: { x_Order: lineToOrder } },
    );
    initial.tables.x_part = [O1, O2].map((x_order, index) => ({ x_partid: id(5, index + 1), x_name: 'P', x_order }));
    initial.mappings.x_line.fields.x_part = lookup('x_part');
    initial.tables.x_line.forEach((row, index) => (row.x_part = id(5, index + 1)));
    Object.assign(initial.permissions[1], { parentPermissionId: 'on-x_part', relationship: toPart });
    initial.permissions.push(
      permission('x_part', 'parent', part, { parentPermissionId: 'on-x_order', relationship: lineToOrder }),
    );
  };
  const TOO_LONG = [501, '9004010D', 'Common Data Service error occurred.'];
  for (const [kind, change, places, { relationship = toLine, own = ['N1'], listed = own } = {}] of [
    ['from a Global permission', below(higher.Global), ['order', 'line'], { own: ['N1', 'N2'] }],
    ['from an Account permission', below(higher.Account), ['order', 'line']],
    ['from a Self permission', below(higher.Self, toPerson), ['order', 'line']],
    ['with a many-to-many first step', () => {}, ['order', 'line'], { relationship: throughEdges }],
    ['with a many-to-many second step', throughOrders, ['order', 'line']],
    ['with a second step within one table', withinLines, ['order', 'line']],
    // Three lookups up to a Contact permission: Dataverse refuses the OData list and no other read (recorded 2026-12-31,
    // two runs, replay suite upstream-parent-path-lists).
    ['of four permissions', fourth, ['order', 'part', 'line'], { listed: TOO_LONG }],
  ])
    for (const missing of [[], ...places.map((place) => [place]), places]) {
      const label = `a chain ${kind}, no Read on: ${missing}`;
      const rights = Object.fromEntries(places.map((place) => [place, missing.includes(place) ? WITHOUT_READ : all]));
      const initial = notesBelowLines(rights.order, rights.line, relationship);
      initial.permissions.at(-1).operations = all;
      initial.mappings.x_note.relationships.x_Line = toLine;
      change(initial, rights);
      const site = await start(t, { initial, queries: noteQueries });
      const seen = missing.length ? [] : own;
      // The Contact lookup counts towards the limit too when only its permission lacks Read (one signed-in recording of
      // 2026-12-31, dataverse-parity.md "Long Parent paths in a Web API list"). The refused list shows no row.
      const refusedList = listed === TOO_LONG && String(missing) === 'order';
      const list = refusedList || !missing.length ? listed : [];
      assert.deepEqual(await site.read('x_notes?$select=x_name'), list, label);
      assert.deepEqual(await site.fetchApi('notes'), seen, label);
      assert.deepEqual(await site.liquid('notes'), seen, label);
      if (missing.length) assert.deepEqual(await site.liquid('joined'), [], label);
      const answer = await site.write('PATCH', `x_notes(${id(7, 1)})`, { x_name: 'Changed' });
      if (missing.length) assert.equal(answer[0], 403, label);
      else assert.equal(answer, 204, `${label}: ${JSON.stringify(answer)}`);
    }
});

// @test-kind security+observation: recorded 2026-12-24, two runs: a Global or Account permission with every right except Read lets a signed-in visitor read the rows one lookup below it, in its scope; the parent table stays closed
for (const [pipeline, settings] of Object.entries({ default: {}, 'native-classic': CLASSIC }))
  test(`a Global and an Account parent permission without Read show the rows in their scope (${pipeline})`, async (t) => {
    for (const [scope, rows] of Object.entries({ Global: ['L1', 'L2'], Account: ['L1'] }))
      for (const rights of [['read', ...WITHOUT_READ], WITHOUT_READ]) {
        const label = `${scope}, rights: ${rights}`;
        const site = await start(t, {
          initial: linesBelow(higher[scope](rights)),
          queries: lineQueries,
          observed: { ...RECORDED_SITE, ...settings },
        });
        assert.deepEqual(await site.read('x_lines?$select=x_name&$orderby=x_name&$count=true'), rows, label);
        assert.equal(await site.count('x_lines?$select=x_name&$orderby=x_name&$count=true'), rows.length, label);
        for (const [key, name] of [
          [L1, 'L1'],
          [L2, 'L2'],
        ])
          assert.deepEqual(
            await site.read(`x_lines(${key})?$select=x_name`),
            rows.includes(name) ? name : unreadable('x_line'),
            label,
          );
        assert.deepEqual(await site.fetchApi('lines'), rows, label);
        assert.deepEqual(await site.liquid('lines'), rows, label);
        const orders = scope === 'Global' ? ['O1', 'O2'] : ['O1'];
        assert.deepEqual(
          await site.read('x_orders?$select=x_name'),
          rights.includes('read') ? orders : unreadable('x_order'),
          label,
        );
      }
  });

// @test-kind observation: recorded 2026-12-24, two runs: a Global parent permission without any web role closes the child table, although the child permission has the visitor's role
test('a Global parent permission without a web role closes the child table', async (t) => {
  // The import switches a permission without a web role off.
  const root = permission('x_order', 'global', ['read', ...WITHOUT_READ], { enabled: false });
  const site = await start(t, {
    initial: linesBelow(root),
    queries: lineQueries,
    pages: { total: `{% fetchxml q %}${lineQueries.lines.xml}{% endfetchxml %}{{ q.results.total_record_count }}` },
    observed: RECORDED_SITE,
  });
  assert.deepEqual(await site.read('x_orders?$select=x_name'), unreadable('x_order'));
  assert.deepEqual(await site.read('x_lines?$select=x_name'), unreadable('x_line'));
  for (const key of [L1, L2]) assert.deepEqual(await site.read(`x_lines(${key})?$select=x_name`), unreadable('x_line'));
  assert.deepEqual(await site.liquid('lines'), []);
  assert.equal(await site.page('total'), '0');
});

// @test-kind security+unproven: a Self permission, a Global or Account one with fewer rights, and a visitor who is not signed in were not recorded without Read above a Parent scope, so they need Read there
test('a parent permission that is not recorded without Read needs it before its child rows are shown', async (t) => {
  const above = {
    Global: { rows: ['L1', 'L2'], without: [[], ['update']] },
    Account: { rows: ['L1'], without: [[], ['update']] },
    Self: { relationship: toPerson, rows: ['L1'], without: [WITHOUT_READ, []] },
    'Global, not signed in': { scope: 'Global', rows: ['L1', 'L2'], headers: {}, without: [WITHOUT_READ, []] },
  };
  for (const [name, { scope = name, relationship, rows, headers, without }] of Object.entries(above))
    for (const settings of [{}, CLASSIC])
      for (const rights of [['read'], ...without]) {
        const label = `${name}, ${settings === CLASSIC ? 'native-classic' : 'default'}, rights: ${rights}`;
        const initial = linesBelow(higher[scope](rights), { relationship });
        if (headers) for (const rule of initial.permissions) rule.roles = [];
        const { app, session } = await start(t, { initial, observed: { ...RECORDED_SITE, ...settings } });
        const names = async (route) => {
          const response = await fetch(`${app.url}/_api/${route}`, { headers: headers ?? session });
          const body = await response.json();
          return response.ok ? body.value.map((row) => row.x_name) : [response.status, body.error.code];
        };
        const expected = rights.includes('read') ? rows : [];
        // The native-classic OData list reports a path that it cannot follow.
        const list = settings === CLASSIC && !expected.length ? [501, 'NotImplemented'] : expected;
        assert.deepEqual(await names('x_lines?$select=x_name'), list, label);
        assert.deepEqual(await names(`x_lines?fetchXml=${encodeURIComponent(lineQueries.lines.xml)}`), expected, label);
      }
});

// @test-kind security: only reads were recorded below a Global or Account permission without Read, so a write of a child row still needs it there, also through the collection of the parent row
test('a write below a Global or Account parent permission still needs Read on it', async (t) => {
  const all = ['read', ...WITHOUT_READ];
  for (const scope of ['Global', 'Account'])
    for (const rights of [all, WITHOUT_READ]) {
      const initial = linesBelow(higher[scope](rights), { lineRights: all });
      initial.mappings.x_order.relationships.x_lines = {
        entity: 'x_line',
        from: 'x_orderid',
        to: 'x_order',
        many: true,
      };
      const site = await start(t, { initial });
      const label = `${scope}, rights: ${rights}`;
      const before = site.app.store.tableRows('x_line').length;
      for (const [method, route, body] of [
        ['PATCH', `x_lines(${L1})`, { x_name: 'Changed' }],
        ['POST', `x_orders(${O1})/x_lines`, { x_name: 'New' }],
        ['DELETE', `x_lines(${L1})`],
      ]) {
        const answer = await site.write(method, route, body);
        if (rights.includes('read')) assert.ok(answer < 300, `${method}, ${label}: ${answer}`);
        else assert.equal(answer[0], 403, `${method}, ${label}`);
      }
      if (!rights.includes('read')) assert.equal(site.app.store.tableRows('x_line').length, before, label);
    }
});

// @test-kind contract: the OData compiler and the calibration of its paths select a parent permission as the row checks do
test('the OData permission query passes through a parent permission without Read', () => {
  const identity = { contactId: CONTACT, roles: ['Lead'] };
  const xml = fetchOf('x_line', '<attribute name="x_name"/>');
  for (const rights of [['read'], []]) {
    const { mappings, permissions } = orderLines(rights);
    const query = compileODataPermissionQuery(xml, { permissions, identity, mappings });
    assert.match(query.xml, /<link-entity name="x_order" to="x_order" from="x_orderid" link-type="any">/);
    const { paths } = odataPermissionPathFeatures({ table: 'x_line', permissions, identity });
    assert.deepEqual([paths[0].unresolved, paths[0].terminalScope], [false, 'contact']);
    const foreign = permissions.map((grant) => (grant.entity === 'x_order' ? { ...grant, roles: ['Auditor'] } : grant));
    assert.throws(() => compileODataPermissionQuery(xml, { permissions: foreign, identity, mappings }), {
      code: 'ODataPermissionQueryUnsupported',
    });
  }
});
