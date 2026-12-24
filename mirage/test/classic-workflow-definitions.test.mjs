// @test-kind observation: hosted jobs that wait while their definition is edited, deactivated or deleted (two captures, 11 cases): the job always ends with the steps its run started with; the restarts, the shared copy and the resumed failed step are Mirage's own
// Jobs of background classic workflows against the definition that started them. Schemas, names and ids are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import {
  note,
  pluginStep,
  postpone,
  startChild,
  stopCanceled,
  waitForCount,
  workflow,
  workflowId,
  workflowOrganization,
} from './support/workflow-organization.mjs';

const START = Date.parse('2026-03-02T09:00:00.000Z');
async function ownedDirectory(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-workflow-definitions-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(dir));
  return dir;
}
const states = (jobs) => jobs.map((job) => [job.statecode, job.statuscode]);
const definitionOf = (store, n) => store.tableRows('workflow').find((row) => row.workflowid === workflowId(n));
// The published edit: another definition text in the same workflow row, with a step before the one that waits.
const publish = (store, n, steps, columns = {}) =>
  Object.assign(definitionOf(store, n), { xaml: workflow(n, steps).xaml, ...columns });

// A step that fails while the primary row's x_state is unset: it has no value to compare as a number.
const failing = note('unused').replaceAll('x_note', 'x_missing');
const stopSucceeded = stopCanceled.replace('OperationStatus.Canceled', 'OperationStatus.Succeeded');

test('a run that waits for a column continues in the definition it started with', async (t) => {
  const { store, create, send, settle, notes, jobs } = await workflowOrganization(t, {
    workflows: [workflow(1, note('A') + waitForCount(5, note('B')) + note('C'), { triggeroncreate: true })],
  });
  const id = await create({ x_name: 'first', x_count: 0 });
  await settle();
  assert.deepEqual([notes(), states(jobs(1))], [['A'], [[1, 10]]]);
  publish(store, 1, note('new') + note('A') + waitForCount(5, note('edited B')) + note('edited C'));
  await send('PATCH', `/x_widgets(${id})`, { x_count: 5 });
  await settle();
  assert.deepEqual([notes(), states(jobs(1))], [['A', 'B', 'C'], [[3, 30]]]);
  // A row created after the edit runs the edited definition.
  await create({ x_name: 'second', x_count: 9 });
  await settle();
  assert.deepEqual(notes().slice(3), ['new', 'A', 'edited B', 'edited C']);
});

test('a run that waits twice, an on-demand run and a time wait keep their definition over a restart', async (t) => {
  const clock = fixedClock(START);
  const workflows = [
    workflow(1, waitForCount(5, note('five')) + waitForCount(7, note('seven')), { triggeroncreate: true }),
    workflow(2, postpone('2026-03-02T09:05:00Z') + note('late'), { ondemand: true }),
  ];
  const first = await workflowOrganization(t, { workflows, clock });
  const id = await first.create({ x_name: 'row', x_count: 0 });
  await first.send('POST', `/workflows(${workflowId(2)})/Microsoft.Dynamics.CRM.ExecuteWorkflow`, { EntityId: id });
  await first.settle();
  assert.deepEqual([states(first.jobs(1)), states(first.jobs(2))], [[[1, 10]], [[1, 10]]]);
  publish(first.store, 1, note('new'));
  publish(first.store, 2, note('new'));
  await first.send('PATCH', `/x_widgets(${id})`, { x_count: 5 });
  await first.settle();
  assert.deepEqual([first.notes(), states(first.jobs(1))], [['five'], [[1, 10]]]);

  const edited = [workflow(1, note('new'), { triggeroncreate: true }), workflow(2, note('new'), { ondemand: true })];
  const second = await workflowOrganization(t, { workflows: edited, clock, state: first.store.snapshot() });
  clock.advance(6 * 60_000);
  await second.send('PATCH', `/x_widgets(${id})`, { x_count: 7 });
  await second.settle();
  assert.deepEqual(second.notes().sort(), ['five', 'late', 'seven']);
  assert.deepEqual([states(second.jobs(1)), states(second.jobs(2))], [[[3, 30]], [[3, 30]]]);
});

