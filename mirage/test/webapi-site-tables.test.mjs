// @test-kind contract: the local simulator serves source-derived site tables and relationship data.
// Site components and web role memberships through the local Web API:
// the documented N:N powerpagecomponent_mspp_webrole_contact (enhanced) and
// adx_webrole_contact (standard), with rows derived from the export and the
// personas' memberships, and powerpagecomponents under the portal's grants.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { contactRoleIntersection } from '../lib/site-tables.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const ME = '00000000-0000-0000-0000-0000000000aa';
const OTHER = '00000000-0000-0000-0000-0000000000bb';
const PUBLISHER = '11111111-1111-1111-1111-111111111111';
const READER = '22222222-2222-2222-2222-222222222222';
const WITHDRAWN = '33333333-3333-3333-3333-333333333333';
const xmlText = (value) =>
  String(value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const component = (id, type, name, content) =>
  `<powerpagecomponent powerpagecomponentid="${id}"><name>${xmlText(name)}</name><powerpagecomponenttype>${type}</powerpagecomponenttype><content>${xmlText(JSON.stringify(content))}</content><statecode>0</statecode></powerpagecomponent>`;
const setting = (index, name, value) => [
  `powerpagecomponents/setting-${index}/powerpagecomponent.xml`,
  component(`00000000-0000-0000-0000-00000000010${index}`, 9, name, { value, source: 0 }),
];

async function start(t, files, { permissions, contactRoles, dataModel, membershipTable = null }) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-site-tables-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), content);
  }
  const app = await createSimulator({
    sourceDir: directory,
    dataModel,
    watch: false,
    initial: {
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        ...(membershipTable && {
          [membershipTable]: { entitySet: `${membershipTable}s`, idColumn: `${membershipTable}id` },
        }),
      },
      tables: {
        contact: [
          { contactid: ME, fullname: 'Me', statecode: 0 },
          { contactid: OTHER, fullname: 'Other', statecode: 0 },
        ],
        ...(membershipTable && { [membershipTable]: [] }),
      },
      permissions,
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identityScope: 'configured',
        // Table grants follow the configured role names; web role memberships come
        // from contactRoles, which also back the site's membership intersect.
        identity: { id: ME, contactId: ME, roles: ['Authenticated Users'] },
        contactRoles,
        live: {},
        endpoints: [],
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const get = async (route) => {
    const response = await fetch(app.url + route);
    return { status: response.status, body: await response.json() };
  };
  return { app, get };
}

const ENHANCED = Object.fromEntries([
  [
    'powerpagecomponents/home/powerpagecomponent.xml',
    component('00000000-0000-0000-0000-000000000001', 2, 'Home', {
      adx_webpageid: '00000000-0000-0000-0000-000000000001',
      adx_name: 'Home',
      adx_partialurl: '/',
    }),
  ],
  [
    'powerpagecomponents/publisher/powerpagecomponent.xml',
    component(PUBLISHER, 11, 'Publishers', { adx_name: 'Publishers' }),
  ],
  ['powerpagecomponents/reader/powerpagecomponent.xml', component(READER, 11, 'Readers', { adx_name: 'Readers' })],
  setting(1, 'Webapi/contact/enabled', 'true'),
  setting(2, 'Webapi/contact/fields', 'contactid,fullname'),
  setting(3, 'Webapi/powerpagecomponent/enabled', 'true'),
  setting(4, 'Webapi/powerpagecomponent/fields', 'powerpagecomponentid,name'),
]);
const contactSelf = {
  id: 'self',
  entity: 'contact',
  scope: 'self',
  roles: ['Authenticated Users'],
  operations: ['read'],
};

// @test-kind security: portal requests reflect current stored membership and never restore a revoked role from legacy persona settings.
test('standard and enhanced persisted role intersections authorize and revoke an existing portal session', async (t) => {
  for (const { dataModel, membershipTable, roleColumn } of [
    { dataModel: 'standard', membershipTable: 'adx_webrole_contact', roleColumn: 'adx_webroleid' },
    {
      dataModel: 'enhanced',
      membershipTable: 'powerpagecomponent_mspp_webrole_contact',
      roleColumn: 'powerpagecomponentid',
    },
  ]) {
    await t.test(dataModel, async (t) => {
      const files =
        dataModel === 'enhanced'
          ? ENHANCED
          : {
              'webrole.yml': `- adx_webroleid: ${READER}\n  adx_name: Readers`,
              'sitesetting.yml':
                '- adx_name: Webapi/contact/enabled\n  adx_value: true\n- adx_name: Webapi/contact/fields\n  adx_value: fullname',
            };
      const { app } = await start(t, files, {
        dataModel,
        membershipTable,
        contactRoles: [{ contactId: ME, roleId: READER }],
        permissions: [{ ...contactSelf, roles: ['Readers'] }],
      });
      const session = app.signIn(ME);
      const getContact = () => fetch(`${app.url}/_api/contacts(${ME})`, { headers: { cookie: session.cookieHeader } });
      assert.equal((await getContact()).status, 403, 'empty stored membership takes precedence over old settings');
      const idColumn = `${membershipTable}id`;
      const association = await app.store.create(
        membershipTable,
        { contactid: ME, [roleColumn]: READER },
        { admin: true },
      );
      assert.equal((await getContact()).status, 200, 'stored association grants its source role');
      await app.store.remove(membershipTable, association[idColumn], { admin: true });
      assert.equal((await getContact()).status, 403, 'last revocation never reactivates the old role');
    });
  }
});

async function editRoles(app, before, roleIds) {
  const response = await fetch(app.url + '/__sim/api/config', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-Sim-CSRF': app.csrf },
    body: JSON.stringify({ contactRoleEdit: { contactId: ME, before, roleIds, makeDefault: true } }),
  });
  await response.arrayBuffer();
  return response.status;
}

