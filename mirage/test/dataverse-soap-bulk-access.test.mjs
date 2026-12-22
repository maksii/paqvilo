// @test-kind contract: the SOAP Organization service runs CreateMultiple, UpsertMultiple, DeleteMultiple and RetrievePrincipalAccess through the Web API implementations and answers typed OrganizationResponse XML with their results; invented schema
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000f1';
const SECRET = 'PAQVILO_SOAP_BULK_TEST_SECRET';
const KNOWN = '20000000-0000-4000-8000-0000000000f1';
const NEW = '20000000-0000-4000-8000-0000000000f2';

function fixtureState() {
  const state = emptyState();
  const table = (logicalName, extra) => ({
    logicalName,
    entitySet: `${logicalName}s`,
    idColumn: `${logicalName}id`,
    nameColumn: 'z_title',
    ownership: 'UserOwned',
    fields: { z_title: { dataverseType: 'nvarchar' }, z_code: { dataverseType: 'nvarchar' } },
    ...extra,
  });
  state.mappings.z_item = table('z_item', { alternateKeys: [{ name: 'z_item_code', attributes: ['z_code'] }] });
  state.mappings.z_event = table('z_event', {
    tableType: 'Elastic',
    alternateKeys: [{ name: 'z_event_key', attributes: ['z_eventid', 'partitionid'] }],
    fields: { z_title: { dataverseType: 'nvarchar' }, partitionid: { dataverseType: 'nvarchar' } },
  });
  state.tables.z_item = [];
  state.tables.z_event = [];
  return state;
}

const HEADER =
  'xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:a="http://schemas.microsoft.com/xrm/2011/Contracts" ' +
  'xmlns:b="http://schemas.datacontract.org/2004/07/System.Collections.Generic" ' +
  'xmlns:o="http://schemas.microsoft.com/xrm/7.1/Contracts" xmlns:c="http://www.w3.org/2001/XMLSchema" ' +
  'xmlns:i="http://www.w3.org/2001/XMLSchema-instance"';
const pair = (key, value, wrap = 'a') =>
  `<${wrap}:KeyValuePairOfstringanyType><b:key>${key}</b:key>${value}</${wrap}:KeyValuePairOfstringanyType>`;
const str = (value) => `<b:value i:type="c:string">${value}</b:value>`;
const keys = (pairs) =>
  `<a:KeyAttributes>${Object.entries(pairs)
    .map(([key, value]) => pair(key, str(value), 'o'))
    .join('')}</a:KeyAttributes>`;
const reference = (table, id, key) =>
  `<a:Id>${id ?? '00000000-0000-0000-0000-000000000000'}</a:Id>${key ? keys(key) : ''}<a:LogicalName>${table}</a:LogicalName>`;
const entity = (table, { id, key, ...columns }) =>
  `<a:Entity><a:Attributes>${Object.entries(columns)
    .map(([name, value]) => pair(name, str(value)))
    .join('')}</a:Attributes>${reference(table, id, key)}</a:Entity>`;
const entities = (table, rows) =>
  `<b:value i:type="a:EntityCollection"><a:Entities>${rows.map((row) => entity(table, row)).join('')}</a:Entities><a:EntityName>${table}</a:EntityName></b:value>`;
const references = (items) =>
  `<b:value i:type="a:EntityReferenceCollection">${items.map((item) => `<a:EntityReference>${reference(...item)}</a:EntityReference>`).join('')}</b:value>`;
const single = (table, id) => `<b:value i:type="a:EntityReference">${reference(table, id)}</b:value>`;

const guids = (xml) => [...xml.matchAll(/<f:guid>([^<]+)<\/f:guid>/g)].map((match) => match[1]);
const upserts = (xml) =>
  [...xml.matchAll(/RecordCreated<\/b:key><b:value i:type="c:boolean">(\w+)<\/b:value>.*?<a:Id>([^<]+)<\/a:Id>/g)].map(
    (match) => [match[1] === 'true', match[2]],
  );
