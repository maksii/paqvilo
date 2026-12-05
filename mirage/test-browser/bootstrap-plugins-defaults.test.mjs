// @test-kind unproven: the local Bootstrap adapter modelled on Bootstrap 3.4.1 plug-in defaults (and Bootstrap 5 data-bs-* markup); its assertions are not each checked against the package
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { loopbackServer } from './shared-browser.mjs';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

// Pages with jQuery and the local Bootstrap adapter only (no Bootstrap).
// Plugin calls follow Bootstrap 3.4.1; the data API also takes Bootstrap 5 data-bs-* markup.
const SIGN_IN = `<div class='modal fade' id='SignInModal' tabindex='-1' role='dialog' data-keyboard="false" data-backdrop="static">
  <div class='modal-dialog' role='document'><div class='modal-content'>
    <div class="modal-header"><button type="button" class="close" data-dismiss="modal" aria-label="Close"><span aria-hidden="true">&times;</span></button><h4 class="modal-title">Sign in</h4></div>
    <div class='modal-body'><form action="/Account/Login/ExternalLogin" method="post" class="welcome-signin"><button id="modal-signin-button" name="provider" type="submit">Sign in with work account</button></form></div>
  </div></div></div>`;
// The platform Bootstrap bundle of a Bootstrap 5 site, and a Bootstrap 5 bundle an authored template loads itself.
const PLATFORM_BOOTSTRAP5 = '/resource/powerappsportal/dist/bootstrap.BootstrapV5.bundle-0.js';
const AUTHORED_BOOTSTRAP5 = '/cdn/bootstrap@5.2.0/dist/js/bootstrap.bundle.min.js';
// The jQuery interface of a Bootstrap 5 build: it replaces the plugins and binds only data-bs-* itself.
const AUTHORED_BOOTSTRAP5_BODY = `window.replaced = [];
for (const name of ['modal', 'tab', 'collapse', 'dropdown']) {
  const plugin = function (config) {
    window.replaced.push(name + ':' + (typeof config === 'string' ? config : typeof config));
    return this;
  };
  plugin.Constructor = { VERSION: '5.2.0' };
  window.jQuery.fn[name] = plugin;
}`;
const PAGES = {
  '/modal': `<!doctype html><html lang="en"><head><title>Modal</title></head><body>
<header><button type="button" id="nav-btn-signIn">Sign in</button><a href="#" id="toggleSignIn" data-toggle="modal" data-target="#SignInModal">Sign in (data API)</a></header>
<div class="modal fade" id="quiet" tabindex="-1" role="dialog" data-show="false"><div class="modal-dialog"><div class="modal-content"><div class="modal-body">Quiet</div></div></div></div>
<div class="modal fade" id="plain" tabindex="-1" role="dialog"><div class="modal-dialog"><div class="modal-content"><div class="modal-body">Plain <input id="plainInput" aria-label="Plain input"></div></div></div></div>
<button type="button" id="bs5Open" data-bs-toggle="modal" data-bs-target="#bs5">Open</button>
<div class="modal fade" id="bs5" tabindex="-1"><div class="modal-dialog"><div class="modal-content"><div class="modal-body">Five <button type="button" data-bs-dismiss="modal">Close five</button></div></div></div></div>
<footer></footer>
<style>.modal { display: none; }</style>
<script src="/jquery.js"></script><script src="/compat.js"></script>
<script>
// The sign-in pattern of a source portal: create the modal on first use, then call .modal().
$('#nav-btn-signIn').on('click', function () {
  if (!document.querySelector('#SignInModal')) document.querySelector('footer').insertAdjacentHTML('beforeend', ${JSON.stringify(SIGN_IN)});
  $('#SignInModal').modal();
});
</script></body></html>`,
  '/nested': `<!doctype html><html lang="en"><head><title>Nested</title></head><body>
<section class="modal fade" id="outer" tabindex="-1" role="dialog"><div class="modal modal-dialog" id="inner"><div class="modal-content"><div class="modal-body">Nested <button type="button" class="close" data-dismiss="modal" aria-label="Close nested">x</button></div></div></div></section>
<style>.modal { display: none; } #outer > .modal { display: block; }</style>
<script src="/jquery.js"></script><script src="/compat.js"></script>
<script>window.hidden = []; $(document).on('hidden.bs.modal', function (e) { window.hidden.push(e.target.id); });</script>
</body></html>`,
  '/controls': `<!doctype html><html lang="en"><head><title>Controls</title></head><body>
<div id="c1" class="collapse">One</div><div id="c2" class="collapse">Two</div>
<a href="#c3" id="c3Toggle" class="collapsed" data-toggle="collapse" aria-expanded="false">Three</a><div id="c3" class="collapse">Three body</div>
<button type="button" id="c4Toggle" data-bs-toggle="collapse" data-bs-target="#c4">Four</button><div id="c4" class="collapse">Four body</div>
<ul class="nav"><li class="dropdown" id="d1"><a href="#" class="dropdown-toggle" data-toggle="dropdown" aria-expanded="false">First</a><ul class="dropdown-menu"><li><a href="#" id="d1Item">Item</a></li></ul></li>
<li class="dropdown" id="d2"><a href="#" class="dropdown-toggle" data-toggle="dropdown" aria-expanded="false">Second</a><ul class="dropdown-menu"><li><a href="#">Other</a></li></ul></li></ul>
<div class="dropdown"><button type="button" id="d5" data-bs-toggle="dropdown" aria-expanded="false">Five</button><ul class="dropdown-menu"><li><a href="#">Five item</a></li></ul></div>
<ul class="nav nav-tabs" role="tablist"><li role="presentation" class="active"><a href="#p1" role="tab" data-toggle="tab">One tab</a></li><li role="presentation"><a href="#p2" role="tab" data-toggle="tab">Two tab</a></li></ul>
<div class="tab-content"><div role="tabpanel" class="tab-pane active" id="p1">Pane one</div><div role="tabpanel" class="tab-pane" id="p2">Pane two</div></div>
<button type="button" id="pop" data-content="Popover body">Popover</button>
<div class="alert alert-warning fade in" id="a1">Warning <button type="button" class="close" data-dismiss="alert" aria-label="Close">x</button></div>
<div class="alert alert-info show" id="a2">Info <button type="button" class="btn-close" data-bs-dismiss="alert" aria-label="Close info"></button></div>
<div class="alert alert-danger" id="a3">Danger</div>
<p id="outside">Outside</p>
<style>.collapse:not(.in):not(.show), .tab-pane:not(.active), .dropdown-menu { display: none; } .open > .dropdown-menu, .dropdown-menu.show { display: block; }</style>
<script src="/jquery.js"></script><script src="/compat.js"></script>
<script>window.events = []; $(document).on('show.bs.tab shown.bs.tab hide.bs.tab hidden.bs.tab close.bs.alert closed.bs.alert', function (e) { window.events.push(e.type + ':' + (e.target.id || e.target.textContent.trim()) + (e.relatedTarget ? '<' + e.relatedTarget.textContent.trim() : '')); });</script>
</body></html>`,
  '/triggered': `<!doctype html><html lang="en"><head><title>Triggered</title></head><body>
<ul class="nav nav-tabs"><li class="active" id="li_t1"><a href="#t1" data-toggle="tab">T1</a></li><li id="li_t2"><a href="#t2" data-toggle="tab">T2</a></li></ul>
<div class="tab-content"><div class="tab-pane active" id="t1">One</div><div class="tab-pane" id="t2">Two</div></div>
<ul class="nav nav-pills"><li class="active" id="li_p1"><a href="#q1" data-toggle="pill">P1</a></li><li id="li_p2"><a href="#q2" data-toggle="pill">P2</a></li></ul>
<div class="tab-content"><div class="tab-pane active" id="q1">Q one</div><div class="tab-pane" id="q2">Q two</div></div>
<a href="#k1" id="k1Link" data-toggle="collapse">Collapse link</a><div id="k1" class="collapse">K1</div>
<button type="button" id="k2Button" data-toggle="collapse" data-target="#k2">Collapse button</button><div id="k2" class="collapse">K2</div>
<a href="#" id="m1Link" data-toggle="modal" data-target="#m1">Modal link</a><button type="button" id="m2Button" data-toggle="modal" data-target="#m2">Modal button</button>
<div class="modal" id="m1" tabindex="-1"><div class="modal-dialog"><div class="modal-content">M1</div></div></div>
<div class="modal" id="m2" tabindex="-1"><div class="modal-dialog"><div class="modal-content">M2</div></div></div>
<div class="dropdown" id="dd1"><a href="#" id="dd1Toggle" data-toggle="dropdown">Menu</a><ul class="dropdown-menu"><li><a href="#">Item</a></li></ul></div>
<div class="dropdown" id="dd2"><button type="button" id="dd2Toggle" data-toggle="dropdown">Menu two</button><ul class="dropdown-menu"><li><a href="#">Item two</a></li></ul></div>
<style>.collapse:not(.in), .tab-pane:not(.active), .dropdown-menu, .modal { display: none; } .open > .dropdown-menu { display: block; }</style>
<script src="/jquery.js"></script><script src="/compat.js"></script>
<script>window.events = []; $(document).on('shown.bs.tab shown.bs.collapse hidden.bs.collapse shown.bs.modal hidden.bs.modal shown.bs.dropdown hidden.bs.dropdown', function (e) { window.events.push(e.type + '.' + e.namespace + ':' + e.target.id); });</script>
</body></html>`,
  '/triggered-bs5': `<!doctype html><html lang="en"><head><title>Triggered five</title></head><body>
<ul class="nav nav-tabs"><li class="nav-item"><a href="#f1" id="f1Tab" class="nav-link active" data-bs-toggle="tab">F1</a></li><li class="nav-item"><a href="#f2" id="f2Tab" class="nav-link" data-bs-toggle="tab">F2</a></li></ul>
<div class="tab-content"><div class="tab-pane active" id="f1">One</div><div class="tab-pane" id="f2">Two</div></div>
<a href="#g1" id="g1Link" data-bs-toggle="collapse">Collapse link</a><div id="g1" class="collapse">G1</div>
<button type="button" id="g2Button" data-bs-toggle="collapse" data-bs-target="#g2">Collapse button</button><div id="g2" class="collapse">G2</div>
<style>.collapse:not(.show), .tab-pane:not(.active) { display: none; }</style>
<script src="/jquery.js"></script><script src="/compat.js"></script>
<script>window.events = []; $(document).on('shown.bs.tab shown.bs.collapse hidden.bs.collapse', function (e) { window.events.push(e.type + '.' + e.namespace + ':' + e.target.id); });</script>
</body></html>`,
  // A Bootstrap 5 site page: the adapter is the local equivalent of the platform's BootstrapV5 bundle.
  '/triggered-v5-site': `<!doctype html><html lang="en"><head><title>Triggered on a Bootstrap 5 site</title></head><body>
<ul class="nav nav-tabs"><li class="nav-item"><a href="#v1" id="v1Tab" class="nav-link active" data-bs-toggle="tab">V1</a></li><li class="nav-item"><a href="#v2" id="v2Tab" class="nav-link" data-bs-toggle="tab">V2</a></li><li class="nav-item"><a href="#v3" id="v3Tab" class="nav-link" data-toggle="tab">V3</a></li><li class="nav-item"><a href="#v4" id="v4Tab" class="nav-link" data-toggle="pill">V4</a></li></ul>
<div class="tab-content"><div class="tab-pane active" id="v1">One</div><div class="tab-pane" id="v2">Two</div><div class="tab-pane" id="v3">Three</div><div class="tab-pane" id="v4">Four</div></div>
<button type="button" id="w5Button" data-bs-toggle="collapse" data-bs-target="#w5">Five</button><div id="w5" class="collapse">W5</div>
<button type="button" id="w3Button" data-toggle="collapse" data-target="#w3">Three</button><div id="w3" class="collapse">W3</div>
<a href="#w3" id="w3Link" data-toggle="collapse">Three link</a>
<style>.collapse:not(.in):not(.show), .tab-pane:not(.active) { display: none; }</style>
<script src="/jquery.js"></script><script src="${PLATFORM_BOOTSTRAP5}"></script>
<script>window.events = []; $(document).on('show.bs.tab shown.bs.tab show.bs.collapse shown.bs.collapse', function (e) { window.events.push(e.type + '.' + e.namespace + ':' + e.target.id); });</script>
</body></html>`,
};

