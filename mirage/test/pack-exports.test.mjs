// @test-kind contract: Paqvilo data pack design: pack exports are validated at load and refused in one line (mirage/docs/data-packs.md)
// @test-process own: asserts which provider modules its process has not imported yet
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PACK_EXPORTS,
  CORE,
  validatePackExports,
  collectPackExport,
  packProvides,
  registerPackExport,
  snapshotPackExports,
} from '../lib/pack-exports.mjs';
import { discoverPacks, presetLibrary, registeredScenes, validatePack } from '../lib/preset-registry.mjs';
import { operationHandlers } from '../lib/exported-operations.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const STEP = '77777777-7777-4777-8777-777777777777';
const pack = (id, extra = {}) => ({
  id,
  name: `Invented ${id}`,
  description: 'Invented pack',
  matches: () => true,
  presets: () => ({}),
  ...extra,
});
const PRE_REGISTERED = [
  'connectors',
  'httpFixtures',
  'connectionPrincipals',
  'storageProviders',
  'messageProviders',
  'virtualTableProviders',
  'outboxHandlers',
  'serviceFixtures',
  'powerFx',
  'calculatedColumns',
  'businessRules',
  'rollups',
  'capabilities',
];

test('unknown pack keys are diagnostics, and errors in strict mode', () => {
  const typo = pack('fx-typo', { customAPIs: { x_Echo: () => ({}) } });
  assert.deepEqual(
    validatePackExports(typo).map((d) => [d.code, d.pack, d.key]),
    [['PACK_EXPORT_UNKNOWN', 'fx-typo', 'customAPIs']],
  );
  assert.throws(() => validatePackExports(typo, { strict: true }), /Data pack fx-typo: unknown exports customAPIs/);
  assert.deepEqual(validatePackExports(pack('fx-core', { generators: {}, parity: {}, dataset() {} })), []);
  const named = pack('fx-slices', { datasets: { common: {}, detail: () => ({}) } });
  assert.deepEqual(validatePackExports(validatePack(named), { strict: true }), []);
  for (const datasets of [[], false, { common: null }, { common: [] }, { 'bad key': {} }])
    assert.throws(() => validatePack(pack('fx-invalid', { datasets })), /datasets/);
  assert.ok(CORE.includes('configurationPresets'));
  // validatePack keeps loading the pack and records the diagnostic for discoverPacks.
  // validatePack returns a frozen snapshot of the pack with the same exports.
  const validatedTypo = validatePack(typo);
  assert.ok(Object.isFrozen(validatedTypo));
  assert.deepEqual(Object.keys(validatedTypo), Object.keys(typo));
  assert.equal(validatedTypo.id, typo.id);
});

test('recognised exports are validated at load with their collector rules', () => {
  assert.throws(
    () => validatePackExports(pack('fx-a', { pluginTypes: { 'Invented.Type': async () => {} } })),
    /pluginTypes must map plug-in type names to synchronous functions/,
  );
  assert.throws(
    () => validatePackExports(pack('fx-a', { customApis: { x_Echo: { handler: () => ({}), pluginType: ' ' } } })),
    /customApis pluginType for x_Echo must be non-empty text/,
  );
  assert.throws(() => validatePackExports(pack('fx-a', { workflows: { '{}': () => {} } })), /workflows must map/);
  assert.throws(
    () => validatePackExports(pack('fx-a', { dataverseMessages: { x_Run: 'no' } })),
    /dataverseMessages must map/,
  );
  assert.throws(
    () => validatePackExports(pack('fx-a', { shell: { footerLogoClass: 'not a class' } })),
    /CSS class name/,
  );
});

