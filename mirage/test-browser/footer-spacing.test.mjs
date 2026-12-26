// @test-kind contract: browser geometry of the local structural fallback and footer repair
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

test('footer spacing ignores clipped and modal controls, repairs visible occlusion and restores source styles', async (t) => {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  ownedFixture(t).add(() => page.close());
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setContent(`<!doctype html><body style="position:relative;min-height:600px;margin:0;padding-bottom:120px;box-sizing:border-box">
    <div style="height:400px"></div><div style="height:80px;overflow:auto"><a id="visible" href="#">Visible</a><div style="height:80px"></div><a id="clipped" href="#">Clipped</a></div>
    <div class="modal" style="position:fixed;top:520px;z-index:100"><button>Modal</button></div>
    <div style="position:sticky;top:520px;z-index:100"><button>Sticky</button></div>
    <footer style="position:absolute;bottom:0;left:0;right:0;height:120px;background:white;z-index:1">Footer</footer></body>`);
  await page.addScriptTag({
    content: await fs.readFile(new URL('../lib/footer-spacing-compat.js', import.meta.url), 'utf8'),
  });
  assert.equal(await page.locator('footer').evaluate((element) => getComputedStyle(element).position), 'absolute');
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'covered';
    button.textContent = 'Covered';
    button.style.cssText = 'position:absolute;top:540px;left:20px';
    document.body.append(button);
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('footer')).position === 'static');
  assert.equal(await page.evaluate(() => window.__portalSimulation.compatibility.footerSpacingControl), 'covered');
  await page.locator('#covered').evaluate((element) => {
    element.style.zIndex = '200';
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('footer')).position === 'absolute');
  await page.locator('#covered').evaluate((element) => {
    element.style.zIndex = '0';
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('footer')).position === 'static');
  await page.locator('#covered').evaluate((element) => {
    element.style.top = '100px';
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('footer')).position === 'absolute');
  assert.equal(await page.locator('footer').evaluate((element) => element.style.marginTop), '');
  assert.equal(await page.evaluate(() => window.__portalSimulation.compatibility.footerSpacingMode), 'source');
  assert.deepEqual(errors, []);
});

test('structural form fallback provides full-width fields and input groups without a capture', async (t) => {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  ownedFixture(t).add(() => page.close());
  await page.setContent(
    '<div class="crmEntityFormView"><table class="section"><tr><td class="cell"><div class="info"><label>Name</label></div><div class="control"><input class="form-control"></div></td><td class="cell"><div class="info"><label>Date</label></div><div class="control input-group"><input class="form-control"><span class="input-group-addon">Date</span></div></td></tr></table></div>',
  );
  await page.addStyleTag({
    content: await fs.readFile(new URL('../lib/platform-chrome.css', import.meta.url), 'utf8'),
  });
  const widths = await page.locator('td.cell').evaluateAll((cells) =>
    cells.map((cell) => ({
      width: cell.clientWidth,
      info: cell.querySelector('.info').clientWidth,
      control: cell.querySelector('.control').clientWidth,
      input: cell.querySelector('input').clientWidth,
    })),
  );
  for (const cell of widths) {
    assert.ok(cell.width > 350);
    assert.ok(cell.info > 300);
    assert.equal(cell.info, cell.control);
    assert.ok(cell.input > 250);
  }
});

test('authored non-flex lookup groups keep their full-width inputs under fallback styles', async (t) => {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  ownedFixture(t).add(() => page.close());
  await page.setContent(`
    <div class="crmEntityFormView" style="width: 320px">
      <div class="input-group">
        <input aria-label="Owner" class="form-control lookup" readonly>
        <div class="input-group-btn"><button>Look up</button></div>
      </div>
    </div>
  `);
  await page.addStyleTag({
    content: await fs.readFile(new URL('../lib/platform-chrome.css', import.meta.url), 'utf8'),
  });
  const group = page.locator('.input-group');
  const measure = () =>
    group.evaluate((element) => ({
      groupWidth: element.offsetWidth,
      inputWidth: element.querySelector('input').offsetWidth,
      buttonWidth: element.querySelector('button').offsetWidth,
    }));
  const flexible = await measure();
  assert.ok(flexible.buttonWidth > 0);
  assert.equal(flexible.inputWidth + flexible.buttonWidth, flexible.groupWidth);

  await page.addStyleTag({
    content: `
    .crmEntityFormView .input-group:has(button:disabled) { display: unset; }
  `,
  });
  await page.locator('button').evaluate((button) => {
    button.disabled = true;
  });
  assert.equal((await measure()).inputWidth, 320);

  await page.addStyleTag({
    content: `
    .crmEntityFormView .input-group:has(button:disabled) { display: block; }
  `,
  });
  assert.equal((await measure()).inputWidth, 320);
});

