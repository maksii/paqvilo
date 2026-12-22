// @test-kind contract: a project file and its personal local file set the port, state file and browser of a start.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { mirageCommandConfiguration, whoamiAddress } from '../lense/commands/mirage.mjs';
import { applyProjectPort, loadDevTargets } from '../lense/config.mjs';
import { inspectProjectPaths } from '../lense/project-check.mjs';
import { resolveCatalogue } from '../lense/resolved-catalogue.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { captureShell } from '../mirage/capture-shell.mjs';
import { runMirageCommand } from '../mirage/cli-command.mjs';
import { watchConfiguration } from '../mirage/lib/configuration-watch.mjs';
import { loadProjectConfig, projectStateFile, projectSummary } from '../mirage/lib/project-config.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { connectRuntime } from '../mirage/testing/runtime.mjs';
import { hintCommands, runMirage, runtimeHost } from './helpers/mirage-in-process.mjs';
import { workspace } from './mirage-stop-workspace.mjs';

const API = { version: 2, runtime: { kind: 'dataverse-api' }, solutions: [] };
const PORTALS = ['web', 'forms'].map((id) => ({ id, path: `portals/${id}` }));

/** A folder with an invented project file `api.yml`, two portal exports and a writer for more files. */
async function folder(t, project = API, local = undefined) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-project-settings-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const at = (name) => path.join(directory, name);
  const write = async (name, value) => {
    await fs.mkdir(path.dirname(at(name)), { recursive: true });
    await fs.writeFile(at(name), typeof value === 'string' ? value : YAML.stringify(value));
    return at(name);
  };
  for (const { id } of PORTALS)
    await write(`portals/${id}/web-pages/home/Home.webpage.yml`, {
      adx_webpageid: id,
      adx_name: 'Home',
      adx_partialurl: '/',
    });
  const file = await write('api.yml', project);
  if (local !== undefined) await write('api.local.yml', local);
  return { directory, at, write, file };
}

/** The configuration of a command line, without the toolkit variables of the shell that runs the tests. */
const configurationOf = (values, action = 'dev', env = {}) => mirageCommandConfiguration(values, action, { env });

test('start --project uses the port and state file of the project without options', async (t) => {
  const host = runtimeHost(t);
  const port = await host.reservePair();
  const { directory, file, at } = await folder(t, { ...API, port, stateFile: 'kept/api.json' });
  const started = await runMirage(['mirage', 'start', '--project', file, '--json'], { cwd: directory, host });
  assert.equal(started.status, 0, started.stdout + started.stderr);
  const [{ values }] = host.launches;
  assert.equal(values.port, String(port));
  assert.equal(values.state, at('kept/api.json'));
  const stopped = await runMirage(['mirage', 'stop', '--project', file, '--json'], { cwd: directory, host });
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.equal(host.alive(host.launches[0].pid), false, 'stop finds the runtime without a port');
});

