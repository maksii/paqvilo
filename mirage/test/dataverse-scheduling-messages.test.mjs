// The scheduling messages (Book, Reschedule, Validate, AddRecurrence, CreateInstance, CreateException, DeleteOpenInstances and
// QuerySchedule) over HTTP, on appointments the Web API creates: the parties they read, the Target they take, the caller's
// rights on each row, and the columns of the rows they write. One loopback organization serves every test; each test has its
// own users and days.
// @test-kind contract: Paqvilo's own designed scheduling behaviour over the documented Book, Reschedule and recurrence messages
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { install as installAsync } from '../lib/dataverse-async.mjs';
import { loopbackFetch } from './contract-module-fixture.mjs';
import { execute, int, pair, refValue, str, valueEl } from './support/soap-requests.mjs';

const ADMIN_APP = '77777777-7777-4777-8777-777777777777';
const BASIC_APP = '88888888-8888-4888-8888-888888888888';
const UNKNOWN = '11111111-1111-4111-8111-111111111111';
const APPOINTMENT = 'Microsoft.Dynamics.CRM.appointment';
const SERIES = 'Microsoft.Dynamics.CRM.recurringappointmentmaster';
// The days of the tests lie in the expansion window of this clock: 3 months back and 12 ahead.
const NOW = Date.parse('2026-12-23T12:00:00Z');
const SECRETS = { [ADMIN_APP]: 'PAQVILO_SCHEDULING_ADMIN', [BASIC_APP]: 'PAQVILO_SCHEDULING_BASIC' };

let server;
let store;
let admin;
let basic;

