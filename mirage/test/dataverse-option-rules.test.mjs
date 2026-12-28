// @test-kind observation: Dataverse Web API v9.2 query option names, row options, page sizes and reference paging, recorded 2026-12-17 (runs open7, open8, open21, open22, open24; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, WIDGET, PART } from './support/dataverse-query-rules.mjs';

const ROW = `widgets(${WIDGET(1)})`;
// The answer with the service root left out of its JSON, as the recordings show it.
async function rulesApi(t, options) {
  const { get, base } = await queryRulesApi(t, options);
  const read = async (path, headers) => {
    const answer = await get(path, headers);
    return { ...answer, json: answer.json && JSON.parse(answer.text) };
  };
  return { get: read, base };
}
const errorOf = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
const NOT_SUPPORTED = 'The query parameter [REDACTED] is not supported';
const twice = (name) => `Query option '${name}' was specified more than once, but it must be specified at most once.`;

// open21 option.000-.023, open24 empty.000-.015
test('blank, padded, unknown, repeated and empty query option names', async (t) => {
  const { get } = await rulesApi(t);
  // A blank $skiptoken is no token, a space is a malformed one.
  assert.equal((await get('widgets?$skiptoken=')).json.value.length, 3);
  assert.deepEqual(errorOf(await get('widgets?$skiptoken=%20')), [400, '0x80040201', 'Malformed XML']);
  // A blank $deltatoken starts tracking; $expand is still read, $orderby is not.
  const delta = await get('widgets?$deltatoken=&$select=name');
  assert.equal(delta.json['@odata.context'].endsWith('$metadata#widgets(name)/$delta'), true);
  assert.match(delta.json['@odata.deltaLink'], /widgets\?\$select=name&\$deltatoken=\d+%21/);
  for (const query of ['$deltatoken=%20', '$deltatoken=&$orderby=%23', '$deltatoken=&$skiptoken='])
    assert.ok((await get(`widgets?${query}`)).json['@odata.deltaLink'], query);
  assert.deepEqual(errorOf(await get('widgets?$deltatoken=&$expand=%23')), [
    400,
    '0x80060888',
    "Syntax error: character '#' is not valid at position 0 in '#'.",
  ]);
  // $count is trimmed but its case is kept.
  assert.equal((await get('widgets?$count=%20false')).json['@odata.count'], undefined);
  assert.equal((await get('widgets?$count=true%20%20')).json['@odata.count'], 3);
  assert.deepEqual(errorOf(await get('widgets?$count=%20TRUE')), [
    400,
    '0x80060888',
    "' TRUE' is not a valid count option.",
  ]);
  // Names outside the supported set, other cases of a known name and empty names are refused.
  for (const query of ['$id=x&$top=x', '$format=x', '$Filter=x', '$FILTER=x', '$top=1&', '=1', '='])
    assert.deepEqual(errorOf(await get(`widgets?${query}`)), [400, '0x80060888', NOT_SUPPORTED], query);
  for (const path of [
    'widgets/$count?x=&',
    `${ROW}?$select=name&`,
    `${ROW}?&$select=name`,
    `${ROW}/widget_parts/$count?&x=1`,
  ])
    assert.deepEqual(errorOf(await get(path)), [400, '0x80060888', NOT_SUPPORTED], path);
  assert.equal((await get('widgets/$count?')).text.replace(/^\uFEFF/, ''), '3');
  assert.equal((await get('WhoAmI?&x=1')).status, 200);
  // A name repeated before routing answers the routing body; a repeated OData option answers the OData error.
  for (const [path, name] of [
    ['widgets?x=1&x=2', 'x'],
    ['widgets?@a=1&@a=2', '@a'],
    ['widgets?$nope=1&$nope=1', '$nope'],
    ['widgets?&=', ''],
    [`${ROW}/name?&`, ''],
  ]) {
    const answer = await get(path);
    assert.equal(answer.status, 400, path);
    assert.deepEqual(
      Object.keys(answer.json),
      ['Message', 'ExceptionMessage', 'ExceptionType', 'StackTrace', 'ErrorCode'],
      path,
    );
    assert.equal(answer.json.ErrorCode, '0x80060888', path);
    assert.equal(answer.json.Message, twice(name), path);
    assert.equal(answer.json.ExceptionType, 'Microsoft.OData.ODataException', path);
  }
  for (const [query, name] of [
    ['$top=1&$top=2&$levels=1', '$top'],
    ['$select=&$select=', '$select'],
    ['$skiptoken=&$skiptoken=', '$skiptoken'],
  ])
    assert.deepEqual(errorOf(await get(`widgets?${query}`)), [400, '0x80060888', twice(name)], query);
});

