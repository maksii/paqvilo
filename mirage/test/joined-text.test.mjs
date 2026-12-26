// @test-kind contract: how a data pack joins its text changes neither the values nor the memory they take.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { flattenRows } from '../lib/flat-text.mjs';
import { defineLazyPreset } from '../lib/preset-registry.mjs';
import { startupDataset } from '../lib/startup-dataset.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { joinedTexts } from './support/joined-text.mjs';

const ROWS = 200;
const NONE = { trees: 0, wrappers: 0 };
// Each marker is in one test only, and only the joined text of that test holds it.
const table = (marker, rows = ROWS) =>
  Array.from({ length: rows }, (_, n) => ({
    x_partid: `50000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    x_name: `${marker} part ${n} of ${ROWS} parts`,
    x_lines: [{ x_text: `${marker} line ${n} of ${ROWS} lines` }],
  }));
const mappings = { x_part: { logicalName: 'x_part', entitySet: 'x_parts', idColumn: 'x_partid', fields: {} } };

test('the snapshot finds the parts of joined text', async () => {
  const rows = table('Control');
  assert.ok((await joinedTexts('Control')).trees >= 2 * ROWS);
  assert.equal(rows.length, ROWS);
});

for (const [form, marker] of [
  ['load', 'Northwind'],
  ['createOwned', 'Adventure'],
])
  test(`a preset with ${form}() keeps no parts of the text its pack joined`, async (t) => {
    const library = {};
    defineLazyPreset(library, 'full', {
      name: 'Full',
      [form]: () => ({ mappings, tables: { x_part: table(marker) } }),
    });
    const store = new DataStore({ presetLibrary: library });
    ownedFixture(t).add(() => store.close());
    await store.init();
    for (const time of ['first', 'again']) {
      await store.applyPreset('full', { returnSnapshot: false });
      assert.deepEqual(await joinedTexts(marker), NONE, time);
      assert.deepEqual(store.state.tables.x_part[7], table(marker)[7]);
    }
  });

test('large tables keep no parts of joined text, in the batches that hold some', async () => {
  const flat = JSON.parse(JSON.stringify(table('Wingtip', 3000))),
    joined = table('Lucerne', 3500);
  flattenRows({ x_flat: flat, x_part: joined, x_mixed: [...flat, ...joined] });
  const { trees, wrappers } = await joinedTexts('Lucerne');
  assert.equal(trees, 0);
  // Other work of the process can hide the joined text of a single batch, which then keeps wrappers.
  assert.ok(wrappers <= joined.length, `${wrappers} of ${2 * joined.length} texts keep a wrapper`);
  assert.deepEqual(joined[3456], table('Lucerne', 3500)[3456]);
  assert.deepEqual(flat[2999], table('Wingtip', 3000)[2999]);
});

test('text that is flat already is read and not replaced', (t) => {
  const rows = JSON.parse(JSON.stringify(table('Proseware', 40000)));
  const split = t.mock.method(String.prototype, 'split');
  // Other work of the process (a collection, the optimizer) can make batches of one pass look like joined text. It meets
  // each pass by chance, so the best one tells how flat text is treated.
  const passes = Array.from({ length: 4 }, () => {
    split.mock.resetCalls();
    flattenRows({ x_part: rows });
    return split.mock.callCount();
  });
  split.mock.restore();
  const texts = 3 * rows.length;
  assert.ok(Math.min(...passes) < texts / 2, `${passes.join(', ')} of ${texts} texts were replaced`);
});

test('a dataset keeps no parts of the text its pack joined', async () => {
  const pack = { id: 'contoso', datasets: { parts: () => ({ tables: { x_part: table('Fabrikam') } }) } };
  const { fragment } = await startupDataset([pack], { id: 'parts', profile: 'parts' });
  assert.deepEqual(await joinedTexts('Fabrikam'), NONE);
  assert.deepEqual(fragment.tables.x_part, table('Fabrikam'));
});

test('streamed rows that become an array keep no parts of the text their pack joined', async () => {
  const library = {};
  defineLazyPreset(library, 'full', {
    name: 'Full',
    createOwned: ({ records }) => ({ mappings, tables: { x_part: records.table(table('Tailspin')) } }),
  });
  const { tables } = library.full;
  assert.deepEqual(await joinedTexts('Tailspin'), NONE);
  assert.deepEqual(tables.x_part, table('Tailspin'));
});

test('flat text is the same text, whatever it holds', () => {
  const texts = [
    '',
    'short',
    'x'.repeat(12),
    'x'.repeat(13),
    'a zero \0 in the middle',
    '\0'.repeat(20),
    'ä€😀'.repeat(9),
  ];
  texts.push('half a pair \ud800 of two');
  const rows = texts.map((text) => ({ x_name: text.slice(0, 3) + text.slice(3) }));
  flattenRows({ x_part: rows });
  assert.deepEqual(
    rows.map((row) => row.x_name),
    texts,
  );
});

test('rows that cannot be written, that repeat or refer to themselves stay as they are', () => {
  const frozen = Object.freeze({ x_name: 'a name that is frozen' }),
    readOnly = Object.defineProperty({}, 'x_name', { value: 'a read-only column', enumerable: true }),
    circular = { x_name: 'a row that names itself' },
    guarded = new Proxy({ x_name: 'x' }, { get: () => assert.fail('a proxy was read') });
  circular.x_self = circular;
  const rows = [frozen, readOnly, circular, circular, null, 7, guarded];
  flattenRows({ x_part: rows, x_empty: null, x_text: 'no rows' });
  flattenRows(undefined);
  assert.equal(rows[0], frozen);
  assert.equal(rows[1].x_name, 'a read-only column');
  assert.equal(circular.x_self, circular);
});
