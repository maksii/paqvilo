// @test-kind contract: Paqvilo's delayed declarative rule (`plugins` rule `after: { delayMs }`), a local model of an external service that writes a row's outcome after the triggering write committed
// The rule's outcome is written by a durable committed job that the store's scheduler starts delayMs later: the Create
// answer and an immediate read show the initial values; a manual scheduler advances it; a restart keeps it; a failing
// job fails alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { sourceOrganizationExtensions } from '../lib/source-organization-extensions.mjs';
import { createScheduler, fixedClock } from '../lib/runtime-clock.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const ADMIN = { admin: true };
const RULES = [
  // The invented external export service: accepted now, Completed (2) with a file URL 5 s later.
  {
    id: 'x-export-completes-later',
    entity: 'x_export',
    operations: ['create'],
    when: 'x_kind ne null',
    after: { delayMs: 5000 },
    set: { x_status: 2, x_fileurl: { op: 'concat', args: ['/files/', '$record.x_exportid'] } },
    secondary: [
      { entity: 'x_log', operation: 'create', set: { x_name: { op: 'concat', args: ['done ', '$record.x_name'] } } },
    ],
  },
  // An inline rule: unchanged, it applies inside the write.
  { id: 'x-export-received', entity: 'x_export', operations: ['create'], set: { x_received: true } },
  // An update rule the delayed write runs through, and one that rejects the write of a 'Rejected' export.
  {
    id: 'x-export-completed-note',
    entity: 'x_export',
    operations: ['update'],
    when: 'x_status eq 2',
    set: { x_note: 'completed' },
    validate: [{ field: 'x_name', assert: "x_name ne 'Rejected'", message: 'Invented rejection' }],
  },
];

function initialState() {
  const state = emptyState();
  state.mappings.x_export = {
    logicalName: 'x_export',
    entitySet: 'x_exports',
    idColumn: 'x_exportid',
    nameColumn: 'x_name',
    fields: {
      x_name: { type: 'string' },
      x_kind: { type: 'string' },
      x_status: { type: 'integer' },
      x_fileurl: { type: 'string' },
      x_note: { type: 'string' },
      x_received: { type: 'boolean' },
    },
  };
  state.mappings.x_log = {
    logicalName: 'x_log',
    entitySet: 'x_logs',
    idColumn: 'x_logid',
    nameColumn: 'x_name',
    fields: { x_name: { type: 'string' } },
  };
  state.tables.x_export = [];
  state.tables.x_log = [];
  state.plugins = structuredClone(RULES);
  return state;
}

async function runtime(t, { file, clock, scheduler, fresh = false }) {
  const store = await new DataStore({ file, clock, state: fresh ? initialState() : undefined }).init();
  const core = await createOrganizationRuntime({
    store,
    scheduler,
    settings: dataverseSettings({ enabled: false }),
    extensions: await sourceOrganizationExtensions(),
  });
  const notes = [];
  const backend = await createOrganizationBackend({ store, scheduler, diagnostic: (note) => notes.push(note) });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await backend.close();
    await core.close();
  };
  ownedFixture(t).add(close);
  return { store, backend, notes, close };
}

async function stateFile(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'rule-followups-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  return path.join(root, 'state.json');
}
const exportRow = (store, name) => store.tableRows('x_export').find((row) => row.x_name === name);
const ruleJobs = (store) => store.tableRows('asyncoperation').filter((row) => /"kind":"rule-after"/.test(row.data));

test('a delayed rule writes its outcome after the triggering Create committed, when the scheduler reaches its delay', async (t) => {
  const clock = fixedClock();
  const scheduler = createScheduler({ clock, manual: true });
  const { store, backend, notes } = await runtime(t, { file: await stateFile(t), clock, scheduler, fresh: true });
  const created = await store.create('x_export', { x_name: 'First', x_kind: 'pdf', x_status: 1 }, ADMIN);
  // The Create answer and an immediate read: the initial status; the inline rule applied.
  assert.equal(created.x_status, 1);
  assert.equal(created.x_received, true);
  await backend.settle();
  await scheduler.runDue();
  await backend.settle();
  assert.equal(exportRow(store, 'First').x_status, 1);
  assert.equal(exportRow(store, 'First').x_fileurl ?? null, null);
  assert.equal(ruleJobs(store).length, 1);
  await scheduler.advance(4999);
  await backend.settle();
  assert.equal(exportRow(store, 'First').x_status, 1);
  await scheduler.advance(1);
  await backend.settle();
  const done = exportRow(store, 'First');
  assert.equal(done.x_status, 2);
  assert.equal(done.x_fileurl, `/files/${done.x_exportid}`);
  // The delayed write is an Update through the record pipeline: the update rule ran on it.
  assert.equal(done.x_note, 'completed');
  assert.deepEqual(
    store.tableRows('x_log').map((row) => row.x_name),
    ['done First'],
  );
  assert.equal(ruleJobs(store).length, 0, 'no native System Job corresponds: the job row is removed');
  assert.ok(notes.some((note) => note.code === 'RULE_FOLLOW_UP_COMPLETED' && note.rule === 'x-export-completes-later'));
  // `when` is evaluated on the committed row: an export without a kind stages nothing.
  await store.create('x_export', { x_name: 'No kind', x_status: 1 }, ADMIN);
  await backend.settle();
  assert.equal(ruleJobs(store).length, 0);
});