async function open(t) {
  const jquery = await fs.readFile(new URL('../node_modules/jquery/dist/jquery.min.js', import.meta.url));
  const compat = await fs.readFile(new URL('../lib/bootstrap-plugins-compat.js', import.meta.url));
  const { server } = await loopbackServer(t, (req, res) => {
    if (PAGES[req.url]) {
      res.setHeader('content-type', 'text/html');
      return res.end(PAGES[req.url]);
    }
    if (req.url === '/jquery.js' || req.url === '/compat.js' || req.url === PLATFORM_BOOTSTRAP5) {
      res.setHeader('content-type', 'text/javascript');
      return res.end(req.url === '/jquery.js' ? jquery : compat);
    }
    if (req.url === AUTHORED_BOOTSTRAP5) {
      res.setHeader('content-type', 'text/javascript');
      return res.end(AUTHORED_BOOTSTRAP5_BODY);
    }
    res.statusCode = 404;
    res.end();
  });
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { page, errors, origin: `http://127.0.0.1:${server.address().port}` };
}

// A fading modal announces hidden.bs.modal after its 300 ms transition.
const hiddenAnnounced = (page, count) =>
  page.waitForFunction((value) => window.hidden.length >= value, count, { timeout: 2000 });

test('a modal opens on .modal() without arguments and through the data API, as with Bootstrap 3.4.1', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/modal`);
  const signIn = page.getByRole('dialog').filter({ hasText: 'Sign in with work account' });
  const state = () =>
    page.evaluate(() => ({
      backdrops: document.querySelectorAll('.modal-backdrop').length,
      modalOpen: document.body.classList.contains('modal-open'),
    }));
  await page.locator('#nav-btn-signIn').click();
  await signIn.waitFor();
  assert.equal(await page.locator('#SignInModal').evaluate((node) => node.classList.contains('in')), true);
  assert.deepEqual(await state(), { backdrops: 1, modalOpen: true });
  // data-keyboard="false" and data-backdrop="static": Escape and a click beside the dialog keep it open.
  await page.locator('#modal-signin-button').press('Escape');
  await page.locator('#SignInModal').evaluate((node) => node.click());
  assert.equal(await signIn.isVisible(), true);
  // Another .modal() while shown keeps it shown: without a command Bootstrap shows, never toggles.
  await page.evaluate(() => window.jQuery('#SignInModal').modal());
  assert.equal(await signIn.isVisible(), true);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(await signIn.isVisible(), false);
  assert.deepEqual(await state(), { backdrops: 0, modalOpen: false });
  // The source handler runs again on the next click and the existing modal opens again.
  await page.locator('#nav-btn-signIn').click();
  assert.equal(await signIn.isVisible(), true);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  // data-toggle="modal" on a link opens the same modal; the page does not follow the link.
  await page.locator('#toggleSignIn').click();
  assert.equal(await signIn.isVisible(), true);
  assert.equal(new URL(page.url()).hash, '');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  // data-show="false": no show without a command; "toggle" and an options object follow Bootstrap.
  const quiet = page.locator('#quiet');
  await page.evaluate(() => window.jQuery('#quiet').modal());
  assert.equal(await quiet.isVisible(), false);
  await page.evaluate(() => window.jQuery('#quiet').modal('toggle'));
  assert.equal(await quiet.isVisible(), true);
  await page.evaluate(() => window.jQuery('#quiet').modal('toggle'));
  assert.equal(await quiet.isVisible(), false);
  // An options object merges over data-show="false", so it still does not show (the second argument is the related target).
  await page.evaluate(() => window.jQuery('#quiet').modal({ backdrop: 'static', keyboard: false }, 'show'));
  assert.equal(await quiet.isVisible(), false);
  // Without data-show, the options object shows the modal and its first options stay (keyboard: false).
  await page.evaluate(() => window.jQuery('#plain').modal({ backdrop: 'static', keyboard: false }, 'show'));
  assert.equal(await page.locator('#plain').isVisible(), true);
  await page.locator('#plainInput').press('Escape');
  assert.equal(await page.locator('#plain').isVisible(), true);
  await page.evaluate(() => window.jQuery('#plain').modal('hide'));
  assert.equal(await page.locator('#plain').isVisible(), false);
  // Bootstrap 5 data API.
  await page.locator('#bs5Open').click();
  assert.equal(await page.getByRole('dialog').filter({ hasText: 'Five' }).isVisible(), true);
  await page.getByRole('button', { name: 'Close five' }).click();
  assert.equal(await page.locator('#bs5').isVisible(), false);
  assert.deepEqual(await state(), { backdrops: 0, modalOpen: false });
  assert.deepEqual(errors, []);
});

// @test-kind observation: Bootstrap 3.4.1 js/modal.js triggers shown.bs.modal for a .fade modal from bsTransitionEnd (emulateTransitionEnd(Modal.TRANSITION_DURATION), 300 ms), so a handler bound after .modal() receives it; without .fade it triggers at once.
test('a fading modal announces shown after the show call returns, so a handler bound after .modal() runs', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/modal`);
  const events = await page.evaluate(async () => {
    const seen = [];
    // The modal without fade is shown first: an announcement it deferred would come before the fading one's.
    const $instant = window.jQuery('#plain').clone().attr('id', 'instant').removeClass('fade').appendTo('body');
    $instant.modal();
    $instant.on('shown.bs.modal', () => seen.push('late handler without fade'));
    await new Promise((resolve) => {
      window.jQuery('#plain').modal();
      window.jQuery('#plain').on('shown.bs.modal', () => resolve(seen.push('late handler on fade')));
    });
    return seen;
  });
  assert.deepEqual(events, ['late handler on fade']);
  assert.deepEqual(errors, []);
});

