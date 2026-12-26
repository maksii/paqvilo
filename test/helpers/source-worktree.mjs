import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeTemporaryDirectorySync,
  ownedFixture,
  removeFixtureDirectory,
} from '../../mirage/testing/owned-fixture.mjs';
import { GIT_HANG_GUARD_MS } from '../../lense/git.mjs';
import { resolveSourceWorktree } from '../../lense/source-worktree.mjs';

export function workspace(t) {
  const configDir = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-git-sources-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(configDir));
  return configDir;
}

export function sourceWorktreeFixture(t) {
  const configDir = workspace(t);
  const repo = path.join(configDir, 'main');
  const dev = path.join(configDir, 'work tree');
  fs.mkdirSync(repo);
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=example@example.test',
        ...args,
      ],
      {
        cwd: repo,
        windowsHide: true,
        encoding: 'utf8',
        timeout: GIT_HANG_GUARD_MS,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      },
    ).trim();
  git('init', '-q', '-b', 'master');
  fs.mkdirSync(path.join(repo, 'site'));
  fs.writeFileSync(path.join(repo, 'site', 'file'), 'committed');
  git('add', 'site');
  git('commit', '-qm', 'Initial');
  git('worktree', 'add', '-qb', 'feature/dev', dev);
  const select = (spec, sourceRoot = repo) => resolveSourceWorktree(spec, { configDir, sourceRoot, label: 'portal' });
  return { configDir, repo, dev, git, select };
}
