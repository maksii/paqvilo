// @test-kind contract: how Mirage evaluates the joins of table permissions is its own; it may change neither the query it shows nor the rows
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';
import { compilePermissionFetchXml } from '../lib/permission-query.mjs';

function fixture() {
  const identity = { contactId: 'person', roles: ['A', 'B', 'C', 'D'] };
  const principals = Array.from({ length: 1000 }, (_, index) => ({
    principalid: `principal-${index}`,
    ...Object.fromEntries(
      identity.roles.map((role, selected) => [role.toLowerCase() + 'contact', index === selected ? 'person' : 'other']),
    ),
  }));
  const rules = identity.roles.flatMap((role) => [
    {
      id: `principal-${role}`,
      entity: 'principal',
      scope: 'contact',
      field: role.toLowerCase() + 'contact',
      roles: [role],
      operations: ['read'],
    },
    {
      id: `folder-${role}`,
      entity: 'folder',
      scope: 'parent',
      parentPermissionId: `principal-${role}`,
      roles: [role],
      operations: ['read'],
      relationship: {
        entity: 'principal',
        from: 'folderid',
        to: 'principalid',
        intersect: { entity: 'folder_principal', from: 'folderid', to: 'principalid' },
      },
    },
    {
      id: `item-${role}`,
      entity: 'item',
      scope: 'parent',
      parentPermissionId: `folder-${role}`,
      roles: [role],
      operations: ['read'],
      relationship: { entity: 'folder', from: 'folderid', to: 'folderid' },
    },
  ]);
  const store = new DataStore({
    state: {
      mappings: Object.fromEntries(
        ['contact', 'principal', 'folder', 'folder_principal', 'item'].map((entity) => [
          entity,
          { idColumn: entity + 'id', entitySet: entity + 's' },
        ]),
      ),
      tables: {
        contact: [{ contactid: 'person' }, { contactid: 'other' }],
        principal: principals,
        folder: [{ folderid: 'folder' }],
        item: [{ itemid: 'item', folderid: 'folder' }],
        folder_principal: principals.map((row) => ({
          folder_principalid: 'edge-' + row.principalid,
          folderid: 'folder',
          principalid: row.principalid,
        })),
      },
      permissions: rules,
      settings: { permissionMode: 'enforce', fetchJoinRowLimit: 50 },
    },
  });
  return { store, identity };
}

test('direct contact grants on the root and linked table do not index unrelated parent permissions', () => {
  let unrelated = 0;
  const permissions = Array.from({ length: 100 }, (_, i) => ({
    get id() {
      unrelated++;
      return 'other-' + i;
    },
    entity: 'other',
    scope: 'global',
  }));
  permissions.push({ id: 'own', entity: 'item', scope: 'contact', field: 'owner' });
  for (const field of ['first', 'second', 'third'])
    permissions.push({ id: field, entity: 'detail', scope: 'contact', field });
  const query = compilePermissionFetchXml(
    '<fetch><entity name="item"><link-entity name="detail" from="itemid" to="itemid"/></entity></fetch>',
    { permissions, identity: { contactId: 'person' }, linkedPermissionOrdinals: [0] },
  );
  assert.equal(query.permissionGranted, true);
  assert.equal(query.authoredLinkCount, 1);
  assert.equal(query.permissionLinkCount, 3);
  assert.deepEqual(query.grantIds, ['own']);
  assert.equal(unrelated, 0);
});

test('distinct permission unions prune private principal paths without changing observable XML or local safety bounds', () => {
  const { store, identity } = fixture();
  const result = store.fetchXml('<fetch><entity name="item"><attribute name="itemid"/></entity></fetch>', identity);
  assert.deepEqual(result.entities, [{ itemid: 'item' }]);
  assert.equal(result.permissionQuery.permissionLinkCount, 12);
  assert.ok(result.stats.joinedRows <= 50);
  const tree = parseXmlDocument(result.xml, { root: 'fetch' });
  const links = [];
  const collect = (node) => {
    if (node.name === 'link-entity') links.push(node);
    for (const child of node.children) collect(child);
  };
  collect(tree);
  assert.equal(links.length, 12);
  assert.ok(
    links.every((link) => link.children.every((child) => child.name !== 'filter')),
    'Optimization stays outside recorded query XML',
  );
  assert.throws(
    () =>
      store.fetchXml(
        '<fetch distinct="false"><entity name="item"><attribute name="itemid"/></entity></fetch>',
        identity,
      ),
    (error) => error.code === 'UnsupportedQuery' && error.details.limit === 50,
    'Non-distinct authoring retains its multiplicity and intermediate row bound',
  );
});

