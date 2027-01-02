// @test-kind observation: recorded 2026-12-23 on a Power Pages site, two runs with fresh rows that agree: joins, any-links, lambdas and orders from a Global table to tables with other permissions, in Liquid and in the portal Web API
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (tail) => `00000000-0000-4000-8000-0000000000${tail}`;
const ME = id('0c');
const MINE = id('0a');
const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const ref = (tail, logical) => ({ id: id(tail), logical_name: logical });
const toOne = (entity, from) => ({ entity, from, to: `${entity}id`, many: false });
const grant = (key, entity, scope, extra = {}) => ({
  id: key,
  entity,
  scope,
  roles: ['Member'],
  operations: ['read'],
  ...extra,
});

/** The children of every scope: X1, X2 (the visitor's) and X3 on I1, X4 on I2, X5 (the visitor's) on I3; none on I4. */
const children = [
  ['X1', '1', true],
  ['X2', '1', true],
  ['X3', '1', false],
  ['X4', '2', false],
  ['X5', '3', true],
];
const SCOPES = {
  x_case: [grant('case', 'x_case', 'contact', { field: 'x_visitor' })],
  x_acct: [grant('acct', 'x_acct', 'account', { field: 'x_account' })],
  x_step: [grant('step', 'x_step', 'parent', { parentPermissionId: 'acct', relationship: toOne('x_acct', 'x_acct') })],
  x_none: [],
  x_noread: [grant('noread', 'x_noread', 'contact', { field: 'x_visitor', operations: ['create'] })],
  x_glob: [grant('glob', 'x_glob', 'global')],
};
const tables = Object.keys(SCOPES);
const columns = { x_item: 'x_item', x_visitor: 'contact', x_account: 'account', x_acct: 'x_acct' };

function initial() {
  const child = (table, index) =>
    children.map(([name, item, own], row) => ({
      [`${table}id`]: id(`${index + 2}${row + 1}`),
      x_name: name,
      x_item: ref(`1${item}`, 'x_item'),
      x_visitor: ref(own ? '0c' : '0d', 'contact'),
      x_account: ref(own ? '0a' : '0b', 'account'),
      // The account rows of the same number are the parents of the steps.
      x_acct: ref(`3${row + 1}`, 'x_acct'),
    }));
  const mapping = (logicalName, fields, relationships) => ({
    logicalName,
    entitySet: `${logicalName}s`,
    idColumn: `${logicalName}id`,
    nameColumn: 'x_name',
    fields: { x_name: text, ...fields },
    relationships,
  });
  const childMapping = (table) =>
    mapping(
      table,
      Object.fromEntries(Object.entries(columns).map(([column, target]) => [column, lookup(target)])),
      Object.fromEntries(Object.entries(columns).map(([column, target]) => [column, toOne(target, column)])),
    );
  const base = (entitySet, idColumn, nameColumn, fields = {}) => ({
    entitySet,
    idColumn,
    nameColumn,
    fields: { [nameColumn]: text, ...fields },
  });
  const [first] = Object.keys(columns);
  return {
    version: 1,
    settings: { permissionMode: 'enforce' },
    permissions: [grant('item', 'x_item', 'global'), grant('ref', 'x_ref', 'global'), ...Object.values(SCOPES).flat()],
    mappings: {
      contact: base('contacts', 'contactid', 'fullname', { parentcustomerid: lookup('account') }),
      account: base('accounts', 'accountid', 'name'),
      x_item: mapping(
        'x_item',
        {},
        {
          ...Object.fromEntries(
            tables.map((table) => [`${table}s`, { entity: table, from: 'x_itemid', to: first, many: true }]),
          ),
          x_linked: {
            entity: 'x_case',
            from: 'x_itemid',
            to: 'x_caseid',
            many: true,
            intersect: { entity: 'x_item_case', from: 'x_itemid', to: 'x_caseid' },
          },
        },
      ),
      x_ref: mapping(
        'x_ref',
        { x_case: lookup('x_case'), x_none: lookup('x_none') },
        { x_case: toOne('x_case', 'x_case'), x_none: toOne('x_none', 'x_none') },
      ),
      x_item_case: { entitySet: 'x_item_cases', idColumn: 'x_item_caseid', isIntersect: true, fields: {} },
      ...Object.fromEntries(tables.map((table) => [table, childMapping(table)])),
    },
    tables: {
      contact: [
        { contactid: ME, fullname: 'Ada', statecode: 0, parentcustomerid: ref('0a', 'account') },
        { contactid: id('0d'), fullname: 'Ben', statecode: 0, parentcustomerid: ref('0b', 'account') },
      ],
      account: [
        { accountid: MINE, name: 'Contoso' },
        { accountid: id('0b'), name: 'Fabrikam' },
      ],
      x_item: ['1', '2', '3', '4'].map((n) => ({ x_itemid: id(`1${n}`), x_name: `I${n}` })),
      // F1 points at the last case and F3 at the first, against the order of their own names.
      x_ref: [
        { x_refid: id('e1'), x_name: 'F1', x_case: ref('25', 'x_case') },
        { x_refid: id('e2'), x_name: 'F2', x_case: ref('23', 'x_case') },
        { x_refid: id('e3'), x_name: 'F3', x_case: ref('21', 'x_case') },
      ],
      x_item_case: [
        { x_item_caseid: id('f1'), x_itemid: id('11'), x_caseid: id('21') },
        { x_item_caseid: id('f2'), x_itemid: id('11'), x_caseid: id('23') },
        { x_item_caseid: id('f3'), x_itemid: id('12'), x_caseid: id('24') },
      ],
      ...Object.fromEntries(tables.map((table, index) => [table, child(table, index)])),
    },
  };
}

