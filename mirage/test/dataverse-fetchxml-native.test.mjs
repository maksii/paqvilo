// @test-kind observation: Direct Dataverse Web API ?fetchXml= rules read from one recorded live round (q17) of invented-shape probes; replayed by hand here on an invented schema.
// The direct Dataverse Web API (?fetchXml= with the Dataverse HTTP reader) refuses FetchXML in the platform's phases and
// shapes its answer: added order columns, $select and $filter with fetchXml, Prefer odata.maxpagesize, paging cookies and
// the JSON charset. The portal keeps its own rules (dataverse-fetchxml-errors.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { ensureSecurityModel, createPrincipals } from '../lib/dataverse-security.mjs';
import { createRecordHandlers } from '../lib/dataverse-records.mjs';
import { parseDataverseRoute, parsePrefer } from '../lib/dataverse-odata.mjs';
import { createChangeLog } from '../lib/dataverse-changes.mjs';

const ORIGIN = 'http://127.0.0.1:5555';
const VERSION = 'v9.2';
const ADMIN_OID = 'aaaaaaaa-0000-4000-8000-000000000001';
const SETTINGS = {
  organizationId: '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f',
  tenantId: 'tenant-test',
  uniqueName: 'testorg',
  friendlyName: 'Test Org',
  version: '9.2.25041.00000',
  users: [{ objectId: ADMIN_OID, upn: 'admin@example.test', displayName: 'Admin', roles: ['System Administrator'] }],
};
const ITEM = (n) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const PART = (n) => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;

function fixtureState() {
  const state = emptyState();
  state.mappings.contoso_item = {
    logicalName: 'contoso_item',
    entitySet: 'contoso_items',
    idColumn: 'contoso_itemid',
    nameColumn: 'contoso_name',
    schemaComplete: true,
    fields: {
      contoso_name: { dataverseType: 'nvarchar' },
      contoso_note: { dataverseType: 'nvarchar' },
      contoso_qty: { dataverseType: 'int' },
      contoso_amount: { dataverseType: 'decimal' },
      contoso_photo: { dataverseType: 'image' },
    },
    relationships: {},
  };
  state.mappings.contoso_part = {
    logicalName: 'contoso_part',
    entitySet: 'contoso_parts',
    idColumn: 'contoso_partid',
    nameColumn: 'contoso_name',
    schemaComplete: true,
    fields: {
      contoso_name: { dataverseType: 'nvarchar' },
      contoso_item: { dataverseType: 'lookup', targets: ['contoso_item'] },
    },
    relationships: {},
  };
  state.tables.contoso_item = [
    { contoso_itemid: ITEM(1), contoso_name: 'a1', contoso_qty: 1, contoso_note: null, contoso_amount: 1 },
    { contoso_itemid: ITEM(2), contoso_name: 'a2', contoso_qty: 2, contoso_note: 'n2', contoso_amount: 2 },
    { contoso_itemid: ITEM(3), contoso_name: 'a3', contoso_qty: 3, contoso_note: 'n3', contoso_amount: 3 },
  ];
  state.tables.contoso_part = [
    { contoso_partid: PART(1), contoso_name: 'p1', contoso_item: ITEM(1) },
    { contoso_partid: PART(2), contoso_name: 'p2', contoso_item: ITEM(2) },
  ];
  return state;
}

async function setup() {
  const store = new DataStore({ state: fixtureState() });
  await ensureSecurityModel(store, SETTINGS);
  const principals = createPrincipals(store, SETTINGS);
  const handlers = createRecordHandlers({
    store,
    change: (fn) => fn(),
    principals,
    metadataFields: () => undefined,
    changes: createChangeLog(store),
  });
  const admin = principals.byObjectId(ADMIN_OID);
  const send = (xml, { query = '', prefer } = {}) => {
    const url = new URL(`/api/data/${VERSION}/contoso_items?fetchXml=${encodeURIComponent(xml)}${query}`, ORIGIN);
    return handlers.handle({
      method: 'GET',
      route: parseDataverseRoute(url.pathname),
      url,
      origin: ORIGIN,
      version: VERSION,
      prefer: parsePrefer(prefer),
      headers: prefer ? { prefer } : {},
      dataverseHttpReader: true,
      user: admin,
      caller: admin,
      identity: { admin: true, id: admin.systemuserid, systemUserId: admin.systemuserid, dataverse: {} },
      requestId: 'test',
    });
  };
  return { send };
}

