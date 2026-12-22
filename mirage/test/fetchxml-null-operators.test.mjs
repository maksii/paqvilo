// @test-kind observation: recorded live 2026-12-22, two identical runs, on a text column: Liquid fetchxml, the portal Web API, the Dataverse Web API and plug-in FetchExpression and QueryExpression answers of the seven negated operators over a named and an unnamed row, and conditions on a column hidden by column security
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { toFetchXml } from '../lib/dataverse-soap-query.mjs';
import { odataToSdkQuery } from '../lib/plugin-query.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ADMIN, CUST, readFixture } from './read-projection-fixture.mjs';
import { accessToken, inventedSecret } from './support/signed-in-dataverse.mjs';

const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NAMED = 'named';
const BOTH = 'named,unnamed';
const compared = (column, operator, value) =>
  `<condition attribute="${column}" operator="${operator}" value="${value}"/>`;
const listed = (column, value) =>
  `<condition attribute="${column}" operator="not-in"><value>${value}</value></condition>`;
// [FetchXML condition, SDK operator, SDK value, codes of the rows it returns]
const NEGATED = [
  [compared('x_name', 'not-like', 'zzz'), 'NotLike', 'zzz', BOTH],
  [compared('x_name', 'not-like', '%zzz%'), 'NotLike', '%zzz%', BOTH],
  [compared('x_name', 'not-begin-with', 'zzz'), 'DoesNotBeginWith', 'zzz', BOTH],
  [compared('x_name', 'not-end-with', 'zzz'), 'DoesNotEndWith', 'zzz', BOTH],
  [listed('x_name', 'zzz'), 'NotIn', 'zzz', BOTH],
  [compared('x_name', 'ne', 'zzz'), 'NotEqual', 'zzz', BOTH],
  [compared('x_name', 'neq', 'zzz'), 'NotEqual', 'zzz', BOTH],
  [compared('x_name', 'ne', 'Alpha'), 'NotEqual', 'Alpha', 'unnamed'],
  [compared('x_name', 'eq', 'Alpha'), 'Equal', 'Alpha', NAMED],
];
const query = (filter, type = 'and') =>
  `<fetch><entity name="x_order"><attribute name="x_code"/><order attribute="x_code"/><filter type="${type}">${filter}</filter></entity></fetch>`;
const text = { dataverseType: 'nvarchar' };
const mapping = (secured = {}) => ({
  logicalName: 'x_order',
  entitySet: 'x_orders',
  idColumn: 'x_orderid',
  fields: { x_name: text, x_code: text, ...secured },
});
const rows = [
  { x_orderid: id(1), x_name: 'Alpha', x_code: 'named' },
  { x_orderid: id(2), x_name: null, x_code: 'unnamed' },
];
const codes = (list) => list.map((row) => row.x_code).join(',');

async function portal(
  t,
  {
    conditions = NEGATED.map(([filter]) => filter),
    blocks,
    files: extra = {},
    fields,
    data = rows,
    dataverse,
    mappings = {},
    tables = {},
  } = {},
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'fetch-null-operators-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  const setting = (name, value) => `- adx_name: ${name}\n  adx_value: "${value}"`;
  const parts =
    blocks ??
    conditions.map(
      (filter) =>
        `{% fetchxml q %}${query(filter)}{% endfetchxml %}{% for e in q.results.entities %}{{ e.x_code }},{% endfor %}|`,
    );
  const files = {
    'website.yml': `adx_websiteid: ${id(9)}\nadx_name: Contoso`,
    'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
    'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
    'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'home.webtemplate.source.html': `<main>${parts.join('')}</main>`,
    'sitesetting.yml': [
      setting('Webapi/x_order/enabled', 'true'),
      setting('Webapi/x_order/fields', 'x_orderid,x_name,x_code,x_secret'),
      setting('Webapi/x_line/enabled', 'true'),
      setting('Webapi/x_line/fields', 'x_lineid,x_code,x_ref,x_note,_x_order_value'),
    ].join('\n'),
    ...extra,
  };
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(sourceDir, file), content);
  const app = await createSimulator({
    sourceDir,
    watch: false,
    projectRoot: root,
    ...(dataverse ? { dataverse } : {}),
    initial: {
      mappings: { x_order: mapping(fields), ...mappings },
      tables: { x_order: structuredClone(data), ...structuredClone(tables) },
      permissions: [...new Set(['x_order', ...Object.keys(mappings)])].map((entity) => ({
        id: `read-${entity}`,
        entity,
        scope: 'global',
        roles: ['Reader'],
        operations: ['read'],
      })),
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured' },
    },
  });
  owned.add(() => app.close());
  const headers = signInHeaders(app, id(8), { roles: ['Reader'] });
  const page = async () =>
    /<main>([^]*?)<\/main>/
      .exec(await (await fetch(`${app.url}/`, { headers })).text())[1]
      .split('|')
      .slice(0, -1)
      .map((item) => item.replace(/,$/, ''));
  const api = async (filter) => {
    const response = await fetch(`${app.url}/_api/x_orders?fetchXml=${encodeURIComponent(query(filter))}`, { headers });
    assert.equal(response.status, 200, filter);
    return codes((await response.json()).value);
  };
  return { app, page, api, headers };
}

