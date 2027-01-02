// @test-kind observation: a hosted multi-select choice control (recorded 2027-01-01, one session: classes, focus, value, announcements and boxes after each pointer and keyboard step) opens from its arrow, keeps the chosen order, filters, counts the lines it hides and ignores rows that page script put in its list
// Invented schema and loopback fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const LABELS = ['Alder', 'Birch', 'Cedar tree', 'Dogwood', 'Elm with a long label', 'Fir', 'Golden alder', 'Hazel'];
const OPTIONS = LABELS.map((label, index) => ({ value: 100 + index, label, labels: { 1033: label } }));

async function openForm(t, trees = null, options = OPTIONS) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'choices-control-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: choices-site\nadx_name: Choices fixture',
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: template',
    'Main.pagetemplate.yml': 'adx_pagetemplateid: template\nadx_webtemplateid: main',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'Main.webtemplate.source.html': '{% entityform name: "Garden" %}',
    'Garden.basicform.yml':
      'adx_entityformid: garden\nadx_name: Garden\nadx_entityname: x_garden\nadx_mode: 100000001\nadx_recordidquerystringparametername: id\nadx_hideformonsuccess: false',
  };
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(root, name), content);
  const column = { dataverseType: 'multiselectpicklist', options };
  const app = await createSimulator({
    sourceDir: root,
    port: 0,
    watch: false,
    initial: {
      mappings: {
        x_garden: {
          entitySet: 'x_gardens',
          idColumn: 'x_gardenid',
          fields: { x_trees: column, x_note: { dataverseType: 'nvarchar' } },
        },
      },
      tables: { x_garden: [{ x_gardenid: 'garden-1', x_trees: trees, x_note: 'Stored' }] },
      settings: { permissionMode: 'permissive' },
      simulator: {
        componentSchemas: {
          garden: {
            entity: 'x_garden',
            fields: [
              { name: 'x_trees', label: 'Trees', ...column },
              { name: 'x_note', type: 'text', label: 'Note', dataverseType: 'nvarchar' },
            ],
          },
        },
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 480, height: 700 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${app.url}/?id=garden-1`);
  const control = page.locator('#x_trees_i');
  await control.waitFor({ timeout: 15000 });
  return {
    app,
    page,
    errors,
    control,
    arrow: control.locator('.msos-caret-button'),
    list: control.locator('.msos-selection-container'),
    search: control.locator('.msos-input'),
    row: (label) => control.locator(`.msos-selection .msos-label[title="${label}"]`),
    // The chosen values in the order the control posts them.
    posted: () =>
      page.locator('#x_trees').evaluate((node) => (node.value ? JSON.parse(node.value).map((item) => item.Value) : [])),
    chips: () => control.locator('.msos-selected-display-item-text').allTextContents(),
    said: () => control.locator('.msos-alert-text').textContent(),
  };
}

const box = (locator) => locator.evaluate((node) => node.getBoundingClientRect().toJSON());

test('the arrow is drawn in a full-size button and opens the list over the fields below', async (t) => {
  const { page, control, arrow, list, row, errors } = await openForm(t);
  const button = await box(arrow);
  assert.deepEqual([button.width, button.height], [16, 30]);
  const glyph = await arrow.locator('.msos-glyph').evaluate((node) => {
    const style = getComputedStyle(node, '::after');
    return [style.width, style.height, style.maskImage.startsWith('url("data:image/svg+xml')];
  });
  assert.deepEqual(glyph, ['9px', '9px', true]);
  assert.equal(await list.isVisible(), false);

  const noteBefore = await box(page.locator('#x_note'));
  await arrow.click();
  assert.equal(await list.isVisible(), true);
  assert.equal(await control.locator('.msos-inner-container').getAttribute('aria-expanded'), 'true');
  const [outer, menu] = [await box(control), await box(list)];
  assert.equal(menu.top, outer.bottom);
  assert.equal(menu.width, outer.width - 2);
  assert.equal((await box(row('Alder'))).height, 35);
  // The list lies over the next field and does not move it.
  assert.deepEqual(await box(page.locator('#x_note')), noteBefore);

  await arrow.click();
  assert.equal(await list.isVisible(), false);
  await arrow.click();
  await page.mouse.click(470, 690);
  assert.equal(await list.isVisible(), false);
  assert.doesNotMatch(await control.getAttribute('class'), /msos-(?:open|focused|active)/);
  assert.deepEqual(errors, []);
});

test('choosing options keeps the order of choice, and the form saves it', async (t) => {
  const { app, page, control, arrow, list, row, posted, chips, said, errors } = await openForm(t);
  await arrow.click();
  await row('Dogwood').click();
  assert.equal(await said(), 'Dogwood added');
  await row('Alder').click();
  assert.deepEqual(await posted(), [103, 100]);
  assert.deepEqual(await chips(), ['Dogwood', 'Alder']);
  assert.equal(await list.isVisible(), true);
  assert.equal(await control.locator('.msos-viewmode-text').textContent(), 'Dogwood, Alder');
  await row('Birch').click();
  await row('Birch').click();
  assert.equal(await said(), 'Birch removed');

  // The cross of a chosen option removes it, closes the list and leaves the page where it is.
  await control.getByRole('button', { name: 'Remove Dogwood', includeHidden: true }).click();
  assert.deepEqual(await posted(), [100]);
  assert.equal(await list.isVisible(), false);
  assert.match(await page.locator('[id^="PcfControl_"]').first().getAttribute('class'), /dirty/);

  // Without the focus the control is one line shorter, so the button is pressed after the focus has left: the first Tab
  // goes from the chosen items to the search box.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await Promise.all([page.waitForNavigation(), page.locator('#UpdateButton').click()]);
  assert.equal(app.store.tableRows('x_garden')[0].x_trees, '100');
  assert.deepEqual(errors, []);
});

test('the search narrows the list and "Select all" works on what it shows', async (t) => {
  const { page, control, arrow, list, search, row, posted, said, errors } = await openForm(t, '103');
  // With a stored choice the search box appears once the control has the focus.
  assert.equal(await search.isVisible(), false);
  await control.click();
  assert.equal(await search.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.type('ald');
  assert.equal(await list.isVisible(), true);
  assert.equal(await said(), 'Number of results: 2');
  assert.equal(await control.locator('.msos-itemcount-text').textContent(), '2 items');
  assert.equal(await row('Birch').isVisible(), false);
  await control.locator('.msos-selectall').click();
  assert.deepEqual(await posted(), [103, 100, 106]);

  await search.click();
  await page.keyboard.type('zz');
  assert.equal(await said(), 'No entries found');
  assert.equal(await control.locator('.msos-no-results').isVisible(), true);
  assert.equal(await control.locator('.msos-selectall').isVisible(), false);
  await page.keyboard.press('Escape');
  assert.equal(await search.inputValue(), '');
  assert.equal(await list.isVisible(), false);

  // More than one line of choices is counted; the button shows and hides the other lines.
  await arrow.click();
  await control.locator('.msos-selectall').click();
  assert.equal((await posted()).length, LABELS.length);
  const more = control.locator('.msos-selecteditems-toggle');
  const hiddenCount = Number(/^\+(\d+)$/.exec(await more.textContent())[1]);
  assert.equal(await control.locator('.msos-selected-display-item:not(.msos-visible)').count(), hiddenCount);
  await page.keyboard.press('Escape');
  const before = await box(control);
  await more.click();
  assert.equal(await more.textContent(), 'less');
  assert.ok((await box(control)).height > before.height);
  await more.click();
  assert.deepEqual(await box(control), before);
  assert.deepEqual(errors, []);
});

test('the arrow keys walk from the search box through the list and Tab closes it', async (t) => {
  const { page, list, search, posted, errors } = await openForm(t);
  const focused = () => page.evaluate(() => document.activeElement.id);
  await search.focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await list.isVisible(), true);
  assert.equal(await focused(), 'x_trees_selectAll');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');
  assert.deepEqual(await posted(), [100]);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  assert.equal(await focused(), 'x_trees_ledit');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Tab');
  assert.equal(await list.isVisible(), false);
  assert.equal(await focused(), 'x_note');
  assert.deepEqual(errors, []);
});

test('rows that page script puts in the list are its own: they tick, and the posted value stays', async (t) => {
  const { page, control, arrow, list, posted, errors } = await openForm(t);
  await control.evaluate((node) => {
    node.querySelector('.msos-selectall').remove();
    node.querySelector('.msos-input').remove();
    node.querySelector('.msos-selection').innerHTML =
      '<li class="msos-option" role="option"><label class="msos-label" title="Yew"><input type="checkbox" id="x-yew" class="msos-checkbox" value="x-yew"><div class="msos-label-text msos-optionitem-text">Yew</div></label></li>';
  });
  await arrow.evaluate((node) => node.click());
  assert.equal(await list.isVisible(), true);
  await control.locator('.msos-label[title="Yew"]').click();
  assert.equal(await page.locator('#x-yew').isChecked(), true);
  assert.equal(await list.isVisible(), true);
  assert.deepEqual(await posted(), []);
  await page.mouse.click(470, 690);
  assert.equal(await list.isVisible(), false);
  assert.deepEqual(errors, []);
});

test('a star that page script adds to the validators of a field is red, and the box of a required field stays hidden', async (t) => {
  const { page, errors } = await openForm(t);
  const read = (info) =>
    page.evaluate((info) => {
      const form = document.createElement('div');
      form.className = 'crmEntityFormView';
      form.innerHTML = `<div class="cell"><div class="${info}"><div class="validators"><span>*</span></div></div></div>`;
      document.body.append(form);
      const star = form.querySelector('span');
      const found = [getComputedStyle(star).color, star.getClientRects().length];
      form.remove();
      return found;
    }, info);
  for (const info of ['info', 'table-info']) {
    assert.deepEqual(await read(info), ['rgb(255, 0, 0)', 1]);
    assert.equal((await read(`${info} required`))[1], 0);
  }
  assert.deepEqual(errors, []);
});

// The choices in an order that is not the one of their values.
const MIXED = [103, 101, 105, 102, 104].map((value) => OPTIONS[value - 100]);
/** The form with Birch, Dogwood and Fir chosen; `state` names the chosen items, the active one and the element with the focus. */
async function openChosen(t, trees = '101,103,105') {
  const form = await openForm(t, trees, MIXED);
  const { page, control } = form;
  const state = () =>
    control.evaluate((node) => {
      const strip = node.querySelector('.msos-selecteditems');
      const active = strip.querySelector('.msos-selecteditem-active');
      const focused = document.activeElement;
      return {
        chosen: [...strip.children].map((item) => item.dataset.value).join(),
        active: active?.dataset.value ?? null,
        described: !active || strip.getAttribute('aria-activedescendant') === active.id,
        focus: focused === strip ? 'list' : focused.matches('li, .msos-input') ? focused.tagName : focused.id,
      };
    });
  const press = async (...keys) => {
    for (const key of keys) await page.keyboard.press(key);
    return state();
  };
  // The search box has the focus by Tab from an element before the control.
  const enter = async () => {
    await page.evaluate(() => {
      const before = document.createElement('button');
      before.type = 'button';
      document.body.prepend(before);
      before.focus();
    });
    assert.equal((await press('Tab')).focus, 'INPUT', 'Tab goes past the chosen items');
  };
  const reload = async () => {
    await page.reload();
    await control.waitFor();
    await enter();
  };
  return { ...form, state, press, enter, reload };
}
const at = (chosen, active, focus = 'list') => ({ chosen, active, described: true, focus });

// @test-kind observation: recorded 2027-01-01 and 02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, with the list as the first and as the last field: order of the chosen items, Tab and the arrow keys
test('chosen items come in the order of their values, and Shift+Tab and the arrow keys walk through them', async (t) => {
  const { control, search, posted, chips, press, state, enter, errors } = await openChosen(t);
  assert.deepEqual(await chips(), ['Birch', 'Dogwood', 'Fir']);
  assert.deepEqual(await posted(), [101, 103, 105]);
  const choices = await control
    .locator('.msos-selection .msos-label')
    .evaluateAll((rows) => rows.map((row) => row.title));
  assert.deepEqual(choices, ['Dogwood', 'Birch', 'Fir', 'Cedar tree', LABELS[4]]);

  await enter();
  assert.deepEqual(await press('Shift+Tab'), at('101,103,105', '101'));
  assert.equal((await press('ArrowRight')).active, '103');
  assert.equal((await press('ArrowDown')).active, '105');
  assert.equal((await press('ArrowRight')).active, '105', 'the last item stays active');
  assert.equal((await press('ArrowLeft')).active, '103');
  assert.equal((await press('Home', 'End', 'Enter', 'Space')).active, '103');
  assert.equal((await press('Tab')).focus, 'INPUT');
  assert.deepEqual(await press('Shift+Tab'), at('101,103,105', '103'), 'the active item is remembered');
  assert.equal((await press('ArrowUp')).active, '101');
  assert.equal((await press('ArrowUp')).active, '101', 'the first item stays active');
  assert.deepEqual(await posted(), [101, 103, 105]);

  await search.focus();
  const before = await state();
  assert.deepEqual(await press('Delete', 'Backspace', 'ArrowLeft', 'ArrowRight'), before);
  assert.deepEqual(errors, []);
});

// @test-kind observation: recorded 2027-01-01 and 02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, with the list as the first and as the last field; one of eight runs kept an older posted value after three removals
test('Delete and Backspace remove the active item and go on with the next, and the form saves what is left', async (t) => {
  const { app, page, control, posted, press, said, enter, reload, errors } = await openChosen(t);
  await enter();
  assert.deepEqual(await press('Shift+Tab', 'ArrowRight', 'Delete'), at('101,105', '105'));
  assert.equal(await said(), 'Dogwood removed');
  assert.deepEqual(await posted(), [101, 105]);
  assert.deepEqual(await press('Delete'), at('101', '101'), 'the item before the last one is next');
  await reload();
  assert.deepEqual(await press('Shift+Tab', 'ArrowRight', 'Backspace'), at('101,105', '105'));
  await reload();
  assert.deepEqual(await press('Shift+Tab', 'Delete'), at('103,105', '103'));
  assert.deepEqual(await press('Delete'), at('105', '105'));
  assert.deepEqual(await press('Delete'), at('', null, 'INPUT'));
  assert.deepEqual(await press('Delete'), at('', null, 'INPUT'));
  assert.match(await control.getAttribute('class'), /msos-none-selected/);
  assert.equal(await page.locator('#x_trees').inputValue(), '');
  await page.locator('#x_note').focus();
  await Promise.all([page.waitForNavigation(), page.locator('#UpdateButton').click()]);
  assert.equal(app.store.tableRows('x_garden')[0].x_trees, null);
  assert.deepEqual(errors, []);
});

// @test-kind observation: recorded 2027-01-01 and 02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, with the list as the first and as the last field: a click on a chosen item and a press on its remove button
test('a click activates a chosen item and keeps the focus on it, and a press on its button goes on with the next', async (t) => {
  const { page, control, press, state, enter, posted, errors } = await openChosen(t);
  await enter();
  await control.locator('li[data-value="103"]').click({ position: { x: 10, y: 10 } });
  assert.deepEqual(await state(), at('101,103,105', '103', 'LI'));
  assert.deepEqual(await press('ArrowRight', 'Delete', 'Backspace'), at('101,103,105', '103', 'LI'));

  await page.evaluate(() => {
    globalThis.heard = [];
    for (const type of ['mousedown', 'mouseup', 'click'])
      document.addEventListener(type, () => globalThis.heard.push(type), true);
  });
  await control.locator('[data-value="101"] .msos-quick-delete').hover();
  await page.mouse.down();
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => globalThis.heard), ['mousedown', 'mouseup']);
  assert.deepEqual(await state(), at('103,105', '103'));
  assert.deepEqual(await press('Delete'), at('105', '105'));
  assert.deepEqual(await posted(), [105]);
  assert.match(await control.getAttribute('class'), /msos-focused/);
  assert.deepEqual(errors, []);
});

// @test-kind contract: a page's script that clicks the remove button without a press removes the item as before
test('a scripted click of the remove button removes the item', async (t) => {
  const { control, state, posted, errors } = await openChosen(t);
  await control.locator('[data-value="103"] .msos-quick-delete').evaluate((button) => button.click());
  assert.deepEqual(await state(), at('101,105', '105'));
  assert.deepEqual(await posted(), [101, 105]);
  assert.deepEqual(errors, []);
});