test('changed observer principal predicates cannot reuse stale candidate restrictions', () => {
  const { store, identity } = fixture();
  store.setPluginPipeline(
    (context) => {
      if (context.stage === 20) context.query.query = context.query.query.replaceAll('value="person"', 'value="other"');
    },
    ({ operation }) => operation === 'retrievemultiple',
  );
  assert.throws(
    () => store.fetchXml('<fetch><entity name="item"><attribute name="itemid"/></entity></fetch>', identity),
    (error) => error.code === 'UnsupportedQuery' && error.details.limit === 50,
  );
});

test('observer conditions on generated ancestors retain the full join evaluation', () => {
  const { store, identity } = fixture();
  store.setPluginPipeline(
    (context) => {
      if (context.stage === 20)
        context.query.query = context.query.query.replace(
          '</entity>',
          '<filter><condition entityname="generated_alias_folder_0" attribute="folderid" operator="not-null"/></filter></entity>',
        );
    },
    ({ operation }) => operation === 'retrievemultiple',
  );
  assert.throws(
    () => store.fetchXml('<fetch><entity name="item"><attribute name="itemid"/></entity></fetch>', identity),
    (error) => error.code === 'UnsupportedQuery' && error.details.limit === 50,
  );
});

test('private path pruning preserves distinct results for every overlapping role subset', () => {
  const { store, identity } = fixture();
  // Keep the independent full join evaluation bounded while including matches,
  // unrelated principals, disjoint folders and overlapping projection edges.
  store.state.tables.principal = store.state.tables.principal.slice(0, 7);
  store.state.tables.folder = [{ folderid: 'one' }, { folderid: 'two' }, { folderid: 'three' }];
  store.state.tables.item = store.state.tables.folder.flatMap((folder) =>
    [0, 1].map((index) => ({ itemid: folder.folderid + index, folderid: folder.folderid })),
  );
  store.state.tables.folder_principal = store.state.tables.folder.flatMap((folder, index) =>
    store.state.tables.principal
      .filter((_, position) => position >= index)
      .map((row) => ({
        folder_principalid: folder.folderid + row.principalid,
        folderid: folder.folderid,
        principalid: row.principalid,
      })),
  );
  store.state.settings.fetchJoinRowLimit = 100000;
  const source = '<fetch><entity name="item"><attribute name="itemid"/><order attribute="itemid"/></entity></fetch>';
  for (let mask = 1; mask < 16; mask++) {
    const visitor = { ...identity, roles: identity.roles.filter((_, index) => mask & (1 << index)) };
    const compiled = compilePermissionFetchXml(source, {
      permissions: store.state.permissions,
      mappings: store.state.mappings,
      identity: visitor,
      rules: store.rules.bind(store),
    });
    const optimized = store.fetchXml(source, visitor);
    const full = store.fetchXmlCore(compiled.xml, visitor, {
      permissionQuery: { ...compiled, generatedTerminalConditions: [] },
    });
    assert.deepEqual(optimized.entities, full.entities, `Role subset ${mask}`);
    assert.equal(optimized.xml, compiled.xml);
    assert.ok(optimized.stats.joinedRows <= full.stats.joinedRows);
  }
});

test('distinct queries retain an explicitly ordered primary key in the SDK paging cookie', () => {
  const first = '10000000-0000-0000-0000-000000000001';
  const second = '10000000-0000-0000-0000-000000000002';
  const store = new DataStore({
    state: {
      mappings: { widget: { idColumn: 'widgetid', entitySet: 'widgets' } },
      tables: {
        widget: [
          { widgetid: first, owner: 'person' },
          { widgetid: second, owner: 'person' },
        ],
      },
      permissions: [
        { id: 'own', entity: 'widget', scope: 'contact', field: 'owner', roles: ['Reader'], operations: ['read'] },
      ],
      settings: { permissionMode: 'enforce' },
    },
  });
  const result = store.fetchXml(
    '<fetch count="1" distinct="true"><entity name="widget"><attribute name="widgetid"/><order attribute="widgetid"/></entity></fetch>',
    { contactId: 'person', roles: ['Reader'] },
  );
  assert.equal(result.paging_cookie, `<cookie page="1"><widgetid last="{${first}}" first="{${first}}" /></cookie>`);
  assert.equal(result.more_records, true);
});

