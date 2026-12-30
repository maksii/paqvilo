// @test-kind contract: Tweaks refresh keeps an open confirmation and keyboard focus
// A Tweaks refresh must not remove an open confirmation or move keyboard focus.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { panelUi } from '../lense/panel-ui.mjs';
import { panelSession } from './helpers/panel-session.mjs';

// Routed entirely by page.route; nothing listens on this loopback port.
const origin = 'http://127.0.0.1:11112';
let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

const tweaks = (permissionMode) => ({
  ok: true,
  permissionMode,
  personas: [],
  presets: [],
  tables: [],
  scenarios: [{ id: 'invented-scenario', name: 'Invented scenario' }],
});

/** Routes an invented page whose Tweaks requests stay open: `tweaksRequest(n)` is the nth one, `pending` holds all. */
async function holdTweaks(page) {
  const pending = [],
    arrivals = new EventEmitter();
  await page.route('**/*', (route) => {
    if (new URL(route.request().url()).pathname === '/__paqvilo/api/tweaks') {
      pending.push(route);
      arrivals.emit('request');
      return;
    }
    if (route.request().resourceType() === 'document')
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><main>Invented page</main>' });
    return route.fulfill({ json: { ok: true } });
  });
  const tweaksRequest = async (count) => {
    while (pending.length < count) await once(arrivals, 'request');
    return pending[count - 1];
  };
  return { pending, tweaksRequest };
}

test('hidden tabs defer reads and rendering until the panel is shown', async (t) => {
  const { state, page } = await panelSession(t, browser, origin);
  await holdTweaks(page);
  await page.goto(origin);
  await page.evaluate(() => {
    globalThis.reads = [];
    globalThis.renders = 0;
    globalThis.fetch = async (url) => {
      if (!url.endsWith('/ui')) globalThis.reads.push(url.split('/').at(-1));
      return Response.json({ ok: true, entries: [] });
    };
  });
  state.ui = { open: true, hidden: true, tab: 'tweaks' };
  state.mirageMode = true;
  state.mirage = { active: true, version: 1 };
  await page.evaluate(panelUi, state);
  const panel = page.locator('#paqvilo-panel');
  await panel.evaluate((host) => host.addEventListener('paqvilo-panel-render', () => globalThis.renders++));
  for (const version of [2, 3]) {
    state.mirage.version = version;
    await page.evaluate(panelUi, state);
  }
  const draws = () => page.evaluate(() => [globalThis.reads, globalThis.renders]);
  assert.deepEqual(await draws(), [[], 0]);
  await page.keyboard.press('Alt+Shift+KeyL');
  await panel.locator('#pp-permissions-note').waitFor();
  assert.deepEqual(await draws(), [['tweaks'], 2], 'one loading draw and one result for the latest version');
  await panel.evaluate((host) => host.__pp.openTab('explore'));
  await panel.locator('.body[aria-busy=false]').waitFor();
  assert.deepEqual(await draws(), [['tweaks', 'catalog'], 4]);
  await page.keyboard.press('Alt+Shift+KeyL');
  state.catalogVersion++;
  await page.evaluate(panelUi, state);
  assert.deepEqual(await draws(), [['tweaks', 'catalog'], 4], 'an invalidated catalogue waits for a visible tab');
  await page.keyboard.press('Alt+Shift+KeyL');
  await panel.locator('.body[aria-busy=false]').waitFor();
  assert.deepEqual(await draws(), [['tweaks', 'catalog', 'catalog'], 6]);
});

test('Mirage reads only runtime details until Tweaks needs the persona catalogue', async (t) => {
  const { state, page } = await panelSession(t, browser, origin);
  const { pending, tweaksRequest } = await holdTweaks(page);
  await page.goto(origin);
  state.ui = { open: true, tab: 'mirage' };
  state.mirageMode = true;
  state.mirage = { active: true, version: 0, loading: true };
  await page.evaluate(panelUi, state);
  const panel = page.locator('#paqvilo-panel');
  assert.equal(await panel.locator('button[data-hash="access"]').count(), 0, 'wait for initial runtime metadata');
  state.mirage = { active: true, version: 1 };
  await page.evaluate(panelUi, state);
  const initial = await tweaksRequest(1);
  assert.deepEqual(initial.request().postDataJSON(), { runtimeOnly: true });
  await panel.locator('[role=tab][data-v=tweaks]').click();
  await initial.fulfill({ json: { ok: true, tables: ['sample_entry'] } });
  const full = await tweaksRequest(2);
  assert.equal(await panel.locator('#pp-permissions-note').count(), 0, 'no partial Tweaks controls');
  assert.deepEqual(full.request().postDataJSON(), { allPersonaGroups: false });
  await full.fulfill({ json: { ...tweaks('enforce'), tables: ['sample_entry'] } });
  await panel.locator('#pp-permissions-note').waitFor();
  await panel.locator('[role=tab][data-v=mirage]').click();
  await panel.getByText('sample_entry').waitFor();
  assert.equal(pending.length, 2, 'the complete response also supplies Mirage');
});

