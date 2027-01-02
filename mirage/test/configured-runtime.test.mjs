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
import { resolveSolutionRoots } from '../lib/solution-roots.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { withoutToolkitEnvironment } from '../../test/fixture.mjs';
import { ITEM_ENTITY } from './support/simulation-pack-fixture.mjs';
import { freePorts } from './support/free-ports.mjs';
import { repositoryFiles } from './support/repository-files.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const execFileAsync = promisify(execFile);
const CONTACT = '55555555-5555-4555-8555-555555555555';
const OTHER_CONTACT = '77777777-7777-4777-8777-777777777777';
const HOSTED = 'https://worker.example.test/';
const APPLICATION = '66666666-6666-4666-8666-666666666666';

const pack = `export default {
  id: 'contoso', name: 'Contoso', description: 'Invented pack', matches: () => true,
  presets: () => ({ core: { name: 'Core', description: 'One row',
    mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
    tables: { contact: [{ contactid: '${CONTACT}', fullname: 'Ada Example' }] },
    plugins: [{ id: 'greeting', entity: 'contact', operations: ['create'], set: { nickname: 'Ada' } }] } }),
  datasets: { extra: { tables: { contact: [{ contactid: '${OTHER_CONTACT}', fullname: 'Grace Example' }] } } },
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
          'with-data': { preset: 'core', datasets: ['extra'] },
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

test('embedded starts leave configured Dataverse ports to the development runtime', async (t) => {
  const { root, ...site } = await profileSite(t);
  const dev = await owned(t, createSimulator({ ...site, dataverse: { enabled: true }, watch: false }));
  const port = Number(new URL(dev.dataverse.origin).port);
  const edited = structuredClone(catalogue);
  const mirage = edited.sites.contoso.mirage;
  Object.assign(mirage.dataverse, { enabled: true, port, tlsPort: port, tds: { enabled: true, port } });
  mirage.profiles.plain.dataverse = { port };
  await fs.writeFile(site.config, JSON.stringify(edited));
  const selection = await resolveRuntimeSelection(site);
  const configured = runtimeOptions({ catalogue: selection.cfg.mirageConfig }).dataverse;
  assert.equal(configured.port, port);
  const api = configuredRuntimeOptions(selection).dataverse;
  assert.deepEqual(api, { ...configured, port: 0, tlsPort: 0, tds: { enabled: true, port: 0 } });
  const plain = await owned(t, createSimulator({ ...site, watch: false }));
  const context = await createMirageContext(site);
  const profiled = await owned(t, context.createSimulator({ profile: 'plain', watch: false }));
  assert.equal(new Set([dev, plain, profiled].map((sim) => sim.dataverse.origin)).size, 3);
  await assert.rejects(createSimulator({ ...site, profile: 'plain', dataverse: { port }, watch: false }), /EADDRINUSE/);
  await assert.rejects(fs.stat(path.join(root, 'state.json')), { code: 'ENOENT' });
});

test('a site can start companions without a profile and a profile can replace that list', async (t) => {
  const { root: _root, ...site } = await profileSite(t);
  const edited = structuredClone(catalogue);
  const mirage = edited.sites.contoso.mirage;
  mirage.preset = 'core';
  mirage.companionServices = mirage.profiles['dev-companion'].companionServices;
  mirage.profiles.quiet = { companionServices: [] };
  mirage.profiles.derived = { extends: 'quiet' };
  await fs.writeFile(site.config, JSON.stringify(edited));
  const selection = await resolveRuntimeSelection(site);
  for (const profile of ['quiet', 'derived'])
    assert.deepEqual(configuredRuntimeOptions(selection, { profile }).startupProfile.companionServices, []);
  for (const profile of [undefined, 'plain']) {
    const sim = await owned(t, createSimulator({ ...site, profile, watch: false }));
    const receipt = sim.state().status.startupPreset;
    assert.equal(receipt.profile, profile);
    assert.equal(receipt.companionServices, 'ready');
    const { to } = sim.state().config.pluginOutbound.rewrites.find(({ from }) => from === HOSTED);
    assert.equal(await (await fetch(to)).text(), 'ready');
    await sim.close();
    await assert.rejects(fetch(to));
  }
});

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
  const unknown = /Unknown startup profile "dev" of site 'contoso'\. Its profiles: dev-companion, plain, with-data\./;
  const context = await createMirageContext(site);
  for (const profile of ['dev', 'constructor']) {
    const expected = profile === 'dev' ? unknown : /Its profiles: dev-companion, plain, with-data\./;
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
  // Without a profile the preset is the caller's choice. Settings of the API switch it on, though the site leaves it off.
  const plain = configuredRuntimeOptions(selection, { dataverse: { localeId: 1031 } });
  assert.equal(plain.preset, undefined);
  const configured = configuredRuntimeOptions(selection).dataverse;
  assert.equal(configured.enabled, false);
  assert.deepEqual(plain.dataverse, { ...configured, enabled: true, localeId: 1031 });
});

test('a call that pins a port keeps the other configured settings', async (t) => {
  const { root: _root, ...site } = await profileSite(t);
  const edited = structuredClone(catalogue);
  const { mirage } = edited.sites.contoso;
  Object.assign(mirage.dataverse, { enabled: true, localeId: 1031, tds: { enabled: false, port: 9100 } });
  mirage.providers = {
    storage: { files: { kind: 'local-disk' } },
    azureEndpoints: { key: 'development', storage: { provider: 'files', blobPort: 9101 }, serviceBus: false },
  };
  await fs.writeFile(site.config, JSON.stringify(edited));
  const selection = await resolveRuntimeSelection(site);
  for (const profile of [undefined, 'plain']) {
    const options = (settings) => configuredRuntimeOptions(selection, { profile, ...settings });
    const { dataverse, providers } = options({});
    assert.equal(dataverse.applications[0].appId, APPLICATION);
    assert.deepEqual(options({ dataverse: { port: 9200, applications: undefined } }).dataverse, {
      ...dataverse,
      port: 9200,
    });
    assert.deepEqual(options({ dataverse: { tds: { port: 9201 } } }).dataverse, {
      ...dataverse,
      tds: { enabled: false, port: 9201 },
    });
    assert.deepEqual(options({ dataverse: { applications: [] } }).dataverse, { ...dataverse, applications: [] });
    assert.equal(options({ dataverse: { enabled: false } }).dataverse.enabled, false);
    assert.equal(options({ dataverse: null }).dataverse, null);
    const { azureEndpoints } = providers;
    assert.deepEqual(options({ providers: { azureEndpoints: { storage: { blobPort: 9202 } } } }).providers, {
      ...providers,
      azureEndpoints: { ...azureEndpoints, storage: { ...azureEndpoints.storage, blobPort: 9202 } },
    });
    // An option without a value leaves the setting beside it and below it in place.
    for (const given of [
      { azureEndpoints: { storage: { blobPort: 9202 } }, storage: undefined },
      { azureEndpoints: { key: undefined, storage: { provider: undefined, blobPort: 9202 }, serviceBus: undefined } },
    ])
      assert.deepEqual(options({ providers: given }).providers, {
        ...providers,
        azureEndpoints: { ...azureEndpoints, storage: { ...azureEndpoints.storage, blobPort: 9202 } },
      });
    assert.deepEqual(options({ providers: { azureEndpoints: undefined, storage: undefined } }).providers, providers);
    assert.deepEqual(options({ dataverse: { tds: { port: 9201, enabled: undefined } } }).dataverse.tds, {
      enabled: false,
      port: 9201,
    });
    const replaced = { storage: { other: { kind: 'local-disk' } } };
    assert.deepEqual(options({ providers: replaced }).providers, replaced, 'other providers replace the setting');
  }
});

test('an application of the project file signs in on the port that the call pins', async (t) => {
  const { root } = await sourceFixture(t, {
    prefix: 'paqvilo-pinned-',
    files: {
      'project.yml': JSON.stringify({
        version: 2,
        runtime: { kind: 'dataverse-api' },
        dataverse: {
          enabled: true,
          tenantId: OTHER_CONTACT,
          applications: catalogue.sites.contoso.mirage.dataverse.applications,
        },
      }),
    },
  });
  const secret = 'invented-local-secret';
  const before = process.env.INVENTED_CLIENT_SECRET;
  process.env.INVENTED_CLIENT_SECRET = secret;
  t.after(() => {
    if (before === undefined) delete process.env.INVENTED_CLIENT_SECRET;
    else process.env.INVENTED_CLIENT_SECRET = before;
  });
  const [port] = await freePorts(1);
  const app = await owned(
    t,
    createSimulator({
      projectFile: path.join(root, 'project.yml'),
      port: 0,
      dataverse: { port, tds: { enabled: false } },
      watch: false,
      log: () => {},
    }),
  );
  const { origin } = app.dataverse;
  assert.equal(Number(new URL(origin).port), port);
  const response = await fetch(`${origin}/${OTHER_CONTACT}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APPLICATION,
      client_secret: secret,
      scope: `${origin}/.default`,
    }),
  });
  assert.equal(response.status, 200);
});