test('a resumed failed step runs again in the definition that failed', async (t) => {
  const { store, create, request, settle, notes, jobs } = await workflowOrganization(t, {
    workflows: [workflow(1, note('A') + failing + note('C'), { triggeroncreate: true })],
  });
  await create({ x_name: 'row' });
  await settle();
  const [job] = jobs(1);
  assert.deepEqual([notes(), states([job])], [['A'], [[1, 10]]]);
  publish(store, 1, note('new') + note('newer') + note('newest'));
  const resumed = await request('PATCH', `/asyncoperations(${job.asyncoperationid})`, { statecode: 0, statuscode: 0 });
  assert.equal(resumed.status, 204, JSON.stringify(resumed.json));
  await settle();
  assert.deepEqual([notes(), states(jobs(1))], [['A'], [[1, 10]]]);
});

// The definition texts the state keeps for suspended jobs.
const kept = (store) => Object.values(store.state.dataverse?.workflowDefinitions ?? {}).map((item) => item.xaml);

test('many jobs that wait on one definition share one copy of it, which goes with the last of them', async (t) => {
  const { store, create, send, settle, notes, jobs } = await workflowOrganization(t, {
    workflows: [workflow(1, waitForCount(5, note('old')), { triggeroncreate: true })],
  });
  const old = definitionOf(store, 1).xaml;
  const ids = [];
  for (let n = 0; n < 5; n += 1) ids.push(await create({ x_name: `row ${n}` }));
  await settle();
  assert.equal(jobs(1).length, 5);
  assert.deepEqual(kept(store), [old]);
  assert.ok(jobs(1).every((job) => !job.data.includes('<Activity')));

  publish(store, 1, waitForCount(5, note('new')));
  const edited = definitionOf(store, 1).xaml;
  ids.push(await create({ x_name: 'after the edit' }));
  await settle();
  assert.deepEqual(kept(store), [old, edited]);

  // A canceled job keeps its row and no longer holds the text.
  const [canceled] = jobs(1);
  await send('PATCH', `/asyncoperations(${canceled.asyncoperationid})`, { statecode: 3, statuscode: 32 });
  for (const id of ids.slice(1, 5)) await send('PATCH', `/x_widgets(${id})`, { x_count: 5 });
  await settle();
  assert.deepEqual([notes(), kept(store)], [Array(4).fill('old'), [edited]]);
  await send('PATCH', `/x_widgets(${ids[5]})`, { x_count: 5 });
  await settle();
  assert.deepEqual([notes().at(-1), kept(store)], ['new', []]);
  assert.deepEqual(states(jobs(1)), [[3, 32], ...Array(5).fill([3, 30])]);
});

test('a waiting job survives a restart from the state file with the definition it started with', async (t) => {
  const file = path.join(await ownedDirectory(t), 'state.json');
  const steps = waitForCount(5, note('old'));
  const first = await workflowOrganization(t, { file, workflows: [workflow(1, steps, { triggeroncreate: true })] });
  const id = await first.create({ x_name: 'row', x_count: 0 });
  await first.settle();
  await first.close();
  const second = await workflowOrganization(t, {
    file,
    workflows: [workflow(1, note('new') + steps, { triggeroncreate: true })],
  });
  await second.send('PATCH', `/x_widgets(${id})`, { x_count: 5 });
  await second.settle();
  assert.deepEqual([second.notes(), states(second.jobs(1)), kept(second.store)], [['old'], [[3, 30]], []]);
});

test('a waiting job continues when its definition was deactivated or made real-time', async (t) => {
  const { store, create, send, settle, notes, jobs } = await workflowOrganization(t, {
    workflows: [1, 2].map((n) => workflow(n, waitForCount(5, note(`old ${n}`)), { triggeroncreate: true })),
  });
  const id = await create({ x_name: 'row', x_count: 0 });
  await settle();
  await send('PATCH', `/workflows(${workflowId(1)})`, { statecode: 0, statuscode: 1 });
  publish(store, 2, note('new'), { mode: 1 });
  await send('PATCH', `/x_widgets(${id})`, { x_count: 5 });
  await settle();
  assert.deepEqual([notes().sort(), states([...jobs(1), ...jobs(2)])], [['old 1', 'old 2'], Array(2).fill([3, 30])]);
});

