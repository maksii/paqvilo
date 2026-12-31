// @test-kind contract: runAcceptance({ browser }) runs in a context of its own in the caller's browser: what one run stores, caches, is granted or saves never reaches another run or the caller, the refusing proxy and the blocked service workers apply as in a launched browser, and the browser stays the caller's
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAcceptance } from '../acceptance.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import {
  ACCEPTANCE_HANG_GUARD_MS,
  answerAcceptanceStateStub,
  fileScope,
  loopbackServer,
  sharedBrowser,
} from './shared-browser.mjs';

// The folder the caller's browser saves downloads to: a run's own downloads must be gone from it when the run ends.
const DOWNLOADS = mkdtempSync(path.join(os.tmpdir(), 'paqvilo-acceptance-shared-downloads-'));
const shared = sharedBrowser({ headless: true, downloadsPath: DOWNLOADS });
// Registered after the browser's own close, so the folder is removed once the browser has released it.
fileScope().after(() => removeFixtureDirectory(DOWNLOADS));

const CREDENTIALS = { username: 'visitor', password: 'invented' };
const AUTHORIZATION = 'Basic ' + Buffer.from(`${CREDENTIALS.username}:${CREDENTIALS.password}`).toString('base64');
const OUTSIDE = 'https://outside.invalid/read';
const html = (body) => '<!doctype html><title>Sample</title>' + body;
const PAGES = {
  // What the visit finds from an earlier one, before it leaves its own cookie, stored value and service worker.
  '/visit': html(`<script src="/cached.js"></script><pre id="seen"></pre><script>
    (async () => {
      const seen = ['cookie=' + (document.cookie || 'none'), 'stored=' + (localStorage.getItem('visit') ?? 'none')];
      document.cookie = 'visit=1; path=/';
      localStorage.setItem('visit', '1');
      await navigator.serviceWorker.register('/worker.js').catch(() => {});
      seen.push('workers=' + (await navigator.serviceWorker.getRegistrations()).length);
      const { state } = await navigator.permissions.query({ name: 'geolocation' });
      if (state === 'granted') document.body.append(Object.assign(document.createElement('p'), { id: 'granted', textContent: 'granted' }));
      document.getElementById('seen').textContent = seen.join(' ');
    })();
  </script>`),
  '/outside': html(`<p id="state">asking</p><script>
    fetch(${JSON.stringify(OUTSIDE)}, { mode: 'no-cors' })
      .then(() => 'answered', () => 'refused')
      .then((state) => (document.getElementById('state').textContent = state));
  </script>`),
  '/download': html('<a id="open" href="/files/orders.csv">Orders</a>'),
  '/clean': html('<p>Orders</p>'),
};

/**
 * The fixture portal: `requests` counts the cacheable script and the service worker script it was asked for, and the
 * requests for the private page that carried the credentials.
 */
async function portal(t) {
  const requests = { '/cached.js': 0, '/worker.js': 0, admitted: 0 };
  const { origin } = await loopbackServer(t, (req, res) => {
    const { pathname } = new URL(req.url, 'http://portal-fixture.invalid');
    if (answerAcceptanceStateStub(pathname, res)) return;
    if (pathname === '/cached.js' || pathname === '/worker.js') {
      requests[pathname] += 1;
      return res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'max-age=3600' }).end('');
    }
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/files/orders.csv')
      return res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment' }).end('id');
    if (pathname === '/private') {
      const admitted = req.headers.authorization === AUTHORIZATION;
      if (admitted) requests.admitted += 1;
      return res
        .writeHead(admitted ? 200 : 401, {
          'content-type': 'text/html',
          ...(admitted ? {} : { 'www-authenticate': 'Basic realm="fixture"' }),
        })
        .end(html(`<p id="state">${admitted ? 'admitted' : 'refused'}</p>`));
    }
    if (PAGES[pathname] === undefined) return res.writeHead(404, { 'content-type': 'text/plain' }).end('absent');
    res.writeHead(200, { 'content-type': 'text/html' }).end(PAGES[pathname]);
  });
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-acceptance-shared-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  let runs = 0;
  const run = (flows, options) =>
    runAcceptance({
      localUrl: origin,
      outputDir: path.join(root, String(++runs)),
      timeout: ACCEPTANCE_HANG_GUARD_MS,
      flows,
      ...options,
    });
  return { origin, requests, run, root };
}

const visit = (name, seen, granted) => ({
  name,
  steps: [
    { action: 'navigate', path: '/visit' },
    { action: 'text', selector: '#seen', value: seen },
    { action: 'visible', selector: '#granted', visible: granted },
  ],
});
const FIRST_VISIT = 'cookie=none stored=none workers=0';
const LATER_VISIT = 'cookie=visit=1 stored=1 workers=0';
const outside = { name: 'outside', steps: [{ action: 'navigate', path: '/outside' }, { action: 'settle' }] };
const errorsOf = (result) => JSON.stringify(result.flows.map((flow) => flow.error ?? null).concat(result.error ?? []));

