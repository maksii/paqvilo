// @test-kind observation: how the Dataverse Web API v9.2 reads the table a FetchXML order, condition or column comparison names, and what it then refuses, recorded 2026-12-17 (runs open42, open44, open45, open46; step groups beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml, WIDGET } from './support/dataverse-query-rules.mjs';

const UP = 'name="widget" from="widgetid" to="widgetid"';
const DOWN = 'name="part" from="widgetid" to="widgetid"';
const PAGED = { prefer: 'odata.maxpagesize=50' };
const NAME = '<attribute name="name"/>';
const link = (attributes, inner = '') => `<link-entity ${attributes}>${inner}</link-entity>`;
const order = (entityname, attribute = 'name') => `<order entityname="${entityname}" attribute="${attribute}"/>`;
const where = (entityname, attribute = 'name') =>
  `<filter><condition entityname="${entityname}" attribute="${attribute}" operator="not-null"/></filter>`;
const same = (name) => `<filter><condition attribute="name" operator="eq" valueof="${name}.name"/></filter>`;
const refused = (code, message) => [400, code, message];
const missing = (name) => refused('0x80041108', `Link entity with name or alias ${name} is not found`);
const twice = (name) => refused('0x80041108', `There's more than one LinkEntity expressions with name=${name}`);
const ambiguous = (name) =>
  refused(
    '0x80041108',
    `Ambiguous reference (entityname=${name}). At least one of link-entity nodes has the same entity name as the main entity`,
  );
const sqlError = (number) => [
  500,
  '0x80044150',
  ` Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: ${number}`,
];

// Reads parts; answers the names of the rows, or the error.
async function partsApi(t, configure) {
  const { get } = await queryRulesApi(t, { configure });
  return async (body, { attributes = '', headers, rows = (row) => row.name } = {}) => {
    const { status, json } = await get(`parts?${fetchXml(NAME + body, attributes, 'part')}`, headers);
    return json.error ? [status, json.error.code, json.error.message] : json.value.map(rows);
  };
}

