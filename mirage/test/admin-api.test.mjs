// @test-kind contract: Paqvilo local configuration, administration, storage or runtime behavior
// Admin workspace API: inspection, personas, scenarios, access rules, environment, state
// transfer and the live log stream.
import test from 'node:test';
import { environmentVariableFixture, adminJsonCaller } from './fixtures/source-site.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { presetId, presetBody, syntheticPresetPack } from './fixtures/lazy-preset-pack.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const FILES = {
  'website.yml': 'adx_websiteid: site\nadx_name: Admin API fixture\nadx_headerwebtemplateid: header',
  'publishingstate.yml': '- adx_publishingstateid: published\n  adx_name: Published\n  adx_isvisible: true',
  'webrole.yml': '- adx_webroleid: member\n  adx_name: Member\n- adx_webroleid: editor\n  adx_name: Editor',
  'webpagerule.yml':
    '- adx_webpageaccesscontrolruleid: members-only\n  adx_name: Members only\n  adx_webpageid: secure\n  adx_right: 2\n  adx_scope: 1\n  adx_webpageaccesscontrolrule_webrole:\n  - member',
  'sitesetting.yml':
    "- adx_sitesettingid: s1\n  adx_name: Webapi/contact/enabled\n  adx_value: true\n- adx_sitesettingid: s2\n  adx_name: Webapi/contact/fields\n  adx_value: '*'\n- adx_sitesettingid: s3\n  adx_name: Feature/Banner\n  adx_value: on",
  'sitemarker.yml': '- adx_sitemarkerid: m1\n  adx_name: Secure area\n  adx_pageid: secure',
  'redirect.yml':
    '- adx_redirectid: r1\n  adx_name: Old secure\n  adx_inboundurl: old-secure\n  adx_statuscode: 301\n  adx_webpageid: secure',
  'weblink-sets/primary/Primary.weblinkset.yml': 'adx_weblinksetid: primary\nadx_name: Primary Navigation',
  'weblink-sets/primary/Primary.weblinkset.weblink.yml':
    '- adx_weblinkid: w1\n  adx_name: Secure link\n  adx_pageid: secure\n  adx_weblinksetid: primary\n  adx_displayorder: 2',
  'web-pages/home/Home.webpage.yml':
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: main\nadx_publishingstateid: published',
  'web-pages/secure/Secure.webpage.yml':
    'adx_webpageid: secure\nadx_name: Secure\nadx_partialurl: secure\nadx_parentpageid: home\nadx_pagetemplateid: main\nadx_publishingstateid: published',
  'page-templates/Main.pagetemplate.yml':
    'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: false',
  'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
  'web-templates/Main.webtemplate.source.html':
    '<!doctype html><html><body>{% include \'Partial\' %}<h1>{{ snippets[\'Greeting\'] }} {{ user.fullname }}</h1>{% fetchxml rows %}<fetch><entity name="contact"><attribute name="fullname"/></entity></fetch>{% endfetchxml %}<p id="count">{{ rows.results.entities.size }}</p>{{ settings[\'Feature/Banner\'] }}</body></html>',
  'web-templates/Partial.webtemplate.yml': 'adx_webtemplateid: partial\nadx_name: Partial',
  'web-templates/Partial.webtemplate.source.html': "<nav>{% editable snippets 'Footer/Text' type: 'html' %}</nav>",
  'web-templates/Header.webtemplate.yml': 'adx_webtemplateid: header\nadx_name: Header',
  'web-templates/Header.webtemplate.source.html': '<header>Header</header>',
  'content-snippets/Greeting.contentsnippet.yml': 'adx_contentsnippetid: greeting\nadx_name: Greeting',
  'content-snippets/Greeting.contentsnippet.value.html': 'Hello',
  'content-snippets/Footer.contentsnippet.yml': 'adx_contentsnippetid: footer\nadx_name: Footer/Text',
  'content-snippets/Footer.contentsnippet.value.html': 'Footer text',
};

const initial = () => ({
  version: 1,
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid' },
    account: { entitySet: 'accounts', idColumn: 'accountid' },
    item: { entitySet: 'items', idColumn: 'itemid' },
    environmentvariabledefinition: {
      entitySet: 'environmentvariabledefinitions',
      idColumn: 'environmentvariabledefinitionid',
    },
    environmentvariablevalue: { entitySet: 'environmentvariablevalues', idColumn: 'environmentvariablevalueid' },
  },
  tables: {
    contact: [{ contactid: 'alex', firstname: 'Alex', lastname: 'Local', fullname: 'Alex Local' }],
    account: [],
    item: [{ itemid: 'local-item', name: 'Local item' }],
    environmentvariabledefinition: [
      {
        environmentvariabledefinitionid: 'def-api',
        schemaname: 'sample_ApiUrl',
        displayname: 'API URL',
        type: 100000000,
        defaultvalue: 'https://default.example.test',
      },
      {
        environmentvariabledefinitionid: 'def-flag',
        schemaname: 'sample_Flag',
        displayname: 'Feature flag',
        type: 100000002,
        defaultvalue: 'no',
      },
    ],
    environmentvariablevalue: [
      {
        environmentvariablevalueid: 'val-flag',
        schemaname: 'sample_Flag',
        value: 'yes',
        environmentvariabledefinitionid: { id: 'def-flag', logical_name: 'environmentvariabledefinition' },
      },
    ],
  },
  permissions: [
    {
      id: 'members-read',
      name: 'Members read contacts',
      entity: 'contact',
      roles: ['Member'],
      operations: ['read'],
      scope: 'global',
    },
    {
      id: 'members-own',
      name: 'Members update themselves',
      entity: 'contact',
      roles: ['Member'],
      operations: ['update'],
      scope: 'self',
    },
  ],
  plugins: [
    {
      id: 'require-lastname',
      entity: 'contact',
      operations: ['create'],
      validate: [{ field: 'lastname', required: true, message: 'Last name is required.' }],
    },
  ],
  presets: {
    'two-contacts': {
      name: 'Two contacts',
      userConfigured: true,
      tables: {
        contact: [
          { contactid: 'alex', fullname: 'Alex Local' },
          { contactid: 'blair', fullname: 'Blair Local' },
        ],
      },
    },
  },
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    permissionSource: 'configured',
    identity: { roles: [] },
    contactRoles: [{ contactId: 'alex', roleId: 'member' }],
    live: {},
    endpoints: [],
  },
});

