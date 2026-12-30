// @test-kind contract: Lense persona picker search, facets and catalogue setup behaviour of the Paqvilo panel
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { OverlaySession } from '../lense/session.mjs';
import { attachSession } from '../lense/browser.mjs';
import { enablePanel } from '../lense/panel.mjs';
import { SITE } from '../test/fixture.mjs';
import { personaFixture, contactId } from '../mirage/test/fixtures/persona-catalog.mjs';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { panelUi } from '../lense/panel-ui.mjs';
import { panelSession } from './helpers/panel-session.mjs';

async function openCatalogue(t, tweaks) {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  const origin = 'http://127.0.0.1:11114';
  const { state, page } = await panelSession(t, browser, origin);
  ownedFixture(t).add(() => browser.close());
  await page.route('**/*', (route) =>
    route.request().resourceType() === 'document'
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><main>Invented page</main>' })
      : route.fulfill({ json: tweaks }),
  );
  await page.goto(origin);
  state.ui = { open: true, tab: 'tweaks' };
  state.mirageMode = true;
  state.mirage = { active: true, version: 1 };
  await page.evaluate(panelUi, state);
  return page.locator('#paqvilo-panel');
}

test('co-occurring web roles beyond the first 24 can be selected by keyboard and stay visible when folded', async (t) => {
  const roles = Array.from({ length: 26 }, (_, i) => 'Role' + (i + 1));
  const panel = await openCatalogue(t, {
    ok: true,
    personas: [{ name: 'Reviewer', contactId: contactId(1), roles }],
    session: { supported: true },
  });
  await panel.locator('[data-act="persona-filters"]').click();
  const search = panel.locator('[data-panel-persona-query]');
  await search.fill('Role25');
  assert.equal(await panel.locator('[data-panel-persona-row]').count(), 1);
  const group = panel.getByRole('group', { name: 'Web role', exact: true });
  const more = group.locator('button[aria-expanded]');
  assert.equal(await more.count(), 1, 'co-occurring roles cannot be narrowed by persona search alone');
  assert.equal(await more.getAttribute('aria-label'), 'Show 2 more (Web role)');
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  assert.equal(await group.getByText('Role25', { exact: true }).count(), 0);
  await more.press('Enter');
  assert.equal(await more.getAttribute('aria-expanded'), 'true');
  await panel.page().keyboard.press('Tab');
  const role = group.getByRole('button', { name: 'Role25', exact: true });
  assert.equal(await role.evaluate((button) => button.matches(':focus')), true);
  await role.press('Space');
  await more.press('Space');
  assert.equal(await more.innerText(), 'Show 1 more');
  assert.equal(await role.getAttribute('aria-pressed'), 'true');
  assert.equal(await group.getByText('Role26', { exact: true }).count(), 0);
  await group.getByRole('button', { name: 'Role2', exact: true }).press('Enter');
  assert.deepEqual(await group.locator('[aria-pressed="true"]').allInnerTexts(), ['Role2', 'Role25']);
  await more.press('Enter');
  await panel.locator('[data-act="persona-clear"]').click();
  await panel.locator('[data-act="persona-filters"]').click();
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  assert.equal(await role.count(), 0);
});

