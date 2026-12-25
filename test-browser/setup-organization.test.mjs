// @test-kind contract: Setup explains a shared organization on its member sites and shows its settings legibly on a phone.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { startSetupServer } from '../lense/setup/server.mjs';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { captureBrowserUiCoverage } from '../test/helpers/browser-ui-coverage.mjs';
import { organizationWorkspace } from '../test/helpers/setup-organization.mjs';
import { PRIVATE, layeredWorkspace } from '../test/helpers/setup-layers.mjs';
import { setupNotice } from './helpers/setup-notice.mjs';

const openSetup = async (t, directory, viewport) => {
  const owner = ownedFixture(t);
  const server = await startSetupServer({ directory, processEnv: {} });
  owner.add(() => server.close());
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  let stopCoverage, page;
  owner.add(() => stopCoverage?.());
  owner.add(() => page?.close());
  owner.add(() => browser.close());
  page = await browser.newPage({ viewport });
  stopCoverage = await captureBrowserUiCoverage(page, server.url);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { page, errors, url: server.url };
};

test('member sites name their organization, its secrets stay references and setting names stay whole at 375px', async (t) => {
  const { directory, config } = await organizationWorkspace(t);
  const saved = await fs.readFile(config, 'utf8');
  const { page, errors, url } = await openSetup(t, directory, { width: 375, height: 812 });
  await page.goto(url + '#providers');
  const services = page.locator('[data-section-key="services-writers"]');
  await services.waitFor();
  assert.match(await services.locator('summary').textContent(), /writers · services of organization workshop/);
  assert.match(await services.textContent(), /writers belongs to the shared organization workshop/);

  await page.goto(url + '#runtime-configuration');
  const settings = page.locator('[data-ui-section="settings-stage-2"]');
  await settings.locator('summary').click();
  const row = settings.locator('tr', { has: page.locator('code.setting-key', { hasText: /^organizations$/ }) });
  await row.waitFor();
  assert.match(await row.innerText(), /invented-vault\/api-key · environment variable/);
  assert.doesNotMatch(await row.innerText(), /INVENTED_API_KEY/);
  assert.equal(await row.locator('textarea').count(), 0, 'a value with secrets is not replaced from the page');
  const layout = await settings.locator('table').evaluate((table) => ({
    name: table.querySelector('tbody td').clientWidth,
    outside: [...table.querySelectorAll('textarea, select, input, button')].filter(
      (control) => control.getBoundingClientRect().right > innerWidth,
    ).length,
  }));
  assert.ok(layout.name > 200, `a setting name has the row's width (${layout.name}px)`);
  assert.equal(layout.outside, 0, 'every control fits the screen');
  assert.equal(await fs.readFile(config, 'utf8'), saved);
  assert.deepEqual(errors, []);
});

test('saving one change in a shared organization writes the shared values only, never the personal state file', async (t) => {
  const { directory, config, local } = await layeredWorkspace(t);
  const personal = await fs.readFile(local, 'utf8');
  const { page, errors, url } = await openSetup(t, directory, { width: 1280, height: 900 });
  await page.goto(url + '#runtime-configuration');
  const settings = page.locator('[data-ui-section="settings-stage-2"]');
  await settings.locator('summary').click();
  const row = settings.locator('tr', { has: page.locator('code.setting-key', { hasText: /^organizations$/ }) });
  const box = row.locator('textarea');
  const shown = await box.inputValue();
  for (const secret of PRIVATE) assert.ok(!shown.includes(secret), `the shared box holds ${secret}`);
  assert.match(
    await row.locator('[data-other-layer]').textContent(),
    /paqvilo\.config\.local\.yml sets workshop\.stateFile/,
  );
  await box.fill(shown.replace('7071', '7072'));
  await row.getByRole('button', { name: 'Save setting organizations' }).click();
  await setupNotice(page, /^Saved\./);
  const shared = await fs.readFile(config, 'utf8');
  assert.match(shared, /7072/);
  for (const secret of PRIVATE) assert.ok(!shared.includes(secret), `the shared file holds ${secret}`);
  assert.equal(await fs.readFile(local, 'utf8'), personal);

  // The personal view shows and edits the personal file.
  await page.locator('#layer').selectOption('personal');
  await settings.locator('summary').waitFor();
  if (!(await settings.getAttribute('open'))) await settings.locator('summary').click();
  assert.match(await box.inputValue(), /stateFile: \.\/private-state\/workshop\.json/);
  assert.doesNotMatch(await box.inputValue(), /7072|portals/);
  assert.deepEqual(errors, []);
});