async function setup(t, options = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-admin-api-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  // The contact field list is the wildcard, which hosted sites reject unless exempt.
  const app = await createSimulator({
    sourceDir: dir,
    stateFile: path.join(dir, 'state', 'state.json'),
    watch: false,
    initial: initial(),
    observed: { webApiWildcard: 'exempt', evidence: 'synthetic fixture with a wildcard field list' },
    ...options,
  });
  ownedFixture(t).add(() => app.close());
  const csrf = app.csrf;
  const call = async (route, method = 'GET', body, headers = {}) => {
    const response = await fetch(app.url + route, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf, ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json, text, headers: response.headers };
  };
  // A browser session for the contact (the paqvilo-mirage-auth cookie as a Cookie header value).
  const signIn = async (contactId) => {
    const response = await call(
      contactId ? '/__sim/api/session/sign-in' : '/__sim/api/session/sign-out',
      'POST',
      contactId ? { contactId } : {},
    );
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  };
  return { app, call, dir, signIn };
}

test('admin GET hydrates a builtin and a name-only PATCH preserves its body as a custom preset after restart', async (t) => {
  const fixture = syntheticPresetPack();
  const { app, call, dir } = await setup(t, {
    packs: [fixture.pack],
    initial: {
      ...initial(),
      presets: {
        [presetId]: {
          builtin: true,
          builtinVersion: 1,
          name: 'Tiny builtin',
          description: 'One generated row',
        },
      },
    },
  });
  const hydrated = await call(`/__sim/api/presets/${presetId}`);
  assert.equal(hydrated.status, 200);
  assert.deepEqual(hydrated.json.tables.item, presetBody().tables.item);
  for (const key of ['permissions', 'plugins', 'settings']) assert.deepEqual(hydrated.json[key], presetBody()[key]);
  assert.equal(hydrated.json.mappings.item.idColumn, 'itemid');
  const changed = await call(`/__sim/api/presets/${presetId}`, 'PATCH', { name: 'My saved preset' });
  assert.equal(changed.status, 200);
  const expected = { ...hydrated.json, name: 'My saved preset', userConfigured: true };
  assert.deepEqual((await call(`/__sim/api/presets/${presetId}`)).json, expected);
  const file = path.join(dir, 'state', 'state.json');
  const persisted = (await readStateFile(file)).presets[presetId];
  assert.equal(persisted.userConfigured, true);
  assert.deepEqual(persisted.tables, hydrated.json.tables);
  await app.close();
  const fresh = syntheticPresetPack();
  // A different generated replacement proves the saved body wins on restart.
  fresh.pack.presets = () => ({ [presetId]: { name: 'New default', load: () => ({ tables: { item: [] } }) } });
  const restarted = await createSimulator({ sourceDir: dir, stateFile: file, watch: false, packs: [fresh.pack] });
  try {
    const response = await fetch(`${restarted.url}/__sim/api/presets/${presetId}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), expected);
  } finally {
    await restarted.close();
  }
});

test('status is cheap, carries CSRF, revision, diagnostics, presets and the effective identity', async (t) => {
  const { app, call } = await setup(t);
  const { status, json } = await call('/__sim/api/status');
  assert.equal(status, 200);
  assert.equal(json.csrf, app.csrf);
  assert.equal(json.revision, app.state().status.revision);
  assert.equal(json.sourceFingerprint, app.state().status.sourceFingerprint);
  assert.equal(json.permissionMode, 'enforce');
  assert.ok(json.presets.some((preset) => preset.id === 'two-contacts'));
  assert.equal(json.identity.roleSource, 'override');
  assert.equal(json.diagnostics.total, app.state().diagnostics.length);
  assert.equal(json.adminUrl, `${app.adminOrigin}/_sim/`);
  assert.deepEqual(
    [json.confinePortalPages, json.externalAssets, json.externalFrameOrigins],
    [false, false, 0],
    'local pages are not confined by default',
  );
  assert.equal((await call('/_sim/api/status')).status, 200, 'the short admin alias serves the same API');
});

// @test-kind contract+unproven: administration routes are local; portal access and request behaviour have no native capture.
test('page inspection explains access rules, publishing state, permissions, values, chain and related metadata', async (t) => {
  const { call, signIn } = await setup(t);
  let report = (await call('/__sim/api/page-resources?path=/secure/')).json;
  assert.equal(report.page.publishingState.name, 'Published');
  assert.equal(report.page.parent.url, '/');
  assert.equal(report.page.access.allowed, false);
  assert.deepEqual(
    report.page.access.rules.map((rule) => [rule.name, rule.rightLabel, rule.matches]),
    [['Members only', 'Restrict read', false]],
  );
  assert.deepEqual(report.templateChain.map((row) => `${row.depth}:${row.kind}:${row.name}`).slice(0, 4), [
    '0:page-template:Main',
    '1:web-template:Main',
    '2:web-template:Partial',
    '3:content-snippet:Footer/Text',
  ]);
  assert.ok(report.usages.some((usage) => usage.kind === 'editable' && usage.reference === 'Footer/Text'));
  assert.ok(report.usages.some((usage) => usage.kind === 'fetchxml' && usage.reference === 'contact'));
  const contact = report.tables.find((table) => table.logicalName === 'contact');
  assert.equal(contact.entitySet, 'contacts');
  assert.equal(contact.permissions.mode, 'enforce');
  assert.equal(contact.permissions.operations.read.allowed, false);
  assert.match(contact.permissions.operations.read.reason, /current roles/);
  assert.equal(report.snippets.find((snippet) => snippet.name === 'Greeting').value, 'Hello');
  assert.equal(report.siteSettings.find((setting) => setting.name === 'Feature/Banner').value, 'on');
  assert.deepEqual(
    report.related.weblinks.map((link) => [link.name, link.set]),
    [['Secure link', 'Primary Navigation']],
  );
  assert.deepEqual(
    report.related.sitemarkers.map((marker) => marker.name),
    ['Secure area'],
  );
  assert.deepEqual(
    report.related.redirects.map((redirect) => [redirect.inboundUrl, redirect.statusCode]),
    [['old-secure', 301]],
  );
  // A browser session as the member persona passes the restriction and gets scoped and global
  // grants explained.
  const member = { cookie: await signIn('alex') };
  await call('/__sim/api/portal-snippets/Greeting', 'PATCH', { value: 'Local hello' });
  report = (await call('/__sim/api/page-resources?path=/secure/', 'GET', undefined, member)).json;
  assert.equal(report.page.access.allowed, true);
  assert.equal(report.page.access.rules[0].matches, true);
  const read = report.tables.find((table) => table.logicalName === 'contact').permissions.operations;
  assert.equal(read.read.allowed, true);
  assert.equal(read.read.scoped, false);
  assert.equal(read.update.scoped, true);
  assert.match(read.update.reason, /self scope/);
  assert.equal(read.delete.allowed, false);
  const greeting = report.snippets.find((snippet) => snippet.name === 'Greeting');
  assert.deepEqual([greeting.value, greeting.sourceValue, greeting.overridden], ['Local hello', 'Hello', true]);
  await call('/__sim/api/config', 'PATCH', { permissionMode: 'permissive' });
  report = (await call('/__sim/api/page-resources?path=/secure/', 'GET', undefined, member)).json;
  assert.equal(
    report.tables.find((table) => table.logicalName === 'contact').permissions.operations.delete.allowed,
    true,
  );
  assert.equal((await call('/__sim/api/page-resources?path=//elsewhere')).status, 400);
});

test('personas are listed, created with memberships and selected, with validation', async (t) => {
  const { app, call } = await setup(t);
  let personas = (await call('/__sim/api/personas')).json;
  assert.deepEqual(
    personas.personas.map((persona) => persona.contactId),
    ['alex'],
  );
  assert.deepEqual(
    personas.webRoles.map((role) => role.name),
    ['Editor', 'Member'],
  );
  const rejected = await call('/__sim/api/personas', 'POST', { firstname: 'No', roleIds: ['member'] });
  assert.equal(rejected.status, 400);
  assert.match(rejected.json.error.message, /Last name is required/);
  assert.equal((await call('/__sim/api/personas', 'POST', { lastname: 'Unknown', roleIds: ['nope'] })).status, 400);
  const created = await call('/__sim/api/personas', 'POST', {
    firstname: 'Casey',
    lastname: 'Editor',
    emailaddress1: 'casey@example.test',
    roleIds: ['editor'],
    select: true,
  });
  assert.equal(created.status, 201);
  const contactId = created.json.contact.contactid;
  assert.equal(created.json.identity.contactId, contactId);
  assert.deepEqual(created.json.identity.roles, ['Editor']);
  assert.ok(app.state().config.contactRoles.some((row) => row.contactId === contactId && row.roleId === 'editor'));
  const anonymous = await call('/__sim/api/personas/select', 'POST', { contactId: null });
  assert.equal(anonymous.status, 200);
  assert.equal(anonymous.json.identity.contactId, null);
  assert.equal((await call('/__sim/api/personas/select', 'POST', { contactId: 'missing' })).status, 404);
  personas = (await call('/__sim/api/personas')).json;
  assert.equal(personas.personas.length, 2);
});

// RuntimeState needs mappings and tables only. The simulator block that an initial state or a state file leaves out, or
// gives in part, gets the members every configuration change checks, as an imported state does.
test('a state without a simulator block, or with part of one, takes persona and configuration changes', async (t) => {
  const parts = [undefined, {}, { contactRoles: [{ contactId: 'alex', roleId: 'member' }] }];
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-admin-api-states-'));
  ownedFixture(t).remove(() => fs.rm(folder, { recursive: true, force: true }));
  for (const [index, [source, simulator]] of ['initial', 'state file']
    .flatMap((given) => parts.map((part) => [given, part]))
    .entries()) {
    const label = source + ' ' + JSON.stringify(simulator ?? null);
    const state = initial();
    if (simulator) state.simulator = simulator;
    else delete state.simulator;
    const stateFile = path.join(folder, `state-${index}.json`);
    if (source === 'state file') await fs.writeFile(stateFile, JSON.stringify({ ...state, version: undefined }));
    const { app, call } = await setup(t, source === 'initial' ? { initial: state } : { initial: undefined, stateFile });
    const created = await call('/__sim/api/personas', 'POST', { lastname: 'Plain', roleIds: ['editor'], select: true });
    assert.equal(created.status, 201, label + ' ' + created.text);
    assert.deepEqual(created.json.identity.roles, ['Editor'], label);
    const anonymous = await call('/__sim/api/personas/select', 'POST', { contactId: null });
    assert.equal(anonymous.status, 200, label + ' ' + anonymous.text);
    const patched = await call('/__sim/api/config', 'PATCH', { permissionMode: 'permissive' });
    assert.equal(patched.status, 200, label + ' ' + patched.text);
    const { config } = app.state();
    assert.deepEqual([config.mode, config.pageMode, config.identity.roles], ['local', 'local', []], label);
    // What the initial state did give is kept.
    const memberships = config.contactRoles.filter((row) => row.contactId === 'alex');
    assert.deepEqual(memberships, simulator?.contactRoles ?? [], label);
  }
});

// Hang guard only: a simulator start, scenario applies that each reload the portal, and a reset.
test(
  'scenarios combine preset, persona and permissions in one state change and survive reset',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { app, call } = await setup(t);
    assert.equal(
      (await call('/__sim/api/scenarios', 'POST', { id: 'bad id', name: 'x', preset: 'two-contacts' })).status,
      400,
    );
    assert.equal((await call('/__sim/api/scenarios', 'POST', { id: 'empty', name: 'Nothing' })).status, 400);
    assert.equal(
      (await call('/__sim/api/scenarios', 'POST', { id: 'ghost', name: 'Ghost', preset: 'missing-preset' })).status,
      400,
    );
    const revision = app.state().status.revision;
    const created = await call('/__sim/api/scenarios', 'POST', {
      id: 'blair-open',
      name: 'Blair in sandbox',
      preset: 'two-contacts',
      persona: { contactId: 'blair' },
      permissionMode: 'permissive',
    });
    assert.equal(created.status, 201);
    assert.equal(app.state().status.revision, revision, 'saving a definition does not reload portal pages');
    assert.equal(
      (await call('/__sim/api/scenarios', 'POST', { id: 'blair-open', name: 'Duplicate', permissionMode: 'enforce' }))
        .status,
      409,
    );
    const applied = await call('/__sim/api/scenarios/blair-open/apply', 'POST', {});
    assert.equal(applied.status, 200);
    assert.equal(app.state().status.revision, revision + 1, 'preset, persona and permissions apply as one reload');
    assert.equal(app.state().config.identity.contactId, 'blair');
    assert.equal(app.state().config.permissionMode, 'permissive');
    assert.equal(app.state().data.contact.length, 2);
    assert.equal(applied.json.activeScenario.id, 'blair-open');
    await call('/__sim/api/scenarios', 'POST', {
      id: 'missing-persona',
      name: 'Missing',
      persona: { contactId: 'nobody' },
    });
    const failed = await call('/__sim/api/scenarios/missing-persona/apply', 'POST', {});
    assert.equal(failed.status, 409);
    assert.equal(app.state().config.identity.contactId, 'blair', 'a failed scenario changes nothing');
    assert.equal(
      (await call('/__sim/api/scenarios/blair-open', 'PATCH', { description: 'Edited' })).json.scenarios.find(
        (item) => item.id === 'blair-open',
      ).description,
      'Edited',
    );
    assert.equal((await call('/__sim/api/reset', 'POST', {})).status, 200);
    assert.deepEqual(
      app.state().config.scenarios.map((item) => item.id),
      ['blair-open', 'missing-persona'],
    );
    assert.equal(app.state().config.activeScenario, undefined);
    assert.equal((await call('/__sim/api/scenarios/missing-persona', 'DELETE')).status, 200);
    assert.deepEqual(
      (await call('/__sim/api/scenarios')).json.scenarios.map((item) => item.id),
      ['blair-open'],
    );
  },
);

// @test-kind contract+unproven: administration routes are local; portal access and request behaviour have no native capture.
test('page access rules can be overridden, added and reset locally and change page access', async (t) => {
  const { app, call, signIn } = await setup(t);
  const member = { cookie: await signIn('alex') };
  const secure = async () => (await fetch(app.url + '/secure/', { headers: member, redirect: 'manual' })).status;
  assert.equal(await secure(), 200);
  const rules = (await call('/__sim/api/portal-access-rules')).json;
  assert.deepEqual(
    rules.map((rule) => [rule.id, rule.value.right, rule.value.roleIds]),
    [['members-only', 2, ['member']]],
  );
  assert.equal(
    (
      await call('/__sim/api/portal-access-rules/members-only', 'PATCH', {
        value: { name: 'Editors only', webPageId: 'secure', right: 2, scope: 1, roleIds: ['missing'] },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('/__sim/api/portal-access-rules/members-only', 'PATCH', {
        value: { name: 'Editors only', webPageId: 'nowhere', right: 2, scope: 1, roleIds: ['editor'] },
      })
    ).status,
    400,
  );
  const changed = await call('/__sim/api/portal-access-rules/members-only', 'PATCH', {
    value: { name: 'Editors only', webPageId: 'SECURE', right: 2, scope: 1, roleIds: ['EDITOR'] },
  });
  assert.equal(changed.status, 200);
  assert.deepEqual(
    [changed.json.overridden, changed.json.value.webPageId, changed.json.value.roleIds],
    [true, 'secure', ['editor']],
  );
  assert.equal(await secure(), 403);
  const added = await call('/__sim/api/portal-access-rules', 'POST', {
    id: 'local-grant',
    value: { name: 'Members change everything', webPageId: 'home', right: 1, scope: 1, roleIds: ['member'] },
  });
  assert.equal(added.status, 201);
  assert.equal(await secure(), 200, 'a grant-change rule on an ancestor wins');
  assert.equal((await call('/__sim/api/portal-access-rules/local-grant', 'DELETE')).status, 200);
  assert.equal((await call('/__sim/api/portal-access-rules/members-only', 'DELETE')).status, 200);
  assert.equal(await secure(), 200);
  assert.equal((await call('/__sim/api/portal-access-rules')).json[0].overridden, false);
});

test('environment view joins variable definitions and values, edits values and selects a reference origin', async (t) => {
  const { app, call } = await setup(t);
  let environment = (await call('/__sim/api/environment')).json;
  assert.equal(environment.environmentVariables.available, true);
  const byName = Object.fromEntries(
    environment.environmentVariables.definitions.map((item) => [item.schemaName, item]),
  );
  assert.equal(byName.sample_Flag.effectiveValue, 'yes');
  assert.equal(byName.sample_ApiUrl.effectiveValue, 'https://default.example.test');
  assert.equal(
    (await call('/__sim/api/environment/variables/sample_ApiUrl', 'PUT', { value: 'https://local.example.test' })).json
      .effectiveValue,
    'https://local.example.test',
  );
  assert.equal(
    (await call('/__sim/api/environment/variables/sample_Flag', 'PUT', { value: null })).json.effectiveValue,
    'no',
  );
  assert.equal((await call('/__sim/api/environment/variables/missing', 'PUT', { value: 'x' })).status, 404);
  assert.equal((await call('/__sim/api/environment/variables/sample_Flag', 'PUT', { value: 4 })).status, 400);
  assert.equal(app.store.snapshot().tables.environmentvariablevalue.length, 1);
  assert.equal(
    (await call('/__sim/api/environment/reference', 'POST', { origin: 'http://insecure.example.test' })).status,
    400,
  );
  const selected = await call('/__sim/api/environment/reference', 'POST', { origin: 'https://reference.example.test' });
  assert.equal(selected.status, 200);
  assert.equal(selected.json.live.origin, 'https://reference.example.test');
  assert.equal(selected.json.live.connected, false, 'selecting a reference never connects to it');
  environment = (await call('/__sim/api/environment')).json;
  assert.deepEqual(environment.deploymentProfiles, []);
});

test('enrichment plans validate without reads and run through the connected bridge into local state', async (t) => {
  const reads = [];
  const bridge = {
    origin: 'https://reference.example.test',
    connected: false,
    configure() {},
    status() {
      return { connected: this.connected, origin: this.origin };
    },
    async connect() {
      this.connected = true;
      return this.status();
    },
    async close() {},
    async request() {
      throw new Error('no live requests in this test');
    },
    async fetchXml(xml) {
      reads.push(xml);
      return { entities: [{ itemid: 'reference-item', name: 'Reference item' }], more_records: false };
    },
  };
  const { app, call } = await setup(t, { liveBridge: bridge });
  const plan = [
    {
      entity: 'item',
      fetchXml: '<fetch><entity name="item"><attribute name="name"/></entity></fetch>',
      pageSize: 10,
      maxPages: 1,
    },
  ];
  const invalid = await call('/__sim/api/reference/enrich/validate', 'POST', { plan: [{ ...plan[0], mode: 'bad' }] });
  assert.equal(invalid.status, 400);
  assert.match(invalid.json.error.message, /mode/);
  const valid = await call('/__sim/api/reference/enrich/validate', 'POST', { plan });
  assert.equal(valid.status, 200);
  assert.deepEqual(valid.json.entries, [
    { entity: 'item', idColumn: 'itemid', mode: 'merge', pageSize: 10, maxPages: 1 },
  ]);
  assert.equal(reads.length, 0, 'validation performs no reference reads');
  assert.equal(
    (await call('/__sim/api/reference/enrich', 'POST', { plan })).status,
    409,
    'a disconnected bridge is refused',
  );
  bridge.connected = true;
  const revision = app.state().status.revision;
  const run = await call('/__sim/api/reference/enrich', 'POST', { plan });
  assert.equal(run.status, 200, run.text);
  assert.equal(run.json.applied, true);
  assert.equal(reads.length, 1);
  assert.deepEqual(
    app.store
      .snapshot()
      .tables.item.map((row) => row.itemid)
      .sort(),
    ['local-item', 'reference-item'],
  );
  assert.equal(app.state().status.revision, revision + 1, 'the runtime reloads once with the imported rows');
  assert.equal(app.state().config.referenceImports.at(-1).tables[0].entity, 'item');
});

test('state exports and imports round-trip, rejecting invalid imports without changes', async (t) => {
  const { app, call } = await setup(t);
  const exported = await call('/__sim/api/state/export');
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition'), /simulator-state\.json/);
  await call('/__sim/api/records/item', 'POST', { itemid: 'added', name: 'Added later' });
  await call('/__sim/api/scenarios', 'POST', { id: 'kept', name: 'Kept', permissionMode: 'permissive' });
  assert.equal((await call('/__sim/api/state/import', 'POST', '{not json')).status, 400);
  assert.equal((await call('/__sim/api/state/import', 'POST', [])).status, 400);
  assert.equal(
    (
      await call('/__sim/api/state/import', 'POST', {
        ...exported.json,
        simulator: { ...exported.json.simulator, mode: 'sideways' },
      })
    ).status,
    400,
  );
  assert.equal(app.store.snapshot().tables.item.length, 2, 'failed imports leave state untouched');
  const imported = await call('/__sim/api/state/import', 'POST', exported.json);
  assert.equal(imported.status, 200, imported.text);
  assert.deepEqual(
    app.store.snapshot().tables.item.map((row) => row.itemid),
    ['local-item'],
  );
  assert.deepEqual(
    app.state().config.scenarios.map((item) => item.id),
    ['kept'],
    'scenario definitions survive an import',
  );
});

// @test-kind contract+unproven: administration routes are local; portal access and request behaviour have no native capture.
test('the log channel streams requests, Liquid reads, plugin evaluations and diagnostics only to subscribers', async (t) => {
  const { app, call } = await setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const logs = eventStream(await fetch(app.url + '/__sim/events?channels=logs', { signal: controller.signal }));
  // Each wait resolves when its event arrives; a closed stream fails with the events seen so far.
  const waitFor = (predicate, label) =>
    logs
      .next((event) => event.type === 'log' && predicate(JSON.parse(event.data)), label)
      .then((event) => JSON.parse(event.data));
  // Portal pages subscribe without the logs channel. Writes to one stream keep their order, so the reload that
  // follows the page request below is a positive signal that every earlier log event would have arrived.
  const portal = eventStream(await fetch(app.url + '/__sim/events', { signal: controller.signal }));
  await portal.next((event) => event.type === 'ready', 'ready');
  await waitFor((event) => event.type === 'connected', 'connected');
  await call('/__sim/api/personas/select', 'POST', { contactId: 'alex' });
  await fetch(app.url + '/');
  await waitFor((event) => event.type === 'request' && event.entry.path === '/', 'page request');
  await waitFor((event) => event.type === 'liquid' && event.entry.entity === 'contact', 'Liquid FetchXML');
  const rejected = await fetch(app.url + '/_api/contacts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
    body: JSON.stringify({ firstname: 'No last name' }),
  });
  assert.equal(rejected.status, 403, 'members cannot create contacts');
  await call('/__sim/api/config', 'PATCH', { permissionMode: 'permissive' });
  await fetch(app.url + '/_api/contacts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
    body: JSON.stringify({ firstname: 'No last name' }),
  });
  const plugin = await waitFor((event) => event.type === 'plugin' && event.outcome === 'rejected', 'plugin rejection');
  assert.deepEqual(plugin.plugins, ['require-lastname']);
  assert.match(plugin.error.message, /Last name is required/);
  await fetch(app.url + '/no-such-page/');
  await waitFor((event) => event.type === 'diagnostic' && event.diagnostic.code === 'UNMAPPED_RESOURCE', 'diagnostic');
  const sequences = logs.events.filter((event) => event.type === 'log').map((event) => JSON.parse(event.data).sequence);
  assert.deepEqual(
    sequences,
    [...sequences].sort((a, b) => a - b),
    'log sequences increase',
  );
  assert.equal(new Set(sequences).size, sequences.length);
  const revision = app.state().status.revision;
  assert.equal((await call('/__sim/api/config', 'PATCH', { permissionMode: 'enforce' })).status, 200);
  await portal.next((event) => event.type === 'reload' && Number(event.data) > revision, 'reload');
  assert.deepEqual(
    portal.events.filter((event) => event.type === 'log'),
    [],
    'the portal stream receives reloads but no log events',
  );
  controller.abort();
  await Promise.all([logs.done, portal.done]);
});

/** Parses a server-sent event stream into { type, data } events; next(predicate) waits for a matching one. */
function eventStream(response) {
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  const events = [],
    wakers = new Set();
  let buffer = '',
    closed = false;
  const done = (async () => {
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          events.push({ type: /^event: (.+)$/m.exec(block)?.[1], data: /^data: (.+)$/m.exec(block)?.[1] });
          for (const wake of [...wakers]) wake();
        }
      }
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    } finally {
      closed = true;
      for (const wake of [...wakers]) wake();
    }
  })();
  const next = (predicate, label) =>
    new Promise((resolve, reject) => {
      const wake = () => {
        const found = events.find(predicate);
        if (found || closed) wakers.delete(wake);
        if (found) resolve(found);
        else if (closed) reject(new Error(`No ${label} event: ${JSON.stringify(events.map((event) => event.type))}`));
      };
      wakers.add(wake);
      wake();
    });
  return { events, next, done };
}

test('administration calls through /_sim are not audited as portal pages and their errors are not runtime diagnostics', async (t) => {
  const { app, call } = await setup(t);
  const before = app.state().diagnostics.length;
  for (let n = 0; n < 3; n++) assert.equal((await call('/_sim/api/status')).status, 200);
  assert.equal((await call('/_sim/api/page-resources?path=/')).status, 200);
  assert.equal((await call('/_sim/api/no-such-endpoint')).status, 404);
  assert.equal((await call('/__sim/api/scenarios', 'POST', { id: 'bad id' })).status, 400);
  const audit = (await call('/__sim/api/audit?pageSize=100')).json;
  assert.deepEqual(
    audit.items.filter((item) => /^\/_{1,2}sim\//.test(item.path)),
    [],
  );
  assert.equal(app.state().diagnostics.length, before, 'admin errors are answered, not recorded as portal diagnostics');
  await fetch(`${app.url}/missing-page/`);
  assert.ok(
    app.state().diagnostics.some((item) => item.code === 'UNMAPPED_RESOURCE'),
    'portal errors remain diagnostics',
  );
});

test('local environment variable values persist over Solution re-seeding until reset', async (t) => {
  const { dir, portal, solution } = await environmentVariableFixture(t, 'pp-admin-envvars-');
  const variable = path.join(solution, 'environmentvariabledefinitions', 'sample_Seeded');
  await fs.mkdir(variable, { recursive: true });
  await fs.writeFile(
    path.join(variable, 'environmentvariabledefinition.xml'),
    '<environmentvariabledefinition schemaname="sample_Seeded"><defaultvalue>default</defaultvalue><displayname default="Seeded"><label description="Seeded" languagecode="1033" /></displayname><type>100000000</type></environmentvariabledefinition>',
  );
  await fs.writeFile(
    path.join(variable, 'environmentvariablevalues.json'),
    JSON.stringify({
      environmentvariablevalues: { environmentvariablevalue: [{ schemaname: 'sample_Seeded', value: 'solution' }] },
    }),
  );
  const app = await createSimulator({
    sourceDir: portal,
    stateFile: path.join(dir, 'state', 'state.json'),
    watch: false,
    solutionRoots: [solution],
  });
  ownedFixture(t).add(() => app.close());
  const call = adminJsonCaller(app);
  const seeded = async () =>
    (await call('/__sim/api/environment')).json.environmentVariables.definitions.find(
      (item) => item.schemaName === 'sample_Seeded',
    );
  assert.deepEqual([(await seeded()).effectiveValue, (await seeded()).overridden], ['solution', false]);
  const edited = await call('/__sim/api/environment/variables/sample_Seeded', 'PUT', { value: 'local' });
  assert.equal(edited.status, 200);
  assert.deepEqual([edited.json.effectiveValue, edited.json.overridden], ['local', true]);
  assert.equal((await call('/__sim/api/config', 'PATCH', { permissionMode: 'permissive' })).status, 200);
  assert.equal(
    (await seeded()).effectiveValue,
    'local',
    'an unrelated state change re-seeds Solution rows without losing the local value',
  );
  const reset = await call('/__sim/api/environment/variables/sample_Seeded', 'PUT', { value: null });
  assert.deepEqual([reset.json.effectiveValue, reset.json.overridden], ['solution', false]);
  assert.deepEqual(app.state().config.environmentVariables, {});
});

test('page inspection summaries carry counts, the access verdict and table names only', async (t) => {
  const { call } = await setup(t);
  const summary = (await call('/__sim/api/page-resources?path=/secure/&view=summary')).json;
  const full = (await call('/__sim/api/page-resources?path=/secure/')).json;
  assert.equal(summary.view, 'summary');
  assert.equal(summary.page.access.allowed, false);
  assert.deepEqual(
    summary.tables,
    full.tables.map((table) => table.logicalName),
  );
  assert.equal(summary.counts.snippets, full.snippets.length);
  assert.equal(summary.counts.accessRules, full.page.access.rules.length);
  assert.equal(summary.webTemplates, undefined);
  assert.ok(JSON.stringify(summary).length < JSON.stringify(full).length / 2);
});

// @test-kind contract+unproven: administration routes are local; portal access and request behaviour have no native capture.
test('page inspection answers with the identity a portal request with the same cookies and headers gets', async (t) => {
  const { app, call, signIn } = await setup(t);
  // The configured persona is a member: whether it applies to cookie-less clients is the
  // portal's rule, and inspection must agree with what the portal serves.
  assert.equal((await call('/__sim/api/personas/select', 'POST', { contactId: 'alex' })).status, 200);
  const signedIn = await signIn('alex');
  const signedOut = await signIn(null);
  const browser = { 'sec-fetch-site': 'same-origin' };
  const cases = [
    ['a client without a session', {}],
    ['a browser without a session', browser],
    ['a signed-out session', { cookie: signedOut }],
    ['a signed-in browser', { cookie: signedIn, ...browser }],
    ['a signed-in client', { cookie: signedIn }],
  ];
  const verdicts = {};
  for (const [label, headers] of cases) {
    const inspected = (
      await (await fetch(`${app.adminOrigin}/__sim/api/page-resources?path=/secure/&view=summary`, { headers })).json()
    ).page.access.allowed;
    const served = (await fetch(`${app.url}/secure/`, { headers, redirect: 'manual' })).status === 200;
    assert.equal(inspected, served, label);
    verdicts[label] = inspected;
  }
  assert.deepEqual(
    Object.values(verdicts),
    [false, false, false, true, true],
    'portal requests take their identity from the session only',
  );
});

// @test-kind security: an inherited Object name is an unknown preset, and a cross-site read must not stop the runtime.
test('inherited Object names are unknown presets for reads and apply, a cross-site read is refused by both listeners, and the runtime keeps serving', async (t) => {
  const { app, call } = await setup(t);
  const crossSite = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };
  for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    const read = await call(`/__sim/api/presets/${name}`);
    assert.equal(read.status, 404, `GET ${name}`);
    assert.equal(read.json.error.message, 'Configuration item not found.', `GET ${name}`);
    const portalRead = await call(`/__sim/api/presets/${name}`, 'GET', undefined, crossSite);
    assert.equal(portalRead.status, 403, `cross-site GET ${name} on the portal listener`);
    assert.equal(portalRead.json.error.code, 'AdminOriginRequired', `cross-site GET ${name} on the portal listener`);
    const adminRead = await fetch(`${app.adminOrigin}/__sim/api/presets/${name}`, { headers: crossSite });
    assert.equal(adminRead.status, 403, `cross-site GET ${name} on the admin listener`);
    assert.equal(
      (await adminRead.json()).error.code,
      'CrossSiteAdminRequest',
      `cross-site GET ${name} on the admin listener`,
    );
    const applied = await call(`/__sim/api/presets/${name}/apply`, 'POST', {});
    assert.equal(applied.status, 404, `POST apply ${name}`);
    assert.equal(
      applied.json.error.message,
      `Preset '${name}' not found; GET /_sim/api/presets lists this runtime's presets and paqvilo mirage --help the registry presets.`,
      `POST apply ${name}`,
    );
  }
  assert.equal((await call('/__sim/api/status')).status, 200, 'the runtime still answers after the cross-site reads');
});