test('persona filters offer alternatives matching every other filter and the current search', async (t) => {
  const personas = [
    ['Sample A', 'reader', 'north'],
    ['Sample B', 'writer', 'north'],
    ['Sample C', 'reader', 'south'],
    ['Sample D', 'helper', 'west'],
    ['Other', 'reviewer', 'north'],
  ].map(([name, role, tag], i) => ({ name, contactId: contactId(i + 1), roles: [role], tags: [tag] }));
  const panel = await openCatalogue(t, {
    ok: true,
    session: { supported: true },
    personas,
    personaIndex: personas.map((person) => ({
      ...person,
      key: person.contactId,
      text: person.name.toLowerCase(),
      group: '__other',
    })),
  });
  await panel.locator('[data-act=persona-filters]').click();
  await panel.locator('[data-panel-persona-query]').fill('sample');
  const options = (name) => panel.locator(`[data-act=persona-facet][data-facet=${name}]`);
  await options('roles').filter({ hasText: 'reader' }).click();
  await options('tags').filter({ hasText: 'north' }).click();
  assert.deepEqual(await options('roles').allTextContents(), ['reader', 'writer']);
  assert.deepEqual(await options('tags').allTextContents(), ['north', 'south']);
  assert.equal(await panel.locator('[data-panel-persona-row]').count(), 1);
  await options('roles').filter({ hasText: 'writer' }).click();
  assert.equal(await panel.locator('[data-panel-persona-row]').count(), 2);
});

test('a partial subgroup shortcut filters to that subgroup, excluding siblings and direct members', async (t) => {
  const teams = [...Array(3).fill(undefined), ...Array(45).fill('red'), ...Array(15).fill('blue')];
  const personas = teams.map((subgroup, i) => ({
    key: 'member-' + i,
    contactId: contactId(i + 1),
    name: 'Member ' + i,
    group: 'team',
    subgroup,
  }));
  const subgroups = [
    { id: 'red', label: 'Red' },
    { id: 'blue', label: 'Blue' },
  ];
  const tweaks = {
    ok: true,
    personas,
    personaIndex: personas.map((person) => ({ ...person, text: person.name.toLowerCase() })),
    personaCatalog: { groups: [{ id: 'team', label: 'Team', subgroups }] },
    session: { supported: true },
  };
  const panel = await openCatalogue(t, tweaks);
  const shortcut = panel.locator('[data-group="persona:team:blue"] [data-act="persona-group"]');
  assert.equal(await shortcut.innerText(), 'Filter by Team / Blue');
  await shortcut.click();
  assert.equal(await panel.locator('[data-panel-persona-count]').innerText(), '1–15 of 15 personas');
  assert.equal(await panel.locator('[data-group="persona:team:blue"] [data-panel-persona-row]').count(), 15);
  assert.equal(await panel.locator('[data-facet="subgroups"][aria-pressed="true"]').innerText(), 'Team / Blue');
});

// The panel of a real Mirage, on its Tweaks tab.
async function openTweaks(t, { app, sourceDir, root: stateDir }) {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true })),
    context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const session = new OverlaySession({
    sourceDir,
    origin: app.url,
    site: structuredClone(SITE),
    sourceMaps: false,
    siteName: 'Synthetic catalogue',
    envName: 'local',
    stateDir,
    browser: {},
    mirage: true,
    mirageSourceRoots: [sourceDir],
  });
  // The tab exists before interception attaches, so its first document is never reloaded as a late tab.
  const page = await context.newPage(),
    errors = [];
  const detach = await attachSession(context, session),
    panel = enablePanel(context, session, { open: async () => null });
  ownedFixture(t).add(async () => {
    await panel.dispose();
  });
  ownedFixture(t).add(async () => {
    await detach();
  });
  ownedFixture(t).add(async () => {
    await browser.close();
  });
  page.on('pageerror', (e) => {
    errors.push(e.message);
    t.diagnostic(e.message);
  });
  await page.goto(app.url);
  const root = page.locator('#paqvilo-panel');
  await root.locator('.pill').click();
  await root.locator('[data-act="tab"][data-v="tweaks"]').click();
  return { context, page, errors, root };
}

