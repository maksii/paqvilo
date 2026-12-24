// @test-kind contract+unproven: Mirage reports every joined table of a view that it reads without a permission check; what a hosted site shows for these joins and grids is not recorded, so the rows are those of the pipeline
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeGridQuery } from '../lib/native-services.mjs';
import { portalSearch } from '../lib/portal-search.mjs';
import { openViewJoins } from '../lib/permission-query.mjs';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';
import { contactGrant, grant, id, isNamed, join, joinedViewSite, VISITOR, view } from './support/joined-view-site.mjs';

const CODE = 'PERMISSION_VIEW_JOIN_UNCHECKED';
const NATIVE = { tablePermissionQueryPipeline: 'native-classic' };
const NAME = '<attribute name="x_name"/>';
const parent = (body) =>
  `<link-entity name="x_item" from="x_itemid" to="x_item" alias="p" link-type="outer">${body}</link-entity>`;
const inFilter = (table, type, body = isNamed('X3')) =>
  view(`<filter>${join(table, type, body).replace(' alias="j"', '')}</filter>`, { columns: ['x_name'] });
const VIEWS = {
  nested: view(
    parent(`<link-entity name="x_case" from="x_item" to="x_itemid" alias="j" link-type="outer">${NAME}</link-entity>`),
  ),
  // The join of the listed table is a Global one, so only the table inside it is named.
  deep: view(
    parent(
      `<link-entity name="x_none" from="x_item" to="x_itemid" alias="n" link-type="outer"><link-entity name="x_item" from="x_itemid" to="x_item" alias="q" link-type="outer"/></link-entity>`,
    ),
    { columns: ['x_name'] },
  ),
  any: inFilter('x_none', 'any'),
  'any-scoped': inFilter('x_case', 'any'),
  back: view(`<link-entity name="x_ref" from="x_refid" to="x_other" alias="j" link-type="outer">${NAME}</link-entity>`),
};
/** The listed table holds a Contact permission: F1 and F3 are the visitor's. F1 points at F2. */
const edit = (state) => {
  state.permissions = [...state.permissions.filter(({ entity }) => entity !== 'x_ref'), contactGrant('ref', 'x_ref')];
  state.mappings.x_ref.fields.x_other = { dataverseType: 'lookup', targets: ['x_ref'] };
  state.tables.x_ref[0].x_other = { id: id('e2'), logical_name: 'x_ref' };
};
/** What `read` lists and the tables that new findings name. */
async function outcome(site, read) {
  const seen = (await site.findings(CODE)).length;
  const { rows, count } = await read();
  const reported = (await site.findings(CODE)).slice(seen);
  return { rows, count, tables: reported.map(({ table }) => table), reported };
}

test('native-classic names every joined table of a view that it does not check', async (t) => {
  const site = await joinedViewSite(t, { views: VIEWS, observed: NATIVE, edit });
  for (const read of ['list', 'entityview']) {
    const ask = (key) => outcome(site, () => site[read](key));
    const nested = await ask('nested');
    assert.deepEqual(nested.rows.toSorted(), ['F1/X1', 'F1/X2', 'F1/X3', 'F3/X1', 'F3/X2', 'F3/X3']);
    assert.deepEqual(nested.tables, ['x_case']);
    assert.equal(nested.reported[0].view, 'nested');
    assert.match(nested.reported[0].message, /joins x_case\. The portal applies no table permission/);
    assert.deepEqual((await ask('deep')).tables, ['x_none']);
    assert.deepEqual((await ask('any')).tables, ['x_none']);
    assert.deepEqual((await ask('any-scoped')).tables, ['x_case']);
    const back = await ask('back');
    assert.deepEqual([back.rows, back.tables], [['F1/F2', 'F3'], ['x_ref']]);
    // A list reads a join back to the listed table as recorded; of an entityview only this pipeline does.
    const why = {
      list: /joins x_ref\. The portal applies no table permission/,
      entityview: /joins x_ref\. With tablePermissionQueryPipeline native-classic, .*not recorded/,
    };
    assert.match(back.reported[0].message, why[read]);
  }
});

