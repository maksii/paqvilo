// @test-kind observation: hosted Power Pages site (Bootstrap 3 shell, signed in, 2026-12) answered GET /xrm-adx/js/jquery-ui-1.11.4.min.js 200 with content-length 0 and no content-type; jQuery UI came from the preform bundle. Mirage answers so only with observed.legacyJqueryUiScript empty
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const LEGACY = '/xrm-adx/js/jquery-ui-1.11.4.min.js';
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
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  return root;
}

async function site(t, observed) {
  const root = await portalSource(t);
  const app = await createSimulator({
    sourceDir: root,
    stateFile: path.join(root, 'state.json'),
    watch: false,
    initial: { settings: { permissionMode: 'permissive' }, simulator: { identity: { id: null, roles: [] } } },
    ...(observed ? { observed } : {}),
  });
  ownedFixture(t).add(() => app.close());
  return app;
}

// @test-kind contract: without the observation the legacy include is Mirage's dialog adapter (the sources open a dialog), so a document keeps it as its jQuery UI and gets no second adapter
test('by default the legacy jQuery UI path serves the dialog adapter and counts as the document jQuery UI', async (t) => {
  const app = await site(t, null);
  const legacy = await fetch(new URL(LEGACY, app.url));
  assert.equal(legacy.status, 200);
  assert.match(legacy.headers.get('content-type'), /javascript/);
  assert.equal(await legacy.text(), await (await fetch(new URL(ADAPTER, app.url))).text());
  const bare = await (await fetch(new URL('/bare/', app.url))).text();
  assert.equal(bare.includes(ADAPTER), false);
  assert.equal(bare.split(LEGACY).length - 1, 1);
});

test('observed empty: the legacy jQuery UI path answers empty without a content type and dialog support comes from elsewhere', async (t) => {
  const app = await site(t, { legacyJqueryUiScript: 'empty', evidence: 'Invented hosted legacy include capture' });

  for (const method of ['GET', 'HEAD']) {
    const legacy = await fetch(new URL(LEGACY, app.url), { method });
    assert.equal(legacy.status, 200, method);
    assert.equal(legacy.headers.get('content-type'), null, method);
    assert.equal(legacy.headers.get('content-length'), '0', method);
    assert.equal(await legacy.text(), '', method);
  }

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