test('observer references to unaliased permission intersections keep full path semantics', () => {
  const { store, identity } = fixture();
  store.state.tables.principal = store.state.tables.principal.slice(0, 3);
  store.state.tables.folder_principal = store.state.tables.folder_principal.slice(0, 3);
  store.state.settings.fetchJoinRowLimit = 10000;
  const visitor = { ...identity, roles: ['A', 'B'] };
  const source = '<fetch><entity name="item"><attribute name="itemid"/></entity></fetch>';
  const extra =
    '<filter><condition entityname="folder_principal" attribute="principalid" operator="eq" value="principal-2"/></filter>';
  const compiled = compilePermissionFetchXml(source, {
    permissions: store.state.permissions,
    mappings: store.state.mappings,
    identity: visitor,
    rules: store.rules.bind(store),
  });
  const changed = compiled.xml.replace('</entity>', extra + '</entity>');
  const full = store.fetchXmlCore(changed, visitor, {
    permissionQuery: { ...compiled, generatedTerminalConditions: [] },
  });
  assert.deepEqual(
    full.entities,
    [{ itemid: 'item' }],
    'A different role path grants the root while the first intersection condition matches',
  );
  store.setPluginPipeline(
    (event) => {
      if (event.stage === 20) event.query.query = event.query.query.replace('</entity>', extra + '</entity>');
    },
    ({ operation }) => operation === 'retrievemultiple',
  );
  assert.deepEqual(store.fetchXml(source, visitor).entities, full.entities);
});

const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const visitor = { contactId: guid(1), id: guid(1), roles: ['Member'] };
const manyToMany = (pair) => ({
  entity: 'x_parent',
  from: 'x_childid',
  to: 'x_parentid',
  many: true,
  intersect: { entity: pair, from: 'x_childid', to: 'x_parentid' },
});
const children = { entity: 'x_parent', from: 'x_childid', to: 'x_child', many: true };

/** Children that each have `links` parents of the visitor by every relationship, and a last one with parents of nobody. */
function linkedStore(t, { rows, links, relationships, settings = {} }) {
  const table = (entity) => ({ entitySet: `${entity}s`, idColumn: `${entity}id`, nameColumn: 'x_name' });
  const parents = [];
  const pairs = { x_pair: [], x_pair2: [] };
  for (let row = 0; row <= rows; row++)
    for (let link = 0; link < links; link++) {
      const key = row * links + link;
      parents.push({
        x_parentid: guid(1000000 + key),
        x_child: { id: guid(5000 + row), logical_name: 'x_child' },
        x_owner: row < rows ? { id: guid(1), logical_name: 'contact' } : null,
      });
      for (const [pair, stored] of Object.entries(pairs))
        stored.push({
          [`${pair}id`]: guid(2000000 + key),
          x_childid: guid(5000 + row),
          x_parentid: guid(1000000 + key),
        });
    }
  const grant = { roles: ['Member'], operations: ['read'] };
  const store = new DataStore({
    state: {
      mappings: {
        ...Object.fromEntries(['contact', 'x_child', 'x_parent'].map((entity) => [entity, table(entity)])),
        ...Object.fromEntries(
          Object.keys(pairs).map((pair) => [pair, { entitySet: `${pair}s`, idColumn: `${pair}id`, isIntersect: true }]),
        ),
      },
      tables: {
        contact: [{ contactid: guid(1) }],
        x_child: Array.from({ length: rows + 1 }, (_, row) => ({ x_childid: guid(5000 + row), x_name: `C${row}` })),
        x_parent: parents,
        ...pairs,
      },
      permissions: [
        { ...grant, id: 'top', entity: 'x_parent', scope: 'contact', field: 'x_owner' },
        ...relationships.map((relationship, index) => ({
          ...grant,
          id: `child-${index}`,
          entity: 'x_child',
          scope: 'parent',
          parentPermissionId: 'top',
          relationship,
        })),
      ],
      settings: { permissionMode: 'enforce', ...settings },
    },
  });
  t.after(() => store.close());
  return store;
}
const LANES = [
  { portalRequest: true, liquidTag: true, authoredPortalFetchXml: true },
  { portalRequest: true, profile: 'webapi', authoredPortalFetchXml: true },
];
const PATHS = {
  'the same many-to-many relationship': Array.from({ length: 7 }, () => manyToMany('x_pair')),
  'two many-to-many relationships': [manyToMany('x_pair'), manyToMany('x_pair2'), manyToMany('x_pair')],
  'one-to-many children': Array.from({ length: 4 }, () => children),
  'mixed relationships': [children, manyToMany('x_pair2'), children, manyToMany('x_pair')],
};

// @test-kind contract: the bound on joined rows is Mirage's own, so permissions that add no row to an answer cannot pass it
test('the paths of several permissions do not multiply the joined rows of a list', (t) => {
  const list =
    '<fetch returntotalrecordcount="true"><entity name="x_child"><attribute name="x_name"/><attribute name="x_childid"/><order attribute="x_childid"/></entity></fetch>';
  for (const [label, relationships] of Object.entries(PATHS)) {
    // The bound allows each of the 21 rows once.
    const store = linkedStore(t, { rows: 20, links: 20, relationships, settings: { fetchJoinRowLimit: 21 } });
    for (const lane of LANES) {
      const answer = store.fetchXml(list, visitor, lane);
      assert.deepEqual(
        answer.entities.map((row) => row.x_name),
        Array.from({ length: 20 }, (_, row) => `C${row}`),
        label,
      );
      assert.equal(answer.total_record_count, 20, label);
    }
  }
});

