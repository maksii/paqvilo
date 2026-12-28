// @test-kind observation: FetchXML paging cookies and Prefer odata.maxpagesize echoes of the direct Dataverse Web API, checked against the recorded live answers of 2026-12-17 (q17 p.fetch.*, open7 place.*, open44 page.*, open45, hosted session F1; cited per test), on an invented schema
// Regressions for the paging rules of the direct Web API: a FetchXML page after a paging cookie continues after the
// cookie's row (seek), not at the page offset, also descending, after a null order value, for a distinct query and for a
// join; and a read of one row through a single-valued navigation echoes the preferred page size.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml, WIDGET, PART } from './support/dataverse-query-rules.mjs';

// The widgets: w1 (qty 1, size 1), w2 (qty 2, size 3), w3 (qty null, size 3). Parts p1 and p2 below w1, p3 below w2.
const PAGING_COOKIE = '@Microsoft.Dynamics.CRM.fetchxmlpagingcookie';
const escape = (text) => text.replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const key = (column, id) => `<${column} last="{${id}}" first="{${id}}" />`;
const cookie = (page, ...columns) => `<cookie page="${page}">${columns.join('')}</cookie>`;
const paged = (page, text, extra = '') =>
  ` count="1" page="${page}"${extra}${text ? ` paging-cookie="${escape(text)}"` : ''}`;
const names = (res) => res.json.value.map((row) => row.name);
const innerCookie = (res) =>
  decodeURIComponent(decodeURIComponent(/pagingcookie="([^"]*)"/.exec(res.json[PAGING_COOKIE])[1]));

