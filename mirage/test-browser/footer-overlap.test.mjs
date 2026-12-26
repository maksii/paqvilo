// @test-kind contract: a local page keeps the layout of its sources, and what its footer covers is a finding of Mirage
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { createSimulator } from '../server.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

const check = await fs.readFile(new URL('../lib/footer-overlap-check.js', import.meta.url), 'utf8');

/** The reports the check sends for a document of the given body, after the time of several checks. */
async function reportsOf(t, body, { width = 768, act = async () => {} } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 600 } });
  ownedFixture(t).add(() => page.close());
  await page.clock.install();
  await page.setContent(`<!doctype html><html><head><style>body{margin:0}</style></head><body>${body}</body></html>`);
  await page.evaluate(() => {
    window.__portalSimulation = { postbackToken: 'invented' };
    window.sent = [];
    navigator.sendBeacon = (route, blob) => Boolean(window.sent.push(blob.text().then(JSON.parse)));
  });
  const before = await page.content();
  await page.addScriptTag({ content: check });
  await page.evaluate(() => document.querySelector('script').remove());
  await page.clock.runFor(3000);
  assert.equal(await page.content(), before, 'the check changes nothing on the page');
  await act(page);
  await page.clock.runFor(3000);
  return page.evaluate(() => Promise.all(window.sent));
}
const covered = (reports) => reports.flatMap(({ items }) => items.map(({ selector }) => selector));

const footer = (style) =>
  `<footer style="left:0;right:0;bottom:0;height:120px;background:#ddd;${style}">Contoso</footer>`;
const wrap = (content, style = 'position:absolute') =>
  `<div style="position:relative">${content}${footer(style)}</div>`;

test('a covered control and covered text below the visible part are named with the amount and the width', async (t) => {
  const [report, ...others] = await reportsOf(
    t,
    wrap('<div style="height:2000px">Orders</div><p class="terms">Terms</p><button id="send">Send</button>'),
  );
  assert.deepEqual(others, []);
  assert.equal(report.width, 768);
  assert.equal(report.__RequestVerificationToken, 'invented');
  assert.deepEqual(covered([report]), ['button#send', 'div > p.terms']);
  assert.equal(report.items[0].percent, 100);
  assert.ok(report.items[0].pixels > 10);
});

test('empty space, hidden and dialog content and content over the footer are no overlap', async (t) => {
  const reports = await reportsOf(
    t,
    wrap(
      `<p>Text</p><div style="height:200px"></div>
      <div style="position:absolute;bottom:20px">
        <a href="#" style="visibility:hidden">Hidden</a><a href="#" style="opacity:0">Clear</a>
        <a href="#" style="position:absolute;width:1px;height:1px;overflow:hidden">For a screen reader</a>
        <div role="dialog"><button>Close</button></div>
      </div>
      <button style="position:absolute;bottom:30px;z-index:3">Above</button>
      <div style="position:fixed;bottom:0"><button>Chat</button></div>`,
      'position:absolute;z-index:2',
    ),
  );
  assert.deepEqual(reports, []);
});

test('a z-index counts within its own stacking context only', async (t) => {
  const content = (style) =>
    `<div style="height:300px"></div><div style="${style}"><button id="inner" style="position:relative;z-index:99">Inner</button></div>`;
  const inside = await reportsOf(t, wrap(content('position:relative;z-index:1'), 'position:absolute;z-index:2'));
  assert.deepEqual(covered(inside), ['button#inner']);
  assert.deepEqual(await reportsOf(t, wrap(content(''), 'position:absolute;z-index:2')), []);
});

test('a fixed footer covers only what no scrolling brings out from under it', async (t) => {
  const rows = '<button class="row" style="display:block;height:50px">Row</button>'.repeat(40);
  const page = (room) => `<div>${rows}<a href="#" id="last">Last</a><div style="height:${room}px"></div></div>`;
  assert.deepEqual(await reportsOf(t, page(140) + footer('position:fixed')), []);
  const reports = await reportsOf(t, page(0) + footer('position:fixed'));
  assert.ok(covered(reports).includes('a#last'), JSON.stringify(reports));
  assert.equal(covered(reports).length, 3, 'rows further up can be scrolled into view');
});

test('an element is reported once for a page, also when the window is resized', async (t) => {
  const reports = await reportsOf(t, wrap('<div style="height:300px"></div><button id="send">Send</button>'), {
    width: 1200,
    act: async (page) => {
      for (const width of [768, 500, 900]) {
        await page.setViewportSize({ width, height: 600 });
        await page.clock.runFor(2000);
      }
    },
  });
  assert.deepEqual(
    reports.map(({ width, items }) => [width, items.length]),
    [[1200, 1]],
  );
});