// @test-kind security: a route error with a non-string code is answered as a 500, and the runtime must keep serving.
test('a route error with a non-string code is answered as a 500 and the runtime keeps serving', async (t) => {
  const fixture = syntheticPresetPack();
  const pack = {
    ...fixture.pack,
    presets: () => ({
      [presetId]: {
        name: 'Uncloneable',
        description: 'Its body cannot be cloned',
        load: () => {
          throw new DOMException('Preset body cannot be cloned.', 'DataCloneError');
        },
      },
    }),
  };
  const { call } = await setup(t, { packs: [pack] });
  const read = await call(`/__sim/api/presets/${presetId}`);
  assert.equal(read.status, 500);
  assert.equal(read.json.error.code, 'InternalError');
  assert.equal(read.json.error.message, 'Preset body cannot be cloned.');
  assert.equal((await call('/__sim/api/status')).status, 200, 'the runtime still answers after the failed read');
});

// @test-kind contract: missing prerequisites and inputs are named as 4xx errors, not internal failures.
test('capture-shell without a persisted state directory answers 409 and live connect without an endpoint answers 400', async (t) => {
  const { call } = await setup(t, { stateFile: undefined });
  const shell = await call('/__sim/api/assets/capture-shell', 'POST', { path: '/' });
  assert.equal(shell.status, 409);
  assert.equal(shell.json.error.message, 'Asset capture requires a persisted simulator state directory.');
  const connect = await call('/__sim/api/live/connect', 'POST', {});
  assert.equal(connect.status, 400);
  assert.equal(connect.json.error.message, 'Use a loopback browser debugging endpoint.');
});

