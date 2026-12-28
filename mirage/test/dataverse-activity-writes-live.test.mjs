// @test-kind observation: live cov9-writes/1797673579065 (tasks, emails and their parties, activitypointers, email attachments and their block messages, a table created with activities), on invented rows and an invented table
// What the platform does around an activity a Web API caller writes: its type columns and parties, an email's addresses and
// a PATCH that replaces its parties, the typed activitypointers rows, an attachment's platform values and refusals, the block
// messages of an attachment, the DELETE answers of rows that are gone, and the relationships of a table with activities.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000a9';
const SECRET = 'PAQVILO_ACTIVITY_WRITES_TEST_SECRET';
const CONTACT = '20000000-0000-4000-8000-0000000000a9';
const TASK = '30000000-0000-4000-8000-0000000000a1';
const BARE_TASK = '30000000-0000-4000-8000-0000000000a2';
const EMAIL = '30000000-0000-4000-8000-0000000000a3';
const MISSING = '30000000-0000-4000-8000-0000000000af';
const ANNOTATED = { Prefer: 'odata.include-annotations="*"' };
const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const NAVIGATION = '@Microsoft.Dynamics.CRM.associatednavigationproperty';
const LOGICAL = '@Microsoft.Dynamics.CRM.lookuplogicalname';
const CRM = 'Microsoft.Dynamics.CRM.';
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

async function start(t) {
  const state = emptyState();
  state.tables.contact = [{ contactid: CONTACT, firstname: 'Ada', lastname: 'Invented' }];
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state });
  const send = jsonRequests(client);
  const me = (await send('GET', 'WhoAmI')).json.UserId;
  const user = client.store.state.tables.systemuser.find((row) => row.systemuserid === me);
  user.internalemailaddress = 'invented-user@example.invalid';
  return { ...client, send, me };
}

const fault = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
const partiesOf = async (send, id) =>
  (
    await send(
      'GET',
      `activityparties?$select=participationtypemask,_partyid_value,addressused&$filter=_activityid_value eq ${id}`,
    )
  ).json.value
    .map((party) => [party.participationtypemask, party._partyid_value, party.addressused])
    .sort((a, b) => a[0] - b[0]);

test('a task created regarding a contact is a typed activity with its owner and regarding parties', async (t) => {
  const { send, me } = await start(t);
  const created = await send(
    'POST',
    'tasks',
    {
      activityid: TASK,
      subject: 'invented task',
      scheduledend: '2030-01-31T12:00:00Z',
      'regardingobjectid_contact@odata.bind': `/contacts(${CONTACT})`,
    },
    { Prefer: 'return=representation' },
  );
  assert.equal(created.status, 201);
  // An end without a start starts the task at its end; the window lasts 0 minutes (writes.r9-task-create-regarding-contact).
  assert.equal(created.json.activitytypecode, 'task');
  assert.equal(created.json.isregularactivity, true);
  assert.equal(created.json.scheduledstart, '2030-01-31T12:00:00Z');
  assert.equal(created.json.scheduleddurationminutes, 0);
  assert.equal(created.json.timezoneruleversionnumber, 4);
  assert.deepEqual(await partiesOf(send, TASK), [
    [8, CONTACT, null],
    [9, me, null],
  ]);
  // A task names no regarding type column (.read: 400 for $select=regardingobjecttypecode).
  const typed = await send('GET', `tasks(${TASK})?$select=subject,regardingobjecttypecode`);
  assert.deepEqual(fault(typed), [
    400,
    '0x80060888',
    `Could not find a property named 'regardingobjecttypecode' on type '${CRM}task'.`,
  ]);
  // The view's rows carry their type, and a row read by its key is in the type's context (.pointer, .pointers).
  const pointer = await send('GET', `activitypointers(${TASK})?$select=activitytypecode,subject`);
  assert.equal(pointer.status, 200);
  assert.match(
    pointer.json['@odata.context'],
    /#activitypointers\/Microsoft\.Dynamics\.CRM\.task\(activitytypecode,subject\)\/\$entity$/,
  );
  assert.equal(pointer.json['@odata.type'], `#${CRM}task`);
  const pointers = await send('GET', `activitypointers?$select=subject&$filter=_regardingobjectid_value eq ${CONTACT}`);
  assert.deepEqual(
    pointers.json.value.map((row) => [row['@odata.type'], row.activityid]),
    [[`#${CRM}task`, TASK]],
  );
  // A task without dates has no time-zone rule (.item-form: the created and modified stamps imply none).
  const bare = await send(
    'POST',
    'tasks',
    { activityid: BARE_TASK, subject: 'no dates' },
    { Prefer: 'return=representation' },
  );
  assert.equal(bare.status, 201);
  assert.equal(bare.json.timezoneruleversionnumber, null);
  assert.equal(bare.json.scheduledstart, null);
});

