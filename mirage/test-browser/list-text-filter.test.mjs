// @test-kind contract: text typed into a condition with adx:uiinputtype="text" narrows the list in the browser, and authored scripts read the platform's page globals
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInContext } from '../testing/session.mjs';
import { textFilterSite } from '../test/support/text-filter-site.mjs';
import { CONTACT } from '../test/support/ticket-forms-site.mjs';
import { sharedBrowser } from './shared-browser.mjs';

const browser = sharedBrowser({ headless: true });

async function visitor(t, settings) {
  const site = await textFilterSite(t, settings);
  const context = await browser.context(t);
  await signInContext(context, site.app, CONTACT, { roles: ['Member'] });
  return { site, page: await context.newPage() };
}

for (const [name, settings] of [
  ['Bootstrap 3', {}],
  ['Bootstrap 5', { 'Site/BootstrapV5Enabled': 'true' }],
])
  test(`typing into the text box of a FetchXML filter narrows a ${name} list`, async (t) => {
    const { site, page } = await visitor(t, settings);
    await page.goto(`${site.app.url}/?list=Mixed`);
    const rows = page.locator('.view-grid tbody tr');
    await rows.first().waitFor();
    assert.equal(await rows.count(), 4);
    const answer = () => page.waitForResponse((response) => response.url().includes('/entity-grid-data.json/'));
    const apply = async () => {
      const answered = answer();
      await page.locator('.btn-entitylist-filter-submit').click();
      const response = await answered;
      const { Records: records } = await response.json();
      await page.waitForFunction(
        (count) => document.querySelectorAll('.view-grid tbody tr').length === count,
        records.length,
      );
      return response.request().postDataJSON().metaFilter;
    };
    await page.locator('#entitylist-filters input[type=text][name="0"]').fill('fabrikam');
    assert.equal(await apply(), '0=fabrikam');
    assert.equal(await rows.count(), 2);
    await page.locator('#entitylist-filters input[type=text][name="0"]').fill('');
    await page.locator('#entitylist-filters input[type=checkbox][name="0"]').check();
    assert.equal(await apply(), '0=&0=1');
    assert.equal(await rows.count(), 1);
  });

test('the page globals are there for a page script, with the nonce of the page under a nonce policy', async (t) => {
  const policy = "script-src 'self' 'nonce'";
  const { site, page } = await visitor(t, { 'HTTP/Content-Security-Policy': policy.replaceAll("'", "''") });
  await page.goto(`${site.app.url}/?list=Mixed`);
  const seen = await page.evaluate(() => ({
    signedIn: window.isPortalUserLoggedIn,
    stored: sessionStorage.isPvaBotAuthenticated,
    nonce: window.CSPSettings.nonce,
    own: [...document.scripts].find((script) => script.textContent.includes('var isPortalUserLoggedIn')).nonce,
  }));
  assert.equal(seen.signedIn, 'True');
  assert.equal(seen.stored, 'True');
  assert.match(seen.nonce, /^\S{16,}$/);
  assert.equal(seen.nonce, seen.own);
});
