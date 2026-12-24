// @test-kind contract: persona pickers of the sign-in and admin pages, their shared routes, contact role picker and local metadata editor
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { personaFixture, contactId } from '../test/fixtures/persona-catalog.mjs';
import { createPersonaBrowserContext } from '../testing/personas.mjs';
import { workspaceSettled } from './shared-browser.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

test('a startup slice refines group text on sign-in and in the searchable picker and metadata editor', async (t) => {
  const groups = [
    {
      id: 'group-0',
      label: 'Refined',
      hint: 'Review queue',
      subgroups: [{ id: 'team', label: 'Members', hint: 'Assigned work' }],
    },
  ];
  const pack = {
    id: 'picker',
    name: 'Picker',
    description: 'Invented group labels',
    matches: () => true,
    presets: () => ({}),
    datasets: { display: { personaCatalog: { version: 1, groups, personas: [] } } },
  };
  const { app } = await personaFixture(t, {
    packs: [pack],
    startupProfile: {
      name: 'display',
      datasets: [{ id: 'display', profile: 'display', pack: 'picker', groupMetadata: 'slice' }],
    },
  });
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  await page.goto(app.url + '/SignIn');
  const group = '[data-persona-group="group-0"]';
  const headings = page.locator(group + ' summary');
  assert.match((await headings.allTextContents()).join(' '), /Refined.*Review queue.*Members.*Assigned work/);
  await page.goto(app.adminUrl + '#identity');
  await workspaceSettled(page);
  const picker = page.locator('#browser-persona-picker');
  await picker.locator('[data-persona-query]').fill('queue assigned');
  await picker.locator('[data-persona-result-count]').filter({ hasText: '10 of 60' }).waitFor();
  await picker.locator(group + '[open]').waitFor();
  assert.equal(
    await picker
      .locator(group + ' .persona-group-hint')
      .first()
      .innerText(),
    'Review queue',
  );
  assert.equal(await picker.locator('[data-persona-group="group-1"]').isVisible(), false);
  await page.locator('[data-persona-management] > summary').click();
  await page.locator('[data-kind]').selectOption('groups');
  await page.locator('[data-edit-entry="group-0"]').click();
  const editor = page.getByRole('dialog', { name: 'Edit group' });
  assert.equal(await editor.locator('[name="hint"]').inputValue(), 'Review queue');
  assert.equal(await editor.locator('[data-subgroup-hint]').inputValue(), 'Assigned work');
  await editor.locator('[name="label"]').fill('Updated');
  await editor.getByRole('button', { name: 'Save local metadata' }).click();
  await editor.waitFor({ state: 'detached' });
  const report = await fetch(app.url + '/_sim/api/personas').then((r) => r.json());
  const updated = report.groups.find(({ id }) => id === 'group-0');
  assert.deepEqual(
    [updated.label, updated.hint, updated.subgroups[0].hint],
    ['Updated', 'Review queue', 'Assigned work'],
  );
});

