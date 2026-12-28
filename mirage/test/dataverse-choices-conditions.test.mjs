// @test-kind observation: conditions on a multi-select choice column checked against recorded live answers of 2026-12-17 (dec17 runs open49 to open53, cited per case), on an invented schema
// How the Dataverse Web API stores the options of a multi-select choice and compares them in $filter and FetchXML.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, fetchXml, queryRulesApi } from './support/dataverse-query-rules.mjs';

const SETS = [[1], [1, 2], null];
const withTones = {
  configure: (state) => {
    state.mappings.widget.fields.tones = {
      dataverseType: 'multiselectpicklist',
      options: [
        { value: 1, label: 'Warm' },
        { value: 2, label: 'Cool' },
      ],
    };
    state.tables.widget = SETS.map((tones, index) => ({
      ...state.tables.widget[0],
      widgetid: WIDGET(index + 1),
      name: `tone ${index}`,
      tones: tones?.join(',') ?? null,
    }));
  },
};
const answer = ({ status, json }) =>
  status === 200
    ? json.value.map((row) => Number(row.name.slice(5))).join(',')
    : [json.error.code, json.error.message].join(' ');
const condition = (operator, value) => `<condition attribute="tones" operator="${operator}" value="${value}"/>`;
const list = (operator, ...values) =>
  `<condition attribute="tones" operator="${operator}">${values.map((value) => `<value>${value}</value>`).join('')}</condition>`;
const fetched = (get, filter) =>
  get(`widgets?${fetchXml(`<attribute name="name"/><order attribute="name"/><filter>${filter}</filter>`)}`);
const filtered = (get, filter) => get(`widgets?$select=name&$orderby=name&$filter=${encodeURIComponent(filter)}`);

const NO_OPTION = '0x80040203 Passed value should be a valid option value';
const EMPTY = '0x80040203 Expected non-empty string.';
const NULL_ITEM = '0x80040203 Passed value should be of type System.String. Actual Type: System.DBNull';
const refused = (name) =>
  `0x80048415 The condition operator ${name} is not valid for MultiSelectPicklistAttribute type`;

test('a compared value is one option, read as a number', async (t) => {
  const { get } = await queryRulesApi(t, withTones);
  // Recorded: open49 filter.eq.*, filter.ne.*, fetch.eq.*, fetch.ne.*.
  for (const [value, equal, different] of [
    ['1', '0', '1,2'],
    [' 1 ', '0', '1,2'],
    ['01', '0', '1,2'],
    ['+1', '0', '1,2'],
    ['-1', '', '0,1,2'],
    ['5', '', '0,1,2'],
    ['1,2', NO_OPTION, NO_OPTION],
    ['x', NO_OPTION, NO_OPTION],
    ['1.0', NO_OPTION, NO_OPTION],
    ['99999999999', NO_OPTION, NO_OPTION],
    [' ', NO_OPTION, NO_OPTION],
    ['', EMPTY, EMPTY],
  ]) {
    assert.equal(answer(await filtered(get, `tones eq '${value}'`)), equal, `$filter eq '${value}'`);
    assert.equal(answer(await filtered(get, `tones ne '${value}'`)), different, `$filter ne '${value}'`);
    assert.equal(answer(await fetched(get, condition('eq', value))), equal, `eq '${value}'`);
    assert.equal(answer(await fetched(get, condition('ne', value))), different, `ne '${value}'`);
  }
});