test('the negated operators take a row without a value in Liquid and the portal Web API', async (t) => {
  const { page, api } = await portal(t);
  assert.deepEqual(
    await page(),
    NEGATED.map((item) => item[3]),
  );
  for (const [filter, , , expected] of NEGATED) assert.equal(await api(filter), expected, filter);
});

// The Dataverse Web API and the plug-in service of one organization, as an application user.
async function organization(t, { fields, data = rows } = {}) {
  const f = await readFixture(t, { mappings: { x_order: mapping(fields) }, tables: { x_order: data } });
  const users = f.store.state.tables.systemuser;
  const service = (as, message) => {
    const user = users.find((row) => String(row.applicationid ?? '').toLowerCase() === as);
    const profile = {
      userId: user.systemuserid,
      evidence: 'Invented fixture',
      grants: [{ entity: 'x_order', operations: ['read'] }],
    };
    return dispatchSdkCall({ store: f.store, profile, message: { userId: user.systemuserid, ...message } });
  };
  const sdk = (as, value) =>
    service(as, { method: 'RetrieveMultiple', arguments: [value] })
      .entities.map((entity) => entity.attributes.x_code)
      .join(',');
  return {
    ...f,
    webApi: async (as, xml) => {
      const response = await f.request('GET', `/x_orders?fetchXml=${encodeURIComponent(xml)}`, undefined, {}, as);
      return codes((await f.json(response, 200)).value);
    },
    fetchExpression: (as, xml) => sdk(as, { $type: 'FetchExpression', query: xml }),
    queryExpression: (as, conditions, operatorName = 'And') =>
      sdk(as, {
        $type: 'QueryExpression',
        entityName: 'x_order',
        columnSet: { allColumns: false, columns: ['x_code'] },
        criteria: { operatorName, conditions, filters: [] },
        orders: [{ attributeName: 'x_code', orderType: 0 }],
        linkEntities: [],
      }),
  };
}

test('the negated operators take a row without a value in the Dataverse Web API and plug-in queries', async (t) => {
  const org = await organization(t);
  for (const [filter, operatorName, value, expected] of NEGATED) {
    assert.equal(await org.webApi(ADMIN, query(filter)), expected, filter);
    assert.equal(org.fetchExpression(ADMIN, query(filter)), expected, filter);
    const condition = { attributeName: 'x_name', operatorName, values: [value] };
    assert.equal(org.queryExpression(ADMIN, [condition]), expected, operatorName);
  }
});

const DENIED = 'Unknown Condition Operator: DoesNotContain';
test('DoesNotContain in a QueryExpression is an unknown operator', async (t) => {
  const org = await organization(t);
  const refused = (error) =>
    error.status === 400 && error.details?.innerCode === '0x80041120' && error.message === DENIED;
  const condition = { attributeName: 'x_name', operatorName: 'DoesNotContain', values: ['zzz'] };
  assert.throws(() => org.queryExpression(ADMIN, [condition]), refused);
  const conditions = [{ attributeName: 'x_name', operator: 'DoesNotContain', values: ['zzz'] }];
  assert.throws(() => toFetchXml({ entityName: 'x_order', criteria: { conditions } }), refused);
});

