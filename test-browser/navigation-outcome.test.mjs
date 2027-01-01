// @test-kind contract: a navigation that opens no document leaves the panel's records of the open page alone, designed by Paqvilo and exercised in a real browser on invented loopback portals
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createFixture, ONLINE_HOME } from '../test/fixture.mjs';
import { overlayPanel } from './helpers/overlay-panel.mjs';
import { listenOwnedServer } from './helpers/owned-server.mjs';

const CHANGED = 'web-files/app.js';
const HTML = { 'content-type': 'text/html; charset=utf-8' };
const PDF = { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="invented.pdf"' };

function portal(external) {
  const held = new Map();
  const stopping = Promise.withResolvers();
  const answers = {
    '/file': (response) => response.writeHead(200, PDF).end('%PDF'),
    '/saved': (response) => response.writeHead(200, HTML).end('<!doctype html><title>Saved</title>'),
    '/moved': (response) => response.writeHead(302, { location: '/file' }).end(),
    '/elsewhere': (response) => response.writeHead(302, { location: `${external()}/file` }).end(),
    '/archive': (response) => response.writeHead(200, { 'content-type': 'application/zip' }).end('PK'),
    '/nothing': (response) => response.writeHead(204).end(),
    '/missing': (response) => response.writeHead(404, HTML).end('<!doctype html><title>Not here</title>'),
    '/next': (response) => response.writeHead(200, HTML).end('<!doctype html><title>Next</title>'),
    '/failing': (response) => response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{}}'),
  };
  const server = http.createServer((request, response) => {
    request.resume();
    const { pathname } = new URL(request.url, 'http://portal');
    if (pathname === '/stop-ready') return void stopping.promise.then(() => response.end('ready'));
    if (pathname === '/slow-stopped') stopping.resolve();
    if (pathname.startsWith('/slow')) return held.set(pathname, response);
    if (answers[pathname]) return answers[pathname](response);
    if (pathname.endsWith('.ico')) return response.writeHead(404).end();
    response
      .writeHead(200, HTML)
      .end(
        ONLINE_HOME.replace(
          '</body>',
          `<script>throw new Error('early')</script><form method="post" action="/file"><button id="send">Send</button></form><a id="save" href="/saved" download>Save</a></body>`,
        ),
      );
  });
  return { server, held };
}

