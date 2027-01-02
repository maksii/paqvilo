// @test-kind contract: Paqvilo's own _sim, Lense and setup user interface behaviour
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import YAML from 'yaml';
import { createSetupHandler, startSetupServer } from '../lense/setup/server.mjs';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { setupNotice } from './helpers/setup-notice.mjs';
import { captureBrowserUiCoverage } from '../test/helpers/browser-ui-coverage.mjs';

// These cases exercise the All settings view of /_setup/ (Quick setup is the default for a new browser).
const allSettings = (page) =>
  page.context().addInitScript(() => {
    try {
      localStorage.setItem('paqvilo-setup-view', 'all');
    } catch {
      /* no storage */
    }
  });

const root = fileURLToPath(new URL('../', import.meta.url));
let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

async function ownedSetupPage(owner, setupUrl) {
  const context = await browser.newContext();
  let stopCoverage;
  owner.add(async () => {
    try {
      await stopCoverage?.();
    } finally {
      await context.close();
    }
  });
  const page = await context.newPage();
  stopCoverage = await captureBrowserUiCoverage(page, setupUrl);
  return page;
}

test('All settings saves Mirage sourceMaps at site and project scope independently of Lense source maps', async (t) => {
  for (const kind of ['catalogue', 'project'])
    await t.test(kind, async (t) => {
      const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-source-maps-'));
      const file = path.join(directory, kind === 'catalogue' ? 'paqvilo.config.yml' : 'mirage.project.yml');
      await fs.writeFile(
        file,
        YAML.stringify(
          kind === 'catalogue'
            ? {
                sourceMaps: true,
                sites: { invented: { mirage: { runtime: { kind: 'model-driven' }, sourceMaps: false } } },
              }
            : {
                version: 2,
                runtime: { kind: 'model-driven' },
                solutions: [],
                sourceMaps: false,
              },
        ),
      );
      const owner = ownedFixture(t);
      owner.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
      const server = await startSetupServer({
        directory,
        ...(kind === 'project' ? { project: file } : {}),
        processEnv: {},
      });
      owner.add(() => server.close());
      const page = await ownedSetupPage(owner, server.url);
      await allSettings(page);
      await page.goto(server.url + '#settings');
      const form = page.locator('form[data-form=setting][data-key=sourceMaps]');
      await form.waitFor({ state: 'attached' });
      assert.equal(await form.count(), 1, 'the Mirage scope has one generic editor');
      assert.equal(await form.locator('[name=value]').inputValue(), 'false');
      assert.equal(await page.locator('#settings-source-maps').count(), kind === 'catalogue' ? 1 : 0);
      if (kind === 'catalogue') assert.equal(await page.locator('#settings-source-maps').isChecked(), true);
      await page.locator('#settings summary').filter({ hasText: 'More settings' }).click();
      await form.locator('[name=value]').selectOption('true');
      const saved = page.waitForResponse(
        (response) => response.url().endsWith('/_setup/api/config') && response.request().method() === 'POST',
      );
      await form.getByRole('button', { name: 'Save setting sourceMaps', exact: true }).click();
      const response = await saved;
      assert.equal(response.ok(), true, await response.text());
      const request = response.request().postDataJSON();
      assert.deepEqual(request.operations, [
        {
          op: 'set',
          path: kind === 'catalogue' ? ['sites', 'invented', 'mirage', 'sourceMaps'] : ['sourceMaps'],
          value: true,
        },
      ]);
      await setupNotice(page, /^Saved\./);
      const document = YAML.parse(await fs.readFile(file, 'utf8'));
      assert.equal(kind === 'catalogue' ? document.sites.invented.mirage.sourceMaps : document.sourceMaps, true);
      if (kind === 'catalogue') assert.equal(document.sourceMaps, true, 'the root Lense policy is unchanged');
      await page.reload();
      assert.equal(
        await form.locator('[name=value]').inputValue(),
        'true',
        'the saved Mirage setting survives a fresh page load',
      );
    });
});

