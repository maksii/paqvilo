// @test-kind contract: a project file and its personal local file set the port, state file and browser of a start.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import YAML from 'yaml';
import list from '../lense/commands/list.mjs';
import { runInit } from '../lense/commands/init.mjs';
import { mirageCommandConfiguration, whoamiAddress } from '../lense/commands/mirage.mjs';
import { applyProjectPort, loadDevTargets } from '../lense/dev-targets.mjs';
import { inspectProjectPaths } from '../lense/project-check.mjs';
import { resolveCatalogue } from '../lense/resolved-catalogue.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { captureShell } from '../mirage/capture-shell.mjs';
import { runMirageCommand } from '../mirage/cli-command.mjs';
import { watchConfiguration } from '../mirage/lib/configuration-watch.mjs';
import { loadProjectConfig, projectPort, projectStateFile, projectSummary } from '../mirage/lib/project-config.mjs';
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

test('only active companion defaults trigger a restart for a selected profile', async (t) => {
  const { directory, write } = await folder(t);
  const mirage = {
    profiles: { active: {}, 'no.workers': { companionServices: [] } },
    companionServices: [{ name: 'worker', command: ['node', 'worker.mjs'] }],
  };
  const save = () =>
    write('team.yml', {
      sites: { portal: { source: 'portals/web', environments: { dev: 'https://test.invalid' }, mirage } },
    });
  const config = await save();
  const watch = (profile) => watchConfiguration({ args: { config, profile }, cwd: directory, site: 'portal' });
  const store = new SetupStore({ config, directory, processEnv: {} });
  const identity = (startupProfileName) => store.runtimeIdentity('portal', 'Mirage', { startupProfileName });
  const before = await identity('no.workers');
  const inherited = await identity('active');
  const active = await watch('active');
  const disabled = await watch('no.workers');
  mirage.companionServices[0].command[1] = 'updated.mjs';
  await save();
  assert.equal(await identity('no.workers'), before);
  assert.notEqual(await identity('active'), inherited);
  assert.deepEqual(await disabled(), { changed: false, settings: [] });
  assert.deepEqual(await active(), { changed: true, settings: ['startupProfile'] });
  delete mirage.profiles['no.workers'].companionServices;
  await save();
  assert.notEqual(await identity('no.workers'), before);
  assert.deepEqual(await disabled(), { changed: true, settings: ['startupProfile'] });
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
  assert.equal((await configurationOf({ project: file })).browser.profile, 'api');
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

test('the port of a site that links a project wins over the one the project inherits', async (t) => {
  const host = runtimeHost(t);
  const port = await host.reservePair();
  const { directory, file, write } = await folder(t, { version: 2, catalogue: './paqvilo.config.yml', site: 'base' });
  const standalone = (more) => ({ mirage: { runtime: { kind: 'dataverse-api' }, ...more } });
  const config = await write('paqvilo.config.yml', {
    defaultSite: 'base',
    sites: {
      base: standalone({ port }),
      variant: standalone({ project: 'api.yml', port: port + 1 }),
      open: standalone({ project: 'api.yml' }),
    },
  });
  const run = async (...args) => {
    const result = await runMirage(['mirage', ...args, '--json'], { cwd: directory, host });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  await run('start', '--config', config, '--site', 'variant');
  assert.equal(host.launches[0].values.port, String(port + 1));
  await run('stop', '--config', config, '--site', 'variant');

  const address = async (values) => whoamiAddress(await configurationOf({ config, ...values }, 'whoami'), {});
  assert.equal(await address({ site: 'variant' }), `http://127.0.0.1:${port + 1}`);
  assert.equal(await address({ site: 'open' }), `http://127.0.0.1:${port}`, 'the inherited port is the last choice');
  const { sites } = await resolveCatalogue({ config });
  assert.deepEqual(
    sites.map(({ name, mirage, provenance }) => [name, mirage.port, provenance.port === 'Mirage project']),
    [
      ['base', port, false],
      ['variant', port + 1, false],
      ['open', port, true],
    ],
  );
  const { findings } = await new SetupStore({ directory, processEnv: {} }).snapshot();
  assert.ok(!findings.some(({ code, site }) => code === 'duplicate-port' && site === 'variant'));
  const project = await loadProjectConfig(file);
  assert.equal(project.port, undefined);
  assert.equal(projectPort(project), port);
  await write('api.local.yml', { port: 0 });
  assert.equal(projectPort(await loadProjectConfig(file), port + 1), 0, 'the own port wins over both');
});

test('--portals all starts a site and the site that inherits from it on their own ports', async (t) => {
  const host = runtimeHost(t);
  const port = await host.reservePair();
  const { directory, write } = await folder(t, { version: 2, catalogue: './paqvilo.config.yml', site: 'base' });
  const standalone = (more) => ({ mirage: { runtime: { kind: 'dataverse-api' }, ...more } });
  const config = await write('paqvilo.config.yml', {
    sites: { base: standalone({ port }), variant: standalone({ project: 'api.yml', port: port + 1 }) },
  });
  const started = await runMirage(['mirage', 'start', '--config', config, '--portals', 'all', '--json'], {
    cwd: directory,
    host,
  });
  assert.equal(started.status, 0, started.stdout + started.stderr);
  assert.deepEqual(host.launches.map(({ values }) => values.port).sort(), [String(port), String(port + 1)]);
});

test('a resolved catalogue names the state file of a standalone site with a linked project', async (t) => {
  const { write, at } = await folder(t, { ...API, stateFile: '.paqvilo/api/state.json' });
  const config = await write('paqvilo.config.yml', {
    sites: { api: { mirage: { runtime: { kind: 'dataverse-api' }, project: 'api.yml' } } },
  });
  const [site] = (await resolveCatalogue({ config })).sites;
  assert.equal(site.mirage.stateFile, at('.paqvilo/api/state.json'));
  await write('api.yml', { ...API, stateDirectory: 'kept' });
  assert.equal((await resolveCatalogue({ config })).sites[0].mirage.stateFile, at('kept/organization/state.json'));
});

/** Starts `mirage serve` for a project file: resolves with its first address, or with the result of a refused start. */
function serve(launchCli, file) {
  const { child, result } = launchCli(['mirage', 'serve', '--project', file, '--port', '0', '--no-watch']);
  const ready = new Promise((resolve) => {
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const url = /"url": ?"(http:[^"]+)"/.exec(output);
      if (url) resolve({ url: url[1] });
    });
  });
  return Promise.race([ready, result]);
}

