// @test-kind observation: recorded 2026-12-23, two equal full runs, on a Power Pages site: views of a list, subgrids and an entityview that join tables with other permissions
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';
import { executeGridQuery } from '../lib/native-services.mjs';
import {
  JOINED,
  VISITOR,
  contactGrant,
  grant,
  id,
  isNamed,
  join,
  joinedViewSite,
  view,
} from './support/joined-view-site.mjs';

const CODE = 'PERMISSION_VIEW_JOIN_UNCHECKED';
const PIPELINES = { default: undefined, 'native-classic': { tablePermissionQueryPipeline: 'native-classic' } };
const joinedViews = Object.fromEntries(JOINED.map((table) => [table, view(join(table))]));
const all = ['F1/X1', 'F2/X3', 'F3'];
const answer = ({ rows, count }) => [rows, count];
/** Gives the listed table a Contact permission in place of its Global one: F1 and F3 are the visitor's. */
const scopeRoot = (state) => {
  state.permissions = [...state.permissions.filter(({ entity }) => entity !== 'x_ref'), contactGrant('ref', 'x_ref')];
};
const rootOf = (xml) => parseXmlDocument(xml, { root: 'fetch' });
const elements = (node, name) => [
  ...node.children.filter((child) => child.name === name),
  ...node.children.flatMap((child) => elements(child, name)),
];

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  // @test-kind observation: recorded 2026-12-23, probe and full run agree: the joined column of a list shows the row that the visitor may not read
  test(`a list shows the joined column of a row that the visitor may not read (${pipeline})`, async (t) => {
    const { list } = await joinedViewSite(t, { views: { cases: joinedViews.x_case }, observed });
    const listed = await list('cases');
    assert.deepEqual(answer(listed), [all, 3]);
    const [joined] = elements(rootOf(listed.sent), 'link-entity');
    assert.deepEqual(
      joined.children.map((child) => child.name),
      ['attribute'],
      'the join has no permission filter',
    );
  });

  test(`a list shows joined rows under every permission of the joined table and without one (${pipeline})`, async (t) => {
    const { list, app } = await joinedViewSite(t, { views: joinedViews, observed });
    assert.equal(app.store.rules('x_none', 'read', { contactId: VISITOR, roles: ['Member'] }).length, 0);
    for (const table of JOINED) assert.deepEqual(answer(await list(table)), [all, 3], table);
  });

  test(`an entityview and every subgrid show the joined column as a list does (${pipeline})`, async (t) => {
    const children = Object.fromEntries(
      JOINED.map((table) => [
        `${table}_children`,
        view(
          `<link-entity name="${table}" from="x_item" to="x_itemid" alias="j" link-type="outer"><attribute name="x_name"/></link-entity>`,
          {
            root: 'x_item',
          },
        ),
      ]),
    );
    const subgrids = {
      ToMany: { view: joinedViews.x_case, relationship: 'x_item_refs' },
      ToManyNone: { view: joinedViews.x_none, relationship: 'x_item_refs' },
      ManyToMany: { view: joinedViews.x_acct, relationship: 'x_item_linked' },
      Unrelated: { view: joinedViews.x_none, relationship: '' },
    };
    const site = await joinedViewSite(t, { views: { ...joinedViews, ...children }, subgrids, observed });
    for (const table of JOINED) {
      assert.deepEqual(answer(await site.entityview(table)), [all, 3], table);
      const names = ['I1/X1', 'I1/X2', 'I1/X3'];
      for (const read of ['list', 'entityview']) {
        const { rows, count } = await site[read](`${table}_children`);
        assert.deepEqual([rows.toSorted(), count], [names, 3], `${read} of ${table}`);
      }
    }
    for (const key of Object.keys(subgrids)) assert.deepEqual(answer(await site.subgrid(key)), [all, 3], key);
  });

  test(`Liquid and the Web API keep the permissions of the joined table (${pipeline})`, async (t) => {
    const show =
      "{% for r in q.results.entities %}{{ r.x_name }}{% if r['j.x_name'] %}/{{ r['j.x_name'] }}{% endif %};{% endfor %}";
    const liquid = Object.fromEntries(
      JOINED.map((table) => [`${table}-tag`, `{% fetchxml q %}${joinedViews[table].fetchXml}{% endfetchxml %}${show}`]),
    );
    const { get } = await joinedViewSite(t, { liquid, observed });
    const tag = async (table) => (await get(`/${table}-tag/`)).body.trim();
    const api = async (table) => {
      const { status, body } = await get(`/_api/x_refs?fetchXml=${encodeURIComponent(joinedViews[table].fetchXml)}`);
      return status === 200 ? JSON.parse(body).value.map((row) => row['j.x_name'] ?? null) : status;
    };
    for (const table of ['x_case', 'x_acct']) {
      assert.equal(await tag(table), 'F1/X1;F2;F3;', table);
      assert.deepEqual(await api(table), ['X1', null, null], table);
    }
    assert.equal(await tag('x_none'), 'F1/X1;F2/X3;F3;');
    assert.equal(await api('x_none'), 403);
  });

  test(`the permission of the listed table holds and is the only filter of the query (${pipeline})`, async (t) => {
    const own = view('', { root: 'x_case', columns: ['x_name'] });
    const site = await joinedViewSite(t, {
      views: { ...joinedViews, own, closed: view('', { root: 'x_none', columns: ['x_name'] }) },
      subgrids: {
        Refs: { view: joinedViews.x_none, relationship: 'x_item_refs' },
        Cases: { view: own, relationship: 'x_item_cases' },
      },
      observed,
      edit: scopeRoot,
    });
    for (const read of [() => site.list('x_none'), () => site.entityview('x_none'), () => site.subgrid('Refs')]) {
      const { rows, count, sent } = await read();
      assert.deepEqual([rows, count], [['F1/X1', 'F3'], 2]);
      const fetch = rootOf(sent);
      assert.equal(fetch.attrs.distinct, 'true');
      const [outer] = fetch.children[0].children.filter((child) => child.name === 'filter');
      const [union] = outer.children;
      assert.deepEqual([{ ...outer.attrs }, { ...union.attrs }], [{ type: 'and' }, { type: 'or', hint: 'union' }]);
      assert.deepEqual(
        union.children.map((child) => ({ ...child.attrs })),
        [{ attribute: 'x_visitor', operator: 'eq', value: VISITOR }],
      );
    }
    assert.deepEqual(answer(await site.list('x_none', { search: 'F2' })), [[], 0]);
    for (const read of [() => site.list('own'), () => site.entityview('own'), () => site.subgrid('Cases')])
      assert.deepEqual(answer(await read()), [['X1', 'X2'], 2]);
    assert.deepEqual((await site.list('closed')).body, { AccessDenied: true });
    assert.deepEqual(answer(await site.entityview('closed')), [[], 0]);
  });

  test(`a view that filters on a joined table tests rows that the visitor may not read (${pipeline})`, async (t) => {
    const views = {
      filter: view(join('x_case', 'inner', isNamed('X3')), { columns: ['x_name'] }),
      inner: view(join('x_case', 'inner')),
    };
    const { list, entityview, findings } = await joinedViewSite(t, { views, observed });
    for (const read of [list, entityview]) {
      assert.deepEqual(answer(await read('filter')), [['F2'], 1]);
      assert.deepEqual(answer(await read('inner')), [['F1/X1', 'F2/X3'], 2]);
    }
    assert.deepEqual(
      (await findings(CODE)).map((entry) => entry.view),
      ['filter', 'inner', 'filter', 'inner'],
    );
  });

  test(`the search and the sort of a list use no joined column (${pipeline})`, async (t) => {
    const { list } = await joinedViewSite(t, { views: joinedViews, observed });
    const searched = await list('x_case', { search: 'X3' });
    assert.deepEqual(answer(searched), [[], 0]);
    assert.deepEqual(
      elements(rootOf(searched.sent), 'condition').map((node) => ({ ...node.attrs })),
      [{ attribute: 'x_name', operator: 'like', value: 'X3%' }],
    );
    assert.deepEqual(answer(await list('x_case', { search: 'F2' })), [['F2/X3'], 1]);
    const sorted = await list('x_case', { sortExpression: 'j.x_name DESC' });
    assert.deepEqual([sorted.status, sorted.rows.toSorted(), sorted.count], [200, all, 3]);
    assert.deepEqual(elements(rootOf(sorted.sent), 'order'), []);
    assert.deepEqual((await list('x_case', { sortExpression: 'x_name DESC' })).rows, all.toReversed());
  });

  test(`the second page of size 1 counts all rows of the listed table (${pipeline})`, async (t) => {
    const { list } = await joinedViewSite(t, { views: joinedViews, observed });
    const { rows, body, sent } = await list('x_case', { page: 2, pageSize: 1 });
    assert.deepEqual([rows, body.ItemCount, body.PageCount, body.MoreRecords], [['F2/X3'], 3, 3, true]);
    const { count, page } = rootOf(sent).attrs;
    assert.deepEqual([count, page], ['1', '2']);
  });

  test(`a list and a subgrid answer the page before an empty one under its number (${pipeline})`, async (t) => {
    const { list, subgrid, sent } = await joinedViewSite(t, {
      views: { x_case: joinedViews.x_case },
      subgrids: { Refs: { view: joinedViews.x_case, relationship: 'x_item_refs' } },
      observed,
    });
    const read = async (grid, key, request) => {
      const { rows, body } = await grid(key, request);
      const pages = sent.map((xml) => rootOf(xml).attrs.page);
      return [rows, body.ItemCount, body.PageCount, body.PageNumber, body.MoreRecords, pages.join()];
    };
    for (const [grid, key] of [
      [list, 'x_case'],
      [subgrid, 'Refs'],
    ]) {
      assert.deepEqual(await read(grid, key, { page: 2, pageSize: 10 }), [all, 3, 1, 2, false, '2,1'], key);
      assert.deepEqual(await read(grid, key, { page: 4, pageSize: 1 }), [['F3'], 3, 3, 4, false, '4,3'], key);
      // One page back is empty as well: no rows, and no further query.
      assert.deepEqual(await read(grid, key, { page: 9, pageSize: 1 }), [[], 3, 3, 9, false, '9,8'], key);
    }
    for (const pageSize of [1, 10])
      assert.deepEqual(await read(list, 'x_case', { page: 2, pageSize, search: 'F2' }), [
        ['F2/X3'],
        1,
        1,
        2,
        false,
        '2,1',
      ]);
    // A search without a hit asks once.
    assert.deepEqual(await read(list, 'x_case', { page: 2, search: 'nothing' }), [[], 0, 0, 2, false, '2']);
  });

  // @test-kind observation: recorded 2026-12-23 for a view that names the name first and 2027-01-01 for one that names the id first, two runs each (replay suites portal-dataverse-query/upstream-joined-views and upstream-linked-list-columns)
  test(`a record names the columns of the listed table in the order of the view, then those of the join (${pipeline})`, async (t) => {
    const idFirst = joinedViews.x_case;
    const [key, name] = ['<attribute name="x_refid"/>', '<attribute name="x_name"/>'];
    assert.ok(idFirst.fetchXml.includes(key + name));
    const nameFirst = { ...idFirst, fetchXml: idFirst.fetchXml.replace(key + name, name + key) };
    const { list } = await joinedViewSite(t, { views: { idFirst, nameFirst }, observed });
    for (const [listed, first, second] of [
      ['idFirst', 'x_refid', 'x_name'],
      ['nameFirst', 'x_name', 'x_refid'],
    ]) {
      const names = (await list(listed)).body.Records[0].Attributes.map(({ Name: column }) => column);
      assert.deepEqual([names[0], names[1], names.at(-1)], [first, second, 'j.x_name'], listed);
    }
  });

  test(`a list with table permissions switched off sends the same query (${pipeline})`, async (t) => {
    const on = await joinedViewSite(t, { views: joinedViews, observed });
    const off = await joinedViewSite(t, { views: joinedViews, observed, list: 'adx_entitypermissionsenabled: false' });
    for (const table of JOINED) {
      const listed = await off.list(table);
      assert.deepEqual(answer(listed), [all, 3], table);
      assert.equal(listed.sent, (await on.list(table)).sent, table);
    }
  });

  test(`a form names the foreign rows of its lookups and its quick view is checked (${pipeline})`, async (t) => {
    const { get } = await joinedViewSite(t, { observed });
    const form = async (tail) => (await get(`/ref/?id=${id(tail)}`)).body;
    const foreign = await form('e2');
    const valueOf = (field) =>
      /\bvalue="([^"]*)"/.exec(foreign.match(/<input[^>]*>/g).find((input) => input.includes(` id="${field}"`)))?.[1];
    for (const [index, table] of JOINED.entries())
      assert.deepEqual([valueOf(table), valueOf(`${table}_name`)], [id(`${index + 2}3`), 'X3'], table);
    const quickView = (html) => get(/src="(\/_portal\/quickform[^"]*)"/.exec(html)[1].replaceAll('&amp;', '&'));
    const closed = await quickView(foreign);
    assert.notEqual(closed.status, 200);
    assert.doesNotMatch(closed.body, /X3/);
    assert.match((await quickView(await form('e1'))).body, /value="X1"/);
  });
}

