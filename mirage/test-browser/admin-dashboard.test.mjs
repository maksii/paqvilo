// @test-kind contract: Paqvilo's own _sim, Lense and setup user interface behaviour
// The /_sim/ Health dashboard against a fake JSON host: topology, node drawer,
// on-demand preflight, polling, the 503 "starting" state, 390 px layout, and the 404 fallback of an older host.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { loopbackServer, serveAdminFile } from './shared-browser.mjs';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';

const DASHBOARD_TIME = new Date('2030-01-01T00:00:00Z');
const NODE_IDS = [
  'client:browser',
  'client:staff',
  'client:api',
  'host:portal',
  'host:model-driven',
  'host:dataverse-api',
  'host:tds',
  'host:identity-provider',
  'host:setup',
  'host:admin',
  'org:store',
  'org:plugins',
  'org:workflows',
  'org:flows',
  'org:jobs',
  'provider:storage',
  'provider:storage-route:x_files',
  'provider:messaging',
  'provider:outbox',
  'provider:connectors',
  'provider:secrets',
  'provider:local-service:fx-api',
  'external:azurite',
];
const nodes = NODE_IDS.map((id, index) => ({
  id,
  kind: id.split(':')[0],
  label: `Invented ${id.split(':').slice(1).join(' ')}`,
  status: ['listening', 'ready', 'declared', 'disabled', 'placeholder'][index % 5],
  detail: { port: index ? 0 : 5001 },
  ...(id === 'host:portal' ? { link: '#overview' } : {}),
}));
const edges = [
  { from: 'client:browser', to: 'host:portal', kind: 'http', status: 'listening', label: 'pages' },
  { from: 'host:portal', to: 'org:store', kind: 'reads', status: 'ready', label: 'data' },
  { from: 'org:store', to: 'provider:storage', kind: 'storage', status: 'ready', label: 'files' },
];
const activity = (total) => ({
  requests: {
    total,
    recent: [{ at: '2026-10-22T10:00:00.000Z', method: 'GET', path: '/invented/', status: 200, ms: 3 }],
  },
  dataverseRequests: { total: 0, recent: [] },
  plugins: { executions: 0, failures: 0 },
  flows: {},
  jobs: { pending: 0 },
  messages: { active: 0 },
  outbox: { queued: 0 },
  webhooks: {},
  storage: { byProvider: [] },
  diagnostics: { total: 0, byCode: {} },
});
const payload = (total) => ({
  generatedAt: new Date().toISOString(),
  runtime: {
    product: 'Mirage',
    kind: 'power-pages',
    simulationLevel: 'dry-run',
    clock: 'system',
    revision: 1,
    localOrigin: 'http://127.0.0.1:5001',
  },
  nodes,
  edges,
  activity: activity(total),
  docs: {},
  configuration: {
    packs: [{ id: 'invented-pack', module: 'pack/invented.mjs' }],
    solutionLayers: [],
    settingsKeys: ['dataverse'],
    ports: { portal: 5001 },
  },
});

async function host(t, { dashboard }) {
  const calls = [];
  const { server } = await loopbackServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push(url.pathname + url.search);
    try {
      if (url.pathname.startsWith('/__sim/api/')) {
        res.setHeader('content-type', 'application/json');
        const route = url.pathname.slice('/__sim/api'.length);
        if (route === '/state')
          return res.end(
            JSON.stringify({
              csrf: 'fixture-csrf',
              config: { mappings: [], plugins: [], endpoints: [], permissions: [], presets: [], identity: {} },
              data: {},
              status: { pages: [] },
              diagnostics: [],
            }),
          );
        if (route === '/personas') return res.end('{}');
        if (route === '/dashboard')
          return dashboard(res, calls.filter((call) => call === '/__sim/api/dashboard').length);
        if (route === '/preflight')
          return res.end(
            JSON.stringify({
              kind: 'paqvilo.mirage.preflight',
              scope: {
                requires: url.searchParams.getAll('requires'),
                strict: url.searchParams.get('strict') === 'true',
              },
              requirements: [
                {
                  id: 'table:x_item',
                  kind: 'table',
                  status: 'satisfied',
                  inScope: true,
                  blocking: false,
                  message: null,
                },
                {
                  id: 'cloud-flow:Invented approval',
                  kind: 'cloud-flow',
                  status: 'placeholder',
                  inScope: true,
                  blocking: true,
                  message: 'Registered at inventory.',
                },
              ],
              summary: { total: 2, satisfied: 1, placeholder: 1, blocking: 1 },
            }),
          );
        res.writeHead(404).end('{}');
        return;
      }
      await serveAdminFile(res, url);
    } catch (error) {
      if (!res.headersSent) res.writeHead(error.code === 'ENOENT' ? 404 : 500);
      res.end();
    }
  });
  return { origin: `http://127.0.0.1:${server.address().port}`, calls };
}

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

