// @test-kind contract: the runtime builds the default request language's source index before the first page request.
import test from 'node:test';
import assert from 'node:assert/strict';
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
