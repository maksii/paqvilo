// @test-kind contract: a store finds the folder of its state file and of its record pages once per file, and a save still answers a removed folder, another file and a later records folder as a save that looks every time.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readStateFile } from '../lib/state-storage.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { releaseWriterLock, takeWriterLock } from '../lib/transactional-files.mjs';
import { lockHost } from '../../lense/process-identity.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const itemState = () => {
  const state = emptyState();
  state.mappings.x_item = { idColumn: 'x_itemid', entitySet: 'x_items' };
  state.tables.x_item = [{ x_itemid: 'one', name: 'Original' }];
  return state;
};
const rename = (store, name) => store.update('x_items', 'one', { name }, { admin: true });
const namesIn = async (file) => (await readStateFile(file)).tables.x_item.map((row) => row.name);
const outcome = (work) =>
  work.then(
    () => 'saved',
    (error) => error.code ?? error.name,
  );

for (const mode of ['checkpoint', 'journal']) {
  const persistence = { journalThresholdBytes: mode === 'journal' ? 0 : 1024 * 1024 };

  test(`every ${mode} save reaches the file, and a save after the folder was removed reports the lost file`, async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-save-target-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const folder = path.join(root, 'made', 'by-the-store'),
      file = path.join(folder, 'state.json');
    const store = await new DataStore({ file, state: itemState(), persistence }).init();
    await store.save();
    for (const name of ['First', 'Second', 'Third']) {
      await rename(store, name);
      assert.equal(store.lastSave.mode, mode);
      assert.deepEqual(await namesIn(file), [name]);
    }
    await fs.rm(folder, { recursive: true, force: true });
    // The folder is made again and the writer lock taken: the save then finds its file gone, as it always did.
    assert.equal(await outcome(rename(store, 'After removal')), 'StateConflict');
    assert.equal((await fs.stat(folder)).isDirectory(), true, 'the folder is made again');
    assert.deepEqual(await fs.readdir(folder), [], 'no lock and no temporary file stay');
    assert.equal(store.state.tables.x_item[0].name, 'Third', 'the refused write is rolled back');
    assert.equal(await outcome(rename(store, 'Again')), 'StateConflict', 'the next save answers the same');
    assert.deepEqual(await fs.readdir(folder), []);
    store.close();
  });

  test(`a ${mode} store bound to another file saves beside that file`, async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-save-target-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const first = path.join(root, 'first', 'state.json'),
      second = path.join(root, 'second', 'nested', 'state.json');
    const store = await new DataStore({ file: first, state: itemState(), persistence }).init();
    await store.save();
    await rename(store, 'In the first');
    const other = await new DataStore({ file: second, state: itemState(), persistence }).init();
    await other.save();
    await rename(other, 'In the second');
    await rename(store, 'First again');
    assert.deepEqual(await namesIn(first), ['First again']);
    assert.deepEqual(await namesIn(second), ['In the second']);
    assert.deepEqual((await fs.readdir(path.dirname(first))).sort(), (await fs.readdir(path.dirname(second))).sort());
    store.close();
    other.close();
  });
}

test('a lock record names the host of this process, the same for every commit', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-save-target-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const expected = `${process.platform}/${os.hostname()}`;
  assert.equal(lockHost(), expected);
  assert.equal(lockHost(), expected);
  const file = path.join(root, 'state.json');
  for (let commit = 0; commit < 2; commit++) {
    const taken = await takeWriterLock(file);
    assert.equal(JSON.parse(taken.text).host, expected);
    assert.equal(JSON.parse(await fs.readFile(`${file}.lock`, 'utf8')).host, expected);
    await releaseWriterLock(file, taken);
  }
});
