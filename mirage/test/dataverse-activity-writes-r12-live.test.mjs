// @test-kind observation: live cov12-writes/1797712228306 (notes emptied by PATCH, note reads naming their object, absent note DELETEs, attachment block commits naming an existing attachment, upsert-create PATCHes and POSTs of emails and tasks with parties), on invented rows
// What the platform does with a note whose file a PATCH removes, the type column a note read brings with its object, a note
// DELETE of a row that is gone, an attachment block commit whose Target lacks its activity and the answer of one that has it,
// and the parties of an email or a task written through its collection of parties by a POST or an upsert-create PATCH.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000c2';
const SECRET = 'PAQVILO_ACTIVITY_WRITES_R12_TEST_SECRET';
const CONTACT = '20000000-0000-4000-8000-0000000000c2';
const NOTE = '30000000-0000-4000-8000-0000000000c1';
const EMAIL = '30000000-0000-4000-8000-0000000000c2';
const ATTACHMENT = '30000000-0000-4000-8000-0000000000c3';
const ABSENT_USER = '30000000-0000-4000-8000-0000000000cf';
const CRM = 'Microsoft.Dynamics.CRM.';
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const fault = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];

async function start(t) {
  const state = emptyState();
  state.tables.contact = [{ contactid: CONTACT, firstname: 'Ada', lastname: 'Invented' }];
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state });
  const send = jsonRequests(client);
  const me = (await send('GET', 'WhoAmI')).json.UserId;
  return { ...client, send, me };
}

const partiesOf = async (send, id) =>
  (
    await send(
      'GET',
      `activityparties?$select=participationtypemask,_partyid_value,addressused&$filter=_activityid_value eq ${id}`,
    )
  ).json.value
    .map((party) => [party.participationtypemask, party.addressused])
    .sort((a, b) => a[0] - b[0]);

const NOTE_READ = 'subject,filename,filesize,mimetype,documentbody,isdocument,_objectid_value';

