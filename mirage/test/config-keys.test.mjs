// @test-kind contract: Paqvilo's own simulator administration, CLI, configuration and runtime behaviour
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MIRAGE_SETTINGS,
  configuredSettingKeys,
  catalogueKeys,
  projectKeys,
  parseSetting,
  runtimeOptions,
  portalSettings,
  runtimeIdentity,
  settingOptions,
  startupPresetChoice,
  registerSettingParser,
  pendingSettingParsers,
  withoutSettingParser,
} from '../lib/config-keys.mjs';
import { resolveProjectConfig } from '../lib/project-config.mjs';
import { runtimeSettings } from '../lib/runtime-config.mjs';
import { simulationSettings } from '../lib/simulation-settings.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { modelDrivenSettings } from '../lib/model-driven-settings.mjs';
import { platformConfig } from '../lib/platform-config.mjs';
import { renderSettings } from '../lib/render-settings.mjs';
import { personaContextSettings } from '../lib/persona-context-settings.mjs';
import { identityProviderSettings } from '../lib/identity-provider-settings.mjs';
import { resolveDeploymentProfiles } from '../lib/deployment-profiles.mjs';
import { contentPolicyDefaults } from '../lib/content-policy-defaults.mjs';
import { validateLocalOverrides } from '../lib/local-override-settings.mjs';
import { validateCatalogue } from '../../lense/config-schema.mjs';
import { resolveMirageConfig } from '../../lense/config.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';
import { withSettingsTable } from '../../scripts/settings-docs.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const NEW_KEYS = [
  'acceptedFindings',
  'plainValues',
  'hostedData',
  'corrections',
  'localResources',
  'startupTimeout',
  'preStart',
  'dotnetBuilds',
  'nodeHeapMb',
  'companionServices',
  'connectorScripts',
  'connections',
  'secrets',
  'localServices',
  'providers',
  'canvas',
  'pcf',
  'codeApps',
  'sourceMaps',
  'trace',
  'time',
  'logs',
  'uploadedAssemblies',
  'pluginAssemblyBuilds',
  'pluginAssemblySources',
  'pluginOutbound',
  'webhookOrigins',
  'publicOrigins',
  'pluginSandboxAssemblies',
  'implicitGrant',
  'operations',
  'operationGroups',
  'stateFile',
  'browser',
];
const PRE_MIGRATION_CATALOGUE = [
  'project',
  'solutionRoots',
  'solutionOrder',
  'dataPacks',
  'port',
  'preset',
  'presetMode',
  'presetConfiguration',
  'confinePortalPages',
  'externalAssets',
  'externalFrameOrigins',
  'observed',
  'dataModel',
  'compat',
  'head',
  'render',
  'deploymentProfiles',
  'platform',
  'personaContexts',
  'identityProvider',
  'dataverse',
  'runtime',
  'simulation',
  'modelDriven',
];
// Facts of one site, as dataModel: a project file states them at its portal.
const SITE_FACTS = ['authorizationModel', 'bootstrapVersion'];
const PRE_MIGRATION_PROJECT_SETTINGS = [
  'dataPacks',
  'solutionOrder',
  'preset',
  'presetMode',
  'presetConfiguration',
  'environmentVariables',
  'deploymentProfiles',
  'platform',
  'confinePortalPages',
  'externalAssets',
  'externalFrameOrigins',
  'dataverse',
  'runtime',
  'simulation',
  'modelDriven',
];
const PLATFORM = { QueryLinkEntityLimit: 1, evidence: 'Invented organization limit' };

const outcome = (fn) => {
  try {
    return { value: fn() };
  } catch (error) {
    return { error: error.message };
  }
};

test('the key lists derive from the table and keep every pre-migration key', () => {
  assert.deepEqual(
    [...catalogueKeys()].sort(),
    [
      'profiles',
      ...PRE_MIGRATION_CATALOGUE,
      ...SITE_FACTS,
      'environmentVariables',
      ...NEW_KEYS.filter((key) => MIRAGE_SETTINGS[key].scopes.includes('catalogue')),
    ].sort(),
  );
  assert.deepEqual(
    [...projectKeys()].sort(),
    [
      ...PRE_MIGRATION_PROJECT_SETTINGS,
      ...NEW_KEYS.filter((key) => MIRAGE_SETTINGS[key].scopes.includes('project')),
      'observed',
      'port',
    ].sort(),
  );
  for (const [key, row] of Object.entries(MIRAGE_SETTINGS))
    assert.ok(
      row.scopes.every((scope) => ['catalogue', 'project', 'portal'].includes(scope)),
      key,
    );
});