const NAME = '<attribute name="x_name"/>';
const ORDER = '<order attribute="x_name"/>';
const link = (table, type, body = NAME, alias = ' alias="j"') =>
  `<link-entity name="${table}" from="x_item" to="x_itemid"${alias}${type ? ` link-type="${type}"` : ''}>${body}</link-entity>`;
const items = (body, attributes = '') => `<fetch${attributes}><entity name="x_item">${body}</entity></fetch>`;
const named = (body) => items(NAME + ORDER + body);
const inFilter = (table, type, body = '') => named(`<filter>${link(table, type, body, '')}</filter>`);
const isNamed = (value) => `<filter><condition attribute="x_name" operator="eq" value="${value}"/></filter>`;

const PIPELINES = { default: {}, 'native-classic': { tablePermissionQueryPipeline: 'native-classic' } };

/**
 * A running site; `liquid` renders a query on a page, `api` and `odata` ask the portal Web API as the visitor. With
 * `anonymous` the visitor is not signed in.
 */
async function site(t, queries = {}, { observed = {}, state = initial(), anonymous = false } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-unchecked-reads-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'sitesetting.yml': ['x_item', 'x_ref', ...tables]
      .flatMap((table) => [
        `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'`,
        `- adx_name: Webapi/${table}/fields\n  adx_value: '${table}id,x_name,${Object.keys(columns).join(',')}'`,
      ])
      .join('\n'),
  };
  if (anonymous)
    files['webrole.yml'] = `- adx_webroleid: ${id('a0')}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true`;
  for (const [key, xml] of Object.entries(queries)) {
    files[`${key}.webpage.yml`] =
      `adx_webpageid: ${key}\nadx_name: ${key}\nadx_partialurl: ${key}\nadx_parentpageid: home\nadx_pagetemplateid: ${key}`;
    files[`${key}.pagetemplate.yml`] =
      `adx_pagetemplateid: ${key}\nadx_webtemplateid: ${key}\nadx_usewebsiteheaderandfooter: false`;
    files[`${key}.webtemplate.yml`] = `adx_webtemplateid: ${key}\nadx_name: ${key}`;
    files[`${key}.webtemplate.source.html`] =
      `{% fetchxml q %}${xml}{% endfetchxml %}{% for r in q.results.entities %}{{ r.x_name }}{{ r.n }}{% if r['j.x_name'] %}/{{ r['j.x_name'] }}{% endif %};{% endfor %}|{{ q.xml }}`;
  }
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(directory, file), content);
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    observed: { evidence: 'Invented site of the unchecked reads', ...observed },
    initial: state,
  });
  ownedFixture(t).add(() => app.close());
  const cookie = anonymous ? '' : app.signIn(ME, { roles: ['Member'] }).cookieHeader;
  const get = async (route) => {
    const response = await fetch(app.url + route, { headers: { cookie } });
    const body = await response.text();
    return { status: response.status, body };
  };
  const odata = async (route) => {
    const { status, body } = await get(`/_api/${route}`);
    return { status, body: JSON.parse(body) };
  };
  return {
    app,
    odata,
    api: (xml) => odata(`x_items?fetchXml=${encodeURIComponent(xml)}`),
    liquid: async (key) => {
      const { status, body } = await get(`/${key}/`);
      assert.equal(status, 200, key);
      const [rows, ...xml] = body.split('|');
      return { rows: rows.trim(), xml: xml.join('|').replace(/>\s+</g, '><').trim() };
    },
    findings: async (code) => {
      const listed = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
      return (listed.diagnostics ?? listed).filter((entry) => entry.code === code);
    },
  };
}

const namesOf = ({ status, body }) =>
  status === 200
    ? body.value.map((row) => (row['j.x_name'] ? `${row.x_name}/${row['j.x_name']}` : (row.x_name ?? row.n)))
    : [status, body.error.code, body.error.cdscode ?? body.error.message];
