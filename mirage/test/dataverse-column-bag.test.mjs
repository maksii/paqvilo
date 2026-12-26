// @test-kind observation: order of the columns of a row as answered by a Dataverse environment, replayed on invented names
import assert from 'node:assert/strict';
import test from 'node:test';
import { columnBagOrder, joinedBagOrder } from '../lib/dataverse-column-bag.mjs';

// The columns of a row come from a .NET HybridDictionary: a list up to eight entries, a hash table beyond them.
const plain = ['x_one', 'x_two', 'x_three', 'x_four', 'x_five', 'x_six', 'x_seven', 'x_eight', 'x_nine', 'x_ten'];

// q17w p.grammar.57, r.8.267
test('the name of a file enters the row after all its other columns', () => {
  const definitionOf = (name) => (name === 'x_doc' ? { dataverseType: 'file' } : { dataverseType: 'nvarchar' });
  const noFile = () => ({ dataverseType: 'nvarchar' });
  let moved = 0;
  for (let count = 1; count <= plain.length; count++) {
    const others = plain.slice(0, count);
    const order = columnBagOrder(['x_doc', 'x_doc_name', ...others], definitionOf);
    assert.deepEqual(order, columnBagOrder(['x_doc', ...others, 'x_doc_name'], noFile));
    if (order.join() !== columnBagOrder(['x_doc', 'x_doc_name', ...others], noFile).join()) moved++;
  }
  assert.ok(moved > 0, 'the place of the name shows in at least one of the rows');
});

// q17w-s7 s.linkup.cols.1.all, p.linkup.15; q17w-s8 r.8.266.linkup; open42 grid.*.page.distinct.all
test('the name of a linked file enters the row after the other columns of its table and before the image parts', () => {
  const text = { dataverseType: 'nvarchar' };
  const column = (key, extra = {}) => ({ key, name: key.slice(key.indexOf('.') + 1), definition: text, ...extra });
  const root = [column('x_name')];
  const doc = column('a.x_doc', { definition: { dataverseType: 'file' } });
  const part = column('a.x_picid_x_pic_url', { part: true });
  let moved = 0;
  for (let count = 1; count <= plain.length; count++) {
    const others = plain.slice(0, count).map((name) => column(`a.${name}`));
    const order = joinedBagOrder([root, [doc, column('a.x_doc_x_doc_name', { fileName: true }), ...others, part]]);
    assert.deepEqual(order, joinedBagOrder([root, [doc, ...others, column('a.x_doc_x_doc_name'), part]]));
    if (order.join() !== joinedBagOrder([root, [doc, column('a.x_doc_x_doc_name'), ...others, part]]).join()) moved++;
  }
  assert.ok(moved > 0, 'the place of the name shows in at least one of the rows');
});