// Trusted custom connector scripts are registered like data packs: a mapping list, unknown keys refused.
test('connectorScripts registers a connector and the SHA-256 of its script text', () => {
  assert.deepEqual(
    parseSetting('connectorScripts', [
      { connector: 'x_5fapi', sha256: 'E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855' },
    ]),
    [{ connector: 'x_5fapi', sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }],
  );
  assert.deepEqual(parseSetting('connectorScripts', undefined), []);
  assert.throws(
    () => parseSetting('connectorScripts', [{ connector: 'x_5fapi', sha256: 'abc' }]),
    /sha256 must be the 64 hex digit SHA-256/,
  );
  assert.throws(
    () =>
      parseSetting('connectorScripts', [
        { connector: 'x_5fapi', sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', path: 'x' },
      ]),
    /Unknown setting connectorScripts\[0\]\.path/,
  );
  assert.throws(() => parseSetting('connectorScripts', { connector: 'x_5fapi' }), /must be an array/);
});

test('every existing key parses identically through its row', () => {
  const base = path.resolve('invented-base');
  const cases = [
    ['runtime', { kind: 'dataverse-api' }, (v) => runtimeSettings(v, 'L')],
    ['runtime', { kind: 'nope' }, (v) => runtimeSettings(v, 'L')],
    ['simulation', { level: 'dry-run' }, (v) => simulationSettings(v, 'L')],
    ['simulation', { level: 'x' }, (v) => simulationSettings(v, 'L')],
    ['dataverse', { enabled: true, tls: false }, (v) => dataverseSettings(v, 'L')],
    ['dataverse', { unknown: 1 }, (v) => dataverseSettings(v, 'L')],
    ['modelDriven', { clientSources: ['client'] }, (v) => modelDrivenSettings(v, 'L', base)],
    ['modelDriven', { x: 1 }, (v) => modelDrivenSettings(v, 'L', base)],
    ['platform', PLATFORM, (v) => platformConfig(v, 'L')],
    ['platform', { QueryLinkEntityLimit: 1 }, (v) => platformConfig(v, 'L')],
    ['render', { timeLimitMs: 1000 }, (v) => renderSettings(v)],
    ['render', { other: 1 }, (v) => renderSettings(v)],
    ['personaContexts', { maxInstances: 2 }, (v) => personaContextSettings(v)],
    ['personaContexts', { maxInstances: 99 }, (v) => personaContextSettings(v)],
    ['identityProvider', { newUser: 'never' }, (v) => identityProviderSettings(v)],
    ['identityProvider', { newUser: 'x' }, (v) => identityProviderSettings(v)],
    ['deploymentProfiles', {}, (v) => resolveDeploymentProfiles(v, base)],
    ['confinePortalPages', true, (v) => contentPolicyDefaults({ confinePortalPages: v }).confinePortalPages],
    ['confinePortalPages', 'yes', (v) => contentPolicyDefaults({ confinePortalPages: v }).confinePortalPages],
    ['externalAssets', false, (v) => contentPolicyDefaults({ externalAssets: v }).externalAssets],
    [
      'externalFrameOrigins',
      ['https://frames.example.test'],
      (v) => contentPolicyDefaults({ externalFrameOrigins: v }).externalFrameOrigins,
    ],
    ['compat', {}, (v) => validateLocalOverrides({ compat: v }).compat],
    ['head', { scripts: [''] }, (v) => validateLocalOverrides({ head: v }).head],
  ];
  for (const [key, value, direct] of cases)
    assert.deepEqual(
      outcome(() => parseSetting(key, value, { label: 'L', base })),
      outcome(() => direct(value)),
      `${key} ${JSON.stringify(value)}`,
    );
  // Catalogue-only checks keep their messages.
  const messages = {
    solutionOrder: ['sideways', /L must be derived/],
    port: [70000, /L must be an integer from 0 to 65535/],
    preset: ['a b', /L must be a preset ID/],
    presetMode: ['x', /L must be bootstrap or always/],
    presetConfiguration: ['x', /L must be data-only or apply/],
    dataModel: ['x', /L must be standard or enhanced/],
    authorizationModel: ['x', /L must be standard or enhanced/],
    bootstrapVersion: ['5', /L must be 3 or 5/],
    dataPacks: [[{ id: 'Bad Id', module: 'p.mjs' }], /L\[0\]\.id must match/],
    solutionRoots: ['one', /L must be an array of folders/],
    project: ['', /L must be a non-empty string/],
    observed: [[], /L must be an object such as/],
  };
  for (const [key, [value, pattern]] of Object.entries(messages))
    assert.throws(() => parseSetting(key, value, { label: 'L' }), pattern, key);
});

test('catalogue validation and resolution go through the rows', () => {
  const root = {
    portals: 'selected',
    agent: { enabled: false },
    liveReload: true,
    panel: true,
    sourceMaps: true,
    editor: 'code',
    browser: {
      channel: 'msedge',
      headless: false,
      bypassCSP: false,
      profileDir: 'p',
      profile: null,
      userDataDir: null,
      profileDirectory: null,
      cdpUrl: null,
      debugPort: null,
    },
    sites: { invented: { mirage: { dataverse: { enabled: 'yes' } } } },
  };
  assert.throws(() => validateCatalogue(root), /sites\.invented\.mirage\.dataverse\.enabled/);
  root.sites.invented.mirage = { soluton: [] };
  assert.throws(() => validateCatalogue(root), /Unknown setting sites\.invented\.mirage\.soluton/);
  const where = { configDir: path.resolve('catalogue'), sourceRoot: path.resolve('checkout') };
  const resolved = resolveMirageConfig(
    { solutionRoots: ['solutions'], dataPacks: ['pack.mjs'], platform: PLATFORM, externalAssets: true },
    where,
  );
  assert.deepEqual(resolved.solutionRoots, [path.join(where.sourceRoot, 'solutions')]);
  assert.deepEqual(resolved.dataPacks, [{ id: null, module: path.join(where.configDir, 'pack.mjs') }]);
  assert.equal(resolved.solutionOrder, 'derived');
  assert.equal(resolved.port, null);
  assert.equal(resolved.externalAssets, true);
});

test('runtimeOptions applies each row precedence and builds nested options', () => {
  const catalogue = {
    dataverse: { enabled: false },
    modelDriven: { trustedExtensions: true },
    platform: { ...PLATFORM, evidence: 'catalogue' },
    render: { timeLimitMs: 5 },
    externalAssets: true,
    observed: { loginPath: '/catalogue', evidence: 'c' },
    dataPacks: [{ id: null, module: 'c.mjs' }],
    solutionOrder: 'derived',
    environmentVariables: { X_VALUE: 'site', x_Site: 'site' },
  };
  const project = {
    dataverse: { enabled: true },
    modelDriven: { trustedExtensions: false },
    platform: { ...PLATFORM, evidence: 'project' },
    solutionOrder: 'explicit',
    dataPacks: [{ id: 'p', module: 'p.mjs' }],
    environmentVariables: { x_Value: '1' },
  };
  const portal = {
    platform: { ...PLATFORM, evidence: 'portal' },
    confinePortalPages: true,
    externalAssets: false,
    observed: { loginPath: '/portal', evidence: 'p' },
    dataModel: null,
  };
  const options = runtimeOptions({ project, portal, catalogue });
  assert.deepEqual(options.dataverse, { enabled: true }, 'project beats catalogue');
  assert.deepEqual(options.modelDriven, { trustedExtensions: false });
  assert.equal(options.observed.loginPath, '/portal', 'portal beats catalogue');
  assert.equal(options.platform.evidence, 'catalogue', 'platform keeps the catalogue-first rule of every host');
  assert.deepEqual(options.contentPolicyDefaults, { confinePortalPages: true, externalAssets: true });
  assert.deepEqual(
    options.dataPacks,
    [{ id: null, module: 'c.mjs' }],
    'project packs reach the runtime through the project summary',
  );
  assert.equal(options.solutionOrder, 'explicit');
  assert.deepEqual(options.render, { timeLimitMs: 5 });
  assert.deepEqual(
    options.environmentVariables,
    { x_Site: 'site', x_Value: '1' },
    'variables add up, in any letter case, and the project beats the catalogue',
  );
  assert.equal(Object.hasOwn(options, 'dataModel'), false, 'null is not set');
  assert.equal(runtimeOptions({ project, portal }).platform.evidence, 'portal');
  assert.deepEqual(
    settingOptions({ ...options, sourceDir: 'x', unrelated: 1 }, { exclude: ['dataverse'] }).dataverse,
    undefined,
  );
  assert.equal(settingOptions({ sourceDir: 'x' }).sourceDir, undefined);
});

test('configuredSettingKeys lists the authored setting names, including those that reach the runtime under another option', () => {
  const where = { configDir: path.resolve('catalogue'), sourceRoot: path.resolve('checkout') };
  assert.deepEqual(
    configuredSettingKeys({ catalogue: resolveMirageConfig({}, where) }),
    [],
    'resolution fallbacks are not authored settings',
  );
  const catalogue = {
    ...resolveMirageConfig({ externalAssets: true, port: 0 }, where),
    localOverrides: { compat: { invented: false }, assets: [] },
  };
  const project = {
    connections: { 'x-invented': { provider: 'fixture' } },
    environmentVariables: {},
    solutionOrder: 'derived',
  };
  const portal = { confinePortalPages: true, externalFrameOrigins: ['https://frame.example.test'] };
  assert.deepEqual(configuredSettingKeys({ project, portal, catalogue }), [
    'compat',
    'confinePortalPages',
    'connections',
    'externalAssets',
    'externalFrameOrigins',
    'port',
  ]);
  assert.deepEqual(
    configuredSettingKeys({ catalogue: { localOverrides: { compat: {}, assets: [{ kind: 'styles' }] } } }),
    ['head'],
  );
  assert.deepEqual(configuredSettingKeys(), []);
});

// @test-kind contract+security: runtimeIdentity redacts secrets
test('runtimeIdentity is stable, limited to identity rows and redacts secrets', () => {
  const a = runtimeIdentity({
    runtime: { kind: 'power-pages' },
    dataverse: { port: 0, enabled: true },
    secrets: { token: 'env:INVENTED_TOKEN' },
    observed: { loginPath: '/x' },
  });
  const b = runtimeIdentity({
    secrets: { token: 'env:INVENTED_TOKEN' },
    dataverse: { enabled: true, port: 0 },
    runtime: { kind: 'power-pages' },
  });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(Object.hasOwn(a, 'observed'), false);
  assert.match(a.secrets, /^sha256:[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(a).includes('INVENTED_TOKEN'), false);
  assert.notEqual(runtimeIdentity({ secrets: { token: 'env:OTHER' } }).secrets, a.secrets);
  assert.equal(runtimeIdentity({}).secrets, null);
});

test('the settings that the identity leaves out are compared for each portal of a shared organization', () => {
  const settings = (catalogue) => {
    const options = runtimeOptions({ catalogue });
    return JSON.stringify([runtimeIdentity(options), portalSettings(options)]);
  };
  const plain = settings({});
  for (const changed of [
    { observed: { loginPath: '/x' } },
    { dataModel: 'enhanced' },
    { authorizationModel: 'enhanced' },
    { bootstrapVersion: 5 },
    resolveMirageConfig({ compat: { entityGrid: false } }, { configDir: process.cwd(), sourceRoot: process.cwd() }),
  ])
    assert.notEqual(settings(changed), plain, JSON.stringify(changed));
});

test('jqueryReadyBeforeLoad is an opt-in boolean that prevents reusing an incompatible portal runtime', () => {
  const resolve = (compat) =>
    runtimeOptions({
      catalogue: resolveMirageConfig({ compat }, { configDir: process.cwd(), sourceRoot: process.cwd() }),
    });
  const enabled = resolve({ jqueryReadyBeforeLoad: true });
  assert.equal(enabled.localOverrides.compat.jqueryReadyBeforeLoad, true);
  const disabled = resolve({ jqueryReadyBeforeLoad: false });
  assert.equal(runtimeIdentity(enabled).jqueryReadyBeforeLoad, true);
  assert.equal(runtimeIdentity(disabled).jqueryReadyBeforeLoad, false);
  assert.deepEqual(runtimeIdentity(disabled), runtimeIdentity(resolve(undefined)));
  assert.notDeepEqual(runtimeIdentity(enabled), runtimeIdentity(disabled));
  for (const kind of ['model-driven', 'dataverse-api']) {
    const identity = runtimeIdentity({ ...enabled, runtime: { kind } });
    assert.equal(Object.hasOwn(identity, 'jqueryReadyBeforeLoad'), false);
  }
  assert.throws(
    () => parseSetting('compat', { jqueryReadyBeforeLoad: 'true' }),
    /non-boolean mirage.compat.jqueryReadyBeforeLoad/,
  );
});

// @test-kind contract: every identity names the plug-in host and the declared facts, also when nothing was chosen
test('a runtime identity always records the plug-in host and the platform facts', () => {
  const { clrRuntime, platformFacts } = runtimeIdentity();
  assert.equal(clrRuntime, process.platform === 'win32' ? 'netfx' : 'dotnet');
  assert.deepEqual(platformFacts, {});
});

test(
  'a Windows plug-in host switch prevents reuse of the previous Mirage process',
  { skip: process.platform !== 'win32' },
  (t) => {
    const previous = process.env.PAQVILO_CLR_RUNTIME;
    t.after(() => {
      if (previous === undefined) delete process.env.PAQVILO_CLR_RUNTIME;
      else process.env.PAQVILO_CLR_RUNTIME = previous;
    });
    delete process.env.PAQVILO_CLR_RUNTIME;
    const original = runtimeIdentity();
    assert.equal(original.clrRuntime, 'netfx');
    process.env.PAQVILO_CLR_RUNTIME = 'netfx';
    assert.deepEqual(runtimeIdentity(), original);
    process.env.PAQVILO_CLR_RUNTIME = 'dotnet';
    assert.deepEqual(runtimeIdentity(), { ...original, clrRuntime: 'dotnet' });
    assert.notDeepEqual(runtimeIdentity(), original);
  },
);

test('project files: v1 reports unknown keys, v2 rejects them, pending parsers report a diagnostic', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'config-keys-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'project.json');
  const standalone = { runtime: { kind: 'dataverse-api' }, solutions: [] };
  const v1 = await resolveProjectConfig({ version: 1, ...standalone, invented: true }, file, { checkSources: false });
  assert.deepEqual(
    v1.diagnostics.map((d) => [d.code, d.key]),
    [['PROJECT_CONFIG_KEY_UNKNOWN', 'invented']],
  );
  await assert.rejects(
    resolveProjectConfig({ version: 2, ...standalone, invented: true }, file, { checkSources: false }),
    /Unknown project configuration key 'invented'/,
  );
  // project-config.mjs loads provider-modules.mjs, which registers every parser: the pending path runs with one removed.
  await withoutSettingParser('localServices', async () => {
    assert.ok(pendingSettingParsers().includes('localServices'));
    const project = await resolveProjectConfig({ version: 2, ...standalone, localServices: { invented: {} } }, file, {
      checkSources: false,
    });
    assert.deepEqual(project.localServices, { invented: {} });
    assert.ok(project.diagnostics.some((d) => d.code === 'CONFIG_KEY_PARSER_PENDING' && d.key === 'localServices'));
    await assert.rejects(
      resolveProjectConfig({ version: 2, ...standalone, localServices: 'text' }, file, { checkSources: false }),
      /localServices must be an object/,
    );
  });
  assert.equal(pendingSettingParsers().includes('localServices'), false, 'the registered parser is restored');
});

test('config-keys loads as the first module of a process', async () => {
  // A parser module reached through config-keys' own imports (secret-resolver via data.mjs) used to register before the
  // parser table existed and failed every `mirage start` with "Cannot access 'parsers' before initialization".
  const url = new URL('../lib/config-keys.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (data) => {
    stderr += data;
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, stderr);
});

test('registerSettingParser replaces the pending default', () => {
  const key = 'localServices';
  withoutSettingParser(key, () => {
    const diagnostics = [];
    assert.deepEqual(parseSetting(key, { a: {} }, { diagnostics }), { a: {} });
    assert.deepEqual(
      diagnostics.map((d) => [d.code, d.key]),
      [['CONFIG_KEY_PARSER_PENDING', key]],
    );
    registerSettingParser(key, (value, label) => {
      if (!value.a) throw new Error(`${label}.a is required`);
      return { a: 'parsed' };
    });
    assert.equal(pendingSettingParsers().includes(key), false);
    assert.deepEqual(parseSetting(key, { a: {} }, { diagnostics: [] }), { a: 'parsed' });
    assert.throws(() => parseSetting(key, {}, { label: 'x.localServices' }), /x\.localServices\.a is required/);
  });
  assert.throws(() => registerSettingParser(key, 'not a function'), /parse/);
  assert.notDeepEqual(parseSetting(key, {}), { a: 'parsed' }, 'the module parser is back after the test seam');
});

test('a project without dataverse leaves the catalogue site dataverse in force', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'config-keys-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = await resolveProjectConfig(
    { version: 2, runtime: { kind: 'model-driven' }, solutions: [] },
    path.join(root, 'project.json'),
    { checkSources: false },
  );
  assert.equal(project.dataverse, undefined);
  const options = runtimeOptions({ project, catalogue: { dataverse: dataverseSettings({ enabled: true }) } });
  assert.equal(options.dataverse.enabled, true);
  const explicit = await resolveProjectConfig(
    { version: 2, runtime: { kind: 'model-driven' }, solutions: [], dataverse: { enabled: false } },
    path.join(root, 'project.json'),
    { checkSources: false },
  );
  assert.equal(
    runtimeOptions({ project: explicit, catalogue: { dataverse: dataverseSettings({ enabled: true }) } }).dataverse
      .enabled,
    false,
    'an explicit project value still wins',
  );
});