test('loading a pack checks each handler map once and names its source on invalid declarations', () => {
  const handlers = ['serverLogics', 'cloudFlows', 'pluginSteps', 'pluginRuntimes', 'expressionOperators'];
  const reads = [];
  const entries = Object.fromEntries(
    handlers.map((name) => {
      const entry = name.startsWith('plugin') ? STEP : 'Test';
      const value = name === 'pluginRuntimes' ? {} : () => {};
      return [
        name,
        new Proxy(
          { [entry]: value },
          {
            get(target, key) {
              if (key === entry) reads.push(name);
              return target[key];
            },
          },
        ),
      ];
    }),
  );
  validatePack(pack('fx-once', entries));
  assert.deepEqual(reads.sort(), handlers.sort());
  for (const name of handlers) {
    const invalid = pack('fx-invalid', { [name]: false });
    assert.throws(() => validatePack(invalid), new RegExp(`^Error: Data pack: ${name} must`));
    assert.throws(
      () => validatePack(invalid, 'fixture.mjs'),
      new RegExp(`^Error: Data pack fixture.mjs: ${name} must`),
    );
    assert.throws(() => validatePackExports(invalid), new RegExp(`^Error: Data pack fx-invalid: ${name} must`));
    invalid[name] = {};
    assert.equal(validatePack(invalid)[name], invalid[name]);
    invalid[name] = false;
    assert.throws(() => validatePack(invalid), new RegExp(`^Error: Data pack: ${name} must`));
    const omitted = pack('fx-omitted');
    validatePack(omitted);
    omitted[name] = false;
    assert.throws(
      () => validatePack(omitted, 'fixture.mjs'),
      new RegExp(`^Error: Data pack fixture.mjs: ${name} must`),
    );
  }
});

test('one collision message format and per-export key normalisers', () => {
  const handler = () => ({});
  assert.throws(
    () =>
      collectPackExport(
        [pack('fx-a', { serverLogics: { Sample: handler } }), pack('fx-b', { serverLogics: { sample: handler } })],
        'serverLogics',
      ),
    /^Error: Ambiguous serverLogics registration for sample in packs fx-a and fx-b$/,
  );
  assert.throws(
    () =>
      collectPackExport(
        [
          pack('fx-a', { pluginSteps: { [`{${STEP.toUpperCase()}}`]: handler } }),
          pack('fx-b', { pluginSteps: { [STEP]: handler } }),
        ],
        'pluginSteps',
      ),
    new RegExp(`Ambiguous pluginSteps registration for ${STEP} in packs fx-a and fx-b`),
  );
  assert.throws(
    () =>
      collectPackExport(
        [
          pack('fx-a', { shell: { footerLogoClass: 'x-logos' } }),
          pack('fx-b', { shell: { footerLogoClass: 'x-logos' } }),
        ],
        'shell',
      ),
    /Ambiguous shell registration for footerLogoClass:x-logos in packs fx-a and fx-b/,
  );
  // Exact keys stay distinct; endpoints keep the first registration.
  const messages = collectPackExport(
    [pack('fx-a', { dataverseMessages: { x_Run: handler } }), pack('fx-b', { dataverseMessages: { X_RUN: handler } })],
    'dataverseMessages',
  );
  assert.deepEqual([...messages.keys()], ['x_Run', 'X_RUN']);
  const endpoint = (id) => ({ id, methods: ['GET'], pattern: /^\/__sim\/fx$/, handle() {} });
  const endpoints = collectPackExport(
    [pack('fx-a', { endpoints: [endpoint('ping')] }), pack('fx-b', { endpoints: [endpoint('ping')] })],
    'endpoints',
  );
  assert.equal(endpoints.get('ping').pack, 'fx-a');
  const workflows = collectPackExport(
    [pack('fx-a', { workflows: { '{ABCDEF00-0000-4000-8000-000000000000}': handler } })],
    'workflows',
  );
  assert.deepEqual([...workflows.keys()], ['abcdef00-0000-4000-8000-000000000000']);
  assert.throws(() => collectPackExport([], 'nope'), /Unknown pack export nope/);
});

test('packProvides lists every export key per pack', () => {
  const provided = packProvides([
    pack('fx-a', { cloudFlows: { Notify: () => {} }, shell: { headerNotificationQuery: 'Invented notices' } }),
    pack('fx-b', { pluginSteps: { [STEP]: () => {} } }),
  ]);
  assert.deepEqual(provided, [
    { pack: 'fx-a', export: 'cloudFlows', key: 'notify' },
    { pack: 'fx-a', export: 'shell', key: 'headerNotificationQuery:Invented notices' },
    { pack: 'fx-b', export: 'pluginSteps', key: STEP },
  ]);
});