test('persona pickers: search/facets, pinning, shared routes, contact role picker and local metadata editor', async (t) => {
  const { app } = await personaFixture(t);
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(app.url + '/_sim/#identity?q=requester&tag=edit');
  // The picker is mounted again by each render of the view: it is used once the view has everything it asked for.
  await workspaceSettled(page);
  const picker = page.locator('#browser-persona-picker');
  await picker.locator('[data-persona-result-count]').filter({ hasText: '1 of 60' }).waitFor();
  assert.equal(await picker.locator('[data-persona-query]').inputValue(), 'requester');
  await picker.locator('[data-persona-clear]').click();
  await picker.locator('[data-persona-result-count]').filter({ hasText: '60 of 60' }).waitFor();
  await picker.locator('[data-persona-query]').fill('synthetic account reviewer');
  await picker.locator('[data-persona-result-count]').filter({ hasText: '1 of 60' }).waitFor();
  await picker.locator('[data-persona-pin="person-1"]').first().click();
  assert.equal(await picker.locator('[data-persona-shortcuts="pinned"] [data-persona-row]').count(), 1);
  await picker.locator('[data-persona-clear]').click();
  await picker.locator('[data-persona-query]').fill('nothing-matches');
  await picker.locator('[data-persona-empty]:not([hidden])').waitFor();
  await picker.locator('[data-persona-clear]').click();
  await picker.locator('[data-persona-facet="tags"] summary').click();
  await picker.locator('[data-persona-filter="tags"][value="review"]').check();
  await picker.locator('[data-persona-result-count]').filter({ hasText: '27 of 60' }).waitFor();
  assert.match(page.url(), /tag=review/);
  await page.reload();
  await workspaceSettled(page);
  await page.locator('#browser-persona-picker [data-persona-result-count]').filter({ hasText: '27 of 60' }).waitFor();
  await page.getByRole('button', { name: 'Choose persona', exact: true }).click();
  const dialog = page.locator('dialog.persona-picker-dialog');
  await dialog.waitFor();
  await dialog.locator('[data-persona-query]').fill('person-3');
  await dialog.locator('[data-persona-row="person-3"] [data-persona-choose]').first().click();
  assert.equal(await page.locator('#persona-contact').inputValue(), contactId(3));
  await page.locator('[data-persona-management] > summary').click();
  await page.locator('[data-add-entry]').click();
  const editor = page.locator('dialog.persona-dialog');
  await editor.locator('[name="key"]').fill('new-alias');
  await editor.locator('[name="contactId"]').fill(contactId(60));
  await editor.locator('[name="label"]').fill('New alias');
  await editor.locator('[name="group"]').selectOption('group-0');
  await editor.getByRole('button', { name: 'Save local metadata' }).click();
  await editor.waitFor({ state: 'detached' });
  const report = await fetch(app.url + '/_sim/api/personas').then((r) => r.json());
  assert.ok(report.personas.some((p) => p.key === 'new-alias'));
  await page.locator('[data-persona-management][open]').waitFor();
  await page.locator('[data-kind]').selectOption('contexts');
  await page.locator('[data-edit-entry="review"]').click();
  const setup = page.locator('dialog.persona-dialog');
  await setup.locator('[data-map="environmentVariables"] [data-map-value]').fill('"Edited variable"');
  await setup.locator('[data-map="snippetOverrides"] [data-map-value]').fill('"Edited greeting"');
  await setup.locator('[name="locale"]').fill('de-DE');
  await setup.getByRole('button', { name: 'Save local metadata' }).click();
  await setup.waitFor({ state: 'detached' });
  const edited = await fetch(app.url + '/_sim/api/personas').then((r) => r.json());
  assert.equal(edited.contexts.find((c) => c.id === 'review').environmentVariables.sample_Url, 'Edited variable');
  await page.goto(app.url + '/_sim/#identity?q=person-2');
  await page.locator('#browser-persona-picker [data-persona-row="person-2"] [data-persona-choose]').first().click();
  await page.locator('[data-persona-launch]').click();
  await page.waitForURL((url) => url.origin !== app.url && url.origin !== app.adminOrigin);
  assert.equal(await page.locator('h1').textContent(), 'Edited greeting');
  assert.deepEqual(errors, []);
  await context.close();
});

// @test-kind contract: Paqvilo's own persona picker keeps a group the user folded or opened when an update comes before the browser's queued toggle event; the order is forced by pinning in the task of the click.
test('a persona group folded or opened in the task of a picker update keeps that state', async (t) => {
  const { app } = await personaFixture(t);
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(app.url + '/_sim/#identity');
  await workspaceSettled(page);
  const picker = page.locator('#browser-persona-picker');
  await picker.locator('[data-persona-result-count]').filter({ hasText: '60 of 60' }).waitFor();
  const group = picker.locator('[data-persona-group]').first();
  // The click changes the group at once and queues its toggle event; a pin updates the picker before it.
  const clickThenUpdate = () =>
    picker.evaluate((root) => {
      root.querySelector('[data-persona-group] > summary').click();
      root.querySelector('[data-persona-pin]').click();
    });
  const shown = await group.evaluate((node) => node.open);
  await clickThenUpdate();
  assert.equal(await group.evaluate((node) => node.open), !shown, 'the update undid what the click did');
  await clickThenUpdate();
  assert.equal(await group.evaluate((node) => node.open), shown);
  assert.deepEqual(errors, []);
});

