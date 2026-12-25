// @test-kind contract: who follows the commits of a store can keep a copy that equals the committed state
import assert from 'node:assert/strict';
import test from 'node:test';
import { DataStore, emptyState } from '../lib/data.mjs';
import { random } from './support/two-listeners.mjs';

const mapping = (name, more = {}) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  fields: { [`${name}id`]: { type: 'guid' }, x_name: { type: 'string' }, partitionid: { type: 'string' } },
  ...more,
});
const admin = { admin: true, dataverse: true };
const idOf = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function followed() {
  const mappings = {
    x_job: mapping('x_job'),
    x_event: mapping('x_event', { tableType: 'Elastic', dataverseMetadata: { TableType: 'Elastic' } }),
  };
  const rows = Array.from({ length: 30 }, (_, n) => ({ x_jobid: idOf(n), x_name: `Job ${n}` }));
  const store = await new DataStore({
    state: { ...emptyState(), mappings, tables: { x_job: rows, x_event: [] } },
  }).init();
  let copy = structuredClone(store.state);
  const told = [];
  const row = (rows, { op, index, row: value }) =>
    op === 'delete' ? rows.splice(index, 1) : rows.splice(index, op === 'set' ? 1 : 0, structuredClone(value));
  const APPLY = {
    rows: ({ table, entries }) => entries.forEach((entry) => apply({ table, ...entry })),
    table: ({ table }) => (copy.tables[table] = []),
    'replace-table': ({ table, rows: all }) => (copy.tables[table] = structuredClone(all)),
    'remove-table': ({ table }) => delete copy.tables[table],
    section: ({ key, value }) => (copy[key] = structuredClone(value)),
    'remove-section': ({ key }) => delete copy[key],
  };
  const apply = (change) =>
    APPLY[change.op] ? APPLY[change.op](change) : row((copy.tables[change.table] ??= []), change);
  const stop = store.followCommits({
    wanted: () => true,
    committed({ changes }) {
      told.push(changes);
      changes.forEach(apply);
    },
  });
  let known = { revision: store.dataRevision(), told: 0 };
  let unnamed = 0;
  const same = (note) => {
    // A commit that nobody was told of has moved the revision: the copy has to be made again.
    if (store.dataRevision() !== known.revision && told.length === known.told) {
      unnamed++;
      copy = structuredClone(store.state);
    }
    known = { revision: store.dataRevision(), told: told.length };
    assert.deepEqual(copy, structuredClone(store.state), note);
    return unnamed;
  };
  return { store, told, same, stop };
}

test('a copy equals the state after commits of every kind', async () => {
  const { store, told, same, stop } = await followed();
  const r = random(9);
  const present = () => r.of(store.state.tables.x_job).x_jobid;
  // What an incremental transaction may do: rows go through the store, sections are compared.
  const journaled = {
    create: (n) => store.createRecord('x_job', { x_jobid: idOf(100 + n), x_name: `New ${n}` }, admin),
    update: (n) => store.updateRecord('x_job', present(), { x_name: `Changed ${n}` }, admin),
    remove: () => {
      const rows = store.state.tables.x_job;
      store.removeRow('x_job', rows, r.below(rows.length));
    },
    section: (n) => (store.state.settings.currencySymbol = String(n)),
  };
  const free = {
    ...journaled,
    replace: (n) => (store.state.tables.x_job[r.below(5)] = { x_jobid: idOf(500 + n), x_name: 'Replaced' }),
    splice: () => store.state.tables.x_job.splice(r.below(10), 1),
    table: (n) => (store.state.tables[`x_more${n % 3}`] = [{ x_name: 'more' }]),
    without: (n) => delete store.state.tables[`x_more${n % 3}`],
  };
  for (let n = 0; n < 150; n++) {
    const incremental = r.next() < 0.5;
    const [name, change] = r.of(Object.entries(incremental ? journaled : free));
    const undone = r.next() < 0.2;
    const run = store.transact(
      () => {
        change(n);
        if (undone) throw new Error('undone');
      },
      { incremental, isolated: r.next() < 0.3 },
    );
    if (undone) await assert.rejects(run, /undone/);
    else await run;
    assert.equal(same(`${n}: ${name}, incremental ${incremental}, undone ${undone}`), 0);
  }
  assert.ok(told.length > 80, String(told.length));
  const before = told.length;
  stop();
  await store.transact(() => journaled.create(900));
  assert.equal(told.length, before);
});

for (const options of [{ isolated: true, cloneResult: false }, { incremental: true }])
  test(`an undone transaction that keeps its elastic rows tells them: ${JSON.stringify(options)}`, async () => {
    const { store, told, same } = await followed();
    await assert.rejects(
      store.transact(() => {
        store.createRecord('x_job', { x_jobid: idOf(700), x_name: 'undone' }, admin);
        store.createRecord('x_event', { x_eventid: idOf(701), partitionid: 'p', x_name: 'kept' }, admin);
        throw new Error('refused');
      }, options),
      /refused/,
    );
    assert.equal(store.state.tables.x_event.length, 1, 'the elastic row is kept');
    assert.equal(store.state.tables.x_job.length, 30);
    same('after the undone transaction');
    assert.equal(told.length, 1);
  });