// @test-kind contract: Mirage tells the developer which joined table a list opens; a Global permission opens it for the visitor anyway
test('a list that joins a table reports it once for each query, unless its permission is Global', async (t) => {
  const site = await joinedViewSite(t, {
    views: joinedViews,
    subgrids: { Refs: { view: joinedViews.x_none, relationship: 'x_item_refs' } },
    edit: (state) => state.permissions.push(grant('cases', 'x_case', 'global')),
  });
  assert.deepEqual(answer(await site.list('x_case')), [all, 3]);
  assert.deepEqual(await site.findings(CODE), []);
  await site.list('x_acct');
  await site.entityview('x_none');
  await site.subgrid('Refs');
  const reported = await site.findings(CODE);
  assert.deepEqual(
    reported.map(({ severity, table, view: name, path }) => [severity, table, name, path.split('/').at(-2)]),
    [
      ['warning', 'x_acct', 'x_acct', 'entity-grid-data.json'],
      ['warning', 'x_none', 'x_none', 'x_none-view'],
      // The link that the subgrid adds to its parent row is no join of the view.
      ['warning', 'x_none', 'Refs', 'entity-subgrid-data.json'],
    ],
  );
  assert.match(
    reported[0].message,
    /joins x_acct.*every signed-in visitor of the list can see or test the rows of x_acct/,
  );
});