// @test-kind observation: Bootstrap 3.4.1 js/modal.js binds click.dismiss.bs.modal on the shown modal element, delegated to [data-dismiss="modal"] (line 69)
test('a dismiss closes the shown modal around it through nested modal-classed markup, as Bootstrap 3.4.1 binds it', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/nested`);
  await page.evaluate(() => window.jQuery('#outer').modal('show'));
  await page.getByRole('button', { name: 'Close nested' }).click();
  await hiddenAnnounced(page, 1);
  assert.deepEqual(
    await page.evaluate(() => {
      const outer = document.querySelector('#outer');
      return {
        display: getComputedStyle(outer).display,
        ariaHidden: outer.getAttribute('aria-hidden'),
        hidden: window.hidden,
      };
    }),
    { display: 'none', ariaHidden: 'true', hidden: ['outer'] },
  );
  assert.deepEqual(errors, []);
});

// @test-kind observation: Bootstrap 3.4.1 js/modal.js delegates dismiss on a shown modal and removes the handler on hide; outer and unrelated clicks are outside that handler.
test('Bootstrap 3 dismiss works inside an authored click boundary and preserves unrelated link navigation', async (t) => {
  const { page, origin } = await open(t);
  await page.goto(`${origin}/nested`);
  await page.evaluate(() => {
    const outer = document.querySelector('#outer');
    const wrapper = document.createElement('div');
    outer.before(wrapper);
    wrapper.append(outer);
    wrapper.addEventListener('click', (event) => event.stopPropagation());
    document.body.insertAdjacentHTML(
      'beforeend',
      '<a id="outside" href="#elsewhere" data-dismiss="modal">Follow link</a>',
    );
    window.jQuery(outer).modal('show');
  });
  const modal = page.locator('#outer');
  await page.locator('#outside').click();
  assert.equal(new URL(page.url()).hash, '#elsewhere');
  assert.equal(await modal.isVisible(), true);
  await page.getByRole('button', { name: 'Close nested' }).click();
  assert.equal(await modal.isVisible(), false);
  await hiddenAnnounced(page, 1);
  await page.evaluate(() => window.jQuery('#outer').modal('show'));
  await page.evaluate(() => window.jQuery('#outer button').trigger('click'));
  assert.equal(await modal.isVisible(), false);
  await hiddenAnnounced(page, 2);
  assert.deepEqual(await page.evaluate(() => window.hidden), ['outer', 'outer']);
});

// @test-kind observation: Bootstrap 5 util/component-functions.js ignores disabled dismiss controls and uses the explicit selector before its nearest-modal fallback.
test('Bootstrap 5 dismiss resolves an explicit target outside its modal', async (t) => {
  const { page, origin } = await open(t);
  await page.goto(`${origin}/modal`);
  await page.locator('#bs5Open').click();
  const modal = page.locator('#bs5');
  assert.equal(await modal.isVisible(), true);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<a id="externalDismiss" class="disabled" href="#plain" data-dismiss="" data-target="#plain" data-bs-dismiss="modal" data-bs-target="#bs5">Dismiss</a>',
    );
  });
  await page.locator('#externalDismiss').click();
  assert.equal(await modal.isVisible(), true);
  await page.locator('#externalDismiss').evaluate((link) => link.classList.remove('disabled'));
  await page.locator('#externalDismiss').click();
  assert.equal(await modal.isVisible(), false);
  assert.equal(await page.locator('.modal-backdrop').count(), 0);
  await page.locator('#bs5Open').click();
  await modal.evaluate((element) => {
    element.insertAdjacentHTML('beforeend', '<a id="internalDismiss" href="body" data-bs-dismiss="modal">Close</a>');
    const datasetPrototype = Object.getPrototypeOf(element.dataset);
    Object.defineProperty(datasetPrototype, 'bsTarget', { configurable: true, value: '#plain' });
  });
  await page.locator('#internalDismiss').click();
  assert.equal(await modal.isVisible(), false);
});

test('a Bootstrap 3 modal opened through a noConflict alias keeps its dismiss handler', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/nested`);
  await page.evaluate(() => {
    const $ = window.jQuery.noConflict(true);
    $.fn.appModal = $.fn.modal.noConflict();
    $('#outer').appModal();
  });
  await page.getByRole('button', { name: 'Close nested' }).click();
  assert.equal(await page.locator('#outer').isVisible(), false);
  await hiddenAnnounced(page, 1);
  assert.deepEqual(await page.evaluate(() => window.hidden), ['outer']);
  assert.deepEqual(errors, []);
});

