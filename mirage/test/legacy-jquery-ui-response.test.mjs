// @test-kind observation: hosted Power Pages site (Bootstrap 3 shell, signed in, 2026-12) answered GET /xrm-adx/js/jquery-ui-1.11.4.min.js 200 with content-length 0 and no content-type; jQuery UI came from the preform bundle. Mirage answers so only with observed.legacyJqueryUiScript empty
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { AssetCache } from '../lib/asset-cache.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const LEGACY = '/xrm-adx/js/jquery-ui-1.11.4.min.js';
// The one name of the legacy pattern that hosted sites serve as a file.
const HOSTED = '/xrm-adx/js/jquery-ui-1.13.2.min.js';
const ADAPTER = '/__sim-static/vendor/jqueryui-dialog-compat.js';
const includes = `<script src="/scripts/jquery.min.js"></script><script src="${LEGACY}"></script>`;
const dialog = `<div id="confirm"></div><script>$(function(){ $('#confirm').dialog({ autoOpen: false }); });</script>`;

async function portalSource(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'legacy-jquery-ui-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Test',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: main',
    'page-templates/Main.pagetemplate.yml':
      'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: content\nadx_usewebsiteheaderandfooter: true',
    'web-templates/content/Content.webtemplate.yml': 'adx_webtemplateid: content\nadx_name: Content',
    'web-templates/content/Content.webtemplate.source.html': `${includes}${dialog}`,
    'web-pages/bare/Bare.webpage.yml':
      'adx_webpageid: bare\nadx_name: Bare\nadx_parentpageid: home\nadx_partialurl: bare\nadx_pagetemplateid: bare',
    'page-templates/Bare.pagetemplate.yml':
      'adx_pagetemplateid: bare\nadx_name: Bare\nadx_webtemplateid: baredocument\nadx_usewebsiteheaderandfooter: false',
    'web-templates/baredocument/BareDocument.webtemplate.yml':
      'adx_webtemplateid: baredocument\nadx_name: Bare document',
    'web-templates/baredocument/BareDocument.webtemplate.source.html': `<!DOCTYPE html><html><head><title>Bare</title>${includes}</head><body>${dialog}</body></html>`,
    // A template document that includes the name hosted sites serve as a file.
    'web-pages/hosted/Hosted.webpage.yml':
      'adx_webpageid: hosted\nadx_name: Hosted\nadx_parentpageid: home\nadx_partialurl: hosted\nadx_pagetemplateid: hosted',
    'page-templates/Hosted.pagetemplate.yml':
      'adx_pagetemplateid: hosted\nadx_name: Hosted\nadx_webtemplateid: hosteddocument\nadx_usewebsiteheaderandfooter: false',
    'web-templates/hosteddocument/HostedDocument.webtemplate.yml':
      'adx_webtemplateid: hosteddocument\nadx_name: Hosted document',
    'web-templates/hosteddocument/HostedDocument.webtemplate.source.html': `<!DOCTYPE html><html><head><title>Hosted</title>${includes.replace(LEGACY, HOSTED)}</head><body>${dialog}</body></html>`,
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  return root;
}

async function site(t, observed, { origin, prepare } = {}) {
  const root = await portalSource(t);
  await prepare?.(root);
  const app = await createSimulator({
    sourceDir: root,
    stateFile: path.join(root, 'state.json'),
    watch: false,
    initial: { settings: { permissionMode: 'permissive' }, simulator: { identity: { id: null, roles: [] } } },
    ...(origin ? { origin } : {}),
    ...(observed ? { observed } : {}),
  });
  ownedFixture(t).add(() => app.close());
  return app;
}

async function assertEmpty(app, pathname) {
  for (const method of ['GET', 'HEAD']) {
    const legacy = await fetch(new URL(pathname, app.url), { method });
    assert.equal(legacy.status, 200, `${method} ${pathname}`);
    assert.equal(legacy.headers.get('content-type'), null, `${method} ${pathname}`);
    assert.equal(legacy.headers.get('content-length'), '0', `${method} ${pathname}`);
    assert.equal(await legacy.text(), '', `${method} ${pathname}`);
  }
}