// @test-kind observation: routed preform.bundle-b72a6ea21d.css with Bootstrap 3.4.1 in Edge, 320px lookup and empty icon span
test('fallback lookup widths preserve the Bootstrap table layout and authored display overrides', async (t) => {
  const page = await browser.newPage();
  ownedFixture(t).add(() => page.close());
  // Only the relevant Bootstrap geometry, loaded before the preform stylesheet.
  await page.setContent(`<!doctype html><html dir="ltr"><head><style>
    * { box-sizing: border-box; }
    .input-group { display: table; border-collapse: separate; }
    .input-group .form-control { display: table-cell; float: left; width: 100%; }
    .input-group-btn { display: table-cell; width: 1%; white-space: nowrap; }
    .input-group-btn:last-child > .btn { width: 26px; margin-left: -1px; }
  </style></head><body>
    <div class="crmEntityFormView"><div class="cell"><div class="control" style="width:320px">
      <div class="input-group"><input type="text" class="form-control lookup" readonly>
        <div class="input-group-btn"><button class="btn" aria-label="Look up"><span></span></button></div>
      </div>
    </div></div></div></body></html>`);
  await page.addStyleTag({
    content: await fs.readFile(new URL('../lib/platform-chrome.css', import.meta.url), 'utf8'),
  });
  const input = page.locator('input');
  const width = () => input.evaluate((node) => node.offsetWidth);
  assert.equal(await width(), 295);
  const button = page.locator('button');
  assert.equal(
    await button.evaluate(
      (node) => node.getBoundingClientRect().right <= node.closest('.control').getBoundingClientRect().right,
    ),
    true,
  );
  await button.evaluate((node) => {
    node.disabled = true;
  });
  for (const [display, expected] of [
    ['flex', 317],
    ['unset', 320],
    ['block', 320],
  ]) {
    await page.addStyleTag({
      content: `.crmEntityFormView .input-group:has(button:disabled) { display: ${display}; }`,
    });
    assert.equal(await width(), expected, display);
  }
});

test('authored form styles control cell spacing and input presentation with the platform fallback', async (t) => {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  ownedFixture(t).add(() => page.close());
  await page.setContent(`
    <div class="crmEntityFormView">
      <table class="section" data-name="details"><tr>
        <td class="cell"><div class="control"><input class="form-control"></div></td>
      </tr></table>
    </div>
  `);
  await page.addStyleTag({
    content: await fs.readFile(new URL('../lib/platform-chrome.css', import.meta.url), 'utf8'),
  });
  await page.addStyleTag({
    content: `
      .crmEntityFormView table[data-name] td { padding: 0 28px 20px 0; }
      .form-control { padding: 8px 16px; }
      input.form-control { border: 1px solid #949494; }
    `,
  });
  const styles = await page.locator('td.cell').evaluate((cell) => {
    const inputStyles = getComputedStyle(cell.querySelector('input'));
    return {
      cellPadding: getComputedStyle(cell).padding,
      inputPadding: inputStyles.padding,
      inputBorderColor: inputStyles.borderTopColor,
    };
  });
  assert.deepEqual(styles, {
    cellPadding: '0px 28px 20px 0px',
    inputPadding: '8px 16px',
    inputBorderColor: 'rgb(148, 148, 148)',
  });
});

// @test-kind observation: the public preform stylesheet uses directional tab columns and a full-width stack through 767px
test('form columns use desktop widths and stack when the form opens in a narrow frame', async (t) => {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  ownedFixture(t).add(() => page.close());
  await page.setContent(`
    <!doctype html><html dir="ltr"><body style="margin:0">
    <style>.clearfix::after { content: ''; display: table; clear: both; }</style>
    <div class="crmEntityFormView"><div class="tab clearfix">
      <div class="tab-column" style="width:80%"><table class="section"><tr><td class="cell clearfix">
        <div class="info required"><label class="field-label">Name</label><div class="validators">Required</div></div>
        <div class="control"><input type="text" class="form-control"></div>
      </td></tr></table></div>
      <div class="tab-column" style="width:20%">Notes</div>
    </div></div></body></html>
  `);
  await page.addStyleTag({
    content: await fs.readFile(new URL('../lib/platform-chrome.css', import.meta.url), 'utf8'),
  });
  const geometry = () =>
    page
      .locator('.tab-column')
      .evaluateAll((columns) =>
        columns.map(({ offsetLeft, offsetTop, offsetWidth }) => [offsetLeft, offsetTop, offsetWidth]),
      );
  assert.deepEqual(await geometry(), [
    [0, 0, 720],
    [720, 0, 180],
  ]);
  const cell = page.locator('.cell');
  assert.equal(await cell.evaluate((element) => getComputedStyle(element).padding), '0px 28px 20px');
  assert.equal(await cell.locator('.validators').isVisible(), false);
  assert.equal(await cell.locator('label').evaluate((label) => getComputedStyle(label).float), 'left');
  assert.equal(await cell.locator('.control').evaluate((control) => getComputedStyle(control).clear), 'both');

  await page.locator('html').evaluate((html) => {
    html.dir = 'rtl';
  });
  assert.deepEqual(await geometry(), [
    [180, 0, 720],
    [0, 0, 180],
  ]);
  assert.equal(await cell.locator('label').evaluate((label) => getComputedStyle(label).float), 'right');

  await page.setViewportSize({ width: 752, height: 600 });
  const [first, second] = await geometry();
  assert.deepEqual(first, [0, 0, 752]);
  assert.equal(second[2], 752);
  assert.ok(second[1] > first[1]);
  assert.equal(await cell.evaluate((element) => getComputedStyle(element).padding), '0px');
});

test('fixed footer repair rechecks viewport overlap on scroll and preserves root styles', async (t) => {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  ownedFixture(t).add(() => page.close());
  await page.setContent(
    '<html style="--test-marker: 1"><body style="height:1600px;margin:0"><div style="height:540px"></div><button id="action">Action</button><footer style="position:fixed;bottom:0;left:0;right:0;height:120px;background:white;z-index:1">Footer</footer></body></html>',
  );
  const original = await page.locator('html').getAttribute('style');
  await page.addScriptTag({
    content: await fs.readFile(new URL('../lib/footer-spacing-compat.js', import.meta.url), 'utf8'),
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('footer')).position === 'static');
  await page.evaluate(() => scrollTo(0, 200));
  await page.waitForFunction(() => getComputedStyle(document.querySelector('footer')).position === 'fixed');
  assert.equal(await page.locator('html').getAttribute('style'), original);
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForFunction(() => getComputedStyle(document.querySelector('footer')).position === 'static');
  assert.equal(await page.locator('html').getAttribute('style'), original);
});