test('a failed persona catalogue does not block the independent Mirage details read', async (t) => {
  const { state, page } = await panelSession(t, browser, origin);
  const { tweaksRequest } = await holdTweaks(page);
  await page.goto(origin);
  state.ui = { open: true, tab: 'tweaks' };
  state.mirageMode = true;
  state.mirage = { active: true, version: 1 };
  await page.evaluate(panelUi, state);
  for (const attempt of [1, 2, 3])
    await (await tweaksRequest(attempt)).fulfill({ json: { ok: false, error: 'No personas' } });
  const panel = page.locator('#paqvilo-panel');
  const ready = panel.locator('.body[aria-busy=false]');
  await ready.getByText('No personas').waitFor();
  await panel.locator('[role=tab][data-v=mirage]').click();
  const details = await tweaksRequest(4);
  const access = panel.locator('button[data-hash="access"]');
  assert.equal(details.request().postDataJSON().runtimeOnly, true);
  assert.equal(await access.count(), 0, 'a late content policy row must not move a button under the pointer');
  await details.fulfill({ json: { ok: true, tables: ['sample_entry'], status: { confinePortalPages: true } } });
  await ready.waitFor();
  assert.equal(await access.isVisible(), true);
  assert.equal(await ready.locator('[data-policy=confined]').count(), 1);
  assert.match(await ready.innerText(), /sample_entry/);
});

for (const tab of ['tweaks', 'mirage']) {
  test(`${tab} discards previous controls and confirmations when Mirage goes offline`, async (t) => {
    const { state, page } = await panelSession(t, browser, origin);
    const { tweaksRequest } = await holdTweaks(page);
    await page.goto(origin);
    state.ui = { open: true, tab };
    state.mirageMode = true;
    state.mirage = { active: true, version: 1 };
    await page.evaluate(panelUi, state);
    const panel = page.locator('#paqvilo-panel');
    const details = (name) => ({
      ...tweaks('enforce'),
      tables: [name],
      scenarios: [{ id: 'sample', name }],
      status: { confinePortalPages: name === 'new' },
    });
    await (await tweaksRequest(1)).fulfill({ json: details('old') });
    const ask = panel.locator('[data-act=ask][data-kind=scenario]');
    const dialog = panel.getByRole('alertdialog');
    if (tab === 'tweaks') {
      await ask.click();
      await dialog.waitFor();
    } else await panel.locator('[data-policy=open]').waitFor();
    state.mirage = { active: false, error: 'Preview <offline>' };
    await page.evaluate(panelUi, state);
    await panel.getByText('Preview <offline>').waitFor();
    const retry = page.waitForRequest('**/__paqvilo/api/inspect');
    await panel.getByRole('button', { name: 'Read again' }).click();
    assert.equal((await retry).postDataJSON().refresh, true);
    state.mirage = { active: true, version: 2 };
    await page.evaluate(panelUi, state);
    const recovered = await tweaksRequest(2);
    assert.equal(await dialog.count(), 0, 'the previous confirmation must not come back');
    assert.equal(await ask.count(), 0, 'the previous scenario must not be selectable');
    assert.equal(await panel.locator('button[data-hash="records?entity=old"]').count(), 0);
    assert.equal(await panel.locator('[data-policy=open]').count(), 0);
    await recovered.fulfill({ json: details('new') });
    await panel.locator('.body[aria-busy=false]').waitFor();
    if (tab === 'tweaks') {
      assert.equal(await dialog.count(), 0);
      await ask.click();
      assert.match(await dialog.innerText(), /"new"/);
    } else {
      assert.equal(await panel.locator('[data-policy=confined]').count(), 1);
      assert.equal(await panel.locator('button[data-hash="records?entity=new"]').count(), 1);
    }
  });
}

