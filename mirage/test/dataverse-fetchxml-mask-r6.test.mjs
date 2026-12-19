// @test-kind observation: Dataverse Web API v9.2 FetchXML mask, not-mask and masks-select conditions, recorded 2026-12-19 (run cov6-fetchxml 1797653181558; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml } from './support/dataverse-query-rules.mjs';

const ALL = { Prefer: 'odata.include-annotations="*"' };
const MESSAGE_NAME = '@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionMessageName';
const refusal = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
const condition = (attribute, operator, value) =>
  `<attribute name="name"/><order attribute="name"/><filter><condition attribute="${attribute}" operator="${operator}"${
    Array.isArray(value)
      ? `>${value.map((item) => `<value>${item}</value>`).join('')}</condition>`
      : ` value="${value}"/>`
  }</filter>`;
const read = (get, attribute, operator, value) =>
  get(`widgets?${fetchXml(condition(attribute, operator, value))}`, ALL);
const names = async (get, attribute, operator, value) => {
  const answer = await read(get, attribute, operator, value);
  assert.equal(answer.status, 200, answer.text);
  return answer.json.value.map((row) => row.name);
};

// mask-operators.integer.{mask,not-mask}.{single,zero,negative}, mask-operators.choice.{mask,not-mask}.single.
test('mask keeps the rows holding every bit of the mask, not-mask the rows holding none of them', async (t) => {
  const { get } = await queryRulesApi(t);
  // qty: w1 1, w2 2, w3 null.
  assert.deepEqual(await names(get, 'qty', 'mask', 2), ['w2']);
  assert.deepEqual(await names(get, 'qty', 'mask', 0), ['w1', 'w2']);
  assert.deepEqual(await names(get, 'qty', 'mask', -1), []);
  assert.deepEqual(await names(get, 'qty', 'mask', 3), []);
  assert.deepEqual(await names(get, 'qty', 'not-mask', 3), []);
  assert.deepEqual(await names(get, 'qty', 'not-mask', 2), ['w1']);
  assert.deepEqual(await names(get, 'qty', 'not-mask', 0), ['w1', 'w2']);
  assert.deepEqual(await names(get, 'qty', 'not-mask', -1), []);
  // kind: w1 1, w2 2, w3 1.
  assert.deepEqual(await names(get, 'kind', 'mask', 1), ['w1', 'w3']);
  assert.deepEqual(await names(get, 'kind', 'not-mask', 1), ['w2']);
});

// mask-operators.*.masks-select.*, mask-operators.*.{mask,not-mask}.several.
test('masks-select is no operator, and mask takes one value attribute', async (t) => {
  const { get } = await queryRulesApi(t);
  for (const value of [3, [1, 2]]) {
    const answer = await read(get, 'qty', 'masks-select', value);
    assert.deepEqual(refusal(answer), [400, '0x80041120', 'Unknown Condition Operator: masks-select']);
    assert.equal(answer.json.error[MESSAGE_NAME], undefined);
  }
  const several = await read(get, 'name', 'not-mask', [1, 3]);
  assert.deepEqual(refusal(several), [
    400,
    '0x8004111e',
    "Attribute 'value' or 'valueof' must be specified for condition operator: NotMask",
  ]);
});

// mask-operators.integer.mask.{non-numeric,fraction}, mask-operators.date.mask.{zero,fraction}.
test("a mask value converts to the column's type before the statement runs", async (t) => {
  const { get } = await queryRulesApi(t);
  for (const value of ['abc', '1.5']) {
    const answer = await read(get, 'qty', 'mask', value);
    assert.equal(answer.status, 400);
    assert.equal(answer.json.error.code, '0x80040203');
    assert.match(answer.json.error.message, /^An exception System\.FormatException was thrown .* System\.Int32\./);
    assert.equal(answer.json.error[MESSAGE_NAME], undefined);
  }
  const zero = await read(get, 'stamp', 'not-mask', 0);
  assert.deepEqual(refusal(zero), [
    400,
    '0x80040239',
    'The date-time format for 0 is invalid, or value is outside the supported range.',
  ]);
});

// mask-operators.text.mask.single, mask-operators.date.mask.{single,fraction}.
test('the database refuses a mask on a text or a date column', async (t) => {
  const { get } = await queryRulesApi(t);
  const sql = (number) =>
    ` Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: ${number}`;
  for (const [attribute, value, number] of [
    ['name', 3, 402],
    ['stamp', '2026-01-03', 8117],
    ['stamp', '1.5', 8117],
  ]) {
    const answer = await read(get, attribute, 'mask', value);
    assert.deepEqual(refusal(answer), [500, '0x80044150', sql(number)]);
    assert.equal(answer.json.error[MESSAGE_NAME], 'unManagedidssqlerror');
  }
});
