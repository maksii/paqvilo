// @test-kind contract: a query copies rows only when it can read one of their computed columns; every answer must equal the one of a store that always copies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { readFixture } from './read-projection-fixture.mjs';

const text = { dataverseType: 'nvarchar' };
const integer = { dataverseType: 'int' };
const id = (kind, n) => `${kind}0000000-0000-4000-8000-00000000000${n}`;
const mappings = {
  x_parent: {
    logicalName: 'x_parent',
    entitySet: 'x_parents',
    idColumn: 'x_parentid',
    nameColumn: 'x_name',
    fields: { x_name: text, x_rate: integer, x_rank: integer },
  },
  x_item: {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    relationships: { x_parentid: { entity: 'x_parent', from: 'x_parentid', to: 'x_parentid', many: false } },
    fields: {
      x_name: text,
      x_amount: integer,
      x_total: integer,
      x_label: text,
      x_parentid: { dataverseType: 'lookup' },
    },
  },
};
const parent = (n) => ({ id: id(1, n), logical_name: 'x_parent' });
// x_total holds a stale stored value on one row, between other columns; x_label and x_rank are never stored.
const tables = {
  x_parent: [
    { x_parentid: id(1, 1), x_name: 'North', x_rate: 3 },
    { x_parentid: id(1, 2), x_name: 'South', x_rate: 1 },
  ],
  x_item: [
    { x_itemid: id(2, 1), x_total: 999, x_name: 'b', x_amount: 2, x_parentid: parent(1) },
    { x_itemid: id(2, 2), x_name: 'a', x_amount: 5, x_parentid: parent(2) },
    { x_itemid: id(2, 3), x_name: 'c', x_amount: 1, x_parentid: parent(1) },
    { x_itemid: id(2, 4), x_name: 'a', x_amount: 2 },
  ],
};
const COMPUTED = { x_item: ['x_total', 'x_label'], x_parent: ['x_rank'] };
const provider = {
  columnsOf: (logical) => COMPUTED[logical] ?? [],
  compute: (_logical, column, { row }) => {
    if (column === 'x_total') return row.x_amount * 10;
    if (column === 'x_label') return `${row.x_name}:${row.x_total}`;
    return row.x_rate + 1;
  },
};

/** The fixture's store; `copies()` counts the row copies made and `always(run)` runs with a copy for every query. */
async function computedStore(t) {
  const fixture = await readFixture(t, { mappings, tables });
  const { store } = fixture;
  store.setComputedColumns('invented', provider);
  let copied = 0;
  const { withComputed } = store;
  store.withComputed = function (logical, rows) {
    if (this.computedColumns(logical)) copied += rows.length;
    return withComputed.call(this, logical, rows);
  };
  const copies = () => {
    const count = copied;
    copied = 0;
    return count;
  };
  const always = async (run) => {
    store.readsComputed = () => true;
    try {
      return await run();
    } finally {
      delete store.readsComputed;
    }
  };
  return { ...fixture, store, copies, always };
}

// An answer with its key order and property descriptors, or the refusal of the query.
async function observed(run) {
  try {
    const answer = await run();
    const rows = answer?.entities ?? answer?.value ?? [];
    return { json: JSON.stringify(answer), properties: rows.map((row) => Object.getOwnPropertyDescriptors(row)) };
  } catch (error) {
    return { refused: `${error.code}: ${error.message}` };
  }
}

const attribute = (name, more = '') => `<attribute name="${name}"${more}/>`;
const filter = (condition) => `<filter>${condition}</filter>`;
const link = (body, more = '') =>
  `<link-entity name="x_parent" from="x_parentid" to="x_parentid" alias="p"${more}>${body}</link-entity>`;
const product = (...lists) =>
  lists.reduce((rows, list) => rows.flatMap((row) => list.map((item) => [...row, item])), [[]]);

const FETCHES = [
  ...product(
    ['', ' distinct="true"'],
    [
      '',
      '<all-attributes/>',
      attribute('x_name'),
      attribute('x_total'),
      attribute('x_name') + attribute('x_label', ' alias="shown"'),
      attribute('x_parentidname'),
    ],
    [
      '',
      filter('<condition attribute="x_amount" operator="gt" value="1"/>'),
      filter('<condition attribute="x_total" operator="ge" value="20"/>'),
      filter('<condition attribute="x_label" operator="like" value="a%"/>'),
      filter('<condition attribute="x_amount" operator="lt" valueof="x_total"/>'),
      filter('<condition entityname="p" attribute="x_rank" operator="eq" value="4"/>'),
    ],
    ['', '<order attribute="x_name"/>', '<order attribute="x_total" descending="true"/>'],
    [
      '',
      link(''),
      link(attribute('x_name')),
      link(attribute('x_rank'), ' link-type="outer"'),
      link('<all-attributes/>'),
      link(filter('<condition attribute="x_rank" operator="eq" value="2"/>'), ' link-type="any"'),
    ],
  ).map(([fetch, ...parts]) => `<fetch${fetch}><entity name="x_item">${parts.join('')}</entity></fetch>`),
  ...product(
    ['x_amount', 'x_total', 'x_label', 'x_name'],
    ['sum', 'max', 'countcolumn', 'count'],
    ['', attribute('x_name', ' groupby="true" alias="g"'), attribute('x_label', ' groupby="true" alias="g"')],
  ).map(
    ([column, aggregate, group]) =>
      `<fetch aggregate="true"><entity name="x_item">${attribute(column, ` aggregate="${aggregate}" alias="v"`)}${group}</entity></fetch>`,
  ),
];