const SECURED = { x_secret: { ...text, columnMetadata: { isSecured: true } } };
const secretRows = [
  { ...rows[0], x_secret: 'Alpha' },
  { ...rows[1], x_secret: null },
];
test('a condition on a column hidden by column security matches no row, and another branch of an or filter still does', async (t) => {
  const org = await organization(t, { fields: SECURED, data: secretRows });
  const onSecret = NEGATED.map(([filter, ...rest]) => [filter.replace('x_name', 'x_secret'), ...rest]);
  onSecret.push(
    ['<condition attribute="x_secret" operator="null"/>', 'Null', undefined, 'unnamed'],
    ['<condition attribute="x_secret" operator="not-null"/>', 'NotNull', undefined, NAMED],
  );
  for (const [filter, operatorName, value, readable] of onSecret) {
    const conditions = [{ attributeName: 'x_secret', operatorName, values: value === undefined ? [] : [value] }];
    for (const [caller, expected] of [
      [CUST, ''],
      // A caller that column security does not restrict gets the rows of an ordinary column.
      [ADMIN, readable],
    ]) {
      assert.equal(await org.webApi(caller, query(filter)), expected, filter);
      assert.equal(org.fetchExpression(caller, query(filter)), expected, filter);
      assert.equal(org.queryExpression(caller, conditions), expected, operatorName);
    }
  }
  assert.equal(await org.webApi(CUST, query('')), BOTH, 'the rows themselves are read');
  const either = compared('x_code', 'eq', 'named') + '<condition attribute="x_secret" operator="null"/>';
  assert.equal(await org.webApi(CUST, query(either, 'or')), NAMED);
  assert.equal(org.fetchExpression(CUST, query(either, 'or')), NAMED);
  const conditions = [
    { attributeName: 'x_code', operatorName: 'Equal', values: ['named'] },
    { attributeName: 'x_secret', operatorName: 'Null', values: [] },
  ];
  assert.equal(org.queryExpression(CUST, conditions, 'Or'), NAMED);
});

test('$filter of the direct Web API on a column hidden by column security matches no row, and $orderby ignores the column', async (t) => {
  const data = [...secretRows, { x_orderid: id(3), x_name: 'Beta', x_code: 'last', x_secret: 'Aaa' }];
  const { request, json } = await organization(t, { fields: SECURED, data });
  const read = async (caller, options) =>
    codes((await json(await request('GET', `/x_orders?${options}`, undefined, {}, caller), 200)).value);
  const filtered = (caller, filter) => read(caller, `$orderby=x_code&$filter=${encodeURIComponent(filter)}`);
  for (const [filter, readable] of [
    ['x_secret eq null', 'unnamed'],
    ['x_secret ne null', 'last,named'],
    ["x_secret ne 'Alpha'", 'last,unnamed'],
    ["x_secret eq 'Alpha'", NAMED],
    ["contains(x_secret,'Alph')", NAMED],
    ["not contains(x_secret,'Alph')", 'last,unnamed'],
  ]) {
    assert.equal(await filtered(CUST, filter), '', filter);
    assert.equal(await filtered(ADMIN, filter), readable, filter);
  }
  assert.equal(await filtered(CUST, "x_code eq 'named' or x_secret eq null"), NAMED);
  assert.equal(await read(CUST, '$orderby=x_secret desc,x_code'), 'last,named,unnamed');
  assert.equal(await read(ADMIN, '$orderby=x_secret desc,x_code'), 'named,last,unnamed');
  assert.equal(await read(CUST, '$orderby=x_secret,x_code desc'), 'unnamed,named,last');
  assert.equal(await read(ADMIN, '$orderby=x_secret,x_code desc'), 'unnamed,last,named');
});

