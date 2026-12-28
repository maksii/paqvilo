// @test-kind observation: hosted Bootstrap 3 basic-form subgrid captured 2026-12-05 (create dialog whose configured Title is "<span class='fa fa-edit'></span> <text>": the heading's text is "<text>", the span renders as markup); Learn "Configure basic form subgrids" documents each dialog Title as the HTML of its title bar
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderComponent } from '../lib/platform.mjs';
import { DataStore } from '../lib/data.mjs';
import { model, parentId } from './fixtures/subgrid.mjs';

const text = (value) => [{ LCID: 1033, Value: value }];

async function subgridHtml(settingsPatch) {
  const { portal, schemas, state, settings } = model();
  Object.assign(settings, settingsPatch);
  portal.records[0].adx_subgrid_settings = JSON.stringify(settings);
  const store = await new DataStore({ state }).init();
  const html = await renderComponent(
    'entityform',
    'Parent',
    { request: { url: 'http://localhost/?id=' + parentId, params: { id: parentId } }, user: state.simulator.identity },
    { portal, store, schemas },
  );
  return html.slice(html.indexOf('<div id="Children" class="subgrid">'));
}

const heading = (grid, className) => {
  const section = grid.slice(grid.indexOf(`class="modal fade ${className}`));
  return section.slice(section.indexOf('<h1'), section.indexOf('</h1>') + 5);
};

test('a subgrid dialog title configured with markup renders that markup in its heading', async () => {
  const grid = await subgridHtml({
    CreateFormDialog: { Title: text('<span class="fa fa-edit"></span> Add child') },
    EditFormDialog: { Title: text('<b>Edit</b> child') },
  });
  const create = heading(grid, 'modal-form modal-form-insert');
  assert.ok(create.endsWith('><span class="fa fa-edit"></span> Add child</h1>'), create);
  assert.doesNotMatch(create, /&lt;span/);
  const edit = heading(grid, 'modal-form modal-form-edit');
  assert.ok(edit.endsWith('><b>Edit</b> child</h1>'), edit);
});