test('the default pipeline checks the joins that are not recorded and reports a join inside a join', async (t) => {
  const site = await joinedViewSite(t, { views: VIEWS, edit });
  const ask = (key) => outcome(site, () => site.list(key));
  // Not recorded for an entityview.
  assert.deepEqual((await outcome(site, () => site.entityview('back'))).rows, ['F1', 'F3']);
  for (const key of ['any', 'any-scoped'])
    assert.deepEqual((await outcome(site, () => site.entityview(key))).rows, [], key);
  assert.deepEqual(await site.findings(CODE), []);
  // Recorded 2026-12-24, two runs: a list opens a join with link-type any in a filter, and names it.
  for (const [key, table] of [
    ['any', 'x_none'],
    ['any-scoped', 'x_case'],
  ]) {
    const { rows, tables } = await ask(key);
    assert.deepEqual([rows, tables], [[], [table]], key);
  }
  // Recorded 2026-12-24, two runs.
  const nested = await ask('nested');
  assert.deepEqual(nested.rows.toSorted(), ['F1/X1', 'F1/X2', 'F1/X3', 'F3/X1', 'F3/X2', 'F3/X3']);
  assert.deepEqual(nested.tables, ['x_case']);
  assert.deepEqual((await ask('deep')).tables, ['x_none']);
});

test('a link with link-type all is reported when its rows are not checked', async (t) => {
  const views = { none: inFilter('x_none', 'all'), scoped: inFilter('x_case', 'all') };
  const site = await joinedViewSite(t, { views, observed: NATIVE });
  assert.deepEqual((await outcome(site, () => site.list('none'))).tables, ['x_none']);
  // The rows of a table with scoped permissions are checked in such a link.
  assert.deepEqual((await outcome(site, () => site.list('scoped'))).tables, []);
});

for (const [pipeline, observed] of Object.entries({ default: undefined, 'native-classic': NATIVE })) {
  test(`a join without an alias is reported (${pipeline})`, async (t) => {
    const unnamed = view(join('x_case', 'inner', isNamed('X3')).replace(' alias="j"', ''), { columns: ['x_name'] });
    const site = await joinedViewSite(t, { views: { unnamed }, observed });
    const { rows, tables } = await outcome(site, () => site.list('unnamed'));
    assert.deepEqual([rows, tables], [['F2'], ['x_case']]);
  });

  test(`the links that a grid adds itself are not reported (${pipeline})`, async (t) => {
    const plain = view('', { columns: ['x_name'] });
    const site = await joinedViewSite(t, {
      subgrids: {
        ToMany: { view: plain, relationship: 'x_item_refs' },
        ManyToMany: { view: plain, relationship: 'x_item_linked' },
        Joined: { view: view(join('x_none')), relationship: 'x_item_linked' },
      },
      lookupView: plain,
      observed,
      edit: (state) => {
        // The visitor's own permission on the parent row's table is not Global.
        state.permissions.find(({ entity }) => entity === 'x_item').scope = 'contact';
        Object.assign(
          state.permissions.find(({ entity }) => entity === 'x_item'),
          { field: 'x_visitor' },
        );
        state.mappings.x_item.fields.x_visitor = { dataverseType: 'lookup', targets: ['contact'] };
        state.tables.x_item[0].x_visitor = { id: id('0c'), logical_name: 'contact' };
        const pick = state.simulator.componentSchemas.item.fields.find(({ name }) => name === 'x_pick');
        const intersect = { entity: 'x_item_ref', from: 'x_refid', to: 'x_itemid' };
        state.mappings.x_ref.relationships.x_linked = {
          entity: 'x_item',
          from: 'x_refid',
          to: 'x_itemid',
          many: true,
          intersect,
        };
        pick.lookupRelatedFilter = { relationship: 'x_item_linked', entity: 'x_item', field: 'x_pick' };
      },
    });
    for (const key of ['ToMany', 'ManyToMany']) {
      const { count, tables } = await outcome(site, () => site.subgrid(key));
      assert.deepEqual([count, tables], [3, []], key);
    }
    assert.deepEqual((await outcome(site, () => site.subgrid('Joined'))).tables, ['x_none']);
    const related = { applyRelatedRecordFilter: true, filterRelationshipName: 'x_item_linked', filterValue: id('11') };
    const { count, tables } = await outcome(site, () => site.lookupDialog(related));
    assert.deepEqual([count, tables], [3, []]);
  });
}

