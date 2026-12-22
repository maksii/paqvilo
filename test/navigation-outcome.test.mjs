// @test-kind contract: how Lense reads the end of a navigation from the DevTools protocol and which document its records then describe, designed by Paqvilo and exercised with an invented portal
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { trackNavigations } from '../lense/navigation.mjs';
import { OverlaySession } from '../lense/session.mjs';
import { interceptOrigin } from '../lense/intercept.mjs';
import { createFixture, SITE, ONLINE_HOME } from './fixture.mjs';
import { fakeBrowser } from './fake-browser.mjs';

const ORIGIN = 'https://portal.example.com';

test('a navigation ends once: committed with its loader, cancelled only when the browser gives it up', () => {
  const cdp = new EventEmitter();
  const tracker = trackNavigations(cdp);
  const ended = [];
  const watch = (id) => tracker.of(id).onEnd((state) => ended.push([id, state]));
  for (const id of ['page', 'file', 'broken']) watch(id);
  assert.equal(tracker.of('file'), tracker.of('file'), 'a redirected request belongs to the same navigation');
  assert.equal(tracker.of(undefined), undefined);
  cdp.emit('Page.frameNavigated', { frame: { id: 'inner', parentId: 'main', loaderId: 'page' } });
  cdp.emit('Network.loadingFailed', { requestId: 'broken', errorText: 'net::ERR_CONNECTION_RESET' });
  assert.deepEqual(ended, [], 'a frame of the page and a failed load decide nothing');
  cdp.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'page' } });
  cdp.emit('Network.loadingFailed', { requestId: 'page', errorText: 'net::ERR_ABORTED' });
  cdp.emit('Network.loadingFailed', { requestId: 'file', errorText: 'net::ERR_ABORTED' });
  cdp.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'broken', url: 'chrome-error://chromewebdata/' } });
  assert.deepEqual(ended, [
    ['page', 'committed'],
    ['file', 'cancelled'],
    ['broken', 'committed'],
  ]);
  tracker.dispose();
  assert.equal(cdp.listenerCount('Page.frameNavigated') + cdp.listenerCount('Network.loadingFailed'), 0);
});

test('a navigation that replaces another one brings back the page both were started from', async (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());
  const session = new OverlaySession({
    origin: ORIGIN,
    sourceDir: fx.dir,
    site: structuredClone(SITE),
    sourceMaps: false,
  });
  const html = { headers: { 'content-type': 'text/html' } };
  const browser = fakeBrowser({
    [`${ORIGIN}/`]: { ...html, body: ONLINE_HOME },
    [`${ORIGIN}/first`]: { ...html, body: '<!doctype html><title>First</title>' },
    [`${ORIGIN}/second`]: { ...html, body: '<!doctype html><title>Second</title>' },
  });
  const { page, cdp } = browser.openTab(`${ORIGIN}/`);
  t.after(await interceptOrigin(browser.context, ORIGIN, session.route));
  const ends = [];
  for (const state of ['committed', 'cancelled'])
    session.on(`navigation-${state}`, (event) => ends.push([state, event.page === page]));
  const ask = async (path, type, networkId) => {
    const answered = new Promise((resolve) => session.once('hit', resolve));
    const request = { url: ORIGIN + path, method: 'GET', headers: {} };
    cdp.emit('Fetch.requestPaused', { requestId: path, networkId, frameId: 'main', resourceType: type, request });
    return answered;
  };
  const cancel = (requestId) => cdp.emit('Network.loadingFailed', { requestId, errorText: 'net::ERR_ABORTED' });
  const commit = (loaderId) => cdp.emit('Page.frameNavigated', { frame: { id: 'main', loaderId } });
  const recorded = () => session.pageHits.get(page).map((hit) => hit.url);

  await ask('/', 'Document', 'home');
  commit('home');
  assert.deepEqual(recorded(), ['/']);
  await ask('/first', 'Document', 'first');
  await ask('/scripts/app.js', 'Script', 'script');
  const hit = await ask('/second', 'Document', 'second');
  assert.equal(hit.uncommitted, true);
  assert.deepEqual(recorded(), []);
  cancel('first');
  assert.deepEqual(recorded(), [], 'the navigation that replaced it is still open');
  cancel('second');
  assert.deepEqual(recorded(), ['/', '/scripts/app.js'], 'with what the page itself asked for meanwhile');
  const requested = session.requestSummary(page).items.map((item) => new URL(item.url, ORIGIN).pathname);
  assert.deepEqual(requested, ['/', '/first', '/scripts/app.js', '/second']);

  await ask('/first', 'Document', 'again');
  commit('again');
  cancel('again');
  assert.deepEqual(recorded(), [], 'a document that opened and was stopped while it loaded stays');
  assert.deepEqual(ends, [
    ['committed', true],
    ['cancelled', true],
    ['committed', true],
  ]);
});
