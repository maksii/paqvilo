// @test-kind contract: observeContext refuses unusable options before it observes and leaves no listener after close().
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { observeContext } from '../acceptance-api.mjs';
import { watchPages } from '../lib/page-watch.mjs';

const ORIGIN = 'http://127.0.0.1:3000';
const evidence = 'The reference site logs it too.';

/** A context double without pages. */
function emptyContext({ browserName = 'chromium' } = {}) {
  return Object.assign(new EventEmitter(), {
    pages: () => [],
    newCDPSession: async () => assert.fail('no page was opened'),
    browser: () => ({ browserType: () => ({ name: () => browserName }) }),
  });
}
const listening = (emitter) => emitter.eventNames().reduce((sum, name) => sum + emitter.listenerCount(name), 0);

test('observeContext refuses options it cannot use and adds no listener', async () => {
  const refused = [
    [undefined, /observeContext\(context, options\) requires an options object with origin/],
    [{}, /requires options\.origin/],
    [{ origin: 'not a URL' }, /HTTP\(S\) origin/],
    [{ origin: 'ftp://127.0.0.1' }, /HTTP\(S\) origin/],
    [{ origin: 'http://user:invented@127.0.0.1' }, /without credentials/],
    [{ origin: ORIGIN, busySelector: ['.loading'] }, /busySelector.*did you mean 'busySelectors'/],
    [{ origin: ORIGIN, busySelectors: '.loading' }, /busySelectors must be an array/],
    [{ origin: ORIGIN, busySelectors: [''] }, /busySelectors must be an array/],
    [{ origin: ORIGIN, allowedHttpStatuses: ['404'] }, /allowedHttpStatuses must be an array/],
    [{ origin: ORIGIN, allowQuickViewReloads: 'yes' }, /allowQuickViewReloads must be true or false/],
    [
      {
        origin: ORIGIN,
        expectedPageErrors: [{ message: 'x', page: '/', script: '/a.js', evidence, flow: 'Orders' }],
      },
      /only runAcceptance has flows/,
    ],
  ];
  for (const [options, message] of refused) {
    const context = emptyContext();
    await assert.rejects(observeContext(context, options), { name: 'TypeError', message });
    assert.equal(listening(context), 0, String(message));
  }
  await assert.rejects(observeContext(emptyContext(), { origin: ORIGIN, expectedConsole: [{ message: 'x' }] }), {
    message: /needs the evidence/,
  });
});

test('a refused origin does not repeat its credentials', async () => {
  const refusal = await observeContext(emptyContext(), { origin: 'http://user:invented-pass@127.0.0.1' }).catch(
    (error) => error,
  );
  assert.ok(refusal instanceof TypeError);
  assert.doesNotMatch(refusal.message, /invented-pass/);
});

test('observeContext refuses another browser engine and a value that is no context', async () => {
  const firefox = emptyContext({ browserName: 'firefox' });
  await assert.rejects(observeContext(firefox, { origin: ORIGIN }), /needs a Chromium browser.*firefox/);
  assert.equal(listening(firefox), 0);
  await assert.rejects(observeContext({}, { origin: ORIGIN }), /requires a Playwright browser context/);
});

test('close() removes every context listener and keeps the last report', async () => {
  const context = emptyContext();
  const observation = await observeContext(context, {
    origin: ORIGIN,
    expectedConsole: [{ message: 'Sample widget: no data', evidence, id: 'no-data' }],
  });
  assert.ok(listening(context) > 0);
  assert.equal((await observation.settle({ timeout: 0 })).busy.length, 0);
  await assert.rejects(observation.settle({ timeoutMs: 1 }), /did you mean 'timeout'/);
  await assert.rejects(observation.settle({ timeout: -1 }), TypeError);

  const stopping = observation.close();
  assert.equal(observation.close(), stopping, 'a second close() is the same stop');
  await stopping;
  assert.equal(listening(context), 0);
  const report = await observation.result();
  assert.equal(report.passed, false);
  assert.deepEqual(report.failures, ['pages', 'unmatchedExpectedConsole'], 'a report about no page is not a pass');
  assert.deepEqual(report.unmatchedExpectedConsole, ['no-data']);
  await assert.rejects(observation.settle(), /closed/);
});

