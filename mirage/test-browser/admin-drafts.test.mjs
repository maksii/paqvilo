// @test-kind contract: admin drafts persist through refresh and reset when selecting a different contact
// Unsaved admin form input must survive asynchronous re-renders (lazy contact loading,
// workspace refreshes).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { createSimulator } from '../server.mjs';
import { adminPage, refreshWorkspace, workspaceSettled } from './shared-browser.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

async function fixture(t, { extraContacts = 0, statecode = 0 } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-admin-drafts-'));
  await fs.writeFile(
    path.join(directory, 'Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
  );
  await fs.writeFile(path.join(directory, 'Home.webpage.copy.html'), '<h1>Draft fixture {{ user.name | escape }}</h1>');
  await fs.writeFile(
    path.join(directory, 'webrole.yml'),
    '- adx_webroleid: reviewer\n  adx_name: Reviewer\n- adx_webroleid: editor\n  adx_name: Editor\n',
  );
  const app = await createSimulator({
    sourceDir: directory,
    stateFile: path.join(directory, 'state.json'),
    watch: false,
    initial: {
      version: 1,
      mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid' } },
      tables: {
        contact: [
          ...Array.from({ length: extraContacts }, (_, index) => ({
            contactid: 'local-' + index,
            fullname: 'Local ' + index,
          })),
          { contactid: 'alex', fullname: 'Alex Local', statecode },
          { contactid: 'blair', fullname: 'Blair Local' },
        ],
      },
      permissions: [],
      plugins: [],
      presets: {},
      settings: { permissionMode: 'permissive' },
      simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, live: {}, endpoints: [] },
    },
  });
  return { app, ...(await adminPage(t, browser, app, directory)) };
}

async function openContact(page, app, id) {
  await page.goto(app.adminUrl + '#access?contact=' + id);
  await page.waitForFunction((value) => document.getElementById('persona-contact')?.value === value, id);
  await workspaceSettled(page);
}

async function saveMemberships(page, action = 'memberships') {
  const save = page.locator('#persona-form button[value="' + action + '"]');
  assert.equal(await save.isEnabled(), true);
  const saved = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/__sim/api/config' && response.request().method() === 'PATCH',
  );
  await save.click();
  const response = await saved;
  await page.locator('#persona-form:not([aria-busy=true])').waitFor();
  await workspaceSettled(page);
  return response.status();
}

test('hash navigation and Back keep role edits with their original contact', async (t) => {
  const { app, page } = await fixture(t);
  await openContact(page, app, 'alex');
  await page.locator('[data-contact-role=editor]').check();
  await openContact(page, app, 'blair');
  assert.equal(await page.locator('[data-contact-role=editor]').isChecked(), false);
  await page.locator('[data-contact-role=reviewer]').check();
  await page.goBack();
  await page.waitForFunction(() => document.getElementById('persona-contact')?.value === 'alex');
  await workspaceSettled(page);
  assert.equal(await page.locator('[data-contact-role=reviewer]').isChecked(), false);
  assert.equal(await page.locator('[data-contact-role=editor]').isChecked(), true);
  assert.equal(await saveMemberships(page), 200);
  assert.deepEqual(app.state().config.contactRoles, [{ contactId: 'alex', roleId: 'editor' }]);
});

test('a newly created persona never inherits the previous contact’s unsaved choices', async (t) => {
  const { app, page } = await fixture(t);
  await openContact(page, app, 'alex');
  await page.locator('[data-contact-role=editor]').check();
  await page.getByText('Create a persona', { exact: true }).click();
  await page.locator('#new-persona-first').fill('Casey');
  await page.locator('#new-persona-last').fill('Local');
  await page.locator('#new-persona-select').uncheck();
  await page.locator('[data-new-persona-role=reviewer]').check();
  await page.locator('#create-persona-form button[type=submit]').click();
  await page.waitForFunction(() => {
    const id = document.getElementById('persona-contact')?.value;
    return id && id !== 'alex';
  });
  await workspaceSettled(page);
  const contactId = await page.locator('#persona-contact').inputValue();
  assert.equal(await page.locator('[data-contact-role=editor]').isChecked(), false);
  assert.equal(await page.locator('[data-contact-role=reviewer]').isChecked(), true);
  assert.equal(await saveMemberships(page), 200);
  assert.deepEqual(app.state().config.contactRoles, [{ contactId, roleId: 'reviewer' }]);
});

async function deleteAlex(page, app) {
  const other = await page.context().newPage();
  await other.goto(app.adminUrl + '#records?entity=contact');
  await workspaceSettled(other);
  if (!(await other.locator('[data-delete=records][data-id=alex]').count()))
    await other.locator('#record-search').fill('alex');
  await other.locator('[data-delete=records][data-id=alex]').click();
  await other.locator('#confirm-submit').click();
  await other.locator('#confirm').waitFor({ state: 'hidden' });
}

test('a stale save cannot make a deleted contact the default persona', async (t) => {
  const { app, page } = await fixture(t);
  await openContact(page, app, 'alex');
  await deleteAlex(page, app);
  assert.equal(await saveMemberships(page, 'select'), 409);
  assert.equal(app.state().config.identity.contactId ?? null, null);
});

