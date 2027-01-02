// @test-kind contract: local setup journeys, configuration revision handling and owned workspace lifecycle.
import { makeTemporaryDirectory, drainFixture, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import YAML from 'yaml';
import { prepareDemo } from '../lense/commands/demo.mjs';
import { prepareProject } from '../lense/project-scaffold.mjs';
import { startSetupServer } from '../lense/setup/server.mjs';
import { createSimulator } from '../mirage/server.mjs';
import { startOnFreePort } from './helpers/debug-port.mjs';
import { setupNotice } from './helpers/setup-notice.mjs';
import { browserClosed, stopOwnedChild } from './helpers/workspace-task.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../test/helpers/bounded-command.mjs';
import { captureBrowserUiCoverage } from '../test/helpers/browser-ui-coverage.mjs';
import { sourceProfileWorkspace } from '../test/helpers/setup-source-profiles.mjs';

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
const channel = process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
const browserOptions = { headless: true, channel: channel === 'chromium' ? undefined : channel };
let browser;
before(async () => {
  browser = await chromium.launch(browserOptions);
});
after(() => browser?.close());
// Call after temporary(t): the context closes with the test's other resources, once the page's route handlers have
// ended. A handler that a background poll started would otherwise read its response after the context disposed it.
async function newPage(t, setupUrl, options) {
  const context = await browser.newContext(options),
    page = await context.newPage();
  t.resources.push(async () => {
    try {
      await page.unrouteAll({ behavior: 'wait' });
    } finally {
      await context.close();
    }
  });
  if (setupUrl) t.resources.push(await captureBrowserUiCoverage(page, setupUrl));
  return page;
}
async function temporary(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-browser-'));
  t.resources = [];
  // Hang guard only: the drain waits for owned processes to stop; a hook gets the lane timeout without its own.
  t.after(
    async () => {
      await drainFixture(t.resources.toReversed());
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
    { timeout: SCENARIO_HANG_GUARD_MS },
  );
  return directory;
}

test('setup fixture drains its browser after a sibling resource close fails and retains its directory', async (t) => {
  const hooks = [],
    context = { after: (hook) => hooks.push(hook) },
    owner = ownedFixture(t);
  let page, directory;
  owner.add(() => page?.context().close());
  owner.remove(() => directory && fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  directory = await temporary(context);
  page = await newPage(context);
  const failure = Error('Invented setup sibling close failure');
  context.resources.push(() => {
    throw failure;
  });
  await assert.rejects(hooks[0](), (error) => error === failure);
  assert.equal(page.isClosed(), true);
  assert.equal((await fs.stat(directory)).isDirectory(), true, 'failed draining retains fixture state');
});
// @test-kind tooling: the setup fixture owns the route handlers its page started; a handler is held until the fixture drains or the context closes, whichever comes first.
test('setup fixture lets a held route handler end before it closes the context', async (t) => {
  const hooks = [],
    context = { after: (hook) => hooks.push(hook) },
    held = Promise.withResolvers(),
    release = Promise.withResolvers(),
    events = [];
  let cleanup;
  const owner = ownedFixture(t);
  owner.add(() => release.resolve());
  owner.add(() => (cleanup ??= hooks[0]?.()));
  await temporary(context);
  const page = await newPage(context),
    unrouteAll = page.unrouteAll.bind(page);
  let behavior;
  t.mock.method(page, 'unrouteAll', (...options) => {
    behavior = options[0]?.behavior;
    release.resolve();
    return unrouteAll(...options);
  });
  page.context().on('close', () => {
    events.push('context closed');
    release.resolve();
  });
  await page.route('**/held', async (route) => {
    held.resolve();
    await release.promise;
    await route.fulfill({ json: {} }).then(
      () => events.push('handler ended'),
      () => events.push('handler failed'),
    );
  });
  await page.evaluate(() => {
    fetch('http://127.0.0.1:9/held').catch(() => {});
  });
  await held.promise;
  cleanup = hooks[0]();
  await cleanup;
  assert.equal(behavior, 'wait', 'the fixture waits for its route handlers');
  assert.deepEqual(events, ['handler ended', 'context closed']);
});
async function localGit(directory, source) {
  await fs.cp(source, directory, { recursive: true });
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-C', directory, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: 'pipe',
      // Repository variables of a calling Git process would redirect these commands.
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    });
  git('init', '--quiet');
  git('add', '.');
  git(
    '-c',
    'user.name=Setup Fixture',
    '-c',
    'user.email=fixture@example.test',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=disabled-fixture-hooks',
    'commit',
    '--quiet',
    '-m',
    'Fixture export',
  );
}
async function saveForm(page, form) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) => response.url().endsWith('/_setup/api/config') && response.request().method() === 'POST',
    ),
    form.locator('button[type=submit]').click(),
  ]);
  assert.equal(response.ok(), true, await response.text());
  await setupNotice(page, /^Saved\./);
}

test('background preview polling preserves an unsaved settings draft', async (t) => {
  const work = await temporary(t);
  await prepareProject(work, { name: 'draft-poll', noPack: true });
  const server = await startSetupServer({ directory: work, processEnv: {} });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url);
  await allSettings(page);
  await page.goto(server.url + '#settings');
  await page.waitForFunction(() => document.querySelector('#content')?.getAttribute('aria-busy') === null);
  const input = page.locator('form[data-form=settings] [name=sourceRoot]');
  await input.fill('./unsaved-draft');
  const response = page.waitForResponse((item) => item.url().endsWith('/_setup/api/preview'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await (await response).finished();
  // The page handles that answer in a task queued when its body arrived. An answer the page requests now is delivered
  // by the same queue after it, so the handling (and any repaint of the form) has run when this returns.
  await page.evaluate(() =>
    fetch('/_setup/api/preview', { headers: { accept: 'application/json' } }).then((r) => r.json()),
  );
  assert.equal(await input.inputValue(), './unsaved-draft');
});

// ---- Presses and repaints. A repaint replaces the pressed control, and a click whose press began on a replaced node
// is lost; these cases hold the answer that repaints until the control is pressed.
const GATE = 'x-paqvilo-test-gate';
const YAML_SAVE = 'form[data-form=yaml] button[type=submit]';
const noPreview = (data) => ({ ...data, sessions: [] });
// A preview found running for the site "example"; its live views are read through the relay, answered below.
const livePreview = (data) => ({ ...data, sessions: [{ site: 'example', ready: true, url: 'http://127.0.0.1:9/' }] });
const isRelay = (name) => (response) => new URL(response.url()).pathname === `/_setup/api/runtime/${name}`;
/**
 * Holds the page's preview polls. Install before goto: the status read while loading passes, every later poll waits
 * for handled(). Relay reads of a found preview are refused at once unless `relay` routes them.
 */
async function holdPreviewPolls(t, page, { relay } = {}) {
  const queue = [];
  let arrived = null,
    loaded = false,
    closed = false;
  t.resources.push(() => {
    closed = true;
    for (const release of queue.splice(0)) release(null);
  });
  await page.route('**/_setup/api/runtime/**', (route) =>
    relay ? relay(route) : route.fulfill({ status: 503, json: { error: { message: 'No fixture runtime.' } } }),
  );
  await page.route('**/_setup/api/preview', async (route) => {
    const request = route.request();
    if (closed || !loaded || request.method() !== 'GET' || request.headers()[GATE]) {
      loaded ||= request.method() === 'GET' && !request.headers()[GATE];
      return route.continue();
    }
    const answer = await new Promise((resolve) => {
      queue.push(resolve);
      arrived?.();
      arrived = null;
    });
    if (!answer) return route.continue().catch(() => {});
    const response = await route.fetch();
    await route.fulfill({ response, json: answer(await response.json()) });
  });
  return {
    /** Answers the next poll with answer(server answer) and resolves once the page has handled it. */
    async handled(answer = (data) => data, { relayed = false } = {}) {
      if (!queue.length) {
        const arrival = new Promise((resolve) => {
          arrived = resolve;
        });
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await arrival;
      }
      const answered = page.waitForResponse(
          (item) => item.url().endsWith('/_setup/api/preview') && !item.request().headers()[GATE],
        ),
        // A change of the found preview rereads its status and packs before the page repaints.
        reads = relayed ? Promise.all(['status', 'packs'].map((name) => page.waitForResponse(isRelay(name)))) : null;
      queue.shift()(answer);
      await (await answered).finished();
      await reads;
      await gate(page);
    },
  };
}
// The page handles an answer in a task queued when its body arrived; an answer it requests now arrives after it, so
// the handling (and any repaint) has run when this returns.
const gate = (page) =>
  page.evaluate(
    (header) =>
      fetch('/_setup/api/preview', { headers: { accept: 'application/json', [header]: '1' } }).then((r) => r.json()),
    GATE,
  );
/** Counts configuration writes; each waits until the returned release(). */
async function holdWrites(t, page) {
  const writes = { count: 0 };
  let release;
  const saving = new Promise((resolve) => {
    release = resolve;
  });
  t.resources.push(() => release());
  await page.route('**/_setup/api/config', async (route) => {
    writes.count++;
    await saving;
    await route.continue();
  });
  writes.release = release;
  return writes;
}
async function pointerDownOn(page, locator) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
}
/** After the press ended on the YAML Save: it started saving, the save succeeds and wrote once. */
async function assertSavedOnce(page, writes, end) {
  const response = page.waitForResponse(
    (item) => item.url().endsWith('/_setup/api/config') && item.request().method() === 'POST',
  );
  await end();
  assert.equal(await page.locator('#content').getAttribute('aria-busy'), 'true', 'the pressed Save started saving');
  writes.release();
  assert.equal((await response).ok(), true);
  await setupNotice(page, /^Saved\./);
  assert.equal(writes.count, 1);
}
const markSave = (page) =>
  page.evaluate((selector) => {
    globalThis.markedSave = document.querySelector(selector);
  }, YAML_SAVE);