test('a PATCH that empties a note body leaves no document of size 0; one that clears the name alone keeps it', async (t) => {
  const { send } = await start(t);
  const note = (id, name) =>
    send('POST', 'annotations', {
      annotationid: id,
      subject: 'invented note',
      'objectid_contact@odata.bind': `/contacts(${CONTACT})`,
      documentbody: b64('original'),
      filename: name,
      mimetype: 'text/plain',
    });
  const read = async (id) => (await send('GET', `annotations(${id})?$select=${NOTE_READ}`)).json;
  const cases = [
    [{ documentbody: null, filename: null, mimetype: null }, [0, false, null, null]],
    [{ documentbody: null }, [0, false, 'body.txt', 'text/plain']],
    [{ documentbody: '' }, [0, false, 'body.txt', 'text/plain']],
    [{ filename: null }, [8, true, null, 'text/plain']],
    [{ mimetype: null }, [8, true, 'body.txt', null]],
  ];
  for (const [n, [body, expected]] of cases.entries()) {
    const id = `30000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
    assert.equal((await note(id, 'body.txt')).status, 204);
    assert.equal((await send('PATCH', `annotations(${id})`, body, { 'If-Match': '*' })).status, 204);
    const after = await read(id);
    // writes.r12-note-attachment-removed-by-patch, .documentbody, .empty-body, .filename and .mimetype .after
    assert.deepEqual(
      [after.filesize, after.isdocument, after.filename, after.mimetype],
      expected,
      JSON.stringify(body),
    );
  }
});

// writes.r12-note-blocks-update-existing.no-file, .columns and .same-name
test('a block commit attaches a document to an existing note and updates only the supplied note columns', async (t) => {
  const { send } = await start(t);
  const target = { '@odata.type': `${CRM}annotation`, annotationid: NOTE };
  const created = await send('POST', 'annotations', {
    annotationid: NOTE,
    subject: 'original',
    notetext: 'first',
    'objectid_contact@odata.bind': `/contacts(${CONTACT})`,
  });
  assert.equal(created.status, 204);
  const file = { filename: 'file.txt', mimetype: 'text/plain' };
  const changed = { subject: 'updated', notetext: 'second' };
  for (const [columns, content, subject, note] of [
    [file, 'file added', 'original', 'first'],
    [{ ...file, ...changed }, 'file replaced', 'updated', 'second'],
    [{}, 'keep name', 'updated', 'second'],
  ]) {
    const init = await send('POST', 'InitializeAnnotationBlocksUpload', { Target: target });
    assert.equal(init.status, 200);
    const FileContinuationToken = init.json.FileContinuationToken;
    const BlockId = b64('block-1');
    const upload = await send('POST', 'UploadBlock', { BlockId, BlockData: b64(content), FileContinuationToken });
    assert.equal(upload.status, 204);
    const answer = await send('POST', 'CommitAnnotationBlocksUpload', {
      Target: { ...target, ...columns },
      BlockList: [BlockId],
      FileContinuationToken,
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.json.AnnotationId, NOTE);
    assert.equal(answer.json.FileSizeInBytes, content.length);
    const read = await send('GET', `annotations(${NOTE})?$select=${NOTE_READ},notetext`);
    assert.equal(read.status, 200);
    assert.deepEqual(
      (NOTE_READ + ',notetext').split(',').map((key) => read.json[key]),
      [subject, file.filename, content.length, file.mimetype, b64(content), true, CONTACT, note],
    );
  }
});

test('a note read that names its object also answers the object table; one that does not, does not', async (t) => {
  const { send } = await start(t);
  const created = await send('POST', 'annotations', {
    annotationid: NOTE,
    subject: 'invented note',
    'objectid_contact@odata.bind': `/contacts(${CONTACT})`,
  });
  assert.equal(created.status, 204);
  // Every note read of writes.r12-note-blocks-update-existing: objecttypecode right after filesize, in column order.
  const named = await send('GET', `annotations(${NOTE})?$select=subject,filesize,_objectid_value`);
  assert.equal(named.status, 200);
  assert.equal(named.json.objecttypecode, 'contact');
  const keys = Object.keys(named.json).filter((key) => !key.startsWith('@'));
  assert.ok(keys.indexOf('objecttypecode') > keys.indexOf('filesize'), keys.join(','));
  assert.match(named.json['@odata.context'], /annotations\(subject,filesize,_objectid_value\)\/\$entity$/);
  const listed = await send('GET', `annotations?$select=subject,_objectid_value&$filter=annotationid eq ${NOTE}`);
  assert.equal(listed.json.value[0].objecttypecode, 'contact');
  // .count reads name no object and answer none.
  const plain = await send('GET', `annotations?$select=annotationid,subject&$filter=annotationid eq ${NOTE}`);
  assert.equal(Object.hasOwn(plain.json.value[0], 'objecttypecode'), false);
});

test('a DELETE of a note that is gone answers 204, and its read still 404', async (t) => {
  const { send } = await start(t);
  assert.equal((await send('POST', 'annotations', { annotationid: NOTE, subject: 'invented note' })).status, 204);
  assert.equal((await send('DELETE', `annotations(${NOTE})`)).status, 204);
  // cleanup.note4 after cleanup.freshNote: the second DELETE of the same note answers 204.
  assert.equal((await send('DELETE', `annotations(${NOTE})`)).status, 204);
  assert.equal((await send('GET', `annotations(${NOTE})?$select=subject`)).status, 404);
});

test('an attachment block commit needs its activity in the Target, and answers its size before its id', async (t) => {
  const { send } = await start(t);
  assert.equal((await send('POST', 'emails', { activityid: EMAIL, subject: 'carrier' })).status, 204);
  const pointer = { 'objectid_activitypointer@odata.bind': `/activitypointers(${EMAIL})`, objecttypecode: 'email' };
  const created = await send('POST', 'activitymimeattachments', {
    activitymimeattachmentid: ATTACHMENT,
    ...pointer,
    filename: 'original.txt',
    mimetype: 'text/plain',
    body: b64('original'),
  });
  assert.equal(created.status, 204);
  const upload = async (Target) => {
    const init = await send('POST', 'InitializeAttachmentBlocksUpload', { Target });
    assert.equal(init.status, 200);
    const token = init.json.FileContinuationToken;
    const block = b64('block-1');
    const sent = await send('POST', 'UploadBlock', {
      BlockId: block,
      BlockData: b64('replacement bytes'),
      FileContinuationToken: token,
    });
    assert.equal(sent.status, 204);
    return send('POST', 'CommitAttachmentBlocksUpload', { Target, BlockList: [block], FileContinuationToken: token });
  };
  // writes.r12-note-blocks-update-existing.attachment: a Target naming the attachment, without its activity.
  const existing = await upload({
    '@odata.type': `${CRM}activitymimeattachment`,
    activitymimeattachmentid: ATTACHMENT,
    filename: 'replaced.txt',
  });
  assert.deepEqual(fault(existing), [
    400,
    '0x80040203',
    'The attachment cannot be saved. The ObjectTypeCode and ObjectID are missing.',
  ]);
  const kept = await send('GET', `activitymimeattachments(${ATTACHMENT})?$select=filename,filesize`);
  assert.deepEqual([kept.json.filename, kept.json.filesize], ['original.txt', 8]);
  // .attachment.fresh: the answer names the size first.
  const fresh = await upload({ '@odata.type': `${CRM}activitymimeattachment`, ...pointer, filename: 'fresh.txt' });
  assert.equal(fresh.status, 200);
  assert.deepEqual(
    Object.keys(fresh.json).filter((key) => !key.startsWith('@')),
    ['FileSizeInBytes', 'ActivityMimeAttachmentId'],
  );
  assert.equal(fresh.json.FileSizeInBytes, 17);
});

test('an email written with parties drops those of no accepted type, by POST or upsert-create PATCH', async (t) => {
  const { send } = await start(t);
  const ids = ['01', '02', '03', '04'].map((n) => `30000000-0000-4000-8000-0000000002${n}`);
  const parties = [
    { participationtypemask: 2, addressused: 'to@example.invalid' },
    { participationtypemask: 99, addressused: 'mask@example.invalid' },
    { addressused: 'nomask@example.invalid' },
  ];
  // writes.r12-activity-upsert-create-with-parties, .invalid-mask, .invalid-no-mask: PATCH without If-Match creates.
  const patched = await send('PATCH', `emails(${ids[0]})`, { subject: 'upsert', email_activity_parties: parties });
  assert.equal(patched.status, 204);
  // ... and their .post twins.
  const posted = await send('POST', 'emails', { activityid: ids[1], subject: 'post', email_activity_parties: parties });
  assert.equal(posted.status, 204);
  for (const id of ids.slice(0, 2)) {
    assert.deepEqual(await partiesOf(send, id), [
      [2, 'to@example.invalid'],
      [9, null],
    ]);
    const read = await send('GET', `emails(${id})?$select=torecipients`);
    assert.equal(read.json.torecipients, 'to@example.invalid;');
  }
  // .invalid-mask alone: the email keeps its Owner party only.
  assert.equal(
    (await send('PATCH', `emails(${ids[2]})`, { subject: 'mask', email_activity_parties: [parties[1]] })).status,
    204,
  );
  assert.deepEqual(await partiesOf(send, ids[2]), [[9, null]]);
  // .invalid-absent-user and its .post: a party bound to a user that is not there, named by the table's schema name; the
  // upsert-create PATCH creates no email.
  const absent = [{ 'partyid_systemuser@odata.bind': `/systemusers(${ABSENT_USER})`, participationtypemask: 2 }];
  const message = `Entity 'SystemUser' With Id = ${ABSENT_USER} Does Not Exist`;
  assert.deepEqual(fault(await send('PATCH', `emails(${ids[3]})`, { subject: 'x', email_activity_parties: absent })), [
    404,
    '0x80040217',
    message,
  ]);
  assert.equal((await send('GET', `emails(${ids[3]})?$select=subject`)).status, 404);
  const post = await send('POST', 'emails', { activityid: ids[3], subject: 'x', email_activity_parties: absent });
  assert.deepEqual(fault(post), [404, '0x80040217', message]);
});

async function failedPartyReplacement(t, existing) {
  const { send } = await start(t);
  const path = `emails(${EMAIL})`;
  const read = () => send('GET', path + '?$select=subject,torecipients');
  const party = { participationtypemask: 2, addressused: 'original@example.invalid' };
  if (existing) {
    const seed = await send('POST', 'emails', {
      activityid: EMAIL,
      subject: 'original',
      email_activity_parties: [party],
    });
    assert.equal(seed.status, 204);
  }
  const before = await read();
  assert.equal(before.status, existing ? 200 : 404);
  const originalParties = await partiesOf(send, EMAIL);
  assert.deepEqual(
    originalParties,
    existing
      ? [
          [2, party.addressused],
          [9, null],
        ]
      : [],
  );

  // The second insert fails after the parent write, removal of any old recipients and first insert.
  const next = {
    ...party,
    activitypartyid: '30000000-0000-4000-8000-0000000003d0',
    addressused: 'new@example.invalid',
  };
  const patch = (parties) =>
    send('PATCH', path, { subject: 'updated', email_activity_parties: parties }, existing ? { 'If-Match': '*' } : {});
  const refused = await patch([next, next]);
  assert.deepEqual([refused.status, refused.json.error.code], [412, '0x80040237']);
  const after = await read();
  assert.equal(after.status, before.status);
  if (existing) assert.deepEqual(after.json, before.json);
  assert.deepEqual(await partiesOf(send, EMAIL), originalParties);

  // The failed write must leave the new party id available for a valid request.
  assert.equal((await patch([next])).status, 204);
  const saved = await read();
  assert.equal(saved.status, 200);
  assert.equal(saved.json.subject, 'updated');
  assert.equal(saved.json.torecipients, 'new@example.invalid;');
  assert.deepEqual(await partiesOf(send, EMAIL), [
    [2, next.addressused],
    [9, null],
  ]);
}

// @test-kind contract: a late party failure rolls back the existing activity, its version and its original parties
test('a rejected party replacement leaves the existing email unchanged', (t) => failedPartyReplacement(t, true));

// @test-kind contract: an upsert and the parties it creates are one atomic store mutation
test('a rejected party replacement leaves no new email or parties', (t) => failedPartyReplacement(t, false));

test('a task written with parties creates them as rows: a PATCH refuses them, a POST checks each party', async (t) => {
  const { send, me } = await start(t);
  const ids = ['01', '02', '03', '04'].map((n) => `30000000-0000-4000-8000-0000000003${n}`);
  const party = { participationtypemask: 2, addressused: 'task@example.invalid' };
  // writes.r12-activity-upsert-create-with-parties.task.party and .task.invalid-mask: the PATCH creates no task.
  for (const written of [party, { ...party, participationtypemask: 99 }]) {
    const patched = await send('PATCH', `tasks(${ids[0]})`, { subject: 'task', task_activity_parties: [written] });
    assert.deepEqual(fault(patched), [400, '0x80060888', 'Deep update of navigation properties is not allowed.']);
  }
  assert.equal((await send('GET', `tasks(${ids[0]})?$select=subject`)).status, 404);
  // .task.invalid-mask.post: the type is checked against the option set first.
  const ranged = await send('POST', 'tasks', {
    activityid: ids[1],
    subject: 'task',
    task_activity_parties: [{ ...party, participationtypemask: 99 }],
  });
  assert.deepEqual(fault(ranged), [
    400,
    '0x8004431a',
    "A validation error occurred. The value 99 of 'participationtypemask' on record of type 'activityparty' is outside the valid range. Accepted Values: 1,2,3,4,5,6,7,8,9,10,11,12,13",
  ]);
  // .task.party.post: a party that names no row leaves its table empty.
  const unnamed = await send('POST', 'tasks', { activityid: ids[2], subject: 'task', task_activity_parties: [party] });
  assert.deepEqual(fault(unnamed), [
    400,
    '0x80040200',
    "Attribute 'partyobjecttypecode' cannot be NULL. Source: RequiredFieldValidator.ValidateForCreate, Context: Field is null during Create operation",
  ]);
  for (const id of ids.slice(1, 3)) assert.equal((await send('GET', `tasks(${id})?$select=subject`)).status, 404);
  // .task: a task without parties is created by the upsert, with its Owner party.
  assert.equal((await send('PATCH', `tasks(${ids[3]})`, { subject: 'task' })).status, 204);
  const owner = await send(
    'GET',
    `activityparties?$select=participationtypemask,_partyid_value&$filter=_activityid_value eq ${ids[3]}`,
  );
  assert.deepEqual(
    owner.json.value.map((row) => [row.participationtypemask, row._partyid_value]),
    [[9, me]],
  );
});