const deactivated = { statecode: 0, statuscode: 1 },
  activated = { statecode: 1, statuscode: 2 };
const refusal = async (answer) => {
  const { status, json } = await answer;
  return [status, json.error.code, json.error.message];
};

test('an active definition is neither deleted nor edited, and a job of a deleted one ends with its steps', async (t) => {
  const { store, create, request, send, settle, notes, jobs } = await workflowOrganization(t, {
    workflows: [workflow(1, waitForCount(5, note('old')) + note('after'), { triggeroncreate: true })],
  });
  const id = await create({ x_name: 'row', x_count: 0 });
  await settle();
  const definition = `/workflows(${workflowId(1)})`;
  assert.deepEqual(await refusal(request('DELETE', definition)), [
    400,
    '0x8004500f',
    'Cannot delete an active workflow definition.',
  ]);
  const { xaml } = workflow(1, note('new'));
  assert.deepEqual(await refusal(request('PATCH', definition, { xaml })), [
    400,
    '0x80045002',
    'Cannot update a published workflow definition.',
  ]);
  await send('PATCH', definition, deactivated);
  assert.equal((await request('DELETE', definition)).status, 204);
  await settle();
  assert.equal(definitionOf(store, 1), undefined);
  assert.deepEqual([notes(), states(jobs(1))], [[], [[1, 10]]]);
  await send('PATCH', `/x_widgets(${id})`, { x_count: 5 });
  await settle();
  assert.deepEqual([notes(), states(jobs(1)), kept(store)], [['old', 'after'], [[3, 30]], []]);
});

test('every activation has a record of its own, which outlives the definition and its jobs', async (t) => {
  const { store, create, send, settle, jobs } = await workflowOrganization(t, {
    workflows: [workflow(1, waitForCount(5, note('old')), { triggeroncreate: true })],
  });
  const definition = `/workflows(${workflowId(1)})`;
  const active = async () => (await send('GET', definition))._activeworkflowid_value;
  const records = () =>
    store
      .tableRows('workflow')
      .filter((row) => row.type === 2)
      .map((row) => [row.workflowid, row.statecode, row.statuscode]);
  const id = await create({ x_name: 'row', x_count: 0 });
  await settle();
  const first = await active();
  assert.deepEqual(records(), [[first, 1, 2]]);
  await send('PATCH', definition, deactivated);
  assert.equal(await active(), null);
  assert.deepEqual(records(), [[first, 0, 1]]);
  await send('PATCH', definition, activated);
  const second = await active();
  assert.notEqual(second, first);
  assert.deepEqual(records(), [
    [first, 0, 1],
    [second, 1, 2],
  ]);
  await send('PATCH', definition, deactivated);
  await send('DELETE', definition);
  await send('PATCH', `/x_widgets(${id})`, { x_count: 5 });
  await settle();
  assert.deepEqual(records(), [
    [first, 0, 1],
    [second, 0, 1],
  ]);
  const [{ asyncoperationid }] = jobs(1);
  const job = await send('GET', `/asyncoperations(${asyncoperationid})`);
  assert.deepEqual([job._workflowactivationid_value, job.statuscode], [first, 30]);
  assert.equal((await send('GET', `/workflows(${first})`))._parentworkflowid_value, workflowId(1));
});

