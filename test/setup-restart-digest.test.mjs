// @test-kind contract: Setup asks for a restart after a change of any setting that a running preview loaded, and only then.
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { SetupStore } from '../lense/setup/store.mjs';
import { catalogueKeys, projectKeys } from '../mirage/lib/config-keys.mjs';
import { watchConfiguration } from '../mirage/lib/configuration-watch.mjs';

/** One changed value of each setting. A new setting needs a value here, which shows that the comparison covers it. */
const CHANGED = {
  project: './linked.yml',
  solutionRoots: ['core'],
  solutionOrder: 'explicit',
  dataPacks: ['./pack.mjs'],
  connectorScripts: [{ connector: 'x_api', sha256: 'a'.repeat(64) }],
  port: 8791,
  stateFile: '.paqvilo/other/state.json',
  browser: { channel: 'chrome' },
  startupTimeout: 200_000,
  preStart: [['node', 'build.mjs']],
  nodeHeapMb: 4096,
  dotnetBuilds: { orders: { project: 'Orders.csproj' } },
  companionServices: [{ name: 'worker', command: ['node', 'worker.mjs'], port: 0 }],
  profiles: { alpha: { startPath: '/alpha' } },
  operations: { 'cloud-flow:x_total': { mode: 'disabled' } },
  operationGroups: { money: { operations: { 'cloud-flow:x_total': { mode: 'disabled' } } } },
  preset: 'demo',
  presetMode: 'bootstrap',
  presetConfiguration: 'apply',
  confinePortalPages: false,
  externalAssets: false,
  externalFrameOrigins: ['https://frames.contoso.com'],
  localResources: [{ url: 'https://cdn.contoso.com/app.js', file: './app.js' }],
  observed: { loginPath: '/login', evidence: 'Invented evidence' },
  dataModel: 'enhanced',
  authorizationModel: 'enhanced',
  bootstrapVersion: 5,
  compat: { footerSpacing: false },
  head: { scripts: ['./app.js'] },
  render: { timeLimitMs: 1000 },
  trace: { level: 'full' },
  time: { server: '+1d' },
  logs: { retain: 10 },
  sourceMaps: true,
  personaContexts: { maxInstances: 2 },
  identityProvider: { localAccounts: true },
  deploymentProfiles: { default: 'dev', profiles: { dev: { pages: 'dev.json' } } },
  corrections: './corrections.yml',
  acceptedFindings: './accepted-findings.yml',
  plainValues: ['Orders/Region'],
  hostedData: { texts: { file: './data.json', tables: { x_text: { columns: ['x_name'] } } } },
  platform: { QueryLinkEntityLimit: 1, evidence: 'Invented organization limit' },
  pluginOutbound: { allow: 'loopback' },
  webhookOrigins: ['http://backend:8080'],
  publicOrigins: ['https://portal.example.test'],
  uploadedAssemblies: 'placeholder',
  pluginAssemblyBuilds: './build',
  pluginAssemblySources: ['./src'],
  pluginSandboxAssemblies: './sandbox',
  dataverse: { enabled: true, port: 0 },
  runtime: { kind: 'model-driven' },
  simulation: { level: 'simulation' },
  modelDriven: { enabled: true },
  environmentVariables: { x_flag: '1' },
  implicitGrant: { signingKeys: [{ privateKeyFile: './signing.pem', thumbprint: 'A'.repeat(40) }] },
  connections: { x_orders: { provider: 'http', connector: 'x_orders' } },
  secrets: { 'invented/api-key': { source: 'environment', variable: 'INVENTED_API_KEY' } },
  localServices: { orders: { kind: 'http', baseUrl: 'http://127.0.0.1:7071' } },
  providers: { storage: { files: { kind: 'pack:x-pack/blob' } } },
  canvas: { enabled: true },
  pcf: { maxResourceBytes: 1000 },
  codeApps: [{ name: 'x-app', dir: './app' }],
};
/** Settings that belong to a project file beside the setting table. */
const PROJECT_ONLY = {
  lcid: 1031,
  stateDirectory: './state',
  references: [{ id: 'live', origin: 'https://reference.contoso.com' }],
  solutions: [{ id: 'core', path: './core' }],
  defaultPortal: 'shop',
};
/** What a setting needs beside it to have an effect. */
const BESIDE = {
  presetMode: { preset: 'demo' },
  companionServices: { runtime: { kind: 'dataverse-api' }, dotnetBuilds: CHANGED.dotnetBuilds },
};
/** Read by the start command only, by the checks and captures only, or already part of the settings that name them. */
const NO_RESTART = [
  'startupTimeout',
  'preStart',
  'dotnetBuilds',
  'operationGroups',
  'acceptedFindings',
  'plainValues',
  // The browser that Lense and the launcher open; the runtime does not read it.
  'browser',
  // A start without --profile reads none of them.
  'profiles',
];

const PORTALS = [
  { id: 'web', source: '.' },
  { id: 'shop', source: './core' },
];

