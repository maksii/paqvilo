// @test-kind observation: recorded 2027-01-01 on a standard (Bootstrap 3) and an enhanced (Bootstrap 5) Power Pages site, one reading each: the markup of an opened lookup dialog, the tooltips that the platform starts, and the two parts of a date and time picker
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createSimulator } from '../server.mjs';
import { signInContext } from '../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { widgetFormFiles, widgetFormState, CONTACT } from '../test/support/widget-form.mjs';
import { sharedBrowser } from './shared-browser.mjs';

const require = createRequire(import.meta.url);
// A scroll bar that takes room, as on the recorded sites; its width is given, because some systems lay it over the page.
const browser = sharedBrowser({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });

// The rules of the site's Bootstrap 3 stylesheet that these parts need.
const BOOTSTRAP3 = `::-webkit-scrollbar{width:15px}body{margin:0}.modal{display:none;position:fixed;top:0;right:0;bottom:0;left:0;overflow:auto}
.collapse{display:none}.collapse.in{display:block}.tooltip,.popover{position:absolute}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden}`;
const BOOTSTRAP5 = await fs.readFile(new URL('../lib/bootstrap-5-2-2.css', import.meta.url), 'utf8');
const SIDES = ['top', 'right', 'bottom', 'left', 'auto'];
const hint = (kind, side) =>
  `<div style="padding:110px 300px"><button type="button" id="${kind}-${side}" data-toggle="${kind}" data-bs-toggle="${kind}" data-placement="${side}" data-bs-placement="${side}" title="A title" data-content="Some content" data-bs-content="Some content">Trigger</button></div>`;

async function open(t, version) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'widget-markup-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = widgetFormFiles();
  const page = 'FormContent.webtemplate.source.html';
  files[page] =
    `<style>${version === 3 ? BOOTSTRAP3 : BOOTSTRAP5}</style>` +
    files[page] +
    '<div id="part" class="collapse">Part</div>' +
    SIDES.flatMap((side) => [hint('popover', side), hint('tooltip', side)]).join('');
  files['sitesetting.yml'] = files['sitesetting.yml'].replace('"true"', `"${version === 5}"`);
  files['jquery.min.js'] = await fs.readFile(
    path.join(path.dirname(require.resolve('jquery/package.json')), 'dist', 'jquery.min.js'),
  );
  for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(directory, name), body);
  const app = await createSimulator({
    sourceDir: directory,
    stateFile: path.join(directory, 'state.json'),
    initial: widgetFormState(),
    watch: false,
  });
  ownedFixture(t).add(() => app.close());
  const context = await browser.context(t, { viewport: { width: 1280, height: 900 } });
  await signInContext(context, app, CONTACT, { roles: ['Member'] });
  const tab = await context.newPage();
  const errors = [];
  tab.on('pageerror', (error) => errors.push(error.message));
  await tab.route('**/*', (route) => (route.request().url().startsWith(app.url) ? route.continue() : route.abort()));
  await tab.goto(app.url + '/');
  return { page: tab, errors };
}

/** The tip of a trigger: whether it stands in the body, and how far it is from the right of the trigger. */
const tipOf = (page, id) =>
  page.evaluate((id) => {
    const trigger = document.getElementById(id);
    const tip = document.getElementById(trigger.getAttribute('aria-describedby'));
    const gap = tip.getBoundingClientRect().left - trigger.getBoundingClientRect().right;
    return [tip.textContent.trim(), tip.parentElement === document.body, Math.abs(Math.round(gap)) <= 1];
  }, id);