test('selectors that do not belong together are refused by name', async (t) => {
  const { root, config, site } = await profileSite(t);
  const sourceDir = path.join(root, 'portal');
  const projectFile = path.join(root, 'portals.yml');
  await fs.writeFile(projectFile, 'version: 2\nportals: [{ id: main, path: portal }]\n');
  for (const [options, message] of [
    [{ config }, /takes config only with site\. Missing: site\./],
    [{ site }, /takes site only with config\. Missing: config\./],
    [{ profile: 'plain' }, /takes profile only with config and site\. Missing: config and site\./],
    [{ sourceDir, repo: root }, /takes repo only with config\. Missing: config\./],
    [{ sourceDir, sourceProfile: 'stage' }, /takes sourceProfile only with config and site\./],
    [{ config, site, portalId: 'main' }, /takes portalId only with projectFile\. Missing: projectFile\./],
    [{ projectFile, profile: 'plain' }, /takes profile only with config and site\./],
    [{ config, site, projectFile, sourceProfile: 'stage' }, /takes either projectFile or sourceProfile, not both/],
  ])
    for (const start of [createSimulator, preflight])
      await assert.rejects(start(options), (error) => {
        assert.equal(error.name, 'TypeError', error.message);
        assert.match(error.message, new RegExp(`^${start.name}\\(options\\) `));
        assert.match(error.message, message);
        return true;
      });
  for (const start of [createSimulator, preflight])
    await assert.rejects(start({ projectFile, portalId: 'other' }), /Portal 'other' is not configured in/);
  await assert.rejects(createSimulator({ sourceDir, env: 'nope' }), {
    name: 'TypeError',
    message: 'createSimulator(options) takes env only with config and site. Missing: config and site.',
  });
  // preflight's own `env` is the environment that references resolve in.
  assert.equal((await preflight({ sourceDir, env: {} })).runtime.kind, 'power-pages');
});

