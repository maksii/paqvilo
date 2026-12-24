// @test-kind observation: the first stylesheet of two pages of a Bootstrap 5 site for a signed-in contact, recorded 2026-12-24, two runs
// Which bootstrap.min.css a page links and what that address answers. Invented records and styles, loopback only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const CONTACT = 'c0000000-0000-4000-8000-000000000021';
const PLATFORM = '/css/BootstrapV5/bootstrap.min.css';
const WEB_FILE = '/bootstrap.min.css';
const page = (id, partial, more) =>
  `adx_webpageid: ${id}\nadx_name: ${id}\nadx_partialurl: ${partial}\nadx_pagetemplateid: plain\n${more}`;

/** A site with a home page and a page of its own; `file` describes the web file bootstrap.min.css below the home page. */
async function startSite(t, { file = null, snippet = null, bootstrap5 = true, observed = null }) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'bootstrap-stylesheet-'));
  const owned = ownedFixture(t);
  owned.add(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: 5a1d9b2a-7c3e-4a5b-9d6e-1a2b3c4d5e70\nadx_name: Styles',
    'Home.webpage.yml': page('home', '/', 'adx_isroot: true'),
    'Own.webpage.yml': page('own', 'own', 'adx_parentpageid: home\nadx_isroot: true'),
    'Plain.pagetemplate.yml':
      'adx_pagetemplateid: plain\nadx_webtemplateid: content\nadx_usewebsiteheaderandfooter: true',
    'Content.webtemplate.yml': 'adx_webtemplateid: content\nadx_name: Content',
    'Content.webtemplate.source.html': '<p>Text</p>',
    'sitesetting.yml': `- adx_sitesettingid: s1\n  adx_name: Site/BootstrapV5Enabled\n  adx_value: "${bootstrap5}"`,
    'theme.css.webfile.yml':
      'adx_webfileid: theme\nadx_name: theme.css\nadx_partialurl: theme.css\nadx_parentpageid: home',
    'theme.css': 'p { color: red }',
  };
  if (file)
    files['bootstrap.min.css.webfile.yml'] =
      `adx_webfileid: styles\nadx_name: bootstrap.min.css\nadx_partialurl: bootstrap.min.css\nadx_parentpageid: home\nadx_displayorder: 1\nstatecode: ${file.inactive ? 1 : 0}`;
  if (file?.content) files['bootstrap.min.css'] = file.content;
  if (snippet)
    files['Bootstrap.contentsnippet.yml'] =
      `adx_contentsnippetid: snippet\nadx_name: Head/Bootstrap\nadx_value: '${snippet}'`;
  for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(directory, name), body);
  const app = await createSimulator({
    sourceDir: directory,
    stateFile: path.join(directory, 'state.json'),
    initial: {
      version: 1,
      mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
      tables: { contact: [{ contactid: CONTACT, fullname: 'Grace' }] },
      permissions: [],
      simulator: { mode: 'local', pageMode: 'local', live: { origin: null }, endpoints: [] },
    },
    observed,
    watch: false,
  });
  owned.add(() => app.close());
  const headers = signInHeaders(app, CONTACT);
  const get = (pathname) => fetch(app.url + pathname, { headers });
  return {
    get,
    /** The first <link> of the head of both pages, as [href, names of its attributes]. */
    async firstLinks() {
      const links = [];
      for (const pathname of ['/', '/own/']) {
        const response = await get(pathname);
        assert.equal(response.status, 200, pathname);
        const [link] = /<link\b[^>]*>/.exec((await response.text()).split('</head>')[0]);
        const attributes = [...link.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value]);
        links.push(attributes.sort(([a], [b]) => (a < b ? -1 : 1)));
      }
      return links;
    },
    async findings() {
      const response = await fetch(`${app.url}/__sim/api/diagnostics`, { headers: { 'x-sim-csrf': app.csrf } });
      const body = await response.json();
      const entries = Array.isArray(body) ? body : body.diagnostics;
      return entries.filter((entry) => /^BOOTSTRAP_/.test(entry.code) || entry.bundle === 'platform-bootstrap');
    },
  };
}
const linked = (href) =>
  Array.from({ length: 2 }, () => [
    ['href', href],
    ['rel', 'stylesheet'],
  ]);

