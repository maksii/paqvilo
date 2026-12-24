// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: what the page of a list with a metadata filter on a choices (multi-select) column shows and asks for, on an invented table
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { signInContext } from '../testing/session.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { choicesFilterSite } from '../test/support/choices-filter-site.mjs';
import { CONTACT } from '../test/support/ticket-forms-site.mjs';

async function visitor(t) {
  const site = await choicesFilterSite(t);
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const context = await browser.newContext();
  await signInContext(context, site.app, CONTACT, { roles: ['Member'] });
  const page = await context.newPage();
  const asked = [];
  page.on('request', (request) => {
    if (request.url().includes('/_services/entity-grid-data.json/')) asked.push(request.postDataJSON().metaFilter);
  });
  const rows = page.locator('.view-grid tbody tr');
  const open = async (list) => {
    await page.goto(`${site.app.url}/?list=${list}`);
    await rows.first().waitFor();
  };
  return { page, asked, rows, open };
}

test('a list with a dynamic filter on a choices column shows its rows without a filter', async (t) => {
  const { page, asked, rows, open } = await visitor(t);
  for (const list of ['Many', 'Both']) {
    asked.length = 0;
    await open(list);
    assert.equal(await rows.count(), 4, list);
    assert.equal(await page.locator('.entitylist-filter, .btn-entitylist-filter-submit').count(), 0, list);
    assert.deepEqual(asked, [null], list);
  }
});

test('a fixed option with contain-values shows the refusal of Dataverse in the grid', async (t) => {
  const { page, asked, rows, open } = await visitor(t);
  await open('Fixed');
  await page.locator('input[name="1"][value="0"]').check();
  await page.locator('.btn-entitylist-filter-submit').click();
  const alert = page.locator('.view-error .alert');
  await alert.waitFor();
  assert.equal(asked.at(-1), '1=0');
  assert.match(
    await alert.innerText(),
    /The value passed for ConditionOperator\.ContainValues is empty\. Attribute Name: x_colours, Attribute Id: [0-9a-f-]{36}$/,
  );
  assert.equal(await rows.count(), 0);
});