test('a write that rolls back stages no delayed job', async (t) => {
  const clock = fixedClock();
  const scheduler = createScheduler({ clock, manual: true });
  const { store, backend } = await runtime(t, { file: await stateFile(t), clock, scheduler, fresh: true });
  await assert.rejects(
    store.transact(async () => {
      // Inside an open transaction a write joins it through the record pipeline (store.create would queue behind it).
      await store.createRecordAsync('x_export', { x_name: 'Rolled back', x_kind: 'pdf', x_status: 1 }, ADMIN);
      throw new Error('Invented rollback');
    }),
    /Invented rollback/,
  );
  await backend.settle();
  assert.equal(ruleJobs(store).length, 0);
  assert.equal(store.tableRows('x_export').length, 0);
});

test('a pending delayed rule survives a restart and runs once', async (t) => {
  const file = await stateFile(t);
  const clock = fixedClock();
  const scheduler = createScheduler({ clock, manual: true });
  const first = await runtime(t, { file, clock, scheduler, fresh: true });
  await first.store.create('x_export', { x_name: 'Restarted', x_kind: 'pdf', x_status: 1 }, ADMIN);
  await first.backend.settle();
  assert.equal(ruleJobs(first.store).length, 1);
  await first.close();

  const secondClock = fixedClock();
  const secondScheduler = createScheduler({ clock: secondClock, manual: true });
  const second = await runtime(t, { file, clock: secondClock, scheduler: secondScheduler });
  await second.backend.settle();
  assert.equal(exportRow(second.store, 'Restarted').x_status, 1);
  await secondScheduler.advance(5000);
  await second.backend.settle();
  assert.equal(exportRow(second.store, 'Restarted').x_status, 2);
  assert.equal(second.store.tableRows('x_log').length, 1);
  await secondScheduler.advance(60000);
  await second.backend.settle();
  assert.equal(second.store.tableRows('x_log').length, 1, 'the job ran once');
});

test('a failing delayed job rolls back only its own writes and fails alone', async (t) => {
  const clock = fixedClock();
  const scheduler = createScheduler({ clock, manual: true });
  const { store, backend, notes } = await runtime(t, { file: await stateFile(t), clock, scheduler, fresh: true });
  await store.create('x_export', { x_name: 'Rejected', x_kind: 'pdf', x_status: 1 }, ADMIN);
  await store.create('x_export', { x_name: 'Accepted', x_kind: 'pdf', x_status: 1 }, ADMIN);
  await backend.settle();
  await scheduler.advance(5000);
  await backend.settle();
  assert.equal(exportRow(store, 'Rejected').x_status, 1);
  assert.equal(exportRow(store, 'Accepted').x_status, 2);
  assert.deepEqual(
    store.tableRows('x_log').map((row) => row.x_name),
    ['done Accepted'],
  );
  assert.equal(ruleJobs(store).length, 0);
  const failed = notes.find((note) => note.code === 'RULE_FOLLOW_UP_FAILED');
  assert.equal(failed.rule, 'x-export-completes-later');
  assert.match(failed.error.message, /Invented rejection/);
});

test('a delayed rule needs an id and a bounded delay, and cannot validate or run on delete', async () => {
  const check = async (rule) => new DataStore({ state: { ...emptyState(), plugins: [rule] } }).init();
  const base = { id: 'x', entity: 'x_export', after: { delayMs: 10 }, set: { x_status: 2 } };
  await assert.rejects(check({ ...base, after: { delayMs: 600001 } }), /delayMs/);
  await assert.rejects(check({ ...base, after: { delayMs: 1.5 } }), /delayMs/);
  await assert.rejects(check({ ...base, id: undefined }), /requires an id/);
  await assert.rejects(check({ ...base, validate: [{ field: 'x_name', required: true }] }), /cannot validate/);
  await assert.rejects(check({ ...base, operations: ['delete'] }), /create or update only/);
});

test('closing on the wall clock leaves a pending delayed rule for the next start instead of waiting for it', async (t) => {
  const file = await stateFile(t);
  const first = await runtime(t, { file, fresh: true });
  await first.store.create('x_export', { x_name: 'Pending', x_kind: 'pdf', x_status: 1 }, ADMIN);
  await first.backend.settle();
  await first.close();
  // The 5 s delay had not passed: the close neither ran the job nor waited for it.
  assert.equal(exportRow(first.store, 'Pending').x_status, 1);
  assert.equal(ruleJobs(first.store).length, 1);
  assert.equal(first.store.tableRows('x_log').length, 0);
});
