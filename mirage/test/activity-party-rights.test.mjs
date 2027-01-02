// @test-kind observation: recorded 2027-01-01 in a hosted environment, two runs that agree: what the parties of an email ask of a limited user through the Dataverse Web API, and of a signed-in visitor through the Web API of a portal with the enhanced data model
// The people, the roles and the site are invented; loopback only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { startOrderPeople } from './support/order-access.mjs';

const CONTACT = 'a1000000-0000-4000-8000-000000000001';
const reader = { contactid: CONTACT, lastname: 'Reader', emailaddress1: 'reader@example.invalid' };
const [TO, OWNER] = [2, 9];
const withParty = (party) => ({ email_activity_parties: [{ participationtypemask: TO, ...party }] });
const toContact = withParty({ 'partyid_contact@odata.bind': `/contacts(${CONTACT})` });
const toAddress = withParty({ addressused: 'x@example.invalid' });
const partiesOf = (store, id) =>
  store
    .tableRows('activityparty')
    .filter((party) => party.activityid?.id === id)
    .map((party) => [party.participationtypemask, party.addressused ?? null])
    .sort(([a], [b]) => a - b);

const [WRITE, APPEND, APPEND_TO] = ['prvWriteActivity', 'prvAppendActivity', 'prvAppendToActivity'];
const TO_CONTACT = 'prvAppendToContact';
// The rights beside Create and Read on Activity and Read on Contact, and the privilege that each request lacks: a create
// without parties, to a contact and to an address, an update of the subject and one of the parties.
const ROLES = {
  all: [
    [WRITE, APPEND, APPEND_TO, TO_CONTACT],
    [null, null, null, null, null],
  ],
  'no Append To': [
    [WRITE, APPEND, TO_CONTACT],
    [null, APPEND_TO, APPEND_TO, null, APPEND_TO],
  ],
  'no Append': [
    [WRITE, APPEND_TO, TO_CONTACT],
    [null, APPEND, APPEND, null, APPEND],
  ],
  'Write only': [
    [WRITE, TO_CONTACT],
    [null, APPEND_TO, APPEND_TO, null, APPEND_TO],
  ],
  'Create only': [[TO_CONTACT], [null, APPEND_TO, APPEND_TO, WRITE, WRITE]],
  'no Write': [
    [APPEND, APPEND_TO, TO_CONTACT],
    [null, null, null, WRITE, WRITE],
  ],
  'no Append To on Contact': [
    [WRITE, APPEND, APPEND_TO],
    [null, TO_CONTACT, null, null, TO_CONTACT],
  ],
};
test('the parties of an email ask a limited user for the rights that were recorded', async (t) => {
  const org = await startOrderPeople(['admin', ...Object.keys(ROLES)]);
  ownedFixture(t).add(() => org.close());
  await org.must('POST', 'contacts', reader);
  const base = ['User', 'Organization', 'BusinessUnit', 'Contact', 'Activity'].map((noun) => `prvRead${noun}`);
  for (const [name, [rights, lacking]] of Object.entries(ROLES)) {
    const extra = [...base, 'prvCreateActivity', ...rights];
    await org.assign(name, await org.role(`Role ${name}`, 'Global', { rights: [], extra }));
    const old = withParty({ addressused: 'old@example.invalid' });
    const { activityid } = await org.must('POST', 'emails', { subject: 'Stored', ...old });
    const answers = [];
    for (const [method, route, body] of [
      ['POST', 'emails', { subject: 'New' }],
      ['POST', 'emails', { subject: 'New', ...toContact }],
      ['POST', 'emails', { subject: 'New', ...toAddress }],
      ['PATCH', `emails(${activityid})`, { subject: 'Changed' }],
      ['PATCH', `emails(${activityid})`, toContact],
    ]) {
      const { status, body: answer } = await org.call(name, method, route, body);
      if (status < 300) answers.push(null);
      else {
        assert.deepEqual([status, answer.error.code], [403, '0x80040220'], `${name}: ${answer.error.message}`);
        answers.push(/is missing (\w+) privilege/.exec(answer.error.message)[1]);
      }
    }
    assert.deepEqual(answers, lacking, name);
    // A refused update leaves the parties as they were.
    const address = lacking.at(-1) ? 'old@example.invalid' : 'reader@example.invalid';
    assert.deepEqual(
      partiesOf(org.store, activityid),
      [
        [TO, address],
        [OWNER, null],
      ],
      name,
    );
  }
});

const G = (n) => `66666666-6666-4666-8666-${String(n).padStart(12, '0')}`;
const MEMBER = G(1);
/**
 * A portal whose members have a Global permission on email and on `tables`; `enabled` tables have the Web API settings, and
 * the permission on activityparty lacks the right `without`.
 */