// @test-kind contract: an aggregate counts each combination of the joined rows (recorded 2026-12-23, two runs), and the local bound does not refuse one that the platform's own limit of 50,000 rows allows
test('an aggregate counts the combinations of the permission paths without joining them', (t) => {
  const count =
    '<fetch aggregate="true"><entity name="x_child"><attribute name="x_childid" alias="total" aggregate="count"/><attribute name="x_childid" alias="different" aggregate="countcolumn" distinct="true"/></entity></fetch>';
  const settings = { fetchJoinRowLimit: 1 };
  for (const [label, relationships] of Object.entries(PATHS)) {
    const store = linkedStore(t, { rows: 2, links: 3, relationships, settings });
    for (const lane of LANES)
      assert.deepEqual(
        store.fetchXml(count, visitor, lane).entities.map(({ total, different }) => [total, different]),
        [[2 * 3 ** relationships.length, 2]],
        label,
      );
  }
  const relationships = PATHS['two many-to-many relationships'];
  const store = linkedStore(t, { rows: 20, links: 20, relationships });
  for (const lane of LANES)
    assert.throws(() => store.fetchXml(count, visitor, lane), /AggregateQueryRecordLimit exceeded/);
});

// @test-kind contract: the bound on joined rows is Mirage's own and protects the memory of a read; whether a visitor may read a joined row is a yes or no that holds no rows
test('the permission path of a joined table counts no rows towards the join limit', (t) => {
  const FIRMS = 2,
    ROLES = 30,
    PRODUCTS = 20;
  const lookup = (logical_name, n) => ({ id: guid(n), logical_name });
  const many = (length, row) => Array.from({ length }, (_, n) => row(n));
  const grant = { roles: ['Member'], operations: ['read'] };
  const below = (id, parentPermissionId, relationship) => ({
    ...grant,
    id,
    entity: id,
    scope: 'parent',
    parentPermissionId,
    relationship,
  });
  const names = ['contact', 'x_firm', 'x_role', 'x_product', 'x_order'];
  // The visitor has the last role of firm 0 and none of firm 1; products and orders alternate between the firms.
  const store = new DataStore({
    state: {
      mappings: Object.fromEntries(
        names.map((name) => [name, { entitySet: `${name}s`, idColumn: `${name}id`, nameColumn: 'x_name' }]),
      ),
      tables: {
        contact: [{ contactid: guid(1) }],
        x_firm: many(FIRMS, (n) => ({ x_firmid: guid(100 + n) })),
        x_role: many(FIRMS * ROLES, (n) => ({
          x_roleid: guid(200 + n),
          x_firm: lookup('x_firm', 100 + Math.floor(n / ROLES)),
          x_person: lookup('contact', n === ROLES - 1 ? 1 : 2),
        })),
        x_product: many(PRODUCTS, (n) => ({
          x_productid: guid(1000 + n),
          x_name: `P${n}`,
          x_firm: lookup('x_firm', 100 + (n % FIRMS)),
        })),
        x_order: many(4, (n) => ({
          x_orderid: guid(2000 + n),
          x_name: `O${n}`,
          x_product: lookup('x_product', 1000 + n),
        })),
      },
      permissions: [
        { ...grant, id: 'x_role', entity: 'x_role', scope: 'contact', field: 'x_person' },
        below('x_firm', 'x_role', { entity: 'x_role', from: 'x_firmid', to: 'x_firm', many: true }),
        below('x_product', 'x_firm', { entity: 'x_firm', from: 'x_firm', to: 'x_firmid', many: false }),
        { ...grant, id: 'x_order', entity: 'x_order', scope: 'global' },
      ],
      // Each of the four orders joins one product.
      settings: { permissionMode: 'enforce', fetchJoinRowLimit: 4 },
    },
  });
  t.after(() => store.close());
  const query =
    '<fetch><entity name="x_order"><attribute name="x_name"/><order attribute="x_name"/>' +
    '<link-entity name="x_product" from="x_productid" to="x_product" link-type="outer" alias="p"><attribute name="x_name"/></link-entity></entity></fetch>';
  assert.deepEqual(
    store.fetchXml(query, visitor, LANES[0]).entities.map((row) => [row.x_name, row['p.x_name'] ?? null]),
    [
      ['O0', 'P0'],
      ['O1', null],
      ['O2', 'P2'],
      ['O3', null],
    ],
  );
});
