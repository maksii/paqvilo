// A parent column that would make a row its own ancestor, over the Web API and the SOAP Organization service.
// @test-kind contract: business units, accounts, contacts and users refuse a parent loop with the codes that Learn's web service error codes name, also by a reference request and over SOAP; the recorded texts are in the observation test below
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { entity, faultText, reference, soapSession } from './support/soap-session.mjs';
import { valueEl as typed } from './support/soap-requests.mjs';

let session;
before(async () => (session = await soapSession()));
after(() => session.close());

const post = async (set, body, idColumn) => {
  const answer = await session.call(set, { method: 'POST', body, headers: { prefer: 'return=representation' } });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return answer.body[idColumn];
};
const patch = (route, body, headers) => session.call(route, { method: 'PATCH', body, headers });
const loop = (answer, code, what) => {
  assert.equal(answer.status, 400, `${what}: ${JSON.stringify(answer.body)}`);
  assert.equal(answer.body.error.code, code, what);
};
const root = async () =>
  (await session.call('businessunits?$filter=_parentbusinessunitid_value eq null')).body.value[0].businessunitid;

const TABLES = [
  {
    set: 'businessunits',
    id: 'businessunitid',
    bind: 'parentbusinessunitid@odata.bind',
    code: '0x80041d21',
    top: async () => ({ 'parentbusinessunitid@odata.bind': `/businessunits(${await root()})` }),
    name: 'name',
  },
  { set: 'accounts', id: 'accountid', bind: 'parentaccountid@odata.bind', code: '0x80040507', name: 'name' },
  {
    set: 'contacts',
    id: 'contactid',
    bind: 'parentcustomerid_contact@odata.bind',
    code: '0x8004050a',
    name: 'lastname',
  },
];

for (const { set, id, bind, code, name, top = () => ({}) } of TABLES)
  test(`${set} refuse a row above itself and stay as they were`, async () => {
    const first = await post(set, { [name]: 'First', ...(await top()) }, id);
    const second = await post(set, { [name]: 'Second', [bind]: `/${set}(${first})` }, id);
    const third = await post(set, { [name]: 'Third', [bind]: `/${set}(${second})` }, id);
    loop(await patch(`${set}(${first})`, { [bind]: `/${set}(${first})` }), code, 'its own parent');
    loop(await patch(`${set}(${first})`, { [bind]: `/${set}(${third})` }), code, 'a parent below it');
    const upsert = await patch(`${set}(${first})`, { [name]: 'Changed', [bind]: `/${set}(${second})` });
    loop(upsert, code, 'with another column');
    const row = (await session.call(`${set}(${first})`)).body;
    assert.equal(row[name], 'First');
    // A move that makes no loop still works.
    assert.ok((await patch(`${set}(${third})`, { [bind]: `/${set}(${first})` })).status < 300);
  });

test('a business unit cannot be put above the root', async () => {
  const top = await root();
  const child = await post(
    'businessunits',
    { name: 'Below', 'parentbusinessunitid@odata.bind': `/businessunits(${top})` },
    'businessunitid',
  );
  loop(
    await patch(`businessunits(${top})`, { 'parentbusinessunitid@odata.bind': `/businessunits(${child})` }),
    '0x80041d21',
    'the root',
  );
  assert.equal(await root(), top);
});

test('the loop is refused for a reference request, the manager of a user and a SOAP update', async () => {
  const first = await post('accounts', { name: 'One' }, 'accountid');
  const child = await post(
    'accounts',
    { name: 'Two', 'parentaccountid@odata.bind': `/accounts(${first})` },
    'accountid',
  );
  loop(
    await session.call(`accounts(${first})/parentaccountid/$ref`, {
      method: 'PUT',
      body: { '@odata.id': `${session.base}accounts(${child})` },
    }),
    '0x80040507',
    'PUT $ref',
  );
  const { UserId } = (await session.call('WhoAmI')).body;
  loop(
    await patch(`systemusers(${UserId})`, { 'parentsystemuserid@odata.bind': `/systemusers(${UserId})` }),
    '0x80041d25',
    'a user as its own manager',
  );
  const soap = await session.execute('Update', {
    Target: entity('account', { parentaccountid: reference('account', child) }, { id: first }),
  });
  assert.equal(soap.status, 500);
  assert.match(soap.xml, /80040507|-2147220217/);
  assert.ok(faultText(soap.xml));
});

