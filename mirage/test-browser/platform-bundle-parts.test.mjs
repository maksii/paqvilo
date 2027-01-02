// @test-kind observation: the platform's page bundles recorded 2027-01-02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site hold these globals, plugins, options, classes and events; the pages here are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { PLATFORM_BUNDLES, bundleSourcesFor } from '../lib/platform-manifest.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { loopbackServer, sharedBrowser } from './shared-browser.mjs';

const chrome = sharedBrowser();
const library = (name) => fs.readFile(new URL(`../lib/${name}`, import.meta.url), 'utf8');
const SCRIPTS = ['client-telemetry-wrapper', 'pcf', 'bootstrap', 'postpreform'];

async function scriptOf(id, variant) {
  const bundle = PLATFORM_BUNDLES.find((entry) => entry.id === id);
  const path = `/resource/powerappsportal/${bundle.names[variant]}`;
  const sources = bundleSourcesFor(bundle, path);
  const parts = await Promise.all(
    sources.map(async (source) => {
      const [file, part] = source.split('#');
      const text = await library(file);
      return part ? text.split(`// @part ${part}\n`)[1] : text;
    }),
  );
  return { path, body: parts.join('\n;\n') };
}

/** A page with the page bundles of a site, whose own scripts run after them. */
async function open(t, variant, body, { styles = '', start = '', answers = {} } = {}) {
  const jquery = await fs.readFile(new URL('../node_modules/jquery/dist/jquery.min.js', import.meta.url));
  const scripts = await Promise.all(SCRIPTS.map((id) => scriptOf(id, variant)));
  const tags = scripts.map(({ path }) => `<script src="${path}"></script>`).join('');
  const html = `<!doctype html><html lang="en" dir="ltr"><head><title>Parts</title><link rel="icon" href="data:,"><style>${styles}</style></head><body>${body}<script src="/jquery.js"></script>${tags}<script>${start}</script></body></html>`;
  const received = [];
  const { server } = await loopbackServer(t, async (request, response) => {
    const url = request.url.split('?')[0];
    const script = scripts.find(({ path }) => path === url);
    if (url === '/') return response.setHeader('content-type', 'text/html').end(html);
    if (url === '/jquery.js' || script)
      return response.setHeader('content-type', 'text/javascript').end(script?.body ?? jquery);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({
      method: request.method,
      url: request.url,
      type: request.headers['content-type'] ?? '',
      body: Buffer.concat(chunks).toString(),
    });
    return response.setHeader('content-type', 'text/plain').end(answers[url] ?? '');
  });
  const context = await chrome.browser.newContext({ viewport: { width: 1000, height: 700 } });
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  return { page, errors, received };
}

const VARIANTS = ['BootstrapV3', 'BootstrapV5'];

test('the page has the plugins and globals of its own Bootstrap', async (t) => {
  const facts = async (variant) => {
    const { page, errors } = await open(t, variant, '');
    const result = await page.evaluate(() => ({
      global: window.bootstrap ? Object.keys(window.bootstrap).sort() : null,
      plugins: ['affix', 'carousel', 'emulateTransitionEnd', 'offcanvas', 'scrollspy', 'toast'].filter(
        (name) => typeof window.jQuery.fn[name] === 'function',
      ),
      versions: ['modal', 'tooltip', 'carousel'].map((name) => window.jQuery.fn[name].Constructor.VERSION),
      transition: window.jQuery.support.transition ?? null,
    }));
    assert.deepEqual(errors, []);
    return result;
  };
  assert.deepEqual(await facts('BootstrapV3'), {
    global: null,
    plugins: ['affix', 'carousel', 'emulateTransitionEnd', 'scrollspy'],
    versions: ['3.4.1', '3.4.1', '3.4.1'],
    transition: { end: 'transitionend' },
  });
  assert.deepEqual(await facts('BootstrapV5'), {
    global: 'Alert Button Carousel Collapse Dropdown Modal Offcanvas Popover ScrollSpy Tab Toast Tooltip'.split(' '),
    plugins: ['carousel', 'offcanvas', 'scrollspy', 'toast'],
    versions: ['5.2.2', '5.2.2', '5.2.2'],
    transition: null,
  });
});

