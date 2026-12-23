// @test-kind contract: how Mirage reports a permission below an inactive parent permission and what observed.tablePermissionOrphans, local copies and mirage inspect do with it; documented in mirage/docs/dataverse-parity.md#inactive-parents
import test from 'node:test';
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
const SCOPE = { global: 756150000, account: 756150002, parent: 756150003 };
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
    x_acct: mapping('x_acct', { x_account: lookup('account') }),
    x_item: mapping('x_item'),
    x_step: mapping(
      'x_step',
      { x_acct: lookup('x_acct'), x_item: lookup('x_item') },
      { x_acct: toOne('x_acct', 'x_acct'), x_item: toOne('x_item', 'x_item') },
    ),
    x_part: mapping('x_part', { x_step: lookup('x_step') }, { x_step: toOne('x_step', 'x_step') }),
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

async function writeExport(t, records = permissions(), relationships = RELATIONSHIPS) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-inactive-parent-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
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
    'portal/sitesetting.yml': ['x_step', 'x_item', 'x_part', 'x_piece']
      .map(
        (table) =>
          `- adx_name: Webapi/${table}/enabled\n  adx_value: "true"\n- adx_name: Webapi/${table}/fields\n  adx_value: "${table}id,x_name"\n`,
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
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await fs.writeFile(path.join(directory, name), content);
  }
  return directory;
}

async function start(t, directory, { observed, initial = state(), stateFile } = {}) {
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
  const { cookieHeader: cookie } = app.signIn(ME, { roles: ['Member'] });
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
    observedOrphanParent: { parentPermissionId: 'accounts', field: 'x_acct', readsOnly: true },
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
  // The other rights of such a permission are not recorded: by default it gives none.
  assert.equal(compilePermissionFetchXml(STEPS, { ...options, operation: 'update' }).permissionGranted, false);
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

// @test-kind unproven: no recording has a permission without its own web role below an active parent that is itself below an inactive one; the rule for the roles of a child is applied
test('two levels below an inactive permission, the role of an active parent counts', async (t) => {
  const records = permissions();
  delete records.parts.adx_entitypermission_webrole;
  const { api, findings } = await start(t, await writeExport(t, records));
  assert.deepEqual(names(await api('x_parts?$select=x_name')), FILLED);
  assert.match(findings()[1].message, /"Parts" has no active web role of its own, which is not recorded here/);
});

// @test-kind unproven: no recording has a chain of more than three permissions; the rule recorded for three levels is applied, one filled lookup per level
test('the recorded rule also holds for a fourth level', async (t) => {
  for (const observed of [undefined, { tablePermissionOrphans: 'unrestricted' }]) {
    const { api, liquid } = await start(t, await writeExport(t), { observed });
    assert.deepEqual(names(await api('x_pieces?$select=x_name')), FILLED);
    const { rows, xml } = await liquid('pieces');
    assert.equal(rows, 'foreign;mine;topless;');
    assert.match(xml, /<condition entityname="generated_alias_x_part_0" attribute="x_step" operator="not-null" \/>/);
  }
  const native = await start(t, await writeExport(t), {
    observed: { tablePermissionQueryPipeline: 'native-classic', odataPermissionQueryPipeline: 'native-classic' },
  });
  assert.deepEqual(names(await native.api('x_parts?$select=x_name')), FILLED);
  assert.equal((await native.liquid('parts')).rows, 'foreign;mine;topless;');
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
  [mark]: { field: 'x_step', readsOnly: true },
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
  // Beside others, only the others count: 15 joins and 27 filter links fit.
  for (const count of [15, 16, 27, 28]) {
    const expected = { list: count > 27, fetchXml: count > 15, byId: count > 15 };
    assert.deepEqual(refused(ordinary(count)), expected, `${count} alone`);
    assert.deepEqual(refused([...copies(LOOKUP_FILLED, 5), ...ordinary(count)]), expected, `${count} beside others`);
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
  const directory = await writeExport(t, records);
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
    /Mirage keeps the table closed, because its parent permission "Parts" is closed in Mirage/,
  );
});

test('the page inspection says which rows a permission below an inactive one gives', async (t) => {
  const { app } = await start(t, await writeExport(t));
  const { cookieHeader: cookie } = app.signIn(ME, { roles: ['Member'] });
  const read = async (page, table) => {
    const response = await fetch(`${app.url}/_sim/api/page-resources?path=/${page}/`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const { tables } = await response.json();
    const { allowed, scoped, reason } = tables.find(({ logicalName }) => logicalName === table).permissions.operations
      .read;
    return { allowed, scoped, reason };
  };
  assert.deepEqual(await read('steps', 'x_step'), {
    allowed: true,
    scoped: false,
    reason: 'Granted for all records by Steps.',
  });
  assert.deepEqual(await read('parts', 'x_part'), {
    allowed: true,
    scoped: true,
    reason: 'Granted only for records with a filled x_step lookup, whoever they belong to: Parts.',
  });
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
    'The parent permission "Accounts" of "Steps" is switched off in the portal export. The live site then shows ALL rows of x_step to every visitor who holds the permission "Steps". Mirage does the same. Its create, write, delete and append rights are not recorded, and Mirage refuses them. Switch "Steps" off too, or switch "Accounts" on.',
  );
  assert.equal(higher.code, OPEN);
  assert.equal(path.basename(higher.file), 'parts.tablepermission.yml');
  assert.equal(
    higher.message,
    'The permission "Accounts", 2 levels above "Parts", is switched off in the portal export. The live site then shows all rows of x_part with a filled x_step lookup, whoever they belong to, to every visitor who holds the permission "Parts". Mirage does the same. Switch "Parts" off too, or switch "Accounts" on.',
  );
  assert.equal(path.basename(deep.file), 'pieces.tablepermission.yml');
  assert.match(deep.message, /3 levels above "Pieces".*A chain this deep is not recorded/);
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

// @test-kind security: rights that no recording covers are not opened by an inactive parent permission
test('an inactive permission opens only reads of the tables below it', async (t) => {
  const records = permissions();
  Object.assign(records.parts, { adx_create: true, adx_write: true, adx_delete: true });
  const { api, write } = await start(t, await writeExport(t, records));
  for (const [method, route, body] of [
    ['POST', 'x_steps', { x_name: 'new' }],
    ['PATCH', `x_steps(${id('61')})`, { x_name: 'changed' }],
    ['DELETE', `x_steps(${id('61')})`],
    ['POST', 'x_parts', { x_name: 'new' }],
    ['PATCH', `x_parts(${id('71')})`, { x_name: 'changed' }],
    ['DELETE', `x_parts(${id('71')})`],
  ])
    assert.equal((await write(method, route, body)).status, 403, method);
  assert.deepEqual(names(await api('x_steps?$select=x_name')), ALL);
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
  const directory = await writeExport(t);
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
  const directory = await writeExport(t);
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