for (const [pipeline, observed] of Object.entries(PIPELINES))
  // @test-kind security+observation: recorded 2026-12-24, two agreeing runs, with the same view: a Global table that joins a table with Contact scope by an outer join
  test(`the lookup dialog of a form shows the joined column as a list does (${pipeline})`, async (t) => {
    const { lookupDialog } = await joinedViewSite(t, { lookupView: joinedViews.x_case, observed });
    const listed = await lookupDialog();
    assert.deepEqual(answer(listed), [all, 3]);
    const [link] = elements(rootOf(listed.sent), 'link-entity');
    assert.deepEqual(
      link.children.map(({ name }) => name),
      ['attribute'],
      'the join has no permission filter',
    );
    for (const search of ['X1', 'X3', '*X3']) assert.deepEqual(answer(await lookupDialog({ search })), [[], 0], search);
    assert.deepEqual(answer(await lookupDialog({ search: 'F1' })), [['F1/X1'], 1]);
    assert.deepEqual(answer(await lookupDialog({ search: '*2' })), [['F2/X3'], 1]);
    const sorted = await lookupDialog({ sortExpression: 'j.x_name DESC' });
    assert.deepEqual([sorted.rows.toSorted(), elements(rootOf(sorted.sent), 'order')], [all, []]);
    const { rows, body } = await lookupDialog({ page: 2, pageSize: 1 });
    assert.deepEqual([rows, body.ItemCount, body.PageCount, body.MoreRecords], [['F2/X3'], 3, 3, true]);
  });

