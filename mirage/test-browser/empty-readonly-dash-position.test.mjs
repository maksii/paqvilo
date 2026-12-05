// @test-kind observation: read-only basic forms captured 2026-12-05 on two hosted sites. Bootstrap 3 site: the empty read-only box's muted dash is absolutely positioned without an inline left and sits where the site stylesheet's non-important "left" rule puts it (14px into the box). Bootstrap 5 site (platform BootstrapV5 bundles): the dash is style="position: absolute; top: 4px; left: 1px;" with a computed left of 1px. The page's Bootstrap generation is the platform bundle's, so a Bootstrap 3 site page that loads its own Bootstrap 5 bundle keeps the Bootstrap 3 dash.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';

const compat = await fs.readFile(new URL('../lib/platform-app-compat.js', import.meta.url), 'utf8');
let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

// The platform app bundle of each build, and a Bootstrap 5 bundle an authored template loads itself.
const BOOTSTRAP3_APP = '/resource/powerappsportal/dist/app.bundle-0.js';
const BOOTSTRAP5_APP = '/resource/powerappsportal/dist/app.BootstrapV5.bundle-0.js';
const AUTHORED_BOOTSTRAP5 = '/cdn/bootstrap@5.2.0/dist/js/bootstrap.bundle.min.js';

async function dash(t, scripts) {
  const page = await browser.newPage();
  ownedFixture(t).add(() => page.context().close());
  await page.route('http://127.0.0.1:11112/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><style>.crmEntityFormView .control .text-muted { left: 14px; }</style></head><body><div class="crmEntityFormView"><div class="control"><input id="title" type="text" readonly="readonly"></div></div>${scripts.map((src) => `<script src="${src}"></script>`).join('')}</body></html>`,
      });
    if (url.pathname === BOOTSTRAP3_APP || url.pathname === BOOTSTRAP5_APP)
      return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: compat });
    if (url.pathname === AUTHORED_BOOTSTRAP5)
      return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: 'window.bootstrap = {};' });
    return route.fulfill({ status: 404, body: '' });
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:11112/');
  await page.waitForFunction(() => document.getElementById('title').nextElementSibling?.textContent === '—');
  const result = await page.locator('#title').evaluate((box) => {
    const style = getComputedStyle(box.nextElementSibling);
    return {
      position: style.position,
      left: style.left,
      inline: box.nextElementSibling.style.left,
      style: box.nextElementSibling.getAttribute('style'),
    };
  });
  assert.deepEqual(errors, []);
  return result;
}

test('an authored left rule positions the empty read-only dash on a Bootstrap 3 site page', async (t) => {
  assert.deepEqual(await dash(t, [BOOTSTRAP3_APP]), {
    position: 'absolute',
    left: '14px',
    inline: '',
    style: 'position: absolute; top: 4px;',
  });
});

test('the empty read-only dash carries an inline left of 1px on a Bootstrap 5 site page', async (t) => {
  assert.deepEqual(await dash(t, [BOOTSTRAP5_APP]), {
    position: 'absolute',
    left: '1px',
    inline: '1px',
    style: 'position: absolute; top: 4px; left: 1px;',
  });
});

test('a Bootstrap 3 site page that loads its own Bootstrap 5 bundle keeps the Bootstrap 3 dash', async (t) => {
  assert.deepEqual(await dash(t, [AUTHORED_BOOTSTRAP5, BOOTSTRAP3_APP]), {
    position: 'absolute',
    left: '14px',
    inline: '',
    style: 'position: absolute; top: 4px;',
  });
});
