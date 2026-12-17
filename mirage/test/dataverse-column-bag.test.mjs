// @test-kind observation: order of the columns of a row as answered by a Dataverse environment, replayed on invented names
import assert from 'node:assert/strict';
import test from 'node:test';
import { columnBagOrder } from '../lib/dataverse-column-bag.mjs';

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
