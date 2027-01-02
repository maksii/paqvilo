// @test-kind observation: recorded 2026-12-25 on a Power Pages lab site, two clean runs agree, visitor not signed in: joins to tables without a permission of the visitor beside switched-off permissions and inside other joins, a permission of another web role below a switched-off Global one of that role, a lookup join inside child rows, a permission of their own inside such a join, and the portal Web API; cases 1a, 1b and 2a recorded 2026-12-24
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { importedPermissions } from '../lib/bootstrap.mjs';
import { importPortal } from '../lib/importer.mjs';
import { liquidJoinPermissions } from '../lib/permission-query.mjs';
import { buildPermissionModel } from '../lib/permissions.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (tail) => `20000000-0000-4000-8000-0000000000${tail}`;
// One ID for each row name.
const NAMES = [
  ...['row1', 'row2', 'row3', 'row4', 'k1', 'k2', 'c1', 'c2', 'c3'],
  ...['n1', 'n2', 'n3', 'p1', 'p2', 'p3', 'q1', 'g1', 'pair'],
];
const key = (name) => id(String(NAMES.indexOf(name) + 30));
const [ME, ANONYMOUS, EDITORS] = [id('0c'), id('12'), id('13')];
const PIPELINES = { default: {}, 'native-classic': { tablePermissionQueryPipeline: 'native-classic' } };

const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const up = (entity) => ({ [entity]: { entity, from: entity, to: `${entity}id`, many: false } });
const table = (name, ...targets) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  fields: { x_name: text, ...Object.fromEntries(targets.map((target) => [target, lookup(target)])) },
  relationships: Object.assign({}, ...targets.map(up)),
});
const person = { x_person: 'contact', x_account: 'account' };
const MAPPINGS = {
  contact: {
    logicalName: 'contact',
    entitySet: 'contacts',
    idColumn: 'contactid',
    nameColumn: 'fullname',
    fields: { fullname: text },
  },
  account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name', fields: { name: text } },
  x_root: table('x_root', 'x_case'),
  x_type: table('x_type'),
  x_case: table('x_case', 'x_type'),
  x_task: table('x_task', 'x_case', 'x_type'),
  x_step: table('x_step', 'x_task'),
  x_note: table('x_note', 'x_step'),
};
// A many-to-many relationship of the cases; the pair table has lookups, as metadata can give it.
MAPPINGS.x_tag = table('x_tag');
MAPPINGS.x_case_tag = {
  ...table('x_case_tag'),
  isIntersect: true,
  relationships: Object.fromEntries(
    ['x_case', 'x_tag'].map((name) => [`${name}id`, { entity: name, from: `${name}id`, to: `${name}id`, many: false }]),
  ),
};
MAPPINGS.x_case.relationships.x_tags = {
  entity: 'x_tag',
  from: 'x_caseid',
  to: 'x_tagid',
  many: true,
  intersect: { entity: 'x_case_tag', from: 'x_caseid', to: 'x_tagid' },
};
// The tasks also name the person whom a Contact or an Account permission of theirs asks for.
for (const [column, target] of Object.entries(person)) {
  MAPPINGS.x_task.fields[column] = lookup(target);
  MAPPINGS.x_task.relationships[column] = { entity: target, from: column, to: `${target}id`, many: false };
}
/** The rows of a table from `[name, the name its lookup names]`. */
const rows = (name, target, pairs, more = {}) =>
  pairs.map(([own, other]) => ({
    [`${name}id`]: key(own),
    x_name: own,
    ...(other && { [target]: { id: key(other), logical_name: target } }),
    ...more,
  }));
const TABLES = {
  contact: [{ contactid: ME, fullname: 'Ada', statecode: 0 }],
  account: [{ accountid: id('0a'), name: 'Contoso' }],
  // The fourth row names no case, the second case no type, the third case has no task, the third task no step, and only
  // the first task names a type.
  x_root: rows('x_root', 'x_case', [['row1', 'c1'], ['row2', 'c2'], ['row3', 'c3'], ['row4']]),
  x_type: rows('x_type', null, [['k1'], ['k2']]),
  x_case: rows('x_case', 'x_type', [['c1', 'k1'], ['c2'], ['c3', 'k2']]),
  x_task: rows(
    'x_task',
    'x_case',
    [
      ['n1', 'c1'],
      ['n2', 'c1'],
      ['n3', 'c2'],
    ],
    {
      x_person: { id: ME, logical_name: 'contact' },
      x_account: { id: id('0a'), logical_name: 'account' },
    },
  ).map((row, index) => (index ? row : { ...row, x_type: { id: key('k1'), logical_name: 'x_type' } })),
  x_step: rows('x_step', 'x_task', [
    ['p1', 'n1'],
    ['p2', 'n1'],
    ['p3', 'n2'],
  ]),
  x_note: rows('x_note', 'x_step', [['q1', 'p1']]),
  x_tag: rows('x_tag', null, [['g1']]),
  x_case_tag: [
    {
      x_case_tagid: key('pair'),
      x_caseid: key('c1'),
      x_tagid: key('g1'),
    },
  ],
};

