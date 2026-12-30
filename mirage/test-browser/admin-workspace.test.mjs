// @test-kind contract: Paqvilo's own _sim, Lense and setup user interface behaviour
// A synthetic live bridge stands in for a reference browser.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const FILES = {
  'website.yml': 'adx_websiteid: site\nadx_name: Workspace fixture',
  'webrole.yml': '- adx_webroleid: member\n  adx_name: Member\n- adx_webroleid: editor\n  adx_name: Editor',
  'webpagerule.yml':
    '- adx_webpageaccesscontrolruleid: members-only\n  adx_name: Members only\n  adx_webpageid: secure\n  adx_right: 2\n  adx_scope: 1\n  adx_webpageaccesscontrolrule_webrole:\n  - member',
  'sitesetting.yml':
    "- adx_sitesettingid: s1\n  adx_name: Webapi/contact/enabled\n  adx_value: true\n- adx_sitesettingid: s2\n  adx_name: Webapi/contact/fields\n  adx_value: '*'",
  'web-pages/home/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: main',
  'web-pages/secure/Secure.webpage.yml':
    'adx_webpageid: secure\nadx_name: Secure\nadx_partialurl: secure\nadx_parentpageid: home\nadx_pagetemplateid: main',
  'page-templates/Main.pagetemplate.yml':
    'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: false',
  'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
  'web-templates/Main.webtemplate.source.html':
    '<!doctype html><html><head><title>Workspace</title></head><body><h1 id="who">{{ user.fullname | default: \'Anonymous\' }}</h1><p>{{ snippets[\'Greeting\'] }}</p>{% fetchxml rows %}<fetch><entity name="contact"><attribute name="fullname"/></entity></fetch>{% endfetchxml %}<p id="count">{{ rows.results.entities.size }}</p></body></html>',
  'content-snippets/Greeting.contentsnippet.yml': 'adx_contentsnippetid: greeting\nadx_name: Greeting',
  'content-snippets/Greeting.contentsnippet.value.html': 'Hello',
  // The platform renders the pages behind the "Page Not Found" and "Access Denied" site
  // markers for unknown routes and for signed-in visitors without page access.
  'web-pages/not-found/Page-Not-Found.webpage.yml':
    'adx_webpageid: notfound\nadx_name: Page Not Found\nadx_partialurl: page-not-found\nadx_parentpageid: home\nadx_pagetemplateid: main',
  'web-pages/denied/Access-Denied.webpage.yml':
    'adx_webpageid: denied\nadx_name: Access Denied\nadx_partialurl: access-denied\nadx_parentpageid: home\nadx_pagetemplateid: main',
  'sitemarker.yml':
    '- adx_sitemarkerid: m-404\n  adx_name: Page Not Found\n  adx_pageid: notfound\n- adx_sitemarkerid: m-403\n  adx_name: Access Denied\n  adx_pageid: denied',
};

const initial = () => ({
  version: 1,
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid' },
    item: { entitySet: 'items', idColumn: 'itemid' },
    environmentvariabledefinition: {
      entitySet: 'environmentvariabledefinitions',
      idColumn: 'environmentvariabledefinitionid',
    },
    environmentvariablevalue: { entitySet: 'environmentvariablevalues', idColumn: 'environmentvariablevalueid' },
  },
  tables: {
    contact: [
      { contactid: 'alex', firstname: 'Alex', lastname: 'Local', fullname: 'Alex Local' },
      { contactid: 'blair', firstname: 'Blair', lastname: 'Local', fullname: 'Blair Local' },
    ],
    item: [{ itemid: 'local-item', name: 'Local item' }],
    environmentvariabledefinition: [
      {
        environmentvariabledefinitionid: 'def-api',
        schemaname: 'sample_ApiUrl',
        displayname: 'API URL',
        type: 100000000,
        defaultvalue: 'https://default.example.test',
      },
    ],
    environmentvariablevalue: [],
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
  ],
  plugins: [],
  presets: {
    'only-alex': {
      name: 'Only Alex',
      userConfigured: true,
      tables: { contact: [{ contactid: 'alex', firstname: 'Alex', lastname: 'Local', fullname: 'Alex Local' }] },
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

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

async function fixture(t, { liveBridge, project, observed, allowLiveWrites } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-admin-workspace-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await fs.writeFile(path.join(directory, name), body);
  }
  const app = await createSimulator({
    sourceDir: directory,
    stateFile: path.join(directory, 'state', 'state.json'),
    watch: false,
    initial: initial(),
    ...(liveBridge ? { liveBridge } : {}),
    ...(project ? { project } : {}),
    ...(observed ? { observed } : {}),
    ...(allowLiveWrites ? { allowLiveWrites } : {}),
  });
  ownedFixture(t).add(() => app.close());
  const context = await browser.newContext({
    serviceWorkers: 'block',
    acceptDownloads: true,
    viewport: { width: 1360, height: 900 },
  });
  ownedFixture(t).add(() => context.close());
  const served = [app.url, app.adminOrigin];
  await context.route('**/*', (route) =>
    served.some((origin) => route.request().url().startsWith(origin)) ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const notice = async (text) => {
    try {
      await page.locator('#notification').getByText(text, { exact: true }).waitFor();
    } catch (cause) {
      const visible = await page.evaluate(() => ({
        notice: document.querySelector('#notification')?.textContent,
        noticeHidden: document.querySelector('#notification')?.hidden,
        scenario: Object.fromEntries(
          ['name', 'id', 'preset', 'persona', 'permission-mode'].map((key) => [
            key,
            document.getElementById('scenario-' + key)?.value,
          ]),
        ),
        invalid: [...(document.getElementById('scenario-form')?.elements ?? [])]
          .filter((input) => !input.validity.valid)
          .map((input) => input.id),
      }));
      cause.message += '\nAdmin state: ' + JSON.stringify({ visible, errors });
      throw cause;
    }
  };
  // Optional review screenshots (PAQVILO_MIRAGE_EVIDENCE_DIR).
  const evidence = async (name) => {
    if (!process.env.PAQVILO_MIRAGE_EVIDENCE_DIR) return;
    await fs.mkdir(process.env.PAQVILO_MIRAGE_EVIDENCE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.PAQVILO_MIRAGE_EVIDENCE_DIR, `${name}.png`), fullPage: true });
  };
  return { app, context, page, errors, notice, directory, evidence };
}

async function openWorkspace({ page, app, errors }, t, view) {
  const failed = Promise.withResolvers();
  const onError = (error) => failed.reject(error);
  const onAbort = () => failed.reject(t.signal.reason);
  page.on('pageerror', onError);
  t.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([
      (async () => {
        await page.goto(`${app.url}/_sim/#${view}`, { waitUntil: 'domcontentloaded', timeout: 0 });
        if (errors.length) throw new Error(errors.join('\n'));
        await page.waitForFunction(
          () => {
            const label = document.getElementById('connection-label')?.textContent;
            if (label === 'Connection interrupted')
              throw new Error(document.getElementById('notification')?.textContent || label);
            return label === 'Simulator connected';
          },
          null,
          { timeout: 0 },
        );
      })(),
      failed.promise,
    ]);
  } finally {
    page.off('pageerror', onError);
    t.signal.removeEventListener('abort', onAbort);
  }
}