const unreadable = (table) => [403, '90040120', `You don't have permission to read the ${table} table.`];
const wrongLinkType = [400, '9004010D', '0x8004111c'];

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  test(`a joined table that no permission lets the visitor read is open in Liquid and refused in the Web API (${pipeline})`, async (t) => {
    const inner = Object.fromEntries(['x_none', 'x_noread'].map((table) => [table, named(link(table, 'inner'))]));
    const { api, liquid, findings } = await site(t, { ...inner, outer: named(link('x_none', 'outer')) }, { observed });
    for (const [table, xml] of Object.entries(inner)) {
      const { rows, xml: sent } = await liquid(table);
      assert.equal(rows, 'I1/X1;I1/X2;I1/X3;I2/X4;I3/X5;', table);
      assert.doesNotMatch(sent, /<filter/, table);
      assert.deepEqual(namesOf(await api(xml)), unreadable(table));
      assert.equal(
        (await findings('PERMISSION_JOIN_WITHOUT_READ')).filter((entry) => entry.table === table).length,
        1,
        table,
      );
    }
    assert.equal((await liquid('outer')).rows, 'I1/X1;I1/X2;I1/X3;I2/X4;I3/X5;I4;');
  });

  test(`a link with link-type any in a filter is not checked and the developer is told (${pipeline})`, async (t) => {
    const queries = Object.fromEntries(tables.map((table) => [table, inFilter(table, 'any', isNamed('X3'))]));
    const { api, liquid, findings } = await site(t, queries, { observed });
    for (const [table, xml] of Object.entries(queries)) {
      assert.deepEqual(namesOf(await api(xml)), ['I1'], table);
      const { rows, xml: sent } = await liquid(table);
      assert.equal(rows, 'I1;', table);
      assert.equal((sent.match(/<link-entity/g) ?? []).length, 1, table);
    }
    const reported = (await findings('PERMISSION_ANY_LINK_UNCHECKED')).map(({ table, severity }) => [table, severity]);
    assert.deepEqual(
      [...new Map(reported)].sort(([a], [b]) => a.localeCompare(b)),
      tables
        .filter((table) => table !== 'x_glob')
        .sort((a, b) => a.localeCompare(b))
        .map((table) => [table, 'warning']),
    );
  });

  test(`exists, in and matchfirstrowusingcrossapply are inner joins with the permission of their table (${pipeline})`, async (t) => {
    const count = '<attribute name="x_itemid" alias="n" aggregate="count"/>';
    const { api, liquid } = await site(
      t,
      {
        exists: named(link('x_acct', 'exists', '')),
        counted: items(count + link('x_acct', 'in', ''), ' aggregate="true"'),
      },
      { observed },
    );
    for (const type of ['exists', 'in', 'matchfirstrowusingcrossapply']) {
      assert.deepEqual(namesOf(await api(named(link('x_acct', type, '')))), ['I1', 'I1', 'I3'], type);
      assert.deepEqual(namesOf(await api(named(link('x_glob', type, '')))), ['I1', 'I1', 'I1', 'I2', 'I3'], type);
      const distinct = named(link('x_acct', type, '')).replace('<fetch>', '<fetch distinct="true">');
      assert.deepEqual(namesOf(await api(distinct)), ['I1', 'I3'], type);
      assert.deepEqual(namesOf(await api(named(link('x_none', type, '')))), unreadable('x_none'), type);
    }
    const { rows, xml } = await liquid('exists');
    assert.equal(rows, 'I1;I1;I3;');
    assert.doesNotMatch(xml, /link-type="exists"/);
    assert.equal((await liquid('counted')).rows, '3;');
  });

  test(`not any, all and not all lose their link type and are refused where the results are read (${pipeline})`, async (t) => {
    const types = { notany: 'not any', all: 'all', notall: 'not all' };
    const queries = Object.fromEntries(
      Object.entries(types).map(([key, type]) => [key, inFilter('x_acct', type, isNamed('X3'))]),
    );
    const { api, liquid } = await site(t, queries, { observed });
    for (const [key, type] of Object.entries(types)) {
      for (const table of ['x_acct', 'x_none', 'x_glob'])
        assert.deepEqual(namesOf(await api(inFilter(table, type))), wrongLinkType, `${type}, ${table}`);
      const { rows, xml } = await liquid(key);
      assert.equal(rows, 'Liquid error: Exception has been thrown by the target of an invocation.', type);
      assert.match(xml, /<filter><link-entity name="x_acct" from="x_item" to="x_itemid"><filter><condition/, type);
    }
  });

  test(`any and all check the permission and the condition on separate rows (${pipeline})`, async (t) => {
    const { odata, findings } = await site(t, {}, { observed });
    const filtered = async (filter) =>
      namesOf(await odata(`x_items?$select=x_name&$orderby=x_name&$filter=${encodeURIComponent(filter)}`));
    for (const table of ['x_case', 'x_acct', 'x_step']) {
      assert.deepEqual(await filtered(`${table}s/any(o:o/x_name eq 'X3')`), ['I1'], table);
      // I2 has no child that the visitor may read.
      assert.deepEqual(await filtered(`${table}s/any(o:o/x_name eq 'X4')`), [], table);
      assert.deepEqual(await filtered(`${table}s/all(o:o/x_name eq 'X5')`), ['I3'], table);
      assert.ok(
        (await findings('PERMISSION_LAMBDA_UNCHECKED')).some((entry) => entry.table === table),
        table,
      );
    }
    assert.deepEqual(await filtered("x_globs/any(o:o/x_name eq 'X4')"), ['I2']);
    assert.ok(!(await findings('PERMISSION_LAMBDA_UNCHECKED')).some((entry) => entry.table === 'x_glob'));
    assert.deepEqual(await filtered('x_cases/any()'), [
      403,
      '90040101',
      'Attribute All Columns in table x_case is not enabled for Web Api.',
    ]);
    for (const table of ['x_none', 'x_noread'])
      for (const lambda of ["any(o:o/x_name eq 'X1')", "all(o:o/x_name eq 'X5')", 'any()'])
        assert.deepEqual(await filtered(`${table}s/${lambda}`), unreadable(table), `${table} ${lambda}`);
  });

  test(`a lookup path needs a permission on its table and an order through a lookup sorts by the own column (${pipeline})`, async (t) => {
    const { odata } = await site(t, {}, { observed });
    const refs = async (query) => namesOf(await odata(`x_refs?$select=x_name&${query}`));
    assert.deepEqual(await refs(`$filter=${encodeURIComponent("x_none/x_name eq 'X1'")}`), unreadable('x_none'));
    assert.deepEqual(await refs('$orderby=x_none/x_name desc'), unreadable('x_none'));
    assert.deepEqual(await refs('$orderby=x_case/x_name'), ['F1', 'F2', 'F3']);
    assert.deepEqual(await refs('$orderby=x_case/x_name desc'), ['F3', 'F2', 'F1']);
    // The settings list x_acct for x_ref too, which has no such column. The case of F2 is foreign and counts as empty.
    assert.deepEqual(await refs('$orderby=x_case/x_acct'), ['F2', 'F3', 'F1']);
  });

  test(`the next link of an expanded collection carries the permission filter (${pipeline})`, async (t) => {
    const { odata } = await site(t, {}, { observed });
    const linked = async (navigation, options = '') => {
      const { body } = await odata(`x_items?$select=x_name&$expand=${navigation}($select=x_name${options})`);
      const next = new URL(body.value[0][`${navigation}@odata.nextLink`]);
      return new URLSearchParams(next.search).get('$filter');
    };
    const own = `(_x_visitor_value  eq ${ME})`;
    assert.equal(await linked('x_cases'), own);
    assert.equal(await linked('x_linked'), own);
    assert.equal(await linked('x_accts'), `(_x_account_value eq ${MINE})`);
    assert.equal(await linked('x_steps'), `(_x_acct_value  ne null and x_acct/_x_account_value eq ${MINE})`);
    assert.equal(await linked('x_globs'), null);
    assert.equal(await linked('x_cases', ";$filter=x_name eq 'X3'"), `(x_name eq 'X3') and (${own})`);
  });

  test(`an outer join through a many-to-many table keeps the pair of a row that the visitor may not read (${pipeline})`, async (t) => {
    const through = (type) =>
      named(
        `<link-entity name="x_item_case" from="x_itemid" to="x_itemid" intersect="true" link-type="${type}"><link-entity name="x_case" from="x_caseid" to="x_caseid" alias="j" link-type="${type}">${NAME}</link-entity></link-entity>`,
      );
    const { api, liquid } = await site(t, { inner: through('inner'), outer: through('outer') }, { observed });
    assert.deepEqual(namesOf(await api(through('inner'))), ['I1/X1']);
    assert.deepEqual(namesOf(await api(through('outer'))), ['I1/X1', 'I1', 'I2', 'I3', 'I4']);
    assert.equal((await liquid('inner')).rows, 'I1/X1;');
    assert.equal((await liquid('outer')).rows, 'I1/X1;I1;I2;I3;I4;');
  });
}

