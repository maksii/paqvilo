// @test-kind contract: edited form sources reach the overlay through the real watcher and recover after a failed edit.
import { makeTemporaryDirectorySync, ownedFixture } from '../mirage/testing/owned-fixture.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { interceptOrigin } from '../lense/intercept.mjs';
import { attachSession } from '../lense/browser.mjs';
import { OverlaySession } from '../lense/session.mjs';
import { watchSources } from '../lense/dev-source-watch.mjs';
import { editSource } from '../lense/source-edit.mjs';
import { componentContent } from '../lense/portal-model.mjs';
import { createFixture, SITE } from '../test/fixture.mjs';
import { syntheticEvidencePath } from '../scripts/collect-evidence.mjs';

// Round evidence the CI collector publishes; each run writes its own files.
const evidence = (name) =>
  syntheticEvidencePath(fileURLToPath(new URL('../.paqvilo/', import.meta.url)), 'extended-round', name);
const channel = process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium');
const xmlEscape = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const component = (id, type, content) =>
  `<powerpagecomponent powerpagecomponentid="${id}"><content>${xmlEscape(JSON.stringify(content))}</content><name>Fixture ${id}</name><powerpagecomponenttype>${type}</powerpagecomponenttype></powerpagecomponent>`;

async function localBrowser(t, handler) {
  const server = http.createServer((request, response) => {
    if (!request.url.startsWith('/')) return response.writeHead(403).end();
    Promise.resolve(handler(request, response)).catch((error) => response.writeHead(500).end(error.message));
  });
  server.on('connect', (_request, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  let browser;
  ownedFixture(t).add(async () => {
    await browser?.close();
  });
  ownedFixture(t).add(async () => {
    server.closeAllConnections();
  });
  ownedFixture(t).add(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    channel: channel === 'chromium' ? undefined : channel,
    headless: true,
    proxy: { server: origin, bypass: '127.0.0.1,localhost' },
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    ],
  });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  return { context, page, origin };
}

test('interception preserves multipart file uploads, empty files and Unicode form values exactly once', async (t) => {
  const received = [];
  const { context, page, origin } = await localBrowser(t, async (request, response) => {
    if (request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      received.push({ headers: request.headers, bytes: Buffer.concat(chunks) });
    }
    response
      .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(
        '<form action="/upload" method="post" enctype="multipart/form-data"><input type="file" name="uploads" multiple><textarea name="notes"></textarea><button>Upload fixture</button></form>',
      );
  });
  const detach = await interceptOrigin(context, origin, async (route) => {
    if (route.request().method() === 'POST') return route.fulfill({ response: await route.fetch() });
    return route.fallback();
  });
  t.after(detach);
  await page.goto(origin, { waitUntil: 'load' });
  const binary = Buffer.from(Array.from({ length: 24_000 }, (_, index) => index % 256));
  await page.locator('input[type=file]').setInputFiles([
    { name: 'fixture.bin', mimeType: 'application/octet-stream', buffer: binary },
    { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
  ]);
  const notes = 'Synthetic résumé: λ & + = 🌍';
  await page.locator('textarea').fill(notes);
  await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.locator('button').click()]);
  assert.equal(received.length, 1, 'a file submission is never replayed');
  assert.match(received[0].headers['content-type'], /^multipart\/form-data; boundary=/);
  assert.ok(received[0].bytes.includes(binary), 'all file bytes, including NUL and non-UTF8 data, arrive intact');
  assert.ok(received[0].bytes.includes(Buffer.from('filename="empty.txt"')));
  assert.ok(received[0].bytes.includes(Buffer.from(notes)));
  fs.writeFileSync(
    evidence('multipart.json'),
    JSON.stringify(
      {
        submissions: received.length,
        binaryBytes: binary.length,
        bodyBytes: received[0].bytes.length,
        emptyFile: true,
        unicodeText: true,
      },
      null,
      2,
    ),
  );
});

