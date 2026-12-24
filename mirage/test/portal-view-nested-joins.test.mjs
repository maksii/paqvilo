// @test-kind observation: recorded 2026-12-24, two agreeing runs on rebuilt rows, on a Power Pages site: views with a join inside a join, both outer and through lookups, in a list, a subgrid and an entityview, beside Liquid and /_api FetchXML
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';
import { contactGrant, id, joinedViewSite, view, VISITOR } from './support/joined-view-site.mjs';

const PIPELINES = { default: undefined, 'native-classic': { tablePermissionQueryPipeline: 'native-classic' } };
const NAME = '<attribute name="x_name"/>';
const through = (table, alias, body = '') =>
  `<link-entity name="${table}" from="${table}id" to="${table}" alias="${alias}" link-type="outer">${NAME}${body}</link-entity>`;
const columns = ['x_name', 'a.x_name', 'b.x_name'];
const VIEWS = {
  // The first joined table is Global, the one inside it has Contact scope.
  global: view(through('x_item', 'a', through('x_case', 'b')), { columns }),
  // Contact scope, then Contact and Account scope.
  scoped: view(through('x_case', 'a', through('x_acct', 'b')), { columns }),
};
const lookup = (table) => ({ dataverseType: 'lookup', targets: [table] });
const ref = (tail, table) => ({ id: id(tail), logical_name: table });
/** Rows of x_ref: [name, its item, its case]. X1 is the visitor's own case (21) and account row (31), X3 foreign (23, 33). */
const REFS = [
  ['H1', '12', '21'],
  ['H2', '13', '22'],
  ['H3', '14', '24'],
  ['H4', null, null],
  ['H5', null, '23'],
  ['H6', null, '25'],
];
function edit(state) {
  const { mappings, tables } = state;
  mappings.x_item.fields.x_case = lookup('x_case');
  mappings.x_item.relationships.x_case = { entity: 'x_case', from: 'x_case', to: 'x_caseid', many: false };
  mappings.x_case.fields.x_acct = lookup('x_acct');
  mappings.x_case.relationships.x_acct = { entity: 'x_acct', from: 'x_acct', to: 'x_acctid', many: false };
  tables.x_item = [
    ['I1', '11', null],
    ['P1', '12', '21'],
    ['P2', '13', '23'],
    ['P3', '14', null],
  ].map(([x_name, tail, target]) => ({
    x_itemid: id(tail),
    x_name,
    ...(target && { x_case: ref(target, 'x_case') }),
  }));
  // The recorded second table holds a Contact and an Account permission.
  state.permissions.push(contactGrant('acct-contact', 'x_acct'));
  tables.x_acct.push({ ...tables.x_acct[2], x_acctid: id('34'), x_name: 'X4' });
  const [own, , foreign] = tables.x_case;
  tables.x_case.push({ ...own, x_caseid: id('24'), x_name: 'X5' }, { ...foreign, x_caseid: id('25'), x_name: 'X4' });
  const inner = { 21: '31', 22: '33', 23: '31', 25: '34' };
  for (const row of tables.x_case) {
    const target = inner[row.x_caseid.slice(-2)];
    if (target) row.x_acct = ref(target, 'x_acct');
  }
  tables.x_ref = REFS.map(([x_name, item, own_case], index) => ({
    x_refid: id(`e${index + 1}`),
    x_name,
    ...(item && { x_item: ref(item, 'x_item') }),
    ...(own_case && { x_case: ref(own_case, 'x_case') }),
  }));
}
const elements = (node, name) => [
  ...node.children.filter((child) => child.name === name),
  ...node.children.flatMap((child) => elements(child, name)),
];
/** What a grid shows: every row with the values of both joins, '-' where one is empty. */
const shown = (body) =>
  body.Records.map(({ Attributes }) =>
    columns
      .map((name) => {
        const value = Attributes.find((attribute) => attribute.Name === name);
        return value?.DisplayValue ?? value?.Value ?? '-';
      })
      .join(' '),
  );

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  test(`a list shows the foreign values of a join inside a join and sends no permission filter (${pipeline})`, async (t) => {
    const { list } = await joinedViewSite(t, { views: VIEWS, observed, edit });
    const global = await list('global');
    assert.deepEqual(shown(global.body), ['H1 P1 X1', 'H2 P2 X3', 'H3 P3 -', 'H4 - -', 'H5 - -', 'H6 - -']);
    const scoped = await list('scoped');
    assert.deepEqual(shown(scoped.body), ['H1 X1 X1', 'H2 X2 X3', 'H3 X5 -', 'H4 - -', 'H5 X3 X1', 'H6 X4 X4']);
    for (const { sent } of [global, scoped])
      for (const link of elements(parseXmlDocument(sent, { root: 'fetch' }), 'link-entity'))
        assert.ok(!link.children.some((child) => child.name === 'filter'), sent);
  });

  test(`a search and a sort of a list with a join inside a join use the listed table (${pipeline})`, async (t) => {
    const { list } = await joinedViewSite(t, { views: VIEWS, observed, edit });
    for (const search of ['X1', 'X3']) assert.deepEqual((await list('global', { search })).rows, [], search);
    assert.deepEqual(shown((await list('global', { search: 'H2' })).body), ['H2 P2 X3']);
    const orders = ({ sent }) =>
      elements(parseXmlDocument(sent, { root: 'fetch' }), 'order').map((node) => ({ ...node.attrs }));
    assert.deepEqual(orders(await list('global', { sortExpression: 'a.x_name DESC' })), []);
    const inner = await list('global', { sortExpression: 'b.x_name DESC' });
    assert.deepEqual(orders(inner), [{ attribute: 'x_name', descending: 'true' }]);
    assert.deepEqual(
      shown(inner.body).map((row) => row.slice(0, 2)),
      ['H6', 'H5', 'H4', 'H3', 'H2', 'H1'],
    );
  });

  test(`an entityview and a subgrid show the same foreign values, Liquid and the Web API none (${pipeline})`, async (t) => {
    const show = `{% for r in q.results.entities %}{{ r.x_name }} {{ r['a.x_name'] | default: '-' }} {{ r['b.x_name'] | default: '-' }};{% endfor %}`;
    const liquid = Object.fromEntries(
      Object.entries(VIEWS).flatMap(([key, { fetchXml }], index) => [
        [`${key}-tag`, `{% fetchxml q %}${fetchXml}{% endfetchxml %}${show}`],
        [
          `${key}-both`,
          `{% entityview id: 'a0000000-0000-4000-8000-0000000000${10 + index}' %}${show.replace('q.results.entities', 'entityview.records')}{% endentityview %}`,
        ],
      ]),
    );
    const site = await joinedViewSite(t, {
      views: VIEWS,
      subgrids: Object.fromEntries(
        Object.entries(VIEWS).map(([key, listed]) => [key, { view: listed, relationship: '' }]),
      ),
      liquid,
      observed,
      edit,
    });
    const open = {
      global: ['H1 P1 X1', 'H2 P2 X3', 'H3 P3 -', 'H4 - -', 'H5 - -', 'H6 - -'],
      scoped: ['H1 X1 X1', 'H2 X2 X3', 'H3 X5 -', 'H4 - -', 'H5 X3 X1', 'H6 X4 X4'],
    };
    for (const [key, rows] of Object.entries(open)) {
      assert.deepEqual(shown((await site.subgrid(key)).body), rows, key);
      assert.equal((await site.get(`/${key}-both/`)).body.trim(), `${rows.join(';')};`, key);
    }
    const closed = {
      global: 'H1 P1 X1;H2 P2 -;H3 P3 -;H4 - -;H5 - -;H6 - -;',
      scoped: 'H1 X1 X1;H2 X2 -;H3 X5 -;H4 - -;H5 - -;H6 - -;',
    };
    for (const [key, rows] of Object.entries(closed)) {
      assert.equal((await site.get(`/${key}-tag/`)).body.trim(), rows, key);
      // x_item is not enabled for the Web API of this site.
      if (key === 'global') continue;
      const api = await site.get(`/_api/x_refs?fetchXml=${encodeURIComponent(VIEWS[key].fetchXml)}`);
      const names = JSON.parse(api.body).value.map((row) => columns.map((name) => row[name] ?? '-').join(' '));
      assert.equal(`${names.join(';')};`, rows, key);
    }
  });
}

