// @test-kind contract: every public function refuses an option it does not know, before it reads, starts or requests anything
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MIRAGE_SETTINGS } from '../mirage/lib/config-keys.mjs';
import { PORTAL_ENTRY_OPTIONS, PREFLIGHT_OPTIONS, SIMULATOR_OPTIONS } from '../mirage/lib/runtime-option-names.mjs';
import { optionLists } from './option-lists.mjs';
import { CALLS, emptyFolder, failureOf, HANDLES } from './public-calls.mjs';
import { publicHandles } from './public-handles.mjs';

const LISTS = await optionLists();
// Options that a function takes from other toolkit modules only. It does not list them, so a caller gets no hint of them.
const INTERNAL = {
  'importPortal(sourceDir, options)': ['sources', 'modulePatches'],
  'loadConfig(options, env, resolution)': ['mirageLaunch', 'browser'],
};
// Options of loadCatalogue alone: these two refuse them before they hand their options to it, where the source shows a
// read. test/config-include-local.test.mjs checks the refusal.
const OF_LOAD_CATALOGUE = {
  'loadConfig(options)': ['includeLocal'],
  'loadDevTargets(options)': ['includeLocal'],
};

test('every check belongs to a public call, and every option that a function reads is one that it accepts', () => {
  // Both `settle` belong to observers of a browser: observeContext, observePageLifecycle and observeContextLifecycle.
  const calls = new Set([
    ...[...Object.values(CALLS), ...Object.values(HANDLES)].flatMap((entry) => Object.keys(entry)),
    'settle(options)',
    'observer.settle(options)',
  ]);
  assert.deepEqual([...LISTS.keys()].sort(), [...calls].sort());
  const problems = [];
  for (const [call, { accepted, read, complete }] of LISTS) {
    const internal = [...(INTERNAL[call] ?? []), ...(OF_LOAD_CATALOGUE[call] ?? [])];
    for (const name of read)
      if (!accepted.includes(name) && !internal.includes(name)) problems.push(`${call} reads ${name}, but refuses it`);
    for (const name of accepted)
      if (complete && !read.includes(name)) problems.push(`${call} accepts ${name}, but never reads it`);
  }
  assert.deepEqual(problems, []);
  assert.ok(LISTS.get('createSimulator(options)').read.length > 60, 'the options of both hosts were read');
});

for (const [entry, calls] of Object.entries(CALLS))
  test(`every options object of ${entry} is checked, and each accepted name passes the check`, async (t) => {
    const api = await import(entry);
    const dir = await emptyFolder(t);
    const problems = [];
    for (const [call, run] of Object.entries(calls))
      problems.push(...(await problemsOf(call, (options) => run(api, options, dir))));
    assert.deepEqual(problems, []);
  });

/** What is wrong with the check of one call: `run(options)` calls it with nothing but the options left open. */
async function problemsOf(call, run) {
  const refused = await failureOf(() => run({ __typo: 'a value that no message shows' }));
  if (!(refused instanceof TypeError) || !refused.message.startsWith(`${call} does not know the option '__typo'`))
    return [`${call}: ${refused ?? 'accepted __typo'}`];
  assert.doesNotMatch(refused.message, /a value that no message shows/);
  const problems = [];
  const names = LISTS.get(call).accepted;
  const unnamed = names.filter((name) => !refused.message.includes(name));
  if (unnamed.length) problems.push(`${call}: the refusal does not name ${unnamed.join(', ')}`);
  const accepted = await failureOf(() => run(Object.fromEntries(names.map((name) => [name, undefined]))));
  if (accepted?.message.startsWith(`${call} does not know`)) problems.push(`${call}: ${accepted.message}`);
  return problems;
}

// The members of the walked objects that take no options object. A method that is new here needs a decision: a check of
// its options and an entry in public-calls.mjs, or an entry in this list.
const WITHOUT_OPTIONS = {
  'Mirage.PowerPagesSimulator': 'identity status pendingWork applyPreset pageCoverage close',
  'Mirage.StandaloneSimulator': 'identity pendingWork close',
  'Mirage.TraceMethods': 'tree span ancestry clear settings configure status flush',
  'Mirage.Scheduler': 'cancel pending dueUntil runDue advance drain beginClose close status',
  'Testing.RuntimeClient':
    'transportDiagnostics personaRuntimes stopPersonaRuntime status identity platformSettings setPlatformSettings ' +
    'resetPlatformSetting siteSettings setSiteSetting resetSiteSetting setSnippet resetSnippet experiments ' +
    'saveExperiment applyExperiment deleteExperiment signOut operations setOperation plugins setPluginRules ' +
    'liveConnect liveDisconnect pageCoverage',
  'Testing.RemoteTraceMethods': 'tree span ancestry settings status clear flush',
  'Testing.PortalSession': 'session signOut setRoles close toJSON',
};

