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

test('a newer Mirage version refreshes Tweaks without removing an open confirmation or its focus', async (t) => {
  const { state, page } = await panelSession(t, browser, origin),
    pending = [],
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
      { id: 'one', name: label, description: 'Invented data' },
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
  assert.equal(await preset.inputValue(), 'one');
  assert.equal(await preset.getAttribute('aria-describedby'), 'pp-preset-note');
  assert.equal(await panel.locator('#pp-preset-note').innerText(), 'Invented data');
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