// @test-kind security+observation: recorded 2026-12-24, two runs: inside or and not, a row needs a child that the visitor may read, also when another condition of the or meets it; over an Account permission it is not recorded, so there the condition reads only the rows the visitor may read
test('a lambda inside or and not needs a permitted row, and tests only permitted rows where nothing is recorded', async (t) => {
  const { odata } = await site(t);
  const filtered = async (filter) =>
    namesOf(await odata(`x_items?$select=x_name&$orderby=x_name&$filter=${encodeURIComponent(filter)}`));
  const foreign = "x_cases/any(o:o/x_name eq 'X3')";
  assert.deepEqual(await filtered(`x_name eq 'I1' and ${foreign}`), ['I1']);
  // I2 has only a foreign case and I4 has none.
  assert.deepEqual(await filtered(`x_name eq 'I4' or ${foreign}`), ['I1']);
  assert.deepEqual(await filtered(`not ${foreign}`), ['I3']);
  const unrecorded = "x_accts/any(o:o/x_name eq 'X3')";
  assert.deepEqual(await filtered(`x_name eq 'I4' or ${unrecorded}`), ['I4']);
  assert.deepEqual(await filtered(`not ${unrecorded}`), ['I1', 'I2', 'I3', 'I4']);
});

// @test-kind security+unproven: a table joined inside an any-link was recorded with a permission only; without one the portal Web API keeps refusing it
test('a table joined inside an any-link still needs a read permission in the Web API', async (t) => {
  const { api } = await site(t);
  const nested = `<link-entity name="x_item" from="x_itemid" to="x_item" link-type="inner">${link('x_none', 'inner', '', '')}</link-entity>`;
  assert.deepEqual(namesOf(await api(inFilter('x_case', 'any', nested))), unreadable('x_none'));
});