// ---- a table without any permission, children of a joined table, and a third level
const MARK = '<attribute name="x_mark"/>';
const down = (table, alias, body = '') => through(table, alias, MARK + body);
const childrenOf = (table, alias) =>
  `<link-entity name="${table}" from="x_item" to="x_itemid" alias="${alias}" link-type="outer">${NAME}${MARK}</link-entity>`;
const parts = (body) => view(through('x_item', 'a', body), { columns: ['x_name', 'a.x_name', 'b.x_name', 'b.x_mark'] });
const CASE_FILTER = `<filter type="and"><filter type="or"><link-entity name="contact" from="contactid" to="x_visitor" link-type="any"><filter><condition attribute="contactid" operator="eq" value="${VISITOR}" /></filter></link-entity></filter></filter>`;
const REFUSED = { code: '90040120', message: "You don't have permission to read the x_none table." };
/**
 * Each view, the rows [listed row, every joined value below the first join] of the grids, of Liquid and of the Web API (null
 * where it refuses the table), the tables of the finding and whether Liquid filters x_case.
 */
const CASES = {
  'a table without a permission inside a Global one': {
    view: parts(down('x_none', 'b')),
    grids: ['S1 X1', 'S2 X3'],
    liquid: ['S1 X1', 'S2 X3'],
    api: null,
    open: ['x_none'],
  },
  'the children of a joined row': {
    view: parts(childrenOf('x_case', 'b')),
    only: 'S1',
    grids: ['S1 X1', 'S1 X2', 'S1 X3'],
    liquid: ['S1 X1', 'S1 X2'],
    api: ['S1 X1', 'S1 X2'],
    open: ['x_case'],
    filtered: true,
  },
  'the children of a joined row in a table without a permission': {
    view: parts(childrenOf('x_none', 'b')),
    only: 'S1',
    grids: ['S1 X1', 'S1 X2', 'S1 X3'],
    liquid: ['S1 X1', 'S1 X2', 'S1 X3'],
    api: null,
    open: ['x_none'],
  },
  'a table without a permission on the third level': {
    view: view(through('x_item', 'a', down('x_case', 'b', down('x_none', 'c'))), {
      columns: ['x_name', 'a.x_name', 'b.x_name', 'b.x_mark', 'c.x_name', 'c.x_mark'],
    }),
    third: true,
    grids: ['S1 X1 X1', 'S2 X3 X3'],
    liquid: ['S1 X1 X1', 'S2 - -'],
    api: null,
    open: ['x_case', 'x_none'],
    filtered: true,
  },
};
const cell = ({ Attributes }, name) => {
  const value = Attributes.find((attribute) => attribute.Name === name);
  return value?.DisplayValue ?? value?.Value ?? '-';
};
/** The site of a case: S1 leads to X1 of every table and S2 to the foreign X3; the item of S1 has the children X1 to X3. */
async function caseSite(t, { view: listed, only, third }, observed) {
  const inner = third ? ['b.x_name', 'c.x_name'] : ['b.x_name'];
  const cells = (row) => ['x_name', ...inner].map((name) => `{{ ${row}['${name}'] | default: '-' }}`).join(' ');
  const site = await joinedViewSite(t, {
    views: { nested: listed },
    subgrids: { Nested: { view: listed, relationship: 'x_item_refs' } },
    liquid: {
      tag: `{% fetchxml q %}${listed.fetchXml}{% endfetchxml %}{% for r in q.results.entities %}${cells('r')};{% endfor %}`,
      grid: `{% entityview id: 'a0000000-0000-4000-8000-000000000010' %}{% for r in entityview.records %}${cells('r')};{% endfor %}{% endentityview %}`,
    },
    files: {
      'portal/sitesetting.yml': ['x_ref', 'x_item', 'x_case', 'x_none']
        .flatMap((table) => [
          `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'`,
          `- adx_name: Webapi/${table}/fields\n  adx_value: '${table}id,x_name,x_mark'`,
        ])
        .join('\n'),
    },
    observed,
    edit: ({ mappings, tables }) => {
      for (const table of ['x_case', 'x_none']) {
        mappings[table].fields.x_mark = { dataverseType: 'nvarchar', label: 'Mark' };
        mappings.x_item.fields[table] = lookup(table);
        mappings.x_item.relationships[table] = { entity: table, from: table, to: `${table}id`, many: false };
        for (const row of tables[table]) row.x_mark = `M${row.x_name}`;
      }
      mappings.x_case.fields.x_none = lookup('x_none');
      mappings.x_case.relationships.x_none = { entity: 'x_none', from: 'x_none', to: 'x_noneid', many: false };
      tables.x_case.forEach((row, index) => {
        row.x_none = ref(`4${index + 1}`, 'x_none');
      });
      tables.x_item = [
        ['P1', '11', 1],
        ['P2', '12', 3],
      ].map(([x_name, tail, target]) => ({
        x_itemid: id(tail),
        x_name,
        x_case: ref(`2${target}`, 'x_case'),
        x_none: ref(`4${target}`, 'x_none'),
      }));
      tables.x_ref = [
        ['S1', '11'],
        ['S2', '12'],
      ]
        .filter(([x_name]) => !only || x_name === only)
        .map(([x_name, item], index) => ({ x_refid: id(`e${index + 1}`), x_name, x_item: ref(item, 'x_item') }));
    },
  });
  const fromGrid = (answer) =>
    answer.body.Records.map((record) => ['x_name', ...inner].map((name) => cell(record, name)).join(' '));
  const fromPage = async (route) => {
    const { status, body } = await site.get(route);
    assert.equal(status, 200);
    return { rows: body.trim().split(';').slice(0, -1).toSorted(), sent: site.sent.at(-1) };
  };
  return { ...site, inner, fromGrid, fromPage };
}
const linksOf = (sent) => elements(parseXmlDocument(sent, { root: 'fetch' }), 'link-entity');
const ordersOf = (sent) =>
  elements(parseXmlDocument(sent, { root: 'fetch' }), 'order').map(({ attrs }) => [
    attrs.attribute,
    attrs.descending === 'true',
  ]);
