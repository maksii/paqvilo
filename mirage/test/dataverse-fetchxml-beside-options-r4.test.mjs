// @test-kind observation: Dataverse Web API v9.2 FetchXML paging cookies and query options beside fetchXml, recorded 2026-12-19 (runs cov4-fetchxml 1797645171821 and cov4b-fetchxml 1797646748005; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml } from './support/dataverse-query-rules.mjs';

const ALL = { Prefer: 'odata.include-annotations="*"' };
const COOKIE = '@Microsoft.Dynamics.CRM.fetchxmlpagingcookie';
const MORE = '@Microsoft.Dynamics.CRM.morerecords';
const rows = (body, attributes) => `widgets?${fetchXml(body, attributes)}`;
const refusal = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
// The annotation wraps the cookie, encoded twice.
const innerCookie = (body) =>
  decodeURIComponent(decodeURIComponent(/pagingcookie="([^"]*)"/.exec(body[COOKIE] ?? '')?.[1] ?? ''));

function withTypedColumns(s) {
  Object.assign(s.mappings.widget.fields, {
    shipped: { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly' },
    active: {
      dataverseType: 'boolean',
      options: [
        { value: 0, label: 'No' },
        { value: 1, label: 'Yes' },
      ],
    },
  });
  const values = [
    ['2026-01-01T08:15:30Z', '2026-03-01', false],
    ['2026-01-02T08:15:30Z', '2026-03-02', false],
    ['2026-01-03T08:15:30Z', '2026-03-03', true],
  ];
  for (const [index, row] of s.tables.widget.entries())
    Object.assign(row, { stamp: values[index][0], shipped: values[index][1], active: values[index][2] });
}

// cookie.datetime-order.page1, cookie.dateonly-order.page1, cookie.boolean-order.page1.
test('a page cookie writes a date and time with its offset, a date at midnight and a yes/no column by its label', async (t) => {
  const { get } = await queryRulesApi(t, { configure: withTypedColumns });
  const page = (column) =>
    get(rows(`<attribute name="name"/><order attribute="${column}"/>`, ' count="1" page="1"'), ALL);
  assert.match(
    innerCookie((await page('stamp')).json),
    /<stamp last="2026-01-01T08:15:30\+00:00" first="2026-01-01T08:15:30\+00:00" \/>/,
  );
  assert.match(
    innerCookie((await page('shipped')).json),
    /<shipped last="2026-03-01T00:00:00" first="2026-03-01T00:00:00" \/>/,
  );
  assert.match(innerCookie((await page('active')).json), /<activename last="No" first="No" \/>/);
});

// prefer.maxpagesize-with-annotations, .count-above, .named; combo.top-with-paging-annotations.
test('a page odata.maxpagesize sizes carries the paging annotations its include list names, and $top answers without them', async (t) => {
  const { get } = await queryRulesApi(t);
  const query = rows('<attribute name="name"/><order attribute="name"/>');
  const sized = (prefer) => get(query, { Prefer: `${prefer}odata.maxpagesize=2` });
  const all = await sized('odata.include-annotations="*",');
  assert.equal(all.json.value.length, 2);
  assert.match(innerCookie(all.json), /^<cookie page="1"><name last="w2" first="w1" \/>/);
  assert.equal(all.json[MORE], true);
  const keys = Object.keys(all.json);
  assert.ok(keys.indexOf(COOKIE) < keys.indexOf(MORE), keys.join(','));
  const named = await sized(
    'odata.include-annotations="Microsoft.Dynamics.CRM.fetchxmlpagingcookie,Microsoft.Dynamics.CRM.morerecords",',
  );
  assert.ok(named.json[COOKIE]);
  assert.equal(named.json[MORE], true);
  const plain = await sized('');
  assert.equal(Object.hasOwn(plain.json, COOKIE) || Object.hasOwn(plain.json, MORE), false);
  const above = await get(rows('<attribute name="name"/><order attribute="name"/>', ' count="3" page="1"'), {
    Prefer: 'odata.include-annotations="*",odata.maxpagesize=2',
  });
  assert.equal(above.json.value.length, 2);
  assert.equal(above.json[MORE], true);
  const topped = await get(`${rows('<attribute name="name"/><order attribute="name"/>', ' count="2"')}&$top=1`, ALL);
  assert.equal(topped.json.value.length, 1);
  assert.equal(Object.hasOwn(topped.json, COOKIE) || Object.hasOwn(topped.json, MORE), false);
});

// combo.count-beside-top, combo.count-beside-top.aggregate.
test('$count beside a top is refused by the query, and beside an aggregate counts its rows', async (t) => {
  const { get } = await queryRulesApi(t);
  const topped = await get(`${rows('<attribute name="name"/>', ' top="2"')}&$count=true`, ALL);
  assert.deepEqual(refusal(topped), [
    400,
    '0x80040203',
    "The top attribute can't be specified with paging attribute returntotalrecordcount",
  ]);
  assert.equal(topped.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionMessageName'], 'InvalidArgument');
  const counted = await get(
    `${rows('<attribute name="widgetid" aggregate="count" alias="n"/>', ' aggregate="true"')}&$count=true`,
    ALL,
  );
  assert.equal(counted.status, 200, counted.text);
  assert.equal(counted.json['@odata.count'], 1);
  assert.equal(counted.json['@Microsoft.Dynamics.CRM.totalrecordcount'], 1);
});

// combo.expand-filter-function.
test("an expanded navigation's startswith filter filters the join", async (t) => {
  const { get } = await queryRulesApi(t);
  const query = `parts?${fetchXml('<attribute name="name"/><order attribute="name"/>', '', 'part')}`;
  const answer = await get(`${query}&$expand=widgetid($select=name;$filter=startswith(name,'w2'))`, ALL);
  assert.equal(answer.status, 200, answer.text);
  assert.equal(
    answer.json['@_LinkEntityAliasPrefixwidgetid.OData.Community.Display.V1.CurrentEntityField'],
    'widgetid',
  );
  assert.deepEqual(
    answer.json.value.map((row) => row['_LinkEntityAliasPrefixwidgetid.name'] ?? null),
    [null, null, 'w2'],
  );
});

// cookie.money-decimal-order.money.page1.
test('a money column brings its currency right after it in the context', async (t) => {
  const { get } = await queryRulesApi(t, {
    configure: (s) => {
      for (const row of s.tables.widget) row.price = 1;
    },
  });
  const answer = await get(rows('<attribute name="name"/><attribute name="price"/><order attribute="price"/>'), ALL);
  assert.equal(answer.status, 200, answer.text);
  assert.ok(answer.json.value[0]._transactioncurrencyid_value);
  assert.match(
    answer.json['@odata.context'],
    /#widgets\(name,price,_transactioncurrencyid_value,transactioncurrencyid,widgetid,transactioncurrencyid\(\)\)$/,
  );
});

// cov4b-fetchxml cookie.null-boundary-scalar.page2-service-row-a, page2-alt-empty-row-a.
test('a null cookie bound reads as lastnull, and last="" of a number column is a null argument', async (t) => {
  const { get } = await queryRulesApi(t);
  const query = (cookie) =>
    get(
      rows(
        '<attribute name="name"/><order attribute="qty"/>',
        ` count="1" page="2" paging-cookie="${cookie.replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}"`,
      ),
      ALL,
    );
  const id = '{40000000-0000-4000-8000-000000000003}';
  const service = await query(
    `<cookie page="1"><qty lastnull="1" firstnull="1" /><widgetid last="${id}" first="${id}" /></cookie>`,
  );
  assert.equal(service.status, 200, service.text);
  const empty = await query(
    `<cookie page="1"><qty last="" first="" /><widgetid last="${id}" first="${id}" /></cookie>`,
  );
  assert.deepEqual(refusal(empty), [
    400,
    '0x80040203',
    "Condition for attribute 'widget.qty': expected argument(s) of type 'System.Int32' but received 'System.DBNull'.",
  ]);
  assert.equal(empty.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionMessageName'], 'InvalidArgument');
});
