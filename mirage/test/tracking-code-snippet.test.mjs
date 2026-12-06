// @test-kind compatibility: Power Pages renders the site's "Tracking Code" content snippet on every site page
// (Learn power-pages/go-live/telemetry-monitoring: "Enable Traffic Analysis" creates the snippet; with the enhanced data
// model makers create it by name). The snippet is Liquid like any other and is placed after the footer. Every portal,
// source and value here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { importPortal } from '../lib/importer.mjs';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const files = {
  'website.yml':
    'adx_websiteid: site\nadx_name: Test\nadx_headerwebtemplateid: header\nadx_footerwebtemplateid: footer\nadx_defaultlanguage: english',
  'web-pages/home/Home.webpage.yml':
    'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: main',
  'web-pages/work/Work.webpage.yml':
    'adx_webpageid: work\nadx_name: Work\nadx_isroot: true\nadx_parentpageid: home\nadx_partialurl: work\nadx_pagetemplateid: main',
  'web-pages/work/content-pages/Work.en-US.webpage.yml':
    'adx_webpageid: translation\nadx_name: Work\nadx_title: Work title\nadx_isroot: false\nadx_rootwebpageid: work\nadx_webpagelanguageid: english\nadx_partialurl: work',
  'web-pages/work/content-pages/Work.en-US.webpage.copy.html': '<p>Page body</p>',
  'page-templates/Main.pagetemplate.yml':
    'adx_pagetemplateid: main\nadx_name: Main\nadx_usewebsiteheaderandfooter: true\nadx_webtemplateid: content',
  'web-templates/header/Header.webtemplate.yml': 'adx_webtemplateid: header\nadx_name: Header',
  'web-templates/header/Header.webtemplate.source.html': '<header>Header</header>',
  'web-templates/footer/Footer.webtemplate.yml': 'adx_webtemplateid: footer\nadx_name: Footer',
  'web-templates/footer/Footer.webtemplate.source.html': '<footer id="site-footer">Footer</footer>',
  'web-templates/content/Content.webtemplate.yml': 'adx_webtemplateid: content\nadx_name: Content',
  'web-templates/content/Content.webtemplate.source.html': "{% include 'Page Copy' %}",
  'content-snippets/tracking/Tracking-Code.contentsnippet.yml':
    'adx_contentsnippetid: tracking\nadx_name: Tracking Code\nadx_type: 756150000',
  'content-snippets/tracking/Tracking-Code.contentsnippet.value.html':
    '<script id="invented-tracker">window.inventedTracker = { key: "{{ snippets["Tracker/Key"] }}"{% if user %}, user: "{{ user.id }}"{% endif %} };</script>',
  'content-snippets/key/Tracker-Key.contentsnippet.yml': 'adx_contentsnippetid: key\nadx_name: Tracker/Key',
  'content-snippets/key/Tracker-Key.contentsnippet.value.html': 'invented-key',
};

async function fixture(t, omit = []) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'tracking-code-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    if (omit.some((prefix) => name.startsWith(prefix))) continue;
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  return importPortal(dir);
}

test('the Tracking Code snippet renders once after the footer on every page, as Liquid with the visitor', async (t) => {
  const renderer = createPortalRenderer(await fixture(t));
  for (const route of ['/', '/work/']) {
    const anonymous = await renderer.renderPage(route);
    assert.equal(anonymous.status, 200, route);
    assert.equal(anonymous.html.split('id="invented-tracker"').length, 2, `${route}: rendered once`);
    assert.match(anonymous.html, /window\.inventedTracker = \{ key: "invented-key" \};/);
    assert.ok(
      anonymous.html.indexOf('id="site-footer"') < anonymous.html.indexOf('id="invented-tracker"'),
      `${route}: after the footer`,
    );
    assert.ok(anonymous.html.indexOf('id="invented-tracker"') < anonymous.html.indexOf('</body>'));
  }
  const signedIn = await renderer.renderPage('/work/', { user: { id: 'contact-1' } });
  assert.match(signedIn.html, /window\.inventedTracker = \{ key: "invented-key", user: "contact-1" \};/);
});

test('a site without a Tracking Code snippet renders no tracking markup', async (t) => {
  const renderer = createPortalRenderer(await fixture(t, ['content-snippets/tracking/']));
  const page = await renderer.renderPage('/work/');
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.html, /invented-tracker|inventedTracker/);
});