const join = (name, from, to, alias, type, inner = '') =>
  `<link-entity name="${name}" from="${from}" to="${to}" link-type="${type}" alias="${alias}"><attribute name="x_name"/>${inner}</link-entity>`;
const cases = (type, inner) => join('x_case', 'x_caseid', 'x_case', 'a', type, inner);
const kinds = (type) => join('x_type', 'x_typeid', 'x_type', 'b', type);
const tasks = (type, inner) => join('x_task', 'x_case', 'x_caseid', 'b', type, inner);
const steps = (type, inner) => join('x_step', 'x_task', 'x_taskid', 'c', type, inner);
const notes = (type) => join('x_note', 'x_step', 'x_stepid', 'd', type);
/** The type that a child row names, a lookup inside child rows. */
const taskKinds = (type) => join('x_type', 'x_typeid', 'x_type', 'c', type);
const query = (joins) => `<fetch><entity name="x_root"><attribute name="x_name"/>${joins}</entity></fetch>`;
const ALL_JOINS = cases('inner', tasks('inner', steps('inner', notes('inner'))));

const grant = (entity, extra = {}) => ({
  id: `${entity}-editors`,
  entity,
  roles: ['Editors'],
  operations: ['read'],
  scope: 'global',
  ...extra,
});
const off = { enabled: false };
const roleless = { ...off, roles: [] };
/** A Parent permission on x_case below one on x_type; without `roles` it takes the role of that one. */
const childOf = (roles = []) => ({
  id: 'child',
  entity: 'x_case',
  roles,
  operations: ['read'],
  scope: 'parent',
  parentPermissionId: 'x_type-editors',
  relationship: { entity: 'x_type', from: 'x_type', to: 'x_typeid', many: false },
});
const own = { roles: ['Anonymous Users'] };
const ofPerson = (scope) => ({ ...own, scope, field: `x_${scope === 'contact' ? 'person' : 'account'}` });

const CONTROL = ['row1 c1', 'row2 c2', 'row3 c3', 'row4 -'];
const TYPES = ['row1 c1 k1', 'row2 c2 -', 'row3 c3 k2'];
const TASKS = ['row1 c1 n1', 'row1 c1 n2', 'row2 c2 n3'];
const STEPS = ['row1 c1 n1 p1', 'row1 c1 n1 p2', 'row1 c1 n2 p3'];
/** A Parent permission of Editors below a switched-off Global one of Editors. */
const OF_EDITORS = [grant('x_type', off), childOf(['Editors'])];
/** The recorded joins, as `[label, joins, permissions, rows]`. */
const OPEN = [
  ['control: a Global permission of the visitor', cases('outer'), [grant('x_case', own)], CONTROL],
  ['1a a permission of another role', cases('outer'), [grant('x_case')], CONTROL],
  ['1b the same, switched off', cases('outer'), [grant('x_case', off)], CONTROL],
  ['1c switched off, without a web role', cases('outer'), [grant('x_case', roleless)], CONTROL],
  ['1d a child without a role below a switched-off parent', cases('outer'), [grant('x_type', off), childOf()], CONTROL],
  ['1e a child of another role below a switched-off parent, outer', cases('outer'), OF_EDITORS, CONTROL],
  ['1e the same, inner', cases('inner'), OF_EDITORS, CONTROL.slice(0, 3)],
  ['2a an outer lookup in an outer lookup', cases('outer', kinds('outer')), [], [...TYPES, 'row4 - -']],
  ['2b an outer lookup in an inner lookup', cases('inner', kinds('outer')), [], TYPES],
  ['2c child rows, outer in inner', cases('inner', tasks('outer')), [], [...TASKS, 'row3 c3 -']],
  ['2d child rows, inner in inner', cases('inner', tasks('inner')), [], TASKS],
  ['2e rows of child rows', cases('inner', tasks('inner', steps('inner'))), [], STEPS],
  ['2f child rows, outer in outer', cases('outer', tasks('outer')), [], [...TASKS, 'row3 c3 -', 'row4 - -']],
  ['2f child rows, inner in outer', cases('outer', tasks('inner')), [], TASKS],
  ['2g one level deeper, all inner', ALL_JOINS, [], ['row1 c1 n1 p1 q1']],
  [
    '2h an outer lookup in inner child rows',
    cases('inner', tasks('inner', taskKinds('outer'))),
    [],
    ['row1 c1 n1 k1', 'row1 c1 n2 -', 'row2 c2 n3 -'],
  ],
];
/** Not recorded: an inner lookup inside child rows, and switched-off permissions on joins inside a join. */
const UNRECORDED = [
  ['an inner lookup inside child rows', cases('inner', tasks('inner', taskKinds('inner'))), [], ['row1 c1 n1 k1']],
  ['1 and 2 together', ALL_JOINS, [grant('x_task', roleless), grant('x_step', off)], ['row1 c1 n1 p1 q1']],
];