/** What a Bootstrap 5 tip carries, with its measures as letters, and where it stands beside its element. */
const tipV5 = (page, id) =>
  page.evaluate((id) => {
    const trigger = document.getElementById(id);
    const tip = document.getElementById(trigger.getAttribute('aria-describedby'));
    const arrow = tip.firstElementChild;
    const [element, box, tick] = [trigger, tip, arrow].map((node) => node.getBoundingClientRect());
    const letters = (text) =>
      text.replace(
        /translate\((.+), (.+)\)/,
        (_, x, y) => `translate(${x === '0px' ? x : 'x'}, ${y === '0px' ? y : 'y'})`,
      );
    const middles = ({ left, top, width, height }) => [left + width / 2, top + height / 2];
    const beside = (other) => middles(other).map((at, axis) => Math.abs(at - middles(element)[axis]) <= 1);
    return {
      classes: tip.className,
      side: tip.dataset.popperPlacement,
      last: tip.parentElement === document.body,
      style: letters(tip.getAttribute('style')),
      arrow: letters(arrow.getAttribute('style')),
      title: ['title', 'data-original-title', 'data-bs-original-title'].map((name) => trigger.getAttribute(name)),
      gap: Math.round(
        Math.max(
          element.top - box.bottom,
          box.top - element.bottom,
          element.left - box.right,
          box.left - element.right,
        ),
      ),
      box: beside(box),
      tick: beside(tick),
      look: [getComputedStyle(tip).color, getComputedStyle(tip).backgroundColor],
    };
  }, id);
const INSET = {
  top: 'auto auto 0px 0px',
  right: '0px auto auto 0px',
  bottom: '0px auto auto 0px',
  left: '0px 0px auto auto',
};
const expectedV5 = (kind, side) => {
  const across = side === 'top' || side === 'bottom';
  return {
    classes: `${kind} bs-${kind}-auto fade show`,
    side,
    last: true,
    style: `position: absolute; inset: ${INSET[side]}; margin: 0px; transform: translate(x, y);`,
    arrow: across
      ? 'position: absolute; left: 0px; transform: translate(x, 0px);'
      : 'position: absolute; top: 0px; transform: translate(0px, y);',
    title: [null, null, 'A title'],
    gap: kind === 'popover' ? 8 : 0,
    box: [across, !across],
    tick: [across, !across],
  };
};

test('a popover of a Bootstrap 5 site stands in the body, moved there by a transform', async (t) => {
  const { page, errors } = await open(t, 5);
  for (const asked of SIDES) {
    const id = 'popover-' + asked;
    await page.evaluate((id) => {
      document.getElementById(id).scrollIntoView({ block: 'center', behavior: 'instant' });
      window.jQuery('#' + id).popover('show');
    }, id);
    // "auto": every element has the most room on its right, as in the recording.
    const { look, ...tip } = await tipV5(page, id);
    assert.deepEqual(tip, expectedV5('popover', asked === 'auto' ? 'right' : asked), asked);
    assert.deepEqual(look, ['rgb(33, 37, 41)', 'rgb(255, 255, 255)'], 'the look is that of the stylesheet');
    await page.evaluate((id) => window.jQuery('#' + id).popover('hide'), id);
    await page.locator('.popover').waitFor({ state: 'detached' });
  }
  assert.deepEqual(errors, []);
});

test('a tooltip of a Bootstrap 5 site has the markup of that version', async (t) => {
  const { page, errors } = await open(t, 5);
  // At rest in the middle of the window: near its edge the tip is moved inside.
  await page.evaluate(() =>
    document.getElementById('tooltip-left').scrollIntoView({ block: 'center', behavior: 'instant' }),
  );
  await page.locator('#tooltip-left').hover();
  await page.locator('#tooltip-left[aria-describedby]').waitFor();
  const { look, ...tip } = await tipV5(page, 'tooltip-left');
  assert.deepEqual(tip, expectedV5('tooltip', 'right'));
  assert.equal(look[1], 'rgba(0, 0, 0, 0)', 'no box of our own');
  assert.deepEqual(errors, []);
});

for (const version of [3, 5])
  test(`the platform starts the tooltips of a Bootstrap ${version} site, to the right of their elements`, async (t) => {
    const { page, errors } = await open(t, version);
    for (const asked of ['top', 'auto']) {
      const id = 'tooltip-' + asked;
      await page.locator('#' + id).hover();
      await page.locator(`#${id}[aria-describedby]`).waitFor();
      assert.deepEqual(await tipOf(page, id), ['A title', true, true], asked);
      await page.mouse.move(1, 1);
      await page.locator('.tooltip').waitFor({ state: 'detached' });
    }
    // An element that a script adds later has its tooltip too; popovers wait for a script of the page.
    await page.evaluate(() => {
      const late = document.createElement('button');
      late.id = 'late';
      late.title = 'Later';
      late.textContent = 'Late';
      for (const name of ['data-toggle', 'data-bs-toggle']) late.setAttribute(name, 'tooltip');
      document.body.prepend(late);
    });
    await page.locator('#late').hover();
    assert.equal(await page.locator('.tooltip-inner').innerText(), 'Later');
    await page.locator('#popover-top').click();
    assert.equal(await page.locator('.popover').count(), 0);
    assert.deepEqual(errors, []);
  });

