// @test-kind contract: a data pack file saved after the runtime loaded its packs is reported once, with the advice to restart
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { packChangeNotice, watchPackFiles } from '../lib/pack-change-notice.mjs';

/** A stand-in for fs.watch: the test fires the events of each watched folder. */
function fakeWatch() {
  const folders = new Map();
  const watch = (folder, _options, listener) => {
    if (folder.includes('unwatchable')) throw new Error('invented watch failure');
    const watcher = Object.assign(new EventEmitter(), { closed: false, close: () => void (watcher.closed = true) });
    folders.set(folder, { listener, watcher });
    return watcher;
  };
  return { folders, watch };
}

test('each saved pack file is reported once; other files and unnamed events are not', async () => {
  const { folders, watch } = fakeWatch();
  const packFolder = path.resolve('invented-project', 'pack');
  const otherFolder = path.resolve('invented-project', 'other-pack');
  const changed = [];
  const release = watchPackFiles(
    [
      path.join(packFolder, 'pack.mjs'),
      path.join(packFolder, 'second.mjs'),
      pathToFileURL(path.join(otherFolder, 'pack.mjs')).href,
      path.resolve('unwatchable', 'pack.mjs'),
      'a-bare-package-name',
      { id: 'a module object' },
    ],
    (file) => changed.push(file),
    { watch },
  );
  assert.deepEqual([...folders.keys()].sort(), [otherFolder, packFolder].sort(), 'one watch per folder');
  const { listener } = folders.get(packFolder);
  listener('change', 'plugins.mjs');
  listener('change', 'plugins.mjs');
  listener('rename', 'fixtures.json');
  listener('change', 'notes.md');
  listener('change', null);
  folders.get(otherFolder).listener('change', 'pack.mjs');
  assert.deepEqual(changed, [
    path.join(packFolder, 'plugins.mjs'),
    path.join(packFolder, 'fixtures.json'),
    path.join(otherFolder, 'pack.mjs'),
  ]);
  const closing = release();
  assert.ok([...folders.values()].every(({ watcher }) => watcher.closed));
  await closing;
});

test('a file that Mirage saved itself is not reported, and a later edit of it is', async () => {
  const { folders, watch } = fakeWatch();
  const module = path.resolve('invented-project', 'pack', 'pack.mjs');
  const changed = [];
  const questions = [];
  const isOwn = () => new Promise((resolve) => questions.push(resolve));
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const release = watchPackFiles([module], (file) => changed.push(path.basename(file)), { watch, isOwn });
  const { listener } = folders.get(path.dirname(module));
  listener('change', 'data.json');
  questions.shift()(true);
  await settled();
  assert.deepEqual(changed, []);
  // The edit comes while the save before it is looked at: the file is looked at again.
  listener('change', 'data.json');
  listener('change', 'data.json');
  assert.equal(questions.length, 1);
  questions.shift()(true);
  await settled();
  questions.shift()(false);
  await settled();
  assert.deepEqual(changed, ['data.json']);
  listener('change', 'data.json');
  listener('change', 'pack.mjs');
  assert.equal(questions.length, 1, 'a reported file is not looked at again');
  const closing = release();
  questions.shift()(false);
  await settled();
  assert.deepEqual(changed, ['data.json'], 'nothing is reported after the end of the watch');
  await closing;
});

test('closing a pack watch waits for every folder and retries only failed closes', async () => {
  const { folders, watch } = fakeWatch();
  const modules = ['first', 'second'].map((name) => path.resolve('invented-project', name, 'pack.mjs'));
  const release = watchPackFiles(modules, () => {}, { watch });
  const [{ watcher: first }, { watcher: second }] = folders.values();
  const gate = Promise.withResolvers();
  let firstCalls = 0,
    secondCalls = 0;
  first.close = async () => {
    firstCalls++;
    await gate.promise;
  };
  second.close = async () => {
    if (++secondCalls === 1) throw new Error('invented close failure');
  };
  const closing = release();
  assert.equal(release(), closing);
  assert.deepEqual([firstCalls, secondCalls], [1, 1]);
  const rejected = assert.rejects(closing, (error) => error.errors[0].message === 'invented close failure');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(release(), closing, 'the failed folder does not finish cleanup while another is still closing');
  gate.resolve();
  await rejected;
  await release();
  await release();
  assert.deepEqual([firstCalls, secondCalls], [1, 2]);
});

test('the notice names the file and says a restart applies the change', () => {
  const file = path.resolve('invented-project', 'pack', 'plugins.mjs');
  assert.deepEqual(packChangeNotice(file), {
    code: 'PACK_FILE_CHANGED',
    severity: 'warning',
    file,
    message: `The data pack file ${file} changed after this runtime loaded its packs. Packs load at startup, so the runtime still runs the code it loaded: restart Mirage to use the change.`,
  });
});