test('native grouped sign-in remains usable without JS; browser automation applies context options', async (t) => {
  const { app } = await personaFixture(t);
  const context = await browser.newContext({ javaScriptEnabled: false });
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  await page.goto(app.url + '/SignIn');
  await page.locator('[data-persona-group="group-0"]').waitFor();
  await page.locator('[data-persona-row="person-1"] [name="personaKey"]').first().click();
  await page.waitForURL(app.url + '/');
  const session = await context.request.get(app.url + '/_sim/api/session').then((r) => r.json());
  assert.equal(session.contactId, contactId(1));
  await context.close();
  const opened = await createPersonaBrowserContext(browser, {
    origin: app.url,
    personaKey: 'person-2',
    instanceKey: 'browser-test',
    timeoutMs: 0,
  });
  assert.notEqual(opened.origin, app.url);
  assert.deepEqual(opened.context.pages(), []);
  ownedFixture(t).add(() => opened.context.close());
  const childPage = await opened.context.newPage();
  assert.deepEqual(childPage.viewportSize(), { width: 1100, height: 750 });
  await childPage.goto(opened.url);
  assert.equal(await childPage.evaluate(() => navigator.language), 'fr-FR');
  assert.equal(await childPage.locator('h1').textContent(), 'Context greeting');
  await opened.context.close();
});

test('the sign-in page remembers the persona that signed in as a recent choice', async (t) => {
  const { app } = await personaFixture(t);
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  await page.goto(app.url + '/SignIn');
  await page.locator('[data-persona-query]').fill('person-1');
  await page.locator('[data-persona-row="person-1"] [name="personaKey"]').first().click();
  await page.waitForURL(app.url + '/');
  // A signed-in visitor is sent on from the sign-in page, so the picker is seen again after the session ends.
  await context.clearCookies();
  await page.goto(app.url + '/SignIn');
  const recent = page.locator('[data-persona-shortcuts="recent"]:not([hidden]) [data-persona-row="person-1"]');
  await recent.first().waitFor();
  assert.ok((await recent.count()) >= 1);
});

test('a pending persona launch keeps the picker and its caption bound to the submitted persona', async (t) => {
  const { app } = await personaFixture(t);
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  await page.goto(app.url + '/_sim/#identity');
  const picker = page.locator('#browser-persona-picker');
  await picker.locator('[data-persona-result-count]').waitFor();
  const launch = page.locator('[data-persona-launch]'),
    key = await launch.getAttribute('data-persona-launch'),
    caption = await launch.innerText();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  let calls = 0;
  await page.route('**/__sim/api/personas/launch', async (route) => {
    calls++;
    await gate;
    await route.fulfill({ status: 422, json: { error: { message: 'Fixture refused this launch.' } } });
  });
  await launch.click();
  await page.locator('#persona-session-panel[data-pending-action]').waitFor();
  assert.equal(await picker.locator('[data-persona-query]').isDisabled(), true);
  await picker.evaluate((node) =>
    node.querySelector('[data-persona-choose]').dispatchEvent(new MouseEvent('click', { bubbles: true })),
  );
  assert.equal(await launch.getAttribute('data-persona-launch'), key);
  release();
  await page.locator('#notification').filter({ hasText: 'Fixture refused this launch.' }).waitFor();
  assert.equal(await launch.getAttribute('data-persona-launch'), key);
  assert.equal(await launch.innerText(), caption);
  assert.equal(await picker.locator('[data-persona-query]').isDisabled(), false);
  assert.equal(calls, 1);
});

