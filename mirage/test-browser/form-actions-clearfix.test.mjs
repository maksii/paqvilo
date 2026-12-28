// @test-kind observation: one hosted Bootstrap 3 capture shows a basic form's .actions row with a computed ::after clearfix (content ".", clear both, display block) as high as its floated .col-sm-6 child, from the cross-origin platform preform stylesheet (dist/preform.bundle-<hash>.css: .crmEntityFormView .actions:after); the structural fallback must clear the float so an absolutely positioned footer does not cover the buttons
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

// Invented page: fields fill most of the viewport, the actions row holds a floated Bootstrap 3 column with the submit
// button, and the site's footer is absolute at the bottom of a body that reserves its height as padding.
const PAGE = `<!doctype html><html><head><style>
  body { position: relative; margin: 0; padding-bottom: 118px; min-height: 100vh; box-sizing: border-box; }
  footer { position: absolute; bottom: 0; left: 0; right: 0; height: 118px; background: #fff; }
  .col-sm-6 { float: left; width: 50%; }
  #submit { height: 42px; margin: 0; }
</style></head><body>
  <div class="crmEntityFormView"><div id="fields" style="height: 850px"></div>
    <div class="actions" style="margin: 20px 0 0; padding: 0; border: 0">
      <div class="col-sm-6 clearfix"><input type="button" id="submit" value="Submit"></div>
    </div>
  </div>
  <footer>Footer</footer>
</body></html>`;

test('the structural form fallback clears the floated actions column, so the footer does not cover the button', async (t) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  ownedFixture(t).add(() => page.close());
  await page.setContent(PAGE);
  await page.addStyleTag({
    content: await fs.readFile(new URL('../lib/platform-chrome.css', import.meta.url), 'utf8'),
  });
  const layout = await page.evaluate(() => {
    const actions = document.querySelector('.actions'),
      column = actions.firstElementChild,
      button = document.querySelector('#submit').getBoundingClientRect(),
      clearfix = getComputedStyle(actions, '::after');
    const hit = document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2);
    return {
      actions: actions.getBoundingClientRect().height,
      column: column.getBoundingClientRect().height,
      after: { content: clearfix.content, clear: clearfix.clear, display: clearfix.display },
      hit: hit?.id || hit?.tagName.toLowerCase(),
    };
  });
  assert.deepEqual(layout.after, { content: '"."', clear: 'both', display: 'block' });
  assert.ok(layout.column > 0);
  assert.equal(layout.actions, layout.column, 'the actions row is as high as its floated column');
  assert.equal(layout.hit, 'submit', 'the button, not the footer, is the hit element at its centre');
  await page.locator('#submit').click({ timeout: 5000 });
});
