// @test-kind contract: the findings that tell a developer what the right of a fetchxml tag does, and where nothing is recorded
// The right of a fetchxml tag on a site without `observed` settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { contactGrant, joinedViewSite } from './support/joined-view-site.mjs';

const OPENS = 'LIQUID_FETCH_CREATE_OPENS_TABLE';
const UNRECORDED = 'LIQUID_FETCH_RIGHT_UNRECORDED';
const visitor = { contactId: 'visitor', roles: ['Member'] };
const query = (inner = '') => `<fetch><entity name="x_team"><attribute name="x_teamid"/>${inner}</entity></fetch>`;
const COUNT =
  '<fetch aggregate="true"><entity name="x_team"><attribute name="x_teamid" alias="x_teamid" aggregate="count"/></entity></fetch>';
const permission = (id, field, operations, scope = 'contact') => ({
  id,
  entity: 'x_team',
  scope,
  ...(scope === 'contact' ? { field } : {}),
  roles: ['Member'],
  operations,
});
const READ = permission('read', 'x_lead1', ['read']);
const WRITE = permission('write', 'x_lead2', ['read', 'update']);
const CREATE = permission('create', 'x_lead3', ['create']);

/** Three teams of the visitor, one for each lead column, and team 4 of nobody. */
function teams(permissions, observed) {
  const lead = (n) => (n < 4 ? { [`x_lead${n}`]: 'visitor' } : {});
  const store = new DataStore({
    state: {
      mappings: { x_team: { idColumn: 'x_teamid', entitySet: 'x_teams' } },
      tables: { x_team: [1, 2, 3, 4].map((n) => ({ x_teamid: String(n), ...lead(n) })) },
      permissions,
      settings: { permissionMode: 'enforce' },
    },
  });
  if (observed) store.setObserved(observed);
  return (right, { identity = visitor, xml = query() } = {}) => {
    const options = { portalRequest: true, liquidTag: true, right };
    const result = store.fetchXml(xml, identity, options);
    const preview = store.previewPermissionFetchXml(xml, identity, options);
    assert.equal(preview.permissionGranted, result.permission_granted, 'the tag and its results agree');
    return {
      rows: result.entities.map((row) => row.x_teamid).join(' '),
      granted: result.permission_granted,
      global: result.global_permission_granted,
      findings: result.permissionQuery.diagnostics.map(({ code }) => code),
      xml: preview.xml,
    };
  };
}

// @test-kind observation: recorded 2026-12-24 on two sites, two runs each, with and without the permission for Create: a signed-in contact, one table, permissions with Contact scope for Read, for Read and Write and for Create
test('the right of a query selects the permissions that give it, and Create applies none', () => {
  for (const [permissions, create] of [
    [[READ, WRITE], { rows: '', granted: false }],
    [[READ, WRITE, CREATE], { rows: '1 2 3 4', granted: true }],
  ]) {
    const read = teams(permissions);
    for (const [right, expected] of [
      [undefined, { rows: '1 2', granted: true }],
      ['read', { rows: '1 2', granted: true }],
      ['bogus', { rows: '1 2', granted: true }],
      ['write', { rows: '2', granted: true }],
      ['create', create],
      ['Create', create],
    ]) {
      const { rows, granted, global } = read(right);
      assert.deepEqual({ rows, granted, global }, { ...expected, global: false }, `${right}, ${permissions.length}`);
    }
  }
  const read = teams([READ, WRITE, CREATE]);
  const conditions = (xml) => [...xml.matchAll(/attribute="(x_lead\d)"/g)].map(([, name]) => name);
  assert.deepEqual(conditions(read('read').xml), ['x_lead1', 'x_lead2']);
  assert.deepEqual(conditions(read('write').xml), ['x_lead2']);
  assert.match(read('write').xml, /distinct="true"/);
  const { xml } = read('create');
  assert.doesNotMatch(xml, /filter|distinct/);
  assert.match(xml, /^<fetch mapping="logical" count="5000" page="1">/);
});