// @test-kind observation: recorded 2026-12-23, two runs: a Global permission beside another one on the joined table wins, so the query gets no filter
test('a Global permission beside a scoped one leaves the join unfiltered', async (t) => {
  const state = initial();
  state.permissions.push(grant('cases', 'x_case', 'global'));
  const query = named(link('x_case', 'inner'));
  const { api, liquid, findings } = await site(t, { query }, { state });
  const { rows, xml } = await liquid('query');
  assert.equal(rows, 'I1/X1;I1/X2;I1/X3;I2/X4;I3/X5;');
  assert.doesNotMatch(xml, /<filter/);
  assert.deepEqual(namesOf(await api(query)), ['I1/X1', 'I1/X2', 'I1/X3', 'I2/X4', 'I3/X5']);
  assert.deepEqual(await findings('PERMISSION_JOIN_WITHOUT_READ'), []);
});

// @test-kind observation: recorded 2026-12-23, two runs: an aggregate ordered by a column, not by an alias, over a table the visitor may not read
test('an aggregate that the visitor may not read is empty in Liquid, also when it orders by a column', async (t) => {
  const count = (table) =>
    `<fetch aggregate="true"><entity name="${table}"><attribute name="x_name" alias="n" aggregate="count"/>${ORDER}</entity></fetch>`;
  const { odata, liquid } = await site(t, { closed: count('x_none'), open: count('x_case') });
  const { rows, xml } = await liquid('closed');
  assert.equal(rows, '');
  assert.match(xml, /^<fetch aggregate="true" mapping="logical">|^<fetch mapping="logical" aggregate="true">/);
  assert.match((await liquid('open').catch(() => ({ rows: 'Liquid error' }))).rows, /^Liquid error/);
  for (const table of ['x_none', 'x_case']) {
    const { status, body } = await odata(`${table}s?fetchXml=${encodeURIComponent(count(table))}`);
    assert.deepEqual([status, body.error.code], [500, '9004010A'], table);
  }
  // Without the order, and with one that names the alias, the Web API names the table.
  for (const order of ['', '<order alias="n"/>']) {
    const xml = count('x_none').replace(ORDER, order);
    assert.deepEqual(namesOf(await odata(`x_nones?fetchXml=${encodeURIComponent(xml)}`)), unreadable('x_none'), order);
  }
});

for (const [pipeline, observed] of Object.entries(PIPELINES))
  // @test-kind security+unproven: of the links inside an any link, only an inner one directly inside it was recorded without a filter
  test(`a table joined inside an any-link tests only the rows that the visitor may read (${pipeline})`, async (t) => {
    const inside = (value) =>
      inFilter(
        'x_case',
        'any',
        `<link-entity name="x_item" from="x_itemid" to="x_item" link-type="inner">${link('x_acct', 'inner', isNamed(value), '')}</link-entity>`,
      );
    // X3 of x_acct is another account's row and X1 the visitor's.
    const { api, liquid } = await site(t, { foreign: inside('X3'), own: inside('X1') }, { observed });
    assert.deepEqual(namesOf(await api(inside('X3'))), []);
    assert.equal((await liquid('foreign')).rows, '');
    assert.deepEqual(namesOf(await api(inside('X1'))), ['I1']);
    assert.equal((await liquid('own')).rows, 'I1;');
  });

