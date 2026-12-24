// The rows an organization service answers over SOAP, beside the Web API's: which columns are in Attributes, their labels in
// FormattedValues, and the values of a date column a query groups by.
// @test-kind observation: recorded 2026-12-22, two runs: Retrieve, RetrieveMultiple and FetchExpression over SOAP with filled and empty columns, date groupings over SOAP and the Web API, and text functions compared with true and false; an invented table
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { attributesOf, faultText, reference, soapSession, typed } from './support/soap-session.mjs';

const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const COLUMNS = ['x_name', 'x_int', 'x_money', 'x_when', 'x_pick', 'x_parent'];
let session, parent, full;
before(async () => {
  session = await soapSession({
    columns: [
      ['x_when', 'datetime', '<Format>datetime</Format><Behavior>1</Behavior>'],
      [
        'x_pick',
        'picklist',
        '<optionset><OptionSetType>picklist</OptionSetType><options><option value="1"><labels><label description="Open" languagecode="1033"/></labels></option></options></optionset>',
      ],
    ],
  });
  parent = await session.create({ x_name: 'Contoso' });
  full = await session.create({
    x_name: 'Fabrikam',
    x_int: 5,
    x_money: 12.5,
    x_when: '2026-01-15T10:00:00Z',
    x_pick: 1,
    'x_parent@odata.bind': `/x_items(${parent})`,
  });
});
after(() => session.close());

const labelsOf = (xml) => {
  const [, inner] = /<a:FormattedValues>(.*?)<\/a:FormattedValues>/s.exec(xml);
  return Object.fromEntries(
    [...inner.matchAll(/<b:key>([^<]+)<\/b:key><b:value>([^<]*)<\/b:value>/g)].map((item) => item.slice(1)),
  );
};
const execute = async (name, parameters) => {
  const answer = await session.execute(name, parameters);
  assert.equal(answer.status, 200, faultText(answer.xml));
  return answer.xml;
};
const columnSet = (names) =>
  `<a:AllColumns>${names === true}</a:AllColumns><a:Columns>${(names === true ? [] : names).map((name) => `<f:string>${name}</f:string>`).join('')}</a:Columns>`;
const retrieve = (id, names) =>
  execute('Retrieve', { Target: reference('x_item', id), ColumnSet: typed('a:ColumnSet', columnSet(names)) });
const fetchXml = (xml) =>
  execute('RetrieveMultiple', {
    Query: typed('a:FetchExpression', `<a:Query>${xml.replaceAll('<', '&lt;').replaceAll('"', '&quot;')}</a:Query>`),
  });
const fetchRow = (id, names) =>
  fetchXml(
    `<fetch><entity name="x_item">${names === true ? '<all-attributes/>' : names.map((name) => `<attribute name="${name}"/>`).join('')}<filter><condition attribute="x_itemid" operator="eq" value="${id}"/></filter></entity></fetch>`,
  );
const queryRow = (id, names) =>
  execute('RetrieveMultiple', {
    Query: typed(
      'a:QueryExpression',
      `<a:ColumnSet>${columnSet(names)}</a:ColumnSet><a:Criteria><a:Conditions><a:ConditionExpression><a:AttributeName>x_itemid</a:AttributeName><a:Operator>Equal</a:Operator><a:Values><f:anyType i:type="e:guid">${id}</f:anyType></a:Values></a:ConditionExpression></a:Conditions><a:FilterOperator>And</a:FilterOperator><a:Filters/></a:Criteria><a:Distinct>false</a:Distinct><a:EntityName>x_item</a:EntityName><a:LinkEntities/><a:Orders/><a:PageInfo><a:Count>0</a:Count><a:PageNumber>0</a:PageNumber><a:PagingCookie i:nil="true"/><a:ReturnTotalRecordCount>false</a:ReturnTotalRecordCount></a:PageInfo><a:NoLock>false</a:NoLock>`,
    ),
  });
const READS = { Retrieve: retrieve, FetchExpression: fetchRow, QueryExpression: queryRow };

test('a column without a value is absent from Attributes, and the key comes back unasked', async () => {
  for (const [name, read] of Object.entries(READS)) {
    const named = await read(parent, COLUMNS.slice(1));
    assert.deepEqual(Object.keys(attributesOf(named)), ['x_itemid'], name);
    assert.deepEqual(labelsOf(named), {}, name);
    const all = await read(parent, true);
    const [, attributes] = /<a:Attributes>(.*?)<\/a:Attributes>/s.exec(all);
    assert.doesNotMatch(attributes, /<b:value i:nil/, name);
    const present = Object.keys(attributesOf(all));
    for (const column of COLUMNS.slice(1)) assert.equal(present.includes(column), false, `${name} ${column}`);
    assert.ok(present.includes('x_name') && present.includes('x_itemid'), name);
  }
});