const markedSaveShown = (page) => page.evaluate(() => globalThis.markedSave.isConnected);
async function advancedPage(t, sites) {
  const work = await temporary(t);
  await prepareProject(work, { name: 'press-poll', noPack: true, ...(sites ? { sites } : {}) });
  const server = await startSetupServer({ directory: work, processEnv: {} });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url);
  await allSettings(page);
  return { page, server, work };
}
const opened = (page) =>
  page.waitForFunction(() => document.querySelector('#content')?.getAttribute('aria-busy') === null);

async function holdPreviewPoll(t, page, preview) {
  const polling = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.resources.push(() => resume.resolve());
  await page.route(
    '**/_setup/api/preview',
    async (route) => {
      const json = preview();
      polling.resolve(route.request());
      await resume.promise;
      await route.fulfill({ json });
    },
    { times: 1 },
  );
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  return { oldPoll: await polling.promise, resume };
}

test('saving a source profile discovers its running preview despite a pending background poll', async (t) => {
  const { directory } = await sourceProfileWorkspace(t);
  const server = await startSetupServer({ directory, processEnv: {} });
  t.resources = [() => server.close()];
  ownedFixture(t).add(() => drainFixture(t.resources.toReversed()));
  const page = await newPage(t, server.url);
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2030-01-01T00:01:00Z'));
  let selected = false;
  const preview = () => ({
    sessions: [
      {
        site: 'example',
        env: 'test',
        sourceProfile: 'current',
        profileMismatch: !selected,
        pid: 222,
        ready: true,
        owned: true,
        url: 'http://127.0.0.1:9/',
      },
    ],
  });
  await page.route('**/_setup/api/preview', (route) => route.fulfill({ json: preview() }));
  await page.route('**/_setup/api/runtime/**', (route) =>
    route.fulfill({ json: { modelDrivenApps: [{ id: 'current-app' }], nodes: [], packs: [] } }),
  );
  await page.goto(server.url + '#portals');
  await opened(page);
  const form = page.locator('form[data-form="source-profile"][data-key="test"]');
  await form.locator('select').selectOption('current');
  const { oldPoll, resume } = await holdPreviewPoll(t, page, preview);
  selected = true;
  await form.evaluate((element) => element.requestSubmit());
  await setupNotice(page, /^Saved\./);
  assert.equal(await page.locator('#app-options option[value="current-app"]').count(), 1);
  assert.equal(await page.locator('[data-preview=restart]').count(), 1);
  assert.match(await page.locator('#notice').textContent(), /Restart the preview/);
  resume.resolve();
  assert.equal(await oldPoll.response(), null, 'Save cancelled the earlier poll');
});

// @test-kind contract: a requirements check belongs to the preview that answered it, even on a manual refresh.
test('Refresh status keeps requirements for the same preview and clears completed and pending checks on restart', async (t) => {
  const { page, server, work } = await advancedPage(t, ['example', 'second']);
  // Only Refresh status should discover the restart, not the periodic preview poll.
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2030-01-01T00:01:00Z'));
  let pid = 111;
  const release = Promise.withResolvers();
  t.resources.push(() => release.resolve());
  const preview = () => ({
    sessions: [
      { site: 'example', sourceProfile: 'current', ready: true, url: 'http://127.0.0.1:9/', pid },
      { site: 'second', sourceProfile: 'current', ready: true, url: 'http://127.0.0.1:10/', pid: 444 },
    ],
  });
  await page.route('**/_setup/api/preview', (route) => route.fulfill({ json: preview() }));
  await page.route('**/_setup/api/runtime/**', async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith('/preflight')) return route.fulfill({ json: { nodes: [] } });
    const owner = url.searchParams.get('pid');
    if (owner === '222') await release.promise;
    await route.fulfill({
      json: {
        summary: { total: 1, satisfied: 1, blocking: 0 },
        requirements: [{ id: 'table:example-' + owner, status: 'satisfied', message: 'ready' }],
      },
    });
  });
  const idle = () => page.locator('#content:not([aria-busy])').waitFor({ state: 'attached' });
  await page.goto(server.url + '#advanced');
  await idle();
  const result = page.locator('#setup-check-result');
  const submit = page.locator('#setup-check button[type=submit]');
  const check = () => page.locator('#setup-check').evaluate((form) => form.requestSubmit());
  const refresh = async (expected = pid) => {
    const status = page.waitForResponse(isRelay('status'));
    await page.locator('#refresh').evaluate((button) => button.click());
    assert.equal(new URL((await status).url()).searchParams.get('pid'), String(expected));
    await idle();
  };
  await check();
  await result.getByText('table:example-111').waitFor({ state: 'attached' });
  await refresh();
  assert.match(await result.textContent(), /table:example-111/);
  // A background poll started before the restart still has the previous preview's identity.
  const { oldPoll, resume } = await holdPreviewPoll(t, page, preview);
  pid = 222;
  await refresh();
  resume.resolve();
  assert.equal(await oldPoll.response(), null, 'Refresh cancelled the earlier poll');
  assert.equal(await result.textContent(), '');

  const started = page.waitForRequest((request) => new URL(request.url()).pathname.endsWith('/preflight'));
  await check();
  const pending = await started;
  assert.equal(await submit.isEnabled(), false);
  assert.equal(await page.getByRole('button', { name: 'About Strict mode', includeHidden: true }).isEnabled(), true);
  assert.match(await result.textContent(), /Checking preview requirements/);
  pid = 333;
  await refresh();
  assert.equal(await submit.isEnabled(), true);
  release.resolve();
  assert.equal(await pending.response(), null, 'the previous preview check was aborted');
  assert.equal(await result.textContent(), '');

  // Both previews stay running while another editor changes the project's default site.
  await check();
  await result.getByText('table:example-333').waitFor({ state: 'attached' });
  const file = path.join(work, 'paqvilo.config.yml');
  const config = YAML.parse(await fs.readFile(file, 'utf8'));
  config.defaultSite = 'second';
  await fs.writeFile(file, YAML.stringify(config));
  await refresh(444);
  assert.equal(await result.textContent(), '');
});

async function catalogueDrafts(t, personal, processEnv = {}) {
  const work = await temporary(t);
  const file = path.join(work, 'paqvilo.config.yml'),
    local = path.join(work, 'paqvilo.config.local.yml');
  const dev = {
    url: 'http://127.0.0.1:8787',
    deploymentProfile: 'demo',
    expectedBranch: { '*': 'main', scripts: 'stable' },
  };
  const site = { source: '.', defaultEnv: 'dev', environments: { dev } };
  await fs.writeFile(file, YAML.stringify({ sites: { portal: site } }));
  if (personal) await fs.writeFile(local, YAML.stringify(personal));
  const server = await startSetupServer({ directory: work, processEnv });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url);
  await allSettings(page);
  await page.goto(server.url + '#environments');
  await opened(page);
  const show = async (name, filter = '') => {
    const form = page.locator('form[data-form=' + name + ']' + filter);
    await form.evaluate((node) => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement)
        if (parent.matches('details')) parent.open = true;
    });
    return form;
  };
  return {
    page,
    show,
    site,
    local,
    read: async () => YAML.parse(await fs.readFile(file, 'utf8')),
  };
}

test('Live environments keeps a conflicting draft separate from newer file edits and unrelated drafts', async (t) => {
  const { page, show, site, read } = await catalogueDrafts(t);
  const environments = await show('environments'),
    settings = await show('settings'),
    yaml = await show('yaml');
  const start = environments.locator('[name=startPath]'),
    folder = settings.locator('[name=sourceRoot]');
  await start.fill('/workspace/');
  await folder.fill('unsaved');
  site.environments.dev.caution = true;
  site.environments.test = 'http://127.0.0.1:8788';
  await yaml.locator('textarea').fill(YAML.stringify({ sites: { portal: site } }));
  await saveForm(page, yaml);
  await environments.locator('button[type=submit]').click();
  await opened(page);
  assert.deepEqual((await read()).sites.portal, site);
  assert.equal(await start.inputValue(), '/workspace/');
  assert.match(await environments.innerText(), /changed.*copy/i);
  await environments.getByRole('button', { name: 'Load saved values' }).click();
  assert.equal(await start.inputValue(), '/');
  assert.equal(await environments.locator('[name=env-caution]').first().isChecked(), true);
  assert.equal(await environments.locator('[name=env-id]').count(), 2);
  assert.equal(await folder.inputValue(), 'unsaved');
  await start.fill('/workspace/');
  await saveForm(page, environments);
  assert.deepEqual((await read()).sites.portal, { ...site, startPath: '/workspace/' });
  assert.equal(await folder.inputValue(), 'unsaved');
  await saveForm(page, settings);
  assert.equal((await read()).sourceRoot, 'unsaved');
});

