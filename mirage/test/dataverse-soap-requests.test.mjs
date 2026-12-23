// The SDK requests a .NET or PowerShell client sends to the SOAP Organization service, through the running service: rows
// named by alternate key, typed values, bulk deletion, sharing and team messages, and the parameters of a custom API.
// @test-kind contract: the wire shapes are the ones the SDK's public data contracts serialize; the tables are invented.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_ID,
  attributesOf,
  entity,
  faultText,
  nestedRequest,
  reference,
  soapSession,
  text,
  typed,
} from './support/soap-session.mjs';

let session;
before(async () => (session = await soapSession()));
after(() => session.close());

const ok = (answer) => {
  assert.equal(answer.status, 200, faultText(answer.xml));
  return answer.xml;
};
const execute = async (name, parameters) => ok(await session.execute(name, parameters));
const rows = async (filter, select = 'x_name,x_code') =>
  (await session.call(`x_items?$select=${select}&$filter=${encodeURIComponent(filter)}`)).body.value;
const post = async (route, body) => {
  const answer = await session.call(route, { method: 'POST', body, headers: { prefer: 'return=representation' } });
  assert.ok(answer.status < 300, JSON.stringify(answer.body));
  return answer.body;
};
const columns = (...names) =>
  typed(
    'a:ColumnSet',
    `<a:AllColumns>false</a:AllColumns><a:Columns>${names.map((name) => `<f:string>${name}</f:string>`).join('')}</a:Columns>`,
  );
const escaped = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const fetchExpression = (xml) => typed('a:FetchExpression', `<a:Query>${escaped(xml)}</a:Query>`);
const created = (xml) => /RecordCreated<\/b:key><b:value[^>]*>(\w+)/.exec(xml)?.[1];
const targetId = (xml) => /<a:Id>([^<]*)/.exec(xml)?.[1];
const choice = (value) => typed('a:OptionSetValue', `<a:Value>${value}</a:Value>`);
const guids = (...ids) => typed('f:ArrayOfguid', ids.map((id) => `<f:guid>${id}</f:guid>`).join(''));
const flag = (value) => typed('c:boolean', String(value));

test('Upsert by an alternate key creates the row once and then updates it', async () => {
  const upsert = (name, options, attributes = {}) =>
    execute('Upsert', { Target: entity('x_item', { x_name: text(name), ...attributes }, options) });
  const byKey = { keys: { x_code: text('UP-1') } };
  // The SDK writes the empty GUID for an Entity whose Id is not set.
  const first = await upsert('first', byKey);
  const second = await upsert('second', byKey);
  assert.deepEqual([created(first), created(second)], ['true', 'false']);
  assert.equal(targetId(first), targetId(second));
  assert.deepEqual(
    (await rows("x_code eq 'UP-1'")).map((row) => row.x_name),
    ['second'],
  );

  // A row the key creates takes the caller's own id.
  const id = '51000000-0000-4000-8000-000000000001';
  assert.equal(created(await upsert('own id', { id, keys: { x_code: text('UP-2') } })), 'true');
  assert.equal((await rows("x_code eq 'UP-2'"))[0].x_itemid, id);

  // Without a key: the id names the row, as Entity.Id or as the primary key column, and the empty id alone creates one.
  assert.equal(created(await upsert('by id', { id })), 'false');
  assert.equal(created(await upsert('by id column', {}, { x_itemid: typed('e:guid', id) })), 'false');
  assert.equal((await rows("x_code eq 'UP-2'"))[0].x_name, 'by id column');
  assert.equal(created(await upsert('nameless', {})), 'true');
  assert.equal(created(await upsert('nameless', {})), 'true');
  assert.equal((await rows("x_name eq 'nameless'")).length, 2);
});

test('Upsert by an alternate key works inside ExecuteMultiple and ExecuteTransaction', async () => {
  const one = (name) =>
    nestedRequest('Upsert', { Target: entity('x_item', { x_name: text(name) }, { keys: { x_code: text('UP-3') } }) });
  await execute('ExecuteMultiple', {
    Requests: typed('a:OrganizationRequestCollection', one('a') + one('b')),
    Settings: typed(
      'a:ExecuteMultipleSettings',
      '<a:ContinueOnError>false</a:ContinueOnError><a:ReturnResponses>true</a:ReturnResponses>',
    ),
  });
  await execute('ExecuteTransaction', {
    Requests: typed('a:OrganizationRequestCollection', one('c') + one('d')),
    ReturnResponses: flag(true),
  });
  assert.deepEqual(
    (await rows("x_code eq 'UP-3'")).map((row) => row.x_name),
    ['d'],
  );
});

