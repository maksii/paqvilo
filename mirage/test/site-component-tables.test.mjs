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

// A Solution that has the contact table: it brings the platform's relationship to the web roles along.
const CONTACT_SOLUTION = `<ImportExportXml><Entities><Entity><Name>contact</Name><EntityInfo><entity Name="contact"><attributes>
<attribute PhysicalName="x_note"><Type>nvarchar</Type><Name>x_note</Name><LogicalName>x_note</LogicalName></attribute>
</attributes></entity></EntityInfo></Entity></Entities></ImportExportXml>`;

async function start(t, files, { permissions, own = {}, second, solution } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-site-components-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [folder, contents] of Object.entries({ site: files, second: second ?? {} }))
    for (const [name, content] of Object.entries(contents)) {
      const file = path.join(root, folder, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
  const solutionFile = path.join(root, 'solution.xml');
  if (solution) await fs.writeFile(solutionFile, solution);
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
      ...(solution ? { solutionRoots: [solutionFile] } : {}),
      ...(second ? { additionalPortals: [{ sourceDir: path.join(root, 'second'), port: 0 }] } : {}),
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
    const organization = async (method, query, value, headers = {}) => {
      const response = await fetch(`${origin}/api/data/v9.2/${query}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(value ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        ...(value ? { body: JSON.stringify(value) } : {}),
      });
      const text = await response.text();
      return { status: response.status, body: text && !text.startsWith('<') ? JSON.parse(text) : text || null };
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
      ...own.simulator,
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

const enabled = (files) =>
  Object.fromEntries(
    Object.entries(files).map(([name, content]) => [
      name,
      content.replace('<enhancedauthorization>0<', '<enhancedauthorization>3<'),
    ]),
  );
const firstRead = (site) =>
  fetch(`${site.url}/_api/accounts?$select=name`, { headers: { cookie: site.signIn(ME).cookieHeader } });
const MEMBERSHIPS = 'powerpagecomponent_mspp_webrole_contactset';

// @test-kind observation: online-behaviour-parity list-bh-notelinks facts to facts5, live reads of 2026-12-25: the set names, the refusal of a read by key, the states of mappings and record filters, and link tables read in full by a user without rights on the linked tables.
test('link tables, user mappings and record filters read as the organization has them', async (t) => {
  const { sim, organization } = await start(t, enabled(enhancedSite()));
  assert.equal((await firstRead(sim)).status, 200);
  const { body: mappings } = await organization(
    'GET',
    'powerpagesusermappings?$select=statecode,statuscode,_systemuser_value',
  );
  assert.deepEqual(
    mappings.value.map((row) => [row.statecode, row.statuscode]),
    [[0, 1]],
  );
  const { body: filters } = await organization('GET', 'recordfilters?$select=uniquename,statecode,statuscode');
  assert.ok(filters.value.length > 0);
  for (const row of filters.value) {
    assert.match(row.uniquename, /^Pages_/);
    assert.deepEqual([row.statecode, row.statuscode], [0, 1]);
  }
  const user = { MSCRMCallerID: mappings.value[0]._systemuser_value };
  for (const headers of [{}, user]) {
    const { status, body } = await organization('GET', MEMBERSHIPS, undefined, headers);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(
      body.value.map((row) => [row.contactid, row.powerpagecomponentid, row._organizationid_value]),
      [[ME, ROLE, undefined]],
    );
    const id = body.value[0].powerpagecomponent_mspp_webrole_contactid;
    const one = await organization('GET', `${MEMBERSHIPS}(${id})`, undefined, headers);
    assert.equal(one.status, 400);
    assert.match(one.body.error.message, /^The 'Retrieve' method does not support entities of type 'powerpagecomp/);
  }
  const roles = await organization('GET', 'powerpagecomponents?$select=name', undefined, user);
  assert.equal(roles.status, 403);
  assert.match(roles.body.error.message, /is missing prvReadpowerpagecomponent privilege/);
  assert.equal((await organization('GET', 'powerpagecomponent_mspp_webrole_contacts')).status, 404);
  const { body: privileges } = await organization(
    'GET',
    "privileges?$select=name&$filter=contains(name,'webrole_contact')",
  );
  assert.deepEqual(privileges.value, []);
});

test('an administrator reads the site tables of every site of an organization, whichever starts first', async (t) => {
  const enhanced = enabled(enhancedSite());
  for (const [first, second] of [
    [STANDARD, enhanced],
    [enhanced, STANDARD],
  ]) {
    const { sim, organization } = await start(t, first, { second });
    assert.equal((await firstRead(first === enhanced ? sim : sim.additionalPortals[0])).status, 200);
    const count = async (set) => {
      const { status, body } = await organization('GET', set);
      assert.equal(status, 200, `${set} ${JSON.stringify(body)}`);
      return body.value.length;
    };
    for (const set of ['powerpagesites', 'powerpagesitelanguages', 'powerpagesusermappings', MEMBERSHIPS])
      assert.equal(await count(set), 1, set);
    assert.ok((await count('recordfilters')) > 0);
    assert.ok((await count('powerpagecomponents')) > 0);
    assert.equal(await count('adx_websites'), 1);
    assert.equal(await count('adx_webrole_contactset'), 0);
  }
});

// @test-kind observation: online-behaviour-parity list-bh-notelinks (2026-12-25, two runs): a many-to-many link asks Append and Append To on both tables; also while the web role membership still comes from the export
test('removing an exported web role membership asks the four rights of a link', async (t) => {
  const { sim, organization } = await start(t, enabled(enhancedSite()));
  assert.equal((await firstRead(sim)).status, 200);
  const intersect = 'powerpagecomponent_mspp_webrole_contact';
  const uuid = (n) => `99999999-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const reference = (logical_name, id) => ({ id, logical_name });
  const [user, role] = [uuid(1), uuid(2)];
  await sim.store.transact(() => {
    const { systemuser, role: roles, systemuserroles } = sim.store.state.tables;
    const model = systemuser.find((row) => row.fullname === 'SYSTEM');
    systemuser.push({ ...model, systemuserid: user, fullname: 'Linker', accessmode: 0, isdisabled: false });
    roles.push({ ...roles[0], roleid: role, name: 'Linker', roletemplateid: null });
    systemuserroles.push({
      systemuserroleid: uuid(3),
      systemuserid: reference('systemuser', user),
      roleid: reference('role', role),
    });
  });
  const grant = (names) =>
    sim.store.transact(() => {
      const { privilege, roleprivileges } = sim.store.state.tables;
      for (const name of names) {
        const { privilegeid } = privilege.find((row) => row.name.toLowerCase() === name.toLowerCase());
        roleprivileges.push({
          roleprivilegeid: uuid(100 + roleprivileges.length),
          roleid: reference('role', role),
          privilegeid: reference('privilege', privilegeid),
          privilegedepthmask: 8,
        });
      }
    });
  const remove = () =>
    organization('DELETE', `contacts(${ME})/${intersect}(${ROLE})/$ref`, undefined, { MSCRMCallerID: user });
  const links = () => sim.store.tableRows(intersect).length;
  await grant(['prvReadContact', 'prvAppendToContact', 'prvReadpowerpagecomponent', 'prvAppendpowerpagecomponent']);
  assert.equal(sim.store.state.tables[intersect], undefined, 'the membership comes from the export');
  const refused = await remove();
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(links(), 1);
  await grant(['prvAppendContact', 'prvAppendTopowerpagecomponent']);
  const { status, body } = await remove();
  assert.equal(status, 204, JSON.stringify(body));
  assert.equal(links(), 0);
});

// @test-kind observation: online-behaviour-parity list-bj-usermapping (2026-12-26, two runs): the names, annotations and refusals of the lookups of powerpagesusermapping
test('the lookups of a user mapping have the names that the organization gives them', async (t) => {
  const { sim, organization } = await start(t, enabled(enhancedSite()));
  assert.equal((await firstRead(sim)).status, 200);
  const annotations = { prefer: 'odata.include-annotations="*"' };
  const { body: list } = await organization('GET', 'powerpagesusermappings', undefined, annotations);
  const row = `powerpagesusermappings(${list.value[0].powerpagesusermappingid})`;
  const fault = ({ status, body }) => [status, body.error.code, body.error.message];
  const navigations = (entry) =>
    Object.fromEntries(
      Object.entries(entry)
        .filter(([key]) => key.endsWith('.associatednavigationproperty'))
        .map(([key, value]) => [key.split('@')[0], value]),
    );
  const names = {
    _contact_value: 'Contact',
    _parentcustomerid_value: 'ParentCustomerId',
    _siteid_value: 'siteid_powerpagesite',
  };
  assert.deepEqual(navigations(list.value[0]), names);
  const { body: one } = await organization('GET', row, undefined, annotations);
  assert.deepEqual(navigations(one), names);
  assert.equal(one['_systemuser_value@Microsoft.Dynamics.CRM.lookuplogicalname'], 'systemuser');

  const site = `/powerpagesites(${SITE})`;
  const siteOf = async () => (await organization('GET', `${row}?$select=_siteid_value`)).body._siteid_value;
  for (const [name, target] of [
    ['siteid', site],
    ['SiteId', site],
    ['contact', `/contacts(${ME})`],
    ['parentcustomerid', `/accounts(${PARENT})`],
    ['ParentCustomerId_account', `/accounts(${PARENT})`],
  ]) {
    const [status, code, message] = fault(await organization('PATCH', row, { [`${name}@odata.bind`]: target }));
    assert.deepEqual([status, code], [400, '0x80048d19'], name);
    assert.ok(message.includes(`An undeclared property '${name}' which only has property annotations`), message);
  }
  for (const [name, target] of [
    ['Contact', `/contacts(${ME})`],
    ['ParentCustomerId', `/accounts(${PARENT})`],
    ['siteid_powerpagesite', null],
  ])
    assert.equal((await organization('PATCH', row, { [`${name}@odata.bind`]: target })).status, 204, name);
  assert.equal(await siteOf(), null);
  assert.equal((await organization('PATCH', row, { 'siteid_powerpagesite@odata.bind': site })).status, 204);
  assert.equal(await siteOf(), SITE);
  assert.deepEqual(fault(await organization('PATCH', row, { 'ParentCustomerId@odata.bind': `/contacts(${ME})` })), [
    404,
    '0x80040217',
    `Entity 'Account' With Id = ${ME} Does Not Exist`,
  ]);

  // Removed, and removed once more.
  for (let i = 0; i < 2; i++)
    assert.equal((await organization('DELETE', `${row}/siteid_powerpagesite/$ref`)).status, 204);
  assert.equal(await siteOf(), null);
  for (const method of ['GET', 'PUT', 'DELETE'])
    for (const name of ['siteid', 'SiteId'])
      assert.deepEqual(
        fault(await organization(method, `${row}/${name}/$ref`, method === 'PUT' ? { '@odata.id': site } : undefined)),
        [400, '0x80060888', `The URI segment '$ref' is invalid after the segment '${name}'.`],
        method,
      );
  assert.deepEqual(fault(await organization('GET', `${row}?$expand=siteid`)), [
    400,
    '0x80060888',
    "Could not find a property named 'siteid' on type 'Microsoft.Dynamics.CRM.powerpagesusermapping'.",
  ]);
  assert.equal((await organization('GET', `${row}?$expand=siteid_powerpagesite`)).status, 200);
  assert.deepEqual(fault(await organization('GET', `${row}/siteid?$select=name`)), [
    404,
    '0x80060888',
    "Resource not found for the segment 'siteid'",
  ]);
  const { body: definitions } = await organization(
    'GET',
    "EntityDefinitions(LogicalName='powerpagesusermapping')/ManyToOneRelationships?$select=SchemaName,ReferencingAttribute,ReferencingEntityNavigationPropertyName,ReferencedEntity",
  );
  const own = new Set(['siteid', 'contact', 'systemuser', 'parentcustomerid']);
  assert.deepEqual(
    definitions.value
      .filter((entry) => own.has(entry.ReferencingAttribute))
      .map((entry) => [entry.SchemaName, entry.ReferencingEntityNavigationPropertyName, entry.ReferencedEntity])
      .sort(([a], [b]) => a.localeCompare(b)),
    [
      ['powerpagesite_powerpagesusermapping', 'siteid_powerpagesite', 'powerpagesite'],
      ['powerpagesusermapping_Contact_contact', 'Contact', 'contact'],
      ['powerpagesusermapping_customer_accounts', 'ParentCustomerId', 'account'],
      ['powerpagesusermapping_customer_contacts', 'ParentCustomerId', 'contact'],
      ['powerpagesusermapping_SystemUser_systemuser', 'SystemUser', 'systemuser'],
    ],
  );
  // The two relationships of ParentCustomerId are one navigation property.
  const { body: metadata } = await organization('GET', '$metadata', undefined, { accept: 'application/xml' });
  assert.equal(metadata.match(/<NavigationProperty Name="ParentCustomerId"/g).length, 1);
});

// @test-kind contract: a state of an earlier version declares the user mappings without their relationships
test('a user mapping table of an earlier state gets its relationships', async (t) => {
  const { sim, again } = await start(t, enabled(enhancedSite()));
  assert.equal((await firstRead(sim)).status, 200);
  await sim.store.transact(() => {
    sim.store.state.mappings.powerpagesusermapping.relationships = {};
  });
  await sim.close();
  const next = await again();
  const { body } = await next.organization('GET', 'powerpagesusermappings');
  const row = `powerpagesusermappings(${body.value[0].powerpagesusermappingid})`;
  const bound = await next.organization('PATCH', row, {
    'siteid_powerpagesite@odata.bind': `/powerpagesites(${SITE})`,
  });
  assert.equal(bound.status, 204, JSON.stringify(bound.body));
});

// @test-kind contract: rows of a data pack that declares no mapping are the memberships that Mirage derives otherwise
test('web role memberships of a data pack without a mapping have the platform names', async (t) => {
  for (const [files, table, role] of [
    [enabled(enhancedSite()), MEMBERSHIPS.slice(0, -3), 'powerpagecomponentid'],
    [STANDARD, 'adx_webrole_contact', 'adx_webroleid'],
  ]) {
    const inferred = { entitySet: `${table}s`, idColumn: `${table}id`, relationships: {}, inferred: true };
    // An earlier version stored this one for a Solution with the contact table.
    const named = { ...inferred, entitySetSource: 'pluralized', intersect: true, metadataSources: [] };
    for (const mapping of [undefined, inferred, named])
      for (const solution of [undefined, CONTACT_SOLUTION]) {
        const row = { [`${table}id`]: guid(77), contactid: ME, [role]: ROLE };
        const own = { tables: { [table]: [row] }, ...(mapping ? { mappings: { [table]: mapping } } : {}) };
        const { sim, organization, again } = await start(t, files, { own, solution });
        const check = async (site, read, when) => {
          const label = `${table} ${when} ${JSON.stringify(mapping)} ${Boolean(solution)}`;
          const { status, body } = await read('GET', `${table}set`);
          assert.equal(status, 200, label);
          assert.deepEqual(
            body.value.map((entry) => [entry[`${table}id`], entry.contactid, entry[role]]),
            [[guid(77), ME, ROLE]],
          );
          assert.equal((await read('GET', `${table}s`)).status, 404, label);
          const definition = await read(
            'GET',
            `EntityDefinitions(LogicalName='${table}')?$select=EntitySetName,IsIntersect`,
          );
          assert.deepEqual([definition.body.EntitySetName, definition.body.IsIntersect], [`${table}set`, true], label);
          assert.equal(site.store.siteMembership(table), true, label);
        };
        await check(sim, organization, 'start');
        await sim.reload();
        await check(sim, organization, 'reload');
        await sim.close();
        const next = await again();
        await check(next.sim, next.organization, 'restart');
        await next.sim.close();
      }
  }
});

// @test-kind contract: the roles that a state assigns to a contact count until a membership is stored
test('naming the membership table hides no assigned web role', async (t) => {
  const table = MEMBERSHIPS.slice(0, -3);
  const reviewer = guid(70);
  const site = {
    ...enabled(enhancedSite()),
    ...Object.fromEntries([component(reviewer, 11, 'Reviewer', { authenticatedusersrole: false })]),
  };
  const setting = Object.fromEntries([component(guid(71), 9, `Webapi/${table}/enabled`, { value: 'true' })]);
  const own = { simulator: { contactRoles: [{ contactId: ME, roleId: reviewer }] } };
  for (const [files, solution] of [
    [site],
    [site, CONTACT_SOLUTION],
    [{ ...site, ...setting }],
    [{ ...site, ...setting }, CONTACT_SOLUTION],
  ]) {
    const { sim, organization } = await start(t, files, { own, solution });
    const roles = async () =>
      (await organization('GET', MEMBERSHIPS)).body.value
        .filter((row) => row.contactid === ME)
        .map((row) => row.powerpagecomponentid)
        .sort((a, b) => a.localeCompare(b));
    // The other role is the one of the configured persona.
    assert.deepEqual(await roles(), [ROLE, reviewer]);
    const link = `contacts(${ME})/${table}(${reviewer})/$ref`;
    assert.equal((await organization('DELETE', link)).status, 204);
    assert.deepEqual(await roles(), [ROLE]);
    assert.equal(sim.store.siteMembership(table), true);
    await sim.close();
  }
});

// @test-kind contract: a mapping that the project declares stays as it is
test('a declared mapping of the web role memberships stays', async (t) => {
  const table = MEMBERSHIPS.slice(0, -3);
  const row = { [`${table}id`]: guid(77), contactid: ME, powerpagecomponentid: ROLE };
  const mapping = { entitySet: 'x_memberships', idColumn: `${table}id`, relationships: {} };
  const { organization } = await start(t, enabled(enhancedSite()), {
    own: { tables: { [table]: [row] }, mappings: { [table]: mapping } },
  });
  assert.equal((await organization('GET', 'x_memberships')).status, 200);
  assert.equal((await organization('GET', MEMBERSHIPS)).status, 404);
});
