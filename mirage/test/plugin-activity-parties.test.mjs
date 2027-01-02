// @test-kind unproven: a plug-in's SDK Create and Update of an email with party lists (Microsoft Learn: "ActivityParty entity", "Entity.RelatedEntities") write the parties as the Web API does; no recording of the stored parties exists
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
import { signedInDataverse } from './support/signed-in-dataverse.mjs';

const id = (n) => `66666666-6666-4666-8666-6666666666${String(n).padStart(2, '0')}`;
const [APP, QUEUE, CONTACT, OTHER] = [1, 2, 3, 4].map(id);
const [FROM, TO, OWNER] = [1, 2, 9];

async function organization(t) {
  const state = emptyState();
  Object.assign(state.tables, {
    queue: [{ queueid: QUEUE, name: 'Desk', emailaddress: 'desk@example.invalid' }],
    contact: [
      { contactid: CONTACT, fullname: 'Reader', emailaddress1: 'reader@example.invalid' },
      { contactid: OTHER, fullname: 'Second', emailaddress1: 'second@example.invalid' },
    ],
  });
  const { store } = await signedInDataverse(t, { app: APP, secret: 'INVENTED_PLUGIN_PARTIES_SECRET', state });
  const user = store.tableRows('systemuser').find((row) => row.applicationid === APP);
  const profile = { userId: user.systemuserid, evidence: 'Invented', grants: [] };
  const sdk = (method, entity) =>
    dispatchSdkCall({
      store,
      profile,
      diagnostic: () => {},
      invokingUserId: user.systemuserid,
      initiatingUserId: user.systemuserid,
      message: { method, userId: user.systemuserid, arguments: [entity] },
    });
  const parties = () =>
    store
      .tableRows('activityparty')
      .map((row) => [row.participationtypemask, row.partyid?.id ?? null])
      .sort(([a], [b]) => a - b);
  return { store, user, sdk, parties, email: () => store.tableRows('email')[0] };
}
const row = (logicalName, attributes, more) => ({ $type: 'Entity', logicalName, attributes, ...more });
const party = (logicalName, key, extra = {}) =>
  row('activityparty', { partyid: { $type: 'EntityReference', logicalName, id: key }, ...extra });
const collection = (...entities) => ({ $type: 'EntityCollection', entityName: 'activityparty', entities });
const array = (...values) => ({ $type: 'SdkArray', elementType: 'Entity', values });

test('party lists of an SDK Create and Update become the parties of the email', async (t) => {
  const { user, sdk, parties, email } = await organization(t);
  const created = sdk(
    'Create',
    row('email', {
      subject: 'Hello',
      from: collection(party('queue', QUEUE)),
      to: array(party('contact', CONTACT)),
    }),
  );
  assert.deepEqual(parties(), [
    [FROM, QUEUE],
    [TO, CONTACT],
    [OWNER, user.systemuserid],
  ]);
  assert.deepEqual([email().sender, email().torecipients], ['desk@example.invalid', 'reader@example.invalid;']);
  // A list replaces the parties of its own type only.
  sdk('Update', row('email', { to: collection(party('contact', OTHER)) }, { id: created.value }));
  assert.deepEqual(parties(), [
    [FROM, QUEUE],
    [TO, OTHER],
    [OWNER, user.systemuserid],
  ]);
  assert.deepEqual([email().sender, email().torecipients], ['desk@example.invalid', 'second@example.invalid;']);
});

test('parties given as related entities stamp the addresses of the email', async (t) => {
  const { sdk, parties, email } = await organization(t);
  const option = (value) => ({ $type: 'OptionSetValue', value });
  const relatedEntities = [
    {
      relationship: { $type: 'Relationship', schemaName: 'email_activity_parties' },
      entities: collection(
        party('queue', QUEUE, { participationtypemask: option(FROM) }),
        party('contact', CONTACT, { participationtypemask: option(TO) }),
      ),
    },
  ];
  sdk('Create', row('email', { subject: 'Hello' }, { relatedEntities }));
  assert.deepEqual(parties().slice(0, 2), [
    [FROM, QUEUE],
    [TO, CONTACT],
  ]);
  assert.deepEqual([email().sender, email().torecipients], ['desk@example.invalid', 'reader@example.invalid;']);
});

test('the service of a JavaScript handler takes party lists and refuses them without the privileges', async (t) => {
  const { store, user, parties } = await organization(t);
  const reference = (logical_name, key) => ({ partyid: { id: key, logical_name } });
  const values = { subject: 'Hello', from: [reference('queue', QUEUE)], to: [reference('contact', CONTACT)] };
  const service = (dataverseSecurity) =>
    localOrganizationService(store, {
      userId: dataverseSecurity.systemuserid,
      evidence: 'Invented',
      grants: [],
      dataverseSecurity,
    });
  const principals = store.recordPipeline.organizationApi.principals;
  service(principals.byId(user.systemuserid)).create('email', values);
  assert.deepEqual(parties().slice(0, 2), [
    [FROM, QUEUE],
    [TO, CONTACT],
  ]);
  const plain = store.create('systemuser', { fullname: 'Plain', domainname: 'plain@contoso.test' }, { admin: true });
  const { systemuserid } = await plain;
  assert.throws(() => service(principals.byId(systemuserid)).create('email', values), /prvCreateActivity/);
  assert.equal(store.tableRows('email').length, 1);
});
