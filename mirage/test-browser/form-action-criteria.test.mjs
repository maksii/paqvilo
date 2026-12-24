// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a criterion without a row hides Delete and Deactivate, a bare filter hides nothing, and both buttons post to their service, which answers 204
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { CONTACT, ORDER, fetchOf, named, startOrderForm } from '../test/fixtures/form-action-criteria.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { signInContext } from '../testing/session.mjs';
import { openPortalPage } from './shared-browser.mjs';

async function formPages(t) {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  return async (criterion) => {
    const app = await startOrderForm(t, criterion);
    const context = await browser.newContext();
    await signInContext(context, app, CONTACT, { roles: ['Editor'] });
    const page = await context.newPage();
    await openPortalPage(page, `${app.url}/?id=${ORDER}`);
    return { app, context, page };
  };
}

test('a criterion hides Delete and Deactivate or leaves them working', async (t) => {
  const open = await formPages(t);
  const hidden = await open(fetchOf(named('Other%')));
  for (const kind of ['deactivate', 'delete']) {
    await hidden.page.locator(`button.${kind}-link.hidden`).waitFor({ state: 'attached' });
    assert.equal(await hidden.page.locator(`button.${kind}-link`).isVisible(), false, kind);
  }
  const { app, page } = await open(named('Other%'));
  const rows = () => app.store.tableRows('x_order').map((row) => [row.statecode, row.statuscode]);
  const answered = (service) => page.waitForResponse((response) => response.url().includes(`/_services/${service}/`));
  await page.locator('button.delete-link').waitFor();
  const deactivated = answered('action-deactivate');
  const reloaded = page.waitForEvent('load');
  await page.locator('button.deactivate-link').click();
  assert.equal((await deactivated).status(), 204);
  await reloaded;
  assert.deepEqual(rows(), [[1, 2]]);
  const deleted = answered('entity-grid-delete');
  await page.locator('button.delete-link').click();
  await page.locator('.modal-delete .modal-footer button.primary').click();
  assert.equal((await deleted).status(), 204);
  assert.deepEqual(rows(), []);
});

// @test-kind contract: the local form script shows a refusal, also the one that a visitor whose session ended gets as 200 with the 403 in X-Responded-JSON (that answer was recorded 2026-12-24 on a Power Pages site, two runs; what the page shows was not)
test('the form shows a refused Delete and Deactivate and keeps the row', async (t) => {
  const { app, context, page } = await (await formPages(t))(null);
  await page.locator('button.delete-link').waitFor();
  await context.clearCookies();
  const alert = page.locator('.notifications .alert-danger');
  await page.locator('button.deactivate-link').click();
  await alert.first().waitFor();
  assert.match(await alert.first().innerText(), /You don't have the appropriate permissions\./);
  await page.locator('button.delete-link').click();
  await page.locator('.modal-delete .modal-footer button.primary').click();
  await alert.nth(1).waitFor();
  assert.match(await alert.nth(1).innerText(), /Permission Denied\. You do not have the appropriate Table Permissions/);
  assert.deepEqual(
    app.store.tableRows('x_order').map((row) => row.statecode),
    [0],
  );
});
