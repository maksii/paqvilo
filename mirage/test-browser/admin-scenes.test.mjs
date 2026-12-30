// @test-kind contract: the local admin app discovers scenes, confirms changes and tracks the run it actually started.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import {
  loopbackServer,
  refreshWorkspace,
  serveAdminFile,
  sharedAdminBrowser,
  workspaceSettled,
} from './shared-browser.mjs';

const openPage = sharedAdminBrowser();

test('a scene supplied by a portal pack runs, stops and restarts through the admin page', async (t) => {
  const sourceDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'admin-scenes-'));
  ownedFixture(t).remove(() => fs.rm(sourceDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(sourceDir, 'website.yml'), 'adx_websiteid: site\nadx_name: Example office');
  let runs = 0;
  const stopping = Promise.withResolvers();
  const scene = {
    name: 'Busy office',
    description: 'Process two requests.',
    async run({ progress, signal }) {
      if (++runs === 1) {
        progress(1, 2, 'First request');
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        await stopping.promise;
      } else progress(2, 2, 'Both requests complete');
    },
  };
  const app = await createSimulator({
    sourceDir,
    watch: false,
    port: 0,
    packs: [
      { id: 'activity', name: 'Activity', description: 'Local activity', matches: () => true, scenes: { busy: scene } },
    ],
  });
  ownedFixture(t).add(async () => {
    stopping.resolve();
    await app.close();
  });
  const page = await openPage(t, app.adminUrl);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(app.adminUrl.split('#')[0] + '#scenarios');
  await workspaceSettled(page);
  await page.getByRole('link', { name: 'Run scenes' }).click();
  const card = page.getByRole('article', { name: scene.name });
  const confirm = async (action) => {
    await card.getByRole('button', { name: action + ' Busy office' }).click();
    await page.locator('#confirm-submit').click();
    await page.locator('#confirm').waitFor({ state: 'hidden' });
  };
  await confirm('Start');
  await card.getByText('First request').waitFor();
  assert.equal(await page.locator('a[href$="/mirage/docs/scenes.md"]').count(), 1);
  await page.setViewportSize({ width: 390, height: 840 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await confirm('Stop');
  await card.getByText('Stopping', { exact: true }).waitFor();
  assert.equal(await card.getByRole('button').isDisabled(), true);
  stopping.resolve();
  await card.getByText('Stopped', { exact: true }).waitFor();
  await confirm('Restart');
  await card.getByText('Completed', { exact: true }).waitFor();
  assert.equal(await card.getByRole('progressbar').getAttribute('value'), '2');
  assert.equal(runs, 2);
  assert.deepEqual(errors, []);
});

async function fixture(t) {
  const source = {
    id: 'busy',
    packId: 'office',
    name: 'Morning shift',
    description: 'Review <orders> & assign them.',
    run: null,
  };
  const writes = [];
  const state = {
    csrf: 'fixture-csrf',
    capabilities: { powerPages: false },
    config: {},
    data: {},
    docs: {},
    status: { routes: ['/scenes'] },
  };
  const current = { scenes: [source], error: false, reads: 0 };
  const { origin } = await loopbackServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (body, status = 200) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/__sim/api/state') return send(state);
    if (url.pathname === '/__sim/api/scenes') {
      current.reads++;
      return current.error ? send({ error: 'Scene registry unavailable' }, 503) : send({ scenes: current.scenes });
    }
    if (req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      writes.push([url.pathname, JSON.parse(body), req.headers['x-sim-csrf']]);
      if (url.pathname.endsWith('/stop')) return send({ error: 'This scene run is no longer active.' }, 409);
      source.run = { runId: 'first', status: 'running', startedAt: '2026-01-01T08:00:00Z', completed: 0, total: 0 };
      if (current.lostStart) {
        source.run.status = 'completed';
        source.run.finishedAt = '2026-01-01T08:00:01Z';
        return send({ error: 'Start response lost.' }, 502);
      }
      return send({ scene: source });
    }
    return serveAdminFile(res, url);
  });
  const page = await openPage(t, origin);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(origin + '/__sim/#scenes');
  await workspaceSettled(page);
  return { source, writes, state, current, page };
}

