// QueryExpressionToFetchXml as the platform answers it (dataverse-query-expression.mjs) and the typed reading of its Query
// parameter (dataverse-payload-reader.mjs), over an invented schema of two tables.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryExpressionFetchXml, queryHints, valueText } from '../lib/dataverse-query-expression.mjs';
import { readDataverseBody } from '../lib/dataverse-payload-reader.mjs';
import { assertOperationParameters, platformSignature } from '../lib/dataverse-operation-signatures.mjs';

const COLUMNS = {
  widget: ['widgetid', 'name', 'size', 'createdon', 'parentid'],
  part: ['partid', 'name', 'widget'],
};
const schema = {
  table: (name) => (Object.hasOwn(COLUMNS, name) ? name : null),
  tableMiss: (name) => Object.assign(new Error(`miss ${name}`), { details: { innerCode: '0x80041102' } }),
  primaryKey: (logical) => `${logical}id`,
  column: (logical, attribute) => (COLUMNS[logical]?.includes(attribute) ? 'known' : 'unknown'),
};
const env = {
  schema,
  allColumns: (logical) => [...COLUMNS[logical]].sort(),
  fetchQuery: () => ({ EntityName: 'widget', ColumnSet: { AllColumns: true } }),
};
const HEAD = '<fetch distinct="false" useraworderby="false" no-lock="false" mapping="logical">';
const render = (query) => queryExpressionFetchXml(query, env);
const text = (Value, Type = 'System.String') => ({ Type, Value });
const where = (conditions, extra = {}) => ({
  EntityName: 'widget',
  ColumnSet: { Columns: ['name'] },
  Criteria: { FilterOperator: 'And', Conditions: conditions },
  ...extra,
});
const refusal = (fn) => {
  try {
    fn();
  } catch (error) {
    return { status: error.status, code: error.details?.innerCode, message: error.message };
  }
  assert.fail('expected a refusal');
};

// @test-kind observation: head attribute order, paging and hints follow live open11 qe.head.everything, qe.head.count, qe.head.hints and qe.head.source (2026-12-17)
test('the fetch head writes its attributes in the platform order, with known hints and a count-bound page', () => {
  assert.equal(
    render({
      EntityName: 'widget',
      ColumnSet: { Columns: ['name'] },
      Distinct: true,
      NoLock: true,
      DataSource: 'retained',
      QueryHints: 'recompile,nothing,HASHJOIN',
      PageInfo: { PageNumber: 2, Count: 10, PagingCookie: '', ReturnTotalRecordCount: true },
    }),
    '<fetch distinct="true" datasource="retained" useraworderby="false" no-lock="true" options="Recompile,HashJoin" ' +
      'mapping="logical" page="2" count="10" paging-cookie="" returntotalrecordcount="true">' +
      '<entity name="widget"><attribute name="name" /></entity></fetch>',
  );
  // Another data source is dropped, and a page without a count is not written.
  assert.equal(
    render({ EntityName: 'widget', DataSource: 'other', PageInfo: { PageNumber: 3 } }),
    `${HEAD}<entity name="widget"><attribute name="widgetid" /></entity></fetch>`,
  );
  assert.equal(queryHints('nothing'), '');
});

// @test-kind observation: TopCount limits follow live open11 qe.head.topNegative, qe.head.topNumber, qe.head.topZeroPage (2026-12-17)
test('a top count is bounded and cannot be combined with paging', () => {
  assert.deepEqual(
    refusal(() => render({ EntityName: 'widget', TopCount: -1 })),
    {
      status: 400,
      code: '0x80040203',
      message: 'Expected value between 0 and 5000 inclusive.',
    },
  );
  assert.equal(
    refusal(() => render({ EntityName: 'widget', TopCount: 5, PageInfo: { PagingCookie: 'x' } })).message,
    "The Top.Count = 5 can't be specified with pagingInfo",
  );
  assert.match(render({ EntityName: 'widget', TopCount: 0, PageInfo: { PageNumber: 0, Count: 0 } }), / top="0" /);
});

