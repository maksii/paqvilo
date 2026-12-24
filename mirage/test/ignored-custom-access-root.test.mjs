// @test-kind security+unproven: what an ignored Custom Access permission and the Parent ones below it give; the tests that hold recorded answers name the recording
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { joinedViewSite, view } from './support/joined-view-site.mjs';
import { basicForm, CONTACT, rowId, ticketSite } from './support/ticket-forms-site.mjs';

const id = (tail) => `40000000-0000-4000-8000-0000000000${tail}`;
const [ME, CASE, OTHER_CASE, PART, PIECE, OPEN] = ['0c', '61', '62', '71', '81', '91'].map(id);
const ALL = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
const TABLES = ['x_case', 'x_part', 'x_piece', 'x_open'];
const CLOSED = ['x_case', 'x_part', 'x_piece'];
const PIPELINES = {
  default: undefined,
  'native-classic': { tablePermissionQueryPipeline: 'native-classic', odataPermissionQueryPipeline: 'native-classic' },
};
const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const toOne = (entity) => ({ entity, from: entity, to: `${entity}id`, many: false });
const toMany = (entity, column) => ({ entity, from: `${column}id`, to: column, many: true });
const fetchOf = (table, body = '') =>
  `<fetch><entity name="${table}"><attribute name="x_name"/>${body}</entity></fetch>`;
const nameIs = (table, value) =>
  `<fetch><entity name="${table}"><filter><condition attribute="x_name" operator="eq" value="${value}"/></filter></entity></fetch>`;
const joined = (table) =>
  `<link-entity name="${table}" from="${table}id" to="${table}" alias="j"><attribute name="x_name"/></link-entity>`;

/** Custom Access on x_case (its filter fits "mine"), a Parent scope on x_part below it and one on x_piece below that. */
async function start(t, observed, edit = () => {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-custom-root-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const queries = Object.fromEntries(TABLES.map((name) => [name, fetchOf(name)]));
  for (const name of CLOSED) queries[`joined-${name}`] = fetchOf('x_open', joined(name));
  const branches = Object.entries(queries).map(
    ([name, xml]) =>
      `{% when "${name}" %}{% fetchxml q %}${xml}{% endfetchxml %}{% for r in q.results.entities %}{{ r.x_name }}|{{ r["j.x_name"] }};{% endfor %}`,
  );
  const ids = { x_case: CASE, x_part: PART, x_piece: PIECE, x_open: OPEN };
  for (const name of TABLES) branches.push(`{% when "one-${name}" %}{{ entities['${name}']['${ids[name]}'].x_name }}`);
  const files = {
    'website.yml': `adx_websiteid: ${id('01')}\nadx_name: Contoso`,
    'webrole.yml': `- adx_webroleid: ${id('70')}\n  adx_name: Member`,
    'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
    'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
    'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'home.webtemplate.source.html': `<main>{% case request.params.q %}${branches.join('')}{% endcase %}</main>`,
    'sitesetting.yml': TABLES.map(
      (name) =>
        `- adx_name: Webapi/${name}/enabled\n  adx_value: 'true'\n- adx_name: Webapi/${name}/fields\n  adx_value: '${name}id,x_name,x_case,x_part,x_piece,x_parts,x_opens'`,
    ).join('\n'),
  };
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(directory, name), content);
  const permission = (entity, scope) => ({ id: `on-${entity}`, entity, operations: ALL, roles: ['Member'], ...scope });
  const below = (entity) => ({ scope: 'parent', parentPermissionId: `on-${entity}`, relationship: toOne(entity) });
  const table = (name, lookups, more = {}) => ({
    entitySet: `${name}s`,
    idColumn: `${name}id`,
    nameColumn: 'x_name',
    fields: { x_name: text, ...Object.fromEntries(lookups.map((target) => [target, lookup(target)])) },
    relationships: { ...Object.fromEntries(lookups.map((target) => [target, toOne(target)])), ...more },
  });
  const ref = (table, key) => ({ [table]: { id: key, logical_name: table } });
  const permissions = [
    permission('x_case', {
      scope: 'custom',
      imported: true,
      permissionFetchXml: nameIs('x_case', 'mine'),
    }),
    permission('x_part', below('x_case')),
    permission('x_piece', below('x_part')),
    permission('x_open', { scope: 'global' }),
  ];
  edit(permissions);
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    ...(observed && { observed: { ...observed, evidence: 'Invented site of the Custom Access root' } }),
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce', associationPermissions: 'enforce' },
      simulator: { permissionSource: 'configured', contactRoles: [{ contactId: ME, roleId: id('70') }] },
      permissions,
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname', fields: { fullname: text } },
        x_case: table('x_case', [], { x_parts: toMany('x_part', 'x_case') }),
        x_part: table('x_part', ['x_case'], { x_opens: toMany('x_open', 'x_part') }),
        x_piece: table('x_piece', ['x_part']),
        x_open: table('x_open', ['x_case', 'x_part', 'x_piece']),
      },
      tables: {
        contact: [{ contactid: ME, fullname: 'Invented', statecode: 0 }],
        x_case: [
          { x_caseid: CASE, x_name: 'mine' },
          { x_caseid: OTHER_CASE, x_name: 'other' },
        ],
        x_part: [{ x_partid: PART, x_name: 'part', ...ref('x_case', CASE) }],
        x_piece: [{ x_pieceid: PIECE, x_name: 'piece', ...ref('x_part', PART) }],
        x_open: [
          { x_openid: OPEN, x_name: 'open', ...ref('x_part', PART), ...ref('x_piece', PIECE), ...ref('x_case', CASE) },
        ],
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const { cookieHeader: cookie } = app.signIn(ME, { roles: ['Member'] });
  const headers = { cookie, 'content-type': 'application/json', __RequestVerificationToken: app.csrf };
  const call = async (method, route, body) => {
    const response = await fetch(`${app.url}/_api/${route}`, { method, headers, body: body && JSON.stringify(body) });
    const answer = JSON.parse((await response.text()) || '{}');
    return `${response.status} ${answer.error?.code ?? ''}`;
  };
  const page = async (q) =>
    /<main>([^]*)<\/main>/.exec(await (await fetch(`${app.url}/?q=${q}`, { headers })).text())[1];
  const rows = () => structuredClone(TABLES.map((name) => app.store.state.tables[name]));
  return { app, call, page, rows };
}