test('Live environments renames keep the deployment profile and expected branch in their own settings file', async (t) => {
  const localEnvironment = { url: 'http://127.0.0.1:8789', deploymentProfile: 'private', expectedBranch: 'dev' };
  const personal = {
    sites: { portal: { environments: { local: localEnvironment } } },
  };
  const { page, show, site, read, local } = await catalogueDrafts(t, personal);
  const environments = await show('environments');
  await environments.locator('[name=defaultEnv]').fill('renamed');
  await environments.locator('[name=env-id]').first().fill('renamed');
  await saveForm(page, environments);
  const saved = (await read()).sites.portal;
  assert.equal(saved.environments.renamed.deploymentProfile, site.environments.dev.deploymentProfile);
  assert.deepEqual(saved.environments.renamed.expectedBranch, site.environments.dev.expectedBranch);
  assert.deepEqual(Object.keys(saved.environments), ['renamed']);
  const inherited = environments.locator('.environment-editor').last();
  assert.equal(await inherited.locator('[name=env-id]').isEditable(), false);
  assert.equal(await inherited.locator('[data-remove-env]').isDisabled(), true);
  assert.equal(await fs.readFile(local, 'utf8'), YAML.stringify(personal));
  await page.locator('#layer').selectOption('personal');
  assert.equal(await environments.locator('[name=env-id]').first().isEditable(), false);
  await inherited.locator('[name=env-id]').fill('mine');
  await saveForm(page, environments);
  const privateSite = YAML.parse(await fs.readFile(local, 'utf8')).sites.portal;
  assert.deepEqual(privateSite.environments, { mine: personal.sites.portal.environments.local });
  assert.deepEqual((await read()).sites.portal, saved);
});

test('Live environments cannot rename a merged row or copy a variable override into the shared file', async (t) => {
  const personal = { sites: { portal: { environments: { dev: { caution: true, baseline: ' local ' } } } } };
  const { page, show, site, read } = await catalogueDrafts(t, personal, {
    PAQVILO_PORTAL_ENV_PREVIEW: 'http://127.0.0.1:8901/',
  });
  const form = await show('environments'),
    names = form.locator('[name=env-id]');
  assert.equal(await names.count(), 2);
  assert.equal(await names.first().isEditable(), false);
  assert.equal(await names.last().isEditable(), false);
  assert.equal(await form.locator('[data-remove-env]').last().isDisabled(), true);
  await form.locator('[name=startPath]').fill('/workspace/');
  await saveForm(page, form);
  assert.deepEqual((await read()).sites.portal, { ...site, startPath: '/workspace/' });
});

test('Guided drafts protect other settings when a file save changes a checkbox', async (t) => {
  const { page, show, site, read } = await catalogueDrafts(t);
  await page.setViewportSize({ width: 320, height: 568 });
  const settings = await show('settings'),
    yaml = await show('yaml');
  const folder = settings.locator('[name=sourceRoot]');
  await folder.fill('pending');
  const panel = !(await settings.locator('[name=panel]').isChecked());
  await yaml.locator('textarea').fill(YAML.stringify({ panel, sites: { portal: site } }));
  await saveForm(page, yaml);
  await settings.locator('button[type=submit]').click();
  await opened(page);
  assert.equal((await read()).panel, panel);
  assert.equal(await folder.inputValue(), 'pending');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  assert.equal(
    await settings
      .getByRole('button', { name: 'Load saved values' })
      .evaluate((node) => document.activeElement === node),
    true,
  );
  await page.keyboard.press('Enter');
  assert.equal(await settings.locator('[name=panel]').isChecked(), panel);
  assert.equal(await folder.evaluate((node) => document.activeElement === node), true);
  // Exercise wider-than-default text even on platforms where the default font just fits.
  await folder.fill('workspace/' + 'project-folder'.repeat(8));
  const chip = page.locator('.dm-hero.is-compact .dm-chips li').first();
  await chip.evaluate((item) => {
    item.querySelector('span').textContent = 'Changes to local preview records';
    item.querySelector('strong').textContent = 'local-state-'.repeat(8);
  });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  assert.equal(
    await chip.evaluate((item) =>
      [...item.children].every(
        (node) =>
          node.scrollWidth <= node.clientWidth &&
          node.getBoundingClientRect().right <= item.getBoundingClientRect().right,
      ),
    ),
    true,
    'the label, value and help button stay inside the summary without clipping',
  );
});

test('Guided drafts keep hyphen and underscore project targets distinct through an unrelated save', async (t) => {
  const { page, show, site, read } = await catalogueDrafts(t);
  const yaml = await show('yaml');
  const project = () => ({ ...site, markup: { enabled: false } });
  const sites = { 'web-test': project(), web_test: project() };
  await yaml.locator('textarea').fill(YAML.stringify({ sites }));
  await saveForm(page, yaml);
  const first = await show('setting', '[data-site=web-test][data-key=markup]');
  const second = await show('setting', '[data-site=web_test][data-key=markup]');
  await first.locator('[name=value]').fill('enabled: true');
  await yaml.locator('textarea').fill(YAML.stringify({ sites, panel: false }));
  await saveForm(page, yaml);
  await saveForm(page, first);
  assert.deepEqual((await read()).sites, { ...sites, 'web-test': { ...sites['web-test'], markup: { enabled: true } } });
  assert.notEqual(
    await first.locator('[name=value]').getAttribute('id'),
    await second.locator('[name=value]').getAttribute('id'),
  );
});

test('Guided drafts survive a project type change that temporarily hides Live environments', async (t) => {
  const { page, show, site, read } = await catalogueDrafts(t);
  const environments = await show('environments'),
    yaml = await show('yaml');
  const start = environments.locator('[name=startPath]');
  await start.fill('/do-not-lose/');
  const changeType = async (kind) => {
    const portal = { ...site, mirage: { runtime: { kind } } };
    await yaml.locator('textarea').fill(YAML.stringify({ sites: { portal } }));
    await saveForm(page, yaml);
  };
  await changeType('dataverse-api');
  assert.equal(await environments.isVisible(), false);
  const status = await page.locator('#content').innerText();
  await environments.evaluate((node) => node.requestSubmit());
  await setupNotice(page, /Restore the previous project settings/);
  assert.equal((await read()).sites.portal.startPath, undefined);
  await changeType('power-pages');
  await show('environments');
  assert.equal(await start.inputValue(), '/do-not-lose/');
  assert.match(status, /unsaved.*environments.*portal.*restore/i);
  await saveForm(page, environments);
  assert.equal((await read()).sites.portal.startPath, '/do-not-lose/');
});

test('Add project guards the pending submission starting with the port lookup', async (t) => {
  const { page, show, read } = await catalogueDrafts(t);
  const form = await show('add'),
    source = form.locator('[name=source]');
  await form.locator('[name=id]').fill('second');
  await source.fill('first-folder');
  const held = Promise.withResolvers(),
    release = Promise.withResolvers();
  let lookups = 0;
  await page.route('**/_setup/api/port', async (route) => {
    if (++lookups === 1) {
      held.resolve();
      await release.promise;
    }
    await route.continue();
  });
  const submit = form.locator('button[type=submit]');
  await submit.click();
  await held.promise;
  try {
    // Editing the folder and submitting again here used to let the older save overwrite the correction.
    assert.equal(await source.isDisabled(), true);
    assert.equal(await submit.isDisabled(), true);
    await form.evaluate((node) => node.requestSubmit());
  } finally {
    release.resolve();
  }
  await setupNotice(page, /^Saved\./);
  assert.equal((await read()).sites.second.source, 'first-folder');
  assert.equal(lookups, 1);
});

// @test-kind contract: paging and filtering settings preserve unsaved fields and their discard protection.
test('All settings keeps filtered drafts through paging, an unrelated save and a cancelled refresh', async (t) => {
  const { page, server } = await advancedPage(t, ['example', 'other', 'third']);
  await page.goto(server.url + '#settings');
  await opened(page);
  const levels = page.locator('#runtime-example-level');
  assert.deepEqual(await levels.locator('option').evaluateAll((options) => options.map((option) => option.value)), [
    'dry-run',
    'simulation',
    'deep',
    'local-state',
  ]);
  assert.match(
    await page.locator('#runtime-example-level-help').textContent(),
    /business tables without a declared file/,
  );
  const defaults = page.locator('form[data-form=setting][data-key=defaults] textarea');
  await defaults.evaluate((node) => {
    for (let parent = node.closest('details'); parent; parent = parent.parentElement.closest('details'))
      parent.open = true;
  });
  const key = await defaults.evaluate((input) => input.closest('[data-list]').dataset.list);
  const list = page.locator(`[data-list="${key}"]`),
    filter = list.locator('[data-table-search]'),
    next = list.getByRole('button', { name: 'Next', exact: true }),
    previous = list.getByRole('button', { name: 'Previous', exact: true });
  const original = await defaults.inputValue();
  const draft = original + '\n# Draft only';
  await defaults.fill(draft);
  await next.focus();
  await page.keyboard.press('Enter');
  assert.equal(await defaults.isVisible(), false);
  assert.match(await list.innerText(), /Unsaved.*defaults/);
  assert.equal(await list.locator('[data-table-page]:focus:enabled').count(), 1);
  await previous.click();
  assert.equal(await defaults.isVisible(), true);
  assert.equal(await defaults.inputValue(), draft);
  await filter.focus();
  await page.keyboard.type('confinePortalPages other');
  assert.equal(await filter.inputValue(), 'confinePortalPages other');
  assert.equal(await list.locator('table form').count(), 1);
  assert.equal(await defaults.isVisible(), false);
  const other = list.locator('form[data-key=confinePortalPages][data-site=other]');
  await other.locator('[name=value]').selectOption('true');
  await saveForm(page, other);
  assert.match(await list.innerText(), /Unsaved.*defaults/);
  let question;
  page.once('dialog', async (dialog) => {
    question = dialog.message();
    await dialog.dismiss();
  });
  await page.locator('#refresh').click();
  assert.match(question, /Discard unsaved/);
  await filter.clear();
  assert.equal(await defaults.isVisible(), true);
  assert.equal(await defaults.inputValue(), draft);
  assert.equal(await filter.evaluate((input) => input === document.activeElement), true);
  assert.doesNotMatch(await list.innerText(), /Unsaved.*defaults/);
  assert.equal(await other.locator('[name=value]').inputValue(), 'true');
  await defaults.fill(original);
  await list.locator('form[data-key=defaults] button[type=submit]').click();
  await setupNotice(page, /Nothing to save: defaults is unchanged/);
  assert.equal(await list.locator('form.is-changed').count(), 0);
});