// @test-kind security: only $filter and $orderby of the table itself were recorded; the other query options must not tell more about a hidden column
test('$expand options, lambda filters and $apply of the direct Web API find no row by a hidden column', async (t) => {
  const parent = { entity: 'x_order', from: 'x_parent', to: 'x_orderid', many: false };
  const children = { entity: 'x_order', from: 'x_orderid', to: 'x_parent', many: true };
  const reference = { id: id(1), logical_name: 'x_order' };
  const f = await readFixture(t, {
    mappings: {
      x_order: {
        ...mapping({ ...SECURED, x_parent: { dataverseType: 'lookup', targets: ['x_order'] } }),
        relationships: { x_parent: parent, x_children: children },
      },
    },
    tables: { x_order: secretRows.map((row, index) => (index ? { ...row, x_parent: reference } : row)) },
  });
  const read = async (caller, options) =>
    (await f.json(await f.request('GET', `/x_orders?${options}`, undefined, {}, caller), 200)).value;
  for (const filter of ['x_secret eq null', "x_secret ne 'zzz'", "not contains(x_secret,'zzz')"]) {
    const encoded = encodeURIComponent(filter);
    const expanded = `$filter=x_code eq 'named'&$expand=x_children($select=x_code;$filter=${encoded})`;
    const lambda = `$filter=${encodeURIComponent(`x_children/any(c:${filter.replace('x_secret', 'c/x_secret')})`)}`;
    const applied = `$apply=filter(${encoded})/aggregate($count as total)`;
    for (const [caller, inner, outer] of [
      [CUST, '', ''],
      [ADMIN, 'unnamed', NAMED],
    ]) {
      const [row] = await read(caller, expanded);
      assert.equal(codes(row.x_children), inner, filter);
      assert.equal(codes(await read(caller, lambda)), outer, filter);
    }
    assert.equal((await read(CUST, applied))[0].total, 0, filter);
    assert.ok((await read(ADMIN, applied))[0].total > 0, filter);
  }
});

test('a portal visitor without a profile reads a secured column under the default authorization model', async (t) => {
  const conditions = [
    ...NEGATED.map(([filter]) => filter.replace('x_name', 'x_secret')),
    '<condition attribute="x_secret" operator="null"/>',
    '<condition attribute="x_secret" operator="not-null"/>',
  ];
  const expected = [...NEGATED.map((item) => item[3]), 'unnamed', NAMED];
  const { app, page, api } = await portal(t, { conditions, fields: SECURED, data: secretRows });
  assert.deepEqual(await page(), expected);
  for (const [index, filter] of conditions.entries()) assert.equal(await api(filter), expected[index], filter);
  const headers = signInHeaders(app, id(8), { roles: ['Reader'] });
  const read = await fetch(`${app.url}/_api/x_orders?$select=x_code,x_secret&$orderby=x_code`, { headers });
  assert.deepEqual(
    (await read.json()).value.map((row) => row.x_secret),
    ['Alpha', null],
  );
});

const ENHANCED = {
  'website.yml': `adx_websiteid: ${id(9)}\nadx_name: Contoso\nadx_enhancedauthorization: 3`,
  'webrole.yml': `- adx_webroleid: ${id(7)}\n  adx_name: Reader`,
};

