// @test-kind observation: conditions of direct Dataverse Web API reads checked against recorded live answers of 2026-12-17 (dec17 runs open, open2, open3, open12, open13, open17, open24 and dates; cited per test), on an invented schema
// Conditions of a direct Dataverse Web API read: the sql option, the user language, relative date windows, the orders of
// an expanded list and comparisons of two columns.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dateOperatorPredicate } from '../lib/dataverse-values.mjs';
import { fetchXml, queryRulesApi, WIDGET } from './support/dataverse-query-rules.mjs';

const names = (res) => res.json.value.map((row) => row.name);
const error = (res) => [res.status, res.json.error.code, res.json.error.message];
const sql = (text) => `widgets?sql=${encodeURIComponent(text)}`;

// Recorded: open2 sql.join.where, sql.join.where-or (a WHERE on a joined column names it on the root table), open3
// sql.join.where.unknown (an unknown joined column is named on its own table), open2 sql.paged.top (TOP is the page).
test('the sql option names WHERE columns on the root table and pages by TOP alone', async (t) => {
  const { get } = await queryRulesApi(t);
  const join = 'SELECT w.name, p.rank FROM widget AS w INNER JOIN part AS p ON w.widgetid = p.widgetid WHERE ';
  assert.deepEqual(error(await get(sql(join + 'p.rank > 1'))), [
    400,
    '0x80041103',
    "'widget' entity doesn't contain attribute with Name = 'rank' and NameMapping = 'Logical' (look up attribute by name is case-sensitive).",
  ]);
  assert.deepEqual(error(await get(sql(join + 'p.none = 1'))), [
    400,
    '0x80041103',
    "'part' entity doesn't contain attribute with Name = 'none' and NameMapping = 'Logical' (look up attribute by name is case-sensitive).",
  ]);
  const prefer = { prefer: 'odata.maxpagesize=2' };
  const top = await get(sql('SELECT TOP 1 w.name FROM widget AS w ORDER BY w.name'), prefer);
  assert.deepEqual(names(top), ['w1']);
  assert.equal(top.headers.get('preference-applied'), null);
  assert.match(top.json['@odata.nextLink'], /\$skiptoken=/);
  const paged = await get(sql('SELECT w.name FROM widget AS w ORDER BY w.name'), prefer);
  assert.deepEqual(names(paged), ['w1', 'w2']);
  assert.equal(paged.headers.get('preference-applied'), 'odata.maxpagesize=2');
});

// @test-kind contract: a SQL next link must not skip or repeat rows when the page size preference changes.
test('a standard SQL query resumes at the original offset even with a different or omitted page size', async (t) => {
  const { get } = await queryRulesApi(t);
  const first = await get(sql('SELECT name FROM widget ORDER BY name'), { prefer: 'odata.maxpagesize=2' });
  assert.deepEqual(names(first), ['w1', 'w2']);
  const next = new URL(first.json['@odata.nextLink']);
  for (const headers of [{}, { prefer: 'odata.maxpagesize=1' }]) {
    const tail = await get('widgets' + next.search, headers);
    assert.deepEqual(names(tail), ['w3']);
    assert.equal(tail.json['@odata.nextLink'], undefined);
    assert.equal(tail.headers.get('preference-applied'), headers.prefer ? 'odata.maxpagesize=2' : null);
  }
});

// @test-kind contract: a grouped OData page has no row cursor, so its next link must preserve the original offset.
test('standard OData groups resume without gaps or repeated groups when the page preference changes', async (t) => {
  const { get } = await queryRulesApi(t);
  const first = await get('widgets?$apply=groupby((name))', { prefer: 'odata.maxpagesize=2' });
  assert.deepEqual(names(first), ['w1', 'w2']);
  const target = 'widgets' + new URL(first.json['@odata.nextLink']).search;
  for (const headers of [{}, { prefer: 'odata.maxpagesize=1' }, { prefer: 'odata.maxpagesize=3' }]) {
    const tail = await get(target, headers);
    assert.deepEqual(names(tail), ['w3']);
    assert.equal(tail.json['@odata.nextLink'], undefined);
    assert.equal(tail.headers.get('preference-applied'), headers.prefer ? 'odata.maxpagesize=2' : null);
  }
});

