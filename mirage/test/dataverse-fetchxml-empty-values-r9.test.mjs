// @test-kind observation: Dataverse Web API v9.2 FetchXML empty, missing and blank condition values and Boolean literals, recorded 2026-12-19 (run cov9-fetchxml 1797673518406; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, conditionPath, fetchXml, MAKER } from './support/dataverse-query-rules.mjs';

const ALL = { Prefer: 'odata.include-annotations="*"' };
const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';
const refusal = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
const names = async (get, attribute, operator, value) => {
  const answer = await get(conditionPath(attribute, operator, value), ALL);
  assert.equal(answer.status, 200, `${attribute} ${operator} ${value}: ${answer.text}`);
  return answer.json.value.map((row) => row.name);
};
const withFlag = (s) => {
  s.mappings.widget.fields.flag = { dataverseType: 'bit' };
  for (const [index, row] of s.tables.widget.entries()) row.flag = index === 0;
};
const toQuery = (body) =>
  `FetchXmlToQueryExpression(FetchXml=@x)?@x=${encodeURIComponent(`'<fetch><entity name="widget"><attribute name="name"/><filter>${body}</filter></entity></fetch>'`)}`;

// empty-value-typed-columns.{integer,decimal,money,choice}.{eq,ne,gt}.empty, .in.{empty,empty-and-control}.
test('an empty value is a null parameter: no row equals it, a not-equal takes the null rows', async (t) => {
  const { get } = await queryRulesApi(t);
  assert.deepEqual(await names(get, 'qty', 'eq', ''), []);
  assert.deepEqual(await names(get, 'qty', 'gt', ''), []);
  assert.deepEqual(await names(get, 'qty', 'ne', ''), ['w3']);
  assert.deepEqual(await names(get, 'amount', 'ne', ''), ['w3']);
  assert.deepEqual(await names(get, 'price', 'eq', ''), []);
  assert.deepEqual(await names(get, 'kind', 'ne', ''), []);
  assert.deepEqual(await names(get, 'qty', 'in', ['']), []);
  assert.deepEqual(await names(get, 'qty', 'in', ['', '1']), ['w1']);
});

// empty-value-typed-columns.boolean.{eq,ne,in}.empty, boolean-literal-case.{eq,in}.{True,FALSE,spaced-true}.
test('a Yes/No value reads in any letter case and trimmed; an empty one is a null parameter', async (t) => {
  const { get } = await queryRulesApi(t, { configure: withFlag });
  assert.deepEqual(await names(get, 'flag', 'eq', 'True'), ['w1']);
  assert.deepEqual(await names(get, 'flag', 'eq', 'FALSE'), ['w2', 'w3']);
  assert.deepEqual(await names(get, 'flag', 'in', [' true ']), ['w1']);
  assert.deepEqual(await names(get, 'flag', 'eq', ''), []);
  assert.deepEqual(await names(get, 'flag', 'in', ['', '1']), ['w1']);
  const yes = await get(conditionPath('flag', 'eq', 'yes'), ALL);
  assert.deepEqual(refusal(yes), [
    400,
    '0x80040203',
    "An exception System.FormatException was thrown while trying to convert input value '[REDACTED]' to attribute 'widget.flag'. Expected type of attribute value: System.Boolean. Exception raised: The string 'yes' is not a valid Boolean value.",
  ]);
  assert.equal(Object.keys(yes.json.error).length, 2, 'a FetchXML read refuses the value without annotations');
});

// empty-value-typed-columns.{key,owner,lookup}.{eq,ne,gt,in}.empty, .owner.in.empty-and-control.
test('an empty GUID value is Guid.Empty', async (t) => {
  const { get } = await queryRulesApi(t);
  assert.deepEqual(await names(get, 'widgetid', 'eq', ''), []);
  assert.deepEqual(await names(get, 'widgetid', 'ne', ''), ['w1', 'w2', 'w3']);
  assert.deepEqual(await names(get, 'widgetid', 'gt', ''), ['w1', 'w2', 'w3']);
  assert.deepEqual(await names(get, 'makerid', 'in', ['', MAKER(2)]), ['w3']);
  assert.deepEqual(await names(get, 'widgetid', 'in', ['']), []);
});

// empty-value-typed-columns.*.{eq,in}.spaces, *.eq.absent.
test('a value of spaces is still converted and refused; a missing value is refused', async (t) => {
  const { get } = await queryRulesApi(t);
  const converted = (attribute, type, raised) =>
    `An exception System.FormatException was thrown while trying to convert input value '[REDACTED]' to attribute 'widget.${attribute}'. Expected type of attribute value: ${type}. Exception raised: ${raised}`;
  assert.deepEqual(refusal(await get(conditionPath('qty', 'eq', '  '), ALL)), [
    400,
    '0x80040203',
    converted('qty', 'System.Int32', 'Input string was not in a correct format.'),
  ]);
  for (const value of ['  ', [' ']])
    assert.deepEqual(refusal(await get(conditionPath('widgetid', Array.isArray(value) ? 'in' : 'eq', value), ALL)), [
      400,
      '0x80040203',
      converted('widgetid', 'System.Guid', 'Unrecognized Guid format.'),
    ]);
  const absent = await get(`widgets?${fetchXml('<filter><condition attribute="qty" operator="eq"/></filter>')}`, ALL);
  assert.deepEqual(refusal(absent), [
    400,
    '0x8004111e',
    "Attribute 'value' or 'valueof' must be specified for condition operator: Equal",
  ]);
});

// empty-value-typed-columns.to-query-expression.{integer,key}, boolean-literal-case.to-query-expression.{True,yes}.
test('FetchXmlToQueryExpression: an empty GUID is Guid.Empty, another empty value cannot be written', async (t) => {
  const { get } = await queryRulesApi(t, { configure: withFlag });
  const key = await get(toQuery(`<condition attribute="widgetid" operator="eq" value=""/>`), ALL);
  assert.equal(key.status, 200, key.text);
  assert.deepEqual(key.json.Query.Criteria.Conditions[0].Values, [{ Type: 'System.Guid', Value: EMPTY_GUID }]);
  const flag = await get(toQuery(`<condition attribute="flag" operator="eq" value="True"/>`), ALL);
  assert.deepEqual(flag.json.Query.Criteria.Conditions[0].Values, [{ Type: 'System.Boolean', Value: true }]);
  assert.deepEqual(refusal(await get(toQuery(`<condition attribute="qty" operator="eq" value=""/>`), ALL)), [
    400,
    '0x80060888',
    "An ODataPrimitiveValue was instantiated with a value of type 'System.DBNull'. ODataPrimitiveValue can only wrap values which can be represented as primitive EDM types.",
  ]);
  // The query service refuses an unreadable value with its annotations.
  const yes = await get(toQuery(`<condition attribute="flag" operator="eq" value="yes"/>`), ALL);
  assert.equal(yes.json.error.code, '0x80040203');
  assert.equal(
    yes.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionSourceKey'],
    'Plugin/Microsoft.Crm.ObjectModel.QueryService',
  );
  assert.equal(yes.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionMessageName'], 'InvalidArgument');
});
