// @test-kind contract: the guide's rule of a changed registration of a Solution source (Components that a request adds): it stays at a start until the source changes that column
import test from 'node:test';
import assert from 'node:assert/strict';
import { withKeptChanges, withKeptDescription } from '../lib/kept-source-columns.mjs';

/** The row of a table after one start for each of `sources`; `change` is what a person writes after the first one. */
const after = (change, ...sources) => {
  const [first, ...later] = sources;
  return later.reduce((row, source) => withKeptChanges(source, row), { ...withKeptChanges(first), ...change });
};
const columnsOf = ({ __simSource: _mark, ...row }) => row;
const STEP = { stepid: 'a', name: 'Check', rank: 7, statecode: 0, statuscode: 1, configuration: 'strict' };

test('a changed column stays, and the source takes back only the column that it changes', () => {
  assert.deepEqual(columnsOf(after({ rank: 3, name: null }, STEP, STEP, STEP)), { ...STEP, rank: 3, name: null });
  const source = { ...STEP, rank: 9 };
  assert.deepEqual(columnsOf(after({ rank: 3, name: 'Own' }, STEP, source, source)), { ...source, name: 'Own' });
  // A column that the source no longer has goes, unless a person changed another one only.
  const { configuration: _gone, ...without } = STEP;
  assert.deepEqual(columnsOf(after({ rank: 3 }, STEP, without)), { ...without, rank: 3 });
  // What the source never said stays.
  assert.deepEqual(columnsOf(after({ modifiedon: 'now' }, STEP, STEP)), { ...STEP, modifiedon: 'now' });
});

test('columns with one meaning are taken back together', () => {
  const source = { ...STEP, statuscode: 2 };
  assert.deepEqual(columnsOf(after({ statecode: 1, statuscode: 2 }, STEP, STEP)), {
    ...STEP,
    ...{ statecode: 1, statuscode: 2 },
  });
  assert.deepEqual(columnsOf(after({ statecode: 1, statuscode: 5 }, STEP, source)), source);
  const assembly = { content: 'a'.repeat(5000), version: '1.0.0.0' };
  const own = { content: 'b'.repeat(5000), version: '1.0.0.7' };
  assert.deepEqual(columnsOf(after(own, assembly, assembly)), own);
  const newer = { ...assembly, content: 'c'.repeat(5000) };
  assert.deepEqual(columnsOf(after(own, assembly, newer)), newer);
});

test('an unchanged row is the same after each start, and holds no second copy of a long text', () => {
  const source = { ...STEP, content: 'a'.repeat(5000) };
  const first = withKeptChanges(source);
  assert.deepEqual(withKeptChanges(source, first), first);
  assert.ok(JSON.stringify(first).length < 5600);
});

test('a row of an earlier version gets what the source says, and keeps what the source leaves empty', () => {
  const stored = { ...STEP, rank: 3, description: 'Own words' };
  assert.deepEqual(columnsOf(withKeptChanges({ ...STEP, description: null }, stored)), {
    ...STEP,
    description: 'Own words',
  });
});

test('the description alone is kept beside columns that are always of the source', () => {
  assert.deepEqual(withKeptDescription({ name: 'Flow' }), {});
  assert.deepEqual(withKeptDescription({ name: 'Flow' }, { name: 'Own', description: 'Own words' }), {
    description: 'Own words',
  });
  const first = withKeptDescription({ name: 'Flow', description: 'Words' });
  assert.equal(first.description, 'Words');
  const emptied = withKeptDescription({ description: 'Words' }, { ...first, description: null });
  assert.equal(emptied.description, null);
  assert.equal(withKeptDescription({ description: 'New words' }, emptied).description, 'New words');
});
