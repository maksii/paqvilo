// @test-kind observation: OData reads of the direct Dataverse Web API over loopback HTTP, checked against the live answers recorded on 2026-12-19 (dec18 run cov3-odata-query/1797638074346, steps cited per test); invented schema, not replay cases
// Keys that are no GUID, page numbers 0 and 1 and empty paging cookies, and stored queries on navigations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, PART, fault, keyRulesApi } from './support/dataverse-key-rules.mjs';

const SYNTAX = [400, '0x80060888', 'Bad Request - Error in query syntax.'];
const stop = (key, position) => [400, '0x80060888', `')' or ',' expected at position ${position} in '(${key})'.`];

test('a key that is no GUID is refused where its reader stops, or whole as a value of another type', async (t) => {
  const { send } = await keyRulesApi(t);
  const read = async (key) => fault(await send('GET', `widgets(${key})?$select=name`));
  // key.malformedGuid, key.malformedGuid.overlong: the digits before the first hyphen are a number.
  for (const key of ['00000000-0000-0000-0000-0000000000a', '00000000-0000-0000-0000-0000000000a1x'])
    assert.deepEqual(await read(key), stop(key, 9), key);
  // key.numericAndCompactKey.compact: the name after the digits.
  const compact = '0000000000000000000000000000000000a1';
  assert.deepEqual(await read(compact), stop(compact, 35));
  // key.numericAndCompactKey, .literal, key.malformedGuid.quoted: one value of another type than the id.
  for (const key of ['12345', 'true', "'00000000-0000-0000-0000-0000000000a1'"])
    assert.deepEqual(await read(key), SYNTAX, key);
  // A unary not and minus come before a value: the hyphen after the name stops the reader.
  assert.deepEqual(await read('not-a-guid'), stop('not-a-guid', 6));
  assert.equal((await send('GET', `widgets(${WIDGET(1)})?$select=name`)).status, 200);
});

const configure = (s) => s.tables.widget.push({ widgetid: WIDGET(3), name: 'w3', code: 'c-3', note: null, qty: 3 });
const PAGE = { headers: { prefer: 'odata.maxpagesize=1' } };
const PATH = 'widgets?$select=name&$orderby=name&$skiptoken=';
const names = (answer) => answer.json.value.map((row) => row.name);
const nextToken = (answer) => new URL(answer.json['@odata.nextLink']).searchParams.get('$skiptoken');
const cookieOf = (token) => /^<cookie pagenumber="(\d+)" pagingcookie="([^"]*)"/.exec(token);

test('a paging cookie of page 0 is refused, and page 1 reads from the start or after the row its cookie names', async (t) => {
  const { send } = await keyRulesApi(t, { configure });
  const first = await send('GET', 'widgets?$select=name&$orderby=name', PAGE);
  const [, , inner] = cookieOf(nextToken(first));
  const token = (page) =>
    encodeURIComponent(`<cookie pagenumber="${page}" pagingcookie="${inner}" istracking="False" />`);
  // paging.skiptokenPageOne.pageZero
  assert.deepEqual(fault(await send('GET', PATH + token(0), PAGE)), [
    400,
    '0x80040203',
    'A non valid page number was received: 0',
  ]);
  // paging.skiptokenPageOne: the cookie of the first page resumes after its row, and the next page is page 2.
  const resumed = await send('GET', PATH + token(1), PAGE);
  assert.equal(resumed.status, 200);
  assert.deepEqual(names(resumed), ['w2']);
  assert.equal(cookieOf(nextToken(resumed))[1], '2');
  // paging.skiptokenPageOne.pageOnly
  const start = await send('GET', PATH + encodeURIComponent('<cookie pagenumber="1" istracking="False" />'), PAGE);
  assert.deepEqual(names(start), ['w1']);
  assert.equal(cookieOf(nextToken(start))[1], '2');
});

test('an empty paging cookie reads the page it names', async (t) => {
  const { send } = await keyRulesApi(t, { configure });
  // paging.emptyPagingCookieOnCollection
  const second = await send(
    'GET',
    PATH + encodeURIComponent('<cookie pagenumber="2" pagingcookie="" istracking="False" />'),
    PAGE,
  );
  assert.equal(second.status, 200);
  assert.deepEqual(names(second), ['w2']);
  assert.equal(cookieOf(nextToken(second))[1], '3');
});

// @test-kind observation: live run open22/1797484791767 step row.028, a keyed read with an empty cookie encoded twice
test('an empty paging cookie encoded once more is malformed XML on a keyed read', async (t) => {
  const { send } = await keyRulesApi(t, { configure });
  const twice = encodeURIComponent(encodeURIComponent('<cookie pagenumber="2" pagingcookie="" istracking="False" />'));
  const malformed = [400, '0x80040201', 'Malformed XML'];
  // row.028
  assert.deepEqual(fault(await send('GET', `widgets(${WIDGET(1)})?$select=name&$skiptoken=${twice}`)), malformed);
});

