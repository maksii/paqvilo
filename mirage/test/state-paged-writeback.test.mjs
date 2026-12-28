// @test-kind contract: paged record storage across presets and admin routes is Paqvilo's own runtime design
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pagedRecordsOf } from '../lib/record-tables.mjs';
import { StateStorage } from '../lib/state-storage.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

const admin = { admin: true };
const pack = {
  id: 'invented-paged-writeback',
  name: 'Invented paged writeback',
  description: 'Invented',
  matches: () => true,
  presets: () => ({
    pagedItems: {
      name: 'Invented paged items',
      createOwned({ records }) {
        function* rows() {
          for (let i = 0; i < 3000; i++) yield { itemid: 'row-' + i, name: 'Invented ' + i };
        }
        return {
          mappings: {
            item: { idColumn: 'itemid', entitySet: 'items', nameColumn: 'name' },
            note: { idColumn: 'noteid', entitySet: 'notes', nameColumn: 'name' },
          },
          tables: { item: records.table(rows(), { primaryKey: 'itemid' }), note: [] },
        };
      },
    },
    settingsOnly: { name: 'Invented settings only', settings: { permissionMode: 'permissive' } },
  }),
};

// The persisted table stays a record-page reference rather than resident rows.
async function storedItemIsPaged(file) {
  const storage = new StateStorage(file);
  try {
    const state = await storage.load();
    return Boolean(storage.recordReferences && pagedRecordsOf(state.tables.item));
  } finally {
    storage.recordSession?.close();
  }
}

test('settings-only presets keep paged tables on their pages, at runtime and at startup', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'invented-paged-writeback-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: invented\nadx_name: Invented writeback');
  const stateFile = path.join(root, 'state.json');
  const start = (preset) =>
    createSimulator({ sourceDir: root, stateFile, watch: false, packs: [pack], preset, presetMode: 'always' });
  const sim = await start('pagedItems');
  let open = true;
  ownedFixture(t).add(() => open && sim.close());
  assert.ok(pagedRecordsOf(sim.store.state.tables.item), 'The startup preset stores the table on pages.');
  await sim.applyPreset('settingsOnly');
  assert.equal(sim.store.state.settings.permissionMode, 'permissive');
  assert.ok(pagedRecordsOf(sim.store.state.tables.item), 'A settings-only preset must not materialize pages.');
  assert.equal(sim.store.get('items', 'row-2999', admin).name, 'Invented 2999');
  open = false;
  await sim.close();
  assert.ok(await storedItemIsPaged(stateFile));

  const restarted = await start('settingsOnly');
  ownedFixture(t).add(() => restarted.close());
  assert.ok(pagedRecordsOf(restarted.store.state.tables.item), 'The startup preset path keeps pages too.');
  assert.equal(restarted.store.get('items', 'row-0', admin).name, 'Invented 0');
  assert.ok(await storedItemIsPaged(stateFile));
});

test('reference enrichment of one table keeps other paged tables on their pages', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'invented-paged-enrichment-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: invented\nadx_name: Invented enrichment');
  const liveBridge = {
    origin: 'https://reference.example.test',
    connected: true,
    configure() {},
    status() {
      return { connected: this.connected, origin: this.origin };
    },
    async connect() {
      return this.status();
    },
    async close() {},
    async request() {
      throw new Error('No live requests in this test');
    },
    async fetchXml() {
      return { entities: [{ noteid: 'reference-note', name: 'Reference note' }], more_records: false };
    },
  };
  const sim = await createSimulator({
    sourceDir: root,
    stateFile: path.join(root, 'state.json'),
    watch: false,
    packs: [pack],
    preset: 'pagedItems',
    liveBridge,
  });
  ownedFixture(t).add(() => sim.close());
  assert.ok(pagedRecordsOf(sim.store.state.tables.item));
  const response = await fetch(sim.url + '/_sim/api/reference/enrich', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf },
    body: JSON.stringify({
      plan: [{ entity: 'note', fetchXml: '<fetch><entity name="note"><attribute name="name"/></entity></fetch>' }],
    }),
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal(sim.store.get('notes', 'reference-note', admin).name, 'Reference note');
  assert.ok(pagedRecordsOf(sim.store.state.tables.item), 'Enriching another table must not materialize pages.');
});

test('state-returning admin routes stream stored tables and answer summaries without rows', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'invented-paged-response-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: invented\nadx_name: Invented responses');
  const sim = await createSimulator({
    sourceDir: root,
    stateFile: path.join(root, 'state.json'),
    watch: false,
    packs: [pack],
    preset: 'pagedItems',
    presetMode: 'always',
  });
  ownedFixture(t).add(() => sim.close());
  const post = (route) =>
    fetch(sim.url + '/_sim/api' + route, {
      method: 'POST',
      headers: { 'x-sim-csrf': sim.csrf, 'content-type': 'application/json' },
      body: '{}',
    }).then(async (response) => ({ status: response.status, body: await response.json() }));
  const summary = await post('/presets/settingsOnly/apply?summary=1');
  assert.equal(summary.status, 200);
  assert.equal(summary.body.data, undefined, 'A summary carries no table rows');
  assert.equal(summary.body.status.tableCounts.item, 3000);
  assert.equal(summary.body.config.permissionMode, 'permissive');
  const full = await post('/reload?full=1');
  assert.equal(full.status, 200);
  assert.equal(full.body.data.item.length, 3000);
  assert.deepEqual(full.body.data.item[2999], sim.store.state.tables.item[2999]);
  assert.equal(full.body.status.tableCounts.item, 3000);
  assert.ok(pagedRecordsOf(sim.store.state.tables.item), 'Streaming a response leaves the table on its pages');
  const presets = await fetch(sim.url + '/_sim/api/presets').then((response) => response.json());
  assert.ok(presets.some((preset) => preset.id === 'pagedItems'));
});
