// @test-kind security: whoever acts for another user has only the rights that both hold, over the Web API and SOAP and where a message asks for a role by its name; no native capture is cited
import test from 'node:test';
import assert from 'node:assert/strict';
import { startOrderPeople } from './support/order-access.mjs';

const CONTRACTS = 'http://schemas.microsoft.com/xrm/2011/Contracts';
const ACT = 'prvActOnBehalfOfAnotherUser';

async function people(t) {
  const org = await startOrderPeople(['admin', 'delegate', 'second']);
  t.after(() => org.close());
  await org.assign('delegate', await org.role('Delegates', 'Basic', { rights: ['Read'], extra: [ACT] }));
  await org.assign('second', await org.role('System delegates', 'Basic', { rights: ['Read'], extra: [ACT] }));
  const roles = await org.call('admin', 'GET', "roles?$select=roleid&$filter=name eq 'System Administrator'");
  const adminRole = roles.body.value[0].roleid;
  /** One SOAP operation of `who` in the name of the administrator; the status. */
  const soap = async (who, operation, body) => {
    const services = `${CONTRACTS}/Services`;
    const response = await fetch(`${org.api.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${org.tokens[who]}`,
        'content-type': 'text/xml; charset=utf-8',
        soapaction: `"${services}/IOrganizationService/${operation}"`,
      },
      body: `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:a="${CONTRACTS}" xmlns:b="http://schemas.datacontract.org/2004/07/System.Collections.Generic" xmlns:i="http://www.w3.org/2001/XMLSchema-instance" xmlns:c="http://www.w3.org/2001/XMLSchema"><s:Header><a:CallerId>${org.uid.admin}</a:CallerId></s:Header><s:Body><${operation} xmlns="${services}">${body}</${operation}></s:Body></s:Envelope>`,
    });
    await response.text();
    return response.status;
  };
  return { ...org, adminRole, soap, asAdmin: { MSCRMCallerID: org.uid.admin } };
}

test('SOAP CallerId gives no row and no role that the caller has no right to', async (t) => {
  const org = await people(t);
  const row = await org.order('Invented order', `systemusers(${org.uid.admin})`);
  const operations = {
    Retrieve: `<entityName>x_order</entityName><id>${row}</id><columnSet><a:AllColumns>true</a:AllColumns></columnSet>`,
    Update: `<entity><a:Attributes><a:KeyValuePairOfstringanyType><b:key>x_name</b:key><b:value i:type="c:string">Changed</b:value></a:KeyValuePairOfstringanyType></a:Attributes><a:Id>${row}</a:Id><a:LogicalName>x_order</a:LogicalName></entity>`,
    Associate: `<entityName>systemuser</entityName><entityId>${org.uid.delegate}</entityId><relationship><a:SchemaName>systemuserroles_association</a:SchemaName></relationship><relatedEntities><a:EntityReference><a:Id>${org.adminRole}</a:Id><a:LogicalName>role</a:LogicalName></a:EntityReference></relatedEntities>`,
    Delete: `<entityName>x_order</entityName><id>${row}</id>`,
  };
  for (const [operation, body] of Object.entries(operations))
    assert.equal(await org.soap('delegate', operation, body), 500, operation);
  const { body } = await org.call('admin', 'GET', `x_orders(${row})?$select=x_name`);
  assert.equal(body.x_name, 'Invented order');
  const held = await org.call(
    'admin',
    'GET',
    `systemusers(${org.uid.delegate})/systemuserroles_association?$select=name`,
  );
  assert.deepEqual(
    held.body.value.map(({ name }) => name),
    ['Delegates'],
  );
  // An administrator that names itself or acts for another one keeps its rights.
  assert.equal(await org.soap('admin', 'Retrieve', operations.Retrieve), 200);
  await org.assign('second', org.adminRole);
  assert.equal(await org.soap('second', 'Update', operations.Update), 200);
});

test('a message for administrators refuses a caller that only names one', async (t) => {
  const org = await people(t);
  await org.assign('second', org.adminRole);
  const messages = [
    ['GET', 'RetrieveDataEncryptionKey'],
    ['POST', 'SetDataEncryptionKey', { EncryptionKey: 'Invented-Key-0123456789abcdef!', ChangeEncryptionKey: false }],
    ['POST', 'EmptyRecycleBin', {}],
    ['POST', 'UpdateFeatureConfig', { FeatureType: 1, ConfigData: '{}' }],
    ['POST', 'InstallSampleData', {}],
  ];
  for (const [method, route, body] of messages) {
    const { status, body: answer } = await org.call('delegate', method, route, body, org.asAdmin);
    assert.equal(status, 403, `${route} ${JSON.stringify(answer)?.slice(0, 200)}`);
    const allowed = await org.call('second', method, route, body, org.asAdmin);
    assert.notEqual(allowed.status, 403, `${route} for two administrators`);
  }
});

