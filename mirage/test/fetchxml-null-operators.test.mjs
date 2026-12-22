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
  { conditions = NEGATED.map(([filter]) => filter), files: extra = {}, fields, data = rows, dataverse } = {},
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'fetch-null-operators-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  const setting = (name, value) => `- adx_name: ${name}\n  adx_value: "${value}"`;
  const blocks = conditions.map(
    (filter) =>
      `{% fetchxml q %}${query(filter)}{% endfetchxml %}{% for e in q.results.entities %}{{ e.x_code }},{% endfor %}|`,
  );
  const files = {
    'website.yml': `adx_websiteid: ${id(9)}\nadx_name: Contoso`,
    'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
    'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
    'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'home.webtemplate.source.html': `<main>${blocks.join('')}</main>`,
    'sitesetting.yml': [
      setting('Webapi/x_order/enabled', 'true'),
      setting('Webapi/x_order/fields', 'x_orderid,x_name,x_code,x_secret'),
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
      mappings: { x_order: mapping(fields) },
      tables: { x_order: structuredClone(data) },
      permissions: [{ id: 'read', entity: 'x_order', scope: 'global', roles: ['Reader'], operations: ['read'] }],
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
  return { app, page, api };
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

// @test-kind unproven: under enhanced authorization no portal read of a hidden column was recorded; it keeps reading it as empty, where only null and not-in match
test('a visitor under enhanced authorization reads a hidden column as empty, and a direct caller who may read it gets the stored values', async (t) => {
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
    files: {
      'website.yml': `adx_websiteid: ${id(9)}\nadx_name: Contoso\nadx_enhancedauthorization: 3`,
      'webrole.yml': `- adx_webroleid: ${id(7)}\n  adx_name: Reader`,
    },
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
  const matches = (filter) => (/operator="(?:not-in|null)"/.test(filter) ? BOTH : '');
  assert.deepEqual(await page(), conditions.map(matches));
  for (const filter of conditions) assert.equal(await api(filter), matches(filter), filter);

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

// @test-kind contract: a read observer must not change an OData answer, whose negated text functions keep a missing value unknown
test('a negated OData text function keeps its answer when it becomes a query for read observers', async (t) => {
  const { store } = await organization(t);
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
    const read = () => codes(store.query('x_order', { $filter: filter }, { admin: true }).value);
    const alone = read();
    const pipeline = store.pluginPipeline;
    store.setPluginPipeline(
      () => {},
      ({ operation }) => operation === 'retrievemultiple',
    );
    assert.equal(read(), alone, filter);
    store.pluginPipeline = pipeline;
  }
});
