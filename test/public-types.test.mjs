// @test-kind contract: the type declarations of every public entry point match its exports, its accepted options and the members of its objects
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { ITEM_ENTITY } from '../mirage/test/support/simulation-pack-fixture.mjs';
import { optionLists } from './option-lists.mjs';
import { CALLS, emptyFolder, HANDLES } from './public-calls.mjs';
import { withoutToolkitEnvironment } from './fixture.mjs';
import { tsc, tscByFile } from './tsc.mjs';
import { describeType, FITS } from './type-descriptions.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const FLAGS = ['--noEmit', '--strict', '--target', 'es2022', '--module', 'nodenext', '--moduleResolution', 'nodenext'];
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const entries = Object.keys(pkg.exports)
  .filter((subpath) => subpath !== './package.json' && !subpath.includes('*'))
  .map((subpath) => pkg.name + subpath.slice(1));

/**
 * Modules that import the package as an installed consumer does, type-checked as one TypeScript program. The returned
 * `add(produce)` adds the module whose source `produce(scope)` returns, and gives the function that a test calls for
 * the `{ status, output }` of that module alone. The first such call writes every added module into one folder and
 * compiles them together. Starting the compiler once per module took most of the time of this file; it names the file
 * of each diagnostic (tscByFile), so a module passes or fails by itself as it did when it was compiled alone.
 *
 * `scope` owns what `produce` starts, as a test context does, and is released as soon as the source is there. What
 * `produce` or that release throws is thrown by the function of its module, in the test that asks.
 */
