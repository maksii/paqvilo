// @test-kind contract: the shared Inspect tab conveys evidence from model-driven Solution records without inferring what ran.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { lensePage } from '../test/helpers/browser-ui-coverage.mjs';
import { panelUi } from '../lense/panel-ui.mjs';
import { modelDrivenPanelData, modelDrivenPanelInspection } from '../lense/model-driven-panel.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

for (const localSimulation of [true, false])
  test(`Inspect distinguishes configured handlers, form candidates and applied resources (local=${localSimulation})`, async (t) => {
    const origin = 'http://127.0.0.1:11119';
    const context = await browser.newContext({ viewport: { width: 375, height: 700 } });
    const page = await lensePage(t, context);
    await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<main>Fixture</main>' }));
    await page.goto(origin);
    const state = {
      origin,
      token: 'test',
      localSimulation,
      inspectionVersion: 1,
      context: { pageType: 'entityrecord', entity: 'inv_item', formId: localSimulation ? 'form1' : undefined },
      catalogue: {
        forms: [
          {
            id: 'form1',
            name: 'Inventory',
            type: 'main',
            source: 'forms/main.xml',
            entity: 'inv_item',
            controls: [{ kind: 'pcf', name: 'inv_title', pcf: { name: 'Example.Editor' } }],
            events: [
              {
                name: 'onload',
                handlers: [{ functionName: 'inventory.prepare', library: 'inventory.js', enabled: false }],
              },
            ],
          },
        ],
        commands: [],
        limits: { truncated: true },
        tables: [{ logicalName: 'inv_item', columns: [{ name: 'inv_title', required: 'required', type: 'text' }] }],
      },
      diagnostics: [{ name: 'Inventory', message: 'Ambiguous mapping' }],
      resources: [
        { name: 'inventory.js', source: 'scripts/inventory.js', currentRevisionApplied: 1 },
        { name: 'unused.js', source: 'scripts/unused.js', currentRevisionApplied: 0 },
      ],
    };
    await page.evaluate((report) => {
      window.__paqviloModelPanelApi = async () => ({ ok: true, report, version: 1 });
    }, modelDrivenPanelInspection(state));
    await page.evaluate(panelUi, modelDrivenPanelData(state, { cfg: {}, ui: { open: true, tab: 'runtime' } }));
    const panel = page.locator('#paqvilo-panel');
    const group = (kind) => panel.locator(`[data-group="runtime-${kind}"]`);
    await group('forms').waitFor();
    assert.match(await panel.locator('.body').innerText(), /Solution catalogue is incomplete/);
    if (!localSimulation) assert.match(await panel.locator('.card').first().innerText(), /could not be identified/);
    const form = await group('forms').innerText();
    assert.match(form, localSimulation ? /Form open on this page/ : /Possible form/);
    assert.equal(form.match(/Inventory/g)?.length, 1);
    assert.match(await group('pcf').innerText(), /configured on the form/i);
    assert.equal((await group('columns').innerText()).match(/required/g)?.length, 1);
    assert.match(await group('assets').innerText(), /unused.js/);
    const search = panel.locator('.tools input');
    await search.fill('inventory.prepare');
    assert.match(await panel.locator('.body').innerText(), /inventory.prepare.*disabled/);
    await search.fill('ambiguous mapping');
    assert.match(await panel.locator('.body').innerText(), /Ambiguous mapping/);
  });