// @test-kind contract: a restart seeds the definitions of the Solution again
test('a restart keeps the activation records and their ids', async (t) => {
  const workflows = [workflow(1, note('A'), { triggeroncreate: true })];
  const first = await workflowOrganization(t, { workflows });
  await first.send('PATCH', `/workflows(${workflowId(1)})`, deactivated);
  await first.send('PATCH', `/workflows(${workflowId(1)})`, activated);
  const records = ({ store }) =>
    store
      .tableRows('workflow')
      .filter((row) => row.type === 2)
      .map((row) => `${row.workflowid} ${row.statecode}`)
      .sort();
  const before = records(first);
  assert.equal(before.length, 2);
  const second = await workflowOrganization(t, { workflows, state: first.store.snapshot() });
  assert.deepEqual(records(second), before);
  const definition = await second.send('GET', `/workflows(${workflowId(1)})`);
  assert.ok(before.includes(`${definition._activeworkflowid_value} 1`));

  // The Solution activates a definition again that was deactivated here: a new record, beside the ended ones.
  await second.send('PATCH', `/workflows(${workflowId(1)})`, deactivated);
  const third = await workflowOrganization(t, { workflows, state: second.store.snapshot() });
  const after = records(third);
  const active = (await third.send('GET', `/workflows(${workflowId(1)})`))._activeworkflowid_value;
  assert.equal(new Set(after.map((row) => row.slice(0, 36))).size, after.length, 'every record has its own id');
  assert.deepEqual(
    after.filter((row) => row.endsWith(' 1')),
    active ? [`${active} 1`] : [],
  );
  assert.equal(after.filter((row) => row.endsWith(' 0')).length, 2);
});

// @test-kind observation: hosted designer jobs whose step failed kept the writes of the steps before it
test('a failing step of a background run undoes its own writes only', async (t) => {
  for (const [status, fail] of [
    [
      31,
      (service) => {
        service.create('x_parent', { x_name: 'undone' });
        throw new Error('Invented failure');
      },
    ],
    [10, (service) => service.create('x_unknown', {})],
  ]) {
    const { store, create, settle, notes, jobs } = await workflowOrganization(t, {
      workflows: [workflow(1, note('A') + note('B') + note('C'), { triggeroncreate: true })],
      steps: [pluginStep(1, 'Invented.Fails', 'x_note', { stage: 40 })],
      stepHandlers: {
        'Invented.Fails': ({ target, organizationService }) =>
          target.x_name === 'B' ? fail(organizationService(null)) : undefined,
      },
    });
    await create({ x_name: 'row' });
    await settle();
    assert.deepEqual([notes(), store.tableRows('x_parent').length], [['A'], 0]);
    assert.equal(jobs(1)[0].statuscode, status);
  }
});

// Recorded for the Timeout branch of a wait; an SDK Postpone waits in the same way here.
test('a job whose waiting time is changed runs at that time and waits again for its own', async (t) => {
  const clock = fixedClock(START);
  const due = '2026-03-02T09:05:00.000Z';
  const { create, send, settle, notes, jobs, scheduler } = await workflowOrganization(t, {
    clock,
    workflows: [workflow(1, postpone(due) + note('late'), { triggeroncreate: true })],
  });
  await create({ x_name: 'row' });
  await settle();
  const [before] = jobs(1).map((job) => ({ ...job }));
  assert.deepEqual([states([before]), new Date(before.postponeuntil).toISOString()], [[[1, 10]], due]);
  await send('PATCH', `/workflows(${workflowId(1)})`, deactivated);
  await send('PATCH', `/asyncoperations(${before.asyncoperationid})`, { postponeuntil: '2026-03-02T09:00:45Z' });
  clock.advance(46_000);
  await settle();
  const [again] = jobs(1);
  assert.deepEqual([states([again]), new Date(again.postponeuntil).toISOString(), notes()], [[[1, 10]], due, []]);
  assert.ok(again.startedon > before.startedon);
  assert.deepEqual([again.message ?? null, again.errorcode ?? null], [null, null]);
  clock.advance(5 * 60_000);
  await scheduler.runDue();
  await settle();
  assert.deepEqual([states(jobs(1)), notes()], [[[3, 30]], ['late']]);
});

