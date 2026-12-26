// @test-kind contract: the runtime builds the default request language's source index before the first page request.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { makeTemporaryDirectorySync } from '../testing/owned-fixture.mjs';
import { resolveRenderSources } from '../lib/sim-activity.mjs';
import { createPortalRenderer } from '../lib/liquid.mjs';

const FIRST = '00000000-0000-4000-8000-0000000000f1',
  DEFAULT = '00000000-0000-4000-8000-0000000000d1';

function invented() {
  const home = {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Home',
    title: 'Home',
    url: '/',
    html: '<p>home</p>',
    metadata: {},
  };
  return {
    home,
    portal: {
      templates: {},
      snippets: {},
      settings: {},
      pages: [home],
      webFiles: [],
      records: [],
      weblinks: {},
      sitemarkers: {},
      website: {},
      pageTemplates: [],
      // The default language is deliberately not the first one.
      websiteLanguages: [
        { id: FIRST, portalLanguageId: FIRST, code: 'xx', lcid: 1036, displayName: 'Invented first', isDefault: false },
        {
          id: DEFAULT,
          portalLanguageId: DEFAULT,
          code: 'yy',
          lcid: 1033,
          displayName: 'Invented default',
          isDefault: true,
        },
      ],
    },
  };
}

test('warmSourceIndex builds the index of the language an anonymous request for / selects', () => {
  const { portal, home } = invented();
  const renderer = createPortalRenderer(portal);
  const warmed = renderer.warmSourceIndex();
  assert.equal(warmed, DEFAULT);
  // The page context of that request reads the same (cached) language key, so the first render reuses the index.
  assert.equal(renderer.contextForPage(home, '/', { user: null }).__language.id, warmed);
  const index = renderer.sourceIndex(warmed);
  assert.ok(index && typeof index.source === 'function');
  assert.equal(renderer.sourceIndex(DEFAULT), index);
});

test('warmSourceIndex without website languages warms the language-less index', () => {
  const { portal } = invented();
  const renderer = createPortalRenderer({ ...portal, websiteLanguages: [] });
  assert.equal(renderer.warmSourceIndex(), null);
  assert.equal(renderer.sourceIndex(null), renderer.sourceIndex());
});

test('warming and rendering without forms opens no FormXml, while inspection retains all form sources', async (t) => {
  const root = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-form-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { portal } = invented();
  portal.sourceDir = root;
  const file = path.join(root, 'example.html');
  const source = '<h1>First</h1>\nSecond';
  fs.writeFileSync(file, source);
  portal.templates.example = { id: 'template', name: 'Example', _file: file, source };
  const sourceRevisions = {};
  const forms = [FIRST, DEFAULT].map((id) => {
    const file = path.join(root, id + '.xml');
    const xml = '<form><tabs><tab name="general"/></tabs></form>';
    const text = '<systemform><formid>' + id + '</formid>' + xml + '</systemform>';
    fs.writeFileSync(file, text);
    sourceRevisions[file] = createHash('sha256').update(text).digest('hex');
    return { id, file, xml, entity: 'x_example' };
  });
  const opened = new Set();
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (Object.hasOwn(sourceRevisions, file)) opened.add(file);
    return open(file, ...args);
  });
  const renderer = createPortalRenderer(portal, { metadata: { forms, sourceRevisions }, provenance: true });
  const index = renderer.sourceIndex(renderer.warmSourceIndex());
  await renderer.renderStringWithProvenance('<p>Home</p>', { __language: { id: DEFAULT } });
  assert.equal(opened.size, 0);
  const template = index.templates.get('example');
  const trace = resolveRenderSources(index, [template.id, 'unknown']);
  assert.deepEqual(
    trace.items.map((item) => [item.path, item.line]),
    [['example.html', 1]],
  );
  assert.deepEqual(trace.missing, ['unknown']);
  assert.equal(opened.size, 0, 'Resolving a portal template must not expand the Solution catalogue');
  const placement = index.formSources(DEFAULT);
  assert.ok(placement.refs.has('form:' + DEFAULT));
  assert.deepEqual([...opened], [forms[1].file]);
  // A reference from an earlier request may not have been rendered in this index yet.
  const [unseen] = index.metadataIndex.sourceRefsFor(['form:' + FIRST]);
  assert.equal(resolveRenderSources(index, [unseen.id]).items[0].recordId, FIRST);
  const refs = index.snapshot().filter((ref) => ref.kind === 'form');
  assert.deepEqual(
    refs.map((ref) => ref.recordId),
    [FIRST, DEFAULT],
  );
  assert.equal(opened.size, 2);
  for (const ref of refs) {
    assert.equal(index.sources.get(ref.id).file, ref.sourceFile);
    assert.equal(index.metadataIndex.resolveOpen(ref).ok, true);
  }
  fs.appendFileSync(forms[0].file, '<!-- changed -->');
  assert.equal(index.metadataIndex.resolveOpen(refs[0]).ok, false);
});

test('render references share a file read across interleaved sources and keep request order and stale checks', (t) => {
  const root = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-render-refs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const one = path.join(root, 'one.html'),
    two = path.join(root, 'two.html');
  const text = 'a'.repeat(255) + '\r\n' + 'b'.repeat(766) + '\r\nend';
  const sources = new Map();
  for (const file of [one, two]) fs.writeFileSync(file, text);
  const contentRevision = createHash('sha256').update(text).digest('hex');
  const entries = [
    ['end', one, text.length],
    ['middle', two, 256],
    ['start', one, 0],
    ['next', one, 257],
    ['before', two, 255],
    ['split', one, 1024],
  ];
  for (const [id, file, start] of entries)
    sources.set(id, { file, sourceDir: root, contentRevision, region: { start } });
  const reads = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    reads.push(path.basename(file));
    return open(file, ...args);
  });
  const refs = [...sources.keys(), 'absent', 'start'];
  const result = resolveRenderSources({ sources }, refs);
  assert.deepEqual(reads.toSorted(), ['one.html', 'two.html']);
  assert.deepEqual(result.missing, ['absent']);
  assert.deepEqual(
    result.items.map(({ id, line, column }) => [id, line, column]),
    [
      ['end', 3, 4],
      ['middle', 2, 1],
      ['start', 1, 1],
      ['next', 2, 1],
      ['before', 1, 256],
      ['split', 3, 1],
    ],
  );
  fs.appendFileSync(one, 'changed');
  const again = resolveRenderSources({ sources }, ['end', 'middle']);
  assert.deepEqual(
    again.items.map(({ line }) => line),
    [null, 2],
  );
});
