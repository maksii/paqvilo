// @test-kind observation: live cov10-writes/1797692952815 (an email's parties bound to an existing account and contact, a party-replacing PATCH, a task re-regarded and cleared, a closed task, binds on a polymorphic lookup's own name), on invented rows
// What the platform does with the parties of an activity beyond the caller's own: the addresses of account and contact
// parties, the label order of a record's collection of parties, the Owner party read by table alone, the Regarding party
// that follows the regarding row, the parties that go with a deleted activity, a closed activity's end, the activity
// view's type column and the owner navigation of an activity table, and a bind on a lookup's own name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { callerParties } from '../lib/dataverse-activity-parties.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000b0';
const SECRET = 'PAQVILO_ACTIVITY_PARTIES_R10_TEST_SECRET';
const CONTACT = '20000000-0000-4000-8000-0000000000b1';
const OTHER_CONTACT = '20000000-0000-4000-8000-0000000000b2';
const ACCOUNT = '20000000-0000-4000-8000-0000000000b3';
const EMAIL = '30000000-0000-4000-8000-0000000000b1';
const TASK = '30000000-0000-4000-8000-0000000000b2';
const ANNOTATED = { Prefer: 'odata.include-annotations="*"' };
const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const NAVIGATION = '@Microsoft.Dynamics.CRM.associatednavigationproperty';
const LOGICAL = '@Microsoft.Dynamics.CRM.lookuplogicalname';

async function start(t) {
  const state = emptyState();
  state.tables.contact = [
    {
      contactid: CONTACT,
      firstname: 'Ada',
      lastname: 'Invented',
      fullname: 'Ada Invented',
      emailaddress1: 'ada@example.invalid',
    },
    { contactid: OTHER_CONTACT, firstname: 'Bo', lastname: 'Invented' },
  ];
  state.tables.account = [{ accountid: ACCOUNT, name: 'Invented Ltd', emailaddress1: 'ltd@example.invalid' }];
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state });
  const send = jsonRequests(client);
  const me = (await send('GET', 'WhoAmI')).json.UserId;
  const user = client.store.state.tables.systemuser.find((row) => row.systemuserid === me);
  user.internalemailaddress = 'invented-user@example.invalid';
  return { ...client, send, me };
}

const partiesOf = async (send, id) =>
  (
    await send('GET', `activityparties?$select=participationtypemask,_partyid_value&$filter=_activityid_value eq ${id}`)
  ).json.value
    .map((party) => [party.participationtypemask, party._partyid_value])
    .sort((a, b) => a[0] - b[0]);

test('an email to an account and a contact addresses them by their email and keeps its parties in label order', async (t) => {
  const { send, me } = await start(t);
  const created = await send(
    'POST',
    'emails',
    {
      activityid: EMAIL,
      subject: 'invented email',
      email_activity_parties: [
        { 'partyid_systemuser@odata.bind': `/systemusers(${me})`, participationtypemask: 1 },
        { 'partyid_account@odata.bind': `/accounts(${ACCOUNT})`, participationtypemask: 2 },
        { 'partyid_contact@odata.bind': `/contacts(${CONTACT})`, participationtypemask: 3 },
      ],
    },
    { Prefer: 'return=representation' },
  );
  assert.equal(created.status, 201);
  // The To party is the account: torecipients names its emailaddress1 (writes.r10-email-party-resolved-record).
  assert.equal(created.json.torecipients, 'ltd@example.invalid;');
  assert.equal(created.json.sender, 'invented-user@example.invalid');
  // The record's collection orders the choice by its label; the Owner party names its user by table alone and a user
  // party has no navigation (.parties).
  const parties = await send(
    'GET',
    `emails(${EMAIL})/email_activity_parties?$select=participationtypemask,_partyid_value,addressused&$orderby=participationtypemask`,
    undefined,
    ANNOTATED,
  );
  assert.equal(parties.status, 200);
  const shape = (party) => [
    party.participationtypemask,
    party.addressused,
    party[`_partyid_value${FORMATTED}`] ?? null,
    party[`_partyid_value${NAVIGATION}`] ?? null,
    party[`_partyid_value${LOGICAL}`],
  ];
  const userName = parties.json.value.find((party) => party.participationtypemask === 1)[`_partyid_value${FORMATTED}`];
  assert.equal(typeof userName, 'string');
  assert.deepEqual(parties.json.value.map(shape), [
    [3, 'ada@example.invalid', 'Ada Invented', 'partyid_contact', 'contact'],
    [9, null, null, null, 'systemuser'],
    [1, 'invented-user@example.invalid', userName, null, 'systemuser'],
    [2, 'ltd@example.invalid', 'Invented Ltd', 'partyid_account', 'account'],
  ]);
  // A PATCH of the collection makes the contact the only recipient: torecipients names its address, no sender (.patch,
  // .patch.read).
  const patched = await send('PATCH', `emails(${EMAIL})`, {
    email_activity_parties: [{ 'partyid_contact@odata.bind': `/contacts(${CONTACT})`, participationtypemask: 2 }],
  });
  assert.equal(patched.status, 204);
  const read = await send('GET', `emails(${EMAIL})?$select=torecipients,sender`);
  assert.equal(read.json.torecipients, 'ada@example.invalid;');
  assert.equal(read.json.sender, null);
  // The parties go with the email; the contact and the account stay as they were (.delete.parties, .delete.contact,
  // .delete.account).
  assert.equal((await send('DELETE', `emails(${EMAIL})`)).status, 204);
  assert.deepEqual(await partiesOf(send, EMAIL), []);
  const contact = await send('GET', `contacts(${CONTACT})?$select=emailaddress1`);
  assert.equal(contact.json.emailaddress1, 'ada@example.invalid');
  const account = await send('GET', `accounts(${ACCOUNT})?$select=emailaddress1`);
  assert.equal(account.json.emailaddress1, 'ltd@example.invalid');
});