test('guarded role edits compare stored associations and leave other contacts and revoked grants alone', async (t) => {
  for (const dataModel of ['standard', 'enhanced']) {
    const { table, roleColumn } = contactRoleIntersection({ format: dataModel });
    const files =
      dataModel === 'enhanced' ? ENHANCED : { 'webrole.yml': `- adx_webroleid: ${READER}\n  adx_name: Readers` };
    const { app } = await start(t, files, {
      dataModel,
      membershipTable: table,
      contactRoles: [{ contactId: OTHER, roleId: READER }],
      permissions: [],
    });
    const role = await app.store.create(table, { contactid: ME, [roleColumn]: READER }, { admin: true });
    const hidden = await app.store.create(table, { contactid: ME, [roleColumn]: WITHDRAWN }, { admin: true });
    assert.equal(await editRoles(app, [], []), 409, 'stored grant missing from config is a conflict');
    assert.equal(await editRoles(app, [READER, READER], []), 400);
    assert.equal(await editRoles(app, [READER], ['absent']), 409);
    assert.equal(app.store.get(table, role[table + 'id'], { admin: true }).contactid, ME);
    assert.equal(await editRoles(app, [READER], []), 200);
    assert.deepEqual(app.store.rows(table, { admin: true }), [hidden], 'only the unresolved grant remains');
    assert.deepEqual(app.state().config.contactRoles, [{ contactId: OTHER, roleId: READER }]);
    assert.equal(app.state().config.identity.roleSource, 'memberships');
    assert.equal(await editRoles(app, [], [READER]), 200);
    const rows = app.store.rows(table, { admin: true });
    assert.equal(rows.length, 2);
    assert.equal(rows[1].contactid, ME);
    assert.equal(rows[1][roleColumn], READER);
  }
});

test('an unresolved legacy grant survives a visible edit without blocking it', async (t) => {
  const hidden = { contactId: ME, roleId: WITHDRAWN };
  const { app } = await start(t, ENHANCED, { dataModel: 'enhanced', contactRoles: [hidden], permissions: [] });
  assert.equal(await editRoles(app, [], [READER]), 200);
  assert.deepEqual(app.state().config.contactRoles, [hidden, { contactId: ME, roleId: READER }]);
  assert.equal(await editRoles(app, [READER], []), 200);
  assert.deepEqual(app.state().config.contactRoles, [hidden]);
});

test('enhanced model: contacts expand their web roles through powerpagecomponent_mspp_webrole_contact', async (t) => {
  const { get } = await start(t, ENHANCED, {
    permissions: [
      contactSelf,
      {
        id: 'components',
        entity: 'powerpagecomponent',
        scope: 'global',
        roles: ['Authenticated Users'],
        operations: ['read'],
      },
    ],
    contactRoles: [
      { contactId: ME, roleId: PUBLISHER },
      { contactId: OTHER, roleId: READER },
    ],
  });
  // The Example client-side role check (Draft Notification, Review Draft, ...).
  const roles = await get(
    `/_api/contacts(${ME})?$select=contactid&$expand=powerpagecomponent_mspp_webrole_contact($select=name,powerpagecomponentid)`,
  );
  assert.equal(roles.status, 200);
  assert.deepEqual(
    roles.body.powerpagecomponent_mspp_webrole_contact.map(({ name, powerpagecomponentid }) => ({
      name,
      powerpagecomponentid,
    })),
    [{ name: 'Publishers', powerpagecomponentid: PUBLISHER }],
    "only the signed-in contact's own memberships",
  );
  // Imported site components are readable under the portal's grant.
  const components = await get('/_api/powerpagecomponents?$select=name');
  assert.equal(components.status, 200);
  assert.deepEqual(
    components.body.value.map((row) => row.name).sort(),
    [
      'Home',
      'Publishers',
      'Readers',
      'Webapi/contact/enabled',
      'Webapi/contact/fields',
      'Webapi/powerpagecomponent/enabled',
      'Webapi/powerpagecomponent/fields',
    ].sort(),
  );
  assert.ok(components.body.value.every((row) => typeof row.powerpagecomponentid === 'string'));
  const roleRow = await get(`/_api/powerpagecomponents(${PUBLISHER})?$select=name`);
  assert.equal(roleRow.body.name, 'Publishers');
});