test('an email draft keeps its parties as addresses, and a PATCH of its parties replaces the caller ones', async (t) => {
  const { send, me } = await start(t);
  const created = await send(
    'POST',
    'emails',
    {
      activityid: EMAIL,
      subject: 'invented email',
      description: 'plain draft',
      email_activity_parties: [
        { 'partyid_systemuser@odata.bind': `/systemusers(${me})`, participationtypemask: 1 },
        { addressused: 'to@example.invalid', participationtypemask: 2 },
      ],
    },
    { Prefer: 'return=representation' },
  );
  assert.equal(created.status, 201);
  assert.equal(created.json.torecipients, 'to@example.invalid;');
  assert.equal(created.json.sender, 'invented-user@example.invalid');
  assert.equal(created.json.isunsafe, 0);
  assert.equal(created.json.attachmentcount, 0);
  assert.equal(
    created.json.safedescription,
    '<html>\r\n<head>\r\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8">\r\n</head>\r\n<body>\r\nplain draft\r\n</body>\r\n</html>\r\n',
  );
  assert.deepEqual(await partiesOf(send, EMAIL), [
    [1, me, 'invented-user@example.invalid'],
    [2, null, 'to@example.invalid'],
    [9, me, null],
  ]);
  // The type column formats as the table's display name (.read).
  const read = await send('GET', `emails(${EMAIL})?$select=activitytypecode`, undefined, ANNOTATED);
  assert.equal(read.json[`activitytypecode${FORMATTED}`], 'Email');
  // .patch-parties: 204; .parties-after: Owner and the new To; .patch-parties.read: the new recipient and no sender.
  const patched = await send('PATCH', `emails(${EMAIL})`, {
    email_activity_parties: [{ addressused: 'other@example.invalid', participationtypemask: 2 }],
  });
  assert.equal(patched.status, 204);
  assert.deepEqual(await partiesOf(send, EMAIL), [
    [2, null, 'other@example.invalid'],
    [9, me, null],
  ]);
  const after = await send('GET', `emails(${EMAIL})?$select=torecipients,sender`);
  assert.equal(after.json.torecipients, 'other@example.invalid;');
  assert.equal(after.json.sender, null);
});