/** The joins that stay as they were: `[label, joins, permissions, rows]`. */
const CLOSED = [
  [
    "the visitor's own permission on the lookup",
    cases('outer'),
    [grant('x_case', ofPerson('contact'))],
    ['row1 -', 'row2 -', 'row3 -', 'row4 -'],
  ],
  [
    "the visitor's own permission one lookup down",
    cases('outer', kinds('outer')),
    [grant('x_type', ofPerson('contact'))],
    ['row1 c1 -', 'row2 c2 -', 'row3 c3 -', 'row4 - -'],
  ],
  ["the visitor's own permission three child joins down", ALL_JOINS, [grant('x_note', ofPerson('contact'))], []],
  [
    "a switched-off permission of the visitor's own role",
    cases('outer'),
    [grant('x_case', { ...own, ...off })],
    ['row1 -', 'row2 -', 'row3 -', 'row4 -'],
  ],
  [
    "a child below a switched-off parent of the visitor's role",
    cases('outer'),
    [grant('x_type', { ...own, ...off }), childOf()],
    ['row1 -', 'row2 -', 'row3 -', 'row4 -'],
  ],
  [
    'a child of the visitor below a switched-off parent',
    cases('outer'),
    [grant('x_type', off), childOf(['Anonymous Users'])],
    ['row1 -', 'row2 -', 'row3 -', 'row4 -'],
  ],
  // Not recorded: another scope above, and a web role that the parent does not name.
  [
    'a child of another role below a switched-off Contact parent',
    cases('outer'),
    [grant('x_type', { ...ofPerson('contact'), roles: ['Editors'], ...off }), childOf(['Editors'])],
    ['row1 -', 'row2 -', 'row3 -', 'row4 -'],
  ],
  [
    'a child of another role below a switched-off parent without that role',
    cases('outer'),
    [grant('x_type', roleless), childOf(['Editors'])],
    ['row1 -', 'row2 -', 'row3 -', 'row4 -'],
  ],
  [
    'a child without a role below a missing parent',
    cases('outer'),
    [childOf()],
    ['row1 -', 'row2 -', 'row3 -', 'row4 -'],
  ],
  // Not recorded: joins by a name, any-links and many-to-many joins inside an open join.
  [
    'a join by a name inside an open join',
    cases('outer', join('x_type', 'x_name', 'x_name', 'b', 'outer')),
    [],
    ['row1 c1 -', 'row2 c2 -', 'row3 c3 -', 'row4 - -'],
  ],
  [
    'an any-link inside an open join',
    cases('inner', '<filter><link-entity name="x_task" from="x_case" to="x_caseid" link-type="any"/></filter>'),
    [],
    [],
  ],
  [
    'a many-to-many join inside an open join',
    cases(
      'outer',
      `<link-entity name="x_case_tag" from="x_caseid" to="x_caseid" intersect="true">${join('x_tag', 'x_tagid', 'x_tagid', 'b', 'outer')}</link-entity>`,
    ),
    [],
    // The pair link is an inner join, so only the case with a pair stays; its tag shows no value.
    ['row1 c1 -'],
  ],
];

const unescaped = (value) =>
  value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');

