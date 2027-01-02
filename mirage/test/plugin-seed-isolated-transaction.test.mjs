// @test-kind contract: Paqvilo's own transaction design (DataStore#transact `isolated`, state-tracking.mjs): the seed of the message, filter and step rows writes the working copy of its transaction, so a commit publishes every change and a failure leaves the committed state as it was
// The seed of the plug-in registration tables (sdkmessage, sdkmessagefilter, sdkmessageprocessingstep) runs at every
// start and after every table change, inside the transaction of its caller. A transaction that keeps its changes private
// works on copies of the tables it takes: a row removed from, or changed in, the committed table instead would be lost
// by a commit and kept by a failure. Invented tables and an invented step on a store without a file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { resyncMessageFilters } from '../lib/dataverse-plugin-registration.mjs';
import '../lib/provider-modules.mjs';

const ORG = '11111111-1111-4111-8111-111111111111';

const mapping = (name) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'new_name',
  fields: { new_name: { dataverseType: 'nvarchar' } },
});
const filtersOf = (rows, table) => rows.filter((row) => row.primaryobjecttypecode === table).length;
const exact = (state) => JSON.stringify(state);

// A store whose registration tables are seeded for two tables, as a start leaves them.
async function seededStore() {
  const store = new DataStore({
    state: {
      mappings: { new_kept: mapping('new_kept'), new_gone: mapping('new_gone') },
      tables: { new_kept: [], new_gone: [] },
    },
  });
  const api = { store, settings: { organizationId: ORG } };
  await store.transact(() => resyncMessageFilters(api));
  return { store, api };
}

// Drops the table as a metadata delete drops it, then derives the filters again.
function dropTable({ store, api }) {
  delete store.state.mappings.new_gone;
  delete store.state.tables.new_gone;
  resyncMessageFilters(api);
}

test('an isolated transaction that drops a table and commits leaves no filter of that table', async () => {
  const fixture = await seededStore(),
    { store } = fixture;
  const committed = store.state.tables.sdkmessagefilter,
    seeded = filtersOf(committed, 'new_gone');
  assert.ok(seeded > 0, 'the table has filters before it is dropped');
  let whileRunning, inside;
  await store.transact(
    () => {
      dropTable(fixture);
      whileRunning = filtersOf(committed, 'new_gone');
      inside = filtersOf(store.state.tables.sdkmessagefilter, 'new_gone');
    },
    { isolated: true },
  );
  assert.equal(whileRunning, seeded, 'the committed table keeps its rows until the transaction commits');
  assert.equal(inside, 0, 'the transaction reads its own removal');
  assert.equal(filtersOf(store.state.tables.sdkmessagefilter, 'new_gone'), 0);
  assert.equal(filtersOf(store.state.tables.sdkmessagefilter, 'new_kept'), seeded);
});

test('an isolated transaction that drops a table and fails leaves the committed state as it was', async () => {
  const fixture = await seededStore(),
    { store } = fixture;
  const committed = store.state.tables.sdkmessagefilter,
    seeded = filtersOf(committed, 'new_gone'),
    began = exact(store.state);
  let whileRunning;
  await assert.rejects(
    store.transact(
      () => {
        dropTable(fixture);
        whileRunning = filtersOf(committed, 'new_gone');
        throw new Error('refused');
      },
      { isolated: true },
    ),
    /refused/,
  );
  assert.equal(whileRunning, seeded, 'the committed table keeps its rows while the transaction runs');
  assert.equal(exact(store.state), began);
  assert.equal(filtersOf(store.state.tables.sdkmessagefilter, 'new_gone'), seeded);
  assert.ok(store.state.mappings.new_gone, 'the table is back');
});

// A start of the Dataverse API on `state`, with every extension: the start seeds the registration tables.
async function started(t, state, { init = true } = {}) {
  const store = new DataStore({ state });
  if (init) await store.init();
  const server = await startDataverseApi({
    store,
    extensions: EXTENSIONS,
    log: () => {},
    settings: dataverseSettings({ enabled: true }),
  });
  t.after(() => server.close());
  return store;
}

for (const init of [true, false])
  test(`a start after the source dropped a table leaves no filter of it (store initialised ${init ? 'before' : 'by'} the start)`, async (t) => {
    const first = await started(t, { mappings: { new_gadget: mapping('new_gadget') }, tables: { new_gadget: [] } });
    assert.ok(filtersOf(first.tableRows('sdkmessagefilter'), 'new_gadget') > 0, 'the first start seeds the filters');
    const saved = JSON.parse(exact(first.state));
    delete saved.mappings.new_gadget;
    delete saved.tables.new_gadget;
    const next = await started(t, saved, { init });
    assert.equal(filtersOf(next.tableRows('sdkmessagefilter'), 'new_gadget'), 0);
  });
