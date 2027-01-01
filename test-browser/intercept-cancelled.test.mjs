// @test-kind contract: interception gives up the requests a real browser reports cancelled and keeps overlaying what the pages after them ask for, designed by Paqvilo and exercised on invented loopback origins
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { OverlaySession } from '../lense/session.mjs';
import { interceptOrigin } from '../lense/intercept.mjs';
import { createFixture, SITE } from '../test/fixture.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { loopbackServers } from './support/loopback-servers.mjs';

const PAGE_JS = 'web-pages/home/content-pages/Home.en-US.webpage.custom_javascript.js';
const PAGE_CSS = 'web-pages/home/content-pages/Home.en-US.webpage.custom_css.css';
const APP = 'web-files/app.js';
const HTML = { 'content-type': 'text/html; charset=utf-8' };
const SCRIPT = { 'content-type': 'text/javascript' };
// How long a step the test asserts may take. Each one normally takes milliseconds.
const STEP_MS = 30_000;
// No page asks for a favicon of its own accord.
const ICON = '<link rel="icon" href="data:,">';

/** `promise`, or a failure that names the step when it does not settle. */
async function step(promise, what) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not happen within ${STEP_MS} ms`)), STEP_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** One promise per name, settled by whichever side names it first. */
function gates() {
  const all = new Map();
  const of = (name) => {
    if (!all.has(name)) all.set(name, Promise.withResolvers());
    return all.get(name);
  };
  return { open: (name) => of(name).resolve(), opened: (name) => of(name).promise };
}

test('real browser: after an aborted fetch, a removed frame and a document of another origin, the next portal page is overlaid and nothing is left pending', async (t) => {
  const owner = ownedFixture(t);
  const serve = loopbackServers(owner);

  const fx = createFixture();
  owner.add(() => fx.cleanup());
  fx.write(PAGE_JS, 'window.inlineValue = "portal";\n');
  fx.write(PAGE_CSS, '.hero { color: rgb(100, 0, 0); }\n');
  fx.write(APP, 'window.webFile = "portal";\n');
  fx.commit();
  const home = `<!doctype html><html><head>${ICON}<title>Home</title><style>${fx.read(PAGE_CSS)}</style><script>${fx.read(PAGE_JS)}</script><script src="/scripts/app.js"></script></head><body><p class="hero">Home</p><script>fetch('/data/part').then(() => { window.fetched = true; });</script></body></html>`;
  // The page before. It ends each request only once the portal has received it: the portal answers `/gate/<name>` then.
  const before = `<!doctype html><html><head>${ICON}<title>Before</title></head><body><iframe id="inner" src="/frame"></iframe><script>
    const control = new AbortController();
    fetch('/slow/aborted', { signal: control.signal }).catch(() => {});
    fetch('/gate/aborted').then(() => control.abort());
    fetch('/gate/in-frame').then(() => document.getElementById('inner').remove());
  </script></body></html>`;
  const frame = `<!doctype html>${ICON}<title>Inner</title><script>fetch('/slow/in-frame').catch(() => {});</script>`;

  const received = gates();
  // What the portal still holds: a request it has not answered and the browser has not closed.
  const held = new Set();
  const closed = gates();
  const portal = await serve((request, response) => {
    request.resume();
    const { pathname } = new URL(request.url, 'http://portal');
    if (pathname.startsWith('/slow/')) {
      const name = pathname.slice('/slow/'.length);
      held.add(name);
      response.once('close', () => {
        held.delete(name);
        closed.open(name);
      });
      return received.open(name);
    }
    if (pathname.startsWith('/gate/'))
      return void received.opened(pathname.slice('/gate/'.length)).then(() => response.end('{}'));
    if (pathname === '/scripts/app.js') return response.writeHead(200, SCRIPT).end('window.webFile = "portal";');
    if (pathname === '/before') return response.writeHead(200, HTML).end(before);
    if (pathname === '/frame') return response.writeHead(200, HTML).end(frame);
    if (pathname === '/') return response.writeHead(200, HTML).end(home);
    return response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  // Another origin of the same site, so of the same browser process: its document asks the portal for a script at once.
  const elsewhere = await serve((_request, response) =>
    response
      .writeHead(200, HTML)
      .end(
        `<!doctype html><html><head>${ICON}<title>Elsewhere</title><link rel="preload" as="script" href="${portal}/scripts/app.js"><script src="${portal}/scripts/app.js"></script></head><body><img src="${portal}/pixel.png"></body></html>`,
      ),
  );

  fx.write(PAGE_JS, 'window.inlineValue = "local";\n');
  fx.write(PAGE_CSS, '.hero { color: rgb(0, 100, 0); }\n');
  fx.write(APP, 'window.webFile = "local";\n');
  const session = new OverlaySession({
    origin: portal,
    sourceDir: fx.dir,
    site: structuredClone(SITE),
    sourceMaps: false,
  });
  const channel = process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium');
  const browser = await chromium.launch({
    channel: channel === 'chromium' ? undefined : channel,
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync'],
  });
  owner.add(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  owner.add(session.observeRequests(context));
  // The paused requests whose handler has not finished, and a gate for each address when it has.
  const pending = new Set();
  const handled = gates();
  let idle = Promise.withResolvers();
  owner.add(
    await interceptOrigin(context, portal, async (route) => {
      const { pathname } = new URL(route.request().url());
      if (!pending.size) idle = Promise.withResolvers();
      pending.add(route);
      try {
        await session.route(route);
      } finally {
        pending.delete(route);
        handled.open(pathname);
        if (!pending.size) idle.resolve();
      }
    }),
  );

  await page.goto(`${portal}/before`);
  // The browser gives both requests up while the portal still holds them. Interception stops waiting for each.
  for (const name of ['aborted', 'in-frame']) {
    await step(closed.opened(name), `the browser closing its request for /slow/${name}`);
    await step(handled.opened(`/slow/${name}`), `the end of the wait for /slow/${name}`);
  }
  const listed = (path) => session.requestSummary(page).items.find((item) => item.url.endsWith(path));
  for (const path of ['/slow/aborted', '/slow/in-frame']) assert.equal(listed(path)?.reason, 'fetch-failed', path);
  await step(idle.promise, 'the last handler of the page before');

  await page.goto(`${elsewhere}/`);
  assert.equal(await page.evaluate(() => window.webFile), 'local', 'the script a document of another origin asks for');

  await page.goto(`${portal}/`);
  await step(
    page.waitForFunction(() => window.fetched),
    'the answer to the page fetch',
  );
  assert.deepEqual(
    await page.evaluate(() => ({
      script: window.webFile,
      inline: window.inlineValue,
      color: getComputedStyle(document.querySelector('.hero')).color,
    })),
    { script: 'local', inline: 'local', color: 'rgb(0, 100, 0)' },
  );
  await step(idle.promise, 'the last handler of the page');
  assert.equal(pending.size, 0, 'no paused request is left with its handler');
  assert.deepEqual([...held], [], 'the portal holds no request of the browser');
  assert.equal(listed('/slow/aborted'), undefined, 'the page before has no entries left');
});
