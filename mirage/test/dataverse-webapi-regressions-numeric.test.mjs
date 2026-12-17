// @test-kind observation: numeric condition faults of the direct Dataverse Web API checked against the recorded live query runs of 2026-12-17 (q17 condition.8, open14 literal cases, the INF/-INF/NaN float parameter runs; cited per test), on an invented schema
// Numbers a FetchXML condition or a $filter comparison cannot hold: the .NET conversion faults of Int32, Decimal and Double,
// and the database's refusal of a float parameter that holds no number.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchXml, queryRulesApi } from './support/dataverse-query-rules.mjs';

const answer = (res) => [res.status, res.json?.error?.code, res.json?.error?.message];
const names = (res) => res.json.value.map((row) => row.name);
const withDouble = {
  configure: (state) => {
    state.mappings.widget.fields.ratio = { dataverseType: 'double', schemaName: 'Ratio' };
    state.tables.widget[0].ratio = 0.5;
  },
};
const condition = (attribute, operator, value) =>
  fetchXml(
    `<attribute name="name"/><filter><condition attribute="${attribute}" operator="${operator}" value="${value}"/></filter>`,
  );
const listCondition = (attribute, operator, values) =>
  fetchXml(
    `<attribute name="name"/><filter><condition attribute="${attribute}" operator="${operator}">${values
      .map((value) => `<value>${value}</value>`)
      .join('')}</condition></filter>`,
  );
const conversion = (exception, column, clrType, raised) => [
  400,
  '0x80040203',
  `An exception System.${exception}Exception was thrown while trying to convert input value '[REDACTED]' to attribute 'widget.${column}'. Expected type of attribute value: ${clrType}. Exception raised: ${raised}`,
];
const overflow = (column, clrType, article) =>
  conversion('Overflow', column, clrType, `Value was either too large or too small for ${article}.`);
const floatParameter = (place, name) => [
  400,
  '0x80048d41',
  ` Sql error: The supplied value is not a valid instance of data type. Check the source data for invalid values and update the correct data type. The incoming tabular data stream (TDS) remote procedure call (RPC) protocol stream is incorrect. Parameter ${place} ("@${name}"): The supplied value is not a valid instance of data type float. Check the source data for invalid values. An example of an invalid value is data of numeric type with scale greater than precision. CRM ErrorCode: -2147185343 Sql ErrorCode: -2146232060 Sql Number: 8023`,
];

// Recorded: q17 condition.8 (a comparison converts its literal to the column's type; a value the type cannot hold is a
// .NET OverflowException, one it cannot read a FormatException).
test('a FetchXML condition value beyond the Int32, Decimal or Double range is an overflow fault', async (t) => {
  const { get } = await queryRulesApi(t, withDouble);
  const cases = [
    ['qty', '2147483648', overflow('qty', 'System.Int32', 'an Int32')],
    ['qty', '-2147483649', overflow('qty', 'System.Int32', 'an Int32')],
    ['amount', '79228162514264337593543950336', overflow('amount', 'System.Decimal', 'a Decimal')],
    ['price', '79228162514264337593543950336', overflow('price', 'System.Decimal', 'a Decimal')],
    ['ratio', '1e309', overflow('ratio', 'System.Double', 'a Double')],
    ['qty', '1.5', conversion('Format', 'qty', 'System.Int32', 'Input string was not in a correct format.')],
  ];
  for (const [column, value, expected] of cases)
    assert.deepEqual(answer(await get(`widgets?${condition(column, 'eq', value)}`)), expected, `${column} ${value}`);
  // The largest values each type holds are read.
  for (const [column, value] of [
    ['qty', '2147483647'],
    ['amount', '79228162514264337593543950335'],
  ])
    assert.equal((await get(`widgets?${condition(column, 'eq', value)}`)).status, 200, `${column} ${value}`);
});