test('site components are read-only locally', async (t) => {
  const { app } = await start(t, ENHANCED, {
    permissions: [
      contactSelf,
      {
        id: 'components',
        entity: 'powerpagecomponent',
        scope: 'global',
        roles: ['Authenticated Users'],
        operations: ['read', 'update'],
      },
    ],
    contactRoles: [],
  });
  const response = await fetch(`${app.url}/_api/powerpagecomponents(${PUBLISHER})`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
    body: JSON.stringify({ name: 'Renamed' }),
  });
  assert.equal(response.status, 501);
  assert.equal(response.headers.get('x-sim-error-code'), 'NotImplemented');
});

test('enhanced model: without a grant on powerpagecomponent the components are denied', async (t) => {
  const { get } = await start(t, ENHANCED, {
    permissions: [contactSelf],
    contactRoles: [{ contactId: ME, roleId: PUBLISHER }],
  });
  const components = await get('/_api/powerpagecomponents?$select=name');
  assert.equal(components.status, 403);
  assert.deepEqual(components.body.error, {
    code: '90040120',
    message: "You don't have permission to read the powerpagecomponent table.",
  });
});

test('standard model: contacts expand their web roles through adx_webrole_contact', async (t) => {
  const { get } = await start(
    t,
    {
      'website.yml': 'adx_websiteid: site\nadx_name: Standard\n',
      'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
      'webrole.yml': `- adx_webroleid: ${PUBLISHER}\n  adx_name: Publishers\n- adx_webroleid: ${READER}\n  adx_name: Readers\n`,
      'sitesetting.yml': [
        ['Webapi/contact/enabled', 'true'],
        ['Webapi/contact/fields', 'contactid,fullname'],
        ['Webapi/adx_webrole/enabled', 'true'],
        ['Webapi/adx_webrole/fields', 'adx_name'],
      ]
        .map(([name, value]) => `- adx_name: ${name}\n  adx_value: '${value}'`)
        .join('\n'),
    },
    {
      permissions: [
        contactSelf,
        { id: 'roles', entity: 'adx_webrole', scope: 'global', roles: ['Authenticated Users'], operations: ['read'] },
      ],
      contactRoles: [{ contactId: ME, roleId: READER }],
    },
  );
  const roles = await get(`/_api/contacts(${ME})?$select=contactid&$expand=adx_webrole_contact($select=adx_name)`);
  assert.equal(roles.status, 200);
  assert.deepEqual(
    roles.body.adx_webrole_contact.map((row) => row.adx_name),
    ['Readers'],
  );
});

test('classic PAC YAML with an explicit enhanced model supplies component rows and role memberships', async (t) => {
  const { get } = await start(
    t,
    {
      'website.yml': 'adx_websiteid: site\nadx_name: Configured enhanced\n',
      'Home.webpage.yml': 'adx_webpageid: 00000000-0000-0000-0000-000000000001\nadx_name: Home\nadx_partialurl: /\n',
      'webrole.yml': `- adx_webroleid: ${PUBLISHER}\n  adx_name: Publishers\n  adx_description: Source description\n`,
      'sitesetting.yml': [
        ['Webapi/contact/enabled', 'true'],
        ['Webapi/contact/fields', 'contactid,fullname'],
        ['Webapi/powerpagecomponent/enabled', 'true'],
        ['Webapi/powerpagecomponent/fields', 'name,content,powerpagecomponenttype'],
      ]
        .map(
          ([name, value], i) =>
            `- adx_sitesettingid: 00000000-0000-0000-0000-00000000010${i}\n  adx_name: ${name}\n  adx_value: '${value}'`,
        )
        .join('\n'),
      'unrecognized.yml': 'id: unknown\nname: Unknown metadata\n',
    },
    {
      dataModel: 'enhanced',
      permissions: [
        contactSelf,
        {
          id: 'components',
          entity: 'powerpagecomponent',
          scope: 'global',
          roles: ['Authenticated Users'],
          operations: ['read'],
        },
      ],
      contactRoles: [{ contactId: ME, roleId: PUBLISHER }],
    },
  );
  const role = await get(`/_api/powerpagecomponents(${PUBLISHER})?$select=name,content,powerpagecomponenttype`);
  assert.equal(role.status, 200);
  assert.equal(role.body.powerpagecomponenttype, 11);
  // Content names have no prefix (live list-bg-enhanced c-look components, 2026-12-25, two runs).
  assert.equal(JSON.parse(role.body.content).description, 'Source description');
  const components = await get('/_api/powerpagecomponents?$select=name,powerpagecomponenttype');
  assert.equal(components.status, 200);
  assert.equal(components.body.value.length, 6, 'website and unknown YAML kinds are not site component rows');
  assert.ok(components.body.value.some((row) => row.name === 'Home' && row.powerpagecomponenttype === 2));
  const membership = await get(
    `/_api/contacts(${ME})?$select=contactid&$expand=powerpagecomponent_mspp_webrole_contact($select=name)`,
  );
  assert.equal(membership.status, 200);
  assert.deepEqual(
    membership.body.powerpagecomponent_mspp_webrole_contact.map((row) => row.name),
    ['Publishers'],
  );
});

