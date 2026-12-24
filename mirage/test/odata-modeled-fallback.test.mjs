// @test-kind contract: a list that the native-classic OData pipeline has no recorded conversion for is answered by the modeled pipeline with a finding (mirage/docs/dataverse-parity.md#odata-permission-queries); a refusal of the hosted site stays
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { observedConfig } from '../lib/project-config.mjs';
import { compileODataPermissionQuery } from '../lib/odata-permission-query.mjs';
import { compilePermissionFetchXml } from '../lib/permission-query.mjs';

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ME = id(30);
const identity = { contactId: ME, roles: ['Member'] };
const TABLES = ['x_area', 'x_site', 'x_room', 'x_desk'];
const grant = (key, entity, scope, extra) => ({
  id: key,
  name: key,
  entity,
  scope,
  roles: ['Member'],
  operations: ['read'],
  ...extra,
});
const own = (entity, field = 'x_owner') => grant(`${entity}-${field}`, entity, 'contact', { field });
const all = (entity) => grant(`${entity}-all`, entity, 'global');
/** A permission below that of the table which the lookup of the same name points to. */
const below = (entity, parent, parentPermissionId, relationship = {}) =>
  grant(`${entity}-below`, entity, 'parent', {
    parentPermissionId,
    relationship: { entity: parent, from: parent === entity ? 'x_parent' : parent, to: `${parent}id`, ...relationship },
  });
const intersect = { entity: 'x_site_area', from: 'x_siteid', to: 'x_areaid' };

/** Each table has a row A1 of the visitor and a row B1 of another; every row points at the row of its name in each table. */
function storeOf(permissions, observed = {}) {
  const row = (table, name) => ({
    [`${table}id`]: name === 'A1' ? id(1) : id(2),
    x_name: name,
    x_owner: name === 'A1' ? ME : id(31),
    x_reviewer: name === 'A1' ? id(31) : null,
    x_parent: name === 'A1' ? id(1) : null,
    ...Object.fromEntries(TABLES.map((target) => [target, name === 'A1' ? id(1) : null])),
  });
  const store = new DataStore({
    state: {
      settings: { permissionMode: 'enforce' },
      mappings: {
        ...Object.fromEntries(
          TABLES.map((table) => [
            table,
            { entitySet: `${table}s`, idColumn: `${table}id`, fields: { x_name: { dataverseType: 'nvarchar' } } },
          ]),
        ),
        x_site_area: { entitySet: 'x_site_areas', idColumn: 'x_site_areaid' },
      },
      tables: {
        ...Object.fromEntries(TABLES.map((table) => [table, ['A1', 'B1'].map((name) => row(table, name))])),
        x_site_area: [{ x_site_areaid: id(9), x_siteid: id(1), x_areaid: id(1) }],
      },
      permissions,
    },
  });
  store.setObserved(
    observedConfig({ odataPermissionQueryPipeline: 'native-classic', evidence: 'Invented lists', ...observed }),
  );
  return store;
}
function list(store, table, params = {}, visitor = identity) {
  const findings = [];
  const answer = store.query(table, { $select: 'x_name', $orderby: 'x_name', ...params }, visitor, undefined, {
    portalRequest: true,
    reportUncheckedRead: (entry) => findings.push(entry),
  });
  return { names: answer.value.map((row) => row.x_name), count: answer['@odata.count'], findings };
}

