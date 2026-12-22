// @test-kind observation: recorded 2026-12-22, two runs (Book, Reschedule of a series and DeleteOpenInstances on an organization without the scheduling apps), on invented rows
// What the scheduling messages do with a series' instances: which are deleted, which move to a second series, which are made
// again, and what those that stay become. The clock stands at noon of the series' fifth day.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import {
  pluginCatalogue,
  pluginHandlers,
  pluginPhaseRequiresCheckpoint,
  pluginStepMatchesEntity,
  runPluginPhase,
} from '../lib/exported-plugins.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';
import { execute, int, pair, str, valueEl } from './support/soap-requests.mjs';

const APP = '10000000-0000-4000-8000-0000000000e4';
const SECRET = 'PAQVILO_SERIES_TEST_SECRET';
const NOW = Date.parse('2026-12-22T12:00:00Z');
const SERIES = 'Microsoft.Dynamics.CRM.recurringappointmentmaster';
const APPOINTMENT = 'Microsoft.Dynamics.CRM.appointment';
const SERIES_TRACE = { ErrorInfoList: [{ ErrorCode: '', ResourceList: [] }] };
const id = (n) => `30000000-0000-4000-8000-0000000004${String(n).padStart(2, '0')}`;
const day = (n, time = '09:00') => new Date(Date.parse(`2026-12-${n}T${time}:00Z`)).toISOString().replace('.000Z', 'Z');
const fault = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];

