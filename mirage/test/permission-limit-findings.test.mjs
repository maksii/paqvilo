// @test-kind contract: the findings that tell the developer which limit refused a read; what the visitor sees is tested where it is recorded
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataError, DataStore } from '../lib/data.mjs';
import { exceedsPermissionLimit, unreportedFinding } from '../lib/permission-limit.mjs';
import { grant, id, join, joinedViewSite, view, VISITOR } from './support/joined-view-site.mjs';

const EXCEEDED = 'PERMISSION_LINK_BUDGET_EXCEEDED';
const JOIN_ROWS = 'FETCH_JOIN_LIMIT_EXCEEDED';
const UNCHECKED = 'PERMISSION_LIST_LIMIT_UNCHECKED';
const plain = view('', { columns: ['x_name'] });
const names = '{% for r in rows %}{{ r.x_name }};{% endfor %}';
const liquid = {
  tag: `{% fetchxml q %}${plain.fetchXml}{% endfetchxml %}{% assign rows = q.results.entities %}${names}`,
  one: `{% assign r = entities['x_ref']['${id('e1')}'] %}{{ r.x_name }};`,
  two: `{{ entities['x_ref']['${id('e1')}'].x_name }};{{ entities['x_ref']['${id('e3')}'].x_name }};`,
  relation: `{% assign o = entities['x_item']['${id('11')}'] %}{% assign rows = o.x_item_refs %}${names}`,
};
/** `count` Parent permissions of x_ref over Contact permissions of x_item on as many columns, in place of the Global one. */
function parentPermissions(count) {
  return (state) => {
    state.permissions = state.permissions.filter(({ entity }) => entity !== 'x_ref');
    const relationship = { entity: 'x_item', from: 'x_item', to: 'x_itemid', many: false };
    for (let index = 1; index <= count; index++) {
      const field = `x_v${index}`;
      state.mappings.x_item.fields[field] = { dataverseType: 'lookup', targets: ['contact'] };
      state.tables.x_item[0][field] = { id: VISITOR, logical_name: 'contact' };
      state.permissions.push(
        grant(`item-${index}`, 'x_item', 'contact', { field }),
        grant(`ref-${index}`, 'x_ref', 'parent', { parentPermissionId: `item-${index}`, relationship }),
      );
    }
  };
}
/** Every occurrence of a finding: the log has a line for each, where the list keeps one entry with a count. */
async function occurrences(site, code) {
  const { items } = await (await fetch(`${site.app.url}/_sim/api/logs?type=diagnostic&limit=1000`)).json();
  return items.map((line) => line.diagnostic).filter((finding) => finding.code === code);
}
const openSite = (t, count, options) =>
  joinedViewSite(t, {
    views: { refs: plain },
    subgrids: { Refs: { view: plain, relationship: 'x_item_refs' } },
    lookupView: plain,
    liquid,
    edit: parentPermissions(count),
    ...options,
  });
/** Every kind of read of x_ref, the path that its finding names and the number of reads that fail. */
const reads = {
  fetchxml: [(site) => site.get('/tag/'), '/tag/'],
  'a record': [(site) => site.get('/one/'), '/one/'],
  'two records': [(site) => site.get('/two/'), '/two/', 2],
  'a relation': [(site) => site.get('/relation/'), '/relation/'],
  entityview: [(site) => site.get('/refs-view/'), '/refs-view/'],
  'an edit form': [(site) => site.get(`/ref/?id=${id('e1')}`), '/ref/'],
  'a list': [(site) => site.list('refs'), '/_services/entity-grid-data.json/'],
  'a subgrid': [(site) => site.subgrid('Refs'), '/_services/entity-subgrid-data.json/'],
  'a lookup dialog': [(site) => site.lookupDialog(), '/_services/entity-lookup-grid-data.json/'],
  'the Web API by ID': [(site) => site.get(`/_api/x_refs(${id('e1')})?$select=x_name`), '/_api/x_refs('],
  'the Web API with fetchXml': [
    (site) => site.get(`/_api/x_refs?fetchXml=${encodeURIComponent(plain.fetchXml)}`),
    '/_api/x_refs',
  ],
};

