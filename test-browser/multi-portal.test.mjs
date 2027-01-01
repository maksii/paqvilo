// @test-kind contract+security: toolkit browser lifecycle, origin isolation and external credential confinement.
import { makeTemporaryDirectorySync, ownedFixture, drainFixture } from '../mirage/testing/owned-fixture.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { loadDevTargets } from '../lense/dev-targets.mjs';
import { openBrowser } from '../lense/browser.mjs';
import { startDevSessions } from '../lense/dev-sessions.mjs';
import { readDiscovery } from '../lense/commands/agent.mjs';
import { createFixture, HOME_ID } from '../test/fixture.mjs';
import { servesAgentSession } from './helpers/agent-endpoint.mjs';
import { PROFILE_RELEASE_RETRIES } from './helpers/profile-cleanup.mjs';
import { ownDrainedServers } from './helpers/owned-server.mjs';
import { syntheticEvidencePath } from '../scripts/collect-evidence.mjs';
import { workflowSteps } from '../test/helpers/workflow-step.mjs';
import { operationBudget } from '../test/helpers/operation-budget.mjs';

const APP = 'web-files/app.js';
const CSS = 'web-files/theme.css';
const script = (value) => `window.localSite = ${JSON.stringify(value)};\n`;
const style = (color) => `#theme { color: ${color}; }\n`;
// lense/dev-sessions.mjs rebuilds a failed portal activation only after this interval.
const ACTIVATION_RETRY_COOLDOWN_MS = 5000;

async function serve(name, servers, { redirectTo, markup = '' } = {}) {
  const requests = [];
  const server = http.createServer((request, response) => {
    if (!request.url.startsWith('/')) return response.writeHead(403).end();
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    requests.push({ method: request.method, pathname });
    response.setHeader('cache-control', 'no-store');
    if (pathname === '/scripts/app.js')
      return response.writeHead(200, { 'content-type': 'text/javascript' }).end(script(`online-${name}`));
    if (pathname === '/theme.css')
      return response.writeHead(200, { 'content-type': 'text/css' }).end(style('rgb(1, 2, 3)'));
    if (pathname === '/favicon.ico') return response.writeHead(204).end();
    if (pathname.startsWith('/__paqvilo/'))
      return response.writeHead(500).end('A local endpoint leaked to the fixture server');
    response
      .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(
        `<!doctype html><html><head><title>${name} fixture</title>${redirectTo ? `<meta http-equiv="refresh" content="0.3;url=${redirectTo}">` : ''}<link rel="stylesheet" href="/theme.css"><script src="/scripts/app.js"></script></head><body><h1>${name} synthetic portal</h1>${markup}<p id="theme">Same-path resource isolation</p></body></html>`,
      );
  });
  server.on('connect', (_request, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { name, origin: `http://127.0.0.1:${server.address().port}`, requests };
}

test('headless checks preserve the saved headed window placement in owned and selected external profiles', async (t) => {
  const work = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'pp-headless-placement-'));
  const servers = [];
  let browser;
  ownedFixture(t).add(async () => {
    t.diagnostic('placement cleanup browser: start');
    await browser?.close();
    t.diagnostic('placement cleanup browser: complete');
  });
  ownedFixture(t).add(async () => {
    t.diagnostic('placement cleanup servers: start');
    await drainFixture(
      [...servers].map((server) => async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }),
    );
    t.diagnostic('placement cleanup servers: complete');
  });
  ownedFixture(t).remove(async () => {
    t.diagnostic('placement cleanup profile: start');
    fs.rmSync(work, { recursive: true, force: true, ...PROFILE_RELEASE_RETRIES });
    t.diagnostic('placement cleanup profile: complete');
  });
  const fixture = await serve('placement', servers);
  const launch = chromium.launchPersistentContext;
  t.mock.method(chromium, 'launchPersistentContext', function (profile, options) {
    return launch.call(this, profile, {
      ...options,
      proxy: { server: fixture.origin, bypass: '127.0.0.1,localhost' },
      args: [
        ...options.args,
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      ],
    });
  });
  const channel = process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium');
  for (const external of [false, true]) {
    const phase = external ? 'external' : 'owned';
    const root = path.join(work, external ? 'external' : 'profiles/test-dev');
    const child = external ? 'Profile 2' : 'Default';
    const prefs = path.join(root, child, 'Preferences');
    fs.mkdirSync(path.dirname(prefs), { recursive: true });
    fs.writeFileSync(
      prefs,
      JSON.stringify({
        browser: { window_placement: { left: 0, top: 0, right: 1200, bottom: 820, maximized: false } },
      }),
    );
    t.diagnostic(`placement ${phase} open: start`);
    browser = await openBrowser({
      configDir: work,
      siteName: 'test',
      envName: 'dev',
      browser: {
        channel,
        headless: true,
        ...(external ? { userDataDir: root, profileDirectory: child } : { profileDir: 'profiles' }),
      },
    });
    t.diagnostic(`placement ${phase} open: complete`);
    const page = browser.context.pages()[0] ?? (await browser.context.newPage());
    t.diagnostic(`placement ${phase} goto: start`);
    await page.goto(fixture.origin);
    t.diagnostic(`placement ${phase} goto: complete`);
    assert.deepEqual(
      page.viewportSize(),
      { width: 1440, height: 900 },
      'verification retains its independent test viewport',
    );
    t.diagnostic(`placement ${phase} close: start`);
    await browser.close();
    t.diagnostic(`placement ${phase} close: complete`);
    browser = null;
    const saved = JSON.parse(fs.readFileSync(prefs, 'utf8')).browser.window_placement;
    assert.equal(saved.right - saved.left, 1200);
    assert.equal(saved.bottom - saved.top, 820);
    assert.equal(saved.maximized, false);
    if (external)
      assert.equal(fs.existsSync(`${root}.session.json`), false, 'no external session credentials are exported');
  }
});