test('the first preview poll leaves a pressed Save in place so its click saves once', async (t) => {
  const { page, server } = await advancedPage(t);
  const polls = await holdPreviewPolls(t, page),
    writes = await holdWrites(t, page);
  await page.goto(server.url + '#advanced');
  await opened(page);
  await pointerDownOn(page, page.locator(YAML_SAVE));
  await polls.handled(noPreview);
  await assertSavedOnce(page, writes, () => page.mouse.up());
});

test('the first preview poll after loading does not repaint an unchanged preview state', async (t) => {
  const { page, server } = await advancedPage(t);
  const polls = await holdPreviewPolls(t, page);
  await page.goto(server.url + '#advanced');
  await opened(page);
  await markSave(page);
  await polls.handled(noPreview);
  assert.equal(await markedSaveShown(page), true, 'the poll found what loading showed and left the page alone');
});

test('a preview change during a press is applied by a later poll, after the click saved', async (t) => {
  const { page, server } = await advancedPage(t, ['example']);
  const polls = await holdPreviewPolls(t, page),
    writes = await holdWrites(t, page);
  await page.goto(server.url + '#advanced');
  await opened(page);
  await pointerDownOn(page, page.locator(YAML_SAVE));
  await polls.handled(livePreview, { relayed: true });
  await assertSavedOnce(page, writes, () => page.mouse.up());
  await markSave(page);
  await polls.handled(livePreview, { relayed: true });
  assert.equal(await markedSaveShown(page), false, 'the deferred preview change repaints on the next poll');
});

test('a press that ends without pointerup no longer holds back preview repaints', async (t) => {
  const { page, server } = await advancedPage(t, ['example']);
  const polls = await holdPreviewPolls(t, page);
  await page.goto(server.url + '#advanced');
  await opened(page);
  const ends = {
    'window blur': () => globalThis.dispatchEvent(new Event('blur')),
    'context menu': () => document.body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })),
    'pointer moving with no button': () =>
      document.body.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 0 })),
  };
  let live = false;
  for (const [name, end] of Object.entries(ends)) {
    await markSave(page);
    await pointerDownOn(page, page.locator('#advanced h2').first());
    await page.evaluate(end);
    live = !live;
    await polls.handled(live ? livePreview : noPreview, { relayed: live });
    assert.equal(await markedSaveShown(page), false, `${name} ends the press, so the preview change repaints`);
    await page.mouse.up();
  }
});

test('a held Space on Save keeps it in place through a preview change so its activation saves once', async (t) => {
  const { page, server } = await advancedPage(t, ['example']);
  const polls = await holdPreviewPolls(t, page),
    writes = await holdWrites(t, page);
  await page.goto(server.url + '#advanced');
  await opened(page);
  await page.locator(YAML_SAVE).focus();
  await page.keyboard.down('Space');
  await polls.handled(livePreview, { relayed: true });
  await assertSavedOnce(page, writes, () => page.keyboard.up('Space'));
});

/** Runs trigger, which reloads the status, and asserts the load finished: the page is no longer busy. */
async function assertLoaded(page, trigger) {
  const reads = ['status', 'quick'].map((name) =>
    page.waitForResponse((item) => new URL(item.url()).pathname === `/_setup/api/${name}`),
  );
  await trigger();
  for (const read of reads) await (await read).finished();
  await gate(page);
  assert.deepEqual(
    await page.evaluate(() => ({
      busy: document.querySelector('#content').getAttribute('aria-busy'),
      refresh: document.querySelector('#refresh').disabled,
    })),
    { busy: null, refresh: false },
    'the load finished',
  );
}
// A draft makes Refresh ask before it discards it.
async function unsavedDraft(page) {
  const yaml = page.locator('form[data-form=yaml] textarea');
  await yaml.fill((await yaml.inputValue()) + '\n# unsaved draft\n');
}

test('Enter held on Refresh does not hold back the load it started', async (t) => {
  const { page, server } = await advancedPage(t);
  await page.goto(server.url + '#advanced');
  await opened(page);
  await page.locator('#refresh').focus();
  // Enter clicks on keydown; its release is not needed to finish anything.
  await assertLoaded(page, () => page.keyboard.down('Enter'));
  await page.keyboard.up('Enter');
});

test('Enter on Refresh with unsaved changes and an accepted dialog loads, and a following save works', async (t) => {
  const { page, server } = await advancedPage(t);
  await page.goto(server.url + '#advanced');
  await opened(page);
  await unsavedDraft(page);
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#refresh').focus();
  // The Enter key is still down while the dialog answers: its release went to the dialog.
  await assertLoaded(page, () => page.keyboard.down('Enter'));
  await page.keyboard.up('Enter');
  await saveForm(page, page.locator('form[data-form=yaml]'));
});

test('Space held on a button when a dialog opens leaves no press that blocks the load', async (t) => {
  const { page, server } = await advancedPage(t);
  await page.goto(server.url + '#advanced');
  await opened(page);
  await unsavedDraft(page);
  await page.locator(YAML_SAVE).focus();
  await page.keyboard.down('Space');
  page.once('dialog', (dialog) => dialog.accept());
  // Its release would go to the dialog; the page never sees it.
  await assertLoaded(page, () => page.locator('#refresh').click());
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.up('Space');
  await saveForm(page, page.locator('form[data-form=yaml]'));
});

async function quickProject(t, { pack = false } = {}) {
  const work = await temporary(t);
  await prepareProject(work, { name: 'quick-draft', sites: ['example', 'other'], noPack: !pack });
  // Only the other project has findings. Its missing export must not hold this project's Check step open.
  const file = path.join(work, 'paqvilo.config.yml');
  const config = YAML.parse(await fs.readFile(file, 'utf8'));
  config.sites.example.environments.dev = 'http://127.0.0.1:8787';
  if (pack) config.sites.example.mirage.simulation = { level: 'deep' };
  await fs.writeFile(file, YAML.stringify(config));
  await fs.cp(path.join(root, 'examples/project/portal'), path.join(work, 'sources', 'example-portal'), {
    recursive: true,
  });
  const server = await startSetupServer({ directory: work, processEnv: {} });
  t.resources.push(() => server.close());
  return server;
}

// @test-kind contract: Check tracks failures on the selected preview and reports a later recovery.
test('Quick setup keeps Check open on failed reads, missing components and errors', async (t) => {
  const server = await quickProject(t, { pack: true });
  const page = await newPage(t, server.url);
  let health;
  await page.route('**/_setup/api/preview', (route) => route.fulfill({ json: livePreview({}) }));
  await page.route('**/_setup/api/runtime/**', (route) =>
    route.fulfill(health ? { json: health } : { status: 503, json: {} }),
  );
  await page.goto(server.url);
  const check = page.locator('#quick-check');
  await check.getByText(/could not read the preview health/).waitFor();
  assert.equal(await check.locator('.ui-sr-only').first().textContent(), 'next step');
  const update = async (status) => {
    health = status && { nodes: [{ id: 'api', status }] };
    const response = page.waitForResponse(isRelay('dashboard'));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await (await response).finished();
    await gate(page);
  };
  for (const status of ['missing', 'error']) {
    await update(status);
    assert.match(await check.innerText(), /issues to review/);
    assert.equal(await page.locator('#quick-check.is-current').count(), 1);
  }
  await update('ready');
  assert.equal(await page.locator('#quick-check.is-done').count(), 1);
  await update(null);
  assert.match(await check.innerText(), /could not read the preview health/);
  assert.match(await check.innerText(), /map shows the last reading/);
  assert.equal(await page.locator('#quick-check.is-current').count(), 1);
  await page.locator('#quick-data [data-quick-edit=data]').click();
  const data = page.locator('#quick-data');
  assert.match(await data.innerText(), /business tables without a declared file/i);
  assert.match(await data.innerText(), /schemaPath/);
  assert.equal(await data.locator('[value=deep]').isChecked(), true);
});

// @test-kind contract: preview actions use saved settings while an unsaved Quick setup choice remains editable.
test('Quick setup keeps a draft through preview start, rejection, a live poll and the map', async (t) => {
  const server = await quickProject(t);
  const page = await newPage(t, server.url, { viewport: { width: 360, height: 780 }, hasTouch: true });
  const polls = await holdPreviewPolls(t, page, {
    relay: (route) => route.fulfill({ json: { nodes: [] } }),
  });
  const answer = Promise.withResolvers();
  t.resources.push(() => answer.resolve());
  await page.route('**/_setup/api/preview', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await answer.promise;
    await route.fulfill({ status: 500, json: { error: { message: 'Fixture refused the start.' } } });
  });
  await page.goto(server.url);
  await opened(page);
  const change = page.locator('#quick-data [data-quick-edit=data]'),
    level = page.locator('#quick-data input[value=simulation]'),
    other = page.locator('#quick-data input[value=dry-run]');
  await change.tap();
  assert.match(await page.locator('#quick-data').innerText(), /No sample data module was found/);
  assert.match(await page.locator('#quick-data').innerText(), /business tables without a declared file/i);
  await level.tap();
  await page.locator('#quick-run [data-preview=start]').focus();
  await page.keyboard.press('Enter');
  await page.locator('#quick-run .quick-busy').waitFor();
  assert.equal(await level.isChecked(), true, 'the start action kept the draft');
  assert.equal(await page.locator('#quick-run .quick-busy:focus').count(), 1);
  await other.focus();
  await page.keyboard.press('Space');
  answer.resolve();
  await page.getByText('Fixture refused the start.').waitFor();
  assert.equal(await other.isChecked(), true, 'the rejected start kept the newer choice');
  assert.equal(await other.evaluate((input) => input === document.activeElement), true);
  await polls.handled(livePreview);
  const summary = page.locator('#quick-check .quick-map > summary');
  await summary.focus();
  await page.keyboard.press('Enter');
  await page.locator('.quick-map [data-ui-section=dashboard-legend]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#quick-check.is-done').count(), 1);
  assert.match(await page.locator('#quick-check').innerText(), /reported no components to check/);
  assert.equal(await summary.evaluate((node) => node === document.activeElement), true);
  assert.equal(await other.isChecked(), true, 'the map kept the draft');
  assert.equal(await page.locator('#quick-data form.is-changed').count(), 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator('#quick-data [data-quick-edit=""]').focus();
  await page.keyboard.press('Enter');
  assert.equal(await change.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#quick-data [value=local-state]').isChecked(), true, 'Cancel discarded the draft');
});