/** Gives a joined table a Parent permission below a Contact one on x_item in place of its own: no row of it is readable. */
const belowItems = (state) => {
  state.permissions = [
    ...state.permissions.filter(({ entity }) => entity !== 'x_case'),
    { ...contactGrant('items', 'x_item'), field: 'x_owner' },
    grant('below', 'x_case', 'parent', {
      parentPermissionId: 'items',
      relationship: { entity: 'x_item', from: 'x_item', to: 'x_itemid', many: false },
    }),
  ];
  state.permissions = state.permissions.filter(({ id: key }) => key !== 'item');
  state.mappings.x_item.fields.x_owner = { dataverseType: 'lookup', targets: ['contact'] };
};

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  // @test-kind security+observation: recorded 2027-01-01 on two Power Pages sites, two runs on the standard data model (replay suite portal-dataverse-query/upstream-linked-list-columns): an outer join of a list to a table that the visitor reads by a Parent permission only
  test(`a list shows the joined column of a table under a Parent permission (${pipeline})`, async (t) => {
    const { list, findings } = await joinedViewSite(t, {
      views: { cases: joinedViews.x_case },
      observed,
      edit: belowItems,
    });
    const listed = await list('cases');
    assert.deepEqual(answer(listed), [all, 3]);
    const [joined] = elements(rootOf(listed.sent), 'link-entity');
    assert.deepEqual(
      joined.children.map((child) => child.name),
      ['attribute'],
      'the join has no permission filter',
    );
    assert.deepEqual(
      (await findings(CODE)).map(({ table }) => table),
      ['x_case'],
    );
  });
}

