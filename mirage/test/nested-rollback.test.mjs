// @test-kind contract: Paqvilo's own transaction design (docs: DataStore#transact): a refused and caught call inside a transaction takes back its own writes only, and every row object a caller holds keeps its record; a plain-object model is the oracle
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { random } from './support/generated-transactions.mjs';

// An ordinary table, one with its own id column, an intersect table, one whose ids repeat across partitions, and one
// whose rows have no id at all.
const TABLES = {
  x_item: 'x_itemid',
  x_call: 'activityid',
  x_item_tag: 'x_item_tagid',
  x_part: 'x_partid',
  x_loose: 'x_looseid',
};
const seedState = () => {
  const state = emptyState();
  for (const [table, idColumn] of Object.entries(TABLES)) {
    state.mappings[table] = { logicalName: table, entitySet: table + 's', idColumn, fields: {} };
    state.tables[table] = [1, 2, 3, 4].map((n) => {
      if (table === 'x_loose') return { v: n };
      if (table === 'x_part') return { [idColumn]: `id-${(n + 1) >> 1}`, partitionid: `p${n % 2}`, v: n };
      return { [idColumn]: `id-${n}`, v: n };
    });
  }
  return state;
};

const KINDS = ['mutate', 'mutate', 'write', 'insert', 'remove', 'remove', 'isolate', 'replace', 'drop', 'allocate'];
function generate(next, depth) {
  return Array.from({ length: 1 + Math.floor(next() * 5) }, () => {
    if (depth < 3 && next() < 0.35)
      return { call: generate(next, depth + 1), refused: next() < 0.6, joined: next() < 0.75 };
    return {
      kind: KINDS[Math.floor(next() * KINDS.length)],
      table: Object.keys(TABLES)[Math.floor(next() * 5)],
      at: next(),
      v: 100 + Math.floor(next() * 1e6),
    };
  });
}

// One change to a state, through the row operations of the store or directly on the model's plain arrays.
function apply(tables, { kind, table, at, v }, store) {
  if (kind === 'isolate') return store?.isolatePluginTransaction();
  if (kind === 'allocate') {
    // A table that the transaction creates.
    const rows = (tables.x_new ??= []),
      row = { x_newid: `new-${v}`, v };
    return store ? store.insertRow('x_new', rows, row) : rows.push(row);
  }
  const rows = tables[table];
  if (!rows) return;
  // A write of whole tables is what code does that may write anything: it takes a full rollback point first.
  if (kind === 'replace' || kind === 'drop') {
    store?.ensureReadSnapshot();
    if (kind === 'drop') delete tables[table];
    else tables[table] = rows.map((row) => ({ ...row })).reverse();
    return;
  }
  if (kind === 'insert') {
    const idColumn = TABLES[table],
      row =
        table === 'x_loose' ? { v } : { [idColumn]: `id-${v}`, ...(table === 'x_part' && { partitionid: 'p0' }), v },
      index = Math.floor(at * (rows.length + 1));
    return store ? store.insertRowAt(table, rows, index, row) : rows.splice(index, 0, row);
  }
  if (!rows.length) return;
  const index = Math.floor(at * rows.length);
  if (kind === 'mutate') return store ? store.mutateRow(table, rows, index, { v }) : (rows[index].v = v);
  if (kind === 'write') {
    const row = { ...rows[index], v };
    return store ? store.writeRow(table, rows, index, row) : (rows[index] = row);
  }
  return store ? store.removeRow(table, rows, index) : rows.splice(index, 1);
}

// The model: every rollback point is a whole copy. A call that does not join moves its caller's point past itself when
// it commits, or when a call inside it did so (an independent request, as a PreValidation write).
function runOnModel(model, body, frame) {
  for (const item of body) {
    if (!item.call) {
      apply(model.tables, item);
      continue;
    }
    const inner = { point: structuredClone(model.tables), independent: false };
    runOnModel(model, item.call, inner);
    if (item.refused) model.tables = inner.point;
    if (!item.joined && (!item.refused || inner.independent)) {
      frame.point = structuredClone(model.tables);
      frame.independent = true;
    }
  }
}

const refusal = new Error('refused');
const recordOf = (table, row) => `${row[TABLES[table]]} ${row.partitionid}`;

async function runOnStore(store, body, context, identity) {
  for (const item of body) {
    if (!item.call) {
      apply(store.state.tables, item, store);
      continue;
    }
    // What a caller of this call holds: every row, and the position cached for every id.
    const held = [];
    for (const table of Object.keys(TABLES)) {
      const rows = store.state.tables[table] ?? [];
      for (const row of rows) {
        held.push([table, row, recordOf(table, row)]);
        if (row[TABLES[table]]) store.rowIndex(store.state.mappings[table], rows, row[TABLES[table]]);
      }
    }
    try {
      await store.sdkMutationAsync(
        async () => {
          await runOnStore(store, item.call, context, identity);
          if (item.refused) throw refusal;
        },
        { joined: item.joined },
      );
    } catch (error) {
      if (error !== refusal) throw error;
    }
    for (const [table, row, record] of identity ? held : [])
      assert.equal(recordOf(table, row), record, `a held row changed its record, ${context}`);
    for (const [table, idColumn] of Object.entries(TABLES)) {
      const rows = store.state.tables[table] ?? [];
      for (const row of rows)
        if (row[idColumn])
          assert.equal(
            store.rowIndex(store.state.mappings[table], rows, row[idColumn]),
            rows.findIndex((other) => other[idColumn] === row[idColumn]),
            `a stale row index, ${context}`,
          );
    }
  }
}

