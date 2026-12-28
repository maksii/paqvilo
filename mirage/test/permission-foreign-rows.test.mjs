// @test-kind security: a filter of the request narrows the rows that the table permissions allow and never adds a foreign one
import test from 'node:test';
import assert from 'node:assert/strict';
import { grant, id, joinedViewSite, view, VISITOR } from './support/joined-view-site.mjs';

const FOREIGN = 'F2';
const OWN = ['F1', 'F3', 'F4'];
const named = (name, operator = 'eq') => `<condition attribute="x_name" operator="${operator}" value="${name}"/>`;
const filter = (type, ...parts) => `<filter type="${type}">${parts.join('')}</filter>`;
const throughLookup = `<condition entityname="up" attribute="x_name" operator="eq" value="I2"/>`;
const upLink = '<link-entity name="x_item" from="x_itemid" to="x_item" alias="up" link-type="outer"/>';

/** An OData filter that names the foreign row, and the own rows that it selects. */
const ODATA = {
  "x_name eq 'F2'": [],
  "x_name eq 'F1' or x_name eq 'F2'": ['F1'],
  "x_name eq 'F2' or x_name eq 'F3' and startswith(x_name,'F')": ['F3'],
  "startswith(x_name,'F') and (x_name eq 'F1' or x_name eq 'F2')": ['F1'],
  "(x_name eq 'F2' or (x_name eq 'F4' and (x_name eq 'F4' or x_name eq 'F2'))) or x_name eq 'F1'": ['F1', 'F4'],
  "not (x_name eq 'F1')": ['F3', 'F4'],
  "not (x_name eq 'F1') or x_name eq 'F2'": ['F3', 'F4'],
  "not contains(x_name,'1') or x_name eq 'F2'": ['F3', 'F4'],
  "contains(x_name,'2') or endswith(x_name,'4')": ['F4'],
  "x_item/x_name eq 'I2'": [],
  "x_item/x_name eq 'I2' or x_name eq 'F1'": ['F1'],
  "x_name ne null or x_name eq 'F2'": OWN,
};
/** The same for FetchXML: the filter, the own rows and the link that it needs. */
const FETCH = [
  [filter('or', named('F2')), []],
  [filter('or', named('F1'), named('F2')), ['F1']],
  [filter('or', named('F2'), filter('and', named('F3'), named('F%', 'like'))), ['F3']],
  [filter('and', named('F%', 'like'), filter('or', named('F1'), named('F2'))), ['F1']],
  [filter('or', named('F1', 'ne'), named('F2')), ['F3', 'F4']],
  [filter('or', named('%2%', 'like'), named('%4%', 'like')), ['F4']],
  [filter('or', named('F1', 'not-like'), named('F2')), ['F3', 'F4']],
  [filter('or', throughLookup, named('F1')), ['F1'], upLink],
];
const query = ([condition, , link = '']) =>
  `<fetch><entity name="x_ref"><attribute name="x_refid"/><attribute name="x_name"/><order attribute="x_name"/>${condition}${link}</entity></fetch>`;
const views = Object.fromEntries(
  FETCH.map(([condition, , link = ''], index) => [`v${index}`, view(condition + link, { columns: ['x_name'] })]),
);
const liquid = Object.fromEntries(
  FETCH.map((entry, index) => [
    `q${index}`,
    `{% fetchxml q %}${query(entry)}{% endfetchxml %}{% for r in q.results.entities %}{{ r.x_name }};{% endfor %}`,
  ]),
);

