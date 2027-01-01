// @test-kind contract: the cost of one page does not grow with a file check or a page scan for every other page of the site.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { makeTemporaryDirectorySync, ownedFixture } from '../testing/owned-fixture.mjs';

test('a render checks the copy file of a page with a script only, and reads the page list a fixed number of times', async (t) => {
  const dir = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'page-render-file-checks-'));
  ownedFixture(t).remove(() => fs.rmSync(dir, { recursive: true, force: true }));
  const page = (id, html, parentId = 'home') => ({
    id,
    name: `Page ${id}`,
    title: `Page ${id}`,
    url: id === 'home' ? '/' : `/${id}/`,
    parentId,
    pageTemplateId: 'main',
    html,
    css: '',
    js: '',
    summary: '',
    metadata: {
      id,
      _file: path.join(dir, `${id}.webpage.yml`),
      adx_copy: html,
      ...(parentId ? { adx_parentpageid: parentId } : {}),
    },
    translations: {},
  });
  const plain = Array.from({ length: 40 }, (_, index) => page(`plain-${index}`, `<p>Plain ${index}</p>`));
  const scripted = page('scripted', '<script>window.contoso = true;</script>');
  fs.writeFileSync(path.join(dir, 'scripted.webpage.yml'), 'adx_webpageid: scripted\n');
  fs.writeFileSync(path.join(dir, 'scripted.webpage.copy.html'), scripted.html);
  // The scans of the page list by ID while a page renders.
  let scans = 0;
  const pages = [page('home', '<p>Home</p>', null), scripted, ...plain];
  Object.defineProperty(pages, 'find', {
    value(...args) {
      scans++;
      return Array.prototype.find.apply(this, args);
    },
  });
  const renderer = createPortalRenderer({
    format: 'standard',
    website: {},
    records: [],
    pages,
    pageTemplates: [{ id: 'main', name: 'Main', webTemplateId: 'main', useHeaderFooter: false }],
    templates: {
      main: {
        id: 'main',
        name: 'Main',
        source:
          '<main>{{ page.adx_copy }}</main><i>{{ page.adx_parentpageid.name }}</i>{% for child in sitemap.root.children %}<b>{{ child.title }}</b>{% endfor %}',
        metadata: {},
      },
    },
    snippets: {},
    settings: {},
    webFiles: [],
  });
  // The first render also builds the source index, once.
  await renderer.renderPage('/');
  scans = 0;
  const checked = [];
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', (file) => {
    checked.push(path.basename(String(file)));
    return exists(file);
  });
  const { html } = await renderer.renderPage('/plain-1/');
  assert.match(html, /<main><p>Plain 1<\/p><\/main><i>Page home<\/i>/);
  assert.equal(html.match(/<b>/g).length, 41, 'every page is still a site map node');
  const copyFilesChecked = () => [...new Set(checked.filter((name) => /\.copy\.html$/.test(name)))];
  // The copy file of a page is looked for when its copy is read: this page reads no other page's copy.
  assert.deepEqual(copyFilesChecked(), []);
  assert.ok(scans < plain.length, `${scans} scans of ${pages.length} pages`);
  // A page with a script keeps the name of its copy file for the debugger, and only its file is looked for.
  const debugged = await renderer.renderPage('/scripted/');
  assert.match(debugged.html, /sourceURL=file:.*scripted\.webpage\.copy\.html/);
  assert.deepEqual(copyFilesChecked(), ['scripted.webpage.copy.html']);
});