// open22 row.000-.049
test('a row read ignores the list options it cannot use and still checks the others', async (t) => {
  const { get } = await rulesApi(t);
  const row = (query) => get(`${ROW}?$select=name&${query}`);
  for (const query of [
    "$filter=name eq 'none'",
    '$orderby=name desc',
    '$top=1',
    '$count=true',
    '$apply=aggregate($count as n)',
    '$apply=groupby((name))',
    '$apply=aggregate(name with sum as s)',
    '$skiptoken=',
    '$deltatoken=',
    'fetchXml=x',
    'savedQuery=x',
  ]) {
    const answer = await row(query);
    assert.equal(answer.status, 200, query);
    assert.equal(answer.json.name, 'w1', query);
    assert.equal(answer.json['@odata.context'], '$metadata#widgets(name)/$entity', query);
  }
  for (const [query, status, code, message] of [
    ["$filter=tolower(name) eq 'x'", 501, '0x8006088a', 'The "tolower" function isn\'t supported.'],
    [
      '$filter=none eq 1',
      400,
      '0x80060888',
      "Could not find a property named 'none' on type 'Microsoft.Dynamics.CRM.widget'.",
    ],
    ['$top=0', 400, '0x80060888', 'Invalid value for $top query option.'],
    [
      '$top=-1',
      400,
      '0x80060888',
      "Invalid value '-1' for $top query option found. The $top query option requires a non-negative integer value.",
    ],
    [
      '$top=9999999999',
      400,
      '0x80060888',
      "The limit of '2147483647' for Top query has been exceeded. The value from the incoming request is '9999999999'.",
    ],
    ['$apply=compute(qty as x)', 405, '0x80040315', 'Transformation kind Compute is not supported.'],
    ['$compute=qty as x', 400, '0x80060888', NOT_SUPPORTED],
    ['$index=1', 400, '0x80060888', NOT_SUPPORTED],
    ['$search=', 400, '0x80060888', NOT_SUPPORTED],
    ['$skip=0', 400, '0x80060888', 'Skip Clause is not supported in CRM'],
    ['$skip=', 400, '0x80060888', "The value for OData query '$skip' cannot be empty."],
    ['$skip=1&$filter=%23', 400, '0x80060888', "Syntax error: character '#' is not valid at position 0 in '#'."],
    [
      '$apply=x&$orderby=%23',
      400,
      '0x80060888',
      "'aggregate|filter|groupby|compute|expand' expected at position 0 in 'x'.",
    ],
    ['$nope=1&$filter=%23', 400, '0x80060888', NOT_SUPPORTED],
    ['$top=&$filter=%23', 400, '0x80060888', "The value for OData query '$top' cannot be empty."],
    ['$filter=&$select=%23', 400, '0x80060888', twice('$select')],
  ])
    assert.deepEqual(errorOf(await row(query)), [status, code, message], query);
});

// open8 place.*.1.5, place.entityKey.1.5, place.invalid.1.5
test('a page size that is not a 32-bit integer is refused before routing, except for an unknown set or an unclosed key', async (t) => {
  const { get } = await rulesApi(t);
  const prefer = { prefer: 'odata.maxpagesize=1.5' };
  for (const path of [
    `${ROW}/name/$value`,
    `${ROW}/widget_parts/$count`,
    'widgets?$apply=groupby((name))',
    `${ROW}/none`,
    'RetrieveVersion()',
    "EntityDefinitions(LogicalName='widget')/Attributes?$select=LogicalName",
  ])
    assert.deepEqual(
      errorOf(await get(path, prefer)),
      [405, '0x80060888', 'Prefer Odata.maxpagesize value should be 32 bit integer.'],
      path,
    );
  assert.deepEqual(errorOf(await get('nones(1)', prefer)), [
    404,
    '0x80060888',
    "Resource not found for the segment 'nones'.",
  ]);
  assert.deepEqual(errorOf(await get('widgets(', prefer)), [400, '0x80060888', 'Bad Request - Error in query syntax.']);
});

