// The date and time functions of the workflow definition language, guid() and the due time of a Wait action. The clock and id
// source are the run's (store.clock and store.ids), so a fixed store gives the same timestamps and GUIDs on every run.
import { DataError } from './data-error.mjs';
import { LiquidError, formatNetDate, parseNetDate } from './liquid-dotnet.mjs';
import { dateCulture } from './liquid-number-format.mjs';
import { inputsFailureText } from './flow-template-errors.mjs';
import { systemClock, systemIds } from './runtime-clock.mjs';

const fail = (message, status = 400, code = 'LocalFlowExpression') => {
  throw new DataError(message, status, code);
};
// The units of a Wait interval. Month is a calendar month (waitDue).
const UNIT_MS = { Second: 1000, Minute: 60000, Hour: 3600000, Day: 86400000, Week: 604800000 };
// A timestamp is a date with its sub-millisecond ticks (__netTicks, set by parseNetDate). __unspecified marks one written
// without a zone: it is computed as UTC, and its result names no zone either.
const TICKS_PER_MS = 10000n;
const TICK_SPANS = new Map([
  ['adddays', 864000000000n],
  ['addhours', 36000000000n],
  ['addminutes', 600000000n],
  ['addseconds', 10000000n],
]);
const TIME_UNIT_TICKS = new Map([
  ['second', 10000000n],
  ['minute', 600000000n],
  ['hour', 36000000000n],
  ['day', 864000000000n],
  ['week', 6048000000000n],
]);
const START_RESETS = { hour: { minute: 0 }, day: { hour: 0, minute: 0 }, month: { day: 1, hour: 0, minute: 0 } };
const GUID_FORMATS = new Set(['N', 'D', 'B', 'P', 'X']);
export const DATE_FUNCTIONS = new Set([
  ...TICK_SPANS.keys(),
  'utcnow',
  'formatdatetime',
  'addtotime',
  'subtractfromtime',
  'startofday',
  'startofhour',
  'startofmonth',
  'dayofweek',
  'dayofmonth',
  'dayofyear',
  'guid',
  'getfuturetime',
  'getpasttime',
]);
// The zone at the end of a timestamp: a name, or an offset after a time or an ISO date.
const ZONE_NAME = /(?:Z|GMT|UTC)$/i;
const ZONE_OFFSET = /[+-]\d{2}:?\d{2}$/;
const BEFORE_OFFSET = /:\d{2}(?:\.\d+)?$|^\d{4}-\d{1,2}-\d{1,2}$/;
function namesZone(text) {
  const offset = ZONE_OFFSET.exec(text);
  return ZONE_NAME.test(text) || (offset !== null && BEFORE_OFFSET.test(text.slice(0, offset.index).trimEnd()));
}
// A time without a date would read the wall clock, so it is refused as a timestamp.
const TIME_ONLY = /^\d{1,2}:\d{2}(?::\d{2})?\s*(?:[AaPp][Mm]?)?$/;
const sameKind = (date, source) => {
  if (source.__unspecified) date.__unspecified = true;
  return date;
};
function utcParts(date) {
  return {
    __unspecified: date.__unspecified,
    year: date.getUTCFullYear(),
    month: date.getUTCMonth(),
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
    ms: date.getUTCMilliseconds(),
    ticks: date.__netTicks ?? 0,
  };
}
// A result date lies in years 0001 to 9999, as .NET's DateTime does. An invalid date has a NaN year and fails here too.
function resultDate(date) {
  const year = date.getUTCFullYear(),
    inRange = Number.isInteger(year) && year >= 1 && year <= 9999;
  if (!inRange) fail('The result is outside the supported date range.');
  return date;
}
function dateFromParts(parts) {
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month, parts.day);
  date.setUTCHours(parts.hour, parts.minute, parts.second, parts.ms);
  date.__netTicks = parts.ticks;
  return sameKind(resultDate(date), parts);
}
/** The date of a number of ticks since 1970, of the same kind as source. */
export function dateFromTicks(total, source = {}) {
  const ticks = ((total % TICKS_PER_MS) + TICKS_PER_MS) % TICKS_PER_MS,
    date = resultDate(new Date(Number((total - ticks) / TICKS_PER_MS)));
  date.__netTicks = Number(ticks);
  return sameKind(date, source);
}
/** The ticks (100 ns) of a date since 1970. */
export function dateTicks(date) {
  return BigInt(date.getTime()) * TICKS_PER_MS + BigInt(date.__netTicks ?? 0);
}
/** The date of a timestamp argument; refused when it is not one. */
export function flowTimestamp(value) {
  const date = typeof value === 'string' && !TIME_ONLY.test(value.trim()) ? parseNetDate(value) : null;
  if (!date) fail('The timestamp is not a valid date and time.');
  if (!namesZone(value.trim())) date.__unspecified = true;
  return date;
}
function wholeInterval(value) {
  if (!Number.isSafeInteger(value)) fail('The interval must be a whole number.');
  return value;
}
function daysInMonth(year, month) {
  const last = new Date(0);
  last.setUTCFullYear(year, month + 1, 0);
  return last.getUTCDate();
}
// The month moves by whole months and the day is clamped to the last day of the target month, as DateTime.AddMonths does.
function addCalendarMonths(date, months) {
  const parts = utcParts(date),
    index = parts.year * 12 + parts.month + months,
    year = Math.floor(index / 12),
    month = index - year * 12;
  return dateFromParts({ ...parts, year, month, day: Math.min(parts.day, daysInMonth(year, month)) });
}
function addTimeUnit(date, interval, unit) {
  const name = String(unit).toLowerCase();
  if (TIME_UNIT_TICKS.has(name))
    return dateFromTicks(dateTicks(date) + BigInt(interval) * TIME_UNIT_TICKS.get(name), date);
  if (name === 'month') return addCalendarMonths(date, interval);
  if (name === 'year') return addCalendarMonths(date, interval * 12);
  const message = (value) => `Unsupported time unit: ${value}.`;
  throw Object.assign(new DataError(message(String(unit)), 400, 'LocalFlowExpression'), {
    sealed: message('(hidden)'),
  });
}
// The words of an English date.
const KNOWN_WORDS = new Set(
  (
    't z a am p pm gmt utc sun sunday mon monday tue tues tuesday wed wednesday thu thur thurs thursday fri friday sat ' +
    'saturday jan january feb february mar march apr april may jun june jul july aug august sep september oct october nov ' +
    'november dec december'
  ).split(' '),
);
// The instant of until.timestamp in ms. Only a time in UTC that ends in Z is one, also when it lies in the past.
function untilInstant(timestamp, name, sealed) {
  const text = timestamp.trim(),
    parsed = parseNetDate(text);
  if (!parsed) {
    const word = [...text.matchAll(/[A-Za-z]+/g)].find(([letters]) => !KNOWN_WORDS.has(letters.toLowerCase())),
      detail = word ? ` There is an unknown word starting at index '${word.index}'.` : '';
    fail(
      inputsFailureText(
        name,
        `The string '${sealed ? '(hidden)' : timestamp}' was not recognized as a valid DateTime.${detail}`,
      ),
      400,
      'InvalidTemplate',
    );
  }
  if (!text.endsWith('Z'))
    fail(
      "The 'timestamp' value of the 'Wait' action 'until' inputs must be specified in UTC using the round-trip date/time " +
        "pattern (for example, '2015-10-22T10:00:00Z'). For details please review the Standard Date and Time Format Strings " +
        'of the .Net framework.',
      400,
      'BadRequest',
    );
  return parsed.getTime();
}
/** The instant the Wait action `name` ends, as ISO text. The failure of a `sealed` run does not quote the timestamp. */
export function waitDue(inputs, now, name, { sealed = false } = {}) {
  const timestamp = inputs?.until?.timestamp,
    { count, unit } = inputs?.interval ?? {},
    amount = Number(count);
  let due = Number.NaN;
  if (timestamp != null) {
    if (typeof timestamp === 'string') due = untilInstant(timestamp, name, sealed);
  } else if (unit === 'Month') {
    if (Number.isSafeInteger(amount) && amount >= 0) due = addCalendarMonths(new Date(now), amount).getTime();
  } else if (Number.isFinite(amount) && amount >= 0) due = now + amount * UNIT_MS[unit];
  const date = new Date(due);
  if (Number.isNaN(date.getTime()))
    fail(
      'A Wait action needs interval { count, unit: Second|Minute|Hour|Day|Week|Month } (whole months) or until.timestamp.',
    );
  return date.toISOString();
}
function startOf(date, unit) {
  return dateFromParts({ ...utcParts(date), second: 0, ms: 0, ticks: 0, ...START_RESETS[unit] });
}
function dayOfYear(date) {
  const january = new Date(0);
  january.setUTCFullYear(date.getUTCFullYear(), 0, 1);
  return Math.round((startOf(date, 'day').getTime() - january.getTime()) / 86400000) + 1;
}
/** Runs a .NET formatter: an unknown culture and an invalid format fail the expression. */
export function netFormat(run, invalidFormat) {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof LiquidError)) throw error;
    const unknown = error.netType === 'System.Globalization.CultureNotFoundException';
    return fail(unknown ? 'The locale is not a known culture name.' : invalidFormat);
  }
}
/** The date names and patterns of a locale argument. A culture with another calendar is not approximated. */
export function flowDateCulture(locale) {
  const culture = netFormat(() => dateCulture(locale), '');
  if (culture.calendar !== 'GregorianCalendar')
    fail(`The calendar of the locale ${locale} is not supported.`, 501, 'LocalFlowUnsupported');
  return culture;
}
/** The text of a date in a format ("o" without one) and a locale (en-us without one). */
export function formatTimestamp(date, format, locale) {
  const english = locale == null || String(locale).toLowerCase() === 'en-us',
    culture = english ? undefined : flowDateCulture(locale);
  return netFormat(
    () => formatNetDate(date, format ?? 'o', { culture, unspecified: Boolean(date.__unspecified) }),
    'The format is not a valid date and time format.',
  );
}
function guidText(id, format = 'D') {
  const spec = String(format).toUpperCase();
  if (!GUID_FORMATS.has(spec)) fail('The GUID format must be N, D, B, P or X.');
  const hex = String(id).replaceAll('-', '').toLowerCase(),
    dashed = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  if (spec === 'N') return hex;
  if (spec === 'B') return '{' + dashed + '}';
  if (spec === 'P') return '(' + dashed + ')';
  if (spec === 'X') {
    const bytes = Array.from({ length: 8 }, (_, i) => '0x' + hex.slice(16 + 2 * i, 18 + 2 * i)).join(',');
    return `{0x${hex.slice(0, 8)},0x${hex.slice(8, 12)},0x${hex.slice(12, 16)},{${bytes}}}`;
  }
  return dashed;
}
// A volatile draw (utcNow, guid, rand) of a tracked run takes the next value of the run's tape when an earlier attempt recorded one, and
// otherwise draws and records it. The key is the action's path (its loop iteration included), the draw kind and the draw's index
// within that action, so an action that a resume replays from its journal evaluates nothing and cannot shift another action's draws.
export function volatileDraw(state, kind, fresh) {
  const draws = state.draws;
  if (!draws?.tape) return fresh();
  const key = `${draws.at}|${kind}|${draws.next++}`;
  if (!Object.hasOwn(draws.tape, key)) draws.tape[key] = fresh();
  return draws.tape[key];
}
const currentTime = (state) =>
  dateFromTicks(
    BigInt(volatileDraw(state, 'utcnow', () => Math.trunc(Number((state.clock ?? systemClock).now())))) * TICKS_PER_MS,
  );