test('the local file overrides the project file for a start, and options override both', async (t) => {
  const host = runtimeHost(t);
  const port = await host.reservePair();
  const { directory, file, at } = await folder(
    t,
    { ...API, port: 1, stateFile: 'shared.json' },
    { port, stateFile: 'personal.json' },
  );
  const start = async (...options) => {
    const result = await runMirage(['mirage', 'start', '--project', file, '--json', ...options], {
      cwd: directory,
      host,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return host.launches.at(-1).values;
  };
  const personal = await start();
  assert.equal(personal.port, String(port));
  assert.equal(personal.state, at('personal.json'));
  const explicit = await start('--port', '0', '--state', at('explicit.json'));
  assert.equal(explicit.port, '0');
  assert.equal(explicit.state, at('explicit.json'));
});

test('a project with several portals starts on consecutive ports with a state file for each portal', async (t) => {
  const host = runtimeHost(t);
  const port = await host.reservePair();
  const { directory, file, at } = await folder(t, { version: 2, portals: PORTALS, port, stateFile: 'kept/state.json' });
  const started = await runMirage(['mirage', 'start', '--project', file, '--json'], { cwd: directory, host });
  assert.equal(started.status, 0, started.stdout + started.stderr);
  assert.deepEqual(
    host.launches
      .map(({ values }) => [values.portal, values.port, values.state])
      .sort(([left], [right]) => right.localeCompare(left)),
    [
      ['web', String(port), at('kept/web/state.json')],
      ['forms', String(port + 1), at('kept/forms/state.json')],
    ],
  );
});

/** A catalogue whose site `web` runs the project file `api.yml`. */
const linkedCatalogue = (mirage = {}, more = {}) => ({
  defaultSite: 'web',
  sites: {
    web: {
      source: 'portals/web',
      environments: { dev: 'https://web.example.test' },
      mirage: { project: 'api.yml', ...mirage },
    },
    ...more,
  },
});

test('status and stop find the runtime of a project port, also after the port was edited', async (t) => {
  const host = runtimeHost(t);
  const port = await host.reservePair();
  const project = { version: 2, portals: [PORTALS[0]] };
  const { directory, write } = await folder(t, project, { port });
  const config = await write('paqvilo.config.yml', linkedCatalogue({ port: 1 }));
  const run = async (...args) => {
    const result = await runMirage(['mirage', ...args, '--json'], { cwd: directory, host });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const started = await run('start', '--config', config);
  assert.equal(new URL(started.url).port, String(port));
  const [command] = hintCommands(started.stop).commands;
  assert.deepEqual(command.slice(-2), ['--port', String(port)]);
  const found = async () => (await run('status', '--config', config)).sessions.map((session) => session.pid);
  assert.deepEqual(await found(), [started.pid]);
  await write('api.local.yml', { port: 2 });
  assert.deepEqual(await found(), [started.pid]);
  const stopped = await run(...command.slice(1));
  assert.deepEqual(
    stopped.stopped.map(({ pid }) => pid),
    [started.pid],
  );
  assert.deepEqual(await found(), []);
});

test('a restart is needed after the project port changed, not after its browser changed', async (t) => {
  const { file, write, directory } = await folder(t, API, { port: 8791 });
  const check = await watchConfiguration({ args: { project: file }, cwd: directory });
  await write('api.local.yml', { port: 8791, browser: { profile: 'mine' } });
  assert.deepEqual(await check(), { changed: false, settings: [] });
  await write('api.local.yml', { port: 8792 });
  assert.deepEqual(await check(), { changed: true, settings: ['port'] });
});

/** A loopback listener that answers every request with `answer` and records the paths. */
async function listener(t, answer = {}) {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  ownedFixture(t).add(close);
  return { port: server.address().port, requests, close };
}

test('mirage serve listens on the port of the project file', async (t) => {
  const { launchCli } = await workspace(t);
  for (const project of [API, { version: 2, portals: [PORTALS[0]] }]) {
    const { file } = await folder(t, { ...project, port: 1 });
    const { port, close } = await listener(t);
    await close();
    await fs.writeFile(file.replace('.yml', '.local.yml'), YAML.stringify({ port }));
    const { child, result } = launchCli(['mirage', 'serve', '--project', file, '--no-watch']);
    const ready = new Promise((resolve) => {
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
        const url = /"url": ?"(http:[^"]+)"/.exec(output);
        if (url) resolve(url[1]);
      });
    });
    const ended = result.then((value) => assert.fail('serve ended early: ' + value.stdout + value.stderr));
    assert.equal(new URL(await Promise.race([ready, ended])).port, String(port));
  }
});

test('capture-shell --all captures a site whose port stands in its project file', async (t) => {
  const { write, at } = await folder(t, { version: 2, portals: [PORTALS[0]] }, { port: 0 });
  const other = { source: 'portals/forms', environments: { dev: 'https://forms.example.test' } };
  const config = await write('paqvilo.config.yml', linkedCatalogue({}, { forms: other }));
  const started = [];
  const capture = () =>
    captureShell({
      config,
      all: true,
      cdp: 'http://127.0.0.1:9222',
      createLocalSimulator: async (options) => {
        started.push(options.sourceDir);
        throw new Error('Invented end of the capture');
      },
    });
  const report = await capture();
  assert.deepEqual(report.skipped, [{ site: 'forms', reason: 'No Mirage port configured' }]);
  assert.deepEqual(
    report.reports.map(({ site }) => site),
    ['web'],
  );
  assert.deepEqual(started, [at('portals/web')]);

  // With a fixed port the running runtime is asked there, and no second one is started.
  const running = await listener(t, { sourceDir: at('portals/web') });
  await write('api.local.yml', { port: running.port });
  await capture();
  assert.ok(running.requests.includes('/_sim/api/status'));
  assert.equal(started.length, 1);
  const client = await connectRuntime({ config, site: 'web' });
  assert.equal(client.origin, `http://127.0.0.1:${running.port}`);
});