const responseType = (xml) => /<svc:ExecuteResult[^>]* i:type="r:(\w+)"/.exec(xml)?.[1];
const errorCode = (xml) => Number(/<ErrorCode>(-?\d+)<\/ErrorCode>/.exec(xml)?.[1]);

const MESSAGE_NAME = /<svc:ExecuteResult><a:ResponseName>(\w+)<\/a:ResponseName>/;
const SESSION = 'x-ms-session-token';

async function start(t) {
  const { api, store, token } = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState() });
  const web = jsonRequests({ api, token });
  // By default the request shape of an SDK message without its own request class.
  const execute = async (name, parameters, type = 'OrganizationRequest') => {
    const response = await fetch(`${api.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'text/xml; charset=utf-8',
        soapaction: '"http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/Execute"',
      },
      body: `<s:Envelope ${HEADER}><s:Body><Execute xmlns="http://schemas.microsoft.com/xrm/2011/Contracts/Services"><request i:type="a:${type}"><a:Parameters>${Object.entries(
        parameters,
      )
        .map(([key, value]) => pair(key, value))
        .join('')}</a:Parameters><a:RequestName>${name}</a:RequestName></request></Execute></s:Body></s:Envelope>`,
    });
    return { status: response.status, text: await response.text() };
  };
  const titles = (table) => store.tableRows(table).map((row) => row.z_title);
  return { api, store, web, execute, titles };
}

test('CreateMultiple answers the ids of the created rows in target order', async (t) => {
  const { store, execute } = await start(t);
  const answer = await execute('CreateMultiple', {
    Targets: entities('z_item', [{ z_title: 'one' }, { id: KNOWN, z_title: 'two' }]),
  });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(MESSAGE_NAME.exec(answer.text)?.[1], 'CreateMultiple');
  assert.match(answer.text, /<b:key>Ids<\/b:key><b:value i:type="f:ArrayOfguid">/);
  const ids = guids(answer.text);
  assert.equal(ids[1], KNOWN);
  assert.deepEqual(
    ids.map((id) => store.tableRows('z_item').find((row) => row.z_itemid === id)?.z_title),
    ['one', 'two'],
  );
});

test('UpsertMultiple answers one UpsertResponse for each target, by id or by alternate key', async (t) => {
  const { execute, titles, store } = await start(t);
  await execute('CreateMultiple', {
    Targets: entities('z_item', [
      { id: KNOWN, z_title: 'by id' },
      { z_title: 'by key', z_code: 'K1' },
    ]),
  });
  const keyed = store.tableRows('z_item').find((row) => row.z_code === 'K1').z_itemid;
  const answer = await execute('UpsertMultiple', {
    Targets: entities('z_item', [
      { id: NEW, z_title: 'new by id' },
      { id: KNOWN, z_title: 'changed by id' },
      { key: { z_code: 'K1' }, z_title: 'changed by key' },
      { key: { z_code: 'K2' }, z_title: 'new by key' },
    ]),
  });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(MESSAGE_NAME.exec(answer.text)?.[1], 'UpsertMultiple');
  assert.match(answer.text, /<b:key>Results<\/b:key><b:value i:type="a:ArrayOfUpsertResponse">/);
  const added = store.tableRows('z_item').find((row) => row.z_code === 'K2').z_itemid;
  assert.deepEqual(upserts(answer.text), [
    [true, NEW],
    [false, KNOWN],
    [false, keyed],
    [true, added],
  ]);
  assert.deepEqual(titles('z_item').toSorted(), ['changed by id', 'changed by key', 'new by id', 'new by key']);
});

// @test-kind observation: recorded live 2026-12-22, two equal runs: SOAP DeleteMultiple on a custom standard table faults with -2147220933 "DeleteMultiple has not yet been implemented" and keeps the rows
test('DeleteMultiple on a standard table answers the recorded fault', async (t) => {
  const { web, execute, titles } = await start(t);
  await execute('CreateMultiple', { Targets: entities('z_item', [{ id: KNOWN, z_title: 'kept' }]) });
  const overWeb = await web('POST', 'z_items/Microsoft.Dynamics.CRM.DeleteMultiple', {
    Targets: [{ '@odata.type': 'Microsoft.Dynamics.CRM.z_item', z_itemid: KNOWN }],
  });
  const overSoap = await execute('DeleteMultiple', { Targets: references([['z_item', KNOWN]]) });
  assert.equal(overWeb.status, 405, overWeb.text);
  assert.equal(overSoap.status, 500, overSoap.text);
  assert.equal(errorCode(overSoap.text), -2147220933);
  assert.equal(overWeb.json.error.code, '0x8004023b');
  assert.match(overSoap.text, /DeleteMultiple has not yet been implemented/);
  assert.deepEqual(titles('z_item'), ['kept']);
});

test('elastic rows are upserted and deleted in bulk by id or by their id and partitionid keys', async (t) => {
  const { execute, titles } = await start(t);
  const made = await execute('UpsertMultiple', {
    Targets: entities('z_event', [
      { id: KNOWN, z_title: 'first', partitionid: 'p1' },
      { id: NEW, z_title: 'second', partitionid: 'p2' },
    ]),
  });
  assert.equal(made.status, 200, made.text);
  assert.deepEqual(upserts(made.text), [
    [true, KNOWN],
    [true, NEW],
  ]);
  const answer = await execute('DeleteMultiple', {
    Targets: references([['z_event', null, { z_eventid: KNOWN, partitionid: 'p1' }]]),
  });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(MESSAGE_NAME.exec(answer.text)?.[1], 'DeleteMultiple');
  assert.deepEqual(titles('z_event'), ['second']);
});

test('RetrievePrincipalAccess answers the rights of the Web API function', async (t) => {
  const { web, execute, store } = await start(t);
  await execute('CreateMultiple', { Targets: entities('z_item', [{ id: KNOWN, z_title: 'owned' }]) });
  const me = (await web('GET', 'WhoAmI')).json;
  for (const [table, set, id] of [
    ['systemuser', 'systemusers', me.UserId],
    ['organization', 'organizations', me.OrganizationId],
  ]) {
    const overWeb = await web(
      'GET',
      `${set}(${id})/Microsoft.Dynamics.CRM.RetrievePrincipalAccess(Target=@t)?@t={'@odata.id':'z_items(${KNOWN})'}`,
    );
    assert.equal(overWeb.status, 200, overWeb.text);
    const overSoap = await execute('RetrievePrincipalAccess', {
      Target: single('z_item', KNOWN),
      Principal: single(table, id),
    });
    assert.equal(overSoap.status, 200, overSoap.text);
    assert.equal(MESSAGE_NAME.exec(overSoap.text)?.[1], 'RetrievePrincipalAccess');
    const rights = /<b:key>AccessRights<\/b:key><b:value i:type="g:AccessRights">([^<]*)</.exec(overSoap.text)?.[1];
    assert.equal(rights, overWeb.json.AccessRights.replaceAll(',', ''), table);
  }
  // A team, before and after a row is shared with it.
  const team = await web('POST', 'teams', {
    name: 'Invented team',
    'businessunitid@odata.bind': `/businessunits(${me.BusinessUnitId})`,
  });
  assert.equal(team.status, 204, team.text);
  const { teamid } = store.tableRows('team').find((row) => row.name === 'Invented team');
  const teamRights = async () => {
    const overSoap = await execute('RetrievePrincipalAccess', {
      Target: single('z_item', KNOWN),
      Principal: single('team', teamid),
    });
    assert.equal(overSoap.status, 200, overSoap.text);
    const overWeb = await web(
      'GET',
      `teams(${teamid})/Microsoft.Dynamics.CRM.RetrievePrincipalAccess(Target=@t)?@t={'@odata.id':'z_items(${KNOWN})'}`,
    );
    const rights = /<b:key>AccessRights<\/b:key><b:value i:type="g:AccessRights">([^<]*)</.exec(overSoap.text)?.[1];
    assert.equal(rights, overWeb.json.AccessRights.replaceAll(',', ''));
    return rights;
  };
  assert.equal(await teamRights(), 'None');
  const granted = await web('POST', 'GrantAccess', {
    Target: { '@odata.type': 'Microsoft.Dynamics.CRM.z_item', z_itemid: KNOWN },
    PrincipalAccess: {
      Principal: { '@odata.type': 'Microsoft.Dynamics.CRM.team', teamid },
      AccessMask: 'ReadAccess, WriteAccess',
    },
  });
  assert.equal(granted.status, 204, granted.text);
  assert.equal(await teamRights(), 'ReadAccess WriteAccess');
  const wrong = await execute('RetrievePrincipalAccess', {
    Target: single('z_item', KNOWN),
    Principal: single('z_item', KNOWN),
  });
  assert.equal(wrong.status, 500, wrong.text);
  assert.match(wrong.text, /requires a Principal that is a user, a team or the organization/);
});

test('a bulk message refuses targets of two tables or of no table', async (t) => {
  const { execute, titles } = await start(t);
  for (const name of ['CreateMultiple', 'UpsertMultiple']) {
    const empty = await execute(name, { Targets: entities('z_item', []) });
    assert.equal(empty.status, 500, empty.text);
    assert.match(empty.text, new RegExp(`${name} requires the parameter Targets with the rows of one table`));
  }
  const mixed = await execute('DeleteMultiple', {
    Targets: references([
      ['z_item', KNOWN],
      ['z_event', NEW],
    ]),
  });
  assert.equal(mixed.status, 500, mixed.text);
  assert.match(mixed.text, /DeleteMultiple requires the parameter Targets with the rows of one table/);
  assert.deepEqual(titles('z_item'), []);
});

// @test-kind observation: recorded live 2026-12-22: the result of Execute with a plain OrganizationRequest names no type, and CreateMultiple, UpsertMultiple and DeleteMultiple on an elastic table answer no session token
test('a plain OrganizationRequest is answered without a result type, and elastic bulk messages without a session token', async (t) => {
  const { execute, titles } = await start(t);
  const rows = (title) => ({ Targets: entities('z_event', [{ id: KNOWN, z_title: title, partitionid: 'p1' }]) });
  const target = { Targets: references([['z_event', null, { z_eventid: KNOWN, partitionid: 'p1' }]]) };
  for (const [name, parameters, left] of [
    ['CreateMultiple', rows('made'), ['made']],
    ['UpsertMultiple', rows('changed'), ['changed']],
    ['DeleteMultiple', target, []],
  ]) {
    const answer = await execute(name, parameters);
    assert.equal(answer.status, 200, answer.text);
    assert.equal(MESSAGE_NAME.exec(answer.text)?.[1], name);
    assert.ok(!answer.text.includes(SESSION), name);
    assert.deepEqual(titles('z_event'), left);
  }
});

test('a typed request keeps its response type, and one elastic row its session token', async (t) => {
  const { execute } = await start(t);
  const bulk = { Targets: entities('z_item', [{ z_title: 'one' }]) };
  const typed = await execute('CreateMultiple', bulk, 'CreateMultipleRequest');
  assert.equal(responseType(typed.text), 'CreateMultipleResponse', typed.text);
  const target = entity('z_event', { id: KNOWN, z_title: 'one', partitionid: 'p1' })
    .replace('<a:Entity>', '<b:value i:type="a:Entity">')
    .replace('</a:Entity>', '</b:value>');
  const single = await execute('Create', { Target: target }, 'CreateRequest');
  assert.equal(responseType(single.text), 'CreateResponse', single.text);
  assert.ok(single.text.includes(SESSION));
});

// @test-kind observation: recorded live 2026-12-22: RetrievePrincipalAccess of a record with an empty id faults with "objectId=Guid.Empty for entity=<table>"
test('RetrievePrincipalAccess of an empty record id names the table', async (t) => {
  const { web, execute } = await start(t);
  const me = (await web('GET', 'WhoAmI')).json;
  const answer = await execute('RetrievePrincipalAccess', {
    Target: single('z_item'),
    Principal: single('systemuser', me.UserId),
  });
  assert.equal(answer.status, 500, answer.text);
  assert.match(answer.text, />objectId=Guid\.Empty for entity=z_item</);
});
