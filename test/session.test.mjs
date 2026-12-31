// @test-kind unproven: the checks in this file exercise session with local fixtures; no native capture establishes the behaviour they assert.
import { makeTemporaryDirectorySync, ownedFixture } from '../mirage/testing/owned-fixture.mjs';

import { EventEmitter } from 'node:events';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { OverlaySession } from '../lense/session.mjs';
import { interceptOrigin } from '../lense/intercept.mjs';
import { createFixture, privateProjectRoot, SITE, ONLINE_HOME, HOME_ID } from './fixture.mjs';
import { fakeBrowser } from './fake-browser.mjs';
import { inspectionFixture } from './source-inspection-fixture.mjs';
import { watchSources } from '../lense/dev-source-watch.mjs';
import { createSimulator } from '../mirage/server.mjs';
import { settleFileTimes } from '../mirage/test/support/file-times.mjs';

const ORIGIN = 'https://portal.example.com';
const fx = createFixture();
after(() => fx.cleanup());

// Interception answers each paused request with one Fetch.* command for its request ID. Tests wait for
// that answer, or for another DevTools command they depend on, instead of a fixed delay.
const waiters = new WeakMap();
const sent = (tab, matches) => {
  let pending = waiters.get(tab.cdp);
  if (!pending) {
    waiters.set(tab.cdp, (pending = new Set()));
    const send = tab.cdp.send;
    tab.cdp.send = async (method, params) => {
      const result = await send(method, params);
      for (const waiter of pending) waiter(method, params);
      return result;
    };
  }
  return new Promise((resolve) => {
    const waiter = (method, params) => {
      if (!matches(method, params)) return;
      pending.delete(waiter);
      resolve();
    };
    pending.add(waiter);
  });
};
/** Pauses a request in `tab` and resolves once interception has answered it. */
const pause = (tab, requestId, url, options) => {
  // A request the browser sends itself is paused once more at its response: the answer is what follows that.
  const answered = sent(
    tab,
    (method, params) =>
      method.startsWith('Fetch.') &&
      params?.requestId === requestId &&
      !params.interceptResponse &&
      method !== 'Fetch.getResponseBody',
  );
  tab.pause(requestId, url, options);
  return answered;
};

const session = () => new OverlaySession({ origin: ORIGIN, sourceDir: fx.dir, site: SITE, sourceMaps: false });

// @test-kind contract: document rewrite waits for its current source index and sends provenance only with that fulfilled response
test('document rewrite waits for its current source index and sends provenance only with that fulfilled response', async (t) => {
  const original = '<!doctype html><p>Invented online response</p>';
  const fake = fakeBrowser({ [ORIGIN + '/document']: { headers: { 'content-type': 'text/html' }, body: original } });
  const tab = fake.openTab(),
    current = session(),
    index = { revision: 'invented-source' },
    published = [];
  let releaseIndex,
    indexRequested,
    provenancePublished,
    rewritten = 0;
  const indexed = new Promise((resolve) => {
    releaseIndex = resolve;
  });
  const requested = new Promise((resolve) => {
    indexRequested = resolve;
  });
  const publication = new Promise((resolve) => {
    provenancePublished = resolve;
  });
  current.sourceInspector = {
    async sourceIndexFor(route) {
      assert.equal(route, '/document');
      indexRequested();
      await indexed;
      return index;
    },
  };
  const proof = { version: 1, proofId: 'invented-proof' };
  current.rewriter.rewrite = (_body, route, options) => {
    rewritten++;
    assert.equal(route, '/document');
    // `provenance`: the session has an inspector the panel shares, so the document's elements are named for it.
    assert.deepEqual(options, { html: true, isDocument: true, sourceIndex: index, provenance: true });
    return { html: '<p>Changed local response</p>', applied: [], notes: [], matched: [], provenance: proof };
  };
  const detach = await interceptOrigin(fake.context, ORIGIN, current.route, {
    onAttach: () => ({
      publishProvenance: (_event, value) => {
        published.push(value);
        provenancePublished();
      },
    }),
  });
  t.after(detach);
  const answered = pause(tab, 'indexed-document', ORIGIN + '/document', { type: 'Document' });
  await requested;
  assert.equal(rewritten, 0);
  assert.deepEqual(fake.finalAnswers('indexed-document'), []);
  releaseIndex();
  // Provenance is published only after the browser acknowledged the fulfilled response.
  await Promise.all([answered, publication]);
  assert.equal(rewritten, 1);
  assert.deepEqual(published, [proof]);
  assert.equal(
    Buffer.from(fake.finalAnswers('indexed-document')[0].body, 'base64').toString(),
    '<p>Changed local response</p>',
  );
});

// @test-kind contract: a session without the panel refreshes the inspected export including Solution-only edits
test('document rewrite without a panel sees watched templates and Solution metadata after saves', async (t) => {
  const local = inspectionFixture();
  t.after(local.cleanup);
  const current = new OverlaySession({
    origin: ORIGIN,
    sourceDir: local.portal,
    site: structuredClone(SITE),
    mirageConfig: { solutionRoots: [local.solution] },
  });
  const fake = fakeBrowser({ [ORIGIN + '/']: { headers: { 'content-type': 'text/html' }, body: '<p>Online</p>' } });
  const tab = fake.openTab();
  t.after(await interceptOrigin(fake.context, ORIGIN, current.route));
  const rewrite = t.mock.method(current.rewriter, 'rewrite');
  const sourceIndex = async (requestId) => {
    await pause(tab, requestId, ORIGIN + '/', { type: 'Document' });
    return rewrite.mock.calls.at(-1).arguments[2].sourceIndex;
  };
  const file = path.join(local.portal, 'web-templates/Partial.webtemplate.source.html');
  assert.equal((await sourceIndex('initial')).portal.templates.Partial.source, fs.readFileSync(file, 'utf8'));
  fs.appendFileSync(file, '<b>saved</b>');
  await current.refreshAsync([file]);
  assert.equal((await sourceIndex('after-save')).portal.templates.Partial.source, fs.readFileSync(file, 'utf8'));

  // Form XML is not a browser asset, but the next document still needs its current source.
  const original = path.join(local.solution, 'Entities/fx_widget/FormXml/main/widget-form.xml');
  const moved = path.join(path.dirname(original), 'moved.xml');
  fs.renameSync(original, moved);
  assert.equal(current.refresh([original, moved]).ignored, true);
  assert.equal((await sourceIndex('sync-form')).metadata.forms[0].file, moved);
  fs.renameSync(moved, original);
  assert.equal((await current.refreshAsync([moved, original])).ignored, true);
  assert.equal((await sourceIndex('async-form')).metadata.forms[0].file, original);
});