test('a linked project file wins over the port and browser of its catalogue site', async (t) => {
  const { write, directory, file } = await folder(t, {
    version: 2,
    portals: [PORTALS[0]],
    port: 8791,
    browser: { profile: 'api', profileDir: 'profiles' },
  });
  const config = await write('paqvilo.config.yml', {
    defaultSite: 'web',
    browser: { channel: 'chrome', profile: 'team' },
    sites: {
      web: {
        source: 'portals/web',
        environments: { local: 'http://127.0.0.1:8791', dev: 'https://web.example.test' },
        mirage: { port: 8787, project: 'api.yml' },
      },
    },
  });
  const cfg = await configurationOf({ config });
  assert.equal(cfg.browser.profile, 'api');
  assert.equal(cfg.browser.profileDir, path.join(directory, 'profiles'));
  assert.equal(cfg.browser.channel, 'chrome', 'a key the project does not give stays');
  assert.equal((await configurationOf({ config, profile: 'mine' })).browser.profile, 'mine');
  assert.equal((await configurationOf({ config }, 'dev', { PAQVILO_PROFILE: 'shell' })).browser.profile, 'shell');
  assert.equal((await configurationOf({ config }, 'stop')).browser.profile, 'team', 'stop opens no browser');

  assert.equal(whoamiAddress(await configurationOf({ config }, 'whoami'), {}), 'http://127.0.0.1:8791');
  const [site] = (await resolveCatalogue({ config })).sites;
  assert.equal(site.mirage.port, 8791);
  assert.equal(site.provenance.port, 'Mirage project');
  // A Lense target on that port is the site's own Mirage; a project file that does not load leaves the catalogue's port.
  const targetPort = async () =>
    (await loadDevTargets({ config, site: 'web', env: 'local' }, {})).initial.mirageConfig.port;
  assert.equal(await targetPort(), 8791);
  await fs.writeFile(file, 'version: 2\nbogus: 1\n');
  assert.equal(await targetPort(), 8787);
  await assert.rejects(applyProjectPort({ mirageConfig: { project: file } }), /bogus/);
});

test('a standalone project opens its own browser profile, and the local file overrides it', async (t) => {
  const { file, write } = await folder(t, { ...API, browser: { profile: 'api', headless: true } });
  assert.equal((await configurationOf({ project: file }, 'start')).browser.profile, 'api');
  await write('api.local.yml', { browser: { profile: 'mine' } });
  const { browser } = await configurationOf({ project: file });
  assert.equal(browser.profile, 'mine');
  assert.equal(browser.headless, true, 'mappings merge');
  assert.equal(browser.channel, 'msedge');
});

test('invalid port, state file and browser values are refused by name', async (t) => {
  const { file, write } = await folder(t);
  for (const [settings, message] of [
    [{ port: 70000 }, /port must be an integer from 0 to 65535/],
    [{ stateFile: ' ' }, /stateFile must be a non-empty string/],
    [{ browser: { profil: 'api' } }, /Unknown setting browser\.profil/],
    [{ browser: { channel: 'invented' } }, /browser\.channel must be msedge, chrome, chromium/],
    [
      { browser: { cdpUrl: 'https://user:secret@127.0.0.1/' } },
      /browser\.cdpUrl must be an .* URL without credentials/,
    ],
  ]) {
    await write('api.yml', { ...API, ...settings });
    await assert.rejects(loadProjectConfig(file), message);
  }
});

test('the local file merges mappings, replaces lists and values, and is named in the project', async (t) => {
  const { file, at } = await folder(
    t,
    {
      version: 2,
      portals: PORTALS,
      state_directory: 'shared-state',
      environmentVariables: { x_first: 'one', x_second: 'two' },
      port: 8791,
    },
    { portals: [PORTALS[1]], stateDirectory: 'my-state', environmentVariables: { x_second: 'mine' }, port: null },
  );
  const project = await loadProjectConfig(file);
  assert.deepEqual(
    project.portals.map(({ id }) => id),
    ['forms'],
  );
  assert.deepEqual(project.environmentVariables, { x_first: 'one', x_second: 'mine' });
  assert.equal(project.stateDirectory, at('my-state'), 'the other spelling of a setting is replaced too');
  assert.equal(project.port, null, 'null clears a shared value');
  assert.equal(project.localFile, at('api.local.yml'));
  assert.equal(projectSummary(project).localFile, at('api.local.yml'));
});

test('a local state directory replaces a shared state file', async (t) => {
  const { file, at } = await folder(t, { ...API, stateFile: 'shared.json' }, { stateDirectory: 'mine' });
  const project = await loadProjectConfig(file);
  assert.equal(projectStateFile(project, 'organization', at('unused')), at('mine/organization/state.json'));
});