test('a Bootstrap 3 modal signals dismissal to the jQuery copy that opened it', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/nested`);
  await page.evaluate(() => window.jQuery('#outer').modal('show').length);
  await page.addScriptTag({ url: `${origin}/jquery.js` });
  await page.getByRole('button', { name: 'Close nested' }).click();
  assert.equal(await page.locator('#outer').isVisible(), false);
  await hiddenAnnounced(page, 1);
  assert.deepEqual(await page.evaluate(() => window.hidden), ['outer']);
  assert.deepEqual(errors, []);
});

test('local plugins expose patchable Bootstrap 3 constructors, instances, noConflict and button state', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/modal`);
  const facts = await page.evaluate(async () => {
    const $ = window.jQuery;
    const names = ['tab', 'modal', 'collapse', 'dropdown', 'alert', 'popover', 'tooltip', 'button'];
    const facts = names.map((name) => [name, $.fn[name].Constructor.VERSION, typeof $.fn[name].noConflict]);
    let patched = 0;
    const prototype = $.fn.modal.Constructor.prototype;
    const show = prototype.show;
    prototype.show = function (...args) {
      patched++;
      return show.apply(this, args);
    };
    const modal = $('.modal').first();
    modal.modal('show');
    facts.push(['patch', patched, modal.data('bs.modal') instanceof $.fn.modal.Constructor]);
    modal.modal('hide');
    const element = document.createElement('button');
    element.textContent = 'Ready';
    document.body.append(element);
    const plugin = $.fn.button.noConflict();
    facts.push(['noConflict', $.fn.button === undefined, plugin.__ppSimCompat]);
    $.fn.fixtureButton = plugin;
    $(element).fixtureButton('toggle');
    facts.push(['toggle', element.classList.contains('active'), element.getAttribute('aria-pressed')]);
    $(element).fixtureButton('loading');
    // Like Bootstrap 3, the plugin applies a state in a zero-delay task; a task queued after it runs later.
    await new Promise((resolve) => setTimeout(resolve));
    facts.push(['loading', element.disabled, element.textContent]);
    $(element).fixtureButton('reset');
    await new Promise((resolve) => setTimeout(resolve));
    facts.push(['reset', element.disabled, element.textContent]);
    return facts;
  });
  assert.deepEqual(
    facts.slice(0, 8).map((row) => row.slice(1)),
    Array.from({ length: 8 }, () => ['3.4.1', 'function']),
  );
  assert.deepEqual(facts.slice(8), [
    ['patch', 1, true],
    ['noConflict', true, true],
    ['toggle', true, 'true'],
    ['loading', true, 'loading...'],
    ['reset', false, 'Ready'],
  ]);
  assert.deepEqual(errors, []);
});