test('the values of in are one set and like reads the stored text', async (t) => {
  const { get } = await queryRulesApi(t, withTones);
  for (const [step, filter, expected] of [
    ['open51 in.0', list('in', 2, 1), '1'],
    ['open51 in.1', list('in', 1, 2), '1'],
    ['open51 in.2', list('in', 2), ''],
    ['open51 in.3', list('in', 1, 2, 1), ''],
    ['open51 in.7', list('in', 1, '99999999999'), NO_OPTION],
    ['open51 not-in.0', list('not-in', 2, 1), '0,2'],
    ['open50 list.in.blankBad', list('in', '', 'x'), NULL_ITEM],
    ['open50 list.in.badBlank', list('in', 'x', ''), NO_OPTION],
    ['open50 list.contain-values.two', list('contain-values', 1, 2), '0,1'],
    ['open50 list.contain-values.bad', list('contain-values', 1, 'x'), NO_OPTION],
    ['open50 list.not-contain-values.two', list('not-contain-values', 1, 2), '2'],
    ['open50 like.1', condition('like', '%1%'), '0,1'],
    ['open50 like.6', condition('like', '1%'), ''],
    ['open50 like.9', condition('like', '%1,2%'), '1'],
    ['open50 not-like.6', condition('not-like', '1%'), '0,1,2'],
    ['open51 like', condition('like', '[[]-1,1,2,-1]'), '1'],
  ])
    assert.equal(answer(await fetched(get, filter)), expected, step);
  // Recorded: open50 text.startswith, text.endswith; open51 filter.14.
  assert.equal(answer(await filtered(get, "startswith(tones,'1')")), '');
  assert.equal(answer(await filtered(get, "endswith(tones,'-1]')")), '0,1');
});

test('an operator the column does not take is refused, after an operand that cannot be read', async (t) => {
  const { get } = await queryRulesApi(t, withTones);
  for (const [step, filter, expected] of [
    ['open49 operator.begins-with.0', condition('begins-with', 1), refused('BeginsWith')],
    ['open49 operator.on.2', condition('on', 'x'), refused('On')],
    ['open50 bare.today', '<condition attribute="tones" operator="today"/>', refused('Today')],
    ['open50 bare.ne-userid', '<condition attribute="tones" operator="ne-userid"/>', refused('NotEqualUserId')],
    ['open50 valued.under', condition('under', 1), refused('Under')],
    ['open50 pair.between', list('between', 1, 2), refused('Between')],
    ['open50 counted.last-x-hours.1', condition('last-x-hours', 1), refused('LastXHours')],
    [
      'open50 counted.last-x-hours.x',
      condition('last-x-hours', 'x'),
      "0x80041139 Attribute 'value' must be a valid integer for condition operator: LastXHours",
    ],
  ])
    assert.equal(answer(await fetched(get, filter)), expected, step);
});

test('compared with another column, a multi-select choice only tells whether it has a value', async (t) => {
  const { get } = await queryRulesApi(t, withTones);
  const compared = (operator, other) =>
    fetched(get, `<condition attribute="tones" operator="${operator}" valueof="${other}"/>`);
  // Recorded: open51 valueof.*, filter.7, filter.9; open52 columns.*.
  assert.equal(answer(await compared('eq', 'name')), '0,1');
  assert.equal(answer(await compared('ne', 'name')), '2');
  assert.equal(answer(await compared('gt', 'name')), refused('GreaterThan'));
  assert.equal(
    answer(await compared('gt', 'qty')),
    '0x80040203 Attributes of types "System.String", "System.Int32" are not supported for comparison',
  );
  assert.equal(answer(await filtered(get, 'tones eq name')), '0,1');
  assert.equal(answer(await filtered(get, 'tones ne name')), '2');
  assert.equal(answer(await filtered(get, 'tones gt name')), refused('GreaterThan'));
});

test('a name without an operation at the service root is an unknown segment', async (t) => {
  const { request } = await queryRulesApi(t);
  // Recorded: open53 POST.*, PATCH.*.
  for (const name of ['CreateMultiple', 'Nope12', 'Microsoft.Dynamics.CRM.CreateMultiple'])
    for (const method of ['POST', 'PATCH'])
      assert.equal(
        answer(await request(method, name, {})),
        `0x80060888 Resource not found for the segment '${name}'.`,
        `${method} ${name}`,
      );
  assert.equal(answer(await request('POST', 'WhoAmI', {})).startsWith(' No HTTP resource was found'), true);
});
