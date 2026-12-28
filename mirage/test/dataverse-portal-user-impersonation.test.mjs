// @test-kind observation: Dataverse Web API v9.2 and SOAP, 2026-12-25, runs a to e with a throwaway application whose roles changed (list-bg-enhanced caller3); a licensed person with System Administrator is refused as well (a second organization member's recording of the same day)
// Who may act as the user a portal with enhanced authorization maps a visitor to: that user has no licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startOrderPeople } from './support/order-access.mjs';
import { createPrincipals } from '../lib/dataverse-security.mjs';

const LICENCE = (target, caller) =>
  `The user(Id = ${target}, accessMode = 0) has not been assigned any License. Please contact your system administrator to assign license to this user for the action to succeed. Additional Details: User IsDisabled=False, IsLicensed=False. ImpersonatingSystemUserId=${caller}. OriginalCaller=00000000-0000-0000-0000-000000000000 is different.`;
const MISSING = (target, caller) =>
  new RegExp(
    `^contextUserId=${caller} is missing privilege prvActOnBehalfOfAnotherUser\\(PrivilegeId: [0-9a-f-]{36}, Parameter'user'=${target}, callerId=${target}\\)$`,
  );

test('only an application with prvPortalApplication acts as a portal user', async (t) => {
  const org = await startOrderPeople(['admin', 'plain', 'delegate', 'portal', 'half', 'visitor', 'colleague']);
  t.after(() => org.close());
  const ACT = 'prvActOnBehalfOfAnotherUser',
    PORTAL = 'prvPortalApplication';
  await org.assign('plain', await org.role('Plain', 'Global'));
  await org.assign('delegate', await org.role('Delegate', 'Global', { extra: [ACT] }));
  await org.assign('portal', await org.role('Portal application', 'Global', { extra: [ACT, PORTAL] }));
  await org.assign('half', await org.role('Portal only', 'Global', { extra: [PORTAL] }));
  await org.store.transact(() => {
    const row = org.store.tableRows('systemuser').find((user) => user.systemuserid === org.uid.visitor);
    Object.assign(row, { systemmanagedusertype: 1, accessmode: 0, applicationid: null });
  });
  const { visitor, colleague } = org.uid;
  const as = async (who, target) => {
    const { status, body } = await org.call(who, 'GET', 'WhoAmI', undefined, { MSCRMCallerID: target });
    return status === 200 ? body.UserId : [status, body.error.code, body.error.message];
  };
  for (const who of ['admin', 'portal']) assert.equal(await as(who, visitor), visitor, who);
  // The licence is checked before the privilege to act for others.
  for (const who of ['plain', 'delegate'])
    assert.deepEqual(await as(who, visitor), [403, '0x8004d24b', LICENCE(visitor, org.uid[who])], who);
  for (const who of ['admin', 'delegate', 'portal']) assert.equal(await as(who, colleague), colleague, who);
  for (const [who, target] of [
    ['plain', colleague],
    ['half', visitor],
    ['half', colleague],
  ]) {
    const [status, code, message] = await as(who, target);
    assert.deepEqual([status, code], [403, '0x8004a110'], who);
    assert.match(message, MISSING(target, org.uid[who]));
  }
  // A person is refused with every privilege.
  const userRow = (id) => org.store.tableRows('systemuser').find((user) => user.systemuserid === id);
  const person = { ...userRow(org.uid.admin), applicationid: null };
  const refusal = createPrincipals(org.store).impersonationRefusal(person, userRow(visitor));
  assert.equal(refusal.message, LICENCE(visitor, org.uid.admin));

  const soap = async (who, target) => {
    const response = await fetch(`${org.api.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${org.tokens[who]}`,
        'content-type': 'text/xml; charset=utf-8',
        soapaction: 'http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/Execute',
      },
      body: `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Header><CallerId xmlns="http://schemas.microsoft.com/xrm/2011/Contracts">${target}</CallerId></s:Header><s:Body><Execute xmlns="http://schemas.microsoft.com/xrm/2011/Contracts/Services" xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><request i:type="b:WhoAmIRequest" xmlns:a="http://schemas.microsoft.com/xrm/2011/Contracts" xmlns:b="http://schemas.microsoft.com/crm/2011/Contracts"><a:Parameters xmlns:c="http://schemas.datacontract.org/2004/07/System.Collections.Generic"/><a:RequestId i:nil="true"/><a:RequestName>WhoAmI</a:RequestName></request></Execute></s:Body></s:Envelope>`,
    });
    const text = await response.text();
    return [response.status, /<ErrorCode[^>]*>([^<]*)/.exec(text)?.[1] ?? null];
  };
  assert.deepEqual(await soap('portal', visitor), [200, null]);
  assert.deepEqual(await soap('delegate', visitor), [500, '-2147167669']);
  assert.deepEqual(await soap('half', visitor), [500, '-2147180272']);
  assert.deepEqual(await soap('delegate', colleague), [200, null]);
});