test('a key value reaches its row whatever characters it holds', async () => {
  const values = [
    'A#1',
    'A?1',
    '100%',
    'a%20b',
    'a b',
    'a+b',
    'A/1',
    'x\\y',
    "O'Neil",
    'a&b',
    'a,b',
    'a(b)=c',
    '..',
    'Zürich',
  ];
  for (const value of values) {
    const keys = { x_code: text(escaped(value)) };
    const upsert = (name) => execute('Upsert', { Target: entity('x_item', { x_name: text(name) }, { keys }) });
    assert.deepEqual([created(await upsert('one')), created(await upsert('two'))], ['true', 'false'], value);
    const read = await execute('Retrieve', {
      Target: reference('x_item', EMPTY_ID, keys),
      ColumnSet: columns('x_name', 'x_code'),
    });
    assert.deepEqual(
      [attributesOf(read).x_name.text, attributesOf(read).x_code.text],
      ['two', escaped(value).replaceAll('&quot;', '"')],
    );
  }
  // 'a%20b' and 'a b' are two rows: an update and a delete by one of them leaves the other as it is.
  const encoded = { x_code: text('a%20b') };
  await execute('Update', { Target: entity('x_item', { x_name: text('changed') }, { keys: encoded }) });
  assert.deepEqual((await rows("x_code eq 'a b'"))[0].x_name, 'two');
  await execute('Delete', { Target: reference('x_item', EMPTY_ID, encoded) });
  assert.equal((await rows("x_code eq 'a b'")).length, 1);
  const missing = await session.execute('Delete', { Target: reference('x_item', EMPTY_ID, encoded) });
  assert.match(faultText(missing.xml), /a%20b/);
});

test('a key of a lookup, a date-only, a decimal or two columns names its row', async (t) => {
  const keyed = await soapSession({ keys: [['x_parent'], ['x_day'], ['x_decimal'], ['x_int', 'x_name']] });
  t.after(() => keyed.close());
  const parent = await keyed.create({ x_name: 'key parent' });
  const named = [
    { x_parent: reference('x_item', parent) },
    { x_day: typed('c:dateTime', '2026-03-04T00:00:00') },
    { x_decimal: typed('c:decimal', '-7.50') },
    { x_int: typed('c:int', '-3'), x_name: text("two #1, x='y'") },
  ];
  for (const [index, keys] of named.entries()) {
    const code = `KEY-${index}`;
    const upsert = async () =>
      created(ok(await keyed.execute('Upsert', { Target: entity('x_item', { x_code: text(code) }, { keys }) })));
    assert.deepEqual([await upsert(), await upsert()], ['true', 'false'], code);
    const read = await keyed.execute('Retrieve', {
      Target: reference('x_item', EMPTY_ID, keys),
      ColumnSet: columns('x_code'),
    });
    assert.equal(attributesOf(ok(read)).x_code.text, code);
  }
  assert.equal((await keyed.call('x_items?$select=x_name')).body.value.length, named.length + 1);
});

test('a retrieved Entity holds no empty column and can be written back whole', async () => {
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const id = await session.create({ x_name: 'whole', x_code: 'WB-1', x_money: 12, x_image: image });
  const uploaded = await session.request(`x_items(${id})/x_doc`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'note.txt' },
    body: 'content',
  });
  assert.equal(uploaded.status, 204);
  const all = typed('a:ColumnSet', '<a:AllColumns>true</a:AllColumns><a:Columns/>');
  const read = await execute('Retrieve', { Target: reference('x_item', id), ColumnSet: all });
  const [, attributes] = /<a:Attributes>(.*?)<\/a:Attributes>/s.exec(read);
  assert.doesNotMatch(attributes, /<b:value i:nil/);
  // The columns the platform derives are part of what a client reads and sends back.
  for (const name of ['exchangerate', 'x_money_base', 'x_doc', 'x_doc_name', 'x_imageid', 'x_image_url'])
    assert.ok(attributesOf(read)[name], name);
  const back = entity('x_item', {}, { id })
    .replace('<a:Attributes></a:Attributes>', () => `<a:Attributes>${attributes}</a:Attributes>`)
    .replace('>whole<', '>written back<');
  await execute('Update', { Target: back });
  const [row] = await rows("x_code eq 'WB-1'", 'x_name,x_money,x_doc_name,x_image');
  assert.deepEqual([row.x_name, row.x_money, row.x_doc_name], ['written back', 12, 'note.txt']);
  assert.ok(row.x_image);
  assert.equal(await (await session.request(`x_items(${id})/x_doc/$value`)).text(), 'content');
  // A column that no table defines is still refused.
  const wrong = await session.execute('Update', { Target: entity('x_item', { x_missing_base: text('1') }, { id }) });
  assert.match(faultText(wrong.xml), /x_missing_base/);
});

