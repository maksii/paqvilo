// @test-kind contract: how Mirage reports a permission below an inactive parent permission and what observed.tablePermissionOrphans, local copies and mirage inspect do with it; documented in mirage/docs/dataverse-parity.md#inactive-parents
import { recordedRequest, throughForm, throughService } from '../lib/inactive-parent.mjs';
import { nativeFormControlIds } from '../lib/native-postback.mjs';
import { permissionOrderGraphFingerprint } from '../lib/permission-query.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { importedPermissions } from '../lib/bootstrap.mjs';
import { importPortal } from '../lib/importer.mjs';
import { compileODataPermissionQuery, estimatedLinks } from '../lib/odata-permission-query.mjs';
import { compilePermissionFetchXml } from '../lib/permission-query.mjs';
import { DataStore } from '../lib/data.mjs';
import { exceedsPermissionLimit } from '../lib/permission-limit.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (tail) => `20000000-0000-4000-8000-0000000000${tail}`;
const ME = id('0c');
const ROLE = id('70');
const SCOPE = { global: 756150000, contact: 756150001, account: 756150002, parent: 756150003, self: 756150004 };
const OPEN = 'PERMISSION_OBSERVED_ORPHAN_UNRESTRICTED';
const CLOSED = 'PERMISSION_PARENT_MISSING';
const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const ref = (tail, logical) => ({ id: id(tail), logical_name: logical });
const yaml = (values) =>
  Object.entries(values)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`)
    .join('');

const permission = (tail, name, table, scope, extra = {}) => ({
  adx_entitypermissionid: id(tail),
  adx_entityname: name,
  adx_entitylogicalname: table,
  adx_scope: SCOPE[scope],
  adx_read: true,
  adx_entitypermission_webrole: [ROLE],
  ...extra,
});
/** Accounts is switched off; Steps below it, Parts below Steps and Pieces below Parts are active, each with its own web role. */
const permissions = () => ({
  accounts: permission('40', 'Accounts', 'x_acct', 'account', {
    adx_accountrelationship: 'x_account_acct',
    statecode: 1,
    statuscode: 2,
  }),
  steps: permission('41', 'Steps', 'x_step', 'parent', {
    adx_parententitypermission: id('40'),
    adx_parentrelationship: 'x_acct_step',
    adx_create: true,
    adx_write: true,
    adx_delete: true,
    adx_append: true,
    adx_appendto: true,
  }),
  parts: permission('42', 'Parts', 'x_part', 'parent', {
    adx_parententitypermission: id('41'),
    adx_parentrelationship: 'x_step_part',
  }),
  pieces: permission('44', 'Pieces', 'x_piece', 'parent', {
    adx_parententitypermission: id('42'),
    adx_parentrelationship: 'x_part_piece',
  }),
  items: permission('43', 'Items', 'x_item', 'global'),
});

const oneToMany = (name, from, column, to) =>
  `<EntityRelationship Name="${name}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${from}</ReferencingEntityName><ReferencedEntityName>${to}</ReferencedEntityName><ReferencingAttributeName>${column}</ReferencingAttributeName></EntityRelationship>`;
const RELATIONSHIPS = [
  oneToMany('x_account_acct', 'x_acct', 'x_account', 'account'),
  oneToMany('x_acct_step', 'x_step', 'x_acct', 'x_acct'),
  oneToMany('x_step_part', 'x_part', 'x_step', 'x_step'),
  oneToMany('x_part_piece', 'x_piece', 'x_part', 'x_part'),
  oneToMany('x_step_acct', 'x_acct', 'x_step', 'x_step'),
  oneToMany('x_person_part', 'x_part', 'x_person', 'contact'),
  oneToMany('x_person_acct', 'x_acct', 'x_person', 'contact'),
  oneToMany('x_person_case', 'x_case', 'x_person', 'contact'),
  oneToMany('x_case_part', 'x_part', 'x_lcase', 'x_case'),
  '<EntityRelationship Name="x_step_accts"><EntityRelationshipType>ManyToMany</EntityRelationshipType><FirstEntityName>x_step</FirstEntityName><SecondEntityName>x_acct</SecondEntityName><IntersectEntityName>x_step_accts</IntersectEntityName></EntityRelationship>',
].join('');

const toOne = (entity, from) => ({ entity, from, to: `${entity}id`, many: false });
const mapping = (logicalName, fields = {}, relationships = {}) => ({
  logicalName,
  entitySet: `${logicalName}s`,
  idColumn: `${logicalName}id`,
  nameColumn: 'x_name',
  fields: { x_name: text, ...fields },
  relationships,
});
const state = () => ({
  version: 1,
  settings: { permissionMode: 'enforce' },
  permissions: [],
  simulator: { permissionSource: 'exported', contactRoles: [{ contactId: ME, roleId: ROLE }] },
  mappings: {
    account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name', fields: { name: text } },
    contact: {
      entitySet: 'contacts',
      idColumn: 'contactid',
      nameColumn: 'fullname',
      fields: { fullname: text, parentcustomerid: lookup('account') },
    },
    x_acct: mapping('x_acct', { x_account: lookup('account'), x_person: lookup('contact') }),
    x_item: mapping('x_item'),
    x_ref: mapping(
      'x_ref',
      { x_step: lookup('x_step'), x_part: lookup('x_part') },
      { x_step: toOne('x_step', 'x_step'), x_part: toOne('x_part', 'x_part') },
    ),
    x_step: mapping(
      'x_step',
      { x_acct: lookup('x_acct'), x_item: lookup('x_item') },
      { x_acct: toOne('x_acct', 'x_acct'), x_item: toOne('x_item', 'x_item') },
    ),
    x_part: mapping(
      'x_part',
      { x_step: lookup('x_step'), x_item: lookup('x_item'), x_person: lookup('contact'), x_lcase: lookup('x_case') },
      { x_step: toOne('x_step', 'x_step'), x_item: toOne('x_item', 'x_item'), x_lcase: toOne('x_case', 'x_lcase') },
    ),
    x_case: mapping('x_case', { x_person: lookup('contact') }),
    x_piece: mapping('x_piece', { x_part: lookup('x_part') }, { x_part: toOne('x_part', 'x_part') }),
  },
  tables: {
    account: [
      { accountid: id('0a'), name: 'Contoso' },
      { accountid: id('0b'), name: 'Fabrikam' },
    ],
    contact: [{ contactid: ME, fullname: 'Ada', statecode: 0, parentcustomerid: ref('0a', 'account') }],
    x_acct: [
      { x_acctid: id('51'), x_name: 'A1', x_account: ref('0a', 'account') },
      { x_acctid: id('52'), x_name: 'A2', x_account: ref('0b', 'account') },
    ],
    x_item: [{ x_itemid: id('55'), x_name: 'I1' }],
    x_step: [
      { x_stepid: id('61'), x_name: 'mine', x_acct: ref('51', 'x_acct'), x_item: ref('55', 'x_item') },
      { x_stepid: id('62'), x_name: 'foreign', x_acct: ref('52', 'x_acct'), x_item: ref('55', 'x_item') },
      { x_stepid: id('63'), x_name: 'none', x_acct: null, x_item: ref('55', 'x_item') },
    ],
    // The step of `topless` has no account row above it, and `loose` has no step.
    x_part: ['mine', 'foreign', 'topless', 'loose'].map((x_name, index) => ({
      x_partid: id(`7${index + 1}`),
      x_name,
      x_step: x_name === 'loose' ? null : ref(`6${index + 1}`, 'x_step'),
    })),
    x_piece: ['mine', 'foreign', 'topless', 'loose', 'empty'].map((x_name, index) => ({
      x_pieceid: id(`8${index + 1}`),
      x_name,
      x_part: x_name === 'empty' ? null : ref(`7${index + 1}`, 'x_part'),
    })),
  },
});

const NAME = '<attribute name="x_name"/>';
const rowsOf = (table) => `<fetch><entity name="${table}">${NAME}<order attribute="x_name"/></entity></fetch>`;
const STEPS = rowsOf('x_step');
const JOIN = `<fetch><entity name="x_item">${NAME}<link-entity name="x_step" from="x_item" to="x_itemid" alias="j">${NAME}<order attribute="x_name"/></link-entity></entity></fetch>`;
const COUNT =
  '<fetch aggregate="true"><entity name="x_step"><attribute name="x_stepid" alias="n" aggregate="count"/></entity></fetch>';
const listed = (xml) =>
  `{% fetchxml q %}${xml}{% endfetchxml %}{% for r in q.results.entities %}{{ r.x_name }};{% endfor %}|{{ q.xml }}`;
const LIQUID = {
  steps: listed(STEPS),
  parts: listed(rowsOf('x_part')),
  pieces: listed(rowsOf('x_piece')),
  joined: `{% fetchxml q %}${JOIN}{% endfetchxml %}{% for r in q.results.entities %}{{ r['j.x_name'] }};{% endfor %}|`,
  counted: `{% fetchxml q %}${COUNT}{% endfetchxml %}{% for r in q.results.entities %}{{ r.n }};{% endfor %}|`,
  entity: `{{ entities['x_step']['${id('62')}'].x_name }};{{ entities['x_step']['${id('63')}'].x_name }}|`,
};

function exportFiles(records, relationships, extra) {
  const files = {
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Other/Relationships.xml': `<EntityRelationships>${relationships}</EntityRelationships>`,
    'portal/website.yml': yaml({ adx_websiteid: id('01'), adx_name: 'Contoso' }),
    'portal/webrole.yml': `- adx_webroleid: ${ROLE}\n  adx_name: Member\n`,
    'portal/web-pages/home/Home.webpage.yml': yaml({
      adx_webpageid: id('02'),
      adx_name: 'Home',
      adx_partialurl: '/',
      adx_isroot: true,
    }),
    'portal/sitesetting.yml': ['x_step', 'x_item', 'x_part', 'x_piece', 'x_ref']
      .map(
        (table) =>
          `- adx_name: Webapi/${table}/enabled\n  adx_value: "true"\n- adx_name: Webapi/${table}/fields\n  adx_value: "${table}id,x_name,x_acct,x_step,x_part,x_item"\n`,
      )
      .join(''),
  };
  for (const [name, record] of Object.entries(records))
    files[`portal/table-permissions/${name}.tablepermission.yml`] = yaml(record);
  for (const [name, source] of Object.entries(LIQUID)) {
    files[`portal/web-pages/${name}/${name}.webpage.yml`] = yaml({
      adx_webpageid: name,
      adx_name: name,
      adx_partialurl: name,
      adx_parentpageid: id('02'),
      adx_pagetemplateid: name,
    });
    files[`portal/page-templates/${name}.pagetemplate.yml`] = yaml({
      adx_pagetemplateid: name,
      adx_name: name,
      adx_webtemplateid: name,
      adx_usewebsiteheaderandfooter: false,
    });
    files[`portal/web-templates/${name}/${name}.webtemplate.yml`] = yaml({ adx_webtemplateid: name, adx_name: name });
    files[`portal/web-templates/${name}/${name}.webtemplate.source.html`] = source;
  }
  return { ...files, ...extra };
}

async function writeFiles(files) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-inactive-parent-'));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await fs.writeFile(path.join(directory, name), content);
  }
  return directory;
}

