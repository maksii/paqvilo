// @test-kind contract: the generated PPTB package follows the selected organization through an invented loopback broker.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';
import { writePptbPackage } from '../prism/pptb-package.mjs';

test('PPTB suspends the tool until the chosen organization is bound, including after a cancelled switch', async (t) => {
  const owner = ownedFixture(t);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-pptb-page-'));
  owner.remove(() => removeFixtureDirectory(root));
  await fs.writeFile(
    path.join(root, 'live-controls.js'),
    'export class LiveControlView { setPaintingPaused() {} update() {} }',
  );
  await fs.writeFile(
    path.join(root, 'live-dialogs.js'),
    'export class OriginalDialogs { during(run) { return run(); } } export const originalNavigationAction = () => null;',
  );
  for (const file of ['live-affordances.js', 'live-controls.css']) await fs.writeFile(path.join(root, file), '');
  const out = path.join(root, 'output');
  await writePptbPackage({ toolId: 'data-transporter', out, refract: { root, kitDirectory: root }, version: '1.0.0' });
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  owner.add(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('http://127.0.0.1/**', (route) => {
    const file = new URL(route.request().url()).pathname;
    const type = { '.js': 'application/javascript', '.html': 'text/html', '.css': 'text/css' }[path.extname(file)];
    if (!type) return route.abort();
    return route.fulfill({ path: path.join(out, 'dist', file), contentType: type });
  });
  await page.addInitScript(() => {
    const events = new Set();
    let selected = null;
    const target = { id: 'target', name: 'Target', url: 'https://target.example', environment: 'Dev' };
    window.reclassify = () => {
      target.environment = 'Production';
    };
    window.bindings = [];
    window.select = async (id) => {
      selected = id && {
        id,
        name: id,
        url: 'https://' + id + '.example',
        environment: id === 'live' ? 'Production' : 'Dev',
      };
      await Promise.all([...events].map((listener) => listener(null, { event: 'connection:updated' })));
    };
    const worker = {
      ready: Promise.resolve(),
      async request(method, params) {
        const tool = JSON.parse(document.getElementById('prism-tool').textContent);
        if (method === 'refract/plugins/list') return [tool];
        if (method === 'refract/plugins/inspect') return { ...tool, approved: true };
        if (method === 'refract/connections/list')
          return ['local', 'live', 'target'].map((id) => ({ id, organizationUrl: 'https://' + id + '.example' }));
        if (method === 'refract/sessions/files') return [];
        if (['refract/sessions/open', 'refract/sessions/rebind'].includes(method)) {
          window.bindings.push(params.connectionId);
          if (window.dropReply) throw new Error('Failed to save the selection after switching.');
          return {
            state: {
              kind: 'root',
              loadStatus: 'loaded',
              host: {
                connectionRequested: true,
                connectionRequestKind: method === 'refract/sessions/open' ? 'additional' : 'primary',
              },
            },
          };
        }
        throw new Error('Unexpected request ' + method);
      },
      async dispose() {
        window.disposed = true;
      },
    };
    window.toolboxAPI = {
      workers: { connect: async () => worker },
      connections: {
        getActiveConnection: async () => {
          await window.pending?.promise;
          return selected;
        },
        getConnections: async () => [selected, target],
      },
      utils: { getCurrentTheme: async () => 'dark', showNotification() {} },
      events: { on: (listener) => events.add(listener), off: (listener) => events.delete(listener) },
    };
  });
  await page.goto('http://127.0.0.1/index.html');
  await page.getByText('Choose a connection in PPTB first.').waitFor();
  await page.evaluate(() => window.select('local'));
  await page.locator('#tool:not([inert]) .prism-live-surface').waitFor();
  assert.ok((await page.locator('.prism-live-surface').boundingBox()).height > 500);
  await page.getByRole('option', { name: 'Target · Development' }).waitFor({ state: 'attached' });
  await page.evaluate(() => window.reclassify());
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByText(/selected PPTB connection changed/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.bindings), ['local']);
  await page.evaluate(() => {
    window.pending = Promise.withResolvers();
    void window.select('live');
  });
  assert.ok(await page.locator('#tool').evaluate((node) => node.inert));
  await page.evaluate(() => window.pending.resolve());
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.locator('#status').getByRole('button', { name: 'Try again' }).waitFor();
  assert.ok(await page.locator('#tool').evaluate((node) => node.inert));
  assert.deepEqual(await page.evaluate(() => window.bindings), ['local']);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('button', { name: 'Switch on Production' }).click();
  await page.locator('#tool:not([inert]) .prism-tool-connection-name', { hasText: 'live' }).waitFor();
  assert.match(await page.locator('.prism-tool-request').innerText(), /change the primary connection in PPTB/i);
  assert.equal(await page.getByLabel('Connection for the tool').count(), 0);
  await page.evaluate(() => window.select('missing'));
  await page.locator('#tool[inert]').waitFor();
  await page.evaluate(() => window.select(null));
  await page.getByText('Choose a connection in PPTB first.').waitFor();
  assert.deepEqual(await page.evaluate(() => window.bindings), ['local', 'live']);
  await page.evaluate(() => {
    window.dropReply = true;
    return window.select('local');
  });
  await page
    .locator('#status')
    .getByText(/close and reopen this tool/i)
    .waitFor();
  await page.evaluate(() => window.select('live'));
  assert.ok(await page.locator('#tool').evaluate((node) => node.inert));
  assert.match(await page.locator('#status').textContent(), /close and reopen this tool/i);
  assert.deepEqual(await page.evaluate(() => window.bindings), ['local', 'live', 'local']);
  assert.deepEqual(errors, []);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  assert.equal(await page.evaluate(() => window.disposed), true);
});