test('Liquid FetchXML reads the site tables before any Web API request', async (t) => {
  const liquid = `{% fetchxml roles %}<fetch><entity name="powerpagecomponent"><attribute name="name"/><order attribute="name"/><link-entity name="powerpagecomponent_mspp_webrole_contact" from="powerpagecomponentid" to="powerpagecomponentid" intersect="true"><filter><condition attribute="contactid" operator="eq" value="${ME}"/></filter></link-entity></entity></fetch>{% endfetchxml %}<p id="roles">{% for row in roles.results.entities %}[{{ row.name }}]{% endfor %}</p>`;
  const files = {
    ...ENHANCED,
    'powerpagecomponents/home/powerpagecomponent.xml': component('00000000-0000-0000-0000-000000000001', 2, 'Home', {
      adx_webpageid: '00000000-0000-0000-0000-000000000001',
      adx_name: 'Home',
      adx_partialurl: '/',
      adx_copy: liquid,
    }),
  };
  const { app } = await start(t, files, {
    permissions: [
      contactSelf,
      {
        id: 'components',
        entity: 'powerpagecomponent',
        scope: 'global',
        roles: ['Authenticated Users'],
        operations: ['read'],
      },
    ],
    contactRoles: [
      { contactId: ME, roleId: PUBLISHER },
      { contactId: OTHER, roleId: READER },
    ],
  });
  // The first request of the simulator is the page render.
  const html = await (await fetch(app.url + '/')).text();
  assert.match(html, /<p id="roles">\[Publishers\]<\/p>/);
});

// @test-kind security+observation: hosted session F1 (2026-11-26, summary-F1.md AUTH-03c, runs a2 and b2): with Webapi/mspp_webrole enabled the hosted /_api/mspp_webroles answered 200 with the web roles of every site in the environment and columns outside the fields list; Mirage answers 200 with this export's roles and the listed columns only, and reports the hosted disclosure.
test('enhanced model: mspp_webroles serves the site export only and reports the hosted disclosure', async (t) => {
  const files = {
    ...ENHANCED,
    ...Object.fromEntries([
      setting(5, 'Webapi/mspp_webrole/enabled', 'true'),
      setting(6, 'Webapi/mspp_webrole/fields', 'mspp_webroleid,mspp_name'),
    ]),
  };
  const { app, get } = await start(t, files, {
    permissions: [
      contactSelf,
      { id: 'roles', entity: 'mspp_webrole', scope: 'global', roles: ['Authenticated Users'], operations: ['read'] },
    ],
    contactRoles: [],
  });
  const roles = await get('/_api/mspp_webroles?$select=mspp_name');
  assert.equal(roles.status, 200);
  assert.deepEqual(
    roles.body.value.map((row) =>
      Object.keys(row)
        .filter((key) => !key.startsWith('@'))
        .sort(),
    ),
    [
      ['mspp_name', 'mspp_webroleid'],
      ['mspp_name', 'mspp_webroleid'],
    ],
    'only the listed columns',
  );
  assert.deepEqual(roles.body.value.map((row) => row.mspp_name).sort(), ['Publishers', 'Readers']);
  const exposure = app.state().diagnostics.filter((item) => item.code === 'WEBAPI_WEBROLE_HOSTED_EXPOSURE');
  assert.equal(exposure.length, 1);
  assert.equal(exposure[0].severity, 'warning');
  assert.match(exposure[0].message, /every site in the Dataverse environment/);
});