async function startPortal(t, tables, enabled, { enhanced = false, without } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'party-rights-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const permission = (table, index) => ({
    adx_entitypermissionid: G(10 + index),
    adx_entityname: table,
    adx_entitylogicalname: table,
    adx_scope: 756150000,
    adx_entitypermission_webrole: [MEMBER],
    ...Object.fromEntries(['read', 'create', 'write', 'append', 'appendto'].map((right) => [`adx_${right}`, true])),
    ...(without && table === 'activityparty' ? { [without]: false } : {}),
  });
  const settings = enabled.flatMap((table) => [
    { adx_name: `Webapi/${table}/enabled`, adx_value: 'true' },
    { adx_name: `Webapi/${table}/fields`, adx_value: '*' },
  ]);
  for (const [file, value] of Object.entries({
    'website.yml': `adx_name: Invented\nadx_websiteid: ${G(90)}\nadx_enhancedauthorization: ${enhanced}\n`,
    'webrole.yml': JSON.stringify([{ adx_webroleid: MEMBER, adx_name: 'Member' }]),
    'tablepermission.yml': JSON.stringify(['email', ...tables].map(permission)),
    'sitesetting.yml': JSON.stringify([{ adx_name: 'Webapi/error/innererror', adx_value: 'true' }, ...settings]),
  }))
    await fs.writeFile(path.join(root, file), value);
  const dataverse = { enabled: true, port: 0 };
  const app = await createSimulator({ sourceDir: root, watch: false, port: 0, observed: null, dataverse });
  ownedFixture(t).add(() => app.close());
  await app.store.create('contact', reader, { admin: true });
  const { cookieHeader: cookie } = app.signIn(CONTACT, { roles: ['Member'] });
  const headers = { cookie, __RequestVerificationToken: app.csrf, 'content-type': 'application/json' };
  const send = (set, body) => fetch(`${app.url}/_api/${set}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const post = async (body) => {
    const known = new Set(app.store.tableRows('email').map((row) => row.activityid));
    const response = await send('emails', body);
    const text = await response.text();
    const made = app.store.tableRows('email').filter((row) => !known.has(row.activityid));
    const { code, message, innererror } = text ? JSON.parse(text).error : {};
    if (response.status === 204) return partiesOf(app.store, made[0].activityid);
    assert.deepEqual(made, [], 'a refused request leaves no email');
    return [response.status, code, message, innererror.type];
  };
  return { app, send, post };
}
const REFUSED = [
  403,
  '90040106',
  'You don’t have permission to associate or disassociate table activityparty to email',
  'EntityPermissionAppendToIsMissingDuringAssociationChange',
];
const PLATFORM = [OWNER, null];
// The authorization mode of the recorded portal is not stated, so both are checked.
for (const enhanced of [false, true])
  test(`the portal asks a permission on activityparty for the parties of an email, enhanced authorization ${enhanced}`, async (t) => {
    const granted = [
      [[TO, 'x@example.invalid'], PLATFORM],
      [[TO, 'reader@example.invalid'], PLATFORM],
    ];
    for (const [tables, enabled, answers] of [
      [['contact'], ['email'], [REFUSED, REFUSED]],
      [['contact'], ['email', 'activityparty'], [REFUSED, REFUSED]],
      [['contact', 'activityparty'], ['email', 'activityparty'], granted],
    ]) {
      const { post } = await startPortal(t, tables, enabled, { enhanced });
      const label = `${tables} ${enabled}`;
      assert.deepEqual(await post({ subject: 'None' }), [PLATFORM], label);
      assert.deepEqual(
        [await post({ subject: 'A', ...toAddress }), await post({ subject: 'C', ...toContact })],
        answers,
        label,
      );
    }
  });

// @test-kind contract: a party names its contact as any bind does, with Append on that table (mirage/docs/dataverse-parity.md, Portal associations); the rights of the recorded visitor on the contact are not stated
test('a party names a contact only for a visitor with a permission on contact', async (t) => {
  const { post } = await startPortal(t, ['activityparty'], ['email', 'activityparty']);
  const [status, code, message] = await post({ subject: 'C', ...toContact });
  assert.deepEqual([status, code], [403, '90040106']);
  assert.match(message, /table contact to activityparty/);
});

// @test-kind unproven: no permission on activityparty with fewer rights and no other activity was recorded; they ask nothing for parties and store none
test('the portal asks nothing for the parties that were not recorded', async (t) => {
  const { app, post } = await startPortal(t, ['contact', 'activityparty'], ['email', 'activityparty'], {
    without: 'adx_append',
  });
  assert.deepEqual(await post({ subject: 'A', ...toAddress }), [PLATFORM]);
  assert.equal(app.store.tableRows('activityparty').length, 1);
  const tasks = await startPortal(t, ['contact', 'task'], ['task']);
  const parties = { task_activity_parties: [{ ...toContact.email_activity_parties[0], participationtypemask: 8 }] };
  assert.equal((await tasks.send('tasks', { subject: 'T', ...parties })).status, 204);
  assert.equal(tasks.app.store.tableRows('activityparty').length, 0);
});

// @test-kind unproven: neither a role below organization level, nor an upsert that creates the email, nor another activity was recorded; they ask what they asked before
test('new parties ask only the recorded rights of a user', async (t) => {
  const org = await startOrderPeople(['admin', 'deep', 'writer']);
  ownedFixture(t).add(() => org.close());
  await org.must('POST', 'contacts', reader);
  const base = ['User', 'Organization', 'BusinessUnit', 'Contact', 'Activity'].map((noun) => `prvRead${noun}`);
  const writes = { rights: [], extra: [...base, 'prvCreateActivity', WRITE, TO_CONTACT] };
  for (const who of ['deep', 'writer']) await org.assign(who, await org.role(`Role ${who}`, 'Global', writes));
  const own = { rights: [], extra: [APPEND, APPEND_TO], extraDepth: 'Basic' };
  await org.assign('deep', await org.role('Own activities', 'Basic', own));
  const { activityid } = await org.must('POST', 'emails', { subject: 'Of another user' });
  assert.equal((await org.call('deep', 'PATCH', `emails(${activityid})`, toContact)).status, 200);
  assert.deepEqual(partiesOf(org.store, activityid), [
    [TO, 'reader@example.invalid'],
    [OWNER, null],
  ]);
  const created = await org.call('writer', 'PATCH', `emails(${G(50)})`, { subject: 'New', ...toContact });
  assert.equal(created.status, 201);
  const letter = await org.must('POST', 'letters', { subject: 'Letter' });
  const { email_activity_parties: letter_activity_parties } = toContact;
  const changed = await org.call('writer', 'PATCH', `letters(${letter.activityid})`, { letter_activity_parties });
  assert.equal(changed.status, 200);
});