async function open(t, origin, { clock = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  // Installing a fake clock alone still advances with wall time. Pause before
  // navigation so only explicit test ticks can trigger the dashboard's 5 s poll.
  if (clock) {
    await page.clock.install({ time: new Date(DASHBOARD_TIME.getTime() - 86_400_000) });
    // Reproduce the install/pause scheduling gap: pausing at the installation time
    // fails once even 1 ms has elapsed. No application timers exist before navigation.
    await page.clock.runFor(1);
    await page.clock.pauseAt(DASHBOARD_TIME);
  }
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin + '/__sim/');
  return { page, errors };
}

test('the dashboard lands first, renders every node, opens a node drawer, runs preflight, polls and fits 390 px', async (t) => {
  // Requests 1-2 (route probe, first load) answer 503 starting; each later request reports its own count.
  const { origin, calls } = await host(t, {
    dashboard: (res, count) =>
      count <= 2
        ? res.writeHead(503).end(JSON.stringify({ status: 'starting' }))
        : res.end(JSON.stringify(payload(count))),
  });
  const { page, errors } = await open(t, origin, { clock: true });
  await page.getByRole('heading', { name: 'Health', exact: true }).waitFor();
  await page.getByText('The runtime is still starting.', { exact: false }).waitFor();
  assert.equal(
    calls.filter((name) => name === '/__sim/api/dashboard').length,
    2,
    'an older host needs a probe before the first Health read',
  );
  assert.equal(
    await page.evaluate(() => Date.now()),
    DASHBOARD_TIME.getTime(),
    'initialization must not advance the poll clock before an explicit test tick',
  );
  assert.equal(
    await page.locator('#navigation').getByRole('link', { name: 'Health', exact: true }).getAttribute('aria-current'),
    'page',
  );

  await page.getByRole('button', { name: 'Refresh now', exact: true }).click();
  // banner, compact tiles, then the map as a collapsible card that is open by default.
  await page.locator('.dm-hero').waitFor();
  await page.locator('.dm-kpi').first().waitFor();
  assert.equal(await page.locator('[data-ui-section="health:map"]').evaluate((node) => node.open), true);
  await page.locator('[data-node]').first().waitFor();
  assert.equal(await page.locator('[data-node]').count(), nodes.length, 'one node per payload node');
  const requests = page.locator('.dm-kpi[data-kpi="requests"] .dm-kpi-value');
  assert.equal(await requests.innerText(), '3');

  // At desktop size only one group can expand, so member lists cannot overlap one another.
  const groups = page.locator('.dm-group > summary');
  await groups.first().click();
  await groups.last().click();
  assert.equal(await page.locator('.dm-group[open]').count(), 1);
  await groups.last().click();

  // A node opens its drawer (click, then Escape closes it and returns focus; Enter reopens).
  await page.locator('[data-node="host:portal"]').click();
  const drawer = page.locator('#dashboard-node-detail .ui-drawer');
  await drawer.getByRole('heading', { name: 'Power Pages site', exact: true }).waitFor();
  // The node still names the old #overview address: the drawer opens the view that replaced it.
  assert.equal(await drawer.getByRole('link', { name: 'Open Home →' }).getAttribute('href'), '#home');
  assert.equal(
    await page.evaluate(() => document.activeElement?.matches('.ui-drawer')),
    true,
    'focus moves to the drawer',
  );
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.node), 'host:portal');
  await page.keyboard.press('Enter');
  await drawer.getByRole('heading', { name: 'Power Pages site', exact: true }).waitFor();
  await drawer.getByRole('button', { name: 'Close details', exact: true }).click();
  await drawer.waitFor({ state: 'detached' });

  // Preflight runs on demand through GET /preflight and renders a kit table.
  await page.getByRole('textbox', { name: 'Requirement IDs or patterns (optional)' }).fill('table:* cloud-flow:*');
  await page.getByRole('checkbox', { name: 'Treat all unmet requirements as blocking' }).check();
  await page.getByRole('button', { name: 'Run preflight', exact: true }).click();
  const results = page.locator('table[data-table="dashboard-preflight"] tbody tr');
  await results.nth(1).waitFor();
  assert.equal(await results.count(), 2);
  await page.getByText('2 requirements · 1 blocking (strict).', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'dashboard-preflight-summary');
  await page.getByText('Scope: table:*, cloud-flow:*', { exact: true }).waitFor();
  assert.ok(
    calls.some((call) => call === '/__sim/api/preflight?requires=table%3A*&requires=cloud-flow%3A*&strict=true'),
  );

  // The 5 s poll re-renders with the new activity; the preflight result stays.
  const polled = () => calls.filter((call) => call === '/__sim/api/dashboard').length;
  const nextPoll = async () => {
    const expected = String(polled() + 1);
    await page.clock.fastForward(5000);
    await page.waitForFunction(
      (expected) => document.querySelector('.dm-kpi[data-kpi="requests"] .dm-kpi-value')?.textContent === expected,
      expected,
    );
  };
  await nextPoll();
  assert.equal(await results.count(), 2);
  // Pack descriptors print their ids.
  assert.match(
    await page.locator('[data-ui-section="dashboard-configuration"]').textContent(),
    /Data packsinvented-pack/,
  );

  // A poll keeps keyboard focus and the open drawer element.
  await page.locator('[data-node="host:portal"]').click();
  await page.evaluate(() => {
    document.getElementById('dashboard-drawer').dataset.marker = 'kept';
  });
  await nextPoll();
  assert.deepEqual(
    await page.evaluate(() => [
      document.activeElement?.id,
      document.getElementById('dashboard-drawer')?.dataset.marker,
    ]),
    ['dashboard-drawer', 'kept'],
  );
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.node), 'host:portal');
  await nextPoll();
  assert.equal(
    await page.evaluate(() => document.activeElement?.dataset.node),
    'host:portal',
    'a focused node keeps focus across a poll',
  );

  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      `${width} px fits`,
    );
  }
  assert.deepEqual(errors, []);
});