test('mobile persona tools reflow, keep keyboard focus, and retain the requested portal destination', async (t) => {
  const { app } = await personaFixture(t);
  const context = await browser.newContext({ viewport: { width: 320, height: 740 }, hasTouch: true, isMobile: true });
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(app.url + '/SignIn?ReturnUrl=%2F%3Frequested%3D1');
  const handoff = page.locator('[data-persona-administration="person-2"]').first();
  await handoff.click();
  await workspaceSettled(page);
  const launch = page.locator('[data-persona-launch="person-2"]');
  assert.equal(await launch.innerText(), 'Open Review setup');
  const picker = page.locator('#browser-persona-picker');
  const search = picker.locator('[data-persona-query]');
  await search.fill('person-1 ');
  await picker.locator('[data-persona-group="group-0"][open]').waitFor();
  const row = picker.locator('.persona-groups [data-persona-row="person-1"]');
  await row.locator('[data-persona-pin]').click();
  const shortcut = picker.locator('[data-persona-shortcuts="pinned"] [data-persona-pin="person-1"]');
  await shortcut.focus();
  await shortcut.press('Enter');
  assert.equal(await row.locator('[data-persona-pin]').evaluate((node) => node === document.activeElement), true);
  const details = row.getByRole('button', { name: 'Details for Persona 1' });
  await details.focus();
  await details.press('Enter');
  const detailsDialog = page.getByRole('dialog', { name: 'Persona 1' });
  await detailsDialog.waitFor();
  await page.keyboard.press('Escape');
  await detailsDialog.waitFor({ state: 'detached' });
  assert.equal(await details.evaluate((node) => node === document.activeElement), true);
  const tagFacet = picker.locator('[data-persona-facet="tags"]');
  await tagFacet.locator('summary').click();
  await tagFacet.locator('[value="review"]').check();
  await page.waitForFunction(() => location.hash.includes('tag=review'));
  const params = new URLSearchParams(new URL(page.url()).hash.split('?')[1]);
  assert.equal(params.get('panel'), 'session');
  assert.equal(params.get('returnUrl'), '/?requested=1');
  assert.equal(params.get('persona'), 'person-2');
  assert.match(new URL(page.url()).hash, /^#access\?/);
  await picker.locator('[data-persona-clear]').click();
  await page.waitForFunction(() => !location.hash.includes('tag='));
  await page.locator('[data-persona-management] > summary').click();
  await page.locator('[data-kind]').selectOption('groups');
  await page.locator('[data-edit-entry="group-0"]').click();
  const editor = page.getByRole('dialog', { name: 'Edit group' });
  await editor.waitFor();
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 740 });
    const geometry = await editor.evaluate((node) => {
      const viewport = document.documentElement.clientWidth;
      const bounds = node.getBoundingClientRect();
      const [id, label, order] = [...node.querySelectorAll('.persona-map-row input')].map((input) =>
        Math.round(input.getBoundingClientRect().width),
      );
      return {
        fits: bounds.left >= 0 && bounds.right <= viewport && node.scrollWidth <= node.clientWidth + 1,
        id,
        label,
        order,
      };
    });
    assert.ok(geometry.fits, JSON.stringify({ width, ...geometry }));
    assert.ok(Math.min(geometry.id, geometry.label, geometry.order) >= 100, JSON.stringify(geometry));
    t.diagnostic(JSON.stringify({ width, ...geometry }));
  }
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await launch.click();
  await page.waitForURL((url) => url.origin !== app.url && url.origin !== app.adminOrigin);
  assert.equal(new URL(page.url()).searchParams.get('requested'), '1');
  assert.equal(await page.locator('h1').textContent(), 'Context greeting');
  assert.deepEqual(errors, []);
});