async function workspace(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-digest-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const at = (name) => path.join(directory, name);
  for (const folder of ['core', 'app']) await fs.mkdir(at(folder));
  for (const file of ['app.js', 'dev.json', 'signing.pem', 'data.json']) await fs.writeFile(at(file), '{}');
  const project = async (file, settings) => {
    const portals = ['dataverse-api', 'model-driven'].includes(settings.runtime?.kind) ? {} : { portals: PORTALS };
    await fs.writeFile(at(file), YAML.stringify({ version: 2, port: 1, ...portals, ...settings }));
  };
  const catalogue = (mirage, more = {}) =>
    fs.writeFile(
      at('paqvilo.config.yml'),
      YAML.stringify({
        sites: {
          web: { source: '.', environments: { dev: 'https://web.contoso.com' }, mirage: { port: 1, ...mirage } },
          other: { source: '.', environments: { dev: 'https://other.contoso.com' }, ...more },
        },
      }),
    );
  return {
    at,
    project,
    catalogue,
    ofProject: () => new SetupStore({ directory, project: at('api.yml'), processEnv: {} }).runtimeIdentity(),
    ofSite: (runtime) => new SetupStore({ directory, processEnv: {} }).runtimeIdentity('web', 'Mirage', runtime),
  };
}

test('every Mirage setting of a catalogue site needs a restart, except those of the start command', async (t) => {
  const { catalogue, project, ofSite } = await workspace(t);
  await project('linked.yml', {});
  for (const key of catalogueKeys()) {
    assert.ok(Object.hasOwn(CHANGED, key), `a changed value for the new setting ${key}`);
    await catalogue(BESIDE[key] ?? {});
    const before = await ofSite();
    await catalogue({ ...BESIDE[key], [key]: CHANGED[key] });
    assert.equal((await ofSite()) !== before, !NO_RESTART.includes(key), key);
  }
});

test('every setting of a project file needs a restart, except those of the start command', async (t) => {
  const { project, ofProject } = await workspace(t);
  for (const key of [...projectKeys(), ...Object.keys(PROJECT_ONLY)]) {
    const value = CHANGED[key] ?? PROJECT_ONLY[key];
    assert.ok(value !== undefined, `a changed value for the new setting ${key}`);
    await project('api.yml', BESIDE[key] ?? {});
    const before = await ofProject();
    await project('api.yml', { ...BESIDE[key], [key]: value });
    assert.equal((await ofProject()) !== before, !NO_RESTART.includes(key), key);
  }
});

test('a change of the linked project of a site needs a restart of that site', async (t) => {
  const { catalogue, project, ofSite } = await workspace(t);
  await catalogue({ project: './linked.yml' });
  await project('linked.yml', {});
  const before = await ofSite();
  await project('linked.yml', { browser: CHANGED.browser });
  assert.equal(await ofSite(), before, 'the browser of the linked project');
  for (const change of [{ solutionOrder: 'explicit' }, { ...PROJECT_ONLY }, { stateFile: CHANGED.stateFile }]) {
    await project('linked.yml', change);
    assert.notEqual(await ofSite(), before, Object.keys(change).join());
  }
});

test('Setup and status follow a project portal’s origin and exported profile, also through a catalogue link', async (t) => {
  const { at, catalogue, project, ofProject, ofSite } = await workspace(t);
  const dev = 'https://dev.example.invalid';
  const references = [
    { id: 'dev', origin: dev, default: true },
    { id: 'qa', origin: 'https://qa.example.invalid' },
  ];
  const write = (portal) =>
    project('api.yml', { references, portals: [{ ...PORTALS[0], deploymentProfile: 'dev', ...portal }] });
  await catalogue({ project: './api.yml' });
  await write({});
  const args = { project: at('api.yml') };
  const cwd = at('.');
  const watches = [
    await watchConfiguration({ args, cwd }),
    await watchConfiguration({ args: { ...args, config: at('paqvilo.config.yml') }, cwd, site: 'web' }),
  ];
  const before = [await ofProject(), await ofSite()];
  for (const [portal, changed] of [
    [{ origin: dev }, false],
    [{ reference: 'dev' }, false],
    [{ origin: 'https://other.example.invalid' }, true],
    [{ reference: 'qa' }, true],
    [{ deploymentProfile: 'qa' }, true],
  ]) {
    await write(portal);
    const now = [await ofProject(), await ofSite()];
    for (const [index, check] of watches.entries()) {
      const message = JSON.stringify({ portal, linked: index === 1 });
      assert.equal(now[index] !== before[index], changed, message);
      assert.deepEqual(await check(), { changed, settings: changed ? ['portals'] : [] }, message);
    }
  }
});

test('a change of an operation group counts where the started profile uses the group', async (t) => {
  const { catalogue, ofSite } = await workspace(t);
  const groups = (mode) => ({
    operationGroups: { money: { operations: { 'cloud-flow:x_total': { mode } } } },
    profiles: { alpha: { startPath: '/', operationGroups: ['money'] } },
  });
  const started = { startupProfileName: 'alpha' };
  await catalogue(groups('disabled'));
  const [before, without] = [await ofSite(started), await ofSite()];
  await catalogue(groups('handler'));
  assert.notEqual(await ofSite(started), before);
  assert.equal(await ofSite(), without, 'a start without the profile reads neither');
});

test('comments, another site and the order of settings need no restart', async (t) => {
  const { at, catalogue, project, ofSite, ofProject } = await workspace(t);
  await catalogue({ port: 1, preset: 'demo' });
  const before = await ofSite();
  await catalogue({ preset: 'demo', port: 1 }, { startPath: '/x', mirage: { port: 2 } });
  await fs.appendFile(at('paqvilo.config.yml'), '# a note\n');
  await fs.writeFile(at('.gitignore'), 'dist/\n');
  assert.equal(await ofSite(), before);
  await project('api.yml', { lcid: 1033, nodeHeapMb: 4096 });
  const own = await ofProject();
  await fs.writeFile(
    at('api.yml'),
    '# a note\n' + YAML.stringify({ nodeHeapMb: 4096, lcid: 1033, port: 1, version: 2, portals: PORTALS }),
  );
  assert.equal(await ofProject(), own);
});