test('collapse, dropdown, tab, popover and alert calls follow Bootstrap 3.4.1 defaults; the data API takes data-bs-*', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/controls`);
  const shown = (selector) => page.locator(selector).isVisible();
  // A new collapse toggles once; later calls without a command do nothing; toggle:false only initialises.
  await page.evaluate(() => window.jQuery('#c1').collapse());
  assert.equal(await shown('#c1'), true);
  await page.evaluate(() => window.jQuery('#c1').collapse());
  assert.equal(await shown('#c1'), true);
  await page.evaluate(() => window.jQuery('#c1').collapse('toggle'));
  assert.equal(await shown('#c1'), false);
  await page.evaluate(() => window.jQuery('#c2').collapse({ toggle: false }));
  assert.equal(await shown('#c2'), false);
  await page.evaluate(() => {
    window.jQuery('#c2').one('show.bs.collapse', (e) => e.preventDefault());
    window.jQuery('#c2').collapse('show');
  });
  assert.equal(await shown('#c2'), false);
  await page.evaluate(() => window.jQuery('#c2').collapse('show'));
  assert.equal(await shown('#c2'), true);
  // Data API: the trigger follows its target (aria-expanded, collapsed); Bootstrap 5 triggers too.
  const trigger = () =>
    page
      .locator('#c3Toggle')
      .evaluate((node) => [node.getAttribute('aria-expanded'), node.classList.contains('collapsed')]);
  await page.locator('#c3Toggle').click();
  assert.equal(await shown('#c3'), true);
  assert.deepEqual(await trigger(), ['true', false]);
  await page.locator('#c3Toggle').click();
  assert.equal(await shown('#c3'), false);
  assert.deepEqual(await trigger(), ['false', true]);
  await page.locator('#c4Toggle').click();
  assert.equal(await page.locator('#c4').evaluate((node) => node.classList.contains('show')), true);
  // A dropdown call without a command only initialises; clicks toggle; other clicks and menus close it.
  const isOpen = (id) => page.locator(id).evaluate((node) => node.classList.contains('open'));
  await page.evaluate(() => window.jQuery('#d1 .dropdown-toggle').dropdown());
  assert.equal(await isOpen('#d1'), false);
  await page.getByRole('link', { name: 'First' }).click();
  assert.equal(await isOpen('#d1'), true);
  assert.equal(await page.getByRole('link', { name: 'First' }).getAttribute('aria-expanded'), 'true');
  await page.locator('#outside').click();
  assert.equal(await isOpen('#d1'), false);
  await page.getByRole('link', { name: 'First' }).click();
  await page.getByRole('link', { name: 'Second' }).click();
  assert.deepEqual([await isOpen('#d1'), await isOpen('#d2')], [false, true]);
  await page.getByRole('link', { name: 'Second' }).click();
  assert.equal(await isOpen('#d2'), false);
  await page.locator('#d5').click();
  assert.deepEqual(
    await page
      .locator('#d5')
      .evaluate((node) => [
        node.classList.contains('show'),
        node.nextElementSibling.classList.contains('show'),
        node.getAttribute('aria-expanded'),
      ]),
    [true, true, 'true'],
  );
  await page.locator('#outside').click();
  assert.equal(await page.locator('#d5').evaluate((node) => node.classList.contains('show')), false);
  // Tabs: a call without a command initialises; showing marks the <li> active and swaps panes.
  await page.evaluate(() => window.jQuery('a[href="#p2"]').tab());
  assert.equal(await shown('#p2'), false);
  await page.getByRole('tab', { name: 'Two tab' }).click();
  assert.deepEqual(
    await page.evaluate(() => [...document.querySelectorAll('.nav-tabs > li')].map((li) => li.className)),
    ['', 'active'],
  );
  assert.deepEqual([await shown('#p1'), await shown('#p2')], [false, true]);
  assert.equal(await page.getByRole('tab', { name: 'Two tab' }).getAttribute('aria-selected'), 'true');
  // Popovers bind once however often they are initialised.
  await page.evaluate(() => {
    window.jQuery('#pop').popover();
    window.jQuery('#pop').popover();
  });
  await page.locator('#pop').click();
  assert.equal(await page.locator('.paqvilo-mirage-popover').count(), 1);
  await page.locator('#pop').click();
  assert.equal(await page.locator('.paqvilo-mirage-popover').count(), 0);
  // Alerts: data-dismiss/data-bs-dismiss close their alert; .alert() only initialises; "close" closes.
  await page.locator('#a1 [data-dismiss=alert]').click();
  await page.getByRole('button', { name: 'Close info' }).click();
  await page.evaluate(() => window.jQuery('#a3').alert());
  assert.equal(await page.locator('#a3').count(), 1);
  await page.evaluate(() => window.jQuery('#a3').alert('close'));
  assert.equal(await page.locator('.alert').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.events), [
    'hide:One tab<Two tab',
    'show:Two tab<One tab',
    'hidden:One tab<Two tab',
    'shown:Two tab<One tab',
    'close:a1',
    'close:a2',
    'close:a3',
  ]);
  assert.deepEqual(errors, []);
});

// @test-kind observation: Bootstrap 3.4.1 binds its data API with $(document).on('click.bs.<plugin>.data-api', selector, ...); the hosted capture (2026-12-05, jQuery 3.6.2 + Bootstrap 3.4.1) showed $('#li_B>a').click() activating the tab and firing shown.bs.tab, although jQuery skips a link's native click. That capture is a Bootstrap 3 site page (platform Bootstrap 3 bundle); a Bootstrap 5 site page is the case below
test('jQuery-triggered and native clicks on data API toggles act exactly once', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/triggered`);
  const take = () => page.evaluate(() => window.events.splice(0));
  const trigger = (selector) => page.evaluate((value) => window.jQuery(value).click(), selector);
  // Tabs and pills from a script.
  await trigger('#li_t2>a');
  await trigger('#li_p2>a');
  assert.deepEqual(
    await page.evaluate(() => ['li_t2', 'li_p2'].map((id) => document.getElementById(id).classList.contains('active'))),
    [true, true],
  );
  assert.equal(await page.locator('#t2').isVisible(), true);
  assert.deepEqual(await take(), ['shown.bs.tab:', 'shown.bs.tab:']);
  // Native clicks still switch back, once each.
  await page.locator('#li_t1>a').click();
  assert.equal(await page.locator('#t1').isVisible(), true);
  assert.deepEqual(await take(), ['shown.bs.tab:']);
  // Collapse: a link (jQuery skips its native click) and a button (jQuery then clicks it natively) toggle once.
  await trigger('#k1Link');
  await trigger('#k2Button');
  assert.deepEqual(await take(), ['shown.bs.collapse:k1', 'shown.bs.collapse:k2']);
  await page.locator('#k1Link').click();
  await page.locator('#k2Button').click();
  assert.deepEqual(await take(), ['hidden.bs.collapse:k1', 'hidden.bs.collapse:k2']);
  // Modal: a triggered link and a triggered button open their modal once.
  await trigger('#m1Link');
  assert.equal(await page.locator('#m1').isVisible(), true);
  await page.evaluate(() => window.jQuery('#m1').modal('hide'));
  await trigger('#m2Button');
  assert.equal(await page.locator('#m2').isVisible(), true);
  await page.evaluate(() => window.jQuery('#m2').modal('hide'));
  assert.deepEqual(await take(), [
    'shown.bs.modal:m1',
    'hidden.bs.modal:m1',
    'shown.bs.modal:m2',
    'hidden.bs.modal:m2',
  ]);
  // Dropdown: triggered link and button toggles open once (a second handling would close them again).
  await trigger('#dd1Toggle');
  assert.equal(await page.locator('#dd1').evaluate((node) => node.classList.contains('open')), true);
  await trigger('#dd2Toggle');
  assert.deepEqual(
    await page.evaluate(() => ['dd1', 'dd2'].map((id) => document.getElementById(id).classList.contains('open'))),
    [false, true],
  );
  await page.locator('#dd2Toggle').click();
  assert.equal(await page.locator('#dd2').evaluate((node) => node.classList.contains('open')), false);
  assert.deepEqual(await take(), [
    'shown.bs.dropdown:dd1',
    'hidden.bs.dropdown:dd1',
    'shown.bs.dropdown:dd2',
    'hidden.bs.dropdown:dd2',
  ]);
  assert.deepEqual(errors, []);
});

