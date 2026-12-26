// What the security messages answer for names and ids that do not exist: the order of their checks and the shape of an
// empty answer (dataverse-security-messages.mjs and dataverse-security-messages2.mjs, called as registered operations).
// @test-kind observation: each expectation follows one recorded native Web API capture of the same message on an absent value
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createPrincipals, ensureSecurityModel } from '../lib/dataverse-security.mjs';
import { createRecordHandlers } from '../lib/dataverse-records.mjs';
import { install } from '../lib/dataverse-security-messages.mjs';
import { install as installMessages2 } from '../lib/dataverse-security-messages2.mjs';

const ORIGIN = 'https://org.example.test';
const ORG = '0b8f3e2a-5c4d-4e6f-9a1b-2c3d4e5f6a7b';
const ADMIN_OID = 'cccccccc-0000-4000-8000-000000000001';
const MISSING = 'dddddddd-0000-4000-8000-000000000009';
const SETTINGS = {
  organizationId: ORG,
  tenantId: 'tenant-absent',
  uniqueName: 'absentorg',
  friendlyName: 'Absent Org',
  version: '9.2.25041.00000',
  users: [{ objectId: ADMIN_OID, upn: 'admin@example.test', displayName: 'Admin', roles: ['System Administrator'] }],
};

async function setup() {
  const state = emptyState();
  state.mappings.gizmo = {
    logicalName: 'gizmo',
    entitySet: 'gizmos',
    idColumn: 'gizmoid',
    nameColumn: 'name',
    fields: { name: { dataverseType: 'nvarchar' }, ownerid: { dataverseType: 'lookup' } },
  };
  state.tables.gizmo = [];
  const store = new DataStore({ state });
  await ensureSecurityModel(store, SETTINGS);
  const ops = [];
  const change = (fn) => fn();
  const principals = createPrincipals(store, SETTINGS);
  const api = {
    store,
    clock: () => 0,
    change,
    principals,
    records: createRecordHandlers({ store, change, principals, clock: () => 0 }),
    registry: { register: (op) => ops.push(op) },
    recordHooks: { add: () => {} },
    systemJob: async (job, work) => (await work(), job.name),
  };
  await install(api);
  installMessages2(api);
  const admin = store.tableRows('systemuser').find((u) => u.azureactivedirectoryobjectid === ADMIN_OID);
  const call = async (name, { entity, target, params, body } = {}) => {
    const op = ops.find((o) => o.name === name && (entity === undefined || o.entity === entity));
    return op.handle({
      user: admin,
      caller: null,
      target,
      params,
      body,
      identity: { admin: true },
      origin: ORIGIN,
      version: 'v9.2',
      url: new URL(`${ORIGIN}/api/data/v9.2/`),
    });
  };
  return { ops, call, admin };
}

const refused = (status, inner, message) => (e) =>
  e.status === status && e.details?.innerCode === inner && (message === undefined || e.message === message);

test('single-privilege and Entra set messages refuse an unknown privilege before the user; bound set messages read the user first', async () => {
  const { call, ops, admin } = await setup();
  const absentUser = { id: MISSING, row: null };
  const accepts = (name) => Boolean(ops.find((o) => o.name === name).acceptsTargetReference);
  assert.ok(accepts('RetrieveUserPrivilegeByPrivilegeId') && accepts('RetrieveUserPrivilegeByPrivilegeName'));
  // The bound set messages keep the platform's row lookup, which refuses an absent user before the handler runs.
  assert.ok(!accepts('RetrieveUserSetOfPrivilegesByIds') && !accepts('RetrieveUserSetOfPrivilegesByNames'));
  await assert.rejects(
    call('RetrieveUserPrivilegeByPrivilegeId', { target: absentUser, params: { PrivilegeId: MISSING } }),
    refused(400, '0x80040203', `The privilege(${MISSING}) does not exist.`),
  );
  await assert.rejects(
    call('RetrieveUserSetOfPrivilegesByNames', {
      target: { id: admin.systemuserid, row: admin },
      params: { PrivilegeNames: ['prvNoSuchThing'] },
    }),
    refused(400, '0x80040203', 'The privilege(prvNoSuchThing) does not exist.'),
  );
  await assert.rejects(
    call('RetrieveAadUserSetOfPrivilegesByIds', { params: { DirectoryObjectId: MISSING, PrivilegeIds: [MISSING] } }),
    refused(400, '0x80040203', `The privilege(${MISSING}) does not exist.`),
  );
  // A known privilege on an absent user is the user's not-found.
  await assert.rejects(
    call('RetrieveUserPrivilegeByPrivilegeName', { target: absentUser, params: { PrivilegeName: 'prvReadUser' } }),
    (e) => e.status === 404,
  );
});

