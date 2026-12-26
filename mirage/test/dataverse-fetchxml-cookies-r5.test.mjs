// @test-kind observation: Dataverse Web API v9.2 FetchXML cookie resumption, navigations and aggregates over links, recorded 2026-12-19 (run cov5-fetchxml 1797648346090; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml, WIDGET } from './support/dataverse-query-rules.mjs';

const ALL = { Prefer: 'odata.include-annotations="*"' };
const COOKIE = '@Microsoft.Dynamics.CRM.fetchxmlpagingcookie';
const MORE = '@Microsoft.Dynamics.CRM.morerecords';
const refusal = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
const names = (answer) => answer.json.value.map((row) => row.name);
const escaped = (text) =>
  text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const paged = (body, page, cookie, entity = 'widget') =>
  `${entity}s?${fetchXml(body, ` count="1" page="${page}"${cookie ? ` paging-cookie="${escaped(cookie)}"` : ''}`, entity)}`;
const innerCookie = (body) =>
  decodeURIComponent(decodeURIComponent(/pagingcookie="([^"]*)"/.exec(body[COOKIE] ?? '')?.[1] ?? ''));
const key = (n) => `{${WIDGET(n).toUpperCase()}}`;

// cookie.choice-order-service-cookie.cursor-deleted-page3, cookie.custom-lookup-order-service-cookie.cursor-deleted-page4.
test('a choice order resumes after its label, also when the cursor row is gone', async (t) => {
  const { get, request } = await queryRulesApi(t);
  const query = '<attribute name="name"/><attribute name="kind"/><order attribute="kind"/><order attribute="name"/>';
  // Brass (w2) sorts before Zinc (w1, w3).
  const first = await get(paged(query, 1), ALL);
  assert.deepEqual(names(first), ['w2']);
  const cookie = innerCookie(first.json);
  assert.match(cookie, /<kindname last="Brass" first="Brass" \/>/);
  assert.equal((await request('DELETE', `widgets(${WIDGET(2)})`)).status, 204);
  const next = await get(paged(query, 2, cookie), ALL);
  assert.deepEqual(names(next), ['w1']);
  assert.equal(next.json[MORE], true);
});

// agg.link-groupby-choice-and-dategrouping.no-count-order-month.
test("an aggregate's order names an alias of its own entity, not a link's", async (t) => {
  const { get } = await queryRulesApi(t);
  const link =
    '<link-entity name="widget" from="widgetid" to="widgetid" alias="w"><attribute name="kind" groupby="true" alias="k"/></link-entity>';
  const answer = await get(`parts?${fetchXml(`${link}<order alias="k"/>`, ' aggregate="true"', 'part')}`, ALL);
  assert.deepEqual(refusal(answer), [400, '0x8004110a', "'k' alias specified in order does not exist."]);
});

// nav.fetch-on-existing-navigation, .other-table.
test('fetchXml on a navigation reads the parent row’s related rows, of the navigation’s table only', async (t) => {
  const { get } = await queryRulesApi(t);
  const scoped = await get(
    `widgets(${WIDGET(1)})/widget_parts?${fetchXml('<attribute name="name"/><order attribute="name"/>', '', 'part')}`,
    ALL,
  );
  assert.equal(scoped.status, 200, scoped.text);
  assert.deepEqual(names(scoped), ['p1', 'p2']);
  const other = await get(`widgets(${WIDGET(1)})/widget_parts?${fetchXml('<attribute name="name"/>')}`, ALL);
  assert.deepEqual(refusal(other), [
    400,
    '0x80041128',
    'Entity Name specified in FetchXml does not match the entity name in the EntityExpression platformNameFromFetchXml: widget platformName: part fetchxml: <fetch distinct="false" useraworderby="false" no-lock="false" mapping="logical"><entity name="widget"><attribute name="name" /></entity></fetch>',
  ]);
  assert.equal(
    other.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionMessageName'],
    'QueryBuilderEntitiesDontMatch',
  );
  // Raised in the Retrieve of the parent row: the step of a missing widget column.
  const retrieve = await get(`widgets(${WIDGET(9)})`, ALL);
  assert.equal(
    other.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiStepKey'],
    retrieve.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiStepKey'],
  );
});

// cookie.empty-bound-other-types.double, .datetime, .text, .boolean-label.
test('an empty cookie bound fails a number or date, and is an empty text for text and labels', async (t) => {
  const { get } = await queryRulesApi(t, {
    configure: (s) => {
      s.mappings.widget.fields.active = {
        dataverseType: 'boolean',
        options: [
          { value: 0, label: 'No' },
          { value: 1, label: 'Yes' },
        ],
      };
      s.mappings.widget.fields.ratio = { dataverseType: 'double' };
      for (const row of s.tables.widget) Object.assign(row, { note: null, active: false });
    },
  });
  const empty = (column, entry) =>
    get(
      paged(
        `<attribute name="name"/><order attribute="${column}"/>`,
        2,
        `<cookie page="1"><${entry} last="" first="" /><widgetid last="${key(1)}" first="${key(1)}" /></cookie>`,
      ),
      ALL,
    );
  assert.deepEqual(refusal(await empty('ratio', 'ratio')), [
    400,
    '0x80040203',
    "Condition for attribute 'widget.ratio': The value of type System.DBNull could not be parsed",
  ]);
  assert.deepEqual(refusal(await empty('stamp', 'stamp')), [
    400,
    '0x80040203',
    "Condition for attribute 'widget.stamp': date-time values are expected to be passed as strings or DateTime.",
  ]);
  // Every note is null: none comes after an empty text.
  assert.deepEqual(names(await empty('note', 'note')), []);
  // Every label comes after an empty text: the page starts at the first row again.
  const labelled = await empty('active', 'activename');
  assert.deepEqual(names(labelled), ['w1']);
  assert.equal(labelled.json[MORE], true);
});

// cookie.timezone-independent-order.page1.
test('a time-zone-independent cookie bound has no offset', async (t) => {
  const { get } = await queryRulesApi(t, {
    configure: (s) => {
      s.mappings.widget.fields.local = { dataverseType: 'datetime', dateTimeBehavior: 'TimeZoneIndependent' };
      for (const [index, row] of s.tables.widget.entries()) row.local = `2026-01-0${index + 1}T08:15:30Z`;
    },
  });
  const page = await get(paged('<attribute name="name"/><order attribute="local"/>', 1), ALL);
  assert.match(innerCookie(page.json), /<local last="2026-01-01T08:15:30" first="2026-01-01T08:15:30" \/>/);
});

// combo.expand-filter-other-forms, .endswith, .or.
test("an expanded navigation's filter takes endswith, contains and or", async (t) => {
  const { get } = await queryRulesApi(t);
  const query = `parts?${fetchXml('<attribute name="name"/><order attribute="name"/>', '', 'part')}`;
  const joined = async (filter) =>
    (await get(`${query}&$expand=widgetid($select=name;$filter=${filter})`, ALL)).json.value.map(
      (row) => row['_LinkEntityAliasPrefixwidgetid.name'] ?? null,
    );
  assert.deepEqual(await joined("endswith(name,'2')"), [null, null, 'w2']);
  assert.deepEqual(await joined("contains(name,'1')"), ['w1', 'w1', null]);
  assert.deepEqual(await joined('qty eq 2 or qty eq 1'), ['w1', 'w1', 'w2']);
});