const plainTables = (store) => JSON.parse(JSON.stringify(store.snapshot().tables));

async function runSeeds(t, { seeds, options, file = false, paged = false }) {
  for (let seed = 1; seed <= seeds; seed++) {
    const next = random(seed * 104729),
      root = file ? await makeTemporaryDirectory(path.join(os.tmpdir(), 'nested-rollback-')) : null,
      target = file ? path.join(root, 'state.json') : undefined,
      store = await new DataStore({
        file: target,
        state: seedState(),
        persistence: { journalThresholdBytes: 0 },
      }).init();
    ownedFixture(t).add(() => store.close());
    if (root) ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
    let expected = plainTables(store);
    for (let round = 0; round < 8; round++) {
      // A paged table keeps its rows in record pages: its row objects are views, so only the data is compared.
      if (paged)
        for (const [table, idColumn] of Object.entries(TABLES)) {
          const rows = store.state.tables[table];
          if (rows && table !== 'x_loose')
            store.state.tables[table] = store.ensureRecordSession().from(rows, { primaryKey: idColumn });
        }
      const body = generate(next, 0),
        fails = next() < 0.25,
        context = `seed ${seed}, round ${round}: ${JSON.stringify({ fails, body })}`,
        model = { tables: structuredClone(expected) },
        outer = { point: structuredClone(expected), independent: false };
      runOnModel(model, body, outer);
      // A transaction that fails keeps only what committed on its own.
      expected = JSON.parse(JSON.stringify(fails ? outer.point : model.tables));
      const run = store.transact(async () => {
        await runOnStore(store, body, context, !paged);
        if (fails) throw refusal;
      }, options);
      if (fails) await assert.rejects(run, refusal, context);
      else await run;
      assert.deepEqual(plainTables(store), expected, context);
    }
    if (!file) continue;
    await store.close();
    const reopened = await new DataStore({ file: target, persistence: { journalThresholdBytes: 0 } }).init();
    ownedFixture(t).add(() => reopened.close());
    assert.deepEqual(plainTables(reopened), expected, `seed ${seed}: the state after a restart`);
  }
}

for (const [name, options] of Object.entries({
  tracked: { tracked: true },
  journaled: { incremental: true },
  'whole-copy': {},
})) {
  test(`refused and caught calls inside a ${name} transaction take back their own writes only`, (t) =>
    runSeeds(t, { seeds: 60, options }));
  test(`what a ${name} transaction left after refused calls is what a restart reads`, (t) =>
    runSeeds(t, { seeds: 6, options, file: true }));
  test(`refused calls inside a ${name} transaction on paged tables take back their own writes only`, (t) =>
    runSeeds(t, { seeds: 8, options, paged: true }));
}

test('a refused call that took a full rollback point and removed an earlier row leaves every row in its place', async () => {
  const store = await new DataStore({ state: seedState() }).init(),
    held = [...store.state.tables.x_item];
  await store.transact(
    async () => {
      await assert.rejects(
        store.sdkMutationAsync(
          async () => {
            store.mutateRow('x_item', store.state.tables.x_item, 2, { v: 30 });
            store.isolatePluginTransaction();
            store.removeRow('x_item', store.state.tables.x_item, 0);
            throw refusal;
          },
          { joined: true },
        ),
        refusal,
      );
      assert.deepEqual(
        held.map((row) => row.x_itemid),
        ['id-1', 'id-2', 'id-3', 'id-4'],
      );
    },
    { tracked: true },
  );
  assert.deepEqual(store.state.tables.x_item, seedState().tables.x_item);
});

// A caught refusal of a row that a step did not find leaves the transaction to commit. The running Delete holds its row.
test('a Delete removes the row it was asked for after a step caught a refused delete of another row', async (t) => {
  const state = seedState();
  state.mappings.x_item.relationships = {
    x_notes: { entity: 'x_note', many: true, from: 'x_itemid', to: 'x_item', cascade: { delete: 'Cascade' } },
  };
  state.mappings.x_note = { logicalName: 'x_note', entitySet: 'x_notes', idColumn: 'x_noteid', fields: {} };
  state.tables.x_note = [{ x_noteid: 'note', x_item: { id: 'id-3', logical_name: 'x_item' } }];
  const store = await new DataStore({ state }).init();
  ownedFixture(t).add(() => store.close());
  // As a plug-in does: Delete of the earlier row is refused once its row is gone (its own step misses a record), and
  // the caller goes on.
  store.setPluginPipeline(({ entity, operation, stage, record }) => {
    if (operation !== 'delete') return;
    if (entity === 'x_note' && stage === 20)
      assert.throws(() => store.sdkMutation(() => store.removeRecord('x_item', 'id-1', { admin: true })), {
        status: 404,
      });
    if (entity === 'x_item' && stage === 40 && record.x_itemid === 'id-1')
      throw Object.assign(new Error('No such record'), { status: 404, code: 'NotFound' });
  });
  await store.remove('x_item', 'id-3', { admin: true });
  assert.deepEqual(
    store.state.tables.x_item.map((row) => row.x_itemid),
    ['id-1', 'id-2', 'id-4'],
  );
  assert.deepEqual(store.state.tables.x_note, []);
});
