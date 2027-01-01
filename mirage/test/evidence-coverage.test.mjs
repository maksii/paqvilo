// @test-kind contract: the implementation digest covers exactly what the published package ships of the mirage folder (package.json `files`), a rule the repository owner set
// lib/evidence.mjs leaves the unshipped folders of mirage out by name (UNSHIPPED_IMPLEMENTATION_FOLDERS). A folder or file
// added to mirage that the package does not ship would enter the digest of a checkout alone: this test names it. Which
// folders the digest leaves out is observed on a small tree with the same folder names. The entries are those the
// repository holds: a file that only this checkout has (one the system or a tool left, an ignored one) is no part of a
// change. Where Git lists nothing for the folder (no Git, no repository), every entry on disk counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { implementationSourceFingerprint } from '../lib/evidence.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const toolkit = fileURLToPath(new URL('../../', import.meta.url));
// What every fingerprint leaves out (lib/evidence.mjs excludedEntry): local state, dependencies and links.
const NEVER_HASHED = ['.git', '.portalconfig', 'node_modules', '.paqvilo'];

// The folders among `names` that the implementation digest of a tree leaves out: a file changed in one changes nothing.
/** The names in the mirage folder that the index of the repository holds a file under, or null where Git lists none. */
function trackedEntries() {
  const listed = spawnSync('git', ['ls-files', '-z', '--', 'mirage'], { cwd: toolkit, encoding: 'utf8' });
  if (listed.status !== 0 || !listed.stdout) return null;
  return new Set(
    listed.stdout
      .split('\0')
      .filter(Boolean)
      .map((file) => file.split('/')[1]),
  );
}

async function foldersLeftOut(t, names) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'evidence-coverage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'server.mjs'), 'export {};');
  for (const name of names) {
    await fs.mkdir(path.join(root, name));
    await fs.writeFile(path.join(root, name, 'file.mjs'), 'first');
  }
  const leftOut = [];
  let digest = await implementationSourceFingerprint(root);
  for (const name of names) {
    await fs.writeFile(path.join(root, name, 'file.mjs'), 'second');
    const next = await implementationSourceFingerprint(root);
    if (next === digest) leftOut.push(name);
    digest = next;
  }
  return leftOut;
}

test('every folder and file of mirage is shipped or left out of the implementation digest by name', async (t) => {
  const { files } = JSON.parse(await fs.readFile(path.join(toolkit, 'package.json'), 'utf8'));
  const ofMirage = files.filter((entry) => entry.startsWith('mirage/')).map((entry) => entry.slice('mirage/'.length));
  const shippedFolders = ofMirage.filter((entry) => entry.endsWith('/')).map((entry) => entry.slice(0, -1));
  const shippedFiles = ofMirage
    .filter((entry) => !entry.endsWith('/'))
    .map((entry) => {
      assert.ok(!entry.includes('/'), `${entry}: this test reads the patterns of the folder itself`);
      const [before, after, ...more] = entry.split('*');
      assert.equal(more.length, 0, `${entry}: at most one wildcard`);
      return after === undefined
        ? (name) => name === before
        : (name) => name.length >= before.length + after.length && name.startsWith(before) && name.endsWith(after);
    });
  assert.ok(shippedFolders.includes('lib') && shippedFiles.some((shipped) => shipped('server.mjs')));

  const tracked = trackedEntries();
  const entries = (await fs.readdir(path.join(toolkit, 'mirage'), { withFileTypes: true })).filter(
    (entry) => !entry.isSymbolicLink() && !NEVER_HASHED.includes(entry.name) && (tracked?.has(entry.name) ?? true),
  );
  const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const leftOut = await foldersLeftOut(t, folders);
  const hashed = folders.filter((name) => !leftOut.includes(name));
  assert.deepEqual(
    hashed.filter((name) => !shippedFolders.includes(name)),
    [],
    'a folder of mirage that package.json `files` does not ship is in the implementation digest: ship it, or add it to UNSHIPPED_IMPLEMENTATION_FOLDERS',
  );
  assert.deepEqual(
    leftOut.filter((name) => shippedFolders.includes(name)),
    [],
    'a shipped folder is left out of the implementation digest',
  );
  assert.deepEqual(
    shippedFolders.filter((name) => !folders.includes(name)),
    [],
    'package.json `files` names a folder that mirage does not have',
  );
  assert.deepEqual(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((name) => !shippedFiles.some((shipped) => shipped(name))),
    [],
    'a file of mirage that package.json `files` does not ship is in the implementation digest',
  );
});