const slides = (item, dash) =>
  `<div id="show" class="carousel"><ol class="carousel-indicators">${[0, 1, 2]
    .map(
      (index) =>
        `<li data-${dash}target="#show" data-${dash}slide-to="${index}"${index ? '' : ' class="active"'}>${index}</li>`,
    )
    .join('')}</ol><div class="carousel-inner">${[0, 1, 2]
    .map((index) => `<div class="${item}${index ? '' : ' active'}" id="s${index}">Slide ${index}</div>`)
    .join(
      '',
    )}</div><a href="#show" id="back" data-${dash}slide="prev">Back</a><a href="#show" id="on" data-${dash}slide="next">On</a></div>`;
for (const [variant, item, dash] of [
  ['BootstrapV3', 'item', ''],
  ['BootstrapV5', 'carousel-item', 'bs-'],
])
  test(`a carousel moves by its controls, its indicators and calls (${variant})`, async (t) => {
    const { page, errors } = await open(t, variant, slides(item, dash), {
      start: `window.moves = []; $('#show').on('slide.bs.carousel slid.bs.carousel', (event) => moves.push([event.type, event.relatedTarget.id, event.direction].join(' ')));`,
    });
    const state = () =>
      page.evaluate((name) => {
        const active = (selector) =>
          [...document.querySelectorAll(selector)].map((node) => node.id || node.textContent);
        return [active(`.${name}.active`), active('.carousel-indicators .active'), window.moves.splice(0)];
      }, item);
    await page.locator('#on').click();
    assert.deepEqual(await state(), [['s1'], ['1'], ['slide s1 left', 'slid s1 left']]);
    await page.locator('li').nth(0).click();
    assert.deepEqual(await state(), [['s0'], ['0'], ['slide s0 right', 'slid s0 right']]);
    await page.locator('#back').click();
    assert.deepEqual(await state(), [['s2'], ['2'], ['slide s2 right', 'slid s2 right']]);
    await page.evaluate(() => window.jQuery('#show').carousel(1));
    assert.deepEqual(await state(), [['s1'], ['1'], ['slide s1 right', 'slid s1 right']]);
    assert.deepEqual(errors, []);
  });

test('an animated carousel of a Bootstrap 3 page ends its movement with the transition', async (t) => {
  const { page } = await open(t, 'BootstrapV3', slides('item', '').replace('"carousel"', '"carousel slide"'), {
    styles: '.item{transition:left 40ms;position:relative;left:0}.item.left{left:-50px}',
  });
  const classes = () => page.evaluate(() => ['s0', 's1'].map((id) => document.getElementById(id).className));
  await page.evaluate(() => window.jQuery('#show').carousel('next'));
  assert.deepEqual(await classes(), ['item active left', 'item next left']);
  await page.waitForFunction(() => document.getElementById('s1').className === 'item active');
  assert.deepEqual(await classes(), ['item', 'item active']);
});

const spied = `<ul class="nav" id="menu">${['one', 'two', 'three'].map((id) => `<li class="nav-item"><a class="nav-link" href="#${id}">${id}</a></li>`).join('')}</ul>`;
const sections = ['one', 'two', 'three'].map((id) => `<div id="${id}" style="height:900px">${id}</div>`).join('');
for (const [variant, attributes, marked] of [
  ['BootstrapV3', 'data-spy="scroll" data-target="#side"', 'li.active'],
  ['BootstrapV5', 'data-bs-spy="scroll" data-bs-target="#side"', 'a.active'],
])
  test(`scrollspy marks the entry of the section in view (${variant})`, async (t) => {
    const { page, errors } = await open(
      t,
      variant,
      `<div id="side" style="position:fixed;right:0">${spied}</div><div id="area" ${attributes} style="height:400px;overflow-y:auto;position:relative">${sections}</div>`,
    );
    const marks = (text) =>
      page.waitForFunction(
        ([selector, wanted]) =>
          [...document.querySelectorAll(selector)].map((node) => node.textContent).join() === wanted,
        [marked, text],
      );
    await marks('one');
    await page.evaluate(() => (document.getElementById('area').scrollTop = 1000));
    await marks('two');
    assert.deepEqual(errors, []);
  });

