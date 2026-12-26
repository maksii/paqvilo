// @test-kind contract: the real local preview, admin endpoint and Lense panel agree on the chosen data and persistence.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { lensePage } from '../test/helpers/browser-ui-coverage.mjs';
import { OverlaySession } from '../lense/session.mjs';
import { attachSession } from '../lense/browser.mjs';
import { enablePanel } from '../lense/panel.mjs';
import { SITE } from '../test/fixture.mjs';
import { createSimulator } from '../mirage/server.mjs';
import { sharedBrowser } from '../mirage/test-browser/shared-browser.mjs';
import { fixture, initial, id } from '../mirage/test/fixtures/platform-experiments.mjs';
import { ITEM_ENTITY, startPackSimulator } from '../mirage/test/support/simulation-pack-fixture.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';

const previews = sharedBrowser({ headless: true });

const pack = {
  id: 'local-samples',
  name: 'Sample workspaces',
  description: 'Synthetic cases',
  matches: () => true,
  configurationPresets: [{ id: 'limits', name: 'Limits', platformOverrides: { QueryLinkEntityLimit: 30 } }],
  presets: () => ({
    filled: {
      name: 'Workspace',
      description: 'Review scheduled work',
      configurationPreset: 'limits',
      tables: {
        item: Array.from({ length: 12 }, (_, index) => ({ itemid: String(index), name: 'Private row ' + index })),
      },
    },
    cleared: { name: 'Workspace', description: 'Try the empty view', tables: { item: [] } },
  }),
};

async function launch(t, app, sourceDir, work, phone = false) {
  let panel, detach;
  ownedFixture(t).add(() => panel?.dispose());
  ownedFixture(t).add(() => detach?.());
  const context = await previews.browser.newContext({
    serviceWorkers: 'block',
    hasTouch: phone,
    viewport: phone ? { width: 360, height: 720 } : { width: 1280, height: 900 },
  });
  const page = await lensePage(t, context);
  await context.route('**/*', (route) =>
    [app.url, app.adminOrigin].includes(new URL(route.request().url()).origin) ? route.fallback() : route.abort(),
  );
  const session = new OverlaySession({
    sourceDir,
    origin: app.url,
    site: structuredClone(SITE),
    sourceMaps: false,
    siteName: 'Local test',
    envName: 'local',
    stateDir: work,
    browser: {},
    mirage: true,
    mirageSourceRoots: [sourceDir],
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  detach = await attachSession(context, session);
  panel = enablePanel(context, session);
  await panel.ready;
  const root = page.locator('#paqvilo-panel');
  const picker = root.locator('[data-pick="preset"]');
  const review = root.locator('[data-act=ask][data-kind=preset]');
  const apply = root.locator('[data-act=confirm-yes]');
  const open = async () => {
    await root.locator('.pill:visible, .wrap.open').first().waitFor();
    if (await root.locator('.pill').isVisible()) await root.locator('.pill').click();
    await root.locator('.tabs [data-act=tab][data-v=tweaks]').click();
    await picker.waitFor();
  };
  const choose = async (key) => {
    await picker.selectOption(key);
    await review.press('Enter');
    await apply.waitFor();
  };
  const confirm = async () => {
    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), apply.click()]);
    await open();
  };
  await page.goto(app.url + '/');
  await open();
  return { page, root, picker, review, choose, apply, confirm, errors };
}

async function workspace(t) {
  const work = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'switch-panel-')));
  ownedFixture(t).remove(() => fs.rm(work, { recursive: true, force: true }));
  const sourceDir = path.join(work, 'portal');
  await fixture(sourceDir);
  const start = async () => {
    const app = await createSimulator({
      sourceDir,
      stateFile: path.join(work, 'state.json'),
      watch: false,
      port: 0,
      preset: 'filled',
      presetMode: 'bootstrap',
      initial: initial(),
      packs: [pack],
    });
    ownedFixture(t).add(() => app.close());
    return app;
  };
  return { work, sourceDir, start };
}