test('a scene write spanning a reconnect is never replayed or shown as a run of the new preview', async (t) => {
  const { state, page } = await panelSession(t, browser, origin);
  const { tweaksRequest } = await holdTweaks(page);
  const writing = Promise.withResolvers();
  const writes = [];
  const scene = (name) => ({ id: 'sample', name, version: name, run: null });
  let reads = 0;
  await page.route('**/__paqvilo/api/scenes', (route) =>
    route.fulfill({ json: { ok: true, scenes: [scene(++reads === 1 ? 'First' : 'Second')] } }),
  );
  await page.route('**/__paqvilo/api/scene', (route) => {
    writes.push(route.request().postDataJSON());
    writing.resolve(route);
  });
  await page.goto(origin);
  state.ui = { open: true, tab: 'tweaks' };
  state.mirageMode = true;
  const connect = async (version) => {
    state.mirage = { active: true, version };
    await page.evaluate(panelUi, state);
    await (await tweaksRequest(version)).fulfill({ json: { ...tweaks('enforce'), sceneCount: 1 } });
    await page.locator('#paqvilo-panel .body[aria-busy=false] .pp-scene').waitFor();
  };
  await connect(1);
  const panel = page.locator('#paqvilo-panel');
  await panel.getByRole('button', { name: 'Start scene' }).click();
  const pending = await writing.promise;
  state.mirage = { active: false, error: 'Preview offline' };
  await page.evaluate(panelUi, state);
  await connect(2);
  assert.equal(await panel.locator('[data-pick=scene]').count(), 0);
  const run = { runId: 'first', status: 'running', completed: 1, total: 2 };
  await pending.fulfill({ json: { ok: true, scene: { ...scene('First'), run } } });
  await panel.getByRole('button', { name: 'Start scene', disabled: false }).waitFor();
  assert.equal(await panel.locator('[data-pick=scene] option:checked').textContent(), 'Second (sample)');
  assert.equal(reads, 2);
  assert.deepEqual(writes, [{ action: 'start', id: 'sample', version: 'First' }]);
});

test('Tweaks follows a running scene through completion, refreshing only the visible card', async (t) => {
  const { state, page } = await panelSession(t, browser, origin);
  const { tweaksRequest } = await holdTweaks(page);
  await page.goto(origin);
  // Count reads as they start in the document, before a network route can race the visibility event.
  await page.evaluate(() => {
    globalThis.sceneReads = 0;
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (url !== '/__paqvilo/api/scenes') return fetch(url, options);
      const completed = ++globalThis.sceneReads;
      const scenes = [{ id: 'idle', name: 'Sample', run: null }];
      const run = { status: completed === 3 ? 'completed' : 'running', completed, total: 3 };
      if (completed <= 3) scenes.push({ id: 'sample', name: 'Sample', run });
      return Response.json({ ok: true, scenes });
    };
  });
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2030-01-01T00:01:00Z'));
  state.ui = { open: true, tab: 'tweaks' };
  state.mirageMode = true;
  state.mirage = { active: true, version: 1 };
  await page.evaluate(panelUi, state);
  await (await tweaksRequest(1)).fulfill({ json: { ...tweaks('enforce'), sceneCount: 2 } });
  const panel = page.locator('#paqvilo-panel');
  const progress = (n) => panel.locator(`.pp-scene progress[value="${n}"]`).waitFor();
  await progress(1);
  const picker = panel.locator('[data-pick="scene"]');
  assert.equal(await picker.inputValue(), 'sample', 'opening Tweaks initially selects the active scene');
  await panel.evaluate((host) => {
    globalThis.panelRenders = 0;
    host.addEventListener('paqvilo-panel-render', () => globalThis.panelRenders++);
  });
  await page.clock.fastForward(1000);
  await progress(2);
  const hidden = (value) =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value });
      document.dispatchEvent(new Event('visibilitychange'));
    }, value);
  await hidden(true);
  await page.clock.fastForward(3000);
  assert.equal(await page.evaluate(() => globalThis.sceneReads), 2, 'background tabs do not read progress');
  await hidden(false);
  await panel.locator('.pp-scene').getByText('Scenes', { exact: true }).waitFor();
  assert.equal(await picker.inputValue(), 'sample', 'completion keeps the selected result in view');
  assert.deepEqual(await picker.locator('option').allTextContents(), ['Sample (idle)', 'Sample (sample)']);
  assert.match(await panel.locator('.pp-scene').innerText(), /Completed · 3 \/ 3/);
  assert.equal(await page.evaluate(() => globalThis.sceneReads), 3, 'the visible tab refreshes immediately');
  assert.equal(await page.evaluate(() => globalThis.panelRenders), 0, 'progress does not redraw the whole panel');
  await page.clock.fastForward(3000);
  assert.equal(await page.evaluate(() => globalThis.sceneReads), 3, 'polling stops after completion');
  await panel.getByRole('button', { name: 'Refresh scenes' }).press('Enter');
  await picker.locator('option[value="sample"]').waitFor({ state: 'detached' });
  assert.equal(await picker.inputValue(), 'idle', 'a removed scene falls back to the remaining choice');
});