const WIDGET_VIEW = '60000000-0000-4000-8000-000000000011';
const PART_VIEW = '60000000-0000-4000-8000-000000000012';
const QUERY = '60000000-0000-4000-8000-000000000013';
const view = (entity, id) =>
  `<fetch version="1.0" mapping="logical"><entity name="${entity}"><attribute name="${id}" /><attribute name="name" />` +
  '<order attribute="name" descending="false" /></entity></fetch>';
const withViews = (s) => {
  configure(s);
  s.mappings.widget.relationships.widget_peers = {
    entity: 'widget',
    from: 'widgetid',
    to: 'widgetid',
    many: true,
    intersect: { entity: 'widget_peer', from: 'widgetidone', to: 'widgetidtwo' },
  };
  s.mappings.widget_peer = {
    logicalName: 'widget_peer',
    entitySet: 'widget_peerset',
    idColumn: 'widget_peerid',
    intersect: true,
    fields: { widgetidone: { dataverseType: 'uniqueidentifier' }, widgetidtwo: { dataverseType: 'uniqueidentifier' } },
  };
  s.tables.widget_peer = [
    { widget_peerid: '70000000-0000-4000-8000-000000000001', widgetidone: WIDGET(1), widgetidtwo: WIDGET(3) },
    { widget_peerid: '70000000-0000-4000-8000-000000000002', widgetidone: WIDGET(2), widgetidtwo: WIDGET(1) },
  ];
  s.tables.savedquery = [
    { savedqueryid: WIDGET_VIEW, name: 'Widgets', returnedtypecode: 'widget', fetchxml: view('widget', 'widgetid') },
    { savedqueryid: PART_VIEW, name: 'Parts', returnedtypecode: 'part', fetchxml: view('part', 'partid') },
  ].map((row) => ({ ...row, querytype: 0 }));
  s.tables.userquery = [
    {
      userqueryid: QUERY,
      name: 'Mine',
      returnedtypecode: 'widget',
      fetchxml: view('widget', 'widgetid'),
      querytype: 0,
    },
  ];
};

test('a stored view on a navigation reads the related rows and names the related set alone', async (t) => {
  const { send } = await keyRulesApi(t, { configure: withViews });
  // views.savedQueryOnManyToManyNavigation: the rows the parent's intersect rows reach.
  const peers = await send('GET', `widgets(${WIDGET(1)})/widget_peers?savedQuery=${WIDGET_VIEW}`);
  assert.equal(peers.status, 200);
  assert.match(peers.json['@odata.context'], /\$metadata#widgets$/);
  assert.deepEqual(names(peers), ['w3']);
  assert.deepEqual(names(await send('GET', `widgets(${WIDGET(3)})/widget_peers?savedQuery=${WIDGET_VIEW}`)), []);
  // views.savedQueryOnCollectionNavigation: counts as a collection's, no metadata version below a row.
  const parts = await send('GET', `widgets(${WIDGET(1)})/widget_parts?savedQuery=${PART_VIEW}`, {
    headers: { prefer: 'odata.include-annotations="*"' },
  });
  assert.equal(parts.status, 200);
  assert.deepEqual(Object.keys(parts.json), [
    '@odata.context',
    '@Microsoft.Dynamics.CRM.totalrecordcount',
    '@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded',
    'value',
  ]);
  assert.match(parts.json['@odata.context'], /\$metadata#parts$/);
  assert.equal(parts.json['@Microsoft.Dynamics.CRM.totalrecordcount'], -1);
  assert.equal(parts.json['@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded'], false);
  assert.deepEqual(names(parts), ['p1']);
  assert.equal(PART(1), parts.json.value[0].partid);
});

test('a stored query whose $top fits in one page answers no page size', async (t) => {
  const { send } = await keyRulesApi(t, { configure: withViews });
  // views.userQueryWithOptions
  const topped = await send('GET', `widgets?userQuery=${QUERY}&$select=name&$top=1&$orderby=name%20desc`, PAGE);
  assert.equal(topped.status, 200);
  assert.deepEqual(names(topped), ['w3']);
  assert.equal(topped.headers['preference-applied'], undefined);
  // views.userQueryWithOptions.paged
  const paged = await send('GET', `widgets?userQuery=${QUERY}`, PAGE);
  assert.equal(paged.headers['preference-applied'], 'odata.maxpagesize=1');
});