// @test-kind contract: typed activity references keep the email's parties independent of other tables sharing its ID
test('a matching phone call ID neither supplies email recipients nor loses parties when the email changes', async (t) => {
  const { send, me } = await start(t);
  const call = await send('POST', 'phonecalls', {
    activityid: EMAIL,
    subject: 'Call',
    'regardingobjectid_contact@odata.bind': `/contacts(${CONTACT})`,
    phonecall_activity_parties: [{ participationtypemask: 2, addressused: 'call@example.invalid' }],
  });
  assert.equal(call.status, 204);
  const callParties = async () => {
    const answer = await send(
      'GET',
      `phonecalls(${EMAIL})/phonecall_activity_parties?$select=participationtypemask,addressused,_partyid_value`,
    );
    assert.equal(answer.status, 200);
    return answer.json.value
      .map((party) => [party.participationtypemask, party.addressused, party._partyid_value])
      .sort((a, b) => a[0] - b[0]);
  };
  const before = await callParties();
  assert.deepEqual(before, [
    [2, 'call@example.invalid', null],
    [8, null, CONTACT],
    [9, null, me],
  ]);
  const email = await send('POST', 'emails', {
    activityid: EMAIL,
    subject: 'Mail',
    email_activity_parties: [{ participationtypemask: 2, addressused: 'mail@example.invalid' }],
  });
  assert.equal(email.status, 204);
  const path = `emails(${EMAIL})`;
  assert.equal((await send('GET', path + '?$select=torecipients')).json.torecipients, 'mail@example.invalid;');
  const patched = await send('PATCH', path, {
    email_activity_parties: [],
    'regardingobjectid_contact@odata.bind': `/contacts(${OTHER_CONTACT})`,
  });
  assert.equal(patched.status, 204);
  const read = await send('GET', path + '?$select=torecipients,_regardingobjectid_value');
  assert.equal(read.json.torecipients, null);
  assert.equal(read.json._regardingobjectid_value, OTHER_CONTACT);
  assert.deepEqual(await callParties(), before);
});

// @test-kind compatibility: legacy stored party rows can carry a bare activity ID without a table
test('untyped activity references still match by ID while typed references require a matching table', () => {
  const bare = { activityid: EMAIL, participationtypemask: 2 };
  const wrapped = { activityid: { id: EMAIL }, participationtypemask: 2 };
  const phone = { activityid: { id: EMAIL, logicalName: 'PhoneCall' }, participationtypemask: 2 };
  const annotated = {
    activityid: { value: EMAIL },
    [`_activityid_value${LOGICAL}`]: 'email',
    participationtypemask: 2,
  };
  const store = { state: { tables: { activityparty: [bare, wrapped, phone, annotated] } } };
  assert.deepEqual(callerParties(store, EMAIL), [bare, wrapped, phone, annotated]);
  assert.deepEqual(callerParties(store, EMAIL, 'email'), [bare, wrapped, annotated]);
  assert.deepEqual(callerParties(store, EMAIL, 'phonecall'), [bare, wrapped, phone]);
  assert.deepEqual(callerParties(store, TASK, 'email'), []);
});