test('affix gives an element the class of its place on a Bootstrap 3 page', async (t) => {
  const { page } = await open(
    t,
    'BootstrapV3',
    '<div id="bar" data-spy="affix" data-offset-top="100" data-offset-bottom="690">Bar</div><div style="height:3000px"></div>',
    { styles: '.affix{position:fixed;top:0}' },
  );
  const has = async (name) => {
    await page.waitForFunction((value) => document.getElementById('bar').className.trim() === value, name);
    assert.equal((await page.locator('#bar').getAttribute('class')).trim(), name);
  };
  await has('affix-top');
  await page.evaluate(() => window.scrollTo(0, 500));
  await has('affix');
  await page.evaluate(() => window.scrollTo(0, 5000));
  await has('affix-bottom');
});

test('opening one part of an accordion closes the other', async (t) => {
  const three = (name) =>
    `<div class="panel"><a id="to-${name}" data-toggle="collapse" data-parent="#all" href="#${name}">${name}</a><div id="${name}" class="collapse">${name}</div></div>`;
  const five = (name) =>
    `<div><button id="to-${name}" data-bs-toggle="collapse" data-bs-target="#${name}">${name}</button><div id="${name}" class="collapse" data-bs-parent="#all">${name}</div></div>`;
  for (const [variant, part, shown] of [
    ['BootstrapV3', three, 'in'],
    ['BootstrapV5', five, 'show'],
  ]) {
    const { page } = await open(t, variant, `<div id="all">${part('first')}${part('other')}</div>`, {
      styles: `.collapse:not(.${shown}){display:none}`,
    });
    const openParts = () =>
      page.evaluate((name) => [...document.querySelectorAll(`.collapse.${name}`)].map((node) => node.id), shown);
    await page.locator('#to-first').click();
    assert.deepEqual(await openParts(), ['first'], variant);
    await page.locator('#to-other').click();
    assert.deepEqual(await openParts(), ['other'], variant);
  }
});

const DIALOG =
  '<div class="modal" id="box" tabindex="-1"><div class="modal-dialog"><div class="modal-content">Box <button type="button" id="old" data-dismiss="modal">Old</button><button type="button" id="new" data-bs-dismiss="modal">New</button></div></div></div>';
test('a script opens a modal by the bootstrap global and hears its events without jQuery', async (t) => {
  const { page, errors } = await open(t, 'BootstrapV5', DIALOG, {
    styles: '.modal{display:none}',
    start: `window.heard = []; for (const name of ['show', 'shown', 'hide', 'hidden']) document.addEventListener(name + '.bs.modal', (event) => heard.push(name + ' ' + event.target.id));`,
  });
  const result = await page.evaluate(() => {
    const { Modal } = window.bootstrap;
    const box = document.getElementById('box');
    const before = Modal.getInstance(box);
    const modal = new Modal('#box', { backdrop: 'static' });
    const prepared = box.classList.contains('show');
    modal.show();
    return [before, prepared, box.className, Modal.getInstance(box) === modal, modal._config.backdrop];
  });
  assert.deepEqual(result, [null, false, 'modal show', true, 'static']);
  // The Bootstrap 3 attribute does nothing here.
  await page.locator('#old').click();
  assert.equal(await page.locator('#box').isVisible(), true);
  await page.locator('#new').click();
  assert.equal(await page.locator('#box').isVisible(), false);
  assert.deepEqual(await page.evaluate(() => window.heard), ['show box', 'shown box', 'hide box', 'hidden box']);
  const disposed = await page.evaluate(() => {
    const { Modal } = window.bootstrap;
    Modal.getInstance('#box').dispose();
    return Modal.getInstance('#box');
  });
  assert.equal(disposed, null);
  assert.deepEqual(errors, []);
});