// Counts the dashboard fetches the page issues, at the moment each is issued (a timer's fetch is counted in its tick).
const COUNT_DASHBOARD_FETCHES = `
  window.__dashboardIssued = 0;
  const fetchReal = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (String(input?.url ?? input).includes('/__sim/api/dashboard')) window.__dashboardIssued++;
    return fetchReal(input, init);
  };
`;

test('a slow dashboard never stacks Health polls: one round is in flight, and one follow-up runs when it settles', async (t) => {
  // Every dashboard request in arrival order. Requests 1-2 (route probe, first load) answer 503 starting; the later ones
  // are held until the test answers them.
  const received = [];
  const arrivals = new EventEmitter();
  const { origin } = await host(t, {
    dashboard: (res, count) => {
      const item = { res, count, answered: count <= 2 };
      received.push(item);
      arrivals.emit('arrival');
      if (count <= 2) return res.writeHead(503).end(JSON.stringify({ status: 'starting' }));
      return undefined;
    },
  });
  // Resolves once the server has received n dashboard requests.
  const arrived = (n) =>
    new Promise((resolve) => {
      const check = () => {
        if (received.length < n) return;
        arrivals.off('arrival', check);
        resolve();
      };
      arrivals.on('arrival', check);
      check();
    });
  const answer = (number) => {
    const item = received[number - 1];
    item.answered = true;
    item.res.end(JSON.stringify(payload(item.count)));
  };
  const inFlight = () => received.filter((item) => !item.answered).length;
  t.after(() => {
    for (const item of received) if (!item.answered) item.res.end('{}');
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  ownedFixture(t).add(() => context.close());
  await context.addInitScript(COUNT_DASHBOARD_FETCHES);
  const page = await context.newPage();
  await page.clock.install({ time: new Date(DASHBOARD_TIME.getTime() - 86_400_000) });
  await page.clock.runFor(1);
  await page.clock.pauseAt(DASHBOARD_TIME);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin + '/__sim/');
  await page.getByText('The runtime is still starting.', { exact: false }).waitFor();
  await arrived(2);
  const issued = () => page.evaluate(() => window.__dashboardIssued);
  assert.equal(await issued(), 2, 'the two starting answers are the only rounds so far');

  await page.getByRole('button', { name: 'Refresh now', exact: true }).click();
  await arrived(3);
  assert.equal(await issued(), 3);
  // Four poll ticks while that round is pending: none is sent while it is in flight.
  await page.clock.runFor(20_000);
  assert.equal(await issued(), 3, 'a poll tick does not send while the round is pending');
  assert.equal(inFlight(), 1);
  // Settling the round runs one follow-up for the ticks it missed, and only one.
  answer(3);
  await arrived(4);
  assert.equal(await issued(), 4);
  assert.equal(inFlight(), 1);
  // A tick during the follow-up waits for it, then one more round runs when it settles.
  await page.clock.runFor(5000);
  assert.equal(await issued(), 4);
  answer(4);
  await arrived(5);
  assert.equal(await issued(), 5);
  assert.equal(inFlight(), 1);
  answer(5);
  assert.deepEqual(errors, []);
});

test('a host answering 404 for the dashboard hides Health and lands on Home', async (t) => {
  const { origin } = await host(t, { dashboard: (res) => res.writeHead(404).end('{}') });
  const { page, errors } = await open(t, origin);
  await page.getByRole('heading', { name: 'Home', exact: true }).waitFor();
  assert.equal(await page.locator('#navigation').getByRole('link', { name: 'Health', exact: true }).count(), 0);
  await page.getByRole('link', { name: 'Data records', exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('idle Health polls preserve focused component nodes and a failed refresh marks the last snapshot', async (t) => {
  let failed = false;
  const { origin } = await host(t, {
    dashboard: (res) =>
      failed
        ? res.writeHead(502).end(JSON.stringify({ error: 'Fixture could not read runtime health.' }))
        : res.end(JSON.stringify(payload(7))),
  });
  const { page, errors } = await open(t, origin, { clock: true });
  const node = page.locator('[data-node="host:portal"]');
  await node.waitFor();
  const poll = async () => {
    const now = await page.evaluate(() => Date.now());
    const answered = page.waitForResponse((r) => r.url().endsWith('/__sim/api/dashboard'));
    await page.clock.fastForward(5000);
    await answered;
    if (!failed) {
      const updated = await page.evaluate((time) => 'Updated at ' + new Date(time + 5000).toLocaleTimeString(), now);
      await page.getByText(updated, { exact: true }).waitFor();
    }
  };

  // The first repeat establishes the unchanged comparison. Further refreshes only update the checked time.
  await poll();
  await node.focus();
  await node.evaluate((item) => item.setAttribute('data-browser-test', 'same-dom-instance'));
  await poll();
  assert.equal(await node.getAttribute('data-browser-test'), 'same-dom-instance');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.node), 'host:portal');

  failed = true;
  await poll();
  await page.getByText(/Could not refresh Health.*Fixture could not read runtime health/).waitFor();
  await page.getByText('Showing last available snapshot', { exact: true }).waitFor();
  assert.equal(await page.locator('.dm-kpi[data-kpi="requests"] .dm-kpi-value').innerText(), '7');
  failed = false;
  await page.getByRole('button', { name: 'Refresh now', exact: true }).click();
  await page.getByText('Showing last available snapshot', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'dashboard-refresh');
  assert.deepEqual(errors, []);
});

test('the phone shell keeps the view URL, accessible menus, and readable help', async (t) => {
  const { origin } = await host(t, { dashboard: (res) => res.end(JSON.stringify(payload(7))) });
  const { page, errors } = await open(t, origin);
  await page.setViewportSize({ width: 320, height: 680 });
  await page.locator('.dm-hero').waitFor();
  // Use an explicit deep link so a skip action replacing the hash would lose the current route.
  await page.evaluate(() => {
    location.hash = 'health';
  });
  await page.waitForURL('**/#health');
  const skip = page.getByRole('link', { name: 'Skip to workspace' });
  await skip.focus();
  await page.keyboard.press('Enter');
  assert.equal(new URL(page.url()).hash, '#health');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'main');
  const nav = page.getByRole('button', { name: 'Menu' });
  await nav.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest('#navigation')), true);
  await page.keyboard.press('Escape');
  assert.equal(await nav.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'nav-toggle');

  const actions = page.getByRole('button', { name: 'Apps & actions' });
  await actions.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest('#top-actions')), true);
  await page.keyboard.press('Escape');
  assert.equal(await actions.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'top-more');

  const help = page.locator('#breadcrumb-help .ui-info-button');
  await help.focus();
  const popup = page.locator('#breadcrumb-help .ui-info-pop');
  await popup.waitFor();
  assert.equal(
    await popup.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight;
    }),
    true,
  );
  await page.keyboard.press('Escape');
  await popup.waitFor({ state: 'hidden' });
  assert.equal(await help.evaluate((button) => button === document.activeElement), true);
  assert.deepEqual(errors, []);
});