// @test-kind security: a right opens the table only for the recorded visitor; every other one reads at most the rows of Read
test('Create opens a table only in the recorded case', () => {
  const both = permission('both', 'x_lead3', ['read', 'create']);
  const cases = [
    ['Read and Create in one permission', [READ, WRITE, both], {}, '1 2 3'],
    ['Create with another right', [READ, permission('more', 'x_lead3', ['create', 'append'])], {}, '1'],
    ['no permission for Read', [CREATE], {}, ''],
    ['an aggregate', [READ, WRITE, CREATE], { xml: COUNT }, '2'],
    ['another scope for Create', [READ, permission('all', null, ['create'], 'global')], {}, '1'],
    [
      'a joined table',
      [READ, WRITE, CREATE],
      { xml: query('<link-entity name="x_team" from="x_teamid" to="x_teamid"/>') },
      '1 2',
    ],
  ];
  for (const [name, permissions, options, rows] of cases) {
    const answer = teams(permissions)('create', options);
    assert.deepEqual([answer.rows, answer.findings.filter((code) => code !== UNRECORDED)], [rows, []], name);
    assert.ok(answer.findings.includes(UNRECORDED), name);
  }
  const everyone = [READ, WRITE, CREATE].map((entry) => ({ ...entry, roles: [] }));
  const anonymous = teams(everyone)('create', { identity: { roles: [] } });
  assert.equal(anonymous.rows, '');
  const native = { liquidFetchRights: 'native-classic', tablePermissionQueryPipeline: 'native-classic' };
  const open = [{ ...permission('all', null, ['create'], 'global'), roles: [] }];
  const closed = teams(open, native)('create', { identity: { roles: [] } });
  assert.deepEqual([closed.rows, closed.findings], ['', [UNRECORDED]], 'not signed in, with every right in use');
  // The visitor's permission for Write alone does not make a row readable.
  assert.equal(teams([READ, permission('only', 'x_lead3', ['update'])])('write').rows, '1');
});

test('a right without a recording reads as Read, and an unknown word is no finding', () => {
  const read = teams([READ, WRITE, CREATE]);
  for (const right of ['delete', 'append', 'AppendTo'])
    assert.deepEqual([read(right).rows, read(right).findings], ['1 2', [UNRECORDED]], right);
  for (const right of [undefined, 'read', 'bogus', 'write']) assert.deepEqual(read(right).findings, [], String(right));
});

test('a site that ignores the right keeps the setting read-only', () => {
  const read = teams([READ, WRITE, CREATE], { liquidFetchRights: 'read-only' });
  for (const right of ['read', 'write', 'create', 'delete'])
    assert.deepEqual([read(right).rows, read(right).findings], ['1 2', []], right);
});

test('a page that shows every row through right create is reported once, with its table', async (t) => {
  const tag = (table, right) =>
    `{% fetchxml q right:'${right}' %}<fetch><entity name="${table}"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>{% endfetchxml %}{{ q.permission_granted }}:{% for r in q.results.entities %}{{ r.x_name }};{% endfor %}`;
  const site = await joinedViewSite(t, {
    edit: ({ permissions }) => permissions.push({ ...contactGrant('case-create', 'x_case'), operations: ['create'] }),
    liquid: { open: tag('x_case', 'create'), account: tag('x_acct', 'create'), read: tag('x_case', 'read') },
  });
  assert.equal((await site.get('/read/')).body.trim(), 'true:X1;X2;');
  for (let n = 0; n < 2; n++) assert.equal((await site.get('/open/')).body.trim(), 'true:X1;X2;X3;');
  const reported = await site.findings(OPENS);
  assert.deepEqual(
    reported.map(({ table, severity, path, count }) => [table, severity, path, count]),
    [['x_case', 'warning', '/open/', 2]],
  );
  assert.match(reported[0].message, /every row of x_case, also those that the visitor may not read/);
  // Account scope is not recorded with a right: the readable rows stay.
  assert.equal((await site.get('/account/')).body.trim(), 'true:X1;X2;');
  assert.deepEqual(
    (await site.findings(UNRECORDED)).map(({ table }) => table),
    ['x_acct'],
  );
});