test('a local file is checked: unknown keys, another version, several files and invalid YAML are refused', async (t) => {
  const { file, write, at } = await folder(t, API, { bogus: 1 });
  await assert.rejects(loadProjectConfig(file), /Unknown project configuration key 'bogus' in api\.local\.yml/);
  await write('api.local.yml', { version: 1 });
  await assert.rejects(loadProjectConfig(file), /api\.local\.yml is for version 1, but the project file is version 2/);
  await write('api.local.yml', { port: 'secret-looking-text' });
  await assert.rejects(loadProjectConfig(file), /With api\.local\.yml: port must be an integer/);
  await write('api.local.yml', '- a\n');
  await assert.rejects(loadProjectConfig(file), /api\.local\.yml must be a mapping/);
  await write('api.local.yml', 'port: [secret-looking-text\n');
  await assert.rejects(loadProjectConfig(file), (error) => {
    assert.match(error.message, /api\.local\.yml is not valid YAML/);
    assert.doesNotMatch(error.message, /secret-looking-text/);
    return true;
  });
  await write('api.local.yml', '');
  assert.equal((await loadProjectConfig(file)).port, undefined, 'an empty file changes nothing');
  await write('api.local.json', '{}');
  await assert.rejects(loadProjectConfig(file), /Keep one of api\.local\.yml and api\.local\.json/);
  // The shared file must be valid without the local one.
  await fs.rm(at('api.local.json'));
  await write('api.yml', { ...API, port: 'wrong' });
  await write('api.local.yml', { port: 0 });
  await assert.rejects(loadProjectConfig(file), (error) => {
    assert.match(error.message, /port must be an integer/);
    assert.doesNotMatch(error.message, /api\.local\.yml/);
    return true;
  });
});

test('a version 1 project ignores a local file and says so', async (t) => {
  const { file } = await folder(t, { version: 1, portals: [PORTALS[0]] }, { port: 1 });
  const project = await loadProjectConfig(file);
  assert.equal(project.port, undefined);
  assert.deepEqual(
    project.diagnostics.map(({ code, severity }) => [code, severity]),
    [['PROJECT_LOCAL_FILE_IGNORED', 'warning']],
  );
});

test('mirage inspect reports the local file', async (t) => {
  const { file, directory, at } = await folder(t, { version: 2, portals: [PORTALS[0]] }, { port: 0 });
  let output = '';
  const stream = { write: (text) => (output += text) };
  await runMirageCommand(['inspect', '--project', file, '--json'], { cwd: directory, stdout: stream, stderr: stream });
  assert.equal(JSON.parse(output).localFile, at('api.local.yml'));
});

test('Setup applies the local file, names it, keeps its rules on save and ignores it in Git', async (t) => {
  const { directory, file, write, at } = await folder(t, { ...API, port: 8791 }, { port: 8795 });
  const store = new SetupStore({ directory, project: file, processEnv: {} });
  const snapshot = await store.snapshot();
  assert.equal(snapshot.settings.mirage.port, 8795);
  assert.equal(snapshot.layers.shared.localFile, at('api.local.yml'));
  const identity = await store.runtimeIdentity();
  await store.save({
    revision: snapshot.revision,
    layer: 'shared',
    operations: [{ op: 'set', path: ['lcid'], value: 1031 }],
  });
  assert.equal(YAML.parse(await fs.readFile(file, 'utf8')).port, 8791, 'a save keeps the shared value');
  assert.match(await fs.readFile(at('.gitignore'), 'utf8'), /^\/api\.local\.\*$/m);
  const { revision } = await store.snapshot();
  await write('api.local.yml', { port: 8796 });
  const changed = await store.snapshot();
  assert.notEqual(changed.revision, revision);
  assert.notEqual(await store.runtimeIdentity(), identity);
  await write('api.local.yml', { bogus: 1 });
  assert.match((await store.snapshot()).findings[0].message, /'bogus' in api\.local\.yml/);
});

test('Setup reads the port and local file of a linked project', async (t) => {
  const { directory, write, at } = await folder(t, { version: 2, portals: [PORTALS[0]] }, { port: 8791 });
  const site = (more) => ({ source: 'portals/web', environments: { dev: 'https://web.example.test' }, mirage: more });
  await write('paqvilo.config.yml', {
    portals: 'all',
    sites: {
      web: site({ project: 'api.yml' }),
      other: { ...site({ port: 8791 }), environments: { dev: 'https://other.example.test' } },
    },
  });
  const snapshot = await new SetupStore({ directory, processEnv: {} }).snapshot();
  assert.equal(snapshot.layers['project:web'].localFile, at('api.local.yml'));
  assert.ok(snapshot.findings.some(({ code }) => code === 'duplicate-port'));
});

test('init --check reports a local file that Git does not ignore', async (t) => {
  const { directory, write } = await folder(t, { version: 2, portals: [PORTALS[0]] }, { port: 0 });
  await write('paqvilo.config.yml', {
    sites: {
      web: {
        source: 'portals/web',
        environments: { dev: 'https://web.example.test' },
        mirage: { project: 'api.yml' },
      },
    },
  });
  const codes = async () =>
    (await inspectProjectPaths(directory, { processEnv: {} })).diagnostics.map(({ code }) => code);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  execFileSync('git', ['init', '--quiet'], { cwd: directory, env });
  assert.ok((await codes()).includes('PROJECT_LOCAL_FILE_NOT_IGNORED'));
  await write('.gitignore', '*.local.yml\n');
  assert.ok(!(await codes()).includes('PROJECT_LOCAL_FILE_NOT_IGNORED'));
});
