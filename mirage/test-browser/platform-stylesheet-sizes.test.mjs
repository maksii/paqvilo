// @test-kind observation: read from the platform's recorded form stylesheets, dist/preform.bundle-b72a6ea21d.css (Bootstrap 3, 108374 bytes) and dist/preform.BootstrapV5.bundle-e3e84e09a3.css (Bootstrap 5, 116656 bytes). The sizes below are what those files give the same markup; the local stand-in must give them too
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

const lib = (name) => fs.readFile(new URL(`../lib/${name}`, import.meta.url), 'utf8');
// The Bootstrap 3 rules that act on this markup; Bootstrap 5 is included with Mirage.
const BOOTSTRAP3 = `*, ::before, ::after { box-sizing: border-box; }
  body { margin: 0; font: 14px/20px sans-serif; }
  .btn { display: inline-block; padding: 6px 12px; border: 1px solid transparent; white-space: nowrap; }`;

async function open(t, build, html, { site = '', width = 1280, dir = 'ltr' } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  ownedFixture(t).add(() => page.close());
  const styles = [
    build === 5 ? await lib('bootstrap-5-2-2.css') : BOOTSTRAP3,
    await lib('platform-chrome.css'),
    await lib(`platform-chrome-bootstrap${build}.css`),
    site,
  ];
  // All styles are in the page from the start, as on a real page: a later one would start Bootstrap's transitions.
  const head = styles.map((content) => `<style>${content}</style>`).join('');
  await page.setContent(`<!doctype html><html lang="en" dir="${dir}"><head>${head}</head><body>${html}</body></html>`);
  return page;
}
const css = (page, selector, ...names) =>
  page
    .locator(selector)
    .first()
    .evaluate((node, keys) => keys.map((key) => getComputedStyle(node)[key]), names);

const LIST = `<div class="entity-grid"><div class="view-grid" style="height: 40px"></div>
  <div class="view-empty message">None</div>
  <div class="view-loading message" style="display: block">Loading</div></div>`;
const ASSOCIATE = `<div class="entity-associate"><div class="content-panel">Chosen</div>
  <div class="selected-records"><div class="item btn">First</div></div></div>`;
const DIALOG = `<div class="ui-dialog ui-widget ui-widget-content" style="width: 300px">
  <div class="ui-dialog-titlebar ui-widget-header ui-helper-clearfix">
    <span class="ui-dialog-title">A sample dialog title that is far too long for the width of its dialog</span>
    <button class="ui-button ui-widget ui-button-icon-only ui-dialog-titlebar-close"></button></div>
  <div class="ui-dialog-content">Sure?</div></div>`;

for (const build of [3, 5]) {
  test(`Bootstrap ${build}: a list's loading message has space around it, and its other messages wait for the script`, async (t) => {
    const page = await open(t, build, LIST);
    // .entity-grid .message outweighs .view-loading here; a loading message outside a list has 15px.
    assert.deepEqual(await css(page, '.view-loading', 'marginTop', 'marginBottom'), ['20px', '20px']);
    assert.deepEqual(await css(page, '.view-empty', 'display'), ['none']);
    const bare = await open(t, build, '<div class="view-loading">Loading</div>');
    assert.deepEqual(await css(bare, '.view-loading', 'marginTop', 'marginBottom'), ['15px', '15px']);
  });

  test(`Bootstrap ${build}: the panel of selected records has one height and scrolls`, async (t) => {
    const page = await open(t, build, ASSOCIATE);
    assert.deepEqual(await css(page, '.selected-records', 'height', 'overflowY'), ['65px', 'scroll']);
    assert.deepEqual(await css(page, '.content-panel', 'marginTop'), ['10px']);
  });

  test(`Bootstrap ${build}: a long dialog title is cut on one line beside the close button`, async (t) => {
    const page = await open(t, build, DIALOG);
    assert.deepEqual(await css(page, '.ui-dialog-title', 'textOverflow', 'overflowX', 'whiteSpace', 'float'), [
      'ellipsis',
      'hidden',
      'nowrap',
      'left',
    ]);
    const cut = await page.locator('.ui-dialog-title').evaluate((node) => node.scrollWidth > node.clientWidth);
    assert.equal(cut, true);
    assert.deepEqual(await css(page, '.ui-dialog-titlebar-close', 'width', 'height', 'position'), [
      '21px',
      '20px',
      'absolute',
    ]);
  });

  test(`Bootstrap ${build}: a later class of the site wins over the stand-in`, async (t) => {
    const page = await open(t, build, LIST + ASSOCIATE, {
      site: '.entity-associate .selected-records{height:120px}.entity-grid .message{margin:3px}',
    });
    assert.deepEqual(await css(page, '.selected-records', 'height'), ['120px']);
    assert.deepEqual(await css(page, '.view-loading', 'marginTop'), ['3px']);
  });

  test(`Bootstrap ${build}: a phone stacks the cells of a fluid table behind their column names`, async (t) => {
    const table = `<table class="table-fluid"><thead><tr><th>Name</th></tr></thead>
      <tbody><tr><td data-th="Name">Contoso</td></tr></tbody></table>`;
    const phone = await open(t, build, table, { width: 500 });
    assert.deepEqual(await css(phone, 'thead', 'display'), ['none']);
    assert.deepEqual(await css(phone, 'tbody td', 'display'), ['block']);
    const label = await phone.locator('tbody td').evaluate((node) => getComputedStyle(node, '::before').content);
    assert.equal(label, '"Name"');
    const wide = await open(t, build, table);
    assert.deepEqual(await css(wide, 'tbody td', 'display'), ['table-cell']);
  });
}

