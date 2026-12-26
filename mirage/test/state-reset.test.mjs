// @test-kind contract: Paqvilo's own reset (docs/state-storage.md): what POST /_sim/api/reset keeps in memory, writes and leaves behind
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createSimulator } from '../server.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { generatedProject, settled } from './support/generated-project.mjs';

const CHILD = fileURLToPath(new URL('./support/reset-heap-child.mjs', import.meta.url));
const SOLUTION_CHILD = fileURLToPath(new URL('./support/reset-solution-child.mjs', import.meta.url));

const resetOf = (runtime) =>
  fetch(`${runtime.url}/_sim/api/reset`, { method: 'POST', headers: { 'x-sim-csrf': runtime.csrf } });

async function portalFolder(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-reset-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const portal = path.join(root, 'portal');
  await fs.mkdir(portal);
  await fs.writeFile(
    path.join(portal, 'website.yml'),
    'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
  );
  return { portal, stateFile: path.join(root, 'state.json') };
}

const seeded = () => ({
  mappings: {
    x_item: {
      logicalName: 'x_item',
      entitySet: 'x_items',
      idColumn: 'x_itemid',
      fields: { x_itemid: { dataverseType: 'uniqueidentifier' }, x_name: { dataverseType: 'nvarchar' } },
    },
  },
  tables: { x_item: [{ x_itemid: '00000000-0000-4000-8000-000000000001', x_name: 'Seeded' }] },
});

test('a reset of a large state fits the heap the runtime starts in', async (t) => {
  const { portal, stateFile } = await portalFolder(t);
  // The start needs up to 380 MB; a reset that makes and copies whole states needs over 540 MB.
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--max-old-space-size=460',
    CHILD,
    portal,
    stateFile,
  ]);
  assert.deepEqual(JSON.parse(stdout), { rows: 4000, status: 200 });
});

test('a reset with a large Solution fits twice the heap the runtime holds', async (t) => {
  const { portal, stateFile } = await portalFolder(t);
  const heapMb = 150;
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--expose-gc',
    `--max-old-space-size=${heapMb}`,
    SOLUTION_CHILD,
    portal,
    stateFile,
  ]);
  const { status, steadyMb } = JSON.parse(stdout);
  assert.equal(status, 200);
  assert.ok(heapMb < steadyMb * 2, `${steadyMb} MB held before the reset`);
});

test('a reset makes no preset body', async (t) => {
  const { portal, stateFile } = await portalFolder(t);
  const made = [];
  const preset = (id) => ({
    name: id,
    description: id,
    load: () => {
      made.push(id);
      return seeded();
    },
  });
  const pack = {
    id: 'contoso-presets',
    name: 'Contoso presets',
    description: 'Invented presets',
    matches: () => true,
    presets: () => ({ first: preset('first'), second: preset('second'), third: preset('third') }),
  };
  const runtime = await createSimulator({ sourceDir: portal, stateFile, packs: [pack], port: 0, watch: false });
  ownedFixture(t).add(() => runtime.close());
  made.length = 0;
  assert.equal((await resetOf(runtime)).status, 200);
  assert.deepEqual(made, []);
  const { presets } = runtime.store.state;
  for (const id of ['first', 'second', 'third']) assert.equal(presets[id].name, id);
});

test('a reset returns the seeded rows, copies the seed and lets later writes commit', async (t) => {
  const { portal, stateFile } = await portalFolder(t);
  const initial = { version: 1, ...seeded(), settings: {}, simulator: { mode: 'local', identity: { roles: [] } } };
  const runtime = await createSimulator({ sourceDir: portal, stateFile, initial, port: 0, watch: false });
  ownedFixture(t).add(() => runtime.close());
  const { store } = runtime;
  const change = (name) =>
    store.transact(
      () => {
        store.state.tables.x_item[0].x_name = name;
        store.insertRow('x_item', store.tableRows('x_item'), {
          x_itemid: '00000000-0000-4000-8000-000000000002',
          x_name: 'Added',
        });
      },
      { tracked: true },
    );
  const names = (state) => state.tables.x_item.map((row) => row.x_name);
  // The second round finds the seed as it was: the first reset handed out a copy.
  for (const name of ['Changed', 'Changed again']) {
    await change(name);
    assert.equal((await resetOf(runtime)).status, 200);
    assert.deepEqual(names(store.state), ['Seeded']);
    assert.deepEqual(names(await readStateFile(stateFile)), ['Seeded']);
  }
  await change('After the reset');
  await settled(runtime);
  assert.deepEqual(names(await readStateFile(stateFile)), ['After the reset', 'Added']);
});

test('a reset with a Dataverse API holds the Solution and security rows a new start makes', async (t) => {
  const project = await generatedProject(t, { workflows: 6 });
  const runtime = await project.startPortal();
  const { store } = runtime;
  // A component row gets a new id each time it is written.
  const keys = {
    workflow: 'workflowid',
    solution: 'solutionid',
    publisher: 'publisherid',
    solutioncomponent: 'objectid',
    systemform: 'formid',
    systemuser: 'systemuserid',
    calendar: 'calendarid',
    calendarrule: 'calendarruleid',
    role: 'roleid',
    sdkmessage: 'sdkmessageid',
  };
  const rows = (state) =>
    Object.fromEntries(Object.entries(keys).map(([table, id]) => [table, state.tables[table].map((row) => row[id])]));
  const started = rows(store.state);
  for (const [table, ids] of Object.entries(started)) assert.ok(ids.length, table);
  await store.transact(() => {
    for (const table of ['workflow', 'solution', 'calendarrule']) store.state.tables[table].length = 0;
  });
  assert.equal((await resetOf(runtime)).status, 200);
  assert.deepEqual(rows(store.state), started);
  await settled(runtime);
  assert.deepEqual(rows(await readStateFile(project.stateFile)), started);
});

test('a reset with a Dataverse API is one save, and one that fails leaves the state as it was', async (t) => {
  const project = await generatedProject(t);
  const runtime = await project.startPortal();
  const { store } = runtime;
  const add = () =>
    store.transact(
      () =>
        store.insertRow('x_item1', store.tableRows('x_item1'), {
          x_item1id: '00000000-0000-4000-8000-000000000001',
          x_name: 'Added',
        }),
      { tracked: true },
    );
  await add();
  const saves = [],
    observed = store.onSave;
  store.onSave = (save) => {
    saves.push(save.mode);
    observed?.(save);
  };
  const before = structuredClone(await readStateFile(project.stateFile));
  // The security rows are seeded last, after the replacement and the tables of every extension.
  const { tableRows } = store;
  store.tableRows = function (table, ...rest) {
    if (table === 'organization' && this.state.tables.workflow?.length && !this.tableRowsRefused) {
      this.tableRowsRefused = true;
      throw new Error('Invented seeding failure');
    }
    return tableRows.call(this, table, ...rest);
  };
  assert.equal((await resetOf(runtime)).status, 500);
  assert.equal(store.tableRowsRefused, true);
  delete store.tableRows;
  assert.deepEqual(saves, []);
  assert.equal(store.state.tables.x_item1.length, 1);
  assert.deepEqual(await readStateFile(project.stateFile), before);

  assert.equal((await resetOf(runtime)).status, 200);
  assert.deepEqual(saves, ['checkpoint']);
  assert.deepEqual(store.state.tables.x_item1 ?? [], []);
  assert.ok(store.state.tables.systemuser.some((row) => row.fullname === 'SYSTEM'));
  await add();
  await settled(runtime);
  const file = await readStateFile(project.stateFile);
  assert.equal(file.tables.x_item1.length, 1);
  assert.ok(file.tables.role.length > 0);
});