test('two projects whose state files share a folder cannot run at the same time', async (t) => {
  const { launchCli } = await workspace(t);
  const { file, write } = await folder(t, { ...API, stateFile: '.paqvilo/api.json' });
  const web = await write('web.yml', { version: 2, portals: [PORTALS[0]], stateFile: '.paqvilo/web.json' });
  const { url } = await serve(launchCli, file);
  assert.ok(url, 'the first project runs');
  const refused = await serve(launchCli, web);
  assert.equal(refused.url, undefined, 'the second one would write the same file bytes, caches and keys');
  assert.match(refused.stdout + refused.stderr, /The folder of the state file .*web\.json is in use/);
  await write('web.yml', { version: 2, portals: [PORTALS[0]], stateFile: '.paqvilo/web/state.json' });
  assert.ok((await serve(launchCli, web)).url, 'a folder of its own is free');
});

test('a version 1 project still ignores the port, state file and browser', async (t) => {
  const { file, at } = await folder(t, {
    version: 1,
    portals: [PORTALS[0]],
    port: 8791,
    stateFile: 'kept.json',
    browser: 'msedge',
  });
  const project = await loadProjectConfig(file);
  assert.deepEqual([project.port, project.stateFile, project.browser], [undefined, undefined, undefined]);
  assert.deepEqual(
    project.diagnostics.map(({ code, severity, key }) => [code, severity, key]),
    ['port', 'stateFile', 'browser'].map((key) => ['PROJECT_CONFIG_KEY_UNKNOWN', 'warning', key]),
  );
  assert.equal(projectStateFile(project, 'web', at('state')), at(`state/${project.stateNamespace}/web/state.json`));
});

test('a higher layer that names a browser profile, folder or endpoint replaces the one of the project', async (t) => {
  const { file, write, directory } = await folder(t, { ...API, browser: { profile: 'api' } });
  const chosen = async (values, env) => {
    const { browser } = await configurationOf(values, 'dev', env);
    return [browser.profile, browser.userDataDir, browser.cdpUrl];
  };
  const endpoint = 'http://127.0.0.1:9222';
  assert.deepEqual(await chosen({ project: file, 'cdp-url': endpoint }), [null, null, endpoint]);
  const root = path.join(directory, 'root');
  assert.deepEqual(await chosen({ project: file, 'user-data-dir': root }), [null, root, null]);
  await write('api.local.yml', { browser: { cdpUrl: 'msedge' } });
  assert.deepEqual(await chosen({ project: file }), [null, null, 'msedge']);
  assert.deepEqual(await chosen({ project: file, profile: 'mine' }), ['mine', null, null]);

  // The project replaces the choice of the catalogue, a personal one included; options replace both.
  await write('api.local.yml', {});
  const config = await write('paqvilo.config.yml', linkedCatalogue());
  await write('paqvilo.config.local.yml', { browser: { cdpUrl: 'msedge' } });
  assert.deepEqual(await chosen({ config }), ['api', null, null]);
  assert.deepEqual(await chosen({ config, 'user-data-dir': root }), [null, root, null]);
  assert.deepEqual(await chosen({ config }, { PAQVILO_CDP_URL: endpoint }), [null, null, endpoint]);
});