test('a context refuses selectors that would leave it unbound or have no effect', async (t) => {
  const { root, config, site } = await profileSite(t);
  for (const [options, message] of [
    [{ site }, /takes site only with config\. Missing: config\./],
    [{ config, env: 'local' }, /takes env only with config and site\. Missing: site\./],
    [{ config, sourceProfile: 'stage' }, /takes sourceProfile only with config and site\. Missing: site\./],
    [{ repo: root }, /takes repo only with config\. Missing: config\./],
    [{ portalId: 'main' }, /takes portalId only with projectFile\. Missing: projectFile\./],
  ])
    await assert.rejects(createMirageContext(options), (error) => {
      assert.equal(error.name, 'TypeError', error.message);
      assert.match(error.message, message);
      return true;
    });
  assert.equal(
    (await createMirageContext({ config, repo: root })).packs.length,
    1,
    'a catalogue alone binds its packs',
  );
});

test('an option that is undefined leaves the configured value in place', async (t) => {
  const { root: _root, ...site } = await profileSite(t);
  const undefinedOptions = { preset: undefined, dataverse: undefined, startupProfile: undefined, port: undefined };
  for (const start of [
    (options) => createSimulator({ ...site, ...options }),
    async (options) => (await createMirageContext(site)).createSimulator(options),
  ]) {
    const sim = await owned(t, start({ profile: 'dev-companion', ...undefinedOptions, watch: false }));
    assert.equal(sim.store.state.tables.contact.length, 1);
    assert.ok(sim.dataverse.origin);
    assert.equal(sim.state().status.startupPreset.companionServices, 'ready');
    await sim.close();
  }
});

