// @test-kind security: a file is judged and read through one open file, so that what replaces its path in between is never read in its place; the sources are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readIfPresent } from '../../lense/local-file.mjs';
import { readFileBelow } from '../lib/corrections.mjs';
import { provenNames } from '../lib/harmless-values.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const NAME = 'Orders/Region';
const SHOWN = `<h1>{{ settings['${NAME}'] }}</h1>`;
const MAX_FILE = 64 * 1024 * 1024;

async function folderOf(t, files) {
  const folder = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'single-read-')));
  ownedFixture(t).remove(() => fs.rm(folder, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(folder, name), text);
  return folder;
}
// A page of the hosted site prints the name, which proves it. The sources in the folder can only count against it.
const proven = async (folder) => {
  const markup = [{ place: 'home', text: SHOWN }];
  const renderedOf = (places) => new Set(places);
  return [...(await provenNames({ names: [NAME], markup, renderedOf, folders: [folder] })).keys()];
};

/** Runs `change` once, right after the first look at `file`, whether that is a check of the path or its opening. */
function afterFirstLook(t, file, change) {
  let isChanged = false;
  for (const method of ['stat', 'open']) {
    const original = fs[method];
    t.mock.method(fs, method, async (...args) => {
      const result = await original.apply(fs, args);
      if (args[0] === file && !isChanged) {
        isChanged = true;
        await change();
      }
      return result;
    });
  }
}

test('a source is read in full or proves nothing', async (t) => {
  const folder = await folderOf(t, { 'page.html': SHOWN });
  assert.deepEqual(await proven(folder), [NAME.toLowerCase()]);
  const other = path.join(folder, 'other.html');
  await fs.writeFile(other, 'a');
  await fs.truncate(other, MAX_FILE + 1);
  assert.deepEqual(await proven(folder), [], 'a file above the limit');
  await fs.rm(other);
  await fs.writeFile(path.join(folder, 'other.zip'), 'a');
  assert.deepEqual(await proven(folder), [], 'an archive');
  await fs.rm(path.join(folder, 'other.zip'));
  // A junction on Windows, where a link to a folder needs no right.
  await fs.symlink(await folderOf(t, {}), path.join(folder, 'link'), 'junction');
  assert.deepEqual(await proven(folder), [], 'a link');
  await fs.rm(path.join(folder, 'link'));
  // A link to a file needs a right on Windows. Read through the link, this one would count against nothing.
  if (process.platform !== 'win32') {
    await fs.symlink(path.join(await folderOf(t, { 'next.html': SHOWN }), 'next.html'), path.join(folder, 'link.html'));
    assert.deepEqual(await proven(folder), [], 'a link to a file');
    await fs.rm(path.join(folder, 'link.html'));
  }
  assert.deepEqual(await proven(folder), [NAME.toLowerCase()]);
});

// Windows does not rename over a file that is open.
const swap = { skip: process.platform === 'win32' && 'an open file cannot be replaced on Windows' };

test('a source that is replaced after its size was taken is read as it was', swap, async (t) => {
  const folder = await folderOf(t, { 'page.html': SHOWN });
  // A use that proves nothing: read in place of the first file, it would count against the name.
  const next = `{% assign region = settings['${NAME}'] %}`;
  const elsewhere = await folderOf(t, { 'next.html': next });
  const file = path.join(folder, 'page.html');
  afterFirstLook(t, file, () => fs.rename(path.join(elsewhere, 'next.html'), file));
  assert.deepEqual(await proven(folder), [NAME.toLowerCase()]);
  assert.equal(await fs.readFile(file, 'utf8'), next);
  assert.deepEqual(await proven(folder), [], 'the file that is there now');
});

test('a corrections file that a link replaces after its check is not read through the link', swap, async (t) => {
  const folder = await folderOf(t, { 'site.yml': 'own' });
  const elsewhere = await folderOf(t, { 'other.yml': 'outside' });
  const file = path.join(folder, 'site.yml');
  afterFirstLook(t, file, async () => {
    await fs.rm(file);
    await fs.symlink(path.join(elsewhere, 'other.yml'), file);
  });
  const refuse = (message) => assert.fail(message);
  const { real, bytes } = await readFileBelow(folder, file, refuse, 'The file');
  assert.deepEqual([real, bytes.toString()], [file, 'own']);
});

// @test-kind contract: what is no readable file is refused by name, and a missing file is null where it may be missing
test('a folder and a missing file are told from a file', async (t) => {
  const folder = await folderOf(t, { 'empty.txt': '' });
  const refuse = (message) => {
    throw new Error(message);
  };
  const read = (name) => readFileBelow(folder, path.join(folder, name), refuse, name);
  await fs.mkdir(path.join(folder, 'inner'));
  await assert.rejects(read('inner'), /^Error: inner is not a file\.$/);
  await assert.rejects(read('gone'), /^Error: gone cannot be read \(ENOENT\)\.$/);
  assert.equal((await read('empty.txt')).bytes.length, 0);
  assert.equal(readIfPresent(path.join(folder, 'empty.txt')).length, 0);
  assert.equal(readIfPresent(path.join(folder, 'gone')), null);
  assert.equal(readIfPresent(path.join(folder, 'empty.txt', 'below')), null);
  assert.throws(() => readIfPresent(folder), { code: 'EISDIR' });
});