const site = below('x_site', 'x_area', 'x_area-x_owner');
const MODELED = {
  'several permissions without an order': [
    'x_area',
    [own('x_area'), own('x_area', 'x_reviewer')],
    ['A1'],
    /several permissions without an odataPermissionGrantOrder/,
  ],
  'a path of one lookup that ends at a Global permission': [
    'x_site',
    [all('x_area'), below('x_site', 'x_area', 'x_area-all')],
    ['A1'],
    /an end other than a Contact, Account or Self permission/,
  ],
  'a path of two lookups that ends at a Global permission': [
    'x_room',
    [all('x_area'), below('x_site', 'x_area', 'x_area-all'), below('x_room', 'x_site', 'x_site-below')],
    ['A1'],
    /an end other than/,
  ],
  'a path of a lookup and a many-to-many relationship that ends at a Global permission': [
    'x_room',
    [
      all('x_area'),
      below('x_site', 'x_area', 'x_area-all', { from: 'x_siteid', many: true, intersect }),
      below('x_room', 'x_site', 'x_site-below'),
    ],
    ['A1'],
    /an end other than/,
  ],
  'a lookup both before and after a many-to-many relationship': [
    'x_room',
    [
      own('x_desk'),
      below('x_area', 'x_desk', 'x_desk-x_owner'),
      below('x_site', 'x_area', 'x_area-below', { from: 'x_siteid', many: true, intersect }),
      below('x_room', 'x_site', 'x_site-below'),
    ],
    ['A1'],
    /a lookup after a many-to-many relationship/,
  ],
  'a parent permission on the same table further up': [
    'x_site',
    [own('x_area'), below('x_area', 'x_area', 'x_area-x_owner'), below('x_site', 'x_area', 'x_area-below')],
    ['A1'],
    /a parent permission on the same table/,
  ],
  'a parent table further up that points at its children': [
    'x_site',
    [
      own('x_desk'),
      below('x_area', 'x_desk', 'x_desk-x_owner', { from: 'x_areaid', to: 'x_area', many: true }),
      below('x_site', 'x_area', 'x_area-below'),
    ],
    ['A1'],
    /a parent table that points at its children/,
  ],
  'a lookup after a many-to-many relationship': [
    'x_site',
    [
      own('x_desk'),
      below('x_area', 'x_desk', 'x_desk-x_owner'),
      below('x_site', 'x_area', 'x_area-below', { from: 'x_siteid', many: true, intersect }),
    ],
    ['A1'],
    /a lookup after a many-to-many relationship/,
  ],
};
// @test-kind observation: recorded live 2026-12-24, two runs that agree: a signed-in visitor lists a table below a Global permission over one many-to-many relationship; the query is converted. Without a sign-in no recording exists, so the modeled pipeline answers
test('a list below a Global permission over a many-to-many relationship is converted for a signed-in visitor', () => {
  const permissions = [
    all('x_area'),
    below('x_site', 'x_area', 'x_area-all', { from: 'x_siteid', many: true, intersect }),
  ];
  assert.deepEqual(list(storeOf(permissions), 'x_site'), { names: ['A1'], count: undefined, findings: [] });
  const anonymous = list(storeOf(permissions), 'x_site', {}, { roles: ['Member'] });
  assert.deepEqual(anonymous.names, ['A1']);
  assert.match(anonymous.findings[0].message, /an end other than/);
});
for (const [name, [table, permissions, rows, reason]] of Object.entries(MODELED))
  test(`the modeled pipeline answers a list under ${name}`, () => {
    const { names, findings } = list(storeOf(permissions), table);
    assert.deepEqual(names, rows);
    assert.equal(findings.length, 1);
    const [{ code, table: named, message }] = findings;
    assert.deepEqual([code, named], ['ODATA_PERMISSION_QUERY_MODELED', table]);
    assert.match(message, reason);
    assert.match(message, /observed\.odataPermissionQueryPipeline/);
  });

test('the modeled pipeline answers a $filter that the native-classic one does not convert, also under a Global permission', () => {
  for (const [permission, expected] of [
    [all('x_area'), ['B1']],
    [own('x_area'), []],
  ]) {
    const { names, findings } = list(storeOf([permission]), 'x_area', { $filter: "not (x_name eq 'A1')" });
    assert.deepEqual(names, expected);
    assert.match(findings[0].message, /a \$filter with more than comparisons/);
  }
  const query = "Microsoft.Dynamics.CRM.In(PropertyName='x_name',PropertyValues=['A1','B1'])";
  assert.deepEqual(list(storeOf([all('x_area')]), 'x_area', { $filter: query }).names, ['A1', 'B1']);
});