// @test-kind observation: jQuery copies replaced by a later script each see a native click; the data API handles it once
test('a native click is handled once when a second jQuery copy also carries the data API', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/triggered`);
  await page.addScriptTag({ url: '/jquery.js' });
  assert.equal(await page.evaluate(() => typeof window.jQuery.fn.tab), 'function');
  // Plugin events go through the current copy: the recorder listens there too.
  await page.evaluate(() =>
    window
      .jQuery(document)
      .on('shown.bs.collapse', (e) => window.events.push(e.type + '.' + e.namespace + ':' + e.target.id)),
  );
  await page.locator('#k1Link').click();
  await page.evaluate(() => window.jQuery('#k2Button').click());
  assert.deepEqual(await page.evaluate(() => window.events), ['shown.bs.collapse:k1', 'shown.bs.collapse:k2']);
  assert.deepEqual(
    await page.evaluate(() => ['k1', 'k2'].map((id) => document.getElementById(id).classList.contains('in'))),
    [true, true],
  );
  assert.deepEqual(errors, []);
});

// @test-kind observation: hosted capture (2026-12-05, Bootstrap 3.4.1, $.support.transition true): on a shown .modal.fade, modal('hide') returns before hidden.bs.modal, which fires about 314 ms later (Modal.TRANSITION_DURATION 300 + emulateTransitionEnd); Bootstrap 3.4.1 js/modal.js hide() triggers hidden from hideModal at once without .fade
test('a fading modal announces hidden after the hide call returns; without fade at once; shown again it stays shown', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/modal`);
  const result = await page.evaluate(async () => {
    const $ = window.jQuery;
    // Resolves on the modal's next announcement of the event.
    const next = ($modal, name) => new Promise((resolve) => $modal.one(name, resolve));
    let items = [1];
    $('#plain').on('hidden.bs.modal', () => (items = []));
    const plainShown = next($('#plain'), 'shown.bs.modal');
    $('#plain').modal('show');
    await plainShown;
    $('#plain').modal('hide');
    const seen = items.length;
    await next($('#plain'), 'hidden.bs.modal');
    const after = items.length;
    // Without .fade the announcement is synchronous.
    const $instant = $('#plain').clone().attr('id', 'instant').removeClass('fade').appendTo('body');
    let instantHidden = 0;
    $instant.on('hidden.bs.modal', () => instantHidden++);
    $instant.modal('show');
    $instant.modal('hide');
    const instantSeen = instantHidden;
    // Shown again during the fade-out: no hidden announcement, still shown.
    let reshownHidden = 0;
    $('#quiet').on('hidden.bs.modal', () => reshownHidden++);
    const quietShown = next($('#quiet'), 'shown.bs.modal');
    $('#quiet').modal('show');
    await quietShown;
    $('#quiet').modal('hide');
    $('#quiet').modal('show');
    // The second shown comes 300 ms after the second show, after the dropped hidden would have come.
    await next($('#quiet'), 'shown.bs.modal');
    return {
      seen,
      after,
      instantSeen,
      reshownHidden,
      reshownVisible: getComputedStyle(document.querySelector('#quiet')).display !== 'none',
    };
  });
  assert.deepEqual(result, { seen: 1, after: 0, instantSeen: 1, reshownHidden: 0, reshownVisible: true });
  assert.deepEqual(errors, []);
});