async function portal(t, compat) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'footer-overlap-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  // The footer is higher in a narrow window than the room the page leaves for it.
  const styles =
    '.page{position:relative;padding-bottom:60px}.site-footer{position:absolute;bottom:0;left:0;right:0;height:60px;background:#ddd}@media(max-width:800px){.site-footer{height:160px}}';
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso\nadx_footerwebtemplateid: footer',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: main',
    'web-pages/bare/Bare.webpage.yml':
      'adx_webpageid: bare\nadx_name: Bare\nadx_parentpageid: home\nadx_partialurl: bare\nadx_pagetemplateid: bare',
    'page-templates/Main.pagetemplate.yml':
      'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: true',
    'page-templates/Bare.pagetemplate.yml':
      'adx_pagetemplateid: bare\nadx_name: Bare\nadx_webtemplateid: bare\nadx_usewebsiteheaderandfooter: false',
    'web-templates/main/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/main/Main.webtemplate.source.html': `<style>body{position:relative}main{padding-bottom:60px}${styles}</style><main><div style="height:900px">Orders</div><button type="button" id="send">Send order</button></main>`,
    'web-templates/bare/Bare.webtemplate.yml': 'adx_webtemplateid: bare\nadx_name: Bare',
    'web-templates/bare/Bare.webtemplate.source.html': `<!doctype html><html><head><title>Bare</title><style>${styles}</style></head><body><div class="page"><div style="height:900px">Orders</div><a href="/" id="help">Help</a><footer class="site-footer">Contoso</footer></div></body></html>`,
    'web-templates/footer/Footer.webtemplate.yml': 'adx_webtemplateid: footer\nadx_name: Footer',
    'web-templates/footer/Footer.webtemplate.source.html': '<footer class="site-footer">Contoso</footer>',
  };
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const app = await createSimulator({
    sourceDir: root,
    stateFile: path.join(root, 'state.json'),
    watch: false,
    ...(compat ? { compat } : {}),
  });
  ownedFixture(t).add(() => app.close());
  const findings = async () => {
    const { diagnostics } = await (await fetch(app.url + '/_sim/api/diagnostics')).json();
    return diagnostics.filter((entry) => entry.code === 'PAGE_FOOTER_OVERLAP');
  };
  /** Opens a page at its end and answers whether its footer covers the control. */
  const visit = async (address, control, width, settled) => {
    const page = await browser.newPage({ viewport: { width, height: 600 } });
    const requests = [];
    page.on('request', (request) => requests.push(new URL(request.url()).pathname));
    await page.goto(new URL(address, app.url).href);
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await settled(page, requests);
    const covers = await page.locator(control).evaluate((element) => {
      const { left, top, width: w, height: h } = element.getBoundingClientRect();
      return Boolean(document.elementFromPoint(left + w / 2, top + h / 2)?.closest('footer'));
    });
    await page.close();
    return covers;
  };
  return { visit, findings };
}
const reported = (page, requests) =>
  requests.includes('/__sim/footer-overlap')
    ? null
    : page.waitForRequest((request) => request.url().endsWith('/__sim/footer-overlap'));
/** The check of a page without overlap has nothing to wait for: the time of several checks passes instead. */
const quiet = (page) => page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 2000)));

test('the footer covers the same control as on the live page, and one finding per page and control counts the loads', async (t) => {
  const { visit, findings } = await portal(t);
  assert.equal(await visit('/', '#send', 768, reported), true);
  assert.equal(await visit('/', '#send', 768, reported), true);
  assert.equal(await visit('/bare/', '#help', 768, reported), true);
  let requests;
  assert.equal(
    await visit('/bare/', '#help', 1200, async (page, seen) => {
      requests = seen;
      await quiet(page);
    }),
    false,
  );
  assert.ok(!requests.includes('/__sim/footer-overlap'), 'a page without overlap reports nothing');
  const entries = await findings();
  assert.deepEqual(
    entries.map(({ path, selector, width, count }) => [path, selector, width, count]),
    [
      ['/', 'button#send', 768, 2],
      ['/bare/', 'a#help', 768, 1],
    ],
  );
  assert.match(entries[0].message, /footer\.site-footer covers button#send .* 768 pixels wide/);
});

test('compat.footerSpacing: true moves the footer instead, and false does neither', async (t) => {
  const repaired = await portal(t, { footerSpacing: true });
  const moved = (page) =>
    page.waitForFunction(() => getComputedStyle(document.querySelector('footer')).position === 'static');
  assert.equal(await repaired.visit('/', '#send', 768, moved), false);
  const off = await portal(t, { footerSpacing: false });
  assert.equal(await off.visit('/', '#send', 768, quiet), true);
  assert.deepEqual([await repaired.findings(), await off.findings()], [[], []]);
});