test('a read types a value by its column, also a whole number', async () => {
  const body = {
    x_name: 'typed',
    x_code: 'TY-1',
    x_decimal: 5,
    x_float: 5,
    x_int: 5,
    x_big: 5,
    x_money: 5,
    x_day: '2026-02-03',
    x_choices: '1,2',
  };
  const id = await session.create(body);
  await session.create({ x_name: 'child', 'x_parent@odata.bind': `/x_items(${id})` });
  const names = ['x_decimal', 'x_float', 'x_int', 'x_big', 'x_money', 'x_day', 'x_choices'];
  const expected = {
    x_decimal: 'c:decimal',
    x_float: 'c:double',
    x_int: 'c:int',
    x_big: 'c:long',
    x_money: 'a:Money',
    x_day: 'c:dateTime',
    x_choices: 'x9:OptionSetValueCollection',
    createdon: 'c:dateTime',
    versionnumber: 'c:long',
  };
  const typesOf = (xml) =>
    Object.fromEntries(Object.keys(expected).map((name) => [name, attributesOf(xml)[name]?.type]));
  const read = await execute('Retrieve', {
    Target: reference('x_item', id),
    ColumnSet: columns(...names, 'createdon', 'versionnumber'),
  });
  assert.deepEqual(typesOf(read), expected);
  const attributes = [...names, 'createdon', 'versionnumber'].map((name) => `<attribute name="${name}"/>`).join('');
  const queried = await execute('RetrieveMultiple', {
    Query: fetchExpression(
      `<fetch><entity name="x_item">${attributes}<filter><condition attribute="x_code" operator="eq" value="TY-1"/></filter></entity></fetch>`,
    ),
  });
  assert.deepEqual(typesOf(queried), expected);
  // A linked column is an AliasedValue of its own type.
  const linked = await execute('RetrieveMultiple', {
    Query: fetchExpression(
      '<fetch><entity name="x_item"><attribute name="x_name"/><link-entity name="x_item" from="x_itemid" to="x_parent" alias="p"><attribute name="x_float"/><attribute name="x_decimal"/></link-entity></entity></fetch>',
    ),
  });
  const aliased = (name) =>
    new RegExp(`<b:key>p\\.${name}</b:key>.*?<a:Value i:type="([^"]+)">5</a:Value>`).exec(linked)?.[1];
  assert.deepEqual([aliased('x_float'), aliased('x_decimal')], ['c:double', 'c:decimal']);
});

const condition = (value) =>
  '<a:ConditionExpression><a:AttributeName>x_name</a:AttributeName><a:CompareColumns>false</a:CompareColumns>' +
  `<a:Operator>Equal</a:Operator><a:Values><f:anyType i:type="c:string">${value}</f:anyType></a:Values></a:ConditionExpression>`;
const query = (value, links = '') =>
  '<a:QueryExpression><a:ColumnSet><a:AllColumns>false</a:AllColumns><a:Columns/></a:ColumnSet><a:Criteria><a:Conditions>' +
  `${value ? condition(value) : ''}</a:Conditions><a:FilterOperator>And</a:FilterOperator><a:Filters/></a:Criteria><a:Distinct>false</a:Distinct>` +
  `<a:EntityName>x_item</a:EntityName><a:LinkEntities>${links}</a:LinkEntities><a:Orders/><a:NoLock>false</a:NoLock></a:QueryExpression>`;
const bulkDelete = (queries) => ({
  QuerySet: typed('a:ArrayOfQueryExpression', queries),
  JobName: text('cleanup'),
  SendEmailNotification: flag(false),
  ToRecipients: guids(),
  CCRecipients: guids(),
  RecurrencePattern: text(''),
  StartDateTime: typed('c:dateTime', '2026-01-01T00:00:00Z'),
});
async function finished(jobId) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const job = (await session.call(`asyncoperations(${jobId})?$select=statecode,statuscode,message`)).body;
    if (job.statecode === 3) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return assert.fail('The job did not end.');
}
const jobOf = (xml) => attributesOf(xml).JobId.text;