// @test-kind contract: a Bootstrap 5 wrapper and its jQuery plugin represent one component, whichever API disposes it
test('disposing through jQuery releases the Bootstrap 5 instance and its options', async (t) => {
  const { page, errors } = await open(t, 'BootstrapV5', DIALOG + '<button id="tip" title="Hint">Tip</button>');
  const facts = await page.evaluate(() => {
    const { Modal, Tooltip } = window.bootstrap;
    const $ = window.jQuery;
    const modal = new Modal('#box', { keyboard: false });
    $('#box').modal('dispose');
    const released = Modal.getInstance('#box') === null;
    const next = Modal.getOrCreateInstance('#box', { keyboard: true });
    const tip = new Tooltip('#tip', { trigger: 'manual' });
    tip.show();
    $('#tip').tooltip('dispose');
    const removed = Tooltip.getInstance('#tip') === null;
    const replacement = Tooltip.getOrCreateInstance('#tip', { trigger: 'click' });
    return [
      released,
      next !== modal,
      next._config?.keyboard,
      removed,
      replacement !== tip,
      replacement._config?.trigger,
    ];
  });
  assert.deepEqual(facts, [true, true, true, true, true, 'click']);
  assert.deepEqual(errors, []);
});

test('a listener of the page can keep a modal shut', async (t) => {
  const { page } = await open(t, 'BootstrapV5', DIALOG, { styles: '.modal{display:none}' });
  const shown = await page.evaluate(() => {
    const box = document.getElementById('box');
    box.addEventListener('show.bs.modal', (event) => event.preventDefault());
    window.bootstrap.Modal.getOrCreateInstance(box).show();
    return box.classList.contains('show');
  });
  assert.equal(shown, false);
});

test('a jQuery call without a command only prepares a modal on a Bootstrap 5 page, and an unknown one fails', async (t) => {
  const { page } = await open(t, 'BootstrapV5', DIALOG, { styles: '.modal{display:none}' });
  const facts = await page.evaluate(() => {
    const $box = window.jQuery('#box').modal();
    const prepared = $box.hasClass('show');
    let message = '';
    try {
      $box.modal('open');
    } catch (error) {
      message = `${error.name}: ${error.message}`;
    }
    return [prepared, $box.modal('show').hasClass('show'), message];
  });
  assert.deepEqual(facts, [false, true, 'TypeError: No method named "open"']);
});

test('data-toggle menus, modals and buttons do nothing on a Bootstrap 5 page', async (t) => {
  const { page } = await open(
    t,
    'BootstrapV5',
    `<div class="dropdown"><button id="menu" data-toggle="dropdown">Menu</button><ul class="dropdown-menu"><li>Entry</li></ul></div><button id="open" data-toggle="modal" data-target="#box">Open</button><button id="press" class="btn" data-toggle="button">Press</button><div class="alert">Note <button id="close" data-dismiss="alert">x</button></div>${DIALOG}`,
    { styles: '.modal{display:none}' },
  );
  for (const id of ['menu', 'open', 'press', 'close']) await page.locator(`#${id}`).click();
  const facts = await page.evaluate(() => [
    document.querySelectorAll('.show, .open, .in, .active').length,
    document.querySelectorAll('.alert').length,
  ]);
  assert.deepEqual(facts, [0, 1]);
});

test('an offcanvas panel opens from its button, holds a backdrop and closes by Escape', async (t) => {
  const { page, errors } = await open(
    t,
    'BootstrapV5',
    '<button id="go" data-bs-toggle="offcanvas" data-bs-target="#side">Go</button><div id="side" class="offcanvas offcanvas-start" tabindex="-1">Side <button id="shut" data-bs-dismiss="offcanvas">Shut</button></div>',
    {
      styles:
        '.offcanvas{position:fixed;visibility:hidden;left:0;top:0;width:200px;height:300px}.offcanvas.show,.offcanvas.showing{visibility:visible}',
    },
  );
  const facts = () =>
    page.evaluate(() => {
      const side = document.getElementById('side');
      return [
        side.classList.contains('show'),
        side.getAttribute('role'),
        document.querySelectorAll('.offcanvas-backdrop.show').length,
        document.body.style.overflow,
      ];
    });
  await page.locator('#go').click();
  assert.deepEqual(await facts(), [true, 'dialog', 1, 'hidden']);
  await page.keyboard.press('Escape');
  assert.deepEqual(await facts(), [false, null, 0, '']);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'go');
  await page.evaluate(() => window.bootstrap.Offcanvas.getInstance('#side').show());
  await page.locator('#shut').click();
  assert.deepEqual(await facts(), [false, null, 0, '']);
  assert.deepEqual(errors, []);
});

