// @test-kind observation: Dataverse Web API v9.2 FetchXML refusals, linked currency and cross-applied columns, recorded 2026-12-17 (runs open31, open32, q17w-s7; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml, CURRENCY, PART } from './support/dataverse-query-rules.mjs';

// The answer with the service root left out of its JSON, as the recordings show it.
async function rulesApi(t) {
  const { get } = await queryRulesApi(t, {
    configure: (s) => {
      for (const widget of s.tables.widget.slice(0, 2))
        Object.assign(widget, { price: 12.5, transactioncurrencyid: CURRENCY });
    },
  });
  return async (path, headers) => {
    const answer = await get(path, headers);
    return { ...answer, json: answer.json && JSON.parse(answer.text) };
  };
}
const errorOf = (answer) => [answer.status, answer.json.error.code, answer.json.error.message];
const sqlError = (number) => [
  500,
  '0x80044150',
  ` Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: ${number}`,
];
const PART_LINK = 'from="widgetid" to="widgetid"';
const cookie = (name, id) =>
  `&lt;cookie page=&quot;1&quot;&gt;&lt;name last=&quot;${name}&quot; first=&quot;${name}&quot; /&gt;` +
  `&lt;partid last=&quot;{${id.toUpperCase()}}&quot; first=&quot;{${id.toUpperCase()}}&quot; /&gt;&lt;/cookie&gt;`;

// open31 shape.009, group.000; q17w-s7 s.mediaaggregate.aggregate.1.countcolumn-image, .2.countcolumn-file,
// p.linkup.76, p.linkup.80, p.linkup.81, p.linkup.82
test('queries SQL Server or the query checks refuse', async (t) => {
  const get = await rulesApi(t);
  const widgets = (body, attributes) => get(`widgets?${fetchXml(body, attributes)}`);
  const parts = (body, attributes) => get(`parts?${fetchXml(body, attributes, 'part')}`);
  // An image is neither ordered, grouped nor counted; the number of a file fits no file column.
  assert.deepEqual(errorOf(await widgets('<attribute name="name"/><order attribute="photo"/>')), sqlError(306));
  assert.deepEqual(
    errorOf(await widgets('<attribute name="photo" alias="g" groupby="true"/>', ' aggregate="true"')),
    sqlError(306),
  );
  assert.deepEqual(
    errorOf(await widgets('<attribute name="photo" aggregate="countcolumn" alias="n"/>', ' aggregate="true"')),
    sqlError(8117),
  );
  assert.deepEqual(
    errorOf(await widgets('<attribute name="doc" aggregate="countcolumn" alias="n"/>', ' aggregate="true"')),
    [400, '0x80060888', 'The property provided was of type System.Int32, when the expected was of type System.Guid'],
  );
  // A later distinct page ordered by a cross-applied column names a column SQL Server does not have.
  const crossApplied = `<link-entity name="widget" ${PART_LINK} link-type="matchfirstrowusingcrossapply" alias="w"><attribute name="name" alias="wn"/><attribute name="qty" alias="wq"/></link-entity>`;
  assert.deepEqual(
    errorOf(
      await parts(
        `<attribute name="name"/><order entityname="w" attribute="qty" descending="true"/><order attribute="name"/>${crossApplied}`,
        ' distinct="true" count="1" page="2"',
      ),
    ),
    sqlError(207),
  );
  // A link of every row cannot continue from a paging cookie.
  assert.deepEqual(
    errorOf(
      await parts(
        `<attribute name="name"/><attribute name="widgetid"/><attribute name="rank"/><order attribute="name"/><link-entity name="widget" ${PART_LINK} link-type="all"/>`,
        ` count="1" page="2" paging-cookie="${cookie('p1', PART(1))}"`,
      ),
    ),
    sqlError(156),
  );
  assert.deepEqual(
    errorOf(
      await parts(
        `<attribute name="name"/><link-entity name="widget" ${PART_LINK} link-type="any"><link-entity name="part" ${PART_LINK} link-type="outer"><attribute name="name"/></link-entity></link-entity>`,
        ' top="3"',
      ),
    ),
    [400, '0x80041121', "Any doesn't allow attribute or order clause in child linkentity."],
  );
  assert.deepEqual(errorOf(await parts('<attribute name="name"/>', ' top="2" count="2"')), [
    400,
    '0x80040203',
    "The top attribute can't be specified with paging attribute count",
  ]);
});