test('Lense picker searches 500 personas, combines facets and opens a catalogue setup through portal sign-in', async (t) => {
  const fixture = await personaFixture(t, { count: 500, curated: 490, groupCount: 20 });
  const { app } = fixture;
  const identityUpdate = await fixture.call('/personas/select', 'POST', { contactId: contactId(499) });
  assert.equal(identityUpdate.response.status, 200, JSON.stringify(identityUpdate.value));
  const { context, page, errors, root } = await openTweaks(t, fixture);
  await root.locator('[data-panel-persona-count]').filter({ hasText: 'of 500 personas' }).waitFor();
  assert.ok((await root.locator('[data-panel-persona-row]').count()) < 100);
  // The default persona leads, under its own group header; the catalogue groups follow as group headers.
  const groups = root.locator('[data-panel-persona-results] .group');
  assert.equal(await groups.first().getAttribute('data-group'), 'persona:default');
  assert.equal(await groups.first().locator('[data-contact]').first().getAttribute('data-contact'), contactId(499));
  const rows = root.locator('[data-panel-persona-row]');
  const keys = () => rows.evaluateAll((nodes) => nodes.map((node) => node.dataset.panelPersonaRow));
  assert.equal((await keys()).length, 51, 'the default supplements the first 50 catalogue rows');
  assert.equal(await root.locator('[data-panel-persona-count]').innerText(), '1–51 of 500 personas');
  await root.getByRole('button', { name: 'Skip to local settings' }).press('Enter');
  assert.equal(await root.locator('[data-act="permissions"]:focus').count(), 1);
  const all = new Set(await keys());
  for (let pageNumber = 2; pageNumber <= 10; pageNumber++) {
    await root.locator('[data-act="persona-page"][data-direction="1"]').click();
    const next = await keys();
    assert.equal(next.length, pageNumber === 10 ? 49 : 50);
    for (const key of next) all.add(key);
    assert.equal(all.size, Math.min(500, pageNumber * 50 + 1), 'no duplicates across pages');
  }
  assert.equal(await root.locator('[data-panel-persona-count]').innerText(), '452–500 of 500 personas');
  await root.locator('[data-panel-persona-query]').fill('requester');
  await root.locator('[data-act="persona-clear"]').click();
  // One header per group and subgroup: the first two "Group N / Team" sections fill the first page.
  const teams = root.locator('[data-panel-persona-results] .group[data-group$=":team"]');
  assert.ok((await teams.nth(0).locator('[data-panel-persona-row]').count()) >= 23);
  assert.ok((await teams.nth(1).locator('[data-panel-persona-row]').count()) >= 24);
  // A group with no row on this page starts folded; opened, it offers to show only that group.
  await root.locator('[data-act="fold"][data-id="persona:__other:"]').click();
  const other = root.locator('[data-act="persona-group"][data-group="__other"]');
  await other.click();
  await root.locator('[data-panel-persona-count]').filter({ hasText: 'of 5 personas' }).waitFor();
  assert.deepEqual(
    await root
      .locator('[data-act="persona-facet"][data-facet="groups"][aria-pressed="true"]')
      .evaluateAll((chips) => chips.map((chip) => ({ value: chip.dataset.v, label: chip.textContent }))),
    [{ value: '__other', label: 'Other contacts' }],
  );
  assert.equal(await root.locator('[data-panel-persona-row]').count(), 5);
  await root.locator('[data-act="persona-clear"]').click();
  assert.equal(await root.locator('[data-panel-persona-facets]').count(), 0, 'clearing closes the filter chips');
  await root.locator('[data-act="persona-filters"]').click();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  assert.equal(await root.locator('[data-act="persona-skip"]:focus').count(), 1, 'skip precedes all filter chips');
  await page.keyboard.press('Enter');
  assert.equal(await root.locator('[data-act="permissions"][aria-pressed="true"]:focus').count(), 1);
  await root.locator('[data-panel-persona-query]').fill('requester');
  await root.locator('[data-panel-persona-count]').filter({ hasText: 'of 1 personas' }).waitFor();
  await root.locator('[data-act="persona-facet"][data-facet="roles"][data-v="Reviewer"]').click();
  assert.equal(await root.locator('[data-act="persona-filters"]').getAttribute('aria-label'), 'Filters · 1 active');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'load' }),
    root
      .locator('[data-act="signin"][data-contact="' + contactId(1) + '"]')
      .first()
      .click(),
  ]);
  await page.waitForURL(app.url + '/');
  // Decide on a drawn state (collapsed pill or open panel), not on a panel still being drawn.
  await root.locator('.pill:visible, .wrap.open').first().waitFor();
  if (await root.locator('.pill').isVisible()) await root.locator('.pill').click();
  await root.locator('[data-act="tab"][data-v="tweaks"]').click();
  await root.locator('select[data-pick="scenario"]').selectOption('@catalogue/review-flow');
  await root.locator('[data-act="ask"][data-kind="scenario"]').click();
  // The scenario runtime's first document is held until the timers armed for its navigation have been read.
  const appOrigin = new URL(app.url).origin;
  const firstDocument = Promise.withResolvers(),
    release = Promise.withResolvers();
  await context.route(
    (url) => url.origin !== appOrigin && url.pathname === '/',
    async (route) => {
      firstDocument.resolve();
      await release.promise;
      await route.fallback();
    },
    { times: 1 },
  );
  const spy = t.mock.method(globalThis, 'setTimeout');
  await root.locator('[data-act="confirm-yes"]').click();
  await firstDocument.promise;
  const timers = spy.mock.calls.map((call) => call.arguments);
  spy.mock.restore();
  release.resolve();
  // The panel answers the request first and navigates from its own deferred callback; the guard is armed after it.
  // The deferral is found by its callback's text: a change to that callback in lense/panel.mjs must update this lookup.
  const deferral = timers.findIndex(([callback, ms]) => ms === 100 && String(callback).includes('destination.origin'));
  assert.ok(deferral >= 0, 'the panel deferred the scenario navigation');
  assert.ok(
    timers.slice(deferral + 1).some(([, ms]) => ms > 100_000 && ms <= 120_000),
    'the scenario navigation is bounded by its 120 s hang guard',
  );
  await page.waitForURL((url) => url.origin !== app.url && url.searchParams.get('scenario') === 'review');
  assert.equal(await page.locator('h1').textContent(), 'Context greeting');
  // The scenario runs on its own runtime, which reports no administration origin to the page: its session is read as a request, not from the page.
  const signed = await context.request.get(new URL('/_sim/api/session', page.url()).href).then((r) => r.json());
  assert.equal(signed.contactId, contactId(1));
  assert.deepEqual(errors, []);
});