/** F2 belongs to a row that no permission reaches; the others to one that four Parent permissions reach. */
function edit(state) {
  state.permissions = state.permissions.filter(({ entity }) => !['x_ref', 'x_item'].includes(entity));
  const relationship = { entity: 'x_item', from: 'x_item', to: 'x_itemid', many: false };
  for (const index of [1, 2, 3, 4]) {
    const field = `x_v${index}`;
    state.mappings.x_item.fields[field] = { dataverseType: 'lookup', targets: ['contact'] };
    state.tables.x_item[0][field] = { id: VISITOR, logical_name: 'contact' };
    state.permissions.push(
      grant(`item-${index}`, 'x_item', 'contact', { field }),
      grant(`ref-${index}`, 'x_ref', 'parent', { parentPermissionId: `item-${index}`, relationship }),
    );
  }
  state.tables.x_item.push({ x_itemid: id('12'), x_name: 'I2' });
  const [first] = state.tables.x_ref;
  state.tables.x_ref.push({ ...first, x_refid: id('e4'), x_name: 'F4' });
  state.tables.x_ref.find((row) => row.x_name === FOREIGN).x_item = { id: id('12'), logical_name: 'x_item' };
}
const files = {
  'portal/item.sitesetting.yml':
    "- adx_name: Webapi/x_item/enabled\n  adx_value: 'true'\n- adx_name: Webapi/x_item/fields\n  adx_value: 'x_itemid,x_name'",
};

// A plug-in step on the read gets the query of the portal, so the rows then come from that query.
for (const [pipeline, step] of [
  ['default', false],
  ['default', true],
  ['native-classic', false],
])
  test(`no filter of a request reaches a foreign row (${pipeline}, ${step ? 'with' : 'without'} a step)`, async (t) => {
    // With its values, the answer of an $apply shows whose rows it read.
    const observed = {
      webApiApply: 'local',
      ...(pipeline === 'default' ? {} : { tablePermissionQueryPipeline: pipeline }),
    };
    const site = await joinedViewSite(t, { views, liquid, edit, files, observed });
    if (!step)
      site.app.store.setPluginPipeline(
        () => {},
        () => false,
      );
    const api = async (query) => {
      const { status, body } = await site.get(`/_api/x_refs?${new URLSearchParams(query)}`);
      assert.equal(status, 200, `${JSON.stringify(query)} ${body}`);
      assert.doesNotMatch(body, /F2/, JSON.stringify(query));
      return JSON.parse(body);
    };
    const rows = (value) => value.map((row) => row.x_name).toSorted();
    for (const [condition, own] of Object.entries(ODATA)) {
      const listed = await api({ $select: 'x_name', $filter: condition, $count: 'true' });
      assert.deepEqual([rows(listed.value), listed['@odata.count']], [own, own.length], condition);
      // The answer is the same with a step: each row has its key and its ETag.
      assert.ok(
        listed.value.every((row) => row['@odata.etag'] && row.x_refid),
        condition,
      );
      const segment = await site.get(`/_api/x_refs/$count?${new URLSearchParams({ $filter: condition })}`);
      // The scalar route refuses each query of a table with a column list, as recorded, and so tells no number of rows.
      assert.deepEqual([segment.status, JSON.parse(segment.body).error.cdscode], [400, '0x80060888'], condition);
      assert.doesNotMatch(segment.body, /F2/, condition);
      if (condition.includes('/')) continue;
      const grouped = await api({ $apply: `filter(${condition})/groupby((x_name))` });
      assert.deepEqual(rows(grouped.value), own, condition);
      const counted = await api({ $apply: `filter(${condition})/aggregate($count as total)` });
      // The portal answers an aggregate with one object for each row.
      assert.equal(counted.value.length, own.length, condition);
    }
    for (const [index, entry] of FETCH.entries()) {
      const [condition, own] = entry;
      assert.deepEqual(rows((await api({ fetchXml: query(entry) })).value), own, condition);
      const page = await site.get(`/q${index}/`);
      assert.deepEqual([page.status, page.body], [200, own.map((name) => `${name};`).join('')], condition);
      const list = await site.list(`v${index}`);
      assert.deepEqual([list.status, list.rows, list.count], [200, own, own.length], condition);
      const searched = await site.list(`v${index}`, { search: '*2' });
      assert.deepEqual([searched.status, searched.rows], [200, []], condition);
    }
  });