// Recorded: the float parameter runs of 2026-12-17 (fetchxml-native.mjs: INF, -INF and NaN fit no float parameter, also in
// lists and ranges; the parameter is named by the column's schema name and numbered by its uses, after the platform's three).
test('INF, -INF and NaN in a FetchXML condition on a Double column are refused as float parameters', async (t) => {
  const { get } = await queryRulesApi(t, withDouble);
  for (const value of ['INF', '-INF', 'NaN'])
    assert.deepEqual(
      answer(await get(`widgets?${condition('ratio', 'eq', value)}`)),
      floatParameter(4, 'Ratio0'),
      value,
    );
  assert.deepEqual(
    answer(await get(`widgets?${listCondition('ratio', 'in', ['0.5', 'INF'])}`)),
    floatParameter(5, 'Ratio1'),
  );
  assert.deepEqual(
    answer(await get(`widgets?${listCondition('ratio', 'between', ['NaN', '1'])}`)),
    floatParameter(4, 'Ratio0'),
  );
  assert.deepEqual(names(await get(`widgets?${condition('ratio', 'eq', '0.5')}`)), ['w1']);
});

// Recorded: the $filter runs of 2026-12-17 (dataverse-filter-checks.mjs runParameters: a Double that is no number is a
// float parameter the database refuses, numbered by its place among the statement's parameters).
test('INF, -INF and NaN compared with a Double column in $filter are refused as float parameters', async (t) => {
  const { get } = await queryRulesApi(t, withDouble);
  const filtered = (filter) => get(`widgets?$select=name&$filter=${encodeURIComponent(filter)}`);
  for (const value of ['INF', '-INF', 'NaN'])
    assert.deepEqual(answer(await filtered(`ratio eq ${value}`)), floatParameter(4, 'Ratio0'), value);
  assert.deepEqual(answer(await filtered('ratio gt INF and qty eq 1')), floatParameter(4, 'Ratio0'));
  assert.deepEqual(answer(await filtered('qty eq 1 and ratio eq NaN')), floatParameter(5, 'Ratio0'));
  assert.deepEqual(names(await filtered('ratio eq 0.5')), ['w1']);
});

// Recorded: the $filter runs of 2026-12-17 (dataverse-filter-checks.mjs checkNumber and runParameters); open14
// literal.<money>.INF is covered by dataverse-filter-rules.test.mjs.
test('a $filter number beyond a column type is refused by its literal type or its range', async (t) => {
  const { get } = await queryRulesApi(t);
  const filtered = (filter) => get(`widgets?$select=name&$filter=${encodeURIComponent(filter)}`);
  const int32 = (received) => [
    400,
    '0x80040203',
    `Condition for attribute 'widget.qty': expected argument(s) of type 'System.Int32' but received '${received}'.`,
  ];
  assert.deepEqual(answer(await filtered('qty eq 2147483648')), int32('System.Int64'));
  assert.deepEqual(answer(await filtered('qty eq 99999999999999999999')), int32('System.Decimal'));
  assert.deepEqual(answer(await filtered('amount eq 79228162514264337593543950336')), [
    500,
    '0x0',
    'Value was either too large or too small for a Decimal.',
  ]);
  // A decimal parameter holds no 64-bit integer of 2^63 or more; a money column takes it.
  assert.deepEqual(answer(await filtered('amount eq 9223372036854775808')), [
    400,
    '0x80040216',
    'An unexpected error occurred.',
  ]);
  assert.deepEqual(names(await filtered('price eq 9223372036854775808')), []);
});

// Recorded: the query function runs of 2026-12-17 (dataverse-condition-checks.mjs assertInteger: a count operand that is
// no Int32 is refused with the operator's name).
test('a query function count of INF, NaN or beyond Int32 is no valid integer', async (t) => {
  const { get } = await queryRulesApi(t);
  for (const [name, value] of [
    ['LastXFiscalYears', 'INF'],
    ['LastXFiscalYears', 'NaN'],
    ['LastXDays', 'INF'],
    ['LastXDays', '2147483648'],
  ]) {
    const filter = `Microsoft.Dynamics.CRM.${name}(PropertyName='stamp',PropertyValue=${value})`;
    assert.deepEqual(
      answer(await get(`widgets?$select=name&$filter=${encodeURIComponent(filter)}`)),
      [400, '0x80041139', `Attribute 'value' must be a valid integer for condition operator: ${name}`],
      filter,
    );
  }
});