// @test-kind contract: unavailable inspection metadata does not disable ordinary local overlays or invent response proof
test('unavailable inspection metadata does not disable ordinary local overlays or invent response proof', async (t) => {
  const fake = fakeBrowser({
    [ORIGIN + '/document']: { headers: { 'content-type': 'text/html' }, body: '<p>Online</p>' },
  });
  const tab = fake.openTab(),
    current = session(),
    published = [],
    faults = [];
  current.on('fault', (error) => faults.push(error.message));
  current.sourceInspector = {
    async sourceIndexFor() {
      throw new Error('Invented missing metadata');
    },
  };
  current.rewriter.rewrite = (_body, _route, options) => {
    assert.equal(options.sourceIndex, undefined);
    return { html: '<p>Local overlay</p>', applied: [], notes: [], matched: [] };
  };
  let routed;
  const handled = new Promise((resolve) => {
    routed = resolve;
  });
  // The route settles after any provenance of its fulfilled response was published.
  const detach = await interceptOrigin(fake.context, ORIGIN, (route) => current.route(route).finally(routed), {
    onAttach: () => ({ publishProvenance: (_event, value) => published.push(value) }),
  });
  t.after(detach);
  tab.pause('unindexed-document', ORIGIN + '/document', { type: 'Document' });
  await handled;
  assert.equal(
    Buffer.from(fake.finalAnswers('unindexed-document')[0].body, 'base64').toString(),
    '<p>Local overlay</p>',
  );
  assert.deepEqual(published, []);
  assert.deepEqual(faults, ['Invented missing metadata']);
});

test('snippet changes patch fetched HTML fragments while preserving JSON payloads', async (t) => {
  const local = createFixture();
  t.after(() => local.cleanup());
  local.write('content-snippets/footer-text/Footer-Text.en-US.contentsnippet.value.html', 'Changed footer text');
  const s = new OverlaySession({ origin: ORIGIN, sourceDir: local.dir, site: structuredClone(SITE) });
  assert.equal(s.rewriter.patches.length, 1);
  const json = '{"message":"All rights reserved by the agency."}';
  const b = fakeBrowser({
    [`${ORIGIN}/fragment`]: {
      headers: { 'content-type': 'text/html' },
      body: '<footer>All rights reserved by the agency.</footer>',
    },
    [`${ORIGIN}/data`]: { headers: { 'content-type': 'application/json' }, body: json },
  });
  const tab = b.openTab();
  const detach = await interceptOrigin(b.context, ORIGIN, s.route);
  t.after(detach);
  await Promise.all([
    pause(tab, 'polling', `${ORIGIN}/data`, { type: 'XHR' }),
    pause(tab, 'fragment', `${ORIGIN}/fragment`, { type: 'XHR' }),
  ]);
  // The browser sends both requests itself; only their responses are paused and read.
  assert.equal(b.fetched.length, 0);
  assert.deepEqual(b.staged.map((entry) => entry.requestId).toSorted(), ['fragment', 'polling']);
  const polling = b.answers('polling').at(-1);
  assert.deepEqual(
    [polling.method, polling.body],
    ['Fetch.continueRequest', undefined],
    'JSON goes on as the portal sent it',
  );
  assert.match(Buffer.from(b.answers('fragment').at(-1).body, 'base64').toString(), /Changed footer text/);
});

// @test-kind contract: a response Lense cannot change is never read, so a page receives an endless stream as it arrives
test('streamed text goes on to the page unread, and the text a changed template wrote is still laid over', async (t) => {
  const local = createFixture();
  t.after(() => local.cleanup());
  const template = 'web-templates/header/Header.webtemplate.source.html';
  const text = local.read(template);
  local.write(template, text.replace('>About us</a>', '>Changed link</a>'));
  const s = new OverlaySession({ origin: ORIGIN, sourceDir: local.dir, site: structuredClone(SITE) });
  assert.deepEqual(
    s.rewriter.patches.map((patch) => patch.kind),
    ['web-template'],
  );
  const online = '<nav class="main-nav">\n    <a href="/about-us">About us</a>\n  </nav>';
  const answer = (type) => ({ headers: { 'content-type': type }, body: online });
  const b = fakeBrowser({
    [`${ORIGIN}/__sim/events`]: answer('text/event-stream; charset=utf-8'),
    [`${ORIGIN}/chat`]: answer('text/plain'),
    [`${ORIGIN}/about-us`]: answer('text/plain'),
    [`${ORIGIN}/about-us/`]: answer('text/event-stream'),
  });
  const tab = b.openTab();
  const read = [];
  const send = tab.cdp.send;
  tab.cdp.send = (method, params) => {
    if (method === 'Fetch.getResponseBody') read.push(params.requestId);
    return send(method, params);
  };
  t.after(await interceptOrigin(b.context, ORIGIN, s.route));
  // The browser reports an EventSource as an XHR.
  await Promise.all([
    pause(tab, 'events', `${ORIGIN}/__sim/events`, { type: 'XHR' }),
    pause(tab, 'chat', `${ORIGIN}/chat`, { type: 'Fetch', method: 'POST' }),
    pause(tab, 'template', `${ORIGIN}/about-us`, { type: 'Fetch' }),
    pause(tab, 'page-events', `${ORIGIN}/about-us/`, { type: 'XHR' }),
  ]);
  assert.deepEqual(read, ['template']);
  for (const id of ['events', 'chat', 'page-events'])
    assert.equal(b.answers(id).at(-1).method, 'Fetch.continueRequest', id);
  assert.match(Buffer.from(b.answers('template').at(-1).body, 'base64').toString(), /Changed link/);
});

