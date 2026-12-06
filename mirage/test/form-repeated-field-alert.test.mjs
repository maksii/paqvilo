// @test-kind observation: two hosted Bootstrap 3 basic forms captured 2026-12-05 whose FormXml places a column once in a visible="false" cell and once in a shown cell rendered no "field is present multiple times" alert
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderComponent } from '../lib/platform.mjs';

const ID = 'e0000000-0000-4000-8000-000000000001';
const ALERT = /field is present multiple times on this form/;

async function render(rows) {
  const html = await renderComponent(
    'entityform',
    'form',
    { user: {}, request: { params: { id: ID } } },
    {
      portal: { forms: [{ id: 'form', name: 'P', mode: 100000001 }], website: { id: 'site' }, pages: [], records: [] },
      store: {
        resolveMapping: () => ({
          entitySet: 'people',
          idColumn: 'personid',
          nameColumn: 'name',
          logicalName: 'person',
        }),
        get: async () => ({ personid: ID, name: 'A', code: 'C' }),
      },
      metadata: {},
      schemas: {
        form: {
          entity: 'person',
          fields: [
            { name: 'name', label: 'Name' },
            { name: 'code', label: 'Code' },
          ],
          layout: [{ name: 'tab', columns: [{ sections: [{ name: 'section', rows }] }] }],
        },
      },
    },
  );
  return html;
}

test('a column repeated only in a hidden cell is not reported as present multiple times', async () => {
  const html = await render([[{ name: 'name', hidden: true }], [{ name: 'name' }, { name: 'code' }]]);
  assert.doesNotMatch(html, ALERT);
  assert.equal(html.match(/id="name_label"/g).length, 1);
});

test('a column shown in two cells is still reported once', async () => {
  const html = await render([[{ name: 'name' }], [{ name: 'name' }, { name: 'code', hidden: true }]]);
  assert.match(
    html,
    /<div class="alert alert-danger alert-block">name field is present multiple times on this form\. Only first field will be rendered in the UI<\/div>/,
  );
});