test('adding a duplicate catalogue identifier is rejected and reset requires confirmation', async (t) => {
  const { app, call } = await personaFixture(t);
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  await page.goto(app.adminUrl + '#access');
  await workspaceSettled(page);
  await page.locator('[data-persona-management] > summary').click();
  await page.locator('[data-add-entry]').click();
  const editor = page.getByRole('dialog', { name: 'Add persona' });
  await editor.locator('[name="key"]').fill('person-1');
  await editor.locator('[name="contactId"]').fill(contactId(1));
  await editor.locator('[name="label"]').fill('Accidental replacement');
  await editor.locator('[name="group"]').selectOption('group-0');
  await editor.getByRole('button', { name: 'Save local metadata' }).click();
  await editor.getByRole('alert').filter({ hasText: 'already in use' }).waitFor();
  assert.equal((await call('/personas')).value.personas.find((item) => item.key === 'person-1').label, 'Persona 1');
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await page.getByText('Replace local catalogue', { exact: true }).click();
  const importInput = page.getByLabel('Catalogue JSON');
  await importInput.fill('{invalid');
  await page.getByRole('button', { name: 'Validate and replace' }).click();
  await page.locator('[data-import-error]').filter({ hasText: 'Enter a valid JSON catalogue' }).waitFor();
  assert.equal(await importInput.evaluate((node) => node === document.activeElement), true);
  await page.getByText('Reset local catalogue', { exact: true }).first().click();
  const beforeReset = (await call('/personas')).value.catalogDigest;
  await page.locator('[data-reset-catalog]').click();
  const confirm = page.getByRole('dialog', { name: 'Reset the local catalogue?' });
  await confirm.waitFor();
  assert.equal((await call('/personas')).value.catalogDigest, beforeReset);
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await page.locator('[data-reset-catalog]').click();
  await confirm.getByRole('button', { name: 'Reset catalogue' }).click();
  await confirm.waitFor({ state: 'hidden' });
  assert.notEqual((await call('/personas')).value.catalogDigest, beforeReset);
  await page.locator('#notification').filter({ hasText: 'Local catalogue reset.' }).waitFor();
  assert.equal(await importInput.inputValue(), '{invalid', 'the unrelated import draft stays in the editor');
});