// Toolkit profiles keep Edge at its historical path; other channels live under default/<channel>/.
const toolkitProfile = (work, channel, name) =>
  channel === 'msedge' ? path.join(work, 'profiles', name) : path.join(work, 'profiles', 'default', channel, name);

const CATALOGUE_OPERATIONS = 16;
const OPERATION_GUARD_MS = 300_000;

test(
  'one catalogue browser isolates lazy portal sessions, environments, panels, APIs and source refreshes',
  { timeout: operationBudget(CATALOGUE_OPERATIONS, OPERATION_GUARD_MS) },
  async (t) => {
    const work = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'pp-multi-portal-'));
    const alpha = createFixture();
    const beta = createFixture();
    const servers = [];
    let browser;
    let runtime;
    const stopped = new AbortController();
    const step = workflowSteps(t, {
      guardMs: OPERATION_GUARD_MS,
      operations: CATALOGUE_OPERATIONS,
      abort: async () => {
        stopped.abort();
        if (!browser) return false;
        await browser.close();
        return true;
      },
    });
    const launches = [];
    const launch = chromium.launchPersistentContext;
    ownedFixture(t).add(async () => {
      chromium.launchPersistentContext = launch;
    });
    ownedFixture(t).add(async () => {
      await runtime?.close();
    });
    ownedFixture(t).add(async () => {
      await browser?.close();
    });
    ownDrainedServers(t, servers);
    ownedFixture(t).remove(async () => {
      alpha.cleanup();
    });
    ownedFixture(t).remove(async () => {
      beta.cleanup();
    });
    ownedFixture(t).remove(async () => {
      fs.rmSync(work, { recursive: true, force: true, ...PROFILE_RELEASE_RETRIES });
    });
    const [alphaDev, alphaTest, betaDev, betaExtra, foreign] = await step(
      'start the five loopback fixture origins',
      () =>
        Promise.all(
          ['alpha-dev', 'alpha-test', 'beta-dev', 'beta-extra', 'foreign'].map((name) => serve(name, servers)),
        ),
    );
    for (const [fixture, name, color] of [
      [alpha, 'alpha-v1', 'rgb(10, 20, 30)'],
      [beta, 'beta-v1', 'rgb(40, 50, 60)'],
    ]) {
      fixture.write(APP, script(name));
      fixture.write(CSS, style(color));
      fixture.write(
        `${CSS}.webfile.yml`,
        `adx_name: theme.css\nadx_partialurl: theme.css\nadx_parentpageid: ${HOME_ID}\nfilename: theme.css\n`,
      );
    }
    const channel = process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium');
    const config = path.join(work, 'paqvilo.config.yml');
    fs.writeFileSync(
      config,
      JSON.stringify(
        {
          defaultSite: 'alpha',
          browser: { channel, headless: true, debugPort: 0, profileDir: 'profiles' },
          defaults: { scope: 'all' },
          sites: {
            alpha: {
              source: alpha.dir,
              defaultEnv: 'dev',
              environments: { dev: alphaDev.origin, test: alphaTest.origin },
            },
            beta: { source: beta.dir, defaultEnv: 'dev', environments: { dev: betaDev.origin } },
          },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(work, '.env'), `PAQVILO_PORTALS=all\nPAQVILO_BETA_ENV_EXTRA=${betaExtra.origin}\n`);
    const selection = await step('load all catalogue targets including the configured environment', () =>
      loadDevTargets({ config }, {}),
    );
    assert.equal(selection.mode, 'all');
    assert.equal(selection.targets.length, 4, 'the per-site .env origin joins the catalogue');
    assert.deepEqual(
      new Set(selection.targets.map((cfg) => cfg.origin)),
      new Set([alphaDev.origin, alphaTest.origin, betaDev.origin, betaExtra.origin]),
    );
    assert.equal(
      selection.initial,
      selection.targets.find((cfg) => cfg.origin === alphaDev.origin),
    );
    chromium.launchPersistentContext = async function (profileDir, options) {
      launches.push(profileDir);
      return launch.call(this, profileDir, {
        ...options,
        proxy: { server: foreign.origin, bypass: '127.0.0.1,localhost' },
        args: [
          ...options.args,
          '--disable-background-networking',
          '--disable-component-update',
          '--disable-sync',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
        ],
      });
    };
    browser = await step('open the dedicated catalogue browser', async (signal) => {
      const opened = await openBrowser(selection.initial);
      if (signal.aborted) {
        await opened.close();
        signal.throwIfAborted();
      }
      return opened;
    });
    chromium.launchPersistentContext = launch;
    assert.equal(launches.length, 1);
    assert.equal(
      launches[0],
      toolkitProfile(work, channel, 'catalogue'),
      'all-portal mode uses a dedicated catalogue profile',
    );
    const { context } = browser;
    const contextPageListeners = context.listenerCount('page');
    const errors = [];
    const observe = (page) => page.on('pageerror', (error) => errors.push(error.message));
    context.pages().forEach(observe);
    context.on('page', observe);
    const logs = [];
    // A tab whose initial document kept a draft is never overlaid until a manual reload: no overlaid commit follows.
    const unoverlaid = new AbortController();
    const log = (line) => {
      logs.push(line);
      if (/^WARN\b.*initial document opened before local interception was ready/.test(line))
        unoverlaid.abort(new Error(`A tab kept a document the overlay did not serve: ${line}`));
    };
    runtime = await step('initialize only the selected catalogue source', async (signal) => {
      const started = await startDevSessions(context, selection, { log, debugPort: null });
      if (signal.aborted) {
        await started.close();
        signal.throwIfAborted();
      }
      return started;
    });
    assert.deepEqual(
      [...runtime.active.keys()],
      [alphaDev.origin],
      'only the selected source is initialized before a portal is visited',
    );
    assert.ok(
      [alphaDev, alphaTest, betaDev, betaExtra, foreign].every((fixture) => fixture.requests.length === 0),
      'registering the catalogue never visits environments',
    );
    const main = await step(
      'select the initial blank catalogue tab',
      async () => context.pages()[0] ?? (await context.newPage()),
    );
    const assertPortal = async (page, fixture, value, color) => {
      try {
        await page.waitForFunction((expected) => window.localSite === expected, value);
      } catch (cause) {
        let timer;
        const observed = await Promise.race([
          page
            .evaluate(() => ({
              localSite: window.localSite,
              readyState: document.readyState,
              draftTrackers: Object.getOwnPropertyNames(window)
                .filter((name) => name.startsWith('__paqviloLateDraft_') && !name.endsWith('Changed'))
                .map((name) => ({
                  dirty: window[name]?.dirty?.(),
                  binding: typeof window[name + 'Changed'],
                })),
            }))
            .catch(() => ({ unavailable: true })),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 2000, { unavailable: true });
          }),
        ]).finally(() => clearTimeout(timer));
        throw new Error(
          `Local source readiness failed: ${JSON.stringify({ fixture: fixture.name, expected: value, observed, warnings: logs.filter((line) => /WARN|ERROR/.test(line)).slice(-8) })}`,
          { cause },
        );
      }
      await page.waitForFunction(
        (label) => document.getElementById('paqvilo-panel')?.dataset.label === label,
        fixture.name.replace(/-(dev|test|extra)$/, ' @ $1'),
      );
      assert.equal(await page.locator('#paqvilo-panel').count(), 1, 'one current panel owns the page');
      assert.equal(await page.locator('#theme').evaluate((node) => getComputedStyle(node).color), color);
    };
    // Pages whose main-frame document the overlay served. A session emits 'hit' for every navigation it answers,
    // also one without applied sources (which pageHits does not keep), and records it before fulfilling the response.
    // Sessions activate lazily, so every record that joins runtime.active is tracked before it answers a request.
    const navHits = new WeakSet();
    const trackHits = (record) =>
      record.session.on('hit', (hit) => {
        if (hit.navigation && hit.page) navHits.add(hit.page);
      });
    for (const record of runtime.active.values()) trackHits(record);
    const activate = runtime.active.set;
    runtime.active.set = function (origin, record) {
      trackHits(record);
      return activate.call(this, origin, record);
    };
    // A tab opened while the runtime is live can request its first document before interception attaches. The
    // interceptor then loads that document once more, which replaces a panel already drawn in it. Resolves with the
    // tab on its first main-frame commit of a document the overlay served, which no late reload replaces. Call it in
    // the same turn the tab is obtained. A popup is reported after its first commit: `reported` accepts that
    // document when the overlay already served it (a late reload needs setup round trips after the report).
    const overlaidDocument = (page, { reported = false } = {}) =>
      new Promise((resolve, reject) => {
        const signal = AbortSignal.any([stopped.signal, unoverlaid.signal]);
        if (signal.aborted) return reject(signal.reason);
        if (reported && navHits.has(page)) return resolve(page);
        const settle = (finish, value) => {
          page.off('framenavigated', committed);
          signal.removeEventListener('abort', aborted);
          finish(value);
        };
        const committed = (frame) => {
          if (frame === page.mainFrame() && navHits.has(page)) settle(resolve, page);
        };
        const aborted = () => settle(reject, signal.reason);
        page.on('framenavigated', committed);
        signal.addEventListener('abort', aborted, { once: true });
      });
    let switcher;
    await step('observe local initial application and catalogue choices', async () => {
      await main.goto(alphaDev.origin, { waitUntil: 'load' });
      await assertPortal(main, alphaDev, 'alpha-v1', 'rgb(10, 20, 30)');
      await main.locator('#paqvilo-panel .pill').click();
      switcher = main.getByLabel('Portal / environment');
      assert.equal(await switcher.locator('option').count(), 4);
      assert.ok(
        (await switcher.locator('option').allTextContents()).includes('beta @ extra'),
        'the .env-added environment is selectable in the panel',
      );
    });
    await step('activate another source through the catalogue switcher', async () => {
      await Promise.all([
        main.waitForNavigation({ waitUntil: 'load' }),
        switcher.selectOption({ label: 'beta @ dev' }).then(() => main.locator('[data-target-go]').click()),
      ]);
      await assertPortal(main, betaDev, 'beta-v1', 'rgb(40, 50, 60)');
      assert.equal(runtime.active.size, 2, 'navigation in an existing tab activates its matching source');
    });
    let popup;
    await step('activate the alternate environment through a popup', async () => {
      await main.goto(alphaDev.origin, { waitUntil: 'load' });
      await assertPortal(main, alphaDev, 'alpha-v1', 'rgb(10, 20, 30)');
      [popup] = await Promise.all([
        once(main, 'popup', { signal: stopped.signal }).then(([page]) => overlaidDocument(page, { reported: true })),
        main.evaluate((url) => window.open(url, '_blank'), alphaTest.origin),
      ]);
      await assertPortal(popup, alphaTest, 'alpha-v1', 'rgb(10, 20, 30)');
    });
    let betaPage, extraOne, extraTwo, foreignPage;
    await step('activate concurrent matching tabs and exclude the foreign origin', async () => {
      [betaPage, extraOne, extraTwo] = await Promise.all([context.newPage(), context.newPage(), context.newPage()]);
      await Promise.all([
        betaPage.goto(betaDev.origin),
        extraOne.goto(betaExtra.origin),
        extraTwo.goto(betaExtra.origin),
        overlaidDocument(betaPage),
        overlaidDocument(extraOne),
        overlaidDocument(extraTwo),
      ]);
      await Promise.all([
        assertPortal(betaPage, betaDev, 'beta-v1', 'rgb(40, 50, 60)'),
        assertPortal(extraOne, betaExtra, 'beta-v1', 'rgb(40, 50, 60)'),
        assertPortal(extraTwo, betaExtra, 'beta-v1', 'rgb(40, 50, 60)'),
      ]);
      assert.equal(runtime.active.size, 4, 'concurrent visits share one activation per origin');
      foreignPage = await context.newPage();
      await foreignPage.goto(foreign.origin, { waitUntil: 'load' });
      assert.equal(await foreignPage.evaluate(() => window.localSite), 'online-foreign');
      assert.equal(await foreignPage.locator('#paqvilo-panel').count(), 0);
      assert.equal(runtime.active.size, 4);
    });
    const alphaRecord = runtime.active.get(alphaDev.origin);
    const alphaTestRecord = runtime.active.get(alphaTest.origin);
    const betaRecord = runtime.active.get(betaDev.origin);
    const extraRecord = runtime.active.get(betaExtra.origin);
    const generations = new Map();
    await step('record the initial document generation for every tab', async () => {
      for (const page of [main, popup, betaPage, extraOne, extraTwo, foreignPage]) {
        generations.set(page, 0);
        page.on('framenavigated', (frame) => {
          if (frame === page.mainFrame()) generations.set(page, generations.get(page) + 1);
        });
        await page.evaluate(() => {
          window.keepOnCssSwap = true;
        });
      }
    });
    const refreshed = (record) => once(record.session, 'refreshed', { signal: stopped.signal });
    await step('apply CSS to matching environments without navigation', async () => {
      const cssRefreshes = [refreshed(alphaRecord), refreshed(alphaTestRecord)];
      alpha.write(CSS, style('rgb(70, 80, 90)'));
      for (const [event] of await Promise.all(cssRefreshes)) assert.equal(event.how, 'css');
      for (const [page, fixture] of [
        [main, alphaDev],
        [popup, alphaTest],
      ]) {
        await page.waitForFunction(
          () => getComputedStyle(document.getElementById('theme')).color === 'rgb(70, 80, 90)',
        );
        await assertPortal(page, fixture, 'alpha-v1', 'rgb(70, 80, 90)');
        assert.equal(await page.evaluate(() => window.keepOnCssSwap), true);
      }
      assert.ok(
        [...generations.values()].every((count) => count === 0),
        'CSS saves do not navigate any portal or foreign tab',
      );
    });
    await step('reload JavaScript only in matching source tabs', async () => {
      const jsRefreshes = [refreshed(alphaRecord), refreshed(alphaTestRecord)];
      alpha.write(APP, script('alpha-v2'));
      for (const [event] of await Promise.all(jsRefreshes)) assert.equal(event.how, 'reload');
      await Promise.all([
        assertPortal(main, alphaDev, 'alpha-v2', 'rgb(70, 80, 90)'),
        assertPortal(popup, alphaTest, 'alpha-v2', 'rgb(70, 80, 90)'),
      ]);
      assert.ok(generations.get(main) > 0 && generations.get(popup) > 0);
      for (const page of [betaPage, extraOne, extraTwo, foreignPage])
        assert.equal(generations.get(page), 0, 'a different source save never reloads this page');
    });
    const panelCall = (page, token, body) =>
      page.evaluate(
        async ({ token, body }) => {
          const response = await fetch('/__paqvilo/api/mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-paqvilo-token': token },
            body: JSON.stringify(body),
          });
          return { status: response.status, body: await response.json() };
        },
        { token, body },
      );
    await step('refuse foreign tokens and keep source modes independent', async () => {
      assert.equal(
        (await panelCall(betaPage, alphaRecord.panel.stateFor(main).token, { online: true })).status,
        403,
        'a different portal panel token is refused',
      );
      assert.equal(betaRecord.session.bypass, false);
      assert.equal(
        (await panelCall(betaPage, betaRecord.panel.stateFor(betaPage).token, { online: true })).body.ok,
        true,
      );
      await betaPage.goto(betaDev.origin, { waitUntil: 'load' });
      await assertPortal(betaPage, betaDev, 'online-beta-dev', 'rgb(1, 2, 3)');
      assert.equal(
        extraRecord.session.bypass,
        false,
        'online/local mode is independent between environments sharing sources',
      );
      await assertPortal(extraOne, betaExtra, 'beta-v1', 'rgb(40, 50, 60)');
      assert.equal(alphaRecord.session.bypass, false);
      assert.equal(
        (await panelCall(betaPage, betaRecord.panel.stateFor(betaPage).token, { online: false })).body.ok,
        true,
      );
      await betaPage.goto(betaDev.origin, { waitUntil: 'load' });
      await assertPortal(betaPage, betaDev, 'beta-v1', 'rgb(40, 50, 60)');
    });
    await step('refresh all lazily activated tabs without reloading other sources', async () => {
      const alphaGenerations = [generations.get(main), generations.get(popup)];
      const betaRefreshes = [refreshed(betaRecord), refreshed(extraRecord)];
      beta.write(APP, script('beta-v2'));
      for (const [event] of await Promise.all(betaRefreshes)) assert.equal(event.how, 'reload');
      await Promise.all([
        assertPortal(betaPage, betaDev, 'beta-v2', 'rgb(40, 50, 60)'),
        assertPortal(extraOne, betaExtra, 'beta-v2', 'rgb(40, 50, 60)'),
        assertPortal(extraTwo, betaExtra, 'beta-v2', 'rgb(40, 50, 60)'),
      ]);
      assert.deepEqual(
        [generations.get(main), generations.get(popup)],
        alphaGenerations,
        'a lazily activated source refresh leaves the first site alone',
      );
      assert.equal(generations.get(foreignPage), 0);
    });
    const discoveries = [];
    await step('verify bounded agent APIs origin confinement and read-only portal traffic', async () => {
      for (const [origin, record] of runtime.active) {
        assert.ok(record.agent, 'each initialized portal exposes its own bounded agent API');
        const discovery = await readDiscovery(record.agent.discoveryFile);
        assert.equal(discovery.endpoint, record.agent.endpoint);
        discoveries.push({ file: record.agent.discoveryFile, ...discovery });
        const pages = await (
          await fetch(discovery.endpoint + '/v1/pages', {
            redirect: 'error',
            signal: stopped.signal,
            headers: { authorization: `Bearer ${discovery.token}` },
          })
        ).json();
        assert.ok(pages.pages.length > 0);
        assert.ok(
          pages.pages.every((page) => new URL(page.url).origin === origin),
          'agent discovery sees only its configured origin',
        );
        const status = await (
          await fetch(discovery.endpoint + '/v1/session', {
            redirect: 'error',
            signal: stopped.signal,
            headers: { authorization: `Bearer ${discovery.token}` },
          })
        ).json();
        assert.equal(status.browserScope.mode, 'all');
        assert.equal(status.browserScope.stopScope, 'browser');
        assert.deepEqual(
          new Set(status.browserScope.targets.map((target) => target.origin)),
          new Set(selection.targets.map((target) => target.origin)),
        );
      }
      const refusedAgent = await fetch(discoveries[1].endpoint + '/v1/session', {
        redirect: 'error',
        signal: stopped.signal,
        headers: { authorization: `Bearer ${discoveries[0].token}` },
      });
      assert.equal(refusedAgent.status, 401);
      assert.deepEqual(errors, []);
      assert.ok(
        !logs.some((line) => /\bERROR\b/.test(line)),
        'no target setup or watcher errors were hidden by another portal',
      );
      assert.ok(
        [alphaDev, alphaTest, betaDev, betaExtra, foreign].every((fixture) =>
          fixture.requests.every((request) => request.method === 'GET' && !request.pathname.startsWith('/__paqvilo/')),
        ),
        'all business-origin traffic is GET and panel endpoints stay local',
      );
    });
    const activeCount = runtime.active.size;
    await step('drain every target and verify listeners discovery and interception are removed', async () => {
      await runtime.close();
      await runtime.close();
      runtime = null;
      for (const page of [main, popup, betaPage, extraOne, extraTwo, foreignPage])
        assert.equal(await page.locator('#paqvilo-panel').count(), 0, 'teardown removes every target panel');
      for (const discovery of discoveries)
        assert.equal(fs.existsSync(discovery.file), false, 'agent discovery is removed');
      for (const discovery of discoveries)
        assert.equal(
          await servesAgentSession(discovery, { signal: stopped.signal }),
          false,
          'agent API listener is closed',
        );
      context.off('page', observe);
      assert.equal(
        context.listenerCount('page'),
        contextPageListeners,
        'session teardown releases catalogue page listeners',
      );
      await main.goto(alphaDev.origin, { waitUntil: 'load' });
      assert.equal(
        await main.evaluate(() => window.localSite),
        'online-alpha-dev',
        'detached pages use server resources again',
      );
    });
    fs.writeFileSync(
      syntheticEvidencePath(
        fileURLToPath(new URL('../.paqvilo/', import.meta.url)),
        'multi-portal-round',
        'acceptance.json',
      ),
      JSON.stringify(
        {
          configuredOrigins: selection.targets.length,
          activatedOrigins: activeCount,
          sites: ['alpha', 'beta'],
          envAddedOrigin: true,
          navigationAndPopup: true,
          samePathResourceIsolation: true,
          selectiveReload: true,
          independentMode: true,
          isolatedAgentApis: discoveries.length,
          cleanup: true,
          errors,
        },
        null,
        2,
      ),
    );
  },
);

