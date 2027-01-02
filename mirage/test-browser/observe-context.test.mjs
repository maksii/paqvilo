// @test-kind contract: observeContext applies the acceptance pass rules to a project's own pages and can be removed.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { observeContext, runAcceptance } from '../acceptance-api.mjs';
import { __testing as observerTesting } from '../lib/page-observer.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import {
  ACCEPTANCE_HANG_GUARD_MS,
  answerAcceptanceStateStub,
  loopbackServer,
  sharedBrowser,
} from './shared-browser.mjs';

const shared = sharedBrowser({ headless: true });
const evidence = 'The reference site logs it too.';
const settling = { timeout: ACCEPTANCE_HANG_GUARD_MS };
// The time one answer of a page may take (5 s, where no test changes it), for a page that never answers: longer than
// any test runs, and short where the answer is only waited for.
const NEVER_MS = 2 ** 31 - 1;
const STOPPED_PAGE_ANSWER_MS = 100;
const PAGES = {
  '/clean': '<p>Orders</p>',
  '/page-error': "<script>throw new Error('Sample failure')</script>",
  '/console-error': "<script>console.error('Sample widget: no data')</script>",
  '/missing-script': '<script src="/absent.js"></script>',
  '/missing-style': '<link rel="stylesheet" href="/absent.css">',
  '/optional-read': "<script>fetch('/absent-rows')</script>",
  '/optional-read-and-missing-script': `<script src="/absent.js"></script><script>fetch('/absent-rows')</script>`,
  '/broken-script': '<script src="/reset.js"></script>',
  '/busy': '<p class="loading">Loading</p>',
  '/not-busy': '<p class="loading" hidden>Loading</p>',
  '/held-read': "<script>fetch('/rows').catch(() => {})</script>",
  '/redirecting': `<script>fetch('/scripts-held').then(() => location.replace('/later'))</script>
    <script src="/held-1.js"></script><script src="/held-2.js"></script><script src="/held-3.js"></script>`,
  '/later': '<p>Next page</p>',
  '/reload-top': '<script src="/reload.js" data-query="$filter=name%20eq%20%27a%27&amp;$top=50"></script>',
  '/files': '<a href="/orders.csv" target="_blank">Orders</a>',
  '/two-exports': `<a href="/export">Export</a>
    <form method="post" action="/export"><button>Export the selection</button></form>`,
  '/opener': '<a href="/page-error" target="_blank">Details</a>',
  '/secrets': `<script>
    console.error('Request refused: Bearer invented-bearer-token');
    fetch('/refused?access_token=invented-query-token');
  </script>`,
};

// Reads a list, and once the server holds that read, gives it up and reads the same list again.
const RELOAD_SCRIPT = `const { query } = document.currentScript.dataset;
  const read = (count) => {
    const request = new XMLHttpRequest();
    request.open('GET', '/list?' + query + '&_=' + count);
    request.onload = () => { document.title = 'Reloaded'; };
    request.send();
    return request;
  };
  const first = read(1);
  fetch('/list-held').then(() => { first.abort(); read(2); });`;
// Longer than two receipts of one browser event may lie apart (navigation-cancellations.mjs SAME_EVENT_MS).
const LATER_THAN_ONE_EVENT_MS = 400;

/**
 * `/rows` and a GET of `/export` are never answered; `rowsRequested` resolves when `/rows` was asked for, and
 * `/export-held` answers when `/export` was. A POST to `/export` answers with a file.
 */