test('the startup preset comes from the command line, else the project file, else the catalogue site', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'config-keys-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'project.json');
  const text = JSON.stringify({
    version: 2,
    runtime: { kind: 'dataverse-api' },
    solutions: [],
    preset: 'invented-preset',
  });
  const project = await resolveProjectConfig(JSON.parse(text), file, { checkSources: false });
  assert.equal(project.preset, 'invented-preset');
  const unset = await resolveProjectConfig({ version: 2, runtime: { kind: 'dataverse-api' }, solutions: [] }, file, {
    checkSources: false,
  });
  const fromProject = startupPresetChoice({}, { project });
  assert.equal(fromProject.preset, 'invented-preset');
  assert.equal(fromProject.from, 'project');
  const fromCli = startupPresetChoice({ preset: 'cli-one' }, { project });
  assert.equal(fromCli.preset, 'cli-one');
  assert.equal(fromCli.from, 'cli');
  const overCatalogue = startupPresetChoice({}, { project, catalogue: { preset: 'catalogue-one' } });
  assert.equal(overCatalogue.preset, 'invented-preset', 'the project value wins over the catalogue site');
  const fromSite = startupPresetChoice({}, { project: unset, catalogue: { preset: 'catalogue-one' } });
  assert.equal(fromSite.preset, 'catalogue-one');
  assert.equal(fromSite.from, 'catalogue');
  const nothing = startupPresetChoice({}, {});
  assert.equal(nothing.preset, null);
  assert.equal(nothing.from, null);
  assert.equal(nothing.presetMode, 'always');
  assert.equal(nothing.presetConfiguration, 'data-only');
  await assert.rejects(
    resolveProjectConfig(
      { version: 2, runtime: { kind: 'dataverse-api' }, solutions: [], preset: 'invented preset' },
      file,
      { checkSources: false },
    ),
    /preset must be a preset ID/,
  );
});

