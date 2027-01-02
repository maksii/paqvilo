// @test-kind observation: the style equivalents of a Bootstrap 3 site against a lookup dialog, a quick view and the icons recorded on a hosted Bootstrap 3 site on 2026-12-31
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { PLATFORM_BUNDLES, bundleSourcesFor } from '../lib/platform-manifest.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

const sheet = (id) => PLATFORM_BUNDLES.find((entry) => entry.id === id);

async function styled(t, html) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html><html dir="ltr"><body>${html}</body></html>`);
  for (const bundle of [sheet('font-awesome'), sheet('preform-style')]) {
    for (const source of bundleSourcesFor(bundle, bundle.names.BootstrapV3))
      await page.addStyleTag({ content: await fs.readFile(new URL(`../lib/${source}`, import.meta.url), 'utf8') });
  }
  return page;
}
const styles = (page, selector, names) =>
  page.locator(selector).evaluate((node, names) => names.map((name) => getComputedStyle(node)[name]), names);

test('a selected row of a lookup dialog keeps the columns of its table', async (t) => {
  const row = (css) =>
    `<tr class="${css}"><td style="width:40px"><span role="checkbox" aria-checked="true" tabindex="0"></span></td><td>Contoso</td></tr>`;
  const page = await styled(
    t,
    `<div class="crmEntityFormView"><div class="cell"><div class="entity-lookup"><div class="entity-grid"><div class="view-grid" style="font-size:20px"><table style="width:500px"><tbody>${row('')}${row('selected info')}</tbody></table></div></div></div></div></div>`,
  );
  const [plain, chosen] = await page.locator('tr').evaluateAll((rows) =>
    rows.map((row) => ({
      display: getComputedStyle(row).display,
      cells: [...row.cells].map((cell) => [cell.offsetLeft, cell.offsetWidth]),
    })),
  );
  assert.equal(chosen.display, 'table-row');
  assert.deepEqual(chosen.cells, plain.cells);
  assert.deepEqual(await styles(page, 'tr.info > td:last-child', ['backgroundColor', 'color']), [
    'rgb(237, 235, 233)',
    'rgb(50, 49, 48)',
  ]);
});

test('the grid of a lookup dialog has the compact text and a height of its own', async (t) => {
  const page = await styled(
    t,
    '<div style="font-size:20px"><div class="entity-lookup"><div class="view-grid" id="lookup"></div></div><div class="view-grid" id="list"></div></div>',
  );
  assert.deepEqual(await styles(page, '#lookup', ['fontSize', 'height']), ['17px', '300px']);
  assert.equal((await styles(page, '#list', ['fontSize']))[0], '20px');
});

test('a quick view starts at the edge of its frame', async (t) => {
  const page = await styled(
    t,
    '<style>.container{margin:0 auto;padding:0 15px}</style><div class="container quickform" id="content-container"><div id="content">x</div></div>',
  );
  assert.deepEqual(await styles(page, '#content-container', ['marginLeft', 'paddingLeft']), ['0px', '0px']);
});

test('icons use the glyph font of Bootstrap 3, and only on a Bootstrap 3 site', async (t) => {
  const page = await styled(t, '<button class="btn launchentitylookup"><span class="fa fa-search"></span></button>');
  assert.match((await styles(page, '.fa', ['fontFamily']))[0], /Glyphicons Halflings/);
  const icons = sheet('font-awesome');
  assert.deepEqual(bundleSourcesFor(icons, `/resource/powerappsportal/${icons.names.BootstrapV5}`), [
    'platform-icons.css',
  ]);
});
