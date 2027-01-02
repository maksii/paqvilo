// @test-kind observation: read from the recorded app bundles of a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site (dist/app.bundle-1e948af604.js and dist/app.BootstrapV5.bundle-4299f393fc.js). What those scripts do with the same markup, the local stand-in must do too
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { sharedBrowser } from './shared-browser.mjs';

const ORIGIN = 'http://127.0.0.1:11111';
const chrome = sharedBrowser();
const { resolve } = createRequire(import.meta.url);
const SCRIPTS = Object.fromEntries(
  await Promise.all(
    Object.entries({
      'jquery.js': resolve('jquery/dist/jquery.min.js'),
      'moment.js': resolve('moment/min/moment.min.js'),
      'plugins.js': new URL('../lib/bootstrap-plugins-compat.js', import.meta.url),
      'app.js': new URL('../lib/platform-app-compat.js', import.meta.url),
    }).map(async ([name, file]) => [`/${name}`, await fs.readFile(file, 'utf8')]),
  ),
);

/** A page with the scripts of a site in their order; the platform's Bootstrap 5 scripts carry that word in their name. */
async function open(t, body, { build = 3, path = '/', answers = {}, cookies = [] } = {}) {
  const context = await chrome.context(t);
  await context.addCookies(cookies.map(([name, value]) => ({ name, value, url: ORIGIN })));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const mark = build === 5 ? '<script src="/dist/bootstrap.BootstrapV5.bundle-1.js"></script>' : '';
  const scripts = Object.keys(SCRIPTS).map((name) => `<script src="${name}"></script>`);
  await page.route(`${ORIGIN}/**`, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === new URL(path, ORIGIN).pathname)
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html lang="en"><body>${body}${mark}${scripts.join('')}</body></html>`,
      });
    if (answers[pathname]) return route.fulfill(answers[pathname]);
    return route.fulfill({ contentType: 'text/javascript', body: SCRIPTS[pathname] ?? '' });
  });
  await page.goto(ORIGIN + path);
  await page.evaluate(() => new Promise((done) => globalThis.jQuery(() => setTimeout(done))));
  t.after(() => assert.deepEqual(errors, []));
  return page;
}
const classOf = (page, selector) => page.locator(selector).getAttribute('class');
const focused = (page) => page.evaluate(() => document.activeElement.id);

const SEARCH = `<form class="form-search" onsubmit="return false"><div class="input-group">
  <div class="btn-group btn-select input-group-btn" data-target="#tables" data-bs-target="#tables" data-focus="#q">
    <li class="dropdown-submenu dropdown"><button id="search-filter" type="button" class="btn" aria-expanded="false"><span class="selected">All</span></button>
      <ul class="dropdown-menu"><li><a id="all" href="#" data-value="">All</a></li><li><a id="lamps" href="#" data-value="sample_lamp">Lamps</a></li></ul></li></div>
  <select id="tables" data-query="tables"><option value="">All</option><option value="sample_lamp">Lamps</option></select>
  <input id="q" name="q"></div></form>`;

for (const build of [3, 5]) {
  test(`Bootstrap ${build}: the filter of the search form opens, takes a choice and has the focus again`, async (t) => {
    const page = await open(t, SEARCH, { build });
    await page.click('#search-filter');
    assert.equal(await page.getAttribute('#search-filter', 'aria-expanded'), 'true');
    assert.match(await classOf(page, '.dropdown-submenu'), /\bopen\b/);
    assert.equal(await focused(page), 'all');
    await page.click('#lamps');
    assert.equal(await page.inputValue('#tables'), 'sample_lamp');
    assert.equal(await page.textContent('.selected'), 'Lamps');
    // The element of data-focus has it for a moment: the handler of every menu entry gives it back to the button.
    assert.equal(await focused(page), 'search-filter');
    assert.equal(await page.getAttribute('#lamps', 'aria-selected'), 'true');
    assert.equal(await page.getAttribute('#all', 'aria-selected'), 'false');
    // Only the Bootstrap 5 script moves the button to the top.
    assert.equal((await classOf(page, '.input-group-btn')).includes('align-top'), build === 5);
  });

  test(`Bootstrap ${build}: an address box opens its parts and Done writes them together`, async (t) => {
    const parts = ['line1', 'city']
      .map((name) => `<input id="sample_${name}" name="sample_${name}" value="">`)
      .join('');
    const page = await open(
      t,
      `<form><div><textarea id="address" data-composite-control="" data-content-id="parts" data-editable="True" data-content-template="{sample_line1}{BREAK}{sample_city}"></textarea>
       <div id="parts" style="display: none">${parts}<input id="popoverUpdateButton_1" class="btn" role="button" readonly value="Done"></div></div><input id="next"></form>`,
      { build },
    );
    await page.click('#address');
    const box = (name) => page.locator(`.popover #sample_${name}`);
    assert.equal(await box('line1').evaluate((node) => node === document.activeElement), true);
    assert.equal(await box('line1').getAttribute('name'), null);
    await box('line1').fill(' 12 Sample Street ');
    await box('city').fill('Exampleton');
    await page.click('.popover .btn');
    assert.equal(await page.inputValue('#address'), '12 Sample Street\nExampleton');
    assert.equal(await page.inputValue('#parts #sample_city'), 'Exampleton');
    await page.locator('.popover').waitFor({ state: 'detached' });
  });

  test(`Bootstrap ${build}: the message of the page before is shown once, as text`, async (t) => {
    const page = await open(t, '<div id="content-container"><p>Page</p></div>', {
      build,
      cookies: [['adx-notification', encodeURIComponent('Saved <b>lamp</b>')]],
    });
    assert.match(await page.textContent('#content-container > .notifications > .alert-success'), /Saved <b>lamp<\/b>$/);
    assert.equal(await page.locator('.notifications button.btn-close').count(), build === 5 ? 1 : 0);
    assert.equal(
      (await page.context().cookies()).some(({ name }) => name === 'adx-notification'),
      false,
    );
  });

  test(`Bootstrap ${build}: the errors of an account page link to the boxes that they name`, async (t) => {
    const page = await open(
      t,
      `<div id="errors"><ul><li>The Email field is required.</li></ul></div>
       <form class="form-horizontal portal-form"><label class="required" for="mail">Email</label><input id="mail"></form>`,
      { build },
    );
    await page.evaluate(() => globalThis.portal.UpdateValidationSummary('errors'));
    assert.equal(await page.getAttribute('#errors a', 'href'), '#mail');
    assert.equal(await page.getAttribute('#errors ul', 'role'), 'presentation');
    await page.waitForFunction(() => document.activeElement.id === 'errors');
  });
}

