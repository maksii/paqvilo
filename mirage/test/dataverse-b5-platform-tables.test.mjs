// @test-kind observation: platform functions and tables of the Dataverse Web API recorded live on 2026-12-17 (private runs open3 usersettings, open26 unbound.000 to .003, open29 plain.081 to plain.096, open30 call.015 to call.027, gaps crud.owner-bind, open-writes owner.create), checked over loopback HTTP with invented tables and rows; not replay cases
// Languages, user settings, principal access, queues, solutions, record counts and the team owner refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { prepareODataPage } from '../lib/odata-paging.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000d5';
const SECRET = 'PAQVILO_B5_PLATFORM_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000d5';
const TICKET = '30000000-0000-4000-8000-0000000000d5';
const PRIVILEGE = '50000000-0000-4000-8000-0000000000d5';
const PUBLISHER = '60000000-0000-4000-8000-0000000000d5';
const TICKET_CODE = 10901;
const ANNOTATIONS = { prefer: 'odata.include-annotations="*"' };

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' } },
    relationships: {},
  };
  state.mappings.x_ticket = {
    logicalName: 'x_ticket',
    entitySet: 'x_tickets',
    idColumn: 'x_ticketid',
    nameColumn: 'x_name',
    ownership: 'user',
    label: 'Invented ticket',
    dataverseMetadata: { ObjectTypeCode: TICKET_CODE },
    fields: { x_name: { dataverseType: 'nvarchar' }, ownerid: { dataverseType: 'owner' } },
    relationships: {},
  };
  state.tables.x_item = [{ x_itemid: ITEM, x_name: 'alpha' }];
  state.tables.x_ticket = [{ x_ticketid: TICKET, x_name: 'first' }];
  // An organization imported with its own privilege list: its rows keep their ids.
  state.tables.privilege = [
    { privilegeid: PRIVILEGE, privilegerowid: PRIVILEGE, name: 'prvReadx_ticket', accessright: 1 },
  ];
  // A background job counted the tickets once; the items were never counted.
  state.tables.recordcountsnapshot = [{ objecttypecode: TICKET_CODE, count: 7 }];
  state.tables.publisher = [
    { publisherid: PUBLISHER, uniquename: 'inventedpublisher', friendlyname: 'Invented publisher' },
  ];
  state.tables.solution = ['System', 'Active', 'Basic', 'Default', 'InventedSolution'].map((uniquename, index) => ({
    solutionid: `70000000-0000-4000-8000-00000000000${index}`,
    uniquename,
    friendlyname: uniquename,
    version: '1.0.0.0',
    publisherid: { id: PUBLISHER, logical_name: 'publisher', name: '' },
  }));
  // A language pack the base language does not precede in number.
  state.dataverse = { languages: { installed: [1031], provisioned: [1031] } };
  return state;
}

async function start(t) {
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState() });
  const { store } = client;
  const send = jsonRequests(client);
  const who = (await send('GET', 'WhoAmI()')).json;
  return { store, send, get: (path, extra) => send('GET', path, undefined, extra), who };
}

const message = (answer) => answer.json?.error?.message ?? '';

// Live open29 plain.081, plain.082: the base language leads, whatever its number.
test('the provisioned and available languages list the base language first', async (t) => {
  const { get } = await start(t);
  assert.deepEqual((await get('RetrieveProvisionedLanguages()')).json.RetrieveProvisionedLanguages, [1033, 1031]);
  assert.deepEqual((await get('RetrieveAvailableLanguages()')).json.LocaleIds, [1033, 1031]);
});

// Live open3 usersettings: the selected columns, then the key, versioned.
test('the user settings row answers the selected columns before its key, with a help language of 0', async (t) => {
  const { get, who } = await start(t);
  const answer = await get(`usersettingscollection(${who.UserId})?$select=uilanguageid,localeid,helplanguageid`);
  assert.equal(answer.status, 200);
  assert.deepEqual(Object.keys(answer.json), [
    '@odata.context',
    '@odata.etag',
    'uilanguageid',
    'localeid',
    'helplanguageid',
    'systemuserid',
  ]);
  assert.match(
    answer.json['@odata.context'],
    /#usersettingscollection\(uilanguageid,localeid,helplanguageid\)\/\$entity$/,
  );
  assert.equal(answer.json.helplanguageid, 0);
  assert.equal(answer.headers.get('etag'), answer.json['@odata.etag']);
});