test('deep links open records and portal items; access rules, personas and diagnostics links work through the admin', async (t) => {
  const { app, context, page, errors, notice, evidence } = await fixture(t);
  // Requests through the browser context carry its session cookie; plain fetch() has none.
  const asBrowser = (route) => context.request.get(`${app.url}${route}`, { maxRedirects: 0 });
  const browserSession = async () => (await context.request.get(`${app.url}/_sim/api/session`)).json();
  await page.goto(`${app.url}/_sim/#records?entity=contact&id=blair`);
  await page.locator('#editor').waitFor({ state: 'visible' });
  assert.match(await page.locator('#editor-json').inputValue(), /Blair Local/);
  await page.locator('#editor-cancel').click();
  await page.goto(`${app.url}/_sim/#records?entity=contact&id=nobody`);
  await page.getByText('No contact record has ID nobody', { exact: false }).waitFor();
  await page.goto(`${app.url}/_sim/#portal?kind=snippets&name=Greeting`);
  await page.locator('#editor').waitFor({ state: 'visible' });
  assert.match(await page.locator('#editor-json').inputValue(), /"value": "Hello"/);
  await page.locator('#editor-cancel').click();

  // Page access rules: a local override changes who may open the page; reset restores the export.
  await page.goto(`${app.url}/_sim/#access`);
  await page.getByText('Anonymous: this browser is not signed in', { exact: true }).waitFor();
  // The admin runs the portal's own sign-in (here the local sign-in page: the fixture has no
  // external provider) and comes back to this view.
  await page.locator('#sign-in-route').getByText('Local sign-in page', { exact: false }).first().waitFor();
  await page.getByLabel('Persona for this browser', { exact: true }).selectOption('alex');
  await page.getByRole('button', { name: 'Sign in as Alex Local', exact: true }).click();
  await page.getByText('Signed in as Alex Local', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#access', 'the sign-in comes back to this view');
  assert.equal(app.state().config.identity.contactId ?? null, null, 'the sign-in page default is unchanged');
  assert.equal((await asBrowser('/secure/')).status(), 200);
  assert.equal(
    (await fetch(`${app.url}/secure/`, { redirect: 'manual' })).status,
    302,
    'a request without the session cookie is anonymous',
  );
  await page.goto(`${app.url}/_sim/#portal`);
  const rule = page.locator('tr').filter({ hasText: 'Members only' });
  await rule.getByText('Restrict read · all content', { exact: true }).waitFor();
  await rule.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('#editor-json').fill(
    JSON.stringify({
      id: 'members-only',
      value: { name: 'Editors only', webPageId: 'secure', right: 2, scope: 1, roleIds: ['editor'] },
    }),
  );
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.locator('tr').filter({ hasText: 'Editors only' }).getByText('Local override', { exact: true }).waitFor();
  await evidence('admin-page-access-rules');
  assert.equal((await asBrowser('/secure/')).status(), 403);
  await page
    .locator('tr')
    .filter({ hasText: 'Editors only' })
    .getByRole('button', { name: 'Reset', exact: true })
    .click();
  await page.locator('#confirm-submit').click();
  await page.locator('tr').filter({ hasText: 'Members only' }).getByText('Exported source', { exact: true }).waitFor();
  assert.equal((await asBrowser('/secure/')).status(), 200);

  // Create a persona with a role and sign this browser in; then sign out to an anonymous visitor.
  await page.goto(`${app.url}/_sim/#access`);
  await page.getByText('Create a persona', { exact: true }).click();
  await page.getByLabel('First name', { exact: true }).fill('Casey');
  await page.getByLabel('Last name', { exact: true }).fill('Editor');
  await page
    .getByRole('group', { name: 'New persona web roles', exact: true })
    .getByLabel('Editor', { exact: true })
    .check();
  await page.getByRole('button', { name: 'Create persona', exact: true }).click();
  await page.getByText('Signed in as Casey Editor', { exact: true }).waitFor();
  const casey = await browserSession();
  assert.deepEqual([casey.signedIn, casey.name, casey.roles], [true, 'Casey Editor', ['Editor']]);
  assert.ok(
    app.state().config.contactRoles.some((row) => row.contactId === casey.contactId && row.roleId === 'editor'),
  );
  // The simulation override changes the roles of this signed-in session only.
  await page.getByText('Simulation override', { exact: true }).click();
  await page.getByLabel('Web roles for Casey Editor', { exact: true }).fill('Member');
  await page.getByRole('button', { name: 'Apply override', exact: true }).click();
  await notice('Simulation override: Casey Editor has Member in this browser.');
  assert.deepEqual([(await browserSession()).roles, (await browserSession()).roleSource], [['Member'], 'override']);
  // The override is saved, but its read-back fails: the workspace must report that, not the override as applied.
  const readBack = '**/__sim/api/state?summary=1';
  await page.route(readBack, (route) => route.abort());
  try {
    await page.getByLabel('Web roles for Casey Editor', { exact: true }).fill('Editor');
    await page.getByRole('button', { name: 'Apply override', exact: true }).click();
    // Gate on a toast this override produced (the previous toast's text stays in the element): the error, or the
    // success notice naming Editor. Only the error is correct.
    await page.waitForFunction(() =>
      /could not be read back|has Editor in this browser/.test(
        document.getElementById('notification')?.textContent ?? '',
      ),
    );
    const toast = await page.locator('#notification').textContent();
    assert.match(toast, /could not be read back/);
    assert.doesNotMatch(toast, /has Editor in this browser/);
  } finally {
    await page.unroute(readBack);
  }
  await page.getByRole('button', { name: 'Clear override', exact: true }).click();
  await notice("The simulation override is cleared: the session uses the contact's web roles again.");
  assert.deepEqual((await browserSession()).roles, ['Editor']);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByText('Anonymous: this browser is not signed in', { exact: true }).waitFor();
  assert.equal((await browserSession()).signedIn, false);
  // Without a session the override is not offered: it never signs in by itself.
  await page.getByText('Simulation override', { exact: true }).click();
  await page.getByText('Sign this browser in through the portal first.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Apply override', exact: true }).isDisabled(), true);

  // Diagnostics link to the page and to its requests.
  const missing = await fetch(`${app.url}/missing-page/`);
  assert.equal(missing.status, 404);
  assert.match(
    await missing.text(),
    /<title>Workspace<\/title>/,
    'the Page Not Found page renders through its template',
  );
  // The old Render & diagnostics and request audit addresses (Lense links) land in Activity.
  await page.goto(`${app.url}/_sim/#evidence`);
  await page.waitForFunction(() => location.hash === '#activity?tab=pages');
  await page.getByRole('heading', { name: 'Activity', exact: true }).waitFor();
  await page.goto(`${app.url}/_sim/#audit?path=${encodeURIComponent('/missing-page/')}`);
  await page.waitForFunction(() => location.hash === '#activity?path=%2Fmissing-page%2F');
  await page.getByRole('heading', { name: 'Activity', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Remove filter Path: /missing-page/' }).waitFor();
  assert.deepEqual(errors, []);
});

test('scenario drafts keep focus and selection when delayed persona and contact loads render the view', async (t) => {
  const gate = () => {
    let arrive, release;
    return {
      arrived: new Promise((resolve) => {
        arrive = resolve;
      }),
      released: new Promise((resolve) => {
        release = resolve;
      }),
      arrive: () => arrive(),
      release: () => release(),
    };
  };
  const personas = gate(),
    contacts = [gate(), gate()];
  t.after(() => {
    personas.release();
    contacts.forEach((gate) => gate.release());
  });
  const { app, context, page, errors, notice } = await fixture(t);
  let personaRequests = 0,
    contactRequests = 0;
  await context.route(`${new URL(app.adminUrl).origin}/__sim/api/personas`, async (route) => {
    if (personaRequests++ === 0) {
      personas.arrive();
      await personas.released;
    }
    await route.continue();
  });
  await context.route(`${new URL(app.adminUrl).origin}/__sim/api/records/contact?*`, async (route) => {
    const gate = contacts[contactRequests++];
    if (gate) {
      gate.arrive();
      await gate.released;
    }
    await route.continue();
  });
  await page.goto(`${app.url}/_sim/#scenarios`, { waitUntil: 'commit' });
  await personas.arrived;
  // "Save a scenario" is a collapsed section.
  await page.locator('[data-disclosure="scenario-save"] > summary').click();
  const name = page.getByLabel('Scenario name', { exact: true });
  await name.focus();
  personas.release();
  await contacts[0].arrived;
  contacts[0].release();
  await page.waitForFunction(() =>
    [...document.getElementById('scenario-persona').options].some((option) => option.value === 'alex'),
  );
  assert.equal(await page.evaluate(() => document.activeElement.id), 'scenario-name');
  await page.keyboard.insertText('Alex in sandbox');
  assert.equal(await name.inputValue(), 'Alex in sandbox', 'typing continues without refocusing the replaced control');
  await page.getByLabel('Preset', { exact: true }).selectOption('only-alex');
  await page.getByLabel('Persona', { exact: true }).selectOption('alex');
  await page.getByLabel('Permission enforcement', { exact: true }).selectOption('permissive');
  await name.focus();
  await name.evaluate((input) => input.setSelectionRange(5, 7, 'backward'));
  await page.evaluate(() => document.getElementById('refresh').click());
  await contacts[1].arrived;
  const editing = () =>
    page.evaluate(() => {
      const input = document.getElementById('scenario-name');
      return {
        focused: document.activeElement === input,
        value: input.value,
        start: input.selectionStart,
        end: input.selectionEnd,
        direction: input.selectionDirection,
      };
    });
  assert.deepEqual(await editing(), {
    focused: true,
    value: 'Alex in sandbox',
    start: 5,
    end: 7,
    direction: 'backward',
  });
  contacts[1].release();
  await page.waitForFunction(() => !document.getElementById('refresh').disabled);
  assert.deepEqual(await editing(), {
    focused: true,
    value: 'Alex in sandbox',
    start: 5,
    end: 7,
    direction: 'backward',
  });
  await page.keyboard.insertText('reviewed');
  assert.equal(await name.inputValue(), 'Alex reviewed sandbox');
  await page.getByRole('button', { name: 'Save scenario', exact: true }).click();
  await notice('Scenario saved.');
  assert.deepEqual(app.state().config.scenarios, [
    {
      id: 'alex-reviewed-sandbox',
      name: 'Alex reviewed sandbox',
      preset: 'only-alex',
      persona: { contactId: 'alex' },
      permissionMode: 'permissive',
    },
  ]);
  assert.equal(await name.inputValue(), '', 'a successful submit clears rather than revives the draft');
  assert.deepEqual(errors, []);
});

test('scenarios, environment variables, references, enrichment, state transfer and plugin errors are administered end to end', async (t) => {
  const reads = [];
  const bridge = {
    origin: 'https://reference.example.test',
    configure() {},
    status() {
      return { connected: true, origin: this.origin, allowWrites: false };
    },
    async connect() {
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
  // A loaded Mirage project lists the reference environments (status.project.references).
  const project = {
    configFile: 'C:/project/mirage.project.yml',
    portals: [{ id: 'portal' }],
    solutions: [],
    references: [
      { id: 'reference', name: 'Reference environment', origin: 'https://reference.example.test' },
      { id: 'other', origin: 'https://other.example.test' },
    ],
    dataPacks: [],
  };
  const observed = {
    headers: {
      page: { 'x-content-type-options': 'nosniff' },
      webFile: {
        'x-content-type-options': 'nosniff',
        'access-control-allow-origin': 'https://embed.synthetic.invalid',
      },
    },
    evidence: 'synthetic fixture',
  };
  const { app, context, page, errors, notice, evidence } = await fixture(t, {
    liveBridge: bridge,
    project,
    observed,
  });
  // Saved scenario: preset + persona + permission mode, applied in one change.
  await page.goto(`${app.url}/_sim/#scenarios`);
  await page.locator('[data-disclosure="scenario-save"] > summary').click();
  await page.getByLabel('Scenario name', { exact: true }).fill('Alex in sandbox');
  await page.getByLabel('Preset', { exact: true }).selectOption('only-alex');
  await page.getByLabel('Persona', { exact: true }).selectOption('alex');
  await page.getByLabel('Permission enforcement', { exact: true }).selectOption('permissive');
  await page.getByRole('button', { name: 'Save scenario', exact: true }).click();
  await notice('Scenario saved.');
  assert.deepEqual(app.state().config.scenarios, [
    {
      id: 'alex-in-sandbox',
      name: 'Alex in sandbox',
      preset: 'only-alex',
      persona: { contactId: 'alex' },
      permissionMode: 'permissive',
    },
  ]);
  const revision = app.state().status.revision;
  await page
    .locator('tr')
    .filter({ hasText: 'Alex in sandbox' })
    .getByRole('button', { name: 'Apply', exact: true })
    .click();
  // The scenario persona becomes the sign-in page default; this browser then signs in as it
  // through the portal's sign-in and comes back to this view.
  const back = page.waitForNavigation({
    url: (url) => url.pathname === '/_sim/' && url.hash === '#scenarios',
    waitUntil: 'load',
  });
  await page.locator('#confirm').getByRole('button', { name: 'Apply scenario', exact: true }).click();
  await back;
  assert.equal(app.state().status.revision, revision + 1);
  assert.equal(app.state().config.identity.contactId, 'alex');
  assert.deepEqual(
    await (
      await context.request.get(`${app.url}/_sim/api/session`)
    )
      .json()
      .then((session) => [session.signedIn, session.contactId]),
    [true, 'alex'],
  );
  assert.equal(app.state().config.permissionMode, 'permissive');
  assert.equal(app.state().data.contact.length, 1);
  await page.getByText('Active scenario:', { exact: false }).waitFor();
  await evidence('admin-scenarios');
  await page.getByRole('button', { name: 'Reset to imported defaults', exact: true }).click();
  await page.locator('#confirm').getByRole('button', { name: 'Reset workspace', exact: true }).click();
  await notice('Workspace reset to imported defaults.');
  assert.equal(app.state().data.contact.length, 2);
  assert.equal(app.state().config.scenarios.length, 1, 'scenario definitions survive a reset');

  // Environment: variables are edited locally; a configured reference becomes the live origin.
  assert.deepEqual(
    app.state().status.project.references.map((reference) => reference.id),
    ['reference', 'other'],
  );
  await page.goto(`${app.url}/_sim/#environment`);
  const variable = page.locator('tr').filter({ hasText: 'sample_ApiUrl' });
  await variable.getByText('https://default.example.test', { exact: true }).first().waitFor();
  await variable.getByRole('button', { name: 'Edit value', exact: true }).click();
  await page.getByLabel('Local value').fill('https://local.example.test');
  // The variable editor stays open until the environment has been read back: the read is held to observe that.
  const environmentReadHeld = Promise.withResolvers();
  const environmentRelease = Promise.withResolvers();
  await page.route(
    '**/__sim/api/environment',
    async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      environmentReadHeld.resolve();
      await environmentRelease.promise;
      return route.continue();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await environmentReadHeld.promise;
  assert.equal(
    await page.locator('#editor').isVisible(),
    true,
    'the variable editor is open while the environment is read back',
  );
  environmentRelease.resolve();
  await notice('Environment variable saved.');
  await variable.getByText('https://local.example.test', { exact: true }).first().waitFor();
  await variable.getByText('Local override', { exact: true }).waitFor();
  await variable.getByRole('button', { name: 'Reset local value', exact: true }).click();
  await notice('Local value removed; the Solution value or definition default applies.');
  assert.equal(app.store.snapshot().tables.environmentvariablevalue.length, 0);
  await page
    .locator('tr')
    .filter({ hasText: 'other.example.test' })
    .getByRole('button', { name: 'Use for live routing', exact: true })
    .click();
  await notice('Reference origin selected for live routing. Connect its signed-in browser to read from it.');
  assert.equal(app.state().config.live.origin, 'https://other.example.test');

  // Enrichment: validation reads nothing; running imports complete pages through the bridge.
  const plan = [
    {
      entity: 'item',
      fetchXml: '<fetch><entity name="item"><attribute name="name"/></entity></fetch>',
      pageSize: 10,
      maxPages: 1,
    },
  ];
  await page.locator('[data-disclosure="reference-enrichment"] > summary').click();
  await page
    .getByLabel('Enrichment plan (JSON array)', { exact: true })
    .fill(JSON.stringify([{ ...plan[0], mode: 'invalid' }]));
  await page.getByRole('button', { name: 'Validate plan', exact: true }).click();
  await page.locator('#enrichment-report').getByText('mode', { exact: false }).waitFor();
  await page.getByLabel('Enrichment plan (JSON array)', { exact: true }).fill(JSON.stringify(plan));
  await page.getByRole('button', { name: 'Validate plan', exact: true }).click();
  await notice('The plan is valid. No reference reads were made.');
  assert.equal(reads.length, 0);
  await page.getByRole('button', { name: 'Run plan', exact: true }).click();
  await page.locator('#confirm').getByRole('button', { name: 'Run plan', exact: true }).click();
  await notice('Reference records imported into local state.');
  assert.equal(reads.length, 1);
  assert.deepEqual(
    app.store
      .snapshot()
      .tables.item.map((row) => row.itemid)
      .sort(),
    ['local-item', 'reference-item'],
  );
  await evidence('admin-environment');

  // Runtime state: export, then import the export to roll the reference rows back.
  await page.goto(`${app.url}/_sim/#runtime`);
  await page.locator('[data-disclosure="runtime-fingerprints"] > summary').click();
  await page.getByRole('heading', { name: 'Fingerprints', exact: true }).waitFor();
  // Bootstrap facts come from status.bootstrap; this fixture loads no Solution layers.
  const fact = (title) =>
    page
      .locator('.row')
      .filter({ has: page.getByText(title, { exact: true }) })
      .locator('.row-detail');
  assert.equal(await fact('Solution layers').innerText(), 'None');
  assert.equal(await fact('Environment variable definitions').innerText(), '0');
  // No LoginPath setting and no observed one: the platform default sign-in path. The observed
  // headers are listed per response kind.
  assert.equal(await fact('Sign-in page').innerText(), '/SignIn (platform default)');
  assert.equal(
    await fact('Observed platform behaviour').innerText(),
    'headers (page x-content-type-options=nosniff; webFile x-content-type-options=nosniff, access-control-allow-origin=https://embed.synthetic.invalid)',
  );
  assert.match(await fact('Startup').innerText(), /^\d+ ms/);
  assert.equal(await fact('Last source reload').innerText(), 'None since start');
  await evidence('admin-runtime-state');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export state JSON', exact: true }).click();
  const exported = await download;
  assert.equal(exported.suggestedFilename(), 'simulator-state.json');
  const snapshot = JSON.parse(await fs.readFile(await exported.path(), 'utf8'));
  snapshot.tables.item = snapshot.tables.item.filter((row) => row.itemid === 'local-item');
  const pickState = page.getByRole('button', { name: 'Import state JSON', exact: true });
  const picking = page.waitForEvent('filechooser');
  await pickState.focus();
  await page.keyboard.press('Enter');
  const chooser = await picking;
  await chooser.setFiles({
    name: 'broken.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{'),
  });
  const confirm = page.getByRole('dialog', { name: 'Import this state?' });
  await confirm.getByRole('button', { name: 'Import state', exact: true }).click();
  await confirm.getByRole('alert').waitFor();
  assert.match(await confirm.getByRole('alert').innerText(), /JSON/i);
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.locator('#state-import-file').setInputFiles({
    name: 'rolled-back.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(snapshot)),
  });
  await page.locator('#confirm').getByRole('button', { name: 'Import state', exact: true }).click();
  await notice('State imported.');
  assert.deepEqual(
    app.store.snapshot().tables.item.map((row) => row.itemid),
    ['local-item'],
  );
  await page.getByRole('button', { name: 'Reload sources', exact: true }).click();
  await notice('Sources reloaded.');
  await fact('Last source reload')
    .filter({ hasText: / ms · 0 changed files$/ })
    .waitFor();

  // Plugin editor validation failures stay visible in the editor.
  await page.goto(`${app.url}/_sim/#plugins`);
  await page.getByRole('button', { name: 'Add plugin', exact: true }).first().click();
  await page.locator('#editor-json').fill(
    JSON.stringify({
      id: 'broken',
      entity: 'contact',
      operations: ['create'],
      set: { fullname: { op: 'teleport', args: [] } },
    }),
  );
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.locator('#editor-error').getByText('teleport', { exact: false }).waitFor();
  assert.equal(app.state().config.plugins.length, 0);
  assert.deepEqual(errors, []);
});

test('page confinement groups its exceptions under one toggle that is saved with the routing form', async (t) => {
  const { app, page, errors, notice, evidence } = await fixture(t);
  await page.goto(`${app.url}/_sim/#connection`);
  const toggle = page.getByLabel(/Confine local pages to loopback/);
  const assets = page.locator('#external-assets');
  const frames = page.locator('#external-frame-origins');
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false, 'local pages are not confined by default');
  assert.deepEqual([await assets.isDisabled(), await frames.isDisabled()], [true, true]);
  assert.match(await page.locator('#confinement-options').getAttribute('class'), /is-off/);
  // The explanation is behind the (i) of the confinement options.
  await page
    .getByText('These apply only while local pages are confined to loopback.', { exact: true })
    .waitFor({ state: 'attached' });

  await toggle.check();
  assert.deepEqual([await assets.isDisabled(), await frames.isDisabled()], [false, false]);
  await assets.check();
  await frames.fill('https://embed.example.test');
  await evidence('admin-page-confinement');
  await page.getByRole('button', { name: 'Save routing', exact: true }).click();
  await notice('Configuration saved.');
  assert.deepEqual(
    [app.state().config.confinePortalPages, app.state().config.externalAssets, app.state().config.externalFrameOrigins],
    [true, true, ['https://embed.example.test']],
  );
  const status = await (await fetch(`${app.url}/_sim/api/status`)).json();
  assert.deepEqual([status.confinePortalPages, status.externalAssets, status.externalFrameOrigins], [true, true, 1]);

  // Turning confinement off keeps the exceptions, shown disabled, and they take no effect.
  await page.reload();
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), true);
  assert.equal(await assets.isDisabled(), false);
  await toggle.uncheck();
  assert.equal(await assets.isDisabled(), true);
  await page.getByRole('button', { name: 'Save routing', exact: true }).click();
  await notice('Configuration saved.');
  assert.deepEqual(
    [app.state().config.confinePortalPages, app.state().config.externalAssets, app.state().config.externalFrameOrigins],
    [false, true, ['https://embed.example.test']],
  );
  assert.deepEqual(errors, []);
});

