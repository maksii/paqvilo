// @test-kind observation: hosted Bootstrap 3 basic and advanced form pages load the platform preform stylesheet (dist/preform.bundle-<hash>.css), and its computed result there is a 20px space after each fieldset, a check box on the line of its label with the label 20px further in, and radio buttons beside normal-weight labels; the Bootstrap 5 build has the same rules with .table-info for .info. The structural fallback that stands in for that file must lay the same markup out the same way
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';

let browser, fallback;
before(async () => {
  fallback = await fs.readFile(new URL('../lib/platform-chrome.css', import.meta.url), 'utf8');
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

// The Bootstrap 3 rules that act on these elements. Its .checkbox takes the input out of the flow and adds 10px.
const FRAMEWORK = `*, ::before, ::after { box-sizing: border-box; }
  body { margin: 0; font: 14px/20px sans-serif; }
  fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
  table { border-collapse: collapse; }
  label { display: inline-block; font-weight: 700; }
  .checkbox { display: block; margin: 10px 0; }
  .checkbox input[type='checkbox'] { position: absolute; margin-left: -20px; }
  input[type='checkbox'], input[type='radio'] { width: 13px; height: 13px; margin: 4px 0 0; }`;

const cell = (info, type, id, control) => `<td class="clearfix cell ${type}" id="${id}-cell">
  <div class="${info}"><label for="${id}" id="${id}_label" class="field-label">Sample ${id}</label></div>
  <div class="control">${control}</div></td>`;

// Invented form: a section that ends with a grid, then a section with a check box, radio buttons and a text field.
const form = (info) => `<div class="crmEntityFormView"><div class="tab clearfix"><div class="tab-column"><div>
  <fieldset id="first"><table class="section" style="width: 100%"><tbody><tr>
    <td class="clearfix cell subgrid-cell"><div class="subgrid" style="height: 60px"></div></td></tr></tbody></table></fieldset>
  <fieldset id="second"><legend class="section-title" id="title"><h3>Sample section</h3></legend>
    <table class="section" style="width: 100%"><tbody>
    <tr>${cell(info, 'checkbox-cell', 'x_flag', '<span class="checkbox"><input type="checkbox" id="x_flag"></span>')}</tr>
    <tr>${cell(info, 'boolean-radio-cell', 'x_choice', '<span class="boolean-radio" id="x_choice"><input type="radio" name="x" id="x_no"><label for="x_no" id="no">No</label><input type="radio" name="x" id="x_yes"><label for="x_yes" id="yes">Yes</label></span>')}</tr>
    <tr>${cell(info, 'text form-control-cell', 'x_name', '<input type="text" id="x_name">')}</tr>
  </tbody></table></fieldset>
  <fieldset id="empty"></fieldset>
</div></div></div></div>`;

async function layoutOf(t, { info = 'info', dir = 'ltr', width = 1200, siteCss = '' } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  ownedFixture(t).add(() => page.close());
  await page.setContent(
    `<!doctype html><html dir="${dir}"><head><style>${FRAMEWORK}</style><style>${fallback}</style><style>${siteCss}</style></head><body>${form(info)}</body></html>`,
  );
  return page.evaluate(() => {
    const box = (id) => document.getElementById(id).getBoundingClientRect().toJSON();
    const style = (id) => getComputedStyle(document.getElementById(id));
    return {
      gap: box('second').top - box('first').bottom,
      emptyMargin: style('empty').marginBottom,
      titleMargin: style('title').marginBottom,
      flag: box('x_flag'),
      flagLabel: box('x_flag_label'),
      flagCell: box('x_flag-cell'),
      flagPadding: Number.parseFloat(style('x_flag-cell').paddingInlineStart),
      no: box('no'),
      noInput: box('x_no'),
      yesInput: box('x_yes'),
      noWeight: style('no').fontWeight,
      choiceLabel: box('x_choice_label'),
      name: box('x_name'),
      nameLabel: box('x_name_label'),
    };
  });
}

const sameLine = (a, b) => a.top < b.bottom && b.top < a.bottom;

for (const [framework, info] of [
  ['Bootstrap 3', 'info'],
  ['Bootstrap 5', 'table-info'],
]) {
  test(`${framework}: a section that ends with a grid keeps 20px before the next section`, async (t) => {
    const layout = await layoutOf(t, { info });
    assert.equal(layout.gap, 20);
    assert.equal(layout.emptyMargin, '0px', 'an empty section takes no space');
    assert.equal(layout.titleMargin, '5px');
  });

  test(`${framework}: a check box stands before its label on one line`, async (t) => {
    const layout = await layoutOf(t, { info });
    assert.ok(sameLine(layout.flag, layout.flagLabel), 'the check box and its label share a line');
    assert.equal(layout.flag.left, layout.flagCell.left + layout.flagPadding);
    assert.equal(layout.flagLabel.left, layout.flag.left + 20);
  });

  test(`${framework}: radio buttons stand beside their labels below the field label`, async (t) => {
    const layout = await layoutOf(t, { info });
    assert.ok(sameLine(layout.noInput, layout.no));
    assert.ok(layout.noInput.top >= layout.choiceLabel.bottom, 'the field label keeps its own line');
    assert.equal(layout.no.left, layout.noInput.right + 5);
    assert.equal(layout.yesInput.left, layout.no.right + 10);
    assert.equal(layout.noWeight, '400');
    assert.ok(layout.name.top >= layout.nameLabel.bottom, 'a text field stays below its label');
  });
}

test('a right-to-left page mirrors the check box and its label', async (t) => {
  const layout = await layoutOf(t, { dir: 'rtl' });
  assert.ok(sameLine(layout.flag, layout.flagLabel));
  assert.equal(layout.flag.right, layout.flagCell.right - layout.flagPadding);
  assert.equal(layout.flagLabel.right, layout.flag.right - 20);
});

test('on a narrow page the check box keeps the line of its label', async (t) => {
  const layout = await layoutOf(t, { width: 500 });
  assert.ok(sameLine(layout.flag, layout.flagLabel));
  assert.equal(layout.gap, 20);
});

test("a site's later rule of the same weight still decides the space after a section", async (t) => {
  const layout = await layoutOf(t, { siteCss: '.crmEntityFormView fieldset { margin-bottom: 7px; }' });
  assert.equal(layout.gap, 7);
});

test('page content beside the fields keeps its space and the step buttons keep their sides', async (t) => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  ownedFixture(t).add(() => page.close());
  await page.setContent(`<!doctype html><html dir="ltr"><head><style>${FRAMEWORK}</style><style>${fallback}</style></head>
    <body><div class="crmEntityFormView"><div class="info" id="loose">Sample note</div><div class="actions" id="actions">
      <div class="form-action-container-left" id="left"><input type="button" value="Previous"></div>
      <div class="form-action-container-right" id="right"><input type="button" value="Next"></div>
    </div></div></body></html>`);
  const layout = await page.evaluate(() => {
    const box = (id) => document.getElementById(id).getBoundingClientRect().toJSON();
    return {
      actions: box('actions'),
      left: box('left'),
      right: box('right'),
      space: getComputedStyle(document.getElementById('loose')).paddingBottom,
    };
  });
  assert.equal(layout.space, '12px');
  assert.equal(layout.left.top, layout.right.top);
  assert.equal(layout.left.left, layout.actions.left);
  assert.equal(layout.right.right, layout.actions.right);
});

// The platform sets no display on a plain div.control, div.info or h3.info, only clear on the control and a space below
// the label block. Invented widget: a page script gives the select's control a class of its own.
test("a site's class decides the display of a control and a label block, in a page and in a dialog", async (t) => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  ownedFixture(t).add(() => page.close());
  const siteCss = `.x-dropdown { position: relative; display: inline-block; width: 100%; }
    .x-dropdown select { appearance: none; width: 100%; height: 42px; }
    .x-arrow { position: absolute; top: 0; right: 0; width: 47px; height: 100%; }
    .x-label { display: inline-block; }`;
  const field = (id) => `<div class="crmEntityFormView"><div class="tab clearfix"><div class="tab-column"><fieldset>
    <table class="section"><tbody><tr><td class="clearfix cell picklist-cell">
      <div class="info x-label" id="${id}-label"><label class="field-label" for="${id}">Kind</label></div>
      <div class="control x-dropdown"><select id="${id}" class="form-control picklist"><option>Contoso</option></select>
        <div class="x-arrow" id="${id}-arrow"></div></div></td></tr><tr><td class="clearfix cell subgrid-cell">
      <h3 class="info x-label" id="${id}-heading">Items</h3><div class="control" id="${id}-plain">Plain</div></td></tr>
    </tbody></table></fieldset></div></div></div>`;
  await page.setContent(`<!doctype html><html dir="ltr"><head><style>${FRAMEWORK}</style><style>${fallback}</style>
    <style>${siteCss}</style></head><body>${field('x_page')}
    <div class="modal modal-form"><div class="modal-dialog"><div class="modal-content"><div class="modal-body">${field('x_dialog')}</div></div></div></div></body></html>`);
  for (const id of ['x_page', 'x_dialog']) {
    const facts = await page.evaluate((name) => {
      const style = (part) => getComputedStyle(document.getElementById(`${name}-${part}`));
      return {
        arrow: document.getElementById(`${name}-arrow`).offsetHeight,
        displays: [style('label').display, style('heading').display, style('plain').display],
        space: style('label').paddingBottom,
        clear: style('plain').clear,
      };
    }, id);
    assert.deepEqual(
      facts,
      { arrow: 42, displays: ['inline-block', 'inline-block', 'block'], space: '12px', clear: 'both' },
      id,
    );
  }
});

test('the marker of a required field stands on its label block, not on a subgrid heading', async (t) => {
  const page = await browser.newPage();
  ownedFixture(t).add(() => page.close());
  const field = (tag, kind, id) =>
    `<td class="cell"><${tag} class="${kind} required"><label id="${id}">Sample</label></${tag}></td>`;
  const view = (readonly, ids) => `<div class="crmEntityFormView${readonly}"><table class="section"><tbody><tr>
    ${field('div', 'info', ids[0])}${field('div', 'table-info', ids[1])}${field('h3', 'info', ids[2])}
    ${field('h3', 'table-info', ids[3])}</tr></tbody></table></div>`;
  await page.setContent(
    `<!doctype html><style>${fallback}</style>${view('', ['a', 'b', 'c', 'd'])}${view(' readonly', ['e', 'f', 'g', 'h'])}`,
  );
  const marked = await page.evaluate(() =>
    [...document.querySelectorAll('label')]
      .filter((label) => getComputedStyle(label, '::after').content !== 'none')
      .map((label) => label.id),
  );
  assert.deepEqual(marked, ['a', 'b']);
});