/** Lets the visitor read a joined table by a Parent permission as belowItems does, but one below the rows of x_acct. */
const belowAccounts = (state) => {
  belowItems(state);
  // The form with the subgrid needs the rows of x_item.
  state.permissions.push(grant('item', 'x_item', 'global', { operations: ['read', 'update'] }));
  state.permissions.find(({ id: key }) => key === 'items').entity = 'x_acct';
  const below = state.permissions.find(({ id: key }) => key === 'below');
  below.relationship = { entity: 'x_acct', from: 'x_acct', to: 'x_acctid', many: false };
  state.mappings.x_case.fields.x_acct = { dataverseType: 'lookup', targets: ['x_acct'] };
  state.mappings.x_acct.fields.x_owner = { dataverseType: 'lookup', targets: ['contact'] };
};
const OUTER_AND_INNER = { outer: joinedViews.x_case, inner: view(join('x_case', 'inner')) };
const SHOWN = { outer: [all, 3], inner: [['F1/X1', 'F2/X3'], 2] };

for (const [pipeline, observed] of Object.entries(PIPELINES))
  for (const [held, edit] of [
    ['a Parent permission', belowAccounts],
    [
      'a Parent and a Contact permission',
      (state) => {
        belowAccounts(state);
        state.permissions.push(contactGrant('own', 'x_case'));
      },
    ],
  ])
    // @test-kind security+observation: recorded 2027-01-01 on two Power Pages sites, two runs each (replay suite portal-dataverse-query/upstream-view-join-states, cases parent and parent-and-contact): an outer and an inner join in a list, a subgrid and an entityview show every joined row
    test(`${held} on the joined table filters no grid (${pipeline})`, async (t) => {
      const subgrids = Object.fromEntries(
        Object.entries(OUTER_AND_INNER).map(([key, listed]) => [key, { view: listed, relationship: 'x_item_refs' }]),
      );
      const site = await joinedViewSite(t, { views: OUTER_AND_INNER, subgrids, observed, edit });
      for (const [key, shown] of Object.entries(SHOWN))
        for (const read of ['list', 'subgrid', 'entityview'])
          assert.deepEqual(answer(await site[read](key)), shown, `${read}, ${key}`);
      assert.equal((await site.findings(CODE)).length, 6);
    });

// @test-kind security+unproven: an Account permission was recorded alone and over an outer join only, so an inner join and a second permission of another scope keep the permissions of the joined table
test('an Account permission beside another one, or over an inner join, keeps the joined table checked', async (t) => {
  const views = { outer: joinedViews.x_acct, inner: view(join('x_acct', 'inner')) };
  const alone = await joinedViewSite(t, { views });
  for (const read of ['list', 'entityview']) assert.deepEqual(answer(await alone[read]('inner')), [['F1/X1'], 1]);
  const both = await joinedViewSite(t, {
    views,
    edit: (state) => state.permissions.push(contactGrant('own', 'x_acct')),
  });
  for (const read of ['list', 'entityview'])
    assert.deepEqual(answer(await both[read]('outer')), [['F1/X1', 'F2', 'F3'], 3]);
  assert.deepEqual(await both.findings(CODE), []);
});