// @test-kind security: no portal read of a hidden column was recorded; a visitor follows the rule recorded for Dataverse callers, which tells the visitor nothing about the column
test('a condition of a visitor under enhanced authorization on a hidden column matches no row, and a direct caller who may read it gets the stored values', async (t) => {
  const APP = id(90);
  const variable = `PAQ_NULL_OPERATORS_${process.pid}`;
  inventedSecret(t, variable);
  const conditions = [
    ...NEGATED.map(([filter]) => filter.replace('x_name', 'x_secret')),
    '<condition attribute="x_secret" operator="null"/>',
    '<condition attribute="x_secret" operator="not-null"/>',
  ];
  const { app, page, api } = await portal(t, {
    conditions,
    fields: SECURED,
    data: secretRows,
    files: ENHANCED,
    dataverse: {
      enabled: true,
      port: 0,
      tls: false,
      tds: { enabled: false },
      applications: [
        { appId: APP, displayName: 'Contoso', secretEnvironmentVariable: variable, roles: ['System Customizer'] },
      ],
    },
  });
  assert.deepEqual(
    await page(),
    conditions.map(() => ''),
  );
  for (const filter of conditions) assert.equal(await api(filter), '', filter);
  assert.equal(await api(''), BOTH, 'the rows themselves are read');

  await app.store.transact(() => {
    const { tables } = app.store.state;
    const user = tables.systemuser.find((row) => String(row.applicationid ?? '').toLowerCase() === APP);
    (tables.fieldsecurityprofile ??= []).push({ fieldsecurityprofileid: id(71), name: 'Contoso readers' });
    (tables.systemuserprofiles ??= []).push({
      systemuserprofileid: id(72),
      systemuserid: { id: user.systemuserid },
      fieldsecurityprofileid: { id: id(71) },
    });
    (tables.fieldpermission ??= []).push({
      fieldpermissionid: id(73),
      fieldsecurityprofileid: { id: id(71) },
      entityname: 'x_order',
      attributelogicalname: 'x_secret',
      canread: 4,
      cancreate: 0,
      canupdate: 0,
    });
  });
  // The rights of the portal's own reader do not decide a direct read.
  app.store.portalAuthorization.canReadRawColumn = () => false;
  const { origin, authority } = app.dataverse;
  const headers = { authorization: `Bearer ${await accessToken({ origin, authority }, APP, variable)}` };
  for (const [filter, , , expected] of NEGATED) {
    const xml = query(filter.replace('x_name', 'x_secret'));
    const response = await fetch(`${origin}/api/data/v9.2/x_orders?fetchXml=${encodeURIComponent(xml)}`, { headers });
    assert.equal(codes((await response.json()).value), expected, filter);
  }
});

// Orders and lines with a hidden column each.
const HIDDEN_SITE = {
  files: ENHANCED,
  dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false } },
  data: [
    { x_orderid: id(1), x_name: 'Alpha', x_code: 'a', x_secret: 'Alpha' },
    { x_orderid: id(2), x_name: null, x_code: 'b', x_secret: null },
    { x_orderid: id(3), x_name: 'Beta', x_code: 'c', x_secret: 'Gamma' },
  ],
  mappings: {
    x_order: {
      ...mapping(SECURED),
      relationships: { x_lines: { entity: 'x_line', from: 'x_orderid', to: 'x_order', many: true } },
    },
    x_line: {
      logicalName: 'x_line',
      entitySet: 'x_lines',
      idColumn: 'x_lineid',
      fields: { x_code: text, x_ref: text, x_note: SECURED.x_secret, x_order: { dataverseType: 'lookup' } },
      relationships: { x_order: { entity: 'x_order', from: 'x_order', to: 'x_orderid', many: false } },
    },
  },
  tables: {
    x_line: [1, 2, 3].map((n) => ({
      x_lineid: id(20 + n),
      x_code: `line${n}`,
      x_ref: ['Alpha', 'Gamma', 'Gamma'][n - 1],
      x_note: n === 2 ? null : 'Note',
      x_order: { id: id(n), logical_name: 'x_order' },
    })),
  },
};
const fetchOf = (table, body, attributes = '') =>
  `<fetch${attributes}><entity name="${table}">${body}</entity></fetch>`;
const CODE = '<attribute name="x_code"/><order attribute="x_code"/>';
const condition = (column, operator, rest = '') => `<condition attribute="${column}" operator="${operator}"${rest}/>`;
const filtered = (table, ...conditions) => fetchOf(table, `${CODE}<filter>${conditions.join('')}</filter>`);

