// @test-kind observation: Dataverse Web API v9.2 FetchXML document, attribute and paging answers, recorded 2026-12-18 (run cov-fetchxml 1797628467956; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml, WIDGET } from './support/dataverse-query-rules.mjs';

const ALL = { Prefer: 'odata.include-annotations="*"' };
const raw = (xml) => `widgets?fetchXml=${encodeURIComponent(xml)}`;
const refusal = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
const names = (answer) => answer.json.value.map((row) => row.name);
const COOKIE = 'Microsoft.Dynamics.CRM.fetchxmlpagingcookie';
const rows = (body, attributes) => `widgets?${fetchXml(body, attributes)}`;

// xml.cdata-value, xml.duplicate-attribute, xml.undefined-entity, xml.namespace, param.lowercase.
test('a FetchXML document is read as XML: CDATA is text, a doubled attribute or an undefined entity is not XML', async (t) => {
  const { get } = await queryRulesApi(t);
  const cdata = '<filter><condition attribute="name" operator="in"><value><![CDATA[w2]]></value></condition></filter>';
  assert.deepEqual(
    names(await get(raw(`<fetch><entity name="widget"><attribute name="name"/>${cdata}</entity></fetch>`))),
    ['w2'],
  );
  const invalid = [400, '0x80040201', 'Invalid XML.'];
  assert.deepEqual(refusal(await get(raw('<fetch><entity name="widget" name="part"/></fetch>'))), invalid);
  const entity = '<filter><condition attribute="name" operator="eq" value="a&nbsp;b"/></filter>';
  assert.deepEqual(refusal(await get(raw(`<fetch><entity name="widget">${entity}</entity></fetch>`))), invalid);
  // A default namespace takes the entity element out of the platform's reach.
  assert.deepEqual(refusal(await get(raw('<fetch xmlns="urn:x"><entity name="widget"/></fetch>'))), [
    400,
    '0x80041102',
    'Entity Name was not specified in FetchXml String.',
  ]);
  // The option is named fetchXml exactly.
  const lower = await get(`widgets?fetchxml=${encodeURIComponent('<fetch><entity name="widget"/></fetch>')}`);
  assert.deepEqual(refusal(lower), [400, '0x80060888', 'The query parameter [REDACTED] is not supported']);
});

// schema.link-no-name, schema.attribute-no-name, schema.order-empty, schema.condition-outside-filter,
// schema.order-descending-invalid, schema.value-and-valueof, op.not-on.
test('the elements of an entity are named, ordered and placed as the platform reads them', async (t) => {
  const { get } = await queryRulesApi(t);
  const query = (body) => get(rows(`<attribute name="name"/>${body}`));
  const unnamed = [400, '0x8004111e', 'Attribute: name not found in XNode: '];
  assert.deepEqual(refusal(await query('<link-entity from="widgetid" to="widgetid" alias="p"/>')), unnamed);
  assert.deepEqual(refusal(await query('<attribute alias="x"/>')), unnamed);
  assert.deepEqual(refusal(await query('<order/>')), [
    400,
    '0x80041133',
    'An attribute is required for an order clause for a non-aggregate Query.',
  ]);
  assert.deepEqual(refusal(await query('<condition attribute="name" operator="eq" value="w1"/>')), [
    400,
    '0x8004111c',
    'Invalid Child Node, valid nodes are filter, order, link-entity, attribute, all-attributes, no-attrs. NodeName = condition NodeXml = <condition attribute="name" operator="eq" value="redacted" />',
  ]);
  assert.deepEqual(refusal(await query('<order attribute="name" descending="yes"/>')), [
    400,
    '0x80041119',
    "Invalid descending value specified. Valid values are 'true', 'false', '1', or '0'. Descending Value = yes NodeXml = ",
  ]);
  // The value wins over the compared column.
  const both = await query('<filter><condition attribute="qty" operator="eq" value="2" valueof="qty"/></filter>');
  assert.deepEqual(names(both), ['w2']);
  assert.deepEqual(
    refusal(await query('<filter><condition attribute="stamp" operator="not-on" value="2026-12-18"/></filter>')),
    [400, '0x80041120', 'Unknown Condition Operator: not-on'],
  );
});

