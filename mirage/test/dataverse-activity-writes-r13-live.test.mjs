// @test-kind observation: live cov13-writes/1797727726543 (appointment, phone call and letter creates by POST and upsert-create PATCH, their PATCHes, parties and activitypointer reads), on invented rows
// What the platform does with an activity's scheduled window (an end and a start that default to each other, minutes that
// follow the window, an appointment's required window and order), the actual minutes of a closed appointment, the parties
// an activity keeps (those of its party-list columns' participation types), the addresses of the calling user's parties,
// and the table an appointment's missing row names.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000d3';
const SECRET = 'PAQVILO_ACTIVITY_WRITES_R13_TEST_SECRET';
const id = (n) => `30000000-0000-4000-8000-0000000003${String(n).padStart(2, '0')}`;
const WINDOW = 'scheduledstart,scheduledend,scheduleddurationminutes,actualdurationminutes,statecode,statuscode';
const fault = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];

async function start(t) {
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state: emptyState() });
  const send = jsonRequests(client);
  const me = (await send('GET', 'WhoAmI')).json.UserId;
  const user = client.store.state.tables.systemuser.find((row) => row.systemuserid === me);
  user.internalemailaddress = 'invented-user@example.invalid';
  return { ...client, send, me };
}
const windowOf = async (send, set, key) => {
  const row = (await send('GET', `${set}(${key})?$select=${WINDOW}`)).json;
  return [row.scheduledstart, row.scheduledend, row.scheduleddurationminutes, row.actualdurationminutes];
};
const partiesOf = async (send, key) =>
  (
    await send(
      'GET',
      `activityparties?$select=participationtypemask,_partyid_value,addressused&$filter=_activityid_value eq ${key}`,
    )
  ).json.value
    .map((party) => [party.participationtypemask, party.addressused != null])
    .sort((a, b) => a[0] - b[0]);
// A create by POST, or by a PATCH without If-Match (an upsert that creates).
const create = (send, set, key, body, upsert) =>
  upsert ? send('PATCH', `${set}(${key})`, body) : send('POST', set, { activityid: key, ...body });

test('an activity created with one end of its window gets the other, and minutes of the window only', async (t) => {
  const { send } = await start(t);
  for (const [n, upsert] of [
    [0, false],
    [1, true],
  ]) {
    // writes.r13-appointment-create-derived-columns.duration (.upsert): start and 45 minutes answer end = start, 0 minutes.
    const body = {
      subject: 'invented appointment',
      scheduledstart: '2027-01-12T09:00:00Z',
      scheduleddurationminutes: 45,
    };
    assert.equal((await create(send, 'appointments', id(n), body, upsert)).status, 204);
    assert.deepEqual(await windowOf(send, 'appointments', id(n)), [
      '2027-01-12T09:00:00Z',
      '2027-01-12T09:00:00Z',
      0,
      null,
    ]);
  }
  // writes.r13-phonecall-create-parties-and-defaults.no-parties: the same for a phone call.
  const call = { subject: 'invented call', scheduledstart: '2027-01-20T09:00:00Z', scheduleddurationminutes: 15 };
  assert.equal((await create(send, 'phonecalls', id(2), call, false)).status, 204);
  assert.deepEqual((await windowOf(send, 'phonecalls', id(2))).slice(1, 3), ['2027-01-20T09:00:00Z', 0]);
  // .all-day: a whole day lasts 1440 minutes.
  const day = { subject: 'invented day', isalldayevent: true, scheduledstart: '2027-01-18T00:00:00Z' };
  assert.equal(
    (await create(send, 'appointments', id(3), { ...day, scheduledend: '2027-01-19T00:00:00Z' }, false)).status,
    204,
  );
  assert.equal((await windowOf(send, 'appointments', id(3)))[2], 1440);
});

test('an appointment without its window or ending before it starts is refused and not written', async (t) => {
  const { send } = await start(t);
  const cases = [
    [{}, ['0x80040275', 'An appointment must have scheduled start and scheduled end set.']],
    [
      { scheduledstart: '2027-01-13T10:00:00Z', scheduledend: '2027-01-13T09:00:00Z' },
      ['0x80040203', 'scheduled start must be less than or equal to scheduled end'],
    ],
  ];
  for (const [n, [window, [code, message]]] of cases.entries())
    for (const upsert of [false, true]) {
      const key = id(10 + n * 2 + Number(upsert));
      // writes.r13-appointment-create-derived-columns.no-times and .end-before-start, each with its .upsert twin.
      const answer = await create(send, 'appointments', key, { subject: 'invented', ...window }, upsert);
      assert.deepEqual(fault(answer), [400, code, message]);
      assert.equal((await send('GET', `appointments(${key})?$select=subject`)).status, 404);
    }
  // A phone call needs no window (writes.r13-phonecall-create-parties-and-defaults: no times, no minutes).
  assert.equal((await create(send, 'phonecalls', id(20), { subject: 'invented call' }, false)).status, 204);
  assert.deepEqual(await windowOf(send, 'phonecalls', id(20)), [null, null, null, null]);
});

