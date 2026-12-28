// @test-kind contract: local standalone startup preset discovery, persistence and admin boundaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { ownedFixture, makeTemporaryDirectory, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { ITEM_ENTITY } from './support/simulation-pack-fixture.mjs';

const row = { x_itemid: '77777777-7777-4777-8777-000000000001', x_name: 'Private fixture value' };
const pack = {
  id: 'invented-start',
  name: 'Invented',
  description: 'Example',
  matches: () => true,
  presets: () => ({
    first: { name: 'Demo', description: 'One record', load: () => ({ tables: { x_item: [row] } }) },
    second: {
      name: 'Demo',
      description: 'Another scenario',
      configurationPreset: 'linked',
      load() {
        throw new Error('Listing must not run a preset');
      },
    },
  }),
};

async function fixture(t, kind = 'dataverse-api') {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'standalone-presets-')));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  const solution = path.join(root, 'solution');
  await fs.mkdir(path.join(solution, 'Entities', 'x_item'), { recursive: true });
  await fs.writeFile(path.join(solution, 'Entities', 'x_item', 'Entity.xml'), ITEM_ENTITY);
  const options = {
    runtime: { kind },
    projectRoot: root,
    solutionRoots: [solution],
    stateFile: path.join(root, 'state.json'),
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
    packs: [pack],
    watch: false,
    port: 0,
  };
  const start = async (extra) => {
    const sim = await createSimulator({ ...options, ...extra });
    ownedFixture(t).add(() => sim.close());
    return sim;
  };
  return { start, root, file: options.stateFile };
}

async function read(sim, route) {
  const response = await fetch(sim.adminOrigin + '/_sim/api/' + route);
  assert.equal(response.status, 200);
  return response.json();
}

