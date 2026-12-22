// @test-kind contract: the public factories read a catalogue site, a startup profile and a project file as `mirage start` does (docs/public-api.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createMirageContext, createSimulator, loadProjectConfig, preflight, readStateFile } from '../api.mjs';
import { runtimeOptions } from '../lib/config-keys.mjs';
import { configuredRuntimeOptions, resolveRuntimeSelection } from '../lib/configured-runtime.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { withoutToolkitEnvironment } from '../../test/fixture.mjs';
import { ITEM_ENTITY } from './support/simulation-pack-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const execFileAsync = promisify(execFile);
const CONTACT = '55555555-5555-4555-8555-555555555555';
const HOSTED = 'https://worker.example.test/';
const APPLICATION = '66666666-6666-4666-8666-666666666666';

const pack = `export default {
  id: 'contoso', name: 'Contoso', description: 'Invented pack', matches: () => true,
  presets: () => ({ core: { name: 'Core', description: 'One row',
    mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
    tables: { contact: [{ contactid: '${CONTACT}', fullname: 'Ada Example' }] },
    plugins: [{ id: 'greeting', entity: 'contact', operations: ['create'], set: { nickname: 'Ada' } }] } }),
};`;
const worker = `import http from 'node:http';
http.createServer((request, response) => response.end('ready')).listen(Number(process.env.PORT), '127.0.0.1');`;
const portalFiles = (folder, id) => ({
  [`${folder}/website.yml`]: `adx_name: Contoso\nadx_websiteid: ${id}\n`,
  [`${folder}/web-pages/home/Home.webpage.yml`]: `adx_name: Home\nadx_partialurl: /\nadx_webpageid: ${id.replace(/1/g, '2')}\n`,
});
const catalogue = {
  sites: {
    contoso: {
      source: 'portal',
      environments: { local: 'http://127.0.0.1:8787' },
      mirage: {
        dataPacks: [{ id: 'contoso', module: './pack.mjs' }],
        dataverse: {
          enabled: false,
          tls: false,
          applications: [
            {
              appId: APPLICATION,
              displayName: 'Invented client',
              secretEnvironmentVariable: 'INVENTED_CLIENT_SECRET',
            },
          ],
        },
        deploymentProfiles: { profiles: { development: { environmentVariables: './development.json' } } },
        profiles: {
          'dev-companion': {
            preset: 'core',
            deploymentProfile: 'development',
            environmentVariables: { x_Region: 'north' },
            dataverse: { enabled: true, port: 0 },
            companionServices: [
              {
                name: 'worker',
                command: [process.execPath, 'worker.mjs'],
                port: 0,
                readinessPath: '/',
                rewriteFrom: [HOSTED],
                pluginRules: { greeting: false },
              },
            ],
          },
          plain: { preset: 'core' },
        },
      },
    },
  },
};

async function profileSite(t) {
  withoutToolkitEnvironment(t);
  const { root } = await sourceFixture(t, {
    prefix: 'paqvilo-configured-',
    files: {
      ...portalFiles('portal', '11111111-1111-4111-8111-111111111111'),
      'pack.mjs': pack,
      'worker.mjs': worker,
      'development.json': '{"EnvironmentVariables":[]}',
      'paqvilo.config.yml': JSON.stringify(catalogue),
    },
  });
  return { root, config: path.join(root, 'paqvilo.config.yml'), site: 'contoso' };
}
const owned = async (t, starting) => {
  const sim = await starting;
  ownedFixture(t).add(() => sim.close());
  return sim;
};
const admin = async (sim, route) => (await fetch(new URL(`/_sim/api/${route}`, sim.adminUrl))).json();
const greeting = (state) => state.plugins.find(({ id }) => id === 'greeting');

for (const [name, start] of [
  ['createSimulator({ config, site, profile })', (site, options) => createSimulator({ ...site, ...options })],
  [
    'createMirageContext().createSimulator({ profile })',
    async (site, options) => (await createMirageContext(site)).createSimulator(options),
  ],
])
  test(`${name} applies the whole startup profile, and close() stops its companion`, async (t) => {
    const { root, ...site } = await profileSite(t);
    const stateFile = path.join(root, 'state', 'state.json');
    const sim = await owned(t, start(site, { profile: 'dev-companion', stateFile, port: 0, watch: false }));
    assert.deepEqual(
      sim.store.state.tables.contact.map((row) => row.fullname),
      ['Ada Example'],
    );
    const { profile, mode, companionServices } = sim.state().status.startupPreset;
    assert.deepEqual(
      { profile, mode, companionServices },
      { profile: 'dev-companion', mode: 'bootstrap', companionServices: 'ready' },
    );
    assert.ok(sim.dataverse.origin, 'the profile enables the Dataverse API');
    assert.equal((await admin(sim, 'environment')).profileSelection.profile, 'development');

    const { rewrites } = sim.state().config.pluginOutbound;
    const { to } = rewrites.find(({ from }) => from === HOSTED);
    assert.equal(await (await fetch(to)).text(), 'ready');
    assert.equal(greeting(sim.store.state).enabled, false, 'the companion switches the rule off while it runs');
    await sim.close();
    await assert.rejects(fetch(to), 'close() stops the companion');
    assert.notEqual(greeting(await readStateFile(stateFile)).enabled, false, 'close() restores the rule');
  });