test('a profile seeds its datasets through the API', async (t) => {
  const { root, ...site } = await profileSite(t);
  const stateFile = path.join(root, 'state', 'state.json');
  const sim = await owned(t, createSimulator({ ...site, profile: 'with-data', stateFile, watch: false }));
  assert.deepEqual(sim.store.state.tables.contact.map((row) => row.fullname).sort(), ['Ada Example', 'Grace Example']);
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
      'model-driven.yml': 'version: 2\nextends: ./paqvilo.config.yml\nsite: main\nruntime: { kind: model-driven }\n',
      'organization.yml': JSON.stringify({
        sites: {
          org: {
            mirage: {
              runtime: { kind: 'dataverse-api' },
              solutionRoots: ['./solution'],
              uploadedAssemblies: 'placeholder',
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
      'linked.yml': JSON.stringify({
        sites: {
          main: {
            source: 'main',
            environments: { local: 'http://127.0.0.1:8787' },
            mirage: { project: './portals.yml' },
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

/** What the two ways to start a runtime must have in common. */
async function runtimeFacts(runtime) {
  const [status, environment] = [await admin(runtime, 'status'), await admin(runtime, 'environment')];
  const { solutionRoots, project, inventory, startupPreset, dataverse } = status;
  const { name, mode, applied } = startupPreset;
  return {
    kind: status.runtime.kind,
    solutionRoots,
    project,
    inventory,
    startupPreset: { name, mode, applied },
    dataverse: dataverse.enabled,
    profile: environment.profileSelection.profile,
  };
}
for (const [name, flags, select] of [
  [
    'createSimulator({ projectFile }) starts the standalone runtime that mirage start --project starts',
    ['--project', 'standalone.yml'],
    (root) => ({ projectFile: path.join(root, 'standalone.yml') }),
  ],
  [
    'a model-driven project that extends a catalogue site starts as mirage start --project starts it',
    ['--project', 'model-driven.yml'],
    (root) => ({ projectFile: path.join(root, 'model-driven.yml') }),
  ],
  [
    'a site without a portal starts as mirage start --config --site starts it',
    ['--config', 'organization.yml', '--site', 'org'],
    (root) => ({ config: path.join(root, 'organization.yml'), site: 'org' }),
  ],
])
  test(name, async (t) => {
    const root = await projectFiles(t);
    const bin = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
    const command = async (action, ...more) => {
      const args = [bin, 'mirage', action, ...flags, ...more, '--json'];
      return JSON.parse((await execFileAsync(process.execPath, args, { cwd: root })).stdout);
    };
    const started = await command('start', '--port', '0', '--state', path.join(root, 'command', 'state.json'));
    let expected;
    try {
      expected = await runtimeFacts(started);
    } finally {
      await command('stop');
    }
    const selection = select(root);
    const sim = await owned(t, createSimulator({ ...selection, watch: false }));
    assert.deepEqual(await runtimeFacts(sim), expected);
    assert.equal(expected.profile, 'development');
    assert.equal(sim.store.state.tables.contact[0].fullname, 'Ada Example');
    await sim.close();
    assert.equal((await preflight(selection)).runtime.kind, expected.kind);
    const context = await createMirageContext(selection);
    assert.ok(context.presetLibrary.core, 'the packs are bound');
    const bound = await owned(t, context.createSimulator({ watch: false }));
    assert.equal((await runtimeFacts(bound)).kind, expected.kind);
  });

test('a site without a portal refuses env, which would have no effect', async (t) => {
  const root = await projectFiles(t);
  const selection = { config: path.join(root, 'organization.yml'), site: 'org', env: 'nope' };
  for (const start of [createSimulator, createMirageContext])
    await assert.rejects(start(selection), { name: 'TypeError', message: /env selects an environment of a portal/ });
});

test('watch: false of a project applies when a site links it', async (t) => {
  const root = await projectFiles(t);
  let watchers = 0;
  const sourceWatcher = () => {
    watchers++;
    return { on() {}, off() {}, once: (event, listener) => event === 'ready' && listener(), close: async () => {} };
  };
  const site = { config: path.join(root, 'linked.yml'), site: 'main' };
  const sim = await owned(t, createSimulator({ ...site, sourceWatcher }));
  assert.equal(sim.state().status.project.portal, 'main', 'the project is linked');
  const bound = await owned(t, (await createMirageContext(site)).createSimulator({ sourceWatcher }));
  assert.equal(watchers, 0);
  await Promise.all([sim.close(), bound.close()]);
});

test('discovered Solutions keep their derived order when the site says explicit', async (t) => {
  withoutToolkitEnvironment(t);
  const solution = (name) =>
    `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName></SolutionManifest></ImportExportXml>`;
  const { root } = await sourceFixture(t, {
    prefix: 'paqvilo-discovered-',
    files: {
      ...repositoryFiles('site'),
      ...portalFiles('site/portal', '11111111-1111-4111-8111-111111111111'),
      'core/Other/Solution.xml': solution('Core'),
      'site/paqvilo.config.yml': JSON.stringify({
        sites: {
          main: {
            source: 'portal',
            environments: { local: 'http://127.0.0.1:8787' },
            mirage: { solutionOrder: 'explicit' },
          },
        },
      }),
    },
  });
  const selection = await resolveRuntimeSelection({ config: path.join(root, 'site/paqvilo.config.yml'), site: 'main' });
  const { roots, order } = await resolveSolutionRoots({
    sourceDir: selection.sourceDir,
    catalogue: selection.cfg.mirageConfig,
  });
  assert.equal(roots.length, 1);
  assert.deepEqual([selection.solutionRoots, selection.solutionOrder], [roots, order]);
  assert.deepEqual(configuredRuntimeOptions(selection).solutionOrder, 'derived');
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