test('a toast shows and hides itself after its delay', async (t) => {
  const { page } = await open(t, 'BootstrapV5', '<div id="note" class="toast" data-bs-delay="30">Note</div>', {
    start: `window.heard = []; for (const name of ['shown', 'hidden']) document.addEventListener(name + '.bs.toast', () => heard.push(name));`,
  });
  const shown = await page.evaluate(() => {
    const toast = window.bootstrap.Toast.getOrCreateInstance('#note');
    toast.show();
    return [toast.isShown(), document.getElementById('note').className];
  });
  assert.deepEqual(shown, [true, 'toast fade show']);
  await page.waitForFunction(() => window.heard.join() === 'shown,hidden');
  assert.equal(await page.evaluate(() => document.getElementById('note').className), 'toast fade hide');
});

test('a tooltip class takes options and new texts', async (t) => {
  const { page } = await open(t, 'BootstrapV5', '<button id="tip" title="First">Tip</button>');
  const texts = await page.evaluate(() => {
    const button = document.getElementById('tip');
    const tip = new window.bootstrap.Tooltip(button, { customClass: 'mine', trigger: 'manual', animation: false });
    const read = () => document.querySelector('.tooltip.mine .tooltip-inner')?.textContent ?? null;
    tip.show();
    const first = read();
    tip.setContent({ '.tooltip-inner': 'Second' });
    const second = read();
    tip.dispose();
    return [first, second, read(), window.bootstrap.Tooltip.getInstance(button)];
  });
  assert.deepEqual(texts, ['First', 'Second', null, null]);
});

for (const variant of VARIANTS)
  test(`the cookie, the pager and the log wrapper of the page scripts (${variant})`, async (t) => {
    const { page, errors } = await open(t, variant, '<div id="pager"></div><div id="single"></div>');
    const facts = await page.evaluate(() => {
      const $ = window.jQuery;
      const cookies = [$.cookie('a b')];
      $.cookie('a b', 'x;y', { path: '/', expires: 1 });
      cookies.push($.cookie('a b'), $.cookie('a b', { raw: true }));
      $.cookie('a b', null, { path: '/' });
      cookies.push($.cookie('a b'));
      window.asked = [];
      $('#single').pagination({ total_pages: 1 });
      $('#pager').pagination({ total_pages: 20, current_page: 10, callback: (_, number) => window.asked.push(number) });
      const list = [];
      for (const key in ['only']) list.push(key);
      return {
        cookies,
        single: $('#single').html(),
        log: [
          window.ClientLogWrapper.getLogger() === window.clientLogWrapper,
          window.clientLogWrapper.traceError('text', 'part'),
          window.Helper.isTelemetryEnabled(),
        ],
        first: [[3, 4].first(), [3, 4].first((value) => value > 3), [].first(), list],
      };
    });
    assert.deepEqual(facts, {
      cookies: [null, 'x;y', 'x%3By', null],
      single: '',
      log: [true, undefined, false],
      first: [3, 4, null, ['0', 'first']],
    });
    const pager = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('#pager .jquery-bootstrap-pagination > ul.pagination > li')].map(
          (item) => item.textContent + (item.classList.contains('active') ? '*' : ''),
        ),
      );
    assert.equal((await pager()).join(' '), '< 1 .. 6 7 8 9 10* 11 12 13 14 .. 20 >');
    await page.locator('#pager a', { hasText: '11' }).click();
    assert.deepEqual([await page.evaluate(() => window.asked), (await pager()).includes('11*')], [[11], true]);
    const v5 = variant === 'BootstrapV5';
    assert.equal((await page.locator('#pager li.page-item > a.page-link').count()) > 0, v5);
    assert.deepEqual(errors, []);
  });