function serve(t, args, cwd) {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    signal: t.signal,
    killSignal: 'SIGKILL',
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (data) => {
    stdout += data;
  });
  child.stderr.on('data', (data) => {
    stderr += data;
  });
  child.stdin.on('error', () => {});
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.once('error', () => {});
  ownedFixture(t).add(async () => {
    if (child.exitCode === null) child.stdin.end('stop\n');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await closed;
    clearTimeout(timer);
  });
  // No start deadline: the child is spawned with the test's signal, so the runner's --test-timeout ends a CLI that
  // never starts, and its exit rejects here.
  return new Promise((resolve, reject) => {
    const check = () => {
      try {
        resolve(JSON.parse(stdout));
      } catch {
        /* wait for complete JSON */
      }
    };
    child.stdout.on('data', check);
    // Only turns the exit into the rejection of the promise that is returned.
    void closed.then(() => reject(new Error(`CLI exited.\nstdout: ${stdout}\nstderr: ${stderr}`)));
  });
}

// Hang guard only: it drives a runtime, the CLI or child processes through this file's fixtures; on a loaded slow host that is slow, not hung.
test(
  'multi-portal serve --project applies the project dataverse and platform to every portal',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'config-keys-cli-'));
    await fs.mkdir(path.join(root, 'portal'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'portal', 'Home.webpage.yml'),
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    );
    await fs.writeFile(path.join(root, 'portal', 'Home.webpage.copy.html'), '<h1>Invented home</h1>');
    await fs.writeFile(
      path.join(root, 'project.json'),
      JSON.stringify({
        version: 2,
        portals: [
          { id: 'first', path: './portal' },
          { id: 'second', path: './portal' },
        ],
        dataverse: { enabled: true, tls: false, tds: { enabled: false } },
        platform: PLATFORM,
      }),
    );
    const starting = serve(
      t,
      [
        'serve',
        '--project',
        path.join(root, 'project.json'),
        '--port',
        '0',
        '--no-watch',
        '--state-dir',
        path.join(root, '.paqvilo'),
      ],
      root,
    );
    // After hooks run in registration order: the runtime stops before its folder is removed.
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const started = await starting;
    assert.equal(started.portals.length, 2);
    for (const portal of started.portals) {
      const state = await (await fetch(`${portal.url}/__sim/api/state`)).json();
      assert.equal(state.status.capabilities.dataverseApi, true, `${portal.id}: project dataverse`);
      const limit = state.config.platformSettings.find((entry) => entry.key === 'QueryLinkEntityLimit');
      assert.equal(limit.value, 1, `${portal.id}: project platform`);
    }
  },
);