test('Bootstrap 5: a page section keeps the width of its container, and Bootstrap 3 names keep their look', async (t) => {
  const page = await open(
    t,
    5,
    `<div class="row sectionBlockLayout"><div class="container">Text</div></div>
     <button class="btn btn-default">Search</button><span class="input-group-addon">EUR</span><h1>Title</h1>`,
  );
  assert.deepEqual(await css(page, '.container', 'maxWidth'), ['1140px']);
  assert.deepEqual(await css(page, '.btn-default', 'borderTopColor'), ['rgb(47, 95, 239)']);
  assert.deepEqual(await css(page, '.input-group-addon', 'paddingLeft', 'borderTopWidth'), ['12px', '1px']);
  assert.deepEqual(await css(page, 'h1', 'fontSize', 'lineHeight'), ['45px', '49.5px']);
});

for (const build of [3, 5])
  test(`Bootstrap ${build}: text boxes, errors, messages and list filters have the recorded look`, async (t) => {
    const page = await open(
      t,
      build,
      `<input class="form-control"><div class="alert alert-danger">Refused</div><p class="help-block">Help</p>
       <div class="message error">Failed <span>here</span></div>
       <ul class="pagination"><li class="active"><a href="#">1</a></li></ul>
       <div class="crmEntityFormView form-readonly"><input class="form-control"></div>
       <ul><li class="entitylist-filter-option-group"><label class="entitylist-filter-option-group-label h4">Name</label></li></ul>`,
    );
    assert.deepEqual(await css(page, 'input', 'borderTopWidth', 'borderTopColor'), ['1px', 'rgb(148, 148, 148)']);
    assert.deepEqual(await css(page, '.form-readonly input', 'borderTopWidth'), ['0px']);
    await page.locator('.form-readonly input').focus();
    assert.deepEqual(await css(page, '.form-readonly input', 'borderTopWidth', 'boxShadow'), ['0px', 'none']);
    assert.deepEqual(await css(page, '.alert-danger', 'backgroundColor', 'color'), [
      'rgb(249, 241, 241)',
      'rgb(0, 0, 0)',
    ]);
    assert.deepEqual(await css(page, '.help-block', 'color'), ['rgb(50, 49, 48)']);
    assert.deepEqual(await css(page, '.message', 'backgroundColor', 'color', 'borderTopLeftRadius'), [
      'rgb(242, 222, 222)',
      'rgb(185, 74, 72)',
      '3px',
    ]);
    assert.deepEqual(await css(page, '.message span', 'color'), ['rgb(50, 49, 48)']);
    assert.deepEqual(await css(page, '.pagination a', 'backgroundColor'), ['rgb(13, 110, 253)']);
    assert.deepEqual(await css(page, '.entitylist-filter-option-group-label', 'display'), ['block']);
  });