async function portal(t) {
  const rows = Promise.withResolvers();
  const scripts = Promise.withResolvers();
  const list = Promise.withResolvers();
  const exported = Promise.withResolvers();
  let heldScripts = 0;
  const { origin } = await loopbackServer(t, async (req, res) => {
    const { pathname } = new URL(req.url, 'http://portal-fixture.invalid');
    if (answerAcceptanceStateStub(pathname, res)) return;
    if (pathname === '/rows') return rows.resolve();
    if (/^\/held-\d\.js$/.test(pathname)) return ++heldScripts === 3 && scripts.resolve();
    if (pathname === '/scripts-held') return scripts.promise.then(() => res.end());
    if (pathname === '/list' && req.url.endsWith('_=1')) return list.resolve();
    if (pathname === '/list') return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    if (pathname === '/list-held') return list.promise.then(() => res.end());
    if (pathname === '/reload.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(RELOAD_SCRIPT);
    if (pathname === '/later') await new Promise((resolve) => setTimeout(resolve, LATER_THAN_ONE_EVENT_MS));
    if (pathname === '/reset.js') return req.socket.destroy();
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/export' && req.method === 'GET') return exported.resolve();
    if (pathname === '/export-held') return exported.promise.then(() => res.end());
    if (['/orders.csv', '/export'].includes(pathname))
      return res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment' }).end('id');
    const body = PAGES[pathname];
    if (body === undefined) return res.writeHead(404, { 'content-type': 'text/plain' }).end('absent');
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Sample</title>' + body);
  });
  return { origin, rowsRequested: rows.promise };
}

async function observed(t, origin, options) {
  const context = await shared.browser.newContext();
  ownedFixture(t).add(() => context.close());
  const observation = await observeContext(context, { origin, ...options });
  return { context, observation };
}

async function openPage(context, observation, url) {
  const page = await context.newPage();
  await observation.ready();
  await page.goto(url);
  return page;
}

test('a page error, a console error, a missing script and a visible busy element each fail with details', async (t) => {
  const { origin } = await portal(t);
  const report = async (path, options, timeout) => {
    const { context, observation } = await observed(t, origin, options);
    await openPage(context, observation, origin + path);
    const settled = await observation.settle(timeout ?? settling);
    return { settled, result: await observation.result() };
  };
  const clean = await report('/clean');
  assert.equal(clean.settled.settled, true);
  assert.equal(clean.result.passed, true, JSON.stringify(clean.result));

  const thrown = (await report('/page-error')).result;
  assert.equal(thrown.passed, false);
  assert.deepEqual(thrown.failures, ['pageErrors']);
  assert.match(thrown.pages[0].unexpectedPageErrors[0], /Sample failure/);
  assert.equal(thrown.pages[0].pageErrorDetails[0].page, '/page-error');

  const logged = (await report('/console-error')).result;
  assert.deepEqual(logged.failures, ['consoleErrors']);
  assert.equal(logged.pages[0].unexpectedConsoleErrors[0].text, 'Sample widget: no data');

  const missing = (await report('/missing-script')).result;
  // Chromium also aborts a script whose response has an error status, and reports that as a failed request.
  assert.deepEqual(missing.failures, ['failedRequests', 'failedResponses']);
  const [response] = missing.pages[0].unexpectedResponses;
  assert.equal(response.status, 404);
  assert.equal(response.url, origin + '/absent.js');

  // The element never disappears, so the limit is what this case is about.
  const busy = await report('/busy', { busySelectors: ['.loading'] }, { timeout: 0 });
  assert.equal(busy.settled.settled, false);
  assert.deepEqual(busy.result.failures, ['busySelectors']);
  assert.deepEqual(busy.result.busy, [
    { page: origin + '/busy', frame: origin + '/busy', selector: '.loading', visible: 1 },
  ]);
  assert.equal((await report('/not-busy', { busySelectors: ['.loading'] })).result.passed, true);
});

test('an allowed status gives the same verdict in observeContext and runAcceptance', async (t) => {
  const { origin } = await portal(t);
  const outputDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-observe-context-'));
  ownedFixture(t).remove(() => fs.rm(outputDir, { recursive: true, force: true }));
  const cases = [
    ['/missing-script', [], 'failedRequests, failedResponses'],
    ['/missing-script', [500], 'failedRequests, failedResponses'],
    ['/optional-read', [404], ''],
    // The abort is what tells a missing script or stylesheet of the page from an answer the flow allows.
    ['/missing-script', [404], 'failedRequests'],
    ['/missing-style', [404], 'failedRequests'],
    ['/optional-read-and-missing-script', [404], 'failedRequests'],
    // No response: an allowed status does not cover a broken connection.
    ['/broken-script', [404], 'failedRequests'],
  ];
  const { flows } = await runAcceptance({
    localUrl: origin,
    outputDir,
    timeout: ACCEPTANCE_HANG_GUARD_MS,
    flows: cases.map(([page, allowedHttpStatuses], index) => ({
      name: `case ${index}`,
      allowedHttpStatuses,
      steps: [{ action: 'navigate', path: page }],
    })),
  });
  for (const [index, [page, allowedHttpStatuses, failures]] of cases.entries()) {
    const { context, observation } = await observed(t, origin, { allowedHttpStatuses });
    await openPage(context, observation, origin + page);
    await observation.settle(settling);
    const name = `${page} with ${allowedHttpStatuses}`;
    const reported = (await observation.result()).failures.filter((list) => list !== 'consoleErrors');
    assert.equal(reported.join(', '), failures, name);
    const verdict = flows[index].error?.replace(/^Runtime observations failed: (?:consoleErrors, )?|\.$/g, '') ?? '';
    assert.equal(verdict, failures, `runAcceptance: ${name}`);
  }
});

test('a read the next page supersedes does not fail, and one that is still open does', async (t) => {
  const { origin, rowsRequested } = await portal(t);
  const { context, observation } = await observed(t, origin);
  const page = await openPage(context, observation, origin + '/held-read');
  await rowsRequested;
  const open = await observation.result();
  assert.deepEqual(open.failures, ['pendingRequests']);
  assert.equal(open.pages[0].pendingRequests[0].url, origin + '/rows');

  await page.goto(origin + '/clean');
  assert.equal((await observation.settle(settling)).settled, true);
  const result = await observation.result();
  assert.equal(result.passed, true, JSON.stringify(result));
  // Which browser event ends the read depends on timing; it is explained by either one.
  const [{ navigationCancelledRequests, supersededReads }] = result.pages;
  assert.equal(navigationCancelledRequests.length + supersededReads.length, 1);
});

test('the scripts a page leaves behind by redirecting while it loads do not fail', async (t) => {
  const { origin } = await portal(t);
  const { context, observation } = await observed(t, origin);
  const page = await context.newPage();
  await observation.ready();
  await page.goto(origin + '/redirecting', { waitUntil: 'commit' });
  await page.waitForURL(origin + '/later');
  assert.equal((await observation.settle(settling)).settled, true);
  const result = await observation.result();
  assert.equal(result.passed, true, JSON.stringify(result));
  const [{ navigationCancelledRequests }] = result.pages;
  assert.deepEqual(navigationCancelledRequests.map(({ url, reason }) => [url, reason]).sort(), [
    [origin + '/held-1.js', 'document-replaced'],
    [origin + '/held-2.js', 'document-replaced'],
    [origin + '/held-3.js', 'document-replaced'],
  ]);
});

test('a read that its script gives up and repeats does not fail, however its query is spelled', async (t) => {
  const { origin } = await portal(t);
  const { context, observation } = await observed(t, origin);
  const page = await openPage(context, observation, origin + '/reload-top');
  await page.waitForFunction(() => document.title === 'Reloaded');
  assert.equal((await observation.settle(settling)).settled, true);
  const result = await observation.result();
  assert.equal(result.passed, true, JSON.stringify(result));
});

test('a file saved from a new window is listed and does not fail, and its empty window is never busy', async (t) => {
  const { origin } = await portal(t);
  const { context, observation } = await observed(t, origin, { busySelectors: ['.loading'] });
  const page = await openPage(context, observation, origin + '/files');
  const opened = context.waitForEvent('page', { timeout: 0 });
  await page.getByRole('link', { name: 'Orders' }).click();
  await opened;
  assert.equal((await observation.settle(settling)).settled, true);
  const result = await observation.result();
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual(
    result.pages.map(({ url, downloads }) => [url, downloads.length]),
    [
      [origin + '/files', 0],
      [origin + '/orders.csv', 1],
    ],
  );
});

test('a saved file explains its own request, not one of the same address that was given up', async (t) => {
  const { origin } = await portal(t);
  const { context, observation } = await observed(t, origin);
  const page = await openPage(context, observation, origin + '/two-exports');
  const saved = page.waitForEvent('download', { timeout: 0 });
  // The page does both by itself: Playwright waits for the navigation that is still open before it does more.
  await page.evaluate(() => {
    document.querySelector('a').click();
    void fetch('/export-held').then(() => document.querySelector('form').submit());
  });
  await saved;
  assert.equal((await observation.settle(settling)).settled, true);
  await observation.close();
  const { passed, failures, pages } = await observation.result();
  assert.deepEqual([passed, failures], [false, ['failedRequests']]);
  const [{ failedRequests, downloads, unexpectedRequests }] = pages;
  const methods = (list) =>
    list.map(({ requestKey }) => failedRequests.find((failure) => failure.requestKey === requestKey).method);
  assert.deepEqual([methods(downloads), methods(unexpectedRequests)], [['POST'], ['GET']]);
});

test('a page whose renderer crashed fails, and the observation still settles and closes', async (t) => {
  const { origin, rowsRequested } = await portal(t);
  const { context, observation } = await observed(t, origin, { busySelectors: ['.loading'] });
  const page = await openPage(context, observation, origin + '/held-read');
  await openPage(context, observation, origin + '/clean');
  await rowsRequested;
  const crashed = page.waitForEvent('crash', { timeout: 0 });
  // The navigation never answers: the renderer is gone.
  void page.goto('chrome://crash', { timeout: 0 }).catch(() => {});
  await crashed;
  // The read the crash left open cannot end any more, so nothing waits for it.
  assert.equal((await observation.settle(settling)).settled, true);
  const result = await observation.result();
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures, ['crashed']);
  assert.deepEqual(
    result.pages.map((entry) => [entry.crashed, entry.failures]),
    [
      [true, ['crashed']],
      [false, []],
    ],
  );
  await observation.close();
  assert.deepEqual((await observation.result()).failures, ['crashed']);
});