/** Asserts the answers of `requests`, each [method, path, body, status and code], and that no row changed. */
async function refused({ call, rows }, requests) {
  const before = rows();
  for (const [method, route, body, answer] of requests)
    assert.equal(await call(method, route, body), answer, `${method} ${route} ${JSON.stringify(body ?? '')}`);
  assert.deepEqual(rows(), before);
}
const NO_READ = '403 90040120';
const NO_CREATE = '403 90040103';
const NO_LINK = '403 90040106';
const named = (more) => ({ x_name: 'new', ...more });
const below = (key) => named({ 'x_case@odata.bind': `/x_cases(${key})` });

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  // @test-kind security+observation: recorded 2026-12-24 on a Power Pages site with standard authorization, two runs: a Custom Access permission with all rights gives a signed-in contact no create and no read of a row that fits its filter, and the Parent permission below it gives no create, without a parent, below that row and below another one
  test(`an ignored Custom Access permission and the Parent one below it give no create and no read (${pipeline})`, async (t) => {
    await refused(await start(t, observed), [
      ['POST', 'x_cases', named(), NO_CREATE],
      ['POST', 'x_parts', named(), NO_CREATE],
      ['POST', 'x_parts', below(CASE), NO_CREATE],
      ['POST', 'x_parts', below(OTHER_CASE), NO_CREATE],
      ['GET', `x_cases(${CASE})?$select=x_name`, undefined, NO_READ],
    ]);
  });

  // @test-kind security+unproven: the other requests, and the second Parent permission of the chain, are not recorded: nothing is granted there either
  test(`nothing below an ignored Custom Access permission is granted in any other request (${pipeline})`, async (t) => {
    const site = await start(t, observed);
    const keys = { x_case: CASE, x_part: PART, x_piece: PIECE };
    await refused(site, [
      ...Object.entries(keys).flatMap(([table, key]) => [
        ['GET', `${table}s?$select=x_name&$count=true`, undefined, NO_READ],
        ['GET', `${table}s?$apply=aggregate($count as n)`, undefined, NO_READ],
        ['GET', `${table}s?fetchXml=${encodeURIComponent(fetchOf(table))}`, undefined, NO_READ],
        ['GET', `${table}s(${key})?$select=x_name`, undefined, NO_READ],
        ['PATCH', `${table}s(${key})`, named(), '403 90040102'],
        ['DELETE', `${table}s(${key})`, undefined, '403 90040104'],
        ['GET', `x_opens?$select=x_name&$expand=${table}($select=x_name)`, undefined, NO_READ],
        ['GET', `x_opens(${OPEN})?$select=x_name&$expand=${table}($select=x_name)`, undefined, NO_READ],
        ['GET', `x_opens?fetchXml=${encodeURIComponent(fetchOf('x_open', joined(table)))}`, undefined, NO_READ],
        ['PATCH', `x_opens(${OPEN})`, { [`${table}@odata.bind`]: `/${table}s(${key})` }, NO_LINK],
        ['PUT', `x_opens(${OPEN})/${table}/$ref`, { '@odata.id': `/_api/${table}s(${key})` }, NO_LINK],
        ['DELETE', `x_opens(${OPEN})/${table}/$ref`, undefined, NO_LINK],
      ]),
      ['POST', 'x_pieces', named(), NO_CREATE],
      ['POST', 'x_pieces', named({ 'x_part@odata.bind': `/x_parts(${PART})` }), NO_CREATE],
      ['POST', `x_cases(${CASE})/x_parts`, named(), NO_CREATE],
      ['DELETE', `x_cases(${CASE})/x_parts(${PART})/$ref`, undefined, NO_LINK],
      ['GET', `x_cases(${CASE})/x_parts?$select=x_name`, undefined, NO_READ],
    ]);
    for (const table of CLOSED)
      assert.deepEqual([await site.page(table), await site.page(`one-${table}`)], ['', ''], table);
  });

  // @test-kind security+unproven: a table joined in Liquid is recorded as open without a permission on it and without Read; beside a permission with Read that gives nothing it stays closed
  test(`Liquid shows no row of a joined table whose only permission with Read is ignored (${pipeline})`, async (t) => {
    const { app, page } = await start(t, observed);
    for (const table of CLOSED) assert.equal(await page(`joined-${table}`), '', table);
    const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
    const told = diagnostics.filter(({ code }) => code === 'PERMISSION_JOIN_NOT_RECORDED').map(({ table }) => table);
    assert.deepEqual(told.toSorted(), CLOSED);
    const orphan = await start(t, observed, (permissions) => {
      permissions[1].parentPermissionId = 'missing';
    });
    for (const table of ['x_part', 'x_piece']) assert.equal(await orphan.page(`joined-${table}`), '', table);
  });

  // @test-kind security+observation: recorded 2026-12-23 on a Power Pages site, two runs: Liquid reads a joined table on which the visitor has no permission, or none with Read
  test(`Liquid shows the rows of a joined table without a permission with Read (${pipeline})`, async (t) => {
    const { page } = await start(t, observed, (permissions) => {
      permissions.splice(1, 2, {
        ...permissions[3],
        id: 'on-x_part',
        entity: 'x_part',
        operations: ['create', 'update'],
      });
    });
    assert.equal(await page('joined-x_part'), 'open|part;');
    assert.equal(await page('joined-x_piece'), 'open|piece;');
  });

  // @test-kind security+unproven: the grids of these tables are not recorded: a list, an entityview and a subgrid show no row
  test(`a list, an entityview and a subgrid below an ignored Custom Access permission show no row (${pipeline})`, async (t) => {
    const rowsOf = (root) => view('', { root, columns: ['x_name'] });
    const site = await joinedViewSite(t, {
      observed,
      views: { root: rowsOf('x_case'), child: rowsOf('x_acct') },
      subgrids: { Cases: { view: rowsOf('x_case'), relationship: 'x_item_cases' } },
      edit: (state) => {
        const [item, reference, root, child] = state.permissions;
        const custom = { scope: 'custom', imported: true, permissionFetchXml: nameIs('x_case', 'X1') };
        const parent = { scope: 'parent', parentPermissionId: root.id, relationship: toOne('x_case') };
        state.permissions = [item, reference, { ...root, ...custom }, { ...child, ...parent }];
      },
    });
    for (const key of ['root', 'child']) {
      assert.deepEqual((await site.list(key)).body, { AccessDenied: true }, key);
      assert.deepEqual((await site.entityview(key)).rows, [], key);
    }
    assert.deepEqual((await site.subgrid('Cases')).body, { AccessDenied: true });
  });
}