test('scene controls confirm local changes, preserve focus across progress and stop only the displayed run', async (t) => {
  const { source, writes, page, current } = await fixture(t);
  for (let i = 1; i <= 24; i++) current.scenes.push({ ...source, id: 'idle-' + i, name: 'Idle ' + i });
  const card = page.getByRole('article', { name: source.name });
  assert.ok((await card.innerText()).includes(source.description));
  await card.getByRole('button', { name: 'Start Morning shift' }).click();
  assert.match(await page.locator('#confirm-message').innerText(), /local data/);
  await page.locator('#confirm-cancel').click();
  assert.deepEqual(writes, []);
  await card.getByRole('button', { name: 'Start Morning shift' }).click();
  await page.locator('#confirm-submit').click();
  const stop = card.getByRole('button', { name: 'Stop Morning shift' });
  await stop.waitFor();
  assert.equal(await stop.evaluate((button) => button === document.activeElement), true);
  const cards = await page.evaluateHandle(() => Array.from(document.querySelectorAll('.scene')));
  assert.equal(await cards.evaluate((items) => items.length), 25);
  Object.assign(source.run, { completed: 3, total: 7, message: 'Checking <orders>' });
  await card.getByText('Checking <orders>').waitFor();
  assert.equal(await cards.evaluate((items) => items.filter((item) => !item.isConnected).length), 0);
  assert.equal(await card.getByRole('progressbar').getAttribute('value'), '3');
  assert.equal(await stop.evaluate((button) => button === document.activeElement), true);
  await stop.click();
  source.run = { ...source.run, runId: 'second', status: 'failed', message: 'Scene failed.' };
  await page.locator('#confirm-submit').click();
  await page.locator('#confirm-error').getByText('This scene run is no longer active.').waitFor();
  await page.locator('#confirm-cancel').click();
  await card.getByText('Scene failed.').waitFor();
  await card.getByRole('button', { name: 'Restart Morning shift' }).waitFor();
  assert.deepEqual(writes, [
    ['/__sim/api/scenes/busy/start', { expectedRunId: null }, 'fixture-csrf'],
    ['/__sim/api/scenes/busy/stop', { runId: 'first' }, 'fixture-csrf'],
  ]);
});

async function observeSceneReads(page) {
  // Count requests as they start, before the network can race a visibility change.
  await page.evaluate(() => {
    globalThis.sceneReads = 0;
    const fetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (url === '/__sim/api/scenes') globalThis.sceneReads++;
      return fetch(url, options);
    };
  });
  return (value) =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value });
      document.dispatchEvent(new Event('visibilitychange'));
      return globalThis.sceneReads;
    }, value);
}

test('returning to Scenes picks up activity started elsewhere without polling hidden or idle views', async (t) => {
  const { page, source } = await fixture(t);
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2030-01-01T00:01:00Z'));
  const hidden = await observeSceneReads(page);

  await hidden(true);
  source.run = { runId: 'external', status: 'running', startedAt: '2026-01-01T08:00:00Z', completed: 0, total: 0 };
  assert.equal(await hidden(false), 1, 'returning to an idle list immediately reads the latest runs');
  await page.getByRole('button', { name: 'Stop Morning shift' }).waitFor();
  await hidden(true);
  await page.clock.fastForward(5000);
  assert.equal(await page.evaluate(() => globalThis.sceneReads), 1, 'no background polls');

  source.run.status = 'completed';
  assert.equal(await hidden(false), 2);
  await page.getByRole('button', { name: 'Restart Morning shift' }).waitFor();
  await page.clock.fastForward(5000);
  assert.equal(await page.evaluate(() => globalThis.sceneReads), 2, 'no idle polls');
  await page.locator('#navigation a[href="#home"]').click();
  await page.locator('.scene-list').waitFor({ state: 'detached' });
  await hidden(true);
  assert.equal(await hidden(false), 2, 'leaving the view removes its visibility listener');
});

for (const manual of [false, true]) {
  const kind = manual ? 'manual refresh' : 'background read';
  test(`returning to Scenes during a ${kind} discards an obsolete idle response`, async (t) => {
    const { page, source } = await fixture(t);
    const hidden = await observeSceneReads(page);
    // Hold both responses after they arrive, even if their request is subsequently cancelled.
    await page.evaluate(() => {
      const fetch = globalThis.fetch;
      const hold = () => ({ arrived: Promise.withResolvers(), resume: Promise.withResolvers() });
      globalThis.stale = hold();
      globalThis.fresh = hold();
      const gates = [globalThis.stale, globalThis.fresh];
      globalThis.fetch = async (url, options) => {
        if (url !== '/__sim/api/scenes' || !gates.length) return fetch(url, options);
        const gate = gates.shift();
        const response = await fetch(url, options);
        const snapshot = Response.json(await response.json());
        gate.arrived.resolve();
        await gate.resume.promise;
        return snapshot;
      };
    });
    if (manual) await page.locator('#refresh').evaluate((button) => button.click());
    else {
      await hidden(true);
      await hidden(false);
    }
    await page.evaluate(() => globalThis.stale.arrived.promise);
    await hidden(true);
    source.run = { runId: 'external', status: 'running', startedAt: '2026-01-01T08:00:00Z', completed: 0, total: 0 };
    await hidden(false);
    await page.evaluate(() => globalThis.stale.resume.resolve());
    assert.equal(await page.evaluate(() => globalThis.sceneReads), 2);
    await page.evaluate(() => globalThis.fresh.arrived.promise);
    if (manual) assert.equal(await page.locator('#refresh').isDisabled(), true, 'Refresh still owns the read');
    await page.evaluate(() => globalThis.fresh.resume.resolve());
    await page.getByRole('button', { name: 'Stop Morning shift' }).waitFor();
    await workspaceSettled(page);
    assert.equal(await page.locator('#refresh').isEnabled(), true);
  });
}