// @test-kind contract: asynchronous startup preserves the synchronous model and rewrite result
test('asynchronous startup preserves the synchronous model and rewrite result', async () => {
  const cfg = { origin: ORIGIN, sourceDir: fx.dir, site: SITE, sourceMaps: false };
  const sync = new OverlaySession(cfg);
  const prepared = await OverlaySession.create(cfg);
  assert.deepEqual([...prepared.model.webFileByUrl.keys()], [...sync.model.webFileByUrl.keys()]);
  assert.deepEqual([...prepared.changedFiles], [...sync.changedFiles]);
  assert.deepEqual(prepared.rewriter.rewrite(ONLINE_HOME, '/'), sync.rewriter.rewrite(ONLINE_HOME, '/'));
});

// @test-kind contract: Mirage-rendered pages pass through unchanged while the toolkit panel API remains local
test('Mirage-rendered pages pass through unchanged while the toolkit panel API remains local', async (t) => {
  const local = createFixture();
  t.after(() => local.cleanup());
  local.write('content-snippets/footer-text/Footer-Text.en-US.contentsnippet.value.html', 'Changed footer text');
  const s = new OverlaySession({ origin: ORIGIN, sourceDir: local.dir, site: structuredClone(SITE), mirage: true });
  let rewrites = 0,
    fallbacks = 0,
    panelPath = null,
    hit = null;
  const page = { url: () => ORIGIN + '/', isClosed: () => false };
  const request = (address, method = 'GET', type = 'document') => ({
    url: () => address,
    method: () => method,
    resourceType: () => type,
    headers: () => ({}),
    isNavigationRequest: () => true,
    frame: () => ({ page: () => page, parentFrame: () => null }),
  });
  const route = (address, method, type) => ({
    request: () => request(address, method, type),
    fallback: async () => {
      fallbacks++;
    },
    fulfill: async () => assert.fail('Mirage responses must not be rewritten or fulfilled by the overlay'),
    abort: async () => assert.fail('Mirage source navigation must not be aborted'),
  });
  s.rewriter.rewrite = () => {
    rewrites++;
    throw new Error('the remote-source rewriter must not run');
  };
  s.on('hit', (entry) => {
    hit = entry;
  });
  await s.route(route(ORIGIN + '/', 'GET', 'document'));
  assert.equal(rewrites, 0);
  assert.equal(fallbacks, 1);
  assert.equal(hit.navigation, true);
  s.api = async (_route, name) => {
    panelPath = name;
  };
  await s.route(route(ORIGIN + '/__paqvilo/api/catalog', 'POST', 'fetch'));
  assert.equal(panelPath, 'catalog');
  assert.equal(fallbacks, 1);
});

test('Mirage Liquid output is not patched a second time by the remote overlay', async (t) => {
  const local = createFixture();
  ownedFixture(t).remove(() => local.cleanup());
  const copy = 'web-pages/home/content-pages/Home.en-US.webpage.copy.html';
  const snippet = 'content-snippets/promo/Promo.en-US.contentsnippet.value.html';
  local.write(copy, '<p id="liquid">{{ snippets[\'Promo\'] }}</p><span id="literal">Old local greeting</span>');
  local.write(snippet, 'Old local greeting');
  local.commit();
  local.write(snippet, 'New local greeting');
  const app = await createSimulator({
    sourceDir: local.dir,
    projectRoot: privateProjectRoot(t),
    initial: {
      version: 1,
      mappings: {},
      tables: {},
      permissions: [],
      settings: { permissionMode: 'permissive' },
      simulator: { mode: 'local', pageMode: 'local', identity: { id: 'person', roles: [] }, endpoints: [], live: {} },
    },
    watch: false,
  });
  ownedFixture(t).add(() => app.close());
  const rendered = await (await fetch(app.url + '/')).text();
  assert.match(rendered, /id="liquid"[^>]*>New local greeting/);
  assert.match(rendered, /id="literal"[^>]*>Old local greeting/);

  const ordinary = new OverlaySession({ origin: app.url, sourceDir: local.dir, site: structuredClone(SITE) });
  const incorrectlyOverlaid = ordinary.rewriter.rewrite(rendered, '/').html;
  assert.match(
    incorrectlyOverlaid,
    /id="literal"[^>]*>New local greeting/,
    'the remote-site markup overlay would rewrite the already-rendered page copy',
  );

  const mirage = new OverlaySession({
    origin: app.url,
    sourceDir: local.dir,
    site: structuredClone(SITE),
    mirage: true,
  });
  mirage.rewriter.rewrite = () => assert.fail('Mirage HTML must not enter the remote-site markup rewriter');
  const page = { url: () => app.url + '/', isClosed: () => false };
  let fallbacks = 0;
  const route = {
    request: () => ({
      url: () => app.url + '/',
      method: () => 'GET',
      resourceType: () => 'document',
      headers: () => ({}),
      isNavigationRequest: () => true,
      frame: () => ({ page: () => page, parentFrame: () => null }),
    }),
    fallback: async () => {
      fallbacks++;
    },
    fulfill: async () => assert.fail('Mirage responses must be passed through'),
    abort: async () => assert.fail('Mirage navigation must remain available'),
  };
  await mirage.route(route);
  assert.equal(fallbacks, 1);
});