test('BulkDelete deletes exactly the rows its queries select', async () => {
  const parent = await session.create({ x_name: 'parent' });
  for (const name of ['gone', 'gone', 'gone too', 'stays']) await session.create({ x_name: name });
  await session.create({ x_name: 'linked', 'x_parent@odata.bind': `/x_items(${parent})` });
  await session.create({ x_name: 'linked' });
  const parentLink =
    '<a:LinkEntity><a:Columns><a:AllColumns>false</a:AllColumns><a:Columns/></a:Columns><a:EntityAlias>p</a:EntityAlias>' +
    '<a:JoinOperator>Inner</a:JoinOperator><a:LinkCriteria><a:Conditions/><a:FilterOperator>And</a:FilterOperator><a:Filters/></a:LinkCriteria>' +
    '<a:LinkEntities/><a:LinkFromAttributeName>x_parent</a:LinkFromAttributeName><a:LinkFromEntityName>x_item</a:LinkFromEntityName>' +
    '<a:LinkToAttributeName>x_itemid</a:LinkToAttributeName><a:LinkToEntityName>x_item</a:LinkToEntityName></a:LinkEntity>';
  const named = async (...names) =>
    (await rows(names.map((name) => `x_name eq '${name}'`).join(' or '))).map((row) => row.x_name).sort();
  await finished(jobOf(await execute('BulkDelete', bulkDelete(query('gone')))));
  assert.deepEqual(await named('gone', 'gone too', 'stays'), ['gone too', 'stays']);
  await finished(jobOf(await execute('BulkDelete', bulkDelete(query('gone too') + query('linked', parentLink)))));
  assert.deepEqual(await named('gone too', 'stays', 'parent', 'linked'), ['linked', 'parent', 'stays']);
  // A link to several rows selects its row once for each: the row is still one target.
  const several = await session.create({ x_name: 'several' });
  for (const name of ['one', 'two', 'three'])
    await session.create({ x_name: name, 'x_parent@odata.bind': `/x_items(${several})` });
  const childLink = parentLink
    .replace('>x_parent<', '>x_itemid<')
    .replace('LinkToAttributeName>x_itemid<', 'LinkToAttributeName>x_parent<');
  const job = jobOf(await execute('BulkDelete', bulkDelete(query('several', childLink))));
  await finished(job);
  const [operation] = (
    await session.call(
      `bulkdeleteoperations?$select=successcount,failurecount&$filter=_asyncoperationid_value eq ${job}`,
    )
  ).body.value;
  assert.deepEqual([operation.successcount, operation.failurecount], [1, 0]);
  const none = await session.execute('BulkDelete', bulkDelete(''));
  assert.match(faultText(none.xml), /QuerySet is required and must list at least one query/);
});

test('BulkDetectDuplicates reads the conditions of its Query', async () => {
  const rule = await post('duplicaterules', {
    name: 'Same name',
    baseentityname: 'x_item',
    matchingentityname: 'x_item',
  });
  await post('duplicateruleconditions', {
    baseattributename: 'x_name',
    matchingattributename: 'x_name',
    operatorcode: 0,
    'regardingobjectid@odata.bind': `/duplicaterules(${rule.duplicateruleid})`,
  });
  await post(`duplicaterules(${rule.duplicateruleid})/Microsoft.Dynamics.CRM.PublishDuplicateRule`, {});
  for (const name of ['twin', 'twin', 'other twin', 'other twin']) await session.create({ x_name: name });
  const detect = async (value) => {
    const answer = await execute('BulkDetectDuplicates', {
      Query: value,
      JobName: text('detect'),
      SendEmailNotification: flag(false),
      TemplateId: typed('e:guid', EMPTY_ID),
      ToRecipients: guids(),
      CCRecipients: guids(),
      RecurrencePattern: text(''),
      RecurrenceStartTime: typed('c:dateTime', '2026-01-01T00:00:00Z'),
    });
    return (await finished(jobOf(answer))).message;
  };
  const expression = (value) => query(value).replace('<a:QueryExpression>', '').replace('</a:QueryExpression>', '');
  assert.equal(await detect(typed('a:QueryExpression', expression('twin'))), '2 duplicate records detected for x_item');
  assert.equal(
    await detect(typed('a:QueryExpression', expression('nobody'))),
    '0 duplicate records detected for x_item',
  );
  assert.equal(
    await detect(
      fetchExpression(
        '<fetch top="1"><entity name="x_item"><filter><condition attribute="x_name" operator="eq" value="twin"/></filter></entity></fetch>',
      ),
    ),
    '1 duplicate records detected for x_item',
  );
});