/** An export of the test's own, for a test that writes into the folder or runs a command in it. */
async function ownExport(t, records = permissions(), relationships = RELATIONSHIPS, extra = {}) {
  const directory = await writeFiles(exportFiles(records, relationships, extra));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

// One folder for each different export: the tests that only read an export share it, and most ask for the same few.
const sharedExports = new Map();
async function writeExport(t, records = permissions(), relationships = RELATIONSHIPS, extra = {}) {
  const files = exportFiles(records, relationships, extra);
  const key = JSON.stringify(Object.entries(files).sort(([a], [b]) => Number(a > b) - Number(a < b)));
  if (!sharedExports.has(key)) sharedExports.set(key, { files, directory: await writeFiles(files) });
  return sharedExports.get(key).directory;
}
const filesBelow = async (directory) =>
  (await fs.readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/'));
after(async () => {
  try {
    // A test that wrote into a shared export would have changed what the tests after it read.
    for (const { files, directory } of sharedExports.values()) {
      assert.deepEqual(
        (await filesBelow(directory)).sort(),
        Object.keys(files).sort(),
        'a shared export has its files',
      );
      for (const [name, content] of Object.entries(files))
        assert.equal(await fs.readFile(path.join(directory, name), 'utf8'), String(content), name);
    }
  } finally {
    for (const { directory } of sharedExports.values()) await fs.rm(directory, { recursive: true, force: true });
  }
});

async function start(t, directory, { observed, initial = state(), stateFile, anonymous = false } = {}) {
  const app = await createSimulator({
    sourceDir: path.join(directory, 'portal'),
    solutionRoots: [path.join(directory, 'solution')],
    port: 0,
    watch: false,
    ...(stateFile && { stateFile }),
    ...(observed && { observed: { evidence: 'Invented site with an inactive parent permission', ...observed } }),
    initial,
  });
  ownedFixture(t).add(() => app.close());
  const cookie = anonymous ? '' : app.signIn(ME, { roles: ['Member'] }).cookieHeader;
  const ask = async (route, init = {}) => {
    const response = await fetch(app.url + route, { ...init, headers: { cookie, ...init.headers } });
    const body = await response.text();
    return { status: response.status, body: body.startsWith('{') ? JSON.parse(body) : body };
  };
  return {
    app,
    api: (route) => ask(`/_api/${route}`),
    write: async (method, route, body) => {
      const { body: token } = await ask('/_layout/tokenhtml');
      const value = /value="([^"]+)"/.exec(token)[1];
      return ask(`/_api/${route}`, {
        method,
        headers: { 'content-type': 'application/json', __RequestVerificationToken: value },
        body: JSON.stringify(body),
      });
    },
    liquid: async (name) => {
      const { status, body } = await ask(`/${name}/`);
      assert.equal(status, 200, name);
      const [rows, ...xml] = body.split('|');
      return { rows: rows.trim(), xml: xml.join('|').replace(/>\s+</g, '><').trim() };
    },
    admin: async (method, route, body) => {
      const response = await fetch(`${app.url}/_sim/api${route}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
        body: JSON.stringify(body),
      });
      assert.equal(response.ok, true, await response.clone().text());
    },
    findings: () => app.state().diagnostics.filter((entry) => entry.inactiveParent),
  };
}

const names = ({ status, body }) =>
  status === 200 ? body.value.map((row) => row['j.x_name'] ?? row.x_name).sort() : [status, body.error.code];
const ALL = ['foreign', 'mine', 'none'];
const REFUSED = [403, '90040120'];
const permissionFilter = '<filter type="and"><filter type="or" hint="union" /></filter>';

for (const [name, observed] of Object.entries({
  default: undefined,
  'native-classic': { tablePermissionQueryPipeline: 'native-classic', odataPermissionQueryPipeline: 'native-classic' },
  unrestricted: { tablePermissionOrphans: 'unrestricted' },
}))
  // @test-kind observation: recorded 2026-12-23 on a Power Pages site, two runs that agree: the direct parent permission is inactive, the child permission is active with its own web role; the answers and queries of every lane
  test(`a permission below an inactive parent permission shows every row on every lane (${name})`, async (t) => {
    const { api, liquid } = await start(t, await writeExport(t), { observed });
    assert.deepEqual(names(await api('x_steps?$select=x_name')), ALL);
    assert.deepEqual(names(await api(`x_steps?fetchXml=${encodeURIComponent(STEPS)}`)), ALL);
    assert.deepEqual(names(await api(`x_items?fetchXml=${encodeURIComponent(JOIN)}`)), ALL);
    assert.equal((await api('x_steps?$select=x_name&$count=true')).body['@odata.count'], 3);
    assert.equal((await api(`x_steps?fetchXml=${encodeURIComponent(COUNT)}`)).body.value[0].n, 3);
    for (const [tail, expected] of [
      ['61', 'mine'],
      ['62', 'foreign'],
      ['63', 'none'],
    ])
      assert.equal((await api(`x_steps(${id(tail)})?$select=x_name`)).body.x_name, expected);

    const { rows, xml } = await liquid('steps');
    assert.equal(rows, 'foreign;mine;none;');
    assert.ok(xml.includes(permissionFilter), xml);
    assert.doesNotMatch(xml, /distinct|link-entity|<condition/);
    assert.equal((await liquid('joined')).rows, 'foreign;mine;none;');
    assert.equal((await liquid('counted')).rows, '3;');
    assert.equal((await liquid('entity')).rows, 'foreign;none');
  });

// @test-kind observation: recorded 2026-12-23 on a Power Pages site, two runs that agree: with the parent permission active, the row with the empty lookup comes back nowhere and answers 403 90040120 by id
test('an active parent permission keeps the row with an empty parent lookup closed', async (t) => {
  const records = permissions();
  records.accounts.statecode = 0;
  const { api, liquid, findings } = await start(t, await writeExport(t, records));
  assert.deepEqual(names(await api('x_steps?$select=x_name')), ['mine']);
  assert.equal((await liquid('steps')).rows, 'mine;');
  assert.deepEqual(names(await api(`x_steps(${id('63')})?$select=x_name`)), REFUSED);
  assert.deepEqual(findings(), []);
});

// @test-kind observation: recorded 2026-12-23 on a Power Pages site, two runs that agree: the queries that the site sends below an inactive parent permission
test('the queries below an inactive parent permission carry no condition, no distinct and no link', () => {
  const step = {
    id: 'steps',
    entity: 'x_step',
    scope: 'parent',
    operations: ['read'],
    roles: ['Member'],
    parentPermissionId: 'accounts',
    observedOrphanParent: { parentPermissionId: 'accounts', field: 'x_acct' },
  };
  const options = { permissions: [step], identity: { contactId: ME, roles: ['Member'] }, forceScopedDistinct: true };
  const compact = (xml) => xml.replace(/>\s+</g, '><');
  const byId = compilePermissionFetchXml(
    `<fetch><entity name="x_step"><attribute name="x_stepid"/><filter type="and"><condition attribute="x_stepid" operator="eq" value="${id('61')}"/></filter></entity></fetch>`,
    options,
  );
  assert.equal(
    compact(byId.xml),
    `<fetch mapping="logical"><entity name="x_step"><attribute name="x_stepid" /><filter type="and"><condition attribute="x_stepid" operator="eq" value="${id('61')}" /></filter>${permissionFilter}</entity></fetch>`,
  );
  const list = compileODataPermissionQuery(
    '<fetch><entity name="x_step"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>',
    options,
  );
  assert.match(
    list.xml,
    /<entity name="x_step"><attribute name="x_name" \/><order attribute="x_name" descending="false" \/><\/entity>/,
  );
  // The check before a write or delete is the filter of a read plus the id (recorded 2026-12-24, two runs).
  for (const operation of ['update', 'delete']) {
    const permissions = [{ ...step, operations: [operation] }];
    const check = compilePermissionFetchXml(
      `<fetch><entity name="x_step"><attribute name="x_stepid"/><filter type="and"><condition attribute="x_stepid" operator="eq" value="${id('61')}"/></filter></entity></fetch>`,
      { ...options, permissions, operation },
    );
    assert.equal(check.permissionGranted, true);
    assert.ok(compact(check.xml).includes(permissionFilter), check.xml);
    assert.doesNotMatch(check.xml, /link-entity/);
  }
});

const PARTS = { mine: '71', foreign: '72', topless: '73', loose: '74' };
const FILLED = ['foreign', 'mine', 'topless'];
const linked =
  '<filter type="and"><filter type="or" hint="union"><condition attribute="x_step" operator="not-null" /></filter></filter>';
const RECORDED = [
  {
    name: '0: every level is active, and the middle one has no web role of its own',
    change: ({ accounts, steps }) => {
      accounts.statecode = 0;
      delete steps.adx_entitypermission_webrole;
    },
    steps: ['mine'],
    parts: ['mine'],
  },
  {
    name: 'a: the parent is inactive and the child has no web role of its own',
    change: ({ steps }) => delete steps.adx_entitypermission_webrole,
    steps: [],
    parts: [],
  },
  {
    name: 'b and c: the parent of the steps is inactive, which is two levels above the parts',
    change: () => {},
    steps: ALL,
    parts: FILLED,
    query: (xml) => {
      assert.match(xml, /^<fetch [^>]*distinct="true"/);
      assert.ok(xml.includes(linked), xml);
      assert.doesNotMatch(xml, /link-entity/);
    },
  },
  {
    name: 'd: the middle level is inactive and the one above it is active',
    change: ({ accounts, steps }) => {
      accounts.statecode = 0;
      steps.statecode = 1;
    },
    steps: [],
    parts: Object.keys(PARTS).sort(),
    query: (xml) => {
      assert.ok(xml.includes(permissionFilter), xml);
      assert.doesNotMatch(xml, /distinct|link-entity|<condition/);
    },
  },
];
for (const { name, change, query, ...expected } of RECORDED)
  // @test-kind observation: recorded 2026-12-23 on a Power Pages site: a chain of three permissions (Account, Parent, Parent) with each level inactive in turn, read as an OData list, fetchXml, by id and in Liquid; two runs agree on the rows of a, b, c and d, and on the query of Liquid in c
  test(`a chain of permissions ends at its inactive level (${name})`, async (t) => {
    const records = permissions();
    change(records);
    const { api, liquid } = await start(t, await writeExport(t, records));
    for (const table of ['steps', 'parts']) {
      const rows = expected[table];
      const answer = rows.length ? rows : REFUSED;
      assert.deepEqual(names(await api(`x_${table}?$select=x_name`)), answer, table);
      const xml = encodeURIComponent(rowsOf(`x_${table.slice(0, -1)}`));
      assert.deepEqual(names(await api(`x_${table}?fetchXml=${xml}`)), answer, table);
      assert.equal((await liquid(table)).rows, rows.map((row) => `${row};`).join(''), table);
    }
    for (const [row, tail] of Object.entries(PARTS)) {
      const { status, body } = await api(`x_parts(${id(tail)})?$select=x_name`);
      assert.deepEqual(
        [status, body.x_name ?? body.error.code],
        expected.parts.includes(row) ? [200, row] : REFUSED,
        row,
      );
    }
    query?.((await liquid('parts')).xml);
  });

const UNRESTRICTED = { tablePermissionOrphans: 'unrestricted' };
/** What a visitor gets from a table: the rows of a list, and the answers to a change, a delete and a create. */
async function reached({ api, write }, table, tail) {
  const answers = { list: names(await api(`${table}s?$select=x_name`)) };
  const row = `${table}s(${id(tail)})`;
  answers.patch = (await write('PATCH', row, { x_name: 'changed' })).status;
  answers.delete = (await write('DELETE', row)).status;
  answers.post = (await write('POST', `${table}s`, { x_name: 'created' })).status;
  return answers;
}
const NOTHING = { list: REFUSED, patch: 403, delete: 403, post: 403 };
const opened = (list) => ({ list, patch: 204, delete: 204, post: 204 });

// @test-kind security+unproven: no recording has a permission without its own web role below an active parent that is itself below an inactive one; it stays closed, and only observed.tablePermissionOrphans unrestricted gives it the role of its parent
test('two levels below an inactive permission, one without a web role of its own stays closed', async (t) => {
  const records = writable();
  delete records.parts.adx_entitypermission_webrole;
  const directory = await writeExport(t, records);
  const site = await start(t, directory);
  assert.deepEqual(await reached(site, 'x_part', '71'), NOTHING);
  assert.equal((await site.liquid('parts')).rows, '');
  const [, { code, message }] = site.findings();
  assert.equal(code, 'PERMISSION_PARENT_DISABLED');
  assert.match(message, /"Parts" has no active web role of its own, and what the live site does then is not recorded/);
  const open = await start(t, directory, { observed: UNRESTRICTED });
  assert.deepEqual(await reached(open, 'x_part', '71'), opened(FILLED));
  assert.equal(open.findings()[1].code, OPEN);
});

// @test-kind security+unproven: no recording has a chain of more than three permissions; the fourth one stays closed, and only observed.tablePermissionOrphans unrestricted applies the rule recorded for three levels, one filled lookup per level
test('a chain of more than three permissions stays closed at the fourth one', async (t) => {
  const below = writable(({ pieces }) => Object.assign(pieces, RIGHTS));
  const directory = await writeExport(t, below);
  const site = await start(t, directory);
  assert.deepEqual(await reached(site, 'x_piece', '81'), NOTHING);
  assert.equal((await site.liquid('pieces')).rows, '');
  assert.deepEqual(names(await site.api('x_parts?$select=x_name')), FILLED);
  const deepest = site.findings().find(({ entity }) => entity === 'x_piece');
  assert.equal(deepest.code, 'PERMISSION_PARENT_DISABLED');
  assert.match(deepest.message, /The chain has more than three permissions, and what the live site does then is not/);

  // The inactive permission is the third of four.
  const third = writable((all) => {
    all.accounts.statecode = 0;
    all.parts.statecode = 1;
    Object.assign(all.pieces, RIGHTS);
  });
  assert.deepEqual(await reached(await start(t, await writeExport(t, third)), 'x_piece', '81'), NOTHING);

  const open = await start(t, directory, { observed: UNRESTRICTED });
  const { rows, xml } = await open.liquid('pieces');
  assert.equal(rows, 'foreign;mine;topless;');
  assert.match(xml, /<condition entityname="generated_alias_x_part_0" attribute="x_step" operator="not-null" \/>/);
  assert.deepEqual(await reached(open, 'x_piece', '81'), opened(FILLED));
  const native = await start(t, await writeExport(t), {
    observed: { tablePermissionQueryPipeline: 'native-classic', odataPermissionQueryPipeline: 'native-classic' },
  });
  assert.deepEqual(names(await native.api('x_parts?$select=x_name')), FILLED);
  assert.equal((await native.liquid('parts')).rows, 'foreign;mine;topless;');
});

const contactAccounts = {
  adx_scope: SCOPE.contact,
  adx_accountrelationship: undefined,
  adx_contactrelationship: 'x_person_acct',
};
for (const [name, table, tail, change, scope] of [
  ['Self', 'x_step', '61', ({ accounts }) => (accounts.adx_scope = SCOPE.self), /"Accounts" has the self scope/],
  ['Contact', 'x_step', '61', ({ accounts }) => Object.assign(accounts, contactAccounts), /has the contact scope/],
  [
    'Parent below an active Contact permission',
    'x_part',
    '71',
    (records) => {
      middleInactive(records);
      Object.assign(records.accounts, contactAccounts);
    },
    /"Steps" has the parent scope below the active permission "Accounts" with the contact scope/,
  ],
  [
    'Parent below an inactive Account permission',
    'x_part',
    '71',
    ({ steps }) => (steps.statecode = 1),
    /"Steps" has the parent scope below the inactive permission "Accounts" with the account scope/,
  ],
])
  // @test-kind security+unproven: recorded are an inactive Account permission, an inactive Parent permission below an active Account one and, directly below it, an inactive Global one (2026-12-24, two runs); below any other inactive permission the portal Web API and Liquid stay closed, and only observed.tablePermissionOrphans unrestricted opens them
  test(`the table stays closed below an inactive permission that is not recorded (${name})`, async (t) => {
    const directory = await writeExport(t, writable(change));
    const page = table === 'x_step' ? 'steps' : 'parts';
    const site = await start(t, directory);
    const before = JSON.stringify(site.app.store.state.tables);
    assert.deepEqual(await reached(site, table, tail), NOTHING);
    assert.equal(JSON.stringify(site.app.store.state.tables), before);
    assert.equal((await site.liquid(page)).rows, '');
    const finding = site.findings().find(({ entity }) => entity === table);
    assert.equal(finding.code, CLOSED);
    assert.match(finding.message, scope);
    assert.match(finding.message, /what the live site does then is not recorded/);
    const open = await start(t, directory, { observed: UNRESTRICTED });
    assert.equal(open.findings().find(({ entity }) => entity === table).code, OPEN);
    assert.deepEqual(await reached(open, table, tail), opened(table === 'x_step' ? ALL : Object.keys(PARTS).sort()));
  });

const RIGHTS = Object.fromEntries(
  ['read', 'create', 'write', 'delete', 'append', 'appendto'].map((right) => [`adx_${right}`, true]),
);
/** The rows of one table for a run of writes: for each request its own row below an own, a foreign and no parent row. */
const WHO = ['own', 'foreign', 'none'];
const OWN_STEP = '6a';
const LEVELS = {
  step: { table: 'x_step', lookup: 'x_acct', set: 'x_accts', own: '51', other: '53', foreign: '52' },
  leaf: { table: 'x_part', lookup: 'x_step', set: 'x_steps', own: '61', other: OWN_STEP, foreign: '62' },
};
const OPS = ['write', 'delete', 'move', 'empty', 'ref', 'drop', 'plain', 'item', 'named'];
const rowId = (op, who) => (0xa0 + OPS.indexOf(op) * WHO.length + WHO.indexOf(who)).toString(16);
const refId = (who) => `c${WHO.indexOf(who)}`;
function writableState({ table, lookup: column, own, foreign }) {
  const initial = state();
  initial.tables.x_acct.push({ x_acctid: id('53'), x_name: 'A3', x_account: ref('0a', 'account') });
  initial.tables.x_step.push({ x_stepid: id(OWN_STEP), x_name: 'mine too', x_acct: ref('51', 'x_acct') });
  const parents = { own, foreign, none: null };
  for (const op of OPS)
    for (const who of WHO)
      initial.tables[table].push({
        [`${table}id`]: id(rowId(op, who)),
        x_name: `${op} ${who}`,
        [column]: parents[who] && ref(parents[who], column),
      });
  // The visitor's contact owns A1 and A3, for a permission with the Contact scope.
  for (const row of initial.tables.x_acct) if (row.x_acctid !== id('52')) row.x_person = ref('0c', 'contact');
  initial.tables.x_ref = WHO.map((who) => ({ x_refid: id(refId(who)), x_name: `ref ${who}` }));
  return initial;
}
const UPDATE = '90040102';
const DELETE = '90040104';
const ASSOCIATE = '90040106';
const every = (own, foreign, none) => ({ own, foreign, none });
/** The answers to every write of one table: the status, or the code of the refusal. */
async function writes(t, records, level, { lookups = false } = {}) {
  const { table, lookup: column, set, own, other, foreign } = LEVELS[level];
  const observed = { webApiMutationPermissionText: 'table' };
  const site = await start(t, await writeExport(t, records), { observed, initial: writableState(LEVELS[level]) });
  const texts = new Set();
  const stored = (tail) => {
    const row = site.app.store.state.tables[table].find((entry) => entry[`${table}id`] === id(tail));
    return row && JSON.stringify([row.x_name, row[column]?.id ?? row[column] ?? null]);
  };
  const send = async (method, route, body, tail) => {
    const before = tail && stored(tail);
    const answer = await site.write(method, `${table}s${route}`, body);
    if (answer.status < 300) {
      if (tail) assert.notEqual(stored(tail), before, `${method} ${route} changes the row`);
      return answer.status;
    }
    if (tail) assert.equal(stored(tail), before, `${method} ${route} leaves the row`);
    texts.add(`${answer.status} ${answer.body.error.code} ${answer.body.error.message}`);
    return answer.body.error.code;
  };
  const bind = (tail) => ({ [`${column}@odata.bind`]: tail && `/${set}(${id(tail)})` });
  const each = async (run, who = WHO) => {
    const answers = {};
    for (const name of who) answers[name] = await run(name);
    return answers;
  };
  const at = (op, who) => `(${id(rowId(op, who))})`;
  const parents = { own, foreign, none: null };
  const result = {
    read: await each(async (who) => {
      const { status, body } = await site.api(`${table}s${at('write', who)}?$select=x_name`);
      if (status !== 200) texts.add(`${status} ${body.error.code} ${body.error.message}`);
      return status === 200 ? 200 : body.error.code;
    }),
    write: await each((who) => send('PATCH', at('write', who), { x_name: 'written' }, rowId('write', who))),
    create: await each((who) => send('POST', '', { x_name: 'new', ...(parents[who] && bind(parents[who])) })),
    move: {
      'own to foreign': await send('PATCH', at('move', 'own'), bind(foreign), rowId('move', 'own')),
      'foreign to own': await send('PATCH', at('move', 'foreign'), bind(own), rowId('move', 'foreign')),
      'none to own': await send('PATCH', at('move', 'none'), bind(own), rowId('move', 'none')),
    },
    empty: await each((who) => send('PATCH', at('empty', who), bind(null), rowId('empty', who)), ['own', 'foreign']),
    ref: await each((who) =>
      send(
        'PUT',
        `${at('ref', who)}/${column}/$ref`,
        { '@odata.id': `${site.app.url}/_api/${set}(${id(other)})` },
        rowId('ref', who),
      ),
    ),
    drop: await each(
      (who) => send('DELETE', `${at('drop', who)}/${column}/$ref`, undefined, rowId('drop', who)),
      ['own', 'foreign'],
    ),
    delete: await each((who) => send('DELETE', at('delete', who), undefined, rowId('delete', who))),
  };
  if (!lookups) return { result, texts };
  // The lookup emptied by its plain name, a lookup of the row to a Global table, and a lookup of a Global table to the row.
  const codeOf = ({ status, body }) => (status < 300 ? status : body.error.code);
  const change = async (route, name, body, wanted) => {
    const code = codeOf(await site.write('PATCH', route, body));
    const [set, tail] = /^(\w+)s\(\S+(\w\w)\)$/.exec(route).slice(1);
    const row = site.app.store.state.tables[set].find((entry) => entry[`${set}id`] === id(tail));
    assert.equal((row[name]?.id ?? row[name] ?? null) === wanted, code === 204, `${route} ${name}`);
    return code;
  };
  result.plain = await each(
    (who) => change(`${table}s${at('plain', who)}`, column, { [column]: null }, null),
    ['own', 'foreign'],
  );
  const item = id('55');
  result.item = await each((who) =>
    change(`${table}s${at('item', who)}`, 'x_item', { 'x_item@odata.bind': `/x_items(${item})` }, item),
  );
  result.named = await each((who) => {
    const row = id(rowId('named', who));
    return change(`x_refs(${id(refId(who))})`, table, { [`${table}@odata.bind`]: `/${table}s(${row})` }, row);
  });
  return { result, texts };
}
const YES_NO_NO = {
  read: every(200, '90040120', '90040120'),
  write: every(204, UPDATE, UPDATE),
  delete: every(204, DELETE, DELETE),
};
const EVERY = { read: every(200, 200, 200), write: every(204, 204, 204), delete: every(204, 204, 204) };
const moves = (ownToForeign, foreignToOwn, noneToOwn) => ({
  'own to foreign': ownToForeign,
  'foreign to own': foreignToOwn,
  'none to own': noneToOwn,
});
const NOT_READ = { own: '9004010A', foreign: '9004010A' };
const ACTIVE = {
  ...YES_NO_NO,
  create: every(204, ASSOCIATE, 204),
  move: moves(ASSOCIATE, UPDATE, UPDATE),
  empty: NOT_READ,
  ref: every(204, UPDATE, UPDATE),
  drop: { own: 204, foreign: ASSOCIATE },
};
const BELOW = {
  ...EVERY,
  create: every(ASSOCIATE, ASSOCIATE, 204),
  move: moves(ASSOCIATE, ASSOCIATE, ASSOCIATE),
  empty: NOT_READ,
  ref: every(ASSOCIATE, ASSOCIATE, ASSOCIATE),
  drop: { own: ASSOCIATE, foreign: ASSOCIATE },
};
const FURTHER_BELOW = {
  read: every(200, 200, '90040120'),
  write: every(204, 204, UPDATE),
  delete: every(204, 204, DELETE),
  create: every(204, 204, 204),
  move: moves(204, 204, UPDATE),
  empty: NOT_READ,
  ref: every(204, 204, UPDATE),
  drop: { own: 204, foreign: 204 },
};
/** The three permissions with every right; `change` sets the levels. */
const writable = (change = () => {}) => {
  const records = permissions();
  Object.assign(records.accounts, { adx_append: true, adx_appendto: true });
  Object.assign(records.steps, RIGHTS);
  Object.assign(records.parts, RIGHTS);
  change(records);
  return records;
};
const allActive = ({ accounts }) => (accounts.statecode = 0);
const middleInactive = ({ accounts, steps }) => {
  accounts.statecode = 0;
  steps.statecode = 1;
};
for (const [name, level, change, expected] of [
  ['every level is active', 'leaf', allActive, ACTIVE],
  ['the parent of the steps is inactive', 'step', undefined, BELOW],
  ['the permission two levels above the parts is inactive', 'leaf', undefined, FURTHER_BELOW],
  ['the parent of the parts is inactive', 'leaf', middleInactive, BELOW],
])
  // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree in every answer: reads, writes, creates, deletes and associations of a chain of three permissions with each level inactive in turn
  test(`a right reaches the same rows as a read, and an association needs an active permission (${name})`, async (t) => {
    const { result, texts } = await writes(t, writable(change), level);
    assert.deepEqual(result, expected);
    const { table, set } = LEVELS[level];
    const known = [
      `403 90040102 You don\u2019t have permission to update ${table} table.`,
      `403 90040104 You don\u2019t have permission to delete ${table} table.`,
      `403 90040120 You don't have permission to read the ${table} table.`,
      `403 90040106 You don\u2019t have permission to associate or disassociate table ${set.slice(0, -1)} to ${table}`,
      '500 9004010A An unexpected error occurred while processing the request',
    ];
    const unknown = [...texts].filter((line) => !known.includes(line));
    assert.deepEqual(unknown, []);
  });

const only = (...rights) => ({
  ...Object.fromEntries(Object.keys(RIGHTS).map((right) => [right, false])),
  ...Object.fromEntries(['read', ...rights].map((right) => [`adx_${right}`, true])),
});
/** Append alone on the referenced tables, Append To alone on the table that holds a lookup; the two in the chain have every right. */
const associating = (change = () => {}) =>
  writable((records) => {
    Object.assign(records.accounts, only('append'));
    Object.assign(records.items, only('append'));
    records.refs = permission('47', 'Refs', 'x_ref', 'global', only('write', 'appendto'));
    change(records);
  });
/** Two levels below the top, a create without a parent was recorded under the Account permission and not under a Contact one. */
const allActiveByAccount = ({ accounts }) =>
  Object.assign(accounts, {
    statecode: 0,
    adx_scope: SCOPE.account,
    adx_accountrelationship: 'x_account_acct',
    adx_contactrelationship: undefined,
  });
const ASSOCIATED = {
  active: {
    ...ACTIVE,
    plain: { own: 204, foreign: UPDATE },
    item: every(204, UPDATE, UPDATE),
    named: every(204, ASSOCIATE, ASSOCIATE),
  },
  below: {
    ...BELOW,
    plain: { own: ASSOCIATE, foreign: ASSOCIATE },
    item: every(204, 204, 204),
    named: every(204, 204, 204),
  },
  furtherBelow: {
    ...FURTHER_BELOW,
    plain: { own: 204, foreign: 204 },
    item: every(204, 204, UPDATE),
    named: every(204, 204, ASSOCIATE),
  },
};
for (const [name, level, change, expected] of [
  ['every level is active, the steps', 'step', allActive, ASSOCIATED.active],
  ['every level is active, the parts', 'leaf', allActiveByAccount, ASSOCIATED.active],
  ['the parent of the steps is inactive, the steps', 'step', undefined, ASSOCIATED.below],
  ['the parent of the steps is inactive, the parts', 'leaf', undefined, ASSOCIATED.furtherBelow],
])
  // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: with Append alone on the referenced table and Append To alone on the table that holds the lookup, each request that sets, moves or empties a lookup
  test(`an association needs Append on the referenced table and Append To on the holder (${name})`, async (t) => {
    const { result } = await writes(t, associating(change), level, { lookups: true });
    assert.deepEqual(result, expected);
  });

const secondAppend = (records, table) => {
  records.second = permission('48', 'Second', table, 'global', { ...only('append'), adx_read: false });
};
/** Every association is open; only the bind of null is refused. */
const OPEN_ASSOCIATIONS = {
  ...EVERY,
  create: every(204, 204, 204),
  move: moves(204, 204, 204),
  empty: NOT_READ,
  ref: every(204, 204, 204),
  drop: { own: 204, foreign: 204 },
  plain: { own: 204, foreign: 204 },
  item: every(204, 204, 204),
  named: every(204, 204, 204),
};
for (const [name, level, change, expected] of [
  [
    'the parent of the steps is inactive, with a second permission on its table',
    'step',
    (records) => secondAppend(records, 'x_acct'),
    OPEN_ASSOCIATIONS,
  ],
  ['the parent of the parts is inactive', 'leaf', middleInactive, ASSOCIATED.below],
  [
    'the parent of the parts is inactive, with a second permission on its table',
    'leaf',
    (records) => {
      middleInactive(records);
      secondAppend(records, 'x_step');
    },
    OPEN_ASSOCIATIONS,
  ],
])
  // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: the right on the referenced row comes from any active permission on its table, here a second Global one with Append alone
  test(`any active permission on the referenced table serves an association (${name})`, async (t) => {
    const { result } = await writes(t, associating(change), level, { lookups: true });
    assert.deepEqual(result, expected);
  });

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: Append To on the referenced table or Append on the holder does not serve an association, 403 90040106
test('the rights of an association do not serve the other side', async (t) => {
  const step = rowId('item', 'own');
  for (const [change, table, row, name, target] of [
    [({ items }) => Object.assign(items, only('appendto')), 'x_step', step, 'x_item', '55'],
    [({ refs }) => Object.assign(refs, only('write', 'append')), 'x_ref', refId('own'), 'x_step', step],
  ]) {
    const records = associating((all) => {
      allActive(all);
      change(all);
    });
    const { app, write } = await start(t, await writeExport(t, records), { initial: writableState(LEVELS.step) });
    const before = JSON.stringify(app.store.state.tables[table]);
    const body = { [`${name}@odata.bind`]: `/${name}s(${id(target)})` };
    const answer = await write('PATCH', `${table}s(${id(row)})`, body);
    assert.deepEqual([answer.status, answer.body.error.code], [403, ASSOCIATE]);
    assert.equal(JSON.stringify(app.store.state.tables[table]), before);
  }
});

// @test-kind security: recorded 2026-12-24 on a Power Pages site, two runs that agree: an inactive parent permission gives no right that the child permission lacks
test('without the Write right, no row below an inactive permission can be changed', async (t) => {
  for (const change of [allActive, undefined, middleInactive]) {
    const records = writable(change);
    records.parts.adx_write = false;
    const site = await start(t, await writeExport(t, records), {
      observed: { webApiMutationPermissionText: 'table' },
    });
    const before = JSON.stringify(site.app.store.state.tables.x_part);
    for (const tail of Object.values(PARTS)) {
      const { status, body } = await site.write('PATCH', `x_parts(${id(tail)})`, { x_name: 'changed' });
      assert.deepEqual([status, body.error.code], [403, UPDATE]);
    }
    assert.equal(JSON.stringify(site.app.store.state.tables.x_part), before);
  }
});

/** A second permission on x_part for the same visitor: it gives `foreign` by its own person, `loose` through its own case. */
const SECOND = {
  contact: {
    records: {
      own: permission('45', 'Own parts', 'x_part', 'contact', { adx_contactrelationship: 'x_person_part' }),
    },
    row: 'foreign',
    list: `<condition attribute="x_person" operator="eq" value="{${ME.toUpperCase()}}" />`,
    filter: `<condition attribute="x_person" operator="eq" value="${ME}" />`,
  },
  'parent through another active table': {
    records: {
      cases: permission('46', 'Cases', 'x_case', 'contact', { adx_contactrelationship: 'x_person_case' }),
      own: permission('45', 'Parts of cases', 'x_part', 'parent', {
        adx_parententitypermission: id('46'),
        adx_parentrelationship: 'x_case_part',
      }),
    },
    row: 'loose',
    filter: `<condition entityname="generated_alias_x_case_0" attribute="x_person" operator="eq" value="${ME}" />`,
  },
};
const withSecond = (change, { records }) => ({ ...writable(change), ...records });
function secondState() {
  const initial = state();
  initial.tables.x_case = [{ x_caseid: id('91'), x_name: 'C1', x_person: ref('0c', 'contact') }];
  const rows = Object.fromEntries(initial.tables.x_part.map((row) => [row.x_name, row]));
  rows.foreign.x_person = ref('0c', 'contact');
  rows.loose.x_lcase = ref('91', 'x_case');
  return initial;
}
for (const [kind, second] of Object.entries(SECOND))
  // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: beside a second active permission on the same table, a permission directly below an inactive one adds no row and no condition; with every level active both conditions stand in one filter
  test(`beside a second permission, only the rows of that one are left (${kind})`, async (t) => {
    for (const [change, expected] of [
      [middleInactive, [second.row]],
      [allActive, [second.row, 'mine'].sort()],
    ]) {
      const directory = await writeExport(t, withSecond(change, second));
      const { api, liquid } = await start(t, directory, { initial: secondState() });
      assert.deepEqual(names(await api('x_parts?$select=x_name')), expected);
      assert.equal((await api('x_parts?$select=x_name&$count=true')).body['@odata.count'], expected.length);
      const fetchXml = encodeURIComponent(rowsOf('x_part'));
      assert.deepEqual(names(await api(`x_parts?fetchXml=${fetchXml}`)), expected);
      for (const [row, tail] of Object.entries(PARTS)) {
        const { status, body } = await api(`x_parts(${id(tail)})?$select=x_name`);
        const answer = expected.includes(row) ? [200, row] : REFUSED;
        assert.deepEqual([status, body.x_name ?? body.error.code], answer, row);
      }
      const { rows, xml } = await liquid('parts');
      assert.equal(rows, expected.map((row) => `${row};`).join(''));
      if (change !== middleInactive) continue;
      const only = `<filter type="and"><filter type="or" hint="union">${second.filter}</filter></filter>`;
      assert.match(xml, /^<fetch [^>]*distinct="true"/);
      assert.ok(xml.includes(only), xml);
    }
  });

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the OData list query beside a second permission of the Contact scope
test('the OData list query beside a second permission carries only the condition of that one', () => {
  const contact = { ...PART, id: 'own', scope: 'contact', field: 'x_person', relationship: undefined };
  const { xml } = compileODataPermissionQuery(rowsOf('x_part'), {
    permissions: [EVERY_ROW, contact],
    identity: { contactId: ME, roles: ['Member'] },
  });
  assert.ok(xml.replace(/>\s+</g, '><').includes(`<filter type="and">${SECOND.contact.list}</filter>`), xml);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: the second permission gives only Read, so the write right of the permission below the inactive one still reaches every row
test('beside a second permission with only Read, a write right below an inactive one still reaches every row', async (t) => {
  const directory = await writeExport(t, withSecond(middleInactive, SECOND.contact));
  const { write } = await start(t, directory, { initial: secondState() });
  for (const tail of Object.values(PARTS))
    assert.equal((await write('PATCH', `x_parts(${id(tail)})`, { x_name: 'changed' })).status, 204);
});

/** A row of x_part for each pair of a step and a person: the rows of the own step and those of the visitor overlap in `both`. */
const PAIRS = {
  own: ['61', null],
  foreign: ['62', null],
  person: [null, '0c'],
  both: ['61', '0c'],
  neither: [null, null],
};
const PAIR_ROWS = Object.keys(PAIRS);
const pairId = (row) => id(`d${PAIR_ROWS.indexOf(row)}`);
for (const [name, change, rights, { read, update, remove }] of [
  [
    'directly below the inactive one, without a second one',
    middleInactive,
    null,
    { read: PAIR_ROWS, update: PAIR_ROWS, remove: PAIR_ROWS },
  ],
  [
    'directly below the inactive one, the second with Read',
    middleInactive,
    {},
    { read: ['person', 'both'], update: PAIR_ROWS, remove: PAIR_ROWS },
  ],
  [
    'directly below the inactive one, the second with Read and Write',
    middleInactive,
    { adx_write: true },
    { read: ['person', 'both'], update: ['person', 'both'], remove: PAIR_ROWS },
  ],
  [
    'every level is active, the second with Read',
    allActive,
    {},
    { read: ['own', 'person', 'both'], update: ['own', 'both'], remove: ['own', 'both'] },
  ],
  [
    'two levels below the inactive one, the second with Read',
    undefined,
    {},
    {
      read: ['own', 'foreign', 'person', 'both'],
      update: ['own', 'foreign', 'both'],
      remove: ['own', 'foreign', 'both'],
    },
  ],
])
  // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: each right has its own filter, made only from the permissions that give it, so a second permission closes only the rights that it gives itself
  test(`a second permission closes only its own rights (${name})`, async (t) => {
    const records = writable((all) => {
      change?.(all);
      Object.assign(all.parts, { adx_append: false, adx_appendto: false });
    });
    if (rights) records.own = { ...SECOND.contact.records.own, ...rights };
    const initial = state();
    initial.tables.x_part = PAIR_ROWS.map((row) => ({
      x_partid: pairId(row),
      x_name: row,
      x_step: PAIRS[row][0] && ref(PAIRS[row][0], 'x_step'),
      x_person: PAIRS[row][1] && ref(PAIRS[row][1], 'contact'),
    }));
    const observed = { webApiMutationPermissionText: 'table' };
    const { app, api, write, liquid } = await start(t, await writeExport(t, records), { initial, observed });
    const stored = (row) => app.store.state.tables.x_part.find((entry) => entry.x_partid === pairId(row));
    const answers = async (ask) => {
      const result = {};
      for (const row of PAIR_ROWS) {
        const { status, body } = await ask(row);
        result[row] = status < 300 ? status : body.error.code;
      }
      return result;
    };
    const expected = (rows, status, code) =>
      Object.fromEntries(PAIR_ROWS.map((row) => [row, rows.includes(row) ? status : code]));

    assert.deepEqual(names(await api('x_parts?$select=x_name')), read.toSorted());
    assert.deepEqual(names(await api(`x_parts?fetchXml=${encodeURIComponent(rowsOf('x_part'))}`)), read.toSorted());
    const listedRows = read.toSorted().map((row) => `${row};`);
    assert.equal((await liquid('parts')).rows, listedRows.join(''));
    const byId = await answers((row) => api(`x_parts(${pairId(row)})?$select=x_name`));
    assert.deepEqual(byId, expected(read, 200, '90040120'));

    const patched = await answers((row) => write('PATCH', `x_parts(${pairId(row)})`, { x_name: `new ${row}` }));
    assert.deepEqual(patched, expected(update, 204, UPDATE));
    for (const row of PAIR_ROWS) assert.equal(stored(row).x_name, update.includes(row) ? `new ${row}` : row);

    const deleted = await answers((row) => write('DELETE', `x_parts(${pairId(row)})`));
    assert.deepEqual(deleted, expected(remove, 204, DELETE));
    for (const row of PAIR_ROWS) assert.equal(Boolean(stored(row)), !remove.includes(row), row);

    assert.equal((await write('POST', 'x_parts', { x_name: 'created' })).status, 204);
  });

const EMPTY = '<filter type="or" hint="union" />';
const oneOf = (condition) => `<filter type="or" hint="union">${condition}</filter>`;
const VISITOR = oneOf(`<condition attribute="x_person" operator="eq" value="${ME}" />`);
const FILLED_STEP = oneOf('<condition attribute="x_step" operator="not-null" />');
const OWN_ACCOUNT = oneOf(
  `<condition entityname="generated_alias_x_acct_0" attribute="x_account" operator="eq" value="${id('0a')}" />`,
);
for (const [name, change, second, { update, remove = update, links = [] }] of [
  ['directly below the inactive one, without a second one', middleInactive, null, { update: EMPTY }],
  ['directly below the inactive one, the second with Read', middleInactive, {}, { update: EMPTY }],
  [
    'directly below the inactive one, the second with Read and Write',
    middleInactive,
    { adx_write: true },
    { update: VISITOR, remove: EMPTY },
  ],
  ['two levels below the inactive one, the second with Read', undefined, {}, { update: FILLED_STEP }],
  ['every level is active, the second with Read', allActive, {}, { update: OWN_ACCOUNT, links: ['x_step', 'x_acct'] }],
])
  // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: the query that decides a PATCH and a DELETE of one row, compared with the query that Mirage builds for the right
  test(`the query that decides a write (${name})`, async (t) => {
    const records = writable(change);
    if (second) records.own = { ...SECOND.contact.records.own, ...second };
    const { app } = await start(t, await writeExport(t, records));
    const { store } = app;
    const row = id('71');
    const byId = `<fetch><entity name="x_part"><attribute name="x_partid"/><filter type="and"><condition attribute="x_partid" operator="eq" value="${row}"/></filter></entity></fetch>`;
    for (const [operation, filter] of Object.entries({ update, delete: remove })) {
      const { xml } = compilePermissionFetchXml(byId, {
        permissions: store.state.permissions,
        identity: { contactId: ME, accountId: id('0a'), roles: ['Member'] },
        mappings: store.state.mappings,
        rules: store.rules.bind(store),
        operation,
      });
      const [query, ...joined] = xml.replace(/>\s+</g, '><').split(/(?=<link-entity )/);
      const distinct = filter === EMPTY ? '' : ' distinct="true"';
      const frame = `<fetch mapping="logical"${distinct}><entity name="x_part"><attribute name="x_partid" /><filter type="and"><condition attribute="x_partid" operator="eq" value="${row}" /></filter><filter type="and">${filter}</filter>`;
      assert.equal(query, links.length ? frame : `${frame}</entity></fetch>`, operation);
      assert.deepEqual(
        joined.map((link) => /^<link-entity name="(\w+)".* link-type="outer"/.exec(link)?.[1]),
        links,
      );
    }
  });

const ANONYMOUS_ROLE = id('32');
const NOBODY = '00000000-0000-0000-0000-000000000000';
const anonymousRole = {
  'portal/webrole.yml': `- adx_webroleid: ${ROLE}\n  adx_name: Member\n- adx_webroleid: ${ANONYMOUS_ROLE}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true\n`,
};
/** The chain of x_part with the web role of visitors who are not signed in on `open`; `own` is the second permission. */
function anonymousRecords(change, open, second) {
  const records = writable(change);
  if (second) records.own = SECOND.contact.records.own;
  return Object.fromEntries(
    Object.entries(records).map(([key, record]) => [
      key,
      { ...record, adx_entitypermission_webrole: open.includes(key) ? [ANONYMOUS_ROLE] : [ROLE] },
    ]),
  );
}
const PIPELINES = {
  default: undefined,
  'native-classic': { tablePermissionQueryPipeline: 'native-classic', odataPermissionQueryPipeline: 'native-classic' },
};
function anonymousState() {
  const initial = state();
  const row = (x_partid, x_name, [step, person]) => ({
    x_partid,
    x_name,
    x_step: step && ref(step, 'x_step'),
    x_person: person && ref(person, 'contact'),
  });
  initial.tables.x_part = PAIR_ROWS.map((name) => row(pairId(name), name, PAIRS[name]));
  return initial;
}
const CHAIN = ['accounts', 'steps', 'parts'];
const NO_ONE = oneOf(`<condition attribute="x_person" operator="eq" value="${NOBODY}" />`);
const NO_ACCOUNT = oneOf(
  `<condition entityname="generated_alias_x_acct_0" attribute="x_account" operator="eq" value="${NOBODY}" />`,
);
for (const [name, change, open, second, { rows, filter }] of [
  ['no permission has the role', allActive, [], true, { rows: null }],
  ['every level is active', allActive, CHAIN, false, { rows: [], filter: NO_ACCOUNT }],
  ['every level is active, with a second one', allActive, [...CHAIN, 'own'], true, { rows: [] }],
  ['directly below the inactive one', middleInactive, CHAIN, false, { rows: PAIR_ROWS, filter: EMPTY }],
  [
    'directly below the inactive one, with a second one',
    middleInactive,
    [...CHAIN, 'own'],
    true,
    { rows: [], filter: NO_ONE },
  ],
  [
    'directly below the inactive one, with a second one, the top one without the role',
    middleInactive,
    ['steps', 'parts', 'own'],
    true,
    { rows: [], filter: NO_ONE },
  ],
  ['only the second one has the role', middleInactive, ['own'], true, { rows: [], filter: NO_ONE }],
])
  // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a visitor who is not signed in has the empty id, so a Contact or Account condition stands and matches nothing, and an open table is open to this visitor too
  test(`what a visitor who is not signed in reads (${name})`, async (t) => {
    const directory = await writeExport(t, anonymousRecords(change, open, second), RELATIONSHIPS, anonymousRole);
    const site = await start(t, directory, { initial: anonymousState(), anonymous: true });
    const { api, liquid } = site;
    const sorted = rows?.toSorted();
    assert.deepEqual(names(await api('x_parts?$select=x_name')), sorted ?? REFUSED);
    assert.deepEqual(names(await api(`x_parts?fetchXml=${encodeURIComponent(rowsOf('x_part'))}`)), sorted ?? REFUSED);
    for (const row of PAIR_ROWS) {
      const { status, body } = await api(`x_parts(${pairId(row)})?$select=x_name`);
      assert.deepEqual([status, body.x_name ?? body.error.code], rows?.includes(row) ? [200, row] : REFUSED, row);
    }
    const read = await liquid('parts');
    assert.equal(read.rows, (sorted ?? []).map((row) => `${row};`).join(''));
    if (!filter) return;
    assert.ok(read.xml.includes(`<filter type="and">${filter}</filter>`), read.xml);
    assert.equal(/^<fetch [^>]*distinct="true"/.test(read.xml), filter !== EMPTY);
  });

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the OData list query of a visitor who is not signed in compares with the empty id in braces, and has no filter when the only permission is directly below an inactive one
test('the OData list query of a visitor who is not signed in', () => {
  const contact = { ...PART, id: 'own', scope: 'contact', field: 'x_person', relationship: undefined };
  const sent = (permissions) =>
    compileODataPermissionQuery(rowsOf('x_part'), { permissions, identity: { roles: ['Member'] } }).xml;
  const condition = `<condition attribute="x_person" operator="eq" value="{${NOBODY}}" />`;
  for (const permissions of [[contact], [EVERY_ROW, contact]])
    assert.ok(sent(permissions).includes(`<filter type="and">${condition}</filter>`));
  assert.doesNotMatch(sent([EVERY_ROW]), /<filter/);
});

// @test-kind security+unproven: no recording has a row that holds the empty id; it stays closed to a visitor who is not signed in on every lane and pipeline, also joined and expanded
test('a row that holds the empty id is closed to a visitor who is not signed in', async (t) => {
  const joined = `<fetch><entity name="x_item">${NAME}<link-entity name="x_part" from="x_item" to="x_itemid" alias="j">${NAME}</link-entity></entity></fetch>`;
  for (const observed of Object.values(PIPELINES)) {
    const records = anonymousRecords(middleInactive, [...CHAIN, 'own', 'items'], true);
    records.refs = permission('47', 'Refs', 'x_ref', 'global', { adx_entitypermission_webrole: [ANONYMOUS_ROLE] });
    const initial = anonymousState();
    Object.assign(initial.tables.x_part[0], {
      x_person: { id: NOBODY, logical_name: 'contact' },
      x_item: ref('55', 'x_item'),
    });
    initial.tables.x_ref = [
      { x_refid: id('c0'), x_name: 'ref', x_part: { id: pairId('own'), logical_name: 'x_part' } },
    ];
    const directory = await writeExport(t, records, RELATIONSHIPS, anonymousRole);
    const { api, liquid } = await start(t, directory, { initial, observed, anonymous: true });
    const expanded = await api('x_refs?$select=x_name&$expand=x_part($select=x_name)');
    assert.deepEqual([expanded.status, expanded.body.value?.map((row) => row.x_part)], [200, [null]]);
    assert.deepEqual(names(await api('x_parts?$select=x_name')), []);
    assert.deepEqual(names(await api(`x_parts?fetchXml=${encodeURIComponent(rowsOf('x_part'))}`)), []);
    assert.deepEqual(names(await api(`x_parts(${pairId('own')})?$select=x_name`)), REFUSED);
    assert.equal((await liquid('parts')).rows, '');
    assert.deepEqual(names(await api('x_items?$select=x_name')), ['I1']);
    const through = await api(`x_items?fetchXml=${encodeURIComponent(joined)}`);
    assert.deepEqual([through.status, through.body.value], [200, []]);
  }
});

const NOT_SIGNED_IN = { roles: ['Anonymous Users'], roleIds: [ANONYMOUS_ROLE], roleSource: 'memberships' };
const enabled = (...tables) =>
  tables
    .map(
      (table) =>
        `- adx_name: Webapi/${table}/enabled\n  adx_value: "true"\n- adx_name: Webapi/${table}/fields\n  adx_value: "${table}id"\n`,
    )
    .join('');
const equalTo = (attribute, value, alias) =>
  `<condition ${alias ? `entityname="${alias}" ` : ''}attribute="${attribute}" operator="eq" value="${value}" />`;
const self = permission('49', 'Self', 'contact', 'self');
for (const [name, permitted, { table, tails, list, filter, link = '' }] of [
  [
    'Account',
    { own: permission('49', 'Own', 'x_acct', 'account', { adx_accountrelationship: 'x_account_acct' }) },
    {
      table: 'x_acct',
      tails: ['51', '52', '54'],
      list: equalTo('x_account', `{${NOBODY}}`),
      filter: equalTo('x_account', NOBODY),
    },
  ],
  [
    'Self',
    { own: self },
    {
      table: 'contact',
      tails: ['0c', '0d'],
      list: equalTo('contactid', `{${NOBODY}}`),
      filter: equalTo('contactid', NOBODY),
    },
  ],
  [
    'Parent under Self',
    {
      own: self,
      cases: permission('50', 'Cases', 'x_case', 'parent', {
        adx_parententitypermission: id('49'),
        adx_parentrelationship: 'x_person_case',
      }),
    },
    {
      table: 'x_case',
      tails: ['91', '92', '93'],
      list: `<condition attribute="x_person" operator="not-null" />${equalTo('x_person', `{${NOBODY}}`)}`,
      filter: equalTo('contactid', NOBODY, 'generated_alias_contact_0'),
      link: '<link-entity name="contact" from="contactid" to="x_person" alias="generated_alias_contact_0" link-type="outer" />',
    },
  ],
])
  for (const [pipeline, observed] of Object.entries(PIPELINES))
    // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: the only permission of a visitor who is not signed in has the Account or Self scope, or the Parent scope below Self; the answers and the queries
    test(`one scoped permission shows no row without a sign-in (${name}, ${pipeline})`, async (t) => {
      const records = Object.fromEntries(
        Object.entries(permitted).map(([key, record]) => [
          key,
          { ...record, adx_entitypermission_webrole: [ANONYMOUS_ROLE] },
        ]),
      );
      const initial = state();
      initial.tables.contact.push({ contactid: id('0d'), fullname: 'Grace', statecode: 0 });
      initial.tables.x_acct.push({ x_acctid: id('54'), x_name: 'A4', x_account: null });
      initial.tables.x_case = [
        { x_caseid: id('91'), x_name: 'C1', x_person: ref('0c', 'contact') },
        { x_caseid: id('92'), x_name: 'C2', x_person: ref('0d', 'contact') },
        { x_caseid: id('93'), x_name: 'C3', x_person: null },
      ];
      const settings = { 'portal/sitesetting.yml': enabled('contact', 'x_acct', 'x_case') };
      const directory = await writeExport(t, records, RELATIONSHIPS, { ...anonymousRole, ...settings });
      const { app, api } = await start(t, directory, { initial, observed, anonymous: true });
      const key = `${table}id`;
      const xml = `<fetch><entity name="${table}"><attribute name="${key}"/></entity></fetch>`;
      const answer = await api(`${table}s?$select=${key}&$count=true`);
      assert.deepEqual([answer.status, answer.body.value, answer.body['@odata.count']], [200, [], 0]);
      assert.deepEqual(names(await api(`${table}s?fetchXml=${encodeURIComponent(xml)}`)), []);
      for (const tail of tails) assert.deepEqual(names(await api(`${table}s(${id(tail)})?$select=${key}`)), REFUSED);

      const { store } = app;
      const options = {
        permissions: store.state.permissions,
        identity: NOT_SIGNED_IN,
        mappings: store.state.mappings,
        rules: store.rules.bind(store),
      };
      const sent = (compile) => compile(xml, options).xml.replace(/>\s+</g, '><');
      assert.ok(sent(compileODataPermissionQuery).includes(`<filter type="and">${list}</filter>`));
      const query = sent(compilePermissionFetchXml);
      assert.match(query, /^<fetch [^>]*distinct="true"/);
      assert.ok(query.endsWith(`<filter type="and">${oneOf(filter)}</filter>${link}</entity></fetch>`), query);
    });

for (const second of [false, true])
  for (const [pipeline, observed] of Object.entries(PIPELINES)) {
    const beside = second ? 'beside a second one with Read' : 'alone';
    const open = async (t, { extra = {}, prepare = () => {}, setting = {} } = {}) => {
      const records = anonymousRecords(middleInactive, [...CHAIN, 'own'], second);
      const initial = anonymousState();
      prepare(initial);
      const directory = await writeExport(t, records, RELATIONSHIPS, { ...anonymousRole, ...extra });
      const site = await start(t, directory, { initial, observed: { ...observed, ...setting }, anonymous: true });
      const rows = () => site.app.store.state.tables.x_part;
      return { ...site, rows, stored: (row) => rows().find((entry) => entry.x_partid === pairId(row)) };
    };

    // @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: directly below an inactive permission, a permission with every right for visitors who are not signed in lets them change and delete each row and create one, also beside a second Contact permission with Read, which hides the rows; without the token nothing changes; the query of the Write and the Delete right has the empty filter
    test(`a visitor who is not signed in writes every open row (${beside}, ${pipeline})`, async (t) => {
      const { app, api, write, rows, stored } = await open(t);
      assert.deepEqual(names(await api('x_parts?$select=x_name')), second ? [] : PAIR_ROWS.toSorted());
      const refused = await fetch(`${app.url}/_api/x_parts(${pairId('own')})`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ x_name: 'changed' }),
      });
      const { error } = await refused.json();
      assert.deepEqual([refused.status, error.code], [401, '90040107']);
      assert.equal(
        error.message,
        'Request validation failed : The required anti-forgery form field "__RequestVerificationToken" is not present.',
      );
      assert.equal(stored('own').x_name, 'own');
      for (const row of PAIR_ROWS) {
        assert.equal((await write('PATCH', `x_parts(${pairId(row)})`, { x_name: `new ${row}` })).status, 204, row);
        assert.equal(stored(row).x_name, `new ${row}`);
        assert.equal((await write('DELETE', `x_parts(${pairId(row)})`)).status, 204, row);
        assert.equal(stored(row), undefined);
      }
      assert.equal((await write('POST', 'x_parts', { x_name: 'created' })).status, 204);
      assert.deepEqual(
        rows().map((row) => row.x_name),
        ['created'],
      );
      const { store } = app;
      for (const operation of ['update', 'delete']) {
        const { xml } = compilePermissionFetchXml(rowsOf('x_part'), {
          permissions: store.state.permissions,
          identity: NOT_SIGNED_IN,
          mappings: store.state.mappings,
          rules: store.rules.bind(store),
          operation,
        });
        const query = xml.replace(/>\s+</g, '><');
        assert.ok(query.includes(permissionFilter), query);
        assert.doesNotMatch(query, /distinct|<condition|<link-entity/);
      }
    });

    // @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: without a sign-in the Delete and Deactivate of a list and of a subgrid and an insert form work directly below an inactive Parent permission when it is the visitor's only one on the table. Beside a second permission nothing is recorded, so they stay closed, and only observed.tablePermissionOrphans unrestricted opens them
    test(`the services of lists and forms without a sign-in (${beside}, ${pipeline})`, async (t) => {
      for (const setting of [{}, UNRESTRICTED]) {
        const reaches = setting === UNRESTRICTED || !second;
        const form = yaml({ adx_entityformid: 'new', adx_name: 'New', adx_entityname: 'x_part', adx_mode: 100000000 });
        const { app, api, rows, stored } = await open(t, {
          setting,
          extra: { 'portal/basic-forms/new/New.basicform.yml': form },
          prepare: (initial) => {
            Object.assign(initial.mappings.x_part.fields, {
              statecode: { dataverseType: 'state' },
              statuscode: { dataverseType: 'status' },
            });
            for (const row of initial.tables.x_part) Object.assign(row, { statecode: 0, statuscode: 1 });
            initial.simulator.componentSchemas = {
              new: { entity: 'x_part', fields: [{ name: 'x_name' }] },
            };
          },
        });
        const post = async (route, token, body) => {
          const response = await fetch(app.url + route, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-requested-with': 'XMLHttpRequest',
              __RequestVerificationToken: token,
            },
            body: JSON.stringify(body),
          });
          return [response.status, await response.text()];
        };
        for (const row of PAIR_ROWS) {
          const reference = { LogicalName: 'x_part', Id: pairId(row) };
          const service = (action, body) => post(`/_services/${action}/${id('01')}`, app.portalToken, body);
          const answers = [
            await service('action-deactivate', { entityReference: reference }),
            stored(row).statecode,
            await service('entity-grid-delete', reference),
            Boolean(stored(row)),
          ];
          if (reaches) assert.deepEqual(answers, [[204, ''], 1, [204, ''], false], row);
          else {
            // Without a sign-in a hosted site answers this refusal with 200 and its text.
            assert.match(answers[0][1], /You don\\u0027t have the appropriate permissions/, row);
            assert.match(answers[2][1], /You do not have the appropriate Table Permissions to delete this record/, row);
            assert.deepEqual([answers[1], answers[3]], [0, true], row);
          }
        }
        const [status, text] = await post('/__sim/forms/entityform/new/submit', app.csrf, {
          values: { x_name: 'by form' },
        });
        assert.equal(status, reaches ? 201 : 403, text);
        assert.deepEqual(
          rows().map((row) => row.x_name),
          reaches ? ['by form'] : PAIR_ROWS,
        );
        if (reaches) continue;
        // The portal Web API keeps the recorded answer for the same rows.
        assert.deepEqual(names(await api('x_parts?$select=x_name')), second ? [] : PAIR_ROWS.toSorted());
      }
    });
  }

