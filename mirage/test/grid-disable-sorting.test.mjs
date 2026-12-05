// @test-kind contract: view cells with disableSorting="1" cannot sort by default (a live ActionCards subgrid); with observed.gridDisableSorting ignored their headers and the grid service sort them like any other column
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { renderComponent } from '../lib/platform.mjs';
import { buildLayout, formCells, gridData, subgridModel } from '../lib/native-services.mjs';
import { model, parentId } from './fixtures/subgrid.mjs';

const IGNORED = { gridDisableSorting: 'ignored', evidence: 'Invented hosted subgrid sort capture' };

const view = {
  id: 'v',
  name: 'Cards',
  fetchXml:
    '<fetch><entity name="sample_card"><attribute name="sample_title"/><attribute name="sample_type"/></entity></fetch>',
  fields: [{ name: 'sample_title' }, { name: 'sample_type', sortDisabled: true }],
};
const layoutOf = (disableSorting) =>
  buildLayout({
    view,
    entity: 'sample_card',
    idColumn: 'sample_cardid',
    primaryName: 'sample_title',
    metadata: {},
    configuration: {},
    secure: { t: 'subgrid' },
    disableSorting,
  }).Columns.map((column) => [column.LogicalName, column.SortDisabled]);

test('a disableSorting cell is SortDisabled by default and sortable when the site ignores the flag', () => {
  for (const value of [undefined, null, 'honoured'])
    assert.deepEqual(
      layoutOf(value),
      [
        ['sample_title', false],
        ['sample_type', true],
      ],
      String(value),
    );
  assert.deepEqual(layoutOf('ignored'), [
    ['sample_title', false],
    ['sample_type', false],
  ]);
});

async function subgrid() {
  const { portal, schemas, state } = model();
  formCells(schemas.parent).find((cell) => cell.id === 'Children').fields[0].sortDisabled = true;
  const store = await new DataStore({ state }).init();
  return { portal, schemas, state, store };
}

test('the grid service applies a sort on a disableSorting column only when the site ignores the flag', async () => {
  const { portal, schemas, state, store } = await subgrid();
  const grid = subgridModel({
    portal,
    schemas,
    metadata: {},
    store,
    kind: 'entityform',
    formId: 'parent',
    gridId: 'Children',
  });
  const names = async (observed) =>
    (
      await gridData(
        grid,
        { page: 1, pageSize: 10, search: '', sortExpression: 'name ASC' },
        {
          portal,
          store,
          readProvider: store,
          identity: state.simulator.identity,
          metadata: {},
          config: { mode: 'local', observed },
          secure: { t: 'subgrid', parent: parentId, view: grid.views[0].id },
        },
      )
    ).Records.map((record) => record.Attributes.find((attribute) => attribute.Name === 'name').Value);
  // By default the order is refused (not in the sort allow-list): the rows keep the view's order.
  assert.deepEqual(await names(undefined), ['Pending child', 'Accepted child']);
  assert.deepEqual(await names(IGNORED), ['Accepted child', 'Pending child']);
});

test('a rendered subgrid layout marks the disableSorting column by the site setting', async () => {
  const { portal, schemas, state, store } = await subgrid();
  const context = {
    request: { url: 'http://localhost/?id=' + parentId, params: { id: parentId } },
    user: state.simulator.identity,
  };
  const sortDisabled = async (observed) => {
    const html = await renderComponent('entityform', 'Parent', context, { portal, store, schemas, observed });
    const start = html.indexOf('class="entity-grid subgrid');
    const encoded = /data-view-layouts="([^"]*)"/.exec(html.slice(start))[1];
    const [layout] = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    return layout.Columns.find((column) => column.LogicalName === 'name').SortDisabled;
  };
  assert.equal(await sortDisabled(undefined), true);
  assert.equal(await sortDisabled(IGNORED), false);
});
