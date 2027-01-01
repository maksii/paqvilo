// @test-kind contract: a reload that could not read its files is asked for again without another file event, at growing intervals and then only once a held file is released.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSourceRetry, heldFileError, heldFiles, heldFilesSync } from '../lense/source-retry.mjs';
import { retriedReload } from '../lense/commands/model-driven.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { holdFile } from './helpers/held-file.mjs';

async function folder(t, ...names) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'source-retry-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = names.map((name) => path.join(dir, name));
  for (const file of files) await fs.writeFile(file, 'one');
  return { dir, files };
}
/** Resolves once `count` further calls of the returned function were made. */
function calls() {
  let made = 0,
    wanted = null;
  const call = () => {
    made++;
    if (made === wanted?.count) wanted.resolve();
  };
  const reached = (count) => {
    wanted = { count, ...Promise.withResolvers() };
    if (made >= count) wanted.resolve();
    return wanted.promise;
  };
  return { call, reached, made: () => made };
}

test('only existing files that refuse to be read are held', async (t) => {
  const { dir, files } = await folder(t, 'free.yml', 'busy.yml', 'part.yml');
  const release = holdFile(t, files[1]);
  // A lock on a part of the file: it can be opened.
  holdFile(t, files[2], { code: 'EACCES', at: 'read' });
  assert.deepEqual(await heldFiles([dir, ...files, path.join(dir, 'missing.yml')]), [
    { file: files[1], code: 'EBUSY' },
    { file: files[2], code: 'EACCES' },
  ]);
  const whole = [dir, files[0], files[1], path.join(dir, 'missing.yml')];
  assert.deepEqual(heldFilesSync(whole), [{ file: files[1], code: 'EBUSY' }]);
  release();
  assert.deepEqual([await heldFiles(whole), heldFilesSync(whole)], [[], []]);
  // Windows refuses to open a folder with the code of a held file.
  holdFile(t, dir, { code: 'EPERM' });
  assert.deepEqual([await heldFiles([dir]), heldFilesSync([dir])], [[], []]);
  const error = heldFileError([
    { file: 'a.yml', code: 'EBUSY' },
    { file: 'b.yml', code: 'EBUSY' },
  ]);
  assert.equal(error.code, 'SOURCE_FILE_HELD');
  assert.match(error.message, /^a\.yml and 1 more cannot be read now \(EBUSY\).*previous sources stay in force/);
});

test(
  'a named pipe among the files is no held file, and nobody waits for its writer',
  { skip: process.platform === 'win32' && 'Windows has no named pipes in the file system' },
  async (t) => {
    const { dir } = await folder(t);
    const pipe = path.join(dir, 'pipe.yml');
    execFileSync('mkfifo', [pipe]);
    assert.deepEqual([await heldFiles([pipe]), heldFilesSync([pipe])], [[], []]);
  },
);

test('a failed reload is asked for again at growing intervals, and a success starts over', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = t.mock.fn();
  const retry = createSourceRetry({ run, files: () => [], delays: [250, 500] });
  t.after(() => retry.close());
  await retry.failed();
  assert.equal(retry.pending, true);
  t.mock.timers.tick(249);
  assert.equal(run.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(run.mock.callCount(), 1);
  await retry.failed();
  t.mock.timers.tick(499);
  assert.equal(run.mock.callCount(), 1);
  assert.equal(retry.waits, false, 'the last attempt does not wait for a held file');
  t.mock.timers.tick(1);
  assert.equal(run.mock.callCount(), 2);
  // No file is held: only an edit can help now, and that is an event.
  await retry.failed();
  assert.equal(retry.pending, false);
  retry.succeeded();
  await retry.failed();
  t.mock.timers.tick(250);
  assert.equal(run.mock.callCount(), 3);
  await retry.failed();
  retry.started();
  t.mock.timers.tick(10_000);
  assert.equal(run.mock.callCount(), 3, 'a reload that began meanwhile is the attempt');
});

test('a file that stays held is only looked at, and read once it is released', async (t) => {
  const { files } = await folder(t, 'busy.yml');
  const release = holdFile(t, files[0]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { call, reached, made } = calls();
  const looked = calls();
  const retry = createSourceRetry({
    run: call,
    files: () => {
      looked.call();
      return files;
    },
    delays: [],
    heldDelay: 30_000,
  });
  t.after(() => retry.close());
  await retry.failed();
  assert.equal(looked.made(), 1);
  t.mock.timers.tick(30_000);
  // A look is still to come as the wait for it was: what waits for the sources does not take it for the end.
  assert.equal(retry.pending, true);
  assert.deepEqual([looked.made(), made()], [2, 0]);
  // The next look is armed once this one has found the file still held.
  const nextLook = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(retry.pending, true);
    t.mock.timers.tick(30_000);
  };
  while (looked.made() < 3) await nextLook();
  assert.equal(made(), 0);
  release();
  // The look under way had found the file held; the one after it finds it free.
  await nextLook();
  await reached(1);
  // Held when the reload began, and released before it ended: it is still to be read.
  await retry.failed([{ file: files[0], code: 'EBUSY' }]);
  assert.equal(retry.pending, true);
});

test('a look that cannot list its files is not left pending', async (t) => {
  const retry = createSourceRetry({
    run() {},
    files() {
      throw new Error('unlisted');
    },
    delays: [],
  });
  t.after(() => retry.close());
  await assert.rejects(retry.failed([]), /unlisted/);
  // What waits for the sources ends: no look is still to come.
  assert.equal(retry.pending, false);
});

test('a model-driven reload waits for a held file, says so once and reads it after its release', async (t) => {
  const { files } = await folder(t, 'busy.js', 'free.js');
  const release = holdFile(t, files[0]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved = new Set(files),
    errors = [],
    read = [];
  let running;
  const retry = createSourceRetry({ run: () => (running = reload()), files: () => [...saved], delays: [250, 500] });
  t.after(() => retry.close());
  const reload = retriedReload({
    saved,
    retry,
    onError: (error) => errors.push(error.code),
    reload: async () => {
      read.push([...saved].map((file) => path.basename(file)));
      saved.clear();
    },
  });
  await reload();
  t.mock.timers.tick(250);
  await running;
  assert.deepEqual([errors, read], [['SOURCE_FILE_HELD'], []]);
  assert.deepEqual([...saved], files);
  // The last attempt goes on without the held file, which stays to be read.
  t.mock.timers.tick(500);
  await running;
  assert.deepEqual([read.length, [...saved]], [1, [files[0]]]);
  release();
  running = null;
  t.mock.timers.tick(30_000);
  while (!running) await new Promise((resolve) => setImmediate(resolve));
  await running;
  assert.deepEqual(read.at(-1), ['busy.js']);
  assert.equal(saved.size, 0);
  assert.equal(retry.pending, false);
});