test('the loop is refused for a reference from the parent to its new child', async () => {
  const top = await post('accounts', { name: 'Top' }, 'accountid');
  const below = await post('accounts', { name: 'Child' }, 'accountid');
  const link = (parent, child) =>
    session.call(`accounts(${parent})/account_parent_account/$ref`, {
      method: 'POST',
      body: { '@odata.id': `${session.base}accounts(${child})` },
    });
  assert.ok((await link(top, below)).status < 300);
  loop(await link(below, top), '0x80040507', 'the child as the parent');
  loop(await link(top, top), '0x80040507', 'its own parent');
  assert.ok((await link(top, below)).status < 300, 'the same link again');
  // The SOAP Associate names the side its target has.
  for (const [role, target, related] of [
    ['Referenced', below, top],
    ['Referencing', top, below],
  ]) {
    const soap = await session.execute('Associate', {
      Target: reference('account', target),
      Relationship: typed(
        'a:Relationship',
        `<a:PrimaryEntityRole>${role}</a:PrimaryEntityRole><a:SchemaName>account_parent_account</a:SchemaName>`,
      ),
      RelatedEntities: typed(
        'a:EntityReferenceCollection',
        `<a:EntityReference><a:Id>${related}</a:Id><a:LogicalName>account</a:LogicalName></a:EntityReference>`,
      ),
    });
    assert.equal(soap.status, 500, role);
    assert.match(faultText(soap.xml), /would create a loop in Accounts hierarchy/, role);
  }
  const row = (await session.call(`accounts(${top})?$select=_parentaccountid_value`)).body;
  assert.equal(row._parentaccountid_value, null);

  const unit = await post(
    'businessunits',
    { name: 'Upper', 'parentbusinessunitid@odata.bind': `/businessunits(${await root()})` },
    'businessunitid',
  );
  const answer = await session.call(`businessunits(${unit})/business_unit_parent_business_unit/$ref`, {
    method: 'POST',
    body: { '@odata.id': `${session.base}businessunits(${await root()})` },
  });
  loop(answer, '0x80041d21', 'the root below a unit');
});

test('a row that is already in a loop stays editable, and its loop can be opened', async () => {
  const first = await post('accounts', { name: 'Old one' }, 'accountid');
  const second = await post(
    'accounts',
    { name: 'Old two', 'parentaccountid@odata.bind': `/accounts(${first})` },
    'accountid',
  );
  await session.store.transact(() => {
    const row = session.store.state.tables.account.find((item) => item.accountid === first);
    row.parentaccountid = { id: second, logical_name: 'account', name: 'Old two' };
  });
  assert.ok((await patch(`accounts(${first})`, { name: 'Renamed' })).status < 300);
  assert.ok((await patch(`accounts(${first})`, { 'parentaccountid@odata.bind': null })).status < 300);
});

// @test-kind observation: recorded 2026-12-23, two runs: the texts of the refusals, a row as its own parent on create, and an empty parent of a business unit
test('the refusals have the recorded texts, and a business unit keeps its parent', async () => {
  const refusal = ({ status, body }) => [status, body?.error?.code, body?.error?.message];
  const hierarchy = (code, name) => [
    400,
    code,
    `Creating this parental association would create a loop in ${name} hierarchy.`,
  ];
  const parentUnit = `/businessunits(${await root()})`;
  for (const [set, idColumn, bind, fields, expected] of [
    ['accounts', 'accountid', 'parentaccountid', { name: 'A' }, hierarchy('0x80040507', 'Accounts')],
    ['contacts', 'contactid', 'parentcustomerid_contact', { lastname: 'C' }, hierarchy('0x8004050a', 'Contacts')],
    [
      'businessunits',
      'businessunitid',
      'parentbusinessunitid',
      { name: 'Recorded unit', 'parentbusinessunitid@odata.bind': parentUnit },
      hierarchy('0x80041d21', 'business'),
    ],
  ]) {
    const parent = `${bind}@odata.bind`;
    const first = await post(set, fields, idColumn);
    const child = await post(
      set,
      { ...fields, ...(set === 'businessunits' ? { name: 'Unit below' } : {}), [parent]: `/${set}(${first})` },
      idColumn,
    );
    for (const above of [first, child])
      assert.deepEqual(refusal(await patch(`${set}(${first})`, { [parent]: `/${set}(${above})` })), expected);
    if (set !== 'businessunits') continue;
    assert.equal((await patch(`${set}(${child})`, { [parent]: null })).status, 204);
    const { body } = await session.call(`${set}(${child})?$select=_parentbusinessunitid_value`);
    assert.equal(body._parentbusinessunitid_value, first);
  }
  const accountid = '78000000-0000-4000-8000-000000000001';
  const own = { accountid, name: 'Own', 'parentaccountid@odata.bind': `/accounts(${accountid})` };
  assert.deepEqual(refusal(await session.call('accounts', { method: 'POST', body: own })), [
    404,
    '0x80040217',
    `Entity 'Account' With Id = ${accountid} Does Not Exist`,
  ]);
  const { UserId } = (await session.call('WhoAmI')).body;
  const manager = [
    400,
    '0x80041d25',
    "You cannot set the selected user as the manager for this user because the selected user is either already the manager or is in the user's immediate management hierarchy.  Either select another user to be the manager or do not update the record.",
  ];
  const self = `systemusers(${UserId})`;
  assert.deepEqual(refusal(await patch(self, { 'parentsystemuserid@odata.bind': `/${self}` })), manager);
  const body = {
    Parent: { '@odata.type': 'Microsoft.Dynamics.CRM.systemuser', systemuserid: UserId },
    KeepChildUsers: true,
  };
  const set = await session.call(`${self}/Microsoft.Dynamics.CRM.SetParentSystemUser`, { method: 'POST', body });
  assert.deepEqual(refusal(set), manager);
});