for (const pipeline of [undefined, 'native-classic'])
  test(`each read over the limit of joins reports it once (${pipeline ?? 'default'})`, async (t) => {
    const observed = pipeline && { tablePermissionQueryPipeline: pipeline };
    const site = await openSite(t, 16, { observed });
    let before = 0;
    for (const [name, [read, path, count = 1]] of Object.entries(reads)) {
      const answer = await read(site);
      assert.doesNotMatch(JSON.stringify(answer.body), /F1/, name);
      const findings = (await occurrences(site, EXCEEDED)).slice(before);
      before += findings.length;
      assert.equal(findings.length, count, name);
      for (const finding of findings) {
        assert.ok(finding.path.startsWith(path), `${name}: ${finding.path}`);
        assert.deepEqual([finding.table, finding.generatedLinks, finding.limit], ['x_ref', 16, 15], name);
        assert.equal(finding.repeatedJoins[0].permissions.length, 16, name);
      }
    }
    // The list counts one report for each load of a page.
    for (let load = 0; load < 3; load++) await site.get('/tag/');
    const [entry, ...others] = (await site.findings(EXCEEDED)).filter(({ path }) => path === '/tag/');
    assert.deepEqual([others.length, entry.count], [0, 4]);
  });

test('a query with too many joins of its own is told so, not to change permissions', async (t) => {
  // Sixteen joins of the query itself, one more than QueryLinkEntityLimit allows, beside two permissions.
  const joins = Array.from({ length: 16 }, (_, index) => join('x_case', 'outer', '', `j${index}`)).join('');
  const joined = view(joins, { columns: ['x_name'] });
  const site = await openSite(t, 2, {
    views: { refs: joined },
    liquid: { own: `{% fetchxml q %}${joined.fetchXml}{% endfetchxml %}{{ q.results.entities.size }}` },
  });
  for (const read of [() => site.get('/own/'), () => site.list('refs')]) await read();
  const findings = await site.findings(EXCEEDED);
  assert.deepEqual(
    findings.map(({ authoredLinks, limit, setting }) => [authoredLinks, limit, setting]),
    Array.from({ length: 2 }, () => [16, 15, 'QueryLinkEntityLimit']),
  );
  for (const { message } of findings)
    assert.equal(
      message,
      'The query has too many joins of its own: its 16 joins and filter links pass QueryLinkEntityLimit (15) without any table permission. Remove joins from the query.',
    );
});

test('a raised limit answers every read without a finding', async (t) => {
  const platform = { QueryLinkEntityLimit: 50, FetchLinkAndFilterLimit: 50 };
  const site = await openSite(t, 16, {
    edit: (state) => {
      parentPermissions(16)(state);
      state.simulator.platformOverrides = platform;
    },
  });
  for (const [name, [read]] of Object.entries(reads)) assert.match(JSON.stringify((await read(site)).body), /F1/, name);
  assert.deepEqual(await site.findings(EXCEEDED), []);
});

test('each read over the bound of joined rows reports it once', async (t) => {
  const site = await openSite(t, 2, {
    edit: (state) => {
      parentPermissions(2)(state);
      state.simulator.platformOverrides = { FetchJoinRowLimit: 1 };
    },
  });
  // A read by ID checks the permissions of one row without joining rows; the form sends its own query for the row.
  const byId = ['a record', 'two records', 'the Web API by ID'];
  // That query joins one row, however many permissions it has, so it stays within a bound of one.
  const form = 'an edit form';
  assert.match((await reads[form][0](site)).body, /F1/);
  assert.deepEqual(await occurrences(site, JOIN_ROWS), []);
  const queries = Object.entries(reads).filter(([name]) => ![...byId, form].includes(name));
  const lanes = {
    ...Object.fromEntries(queries),
    'a download': [(site) => site.download('refs'), '/_services/download'],
  };
  let before = 0;
  for (const [name, [read, path]] of Object.entries(lanes)) {
    await read(site).catch(() => null);
    const findings = (await occurrences(site, JOIN_ROWS)).slice(before);
    before += findings.length;
    assert.equal(findings.length, 1, name);
    const [{ readTable, table, limit, setting, message, path: reported }] = findings;
    assert.ok(reported.startsWith(path), `${name}: ${reported}`);
    assert.deepEqual([readTable, table, limit, setting], ['x_ref', 'x_item', 1, 'FetchJoinRowLimit'], name);
    assert.match(message, /Narrow the query .* or raise the platform setting FetchJoinRowLimit\.$/, name);
  }
});