// @test-kind contract+security: startup readiness precedes flag assertions; a missing opt-in cannot grant live writes.
test('the live-writes switch is disabled, with the reason, unless the runtime was started with --allow-live-writes', async (t) => {
  // Started without the flag (the default): the switch cannot be turned on, and saving the
  // routing form keeps live writes off.
  const locked = await fixture(t);
  await openWorkspace(locked, t, 'connection');
  const writes = locked.page.locator('#live-writes');
  await writes.waitFor();
  assert.deepEqual([await writes.isDisabled(), await writes.isChecked()], [true, false]);
  await locked.page
    .getByText(
      'Disabled for this runtime: start the Mirage with --allow-live-writes (mirage dev and start pass it through) to allow it.',
      { exact: true },
    )
    .waitFor();
  assert.equal((await (await fetch(`${locked.app.url}/_sim/api/status`)).json()).liveWrites, 'disabled');
  await locked.page.getByRole('button', { name: 'Save routing', exact: true }).click();
  await locked.notice('Configuration saved.');
  assert.equal(locked.app.state().config.live.allowWrites, false);
  assert.deepEqual(locked.errors, []);

  // Started with the flag: the switch is available, and turning it on is saved.
  const allowed = await fixture(t, { allowLiveWrites: true });
  const arrived = Promise.withResolvers(),
    release = Promise.withResolvers();
  ownedFixture(t).add(() => release.resolve());
  await allowed.page.route(`${new URL(allowed.app.adminUrl).origin}/__sim/api/state?summary=1`, async (route) => {
    arrived.resolve();
    await release.promise;
    await route.continue();
  });
  const opening = openWorkspace(allowed, t, 'connection');
  await arrived.promise;
  await allowed.page.waitForLoadState('domcontentloaded');
  assert.equal(
    await allowed.page.locator('#live-writes').count(),
    0,
    'document load does not establish workspace readiness',
  );
  release.resolve();
  await opening;
  const toggle = allowed.page.locator('#live-writes');
  await toggle.waitFor();
  assert.equal(await toggle.isDisabled(), false);
  assert.equal(await allowed.page.locator('#live-writes-disabled').count(), 0);
  assert.equal((await (await fetch(`${allowed.app.url}/_sim/api/status`)).json()).liveWrites, 'off');
  await toggle.check();
  await allowed.page.getByRole('button', { name: 'Save routing', exact: true }).click();
  await allowed.notice('Configuration saved.');
  assert.equal(allowed.app.state().config.live.allowWrites, true);
  assert.equal((await (await fetch(`${allowed.app.url}/_sim/api/status`)).json()).liveWrites, 'enabled');
  assert.deepEqual(allowed.errors, []);
});