// @test-kind security+unproven: under these permissions only a plain join through a lookup of the listed table was recorded, so a join to child rows, and one with a filter of its own, keep the permissions of the joined table
test('a join of another form keeps the joined table checked', async (t) => {
  const children = (table) =>
    view(
      `<link-entity name="${table}" from="x_item" to="x_itemid" alias="j" link-type="inner"><attribute name="x_name"/></link-entity>`,
      { root: 'x_item' },
    );
  const site = await joinedViewSite(t, {
    views: {
      unheld: children('x_none'),
      parent: children('x_case'),
      filtered: view(join('x_case', 'inner', `<attribute name="x_name"/>${isNamed('X3')}`)),
    },
    edit: belowAccounts,
  });
  for (const key of ['unheld', 'parent', 'filtered']) assert.deepEqual(answer(await site.list(key)), [[], 0], key);
  assert.deepEqual(await site.findings(CODE), []);
});

// @test-kind security+observation: recorded 2027-01-01 on a Power Pages site with the standard data model, two runs (replay suite portal-dataverse-query/upstream-view-join-states, cases standard:self): a Self permission filters the joined contacts of a fetchxml tag for a signed-in contact, and no list, subgrid or entityview
test('a Self permission on joined contacts filters the fetchxml tag and no grid', async (t) => {
  const people = Object.fromEntries(
    ['outer', 'inner'].map((type) => [
      type,
      view(
        `<link-entity name="contact" from="contactid" to="x_visitor" alias="j" link-type="${type}"><attribute name="fullname"/></link-entity>`,
        { columns: ['x_name', 'j.fullname'] },
      ),
    ]),
  );
  const liquid = Object.fromEntries(
    Object.entries(people).map(([type, { fetchXml }]) => [
      `people-${type}`,
      `{% fetchxml q %}${fetchXml}{% endfetchxml %}{% for r in q.results.entities %}{{ r.x_name }}/{{ r['j.fullname'] }};{% endfor %}`,
    ]),
  );
  const { list, get } = await joinedViewSite(t, {
    views: people,
    liquid,
    edit: (state) => {
      state.permissions.push(grant('self', 'contact', 'self'));
      state.mappings.x_ref.relationships.x_visitor = {
        entity: 'contact',
        from: 'x_visitor',
        to: 'contactid',
        many: false,
      };
    },
  });
  for (const type of ['outer', 'inner']) {
    const { body } = await list(type);
    const shown = body.Records.map(
      ({ Attributes }) => Attributes.find(({ Name }) => Name === 'j.fullname').DisplayValue,
    );
    assert.deepEqual(shown, ['Ada', 'Ben', 'Ada'], type);
  }
  assert.equal((await get('/people-outer/')).body.trim(), 'F1/Ada;F2/;F3/Ada;');
  assert.equal((await get('/people-inner/')).body.trim(), 'F1/Ada;F3/Ada;');
});

const NESTED = `<link-entity name="x_item" from="x_itemid" to="x_item" alias="p" link-type="outer"><link-entity name="x_none" from="x_item" to="x_itemid" alias="j" link-type="outer"><attribute name="x_name"/></link-entity></link-entity>`;

// @test-kind security+observation: recorded 2026-12-24, two agreeing runs on fresh rows: a view that joins a Global table and then its children in a table without a permission
test('a list shows the rows of a join inside a join, and nothing else opens', async (t) => {
  const nested = view(NESTED);
  const site = await joinedViewSite(t, {
    views: { nested },
    files: {
      'portal/item.sitesetting.yml': "- adx_name: Webapi/x_item/enabled\n  adx_value: 'true'",
    },
    edit: scopeRoot,
  });
  const listed = await site.list('nested');
  assert.deepEqual(
    [listed.rows.toSorted(), listed.count],
    [['F1/X1', 'F1/X2', 'F1/X3', 'F3/X1', 'F3/X2', 'F3/X3'], 6],
    'the permission of the listed table holds',
  );
  assert.deepEqual(
    (await site.findings(CODE)).map(({ table }) => table),
    ['x_none'],
  );
  assert.deepEqual((await site.list('nested', { search: 'X3' })).rows, []);
  const api = await site.get(`/_api/x_refs?fetchXml=${encodeURIComponent(nested.fetchXml)}`);
  assert.deepEqual([api.status, JSON.parse(api.body).error.code], [403, '90040120']);
});

