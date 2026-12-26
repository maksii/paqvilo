// @test-kind contract: a fresh Setup session can configure a website outside the project and preserve standalone portal and Solution identities.
import test, { before, after } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ownStartedRuntimes } from '../test/helpers/mirage-runtimes.mjs';
import { captureBrowserUiCoverage } from '../test/helpers/browser-ui-coverage.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { startSetupServer } from '../lense/setup/server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { launchRenderingBrowser } from './helpers/lense-rendering-browser.mjs';
import { setupNotice } from './helpers/setup-notice.mjs';

let browser;
before(async () => {
  browser = await launchRenderingBrowser(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

async function workspace(t, doc, standalone = true) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'setup-exports-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const directory = path.join(root, 'tools');
  await fs.mkdir(directory);
  const write = async (name, body) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  };
  for (const id of ['north', 'south', 'east']) {
    await write(id + '/website.yml', 'adx_websiteid: ' + id + '\nadx_name: ' + id);
    await write(id + '/web-pages/home/Home.webpage.yml', 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /');
  }
  for (const id of ['core', 'extension'])
    await write(id + '/Other/Solution.xml', '<SolutionManifest><UniqueName>' + id + '</UniqueName></SolutionManifest>');
  const file = path.join(directory, standalone ? 'mirage.project.yml' : 'paqvilo.config.yml');
  if (doc) await fs.writeFile(file, YAML.stringify(doc));
  const server = await startSetupServer({ directory, processEnv: {}, project: standalone ? file : undefined });
  // Cleanup runs in registration order. Collect scripts while the page and its server are still available.
  let stopCoverage;
  ownedFixture(t).add(() => stopCoverage?.());
  ownedFixture(t).add(() => server.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  if (browser.browserType().name() === 'chromium') stopCoverage = await captureBrowserUiCoverage(page, server.url);
  page.on('pageerror', (error) => t.diagnostic(error.message));
  await page.goto(server.url);
  return { page, file, directory, url: server.url, read: async () => YAML.parse(await fs.readFile(file, 'utf8')) };
}

test('the standalone API preview supplies its own health view and remains reachable after reopening Setup', async (t) => {
  const { page, file, directory, url } = await workspace(t, {
    version: 2,
    runtime: { kind: 'dataverse-api' },
    dataverse: { enabled: true, port: 0 },
  });
  const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
  const run = async (action, ...extra) =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, [cli, 'mirage', action, '--project', file, ...extra, '--json'], {
          cwd: directory,
          signal: t.signal,
          windowsHide: true,
        })
      ).stdout,
    );
  const started = await run('start', '--port', '0');
  ownStartedRuntimes(t, started);
  try {
    const dashboard = await fetch(new URL('api/runtime/dashboard', url));
    assert.equal(dashboard.status, 200);
    assert.ok((await dashboard.json()).nodes.length > 0);
    assert.equal((await fetch(new URL('api/runtime/dashboard?site=another', url))).status, 404);
    const other = path.join(directory, 'other.project.yml');
    await fs.copyFile(file, other);
    const sibling = await startSetupServer({ directory, processEnv: {}, project: other });
    try {
      assert.equal((await fetch(new URL('api/runtime/dashboard', sibling.url))).status, 404);
    } finally {
      await sibling.close();
    }
    await page.reload();
    await page
      .locator('#quick-run')
      .getByText(/Your preview is running/)
      .waitFor();
    assert.ok((await page.locator('#quick-run').innerText()).includes('/api/data/v9.2/'));
  } finally {
    await run('stop');
  }
});

test('an empty standalone project can start with the API and then add a website without editing YAML', async (t) => {
  const { page, read } = await workspace(t);
  const create = page.locator('[data-form=quick-create]');
  await create.waitFor();
  assert.equal(await create.locator('[value=api]').isChecked(), true);
  await create.getByRole('button', { name: 'Create project', exact: true }).click();
  await page.locator('#quick-files.is-done').waitFor();
  assert.equal((await read()).runtime.kind, 'dataverse-api');
  await page.locator('[data-quick-edit=kind]').first().click();
  const form = page.locator('[data-form=quick-kind]');
  await form.locator('[value=website]').check();
  assert.equal(await form.locator('[name=portal-path]').count(), 1);
  await form.locator('[name=portal-path]').fill('../north');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('#quick-files .quick-summary').filter({ hasText: '../north' }).waitFor();
  const saved = await read();
  assert.equal(saved.runtime.kind, 'power-pages');
  assert.equal(saved.dataverse.enabled, true);
  assert.equal(saved.portals[0].path, '../north');
  await page.reload();
  await page.locator('#quick-files.is-done').waitFor();
  assert.match(await page.locator('#quick-files').innerText(), /north/);
});