test('an email attachment gets its platform values, and one without its activity or with a missing one is refused', async (t) => {
  const { send } = await start(t);
  assert.equal((await send('POST', 'emails', { activityid: EMAIL, subject: 'carrier' })).status, 204);
  const created = await send(
    'POST',
    'activitymimeattachments',
    {
      'objectid_activitypointer@odata.bind': `/activitypointers(${EMAIL})`,
      objecttypecode: 'email',
      filename: 'invented.bin',
      body: b64('invented bytes'),
    },
    { Prefer: 'return=representation' },
  );
  assert.equal(created.status, 201);
  const row = created.json;
  assert.equal(row.mimetype, 'application/octet-stream');
  assert.equal(row.attachmentnumber, 0);
  assert.equal(row.activitysubject, 'carrier');
  assert.equal(row.overwritetime, '1900-01-01T00:00:00Z');
  assert.match(row._attachmentid_value, /^[0-9a-f-]{36}$/);
  // The table has no audit or state columns (writes.r9-attachment-create-with-body).
  for (const name of ['createdon', '_createdby_value', 'statecode', 'statuscode'])
    assert.equal(name in row, false, name);
  const read = await send(
    'GET',
    `activitymimeattachments(${row.activitymimeattachmentid})?$select=objecttypecode,_objectid_value,_attachmentid_value`,
    undefined,
    ANNOTATED,
  );
  assert.equal(read.json[`objecttypecode${FORMATTED}`], 'Email');
  assert.equal(read.json[`_objectid_value${FORMATTED}`], undefined);
  assert.equal(read.json[`_objectid_value${LOGICAL}`], 'email');
  assert.equal(read.json[`_attachmentid_value${NAVIGATION}`], 'attachmentid');
  assert.equal(read.json[`_attachmentid_value${LOGICAL}`], 'attachment');
  // An empty body is no body (.zero-bytes); a row without one keeps no MIME type (blocks-round-trip.no-body.create).
  const empty = await send(
    'POST',
    'activitymimeattachments',
    { 'objectid_email@odata.bind': `/emails(${EMAIL})`, objecttypecode: 'email', filename: 'empty.txt', body: '' },
    { Prefer: 'return=representation' },
  );
  assert.equal(empty.status, 201);
  assert.deepEqual([empty.json.body, empty.json.filesize], [null, 0]);
  const none = await send(
    'POST',
    'activitymimeattachments',
    { 'objectid_email@odata.bind': `/emails(${EMAIL})`, objecttypecode: 'email', filename: 'none.txt' },
    { Prefer: 'return=representation' },
  );
  assert.deepEqual([none.json.mimetype, none.json.filesize], [null, 0]);
  // .no-object and .absent-parent.
  assert.deepEqual(fault(await send('POST', 'activitymimeattachments', { filename: 'lost.txt', body: b64('x') })), [
    400,
    '0x80040203',
    'The attachment cannot be saved. The ObjectTypeCode and ObjectID are missing.',
  ]);
  const absent = await send('POST', 'activitymimeattachments', {
    'objectid_activitypointer@odata.bind': `/activitypointers(${MISSING})`,
    objecttypecode: 'email',
    filename: 'lost.txt',
    body: b64('x'),
  });
  assert.deepEqual(fault(absent), [404, '0x80040217', `Entity 'email' With Id = ${MISSING} Does Not Exist`]);
  // The attachment service answers for a missing row (writes.r9-attachment-create-with-body.blocked.read).
  const gone = await send('GET', `activitymimeattachments(${MISSING})`, undefined, ANNOTATED);
  assert.equal(gone.status, 404);
  assert.equal(
    gone.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionSourceKey'],
    'Plugin/Microsoft.Crm.ObjectModel.ActivityMimeAttachmentService',
  );
  // A row without bytes has no file to download.
  const download = await send('POST', 'InitializeAttachmentBlocksDownload', {
    Target: {
      '@odata.type': `${CRM}activitymimeattachment`,
      activitymimeattachmentid: none.json.activitymimeattachmentid,
    },
  });
  assert.deepEqual(fault(download), [
    400,
    '0x80072524',
    'Invalid file records found for requested activitymimeattachment',
  ]);
});

