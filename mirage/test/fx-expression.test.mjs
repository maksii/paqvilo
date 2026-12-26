// @test-kind observation: recorded in a hosted organization, 2026-12-24, two agreeing runs with 41 expressions through the action ExecuteFxExpression, without a table: values, faults, chains and the order of Sort
// The action ExecuteFxExpression over the core Power Fx engine (lib/fx-expression-answer.mjs).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EXTENSION } from '../lib/dataverse-org-messages.mjs';
import { createPowerFxEvaluator } from '../lib/canvas-power-fx.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';

const cleanups = [];
let shared = null;
const organization = () =>
  (shared ??= contractModuleFixture(
    { after: (fn) => cleanups.push(fn) },
    { extension: EXTENSION, providers: { powerFx: createPowerFxEvaluator() } },
  ));
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});
async function execute(expression) {
  const { request } = await organization();
  const answer = await request('POST', '/ExecuteFxExpression', { expression });
  return { status: answer.status, body: await answer.json() };
}
async function valueOf(expression) {
  const { status, body } = await execute(expression);
  assert.equal(status, 200, `${expression}: ${JSON.stringify(body)}`);
  return body.Value;
}
async function faultOf(expression) {
  const { status, body } = await execute(expression);
  return [status, body.error?.code, body.error?.message];
}
const failed = (errors) => [400, '0x80040265', `Expression o/p param \`$\` failed with error ${errors}`];
const unchecked = (errors) => [400, '0x80040224', `Errors: ${errors}`];
const ONE = 'Error({Kind: ErrorKind.Custom, Message: "one"})';

test('a result is Value or the properties of the record, and a blank has neither', async () => {
  const { body } = await execute('1; 2; 3');
  delete body['@odata.context'];
  assert.deepEqual(body, {
    '@odata.type': '#Microsoft.Dynamics.CRM.expando',
    entitylogicalname: '',
    parameters: '{"InputParameter" : [], "OutputParameter" :[]}',
    Value: 3,
  });
  const record = (await execute('{a: 1, b: "x"}')).body;
  assert.deepEqual([record.a, record.b, Object.hasOwn(record, 'Value')], [1, 'x', false]);
  for (const blank of ['Blank()', 'If(false, 1)'])
    assert.equal(Object.hasOwn((await execute(blank)).body, 'Value'), false, blank);
  assert.equal(await valueOf(`IsError(${ONE})`), true);
  assert.deepEqual(await faultOf('Sort(Table({v: 2}, {v: Blank()}, {v: 1}), v)'), [
    405,
    '0x8004023b',
    'Invalid attribute type System.Object[]',
  ]);
});

test('an error value is a fault that names every error and its place in the expression', async () => {
  for (const [expression, errors] of [
    [ONE, 'Error: one;'],
    ['Error("plain text")', 'Error 0-19: plain text;'],
    ['Error("")', 'Error 0-9: ;'],
    ['Error({Kind: ErrorKind.Validation})', 'Error: Record is invalid;'],
    [
      'Error(Table({Kind: ErrorKind.Custom, Message: "one"}, {Kind: ErrorKind.Validation, Message: "two"}))',
      'Error: one;Error: two;',
    ],
    ['1 / 0', 'Error 2-3: Invalid operation: division by zero.;'],
    ['"x" & Text(1 / 0)', 'Error 13-14: Invalid operation: division by zero.;'],
    ['Mod(5, 0)', 'Error 0-9: Invalid operation: division by zero.;'],
    ['Value("abc")', "Error 0-12: The value 'abc' cannot be converted to a number.;"],
    ['Sqrt(-1)', "Error 0-8: The function 'Sqrt' returned a non-finite number.;"],
    ['Error("first"); 2', 'Error 0-14: first;'],
    ['1; Error("last")', 'Error 3-16: last;'],
    ['Error("first"); Error("second")', 'Error 0-14: first;Error 16-31: second;'],
    ['1 / 0; Error("second"); 3', 'Error 2-3: Invalid operation: division by zero.;Error 7-22: second;'],
  ])
    assert.deepEqual(await faultOf(expression), failed(errors), expression);
});

