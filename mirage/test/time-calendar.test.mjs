// @test-kind contract: the texts of the `time` setting and its calendar arithmetic (mirage/docs/time.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { addDuration, createTimeCalendar, parseDuration, parseWhen } from '../lib/time-calendar.mjs';
import { checkMove, timeSettings } from '../lib/simulation-settings.mjs';

const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const utc = createTimeCalendar();
const berlin = createTimeCalendar({ zone: 'Europe/Berlin' });
const at = (text, now = '2026-08-12T10:20:30Z', calendar = utc) =>
  iso(parseWhen(text, { now: Date.parse(now), calendar }));

test('durations take short units and ISO 8601', () => {
  const parts = { sign: 1, signed: false, years: 0, months: 0, days: 0, businessDays: 0, ms: 0 };
  for (const [text, expected] of [
    ['90s', { ms: 90_000 }],
    ['10m', { ms: 600_000 }],
    ['1mo', { months: 1 }],
    ['2w', { days: 14 }],
    ['1d12h', { days: 1, ms: 43_200_000 }],
    ['-3bd', { sign: -1, signed: true, businessDays: 3 }],
    ['P1Y2M3DT4H5M6S', { years: 1, months: 2, days: 3, ms: 14_706_000 }],
    ['-P2W', { sign: -1, signed: true, days: 14 }],
    ['+PT15M', { signed: true, ms: 900_000 }],
  ])
    assert.deepEqual(parseDuration(text), { ...parts, ...expected }, text);
  for (const text of [
    '',
    '5',
    'h',
    '1x',
    '1h2d',
    '1d1d',
    'P',
    'PT',
    'P1DT',
    '1.5h',
    '1d x',
    null,
    7,
    '99999999999999d',
  ])
    assert.throws(() => parseDuration(text), /is not a duration/, String(text));
});

test('a time is a date, a signed duration, or a named day with a time and durations', () => {
  for (const [text, expected] of [
    ['now', '2026-08-12T10:20:30Z'],
    ['2026-12-31T22:00:00Z', '2026-12-31T22:00:00Z'],
    ['2026-12-31T22:00:00+02:00', '2026-12-31T20:00:00Z'],
    ['2026-12-31', '2026-12-31T00:00:00Z'],
    ['+3d', '2026-08-15T10:20:30Z'],
    ['-1h', '2026-08-12T09:20:30Z'],
    ['today', '2026-08-12T00:00:00Z'],
    ['tomorrow 09:00', '2026-08-13T09:00:00Z'],
    ['startOfDay+9h', '2026-08-12T09:00:00Z'],
    ['STARTOFYEAR +1y -1h', '2026-12-31T23:00:00Z'],
    ['startOfWeek', '2026-08-10T00:00:00Z'],
    ['endOfWeek', '2026-08-16T23:59:59Z'],
    ['endOfMonth', '2026-08-31T23:59:59Z'],
    ['startOfQuarter', '2026-07-01T00:00:00Z'],
    ['endOfQuarter', '2026-09-30T23:59:59Z'],
    ['endOfYear', '2026-12-31T23:59:59Z'],
    ['next monday 08:30', '2026-08-17T08:30:00Z'],
    ['next wednesday', '2026-08-19T00:00:00Z'],
    ['-3bd', '2026-08-07T10:20:30Z'],
    ['+23bd', '2026-09-14T10:20:30Z'],
  ])
    assert.equal(at(text), expected, text);
  assert.throws(() => at('3d'), /write \+3d or -3d/);
  for (const text of ['', 'soon', '2026-02-30', '2026-12-31T25:00:00Z', '09:00', 'tomorrow 24:00', 'now 09:00'])
    assert.throws(() => at(text), /is not a time/, text);
  assert.throws(() => at('+9000y'), /outside the dates the platform stores/);
});

test('calendar units follow the wall time of the zone, over month ends and clock changes', () => {
  assert.equal(at('+1mo', '2028-01-31T12:00:00Z'), '2028-02-29T12:00:00Z');
  assert.equal(at('+1y', '2028-02-29T12:00:00Z'), '2029-02-28T12:00:00Z');
  // The clocks of Berlin go forward on 29 March 2026 and back on 25 October 2026, both at 01:00 UTC.
  assert.equal(at('+1d', '2026-03-28T11:00:00Z', berlin), '2026-03-29T10:00:00Z');
  assert.equal(at('+24h', '2026-03-28T11:00:00Z', berlin), '2026-03-29T11:00:00Z');
  assert.equal(at('2026-03-29T02:30:00', undefined, berlin), '2026-03-29T01:00:00Z', 'a skipped time');
  assert.equal(at('2026-10-25T02:30:00', undefined, berlin), '2026-10-25T00:30:00Z', 'the first of two');
  assert.equal(at('2026-12-31', undefined, berlin), '2026-12-30T23:00:00Z');
  assert.equal(createTimeCalendar({ zone: 'W. Europe Standard Time' }).zone, 'Europe/Berlin');
  assert.equal(at('today', '2026-08-12T23:30:00Z', createTimeCalendar({ zone: 60 })), '2026-08-12T23:00:00Z');
  assert.equal(addDuration(0, '1d', utc), 86_400_000);
  assert.throws(() => createTimeCalendar({ zone: 'Mars/Base' }), /not a known time zone/);
});