test('only matching packs register scenes, without invoking handlers or generating records', async () => {
  const run = async () => assert.fail('scene invoked during discovery');
  const scenes = { 'busy-office': { name: 'Busy office', description: 'Local traffic', run }, Quiet: { run } };
  const first = pack('fx-first', { scenes });
  delete first.presets;
  const other = pack('fx-other', { matches: () => false, scenes: { Quiet: { run } } });
  const matched = await discoverPacks({ portal: {}, packs: [first, first, other] });
  assert.deepEqual(matched.diagnostics, []);
  assert.ok(!Object.keys(matched).includes('scenes'));
  assert.deepEqual(matched.scenes, registeredScenes(matched));
  assert.deepEqual(validatePackExports(matched[0], { strict: true }), []);
  assert.deepEqual(presetLibrary({ packs: matched }), presetLibrary());
  assert.deepEqual(packProvides(matched), [
    { pack: 'fx-first', export: 'scenes', key: 'busy-office' },
    { pack: 'fx-first', export: 'scenes', key: 'Quiet' },
  ]);
  assert.deepEqual(
    matched.scenes,
    new Map([
      ['busy-office', { id: 'busy-office', packId: 'fx-first', ...scenes['busy-office'] }],
      ['Quiet', { id: 'Quiet', packId: 'fx-first', name: 'Quiet', description: '', run }],
    ]),
  );
  assert.equal(registeredScenes([pack('fx-empty')]).size, 0);
  const duplicate = /Ambiguous scenes registration for Quiet in packs fx-first and fx-other/;
  assert.throws(() => registeredScenes([first, other]), duplicate);
  const unbound = await discoverPacks({ packs: [first, other] });
  assert.throws(() => registeredScenes(unbound), duplicate);
  await assert.rejects(
    discoverPacks({ portal: {}, packs: [first, pack('fx-other', { scenes: other.scenes })] }),
    duplicate,
  );
});

test('scene IDs and descriptors are checked when loading a pack', () => {
  const run = () => {};
  const limit = { name: 'x'.repeat(120), description: 'x'.repeat(500), run };
  const scenes = { ['A'.repeat(80)]: limit, '0.a_B-c': { run } };
  assert.deepEqual(validatePackExports(pack('fx-scenes', { scenes }), { strict: true }), []);
  const invalid = [
    false,
    null,
    [],
    new Map(),
    ...['', '.hidden', 'x/y', 'x y', 'ä', 'a'.repeat(81)].map((key) => ({ [key]: { run } })),
    ...[
      null,
      [],
      run,
      {},
      { run: './module.mjs' },
      { run, name: ' ' },
      { run, description: 42 },
      { run, name: limit.name + 'x' },
      { run, description: limit.description + 'x' },
      {
        get run() {
          return run;
        },
      },
    ].map((entry) => ({ example: entry })),
  ];
  for (const value of invalid)
    assert.throws(() => validatePack(pack('fx-invalid', { scenes: value })), /fx-invalid.*scenes/);
  for (const extra of [{ scenes: {} }, { scenes, presets: false }])
    assert.throws(() => validatePack(pack('fx-invalid', { presets: undefined, ...extra })), /presets/);
});

test('provider exports are pre-registered as pending until their module registers the real check', () => {
  for (const name of PRE_REGISTERED) assert.ok(PACK_EXPORTS[name], name);
  const pendingName = PRE_REGISTERED.find((name) => PACK_EXPORTS[name].pending && name !== 'httpFixtures');
  assert.ok(pendingName, 'this process has not imported every provider module, so one export is still pending');
  assert.equal(PACK_EXPORTS[pendingName].collide, 'error');
  const loaded = pack('fx-a', { [pendingName]: { first: { run() {} } } });
  assert.deepEqual(
    validatePackExports(loaded).map((d) => d.code),
    ['PACK_EXPORT_PENDING'],
  );
  assert.throws(
    () => validatePackExports(pack('fx-a', { [pendingName]: { first: 'text' } })),
    new RegExp(`${pendingName} must be an object of functions or objects`),
  );
  assert.throws(
    () => collectPackExport([loaded, pack('fx-b', { [pendingName]: { first: {} } })], pendingName),
    new RegExp(`Ambiguous ${pendingName} registration for first in packs fx-a and fx-b`),
  );
  const check = (value, packId) => {
    if (!value.first?.run) throw new Error(`Data pack ${packId}: ${pendingName}.first needs run()`);
  };
  registerPackExport(pendingName, { check, key: (key) => key.toUpperCase() });
  assert.equal(PACK_EXPORTS[pendingName].pending, null);
  assert.deepEqual(validatePackExports(loaded), []);
  assert.throws(() => validatePackExports(pack('fx-b', { [pendingName]: { first: {} } })), /first needs run\(\)/);
  assert.deepEqual([...collectPackExport([loaded], pendingName).keys()], ['FIRST']);
  assert.throws(() => registerPackExport(pendingName, { check: () => {} }), /already registered/);
  assert.throws(() => registerPackExport('id', { check }), /Invalid pack export name/);
});