test('every method of a returned object refuses an option it does not know, before any request', async (t) => {
  const { handles, sent } = await publicHandles(t);
  const problems = [];
  for (const [type, calls] of Object.entries(HANDLES)) {
    const handle = handles[type];
    if (WITHOUT_OPTIONS[type]) {
      const methods = Object.keys(handle).filter((name) => typeof handle[name] === 'function');
      // A method may have several calls, one for each object of options it takes.
      const checked = [...new Set(Object.values(calls).map(([name]) => name))];
      assert.deepEqual(methods.sort(), [...checked, ...WITHOUT_OPTIONS[type].split(' ')].sort(), type);
    }
    for (const [call, [, run]] of Object.entries(calls)) {
      sent.length = 0;
      const refused = await failureOf(() => run(handle, { __typo: true }));
      if (sent.length) problems.push(`${call}: sent ${sent.join(', ')} before it refused with ${refused?.message}`);
      problems.push(...(await problemsOf(call, (options) => run(handle, options))));
    }
  }
  assert.deepEqual(problems, []);
});

test('a filter of a running runtime may be the parsed query of an address', async (t) => {
  const { handles, sent } = await publicHandles(t);
  const runtime = handles['Testing.RuntimeClient'];
  sent.length = 0;
  await runtime.trace.query(new URLSearchParams('entity=x_item'));
  await runtime.audit(new URLSearchParams('table=x_item'));
  await runtime.audit({ traceId: ['one', 'two'], page: undefined });
  await runtime.logs({ type: ['error', 'warning'], before: 7 });
  await runtime.records('x_item', { $filter: 'x_name eq @name', '@name': "'Contoso'" });
  assert.deepEqual(sent, [
    '/_sim/api/trace?entity=x_item',
    '/_sim/api/audit?table=x_item',
    '/_sim/api/audit?traceId=one%2Ctwo',
    '/_sim/api/logs?type=error%2Cwarning&before=7',
    '/_sim/api/records/x_item?%24filter=x_name+eq+%40name&%40name=%27Contoso%27',
  ]);
  for (const run of [
    () => runtime.trace.query(new URLSearchParams('entty=x_item')),
    () => runtime.records('x_item', new URLSearchParams('$fliter=x')),
  ])
    assert.match(String(await failureOf(run)), /^TypeError: .+ does not know the option '(?:entty|\$fliter)'/);
});

test('a misspelt option names the function, the option and the nearest accepted name', async () => {
  const { createMirageContext, createSimulator, preflight } = await import('paqvilo/mirage');
  const { connectRuntime, createPortalSession } = await import('paqvilo/mirage/testing');
  const refusal = async (run) => {
    const error = await failureOf(run);
    assert.ok(error instanceof TypeError, String(error));
    return error.message;
  };
  assert.match(
    await refusal(() => createMirageContext({ cofig: 'paqvilo.config.yml', sites: 'contoso' })),
    /^createMirageContext\(options\) does not know the option 'cofig' \(did you mean 'config'\?\), 'sites' \(did you mean 'site'\?\)\./,
  );
  assert.match(
    await refusal(() => preflight({ sourceDir: 'portal', scenaro: 'review' })),
    /^preflight\(options\) does not know the option 'scenaro' \(did you mean 'scenario'\?\)\./,
  );
  assert.match(
    await refusal(() => createSimulator({ sourceDir: 'portal', prot: 0, stateFil: 'state.json' })),
    /^createSimulator\(options\) does not know the option 'prot' \(did you mean 'port'\?\), 'stateFil' \(did you mean 'stateFile'\?\)\./,
  );
  assert.match(
    await refusal(() => connectRuntime({ origin: 'http://127.0.0.1:1', __typo: true })),
    /^connectRuntime\(options\) does not know the option '__typo'\./,
  );
  assert.match(
    await refusal(() => createPortalSession({ origin: 'http://127.0.0.1:1', contact: 'invented' })),
    /^createPortalSession\(options\) does not know the option 'contact' \(did you mean 'contactId'\?\)\./,
  );
});