/** The state with Global Read on x_item for a visitor who is not signed in too. */
function itemsForEveryone() {
  const state = initial();
  for (const permission of state.permissions)
    if (permission.entity === 'x_item') permission.roles = ['Member', 'Anonymous Users'];
  return state;
}
for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  // @test-kind security+observation: recorded 2026-12-31 on a Power Pages site with the enhanced data model and standard authorization, two runs, not signed in: child rows without any permission joined to a listed table with Global Read; replay cases deep:rootchild_i and deep:rootchild_o of portal-dataverse-query/upstream-deeper-joins, in Liquid and in the portal Web API
  test(`without a sign-in Liquid shows child rows without a permission and the Web API refuses them (${pipeline})`, async (t) => {
    const queries = { inner: named(link('x_none', 'inner')), outer: named(link('x_none', 'outer')) };
    const { api, liquid, findings } = await site(t, queries, { state: itemsForEveryone(), anonymous: true, observed });
    const expected = { inner: 'I1/X1;I1/X2;I1/X3;I2/X4;I3/X5;', outer: 'I1/X1;I1/X2;I1/X3;I2/X4;I3/X5;I4;' };
    for (const [key, xml] of Object.entries(queries)) {
      const { rows, xml: sent } = await liquid(key);
      assert.equal(rows, expected[key], key);
      assert.doesNotMatch(sent, /<filter/, key);
      assert.deepEqual(namesOf(await api(xml)), unreadable('x_none'), key);
    }
    // The developer is told for each page.
    const told = await findings('PERMISSION_JOIN_WITHOUT_READ');
    assert.deepEqual(told.map((entry) => `${entry.path} ${entry.table}`).toSorted(), [
      '/inner/ x_none',
      '/outer/ x_none',
    ]);
    assert.deepEqual(await findings('PERMISSION_JOIN_NOT_RECORDED'), []);
  });

  // @test-kind security+unproven: the open any-link by a lookup was recorded for a signed-in contact only
  test(`a visitor who is not signed in gets no row through an any-link without a permission (${pipeline})`, async (t) => {
    const queries = { tested: inFilter('x_case', 'any', isNamed('X3')) };
    const { api, liquid, findings } = await site(t, queries, { state: itemsForEveryone(), anonymous: true, observed });
    assert.doesNotMatch((await liquid('tested')).rows, /X\d|^I1;$/);
    assert.equal((await api(queries.tested)).status, 403);
    for (const code of ['PERMISSION_JOIN_WITHOUT_READ', 'PERMISSION_ANY_LINK_UNCHECKED'])
      assert.deepEqual(await findings(code), [], code);
  });
}

/**
 * The state for a visitor who is not signed in: Global Read on x_item and x_ref. x_none holds rows with the names I1, X2 and
 * I3; the lookup of F1 names X2, that of F3 names I1, and that of F2 is empty.
 */
function anonymousState(edit = () => {}) {
  const state = initial();
  for (const permission of state.permissions)
    if (['x_item', 'x_ref', 'x_case'].includes(permission.entity)) permission.roles = ['Member', 'Anonymous Users'];
  [state.tables.x_none[0].x_name, state.tables.x_none[2].x_name] = ['I1', 'I3'];
  state.tables.x_ref[0].x_none = ref('52', 'x_none');
  state.tables.x_ref[2].x_none = ref('51', 'x_none');
  edit(state);
  return state;
}
/** A link by the names of the two tables, as it was recorded: no lookup leads from one to the other. */
const byName = (type, body = NAME, alias = ' alias="j"') =>
  `<link-entity name="x_none" from="x_name" to="x_name"${alias} link-type="${type}">${body}</link-entity>`;
const FILLED = '<filter><condition attribute="x_name" operator="not-null"/></filter>';
const testedByName = (type, group = 'and', other = '') =>
  named(`<filter type="${group}">${other}${byName(type, FILLED, '')}</filter>`);
/** The rows of x_ref with a link to the row of a lookup. */
const refs = (body) => `<fetch><entity name="x_ref">${NAME}${ORDER}${body}</entity></fetch>`;
const byLookup = (type, table = 'x_none', body = '') =>
  `<link-entity name="${table}" from="${table}id" to="${table}" alias="j"${type && ` link-type="${type}"`}>${NAME}${body}</link-entity>`;