// @test-kind contract: a start that takes too long has a way out in the page, and a failed cancel leaves it running.
test('Quick setup cancels a running start and offers the start again', async (t) => {
  const server = await quickProject(t);
  const page = await newPage(t, server.url);
  const polls = await holdPreviewPolls(t, page);
  const at = new Date().toISOString();
  const stopping = { action: 'stop', site: 'example', state: 'running', step: 'stop', pid: 102, at };
  const answers = [
    { status: 500, json: { error: { message: 'Fixture could not stop the start.' } } },
    { status: 202, json: { operation: stopping } },
  ];
  const posted = [];
  await page.route('**/_setup/api/preview', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    posted.push(route.request().postDataJSON());
    await route.fulfill(answers.shift());
  });
  await page.goto(server.url);
  await opened(page);
  const running = { action: 'restart', site: 'example', state: 'running', pid: 101, at };
  const cancel = page.locator('#quick-run').getByRole('button', { name: 'Cancel start' });
  await polls.handled((data) => ({ ...data, operation: { ...running, step: 'stop', cancellable: false } }));
  await page.locator('#quick-run').getByText('Stopping the preview…').waitFor();
  assert.equal(await cancel.count(), 0, 'a stop ends by itself');
  await polls.handled((data) => ({ ...data, operation: { ...running, step: 'start', cancellable: true } }));
  await cancel.click();
  await setupNotice(page, 'Fixture could not stop the start.');
  await page.locator('#quick-run').getByText('Starting the preview…').waitFor();
  await cancel.click();
  await page.locator('#quick-run').getByText('Stopping the preview…').waitFor();
  await polls.handled((data) => ({ ...data, operation: { ...stopping, state: 'done' } }));
  await setupNotice(page, 'Preview stopped.');
  await page.locator('#quick-run [data-preview=start]').waitFor();
  assert.deepEqual(posted, Array(2).fill({ action: 'stop', site: 'example' }));
});

// @test-kind contract: a start of another project says whose it is, and only the page of that project can cancel it.
test('Quick setup names the start of another project and waits for it', async (t) => {
  const server = await quickProject(t);
  const page = await newPage(t, server.url);
  const polls = await holdPreviewPolls(t, page);
  await page.goto(server.url);
  await opened(page);
  const at = new Date().toISOString();
  const running = {
    action: 'start',
    site: 'example',
    state: 'running',
    step: 'start',
    pid: 101,
    at,
    cancellable: true,
  };
  const run = page.locator('#quick-run');
  const cancel = run.getByRole('button', { name: 'Cancel start' });
  await polls.handled((data) => ({ ...data, operation: running }));
  await cancel.waitFor();
  await page.locator('#quick-site').selectOption('other');
  await run.getByText('Starting the preview of example…').waitFor();
  assert.equal(await cancel.count(), 0);
  const elsewhere = { ...running, site: null, configuration: 'second.project.json', cancellable: false };
  await polls.handled((data) => ({ ...data, operation: elsewhere }));
  await run.getByText('Starting the preview of second.project.json…').waitFor();
  assert.equal(await cancel.count(), 0);
  await polls.handled((data) => ({ ...data, operation: { ...running, state: 'done', cancellable: undefined } }));
  await setupNotice(page, 'Preview of example started.');
  await run.locator('.quick-busy').waitFor({ state: 'detached' });
});

test('a preview poll during a Stop press cannot retarget the click to a different profile', async (t) => {
  const work = await temporary(t);
  await prepareProject(work, { name: 'press-stop', sites: ['example'], noPack: true });
  const server = await startSetupServer({ directory: work, processEnv: {} });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url);
  const polls = await holdPreviewPolls(t, page);
  await page.route('**/_setup/api/preview', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 409, json: { error: { message: 'The selected preview changed.' } } })
      : route.fallback(),
  );
  await page.goto(server.url);
  await opened(page);
  const running = (pid, sourceProfile) => (data) => {
    const answer = livePreview(data);
    Object.assign(answer.sessions[0], { pid, sourceProfile, owned: true, profileMismatch: false });
    return answer;
  };
  await polls.handled(running(101, 'default'));
  const stop = page.locator('#quick [data-preview=stop]');
  await stop.waitFor();
  await pointerDownOn(page, stop);
  await polls.handled(running(102, 'release'));
  const submitted = page.waitForRequest(
    (request) => request.url().endsWith('/_setup/api/preview') && request.method() === 'POST',
  );
  await page.mouse.up();
  assert.deepEqual((await submitted).postDataJSON(), { site: 'example', action: 'stop', pid: 101 });
});

test('Quick setup cancels a start that still runs, by keyboard', async (t) => {
  const work = await temporary(t);
  await prepareProject(work, { name: 'cancel-start', sites: ['example'], noPack: true });
  const server = await startSetupServer({ directory: work, processEnv: {} });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url);
  const polls = await holdPreviewPolls(t, page);
  await page.route('**/_setup/api/preview', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 202,
          json: { operation: { action: 'stop', site: 'example', state: 'running', step: 'stop' } },
        })
      : route.fallback(),
  );
  await page.goto(server.url);
  await opened(page);
  const starting = { action: 'start', site: 'example', state: 'running', step: 'start', cancellable: true };
  await polls.handled((data) => ({ ...data, sessions: [], operation: starting }));
  const cancel = page.locator('#quick-run').getByRole('button', { name: 'Cancel start' });
  await cancel.focus();
  const submitted = page.waitForRequest(
    (request) => request.url().endsWith('/_setup/api/preview') && request.method() === 'POST',
  );
  await page.keyboard.press('Enter');
  assert.deepEqual((await submitted).postDataJSON(), { site: 'example', action: 'stop' });
  await page.locator('#quick-run').getByText('Stopping the preview…').waitFor();
  assert.equal(await cancel.count(), 0);
});

test('a save names the settings that change with it through a YAML anchor', async (t) => {
  const directory = await temporary(t);
  await fs.writeFile(
    path.join(directory, 'paqvilo.config.yml'),
    `defaultSite: first
sites:
  first:
    source: .
    environments: { dev: 'http://127.0.0.1:8801' }
    mirage: &shared { port: 0, preset: demo }
  second:
    source: .
    environments: { dev: 'http://127.0.0.1:8802' }
    mirage: *shared
`,
  );
  const server = await startSetupServer({ directory, processEnv: {} });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url);
  await page.goto(server.url);
  await opened(page);
  await page.locator('#quick-data [data-quick-edit=data]').click();
  await page.locator('#quick-data input[value=simulation]').check();
  await page.locator('#quick-data button[type=submit]').click();
  await setupNotice(page, /These settings changed too, .*YAML anchor: sites\.second\.mirage\./);
  const { sites } = YAML.parse(await fs.readFile(path.join(directory, 'paqvilo.config.yml'), 'utf8'));
  assert.deepEqual(sites.second.mirage, sites.first.mirage);
});

test('a preview start answer arriving during a press leaves the pressed control in place', async (t) => {
  const work = await temporary(t);
  await prepareProject(work, { name: 'press-start', sites: ['example'], noPack: true });
  await fs.cp(path.join(root, 'examples/project/portal'), path.join(work, 'sources', 'example-portal'), {
    recursive: true,
  });
  const server = await startSetupServer({ directory: work, processEnv: {} });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url);
  let arrived, release;
  const started = new Promise((resolve) => {
      arrived = resolve;
    }),
    answer = new Promise((resolve) => {
      release = resolve;
    });
  t.resources.push(() => release());
  // Polls are held, so only the start answer repaints the steps while the test presses.
  await holdPreviewPolls(t, page);
  // The start is refused by the fixture: nothing starts, and the answer still repaints the steps.
  await page.route('**/_setup/api/preview', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    arrived();
    await answer;
    await route.fulfill({ status: 500, json: { error: { message: 'Fixture refused the start.' } } });
  });
  await page.goto(server.url);
  await opened(page);
  await page.locator('#quick [data-preview=start]').click();
  await started;
  await pointerDownOn(page, page.locator('#quick [data-quick-edit=kind]'));
  const answered = page.waitForResponse(
    (item) => item.url().endsWith('/_setup/api/preview') && item.request().method() === 'POST',
  );
  release();
  await (await answered).finished();
  await gate(page);
  await page.mouse.up();
  assert.equal(await page.locator('#quick-kind form').count(), 1, 'the pressed Change opened its step');
});

/**
 * Every website of the page runs (each poll finds them ready), so the page reads runtime details through the relay.
 * hold(start) runs start; the next relay status read waits, and hold() resolves once it arrived and the page handled
 * the live map read started with it. release() answers the held read and resolves once the page
 * has handled its answer. Other relay reads are refused at once.
 */
