// @test-kind observation: $apply, $select, $orderby and $expand answers of the direct Dataverse Web API checked against recorded live answers of 2026-12-17 (dec17 runs open, open14 to open22, open28, open33, q17 and q17w; cited per test), on an invented schema
// Grouping and aggregation over the direct Web API: the option grammar, reads below a row, linked and repeated group keys,
// group etags, $filter beside $apply, empty integer aggregates, the text a group shows and how ordered groups settle ties.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PART, WIDGET, fetchXml, queryRulesApi } from './support/dataverse-query-rules.mjs';

const answer = (res) => [res.status, res.json?.error?.code, res.json?.error?.message];
const SYNTAX = '0x80060888';

test('the option grammar refuses in the platform words', async (t) => {
  const { get } = await queryRulesApi(t);
  const aggregate = 'aggregate(qty with nope as s)';
  // [recorded step, query, status, code, message]
  const cases = [
    [
      'open19 select.033',
      '$top=1&$select=Microsoft.Dynamics.CRM.WhoAmI',
      400,
      SYNTAX,
      "Can not resolve the segment identifier 'Microsoft.Dynamics.CRM.WhoAmI' in query option.",
    ],
    ['open19 apply.101', '$apply=groupby((stamp))', 400, SYNTAX, 'Groupby on datetime field is not supported.'],
    [
      'open19 apply.056',
      '$apply=aggregate(qty with Custom.sum as s)',
      405,
      '0x8004023b',
      'Invalid Operation performed.',
    ],
    [
      'open query.order-alias-missing',
      '$select=name&$orderby=@o',
      405,
      SYNTAX,
      'Order By Property must be of type EdmProperty',
    ],
    [
      'open20 grouped.019',
      '$apply=groupby((name),aggregate($count as n))&$orderby=$count',
      500,
      '0x0',
      'The method or operation is not implemented.',
    ],
    ['open18 select.$count', '$top=1&$select=$count', 400, SYNTAX, '$count is not allowed in $select option.'],
    ['open14 it.select', '$select=$it', 400, SYNTAX, "Found system token '$it' in select or expand clause '$it'."],
    [
      'open19 expand.045',
      '$top=1&$expand=widget_parts($levels=x)',
      400,
      SYNTAX,
      "Levels option must be a non-negative integer or 'max', it is set to 'x' instead.",
    ],
    ['open20 expand.004', '$top=1&$expand=makerid/$ref/x', 400, SYNTAX, 'No property is allowed after $ref segment.'],
    [
      'open20 expand.006',
      '$top=1&$expand=widget_parts/*',
      400,
      SYNTAX,
      'No segment is allowed before star in $expand.',
    ],
    ['open20 expand.008', '$top=1&$expand=*/$count', 400, SYNTAX, 'Only $ref is allowed with star in $expand option.'],
    [
      'open19 apply.021',
      `$apply=${aggregate}`,
      400,
      SYNTAX,
      `Unrecognized with 'nope' at '${aggregate.indexOf('nope')}' in '${aggregate}'.`,
    ],
    ['open15 text.108', '$filter=/qty eq 3', 400, SYNTAX, "Expression expected at position 0 in '/qty eq 3'."],
    [
      'open16 t.612',
      '$filter=Microsoft.Dynamics.CRM.widget/qty eq 3',
      501,
      '0x8006088a',
      'Filter clause on derived types property is not supported',
    ],
  ];
  for (const [step, query, ...expected] of cases)
    assert.deepEqual(answer(await get(`widgets?${query}`)), expected, step);
  // Recorded: open21 nested.001.
  assert.deepEqual(answer(await get(`parts(${PART(1)})?$select=name&$expand=widgetid($select=makerid)`)), [
    400,
    SYNTAX,
    'The navigation properties are not supported with $select clause',
  ]);
});