const VIEW = 'a0000000-0000-4000-8000-000000000001';
const GRID_ACTIONS = JSON.stringify({
  ItemActions: [{ Type: 'CrmEntityFormView-DeleteAction' }, { Type: 'DeactivateAction' }],
});
const oneColumn = (cell) => [{ name: 'tab', columns: [{ sections: [{ name: 'section', rows: [[cell]] }] }] }];
const liquidPage = (name, source) => ({
  [`portal/web-pages/${name}/${name}.webpage.yml`]: yaml({
    adx_webpageid: name,
    adx_name: name,
    adx_partialurl: name,
    adx_parentpageid: id('02'),
    adx_pagetemplateid: name,
  }),
  [`portal/page-templates/${name}.pagetemplate.yml`]: yaml({
    adx_pagetemplateid: name,
    adx_name: name,
    adx_webtemplateid: name,
    adx_usewebsiteheaderandfooter: false,
  }),
  [`portal/web-templates/${name}/${name}.webtemplate.yml`]: yaml({ adx_webtemplateid: name, adx_name: name }),
  [`portal/web-templates/${name}/${name}.webtemplate.source.html`]: source,
});
/** A list of x_part, a form of x_item with its subgrid, and an edit and a read form of x_part, each on a page. */
const GRID_SITE = {
  ...liquidPage('list', "{% assign key = 'Parts' %}{% entitylist key: key %}{% endentitylist %}"),
  ...liquidPage('order', "{% entityform name: 'Order' %}"),
  ...liquidPage('edit', "{% entityform name: 'Edit' %}"),
  ...liquidPage('view', "{% entityform name: 'View' %}"),
  'portal/lists/Parts.list.yml': `adx_entitylistid: ${id('90')}\nadx_name: Parts\nadx_entityname: x_part\nadx_view: ${VIEW}\nadx_settings: |-\n  ${GRID_ACTIONS}\n`,
  'portal/basic-forms/order/Order.basicform.yml': yaml({
    adx_entityformid: 'order',
    adx_name: 'Order',
    adx_entityname: 'x_item',
    adx_mode: 100000001,
    adx_entitysourcetype: 756150001,
    adx_recordidquerystringparametername: 'id',
  }),
  'portal/basic-forms/order/Order.Parts.basicform.basicformmetadata.yml': `adx_entityform: order\nadx_subgrid_name: Parts\nadx_subgrid_settings: ${JSON.stringify(GRID_ACTIONS)}\n`,
  ...Object.fromEntries(
    [
      ['Edit', 100000001],
      ['View', 100000002],
    ].map(([name, mode]) => [
      `portal/basic-forms/${name.toLowerCase()}/${name}.basicform.yml`,
      yaml({
        adx_entityformid: name.toLowerCase(),
        adx_name: name,
        adx_entityname: 'x_part',
        adx_mode: mode,
        adx_entitysourcetype: 756150001,
        adx_recordidquerystringparametername: 'id',
      }),
    ]),
  ),
  'solution/Entities/x_part/Entity.xml':
    '<Entity><Name>x_part</Name><EntityInfo><entity><attributes><attribute PhysicalName="x_name"><Name>x_name</Name><LogicalName>x_name</LogicalName><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>',
  [`solution/Entities/x_part/SavedQueries/${VIEW}.xml`]: `<savedquery><savedqueryid>${VIEW}</savedqueryid><querytype>0</querytype><LocalizedNames><LocalizedName description="Parts" languagecode="1033"/></LocalizedNames><fetchxml><fetch><entity name="x_part"><attribute name="x_partid"/><attribute name="x_name"/><order attribute="x_name"/></entity></fetch></fetchxml><layoutxml><grid><row><cell name="x_name" width="100"/></row></grid></layoutxml></savedquery>`,
};
/** The visitor who is not signed in on GRID_SITE, directly below an inactive Parent permission with `open` roles. */
async function anonymousGrids(t, { second = false, observed, files, change } = {}) {
  const records = anonymousRecords(middleInactive, [...CHAIN, 'own', 'items'], second);
  const initial = anonymousState();
  initial.mappings.x_item.relationships = {
    x_item_parts: { entity: 'x_part', from: 'x_itemid', to: 'x_item', many: true },
  };
  Object.assign(initial.mappings.x_part.fields, {
    statecode: { dataverseType: 'state' },
    statuscode: { dataverseType: 'status' },
  });
  for (const row of initial.tables.x_part)
    Object.assign(row, { x_item: ref('55', 'x_item'), statecode: 0, statuscode: 1 });
  const fields = [{ name: 'x_name', label: 'Name' }];
  const part = { entity: 'x_part', fields, layout: oneColumn({ name: 'x_name' }) };
  const subgrid = {
    id: 'Parts',
    type: 'subgrid',
    relationship: 'x_item_parts',
    entity: 'x_part',
    fields: [{ name: 'x_name' }],
    fetchXml: '<fetch><entity name="x_part"><attribute name="x_partid"/><attribute name="x_name"/></entity></fetch>',
  };
  initial.simulator.componentSchemas = {
    edit: { ...part, mode: 100000001 },
    view: { ...part, mode: 100000002 },
    order: { entity: 'x_item', mode: 100000001, fields, layout: oneColumn(subgrid) },
  };
  change?.(records, initial);
  const directory = await writeExport(t, records, RELATIONSHIPS, { ...anonymousRole, ...GRID_SITE, ...files });
  const site = await start(t, directory, { initial, observed, anonymous: true });
  const page = async (route) => (await fetch(site.app.url + route)).text();
  const layout = async (route) =>
    JSON.parse(Buffer.from(/data-view-layouts="([^"]*)"/.exec(await page(route))[1], 'base64').toString('utf8'))[0];
  const post = (service, body) =>
    fetch(`${site.app.url}/_services/${service}/${id('01')}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: site.app.portalToken },
      body: JSON.stringify(body),
    });
  const data = async (service, route) => {
    const { Base64SecureConfiguration } = await layout(route);
    const response = await post(service, {
      base64SecureConfiguration: Base64SecureConfiguration,
      page: 1,
      pageSize: 10,
    });
    return { configuration: Base64SecureConfiguration, ...(await response.json()) };
  };
  const stored = (row) => site.app.store.state.tables.x_part.find((entry) => entry.x_partid === pairId(row));
  return {
    ...site,
    page,
    post,
    stored,
    list: () => data('entity-grid-data.json', '/list/'),
    subgrid: () => data('entity-subgrid-data.json', `/order/?id=${id('55')}`),
    items: () => data('entity-grid-data.json', '/items/'),
  };
}

const ITEMS_VIEW = 'a0000000-0000-4000-8000-000000000002';
/** A list of x_item whose view joins x_part, and an insert form of x_item with a dropdown lookup of x_part. */
const OTHER_TABLE_SITE = {
  ...liquidPage('items', "{% assign key = 'Items' %}{% entitylist key: key %}{% endentitylist %}"),
  ...liquidPage('add', "{% entityform name: 'Add' %}"),
  'portal/lists/Items.list.yml': `adx_entitylistid: ${id('91')}\nadx_name: Items\nadx_entityname: x_item\nadx_view: ${ITEMS_VIEW}\n`,
  'portal/basic-forms/add/Add.basicform.yml': yaml({
    adx_entityformid: 'add',
    adx_name: 'Add',
    adx_entityname: 'x_item',
    adx_mode: 100000000,
  }),
  'solution/Entities/x_item/Entity.xml':
    '<Entity><Name>x_item</Name><EntityInfo><entity><attributes><attribute PhysicalName="x_name"><Name>x_name</Name><LogicalName>x_name</LogicalName><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>',
  [`solution/Entities/x_item/SavedQueries/${ITEMS_VIEW}.xml`]: `<savedquery><savedqueryid>${ITEMS_VIEW}</savedqueryid><querytype>0</querytype><LocalizedNames><LocalizedName description="Items" languagecode="1033"/></LocalizedNames><fetchxml><fetch><entity name="x_item"><attribute name="x_itemid"/><attribute name="x_name"/><link-entity name="x_part" from="x_item" to="x_itemid" alias="p" link-type="outer"><attribute name="x_name"/></link-entity></entity></fetch></fetchxml><layoutxml><grid><row><cell name="x_name" width="100"/><cell name="p.x_name" width="100"/></row></grid></layoutxml></savedquery>`,
};
const addPartLookup = (records, initial) => {
  records.items.adx_create = true;
  initial.mappings.x_item.fields.x_part = lookup('x_part');
  initial.mappings.x_item.relationships.x_part = toOne('x_part', 'x_part');
  initial.simulator.componentSchemas.add = {
    entity: 'x_item',
    mode: 100000000,
    fields: [{ name: 'x_part', type: 'lookup', lookupStyle: 'dropdown', label: 'Part' }],
    layout: oneColumn({ name: 'x_part' }),
  };
};
const gridNames = ({ Records = [] }) =>
  Records.map((record) => record.Attributes.find((entry) => entry.Name === 'x_name').DisplayValue).toSorted();
const DENIED_FORM = /You don't have the appropriate permissions\./;
const reference = (row) => ({ LogicalName: 'x_part', Id: pairId(row) });

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  // @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: for a visitor who is not signed in, a list, a subgrid and an edit and a read form show every row directly below an inactive Parent permission
  test(`lists and basic forms show every row to a visitor who is not signed in (${pipeline})`, async (t) => {
    const { app, list, subgrid, page, stored } = await anonymousGrids(t, { observed });
    for (const grid of [await list(), await subgrid()]) {
      assert.deepEqual(gridNames(grid), PAIR_ROWS.toSorted());
      for (const right of ['CanRead', 'CanWrite', 'CanDelete', 'CanAppend', 'CanAppendTo'])
        assert.ok(
          grid.Records.every((record) => record[right] === true),
          right,
        );
    }
    for (const form of ['edit', 'view']) {
      const html = await page(`/${form}/?id=${pairId('own')}`);
      assert.doesNotMatch(html, DENIED_FORM, form);
      assert.match(html, /value="own"|>own</, form);
    }
    const ids = nativeFormControlIds('entityform', 'edit');
    const saved = await fetch(`${app.url}/edit/?id=${pairId('own')}`, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams([
        ['__EVENTTARGET', `${ids.buttons}UpdateButton`],
        ['__EVENTARGUMENT', ''],
        ['__RequestVerificationToken', app.portalToken],
        [`${ids.names}x_name`, 'changed'],
      ]),
    });
    assert.equal(saved.status, 200);
    assert.equal(stored('own').x_name, 'changed');
  });

  // @test-kind security+unproven: the recordings are of a list, a subgrid and forms of the table below the inactive permission; without a sign-in a list of another table that joins it and a dropdown lookup of another table's form are not recorded, so it stays closed there
  test(`a list and a form of another table do not open the rows without a sign-in (${pipeline})`, async (t) => {
    const site = await anonymousGrids(t, { observed, files: OTHER_TABLE_SITE, change: addPartLookup });
    // With native-classic, Mirage applies no table permission to a join of a view in any case (another rule).
    if (!observed) {
      const items = await site.items();
      assert.deepEqual(
        items.Records.map((record) => record.Attributes.find((entry) => entry.Name === 'x_name').DisplayValue),
        ['I1'],
      );
      assert.doesNotMatch(JSON.stringify(items.Records), new RegExp(`"(${PAIR_ROWS.join('|')})"`));
    }
    const form = await site.page('/add/');
    assert.match(form, /<select/);
    for (const row of PAIR_ROWS) assert.ok(!form.includes(pairId(row)), row);
    // The list of the table itself, on the same site, shows its rows.
    assert.deepEqual(gridNames(await site.list()), PAIR_ROWS.toSorted());
  });

  // @test-kind security+unproven: beside a second permission, the downloads, the Activate action and the lists and forms are not recorded without a sign-in, so they stay closed
  test(`lists and forms beside an unrecorded case stay closed without a sign-in (${pipeline})`, async (t) => {
    const alone = await anonymousGrids(t, { observed });
    const listed = await alone.list();
    const download = await alone.post('download-as-csv', {
      base64SecureConfiguration: listed.configuration,
      columns: [{ LogicalName: 'x_name', Name: 'Name', Type: 0 }],
      viewName: 'Parts',
    });
    assert.doesNotMatch(await download.text(), /sessionKey":"/);
    Object.assign(alone.stored('own'), { statecode: 1, statuscode: 2 });
    await alone.post('action-activate', { entityReference: reference('own') });
    assert.equal(alone.stored('own').statecode, 1);

    const beside = await anonymousGrids(t, { observed, second: true });
    assert.deepEqual(gridNames(await beside.list()), []);
    assert.deepEqual(gridNames(await beside.subgrid()), []);
    assert.match(await beside.page(`/edit/?id=${pairId('own')}`), DENIED_FORM);
    await beside.post('entity-grid-delete', reference('own'));
    await beside.post('action-deactivate', { entityReference: reference('own') });
    assert.equal(beside.stored('own').statecode, 0);
  });
}

/** The writes of a visitor who is not signed in, beside a second Contact permission with these rights; both without Append. */
async function besideAnonymously(t, { observed, given, answers }) {
  const records = anonymousRecords(middleInactive, [...CHAIN, 'own'], true);
  Object.assign(records.parts, { adx_append: false, adx_appendto: false });
  Object.assign(records.own, given);
  const directory = await writeExport(t, records, RELATIONSHIPS, anonymousRole);
  const { app, api, write } = await start(t, directory, {
    initial: anonymousState(),
    observed: { ...observed, webApiMutationPermissionText: 'table' },
    anonymous: true,
  });
  const stored = (row) => app.store.state.tables.x_part.find((entry) => entry.x_partid === pairId(row));
  const refusal = ({ status, body }) => (status < 300 ? status : `${body.error.code} ${body.error.message}`);
  assert.deepEqual(names(await api('x_parts?$select=x_name')), []);
  const bare = await fetch(`${app.url}/_api/x_parts(${pairId('own')})`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x_name: 'changed' }),
  });
  assert.deepEqual([bare.status, (await bare.json()).error.code], [401, '90040107']);
  for (const row of PAIR_ROWS) {
    const patch = await write('PATCH', `x_parts(${pairId(row)})`, { x_name: 'changed' });
    assert.deepEqual([refusal(patch), stored(row).x_name], [answers.PATCH, row]);
    assert.equal(refusal(await write('DELETE', `x_parts(${pairId(row)})`)), answers.DELETE, row);
    assert.equal(Boolean(stored(row)), answers.DELETE !== 204, row);
  }
  assert.equal((await write('POST', 'x_parts', { x_name: 'created' })).status, 204);
}
const NO_UPDATE = `${UPDATE} You don\u2019t have permission to update x_part table.`;
const NO_DELETE = `${DELETE} You don\u2019t have permission to delete x_part table.`;
for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  // @test-kind security: recorded 2026-12-24 on a Power Pages site, two runs that agree: without a sign-in, beside a second Contact permission with Read and Write, each PATCH answers 403 90040102 and leaves the row, each DELETE and a POST without a parent answer 204, and a PATCH without the token 401 90040107
  test(`a second permission with Write closes this right to a visitor who is not signed in (${pipeline})`, async (t) => {
    await besideAnonymously(t, { observed, given: { adx_write: true }, answers: { PATCH: NO_UPDATE, DELETE: 204 } });
  });

  // @test-kind security: recorded 2026-12-24 on a Power Pages site, two runs that agree: without a sign-in, beside a second Contact permission with Read, Write and Delete, each PATCH answers 403 90040102 and each DELETE 403 90040104, the rows stay, and a POST without a parent answers 204
  test(`a second permission with Write and Delete closes both rights to a visitor who is not signed in (${pipeline})`, async (t) => {
    const given = { adx_write: true, adx_delete: true };
    await besideAnonymously(t, { observed, given, answers: { PATCH: NO_UPDATE, DELETE: NO_DELETE } });
  });
}

for (const [name, change, table, page] of [
  ['an inactive Account permission', undefined, 'x_step', 'steps'],
  ['two levels below an inactive permission', undefined, 'x_part', 'parts'],
])
  // @test-kind security+unproven: without a sign-in only a permission directly below an inactive Parent one is recorded (2026-12-24, two runs); directly below an inactive Account one and two levels below the table stays closed to this visitor, and only observed.tablePermissionOrphans unrestricted opens it
  test(`a visitor who is not signed in gets nothing where it is not recorded (${name})`, async (t) => {
    const directory = await writeExport(t, anonymousRecords(change, CHAIN, false), RELATIONSHIPS, anonymousRole);
    const tail = table === 'x_step' ? '61' : pairId('own').slice(-2);
    const initial = anonymousState;
    const site = await start(t, directory, { initial: initial(), anonymous: true });
    assert.deepEqual(await reached(site, table, tail), NOTHING);
    assert.equal((await site.liquid(page)).rows, '');
    const { message } = site.findings().find(({ entity }) => entity === table);
    assert.match(
      message,
      /Mirage does the same\. What visitors who are NOT signed in can do on the live site then is not recorded, and Mirage opens nothing for them\. "\w+" has the web role "Anonymous Users": remove this role/,
    );
    const open = await start(t, directory, { initial: initial(), observed: UNRESTRICTED, anonymous: true });
    assert.deepEqual(await reached(open, table, tail), opened(table === 'x_step' ? ALL : ['both', 'foreign', 'own']));
    assert.match(
      open.findings().find(({ entity }) => entity === table).message,
      /isitors who are NOT signed in can read/,
    );
  });

// @test-kind unproven: only the writes directly below an inactive permission are recorded for a visitor who is not signed in; a Contact, Account or Parent permission of an active chain gives none
test('a scoped permission gives a visitor who is not signed in no write', async (t) => {
  const records = anonymousRecords(allActive, [...CHAIN, 'own'], true);
  Object.assign(records.own, { adx_create: true, adx_write: true, adx_delete: true });
  const directory = await writeExport(t, records, RELATIONSHIPS, anonymousRole);
  const { app, write } = await start(t, directory, { initial: anonymousState(), anonymous: true });
  const before = JSON.stringify(app.store.state.tables.x_part);
  for (const row of PAIR_ROWS)
    for (const method of ['PATCH', 'DELETE'])
      assert.equal((await write(method, `x_parts(${pairId(row)})`, { x_name: 'changed' })).status, 403);
  assert.equal((await write('POST', 'x_parts', { x_name: 'created' })).status, 403);
  assert.equal(JSON.stringify(app.store.state.tables.x_part), before);
});

// @test-kind contract: the finding says plainly what visitors who are not signed in can do with an open table, by the rights of the permission, and only when it has the web role for them
test('the finding names each right that visitors who are not signed in have', async (t) => {
  const message = async ({ change = middleInactive, open = CHAIN, second = false, rights = {}, observed } = {}) => {
    const records = anonymousRecords(change, open, second);
    Object.assign(records.parts, rights);
    const { findings } = await start(t, await writeExport(t, records, RELATIONSHIPS, anonymousRole), { observed });
    return findings().find(({ entity }) => entity === 'x_part').message;
  };
  const can = (what) =>
    ` Visitors who are NOT signed in can ${what} too, because "Parts" has the web role "Anonymous Users". Remove this role if they should not. Mirage does the same.`;
  const everything = can('read, change and delete these rows and create new ones');
  const blocked = { anonymousDataAccess: 'blocked' };
  const readOnly = { adx_create: false, adx_write: false, adx_delete: false };
  for (const [options, expected] of [
    [{}, everything],
    [{ change: undefined }, everything],
    [{ rights: { adx_delete: false } }, can('read and change these rows and create new ones')],
    [{ rights: { adx_write: false, adx_create: false } }, can('read and delete these rows')],
    [{ rights: readOnly }, can('read these rows')],
    // The tenant control stops reads, not writes.
    [{ observed: blocked }, can('change and delete these rows and create new ones')],
  ]) {
    const text = await message(options);
    assert.ok(text.includes(expected), text);
  }
  assert.doesNotMatch(await message({ open: [] }), /NOT signed in/);
  assert.doesNotMatch(await message({ rights: readOnly, observed: blocked }), /NOT signed in/);

  const hidden =
    ' A visitor who also holds "Own parts" sees only the rows of that permission, but can still change and delete every row, also the hidden ones.';
  const both = await message({ open: [...CHAIN, 'own'], second: true });
  assert.ok(both.endsWith(`${hidden} So can visitors who are NOT signed in.`), both);
  assert.ok((await message({ second: true })).endsWith(hidden));
});

// @test-kind unproven: no recording has Append or Append To on both permissions; the rule recorded for Read, Write and Delete is applied
test('a second permission with Append also decides which rows a lookup can name', async (t) => {
  for (const [rights, expected] of [
    [{}, 204],
    [{ adx_append: true }, ASSOCIATE],
  ]) {
    const records = withSecond(middleInactive, SECOND.contact);
    records.own = { ...records.own, ...rights };
    records.refs = permission('47', 'Refs', 'x_ref', 'global', only('write', 'appendto'));
    const initial = secondState();
    initial.tables.x_ref = [{ x_refid: id('c0'), x_name: 'ref' }];
    const { write } = await start(t, await writeExport(t, records), { initial });
    const name = (tail) => write('PATCH', `x_refs(${id('c0')})`, { 'x_part@odata.bind': `/x_parts(${id(tail)})` });
    const { status, body } = await name(PARTS.mine);
    assert.equal(status < 300 ? status : body.error.code, expected);
    assert.equal((await name(PARTS.foreign)).status, 204);
  }
});

// @test-kind contract: the finding speaks of another permission only when the export has an open one that hides rows, and names the rights that stay open beside it
test('the finding names the second permission that hides rows without protecting them', async (t) => {
  const message = async (second, extra = {}) => {
    const records = { ...writable(middleInactive), ...second, ...extra };
    const { findings } = await start(t, await writeExport(t, records));
    return findings().find(({ entity }) => entity === 'x_part').message;
  };
  const { own } = SECOND.contact.records;
  const sees = ' A visitor who also holds "Own parts" sees only the rows of that permission';
  for (const [rights, open] of [
    [{}, ', but can still change and delete every row, also the hidden ones.'],
    [{ adx_write: true }, ', but can still delete every row, also the hidden ones.'],
    [{ adx_write: true, adx_delete: true }, '.'],
  ])
    assert.ok((await message({ own: { ...own, ...rights } })).endsWith(`${sees}${open}`));
  for (const second of [
    {},
    { own: { ...own, adx_read: false, adx_write: true } },
    { own: { ...own, statecode: 1, statuscode: 2 } },
    { own: permission('45', 'Own parts', 'x_part', 'global') },
    { own: permission('45', 'Own parts', 'x_case', 'contact', { adx_contactrelationship: 'x_person_case' }) },
  ])
    assert.doesNotMatch(await message(second), /also holds/);
});

// @test-kind contract: the finding warns that writes and deletes are open too, for the rights that the permission gives
test('the finding names the rights that reach the rows of other visitors', async (t) => {
  for (const [rights, sentence] of [
    [{}, / holds the permission "Parts"\. They can also change and delete these rows\. Mirage does the same\./],
    [{ adx_delete: false }, / They can also change these rows\. Mirage/],
    [{ adx_write: false }, / They can also delete these rows\. Mirage/],
    [{ adx_write: false, adx_delete: false }, / holds the permission "Parts"\. Mirage does the same\./],
  ]) {
    const records = writable(({ parts }) => Object.assign(parts, rights));
    const { findings } = await start(t, await writeExport(t, records));
    const { message } = findings().find(({ entity }) => entity === 'x_part');
    assert.match(message, sentence);
    assert.match(message, /"Accounts", 2 levels above "Parts"/);
  }
});

// @test-kind unproven: the writes were recorded with the portal Web API; a form asks the same permission check
test('an edit form changes the same rows as the Web API', async (t) => {
  const form = yaml({ adx_entityformid: 'edit', adx_name: 'Edit', adx_entityname: 'x_part', adx_mode: 100000001 });
  const extra = { 'portal/basic-forms/edit/Edit.basicform.yml': form };
  for (const [change, expected] of [
    [allActive, ['mine']],
    [undefined, ['foreign', 'mine', 'topless']],
    [middleInactive, ['foreign', 'loose', 'mine', 'topless']],
  ]) {
    const initial = state();
    initial.simulator.componentSchemas = { edit: { entity: 'x_part', mode: 'edit', fields: [{ name: 'x_name' }] } };
    const site = await start(t, await writeExport(t, writable(change), RELATIONSHIPS, extra), { initial });
    const { cookieHeader: cookie } = site.app.signIn(ME, { roles: ['Member'] });
    const changed = [];
    for (const [name, tail] of Object.entries(PARTS)) {
      const response = await fetch(`${site.app.url}/__sim/forms/entityform/edit/submit`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', __RequestVerificationToken: site.app.csrf },
        body: JSON.stringify({ recordId: id(tail), values: { x_name: 'by form' } }),
      });
      const row = site.app.store.state.tables.x_part.find((entry) => entry.x_partid === id(tail));
      assert.equal(row.x_name === 'by form', response.ok, await response.text());
      if (response.ok) changed.push(name);
    }
    assert.deepEqual(changed.sort(), expected);
  }
});

// @test-kind security: a table that stays closed for reads stays closed for writes
test('closed, and a chain that is not recorded, refuse every write', async (t) => {
  for (const [observed, change] of [
    [{ tablePermissionOrphans: 'closed' }, undefined],
    [undefined, ({ steps }) => delete steps.adx_entitypermission_webrole],
    [undefined, ({ steps }) => (steps.adx_parentrelationship = 'x_step_accts')],
  ]) {
    const site = await start(t, await writeExport(t, writable(change)), { observed });
    const before = JSON.stringify(site.app.store.state.tables);
    for (const [table, tail] of [
      ['x_step', '61'],
      ['x_part', '71'],
    ])
      for (const [method, key, body] of [
        ['POST', '', { x_name: 'new' }],
        ['PATCH', `(${id(tail)})`, { x_name: 'changed' }],
        ['DELETE', `(${id(tail)})`],
      ])
        assert.equal((await site.write(method, `${table}s${key}`, body)).status, 403, `${method} ${table}`);
    assert.equal(JSON.stringify(site.app.store.state.tables), before);
  }
});

/** The permission of x_step hangs on the inactive Account permission over a many-to-many relationship and gives `rights`. */
function overManyToMany(rights = {}, roles) {
  const records = permissions();
  const only = { adx_create: false, adx_write: false, adx_delete: false, adx_append: false, adx_appendto: false };
  Object.assign(records.steps, only, rights, { adx_parentrelationship: 'x_step_accts' });
  if (roles) records.steps.adx_entitypermission_webrole = roles;
  return records;
}
// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: signed-in visitor, the direct parent permission has the Account scope and is inactive, its relationship is many-to-many, the child gives only Read; every row in lists, by id, in counts and in Liquid, and a query without a link and without distinct
test('directly below an inactive Account permission over a many-to-many relationship every row is open to reads', async (t) => {
  const site = await start(t, await writeExport(t, overManyToMany()));
  const { api, liquid, write, findings } = site;
  const list = await api('x_steps?$select=x_name&$count=true');
  assert.deepEqual(names(list), ALL);
  assert.equal(list.body['@odata.count'], 3);
  assert.deepEqual(names(await api(`x_steps?fetchXml=${encodeURIComponent(STEPS)}`)), ALL);
  assert.equal((await api(`x_steps?fetchXml=${encodeURIComponent(COUNT)}`)).body.value[0].n, 3);
  for (const tail of ['61', '62', '63']) assert.equal((await api(`x_steps(${id(tail)})?$select=x_name`)).status, 200);
  const { rows, xml } = await liquid('steps');
  assert.equal(rows, 'foreign;mine;none;');
  assert.ok(xml.includes(permissionFilter), xml);
  assert.doesNotMatch(xml, /distinct|link-entity|<condition/);
  assert.equal((await liquid('entity')).rows, 'foreign;none');
  assert.equal((await write('PATCH', `x_steps(${id('61')})`, { x_name: 'changed' })).status, 403);
  const finding = findings().find(({ entity }) => entity === 'x_step');
  assert.equal(finding.code, OPEN);
  assert.match(finding.message, /recorded for reads through \/_api and Liquid and a visitor who is signed in/);
  assert.doesNotMatch(finding.message, /Visitors who are NOT signed in/);
});

// @test-kind security+unproven: over a many-to-many relationship only a signed-in visitor, a child with only Read and its own rows through /_api and Liquid are recorded; everything beside that stays closed
test('over a many-to-many relationship below an inactive permission nothing else opens', async (t) => {
  const direct = await start(t, await writeExport(t, overManyToMany()));
  assert.deepEqual(names(await direct.api('x_parts?$select=x_name')), REFUSED);
  const visits = { contactId: ME };
  const grant = direct.app.store.state.permissions.find(({ entity }) => entity === 'x_step');
  const counts = [visits, throughService(visits), throughForm(visits), {}].map((who) =>
    recordedRequest(grant, 'read', who),
  );
  assert.deepEqual(counts, [true, false, false, false]);
  const more = await start(t, await writeExport(t, overManyToMany({ adx_write: true })));
  assert.deepEqual(names(await more.api('x_steps?$select=x_name')), REFUSED);
  const everyone = await writeExport(t, overManyToMany({}, [ANONYMOUS_ROLE]), RELATIONSHIPS, anonymousRole);
  const visitor = await start(t, everyone, { anonymous: true });
  assert.deepEqual(names(await visitor.api('x_steps?$select=x_name')), REFUSED);
  assert.equal((await visitor.liquid('steps')).rows, '');
  assert.match(visitor.findings()[0].message, /NOT signed in can do on the live site then is not recorded/);
});

const PART = {
  entity: 'x_part',
  scope: 'parent',
  operations: ['read'],
  roles: ['Member'],
  relationship: { entity: 'x_step', from: 'x_step', to: 'x_stepid', many: false },
};
const below = (name, mark) => ({
  ...PART,
  id: name,
  parentPermissionId: 'steps',
  [mark]: { field: 'x_step' },
});
const LOOKUP_FILLED = below('two-levels', 'observedOrphanAncestor');
const EVERY_ROW = below('one-level', 'observedOrphanParent');
// @test-kind observation: recorded 2026-12-23 on a Power Pages site: the OData list query two levels below the inactive permission (two runs, same text) and one level below it in the same chain (query one run, rows two), and the fetchXml query two levels below (one run)
test('the queries of the lowest table of a chain with an inactive level', () => {
  const options = (grant) => ({
    permissions: [grant],
    identity: { contactId: ME, roles: ['Member'] },
    forceScopedDistinct: true,
  });
  const authored = `<fetch><entity name="x_part">${NAME}<order attribute="x_name"/></entity></fetch>`;
  const list = (filter) =>
    `<fetch distinct="false" useraworderby="true" no-lock="false" mapping="logical" page="1" count="5000" returntotalrecordcount="true"><entity name="x_part"><attribute name="x_name" />${filter}<order attribute="x_name" descending="false" /></entity></fetch>`;
  const sent = (compile, grant) => compile(authored, options(grant)).xml.replace(/>\s+</g, '><');
  assert.equal(
    sent(compileODataPermissionQuery, LOOKUP_FILLED),
    list('<filter type="and"><condition attribute="x_step" operator="not-null" /></filter>'),
  );
  assert.equal(sent(compileODataPermissionQuery, EVERY_ROW), list(''));
  const fetchXml = sent(compilePermissionFetchXml, LOOKUP_FILLED);
  assert.match(fetchXml, /^<fetch [^>]*distinct="true"/);
  assert.ok(fetchXml.includes(linked), fetchXml);
  assert.doesNotMatch(fetchXml, /link-entity/);
  // The check before a write asks for the same filled lookup (recorded 2026-12-24, two runs).
  const writer = { ...LOOKUP_FILLED, operations: ['update'] };
  const check = compilePermissionFetchXml(authored, { ...options(writer), operation: 'update' });
  assert.ok(check.xml.replace(/>\s+</g, '><').includes(linked), check.xml);
  assert.doesNotMatch(check.xml, /link-entity/);
});

/** `count` Parent permissions of x_part, each over a Contact permission of x_item through a lookup of its own. */
const ordinary = (count) => [
  { id: 'items', entity: 'x_item', scope: 'contact', field: 'x_owner', operations: ['read'], roles: ['Member'] },
  ...Array.from({ length: count }, (_, index) => ({
    ...PART,
    id: `part-${index}`,
    parentPermissionId: 'items',
    relationship: { entity: 'x_item', from: `x_item${index}`, to: 'x_itemid', many: false },
  })),
];
// @test-kind contract: the limit of joins and filter links counts what a permission adds to the query; one below an inactive permission adds nothing (mirage/docs/dataverse-parity.md#inactive-parents)
test('a permission below an inactive one adds nothing to the limit of joins and filter links', (t) => {
  const identity = { id: ME, contactId: ME, roles: ['Member'] };
  const refused = (grants) => {
    const store = new DataStore({ state: { ...state(), permissions: grants, plugins: [] } });
    t.after(() => store.close());
    const fails = (read) => {
      try {
        read();
        return false;
      } catch (error) {
        assert.ok(exceedsPermissionLimit(error), error.stack);
        return true;
      }
    };
    const portal = { portalRequest: true };
    return {
      list: fails(() => store.assertListQuery('x_part', identity)),
      fetchXml: fails(() => store.fetchXml(rowsOf('x_part'), identity, { ...portal, profile: 'webapi' })),
      byId: fails(() => store.assertRecordCheckQuery('x_part', id('71'), identity)),
    };
  };
  const copies = (grant, length) => Array.from({ length }, (_, index) => ({ ...grant, id: `${grant.id}-${index}` }));
  const none = { list: false, fetchXml: false, byId: false };
  for (const grant of [LOOKUP_FILLED, EVERY_ROW]) assert.deepEqual(refused(copies(grant, 30)), none, grant.id);
  // Beside others, only the others count (directly below the inactive one: recorded 2026-12-24, two runs): 15 joins and 27
  // filter links fit.
  for (const count of [15, 16, 27, 28]) {
    const expected = { list: count > 27, fetchXml: count > 15, byId: count > 15 };
    assert.deepEqual(refused(ordinary(count)), expected, `${count} alone`);
    for (const grant of [LOOKUP_FILLED, EVERY_ROW])
      assert.deepEqual(refused([...copies(grant, 5), ...ordinary(count)]), expected, `${count} beside ${grant.id}`);
  }
});

const LANES = async ({ api, liquid }) => {
  const fetchXml = encodeURIComponent(rowsOf('x_part'));
  const own = await api(`x_parts(${id(PARTS.mine)})?$select=x_name`);
  return {
    list: names(await api('x_parts?$select=x_name')),
    fetchXml: names(await api(`x_parts?fetchXml=${fetchXml}`)),
    own: own.status === 200 ? own.body.x_name : [own.status, own.body.error.code],
    liquid: (await liquid('parts')).rows,
  };
};
const OWN_ROW = { list: ['mine'], fetchXml: ['mine'], own: 'mine', liquid: 'mine;' };
const NO_ROW = { list: REFUSED, fetchXml: REFUSED, own: REFUSED, liquid: '' };
async function middleWithoutRole(t, statecode, childPermissionRoles) {
  const records = permissions();
  records.accounts.statecode = statecode;
  delete records.steps.adx_entitypermission_webrole;
  const initial = state();
  if (childPermissionRoles) initial.settings.childPermissionRoles = childPermissionRoles;
  return LANES(await start(t, await writeExport(t, records), { initial }));
}
// @test-kind observation: recorded 2026-12-23 on a Power Pages site: the middle permission has no web role and the lowest one has it; the visitor's own row of the lowest table shows while the top permission is active, and is refused with 403 90040120 (no row in Liquid) when it is inactive
test('a middle permission without a web role matters only when its own parent is inactive', async (t) => {
  assert.deepEqual(await middleWithoutRole(t, 0), OWN_ROW);
  assert.deepEqual(await middleWithoutRole(t, 1), NO_ROW);
});

test('childPermissionRoles intersect narrows only a permission that has web roles of its own', async (t) => {
  assert.deepEqual(await middleWithoutRole(t, 0, 'intersect'), OWN_ROW);
  assert.deepEqual(await middleWithoutRole(t, 1, 'intersect'), NO_ROW);
});

test('a finding calls a table open only when no later check closes it', async (t) => {
  // Parts has only a web role that Steps does not have, so "intersect" leaves it no role.
  const records = permissions();
  records.parts.adx_entitypermission_webrole = [id('71')];
  const directory = await ownExport(t, records);
  await fs.appendFile(path.join(directory, 'portal/webrole.yml'), `- adx_webroleid: ${id('71')}\n  adx_name: Other\n`);
  const initial = state();
  initial.settings.childPermissionRoles = 'intersect';
  const { api, findings } = await start(t, directory, { initial });
  assert.deepEqual(names(await api('x_steps?$select=x_name')), ALL);
  for (const table of ['x_parts', 'x_pieces']) assert.deepEqual(names(await api(`${table}?$select=x_name`)), REFUSED);
  assert.deepEqual(
    findings()
      .filter(({ code }) => code === OPEN)
      .map(({ entity }) => entity),
    ['x_step'],
  );
  const pieces = findings().find(({ entity }) => entity === 'x_piece');
  assert.match(
    pieces.message,
    /The chain has more than three permissions, and what the live site does then is not recorded\. Mirage keeps this permission closed/,
  );
});

test('the page inspection says which rows a permission below an inactive one gives', async (t) => {
  const { app } = await start(t, await writeExport(t, writable()));
  const { cookieHeader: cookie } = app.signIn(ME, { roles: ['Member'] });
  const read = async (page, table, operation = 'read') => {
    const response = await fetch(`${app.url}/_sim/api/page-resources?path=/${page}/`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const { tables } = await response.json();
    const { allowed, scoped, reason } = tables.find(({ logicalName }) => logicalName === table).permissions.operations[
      operation
    ];
    return { allowed, scoped, reason };
  };
  assert.deepEqual(await read('steps', 'x_step'), {
    allowed: true,
    scoped: false,
    reason: 'Granted for all records by Steps.',
  });
  const filled = 'Granted only for records with a filled x_step lookup, whoever they belong to: Parts.';
  assert.deepEqual(await read('parts', 'x_part'), { allowed: true, scoped: true, reason: filled });
  // The other rights reach the same rows, and a new row needs no filled lookup.
  const every = { allowed: true, scoped: false, reason: 'Granted for all records by Parts.' };
  assert.deepEqual(await read('parts', 'x_part', 'update'), { allowed: true, scoped: true, reason: filled });
  assert.deepEqual(await read('parts', 'x_part', 'create'), every);
  const steps = { allowed: true, scoped: false, reason: 'Granted for all records by Steps.' };
  assert.deepEqual(await read('steps', 'x_step', 'delete'), steps);
});

test('each permission below an inactive parent permission gives one warning that names both and says what to do', async (t) => {
  const directory = await writeExport(t);
  const { findings } = await start(t, directory);
  const [open, higher, deep, ...rest] = findings();
  assert.deepEqual(rest, []);
  assert.equal(open.code, OPEN);
  assert.equal(open.severity, 'warning');
  assert.equal(path.basename(open.file), 'steps.tablepermission.yml');
  assert.equal(
    open.message,
    'The parent permission "Accounts" of "Steps" is switched off in the portal export. The live site then shows ALL rows of x_step to every visitor who holds the permission "Steps" and no other one with Read on this table. They can also change and delete these rows. Mirage does the same. Switch "Steps" off too, or switch "Accounts" on.',
  );
  assert.equal(higher.code, OPEN);
  assert.equal(path.basename(higher.file), 'parts.tablepermission.yml');
  assert.equal(
    higher.message,
    'The permission "Accounts", 2 levels above "Parts", is switched off in the portal export. The live site then shows all rows of x_part with a filled x_step lookup, whoever they belong to, to every visitor who holds the permission "Parts". Mirage does the same. Switch "Parts" off too, or switch "Accounts" on.',
  );
  assert.equal(path.basename(deep.file), 'pieces.tablepermission.yml');
  assert.equal(deep.code, 'PERMISSION_PARENT_DISABLED');
  assert.match(deep.message, /3 levels above "Pieces".*The chain has more than three permissions, .* is not recorded/);
});

test('a filter on a joined table is reported only when the visitor cannot read all of its rows', async (t) => {
  const { app, api } = await start(t, await writeExport(t));
  const inner =
    '<link-entity name="x_part" from="x_step" to="x_stepid" link-type="any"><filter><condition attribute="x_name" operator="not-null"/></filter></link-entity>';
  const outer = `<link-entity name="x_step" from="x_item" to="x_itemid" link-type="any"><filter>${inner}</filter></link-entity>`;
  const xml = `<fetch><entity name="x_item">${NAME}<filter>${outer}</filter></entity></fetch>`;
  assert.deepEqual(names(await api(`x_items?fetchXml=${encodeURIComponent(xml)}`)), ['I1']);
  const reported = app.state().diagnostics.filter((entry) => entry.code === 'PERMISSION_ANY_LINK_UNCHECKED');
  assert.deepEqual(
    reported.map((entry) => entry.table),
    ['x_part'],
  );
});

test('the estimate of the filter links of a list ends at the inactive permission', () => {
  const parent = (id, parentPermissionId, marker) => ({
    id,
    scope: 'parent',
    parentPermissionId,
    relationship: {},
    ...marker,
  });
  const chain = [
    parent('steps', 'accounts', { observedOrphanParent: { field: 'x_acct' } }),
    parent('parts', 'steps', { observedOrphanAncestor: { field: 'x_step' } }),
    parent('pieces', 'parts', { observedOrphanAncestor: {} }),
  ];
  assert.deepEqual(
    chain.map((grant) => estimatedLinks(grant, chain)),
    [0, 0, 1],
  );
});

// @test-kind security: observed.tablePermissionOrphans closed keeps every row of the table from the visitor
test('tablePermissionOrphans closed keeps the table closed and says that the live site opens it', async (t) => {
  const { api, liquid, findings } = await start(t, await writeExport(t), {
    observed: { tablePermissionOrphans: 'closed' },
  });
  assert.deepEqual(names(await api('x_steps?$select=x_name')), REFUSED);
  assert.deepEqual(names(await api(`x_steps(${id('61')})?$select=x_name`)), REFUSED);
  assert.deepEqual(names(await api('x_parts?$select=x_name')), REFUSED);
  assert.equal((await liquid('steps')).rows, '');
  const [closed, below] = findings();
  assert.equal(below.code, 'PERMISSION_PARENT_DISABLED');
  assert.match(below.message, /The live site then shows all rows of x_part with a filled x_step lookup.*is "closed"/);
  assert.equal(closed.code, CLOSED);
  assert.match(
    closed.message,
    /The live site then shows ALL rows of x_step .*Mirage keeps the table closed, because observed\.tablePermissionOrphans is "closed"\. Switch "Steps" off too/,
  );
});

// @test-kind security: an inactive parent permission opens only the rights that the child permission gives itself
test('an inactive permission opens no right that the child permission lacks', async (t) => {
  const { api, write } = await start(t, await writeExport(t));
  for (const [method, route, body] of [
    ['POST', 'x_parts', { x_name: 'new' }],
    ['PATCH', `x_parts(${id('71')})`, { x_name: 'changed' }],
    ['DELETE', `x_parts(${id('71')})`],
  ])
    assert.equal((await write(method, route, body)).status, 403, method);
  assert.deepEqual(names(await api('x_parts?$select=x_name')), ['foreign', 'mine', 'topless']);
});

const LINES = [
  {
    name: 'a child without its own web role',
    change: ({ steps }) => delete steps.adx_entitypermission_webrole,
    message: /"Steps" has no active web role of its own, so it has no effect\. Switch "Accounts" on/,
  },
  {
    name: 'a relationship that no Solution defines',
    change: ({ steps }) => (steps.adx_parentrelationship = 'x_unknown'),
    message: /No selected Solution defines its relationship "x_unknown", so Mirage cannot tell/,
  },
  {
    name: 'a lookup on the parent table',
    change: ({ steps }) => (steps.adx_parentrelationship = 'x_step_acct'),
    message: /Its relationship is no lookup from x_step to x_acct, and what the live site does then is not recorded/,
  },
  {
    name: 'a many-to-many relationship',
    change: ({ steps }) => (steps.adx_parentrelationship = 'x_step_accts'),
    message: /from x_step to x_acct is many-to-many, and what the live site does then is not recorded/,
  },
  {
    name: 'a child without Read',
    change: ({ steps }) => (steps.adx_read = false),
    message: /"Steps" does not give Read, and what the live site does then is not recorded/,
  },
  {
    name: 'a parent that the export lacks',
    change: (records) => delete records.accounts,
    message: /The parent permission of "Steps" \(20000000-0000-4000-8000-000000000040\) is not in this portal export/,
  },
];
for (const { name, change, message } of LINES)
  // @test-kind security: only an exact inactive exported parent permission with a recorded set-up opens a table
  test(`the table stays closed with a true reason: ${name}`, async (t) => {
    const records = permissions();
    change(records);
    const { app, api } = await start(t, await writeExport(t, records));
    assert.deepEqual(names(await api('x_steps?$select=x_name')), REFUSED);
    const [reason] = app.state().diagnostics.filter((entry) => entry.code === CLOSED);
    assert.match(reason.message, message);
    assert.doesNotMatch(reason.message, /The live site then shows/);
    assert.deepEqual(names(await api('x_parts?$select=x_name')), REFUSED);
  });

test('local copies follow the export, and a child switched off in the administration stays off', async (t) => {
  const directory = await ownExport(t);
  const stateFile = path.join(directory, 'state', 'state.json');
  const initial = state();
  delete initial.simulator.permissionSource;
  initial.permissions = importedPermissions(await importPortal(path.join(directory, 'portal')));
  const first = await start(t, directory, { initial, stateFile });
  assert.deepEqual(names(await first.api('x_steps?$select=x_name')), ALL);
  assert.equal(first.findings()[0].code, OPEN);

  assert.deepEqual(names(await first.api('x_parts?$select=x_name')), ['foreign', 'mine', 'topless']);
  await first.admin('PATCH', `/permissions/${id('42')}`, { enabled: false });
  assert.deepEqual(names(await first.api('x_parts?$select=x_name')), REFUSED);
  assert.deepEqual(names(await first.api('x_steps?$select=x_name')), ALL);
  await first.admin('PATCH', `/permissions/${id('41')}`, { enabled: false });
  const closed = async ({ api, findings }) => {
    assert.deepEqual(names(await api('x_steps?$select=x_name')), REFUSED);
    assert.match(findings()[0].message, /The live site then shows ALL rows.*the local copy of "Steps" is switched off/);
  };
  await closed(first);
  await first.app.close();
  const second = await start(t, directory, { initial, stateFile });
  await closed(second);

  await second.admin('PATCH', `/permissions/${id('41')}`, { enabled: true });
  assert.deepEqual(names(await second.api('x_steps?$select=x_name')), ALL);
  assert.deepEqual(names(await second.api('x_parts?$select=x_name')), REFUSED);
});

// @test-kind security: a parent permission switched off or removed in the administration is no inactive exported one, so it opens nothing
test('a parent permission switched off or removed in the administration keeps its child closed', async (t) => {
  const records = permissions();
  Object.assign(records.accounts, { statecode: 0, adx_scope: SCOPE.global });
  const directory = await writeExport(t, records);
  const initial = state();
  delete initial.simulator.permissionSource;
  initial.permissions = importedPermissions(await importPortal(path.join(directory, 'portal')));
  const { app, api, admin, findings } = await start(t, directory, { initial });
  assert.deepEqual(names(await api('x_steps?$select=x_name')), ['foreign', 'mine']);
  await admin('PATCH', `/permissions/${id('40')}`, { enabled: false });
  assert.deepEqual(names(await api('x_steps?$select=x_name')), REFUSED);
  await admin('DELETE', `/permissions/${id('40')}`);
  assert.deepEqual(names(await api('x_steps?$select=x_name')), REFUSED);
  assert.deepEqual(findings(), []);
  assert.ok(app.store.state.permissions.every((rule) => !rule.observedOrphanParent));
});

test('mirage inspect lists the warning with the file of the child permission', async (t) => {
  const directory = await ownExport(t);
  let output = '';
  const code = await runMirageCommand(
    ['inspect', '--source', path.join(directory, 'portal'), '--solution-root', path.join(directory, 'solution')],
    { cwd: directory, stdout: { write: (chunk) => (output += chunk) }, stderr: { write: () => {} } },
  );
  assert.equal(code, 0);
  const found = JSON.parse(output).diagnostics.filter((entry) => entry.inactiveParent);
  const [open] = found;
  const files = found.map((entry) => path.basename(entry.file, '.tablepermission.yml'));
  assert.equal(open.code, OPEN);
  assert.equal(path.basename(open.file), 'steps.tablepermission.yml');
  assert.match(open.message, /The live site then shows ALL rows of x_step/);
  assert.deepEqual(files, ['steps', 'parts', 'pieces']);
});

// @test-kind contract: a recorded hash of the permission graph stays valid when Mirage learns more about the live site
test('the fingerprint of the permission graph does not contain what is recorded about an inactive parent', () => {
  const permission = (recorded) => ({
    id: id('43'),
    entity: 'x_part',
    scope: 'parent',
    observedOrphanParent: { parentPermissionId: id('42'), source: 'inactive-exported-parent', ...recorded },
  });
  const plain = permissionOrderGraphFingerprint([permission()]);
  assert.equal(permissionOrderGraphFingerprint([permission({ recorded: 'signed in' })]), plain);
  assert.notEqual(permissionOrderGraphFingerprint([permission({ parentPermissionId: id('41') })]), plain);
});

/** A Global permission of x_step is inactive; the permission of x_part below it is active, alone or beside a second one. */
function belowGlobal(second, anonymous) {
  const records = anonymousRecords(undefined, anonymous ? ['steps', 'parts', 'own'] : [], Boolean(second));
  delete records.accounts;
  Object.assign(records.steps, { adx_scope: SCOPE.global, statecode: 1, statuscode: 2 });
  delete records.steps.adx_parententitypermission;
  delete records.steps.adx_parentrelationship;
  if (second) Object.assign(records.own, second);
  return records;
}
for (const [name, second, expected] of [
  ['alone', undefined, { list: PAIR_ROWS, byId: 200, patch: 204 }],
  ['beside a second one with Read', {}, { list: ['both', 'person'], byId: 403, patch: 204 }],
  ['beside a second one with Read and Write', { adx_write: true }, { list: ['both', 'person'], byId: 403, patch: 403 }],
])
  // @test-kind security: recorded 2026-12-24 on a Power Pages site, two runs that agree: the direct parent permission has the Global scope and is inactive, its relationship is a lookup; what a signed-in visitor reads, changes, deletes and creates through /_api and what Liquid shows, alone and beside a second Contact permission
  test(`directly below an inactive Global permission, through /_api (${name})`, async (t) => {
    const directory = await writeExport(t, belowGlobal(second, false), RELATIONSHIPS, anonymousRole);
    const { app, api, liquid, write, findings } = await start(t, directory, { initial: anonymousState() });
    const stored = () => app.store.state.tables.x_part.find((entry) => entry.x_partid === pairId('foreign'));
    const counted = await api('x_parts?$select=x_name&$count=true');
    assert.deepEqual(names(counted), expected.list.toSorted());
    assert.equal(counted.body['@odata.count'], expected.list.length);
    assert.equal(
      (await liquid('parts')).rows,
      expected.list
        .toSorted()
        .map((row) => `${row};`)
        .join(''),
    );
    const foreign = `x_parts(${pairId('foreign')})`;
    // `neither` has no parent row.
    for (const row of ['foreign', 'neither'])
      assert.equal((await api(`x_parts(${pairId(row)})?$select=x_name`)).status, expected.byId, row);
    assert.equal((await write('PATCH', foreign, { x_name: 'changed' })).status, expected.patch);
    assert.equal(stored().x_name, expected.patch === 204 ? 'changed' : 'foreign');
    assert.equal((await write('DELETE', foreign)).status, 204);
    assert.equal(stored(), undefined);
    assert.equal((await write('POST', 'x_parts', { x_name: 'created' })).status, 204);
    const count = app.store.state.tables.x_part.length;
    const bound = await write('POST', 'x_parts', { x_name: 'bound', 'x_step@odata.bind': `/x_steps(${id('61')})` });
    assert.deepEqual([bound.status, bound.body.error.code], [403, '90040106']);
    assert.match(bound.body.error.message, /associate or disassociate table x_step to x_part/);
    assert.equal(app.store.state.tables.x_part.length, count);
    const finding = findings().find(({ entity }) => entity === 'x_part');
    assert.equal(finding.code, OPEN);
    assert.match(finding.message, /recorded for \/_api and Liquid\./);
  });

for (const [name, second, expected] of [
  ['alone', undefined, { list: PAIR_ROWS, byId: 200, patch: 204 }],
  ['beside a second one with Read', {}, { list: [], byId: 403, patch: 204 }],
  ['beside a second one with Read and Write', { adx_write: true }, { list: [], byId: 403, patch: 403 }],
])
  // @test-kind security: recorded 2026-12-24 on a Power Pages site, two runs that agree: the direct parent permission has the Global scope and is inactive, its relationship is a lookup; what a visitor who is not signed in reads, changes, deletes and creates, alone and beside a second Contact permission with the same web role
  test(`directly below an inactive Global permission, without a sign-in (${name})`, async (t) => {
    const directory = await writeExport(t, belowGlobal(second, true), RELATIONSHIPS, anonymousRole);
    const { api, liquid, write, findings } = await start(t, directory, { initial: anonymousState(), anonymous: true });
    const rows = expected.list.toSorted();
    const listed = await api('x_parts?$select=x_name');
    assert.equal(listed.status, 200);
    assert.deepEqual(names(listed), rows);
    assert.equal((await liquid('parts')).rows, rows.map((row) => `${row};`).join(''));
    for (const row of ['foreign', 'neither']) {
      const path = `x_parts(${pairId(row)})`;
      assert.equal((await api(`${path}?$select=x_name`)).status, expected.byId, row);
      assert.equal((await write('PATCH', path, { x_name: 'changed' })).status, expected.patch, row);
      assert.equal((await write('DELETE', path)).status, 204, row);
    }
    assert.equal((await write('POST', 'x_parts', { x_name: 'created' })).status, 204);
    const bound = await write('POST', 'x_parts', { x_name: 'bound', 'x_step@odata.bind': `/x_steps(${id('61')})` });
    assert.deepEqual([bound.status, bound.body.error.code], [403, '90040106']);
    assert.match(
      findings().find(({ entity }) => entity === 'x_part').message,
      /Visitors who are NOT signed in can read, change and delete these rows and create new ones too/,
    );
  });

for (const scope of ['global', 'account'])
  // @test-kind security+unproven: below an inactive permission a many-to-many relationship is recorded only for the Account scope and a child with only Read; a child with every right stays closed
  test(`a many-to-many relationship below an inactive ${scope} permission stays closed`, async (t) => {
    const records = writable(({ accounts, steps }) => {
      accounts.adx_scope = SCOPE[scope];
      steps.adx_parentrelationship = 'x_step_accts';
    });
    const site = await start(t, await writeExport(t, records));
    assert.deepEqual(await reached(site, 'x_step', '61'), NOTHING);
    assert.equal((await site.liquid('steps')).rows, '');
    const finding = site.findings().find(({ entity }) => entity === 'x_step');
    assert.equal(finding.code, CLOSED);
    assert.match(finding.message, /is many-to-many, and what the live site does then is not recorded/);
  });

// @test-kind security+unproven: below an inactive Global permission only the direct child is recorded; two levels below, the table stays closed, and only observed.tablePermissionOrphans unrestricted opens it
test('two levels below an inactive Global permission the table stays closed', async (t) => {
  const records = writable(({ accounts }) => (accounts.adx_scope = SCOPE.global));
  const directory = await writeExport(t, records);
  const site = await start(t, directory);
  assert.deepEqual(names(await site.api('x_steps?$select=x_name')), ALL);
  assert.deepEqual(await reached(site, 'x_part', '71'), NOTHING);
  assert.equal((await site.liquid('parts')).rows, '');
  const finding = site.findings().find(({ entity }) => entity === 'x_part');
  assert.equal(finding.code, 'PERMISSION_PARENT_DISABLED');
  assert.match(finding.message, /"Accounts" has the global scope, and what the live site does then is not recorded/);
  const open = await start(t, directory, { observed: UNRESTRICTED });
  assert.deepEqual(await reached(open, 'x_part', '71'), opened(FILLED));
});