// The export templates of a filter: its button is a Bootstrap menu button too. The script stops the click at the menu's
// parent; Bootstrap 3 listens on the document after it, Bootstrap 5 before it (its listeners capture).
for (const [build, attribute, opened] of [
  [3, 'data-toggle', '.dropdown-submenu.open'],
  [5, 'data-bs-toggle', '.dropdown-menu.show'],
])
  test(`Bootstrap ${build}: a filter whose button also opens a Bootstrap menu opens on one click`, async (t) => {
    const page = await open(t, SEARCH.replace('id="search-filter"', `id="search-filter" ${attribute}="dropdown"`), {
      build,
    });
    await page.click('#search-filter');
    assert.equal(await page.locator(opened).count(), 1);
    await page.click('#lamps');
    assert.equal(await page.inputValue('#tables'), 'sample_lamp');
  });

test('a box with data-query takes its value from the address, and the filter shows it', async (t) => {
  const page = await open(t, SEARCH, { path: '/search?tables=sample_lamp' });
  assert.equal(await page.inputValue('#tables'), 'sample_lamp');
  assert.equal(await page.textContent('.selected'), 'Lamps');
});

test('the entries of the open page and of the pages above it are marked, the root is not', async (t) => {
  const page = await open(
    t,
    `<div data-sitemap-state="/a/b/:/a/:/"><ul data-state="sitemap" data-sitemap-current="active" data-sitemap-ancestor="above">
     <li id="root" data-sitemap-node="/"></li><li id="a" data-sitemap-node="/a/"></li><li id="b" data-sitemap-node="/a/b/"></li></ul></div>`,
  );
  assert.deepEqual(await Promise.all(['#root', '#a', '#b'].map((selector) => classOf(page, selector))), [
    null,
    'above',
    'active',
  ]);
});

for (const [build, title, name] of [
  [3, '', null],
  [5, null, 'Lamp name'],
])
  test(`Bootstrap ${build}: an element with .has-tooltip has a tooltip of its own`, async (t) => {
    const page = await open(t, '<input class="has-tooltip" id="box" title="Lamp name">', { build });
    assert.equal(await page.getAttribute('#box', 'title'), title);
    assert.equal(await page.getAttribute('#box', 'aria-label'), name);
    await page.hover('#box');
    assert.equal(await page.textContent('body > .tooltip .tooltip-inner'), 'Lamp name');
  });

test('times and event dates take the formats of the site', async (t) => {
  const page = await open(
    t,
    `<div data-dateformat="yyyy-MM-dd" data-timeformat="HH:mm"><time datetime="2026-03-10T08:05:00"></time>
     <time class="date-only" datetime="2026-03-10T08:05:00"></time>
     <div class="vevent"><span class="dtstart">March 10, 2026 08:05</span><span class="dtend">March 10, 2026 09:30</span></div></div>`,
  );
  assert.deepEqual(await page.locator('time').allTextContents(), ['2026-03-10 08:05', '2026-03-10']);
  assert.equal(await page.textContent('.dtstart'), '2026-03-10 08:05');
  assert.equal(await page.textContent('.dtend'), '09:30');
  assert.equal(await page.getAttribute('.dtend', 'title'), '2026-03-10 09:30');
});

