// @test-kind contract: choose and save startup presets with isolated Setup files and controlled local preview replies.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { sharedAdminBrowser } from '../mirage/test-browser/shared-browser.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { startSetupServer } from '../lense/setup/server.mjs';
import { setupNotice } from './helpers/setup-notice.mjs';
import { loadProjectConfig } from '../mirage/lib/project-config.mjs';
import { startupPresetChoice } from '../mirage/lib/config-keys.mjs';
import { createSimulator } from '../mirage/api.mjs';
import { prepareDemo } from '../lense/commands/demo.mjs';
import { catalogueArgs } from '../lense/commands/mirage.mjs';
import { catalogueFolders, loadCatalogue, resolveMirageConfig } from '../lense/config.mjs';

const pageFor = sharedAdminBrowser();

/** The startup preset as options of createSimulator, which has none for where the choice came from. */
function presetOptions(args, configuration) {
  const { preset, presetMode, presetConfiguration } = startupPresetChoice(args, configuration);
  return { preset, presetMode, presetConfiguration };
}

test('Power Pages startup selection leaves the running data intact and takes effect on restart', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-portal-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const directory = path.join(root, 'example');
  await prepareDemo(directory);
  const config = path.join(directory, 'paqvilo.config.yml');
  const start = () => {
    const catalogue = loadCatalogue({ config }, {});
    const site = catalogue.sites.example;
    const mirageConfig = resolveMirageConfig(site.mirage, catalogueFolders(catalogue));
    return createSimulator({
      sourceDir: site.sourceDir,
      solutionRoots: mirageConfig.solutionRoots,
      dataPacks: mirageConfig.dataPacks,
      setup: { config, site: 'example', processEnv: {} },
      watch: false,
      port: 0,
      stateFile: path.join(directory, 'state.json'),
      ...presetOptions(catalogueArgs({ mirageConfig }, {}), { catalogue: mirageConfig }),
    });
  };
  const first = await start();
  try {
    assert.equal(first.store.tableRows('account').length, 12);
    const page = await pageFor(t, first.setupUrl);
    await page.goto(first.setupUrl);
    await page.locator('#quick-data [data-quick-edit=data]').first().click();
    const form = page.locator('[data-form=quick-data]');
    const select = form.locator('[name=preset]');
    assert.equal(await select.inputValue(), 'example-demo');
    assert.match(await form.innerText(), /12 accounts, 24 contacts/);
    assert.equal(await form.locator('[name=presetMode]').inputValue(), 'bootstrap');
    await select.selectOption('empty-local');
    await form.locator('[name=presetMode]').selectOption('always');
    await form.getByRole('button', { name: 'Save' }).click();
    await setupNotice(page, /^Saved\./);
    assert.equal(first.store.tableRows('account').length, 12);
    assert.equal((await (await fetch(first.setupUrl + 'api/status')).json()).runtime.restartRequired, true);
  } finally {
    await first.close();
  }
  const second = await start();
  owner.add(() => second.close());
  assert.equal(second.store.tableRows('account').length, 0);
  const actual = await (await fetch(second.url + '/_sim/api/status')).json();
  assert.deepEqual(actual.startupPreset, { name: 'empty-local', mode: 'always', applied: true });
});

test('standalone preview uses the saved project startup ID and mode after restart', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-startup-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(directory, 'mirage.project.yml');
  await fs.writeFile(file, 'version: 2\nruntime:\n  kind: dataverse-api\n');
  const start = async () => {
    const project = await loadProjectConfig(file);
    return createSimulator({
      runtime: project.runtime,
      projectRoot: directory,
      solutionRoots: [],
      setup: { project: file, processEnv: {} },
      watch: false,
      port: 0,
      stateFile: path.join(directory, 'state.json'),
      dataverse: { enabled: true, tls: false, tds: { enabled: false } },
      ...presetOptions({}, { project }),
    });
  };
  const first = await start();
  try {
    const url = first.adminOrigin + '/_setup/';
    const page = await pageFor(t, url);
    await page.goto(url);
    await page.locator('#quick-data [data-quick-edit=data]').first().click();
    const form = page.locator('[data-form=quick-data]');
    assert.equal(await form.locator('option[value=empty-local]').count(), 1);
    await form.locator('[name=preset]').selectOption('empty-local');
    await form.locator('[name=presetMode]').selectOption('always');
    await form.getByRole('button', { name: 'Save' }).click();
    await setupNotice(page, /^Saved\./);
    const status = await (await fetch(url + 'api/status')).json();
    assert.equal(status.runtime.restartRequired, true);
    assert.equal((await (await fetch(first.adminOrigin + '/_sim/api/status')).json()).startupPreset.name, null);
  } finally {
    await first.close();
  }
  const second = await start();
  owner.add(() => second.close());
  const actual = await (await fetch(second.adminOrigin + '/_sim/api/status')).json();
  assert.deepEqual(actual.startupPreset, { name: 'empty-local', mode: 'always', applied: true });
});