test('a newer Mirage version refreshes Tweaks without removing an open confirmation or its focus', async (t) => {
  const { state, page } = await panelSession(t, browser, origin);
  const { tweaksRequest } = await holdTweaks(page);
  const panel = (selector) => page.locator('#paqvilo-panel').locator(selector);

  await page.goto(origin);
  state.ui = { open: true, tab: 'tweaks' };
  state.mirageMode = true;
  state.mirage = { active: true, version: 1 };
  await page.evaluate(panelUi, state);
  await (await tweaksRequest(1)).fulfill({ json: tweaks('enforce') });
  await panel('[data-act="ask"][data-kind="scenario"]').click();
  const cancel = panel('[data-act="confirm-no"]');
  await cancel.waitFor();
  const cancelFocused = () => cancel.evaluate((node) => node.getRootNode().activeElement === node && node.isConnected);
  assert.equal(await cancelFocused(), true);

  // The runtime reports a newer version; its Tweaks request is held open by the route gate.
  state.mirage = { active: true, version: 2 };
  await page.evaluate(panelUi, state);
  const refresh = await tweaksRequest(2);
  await page.waitForFunction(
    () =>
      document.getElementById('paqvilo-panel').shadowRoot.querySelector('.body').getAttribute('aria-busy') === 'true',
  );
  assert.equal(await panel('[role="alertdialog"]').count(), 1, 'the confirmation stays while Tweaks refresh');
  assert.equal(await cancelFocused(), true, 'keyboard focus stays on the safe action during the refresh');
  const apply = panel('[data-act="confirm-yes"]');
  assert.equal(await apply.isDisabled(), true, 'a scenario cannot be applied before its new definition arrives');

  await refresh.fulfill({ json: tweaks('permissive') });
  await panel('[data-act="permissions"][data-v="permissive"].on').waitFor();
  assert.equal(await apply.isEnabled(), true, 'the unchanged scenario can be applied after the refresh');
  assert.equal(await panel('[role="alertdialog"]').count(), 1);
  assert.equal(await cancelFocused(), true, 'the refreshed render keeps focus on the same action');
  await cancel.press('Escape');
  assert.equal(await panel('[role="alertdialog"]').count(), 0, 'Escape dismisses only the confirmation');
  const ask = panel('[data-act="ask"][data-kind="scenario"]');
  assert.equal(await ask.evaluate((node) => node.matches(':focus')), true);
  await ask.press('Enter');
  await cancel.click();
  assert.equal(await ask.evaluate((node) => node.matches(':focus')), true, 'Cancel returns to the initiating action');
});

test('a choice of persona groups that is made while Tweaks refresh is read after the refresh', async (t) => {
  const { state, page } = await panelSession(t, browser, origin);
  const { pending, tweaksRequest } = await holdTweaks(page);
  const listed = (showingAll) => ({
    ...tweaks('enforce'),
    session: { supported: true },
    personas: [{ contactId: 'a', label: 'Member', name: 'Member', roles: [] }],
    personaCatalog: { groups: [], groupFilter: { hidden: 2, showingAll } },
  });
  const asksForAll = (route) => route.request().postDataJSON().allPersonaGroups;
  await page.goto(origin);
  state.ui = { open: true, tab: 'tweaks' };
  state.mirageMode = true;
  state.mirage = { active: true, version: 1 };
  await page.evaluate(panelUi, state);
  await (await tweaksRequest(1)).fulfill({ json: listed(false) });
  const toggle = page.locator('#paqvilo-panel [data-act="persona-groups"]');
  await toggle.waitFor();

  state.mirage = { active: true, version: 2 };
  await page.evaluate(panelUi, state);
  const refresh = await tweaksRequest(2);
  await toggle.click();
  assert.equal(pending.length, 2, 'one read at a time');
  assert.equal(asksForAll(refresh), false);
  await refresh.fulfill({ json: listed(false) });

  const chosen = await tweaksRequest(3);
  assert.equal(asksForAll(chosen), true);
  await chosen.fulfill({ json: listed(true) });
  await toggle.filter({ hasText: 'Show only the profile’s groups' }).waitFor();
  assert.equal(pending.length, 3, 'the choice is read once');
});