async function runningWebsites(t, page, sites) {
  let arrived,
    answer,
    holding = false;
  t.resources.push(() => answer?.());
  await page.route('**/_setup/api/runtime/**', async (route) => {
    if (holding && new URL(route.request().url()).pathname === '/_setup/api/runtime/status') {
      holding = false;
      await new Promise((resolve) => {
        answer = resolve;
        arrived();
      });
    }
    await route.fulfill({ status: 503, json: { error: { message: 'No fixture runtime.' } } });
  });
  await page.route('**/_setup/api/preview', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch(),
      data = await response.json();
    await route.fulfill({
      response,
      json: { ...data, sessions: sites.map((site) => ({ site, ready: true, url: 'http://127.0.0.1:9/' })) },
    });
  });
  return {
    async hold(start) {
      holding = true;
      const read = new Promise((resolve) => {
          arrived = resolve;
        }),
        // The step also reads the live map; its refused answer repaints the page before the test presses anything.
        map = page.waitForResponse(isRelay('dashboard'));
      await Promise.all([start(), read]);
      await (await map).finished();
      await gate(page);
    },
    async release() {
      // The packs read was refused at once; the held status read is the last one the page waits for.
      const status = page.waitForResponse(isRelay('status'));
      answer();
      await (await status).finished();
      await gate(page);
    },
  };
}

test('returning to a website keeps its latest app choices and releases the previous dashboard read', async (t) => {
  const sites = ['example', 'second'];
  const { page, server } = await advancedPage(t, sites);
  // Only the user's selections should start reads in this test.
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2030-01-01T00:01:00Z'));
  const release = Promise.withResolvers();
  t.resources.push(() => release.resolve());
  await page.route('**/_setup/api/preview', (route) =>
    route.fulfill({ json: { sessions: sites.map((site) => ({ site, ready: true, url: 'http://127.0.0.1:9/' })) } }),
  );
  let version = 'first';
  await page.route('**/_setup/api/runtime/**', async (route) => {
    const site = new URL(route.request().url()).searchParams.get('site');
    const id = site === 'example' ? site : version;
    if (id === 'first') await release.promise;
    await route.fulfill({ json: { modelDrivenApps: [{ id }], nodes: [], packs: [] } });
  });
  const select = (site) =>
    page.locator('#run-site').evaluate((element, id) => {
      element.value = id;
      element.dispatchEvent(new Event('change', { bubbles: true }));
    }, site);
  const app = (id) => page.locator(`#app-options option[value="${id}"]`).waitFor({ state: 'attached' });
  const dashboard = page.waitForResponse(isRelay('dashboard'));
  await page.goto(server.url + '#advanced');
  await opened(page);
  await (await dashboard).finished();
  await gate(page);
  const started = ['status', 'packs', 'dashboard'].map((name) => page.waitForRequest(isRelay(name)));
  await select('second');
  const held = await Promise.all(started);
  await select('example');
  await app('example');
  version = 'latest';
  await select('second');
  await app('latest');
  release.resolve();
  const responses = await Promise.all(held.map((request) => request.response()));
  await gate(page);
  assert.equal(await page.locator('#app-options option').first().getAttribute('value'), 'latest');
  assert.deepEqual(responses, [null, null, null]);
});

test('runtime details read after choosing another website leave a pressed Save in place', async (t) => {
  const { page, server } = await advancedPage(t, ['example', 'second']);
  const websites = await runningWebsites(t, page, ['example', 'second']),
    writes = await holdWrites(t, page);
  await page.goto(server.url + '#advanced');
  await opened(page);
  await websites.hold(() =>
    page.locator('#run-site').evaluate((select) => {
      select.value = 'second';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }),
  );
  await pointerDownOn(page, page.locator(YAML_SAVE));
  await websites.release();
  await assertSavedOnce(page, writes, () => page.mouse.up());
});

test('runtime details read after switching to Quick setup leave a pressed Change in place', async (t) => {
  const { page, server } = await advancedPage(t, ['example']);
  const websites = await runningWebsites(t, page, ['example']);
  await page.goto(server.url + '#advanced');
  await opened(page);
  await websites.hold(() => page.locator('[data-view=quick]').first().click());
  await pointerDownOn(page, page.locator('#quick [data-quick-edit=kind]'));
  await websites.release();
  await page.mouse.up();
  assert.equal(await page.locator('#quick-kind form').count(), 1, 'the pressed Change opened its step');
});

// @test-kind contract: the browser queues a section's toggle event; a Quick setup repaint in the task of the click replaces the map first, and the map keeps the user's choice (opened, it shows the live map).
test('the Quick setup map opened or closed in the task of a repaint keeps that state', async (t) => {
  const work = await temporary(t);
  await prepareProject(work, { name: 'quick-map', sites: ['example'], noPack: true });
  const server = await startSetupServer({ directory: work, processEnv: {} });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url);
  // The found preview answers its live map read with an empty map; other relay reads are refused.
  const polls = await holdPreviewPolls(t, page, {
    relay: (route) =>
      new URL(route.request().url()).pathname === '/_setup/api/runtime/dashboard'
        ? route.fulfill({ json: { nodes: [] } })
        : route.fulfill({ status: 503, json: { error: { message: 'No fixture runtime.' } } }),
  });
  await page.goto(server.url);
  await opened(page);
  const map = page.waitForResponse(isRelay('dashboard'));
  await polls.handled(livePreview);
  await (await map).finished();
  await gate(page);
  const results = [];
  for (const from of [false, true]) {
    results.push(
      await page.evaluate(async (from) => {
        const find = () => document.querySelector('#quick details[data-section-key="quick-map"]');
        const toggled = (node) => new Promise((resolve) => node.addEventListener('toggle', resolve, { once: true }));
        // The starting state, set the ordinary way: the toggle reaches the page before anything repaints.
        if (find().open !== from) {
          const node = find(),
            done = toggled(node);
          node.querySelector('summary').click();
          await done;
        }
        const before = find(),
          delivered = toggled(before);
        before.querySelector('summary').click();
        // A step's Change (or Cancel) repaints Quick setup in this task, before the browser delivers the click's toggle.
        document.querySelector('#quick [data-quick-edit]').click();
        const replaced = !before.isConnected;
        await delivered;
        const after = find();
        return { replaced, open: after.open, live: !after.textContent.includes('Loading…') };
      }, from),
    );
  }
  assert.deepEqual(results, [
    { replaced: true, open: true, live: true },
    { replaced: true, open: false, live: false },
  ]);
  // A section inside the live map (its legend) keeps what the user chose across the same repaint.
  const legend = await page.evaluate(async () => {
    const map = document.querySelector('#quick details[data-section-key="quick-map"]'),
      shown = new Promise((resolve) => map.addEventListener('toggle', resolve, { once: true }));
    map.querySelector('summary').click();
    await shown;
    const find = () => document.querySelector('#quick details[data-ui-section="dashboard-legend"]'),
      before = find();
    before.querySelector('summary').click();
    document.querySelector('#quick [data-quick-edit]').click();
    return { replaced: !before.isConnected, open: find().open };
  });
  assert.deepEqual(legend, { replaced: true, open: true });
});

test('setup UI configures a demo and opens its Mirage setup flow', async (t) => {
  const work = await temporary(t),
    demo = path.join(work, 'demo');
  await prepareDemo(demo);
  const catalogueFile = path.join(demo, 'paqvilo.config.yml');
  const catalogue = await fs.readFile(catalogueFile, 'utf8');
  await fs.writeFile(
    catalogueFile,
    catalogue
      .replace('      solutionRoots: [ ./code-solution, ./metadata, ./solution ]\n', '')
      .replace('local: http://127.0.0.1:8787', 'local: http://127.0.0.1:8787 # TODO(paqvilo-init): choose an origin') +
      'defaults:\n  mirage:\n    solutionRoots: [ ./code-solution, ./metadata, ./solution ]\n',
  );
  await fs.mkdir(path.join(demo, 'node_modules'));
  await fs.symlink(root, path.join(demo, 'node_modules/paqvilo'), process.platform === 'win32' ? 'junction' : 'dir');
  const demoServer = await startSetupServer({ directory: demo, processEnv: {} });
  t.resources.push(() => demoServer.close());
  const page = await newPage(t, demoServer.url, { viewport: { width: 1440, height: 1050 } });
  await allSettings(page);
  const failures = [];
  page.on('pageerror', (error) => failures.push(error.message));
  // Journey sections are collapsed except the next stage; a hash opens its section.
  await page.goto(demoServer.url + '#portals');
  await page.getByRole('heading', { name: 'Exported files', exact: true }).waitFor();
  assert.equal(await page.locator('#portals').evaluate((node) => node.open), true);
  assert.equal(await page.locator('#identity').evaluate((node) => node.open), false);
  assert.match(await page.locator('#portal-example').innerText(), /export/);
  // The local port is part of What to run.
  await page.evaluate(() => {
    location.hash = '#runtime-configuration';
  });
  const demoForm = page.locator('form[data-form=runtime][data-site=example]');
  const configurationBefore = await fs.readFile(path.join(demo, 'paqvilo.config.yml'), 'utf8');
  await demoForm.locator('[name=port]').fill('0');
  await saveForm(page, demoForm);
  assert.equal(
    await fs.readFile(path.join(demo, 'paqvilo.config.yml'), 'utf8'),
    configurationBefore.replace('port: 8787', 'port: 0'),
  );
  assert.equal(
    YAML.parse(await fs.readFile(path.join(demo, 'paqvilo.config.yml'), 'utf8')).sites.example.mirage.port,
    0,
  );
  const demoRuntime = await createSimulator({
    sourceDir: path.join(demo, 'portal'),
    watch: false,
    solutionRoots: [path.join(demo, 'metadata'), path.join(demo, 'code-solution'), path.join(demo, 'solution')],
    dataPacks: [{ id: 'example', module: path.join(demo, 'pack/pack.mjs') }],
    preset: 'example-demo',
    setup: { config: path.join(demo, 'paqvilo.config.yml'), processEnv: {} },
  });
  t.resources.push(() => demoRuntime.close());
  assert.match(await fetch(demoRuntime.url).then((response) => response.text()), /Build it three ways/);
  await page.goto(demoRuntime.url + '/_sim/');
  // The top bar link opens setup in a new tab; the AREAS switch in the sidebar carries the same name.
  const popupWait = page.waitForEvent('popup');
  await page.locator('.topbar').getByRole('link', { name: 'Project setup', exact: true }).click();
  const popup = await popupWait;
  await popup.getByRole('heading', { name: 'Project setup', exact: true }).waitFor();
  assert.equal(await popup.getByRole('link', { name: '← Back to portal', exact: true }).getAttribute('href'), '/');
  assert.equal(await popup.getByRole('link', { name: 'Administration', exact: true }).getAttribute('href'), '/_sim/');
  assert.match(await popup.locator('#overview').innerText(), /Mirage preview running/);
  await popup.close();
  assert.deepEqual(failures, []);
});