test('FormattedValues has the label of each typed column and the name of a lookup, and money brings its currency', async () => {
  for (const [name, read] of Object.entries(READS)) {
    const xml = await read(full, COLUMNS);
    assert.deepEqual(
      Object.keys(attributesOf(xml)).sort((a, b) => a.localeCompare(b)),
      ['transactioncurrencyid', 'x_itemid', ...COLUMNS].sort((a, b) => a.localeCompare(b)),
      name,
    );
    const { transactioncurrencyid, ...labels } = labelsOf(xml);
    assert.ok(transactioncurrencyid, name);
    assert.deepEqual(
      labels,
      { x_int: '5', x_money: '$12.50', x_when: '1/15/2026 10:00 AM', x_pick: 'Open', x_parent: 'Contoso' },
      name,
    );
  }
});

test('a fiscal period is text, a fiscal year a number, both labelled with the fiscal year, over SOAP and the Web API', async () => {
  for (const [grouping, type, value, label] of [
    ['fiscal-period', 'string', '2026-01', 'Quarter 1 FY2026'],
    ['fiscal-year', 'int', 2026, 'FY2026'],
    ['year', 'int', 2026, '2,026'],
    ['quarter', 'int', 1, '1'],
    ['month', 'int', 1, '1'],
    ['week', 'int', 3, '3'],
    ['day', 'int', 15, '15'],
  ]) {
    const query = `<fetch aggregate="true"><entity name="x_item"><attribute name="x_itemid" aggregate="count" alias="rows"/><attribute name="x_when" groupby="true" dategrouping="${grouping}" alias="part"/></entity></fetch>`;
    const entities = [...(await fetchXml(query)).matchAll(/<a:Entity>.*?<\/a:Entity>/gs)].map(([xml]) => xml);
    const dated = entities.filter((xml) => xml.includes('<b:key>part</b:key>'));
    assert.deepEqual([entities.length, dated.length], [2, 1], `${grouping}: the group without a date has no alias`);
    assert.match(dated[0], new RegExp(`<a:Value i:type="c:${type}">${value}</a:Value>`), grouping);
    assert.equal(labelsOf(dated[0]).part, label, grouping);
    const web = await session.call(`x_items?fetchXml=${encodeURIComponent(query)}`, {
      headers: { prefer: 'odata.include-annotations="*"' },
    });
    const rows = web.body.value.filter((row) => Object.hasOwn(row, 'part'));
    assert.equal(web.body.value.length, 2, grouping);
    assert.deepEqual(
      rows.map((row) => [row.part, row[`part${FORMATTED}`]]),
      [[value, label]],
      grouping,
    );
  }
});

test('a comparison of a text function with true or false is ignored', async () => {
  const names = async (filter, set = 'x_items', column = 'x_name') => {
    const answer = await session.call(
      `${set}?$select=${column}&$orderby=${column}&$filter=${encodeURIComponent(filter)}`,
    );
    assert.equal(answer.status, 200, filter);
    return answer.body.value.map((row) => row[column]);
  };
  for (const call of ["startswith(x_name,'FAB')", "endswith(x_name,'KAM')", "contains(x_name,'BRI')"]) {
    for (const comparison of ['', ' eq true', ' eq false', ' ne true', ' ne false'])
      assert.deepEqual(await names(call + comparison), ['Fabrikam'], call + comparison);
    assert.deepEqual(await names(`not ${call}`), ['Contoso'], `not ${call}`);
  }
  assert.deepEqual(await names("not startswith(x_code,'A')"), ['Contoso', 'Fabrikam'], 'a row without a value too');
  // The view of all activities filters as the activity's own table does.
  for (const body of [{ subject: 'Call Contoso', description: 'Prices' }, { subject: 'Visit Fabrikam' }])
    assert.equal((await session.call('tasks', { method: 'POST', body })).status, 204);
  for (const set of ['tasks', 'activitypointers']) {
    const subjects = (filter) => names(filter, set, 'subject');
    assert.deepEqual(await subjects("contains(description,'price') eq false"), ['Call Contoso'], set);
    assert.deepEqual(await subjects("not contains(description,'price')"), ['Visit Fabrikam'], set);
  }
});