for (const layout of ['classic', 'enhanced'])
  test(`${layout} form sources edit and recover through the real watcher`, async (t) => {
    const fx = createFixture();
    const work = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'pp-form-workflows-'));
    const sourceDir = layout === 'enhanced' ? fx.file('enhanced-source') : fx.dir;
    let watcher;
    let detach;
    ownedFixture(t).add(async () => {
      await watcher?.close();
    });
    ownedFixture(t).add(async () => {
      await detach?.();
    });
    ownedFixture(t).remove(async () => {
      fx.cleanup();
    });
    ownedFixture(t).remove(async () => {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    });
    const source = (kind, id, rel) => ({
      kind,
      id,
      rel,
      file: path.join(sourceDir, rel),
      code: `document.getElementById("${id}").textContent = "${id} baseline";\nwindow.fixtureExecutions = window.fixtureExecutions || {};\nwindow.fixtureExecutions["${id}"] = (window.fixtureExecutions["${id}"] || 0) + 1;\n`,
    });
    let sources;
    if (layout === 'classic') {
      sources = [
        source('basic-form-js', 'basic', 'basic-forms/contact/Contact.basicform.custom_javascript.js'),
        source(
          'advanced-form-step-js',
          'advanced',
          'advanced-forms/application/steps/details/Details.advancedformstep.custom_javascript.js',
        ),
        source('list-js', 'list', 'lists/records/Records.list.custom_javascript.js'),
      ];
      for (const item of sources) fx.write(item.rel, item.code);
    } else {
      const form = source('basic-form-js', 'basic', 'powerpagecomponents/form/powerpagecomponent.xml');
      form.field = 'customjavascript';
      form.rel += '#customjavascript';
      fx.write(
        'enhanced-source/powerpagecomponents/home/powerpagecomponent.xml',
        component('home', 2, {
          isroot: true,
          partialurl: '/',
          entityform: 'form',
          customjavascript: 'window.fixturePage = "baseline";',
          customcss: '#basic { color: rgb(10, 20, 30); }',
        }),
      );
      fs.mkdirSync(path.dirname(form.file), { recursive: true });
      fs.writeFileSync(
        form.file,
        component('form', 15, {
          customjavascript: form.code,
          entityname: 'fixture_only',
          settings: { preserved: true },
        }),
      );
      sources = [form];
    }
    fx.commit();
    const methods = [];
    const html = `<!doctype html><html><head><title>${layout} forms fixture</title><style>#basic { color: rgb(10, 20, 30); }</style></head><body><h1>Synthetic ${layout} workflow</h1>${sources.map((item) => `<p id="${item.id}"></p><script>${item.code}</script>`).join('')}<script>window.fixturePage = "baseline";</script></body></html>`;
    const { context, page, origin } = await localBrowser(t, (request, response) => {
      methods.push(request.method);
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
    });
    const session = await OverlaySession.create({
      sourceDir,
      origin,
      site: { ...structuredClone(SITE), scope: 'changed' },
      sourceMaps: true,
      siteName: layout,
      envName: 'loopback',
      stateDir: work,
      browser: {},
    });
    assert.equal(session.model.format, layout);
    const faults = [];
    const pageErrors = [];
    session.on('fault', (error) => faults.push(error.message));
    page.on('pageerror', (error) => pageErrors.push(error.message));
    detach = await attachSession(context, session);
    const watcherLogs = [];
    let completed = false;
    t.after(() => {
      if (!completed) console.error({ layout, faults, pageErrors, watcherLogs, changed: [...session.changedFiles] });
    });
    let documentHit;
    session.on('hit', (hit) => {
      if (hit.page === page && hit.navigation) {
        documentHit = hit;
        watcherLogs.push(['document', hit.sources, hit.notes]);
      }
    });
    watcher = watchSources(session, context, { log: (line) => watcherLogs.push(line) });
    watcher.on('raw', (event, name) => watcherLogs.push(['raw', event, name]));
    watcher.on('all', (event, file) => watcherLogs.push([event, session.rel(file)]));
    await watcher.ready;
    await page.goto(origin, { waitUntil: 'load' });
    for (const item of sources)
      assert.ok(
        documentHit?.matched?.some(({ rel }) => rel === item.rel),
        'the initial document matched ' + item.rel,
      );
    const observations = [];
    const save = async (file, change) => {
      watcherLogs.push(['save', session.rel(file)]);
      const previous = documentHit;
      const loaded = once(page, 'load');
      const refreshed = once(session, 'refreshed');
      change();
      const [event] = await refreshed;
      assert.ok(event.files.includes(path.resolve(file)), 'the watcher observed the edited physical source');
      assert.equal(event.pageResults.get(page)?.how, 'reload', 'the edited document committed on the fixture tab');
      await loaded;
      assert.notEqual(documentHit, previous, 'the overlay intercepted the new document');
      watcherLogs.push(['loaded', session.rel(file)]);
    };
    for (const item of sources) {
      await save(item.file, () => editSource(item, (text) => text.replace(`${item.id} baseline`, `${item.id} edited`)));
      // These inline scripts run synchronously. A later navigation must not rescue a stale document.
      try {
        assert.equal(
          await page.evaluate((id) => document.getElementById(id).textContent, item.id),
          `${item.id} edited`,
        );
      } catch (error) {
        t.diagnostic(
          JSON.stringify({
            layout,
            faults,
            pageErrors,
            watcherLogs,
            changed: [...session.changedFiles],
            unsupported: session.rewriter.unsupported,
            hits: session.pageHits.get(page),
            html: await page.content(),
            source: fs.readFileSync(item.file, 'utf8'),
          }),
        );
        throw error;
      }
      const hit = session.pageHits
        .get(page)
        ?.flatMap((entry) => entry.sources ?? [])
        .find((entry) => entry.rel === item.rel);
      assert.equal(hit?.kind, item.kind);
      assert.equal(
        await page.evaluate((id) => window.fixtureExecutions[id], item.id),
        1,
        'custom script executes once in the refreshed document',
      );
      observations.push({ kind: item.kind, rel: item.rel, executed: true });
    }
    if (layout === 'enhanced') {
      const pageFile = path.join(sourceDir, 'powerpagecomponents/home/powerpagecomponent.xml');
      await save(pageFile, () =>
        editSource({ path: pageFile, field: 'customcss' }, () => '#basic { color: rgb(40, 50, 60); }'),
      );
      assert.equal(await page.locator('#basic').evaluate((node) => getComputedStyle(node).color), 'rgb(40, 50, 60)');
      assert.equal(await page.evaluate(() => window.fixturePage), 'baseline', 'other source fields still execute');
      const form = sources[0];
      const valid = fs.readFileSync(form.file, 'utf8');
      assert.deepEqual(componentContent(valid).settings, { preserved: true });
      assert.equal(componentContent(valid).entityname, 'fixture_only');
      await save(form.file, () => fs.writeFileSync(form.file, valid.replace('customjavascript', 'customjavascript"')));
      assert.equal(await page.locator('#basic').textContent(), 'basic baseline');
      assert.ok(
        session.rewriter.unsupported.some(
          (entry) => entry.rel.startsWith('powerpagecomponents/form/') && /source field.*metadata/.test(entry.reason),
        ),
        'invalid mid-save XML is diagnosed',
      );
      await save(form.file, () => fs.writeFileSync(form.file, valid));
      assert.equal(await page.locator('#basic').textContent(), 'basic edited');
      assert.ok(
        !session.rewriter.unsupported.some((entry) => entry.rel.startsWith('powerpagecomponents/form/')),
        'repair recovers without restarting dev',
      );
      observations.push({ kind: 'page-css', executed: true, siblingFieldsPreserved: true, invalidSaveRecovered: true });
    }
    assert.deepEqual(faults, []);
    assert.deepEqual(pageErrors, []);
    assert.ok(
      methods.every((method) => method === 'GET'),
      'watcher scenarios send only GET to the synthetic fixture',
    );
    fs.writeFileSync(
      evidence(`${layout}-workflows.json`),
      JSON.stringify({ layout, observations, faults, pageErrors, documentReads: methods.length }, null, 2),
    );
    await page.screenshot({ path: evidence(`${layout}-workflows.png`) });
    completed = true;
  });