test('a row is shared, its share changed and revoked, and a refused transaction shares nothing', async () => {
  const id = await session.create({ x_name: 'shared' });
  const { teamid } = await post('teams', { name: 'Share team', teamtype: 0 });
  const access = (mask) =>
    typed(
      'g:PrincipalAccess',
      `<g:AccessMask>${mask}</g:AccessMask><g:Principal><a:Id>${teamid}</a:Id><a:LogicalName>team</a:LogicalName></g:Principal>`,
    );
  const share = (mask) => ({ Target: reference('x_item', id), PrincipalAccess: access(mask) });
  const shared = async () => {
    const xml = await execute('RetrieveSharedPrincipalsAndAccess', { Target: reference('x_item', id) });
    return [...xml.matchAll(/<g:AccessMask>([^<]*)</g)].map(([, mask]) => mask);
  };
  await execute('GrantAccess', share('ReadAccess WriteAccess'));
  assert.deepEqual(await shared(), ['ReadAccess WriteAccess']);
  await execute('ModifyAccess', share('ReadAccess'));
  assert.deepEqual(await shared(), ['ReadAccess']);
  await execute('RevokeAccess', { Target: reference('x_item', id), Revokee: reference('team', teamid) });
  assert.deepEqual(await shared(), []);
  const refused = await session.execute('ExecuteTransaction', {
    Requests: typed(
      'a:OrganizationRequestCollection',
      nestedRequest('GrantAccess', share('ReadAccess')) +
        nestedRequest('Delete', { Target: reference('x_item', '51000000-0000-4000-8000-0000000000ff') }),
    ),
    ReturnResponses: flag(false),
  });
  assert.equal(refused.status, 500);
  assert.deepEqual(await shared(), []);
});

test('the team and email messages take the row and the members they name', async () => {
  const { teamid } = await post('teams', { name: 'Member team', teamtype: 0 });
  const { UserId } = (await session.call('WhoAmI')).body;
  const members = async () =>
    (await session.call(`teams(${teamid})/teammembership_association?$select=systemuserid`)).body.value.length;
  const parameters = { TeamId: typed('e:guid', teamid), MemberIds: guids(UserId) };
  await execute('AddMembersTeam', parameters);
  assert.equal(await members(), 1);
  await execute('RemoveMembersTeam', parameters);
  assert.equal(await members(), 0);
  // The email messages too, by the parameter the SDK names or by Target.
  for (const row of ['EmailId', 'Target']) {
    const { activityid } = await post('emails', { subject: row });
    const id = row === 'Target' ? reference('email', activityid) : typed('e:guid', activityid);
    const sent = await execute('SendEmail', { [row]: id, IssueSend: flag(false), TrackingToken: text('') });
    // An empty token counts as none (recorded 2026-12-23, two runs).
    assert.match(attributesOf(sent).Subject.text, new RegExp(`^${row} CRM:\\d{7}$`));
  }
  const unnamed = await session.execute('SendEmail', { IssueSend: flag(false) });
  assert.match(faultText(unnamed.xml), /requires the parameter EmailId/);
});

