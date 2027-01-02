// @test-kind contract: observeContext refuses unusable options before it observes and leaves no listener after close().
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { observeContext } from '../acceptance-api.mjs';
import { safeMessage } from '../lib/acceptance-evidence.mjs';
import { createPageObserver, observedLists } from '../lib/page-observer.mjs';
import { watchPages } from '../lib/page-watch.mjs';

const ORIGIN = 'http://127.0.0.1:3000';
// A loopback address that fetch refuses to ask, so no runtime answers there.
const UNSERVED = 'http://127.0.0.1:1';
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
    [{ origin: ORIGIN, allowQuickViewReloads: true }, /: remove allowQuickViewReloads, because .* passes by default/],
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

/** A context double with pages that answer; `on[name]` replaces one of their answers. */
function contextWith(...answers) {
  const context = emptyContext();
  const added = (dispose) => async (what) => ({ dispose: async () => dispose?.(what) });
  const pages = answers.map((on) =>
    Object.assign(new EventEmitter(), {
      answers: on,
      url: () => `${UNSERVED}/orders`,
      isClosed: () => on.closed?.() ?? false,
      mainFrame: () => null,
      frames: () => on.frames?.() ?? [],
      context: () => context,
      exposeBinding: added(on.removeBinding),
      addInitScript: added(on.removeScript),
    }),
  );
  return Object.assign(context, {
    pages: () => pages,
    newCDPSession: async (page) =>
      Object.assign(new EventEmitter(), {
        send: async () => ({ frameTree: { frame: { id: 'main', loaderId: 'first' } } }),
        detach: async () => page.answers.endSession?.(),
      }),
  });
}

// @test-kind security: browser diagnostics in acceptance evidence must redact both the console URL and its matching request
test('a browser request keeps the URL redaction and path form of its acceptance flow', async () => {
  const live = 'https://portal.invalid';
  for (const [origin, expected] of [
    [live, live + '/favicon.ico?sig=…&theme=…'],
    [ORIGIN, '/favicon.ico?theme=invented&sig=%5Bredacted%5D'],
  ]) {
    const context = contextWith({});
    const [page] = context.pages();
    const cdp = await context.newCDPSession(page);
    context.newCDPSession = async () => cdp;
    // runAcceptance writes this observation directly, before any formatting by observeContext.
    const observation = { ...observedLists(), resources: [] };
    const observer = createPageObserver(page, {
      origin,
      isLive: origin === live,
      pathOrigin: ORIGIN,
      observation,
      text: safeMessage,
    });
    await observer.attach();
    const url = origin + '/favicon.ico?theme=invented&sig=fixture-signature';
    const requestId = 'icon';
    cdp.emit('Network.requestWillBeSent', {
      requestId,
      type: 'Other',
      request: { url, method: 'GET', headers: {} },
      wallTime: Date.now() / 1000,
    });
    cdp.emit('Network.responseReceived', { requestId, response: { status: 404, headers: {} } });
    page.emit('console', {
      type: () => 'error',
      text: () => 'Failed to load resource: the server responded with a status of 404 (Not Found)',
      location: () => ({ url }),
      args: () => [],
    });
    const { failures } = await observer.classify(observation, { expectedConsole: new Map(), expectedPageErrors: [] });
    await observer.detach();
    assert.deepEqual(failures, []);
    assert.deepEqual(
      observation.browserRequestConsole.map((item) => item.path),
      [expected],
    );
    assert.doesNotMatch(
      JSON.stringify(observation),
      origin === live ? /invented|fixture-signature/ : /fixture-signature/,
    );
  }
});