// @test-kind observation: column sets follow live open11 qe.columns.null, qe.columns.empty, qe.columns.none, qe.columns.all, qe.columns.twice, qe.link.noColumns (2026-12-17)
test('column sets: the primary key by default, every column sorted for AllColumns, none on a link unless named', () => {
  const entity = (columnSet) => render({ EntityName: 'widget', ...columnSet });
  assert.match(entity({}), /<entity name="widget"><attribute name="widgetid" \/><\/entity>/);
  assert.match(entity({ ColumnSet: null }), /<entity name="widget" \/>/);
  assert.match(entity({ ColumnSet: {} }), /<entity name="widget" \/>/);
  assert.match(entity({ ColumnSet: { Columns: [] } }), /<attribute name="widgetid" \/>/);
  assert.match(
    entity({ ColumnSet: { Columns: ['size', 'name', 'size'] } }),
    /<attribute name="size" \/><attribute name="name" \/><\/entity>/,
  );
  assert.match(
    entity({ ColumnSet: { AllColumns: true, Columns: ['name'] } }),
    /<attribute name="createdon" \/><attribute name="name" \/><attribute name="parentid" \/><attribute name="size" \/><attribute name="widgetid" \/>/,
  );
  const link = { LinkToEntityName: 'part', LinkFromAttributeName: 'widgetid', LinkToAttributeName: 'widget' };
  assert.match(
    entity({ ColumnSet: { Columns: ['name'] }, LinkEntities: [link] }),
    /<link-entity name="part" to="widgetid" from="widget" link-type="inner" \/>/,
  );
  assert.equal(refusal(() => entity({ ColumnSet: { Columns: ['Name'] } })).code, '0x80041103');
});

// @test-kind observation: aggregate expressions follow live open11 qe.columns.expression, qe.columns.grouped, qe.columns.aliasOnly (2026-12-17)
test('attribute expressions make an aggregate query: aggregates first, then groupings, and no plain columns', () => {
  const xml = render({
    EntityName: 'widget',
    ColumnSet: {
      Columns: ['name'],
      AttributeExpressions: [
        { AttributeName: 'createdon', Alias: 'm', HasGroupBy: true, DateTimeGrouping: 'Month' },
        { AttributeName: 'size', Alias: 's', AggregateType: 'Sum' },
      ],
    },
  });
  assert.equal(
    xml,
    '<fetch distinct="false" useraworderby="false" no-lock="false" mapping="logical" aggregate="true"><entity name="widget">' +
      '<attribute name="size" alias="s" aggregate="sum" />' +
      '<attribute name="createdon" alias="m" groupby="true" dategrouping="month" usertimezone="false" /></entity></fetch>',
  );
  // An alias alone is no aggregate: the columns stay, the aliased attribute follows them.
  assert.match(
    render({
      EntityName: 'widget',
      ColumnSet: { Columns: ['name'], AttributeExpressions: [{ AttributeName: 'size', Alias: 'z' }] },
    }),
    /^<fetch [^>]*logical"><entity name="widget"><attribute name="name" \/><attribute name="size" alias="z" \/>/,
  );
});

// @test-kind observation: operator value rules follow live open11 qe.operator.*.none/.one/.two and qe.operator.Under.one (2026-12-17)
test('conditions: one value, a value list, no value, Int32 values and the operators FetchXML cannot express', () => {
  const one = where([{ AttributeName: 'name', Operator: 'Equal', Values: [text('a'), text('b')] }]);
  assert.match(render(one), /<filter type="and"><condition attribute="name" operator="eq" value="a" \/><\/filter>/);
  const list = where([{ AttributeName: 'name', Operator: 'In', Values: [text('a'), text('<b>')] }]);
  assert.match(render(list), /operator="in"><value>a<\/value><value>&lt;b&gt;<\/value><\/condition>/);
  assert.equal(
    refusal(() => render(where([{ AttributeName: 'name', Operator: 'Today', Values: [text('a')] }]))).message,
    "Condition operator 'Today' requires that no values are set. Values.Length: 1",
  );
  assert.equal(
    refusal(() => render(where([{ AttributeName: 'createdon', Operator: 'LastXDays', Values: [text('2')] }]))).message,
    "Condition for attribute 'widget.createdon': expected argument(s) of type 'System.Int32' but received 'System.String'.",
  );
  assert.deepEqual(
    refusal(() => render(where([{ AttributeName: 'name', Operator: 'Contains', Values: [text('a')] }]))),
    {
      status: 400,
      code: '0x80041120',
      message: 'Unknown Condition Operator: Contains. FetchXml does not support it',
    },
  );
  assert.equal(
    refusal(() => render(where([{ AttributeName: 'name', Operator: 'NotOn', Values: [text('a')] }]))).message,
    'Unknown Condition Operator: NotOn',
  );
  const under = render(where([{ AttributeName: 'parentid', Operator: 'Under', Values: [text('x')] }]));
  assert.match(under, / options="MaxRecursion" /);
});