test('a page whose script never ends does not settle, and close() ends with an error that names it', async (t) => {
  const { origin, rowsRequested } = await portal(t);
  const { context, observation } = await observed(t, origin, { busySelectors: ['.loading'] });
  const other = await observeContext(context, { origin });
  const page = await openPage(context, observation, origin + '/held-read');
  await openPage(context, observation, origin + '/clean');
  await rowsRequested;
  // The renderer takes its commands in order: it answers none of those that follow this one.
  void page
    .evaluate(() => {
      for (;;);
    })
    .catch(() => {});
  // settle() ends at its own timeout: the answer about the page's open read, which this page never gives, is not
  // waited for any longer. Here that answer may take longer than the test, so a settle() that waited for it would not
  // return.
  t.after(() => (observerTesting.answerMs = undefined));
  observerTesting.answerMs = NEVER_MS;
  const settled = await observation.settle({ timeout: 500 });
  assert.equal(settled.settled, false);
  const [unanswered] = settled.busy;
  assert.deepEqual([unanswered.page, unanswered.error], [origin + '/held-read', 'The page did not answer.']);

  // The reports below ask the page again, which a page that may still answer is given 5 s for. This one never does.
  observerTesting.answerMs = STOPPED_PAGE_ANSWER_MS;
  await observation.close();
  const result = await observation.result();
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures, ['pendingRequests', 'busySelectors', 'observationErrors']);
  assert.equal(result.busy[0].error, 'The page did not answer.');
  const left = [`The page ${origin}/held-read did not answer when its observation ended.`];
  assert.deepEqual(result.observationErrors, left);

  // Without a busy selector the stopped page is found too.
  assert.equal((await other.settle({ timeout: 500 })).settled, false);
  await other.close();
  assert.deepEqual((await other.result()).observationErrors, left);
});