test('the functions of a context check their options as the public ones do', async () => {
  const { createMirageContext } = await import('paqvilo/mirage');
  const context = await createMirageContext();
  for (const [call, run] of [
    ['createSimulator(options)', () => context.createSimulator({ prot: 0 })],
    ['new DataStore(options)', () => new context.DataStore({ fil: 'state.json' })],
    ['initialState(portal, options)', () => context.initialState({ records: [] }, { orign: null })],
    ['applySolutionData(state, metadata, options)', () => context.applySolutionData({}, {}, { ownd: true })],
    ['migrateScenarioState(current, options)', () => context.migrateScenarioState({}, { latst: null })],
    ['activatePackDeniedRoutes(portal, options)', () => context.activatePackDeniedRoutes({}, { fils: [] })],
  ]) {
    const error = await failureOf(run);
    assert.ok(error instanceof TypeError, `${call}: ${error}`);
    assert.ok(error.message.startsWith(`${call} does not know the option `), error.message);
  }
});

test('createSimulator and preflight accept the option of every registered setting', () => {
  // `option: null` belongs to the launcher; a dotted option is a field of the option before the dot.
  const options = Object.entries(MIRAGE_SETTINGS)
    .filter(([, row]) => row.option !== null)
    .map(([key, row]) => (row.option ?? key).split('.')[0]);
  assert.ok(options.length > 20);
  assert.deepEqual(
    options.filter((name) => !SIMULATOR_OPTIONS.includes(name)),
    [],
  );
  assert.deepEqual(
    SIMULATOR_OPTIONS.filter((name) => !PREFLIGHT_OPTIONS.includes(name)),
    [],
  );
});

// @test-kind tooling: the accepted launch options follow the pinned Playwright, whose type declarations list them
test('the launch options are those of the pinned Playwright', () => {
  const types = fs.readFileSync(new URL('../node_modules/playwright-core/types/types.d.ts', import.meta.url), 'utf8');
  // The option names stand at one indentation inside the block that `start` opens.
  const namesOf = (start, indent) => {
    const from = types.indexOf(start);
    assert.notEqual(from, -1, start);
    const lines = types.slice(from).split('\n').slice(1);
    const end = lines.findIndex((line) => line.startsWith(`${indent.slice(2)}}`));
    return lines
      .slice(0, end)
      .map((line) => new RegExp(`^${indent}(\\w+)\\??:`).exec(line)?.[1])
      .filter(Boolean);
  };
  const expected = new Set([
    ...namesOf('export interface LaunchOptions {', '  '),
    ...namesOf('launchPersistentContext(userDataDir: string, options?: {', '    '),
    ...namesOf('type DeviceDescriptor = {', '  '),
  ]);
  assert.ok(expected.has('headless') && expected.has('viewport'));
  for (const call of ['browserLaunchOptions(options, config)', 'windowsLaunchOptions(options)'])
    assert.deepEqual([...LISTS.get(call).accepted].sort(), [...expected].sort());
});

test('a device descriptor of Playwright can be spread into the launch options', async () => {
  const { devices } = await import('playwright-core');
  const { browserLaunchOptions, windowsLaunchOptions } = await import('paqvilo/mirage/acceptance');
  const device = devices['Desktop Edge'];
  assert.ok(device.defaultBrowserType);
  for (const launch of [browserLaunchOptions, windowsLaunchOptions])
    assert.deepEqual(launch({ ...device, channel: 'msedge' }), { ...device, channel: 'msedge' });
});

test('an entry of additionalPortals refuses a name that has no effect there, with its index', async () => {
  const { createSimulator, preflight } = await import('paqvilo/mirage');
  const entries = (entry) => ({ sourceDir: 'portal', additionalPortals: [{ sourceDir: 'second' }, entry] });
  for (const start of [createSimulator, preflight])
    for (const [entry, expected] of [
      [{ observd: {} }, "does not know the option 'observd' (did you mean 'observed'?)."],
      [{ profile: 'x', preset: 'nope' }, "does not know the option 'profile'"],
      [{ dataverse: {} }, "does not know the option 'dataverse'"],
      [null, 'takes an options object.'],
    ]) {
      const error = await failureOf(() => start(entries(entry)));
      assert.ok(error instanceof TypeError, String(error));
      assert.ok(
        error.message.startsWith(`${start.name}(options), additionalPortals[1] ${expected}`),
        `${start.name}: ${error.message}`,
      );
    }
  assert.deepEqual(
    PORTAL_ENTRY_OPTIONS.filter((name) => !SIMULATOR_OPTIONS.includes(name)),
    [],
  );
});