// @test-kind contract: HEAD reads no asset bytes and repeated mapped GETs reuse source-map work
test('HEAD reads no asset bytes and repeated mapped GETs reuse source-map work', async (t) => {
  // The served-body cache never trusts a stamp taken within the file's time tick; the fixture was written moments ago.
  settleFileTimes(t);
  const s = new OverlaySession({ origin: ORIGIN, sourceDir: fx.dir, site: SITE, sourceMaps: true });
  const b = fakeBrowser();
  const tab = b.openTab();
  const detach = await interceptOrigin(b.context, ORIGIN, s.route);
  // The body cache reads through a descriptor it opened for the file, so count reads of that descriptor too.
  const app = path.join(fx.dir, 'web-files/app.js'),
    open = fs.openSync,
    close = fs.closeSync,
    read = fs.readFileSync,
    appDescriptors = new Set();
  let reads = 0;
  fs.openSync = function (file, ...args) {
    const fd = open.call(this, file, ...args);
    if (typeof file === 'string' && path.resolve(file) === app) appDescriptors.add(fd);
    return fd;
  };
  // Descriptor numbers are reused after close.
  fs.closeSync = function (fd) {
    appDescriptors.delete(fd);
    return close.call(this, fd);
  };
  fs.readFileSync = function (file, ...args) {
    if (appDescriptors.has(file) || (typeof file === 'string' && path.resolve(file) === app)) reads++;
    return read.call(this, file, ...args);
  };
  try {
    await pause(tab, 'head', `${ORIGIN}/scripts/app.js`, { type: 'Script', method: 'HEAD' });
    assert.equal(reads, 0);
    assert.equal(b.answers('head')[0].responseCode, 200);
    await pause(tab, 'get1', `${ORIGIN}/scripts/app.js`, { type: 'Script' });
    await pause(tab, 'get2', `${ORIGIN}/scripts/app.js`, { type: 'Script' });
    assert.equal(reads, 1);
    assert.equal(b.answers('get1')[0].body, b.answers('get2')[0].body);
  } finally {
    fs.openSync = open;
    fs.closeSync = close;
    fs.readFileSync = read;
    await detach();
  }
});

// @test-kind contract: an external route save does not rebuild the unrelated portal index
test('an external route save does not rebuild the unrelated portal index', () => {
  const dir = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'pp-route-refresh-'));
  try {
    const file = path.join(dir, 'external.js');
    fs.writeFileSync(file, 'original');
    const s = new OverlaySession({
      origin: ORIGIN,
      sourceDir: fx.dir,
      site: { ...SITE, routes: [{ url: '/external.js', file }] },
      sourceMaps: false,
    });
    let reloads = 0;
    s.model.load = () => {
      reloads++;
    };
    s.fileBodies.read(file);
    fs.writeFileSync(file, 'changed');
    s.refresh([file]);
    assert.equal(reloads, 0);
    assert.equal(s.fileBodies.read(file).toString(), 'changed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// @test-kind contract: background HTML history deduplicates polling and bounds retained inline bodies
test('background HTML history deduplicates polling and bounds retained inline bodies', async () => {
  const s = session();
  const page = {};
  const online = 'x'.repeat(1024 * 1024);
  s.rewriter = {
    patches: [{}],
    rewrite: () => ({
      html: 'edited',
      applied: [{ rel: 'snippet', action: 'patched', kind: 'content-snippet' }],
      notes: [],
      matched: [{ rel: 'script', online }],
    }),
  };
  const route = (suffix) => ({
    request: () => ({
      url: () => `${ORIGIN}/fragment/${suffix}`,
      method: () => 'GET',
      resourceType: () => 'fetch',
      frame: () => ({ page: () => page }),
      headers: () => ({}),
    }),
    fetch: async () => ({
      headers: () => ({ 'content-type': 'text/html' }),
      status: () => 200,
      text: async () => 'original',
    }),
    response: async () => ({
      staged: true,
      error: null,
      headers: () => ({ 'content-type': 'text/html' }),
      status: () => 200,
      text: async () => 'original',
    }),
    fulfill: async () => {},
    fallback: async () => {},
    abort: async () => {},
  });
  await s.route(route('same'));
  await s.route(route('same'));
  assert.equal(s.pageHits.get(page).length, 1);
  assert.equal(s.pageHits.get(page)[0].count, 2);
  // 12 distinct 1 MiB responses exceed the retained inline budget (MAX_PAGE_SOURCE_BYTES in lense/session.mjs).
  const retainedBudget = 8 * 1024 * 1024;
  for (let i = 0; i < 12; i++) await s.route(route(i));
  assert.ok(s.pageHitBytes.get(page) <= retainedBudget);
  assert.equal(s.pageHits.get(page).at(-1).url, '/fragment/11');
});

// @test-kind security+contract: only the portal origin is intercepted, in every tab, also in tabs opened later
test('only the portal origin is intercepted, in every tab, also in tabs opened later', async () => {
  const b = fakeBrowser();
  b.openTab();
  await interceptOrigin(b.context, ORIGIN, async () => {});
  const later = b.openTab();
  const attached = sent(later, (method) => method === 'Fetch.enable');
  b.context.emit('page', later.page);
  await attached;
  const enabled = b.sent.filter((s) => s.method === 'Fetch.enable');
  assert.equal(enabled.length, 2);
  assert.deepEqual(enabled[0].patterns, [{ urlPattern: `${ORIGIN}/*` }]);
  // the browser must ask again for a file once its local version comes into play
  assert.equal(b.sent.filter((s) => s.method === 'Network.setCacheDisabled' && s.cacheDisabled === true).length, 2);
});

// @test-kind contract: every paused request is answered: also when the handler ignores it or throws
test('every paused request is answered: also when the handler ignores it or throws', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  let calls = 0;
  await interceptOrigin(b.context, ORIGIN, async () => {
    if (++calls === 2) throw new Error('boom');
  });
  await Promise.all([pause(tab, 'r1', `${ORIGIN}/_api/things`), pause(tab, 'r2', `${ORIGIN}/_api/things`)]);
  assert.deepEqual(
    b.answers('r1').map((a) => a.method),
    ['Fetch.continueRequest'],
  );
  assert.deepEqual(
    b.answers('r2').map((a) => a.method),
    ['Fetch.continueRequest'],
  );
});

// @test-kind contract: a web file is answered from disk and the portal is not asked
test('a web file is answered from disk and the portal is not asked', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, session().route);
  await pause(tab, 'r1', `${ORIGIN}/scripts/app.js`, { type: 'Script' });
  const [answer] = b.answers('r1');
  assert.equal(answer.method, 'Fetch.fulfillRequest');
  assert.equal(answer.responseCode, 200);
  assert.equal(Buffer.from(answer.body, 'base64').toString(), fx.read('web-files/app.js'));
  assert.ok(answer.responseHeaders.some((h) => h.name === 'content-type' && /javascript/.test(h.value)));
  assert.equal(b.fetched.length, 0);
});

