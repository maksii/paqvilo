// @test-kind contract: the runtime builds the default request language's source index before the first page request.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { makeTemporaryDirectorySync } from '../testing/owned-fixture.mjs';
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
  const placement = index.formSources(DEFAULT);
  assert.ok(placement.refs.has('form:' + DEFAULT));
  assert.deepEqual([...opened], [forms[1].file]);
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
