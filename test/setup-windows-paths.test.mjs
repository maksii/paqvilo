// @test-kind contract: setup and the CLI answer for folders a Windows user meets: junctions, long paths, \\localhost shares and startup logs below folders with spaces.
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GitBaseline } from '../lense/git.mjs';
import { listFolders, runPreviewOperation } from '../lense/setup/preview.mjs';
import { runStep } from '../lense/setup/quick.mjs';
import { sourceStatus } from '../lense/setup/store.mjs';
import { assertPathOptions } from '../mirage/tool-options.mjs';

const windows = { skip: process.platform !== 'win32' && 'Windows paths' };
async function fixture(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-windows-paths-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}
async function longFolder(root) {
  let folder = root;
  while (folder.length < 280) folder = path.join(folder, 'deep'.repeat(10));
  await fs.mkdir(folder, { recursive: true });
  return folder;
}

test('the folder picker lists a junction to a folder and leaves out a broken one', async (t) => {
  const root = await fixture(t);
  await fs.mkdir(path.join(root, 'target', 'inner'), { recursive: true });
  await fs.mkdir(path.join(root, 'shown'));
  await fs.symlink(path.join(root, 'target'), path.join(root, 'shown', 'linked'), 'junction');
  await fs.symlink(path.join(root, 'gone'), path.join(root, 'shown', 'broken'), 'junction');
  const listed = await listFolders({ directory: root, folder: path.join(root, 'shown') });
  assert.deepEqual(
    listed.folders.map((item) => item.name),
    ['linked'],
  );
});

test('a failed start leaves no part of a startup log path with spaces in the reason', () => {
  const html = runStep({
    state: {},
    esc: (value) => String(value),
    target: { id: 'a', parts: { website: true }, solutions: [], solutionRoots: [] },
    operation: {
      state: 'failed',
      step: 'start',
      site: 'a',
      message:
        'Mirage exited before it became ready. See startup log: C:\\Users\\A B\\.paqvilo\\mirage\\logs\\start.log\nThe cause.',
    },
  });
  assert.match(html, /<p>The preview could not start\. Mirage exited before it became ready\. The cause\.<\/p>/);
});

test('Git state of a folder Windows cannot start a program in is unavailable, not a crash', windows, async (t) => {
  const folder = await longFolder(await fixture(t));
  const status = await sourceStatus(folder, { portal: true });
  assert.equal(status.gitState, 'unavailable');
  const baseline = await GitBaseline.create(folder, 'HEAD');
  assert.equal(baseline.available, false);
  assert.match(baseline.error, /longer than 258 characters/);
});

test('a preview of a settings file in such a folder is refused with the reason', windows, async (t) => {
  const folder = await longFolder(await fixture(t));
  const file = path.join(folder, 'paqvilo.config.yml');
  await fs.writeFile(
    file,
    // Port 0: the start is refused for the folder, whatever holds the default port of this machine.
    'sites:\n  a:\n    mirage:\n      port: 0\n      runtime:\n        kind: dataverse-api\n      simulation:\n        level: dry-run\n',
  );
  await assert.rejects(runPreviewOperation({ kind: 'catalogue', file, site: 'a', action: 'start' }), {
    status: 400,
    message: /longer than 258 characters/,
  });
  const bin = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
  const started = spawnSync(process.execPath, [bin, 'mirage', 'start', '--config', file, '--site', 'a', '--json'], {
    encoding: 'utf8',
  });
  assert.equal(started.status, 1);
  assert.match(JSON.parse(started.stdout).errors[0].message, /Could not start Mirage: .*longer than 258 characters/);
});

test('a path option accepts a folder on a \\\\localhost share', windows, async (t) => {
  const root = await fixture(t);
  const share = `\\\\localhost\\${root[0]}$${root.slice(2)}`;
  const readable = await fs.stat(share).then(
    () => true,
    () => false,
  );
  if (!readable) return t.skip('the administrative share is not readable here');
  assert.doesNotThrow(() => assertPathOptions({ source: share }, { source: 'dir' }));
});
