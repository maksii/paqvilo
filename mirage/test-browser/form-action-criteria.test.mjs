// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a criterion without a row hides Delete and Deactivate, a bare filter hides nothing, and both buttons post to their service, which answers 204
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { CONTACT, ORDER, fetchOf, named, startOrderForm } from '../test/fixtures/form-action-criteria.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { signInContext } from '../testing/session.mjs';
import { openPortalPage } from './shared-browser.mjs';

test('a criterion hides Delete and Deactivate or leaves them working', async (t) => {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const open = async (criterion) => {
    const app = await startOrderForm(t, criterion);
    const context = await browser.newContext();
    await signInContext(context, app, CONTACT, { roles: ['Editor'] });
    const page = await context.newPage();
    await openPortalPage(page, `${app.url}/?id=${ORDER}`);
    return { app, page };
  };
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
