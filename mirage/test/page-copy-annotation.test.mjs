// @test-kind contract: Mirage annotates the copy of a site map page for the debugger when a template first reads it, once for a render, and reads no file of a page that no template reads
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importPortal } from '../lib/importer.mjs';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { getObjectSource } from '../lib/render-provenance.mjs';
import { runWithSourceDebugging } from '../lib/source-debug.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const READS_NOTHING =
  '{% for child in sitemap.root.children %}<a href="{{ child.url }}">{{ child.title }}</a>{% endfor %}{{ sitemarkers.Side.url }}';
const READS_ITSELF = '[{{ page.adx_copy }}]{% for crumb in page.breadcrumbs %}<{{ crumb.adx_copy }}>{% endfor %}';
// The same copy through the node, its entity and a site marker; `side` through its marker only.
const READS_OTHERS =
  "{% assign block = sitemap['/block/'] %}[{{ block.entity.adx_copy }}|{{ block.adx_copy }}|{{ sitemarkers.Block.adx_copy }}|{{ sitemarkers.Side.entity.adx_copy }}]";

/** A site of invented pages whose copies hold scripts: a block of its page file, a file of its own, a quoted value. */
async function site(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-page-copy-annotation-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const template = (key, source) => ({
    [`${key}.pagetemplate.yml`]: `adx_pagetemplateid: ${key}\nadx_webtemplateid: ${key}\nadx_usewebsiteheaderandfooter: false\n`,
    [`${key}.webtemplate.yml`]: `adx_webtemplateid: ${key}\nadx_name: ${key}\n`,
    [`${key}.webtemplate.source.html`]: source,
  });
  const page = (key, parent, pageTemplate, rest = '') => ({
    [`${key}.webpage.yml`]: `adx_webpageid: ${key}\nadx_name: ${key}\nadx_title: ${key}\nadx_partialurl: ${key}\nadx_parentpageid: ${parent}\nadx_pagetemplateid: ${pageTemplate}\n${rest}`,
  });
  const files = {
    'website.yml': 'adx_websiteid: a0000000-0000-4000-8000-000000000001\nadx_name: Contoso\n',
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_title: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: nothing\n',
    ...template('nothing', READS_NOTHING),
    ...template('itself', READS_ITSELF),
    ...template('others', READS_OTHERS),
    ...page('block', 'home', 'itself', 'adx_copy: |\n  <p>block</p>\n  <script>\n    window.block = 1;\n  </script>\n'),
    ...page('deep', 'block', 'itself', 'adx_copy: |\n  <script>window.deep = 2;</script>\n'),
    ...page('side', 'home', 'itself'),
    'side.webpage.copy.html': '<p>side</p>\n<script>\n  window.side = 3;\n</script>\n',
    ...page('quoted', 'home', 'others', "adx_copy: '<script>window.quoted = 4;</script>'\n"),
    ...page('plain', 'home', 'nothing', "adx_copy: '<p>plain</p>'\n"),
    'sitemarker.yml':
      '- adx_sitemarkerid: a0000000-0000-4000-8000-000000000002\n  adx_name: Block\n  adx_pageid: block\n' +
      '- adx_sitemarkerid: a0000000-0000-4000-8000-000000000003\n  adx_name: Side\n  adx_pageid: side\n',
  };
  for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(dir, name), source);
  const portal = await importPortal(dir);
  return { portal, renderer: createPortalRenderer(portal) };
}

/** Counts, by page, the reads of a page file and the looks for a copy file while `run` runs. */
async function pageFileWork(t, run) {
  const work = {};
  const count = (kind, file) => {
    const found = /[\\/](\w+)\.webpage\.(?:yml|copy\.html)$/.exec(String(file));
    if (found) (work[found[1]] ??= { reads: 0, looks: 0 })[kind]++;
  };
  const read = fsSync.readFileSync,
    exists = fsSync.existsSync;
  const reading = t.mock.method(fsSync, 'readFileSync', function (file, ...rest) {
    count('reads', file);
    return read.call(this, file, ...rest);
  });
  const looking = t.mock.method(fsSync, 'existsSync', function (file) {
    count('looks', file);
    return exists.call(this, file);
  });
  try {
    return { result: await run(), work };
  } finally {
    reading.mock.restore();
    looking.mock.restore();
  }
}
const pageAt = (portal, url) => portal.pages.find((item) => item.url === url);