test('what a run stores, caches, is granted, signs in with or saves ends with it', async (t) => {
  const { origin, requests, run } = await portal(t);
  const { browser } = shared;
  // The caller's own context saves a file: it stays the caller's, whatever a run does.
  const own = await shared.page(t, { acceptDownloads: true });
  await own.goto(origin + '/download');
  const saving = own.waitForEvent('download', { timeout: 0 });
  await own.locator('#open').click();
  await (await saving).path();
  const kept = await fs.readdir(DOWNLOADS);
  assert.equal(kept.length, 1, 'the caller saved one file');
  // A context keeps the script it loaded: the second visit of this caller's context does not ask for it again.
  const cached = await shared.page(t);
  for (const _visit of [1, 2]) await cached.goto(origin + '/visit');
  assert.equal(requests['/cached.js'], 1);
  // That context of the caller registers the page's service worker; a run never asks for its script.
  await cached.locator('#seen').filter({ hasText: 'workers=1' }).waitFor();
  const workerRequests = requests['/worker.js'];

  const first = await run(
    [
      visit('first visit', FIRST_VISIT, true),
      // The flows of one run share its context, as in a launched browser: the second visit finds the first one.
      visit('second visit', LATER_VISIT, true),
      {
        name: 'private',
        steps: [
          { action: 'navigate', path: '/private' },
          { action: 'text', selector: '#state', value: 'admitted' },
        ],
      },
      {
        name: 'download',
        steps: [
          { action: 'navigate', path: '/download' },
          { action: 'click', selector: '#open' },
        ],
      },
    ],
    {
      browser,
      prepareContext: async (context) => {
        await context.grantPermissions(['geolocation'], { origin });
        await context.setHTTPCredentials(CREDENTIALS);
      },
    },
  );
  assert.equal(first.passed, true, errorsOf(first));
  assert.deepEqual(
    first.flows[3].downloads.map(({ url }) => url),
    [origin + '/files/orders.csv'],
  );
  // Both visits of the run asked for it (a run reads past its cache), and none found the caller's copy.
  assert.equal(requests['/cached.js'], 3);
  assert.equal(requests['/worker.js'], workerRequests, 'the run registered no service worker');
  const admitted = requests.admitted;
  assert.ok(admitted > 0, 'the run signed in with its credentials');
  assert.deepEqual(await fs.readdir(DOWNLOADS), kept, 'the file the run saved ended with its context');

  const second = await run(
    [visit('first visit', FIRST_VISIT, false), { name: 'private', steps: [{ action: 'navigate', path: '/private' }] }],
    { browser },
  );
  assert.equal(second.flows[0].passed, true, errorsOf(second));
  // The next run has no credentials: the browser shows the refusal or ends the navigation, by its build.
  assert.equal(second.flows[1].passed, false);
  assert.match(second.flows[1].error, /Expected HTTP 200, observed 401|ERR_INVALID_AUTH_CREDENTIALS/);
  assert.equal(requests.admitted, admitted, 'no later request carried the credentials of the first run');
  assert.equal(requests['/cached.js'], 4, 'the next run asked for the script again');
  assert.equal(requests['/worker.js'], workerRequests, 'no run registered a service worker');
  // The copies the runs loaded ended with their contexts: a new context of the caller asks again, and the context
  // that had its own copy still has it.
  await (await shared.page(t)).goto(origin + '/visit');
  assert.equal(requests['/cached.js'], 5);
  await cached.goto(origin + '/visit');
  assert.equal(requests['/cached.js'], 5);

  // Neither run left anything in the caller's own context, which a visit there shows.
  await own.goto(origin + '/visit');
  await own
    .locator('#seen')
    .filter({ hasText: /workers=/ })
    .waitFor();
  assert.match(await own.locator('#seen').textContent(), /^cookie=none stored=none /);
  assert.equal(await own.locator('#granted').count(), 0);
});

test('a request to another host is refused in the run of a caller-owned browser as in a launched one', async (t) => {
  const { origin, run } = await portal(t);
  const refusal = ({ flows: [flow] }) => ({
    passed: flow.passed,
    error: flow.error,
    blockedRequests: flow.blockedRequests,
    // How the refusal reads depends on the moment the proxy drops the connection, in either browser.
    failedRequests: flow.failedRequests.map(({ method, url, errorText }) => ({
      method,
      url,
      refused: errorText.startsWith('net::ERR_'),
    })),
  });
  const launched = refusal(await run([outside]));
  assert.equal(launched.passed, false);
  assert.deepEqual(launched.blockedRequests, [{ method: 'GET', url: OUTSIDE }]);
  assert.match(launched.error, /blockedRequests/);
  assert.deepEqual(refusal(await run([outside], { browser: shared.browser })), launched);

  // The refusing proxy belongs to the run's context alone: a context of the caller reaches the portal as before.
  const own = await shared.page(t);
  assert.equal((await own.goto(origin + '/clean')).status(), 200);
});

test("the caller's browser stays open and keeps only its own contexts, also after a run that failed", async (t) => {
  const { run, root } = await portal(t);
  const { browser } = shared;
  const own = await shared.context(t);
  const contexts = () => browser.contexts().length;
  const before = contexts();
  const passed = await run([{ name: 'clean', steps: [{ action: 'navigate', path: '/clean' }] }], { browser });
  assert.equal(passed.passed, true, errorsOf(passed));
  assert.equal(contexts(), before);
  const failed = await run([outside], {
    browser,
    prepareContext: () => {
      throw new Error('invented preparation failure');
    },
  });
  assert.equal(failed.passed, false);
  assert.equal(failed.error, 'invented preparation failure');
  assert.equal(contexts(), before, 'a failed run closes its context too');
  assert.equal(browser.isConnected(), true);
  assert.equal(browser.contexts().includes(own), true);

  // A browser that cannot serve the run is refused before anything is written.
  const refused = [
    [{ browser, channel: 'chromium' }, /channel selects the browser that runAcceptance launches/],
    [{ browser: {} }, /browser must be a connected Chromium browser/],
    [{ browser: own }, /browser must be a connected Chromium browser/],
  ];
  const written = await fs.readdir(root);
  for (const [options, message] of refused) await assert.rejects(run([outside], options), message);
  assert.deepEqual(await fs.readdir(root), written);
});