test('editing standalone files updates the chosen default portal and keeps Solution IDs and other portals', async (t) => {
  const doc = {
    version: 2,
    defaultPortal: 'south',
    portals: [
      { id: 'north', path: '../north' },
      { id: 'south', source: '../south', solutions: ['schema'] },
    ],
    solutions: [{ id: 'schema', root: '../core' }],
  };
  const { page, read } = await workspace(t, doc);
  await page.locator('#quick-files.is-done').waitFor();
  assert.match(await page.locator('#quick-files').innerText(), /south/);
  await page.locator('#quick-files [data-quick-edit=files]').click();
  const form = page.locator('[data-form=quick-files]');
  assert.equal(await form.count(), 1);
  const dialog = page.locator('#folder-picker');
  await form.locator('[data-pick-folder=website]').click();
  await dialog.locator('[data-folder-open]').first().click();
  await dialog.getByRole('button', { name: /east/ }).click();
  await dialog.locator('[data-folder-use]').click();
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('#quick-files .quick-summary').filter({ hasText: 'east' }).waitFor();
  const saved = await read();
  assert.equal(saved.defaultPortal, 'south');
  assert.deepEqual(saved.portals[0], doc.portals[0]);
  assert.deepEqual(saved.portals[1].solutions, ['schema']);
  assert.match(saved.portals[1].source, /east$/);
  assert.deepEqual(saved.solutions, doc.solutions);
});

test('a catalogue with sibling repos reopens its chosen roots and preserves their explicit order until cleared', async (t) => {
  const roots = ['extension', 'core'];
  const { page, read } = await workspace(
    t,
    {
      sourceRoot: '..',
      defaults: { mirage: { solutionRoots: roots, solutionOrder: 'explicit' } },
      sites: { north: { source: 'north', environments: { local: 'http://127.0.0.1:8787' } } },
    },
    false,
  );
  await page.locator('#quick-files.is-done').waitFor();
  const edit = page.locator('#quick-files [data-quick-edit=files]');
  await edit.click();
  const form = page.locator('[data-form=quick-files]');
  assert.equal(await form.locator('[name=solution]:checked').count(), 2);
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await setupNotice(page, /Nothing changed/);
  assert.equal((await read()).sites.north.mirage, undefined);
  await edit.click();
  for (const field of await form.locator('[name=solution]').all()) await field.uncheck();
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('#quick-files .quick-summary').filter({ hasText: 'No Solutions' }).waitFor();
  await page.reload();
  await edit.click();
  assert.equal(await form.locator('[name=solution]:checked').count(), 0);
  assert.deepEqual((await read()).sites.north.mirage.solutionRoots, []);
});

test('saving a new sourceRoot refreshes the available exports in Quick setup', async (t) => {
  const { page, url } = await workspace(
    t,
    { sourceRoot: '.', sites: { north: { source: 'north', environments: { local: 'http://127.0.0.1:8787' } } } },
    false,
  );
  await page.getByRole('button', { name: 'All settings' }).click();
  await page.goto(url + '#settings');
  await page.locator('#settings-source-root').fill('..');
  await page.locator('[data-form=settings] [type=submit]').click();
  await setupNotice(page, /Saved/);
  await page.getByRole('button', { name: 'Quick setup' }).click();
  await page.locator('#quick-files [data-quick-edit=files]').click();
  assert.equal(await page.locator('[data-form=quick-files] [name=solution]').count(), 2);
});

test(
  'a folder pasted from "Copy as path" of the Windows Explorer is saved without its quotes',
  { skip: process.platform !== 'win32' && 'a quote can belong to a folder name on other systems' },
  async (t) => {
    const { page, url, directory, read } = await workspace(
      t,
      { sourceRoot: '..', sites: { north: { source: 'north', environments: { local: 'http://127.0.0.1:8787' } } } },
      false,
    );
    const root = path.dirname(directory);
    await page.getByRole('button', { name: 'All settings' }).click();
    await page.goto(url + '#portals');
    const form = page.locator('[data-form=files]');
    await form.locator('[name=source]').fill(`"${path.join(root, 'south')}"`);
    await form.locator('[name=solutions]').fill(`core\n"${path.join(root, 'extension')}"`);
    await form.getByRole('button', { name: /^Save/ }).click();
    await setupNotice(page, /Saved/);
    const { source, mirage } = (await read()).sites.north;
    assert.equal(source, path.join(root, 'south'));
    assert.deepEqual(mirage.solutionRoots, ['core', path.join(root, 'extension')]);
    await page.goto(url + '#settings');
    await page.locator('#settings-source-root').fill(`"${root}"`);
    await page.locator('[data-form=settings] [type=submit]').click();
    await setupNotice(page, /Saved/);
    assert.equal((await read()).sourceRoot, root);
  },
);