test('a grid, a lookup dialog and a download report every other failed read once, and no refusal', async (t) => {
  const site = await openSite(t, 0, { edit: undefined });
  const { store } = site.app;
  const run = store.fetchXmlCore;
  let failure = null;
  store.fetchXmlCore = function (xml, identity, options) {
    if (failure && options.portalRequest && xml.includes('<entity name="x_ref"')) throw failure();
    return run.call(this, xml, identity, options);
  };
  const services = {
    list: () => site.list('refs'),
    subgrid: () => site.subgrid('Refs'),
    lookup: () => site.lookupDialog(),
    download: () => site.download('refs').catch(() => null),
  };
  for (const [name, read] of Object.entries(services)) {
    const all = async () => (await occurrences(site, 'UnsupportedQuery')).length;
    const before = await all();
    failure = () => new DataError('An invented refusal of the query', 400, 'UnsupportedQuery');
    await read();
    assert.equal((await all()) - before, 1, name);
    failure = () => new DataError('No permission', 403, 'PermissionDenied');
    await read();
    assert.deepEqual(await site.findings('PermissionDenied'), [], name);
    failure = null;
  }
  const [entry] = await site.findings('UnsupportedQuery');
  assert.match(entry.path, /^\/_services\//);
  assert.equal(entry.message, 'An invented refusal of the query');
});

/** The permission paths of an invented child table; each builds one permission and what it stands under. */
const contactId = id('0c');
const under = (index, relationship) => ({ parentPermissionId: `up-${index}`, relationship });
const PATHS = {
  lookup: (index) => [
    grant(`up-${index}`, 'x_order', 'contact', { field: `x_v${index}` }),
    grant(`line-${index}`, 'x_line', 'parent', under(index, { entity: 'x_order', from: 'x_order', to: 'x_orderid' })),
  ],
  reversed: (index) => [
    grant(`up-${index}`, 'x_order', 'contact', { field: `x_v${index}` }),
    grant(
      `line-${index}`,
      'x_line',
      'parent',
      under(index, { entity: 'x_order', from: 'x_lineid', to: 'x_line', many: true }),
    ),
  ],
  // The order is the child of the line and itself a child of the note.
  twoReversed: (index) => [
    grant(`top-${index}`, 'x_note', 'contact', { field: `x_v${index}` }),
    grant(`up-${index}`, 'x_order', 'parent', {
      parentPermissionId: `top-${index}`,
      relationship: { entity: 'x_note', from: 'x_note', to: 'x_noteid' },
    }),
    grant(
      `line-${index}`,
      'x_line',
      'parent',
      under(index, { entity: 'x_order', from: 'x_lineid', to: 'x_line', many: true }),
    ),
  ],
  sameTable: (index) => [
    grant(`up-${index}`, 'x_line', 'contact', { field: `x_v${index}`, operations: ['append'] }),
    grant(`line-${index}`, 'x_line', 'parent', under(index, { entity: 'x_line', from: 'x_parent', to: 'x_lineid' })),
  ],
  // The line is below a line that is itself a child of the note. That one needs Read too, so it is a path of its own.
  twoSameTable: (index) => [
    grant(`top-${index}`, 'x_note', 'contact', { field: `x_v${index}` }),
    grant(`up-${index}`, 'x_line', 'parent', {
      parentPermissionId: `top-${index}`,
      relationship: { entity: 'x_note', from: 'x_note', to: 'x_noteid' },
    }),
    grant(`line-${index}`, 'x_line', 'parent', under(index, { entity: 'x_line', from: 'x_parent', to: 'x_lineid' })),
  ],
  // The line points at an order, which is linked to notes in a many-to-many relationship.
  lookupThenMany: (index) => [
    grant(`top-${index}`, 'x_note', 'contact', { field: `x_v${index}` }),
    grant(`up-${index}`, 'x_order', 'parent', {
      parentPermissionId: `top-${index}`,
      relationship: {
        entity: 'x_note',
        from: 'x_orderid',
        to: 'x_noteid',
        many: true,
        intersect: { entity: 'x_order_note', from: 'x_orderid', to: 'x_noteid' },
      },
    }),
    grant(`line-${index}`, 'x_line', 'parent', under(index, { entity: 'x_order', from: 'x_order', to: 'x_orderid' })),
  ],
  // The order points at a note that points back at the order.
  cyclic: (index) => {
    const step = (name, table, above, parent) =>
      grant(`${name}-${index}`, table, 'parent', {
        parentPermissionId: `${above}-${index}`,
        relationship: { entity: parent, from: parent, to: `${parent}id` },
      });
    return [
      step('top', 'x_note', 'up', 'x_order'),
      step('up', 'x_order', 'top', 'x_note'),
      step('line', 'x_line', 'up', 'x_order'),
    ];
  },
};
function openStore(t, counts, more = []) {
  let index = 0;
  const permissions = Object.entries(counts).flatMap(([path, count]) =>
    Array.from({ length: count }, () => PATHS[path](++index)).flat(),
  );
  const mapping = (logicalName) => ({
    logicalName,
    entitySet: `${logicalName}s`,
    idColumn: `${logicalName}id`,
    nameColumn: 'x_name',
  });
  const tables = ['x_order', 'x_line', 'x_note'];
  const store = new DataStore({
    state: {
      mappings: Object.fromEntries(tables.map((table) => [table, mapping(table)])),
      tables: Object.fromEntries(tables.map((table) => [table, []])),
      permissions: [...permissions, ...more],
      plugins: [],
      settings: { permissionMode: 'enforce' },
    },
  });
  t.after(() => store.close());
  return store;
}
const visitor = { contactId, id: contactId, roles: ['Member'] };
/** The findings of a list, or the limit that refuses it. */
function listed(store, { table = 'x_line', lookups = [] } = {}) {
  const findings = [];
  try {
    store.assertListQuery(table, visitor, lookups, (finding) => findings.push(finding));
  } catch (error) {
    assert.ok(exceedsPermissionLimit(error));
    assert.ok(unreportedFinding(error), 'the caller that answers the error reports the finding');
    return [error.details.setting, error.details.filterLinks];
  }
  return findings;
}

test('a store query with a plug-in step on it reports the limit once and names the paths', (t) => {
  const store = openStore(t, { lookup: 28 });
  store.setPluginPipeline(
    () => {},
    () => true,
  );
  const findings = [];
  const diagnostic = (finding) => findings.push(finding);
  const read = (options) =>
    store.query('x_line', { $select: 'x_name' }, visitor, undefined, { portalRequest: true, ...options });
  assert.throws(
    () => read({ diagnostic }),
    (error) => exceedsPermissionLimit(error) && !unreportedFinding(error),
  );
  assert.deepEqual(
    findings.map(({ table, generatedLinks, grantPaths }) => [table, generatedLinks, grantPaths.length]),
    [['x_line', 28, 28]],
  );
  // Without the option the finding stays with the error, for the caller that answers it.
  assert.throws(read, (error) => unreportedFinding(error)?.code === EXCEEDED);
});

test('a list counts the permissions whose filter is recorded beside those whose filter is not', (t) => {
  assert.deepEqual(listed(openStore(t, { lookup: 28 })), ['FetchLinkAndFilterLimit', 28]);
  // One step costs one filter link in each direction and within one table.
  for (const other of ['reversed', 'sameTable']) {
    assert.deepEqual(listed(openStore(t, { lookup: 26, [other]: 1 })), []);
    assert.deepEqual(listed(openStore(t, { lookup: 27, [other]: 1 })), ['FetchLinkAndFilterLimit', 28], other);
  }
  for (const [other, lookup] of [
    ['twoReversed', 27],
    ['twoSameTable', 26],
  ]) {
    assert.deepEqual(listed(openStore(t, { lookup: lookup + 1, [other]: 1 })), ['FetchLinkAndFilterLimit', 28], other);
    const [finding, ...rest] = listed(openStore(t, { lookup, [other]: 1 }));
    assert.deepEqual(rest, []);
    const { code, severity, table, paths, countedPaths, countedLinks, limit } = finding;
    assert.deepEqual([code, severity, table], [UNCHECKED, 'info', 'x_line']);
    assert.deepEqual([paths, countedPaths, countedLinks, limit], [28, 27, 27, 27]);
  }
});

test('a list with more than 15 paths names the permissions that it could not count and the reason', (t) => {
  assert.deepEqual(listed(openStore(t, { lookup: 27 })), []);
  assert.deepEqual(listed(openStore(t, { reversed: 16 })), []);
  assert.deepEqual(listed(openStore(t, { twoReversed: 9 })), []);
  for (const [path, reason, paths = 16] of [
    ['twoReversed', 'a parent table that points at its children'],
    ['twoSameTable', 'a parent permission on the same table', 32],
    ['lookupThenMany', 'a many-to-many relationship after a lookup'],
    ['cyclic', 'Cyclic or excessive OData permission parent path.'],
  ]) {
    const [finding, ...rest] = listed(openStore(t, { [path]: 16 }));
    assert.deepEqual(rest, []);
    assert.equal(finding.uncounted.length, 16);
    assert.deepEqual(finding.uncounted[0], { permission: 'line-1', reason });
    assert.ok(finding.message.includes(`16 of the ${paths} permission paths of x_line`), finding.message);
    assert.ok(finding.message.includes(`(${reason})`), finding.message);
  }
  // A Global permission reads the table without a filter.
  assert.deepEqual(listed(openStore(t, { twoReversed: 16 }, [grant('all', 'x_line', 'global')])), []);
});

test('a list with few paths is reported when the estimate for the uncounted ones passes the limit', (t) => {
  // Two steps cost three filter links where they are recorded, so nine such paths fit and ten do not.
  assert.deepEqual(listed(openStore(t, { twoReversed: 9 })), []);
  const estimates = (counts, options) =>
    listed(openStore(t, counts, [grant('notes', 'x_note', 'global')]), options).map(
      ({ paths, countedLinks, estimatedLinks, limit }) => [paths, countedLinks, estimatedLinks, limit],
    );
  assert.deepEqual(estimates({ twoReversed: 10 }), [[10, 0, 30, 27]]);
  assert.deepEqual(estimates({ lookup: 9, twoReversed: 6 }), []);
  assert.deepEqual(estimates({ lookup: 10, twoReversed: 5 }), []);
  // The join of a lookup in $expand counts too.
  const lookups = [{ entity: 'x_line', from: 'x_line', to: 'x_lineid', many: false }];
  assert.deepEqual(estimates({ twoReversed: 9 }, { table: 'x_note', lookups }), [[9, 0, 28, 27]]);
  const [finding] = listed(openStore(t, { twoReversed: 10 }));
  assert.deepEqual(finding.uncounted[0], {
    permission: 'line-1',
    reason: 'a parent table that points at its children',
  });
  assert.match(finding.message, /the list has 30 joins and filter links/);
});

test('the permissions of a table in $expand are counted and reported as those of the list', (t) => {
  const lookups = [{ entity: 'x_line', from: 'x_line', to: 'x_lineid', many: false }];
  const notes = [grant('notes', 'x_note', 'global')];
  const expanded = (counts) => listed(openStore(t, counts, notes), { table: 'x_note', lookups });
  // The lookup is one join of its own.
  assert.deepEqual(expanded({ lookup: 26 }), []);
  assert.deepEqual(expanded({ lookup: 27, twoReversed: 1 }), ['FetchLinkAndFilterLimit', 27]);
  assert.deepEqual(
    expanded({ lookup: 4, twoSameTable: 6 }).map(({ table, paths, countedPaths }) => [table, paths, countedPaths]),
    [['x_line', 16, 10]],
  );
  const store = openStore(t, { twoReversed: 16 });
  const findings = [];
  for (const kind of ['one-to-many', 'many-to-many', 'lookup'])
    store.assertChildrenQuery('x_line', visitor, { kind }, (finding) => findings.push(finding));
  assert.deepEqual(
    findings.map(({ code, uncounted }) => [code, uncounted.length]),
    [
      [UNCHECKED, 16],
      [UNCHECKED, 16],
      [UNCHECKED, 16],
    ],
  );
});

test('the Web API reports a list and an $expand whose permissions it could not count', async (t) => {
  const site = await openSite(t, 0, {
    edit: (state) => {
      const relationship = { entity: 'x_item', from: 'x_refid', to: 'x_pick', many: true };
      parentPermissions(16)(state);
      // Two steps: the item points at its x_ref and is itself a child of a case.
      const item = { entity: 'x_case', from: 'x_case', to: 'x_caseid', many: false };
      for (const permission of [...state.permissions])
        if (permission.entity === 'x_ref') permission.relationship = relationship;
        else if (permission.entity === 'x_item' && permission.scope === 'contact') {
          const { field } = permission;
          state.permissions.push(grant(`case-${field}`, 'x_case', 'contact', { field }));
          Object.assign(permission, { scope: 'parent', parentPermissionId: `case-${field}`, relationship: item });
          delete permission.field;
        }
      state.tables.x_item[0].x_pick = { id: id('e1'), logical_name: 'x_ref' };
    },
    files: {
      'portal/item.sitesetting.yml':
        "- adx_name: Webapi/x_item/enabled\n  adx_value: 'true'\n- adx_name: Webapi/x_item/fields\n  adx_value: 'x_itemid,x_name,x_pick'",
    },
  });
  const urls = {
    'x_refs?$select=x_name': 'a parent table that points at its children',
    'x_items?$select=x_name&$expand=x_pick($select=x_name)': 'a parent table that points at its children',
    'x_items?$select=x_name&$expand=x_item_refs($select=x_name)': 'a parent table that points at its children',
    'x_items?$select=x_name&$expand=x_item_linked($select=x_name)': 'a parent table that points at its children',
    [`x_items(${id('11')})?$select=x_name&$expand=x_item_linked($select=x_name)`]:
      'a parent table that points at its children',
    // One finding for x_ref, although two reads of it are not counted.
    'x_items?$select=x_name&$expand=x_item_refs($select=x_name),x_item_linked($select=x_name)':
      'a parent table that points at its children',
    'x_cases?$select=x_name&$expand=x_item($select=x_name;$expand=x_item_refs($select=x_name))':
      'a parent table that points at its children',
  };
  let before = 0;
  for (const [url, reason] of Object.entries(urls)) {
    const { status, body } = await site.get(`/_api/${url}`);
    assert.equal(status, 200, `${url} ${body}`);
    const findings = (await occurrences(site, UNCHECKED)).slice(before);
    before += findings.length;
    assert.deepEqual(
      findings.map((finding) => [finding.table, finding.uncounted[0].reason]),
      [['x_ref', reason]],
      url,
    );
  }
  // A list in use is one entry.
  await site.get('/_api/x_refs?$select=x_name');
  const listed = (await site.findings(UNCHECKED)).filter(({ path }) => path === '/_api/x_refs');
  assert.deepEqual(
    listed.map(({ count }) => count),
    [2],
  );
});

test('a list counts a path that it can only estimate once', async (t) => {
  // Parent permissions of x_ref over x_item, whose own Parent permission leads through a many-to-many relationship.
  const toTop = { entity: 'x_top', from: 'x_itemid', to: 'x_topid', many: true };
  toTop.intersect = { entity: 'x_item_top', from: 'x_itemid', to: 'x_topid' };
  const toItem = { entity: 'x_item', from: 'x_item', to: 'x_itemid', many: false };
  const estimate = async (count) => {
    const site = await joinedViewSite(t, {
      views: { refs: plain },
      edit(state) {
        const text = { dataverseType: 'nvarchar' };
        const table = (name, rest) => ({ logicalName: name, entitySet: `${name}s`, idColumn: `${name}id`, ...rest });
        const visitor = { dataverseType: 'lookup', targets: ['contact'] };
        state.mappings.x_top = table('x_top', { nameColumn: 'x_name', fields: { x_name: text, x_visitor: visitor } });
        state.mappings.x_item_top = table('x_item_top', { isIntersect: true, fields: {} });
        state.mappings.x_item.relationships = { ...state.mappings.x_item.relationships, x_item_tops: toTop };
        Object.assign(state.tables, { x_top: [], x_item_top: [] });
        state.permissions = state.permissions.filter(({ entity }) => entity !== 'x_ref');
        for (let index = 0; index < count; index++)
          state.permissions.push(
            grant(`top-${index}`, 'x_top', 'contact', { field: 'x_visitor' }),
            grant(`item-${index}`, 'x_item', 'parent', { parentPermissionId: `top-${index}`, relationship: toTop }),
            grant(`ref-${index}`, 'x_ref', 'parent', { parentPermissionId: `item-${index}`, relationship: toItem }),
          );
      },
    });
    const { status } = await site.get('/_api/x_refs?$select=x_name');
    const found = await site.findings(UNCHECKED);
    return [status, ...found.map((finding) => [finding.countedLinks, finding.estimatedLinks, finding.limit])];
  };
  // Three links for a path of two steps.
  assert.deepEqual(await estimate(9), [200]);
  assert.deepEqual(await estimate(10), [200, [0, 30, 27]]);
  assert.deepEqual(await estimate(16), [200, [0, 48, 27]]);
});