// Live q17 p.fetch.* (a cookie that matches the query's orders resumes after its row).
test('a descending page after a cookie continues after the cookie row, not at the page offset', async (t) => {
  const { get } = await queryRulesApi(t);
  const order = '<attribute name="name"/><order attribute="qty" descending="true"/>';
  // Descending: w2 (2), w1 (1), w3 (null). By offset page 2 is w1; the cookie names w1, so the page is w3.
  assert.deepEqual(names(await get(`widgets?${fetchXml(order, paged(2))}`)), ['w1']);
  const res = await get(
    `widgets?${fetchXml(order, paged(2, cookie(1, '<qty last="1" first="1" />', key('widgetid', WIDGET(1)))))}`,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(names(res), ['w3']);
  assert.equal(Object.hasOwn(res.json, PAGING_COOKIE), false, 'the last page has no further cookie');
});

// Live q17 p.fetch.6: the Web API writes a null bound as lastnull/firstnull, and reads it back as the null it names.
test('a cookie whose order value is null (lastnull) resumes after the null row', async (t) => {
  const { get } = await queryRulesApi(t);
  const order = '<attribute name="name"/><order attribute="qty"/>';
  // Ascending, nulls first: w3 (null), w1 (1), w2 (2).
  const first = await get(`widgets?${fetchXml(order, paged(1))}`);
  assert.deepEqual(names(first), ['w3']);
  assert.match(innerCookie(first), /^<cookie page="1"><qty lastnull="1" firstnull="1" \/><widgetid last="\{/);
  // Page 3 by offset would be w2; a page-2 cookie that names the null row w3 resumes with w1.
  const resumed = await get(
    `widgets?${fetchXml(order, paged(3, cookie(2, '<qty lastnull="1" firstnull="1" />', key('widgetid', WIDGET(3)))))}`,
  );
  assert.deepEqual(names(resumed), ['w1']);
  assert.match(innerCookie(resumed), /^<cookie page="3"><qty last="1" first="1" \/>/);
});

// Hosted session F1 (DATA-02b): a distinct query that projects the key ends its cookie with it and resumes by it.
test('a distinct query that reads the key pages by its cookie', async (t) => {
  const { get } = await queryRulesApi(t);
  const byName = '<attribute name="name"/><attribute name="widgetid"/><order attribute="name"/>';
  const first = await get(`widgets?${fetchXml(byName, paged(1, '', ' distinct="true"'))}`);
  assert.deepEqual(names(first), ['w1']);
  assert.equal(innerCookie(first), cookie(1, '<name last="w1" first="w1" />', key('widgetid', WIDGET(1))));
  // A cookie after w2 skips the offset row w2 and answers w3.
  const after = cookie(1, '<name last="w2" first="w2" />', key('widgetid', WIDGET(2)));
  assert.deepEqual(names(await get(`widgets?${fetchXml(byName, paged(2, after, ' distinct="true"'))}`)), ['w3']);
  // Descending by size with equal sizes: w2 (3), w3 (3), w1 (1). After w3 comes w1, where page 2 by offset is w3.
  const bySize = '<attribute name="size"/><attribute name="widgetid"/><order attribute="size" descending="true"/>';
  const sized = await get(
    `widgets?${fetchXml(bySize, paged(2, cookie(1, '<size last="3" first="3" />', key('widgetid', WIDGET(3))), ' distinct="true"'))}`,
  );
  assert.deepEqual(
    sized.json.value.map((row) => [row.size, row.widgetid]),
    [[1, WIDGET(1)]],
  );
});

// Live q17 p.fetch.17, .215, r.1.113: a page the platform cannot resume by cookie answers an empty one naming page 2.
test('a distinct query without the key answers an empty paging cookie', async (t) => {
  const { get } = await queryRulesApi(t);
  const res = await get(
    `widgets?${fetchXml('<attribute name="name"/><order attribute="name"/>', paged(1, '', ' distinct="true"'))}`,
  );
  assert.deepEqual(names(res), ['w1']);
  assert.equal(res.json[PAGING_COOKIE], '<cookie pagenumber="2" pagingcookie="" istracking="False" />');
});

// Live q17 p.fetch.223: rows a join repeats for one key are skipped when a cookie names that key.
test('a joined page after a cookie skips the rest of the rows of the cookie key', async (t) => {
  const { get } = await queryRulesApi(t);
  const body =
    '<attribute name="name"/><link-entity name="part" from="widgetid" to="widgetid" alias="p"><attribute name="name"/></link-entity><order attribute="name"/>';
  const first = await get(`widgets?${fetchXml(body, paged(1))}`);
  assert.deepEqual(
    first.json.value.map((row) => [row.name, row['p.name']]),
    [['w1', 'p1']],
  );
  // By offset page 2 is w1 with p2; the cookie of page 1 names w1, so the page goes on with w2.
  const second = await get(`widgets?${fetchXml(body, paged(2, innerCookie(first)))}`);
  assert.deepEqual(
    second.json.value.map((row) => [row.name, row['p.name']]),
    [['w2', 'p3']],
  );
});

// Live open7 place.* (a read of one row echoes the page size although it pages nothing), open44 page.* (unless the $top
// asks for no more than a page).
test('a read through a single-valued navigation echoes the preferred page size', async (t) => {
  const { get } = await queryRulesApi(t);
  const echo = async (path, size = 2) => {
    const res = await get(path, { prefer: `odata.maxpagesize=${size}` });
    return [res.status, res.headers.get('preference-applied')];
  };
  const lookup = `parts(${PART(1)})/widgetid`;
  assert.deepEqual(await echo(`${lookup}?$select=name`), [200, 'odata.maxpagesize=2']);
  assert.deepEqual(await echo(`${lookup}/$ref`), [200, 'odata.maxpagesize=2']);
  // An empty lookup answers 204 and echoes it all the same.
  assert.deepEqual(await echo(`widgets(${WIDGET(1)})/makerid?$select=name&$filter=name eq 'none'`), [
    204,
    'odata.maxpagesize=2',
  ]);
  // A $top beyond the page size keeps the echo, one within it drops it.
  assert.deepEqual(await echo(`${lookup}?$select=name&$top=3`), [200, 'odata.maxpagesize=2']);
  assert.deepEqual(await echo(`${lookup}?$select=name&$top=1`), [200, null]);
  // A size over the cap is echoed as the cap.
  assert.deepEqual(await echo(`${lookup}?$select=name`, 9000), [200, 'odata.maxpagesize=5000']);
});