async function start(t) {
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state: emptyState(), clock: () => NOW });
  const { api, store, token } = client;
  const send = jsonRequests(client);
  const call = async (name, body, status = 200) => {
    const answer = await send('POST', name, body);
    assert.equal(answer.status, status, `${name}: ${answer.text}`);
    return answer.json;
  };
  const soap = async (name, values) => {
    const response = await fetch(`${api.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/xml; charset=utf-8' },
      // The SDK's message assembly names its requests in the crm/2011 namespace.
      body: execute(
        `${name}Request`,
        name,
        Object.entries(values).map(([key, value]) => pair(key, value)),
      ).replace('i:type="a:', 'i:type="g:'),
    });
    return { status: response.status, text: await response.text() };
  };
  const contact = async (lastname) =>
    (await send('POST', 'contacts', { lastname }, { prefer: 'return=representation' })).json.contactid;
  const master = async (key) => (await send('GET', `recurringappointmentmasters(${key})`)).json;
  const instances = async (key) =>
    (
      await send(
        'GET',
        `appointments?$select=seriesid,subject,scheduledstart,scheduledend,statecode,statuscode,instancetypecode&$filter=seriesid eq ${key}&$orderby=scheduledstart`,
      )
    ).json.value;
  // A daily series at 09:00 to 10:00 UTC whose instances all exist, by day of December 2026.
  const daily = async (from, count, fields = {}, parties = []) => {
    const Target = {
      '@odata.type': SERIES,
      subject: 'Stand-up',
      recurrencepatterntype: 0,
      interval: 1,
      patternstartdate: day(from, '00:00'),
      patternendtype: 2,
      occurrences: count,
      starttime: day(from),
      endtime: day(from, '10:00'),
      duration: 60,
      recurringappointmentmaster_activity_parties: parties,
      ...fields,
    };
    const series = (await call('Book', { Target })).ValidationResult.ActivityId;
    await call('CreateInstance', { Target: { '@odata.type': SERIES, activityid: series }, Count: count });
    return { series, made: (await instances(series)).map((row) => row.activityid) };
  };
  const reschedule = (series, fields) =>
    call('Reschedule', { Target: { '@odata.type': SERIES, activityid: series, ...fields } });
  const patch = async (key, fields) => {
    const answer = await send('PATCH', `appointments(${key})`, fields);
    assert.equal(answer.status, 204, answer.text);
  };
  return { store, send, call, soap, contact, master, instances, daily, reschedule, patch };
}

const shape = (rows) => rows.map((row) => [row.scheduledstart, row.statecode, row.statuscode, row.instancetypecode]);
const COMPLETED = { statecode: 1, statuscode: 3 };
const CANCELED = { statecode: 2, statuscode: 4 };
const BUSY = { statecode: 3, statuscode: 5 };
const party = (contact) => ({ participationtypemask: 5, 'partyid_contact@odata.bind': `/contacts(${contact})` });
const guests = (store, key) =>
  store.state.tables.activityparty
    .filter((row) => row.activityid?.id === key && row.participationtypemask === 5)
    .map((row) => row.partyid.id);

test('Book answers the recorded result, and refuses times as a create of an appointment does', async (t) => {
  const { send, contact } = await start(t);
  const attendee = await contact('Busy');
  const book = (n, fields) =>
    send('POST', 'Book', { Target: { '@odata.type': APPOINTMENT, activityid: id(n), subject: 'Review', ...fields } });
  const window = { scheduledstart: day(28), scheduledend: day(28, '10:00') };
  // The second one overlaps the first, for the same required attendee.
  for (const n of [1, 2]) {
    const { status, json } = await book(n, { ...window, appointment_activity_parties: [party(attendee)] });
    assert.equal(status, 200);
    assert.deepEqual(json.Notifications, []);
    assert.equal(
      JSON.stringify(json.ValidationResult),
      `{"ValidationSuccess":true,"ActivityId":"${id(n)}","TraceInfo":null}`,
    );
  }
  assert.deepEqual(fault(await book(3, {})), [
    400,
    '0x80040275',
    'An appointment must have scheduled start and scheduled end set.',
  ]);
  assert.deepEqual(fault(await book(3, { scheduledstart: day(28, '10:00'), scheduledend: day(28) })), [
    400,
    '0x80040203',
    'scheduled start must be less than or equal to scheduled end',
  ]);
  assert.equal((await send('GET', `appointments(${id(3)})`)).status, 404, 'a refusal writes nothing');
  assert.equal((await book(3, { scheduledstart: day(28) })).status, 200);
  const { json: row } = await send('GET', `appointments(${id(3)})?$select=scheduledstart,scheduledend`);
  assert.deepEqual([row.scheduledstart, row.scheduledend], [day(28), day(28)]);
});

test('new times, first day, interval or count delete all instances of a series that lies ahead', async (t) => {
  const { store, send, contact, daily, instances, reschedule, patch, master } = await start(t);
  const attendee = await contact('Guest');
  for (const [change, days, hour] of [
    [{ starttime: day(25, '11:00'), endtime: day(25, '12:00') }, [25, 26, 27, 28], '11:00'],
    [{ patternstartdate: day(26, '00:00'), starttime: day(26), endtime: day(26, '10:00') }, [26, 27, 28, 29], '09:00'],
    [{ interval: 2 }, [25, 27, 29, 31], '09:00'],
    [{ occurrences: 2 }, [25, 26], '09:00'],
  ]) {
    const { series, made } = await daily(25, 4, {}, [party(attendee)]);
    await patch(made[1], { scheduledstart: day(26, '15:00'), scheduledend: day(26, '16:00') });
    await patch(made[2], COMPLETED);
    await patch(made[3], CANCELED);
    const answer = await reschedule(series, change);
    assert.deepEqual(answer.Notifications, []);
    assert.deepEqual(answer.ValidationResult, {
      ValidationSuccess: true,
      ActivityId: series,
      TraceInfo: SERIES_TRACE,
    });
    for (const old of made) {
      assert.equal((await send('GET', `appointments(${old})`)).status, 404);
      assert.deepEqual(guests(store, old), [], 'its parties go with it');
    }
    const again = await instances(series);
    assert.deepEqual(
      shape(again),
      days.map((n) => [day(n, hour), 0, 1, 2]),
    );
    for (const row of again) assert.deepEqual(guests(store, row.activityid), [attendee]);
    assert.equal((await master(series)).statecode, 0);
  }
  assert.equal(store.state.tables.recurringappointmentmaster.length, 4, 'no second series');
});

test('a series that has begun leaves its finished instances to a second, canceled series', async (t) => {
  const { store, contact, daily, instances, reschedule, patch, master } = await start(t);
  const attendee = await contact('Guest');
  for (const [change, days, hour] of [
    [{ starttime: day(18, '11:00'), endtime: day(18, '11:30') }, [18, 19, 20, 21, 22, 23], '11:00'],
    [{ interval: 2 }, [18, 20, 22, 24, 26, 28], '09:00'],
  ]) {
    const { series, made } = await daily(18, 6, {}, [party(attendee)]);
    await patch(made[1], COMPLETED);
    const known = new Set(store.state.tables.recurringappointmentmaster.map((row) => row.activityid));
    await reschedule(series, change);
    const second = store.state.tables.recurringappointmentmaster.find((row) => !known.has(row.activityid)).activityid;
    const ended = await master(second);
    assert.deepEqual([ended.statecode, ended.statuscode, ended.subject], [2, 4, 'Stand-up']);
    assert.equal(ended.effectiveenddate, day(22, '10:00'));
    const finished = await instances(second);
    assert.deepEqual(
      finished.map((row) => row.activityid),
      made.slice(0, 5),
    );
    assert.deepEqual(
      finished.map((row) => [row.scheduledstart, row.statecode]),
      [18, 19, 20, 21, 22].map((n) => [day(n), n === 19 ? 1 : 0]),
    );
    assert.ok(finished.every((row) => row.seriesid === second));
    const again = await instances(series);
    assert.deepEqual(
      shape(again),
      days.map((n) => [day(n, hour), 0, 1, 2]),
      'made again from the first day, past days included',
    );
    assert.ok(again.every((row) => !made.includes(row.activityid)));
    assert.equal((await master(series)).statecode, 0);
  }
});

test('a new subject reaches the plain instances only, and the id alone changes nothing', async (t) => {
  const { store, daily, instances, reschedule, patch } = await start(t);
  const { series, made } = await daily(18, 6);
  await patch(made[5], { subject: 'Own subject' });
  store.state.tables.appointment.find((row) => row.activityid === made[5]).instancetypecode = 3;
  const before = await instances(series);
  const same = await reschedule(series, {});
  assert.deepEqual(same.ValidationResult.TraceInfo, SERIES_TRACE);
  assert.deepEqual(await instances(series), before);
  await reschedule(series, { subject: 'Daily call' });
  const after = await instances(series);
  assert.deepEqual(
    after.map((row) => [row.activityid, row.subject, row.scheduledstart]),
    before.map((row, index) => [row.activityid, index === 5 ? 'Own subject' : 'Daily call', row.scheduledstart]),
  );
  assert.equal(store.state.tables.recurringappointmentmaster.length, 1);
});

// @test-kind compatibility: Microsoft Learn "Create a recurring appointment series, instance, or exception": an update of an instance makes it an exception; that an exception keeps its subject is recorded 2026-12-22, two runs
test('an instance that was moved on its own keeps its subject when the series gets a new one', async (t) => {
  const { daily, instances, reschedule, patch } = await start(t);
  const { series, made } = await daily(25, 3);
  await patch(made[1], { scheduledstart: day(26, '15:00'), scheduledend: day(26, '16:00') });
  await reschedule(series, { subject: 'Daily call' });
  assert.deepEqual(
    (await instances(series)).map((row) => [row.activityid, row.subject, row.scheduledstart]),
    [
      [made[0], 'Daily call', day(25)],
      [made[1], 'Stand-up', day(26, '15:00')],
      [made[2], 'Daily call', day(27)],
    ],
  );
});

// @test-kind compatibility: Microsoft Learn, Web API appointment EntityType: seriesid and stageid are Edm.Guid properties, not lookup properties
test('an instance names its series as seriesid in every read, as the metadata declares it', async (t) => {
  const { send, daily } = await start(t);
  const { series, made } = await daily(25, 2);
  const { json: whole } = await send('GET', `appointments(${made[0]})`);
  assert.equal(whole.seriesid, series);
  assert.ok(Object.hasOwn(whole, 'stageid'));
  const expand =
    '$select=subject&$expand=recurringappointmentmaster_appointment($select=subject;$orderby=scheduledstart)';
  const { json: listed } = await send('GET', `recurringappointmentmasters?${expand}`);
  const children = listed.value[0].recurringappointmentmaster_appointment;
  assert.deepEqual(
    children.map((row) => [row.activityid, row.seriesid]),
    made.map((key) => [key, series]),
  );
  for (const row of [whole, ...children])
    assert.deepEqual(
      Object.keys(row).filter((name) => /^_(?:seriesid|stageid)_value/.test(name)),
      [],
    );
  assert.equal((await send('GET', 'appointments?$select=_seriesid_value')).status, 400);
});

test('DeleteOpenInstances keeps an instance by its end alone, and gives the kept ones the state', async (t) => {
  const { daily, instances, patch, call, master } = await start(t);
  // Days 18 to 21 end by the series end; day 19 is canceled and day 20 Busy. Day 21 was moved past the end.
  for (const [state, kept] of [
    [
      1,
      [
        [1, 3, 3],
        [2, 4, 2],
        [1, 3, 3],
      ],
    ],
    [
      2,
      [
        [2, 4, 2],
        [2, 4, 2],
        [2, 4, 2],
      ],
    ],
    [
      0,
      [
        [0, 1, 2],
        [2, 4, 2],
        [3, 5, 2],
      ],
    ],
    [
      3,
      [
        [0, 1, 2],
        [2, 4, 2],
        [3, 5, 2],
      ],
    ],
    [
      9,
      [
        [0, 1, 2],
        [2, 4, 2],
        [3, 5, 2],
      ],
    ],
  ]) {
    const { series, made } = await daily(18, 7);
    await patch(made[1], CANCELED);
    await patch(made[2], BUSY);
    await patch(made[3], { scheduledstart: day(26), scheduledend: day(26, '10:00') });
    await patch(made[4], COMPLETED);
    await patch(made[5], BUSY);
    await call(
      'DeleteOpenInstances',
      {
        Target: { '@odata.type': SERIES, activityid: series },
        SeriesEndDate: day(20, '10:00'),
        StateOfPastInstances: state,
      },
      204,
    );
    const rows = await instances(series);
    assert.deepEqual(
      rows.map((row) => row.activityid),
      made.slice(0, 3),
      `state ${state}: the end of day 20 is the series end`,
    );
    assert.deepEqual(
      rows.map((row) => [row.statecode, row.statuscode, row.instancetypecode]),
      kept,
      `state ${state}`,
    );
    const ended = await master(series);
    assert.deepEqual([ended.statecode, ended.statuscode, ended.effectiveenddate], [2, 4, day(20, '10:00')]);
  }
  // An instance that is running at the series end goes.
  const { series } = await daily(18, 2);
  const Target = { '@odata.type': SERIES, activityid: series };
  await call('DeleteOpenInstances', { Target, SeriesEndDate: day(18, '09:30'), StateOfPastInstances: 1 }, 204);
  assert.deepEqual(await instances(series), []);
});

test('the messages answer the SDK over SOAP in the contract of its scheduling types', async (t) => {
  const { soap, daily, instances } = await start(t);
  const entity = (table, columns, key) =>
    valueEl(
      'a:Entity',
      `<a:Attributes>${Object.entries(columns)
        .map(([name, value]) => pair(name, value))
        .join('')}</a:Attributes><a:Id>${key}</a:Id><a:LogicalName>${table}</a:LogicalName>`,
    );
  const time = (value) => valueEl('c:dateTime', value);
  const booked = await soap('Book', {
    Target: entity('appointment', { subject: str('Planning'), scheduledstart: time(day(28)) }, id(9)),
  });
  assert.equal(booked.status, 200, booked.text);
  assert.match(
    booked.text,
    /<b:value i:type="(\w+):ValidationResult" xmlns="http:\/\/schemas\.microsoft\.com\/crm\/2011\/Contracts">/,
  );
  assert.match(booked.text, new RegExp(`<ActivityId>${id(9)}</ActivityId><TraceInfo i:nil="true"/>`));
  const refused = await soap('Book', { Target: entity('appointment', { subject: str('No time') }, id(10)) });
  assert.match(refused.text, /-2147220875/);

  const { series, made } = await daily(25, 2);
  const moved = await soap('Reschedule', {
    Target: entity(
      'recurringappointmentmaster',
      { starttime: time(day(25, '11:00')), endtime: time(day(25, '12:00')) },
      series,
    ),
  });
  assert.equal(moved.status, 200, moved.text);
  assert.match(moved.text, /<ErrorCode><\/ErrorCode><ResourceList><\/ResourceList>/);
  assert.doesNotMatch(moved.text, /schemas\.datacontract\.org\/2004\/07\/Microsoft\.Dynamics\.CRM/);
  const again = await instances(series);
  assert.deepEqual(shape(again), [
    [day(25, '11:00'), 0, 1, 2],
    [day(26, '11:00'), 0, 1, 2],
  ]);
  assert.ok(again.every((row) => !made.includes(row.activityid)));
  const closed = await soap('DeleteOpenInstances', {
    Target: entity('recurringappointmentmaster', {}, series),
    SeriesEndDate: time(day(25, '12:00')),
    StateOfPastInstances: int(2),
  });
  assert.equal(closed.status, 200, closed.text);
  assert.match(
    closed.text,
    /<svc:ExecuteResult xmlns:r="http:\/\/schemas\.microsoft\.com\/crm\/2011\/Contracts" i:type="r:DeleteOpenInstancesResponse">/,
  );
  assert.deepEqual(shape(await instances(series)), [[day(25, '11:00'), 2, 4, 2]]);
});

// @test-kind compatibility: Microsoft Learn "Event framework": steps run for each row a message deletes or creates, inside its transaction
test('plug-in steps run for the deleted and the generated instances, and a failing one undoes the message', async (t) => {
  const { store, send, daily, instances, reschedule } = await start(t);
  const { series, made } = await daily(25, 3);
  const seen = [];
  let refuse = false;
  const steps = ['Create', 'Delete'].map((message, index) => ({
    id: id(50 + index),
    name: `Invented ${message} step`,
    entity: 'appointment',
    message,
    enabled: true,
    stage: 40,
    rank: 1,
    mode: 0,
    typeName: 'Contoso.Plugins.Instances',
    typeId: id(60),
    assemblyId: id(61),
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
  }));
  const handler = (message) => () => {
    seen.push(message);
    if (refuse && message === 'Create') throw new Error('Invented refusal');
  };
  const handlers = pluginHandlers([
    { id: 'invented', pluginSteps: { [id(50)]: handler('Create'), [id(51)]: handler('Delete') } },
  ]);
  const items = pluginCatalogue({ plugins: { steps }, handlers });
  store.setPluginPipeline(
    (context) => runPluginPhase({ ...context, store, items, handlers, diagnostic: () => {} }),
    ({ entity, operation }) =>
      items.some((item) => pluginStepMatchesEntity(item, entity) && item.message.toLowerCase() === operation),
    (context) => pluginPhaseRequiresCheckpoint(items, context),
  );
  const times = { starttime: day(25, '11:00'), endtime: day(25, '12:00') };
  refuse = true;
  const failed = await send('POST', 'Reschedule', {
    Target: { '@odata.type': SERIES, activityid: series, ...times },
  });
  assert.equal(failed.status, 400, failed.text);
  assert.deepEqual(
    (await instances(series)).map((row) => row.activityid),
    made,
  );
  refuse = false;
  seen.length = 0;
  await reschedule(series, times);
  assert.deepEqual(seen, ['Delete', 'Delete', 'Delete', 'Create', 'Create', 'Create']);
});