/** Polls until `done` holds; a test that ran out of time ends its polling with it. */
async function until(t, done) {
  while (!done()) {
    t.signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function opened(t, options = {}) {
  let away = '';
  const external = http.createServer((_request, response) => response.writeHead(200, PDF).end('%PDF'));
  const { server, held } = portal(() => away);
  const started = await overlayPanel(
    t,
    createFixture(),
    async () => {
      away = await listenOwnedServer(t, external);
      return listenOwnedServer(t, server);
    },
    { allow: () => [away], ...options },
  );
  const { origin, page, panel, session } = started;
  const state = () => {
    const { insync, problems, pending, inspection } = panel.stateFor(page);
    return {
      insync: (insync ?? []).map((row) => row.rel),
      problems: problems.map((row) => [row.text, row.count]),
      pending,
      path: inspection?.path,
      recorded: session.pageHits.get(page)?.length ?? 0,
    };
  };
  const inspected = (path) =>
    until(t, () => {
      const inspection = panel.stateFor(page).inspection;
      return inspection?.path === path && !inspection?.loading;
    });
  const open = async () => {
    await page.goto(`${origin}/`);
    await inspected(options.session?.mirage ? undefined : '/');
    // A saved file that no reload brought into the page yet.
    const files = [session.model.webFiles.find((file) => session.rel(file.file) === CHANGED).file];
    session.emit('refreshed', { files, how: 'none', pageResults: new Map([[page, { how: 'none', files }]]) });
    await inspected(options.session?.mirage ? undefined : '/');
  };
  return { ...started, held, away, state, inspected, open };
}

const go = (page, address) => page.evaluate((target) => void setTimeout(() => (location.href = target)), address);

test('a download, an empty answer and a stopped navigation keep what the panel knows of the open page', async (t) => {
  const { origin, page, session, state, inspected, open, held } = await opened(t);
  await open();
  const before = state();
  assert.ok(before.insync.length && before.recorded, 'the page has recognised sources');
  assert.ok(before.problems.some(([text]) => text === 'early'));
  assert.deepEqual(before.pending, [CHANGED]);
  const requests = () => session.requestSummary(page).items.map((item) => new URL(item.url, origin).pathname);
  assert.ok(requests().includes('/'));
  for (const path of ['/file', '/moved', '/elsewhere', '/archive', '/nothing']) {
    const cancelled = once(session, 'navigation-cancelled');
    await go(page, path);
    assert.equal((await cancelled)[0].page, page);
    await inspected('/');
    assert.deepEqual(state(), before, path);
    assert.ok(requests().includes('/') && requests().includes(path), 'the ledger goes on with the open page');
  }
  // A link with the `download` attribute: the browser saves the answer and starts no navigation at all.
  const [saved] = await Promise.all([page.waitForEvent('download'), page.click('#save')]);
  assert.equal(await saved.failure(), null);
  assert.deepEqual(state(), before, 'a link with the download attribute');
  assert.ok(requests().includes('/') && requests().includes('/saved'));

  const posted = once(session, 'navigation-cancelled');
  await page.click('#send');
  await posted;
  await inspected('/');
  assert.deepEqual(state(), before, 'a form post answered with a file');

  // The page gives a navigation up before the portal answers it: the late answer opens no document either.
  const [gaveUp] = await Promise.all([
    page.waitForEvent('requestfailed', { predicate: (request) => request.url().endsWith('/slow-stopped') }),
    page.evaluate(() => {
      // Stop only after the portal has received the document request, even on a loaded host.
      setTimeout(() => {
        void fetch('/stop-ready').then(() => window.stop());
        location.href = '/slow-stopped';
      });
    }),
  ]);
  assert.equal(gaveUp.failure().errorText, 'net::ERR_ABORTED');
  await until(t, () => held.has('/slow-stopped'));
  held.get('/slow-stopped').writeHead(200, HTML).end('<!doctype html><title>Too late</title>');
  await until(t, () => requests().includes('/slow-stopped'));
  assert.deepEqual(state(), before, 'a stopped navigation');
});

test('a page that opens, an error page included, starts its own records', async (t) => {
  const { page, origin, session, state, inspected, open } = await opened(t);
  for (const path of ['/missing', '/next']) {
    await open();
    assert.ok(state().problems.length);
    const committed = once(session, 'navigation-committed');
    await go(page, path);
    await page.waitForURL(origin + path);
    await committed;
    await inspected(path);
    const { insync, problems, pending, recorded } = state();
    assert.deepEqual({ insync, pending, recorded }, { insync: [], pending: [], recorded: 0 });
    // A document answered with an error is an issue of its own page.
    assert.deepEqual(problems, path === '/missing' ? [['GET /missing', 1]] : []);
    assert.deepEqual(
      session
        .requestSummary(page)
        .items.map((item) => new URL(item.url, origin).pathname)
        .filter((item) => item === '/'),
      [],
    );
  }
});

test('in front of Mirage, where a navigation is recorded before its answer, what happens meanwhile stays with the page', async (t) => {
  const { page, session, panel, state, open, held } = await opened(t, { session: { mirage: true } });
  await open();
  const before = state();
  assert.deepEqual(before.pending, [CHANGED]);
  const recorded = once(session, 'hit');
  // Playwright answers no evaluation while the page waits for a document, so the page's own script goes on by itself:
  // a request that fails, and a route change, which is no new document.
  await page.evaluate(() => {
    setTimeout(() => {
      location.href = '/slow-file';
      setTimeout(() => {
        history.pushState(null, '', '/?step=2');
        void fetch('/failing');
      }, 200);
    });
  });
  assert.equal((await recorded)[0].uncommitted, true);
  assert.deepEqual(state().problems, [], 'the page may be replaced at any moment');
  const failed = () => panel.stateFor(page).problems.some((row) => row.text === 'GET /failing');
  await until(t, failed);
  assert.equal(new URL(page.url()).search, '?step=2');
  const cancelled = once(session, 'navigation-cancelled');
  await until(t, () => held.has('/slow-file'));
  held.get('/slow-file').writeHead(200, PDF).end('%PDF');
  await cancelled;
  assert.ok(failed(), 'an error of the open page during the navigation is not lost');
  assert.deepEqual(state().problems.slice(0, before.problems.length), before.problems);
  assert.deepEqual(state().pending, before.pending);
  const summary = session.requestSummary(page);
  assert.equal(summary.items.find((item) => item.url.includes('/failing')).status, 500);
});
