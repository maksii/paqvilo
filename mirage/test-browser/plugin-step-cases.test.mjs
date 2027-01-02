// @test-kind contract: mirage/docs/operations.md (Choose the mode of a step by record): the administration page shows the cases of a step and keeps them unless the user clears them
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { pluginFixture, pluginId } from '../test/plugin-fixture.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

test('Backend operations shows the cases of a step and saves with or without them', async (t) => {
  const { app } = await pluginFixture(t);
  const key = `plugin-step:${pluginId(3)}`;
  const cases = [{ when: "fx_title eq '<b>x</b>'", mode: 'disabled' }];
  const patched = await fetch(`${app.url}/__sim/api/operations/${encodeURIComponent(key)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ mode: 'placeholder', cases }),
  });
  assert.equal(patched.status, 200, await patched.text());
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${app.adminUrl}#operations?key=${encodeURIComponent(key)}`);
  const section = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Widget step 3', exact: true }) });
  await section.getByText('Mode by record: the first case that matches').waitFor();
  assert.match(await section.locator('ol li').textContent(), /when fx_title eq '<b>x<\/b>' *disabled/);
  assert.ok((await page.getByText('by record', { exact: true }).count()) > 0);

  const configuration = () => app.state().config.operations.find((item) => item.key === key).configuration;
  const save = async () => {
    const answered = page.waitForResponse((response) => response.request().method() === 'PATCH');
    await section.getByRole('button', { name: 'Save local behaviour', exact: true }).click();
    assert.equal((await answered).status(), 200);
  };
  await section.getByLabel('Local behaviour when no case matches').selectOption('disabled');
  await save();
  assert.deepEqual([configuration().mode, configuration().cases], ['disabled', cases]);
  await section.getByLabel('Keep the cases by record').uncheck();
  await save();
  assert.equal(configuration().cases, undefined);
  await section.getByLabel('Local behaviour', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});