async function refusal(promise) {
  try {
    await promise;
  } catch (error) {
    return { code: error.details?.innerCode, message: error.message, unannotated: error.details?.unannotated };
  }
  throw new Error('expected the read to be refused');
}

const fetch = (body, attrs = '') => `<fetch${attrs}><entity name="contoso_item">${body}</entity></fetch>`;
const context = (res) => res.body['@odata.context'].replace(/^.*#/, '');

test('a single-value condition without a value is refused while the document converts', async () => {
  const { send } = await setup();
  const error = await refusal(send(fetch('<filter><condition attribute="contoso_qty" operator="eq" /></filter>')));
  assert.deepEqual(error, {
    code: '0x8004111e',
    message: "Attribute 'value' or 'valueof' must be specified for condition operator: Equal",
    unannotated: true,
  });
});

test('an image column compares only with null and not-null', async () => {
  const { send } = await setup();
  const error = await refusal(
    send(fetch('<filter><condition attribute="contoso_photo" operator="eq" value="x" /></filter>')),
  );
  assert.equal(error.code, '0x80040203');
  assert.equal(error.message, 'Unknown attribute type: System.Byte[]');
  const res = await send(
    fetch('<attribute name="contoso_name" /><filter><condition attribute="contoso_photo" operator="null" /></filter>'),
  );
  assert.equal(res.status, 200);
});

test('valueof compares columns of one CLR type with the comparison operators only', async () => {
  const { send } = await setup();
  const mismatch = await refusal(
    send(fetch('<filter><condition attribute="contoso_qty" operator="eq" valueof="contoso_amount" /></filter>')),
  );
  assert.equal(mismatch.code, '0x80040203');
  assert.equal(
    mismatch.message,
    'Attributes of types "System.Int32", "System.Decimal" are not supported for comparison',
  );
  const operator = await refusal(
    send(fetch('<filter><condition attribute="contoso_name" operator="like" valueof="contoso_note" /></filter>')),
  );
  assert.equal(operator.code, '0x80048415');
  assert.equal(
    operator.message,
    'Specified condition operator "Like" for comparing attributes "contoso_name" and "contoso_note" is not supported',
  );
});

test('the retained datasource refuses a link-entity before the page number', async () => {
  const { send } = await setup();
  const error = await refusal(
    send(
      fetch(
        '<attribute name="contoso_name" /><link-entity name="contoso_part" from="contoso_item" to="contoso_itemid" />',
        ' datasource="retained" page="0"',
      ),
    ),
  );
  assert.equal(error.code, '0x80097526');
  assert.equal(error.message, 'link-entity is not supported.');
});

test('a cross-apply link column clashes with a root column of the same name', async () => {
  const { send } = await setup();
  const error = await refusal(
    send(
      fetch(
        '<all-attributes /><link-entity name="contoso_part" from="contoso_item" to="contoso_itemid" ' +
          'link-type="matchfirstrowusingcrossapply" alias="p"><attribute name="contoso_name" /></link-entity>',
        ' top="3"',
      ),
    ),
  );
  assert.equal(error.code, '0x80041130');
  assert.equal(
    error.message,
    'contoso_name is not a unique alias. It clashes with an autogenerated alias or user provided alias',
  );
});

test('a paging cookie must parse and match the query orders', async () => {
  const { send } = await setup();
  const cookie = (columns) =>
    ` count="1" page="2" paging-cookie="${`<cookie page="1">${columns}</cookie>`.replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')}"`;
  const body = '<attribute name="contoso_name" /><order attribute="contoso_qty" />';
  const malformed = await refusal(
    send(fetch(body, ' count="1" page="2" paging-cookie="&lt;cookie page=&quot;1&quot;&gt;&lt;x"')),
  );
  assert.deepEqual([malformed.code, malformed.message], ['0x80040201', 'Malformed XML in the Paging Cookie']);
  const counts = await refusal(send(fetch(body, cookie(''))));
  assert.deepEqual(
    [counts.code, counts.message],
    ['0x80041129', 'Paging Cookie And Query Do Not Match. The counts are not equal.'],
  );
  const columns = await refusal(
    send(fetch(body, cookie('<contoso_name last="a1" first="a1" /><contoso_note last="n" first="n" />'))),
  );
  assert.deepEqual(
    [columns.code, columns.message],
    ['0x80041129', 'Order by columns do not match those in paging cookie.'],
  );
  const matched = await send(
    fetch(
      body,
      cookie(`<contoso_qty last="1" first="1" /><contoso_itemid last="{${ITEM(1)}}" first="{${ITEM(1)}}" />`),
    ),
  );
  assert.deepEqual(
    matched.body.value.map((row) => row.contoso_name),
    ['a2'],
  );
});

test('the paging cookie names a null bound with lastnull and firstnull', async () => {
  const { send } = await setup();
  const res = await send(fetch('<attribute name="contoso_name" /><order attribute="contoso_note" />', ' count="2"'));
  const encoded = /pagingcookie="([^"]*)"/.exec(res.body['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie'])[1];
  const cookie = decodeURIComponent(decodeURIComponent(encoded));
  assert.match(cookie, /<contoso_note last="n2" firstnull="1" \/>/);
});