test('Records uses declared routes and draws one loading and one result frame on table and Health changes', async (t) => {
  const workspace = await fixture(t);
  const { page, errors, app } = workspace;
  // Count navigation only. A Health poll can otherwise queue a second round during a slow initial request.
  await page.clock.install({ time: new Date('2029-12-31T00:00:00Z') });
  await page.clock.pauseAt(new Date('2030-01-01T00:00:00Z'));
  const calls = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/__sim/api/')) calls.push(url.pathname.slice('/__sim/api'.length));
  });
  const summary = page.waitForResponse((response) => response.url().endsWith('/api/state?summary=1'));
  await openWorkspace(workspace, t, 'records?entity=contact');
  await page.locator('#content[aria-busy=false]').waitFor();
  const status = (await (await summary).json()).status;
  const expected = await fetch(app.url + '/_sim/api/status').then((response) => response.json());
  assert.ok(expected.routes.includes('/dashboard'));
  assert.deepEqual(status.routes, expected.routes);
  assert.deepEqual(status.eventChannels, expected.eventChannels);
  const probes = ['/dashboard', '/flow-runs', '/packs', '/scenes', '/trace', '/time'];
  assert.deepEqual(
    calls.filter((name) => probes.includes(name)),
    ['/time'],
  );
  const draws = await page.evaluateHandle(() => {
    const frames = [];
    new MutationObserver((changes) => {
      for (const change of changes) if (change.addedNodes.length && change.removedNodes.length) frames.push('draw');
    }).observe(document.getElementById('content'), { childList: true });
    return frames;
  });
  const count = () => draws.evaluate((frames) => frames.splice(0).length);
  await page.locator('#entity-select').selectOption('item');
  await page.getByRole('row', { name: /Local item/ }).waitFor();
  assert.equal(await count(), 2);
  await page.locator('#navigation a[href="#health"]').click();
  await page.locator('.dm-hero').waitFor();
  await page.locator('#content[aria-busy=false]').waitFor();
  assert.equal(await count(), 2);
  assert.equal(calls.filter((name) => name === '/dashboard').length, 1);
  assert.deepEqual(errors, []);
});