test('start does not read the browser settings of the project', async (t) => {
  const { file, write } = await folder(t, { ...API, browser: { profile: 'api', debugPort: 9222 } });
  assert.equal((await configurationOf({ project: file }, 'start')).browser.profile, null);
  await write('paqvilo.config.yml', { ...linkedCatalogue(), browser: { cdpUrl: 'msedge' } });
  const { browser } = await configurationOf({ config: path.join(path.dirname(file), 'paqvilo.config.yml') }, 'start');
  assert.deepEqual([browser.profile, browser.cdpUrl, browser.debugPort], [null, 'msedge', null]);
});

test('dev launches the browser with the settings of the project', async (t) => {
  const host = runtimeHost(t);
  const { directory, file, at } = await folder(t, {
    ...API,
    browser: { channel: 'chrome', profile: 'api', profileDir: 'profiles', headless: true },
  });
  const launches = [];
  t.mock.method(chromium, 'launchPersistentContext', async (...args) => {
    launches.push(args);
    throw new Error('Invented end of the launch');
  });
  const result = await runMirage(['mirage', 'dev', '--project', file, '--port', '0'], { cwd: directory, host });
  assert.match(result.stdout + result.stderr, /Invented end of the launch/);
  assert.equal(launches.length, 1);
  const [profileDir, options] = launches[0];
  assert.equal(path.relative(at('profiles'), profileDir).startsWith('..'), false, profileDir);
  assert.match(path.basename(profileDir), /api/);
  assert.equal(options.channel, 'chrome');
  assert.equal(options.headless, true);
});

test('stop and status find the runtime of a project whose local or project file has a mistake', async (t) => {
  const host = runtimeHost(t);
  for (const project of [API, { version: 2, portals: [PORTALS[0]] }])
    for (const broken of ['api.local.yml', 'api.yml']) {
      const { directory, file, write } = await folder(t, project);
      const run = async (...args) => {
        const result = await runMirage(['mirage', ...args, '--json'], { cwd: directory, host });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        return JSON.parse(result.stdout);
      };
      const started = await run('start', '--project', file, '--port', '0');
      await write(broken, { ...(broken === 'api.yml' ? project : {}), bogus: 1 });
      const status = await run('status', '--project', file);
      assert.deepEqual(
        status.sessions.map(({ pid }) => pid),
        [started.pid],
      );
      assert.match(status.projectUnreadable, /bogus/);
      // A selector that the record does not confirm still selects nothing.
      const other = await runMirage(['mirage', 'stop', '--project', file, '--port', '1', '--json'], {
        cwd: directory,
        host,
      });
      assert.deepEqual(JSON.parse(other.stdout).stopped, [], other.stdout);
      assert.equal(host.alive(started.pid), true);
      const stopped = await run('stop', '--project', file, '--port', new URL(started.url).port);
      assert.deepEqual(
        stopped.stopped.map(({ pid }) => pid),
        [started.pid],
      );
      assert.match(stopped.message, /The project file does not load .*bogus/);
    }
});

test('lense list --settings prints the port of the project file', async (t) => {
  const { write } = await folder(t, { version: 2, portals: [PORTALS[0]], port: 8791 });
  const config = await write('paqvilo.config.yml', linkedCatalogue({ port: 8790 }));
  const text = await captureLog(t, () => list(null, { config, settings: true }));
  assert.match(text, /^ +mirage project .*port 8791$/m);
  assert.doesNotMatch(text, /port 8790/);
  assert.equal(JSON.parse(await captureLog(t, () => list(null, { config, json: true }))).inEffect.mirage.port, 8791);
  // A site that runs in Mirage only is never the portal in effect, so its own row has the port.
  await write('service.yml', { ...API, port: 8792 });
  const both = linkedCatalogue();
  both.sites.api = { mirage: { runtime: { kind: 'dataverse-api' }, project: 'service.yml' } };
  await write('paqvilo.config.yml', both);
  assert.match(
    await captureLog(t, () => list(null, { config, settings: true })),
    /^ +mirage: project service\.yml, port 8792$/m,
  );
});

test('whoami asks the default address for a site without a port', async (t) => {
  const { write } = await folder(t, { version: 2, portals: [PORTALS[0]] });
  const config = await write('paqvilo.config.yml', linkedCatalogue());
  assert.equal(whoamiAddress(await configurationOf({ config }, 'whoami'), {}), 'http://127.0.0.1:8787');
});