// @test-kind observation: entity names, column comparisons and empty parts follow live open11 qe.condition.entity*, qe.condition.compare*, qe.condition.empty, qe.filter.empty (2026-12-17)
test('a condition names a link by alias, compares columns with valueof, and empty parts are left out', () => {
  const link = {
    LinkToEntityName: 'part',
    LinkFromAttributeName: 'widgetid',
    LinkToAttributeName: 'widget',
    EntityAlias: 'p',
  };
  const query = where(
    [
      { EntityName: 'p', AttributeName: 'name', Values: [text('a')] },
      {},
      { EntityName: 'widget', AttributeName: 'size', Operator: 'Null' },
    ],
    { LinkEntities: [link] },
  );
  assert.match(
    render(query),
    /<filter type="and"><condition attribute="name" operator="eq" entityname="p" value="a" \/><condition attribute="size" operator="null" \/><\/filter><link-entity name="part" to="widgetid" from="widget" link-type="inner" alias="p" \/>/,
  );
  assert.equal(refusal(() => render(where([{ EntityName: 'q', AttributeName: 'name' }]))).code, '0x80041108');
  const compare = where([{ AttributeName: 'name', CompareColumns: true, Values: [text('size')] }]);
  assert.match(render(compare), /<condition attribute="name" operator="eq" valueof="size" \/>/);
  assert.equal(
    refusal(() => render(where([{ AttributeName: 'name', CompareColumns: true, Values: [text('a'), text('b')] }])))
      .message,
    'Invalid number of values "2" supplied for the condition',
  );
  assert.match(
    render(where([], { Criteria: { FilterOperator: 'Or', Conditions: [] } })),
    /<attribute name="name" \/><\/entity>/,
  );
});

// @test-kind observation: value typing follows live open11 qe.value.* (2026-12-17)
test('condition values convert as the CLR type they name', () => {
  assert.equal(valueText(text('true', 'System.Boolean')), '1');
  assert.equal(valueText(text('1.50', 'System.Decimal')), '1.5');
  assert.equal(
    valueText(text('AABBCCDD-0000-0000-0000-000000000001', 'System.Guid')),
    '{aabbccdd-0000-0000-0000-000000000001}',
  );
  assert.equal(valueText(text('2026-01-02T03:04:05+02:00', 'System.DateTime')), '2026-01-02T01:04:05.0000000+00:00');
  assert.equal(valueText(text('2026-01-02', 'System.DateTime')), '2026-01-02T00:00:00.0000000+00:00');
  assert.equal(valueText({ Type: 'System.String' }), null);
  assert.deepEqual(
    refusal(() => valueText(text('1', 'Int32'))),
    {
      status: 400,
      code: '0x80060888',
      message: "'Int32' is not a valid type.",
    },
  );
  assert.deepEqual(
    refusal(() => valueText({ Value: 'a' })),
    {
      status: 500,
      code: '0x0',
      message: 'Object reference not set to an instance of an object.',
    },
  );
  assert.equal(
    refusal(() => valueText(text('x', 'System.Int32'))).message,
    'Input string was not in a correct format.',
  );
  assert.equal(
    refusal(() => valueText(text('1', 'Microsoft.Xrm.Sdk.OptionSetValue'))).message,
    "Invalid cast from 'System.String' to 'Microsoft.Xrm.Sdk.OptionSetValue'.",
  );
  // An attribute keeps ' and writes line breaks as references; a plain string item is no value.
  assert.match(render(where([{ AttributeName: 'name', Values: [text(`a'b"\n`)] }])), /value="a'b&quot;&#xA;"/);
  assert.match(
    render(where([{ AttributeName: 'name', Values: ['a'] }])),
    /<condition attribute="name" operator="eq" \/>/,
  );
});

// @test-kind observation: links follow live open11 qe.link.*, qe.join.* and fx.link.neither (2026-12-17)
test('links: join names, the any/all filter link first in its filter, and a link without columns to join on', () => {
  const link = (extra) => ({
    LinkToEntityName: 'part',
    LinkFromAttributeName: 'widgetid',
    LinkToAttributeName: 'widget',
    ...extra,
  });
  assert.match(render(where([], { LinkEntities: [link({ JoinOperator: 'NotAny' })] })), /link-type="not any"/);
  assert.match(render(where([], { LinkEntities: [link({ JoinOperator: 'Natural' })] })), /link-type="natural"/);
  const anyAll = render({
    EntityName: 'widget',
    ColumnSet: { Columns: ['name'] },
    Criteria: {
      Conditions: [{ AttributeName: 'size', Operator: 'NotNull' }],
      AnyAllFilterLinkEntity: link({ JoinOperator: 'Any' }),
    },
  });
  assert.match(
    anyAll,
    /<filter type="and"><link-entity name="part" to="widgetid" from="widget" link-type="any" \/><condition attribute="size"/,
  );
  assert.deepEqual(
    refusal(() => render({ EntityName: 'widget', Criteria: { AnyAllFilterLinkEntity: link({}) } })),
    {
      status: 400,
      code: '0x80040216',
      message: 'Invalid Join Type For AnyAllFilterLinkEntity should be Any/NotAny/All/NotAll was Inner',
    },
  );
  assert.equal(
    refusal(() => render(where([], { LinkEntities: [{ LinkToEntityName: 'part' }] }))).message,
    'No system many-to-many relationship exists between widget and part.  If attempting to link through a custom many-to-many relationship ensure that you provide the from and to attributes.',
  );
  assert.equal(
    refusal(() => render(where([], { LinkEntities: [link({ LinkToEntityName: 'none' })] }))).code,
    '0x80041102',
  );
});

