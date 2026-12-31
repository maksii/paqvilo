// @test-kind tooling: the project boundary guard keeps the core free of private business dependencies and selects namespaces independently.
import { ownedFixture, makeTemporaryDirectorySync } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectProjectBoundary } from '../scripts/project-boundary.mjs';
import { withProcessSlot } from '../mirage/test/process-slots.mjs';
import { privateProjectRoot } from './fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(root, 'bin/paqvilo.mjs');

test('public command namespaces select Lense and Mirage independently', async (t) => {
  const portal = path.join(root, 'examples/project/portal');
  // mirage status reads .paqvilo and paqvilo.config.yml from its working directory and PAQVILO_* settings: run from
  // an empty directory without the developer's or runner's settings, never against this checkout's sessions.
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-boundary-cli-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_') && !key.startsWith('GIT_')),
  );
  // Independent processes: run them together.
  const runAsync = (...args) =>
    withProcessSlot(
      () =>
        new Promise((resolve) =>
          execFile(
            process.execPath,
            [cli, ...args],
            { cwd, env, encoding: 'utf8', windowsHide: true },
            (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }),
          ),
        ),
    );
  const [lense, mirage, invalid, inventory, status] = await Promise.all([
    runAsync('lense', '--help'),
    runAsync('mirage', '--help'),
    runAsync('dev', '--json'),
    runAsync('mirage', 'liquid-inventory', '--portal', portal, '--json'),
    runAsync('mirage', 'status', '--json'),
  ]);
  for (const [product, result] of [
    ['lense', lense],
    ['mirage', mirage],
  ]) {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(product, 'i'));
  }
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).error.code, 'unknown_command');
  assert.equal(inventory.status, 0, inventory.stderr);
  const report = JSON.parse(inventory.stdout);
  assert.deepEqual([report.portal, report.format], [portal, 'standard']);
  assert.ok(report.sources.total > 0 && report.tags.length > 0, 'the Mirage inventory read the example portal');
  assert.equal(status.status, 0, status.stderr);
  const statusReport = JSON.parse(status.stdout);
  assert.deepEqual([statusReport.action, statusReport.sessions], ['status', []]);
});

test('core project contains no private business dependency and the guard detects reintroduction', (t) => {
  assert.deepEqual(inspectProjectBoundary(root), []);
  const fixture = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-boundary-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(fixture, 'mirage/packs'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'mirage/server.mjs'), 'import pack from "./packs/private/pack.mjs";');
  assert.deepEqual(inspectProjectBoundary(fixture), [
    'mirage/server.mjs: project-owned dependency: ./packs/private/pack.mjs',
    'mirage/packs: project packs must be external',
  ]);
});

test('runtime dependencies reject embedded examples and outside imports in both products', (t) => {
  const fixture = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-boundary-imports-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(fixture, 'lense'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'mirage/lib'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'lense/runtime.mjs'), 'import pack from "../examples/project/pack.mjs";');
  fs.writeFileSync(
    path.join(fixture, 'mirage/lib/runtime.mjs'),
    'const pack = await import("../../../outside/pack.mjs");',
  );
  assert.deepEqual(inspectProjectBoundary(fixture), [
    'lense/runtime.mjs: project-owned dependency: ../examples/project/pack.mjs',
    'mirage/lib/runtime.mjs: project-owned dependency: ../../../outside/pack.mjs',
  ]);
  fs.writeFileSync(
    path.join(fixture, 'lense/runtime.mjs'),
    'import path from "node:path"; import registry from "../mirage/lib/preset-registry.mjs";',
  );
  fs.writeFileSync(
    path.join(fixture, 'mirage/lib/runtime.mjs'),
    'export const module = "../../examples/project/pack.mjs";',
  );
  assert.deepEqual(
    inspectProjectBoundary(fixture),
    [],
    'ordinary strings and generic internal modules are not project dependencies',
  );
});