test('an inactive contact cannot receive grants or be made the default', async (t) => {
  const { app, page } = await fixture(t, { statecode: { value: 1 } });
  await openContact(page, app, 'alex');
  assert.equal(await page.locator('[data-contact-role=editor]').isDisabled(), true);
  assert.equal(await page.locator('#persona-form button[value=memberships]').isDisabled(), true);
  assert.equal(await page.locator('[data-action=persona-sign-in]').isDisabled(), true);
  await page.locator('#persona-contact').selectOption('blair');
  assert.equal(await page.locator('[data-contact-role=editor]').isEnabled(), true);
});

test('refresh revalidates cached contacts outside the first page', async (t) => {
  const { app, page } = await fixture(t, { extraContacts: 24 });
  await openContact(page, app, 'alex');
  assert.match(await page.locator('#persona-contact-search').inputValue(), /Alex Local/);
  await page.locator('[data-contact-role=editor]').check();
  await deleteAlex(page, app);
  await refreshWorkspace(page);
  assert.equal(await page.locator('#persona-contact-search').inputValue(), '');
  assert.equal(await page.locator('#persona-contact').inputValue(), '');
  assert.equal(await page.locator('#persona-form button[value=memberships]').isDisabled(), true);
});

test('pending saves cannot replay a different contact’s selection or roles during navigation', async (t) => {
  const { app, page } = await fixture(t);
  await openContact(page, app, 'alex');
  await page.locator('[data-contact-role=editor]').check();
  const pending = Promise.withResolvers();
  const gate = Promise.withResolvers();
  await page.route('**/__sim/api/config', async (route) => {
    pending.resolve();
    await gate.promise;
    await route.continue();
  });
  await page.locator('#persona-form button[value=memberships]').click();
  await pending.promise;
  try {
    await page.goto(app.adminUrl + '#access?contact=blair');
    await page.locator('#persona-form a[href*="who=blair"]').waitFor();
    assert.equal(await page.locator('#persona-contact').inputValue(), 'blair');
    assert.equal(await page.locator('[data-contact-role=editor]').isChecked(), false);
  } finally {
    gate.resolve();
  }
  await workspaceSettled(page);
  assert.equal(await page.locator('#persona-contact').inputValue(), 'blair');
  assert.equal(await page.locator('[data-contact-role=editor]').isChecked(), false);
  assert.deepEqual(app.state().config.contactRoles, [{ contactId: 'alex', roleId: 'editor' }]);
});

test('refresh after contact deletion never puts a role draft on a replacement', async (t) => {
  const { app, page } = await fixture(t);
  await openContact(page, app, 'alex');
  await page.locator('[data-contact-role=editor]').check();
  await deleteAlex(page, app);
  await refreshWorkspace(page);
  assert.equal(await page.locator('#persona-contact').inputValue(), '');
  assert.equal(await page.locator('#persona-form a[href*="activity"]').count(), 0);
  assert.equal(await page.locator('#persona-form button[value=memberships]').isDisabled(), true);
  assert.equal(await page.locator('#persona-form button[value=select]').isDisabled(), true);
  assert.equal(await page.locator('[data-action=persona-sign-in]').isDisabled(), true);
  await page.locator('#persona-contact').selectOption('blair');
  assert.equal(await page.locator('[data-contact-role=editor]').isChecked(), false);
  assert.deepEqual(app.state().config.contactRoles ?? [], []);
});

test('reordering exported web roles preserves role IDs in both membership and creation drafts', async (t) => {
  const { app, page } = await fixture(t);
  await openContact(page, app, 'alex');
  await page.locator('[data-contact-role=editor]').check();
  await page.getByText('Create a persona', { exact: true }).click();
  await page.locator('[data-new-persona-role=reviewer]').check();
  await page.route('**/__sim/api/state?summary=1', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.status.permissionModel.webRoles.reverse();
    await route.fulfill({ response, json });
  });
  await refreshWorkspace(page);
  assert.equal(await page.locator('[data-contact-role=editor]').isChecked(), true);
  assert.equal(await page.locator('[data-contact-role=reviewer]').isChecked(), false);
  assert.equal(await page.locator('[data-new-persona-role=reviewer]').isChecked(), true);
  assert.equal(await page.locator('[data-new-persona-role=editor]').isChecked(), false);
});

