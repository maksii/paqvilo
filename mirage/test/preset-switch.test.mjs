// @test-kind contract: local preset switches guard the reviewed runtime and acknowledge only committed changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { fixture, initial, id } from './fixtures/platform-experiments.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { ITEM_ENTITY, startPackSimulator } from './support/simulation-pack-fixture.mjs';

function client(app, path = '/_sim/api') {
  const url = app.url + path;
  return {
    read: async (part = '/status') => (await fetch(url + part)).json(),
    async post(part, body = {}, method = 'POST') {
      const response = await fetch(url + part, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Sim-CSRF': app.csrf },
        body: JSON.stringify(body),
      });
      return { status: response.status, data: await response.json() };
    },
  };
}
const action = '/presets/second/apply?summary=1&receipt=1';
async function start(t, options = {}) {
  const root = await makeTemporaryDirectory(join(tmpdir(), 'switch-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fixture(root);
  let loads = 0;
  const pack = {
    id: 'samples',
    name: 'Samples',
    description: 'Local test',
    matches: () => true,
    configurationPresets: [{ id: 'limits', name: 'Limits', platformOverrides: { QueryLinkEntityLimit: 30 } }],
    presets: () => ({
      malformed: {
        name: 'Malformed endpoints',
        load: () => ({ tables: { item: [] }, endpoints: ['not a route'] }),
      },
      unreadable: {
        name: 'Unavailable loader',
        load() {
          throw new Error('The fixture is unavailable');
        },
      },
      first: {
        name: 'Shared',
        description: 'Linked setting missing',
        configurationPreset: 'missing',
        load() {
          loads++;
          return { tables: { item: [] } };
        },
      },
      second: {
        name: 'Shared',
        description: 'Try the limit',
        configurationPreset: 'limits',
        load() {
          loads++;
          return { tables: { item: [{ itemid: id, name: 'private body' }] } };
        },
      },
    }),
  };
  const state = initial();
  state.simulator.scenarios = [{ id: 'other', name: 'Other', preset: 'first' }];
  state.presets = { retired: { builtin: true, builtinVersion: 1, name: 'Retired' } };
  const app = await createSimulator({ sourceDir: root, initial: state, packs: [pack], watch: false, ...options });
  ownedFixture(t).add(() => app.close());
  return { app, loads: () => loads, ...client(app) };
}

test('preset discovery is body-free and distinguishes unavailable data from unavailable linked configuration', async (t) => {
  const { app, read, loads } = await start(t);
  const status = await read();
  const summary = (await client(app, '/__sim/api').read('/state?summary=1')).status;
  assert.equal(loads(), 0);
  assert.deepEqual(summary.availablePresets, status.presets);
  assert.equal(status.presetRevision, summary.presetRevision);
  assert.ok(status.presetRevision);
  assert.equal(status.lastAppliedPreset, null);
  assert.equal(status.manualPresetApplication, true);
  assert.equal(status.linkedPresetConfiguration, true);
  assert.equal(status.hasStateFile, false);
  const byId = Object.fromEntries(status.presets.map((p) => [p.id, p]));
  assert.equal(byId.second.pack, 'samples');
  assert.equal(byId.second.description, 'Try the limit');
  assert.equal(byId.second.configurationPreset, 'limits');
  assert.equal(byId.retired.unavailable, true);
  assert.match(byId.retired.unavailableReason, /pack/i);
  assert.match(byId.first.configurationUnavailableReason, /configuration/i);
  assert.ok(!byId.first.unavailable);
  assert.doesNotMatch(JSON.stringify(status.presets), /private body/);
  const saved = { name: 'Local override', configurationPreset: { id: 'legacy' } };
  app.store.state.presets.first = saved;
  const override = app.state({ summary: true }).status.availablePresets.find((item) => item.id === 'first');
  assert.equal(override.source, 'stored');
  assert.equal(override.pack, undefined);
  override.configurationPreset.id = 'edited';
  assert.equal(saved.configurationPreset.id, 'legacy');
});

test('protected switches refuse a stale table or preset and never generate the stale selection', async (t) => {
  const { app, read, post, loads } = await start(t);
  const { presetRevision } = await read();
  await app.store.update('item', id, { name: 'Changed in another tab' }, { admin: true });
  const stale = await post(action, { presetRevision });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error.code, 'PresetChanged');
  assert.equal(loads(), 0);
  assert.equal(app.store.tableRows('item')[0].name, 'Changed in another tab');
  const refreshed = await read();
  assert.equal((await post('/presets/second', { name: 'Replacement', tables: { item: [] } })).status, 201);
  assert.equal((await post(action, { presetRevision: refreshed.presetRevision })).status, 409);
  assert.equal((await read()).lastAppliedPreset, null);
});

test('minimal receipts distinguish startup, scenario and manual switches without changing the legacy response', async (t) => {
  const { app, read, post } = await start(t, { preset: 'first' });
  const before = await read();
  assert.deepEqual(before.lastAppliedPreset, { id: 'first', via: 'startup' });
  const receipt = await post(action, { presetRevision: before.presetRevision, applyConfiguration: true });
  assert.equal(receipt.status, 200);
  const after = await read();
  assert.notEqual(after.presetRevision, before.presetRevision);
  assert.deepEqual(after.lastAppliedPreset, { id: 'second', via: 'manual', configurationPreset: 'limits' });
  assert.deepEqual(receipt.data, { presetRevision: after.presetRevision, lastAppliedPreset: after.lastAppliedPreset });
  assert.deepEqual(after.startupPreset, before.startupPreset);
  assert.equal(after.activeConfigurationPreset.id, 'limits');
  assert.equal((await post('/scenarios/other/apply')).status, 200);
  const scenario = await read();
  assert.equal(scenario.activeScenario.id, 'other');
  assert.deepEqual(scenario.lastAppliedPreset, { id: 'first', via: 'scenario' });
  assert.equal((await post('/presets/first/apply', { applyConfiguration: true })).status, 404);
  assert.deepEqual((await read()).lastAppliedPreset, scenario.lastAppliedPreset);
  const legacy = await client(app, '/__sim/api').post('/presets/second/apply');
  assert.equal(legacy.data.data.item[0].name, 'private body');
  assert.deepEqual(legacy.data.status.lastAppliedPreset, { id: 'second', via: 'manual' });
  assert.equal(legacy.data.status.activeConfigurationPreset.id, 'limits');
  assert.equal((await read()).activeScenario.id, 'other');
});

test('manual switches commit seeded ownership and linked settings with the records or leave them all unchanged', async (t) => {
  const root = await makeTemporaryDirectory(join(tmpdir(), 'switch-commit-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const stateFile = join(root, 'state.json');
  const { app, read, post } = await start(t, {
    stateFile,
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
  });
  const before = await read();
  const checkpoint = await fs.readFile(stateFile);
  const { store } = app;
  const save = store.save.bind(store);
  let saves = 0;
  let blocked = true;
  store.save = async () => {
    saves++;
    if (blocked) throw Object.assign(new Error('Checkpoint blocked'), { persistenceFailure: true });
    return save();
  };
  const body = { presetRevision: before.presetRevision, applyConfiguration: true };
  assert.equal((await post(action, body)).status, 500);
  const refused = await read();
  assert.equal(refused.lastAppliedPreset, null);
  assert.equal(refused.activeConfigurationPreset, null);
  assert.equal(store.tableRows('item')[0].name, 'Fixture');
  assert.deepEqual(await fs.readFile(stateFile), checkpoint);
  saves = 0;
  blocked = false;
  assert.equal((await post(action, { ...body, presetRevision: refused.presetRevision })).status, 200);
  assert.equal(saves, 1);
  assert.equal(store.tableRows('item')[0].name, 'private body');
  assert.equal((await read()).activeConfigurationPreset.id, 'limits');
});

test('invalid response options fail before mutating records', async (t) => {
  const { app, post, loads } = await start(t);
  for (const key of ['summary', 'receipt'])
    assert.equal((await post('/presets/second/apply?' + key + '=invalid')).status, 400);
  assert.equal(loads(), 0);
  assert.equal(app.store.tableRows('item')[0].name, 'Fixture');
});

test('only an unpublished store can defer a first checkpoint and even a no-op preset must publish it', async (t) => {
  assert.throws(() => new DataStore({ deferFirstCheckpoint: true }), /unpublished/);
  const root = await makeTemporaryDirectory(join(tmpdir(), 'switch-first-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  const store = await new DataStore({ file, unpublished: true, deferFirstCheckpoint: true }).init();
  await store.initialize(() => {
    store.state.settings.stage = 'ready';
  });
  assert.throws(() => store.completeInitialization(), /not been published/);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  await store.initialize(() => undefined, { publishFirstCheckpoint: true });
  store.completeInitialization();
  assert.equal((await new DataStore({ file }).init()).state.settings.stage, 'ready');
});

test('an unavailable startup selection does not leave a checkpoint that skips the corrected bootstrap', async (t) => {
  const root = await makeTemporaryDirectory(join(tmpdir(), 'switch-bootstrap-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const stateFile = join(root, 'state.json');
  const options = { stateFile, presetMode: 'bootstrap' };
  await assert.rejects(start(t, { ...options, preset: 'missing' }), /not found/);
  await assert.rejects(fs.readFile(stateFile), { code: 'ENOENT' });
  await assert.rejects(start(t, { ...options, preset: 'unreadable' }), /fixture is unavailable/);
  await assert.rejects(fs.readFile(stateFile), { code: 'ENOENT' });
  await assert.rejects(start(t, { ...options, preset: 'malformed' }), /endpoint objects/);
  await assert.rejects(fs.readFile(stateFile), { code: 'ENOENT' });
  const chosen = await start(t, { ...options, preset: 'second' });
  const original = await chosen.read();
  assert.deepEqual(original.lastAppliedPreset, { id: 'second', via: 'startup' });
  await chosen.app.close();
  const checkpoint = await fs.readFile(stateFile);
  await assert.rejects(start(t, { stateFile, presetMode: 'always', preset: 'missing' }), /not found/);
  assert.deepEqual(await fs.readFile(stateFile), checkpoint);
  const reopened = await start(t, { ...options, preset: 'first' });
  const status = await reopened.read();
  assert.deepEqual(status.startupPreset, { name: 'first', mode: 'bootstrap', applied: false });
  assert.equal(status.lastAppliedPreset, null);
  assert.equal(reopened.app.store.tableRows('item')[0].name, 'private body');
  assert.equal((await reopened.post(action, { presetRevision: original.presetRevision })).status, 409);
});

test('a forced startup publishes a changed Solution and the chosen preset together in an existing journal', async (t) => {
  const root = await makeTemporaryDirectory(join(tmpdir(), 'switch-journal-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const stateFile = join(root, 'state.json');
  const options = { stateFile, persistence: { journalThresholdBytes: 0 }, presetMode: 'always' };
  const original = await start(t, options);
  assert.equal(original.app.store.state.mappings.x_item, undefined);
  await original.app.close();
  const checkpoint = await fs.readFile(stateFile);
  const solution = join(root, 'solution');
  const entity = join(solution, 'Entities', 'x_item');
  await fs.mkdir(entity, { recursive: true });
  await fs.writeFile(join(entity, 'Entity.xml'), ITEM_ENTITY);
  const updated = { ...options, solutionRoots: [solution] };
  await assert.rejects(start(t, { ...updated, preset: 'malformed' }), /endpoint objects/);
  assert.ok((await fs.readFile(stateFile)).equals(checkpoint), 'A failed switch must not publish schema changes');
  const corrected = await start(t, { ...updated, preset: 'second' });
  await corrected.app.close();
  const restored = await new DataStore({ file: stateFile, persistence: options.persistence }).init();
  assert.equal(restored.storage.journal, true);
  assert.equal(restored.state.mappings.x_item.idColumn, 'x_itemid');
  assert.equal(restored.tableRows('item')[0].name, 'private body');
});

for (const level of ['simulation', 'deep'])
  test(
    'manual ' + level + ' applies respect DATA authority and do not report a blocked write as applied',
    async (t) => {
      const files = {
        'solution/Entities/x_item/Entity.xml': ITEM_ENTITY,
        'pack/data.json': JSON.stringify({ items: [{ x_itemid: id, x_name: 'Authored' }] }),
        'pack/pack.mjs': `export default {id:'switch',name:'Local',description:'Local',matches:()=>true,
     presets:()=>({second:{name:'Other',tables:{x_item:[{x_itemid:'${id}',x_name:'Manual'}]}}}),
     dataFiles:[{file:'data.json',tables:{x_item:{path:['items'],idColumn:'x_itemid'}}}]};`,
      };
      const { sim, fixture: work } = await startPackSimulator(t, files, { simulation: { level }, preset: 'second' });
      const { read, post } = client(sim);
      const file = join(work.root, 'pack', 'data.json');
      const before = await read();
      assert.equal(sim.store.tableRows('x_item')[0].x_name, 'Authored');
      const applied = await post(action, { presetRevision: before.presetRevision, startup: true });
      assert.equal(applied.status, 200);
      assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).items[0].x_name, 'Manual');
      assert.equal(before.hasStateFile, true);
      const external = JSON.stringify({ items: [{ x_itemid: id, x_name: 'External' }] });
      await fs.writeFile(file, external);
      const blocked = await post('/presets/empty-local/apply?summary=1&receipt=1', {
        presetRevision: applied.data.presetRevision,
      });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.data.error.code, 'PackDataConflict');
      assert.equal(await fs.readFile(file, 'utf8'), external);
      assert.equal(sim.store.tableRows('x_item')[0].x_name, 'Manual');
      assert.deepEqual((await read()).lastAppliedPreset, { id: 'second', via: 'manual' });
    },
  );