// @test-kind observation: online-behaviour-parity list-bg-enhanced c-look (runs a and b) and c-more, 2026-12-25: 400 0x80041d28 for a random id and for the id that operations-functions RetrieveAadUserRoles.absent read as an empty list on 2026-12-17; the empty id is refused before the privilege is looked up
test('the Entra functions refuse an unknown and an empty object id', async () => {
  const { call } = await setup();
  const EMPTY = '00000000-0000-0000-0000-000000000000';
  const unknown = `The User Object Id (${MISSING}) does not exist. Ensure User account exists in AAD or Microsoft Entra ID.`;
  for (const [name, args, absent] of [
    ['RetrieveAadUserRoles', {}],
    ['RetrieveAadUserPrivileges', {}],
    [
      'RetrieveAadUserSetOfPrivilegesByNames',
      { PrivilegeNames: ['prvReadUser'] },
      { PrivilegeNames: ['prvNoSuchThing'] },
    ],
  ]) {
    await assert.rejects(
      call(name, { params: { DirectoryObjectId: MISSING, ...args } }),
      refused(400, '0x80041d28', unknown),
      name,
    );
    await assert.rejects(
      call(name, { params: { DirectoryObjectId: EMPTY, ...(absent ?? args) } }),
      refused(400, '0x80040203', 'Expected non-empty Guid.'),
      name,
    );
  }
});

test('the privileges of an Entra user carry the empty record filter', async () => {
  const { call } = await setup();
  const own = await call('RetrieveAadUserPrivileges', { params: { DirectoryObjectId: ADMIN_OID } });
  const entry = own.body.RolePrivileges[0];
  assert.equal(entry.RecordFilterId, '00000000-0000-0000-0000-000000000000');
  assert.equal(entry.RecordFilterUniqueName, '');
});

test('an absent manager has no child users and an absent business unit has no hierarchy', async () => {
  const { call } = await setup();
  const users = await call('RetrieveAllChildUsersSystemUser', {
    entity: 'systemuser',
    target: { id: MISSING, row: null },
  });
  assert.deepEqual(users.body.value, []);
  assert.match(users.body['@odata.context'], /#systemusers$/);
  const units = await call('RetrieveBusinessHierarchyBusinessUnit', {
    entity: 'businessunit',
    target: { id: MISSING, row: null },
  });
  assert.deepEqual(units.body.value, []);
});

test('an unknown table name is a metadata cache miss, an absent typed target is its row not-found', async () => {
  const { call } = await setup();
  await assert.rejects(
    call('RetrieveAccessOrigin', { params: { LogicalName: 'nosuchtable', ObjectId: MISSING, PrincipalId: MISSING } }),
    (e) => refused(400, '0x80041102')(e) && /name = 'nosuchtable' with namemapping = 'Platform'/.test(e.message),
  );
  await assert.rejects(
    call('RetrievePrincipalAccessInfo', {
      entity: 'team',
      target: { id: MISSING, row: null },
      params: { EntityName: 'nosuchtable', ObjectId: MISSING },
    }),
    (e) => refused(400, '0x80041102')(e) && /namemapping = 'Logical'/.test(e.message),
  );
  const typed = { '@odata.type': 'Microsoft.Dynamics.CRM.gizmo', gizmoid: MISSING };
  for (const name of ['RetrieveSharedPrincipalsAndAccess', 'RetrieveSharedLinks'])
    await assert.rejects(call(name, { params: { Target: typed } }), (e) => e.status === 404 && /gizmo/.test(e.message));
});

test('GetConsentLink refuses a redirect url that is not absolute before it reads the connection instance', async () => {
  const { call } = await setup();
  await assert.rejects(
    call('GetConsentLink', {
      entity: 'connectioninstance',
      target: { id: MISSING, row: null },
      body: { redirectUrl: 'not-a-url' },
    }),
    refused(400, '0x80040265', 'Redirect url is invalid: '),
  );
});