test('presetMode states its default in the registry as the configuration guide does', async () => {
  const guide = await fs.readFile(new URL('../../docs/configuration.md', import.meta.url), 'utf8');
  assert.match(guide, /`presetMode`.*`always` \(default\) or `bootstrap`\./);
  assert.equal(MIRAGE_SETTINGS.presetMode.doc, 'always (default) or bootstrap.');
});

test('the configuration guide lists every registered setting', async () => {
  const guide = await fs.readFile(new URL('../../docs/configuration.md', import.meta.url), 'utf8');
  const table = guide.slice(guide.indexOf('<!-- settings-table'), guide.indexOf('<!-- /settings-table -->'));
  assert.deepEqual(
    [...table.matchAll(/^\|\s*`(\w+)`\s*\|/gm)].map((match) => match[1]),
    Object.keys(MIRAGE_SETTINGS),
  );
});

// @test-kind tooling: the settings table of the configuration guide is the one scripts/settings-docs.mjs writes.
test('the settings table of the configuration guide has the registry names, order and scopes', async () => {
  const url = new URL('../../docs/configuration.md', import.meta.url);
  const guide = (await fs.readFile(url, 'utf8')).replaceAll('\r\n', '\n');
  assert.equal(await withSettingsTable(guide), guide, 'run node scripts/settings-docs.mjs');

  const narrowed = guide.replace(/^(\| `observed`\s*\|)[^|]*\|/m, '$1 catalogue, portal |');
  assert.notEqual(narrowed, guide);
  assert.equal(await withSettingsTable(narrowed), guide, 'a wrong scope list is rewritten');

  const extra = guide.replace(
    '<!-- /settings-table -->',
    '| `invented` | catalogue | Text. |\n<!-- /settings-table -->',
  );
  assert.doesNotMatch(await withSettingsTable(extra), /`invented`/, 'an unregistered row is removed');

  const missing = guide.replace(/^\| `port`.*\n/m, '');
  assert.match(
    await withSettingsTable(missing),
    /^\| `port`\s*\| catalogue, project\s*\| Local port/m,
    'a missing row is added',
  );
  await assert.rejects(withSettingsTable('# No table'), /no settings table markers/);
});