test('an unknown startup profile fails with the IDs of the site, before anything starts', async (t) => {
  const { root, ...site } = await profileSite(t);
  const stateFile = path.join(root, 'state', 'state.json');
  const unknown = /Unknown startup profile "dev" of site 'contoso'\. Its profiles: dev-companion, plain\./;
  const context = await createMirageContext(site);
  for (const profile of ['dev', 'constructor']) {
    const expected = profile === 'dev' ? unknown : /Its profiles: dev-companion, plain\./;
    await assert.rejects(createSimulator({ ...site, profile, stateFile }), expected);
    await assert.rejects(context.createSimulator({ profile, stateFile }), expected);
  }
  await assert.rejects(fs.stat(path.dirname(stateFile)), { code: 'ENOENT' });
  await assert.rejects(
    async () => (await createMirageContext()).createSimulator({ profile: 'dev' }),
    /pass config and site with profile/,
  );
});

test('options beside a profile win, and dataverse and environment variables change field by field', async (t) => {
  const { root: _root, ...site } = await profileSite(t);
  const selection = await resolveRuntimeSelection(site);
  const options = configuredRuntimeOptions(selection, {
    profile: 'dev-companion',
    presetMode: 'always',
    dataverse: { localeId: 1031 },
    environmentVariables: { x_Extra: 'yes' },
  });
  assert.equal(options.presetMode, 'always');
  assert.equal(options.preset, 'core');
  assert.equal(options.dataverse.enabled, true);
  assert.equal(options.dataverse.localeId, 1031);
  assert.equal(options.dataverse.applications[0].appId, APPLICATION, 'the applications of the site stay');
  assert.deepEqual(options.environmentVariables, { x_Region: 'north', x_Extra: 'yes' });
  // Without a profile a context keeps its rule: the preset is the caller's choice and an option replaces the setting.
  const plain = configuredRuntimeOptions(selection, { dataverse: { localeId: 1031 } });
  assert.equal(plain.preset, undefined);
  assert.deepEqual(plain.dataverse, { localeId: 1031 });
});

test('selectors that do not belong together are refused by name', async (t) => {
  const { root, config, site } = await profileSite(t);
  const projectFile = path.join(root, 'portals.yml');
  await fs.writeFile(projectFile, 'version: 2\nportals: [{ id: main, path: portal }]\n');
  for (const [options, message] of [
    [{ config }, /requires config and site together/],
    [{ site }, /requires config and site, or projectFile/],
    [{ profile: 'plain' }, /requires config and site, or projectFile/],
    [{ config, site, portalId: 'main' }, /portalId selects a portal of a projectFile/],
    [{ projectFile, portalId: 'other' }, /Portal 'other' is not configured in/],
    [{ projectFile, profile: 'plain' }, /pass config and site with profile/],
  ])
    for (const start of [createSimulator, preflight]) await assert.rejects(start(options), message);
});

async function projectFiles(t) {
  withoutToolkitEnvironment(t);
  const { root } = await sourceFixture(t, {
    prefix: 'paqvilo-project-file-',
    files: {
      ...portalFiles('main', '11111111-1111-4111-8111-111111111111'),
      ...portalFiles('second', '11111111-1111-4111-8111-111111111112'),
      'solution/Entities/x_item/Entity.xml': ITEM_ENTITY,
      'builds/readme.txt': 'Invented build folder',
      'development.json': '{"EnvironmentVariables":[]}',
      'pack.mjs': pack,
      'paqvilo.config.yml': JSON.stringify({
        sites: {
          main: {
            source: 'main',
            mirage: {
              solutionRoots: ['./solution'],
              uploadedAssemblies: 'placeholder',
              pluginAssemblyBuilds: './builds',
              dataverse: { enabled: true, tls: false },
              dataPacks: ['./pack.mjs'],
              preset: 'core',
              deploymentProfiles: {
                default: 'development',
                profiles: { development: { environmentVariables: './development.json' } },
              },
            },
          },
        },
      }),
      'standalone.yml': 'version: 2\nextends: ./paqvilo.config.yml\nsite: main\nruntime: { kind: dataverse-api }\n',
      'portals.yml': JSON.stringify({
        version: 2,
        defaultPortal: 'second',
        watch: false,
        preset: 'core',
        uploadedAssemblies: 'placeholder',
        pluginAssemblyBuilds: './builds',
        solutions: [{ id: 'core', path: './solution' }],
        dataPacks: [{ id: 'contoso', module: './pack.mjs' }],
        deploymentProfiles: {
          default: 'development',
          profiles: { development: { environmentVariables: './development.json' } },
        },
        portals: [
          { id: 'main', path: './main' },
          {
            id: 'second',
            path: './second',
            observed: { loginPath: '/SignIn', evidence: 'Invented capture note, 2026-01-01' },
          },
        ],
      }),
    },
  });
  return root;
}