test('the metadata functions need the privileges that the definitions need', async (t) => {
  const org = await startOrderPeople(['admin', 'reader', 'entity', 'attribute', 'relationship']);
  t.after(() => org.close());
  const needed = { entity: 'prvReadEntity', attribute: 'prvReadAttribute', relationship: 'prvReadRelationship' };
  const all = Object.values(needed);
  await org.assign('reader', await org.role('Reader', 'Basic', { rights: ['Read'], extra: all }));
  for (const [who, name] of Object.entries(needed)) {
    const extra = all.filter((item) => item !== name);
    await org.assign(who, await org.role(`Without ${name}`, 'Basic', { rights: ['Read'], extra }));
  }
  const id = '@m=00000000-0000-0000-0000-000000000000&@r=true';
  const functions = [
    `RetrieveEntity(EntityFilters=@f,LogicalName=@n,MetadataId=@m,RetrieveAsIfPublished=@r)?@f=Microsoft.Dynamics.CRM.EntityFilters'Entity'&@n='x_order'&${id}`,
    `RetrieveAttribute(EntityLogicalName=@e,LogicalName=@n,MetadataId=@m,RetrieveAsIfPublished=@r)?@e='x_order'&@n='x_name'&${id}`,
    "RetrieveAllEntities(EntityFilters=@f,RetrieveAsIfPublished=@r)?@f=Microsoft.Dynamics.CRM.EntityFilters'Entity'&@r=true",
  ];
  for (const route of functions) {
    assert.equal((await org.call('reader', 'GET', route)).status, 200, route);
    for (const [who, name] of Object.entries(needed)) {
      const { status, body } = await org.call(who, 'GET', route);
      assert.deepEqual([status, body.error.code], [403, '0x80040220'], `${who} ${route}`);
      assert.match(body.error.message, new RegExp(`PrivilegeName: ${name},`));
    }
  }
});

test('a secured column needs the profile of the caller and of the user it names', async (t) => {
  const org = await startOrderPeople(['admin', 'delegate', 'second', 'colleague']);
  t.after(() => org.close());
  const rights = ['Read', 'Write', 'Create'];
  const delegates = await org.role('Delegates', 'Global', { rights, extra: [ACT] });
  await org.assign('delegate', delegates);
  await org.assign('second', delegates);
  await org.assign('colleague', await org.role('Colleagues', 'Global', { rights }));
  const done = async (...request) => {
    const answer = await org.call('admin', ...request);
    assert.ok(answer.status < 300, JSON.stringify(answer.body));
    return answer.body;
  };
  await done('POST', "EntityDefinitions(LogicalName='x_order')/Attributes", {
    '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
    SchemaName: 'new_secret',
    MaxLength: 100,
    IsSecured: true,
    RequiredLevel: { Value: 'None' },
    DisplayName: { LocalizedLabels: [{ Label: 'Secret', LanguageCode: 1033 }] },
  });
  const row = await org.order('Invented order', `systemusers(${org.uid.colleague})`);
  await done('PATCH', `x_orders(${row})`, { new_secret: 'Kept' });
  const { fieldsecurityprofileid: profile } = await done('POST', 'fieldsecurityprofiles', { name: 'Secret readers' });
  await done('POST', 'fieldpermissions', {
    'fieldsecurityprofileid@odata.bind': `/fieldsecurityprofiles(${profile})`,
    entityname: 'x_order',
    attributelogicalname: 'new_secret',
    canread: 4,
    canupdate: 4,
    cancreate: 4,
  });
  for (const who of ['colleague', 'second'])
    await done('POST', `systemusers(${org.uid[who]})/systemuserprofiles_association/$ref`, {
      '@odata.id': `${org.api.origin}/api/data/v9.2/fieldsecurityprofiles(${profile})`,
    });
  const as = (name) => ({ MSCRMCallerID: org.uid[name] });
  const read = async (who, headers) =>
    (await org.call(who, 'GET', `x_orders(${row})?$select=new_secret`, undefined, headers)).body.new_secret;
  const write = async (who, value, headers) =>
    (await org.call(who, 'PATCH', `x_orders(${row})`, { new_secret: value }, headers)).status;

  // The profile of one of the two is not enough, whichever it is.
  for (const [who, named] of [
    ['delegate', 'colleague'],
    ['delegate', 'admin'],
    ['second', 'delegate'],
  ]) {
    assert.equal(await read(who, as(named)), null, `${who} as ${named}`);
    assert.equal(await write(who, 'Changed', as(named)), 403, `${who} as ${named}`);
  }
  // An administrator needs no profile, on either side.
  for (const [who, named] of [
    ['second', 'colleague'],
    ['second', 'admin'],
    ['admin', 'colleague'],
  ]) {
    assert.equal(await read(who, as(named)), 'Kept', `${who} as ${named}`);
    assert.equal(await write(who, 'Kept', as(named)), 200, `${who} as ${named}`);
  }
});
