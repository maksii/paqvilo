// @test-kind observation: hosted Power Pages capture (one signed-in session, 2026-12-05, four pages of one site): `{{ entities['<table>'][request.params.id].<lookup>.name }}` on a URL without `id` prints "Liquid error: Value cannot be null.\r\nParameter name: key" in place and the page renders on; restated on an invented table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';

const ITEM = '9a4d1c2e-0000-4000-8000-0000000000a1';
const PAGE = { id: 'p1', url: '/item/', name: 'Item', title: 'Item', metadata: {} };

function render(source, query = '') {
  const portal = { pages: [PAGE], templates: {}, pageTemplates: [], settings: {}, snippets: {}, webFiles: [] };
  const renderer = createPortalRenderer(portal, {
    entity: async (table, id) => (table === 'pqx_item' && id === ITEM ? { pqx_itemid: ITEM, pqx_name: 'Alpha' } : null),
  });
  return renderer.renderString(source, renderer.contextForPage(PAGE, '/item/' + query));
}

const SOURCE = "<b>{{ entities['pqx_item'][request.params.id].pqx_name }}</b>|after";

test('indexing an entities table with a nil key prints the hosted ArgumentNullException and rendering continues', async () => {
  assert.equal(await render(SOURCE), '<b>Liquid error: Value cannot be null.\r\nParameter name: key</b>|after');
});

test('a present key still reads the record and a GUID without a record stays nil', async () => {
  assert.equal(await render(SOURCE, `?id=${ITEM}`), '<b>Alpha</b>|after');
  assert.equal(await render(SOURCE, '?id=9a4d1c2e-0000-4000-8000-0000000000ff'), '<b></b>|after');
});