// @test-kind contract+security: independent scaffold configuration preserves revision isolation and renders a hostile layer label as inert text.
test('setup UI configures an independent scaffold with two local Git exports and validates both Mirage flows', async (t) => {
  const work = await temporary(t),
    consumer = path.join(work, 'consumer'),
    sources = path.join(work, 'checkouts');
  await prepareProject(consumer, { name: 'onboarding', sites: ['alpha', 'beta'], noPack: true });
  await localGit(path.join(sources, 'classic'), path.join(root, 'examples/project/portal'));
  await localGit(path.join(sources, 'code'), path.join(root, 'test-browser/fixtures/code-site'));
  const server = await startSetupServer({ directory: consumer, processEnv: {} });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url, { viewport: { width: 1440, height: 1050 } });
  await allSettings(page);
  const failures = [];
  page.on('pageerror', (error) => failures.push(error.message));
  await page.goto(server.url + '#settings');
  await page.getByRole('heading', { name: 'Project settings', exact: true }).waitFor();
  // Missing exports make Sources the next stage, so its section opens without a hash.
  assert.equal(await page.locator('#portals').evaluate((node) => node.open), true);
  assert.match(await page.locator('#overview').innerText(), /Select an existing local export folder/);
  let form = page.locator('form[data-form=settings]');
  await form.locator('[name=sourceRoot]').fill(sources);
  await saveForm(page, form);
  // Each website: its folders (Exported files), its live address (Live environments) and its local port (What to run).
  const open = async (hash, key) => {
    await page.evaluate((value) => {
      location.hash = value;
    }, hash);
    const node = page.locator(`details[data-section-key="${key}"]`);
    if ((await node.getAttribute('open')) === null) await node.locator('summary').first().click();
  };
  for (const [id, sourceName] of [
    ['alpha', 'classic'],
    ['beta', 'code'],
  ]) {
    await open('#portals', `files-${id}`);
    form = page.locator(`form[data-form=files][data-site=${id}]`);
    await form.locator('[name=source]').fill(sourceName);
    await form.locator('[name=solutions]').fill('');
    await saveForm(page, form);
    await open('#environments', `environments-${id}`);
    form = page.locator(`form[data-form=environments][data-site=${id}]`);
    await form.locator('[name=env-url]').fill(`http://127.0.0.1:${id === 'alpha' ? 8787 : 8788}`);
    await saveForm(page, form);
    await open('#runtime-configuration', `runtime-${id}`);
    form = page.locator(`form[data-form=runtime][data-site=${id}]`);
    await form.locator('[name=port]').fill('0');
    await saveForm(page, form);
    assert.match(await page.locator(`#portal-${id}`).innerText(), /export/);
    assert.doesNotMatch(await page.locator(`#portal-${id}`).innerText(), /No committed Git checkout/);
  }
  assert.match(await page.locator('#overview').innerText(), /Configuration ready/);
  const sharedBefore = await fs.readFile(path.join(consumer, 'paqvilo.config.yml'), 'utf8');
  await page.evaluate(() => {
    const selector = document.querySelector('#layer');
    const option = new Option('Invalid layer', '<img src=x onerror="window.invalidLayerExecuted=true">');
    selector.append(option);
    selector.value = option.value;
    selector.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // A label rendered as markup would run its handler when its image fails to load, after the change handler returned.
  // An image of the same address created now fails no earlier, so its failure marks the point to read the flag at.
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const probe = new Image();
        probe.onerror = resolve;
        probe.src = 'x';
      }),
  );
  assert.equal(await page.evaluate(() => window.invalidLayerExecuted), undefined);
  assert.equal(
    await page.locator('form[data-form=files] .muted').filter({ hasText: 'Writes the shared settings file.' }).count(),
    2,
  );
  await page.locator('#layer').selectOption('personal');
  form = page.locator('form[data-form=settings]');
  await form.locator('[name=browser]').selectOption('chrome');
  await saveForm(page, form);
  assert.equal(await fs.readFile(path.join(consumer, 'paqvilo.config.yml'), 'utf8'), sharedBefore);
  assert.equal(
    YAML.parse(await fs.readFile(path.join(consumer, 'paqvilo.config.local.yml'), 'utf8')).browser.channel,
    'chrome',
  );
  await page.locator('#layer').selectOption('shared');
  const originalRevision = await page.request
    .get(new URL('api/status', server.url).href)
    .then((response) => response.json());
  await fs.appendFile(path.join(consumer, 'paqvilo.config.yml'), '# external edit\n');
  form = page.locator('form[data-form=settings]');
  await form.locator('[name=sourceRoot]').fill('./unsaved');
  await form.locator('button[type=submit]').click();
  await page
    .locator('#notice.error')
    .filter({ hasText: /Reload before saving/ })
    .waitFor();
  assert.equal(await form.locator('[name=sourceRoot]').inputValue(), './unsaved');
  assert.notEqual(
    (await page.request.get(new URL('api/status', server.url).href).then((response) => response.json())).revision,
    originalRevision.revision,
  );
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Refresh status', exact: true }).click();
  await page.waitForFunction(
    (expected) => document.querySelector('form[data-form=settings] [name=sourceRoot]').value === expected,
    sources,
  );
  if (process.env.PAQVILO_SETUP_SCREENSHOTS) {
    await page.screenshot({
      path: path.resolve(process.env.PAQVILO_SETUP_SCREENSHOTS, 'setup-desktop.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: path.resolve(process.env.PAQVILO_SETUP_SCREENSHOTS, 'setup-mobile.png'),
      fullPage: true,
    });
  }
  const overflow = await page.evaluate(() =>
    [...document.querySelectorAll('body *')]
      .filter((node) => node.getBoundingClientRect().right > innerWidth + 1)
      .map((node) => ({ tag: node.tagName, class: node.className, right: node.getBoundingClientRect().right }))
      .slice(0, 12),
  );
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    JSON.stringify(overflow),
  );
  for (const sourceName of ['classic', 'code']) {
    const runtime = await createSimulator({
      sourceDir: path.join(sources, sourceName),
      watch: false,
      setup: { config: path.join(consumer, 'paqvilo.config.yml'), processEnv: {} },
    });
    try {
      assert.equal((await fetch(runtime.url)).status, 200);
      assert.equal((await fetch(runtime.setupUrl)).status, 200);
      const state = await fetch(runtime.url + '/_setup/api/status').then((response) => response.json());
      assert.equal(state.sites.length, 2);
      assert.equal(state.ready, true);
    } finally {
      await runtime.close();
    }
  }
  assert.deepEqual(failures, []);
});

test('missing and invalid setup documents recover through the browser without touching exports', async (t) => {
  const directory = await temporary(t),
    server = await startSetupServer({ directory, processEnv: {} });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url);
  await page.goto(server.url + '#advanced');
  const create = page.locator('form[data-form=create]');
  await create.waitFor();
  await create.locator('[name=id]').fill('sample');
  await saveForm(page, create);
  const file = path.join(directory, 'paqvilo.config.yml');
  await fs.writeFile(file, 'sites: [invalid\n');
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await page.waitForFunction(() => document.querySelector('[name=yaml]').value.includes('[invalid'));
  const yaml = page.locator('form[data-form=yaml]');
  await yaml.locator('[name=yaml]').fill('sourceRoot: .\nsites: {}\n');
  await saveForm(page, yaml);
  assert.deepEqual(YAML.parse(await fs.readFile(file, 'utf8')).sites, {});
  assert.ok(!(await fs.readdir(directory)).includes('.paqvilo'));
});