// @test-kind security+unproven: enhanced authorization, a join back to the listed table of an entityview, the joins inside a join back or a many-to-many join, and a join inside a join of a lookup dialog are not recorded, so each keeps the permissions of the joined table
test('reads of a joined table that are not recorded stay closed', async (t) => {
  const enhanced = await joinedViewSite(t, { views: joinedViews, enhanced: true });
  assert.deepEqual(answer(await enhanced.list('x_case')), [['F1/X1', 'F2', 'F3'], 3]);
  assert.deepEqual(await enhanced.findings(CODE), []);
  const nestedEnhanced = await joinedViewSite(t, { views: { nested: view(NESTED) }, enhanced: true });
  assert.deepEqual((await nestedEnhanced.list('nested')).rows, ['F1', 'F2', 'F3']);
  assert.deepEqual(await nestedEnhanced.findings(CODE), []);

  const back =
    '<link-entity name="x_ref" from="x_refid" to="x_refid" alias="j" link-type="outer"><attribute name="x_name"/></link-entity>';
  const site = await joinedViewSite(t, {
    views: {
      any: view(`<filter>${join('x_none', 'any', isNamed('X3')).replace(' alias="j"', '')}</filter>`, {
        columns: ['x_name'],
      }),
      back: view(back.replace('to="x_refid"', 'to="x_other"')),
      // F3 leads to F1 and on to the foreign X3.
      'below-back': view(
        `<link-entity name="x_ref" from="x_refid" to="x_other" alias="b" link-type="outer">${join('x_case')}</link-entity>`,
      ),
      'below-pairs': view(
        `<link-entity name="x_item_ref" from="x_refid" to="x_refid" intersect="true" link-type="outer"><link-entity name="x_item" from="x_itemid" to="x_itemid" alias="p" link-type="outer">${NESTED.slice(NESTED.indexOf('<link-entity', 1), NESTED.lastIndexOf('</link-entity>'))}</link-entity></link-entity>`,
      ),
    },
    lookupView: view(NESTED),
    edit: (state) => {
      scopeRoot(state);
      state.mappings.x_ref.fields.x_other = { dataverseType: 'lookup', targets: ['x_ref'] };
      state.tables.x_ref[0].x_other = { id: id('e2'), logical_name: 'x_ref' };
      state.tables.x_ref[0].x_case = { id: id('23'), logical_name: 'x_case' };
      state.tables.x_ref[2].x_other = { id: id('e1'), logical_name: 'x_ref' };
    },
  });
  assert.deepEqual(answer(await site.lookupDialog()), [['F1', 'F3'], 2]);
  assert.deepEqual(answer(await site.list('below-back')), [['F1', 'F3'], 2]);
  assert.deepEqual(answer(await site.list('below-pairs')), [['F1', 'F3'], 2]);
  assert.deepEqual(answer(await site.list('any')), [[], 0]);
  // A list reads this join without a permission (recorded), an entityview keeps it.
  assert.deepEqual((await site.entityview('back')).rows, ['F1', 'F3/F1']);
});

/** The view that each query of a grid of this kind asks the store to read with its joins open, null for a checked one. */
async function askedOpen(kind, request = {}, extra = {}, model = {}) {
  const views = [{ id: 'v', name: 'View', fetchXml: joinedViews.x_case.fetchXml, fields: [] }];
  const base = { entity: 'x_ref', idColumn: 'x_refid', settings: {}, userFilters: {}, filter: {}, views };
  const related = { cell: { id: 'Grid' }, relationship: { many: true }, calendar: { start: 'x_start', end: 'x_end' } };
  const given = [];
  const readProvider = {
    fetchXml: async (_xml, _identity, options) => {
      given.push(options?.portalView ?? null);
      return { entities: [] };
    },
  };
  const context = { portal: { website: {} }, store: {}, identity: {}, metadata: null, config: {}, readProvider };
  await executeGridQuery({ ...base, ...related, ...model, kind }, request, { ...context, ...extra });
  return given;
}
const FEED = { calendarWindow: { from: 0, to: 1, feed: true } };
const PCF = { secure: { pcf: true } };

