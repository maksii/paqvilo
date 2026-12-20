// @test-kind contract: the local record store addresses the named row, keeps paging finite and refuses values it cannot store
// Regressions of the record store (mirage/lib/data.mjs) over invented tables. Costs are counted, never timed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { builtInKey } from '../lib/dataverse-elastic.mjs';
import { webApiPolicy } from '../lib/webapi-policy.mjs';
import { readFixture } from './read-projection-fixture.mjs';

const id = (n) => `00100000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const ADMIN = { admin: true };
const storeOf = ({ mappings, tables, ...rest }) =>
  new DataStore({ state: { ...emptyState(), mappings, tables, ...rest } });
const reference = (logical_name, n, name = `${logical_name}${n}`) => ({ id: id(n), logical_name, name });
const text = { dataverseType: 'nvarchar' };

// An elastic row is its id within its partition: the same id in another partition is another row.
const elasticChildren = (cascade) => ({
  mappings: {
    parent: {
      entitySet: 'parents',
      idColumn: 'parentid',
      relationships: { events: { entity: 'event', from: 'parentid', to: 'parent', many: true } },
    },
    event: {
      entitySet: 'events',
      idColumn: 'eventid',
      tableType: 'Elastic',
      relationships: {
        parent: { entity: 'parent', from: 'parent', to: 'parentid', many: false, cascade: { delete: cascade } },
      },
    },
  },
});

for (const [cascade, expected] of [
  ['Cascade', [['A', null]]],
  [
    'RemoveLink',
    [
      ['A', null],
      ['B', null],
    ],
  ],
])
  test(`a ${cascade} delete changes the elastic row that references the deleted one, not its namesake partition`, async () => {
    const store = storeOf({
      ...elasticChildren(cascade),
      tables: {
        parent: [{ parentid: id(1) }],
        event: [
          { eventid: id(9), partitionid: 'A', parent: null },
          { eventid: id(9), partitionid: 'B', parent: reference('parent', 1) },
        ],
      },
    });
    await store.remove('parent', id(1), ADMIN);
    assert.deepEqual(
      store.state.tables.event.map((row) => [row.partitionid, row.parent]),
      expected,
    );
  });

for (const [label, write, expected] of [
  ['update', (store) => store.updateRecord('event', id(9), { n: 'b2' }, ADMIN, { partitionId: 'B' }), ['A a', 'B b2']],
  ['delete', (store) => store.removeRecord('event', id(9), ADMIN, { partitionId: 'B' }), ['A a']],
  [
    'create',
    (store) => store.createRecord('event', { eventid: id(9), partitionid: 'C', n: 'c' }, ADMIN),
    ['A a', 'B b', 'C c'],
  ],
])
  test(`an SDK ${label} during a read commits to its own elastic partition`, async () => {
    const store = storeOf({
      mappings: {
        item: { entitySet: 'items', idColumn: 'itemid' },
        event: { entitySet: 'events', idColumn: 'eventid', tableType: 'Elastic' },
      },
      tables: {
        item: [{ itemid: id(1) }],
        event: [
          { eventid: id(9), partitionid: 'A', n: 'a' },
          { eventid: id(9), partitionid: 'B', n: 'b' },
        ],
      },
    });
    store.setPluginPipeline(
      (context) => {
        if (context.operation === 'retrieve' && context.stage === 40) store.sdkMutation(() => write(store));
      },
      ({ entity }) => entity === 'item',
    );
    store.get('item', id(1), ADMIN);
    await store.settleReadLanes();
    assert.deepEqual(
      store.state.tables.event.map((row) => `${row.partitionid} ${row.n}`),
      expected,
    );
  });

test('an association links the elastic row of the addressed partition', async () => {
  for (const [key, linked] of [
    [id(9), 'none'],
    [`eventid=${id(9)},partitionid='B'`, 'B'],
  ]) {
    const store = storeOf({
      ...elasticChildren('RemoveLink'),
      tables: {
        parent: [{ parentid: id(1) }],
        event: [{ eventid: id(9), partitionid: 'A' }, { eventid: id(9), partitionid: 'B' }, { eventid: id(9) }],
      },
    });
    await store.associate('parent', id(1), 'events', key, ADMIN);
    assert.deepEqual(
      store.state.tables.event.filter((row) => row.parent).map((row) => row.partitionid ?? 'none'),
      [linked],
      key,
    );
  }
});

test('a $ref over the Dataverse Web API links and unlinks the elastic row of the addressed partition', async (t) => {
  const { mappings } = elasticChildren('RemoveLink');
  mappings.event.alternateKeys = [builtInKey('eventid')];
  const f = await readFixture(t, {
    mappings,
    tables: {
      parent: [{ parentid: id(1) }],
      event: [{ eventid: id(9), partitionid: 'A' }, { eventid: id(9), partitionid: 'B' }, { eventid: id(9) }],
    },
  });
  const linked = () => f.store.state.tables.event.filter((row) => row.parent).map((row) => row.partitionid ?? 'none');
  const reference = `/api/data/v9.2/events(eventid=${id(9)},partitionid='B')`;
  // The fixture asks for return=representation: the link answers the linked row (live cov-writes/1797629102654
  // writes.prefer-representation-ref).
  const added = await f.request('POST', `/parents(${id(1)})/events/$ref`, { '@odata.id': reference });
  assert.equal(added.status, 200, await added.text());
  assert.deepEqual(linked(), ['B']);
  const removed = await f.request('DELETE', `/parents(${id(1)})/events/$ref?$id=${encodeURIComponent(reference)}`);
  assert.equal(removed.status, 204, await removed.text());
  assert.deepEqual(linked(), []);
});

test('a number too large to round is refused by the column range instead of being stored as NaN', async (t) => {
  const f = await readFixture(t, {
    mappings: {
      item: {
        entitySet: 'items',
        idColumn: 'itemid',
        nameColumn: 'label',
        fields: { label: text, size: { dataverseType: 'float', precision: 5, minValue: -1e11, maxValue: 1e11 } },
      },
    },
    tables: { item: [{ itemid: id(1), label: 'one', size: 1 }] },
  });
  const response = await f.request('PATCH', `/items(${id(1)})`, { size: 1e17 });
  assert.equal(response.status, 400, await response.text());
  assert.equal(f.store.state.tables.item[0].size, 1);
});

// @test-kind security: a lookup set by a deep insert needs the Append and Append To grants a bound lookup needs (local rule, no native capture of the deep insert)
test('a single-valued deep insert is authorized like a bound lookup', async () => {
  const grant = (entity, operations) => ({ id: entity, entity, scope: 'global', operations, roles: ['Member'] });
  const create = async (operations, data) => {
    const store = storeOf({
      mappings: {
        parent: { entitySet: 'parents', idColumn: 'parentid', nameColumn: 'label' },
        child: {
          entitySet: 'children',
          idColumn: 'childid',
          nameColumn: 'label',
          relationships: { parent: { entity: 'parent', from: 'parent', to: 'parentid', many: false } },
        },
      },
      tables: { parent: [{ parentid: id(1), label: 'P' }], child: [] },
      settings: { associationPermissions: 'enforce' },
      permissions: [grant('parent', operations), grant('child', operations)],
    });
    const identity = { id: id(2), contactId: id(2), roles: ['Member'] };
    const outcome = await store.create('child', data, identity).then(
      () => 'created',
      (error) => error.status,
    );
    return [outcome, store.state.tables.child.length, store.state.tables.parent.length];
  };
  const bound = { label: 'c', 'parent@odata.bind': `/parents(${id(1)})` },
    deep = { label: 'c', parent: { label: 'new' } };
  assert.deepEqual(await create(['read', 'create'], bound), [403, 0, 1]);
  assert.deepEqual(await create(['read', 'create'], deep), [403, 0, 1]);
  assert.deepEqual(await create(['read', 'create', 'append', 'appendTo'], deep), ['created', 1, 2]);
});

const lookupMappings = {
  team: { entitySet: 'teams', idColumn: 'teamid', nameColumn: 'label', fields: { label: text } },
  person: { entitySet: 'persons', idColumn: 'personid', nameColumn: 'label', fields: { label: text } },
  item: {
    entitySet: 'items',
    idColumn: 'itemid',
    nameColumn: 'label',
    fields: {
      label: text,
      note: text,
      holder: { dataverseType: 'lookup', targets: ['team', 'person'] },
      crew: { dataverseType: 'lookup', targets: ['team'] },
    },
    relationships: {
      holder_team: { entity: 'team', from: 'holder', to: 'teamid', many: false },
      holder_person: { entity: 'person', from: 'holder', to: 'personid', many: false },
      crew: { entity: 'team', from: 'crew', to: 'teamid', many: false },
    },
  },
};
const lookupTables = () => ({
  team: [1, 2, 3].map((n) => ({ teamid: id(n), label: `T${n}` })),
  person: [4, 5, 6].map((n) => ({ personid: id(n), label: `P${n}` })),
  item: Array.from({ length: 6 }, (_, i) => ({
    itemid: id(50 + i),
    label: `i${i}`,
    note: [null, '', '', '', 'b', 'a'][i],
    holder: i < 3 ? reference('team', i + 1, `T${i + 1}`) : reference('person', i + 1, `P${i + 1}`),
    // Names the targets had before they were renamed, in the opposite order; the last target no longer exists.
    crew: i === 5 ? reference('team', 99, 'gone') : reference('team', (i % 3) + 1, `old${9 - (i % 3)}`),
  })),
});

// A navigation is no order column (live open19 order.037): its value is.
for (const order of ['holder', 'holder desc', '_crew_value', '_crew_value desc', 'note', 'note desc'])
  test(`paging by value reads every row once, in the unpaged order: ${order}`, async (t) => {
    const f = await readFixture(t, { mappings: lookupMappings, tables: lookupTables() });
    const url = `/items?$select=label&$orderby=${encodeURIComponent(order)}`;
    const labels = (body) => body.value.map((row) => row.label);
    const whole = labels(await f.json(await f.request('GET', url), 200));
    const paged = [];
    let next = url;
    for (let page = 0; next && page < 6; page++) {
      const body = await f.json(await f.request('GET', next, undefined, { prefer: 'odata.maxpagesize=2' }), 200);
      paged.push(...labels(body));
      next = body['@odata.nextLink']?.replace(/^.*\/api\/data\/v9\.2/, '');
    }
    assert.equal(whole.length, 6);
    assert.deepEqual(paged, whole);
  });

// Labels of every page, following the continuation; the last row of the first page is deleted before the second one.
async function labelsAfterDeletion(readPage, remove) {
  const labels = [];
  let next;
  for (let page = 1; page < 7; page++) {
    const { rows, continuation } = await readPage(page, next);
    labels.push(...rows.map((row) => row.label));
    if (page === 1) await remove(rows.at(-1).itemid);
    if (!(next = continuation)) return labels;
  }
  return assert.fail(`paging never ended: ${labels}`);
}

// i0 holds null, i1 to i3 an empty text. Descending, the first page holds text and the second one ends on an empty text.
for (const [direction, expected] of [
  ['asc', 'i0 i1 i2 i3 i5 i4'],
  ['desc', 'i4 i5 i1 i2 i3 i0'],
]) {
  test(`Web API paging continues after a deleted row with an empty text (${direction})`, async (t) => {
    const f = await readFixture(t, { mappings: lookupMappings, tables: lookupTables() });
    const url = `/items?$select=label&$orderby=note%20${direction}`;
    const labels = await labelsAfterDeletion(
      async (_page, next) => {
        const response = await f.request('GET', next ?? url, undefined, { prefer: 'odata.maxpagesize=2' });
        const body = await f.json(response, 200);
        const continuation = body['@odata.nextLink']?.replace(/^.*\/api\/data\/v9\.2/, '');
        return { rows: body.value, continuation };
      },
      (itemid) => f.store.remove('item', itemid, ADMIN),
    );
    assert.equal(labels.join(' '), expected);
  });

  test(`FetchXML paging continues after a deleted row with an empty text (${direction})`, async () => {
    const store = storeOf({ mappings: lookupMappings, tables: lookupTables() });
    const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
    const labels = await labelsAfterDeletion(
      (page, next) => {
        const result = store.fetchXml(
          `<fetch count="2" page="${page}"${next ? ` paging-cookie="${escape(next)}"` : ''}><entity name="item"><attribute name="label"/><attribute name="itemid"/><order attribute="note" descending="${direction === 'desc'}"/></entity></fetch>`,
          ADMIN,
        );
        return {
          rows: result.value ?? result.entities,
          continuation: result.more_records ? result.paging_cookie : null,
        };
      },
      (itemid) => store.remove('item', itemid, ADMIN),
    );
    assert.equal(labels.join(' '), expected);
  });
}

test('FetchXML orders by the current name of a renamed lookup target', () => {
  const store = storeOf({
    mappings: lookupMappings,
    tables: {
      team: [
        { teamid: id(1), label: 'Zulu' },
        { teamid: id(2), label: 'Bravo' },
      ],
      // The first reference was stored while its target was still called Alpha.
      item: [
        { itemid: id(50), label: 'renamed', crew: reference('team', 1, 'Alpha') },
        { itemid: id(51), label: 'kept', crew: reference('team', 2, 'Bravo') },
      ],
    },
  });
  const result = store.fetchXml(
    '<fetch><entity name="item"><attribute name="label"/><order attribute="crew"/></entity></fetch>',
    ADMIN,
  );
  assert.deepEqual(
    (result.value ?? result.entities).map((row) => row.label),
    ['kept', 'renamed'],
  );
});

test('a collection navigation is neither stored as a column nor filled with rows from scalars', async () => {
  const open = () =>
    storeOf({
      mappings: {
        parent: {
          entitySet: 'parents',
          idColumn: 'parentid',
          relationships: { kids: { entity: 'child', from: 'parentid', to: 'parent', many: true } },
        },
        child: { entitySet: 'children', idColumn: 'childid' },
      },
      tables: { parent: [{ parentid: id(1) }], child: [] },
    });
  for (const kids of [[{ label: 'k' }], 'x']) {
    const store = open();
    await assert.rejects(store.update('parent', id(1), { kids }, ADMIN), { status: 400 });
    assert.equal('kids' in store.state.tables.parent[0], false);
  }
  for (const kids of ['x', 5, {}, { label: 'k' }, [5], ['x'], [null], [[1]]]) {
    const store = open();
    await assert.rejects(store.create('parent', { kids }, ADMIN), { status: 400 }, JSON.stringify(kids));
    assert.equal(store.state.tables.parent.length, 1, JSON.stringify(kids));
    assert.equal(store.state.tables.child.length, 0, JSON.stringify(kids));
  }
  const store = open();
  await store.create('parent', { kids: [{ label: 'k' }] }, ADMIN);
  assert.equal(store.state.tables.child.length, 1);
});

test('the portal Web API policy refuses a deep-inserted item that is not a record', () => {
  const store = storeOf({
    mappings: {
      parent: {
        entitySet: 'parents',
        idColumn: 'parentid',
        relationships: { kids: { entity: 'child', from: 'parentid', to: 'parent', many: true } },
      },
      child: { entitySet: 'children', idColumn: 'childid', fields: { label: text } },
    },
    tables: { parent: [], child: [] },
  });
  const settings = {
    'Webapi/parent/enabled': 'true',
    'Webapi/parent/fields': 'kids',
    'Webapi/child/enabled': 'true',
    'Webapi/child/fields': 'label',
  };
  const policy = webApiPolicy({ settings, webApiIdentity: {} }, store, 'parent');
  for (const item of [5, 'x', null, [1]])
    assert.throws(() => policy.prepareWrite({ kids: [item] }, 'create'), { status: 400 }, JSON.stringify(item));
  assert.deepEqual(policy.prepareWrite({ kids: [{ label: 'k' }] }, 'create'), { kids: [{ label: 'k' }] });
});

test('expanding and filtering through a Parent-scope lookup indexes the parent table once per query', () => {
  const readsOf = (n, params) => {
    const numbers = Array.from({ length: n }, (_, i) => i + 1);
    const lookup = (entity) => ({ [entity]: { entity, from: entity, to: `${entity}id`, many: false } });
    const store = storeOf({
      mappings: {
        region: { entitySet: 'regions', idColumn: 'regionid' },
        parent: { entitySet: 'parents', idColumn: 'parentid', relationships: lookup('region') },
        child: { entitySet: 'children', idColumn: 'childid', relationships: lookup('parent') },
      },
      tables: {
        region: numbers.map((i) => ({ regionid: id(i) })),
        parent: numbers.map((i) => ({ parentid: id(i), region: reference('region', i), label: 'p' })),
        child: numbers.map((i) => ({ childid: id(i), parent: reference('parent', i) })),
      },
      permissions: [
        { id: 'r', entity: 'region', scope: 'global', operations: ['read'], roles: ['R'] },
        { id: 'c', entity: 'child', scope: 'global', operations: ['read'], roles: ['R'] },
        {
          id: 'p',
          entity: 'parent',
          scope: 'parent',
          parentPermissionId: 'r',
          operations: ['read'],
          roles: ['R'],
          relationship: { entity: 'region', from: 'region', to: 'regionid' },
        },
      ],
    });
    let reads = 0;
    const portalReadRows = store.portalReadRows;
    store.portalReadRows = function (logical) {
      if (logical === 'region') reads++;
      return portalReadRows.call(this, logical);
    };
    const result = store.query(
      'child',
      { $select: 'childid', ...params },
      { id: id(7), contactId: id(7), roles: ['R'] },
    );
    assert.equal(result.value.length, n);
    return reads;
  };
  for (const params of [{ $expand: 'parent($select=label)' }, { $filter: "parent/label eq 'p'" }])
    assert.equal(readsOf(40, params), readsOf(10, params), JSON.stringify(params));
});

test('creating elastic rows in one transaction does not scan the table for every row', async () => {
  const visitedOf = async (creates) => {
    const store = storeOf({
      mappings: { event: { entitySet: 'events', idColumn: 'eventid', tableType: 'Elastic' } },
      tables: { event: Array.from({ length: 200 }, (_, i) => ({ eventid: id(i + 1) })) },
    });
    let visited = 0;
    const { some } = Array.prototype;
    const rows = store.state.tables.event;
    Object.defineProperty(rows, 'some', {
      configurable: true,
      value(...args) {
        visited += this.length;
        return some.apply(this, args);
      },
    });
    const before = store.work.rowsVisited;
    await store.transact(
      async () => {
        for (let n = 0; n < creates; n++) await store.createRecordAsync('event', { n }, ADMIN);
      },
      { incremental: true, cloneResult: false },
    );
    return visited + store.work.rowsVisited - before;
  };
  const [few, many] = [await visitedOf(5), await visitedOf(50)];
  assert.ok(many - few < 45 * 20, `5 creates visited ${few} rows, 50 creates ${many}`);
});

test('an elastic key stays unique within its partition', async () => {
  const store = storeOf({
    mappings: { event: { entitySet: 'events', idColumn: 'eventid', tableType: 'Elastic' } },
    tables: { event: [{ eventid: id(1), partitionid: 'A' }] },
  });
  await assert.rejects(store.create('event', { eventid: id(1), partitionid: 'A' }, ADMIN), { status: 412 });
  await store.create('event', { eventid: id(1), partitionid: 'B' }, ADMIN);
  // A row added outside the store's own writes is found too.
  store.state.tables.event.push({ eventid: id(2), partitionid: 'A' });
  await assert.rejects(store.create('event', { eventid: id(2), partitionid: 'A' }, ADMIN), { status: 412 });
  assert.equal(store.state.tables.event.length, 3);
});

test('a two-level cascade visits its rows in proportion to their number', async () => {
  const visitedOf = async (n) => {
    const numbers = Array.from({ length: n }, (_, i) => i + 1);
    const cascade = (entity) => ({
      [entity]: { entity, from: entity, to: `${entity}id`, many: false, cascade: { delete: 'Cascade' } },
    });
    const store = storeOf({
      mappings: {
        root: { entitySet: 'roots', idColumn: 'rootid' },
        branch: {
          entitySet: 'branches',
          idColumn: 'branchid',
          relationships: {
            ...cascade('root'),
            tags: {
              entity: 'tag',
              from: 'branchid',
              to: 'tagid',
              many: true,
              intersect: { entity: 'branchtag', from: 'branchid', to: 'tagid' },
            },
          },
        },
        leaf: { entitySet: 'leaves', idColumn: 'leafid', relationships: cascade('branch') },
        tag: { entitySet: 'tags', idColumn: 'tagid' },
        branchtag: { entitySet: 'branchtags', idColumn: 'branchtagid' },
      },
      tables: {
        root: [{ rootid: id(1) }],
        branch: numbers.map((i) => ({ branchid: id(i), root: reference('root', 1) })),
        leaf: numbers.map((i) => ({ leafid: id(i), branch: reference('branch', i) })),
        tag: [{ tagid: id(1) }],
        branchtag: numbers.map((i) => ({ branchtagid: id(i), branchid: id(i), tagid: id(1) })),
      },
    });
    const before = store.work.rowsVisited;
    await store.remove('root', id(1), ADMIN);
    for (const table of ['branch', 'leaf', 'branchtag']) assert.equal(store.state.tables[table].length, 0, table);
    return store.work.rowsVisited - before;
  };
  const [small, large] = [await visitedOf(100), await visitedOf(200)];
  assert.ok(large <= small * 2.1, `100 rows visited ${small}, 200 rows visited ${large}`);
});