test('Bootstrap 5: text, titles and links have the recorded colours', async (t) => {
  const page = await open(
    t,
    5,
    `<h1>Title <small>more</small></h1><p>Text <a href="#">link</a></p><span class="badge">3</span>
     <div class="list-group"><a class="list-group-item" href="#">One</a><a class="list-group-item active" href="#">Two</a></div>`,
  );
  assert.deepEqual(await css(page, 'p', 'color'), ['rgb(102, 102, 102)']);
  assert.deepEqual(await css(page, 'h1', 'color'), ['rgb(35, 34, 34)']);
  assert.deepEqual(await css(page, 'small', 'color'), ['rgb(85, 85, 85)']);
  assert.deepEqual(await css(page, '.badge', 'backgroundColor'), ['rgb(119, 119, 119)']);
  for (const [selector, color] of [
    ['p a', 'rgb(15, 60, 195)'],
    ['.list-group-item', 'rgb(85, 85, 85)'],
    ['.list-group-item.active', 'rgb(255, 255, 255)'],
  ]) {
    await page.locator(selector).first().focus();
    assert.deepEqual(await css(page, selector, 'color'), [color], selector);
  }
});

// Markup of a multistep form, a dialog and the search page, with what the recorded files give it.
const PARTS = `<div class="progress"><div class="bar zero">0%</div></div>
  <div class="progress-numeric">Step <span class="number">1</span> of 3</div>
  <div class="modal-header error-modal-header">Error</div><button class="custom-button">Ok</button>
  <div class="crmEntityFormView"><div class="entity-form"><div class="cell"><div class="info required"><label>Name</label></div></div>
    <input class="form-control readonly" readonly value="Lamp"><span class="validator-text">Wrong</span></div></div>
  <div class="search-results"><ul><li><h3>Lamp</h3><p class="fragment">A <em class="highlight">lamp</em></p></li></ul></div>
  <div class="facet-view short-list">${Array.from({ length: 7 }, () => '<div class="facet-list-group-item">Kind</div>').join('')}
    <a class="show-more">More</a><a class="show-less">Less</a></div>
  <div class="ui-tabs ui-widget ui-widget-content"><ul class="ui-tabs-nav"><li class="ui-state-default ui-tabs-active ui-state-active"><a href="#">One</a></li></ul></div>`;

for (const build of [3, 5])
  test(`Bootstrap ${build}: progress, dialogs, read-only fields, search results and tabs have the recorded look`, async (t) => {
    const page = await open(t, build, PARTS);
    for (const [selector, ...pairs] of [
      ['div.progress', 'backgroundColor', 'rgb(245, 245, 245)', 'height', '20px'],
      ['.bar.zero', 'color', 'rgb(15, 15, 15)'],
      ['.number', 'width', '40px', 'backgroundColor', 'rgb(224, 224, 224)'],
      ['.error-modal-header', 'backgroundColor', 'rgb(255, 255, 255)', 'color', 'rgb(50, 49, 48)'],
      ['.custom-button', 'boxShadow', 'rgba(0, 0, 0, 0.14) 0px 1px 2px 0px, rgba(0, 0, 0, 0.12) 0px 0px 2px 0px'],
      ['.readonly', 'borderTopStyle', 'none', 'backgroundColor', 'rgba(0, 0, 0, 0)'],
      ['.validator-text', 'color', 'rgb(255, 0, 0)'],
      ['.highlight', 'backgroundColor', 'rgb(255, 252, 172)', 'fontStyle', 'normal'],
      ['.search-results li', 'marginBottom', '20px', 'listStyleType', 'none'],
      ['.show-more', 'display', 'inline-block'],
      ['.show-less', 'display', 'none'],
      ['.ui-tabs-nav li', 'float', 'left', 'backgroundColor', 'rgb(255, 255, 255)'],
    ]) {
      const names = pairs.filter((_, index) => index % 2 === 0);
      const expected = pairs.filter((_, index) => index % 2 === 1);
      assert.deepEqual(await css(page, selector, ...names), expected, selector);
    }
    const marker = await page
      .locator('.required label')
      .evaluate((node) => getComputedStyle(node, '::after').getPropertyValue('color'));
    assert.equal(marker, 'rgb(255, 0, 0)');
    assert.equal(await page.locator('.facet-list-group-item:visible').count(), 5);
  });

test('Bootstrap 5: cards are square, and close and list buttons have the recorded colours', async (t) => {
  const page = await open(
    t,
    5,
    `<div class="card"><div class="card-header">Kinds</div></div><button class="btn-close">x</button><a class="btn btn-info" href="#">Download</a>`,
  );
  assert.deepEqual(await css(page, '.card-header', 'borderTopLeftRadius'), ['0px']);
  assert.deepEqual(await css(page, '.btn-close', 'textShadow'), ['rgb(255, 255, 255) 0px 1px 0px']);
  assert.deepEqual(await css(page, '.btn-info', 'backgroundColor', 'color'), [
    'rgb(49, 112, 143)',
    'rgb(255, 255, 255)',
  ]);
});
