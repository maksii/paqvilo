// @test-kind contract: invented local activity, email and queue message routes preserve observable API behavior
// Activity, email and queue messages (dataverse-activity-messages.mjs) through the full Dataverse API: the Web API routes,
// the Basic User privilege denial and one SOAP call through the generic OrganizationRequest dispatch.
// Each message has a happy path (its effect read back from the store) and one refused call.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { hashSecret } from '../lib/dataverse-auth.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { NS } from '../lib/dataverse-soap-xml.mjs';
import { execute, pair, refValue, str, valueEl } from './support/soap-requests.mjs';

const APP_ID = '22222222-2222-2222-2222-222222222222';
const PUBLIC_APP_ID = '44444444-4444-4444-4444-444444444444';
const REDIRECT = 'http://localhost:1/cb';
const SECRET_VAR = 'PAQVILO_ACTIVITY_MESSAGES_SECRET';
const PASSWORD = 'Pass!23';
const BASIC_OID = '66666666-6666-6666-6666-666666666666';
const BASIC_DOMAIN = 'basic@example.test';
const MISSING = '00000000-0000-4000-8000-0000000000ff';
const API = '/api/data/v9.2/';
const SOAP_PATH = '/XRMServices/2011/Organization.svc/web';
const DECL = Object.entries(NS)
  .map(([p, uri]) => `xmlns:${p}="${uri}"`)
  .join(' ');
const PENDING = 6;
const RECEIVED = 4;

const idIn = (response) => /\(([0-9a-f-]{36})\)/i.exec(response.headers.get('OData-EntityId') ?? '')?.[1];
const ref = (set, id) => ({ '@odata.id': `${set}(${id})` });