test('a failure while the observation ends is in the report after close(), not in an earlier one', async () => {
  const refuse = () => {
    throw new Error('invented cleanup failure');
  };
  const message = `The page ${UNSERVED}/orders could not be released when its observation ended: invented cleanup failure`;
  // Both modules that add something to a page tell of it: the one that finds aborted reads and the one that finds documents.
  const refuseReads = (name) => name.startsWith('__simObserveReadAbort') && refuse();
  const refuseDocuments = (name) => name.startsWith('__simObserveReadAbort') || refuse();
  for (const [part, answer] of [
    ['removeBinding', refuseReads],
    ['removeBinding', refuseDocuments],
    ['removeScript', refuse],
    ['endSession', refuse],
  ]) {
    const observation = await observeContext(contextWith({ [part]: answer }, {}), { origin: UNSERVED });
    assert.equal((await observation.result()).passed, true, part);
    assert.equal(await observation.close(), undefined, 'close() gives no verdict');
    const { passed, failures, observationErrors } = await observation.result();
    assert.deepEqual([passed, failures, observationErrors], [false, ['observationErrors'], [message]], part);
  }
  // A page that is gone keeps nothing, and refuses for that reason.
  let closed = false;
  const gone = contextWith({ endSession: refuse, closed: () => closed });
  const observation = await observeContext(gone, { origin: UNSERVED });
  closed = true;
  await observation.close();
  assert.equal((await observation.result()).passed, true);
});

test('a page that crashes after it was judged fails the final report', async () => {
  let crash;
  // The busy elements are looked for after every page was judged.
  const context = contextWith({ frames: () => (crash?.(), []) }, {});
  const observation = await observeContext(context, { origin: UNSERVED, busySelectors: ['.loading'] });
  const [page] = context.pages();
  crash = () => page.emit('crash', page);
  await observation.close();
  const { passed, failures, pages } = await observation.result();
  assert.deepEqual([passed, failures], [false, ['crashed']]);
  assert.deepEqual(
    pages.map((entry) => [entry.crashed, entry.failures]),
    [
      [true, ['crashed']],
      [false, []],
    ],
  );
});

test('a crash while removing bindings or ending sessions fails the final report', async () => {
  for (const part of ['removeBinding', 'endSession']) {
    const context = contextWith({}, { [part]: () => first.emit('crash', first) });
    const [first, second] = context.pages();
    const observation = await observeContext(context, { origin: UNSERVED });
    await observation.close();
    const { passed, failures, pages } = await observation.result();
    assert.deepEqual([passed, failures], [false, ['crashed']], part);
    assert.deepEqual(
      pages.map((page) => page.crashed),
      [true, false],
    );
    assert.deepEqual(pages[0].failures, ['crashed']);
    assert.equal(listening(first) + listening(second), 0);
  }
});

test('close() rejects when the final report cannot be made, with what the cleanup found', async () => {
  let broken = false;
  const failure = new Error('invented report failure');
  const answers = (endSession) => ({
    endSession,
    frames() {
      if (broken) throw failure;
      return [];
    },
  });
  const options = { origin: UNSERVED, busySelectors: ['.loading'] };
  const plain = await observeContext(contextWith(answers()), options);
  const both = await observeContext(contextWith(answers(() => Promise.reject(new Error('kept')))), options);
  broken = true;
  await assert.rejects(plain.close(), failure);
  await assert.rejects(plain.result(), failure);
  const expected = { cause: failure, message: /invented report failure.*could not be released .*: kept$/ };
  await assert.rejects(both.close(), expected);
  await assert.rejects(both.result(), expected);
});