test('catalogue import, export, override removal and isolated runtime teardown are available in Mirage', async (t) => {
  const { app, call, initial } = await personaFixture(t);
  const context = await browser.newContext({ acceptDownloads: true });
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  await page.goto(app.adminUrl + '#access');
  await workspaceSettled(page);
  await page.locator('[data-persona-management] > summary').click();
  await page.getByText('Replace local catalogue', { exact: true }).click();
  const input = page.getByLabel('Catalogue JSON');
  const next = structuredClone(initial.personaCatalog);
  next.groups.push({ id: 'empty-test-group', label: 'Éxportable test group' });
  await input.fill(JSON.stringify(next));
  await page.getByRole('button', { name: 'Validate and replace' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Replace catalogue' }).click();
  await page.locator('#notification').filter({ hasText: 'Local catalogue saved.' }).waitFor();
  assert.equal(await input.inputValue(), '');
  await page.locator('[data-kind]').selectOption('groups');
  const search = page.getByRole('searchbox', { name: 'Find catalogue entry' });
  await search.fill('exportable');
  assert.equal(await page.locator('.persona-management-list [data-edit-entry]').count(), 1);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Export catalogue' }).click(),
  ]);
  const body = await download.createReadStream();
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  const exported = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.ok(exported.groups.some((group) => group.id === 'empty-test-group'));
  assert.ok(
    exported.personas.some((persona) => persona.key === 'person-51'),
    'the export includes data pack entries',
  );
  await page.getByRole('button', { name: 'Remove override for Éxportable test group' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove override' }).click();
  await page.getByText('No entries match your search.', { exact: true }).waitFor();
  assert.equal(await search.inputValue(), 'exportable');
  assert.equal(
    (await call('/personas')).value.stateCatalog.groups.some((group) => group.id === 'empty-test-group'),
    false,
  );
  const scenario = page.locator('#persona-scenarios-panel');
  await scenario.getByText('Group 0 (1)', { exact: true }).click();
  await scenario.getByRole('button', { name: 'Launch scenario' }).click();
  await page.waitForURL((url) => url.origin !== app.url && url.origin !== app.adminOrigin);
  assert.equal(new URL(page.url()).searchParams.get('scenario'), 'review');
  await page.goto(app.adminUrl + '#access');
  await workspaceSettled(page);
  const panel = page.locator('[data-persona-management]');
  await panel.locator('summary').click();
  await panel.getByRole('button', { name: 'Stop and discard' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop and discard' }).click();
  await panel.getByText('No isolated runtimes running.').waitFor();
  assert.deepEqual((await call('/personas')).value.runtimes.items, []);
});

test('pickers of a focused profile show all groups on request and open a link to a hidden persona', async (t) => {
  const { app } = await personaFixture(t, {
    startupProfile: { name: 'team', datasets: [], personaGroups: ['group-0'] },
  });
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  const count = (text) => page.locator('[data-persona-result-count]').filter({ hasText: text }).waitFor();
  const groupSwitch = page.locator('[data-persona-groups-switch]');

  // The sign-in page keeps the filter that was typed before the switch.
  await page.goto(app.url + '/SignIn');
  await count('11 of 11');
  await page.locator('[data-persona-query]').fill('persona 3');
  await page.waitForURL(/q=persona/);
  // The page arrives with its list and count; the script adds the search once it has the personas. Their answer is held:
  // until it arrives there is no search field to see, so a visitor never meets one that lost the filter.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const personas = (url) => url.pathname === '/__sim/api/personas';
  await page.route(personas, async (route) => {
    await held;
    await route.continue();
  });
  await groupSwitch.click();
  await count('60 of 60');
  assert.equal(await page.locator('[data-persona-query]').isVisible(), false);
  release();
  await page.locator('[data-persona-query]').waitFor();
  await page.unroute(personas);
  assert.equal(await page.locator('[data-persona-query]').inputValue(), 'persona 3');
  await count('24 of 60');
  await page.locator('.persona-groups [data-persona-row="person-3"]').waitFor();
  await groupSwitch.click();
  await count(/ of 11/);

  // The administration loads all groups for a linked persona that the profile hides.
  await page.goto(app.adminUrl + '#identity?persona=person-3');
  await workspaceSettled(page);
  await page.locator('[data-persona-launch="person-3"]:not([disabled])').waitFor();
  await count('60 of 60');
  await groupSwitch.click();
  await count('11 of 11');
  await workspaceSettled(page);
  await groupSwitch.click();
  await count('60 of 60');
});

test('personas pinned in two open sign-in pages are all kept', async (t) => {
  const { app } = await personaFixture(t);
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  const pages = [await context.newPage(), await context.newPage()];
  const pins = (page) =>
    page.evaluate(() => {
      const key = Object.keys(localStorage).find((name) => name.startsWith('paqvilo:persona-picker:'));
      return key ? JSON.parse(localStorage.getItem(key)).pinned : [];
    });
  for (const page of pages) {
    await page.goto(app.url + '/SignIn');
    await page.locator('[data-persona-query]').waitFor();
  }
  const [a, b] = pages;
  const pin = async (page, key) => {
    await page.locator('[data-persona-query]').fill(key);
    await page.locator(`[data-persona-pin="${key}"]`).first().click();
    await page.locator(`[data-persona-shortcuts="pinned"] [data-persona-row="${key}"]`).first().waitFor();
  };
  await pin(a, 'person-1');
  // The browser hands the write to the other page some time after it was made: wait for it before the other page pins.
  await b.waitForFunction(() => Object.values({ ...localStorage }).some((text) => text.includes('person-1')));
  await pin(b, 'person-2');
  assert.deepEqual(await pins(b), ['person-1', 'person-2']);
});
