// @test-kind contract: the page shell links Bootstrap, then lib/platform-chrome.css, then the site's styles; the fallback rules win over Bootstrap and yield to a site's rules of two classes, or of the weight that the platform's own rule for the control has (mirage/docs/platform-resources.md, "Forms")
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { platformShell } from '../lib/platform-manifest.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

const fallback = await fs.readFile(new URL('../lib/platform-chrome.css', import.meta.url), 'utf8');
// Selectors of the weights Bootstrap uses.
const framework = `label{font-weight:400}textarea.form-control{min-height:40px}
.form-control{display:block;width:100%;padding:6px 12px;border:1px solid rgb(1, 1, 1);background:rgb(2, 2, 2)}
.form-control[readonly]{background-color:rgb(3, 3, 3)}
.form-control:focus{border-color:rgb(4, 4, 4)}`;
const controls = `<input class="form-control" readonly value="text"><textarea class="form-control" readonly>area</textarea><select class="form-control" disabled><option>choice</option></select>`;
const form = `<div class="detail-pane"><div class="crmEntityFormView"><div class="entity-form form-readonly">${controls}</div></div></div>`;

async function styles(t, html, site = '') {
  const page = await browser.newPage();
  ownedFixture(t).add(() => page.close());
  await page.setContent(`<!doctype html><html lang="en"><body>${html}</body></html>`);
  for (const content of [framework, fallback, site].filter(Boolean)) await page.addStyleTag({ content });
  return page;
}
const read = (page) =>
  page.locator('.form-control').evaluateAll((nodes) =>
    nodes.map((node) => {
      const style = getComputedStyle(node);
      // A frame without width has no colour to see.
      const frame = style.borderTopWidth === '0px' ? 'none' : style.borderTopColor;
      return [frame, style.backgroundColor, style.paddingLeft];
    }),
  );
const CLEAR = 'rgba(0, 0, 0, 0)';

test('the page shell links the Bootstrap stylesheet before the fallback stylesheet', () => {
  const { headStart } = platformShell({ bootstrap: '<link href="/bootstrap.min.css" rel="stylesheet">' });
  assert.ok(headStart.indexOf('/bootstrap.min.css') >= 0);
  assert.ok(headStart.indexOf('/bootstrap.min.css') < headStart.indexOf('dist/preform.'));
});

test('readonly controls stay borderless over the framework stylesheet, focused or not', async (t) => {
  const page = await styles(t, form);
  assert.deepEqual(await read(page), Array(3).fill(['none', CLEAR, '0px']));
  await page.locator('input').focus();
  assert.deepEqual((await read(page))[0], ['none', CLEAR, '0px']);
});

test('a later site rule of three classes styles every readonly control', async (t) => {
  const page = await styles(
    t,
    form,
    ':is(.detail-pane) .form-readonly .form-control{border:1px solid rgb(172, 174, 177);background:rgb(255, 255, 255);padding:6px 12px}',
  );
  assert.deepEqual(await read(page), Array(3).fill(['rgb(172, 174, 177)', 'rgb(255, 255, 255)', '12px']));
});

test('a readonly field of an editable form is flat, a readonly lookup is not', async (t) => {
  const page = await styles(
    t,
    '<div class="entity-form"><input class="form-control" readonly value="a"><input class="form-control lookup" readonly value="b"></div>',
  );
  assert.deepEqual(await read(page), [
    [CLEAR, CLEAR, '0px'],
    // The frame of every text box is that of the recorded preform stylesheets, not Bootstrap's.
    ['rgb(148, 148, 148)', 'rgb(3, 3, 3)', '12px'],
  ]);
});

// @test-kind observation: the form stylesheets recorded 2027-01-02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site set no minimum height for a text area, so Bootstrap's own counts; the site rules are invented
test("a site rule of two classes styles a readonly field and the fallback's other presentation", async (t) => {
  const marked = `<div class="crmEntityFormView"><div class="entity-form"><div class="cell"><div class="info required"><label>Name</label></div></div>${controls}</div></div>`;
  const read = (page) =>
    page.evaluate(() => {
      const of = (selector, pseudo) => getComputedStyle(document.querySelector(selector), pseudo);
      return {
        field: [of('input').borderTopColor, of('input').backgroundColor, of('input').paddingLeft],
        textarea: of('textarea').minHeight,
        label: of('label').fontWeight,
        marker: of('label', '::after').color,
      };
    });
  const plain = await read(await styles(t, marked));
  assert.deepEqual(plain, {
    field: [CLEAR, CLEAR, '0px'],
    textarea: '40px',
    label: '700',
    marker: 'rgb(255, 0, 0)',
  });
  const site = `.entity-form .form-control{border:1px solid rgb(5, 5, 5);background:rgb(6, 6, 6);padding:6px 9px;min-height:50px}
.entity-form .control-title,.entity-form label{font-weight:500}
.required label::after{color:rgb(7, 7, 7)}`;
  assert.deepEqual(await read(await styles(t, marked, site)), {
    field: ['rgb(5, 5, 5)', 'rgb(6, 6, 6)', '9px'],
    textarea: '50px',
    label: '500',
    marker: 'rgb(7, 7, 7)',
  });
});

test('a site rule of two classes restyles the resize and arrow of read-only form controls', async (t) => {
  const page = await styles(t, form, '.entity-form .form-control{resize:vertical;appearance:auto;pointer-events:auto}');
  assert.deepEqual(
    await page.evaluate(() => [
      getComputedStyle(document.querySelector('textarea')).resize,
      getComputedStyle(document.querySelector('select')).pointerEvents,
    ]),
    ['vertical', 'auto'],
  );
});

for (const [name, control, tooWeak, enough] of [
  [
    'a disabled lookup select',
    '<select class="aspNetDisabled lookup form-control readonly" disabled><option>choice</option></select>',
    '.entity-form .form-control',
    '.crmEntityFormView .form-control.readonly',
  ],
  [
    'a text box with the class readonly',
    '<input class="text form-control readonly" readonly value="text">',
    '.entity-form .form-control',
    '.crmEntityFormView .form-control.readonly',
  ],
  [
    'a text box that is read-only and disabled',
    '<input class="text form-control" readonly disabled value="text">',
    '.crmEntityFormView .entity-form .form-control',
    '.crmEntityFormView .form-control[readonly][disabled]',
  ],
])
  test(`${name} takes a site rule of the weight of the platform's own, and not a weaker one`, async (t) => {
    for (const view of ['entity-form', 'entity-form form-readonly'])
      for (const [selector, expected] of [
        [tooWeak, '0px'],
        [enough, '1px'],
      ]) {
        const html = `<div class="crmEntityFormView"><div class="${view}">${control}</div></div>`;
        const page = await styles(t, html, `${selector}{border:1px solid red}`);
        const width = await page
          .locator('.form-control')
          .evaluate((node) => getComputedStyle(node).getPropertyValue('border-top-width'));
        assert.equal(width, expected, `${selector} in ${view}`);
      }
  });