// open7 place.children.1, open8 links.children.plain.1(.next), links.children.ordered.1
test('pages of related rows and of their references carry a cookie that names the parent', async (t) => {
  const { get, base } = await rulesApi(t);
  const prefer = { prefer: 'odata.maxpagesize=1' };
  const cookie = (link) => decodeURIComponent(decodeURIComponent(new URL(link, base).searchParams.get('$skiptoken')));
  const parent = `parentEntityId="${WIDGET(1)}" parentAttributeName="widgetid" parentEntityObjectTypeCode="`;

  const related = await get(`${ROW}/widget_parts?$select=name`, prefer);
  assert.deepEqual(Object.keys(related.json), ['@odata.context', 'value', '@odata.nextLink']);
  assert.deepEqual(
    related.json.value.map((part) => part.name),
    ['p1'],
  );
  assert.ok(related.json['@odata.nextLink'].startsWith(`${ROW}/widget_parts?$select=name&$skiptoken=`));
  assert.ok(cookie(related.json['@odata.nextLink']).includes(parent));

  // A page of references names its next page before the references.
  const refs = await get(`${ROW}/widget_parts/$ref`, prefer);
  assert.deepEqual(Object.keys(refs.json), ['@odata.context', '@odata.nextLink', 'value']);
  assert.equal(refs.json['@odata.context'], '$metadata#Collection($ref)');
  assert.deepEqual(refs.json.value, [{ '@odata.id': `parts(${PART(1)})` }]);
  assert.ok(cookie(refs.json['@odata.nextLink']).includes(parent));
  const followed = await get(refs.json['@odata.nextLink'], prefer);
  assert.deepEqual(followed.json.value, [{ '@odata.id': `parts(${PART(2)})` }]);
  assert.equal(Object.hasOwn(followed.json, '@odata.nextLink'), false);

  const ordered = await get(`${ROW}/widget_parts/$ref?$orderby=name desc`, prefer);
  assert.deepEqual(ordered.json.value, [{ '@odata.id': `parts(${PART(2)})` }]);
  assert.ok(ordered.json['@odata.nextLink'].startsWith(`${ROW}/widget_parts/$ref?$orderby=name%20desc&$skiptoken=`));
  assert.ok(cookie(ordered.json['@odata.nextLink']).includes('<name last="p2" first="p2" />'));
});

// open21 ref.000, open22 ref.012-.020, items.006, items.009, open24 nested.000-.005
test('references below an expansion: none in a list, refused below a lookup of a list, read on a row', async (t) => {
  const USER = '90000000-0000-4000-8000-000000000001';
  const { get } = await rulesApi(t, {
    configure: (s) => {
      s.tables.systemuser = [{ systemuserid: USER, fullname: 'Una' }];
      s.tables.widget[0].createdby = USER;
      for (const part of s.tables.part) part.createdby = USER;
    },
  });
  // A reference to a user is empty beside the lookup value.
  const user = await get("widgets?$select=name&$filter=name eq 'w1'&$expand=createdby/$ref,makerid/$ref");
  assert.equal(
    user.json['@odata.context'],
    '$metadata#widgets(name,createdby,makerid,createdby/$ref(),makerid/$ref())',
  );
  assert.equal(user.json.value[0]._createdby_value, USER);
  assert.equal(user.json.value[0].createdby, null);
  assert.deepEqual(user.json.value[0].makerid, { '@odata.id': `makers(${user.json.value[0]._makerid_value})` });

  // Below a collection the platform writes the reference it holds itself.
  const held = await get(
    "widgets?$select=name&$filter=name eq 'w1'&$expand=widget_parts($select=name;$expand=widgetid/$ref,createdby/$ref)",
  );
  const part = held.json.value[0].widget_parts[0];
  assert.deepEqual(part.widgetid, { widgetid: WIDGET(1), __DisplayName__: 'w1', IsReferencedQueryCall: true });
  assert.equal(part.createdby, null);

  // Below the lookup of a list a reference cannot be cast; a row reads it.
  const cast =
    "Unable to cast object of type 'Microsoft.OData.UriParser.ExpandedReferenceSelectItem' to type 'Microsoft.OData.UriParser.ExpandedNavigationSelectItem'.";
  for (const path of [
    "parts?$filter=name eq 'p1'&$select=name&$expand=widgetid($expand=makerid/$ref)",
    "parts?$filter=name eq 'p1'&$select=name&$expand=widgetid($select=name;$expand=makerid/$ref)",
    'makers?$select=name&$expand=maker_widgets($expand=widget_parts/$ref,makerid($select=name))',
  ])
    assert.deepEqual(errorOf(await get(path)), [500, '0x0', cast], path);
  const row = await get(`parts(${PART(1)})?$select=name&$expand=widgetid($expand=makerid/$ref)`);
  assert.equal(row.json['@odata.context'], '$metadata#parts(name,widgetid(makerid/$ref()))/$entity');
  assert.deepEqual(
    errorOf(
      await get(
        `parts(${PART(1)})?$select=name&$expand=widgetid($select=name;$expand=makerid/$ref,transactioncurrencyid)`,
      ),
    ),
    [400, '0x80060888', 'The navigation properties are not supported with $select clause'],
  );

  // The references of a collection below a list are read as none, with a link to them.
  const none = await get(
    "makers?$select=name&$filter=name eq 'Acme'&$expand=maker_widgets($expand=widget_parts/$ref;$select=name)",
  );
  assert.equal(
    none.json['@odata.context'],
    '$metadata#makers(name,maker_widgets(name,widget_parts,widget_parts/$ref()))',
  );
  assert.deepEqual(
    none.json.value[0].maker_widgets.map((widget) => widget.widget_parts),
    [[], []],
  );
});
