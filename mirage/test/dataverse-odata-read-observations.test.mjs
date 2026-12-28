// @test-kind observation: OData reads of the direct Dataverse Web API over loopback HTTP, checked against the live answers recorded on 2026-12-18 (dec18 run cov-odata-query/1797629021066, steps cited per test); invented schema, not replay cases
// Paths, headers and query options of record reads that the service refuses, or reads, in its own way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, PART, fault, keyRulesApi } from './support/dataverse-key-rules.mjs';
import { emptyState } from '../lib/data.mjs';
import { signedInDataverse } from './support/signed-in-dataverse.mjs';

const primitive = (tail, segment) => [
  404,
  '0x80060888',
  `The segment '${tail}' in the request URI is not valid. The segment '${segment}' refers to a primitive property, function, or service operation, so the only supported value from the next segment is '$value'.`,
];

test('a dollar name below a row other than $value, $count and $ref is read as a member', async (t) => {
  const { send } = await keyRulesApi(t);
  // case.valueSegment: the suffix names are case-sensitive, so `$VALUE` is no raw value.
  assert.deepEqual(fault(await send('GET', `widgets(${WIDGET(1)})/name/$VALUE`)), primitive('$VALUE', 'name'));
  // case.refSegment: below a single-valued navigation it is a property the related table does not have.
  assert.deepEqual(fault(await send('GET', `parts(${PART(1)})/widgetid/$REF`)), [
    404,
    '0x80060888',
    "Resource not found for the segment '$REF'",
  ]);
  // The exact suffix still reads the raw value.
  const raw = await send('GET', `widgets(${WIDGET(1)})/name/$value`);
  assert.equal(raw.status, 200);
  assert.equal(raw.text, '\ufeffw1');
});

test('$count after a row is refused as a count of no collection', async (t) => {
  const { send } = await keyRulesApi(t);
  // path.entityCount
  assert.deepEqual(fault(await send('GET', `widgets(${WIDGET(1)})/$count`)), [
    404,
    '0x80060888',
    "The request URI is not valid. $count cannot be applied to the segment 'widgets' since $count can only follow an entity set, a collection navigation property, a structural property of collection type, an operation returning collection type or an operation import returning collection type.",
  ]);
});

test('a row read compares one version and a column read none', async (t) => {
  const { send } = await keyRulesApi(t);
  const read = await send('GET', `widgets(${WIDGET(1)})?$select=name`);
  const etag = read.json['@odata.etag'];
  // conditional.ifNoneMatchList: a list is refused before it is compared.
  const list = await send('GET', `widgets(${WIDGET(1)})?$select=name`, {
    headers: { 'if-none-match': `W/"1", ${etag}` },
  });
  assert.deepEqual(fault(list), [405, '0x80060888', 'Only one ETag is allowed.']);
  // conditional.ifNoneMatchProperty
  const column = await send('GET', `widgets(${WIDGET(1)})/name`, { headers: { 'if-none-match': etag } });
  assert.deepEqual(fault(column), [405, '0x80060888', 'Versioning is not supported at property level.']);
  // One version still answers 304 when it matches.
  const same = await send('GET', `widgets(${WIDGET(1)})?$select=name`, { headers: { 'if-none-match': etag } });
  assert.equal(same.status, 304);
});

test('a named key binds its names in their own case and a text column by a quoted value', async (t) => {
  const { send } = await keyRulesApi(t);
  const invalidKey = [
    400,
    '0x80060888',
    "The key in the request URI is not valid for resource 'Microsoft.Dynamics.CRM.widget'. Ensure that the names and number of key properties match the declared or alternate key properties for the resource 'Microsoft.Dynamics.CRM.widget'.",
  ];
  // altkey.case
  assert.deepEqual(fault(await send('GET', "widgets(CODE='c-1')?$select=name")), invalidKey);
  // altkey.unquotedNumber
  assert.deepEqual(fault(await send('GET', 'widgets(code=12345)?$select=name')), invalidKey);
  const found = await send('GET', "widgets(code='c-1')?$select=name");
  assert.equal(found.status, 200);
  assert.equal(found.json.name, 'w1');
  assert.equal((await send('GET', `widgets(widgetid=${WIDGET(1)})?$select=name`)).status, 200);
});

