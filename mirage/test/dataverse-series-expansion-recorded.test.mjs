// @test-kind observation: recorded 2026-12-23 (two agreeing runs): the instances a series gets when it is created and by CreateInstance, and what a deleted occurrence leaves behind; expansion windows of 3 and 12 months, 15 at once; invented rows, not replay cases
// The clock stands still, and the test decides when the expansion job runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { install as installAsync } from '../lib/dataverse-async.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const DAY = 86400000;
const CRM = 'Microsoft.Dynamics.CRM';
const id = (n) => `93000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (days, time = '10:00') => `${new Date(NOW + days * DAY).toISOString().slice(0, 10)}T${time}:00Z`;
const refusal = ({ status, json }) => [status, json?.error?.code, json?.error?.message];

async function start(t, state = emptyState()) {
  const queued = [];
  const client = await signedInDataverse(t, {
    app: id(50),
    secret: 'PAQVILO_SERIES_EXPANSION_SECRET',
    state,
    clock: () => NOW,
    extensions: EXTENSIONS.map((extension) =>
      extension.name === 'dataverse-async'
        ? { ...extension, install: (api) => installAsync(api, { schedule: (task) => queued.push(task) }) }
        : extension,
    ),
  });
  const send = jsonRequests(client);
  const runJobs = async () => {
    while (queued.length) await queued.shift()();
  };
  const create = async (fields = {}) => {
    const answer = await send(
      'POST',
      'recurringappointmentmasters',
      {
        subject: 'Stand-up',
        recurrencepatterntype: 0,
        interval: 1,
        patternstartdate: at(5, '00:00'),
        patternendtype: 2,
        occurrences: 6,
        starttime: at(5),
        endtime: at(5, '11:00'),
        duration: 60,
        ...fields,
      },
      { prefer: 'return=representation' },
    );
    assert.equal(answer.status, 201, answer.text);
    return answer.json.activityid;
  };
  const instances = async (series) =>
    (
      await send(
        'GET',
        `appointments?$select=scheduledstart,scheduledend,originalstartdate,instancetypecode,subject,seriesid,statecode,statuscode&$filter=seriesid eq ${series}&$orderby=scheduledstart`,
      )
    ).json.value;
  const starts = async (series) => (await instances(series)).map((row) => row.scheduledstart);
  const master = async (series) => (await send('GET', `recurringappointmentmasters(${series})`)).json;
  const expansion = async (series) => [(await instances(series)).length, (await master(series)).expansionstatecode];
  const target = (series, fields = {}) => ({
    '@odata.type': `${CRM}.recurringappointmentmaster`,
    activityid: series,
    ...fields,
  });
  const createInstance = (series, Count) => send('POST', 'CreateInstance', { Target: target(series), Count });
  const createException = (series, OriginalStartDate, IsDeleted, fields = {}) =>
    send('POST', `recurringappointmentmasters/${CRM}.CreateException`, {
      Target: { '@odata.type': `${CRM}.appointment`, seriesid: series, ...fields },
      OriginalStartDate,
      IsDeleted,
    });
  const reschedule = (series, fields) => send('POST', 'Reschedule', { Target: target(series, fields) });
  return {
    ...client,
    send,
    runJobs,
    create,
    instances,
    starts,
    master,
    expansion,
    createInstance,
    createException,
    reschedule,
  };
}
const ENDLESS = { patternendtype: 1, occurrences: undefined };
const mark = (day) =>
  `<deletedexceptionslist><originalstartdate>${day.replace('T', ' ')}</originalstartdate></deletedexceptionslist>`;

test('a new series has its first 15 instances at once and the others by a job', async (t) => {
  const { create, expansion, starts, runJobs } = await start(t);
  const short = await create();
  assert.deepEqual(await expansion(short), [6, 2]);
  assert.deepEqual(
    await starts(short),
    [5, 6, 7, 8, 9, 10].map((n) => at(n)),
  );
  const long = await create({ occurrences: 40 });
  assert.deepEqual(await expansion(long), [15, 0]);
  await runJobs();
  assert.deepEqual(await expansion(long), [40, 2]);
});

test('a series without an end is expanded over the window of the organization', async (t) => {
  const { create, expansion, starts, runJobs } = await start(t);
  const weekly = await create({
    ...ENDLESS,
    recurrencepatterntype: 1,
    daysofweekmask: 1 << new Date(NOW - 200 * DAY).getUTCDay(),
    patternstartdate: at(-200, '00:00'),
    starttime: at(-200),
    endtime: at(-200, '11:00'),
  });
  assert.deepEqual(await expansion(weekly), [15, 0]);
  const first = await starts(weekly);
  assert.equal(first[0], at(-88));
  assert.equal(first.filter((start) => Date.parse(start) < NOW).length, 13);
  await runJobs();
  assert.deepEqual(await expansion(weekly), [66, 1]);
  assert.equal((await starts(weekly)).at(-1), at(367));
});

test('CreateInstance adds the next instances until the window is full', async (t) => {
  const { create, expansion, createInstance, runJobs } = await start(t);
  const series = await create({ ...ENDLESS, recurrencepatterntype: 1, daysofweekmask: 127 });
  for (const [count, total] of [
    [5, 20],
    [15, 35],
  ]) {
    const answer = await createInstance(series, count);
    assert.deepEqual([answer.status, answer.json.SeriesCanBeExpanded], [200, true]);
    assert.equal((await expansion(series))[0], total);
  }
  await runJobs();
  const [full, state] = await expansion(series);
  assert.equal(state, 1);
  const answer = await createInstance(series, 5);
  assert.deepEqual([answer.status, answer.json.SeriesCanBeExpanded], [200, false]);
  assert.deepEqual(await expansion(series), [full, 1]);
});

test('CreateInstance refuses counts, a full, a canceled and an absent series', async (t) => {
  const { create, createInstance, send } = await start(t);
  const series = await create(ENDLESS);
  assert.deepEqual(refusal(await createInstance(series, 0)), [400, '0x80040216', 'An unexpected error occurred.']);
  for (const count of [-1, 16, 100])
    assert.deepEqual(refusal(await createInstance(series, count)), [
      400,
      '0x80040203',
      `CreateInstance expected count between 0 and 15, received ${count}.`,
    ]);
  assert.deepEqual(refusal(await createInstance(await create(), 5)), [
    400,
    '0x8004e10b',
    'Object with invalid ExpansionStateCode passed to RecurringAppointmentMaster.CreateInstance',
  ]);
  await send('PATCH', `recurringappointmentmasters(${series})`, { statecode: 2, statuscode: 4 });
  assert.deepEqual(refusal(await createInstance(series, 5)), [
    405,
    '0x8004023b',
    'Object with invalid StateCode passed to RecurringAppointmentMaster.CreateInstance',
  ]);
  assert.deepEqual(refusal(await createInstance(id(99), 5)), [
    404,
    '0x80040217',
    `Recurring Appointment ${id(99)} not found`,
  ]);
});

test('a deleted instance leaves a mark, and only a series with new times makes it again', async (t) => {
  const { send, create, instances, starts, master, reschedule, createException } = await start(t);
  const all = [5, 6, 7, 8, 9, 10];
  const others = all.filter((n) => n !== 7).map((n) => at(n));
  const series = await create();
  const [, , third] = await instances(series);
  assert.equal((await send('DELETE', `appointments(${third.activityid})`)).status, 204);
  assert.equal((await master(series)).deletedexceptionslist, mark(at(7)));
  const marked = await create();
  const gone = (await instances(marked))[2].activityid;
  const answer = await createException(marked, at(7), true);
  assert.deepEqual([answer.status, answer.json.id], [200, gone]);
  assert.equal((await master(marked)).deletedexceptionslist, mark(at(7)));
  for (const key of [series, marked]) {
    assert.deepEqual(refusal(await createException(key, at(7), true)), [
      400,
      '0x8004e106',
      'Appointment instance is already deleted.',
    ]);
    assert.equal((await reschedule(key, { subject: 'Daily call' })).status, 200);
    assert.deepEqual(await starts(key), others, 'a new subject does not make it again');
    assert.equal((await reschedule(key, { starttime: at(5, '14:00'), endtime: at(5, '15:00') })).status, 200);
    assert.deepEqual(
      await starts(key),
      all.map((n) => at(n, '14:00')),
    );
    assert.equal((await master(key)).deletedexceptionslist, mark(at(7)), 'the mark stays');
  }
});

test('CreateInstance does not bring a deleted instance back', async (t) => {
  const { send, create, instances, starts, createInstance } = await start(t);
  const series = await create(ENDLESS);
  const [, second] = await instances(series);
  await send('DELETE', `appointments(${second.activityid})`);
  assert.equal((await createInstance(series, 2)).status, 200);
  const found = await starts(series);
  assert.equal(found.length, 16);
  assert.ok(!found.includes(at(6)));
});

test('CreateException finds the instance by its original start and stores the columns of the Target', async (t) => {
  const { create, instances, createException } = await start(t);
  const series = await create();
  const [first, second] = await instances(series);
  const moved = { subject: 'Moved', scheduledstart: at(5, '15:00'), scheduledend: at(5, '16:00') };
  const exception = await createException(series, at(5), false, moved);
  assert.deepEqual([exception.status, exception.json.id], [200, first.activityid]);
  assert.equal((await createException(series, at(6), false, { subject: 'Renamed' })).json.id, second.activityid);
  const again = { scheduledstart: at(5, '17:00'), scheduledend: at(5, '18:00') };
  assert.equal((await createException(series, at(5), false, again)).json.id, first.activityid);
  const rows = (await instances(series))
    .slice(0, 2)
    .map((row) => [row.subject, row.scheduledstart, row.scheduledend, row.originalstartdate, row.instancetypecode]);
  assert.deepEqual(rows, [
    ['Moved', at(5, '17:00'), at(5, '18:00'), at(5), 3],
    ['Renamed', at(6), at(6, '11:00'), at(6), 3],
  ]);
  assert.deepEqual(refusal(await createException(series, at(6, '12:00'), false, { subject: 'x' })), [
    500,
    '0x8004e109',
    'Invalid seriesid or original start date.',
  ]);
});

// @test-kind observation: recorded 2026-12-23, two of three runs; the third one answered 404 for a system job and is not modelled
test('Reschedule of a canceled series makes 15 canceled instances at the new times', async (t) => {
  const { send, create, instances, master, reschedule, runJobs } = await start(t);
  const series = await create(ENDLESS);
  const old = (await instances(series)).map((row) => row.activityid);
  const cancel = { statecode: 2, statuscode: 4 };
  assert.equal((await send('PATCH', `recurringappointmentmasters(${series})`, cancel)).status, 204);
  assert.equal((await reschedule(series, { starttime: at(5, '14:00'), endtime: at(5, '15:00') })).status, 200);
  await runJobs();
  const made = await instances(series);
  assert.deepEqual(
    made.map((row) => [row.scheduledstart, row.statecode, row.statuscode]),
    Array.from({ length: 15 }, (_, n) => [at(5 + n, '14:00'), 2, 4]),
  );
  assert.ok(made.every((row) => !old.includes(row.activityid)));
  const { statecode, statuscode } = await master(series);
  assert.deepEqual([statecode, statuscode], [2, 4]);
});

// @test-kind unproven: the recording has no unreadable list and no instance without a start; the delete is not refused for them
test('an instance is deleted when the list of the series or its own start cannot be read', async (t) => {
  const { send, store, create, instances, starts, master, createInstance, createException } = await start(t);
  const xml = (start) => `<originalstartdate>${start}</originalstartdate>`;
  for (const list of ['["not a date"]', '[null, {}]', '["', '{}', 'text', xml('not a date'), xml('')]) {
    const series = await create(ENDLESS);
    assert.equal(
      (await send('PATCH', `recurringappointmentmasters(${series})`, { deletedexceptionslist: list })).status,
      204,
      list,
    );
    const [first, second] = await instances(series);
    assert.equal((await send('DELETE', `appointments(${first.activityid})`)).status, 204, list);
    assert.equal((await master(series)).deletedexceptionslist, mark(at(5)), list);
    assert.equal((await createException(series, at(6), true)).json.id, second.activityid, list);
    assert.equal((await createInstance(series, 1)).status, 200, list);
    assert.ok(!(await starts(series)).includes(at(6)), list);
  }
  const series = await create();
  const [first] = await instances(series);
  await store.transact(() => {
    const row = store.state.tables.appointment.find(({ activityid }) => activityid === first.activityid);
    delete row.scheduledstart;
    delete row.originalstartdate;
  });
  assert.equal((await send('DELETE', `appointments(${first.activityid})`)).status, 204);
  assert.equal((await master(series)).deletedexceptionslist ?? null, null, 'no occurrence is marked');
  assert.equal((await instances(series)).length, 5);
});

// @test-kind unproven: the recording deleted no whole series; the instances follow the cascade of the table's metadata, and the job that was to make more ends quietly
test('a deleted series takes its instances with it, also while its job waits', async (t) => {
  const { send, create, instances, runJobs } = await start(t);
  const series = await create({ occurrences: 40 });
  assert.equal((await instances(series)).length, 15);
  assert.equal((await send('DELETE', `recurringappointmentmasters(${series})`)).status, 204);
  await runJobs();
  assert.deepEqual(await instances(series), []);
});

// @test-kind contract: a restart goes on with a job that had not run, as with every system job
test('a restart makes the instances that were still to come', async (t) => {
  const first = await start(t);
  const series = await first.create({ occurrences: 40 });
  const second = await start(t, structuredClone(first.store.state));
  await second.runJobs();
  assert.deepEqual(await second.expansion(series), [40, 2]);
});