test('the panel offers the groups a startup profile hides, keeps the choice through a reload and signs one of them in', async (t) => {
  const fixture = await personaFixture(t, {
    startupProfile: { name: 'team', datasets: [], personaGroups: ['group-0'] },
  });
  const { context, page, errors, root } = await openTweaks(t, fixture);
  const total = async (count) =>
    root
      .locator('[data-panel-persona-count]')
      .filter({ hasText: `of ${count} personas` })
      .waitFor({ state: 'attached' });
  const { total: listed, groupFilter } = await (await fetch(`${fixture.app.url}/__sim/api/personas`)).json();
  await total(listed);
  const toggle = root.locator('[data-act="persona-groups"]');
  assert.equal(await toggle.innerText(), `Show all groups (${groupFilter.hidden} more)`);
  await toggle.press('Enter');
  await total(60);
  assert.equal(await toggle.innerText(), 'Show only the profile’s groups');
  assert.equal(await toggle.evaluate((button) => button.matches(':focus')), true);
  await page.reload();
  await total(60);
  await root.locator('[data-panel-persona-query]').fill('person-3');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'load' }),
    root
      .locator(`[data-act="signin"][data-contact="${contactId(3)}"]`)
      .first()
      .click(),
  ]);
  await total(60);
  const session = await context.request.get(`${fixture.app.url}/_sim/api/session`);
  assert.equal((await session.json()).contactId, contactId(3));
  await toggle.click();
  await total(listed);
  assert.deepEqual(errors, []);
});
