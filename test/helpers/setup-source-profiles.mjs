import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { GIT_HANG_GUARD_MS } from '../../lense/git.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../mirage/testing/owned-fixture.mjs';

const gitIn = (cwd, ...args) =>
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
      timeout: GIT_HANG_GUARD_MS,
      stdio: 'pipe',
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    },
  );

let committed;
/**
 * The repository with the committed export, built once in a test file: creating it takes three Git processes, and
 * every workspace gets a copy of its own. It goes with the process.
 */
async function committedExport() {
  if (committed) return committed;
  const template = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-profile-template-'));
  process.once('exit', () => fsSync.rmSync(template, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await fs.mkdir(path.join(template, 'export', 'web-pages'), { recursive: true });
  await fs.writeFile(path.join(template, 'export', 'website.yml'), 'adx_websiteid: site\nadx_name: Fixture\n');
  await fs.writeFile(
    path.join(template, 'export', 'web-pages', 'home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\n',
  );
  gitIn(template, 'init', '-q', '-b', 'main');
  gitIn(template, 'add', 'export');
  gitIn(template, 'commit', '-qm', 'Portal export');
  return (committed = template);
}

export async function sourceProfileWorkspace(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-profile-picker-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  const main = path.join(directory, 'main');
  const dev = path.join(directory, 'dev');
  await fs.cp(await committedExport(), main, { recursive: true });
  gitIn(main, 'worktree', 'add', '-qb', 'development', dev);
  const edited = path.join(dev, 'export', 'website.yml');
  await fs.appendFile(edited, '# unsaved to Git\n');
  const config = path.join(directory, 'paqvilo.config.yml');
  const local = path.join(directory, 'paqvilo.config.local.yml');
  const catalogue = {
    sourceRoot: './main',
    sites: {
      example: {
        source: 'export',
        defaultEnv: 'test',
        environments: {
          test: 'https://preview.invalid',
          prod: {
            url: 'https://prod.invalid',
            caution: true,
            deploymentProfile: 'live-export',
            sourceProfile: 'release',
          },
        },
        sourceProfiles: {
          release: { portal: { branch: 'main' } },
          current: { portal: { branch: 'development' } },
          missing: { portal: { branch: 'absent' } },
        },
      },
    },
  };
  await fs.writeFile(config, YAML.stringify(catalogue));
  return { directory, config, local, catalogue, edited, main, dev };
}