// @test-kind observation: Bootstrap 5 binds its data API natively (EventHandler.on(document, 'click.bs.<plugin>.data-api', ...)), not through jQuery; jQuery 3 skips a link's native click on .click() and clicks other elements natively after its own handlers, so a triggered data-bs-* link does nothing and a triggered data-bs-* button acts once.
test('Bootstrap 5 data-bs-* toggles act only on native clicks: a jQuery-triggered link does nothing, a triggered button acts once', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/triggered-bs5`);
  const take = () => page.evaluate(() => window.events.splice(0));
  const trigger = (selector) => page.evaluate((value) => window.jQuery(value).click(), selector);
  await trigger('#f2Tab');
  await trigger('#g1Link');
  assert.deepEqual(
    await page.evaluate(() => [
      document.getElementById('f2Tab').classList.contains('active'),
      document.getElementById('g1').classList.contains('show'),
    ]),
    [false, false],
  );
  await trigger('#g2Button');
  assert.equal(await page.locator('#g2').isVisible(), true);
  assert.deepEqual(await take(), ['shown.bs.collapse:g2']);
  // Native clicks on the links act.
  await page.locator('#f2Tab').click();
  await page.locator('#g1Link').click();
  assert.equal(await page.locator('#f2').isVisible(), true);
  assert.equal(await page.locator('#g1').isVisible(), true);
  assert.deepEqual(await take(), ['shown.bs.tab:f2Tab', 'shown.bs.collapse:g1']);
  assert.deepEqual(errors, []);
});

// @test-kind observation: hosted capture 2026-12-05 of a Bootstrap 5 site page (platform BootstrapV5 bundles, Bootstrap 5.2.2, jQuery 3.6.2): a data-toggle tab link stayed inactive and fired no show/shown.bs.tab for $(link).click() and for a native click, a data-toggle collapse button stayed closed and fired nothing for $(button).click(); beside them a data-bs-toggle tab link switched on a native click only and a data-bs-toggle collapse button opened on $(button).click(). The data-toggle pill and the collapse link are the same Bootstrap 5 selectors and were not captured separately
test('on a Bootstrap 5 site page data-toggle tabs and collapses are inert and data-bs-toggle works', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/triggered-v5-site`);
  const take = () => page.evaluate(() => window.events.splice(0));
  const trigger = (selector) => page.evaluate((value) => window.jQuery(value).click(), selector);
  const state = () =>
    page.evaluate(() => ({
      pane: [...document.querySelectorAll('.tab-pane.active')].map((pane) => pane.id).join(','),
      w3: /(?:^| )(?:in|show)(?: |$)/.test(document.getElementById('w3').className),
    }));
  // Bootstrap 3 markup: jQuery-triggered and native clicks do nothing.
  for (const selector of ['#v3Tab', '#v4Tab', '#w3Button', '#w3Link']) {
    await trigger(selector);
    await page.evaluate((value) => document.querySelector(value).click(), selector);
  }
  assert.deepEqual(await state(), { pane: 'v1', w3: false });
  assert.deepEqual(await take(), []);
  // Bootstrap 5 markup: a triggered link does nothing, a native click switches; a triggered button opens.
  await trigger('#v2Tab');
  assert.deepEqual(await state(), { pane: 'v1', w3: false });
  await page.locator('#v2Tab').click();
  assert.equal(await page.locator('#v2').isVisible(), true);
  await trigger('#w5Button');
  assert.equal(await page.locator('#w5').isVisible(), true);
  assert.deepEqual(await take(), [
    'show.bs.tab:v2Tab',
    'shown.bs.tab:v2Tab',
    'show.bs.collapse:w5',
    'shown.bs.collapse:w5',
  ]);
  assert.deepEqual(errors, []);
});