test('discoverPacks surfaces export diagnostics of every loaded pack', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pack-exports-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'pack.mjs');
  await fs.writeFile(
    file,
    'export default { id: "fx-disk", name: "Disk", description: "Invented", matches: () => false, presets: () => ({}), pluginType: {} };\n',
  );
  const packs = await discoverPacks({ explicit: [file], portal: { website: { name: 'Invented' } } });
  assert.deepEqual(
    packs.map((item) => item.id),
    [],
  );
  assert.deepEqual(
    packs.diagnostics.map((d) => [d.code, d.pack, d.key]),
    [['PACK_EXPORT_UNKNOWN', 'fx-disk', 'pluginType']],
  );
});

test('a getter export is refused at load, and a validated snapshot cannot diverge from what was checked', () => {
  const getter = pack('fx-getter');
  Object.defineProperty(getter, 'customApis', { enumerable: true, get: () => ({ x_Echo: () => ({}) }) });
  assert.throws(() => validatePackExports(getter), {
    name: 'TypeError',
    message: /Data pack fx-getter: export customApis must be a plain data property/,
  });
  assert.throws(() => validatePack(getter), /fx-getter.*customApis must be a plain data property/);

  // A Proxy shows a valid descriptor and answers something else through get.
  const checked = { x_Echo: () => ({}) };
  const proxy = new Proxy(pack('fx-proxy', { customApis: checked }), {
    get: (target, key) => (key === 'customApis' ? { x_Echo: 'not a function' } : target[key]),
  });
  assert.throws(() => collectPackExport([proxy], 'customApis'), /invalid customApis handler/);
  const snapshot = snapshotPackExports(proxy);
  assert.deepEqual(validatePackExports(snapshot), []);
  assert.equal(snapshot.customApis, checked);
  assert.equal(collectPackExport([snapshot], 'customApis').get('x_echo').value, checked.x_Echo);
  assert.ok(Object.isFrozen(snapshot));

  // Lazy core getters stay unevaluated in the snapshot.
  let evaluated = false;
  const lazy = pack('fx-lazy');
  Object.defineProperty(lazy, 'personas', {
    enumerable: true,
    get: () => {
      evaluated = true;
      return [];
    },
  });
  const lazySnapshot = snapshotPackExports(lazy);
  assert.equal(evaluated, false);
  assert.deepEqual(lazySnapshot.personas, []);
});

test('flowIdentities keeps the earlier collector: any key, brace-stripped and lowercased, and a null export', () => {
  const profile = {
    userId: STEP,
    evidence: 'Invented flow owner',
    grants: [{ entity: 'x_item', operations: ['read'] }],
  };
  const handlers = operationHandlers([
    pack('fx-flows', { flowIdentities: { Invented_Flow: profile, [`{${STEP.toUpperCase()}}`]: profile } }),
    pack('fx-none', { flowIdentities: null }),
  ]);
  assert.deepEqual([...handlers.flowIdentities.keys()], ['invented_flow', STEP]);
  assert.deepEqual(validatePackExports(pack('fx-none', { flowIdentities: null })), []);
  assert.throws(
    () => validatePackExports(pack('fx-bad', { flowIdentities: { Invented_Flow: 'text' } })),
    /flowIdentities must map/,
  );
});

// @test-kind contract: a refused pack names "Data pack" once, then the module or id it came from when there is one
test('a pack refusal says "Data pack" once', () => {
  assert.throws(() => validatePack(42), { message: 'Data pack: must default-export an object' });
  assert.throws(() => validatePack(42, '/invented/pack.mjs'), {
    message: 'Data pack /invented/pack.mjs: must default-export an object',
  });
});
