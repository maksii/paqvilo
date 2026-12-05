// @test-kind observation: hosted Bootstrap 3 read-only basic form captured 2026-12-05: the empty read-only box's muted dash is absolutely positioned and sits where the site stylesheet's non-important "left" rule puts it (14px into the box), so the platform dash carries no inline left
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

test('an authored left rule positions the empty read-only dash', async (t) => {
  const page = await browser.newPage();
  ownedFixture(t).add(() => page.context().close());
  await page.route('http://127.0.0.1:11112/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html><head><style>.crmEntityFormView .control .text-muted { left: 14px; }</style></head><body><div class="crmEntityFormView"><div class="control"><input id="title" type="text" readonly="readonly"></div></div><script src="/app.js"></script></body></html>',
      });
    if (url.pathname === '/app.js')
      return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: compat });
    return route.fulfill({ status: 404, body: '' });
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:11112/');
  await page.waitForFunction(() => document.getElementById('title').nextElementSibling?.textContent === '—');
  assert.deepEqual(
    await page.locator('#title').evaluate((box) => {
      const style = getComputedStyle(box.nextElementSibling);
      return { position: style.position, left: style.left, inline: box.nextElementSibling.style.left };
    }),
    { position: 'absolute', left: '14px', inline: '' },
  );
  assert.deepEqual(errors, []);
});