test('a web file bootstrap.min.css with content is linked first and served as a web file', async (t) => {
  // This file answered with a charset, and a copy of it on the same site without one. What decides is not recorded.
  const site = await startSite(t, {
    file: { content: 'body { margin: 0 }' },
    observed: { webFileMimeCharset: 'utf8' },
  });
  assert.deepEqual(await site.firstLinks(), linked(WEB_FILE));
  const styles = await site.get(WEB_FILE);
  assert.equal(styles.status, 200);
  assert.equal(styles.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(styles.headers.get('cache-control'), 'public, max-age=3600');
  assert.match(styles.headers.get('etag'), /^[A-Za-z0-9+/]{43}=$/);
  assert.equal(styles.headers.get('content-disposition'), "inline;filename*=UTF-8''bootstrap.min.css");
  assert.deepEqual(await site.findings(), []);
});

test('an active web file bootstrap.min.css without content is linked too, answers 404 and is reported', async (t) => {
  const site = await startSite(t, { file: {} });
  assert.deepEqual(await site.firstLinks(), linked(WEB_FILE));
  const styles = await site.get(WEB_FILE);
  assert.equal(styles.status, 404);
  assert.equal(styles.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  for (const name of ['etag', 'content-type']) assert.equal(styles.headers.get(name), null, name);
  assert.equal(await styles.text(), '');
  const findings = await site.findings();
  assert.deepEqual(
    findings
      .map(({ code, severity, path: page }) => [code, severity, page])
      .sort(([, , a], [, , b]) => (a < b ? -1 : 1)),
    [
      ['BOOTSTRAP_WEB_FILE_EMPTY', 'warning', '/'],
      ['BOOTSTRAP_WEB_FILE_EMPTY', 'warning', '/own/'],
    ],
  );
  assert.match(findings[0].message, /loads no Bootstrap/);
  assert.match(findings[0].message, /deactivate/);
});

test('without an active web file bootstrap.min.css the platform stylesheet is linked and served', async (t) => {
  const site = await startSite(t, { file: { content: 'body { margin: 0 }', inactive: true } });
  assert.deepEqual(await site.firstLinks(), linked(PLATFORM));
  const styles = await site.get(PLATFORM);
  assert.equal(styles.status, 200);
  assert.equal(styles.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(styles.headers.get('cache-control'), null);
  assert.match(styles.headers.get('etag'), /^"[^"]+"$/);
  assert.ok(styles.headers.get('last-modified'));
  assert.match(await styles.text(), /^@charset "UTF-8";\/\*!\s+\* Bootstrap {2}v5\.2\.2 /);
  assert.equal((await site.get(WEB_FILE)).status, 404);
  assert.deepEqual(await site.findings(), []);
});

// @test-kind observation: one run of 2026-12-24 for each state of the web file
test('a snippet Head/Bootstrap replaces the link in every state of the web file', async (t) => {
  const snippet = '<link href="/theme.css" rel="stylesheet" data-x="own">';
  for (const file of [{ content: 'body { margin: 0 }' }, {}, { content: 'body { margin: 0 }', inactive: true }]) {
    const site = await startSite(t, { file, snippet });
    for (const pathname of ['/', '/own/']) {
      const [head] = (await (await site.get(pathname)).text()).split('</head>');
      assert.equal(/<link\b[^>]*>/.exec(head)[0], snippet);
      assert.doesNotMatch(head, /bootstrap\.min\.css/);
    }
    assert.deepEqual(await site.findings(), [], 'no page links the web file');
  }
});

// @test-kind unproven: a Bootstrap 3 site was not recorded; it keeps the link Mirage always gave it
test('a Bootstrap 3 site without a served web file still links /css/bootstrap.min.css', async (t) => {
  for (const file of [null, {}]) {
    const site = await startSite(t, { bootstrap5: false, file });
    assert.deepEqual(await site.firstLinks(), linked('/css/bootstrap.min.css'));
  }
});

// @test-kind unproven: a deleted web file was not recorded; an export that has none is treated as one with an inactive file
test('a Bootstrap 5 site whose export has no web file bootstrap.min.css links the platform stylesheet', async (t) => {
  const site = await startSite(t, {});
  assert.deepEqual(await site.firstLinks(), linked(PLATFORM));
});