const TWINS = ['15', '16'].map((tail) => `\n- adx_webroleid: ${id(tail)}\n  adx_name: Members`).join('');

/** A running site whose one page renders the joins of `query`, for a visitor who is not signed in unless `signedIn`. */
async function site(
  t,
  joins,
  { permissions = [], exported = [], observed = {}, signedIn = false, twins = false } = {},
) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-anonymous-joins-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  // An alias that the query does not have prints nothing, so every row shows the same places.
  const columns = ['a', 'b', 'c', 'd']
    .filter((alias) => joins.includes(`alias="${alias}"`))
    .map((alias) => ` {{ r['${alias}.x_name'] | default: '-' }}`)
    .join('');
  const files = {
    'website.yml': 'adx_websiteid: 00000000-0000-4000-8000-000000000001\nadx_name: Contoso',
    'webrole.yml': `- adx_webroleid: ${ANONYMOUS}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true\n- adx_webroleid: ${EDITORS}\n  adx_name: Editors${twins ? TWINS : ''}`,
    'home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: page',
    'home.pagetemplate.yml':
      'adx_pagetemplateid: page\nadx_webtemplateid: template\nadx_usewebsiteheaderandfooter: false',
    'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'home.webtemplate.source.html': `{% fetchxml q %}${query(joins)}{% endfetchxml %}{% for r in q.results.entities %}[{{ r.x_name }}${columns}]{% endfor %}<p>{{ q.permission_granted }}|{{ q.global_permission_granted }}|{{ q.rules_exist }}</p><pre>{{ q.xml | xml_escape }}</pre>`,
    'sitesetting.yml': Object.keys(MAPPINGS)
      .map(
        (name) =>
          `- adx_name: Webapi/${name}/enabled\n  adx_value: 'true'\n- adx_name: Webapi/${name}/fields\n  adx_value: '${name}id,x_name,x_case,x_type,x_task,x_step'`,
      )
      .join('\n'),
    ...Object.fromEntries(
      exported.map((record) => [
        `${record.adx_entitypermissionid}.tablepermission.yml`,
        Object.entries(record)
          .map(([name, value]) => `${name}: ${JSON.stringify(value)}`)
          .join('\n'),
      ]),
    ),
  };
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(directory, name), content);
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    observed: { evidence: 'Invented site of the anonymous joins', ...observed },
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce' },
      permissions: [
        {
          id: 'page',
          entity: 'x_root',
          roles: ['Anonymous Users', 'Authenticated Users'],
          operations: ['read'],
          scope: 'global',
        },
        ...importedPermissions(await importPortal(directory)),
        ...structuredClone(permissions),
      ],
      mappings: structuredClone(MAPPINGS),
      tables: structuredClone(TABLES),
    },
  });
  ownedFixture(t).add(() => app.close());
  const headers = { cookie: signedIn ? app.signIn(ME, { roles: [] }).cookieHeader : '' };
  const answer = async () => (await fetch(app.url, { headers })).text();
  return {
    // The order of the rows is not fixed.
    rows: async () => [...(await answer()).matchAll(/\[([^\]<]*)\]/g)].map(([, row]) => row).toSorted(),
    flags: async () => /<p>(.*?)<\/p>/.exec(await answer())[1],
    sent: async () => unescaped(/<pre>([^]*?)<\/pre>/.exec(await answer())[1]).replace(/>\s+</g, '><'),
    api: async (route) => {
      const response = await fetch(`${app.url}/_api/${route}`, { headers });
      const body = await response.json();
      return [response.status, body.error?.code ?? body.value.length, body.error?.message ?? ''];
    },
    told: async (code) => {
      const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
      return [...new Set(diagnostics.filter((entry) => entry.code === code).map((entry) => entry.table))].toSorted();
    },
  };
}

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  for (const [label, joins, permissions, expected] of OPEN)
    test(`without a sign-in Liquid shows the joined rows: ${label} (${pipeline})`, async (t) => {
      const page = await site(t, joins, { permissions, observed });
      assert.deepEqual(await page.rows(), expected.toSorted());
      assert.equal(await page.flags(), 'true|true|true');
      assert.doesNotMatch(await page.sent(), /<filter/);
      assert.deepEqual(await page.told('PERMISSION_JOIN_NOT_RECORDED'), []);
    });

  // @test-kind unproven: an inner lookup inside child rows and both causes together were not recorded; Mirage follows the recorded cases
  for (const [label, joins, permissions, expected] of UNRECORDED)
    test(`without a sign-in Liquid shows the joined rows: ${label} (${pipeline})`, async (t) => {
      const page = await site(t, joins, { permissions, observed });
      assert.deepEqual(await page.rows(), expected.toSorted());
    });

  // A Contact or Account permission of the visitor's own on the inner child table: the link gets the filter with the empty id.
  for (const [scope, principal, column] of [
    ['contact', 'contact', 'x_person'],
    ['account', 'account', 'x_account'],
  ])
    test(`without a sign-in the visitor's own ${scope} permission filters the join inside an open join (${pipeline})`, async (t) => {
      const permissions = [grant('x_task', ofPerson(scope))];
      const page = await site(t, cases('inner', tasks('inner')), { permissions, observed });
      assert.deepEqual(await page.rows(), []);
      assert.equal(await page.flags(), 'true|true|true');
      const filter = `<filter type="and"><filter type="or"><link-entity name="${principal}" from="${principal}id" to="${column}" link-type="any"><filter><condition attribute="${principal}id" operator="eq" value="00000000-0000-0000-0000-000000000000" /></filter></link-entity></filter></filter>`;
      const sent = await page.sent();
      // The filter stands in the link of the child table and nowhere else.
      assert.match(
        sent.replaceAll(' />', '/>'),
        new RegExp(`name="x_task"[^>]*>.*${filter.replaceAll(' />', '/>')}</link-entity>`),
      );
      assert.equal(sent.match(/<filter type="and">/g).length, 1);
      // The plain collection is read and empty; a query that joins the case above it stays refused.
      assert.deepEqual((await page.api('x_tasks?$select=x_name')).slice(0, 2), [200, 0]);
      const refused = await page.api(`x_roots?fetchXml=${encodeURIComponent(query(cases('inner', tasks('inner'))))}`);
      assert.deepEqual(refused, [403, '90040120', "You don't have permission to read the x_case table."]);
    });

  test(`the portal Web API refuses the joined tables and names the outermost one (${pipeline})`, async (t) => {
    const refused = (table) => [403, '90040120', `You don't have permission to read the ${table} table.`];
    for (const [label, joins, permissions] of OPEN) {
      const page = await site(t, joins, { permissions, observed });
      const answer = await page.api(`x_roots?fetchXml=${encodeURIComponent(query(joins))}`);
      if (label.startsWith('control')) {
        assert.deepEqual(answer.slice(0, 2), [200, 4], label);
        continue;
      }
      assert.deepEqual(answer, refused('x_case'), label);
      for (const [, name] of joins.matchAll(/<link-entity name="(\w+)"/g))
        assert.deepEqual(await page.api(`${name}s?$select=x_name`), refused(name), `${label} ${name}`);
    }
  });

  // @test-kind security+unproven: the rule is for a visitor who is not signed in; a signed-in contact keeps the permissions as before
  test(`a signed-in contact keeps a join closed beside a switched-off permission (${pipeline})`, async (t) => {
    for (const [label, joins, permissions] of OPEN.filter(([name]) => /^1([cd] |e a )/.test(name))) {
      const page = await site(t, joins, { permissions, observed, signedIn: true });
      assert.deepEqual(await page.rows(), ['row1 -', 'row2 -', 'row3 -', 'row4 -'], label);
      assert.deepEqual(await page.told('PERMISSION_JOIN_NOT_RECORDED'), ['x_case'], label);
    }
  });

  // @test-kind security+unproven: a permission of the visitor's own web role filters at other places too; not recorded and unchanged: another role's own web role below a switched-off parent of another scope or without that role, and name-based, any and many-to-many joins
  test(`without a sign-in the other Liquid joins stay as they were (${pipeline})`, async (t) => {
    for (const [label, joins, permissions, expected] of CLOSED)
      assert.deepEqual(await (await site(t, joins, { permissions, observed })).rows(), expected, label);
  });
}