// Live open29 plain.091, open30 call.021 to call.027.
test('RetrievePrincipalAccess refuses a table without owners before the pipeline, and names the account and contact services', async (t) => {
  const { get, who } = await start(t);
  const access = (target, extra) =>
    get(
      `systemusers(${who.UserId})/Microsoft.Dynamics.CRM.RetrievePrincipalAccess(Target=@t)?@t=${encodeURIComponent(JSON.stringify({ '@odata.id': target }))}`,
      extra,
    );
  for (const [target, logical] of [
    [`businessunits(${who.BusinessUnitId})`, 'businessunit'],
    [`systemusers(${who.UserId})`, 'systemuser'],
    [`x_items(${ITEM})`, 'x_item'],
  ]) {
    const plain = await access(target);
    assert.equal(plain.status, 400, target);
    assert.deepEqual(plain.json, {
      error: {
        code: '0x80040800',
        message: `The 'RetrievePrincipalAccess' method does not support entities of type '${logical}'. MessageProcessorCache returned MessageProcessor.Empty. `,
      },
    });
  }
  const annotated = (await access(`businessunits(${who.BusinessUnitId})`, ANNOTATIONS)).json.error;
  const detail = (name) => annotated[`@Microsoft.PowerApps.CDS.ErrorDetails.${name}`];
  assert.equal(detail('ApiExceptionSourceKey'), 'Api/PrePipeline');
  assert.equal(detail('ApiStepKey'), '00000000-0000-0000-0000-000000000000');
  assert.equal(detail('ApiDepthKey'), '0');
  assert.equal(detail('ApiExceptionMessageName'), 'SdkEntityDoesNotSupportMessage');
  assert.equal(detail('ApiExceptionHttpStatusCode'), '400');
  const contact = await access(`contacts(${ITEM})`, ANNOTATIONS);
  assert.equal(contact.status, 404);
  assert.equal(message(contact), `Entity 'Contact' With Id = ${ITEM} Does Not Exist`);
  assert.equal(
    contact.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionSourceKey'],
    'Plugin/Microsoft.Crm.Common.ObjectModel.ContactService',
  );
});

// Live open30 call.015 to call.017: four columns per queue, whatever $select and $top say, and an unknown total.
test('RetrieveUserQueues answers its own columns of every queue and reads no query option', async (t) => {
  const { send, get, who } = await start(t);
  for (const name of ['Invented queue one', 'Invented queue two'])
    assert.equal((await send('POST', 'queues', { name, queueviewtype: 1 })).status, 204);
  const answer = await get(
    `systemusers(${who.UserId})/Microsoft.Dynamics.CRM.RetrieveUserQueues(IncludePublic=false)?$select=name,description&$top=1`,
    ANNOTATIONS,
  );
  assert.equal(answer.status, 200);
  assert.equal(answer.json['@Microsoft.Dynamics.CRM.totalrecordcount'], -1);
  assert.equal(answer.json['@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded'], false);
  assert.equal(answer.json.value.length, 2);
  const formatted = '@OData.Community.Display.V1.FormattedValue';
  for (const queue of answer.json.value)
    assert.deepEqual(Object.keys(queue), [
      '@odata.etag',
      `queueviewtype${formatted}`,
      'queueviewtype',
      `statecode${formatted}`,
      'statecode',
      'queueid',
      'name',
    ]);
});

// Live open29 plain.088: the platform's own layers are not listed; a solution names its publisher.
test('RetrieveOrganizationInfo leaves out the platform solutions and names the publisher of the others', async (t) => {
  const { get } = await start(t);
  const { Solutions } = (await get('RetrieveOrganizationInfo()')).json.organizationInfo;
  assert.deepEqual(Solutions, [
    {
      Id: '70000000-0000-4000-8000-000000000004',
      VersionNumber: '1.0.0.0',
      SolutionUniqueName: 'InventedSolution',
      FriendlyName: 'InventedSolution',
      PublisherId: PUBLISHER,
      PublisherIdName: 'Invented publisher',
      PublisherUniqueName: 'inventedpublisher',
    },
  ]);
});