test('a render annotates the current page and its breadcrumbs, and no other page', async (t) => {
  const { renderer } = await site(t);
  const home = await pageFileWork(t, () => renderer.renderPage('/'));
  assert.equal(home.result.status ?? 200, 200);
  assert.match(home.result.html, /<a href="\/block\/">block<\/a>.*<a href="\/side\/">side<\/a>/s);
  assert.deepEqual(home.work, {}, 'the home page links to every page and reads the copy of none');

  const deep = await pageFileWork(t, () => renderer.renderPage('/block/deep/'));
  assert.match(deep.result.html, /window\.deep = 2;\n\/\/# sourceURL=[^\n]*deep\.webpage\.yml/);
  assert.match(deep.result.html, /window\.block = 1;\n\s*\n\/\/# sourceURL=[^\n]*block\.webpage\.yml/);
  assert.deepEqual(Object.keys(deep.work).sort(), ['block', 'deep'], 'the page and the page above it, no sibling');
});

test('a copy read through a node, its entity and a site marker is annotated once and reads as on its own page', async (t) => {
  const { renderer } = await site(t);
  const own = await renderer.renderPage('/block/');
  const annotated = /^\[([^]*?)\]/.exec(own.html)[1];
  assert.match(
    annotated,
    /window\.block = 1;\n\s*\n\/\/# sourceURL=[^\n]*block\.webpage\.yml\?inline=1\n\/\/# sourceMappingURL=/,
  );

  const others = await pageFileWork(t, () => renderer.renderPage('/quoted/'));
  const [entity, node, marker, side] = /^\[([^]*)\]\s*$/.exec(others.result.html)[1].split('|');
  assert.equal(entity, annotated);
  assert.equal(node, annotated);
  assert.equal(marker, annotated);
  assert.match(side, /window\.side = 3;\n\n\/\/# sourceURL=[^\n]*side\.webpage\.copy\.html\?inline=1\n/);
  // One script each: one read of the page file of `block`, one of the copy file of `side` after one look for it.
  // The current page is annotated when its context is built; `deep` is read by no template.
  assert.deepEqual(others.work, {
    quoted: { reads: 1, looks: 1 },
    block: { reads: 1, looks: 1 },
    side: { reads: 1, looks: 1 },
  });
});

test('a node that is not read yet is copied unread, and is an ordinary object once it is read', async (t) => {
  const { portal, renderer } = await site(t);
  const built = await pageFileWork(t, () => renderer.contextForPage(pageAt(portal, '/'), '/'));
  const context = built.result;
  assert.deepEqual(built.work, {}, 'building the context of the home page reads no page file');
  const node = context.sitemap['/block/'],
    plain = context.sitemap['/plain/'];
  // Members that the site map adds to a node after it copied the node as its entity.
  const later = new Set(['entity', 'children', 'breadcrumbs', 'is_sitemap_current', 'is_sitemap_ancestor']);
  assert.deepEqual(
    Object.keys(node.entity),
    Object.keys(node).filter((key) => !later.has(key)),
    'the entity of a node has the members of the node in their order',
  );
  assert.deepEqual(Object.keys(node), Object.keys(plain), 'a page with a script has the members of one without');
  assert.equal(getObjectSource(node, 'adx_copy'), null);

  // The page as the current one is annotated at once: the same text, source and place of the member.
  const current = renderer.contextForPage(pageAt(portal, '/block/'), '/block/').page;
  const read = await pageFileWork(t, () => [context.sitemarkers.Block.adx_copy, node.entity.adx_copy, node.adx_copy]);
  assert.deepEqual(read.result, [current.adx_copy, current.adx_copy, current.adx_copy]);
  assert.deepEqual(read.work, { block: { reads: 1, looks: 1 } });
  assert.deepEqual(getObjectSource(node, 'adx_copy'), getObjectSource(current, 'adx_copy'));
  assert.equal(getObjectSource(node, 'adx_copy').renderedText, node.adx_copy);
  assert.equal(getObjectSource(node.entity, 'adx_copy'), null, 'a copy of a node names no source, as before');
  for (const object of [node, node.entity, context.sitemarkers.Block]) {
    const member = Object.getOwnPropertyDescriptor(object, 'adx_copy');
    assert.deepEqual(member, { value: current.adx_copy, writable: true, enumerable: true, configurable: true });
  }
  assert.equal(Object.keys(node).indexOf('adx_copy'), Object.keys(plain).indexOf('adx_copy'));
  assert.deepEqual({ ...node }.adx_copy, current.adx_copy);

  // A member that is set before it is read keeps the value, and a later read does no work.
  const side = context.sitemap['/side/'];
  side.adx_copy = 'replaced';
  const after = await pageFileWork(t, () => [side.adx_copy, side.entity.adx_copy.includes('window.side = 3;')]);
  assert.deepEqual(after.result, ['replaced', true]);
  assert.deepEqual(after.work, {}, 'the entity shares the annotation that the assignment made');
});

test('a copy is annotated as the request that built its context decides, wherever it is read', async (t) => {
  const { portal, renderer } = await site(t);
  const home = pageAt(portal, '/');
  const off = runWithSourceDebugging(false, () => renderer.contextForPage(home, '/'));
  const on = runWithSourceDebugging(true, () => renderer.contextForPage(home, '/'));
  const authored = pageAt(portal, '/block/').html;
  assert.equal(
    runWithSourceDebugging(true, () => off.sitemap['/block/'].adx_copy),
    authored,
  );
  assert.equal(off.sitemap['/block/'].entity.adx_copy, authored);
  const annotated = runWithSourceDebugging(false, () => on.sitemap['/block/'].entity.adx_copy);
  assert.notEqual(annotated, authored);
  assert.match(annotated, /\/\/# sourceURL=[^\n]*block\.webpage\.yml\?inline=1\n/);
  assert.equal(on.sitemap['/block/'].adx_copy, annotated);
});