test('an attachment upload may start from a Target without an id, and DELETEs of gone rows answer as recorded', async (t) => {
  const { send } = await start(t);
  assert.equal((await send('POST', 'emails', { activityid: EMAIL, subject: 'carrier' })).status, 204);
  const init = await send('POST', 'InitializeAttachmentBlocksUpload', {
    Target: {
      '@odata.type': `${CRM}activitymimeattachment`,
      'objectid_activitypointer@odata.bind': `/activitypointers(${EMAIL})`,
      objecttypecode: 'email',
      filename: 'blocks.txt',
    },
  });
  assert.equal(init.status, 200);
  const token = init.json.FileContinuationToken;
  const id = b64('block-1');
  assert.equal(
    (await send('POST', 'UploadBlock', { BlockId: id, BlockData: b64('block bytes'), FileContinuationToken: token }))
      .status,
    204,
  );
  const commit = await send('POST', 'CommitAttachmentBlocksUpload', {
    Target: {
      '@odata.type': `${CRM}activitymimeattachment`,
      'objectid_activitypointer@odata.bind': `/activitypointers(${EMAIL})`,
      objecttypecode: 'email',
      filename: 'blocks.txt',
    },
    BlockList: [id],
    FileContinuationToken: token,
  });
  assert.equal(commit.status, 200);
  assert.equal(commit.json.FileSizeInBytes, 11);
  const attachment = commit.json.ActivityMimeAttachmentId;
  // The email's delete takes its attachments; a DELETE of one then still answers 204 (cleanup.attachment*), and one of the
  // gone email names the activity base table (cleanup.email0).
  assert.equal((await send('DELETE', `emails(${EMAIL})`)).status, 204);
  assert.equal((await send('GET', `activitymimeattachments(${attachment})`)).status, 404);
  assert.equal((await send('DELETE', `activitymimeattachments(${attachment})`)).status, 204);
  assert.deepEqual(fault(await send('DELETE', `emails(${EMAIL})`)), [
    404,
    '0x80040217',
    `Entity 'ActivityPointer' With Id = ${EMAIL} Does Not Exist`,
  ]);
});

test('a table created with activities relates to each activity table, and its tasks bind through the generated navigation', async (t) => {
  const { send } = await start(t);
  const created = await send('POST', 'EntityDefinitions', {
    SchemaName: 'new_Gadget',
    OwnershipType: 'UserOwned',
    IsActivity: false,
    HasActivities: true,
    HasNotes: false,
    DisplayName: { LocalizedLabels: [{ Label: 'Gadget', LanguageCode: 1033 }] },
    DisplayCollectionName: { LocalizedLabels: [{ Label: 'Gadgets', LanguageCode: 1033 }] },
    Attributes: [
      {
        '@odata.type': `${CRM}StringAttributeMetadata`,
        SchemaName: 'new_Name',
        IsPrimaryName: true,
        MaxLength: 100,
        DisplayName: { LocalizedLabels: [{ Label: 'Name', LanguageCode: 1033 }] },
      },
    ],
  });
  assert.equal(created.status, 204, created.text);
  const relationships = await send(
    'GET',
    "EntityDefinitions(LogicalName='new_gadget')/OneToManyRelationships?$select=SchemaName,ReferencingEntity,ReferencingAttribute,ReferencingEntityNavigationPropertyName",
  );
  const byName = Object.fromEntries(relationships.json.value.map((rel) => [rel.SchemaName, rel]));
  assert.deepEqual(
    ['new_Gadget_Tasks', 'new_Gadget_Emails', 'new_Gadget_ActivityPointers'].map((name) => [
      byName[name]?.ReferencingEntity,
      byName[name]?.ReferencingAttribute,
    ]),
    [
      ['task', 'regardingobjectid'],
      ['email', 'regardingobjectid'],
      ['activitypointer', 'regardingobjectid'],
    ],
  );
  assert.equal(byName.new_Gadget_Tasks.ReferencingEntityNavigationPropertyName, 'regardingobjectid_new_gadget_task');
  const gadget = await send(
    'POST',
    'new_gadgets',
    { new_name: 'invented gadget' },
    { Prefer: 'return=representation' },
  );
  assert.equal(gadget.status, 201);
  const task = await send('POST', 'tasks', {
    subject: 'gadget task',
    'regardingobjectid_new_gadget_task@odata.bind': `/new_gadgets(${gadget.json.new_gadgetid})`,
  });
  assert.equal(task.status, 204);
  const pointers = await send(
    'GET',
    `activitypointers?$select=subject&$filter=_regardingobjectid_value eq ${gadget.json.new_gadgetid}`,
  );
  assert.deepEqual(
    pointers.json.value.map((row) => row.subject),
    ['gadget task'],
  );
});