test('a project file resolves to the settings that the command line starts it with', async (t) => {
  const root = await projectFiles(t);
  for (const [file, kind] of [
    ['standalone.yml', 'dataverse-api'],
    ['portals.yml', 'power-pages'],
  ]) {
    const projectFile = path.join(root, file);
    const project = await loadProjectConfig(pathToFileURL(projectFile));
    const portal = kind === 'power-pages' ? project.portals.find(({ id }) => id === 'second') : null;
    const options = configuredRuntimeOptions(await resolveRuntimeSelection({ projectFile }));
    // mirage/cli-command.mjs starts a project with these options and the roots of the project or its portal.
    const started = runtimeOptions({ project, portal });
    for (const key of ['observed', 'uploadedAssemblies', 'pluginAssemblyBuilds', 'runtime', 'dataverse'])
      assert.deepEqual(options[key], started[key], `${file}: ${key}`);
    assert.deepEqual(options.solutionRoots, (portal ?? project).solutionRoots);
    assert.deepEqual(options.solutionRoots, [path.join(root, 'solution')]);
    assert.equal(options.uploadedAssemblies, 'placeholder');
    assert.equal(options.pluginAssemblyBuilds, path.join(root, 'builds'));
    assert.equal(options.deploymentProfiles.default, 'development');
    assert.equal(
      options.deploymentProfiles.profiles.development.environmentVariables,
      path.join(root, 'development.json'),
    );
    if (portal) assert.equal(options.observed.loginPath, '/SignIn');
  }
});

test('createSimulator({ projectFile }) starts the standalone runtime that mirage start --project starts', async (t) => {
  const root = await projectFiles(t);
  const projectFile = path.join(root, 'standalone.yml');
  const bin = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
  const command = async (action, ...flags) => {
    const args = [bin, 'mirage', action, '--project', projectFile, ...flags, '--json'];
    return JSON.parse((await execFileAsync(process.execPath, args, { cwd: root })).stdout);
  };
  const facts = async (runtime) => {
    const [status, environment] = [await admin(runtime, 'status'), await admin(runtime, 'environment')];
    const { solutionRoots, project, inventory, startupPreset, dataverse } = status;
    const { name, mode, applied } = startupPreset;
    return {
      solutionRoots,
      project,
      inventory,
      startupPreset: { name, mode, applied },
      dataverse: dataverse.enabled,
      profile: environment.profileSelection.profile,
    };
  };
  const stateFile = path.join(root, 'command', 'state.json');
  const started = await command('start', '--port', '0', '--state', stateFile);
  let expected;
  try {
    expected = await facts(started);
  } finally {
    await command('stop');
  }
  const sim = await owned(t, createSimulator({ projectFile, watch: false }));
  assert.deepEqual(await facts(sim), expected);
  assert.equal(expected.profile, 'development');
  assert.equal(sim.store.state.tables.contact[0].fullname, 'Ada Example');
});

test('createSimulator({ projectFile, portalId }) starts one portal, by default the default portal', async (t) => {
  const root = await projectFiles(t);
  const projectFile = path.join(root, 'portals.yml');
  for (const [portalId, expected] of [
    [undefined, 'second'],
    ['main', 'main'],
  ]) {
    const sim = await owned(t, createSimulator({ projectFile, ...(portalId ? { portalId } : {}) }));
    const { status } = sim.state();
    assert.equal(status.project.portal, expected);
    assert.equal(status.startupPreset.applied, true, 'the preset of the project applies');
    await sim.close();
  }
  const context = await createMirageContext({ projectFile, portalId: 'main' });
  const bound = await owned(t, context.createSimulator({}));
  assert.equal(bound.state().status.project.portal, 'main');
  assert.ok(context.presetLibrary.core, 'the packs of the project are bound');
});

test('preflight reads a site with a profile and a project file, and reports a missing Solution folder', async (t) => {
  const { root: _root, ...site } = await profileSite(t);
  const report = await preflight({ ...site, profile: 'dev-companion', env: {} });
  assert.equal(report.runtime.kind, 'power-pages');
  const root = await projectFiles(t);
  const projectFile = path.join(root, 'standalone.yml');
  assert.equal((await preflight({ projectFile })).runtime.kind, 'dataverse-api');
  await fs.rm(path.join(root, 'solution'), { recursive: true });
  await assert.rejects(createSimulator({ projectFile }), /source directory does not exist/);
  assert.ok((await preflight({ projectFile })).summary.blocking > 0);
});