// @test-kind observation: recorded 2026-12-24, two agreeing runs: the lookup dialog of a basic form shows the joined column of a foreign row
test('a lookup dialog reports the joined table that every visitor can read', async (t) => {
  const lookupView = view(join('x_case'));
  const read = async (options) => {
    const site = await joinedViewSite(t, { lookupView, ...options });
    const { rows, tables } = await outcome(site, () => site.lookupDialog());
    return [rows, tables];
  };
  for (const observed of [undefined, NATIVE])
    assert.deepEqual(await read({ observed }), [['F1/X1', 'F2/X3', 'F3'], ['x_case']]);
  const global = (state) => state.permissions.push(grant('cases', 'x_case', 'global'));
  assert.deepEqual(await read({ edit: global }), [['F1/X1', 'F2/X3', 'F3'], []]);
});

test('a download and a list feed show rows that the visitor may not read only with a finding', async (t) => {
  const list = 'adx_odata_enabled: true\nadx_odata_entitysetname: Cases\nadx_entitypermissionsenabled: true\n';
  for (const [pipeline, unchecked] of [
    [{}, false],
    [NATIVE, true],
  ]) {
    const site = await joinedViewSite(t, {
      views: { cases: view(join('x_case')) },
      observed: { listODataFeeds: 'served', ...pipeline },
      list,
    });
    const reads = {
      'download-as-csv': () => site.download('cases'),
      _odata: async () => (await site.get('/_odata/Cases')).body,
    };
    for (const [service, read] of Object.entries(reads)) {
      // The CSV download is recorded (2026-12-24, two runs) and shows the rows under both pipelines.
      const foreign = unchecked || service === 'download-as-csv';
      const seen = (await site.findings(CODE)).length;
      const text = await read();
      assert.match(text, /X1/, service);
      assert.equal(text.includes('X3'), foreign, service);
      const reported = (await site.findings(CODE)).slice(seen);
      assert.deepEqual(
        reported.map(({ table, view: name }) => [table, name]),
        foreign ? [['x_case', 'cases']] : [],
        service,
      );
      for (const { path } of reported) assert.ok(path.includes(service), path);
    }
  }
});

test('enhanced authorization under native-classic reports the join of a list too', async (t) => {
  const views = { cases: view(join('x_case')) };
  const site = await joinedViewSite(t, { views, observed: NATIVE, enhanced: true });
  const { rows, tables, reported } = await outcome(site, () => site.list('cases'));
  assert.deepEqual([rows, tables], [['F1/X1', 'F2/X3', 'F3'], ['x_case']]);
  assert.match(reported[0].message, /not recorded/);
});

test('a lookup shown as a list of choices tests rows that the visitor may not read only with a finding', async (t) => {
  const lookupView = view(join('x_case', 'inner', isNamed('X3')), { columns: ['x_name'] });
  const edit = (state) => {
    state.simulator.componentSchemas.item.fields.find(({ name }) => name === 'x_pick').lookupStyle = 'dropdown';
  };
  for (const [observed, offered] of [
    [undefined, false],
    [NATIVE, true],
  ]) {
    const site = await joinedViewSite(t, { lookupView, observed, edit });
    const { body } = await site.get(`/item/?id=${id('11')}`);
    assert.equal(/<option[^>]*>\s*F2/.test(body), offered);
    assert.deepEqual(
      (await site.findings(CODE)).map(({ table }) => table),
      offered ? ['x_case'] : [],
    );
  }
});