const byAccount = grant('x_area-account', 'x_area', 'account', { field: 'x_owner' });
const accountSite = below('x_site', 'x_area', 'x_area-account');
const accountRoom = below('x_room', 'x_site', 'x_site-below');
// @test-kind security+unproven: the hosted answer to a signed-in visitor without an account is not recorded, so the profile refuses the list; for one who is not signed in the hosted site sends the empty id and answers no rows
test('a list under an Account permission is refused for a visitor without an account', () => {
  const across = below('x_site', 'x_area', 'x_area-account', { from: 'x_siteid', many: true, intersect });
  for (const [table, permissions] of [
    ['x_area', [byAccount]],
    ['x_site', [byAccount, accountSite]],
    ['x_room', [byAccount, accountSite, accountRoom]],
    ['x_site', [byAccount, across]],
  ])
    for (const params of [{}, { $count: 'true' }])
      assert.throws(
        () => list(storeOf(permissions), table, params),
        (error) => error.status === 501 && error.code === 'ODataPermissionQueryUnsupported',
        table,
      );
  const member = { ...identity, accountId: ME };
  assert.deepEqual(list(storeOf([byAccount, accountSite]), 'x_site', {}, member).names, ['A1']);
});

test('a list with a recorded conversion gives no finding', () => {
  assert.deepEqual(list(storeOf([own('x_area'), site]), 'x_site'), { names: ['A1'], count: undefined, findings: [] });
});

// @test-kind security: the fallback keeps the rows of the table permissions and never answers a list that the hosted site refuses
test('the refusals of the hosted site stay, whatever the $filter and the other permissions are', () => {
  const chain = [
    own('x_area'),
    site,
    below('x_room', 'x_site', 'x_site-below'),
    below('x_desk', 'x_room', 'x_room-below'),
  ];
  const throughMany = [
    own('x_area'),
    below('x_site', 'x_area', 'x_area-x_owner', { from: 'x_siteid', many: true, intersect }),
    below('x_room', 'x_site', 'x_site-below'),
  ];
  for (const [table, permissions, status, innerCode] of [
    ['x_desk', chain, 501, '0x8006088a'],
    ['x_desk', [...chain, own('x_desk')], 501, '0x8006088a'],
    ['x_room', throughMany, 400, '0x80040216'],
  ])
    for (const params of [{}, { $filter: "not (x_name eq 'A1')" }])
      assert.throws(
        () => list(storeOf(permissions), table, params),
        (error) => error.status === status && error.details.innerCode === innerCode,
        `${table} ${params.$filter}`,
      );
});

// @test-kind security: a permission path that returns to one of its permissions is no path, through a many-to-many relationship too
test('a cycle in a path of a lookup and a many-to-many relationship stays refused', () => {
  const across = { from: 'x_siteid', many: true, intersect };
  const back = [
    below('x_site', 'x_area', 'x_area-below', across),
    below('x_area', 'x_room', 'x_room-below'),
    below('x_room', 'x_site', 'x_site-below'),
  ];
  const itself = [
    below('x_site', 'x_site', 'x_site-below', across),
    grant('x_room-below', 'x_room', 'parent', {
      parentPermissionId: 'x_site-below',
      relationship: { entity: 'x_site', from: 'x_site', to: 'x_siteid' },
    }),
  ];
  // The pipeline that meets the cycle names it: the native-classic one, or the modeled one that answers for the other.
  for (const permissions of [back, itself])
    assert.throws(() => list(storeOf(permissions), 'x_room'), /^DataError: Cyclic /);
});

test('a refusal of the pipeline itself names its setting', () => {
  const area = [own('x_area')];
  assert.throws(() => list(storeOf(area), 'x_area', { $filter: "x_unknown/x_name eq 'A1'" }), {
    code: 'ODataPermissionQueryUnsupported',
    message: /observed\.odataPermissionQueryPipeline is "native-classic"/,
  });
  const odataPermissionGrantOrder = { normalizedGraphHash: '0'.repeat(64), tables: { x_area: [[id(5)]] } };
  assert.throws(() => list(storeOf(area, { odataPermissionGrantOrder }), 'x_area'), {
    code: 'PermissionGrantOrderUnqualified',
    message: /observed\.odataPermissionGrantOrder/,
  });
});