// @test-kind contract: with dialog-adapter the legacy include is Mirage's dialog adapter (the sources open a dialog), so a document keeps it as its jQuery UI and gets no second adapter
test('observed dialog-adapter: the legacy jQuery UI path serves the dialog adapter and counts as the document jQuery UI', async (t) => {
  const app = await site(t, { legacyJqueryUiScript: 'dialog-adapter', evidence: 'Invented site served the adapter' });
  const legacy = await fetch(new URL(LEGACY, app.url));
  assert.equal(legacy.status, 200);
  assert.match(legacy.headers.get('content-type'), /javascript/);
  assert.equal(await legacy.text(), await (await fetch(new URL(ADAPTER, app.url))).text());
  const bare = await (await fetch(new URL('/bare/', app.url))).text();
  assert.equal(bare.includes(ADAPTER), false);
  assert.equal(bare.split(LEGACY).length - 1, 1);
});

test('by default the legacy jQuery UI path answers empty without a content type and dialog support comes from elsewhere', async (t) => {
  const app = await site(t, null);

  await assertEmpty(app, LEGACY);

  // A layout page loads the preform bundle, whose local equivalent carries the dialog adapter: nothing is added.
  const layout = await (await fetch(new URL('/', app.url))).text();
  assert.match(layout, /\/resource\/powerappsportal\/dist\/preform\.moment_[\d_]+\.bundle-[0-9a-f]+\.js/);
  assert.equal(layout.includes(ADAPTER), false);

  // A template document without the platform bundles gets the dialog adapter after its jQuery include: the empty
  // legacy include does not count as the page's own jQuery UI.
  const bare = await (await fetch(new URL('/bare/', app.url))).text();
  assert.equal(bare.split(ADAPTER).length - 1, 1);
  assert.ok(bare.indexOf(ADAPTER) > bare.indexOf('/scripts/jquery.min.js'));
});

// @test-kind observation: three hosted sites (signed in, 2026-12-05, two runs) answered /xrm-adx/js/jquery-ui.min.js, jquery-ui.js, jquery-ui-1.12.1.min.js, jquery-ui-1.13.2.js and an invented jquery-ui-9.9.9.min.js 200 with content-length 0 and no content-type, and one of them /xrm-adx/js/jquery-ui-1.13.2.min.js 200 application/javascript with the jQuery UI 1.13.2 file (about 255 KB). Mirage has no copy of that file: without a capture its answer under that name is the default one (the dialog adapter), which is Mirage's own stand-in
test('observed empty: only names the platform serves no file for answer empty', async (t) => {
  const app = await site(t, { legacyJqueryUiScript: 'empty', evidence: 'Invented hosted legacy include capture' });

  for (const name of [
    'jquery-ui.min.js',
    'jquery-ui.js',
    'jquery-ui-1.12.1.min.js',
    'jquery-ui-1.13.2.js',
    'jquery-ui-9.9.9.min.js',
  ])
    await assertEmpty(app, `/xrm-adx/js/${name}`);

  const hosted = await fetch(new URL(HOSTED, app.url));
  assert.equal(hosted.status, 200);
  assert.match(hosted.headers.get('content-type'), /javascript/);
  assert.equal(await hosted.text(), await (await fetch(new URL(ADAPTER, app.url))).text());
  // The include counts as the document's own jQuery UI: no second adapter.
  const document = await (await fetch(new URL('/hosted/', app.url))).text();
  assert.equal(document.includes(ADAPTER), false);
  assert.equal(document.split(HOSTED).length - 1, 1);
});

// @test-kind contract: a captured platform file is served from the asset cache; observed.legacyJqueryUiScript empty does not replace a captured file that has a body, and still answers empty for a legacy name captured empty
test('observed empty: a captured platform file of a legacy name is served from the capture', async (t) => {
  const origin = 'https://portal.example.test';
  const body = '/*! jQuery UI - v1.13.2 */\n(function () { window.capturedJqueryUi = true; })();\n';
  const app = await site(
    t,
    { legacyJqueryUiScript: 'empty', evidence: 'Invented hosted legacy include capture' },
    {
      origin,
      prepare: async (root) => {
        const cache = await new AssetCache({ directory: path.join(root, 'assets'), origin }).init();
        const report = await cache.capture([HOSTED, LEGACY], {
          origin,
          request: async (pathname) =>
            pathname === HOSTED
              ? {
                  status: 200,
                  headers: { 'content-type': 'application/javascript; charset=utf-8' },
                  body: Buffer.from(body),
                }
              : { status: 200, headers: {}, body: Buffer.alloc(0) },
        });
        assert.deepEqual(report.failures, []);
      },
    },
  );

  const hosted = await fetch(new URL(HOSTED, app.url));
  assert.equal(hosted.status, 200);
  assert.match(hosted.headers.get('content-type'), /^application\/javascript/);
  assert.equal(await hosted.text(), body);
  await assertEmpty(app, LEGACY);
});