test('the portal search shows rows that the visitor may not read only with a finding', async (t) => {
  for (const [observed, foreign] of [
    [undefined, false],
    [NATIVE, true],
  ]) {
    const { app } = await joinedViewSite(t, { observed });
    const found = [];
    const { results } = await portalSearch({
      query: 'X3',
      portal: { settings: { 'Search/EnableAdditionalEntities': 'true' }, website: {} },
      metadata: {
        views: [
          {
            id: id('90'),
            name: 'Portal Search',
            entity: 'x_ref',
            fetchXml: view(join('x_case')).fetchXml,
            fields: [{ name: 'x_name' }, { name: 'j.x_name' }],
          },
        ],
      },
      store: app.store,
      identity: { contactId: VISITOR, id: VISITOR, roles: ['Member'] },
      readProvider: {
        fetchXml: async (xml, identity, options) =>
          app.store.fetchXml(xml, identity, { portalRequest: true, ...options }),
      },
      diagnostic: (entry) => found.push(entry),
    });
    assert.deepEqual(
      results.map(({ title }) => title),
      foreign ? ['F2'] : [],
    );
    assert.deepEqual(
      found.filter(({ code }) => code === CODE).map(({ table, view: name }) => [table, name]),
      foreign ? [['x_case', 'Portal Search']] : [],
    );
  }
});

test('every kind of grid read tells the store the name of its view and takes its findings', async () => {
  const views = [{ id: 'v', name: 'View', fetchXml: view('').fetchXml, fields: [] }];
  const model = { entity: 'x_ref', idColumn: 'x_refid', settings: {}, userFilters: {}, filter: {}, views };
  const related = { cell: { id: 'Grid' }, relationship: { many: true }, calendar: { start: 'x_start', end: 'x_end' } };
  const reportUncheckedRead = () => {};
  const asked = async (kind, request = {}, extra = {}) => {
    let given;
    const readProvider = {
      fetchXml: async (_xml, _identity, options) => {
        given = options;
        return { entities: [] };
      },
    };
    const context = { portal: { website: {} }, store: {}, identity: {}, metadata: null, config: {}, readProvider };
    await executeGridQuery({ ...model, ...related, kind }, request, { ...context, reportUncheckedRead, ...extra });
    assert.equal(given.reportUncheckedRead, reportUncheckedRead);
    return (given.portalView ?? given.gridView).name;
  };
  for (const kind of ['list', 'subgrid', 'entityview', 'lookup', 'associate', 'view'])
    assert.equal(await asked(kind), 'View', kind);
  assert.equal(await asked('list', { download: true }), 'View');
  assert.equal(await asked('list', {}, { secure: { pcf: true } }), 'View');
  assert.equal(await asked('list', {}, { calendarWindow: { from: 0, to: 1 } }), 'View');
});

test('what is recorded for a grid decides before the pipeline does', () => {
  const xml = VIEWS.nested.fetchXml.replace('</entity>', `${join('x_none')}</entity>`);
  const root = parseXmlDocument(xml, { root: 'fetch' }).children[0];
  const open = (grid, opens, nestedJoins = grid) =>
    [...openViewJoins(root, { tableOf: (name) => name, mappings: {}, grid, nestedJoins, opens: () => opens })].map(
      ([link, recorded]) => [link.attrs.name, recorded],
    );
  for (const opens of [false, true])
    assert.deepEqual(open('unchecked', opens), [
      ['x_item', true],
      ['x_case', true],
      ['x_none', true],
    ]);
  // A lookup dialog is recorded for the joins of the listed table only.
  assert.deepEqual(open('unchecked', false, null), [
    ['x_item', true],
    ['x_none', true],
  ]);
  assert.deepEqual(open('unchecked', true, null), [
    ['x_item', true],
    ['x_case', false],
    ['x_none', true],
  ]);
  assert.deepEqual(open(null, false), []);
  assert.equal(open(null, true).length, 3);
  assert.deepEqual(open('checked', true), []);
});