// attr.top-5001, attr.top-negative, attr.top-text, attr.returntotal-with-top, attr.page-negative, attr.page-text,
// attr.aggregatelimit-zero, attr.aggregatelimit-over, bool.aggregate-one, bool.aggregate-upper, bool.returntotal-one.
test('the fetch attributes are read as numbers and flags in their ranges', async (t) => {
  const { get } = await queryRulesApi(t);
  const query = (attributes, body = '<attribute name="name"/>') => get(rows(body, attributes));
  const top = [400, '0x80040203', 'Expected value between 0 and 5000 inclusive.'];
  assert.deepEqual(refusal(await query(' top="5001"')), top);
  assert.deepEqual(refusal(await query(' top="-1"')), top);
  // A top that is no number fails the read itself.
  assert.deepEqual(refusal(await query(' top="x"')), [500, '0x0', 'Input string was not in a correct format.']);
  assert.deepEqual(refusal(await query(' top="2" returntotalrecordcount="true"')), [
    400,
    '0x80040203',
    "The top attribute can't be specified with paging attribute returntotalrecordcount",
  ]);
  assert.deepEqual(refusal(await query(' count="2" page="-1"')), [
    400,
    '0x80040203',
    'Value for this parameter must be equal or greater than zero.',
  ]);
  assert.deepEqual(refusal(await query(' count="2" page="x"')), [
    400,
    '0x80040203',
    "Parameter with name x is not a valid SQL parameter as it does not begin with '@'",
  ]);
  const count = '<attribute name="widgetid" aggregate="count" alias="n"/>';
  const limit = [400, '0x80040203', 'Expected value between 1 and 50000 inclusive.'];
  assert.deepEqual(refusal(await query(' aggregate="true" aggregatelimit="0"', count)), limit);
  assert.deepEqual(refusal(await query(' aggregate="true" aggregatelimit="50001"', count)), limit);
  // Only the text true makes an aggregate.
  const notAggregate = [
    400,
    '0x8004111a',
    'An aggregate operation was not initially specified and an aggregate operator was encountered.',
  ];
  assert.deepEqual(refusal(await query(' aggregate="1"', count)), notAggregate);
  assert.deepEqual(refusal(await query(' aggregate="True"', count)), notAggregate);
  assert.deepEqual((await query(' aggregate="true"', count)).json.value, [{ n: 3 }]);
  // returntotalrecordcount="1" counts.
  assert.equal((await query(' count="2" returntotalrecordcount="1"')).json['@odata.count'], 3);
});