test('narrow Tweaks wraps catalogue labels and confirms the visible choice after a preset refresh', async (t) => {
  const { state, page } = await panelSession(t, browser, origin);
  const label = 'Invented'.repeat(15);
  const runtime = {
    ...tweaks('enforce'),
    session: { supported: true, signedIn: true, name: label, roles: [label] },
    personas: [{ contactId: 'a', label: 'Member', name: label, roles: [label] }],
    preview: { eligible: true, enabled: false },
    scenarios: [
      { id: 'guest', name: 'Guest' },
      {
        id: 'review',
        name: 'Review',
        catalogue: true,
        preset: 'one',
        persona: 'Member',
        description: '<Review> ' + label,
      },
    ],
    presets: [
      { id: 'one', name: label, pack: label, description: 'Invented data' },
      { id: 'old', name: 'Old preset' },
    ],
  };
  await page.route('**/*', (route) =>
    route.request().resourceType() === 'document'
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><main>Invented page</main>' })
      : route.fulfill({ json: route.request().url().endsWith('/tweaks') ? runtime : { ok: true } }),
  );
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(origin);
  state.ui = { open: true, tab: 'tweaks' };
  state.mirageMode = true;
  state.mirage = { active: true, version: 1 };
  await page.evaluate(panelUi, state);
  const panel = page.locator('#paqvilo-panel');
  const fits = () => panel.locator('.body').evaluate((body) => body.scrollWidth <= body.clientWidth);
  await panel.locator('[data-act="persona-filters"]').click();
  assert.equal(await fits(), true, 'session name, contact and filter can wrap');
  for (const kind of ['permissions', 'preview']) {
    const group = panel.locator(`[role="group"][aria-describedby="pp-${kind}-note"]`);
    assert.equal(await group.locator('[aria-pressed="true"]').count(), 1);
    assert.match(await panel.locator(`#pp-${kind}-note`).innerText(), /reloads the page/);
  }
  const scenario = panel.getByRole('combobox', { name: 'Scenario' });
  assert.equal(await scenario.getAttribute('aria-describedby'), null);
  await scenario.selectOption('review');
  assert.equal(await scenario.getAttribute('aria-describedby'), 'pp-scenario-note');
  assert.equal(await panel.locator('#pp-scenario-note').innerText(), '<Review> ' + label);
  assert.match(await scenario.locator('option:checked').textContent(), /isolated setup/);
  assert.equal(await fits(), true, 'long scenario descriptions wrap without truncation');
  const preset = panel.getByRole('combobox', { name: 'Preset' });
  await preset.selectOption('old');
  runtime.presets.pop();
  state.mirage.version++;
  await page.evaluate(panelUi, state);
  await preset.locator('option[value="old"]').waitFor({ state: 'detached' });
  assert.equal(await preset.inputValue(), '', 'a removed choice cannot silently switch to the first preset');
  assert.equal(await panel.locator('[data-act="ask"][data-kind="preset"]').isDisabled(), true);
  await preset.selectOption('one');
  assert.equal(await preset.inputValue(), 'one');
  assert.equal(await preset.getAttribute('aria-describedby'), 'pp-preset-note');
  assert.equal(await panel.locator('#pp-preset-note').innerText(), 'Invented data');
  const details = panel.locator('[data-preset-details]');
  assert.equal(await details.count(), 1, 'a native select can clip the ID and omit the pack');
  const text = await details.innerText();
  assert.ok(text.includes('ID · one'));
  assert.ok(text.includes('Pack · ' + label));
  assert.equal(await fits(), true, 'long pack metadata wraps');
  await panel.locator('[data-act="ask"][data-kind="preset"]').click();
  const dialog = panel.getByRole('alertdialog');
  assert.equal(await dialog.count(), 1);
  assert.ok((await dialog.innerText()).includes(label));
  assert.equal(await fits(), true, 'the full replacement warning fits');
  runtime.presets[0].name = 'Different preset';
  state.mirage.version++;
  await page.evaluate(panelUi, state);
  await preset.locator('option').filter({ hasText: 'Different preset' }).waitFor({ state: 'attached' });
  await dialog.locator('[data-act="confirm-yes"]').click();
  await panel.locator('.toast.bad').filter({ hasText: 'This choice changed' }).waitFor();
  assert.equal(await panel.locator('[data-act="ask"][data-kind="preset"]:focus').count(), 1);
  runtime.personas = [];
  state.mirage.version++;
  await page.evaluate(panelUi, state);
  const manage = panel.getByRole('button', { name: 'Manage personas in Mirage admin' });
  assert.equal(await manage.getAttribute('data-hash'), 'access');
  assert.equal(await panel.locator('[data-panel-persona-query]').count(), 0);
});

