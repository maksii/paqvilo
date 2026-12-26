// @test-kind contract: Setup switches only the chosen environment, reports the next worktree and keeps invalid choices unsaved.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import YAML from 'yaml';
import { startSetupServer } from '../lense/setup/server.mjs';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { captureBrowserUiCoverage } from '../test/helpers/browser-ui-coverage.mjs';
import { sourceProfileWorkspace } from '../test/helpers/setup-source-profiles.mjs';
import { setupNotice } from './helpers/setup-notice.mjs';

test('the per-environment picker validates a personal switch and shows the next launch with the current worktree status', async (t) => {
  const { directory, config, local, dev, main } = await sourceProfileWorkspace(t);
  const shared = await fs.readFile(config, 'utf8');
  const owner = ownedFixture(t);
  const server = await startSetupServer({ directory, processEnv: {} });
  owner.add(() => server.close());
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  // The fixture closes in registration order, including on a failed assertion.
  let stopCoverage, page;
  owner.add(() => stopCoverage?.());
  owner.add(() => page?.close());
  owner.add(() => browser.close());
  page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  stopCoverage = await captureBrowserUiCoverage(page, server.url);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(server.url + '#portals');
  await page.getByRole('heading', { name: 'Exported files', exact: true }).waitFor();
  const picker = page.locator('[data-section-key="sources-example"]');
  const personal = picker.getByLabel('Personal source profile for test');
  const submit = picker.locator('form[data-key="test"]').getByRole('button', { name: 'Save personal choice' });
  const save = async (value, success = true) => {
    await personal.selectOption(value);
    const [response] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith('/_setup/api/config') && res.request().method() === 'POST'),
      submit.click(),
    ]);
    assert.equal(response.ok(), success, await response.text());
    await setupNotice(page, success ? /^Saved\./ : /absent/);
  };
  assert.match(await picker.innerText(), /prod · REAL DATA/);
  await save('current');
  assert.equal(await personal.inputValue(), 'current');
  const shown = await picker.innerText();
  assert.ok(shown.includes(path.join(dev, 'export')));
  assert.ok(shown.includes(path.join(main, 'export')));
  assert.match(shown, /development/);
  assert.match(shown, /uncommitted changes/);
  assert.equal(
    await picker.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    true,
    'picker fits the card on mobile',
  );
  const before = await fs.readFile(local, 'utf8');
  await save('missing', false);
  assert.equal(await fs.readFile(local, 'utf8'), before);
  await save('');
  assert.equal(await personal.inputValue(), '');
  assert.equal((await picker.innerText()).includes(path.join(dev, 'export')), false);
  assert.equal(await fs.readFile(config, 'utf8'), shared);
  // Moving a shared environment keeps its shared source profile, independent of the personal picker.
  await page.goto(server.url + '#environments');
  const environments = page.locator('form[data-form=environments][data-site=example]');
  await environments.locator('[name=env-id][value=prod]').fill('production');
  const [renamed] = await Promise.all([
    page.waitForResponse((res) => res.url().endsWith('/_setup/api/config') && res.request().method() === 'POST'),
    environments.getByRole('button', { name: 'Save', exact: true }).click(),
  ]);
  assert.equal(renamed.ok(), true, await renamed.text());
  await setupNotice(page, /^Saved\./);
  const saved = YAML.parse(await fs.readFile(config, 'utf8')).sites.example.environments;
  assert.equal(saved.prod, undefined);
  assert.deepEqual(saved.production, YAML.parse(shared).sites.example.environments.prod);
  assert.deepEqual(errors, []);
});