async function client(appId) {
  const token = await loopbackFetch(`${server.origin}/${server.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: appId,
      client_secret: process.env[SECRETS[appId]],
      scope: `${server.origin}/.default`,
    }),
  });
  const { access_token: bearer } = await token.json();
  // Sends a request, checks its status and answers its body.
  const send = async (
    method,
    path,
    body,
    status = method === 'POST' && !/^\/(?:[A-Z]|.*\/Microsoft)/.test(path) ? 201 : 200,
  ) => {
    const response = await loopbackFetch(`${server.origin}/api/data/v9.2${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body ? { 'content-type': 'application/json', prefer: 'return=representation' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return text ? JSON.parse(text) : null;
  };
  const soap = async (name, values) => {
    const response = await loopbackFetch(`${server.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'text/xml; charset=utf-8' },
      body: execute(
        `${name}Request`,
        name,
        Object.entries(values).map(([key, value]) => pair(key, value)),
      ),
    });
    const text = await response.text();
    assert.equal(response.status, 200, `${name}: ${text}`);
    return text;
  };
  return { send, soap, id: (await send('GET', '/WhoAmI')).UserId };
}

before(async () => {
  for (const name of Object.values(SECRETS)) process.env[name] = 'invented-scheduling-secret';
  const state = emptyState();
  // QuerySchedule reads the commitment table, which an organization has only with the scheduling apps.
  state.mappings.commitment = {
    logicalName: 'commitment',
    entitySet: 'commitments',
    idColumn: 'commitmentid',
    fields: {},
  };
  store = await new DataStore({ state }).init();
  server = await startDataverseApi({
    store,
    log: () => {},
    clock: () => NOW,
    // The job that makes the later instances of a long series never runs here.
    extensions: EXTENSIONS.map((extension) =>
      extension.name === 'dataverse-async'
        ? { ...extension, install: (api) => installAsync(api, { schedule: () => {} }) }
        : extension,
    ),
    settings: dataverseSettings({
      enabled: true,
      applications: [
        { appId: ADMIN_APP, displayName: 'Planner', role: 'System Administrator' },
        { appId: BASIC_APP, displayName: 'Helper', role: 'Basic User' },
      ].map(({ role, ...app }) => ({ ...app, roles: [role], secretEnvironmentVariable: SECRETS[app.appId] })),
    }),
  });
  admin = await client(ADMIN_APP);
  basic = await client(BASIC_APP);
});
after(async () => {
  await server?.close();
  for (const name of Object.values(SECRETS)) delete process.env[name];
});

const contact = async (name) => (await admin.send('POST', '/contacts', { lastname: name })).contactid;
const party = (id, participationtypemask, set = 'contact') => ({
  participationtypemask,
  [`partyid_${set}@odata.bind`]: `/${set}s(${id})`,
});
const at = (day, time) => `${day}T${time}:00Z`;
const slot = (day, from, to) => ({ scheduledstart: at(day, from), scheduledend: at(day, to) });
const appointment = (who, fields) => who.send('POST', '/appointments', { subject: 'Review', ...fields });
const attending = (...parties) => ({ appointment_activity_parties: parties });
const busy = async (resource, day, until = day) =>
  (
    await admin.send(
      'GET',
      `/QuerySchedule(ResourceId=${resource},Start=${at(day, '00:00')},End=${until}T23:59:59Z,TimeCodes=@codes)?@codes=["Busy"]`,
    )
  ).TimeInfos;
const starts = async (...args) => (await busy(...args)).map((block) => block.Start.slice(0, 16));
const row = (logical, id) => store.state.tables[logical].find((entry) => entry.activityid === id);
const partiesOf = (id) => store.state.tables.activityparty.filter((entry) => entry.activityid?.id === id);
const succeeded = (answer) => answer.ValidationResult.ValidationSuccess;
// A daily series at 09:00 to 10:00 UTC.
const daily = (day, fields = {}) => ({
  '@odata.type': SERIES,
  subject: 'Stand-up',
  recurrencepatterntype: 0,
  interval: 1,
  patternstartdate: at(day, '00:00'),
  patternendtype: 2,
  occurrences: 4,
  starttime: at(day, '09:00'),
  endtime: at(day, '10:00'),
  duration: 60,
  ...fields,
});
const bookSeries = async (who, day, fields, parties = []) =>
  (
    await who.send('POST', '/Book', {
      Target: { ...daily(day, fields), recurringappointmentmaster_activity_parties: parties },
    })
  ).ValidationResult.ActivityId;
const seriesTarget = (id, fields = {}) => ({ '@odata.type': SERIES, activityid: id, ...fields });
const appointmentTarget = (id, fields = {}) => ({ '@odata.type': APPOINTMENT, activityid: id, ...fields });
const createInstances = (who, id, count, status) =>
  who.send('POST', '/CreateInstance', { Target: seriesTarget(id), Count: count }, status);
const instancesOf = (id) =>
  store.state.tables.appointment
    .filter((entry) => entry.seriesid === id)
    .sort((left, right) => Date.parse(left.scheduledstart) - Date.parse(right.scheduledstart));
const minute = (value) => new Date(value).toISOString().slice(0, 16);

test('an appointment the Web API created takes its attendees’ time, and Book, Validate and Reschedule see it', async () => {
  const day = '2027-03-01';
  const [required, optional, regarding] = [
    await contact('Required'),
    await contact('Optional'),
    await contact('Regarding'),
  ];
  const created = await appointment(admin, {
    ...slot(day, '10:00', '11:00'),
    'regardingobjectid_contact@odata.bind': `/contacts(${regarding})`,
    ...attending(party(required, 5), party(required, 6), party(optional, 6), party(basic.id, 7, 'systemuser')),
  });
  assert.deepEqual(
    (await busy(required, day)).map((block) => [block.SourceId, minute(block.Start)]),
    [[created.activityid, `${day}T10:00`]],
    'an attendee named twice has one block',
  );
  assert.equal((await busy(optional, day)).length, 1, 'an optional attendee attends');
  assert.equal((await busy(basic.id, day)).length, 1, 'the organizer attends');
  assert.deepEqual(await busy(regarding, day), [], 'the regarding record does not attend');
  assert.deepEqual(await busy(admin.id, day), [], 'the owner does not attend by owning it');

  const clash = await admin.send('POST', '/Book', {
    Target: { '@odata.type': APPOINTMENT, ...slot(day, '10:30', '11:30'), ...attending(party(required, 5)) },
  });
  assert.equal(succeeded(clash), false);
  assert.equal(clash.ValidationResult.TraceInfo.ErrorInfoList[0].ResourceList[0].ResourceId, required);
  const validated = await admin.send('POST', '/Validate', {
    Activities: [appointmentTarget(created.activityid, slot(day, '10:00', '11:00'))],
  });
  assert.equal(validated.Result[0].ValidationSuccess, true, 'an appointment does not conflict with itself');

  const second = await appointment(admin, { ...slot(day, '10:00', '11:00'), ...attending(party(required, 5)) });
  const both = await admin.send('POST', '/Validate', {
    Activities: [appointmentTarget(second.activityid, slot(day, '10:00', '11:00'))],
  });
  assert.equal(both.Result[0].ValidationSuccess, false);
  await admin.send('PATCH', `/appointments(${second.activityid})`, { statecode: 2, statuscode: 4 });
  assert.equal((await busy(required, day)).length, 1, 'a cancelled appointment takes no time');
});

test('a series the Web API or Book created takes its attendees’ time on each occurrence', async () => {
  const attendee = await contact('Series');
  const written = await admin.send('POST', '/recurringappointmentmasters', {
    ...daily('2027-03-08', { occurrences: 2 }),
    recurringappointmentmaster_activity_parties: [party(attendee, 5)],
  });
  await bookSeries(admin, '2027-03-10', { occurrences: 2 }, [party(attendee, 5)]);
  assert.deepEqual(await starts(attendee, '2027-03-07', '2027-03-20'), [
    '2027-03-08T09:00',
    '2027-03-09T09:00',
    '2027-03-10T09:00',
    '2027-03-11T09:00',
  ]);
  const checked = await admin.send('POST', '/Validate', { Activities: [seriesTarget(written.activityid)] });
  assert.equal(checked.Result[0].ValidationSuccess, true);
});

test('Book stores the Target’s columns and parties, and refuses an id that is in use', async () => {
  const day = '2027-03-15';
  const [first, second] = [await contact('First'), await contact('Second')];
  const answer = await admin.send('POST', '/Book', {
    Target: {
      '@odata.type': APPOINTMENT,
      subject: 'Planning',
      location: 'Room 4',
      description: 'Invented agenda',
      'regardingobjectid_contact@odata.bind': `/contacts(${second})`,
      ...slot(day, '10:00', '11:30'),
      ...attending(party(first, 5), party(second, 6), party(basic.id, 7, 'systemuser')),
    },
  });
  assert.equal(succeeded(answer), true);
  const id = answer.ValidationResult.ActivityId;
  const read = await admin.send('GET', `/appointments(${id})`);
  assert.deepEqual(
    [read.subject, read.location, read.description, read._regardingobjectid_value, read.scheduleddurationminutes],
    ['Planning', 'Room 4', 'Invented agenda', second, 90],
  );
  assert.deepEqual(
    [read.scheduledstart, read.scheduledend, read._ownerid_value],
    [at(day, '10:00'), at(day, '11:30'), admin.id],
  );
  const types = Object.fromEntries(partiesOf(id).map((entry) => [entry.participationtypemask, entry.partyid.id]));
  assert.deepEqual(types, { 5: first, 6: second, 7: basic.id, 8: second, 9: admin.id });

  const count = store.state.tables.appointment.length;
  await admin.send('POST', '/Book', { Target: appointmentTarget(id, slot(day, '12:00', '13:00')) }, 412);
  assert.equal(minute(row('appointment', id).scheduledstart), `${day}T10:00`);
  const seriesId = '99999999-0000-4000-8000-000000000001';
  assert.equal(await bookSeries(admin, '2027-03-18', { activityid: seriesId }), seriesId, 'a new id is kept');
  assert.equal(instancesOf(seriesId).length, 4);
  await admin.send(
    'POST',
    '/Book',
    { Target: { '@odata.type': APPOINTMENT, ...slot(day, '14:00', '15:00'), ...attending(party(UNKNOWN, 5)) } },
    404,
  );
  await admin.send('POST', '/Book', { Target: { '@odata.type': 'Microsoft.Dynamics.CRM.task', subject: 'x' } }, 400);
  assert.equal(store.state.tables.appointment.length, count + 4, 'a refused booking stores nothing');
});

test('Reschedule moves an appointment by its Target', async () => {
  const day = '2027-03-16';
  const attendee = await contact('Mover');
  const { activityid: id } = await appointment(admin, {
    ...slot(day, '10:00', '11:00'),
    ...attending(party(attendee, 5)),
  });
  await appointment(admin, { ...slot(day, '15:00', '16:00'), ...attending(party(attendee, 5)) });
  const move = (fields, status) => admin.send('POST', '/Reschedule', { Target: appointmentTarget(id, fields) }, status);
  const times = () => [row('appointment', id).scheduledstart, row('appointment', id).scheduledend].map(minute);

  assert.equal(succeeded(await move({ ...slot(day, '12:00', '13:00'), location: 'Room 5' })), true);
  assert.deepEqual(times(), [`${day}T12:00`, `${day}T13:00`]);
  assert.equal(row('appointment', id).location, 'Room 5');
  assert.equal(succeeded(await move({ scheduledend: at(day, '14:00') })), true, 'only the end moves');
  assert.deepEqual(times(), [`${day}T12:00`, `${day}T14:00`]);
  assert.equal(succeeded(await move({})), true, 'an unchanged time stays');
  assert.equal(succeeded(await move(slot(day, '14:30', '15:30'))), false);
  const reversed = await move(slot(day, '18:00', '17:00'), 400);
  assert.equal(reversed.error.code, '0x80040203', 'recorded 2026-12-23, two runs');
  assert.deepEqual(times(), [`${day}T12:00`, `${day}T14:00`], 'a conflict and a refusal write nothing');
  await admin.send('POST', '/Reschedule', { Target: appointmentTarget(UNKNOWN, slot(day, '18:00', '19:00')) }, 404);
});

// @test-kind observation: recorded 2026-12-22, two runs: new times for a series that lies ahead delete every instance, the exception and the completed one too, and make new ones; recorded 2026-12-23, two runs: a deleted occurrence is made again too
test('Reschedule makes the instances of a series again at the new times', async () => {
  const attendee = await contact('Team');
  const id = await bookSeries(admin, '2027-04-05', { occurrences: 5 }, [party(attendee, 5)]);
  const [first, second, third, fourth] = instancesOf(id).map((entry) => entry.activityid);
  // The second was moved on its own, the third is completed and the fourth is deleted from the series.
  await admin.send('PATCH', `/appointments(${second})`, slot('2027-04-06', '15:00', '16:00'));
  await admin.send('PATCH', `/appointments(${third})`, { statecode: 1, statuscode: 3 });
  await admin.send('POST', '/recurringappointmentmasters/Microsoft.Dynamics.CRM.CreateException', {
    Target: appointmentTarget(fourth),
    OriginalStartDate: at('2027-04-08', '09:00'),
    IsDeleted: true,
  });
  const moved = await admin.send('POST', '/Reschedule', {
    // Half an hour later overlaps the series' own times, which do not count against it.
    Target: seriesTarget(id, { starttime: at('2027-04-05', '09:30'), endtime: at('2027-04-05', '11:00') }),
  });
  assert.equal(succeeded(moved), true);
  for (const activityid of [first, second, third]) assert.equal(row('appointment', activityid), undefined);
  assert.deepEqual(
    instancesOf(id).map((entry) => [minute(entry.scheduledstart), minute(entry.scheduledend), entry.statecode]),
    ['2027-04-05', '2027-04-06', '2027-04-07', '2027-04-08', '2027-04-09'].map((day) => [
      `${day}T09:30`,
      `${day}T11:00`,
      0,
    ]),
  );
  assert.deepEqual(
    await starts(attendee, '2027-04-04', '2027-04-20'),
    ['2027-04-05T09:30', '2027-04-06T09:30', '2027-04-07T09:30', '2027-04-08T09:30', '2027-04-09T09:30'],
    'the deleted occurrence is made again',
  );
  const { recurrencerule } = store.state.tables;
  const rule = recurrencerule.find((entry) => entry.ruleid === row('recurringappointmentmaster', id).ruleid.id);
  assert.deepEqual(
    [minute(rule.starttime), minute(rule.endtime), rule.duration],
    ['2027-04-05T09:30', '2027-04-05T11:00', 90],
  );
});

test('AddRecurrence writes rows with an owner, their times of writing and the series’ columns', async () => {
  const day = '2027-05-03';
  // Its own contact: a Basic User may not relate another user's.
  const { contactid } = await basic.send('POST', '/contacts', { lastname: 'Member' });
  const source = await appointment(basic, {
    subject: 'Weekly review',
    location: 'Room 6',
    ...slot(day, '09:00', '10:00'),
    'regardingobjectid_contact@odata.bind': `/contacts(${contactid})`,
    ...attending(party(contactid, 6)),
  });
  // What the Target leaves out is the appointment's.
  const pattern = daily(day);
  for (const name of ['subject', 'starttime', 'endtime']) delete pattern[name];
  const master = await basic.send('POST', `/appointments(${source.activityid})/Microsoft.Dynamics.CRM.AddRecurrence`, {
    Target: pattern,
  });
  assert.deepEqual(
    [master.subject, master.location, master._ownerid_value, master._regardingobjectid_value, master.instancetypecode],
    ['Weekly review', 'Room 6', basic.id, contactid, 1],
  );
  const rows = instancesOf(master.activityid);
  assert.deepEqual(
    rows.map((entry) => minute(entry.scheduledstart)),
    [`${day}T09:00`, '2027-05-04T09:00', '2027-05-05T09:00', '2027-05-06T09:00'],
    'the appointment is the first instance',
  );
  for (const entry of rows) {
    // A Basic User reads only its own rows, so each read shows the row's owner.
    const read = await basic.send('GET', `/appointments(${entry.activityid})`);
    assert.deepEqual(
      [read.subject, read.location, read._ownerid_value, read._regardingobjectid_value, read.instancetypecode],
      ['Weekly review', 'Room 6', basic.id, contactid, 2],
    );
    assert.ok(read.createdon && read.modifiedon && read._createdby_value && read._owningbusinessunit_value);
    const optional = partiesOf(entry.activityid).filter((item) => Number(item.participationtypemask) === 6);
    assert.equal(optional.length, 1, 'an attendee keeps its type');
  }
  const listed = await basic.send('GET', "/activitypointers?$select=activityid&$filter=subject eq 'Weekly review'");
  assert.equal(listed.value.length, 5, 'the series and its four instances');
});

// @test-kind security: a scheduling message writes only rows its caller could write directly
test('a user without rights on another user’s appointment or series cannot schedule it', async () => {
  const day = '2027-06-07';
  const { activityid: foreign } = await appointment(admin, slot(day, '10:00', '11:00'));
  const series = await bookSeries(admin, day);
  const [instance] = instancesOf(series);
  const before = JSON.stringify([
    store.state.tables.appointment,
    store.state.tables.recurringappointmentmaster,
    store.state.tables.activityparty,
    store.state.tables.recurrencerule,
  ]);
  await basic.send('PATCH', `/appointments(${foreign})`, { subject: 'x' }, 403);
  await basic.send('POST', '/Reschedule', { Target: appointmentTarget(foreign, slot(day, '12:00', '13:00')) }, 403);
  await basic.send('POST', '/Reschedule', { Target: seriesTarget(series, { duration: 30 }) }, 403);
  await basic.send('POST', '/Validate', { Activities: [appointmentTarget(foreign, slot(day, '09:00', '10:00'))] }, 403);
  await basic.send(
    'POST',
    `/appointments(${foreign})/Microsoft.Dynamics.CRM.AddRecurrence`,
    { Target: daily(day) },
    403,
  );
  await createInstances(basic, series, 1, 403);
  for (const IsDeleted of [true, false])
    await basic.send(
      'POST',
      '/recurringappointmentmasters/Microsoft.Dynamics.CRM.CreateException',
      { Target: appointmentTarget(instance.activityid), OriginalStartDate: at(day, '09:00'), IsDeleted },
      403,
    );
  await basic.send(
    'POST',
    '/DeleteOpenInstances',
    { Target: seriesTarget(series), SeriesEndDate: at('2020-01-01', '00:00'), StateOfPastInstances: 1 },
    403,
  );
  await basic.send('POST', '/Book', { Target: appointmentTarget(foreign, slot(day, '18:00', '19:00')) }, 412);
  // Another user's contact cannot be invited: the Web API refuses the same appointment.
  const guest = { ...slot(day, '18:00', '19:00'), ...attending(party(await contact('Guest'), 5)) };
  await basic.send('POST', '/appointments', guest, 403);
  await basic.send('POST', '/Book', { Target: { '@odata.type': APPOINTMENT, ...guest } }, 403);
  assert.equal(
    JSON.stringify([
      store.state.tables.appointment,
      store.state.tables.recurringappointmentmaster,
      store.state.tables.activityparty,
      store.state.tables.recurrencerule,
    ]),
    before,
    'a refused message changes nothing',
  );
});

// @test-kind security: a series with one row its caller may not change is refused as a whole
test('one refused instance leaves the rest of a series unchanged', async () => {
  const day = '2027-06-21';
  const series = await bookSeries(basic, day, { occurrences: 3 });
  const instances = instancesOf(series);
  assert.equal(instances.length, 3);
  // The second instance is another user's now.
  await admin.send('PATCH', `/appointments(${instances[1].activityid})`, {
    'ownerid@odata.bind': `/systemusers(${admin.id})`,
  });
  const all = { Target: seriesTarget(series), SeriesEndDate: at('2020-01-01', '00:00'), StateOfPastInstances: 1 };
  await basic.send('POST', '/DeleteOpenInstances', all, 403);
  assert.equal(instancesOf(series).length, 3);
  await basic.send(
    'POST',
    '/Reschedule',
    { Target: seriesTarget(series, { starttime: at(day, '12:00'), endtime: at(day, '13:00') }) },
    403,
  );
  assert.deepEqual(
    instancesOf(series).map((entry) => minute(entry.scheduledstart).slice(11)),
    ['09:00', '09:00', '09:00'],
  );

  // Its own rows and a row shared with it are its to schedule.
  const { activityid: own } = await appointment(basic, slot(day, '15:00', '16:00'));
  const moveOwn = await basic.send('POST', '/Reschedule', {
    Target: appointmentTarget(own, slot(day, '16:00', '17:00')),
  });
  assert.equal(succeeded(moveOwn), true);
  const { activityid: shared } = await appointment(admin, slot(day, '15:00', '16:00'));
  await admin.send(
    'POST',
    '/GrantAccess',
    {
      Target: appointmentTarget(shared),
      PrincipalAccess: {
        Principal: { '@odata.type': 'Microsoft.Dynamics.CRM.systemuser', systemuserid: basic.id },
        AccessMask: 'ReadAccess,WriteAccess,AppendAccess',
      },
    },
    204,
  );
  const moveShared = await basic.send('POST', '/Reschedule', {
    Target: appointmentTarget(shared, slot(day, '17:00', '18:00')),
  });
  assert.equal(succeeded(moveShared), true);
  await admin.send('POST', '/DeleteOpenInstances', all, 204);
  assert.equal(instancesOf(series).length, 0);
});

// @test-kind observation: recorded 2026-12-22, two runs: the kept instances are completed, and any StateOfPastInstances answers 204
test('DeleteOpenInstances closes the past instances with the state’s status reason', async () => {
  const series = await bookSeries(admin, '2026-12-05');
  await admin.send(
    'POST',
    '/DeleteOpenInstances',
    { Target: seriesTarget(series), SeriesEndDate: at('2026-12-07', '00:00'), StateOfPastInstances: 1 },
    204,
  );
  assert.deepEqual(
    instancesOf(series).map((entry) => [minute(entry.scheduledstart), entry.statecode, entry.statuscode]),
    [
      ['2026-12-05T09:00', 1, 3],
      ['2026-12-06T09:00', 1, 3],
    ],
  );
  await admin.send(
    'POST',
    '/DeleteOpenInstances',
    { Target: seriesTarget(series), SeriesEndDate: at('2026-12-07', '00:00'), StateOfPastInstances: 9 },
    204,
  );
});

// @test-kind contract: the number of conversions and calls that overlap are Paqvilo's own; the 15 instances at once and the refusal of a full series are recorded 2026-12-23, two runs
test('CreateInstance makes only the occurrences it needs of a series without an end', async (t) => {
  const endless = await bookSeries(admin, '2027-07-05', { patternendtype: 1, occurrences: undefined });
  const conversions = t.mock.method(Intl.DateTimeFormat.prototype, 'formatToParts');
  assert.equal((await createInstances(admin, endless, 3)).SeriesCanBeExpanded, true);
  const { length } = conversions.mock.calls;
  conversions.mock.restore();
  assert.ok(length < 200, `${length} time zone conversions for three instances`);

  // Two calls at once make different occurrences.
  await Promise.all([createInstances(admin, endless, 2), createInstances(admin, endless, 2)]);
  assert.deepEqual(
    instancesOf(endless).map((entry) => minute(entry.scheduledstart).slice(0, 10)),
    Array.from({ length: 22 }, (_, index) => `2027-07-${String(index + 5).padStart(2, '0')}`),
    'the first 15 came with the series',
  );

  const short = await bookSeries(admin, '2027-07-05', { occurrences: 18 });
  const [first] = instancesOf(short);
  await admin.send('POST', '/recurringappointmentmasters/Microsoft.Dynamics.CRM.CreateException', {
    Target: appointmentTarget(first.activityid),
    OriginalStartDate: at('2027-07-05', '09:00'),
    IsDeleted: true,
  });
  assert.equal((await createInstances(admin, short, 3)).SeriesCanBeExpanded, false, 'exactly the remaining ones');
  assert.deepEqual(
    instancesOf(short).map((entry) => minute(entry.scheduledstart).slice(0, 10)),
    Array.from({ length: 17 }, (_, index) => `2027-07-${String(index + 6).padStart(2, '0')}`),
    'the deleted occurrence is left out',
  );
  assert.equal((await createInstances(admin, short, 5, 400)).error.code, '0x8004e10b');
  assert.equal(instancesOf(short).length, 17);
});

test('an SDK request over SOAP names its row by the Entity Id and its attendees by party lists', async () => {
  const day = '2027-08-02';
  const [first, second, third] = [await contact('One'), await contact('Two'), await contact('Three')];
  // An Entity as the SDK writes it: Entity.Id apart from the columns, and empty when it is not set.
  const entity = (table, columns, id = '00000000-0000-0000-0000-000000000000') =>
    `<a:Attributes>${Object.entries(columns)
      .map(([key, value]) => pair(key, value))
      .join('')}</a:Attributes><a:Id>${id}</a:Id><a:LogicalName>${table}</a:LogicalName>`;
  const target = (...args) => valueEl('a:Entity', entity(...args));
  const people = (...ids) =>
    valueEl(
      'a:EntityCollection',
      `<a:Entities>${ids.map((id) => `<a:Entity>${entity('activityparty', { partyid: refValue('contact', id) })}</a:Entity>`).join('')}</a:Entities>`,
    );
  const time = (value) => valueEl('c:dateTime', at(day, value));

  await admin.soap('Book', {
    Target: target('appointment', {
      subject: str('Planning'),
      scheduledstart: time('10:00'),
      scheduledend: time('11:00'),
      requiredattendees: people(first),
      optionalattendees: people(second),
    }),
  });
  const { activityid: id } = store.state.tables.appointment.at(-1);
  const types = () =>
    partiesOf(id)
      .map((entry) => [entry.participationtypemask, entry.partyid.id])
      .sort(([a], [b]) => a - b);
  assert.deepEqual(types(), [
    [5, first],
    [6, second],
    [9, admin.id],
  ]);
  await admin.soap('Reschedule', {
    Target: target(
      'appointment',
      { scheduledstart: time('12:00'), scheduledend: time('13:00'), requiredattendees: people(third) },
      id,
    ),
  });
  assert.equal(minute(row('appointment', id).scheduledstart), `${day}T12:00`);
  assert.deepEqual(
    types(),
    [
      [5, third],
      [6, second],
      [9, admin.id],
    ],
    'the optional attendees, which the request does not name, stay',
  );

  const series = await bookSeries(admin, day, { occurrences: 20 });
  await admin.soap('CreateInstance', { Target: target('recurringappointmentmaster', {}, series), Count: int(2) });
  assert.equal(instancesOf(series).length, 17);
});

test('the schedule of a busy person is read without a scan of all appointments for each of them', async () => {
  const attendee = await contact('Busy');
  const { activityid } = await appointment(admin, {
    ...slot('2027-09-01', '10:00', '11:00'),
    ...attending(party(attendee, 5)),
  });
  const { appointment: appointments, activityparty } = store.state.tables;
  const source = { ...row('appointment', activityid) };
  const sourceParty = { ...partiesOf(activityid).find((entry) => entry.participationtypemask === 5) };
  const count = 400;
  let reads = 0;
  await store.transact(() => {
    for (let index = 0; index < count; index += 1) {
      const id = `77777777-0000-4000-8000-${String(index).padStart(12, '0')}`;
      const entry = { ...source };
      delete entry.activityid;
      Object.defineProperty(entry, 'activityid', { enumerable: true, get: () => ((reads += 1), id) });
      appointments.push(entry);
      activityparty.push({
        ...sourceParty,
        activitypartyid: id.replace('7777-0', '7778-0'),
        activityid: { id, logical_name: 'appointment' },
      });
    }
  });
  await busy(attendee, '2027-09-01');
  reads = 0;
  assert.equal((await busy(attendee, '2027-09-01')).length, count + 1);
  assert.ok(reads < count * 20, `${reads} reads of ${count} appointments`);
});