test('an opened lookup dialog of a Bootstrap 3 site', async (t) => {
  const { page, errors } = await open(t, 3);
  const dialog = page.locator('#parentcustomerid_lookupmodal section.modal-lookup');
  const announcer = dialog.locator('#SearchCountTextparentcustomerid');
  assert.equal(await announcer.count(), 0);
  await page.locator('button.launchentitylookup[aria-label*="Company"]').click();
  await dialog.locator('tbody tr').waitFor();
  assert.deepEqual(
    await dialog.evaluate((element) => [
      element.className,
      element.getAttribute('aria-hidden'),
      element.getAttribute('aria-modal'),
      element.style.display,
      element.style.paddingRight,
    ]),
    ['modal fade modal-lookup in', 'false', null, 'block', '15px'],
  );
  assert.equal(await dialog.locator('.view-grid').getAttribute('class'), 'view-grid table-responsive');
  assert.equal(await dialog.locator('table').getAttribute('class'), 'table table-hover');
  assert.equal(await dialog.locator('tbody').getAttribute('role'), null);
  assert.equal(
    await dialog.locator('.view-search button').innerHTML(),
    '<span class="sr-only">Search Results</span><span class="fa fa-search"></span>',
  );
  const box = dialog.locator('tbody [role=checkbox]');
  assert.deepEqual(
    [await box.getAttribute('aria-label'), await box.getAttribute('title')],
    ['Select or deselect the row Acme', 'Checkbox'],
  );
  // The count comes with the rows, between the toolbar and the table.
  assert.deepEqual(
    await announcer.evaluate((element) => [element.className, element.nextElementSibling.classList[0]]),
    ['sr-only', 'view-grid'],
  );
  assert.deepEqual(errors, []);
});

for (const version of [3, 5])
  test(`a chosen row of a Bootstrap ${version} lookup dialog enables Select and Remove value`, async (t) => {
    const { page, errors } = await open(t, version);
    await page.locator('button.launchentitylookup[aria-label*="Company"]').click();
    const dialog = page.locator('#parentcustomerid_lookupmodal section.modal-lookup');
    const row = dialog.locator('tbody tr');
    await row.waitFor();
    const disabled = () =>
      dialog
        .locator('.modal-footer button.primary, .modal-footer .remove-value')
        .evaluateAll((buttons) => buttons.map((button) => button.disabled));
    assert.deepEqual(await disabled(), [true, true]);
    await row.click();
    assert.deepEqual(await disabled(), [false, false]);
    await row.click();
    assert.deepEqual(await disabled(), [true, true]);
    assert.deepEqual(errors, []);
  });

for (const version of [3, 5])
  test(`a collapsed part of a Bootstrap ${version} site carries the classes of that version only`, async (t) => {
    const { page, errors } = await open(t, version);
    const part = page.locator('#part');
    const state = () =>
      part.evaluate((element) => [
        element.className,
        element.getAttribute('aria-expanded'),
        element.getAttribute('aria-hidden'),
        element.hidden,
        element.getAttribute('style'),
      ]);
    const [open3, closed3] = [
      ['collapse in', 'true', null, false, ''],
      ['collapse', 'false', null, false, 'height: 0px;'],
    ];
    await page.evaluate(() => window.jQuery('#part').collapse('show'));
    assert.deepEqual(await state(), version === 3 ? open3 : ['collapse show', null, null, false, '']);
    assert.equal(await part.isVisible(), true);
    await page.evaluate(() => window.jQuery('#part').collapse('hide'));
    assert.deepEqual(await state(), version === 3 ? closed3 : ['collapse', null, null, false, '']);
    assert.equal(await part.isVisible(), false);
    assert.deepEqual(errors, []);
  });