test('switching ready previews of the same site refreshes startup choices and preserves other drafts', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-switch-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const config = path.join(directory, 'paqvilo.config.yml');
  await fs.writeFile(
    config,
    YAML.stringify({ sourceRoot: '.', defaultSite: 'demo', sites: { demo: { source: '.' } } }),
  );
  const server = await startSetupServer({ directory, config, processEnv: {} });
  owner.add(server.close);
  const page = await pageFor(t, server.url);
  await page.addInitScript(() => localStorage.setItem('paqvilo-setup-view', 'all'));
  let id = 'first';
  const sessions = ['first', 'second'].map((sourceProfile, i) => ({
    pid: 100 + i,
    site: 'demo',
    url: 'http://127.0.0.1:' + (8980 + i),
    sourceProfile,
    ready: true,
  }));
  await page.route('**/_setup/api/preview', (route) =>
    route.fulfill({
      json: { sessions: sessions.map((session) => ({ ...session, profileMismatch: session.sourceProfile !== id })) },
    }),
  );
  await page.route('**/_setup/api/runtime/status*', (route) => route.fulfill({ json: { presets: [{ id }] } }));
  await page.route('**/_setup/api/runtime/packs*', (route) => route.fulfill({ json: { packs: [] } }));
  await page.route('**/_setup/api/runtime/dashboard*', (route) => route.fulfill({ json: { nodes: [] } }));
  await page.goto(server.url + '#advanced');
  const picker = page.locator('[data-form=data] select[name=preset]');
  await picker.locator('[value=first]').waitFor({ state: 'attached' });
  const draft = page.locator('[data-form=yaml] textarea');
  await draft.fill('# unsaved');
  id = 'second';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await picker.locator('[value=second]').waitFor({ state: 'attached' });
  assert.equal(await picker.locator('[value=first]').count(), 0);
  assert.equal(await draft.inputValue(), '# unsaved');
  assert.match(await page.locator('#setup-state').textContent(), /second/);
});

async function setup(t, { project = false, site = {}, personal, defaults = {} } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-presets-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(directory, project ? 'mirage.project.yml' : 'paqvilo.config.yml');
  const authored = project
    ? { version: 2, runtime: { kind: 'dataverse-api' }, preset: 'older', presetMode: 'always' }
    : {
        sourceRoot: '.',
        defaultSite: 'demo',
        defaults: { mirage: defaults },
        sites: { demo: { source: '.', mirage: { dataPacks: ['./pack.mjs'], ...site } } },
      };
  await fs.writeFile(file, YAML.stringify(authored));
  if (personal)
    await fs.writeFile(
      path.join(directory, 'paqvilo.config.local.yml'),
      YAML.stringify({ sites: { demo: { mirage: personal } } }),
    );
  await fs.writeFile(path.join(directory, 'pack.mjs'), '// invented\n');
  const server = await startSetupServer({
    directory,
    project: project ? file : undefined,
    processEnv: {},
    runtime: { product: 'Mirage' },
  });
  owner.add(server.close);
  let page;
  owner.add(() => page?.unrouteAll({ behavior: 'wait' }));
  page = await pageFor(t, server.url, { viewport: { width: 320, height: 720 }, hasTouch: true });
  const presets = [
    { id: 'clean', name: 'Empty tables', description: 'Start from scratch' },
    {
      id: 'starter',
      name: 'Shared',
      pack: 'demo',
      description: 'Twelve sample records <img src=x>',
      configurationPreset: 'twelve',
    },
    { id: 'other', name: 'Shared', pack: 'demo', description: 'Empty queue' },
    { id: 'blocked', name: 'Missing', available: false, unavailableReason: 'Install the missing pack' },
    { id: 'repeat', name: 'A' },
    { id: 'repeat', name: 'B' },
    { id: '.', name: 'invalid' },
    { id: '..', name: 'invalid' },
    { id: 'legacy', name: 'Legacy', description: 'token=private', configurationPreset: { private: 'private' } },
  ];
  const status = {
    presets,
    linkedPresetConfiguration: !project,
    startupPreset: { name: 'older', mode: 'bootstrap', applied: false },
    lastAppliedPreset: { id: 'other', via: 'manual' },
  };
  await page.route('**/_sim/api/status', (route) => route.fulfill({ json: status }));
  await page.route('**/_sim/api/packs', (route) =>
    route.fulfill({ json: { packs: [{ id: 'demo', name: 'Demo module' }], library: presets.slice(1, 3) } }),
  );
  await page.route('**/_sim/api/dashboard*', (route) => route.fulfill({ json: { nodes: [] } }));
  await page.goto(server.url);
  const edit = page.locator('#quick-data [data-quick-edit=data]').first();
  await edit.tap();
  const form = page.locator('[data-form=quick-data]');
  const select = form.locator('select[name=preset]');
  const read = async () => YAML.parse(await fs.readFile(file, 'utf8'));
  return { page, form, select, read, presets, edit, file };
}

