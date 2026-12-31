// @test-kind contract: the copies of one process into one folder take turns, each ends whole and one that fails gives its turn on; how a copy waits for another is Paqvilo's own design
// lib/state-copy.mjs lets one copy at a time into a folder. A copy of the same process waits for the one before it to
// release the folder (claimFolder), not for a timer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { copyStateFiles } from '../lib/state-copy.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

async function source(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-copy-turns-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const state = emptyState();
  state.mappings.x_item = { entitySet: 'x_items', idColumn: 'x_itemid', nameColumn: 'x_name' };
  state.tables.x_item = [{ x_itemid: 'item-1', x_name: 'Kept' }];
  const stateFile = path.join(dir, 'source', 'state.json');
  const store = await new DataStore({ state, file: stateFile }).init();
  await store.transact(() => {
    store.state.tables.x_item.push({ x_itemid: 'item-2', x_name: 'Saved' });
  });
  await store.close?.();
  return { dir, stateFile };
}

test('copies into one folder that begin together each end whole', async (t) => {
  const { dir, stateFile } = await source(t);
  const names = ['first', 'second', 'third', 'fourth'];
  await Promise.all(names.map((name) => copyStateFiles(stateFile, path.join(dir, 'copies', `${name}.json`))));
  for (const name of names)
    assert.deepEqual(
      (await readStateFile(path.join(dir, 'copies', `${name}.json`))).tables.x_item.map((row) => row.x_name),
      ['Kept', 'Saved'],
    );
  assert.deepEqual(
    (await fs.readdir(path.join(dir, 'copies'))).filter((name) => name.includes('.copying')),
    [],
    'no staging folder stays',
  );
});

test('a copy that is refused in its turn gives the folder to the one behind it', async (t) => {
  const { dir, stateFile } = await source(t);
  const taken = path.join(dir, 'copies', 'taken.json');
  await copyStateFiles(stateFile, taken);
  const before = await fs.readFile(taken);
  // The first of these finds its destination taken while it holds the folder; the second waits behind it.
  const [refused, copied] = await Promise.allSettled([
    copyStateFiles(stateFile, taken),
    copyStateFiles(stateFile, path.join(dir, 'copies', 'free.json')),
  ]);
  assert.deepEqual([refused.status, refused.reason?.code], ['rejected', 'StateFileExists']);
  assert.equal(copied.status, 'fulfilled', String(copied.reason?.message));
  assert.equal((await fs.readFile(taken)).equals(before), true);
  assert.equal((await readStateFile(path.join(dir, 'copies', 'free.json'))).tables.x_item.length, 2);
  // The folder is free again: the next copy goes in.
  await copyStateFiles(stateFile, path.join(dir, 'copies', 'next.json'));
});