test('a page that never answers ends observeContext() and ready() with an error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const turns = async () => {
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
  };
  /** Runs the mocked clock until `work` has ended. */
  const outcome = async (work) => {
    let ended;
    void work.then(
      () => (ended = 'resolved'),
      (error) => (ended = error.message),
    );
    for (let second = 0; second < 60 && ended === undefined; second++) {
      await turns();
      t.mock.timers.tick(1000);
    }
    await turns();
    return ended;
  };
  const silent = () =>
    Object.assign(new EventEmitter(), {
      url: () => ORIGIN + '/orders?name=Contoso',
      isClosed: () => false,
      frames: () => [],
      exposeBinding: () => new Promise(() => {}),
    });
  const unobserved = /A page could not be observed: the browser did not answer\./;

  const open = Object.assign(emptyContext(), { pages: () => [silent()] });
  assert.match(await outcome(observeContext(open, { origin: ORIGIN })), unobserved);
  assert.equal(listening(open), 0);

  const context = emptyContext();
  const observation = await observeContext(context, { origin: ORIGIN });
  context.emit('page', silent());
  assert.match(await outcome(observation.ready()), unobserved);
  assert.equal(await outcome(observation.close()), 'resolved');
  assert.equal(listening(context), 0);
  const { passed, observationErrors } = await observation.result();
  assert.equal(passed, false);
  assert.match(observationErrors.join(), unobserved);
});

test('requests of a window that never became a page fail the report', async () => {
  const context = emptyContext();
  const observation = await observeContext(context, { origin: ORIGIN });
  const window = {};
  const request = { frame: () => ({ page: () => window }) };
  context.emit('request', request);
  context.emit('requestfailed', request);
  const { settled } = await observation.settle({ timeout: 0 });
  assert.equal(settled, false);
  for (const report of [await observation.result(), await observation.close().then(() => observation.result())]) {
    assert.ok(report.failures.includes('observationErrors'));
    assert.deepEqual(report.observationErrors, [
      'Requests of a new window were not observed: 1 request belongs to a window that was not reported as a page.',
    ]);
  }
});

const VISITOR = { contactId: 'fixture-contact', roles: ['Reader'] };
const SESSION_COOKIE = { name: 'paqvilo-mirage-auth', value: 'fixture-visitor' };

/** A runtime that completed one read of VISITOR; it knows the visitor by the session cookie alone. */
async function auditingRuntime(t, { exported = true } = {}) {
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, ORIGIN);
    res.setHeader('content-type', 'application/json');
    if (pathname === '/__sim/api/session') {
      const signedIn = req.headers.cookie === `${SESSION_COOKIE.name}=${SESSION_COOKIE.value}`;
      return res.end(JSON.stringify(signedIn ? VISITOR : { contactId: null, roles: [] }));
    }
    if (pathname !== '/__sim/api/audit/export' || !exported) return res.writeHead(403).end('{}');
    const read = { id: 'audit-1', method: 'GET', path: '/_api/x_orders', query: { $top: '1' }, identity: VISITOR };
    const served = { startedAt: new Date().toISOString(), durationMs: 2, status: 200, outcome: 'success' };
    res.end(JSON.stringify({ items: [{ ...read, ...served }] }));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await once(server.close(), 'close');
  });
  return `http://127.0.0.1:${server.address().port}`;
}

/** A page double whose document was replaced while the browser never reported the end of one of its reads. */
function pageWithAbandonedRead(origin, cookies) {
  const disposable = async () => ({ dispose: async () => {} });
  const frame = { url: () => `${origin}/orders`, isDetached: () => false, evaluate: async () => {} };
  const cdp = Object.assign(new EventEmitter(), {
    detach: async () => {},
    send: async (method) =>
      method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main', loaderId: 'second' } } } : {},
  });
  const page = Object.assign(new EventEmitter(), {
    url: frame.url,
    isClosed: () => false,
    mainFrame: () => frame,
    frames: () => [frame],
    evaluate: async () => {},
    exposeBinding: disposable,
    addInitScript: disposable,
    context: () => context,
  });
  const context = Object.assign(emptyContext(), {
    pages: () => [page],
    newCDPSession: async () => cdp,
    cookies: async () => cookies,
  });
  const send = (requestId, loaderId, type, path, timestamp) =>
    cdp.emit('Network.requestWillBeSent', {
      requestId,
      loaderId,
      frameId: 'main',
      type,
      timestamp,
      wallTime: Date.now() / 1000,
      request: { url: origin + path, method: 'GET', headers: {} },
    });
  const answer = (requestId, type, headers = {}) =>
    cdp.emit('Network.responseReceived', { requestId, type, response: { status: 200, mimeType: '', headers } });
  const browse = () => {
    send('document-1', 'first', 'Document', '/orders', 1);
    answer('document-1', 'Document');
    cdp.emit('Network.loadingFinished', { requestId: 'document-1', timestamp: 1.1 });
    page.emit('request', {
      frame: () => Object.assign(frame, { page: () => page }),
      method: () => 'GET',
      url: () => `${origin}/_api/x_orders?$top=1`,
      resourceType: () => 'fetch',
      headers: () => ({}),
    });
    send('read-1', 'first', 'Fetch', '/_api/x_orders?$top=1', 2);
    answer('read-1', 'Fetch', { 'X-Sim-Trace-Id': 'audit-1' });
    send('document-2', 'second', 'Document', '/orders', 3);
    answer('document-2', 'Document');
    cdp.emit('Network.loadingFinished', { requestId: 'document-2', timestamp: 3.1 });
  };
  return { context, browse };
}