test('an unselected root order column joins the row after the selected ones, except with top', async () => {
  const { send } = await setup();
  const ordered = await send(
    fetch('<attribute name="contoso_name" /><order attribute="contoso_qty" descending="true" />'),
  );
  assert.equal(context(ordered), 'contoso_items(contoso_name,contoso_itemid,contoso_qty)');
  assert.equal(ordered.body.value[0].contoso_qty, 3);
  const top = await send(fetch('<attribute name="contoso_name" /><order attribute="contoso_qty" />', ' top="2"'));
  assert.equal(context(top), 'contoso_items(contoso_name,contoso_itemid)');
  assert.ok(top.body.value.every((row) => !Object.hasOwn(row, 'contoso_qty')));
});

test('$select adds root attributes after the query and $filter is ANDed to its filter', async () => {
  const { send } = await setup();
  const xml = fetch('<attribute name="contoso_name" /><order attribute="contoso_name" />');
  const selected = await send(xml, { query: '&$select=contoso_note' });
  assert.equal(context(selected), 'contoso_items(contoso_name,contoso_itemid,contoso_note)');
  assert.equal(selected.body.value[1].contoso_note, 'n2');
  const filtered = await send(xml, { query: '&$filter=contoso_qty ge 2' });
  assert.deepEqual(
    filtered.body.value.map((row) => row.contoso_name),
    ['a2', 'a3'],
  );
});

test('Prefer odata.maxpagesize pages a fetch without count and answers no paging cookie', async () => {
  const { send } = await setup();
  const res = await send(fetch('<attribute name="contoso_name" /><order attribute="contoso_name" />'), {
    prefer: 'odata.maxpagesize=2',
  });
  assert.equal(res.body.value.length, 2);
  assert.equal(res.body['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie'], undefined);
  assert.equal(res.body['@odata.nextLink'], undefined);
  assert.equal(res.headers?.['Preference-Applied'], 'odata.maxpagesize=2');
});

test('only an answer with a linked column declares charset=utf-8', async () => {
  const { send } = await setup();
  const link = (inner) =>
    fetch(
      `<attribute name="contoso_name" /><link-entity name="contoso_part" from="contoso_item" to="contoso_itemid" alias="p">${inner}</link-entity>`,
    );
  const linked = await send(link('<attribute name="contoso_name" />'));
  assert.equal(linked.headers?.['Content-Type'], 'application/json; odata.metadata=minimal; charset=utf-8');
  const joinedOnly = await send(link(''));
  assert.equal(joinedOnly.headers?.['Content-Type'], undefined);
});

test('an integer sum and average over no values answer 0 and an average divides as integers', async () => {
  const { send } = await setup();
  const aggregate = (filter) =>
    send(
      fetch(
        '<attribute name="contoso_qty" aggregate="sum" alias="s" /><attribute name="contoso_qty" aggregate="avg" alias="a" />' +
          filter,
        ' aggregate="true"',
      ),
    );
  const none = await aggregate('<filter><condition attribute="contoso_name" operator="eq" value="none" /></filter>');
  // The average is 0 too: recorded on hosted Dataverse on 2026-12-23, two runs, for min, max, sum and avg of a whole number.
  assert.deepEqual([none.body.value[0].s, none.body.value[0].a], [0, 0]);
  const two = await aggregate('<filter><condition attribute="contoso_qty" operator="le" value="2" /></filter>');
  assert.equal(two.body.value[0].s, 3);
  assert.equal(two.body.value[0].a, 1);
});