// @test-kind contract: a grouped navigation must stay on the parent and relationship that supplied the first page.
test('a grouped navigation next link excludes the parts of other widgets', async (t) => {
  const { get, base } = await queryRulesApi(t);
  const path = `widgets(${WIDGET(1)})/widget_parts?$apply=groupby((name))`;
  const first = await get(path, { prefer: 'odata.maxpagesize=1' });
  assert.deepEqual(names(first), ['p1']);
  const next = first.json['@odata.nextLink'];
  assert.ok(next.startsWith(base + path + '&$skiptoken='));
  const tail = await get(next.slice(base.length));
  assert.deepEqual(names(tail), ['p2']);
  assert.equal(tail.json['@odata.nextLink'], undefined);
});

// @test-kind contract: SQL continuations without a row cursor advance through every page and then stop.
test('DISTINCT and GROUP BY SQL queries advance past the second page', async (t) => {
  const { get } = await queryRulesApi(t);
  for (const [query, column] of [
    ['SELECT DISTINCT name FROM widget ORDER BY name', 'name'],
    ['SELECT name, COUNT(*) AS n FROM widget GROUP BY name ORDER BY name', 'widget_name'],
  ]) {
    let target = sql(query);
    for (const expected of ['w1', 'w2', 'w3']) {
      const page = await get(target, { prefer: 'odata.maxpagesize=1' });
      assert.deepEqual(
        page.json.value.map((row) => row[column]),
        [expected],
        query,
      );
      const link = page.json['@odata.nextLink'];
      if (expected === 'w3') assert.equal(link, undefined);
      else target = 'widgets' + new URL(link).search;
    }
  }
});

// Recorded: open3 language.integer and language.function: only the row holding -1 answers an application caller.
test('the user language of an application caller is -1', async (t) => {
  const { get } = await queryRulesApi(t);
  const condition =
    '<attribute name="name" /><filter><condition attribute="lang" operator="eq-userlanguage" /></filter>';
  assert.deepEqual(names(await get(`widgets?${fetchXml(condition)}`)), ['w1']);
  const filter = "$filter=Microsoft.Dynamics.CRM.EqualUserLanguage(PropertyName='lang')";
  assert.deepEqual(names(await get(`widgets?$select=name&${filter}`)), ['w1']);
});

// Recorded: dates run at 01:17 UTC, LastXHours.datetime.1, NextXHours.datetime.1, OlderThanXDays.datetime.1,
// NextXDays.datetime.1 and NextXDays.dateonly.1.
test('relative windows count whole hours and days, and a date-only window starts today', () => {
  const now = Date.parse('2026-12-17T01:17:04Z');
  const pick = (operator, values, stamps, dateOnly = false) => {
    const holds = dateOperatorPredicate(operator, values, { now, dateOnly });
    return stamps.filter((stamp) => holds(Date.parse(stamp)));
  };
  assert.deepEqual(
    pick('last-x-hours', ['1'], ['2026-12-16T23:59:00Z', '2026-12-17T00:00:00Z', '2026-12-17T01:00:00Z']),
    ['2026-12-17T00:00:00Z', '2026-12-17T01:00:00Z'],
  );
  assert.deepEqual(pick('next-x-hours', ['1'], ['2026-12-17T02:24:23Z', '2026-12-17T03:24:23Z']), [
    '2026-12-17T02:24:23Z',
  ]);
  assert.deepEqual(pick('olderthan-x-days', ['1'], ['2026-12-15T23:59:00Z', '2026-12-16T00:00:00Z']), [
    '2026-12-15T23:59:00Z',
  ]);
  const days = ['2026-12-17T00:00:00Z', '2026-12-17T02:24:23Z', '2026-12-18T23:59:00Z', '2026-12-19T00:00:00Z'];
  assert.deepEqual(pick('next-x-days', ['1'], days), ['2026-12-17T02:24:23Z', '2026-12-18T23:59:00Z']);
  assert.deepEqual(pick('next-x-days', ['1'], days, true), [
    '2026-12-17T00:00:00Z',
    '2026-12-17T02:24:23Z',
    '2026-12-18T23:59:00Z',
  ]);
});