test('a read whose end the browser never reports is explained by the audit entry of the visitor of this context', async (t) => {
  const report = async (cookies, runtime) => {
    const origin = await auditingRuntime(t, runtime);
    const { context, browse } = pageWithAbandonedRead(origin, cookies);
    const observation = await observeContext(context, { origin });
    browse();
    const result = await observation.result();
    await observation.close();
    return result;
  };
  const explained = await report([SESSION_COOKIE]);
  assert.equal(explained.passed, true, JSON.stringify(explained));
  const [{ proof, serverAuditId, replacementDocument }] = explained.pages[0].supersededReads;
  assert.deepEqual([proof, serverAuditId, replacementDocument], ['exact-server-audit', 'audit-1', '/orders']);
  // The entry of another visitor, or no audit export, leaves the read open.
  for (const [cookies, runtime] of [
    [[], {}],
    [[SESSION_COOKIE], { exported: false }],
  ]) {
    const open = await report(cookies, runtime);
    assert.deepEqual(open.failures, ['pendingRequests']);
    assert.deepEqual(open.pages[0].supersededReads, []);
  }
});

// @test-kind contract: a page that the browser opens for itself is not listed, and is released with the others
test('the window in which Microsoft Edge lists its downloads is no page of the project', async () => {
  const detached = new Set();
  const pageOf = (url, ...documents) => ({
    url: () => url,
    isClosed: () => false,
    resources: documents.map((document) => ({ type: 'document', url: document })),
  });
  const file = `${ORIGIN}/orders.csv`;
  const pages = {
    'the page of the project': pageOf(`${ORIGIN}/files`, `${ORIGIN}/files`),
    'a window that only saved a file': pageOf('', file),
    'a window without a document of a host': pageOf('about:blank'),
    'a page that went on to a page of the browser': pageOf('chrome://version/', `${ORIGIN}/files`),
    'a refused document': pageOf('chrome-error://chromewebdata/', 'https://reference.invalid/help'),
    'the list of downloads': pageOf('edge://downloads-hub/'),
    'the same before it has an address': pageOf(''),
  };
  const ofProject = Object.keys(pages).slice(0, 5);
  const answers = (page) => ofProject.some((name) => pages[name] === page);
  const context = Object.assign(emptyContext(), { pages: () => Object.values(pages) });
  const { all, open, ofBrowser, errors, stop } = watchPages(context, {
    text: String,
    observe: (page) => ({
      observation: { resources: page.resources },
      // The browser's own pages need not answer.
      attach: async () => assert.ok(answers(page), 'no answer'),
      detach: async () => {
        detached.add(page);
        return answers(page);
      },
      crashed: () => false,
      activity: () => 0,
    }),
  });
  const named = (list) => Object.keys(pages).filter((name) => list.includes(pages[name]));
  assert.deepEqual(named(all().map(({ page }) => page)), ofProject);
  assert.deepEqual(named(open().map(({ page }) => page)), ofProject);
  assert.deepEqual(named(Object.values(pages).filter(ofBrowser)), Object.keys(pages).slice(5));
  assert.deepEqual(await stop(), [], 'one that keeps what was added to it is no fault of the project');
  assert.deepEqual(errors(), []);
  assert.deepEqual(named([...detached]), Object.keys(pages), 'every page is released');
});
