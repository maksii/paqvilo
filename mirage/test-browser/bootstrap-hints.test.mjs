// @test-kind unproven: the local tooltip and popover adapter modelled on Bootstrap 3.4.1; the expected markup and places were read from the package once, not from a recorded case
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { loopbackServer } from './shared-browser.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

// The rules of a Bootstrap 3 stylesheet that decide whether a hint is visible, and a theme with light text on black.
const STYLE = `body{margin:0;height:2000px}
.tooltip{position:absolute;display:block;opacity:0}.tooltip.in{opacity:.9}.tooltip.top{margin-top:-3px}
.popover{position:absolute;top:0;left:0;display:none;width:200px;background-color:#000;color:#fff}.popover.top{margin-top:-10px}
.popover>.arrow{position:absolute}#info,#edge{position:absolute;top:300px;left:400px;width:20px;height:20px}#edge{left:0}`;
const PAGE = (style) =>
  `<!doctype html><html lang="en"><head><title>Hints</title><style>${style}</style></head><body>
<button type="button" id="info" title="Order notes">i</button><button type="button" id="edge">e</button>
<div id="rows"><button type="button" class="row-hint" title="Row one">1</button></div>
<script src="/jquery.js"></script><script src="/adapter.js"></script></body></html>`;

const SCRIPTS = {
  '/jquery.js': '../node_modules/jquery/dist/jquery.min.js',
  '/adapter.js': '../lib/bootstrap-plugins-compat.js',
};
async function open(t, html) {
  const { origin } = await loopbackServer(t, async (req, res) => {
    const script = SCRIPTS[req.url];
    if (script) {
      res.setHeader('content-type', 'text/javascript');
      return res.end(await fs.readFile(new URL(script, import.meta.url)));
    }
    res.setHeader('content-type', 'text/html');
    return res.end(req.url === '/' ? html : '');
  });
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  return { page, errors };
}
const describe = (page, selector) =>
  page.locator(selector).evaluate((node) => {
    const { top, left, height } = node.getBoundingClientRect();
    const { display, color, backgroundColor } = getComputedStyle(node);
    return { classes: node.className, display, color, backgroundColor, bottom: Math.round(top + height), left };
  });

test('a popover takes its look from the stylesheet of the site and stands above its element', async (t) => {
  const { page, errors } = await open(t, PAGE(STYLE));
  await page.evaluate(() => {
    const $ = window.jQuery;
    window.events = [];
    for (const name of ['show', 'inserted', 'shown', 'hide', 'hidden'])
      $('#info').on(name + '.bs.popover', () => window.events.push(name));
    $('#info').popover({
      trigger: 'manual',
      placement: 'top',
      html: true,
      container: 'body',
      content: '<b>Bold</b> <a href="javascript:void(0)" onclick="void 0">link</a><script>void 0</script>',
    });
    $('#info').popover('show');
  });
  await page.waitForFunction(() => window.events.includes('shown'));
  assert.deepEqual(await describe(page, '.popover'), {
    classes: 'popover fade top in',
    display: 'block',
    color: 'rgb(255, 255, 255)',
    backgroundColor: 'rgb(0, 0, 0)',
    bottom: 290,
    left: 310,
  });
  assert.equal(await page.locator('.popover').isVisible(), true);
  assert.equal(await page.locator('.popover-title').innerText(), 'Order notes');
  // The sanitizer of Bootstrap 3.4.1 removes scripts, event attributes and script addresses.
  assert.equal(await page.locator('.popover-content').innerHTML(), '<b>Bold</b> <a>link</a>');
  const id = await page.locator('.popover').getAttribute('id');
  assert.match(id, /^popover\d+$/);
  assert.equal(await page.locator('#info').getAttribute('aria-describedby'), id);
  await page.evaluate(() => window.jQuery('#info').popover('hide'));
  await page.locator('.popover').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#info').getAttribute('aria-describedby'), null);
  assert.deepEqual(await page.evaluate(() => window.events), ['show', 'inserted', 'shown', 'hide', 'hidden']);
  assert.deepEqual(errors, []);
});

test('a popover at the edge of the page moves inside and its arrow stays on the element', async (t) => {
  const { page, errors } = await open(t, PAGE(STYLE));
  await page.evaluate(() =>
    window
      .jQuery('#edge')
      .popover({ trigger: 'manual', placement: 'auto top', content: 'Edge', animation: false })
      .popover('show'),
  );
  const shown = await describe(page, '.popover');
  assert.deepEqual([shown.classes, shown.left], ['popover top in', 0]);
  assert.equal(await page.locator('.popover .arrow').evaluate((node) => node.style.left), '5%');
  assert.deepEqual(errors, []);
});

test('tooltips can be disabled and enabled, keep the title in data-original-title and serve rows added later', async (t) => {
  const { page, errors } = await open(t, PAGE(STYLE));
  const after = (call) =>
    page.evaluate((name) => {
      window.jQuery('#info').tooltip({ animation: false }).tooltip(name).tooltip('show');
      const count = document.querySelectorAll('.tooltip').length;
      window.jQuery('#info').tooltip('hide');
      return count;
    }, call);
  assert.equal(await after('disable'), 0);
  assert.equal(await after('enable'), 1);
  assert.deepEqual(await page.locator('#info').evaluate((node) => [node.title, node.dataset.originalTitle]), [
    '',
    'Order notes',
  ]);
  await page.evaluate(() => {
    window.jQuery('#rows').tooltip({ selector: '.row-hint', animation: false });
    window.jQuery('#rows').append('<button type="button" class="row-hint" title="Row two">2</button>');
  });
  await page.getByRole('button', { name: '2', exact: true }).focus();
  assert.equal(await page.locator('.tooltip-inner').innerText(), 'Row two');
  assert.deepEqual(errors, []);
});

test('a page without a Bootstrap stylesheet still shows a readable popover', async (t) => {
  const { page } = await open(t, PAGE(''));
  await page.evaluate(() => window.jQuery('#info').popover({ content: 'Plain page' }).popover('show'));
  const { display, color, backgroundColor } = await describe(page, '.popover');
  assert.deepEqual([display, color, backgroundColor], ['block', 'rgb(34, 34, 34)', 'rgb(255, 255, 255)']);
});