// @test-kind contract: a page is fetched online with the request as the browser made it, rewritten, and answered once
test('a page is fetched online with the request as the browser made it, rewritten, and answered once', async (t) => {
  const css = 'web-pages/home/content-pages/Home.en-US.webpage.custom_css.css',
    original = fx.read(css);
  t.after(() => fx.write(css, original));
  fx.write(css, '.hero {\n  color: blue;\n}\n.card {\n  margin: 0;\n}\n.footer {\n  padding: 1px;\n}\n');
  const b = fakeBrowser({
    [`${ORIGIN}/`]: {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-encoding': 'gzip',
        'content-length': '123',
        'set-cookie': 'a=1',
      },
      body: ONLINE_HOME,
    },
  });
  const tab = b.openTab();
  const s = session();
  const hits = [];
  s.on('hit', (h) => hits.push(h));
  await interceptOrigin(b.context, ORIGIN, s.route);
  await pause(tab, 'r1', `${ORIGIN}/`, {
    type: 'Document',
    headers: { Cookie: 'session=x', Accept: 'text/html', Host: 'portal.example.com' },
  });
  // The browser sends the request itself, once and as it made it: its own cookies, no header replaced, no redirect
  // followed on its behalf.
  assert.deepEqual(b.staged, [{ url: `${ORIGIN}/`, requestId: 'r1' }]);
  assert.deepEqual(
    b.sent.filter((entry) => entry.interceptResponse),
    [{ method: 'Fetch.continueRequest', requestId: 'r1', interceptResponse: true }],
  );
  assert.equal(b.fetched.length, 0);
  const answers = b.finalAnswers('r1');
  assert.equal(answers.length, 1);
  const body = Buffer.from(answers[0].body, 'base64').toString();
  assert.match(body, /color: blue;/);
  const names = answers[0].responseHeaders.map((h) => h.name.toLowerCase());
  assert.ok(!names.includes('content-encoding'), 'the body is sent decoded');
  assert.ok(names.includes('set-cookie'));
  assert.equal(
    answers[0].responseHeaders.find((h) => h.name === 'content-length').value,
    String(Buffer.byteLength(body)),
  );
  assert.equal(hits[0].navigation, true);
  assert.equal(hits[0].page, tab.page);
});

// @test-kind contract: a form post carries its body to the portal
test('a form post carries its body to the portal', async () => {
  const b = fakeBrowser({
    [`${ORIGIN}/about-us/`]: { headers: { 'content-type': 'text/html' }, body: '<html><body>saved</body></html>' },
  });
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, session().route);
  await pause(tab, 'r1', `${ORIGIN}/about-us/`, {
    type: 'Document',
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    postData: 'a=1&b=2',
  });
  assert.equal(b.fetched[0].method, 'POST');
  assert.equal(b.fetched[0].timeout, 120_000, 'stalled API work must have a bounded lifetime');
  assert.equal(b.fetched[0].data, 'a=1&b=2');
  assert.equal(b.answers('r1')[0].method, 'Fetch.fulfillRequest');
});

// @test-kind contract: a redirect is handed to the browser as it is
test('a redirect is handed to the browser as it is', async () => {
  const b = fakeBrowser({ [`${ORIGIN}/about-us`]: { status: 301, headers: { location: '/about-us/' } } });
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, session().route);
  await pause(tab, 'r1', `${ORIGIN}/about-us`, { type: 'Document' });
  // The browser holds the portal's own 301 with its Location; it goes on unread and unchanged.
  assert.deepEqual(b.staged, [{ url: `${ORIGIN}/about-us`, requestId: 'r1' }]);
  assert.deepEqual(b.finalAnswers('r1'), [{ method: 'Fetch.continueRequest', requestId: 'r1' }]);
});