test('a rule batch journals one change, matches individual PATCHes and restores the group together', async (t) => {
  const ids = [...'abcdefghij'];
  const seed = () => ({
    ...initial(),
    plugins: [
      ...initial().plugins,
      ...ids.map((id) => ({ id, enabled: true, entity: 'item', operations: ['create'], set: { name: id } })),
    ],
  });
  const { app, call } = await setup(t, { initial: seed(), persistence: { journalThresholdBytes: 0 } });
  const single = await setup(t, { initial: seed() });
  const route = '/_sim/api/plugins';
  const list = async () => (await call(route)).json;
  const original = await list();
  const commits = async () => (await fs.readFile(app.store.file, 'utf8')).match(/^\{"op":"commit",/gm)?.length ?? 0;
  const before = await commits();
  const rules = Object.fromEntries(ids.map((id) => [id, false]));
  const batch = await call(route, 'PATCH', { rules });
  assert.equal(batch.status, 200, batch.text);
  assert.equal(app.store.lastSave.mode, 'journal');
  assert.equal(await commits(), before + 1);
  for (const id of ids) assert.equal((await single.call(`${route}/${id}`, 'PATCH', { enabled: false })).status, 200);
  const disabled = (await single.call(route)).json;
  assert.deepEqual(await list(), disabled);
  assert.deepEqual((await readStateFile(app.store.file)).plugins, disabled);
  const undo = { undo: batch.json.batchId };
  assert.equal((await call(route, 'PATCH', undo)).status, 200);
  assert.equal((await call(route, 'PATCH', undo)).status, 409);
  assert.equal(await commits(), before + 2);
  assert.deepEqual(await list(), original);
  assert.deepEqual((await readStateFile(app.store.file)).plugins, original);
});

test('a batch can restore omitted flags after restart and refuses to overwrite subsequent rule edits', async (t) => {
  const seed = initial();
  seed.plugins.push({ id: 'name-item', entity: 'item', enabled: false, set: { name: 'Changed' } });
  const { app, call, dir } = await setup(t, { initial: seed, persistence: { journalThresholdBytes: 0 } });
  const route = '/_sim/api/plugins';
  const original = (await call(route)).json;
  const patch = { rules: { 'require-lastname': false, 'name-item': true } };
  const { batchId } = (await call(route, 'PATCH', patch)).json;
  assert.deepEqual(
    (await call(route)).json.map((rule) => rule.enabled),
    [false, true],
  );
  await app.close();
  const restarted = await createSimulator({ sourceDir: dir, stateFile: app.store.file, watch: false });
  ownedFixture(t).add(() => restarted.close());
  const request = adminJsonCaller(restarted);
  assert.equal((await request(route, 'PATCH', { undo: batchId })).status, 200);
  assert.deepEqual((await request(route)).json, original);
  const next = await request(route, 'PATCH', patch);
  assert.equal((await request(`${route}/require-lastname`, 'PATCH', { name: 'Renamed' })).status, 200);
  const edited = (await request(route)).json;
  assert.equal((await request(route, 'PATCH', { undo: next.json.batchId })).status, 409);
  assert.deepEqual((await request(route)).json, edited);
});

test('a failed batch save preserves both the flags and the previous undo record', async (t) => {
  const { app, call } = await setup(t, { persistence: { journalThresholdBytes: 0 } });
  const route = '/_sim/api/plugins';
  const original = (await call(route)).json;
  const { batchId } = (await call(route, 'PATCH', { rules: { 'require-lastname': false } })).json;
  const disabled = (await call(route)).json;
  const before = await fs.readFile(app.store.file);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const append = t.mock.method(app.store.storage, 'appendChanges', async () => {
    started.resolve();
    await finish.promise;
    throw new Error('Synthetic rule batch save failure');
  });
  const pending = call(route, 'PATCH', { rules: { 'require-lastname': true } });
  try {
    await Promise.race([started.promise, pending]);
    assert.deepEqual((await call(route)).json, disabled, 'uncommitted flags must stay private');
  } finally {
    finish.resolve();
  }
  const failed = await pending;
  assert.equal(failed.status, 500, failed.text);
  append.mock.restore();
  assert.deepEqual((await call(route)).json, disabled);
  assert.deepEqual(await fs.readFile(app.store.file), before);
  assert.equal((await call(route, 'PATCH', { undo: batchId })).status, 200);
  assert.deepEqual((await call(route)).json, original);
});

// @test-kind security: a mixed or unauthorized batch must not change any rule or persist a partial result
test('rule batches reject unknown ids, invalid flags and missing CSRF before any commit', async (t) => {
  const { app, call } = await setup(t, { persistence: { journalThresholdBytes: 0 } });
  const route = '/_sim/api/plugins';
  const rules = { 'require-lastname': false };
  const original = (await call(route)).json;
  const before = await fs.readFile(app.store.file);
  for (const [body, status, headers] of [
    [{ rules }, 403, { 'x-sim-csrf': '' }],
    [{ rules: { ...rules, missing: true } }, 404],
    [{ rules: { 'require-lastname': 'false' } }, 400],
    [{ rules: { ...rules, constructor: true } }, 400],
    [{ rules: {} }, 400],
    [{ rules: [true] }, 400],
    [{ rules: null }, 400],
    [{ rules, enabled: true }, 400],
  ]) {
    const result = await call(route, 'PATCH', body, headers);
    assert.equal(result.status, status, result.text);
    assert.deepEqual((await call(route)).json, original);
    assert.deepEqual(await fs.readFile(app.store.file), before);
  }
});

// A collection edit reads its body after taking its state snapshot. A record committed outside the admin queue in between
// (an asynchronous plug-in job, a background SDK write) must not refuse the edit with StateConflict; the edit is applied
// again to the latest state, as PATCH /_sim/api/config already is.
test('collection PATCH keeps a record committed while its body was still arriving', async (t) => {
  const { app, call } = await setup(t);
  const rule = { id: 'invented-rule', entity: 'item', operations: ['create'], set: { name: 'Ruled' } };
  assert.equal((await call('/__sim/api/plugins', 'POST', rule)).status, 201);
  const { default: http } = await import('node:http');
  const target = new URL('/__sim/api/plugins/invented-rule', app.url);
  const body = JSON.stringify({ enabled: false });
  const pending = new Promise((resolve, reject) => {
    const req = http.request(
      target,
      {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-sim-csrf': app.csrf,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on('error', reject);
    req.write(body.slice(0, 5));
    setTimeout(async () => {
      try {
        await app.store.create('item', { itemid: 'committed-meanwhile', name: 'Background' }, { admin: true });
        req.end(body.slice(5));
      } catch (cause) {
        reject(cause);
      }
    }, 300);
  });
  const response = await pending;
  assert.equal(response.status, 200, response.text);
  const state = app.store.snapshot();
  assert.equal(state.plugins.find((p) => p.id === 'invented-rule').enabled, false);
  assert.ok(
    state.tables.item.some((row) => row.itemid === 'committed-meanwhile'),
    'the meanwhile commit is kept',
  );
});