test('the form plugin sends the fields of a form without leaving the page', async (t) => {
  const form = `<form id="f" action="/save" method="post"><input name="text" value="a b"><input type="hidden" name="key" value="k"><input type="checkbox" name="off" value="1"><input type="checkbox" name="yes" value="1" checked><select name="many" multiple><option selected>1</option><option selected>2</option></select><input name="gone" value="x" disabled><button type="submit" id="go" name="act" value="go">Go</button><button type="submit" name="other" value="o">Other</button></form>`;
  const { page, errors, received } = await open(t, 'BootstrapV3', form, {
    start: `window.done = []; $('#f').ajaxForm({ data: { extra: 'e' }, beforeSubmit: (fields) => { done.push(fields.map(({ name }) => name).join()); }, success: (text, status, request, $form) => done.push([text, status, $form.attr('id')].join()) });`,
    answers: { '/save': 'kept' },
  });
  assert.equal(await page.evaluate(() => window.jQuery('#f').formSerialize()), 'text=a%20b&key=k&yes=1&many=1&many=2');
  await page.locator('#go').click();
  await page.waitForFunction(() => window.done.length === 2);
  assert.deepEqual(await page.evaluate(() => window.done), ['text,key,yes,many,many,act', 'kept,success,f']);
  assert.deepEqual(
    received.map(({ method, url, body }) => [method, url, body]),
    [['POST', '/save', 'text=a+b&key=k&yes=1&many=1&many=2&act=go&extra=e']],
  );
  const cleared = await page.evaluate(() => {
    const $form = window.jQuery('#f');
    $form.clearForm();
    const values = [
      $form.find('[name=text]').val(),
      $form.find('[name=key]').val(),
      $form.find('[name=yes]')[0].checked,
    ];
    $form.resetForm();
    return [...values, $form.find('[name=text]').fieldValue()];
  });
  assert.deepEqual(cleared, ['', 'k', false, ['a b']]);
  assert.deepEqual(errors, []);
});

// @test-kind contract: the form plugin updates an existing result element for a selector, a DOM node or a jQuery object.
test('form submissions resolve their target on the page and preserve callback context', async (t) => {
  const { page, errors } = await open(
    t,
    'BootstrapV3',
    '<form id="form" action="/save"></form><div id="result"></div>',
    {
      answers: { '/save': '<strong>Saved</strong>' },
    },
  );
  const targets = await page.evaluate(async () => {
    const $ = window.jQuery;
    const calls = [];
    for (const target of ['#result', document.querySelector('#result'), $('#result')]) {
      await new Promise((resolve) => {
        $('#form').ajaxSubmit({
          target,
          success() {
            calls.push([this.id, this.querySelector('strong')?.textContent]);
          },
          complete: resolve,
        });
      });
    }
    return calls;
  });
  assert.deepEqual(
    targets,
    Array.from({ length: 3 }, () => ['result', 'Saved']),
  );
  assert.deepEqual(errors, []);
});

test('a form with a file is sent as multipart content', async (t) => {
  const { page, received } = await open(
    t,
    'BootstrapV5',
    '<form id="f" action="/up" method="post"><input name="text" value="a"><input type="file" name="file"></form>',
  );
  await page
    .locator('[type=file]')
    .setInputFiles({ name: 'n.txt', mimeType: 'text/plain', buffer: Buffer.from('file') });
  await page.evaluate(
    () => new Promise((resolve) => window.jQuery('#f').ajaxSubmit({ data: { more: 'm' }, complete: () => resolve() })),
  );
  const [{ type, body }] = received;
  assert.match(type, /^multipart\/form-data; boundary=/);
  for (const part of [/name="text"\r\n\r\na\r\n/, /name="file"; filename="n\.txt"/, /name="more"\r\n\r\nm\r\n/])
    assert.match(body, part);
});