test('record search supersedes slow results and describes an empty search at phone width', async (t) => {
  const fixtureResult = await fixture(t);
  const { page, errors } = fixtureResult;
  await page.setViewportSize({ width: 390, height: 844 });
  await openWorkspace(fixtureResult, t, 'records?entity=contact');

  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/__sim/api/records/contact?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('search') !== 'Alex') return route.fallback();
    held.resolve();
    await release.promise;
    await route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"Superseded"}' });
  });
  const query = page.getByRole('searchbox', { name: 'Search record values' });
  try {
    await query.fill('Alex');
    await held.promise;
    await query.fill('Blair');
    await page.getByRole('row', { name: /Blair Local/ }).waitFor();
  } finally {
    release.resolve();
  }
  assert.equal(await page.getByRole('row', { name: /Alex Local/ }).count(), 0);
  assert.equal(await query.evaluate((input) => input === document.activeElement), true);
  await query.fill('no-such-contact');
  await page.getByText('No matching records', { exact: true }).waitFor();
  assert.equal(await page.getByText(/Superseded|This table is empty/).count(), 0);
  assert.deepEqual(errors, []);
});

test('an invalid simulator address leads to Home while preserving Back', async (t) => {
  const workspace = await fixture(t);
  const { page, errors } = workspace;
  await openWorkspace(workspace, t, 'records');
  await page.getByRole('heading', { name: 'Data records', exact: true }).waitFor();
  await page.evaluate(() => {
    location.hash = 'unknown-tool';
  });
  await page.getByText('This workspace link does not match a view.').waitFor();
  assert.equal(new URL(page.url()).hash, '#home');
  await page.getByRole('heading', { name: 'Home', exact: true }).waitFor();
  await page.goBack();
  await page.getByRole('heading', { name: 'Data records', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#records');
  assert.deepEqual(errors, []);
});

test('a late record read cannot consume a newer deep link', async (t) => {
  const workspace = await fixture(t);
  const { page, errors } = workspace;
  await openWorkspace(workspace, t, 'records?entity=contact');
  await page.getByRole('row', { name: /Alex Local/ }).waitFor();

  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/__sim/api/records/contact?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('search') !== 'blair') return route.fallback();
    held.resolve();
    await release.promise;
    await route.fallback();
  });
  try {
    await page.evaluate(() => {
      location.hash = 'records?entity=contact&id=blair';
    });
    await held.promise;
    await page.evaluate(() => {
      location.hash = 'records?entity=item&id=local-item';
    });
    const editor = page.getByRole('dialog', { name: 'Edit item record' });
    await editor.waitFor();
    assert.match(await editor.getByLabel('JSON definition').inputValue(), /Local item/);
  } finally {
    release.resolve();
  }
  assert.equal(await page.getByText(/has ID local-item/).count(), 0);
  assert.deepEqual(errors, []);
});

