// @test-kind security: exercise Prism's real document and workbench policies with an invented original WebView
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';
import { startPrism } from '../prism/server.mjs';
import { prismPaths } from '../prism/state.mjs';

async function startDaemon() {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    pid: process.pid,
    status: { runtime: 'fixture' },
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('Prism allows scripts only in the isolated original document and keeps the workbench policy intact', async (t) => {
  const owner = ownedFixture(t);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-document-'));
  owner.remove(() => removeFixtureDirectory(root));
  for (const file of ['live-controls.js', 'live-dialogs.js', 'live-controls.css'])
    await fs.writeFile(path.join(root, file), '');
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  owner.add(() => browser.close());
  const prism = await startPrism({
    paths: prismPaths({ state: root }),
    refract: { root, kitDirectory: root, hostStaged: true },
    directories: [root],
    startDaemon,
  });
  owner.add(prism.close);
  const page = await browser.newPage();
  await checkDocument(page, prism.url);
  await checkDocument(page, prism.url.replace('127.0.0.1', 'localhost'));
});

async function checkDocument(page, url) {
  await page.goto(url);
  await page.locator('#content .prism-page').waitFor();
  const response = page.waitForResponse((response) =>
    new URL(response.url()).pathname.startsWith('/api/prism/scripted-document/'),
  );
  await page.evaluate(async () => {
    const { prismHost, prismApi } = await import(new URL('/app/adapters/prism-host.mjs', location.origin).href);
    const { csrf } = await (await fetch('/api/prism/status')).json();
    const host = prismHost({ request: prismApi(csrf) });
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.src = await host.kit.scriptedDocumentUrl(`<!doctype html><body><script>
      document.body.textContent = globalThis.eval('2 + 3') + ' ' + self.origin;
    </script></body>`);
    await new Promise((resolve) => {
      frame.addEventListener('load', () => resolve(), { once: true });
      document.body.append(frame);
    });
  });
  assert.equal((await response).status(), 200);
  assert.equal(await page.frameLocator('iframe').locator('body').textContent(), '5 null');
  assert.equal(await page.evaluate(() => document.querySelector('iframe').contentDocument === null), true);
  assert.equal(
    await page.evaluate(() => {
      const script = document.createElement('script');
      script.textContent = "document.body.dataset.unexpected='ran'";
      document.body.append(script);
      return document.body.dataset.unexpected;
    }),
    undefined,
  );
}