const OPEN_WITHOUT_SIGN_IN = {
  'lookup-outer': [refs(byLookup('outer')), 'F1/X2;F2;F3/I1;'],
  'lookup-inner': [refs(byLookup('inner')), 'F1/X2;F3/I1;'],
  // The portal sends an exists link as an ordinary join, which is an inner one.
  'lookup-exists': [refs(byLookup('exists').replace(NAME, '')), 'F1;F3;'],
  'lookup-default': [refs(byLookup('')), 'F1/X2;F3/I1;'],
  outer: [named(byName('outer')), 'I1/I1;I2;I3/I3;I4;'],
  'any-and': [testedByName('any'), 'I1;I3;'],
  'any-or': [testedByName('any', 'or', '<condition attribute="x_name" operator="eq" value="I2"/>'), 'I1;I2;I3;'],
};
const queriesOf = (cases) => Object.fromEntries(Object.entries(cases).map(([key, [xml]]) => [key, xml]));
const nested = `<link-entity name="x_case" from="x_name" to="x_name" link-type="outer">${byName('outer')}</link-entity>`;
/** The same reads in a form or a state that was not recorded for this visitor, and what the page then shows. */
const CLOSED_WITHOUT_SIGN_IN = {
  inner: [named(byName('inner')), ''],
  exists: [named(byName('exists', '')), ''],
  'lookup-any': [refs(`<filter>${byLookup('any').replace(NAME, '').replace(' alias="j"', '')}</filter>`), ''],
  'any-lookup': [inFilter('x_none', 'any', FILLED), ''],
  nested: [named(nested), 'I1;I2;I3;I4;'],
};

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  // @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: a visitor who is not signed in, Global Read on the listed table and no permission of any web role on the joined one: an outer join and an any-link by a name, an outer and an inner join by a lookup
  test(`without a sign-in Liquid reads a table without any permission in the recorded links (${pipeline})`, async (t) => {
    const { liquid } = await site(t, queriesOf(OPEN_WITHOUT_SIGN_IN), {
      observed,
      state: anonymousState(),
      anonymous: true,
    });
    for (const [key, [, rows]] of Object.entries(OPEN_WITHOUT_SIGN_IN)) {
      const answer = await liquid(key);
      assert.equal(answer.rows, rows, key);
      assert.doesNotMatch(answer.xml, /operator="null"|distinct/, key);
    }
  });

  // @test-kind security+unproven: an inner join by a name, an any-link by a lookup and a link by a name inside another one are not recorded for this visitor
  test(`without a sign-in every other Liquid join to a table without a permission shows no value (${pipeline})`, async (t) => {
    const forms = await site(t, queriesOf(CLOSED_WITHOUT_SIGN_IN), {
      observed,
      state: anonymousState(),
      anonymous: true,
    });
    for (const [key, [, rows]] of Object.entries(CLOSED_WITHOUT_SIGN_IN))
      assert.equal((await forms.liquid(key)).rows, rows, key);
    assert.deepEqual(await forms.findings('PERMISSION_JOIN_WITHOUT_READ'), []);
    // The developer is told for each page that the closed join is not recorded, and what to do.
    const told = await forms.findings('PERMISSION_JOIN_NOT_RECORDED');
    const pages = told.filter(({ table }) => table === 'x_none').map((entry) => entry.path);
    assert.deepEqual(
      pages.toSorted(),
      Object.keys(CLOSED_WITHOUT_SIGN_IN)
        .map((key) => `/${key}/`)
        .toSorted(),
    );
    assert.match(told[0].message, /is not recorded.*Add a table permission with Read on x_none/);
  });

  /** The permissions on x_none, and those they stand below, by their kind; `roles` are those of all but the last two kinds. */
  const permissionsOf = (kind, roles = ['Editors']) => {
    const person = { roles, field: 'x_visitor' };
    const relationship = { entity: 'x_acct', from: 'x_acct', to: 'x_acctid', many: false };
    const below = grant('none', 'x_none', 'parent', { roles, parentPermissionId: 'top', relationship });
    return {
      Contact: [grant('none', 'x_none', 'contact', person)],
      Global: [grant('none', 'x_none', 'global', { roles })],
      Parent: [grant('top', 'x_acct', 'contact', person), below],
      'Parent, below one without a web role,': [grant('top', 'x_acct', 'contact', { ...person, roles: [] }), below],
      'Global, without a web role,': [grant('none', 'x_none', 'global', { roles: [] })],
    }[kind];
  };
  /** x_ref with an outer or inner lookup join to x_none, and inside it an outer one to x_far, which no permission names. */
  const JOINS = {
    outer: [refs(byLookup('outer')), 'F1/X2;F2;F3/I1;'],
    inner: [refs(byLookup('inner')), 'F1/X2;F3/I1;'],
    deeper: [
      refs(byLookup('outer', 'x_none', byLookup('outer', 'x_far').replace('alias="j"', 'alias="k"'))),
      'F1/X2;F2;F3/I1;',
    ],
  };
  const withFar = (state) => {
    const { fields, relationships } = state.mappings.x_none;
    state.mappings.x_far = { ...state.mappings.x_none, logicalName: 'x_far', entitySet: 'x_fars', idColumn: 'x_farid' };
    Object.assign(state.mappings.x_far, { fields: { x_name: fields.x_name }, relationships: {} });
    fields.x_far = { dataverseType: 'lookup', targets: ['x_far'] };
    state.mappings.x_none.relationships = {
      ...relationships,
      x_far: { entity: 'x_far', from: 'x_far', to: 'x_farid', many: false },
    };
    state.tables.x_far = [{ x_farid: id('61'), x_name: 'Far' }];
    for (const row of state.tables.x_none) row.x_far = ref('61', 'x_far');
  };
  for (const kind of [
    'Contact',
    'Global',
    'Parent',
    'Parent, below one without a web role,',
    'Global, without a web role,',
  ])
    // @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: Global Read on the listed table, lookup joins to a table on which only another web role, or no web role, has a permission; a visitor who is not signed in, and a signed-in contact without that role. The inner and the deeper join were recorded for Contact and Parent
    test(`a ${kind} permission that is not the visitor's does not close a Liquid lookup join (${pipeline})`, async (t) => {
      for (const anonymous of [true, false]) {
        const { liquid, findings } = await site(t, queriesOf(JOINS), {
          observed,
          state: anonymousState((state) => {
            withFar(state);
            state.permissions.push(...permissionsOf(kind));
          }),
          anonymous,
        });
        for (const [key, [, expected]] of Object.entries(JOINS)) {
          const { rows, xml } = await liquid(key);
          assert.equal(rows, expected, `${key}, anonymous ${anonymous}`);
          assert.doesNotMatch(xml, /<filter|distinct/, key);
        }
        assert.deepEqual(await findings('PERMISSION_JOIN_NOT_RECORDED'), []);
      }
    });

  // @test-kind security: a permission of the visitor's own web roles still filters a Liquid join, also a Parent one through the web role above it
  test(`a permission of the visitor's own web role filters a Liquid join (${pipeline})`, async (t) => {
    const own = ['Member', 'Anonymous Users'];
    const without = (rules, id) => rules.map((rule) => (rule.id === id ? { ...rule, roles: [] } : rule));
    const switchedOff = permissionsOf('Parent').map((rule) => (rule.id === 'top' ? { ...rule, enabled: false } : rule));
    for (const [name, rules] of Object.entries({
      contact: permissionsOf('Contact', own),
      parent: permissionsOf('Parent', own),
      inherited: without(permissionsOf('Parent', own), 'none'),
      'below one that is switched off': switchedOff,
    }))
      for (const anonymous of [true, false]) {
        const { liquid } = await site(t, queriesOf(OPEN_WITHOUT_SIGN_IN), {
          observed,
          state: anonymousState((state) => {
            // I3 of x_none is another contact's row.
            state.tables.x_ref[2].x_none = ref('53', 'x_none');
            state.permissions.push(...rules);
          }),
          anonymous,
        });
        const { rows } = await liquid('lookup-outer');
        assert.match(rows, /F2;F3;$/, `${name}, anonymous ${anonymous}`);
        if (anonymous) assert.equal(rows, 'F1;F2;F3;', name);
      }
  });
}

