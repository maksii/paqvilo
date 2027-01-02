// @test-kind contract: reading a wide table does work in proportion to its columns and answers every byte as before (mirage/docs/runtime-performance.md)
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { orderAnnotations } from '../lib/dataverse-odata.mjs';
import { wideAnswers, wideTable } from './support/wide-table.mjs';

// Written by the code before the rows were searched and ordered in one pass. After a change that is meant to alter an
// answer, write `JSON.stringify(await wideAnswers(), null, 2)` to the file again and review its difference.
const RECORDED = new URL('./fixtures/wide-table-answers.json', import.meta.url);

test('reads of a table with columns of every kind answer the same bytes', async () => {
  const recorded = JSON.parse(await fs.readFile(RECORDED, 'utf8'));
  const answers = await wideAnswers();
  assert.deepEqual(Object.keys(answers), Object.keys(recorded));
  for (const [name, { status, body }] of Object.entries(recorded)) {
    assert.equal(answers[name].status, status, name);
    assert.equal(answers[name].body, body, name);
  }
});

/** The names of the keys, in the order that the first version of orderAnnotations gave them. */
function referenceOrder(object) {
  const keys = Object.keys(object);
  const out = [];
  const emit = (key) => {
    if (keys.includes(key) && !out.includes(key)) out.push(key);
  };
  const next = '@odata.nextLink';
  ['@odata.context', '@odata.type', '@odata.id', '@odata.etag', '@odata.editLink'].forEach(emit);
  const operations = keys.filter((key) => key.startsWith('#Microsoft.Dynamics.CRM.'));
  const linked = keys.includes('@odata.editLink');
  if (!linked) operations.forEach(emit);
  emit('@odata.count');
  keys.filter((key) => key.startsWith('@') && key !== next).forEach(emit);
  const expanded = linked ? keys.filter((key) => keys.includes(`${key}@odata.navigationLink`)) : [];
  const names = keys.filter((key) => !key.includes('@') && !operations.includes(key) && !expanded.includes(key));
  const links = keys.filter(
    (key) => linked && /@odata\.(?:association|navigation)Link$/.test(key) && !expanded.includes(key.split('@')[0]),
  );
  for (const key of [...names, ...links, ...expanded]) {
    keys.filter((item) => item.startsWith(`${key}@`) && item !== `${key}${next}`).forEach(emit);
    emit(key);
    emit(`${key}${next}`);
  }
  keys.filter((key) => key !== next && !operations.includes(key)).forEach(emit);
  operations.forEach(emit);
  emit(next);
  return out;
}

test('annotations keep their place, whatever the order and the names of the keys', () => {
  const keys = [
    '@odata.context',
    '@odata.etag',
    '@odata.count',
    '@odata.nextLink',
    '@odata.editLink',
    '@Example.note',
    '#Microsoft.Dynamics.CRM.Run',
    'größe',
    'größe@Example.text',
    'größe_x',
    'größe_x@Example.text',
    'parent',
    'parent@odata.navigationLink',
    'parent@odata.associationLink',
    'children',
    'children@odata.nextLink',
    'children@odata.navigationLink',
    'other@odata.navigationLink',
    'other@odata.navigationLink@Example.text',
    'alone@Example.text',
  ];
  // Every rotation, forwards and backwards, with one key left out in turn: a fixed set of 800 shapes.
  for (const order of [keys, keys.toReversed()])
    for (let start = 0; start < keys.length; start++)
      for (const missing of keys) {
        const shape = [...order.slice(start), ...order.slice(0, start)].filter((key) => key !== missing);
        const object = Object.fromEntries(shape.map((key, index) => [key, index]));
        const ordered = orderAnnotations(object);
        assert.deepEqual(Object.keys(ordered), referenceOrder(object));
        assert.deepEqual(ordered, object);
      }
});

test('a table twice as wide takes about twice the work for each row', async (t) => {
  // The searches of a row's keys are string comparisons: counted, so that a busy computer does not matter.
  const comparisons = async (columns) => {
    const table = await wideTable({ columns, rows: 10 });
    try {
      await table.read({ path: 'x_wides' });
      const counted = ['startsWith', 'split', 'includes', 'indexOf'].map((name) =>
        t.mock.method(String.prototype, name),
      );
      const { status } = await table.read({ path: 'x_wides' });
      const calls = counted.reduce((sum, { mock }) => sum + mock.callCount(), 0);
      counted.forEach(({ mock }) => mock.restore());
      assert.equal(status, 200);
      return calls;
    } finally {
      await table.close();
    }
  };
  const [narrow, wide] = [await comparisons(70), await comparisons(140)];
  assert.ok(wide < narrow * 2.5, `${narrow} comparisons for 70 columns, ${wide} for 140`);
});
