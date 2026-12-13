// @test-kind contract+security: source profiles read only existing local worktrees, preserve edits and confine component paths.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { GitBaseline, blobText, fileVersions, gitDirectories, gitHead, refVersions } from '../lense/git.mjs';
import { containedSourcePath } from '../lense/source-worktree.mjs';
import { sourceWorktreeFixture, workspace } from './helpers/source-worktree.mjs';

test('branch and path select existing checkouts without switching or losing tracked, staged or untracked files', (t) => {
  const { repo, dev, git, select } = sourceWorktreeFixture(t);
  const commit = git('rev-parse', 'HEAD');
  assert.deepEqual(select({ repo: 'main' }), { repo, root: repo, branch: 'master', commit, dirty: false });
  fs.writeFileSync(path.join(repo, 'new file'), 'untracked');
  assert.equal(select({ branch: 'master' }).dirty, true);
  const file = path.join(dev, 'site', 'file');
  fs.writeFileSync(file, 'draft');
  const expected = { repo, root: dev, branch: 'feature/dev', commit, dirty: true };
  assert.deepEqual(select({ branch: 'feature/dev' }), expected);
  git('-C', dev, 'add', 'site');
  assert.deepEqual(select({ worktree: 'work tree' }), expected);
  fs.writeFileSync(file, 'unsaved');
  fs.writeFileSync(path.join(dev, 'untracked'), 'untracked');
  const index = git('-C', dev, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  const before = fs.readFileSync(index);
  assert.deepEqual(select({ branch: 'feature/dev' }, path.join(repo, 'site')), {
    ...expected,
    repo: path.join(repo, 'site'),
    root: path.join(dev, 'site'),
  });
  assert.deepEqual(fs.readFileSync(index), before);
  assert.equal(git('-C', dev, 'show', ':site/file'), 'draft');
  assert.equal(fs.readFileSync(file, 'utf8'), 'unsaved');
  assert.equal(fs.readFileSync(path.join(dev, 'untracked'), 'utf8'), 'untracked');
  assert.equal(git('branch', '--show-current'), 'master');
  assert.equal(git('-C', dev, 'branch', '--show-current'), 'feature/dev');
});

test('a branch must be attached and unambiguous, a pinned checkout must match its repository and branch', (t) => {
  const { configDir, dev, git, select } = sourceWorktreeFixture(t);
  git('branch', 'not-active');
  git('tag', 'only-tag');
  for (const branch of ['missing', 'not-active', 'only-tag', 'refs/heads/master', 'HEAD', '--help'])
    assert.throws(() => select({ branch }), /branch|worktree/i);
  assert.throws(() => select({ repo: 'main/site' }), /root/i);
  assert.throws(() => select({ worktree: 'work tree/site' }), /root|worktree/i);
  assert.throws(() => select({ worktree: 'work tree', branch: 'master' }), /branch|worktree/i);
  const other = path.join(configDir, 'other');
  git('clone', '-q', '--local', '.', other);
  assert.throws(() => select({ worktree: other }), /repository|worktree/i);
  git('worktree', 'add', '--force', '-q', path.join(configDir, 'duplicate'), 'feature/dev');
  assert.throws(() => select({ branch: 'feature/dev' }), /multiple|ambiguous/i);
  assert.equal(select({ branch: 'feature/dev', worktree: dev }).root, dev);
  git('worktree', 'add', '--detach', '-q', path.join(configDir, 'detached'));
  assert.throws(() => select({ worktree: 'detached' }), /detached/i);
  fs.renameSync(dev, path.join(configDir, 'moved'));
  assert.throws(() => select({ branch: 'feature/dev', worktree: dev }), /missing|exist|unavailable|directory/i);
});

test('selection does not execute filters, fsmonitor hooks or inherit a caller repository', (t) => {
  const { repo, dev, git, select } = sourceWorktreeFixture(t);
  fs.writeFileSync(path.join(dev, '.gitattributes'), 'site/file filter=fixture\n');
  fs.writeFileSync(path.join(dev, 'site', 'file'), 'draftedit');
  git('config', 'filter.fixture.clean', 'echo unsafe > ran-filter; cat');
  git('config', 'filter.fixture.process', 'echo unsafe > ran-process');
  git('config', 'filter.fixture.required', 'true');
  git('config', 'core.fsmonitor', 'echo unsafe > ran-monitor');
  const old = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(repo, '.git');
  try {
    assert.equal(select({ branch: 'feature/dev' }).dirty, true);
  } finally {
    if (old === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = old;
  }
  for (const dir of [repo, dev])
    for (const file of ['ran-filter', 'ran-process', 'ran-monitor'])
      assert.equal(fs.existsSync(path.join(dir, file)), false);
});

test('component roots stay inside the selected checkout, including missing suffixes below a link', (t) => {
  const dir = workspace(t);
  const root = path.join(dir, 'checkout');
  const outside = path.join(dir, 'other');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
  fs.mkdirSync(path.join(root, 'nested', '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'nested', 'files'));
  fs.symlinkSync(path.join(root, 'nested', 'files'), path.join(root, 'indirect'), 'junction');
  assert.throws(() => containedSourcePath(root, 'indirect/new', 'portal'), /portal/);
  assert.equal(containedSourcePath(root, 'site/files', 'portal'), path.join(root, 'site', 'files'));
  for (const source of [
    '..',
    '..\\escape',
    'site/../site',
    'C:\\absolute',
    outside,
    '.git/config',
    'nested',
    'linked/missing',
  ])
    assert.throws(() => containedSourcePath(root, source, 'portal'), /portal/);
});

test('a profiled baseline still compares saved changes and reads blobs without running Git filters', async (t) => {
  const { dev, git } = sourceWorktreeFixture(t);
  const file = path.join(dev, 'site', 'file');
  const baseline = await GitBaseline.create(dev, 'HEAD', true);
  assert.equal(baseline.available, true);
  assert.equal((await gitHead(dev, true)).branch, 'feature/dev');
  assert.equal((await gitDirectories(dev, true)).toplevel, dev);
  assert.equal(baseline.show(file), 'committed');
  // New config may appear after a session starts. The next scan must remain read-only.
  fs.writeFileSync(path.join(dev, '.gitattributes'), 'site/file filter=fixture\n');
  git('config', 'filter.fixture.clean', 'echo unsafe > ran-filter; cat');
  fs.writeFileSync(file, 'draftedit');
  const [version] = await fileVersions(dev, file, { profiled: true });
  assert.equal(await blobText(dev, version.blob, true), 'committed');
  const refs = await refVersions(dev, [file], { profiled: true });
  assert.equal(refs.find(({ name }) => name === 'feature/dev').blobs.get(file), version.blob);
  assert.ok(baseline.changedFiles().has(file));
  assert.ok((await baseline.changedFilesAsync()).has(file));
  assert.equal(fs.existsSync(path.join(dev, 'ran-filter')), false);
});