async function presetSession(t) {
  const { state, page } = await panelSession(t, browser, origin);
  const runtime = {
    ...tweaks('enforce'),
    personaCatalog: { transliterations: { ø: 'o' } },
    activeScenario: { id: 'invented-scenario', name: 'Invented scenario' },
    presets: [
      { id: 'empty', name: 'Sample', description: 'Empty the tables', source: 'builtin' },
      {
        id: 'review',
        name: 'Sample',
        description: 'Review Étude <img src=x> records · søknad',
        source: 'builtin',
        pack: 'Demo',
        configurationPreset: 'review-settings',
      },
      { id: 'retired', name: 'Retired', source: 'stored', unavailable: true, reason: 'Register the missing pack.' },
      {
        id: 'dormant',
        name: 'Dormant',
        source: 'stored',
        configurationPreset: 'old',
        configurationUnavailable: true,
        configurationReason: 'The linked settings were removed.',
      },
      { id: 'duplicate', name: 'Duplicate A' },
      { id: 'duplicate', name: 'Duplicate B' },
    ],
    presetContext: {
      target: 'Portal A on 127.0.0.1',
      persistence: 'Simulation writes project DATA files.',
      startupPreset: { name: 'review', mode: 'bootstrap', applied: false },
      lastAppliedPreset: { id: 'empty', via: 'manual', applyConfiguration: false },
      version: 'abc',
    },
  };
  const writes = [];
  const controls = {};
  await page.route('**/*', async (route) => {
    const request = route.request();
    if (request.resourceType() === 'document')
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><main>Invented page</main>' });
    if (request.url().endsWith('/tweaks')) {
      if (controls.hold) {
        controls.arrived.resolve();
        await controls.hold.promise;
      }
      return route.fulfill({ json: runtime });
    }
    if (request.url().endsWith('/preset')) {
      writes.push(request.postDataJSON());
      return route.fulfill({ json: { ok: false, error: 'Project DATA write denied.' } });
    }
    return route.fulfill({ json: { ok: true } });
  });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(origin);
  state.ui = { open: true, tab: 'tweaks' };
  state.mirageMode = true;
  state.mirage = { active: true, version: 1 };
  await page.evaluate(panelUi, state);
  const panel = page.locator('#paqvilo-panel');
  const preset = panel.getByRole('combobox', { name: 'Preset' });
  await preset.waitFor();
  const review = panel.locator('[data-act=ask][data-kind=preset]');
  const dialog = panel.getByRole('alertdialog');
  const confirm = dialog.locator('[data-act=confirm-yes]');
  const linked = dialog.locator('[data-preset-configuration]');
  const refresh = panel.locator('[data-act=preset-refresh]');
  const update = async () => {
    state.mirage.version++;
    await page.evaluate(panelUi, state);
  };
  return { page, panel, preset, review, dialog, confirm, linked, refresh, update, writes, runtime, controls };
}