/** Active permissions of another web role, a switched-off one without a role, and children without a role below others. */
const OF_OTHERS = [
  grant('x_case', { id: 'case' }),
  grant('x_case', { ...roleless, id: 'case-off' }),
  grant('x_type', { id: 'type' }),
  ...[
    ['x_task', 'x_case', 'case'],
    ['x_step', 'x_task', 'x_task-child'],
  ].map(([entity, target, parentPermissionId]) => ({
    id: `${entity}-child`,
    entity,
    roles: [],
    operations: ['read'],
    scope: 'parent',
    parentPermissionId,
    relationship: { entity: target, from: target, to: `${target}id`, many: false },
  })),
];
// @test-kind observation: read 2026-12-31 on a hosted Power Pages site with the standard data model, one run, not signed in: the joined tables have active permissions of other web roles and Parent ones without a role, no permission of the visitor
test('permissions of others leave the joins open: a lookup, its child rows, their child rows and a lookup of these', async (t) => {
  for (const observed of Object.values(PIPELINES))
    for (const [joins, expected] of [
      [cases('outer'), CONTROL],
      [cases('inner', tasks('outer')), [...TASKS, 'row3 c3 -']],
      [cases('inner', tasks('inner', steps('inner'))), STEPS],
      [cases('inner', tasks('inner', taskKinds('outer'))), ['row1 c1 n1 k1', 'row1 c1 n2 -', 'row2 c2 n3 -']],
    ]) {
      const page = await site(t, joins, { permissions: OF_OTHERS, observed });
      assert.deepEqual(await page.rows(), expected.toSorted());
      assert.deepEqual(await page.told('PERMISSION_JOIN_NOT_RECORDED'), []);
    }
});