// @test-kind observation: Bootstrap 3.4.1 data API handlers call their closure-captured Plugin (modal.js, tab.js, collapse.js data-api blocks), so a Bootstrap 5 jQuery interface loaded later (which replaces $.fn.<plugin> and ignores data-toggle) leaves data-toggle markup working; a hosted capture showed a data-toggle modal opening with Bootstrap 5.2.0 loaded after the platform Bootstrap 3. That is a Bootstrap 3 site page whose own template loads a Bootstrap 5 bundle: the platform Bootstrap 3 data API is still on the page, so data-toggle keeps working there
test('data-toggle markup keeps the Bootstrap 3 plugins after a later Bootstrap 5 jQuery interface replaces them', async (t) => {
  const { page, errors, origin } = await open(t);
  await page.goto(`${origin}/triggered`);
  // A later Bootstrap 5 build, loaded by the page itself (not a platform BootstrapV5 bundle).
  await page.addScriptTag({ url: AUTHORED_BOOTSTRAP5 });
  assert.equal(await page.evaluate(() => window.jQuery.fn.tab.Constructor.VERSION), '5.2.0');
  // Native click on a data-toggle button (a script's element.click()) and a jQuery-triggered link.
  await page.evaluate(() => document.getElementById('m2Button').click());
  assert.equal(await page.locator('#m2').isVisible(), true);
  await page.evaluate(() => window.jQuery('#li_t2>a').click());
  await page.locator('#k1Link').click();
  await page.locator('#dd2Toggle').click();
  assert.deepEqual(
    await page.evaluate(() => [
      document.getElementById('li_t2').classList.contains('active'),
      document.getElementById('k1').classList.contains('in'),
      document.getElementById('dd2').classList.contains('open'),
    ]),
    [true, true, true],
  );
  // Authored plugin calls resolve through $.fn as on the hosted page; the data API never called the replacement.
  await page.evaluate(() => window.jQuery('#m1').modal('show'));
  assert.deepEqual(await page.evaluate(() => window.replaced), ['modal:show']);
  assert.equal(await page.locator('#m1').isVisible(), false);
  // data-bs-* markup now belongs to the Bootstrap 5 build, which binds its own handler: the adapter leaves it.
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      '<button type="button" id="bs5Toggle" data-bs-toggle="collapse" data-bs-target="#k2">Five</button>',
    ),
  );
  await page.locator('#bs5Toggle').click();
  assert.equal(await page.evaluate(() => document.getElementById('k2').classList.contains('in')), false);
  assert.deepEqual(errors, []);
});