// @test-kind security: no portal read of a hidden column was recorded; a visitor follows the rule recorded for Dataverse callers, which tells the visitor nothing about the column
test('a hidden column decides no condition, order, join, aggregate or distinct of a visitor under enhanced authorization', async (t) => {
  const linked = (type, body = '') =>
    fetchOf(
      'x_line',
      `${CODE}<link-entity name="x_order" from="x_secret" to="x_ref" link-type="${type}" alias="o">${body}</link-entity>`,
    );
  const throughLookup = (body) =>
    fetchOf('x_line', `${CODE}<link-entity name="x_order" from="x_orderid" to="x_order" alias="o"/>${body}`);
  const reads = [
    // Another column of the row, or the hidden one of the row itself, from either side.
    [filtered('x_order', condition('x_secret', 'eq', ' valueof="x_name"')), ''],
    [filtered('x_order', condition('x_name', 'eq', ' valueof="x_secret"')), ''],
    [filtered('x_order', condition('x_secret', 'ne', ' valueof="x_name"')), ''],
    [filtered('x_order', condition('x_name', 'ne', ' valueof="x_secret"')), ''],
    [throughLookup(`<filter>${condition('x_ref', 'eq', ' valueof="o.x_secret"')}</filter>`), ''],
    [throughLookup(`<filter>${condition('x_secret', 'null', ' entityname="o"')}</filter>`), ''],
    // Another branch of an or filter still matches.
    [
      fetchOf(
        'x_order',
        `${CODE}<filter type="or">${condition('x_code', 'eq', ' value="b"')}${condition('x_secret', 'null')}</filter>`,
      ),
      'b',
    ],
    // The next order decides.
    [
      fetchOf(
        'x_order',
        `<attribute name="x_code"/><order attribute="x_secret" descending="true"/><order attribute="x_code"/>`,
      ),
      'a,b,c',
    ],
    [linked('inner'), ''],
    [linked('outer'), 'line1,line2,line3'],
    [linked('outer', '<attribute name="x_code" alias="joined"/>'), 'line1,line2,line3'],
  ];
  // An aggregate or a group of a hidden column is refused as a whole.
  const refused = [
    '<attribute name="x_secret" alias="n" aggregate="countcolumn"/>',
    '<attribute name="x_secret" alias="g" groupby="true"/><attribute name="x_orderid" alias="n" aggregate="count"/>',
  ].map((body) => fetchOf('x_order', body, ' aggregate="true"'));
  const distinct = fetchOf('x_order', '<attribute name="x_secret"/>', ' distinct="true"');
  const liquid = (xml, value) =>
    `{% fetchxml q %}${xml}{% endfetchxml %}{% for e in q.results.entities %}{{ ${value} }},{% endfor %}|`;
  const { app, page, headers } = await portal(t, {
    ...HIDDEN_SITE,
    blocks: [
      ...reads.map(([xml]) => liquid(xml, 'e.x_code')),
      ...refused.map((xml) => liquid(xml, 'e.n')),
      liquid(distinct, '"row"'),
    ],
  });
  const get = async (path) => {
    const response = await fetch(app.url + path, { headers });
    const body = await response.json();
    assert.equal(response.status, 200, `${decodeURIComponent(path)}: ${JSON.stringify(body)}`);
    return body.value;
  };
  const fetched = (table, xml) => get(`/_api/${table}s?fetchXml=${encodeURIComponent(xml)}`);
  const tableOf = (xml) => /entity name="(\w+)"/.exec(xml)[1];
  assert.deepEqual(await page(), [...reads.map(([, expected]) => expected), ...refused.map(() => ''), 'row']);
  for (const [xml, expected] of reads) assert.equal(codes(await fetched(tableOf(xml), xml)), expected, xml);
  const queries = refused.map((xml) => `fetchXml=${encodeURIComponent(xml)}`);
  for (const search of [...queries, '$apply=aggregate(x_secret with max as n)', '$apply=groupby((x_secret))']) {
    const response = await fetch(`${app.url}/_api/x_orders?${search}`, { headers });
    assert.equal(response.status, 403, search);
  }
  assert.equal((await fetched('x_order', distinct)).length, 1);

  const none = [
    ...['x_secret eq null', 'x_secret ne null', "x_secret eq 'Alpha'", "x_secret ne 'Alpha'", "x_secret gt 'A'"],
    ...['x_secret eq x_name', 'x_name eq x_secret', 'x_secret ne x_name', 'x_name ne x_secret'],
    ...["not (x_secret eq 'Alpha')", 'not (x_secret eq null)', '(x_secret eq null) eq true'],
    ...["contains(x_secret,'A')", "not contains(x_secret,'zzz')", "not startswith(x_secret,'zzz')"],
    ..."NotIn(PropertyName='x_secret',PropertyValues=['zzz'])"
      .split('|')
      .map((call) => `Microsoft.Dynamics.CRM.${call}`),
    ...['x_lines/any(l:l/x_note eq null)', "not x_lines/any(l:l/x_note eq 'zzz')", "x_lines/all(l:l/x_note ne 'zzz')"],
    'x_lines/any(l:l/x_note eq null) eq null',
  ];
  for (const filter of none)
    assert.equal(codes(await get(`/_api/x_orders?$filter=${encodeURIComponent(filter)}`)), '', filter);
  assert.equal(codes(await get('/_api/x_lines?$filter=x_order/x_secret eq null')), '');
  assert.equal(codes(await get("/_api/x_orders?$filter=x_code eq 'b' or x_secret eq null")), 'b');
  assert.equal(codes(await get('/_api/x_orders?$select=x_code&$orderby=x_secret desc,x_code')), 'a,b,c');
  const filteredGroup = '/_api/x_orders?$apply=filter(x_secret eq null)/groupby((x_code))';
  assert.equal(codes(await get(filteredGroup)), '');
  const expanded = await get('/_api/x_orders?$select=x_code&$expand=x_lines($select=x_code;$filter=x_note eq null)');
  assert.deepEqual(
    expanded.map((row) => row.x_lines),
    [[], [], []],
  );
});