test('opening a second preset supersedes a slow editor without changing the save target', async (t) => {
  const workspace = await fixture(t);
  const { app, page, errors } = workspace;
  await app.store.transact(() => {
    app.store.state.presets['only-blair'] = { name: 'Only Blair', userConfigured: true, tables: { contact: [] } };
  });
  await openWorkspace(workspace, t, 'plugins');
  const alex = page.getByRole('row', { name: /Only Alex/ });
  const blair = page.getByRole('row', { name: /Only Blair/ });
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/__sim/api/presets/only-alex', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    held.resolve();
    await release.promise;
    await route.fallback();
  });
  try {
    await alex.getByRole('button', { name: /Edit/ }).click();
    await held.promise;
    await blair.getByRole('button', { name: /Edit/ }).click();
    await page.getByRole('dialog', { name: 'Edit preset' }).waitFor();
  } finally {
    release.resolve();
  }
  await page.locator('#content[aria-busy=false]').waitFor();
  const editor = page.getByLabel('JSON definition');
  const data = JSON.parse(await editor.inputValue());
  assert.equal(data.name, 'Only Blair');
  await editor.fill(JSON.stringify({ ...data, name: 'Blair edited' }));
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('row', { name: /Blair edited/ }).waitFor();
  await alex.waitFor();
  assert.deepEqual(errors, []);
});

