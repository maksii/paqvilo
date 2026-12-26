// @test-kind contract: the Data packs view shows a changed dataset and refreshes it after a confirmation (mirage/docs/data-packs.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { contactId, contoso, mappings, packStateFixture, rule } from '../test/fixtures/pack-state.mjs';

const pack = (version, title) =>
  contoso({
    rules: [rule('title', title)],
    datasets: {
      items: () => ({
        provenance: { version },
        mappings,
        tables: { contact: [{ contactid: contactId(version), fullname: `Item v${version}` }] },
      }),
    },
  });

test('the view warns, refreshes one dataset and the preset rules, and then reports nothing', async (t) => {
  const { start } = await packStateFixture(t);
  const datasets = [{ id: 'items', pack: 'contoso' }];
  const first = await start(pack(1, 'one'), { datasets });
  await first.call('/plugins/title', 'PATCH', { set: { jobtitle: 'edited' } });
  await first.close();
  const app = await start(pack(2, 'two'), { datasets });
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(app.url + '/_sim/#packs');
  await page.getByText(/Dataset 'items' .*stored version 1, current version 2/).waitFor();
  await page.getByText(/title \(edited locally\)/).waitFor();
  const refresh = async (button) => {
    await page.getByRole('button', { name: button, exact: true }).click();
    await page.locator('#confirm').getByRole('button', { name: 'Refresh', exact: true }).click();
  };
  await refresh('Refresh items');
  await page.getByText('Refreshed dataset items.').waitFor();
  assert.deepEqual(
    app.store.tableRows('contact').map((row) => row.fullname),
    ['Item v2'],
  );
  await refresh('Refresh preset rules');
  await page.getByText('Refreshed the preset rules.').waitFor();
  assert.equal(app.store.state.plugins[0].set.jobtitle, 'two');
  assert.equal(
    await page
      .locator('.notice.warning')
      .filter({ hasText: /Dataset|preset/ })
      .count(),
    0,
  );
});
