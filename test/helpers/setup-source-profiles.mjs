import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { GIT_HANG_GUARD_MS } from '../../lense/git.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../mirage/testing/owned-fixture.mjs';

export async function sourceProfileWorkspace(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-profile-picker-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  const main = path.join(directory, 'main');
  const dev = path.join(directory, 'dev');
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
        cwd: main,
        windowsHide: true,
        timeout: GIT_HANG_GUARD_MS,
        stdio: 'pipe',
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      },
    );
  await fs.mkdir(path.join(main, 'export', 'web-pages'), { recursive: true });
  await fs.writeFile(path.join(main, 'export', 'website.yml'), 'adx_websiteid: site\nadx_name: Fixture\n');
  await fs.writeFile(
    path.join(main, 'export', 'web-pages', 'home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\n',
  );
  git('init', '-q', '-b', 'main');
  git('add', 'export');
  git('commit', '-qm', 'Portal export');
  git('worktree', 'add', '-qb', 'development', dev);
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
