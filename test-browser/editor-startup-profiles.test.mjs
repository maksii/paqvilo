// @test-kind contract: generated Mirage development commands and editor tasks start and report readiness
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { prepareProject } from '../lense/project-scaffold.mjs';
import { refreshEditor } from '../lense/project-editor.mjs';
import { DEV_READY } from '../lense/dev-messages.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
import { childOutput } from './helpers/child-output.mjs';
import { startOnFreePort } from './helpers/debug-port.mjs';
import { PROFILE_RELEASE_RETRIES } from './helpers/profile-cleanup.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../test/helpers/bounded-command.mjs';

const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const READY = new RegExp(DEV_READY.replaceAll('.', String.raw`\.`));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));

/** A generated project with two invented sites, the first of which declares a startup profile. */
async function project(t) {
  const work = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-editor-dev-'));
  ownedFixture(t).remove(() => fs.rm(work, { recursive: true, force: true, ...PROFILE_RELEASE_RETRIES }));
  const directory = path.join(work, 'project');
  await prepareProject(directory, { name: 'contoso', noPack: true, sites: ['portal', 'plain'], browser: 'chromium' });
  for (const [index, site] of ['portal', 'plain'].entries()) {
    const source = path.join(directory, `sources/${site}-portal`);
    await fs.mkdir(path.join(source, 'web-pages/home'), { recursive: true });
    await fs.writeFile(
      path.join(source, 'website.yml'),
      `adx_name: Contoso ${site}\nadx_websiteid: ${index + 1}1111111-1111-4111-8111-111111111111\n`,
    );
    await fs.writeFile(
      path.join(source, 'web-pages/home/Home.webpage.yml'),
      `adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_title: Home\nadx_webpageid: ${index + 1}4444444-4444-4444-8444-444444444444\n`,
    );
  }
  const configFile = path.join(directory, 'paqvilo.config.yml');
  const config = YAML.parse(await fs.readFile(configFile, 'utf8'));
  // Free ports, so a developer's running preview is left alone.
  for (const site of Object.values(config.sites)) site.mirage.port = 0;
  config.sites.portal.mirage.profiles = { 'team-a': { startPath: '/' } };
  await fs.writeFile(configFile, YAML.stringify(config));
  return directory;
}

/** Runs one editor command headless until it reports ready, then stops it as an editor task is stopped. */
async function starts(t, directory, label, args, ready = READY) {
  const child = spawn(process.execPath, [cli, ...args.map((arg) => (arg === '--headed' ? '--headless' : arg))], {
    cwd: directory,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const exited = once(child, 'close');
  ownedFixture(t).add(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
  });
  const output = childOutput(child);
  await output.waitFor(ready, { label });
  child.kill('SIGINT');
  await exited;
  return output.text;
}

test(
  'with a startup profile every generated mirage:dev command and profile task starts',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const directory = await project(t);
    const report = await refreshEditor(directory, { processEnv: {} });
    const manifest = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
    for (const change of report.scriptChanges) manifest.scripts[change.name] = change.proposed;
    const commands = Object.entries(manifest.scripts).filter(([name]) => name.startsWith('mirage:dev'));
    assert.deepEqual(
      commands.map(([name]) => name),
      ['mirage:dev', 'mirage:dev:debug', 'mirage:dev:portal', 'mirage:dev:portal:debug'].concat([
        'mirage:dev:plain',
        'mirage:dev:plain:debug',
      ]),
    );
    for (const [name, command] of commands.filter(([name]) => !name.endsWith(':debug'))) {
      // The words after "paqvilo"; the scripts of this project need no quoting.
      const args = command.split(' ').slice(1);
      await t.test(name, () => starts(t, directory, name, args));
      // The :debug script runs the same command with a debugger port added.
      await t.test(`${name}:debug`, () =>
        startOnFreePort((port) => starts(t, directory, `${name}:debug`, [...args, '--debug-port', String(port)])),
      );
    }
    const { tasks } = JSON.parse(await fs.readFile(path.join(directory, '.vscode/tasks.json'), 'utf8'));
    const profileTask = tasks.find((task) => task.label === 'Contoso: mirage:dev:portal:team-a');
    // The task names the installed CLI first and the workspace folder in its catalogue path.
    const args = profileTask.args.slice(1).map((arg) => arg.replace('${workspaceFolder}', directory));
    await t.test('mirage:dev:portal:team-a task', () => starts(t, directory, 'team-a task', args));
  },
);

test(
  'the generated task of a standalone project file starts and matches its readiness patterns',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const directory = await project(t);
    await fs.writeFile(
      path.join(directory, 'mirage.api.project.yml'),
      'version: 2\nruntime: { kind: dataverse-api }\n',
    );
    await refreshEditor(directory, { processEnv: {} });
    const { tasks } = JSON.parse(await fs.readFile(path.join(directory, '.vscode/tasks.json'), 'utf8'));
    const task = tasks.find((entry) => entry.label === 'Contoso: mirage:dev (mirage.api.project.yml)');
    const args = task.args.slice(1).map((arg) => arg.replace('${workspaceFolder}', directory));
    const { beginsPattern, endsPattern } = task.problemMatcher.background;
    // A free port, so a developer's running preview is left alone.
    const output = await starts(
      t,
      directory,
      'standalone task',
      [...args, '--port', '0'],
      new RegExp(endsPattern, 'm'),
    );
    assert.match(output, new RegExp(beginsPattern, 'm'));
  },
);