test('two tabs merge edits to different contacts but preserve a conflicting draft for review', async (t) => {
  const { app, page } = await fixture(t);
  const other = await page.context().newPage();
  await openContact(page, app, 'alex');
  await openContact(other, app, 'blair');
  await page.locator('[data-contact-role=editor]').check();
  await other.locator('[data-contact-role=reviewer]').check();
  assert.equal(await saveMemberships(other), 200);
  await openContact(other, app, 'alex');
  assert.equal(await saveMemberships(page), 200);
  const expected = [
    { contactId: 'blair', roleId: 'reviewer' },
    { contactId: 'alex', roleId: 'editor' },
  ];
  assert.deepEqual(app.state().config.contactRoles, expected);
  await other.locator('[data-contact-role=reviewer]').check();
  assert.equal(await saveMemberships(other), 409);
  assert.deepEqual(app.state().config.contactRoles, expected);
  await refreshWorkspace(other);
  assert.equal(await other.locator('[data-contact-role=reviewer]').isChecked(), true);
  assert.equal(await other.locator('[data-contact-role=editor]').isChecked(), false);
  assert.equal(await other.locator('#persona-form button[value=memberships]').isDisabled(), true);
  await other.getByRole('button', { name: 'Use saved roles' }).click();
  await workspaceSettled(other);
  assert.equal(await other.locator('[data-contact-role=reviewer]').isChecked(), false);
  assert.equal(await other.locator('[data-contact-role=editor]').isChecked(), true);
});

test('manual identity input survives the lazy contact re-render that previously discarded it', async (t) => {
  const { app, page, errors } = await fixture(t);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let held = 0;
  // Hold the first contact page until the user has typed, reproducing a slow response.
  await page.route('**/__sim/api/records/contact?**', async (route) => {
    const response = await route.fetch();
    if (held++ === 0) await gate;
    await route.fulfill({ response });
  });
  await page.goto(app.adminUrl + '#access');
  await page.getByRole('heading', { name: 'Identity & permissions' }).waitFor();
  await page.getByText('Advanced: configured identity (sign-in default and scripts)', { exact: true }).click();
  await page.getByLabel('Display name', { exact: true }).fill('Draft survivor');
  await page.getByLabel('Web roles', { exact: true }).fill('Reviewer');
  release();
  // The delayed contacts arrive and the whole view renders again.
  await page.locator('#persona-contact').waitFor();
  assert.equal(await page.getByLabel('Display name', { exact: true }).inputValue(), 'Draft survivor');
  assert.equal(await page.getByLabel('Web roles', { exact: true }).inputValue(), 'Reviewer');
  assert.equal(await page.locator('[data-role-choice="Reviewer"]').isChecked(), true);
  await page.getByRole('button', { name: 'Save identity' }).click();
  await page.getByText('Configuration saved.', { exact: true }).waitFor();
  assert.equal(app.state().config.identity.name, 'Draft survivor');
  assert.deepEqual(app.state().config.identity.roles, ['Reviewer']);
  // After a successful save the form shows the saved values, not a stale draft.
  await refreshWorkspace(page);
  await page.locator('#persona-contact').waitFor();
  assert.equal(await page.getByLabel('Display name', { exact: true }).inputValue(), 'Draft survivor');
  assert.deepEqual(errors, []);
});

test('contact membership checkboxes survive a workspace refresh until saved, and reset when another contact is chosen', async (t) => {
  const { app, page, errors } = await fixture(t);
  await page.goto(app.adminUrl + '#access');
  const memberships = page.getByRole('group', { name: 'Contact web-role memberships', exact: true });
  await memberships.getByLabel('Editor', { exact: true }).check();
  await refreshWorkspace(page);
  await page.getByText('Workspace refreshed.', { exact: true }).waitFor();
  await page.locator('#persona-contact').waitFor();
  assert.equal(
    await memberships.getByLabel('Editor', { exact: true }).isChecked(),
    true,
    'unsaved membership choice is kept',
  );
  await page.getByRole('button', { name: 'Save contact roles', exact: true }).click();
  await page.getByText('Configuration saved.', { exact: true }).waitFor();
  assert.deepEqual(app.state().config.contactRoles, [{ contactId: 'alex', roleId: 'editor' }]);
  assert.equal(await memberships.getByLabel('Editor', { exact: true }).isChecked(), true);
  assert.equal(await memberships.getByLabel('Reviewer', { exact: true }).isChecked(), false);
  await memberships.getByLabel('Reviewer', { exact: true }).check();
  await page.getByLabel('Local contact', { exact: true }).selectOption('blair');
  assert.equal(await memberships.getByLabel('Editor', { exact: true }).isChecked(), false);
  assert.equal(await memberships.getByLabel('Reviewer', { exact: true }).isChecked(), false);
  await page.getByLabel('Local contact', { exact: true }).selectOption('alex');
  assert.equal(await memberships.getByLabel('Editor', { exact: true }).isChecked(), true);
  assert.equal(
    await memberships.getByLabel('Reviewer', { exact: true }).isChecked(),
    false,
    'unsaved choice was discarded',
  );
  await memberships.getByLabel('Reviewer', { exact: true }).check();
  // The first save's notice can still be on screen, so the notice does not say that this save has arrived: its
  // PATCH answer does (the simulator applies the patch before it answers).
  const rolesSaved = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/__sim/api/config' && response.request().method() === 'PATCH',
  );
  await page.getByRole('button', { name: 'Save contact roles', exact: true }).click();
  assert.equal((await rolesSaved).status(), 200);
  await page.getByText('Configuration saved.', { exact: true }).waitFor();
  assert.deepEqual(
    app
      .state()
      .config.contactRoles.map((row) => row.roleId)
      .sort(),
    ['editor', 'reviewer'],
  );
  assert.deepEqual(errors, []);
});