// One loopback origin serving /_setup/ (mounted as Mirage mounts it) and stub /_sim/ answers, so the page runs in live mode.
async function journeyServer(directory) {
  const fake = { live: false, requests: 0, preflight: [] };
  const handler = await createSetupHandler({
    directory,
    processEnv: {},
    runtime: { product: 'Mirage', sourceDir: path.join(directory, 'portal-export') },
  });
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    handler(req, res)
      .then((handled) => {
        if (handled) return;
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/_sim/api/status')
          return json(res, 200, {
            presets: [{ id: 'invented-starter', name: 'Invented starter' }],
            modelDrivenApps: [
              { id: '00000000-0000-4000-8000-0000000000aa', uniqueName: 'x_invented', name: 'Invented app' },
            ],
          });
        if (url.pathname === '/_sim/api/packs')
          return json(res, 200, {
            packs: [
              {
                id: 'invented',
                matched: true,
                diagnostics: [],
                personaCatalog: { groups: 1, personas: 2, contexts: 0, scenarios: 1 },
              },
            ],
            failed: [],
            library: [],
          });
        if (url.pathname === '/_sim/api/preflight') {
          fake.preflight.push(url.search);
          return json(res, 200, {
            kind: 'paqvilo.mirage.preflight',
            summary: { total: 1, satisfied: 0, blocking: 1 },
            requirements: [
              {
                id: 'table:x_item',
                kind: 'table',
                status: 'missing',
                blocking: true,
                message: 'Invented requirement is not satisfied.',
              },
            ],
          });
        }
        if (url.pathname === '/_sim/api/dashboard') {
          if (!fake.live) return json(res, 503, { error: { message: 'Not started.' } });
          fake.requests++;
          return json(res, 200, {
            generatedAt: new Date().toISOString(),
            runtime: {
              product: 'Mirage',
              kind: 'power-pages',
              simulationLevel: 'simulation',
              clock: 'system',
              revision: 1,
              localOrigin: 'http://127.0.0.1',
            },
            nodes: [
              { id: 'client:browser', kind: 'client', label: 'Browser', status: 'ready' },
              {
                id: 'host:portal',
                kind: 'host',
                label: 'Invented portal',
                status: 'listening',
                detail: { port: 8787 },
                link: '#overview',
              },
              { id: 'org:store', kind: 'org', label: 'Data store', status: 'ready' },
            ],
            edges: [
              { from: 'client:browser', to: 'host:portal', kind: 'http', status: 'ready', label: 'HTTP' },
              { from: 'host:portal', to: 'org:store', kind: 'reads', status: 'ready', label: 'Reads' },
            ],
            activity: {
              requests: {
                total: fake.requests,
                recent: [{ at: new Date().toISOString(), method: 'GET', path: '/invented', status: 200, ms: 3 }],
              },
              diagnostics: { total: 0, byCode: {} },
            },
          });
        }
        json(res, 404, { error: { message: 'Unknown fixture route.' } });
      })
      .catch(() => {
        if (!res.headersSent) json(res, 500, { error: { message: 'Fixture failed.' } });
      });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/_setup/`,
    fake,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

async function saved(page, click) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) => response.url().endsWith('/_setup/api/config') && response.request().method() === 'POST',
    ),
    click(),
  ]);
  assert.equal(response.ok(), true, await response.text());
  await setupNotice(page, /^Saved\./);
}
// One owned context and page on the setup server, with every setting shown and page errors collected.
async function openSetup(t, directory, server, viewport) {
  const owner = ownedFixture(t);
  owner.add(() => server.close());
  owner.remove(async () => {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const page = await ownedSetupPage(owner, server.url);
  if (viewport) await page.setViewportSize(viewport);
  await allSettings(page);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { page, errors };
}
const stageLink = (page, name) => page.getByRole('navigation', { name: 'Setup stages' }).getByRole('link', { name });

test('All settings saves both Bootstrap versions as numbers and clears the setting again', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-bootstrap-'));
  const file = path.join(directory, 'paqvilo.config.yml');
  await fs.writeFile(file, YAML.stringify({ sites: { invented: { mirage: { runtime: { kind: 'power-pages' } } } } }));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const server = await startSetupServer({ directory, processEnv: {} });
  owner.add(() => server.close());
  const page = await ownedSetupPage(owner, server.url);
  await allSettings(page);
  await page.goto(server.url + '#settings');
  const form = page.locator('form[data-form=setting][data-key=bootstrapVersion]');
  await form.waitFor({ state: 'attached' });
  for (const [option, value] of [
    ['5', 5],
    ['3', 3],
    ['', undefined],
  ]) {
    await form.evaluate((element) => {
      for (let parent = element.closest('details'); parent; parent = parent.parentElement.closest('details'))
        parent.open = true;
    });
    await form.locator('[name=value]').selectOption(option);
    const saved = page.waitForResponse(
      (response) => response.url().endsWith('/_setup/api/config') && response.request().method() === 'POST',
    );
    await form.getByRole('button', { name: 'Save setting bootstrapVersion', exact: true }).click();
    const response = await saved;
    assert.equal(response.ok(), true, await response.text());
    await setupNotice(page, /^Saved\./);
    const { mirage } = YAML.parse(await fs.readFile(file, 'utf8')).sites.invented;
    assert.equal(mirage.bootstrapVersion, value);
    assert.equal(await form.locator('[name=value]').inputValue(), option);
  }
});

test('setup journey: template, stage rail, packs, setting editor, restart command and planned-to-live system map', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-journey-'));
  const server = await journeyServer(directory);
  const { page, errors } = await openSetup(t, directory, server, { width: 1280, height: 900 });
  const file = path.join(directory, 'paqvilo.config.yml'),
    read = async () => YAML.parse(await fs.readFile(file, 'utf8'));

  // Create from a template: the placeholder findings are explained as next steps, not errors.
  await page.goto(server.url);
  await page.locator('details[data-section-key=templates] > summary').click();
  const template = page.locator('form[data-form=template]');
  await template.getByLabel(/Power Pages portal/).check();
  await template.locator('#template-target').fill('invented-portal');
  await saved(page, () => template.getByRole('button', { name: 'Create from example' }).click());
  assert.equal((await read()).sites['invented-portal'].environments.dev, 'https://invented-portal.example.test');
  const overview = page.locator('#overview');
  assert.match(await overview.innerText(), /They are not errors/);
  assert.ok(
    (await overview
      .locator('.findings li')
      .filter({ hasText: 'still has an example address' })
      .filter({ hasText: 'next step' })
      .count()) >= 1,
  );
  assert.match(await stageLink(page, /^Exported files/).innerText(), /next step/);
  assert.match(
    await stageLink(page, /^Live environments/).innerText(),
    /optional/,
    'an example live address only matters to Lense',
  );
  assert.equal(await page.locator('#portals').evaluate((node) => node.open), true, 'the next stage opens');
  assert.equal(await page.locator('#providers').evaluate((node) => node.open), false, 'other stages stay collapsed');

  // Restart command of the running preview, and runtime presets offered as suggestions.
  assert.match(
    await page.locator('#restart-command').innerText(),
    /^npx paqvilo mirage dev --config .*paqvilo\.config\.yml --site invented-portal$/,
  );
  assert.equal(await page.locator('#preset-options option[value="invented-starter"]').count(), 1);
  assert.equal(await page.locator('#app-options option[value="00000000-0000-4000-8000-0000000000aa"]').count(), 1);

  // Live environments and sample data are forms of their own; the rail follows each save.
  await fs.cp(path.join(root, 'examples/project/portal'), path.join(directory, 'portal-export'), { recursive: true });
  await stageLink(page, /^Live environments/).click();
  const environments = page.locator('form[data-form=environments][data-site=invented-portal]');
  await environments.locator('[name=env-url]').fill('http://127.0.0.1:8787');
  await saved(page, () => environments.getByRole('button', { name: 'Save', exact: true }).click());
  await stageLink(page, /^Sample data/).click();
  const data = page.locator('form[data-form=data][data-site=invented-portal]');
  await data.locator('[name=packs]').fill('invented | ./pack/pack.mjs');
  assert.equal(
    await data.locator('select[name=preset] option[value="invented-starter"]').count(),
    1,
    'running preview data sets are offered as a list',
  );
  await saved(page, () => data.getByRole('button', { name: 'Save', exact: true }).click());
  const sitesAfter = (await read()).sites['invented-portal'];
  assert.deepEqual(sitesAfter.mirage.dataPacks, [{ id: 'invented', module: './pack/pack.mjs' }]);
  assert.equal(sitesAfter.environments.dev.url, 'http://127.0.0.1:8787');
  assert.match(await stageLink(page, /^Exported files/).innerText(), /done/);
  assert.match(await stageLink(page, /^Live environments/).innerText(), /done/);
  assert.match(
    await stageLink(page, /^Sample data/).innerText(),
    /next step/,
    'the missing pack module is the next step',
  );
  assert.match(await page.locator('#data-invented-portal').innerText(), /pack\.mjs[\s\S]*file missing/);

  // A service the person runs themselves is a row of a guided form: a name, what it is, its address and a path to check.
  await stageLink(page, /^Outside services/).click();
  const services = page.locator('form[data-form=services][data-site=invented-portal]');
  await services.getByRole('button', { name: 'Add a service' }).click();
  await services.locator('[name=svc-id]').fill('invented-api');
  await services.locator('[name=svc-address]').fill('http://127.0.0.1:7071');
  await services.locator('[name=svc-probe]').fill('/health');
  await saved(page, () => services.getByRole('button', { name: 'Save', exact: true }).click());
  assert.deepEqual((await read()).sites['invented-portal'].mirage.localServices, {
    'invented-api': { kind: 'http', baseUrl: 'http://127.0.0.1:7071', probe: '/health' },
  });
  const browserAccess = services.getByRole('checkbox', { name: 'Allow portal pages to call this web service' });
  assert.equal(await browserAccess.isChecked(), false);
  await browserAccess.check();
  await saved(page, () => services.getByRole('button', { name: 'Save', exact: true }).click());
  assert.deepEqual((await read()).sites['invented-portal'].mirage.localServices['invented-api'], {
    kind: 'http',
    baseUrl: 'http://127.0.0.1:7071',
    probe: '/health',
    browserAccess: true,
  });
  assert.equal(await browserAccess.isChecked(), true, 'the saved browser access setting survives the form refresh');
  await browserAccess.uncheck();
  await saved(page, () => services.getByRole('button', { name: 'Save', exact: true }).click());
  assert.deepEqual((await read()).sites['invented-portal'].mirage.localServices['invented-api'], {
    kind: 'http',
    baseUrl: 'http://127.0.0.1:7071',
    probe: '/health',
  });
  await services.locator('[name=svc-kind]').selectOption('azure-storage');
  assert.equal(await browserAccess.isVisible(), false, 'storage services do not offer portal browser access');
  await services.locator('[name=svc-kind]').selectOption('http');
  assert.equal(
    await page.locator('#providers').evaluate((node) => node.open),
    true,
    'the edited section stays open after the save',
  );
  // The other keys of the stage stay in the setting editor; an unset one is empty, its example sits in the (i).
  await page.locator('#providers summary').filter({ hasText: 'More settings · Outside services' }).click();
  assert.equal(
    await page.locator('form[data-form=setting][data-key=localServices]').count(),
    0,
    'local services have a form of their own',
  );
  const unset = page.locator(
    'form[data-form=setting][data-key=connectorScripts][data-site=invented-portal] [name=value]',
  );
  assert.equal(await unset.count(), 1);
  assert.equal(await unset.inputValue(), '');
  assert.match(await unset.getAttribute('placeholder'), /^Not set/);

  // The system map shows the plan from the settings file until a preview runs, then the same live map as the simulator's
  // Infrastructure view, so setup and the simulator never show different states.
  await page
    .getByRole('navigation', { name: 'Setup navigation' })
    .getByRole('link', { name: 'Your system at a glance' })
    .click();
  const system = page.locator('#system');
  await system.locator('.ui-dashboard[data-dashboard-mode=planned]').waitFor();
  assert.ok((await system.locator('[data-node]').count()) > 0);
  server.fake.live = true;
  await system.locator('.ui-dashboard[data-dashboard-mode=live]').waitFor();
  await system.locator('[data-node="host:portal"]').click();
  // The drawer names the product of the clicked node; the node's own label stays a fact.
  await system
    .locator('.ui-drawer[data-node-detail="host:portal"] h3')
    .filter({ hasText: 'Power Pages site' })
    .waitFor();
  const verify = page.locator('#guidance');
  assert.match(
    await verify.textContent(),
    /npx paqvilo mirage dev --config paqvilo\.config\.yml --site invented-portal locally, or npx paqvilo lense dev --config/,
  );
  await stageLink(page, /^Start & check/).click();
  assert.match(
    await verify.getByRole('link', { name: /View simulation capabilities/ }).getAttribute('href'),
    /\/_sim\/#capabilities$/,
  );
  assert.match(
    await verify.getByRole('link', { name: /Open the live system map/ }).getAttribute('href'),
    /\/_sim\/#health$/,
  );
  await verify.getByLabel('Requirement IDs or patterns').fill('table:x_item, connector:*');
  await verify.getByRole('checkbox', { name: 'Strict mode', exact: true }).check();
  const check = verify.getByRole('button', { name: 'Check requirements', exact: true });
  await page.route(
    '**/_sim/api/preflight?*',
    (route) => route.fulfill({ status: 503, json: { error: { message: 'Preview is restarting.' } } }),
    { times: 1 },
  );
  await check.click();
  await verify.getByRole('alert').filter({ hasText: 'Could not check requirements. Preview is restarting.' }).waitFor();
  assert.equal(await verify.getByLabel('Requirement IDs or patterns').inputValue(), 'table:x_item, connector:*');
  assert.equal(await verify.getByRole('checkbox', { name: 'Strict mode', exact: true }).isChecked(), true);
  assert.equal(await check.isEnabled(), true, 'a failed check can be retried');
  await check.click();
  await verify.getByRole('row').filter({ hasText: 'Invented requirement is not satisfied.' }).waitFor();
  const sent = new URLSearchParams(server.fake.preflight.at(-1));
  assert.deepEqual(sent.getAll('requires'), ['table:x_item', 'connector:*']);
  assert.equal(sent.get('strict'), 'true');

  // Narrow screens keep every opened section inside the viewport.
  if (process.env.PAQVILO_SETUP_SCREENSHOTS) {
    await fs.mkdir(path.resolve(process.env.PAQVILO_SETUP_SCREENSHOTS), { recursive: true });
    await page.screenshot({
      path: path.resolve(process.env.PAQVILO_SETUP_SCREENSHOTS, 'setup-journey-desktop.png'),
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole('button', { name: 'Navigation', exact: true });
  const runtimeStage = stageLink(page, /^What to run/);
  assert.equal(await runtimeStage.isHidden(), true);
  await menu.press('Enter');
  await runtimeStage.waitFor();
  assert.equal(await menu.getAttribute('aria-expanded'), 'true');
  await runtimeStage.press('Enter');
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  assert.equal(
    await page.locator('#runtime-configuration > summary').evaluate((node) => node === document.activeElement),
    true,
  );
  const actions = page.getByRole('button', { name: 'Actions', exact: true });
  await actions.press('Enter');
  const refresh = page.getByRole('button', { name: 'Refresh status', exact: true });
  await refresh.waitFor();
  await refresh.press('Escape');
  assert.equal(await actions.getAttribute('aria-expanded'), 'false');
  assert.equal(await actions.evaluate((button) => button === document.activeElement), true);
  // Every disclosure open, including the setting examples whose rows hold visually hidden labels.
  await page.evaluate(() => {
    for (const node of document.querySelectorAll('details')) node.open = true;
  });
  if (process.env.PAQVILO_SETUP_SCREENSHOTS) {
    await page.screenshot({
      path: path.resolve(process.env.PAQVILO_SETUP_SCREENSHOTS, 'setup-journey-mobile.png'),
      fullPage: true,
    });
  }
  const overflow = await page.evaluate(() =>
    [...document.querySelectorAll('body *')]
      .filter((node) => node.getBoundingClientRect().right > innerWidth + 1)
      .map((node) => `${node.tagName}.${node.className}`)
      .slice(0, 8),
  );
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    overflow.join(', '),
  );
  assert.deepEqual(errors, []);
});

test('Setup recovers after status and export discovery fail without mistaking a scan error for an empty folder', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-retry-'));
  await fs.cp(path.join(root, 'examples/project/portal'), path.join(directory, 'portal-export'), { recursive: true });
  const server = await startSetupServer({ directory, processEnv: {} });
  const { page, errors } = await openSetup(t, directory, server);
  await page.route(
    '**/_setup/api/status',
    (route) =>
      route.fulfill({ status: 503, json: { error: { message: 'Project status is temporarily unavailable.' } } }),
    { times: 1 },
  );
  const failDiscovery = (route) =>
    route.fulfill({ status: 503, json: { error: { message: 'Export discovery is temporarily unavailable.' } } });
  await page.route('**/_setup/api/quick', failDiscovery);

  await page.goto(server.url);
  await page.getByRole('heading', { name: 'Could not load project setup' }).waitFor();
  await page.getByRole('alert').filter({ hasText: 'Project status is temporarily unavailable.' }).waitFor();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  const create = page.locator('form[data-form=create]');
  await create.getByRole('button', { name: 'Create settings file', exact: true }).waitFor();
  const warning = page.getByText('Setup could not scan the project folder.', { exact: false });
  await warning.waitFor();
  const found = create.getByRole('checkbox', { name: 'Use the exports found in this folder: 1 website export' });
  assert.equal(await found.count(), 0);

  await page.unroute('**/_setup/api/quick', failDiscovery);
  await page.getByRole('button', { name: 'Refresh status', exact: true }).click();
  await found.waitFor();
  assert.equal(await found.isChecked(), true);
  assert.equal(await warning.count(), 0);
  assert.deepEqual(errors, []);
});

async function editFiles(t, config, project = true, width = 320) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-edits-'));
  const file = path.join(directory, project ? 'mirage.project.yml' : 'paqvilo.config.yml');
  if (!project) {
    const source = path.join(directory, 'site');
    await fs.cp(path.join(root, 'examples/project/portal'), source, { recursive: true });
    await fs.mkdir(path.join(source, 'deployment-profiles'), { recursive: true });
    await fs.writeFile(path.join(source, 'deployment-profiles', 'found.deployment.yml'), '[]');
  }
  await fs.writeFile(file, YAML.stringify(config));
  const server = await startSetupServer({ directory, processEnv: {}, ...(project ? { project: file } : {}) });
  const { page, errors } = await openSetup(t, directory, server, { width, height: width === 320 ? 568 : 900 });
  await page.goto(server.url + '#portals');
  const form = page.locator('[data-form=files]');
  await form.waitFor();
  return { page, form, errors, file, read: async () => YAML.parse(await fs.readFile(file, 'utf8')) };
}

const assertSetupFocus = async (locator) => {
  const result = await locator.evaluate((input) => {
    const { left, right, top, bottom } = input.getBoundingClientRect();
    return {
      focused: input === document.activeElement,
      active: document.activeElement.name || document.activeElement.tagName,
      visible: left >= 0 && right <= innerWidth && bottom > 0 && top < innerHeight,
      left,
      right,
      top,
      bottom,
    };
  });
  assert.ok(result.focused && result.visible, JSON.stringify(result));
};
const apiOnly = { version: 2, runtime: { kind: 'dataverse-api' } };

test('standalone project source lists and profiles preserve authored relative paths, Solutions and locked defaults', async (t) => {
  const config = {
    ...apiOnly,
    solutions: [{ id: 'sample', path: 'exports/solution' }],
    canvas: { sources: ['apps/canvas'] },
    modelDriven: { clientSources: ['apps/scripts'] },
    deploymentProfiles: {
      default: 'dev',
      profiles: { dev: { environmentVariables: ['profiles/a.json', 'profiles/b.json'] } },
    },
  };
  const { page, form, read, errors } = await editFiles(t, config);
  const canvas = form.locator('[name=canvas-sources]'),
    scripts = form.locator('[name=client-sources]');
  assert.equal(await canvas.inputValue(), 'apps/canvas');
  assert.equal(await scripts.inputValue(), 'apps/scripts');
  assert.match(await form.innerText(), /replace automatic discovery across all Solutions/);
  assert.equal(await form.locator('[name=profile-default][value=dev]').isChecked(), true);
  await canvas.fill('apps/canvas\napps/another');
  await scripts.fill('apps/scripts\napps/more');
  await form.locator('[data-add-profile]').press('Enter');
  await assertSetupFocus(form.locator('[name=profile-id]'));
  await form.locator('[name=profile-id]').fill('second');
  await form.locator('[name=profile-pages]').fill('second.deployment.yml');
  await saved(page, () => form.locator('[type=submit]').click());
  const actual = await read();
  assert.deepEqual(actual.canvas.sources, ['apps/canvas', 'apps/another']);
  assert.deepEqual(actual.modelDriven.clientSources, ['apps/scripts', 'apps/more']);
  assert.deepEqual(actual.solutions, config.solutions);
  assert.deepEqual(actual.deploymentProfiles, {
    default: 'dev',
    profiles: { ...config.deploymentProfiles.profiles, second: { pages: 'second.deployment.yml' } },
  });
  assert.equal(await form.locator('[name=profile-id]').inputValue(), 'second');
  assert.deepEqual(errors, []);
});

test('a delayed picker close leaves focus on Remove and cannot cancel a newly opened picker', async (t) => {
  const { page, form, errors } = await editFiles(t, apiOnly);
  const add = form.locator('[data-add-profile]');
  const choose = form.locator('[data-pick-file=profile]');
  const remove = form.locator('[data-remove-profile]');
  await add.press('Enter');
  await choose.press('Enter');
  const dialog = page.getByRole('dialog');
  // The browser queues the close event. Move to the next action in the same turn, before that event fires.
  await dialog.evaluate(async (picker) => {
    const closed = new Promise((resolve) => picker.addEventListener('close', resolve, { once: true }));
    picker.close();
    document.querySelector('[data-remove-profile]').focus();
    await closed;
  });
  await assertSetupFocus(remove);
  await page.keyboard.press('Enter');
  assert.equal(await dialog.count(), 0);
  await assertSetupFocus(add);

  await add.press('Enter');
  await choose.press('Enter');
  const ready = dialog.locator('#folder-picker-list:not([aria-busy])');
  await ready.waitFor();
  const release = Promise.withResolvers();
  await page.route(
    '**/_setup/api/folders**',
    async (route) => {
      await release.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await dialog.evaluate(async (picker) => {
      const closed = new Promise((resolve) => picker.addEventListener('close', resolve, { once: true }));
      picker.close();
      document.querySelector('[data-pick-file=profile]').click();
      await closed;
    });
    assert.equal(await dialog.locator('#folder-picker-list').getAttribute('aria-busy'), 'true');
  } finally {
    release.resolve();
  }
  await ready.waitFor();
  assert.ok(await dialog.locator('#folder-picker-input').inputValue());
  await page.keyboard.press('Escape');
  await assertSetupFocus(choose);
  assert.deepEqual(errors, []);
});

test('Exported files keeps the expected branch of untouched and renamed deployment profiles', async (t) => {
  const dev = { pages: 'dev.yml', expectedBranch: 'main' };
  const testProfile = { pages: 'test.yml', expectedBranch: { '*': 'release/*', scripts: ['main', 'stable'] } };
  const deploymentProfiles = { default: 'dev', profiles: { dev, test: testProfile } };
  const config = { sourceRoot: '.', sites: { demo: { source: 'site', mirage: { deploymentProfiles } } } };
  const { page, form, read, errors } = await editFiles(t, config, false);
  await form.locator('[name=profile-id]').last().fill('staging');
  await form.locator('[name=profile-pages]').last().fill('staging.yml');
  await saved(page, () => form.locator('[type=submit]').click());
  assert.deepEqual((await read()).sites.demo.mirage.deploymentProfiles, {
    default: 'dev',
    profiles: { dev, staging: { ...testProfile, pages: 'staging.yml' } },
  });
  assert.deepEqual(errors, []);
});

test('a profile that extends another is a locked row, is kept by a save and fits a 320 px screen', async (t) => {
  const inherited = 'contoso-acceptance-environment';
  const deploymentProfiles = {
    profiles: {
      'contoso-development-environment': { pages: 'dev.deployment.yml' },
      [inherited]: { extends: 'contoso-development-environment', environmentVariables: 'acceptance.json' },
    },
    default: inherited,
  };
  const config = { sourceRoot: '.', sites: { demo: { source: 'site', mirage: { deploymentProfiles } } } };
  const { page, form, read, errors } = await editFiles(t, config, false);
  const locked = form.locator(`[data-profile-locked="${inherited}"]`);
  await locked.scrollIntoViewIfNeeded();
  assert.equal(
    (await locked.locator('p').innerText()).trim(),
    `${inherited} extends contoso-development-environment; change it in the Settings file.`,
  );
  // Nothing of the row can be edited or removed here; it can still be the default.
  assert.equal(await locked.locator('input[type=text], [data-remove-profile], [data-pick-file]').count(), 0);
  assert.equal(await locked.getByRole('radio', { name: 'Use by default' }).isChecked(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await form.locator('[name=profile-pages]').fill('changed.deployment.yml');
  await form.locator('[type=submit]').press('Enter');
  await setupNotice(page, /saved/i);
  deploymentProfiles.profiles['contoso-development-environment'].pages = 'changed.deployment.yml';
  assert.deepEqual((await read()).sites.demo.mirage.deploymentProfiles, deploymentProfiles);
  assert.deepEqual(errors, []);
});

test('catalogue profiles keep locked defaults, reject accidental deletion and restore discovered suggestions', async (t) => {
  const deploymentProfiles = {
    profiles: {
      editable: { pages: 'original.deployment.yml' },
      dev: { environmentVariables: ['first.json', 'second.json'] },
    },
    default: 'dev',
  };
  const config = { sourceRoot: '.', sites: { demo: { source: 'site', mirage: { deploymentProfiles } } } };
  const { page, form, read, errors } = await editFiles(t, config, false);
  const save = form.locator('[type=submit]'),
    original = form.locator('[name=profile-id]').first();
  assert.equal(await form.locator('[name=profile-default][value=dev]').count(), 1);
  assert.equal(await form.locator('[name=profile-default][value=dev]').isChecked(), true);
  await save.press('Enter');
  await setupNotice(page, 'Nothing to save');
  await original.fill('');
  await save.press('Enter');
  await assertSetupFocus(original);
  assert.equal(await form.locator('[name=profile-pages]').first().inputValue(), 'original.deployment.yml');
  assert.deepEqual(await read(), config);
  await original.fill('editable');
  const found = form.locator('[data-add-found-profiles]');
  await found.press('Enter');
  await assertSetupFocus(form.locator('[name=profile-id]').last());
  assert.equal(await found.isVisible(), false);
  // The export is offered again after renaming its row. A file picker must target its own new row.
  await form.locator('[name=profile-id]').last().fill('renamed');
  await form.locator('[name=profile-pages]').last().fill('unchanged.deployment.yml');
  await found.press('Enter');
  const targets = await form
    .locator('[data-pick-file=profile]')
    .evaluateAll((buttons) => buttons.map((button) => button.dataset.pickInto));
  assert.equal(new Set(targets).size, targets.length);
  await form.locator('[name=profile-pages]').last().fill('');
  await form.locator('[data-pick-file=profile]').last().press('Enter');
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-folder-open$=site]').press('Enter');
  await dialog
    .locator('[data-folder-open]')
    .filter({ hasText: /deployment-profiles/ })
    .press('Enter');
  await dialog.locator('[data-file-use]').filter({ hasText: 'found.deployment.yml' }).press('Enter');
  assert.equal(await form.locator('[name=profile-pages]').nth(1).inputValue(), 'unchanged.deployment.yml');
  assert.equal(
    await form.locator('[name=profile-pages]').last().inputValue(),
    'deployment-profiles/found.deployment.yml',
  );
  await form.locator('[data-remove-profile]').last().press('Enter');
  await form.locator('[data-remove-profile]').last().press('Enter');
  await assertSetupFocus(form.locator('[data-add-profile]'));
  assert.equal(await found.isVisible(), true);
  await save.press('Enter');
  assert.equal(await form.evaluate((node) => node.classList.contains('is-changed')), false);
  assert.deepEqual(await read(), config);
  await form.locator('[data-add-profile]').press('Enter');
  await form.locator('[name=profile-pages]').last().fill('unfinished.deployment.yml');
  await form.locator('[name=client-sources]').fill('scripts');
  await save.press('Enter');
  await assertSetupFocus(form.locator('[name=profile-id]').last());
  assert.deepEqual(await read(), config);
  assert.deepEqual(errors, []);
});

for (const width of [320, 1280])
  test(`Setup row edits retain keyboard focus and clear only reverted drafts at ${width}px`, async (t) => {
    const { page, form, errors, read } = await editFiles(t, apiOnly, true, width);
    const add = form.locator('[data-add-code-app]'),
      save = form.locator('[type=submit]');
    await add.press('Enter');
    const app = form.locator('[data-code-app]');
    await assertSetupFocus(app.locator('[name=code-name]'));
    await app.locator('[name=code-name]').fill('demo');
    await app.locator('[name=code-dir]').fill('app');
    await app.locator('summary').press('Enter');
    const command = app.locator('[name=code-command]'),
      env = app.locator('[name=code-env]');
    await command.fill('bad');
    await app.locator('summary').press('Enter');
    await save.press('Enter');
    await assertSetupFocus(command);
    assert.equal(await command.isVisible(), true);
    await command.fill('["node","demo.mjs"]');
    await env.fill('bad');
    await save.press('Enter');
    await assertSetupFocus(env);
    await env.fill('{}');
    await app.locator('[name=code-url]').fill('invalid');
    await save.press('Enter');
    await setupNotice(page, /localAppUrl must be a loopback/);
    await assertSetupFocus(app.locator('[name=code-url]'));
    await app.locator('[data-remove-code-app]').press('Enter');
    await assertSetupFocus(add);
    await save.press('Enter');
    await setupNotice(page, 'Nothing to save');
    assert.equal(await form.evaluate((n) => n.classList.contains('is-changed')), false);
    const addProfile = form.locator('[data-add-profile]');
    await addProfile.press('Enter');
    await form.locator('[data-profile-default]').check();
    await form.locator('[data-remove-profile]').press('Enter');
    assert.equal(await form.locator('[name=profile-default]').isChecked(), true);
    await assertSetupFocus(addProfile);
    await form.locator('[name=client-sources]').fill('pending');
    await page.goto(page.url().split('#')[0] + '#providers');
    const services = page.locator('[data-form=services]'),
      addService = services.locator('[data-add-service]');
    await addService.press('Enter');
    const service = services.locator('[data-service]').last(),
      name = service.locator('[name=svc-id]'),
      address = service.locator('[name=svc-address]'),
      kind = service.locator('[name=svc-kind]');
    await assertSetupFocus(name);
    await services.locator('[type=submit]').press('Enter');
    await assertSetupFocus(name);
    await name.fill('demo');
    await address.fill('http://127.0.0.1:7000');
    await kind.selectOption('service-bus');
    assert.equal(await address.inputValue(), '');
    await services.locator('[type=submit]').press('Enter');
    await assertSetupFocus(address);
    await address.fill('EXAMPLE_VARIABLE');
    await kind.selectOption('http');
    assert.equal(await address.inputValue(), 'http://127.0.0.1:7000');
    await kind.selectOption('service-bus');
    assert.equal(await address.inputValue(), 'EXAMPLE_VARIABLE');
    await address.fill('not a variable');
    await services.locator('[type=submit]').press('Enter');
    await setupNotice(page, /must name an environment variable/);
    await assertSetupFocus(address);
    await addService.press('Enter');
    await services.locator('[data-remove-service]').first().press('Enter');
    await assertSetupFocus(name);
    await service.locator('[data-remove-service]').press('Enter');
    await assertSetupFocus(addService);
    await services.locator('[type=submit]').press('Enter');
    await setupNotice(page, 'Nothing to save: no service changed');
    assert.equal(await services.evaluate((n) => n.classList.contains('is-changed')), false);
    assert.equal(await form.evaluate((n) => n.classList.contains('is-changed')), true);
    assert.equal(await form.locator('[name=client-sources]').inputValue(), 'pending');
    assert.deepEqual(await read(), apiOnly);
    assert.deepEqual(errors, []);
  });

test('settings document retains required sections and service metadata when editing individual rows', async (t) => {
  const config = {
    ...apiOnly,
    deploymentProfiles: { required: ['pages'], profiles: { dev: { pages: 'dev.deployment.yml' } }, default: 'dev' },
    localServices: {
      demo: { required: true, description: 'Important', kind: 'http', baseUrl: 'http://127.0.0.1:7071' },
    },
  };
  const { page, form, read, errors } = await editFiles(t, config);
  await form.locator('[data-remove-profile]').press('Enter');
  await form.locator('[type=submit]').press('Enter');
  await setupNotice(page, /required/);
  assert.deepEqual(await read(), config);
  await page.goto(page.url().split('#')[0] + '#providers');
  const services = page.locator('[data-form=services]');
  await services.locator('[type=submit]').press('Enter');
  await setupNotice(page, 'Nothing to save: no service changed');
  await services.locator('[name=svc-id]').fill('renamed');
  await saved(page, () => services.locator('[type=submit]').click());
  assert.deepEqual((await read()).localServices, { renamed: config.localServices.demo });
  assert.deepEqual(errors, []);
});

test('settings document writes only edited shared profile and service fields while keeping personal siblings private', async (t) => {
  const service = { description: 'Shared', kind: 'http', baseUrl: 'http://127.0.0.1:7071' };
  const deploymentProfiles = { profiles: { dev: { pages: 'first.deployment.yml' } }, default: 'dev' };
  const config = {
    sourceRoot: '.',
    sites: { demo: { source: 'site', mirage: { deploymentProfiles, localServices: { shared: service } } } },
  };
  const { page, form, read, file, errors } = await editFiles(t, config, false, 1280);
  const personalFile = path.join(path.dirname(file), 'paqvilo.config.local.yml');
  const personal = YAML.stringify({
    sites: {
      demo: {
        mirage: {
          deploymentProfiles: { profiles: { private: { environmentVariables: 'private-settings.json' } } },
          localServices: { personal: { kind: 'http', baseUrl: 'http://127.0.0.1:7072' } },
        },
      },
    },
  });
  await fs.writeFile(personalFile, personal);
  await page.reload();
  const sharedProfile = form.locator('[data-profiles] .profile-editor').first(),
    personalProfile = form.locator('[data-profiles] .profile-editor').last();
  assert.equal(await personalProfile.locator('[name=profile-id]').inputValue(), 'private');
  assert.equal(await personalProfile.locator('[name=profile-id]').evaluate((n) => n.readOnly), true);
  assert.equal(await personalProfile.locator('[data-remove-profile]').isDisabled(), true);
  assert.equal(await sharedProfile.locator('[name=profile-id]').evaluate((n) => n.readOnly), false);
  await sharedProfile.locator('[name=profile-pages]').fill('changed.deployment.yml');
  await saved(page, () => form.locator('[type=submit]').click());
  await page.goto(page.url().split('#')[0] + '#providers');
  const services = page.locator('[data-form=services]');
  const personalService = services.locator('[data-original-id=personal]');
  assert.equal(await personalService.locator('[name=svc-id]').evaluate((n) => n.readOnly), true);
  assert.equal(await personalService.locator('[data-remove-service]').isDisabled(), true);
  await services.locator('[name=svc-address]').first().fill('http://127.0.0.1:7073');
  await saved(page, () => services.locator('[type=submit]').click());
  await page.locator('#layer').selectOption('personal');
  assert.equal(await personalService.locator('[name=svc-id]').evaluate((n) => n.readOnly), false);
  assert.equal(await personalService.locator('[data-remove-service]').isDisabled(), false);
  assert.equal(await sharedProfile.locator('[data-remove-profile]').isDisabled(), true);
  assert.equal(await personalProfile.locator('[data-remove-profile]').isDisabled(), false);
  deploymentProfiles.profiles.dev.pages = 'changed.deployment.yml';
  service.baseUrl = 'http://127.0.0.1:7073';
  assert.deepEqual(await read(), config);
  assert.equal(await fs.readFile(personalFile, 'utf8'), personal);
  assert.deepEqual(errors, []);
});

test('settings document protects names shared with defaults and edits only the site field in either layer', async (t) => {
  const shared = {
    sourceRoot: '.',
    defaults: {
      mirage: { deploymentProfiles: { profiles: { other: { environmentVariables: 'shared-default.json' } } } },
    },
    sites: {
      demo: {
        source: 'site',
        mirage: { deploymentProfiles: { profiles: { dev: { pages: 'first.deployment.yml' } } } },
      },
    },
  };
  const personal = {
    defaults: {
      mirage: { deploymentProfiles: { profiles: { dev: { environmentVariables: 'private-default.json' } } } },
    },
    sites: { demo: { mirage: { deploymentProfiles: { profiles: { other: { pages: 'personal.deployment.yml' } } } } } },
  };
  const { page, form, file, read, errors } = await editFiles(t, shared, false, 1280);
  const personalFile = path.join(path.dirname(file), 'paqvilo.config.local.yml');
  await fs.writeFile(personalFile, YAML.stringify(personal));
  await page.reload();
  const edit = async (name, inherited, next) => {
    const input = form.locator(`[name=profile-id][value="${name}"]`);
    const row = form.locator('.profile-editor').filter({ has: page.locator(`[name=profile-id][value="${name}"]`) });
    assert.equal(await row.locator('[name=profile-environmentVariables]').inputValue(), inherited);
    assert.equal(await input.evaluate((n) => n.readOnly), true);
    await row.locator('[name=profile-pages]').fill(next);
    await saved(page, () => form.locator('[type=submit]').click());
  };
  await edit('dev', 'private-default.json', 'shared-update.deployment.yml');
  shared.sites.demo.mirage.deploymentProfiles.profiles.dev.pages = 'shared-update.deployment.yml';
  assert.deepEqual(await read(), shared);
  assert.equal(await fs.readFile(personalFile, 'utf8'), YAML.stringify(personal));
  await page.locator('#layer').selectOption('personal');
  await edit('other', 'shared-default.json', 'personal-update.deployment.yml');
  personal.sites.demo.mirage.deploymentProfiles.profiles.other.pages = 'personal-update.deployment.yml';
  assert.deepEqual(YAML.parse(await fs.readFile(personalFile, 'utf8')), personal);
  assert.deepEqual(await read(), shared);
  assert.deepEqual(errors, []);
});

test('Quick Solution removal focuses the next entry or picker and keeps unsaved choices local', async (t) => {
  const config = {
    sourceRoot: '.',
    defaultSite: 'demo',
    sites: { demo: { source: 'site', mirage: { solutionRoots: ['outside/first', 'outside/second'] } } },
  };
  const { page, read, errors } = await editFiles(t, config, false, 1280);
  // Open the page in this view: it is then painted once, with all readings. After a switch of views it is painted again when
  // they arrive, and a key pressed at that moment is lost.
  await page.addInitScript(() => localStorage.setItem('paqvilo-setup-view', 'quick'));
  await page.goto(page.url().split('#')[0]);
  await page.locator('#quick-files').waitFor();
  const form = page.locator('[data-form=quick-files]');
  if (!(await form.isVisible())) await page.getByRole('button', { name: 'Change your exported files' }).click();
  await page.setViewportSize({ width: 320, height: 568 });
  const remove = form.locator('[data-folder-remove]');
  await remove.first().press('Enter');
  await assertSetupFocus(remove);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await remove.press('Enter');
  const picker = form.locator('[data-pick-folder=solution]');
  await assertSetupFocus(picker);
  await picker.press('Enter');
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await assertSetupFocus(picker);
  assert.equal(await form.evaluate((n) => n.classList.contains('is-changed')), true);
  assert.deepEqual(await read(), config);
  assert.deepEqual(errors, []);
});

test('the data model choices of a new project fit a 320 px screen, for one website export and for two', async (t) => {
  for (const names of [['first'], ['first', 'second']]) {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-narrow-'));
    for (const name of names)
      await fs.cp(path.join(root, 'examples/project/portal'), path.join(directory, name), { recursive: true });
    const server = await startSetupServer({ directory, processEnv: {} });
    const { page, errors } = await openSetup(t, directory, server, { width: 320, height: 568 });
    await page.addInitScript(() => localStorage.setItem('paqvilo-setup-view', 'quick'));
    await page.goto(server.url);
    const choices = page.locator('[data-form=quick-create] select[name^=data-model]');
    await choices.last().waitFor();
    assert.equal(await choices.count(), names.length);
    // The longest option must not set the width of the page.
    await choices.evaluateAll((nodes) => {
      for (const node of nodes)
        node.add(new Option('A choice with a text that is longer than a narrow screen is wide'));
    });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320, names.join(', '));
    assert.deepEqual(errors, []);
  }
});

test('settings document preserves inherited and shared paths when only personal script folders change', async (t) => {
  const config = {
    sourceRoot: '.',
    defaults: { mirage: { solutionRoots: ['inherited/solution'] } },
    sites: { demo: { source: 'site', mirage: { modelDriven: { clientSources: ['shared/scripts'] } } } },
  };
  const { page, form, file, read, errors } = await editFiles(t, config, false, 1280);
  await page.locator('#layer').selectOption('personal');
  const script = form.locator('[name=client-sources]');
  assert.equal(await script.inputValue(), 'shared/scripts');
  await script.fill('personal/scripts');
  await saved(page, () => form.locator('[type=submit]').click());
  const personal = YAML.parse(await fs.readFile(path.join(path.dirname(file), 'paqvilo.config.local.yml'), 'utf8'));
  assert.deepEqual(await read(), config);
  assert.deepEqual(personal.sites.demo.mirage, { modelDriven: { clientSources: ['personal/scripts'] } });
  assert.deepEqual(errors, []);
});

test('service setup switches between address and variable guidance and persists added and removed services', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-services-'));
  const file = path.join(directory, 'mirage.project.yml');
  await fs.writeFile(file, 'version: 2\nruntime:\n  kind: dataverse-api\n');
  const server = await startSetupServer({ directory, project: file, processEnv: {} });
  const { page, errors } = await openSetup(t, directory, server);
  await page.goto(server.url + '#providers');
  const form = page.locator('form[data-form=services]');
  const add = form.getByRole('button', { name: 'Add a service', exact: true });
  const submit = form.getByRole('button', { name: 'Save', exact: true });
  const services = form.locator('[data-service]');
  const readServices = async () => YAML.parse(await fs.readFile(file, 'utf8')).localServices;

  await add.click();
  const web = services.first();
  await web.getByLabel('Service name', { exact: true }).fill('web');
  await web.getByLabel('Service address', { exact: true }).fill('http://127.0.0.1:7071');
  await web.getByLabel('Health check path (optional)', { exact: true }).fill('/health');
  await web.getByRole('checkbox', { name: 'Allow portal pages to call this web service' }).check();
  await add.click();
  const queue = services.nth(1);
  await queue.getByLabel('Service name', { exact: true }).fill('local-bus');
  await queue.getByRole('combobox', { name: 'Service type', exact: true }).selectOption('service-bus');
  const variable = queue.getByLabel('Connection string variable', { exact: true });
  await variable.waitFor();
  assert.equal(await queue.getByLabel('Health check path (optional)', { exact: true }).isHidden(), true);
  assert.equal(
    await queue.getByRole('checkbox', { name: 'Allow portal pages to call this web service' }).isHidden(),
    true,
  );
  await submit.click();
  await setupNotice(page, /Enter the connection string variable for local-bus/);
  assert.equal(await readServices(), undefined);

  await variable.fill('INVENTED_SERVICE_BUS_CONNECTION');
  await saved(page, () => submit.click());
  assert.deepEqual(await readServices(), {
    web: { kind: 'http', baseUrl: 'http://127.0.0.1:7071', probe: '/health', browserAccess: true },
    'local-bus': { kind: 'service-bus', connectionStringVariable: 'INVENTED_SERVICE_BUS_CONNECTION' },
  });
  await page.reload();
  await variable.waitFor();
  assert.equal(await variable.inputValue(), 'INVENTED_SERVICE_BUS_CONNECTION');
  await queue.getByRole('button', { name: 'Remove', exact: true }).click();
  await saved(page, () => submit.click());
  assert.deepEqual(Object.keys(await readServices()), ['web']);
  assert.equal(await services.count(), 1);
  assert.deepEqual(errors, []);
});

test('identity and persona forms write only changed keys and leave declared users and app registrations alone', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-identity-'));
  const file = path.join(directory, 'paqvilo.config.yml'),
    read = async () => YAML.parse(await fs.readFile(file, 'utf8'));
  const application = {
    appId: '00000000-0000-4000-8000-000000000001',
    displayName: 'Invented client',
    secretEnvironmentVariable: 'INVENTED_CLIENT_SECRET',
  };
  await fs.writeFile(
    file,
    YAML.stringify({
      sourceRoot: '.',
      defaultSite: 'invented',
      sites: {
        invented: {
          source: '.',
          defaultEnv: 'local',
          environments: { local: 'http://127.0.0.1:8787' },
          mirage: {
            port: 0,
            runtime: { kind: 'power-pages' },
            simulation: { level: 'dry-run' },
            dataverse: { enabled: true, port: 0, applications: [application] },
          },
        },
      },
    }),
  );
  const server = await startSetupServer({ directory, processEnv: {} });
  const { page, errors } = await openSetup(t, directory, server);
  await page.goto(server.url + '#identity');
  await page.locator('#identity summary').filter({ hasText: 'secure address and tenant' }).click();
  const identity = page.locator('form[data-form=identity][data-site=invented]');
  // Users and app registrations are managed in the simulator; the form names how many the settings file declares.
  assert.match(await identity.innerText(), /declares 0 users and 1 app registration/);
  await identity.locator('[name=tenantId]').fill('11111111-1111-4111-8111-111111111111');
  await saved(page, () => identity.getByRole('button', { name: 'Save identity & API' }).click());
  const dataverse = (await read()).sites.invented.mirage.dataverse;
  assert.equal(dataverse.tenantId, '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(dataverse.applications, [application], 'declared app registrations are never touched by this form');
  assert.match(await page.locator('#identity').innerText(), /Manage Web API users and app registrations/);

  await page.locator('#personas > summary').click();
  // One website: its form is open already.
  {
    const node = page.locator('#personas details[data-section-key="personas-invented"]');
    if ((await node.getAttribute('open')) === null) await node.locator('summary').click();
  }
  const personas = page.locator('form[data-form=personas][data-site=invented]');
  await personas.locator('[name=maxInstances]').fill('2');
  await saved(page, () => personas.getByRole('button', { name: 'Save', exact: true }).click());
  assert.deepEqual((await read()).sites.invented.mirage.personaContexts, { maxInstances: 2 });
  assert.equal((await read()).sites.invented.mirage.identityProvider, undefined, 'untouched fields stay absent');

  // Secret-bearing keys of the setting editor carry the references-only note.
  await page.locator('#providers > summary').click();
  await page.locator('#providers summary').filter({ hasText: 'More settings' }).click();
  const secrets = page.locator('#providers tr').filter({ has: page.locator('form[data-key=secrets]') });
  assert.match(await secrets.innerText(), /references only/);
  assert.deepEqual(errors, []);
});

test('Lense environment warnings follow project settings and focus follows edits and address errors', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-live-'));
  const file = path.join(directory, 'paqvilo.config.yml');
  const environments = { dev: { url: 'http://127.0.0.1:8787', caution: true } };
  const original = YAML.stringify({
    sourceRoot: '.',
    includeCaution: true,
    sites: { invented: { source: '.', environments } },
  });
  await fs.writeFile(file, original);
  const server = await startSetupServer({ directory, processEnv: {} });
  const { page, errors } = await openSetup(t, directory, server, { width: 320, height: 568 });
  await page.goto(server.url + '#environments');
  const form = page.locator('[data-form=environments]'),
    add = form.locator('[data-add-env]'),
    name = form.locator('[name=env-id]').last(),
    url = form.locator('[name=env-url]').last(),
    save = form.locator('[type=submit]'),
    focused = (locator) => locator.evaluate((node) => node === document.activeElement);
  assert.equal(await form.getByRole('checkbox', { name: /include marked environments/ }).isChecked(), true);
  await add.press('Enter');
  assert.equal(await focused(name), true);
  await name.fill('dev');
  await save.click();
  assert.equal(await focused(name), true);
  await name.fill('second');
  await url.fill('http://127.0.0.1:8788/wrong');
  await save.click();
  assert.equal(await focused(url), true);
  assert.match(await page.getByRole('alert').innerText(), /For second, use the start/);
  await form.locator('[data-remove-env]').last().press('Enter');
  assert.equal(await focused(add), true);
  const selected = form.locator('[name=defaultEnv]');
  await selected.fill('removed');
  await save.click();
  assert.equal(await focused(selected), true);
  await selected.fill('');
  await save.click();
  await setupNotice(page, 'Nothing to save: live environments unchanged.');
  assert.equal(await form.evaluate((node) => node.classList.contains('is-changed')), false);
  assert.equal(await fs.readFile(file, 'utf8'), original);
  // A saved project setting must also update the warning in an unsaved environment draft.
  await name.fill('unsaved');
  await page.goto(server.url + '#settings');
  await page.locator('#settings-include-caution').uncheck();
  await saved(page, () => page.locator('[data-form=settings] [type=submit]').click());
  await page.goto(server.url + '#environments');
  assert.equal(await form.getByRole('checkbox', { name: /skip marked environments/ }).isChecked(), true);
  assert.equal(await name.inputValue(), 'unsaved');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  assert.deepEqual(errors, []);
});

// @test-kind contract+security: setup shows secret references only, never values
test('setting rows show current values, references only for secrets, and Settings reflect the file', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-values-'));
  const file = path.join(directory, 'paqvilo.config.yml'),
    projectFile = path.join(directory, 'alpha.project.yml');
  const secrets = { 'invented-vault/api-key': { source: 'environment', variable: 'INVENTED_PRIVATE_VARIABLE' } };
  await fs.writeFile(projectFile, 'version: 2\nportals: []\n');
  await fs.writeFile(
    file,
    YAML.stringify({
      sourceRoot: '.',
      defaultSite: 'invented',
      includeCaution: true,
      sourceMaps: true,
      editor: 'code',
      defaults: { mirage: { simulation: { level: 'dry-run' } } },
      sites: {
        invented: {
          webFiles: { enabled: true },
          mirage: {
            port: 0,
            runtime: { kind: 'dataverse-api' },
            dataverse: { enabled: true },
            secrets,
            project: './alpha.project.yml',
          },
        },
      },
    }),
  );
  const server = await startSetupServer({ directory, processEnv: {} });
  const { page, errors } = await openSetup(t, directory, server);
  await page.goto(server.url + '#settings');
  assert.equal(await page.locator('#settings-include-caution').isChecked(), true, 'includeCaution reflects the file');
  await page.locator('#settings summary').filter({ hasText: 'Browser profile' }).click();
  assert.equal(await page.locator('#settings-source-maps').isChecked(), true);
  assert.equal(await page.locator('#settings-editor').inputValue(), 'code');
  const before = await fs.readFile(file, 'utf8');
  await page.locator('form[data-form=settings]').getByRole('button', { name: 'Save', exact: true }).click();
  await setupNotice(page, 'Nothing to save');
  assert.equal(await fs.readFile(file, 'utf8'), before, 'an unchanged Settings form writes nothing');

  // A mapping row shows its current value; submitting it unchanged writes nothing.
  await page.locator('#runtime-configuration > summary').click();
  await page.locator('#runtime-configuration summary').filter({ hasText: 'More settings · What to run' }).click();
  const defaults = page.locator('form[data-form=setting][data-key=defaults]');
  // Shown as the YAML it is typed in.
  assert.equal(await defaults.locator('[name=value]').inputValue(), 'mirage:\n  simulation:\n    level: dry-run');
  await defaults.getByRole('button', { name: 'Save setting defaults' }).click();
  await setupNotice(page, 'Nothing to save: defaults is unchanged');
  assert.equal(await fs.readFile(file, 'utf8'), before);

  // Secret references are names and kinds only; the verbatim YAML editor is the one place showing the document.
  await page.locator('#providers > summary').click();
  await page.locator('#providers summary').filter({ hasText: 'More settings' }).click();
  const row = page.locator('#providers tr').filter({ hasText: 'invented-vault/api-key' });
  assert.match(await row.innerText(), /invented-vault\/api-key · environment variable[\s\S]*references only/i);
  assert.equal(
    await page.locator('form[data-key=secrets][data-site=invented]').count(),
    0,
    'no replace or delete control for references',
  );
  assert.equal(
    await page.evaluate(() =>
      [...document.querySelectorAll('#content *:not(textarea)')].some((node) =>
        [...node.childNodes].some(
          (child) => child.nodeType === 3 && child.textContent.includes('INVENTED_PRIVATE_VARIABLE'),
        ),
      ),
    ),
    false,
  );

  // A linked-project finding opens that document in the Settings file section.
  await page
    .locator('#overview .findings li')
    .filter({ hasText: 'portal source is required' })
    .getByRole('link', { name: 'Review' })
    .click();
  assert.equal(await page.locator('#advanced').evaluate((node) => node.open), true);
  assert.equal(await page.locator('#yaml-layer').inputValue(), 'project:invented');
  assert.match(await page.locator('#advanced textarea.yaml').inputValue(), /portals: \[\]/);
  assert.deepEqual(errors, []);
});