// @test-kind security+unproven: only the grids named here and in the next test are recorded, so no other one asks the store to open its joins: a CSV download of another grid than a list or a subgrid, an Excel download of another one than a list or a subgrid, a calendar of another grid, the portal search and the dataset code component of another grid than a list
test('only the recorded grids ask to read joined tables unchecked', async () => {
  for (const kind of ['list', 'subgrid', 'entityview'])
    assert.deepEqual(await askedOpen(kind), [{ name: 'View' }], kind);
  // The lookup dialog is recorded on a basic form that inserts only.
  assert.deepEqual(await askedOpen('lookup', {}, {}, { insertPage: true }), [{ name: 'View' }]);
  assert.deepEqual(await askedOpen('lookup'), [null]);
  // The portal search reads views of the kind "view".
  assert.deepEqual(await askedOpen('view'), [null]);
  assert.deepEqual(await askedOpen('list', { download: true }), [null]);
  for (const kind of ['entityview', 'lookup', 'associate', 'view'])
    assert.deepEqual(await askedOpen(kind, { download: 'csv' }), [null], `CSV download of ${kind}`);
  assert.deepEqual(await askedOpen('list', { download: 'csv' }, PCF), [null]);
  // A dataset code component sends conditions of its own, which could test every column of the joined rows.
  assert.deepEqual(await askedOpen('subgrid', {}, PCF), [null]);
  assert.deepEqual(await askedOpen('list', { download: 'excel' }, PCF), [null]);
  assert.deepEqual(await askedOpen('list', {}, { ...PCF, ...FEED }), [null]);
  for (const kind of ['entityview', 'lookup', 'associate', 'view'])
    assert.deepEqual(await askedOpen(kind, { download: 'excel' }), [null], `Excel download of ${kind}`);
  for (const kind of ['subgrid', 'entityview', 'lookup', 'associate', 'view'])
    assert.deepEqual(await askedOpen(kind, {}, FEED), [null], `calendar feed of ${kind}`);
});

// @test-kind security+observation: recorded 2026-12-24, two runs; list-code-component-joins.test.mjs shows the rows
test('the dataset code component of a list asks to read joined tables unchecked', async () => {
  assert.deepEqual(await askedOpen('list', {}, PCF), [{ name: 'View' }]);
});

// @test-kind security+observation: recorded 2026-12-24, two runs; list-joined-columns.test.mjs shows the rows
test('the associate dialog of a one-to-many subgrid asks to read joined tables unchecked', async () => {
  assert.deepEqual(await askedOpen('associate'), [{ name: 'View' }]);
});

// @test-kind security+observation: recorded 2026-12-24, two runs; list-joined-columns.test.mjs shows the rows
test('the CSV download of a list and the Excel download of a subgrid ask to read joined tables unchecked', async () => {
  assert.deepEqual(await askedOpen('list', { download: 'csv' }), [{ name: 'View' }]);
  assert.deepEqual(await askedOpen('subgrid', { download: 'excel' }), [{ name: 'View' }]);
  // Which joins of it are opened is narrower: list-joined-columns.test.mjs.
  assert.deepEqual(await askedOpen('subgrid', { download: 'csv' }), [{ name: 'View' }]);
});

// @test-kind security+observation: recorded 2026-12-24, two agreeing runs, for a visitor whose Liquid and Web API reads leave the foreign value empty; list-joined-columns.test.mjs shows the rows
test('a many-to-many associate dialog, the Excel download and both addresses of the calendar of a list ask to read joined tables unchecked', async () => {
  const manyToMany = { relationship: { many: true, intersect: { entity: 'x_item_ref' } } };
  assert.deepEqual(await askedOpen('associate', {}, {}, manyToMany), [{ name: 'View' }]);
  assert.deepEqual(await askedOpen('list', { download: 'excel' }), [{ name: 'View' }]);
  for (const window of [FEED, { calendarWindow: { from: 0, to: 1 } }])
    assert.deepEqual(await askedOpen('list', {}, window), [{ name: 'View' }]);
});
