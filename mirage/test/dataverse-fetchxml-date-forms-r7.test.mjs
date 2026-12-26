// @test-kind observation: Dataverse Web API v9.2 FetchXML date condition values in .NET's lenient forms, recorded 2026-12-19 (run cov7-fetchxml 1797658008649; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readConditionDate } from '../lib/condition-dates.mjs';
import { queryRulesApi, conditionPath, WIDGET } from './support/dataverse-query-rules.mjs';

const ALL = { Prefer: 'odata.include-annotations="*"' };
const MESSAGE_NAME = '@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionMessageName';
const refusal = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];

// stamp is user-local (the caller's zone is UTC), day date-only, wall time-zone-independent.
const configure = (s) => {
  Object.assign(s.mappings.widget.fields, {
    day: { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly', format: 'DateOnly' },
    wall: { dataverseType: 'datetime', dateTimeBehavior: 'TimeZoneIndependent' },
  });
  const dated = [
    ['2026-01-05T10:00:00Z', '2026-01-05'],
    ['2026-05-01T10:00:00Z', '2026-05-01'],
    ['2026-12-17T00:00:00Z', '2026-12-17'],
  ];
  s.tables.widget.forEach((row, index) => {
    const [instant, day] = dated[index];
    Object.assign(row, { stamp: instant, day, wall: instant });
  });
};
const read = (get, attribute, operator, value) => get(conditionPath(attribute, operator, value), ALL);
const names = async (get, attribute, operator, value) => {
  const answer = await read(get, attribute, operator, value);
  assert.equal(answer.status, 200, `${attribute} ${operator} ${value}: ${answer.text}`);
  return answer.json.value.map((row) => row.name);
};

// date-value-forms.datetime.{eq,gt}.{us-slash,us-slash-time,dotted-day-first,month-name,long-month,unpadded},
// .ge.dotted-day-first, .between.us-slash, .in.us-slash.
test('a date value reads month first, with a month name, unpadded and with a 12-hour time', async (t) => {
  const { get } = await queryRulesApi(t, { configure });
  assert.deepEqual(await names(get, 'stamp', 'eq', '12/17/2026'), ['w3']);
  assert.deepEqual(await names(get, 'stamp', 'eq', '1/5/2026 10:00:00 AM'), ['w1']);
  assert.deepEqual(await names(get, 'stamp', 'eq', '1/5/2026 10:00:00 PM'), []);
  // 05.01.2026 is the first of May.
  assert.deepEqual(await names(get, 'stamp', 'ge', '05.01.2026'), ['w2', 'w3']);
  assert.deepEqual(await names(get, 'stamp', 'on', 'Jan 5 2026'), ['w1']);
  assert.deepEqual(await names(get, 'stamp', 'on', '17 December 2026'), ['w3']);
  assert.deepEqual(await names(get, 'stamp', 'on-or-before', '2026-5-1'), ['w1', 'w2']);
  assert.deepEqual(await names(get, 'stamp', 'between', ['1/4/2026', '05.01.2026']), ['w1']);
  assert.deepEqual(await names(get, 'stamp', 'in', ['1/5/2026', '12/17/2026']), ['w3']);
});

// date-value-forms.dateonly.eq.{iso-z,iso-offset,iso-space}, independent.{eq,gt}.iso-offset.
test('a date-only column takes the written date and a time-zone-independent one the written time, whatever the zone', async (t) => {
  const { get } = await queryRulesApi(t, { configure });
  assert.deepEqual(await names(get, 'day', 'eq', '2026-01-05T23:00:00-05:00'), ['w1']);
  assert.deepEqual(await names(get, 'day', 'eq', '1/5/2026 10:00:00 AM'), ['w1']);
  assert.deepEqual(await names(get, 'day', 'le', '05.01.2026'), ['w1', 'w2']);
  assert.deepEqual(await names(get, 'wall', 'eq', '2026-01-05T10:00:00+02:00'), ['w1']);
  assert.deepEqual(await names(get, 'wall', 'gt', '2026-01-05T10:00:00+02:00'), ['w2', 'w3']);
  // The user-local column reads the zone: 10:00+02:00 is 08:00 UTC.
  assert.deepEqual(await names(get, 'stamp', 'eq', '2026-01-05T10:00:00+02:00'), []);
});

// date-value-forms.*.{eq,gt,on}.{short-slash,short-dash,short-dot}.
test('a month and a day without a year are that day of the current year', async (t) => {
  const { get, request, store } = await queryRulesApi(t, { configure });
  const year = new Date(store.clock.now()).getUTCFullYear();
  const patched = await request('PATCH', `widgets(${WIDGET(2)})`, { day: `${year}-01-05` });
  assert.equal(patched.status, 204, patched.text);
  const last = await request('PATCH', `widgets(${WIDGET(1)})`, { day: `${year - 1}-01-05` });
  assert.equal(last.status, 204, last.text);
  for (const value of ['1/5', '1-5', '1.5']) assert.deepEqual(await names(get, 'day', 'on', value), ['w2']);
});

// date-value-forms.*.eq.{day-first-slash,compact,empty}, .on.empty.
test('day-first and digits-only dates are refused; an empty date matches nothing, and refuses a day', async (t) => {
  const { get } = await queryRulesApi(t, { configure });
  for (const value of ['17/12/2026', '20260105']) {
    const answer = await read(get, 'stamp', 'eq', value);
    assert.deepEqual(refusal(answer), [
      400,
      '0x80040239',
      `The date-time format for ${value} is invalid, or value is outside the supported range.`,
    ]);
    assert.equal(answer.json.error[MESSAGE_NAME], undefined);
  }
  for (const operator of ['eq', 'gt']) assert.deepEqual(await names(get, 'day', operator, ''), []);
  const day = await read(get, 'wall', 'on', '');
  assert.deepEqual(refusal(day), [
    400,
    '0x80040239',
    'The date-time format is invalid, or value is outside the supported range.',
  ]);
  assert.equal(day.json.error[MESSAGE_NAME], 'InvalidDateTime');
});

// date-value-forms.to-query-expression.{us-slash,dotted-day-first,month-name}.
test('FetchXmlToQueryExpression writes a lenient date as the DateTime it reads', async (t) => {
  const { get } = await queryRulesApi(t, { configure });
  for (const [value, written] of [
    ['12/17/2026', '2026-12-17T00:00:00+00:00'],
    ['05.01.2026', '2026-05-01T00:00:00+00:00'],
    ['Jan 5 2026', '2026-01-05T00:00:00+00:00'],
  ]) {
    const xml = `<fetch><entity name="widget"><filter><condition attribute="stamp" operator="eq" value="${value}"/></filter></entity></fetch>`;
    const answer = await get(`FetchXmlToQueryExpression(FetchXml=@x)?@x='${encodeURIComponent(xml)}'`);
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(answer.json.Query.Criteria.Conditions[0].Values, [{ Type: 'System.String', Value: written }]);
  }
});

// @test-kind security: the cost of reading an untrusted date value grows with its length, not with its square
test('a long run of spaces in a date value is refused at once, and between the parts of a readable date is one space', async (t) => {
  const { get } = await queryRulesApi(t, { configure });
  const spaces = ' '.repeat(80);
  assert.deepEqual(await names(get, 'stamp', 'on', `January${spaces}5, 2026`), ['w1']);
  assert.deepEqual(await names(get, 'stamp', 'eq', `2026-01-05${spaces}10:00`), ['w1']);
  const long = `a${' '.repeat(5000)}b`;
  assert.deepEqual(refusal(await read(get, 'stamp', 'on-or-after', long)), [
    400,
    '0x80040239',
    `The date-time format for ${long} is invalid, or value is outside the supported range.`,
  ]);
  // A read whose cost grows with the square of the run takes over ten seconds for each of these.
  const started = performance.now();
  for (const space of [' ', '\t', '\n']) assert.equal(readConditionDate(`a${space.repeat(120_000)}b`), null);
  assert.ok(performance.now() - started < 5000);
});