// open32 distinctFull.000, q17w-s7 p.linkup.77, p.linkup.79
test('a distinct read with linked columns has no key, which full metadata cannot write', async (t) => {
  const get = await rulesApi(t);
  const full = { accept: 'application/json;odata.metadata=full' };
  for (const body of [
    `<attribute name="name"/><link-entity name="widget" ${PART_LINK} alias="w"><attribute name="name"/></link-entity>`,
    `<attribute name="name"/><order attribute="name"/><link-entity name="widget" ${PART_LINK}><order attribute="qty" descending="true"/></link-entity><link-entity name="widget" ${PART_LINK}><attribute name="name"/></link-entity>`,
  ])
    assert.deepEqual(errorOf(await get(`parts?${fetchXml(body, ' distinct="true"', 'part')}`, full)), [
      400,
      '0x80060888',
      "Key property 'partid' of type 'Microsoft.Dynamics.CRM.part' is null. Key properties cannot have null values.",
    ]);
  // An outer link without columns names its navigation in the context; distinct rows carry no etag.
  const outer = await get(
    `parts?${fetchXml(`<attribute name="name"/><attribute name="widgetid"/><attribute name="rank"/><order attribute="name"/><link-entity name="widget" ${PART_LINK} link-type="outer" alias="W"/>`, ' distinct="true"', 'part')}`,
  );
  assert.equal(outer.json['@odata.context'], '$metadata#parts(name,_widgetid_value,widgetid,rank,widgetid())');
  assert.deepEqual(
    outer.json.value.map((row) => [row.name, row.rank, row['@odata.etag']]),
    [
      ['p1', 1, undefined],
      ['p2', 2, undefined],
      ['p3', 3, undefined],
    ],
  );
});

// open32 up.006, up.007; q17w-s7 p.linkup.94
test('a linked money column brings its currency, and a cross-applied link only its currency by schema name', async (t) => {
  const get = await rulesApi(t);
  const linked = (columns) =>
    get(
      `parts?${fetchXml(`<attribute name="name"/><link-entity name="widget" ${PART_LINK} alias="w">${columns}</link-entity><order attribute="name"/>`, '', 'part')}`,
    );
  const plain = await linked('<attribute name="name"/><attribute name="qty"/>');
  assert.equal(Object.hasOwn(plain.json.value[0], 'w.transactioncurrencyid'), false);
  const money = await linked('<attribute name="name"/><attribute name="price"/>');
  assert.deepEqual(
    money.json.value.map((row) => [row.name, row['w.price'], row['w.transactioncurrencyid']]),
    [
      ['p1', 12.5, CURRENCY],
      ['p2', 12.5, CURRENCY],
      ['p3', 12.5, CURRENCY],
    ],
  );
  const crossApplied = await get(
    `parts?${fetchXml(`<all-attributes/><order attribute="name"/><link-entity name="widget" ${PART_LINK} link-type="matchfirstrowusingcrossapply" alias="W"><all-attributes/><attribute name="note"/><attribute name="qty"/><attribute name="price"/></link-entity>`, '', 'part')}`,
  );
  const first = crossApplied.json.value[0];
  assert.equal(first.TransactionCurrencyId, CURRENCY);
  assert.deepEqual(
    Object.keys(first).filter((key) => key.startsWith('W.') || /qty|price|note/.test(key)),
    [],
  );
});