test('the setting is normalized, and every wrong member is named', () => {
  assert.equal(timeSettings(undefined), null);
  assert.deepEqual(
    timeSettings({
      server: new Date('2026-12-31T22:00:00Z'),
      asOf: new Date('2026-11-30T00:00:00Z'),
      exclude: ['contact.BirthDate'],
      situations: {
        'quarter-end': { server: { at: '2026-12-31T16:00:00Z', frozen: true } },
        back: { server: 'now' },
        outage: { records: [{ tables: ['x_error'], newest: { column: 'createdon', ago: '10m' } }] },
      },
    }),
    {
      server: { at: '2026-12-31T22:00:00.000Z', frozen: false },
      situation: null,
      zone: null,
      tokens: 'server',
      pages: 'real',
      asOf: { date: '2026-11-30', apply: 'start' },
      exclude: ['contact.birthdate'],
      situations: {
        'quarter-end': { server: { at: '2026-12-31T16:00:00Z', frozen: true }, records: [] },
        back: { server: { at: 'now', frozen: false }, records: [] },
        outage: {
          server: null,
          records: [{ tables: ['x_error'], history: true, newest: { column: 'createdon', ago: '10m' } }],
        },
      },
    },
  );
  assert.equal(timeSettings({ server: 'now' }).server, null);
  // A date that went through JSON as the time it starts at.
  assert.equal(timeSettings({ asOf: '2026-11-30T00:00:00.000Z' }).asOf.date, '2026-11-30');
  for (const [value, message] of [
    ['now', /mirage\.time must be an object/],
    [{ sever: 'now' }, /Unknown setting mirage\.time\.sever/],
    [{ server: '3d' }, /mirage\.time\.server: .*write \+3d or -3d/],
    [{ server: { at: 'now', freeze: true } }, /Unknown setting mirage\.time\.server\.freeze/],
    [{ tokens: 'both' }, /tokens must be server or real/],
    [{ asOf: 'yesterday' }, /asOf must be the date/],
    [{ asOf: { date: '2026-11-30', apply: 'always' } }, /apply must be one of start, seed, never/],
    [{ exclude: 'birthdate' }, /exclude must be a list/],
    [{ situations: { 'Quarter End': { server: 'now' } } }, /is not a name/],
    [{ situations: { empty: {} } }, /needs server, records or both/],
    [{ situations: [] }, /situations must be an object/],
  ])
    assert.throws(() => timeSettings(value), message, JSON.stringify(value));
});

test('a move has one kind, and the parts that belong together', () => {
  assert.deepEqual(checkMove({ shift: '+3d' }), { tables: null, history: true, shift: '+3d' });
  assert.deepEqual(checkMove({ tables: ['X_Request'], filter: 'statecode eq 0', spread: { last: '24h' } }), {
    tables: ['x_request'],
    filter: 'statecode eq 0',
    history: true,
    spread: { last: '24h', column: 'createdon', mode: 'even' },
  });
  assert.deepEqual(checkMove({ tables: ['x_request'], at: { column: 'x_due', at: 'today' } }).at, {
    column: 'x_due',
    at: 'today',
    keep: false,
  });
  for (const [value, message] of [
    [{}, /exactly one of shift, newest, at, spread/],
    [{ shift: '+1d', spread: { last: '1d' } }, /exactly one/],
    [{ shift: '3d' }, /write \+3d or -3d/],
    [{ newest: { column: 'createdon', ago: '1h' } }, /tables must name/],
    [{ tables: ['a', 'b'], ids: ['11111111-1111-4111-8111-111111111111'], shift: '+1d' }, /exactly one table/],
    [{ tables: ['a'], ids: ['7'], shift: '+1d' }, /record ids/],
    [{ tables: ['a'], newest: { column: 'createdon' } }, /either ago .* or at/],
    [{ tables: ['a'], newest: { column: 'createdon', ago: '-1h' } }, /without a sign/],
    [{ tables: ['a'], spread: { last: '1d', mode: 'random' } }, /even or scale/],
    [{ tables: ['a'], spread: { from: 'today' } }, /last \(such as 24h\), or from and to/],
    [{ tables: ['a'], at: { column: 'createdon', at: 'now', keep: 'yes' } }, /keep must be true or false/],
  ])
    assert.throws(() => checkMove(value), message, JSON.stringify(value));
});
