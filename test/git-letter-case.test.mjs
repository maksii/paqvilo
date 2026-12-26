// @test-kind contract: a source file whose name differs from the one Git holds only in letter case, on a disk that ignores case, is compared under Git's name and reported under the name on disk
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { GitBaseline, fileVersions } from '../lense/git.mjs';
import { createFixture } from './fixture.mjs';

const TEXT = '<p>Hello from the banner</p>\n';
const NEXT = '<p>Hello from the new banner</p>\n';

/** A committed template; `rename` gives a part of its path another letter case on disk only. */
function portal(t, { ignoreCase = true } = {}) {
  const fx = createFixture();
  t.after(() => fx.cleanup());
  fx.write('Parts/Banner/Body.html', TEXT);
  fx.commit();
  if (!fs.existsSync(fx.file('parts/banner/body.html'))) return null;
  fx.git('config', 'core.ignorecase', String(ignoreCase));
  const rename = (from, to) => {
    fs.renameSync(fx.file(from), fx.file(`${from}-moving`));
    fs.renameSync(fx.file(`${from}-moving`), fx.file(to));
  };
  return { fx, rename };
}

const SPELLINGS = [
  ['a parent folder', 'Parts/Banner', 'Parts/banner', 'Parts/banner/Body.html'],
  ['the first folder', 'Parts', 'parts', 'parts/Banner/Body.html'],
  ['the file', 'Parts/Banner/Body.html', 'Parts/Banner/body.html', 'Parts/Banner/body.html'],
];

for (const ignoreCase of [true, false])
  for (const [name, from, to, rel] of SPELLINGS)
    test(`an edited file is compared with its baseline after ${name} changed its letter case (core.ignorecase=${ignoreCase})`, async (t) => {
      const made = portal(t, { ignoreCase });
      if (!made) return t.skip('this disk tells letter case apart');
      const { fx, rename } = made;
      rename(from, to);
      fx.write(rel, NEXT);
      const file = fx.file(rel);
      for (const read of [
        (baseline) => baseline.show(file),
        (baseline) => (baseline.preload([file]), baseline.cache.get(file)),
        async (baseline) => (await baseline.preloadAsync([file]), baseline.cache.get(file)),
      ]) {
        const baseline = new GitBaseline(fx.dir, 'HEAD');
        // Asked before the changes were listed, the name on disk is not one Git knows.
        baseline.show(file);
        assert.deepEqual([...baseline.changedFiles()], [file]);
        assert.equal(await read(baseline), TEXT);
        assert.deepEqual([...(await baseline.changedFilesAsync())], [file]);
        assert.equal((await fileVersions(fx.dir, baseline.gitFile(file))).length, 1);
      }
      return undefined;
    });

test('a save after the rename, and taking it back, are seen by a scan of the saved file alone', async (t) => {
  const made = portal(t);
  if (!made) return t.skip('this disk tells letter case apart');
  const { fx, rename } = made;
  const baseline = new GitBaseline(fx.dir, 'HEAD');
  rename('Parts/Banner', 'Parts/banner');
  assert.deepEqual([...baseline.changedFiles()], [], 'a rename alone changes no text');
  const file = fx.file('Parts/banner/Body.html');
  const scan = { sync: () => baseline.changedFiles({ files: [file] }) };
  scan.async = () => baseline.changedFilesAsync({ files: [file] });
  for (const kind of ['sync', 'async', 'async']) {
    fx.write('Parts/banner/Body.html', NEXT);
    assert.deepEqual([...(await scan[kind]())], [file], kind);
    assert.equal(baseline.show(file), TEXT);
    fx.write('Parts/banner/Body.html', TEXT);
    assert.deepEqual([...(await scan[kind]())], [], `${kind}, taken back`);
  }
  return undefined;
});

test('a read that began before the scan found the name Git knows does not make the file new', async (t) => {
  const made = portal(t);
  if (!made) return t.skip('this disk tells letter case apart');
  const { fx, rename } = made;
  rename('Parts/Banner', 'Parts/banner');
  fx.write('Parts/banner/Body.html', NEXT);
  const file = fx.file('Parts/banner/Body.html');
  const baseline = new GitBaseline(fx.dir, 'HEAD');
  const early = baseline.preloadAsync([file]);
  // The scan blocks the event loop, so the answer of the read is taken only after it.
  assert.deepEqual([...baseline.changedFiles()], [file]);
  await early;
  assert.equal(baseline.show(file), TEXT);
  return undefined;
});

test('two files whose names differ only in letter case stay two files', (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());
  fx.write('Parts/Banner.html', TEXT);
  if (fs.existsSync(fx.file('Parts/banner.html'))) return t.skip('this disk does not tell letter case apart');
  fx.git('config', 'core.ignorecase', 'false');
  fx.commit();
  fs.rmSync(fx.file('Parts/Banner.html'));
  fx.write('Parts/banner.html', NEXT);
  const baseline = new GitBaseline(fx.dir, 'HEAD');
  const names = [...baseline.changedFiles()].map((file) => path.basename(file)).sort();
  assert.deepEqual(names, ['Banner.html', 'banner.html']);
  assert.equal(baseline.show(fx.file('Parts/banner.html')), null, 'the new file has no baseline');
  assert.equal(baseline.show(fx.file('Parts/Banner.html')), TEXT);
  return undefined;
});