describe('activity, email and queue messages', () => {
  let api, store, origin, appToken, basicToken;
  let basicId, appUserId, accountId, queueId, emailId, pendingEmailId, faxId, templateId, queueItemId;

  async function userToken(username) {
    const response = await fetch(`${origin}/${api.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: PUBLIC_APP_ID,
        username,
        password: PASSWORD,
        scope: `${origin}/.default`,
      }),
    });
    return (await response.json()).access_token;
  }

  async function clientToken() {
    const response = await fetch(`${origin}/${api.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APP_ID,
        client_secret: process.env[SECRET_VAR],
        scope: `${origin}/.default`,
      }),
    });
    return (await response.json()).access_token;
  }

  async function request(method, path, token, body) {
    const response = await fetch(`${origin}${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, text, json, headers: response.headers };
  }
  // Unbound action (POST), bound action or function on a path, as the admin application unless a token is given.
  const act = (path, body, token = appToken) => request('POST', path, token, body);
  // The parameters the e-mail delivery actions declare Nullable="false" besides the ones a test sets. The service refuses a
  // body without them: the payload reader lists the missing scalars (0x80048d19) and the message names a missing
  // Attachments collection (0x80040203 "Required field 'Attachments' is missing for RequestName='DeliverIncomingEmail'").
  const DELIVERY = {
    Cc: '',
    Bcc: '',
    SubmittedBy: 'pat@fabrikam.test',
    Importance: '1',
    Body: '',
    ReceivedOn: '2026-10-19T09:00:00Z',
  };
  const delivery = (body) => ({ ...DELIVERY, Attachments: [], ...body });
  const immediateDelivery = (body) => ({ ...DELIVERY, ...body });
  // A named CheckIncomingEmail call names every parameter without the OptionalParameter annotation (only Subject has it);
  // a call that leaves one out is a 404 for the segment.
  // A named call names every parameter not annotated optional: without ExtraProperties the service finds no function
  // (CheckIncomingEmail.absent, operations-functions 1797468188669).
  const checkIncoming = (messageId) =>
    fn(
      `CheckIncomingEmail(MessageId='${messageId}',From='',To='',Cc='',Bcc='',ExtraProperties=@x)?@x=${encodeURIComponent('{"@odata.type":"Microsoft.Dynamics.CRM.email"}')}`,
    );
  const fn = (path, token = appToken) => request('GET', path, token);
  const rows = (logical) => store.tableRows(logical);
  const rowOf = (logical, column, id) =>
    rows(logical).find((r) => String(r[column]).toLowerCase() === String(id).toLowerCase());
  const refIdOf = (value) => (value && typeof value === 'object' ? value.id : value);
  const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
  function refused(response, status, text) {
    assert.equal(response.status, status, response.text);
    if (text) assert.match(response.text, text);
  }
  const draft = async (subject) => idIn(await act('emails', { subject, description: 'Draft body' }));
  const queueItem = async () =>
    (await act(`queues(${queueId})/Microsoft.Dynamics.CRM.AddToQueue`, { Target: ref('accounts', accountId) })).json
      .QueueItemId;

  before(async () => {
    process.env[SECRET_VAR] = 'activity-messages-secret';
    store = await new DataStore({ state: emptyState() }).init();
    const settings = dataverseSettings({
      enabled: true,
      applications: [
        {
          appId: APP_ID,
          displayName: 'Activity app',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
        { appId: PUBLIC_APP_ID, displayName: 'Public app', publicClient: true, redirectUris: [REDIRECT] },
      ],
      users: [{ domainname: BASIC_DOMAIN, fullname: 'Basic', objectId: BASIC_OID, roles: ['Basic User'] }],
    });
    api = await startDataverseApi({ store, settings, log: () => {} });
    origin = api.origin;
    basicId = uuidV5(api.organizationId, `systemuser:oid:${BASIC_OID}`);
    appUserId = uuidV5(api.organizationId, `systemuser:app:${APP_ID}`);
    await store.transact(() => {
      store.state.dataverse.passwords ??= {};
      store.state.dataverse.passwords[basicId] = hashSecret(PASSWORD);
      // The Basic user reports to the application user, so RemoveParent has a parent to clear.
      store.updateRecord(
        'systemuser',
        basicId,
        { parentsystemuserid: { id: appUserId, logical_name: 'systemuser', name: '' } },
        { admin: true },
      );
    });
    appToken = await clientToken();
    basicToken = await userToken(BASIC_DOMAIN);

    // Records the messages act on. The pending email and the queue item are made through the messages tested below, so
    // each test that reads them starts from the same state whatever runs first.
    accountId = idIn(await act('accounts', { name: 'Contoso Ltd', emailaddress1: 'ops@contoso.test' }));
    queueId = idIn(await act('queues', { name: 'Contoso Support' }));
    emailId = await draft('Quarterly figures');
    pendingEmailId = await draft('Pending one');
    assert.equal(
      (
        await act(`emails(${pendingEmailId})/Microsoft.Dynamics.CRM.SendEmail`, {
          IssueSend: true,
          TrackingToken: 'CRM:0000001',
        })
      ).status,
      200,
    );
    faxId = idIn(await act('faxes', { subject: 'Invoice fax' }));
    templateId = idIn(
      await act('templates', {
        title: 'Welcome',
        subject: 'Welcome {name}',
        body: 'Dear {account.name}, thanks.',
        templatetypecode: 'account',
      }),
    );
    queueItemId = await queueItem();
    for (const id of [accountId, queueId, emailId, pendingEmailId, faxId, templateId, queueItemId])
      assert.ok(id, 'fixture record created');
  });

  after(async () => {
    delete process.env[SECRET_VAR];
    await api?.close();
  });

  // ---- Activities

  it('lists representative activity, email and queue messages in $metadata', async () => {
    const metadata = await request('GET', '$metadata', appToken);
    assert.equal(metadata.status, 200);
    for (const name of [
      'AppendRelatedParty',
      'RemoveParent',
      'SendEmail',
      'CheckIncomingEmail',
      'RetrieveUserQueues',
      'RouteTo',
    ]) {
      assert.match(metadata.text, new RegExp(`Name="${name}"`));
    }
  });

  it('AppendRelatedParty adds a Related activity party', async () => {
    const response = await act('AppendRelatedParty', {
      Activity: ref('emails', emailId),
      Party: ref('accounts', accountId),
    });
    assert.equal(response.status, 204, response.text);
    // The email has the Owner party its Web API create gave it as well (live cov9-writes/1797673579065
    // writes.r9-email-draft-with-activity-parties.parties): the appended party is the account's.
    const party = rows('activityparty').find(
      (r) => refIdOf(r.activityid) === emailId && refIdOf(r.partyid) === accountId,
    );
    assert.equal(party.participationtypemask, 13);
    assert.equal(refIdOf(party.partyid), accountId);
  });

  it("RemoveParent clears the systemuser's parent", async () => {
    const response = await act('RemoveParent', { Target: ref('systemusers', basicId) });
    assert.equal(response.status, 204, response.text);
    assert.equal(rowOf('systemuser', 'systemuserid', basicId).parentsystemuserid, null);
  });

  // ---- Email

  it('SendEmail moves a draft to Pending Send and then answers with its subject', async () => {
    const id = await draft('Draft to send');
    const response = await act(`emails(${id})/Microsoft.Dynamics.CRM.SendEmail`, {
      IssueSend: true,
      TrackingToken: 'CRM:1234',
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.Subject, 'Draft to send CRM:1234');
    const row = rowOf('email', 'activityid', id);
    assert.equal(row.statuscode, PENDING);
    assert.equal(row.trackingtoken, 'CRM:1234');
  });

  // @test-kind observation: recorded 2026-12-22, two runs: completed, canceled and sent emails
  describe('a closed email', () => {
    const REFUSED = ['0x8004023b', 'Cannot update subject or description unless email is in draft status'];
    const patch = (id, body) => request('PATCH', `emails(${id})`, appToken, body);
    const sendNow = (id) => act(`emails(${id})/Microsoft.Dynamics.CRM.SendEmail`, { IssueSend: false });
    const stateOf = (id) => {
      const row = rowOf('email', 'activityid', id);
      return [row.statecode, row.statuscode];
    };
    const closed = {
      completed: (id) => patch(id, { statecode: 1, statuscode: 2 }),
      canceled: (id) => patch(id, { statecode: 2, statuscode: 5 }),
      sent: sendNow,
    };
    for (const [name, close] of Object.entries(closed))
      it(`${name}: keeps its subject and description until it is reopened, and can be sent and deleted`, async () => {
        const id = await draft(`Closed ${name}`);
        assert.ok((await close(id)).status < 300);
        assert.notEqual(stateOf(id)[0], 0);
        for (const body of [{ subject: 'Changed' }, { description: 'Changed' }]) {
          const response = await patch(id, body);
          refused(response, 405);
          assert.deepEqual([response.json.error.code, response.json.error.message], REFUSED);
        }
        assert.equal((await patch(id, { prioritycode: 2 })).status, 204);
        const before = structuredClone(rowOf('email', 'activityid', id));
        // The send of an email without a token ends the subject with a new one.
        const tracked = (row) => assert.equal(row.subject, `Closed ${name} ${row.trackingtoken}`);
        if (name === 'sent') tracked(before);
        else assert.equal(before.subject, `Closed ${name}`);
        assert.equal(before.description, 'Draft body');
        const answer = await sendNow(id);
        assert.equal(answer.status, 200);
        assert.deepEqual(stateOf(id), [1, 3]);
        const row = rowOf('email', 'activityid', id);
        assert.ok(row.senton);
        assert.match(row.trackingtoken, /^CRM:\d{7}$/);
        tracked(row);
        assert.equal(answer.json.Subject, row.subject);
        if (name === 'sent') assert.deepEqual(row, before);
        assert.equal((await patch(id, { statecode: 0, statuscode: 1 })).status, 204);
        assert.equal((await patch(id, { subject: 'Changed', description: 'Changed' })).status, 204);
        assert.equal(rowOf('email', 'activityid', id).subject, 'Changed');
        assert.ok((await close(id)).status < 300);
        assert.equal((await request('DELETE', `emails(${id})`, appToken)).status, 204);
      });
    it('a read that selects the description answers the safe copy too', async () => {
      const id = await draft('Read');
      const read = async (select) => {
        const { json } = await request('GET', `emails(${id})?$select=${select}`, appToken);
        return Object.fromEntries(Object.entries(json).filter(([key]) => !key.includes('@') && key !== 'activityid'));
      };
      const safe = (text) =>
        `<html>\r\n<head>\r\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8">\r\n</head>\r\n<body>\r\n${text}\r\n</body>\r\n</html>\r\n`;
      const expected = (text) => ({ description: text, isunsafe: 0, safedescription: safe(text) });
      assert.deepEqual(await read('description'), expected('Draft body'));
      assert.deepEqual(await read('subject'), { subject: 'Read' });
      assert.equal((await patch(id, { description: 'Other' })).status, 204);
      assert.deepEqual(await read('description'), expected('Other'));
    });
    it('an email sent again after it was reopened keeps its token', async () => {
      const id = await draft('Twice');
      const { Subject } = (await sendNow(id)).json;
      assert.equal((await patch(id, { statecode: 0, statuscode: 1 })).status, 204);
      assert.equal((await sendNow(id)).json.Subject, Subject);
    });
    // @test-kind observation: recorded 2026-12-23, two runs, with a sent token: subject, space and token are 255 long
    it('an email with the longest subject is sent, and its subject makes room for the token', async () => {
      const answer = await sendNow(await draft('s'.repeat(800)));
      assert.equal(answer.status, 200, JSON.stringify(answer.json));
      assert.match(answer.json.Subject, /^s{243} CRM:\d{7}$/);
      assert.equal(answer.json.Subject.length, 255);
    });
    describe('the TrackingToken of the request', () => {
      const long = 't'.repeat(200);
      const sendWith = async (subject, TrackingToken) => {
        const id = await draft(subject);
        const body = { IssueSend: false, TrackingToken };
        const answer = await act(`emails(${id})/Microsoft.Dynamics.CRM.SendEmail`, body);
        assert.equal(answer.status, 200, answer.text);
        const row = rowOf('email', 'activityid', id);
        assert.equal(answer.json.Subject, row.subject);
        return [row.subject, row.trackingtoken];
      };
      // @test-kind observation: recorded 2026-12-23, two runs, for IssueSend false
      for (const [name, subject, token, expected, stored = token] of [
        ['ends the subject', 'Your order', 'CRM:7654321', 'Your order CRM:7654321'],
        ['may be any text', 'Your order', 'abc', 'Your order abc'],
        ['may be two spaces', 'Your order', '  ', 'Your order   '],
        ['is not added twice', 'Your order CRM:7654321', 'CRM:7654321', 'Your order CRM:7654321'],
        ['is stored up to 50 characters', 'Your order', long, `Your order ${long}`, long.slice(0, 50)],
        ['cuts a long subject', 's'.repeat(400), 'CRM:7654321', `${'s'.repeat(243)} CRM:7654321`],
      ])
        it(name, async () => assert.deepEqual(await sendWith(subject, token), [expected, stored]));
      // @test-kind observation: recorded 2026-12-23, two runs, for IssueSend false
      for (const [name, subject, token] of [
        ['null gives a new one', 'Your order', null],
        ['an empty text gives a new one', 'Your order', ''],
        ['is not used for an email without a subject', null, 'CRM:7654321'],
      ])
        it(name, async () => {
          const [sent, stored] = await sendWith(subject, token);
          assert.match(stored, /^CRM:\d{7}$/);
          assert.notEqual(stored, token);
          assert.equal(sent, `${subject ?? ''} ${stored}`);
        });
    });
    it('a token is not used twice after the last number was given', async () => {
      const id = await draft('Last');
      const last = { IssueSend: false, TrackingToken: 'CRM:9999999' };
      assert.equal((await act(`emails(${id})/Microsoft.Dynamics.CRM.SendEmail`, last)).status, 200);
      const tokens = [];
      for (const name of ['One', 'Two']) tokens.push((await sendNow(await draft(name))).json.Subject.split(' ')[1]);
      assert.notEqual(tokens[0], tokens[1]);
      assert.equal((await request('DELETE', `emails(${id})`, appToken)).status, 204);
    });
  });

  it('BackgroundSendEmail returns the pending emails and changes none', async () => {
    const response = await act('BackgroundSendEmail', { Query: null });
    assert.equal(response.status, 200, response.text);
    assert.ok(response.json.EntityCollection.some((row) => row.activityid === pendingEmailId));
    assert.ok(!response.json.EntityCollection.some((row) => row.activityid === emailId), 'a draft is not pending');
    assert.equal(rowOf('email', 'activityid', pendingEmailId).statuscode, PENDING);
  });

  it('BackgroundSendEmail runs a QueryExpression on email and returns only the matching pending emails', async () => {
    const response = await act('BackgroundSendEmail', {
      Query: {
        '@odata.type': 'Microsoft.Dynamics.CRM.QueryExpression',
        EntityName: 'email',
        ColumnSet: { AllColumns: true },
        Criteria: {
          FilterOperator: 'Or',
          Conditions: [
            { AttributeName: 'subject', Operator: 'Equal', Values: ['Pending one CRM:0000001'] },
            { AttributeName: 'subject', Operator: 'Equal', Values: ['Quarterly figures'] },
          ],
        },
      },
    });
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(
      response.json.EntityCollection.map((row) => row.activityid),
      [pendingEmailId],
    );
  });

  it('BackgroundSendEmail filters stored status without adding it to a QueryExpression projection', async () => {
    const response = await act('BackgroundSendEmail', {
      Query: {
        '@odata.type': 'Microsoft.Dynamics.CRM.QueryExpression',
        EntityName: 'email',
        ColumnSet: { Columns: ['subject'] },
        Criteria: {
          FilterOperator: 'Or',
          Conditions: [
            { AttributeName: 'subject', Operator: 'Equal', Values: ['Pending one CRM:0000001'] },
            { AttributeName: 'subject', Operator: 'Equal', Values: ['Quarterly figures'] },
          ],
        },
      },
    });
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(
      response.json.EntityCollection.map((row) => row.activityid),
      [pendingEmailId],
    );
    assert.equal(response.json.EntityCollection[0].subject, 'Pending one CRM:0000001');
    assert.equal(Object.hasOwn(response.json.EntityCollection[0], 'statuscode'), false);
    assert.equal(rowOf('email', 'activityid', pendingEmailId).statuscode, PENDING);
  });

  it('BackgroundSendEmail honours a FetchExpression projection that omits statuscode', async () => {
    const response = await act('BackgroundSendEmail', {
      Query: {
        '@odata.type': 'Microsoft.Dynamics.CRM.FetchExpression',
        Query:
          '<fetch><entity name="email"><attribute name="subject"/><filter type="or"><condition attribute="subject" operator="eq" value="Pending one CRM:0000001"/><condition attribute="subject" operator="eq" value="Quarterly figures"/></filter></entity></fetch>',
      },
    });
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(
      response.json.EntityCollection.map((row) => row.activityid),
      [pendingEmailId],
    );
    assert.equal(Object.hasOwn(response.json.EntityCollection[0], 'statuscode'), false);
    assert.deepEqual(response.json.HasAttachments, [false]);
  });

  it('CheckIncomingEmail reports a new message as deliverable', async () => {
    const response = await checkIncoming('msg-new');
    assert.equal(response.status, 200, response.text);
    assert.deepEqual([response.json.ShouldDeliver, response.json.ReasonCode], [true, 1]);
  });

  it('DeliverIncomingEmail creates a received email, and CheckIncomingEmail then sees it', async () => {
    const response = await act(
      'emails/Microsoft.Dynamics.CRM.DeliverIncomingEmail',
      delivery({
        MessageId: 'msg-1',
        From: 'pat@fabrikam.test',
        To: 'ops@contoso.test',
        Cc: '',
        Bcc: '',
        SubmittedBy: 'pat@fabrikam.test',
        Importance: '1',
        Body: 'Received body',
        Subject: 'Incoming',
        ReceivedOn: '2026-10-19T10:00:00Z',
        ValidateBeforeCreate: true,
      }),
    );
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.subject, 'Incoming');
    assert.equal(rows('email').find((r) => r.messageid === 'msg-1').statuscode, RECEIVED);
    const check = await checkIncoming('msg-1');
    assert.equal(check.json.ShouldDeliver, false);
  });

  it('DeliverIncomingEmail stores its Attachments as activitymimeattachment rows of the email, and BackgroundSendEmail reports them', async () => {
    const response = await act(
      'emails/Microsoft.Dynamics.CRM.DeliverIncomingEmail',
      delivery({
        MessageId: 'msg-att',
        From: 'pat@fabrikam.test',
        To: 'ops@contoso.test',
        Subject: 'With files',
        Body: 'See attached',
        ReceivedOn: '2026-10-19T11:00:00Z',
        Attachments: [
          { filename: 'a.txt', mimetype: 'text/plain', subject: 'A', body: Buffer.from('hello').toString('base64') },
          { filename: 'b.bin', mimetype: 'application/octet-stream', body: null },
        ],
      }),
    );
    assert.equal(response.status, 200, response.text);
    const id = response.json.activityid;
    const attached = rows('activitymimeattachment')
      .filter((a) => same(refIdOf(a.objectid), id))
      .sort((x, y) => x.attachmentnumber - y.attachmentnumber);
    assert.deepEqual(
      attached.map((a) => [a.attachmentnumber, a.filename, a.filesize]),
      [
        [0, 'a.txt', 5],
        [1, 'b.bin', 0],
      ],
    );
    // A received email is sent by SendEmail, which leaves it Pending Send for the router.
    assert.equal((await act(`emails(${id})/Microsoft.Dynamics.CRM.SendEmail`, { IssueSend: true })).status, 200);
    const pending = await act('BackgroundSendEmail', { Query: null });
    const index = pending.json.EntityCollection.findIndex((row) => same(row.activityid, id));
    assert.ok(index >= 0, 'the sent email is returned');
    assert.equal(pending.json.HasAttachments[index], true);
    assert.equal(
      pending.json.HasAttachments[
        pending.json.EntityCollection.findIndex((row) => same(row.activityid, pendingEmailId))
      ],
      false,
    );
  });

  it('CheckPromoteEmail reports a new message as promotable', async () => {
    const response = await fn("CheckPromoteEmail(MessageId='msg-2',DirectionCode=1)");
    assert.equal(response.status, 200, response.text);
    // Recorded natively (operations-functions CheckPromoteEmail.absent): the flag first, ReasonCode 1.
    assert.deepEqual(Object.keys(response.json).slice(1), ['ShouldPromote', 'ReasonCode']);
    assert.deepEqual([response.json.ShouldPromote, response.json.ReasonCode], [true, 1]);
  });

  for (const [message, messageId] of [
    ['DeliverPromoteEmail', 'msg-3'],
    ['DeliverImmediatePromoteEmail', 'msg-4'],
  ]) {
    it(`${message} promotes the bound email as received`, async () => {
      const id = await draft(`To promote through ${message}`);
      const complete = message === 'DeliverPromoteEmail' ? delivery : immediateDelivery;
      const response = await act(
        `emails(${id})/Microsoft.Dynamics.CRM.${message}`,
        complete({
          MessageId: messageId,
          From: 'pat@fabrikam.test',
          To: 'ops@contoso.test',
          Body: 'Promoted',
          Subject: 'Promoted one',
        }),
      );
      assert.equal(response.status, 200, response.text);
      const row = rowOf('email', 'activityid', id);
      assert.deepEqual([row.messageid, row.subject, row.statuscode], [messageId, 'Promoted one', RECEIVED]);
    });
  }

  it('CreateAndSendNewEmail creates the email and leaves it Pending Send', async () => {
    const response = await act('CreateAndSendNewEmail', {
      Subject: 'Hello',
      Body: 'Hi there',
      To: 'ops@contoso.test',
      Importance: 1,
    });
    assert.equal(response.status, 200, response.text);
    const row = rowOf('email', 'activityid', response.json.EmailId);
    assert.deepEqual([row.subject, row.statuscode, row.statecode], ['Hello', PENDING, 1]);
  });

  it('GetTrackingTokenEmail answers the same CRM tracking token for the same subject', async () => {
    const token = async (Subject) => {
      const response = await act('GetTrackingTokenEmail', { Subject });
      assert.equal(response.status, 200, response.text);
      return response.json.TrackingToken;
    };
    const first = await token('Quarterly figures');
    assert.match(first, /^CRM:\d{7}$/);
    assert.equal(await token('Quarterly figures'), first);
  });

  it('InstantiateTemplate drafts an email for the record, filling the placeholders', async () => {
    const response = await act('InstantiateTemplate', {
      TemplateId: templateId,
      ObjectType: 'account',
      ObjectId: accountId,
    });
    assert.equal(response.status, 200, response.text);
    const [draftEmail] = response.json.value;
    assert.equal(draftEmail.subject, 'Welcome Contoso Ltd');
    assert.equal(draftEmail.description, 'Dear Contoso Ltd, thanks.');
    assert.equal(draftEmail.statuscode, 1);
  });

  it('RetrieveMailboxTrackingFolders answers the mappings of a mailbox', async () => {
    const response = await fn(`RetrieveMailboxTrackingFolders(MailboxId='${MISSING}')`);
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.json.MailboxTrackingFolderMappings, []);
  });

  // @test-kind observation: operations-functions RetrieveMailboxTrackingFolders.absent, a MailboxId that is no GUID
  it('RetrieveMailboxTrackingFolders refuses a MailboxId that is no GUID with the column conversion error', async () => {
    refused(
      await fn("RetrieveMailboxTrackingFolders(MailboxId='mbx-1')"),
      400,
      /convert input value '\[REDACTED\]' to attribute 'mailboxtrackingfolder\.mailboxid'\. Expected type of attribute value: System\.Guid/,
    );
  });

  it("SendEmailFromTemplate drafts an email to the target's address and leaves it Pending Send", async () => {
    const response = await act('SendEmailFromTemplate', {
      TemplateId: templateId,
      Regarding: ref('accounts', accountId),
      Target: ref('accounts', accountId),
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.torecipients, 'ops@contoso.test');
    assert.equal(response.json.statuscode, PENDING);
  });

  describe('SendEmailFromTemplate with an email as its Target', () => {
    const EMAIL_TYPE = { '@odata.type': 'Microsoft.Dynamics.CRM.email' };
    const send = (Target, extra = {}, token = undefined) =>
      act(
        'SendEmailFromTemplate',
        { TemplateId: templateId, Regarding: ref('accounts', accountId), Target, ...extra },
        token,
      );
    const parties = (id) =>
      rows('activityparty')
        .filter((row) => same(refIdOf(row.activityid), id) && row.participationtypemask <= 2)
        .map((row) => [row.participationtypemask, refIdOf(row.partyid)])
        .sort(([a], [b]) => a - b);
    const sent = (id) => {
      const email = rowOf('email', 'activityid', id);
      return [
        email.subject,
        email.description,
        email.statuscode,
        refIdOf(email.regardingobjectid),
        refIdOf(email.templateid),
      ];
    };
    const expected = () => ['Welcome Contoso Ltd', 'Dear Contoso Ltd, thanks.', PENDING, accountId, templateId];

    it('sends a new email with the parties, columns and text it is given', async () => {
      const count = rows('email').length;
      const response = await send({
        ...EMAIL_TYPE,
        subject: 'Replaced',
        prioritycode: 2,
        email_activity_parties: [
          { 'partyid_systemuser@odata.bind': `/systemusers(${appUserId})`, participationtypemask: 1 },
          { 'partyid_account@odata.bind': `/accounts(${accountId})`, participationtypemask: 2 },
        ],
      });
      assert.equal(response.status, 200, response.text);
      const { activityid } = response.json;
      assert.equal(rows('email').length, count + 1);
      assert.deepEqual(sent(activityid), expected());
      assert.equal(rowOf('email', 'activityid', activityid).prioritycode, 2);
      assert.deepEqual(parties(activityid), [
        [1, appUserId],
        [2, accountId],
      ]);
    });

    it('sends a stored draft itself, once', async () => {
      for (const target of [
        (id) => ref('emails', id),
        (id) => ({ ...EMAIL_TYPE, activityid: id }),
        (id) => ({ ...EMAIL_TYPE, activityid: id, prioritycode: 2 }),
      ]) {
        const id = await draft('Stored draft');
        const count = rows('email').length;
        const response = await send(target(id));
        assert.equal(response.status, 200, response.text);
        assert.ok(same(response.json.activityid, id));
        assert.equal(rows('email').length, count);
        assert.deepEqual(sent(id), expected());
        assert.equal(rowOf('email', 'activityid', id).prioritycode, target(id).prioritycode ?? 1);
        refused(await send(target(id)), 405, /Cannot update subject or description unless email is in draft status/);
      }
    });

    it('refuses a foreign draft, an absent email and a template that is absent or of another table, and leaves no email', async () => {
      const id = await draft('Administrator draft');
      const ownAccount = idIn(await act('accounts', { name: 'Own' }, basicToken));
      const ownTemplate = idIn(
        await act(
          'templates',
          { title: 'Own', subject: 'Own {name}', body: '', templatetypecode: 'account' },
          basicToken,
        ),
      );
      const contactTemplate = idIn(
        await act('templates', { title: 'Contact', subject: 'x', body: '', templatetypecode: 'contact' }),
      );
      const own = { TemplateId: ownTemplate, Regarding: ref('accounts', ownAccount) };
      const before = JSON.stringify(rows('email'));
      refused(await send(ref('emails', id), own, basicToken), 403);
      refused(await send({ ...EMAIL_TYPE, activityid: templateId }), 404);
      refused(await send({ ...EMAIL_TYPE, subject: 'New' }, { TemplateId: accountId }), 404);
      refused(
        await send({ ...EMAIL_TYPE, subject: 'New' }, { TemplateId: contactTemplate }),
        400,
        /not for the account table/,
      );
      refused(await send({ '@odata.type': 'Microsoft.Dynamics.CRM.contact' }), 400);
      // The email is created and then refused inside one transaction: nothing of it stays.
      const { updateInternal } = store.recordPipeline;
      store.recordPipeline.updateInternal = async () => {
        throw new Error('refused after the create');
      };
      try {
        assert.equal((await send({ ...EMAIL_TYPE, subject: 'New' })).status, 500);
      } finally {
        store.recordPipeline.updateInternal = updateInternal;
      }
      assert.equal(JSON.stringify(rows('email')), before);
      const response = await send({ ...EMAIL_TYPE, subject: 'New' }, own, basicToken);
      assert.equal(response.status, 200, response.text);
      assert.ok(same(refIdOf(rowOf('email', 'activityid', response.json.activityid).ownerid), basicId));
    });
  });

  it('SendFax marks the fax Sent', async () => {
    const response = await act('SendFax', { FaxId: faxId, IssueSend: true });
    assert.equal(response.status, 204, response.text);
    assert.equal(rowOf('fax', 'activityid', faxId).statuscode, 3);
  });

  it('SendTemplate drafts one Pending Send email per recipient', async () => {
    const before = rows('email').length;
    const response = await act('SendTemplate', {
      TemplateId: templateId,
      Sender: ref('systemusers', appUserId),
      Recipients: [ref('accounts', accountId)],
      Regarding: ref('accounts', accountId),
      DeliveryPriorityCode: 2,
    });
    assert.equal(response.status, 204, response.text);
    assert.equal(rows('email').length, before + 1);
    assert.deepEqual(
      [rows('email').at(-1).torecipients, rows('email').at(-1).statuscode],
      ['ops@contoso.test', PENDING],
    );
  });

  // ---- Templates read by the caller

  // @test-kind security: a template the caller cannot read is refused with the Web API 403 of that template; no email is created
  it('a Basic User cannot use an admin-owned template: InstantiateTemplate answers 403 and creates no email', async () => {
    const direct = await request('GET', `templates(${templateId})?$select=title`, basicToken);
    assert.equal(direct.status, 403, direct.text);
    const basicAccount = idIn(await act('accounts', { name: 'Basic account' }, basicToken));
    const before = rows('email').length;
    const response = await act(
      'InstantiateTemplate',
      { TemplateId: templateId, ObjectType: 'account', ObjectId: basicAccount },
      basicToken,
    );
    refused(response, 403);
    assert.equal(response.json.error.code, direct.json.error.code);
    assert.equal(rows('email').length, before);
  });

  // @test-kind security: a recipient the caller cannot read is refused with the Web API 403 of that recipient; no email is created
  it('a Basic User cannot address a template to an admin-owned contact: SendTemplate answers 403 and creates no email', async () => {
    const contactId = idIn(await act('contacts', { lastname: 'Admin-owned', emailaddress1: 'private@contoso.test' }));
    const direct = await request('GET', `contacts(${contactId})?$select=emailaddress1`, basicToken);
    assert.equal(direct.status, 403, direct.text);
    const basicTemplate = idIn(
      await act(
        'templates',
        { title: 'Basic', subject: 'Hello', body: 'Body', templatetypecode: 'account' },
        basicToken,
      ),
    );
    const basicAccount = idIn(await act('accounts', { name: 'Basic account' }, basicToken));
    const before = rows('email').length;
    const response = await act(
      'SendTemplate',
      {
        TemplateId: basicTemplate,
        Sender: ref('systemusers', basicId),
        Recipients: [ref('contacts', contactId)],
        Regarding: ref('accounts', basicAccount),
      },
      basicToken,
    );
    refused(response, 403);
    assert.equal(response.json.error.code, direct.json.error.code);
    assert.equal(rows('email').length, before);
  });

  it('the owner of a template instantiates it for its own account and sends it to its own contact', async () => {
    const ownTemplate = idIn(
      await act(
        'templates',
        { title: 'Own', subject: 'Hi {name}', body: 'Body', templatetypecode: 'account' },
        basicToken,
      ),
    );
    const ownAccount = idIn(await act('accounts', { name: 'Own account' }, basicToken));
    const ownContact = idIn(await act('contacts', { lastname: 'Own', emailaddress1: 'own@basic.test' }, basicToken));
    const drafted = await act(
      'InstantiateTemplate',
      { TemplateId: ownTemplate, ObjectType: 'account', ObjectId: ownAccount },
      basicToken,
    );
    assert.equal(drafted.status, 200, drafted.text);
    const before = rows('email').length;
    const sent = await act(
      'SendTemplate',
      {
        TemplateId: ownTemplate,
        Sender: ref('systemusers', basicId),
        Recipients: [ref('contacts', ownContact)],
        Regarding: ref('accounts', ownAccount),
      },
      basicToken,
    );
    assert.equal(sent.status, 204, sent.text);
    assert.equal(rows('email').length, before + 1);
    assert.equal(rows('email').at(-1).torecipients, 'own@basic.test');
  });

  // ---- Queues

  it('AddToQueue creates a queue item for the record, with the given title', async () => {
    const response = await act(`queues(${queueId})/Microsoft.Dynamics.CRM.AddToQueue`, {
      Target: ref('accounts', accountId),
      QueueItemProperties: { title: 'Renewal call' },
    });
    assert.equal(response.status, 200, response.text);
    const item = rowOf('queueitem', 'queueitemid', response.json.QueueItemId);
    assert.equal(refIdOf(item.queueid), queueId);
    assert.equal(refIdOf(item.objectid), accountId);
    assert.equal(item.title, 'Renewal call');
  });

  describe('AddToQueue moves a record between queues', () => {
    let first, second;
    const add = (queue, target, extra = {}, token = undefined) =>
      act(`queues(${queue})/Microsoft.Dynamics.CRM.AddToQueue`, { Target: target, ...extra }, token);
    const queuesOf = (id) =>
      rows('queueitem')
        .filter((row) => same(refIdOf(row.objectid), id) && (row.statecode ?? 0) === 0)
        .map((row) => [row.queueitemid, refIdOf(row.queueid)]);
    const added = async (...args) => {
      const response = await add(...args);
      assert.equal(response.status, 200, response.text);
      return response.json.QueueItemId;
    };
    before(async () => {
      first = idIn(await act('queues', { name: 'First' }));
      second = idIn(await act('queues', { name: 'Second' }));
    });

    // @test-kind observation: recorded 2026-12-22, two runs: every add moves the one queue item of a record
    it('a record is in one queue at a time, with or without SourceQueue', async () => {
      const id = await draft('Queued');
      const email = ref('emails', id);
      const only = await added(first, email);
      for (const [queue, extra] of [
        [first, {}],
        [first, {}],
        [second, {}],
        [first, { SourceQueue: ref('queues', second) }],
        [second, { SourceQueue: ref('queues', first) }],
        [first, { QueueItemProperties: { title: 'Again' } }],
      ]) {
        assert.equal(await added(queue, email, extra), only);
        assert.deepEqual(queuesOf(id), [[only, queue]]);
      }
      assert.equal(rowOf('queueitem', 'queueitemid', queuesOf(id)[0][0]).title, 'Again');
      // SourceQueue does not hold the record: nothing moves.
      const wrong = await add(second, email, { SourceQueue: ref('queues', queueId) });
      refused(wrong, 400);
      assert.deepEqual(
        [wrong.json.error.code, wrong.json.error.message],
        [
          '0x80040524',
          `Could not find any queue item associated with the Target with id: ${id} in the specified SourceQueueId: ${queueId}. Either the SourceQueueId or Target is invalid or the queue item does not exist.`,
        ],
      );
      assert.deepEqual(queuesOf(id), [[only, first]]);
      // A picked item is unassigned when it moves; an inactive one stays as history.
      const [[picked]] = queuesOf(id);
      const pick = { SystemUser: ref('systemusers', basicId), RemoveQueueItem: false };
      assert.equal((await act(`queueitems(${picked})/Microsoft.Dynamics.CRM.PickFromQueue`, pick)).status, 204);
      const item = await added(second, email);
      assert.deepEqual(queuesOf(id), [[item, second]]);
      assert.equal(rowOf('queueitem', 'queueitemid', item).workerid ?? null, null);
      await store.transact(() => {
        rowOf('queueitem', 'queueitemid', item).statecode = 1;
      });
      await added(first, email);
      assert.ok(rowOf('queueitem', 'queueitemid', item));
      const parallel = await Promise.all([added(first, email), added(second, email)]);
      assert.equal(queuesOf(id).length, 1);
      assert.ok(parallel.includes(queuesOf(id)[0][0]));
    });

    // @test-kind observation: recorded 2026-12-22, two runs: a second active queue item of a record is refused on create
    it('a record with an active queue item takes no second one by create', async () => {
      const id = await draft('Queued by create');
      const body = { 'queueid@odata.bind': `/queues(${first})`, 'objectid_email@odata.bind': `/emails(${id})` };
      assert.equal((await act('queueitems', body)).status, 204);
      const kept = queuesOf(id);
      assert.equal(kept.length, 1);
      for (const queue of [first, second]) {
        const refusal = await act('queueitems', { ...body, 'queueid@odata.bind': `/queues(${queue})` });
        refused(refusal, 400);
        assert.deepEqual(
          [refusal.json.error.code, refusal.json.error.message],
          [
            '0x80040526',
            `An active Queue Item already exists for the object with objectId = ${id} and objectidtypecode = 4202`,
          ],
        );
      }
      assert.deepEqual(queuesOf(id), kept);
      assert.equal(await added(second, ref('emails', id)), kept[0][0]);
    });

    // @test-kind contract: a record has one active queue item, also when one request creates the items of it
    it('one bulk create makes no two queue items of a record', async () => {
      const id = await draft('Queued twice');
      const Targets = [first, second].map((queue) => ({
        '@odata.type': 'Microsoft.Dynamics.CRM.queueitem',
        'queueid@odata.bind': `/queues(${queue})`,
        'objectid_email@odata.bind': `/emails(${id})`,
      }));
      const create = (targets) => act('queueitems/Microsoft.Dynamics.CRM.CreateMultiple', { Targets: targets });
      refused(await create(Targets), 400, /0x80040526/);
      assert.deepEqual(queuesOf(id), []);
      assert.equal((await create(Targets.slice(0, 1))).status, 200);
      assert.equal(queuesOf(id).length, 1);
    });

    it('a received email can be in several queues, once in each', async () => {
      const id = await draft('Received');
      await store.transact(() => {
        Object.assign(rowOf('email', 'activityid', id), { statecode: 1, statuscode: 4 });
      });
      const email = ref('emails', id);
      await added(first, email);
      const a = await added(first, email);
      const b = await added(second, email);
      assert.deepEqual(queuesOf(id), [
        [a, first],
        [b, second],
      ]);
      const c = await added(queueId, email, { SourceQueue: ref('queues', first) });
      assert.equal(c, a);
      assert.deepEqual(
        new Set(queuesOf(id).map(String)),
        new Set(
          [
            [b, second],
            [c, queueId],
          ].map(String),
        ),
      );
    });

    it('a refused call leaves the record in its queue', async () => {
      const id = await draft('Kept');
      const item = await added(first, ref('emails', id));
      const { updateInternal } = store.recordPipeline;
      store.recordPipeline.updateInternal = async () => {
        throw new Error('refused before the move');
      };
      try {
        assert.equal((await add(second, ref('emails', id))).status, 500);
      } finally {
        store.recordPipeline.updateInternal = updateInternal;
      }
      refused(await add(second, ref('emails', id), { SourceQueue: ref('queues', accountId) }), 404);
      assert.deepEqual(queuesOf(id), [[item, first]]);
    });
  });

  it('AddPrincipalToQueue adds a systemuser as a queuemembership row that RetrieveUserQueues and $expand then report', async () => {
    const memberQueue = idIn(await act('queues', { name: 'Contoso Member Queue' }));
    const response = await act(`queues(${memberQueue})/Microsoft.Dynamics.CRM.AddPrincipalToQueue`, {
      Principal: ref('systemusers', basicId),
    });
    assert.equal(response.status, 204, response.text);
    assert.ok(
      rows('queuemembership').some(
        (m) => same(refIdOf(m.queueid), memberQueue) && same(refIdOf(m.systemuserid), basicId),
      ),
    );
    assert.equal(store.state.dataverse?.queueMemberships, undefined);
    const queues = await fn(`systemusers(${basicId})/Microsoft.Dynamics.CRM.RetrieveUserQueues(IncludePublic=false)`);
    assert.equal(queues.status, 200, queues.text);
    assert.ok(queues.json.value.some((queue) => same(queue.queueid, memberQueue)));
    const expanded = await fn(`queues(${memberQueue})?$expand=queuemembership_association`);
    assert.equal(expanded.status, 200, expanded.text);
    assert.ok(expanded.json.queuemembership_association.some((user) => same(user.systemuserid, basicId)));
  });

  it('AddPrincipalToQueue with a team adds each team user to the queue, once', async () => {
    const teamQueue = idIn(await act('queues', { name: 'Contoso Team Queue' }));
    const teamId = idIn(await act('teams', { name: 'Contoso Team' }));
    await store.transact(() =>
      store.createRecord(
        'teammembership',
        {
          teammembershipid: uuidV5(teamId, `member:${basicId}`),
          teamid: { id: teamId, logical_name: 'team', name: '' },
          systemuserid: { id: basicId, logical_name: 'systemuser', name: '' },
        },
        { admin: true },
      ),
    );
    for (let i = 0; i < 2; i += 1) {
      const response = await act(`queues(${teamQueue})/Microsoft.Dynamics.CRM.AddPrincipalToQueue`, {
        Principal: ref('teams', teamId),
      });
      assert.equal(response.status, 204, response.text);
    }
    const members = rows('queuemembership').filter((m) => same(refIdOf(m.queueid), teamQueue));
    assert.equal(members.length, 1);
    assert.ok(same(refIdOf(members[0].systemuserid), basicId));
  });

  it('POST queues/queuemembership_association/$ref associates a user as a queuemembership row', async () => {
    // An entity reference link names an absolute URI: the OData reader refuses a relative one without @odata.context.
    const response = await act(`queues(${queueId})/queuemembership_association/$ref`, {
      '@odata.id': `${origin}${API}systemusers(${appUserId})`,
    });
    assert.equal(response.status, 204, response.text);
    assert.ok(
      rows('queuemembership').some(
        (m) => same(refIdOf(m.queueid), queueId) && same(refIdOf(m.systemuserid), appUserId),
      ),
    );
  });

  it('PickFromQueue assigns the queue item to the user and ReleaseToQueue clears the worker', async () => {
    const id = await queueItem();
    const picked = await act(`queueitems(${id})/Microsoft.Dynamics.CRM.PickFromQueue`, {
      SystemUser: ref('systemusers', basicId),
      RemoveQueueItem: false,
    });
    assert.equal(picked.status, 204, picked.text);
    const item = rowOf('queueitem', 'queueitemid', id);
    assert.equal(refIdOf(item.workerid), basicId);
    assert.equal(item.workeridtype, 'systemuser');
    const released = await act(`queueitems(${id})/Microsoft.Dynamics.CRM.ReleaseToQueue`, {});
    assert.equal(released.status, 204, released.text);
    assert.equal(rowOf('queueitem', 'queueitemid', id).workerid, null);
  });

  it('RetrieveUserQueues returns the queues the application user owns', async () => {
    const response = await fn(
      `systemusers(${appUserId})/Microsoft.Dynamics.CRM.RetrieveUserQueues(IncludePublic=true)`,
    );
    assert.equal(response.status, 200, response.text);
    assert.ok(response.json.value.some((queue) => queue.queueid === queueId));
  });

  it('RouteTo sends a picked queue item to another queue, unassigned', async () => {
    const id = await queueItem();
    assert.equal(
      (
        await act(`queueitems(${id})/Microsoft.Dynamics.CRM.PickFromQueue`, {
          SystemUser: ref('systemusers', basicId),
          RemoveQueueItem: false,
        })
      ).status,
      204,
    );
    const other = idIn(await act('queues', { name: 'Contoso Escalations' }));
    const response = await act('RouteTo', { Target: ref('queues', other), QueueItem: ref('queueitems', id) });
    assert.equal(response.status, 204, response.text);
    const item = rowOf('queueitem', 'queueitemid', id);
    assert.deepEqual([refIdOf(item.queueid), item.workerid], [other, null]);
  });

  it('RemoveFromQueue deletes the queue item', async () => {
    const id = await queueItem();
    const response = await act(`queueitems(${id})/Microsoft.Dynamics.CRM.RemoveFromQueue`, {});
    assert.equal(response.status, 204, response.text);
    assert.equal(rowOf('queueitem', 'queueitemid', id), undefined);
  });

  it('a Basic User cannot delete a queue item: the write is refused with the standard 403', async () => {
    const id = await queueItem();
    const response = await act(`queueitems(${id})/Microsoft.Dynamics.CRM.RemoveFromQueue`, {}, basicToken);
    refused(response, 403, /0x80040220/);
    assert.ok(rowOf('queueitem', 'queueitemid', id), 'the queue item survives the refused delete');
  });

  // ---- Refused calls: the message names the parameter or record it refuses.

  const REFUSALS = [
    // Recorded natively (operations-actions AppendRelatedParty.absent): 405 0x8004023b for a table that is no activity.
    [
      'AppendRelatedParty refuses a non-activity Activity',
      () => act('AppendRelatedParty', { Activity: ref('accounts', accountId), Party: ref('accounts', accountId) }),
      405,
      /unsupported activity type 'account'/,
    ],
    // Recorded natively (operations-actions RemoveParent.absent): another table's reference is read as a systemuser id.
    [
      'RemoveParent reads the Target id as a systemuser id',
      () => act('RemoveParent', { Target: ref('accounts', accountId) }),
      404,
      /Entity 'systemuser' With Id = [0-9a-f-]{36} Does Not Exist/,
    ],
    [
      'SendEmail refuses a call without IssueSend',
      () => act(`emails(${emailId})/Microsoft.Dynamics.CRM.SendEmail`, {}),
      400,
      /IssueSend/,
    ],
    [
      'BackgroundSendEmail refuses a Query that is not an object',
      () => act('BackgroundSendEmail', { Query: 'text' }),
      400,
      /Resource not found for the segment 'text'/,
    ],
    [
      'BackgroundSendEmail refuses a Query over another table',
      () =>
        act('BackgroundSendEmail', {
          Query: { '@odata.type': 'Microsoft.Dynamics.CRM.QueryExpression', EntityName: 'account' },
        }),
      400,
      /email table/,
    ],
    ['CheckIncomingEmail refuses a call without MessageId', () => fn('CheckIncomingEmail()'), 400, /MessageId/],
    [
      'DeliverIncomingEmail refuses a ReceivedOn that is not a date',
      () =>
        act(
          'emails/Microsoft.Dynamics.CRM.DeliverIncomingEmail',
          delivery({ MessageId: 'msg-9', From: '', To: '', ReceivedOn: 'not a date' }),
        ),
      400,
      /ReceivedOn/,
    ],
    [
      'DeliverIncomingEmail refuses an Attachments value that is not a collection of attachment objects',
      () =>
        act(
          'emails/Microsoft.Dynamics.CRM.DeliverIncomingEmail',
          delivery({ MessageId: 'msg-att-2', From: '', To: '', Attachments: 'a.txt' }),
        ),
      400,
      /attachment objects/,
    ],
    [
      'CheckPromoteEmail refuses a DirectionCode that is not an integer',
      // The URI parser refuses the quoted literal before the message reads it, as operations-functions/1797468188669
      // RetrieveMissingComponents.absent answers for an Edm.Binary parameter (400 0x80060888).
      () => fn("CheckPromoteEmail(MessageId='msg-2',DirectionCode='x')"),
      400,
      /"code":"0x80060888","message":"Expression of type 'Edm\.String' cannot be converted to type 'Edm\.Int32'\."/,
    ],
    [
      'DeliverPromoteEmail refuses a call without MessageId',
      () => act(`emails(${emailId})/Microsoft.Dynamics.CRM.DeliverPromoteEmail`, { Body: 'x' }),
      400,
      /MessageId/,
    ],
    [
      'DeliverImmediatePromoteEmail refuses a call without MessageId',
      () => act(`emails(${emailId})/Microsoft.Dynamics.CRM.DeliverImmediatePromoteEmail`, { Body: 'x' }),
      400,
      /MessageId/,
    ],
    [
      'CreateAndSendNewEmail refuses a From that is no user or queue address',
      () => act('CreateAndSendNewEmail', { Subject: 'Hello', From: 'nobody@nowhere.test' }),
      400,
      /From/,
    ],
    [
      'GetTrackingTokenEmail refuses a Subject that is not a string',
      // The payload reader converts the parameter to its declared type first: the ODL conversion answer of the recorded
      // reader templates (dataverse-error-templates.mjs), which names the literal, not the parameter.
      () => act('GetTrackingTokenEmail', { Subject: 5 }),
      400,
      /"code":"0x80048d19".*Cannot convert the literal '5' to the expected type 'Edm\.String'\./,
    ],
    [
      'InstantiateTemplate refuses a TemplateId that is not a GUID',
      // As above: the reader's Edm.Guid conversion answer names the literal, not the parameter.
      () => act('InstantiateTemplate', { TemplateId: 'not-a-guid', ObjectType: 'account', ObjectId: accountId }),
      400,
      /"code":"0x80048d19".*Cannot convert the literal 'not-a-guid' to the expected type 'Edm\.Guid'\./,
    ],
    [
      'RetrieveMailboxTrackingFolders refuses a call without MailboxId',
      () => fn('RetrieveMailboxTrackingFolders()'),
      400,
      /MailboxId/,
    ],
    [
      'SendEmailFromTemplate refuses a call without Target',
      () => act('SendEmailFromTemplate', { TemplateId: templateId, Regarding: ref('accounts', accountId) }),
      400,
      /Target/,
    ],
    ['SendFax refuses a call without IssueSend', () => act('SendFax', { FaxId: faxId }), 400, /IssueSend/],
    [
      'SendTemplate refuses an empty Recipients list',
      () =>
        act('SendTemplate', {
          TemplateId: templateId,
          Sender: ref('systemusers', appUserId),
          Recipients: [],
          Regarding: ref('accounts', accountId),
        }),
      400,
      /Recipients/,
    ],
    [
      'AddToQueue refuses a call without Target',
      () => act(`queues(${queueId})/Microsoft.Dynamics.CRM.AddToQueue`, {}),
      400,
      /Target/,
    ],
    [
      'AddPrincipalToQueue refuses a Principal that is neither a user nor a team',
      () =>
        act(`queues(${queueId})/Microsoft.Dynamics.CRM.AddPrincipalToQueue`, { Principal: ref('accounts', accountId) }),
      400,
      /systemuser or team/,
    ],
    [
      'PickFromQueue refuses a call without RemoveQueueItem',
      () =>
        act(`queueitems(${queueItemId})/Microsoft.Dynamics.CRM.PickFromQueue`, {
          SystemUser: ref('systemusers', basicId),
        }),
      400,
      /RemoveQueueItem/,
    ],
    [
      'ReleaseToQueue answers 404 for a queue item that does not exist',
      () => act(`queueitems(${MISSING})/Microsoft.Dynamics.CRM.ReleaseToQueue`, {}),
      404,
    ],
    // Recorded natively (operations-functions RetrieveUserQueues.systemuser.empty.self): no overload without IncludePublic.
    [
      'RetrieveUserQueues has no overload without IncludePublic',
      () => fn(`systemusers(${appUserId})/Microsoft.Dynamics.CRM.RetrieveUserQueues()`),
      404,
      /Resource not found for the segment 'Microsoft\.Dynamics\.CRM\.RetrieveUserQueues\(\)'/,
    ],
    [
      'RouteTo refuses a call without QueueItem',
      () => act('RouteTo', { Target: ref('queues', queueId) }),
      400,
      /QueueItem/,
    ],
    [
      'RemoveFromQueue answers 404 for a queue item that does not exist',
      () => act(`queueitems(${MISSING})/Microsoft.Dynamics.CRM.RemoveFromQueue`, {}),
      404,
    ],
  ];
  for (const [name, call, status, text] of REFUSALS) it(name, async () => refused(await call(), status, text));

  // ---- SOAP

  it('answers GetTrackingTokenEmail over SOAP through the generic OrganizationRequest dispatch', async () => {
    const body =
      `<s:Envelope ${DECL}><s:Body><Execute xmlns="${NS.svc}"><request i:type="a:OrganizationRequest">` +
      `<a:Parameters><a:KeyValuePairOfstringanyType><b:key>Subject</b:key><b:value i:type="c:string">Quarterly figures</b:value>` +
      `</a:KeyValuePairOfstringanyType></a:Parameters><a:RequestName>GetTrackingTokenEmail</a:RequestName></request></Execute></s:Body></s:Envelope>`;
    const response = await fetch(`${origin}${SOAP_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${appToken}`, 'content-type': 'text/xml; charset=utf-8' },
      body,
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const webToken = (await act('GetTrackingTokenEmail', { Subject: 'Quarterly figures' })).json.TrackingToken;
    assert.match(text, new RegExp(`<b:key>TrackingToken</b:key><b:value[^>]*>${webToken}<`));
  });

  it('SendEmailFromTemplate over SOAP takes the party lists and the regarding id of an SDK request', async () => {
    const rowOfParty = (table, id) =>
      `<a:Entity><a:Attributes>${pair('partyid', refValue(table, id))}</a:Attributes><a:LogicalName>activityparty</a:LogicalName></a:Entity>`;
    const list = (...items) => valueEl('a:EntityCollection', `<a:Entities>${items.join('')}</a:Entities>`);
    const send = async (id, columns) => {
      const target = valueEl(
        'a:Entity',
        `<a:Attributes>${columns.join('')}</a:Attributes><a:Id>${id}</a:Id><a:LogicalName>email</a:LogicalName>`,
      );
      const response = await fetch(`${origin}${SOAP_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${appToken}`, 'content-type': 'text/xml; charset=utf-8' },
        body: execute('SendEmailFromTemplateRequest', 'SendEmailFromTemplate', [
          pair('TemplateId', valueEl('e:guid', templateId)),
          pair('RegardingId', valueEl('e:guid', accountId)),
          pair('RegardingType', str('account')),
          pair('Target', target),
        ]),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
    };
    const parties = (id) =>
      rows('activityparty')
        .filter((row) => same(refIdOf(row.activityid), id) && row.participationtypemask <= 3)
        .map((row) => [row.participationtypemask, refIdOf(row.partyid)])
        .sort(([a], [b]) => a - b);
    const contactId = idIn(await act('contacts', { lastname: 'Reader' }));

    await send('00000000-0000-0000-0000-000000000000', [
      pair('from', list(rowOfParty('systemuser', appUserId))),
      pair('to', list(rowOfParty('account', accountId))),
    ]);
    const created = rows('email').at(-1);
    assert.deepEqual([created.subject, created.statuscode], ['Welcome Contoso Ltd', PENDING]);
    assert.deepEqual(parties(created.activityid), [
      [1, appUserId],
      [2, accountId],
    ]);

    // A stored draft is named by the Entity's Id alone; the list it gives replaces that list only.
    const stored = await act('emails', {
      subject: 'Stored',
      email_activity_parties: [
        { 'partyid_account@odata.bind': `/accounts(${accountId})`, participationtypemask: 2 },
        { 'partyid_account@odata.bind': `/accounts(${accountId})`, participationtypemask: 3 },
      ],
    });
    const count = rows('email').length;
    await send(idIn(stored), [pair('to', list(rowOfParty('contact', contactId)))]);
    assert.equal(rows('email').length, count);
    assert.equal(rowOf('email', 'activityid', idIn(stored)).statuscode, PENDING);
    assert.deepEqual(parties(idIn(stored)), [
      [2, contactId],
      [3, accountId],
    ]);
  });
});