test('a task re-regarded or cleared moves its Regarding party, and a closed task ends', async (t) => {
  const { send, me } = await start(t);
  const created = await send('POST', 'tasks', {
    activityid: TASK,
    subject: 'invented task',
    'regardingobjectid_contact@odata.bind': `/contacts(${CONTACT})`,
  });
  assert.equal(created.status, 204);
  assert.deepEqual(await partiesOf(send, TASK), [
    [8, CONTACT],
    [9, me],
  ]);
  // writes.r10-activity-reregard-parties: the Regarding party follows the new row, the Owner party stays.
  await send('PATCH', `tasks(${TASK})`, { 'regardingobjectid_contact@odata.bind': `/contacts(${OTHER_CONTACT})` });
  assert.deepEqual(await partiesOf(send, TASK), [
    [8, OTHER_CONTACT],
    [9, me],
  ]);
  // .pointers: a row of the view's collection names its type, last, whatever the selection.
  const pointers = await send(
    'GET',
    `activitypointers?$filter=_regardingobjectid_value eq ${OTHER_CONTACT}&$select=subject`,
  );
  assert.deepEqual(Object.keys(pointers.json.value[0]), [
    '@odata.type',
    '@odata.etag',
    'subject',
    'activityid',
    'activitytypecode',
  ]);
  assert.equal(pointers.json.value[0].activitytypecode, 'task');
  // .clear: no regarding row, no Regarding party.
  await send('PATCH', `tasks(${TASK})`, { 'regardingobjectid_contact@odata.bind': null });
  assert.deepEqual(await partiesOf(send, TASK), [[9, me]]);
  // writes.r10-task-closed-readback: an open task has no end; closing it ends it at the update's time, and a later
  // update keeps that end. The owner lookup navigates ownerid_task.
  const fields = `tasks(${TASK})?$select=actualend,modifiedon,_ownerid_value`;
  const open = await send('GET', fields, undefined, ANNOTATED);
  assert.equal(open.json.actualend, null);
  assert.equal(open.json[`_ownerid_value${NAVIGATION}`], 'ownerid_task');
  assert.equal((await send('PATCH', `tasks(${TASK})`, { statecode: 1, statuscode: 5 })).status, 204);
  const closed = await send('GET', fields);
  assert.equal(closed.json.actualend, closed.json.modifiedon);
  await send('PATCH', `tasks(${TASK})`, { subject: 'invented task, closed' });
  assert.equal((await send('GET', fields)).json.actualend, closed.json.actualend);
  // The parties go with the task.
  assert.equal((await send('DELETE', `tasks(${TASK})`)).status, 204);
  assert.deepEqual(await partiesOf(send, TASK), []);
});

test('a bind on a polymorphic lookup by its own name is an undeclared property', async (t) => {
  const { send } = await start(t);
  const undeclared = (name) =>
    `An undeclared property '${name}' which only has property annotations in the payload but no property value was found in the payload. In OData, only declared navigation properties and declared named streams can be represented as properties without values.`;
  // writes.r10-polymorphic-bind-without-suffix and its .task: 400 0x80048d19, nothing written.
  for (const [set, name, body] of [
    ['annotations', 'objectid', { subject: 'invented note' }],
    ['tasks', 'regardingobjectid', { subject: 'invented task' }],
  ]) {
    const answer = await send('POST', set, { ...body, [`${name}@odata.bind`]: `/contacts(${CONTACT})` });
    assert.equal(answer.status, 400);
    assert.equal(answer.json.error.code, '0x80048d19');
    assert.ok(answer.json.error.message.includes(undeclared(name)), answer.json.error.message);
    assert.deepEqual((await send('GET', `${set}?$select=subject`)).json.value, []);
  }
});