test('a member of a keyed navigation item is refused as the item is', async (t) => {
  const { send } = await keyRulesApi(t);
  const keyed = [400, '0x80060888', 'Get with NavigationKey is allowed only on Metadata Entities.'];
  // nav.collection.keyed and nav.collection.keyedProperty
  assert.deepEqual(fault(await send('GET', `widgets(${WIDGET(1)})/widget_parts(${PART(1)})?$select=name`)), keyed);
  assert.deepEqual(fault(await send('GET', `widgets(${WIDGET(1)})/widget_parts(${PART(1)})/name`)), keyed);
  // A segment that is no navigation, and any other method, still have no route.
  const route = (path) => `No HTTP resource was found that matches the request URI '/api/data/v9.2/${path}'.`;
  const other = `widgets(${WIDGET(1)})/nope(${PART(1)})/name`;
  assert.deepEqual(fault(await send('GET', other)), [404, '', route(other)]);
  const written = `widgets(${WIDGET(1)})/widget_parts(${PART(1)})/name`;
  assert.deepEqual(fault(await send('PATCH', written, { body: { value: 'x' } })), [404, '', route(written)]);
});

test('parameter aliases that name each other run out of reader depth', async (t) => {
  const { send } = await keyRulesApi(t);
  // filter.aliasCycle
  assert.deepEqual(fault(await send('GET', 'widgets?$select=name&$filter=qty%20eq%20@a&@a=@b&@b=@a')), [
    400,
    '0x80060888',
    'Recursion depth exceeded allowed limit.',
  ]);
  const chained = await send('GET', 'widgets?$select=name&$filter=qty%20eq%20@a&@a=@b&@b=2');
  assert.deepEqual(
    chained.json.value.map((row) => row.name),
    ['w2'],
  );
});

const VIEW = '60000000-0000-4000-8000-000000000001';
const VIEW_XML =
  '<fetch version="1.0" mapping="logical"><entity name="widget"><attribute name="widgetid" /><attribute name="name" />' +
  '<order attribute="name" descending="false" /></entity></fetch>';
const withView = (s) => {
  s.tables.savedquery = [
    { savedqueryid: VIEW, name: 'Widgets', returnedtypecode: 'widget', fetchxml: VIEW_XML, querytype: 0 },
  ];
  s.tables.widget.push({ widgetid: WIDGET(3), name: 'w3', code: 'c-3', note: null, qty: 3 });
};

test('a stored view takes $top, $orderby and $count as its own and refuses the other options', async (t) => {
  const { send } = await keyRulesApi(t, { configure: withView });
  const names = (answer) => answer.json.value.map((row) => row.name);
  // views.savedQuery.topOrderby: the order replaces the view's.
  assert.deepEqual(names(await send('GET', `widgets?savedQuery=${VIEW}&$top=1&$orderby=name%20desc`)), ['w3']);
  // views.savedQuery.count
  const counted = await send('GET', `widgets?savedQuery=${VIEW}&$count=true`);
  assert.equal(counted.json['@odata.count'], 3);
  assert.deepEqual(names(counted), ['w1', 'w2', 'w3']);
  // views.savedQuery.skip and views.savedQuery.apply
  const alone = [
    400,
    '0x80060888',
    'Only $select,$top,$orderby,$filter,$skiptoken,$expand,$count,api-version,partitionId,feedRangeId query options are supported when a SavedQuery, UserQuery, or FetchXml parameter is provided',
  ];
  assert.deepEqual(fault(await send('GET', `widgets?savedQuery=${VIEW}&$skip=1`)), alone);
  assert.deepEqual(fault(await send('GET', `widgets?savedQuery=${VIEW}&$apply=aggregate($count%20as%20n)`)), alone);
  // views.savedQuery.expand
  assert.deepEqual(fault(await send('GET', `widgets?savedQuery=${VIEW}&$expand=widget_parts($select=name)`)), [
    400,
    '0x80060888',
    'Only many-to-one relationship are supported while passing $expand with saved query,user query or fetchXml.',
  ]);
});

test('a stored view is paged by Prefer odata.maxpagesize and linked to its next page', async (t) => {
  const { send } = await keyRulesApi(t, { configure: withView });
  const pages = [];
  let path = `widgets?savedQuery=${VIEW}`;
  while (path && pages.length < 4) {
    const answer = await send('GET', path, { headers: { prefer: 'odata.maxpagesize=1' } });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['preference-applied'], 'odata.maxpagesize=1');
    pages.push(answer.json.value.map((row) => row.name));
    const next = answer.json['@odata.nextLink'];
    // views.savedQuery.paged: the link keeps the view and names the next page's cookie.
    if (next)
      assert.match(
        next,
        /\/widgets\?savedQuery=60000000-0000-4000-8000-000000000001&\$skiptoken=%3Ccookie%20pagenumber=%22\d%22/,
      );
    path = next?.slice(next.indexOf('/api/data/v9.2/') + '/api/data/v9.2/'.length);
  }
  assert.deepEqual(pages, [['w1'], ['w2'], ['w3']]);
});