test('preset discovery searches descriptions and origins and never guesses between equal names or duplicate IDs', async (t) => {
  const { page, panel, preset, review, writes } = await presetSession(t);
  assert.equal(await preset.inputValue(), '');
  assert.equal(await review.isDisabled(), true);
  assert.match(await preset.locator('[value=empty]').textContent(), /Sample.*empty/);
  assert.match(await preset.locator('[value=review]').textContent(), /Sample.*review/);
  assert.match(await preset.locator('optgroup:has([value=review])').getAttribute('label'), /Demo/);
  assert.match(await preset.locator('optgroup:has([value=retired])').getAttribute('label'), /stored/i);
  await preset.selectOption('retired');
  assert.match(await panel.locator('.body').innerText(), /Register the missing pack/);
  assert.equal(await review.isDisabled(), true);
  await preset.selectOption('duplicate');
  assert.match(await panel.locator('.body').innerText(), /duplicate ID/i);
  assert.equal(await review.isDisabled(), true);
  const find = panel.locator('[data-preset-query]');
  await find.pressSequentially('demo etude');
  assert.equal(await find.inputValue(), 'demo etude');
  assert.equal(await find.evaluate((node) => node.matches(':focus')), true);
  assert.deepEqual(
    await preset.locator('optgroup option').evaluateAll((items) => items.map((option) => option.value)),
    ['review'],
  );
  assert.equal(await preset.inputValue(), '');
  await preset.selectOption('review');
  assert.match(await panel.locator('#pp-preset-note').innerText(), /<img src=x>/);
  assert.equal(await panel.locator('img').count(), 0);
  await find.fill('soknad');
  assert.equal(await preset.locator('optgroup option').count(), 1, 'use the loaded catalogue for the first search');
  await find.fill('no results');
  assert.equal(await review.isDisabled(), true);
  assert.match(await panel.locator('.body').innerText(), /no matching presets/i);
  await page.keyboard.press('Escape');
  assert.equal(await find.inputValue(), '');
  assert.equal(await preset.inputValue(), '');
  assert.deepEqual(writes, []);
});

test('preset review identifies the local target and persistence, and linked settings require a fresh choice', async (t) => {
  const { page, panel, preset, review, dialog, confirm, linked, writes } = await presetSession(t);
  await preset.selectOption('review');
  await review.press('Enter');
  const message = await dialog.innerText();
  assert.match(message, /Portal A on 127.0.0.1/);
  assert.match(message, /project DATA/);
  assert.match(message, /replace local records, roles, identity and settings/);
  assert.match(message, /review/);
  assert.match(await panel.locator('.body').innerText(), /Last applied.*empty/i);
  assert.match(await panel.locator('.body').innerText(), /Last scenario.*Invented scenario/i);
  assert.equal(await panel.locator('[data-pick=scenario]').inputValue(), 'invented-scenario');
  assert.match(await panel.locator('.body').innerText(), /Startup.*review.*bootstrap.*existing/i);
  assert.equal(await panel.locator('.body').evaluate((body) => body.scrollWidth <= body.clientWidth), true);
  const cancel = dialog.locator('[data-act=confirm-no]');
  assert.equal((await confirm.boundingBox()).y, (await cancel.boundingBox()).y, 'narrow actions stay together');
  assert.equal(
    await linked.evaluate((input) => {
      const box = input.getBoundingClientRect();
      const label = input.nextElementSibling.getBoundingClientRect();
      return box.right <= label.left && box.top < label.bottom && box.bottom > label.top;
    }),
    true,
    'the setting and its label share a row',
  );
  assert.equal(await linked.isChecked(), false);
  await linked.press('Space');
  assert.equal(await linked.isChecked(), true);
  await page.keyboard.press('Escape');
  assert.deepEqual(writes, []);
  assert.equal(await review.evaluate((node) => node.matches(':focus')), true);
  await page.keyboard.press('Enter');
  assert.equal(await linked.isChecked(), false);
  await confirm.click();
  await panel.locator('.toast.bad').filter({ hasText: 'Project DATA write denied' }).waitFor();
  assert.deepEqual(writes, [{ id: 'review', version: 'abc', applyConfiguration: false }]);
  assert.equal(await preset.inputValue(), 'review');
  await review.click();
  await linked.check();
  await confirm.click();
  await page.waitForFunction(
    () => document.querySelector('#paqvilo-panel').shadowRoot.querySelector('.working').hidden,
  );
  assert.deepEqual(writes.at(-1), { id: 'review', version: 'abc', applyConfiguration: true });
  await preset.selectOption('dormant');
  await review.click();
  assert.match(await dialog.innerText(), /linked settings were removed/);
  assert.equal(await linked.isEnabled(), false);
});