// @test-kind security+contract: data requests, posts of data and sign-in pages go to the portal untouched
test('data requests, posts of data and sign-in pages go to the portal untouched', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, session().route);
  await Promise.all([
    pause(tab, 'r1', `${ORIGIN}/_api/things`),
    pause(tab, 'r2', `${ORIGIN}/_api/things`, { method: 'POST', postData: '{}' }),
    pause(tab, 'r3', `${ORIGIN}/en-US/SignIn`, { type: 'Document' }),
  ]);
  for (const id of ['r1', 'r2', 'r3'])
    assert.deepEqual(
      b.answers(id).map((a) => a.method),
      ['Fetch.continueRequest'],
    );
  assert.equal(b.fetched.length, 0);
});

// @test-kind contract: when the portal cannot be reached a page request goes back to the browser
test('when the portal cannot be reached a page request goes back to the browser', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, session().route);
  await pause(tab, 'r1', `${ORIGIN}/gone/`, { type: 'Document' });
  assert.deepEqual(
    b.finalAnswers('r1').map((a) => a.method),
    ['Fetch.continueRequest'],
  );
  assert.equal(b.staged.length, 1, 'the request reaches the portal once at most');
});

// @test-kind contract: the first custom JavaScript file of a page is picked up when it is created
test('the first custom JavaScript file of a page is picked up when it is created', (t) => {
  const s = session();
  const rel = 'web-pages/scripts/content-pages/Scripts.en-US.webpage.custom_javascript.js';
  t.after(() => fs.rmSync(fx.file(rel), { force: true }));
  const page = '<html><head></head><body><p>scripts</p></body></html>';
  assert.equal(s.rewriter.rewrite(page, '/scripts/').applied.length, 0);
  fx.write(rel, 'console.log("first script of this page");\n');
  s.refresh([fx.file(rel)]);
  const result = s.rewriter.rewrite(page, '/scripts/');
  assert.deepEqual(
    result.applied.map((a) => `${a.action} ${a.rel}`),
    [`injected (not online yet) ${rel}`],
  );
  assert.match(result.html, /first script of this page/);
  fs.rmSync(fx.file(rel));
  s.refresh([fx.file(rel)]);
  assert.equal(s.rewriter.rewrite(page, '/scripts/').applied.length, 0);
});

// @test-kind contract: a tab that loaded its page before interception was on is loaded once more
test('a tab that loaded its page before interception was on is loaded once more', async () => {
  const b = fakeBrowser();
  const early = b.openTab(`${ORIGIN}/about-us/`);
  await interceptOrigin(b.context, ORIGIN, async () => {});
  assert.equal(early.page.reloads, 1);
  // a tab whose page did go through interception is left alone
  const normal = b.openTab(`${ORIGIN}/`);
  const repaired = sent(normal, (method) => method === 'Runtime.callFunctionOn');
  b.context.emit('page', normal.page);
  await repaired;
  await pause(normal, 'r1', `${ORIGIN}/`, { type: 'Document' });
  // A repair starts by reading the frame tree in the same turn as the DOMContentLoaded event.
  const inspections = () => b.sent.filter((s) => s.method === 'Page.getFrameTree').length;
  let before = inspections();
  normal.page.emit('domcontentloaded');
  assert.equal(inspections(), before, 'a document seen by interception starts no repair');
  assert.equal(normal.page.reloads, 1, 'it had the portal address before interception was on');
  const fresh = b.openTab('about:blank');
  const attached = sent(fresh, (method) => method === 'Fetch.enable');
  b.context.emit('page', fresh.page);
  await attached;
  await pause(fresh, 'r2', `${ORIGIN}/`, { type: 'Document' });
  before = inspections();
  fresh.page.emit('domcontentloaded');
  assert.equal(inspections(), before);
  assert.equal(fresh.page.reloads, 0);
});

// @test-kind security+contract: a failed rewrite preserves a completed form POST response without resubmitting
test('a failed rewrite preserves a completed form POST response without resubmitting', async () => {
  const original = '<html><body>saved exactly once</body></html>';
  const b = fakeBrowser({ [`${ORIGIN}/save/`]: { headers: { 'content-type': 'text/html' }, body: original } });
  const tab = b.openTab();
  const s = session();
  s.rewriter.rewrite = () => {
    throw new Error('invalid local markup');
  };
  const faults = [];
  s.on('fault', (err) => faults.push(err.message));
  await interceptOrigin(b.context, ORIGIN, s.route);
  await pause(tab, 'save', `${ORIGIN}/save/`, {
    type: 'Document',
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    postData: 'save=1',
  });
  assert.equal(b.fetched.length, 1);
  assert.deepEqual(
    b.answers('save').map((a) => a.method),
    ['Fetch.fulfillRequest'],
  );
  assert.equal(Buffer.from(b.answers('save')[0].body, 'base64').toString(), original);
  assert.deepEqual(faults, ['invalid local markup']);
});

// @test-kind security+contract: a form request that fails or times out is aborted without browser resubmission
test('a form request that fails or times out is aborted without browser resubmission', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  await interceptOrigin(b.context, ORIGIN, session().route);
  await pause(tab, 'timeout', `${ORIGIN}/save/`, {
    type: 'Document',
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    postData: 'save=1',
  });
  assert.equal(b.fetched.length, 1);
  assert.equal(b.fetched[0].timeout, 120_000);
  assert.deepEqual(
    b.answers('timeout').map((a) => a.method),
    ['Fetch.failRequest'],
  );
});