test('scene discovery distinguishes an empty registry, a failed read and a runtime without scenes', async (t) => {
  const { state, current, page } = await fixture(t);
  current.scenes = [];
  await refreshWorkspace(page);
  await page.getByText('No scenes available').waitFor();
  current.error = true;
  await refreshWorkspace(page);
  await page.getByText(/Scene registry unavailable/).waitFor();
  assert.equal(await page.getByText('No scenes available').count(), 0);
  const reads = current.reads;
  state.status.routes = [];
  await page.reload();
  await workspaceSettled(page);
  assert.equal(await page.locator('#navigation a[href="#scenes"]').count(), 0);
  assert.equal(current.reads, reads);
});

test('a failed registry refresh blocks even a keyboard activation until status recovers', async (t) => {
  const { current, page, writes } = await fixture(t);
  current.error = true;
  await refreshWorkspace(page);
  await page.getByText(/Scene registry unavailable/).waitFor();
  const start = page.getByRole('button', { name: 'Start Morning shift' });
  assert.equal(await start.isDisabled(), true);
  await start.press('Enter');
  assert.equal(await page.locator('#confirm').isVisible(), false);
  current.error = false;
  await refreshWorkspace(page);
  await start.click();
  current.error = true;
  await page.locator('#confirm-submit').click();
  await page.locator('#confirm').waitFor({ state: 'hidden' });
  await page.getByText(/Scene registry unavailable/).waitFor();
  assert.equal(await start.isDisabled(), true);
  assert.deepEqual(writes, []);
});

test('a rejected stop cannot repeat through the original confirmation, even when the run is still visible', async (t) => {
  const { page, writes } = await fixture(t);
  const submit = page.locator('#confirm-submit');
  await page.getByRole('button', { name: 'Start Morning shift' }).click();
  await submit.click();
  await page.getByRole('button', { name: 'Stop Morning shift' }).click();
  await submit.click();
  await page
    .locator('#confirm-error')
    .getByText(/review the latest scene status/)
    .waitFor();
  await submit.click();
  await page.locator('#confirm').waitFor({ state: 'hidden' });
  assert.equal(writes.length, 2, 'the second submit only returns to the updated list');
});

for (const lostStart of [false, true]) {
  test(`a fast completed run requires a fresh confirmation after ${lostStart ? 'a lost response' : 'a change in another tab'}`, async (t) => {
    const { current, page, source, writes } = await fixture(t);
    const card = page.getByRole('article', { name: source.name });
    await card.getByRole('button', { name: 'Start Morning shift' }).click();
    current.lostStart = lostStart;
    if (!lostStart)
      source.run = {
        runId: 'other',
        status: 'completed',
        startedAt: '2026-01-01T08:00:00Z',
        finishedAt: '2026-01-01T08:00:01Z',
        completed: 2,
        total: 2,
      };
    const submit = page.locator('#confirm-submit');
    await submit.click();
    await page.waitForFunction(
      () => !document.querySelector('#confirm').open || !document.querySelector('#confirm-error').hidden,
    );
    if ((await submit.isVisible()) && (await submit.isEnabled())) {
      await submit.click();
      await workspaceSettled(page);
    }
    assert.equal(writes.length, lostStart ? 1 : 0, 'one confirmation must not start a second run');
    await page.locator('#confirm').waitFor({ state: 'hidden' });
    await card.getByText('Completed', { exact: true }).waitFor();
    assert.match(await page.locator('#notification').innerText(), /review/i);
    const restart = card.getByRole('button', { name: 'Restart Morning shift' });
    assert.ok(await restart.evaluate((button) => button === document.activeElement));
    current.lostStart = false;
    await restart.click();
    await submit.click();
    await card.getByRole('button', { name: 'Stop Morning shift' }).waitFor();
    assert.equal(writes.length, lostStart ? 2 : 1);
  });
}