// @test-kind observation: QueryByAttribute, FetchExpression and sub queries follow live open11 qe.by.*, qe.sub.columns and open10 qe.fetch (2026-12-17)
test('QueryByAttribute becomes Equal conditions, FetchExpression converts its text, a sub query follows the links', () => {
  const by = {
    '@odata.type': 'Microsoft.Dynamics.CRM.QueryByAttribute',
    EntityName: 'widget',
    Attributes: ['name'],
    Values: [text('a')],
  };
  assert.match(
    render(by),
    /<attribute name="widgetid" \/><filter type="and"><condition attribute="name" operator="eq" value="a" \/><\/filter>/,
  );
  assert.deepEqual(
    refusal(() => render({ ...by, Values: [null] })),
    {
      status: 400,
      code: '0x8004110f',
      message:
        'QueryByAttribute must specify a non-empty value array with the same number of elements as in the attributes array.',
    },
  );
  assert.equal(refusal(() => render({ ...by, Attributes: [] })).code, '0x80041110');
  assert.match(
    render({ '@odata.type': '#Microsoft.Dynamics.CRM.FetchExpression', Query: '<fetch/>' }),
    /<attribute name="createdon" \/>/,
  );
  assert.equal(
    render({ EntityName: 'widget', ColumnSet: null, SubQueryExpression: { EntityName: 'part', ColumnSet: null } }),
    `${HEAD}<entity name="widget">${HEAD}<entity name="part" /></fetch></entity></fetch>`,
  );
});

const queryCall = (Query) => {
  const signature = platformSignature({ name: 'QueryExpressionToFetchXml', kind: 'action', binding: 'unbound' });
  const payload = readDataverseBody(Buffer.from(JSON.stringify({ Query })), 'application/json', { set: '' });
  return () =>
    assertOperationParameters(signature, {
      method: 'POST',
      route: { kind: 'function', name: 'QueryExpressionToFetchXml' },
      url: new URL('https://org.example.test/api/data/v9.2/QueryExpressionToFetchXml'),
      payload,
      now: 0,
    });
};
const head = (fn) =>
  refusal(fn)
    .message.split('\r\n')[0]
    .replace(/^.*InnerException : Microsoft\.OData\.ODataException: /, '');

// @test-kind observation: the typed Query reading follows live open10 qe.untyped, qe.base, qe.typeOnly and open11 qe.unknownProperty, qe.value.null, qe.condition.nullValues, qe.filter.number (2026-12-17)
test('the Query is read as the derived type it names, and its members are typed', () => {
  const qe = (body) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.QueryExpression', EntityName: 'widget', ...body });
  assert.doesNotThrow(queryCall(qe({ ColumnSet: { Columns: ['name'] } })));
  assert.equal(
    head(queryCall({ EntityName: 'widget' })),
    "The property 'EntityName' does not exist on type 'Microsoft.Dynamics.CRM.QueryBase'. Make sure to only use property names that are defined by the type.",
  );
  assert.equal(
    refusal(queryCall({ '@odata.type': 'Microsoft.Dynamics.CRM.QueryExpression' })).message,
    "Required field 'Query' is missing for RequestName='QueryExpressionToFetchXml'",
  );
  assert.equal(
    head(queryCall(qe({ Nothing: 1 }))),
    "The property 'Nothing' does not exist on type 'Microsoft.Dynamics.CRM.QueryExpression'. Make sure to only use property names that are defined by the type.",
  );
  const condition = (item) => qe({ Criteria: { Conditions: [{ AttributeName: 'name', ...item }] } });
  assert.equal(
    head(queryCall(condition({ Values: [{ Type: 'System.String', Value: null }] }))),
    "A null value was found for the property named 'Value', which has the expected type 'Edm.String[Nullable=False]'. The expected type 'Edm.String[Nullable=False]' does not allow null values.",
  );
  assert.equal(
    head(queryCall(condition({ Values: null }))),
    "A null value was found for the property named 'Values', which has the expected type 'Collection(Microsoft.Dynamics.CRM.Object)[Nullable=True]'. The expected type 'Collection(Microsoft.Dynamics.CRM.Object)[Nullable=True]' cannot be null but it can have null values.",
  );
  assert.equal(
    head(queryCall(qe({ Criteria: { FilterOperator: 1 } }))),
    "Cannot read the value '1' as a quoted JSON string value.",
  );
});
