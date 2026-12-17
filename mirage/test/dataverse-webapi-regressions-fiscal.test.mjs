// @test-kind observation: fiscal condition operator bounds of the direct Dataverse Web API checked against the recorded live query runs of 2026-12-17 (fiscal year 1752 refused and 1753 read, x between 1 and 100, period and year read as Int32), on an invented schema
// The fiscal-year and fiscal-period condition operators at the limits of their year and count operands, in FetchXML and as
// Dataverse query functions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchXml, queryRulesApi } from './support/dataverse-query-rules.mjs';

const answer = (res) => [res.status, res.json?.error?.code, res.json?.error?.message];
const YEAR = [
  400,
  '0x80040203',
  'The specified date format is invalid or is out of the valid range. Specify a valid fiscal year in the format: yyyy, where yyyy is a fiscal year between 1900 and 2100.',
];
const COUNT = [400, '0x80040203', 'The value for x must be between 1 and 100.'];
const condition = (operator, value) =>
  fetchXml(
    `<attribute name="name"/><filter><condition attribute="stamp" operator="${operator}" value="${value}"/></filter>`,
  );
const listCondition = (operator, values) =>
  fetchXml(
    `<attribute name="name"/><filter><condition attribute="stamp" operator="${operator}">${values
      .map((value) => `<value>${value}</value>`)
      .join('')}</condition></filter>`,
  );
const queryFunction = (name, parameters) =>
  `widgets?$select=name&$filter=${encodeURIComponent(`Microsoft.Dynamics.CRM.${name}(PropertyName='stamp',${parameters})`)}`;

// Recorded: live 2026-12-17 (dataverse-condition-checks.mjs assertYear: the message names 1900, the calendar starts with
// the first SQL Server date, 1753 reads and 1752 does not; 2100 is the last year) and the counted fiscal operators' 1 to 100.
test('in-fiscal-year and last-x-fiscal-years take years 1753 to 2100 and counts 1 to 100 in FetchXML', async (t) => {
  const { get } = await queryRulesApi(t);
  const cases = [
    ['in-fiscal-year', '1752', YEAR],
    ['in-fiscal-year', '2101', YEAR],
    ['last-x-fiscal-years', '0', COUNT],
    ['last-x-fiscal-years', '101', COUNT],
    ['next-x-fiscal-periods', '101', COUNT],
  ];
  for (const [operator, value, expected] of cases)
    assert.deepEqual(answer(await get(`widgets?${condition(operator, value)}`)), expected, `${operator} ${value}`);
  for (const [operator, value] of [
    ['in-fiscal-year', '1753'],
    ['in-fiscal-year', '2100'],
    ['last-x-fiscal-years', '1'],
    ['last-x-fiscal-years', '100'],
    ['in-fiscal-period', '0'],
  ])
    assert.equal((await get(`widgets?${condition(operator, value)}`)).status, 200, `${operator} ${value}`);
});

// Recorded: live 2026-12-17 (dataverse-condition-checks.mjs assertDateCondition: FetchXML reads period and year as Int32
// without a check of its own, then checks the year; two values are required).
test('in-fiscal-period-and-year checks its value count, reads both as Int32 and bounds the year', async (t) => {
  const { get } = await queryRulesApi(t);
  for (const operator of ['in-fiscal-period-and-year', 'in-or-after-fiscal-period-and-year']) {
    assert.deepEqual(answer(await get(`widgets?${listCondition(operator, ['1', '1752'])}`)), YEAR, operator);
    assert.deepEqual(answer(await get(`widgets?${listCondition(operator, ['1', '2101'])}`)), YEAR, operator);
    for (const year of ['1753', '2100'])
      assert.equal((await get(`widgets?${listCondition(operator, ['1', year])}`)).status, 200, `${operator} ${year}`);
  }
  assert.deepEqual(answer(await get(`widgets?${listCondition('in-fiscal-period-and-year', ['1.5', '2000'])}`)), [
    500,
    '0x0',
    'Input string was not in a correct format.',
  ]);
  assert.deepEqual(answer(await get(`widgets?${listCondition('in-fiscal-period-and-year', ['1'])}`)), [
    400,
    '0x80041106',
    'Wrong number of values specified for condition operator: InFiscalPeriodAndYear',
  ]);
});

// Recorded: live 2026-12-17 (the query functions share the FetchXML condition checks, dataverse-condition-checks.mjs).
test('the fiscal query functions refuse the same years and counts', async (t) => {
  const { get } = await queryRulesApi(t);
  const cases = [
    ['InFiscalYear', 'PropertyValue=1752', YEAR],
    ['InFiscalYear', 'PropertyValue=2101', YEAR],
    ['LastXFiscalYears', 'PropertyValue=0', COUNT],
    ['LastXFiscalYears', 'PropertyValue=101', COUNT],
    ['InFiscalPeriodAndYear', 'PropertyValue1=1,PropertyValue2=2101', YEAR],
  ];
  for (const [name, parameters, expected] of cases)
    assert.deepEqual(answer(await get(queryFunction(name, parameters))), expected, `${name} ${parameters}`);
  for (const [name, parameters] of [
    ['InFiscalYear', 'PropertyValue=2100'],
    ['LastXFiscalYears', 'PropertyValue=100'],
    ['InFiscalPeriodAndYear', 'PropertyValue1=1,PropertyValue2=1753'],
  ])
    assert.equal((await get(queryFunction(name, parameters))).status, 200, `${name} ${parameters}`);
});
