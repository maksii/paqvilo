// @test-kind observation: Dataverse Web API v9.2 FetchXML reads with other query options, aggregates and standard tables, recorded 2026-12-18 (run cov2-fetchxml 1797631924708; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml, MAKER } from './support/dataverse-query-rules.mjs';

const ALL = { Prefer: 'odata.include-annotations="*"' };
const refusal = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
const names = (answer) => answer.json.value.map((row) => row.name);
const rows = (body, attributes, entity) => `widgets?${fetchXml(body, attributes, entity)}`;
const NAMED = '<attribute name="name"/><order attribute="name"/>';

// combo.top-beside-fetch, combo.orderby-beside-fetch, combo.count-beside-fetch, combo.skiptoken-beside-fetch.
test('$top, $orderby, $count and $skiptoken beside FetchXML change the query', async (t) => {
  const { get } = await queryRulesApi(t);
  assert.deepEqual(names(await get(`${rows(NAMED, ' count="3"')}&$top=1`)), ['w1']);
  assert.deepEqual(names(await get(`${rows(NAMED)}&$orderby=name desc`)), ['w3', 'w2', 'w1']);
  const counted = await get(`${rows('<attribute name="name"/>')}&$count=true`);
  assert.equal(counted.json['@odata.count'], 3);
  assert.deepEqual(Object.keys(counted.json).slice(0, 2), ['@odata.context', '@odata.count']);
  const cookie = '<cookie pagenumber="2" pagingcookie="" istracking="False" />';
  const second = await get(`${rows(NAMED)}&$skiptoken=${encodeURIComponent(cookie)}`);
  assert.deepEqual(second.json.value, []);
  assert.match(second.json['@odata.context'], /\$metadata#widgets$/);
});

// combo.apply-beside-fetch, combo.expand-collection-valued, combo.expand-single-valued, tracking.fetch-with-track-changes.
test('FetchXML takes only the stored-query options, a many-to-one $expand as a link, and no change tracking', async (t) => {
  const { get } = await queryRulesApi(t);
  assert.deepEqual(refusal(await get(`${rows(NAMED)}&$apply=aggregate($count as n)`)), [
    400,
    '0x80060888',
    'Only $select,$top,$orderby,$filter,$skiptoken,$expand,$count,api-version,partitionId,feedRangeId query options are supported when a SavedQuery, UserQuery, or FetchXml parameter is provided',
  ]);
  assert.deepEqual(refusal(await get(`${rows(NAMED)}&$expand=widget_parts($select=name)`)), [
    400,
    '0x80060888',
    'Only many-to-one relationship are supported while passing $expand with saved query,user query or fetchXml.',
  ]);
  const part = '<attribute name="name"/><attribute name="widgetid"/><order attribute="name"/>';
  const expanded = await get(`parts?${fetchXml(part, '', 'part')}&$expand=widgetid($select=name)`, ALL);
  assert.equal(expanded.status, 200);
  assert.equal(
    expanded.json['@_LinkEntityAliasPrefixwidgetid.OData.Community.Display.V1.CurrentEntityField'],
    'widgetid',
  );
  assert.deepEqual(
    expanded.json.value.map((row) => row['_LinkEntityAliasPrefixwidgetid.name']),
    ['w1', 'w1', 'w2'],
  );
  const tracked = await get(rows(NAMED), { Prefer: 'odata.track-changes' });
  assert.deepEqual(refusal(tracked), [
    501,
    '0x8006088a',
    'The "fetchXml" query parameter isn\'t supported when Change Tracking is enabled.',
  ]);
});

// valueof.alias-unknown-column.
test("a compared column the link's table lacks is named with that table", async (t) => {
  const { get } = await queryRulesApi(t, {
    configure: (s) => {
      s.mappings.maker.schemaComplete = false;
    },
  });
  const link = '<link-entity name="maker" from="makerid" to="makerid" alias="m"><attribute name="name"/></link-entity>';
  const filter = '<filter><condition attribute="name" operator="eq" valueof="m.zz_nothing"/></filter>';
  assert.deepEqual(refusal(await get(rows(`<attribute name="name"/>${link}${filter}`))), [
    400,
    '0x80040216',
    'zz_nothing not found from linkEntity maker!',
  ]);
});

// agg.extremes-annotated, agg.groupby-money-decimal-double.
test('a largest, smallest or grouped decimal or money value keeps the scale of its column', async (t) => {
  const { get } = await queryRulesApi(t, {
    configure: (s) => {
      s.tables.widget[0].price = 2.5;
    },
  });
  const extremes =
    '<attribute name="price" alias="mx" aggregate="max"/><attribute name="amount" alias="mn" aggregate="min"/>';
  const answer = await get(rows(extremes, ' aggregate="true"'));
  assert.match(answer.text, /"mx":2\.500000,/);
  assert.match(answer.text, /"mn":1\.5000000000\}/);
  const grouped =
    '<attribute name="widgetid" alias="n" aggregate="count"/><attribute name="amount" alias="a" groupby="true"/>';
  assert.match((await get(rows(grouped, ' aggregate="true"'))).text, /"a":2\.5000000000\}/);
});

// std.contact-customer-lookup, std.activity-party-link (an empty lookup to several tables), std.systemuser-team-intersect.
test('a lookup to several tables names the table holding its row, and an empty one is left out of the context', async (t) => {
  const { get } = await queryRulesApi(t, {
    configure: (s) => {
      s.mappings.widget.fields.holder = { dataverseType: 'customer', targets: ['maker', 'tag'] };
      s.tables.widget[0].holder = MAKER(2);
    },
  });
  const query = '<attribute name="name"/><attribute name="holder"/><order attribute="name" descending="true"/>';
  const answer = await get(rows(query), ALL);
  assert.match(answer.json['@odata.context'], /#widgets\(name,widgetid\)$/);
  const held = answer.json.value.at(-1);
  assert.equal(held['_holder_value@Microsoft.Dynamics.CRM.lookuplogicalname'], 'maker');
  assert.equal(held['_holder_value@OData.Community.Display.V1.FormattedValue'], 'Bolt');
  const users = await get(`systemusers?${fetchXml('<attribute name="fullname"/>', ' top="1"', 'systemuser')}`);
  const [user] = users.json.value;
  assert.equal(user.ownerid, user.systemuserid);
  assert.match(users.json['@odata.context'], /\(fullname,systemuserid,ownerid\)$/);
});