test('model-driven status lists duplicate labels by ID and origin without loading bodies or offering portal operations', async (t) => {
  const { start } = await fixture(t, 'model-driven');
  const sim = await start({ preset: 'first', simulation: { level: 'dry-run' } });
  const status = await read(sim, 'status');
  const summary = await read(sim, 'state?summary=1');
  assert.equal(sim.store.tableRows('x_item')[0].x_name, row.x_name);
  assert.equal(JSON.stringify([status, summary]).includes(row.x_name), false);
  const entries = status.presets?.filter((item) => item.pack === pack.id);
  assert.deepEqual(
    entries?.map(({ name, id, description }) => [name, id, description]),
    [
      ['Demo', 'first', 'One record'],
      ['Demo', 'second', 'Another scenario'],
    ],
  );
  assert.equal(entries[1].configurationPreset, 'linked');
  assert.match(entries[1].configurationUnavailableReason, /Power Pages/);
  const registered = (await read(sim, 'packs')).packs.find((entry) => entry.id === pack.id);
  assert.equal(registered.name, pack.name);
  assert.deepEqual(registered.presets, [
    { id: 'first', name: 'Demo' },
    { id: 'second', name: 'Demo' },
  ]);
  assert.deepEqual(status.presets, summary.status.availablePresets);
  assert.deepEqual(status.presets, summary.presets);
  for (const result of [status, summary.status]) {
    assert.equal(result.manualPresetApplication, false);
    assert.equal(result.linkedPresetConfiguration, false);
    assert.equal(result.simulation.recordPersistence, 'memory');
    assert.deepEqual(result.lastAppliedPreset, { id: 'first', via: 'startup' });
  }
  const response = await fetch(sim.adminOrigin + '/_sim/api/presets/empty-local/apply?summary=1', {
    method: 'POST',
    headers: { 'x-sim-csrf': sim.csrf, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 404);
  assert.equal(sim.store.tableRows('x_item')[0].x_name, row.x_name);
});

test('missing preset at first launch cannot leave a checkpoint that skips the corrected bootstrap', async (t) => {
  const { start, file } = await fixture(t);
  await assert.rejects(start({ preset: 'gone', presetMode: 'bootstrap' }), /Unknown preset gone/);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  const sim = await start({ preset: 'first', presetMode: 'bootstrap' });
  assert.equal(sim.store.tableRows('x_item')[0].x_name, row.x_name);
  assert.deepEqual((await read(sim, 'status')).lastAppliedPreset, { id: 'first', via: 'startup' });
});

test('a failing pack loader at first launch leaves bootstrap available for the next start', async (t) => {
  const { start, file } = await fixture(t);
  await assert.rejects(start({ preset: 'second', presetMode: 'bootstrap' }), /Listing must not run a preset/);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  const sim = await start({ preset: 'empty-local', presetMode: 'bootstrap' });
  assert.equal((await read(sim, 'status')).startupPreset.applied, true);
  await fs.stat(file);
});

test('Dataverse bootstrap after a pack is removed reports unavailable choices and retains the saved rows', async (t) => {
  const { start, file } = await fixture(t);
  const first = await start({ preset: 'first', presetMode: 'bootstrap' });
  const version = first.store.tableRows('x_item')[0].versionnumber;
  assert.ok(version > 0);
  await first.close();
  const checkpoint = await fs.readFile(file, 'utf8');
  await assert.rejects(start({ preset: 'first', presetMode: 'always', packs: [] }), /Unknown preset first/);
  assert.ok((await fs.readFile(file, 'utf8')) === checkpoint, 'A failed switch must preserve the checkpoint');
  const sim = await start({ preset: 'first', presetMode: 'bootstrap', packs: [] });
  const status = await read(sim, 'status');
  assert.equal(status.hasStateFile, true);
  assert.equal(sim.store.tableRows('x_item')[0].versionnumber, version);
  assert.deepEqual(status.startupPreset, { name: 'first', mode: 'bootstrap', applied: false });
  assert.equal(status.lastAppliedPreset, null);
  const missing = status.presets.find((item) => item.id === 'first');
  assert.equal(missing.unavailable, true);
  assert.match(missing.unavailableReason, /pack/i);
  assert.equal(sim.store.tableRows('x_item')[0].x_name, row.x_name);
});

test('always replaces a journaled preset and bootstrap subsequently keeps the chosen rows', async (t) => {
  const { start } = await fixture(t);
  const persistence = { journalThresholdBytes: 0 };
  const first = await start({ preset: 'first', persistence });
  assert.equal(first.store.tableRows('x_item').length, 1);
  await first.close();
  const empty = await start({ preset: 'empty-local', presetMode: 'always', persistence });
  assert.equal(empty.store.storage.journal, true);
  assert.equal(empty.store.tableRows('x_item').length, 0);
  assert.deepEqual((await read(empty, 'status')).lastAppliedPreset, { id: 'empty-local', via: 'startup' });
  await empty.close();
  const kept = await start({ preset: 'first', presetMode: 'bootstrap', persistence });
  assert.equal(kept.store.tableRows('x_item').length, 0);
  assert.equal((await read(kept, 'status')).lastAppliedPreset, null);
});

async function dryRunOverCheckpoint(t, options) {
  const { start, file } = await fixture(t);
  const saved = await start({ preset: 'empty-local' });
  await saved.close();
  const checkpoint = await fs.readFile(file, 'utf8');
  const sim = await start({ ...options, preset: 'first', presetMode: 'bootstrap' });
  const status = await read(sim, 'status');
  assert.deepEqual(status.startupPreset, { name: 'first', mode: 'bootstrap', applied: true });
  assert.deepEqual(status.lastAppliedPreset, { id: 'first', via: 'startup' });
  assert.equal(status.hasStateFile, false);
  assert.equal(status.stateFile, null);
  assert.equal(status.simulation.recordPersistence, 'memory');
  assert.equal(status.bootstrap.timings.stateRestore.existed, false);
  assert.equal(sim.store.tableRows('x_item')[0].x_name, row.x_name);
  await sim.store.update('x_item', row.x_itemid, { x_name: 'Only in memory' }, { admin: true });
  await sim.close();
  assert.ok((await fs.readFile(file, 'utf8')) === checkpoint, 'Dry run must leave the checkpoint intact');
}

test('standalone dry-run bootstrap ignores existing local state', async (t) => {
  await dryRunOverCheckpoint(t, { simulation: { level: 'dry-run' } });
});

test('project dry-run bootstrap also ignores local state when no runtime override is passed', async (t) => {
  await dryRunOverCheckpoint(t, { project: { simulation: { level: 'dry-run' } } });
});

test('standalone startup keeps DATA-owned rows while reporting the applied preset', async (t) => {
  const { start, root } = await fixture(t);
  const data = path.join(root, 'data.json'),
    source = path.join(root, 'pack.mjs');
  const value = JSON.stringify({ items: [{ ...row, x_name: 'From file' }], sibling: 'intact' });
  await fs.writeFile(data, value);
  await fs.writeFile(
    source,
    `export default {
    id:'example-file', name:'Fixture', description:'Invented', matches:()=>true,
    presets:()=>({seed:{name:'Seed', description:'File sample', load:()=>({tables:{x_item:[${JSON.stringify(row)}]}})}}),
    dataFiles:[{file:'data.json',tables:{x_item:{path:['items'],idColumn:'x_itemid'}}}],
  };`,
  );
  const options = { simulation: { level: 'simulation' }, packs: [source], presetMode: 'bootstrap' };
  await assert.rejects(start({ ...options, preset: 'gone' }), /Unknown preset gone/);
  assert.equal(await fs.readFile(data, 'utf8'), value);
  const sim = await start({ ...options, preset: 'seed' });
  const status = await read(sim, 'status');
  assert.equal(status.simulation.recordPersistence, 'pack-data-files');
  assert.equal(sim.store.tableRows('x_item')[0].x_name, 'From file');
  const version = sim.store.tableRows('x_item')[0].versionnumber;
  assert.ok(version > 0);
  await sim.close();
  const restarted = await start({ ...options, preset: 'seed' });
  assert.equal(restarted.store.tableRows('x_item')[0].versionnumber, version);
  await restarted.close();
  assert.equal(await fs.readFile(data, 'utf8'), value);
  assert.deepEqual(status.lastAppliedPreset, { id: 'seed', via: 'startup' });
  await fs.writeFile(data, value.replace('From file', 'Edited externally'));
  const edited = await start({ ...options, preset: 'seed' });
  assert.ok(edited.store.tableRows('x_item')[0].versionnumber > version);
});
