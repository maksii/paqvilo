// @test-kind contract: a reset drops the file, audit and export details of the rows it drops, and keeps registrations, users with their pictures and scenarios (mirage/docs/state-storage.md, "Reset a state")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { resetState } from '../api.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { contoso, packStateFixture } from './fixtures/pack-state.mjs';

const USER = 'e0000000-0000-4000-8000-000000000001';
const ROW = 'e0000000-0000-4000-8000-000000000002';
const SEEDED = 'e0000000-0000-4000-8000-000000000003';
// File IDs: of a seeded row, of a row that the reset drops, of an upload without a row, and of a user's picture.
const [KEPT, OLD, UPLOAD, PICTURE] = [1, 2, 3, 4].map((n) => `f0000000-0000-4000-8000-00000000000${n}`);
const details = (entity, recordId) => ({
  entity,
  recordId,
  column: 'x_file',
  kind: 'file',
  name: 'a.txt',
  size: 1,
  data: 'eA==',
});
const initial = {
  mappings: { x_item: { entitySet: 'x_items', idColumn: 'x_itemid', fields: { x_itemid: {}, x_file: {} } } },
  tables: { x_item: [{ x_itemid: SEEDED, x_file: KEPT }] },
  dataverse: { files: { [KEPT]: details('x_item', SEEDED) } },
};

/** A runtime whose state holds details of a row, a user with a picture, a registration and a scenario. */
async function used(t) {
  const fixture = await packStateFixture(t);
  const start = () =>
    fixture.start(contoso(), {
      preset: undefined,
      presetMode: undefined,
      initial: structuredClone(initial),
      dataverse: { enabled: true, tls: false, tds: { enabled: false } },
    });
  const app = await start();
  assert.equal((await app.call('/dataverse/applications', 'POST', { displayName: 'Invented client' })).status, 201);
  const { store } = app;
  await store.transact(() => {
    const { state } = store;
    store.insertRow('x_item', store.tableRows('x_item'), { x_itemid: ROW, x_file: OLD });
    store.insertRow('systemuser', store.tableRows('systemuser'), {
      systemuserid: USER,
      fullname: 'Ann',
      entityimage: PICTURE,
    });
    state.dataverse.files = {
      ...state.dataverse.files,
      [OLD]: details('x_item', ROW),
      [UPLOAD]: details(null, null),
      [PICTURE]: { ...details('systemuser', USER), column: 'entityimage', kind: 'image' },
    };
    state.dataverse.auditDetails = { old: { newValue: { x_name: 'Secret' } } };
    state.dataverse.exportJobs = { old: { data: '<ImportExportXml />' } };
    state.simulator.scenarios = [{ id: 'saved', name: 'Saved' }];
  });
  return { ...fixture, start, app };
}

function assertReset({ dataverse, tables, simulator }) {
  assert.deepEqual(Object.keys(dataverse.files ?? {}).toSorted(), [KEPT, PICTURE]);
  assert.deepEqual([dataverse.auditDetails ?? {}, dataverse.exportJobs ?? {}], [{}, {}]);
  const names = tables.systemuser.map((row) => row.fullname);
  for (const name of ['Ann', 'Invented client']) assert.ok(names.includes(name), name);
  assert.deepEqual(
    simulator.scenarios?.map(({ id }) => id),
    ['saved'],
  );
}

test('a reset of a running runtime drops the details of the rows, also in the stored state', async (t) => {
  const { app, stateFile } = await used(t);
  const before = Object.keys(app.store.state.dataverse).toSorted();
  const answer = await app.call('/reset', 'POST', {});
  assert.equal(answer.status, 200, JSON.stringify(answer.value));
  assertReset(app.store.state);
  const rowDetails = new Set(['files', 'auditDetails', 'exportJobs', 'sharedLinks']);
  const after = Object.keys(app.store.state.dataverse);
  assert.deepEqual(
    before.filter((name) => !rowDetails.has(name) && !after.includes(name)),
    [],
  );
  await app.close();
  assertReset(await readStateFile(stateFile));
});

test('a reset of a closed state leaves the details out of its note, and the next start has none', async (t) => {
  const { app, stateFile, start } = await used(t);
  await app.close();
  await resetState({ stateFile });
  const note = JSON.parse(await fs.readFile(`${stateFile}.reset.json`, 'utf8'));
  assert.deepEqual(Object.keys(note.dataverse.files), [PICTURE]);
  for (const name of ['auditDetails', 'exportJobs']) assert.equal(Object.hasOwn(note.dataverse, name), false, name);
  const again = await start();
  assertReset(again.store.state);
});
