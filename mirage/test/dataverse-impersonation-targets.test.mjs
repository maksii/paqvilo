// @test-kind observation: live cov4-writes/1797644917067 writes.r4-impersonate-disabled-user* and writes.r4-batch-part-impersonation-other-refusals*, cov5-writes/1797648510646 writes.r5-impersonate-other-disabled-user on invented users
// The organization's system and integration users as impersonation targets, and the caller ids a $batch part leaves aside.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { organizationRecord } from '../lib/organization-context.mjs';

const SYSTEM = '60000000-0000-4000-8000-0000000000b1',
  INTEGRATION = '60000000-0000-4000-8000-0000000000b2',
  RETIRED = '60000000-0000-4000-8000-0000000000b3';

async function fixture(t) {
  const f = await contractModuleFixture(t, { extension: { name: 'invented-none', install() {} } });
  await f.store.transact(() => {
    const users = f.store.state.tables.systemuser;
    for (const [systemuserid, fullname] of [
      [SYSTEM, 'Invented system'],
      [INTEGRATION, 'Invented integration'],
      [RETIRED, 'Invented retired'],
    ])
      users.push({ systemuserid, fullname, isdisabled: true, accessmode: 0 });
    Object.assign(organizationRecord(f.store), { systemuserid: SYSTEM, integrationuserid: INTEGRATION });
  });
  const whoAmI = async (headers) => {
    const response = await f.request('GET', '/WhoAmI', null, headers);
    return { status: response.status, body: await response.json() };
  };
  const self = (await whoAmI({})).body.UserId;
  return { ...f, whoAmI, self };
}

const part = (headers) =>
  `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET /api/data/v9.2/WhoAmI HTTP/1.1\r\nAccept: application/json\r\n${headers}\r\n\r\n`;
const partUsers = (text) => [...text.matchAll(/"UserId":"([^"]+)"/g)].map((m) => m[1]);
const partStatuses = (text) => [...text.matchAll(/HTTP\/1\.1 (\d+)/g)].map((m) => Number(m[1]));

test('the organization system user is refused, its integration user leaves the caller acting, another disabled user is refused', async (t) => {
  const { whoAmI, self } = await fixture(t);
  const system = await whoAmI({ MSCRMCallerID: SYSTEM });
  assert.equal(system.status, 403);
  assert.deepEqual(system.body.error, {
    code: '0x8004a110',
    message: `contextUserId=${self} has correct privileges but allowImpersonationOfOrganizationSystemUser == false. Parameter'user'=${SYSTEM}, callerId=${SYSTEM}.`,
  });
  const integration = await whoAmI({ MSCRMCallerID: INTEGRATION });
  assert.equal(integration.status, 200);
  assert.equal(integration.body.UserId, self);
  // Another disabled user is a 400 naming its licence and the impersonating caller (live cov5-writes/1797648510646
  // writes.r5-impersonate-other-disabled-user).
  const retired = await whoAmI({ MSCRMCallerID: RETIRED });
  assert.equal(retired.status, 400);
  assert.deepEqual(retired.body.error, {
    code: '0x80040225',
    message: `The specified user(Id = ${RETIRED}) is disabled. Consider enabling this user. Additional Details: User IsDisabled=True, IsLicensed=False. ImpersonatingSystemUserId=${self}. OriginalCaller=00000000-0000-0000-0000-000000000000 is different.`,
  });
});

test('a $batch part leaves the batch principal acting for a caller id that cannot be read, names nobody or the system user', async (t) => {
  const { server, bearer, self } = await fixture(t);
  const headers = [
    'CallerObjectId: 7ed11cf0-6633-43f3-b437-e467be4c9506',
    'MSCRMCallerID: not-a-guid',
    `MSCRMCallerID: ${SYSTEM}`,
    `MSCRMCallerID: ${INTEGRATION}`,
  ];
  const sent = await fetch(`${server.origin}/api/data/v9.2/$batch`, {
    method: 'POST',
    headers: {
      authorization: bearer,
      'content-type': 'multipart/mixed; boundary=b',
      prefer: 'odata.continue-on-error',
    },
    body: `${headers.map(part).join('')}--b--\r\n`,
  });
  const text = await sent.text();
  assert.equal(sent.status, 200, text);
  assert.deepEqual(partStatuses(text), [200, 200, 200, 200]);
  assert.deepEqual(partUsers(text), [self, self, self, self]);
});