const compact = (xml) => xml.replaceAll(/>\s+</g, '><');

for (const [pipeline, observed] of Object.entries(PIPELINES))
  for (const [label, expected] of Object.entries(CASES))
    test(`${label} (${pipeline})`, async (t) => {
      const site = await caseSite(t, expected, observed);
      const authored = linksOf(expected.view.fetchXml);
      const unfiltered = (sent) => {
        const links = linksOf(sent).filter(({ attrs }) => !attrs.alias.startsWith('generated_'));
        assert.equal(links.length, authored.length);
        for (const link of links) assert.ok(!link.children.some(({ name }) => name === 'filter'), sent);
      };

      await t.test('a list', async () => {
        const listed = await site.list('nested');
        assert.deepEqual([listed.status, site.fromGrid(listed).toSorted()], [200, expected.grids]);
        assert.equal(listed.count, expected.grids.length);
        unfiltered(listed.sent);
        const reported = await site.findings('PERMISSION_VIEW_JOIN_UNCHECKED');
        assert.deepEqual(reported.map(({ table }) => table).toSorted(), expected.open);
        for (const { message } of reported) assert.match(message, /The portal applies no table permission/);
      });

      await t.test('a subgrid', async () => {
        const listed = await site.subgrid('Nested');
        // Its parent row is the item of S1.
        const rows = expected.grids.filter((row) => row.startsWith('S1'));
        assert.deepEqual([listed.status, site.fromGrid(listed).toSorted()], [200, rows]);
        unfiltered(listed.sent);
        assert.match(
          compact(listed.sent),
          new RegExp(
            `<link-entity name="x_item" from="x_itemid" to="x_item" alias="generated_alias_x_item_\\d+"><filter type="and"><condition attribute="x_itemid" operator="eq" value="${id('11')}" /></filter></link-entity></entity></fetch>$`,
          ),
        );
      });

      await t.test('an entityview', async () => {
        const { rows, sent } = await site.fromPage('/grid/');
        assert.deepEqual(rows, expected.grids);
        unfiltered(sent);
      });

      await t.test('Liquid fetchxml', async () => {
        const { rows, sent } = await site.fromPage('/tag/');
        assert.deepEqual(rows, expected.liquid);
        const filters = linksOf(sent).filter((link) => link.children.some(({ name }) => name === 'filter'));
        assert.deepEqual(
          filters.map(({ attrs }) => attrs.name),
          expected.filtered ? ['x_case', 'contact'] : [],
        );
        if (expected.filtered) assert.ok(compact(sent).includes(CASE_FILTER), sent);
      });

      await t.test('the Web API', async () => {
        const { status, body } = await site.get(`/_api/x_refs?fetchXml=${encodeURIComponent(expected.view.fetchXml)}`);
        if (!expected.api) {
          const { code, message } = JSON.parse(body).error;
          assert.deepEqual([status, { code, message }], [403, REFUSED]);
          return;
        }
        assert.equal(status, 200, body);
        const rows = JSON.parse(body).value.map((row) => `${row.x_name} ${row['b.x_name'] ?? '-'}`);
        assert.deepEqual(rows.toSorted(), expected.api);
      });

      await t.test('the search and the sort of a list', async () => {
        assert.deepEqual((await site.list('nested', { search: 'X3' })).body.Records, []);
        const sorted = async (sortExpression) => {
          const answer = await site.list('nested', { sortExpression });
          assert.deepEqual([answer.status, answer.count], [200, expected.grids.length], sortExpression);
          return ordersOf(answer.sent);
        };
        assert.deepEqual(await sorted('a.x_name DESC'), []);
        for (const alias of expected.third ? ['b', 'c'] : ['b']) {
          assert.deepEqual(await sorted(`${alias}.x_name DESC`), [['x_name', true]]);
          // The listed table has no x_mark, so the order of the view stays.
          assert.deepEqual(await sorted(`${alias}.x_mark DESC`), [['x_name', false]]);
        }
      });
    });

test('the Web API refuses a column of a nested join that its table does not list', async (t) => {
  const { view: listed } = CASES['the children of a joined row'];
  const site = await joinedViewSite(t, {
    edit: ({ mappings }) => {
      mappings.x_case.fields.x_mark = { dataverseType: 'nvarchar', label: 'Mark' };
    },
    files: {
      'portal/item.sitesetting.yml':
        "- adx_name: Webapi/x_item/enabled\n  adx_value: 'true'\n- adx_name: Webapi/x_item/fields\n  adx_value: 'x_itemid,x_name'",
    },
  });
  const { status, body } = await site.get(`/_api/x_refs?fetchXml=${encodeURIComponent(listed.fetchXml)}`);
  const { code, message } = JSON.parse(body).error;
  assert.deepEqual(
    [status, code, message],
    [403, '90040101', 'Attribute x_mark in table x_case is not enabled for Web Api.'],
  );
});
