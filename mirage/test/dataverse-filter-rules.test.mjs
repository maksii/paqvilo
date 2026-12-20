// @test-kind observation: $filter answers of the direct Dataverse Web API checked against recorded live answers of 2026-12-17 (dec17 runs gaps, open, open5, open13 to open20, q17 and q17w; cited per case), on an invented schema
// How the direct Web API reads, binds and translates a $filter: its refusals by phase, lambda scopes, literal values, and
// which option fault comes first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi } from './support/dataverse-query-rules.mjs';

const names = (res) => res.json.value.map((row) => row.name);
const answer = (res) => [res.status, res.json?.error?.code, res.json?.error?.message];
const withChoices = {
  configure: (state) => {
    state.mappings.widget.fields.tones = {
      dataverseType: 'multiselectpicklist',
      options: [
        { value: 1, label: 'Warm' },
        { value: 2, label: 'Cool' },
      ],
    };
  },
};

const SYNTAX = '0x80060888';
const NOT_SUPPORTED = '0x8006088a';
// [recorded step, $filter, status, code, message]
const FILTER_CASES = [
  ['open14 literal.<integer>.3.', 'qty eq 3.', 400, SYNTAX, "A digit was expected at position 9 in 'qty eq 3.'."],
  ['open15 text.113', 'widget_parts/any(', 400, SYNTAX, 'An identifier was expected at position 17.'],
  ['open15 text.009', 'qty eq *', 400, SYNTAX, "An unsupported query token kind 'Star' was found."],
  ['open18 f.059', 'widget_parts/$count() eq 1', 400, SYNTAX, 'Empty parenthesis not allowed.'],
  ['open14 in.text.open', 'name in (3', 400, SYNTAX, 'Found an unbalanced bracket expression.'],
  [
    'open18 f.081',
    "Microsoft.Dynamics.CRM.In(PropertyName='qty',PropertyName='qty')",
    400,
    SYNTAX,
    'Parameter or entity key names must be unique. There is most likely an error in the model.',
  ],
  [
    'open18 f.061',
    'widget_parts/$count(3) eq 1',
    400,
    SYNTAX,
    'Only $filter and $search query options are allowed within $count.',
  ],
  ['open15 text.111', 'makerid/any()', 400, SYNTAX, 'Any/All may only be used following a collection.'],
  ['open16 t.569', 'cast(qty) eq 3', 400, SYNTAX, 'Cast or IsOf Function must have a type in its arguments.'],
  [
    'open16 t.572',
    "cast(qty,Microsoft.Dynamics.CRM.maker) eq '3'",
    400,
    SYNTAX,
    "Encountered invalid type cast. 'Microsoft.Dynamics.CRM.maker' is not assignable from 'Microsoft.Dynamics.CRM.widget'.",
  ],
  [
    'open19 fn.020',
    'Microsoft.Dynamics.CRM.In(PropertyName=\'kind\',PropertyValues={"a":1})',
    400,
    SYNTAX,
    'Expected literal type token but found token \'{"a":1}\'.',
  ],
  [
    'open15 text.121',
    'widget_parts/ANY()',
    400,
    SYNTAX,
    "Found a Uri function 'ANY' with a parent token. Uri functions cannot have parent tokens.",
  ],
  ['open15 text.078', 'qty', 400, SYNTAX, 'The $filter expression must evaluate to a single boolean value.'],
  [
    'open15 text.116',
    'widget_parts/any(c:c/rank)',
    400,
    SYNTAX,
    'The Any/All query expression must evaluate to a single boolean value.',
  ],
  [
    'open15 text.137',
    "startswith('a',name)",
    405,
    SYNTAX,
    "The left operand as Constant Node 'startswith' is not supported.",
  ],
  [
    'open filter.reversed.decimal',
    '1.5 eq amount',
    405,
    '0x80072501',
    "The left side of the 'Equal' operator must be a property of the entity.",
  ],
  [
    'open filter.reversed.integer',
    '1 eq qty',
    400,
    SYNTAX,
    'The right side of the "Equal" operator must be a constant value.',
  ],
  [
    'open20 fn.020',
    "Microsoft.Dynamics.CRM.In(PropertyName='kind',PropertyValues=widget_parts)",
    501,
    NOT_SUPPORTED,
    'The query node CollectionNavigationNode is not supported',
  ],
  ['open15 text.122', 'widget_parts/$count gt 0', 501, NOT_SUPPORTED, 'The query node Count is not supported'],
  ['gaps query.filter-in-operator', 'qty in (1,2)', 501, NOT_SUPPORTED, 'The query node In is not supported'],
  [
    'open16 t.677',
    'widget_parts/any($it:$it/rank eq 3)',
    400,
    SYNTAX,
    "The range variable '$it' has already been declared.",
  ],
  ['open14 literal.<money>.INF', 'price eq INF', 500, '0x0', 'Value was either too large or too small for a Decimal.'],
  [
    'open17 u.A.lambda',
    'widget_parts/any(c:widget_parts/any())',
    400,
    '0x80040216',
    'entityRelationshipRole for given navigation property not found',
  ],
  ['open14 in.text.one', 'name in (3)', 400, SYNTAX, "String item should be single/double quoted: '3'."],
  // A number literal runs over every character that may belong to it.
  [
    'open16 t.259',
    'amount in (00000000-0000-0000-0000-000000000001)',
    400,
    SYNTAX,
    "Invalid JSON. The value '00000000-0000-0000-0000-000000000001' is not a valid number.",
  ],
  // has has no signature for two single values.
  [
    'open16 t.165, q17 filter.448',
    'qty has 3',
    400,
    SYNTAX,
    "An internal error 'TypePromotionUtils_GetFunctionSignatures_Binary_UnreachableCodepath' occurred.",
  ],
  ['q17w filter.96', "photo eq binary'AA=='", 400, '0x80040203', 'Unknown attribute type: System.Byte[]'],
  [
    'open17 r.121',
    'tones eq 00000000-0000-0000-0000-000000000001',
    400,
    '0x80040203',
    'Passed value should be a valid option value',
  ],
  // A column of the outer row is refused in a comparison inside any/all.
  [
    'open13 place.lambdaOuterFunction',
    'widget_parts/any(c:c/rank eq 3 and qty eq 3)',
    400,
    SYNTAX,
    "'qty' is property of entity 'widgets'. Conditions on property other than current navigation property in any/all is not supported. ",
  ],
  [
    'open13 place.lambdaOuterAll',
    'widget_parts/all(c:qty eq 3)',
    400,
    SYNTAX,
    "'qty' is property of entity 'widgets'. Conditions on property other than current navigation property in any/all is not supported. ",
  ],
];

