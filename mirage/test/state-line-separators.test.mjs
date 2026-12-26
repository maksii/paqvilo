// @test-kind contract: a journaled state file holds any text a record can have, and a damaged one is still refused (mirage/docs/state-storage.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const TEXT = 'one\u2028two\u2029three';
const LONG = TEXT.repeat(20_000); // written in several records of one entry
const seed = (name = 'plain') => ({
  settings: { permissionMode: 'permissive', note: name },
  mappings: { item: { idColumn: 'itemid', entitySet: 'items', label: name } },
  tables: {
    item: [
      { itemid: 'one', name },
      { itemid: 'two', name: 'plain' },
    ],
  },
});
const admin = { admin: true };

async function journal(t, state) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-separators-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');
  const open = async (options = {}) => {
    const store = await new DataStore({ file, persistence: { journalThresholdBytes: 0 }, ...options }).init();
    ownedFixture(t).add(() => store.close());
    return store;
  };
  return { file, open, store: await open({ state }) };
}
const rename = (store, name, id = 'one') => store.update('item', id, { name }, admin);
const nameOf = (state) => state.tables.item[0].name;

for (const [label, text] of [
  ['a short value', TEXT],
  ['a value of several records', LONG],
]) {
  test(`${label} with U+2028 and U+2029 reads back from the checkpoint`, async (t) => {
    const { file, open, store } = await journal(t, seed(text));
    await store.close();
    const state = await readStateFile(file);
    assert.equal(nameOf(state), text);
    assert.equal(state.settings.note, text);
    assert.equal(state.mappings.item.label, text);
    const again = await open();
    await rename(again, 'after', 'two');
    await again.close();
    assert.deepEqual(
      (await readStateFile(file)).tables.item.map(({ name }) => name),
      [text, 'after'],
    );
  });

  test(`${label} with U+2028 and U+2029 reads back from the last and from an earlier transaction`, async (t) => {
    const { file, open, store } = await journal(t, seed());
    await rename(store, text);
    await store.close();
    assert.equal(nameOf(await readStateFile(file)), text);
    const again = await open();
    assert.equal(nameOf(again.state), text);
    await rename(again, 'later', 'two');
    await again.close();
    assert.deepEqual(
      (await readStateFile(file)).tables.item.map(({ name }) => name),
      [text, 'later'],
    );
  });
}

test('selected sections of a journal are read past table rows with U+2028', async (t) => {
  const { file, store } = await journal(t, seed(LONG));
  await rename(store, TEXT);
  await store.close();
  assert.deepEqual(Object.keys(await readStateFile(file, { sections: ['settings'] })), ['settings']);
});

test('a torn transaction with U+2028 is dropped, and a damaged committed one is refused', async (t) => {
  const { file, store } = await journal(t, seed());
  await rename(store, TEXT);
  const committed = await fs.readFile(file);
  await rename(store, `torn ${TEXT}`);
  await store.close();
  const whole = await fs.readFile(file);
  for (const size of [whole.length - 1, whole.length - 20, committed.length + 60]) {
    await fs.writeFile(file, whole.subarray(0, size));
    assert.equal(nameOf(await readStateFile(file)), TEXT, `cut at ${size}`);
  }
  // One byte of the first transaction's text is changed, with a committed transaction after it.
  const damaged = Buffer.from(whole);
  damaged[damaged.indexOf('two\u2029three')] = 0x22;
  await fs.writeFile(file, damaged);
  await assert.rejects(readStateFile(file), { code: 'StateIntegrity' });
});