// open46 condition.*, badColumn.*
test('a condition names a link by its exact alias or its table, or the table of the query', async (t) => {
  const parts = await partsApi(t);
  const all = ['p1', 'p2', 'p3'];
  const one = link(`${UP} alias="w"`);
  for (const name of ['w', 'widget', 'part', '']) assert.deepEqual(await parts(where(name) + one), all, name);
  for (const name of ['W', 'zz']) assert.deepEqual(await parts(where(name) + one), missing(name));
  assert.deepEqual(await parts(where('widget') + link(UP)), all);
  assert.deepEqual(await parts(where('widget') + one + link(UP)), twice('widget'));
  assert.deepEqual(await parts(where('w') + one + link(UP)), all);
  // The table of the query is no name once a link has it too.
  const nested = link(`${UP} alias="w"`, link(`${DOWN} alias="c"`));
  assert.deepEqual(await parts(where('part') + nested), ambiguous('part'));
  // The column is the named table's.
  const [status, , message] = await parts(where('widget', 'nothing') + one);
  assert.equal(status, 400);
  assert.match(message, /^'widget' entity doesn't contain attribute with Name = 'nothing'/);
});

// open46 condition.inLink, order.inLink; filterLink*: the links of a filter have no name an order or a condition can use
test('only the query itself may name a table, and never a link of a filter', async (t) => {
  const parts = await partsApi(t);
  for (const name of ['w', 'widget', 'part', 'zz']) {
    assert.deepEqual(
      await parts(link(`${UP} alias="w"`, where(name))),
      refused(
        '0x80041108',
        'The entityname attribute is not a valid attribute for link-entity, inside link entity, not allow define condition referenced other link entity',
      ),
    );
    assert.deepEqual(
      await parts(link(`${UP} alias="w"`, order(name))),
      refused(
        '0x80041108',
        'The entityname attribute is not a valid attribute for link-entity. Inside link-entity, order cannot reference other entities. Entityname cannot be used.',
      ),
    );
  }
  assert.deepEqual(await parts(link(`${UP} alias="w"`, where('') + order(''))), ['p1', 'p2', 'p3']);
  const any = (name) =>
    `<filter>${link(`${UP} alias="f" link-type="any"`)}<condition entityname="${name}" attribute="name" operator="not-null"/></filter>`;
  assert.deepEqual(await parts(any('f')), missing('f'));
  assert.deepEqual(await parts(any('widget')), missing('widget'));
});

// open46 valueof.*
test('a compared column is of an alias or, by its table or an empty name, of the query', async (t) => {
  const parts = await partsApi(t, (state) => (state.tables.widget[0].name = 'p1'));
  const one = link(`${UP} alias="w"`);
  assert.deepEqual(await parts(same('w') + one), ['p1']);
  for (const name of ['part', '']) assert.deepEqual(await parts(same(name) + one), ['p1', 'p2', 'p3'], name);
  for (const name of ['W', 'widget', 'zz'])
    assert.deepEqual(await parts(same(name) + one), refused('0x80040216', `${name} not found from linked entity!`));
  // Inside a link the empty name is still the query's own table.
  for (const name of ['part', '']) assert.deepEqual(await parts(link(`${UP} alias="w"`, same(name))), ['p1'], name);
  assert.deepEqual(
    await parts('<filter><condition attribute="name" operator="eq" valueof="w.nothing"/></filter>' + one),
    refused('0x80040216', 'nothing not found from linkEntity widget!'),
  );
});

// open44 link.*, open45 order.*, open46 order.*
test('an order names a link as a condition does, but the table of the query first', async (t) => {
  const parts = await partsApi(t, (state) => (state.tables.widget[0].name = 'w9'));
  const one = link(`${UP} alias="w"`);
  assert.deepEqual(await parts(order('widget') + '<order attribute="name"/>' + one), ['p3', 'p1', 'p2']);
  assert.deepEqual(await parts(order('zz') + one), missing('zz'));
  assert.deepEqual(await parts(order('widget') + one + link(UP)), twice('widget'));
  const nested = link(`${UP} alias="w"`, link(`${DOWN} alias="c"`, '<attribute name="rank"/>'));
  const rows = { rows: (row) => [row.name, row['c.rank']] };
  const byRoot = [
    ['p1', 1],
    ['p1', 2],
    ['p2', 1],
    ['p2', 2],
    ['p3', 3],
  ];
  assert.deepEqual(
    (await parts(order('part', 'rank') + nested, rows)).map(([name]) => name),
    byRoot.map(([name]) => name),
  );
  const byLink = await parts(order('c', 'rank') + '<order attribute="name"/>' + nested, rows);
  assert.deepEqual(byLink, [
    ['p1', 1],
    ['p2', 1],
    ['p1', 2],
    ['p2', 2],
    ['p3', 3],
  ]);
});

// open44 link.*.paged, open45 *.paged: a preferred page size finds the link of an order by its table
test('with a preferred page size an order goes by the table of its link, whatever the alias', async (t) => {
  const parts = await partsApi(t);
  const two = link(`${UP} alias="w"`) + link(`${UP} alias="v"`);
  assert.deepEqual(await parts(order('w') + '<order attribute="name"/>' + two), ['p1', 'p2', 'p3']);
  assert.deepEqual(await parts(order('w') + two, { headers: PAGED }), twice('widget'));
  // The page asked for gives way to the preferred one, so a wrong number goes unread.
  const zero = { attributes: ' count="2" page="0"' };
  assert.deepEqual(await parts('', zero), refused('0x80040203', 'A non valid page number was received: 0'));
  assert.deepEqual(await parts('<order attribute="name"/>', { ...zero, headers: PAGED }), ['p1', 'p2', 'p3']);
  // A link of the query's own table makes it an order of the query's rows, whose column then shows.
  const nested = link(`${UP} alias="w"`, link(`${DOWN} alias="c"`));
  const ranks = { rows: (row) => row.rank };
  assert.deepEqual(await parts(order('c', 'rank') + nested, { ...ranks, headers: PAGED }), [1, 1, 2, 2, 3]);
  assert.ok((await parts(order('c', 'rank') + nested, ranks)).every((rank) => rank === undefined));
  assert.ok(
    (await parts(order('c', 'rank') + '<order attribute="rank"/>' + nested, ranks)).every((rank) => rank === undefined),
  );
});

// open44 link.*.distinct, open45 *.distinct
test('a distinct query is refused when the column of an order passes for one it already reads', async (t) => {
  const parts = await partsApi(t);
  const distinct = { attributes: ' distinct="true"' };
  const one = (inner = '') => link(`${UP} alias="w"`, inner);
  assert.deepEqual(await parts(order('w') + one(), distinct), sqlError(145));
  assert.deepEqual(await parts(order('w') + one(NAME), distinct), ['p1', 'p2', 'p3']);
  assert.deepEqual(await parts(order('w') + one('<attribute name="name" alias="z"/>'), distinct), ['p1', 'p2', 'p3']);
  assert.equal((await parts(order('w', 'qty') + one(), distinct)).length, 3);
  // The order before it reads one of that name.
  const nested = link(`${UP} alias="w"`, link(`${DOWN} alias="c"`, '<attribute name="rank"/>'));
  const both = order('c', 'rank') + '<order attribute="rank"/>';
  assert.deepEqual(await parts(both + nested, distinct), sqlError(145));
  assert.equal((await parts('<order attribute="rank"/>' + order('c', 'rank') + nested, distinct)).length, 5);
  // With a page size both are orders of the query's own column.
  assert.equal((await parts(both + nested, { ...distinct, headers: PAGED })).length, 5);
});

// open42 grid.*
test('SQL Server refuses an empty `all` filter and an order by a link that only tests for rows', async (t) => {
  const parts = await partsApi(t);
  assert.deepEqual(await parts(link(`${UP} alias="w" link-type="all"`)), sqlError(156));
  for (const type of ['in', 'exists'])
    assert.deepEqual(await parts(order('w') + link(`${UP} alias="w" link-type="${type}"`)), sqlError(4104), type);
});

// open42 phase.*: the id of a hierarchy condition is read before the table is asked for a hierarchy
test('a hierarchy condition reads its id first', async (t) => {
  const { get } = await queryRulesApi(t);
  const read = async (value) => {
    const condition = `<filter><condition attribute="widgetid" operator="under" value="${value}"/></filter>`;
    const { status, json } = await get(`widgets?${fetchXml(condition)}`);
    return [status, json.error.message];
  };
  assert.match((await read('x'))[1], /FormatException/);
  assert.doesNotMatch((await read(WIDGET(1)))[1], /FormatException/);
});