/** What `work` prints with console.log. */
async function captureLog(t, work) {
  const lines = [];
  const mock = t.mock.method(console, 'log', (...values) => lines.push(values.join(' ')));
  try {
    await work();
  } finally {
    mock.mock.restore();
  }
  return lines.join('\n');
}

/** The environment without the Git variables of a hook that runs the tests. */
const gitEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));

test('init --check reports the state folder and local file of linked and unlinked projects', async (t) => {
  const { directory, write } = await folder(t, { ...API, stateFile: 'state.json' });
  await write('forms.yml', { version: 2, portals: PORTALS, stateDirectory: 'kept' });
  await write('forms.local.yml', { port: 0 });
  await write('paqvilo.config.yml', {
    sites: { api: { mirage: { runtime: { kind: 'dataverse-api' }, project: 'api.yml' } } },
  });
  execFileSync('git', ['init', '--quiet'], { cwd: directory, env: gitEnvironment() });
  const findings = async () =>
    (await inspectProjectPaths(directory, { processEnv: {} })).diagnostics
      .filter(({ code }) => code.endsWith('_NOT_IGNORED'))
      .map(({ site, code, file }) => [site, code, path.relative(directory, file)]);
  const all = [
    ['api', 'PROJECT_STATE_FOLDER_NOT_IGNORED', ''],
    [undefined, 'PROJECT_STATE_FOLDER_NOT_IGNORED', path.join('kept', 'web')],
    [undefined, 'PROJECT_STATE_FOLDER_NOT_IGNORED', path.join('kept', 'forms')],
    [undefined, 'PROJECT_LOCAL_FILE_NOT_IGNORED', 'forms.local.yml'],
  ];
  assert.deepEqual(await findings(), all);
  await write('.gitignore', 'state.json\nkept/\n*.local.yml\n');
  assert.deepEqual(await findings(), all.slice(0, 1), 'the keys beside an ignored state file count too');
  await write('api.yml', { ...API, stateFile: '.paqvilo/api/state.json' });
  await write('.gitignore', '.paqvilo/\nkept/\n*.local.yml\n');
  assert.deepEqual(await findings(), []);
});

// @test-kind contract: paqvilo init --check, the command the guides name, lists what Git would take (docs/configuration.md)
test('paqvilo init --check prints the ignore findings and fails', async (t) => {
  const { directory, write } = await folder(t, { ...API, stateFile: 'state.json' });
  await write('api.local.yml', { port: 0 });
  await write('paqvilo.config.yml', {
    sites: { api: { mirage: { runtime: { kind: 'dataverse-api' }, project: 'api.yml' } } },
  });
  execFileSync('git', ['init', '--quiet'], { cwd: directory, env: gitEnvironment() });
  const checked = async () => {
    let exit;
    const output = await captureLog(t, async () => {
      exit = await runInit(['--check', directory, '--json']);
    });
    const found = JSON.parse(output).todo.filter(({ kind }) => kind.endsWith('_NOT_IGNORED'));
    return { exit, found: found.map(({ kind, file, severity }) => [kind, file, severity]) };
  };
  assert.deepEqual(await checked(), {
    exit: 1,
    found: [
      ['PROJECT_STATE_FOLDER_NOT_IGNORED', '.', 'error'],
      ['PROJECT_LOCAL_FILE_NOT_IGNORED', 'api.local.yml', 'error'],
    ],
  });
  // Without a usable catalogue the project files are checked all the same: they run with --project alone.
  const { found } = await checked();
  await fs.rm(path.join(directory, 'paqvilo.config.yml'));
  assert.deepEqual((await checked()).found, found);
  await write('.gitignore', 'state.json\nmirage-vault.key\nblobs/\n*.local.yml\n');
  assert.deepEqual((await checked()).found, []);
});

test('the ignore rules of new projects cover the local files and state of a project', async (t) => {
  for (const template of ['templates/project', 'examples/project']) {
    const { directory, write } = await folder(t);
    await write('.gitignore', await fs.readFile(new URL(`../${template}/gitignore.template`, import.meta.url), 'utf8'));
    execFileSync('git', ['init', '--quiet'], { cwd: directory, env: gitEnvironment() });
    const files = ['api.local.yml', 'mirage/api.local.yaml', 'api.local.json', '.paqvilo/api/mirage-vault.key'];
    const ignored = execFileSync('git', ['check-ignore', '--stdin'], {
      cwd: directory,
      env: gitEnvironment(),
      input: [...files, 'api.yml', 'mirage/api.json'].join('\n'),
      encoding: 'utf8',
    });
    assert.deepEqual(ignored.trim().split('\n'), files, template);
  }
});