test('a cast of a set or row to its own type reads it, and one to another type is refused', async (t) => {
  const { send } = await keyRulesApi(t);
  // cast.setSelf and cast.entitySelf: the context names the set, as a plain read does.
  const set = await send('GET', 'widgets/Microsoft.Dynamics.CRM.widget?$select=name&$filter=name%20eq%20%27w1%27');
  assert.equal(set.status, 200);
  assert.match(set.json['@odata.context'], /\$metadata#widgets\(name\)$/);
  assert.deepEqual(
    set.json.value.map((row) => row.name),
    ['w1'],
  );
  const row = await send('GET', `widgets(${WIDGET(2)})/Microsoft.Dynamics.CRM.widget?$select=name`);
  assert.equal(row.status, 200);
  assert.match(row.json['@odata.context'], /\$metadata#widgets\(name\)\/\$entity$/);
  assert.equal(row.json.name, 'w2');
  // cast.setBase
  assert.deepEqual(fault(await send('GET', 'widgets/Microsoft.Dynamics.CRM.crmbaseentity?$top=1')), [
    400,
    '0x80040216',
    'CustomState of ICrmEdmEntityType should be EntityMetadata',
  ]);
  // cast.setUnrelated
  assert.deepEqual(fault(await send('GET', 'widgets/Microsoft.Dynamics.CRM.part?$top=1')), [
    400,
    '0x80060888',
    "The type 'Microsoft.Dynamics.CRM.part' specified in the URI is neither a base type nor a sub-type of the previously-specified type 'Microsoft.Dynamics.CRM.widget'.",
  ]);
});

test('a filter through a cast to a derived type and geo.intersects are not supported', async (t) => {
  const { send } = await keyRulesApi(t);
  const derived = [501, '0x8006088a', 'Filter clause on derived types property is not supported'];
  // filter.ownerCast: a user derives from the owner's principal type.
  assert.deepEqual(
    fault(await send('GET', 'widgets?$filter=ownerid/Microsoft.Dynamics.CRM.systemuser/fullname%20ne%20null')),
    derived,
  );
  // filter.function.geoIntersects
  assert.deepEqual(
    fault(
      await send(
        'GET',
        "widgets?$filter=geo.intersects(geography'POINT(0%200)',geography'POLYGON((0%200,1%200,1%201,0%200))')",
      ),
    ),
    [501, '0x8006088a', 'The "geo.intersects" function isn\'t supported.'],
  );
});

test('a paging cookie resumes its own order, and one naming only a page reads that page', async (t) => {
  const { send } = await keyRulesApi(t, {
    configure: (s) => s.tables.widget.push({ widgetid: WIDGET(3), name: 'w3', code: 'c-3', note: null, qty: 3 }),
  });
  const first = await send('GET', 'widgets?$select=name&$orderby=name', { headers: { prefer: 'odata.maxpagesize=1' } });
  const next = first.json['@odata.nextLink'];
  const token = new URL(next).searchParams.get('$skiptoken');
  // paging.skiptoken.otherOrder
  assert.deepEqual(
    fault(
      await send('GET', `widgets?$select=name&$orderby=qty%20desc&$skiptoken=${encodeURIComponent(token)}`, {
        headers: { prefer: 'odata.maxpagesize=1' },
      }),
    ),
    [400, '0x80041129', 'Order by columns do not match those in paging cookie.'],
  );
  // paging.skiptoken.pageNumberOnly
  const third = await send(
    'GET',
    `widgets?$select=name&$orderby=name&$skiptoken=${encodeURIComponent('<cookie pagenumber="3" istracking="False" />')}`,
    { headers: { prefer: 'odata.maxpagesize=1' } },
  );
  assert.equal(third.status, 200);
  assert.deepEqual(
    third.json.value.map((row) => row.name),
    ['w3'],
  );
});

test('a request line and headers longer than the listener reads answer its Request Too Long page', async (t) => {
  const { send } = await keyRulesApi(t);
  // url.length.atLimit: the URL is within its own limit, the request head is not.
  const path = `widgets?$select=name&pad=${'a'.repeat(32716 - 'widgets?$select=name&pad='.length)}`;
  const answer = await send('GET', path);
  assert.equal(answer.status, 400);
  assert.match(answer.headers['content-type'], /^text\/html/);
  assert.match(answer.text, /<h2>Bad Request - Request Too Long<\/h2>/);
  assert.match(answer.text, /HTTP Error 400\. The size of the request headers is too long\./);
});

test('the activity view reads casts to an activity table and refuses its filters as the service does', async (t) => {
  const { send } = await keyRulesApi(t);
  assert.equal((await send('POST', 'tasks', { body: { subject: 'call back' } })).status, 204);
  // activity.castSegment
  const tasks = await send('GET', 'activitypointers/Microsoft.Dynamics.CRM.task?$select=subject');
  assert.equal(tasks.status, 200);
  assert.match(tasks.json['@odata.context'], /\$metadata#activitypointers\/Microsoft\.Dynamics\.CRM\.task\(subject\)$/);
  assert.deepEqual(
    tasks.json.value.map((row) => row.subject),
    ['call back'],
  );
  // activity.castSelect
  const cast = await send('GET', 'activitypointers?$select=activityid,Microsoft.Dynamics.CRM.task/subject');
  assert.equal(cast.status, 200);
  assert.match(cast.json['@odata.context'], /#activitypointers\(activityid,Microsoft\.Dynamics\.CRM\.task\/subject\)$/);
  // activity.castFilter, activity.isof, activity.pointer.unknownProperty
  assert.deepEqual(
    fault(await send('GET', "activitypointers?$filter=Microsoft.Dynamics.CRM.task/subject%20eq%20'x'")),
    [501, '0x8006088a', 'Filter clause on derived types property is not supported'],
  );
  assert.deepEqual(fault(await send('GET', 'activitypointers?$filter=isof(Microsoft.Dynamics.CRM.task)')), [
    400,
    '0x80060888',
    'Cast or IsOf Function must have a type in its arguments.',
  ]);
  assert.deepEqual(fault(await send('GET', 'activitypointers?$select=name')), [
    400,
    '0x80060888',
    "Could not find a property named 'name' on type 'Microsoft.Dynamics.CRM.activitypointer'.",
  ]);
  // activity.pointer.groupby: a group by the type column fails on the platform.
  assert.deepEqual(
    fault(await send('GET', 'activitypointers?$apply=groupby((activitytypecode),aggregate($count%20as%20n))')),
    [500, '0x0', "Unable to cast object of type 'Microsoft.Xrm.Sdk.AliasedValue' to type 'System.String'."],
  );
});

const GADGET = '70000000-0000-4000-8000-000000000001';
async function gadgetApi(t) {
  const s = emptyState();
  const fields = { x_name: { dataverseType: 'nvarchar' } };
  s.mappings.x_gadget = {
    logicalName: 'x_gadget',
    entitySet: 'x_gadgets',
    idColumn: 'x_gadgetid',
    nameColumn: 'x_name',
    fields,
  };
  s.tables.x_gadget = [{ x_gadgetid: GADGET, x_name: 'g1' }];
  const table = {
    logicalName: 'x_gadget',
    primaryIdAttribute: 'x_gadgetid',
    primaryNameAttribute: 'x_name',
    attributes: { x_name: { name: 'x_name', type: 'nvarchar' } },
  };
  const { api, token } = await signedInDataverse(t, {
    app: '10000000-0000-4000-8000-0000000000c1',
    secret: `PAQ_ODATA_READ_GADGET_${process.pid}`,
    state: s,
    settings: { tds: { enabled: false } },
    schema: () => ({ tables: { x_gadget: table }, targets: {}, relationships: {}, optionSets: {} }),
  });
  return async (path) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const text = await response.text();
    return { status: response.status, json: JSON.parse(text), text };
  };
}

test('a row expands its platform sync errors by their name column and takes sixteen expand options', async (t) => {
  const get = await gadgetApi(t);
  // expand.limit.fifteen: the sync errors of a custom row are read with their name column.
  const named = await get(`x_gadgets(${GADGET})?$select=x_name&$expand=x_gadget_SyncErrors($select=name)`);
  assert.equal(named.status, 200);
  assert.match(named.json['@odata.context'], /#x_gadgets\(x_name,x_gadget_SyncErrors\(name\)\)\/\$entity$/);
  assert.deepEqual(named.json.x_gadget_SyncErrors, []);
  assert.deepEqual(fault(await get(`x_gadgets(${GADGET})?$expand=x_gadget_SyncErrors($select=other)`)), [
    400,
    '0x80060888',
    "Could not find a property named 'other' on type 'Microsoft.Dynamics.CRM.syncerror'.",
  ]);
  // expand.limit.sixteen: a direct read of a row takes sixteen expand options.
  const sixteen = Array.from({ length: 16 }, () => 'createdby($select=fullname)').join(',');
  assert.equal((await get(`x_gadgets(${GADGET})?$select=x_name&$expand=${sixteen}`)).status, 200);
});

// @test-kind observation: live cov2-odata-query/1797632002507 standard.contactRetrieve, standard.accountRetrieveMoney, standard.partyListSelect: one capture each
test('a row read names the parts of a selected address and the base amount in the currency precision', async (t) => {
  const { send } = await keyRulesApi(t, {
    configure: (s) => {
      Object.assign(s.mappings.widget.fields, {
        address1_composite: { dataverseType: 'memo' },
        address1_line1: { dataverseType: 'nvarchar' },
        address1_line2: { dataverseType: 'nvarchar' },
        address1_city: { dataverseType: 'nvarchar' },
        price: { dataverseType: 'money', precision: 2, precisionSource: 2 },
        price_base: { dataverseType: 'money', precision: 4, precisionSource: 2 },
      });
      Object.assign(s.tables.widget[0], {
        address1_composite: '1 Main St\r\nTown',
        address1_line1: '1 Main St',
        address1_line2: null,
        address1_city: 'Town',
        price: 12,
        price_base: 12,
      });
    },
  });
  // standard.contactRetrieve: the parts that hold a value come with the composite; the context keeps the caller's list.
  const address = await send('GET', `widgets(${WIDGET(1)})?$select=name,address1_composite`);
  assert.equal(address.status, 200);
  assert.match(address.json['@odata.context'], /#widgets\(name,address1_composite\)\/\$entity$/);
  assert.equal(address.json.address1_line1, '1 Main St');
  assert.equal(address.json.address1_city, 'Town');
  assert.equal('address1_line2' in address.json, false);
  // standard.accountRetrieveMoney: a _base amount with PrecisionSource 2 is written with the base currency's precision.
  const money = await send('GET', `widgets(${WIDGET(1)})?$select=price,price_base`, {
    headers: { prefer: 'odata.include-annotations="*"' },
  });
  assert.equal(money.status, 200);
  const formatted = (name) => money.json[`${name}@OData.Community.Display.V1.FormattedValue`];
  assert.equal(formatted('price_base').replace(/[^\d.,]/g, ''), formatted('price').replace(/[^\d.,]/g, ''));
  assert.match(formatted('price_base'), /12\.00$/);
});

// @test-kind observation: live cov2-odata-query/1797632002507 standard.partyListSelect, standard.regardingFilter and setup.nonAdminUser.roles/.traceAccess (a key of the text missing): one capture each
test('a party list is no property, the activity view names its counts, and a bare name is no key', async (t) => {
  const { send } = await keyRulesApi(t);
  assert.deepEqual(fault(await send('GET', 'emails?$select=subject,to&$top=1')), [
    400,
    '0x80060888',
    "Could not find a property named 'to' on type 'Microsoft.Dynamics.CRM.email'.",
  ]);
  const view = await send('GET', 'activitypointers?$select=subject&$top=5', {
    headers: { prefer: 'odata.include-annotations="*"' },
  });
  assert.equal(view.status, 200);
  assert.equal(view.json['@Microsoft.Dynamics.CRM.totalrecordcount'], -1);
  assert.equal(view.json['@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded'], false);
  assert.equal(typeof view.json['@Microsoft.Dynamics.CRM.globalmetadataversion'], 'string');
  const syntax = [400, '0x80060888', 'Bad Request - Error in query syntax.'];
  assert.deepEqual(
    fault(await send('GET', 'widgets(missing)?$select=name&$expand=widget_parts($select=name)')),
    syntax,
  );
  assert.deepEqual(
    fault(
      await send(
        'GET',
        `systemusers(missing)/Microsoft.Dynamics.CRM.RetrievePrincipalAccess(Target=@t)?@t=${encodeURIComponent(JSON.stringify({ '@odata.id': `widgets(${WIDGET(1)})` }))}`,
      ),
    ),
    syntax,
  );
});