// @test-kind observation: recorded 2026-12-22, two runs: every AddToQueue moves the one queue item of a record, a wrong source moves nothing, a second item is refused, and the text of a closed email stays
test('AddToQueue moves the one queue item of a record, and a closed email keeps its text', async () => {
  const queues = [];
  for (const name of ['First', 'Second', 'Third']) queues.push((await post('queues', { name })).queueid);
  const [first, second, third] = queues;
  const { activityid } = await post('emails', { subject: 'Queued' });
  const request = (to, from) => ({
    DestinationQueueId: typed('e:guid', to),
    Target: reference('email', activityid),
    ...(from ? { SourceQueueId: typed('e:guid', from) } : {}),
  });
  const items = async () =>
    (await session.call(`queueitems?$select=_queueid_value&$filter=_objectid_value eq ${activityid}`)).body.value.map(
      (item) => [item.queueitemid, item._queueid_value],
    );
  const added = async (...queue) => attributesOf(await execute('AddToQueue', request(...queue))).QueueItemId.text;
  const refusal = async (name, parameters) => {
    const { status, xml } = await session.execute(name, parameters);
    return [status, Number(/<ErrorCode>(-?\d+)/.exec(xml)[1]) >>> 0, faultText(xml)];
  };
  const id = await added(first);
  assert.equal(await added(second), id);
  assert.equal(await added(first, second), id);
  assert.deepEqual(await items(), [[id, first]]);
  assert.deepEqual(await refusal('AddToQueue', request(second, third)), [
    500,
    0x80040524,
    `Could not find any queue item associated with the Target with id: ${activityid} in the specified SourceQueueId: ${third}. Either the SourceQueueId or Target is invalid or the queue item does not exist.`,
  ]);
  const item = entity('queueitem', { queueid: reference('queue', second), objectid: reference('email', activityid) });
  assert.deepEqual(await refusal('Create', { Target: item }), [
    500,
    0x80040526,
    `An active Queue Item already exists for the object with objectId = ${activityid} and objectidtypecode = 4202`,
  ]);
  assert.deepEqual(await items(), [[id, first]]);

  await execute('SendEmail', { EmailId: typed('e:guid', activityid), IssueSend: flag(false), TrackingToken: text('') });
  for (const column of ['subject', 'description']) {
    const Target = entity('email', { [column]: text('Changed') }, { id: activityid });
    assert.deepEqual(await refusal('Update', { Target }), [
      500,
      0x8004023b,
      'Cannot update subject or description unless email is in draft status',
    ]);
  }
});

test('InitializeFrom answers an Entity with the parent as a reference', async () => {
  const id = await session.create({ x_name: 'origin' });
  const initialize = (extra) =>
    execute('InitializeFrom', {
      EntityMoniker: reference('x_item', id),
      TargetEntityName: text('x_item'),
      TargetFieldType: typed('g:TargetFieldType', 'All'),
      ...extra,
    });
  const xml = await initialize();
  assert.match(xml, /<b:key>Entity<\/b:key><b:value i:type="a:Entity">/);
  assert.doesNotMatch(xml, /@odata/);
  const parent = attributesOf(xml).x_parent;
  assert.equal(parent.type, 'a:EntityReference');
  assert.match(parent.text, new RegExp(`<a:Id>${id}</a:Id>`));
  assert.match(xml, new RegExp(`<a:Id>${EMPTY_ID}</a:Id>`));
  const skipped = await initialize({ SkipParentalRelationshipMapping: flag(true) });
  assert.match(skipped, /<b:key>Entity<\/b:key>/);
});

const PARAMETERS = {
  Flag: 0,
  Price: 2,
  Rows: 4,
  Cost: 8,
  Size: 9,
  Label: 10,
};
test('a custom API takes the decimal, money, choice and collection values of its parameters', async () => {
  const { customapiid } = await post('customapis', {
    uniquename: 'x_Order',
    name: 'x_Order',
    displayname: 'Order',
    description: 'Order',
    bindingtype: 0,
    isfunction: false,
    allowedcustomprocessingsteptype: 0,
  });
  for (const [uniquename, type] of Object.entries(PARAMETERS))
    await post('customapirequestparameters', {
      uniquename,
      name: uniquename,
      displayname: uniquename,
      description: uniquename,
      type,
      isoptional: true,
      'CustomAPIId@odata.bind': `/customapis(${customapiid})`,
    });
  const row = await session.create({ x_name: 'collected' });
  const collection = typed(
    'a:EntityCollection',
    `<a:Entities><a:Entity>${entity('x_item', { x_name: text('n') }, { id: row }).replace(/^<b:value[^>]*>|<\/b:value>$/g, '')}</a:Entity></a:Entities><a:EntityName>x_item</a:EntityName><a:MoreRecords>false</a:MoreRecords><a:PagingCookie i:nil="true"/><a:TotalRecordCount>-1</a:TotalRecordCount>`,
  );
  const values = {
    Price: typed('c:decimal', '1.50'),
    Cost: typed('a:Money', '<a:Value>9007199254740993.25</a:Value>'),
    Size: choice(1),
    Rows: collection,
    Label: text('x'),
  };
  for (const [name, value] of Object.entries(values)) await execute('x_Order', { [name]: value });
  await execute('x_Order', values);
  await execute('x_Order', {});
  const refused = await session.execute('x_Order', { Price: text('much') });
  assert.equal(refused.status, 500);
});