/** The value of a date and time function of DATE_FUNCTIONS, by its lower-case name. */
export function evaluateDateFunction(n, a, state) {
  if (TICK_SPANS.has(n)) {
    const date = flowTimestamp(a[0]);
    return formatTimestamp(
      dateFromTicks(dateTicks(date) + BigInt(wholeInterval(a[1])) * TICK_SPANS.get(n), date),
      a[2],
    );
  }
  switch (n) {
    case 'utcnow':
      return formatTimestamp(currentTime(state), a[0]);
    case 'getfuturetime':
      return formatTimestamp(addTimeUnit(currentTime(state), wholeInterval(a[0]), a[1]), a[2]);
    case 'getpasttime':
      return formatTimestamp(addTimeUnit(currentTime(state), -wholeInterval(a[0]), a[1]), a[2]);
    case 'formatdatetime':
      return formatTimestamp(flowTimestamp(a[0]), a[1], a[2]);
    case 'addtotime':
      return formatTimestamp(addTimeUnit(flowTimestamp(a[0]), wholeInterval(a[1]), a[2]), a[3]);
    case 'subtractfromtime':
      return formatTimestamp(addTimeUnit(flowTimestamp(a[0]), -wholeInterval(a[1]), a[2]), a[3]);
    case 'startofday':
    case 'startofhour':
    case 'startofmonth':
      return formatTimestamp(startOf(flowTimestamp(a[0]), n.slice(7)), a[1]);
    case 'dayofweek':
      return flowTimestamp(a[0]).getUTCDay();
    case 'dayofmonth':
      return flowTimestamp(a[0]).getUTCDate();
    case 'dayofyear':
      return dayOfYear(flowTimestamp(a[0]));
    default:
      return guidText(
        volatileDraw(state, 'guid', () => (state.ids ?? systemIds).uuid()),
        a[0],
      );
  }
}