test('a PATCH keeps the minutes of the window, and a closed appointment records them as its actual minutes', async (t) => {
  const { send } = await start(t);
  const appointment = {
    subject: 'invented',
    scheduledstart: '2027-01-11T09:00:00Z',
    scheduledend: '2027-01-11T10:30:00Z',
  };
  assert.equal((await create(send, 'appointments', id(30), appointment, false)).status, 204);
  const patch = (set, key, body) => send('PATCH', `${set}(${key})`, body, { 'If-Match': '*' });
  const steps = [
    // writes.r13-appointment-create-derived-columns.patch.end, .patch.duration, .patch.start-and-duration.
    [{ scheduledend: '2027-01-11T11:00:00Z' }, 120],
    [{ scheduleddurationminutes: 20 }, 120],
    [{ scheduledstart: '2027-01-11T08:00:00Z', scheduleddurationminutes: 60 }, 180],
  ];
  for (const [body, minutes] of steps) {
    assert.equal((await patch('appointments', id(30), body)).status, 204);
    assert.equal((await windowOf(send, 'appointments', id(30)))[2], minutes, JSON.stringify(body));
  }
  // .patch.completed: actualdurationminutes 180.
  assert.equal((await patch('appointments', id(30), { statecode: 1, statuscode: 3 })).status, 204);
  assert.deepEqual((await windowOf(send, 'appointments', id(30))).slice(2), [180, 180]);
  // writes.r13-phonecall-create-parties-and-defaults.patch.times, .patch.duration and .patch.completed.
  assert.equal((await create(send, 'phonecalls', id(31), { subject: 'invented call' }, false)).status, 204);
  const times = { scheduledstart: '2027-01-21T09:00:00Z', scheduledend: '2027-01-21T09:20:00Z' };
  assert.equal((await patch('phonecalls', id(31), times)).status, 204);
  assert.equal((await patch('phonecalls', id(31), { scheduleddurationminutes: 5 })).status, 204);
  assert.equal((await patch('phonecalls', id(31), { statecode: 1, statuscode: 2 })).status, 204);
  assert.deepEqual((await windowOf(send, 'phonecalls', id(31))).slice(2), [20, null]);
});

test("an activity keeps the parties of its party-list columns' types; an appointment's user parties carry an address", async (t) => {
  const { send, me } = await start(t);
  const user = `/systemusers(${me})`;
  const window = { scheduledstart: '2027-01-15T09:00:00Z', scheduledend: '2027-01-15T09:30:00Z' };
  for (const [n, upsert] of [
    [40, false],
    [41, true],
  ]) {
    // writes.r13-appointment-create-derived-columns (.upsert): Organizer, Required and Optional attendees and the Owner,
    // the calling user's with its address; .to-party (.upsert): a To party is dropped.
    const parties = [
      { participationtypemask: 7, 'partyid_systemuser@odata.bind': user },
      { participationtypemask: 5, 'partyid_systemuser@odata.bind': user },
      { participationtypemask: 6, addressused: 'attendee@example.invalid' },
      { participationtypemask: 2, addressused: 'to@example.invalid' },
    ];
    const body = { subject: 'invented', ...window, appointment_activity_parties: parties };
    assert.equal((await create(send, 'appointments', id(n), body, upsert)).status, 204);
    assert.deepEqual(await partiesOf(send, id(n)), [
      [5, true],
      [6, true],
      [7, true],
      [9, false],
    ]);
  }
  // .patch.to-party: a replacement keeps no To party either.
  const replaced = { appointment_activity_parties: [{ participationtypemask: 2, addressused: 'to@example.invalid' }] };
  assert.equal((await send('PATCH', `appointments(${id(40)})`, replaced, { 'If-Match': '*' })).status, 204);
  assert.deepEqual(await partiesOf(send, id(40)), [[9, false]]);
  // writes.r13-phonecall-create-parties-and-defaults and .attendee-party: From and To kept, the user's From without an
  // address, a Required attendee dropped; .letter: the same for a letter.
  for (const [n, set] of [
    [42, 'phonecalls'],
    [43, 'letters'],
  ]) {
    const parties = [
      { participationtypemask: 1, 'partyid_systemuser@odata.bind': user },
      { participationtypemask: 2, addressused: 'to@example.invalid' },
      { participationtypemask: 5, addressused: 'attendee@example.invalid' },
    ];
    const navigation = `${set.slice(0, -1)}_activity_parties`;
    assert.equal((await create(send, set, id(n), { subject: 'invented', [navigation]: parties }, false)).status, 204);
    assert.deepEqual(await partiesOf(send, id(n)), [
      [1, false],
      [2, true],
      [9, false],
    ]);
  }
});

