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
  return async (criterion, options) => {
    const app = await startOrderForm(t, criterion, options);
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

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a criterion without a row hides Activate on an inactive row; with a match the button posts the reference of the row without a dialog, and on the active row it is hidden although the criterion matches
test('a criterion hides Activate, and an active row does too', async (t) => {
  const open = await formPages(t);
  const options = { types: ['ActivateAction'], state: [1, 2] };
  const button = (page) => page.locator('button.activate-link');
  const { page: hidden } = await open(fetchOf(named('Other%')), options);
  await hidden.locator('button.activate-link.hidden').waitFor({ state: 'attached' });
  const { app, page } = await open(fetchOf(named('Row%')), options);
  assert.equal(await button(page).isVisible(), true);
  const reloaded = page.waitForEvent('load');
  const posted = page.waitForRequest((request) => request.url().includes('/_services/action-activate/'));
  await button(page).click();
  // Sent by the click itself: no dialog asks first.
  assert.deepEqual((await posted).postDataJSON(), { entityReference: { LogicalName: 'x_order', Id: ORDER } });
  await reloaded;
  assert.deepEqual(
    app.store.tableRows('x_order').map((row) => [row.statecode, row.statuscode]),
    [[0, 1]],
  );
  await page.locator('button.activate-link.hidden').waitFor({ state: 'attached' });
});

const ALERT = '.notifications > .notification.alert.alert-danger.error.alert-dismissible';
/** Counts the page loads after this call. */
function pageLoads(page) {
  const loads = [];
  page.on('load', () => loads.push(page.url()));
  return loads;
}

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a refused click closes the dialog, shows the message of the portal and keeps the page, its buttons and the row
test('the form shows a refused Delete and Deactivate to a contact and stays', async (t) => {
  const { app, page } = await (await formPages(t))(null);
  await page.locator('button.delete-link').waitFor();
  await app.store.transact(() => {
    for (const permission of app.store.state.permissions) permission.operations = ['read'];
  });
  const loads = pageLoads(page);
  const alert = page.locator(ALERT);
  await page.locator('button.deactivate-link').click();
  await alert.first().waitFor();
  assert.match(await alert.first().innerText(), /You don't have the appropriate permissions\./);
  assert.equal(await alert.first().locator('button.close').innerText(), '×');
  await page.locator('button.delete-link').click();
  await page.locator('.modal-delete .modal-footer button.primary').click();
  await alert.nth(1).waitFor();
  assert.match(
    await alert.nth(1).innerText(),
    /Permission Denied\. You do not have the appropriate Table Permissions to delete this record\./,
  );
  await page.locator('.modal-delete').waitFor({ state: 'hidden' });
  for (const kind of ['deactivate', 'delete']) {
    const button = page.locator(`button.${kind}-link`);
    assert.deepEqual([await button.isVisible(), await button.isEnabled()], [true, true], kind);
  }
  assert.deepEqual(loads, []);
  assert.deepEqual(
    app.store.tableRows('x_order').map((row) => row.statecode),
    [0],
  );
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the page of a visitor who is not signed in leaves for the address in X-Responded-JSON, without a message
test('the form sends a visitor whose session ended to the sign-in', async (t) => {
  const open = await formPages(t);
  for (const [kind, service] of [
    ['deactivate', 'action-deactivate'],
    ['delete', 'entity-grid-delete'],
  ]) {
    const { app, context, page } = await open(null);
    await page.locator(`button.${kind}-link`).waitFor();
    await context.clearCookies();
    await page.locator(`button.${kind}-link`).click();
    if (kind === 'delete') await page.locator('.modal-delete .modal-footer button.primary').click();
    // The site then takes the code of its default language out of the address.
    await page.waitForURL((url) => /^\/(en-US\/)?SignIn$/.test(url.pathname));
    assert.match(new URL(page.url()).searchParams.get('ReturnUrl'), new RegExp(`^/_services/${service}/`));
    assert.deepEqual(
      app.store.tableRows('x_order').map((row) => row.statecode),
      [0],
    );
  }
});