const joinedByName = (table, type, body) =>
  `<link-entity name="${table}" from="x_name" to="x_name" link-type="${type}">${body}</link-entity>`;
const pairOfCases = (body) =>
  inFilterRaw(
    '<link-entity name="x_item_case" from="x_itemid" to="x_itemid" link-type="any" intersect="true">' +
      `<link-entity name="x_case" from="x_caseid" to="x_caseid" link-type="inner">${body}</link-entity></link-entity>`,
  );
const inFilterRaw = (body) => named(`<filter>${body}</filter>`);
const inAnyCase = (body) => inFilter('x_case', 'any', body);

for (const [pipeline, observed] of Object.entries(PIPELINES))
  // @test-kind security+observation: recorded 2026-12-23 and 2026-12-24, two runs or more, for a signed-in contact: an inner link directly inside an any link gets no filter where the visitor reads its table by a Contact permission or holds no permission for it, behind a many-to-many pair and behind a lookup
  test(`an inner link directly inside an any link is not checked under Contact scope or without a permission (${pipeline})`, async (t) => {
    // X3 is another contact's row of x_case, on I1.
    const queries = {
      pair: pairOfCases(isNamed('X3')),
      none: inAnyCase(joinedByName('x_none', 'inner', isNamed('X3'))),
    };
    const { api, liquid, findings } = await site(t, queries, { observed });
    for (const [key, xml] of Object.entries(queries)) {
      assert.deepEqual(namesOf(await api(xml)), ['I1'], key);
      assert.equal((await liquid(key)).rows, 'I1;', key);
    }
    const reported = (await findings('PERMISSION_ANY_LINK_UNCHECKED')).map(({ table }) => table);
    for (const table of ['x_case', 'x_none']) assert.ok(reported.includes(table), table);
  });

for (const [pipeline, observed] of Object.entries(PIPELINES))
  // @test-kind security+unproven: an outer link inside an any link and a table under another scope were not recorded
  test(`an outer link or an Account table inside an any link keeps its permission (${pipeline})`, async (t) => {
    const account = inAnyCase(
      `<link-entity name="x_acct" from="x_acctid" to="x_acct" link-type="inner">${isNamed('X3')}</link-entity>`,
    );
    const { api, liquid } = await site(t, { account }, { observed });
    assert.deepEqual(namesOf(await api(account)), []);
    assert.equal((await liquid('account')).rows, '');
    assert.deepEqual(namesOf(await api(inAnyCase(joinedByName('x_none', 'outer', '')))), unreadable('x_none'));
  });
