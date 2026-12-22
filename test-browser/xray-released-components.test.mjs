// @test-kind contract: with X-ray off the page's removed components and frames are freed, designed by Paqvilo and measured in a real browser
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createFixture } from '../test/fixture.mjs';
import { overlayPanel } from './helpers/overlay-panel.mjs';
import { listenOwnedServer } from './helpers/owned-server.mjs';

const COMPONENT = `window.row = (owner) => { const host = owner.createElement('div'); host.attachShadow({ mode: 'open' }).innerHTML = '<p>row</p>'.repeat(40); return host; };`;

test('removed components with an open shadow root and removed frames holding one are not kept alive', async (t) => {
  const server = http.createServer((request, response) =>
    response
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        request.url === '/frame'
          ? `<!doctype html><script>${COMPONENT} document.documentElement.append(row(document));</script>`
          : `<!doctype html><title>Invented components</title><main></main><script>${COMPONENT} window.kept = [];</script>`,
      ),
  );
  const { origin, page, context } = await overlayPanel(t, createFixture(), () => listenOwnedServer(t, server));
  await page.goto(`${origin}/`);
  await page.locator('#paqvilo-panel .pill').waitFor();
  const cdp = await context.newCDPSession(page);
  const alive = async () => {
    for (let round = 0; round < 3; round++) await cdp.send('HeapProfiler.collectGarbage');
    return page.evaluate(() => window.kept.filter((reference) => reference.deref()).length);
  };
  await page.evaluate(async () => {
    const main = document.querySelector('main');
    const settle = () => new Promise((resolve) => setTimeout(resolve));
    for (let index = 0; index < 60; index++) {
      const host = window.row(document);
      window.kept.push(new WeakRef(host.shadowRoot));
      main.append(host);
      // One in three goes in the task that added it; another is moved first.
      if (index % 3) await settle();
      if (index % 3 === 2) document.body.append(host);
      host.remove();
      await settle();
    }
  });
  assert.equal(await alive(), 0, 'removed components');
  await page.evaluate(async () => {
    window.kept.length = 0;
    for (let index = 0; index < 5; index++) {
      const frame = document.createElement('iframe');
      frame.src = '/frame';
      const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
      document.body.append(frame);
      await loaded;
      await new Promise((resolve) => setTimeout(resolve, 20));
      window.kept.push(new WeakRef(frame.contentDocument.querySelector('div').shadowRoot));
      frame.remove();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  assert.equal(await alive(), 0, 'components of removed frames');
  // A component that stays, or is built before it is inserted, is still found by X-ray.
  await page.evaluate(() => {
    const host = window.row(document);
    document.querySelector('main').append(document.createElement('b'));
    document.querySelector('main b').remove();
    document.querySelector('main').append(host);
    host.id = 'staying';
  });
  await page.keyboard.press('Alt+Shift+KeyX');
  const text = await page.locator('#staying p').first().boundingBox();
  await page.mouse.click(text.x + 5, text.y + text.height / 2);
  await page.waitForFunction(
    () => document.getElementById('paqvilo-xray').__px.selectedNode()?.getRootNode().host?.id === 'staying',
  );
});