test('state import confirmation follows the latest file selection', async (t) => {
  const workspace = await fixture(t);
  const { page, errors } = workspace;
  await openWorkspace(workspace, t, 'runtime');
  // Hold the first read in the browser while a second selection completes normally.
  await page.evaluate(() => {
    const text = File.prototype.text;
    File.prototype.text = function () {
      if (this.name !== 'first.json') return text.call(this);
      const { promise, resolve } = Promise.withResolvers();
      window.releaseFirstFile = resolve;
      return promise;
    };
  });
  const input = page.locator('#state-import-file');
  await input.setInputFiles({ name: 'first.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  await page.waitForFunction(() => typeof window.releaseFirstFile === 'function');
  await input.setInputFiles({ name: 'second.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  const confirmation = page.getByRole('dialog', { name: 'Import this state?' });
  await confirmation.getByText(/second\.json/).waitFor();
  await page.evaluate(async () => {
    window.releaseFirstFile('{}');
    await Promise.resolve();
  });
  assert.match(await confirmation.innerText(), /second\.json/);
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.deepEqual(errors, []);
});

// @test-kind contract: an import names the bodies that its file lacks (mirage/docs/state-storage.md)
test('a state import says how many bodies its file names without their bytes', async (t) => {
  const workspace = await fixture(t);
  const { app, page, errors } = workspace;
  await openWorkspace(workspace, t, 'runtime');
  const state = app.store.snapshot();
  const noteId = '75000000-0000-4000-8000-000000000001';
  state.tables.annotation = [
    { annotationid: noteId, filename: 'n.txt', documentbody: null, __blobkey: `annotations/${noteId}/1` },
  ];
  await page.locator('#state-import-file').setInputFiles({
    name: 'keys-only.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(state)),
  });
  await page.locator('#confirm').getByRole('button', { name: 'Import state', exact: true }).click();
  await page.getByText('State imported, but 1 note, attachment or file body is missing', { exact: false }).waitFor();
  assert.deepEqual(errors, []);
});

test('refreshing a scenario cannot replace an unresolved contact draft with the default action', async (t) => {
  const workspace = await fixture(t);
  const { app, page, errors } = workspace;
  await app.store.transact(() => {
    for (let i = 0; i < 22; i++)
      app.store.state.tables.contact.push({ contactid: 'invented-' + i, fullname: 'Invented contact ' + i });
  });
  await openWorkspace(workspace, t, 'scenarios?panel=scenario-save');
  const search = page.locator('#scenario-persona-search');
  await search.fill('Unresolved choice');
  await page.locator('#refresh').click();
  await page.getByText('Workspace refreshed.', { exact: true }).waitFor();
  assert.equal(await search.inputValue(), 'Unresolved choice');
  assert.equal(await search.evaluate((input) => input.validity.valid), false);
  assert.deepEqual(errors, []);
});