// @test-kind security+contract: an internal API fault is aborted and never forwarded to the portal
test('an internal API fault is aborted and never forwarded to the portal', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  const s = session();
  s.api = () => {
    throw new Error('panel failed');
  };
  await interceptOrigin(b.context, ORIGIN, s.route);
  await pause(tab, 'api-fault', `${ORIGIN}/__paqvilo/api/open`, { type: 'Fetch', method: 'POST', postData: '{}' });
  assert.deepEqual(
    b.answers('api-fault').map((a) => a.method),
    ['Fetch.failRequest'],
  );
  assert.equal(b.fetched.length, 0);
});

// @test-kind security+contract: authentication endpoints stay online even if an explicit local route matches them
test('authentication endpoints stay online even if an explicit local route matches them', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  const s = new OverlaySession({
    origin: ORIGIN,
    sourceDir: fx.dir,
    site: { ...SITE, routes: [{ url: '/**', file: 'web-files/app.js' }] },
  });
  await interceptOrigin(b.context, ORIGIN, s.route);
  await Promise.all(
    [
      ['signin', '/en-US/signin'],
      ['account', '/account'],
      ['auth', '/.auth/login'],
    ].map(([id, url]) => pause(tab, id, `${ORIGIN}${url}`, { type: 'Document' })),
  );
  for (const id of ['signin', 'account', 'auth'])
    assert.deepEqual(
      b.answers(id).map((a) => a.method),
      ['Fetch.continueRequest'],
    );
});

// @test-kind contract: a web file payload created after its metadata is picked up on save
test('a web file payload created after its metadata is picked up on save', () => {
  const metadata = 'web-files/late.css.webfile.yml';
  const payload = 'web-files/late.css';
  fx.write(metadata, `adx_partialurl: late.css\nfilename: late.css\nadx_parentpageid: ${HOME_ID}\n`);
  try {
    const s = session();
    assert.equal(s.resolver.resolve('/late.css'), null);
    fx.write(payload, '.late { color: green; }');
    s.refresh([fx.file(payload)]);
    assert.equal(s.resolver.resolve('/late.css')?.file, fx.file(payload));
  } finally {
    fs.rmSync(fx.file(metadata), { force: true });
    fs.rmSync(fx.file(payload), { force: true });
  }
});

// @test-kind contract: repeated file requests retain a count without growing per-tab history
test('repeated file requests retain a count without growing per-tab history', async () => {
  const b = fakeBrowser();
  const tab = b.openTab();
  const s = session();
  await interceptOrigin(b.context, ORIGIN, s.route);
  const answered = [];
  for (let n = 0; n < 50; n++) answered.push(pause(tab, `repeat-${n}`, `${ORIGIN}/scripts/app.js`, { type: 'Script' }));
  await Promise.all(answered);
  const hits = s.pageHits.get(tab.page);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].count, 50);
});

// @test-kind contract: committing a local edit removes its changed-scope override without another source save
test('committing a local edit removes its changed-scope override without another source save', async (t) => {
  // The watchers keep the process alive, so a missed refresh must fail instead of hanging the
  // unit lane, which has no --test-timeout. A refresh normally lands within one Git poll and flush.
  const REFRESH_DEADLINE_MS = 120_000;
  const local = createFixture();
  t.after(() => local.cleanup());
  const site = structuredClone(SITE);
  site.scope = 'changed';
  local.write('web-files/app.js', 'console.log("committed edit");\n');
  const s = new OverlaySession({ origin: ORIGIN, sourceDir: local.dir, site });
  assert.equal(s.resolver.resolve('/scripts/app.js')?.file, local.file('web-files/app.js'));
  const b = fakeBrowser();
  const tab = b.openTab(`${ORIGIN}/`);
  const watcher = watchSources(s, b.context, { baselinePollMs: 50, log: () => {} });
  let timer;
  try {
    await watcher.ready;
    const changed = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('committed baseline was not refreshed')), REFRESH_DEADLINE_MS);
      s.on('refreshed', (event) => {
        if (event.baselineChanged) resolve(event);
      });
    });
    local.commit();
    const event = await changed;
    assert.equal(s.resolver.resolve('/scripts/app.js'), null);
    // The baseline refresh itself reloaded the open tab. A file-system event from the real watchers can start a
    // separate refresh with its own reload, so the tab's total reload count is not this refresh's result.
    assert.equal(event.pageResults.get(tab.page)?.how, 'reload');
    assert.ok(tab.page.reloads >= 1);
  } finally {
    clearTimeout(timer);
    await watcher.close();
  }
});

// @test-kind contract: startup reconciles markup and URL metadata saved during async source prefetch
test('startup reconciles markup and URL metadata saved during async source prefetch', async (t) => {
  const local = createFixture();
  t.after(() => local.cleanup());
  const open = fs.promises.open;
  let edited = false;
  t.mock.method(fs.promises, 'open', async function (file, ...args) {
    const handle = await open.call(this, file, ...args),
      read = handle.read.bind(handle);
    handle.read = async (...input) => {
      const result = await read(...input);
      if (!edited && String(file).endsWith('.webpage.custom_css.css')) {
        edited = true;
        local.write(
          'content-snippets/footer-text/Footer-Text.en-US.contentsnippet.value.html',
          'All rights reserved by the local team.',
        );
        const metadata = 'web-pages/scripts/Scripts.webpage.yml';
        local.write(
          metadata,
          local.read(metadata).replace('adx_partialurl: scripts', 'adx_partialurl: updated-scripts'),
        );
      }
      return result;
    };
    return handle;
  });
  const s = await OverlaySession.create({ origin: ORIGIN, sourceDir: local.dir, site: SITE });
  assert.equal(edited, true);
  assert.match(s.rewriter.rewrite(ONLINE_HOME, '/').html, /All rights reserved by the local team\./);
  assert.equal(s.resolver.resolve('/scripts/app.js'), null);
  assert.equal(s.resolver.resolve('/updated-scripts/app.js')?.file, local.file('web-files/app.js'));
});