test('a formula that does not check is a fault of its own', async () => {
  for (const [expression, errors] of [
    ['Error(Blank())', 'Error 6-13: Invalid argument type.'],
    ['Error(ErrorKind.Custom)', 'Error 15-22: Invalid argument type.'],
    ['Nothing + 1', "Error 0-7: Name isn't valid. 'Nothing' isn't recognized."],
  ])
    assert.deepEqual(await faultOf(expression), unchecked(errors), expression);
  assert.deepEqual(
    await faultOf('1 +'),
    unchecked(
      `Error 3-3: Expected an operand. The formula or expression expects a valid operand. For example, you can add the operand '2' to the expression ' 1 +_' so that the result is '3'. Or, you can add the operand "there" to the expression '"Hi "& _ ' so that the result is 'Hi there'.\r\n` +
        'Error 3-3: Invalid argument type. Expecting one of the following: Number, Decimal, Text, Boolean, Date, Time, DateTimeNoTimeZone, DateTime, UntypedObject.',
    ),
  );
  assert.deepEqual(await faultOf('Table({v: 1}, Error("two"))'), [
    400,
    '0x80040224',
    "Type 'Microsoft.PowerFx.Types.ErrorValue' cannot be serialized. Consider marking it with the " +
      'DataContractAttribute attribute, and marking all of its members you want serialized with the ' +
      'DataMemberAttribute attribute.  If the type is a collection, consider marking it with the ' +
      'CollectionDataContractAttribute.  See the Microsoft .NET Framework documentation for other ' +
      'supported types.',
  ]);
  // The place of the missing column is not in the recording.
  const [status, code, message] = await faultOf('Error({Message: "no kind"})');
  assert.deepEqual([status, code], [400, '0x80040224']);
  assert.match(message, /Missing column\. Your formula is missing a column 'Kind' with a type of 'ErrorKind'\.$/);
});

// The two errors of the table in `reader`, each with its place.
const readerErrors = (reader) =>
  ['two', 'three']
    .map((text) => {
      const start = reader.indexOf(`Error("${text}")`);
      return `Error ${start}-${start + `Error("${text}")`.length}: ${text};`;
    })
    .join('');
const NUMBERS = 'Table({v: 2}, {v: Blank()}, {v: 1}, {v: Blank()}, {v: -1})';
const TEXTS =
  'Table({v: "b"}, {v: Blank()}, {v: "B"}, {v: "a"}, {v: ""}, {v: "A"}, {v: "_"}, {v: "10"}, {v: "9"}, {v: "ä"}, {v: "z"})';
const TIES = 'Table({i: 1, v: Blank()}, {i: 2, v: 1}, {i: 3, v: Blank()}, {i: 4, v: 1}, {i: 5, v: Blank()})';
const CASES = 'Table({i: 1, v: "A"}, {i: 2, v: "a"}, {i: 3, v: "A"}, {i: 4, v: "a"})';
test('Sort puts a blank last in both directions and text in the order of its culture', async () => {
  const shown = 'If(IsBlank(v), If(v = "", "empty", "blank"), Text(v))';
  const number = 'If(IsBlank(v), "_", Text(v))';
  for (const [expression, order] of [
    [`Concat(Sort(${NUMBERS}, v), ${number}, ",")`, '-1,1,2,_,_'],
    [`Concat(Sort(${NUMBERS}, v, SortOrder.Descending), ${number}, ",")`, '2,1,-1,_,_'],
    [`Concat(Sort(${TEXTS}, v), ${shown}, ",")`, 'empty,_,10,9,a,A,ä,b,B,z,blank'],
    [`Concat(Sort(${TEXTS}, v, SortOrder.Descending), ${shown}, ",")`, 'z,B,b,ä,A,a,9,10,_,empty,blank'],
    [`Concat(Sort(${TIES}, v), Text(i), ",")`, '2,4,1,3,5'],
    [`Concat(Sort(${TIES}, v, SortOrder.Descending), Text(i), ",")`, '2,4,1,3,5'],
    [`Concat(Sort(${CASES}, v), Text(i), ",")`, '2,4,1,3'],
    [`Concat(SortByColumns(Table({v: 2}, {v: Blank()}, {v: 1}), "v", SortOrder.Ascending), ${number}, ",")`, '1,2,_'],
  ])
    assert.equal(await valueOf(expression), order, expression);
});

// @test-kind compatibility: Microsoft Learn, Power Fx "Error handling", "Errors in tables": an error on one record does not invalidate the table
test('an error in one row of Table is not an error of the table, and what reads the rows reports it', async () => {
  const table = 'Table({v: 1}, Error("two"), Error("three"))';
  assert.equal(await valueOf(`IsError(${table})`), false);
  // Mirage's own rule for the readers: the first row could be read online, which is not recorded.
  for (const reader of [`Sum(${table}, v)`, `First(${table})`, `1 in ${table}`, `Error(${table})`])
    assert.deepEqual(await faultOf(reader), failed(readerErrors(reader)), reader);
});