test('the date calls of the page scripts', async (t) => {
  const { page, errors } = await open(t, 'BootstrapV3', '');
  const facts = await page.evaluate(() => {
    const day = (text) => Date.parse(text);
    const text = (date) => date && date.toString('yyyy-MM-dd HH:mm:ss');
    const base = () => new Date(2024, 0, 31, 13, 5, 9);
    const today = Date.today();
    return {
      format: ['d', 'D', 't', 's', 'ddd d MMM yy', 'dS h:mm tt'].map((format) => base().toString(format)),
      plain: base().toString() === base()._toString(),
      add: [base().addMonths(1), base().addYears(1), base().add({ days: 1, hours: 2 }), base().addWeeks(-1)].map(text),
      set: [base().set({ month: 1, day: 3, hour: 0 }), base().moveToFirstDayOfMonth(), base().clearTime()].map(text),
      fluent: [base().next().friday(), base().last().month(), base().first().monday(), base().next().april()].map(text),
      is: [base().is().wednesday(), base().is().january(), base().is().weekday(), base().isBefore(new Date())],
      week: [base().getWeek(), new Date(2021, 0, 3).getISOWeek(), base().getOrdinalNumber()],
      names: [Date.getMonthNumberFromName('Mar'), Date.getDayNumberFromName('fr'), Date.isLeapYear(2100)],
      compare: [Date.compare(base(), today), Date.equals(base(), base()), base().between(base(), today)],
      exact: [
        Date.parseExact('05.03.2024', 'dd.MM.yyyy'),
        Date.parseExact('2024-03-05 2:07 PM', ['d/M/yyyy', 'yyyy-MM-dd h:mm tt']),
        Date.parseExact('31.02.2024', 'dd.MM.yyyy'),
        Date.parseExact('x', 'd'),
      ].map(text),
      words: [
        day('today') - today,
        text(day('tomorrow')) === text(Date.today().addDays(1)),
        text(day('5:30 pm')) === text(Date.today().set({ hour: 17, minute: 30 })),
        text(day('0:00')) === text(today),
        text(day('monday')) === text(Date.monday()),
        day('no date'),
      ],
      culture: [Date.CultureInfo.name, Date.CultureInfo.formatPatterns.shortDate],
    };
  });
  assert.deepEqual(facts, {
    format: [
      '1/31/2024',
      'Wednesday, January 31, 2024',
      '1:05 PM',
      '2024-01-31T13:05:09',
      'Wed 31 Jan 24',
      '31st 1:05 PM',
    ],
    plain: true,
    add: ['2024-02-29 13:05:09', '2025-01-31 13:05:09', '2024-02-01 15:05:09', '2024-01-24 13:05:09'],
    set: ['2024-02-03 00:05:09', '2024-01-01 13:05:09', '2024-01-31 00:00:00'],
    fluent: ['2024-02-02 13:05:09', '2023-12-31 13:05:09', '2024-01-01 13:05:09', '2024-04-30 13:05:09'],
    is: [true, true, true, true],
    week: [5, '53', 31],
    names: [2, 5, false],
    compare: [-1, true, true],
    exact: ['2024-03-05 00:00:00', '2024-03-05 14:07:00', null, null],
    words: [0, true, true, true, true, null],
    culture: ['en-US', 'M/d/yyyy'],
  });
  assert.deepEqual(errors, []);
});

test('the general rules of the control, icon and notice stylesheets reach the markup of a page', async (t) => {
  const { page } = await open(
    t,
    'BootstrapV5',
    '<span class="flexbox" id="flex"><b>a</b></span><div class="checkbox-row" id="tick">b</div><i class="fa fa-stack-2x" id="stack"></i><i class="fa fa-rotate-90" id="turn"></i><div class="private-mode-banner" id="banner"><div class="private-mode-text">c</div></div><div id="close">d</div>',
  );
  for (const name of ['platform-pcf-style', 'platform-icons', 'platform-private-mode', 'platform-chrome-utilities'])
    await page.addStyleTag({ content: await library(`${name}.css`) });
  const facts = await page.evaluate(() => {
    const style = (id) => getComputedStyle(document.getElementById(id));
    return [
      style('flex').display,
      style('tick').width,
      style('stack').position,
      style('turn').transform === 'none',
      style('banner').backgroundColor,
      style('close').position,
    ];
  });
  assert.deepEqual(facts, ['flex', '42px', 'absolute', false, 'rgb(34, 32, 67)', 'absolute']);
});

test('every icon of a Bootstrap 3 page has its character in the Bootstrap 3 font', async (t) => {
  const { page } = await open(
    t,
    'BootstrapV3',
    ['music', 'play', 'camera', 'volume-up'].map((name) => `<i class="fa fa-${name}"></i>`).join(''),
  );
  await page.addStyleTag({ content: await library('platform-icons-bootstrap3.css') });
  const drawn = await page.evaluate(() =>
    [...document.querySelectorAll('.fa')].map((icon) =>
      getComputedStyle(icon, '::before').content.codePointAt(1).toString(16),
    ),
  );
  assert.deepEqual(drawn, ['e002', 'e072', 'e046', 'e038']);
});

