// @test-kind contract: the Dataverse API reads and writes the platform's own tables of an enhanced data model site (powerpagesite, powerpagesitelanguage, powerpagecomponent, powerpagesusermapping), and a changed component changes the portal.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { sharedOverlay } from '../lib/shared-organization.mjs';
import { managementOverlay, powerPagesTables } from '../lib/model-driven/power-pages.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const guid = (n) => `5a000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [SITE, LANGUAGE, ROLE, PERMISSION, PAGE, ME, PARENT, CHILD, SETTING] = [1, 2, 3, 4, 12, 90, 91, 92, 99].map(guid);
const xmlText = (value) =>
  String(value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const component = (id, type, name, content, more = '') => [
  `powerpagecomponents/${id}/powerpagecomponent.xml`,
  `<powerpagecomponent powerpagecomponentid="${id}"><content>${xmlText(JSON.stringify(content))}</content><name>${xmlText(name)}</name><powerpagecomponenttype>${type}</powerpagecomponenttype><powerpagesiteid><powerpagesiteid>${SITE}</powerpagesiteid></powerpagesiteid>${more}<statecode>0</statecode><statuscode>1</statuscode></powerpagecomponent>`,
];
const RIGHTS = { read: true, create: false, write: false, delete: false, append: false, appendto: false };
const accountPermission = (scope) => ({
  entitylogicalname: 'account',
  entityname: 'Accounts',
  ...scope,
  ...RIGHTS,
  adx_entitypermission_webrole: [ROLE],
});
const GLOBAL_SCOPE = { scope: 756150000 };
const siteContent = { defaultlanguage: LANGUAGE, enhancedauthorization: 0, website_language: 1033 };
const pageLanguage = `<powerpagesitelanguageid><powerpagesitelanguageid>${LANGUAGE}</powerpagesitelanguageid></powerpagesitelanguageid>`;
const enhancedSite = (permission = accountPermission(GLOBAL_SCOPE)) =>
  Object.fromEntries([
    [
      'Assets/powerpagesites.xml',
      `<powerpagesites><powerpagesite powerpagesiteid="${SITE}"><content>${xmlText(JSON.stringify(siteContent))}</content><datamodelversion>2.0</datamodelversion><enhancedauthorization>0</enhancedauthorization><name>Contoso</name><primarydomainname>contoso.example.test</primarydomainname><statecode>0</statecode><statuscode>1</statuscode></powerpagesite></powerpagesites>`,
    ],
    [
      'Assets/powerpagesitelanguages.xml',
      `<powerpagesitelanguages><powerpagesitelanguage powerpagesitelanguageid="${LANGUAGE}"><content>{"publishingstate":null}</content><displayname>English</displayname><languagecode>en-US</languagecode><lcid>1033</lcid><name>English</name><powerpagesiteid><powerpagesiteid>${SITE}</powerpagesiteid></powerpagesiteid><statecode>0</statecode><statuscode>1</statuscode></powerpagesitelanguage></powerpagesitelanguages>`,
    ],
    component(guid(10), 8, 'Main', { source: '<h1>Hello</h1>' }),
    component(guid(11), 6, 'Main', { type: '756150001', webtemplateid: guid(10), usewebsiteheaderandfooter: false }),
    component(
      PAGE,
      2,
      'Home',
      { partialurl: '/', isroot: true, pagetemplateid: guid(11), displayorder: 1 },
      pageLanguage,
    ),
    component(ROLE, 11, 'Authenticated Users', { authenticatedusersrole: true, anonymoususersrole: false }),
    component(PERMISSION, 18, 'Accounts', permission),
    component(guid(20), 9, 'Webapi/account/enabled', { value: 'true' }),
    component(guid(21), 9, 'Webapi/account/fields', { value: 'accountid,name' }),
    component(guid(22), 9, 'Webapi/powerpagecomponent/enabled', { value: 'true' }),
    component(guid(23), 9, 'Webapi/powerpagecomponent/fields', { value: 'name,content' }),
  ]);
const STANDARD = {
  'website.yml': 'adx_websiteid: site\nadx_name: Standard\n',
  'Home.webpage.yml': `adx_webpageid: ${PAGE}\nadx_name: Home\nadx_partialurl: /\n`,
};

async function start(t, files, { permissions, own = {} } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-site-components-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, 'site', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  const contact = { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' };
  const account = { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' };
  const accounts = [
    { accountid: PARENT, name: 'Parent', statecode: 0 },
    {
      accountid: CHILD,
      name: 'Child',
      parentaccountid: { id: PARENT, logical_name: 'account', name: 'Parent' },
      statecode: 0,
    },
  ];
  const run = async (initial) => {
    const sim = await createSimulator({
      sourceDir: path.join(root, 'site'),
      stateFile: path.join(root, 'state.json'),
      projectRoot: root,
      watch: false,
      dataverse: { enabled: true, tls: false, port: 0, tds: { enabled: false } },
      ...(initial ? { initial } : {}),
    });
    ownedFixture(t).add(() => sim.close());
    const status = await (await fetch(`${sim.url}/_sim/api/status`)).json();
    const registered = await (
      await fetch(`${sim.url}/_sim/api/dataverse/applications`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sim-csrf': status.csrf },
        body: JSON.stringify({ displayName: 'Invented client', roles: ['System Administrator'] }),
      })
    ).json();
    const { origin, tenantId } = status.dataverse;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: registered.appId,
      client_secret: registered.secret,
      scope: `${origin}/.default`,
    });
    const { access_token: token } = await (
      await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, { method: 'POST', body })
    ).json();
    const organization = async (method, query, value) => {
      const response = await fetch(`${origin}/api/data/v9.2/${query}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(value ? { 'content-type': 'application/json' } : {}) },
        ...(value ? { body: JSON.stringify(value) } : {}),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };
    const portal = async (route, options) => {
      const response = await fetch(sim.url + route, options);
      return { status: response.status, body: await response.json() };
    };
    return { sim, organization, portal };
  };
  const initial = {
    mappings: { contact, account, ...own.mappings },
    tables: {
      contact: [
        {
          contactid: ME,
          fullname: 'Me',
          statecode: 0,
          parentcustomerid: { id: PARENT, logical_name: 'account', name: 'Parent' },
        },
      ],
      account: accounts,
      ...own.tables,
    },
    ...(permissions ? { permissions } : {}),
    settings: { permissionMode: 'enforce' },
    simulator: {
      mode: 'local',
      pageMode: 'local',
      permissionSource: permissions ? 'configured' : 'exported',
      identityScope: 'configured',
      identity: { id: ME, contactId: ME, accountId: PARENT, roles: ['Authenticated Users'] },
      live: {},
      endpoints: [],
    },
  };
  return { ...(await run(initial)), again: () => run() };
}

const componentOf = (id) => `powerpagecomponents(${id})`;
const contentOf = async (organization, id) =>
  JSON.parse((await organization('GET', `${componentOf(id)}?$select=content`)).body.content);

// @test-kind observation: live list-bg-enhanced c-look, 2026-12-25, two runs: the columns, the content's names and the definitions of the site tables.
test('the site tables of an enhanced export are readable through the Dataverse API', async (t) => {
  const { organization } = await start(t, enhancedSite());
  const { body: site } = await organization('GET', `powerpagesites(${SITE})`);
  assert.deepEqual(
    [site.name, site.datamodelversion, site.primarydomainname, site.enhancedauthorization, JSON.parse(site.content)],
    ['Contoso', '2.0', 'contoso.example.test', 0, siteContent],
  );
  const { body: language } = await organization('GET', `powerpagesitelanguages(${LANGUAGE})`);
  assert.deepEqual(
    [language.displayname, language.languagecode, language.lcid, language._powerpagesiteid_value, language.content],
    ['English', 'en-US', 1033, SITE, '{"publishingstate":null}'],
  );
  assert.deepEqual(await contentOf(organization, PERMISSION), accountPermission(GLOBAL_SCOPE));
  const { body: page } = await organization(
    'GET',
    `${componentOf(PAGE)}?$select=name,content,powerpagecomponenttype,statuscode,_powerpagesitelanguageid_value&$expand=powerpagesiteid($select=name)`,
  );
  assert.deepEqual(
    [page.name, page.powerpagecomponenttype, page.statuscode, page.powerpagesiteid.name],
    ['Home', 2, 1, 'Contoso'],
  );
  assert.equal(page._powerpagesitelanguageid_value, LANGUAGE);
  assert.ok(!page.content.includes(LANGUAGE), 'the language is a column of the row, not a part of its content');
  for (const [table, schemaName] of [
    ['powerpagesite', 'powerpagesite'],
    ['powerpagesitelanguage', 'powerpagesitelanguage'],
    ['powerpagecomponent', 'powerpagecomponent'],
    ['powerpagesusermapping', 'PowerPagesUserMapping'],
  ]) {
    const { body } = await organization(
      'GET',
      `EntityDefinitions(LogicalName='${table}')?$select=SchemaName,OwnershipType,EntitySetName`,
    );
    assert.deepEqual([body.SchemaName, body.OwnershipType, body.EntitySetName], [schemaName, 'UserOwned', `${table}s`]);
    const { body: privileges } = await organization(
      'GET',
      `privileges?$select=name&$filter=name eq 'prvRead${schemaName}'`,
    );
    assert.equal(privileges.value.length, 1, `prvRead${schemaName}`);
  }
  assert.equal((await organization('GET', 'powerpagesusermappings')).status, 200);
  const { body: siteLookup } = await organization(
    'GET',
    "EntityDefinitions(LogicalName='powerpagesusermapping')/Attributes(LogicalName='siteid')/Microsoft.Dynamics.CRM.LookupAttributeMetadata?$select=Targets",
  );
  assert.deepEqual(siteLookup.Targets, ['powerpagesite']);
});

test('a table permission that is edited as a component changes the portal', async (t) => {
  const { organization, portal, again, sim } = await start(t, enhancedSite());
  const read = () => portal('/_api/accounts?$select=name&$orderby=name');
  assert.deepEqual(
    (await read()).body.value.map((row) => row.name),
    ['Child', 'Parent'],
  );
  const content = { ...accountPermission(GLOBAL_SCOPE), read: false, create: true };
  const written = await organization('PATCH', componentOf(PERMISSION), { content: JSON.stringify(content) });
  assert.equal(written.status, 204);
  assert.equal((await read()).status, 403);
  // The view of the same component has the change, and a write to it reaches the component.
  const view = `mspp_entitypermissions(${PERMISSION})`;
  const { body: permission } = await organization('GET', `${view}?$select=mspp_read,mspp_create`);
  assert.deepEqual([permission.mspp_read, permission.mspp_create], [false, true]);
  assert.equal((await organization('PATCH', view, { mspp_read: true })).status, 204);
  assert.deepEqual(await contentOf(organization, PERMISSION), { ...content, read: true });
  assert.equal((await read()).status, 200);
  // Inactive, the component grants nothing, and its status reason follows its state.
  assert.equal((await organization('PATCH', componentOf(PERMISSION), { statecode: 1, statuscode: 2 })).status, 204);
  assert.equal((await read()).status, 403);
  const { body: inactive } = await organization('GET', `${componentOf(PERMISSION)}?$select=statecode,statuscode`);
  assert.deepEqual([inactive.statecode, inactive.statuscode], [1, 2]);
  await sim.close();
  const restarted = await again();
  assert.deepEqual(await contentOf(restarted.organization, PERMISSION), { ...content, read: true });
  assert.equal((await restarted.portal('/_api/accounts?$select=name')).status, 403);
});

test('components are created and deleted as records of the site', async (t) => {
  const { organization } = await start(t, enhancedSite());
  const created = await organization('POST', 'powerpagecomponents', {
    powerpagecomponentid: SETTING,
    name: 'Search/Enabled',
    powerpagecomponenttype: 9,
    content: '{"value":"false"}',
    'powerpagesiteid@odata.bind': `/powerpagesites(${SITE})`,
  });
  assert.equal(created.status, 204);
  const view = `mspp_sitesettings(${SETTING})?$select=mspp_name,mspp_value`;
  const { body: setting } = await organization('GET', view);
  assert.deepEqual([setting.mspp_name, setting.mspp_value], ['Search/Enabled', 'false']);
  assert.equal((await organization('DELETE', componentOf(SETTING))).status, 204);
  assert.equal((await organization('GET', view)).status, 404);
  assert.equal((await organization('DELETE', `powerpagesites(${SITE})`)).status, 501);
});

test('component writes that Mirage cannot follow are refused and change nothing', async (t) => {
  const { organization } = await start(t, enhancedSite());
  for (const content of ['text', '[1]', 'null']) {
    const refused = await organization('PATCH', componentOf(PERMISSION), { content });
    assert.equal(refused.status, 501, content);
  }
  assert.equal((await organization('PATCH', componentOf(PERMISSION), { powerpagecomponenttype: 9 })).status, 501);
  assert.deepEqual(await contentOf(organization, PERMISSION), accountPermission(GLOBAL_SCOPE));
});

test('component rows that a project supplies itself stay', async (t) => {
  const own = { powerpagecomponentid: SETTING, name: 'Own row', powerpagecomponenttype: 9 };
  const mapping = {
    entitySet: 'powerpagecomponents',
    idColumn: 'powerpagecomponentid',
    nameColumn: 'name',
    fields: { name: { type: 'string' }, powerpagecomponenttype: { type: 'integer' } },
  };
  const { organization } = await start(t, enhancedSite(), {
    own: { mappings: { powerpagecomponent: mapping }, tables: { powerpagecomponent: [own] } },
  });
  const { status, body } = await organization('GET', 'powerpagecomponents?$select=name');
  assert.equal(status, 200);
  assert.deepEqual(
    body.value.map((row) => row.name),
    ['Own row'],
  );
});

test('a standard export has no component tables', async (t) => {
  const { organization } = await start(t, STANDARD);
  for (const set of ['powerpagesites', 'powerpagecomponents'])
    assert.equal((await organization('GET', set)).status, 404, set);
});

// @test-kind security: a portal visitor with every right on the component table cannot rewrite the site's own permissions.
test('a portal visitor cannot change a component', async (t) => {
  const { sim, organization } = await start(t, enhancedSite(), {
    permissions: [
      {
        id: 'components',
        entity: 'powerpagecomponent',
        scope: 'global',
        roles: ['Authenticated Users'],
        operations: ['read', 'create', 'update', 'delete'],
      },
    ],
  });
  for (const [method, body] of [['PATCH', '{"content":"{}"}'], ['DELETE']]) {
    const response = await fetch(`${sim.url}/_api/${componentOf(PERMISSION)}`, {
      method,
      headers: { 'content-type': 'application/json', __RequestVerificationToken: sim.csrf },
      ...(body ? { body } : {}),
    });
    assert.equal(response.status, 501, method);
  }
  assert.deepEqual(await contentOf(organization, PERMISSION), accountPermission(GLOBAL_SCOPE));
});

test('in a shared organization the change of a component names its site', () => {
  const portal = { format: 'enhanced', website: { id: SITE, name: 'Contoso' }, records: [] };
  const table = powerPagesTables(portal).powerpagecomponent;
  const row = {
    powerpagecomponentid: SETTING,
    name: 'Search/Enabled',
    powerpagecomponenttype: 9,
    content: '{"value":"false"}',
    powerpagesiteid: { id: SITE, logical_name: 'powerpagesite' },
  };
  assert.deepEqual(sharedOverlay(managementOverlay, table, row, {}), {
    kind: 'sitesetting',
    id: SETTING,
    name: 'Search/Enabled',
    powerpagecomponenttype: 9,
    value: 'false',
    _website: SITE,
  });
});

test('an account permission through account_parent_account works without a Solution', async (t) => {
  const permission = accountPermission({ scope: 756150002, accountrelationship: 'account_parent_account' });
  const { sim, portal } = await start(t, enhancedSite(permission));
  const { diagnostics } = await (await fetch(`${sim.url}/_sim/api/diagnostics`)).json();
  assert.deepEqual(
    diagnostics.filter(({ code }) => code.startsWith('PERMISSION_')),
    [],
  );
  const { status, body } = await portal('/_api/accounts?$select=name');
  assert.equal(status, 200);
  assert.deepEqual(
    body.value.map((row) => row.name),
    ['Child'],
  );
});