test("an appointment's missing row names the appointment, from its own service; a task's delete names ActivityPointer", async (t) => {
  const { send } = await start(t);
  // cleanup.appointments2: the DELETE of an appointment that was never written.
  assert.deepEqual(fault(await send('DELETE', `appointments(${id(50)})`)), [
    404,
    '0x80040217',
    `Entity 'appointment' With Id = ${id(50)} Does Not Exist`,
  ]);
  // writes.r13-appointment-create-derived-columns.no-times.read: raised by the appointment service.
  const read = await send('GET', `appointments(${id(50)})?$select=subject`, undefined, {
    Prefer: 'odata.include-annotations="*"',
  });
  assert.equal(read.status, 404);
  assert.equal(
    read.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionSourceKey'],
    'Plugin/Microsoft.Crm.Common.ObjectModel.AppointmentService',
  );
  // live cov9-writes/1797673579065 cleanup.task0: any other activity's delete names ActivityPointer.
  assert.equal(
    fault(await send('DELETE', `tasks(${id(51)})`))[2],
    `Entity 'ActivityPointer' With Id = ${id(51)} Does Not Exist`,
  );
});

const appointment = async (send, n) => {
  const key = id(n);
  const body = { subject: 'invented', scheduledstart: '2027-01-11T09:00:00Z', scheduledend: '2027-01-11T10:30:00Z' };
  assert.equal((await create(send, 'appointments', key, body, false)).status, 204);
  return {
    key,
    patch: (changes) => send('PATCH', `appointments(${key})`, changes, { 'If-Match': '*' }),
  };
};

// @test-kind observation: live cov14-writes/1797787266172 writes.r14-appointment-window-inverted-start, -end, -pair, clear-start, clear-end and clear-both, including pointer reads
test('an appointment PATCH moves the omitted endpoint when crossed but refuses a reversed pair or a cleared endpoint', async (t) => {
  const { send } = await start(t);
  const early = '2027-01-11T08:30:00Z';
  const late = '2027-01-11T11:00:00Z';
  for (const [n, body, time] of [
    [60, { scheduledstart: late }, late],
    [64, { scheduledend: early }, early],
  ]) {
    const crossed = await appointment(send, n);
    assert.equal((await crossed.patch(body)).status, 204);
    for (const table of ['appointments', 'activitypointers'])
      assert.deepEqual(await windowOf(send, table, crossed.key), [time, time, 0, null]);
  }
  const unchanged = await appointment(send, 61);
  for (const [body, code] of [
    [{ scheduledstart: '2027-01-11T12:00:00Z', scheduledend: late }, '0x80040203'],
    [{ scheduledstart: null }, '0x80040275'],
    [{ scheduledend: null }, '0x80040275'],
    [{ scheduledstart: null, scheduledend: null }, '0x80040275'],
  ]) {
    const answer = await unchanged.patch(body);
    assert.deepEqual([answer.status, answer.json?.error?.code], [400, code]);
    for (const table of ['appointments', 'activitypointers'])
      assert.deepEqual(await windowOf(send, table, unchanged.key), [
        '2027-01-11T09:00:00Z',
        '2027-01-11T10:30:00Z',
        90,
        null,
      ]);
  }
});

// @test-kind observation: live cov14-writes/1797787266172 writes.r14-appointment-state-scheduled and -canceled, with appointment and activitypointer readbacks
test('a scheduled appointment stays open until completion and a canceled appointment records no actual minutes', async (t) => {
  const { send } = await start(t);
  const transition = async (row, statecode, statuscode, minutes) => {
    assert.equal((await row.patch({ statecode, statuscode })).status, 204);
    const endings = [];
    for (const table of ['appointments', 'activitypointers']) {
      const { json } = await send('GET', `${table}(${row.key})?$select=${WINDOW},actualend`);
      assert.deepEqual([json.statecode, json.statuscode, json.actualdurationminutes], [statecode, statuscode, minutes]);
      endings.push(json.actualend);
    }
    assert.equal(endings[0], endings[1]);
    return endings[0];
  };
  const scheduled = await appointment(send, 62);
  assert.equal(await transition(scheduled, 3, 5, null), null);
  assert.ok(await transition(scheduled, 1, 3, 90));
  const canceled = await appointment(send, 63);
  const end = await transition(canceled, 2, 4, null);
  assert.ok(end);
  assert.equal(await transition(canceled, 0, 1, null), end);
});

// @test-kind observation: cov14-window-select/1797787490008 single column reads of appointments and activitypointers
test('appointment endpoints bring the all-day flag and each keyed activitypointer read includes its type', async (t) => {
  const { send } = await start(t);
  const { key } = await appointment(send, 65);
  for (const column of ['subject', 'scheduleddurationminutes', 'scheduledstart', 'scheduledend', 'isalldayevent']) {
    const { json, status } = await send('GET', `appointments(${key})?$select=${column}`);
    assert.equal(status, 200);
    if (['scheduledstart', 'scheduledend', 'isalldayevent'].includes(column)) assert.equal(json.isalldayevent, false);
    else assert.ok(!Object.hasOwn(json, 'isalldayevent'));
  }
  for (const column of ['activityid', 'scheduledstart', 'subject', 'activitytypecode']) {
    const { json, status } = await send('GET', `activitypointers(${key})?$select=${column}`);
    assert.equal(status, 200);
    assert.equal(json.activitytypecode, 'appointment');
    assert.ok(!Object.hasOwn(json, 'isalldayevent'));
  }
});