test('a report asks every page with an open request at the same time', async (t) => {
  // The read that explains an open request is answered only while two of them are open: asked one page after the
  // other, neither would be.
  const open = new Set();
  let together = 0;
  const { origin } = await loopbackServer(t, (req, res) => {
    const { pathname } = new URL(req.url, 'http://portal-fixture.invalid');
    if (pathname === '/__sim/api/audit/export') {
      open.add(res);
      res.on('close', () => open.delete(res));
      if (open.size < 2) return;
      together = Math.max(together, open.size);
      for (const held of open) held.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    if (answerAcceptanceStateStub(pathname, res)) return;
    // Never answered: each page keeps one request open.
    if (pathname === '/rows') return;
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Sample</title>' + PAGES[pathname]);
  });
  const { context, observation } = await observed(t, origin);
  for (const _page of [1, 2]) await openPage(context, observation, origin + '/held-read');
  const result = await observation.result();
  assert.equal(together, 2);
  assert.deepEqual(
    result.pages.map((entry) => entry.failures),
    [['pendingRequests'], ['pendingRequests']],
  );
});

// Windows reads the time in ticks of up to 16 ms, so a timer can end before the clock shows it. This slow clock always
// passes the deadline in the pause that follows.
for (const [clock, speed] of Object.entries({ '': 1, ', also when the clock is behind the timers': 0.95 }))
  test(`a stopped page without an open request does not settle${clock}`, async (t) => {
    const { origin } = await portal(t);
    const { context, observation } = await observed(t, origin);
    const page = await openPage(context, observation, origin + '/clean');
    assert.equal((await observation.settle(settling)).settled, true);
    void page
      .evaluate(() => {
        for (;;);
      })
      .catch(() => {});
    const { now } = Date;
    const start = now();
    const { mock } = t.mock.method(Date, 'now', () => Math.floor(start + (now() - start) * speed));
    const { settled, pendingRequests } = await observation.settle({ timeout: 500 });
    mock.restore();
    assert.deepEqual([settled, pendingRequests], [false, []]);
  });

test('an expected entry covers its message, and an entry nothing matched fails as stale', async (t) => {
  const { origin } = await portal(t);
  const { context, observation } = await observed(t, origin, {
    expectedConsole: [
      { id: 'no-data', message: 'Sample widget: no data', evidence },
      { id: 'gone', message: 'Sample widget: retired', evidence },
    ],
    expectedPageErrors: [{ id: 'other', message: 'Another failure', page: '/clean', script: '/a.js', evidence }],
  });
  await openPage(context, observation, origin + '/console-error');
  await observation.settle(settling);
  for (const result of [await observation.result(), await observation.result()]) {
    assert.deepEqual(result.failures, ['unmatchedExpectedConsole', 'unmatchedExpectedPageErrors']);
    assert.deepEqual(result.unmatchedExpectedConsole, ['gone']);
    assert.deepEqual(result.unmatchedExpectedPageErrors, ['other']);
    assert.equal(result.expectedConsole[0].matched, 1, 'a second report counts from zero');
    assert.equal(result.pages[0].unexpectedConsoleErrors.length, 0);
  }
});

test('every page of the context is observed, windows a page opens included, and no page of another context', async (t) => {
  const { origin } = await portal(t);
  const first = await observed(t, origin);
  const second = await observed(t, origin);
  const page = await openPage(first.context, first.observation, origin + '/opener');
  await openPage(first.context, first.observation, origin + '/clean');
  await openPage(second.context, second.observation, origin + '/clean');
  const opened = first.context.waitForEvent('page', { timeout: 0 });
  await page.getByRole('link').click();
  await (await opened).waitForLoadState('load', { timeout: 0 });
  await first.observation.settle(settling);
  const result = await first.observation.result();
  assert.deepEqual(result.failures, ['pageErrors']);
  assert.deepEqual(
    result.pages.map(({ url, failures }) => [new URL(url).pathname, failures.length]),
    [
      ['/opener', 0],
      ['/clean', 0],
      ['/page-error', 1],
    ],
  );
  assert.equal((await second.observation.result()).passed, true);
});

// @test-kind security: a report about a signed-in context holds neither its cookies nor tokens.
test('cookies and tokens never reach the report', async (t) => {
  const { origin } = await portal(t);
  const { context, observation } = await observed(t, origin);
  await context.addCookies([{ name: 'sample-session', value: 'invented-cookie-value', url: origin }]);
  await openPage(context, observation, origin + '/secrets');
  await observation.settle(settling);
  const result = await observation.result();
  assert.ok(result.failures.includes('consoleErrors') && result.failures.includes('failedResponses'));
  assert.doesNotMatch(JSON.stringify(result), /invented-(?:cookie-value|bearer-token|query-token)|sample-session/);
});

test('close() leaves no listener or page script behind, and the context stays usable', async (t) => {
  const { origin } = await portal(t);
  const context = await shared.browser.newContext();
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  await page.goto(origin + '/clean');
  const listeners = () =>
    [context, page].map((emitter) =>
      Object.fromEntries(
        emitter
          .eventNames()
          .map((name) => [String(name), emitter.listenerCount(name)])
          .filter(([, count]) => count),
      ),
    );
  const added = () =>
    page.evaluate(() => Object.getOwnPropertyNames(globalThis).filter((name) => /^__(?:paqvilo|sim)/.test(name)));
  const before = listeners();
  const observation = await observeContext(context, { origin });
  assert.notDeepEqual(listeners(), before);
  await page.goto(origin + '/clean');
  assert.notDeepEqual(await added(), []);
  await observation.settle(settling);
  await observation.close();
  assert.deepEqual(listeners(), before);

  await page.goto(origin + '/page-error');
  assert.deepEqual(await added(), [], 'a new document gets no script of the observation');
  assert.equal((await observation.result()).passed, true, 'the report is the one of closing');
});