test('the $filter reader, binder and translation refuse in the platform words', async (t) => {
  const { get } = await queryRulesApi(t, withChoices);
  for (const [step, filter, ...expected] of FILTER_CASES)
    assert.deepEqual(answer(await get(`widgets?$select=name&$filter=${encodeURIComponent(filter)}`)), expected, step);
  // Recorded: open18 apply.alias.
  assert.deepEqual(answer(await get('widgets?$apply=filter(qty eq @p)&@p=3')), [
    501,
    NOT_SUPPORTED,
    'The query node ParameterAlias is not supported',
  ]);
});

// Recorded: open13 place.lambdaOuter and apply.lambdaOuter (startswith), open17 u.X.lambda and r.229 (contains).
test('a text function inside any/all may name a column of the outer row', async (t) => {
  const { get } = await queryRulesApi(t);
  for (const filter of ["widget_parts/any(c:startswith(name,'x'))", "widget_parts/any(c:contains(name,'x'))"]) {
    const res = await get(`widgets?$select=name&$filter=${encodeURIComponent(filter)}`);
    assert.equal(res.status, 200, filter);
    const grouped = await get(`widgets?$apply=filter(${encodeURIComponent(filter)})/aggregate($count as n)`);
    assert.equal(grouped.status, 200, filter);
  }
});

// Recorded: q17w filter.94 (a decimal literal is held to ten places: 1.50000000000000000000001 finds 1.5).
test('a decimal literal with more than ten places is rounded to ten', async (t) => {
  const { get } = await queryRulesApi(t);
  assert.deepEqual(names(await get('widgets?$select=name&$filter=amount eq 1.50000000000000000000001')), ['w1']);
  assert.deepEqual(names(await get('widgets?$select=name&$filter=amount eq 1.5000000001')), []);
});

// Recorded: q17 p.odata.9 (an order by a choices column is refused before $skip), open5 pair.*.skiptoken (a page token
// that is no cookie is refused before any other option of a collection, after a repeated option).
test('the page token comes first, a choices order before $skip', async (t) => {
  const { get } = await queryRulesApi(t, withChoices);
  assert.deepEqual(answer(await get('widgets?$select=name&$orderby=tones,name&$skip=1')), [
    400,
    '0x80050224',
    'GroupBy or OrderBy Query is not supported for MultiSelectPickList Attribute Type.',
  ]);
  assert.deepEqual(answer(await get('widgets?$select=name&$orderby=name&$skip=1')), [
    400,
    SYNTAX,
    'Skip Clause is not supported in CRM',
  ]);
  for (const query of [
    '$nothing=1',
    '$select=none',
    '$apply=nothing',
    '$filter=',
    '$orderby=none',
    '$count=yes',
    '$expand=nothing',
  ])
    assert.deepEqual(answer(await get(`widgets?${query}&$skiptoken=x`)), [400, '0x80040201', 'Malformed XML'], query);
  assert.deepEqual(answer(await get('widgets?$top=1&$top=2&$skiptoken=x')), [
    400,
    SYNTAX,
    "Query option '$top' was specified more than once, but it must be specified at most once.",
  ]);
});
