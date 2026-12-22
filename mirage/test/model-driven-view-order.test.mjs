// @test-kind compatibility: Microsoft Learn "Order rows using FetchXml": a link-entity's order element sorts the result, so a view ordered only by a linked column keeps that order
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createModelDrivenData } from '../lib/model-driven/data.mjs';

const id = (n) => `11111111-1111-4111-8111-1111111111${String(n).padStart(2, '0')}`;
const VIEWS = {
  linked:
    '<link-entity name="x_shelf" from="x_shelfid" to="x_shelf" alias="s" LINK><order attribute="x_name" ORDER/></link-entity>',
  deep: '<link-entity name="x_shelf" from="x_shelfid" to="x_shelf" alias="s"><link-entity name="x_room" from="x_roomid" to="x_room" alias="r"><order attribute="x_name" descending="true"/></link-entity></link-entity>',
  unnamed: '<link-entity name="x_shelf" from="x_shelfid" to="x_shelf"><order attribute="x_name"/></link-entity>',
  both: '<order attribute="x_name" descending="true"/><link-entity name="x_shelf" from="x_shelfid" to="x_shelf" alias="s"><order attribute="x_name"/></link-entity>',
  plain: '',
};
const VARIANTS = {
  ascending: VIEWS.linked.replace('LINK', '').replace('ORDER', ''),
  descending: VIEWS.linked.replace('LINK', '').replace('ORDER', 'descending="true"'),
  outer: VIEWS.linked.replace('LINK', 'link-type="outer"').replace('ORDER', ''),
  deep: VIEWS.deep,
  unnamed: VIEWS.unnamed,
  both: VIEWS.both,
  plain: VIEWS.plain,
};

/** Items a..e on shelves C, A, B, A and none; the rooms of the shelves are ordered the other way round. */
function fixture() {
  const mapping = (name, lookup) => ({
    entitySet: name + 's',
    idColumn: name + 'id',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      ...(lookup ? { [lookup]: { dataverseType: 'lookup', targets: [lookup] } } : {}),
    },
  });
  const state = emptyState();
  state.settings.permissionMode = 'permissive';
  state.mappings = {
    x_item: mapping('x_item', 'x_shelf'),
    x_shelf: mapping('x_shelf', 'x_room'),
    x_room: mapping('x_room'),
  };
  state.tables = {
    x_room: ['Attic', 'Barn', 'Cellar'].map((x_name, index) => ({ x_roomid: id(index), x_name })),
    x_shelf: ['A', 'B', 'C'].map((x_name, index) => ({ x_shelfid: id(10 + index), x_name, x_room: id(index) })),
    x_item: [
      ['a', 12],
      ['b', 10],
      ['c', 11],
      ['d', 10],
      ['e', null],
    ].map(([x_name, shelf], index) => ({
      x_itemid: id(20 + index),
      x_name,
      ...(shelf === null ? {} : { x_shelf: id(shelf) }),
    })),
  };
  const fields = { x_name: { name: 'x_name', type: 'text' } };
  const table = {
    entity: 'x_item',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields,
    views: Object.entries(VARIANTS).map(([view, body]) => ({
      id: view,
      fields: [{ name: 'x_name' }],
      fetchXml: `<fetch><entity name="x_item"><attribute name="x_name"/>${body}</entity></fetch>`,
    })),
  };
  return createModelDrivenData({
    store: new DataStore({ state }),
    catalogue: () => ({ tables: { x_item: table } }),
    portal: () => ({}),
  });
}
const names = (result) => result.rows.map((row) => row.x_name).join('');

test('a view ordered only by a linked column keeps that order', async () => {
  const data = fixture();
  for (const [view, expected] of [
    ['ascending', /^(bd|db)ca$/],
    ['descending', /^ac(bd|db)$/],
    ['outer', /^e(bd|db)ca$/],
    ['deep', /^ac(bd|db)$/],
    ['unnamed', /^(bd|db)ca$/],
  ])
    assert.match(names(await data.list('x_item', { view })), expected, view);
});

test('a list names the column it is sorted by, also a linked one', async () => {
  const data = fixture();
  const order = async (input) => {
    const { sort, direction } = await data.list('x_item', input);
    return [sort, direction];
  };
  assert.deepEqual(await order({ view: 'descending' }), ['s.x_name', 'desc']);
  assert.deepEqual(await order({ view: 'deep' }), ['r.x_name', 'desc']);
  assert.deepEqual(await order({ view: 'unnamed' }), [undefined, 'asc'], 'the result cannot name this column');
  assert.deepEqual(await order({ view: 'both' }), ['x_name', 'desc']);
  assert.deepEqual(await order({ view: 'plain' }), ['x_name', 'asc'], 'without any order the name orders the list');
});

test('a column the user picks replaces the order of the view and its linked tables', async () => {
  const data = fixture();
  for (const view of ['descending', 'deep', 'both']) {
    const result = await data.list('x_item', { view, sort: 'x_name', direction: 'asc' });
    assert.equal(names(result), 'abcd', view);
    assert.deepEqual([result.sort, result.direction], ['x_name', 'asc']);
  }
});

test('pages of a view ordered by a linked column hold every row once', async () => {
  const data = fixture();
  const pages = [];
  for (const page of [1, 2]) pages.push(names(await data.list('x_item', { view: 'ascending', page, pageSize: 2 })));
  assert.match(pages.join('/'), /^(bd|db)\/ca$/);
});