// cookie.wrapped-from-annotation, cookie.without-page, cookie.other-table, annot.totalcount-filter, batch.paging-cookie.
test('a paging cookie is the cookie itself, ending with the table key; an include list can leave it out', async (t) => {
  const { get } = await queryRulesApi(t);
  const ordered = '<attribute name="name"/><order attribute="name"/>';
  const first = await get(rows(ordered, ' count="1"'), ALL);
  const annotation = first.json[`@${COOKIE}`];
  assert.match(annotation, /^<cookie pagenumber="2" pagingcookie="%253ccookie/);
  // The annotation's wrapper has no columns of its own.
  const attribute = (cookie) => cookie.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
  const wrapped = await get(rows(ordered, ` count="1" page="2" paging-cookie="${attribute(annotation)}"`), ALL);
  assert.deepEqual(refusal(wrapped), [
    400,
    '0x80041129',
    'Paging Cookie And Query Do Not Match. The counts are not equal.',
  ]);
  assert.equal(
    wrapped.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionMessageName'],
    'QueryBuilderPagingOrderBy',
  );
  const inner = decodeURIComponent(decodeURIComponent(/pagingcookie="([^"]*)"/.exec(annotation)[1]));
  assert.deepEqual(names(await get(rows(ordered, ` count="1" page="2" paging-cookie="${attribute(inner)}"`))), ['w2']);
  // The key column of another table is looked up on this one.
  const other = inner.replaceAll('widgetid', 'partid');
  assert.deepEqual(refusal(await get(rows(ordered, ` count="1" page="2" paging-cookie="${attribute(other)}"`))), [
    400,
    '0x80041103',
    "'widget' entity doesn't contain attribute with Name = 'partid' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).",
  ]);
  const filtered = await get(rows(ordered, ' count="1" returntotalrecordcount="true"'), {
    Prefer: 'odata.include-annotations="OData.Community.Display.V1.FormattedValue"',
  });
  assert.equal(filtered.json['@odata.count'], 3);
  assert.equal(Object.hasOwn(filtered.json, `@${COOKIE}`), false);
});

// agg.order-alias-unknown, agg.with-paging, agg.dategrouping-on-text, agg.useraworderby-choice-group,
// agg.groupby-multichoice, order.multichoice, agg.minmax-date-on-link.
test('an aggregate orders by its aliases, pages with its group columns and groups text as text', async (t) => {
  const { get } = await queryRulesApi(t, {
    configure(s) {
      s.mappings.widget.fields.colors = {
        dataverseType: 'multiselectpicklist',
        options: [
          { value: 1, label: 'Red' },
          { value: 2, label: 'Green' },
        ],
      };
    },
  });
  const count = '<attribute name="widgetid" aggregate="count" alias="n"/>';
  const aggregate = (body, attributes = '') => get(rows(`${body}${count}`, ` aggregate="true"${attributes}`));
  assert.deepEqual(refusal(await aggregate('<attribute name="kind" groupby="true" alias="g"/><order alias="zz"/>')), [
    400,
    '0x8004110a',
    "'zz' alias specified in order does not exist.",
  ]);
  const paged = await aggregate(
    '<attribute name="kind" groupby="true" alias="g"/><order alias="g"/>',
    ' count="1" page="1"',
  );
  const cookie = paged.json[`@${COOKIE}`];
  assert.equal(
    decodeURIComponent(decodeURIComponent(/pagingcookie="([^"]*)"/.exec(cookie)[1])),
    '<cookie page="1"><kindname lastnull="1" firstnull="1" /></cookie>',
  );
  const text = await aggregate('<attribute name="name" groupby="true" dategrouping="month" alias="d"/>');
  assert.deepEqual(
    text.json.value.map((row) => row.d),
    ['w1', 'w2', 'w3'],
  );
  // An authored order of a choice group reads its labels even with useraworderby.
  const raw = await aggregate(
    '<attribute name="kind" groupby="true" alias="g"/><order alias="g"/>',
    ' useraworderby="true"',
  );
  assert.deepEqual(
    raw.json.value.map((row) => row.g),
    [2, 1],
  );
  assert.deepEqual(refusal(await aggregate('<attribute name="colors" groupby="true" alias="g"/>')), [
    400,
    '0x80050224',
    'groupby cannot be specified for attribute type MultiSelectPickList. NodeXml: <attribute name="colors" groupby="true" alias="g" />',
  ]);
  assert.deepEqual(refusal(await get(rows('<attribute name="name"/><order attribute="colors"/>'))), [
    400,
    '0x80050224',
    'GroupBy or OrderBy Query is not supported for MultiSelectPickList Attribute Type.',
  ]);
  // Aggregate rows of another table have no key: the serializer finds rows of another type.
  const other = `widgets?fetchXml=${encodeURIComponent(`<fetch aggregate="true"><entity name="part">${count.replace('widgetid', 'partid')}</entity></fetch>`)}`;
  assert.deepEqual(refusal(await get(other)), [
    400,
    '0x80060888',
    "A resource of type 'Microsoft.Dynamics.CRM.part' was found in a resource set that otherwise has entries of type 'Microsoft.Dynamics.CRM.widget'. In OData, all entries in a resource set must have a common base type.",
  ]);
});

// link.sixteen, root.intersect-entity, link.crossapply-annotated.
test('links report their counts, intersect rows carry no version and a cross-applied lookup has no table', async (t) => {
  const { get } = await queryRulesApi(t, {
    configure(s) {
      s.mappings.widget_tag.intersect = true;
      // A cross-applied column goes by its schema name.
      s.mappings.widget.fields.makerid.schemaName = 'MakerId';
    },
  });
  const link = (n) => `<link-entity name="part" from="widgetid" to="widgetid" alias="p${n}" link-type="outer"/>`;
  const sixteen = Array.from({ length: 16 }, (_, n) => link(n)).join('');
  assert.deepEqual(refusal(await get(rows(`<attribute name="name"/>${sixteen}`))), [
    400,
    '0x8004430d',
    'Number of link entity: 16 exceed limit 15. isReport=False.',
  ]);
  const intersect = `widget_tags?fetchXml=${encodeURIComponent('<fetch><entity name="widget_tag"><attribute name="widgetid"/></entity></fetch>')}`;
  const [row] = (await get(intersect)).json.value;
  assert.equal(Object.hasOwn(row, '@odata.etag'), false);
  const applied = await get(
    `parts?fetchXml=${encodeURIComponent('<fetch><entity name="part"><attribute name="name"/><order attribute="name"/><link-entity name="widget" from="widgetid" to="widgetid" alias="w" link-type="matchfirstrowusingcrossapply"><attribute name="makerid"/></link-entity></entity></fetch>')}`,
    ALL,
  );
  const [first] = applied.json.value;
  const lookup = Object.keys(first).filter((key) => /makerid/i.test(key));
  const key = lookup.find((name) => !name.includes('@'));
  assert.deepEqual(
    lookup.map((name) => [name.slice(key.length), first[name]]),
    [
      ['@OData.Community.Display.V1.AttributeName', 'makerid'],
      ['@Microsoft.Dynamics.CRM.lookuplogicalname', null],
      ['', first[key]],
    ],
  );
  assert.equal(first[key], (await get(`widgets(${WIDGET(1)})?$select=_makerid_value`)).json._makerid_value);
});

// hier.businessunit-eq-or-under, hier.businessunit-under, hier.businessunit-not-under, hier.rowaggregate-countchildren.
test('business units form a hierarchy: the hierarchy operators and the child count read it', async (t) => {
  const { get } = await queryRulesApi(t);
  const unit = (await get('WhoAmI')).json.BusinessUnitId;
  const units = (condition, attribute = '') =>
    get(
      `businessunits?fetchXml=${encodeURIComponent(`<fetch><entity name="businessunit"><attribute name="name"/>${attribute}<filter><condition attribute="businessunitid" operator="${condition}" value="${unit}"/></filter></entity></fetch>`)}`,
    );
  const ids = async (condition) => (await units(condition)).json.value.map((row) => row.businessunitid);
  assert.deepEqual(await ids('eq-or-under'), [unit]);
  assert.deepEqual(await ids('under'), []);
  assert.deepEqual(await ids('eq-or-above'), [unit]);
  assert.deepEqual(await ids('not-under'), [unit]);
  const counted = await units('eq', '<attribute name="businessunitid" rowaggregate="CountChildren" alias="kids"/>');
  assert.deepEqual(
    counted.json.value.map((row) => row.kids),
    [0],
  );
});
