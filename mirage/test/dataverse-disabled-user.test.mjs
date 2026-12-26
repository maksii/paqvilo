// @test-kind observation: live recordings of 2026-12-23 (two agreeing runs, an application user, normal again after enabling): RetrievePrincipalAccess for a disabled user, impersonation of one, and the plug-in service of a disabled or unknown user
// Tables, people and roles are invented; loopback only.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { sdkFault } from '../lib/plugin-sdk-messages.mjs';
import { CRM, startOrderPeople } from './support/order-access.mjs';

const EMPTY = '00000000-0000-0000-0000-000000000000';

describe('a disabled user', () => {
  let org, own, shared, ann, system;
  const enable = (isdisabled) =>
    org.store.transact(() => {
      org.store.state.tables.systemuser.find((row) => row.systemuserid === ann).isdisabled = isdisabled;
    });
  before(async () => {
    org = await startOrderPeople(['admin', 'ann']);
    ann = org.uid.ann;
    system = org.store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM').systemuserid;
    await org.assign('ann', await org.role('Orders', 'Basic'));
    own = await org.order('own', `systemusers(${ann})`);
    shared = await org.order('shared', `systemusers(${org.uid.admin})`);
    await org.share(shared, 'systemuser', ann, 'ReadAccess');
    await enable(true);
  });
  after(() => org?.close());

  const text = (origin) =>
    `The specified user(Id = ${ann}) is disabled. Consider enabling this user. Additional Details: User IsDisabled=True, ` +
    `IsLicensed=False. ${origin} is different.`;
  const answered = ({ status, body }) => [status, body.error?.code, body.error?.message];
  const accessTo = (id) => {
    const target = encodeURIComponent(JSON.stringify({ '@odata.id': `x_orders(${id})` }));
    return org.call('admin', 'GET', `systemusers(${ann})/${CRM}.RetrievePrincipalAccess(Target=@t)?@t=${target}`);
  };
  // The services of a plug-in that an administrator starts: a request of the service for `userId`.
  const request = (userId, method, ...args) =>
    org.store.withOperationContext(() =>
      dispatchSdkCall({
        store: org.store,
        profile: { userId: org.uid.admin, evidence: 'Invented run-as step', grants: [] },
        invokingUserId: org.uid.admin,
        initiatingUserId: org.uid.admin,
        message: { method, userId, arguments: args },
      }),
    );
  const retrieve = (userId) => request(userId, 'Retrieve', 'x_order', own, { $type: 'ColumnSet', allColumns: true });
  const faultOf = (run) => {
    try {
      run();
    } catch (error) {
      return { status: error.status, code: sdkFault(error).errorCode, message: error.message };
    }
    return null;
  };

  test('has no access to ask about, for its own row or a shared one', async () => {
    for (const id of [own, shared])
      assert.deepEqual(answered(await accessTo(id)), [400, '0x80040225', text(`OriginalCaller=${org.uid.admin}`)]);
  });

  // @test-kind unproven: the same message from a plug-in is not recorded; it answers as the Web API does
  test('has no access to ask about in a plug-in either', () => {
    const reference = (logicalName, id) => ({ $type: 'EntityReference', logicalName, id, name: null });
    const values = { Target: reference('x_order', own), Principal: reference('systemuser', ann) };
    const parameters = { $type: 'ParameterCollection', values };
    const ask = { $type: 'OrganizationRequest', requestName: 'RetrievePrincipalAccess', parameters };
    assert.equal(
      faultOf(() => request(org.uid.admin, 'Execute', ask)).message,
      text(`OriginalCaller=${org.uid.admin}`),
    );
  });

  test('is not impersonated', async () => {
    const answer = await org.call('admin', 'GET', 'x_orders', undefined, { MSCRMCallerID: ann });
    const message = text(`ImpersonatingSystemUserId=${org.uid.admin}. OriginalCaller=${EMPTY}`);
    assert.deepEqual(answered(answer), [400, '0x80040225', message]);
  });

  test('is refused by the first request of its plug-in service, as an unknown user is', () => {
    assert.deepEqual(
      faultOf(() => retrieve(ann)),
      { status: 400, code: -2147220955, message: text(`ImpersonatingSystemUserId=${system}. OriginalCaller=${EMPTY}`) },
    );
    const unknown = '11111111-2222-4333-8444-555555555599';
    const { code, message } = faultOf(() => retrieve(unknown));
    assert.deepEqual([code, message], [-2147220969, `Entity 'systemuser' With Id = ${unknown} Does Not Exist`]);
  });

  test('has its access again once it is enabled', async () => {
    await enable(false);
    assert.match((await accessTo(own)).body.AccessRights, /ReadAccess/);
    assert.equal((await accessTo(shared)).body.AccessRights, 'ReadAccess');
    assert.equal(retrieve(ann).attributes.x_name, 'own');
  });
});