// Live open29 plain.085 (a table with rows that counts 0), open26 unbound.000 to .003.
test('RetrieveTotalRecordCount answers the counted snapshot of a table and refuses an unknown one', async (t) => {
  const { get } = await start(t);
  const answer = await get('RetrieveTotalRecordCount(EntityNames=@e)?@e=["x_ticket","x_item"]');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json.EntityRecordCountCollection, {
    Count: 2,
    IsReadOnly: false,
    Keys: ['x_ticket', 'x_item'],
    Values: [7, 0],
  });
  const unknown = await get("RetrieveTotalRecordCount(EntityNames=@e)?@e=['x_none']&x=1");
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.error.code, '0x80040203');
  assert.equal(message(unknown), 'Entity x_none was not found in the CRM system');
});

// Live gaps crud.owner-bind, open-writes owner.create: the imported privilege id and count, the table's code and name.
test('a team without the read privilege refused as owner names the imported privilege, the type code and the display name', async (t) => {
  const { send, store, who } = await start(t);
  // What Mirage seeds for its own tables beside an imported list is no privilege the organization counts.
  assert.ok(store.tableRows('privilege').length > 1);
  const team = store.tableRows('team').find((row) => row.isdefault === true);
  const facts = `privilegeCount=0, MetadataCachePrivilegesCount=1, businessUnitId=${who.BusinessUnitId}), is missing prvReadX_ticket privilege (Id=${PRIVILEGE}) on OTC=${TICKET_CODE} for entity 'x_ticket' (LocalizedName='Invented ticket')`;
  const update = await send('PATCH', `x_tickets(${TICKET})`, { 'ownerid@odata.bind': `/teams(${team.teamid})` });
  assert.equal(update.status, 400);
  assert.equal(update.json.error.code, '0x80042f0a');
  assert.ok(
    message(update).startsWith(`Principal team (Id=${team.teamid}, type=9, teamType=0, ${facts}. context.Caller=`),
  );
  const create = await send('POST', 'x_tickets', { x_name: 'second', 'ownerid@odata.bind': `/teams(${team.teamid})` });
  assert.equal(create.status, 400);
  assert.ok(message(create).startsWith('Read Privilege Check For Owner failed with exception: Principal team ('));
  assert.ok(message(create).includes(`${facts} in Business Unit: `));
});

// Portal capture paging-skiptoken-success-global (dec17-portal): only a list of columns keeps its commas and slashes.
test('a portal next link writes the separators of a column list as they are and encodes every other value', () => {
  const url = new URL(
    "http://127.0.0.1/_api/x_items?$select=x_name&$filter=startswith(x_name,'a/b')&$orderby=x_name,x_itemid&$top=5",
  );
  const page = prepareODataPage({ url, prefer: 'odata.maxpagesize=1', identity: {}, revision: '1.1', secret: 's' });
  const link = page.nextLink(1);
  const query = link.slice(link.indexOf('?'));
  assert.ok(
    query.startsWith(
      "?$select=x_name&$filter=startswith(x_name%2C'a%2Fb')&$orderby=x_name,x_itemid&$top=5&$skiptoken=",
    ),
    query,
  );
});

// @test-kind observation: live cov3-writes/1797638260214 writes.owner-access-team answered the same text with 0x80048340 for an access team (teamType=1)
test('an access team without the read privilege refused as owner answers the access team code', async (t) => {
  const { send, store } = await start(t);
  const team = store.tableRows('team').find((row) => row.isdefault === true);
  await store.transact(() => {
    team.teamtype = 1;
  });
  const update = await send('PATCH', `x_tickets(${TICKET})`, { 'ownerid@odata.bind': `/teams(${team.teamid})` });
  assert.equal(update.status, 400);
  assert.equal(update.json.error.code, '0x80048340');
  assert.ok(message(update).startsWith(`Principal team (Id=${team.teamid}, type=9, teamType=1, `));
});