/** An exported permission; the scope is Global unless a Parent permission is named. */
const record = (tail, entity, roles, extra = {}) => ({
  adx_entitypermissionid: id(tail),
  adx_entityname: entity,
  adx_entitylogicalname: entity,
  adx_scope: 756150000,
  adx_read: true,
  adx_entitypermission_webrole: roles,
  ...extra,
});
const exportedChild = (tail, entity, parent, roles = []) =>
  record(tail, entity, roles, {
    adx_scope: 756150003,
    adx_parententitypermission: id(parent),
    adx_parentrelationship: `x_${parent}_${tail}`,
  });
const inactive = (roles) => record('41', 'x_type', roles, { statecode: 1 });
/** Exported permissions, inactive ones included, with the rows that the joins down to the steps then show. */
const RECORDED_EXPORTS = {
  '1c an inactive one without a web role': [record('43', 'x_case', [], { statecode: 1 })],
  '1d a child without a role below an inactive parent': [inactive([EDITORS]), exportedChild('42', 'x_case', '41')],
  '1e a child of another role below an inactive parent of that role': [
    inactive([EDITORS]),
    exportedChild('42', 'x_case', '41', [EDITORS]),
  ],
};
const EXPORTS = {
  'two children without a role, one below the other': [
    [inactive([]), exportedChild('42', 'x_case', '41'), exportedChild('44', 'x_task', '42')],
    STEPS,
  ],
  "a child without a role below an inactive parent of the visitor's role": [
    [inactive([ANONYMOUS]), exportedChild('42', 'x_case', '41')],
    [],
  ],
  "a child of the visitor's role below an inactive parent": [
    [inactive([EDITORS]), exportedChild('42', 'x_case', '41', [ANONYMOUS])],
    [],
  ],
  'a child of another role below an inactive Contact parent': [
    [
      record('41', 'x_type', [EDITORS], {
        statecode: 1,
        adx_scope: 756150001,
        adx_contactrelationship: 'x_type_person',
      }),
      exportedChild('42', 'x_case', '41', [EDITORS]),
    ],
    [],
  ],
  'a child of another role below an inactive parent without a role': [
    [inactive([]), exportedChild('42', 'x_case', '41', [EDITORS])],
    [],
  ],
  'a child without a role below a parent that the export does not hold': [[exportedChild('42', 'x_case', '41')], []],
};
const DEEP = cases('inner', tasks('inner', steps('inner')));
const WRITE_ONLY = { adx_read: false, adx_write: true };
const SCOPES = { contact: 756150001, account: 756150002 };
/** An active exported permission of a person, without a web role. */
const personal = (tail, entity, scope, extra) =>
  record(tail, entity, [], {
    adx_scope: SCOPES[scope],
    [`adx_${scope}relationship`]: `x_${scope}_${entity}`,
    ...extra,
  });