test('each download explains the one request that it saved', async () => {
  const url = UNSERVED + '/export?id=1';
  // As a browser reports them: a document that it saves is answered, aborted and then reported as a download. One that is
  // given up is only aborted. `on` is the page, and `opener` the page that the download of a new window is reported on.
  const verdict = async (...requests) => {
    const context = contextWith({}, {});
    const observation = await observeContext(context, { origin: UNSERVED });
    const pages = context.pages();
    const windows = [];
    for (const { method = 'GET', on = 0, saved = false, opener } of requests) {
      let page = opener === undefined ? pages[on] : null;
      const request = {
        frame: () => ({ page: () => page }),
        method: () => method,
        url: () => url,
        resourceType: () => 'document',
        isNavigationRequest: () => true,
        headers: () => ({}),
        failure: () => ({ errorText: 'net::ERR_ABORTED' }),
      };
      const emit = (event, value) => {
        page?.emit(event, value);
        context.emit(event, value);
      };
      emit('request', request);
      if (saved) emit('response', { request: () => request, url: () => url, status: () => 200, headers: () => ({}) });
      emit('requestfailed', request);
      if (saved) context.emit('download', { url: () => url + '#rows', page: () => pages[opener ?? on] });
      if (opener === undefined) continue;
      [page] = contextWith({}).pages();
      page.context = () => context;
      page.answers = {};
      windows.push(page);
      context.emit('page', page);
    }
    await observation.ready();
    await observation.close();
    const report = await observation.result();
    assert.deepEqual(await observation.result(), report, 'a second reading gives the same');
    assert.equal(report.pages.length, pages.length + windows.length);
    return [report.passed, report.pages.flatMap((page) => page.unexpectedRequests.map((request) => request.method))];
  };
  const saved = true;
  assert.deepEqual(await verdict({ saved }), [true, []]);
  assert.deepEqual(await verdict({ saved }, { saved }), [true, []], 'two files of one address');
  assert.deepEqual(await verdict({ saved }, { method: 'POST' }), [false, ['POST']]);
  assert.deepEqual(await verdict({}, { method: 'POST', saved }), [false, ['GET']]);
  assert.deepEqual(await verdict({}, { saved }), [false, ['GET']]);
  assert.deepEqual(await verdict({ saved }, { method: 'POST', on: 1 }), [false, ['POST']], 'on another page');
  assert.deepEqual(await verdict({ saved, opener: 0 }), [true, []], 'a new window');
  assert.deepEqual(await verdict({ saved, opener: 0 }, { method: 'POST' }), [false, ['POST']]);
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

test('the limit of settle() bounds what it asks the runtime and the pages, and nothing is asked after it', async (t) => {
  const silence = () => new Promise(() => {});
  const asked = [];
  const silent = new Set();
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, ORIGIN);
    asked.push(pathname);
    if (!silent.has(pathname)) res.setHeader('content-type', 'application/json').end('{"items":[]}');
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await once(server.close(), 'close');
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const settle = async (timeout, { path, cookies, locator, pending = true } = {}) => {
    silent.clear();
    if (path) silent.add(path);
    const { context, browse } = pageWithAbandonedRead(origin, []);
    if (cookies) context.cookies = cookies;
    const [page] = context.pages();
    page.mainFrame().locator = locator;
    const observation = await observeContext(context, { origin, busySelectors: locator ? ['.loading'] : [] });
    if (pending) browse();
    asked.length = 0;
    const result = await observation.settle({ timeout });
    const during = [...asked];
    // The final report asks again, and would wait for the silent ones.
    silent.clear();
    context.cookies = async () => [];
    page.mainFrame().locator = () => ({ locator: () => ({ count: async () => 0 }) });
    await observation.close();
    return { ...result, during };
  };
  const audit = '/__sim/api/audit/export';
  // Asked before the limit, for the report of the requests that are still open then.
  const requests = '/__sim/api/requests';
  const session = '/__sim/api/session';
  // The first question about the read comes after 100 ms: a shorter wait does not ask it.
  const short = await settle(20);
  assert.deepEqual([short.settled, short.during], [false, [requests]]);
  for (const [options, during] of [
    [{ path: audit }, [audit, requests]],
    [{ path: session }, [audit, session, requests]],
    [{ cookies: silence }, [audit, requests]],
  ]) {
    const waited = await settle(400, options);
    assert.deepEqual([waited.settled, waited.pendingRequests.length, waited.during], [false, 1, during]);
    assert.ok(waited.waitedMs < 5000, `${JSON.stringify(options)}: ${waited.waitedMs} ms`);
  }
  const locator = () => ({ locator: () => ({ count: silence }) });
  const busy = await settle(50, { locator, pending: false });
  assert.deepEqual([busy.settled, busy.busy[0].error], [false, 'The page did not answer.']);
  assert.ok(busy.waitedMs < 900, `${busy.waitedMs} ms`);
  // While a request stays open until the limit, the elements are still read, in time for the answer.
  const visible = () => ({ locator: () => ({ count: async () => 2 }) });
  assert.equal((await settle(60, { locator: visible })).busy[0].visible, 2);
});

test('result() and close() each have one limit for the pages and the runtime together', async (t) => {
  const silence = () => new Promise(() => {});
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  // Nobody answers: not the runtime, not the page, and not the browser when the observation ends.
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('invented timeout')), ms);
    return controller.signal;
  });
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => {
    const aborted = Promise.withResolvers();
    signal.addEventListener('abort', () => aborted.reject(signal.reason));
    return aborted.promise;
  });
  const took = async (work) => {
    const started = Date.now();
    let ended = null;
    const note = () => (ended = Date.now() - started);
    const done = work.finally(note);
    for (let step = 0; step < 600 && ended === null; step++) {
      for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
      if (ended === null) t.mock.timers.tick(100);
    }
    assert.notEqual(ended, null, 'the call ends');
    return { ended, value: await done };
  };
  const { context, browse } = pageWithAbandonedRead(ORIGIN, [SESSION_COOKIE]);
  const [page] = context.pages();
  page.exposeBinding = async () => ({ dispose: silence });
  page.mainFrame().locator = () => ({ locator: () => ({ count: silence }) });
  const observation = await observeContext(context, { origin: ORIGIN, busySelectors: ['.loading'] });
  browse();
  const report = await took(observation.result());
  assert.ok(report.ended <= 15_000, `result(): ${report.ended} ms`);
  const closed = await took(observation.close());
  assert.ok(closed.ended <= 15_000, `close(): ${closed.ended} ms`);
  const { passed, failures } = await observation.result();
  assert.equal(passed, false);
  for (const name of ['pendingRequests', 'busySelectors', 'observationErrors'])
    assert.ok(failures.includes(name), name);
});