test('Escape takes a tooltip away first, then closes the dialog, which returns the focus', async (t) => {
  const page = await open(
    t,
    `<button id="opener" type="button">Open</button><section class="modal" id="dialog" data-keyboard="false"><div class="modal-dialog"><button id="first">1</button><button id="last">2</button></div></section>
     <div class="tooltip" role="tooltip">Hint</div>`,
  );
  await page.focus('#opener');
  await page.evaluate(() => globalThis.jQuery('#dialog').modal({ keyboard: false }));
  await page.focus('#last');
  await page.keyboard.press('Tab');
  assert.equal(await focused(page), 'first');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(page), 'last');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.tooltip').count(), 0);
  assert.equal(await page.locator('#dialog').isVisible(), true);
  await page.keyboard.press('Escape');
  await page.locator('#dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement.id === 'opener');
});

// @test-kind contract: a late hidden event must leave the next dialog and its own launcher in control of focus
test('a closing dialog cannot take focus from the next dialog or replace its launcher', async (t) => {
  const page = await open(
    t,
    '<button id="one">Open</button><section class="modal fade" id="first" tabindex="-1"></section>' +
      '<button id="two">Open</button><section class="modal" id="second" tabindex="-1"><input id="field"></section>',
  );
  await page.evaluate(async () => {
    const $ = globalThis.jQuery;
    $('#one').trigger('focus');
    const hidden = new Promise((resolve) => $('#first').one('hidden.bs.modal', resolve));
    $('#first').modal('show').modal('hide');
    $('#two').trigger('focus');
    $('#second').modal('show');
    $('#field').trigger('focus');
    await hidden;
  });
  assert.equal(await focused(page), 'field');
  await page.evaluate(() => globalThis.jQuery('#second').modal('hide'));
  assert.equal(await focused(page), 'two');
});

test('badges and counts load once for each address, and a panel opens and closes', async (t) => {
  const page = await open(
    t,
    `<i data-badge data-uri="/badge"></i><i data-badge data-uri="/badge"></i>
     <div class="shopping-cart-status" data-href="/count"><span class="count"><span class="value"></span></span></div>
     <div class="collapsible_panel"><div class="collapsible_panel_head" tabindex="0">Head<i class="collapsible_panel_icon collapsible_panel_icon_sideArrow"></i></div><div id="body" class="collapsible_panel_body collapsible_panel_body_hide"></div></div>`,
    {
      answers: {
        '/badge': { contentType: 'text/html', body: '<b>Gold</b>' },
        '/count': { contentType: 'application/json', body: '{"Count":3}' },
      },
    },
  );
  await page.locator('[data-badge] b').nth(1).waitFor();
  await page.locator('.count.visible').waitFor();
  assert.equal(await page.textContent('.value'), '3');
  await page.click('.collapsible_panel_head');
  assert.match(await classOf(page, '#body'), /body_show$/);
  await page.keyboard.press('Enter');
  assert.match(await classOf(page, '#body'), /body_hide$/);
});

test('the functions that the script leaves in the page answer as the recorded ones', async (t) => {
  const page = await open(
    t,
    '<div id="grid" data-ref-entity="sample_lamp" data-ref-id="7" data-ref-rel="sample_rel"></div>',
    {
      answers: { '/_services/auth/token': { body: 'sample-token' } },
    },
  );
  const answers = await page.evaluate(async () => {
    const $grid = globalThis.jQuery('#grid');
    const token = (options) => new Promise((done) => globalThis.auth.getAuthenticationToken(done, options));
    return [
      globalThis.base64DecodeUnicode('w6Q='),
      globalThis.getUrlWithRelatedReference($grid, '/edit?id=1'),
      globalThis.getUrlWithRelatedReference(globalThis.jQuery('body'), '/edit?id=1'),
      globalThis.portal.IsRequestedFromMaker($grid),
      await token(),
      await token({ isMidAuthEnabled: true }),
    ];
  });
  assert.deepEqual(answers, [
    'ä',
    '/edit?id=1&refentity=sample_lamp&refid=7&refrel=sample_rel',
    '/edit?id=1',
    false,
    'sample-token',
    null,
  ]);
});

for (const build of [3, 5])
  test(`Bootstrap ${build}: a page without a form has SubmitModal and postBackOnSubmit too`, async (t) => {
    const page = await open(t, '<p>No form</p>', { build });
    assert.deepEqual(
      await page.evaluate(() => [
        globalThis.postBackOnSubmit,
        globalThis.SubmitModal(),
        'postBackOnSubmit' in globalThis,
      ]),
      [null, false, true],
    );
  });