// Recorded: q17w p.single.9 (a row), .105 (its related list), .129 and .141 (its lookup), .153 and .165 ($ref, 500 0x0),
// .189 ($count of the list counts the aggregate's rows), .177 ($count of a set); open22 row.017 (a $select makes it a read).
test('an aggregate below a row answers every column null, keyed rows keep their key and $ref fails', async (t) => {
  const { get } = await queryRulesApi(t);
  const apply = '$apply=aggregate($count as c)';
  const keyed = (await get(`widgets(${WIDGET(1)})?${apply}`)).json;
  assert.equal(keyed.widgetid, WIDGET(1));
  assert.equal(keyed.name, null);
  assert.equal(keyed.c, undefined);
  assert.match(keyed['@odata.etag'], /^W\//);
  const list = await get(`widgets(${WIDGET(1)})/widget_parts?${apply}`, { prefer: 'odata.include-annotations="*"' });
  assert.equal(list.json['@Microsoft.Dynamics.CRM.totalrecordcount'], -1);
  const [group] = list.json.value;
  assert.deepEqual(
    [group.partid, group.name, group.c, group['c@OData.Community.Display.V1.AttributeName']],
    [null, null, 2, 'partid'],
  );
  const lookup = (await get(`parts(${PART(1)})/widgetid?${apply}`)).json;
  assert.deepEqual([lookup.widgetid, lookup.name, lookup.c, lookup['@odata.etag']], [null, null, 1, undefined]);
  for (const path of [`widgets(${WIDGET(1)})/widget_parts/$ref`, `parts(${PART(1)})/widgetid/$ref`])
    assert.deepEqual(answer(await get(`${path}?${apply}`)), [
      500,
      '0x0',
      'Object reference not set to an instance of an object.',
    ]);
  assert.equal((await get(`widgets(${WIDGET(1)})/widget_parts/$count?${apply}`)).text, '1');
  assert.deepEqual(answer(await get(`widgets/$count?$filter=name eq 'x'&${apply}`)), [
    400,
    SYNTAX,
    "Could not find a property named 'name' on type 'Edm.Int32'.",
  ]);
  const read = (await get(`widgets(${WIDGET(1)})?$select=name&${apply}`)).json;
  assert.deepEqual([read.name, read.c], ['w1', undefined]);
});

// Recorded: open20 account.000 (a linked group is named <table>_<column>) and apply.140 (a row without the link is not
// grouped); open33 group.000 to group.004 (a repeated linked key, a repeated key, a clashing alias); q17 r.1.247 (the
// group columns are translated before the order).
test('linked group keys join their table and repeated keys are refused', async (t) => {
  const { get } = await queryRulesApi(t);
  assert.deepEqual((await get('widgets?$apply=groupby((makerid/region),aggregate($count as n))')).json.value, [
    { n: 2, maker_region: 'North' },
    { n: 1, maker_region: 'South' },
  ]);
  assert.deepEqual((await get('widgets?$apply=groupby((transactioncurrencyid/currencyname))')).json.value, []);
  assert.deepEqual(answer(await get('parts?$apply=groupby((widgetid/name,widgetid/name))')), [
    400,
    '0x80040216',
    'An unexpected error occurred.',
  ]);
  assert.deepEqual(answer(await get('parts?$apply=groupby((name,name))')), [
    400,
    '0x80041130',
    'name is not a unique alias',
  ]);
  assert.deepEqual(answer(await get('parts?$apply=groupby((widgetid/name),aggregate($count as widget_name))')), [
    400,
    '0x80041130',
    'widget_name is not a unique alias',
  ]);
  const ordered = await get('widgets?$apply=groupby((_makerid_value),aggregate($count as c))&$orderby=c desc');
  assert.equal(ordered.json.error.code, '0x80041103');
  assert.match(
    ordered.json.error.message,
    /^'widget' entity doesn't contain attribute with Name = '_makerid_value' and NameMapping = 'Platform'/,
  );
});

// Recorded: open20 apply.159 (a version group is its etag), open19 grouped.013 and open28 full.034 ($filter narrows the
// grouped rows unless $apply filters them), open21 empty.* (an integer aggregate over no value is 0).
test('a version group carries its etag, $filter yields to a filter step, an integer aggregate of nulls is 0', async (t) => {
  const { get } = await queryRulesApi(t, {
    configure: (state) => state.tables.widget.forEach((row, index) => (row.versionnumber = 1000 + index)),
  });
  assert.deepEqual((await get('widgets?$apply=groupby((versionnumber))')).json.value, [
    { '@odata.etag': 'W/"1000"', versionnumber: 1000 },
    { '@odata.etag': 'W/"1001"', versionnumber: 1001 },
    { '@odata.etag': 'W/"1002"', versionnumber: 1002 },
  ]);
  const value = async (query) => (await get(`widgets?${query}`)).json.value;
  assert.deepEqual(await value('$apply=groupby((size),aggregate($count as n))&$filter=size eq 1'), [{ size: 1, n: 1 }]);
  assert.deepEqual(await value('$apply=filter(size eq 3)/groupby((size),aggregate($count as n))&$filter=size eq 1'), [
    { size: 3, n: 2 },
  ]);
  assert.deepEqual(await value('$filter=size eq 1&$apply=aggregate($count as n)'), [{ n: 1 }]);
  // w3 has no qty and no amount: the integer aggregates answer 0, the decimal one nothing.
  for (const method of ['max', 'min', 'sum', 'average'])
    assert.deepEqual(await value(`$apply=filter(name eq 'w3')/aggregate(qty with ${method} as s)`), [{ s: 0 }], method);
  assert.deepEqual(await value("$apply=filter(name eq 'w3')/aggregate(amount with max as s)"), [{}]);
});

// Recorded: q17 p.aggregate.4 and s.apply.apply.13.groupby-text (a group on a text column that is not the primary name shows
// the last of its values in key order: 'ALPHA' beside 'alpha'; on the primary name it shows the first, cov2-cross
// collation-groupby and cov3-cross collation-fetchxml-groupby), p.aggregate.5 and r.2.1395.aggregate (the other groups
// settle a tie of an ordered aggregate, ascending).
test('a text group shows its last value in key order and ordered groups settle ties ascending', async (t) => {
  const { get } = await queryRulesApi(t, {
    configure: (state) => {
      state.tables.widget[0].note = 'alpha';
      state.tables.widget[1].note = 'ALPHA';
      state.tables.widget[2].note = 'w3';
      // Stored newest first, so the order the rows were written in decides nothing.
      state.tables.widget.reverse();
    },
  });
  const grouped = (groups) =>
    get(
      `widgets?${fetchXml(`${groups}<attribute name="widgetid" aggregate="count" alias="n" /><order alias="n" descending="true" />`, ' aggregate="true"')}`,
    );
  assert.deepEqual((await grouped('<attribute name="note" groupby="true" alias="g" />')).json.value, [
    { n: 2, g: 'ALPHA' },
    { n: 1, g: 'w3' },
  ]);
  assert.deepEqual((await get('widgets?$apply=groupby((note),aggregate($count as n))')).json.value, [
    { note: 'ALPHA', n: 2 },
    { note: 'w3', n: 1 },
  ]);
  const ties = await grouped(
    '<attribute name="note" groupby="true" alias="g" /><attribute name="size" groupby="true" alias="s" />',
  );
  assert.deepEqual(ties.json.value, [
    { n: 1, g: 'alpha', s: 1 },
    { n: 1, g: 'ALPHA', s: 3 },
    { n: 1, g: 'w3', s: 3 },
  ]);
});