test('default Mirage discovery has no project packs and embedded registration is explicit', async (t) => {
  const { discoverPacks, presetLibrary, genericPresets } = await import('../mirage/lib/preset-registry.mjs');
  assert.deepEqual(await discoverPacks(), []);
  const { builtinPresets } = await import('../mirage/lib/presets.mjs');
  assert.deepEqual(Object.keys(builtinPresets), Object.keys(genericPresets()));
  const { createSimulator } = await import('../mirage/server.mjs');
  const { DataStore } = await import('../mirage/lib/data.mjs');
  const { signInHeaders } = await import('../mirage/testing/session.mjs');
  const module = path.join(root, 'examples/project/pack/pack.mjs');
  const packs = await discoverPacks({ explicit: [{ module }] });
  const store = new DataStore();
  await store.applyPreset('example-demo', { generatedPresets: presetLibrary({ packs }) });
  const simulator = await createSimulator({
    sourceDir: path.join(root, 'examples/project/portal'),
    // The sources are this checkout's example; the project folder is not the checkout.
    projectRoot: privateProjectRoot(t),
    initial: store.snapshot(),
    dataPacks: [{ module }],
    watch: false,
    port: 0,
  });
  ownedFixture(t).add(() => simulator.close());
  const anonymous = await fetch(simulator.url);
  assert.equal(anonymous.status, 200);
  assert.match(await anonymous.text(), /Sign in/);
  const response = await fetch(simulator.url, {
    headers: signInHeaders(simulator, store.snapshot().tables.contact[0].contactid),
  });
  assert.match(await response.text(), /Alex Example/);
  assert.deepEqual(await discoverPacks(), [], 'loading a project does not change global discovery');
});

test('empty templates reject deployed origins, literal project identities and observations', (t) => {
  const fixture = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-template-boundary-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(fixture, 'templates/project'), { recursive: true });
  const file = path.join(fixture, 'templates/project/pack.mjs.template');
  fs.writeFileSync(
    file,
    'const url = "https://private.example.org"; const id = "11111111-1111-1111-1111-111111111111"; const settings = { observed: {} };',
  );
  assert.deepEqual(inspectProjectBoundary(fixture), [
    'templates/project/pack.mjs.template: project identity in empty template',
    'templates/project/pack.mjs.template: non-placeholder origin in empty template',
    'templates/project/pack.mjs.template: project observation in empty template',
  ]);
  fs.writeFileSync(file, 'const url = "https://portal-dev.example.test";');
  assert.deepEqual(inspectProjectBoundary(fixture), []);
});

test('an external preset library persists compactly and resolves after restart while edited bodies survive', async (t) => {
  const { DataStore } = await import('../mirage/lib/data.mjs');
  const { discoverPacks, presetLibrary } = await import('../mirage/lib/preset-registry.mjs');
  const { migrateScenarioState } = await import('../mirage/lib/state-migration.mjs');
  const packs = await discoverPacks({ explicit: [{ module: path.join(root, 'examples/project/pack/pack.mjs') }] });
  const library = presetLibrary({ packs });
  const directory = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-external-presets-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  const store = await new DataStore({
    file,
    presetLibrary: library,
    state: { presets: structuredClone(library) },
  }).init();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.presets['example-demo'].builtin, true);
  assert.equal(saved.presets['example-demo'].tables, undefined);
  const restarted = await new DataStore({ file, presetLibrary: library }).init();
  await restarted.applyPreset('example-demo');
  assert.equal(restarted.snapshot().tables.contact[0].fullname, library['example-demo'].tables.contact[0].fullname);
  const edited = structuredClone(library['example-demo']);
  edited.tables.contact[0].fullname = 'Project-specific edit';
  const current = { presets: { 'example-demo': library['example-demo'], mine: edited }, tables: {} };
  const migrated = migrateScenarioState(current, { latest: { tables: {} }, presetLibrary: library }).state;
  assert.equal(migrated.presets['example-demo'].tables, undefined);
  assert.equal(migrated.presets.mine.tables.contact[0].fullname, 'Project-specific edit');
  assert.equal(store.snapshot().tables.contact, undefined);
});

test('project generators receive their own count names and invalid counts fail before writing', async (t) => {
  const { runDataCommand } = await import('../mirage/lib/data-generation.mjs');
  const directory = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-generator-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const module = path.join(directory, 'pack.mjs');
  fs.writeFileSync(
    module,
    `export default {
    id: 'counts-example', name: 'Counts example', description: 'Invented dimensions',
    matches: () => true, presets: () => ({}),
    dataset: ({ counts }) => ({ tables: {}, mappings: {}, provenance: { measures: counts } }),
  };`,
  );
  const state = path.join(directory, 'state.json');
  const args = { pack: 'counts-example', 'pack-module': [module], state, count: ['customers=3', 'orders=12'] };
  const result = await runDataCommand(['generate'], args);
  assert.deepEqual(result.measures, { customers: 3, orders: 12 });
  const before = fs.readFileSync(state, 'utf8');
  for (const count of [['orders=-1'], ['orders=2', 'orders=3'], ['constructor=4'], ['orders=NaN']]) {
    await assert.rejects(runDataCommand(['generate'], { ...args, count }), /count|non-negative/);
    assert.equal(fs.readFileSync(state, 'utf8'), before);
  }
});