test('Tweaks reloads from 12 rows to empty and back, with linked settings only on explicit confirmation', async (t) => {
  const { work, sourceDir, start } = await workspace(t);
  const app = await start();
  const { root, picker, review, choose, confirm, errors, page } = await launch(t, app, sourceDir, work);
  const count = () => app.store.tableRows('item').length;
  assert.equal(count(), 12);
  assert.equal(await picker.inputValue(), '');
  assert.equal(await review.isDisabled(), true);
  const group = picker.locator('optgroup[label*="local-samples"]');
  assert.deepEqual(await group.locator('option').evaluateAll((nodes) => nodes.map((n) => n.value).sort()), [
    'cleared',
    'filled',
  ]);
  await root.locator('[data-preset-query]').fill('empty view');
  await choose('cleared');
  const confirmation = await root.locator('[role=alertdialog]').innerText();
  assert.match(confirmation, /cleared/);
  assert.ok(confirmation.includes(app.url));
  assert.match(confirmation, /private state file/);
  await page.keyboard.press('Escape');
  assert.equal(count(), 12);
  await review.click();
  await confirm();
  assert.equal(count(), 0);
  assert.deepEqual(app.state().status.lastAppliedPreset, { id: 'cleared', via: 'manual' });
  assert.equal(app.state().status.startupPreset.name, 'filled');
  await choose('filled');
  const linked = root.locator('[data-preset-configuration]');
  assert.equal(await linked.isChecked(), false);
  await confirm();
  assert.equal(count(), 12);
  assert.equal(app.state().status.activeConfigurationPreset, null);
  await choose('filled');
  await linked.check();
  await confirm();
  assert.equal(app.state().status.activeConfigurationPreset.id, 'limits');
  assert.equal(count(), 12);
  assert.deepEqual(errors, []);
});

test('a concurrent edit invalidates the reviewed preset until the operator refreshes', async (t) => {
  const { work, sourceDir, start } = await workspace(t);
  const app = await start();
  const { root, choose, apply, picker, confirm, errors } = await launch(t, app, sourceDir, work);
  await choose('cleared');
  await app.store.update('item', '0', { name: 'Other editor' }, { admin: true });
  await apply.click();
  await root.locator('.toast.bad').filter({ hasText: 'changed' }).waitFor();
  assert.equal(app.store.tableRows('item')[0].name, 'Other editor');
  assert.deepEqual(app.state().status.lastAppliedPreset, { id: 'filled', via: 'startup' });
  await root.locator('[data-act=preset-refresh]').click();
  await root.locator('[data-act=preset-refresh][aria-busy=false]').waitFor();
  assert.equal(await picker.inputValue(), '');
  await choose('cleared');
  await confirm();
  assert.equal(app.store.tableRows('item').length, 0);
  assert.deepEqual(errors, []);
});

test('a blocked DATA write leaves the file and the running rows intact in mobile Tweaks', async (t) => {
  const files = {
    'solution/Entities/x_item/Entity.xml': ITEM_ENTITY,
    'pack/data.json': JSON.stringify({ items: [{ x_itemid: id, x_name: 'Stored' }] }),
    'pack/pack.mjs': `export default {id:'local',name:'Local',description:'Test',matches:()=>true,
    presets:()=>({clear:{name:'Remove items',tables:{x_item:[]}}}),
    dataFiles:[{file:'data.json',tables:{x_item:{path:['items'],idColumn:'x_itemid'}}}]};`,
  };
  const { sim, fixture: work } = await startPackSimulator(t, files, { simulation: { level: 'simulation' } });
  const { root, choose, apply, errors } = await launch(t, sim, work.sourceDir, work.root, true);
  await choose('clear');
  assert.match(await root.locator('[role=alertdialog]').innerText(), /DATA/);
  const file = path.join(work.root, 'pack', 'data.json');
  const external = JSON.stringify({ items: [{ x_itemid: id, x_name: 'External' }] });
  await fs.writeFile(file, external);
  await apply.tap();
  await root.locator('.toast.bad').filter({ hasText: 'DATA changed' }).waitFor();
  assert.equal(await fs.readFile(file, 'utf8'), external);
  assert.equal(sim.store.tableRows('x_item')[0].x_name, 'Stored');
  assert.equal(sim.state().status.lastAppliedPreset, null);
  assert.deepEqual(errors, []);
});