test('all-day navigation retains template edits after commit and recovers a restored checkout without restart', async (t) => {
  const work = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'pp-all-day-'));
  const alpha = createFixture();
  const beta = createFixture();
  const hidden = `${beta.dir}-temporarily-missing`;
  const servers = [];
  const logs = [];
  let browser, runtime;
  ownedFixture(t).add(async () => {
    await runtime?.close();
  });
  ownedFixture(t).add(async () => {
    await browser?.close();
  });
  ownDrainedServers(t, servers);
  ownedFixture(t).add(async () => {
    if (fs.existsSync(hidden)) fs.renameSync(hidden, beta.dir);
  });
  ownedFixture(t).remove(async () => {
    alpha.cleanup();
  });
  ownedFixture(t).remove(async () => {
    beta.cleanup();
  });
  ownedFixture(t).remove(async () => {
    fs.rmSync(work, { recursive: true, force: true, ...PROFILE_RELEASE_RETRIES });
  });
  const header = 'web-templates/header/Header.webtemplate.source.html';
  const original = '<h2 id="work-status">Initial status</h2>\n';
  alpha.write(header, original);
  alpha.write(APP, script('alpha-first'));
  alpha.commit();
  beta.write(APP, script('beta-restored'));
  fs.renameSync(beta.dir, hidden);
  const alphaServer = await serve('all-day-alpha', servers, { markup: original });
  const betaServer = await serve('all-day-beta', servers);
  const channel = process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium');
  const config = path.join(work, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    JSON.stringify({
      defaultSite: 'alpha',
      portals: 'all',
      browser: { channel, profileDir: 'profiles', headless: true },
      sites: {
        alpha: { source: alpha.dir, environments: { dev: alphaServer.origin } },
        beta: { source: beta.dir, environments: { dev: betaServer.origin } },
      },
    }),
  );
  const selection = await loadDevTargets({ config }, {});
  const launch = chromium.launchPersistentContext;
  t.mock.method(chromium, 'launchPersistentContext', function (profile, options) {
    return launch.call(this, profile, {
      ...options,
      proxy: { server: alphaServer.origin, bypass: '127.0.0.1,localhost' },
      args: [
        ...options.args,
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      ],
    });
  });
  browser = await openBrowser(selection.initial);
  runtime = await startDevSessions(browser.context, selection, { log: (line) => logs.push(line) });
  const main = browser.context.pages()[0];
  await main.goto(alphaServer.origin);
  const record = runtime.active.get(alphaServer.origin);
  const baseline = record.session.cfg.site.markup.baseline;
  assert.match(baseline, /^[a-f0-9]{40,64}$/, 'HEAD is captured as an immutable commit');
  const changed = original.replace('Initial status', 'Working all day');
  alpha.write(header, changed);
  await main.waitForFunction(() => document.getElementById('work-status')?.textContent === 'Working all day');
  alpha.commit();
  alpha.write(APP, script('alpha-after-commit'));
  await main.waitForFunction(() => window.localSite === 'alpha-after-commit');
  assert.equal(
    await main.locator('#work-status').textContent(),
    'Working all day',
    'a later save retains already committed template edits',
  );
  const nextPage = await browser.context.newPage();
  await nextPage.goto(alphaServer.origin + '/another-page/');
  // New tabs can begin their first request before CDP attachment; the interceptor's
  // late-tab refresh must settle before inspecting the local document.
  await nextPage.waitForFunction(() => document.getElementById('work-status')?.textContent === 'Working all day');
  assert.equal(
    await nextPage.locator('#work-status').textContent(),
    'Working all day',
    'new pages share the same session baseline',
  );
  assert.equal(record.session.cfg.site.markup.baseline, baseline);
  await assert.rejects(main.goto(betaServer.origin), /net::ERR_/, 'a missing configured checkout fails visibly');
  assert.equal(runtime.active.size, 1, 'an unavailable unused portal does not stop the working portal');
  assert.ok(logs.some((line) => line.includes('Restore the checkout and reload')));
  fs.renameSync(hidden, beta.dir);
  // dev-sessions retries a failed activation only after its 5 s wall-clock cooldown. Move
  // the clock forward past it instead of sleeping; a forward jump is ordinary elapsed time
  // for every other Date-based measurement in this process.
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow.call(Date) + ACTIVATION_RETRY_COOLDOWN_MS);
  await main.goto(betaServer.origin);
  await main.waitForFunction(() => window.localSite === 'beta-restored');
  assert.equal(runtime.active.size, 2, 'the restored portal activates in the same browser');
  assert.equal(await nextPage.locator('#work-status').textContent(), 'Working all day');
  assert.ok([alphaServer, betaServer].every((server) => server.requests.every((request) => request.method === 'GET')));
});