test('a pending or failed refresh never applies stale presets and Retry reads the latest choices', async (t) => {
  const { page, panel, preset, review, dialog, confirm, linked, refresh, writes, update, controls, runtime } =
    await presetSession(t);
  assert.equal(await refresh.count(), 1);
  await preset.selectOption('review');
  await review.click();
  await linked.check();
  const cancel = dialog.locator('[data-act=confirm-no]');
  await cancel.focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await confirm.evaluate((button) => button.matches(':focus')), true);
  controls.arrived = Promise.withResolvers();
  controls.hold = Promise.withResolvers();
  try {
    await update();
    await controls.arrived.promise;
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await review.isDisabled(), true);
    assert.equal(await cancel.evaluate((button) => button.matches(':focus')), true);
    runtime.presetContext.version = 'next';
    runtime.presetContext.target = 'Another local runtime';
  } finally {
    controls.hold.resolve();
  }
  await panel.locator('.body[aria-busy=false]').waitFor();
  assert.equal(await cancel.evaluate((button) => button.matches(':focus')), true);
  assert.equal(await linked.count(), 0);
  await confirm.click();
  assert.deepEqual(writes, []);
  await panel.locator('.toast.bad').filter({ hasText: 'This choice changed' }).waitFor();
  await preset.selectOption('review');
  await review.click();
  assert.equal(await linked.isChecked(), false);
  runtime.ok = false;
  runtime.error = 'No preset response';
  const finalRead = Promise.withResolvers();
  const release = Promise.withResolvers();
  let reads = 0;
  await page.route('**/tweaks', async (route) => {
    reads++;
    if (reads === 3) {
      finalRead.resolve();
      await release.promise;
    }
    return route.fallback();
  });
  const retry = panel.getByRole('button', { name: 'Retry' });
  try {
    await refresh.click();
    await finalRead.promise;
    await panel.getByText('No preset response').waitFor();
    assert.equal(await retry.isDisabled(), true, 'the last automatic read is still pending');
  } finally {
    release.resolve();
  }
  await panel.locator('.body[aria-busy=false]').getByText('No preset response').waitFor();
  assert.equal(await dialog.count(), 0);
  runtime.ok = true;
  await retry.click();
  await preset.waitFor();
  assert.equal(reads, 4, 'one manual retry follows the three failed reads');
  assert.equal(await preset.inputValue(), '');
  assert.equal(await dialog.count(), 0);
  assert.deepEqual(writes, []);
});

test('Escape during a refresh returns to the preset picker while review is disabled', async (t) => {
  const { page, panel, preset, review, dialog, controls, update, writes } = await presetSession(t);
  await preset.selectOption('review');
  await review.click();
  controls.arrived = Promise.withResolvers();
  controls.hold = Promise.withResolvers();
  try {
    await update();
    await controls.arrived.promise;
    assert.equal(await review.isDisabled(), true);
    await page.keyboard.press('Escape');
    assert.equal(await dialog.count(), 0);
    assert.equal(await preset.evaluate((select) => select.matches(':focus')), true);
  } finally {
    controls.hold.resolve();
  }
  await panel.locator('.body[aria-busy=false]').waitFor();
  assert.equal(await preset.evaluate((select) => select.matches(':focus')), true);
  assert.deepEqual(writes, []);
});

test('starting a new search cancels a preset review without moving the caret or keeping its opt-in', async (t) => {
  const { page, panel, preset, review, dialog, linked, writes } = await presetSession(t);
  await preset.selectOption('review');
  await review.click();
  await linked.check();
  const find = panel.locator('[data-preset-query]');
  await find.focus();
  await page.keyboard.type('etude');
  assert.equal(await find.inputValue(), 'etude');
  assert.equal(await find.evaluate((input) => input.selectionStart), 5);
  assert.equal(await dialog.count(), 0);
  assert.equal(await preset.inputValue(), '');
  await preset.selectOption('review');
  await review.click();
  assert.equal(await linked.isChecked(), false);
  assert.deepEqual(writes, []);
});

test('a preset that stops matching the current search cannot stay armed across refreshes', async (t) => {
  const { panel, preset, review, runtime, update } = await presetSession(t);
  const find = panel.locator('[data-preset-query]');
  await find.fill('étude');
  await preset.selectOption('review');
  assert.equal(await review.isEnabled(), true);
  runtime.presets[1].description = 'A new task';
  await update();
  await preset.locator('option[value="review"]').waitFor({ state: 'detached' });
  assert.equal(await preset.inputValue(), '');
  assert.equal(await review.isDisabled(), true);
  assert.equal(await panel.locator('#pp-preset-note').count(), 0);
  runtime.presets[1].description = 'Review Étude records';
  await update();
  await preset.locator('option[value="review"]').waitFor({ state: 'attached' });
  assert.equal(await preset.inputValue(), '');
  assert.equal(await review.isDisabled(), true);
});