test('Quick setup leaves project data unselected and distinguishes same-name, blocked and duplicated presets', async (t) => {
  const { page, form, select, read, edit } = await setup(t);
  assert.equal(await select.inputValue(), '');
  assert.equal(await select.locator('option[value=repeat]:disabled').count(), 1);
  assert.equal(await select.locator('option[value="."],option[value=".."]').count(), 0);
  assert.equal(await select.locator('option[value=blocked]:disabled').count(), 1);
  assert.match(await form.innerText(), /Install the missing pack/);
  assert.match(await form.innerText(), /Last applied.*other/i);
  assert.match(await form.innerText(), /older.*skipped/i);
  assert.equal(await select.locator('option').nth(1).getAttribute('value'), 'starter');
  await select.focus();
  // macOS opens the native menu on ArrowDown. Type the first letter of Shared to select it by keyboard.
  await page.keyboard.press(process.platform === 'darwin' ? 's' : 'ArrowDown');
  assert.equal(await select.inputValue(), 'starter');
  assert.match(await form.innerText(), /Twelve sample records <img src=x>/);
  assert.equal(await form.locator('img').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  const linked = form.locator('[name=presetConfiguration]');
  assert.equal(await linked.isChecked(), false);
  await linked.check();
  await select.selectOption('other');
  assert.equal(await linked.count(), 0);
  await select.selectOption('legacy');
  assert.equal(await linked.count(), 0);
  assert.doesNotMatch(await form.innerHTML(), /private/);
  await select.selectOption('starter');
  assert.equal(await linked.isChecked(), false);
  await form.getByRole('button', { name: 'Cancel' }).click();
  await edit.tap();
  assert.equal(await select.inputValue(), '');
  await select.selectOption('starter');
  await linked.check();
  await form.getByRole('button', { name: 'Save' }).tap();
  await setupNotice(page, /^Saved\./);
  assert.deepEqual((await read()).sites.demo.mirage, {
    dataPacks: ['./pack.mjs'],
    preset: 'starter',
    presetMode: 'bootstrap',
    presetConfiguration: 'apply',
  });
});

test('Quick setup keeps a missing project choice, handles stale replies and saves standalone startup even without modules', async (t) => {
  const { page, form, select, read, presets } = await setup(t, { project: true });
  assert.equal(await select.count(), 1);
  assert.equal(await select.inputValue(), 'older');
  assert.equal(await select.locator('option[value=older]:disabled').count(), 1);
  assert.equal(await form.locator('[name=presetConfiguration]').count(), 0);
  await select.selectOption('clean');
  await form.locator('[name=presetMode]').selectOption('bootstrap');
  presets[0].available = false;
  const save = form.getByRole('button', { name: 'Save' });
  await save.tap();
  await setupNotice(page, /Refresh status/);
  assert.equal((await read()).preset, 'older');
  assert.equal(await select.inputValue(), 'clean');
  presets[0].available = true;
  await save.tap();
  await setupNotice(page, /^Saved\./);
  assert.deepEqual(await read(), {
    version: 2,
    runtime: { kind: 'dataverse-api' },
    preset: 'clean',
    presetMode: 'bootstrap',
  });
  await page.reload();
  await page.locator('#quick-data [data-quick-edit=data]').first().tap();
  assert.equal(await select.inputValue(), 'clean');
});

test('an empty list or failed read preserves startup choices when the persistence level changes', async (t) => {
  const site = { preset: 'starter', presetConfiguration: 'apply', presetMode: 'bootstrap' };
  const { page, form, presets, read, edit } = await setup(t, { site });
  presets.length = 0;
  await page.reload();
  await edit.tap();
  assert.equal(await form.locator('[name^=preset]').count(), 0);
  await page.route('**/_sim/api/status', (route) => route.fulfill({ status: 503, json: { error: 'unavailable' } }));
  await page.reload();
  await edit.tap();
  assert.equal(await form.locator('[name^=preset]').count(), 0);
  assert.match(await form.innerText(), /Refresh status/);
  await form.locator('[name=level][value=dry-run]').check();
  await form.getByRole('button', { name: 'Save' }).click();
  await setupNotice(page, /^Saved\./);
  assert.deepEqual((await read()).sites.demo.mirage, {
    dataPacks: ['./pack.mjs'],
    ...site,
    simulation: { level: 'dry-run' },
  });
});

test('a catalogue clear masks the inherited preset without writing an implicit mode', async (t) => {
  const { page, form, select, read, file } = await setup(t, { defaults: { preset: 'starter' } });
  assert.equal(await select.inputValue(), 'starter');
  await select.selectOption('');
  await form.getByRole('button', { name: 'Save' }).click();
  await setupNotice(page, /^Saved\./);
  assert.deepEqual((await read()).sites.demo.mirage, { dataPacks: ['./pack.mjs'], preset: null });
  assert.equal(loadCatalogue({ config: file }, {}).sites.demo.mirage.preset, null);
});

test('a personal opt-in cannot silently override a shared change to data-only', async (t) => {
  const { page, form, read } = await setup(t, {
    site: { preset: 'starter' },
    personal: { presetConfiguration: 'apply' },
  });
  await form.locator('[name=presetConfiguration]').uncheck();
  await form.getByRole('button', { name: 'Save' }).click();
  await setupNotice(page, /personal settings override/);
  assert.deepEqual((await read()).sites.demo.mirage, { dataPacks: ['./pack.mjs'], preset: 'starter' });
});

test('invalid saved links require an explicit data-only correction before an every-start change', async (t) => {
  const { page, form, read } = await setup(t, {
    site: { preset: 'legacy', presetConfiguration: 'apply', presetMode: 'bootstrap' },
  });
  await form.locator('[name=presetMode]').selectOption('always');
  const save = form.getByRole('button', { name: 'Save' });
  await save.click();
  await setupNotice(page, /Linked settings are unavailable/);
  assert.equal((await read()).sites.demo.mirage.presetMode, 'bootstrap');
  await form.locator('[name=discardPresetConfiguration]').check();
  await save.click();
  await setupNotice(page, /^Saved\./);
  assert.deepEqual((await read()).sites.demo.mirage, {
    dataPacks: ['./pack.mjs'],
    preset: 'legacy',
    presetConfiguration: 'data-only',
    presetMode: 'always',
  });
});

test('clearing sample data modules in an extending project keeps the catalogue module off after reload', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-module-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const project = path.join(directory, 'mirage.project.yml');
  const catalogue = path.join(directory, 'paqvilo.config.yml');
  const shared = YAML.stringify({
    sites: { demo: { mirage: { runtime: { kind: 'dataverse-api' }, dataPacks: ['./pack.mjs'] } } },
  });
  await fs.writeFile(catalogue, shared);
  await fs.writeFile(project, 'version: 2\nextends: ./paqvilo.config.yml\nsite: demo\n');
  await fs.writeFile(path.join(directory, 'pack.mjs'), '// invented\n');
  const server = await startSetupServer({ directory, project, processEnv: {} });
  owner.add(server.close);
  const page = await pageFor(t, server.url);
  await page.goto(server.url + '#advanced');
  const form = page.locator('form[data-form=data]');
  const open = async () => {
    await page
      .getByRole('navigation', { name: 'Setup stages' })
      .getByRole('link', { name: /Sample data/ })
      .click();
    return form.locator('[name=packs]');
  };
  const packs = await open();
  assert.match(await packs.inputValue(), /pack\.mjs/);
  await packs.fill('');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await setupNotice(page, /^Saved\./);
  assert.deepEqual((await loadProjectConfig(project)).dataPacks, []);
  assert.equal(await fs.readFile(catalogue, 'utf8'), shared);
  await page.reload();
  assert.equal(await (await open()).inputValue(), '');
});