test('Lense dev exposes a setup panel link on a loopback fixture and closes its sidecar with its browser', async (t) => {
  const directory = await temporary(t),
    checkout = path.join(directory, 'export');
  await localGit(checkout, path.join(root, 'examples/project/portal'));
  const consumer = path.join(directory, 'project');
  await prepareProject(consumer, { name: 'lense-setup', noPack: true });
  const simulator = await createSimulator({ sourceDir: checkout, watch: false });
  t.resources.push(() => simulator.close());
  const configFile = path.join(consumer, 'paqvilo.config.yml');
  await fs.writeFile(
    configFile,
    YAML.stringify({
      sourceRoot: checkout,
      defaultSite: 'portal',
      sites: { portal: { source: '.', environments: { dev: simulator.url }, markup: { enabled: false } } },
    }),
  );
  // The command of the latest start; a start that lost its debugging port has already closed.
  let child, exited, output, remote, setupUrl;
  // The settings file the setup server at setupUrl serves; undefined when nothing answers there as a setup server.
  const setupProject = () =>
    fetch(new URL('api/status', setupUrl))
      .then((response) => response.json())
      .then(
        (status) => status?.layers?.shared?.file,
        () => undefined,
      );
  t.resources.push(async () => {
    let closing = false;
    if (remote) {
      const cdp = await remote.newBrowserCDPSession().catch(() => null);
      if (cdp) closing = await browserClosed(remote, cdp);
      await remote.close().catch(() => {});
    }
    // Closing its browser is dev's own stop, and dev then removes what its browser left in the temporary directory.
    // Only a dev whose browser could not be asked to close is ended at once; one that does not stop after its browser
    // closed is ended by the hang guard of stopOwnedChild and fails the test.
    if (child) await stopOwnedChild(child, exited, { graceful: closing });
    // Whatever answers on the released port afterwards, on a busy host, is not this project's setup server.
    if (setupUrl) assert.notEqual(await setupProject(), configFile, 'the owned setup server stops with dev');
  });
  const port = await startOnFreePort(async (port) => {
    child = spawn(
      process.execPath,
      [
        path.join(root, 'lense/cli.mjs'),
        'dev',
        '--config',
        configFile,
        '--headless',
        '--browser',
        channel,
        '--debug-port',
        String(port),
      ],
      { cwd: consumer, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    output = '';
    let announced;
    // Dev prints the setup address before it announces that it watches sources. 'close' follows the last output.
    const watching = new Promise((resolve, reject) => {
      announced = resolve;
      child.once('close', () => reject(new Error(output)));
    });
    const read = (chunk) => {
      output += chunk;
      if (/Watching local sources|Watching sources|Browse pages and open tabs/.test(output)) announced();
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    exited = once(child, 'exit');
    await watching;
    return port;
  });
  setupUrl = output.match(/setup\s+(http:\/\/127\.0\.0\.1:\d+\/_setup\/)/)?.[1];
  assert.ok(setupUrl, output);
  assert.equal(await setupProject(), configFile, 'the setup server reports the project it serves');
  remote = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = remote.contexts()[0];
  const page = context.pages()[0];
  await page.waitForURL(simulator.url + '/');
  await page.locator('#paqvilo-panel').waitFor({ state: 'attached' });
  await page.keyboard.press('Alt+Shift+P');
  // An icon link: its accessible name says what it is; its tooltip says more.
  const link = page.locator('#paqvilo-panel a[aria-label="Project setup"]');
  await link.waitFor();
  assert.equal(await link.locator('svg').count(), 1);
  assert.equal(await link.innerText(), '');
  if (process.env.PAQVILO_SETUP_SCREENSHOTS)
    await page.screenshot({ path: path.resolve(process.env.PAQVILO_SETUP_SCREENSHOTS, 'panel-setup.png') });
  const popupPromise = page.waitForEvent('popup');
  await link.click();
  const popup = await popupPromise;
  await popup.getByRole('heading', { name: 'Project setup', exact: true }).waitFor();
  assert.equal(popup.url(), setupUrl);
  assert.match(await popup.locator('#quick-run').innerText(), /Lense preview running/);
  assert.equal(
    await popup.getByRole('link', { name: '← Back to portal', exact: true }).getAttribute('href'),
    simulator.url,
  );
  if (process.env.PAQVILO_SETUP_SCREENSHOTS)
    await popup.screenshot({
      path: path.resolve(process.env.PAQVILO_SETUP_SCREENSHOTS, 'lense-setup.png'),
      fullPage: true,
    });
  assert.equal(await popup.locator('#paqvilo-panel').count(), 0);
});

test('setup shows real loading and save feedback, prevents duplicate writes and retains failed edits', async (t) => {
  const work = await temporary(t),
    demo = path.join(work, 'feedback');
  // Any project with one website exercises the feedback; a scaffold needs no demo copy.
  await prepareProject(demo, { name: 'feedback', sites: ['example'], noPack: true });
  const server = await startSetupServer({ directory: demo, processEnv: {} });
  t.resources.push(() => server.close());
  const page = await newPage(t, server.url, { viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  await allSettings(page);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let releaseRead;
  const reading = new Promise((resolve) => {
    releaseRead = resolve;
  });
  // Resources close in reverse order, so held routes are released before their context closes.
  t.resources.push(() => releaseRead());
  await page.route('**/_setup/api/status', async (route) => {
    await reading;
    await route.continue();
  });
  await page.goto(server.url + '#advanced');
  const loading = page.locator('#content [role=status]').filter({ hasText: 'Loading project configuration' });
  await loading.waitFor();
  assert.equal(await page.locator('#notice').isHidden(), true, 'initial loading is announced once');
  assert.equal(await page.locator('#content').getAttribute('aria-busy'), 'true');
  assert.equal(await page.locator('#refresh').isDisabled(), true);
  assert.equal(await loading.evaluate((node) => getComputedStyle(node, '::before').animationName), 'none');
  releaseRead();
  await page.getByRole('heading', { name: 'Exported files', exact: true }).waitFor();
  const form = page.locator('form[data-form=yaml]'),
    textarea = form.locator('textarea');
  const original = await textarea.inputValue(),
    draft = original + '\n# retained unsaved draft\n';
  await textarea.fill(draft);
  let releaseSave,
    writes = 0;
  const saving = new Promise((resolve) => {
    releaseSave = resolve;
  });
  t.resources.push(() => releaseSave());
  await page.route('**/_setup/api/config', async (route) => {
    writes++;
    await saving;
    await route.fulfill({ status: 422, json: { error: { message: 'Fixture validation rejected the draft.' } } });
  });
  const disabled = page.locator('form[data-form=settings] button[type=submit]');
  await disabled.evaluate((button) => {
    button.disabled = true;
  });
  await form.locator('button[type=submit]').click();
  await page.locator('#notice.pending').filter({ hasText: 'Validating and saving' }).waitFor();
  assert.equal(await textarea.isDisabled(), true);
  assert.equal(await page.locator('#refresh').isDisabled(), true);
  await form.evaluate((node) => {
    node.dispatchEvent(
      new SubmitEvent('submit', {
        bubbles: true,
        cancelable: true,
        submitter: node.querySelector('button[type=submit]'),
      }),
    );
  });
  if (process.env.PAQVILO_SETUP_SCREENSHOTS) {
    await fs.mkdir(path.resolve(process.env.PAQVILO_SETUP_SCREENSHOTS), { recursive: true });
    await page.screenshot({ path: path.resolve(process.env.PAQVILO_SETUP_SCREENSHOTS, 'setup-saving.png') });
  }
  releaseSave();
  await page.locator('#notice[role=alert]').filter({ hasText: 'Fixture validation rejected' }).waitFor();
  assert.equal(writes, 1);
  assert.equal(await textarea.inputValue(), draft);
  assert.equal(await textarea.isDisabled(), false);
  assert.equal(await disabled.isDisabled(), true);
  assert.equal(await page.locator('#refresh').isDisabled(), false);
  assert.equal(await page.locator('#content').getAttribute('aria-busy'), null);
  // Successful saving returns focus to the same action and keeps the edited section open.
  await page.unroute('**/_setup/api/config');
  // The stage rail opens a collapsed section.
  await page
    .getByRole('navigation', { name: 'Setup stages' })
    .getByRole('link', { name: /^What to run/ })
    .click();
  const site = page.locator('form[data-form=runtime][data-site=example]');
  await site.locator('[name=port]').fill('0');
  await saveForm(page, site);
  assert.equal(await textarea.inputValue(), draft, 'saving the runtime does not discard the unsaved document');
  assert.equal(await textarea.isDisabled(), false, 'the retained draft remains editable after the other save');
  // Read in one page task. locator.evaluate() resolves its element and evaluates it in two round trips; a repaint
  // between the two round trips moves the focus to the replacing button, so the resolved node would be the replaced one.
  assert.deepEqual(
    await page.evaluate(() => {
      const buttons = document.querySelectorAll('form[data-form=runtime][data-site=example] button[type=submit]');
      return {
        open: document.querySelector('details[data-section-key="runtime-example"]')?.open,
        focused: buttons.length === 1 && buttons[0] === document.activeElement,
      };
    }),
    { open: true, focused: true },
  );
  await form.locator('button[type=submit]').click();
  await setupNotice(page, /Another form saved changes to this document/);
  assert.equal(await textarea.inputValue(), draft, 'the stale document remains available to copy');
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#refresh').click();
  await page.locator('#notice[hidden]').waitFor({ state: 'attached' });
  assert.notEqual(await textarea.inputValue(), draft, 'refresh loads the updated document after confirmation');
  // A hung local write must release the editor without silently retrying an unknown outcome.
  await page.clock.install();
  let releaseTimeout,
    timeoutWrites = 0;
  const timedOut = new Promise((resolve) => {
    releaseTimeout = resolve;
  });
  t.resources.push(() => releaseTimeout());
  await page.route('**/_setup/api/config', async (route) => {
    timeoutWrites++;
    await timedOut;
    await route.abort().catch(() => {});
  });
  const timeoutDraft = (await textarea.inputValue()) + '\n# timeout draft retained\n';
  await textarea.fill(timeoutDraft);
  const attempted = page.waitForRequest('**/_setup/api/config');
  await form.locator('button[type=submit]').click();
  await attempted;
  await page.clock.fastForward(120_001);
  await page.locator('#notice[role=alert]').filter({ hasText: 'result may be unknown' }).waitFor();
  assert.equal(await textarea.inputValue(), timeoutDraft);
  assert.equal(await textarea.isDisabled(), false);
  assert.equal(await page.locator('#refresh').isDisabled(), false);
  assert.equal(timeoutWrites, 1);
  releaseTimeout();
  assert.deepEqual(errors, []);
});