// Recorded: dates LastXHours.dateonly.1 (0x80048415) and NextXHours.range.0 (greater than zero).
test('an hour window refuses a date-only column and a count below one', async (t) => {
  const { get } = await queryRulesApi(t, {
    configure: (state) => {
      state.mappings.widget.fields.day = { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly' };
    },
  });
  const read = (name, column, value) =>
    get(`widgets?$select=name&$filter=Microsoft.Dynamics.CRM.${name}(PropertyName='${column}',PropertyValue=${value})`);
  assert.deepEqual(error(await read('LastXHours', 'day', 1)), [
    400,
    '0x80048415',
    'The operator is not valid or it is not supported.',
  ]);
  assert.deepEqual(error(await read('NextXHours', 'stamp', 0)), [
    400,
    '0x80040203',
    'The condition value should be greater than zero.',
  ]);
});

// Recorded: open24 order.004 (a parent's column in the orders of an expanded list sorts by the child's own column of that
// name) and order.014 (one the child does not have is SQL error 207).
test('the orders of an expanded list read a parent column as the child column of that name', async (t) => {
  const { get } = await queryRulesApi(t);
  const read = (order) =>
    get(`widgets?$select=name&$filter=name eq 'w1'&$expand=widget_parts($orderby=${order};$select=name,rank)`);
  const children = (await read('widgetid/name desc')).json.value[0].widget_parts.map((row) => row.name);
  assert.deepEqual(children, ['p2', 'p1']);
  assert.deepEqual(error(await read('widgetid/qty')), [
    500,
    '0x80044150',
    ' Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: 207',
  ]);
});

// Recorded: open12 compare.ownOwn and compare.pathOwn (an integer against an integer column), open13 pair.* (an integer
// against a decimal), open17 r.127, r.128 and r.138 (text columns: a null on the left keeps the row of `ne`).
test('two columns compare as text or as differently converted numbers, and a null left column differs', async (t) => {
  const { get } = await queryRulesApi(t);
  const read = (filter) => get(`widgets?$select=name&$filter=${filter}`);
  assert.deepEqual(error(await read('qty eq size')), [
    400,
    '0x80060888',
    'The right side of the "Equal" operator must be a constant value.',
  ]);
  assert.deepEqual(error(await read('qty eq makerid/rating')), [
    400,
    '0x80060888',
    'The right side of the "Equal" operator must be a constant value.',
  ]);
  assert.deepEqual(error(await read('qty eq amount')), [
    400,
    '0x80040203',
    'Attributes of types "System.Int32", "System.Decimal" are not supported for comparison',
  ]);
  // w1 has no note: `ne` keeps it when the note is on the left only.
  assert.deepEqual(names(await read('note ne name')), ['w1', 'w2', 'w3']);
  assert.deepEqual(names(await read('name ne note')), ['w2', 'w3']);
  assert.deepEqual(names(await read('note ne note')), ['w1']);
  assert.deepEqual(names(await read('note eq note')), ['w2', 'w3']);
});

// Recorded: q17 condition.771 (FetchXML valueof `ne`: the rows without the first column are kept).
test('FetchXML valueof ne keeps the rows without the first column only', async (t) => {
  const { get } = await queryRulesApi(t);
  const read = (attribute, other) =>
    get(
      `widgets?${fetchXml(`<attribute name="name" /><filter><condition attribute="${attribute}" operator="ne" valueof="${other}" /></filter>`)}`,
    );
  // w3 has no qty; w1 has qty equal to its size.
  assert.deepEqual(names(await read('qty', 'size')), ['w2', 'w3']);
  assert.deepEqual(names(await read('size', 'qty')), ['w2']);
});