const ROLELESS = {
  'Global, Read': [record('41', 'x_case', [])],
  'Global, only Write': [record('41', 'x_case', [], WRITE_ONLY)],
  'Contact, Read': [personal('41', 'x_case', 'contact')],
  'Contact, only Write': [personal('41', 'x_case', 'contact', WRITE_ONLY)],
  'Account, Read': [personal('41', 'x_case', 'account')],
  'Account, only Write': [personal('41', 'x_case', 'account', WRITE_ONLY)],
  'Parent, only Write, below a Global one': [
    record('41', 'x_type', []),
    { ...exportedChild('42', 'x_case', '41'), ...WRITE_ONLY },
  ],
  'Global, Contact and Account together': [
    record('41', 'x_case', [], WRITE_ONLY),
    personal('42', 'x_case', 'contact'),
    personal('43', 'x_case', 'account', WRITE_ONLY),
  ],
};
// @test-kind observation: recorded 2026-12-25 on a Power Pages site without enhanced authorization, two runs agree, not signed in and signed in: an active permission without a web role neither closes nor filters a joined table, in every scope recorded, with and without Read; not signed in, the portal Web API refuses the same query
for (const signedIn of [false, true])
  test(`an active permission without a web role leaves a Liquid join open, ${signedIn ? '' : 'not '}signed in`, async (t) => {
    for (const [label, exported] of Object.entries(ROLELESS)) {
      const outer = await site(t, cases('outer'), { exported, signedIn });
      assert.deepEqual(await outer.rows(), CONTROL, label);
      assert.equal(await outer.flags(), 'true|true|true', label);
      assert.doesNotMatch(await outer.sent(), /<filter/, label);
      assert.deepEqual(await outer.told('PERMISSION_JOIN_NOT_RECORDED'), [], label);
      const inner = await site(t, cases('inner'), { exported, signedIn });
      assert.deepEqual(await inner.rows(), CONTROL.slice(0, 3), label);
      if (signedIn) continue;
      const refused = await outer.api(`x_roots?fetchXml=${encodeURIComponent(query(cases('outer')))}`);
      assert.deepEqual(refused.slice(0, 2), [403, '90040120'], label);
      assert.deepEqual((await outer.api('x_cases?$select=x_name')).slice(0, 2), [403, '90040120'], label);
    }
  });

// @test-kind observation: recorded 2026-12-25 with the same runs, not signed in: such permissions inside an open join, and the visitor's own Contact permission beside one still filters
test('permissions without a web role inside an open join, and beside a permission of the visitor', async (t) => {
  const nested = [personal('41', 'x_case', 'account', WRITE_ONLY), personal('42', 'x_task', 'contact')];
  assert.deepEqual(await (await site(t, DEEP, { exported: nested })).rows(), STEPS);
  const beside = {
    exported: [record('41', 'x_task', [])],
    permissions: [grant('x_task', ofPerson('contact'))],
  };
  const page = await site(t, cases('inner', tasks('inner')), beside);
  assert.deepEqual(await page.rows(), []);
  assert.match(await page.sent(), /<filter/);
});

/** A rule of the project without a web role: it counts for everybody. */
const forEverybody = (entity, extra) => ({
  id: `${entity}-local`,
  entity,
  roles: [],
  operations: ['read'],
  scope: 'global',
  ...extra,
});
const mismatched = {
  scope: 'parent',
  relationship: { entity: 'x_task', from: 'x_type', to: 'x_taskid', many: false },
};
const contactRule = { scope: 'contact', field: 'x_person' };
const NAMED_OR_LOCAL = {
  'a web role that the export does not hold': { exported: [record('41', 'x_case', [id('77')])] },
  'a child of one of two web roles of the same name': {
    twins: true,
    exported: [record('41', 'x_type', []), exportedChild('42', 'x_case', '41', [id('15')])],
  },
  'a child of the web role of others below one without a web role': {
    exported: [record('41', 'x_type', []), exportedChild('42', 'x_case', '41', [EDITORS])],
  },
  'a local Contact rule for everybody': { permissions: [forEverybody('x_case', contactRule)] },
  'a local Contact rule for everybody without Read': {
    anonymousOnly: true,
    permissions: [forEverybody('x_case', { ...contactRule, operations: ['update'] })],
  },
  'a local child for everybody with a wrong relationship': {
    permissions: [
      forEverybody('x_type'),
      forEverybody('x_case', { ...mismatched, parentPermissionId: 'x_type-local' }),
    ],
  },
  'a local child for everybody below an exported one without a web role': {
    exported: [record('41', 'x_type', [])],
    permissions: [
      forEverybody('x_case', {
        scope: 'parent',
        parentPermissionId: id('41'),
        relationship: { entity: 'x_type', from: 'x_type', to: 'x_typeid', many: false },
      }),
    ],
  },
};

