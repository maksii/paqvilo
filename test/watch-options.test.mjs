// @test-kind contract: a Windows folder mounted into Linux (a Docker Desktop container, /mnt/c in WSL) reports no edits made on Windows, so it is polled
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { watchOptions } from '../lense/watch-options.mjs';

const mounts = (polled) => (folder) => {
  if (path.basename(folder) === 'missing') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  return { type: folder.startsWith(path.resolve(polled)) ? 0x01021997 : 0xef53 };
};

test('only a root on a Windows mount is polled, also one that does not exist yet', () => {
  const options = { ignoreInitial: true };
  const at = (roots, platform = 'linux') => watchOptions(roots, options, { platform, statfs: mounts('/project') });
  const polled = { ignoreInitial: true, usePolling: true, interval: 1000, binaryInterval: 3000 };
  assert.deepEqual(at(['/native', '/project/portal']), polled);
  assert.deepEqual(at(new Set(['/project/missing'])), polled);
  assert.equal(at(['/native', '', undefined]), options);
  assert.equal(at(['/missing']), options);
  assert.equal(at(['/project/portal'], 'darwin'), options);
  assert.equal(at(['/project/portal'], 'win32'), options);
});