const SELF = { contactId: id(1), roles: ['Member'] };
const selves = [grant('first', 'x_area', 'self'), grant('second', 'x_area', 'self')];
const sent = (compile, table, permissions) =>
  compile(`<fetch><entity name="${table}"><attribute name="x_name"/></entity></fetch>`, {
    permissions,
    identity: SELF,
    mappings: Object.fromEntries(TABLES.map((name) => [name, { idColumn: `${name}id` }])),
  }).xml.replaceAll(/>\s+</g, '><');

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: with two Self permissions on contact a list and a fetchXml query compare the key once for each permission and join nothing; below a Self permission a list compares the lookup, a fetchXml query joins the table of that permission
test('the queries of a signed-in visitor under Self permissions', () => {
  const list = (column) => `<condition attribute="${column}" operator="eq" value="{${id(1)}}" />`;
  const lists = sent(compileODataPermissionQuery, 'x_area', selves);
  assert.ok(lists.includes(`<filter type="or">${list('x_areaid').repeat(2)}</filter></entity>`), lists);
  const key = `<condition attribute="x_areaid" operator="eq" value="${id(1)}" />`;
  const query = sent(compilePermissionFetchXml, 'x_area', selves);
  assert.ok(query.includes(`<filter type="or" hint="union">${key.repeat(2)}</filter></filter></entity>`), query);

  const child = [selves[0], below('x_site', 'x_area', 'first')];
  const filled = '<condition attribute="x_area" operator="not-null" />';
  const children = sent(compileODataPermissionQuery, 'x_site', child);
  assert.ok(children.includes(`<filter type="and">${filled}${list('x_area')}</filter></filter></entity>`), children);
  const joined = sent(compilePermissionFetchXml, 'x_site', child);
  const alias = 'generated_alias_x_area_0';
  assert.ok(
    joined.endsWith(
      `<condition entityname="${alias}" ${key.slice('<condition '.length)}</filter></filter>` +
        `<link-entity name="x_area" from="x_areaid" to="x_area" alias="${alias}" link-type="outer" /></entity></fetch>`,
    ),
    joined,
  );
});

// @test-kind security+unproven: the query of several Self permissions shows the row of the visitor only, as the modeled pipeline does; beside another scope, and for a visitor who is not signed in, no query is recorded and the modeled pipeline still answers
test('a list under several Self permissions keeps its rows and its refusals', () => {
  const finding = ['ODATA_PERMISSION_QUERY_MODELED'];
  for (const [permissions, visitor, names, codes] of [
    [selves, SELF, ['A1'], []],
    [selves, { ...SELF, contactId: id(31) }, [], []],
    [selves, { roles: ['Member'] }, [], finding],
    [[selves[0], own('x_area')], { ...SELF, contactId: ME }, ['A1'], finding],
  ])
    for (const pipeline of ['native-classic', 'modeled']) {
      const store = storeOf(permissions, { odataPermissionQueryPipeline: pipeline });
      const answer = list(store, 'x_area', { $count: 'true' }, visitor);
      assert.deepEqual([answer.names, answer.count], [names, names.length], pipeline);
      assert.deepEqual(
        answer.findings.map(({ code }) => code),
        pipeline === 'native-classic' ? codes : [],
      );
    }
  assert.throws(() => list(storeOf(selves), 'x_area', {}, { ...SELF, roles: ['Other'] }), { code: 'PermissionDenied' });
});

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: a list under a Self permission shows the visitor's own row only, also when a Global and an Account permission stand beside the parent permission of the listed table, or an inactive Global and an inactive Contact one beside two Self permissions on it
test('a list under a Self permission is not widened by other permissions on the contact table', () => {
  const account = grant('account', 'x_area', 'account', { field: 'x_account' });
  const off = (permission) => ({ ...permission, enabled: false });
  for (const [table, permissions] of [
    ['x_site', [selves[0], all('x_area'), account, below('x_site', 'x_area', 'first')]],
    ['x_area', [...selves, off(all('x_area')), off(own('x_area'))]],
  ])
    for (const pipeline of ['native-classic', 'modeled']) {
      const answer = list(storeOf(permissions, { odataPermissionQueryPipeline: pipeline }), table, {}, SELF);
      assert.deepEqual([answer.names, answer.findings], [['A1'], []], `${table} ${pipeline}`);
    }
});
