// @test-kind contract: every public function refuses an option it does not know, before it reads, starts or requests anything
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MIRAGE_SETTINGS } from '../mirage/lib/config-keys.mjs';
import { PORTAL_ENTRY_OPTIONS, PREFLIGHT_OPTIONS, SIMULATOR_OPTIONS } from '../mirage/lib/runtime-option-names.mjs';
import { optionLists } from './option-lists.mjs';
import { CALLS, emptyFolder, failureOf } from './public-calls.mjs';

const LISTS = await optionLists();
// Options that a function takes from other toolkit modules only. It does not list them, so a caller gets no hint of them.
const INTERNAL = {
  'importPortal(sourceDir, options)': ['sources', 'modulePatches'],
  'loadConfig(options, env, resolution)': ['mirageLaunch', 'browser'],
};

test('every check belongs to a public call, and every option that a function reads is one that it accepts', () => {
  // `settle` belongs to what observePageLifecycle and observeContextLifecycle return.
  const calls = new Set([...Object.values(CALLS).flatMap((entry) => Object.keys(entry)), 'settle(options)']);
  assert.deepEqual([...LISTS.keys()].sort(), [...calls].sort());
  const problems = [];
  for (const [call, { accepted, read, complete }] of LISTS) {
    const internal = INTERNAL[call] ?? [];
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
    for (const [call, run] of Object.entries(calls)) {
      const refused = await failureOf(() => run(api, { __typo: 'a value that no message shows' }, dir));
      if (!(refused instanceof TypeError) || !refused.message.startsWith(`${call} does not know the option '__typo'`)) {
        problems.push(`${call}: ${refused ?? 'accepted __typo'}`);
        continue;
      }
      assert.doesNotMatch(refused.message, /a value that no message shows/);
      const names = LISTS.get(call).accepted;
      const unnamed = names.filter((name) => !refused.message.includes(name));
      if (unnamed.length) problems.push(`${call}: the refusal does not name ${unnamed.join(', ')}`);
      const all = Object.fromEntries(names.map((name) => [name, undefined]));
      const accepted = await failureOf(() => run(api, all, dir));
      if (/does not know the option/.test(accepted?.message)) problems.push(`${call}: ${accepted.message}`);
    }
    assert.deepEqual(problems, []);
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