// @test-kind security+unproven: only an exported permission that names no web role at all is without one; a role that Mirage cannot find and a local rule for everybody keep the join closed
test('a permission that may be the one of the visitor keeps the join closed', async (t) => {
  for (const signedIn of [false, true])
    for (const [label, { anonymousOnly, ...given }] of Object.entries(NAMED_OR_LOCAL)) {
      if (signedIn && anonymousOnly) continue;
      const page = await site(t, cases('outer'), { ...given, signedIn });
      assert.deepEqual(await page.rows(), ['row1 -', 'row2 -', 'row3 -', 'row4 -'], `${label}, ${signedIn}`);
    }
});

// @test-kind security+unproven: with childPermissionRoles intersect a child can keep no effective role; its own one still counts after the parent loses its role in the state
test('a child keeps its own web role when its parent loses the role in the state', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-own-role-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: 00000000-0000-4000-8000-000000000001\nadx_name: Contoso',
    'webrole.yml': `- adx_webroleid: ${EDITORS}\n  adx_name: Editors\n- adx_webroleid: ${id('14')}\n  adx_name: Members`,
    'parent.tablepermission.yml': JSON.stringify(record('41', 'x_type', [EDITORS])),
    'child.tablepermission.yml': JSON.stringify(exportedChild('42', 'x_case', '41', [id('14')])),
  };
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(directory, name), content);
  const portal = await importPortal(directory);
  const settings = { childPermissionRoles: 'intersect' };
  const model = (permissions) =>
    buildPermissionModel(portal, { version: 1, mappings: {}, tables: {}, permissions, settings }).permissions;
  const without = { roles: [], roleIds: [], unresolvedRoleIds: [] };
  const changed = model(
    model(importedPermissions(portal)).map((rule) => (rule.id === id('41') ? { ...rule, ...without } : rule)),
  );
  const visitor = { id: 'c', contactId: 'c', roles: ['Members'], roleIds: [id('14')] };
  assert.deepEqual(
    liquidJoinPermissions(changed, visitor)
      .filter((rule) => rule.entity === 'x_case')
      .map((rule) => rule.id),
    [id('42')],
  );
});

// @test-kind security+unproven: a state can name a web role that the site does not have for an exported permission without one; that is no permission without a web role, at later starts either
test('a copy with an unknown web role name does not count as one without a web role', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-lost-name-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: 00000000-0000-4000-8000-000000000001\nadx_name: Contoso',
    'webrole.yml': `- adx_webroleid: ${EDITORS}\n  adx_name: Editors`,
    'parent.tablepermission.yml': JSON.stringify(record('41', 'x_type', [])),
    'child.tablepermission.yml': JSON.stringify(exportedChild('42', 'x_case', '41')),
  };
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(directory, name), content);
  const portal = await importPortal(directory);
  const model = (permissions) =>
    buildPermissionModel(portal, { version: 1, mappings: {}, tables: {}, permissions }).permissions;
  const counted = (permissions) =>
    liquidJoinPermissions(permissions, { id: 'c', roles: ['Editors'], roleIds: [EDITORS] }).map((rule) => rule.id);
  for (const named of ['41', '42']) {
    const first = model(
      importedPermissions(portal).map((rule) => (rule.id === id(named) ? { ...rule, roles: ['Unknown'] } : rule)),
    );
    assert.ok(counted(first).includes(id('42')), named);
    assert.ok(counted(model(first)).includes(id('42')), `${named}, second start`);
  }
  assert.deepEqual(counted(model(importedPermissions(portal))), []);
});

test('an inactive permission of the export counts like a switched-off one', async (t) => {
  for (const [label, exported] of Object.entries(RECORDED_EXPORTS))
    assert.deepEqual(await (await site(t, DEEP, { exported })).rows(), STEPS, label);
});

// @test-kind security+unproven: chains of inactive exported permissions that were not recorded; a role of the visitor, their own role on the child and a missing parent keep the join closed
test('the other chains below an inactive permission of the export', async (t) => {
  for (const [label, [exported, expected]] of Object.entries(EXPORTS))
    assert.deepEqual(await (await site(t, DEEP, { exported })).rows(), expected, label);
});