test('actual dev CLI activates catalogue navigation and agent stop tears down the whole browser', async (t) => {
  const work = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'pp-multi-cli-'));
  const fixture = createFixture();
  const servers = [];
  const toolkit = fileURLToPath(new URL('..', import.meta.url));
  const stateDir = path.join(work, '.paqvilo', 'agents');
  let child;
  let childDone;
  let lastDiscovery;
  let output = '';
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(?:PAQVILO_|GIT_)/.test(key) &&
        !['NODE_OPTIONS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NODE_USE_ENV_PROXY'].includes(key),
    ),
  );
  // Polls until the check passes; only the test's own timeout ends a wait that never does.
  const waitFor = async (check, message) => {
    while (!t.signal.aborted) {
      if (child?.exitCode !== null) throw new Error(`dev exited early (${child?.exitCode}): ${output}`);
      const result = await check();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`${message}: ${output}`);
  };
  ownedFixture(t).add(async () => {
    if (child && child.exitCode === null) {
      // A delivered stop ends the dev process and its browser; kill only when no stop was accepted.
      const delivered =
        lastDiscovery &&
        (await fetch(lastDiscovery.endpoint + '/v1/stop', {
          method: 'POST',
          headers: { authorization: `Bearer ${lastDiscovery.token}`, 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(2000), // Hang guard only: an unanswered stop falls back to kill.
        }).then(
          (response) => response.ok,
          () => false,
        ));
      if (!delivered) child.kill();
      await childDone.catch(() => {});
    }
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    fixture.cleanup();
    fs.rmSync(work, { recursive: true, force: true, ...PROFILE_RELEASE_RETRIES });
  });
  const beta = await serve('cli-beta', servers);
  const alpha = await serve('cli-alpha', servers, { redirectTo: beta.origin });
  fixture.write(APP, script('cli-local'));
  const channel = process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium');
  const config = path.join(work, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    JSON.stringify({
      defaultSite: 'alpha',
      browser: { channel, profileDir: 'profiles' },
      sites: {
        alpha: { source: fixture.dir, environments: { dev: alpha.origin } },
        beta: { source: fixture.dir, environments: { dev: beta.origin } },
      },
    }),
  );
  // The process executes the actual CLI. A test-only preload restricts Chromium background
  // traffic; production launch/config/runtime/agent/shutdown code runs without substitution.
  const preload = new URL('./helpers/browser-loopback-preload.mjs', import.meta.url).href;
  child = spawn(
    process.execPath,
    [
      '--import',
      preload,
      'lense/cli.mjs',
      'dev',
      '--config',
      config,
      '--portals',
      'all',
      '--headless',
      '--debug-port',
      '0',
    ],
    {
      cwd: toolkit,
      env: { ...env, PAQVILO_TEST_LOOPBACK_PROXY: alpha.origin },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  childDone = new Promise((resolve, reject) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', reject);
  });
  childDone.catch(() => {});
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output = (output + chunk.toString()).slice(-64_000);
    });
  const discoveries = await waitFor(async () => {
    if (!fs.existsSync(stateDir)) return null;
    try {
      const entries = await Promise.all(
        fs
          .readdirSync(stateDir)
          .filter((name) => name.endsWith('.json'))
          .map(async (name) => ({
            file: path.join(stateDir, name),
            ...(await readDiscovery(path.join(stateDir, name))),
          })),
      );
      lastDiscovery = entries[0];
      return entries.length === 2 ? entries : null;
    } catch {
      return null;
    } // discovery may be in the middle of its first write
  }, 'both visited portal agents were not discovered');
  const betaAgent = discoveries.find((entry) => entry.site === 'beta');
  const headers = { authorization: `Bearer ${betaAgent.token}` };
  const page = await waitFor(async () => {
    const result = await (await fetch(betaAgent.endpoint + '/v1/pages', { redirect: 'error', headers })).json();
    return result.pages[0];
  }, 'browser never reached the second configured origin');
  const pageState = await waitFor(async () => {
    const result = await (
      await fetch(`${betaAgent.endpoint}/v1/pages/${page.id}/state`, { redirect: 'error', headers })
    ).json();
    return result.resources?.some((resource) => resource.rel === APP) ? result : null;
  }, 'second portal did not use its local JavaScript');
  assert.equal(new URL(pageState.page.url).origin, beta.origin);
  const status = await (await fetch(betaAgent.endpoint + '/v1/session', { redirect: 'error', headers })).json();
  assert.equal(status.browserScope.mode, 'all');
  assert.equal(status.browserScope.targets.length, 2);
  assert.equal(status.browserScope.stopScope, 'browser');
  assert.ok(fs.existsSync(toolkitProfile(work, channel, 'catalogue')));
  assert.equal(fs.existsSync(toolkitProfile(work, channel, 'alpha-dev')), false);
  assert.ok(
    alpha.requests.some((request) => request.pathname === '/'),
    'the configured start page opened first',
  );
  assert.ok(
    beta.requests.some((request) => request.pathname === '/'),
    'a normal browser navigation activated the other source',
  );
  const stopped = await promisify(execFile)(
    process.execPath,
    ['lense/cli.mjs', 'agent', 'stop', '--session', betaAgent.file],
    { cwd: toolkit, env, windowsHide: true, signal: t.signal },
  );
  assert.ok(JSON.parse(stopped.stdout), 'the actual agent CLI returns structured stop output');
  const finished = await childDone;
  assert.equal(finished.code, 0, output);
  for (const discovery of discoveries)
    assert.equal(fs.existsSync(discovery.file), false, 'stop from one portal removes every browser-owned agent');
  assert.ok(
    [alpha, beta].every((server) =>
      server.requests.every((request) => request.method === 'GET' && !request.pathname.startsWith('/__paqvilo/')),
    ),
  );
  fs.writeFileSync(
    syntheticEvidencePath(
      fileURLToPath(new URL('../.paqvilo/', import.meta.url)),
      'multi-portal-round',
      'cli-smoke.json',
    ),
    JSON.stringify(
      {
        exitCode: finished.code,
        configuredOrigins: 2,
        agentsDiscovered: discoveries.length,
        catalogueProfile: true,
        sourceAppliedAfterNavigation: true,
        browserWideAgentStop: true,
        cleanup: true,
      },
      null,
      2,
    ),
  );
});