const BOTH = `<div class="modal" id="box" tabindex="-1"><div class="modal-dialog"><button type="button" id="shut" data-dismiss="modal" data-bs-dismiss="modal">Shut</button></div></div>
<button id="open" data-toggle="modal" data-bs-toggle="modal" data-target="#box" data-bs-target="#box">Open</button>
<div class="dropdown" id="holder"><button id="menu" data-toggle="dropdown" data-bs-toggle="dropdown">Menu</button><ul class="dropdown-menu"><li>Entry</li></ul></div>
<ul class="nav"><li class="active" id="item-a"><a id="tab-a" href="#pane-a" data-toggle="tab" data-bs-toggle="tab">A</a></li><li id="item-b"><a id="tab-b" href="#pane-b" data-toggle="tab" data-bs-toggle="tab">B</a></li></ul><div id="pane-a">A</div><div id="pane-b">B</div>
<button id="more" data-toggle="collapse" data-bs-toggle="collapse" data-target="#part" data-bs-target="#part">More</button><div id="part" class="collapse">Part</div>
<div class="alert">Note <button id="close" data-dismiss="alert" data-bs-dismiss="alert">x</button></div>`;
for (const variant of VARIANTS)
  test(`markup with the attributes of both versions works once, as the Bootstrap of the site does (${variant})`, async (t) => {
    const v5 = variant === 'BootstrapV5';
    const { page, errors } = await open(t, variant, BOTH, {
      styles: '.modal{display:none}',
      start: `window.heard = []; $(document).on('show.bs.modal hide.bs.modal show.bs.dropdown hide.bs.dropdown show.bs.tab show.bs.collapse hide.bs.collapse close.bs.alert', (event) => heard.push(event.type + '.' + event.namespace.replace('bs.', '').replace('.bs', '')));`,
    });
    const heard = () => page.evaluate(() => window.heard.splice(0).map((name) => name.split('.')[0]));
    const has = (id, name) =>
      page.evaluate(([key, value]) => document.getElementById(key).classList.contains(value), [id, name]);
    for (let round = 0; round < 2; round++) {
      await page.locator('#open').click();
      assert.equal(await page.locator('#box').isVisible(), true);
      await page.locator('#shut').click();
      assert.equal(await page.locator('#box').isVisible(), false);
      assert.deepEqual(await heard(), ['show', 'hide']);
    }
    await page.locator('#menu').click();
    assert.deepEqual([await has('holder', 'open'), await has('menu', 'show')], [!v5, v5]);
    await page.locator('#menu').click();
    assert.deepEqual([await has('holder', 'open'), await has('menu', 'show')], [false, false]);
    assert.deepEqual(await heard(), ['show', 'hide']);
    await page.locator('#tab-b').click();
    assert.deepEqual([await has('item-b', 'active'), await has('tab-b', 'active')], [!v5, v5]);
    assert.deepEqual(await heard(), ['show']);
    await page.locator('#more').click();
    assert.equal(await has('part', v5 ? 'show' : 'in'), true);
    await page.locator('#more').click();
    assert.equal(await has('part', v5 ? 'show' : 'in'), false);
    assert.deepEqual(await heard(), ['show', 'hide']);
    await page.locator('#close').click();
    assert.equal(await page.locator('.alert').count(), 0);
    assert.deepEqual(await heard(), ['close']);
    assert.deepEqual(errors, []);
  });

test('a Bootstrap 5 page takes targets and options from data-bs-* only', async (t) => {
  const { page } = await open(
    t,
    'BootstrapV5',
    `<button id="unaimed" data-bs-toggle="modal" data-target="#box">Unaimed</button><div id="wrong" class="modal">Wrong</div><button id="aimed" data-bs-toggle="modal" data-target="#wrong" data-bs-target="#box">Aimed</button>${DIALOG.replace('class="modal"', 'class="modal" data-backdrop="static" data-bs-keyboard="false"')}`,
    { styles: '.modal{display:none}' },
  );
  await page.locator('#unaimed').click();
  assert.equal(await page.locator('.modal.show').count(), 0);
  await page.locator('#aimed').click();
  const facts = await page.evaluate(() => {
    const { backdrop, keyboard } = window.bootstrap.Modal.getInstance('#box')._config;
    return [[...document.querySelectorAll('.modal.show')].map(({ id }) => id), backdrop, keyboard];
  });
  assert.deepEqual(facts, [['box'], true, false]);
});