test('a poll keeps the focused control and the scroll position of an open drawer, also when its facts changed', async (t) => {
  // The portal's facts change with every third answer; the answers between leave them as they are.
  const { origin, calls } = await host(t, {
    dashboard: (res, count) => {
      const body = payload(count);
      const detail = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`fact${index}`, index]));
      body.nodes = nodes.map((node) =>
        node.id === 'host:portal' ? { ...node, detail: { ...detail, served: Math.floor(count / 3) } } : node,
      );
      res.end(JSON.stringify(body));
    },
  });
  const { page, errors } = await open(t, origin, { clock: true });
  await page.locator('[data-node="host:portal"]').waitFor();
  await page.setViewportSize({ width: 800, height: 360 });
  await page.locator('[data-node="host:portal"]').click();
  const place = () =>
    page.evaluate(() => {
      const modal = document.querySelector('.dm-node-modal[open]');
      const scrolled = [modal, modal.querySelector('#dashboard-drawer')].map((item) => Math.round(item.scrollTop));
      return { focus: document.activeElement?.textContent, scrolled };
    });
  const poll = async () => {
    const expected = String(calls.filter((call) => call === '/__sim/api/dashboard').length + 1);
    await page.clock.fastForward(5000);
    await page.waitForFunction(
      (expected) => document.querySelector('.dm-kpi[data-kpi="requests"] .dm-kpi-value')?.textContent === expected,
      expected,
    );
  };
  await page.locator('.dm-node-modal .ui-drawer-actions a').focus();
  const before = await place();
  assert.equal(before.focus, 'Open Home →');
  assert.ok(Math.max(...before.scrolled) > 0, 'the link is below the first screen of the drawer');
  for (let round = 0; round < 4; round++) {
    await poll();
    assert.deepEqual(await place(), before, `poll ${round + 1}`);
  }
  await page.locator('.dm-node-modal [data-drawer-close]').focus();
  for (let round = 0; round < 3; round++) await poll();
  assert.equal((await place()).focus, 'Close');
  await page.keyboard.press('Escape');
  await page.locator('.dm-node-modal').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.node), 'host:portal');
  await poll();
  assert.equal(await page.locator('.dm-node-modal').count(), 0, 'a closed drawer stays closed');
  assert.deepEqual(errors, []);
});