test('settle() that ends with open requests names what the runtime says of its own', async (t) => {
  const answer = {
    open: [{ method: 'GET', path: '/_api/x_orders', ageMs: 90, handler: 'running', waitsFor: ['flow Orders'] }],
    finished: [{ method: 'GET', path: '/orders', status: 200, durationMs: 4 }],
  };
  let body = answer;
  const server = http.createServer((req, res) =>
    res.setHeader('content-type', 'application/json').end(JSON.stringify(req.url.endsWith('/requests') ? body : {})),
  );
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await once(server.close(), 'close');
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { context, browse } = pageWithAbandonedRead(origin, []);
  const observation = await observeContext(context, { origin });
  assert.equal('runtimeRequests' in (await observation.settle({ timeout: 200 })), false, 'nothing is open');
  browse();
  const { settled, runtimeRequests } = await observation.settle({ timeout: 400 });
  assert.deepEqual([settled, runtimeRequests], [false, answer]);
  body = { items: [] };
  assert.equal('runtimeRequests' in (await observation.settle({ timeout: 400 })), false, 'no such report');
  await observation.close();
});

test('a page that never left about:blank is no observed page', async () => {
  const context = contextWith({});
  const [page] = context.pages();
  const frame = { url: () => page.url() };
  let address = 'about:blank';
  page.url = () => address;
  page.mainFrame = () => frame;
  const observation = await observeContext(context, { origin: UNSERVED });
  const blank = await observation.result();
  assert.deepEqual([blank.passed, blank.failures, blank.pages.length], [false, ['pages'], 1]);
  for (const suffix of ['#initial', '?from=opener', '?from=opener#initial']) {
    address = 'about:blank' + suffix;
    page.emit('framenavigated', frame);
    const report = await observation.result();
    assert.deepEqual([report.passed, report.failures], [false, ['pages']], suffix);
  }
  address = `${UNSERVED}/orders`;
  page.emit('framenavigated', frame);
  address = 'about:blank';
  page.emit('framenavigated', frame);
  await observation.close();
  assert.equal((await observation.result()).passed, true, 'a page that was left again had shown a document');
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