// @test-kind contract: a session whose HEAD Git does not answer starts with HEAD unknown and its baseline intact
test('a session starts with HEAD unknown when Git does not answer the HEAD read', async (t) => {
  const local = createFixture();
  t.after(() => local.cleanup());
  const original = childProcess.execFile;
  // Only the HEAD read (rev-parse HEAD --abbrev-ref HEAD) gets no answer; the baseline reads run the real Git.
  const replaced = t.mock.method(childProcess, 'execFile', function (file, args, options, callback) {
    if (!args.includes('--abbrev-ref')) return original.call(this, file, args, options, callback);
    queueMicrotask(() => callback(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', code: null })));
    return new EventEmitter();
  });
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  const s = await OverlaySession.create({ origin: ORIGIN, sourceDir: local.dir, site: SITE });
  assert.equal(s.head, null);
  assert.equal(s.baseline.available, true, 'the baseline was answered and stays usable');
  assert.equal(replaced.mock.calls.filter((call) => call.arguments[1].includes('--abbrev-ref')).length, 1);
});

// @test-kind contract: a baseline discovered during an unrelated save rebuilds every markup patch
test('a baseline discovered during an unrelated save rebuilds every markup patch', async (t) => {
  const local = createFixture();
  t.after(() => local.cleanup());
  const snippet = 'content-snippets/footer-text/Footer-Text.en-US.contentsnippet.value.html';
  const asset = 'web-files/app.js';
  local.write(snippet, 'All rights reserved by the local team.');
  const s = new OverlaySession({ origin: ORIGIN, sourceDir: local.dir, site: SITE });
  assert.equal(s.rewriter.patches.length, 1);
  local.commit();
  local.write(asset, 'console.log("saved after commit");');
  assert.equal(s.refresh([local.file(asset)]).baselineChanged, true);
  assert.equal(s.rewriter.patches.length, 0);

  local.write(snippet, 'All rights reserved by the newer local team.');
  s.refresh([local.file(snippet)]);
  assert.equal(s.rewriter.patches.length, 1);
  local.commit();
  assert.equal(await s.baseline.checkForUpdate(), true);
  // The poll has already updated baseline.commit, so comparing before/after this save is insufficient.
  assert.equal(s.refresh([local.file(asset)]).baselineChanged, true);
  assert.equal(s.rewriter.patches.length, 0);
});

// @test-kind contract: web-only saves prepare bytes without synchronous Git and publish tracking asynchronously
test('web-only saves prepare bytes without synchronous Git and publish tracking asynchronously', async (t) => {
  const local = createFixture();
  t.after(() => local.cleanup());
  const s = new OverlaySession({ origin: ORIGIN, sourceDir: local.dir, site: SITE });
  const file = local.file('web-files/app.js');
  const tracked = s.changedFiles;
  s.fileBodies.read(file);
  local.write('web-files/app.js', 'console.log("fresh local asset");');
  const scan = t.mock.method(s.baseline, 'changedFiles', () =>
    assert.fail('preparing bytes must not run synchronous Git'),
  );
  const result = s.refresh([file], { deferChangeTracking: true });
  assert.equal(result.changeTrackingDeferred, true);
  assert.equal(scan.mock.callCount(), 0);
  assert.equal(s.fileBodies.read(file).toString(), 'console.log("fresh local asset");');
  assert.equal(tracked.has(file), false);
  assert.equal((await s.refreshChangeTracking([file])).baselineChanged, false);
  assert.equal(s.changedFiles, tracked, 'panel and rewriter retain the shared snapshot object');
  assert.equal(tracked.has(file), true);
});

// @test-kind contract: a watched web-only save invalidates inspection once and serves fresh bytes before Git tracking
test('a deferred watched save classifies one batch and invalidates its source inspector once', async (t) => {
  const local = createFixture();
  t.after(() => local.cleanup());
  const s = new OverlaySession({ origin: ORIGIN, sourceDir: local.dir, site: SITE });
  const file = local.file('web-files/app.js');
  s.fileBodies.read(file);
  local.write('web-files/app.js', 'console.log("saved");');
  const classify = t.mock.method(s, 'classifyChanges');
  s.ownInspector = { invalidate: t.mock.fn() };
  const sync = t.mock.method(s.baseline, 'changedFiles');
  const asyncScan = t.mock.method(s.baseline, 'changedFilesAsync');
  const result = await s.refreshAsync([file, local.file('notes.txt')], { deferChangeTracking: true });
  assert.deepEqual(result, { files: [file], changeTrackingDeferred: true, baselineChanged: false });
  assert.equal(s.fileBodies.read(file).toString(), 'console.log("saved");');
  assert.equal(sync.mock.callCount() + asyncScan.mock.callCount(), 0);
  assert.equal(classify.mock.callCount(), 1);
  assert.equal(s.ownInspector.invalidate.mock.callCount(), 1);
});

// @test-kind contract: watch readiness reconciles edits made after session creation before first navigation
test('watch readiness reconciles edits made after session creation before first navigation', async (t) => {
  const local = createFixture();
  t.after(() => local.cleanup());
  const s = await OverlaySession.create({ origin: ORIGIN, sourceDir: local.dir, site: SITE });
  local.write(
    'content-snippets/footer-text/Footer-Text.en-US.contentsnippet.value.html',
    'All rights reserved by the watcher team.',
  );
  const watcher = watchSources(s, { pages: () => [] }, { log: () => {} });
  try {
    await watcher.ready;
    assert.match(s.rewriter.rewrite(ONLINE_HOME, '/').html, /All rights reserved by the watcher team\./);
  } finally {
    await watcher.close();
  }
});