const QUERIES = [
  ...product(
    [null, 'x_name', 'x_name,x_total', 'x_label'],
    [null, 'x_amount gt 1', 'x_total ge 20', "startswith(x_label,'a')", 'x_parentid/x_rank eq 4', "x_name eq 'a'"],
    [null, 'x_name', 'x_total desc', 'x_parentid/x_rank'],
    [null, 'x_parentid', 'x_parentid($select=x_name)', 'x_parentid($select=x_rank)'],
  ).map(([$select, $filter, $orderby, $expand]) => ({ $select, $filter, $orderby, $expand })),
  { $apply: 'aggregate(x_total with sum as v)' },
  { $apply: 'aggregate(x_amount with sum as v)' },
  { $apply: 'groupby((x_name),aggregate(x_amount with max as v))' },
  { $apply: 'groupby((x_label))' },
  { $apply: "filter(x_name eq 'a')" },
  { $apply: "filter(x_name eq 'groupby((x))')" },
  { $apply: 'filter(x_total ge 20)/aggregate(x_amount with sum as v)' },
  { $filter: '@p gt 20', '@p': 'x_total', $select: 'x_name' },
  { $select: 'x_name', $filter: 'x_amount gt (' },
].map((params) => Object.fromEntries(Object.entries(params).filter(([, value]) => value != null)));

const COMPUTED_NAME = /x_total|x_label|x_rank/;

test('FetchXML answers the same values, keys and properties as a store that copies every row', async (t) => {
  const { store, copies, always } = await computedStore(t);
  let uncopied = 0;
  for (const profile of [{}, { dataverseWebApi: true, profile: 'webapi' }])
    for (const xml of FETCHES) {
      const run = () => store.fetchXml(xml, { admin: true }, profile);
      const expected = await observed(() => always(run));
      copies();
      assert.deepEqual(await observed(run), expected, xml);
      const copied = copies();
      if (!copied && !expected.refused) uncopied++;
      if (COMPUTED_NAME.test(xml) && !expected.refused) assert.ok(copied > 0, xml);
    }
  assert.ok(uncopied > 50, `${uncopied} queries read stored rows`);
});

test('OData queries answer the same values, keys and properties as a store that copies every row', async (t) => {
  const { store, copies, always, request } = await computedStore(t);
  let uncopied = 0;
  for (const params of QUERIES) {
    const label = JSON.stringify(params);
    const run = () => store.query('x_item', params, { admin: true });
    const expected = await observed(() => always(run));
    copies();
    assert.deepEqual(await observed(run), expected, label);
    const copied = copies();
    if (!copied && !expected.refused) uncopied++;
    if (COMPUTED_NAME.test(label) && !expected.refused) assert.ok(copied > 0, label);
    const read = async () => {
      const response = await request('GET', `/x_items?${new URLSearchParams(params)}`);
      return `${response.status} ${(await response.text()).replaceAll(/W\/\\"\d+\\"/g, '')}`;
    };
    assert.equal(await read(), await always(read), label);
  }
  assert.ok(uncopied > 10, `${uncopied} queries read stored rows`);
});

test('a query that names no computed column copies no row, one that can read one copies its table once', async (t) => {
  const { store, copies } = await computedStore(t);
  const copied = (body) => {
    copies();
    store.fetchXml(`<fetch><entity name="x_item">${body}</entity></fetch>`, { admin: true });
    return copies();
  };
  assert.equal(copied(attribute('x_name')), 0);
  assert.equal(copied(attribute('x_name') + link(attribute('x_name'))), 0);
  assert.equal(copied(attribute('x_name') + link(attribute('x_rank'))), tables.x_parent.length);
  assert.equal(copied(attribute('x_total')), tables.x_item.length);
  assert.equal(copied(''), tables.x_item.length);
  // A computed primary name is read without being named, as the label of a reference or of a group.
  store.setComputedColumns('names', { columnsOf: (name) => (name === 'x_item' ? ['x_name'] : []), compute: () => 'n' });
  assert.equal(copied(attribute('x_amount')), tables.x_item.length);
});

test('Liquid reads the same values whatever an earlier fetch of the render selected', async (t) => {
  const { store, always } = await computedStore(t);
  const fetch = (name, body) =>
    `{% fetchxml ${name} %}<fetch><entity name="x_item">${body}<order attribute="x_itemid"/></entity></fetch>{% endfetchxml %}`;
  const show = (name) =>
    `{% for r in ${name}.results.entities %}{{ r.x_name }}|{{ r.x_total }}|{{ r['x_label'] }}|{{ r.x_amount }};{% endfor %}\n`;
  const page = {
    id: 'home',
    name: 'Home',
    url: '/',
    metadata: {},
    html: [
      fetch('plain', attribute('x_name')) + show('plain'),
      fetch('whole', '<all-attributes/>') + show('whole'),
      fetch('named', attribute('x_name') + attribute('x_total')) + show('named'),
      fetch('again', attribute('x_name')) + show('again'),
    ].join(''),
  };
  const render = async () => {
    const renderer = createPortalRenderer(
      { website: {}, settings: {}, snippets: {}, templates: {}, records: [], pageTemplates: [], pages: [page] },
      { fetchXml: (xml, _user, _request, options) => store.fetchXml(xml, { admin: true }, options) },
    );
    return (await renderer.renderPage('/')).html;
  };
  const html = await render();
  assert.equal(html, await always(render));
  assert.ok(html.includes('b|||;a|||;c|||;a|||;\nb|20|b:20|2;'), html);
  assert.ok(html.includes('b|20||;a|50||;c|10||;a|20||;\nb|||;a|||;'), html);
});