const [ROLE, ROOT, CHILD] = [1, 2, 3].map((number) => rowId('f', number));
const RIGHTS = ['read', 'create', 'write', 'delete', 'append', 'appendto'];
/** The basic forms of x_customer, which has the Custom Access permission, and of x_ticket below it. */
const FORMS = {
  'new-root': ['x_customer', 'insert'],
  'new-child': ['x_ticket', 'insert'],
  'edit-root': ['x_customer', 'edit'],
  'edit-child': ['x_ticket', 'edit'],
};
async function formSite(t) {
  const permission = (key, table, scope, more) =>
    Object.entries({
      adx_entitypermissionid: key,
      adx_entityname: table,
      adx_entitylogicalname: table,
      adx_scope: scope,
      adx_entitypermission_webrole: `[${ROLE}]`,
      ...Object.fromEntries(RIGHTS.map((right) => [`adx_${right}`, true])),
      ...more,
    })
      .map(([name, value]) => `${name}: ${value}`)
      .join('\n');
  const cases = Object.keys(FORMS).map((form) => `{% when "${form}" %}{% entityform name: "${form}" %}`);
  const modes = { insert: 100000000, edit: 100000001 };
  return ticketSite(t, {
    liquid: `{% case request.params.form %}${cases.join('')}{% endcase %}`,
    files: {
      ...Object.fromEntries(
        Object.entries(FORMS).map(([form, [table, mode]]) => [
          `${form}.basicform.yml`,
          basicForm(form, mode).replace('adx_entityname: x_ticket', `adx_entityname: ${table}`),
        ]),
      ),
      'webrole.yml': `- adx_webroleid: ${ROLE}\n  adx_name: Member`,
      'root.tablepermission.yml': permission(ROOT, 'x_customer', 756150005, {
        adx_permissionfetchxml: `'${nameIs('x_customer', 'Contoso')}'`,
      }),
      'child.tablepermission.yml': permission(CHILD, 'x_ticket', 756150003, {
        adx_parententitypermission: ROOT,
        adx_parentrelationship: 'x_customer_tickets',
      }),
    },
    schemas: Object.fromEntries(
      Object.entries(FORMS).map(([form, [entity, mode]]) => [
        form,
        { entity, mode: modes[mode], fields: [{ name: 'x_name', type: 'text', label: 'Name' }] },
      ]),
    ),
    mutate: (initial) => {
      initial.permissions = [];
      const contactRoles = [{ contactId: CONTACT, roleId: ROLE }];
      Object.assign(initial.simulator, { permissionSource: 'exported', contactRoles });
    },
  });
}
async function assertNoForm(site, form) {
  const [table] = FORMS[form];
  const html = await site.page(`/?form=${form}&id=${rowId(table === 'x_customer' ? 'a' : 'd', 1)}`);
  assert.match(html, /You don(?:'|&#39;)t have the appropriate permissions\./, form);
  assert.doesNotMatch(html, /id="x_name"/, form);
}

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: the insert form of the table with the ignored Custom Access permission is not shown, and the page says why
test('an insert form of a table with an ignored Custom Access permission is not shown', async (t) => {
  await assertNoForm(await formSite(t), 'new-root');
});

// @test-kind security+unproven: the insert form of the table below, the edit forms and a save without the page are not recorded
test('no other form below an ignored Custom Access permission is shown, and no save creates a row', async (t) => {
  const site = await formSite(t);
  const before = [site.rows('x_customer'), site.rows('x_ticket')];
  for (const form of ['new-child', 'edit-root', 'edit-child']) await assertNoForm(site, form);
  for (const form of ['new-root', 'new-child']) {
    const answer = await site.api(`/__sim/forms/entityform/${form}/submit`, 'POST', { values: { x_name: 'new' } });
    assert.equal(answer.status, 403, form);
  }
  assert.deepEqual([site.rows('x_customer'), site.rows('x_ticket')], before);
});