function consumerProgram() {
  const modules = [];
  let compiled;
  async function produced({ produce }) {
    const hooks = [];
    const outcome = {};
    try {
      outcome.source = await produce({ after: (hook) => hooks.push(hook) });
    } catch (error) {
      outcome.failure = { error };
    }
    for (const hook of hooks) {
      try {
        await hook();
      } catch (error) {
        outcome.failure ??= { error };
      }
    }
    return outcome;
  }
  async function compile() {
    const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-public-types-'));
    try {
      fs.mkdirSync(path.join(dir, 'node_modules'));
      fs.symlinkSync(root, path.join(dir, 'node_modules', pkg.name), 'junction');
      fs.writeFileSync(path.join(dir, 'package.json'), '{ "type": "module" }');
      for (const module of modules) {
        Object.assign(module, await produced(module));
        if (!module.failure) fs.writeFileSync(path.join(dir, module.file), module.source);
      }
      const checked = modules.filter((module) => !module.failure);
      if (!checked.length) return;
      const resultOf = tscByFile(
        [...FLAGS, '--skipLibCheck'],
        checked.map((module) => module.file),
        { cwd: dir },
      );
      for (const module of checked) module.result = resultOf(module.file);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }
  return (produce) => {
    assert.equal(compiled, undefined, 'every module is added before the program is compiled');
    const module = { produce, file: `consumer-${modules.length + 1}.mts` };
    modules.push(module);
    return async () => {
      await (compiled ??= compile());
      if (module.failure) throw module.failure.error;
      return module.result;
    };
  };
}
// The modules that are written from the sources alone, and those that describe running simulators.
const consumer = consumerProgram();
const runtimeConsumer = consumerProgram();

// A failed comparison prints the names of one side that the other one does not have.
const COMPARE = `
type Missing<Real, Declared> = [Exclude<Real, Declared>] extends [never] ? true : { withoutDeclaration: Exclude<Real, Declared> };
type Invented<Real, Declared> = [Exclude<Declared, Real>] extends [never] ? true : { onlyDeclared: Exclude<Declared, Real> };
type Keys<T> = T extends unknown ? keyof T : never;
type Required<T> = { [K in keyof T]-?: undefined extends T[K] ? never : K }[keyof T];
type Untyped<M> = { [K in keyof M]: 0 extends 1 & M[K] ? K : never }[keyof M];
`;
const union = (names) => names.map((name) => JSON.stringify(name)).join(' | ') || 'never';

async function exportNames() {
  const names = {};
  for (const entry of entries) names[entry] = Object.keys(await import(entry));
  return names;
}
const exportChecks = (names) =>
  Object.entries(names)
    .map(
      ([entry, exported], index) => `import * as m${index} from '${entry}';
export const missing${index}: Missing<${union(exported)}, keyof typeof m${index}> = true;
export const invented${index}: Invented<${union(exported)}, keyof typeof m${index}> = true;
export const untyped${index}: [Untyped<typeof m${index}>] extends [never] ? true : Untyped<typeof m${index}> = true;`,
    )
    .join('\n');

const declaredExports = consumer(async () => COMPARE + exportChecks(await exportNames()));
test('every export of every entry point has a type declaration, and every declared value is exported', async () => {
  const { status, output } = await declaredExports();
  assert.equal(status, 0, output);
});

const undeclaredExport = consumer(async () => {
  const names = await exportNames();
  names['paqvilo/mirage'] = [...names['paqvilo/mirage'].filter((name) => name !== 'preflight'), 'inventedExport'];
  return COMPARE + exportChecks(names);
});
test('an export without a declaration fails the check and is named', async () => {
  const { status, output } = await undeclaredExport();
  assert.notEqual(status, 0);
  assert.match(output, /withoutDeclaration: "inventedExport"/);
  assert.match(output, /onlyDeclared: "preflight"/);
});

const pagesModule = (content) =>
  consumer(
    () => `import type { PagesModule } from 'paqvilo/mirage';
export default (({ portal, profile }) => ({
  adx_contentsnippet: [{ adx_contentsnippetid: 'greeting', adx_value: profile + portal.sourceDir }],
  adx_webfile: [{ adx_webfileid: 'app', filecontent: ${content} }],
})) satisfies PagesModule;`,
  );
const typedPages = ["'app.js'", "{ text: 'one' }", "{ base64: 'b25l' }"].map(pagesModule);
const mistypedPages = pagesModule("{ bytes: 'one' }");
test('a pages module of a deployment profile has a type, with its web file content', async () => {
  for (const checked of typedPages) {
    const { status, output } = await checked();
    assert.equal(status, 0, output);
  }
  assert.notEqual((await mistypedPages()).status, 0);
});

/** The declared type of the options argument of a call, written as in the refusal of an unknown option. */
function optionsType(module, call) {
  const [, constructed, name, list] = /^(new )?(\w+)\((.*)\)$/.exec(call);
  const names = list.split(', ');
  const index = ['resolution', 'options'].map((option) => names.indexOf(option)).find((found) => found !== -1);
  const parameters = constructed ? 'ConstructorParameters' : 'Parameters';
  return `Keys<NonNullable<${parameters}<typeof ${module}.${name}>[${index ?? names.length - 1}]>>`;
}

for (const [entry, calls] of Object.entries(CALLS)) {
  const declaredOptions = consumer(async () => {
    const lists = await optionLists();
    const lines = [`import * as api from '${entry}';`];
    for (const call of Object.keys(calls)) {
      const accepted = union(lists.get(call).accepted);
      const declared = optionsType('api', call);
      lines.push(
        `// ${call}`,
        `export const missing${lines.length}: { '${call}': Missing<${accepted}, ${declared}> } = { '${call}': true };`,
        `export const invented${lines.length}: { '${call}': Invented<${accepted}, ${declared}> } = { '${call}': true };`,
      );
    }
    return [COMPARE, ...lines].join('\n');
  });
  test(`the declared options of ${entry} are the accepted ones`, async () => {
    const { status, output } = await declaredOptions();
    assert.equal(status, 0, output);
  });
}

const declaredMethodOptions = consumer(async () => {
  const lists = await optionLists();
  const lines = [
    "import type * as Mirage from 'paqvilo/mirage';",
    "import type * as Testing from 'paqvilo/mirage/testing';",
    "import type * as Acceptance from 'paqvilo/mirage/acceptance';",
    "import type * as Dataverse from 'paqvilo/dataverse';",
    // The names that are written down: filters may also be a parsed query, and an OData alias has a name of its own.
    'type Names<T> = Exclude<Keys<Exclude<NonNullable<T>, URLSearchParams>>, `@${string}`>;',
    'type First<F> = F extends { (options: infer A): any; (options?: infer B): any } ? A | B : never;',
  ];
  for (const [type, calls] of Object.entries(HANDLES))
    for (const [call, [method]] of Object.entries(calls)) {
      const accepted = union(lists.get(call).accepted);
      const index = call.split(', ').length - 1;
      let declared =
        method === 'createSession' ? `First<${type}['${method}']>` : `Parameters<${type}['${method}']>[${index}]`;
      // An object inside the options, named `options.<name>`: the names of its object form.
      const [, member] = /\(options\.(\w+)\)$/.exec(call) ?? [];
      if (member) declared = `Extract<NonNullable<${declared}>['${member}'], object>`;
      const at = `${type} ${call}`;
      lines.push(
        `export const missing${lines.length}: { '${at}': Missing<${accepted}, Names<${declared}>> } = { '${at}': true };`,
        `export const invented${lines.length}: { '${at}': Invented<${accepted}, Names<${declared}>> } = { '${at}': true };`,
      );
    }
  return [COMPARE, ...lines].join('\n');
});
test('the declared options of the methods of returned objects are the accepted ones', async () => {
  const { status, output } = await declaredMethodOptions();
  assert.equal(status, 0, output);
});

/** One runtime of each kind, without a portal export of a real site. */
async function runtimes(t) {
  withoutToolkitEnvironment(t);
  const { createMirageContext, createSimulator } = await import('paqvilo/mirage');
  const dir = await emptyFolder(t);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  write('portal/website.yml', 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n');
  write(
    'portal/web-pages/home/Home.webpage.yml',
    'adx_name: Home\nadx_partialurl: /\nadx_webpageid: 11111111-2222-4222-8222-222222222222\n',
  );
  write('solution/Entities/x_item/Entity.xml', ITEM_ENTITY);
  // Their project folder is the empty one: the folder a test runs from is a checkout, with the developer's own .env.
  const start = async (options) => {
    const sim = await createSimulator({ watch: false, projectRoot: dir, ...options });
    ownedFixture(t).add(() => sim.close());
    return sim;
  };
  return {
    dir,
    write,
    portal: await start({ sourceDir: path.join(dir, 'portal') }),
    standalone: await start({ runtime: { kind: 'dataverse-api' }, solutionRoots: [path.join(dir, 'solution')] }),
    context: await createMirageContext(),
  };
}

const declaredMembers = runtimeConsumer(async (scope) => {
  const { portal, standalone, context } = await runtimes(scope);
  const { connectRuntime, createPortalSession } = await import('paqvilo/mirage/testing');
  const runtime = await connectRuntime({ origin: portal.url });
  const session = await createPortalSession({ origin: portal.url });
  ownedFixture(scope).add(() => session.close());
  const objects = [
    ['Mirage.PowerPagesSimulator', portal],
    ['Mirage.StandaloneSimulator', standalone],
    ['Mirage.MirageContext', context],
    ['Mirage.TraceMethods', portal.trace],
    ['Mirage.SessionDescription', portal.signIn('invented', { roles: [] }).identity],
    ['Testing.RuntimeClient', runtime],
    ['Testing.RemoteTraceMethods', runtime.trace],
    ['Testing.PortalSession', session],
  ];
  const lines = objects.flatMap(([type, value], index) => {
    const real = union(Object.keys(value));
    // An index signature would accept every name: only the members that are written down count.
    const keys = `keyof { [K in keyof ${type} as string extends K ? never : K]: true }`;
    return [
      `export const missing${index}: { '${type}': Missing<${type === 'Mirage.SessionDescription' ? 'never' : real}, ${keys}> } = { '${type}': true };`,
      `export const invented${index}: { '${type}': Invented<${real}, ${keys} & Required<${type}>> } = { '${type}': true };`,
    ];
  });
  return [
    "import type * as Mirage from 'paqvilo/mirage';",
    "import type * as Testing from 'paqvilo/mirage/testing';",
    COMPARE,
    ...lines,
  ].join('\n');
});
test('the declared members of the runtimes, sessions and clients are the real ones', async () => {
  const { status, output } = await declaredMembers();
  assert.equal(status, 0, output);
});

const NAMESPACES = {
  Mirage: 'paqvilo/mirage',
  Fixtures: 'paqvilo/mirage/fixtures',
  Packs: 'paqvilo/mirage/packs',
  Testing: 'paqvilo/mirage/testing',
  Acceptance: 'paqvilo/mirage/acceptance',
  Lense: 'paqvilo/lense',
};
const PACK = `export default { id: 'invented', name: 'Invented', description: 'Invented', matches: () => true,
  presets: () => ({ core: { name: 'Core', tables: { x_item: [] }, mappings: {}, permissions: [], webRoles: [] } }) };`;
const PLUGIN_XML = `<PluginAssembly FullName="Invented.Rules, Version=1.0.0.0, Culture=neutral, PublicKeyToken=0123456789abcdef" PluginAssemblyId="33333333-3333-4333-8333-333333333333">
<FileName>/PluginAssemblies/Rules/Invented.Rules.dll</FileName><PluginTypes><PluginType AssemblyQualifiedName="Invented.Rules.Check, Invented.Rules" PluginTypeId="44444444-4444-4444-8444-444444444444" Name="Invented.Rules.Check"/></PluginTypes></PluginAssembly>`;

/** The module that type-checks each `[declared type, real value]`. */
const valuesModule = (values) =>
  [
    ...Object.entries(NAMESPACES).map(([name, entry]) => `import type * as ${name} from '${entry}';`),
    FITS,
    ...values.map(
      ([declared, value], index) =>
        `export const value${index}: { ${JSON.stringify(declared)}: Fits<${describeType(value)}, ${declared}> } = { ${JSON.stringify(declared)}: true };`,
    ),
  ].join('\n');

const returnedValues = runtimeConsumer(async (scope) => {
  const { dir, write, portal, standalone, context } = await runtimes(scope);
  const at = (name) => path.join(dir, name);
  write('pack.mjs', PACK);
  write('solution/PluginAssemblies/Rules/Invented.Rules.dll.data.xml', PLUGIN_XML);
  write(
    'solution/Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName></SolutionManifest></ImportExportXml>',
  );
  write(
    'mirage.project.yml',
    'version: 2\nportals: [{ id: main, path: ./portal }]\nsolutions: [./solution]\nreferences: [{ id: reference, origin: "https://contoso.example" }]\ndataPacks: [./pack.mjs]\n',
  );
  write(
    'paqvilo.config.yml',
    'sites: { main: { source: ./portal, environments: { local: "http://127.0.0.1:8787" }, mirage: { solutionRoots: [./solution], companionServices: [{ name: worker, command: [node, worker.mjs], env: { MODE: local } }] } } }',
  );
  const api = {};
  for (const [name, entry] of Object.entries(NAMESPACES)) api[name] = await import(entry);
  const values = [];
  const add = (declared, value) => (values.push([declared, value]), value);
  /** Calls a public function and keeps what it returned. */
  const call = async (name, ...args) => {
    const [namespace, member] = name.split('.');
    return add(`Awaited<ReturnType<typeof ${name}>>`, await api[namespace][member](...args));
  };
  const member = async (type, object, name, ...args) =>
    add(`Awaited<ReturnType<NonNullable<${type}['${name}']>>>`, await object[name](...args));

  const project = await call('Mirage.loadProjectConfig', at('mirage.project.yml'));
  assert.equal(project.references.length, 1);
  const services = await call('Mirage.loadCompanionServices', { config: at('paqvilo.config.yml'), site: 'main' });
  assert.equal(services[0].env.MODE, 'local');
  const metadata = await call('Mirage.importSolutionData', [at('solution')]);
  assert.equal(metadata.roots.length, 1);
  const [assembly] = await call('Mirage.readSolutionPluginAssemblies', [at('solution')]);
  assert.ok(assembly.publicKeyToken);
  await call('Mirage.resolveSolutionRoots', { explicitRoots: [at('solution')] });
  await call('Mirage.discoverSolutionRoots', at('portal'));
  await call('Mirage.loadSourceGraph', { sourceDir: at('portal'), solutionRoots: [at('solution')] });
  await call('Mirage.modelDrivenInventory', { solutionRoots: [at('solution')] });
  await call('Mirage.findDotnetSdk');
  assert.equal((await call('Mirage.findDotnetSdk', { env: { DOTNET_ROOT: at('no-sdk') } })).minimumMajor, 10);
  await call('Mirage.resetState', { stateFile: at('no-state/state.json'), dryRun: true });
  const imported = await call('Fixtures.importPortal', at('portal'));
  const initial = await call('Mirage.initialState', imported, { metadata });
  const state = await call('Mirage.applySolutionData', initial, metadata);
  const pack = await call('Mirage.loadPack', at('pack.mjs'));
  await call('Mirage.discoverPacks', { portal: imported, explicit: [at('pack.mjs')] });
  const library = await call('Mirage.presetLibrary', { portal: imported, packs: [pack] });
  await call('Mirage.migrateScenarioState', structuredClone(state), { latest: { id: 'core', ...library.core } });
  await call('Mirage.preflight', { sourceDir: at('portal'), solutionRoots: [at('solution')] });
  const store = new api.Mirage.DataStore({ file: at('state.json'), state });
  await store.init();
  ownedFixture(scope).add(() => store.close());
  await call('Mirage.readStateFile', at('state.json'));
  await call('Mirage.stateFileHolder', at('state.json'));

  const simulator = 'Mirage.PowerPagesSimulator';
  add(simulator, portal);
  add('Mirage.StandaloneSimulator', standalone);
  add('Mirage.MirageContext', context);
  add('Mirage.DataStore', store);
  add('Mirage.DataError', new api.Mirage.DataError('Invented', 404));
  for (const name of ['identity', 'state', 'preflight', 'pendingWork']) {
    await member(simulator, portal, name);
    await member('Mirage.StandaloneSimulator', standalone, name);
  }
  await member(simulator, portal, 'status');
  await member('Mirage.StandaloneSimulator', standalone, 'status');
  await member('Mirage.LiveConnection', portal.live, 'status');
  await member(simulator, portal, 'signIn', 'invented', { roles: ['Reader'], browserSession: true });
  for (const name of ['query', 'spans', 'stats', 'settings', 'status', 'export'])
    await member('Mirage.TraceMethods', portal.trace, name);
  await member('Mirage.DataStore', store, 'summary');
  await member('Mirage.DataStore', store, 'snapshot');
  await member('Mirage.DataStore', store, 'create', 'x_item', { x_name: 'Invented' }, { admin: true });
  await member('Mirage.DataStore', store, 'query', 'x_item', {}, { admin: true });
  await member('Mirage.MirageContext', context, 'discoverPacks');

  const { schema } = metadata;
  const dataset = await call('Fixtures.generateDataset', { schema, counts: { x_item: 2 } });
  await call('Fixtures.summarizeDataset', { schema, tables: dataset.tables });
  await call('Fixtures.remapDatasetIdentities', dataset, { schema, identities: {} });
  await call('Fixtures.mergeDataset', state, { tables: dataset.tables });
  await call('Fixtures.findDanglingLookups', state);
  await call('Fixtures.generateSchemaDeclarations', schema);
  const permissions = await call('Fixtures.buildPermissionModel', imported, state);
  await call('Fixtures.comparePermissionModels', permissions, permissions);
  const registrations = await call('Fixtures.parsePluginDocument', PLUGIN_XML);
  const plugins = await call('Fixtures.importSolutionPlugins', [
    { documents: [{ file: 'Rules.xml', facts: { plugins: registrations } }] },
  ]);
  await call('Fixtures.comparePluginRegistrations', plugins, plugins);
  await call('Fixtures.inspectFlowExpression', "@equals('a', 'b')");
  const { version } = await call('Fixtures.fieldIndexFromMappings', state.mappings);
  const index = { version, tables: { x_item: { schemaComplete: true, fields: { x_name: null } } } };
  await call('Fixtures.schemaFieldIndex', schema, ['x_item']);
  const violations = await call('Fixtures.schemaViolations', { x_item: [{ x_unknown: 1 }] }, index);
  assert.equal(violations.length, 1);
  await call('Fixtures.formatViolations', violations);
  await call('Fixtures.stateFileFingerprint', at('state.json'));
  await call('Fixtures.createPortalRenderer', imported, { clock: api.Testing.fixedClock() });

  await call('Packs.presetDescriptor', library, 'core');
  await call('Packs.listPresets', { state, library });
  await call('Packs.resolvePreset', state, 'core', library);
  await call('Packs.bootstrapPresetLibrary', { packs: [pack] });
  await call('Packs.packProvides', [pack]);
  await call('Packs.validatePackExports', pack);
  await call('Packs.configurationPresetDiagnostics', pack);
  await call('Packs.validatePersonaCatalog', { version: 1, personas: [], groups: [] });

  const runtime = await call('Testing.connectRuntime', { origin: portal.url });
  for (const name of ['status', 'identity', 'state', 'personas', 'logs', 'siteSettings', 'operations'])
    await member('Testing.RuntimeClient', runtime, name);
  await member('Testing.RuntimeClient', runtime, 'witness', { tables: ['contact'] });
  const session = await call('Testing.createPortalSession', { origin: portal.url });
  ownedFixture(scope).add(() => session.close());
  await member('Testing.PortalSession', session, 'session');
  await member('Testing.PortalSession', session, 'json', '/.well-known/paqvilo');
  await call('Testing.runSessionMatrix', { sessions: [session], cases: [{ id: 'one', run: () => 'done' }] });
  await call('Testing.signInHeaders', portal, 'invented', { roles: [] });
  await call('Testing.sequentialIds');
  const scheduler = await call('Testing.createScheduler', { manual: true });
  scheduler.schedule(() => {}, 10, { name: 'invented' });
  await member('Mirage.Scheduler', scheduler, 'pending');
  await member('Mirage.Scheduler', scheduler, 'status');
  const recipes = await call('Testing.createFixtureRecipes', { one: { state: { rows: 1 } } });
  add("ReturnType<ReturnType<typeof Testing.createFixtureRecipes>['create']>", recipes.create('one'));
  await call('Testing.diffParityOutput', { a: 1 }, { a: 2 });

  await call('Acceptance.browserLaunchOptions', { headless: true });
  await call('Acceptance.captureLaunchOptions', 'msedge', 9222);
  await call('Acceptance.extractManagedRichTextControls', '<div></div>');
  await call('Acceptance.implementationEvidence', 'a', 'b');
  await call('Acceptance.classifyNavigationObservations', {
    failedRequests: [],
    calls: [],
    consoleErrors: [],
    failedResponses: [],
    blockedRequests: [],
  });
  await call('Acceptance.runBoundedStage', { command: process.execPath, args: ['--version'], timeoutMs: 60_000 });

  const catalogue = { cwd: dir, site: 'main' };
  await call('Lense.loadCatalogue', catalogue, {});
  await call('Lense.loadConfig', catalogue, {});
  await call('Lense.resolveCatalogue', catalogue, {});
  await call('Lense.analyzeProject', at('portal'));
  add('typeof Lense.analysisRules', api.Lense.analysisRules);
  add('typeof Lense.analysisCapabilities', api.Lense.analysisCapabilities);

  return valuesModule(values);
});
test('what the entry points return has the declared types', async () => {
  const { status, output } = await returnedValues();
  assert.equal(status, 0, output);
});

const mistypedValues = consumer(() =>
  valuesModule([
    ['Mirage.JsonObject & { roots: Mirage.JsonObject[] }', { roots: ['./solution'] }],
    ['Mirage.JsonObject & { references: Mirage.JsonObject }', { references: [{ id: 'schema' }] }],
    ['{ token: string }', { token: null }],
    ['{ absent: number }', {}],
    ['{ order: Mirage.SolutionOrder; port?: number }', { order: 'explicit' }],
  ]),
);
test('a returned value of another type than the declared one fails the check and is located', async () => {
  const { status, output } = await mistypedValues();
  assert.notEqual(status, 0);
  const errors = output.split(/\r?\n/).filter((line) => line.includes('error TS'));
  assert.equal(errors.length, 4, output);
  for (const [index, place] of [
    'roots: Wrong<string,',
    'references: Wrong<{',
    'token: Wrong<null, string>',
    'missing: "absent"',
  ].entries())
    assert.ok(errors[index].includes(place), errors[index]);
});

const declaredClassMembers = consumer(async (scope) => {
  const { DataStore } = await import('paqvilo/mirage');
  const { AssetCache } = await import('paqvilo/mirage/acceptance');
  const { DataverseClient } = await import('paqvilo/dataverse');
  const dir = await emptyFolder(scope);
  const instances = {
    DataStore: new DataStore(),
    AssetCache: new AssetCache({ directory: path.join(dir, 'assets') }),
    DataverseClient: new DataverseClient({ environmentUrl: 'https://contoso.crm4.dynamics.com', token: () => 'x' }),
  };
  const lines = Object.entries(instances).map(([type, value]) => {
    const real = union([...Object.keys(value), ...Object.getOwnPropertyNames(Object.getPrototypeOf(value))]);
    return `export const invented${type}: { ${type}: Invented<${real}, Required<${type}>> } = { ${type}: true };`;
  });
  return [
    "import type { DataStore } from 'paqvilo/mirage';",
    "import type { AssetCache } from 'paqvilo/mirage/acceptance';",
    "import type { DataverseClient } from 'paqvilo/dataverse';",
    COMPARE,
    ...lines,
  ].join('\n');
});
test('the declared members of the public classes exist', async () => {
  const { status, output } = await declaredClassMembers();
  assert.equal(status, 0, output);
});

test('a strict consumer compiles without implicit any, and a misspelt option does not', () => {
  const { status, output } = tsc([...FLAGS, '--skipLibCheck', 'test/fixtures/public-types-consumer.mts'], {
    cwd: root,
  });
  assert.equal(status, 0, output);
});

const PLAYWRIGHT = path.join(root, 'node_modules/playwright-core');
/**
 * Compiles Playwright consumers in a folder with the package, and with `playwright-core` as `types(text)` makes it of
 * the pinned declarations. A member that has another name makes a class of its own, as another version does. The
 * consumers are one program; the result of each is its own (tscByFile).
 */
async function checkPlaywrightConsumers(t, types, sources) {
  const dir = await emptyFolder(t);
  const copy = path.join(dir, 'node_modules/playwright-core');
  fs.mkdirSync(path.join(copy, 'types'), { recursive: true });
  for (const name of ['index.js', 'index.mjs', 'index.d.ts', 'types/protocol.d.ts', 'types/structs.d.ts'])
    fs.copyFileSync(path.join(PLAYWRIGHT, name), path.join(copy, name));
  // TypeScript reads two packages of the same name and version once: the copy has a version of its own.
  const manifest = JSON.parse(fs.readFileSync(path.join(PLAYWRIGHT, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify({ ...manifest, version: '0.0.0-invented' }));
  const text = fs.readFileSync(path.join(PLAYWRIGHT, 'types/types.d.ts'), 'utf8');
  fs.writeFileSync(path.join(copy, 'types/types.d.ts'), types(text));
  fs.symlinkSync(root, path.join(dir, 'node_modules', pkg.name), 'junction');
  fs.writeFileSync(path.join(dir, 'package.json'), '{ "type": "module" }');
  const files = sources.map((source, index) => {
    fs.writeFileSync(path.join(dir, `consumer-${index + 1}.mts`), source);
    return `consumer-${index + 1}.mts`;
  });
  return files.map(tscByFile([...FLAGS, '--skipLibCheck'], files, { cwd: dir }));
}
const CLASSES = ['Browser', 'BrowserContext', 'Frame', 'Locator', 'Page', 'APIRequestContext', 'CDPSession'];
/** Another member in every class, and one of the pinned version less. */
const otherVersion = (text) =>
  CLASSES.reduce((types, name) => {
    const start = `export interface ${name} {`;
    assert.ok(types.includes(start), start);
    return types.replace(start, `${start}\n  xInvented(): Promise<void>;`);
  }, text)
    .replaceAll('\n  bringToFront(', '\n  xBringToFront(')
    .replaceAll('\n  clearPermissions(', '\n  xClearPermissions(')
    .replaceAll('\n  isDetached(', '\n  xIsDetached(')
    .replaceAll('\n  blur(', '\n  xBlur(');

test('a project with another Playwright version passes its own objects to every function that takes them', async (t) => {
  const source = fs.readFileSync(path.join(root, 'test/fixtures/playwright-consumer.mts'), 'utf8');
  const [pinned] = await checkPlaywrightConsumers(t, (text) => text, [source]);
  assert.equal(pinned.status, 0, pinned.output);
  // The invented version is another one: neither side of the pinned classes takes its objects.
  const pinnedTypes = JSON.stringify(path.join(PLAYWRIGHT, 'types/types.js').replaceAll(path.sep, '/'));
  const names = ['BrowserContext', 'Frame', 'Locator', 'Page'];
  const [other, { status, output }] = await checkPlaywrightConsumers(t, otherVersion, [
    source,
    [
      "import type * as Own from 'playwright-core';",
      `import type * as Pinned from ${pinnedTypes};`,
      ...names.flatMap((name) => [
        `export const from${name}: Own.${name} extends Pinned.${name} ? true : false = false;`,
        `export const to${name}: Pinned.${name} extends Own.${name} ? true : false = false;`,
      ]),
    ].join('\n'),
  ]);
  assert.equal(other.status, 0, other.output);
  assert.equal(status, 0, output);
});

test('the declarations need no type package and no skipLibCheck, except those of Code Apps', () => {
  const files = entries
    .filter((entry) => !/\/code-apps(?:\/vite)?$/.test(entry))
    .map((entry) => pkg.exports[`.${entry.slice(pkg.name.length)}`].types.slice('./'.length));
  assert.ok(files.length > 6 && files.some((file) => file.includes('acceptance')));
  assert.deepEqual(tsc([...FLAGS, ...files], { cwd: root }), { status: 0, output: '' });
});

// `skipLibCheck` hides an error inside a declaration file, and turns a type it cannot resolve into any.
test('the declaration files themselves have no error', () => {
  const files = entries.map((entry) => pkg.exports[`.${entry.slice(pkg.name.length)}`].types.slice('./'.length));
  const { output } = tsc([...FLAGS, ...files], { cwd: root });
  // Declarations of dependencies need type packages that this repository does not install.
  const own = output.split(/\r?\n/).filter((line) => /error TS/.test(line) && !/(?:^|\/)node_modules\//.test(line));
  assert.deepEqual(own, []);
});

// @test-kind tooling: the member tables of docs/public-api.md and the runtimes cannot drift apart
test('the guide lists every member of the runtimes and of a context', async (t) => {
  const { portal, standalone, context } = await runtimes(t);
  const guide = fs.readFileSync(path.join(root, 'docs/public-api.md'), 'utf8').split(/\r?\n/);
  const section = (title) => {
    const start = guide.indexOf(title);
    assert.notEqual(start, -1, title);
    const end = guide.findIndex((line, index) => index > start && line.startsWith('#'));
    return guide.slice(start + 1, end === -1 ? undefined : end);
  };
  const members = (lines) =>
    lines
      .filter((line) => /^\| `/.test(line))
      .flatMap((line) => [...line.split('|')[1].matchAll(/`(\w+)/g)].map((match) => match[1]));
  // Present only with the option that the table names.
  const conditional = ['additionalPortals', 'selectedPluginBuilds'];
  const all = new Set([...Object.keys(portal), ...Object.keys(standalone), ...conditional]);
  const rows = section('## The simulator object');
  assert.deepEqual(members(rows).sort(), [...all].sort());
  const of = (host) =>
    members(rows.filter((line) => new RegExp(`\\| (?:both|${host}) +\\|`).test(line))).filter(
      (name) => !conditional.includes(name),
    );
  assert.deepEqual(of('Power Pages').sort(), Object.keys(portal).sort());
  assert.deepEqual(of('standalone').sort(), Object.keys(standalone).sort());
  const bound = section('## Bind project packs once').join('\n');
  for (const name of Object.keys(context)) assert.ok(bound.includes(`\`${name}\``), `the guide names context.${name}`);
});