// @test-kind compatibility: state files of earlier versions: their waiting jobs name no steps
test('a job saved without its steps continues in the current definition, and is canceled once that is deleted', async (t) => {
  const { store, create, send, settle, notes, jobs } = await workflowOrganization(t, {
    workflows: [workflow(1, waitForCount(5, note('B')), { triggeroncreate: true })],
  });
  const ids = [];
  for (const name of ['first', 'second', 'third']) ids.push(await create({ x_name: name }));
  await settle();
  // What a job of an earlier version holds: no definition and no Depth.
  for (const job of jobs(1).slice(0, 2)) {
    const { definition, asyncautodelete, depth, ...payload } = JSON.parse(job.data);
    assert.deepEqual([definition.length, asyncautodelete, depth], [64, false, 1]);
    job.data = JSON.stringify(payload);
  }
  await send('PATCH', `/x_widgets(${ids[0]})`, { x_count: 5 });
  await settle();
  assert.deepEqual([notes(), states(jobs(1))[0]], [['B'], [3, 30]]);
  store.tableRows('workflow').splice(store.tableRows('workflow').indexOf(definitionOf(store, 1)), 1);
  for (const id of ids.slice(1)) await send('PATCH', `/x_widgets(${id})`, { x_count: 5 });
  await settle();
  const [, unnamed, named] = jobs(1);
  assert.deepEqual(
    [unnamed.statuscode, unnamed.message, named.statuscode],
    [32, 'The workflow definition is no longer available.', 30],
  );
  assert.deepEqual([notes(), kept(store)], [['B', 'B'], []]);
});

// @test-kind compatibility+observation: Learn workflow (Process) table reference, AsyncAutodelete; recorded 2026-12-23 in a developer environment, two runs that agree in every outcome and a third where complete: only a succeeded job and its logs are deleted, while a canceled, failed or waiting job stays
test('a succeeded job of a workflow that deletes completed jobs goes with its logs; others stay', async (t) => {
  const autodelete = { asyncautodelete: true, triggeroncreate: true };
  const { store, create, send, settle, notes, jobs } = await workflowOrganization(t, {
    workflows: [
      workflow(1, note('interpreted'), autodelete),
      workflow(2, note('before') + waitForCount(5, note('after')), autodelete),
      workflow(3, null, autodelete),
      workflow(4, null, autodelete),
      workflow(5, note('on demand'), { asyncautodelete: true, ondemand: true }),
      workflow(6, note('kept'), { triggeroncreate: true }),
      workflow(7, failing, autodelete),
      workflow(8, startChild(9), { triggeroncreate: true }),
      workflow(9, note('child'), { asyncautodelete: true, subprocess: true }),
      workflow(10, stopCanceled, autodelete),
      workflow(11, null, autodelete),
      workflow(12, stopSucceeded, autodelete),
    ],
    handlers: new Map([
      [workflowId(3), () => ({ message: 'done' })],
      [
        workflowId(4),
        () => {
          throw new Error('Invented failure');
        },
      ],
    ]),
  });
  const id = await create({ x_name: 'row', x_count: 0 });
  const started = await send('POST', `/workflows(${workflowId(5)})/Microsoft.Dynamics.CRM.ExecuteWorkflow`, {
    EntityId: id,
  });
  assert.match(started.asyncoperationid, /^[0-9a-f-]{36}$/);
  await settle();
  const left = () => Object.fromEntries(Array.from({ length: 12 }, (_, n) => [n + 1, states(jobs(n + 1))]));
  assert.deepEqual(left(), {
    1: [],
    2: [[1, 10]],
    3: [],
    4: [[3, 31]],
    5: [],
    6: [[3, 30]],
    7: [[1, 10]],
    8: [[3, 30]],
    9: [],
    10: [[3, 32]],
    11: [[3, 32]],
    12: [],
  });
  const waiting = jobs(2)[0].asyncoperationid;
  const logged = () => store.tableRows('workflowlog').filter((row) => row.asyncoperationid?.id === waiting).length;
  assert.ok(logged() > 0);
  await send('PATCH', `/x_widgets(${id})`, { x_count: 5 });
  await settle();
  assert.deepEqual([left()[2], logged()], [[], 0]);
  assert.deepEqual(notes().sort(), ['after', 'before', 'child', 'interpreted', 'kept', 'on demand']);
});
