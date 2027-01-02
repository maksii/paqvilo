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
import { installRuleSwitches } from '../lib/rule-switches.mjs';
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
    values: { url: { op: 'concat', args: ['/files/', '$record.x_exportid'] } },
    set: { x_status: 2, x_fileurl: '$values.url' },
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
    ownership: 'UserOwned',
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
    ownership: 'UserOwned',
    fields: { x_name: { type: 'string' } },
  };
  state.tables.x_export = [];
  state.tables.x_log = [];
  state.plugins = structuredClone(RULES);
  return state;
}

async function runtime(t, { file, clock, scheduler, fresh = false, switches }) {
  const store = await new DataStore({ file, clock, state: fresh ? initialState() : undefined }).init();
  installRuleSwitches(store, switches);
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

test('the rows of a delayed rule name the user of the triggering write, also after a restart', async (t) => {
  const file = await stateFile(t);
  const clock = fixedClock();
  const scheduler = createScheduler({ clock, manual: true });
  const first = await runtime(t, { file, clock, scheduler, fresh: true });
  const write = (name) =>
    first.store.transact(() =>
      first.store.recordPipeline.createInternal(
        { identity: ADMIN, portal: true, caller: null, method: 'POST', headers: {} },
        'x_export',
        { x_name: name, x_kind: 'pdf', x_status: 1 },
        { authorized: true },
      ),
    );
  const created = { ...(await write('By a user')) };
  assert.ok(created.createdby.id && created.owninguser.id);
  await first.backend.settle();
  await first.close();

  const secondScheduler = createScheduler({ clock, manual: true });
  const second = await runtime(t, { file, clock, scheduler: secondScheduler });
  await secondScheduler.advance(5000);
  await second.backend.settle();
  const [log] = second.store.tableRows('x_log');
  assert.equal(log.x_name, 'done By a user');
  for (const name of ['createdby', 'modifiedby', 'ownerid', 'owninguser', 'owningbusinessunit'])
    assert.deepEqual(log[name], created[name], name);
  assert.deepEqual([log.statecode, log.statuscode], [0, 1]);
  assert.ok(log.createdon > created.createdon);
  assert.ok(log.versionnumber > created.versionnumber);
});

test('the update of a delayed rule stamps what a direct update by the user of the triggering write stamps', async (t) => {
  const clock = fixedClock();
  const scheduler = createScheduler({ clock, manual: true });
  const { store, backend } = await runtime(t, { file: await stateFile(t), clock, scheduler, fresh: true });
  const USER = { identity: ADMIN, portal: true, caller: null, method: 'POST', headers: {} };
  const [team] = store.tableRows('team');
  const owner = { id: team.teamid, logical_name: 'team' };
  store.state.plugins.find((rule) => rule.after).set.ownerid = { literal: owner };
  const create = (name, kind) =>
    store.transact(() =>
      store.recordPipeline.createInternal(
        USER,
        'x_export',
        { x_name: name, x_kind: kind, x_status: 1 },
        { authorized: true },
      ),
    );
  const delayed = await create('Delayed', 'pdf');
  const direct = await create('Direct', null);
  // Somebody else changes both rows before the delay ends.
  const somebody = { id: '20000000-0000-4000-8000-0000000000b1', logical_name: 'systemuser', name: 'Invented user' };
  for (const { x_exportid: id } of [delayed, direct])
    await store.update('x_export', id, { modifiedby: somebody, modifiedonbehalfby: somebody }, ADMIN);
  await scheduler.advance(5000);
  await backend.settle();
  await store.transact(() =>
    store.recordPipeline.updateInternal(
      USER,
      'x_export',
      direct.x_exportid,
      { x_status: 2, ownerid: owner },
      { authorized: true },
    ),
  );
  const [after, expected] = ['Delayed', 'Direct'].map((name) => exportRow(store, name));
  assert.equal(after.x_status, 2);
  assert.equal(after.modifiedby.id, delayed.createdby.id);
  assert.equal(after.owningteam.id, team.teamid);
  for (const name of [
    'modifiedby',
    'modifiedonbehalfby',
    'owninguser',
    'owningteam',
    'owningbusinessunit',
    'modifiedon',
  ])
    assert.deepEqual(after[name], expected[name], name);
  assert.equal(after.ownerid.id, expected.ownerid.id);
});

test('a delayed rule whose trigger named no user leaves the modifier and still moves the owner columns', async (t) => {
  const clock = fixedClock();
  const scheduler = createScheduler({ clock, manual: true });
  const { store, backend } = await runtime(t, { file: await stateFile(t), clock, scheduler, fresh: true });
  const [team] = store.tableRows('team');
  store.state.plugins.find((rule) => rule.after).set.ownerid = { literal: { id: team.teamid, logical_name: 'team' } };
  await store.create('x_export', { x_name: 'No user', x_kind: 'pdf', x_status: 1 }, ADMIN);
  await scheduler.advance(5000);
  await backend.settle();
  const row = exportRow(store, 'No user');
  assert.deepEqual(
    [row.x_status, row.modifiedby, row.owningteam.id, row.owninguser],
    [2, undefined, team.teamid, null],
  );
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

test('whether a delayed rule applies is decided with the write, by the switch in force then', async (t) => {
  const rule = 'x-export-completes-later';
  for (const { name, flag, atWrite, later, status } of [
    { name: 'stored off, switched on', flag: false, atWrite: true, later: true, status: 2 },
    { name: 'stored off, switched on, the switch gone when due', flag: false, atWrite: true, status: 2 },
    { name: 'stored on, switched off when due', flag: true, later: false, status: 2 },
    { name: 'stored on, switched off', flag: true, atWrite: false, later: true, status: 1 },
    { name: 'stored off, switched on when due', flag: false, later: true, status: 1 },
  ])
    await t.test(name, async (t) => {
      const file = await stateFile(t);
      const clock = fixedClock();
      const switches = (on) => (on === undefined ? undefined : { [rule]: on });
      const open = (scheduler, on, fresh) => runtime(t, { file, clock, scheduler, fresh, switches: switches(on) });
      const first = await open(createScheduler({ clock, manual: true }), atWrite, true);
      await first.store.transact(() => {
        first.store.state.plugins.find(({ id }) => id === rule).enabled = flag;
      });
      await first.store.create('x_export', { x_name: 'Switched', x_kind: 'pdf', x_status: 1 }, ADMIN);
      await first.backend.settle();
      await first.close();
      const scheduler = createScheduler({ clock, manual: true });
      const { store, backend } = await open(scheduler, later);
      assert.equal(ruleJobs(store).length, status === 2 ? 1 : 0);
      await scheduler.advance(5000);
      await backend.settle();
      assert.equal(exportRow(store, 'Switched').x_status, status);
      assert.equal(ruleJobs(store).length, 0);
    });
});

test('a pending delayed rule keeps its decision when its flag or its steps change, and ends without its rule or row', async (t) => {
  const pending = async (t) => {
    const clock = fixedClock();
    const scheduler = createScheduler({ clock, manual: true });
    const run = await runtime(t, { file: await stateFile(t), clock, scheduler, fresh: true });
    const rule = run.store.state.plugins.find(({ after }) => after);
    rule.pluginSteps = ['d5100000-0000-4000-8000-000000000001'];
    let runs = false;
    run.store.pluginStepExecutes = () => runs;
    const row = await run.store.create('x_export', { x_name: 'Pending', x_kind: 'pdf', x_status: 1 }, ADMIN);
    await run.backend.settle();
    assert.equal(ruleJobs(run.store).length, 1);
    const due = async () => {
      await scheduler.advance(5000);
      await run.backend.settle();
      assert.equal(ruleJobs(run.store).length, 0);
      return run.notes
        .filter(({ code }) => code.startsWith('RULE_FOLLOW_UP'))
        .map(({ code, reason }) => [code, reason]);
    };
    return { ...run, row, due, stepsRun: () => (runs = true) };
  };
  const change = (store, edit) => store.transact(() => edit(store.state));
  await t.test('the flag', async (t) => {
    const { store, due } = await pending(t);
    await change(store, (state) => (state.plugins.find(({ after }) => after).enabled = false));
    assert.deepEqual(await due(), [['RULE_FOLLOW_UP_COMPLETED', undefined]]);
  });
  await t.test('the steps', async (t) => {
    const { due, stepsRun } = await pending(t);
    stepsRun();
    assert.deepEqual(await due(), [['RULE_FOLLOW_UP_COMPLETED', undefined]]);
  });
  await t.test('no rule', async (t) => {
    const { store, due } = await pending(t);
    await change(store, (state) => (state.plugins = state.plugins.filter(({ after }) => !after)));
    assert.deepEqual(await due(), [['RULE_FOLLOW_UP_SKIPPED', 'rule']]);
  });
  await t.test('no row', async (t) => {
    const { store, row, due } = await pending(t);
    await store.remove('x_export', row.x_exportid, ADMIN);
    assert.deepEqual(await due(), [['RULE_FOLLOW_UP_SKIPPED', 'row']]);
  });
});
