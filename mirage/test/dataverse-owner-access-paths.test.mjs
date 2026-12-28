// @test-kind security: every way to read a row (Web API, FetchXML, SOAP, SQL endpoint, plug-in service, impersonation, RetrievePrincipalAccess) admits the same rows of an owner, a team member and a manager, and none of a stranger
// Microsoft Learn states the rules in "How access to a record is determined", "Security roles and privileges" and "Hierarchy
// security". Invented tables, applications and loopback only.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { CRM, startOrderPeople } from './support/order-access.mjs';
import { fetchExpression, retrieveMultiple } from './support/secured-reads.mjs';
import { readTdsReply, tdsLogin, tdsQuery } from './support/tds-client.mjs';

const PEOPLE = ['admin', 'ann', 'bob', 'cal', 'dee', 'eve', 'fay', 'delegate'];
const certificate = createSelfSignedCertificate();
const fetchXml = (condition = '') =>
  `<fetch><entity name="x_order"><attribute name="x_name"/><filter>${condition}</filter></entity></fetch>`;
const owned = (operator) => fetchXml(`<condition attribute="ownerid" operator="${operator}"/>`);

// Each way to list the orders a person reads, as sorted names.
function readers(org) {
  const { api, store, tokens, uid } = org;
  const names = (rows) => rows.map((row) => row.x_name).sort();
  const fetched = async (who, xml, headers) => {
    const answer = await org.call(who, 'GET', `x_orders?fetchXml=${encodeURIComponent(xml)}`, undefined, headers);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return names(answer.body.value);
  };
  const sql = async (who) => {
    const { client, reply } = await tdsLogin(api.tdsPort, tokens[who], certificate.cert);
    try {
      if (reply[0] === 0xaa) readTdsReply(reply);
      const [{ rows }] = readTdsReply(await tdsQuery(client, 'SELECT x_name FROM x_order'));
      return rows.map(([name]) => name).sort();
    } finally {
      client.close();
    }
  };
  const soap = async (who) => {
    const response = await fetch(`${api.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'text/xml; charset=utf-8' },
      body: retrieveMultiple(fetchExpression(fetchXml())),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return [...text.matchAll(/<b:key>x_name<\/b:key><b:value[^>]*>([^<]*)</g)].map(([, name]) => name).sort();
  };
  // A plug-in that calls CreateOrganizationService(userId).
  const plugin = (who, userId = uid[who]) => {
    const { entities } = store.withOperationContext(() =>
      dispatchSdkCall({
        store,
        profile: { userId: uid.admin, evidence: 'Invented run-as step', grants: [] },
        invokingUserId: uid.admin,
        initiatingUserId: uid.admin,
        message: {
          method: 'RetrieveMultiple',
          userId,
          arguments: [{ $type: 'FetchExpression', query: fetchXml() }],
        },
      }),
    );
    return names(entities.map((entity) => entity.attributes));
  };
  return { fetched, sql, soap, plugin };
}

// An organization-owned table beside the orders.
const MAPPINGS = {
  x_rate: {
    logicalName: 'x_rate',
    entitySet: 'x_rates',
    idColumn: 'x_rateid',
    nameColumn: 'x_name',
    ownership: 'OrganizationOwned',
    fields: { x_name: { dataverseType: 'nvarchar' } },
  },
};

describe('every way to read rows', () => {
  let org;
  let read;
  let sales;
  const rows = {};
  const user = (name) => `systemusers(${org.uid[name]})`;
  const member = (name) => ({ '@odata.type': `${CRM}.systemuser`, systemuserid: org.uid[name] });
  // What each person reads: ann holds a role through Sales; cal and eve hold one of team privileges only; bob holds a Local
  // role of the unit bob moved to without the row; dee holds a direct role. eve manages ann. fay is in the root unit and holds a
  // Local role of team privileges only through a team of the unit North, where the rows of bob are.
  const READS = {
    ann: ['ann', 'sales', 'shared with ann'],
    bob: ['bob', 'dee in the north'],
    cal: ['keepers'],
    dee: ['dee', 'dee in the north', 'shared with ann'],
    eve: ['keepers'],
    fay: ['bob', 'dee in the north'],
  };

  before(async () => {
    org = await startOrderPeople(PEOPLE, { tls: certificate, mappings: MAPPINGS });
    read = readers(org);
    const basic = await org.role('Orders', 'Basic');
    sales = await org.team('Sales', ['ann'], basic);
    const teamOnly = await org.role('Team orders', 'Basic', { isinherited: 0 });
    const keepers = await org.team('Keepers', ['cal', 'eve'], teamOnly);
    await org.assign('dee', basic);
    await org.assign('delegate', await org.role('Delegate', 'Global', { extra: ['prvActOnBehalfOfAnotherUser'] }));
    const north = await org.unit('North');
    // An owner has to read the table; the move takes this role away.
    await org.assign('bob', basic);
    rows.bob = await org.order('bob', user('bob'));
    await org.must('POST', `${user('bob')}/${CRM}.SetBusinessSystemUser`, {
      BusinessUnit: { '@odata.type': `${CRM}.businessunit`, businessunitid: north },
      ReassignPrincipal: member('bob'),
      DoNotMoveAllRecords: true,
    });
    await org.assign('bob', await org.role('North orders', 'Local', { in: north }));
    const northTeam = await org.role('North team orders', 'Local', { in: north, isinherited: 0 });
    await org.team('North keepers', ['fay'], northTeam, north);
    rows.fay = await org.order('fay', user('fay'));
    rows.ann = await org.order('ann', user('ann'));
    rows.sales = await org.order('sales', `teams(${sales})`);
    rows.keepers = await org.order('keepers', `teams(${keepers})`);
    rows.cal = await org.order('cal', user('cal'));
    rows.dee = await org.order('dee', user('dee'));
    rows['shared with ann'] = await org.order('shared with ann', user('dee'));
    rows['dee in the north'] = await org.order('dee in the north', user('dee'));
    await org.share(rows['shared with ann'], 'systemuser', org.uid.ann, 'ReadAccess');
    // A row of another unit's owner that belongs to North, as "Record ownership across business units" leaves it.
    await org.store.transact(() => {
      const row = org.store.state.tables.x_order.find((order) => order.x_orderid === rows['dee in the north']);
      row.owningbusinessunit = { id: north, logical_name: 'businessunit' };
    });
    const [{ organizationid }] = (await org.must('GET', 'organizations?$select=organizationid')).value;
    await org.must('PATCH', user('ann'), { 'parentsystemuserid@odata.bind': `/${user('eve')}` });
    await org.must('PATCH', `organizations(${organizationid})`, { ishierarchicalsecuritymodelenabled: true });
  });
  after(() => org?.close());

  for (const [who, expected] of Object.entries(READS))
    test(`gives ${who} the same rows and no other`, async () => {
      assert.deepEqual(await org.list(who), expected, 'Web API');
      assert.deepEqual(await read.fetched(who, fetchXml()), expected, 'FetchXML');
      assert.deepEqual(await read.soap(who), expected, 'SOAP');
      assert.deepEqual(await read.sql(who), expected, 'SQL endpoint');
      assert.deepEqual(read.plugin(who), expected, 'plug-in service');
      const { azureactivedirectoryobjectid } = await org.must('GET', user(who));
      for (const headers of [{ MSCRMCallerID: org.uid[who] }, { CallerObjectId: azureactivedirectoryobjectid }])
        assert.deepEqual(await org.list('delegate', headers), expected, Object.keys(headers)[0]);
      for (const [name, id] of Object.entries(rows)) {
        const reads = expected.includes(name);
        assert.equal(/ReadAccess/.test(await org.access(user(who), id)), reads, `RetrievePrincipalAccess of ${name}`);
        assert.equal((await org.call(who, 'GET', `x_orders(${id})`)).status, reads ? 200 : 403, `GET of ${name}`);
      }
    });

  test('agrees with the ownership operators of FetchXML', async () => {
    const own = { ann: ['ann'], bob: ['bob'], cal: [], dee: ['dee', 'dee in the north', 'shared with ann'] };
    const teams = { ann: ['ann', 'sales'], bob: ['bob'], cal: ['keepers'], dee: own.dee };
    for (const who of Object.keys(own)) {
      assert.deepEqual(await read.fetched(who, owned('eq-userid')), own[who], `eq-userid of ${who}`);
      assert.deepEqual(
        await read.fetched(who, owned('eq-useroruserteams')),
        teams[who],
        `eq-useroruserteams of ${who}`,
      );
      const headers = { MSCRMCallerID: org.uid[who] };
      assert.deepEqual(await read.fetched('delegate', owned('eq-useroruserteams'), headers), teams[who], `as ${who}`);
    }
  });

  test('refuses every write of a stranger, and every write a share does not give', async () => {
    for (const [who, name] of [
      ['ann', 'dee'],
      ['ann', 'keepers'],
      ['ann', 'shared with ann'],
      ['bob', 'ann'],
      ['cal', 'cal'],
      ['cal', 'dee'],
      ['eve', 'ann'],
    ]) {
      const row = `x_orders(${rows[name]})`;
      assert.equal((await org.call(who, 'PATCH', row, { x_name: 'taken' })).status, 403, `${who} updates ${name}`);
      assert.equal((await org.call(who, 'DELETE', row)).status, 403, `${who} deletes ${name}`);
      const bind = { 'ownerid@odata.bind': `/${user(who)}` };
      if (who !== name) assert.equal((await org.call(who, 'PATCH', row, bind)).status, 403, `${who} takes ${name}`);
    }
  });

  test('hides a secured column of the own row, and gives no organization-owned table through ownership', async () => {
    await org.must('PATCH', `x_orders(${rows.ann})`, { x_region: 'invented region' });
    await org.store.transact(() => {
      org.store.state.mappings.x_order.fields.x_region.columnMetadata = { isSecured: true };
    });
    const secured = `x_orders(${rows.ann})?$select=x_name,x_region`;
    assert.equal((await org.must('GET', secured)).x_region, 'invented region');
    const seen = await org.call('ann', 'GET', secured);
    assert.equal(seen.status, 200);
    assert.equal(seen.body.x_name, 'ann');
    assert.equal(seen.body.x_region ?? null, null);
    assert.equal((await org.call('ann', 'PATCH', `x_orders(${rows.ann})`, { x_region: 'other' })).status, 403);
    await org.must('POST', 'x_rates', { x_name: 'rate' });
    for (const who of ['ann', 'eve']) assert.equal((await org.call(who, 'GET', 'x_rates')).status, 403, who);
  });

  test('follows a move, a removed membership and a disabled user on an open SQL connection too', async () => {
    const open = await tdsLogin(org.api.tdsPort, org.tokens.ann, certificate.cert);
    const queried = async () =>
      readTdsReply(await tdsQuery(open.client, 'SELECT x_name FROM x_order'))[0]
        .rows.map(([name]) => name)
        .sort();
    const everywhere = async (expected, message) => {
      assert.deepEqual(await queried(), expected, `open connection ${message}`);
      assert.deepEqual(await org.list('ann'), expected, `Web API ${message}`);
      assert.deepEqual(read.plugin('ann'), expected, `plug-in service ${message}`);
    };
    try {
      await org.assign('ann', await org.role('Root orders', 'Local'));
      assert.ok((await queried()).includes('dee'), 'a Local role reaches the rows of its unit');
      const south = await org.unit('South');
      await org.must('POST', `${user('ann')}/${CRM}.SetBusinessSystemUser`, {
        BusinessUnit: { '@odata.type': `${CRM}.businessunit`, businessunitid: south },
        ReassignPrincipal: member('ann'),
        DoNotMoveAllRecords: true,
      });
      await org.assign('ann', await org.role('South orders', 'Local', { in: south }));
      await everywhere(['ann', 'sales', 'shared with ann'], 'after a move');
      await org.must('POST', `teams(${sales})/${CRM}.RemoveMembersTeam`, { Members: [member('ann')] });
      await everywhere(['ann', 'shared with ann'], 'after leaving the team');
      assert.doesNotMatch(await org.access(user('ann'), rows.sales), /ReadAccess/);

      await org.store.transact(() => {
        org.store.state.tables.systemuser.find((row) => row.systemuserid === org.uid.ann).isdisabled = true;
      });
      await assert.rejects(queried(), { number: 18456 });
      await assert.rejects(read.sql('ann'), { number: 18456 });
      assert.equal(await org.list('ann'), 401);
      assert.equal(await org.list('delegate', { MSCRMCallerID: org.uid.ann }), 400);
      assert.throws(
        () => read.plugin('ann'),
        (error) =>
          error.details?.innerCode === '0x80040225' &&
          error.message.startsWith(`The specified user(Id = ${org.uid.ann}) is disabled.`),
      );
      // The organization's own users are disabled as they are, and their services run.
      const system = org.store.state.tables.systemuser.find((row) => row.fullname === 'SYSTEM');
      await org.store.transact(() => {
        org.store.state.tables.systemuser.find((row) => row.systemuserid === system.systemuserid).isdisabled = true;
        org.store.state.tables.organization[0].integrationuserid = org.uid.ann;
      });
      assert.equal(read.plugin('SYSTEM', null).length, Object.keys(rows).length);
      assert.deepEqual(read.plugin('ann'), ['ann', 'shared with ann']);
    } finally {
      open.client.close();
    }
  });
});
