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

export const gitIn = (cwd, ...args) =>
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
      cwd,
      windowsHide: true,
      encoding: 'utf8',
      timeout: GIT_HANG_GUARD_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    },
  ).trim();

let committed;
/**
 * The repository with its first commit, built once in a test file: creating it takes three Git processes, and every
 * fixture gets a copy of its own. It goes with the process.
 */
function committedSite() {
  if (committed) return committed;
  const template = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-git-sources-template-'));
  process.once('exit', () => fs.rmSync(template, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  gitIn(template, 'init', '-q', '-b', 'master');
  fs.mkdirSync(path.join(template, 'site'));
  fs.writeFileSync(path.join(template, 'site', 'file'), 'committed');
  gitIn(template, 'add', 'site');
  gitIn(template, 'commit', '-qm', 'Initial');
  return (committed = template);
}

export function sourceWorktreeFixture(t) {
  const configDir = workspace(t);
  const repo = path.join(configDir, 'main');
  const dev = path.join(configDir, 'work tree');
  fs.cpSync(committedSite(), repo, { recursive: true });
  const git = (...args) => gitIn(repo, ...args);
  git('worktree', 'add', '-qb', 'feature/dev', dev);
  const select = (spec, sourceRoot = repo) => resolveSourceWorktree(spec, { configDir, sourceRoot, label: 'portal' });
  return { configDir, repo, dev, git, select };
}
