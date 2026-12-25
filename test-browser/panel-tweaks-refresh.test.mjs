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

  await refresh.fulfill({ json: tweaks('permissive') });
  await panel('[data-act="permissions"][data-v="permissive"].on').waitFor();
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
