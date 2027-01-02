// @test-kind contract: a persona copy takes a fraction of the memory of its state, because it holds the same text as the runtime that opened it only once (mirage/docs/runtime-performance.md)
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compactRow } from '../lib/json-text.mjs';
import { DataStore } from '../lib/data.mjs';
import { StateStorage } from '../lib/state-storage.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const HEAP = fileURLToPath(new URL('./support/persona-copy-heap.mjs', import.meta.url));

async function folder(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'persona-heap-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
async function heap(t, rows) {
  const { NODE_V8_COVERAGE: _coverage, ...env } = process.env;
  const args = ['--expose-gc', HEAP, await folder(t), String(rows)];
  return JSON.parse((await promisify(execFile)(process.execPath, args, { env })).stdout);
}

test('each persona copy adds less than half the size of its state to the heap', async (t) => {
  // Beside a small state the runtime itself is what a copy takes: the difference is what the rows take.
  const small = await heap(t, 100),
    large = await heap(t, 8100),
    state = large.state - small.state;
  assert.ok(state > 5_000_000, `${state} bytes of state`);
  for (const [index, name] of ['first', 'second'].entries()) {
    const ratio = (large.copies[index] - small.copies[index]) / state;
    assert.ok(ratio < 0.5, `the ${name} copy takes ${ratio.toFixed(2)} times the size of the state`);
  }
});

test('a row read beside the same row in memory reads as its text says and shares no object with it', () => {
  const cases = [
    [
      '{"a":"a longer text","b":1,"c":{"id":"one","list":[{"x":"deep"}]}}',
      { a: 'a longer text', b: 1, c: { id: 'one', list: [{ x: 'deep' }] } },
    ],
    ['{"a":"new","b":2,"c":null}', { a: 'old', b: 1, c: { id: 'one' } }],
    ['{"a":{"id":"one"},"b":[1]}', { a: 'text', b: { 0: 1 } }],
    ['{"b":1,"a":2}', { a: 2, b: 1 }],
    ['{"a":1}', { a: 1, b: 'more' }],
    ['{"a":1,"b":"more"}', { a: 1 }],
    ['{"a":-0}', { a: 0 }],
    ['{"a":1}', { a: 1, [Symbol('note')]: true }],
    ['{"__proto__":{"a":"own"},"b":"text"}', JSON.parse('{"__proto__":{"a":"own"},"b":"text"}')],
    ['{"a":"text"}', undefined],
    ['{"a":"text"}', ['text']],
    ['["text"]', { 0: 'text' }],
    ['null', { a: 1 }],
  ];
  const objects = (value, found = new Set()) => {
    if (value === null || typeof value !== 'object' || found.has(value)) return found;
    found.add(value);
    for (const key of Object.keys(value)) objects(value[key], found);
    return found;
  };
  for (const [text, known] of cases) {
    const before = structuredClone(known && { ...known, [Symbol.iterator]: undefined }),
      row = compactRow(JSON.parse(text), known);
    assert.deepEqual(row, JSON.parse(text), text);
    assert.equal(JSON.stringify(row), JSON.stringify(JSON.parse(text)), text);
    assert.deepEqual(Object.getOwnPropertySymbols(row ?? {}), [], text);
    assert.equal(objects(row).intersection(objects(known)).size, 0, text);
    assert.deepEqual(structuredClone(known && { ...known }), before, text);
  }
  assert.ok(Object.is(compactRow({ a: -0 }, { a: 0 }).a, -0));
});

test('a state file reads the same beside the state it is a copy of, also after rows moved and beside another state', async (t) => {
  const file = path.join(await folder(t), 'state.json');
  const rows = Array.from({ length: 30 }, (_, n) => ({
    itemid: `item-${n}`,
    name: `A longer invented name ${n}`,
    ...(n % 3 ? { parent: { id: `item-${n - 1}`, name: `Parent of ${n}` } } : { extra: n }),
  }));
  const store = await new DataStore({
    file,
    persistence: { journalThresholdBytes: 0 },
    state: { mappings: { item: { idColumn: 'itemid', entitySet: 'items' } }, tables: { item: rows } },
  }).init();
  const reads = async (known) => {
    const plain = await new StateStorage(file).load(),
      kept = JSON.stringify(known),
      beside = await new StateStorage(file).load({ known });
    assert.equal(JSON.stringify(beside), JSON.stringify(plain));
    assert.equal(JSON.stringify(known), kept);
    for (const [index, row] of beside.tables.item.entries()) assert.notEqual(row, known.tables?.item?.[index]);
  };
  await reads(store.state);
  await store.remove('items', 'item-4', { admin: true });
  await store.update(
    'items',
    'item-9',
    { name: 'Changed', parent: { id: 'item-1', name: 'Another' } },
    { admin: true },
  );
  await store.create('items', { itemid: 'item-new', name: 'New' }, { admin: true });
  await reads(store.state);
  await reads({ tables: { item: rows.toReversed() } });
  await reads({});
});
