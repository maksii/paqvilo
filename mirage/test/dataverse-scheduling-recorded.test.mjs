// @test-kind observation: recorded 2026-12-23 (two agreeing runs): Book, Reschedule and Validate against a person who is busy, on an organization without the scheduling apps, and their refusals; invented rows, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const CRM = 'Microsoft.Dynamics.CRM';
const id = (n) => `72000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SLOT = { scheduledstart: '2027-04-26T10:00:00Z', scheduledend: '2027-04-26T11:00:00Z' };
const LATER = { scheduledstart: '2027-04-27T10:00:00Z', scheduledend: '2027-04-27T11:00:00Z' };
const refusal = ({ status, json }) => [status, json?.error?.code, json?.error?.message];
const noProcessor = (table) => [
  400,
  '0x80040800',
  `The 'Validate' method does not support entities of type '${table}'. MessageProcessorCache returned MessageProcessor.Empty. `,
];

async function start(t) {
  const client = await signedInDataverse(t, {
    app: id(50),
    secret: 'PAQVILO_SCHEDULING_RECORDED_SECRET',
    state: emptyState(),
  });
  const send = jsonRequests(client);
  const { UserId } = (await send('GET', 'WhoAmI')).json;
  const target = (fields) => ({ '@odata.type': `#${CRM}.appointment`, ...fields });
  const book = (activityid, mask, fields = SLOT) =>
    send('POST', 'Book', {
      Target: target({
        activityid,
        subject: 'Meeting',
        ...fields,
        ...(mask
          ? {
              appointment_activity_parties: [
                { 'partyid_systemuser@odata.bind': `/systemusers(${UserId})`, participationtypemask: mask },
              ],
            }
          : {}),
      }),
    });
  const stored = (key) => client.store.tableRows('appointment').find((row) => row.activityid === key);
  const reschedule = (fields) => send('POST', 'Reschedule', { Target: target(fields) });
  const validate = (...Activities) => send('POST', 'Validate', { Activities });
  return { send, book, stored, reschedule, validate, target };
}
const scheduled = ({ status, json }) => [status, json.ValidationResult, json.Notifications];
const accepted = (ActivityId) => [200, { ValidationSuccess: true, ActivityId, TraceInfo: null }, []];

test('a busy required, organizing or optional attendee is no conflict', async (t) => {
  const { send, book, stored, reschedule, validate, target } = await start(t);
  for (const [index, mask] of [5, 7, 6, null].entries()) {
    const [busy, other] = [id(100 + index * 2), id(101 + index * 2)];
    assert.deepEqual(scheduled(await book(busy, mask)), accepted(busy));
    assert.equal((await send('PATCH', `appointments(${busy})`, { statecode: 3, statuscode: 5 })).status, 204);
    assert.deepEqual(scheduled(await book(other, mask)), accepted(other));
    assert.deepEqual(scheduled(await reschedule({ activityid: other, ...LATER })), accepted(other));
    assert.equal(Date.parse(stored(other).scheduledstart), Date.parse(LATER.scheduledstart));
    const answer = await validate(target({ activityid: other, ...SLOT }));
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(answer.json.Result, [
      { ValidationSuccess: true, ActivityId: other, TraceInfo: { ErrorInfoList: [] } },
    ]);
  }
});

test('Validate reads the times of the request and names what is missing', async (t) => {
  const { book, validate, target } = await start(t);
  await book(id(1), 5);
  assert.deepEqual(refusal(await validate(target(SLOT))), [400, '0x80040203', 'activityid']);
  for (const activityid of [id(1), id(99)])
    assert.deepEqual(refusal(await validate(target({ activityid }))), [400, '0x80040203', 'scheduledstart']);
  const reversed = { scheduledstart: '2027-04-26T00:00:00Z', scheduledend: '2027-04-25T00:00:00Z' };
  assert.deepEqual(refusal(await validate(target({ activityid: id(1), ...reversed }))), [
    400,
    '0x80040203',
    'TimeInterval start time should be before end time. Start: 04/26/2027 00:00:00, End: 04/25/2027 00:00:00',
  ]);
  assert.deepEqual(refusal(await validate()), noProcessor('activitypointer'));
  assert.deepEqual(
    refusal(await validate({ '@odata.type': `#${CRM}.task`, activityid: id(1), ...SLOT })),
    noProcessor('task'),
  );
});

test('Reschedule refuses an end before the start and an absent row, and stores a subject alone', async (t) => {
  const { book, stored, reschedule } = await start(t);
  await book(id(1), 5);
  const before = structuredClone(stored(id(1)));
  for (const times of [
    { scheduledstart: SLOT.scheduledend, scheduledend: SLOT.scheduledstart },
    { scheduledstart: LATER.scheduledstart },
  ])
    assert.deepEqual(refusal(await reschedule({ activityid: id(1), ...times })), [
      400,
      '0x80040203',
      'scheduled start must be less than or equal to scheduled end',
    ]);
  assert.deepEqual(stored(id(1)), before);
  assert.deepEqual(scheduled(await reschedule({ activityid: id(1), subject: 'Renamed' })), accepted(id(1)));
  assert.deepEqual([stored(id(1)).subject, stored(id(1)).scheduledstart], ['Renamed', before.scheduledstart]);
  assert.deepEqual(refusal(await reschedule({ activityid: id(99), ...LATER })), [
    404,
    '0x80040217',
    `Entity 'appointment' With Id = ${id(99)} Does Not Exist`,
  ]);
});