test('a comparison with a hidden column matches no row from either side', async (t) => {
  const org = await organization(t, { fields: SECURED, data: secretRows });
  const unfiltered = query('').replace(
    '<attribute name="x_code"/>',
    '<attribute name="x_code"/><attribute name="x_secret"/>',
  );
  const rowsOf = async (caller) => {
    const path = `/x_orders?fetchXml=${encodeURIComponent(unfiltered)}`;
    return (await org.json(await org.request('GET', path, undefined, {}, caller), 200)).value;
  };
  assert.deepEqual(
    (await rowsOf(CUST)).map((row) => row.x_secret ?? null),
    [null, null],
  );
  for (const [column, other] of [
    ['x_secret', 'x_name'],
    ['x_name', 'x_secret'],
  ]) {
    for (const operator of ['eq', 'ne']) {
      const filter = `<condition attribute="${column}" operator="${operator}" valueof="${other}"/>`;
      assert.equal(await org.webApi(CUST, query(filter)), '', filter);
      assert.equal(org.fetchExpression(CUST, query(filter)), '', filter);
    }
    const equal = `<condition attribute="${column}" operator="eq" valueof="${other}"/>`;
    assert.equal(await org.webApi(ADMIN, query(equal)), NAMED, 'an administrator gets the row');
  }
});

// @test-kind contract: a read observer must not change an OData answer, whose negated text functions keep a missing value unknown in the extended dialect only
test('a negated OData text function keeps its answer when it becomes a query for read observers', async (t) => {
  const { store } = await organization(t);
  store.state.settings.permissionMode = 'enforce';
  store.state.permissions = [
    { id: 'orders', entity: 'x_order', scope: 'global', roles: ['Reader'], operations: ['read'] },
  ];
  const visitor = { id: id(8), contactId: id(8), roles: ['Reader'] };
  for (const [filter, operatorName] of [
    ["not contains(x_name,'zzz')", 'NotLike'],
    ["not startswith(x_name,'zzz')", 'NotLike'],
    ["not endswith(x_name,'zzz')", 'DoesNotEndWith'],
  ]) {
    const operators = (options) =>
      odataToSdkQuery('x_order', { $filter: filter }, store, options).criteria.conditions.map(
        (item) => item.operatorName,
      );
    assert.deepEqual(operators(), ['NotNull', operatorName], filter);
    assert.deepEqual(operators({ nullsMatch: true }), [operatorName], filter);
    for (const [identity, options, expected] of [
      [{ admin: true }, {}, 'named'],
      [{ admin: true }, { dialect: 'dataverse' }, 'named,unnamed'],
      [{ admin: true }, { portalRequest: true }, 'named,unnamed'],
      [visitor, { portalRequest: true }, 'named,unnamed'],
    ]) {
      const read = () => codes(store.query('x_order', { $filter: filter }, identity, undefined, options).value);
      const alone = read();
      assert.equal(alone, expected, filter);
      const pipeline = store.pluginPipeline;
      store.setPluginPipeline(
        () => {},
        ({ operation }) => operation === 'retrievemultiple',
      );
      assert.equal(read(), alone, filter);
      store.pluginPipeline = pipeline;
    }
  }
});
