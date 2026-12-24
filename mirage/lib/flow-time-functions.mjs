// The workflow functions that convert timestamps between time zones, read them in a locale and work with time spans:
// https://learn.microsoft.com/azure/logic-apps/expression-functions-reference#date-and-time-functions. A Windows time zone name
// maps to its IANA zone (windows-time-zones.mjs); the offsets are the ones of the local Intl database.
import { DataError } from './data-error.mjs';
import { dateFromTicks, dateTicks, flowDateCulture, flowTimestamp, formatTimestamp, netFormat } from './flow-dates.mjs';
import { localTimeFailure, timeZoneFailure } from './flow-template-errors.mjs';
import { numberCulture } from './liquid-number-format.mjs';
import { isTimeZoneName, zoneOffsetFunction } from './portal-query-time-zone.mjs';
import { WINDOWS_TIME_ZONES } from './windows-time-zones.mjs';

const fail = (message, status = 400, code = 'LocalFlowExpression') => {
  throw new DataError(message, status, code);
};
const DAY = 86400000;
const TICKS_PER_SECOND = 10000000n;
const TICKS_PER_DAY = 864000000000n;
const MAX_SPAN = 2n ** 63n - 1n;
const pad = (value, width) => String(value).padStart(width, '0');

// ---- Time zones
// The guide says that a name may need its punctuation removed: E South America Standard Time.
const plainName = (name) => name.replaceAll(/[.,()]/g, '').toLowerCase();
const PLAIN_ZONES = new Map(Object.entries(WINDOWS_TIME_ZONES).map(([name, zone]) => [plainName(name), zone]));
const zoneOf = (name) => (typeof name === 'string' ? (PLAIN_ZONES.get(plainName(name)) ?? name) : '');
// The messages name a zone as Windows does, also when the flow names the IANA zone.
const windowsName = (zone) => Object.entries(WINDOWS_TIME_ZONES).find(([, known]) => known === zone)?.[0] ?? zone;
// Names that the local Intl database takes and hosted flows refuse (recorded 2026-12-24): CET and an offset.
const REFUSED_ZONE = /^(?:cet$|[-+])/i;
function offsetOf(name, caller) {
  const zone = zoneOf(name);
  if (REFUSED_ZONE.test(zone) || !isTimeZoneName(zone)) throw timeZoneFailure(caller, name);
  return zoneOffsetFunction(zone);
}
const shifted = (date, minutes, unspecified) =>
  dateFromTicks(dateTicks(date) + BigInt(minutes) * 60n * TICKS_PER_SECOND, { __unspecified: unspecified });
const fromUtc = (date, offset) => shifted(date, offset(date.getTime()), true);
// A time that a clock change skips or repeats fails, as recorded on hosted flows on 2026-12-23.
function toUtc(date, offset, zone, caller) {
  const wall = date.getTime(),
    offsets = new Set(
      [offset(wall - DAY), offset(wall + DAY)].filter((minutes) => offset(wall - minutes * 60000) === minutes),
    );
  if (offsets.size !== 1) throw localTimeFailure(caller, formatTimestamp(date), windowsName(zoneOf(zone)));
  return shifted(date, -[...offsets][0], false);
}
function sourceTime(timestamp, zone, caller) {
  const date = flowTimestamp(timestamp),
    offset = offsetOf(zone, caller);
  if (date.__unspecified) return toUtc(date, offset, zone, caller);
  // A timestamp with a zone of its own is in UTC here.
  if (!isUtcName(zone))
    fail('A timestamp that names its own zone can be converted only from the source time zone UTC.');
  return date;
}
const isUtcName = (zone) => /^(?:utc|etc\/utc)$/i.test(zone);

// ---- Time spans
const SPAN = /^(?:(\d+)\.)?(\d+(?::\d{1,2}){1,3})(?:\.(\d{1,7}))?$/;
// The days, hours, minutes, seconds and fraction of a span without its sign; null when it is none. d:h:m:s has four
// parts, and h:m:s is d:h:m when its first part is no hour of a day.
function spanFields(text) {
  if (/^\d+$/.test(text)) return [text, 0, 0, 0, ''];
  const match = SPAN.exec(text);
  if (!match) return null;
  const [, days, clock, fraction = ''] = match,
    withDays = Boolean(days),
    parts = clock.split(':');
  if (parts.length === 4) return withDays ? null : [...parts, fraction];
  if (parts.length === 3 && !withDays && Number(parts[0]) > 23) return [...parts, 0, fraction];
  return [days ?? 0, ...parts, 0].slice(0, 4).concat(fraction);
}
function spanTicks(value) {
  const text = typeof value === 'string' ? value.trim() : '',
    negative = text.startsWith('-'),
    fields = spanFields(negative ? text.slice(1) : text);
  if (!fields) return fail('The time span is not valid.');
  const [hours, minutes, seconds] = fields.slice(1, 4).map(Number),
    fraction = fields[4];
  if (hours > 23 || minutes > 59 || seconds > 59) fail('A part of the time span is out of range.');
  const total =
    BigInt(fields[0]) * TICKS_PER_DAY +
    BigInt(hours * 3600 + minutes * 60 + seconds) * TICKS_PER_SECOND +
    BigInt(fraction.padEnd(7, '0'));
  if (total > MAX_SPAN) fail('The time span is out of range.');
  return negative ? -total : total;
}
function spanParts(ticks) {
  const size = ticks < 0n ? -ticks : ticks,
    seconds = Number((size % TICKS_PER_DAY) / TICKS_PER_SECOND);
  return {
    sign: ticks < 0n ? '-' : '',
    days: size / TICKS_PER_DAY,
    hours: Math.floor(seconds / 3600),
    minutes: Math.floor(seconds / 60) % 60,
    seconds: seconds % 60,
    fraction: pad(size % TICKS_PER_SECOND, 7),
  };
}
const clockText = (parts) => `${pad(parts.hours, 2)}:${pad(parts.minutes, 2)}:${pad(parts.seconds, 2)}`;
function constantSpan(ticks) {
  const parts = spanParts(ticks),
    fraction = Number(parts.fraction) ? '.' + parts.fraction : '';
  return parts.sign + (parts.days ? parts.days + '.' : '') + clockText(parts) + fraction;
}
const withoutZeros = (digits) => {
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  return digits.slice(0, end);
};
function standardSpan(ticks, format, decimal) {
  if (/^[ctT]$/.test(format)) return constantSpan(ticks);
  const parts = spanParts(ticks);
  if (format === 'G') return `${parts.sign}${parts.days}:${clockText(parts)}${decimal}${parts.fraction}`;
  if (format !== 'g') return invalidSpanFormat();
  const fraction = withoutZeros(parts.fraction),
    clock = `${parts.hours}:${pad(parts.minutes, 2)}:${pad(parts.seconds, 2)}`;
  return parts.sign + (parts.days ? parts.days + ':' : '') + clock + (fraction && decimal + fraction);
}
const invalidSpanFormat = () => fail('The format is not a valid time span format.');
const SPAN_TOKEN = /(([dhmsfF])\2*)|'([^']*)'|"([^"]*)"|\\([^])|%(?=[dhmsfF])/y;
const SPAN_RUNS = { d: 8, h: 2, m: 2, s: 2, f: 7, F: 7 };
const SPAN_UNITS = { d: 'days', h: 'hours', m: 'minutes', s: 'seconds' };
// A custom format writes no sign, as TimeSpan.ToString does.
function customSpan(ticks, format) {
  const parts = spanParts(ticks);
  let out = '';
  for (SPAN_TOKEN.lastIndex = 0; SPAN_TOKEN.lastIndex < format.length;) {
    const match = SPAN_TOKEN.exec(format);
    if (!match) return invalidSpanFormat();
    const [, token, letter, single, double, escaped] = match;
    if (token?.length > SPAN_RUNS[letter]) return invalidSpanFormat();
    out += token ? spanToken(token, parts) : (single ?? double ?? escaped ?? '');
  }
  return out;
}
function spanToken(token, parts) {
  const unit = SPAN_UNITS[token[0]];
  if (unit) return pad(parts[unit], token.length);
  const digits = parts.fraction.slice(0, token.length);
  return token[0] === 'F' ? withoutZeros(digits) : digits;
}
function formatTimeSpan([value, format, locale]) {
  const ticks = spanTicks(value),
    culture = netFormat(() => numberCulture(locale), '');
  if (typeof format !== 'string' || !format) return invalidSpanFormat();
  return format.length === 1 ? standardSpan(ticks, format, culture.number.decimal) : customSpan(ticks, format);
}

// ---- parseDateTime
const localDate = ({ year, month, day, hour = 0, minute = 0, second = 0, fraction = '' }) => {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  const valid =
    year >= 1 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    date.getUTCDate() === day &&
    hour < 24 &&
    minute < 60 &&
    second < 60;
  if (!valid) fail('The timestamp names a date or time that does not exist.');
  const seconds = BigInt(date.getTime() / 1000 + hour * 3600 + minute * 60 + second);
  return dateFromTicks(seconds * TICKS_PER_SECOND + BigInt(fraction.padEnd(7, '0')), { __unspecified: true });
};
function fullYear(text) {
  const year = Number(text);
  if (text.length > 2) return year;
  return year + (year < 50 ? 2000 : 1900);
}
function fullHour(hour, half) {
  if (half === null) return hour;
  if (hour < 1 || hour > 12) return fail('The hour does not fit an AM or PM time.');
  return (hour % 12) + (half ? 12 : 0);
}
const sameWord = (a, b) => a.localeCompare(b, 'en', { sensitivity: 'accent' }) === 0;
const withoutDot = (name) => name.replace(/\.$/, '');
const indexOfName = (names, word) => names.findIndex((name) => name && sameWord(withoutDot(name), word));
function monthOf(culture, word) {
  for (const names of [culture.months, culture.genitiveMonths, culture.shortMonths, culture.shortGenitiveMonths]) {
    const index = indexOfName(names, word);
    if (index >= 0) return index + 1;
  }
  return 0;
}
const weekdayOf = (culture, word) => Math.max(indexOfName(culture.days, word), indexOfName(culture.shortDays, word));
const notRecognized = () => fail('The timestamp is not a valid date and time in this locale.');

const CLOCK = /(?:^|[\sT])(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,7}))?)?\s*([^\s\d]+)?$/;
function clockParts(match, culture) {
  if (!match) return {};
  const [, hour, minute, second = '0', fraction = '', designator] = match;
  let half = null;
  if (designator) {
    const known = [culture.am, culture.pm, 'AM', 'PM'].findIndex((name) => name && sameWord(name, designator));
    if (known < 0) return notRecognized();
    half = known % 2 === 1;
  }
  return { hour: fullHour(Number(hour), half), minute: Number(minute), second: Number(second), fraction };
}
// The words of the date: numbers, a month name and a weekday. The other words of the long date pattern (de) are skipped.
function dateWords(text, culture) {
  const fillers = [...culture.patterns.D.matchAll(/'([^']*)'/g)].flatMap(([, words]) => words.split(/[\s,.]+/)),
    found = { numbers: [], month: 0, weekday: -1 };
  for (const word of text.split(/[\s,./-]+/).filter(Boolean)) {
    if (/^\d+$/.test(word)) found.numbers.push(word);
    else if (monthOf(culture, word) && !found.month) found.month = monthOf(culture, word);
    else if (weekdayOf(culture, word) >= 0 && found.weekday < 0) found.weekday = weekdayOf(culture, word);
    else if (!fillers.some((filler) => filler && sameWord(filler, word))) notRecognized();
  }
  return found;
}
function namedDate({ numbers, month }) {
  if (numbers.length !== 2) return notRecognized();
  const [first, second] = numbers,
    [year, day] = first.length > 2 ? [first, second] : [second, first];
  return { year: fullYear(year), month, day: Number(day) };
}
function numberedDate({ numbers }, culture) {
  if (numbers.length !== 3) return notRecognized();
  const order =
      numbers[0].length > 2 ? 'yMd' : [...new Set(culture.patterns.d.replaceAll(/'[^']*'|[^yMd]/g, ''))].join(''),
    value = (letter) => numbers[order.indexOf(letter)];
  return { year: fullYear(value('y')), month: Number(value('M')), day: Number(value('d')) };
}
function parseInCulture(text, culture) {
  const clock = CLOCK.exec(text),
    words = dateWords(clock ? text.slice(0, clock.index) : text, culture),
    date = localDate({
      ...(words.month ? namedDate(words) : numberedDate(words, culture)),
      ...clockParts(clock, culture),
    });
  if (words.weekday >= 0 && date.getUTCDay() !== words.weekday) fail('The day of the week does not fit the date.');
  return date;
}

// ---- parseDateTime with a format
const escapeRegExp = (text) => text.replaceAll(/[.*+?^${}()|[\]\\/-]/g, String.raw`\$&`);
const oneOf = (names) =>
  `(${names
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|')})`;
const DATE_TOKEN = /([dMyHhmsftFzK])\1*|'([^']*)'|"([^"]*)"|\\([^])|%(?=[^%])|([^])/g;
const digits = (run) => (run === 1 ? String.raw`(\d{1,2})` : String.raw`(\d{2})`);
const ZONE_TEXT = String.raw`(Z|[+-]\d{1,2}(?::?\d{2})?)`;
const DATE_FIELDS = {
  d: (run, { shortDays, days }) => (run > 2 ? ['weekday', oneOf(run === 3 ? shortDays : days)] : ['day', digits(run)]),
  M: (run, culture) => {
    if (run < 3) return ['month', digits(run)];
    const names = run === 3 ? ['shortMonths', 'shortGenitiveMonths'] : ['months', 'genitiveMonths'];
    return ['monthName', oneOf(names.flatMap((name) => culture[name]))];
  },
  y: (run) => ['year', run <= 2 ? digits(run) : String.raw`(\d{${run}})`],
  H: (run) => ['hour', digits(run)],
  h: (run) => ['hour', digits(run)],
  m: (run) => ['minute', digits(run)],
  s: (run) => ['second', digits(run)],
  f: (run) => ['fraction', String.raw`(\d{${run}})`],
  F: (run) => ['fraction', String.raw`(\d{0,${run}})`],
  t: (run, { am, pm }) => ['half', oneOf([am, pm].map((name) => (run === 1 ? name.slice(0, 1) : name)))],
  K: () => ['zone', ZONE_TEXT + '?'],
  z: () => ['zone', String.raw`([+-]\d{1,2}(?::?\d{2})?)`],
};
function exactPattern(format, culture) {
  const fields = [];
  let pattern = '';
  for (const [token, letter, single, double, escaped, plain] of format.matchAll(DATE_TOKEN)) {
    if (!letter) {
      // An open quotation, a backslash or a percent sign without a character behind it.
      if (plain && /['"\\%]/.test(plain)) return fail('The format is not a valid date and time format.');
      const literal = { ':': culture.timeSeparator, '/': culture.dateSeparator, '%': '' }[token];
      pattern += escapeRegExp(single ?? double ?? escaped ?? literal ?? token);
      continue;
    }
    const [field, text] = DATE_FIELDS[letter](token.length, culture);
    if (field === 'fraction' && token.length > 7) return fail('The format is not a valid date and time format.');
    if (fields.includes(field)) fail('The format names one part of the timestamp twice.');
    fields.push(field);
    pattern += text;
  }
  return { fields, pattern: new RegExp(`^${pattern}$`, 'i') };
}
function zoneMinutes(text) {
  if (text.toUpperCase() === 'Z') return 0;
  const [, sign, hours, minutes = '0'] = /^([+-])(\d{1,2}):?(\d{2})?$/.exec(text);
  return (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
}
function parseExact(text, format, culture) {
  const { fields, pattern } = exactPattern(format.length === 1 ? standardPattern(format, culture) : format, culture),
    match = pattern.exec(text);
  if (!match) return fail('The timestamp does not fit the format.');
  const value = Object.fromEntries(fields.map((field, index) => [field, match[index + 1]]));
  if (value.year === undefined || (value.month ?? value.monthName) === undefined || value.day === undefined)
    fail('The format needs a year, a month and a day.');
  const half = value.half === undefined ? null : sameWord(value.half, culture.pm.slice(0, value.half.length)),
    date = localDate({
      year: fullYear(value.year),
      month: value.monthName === undefined ? Number(value.month) : monthOf(culture, withoutDot(value.monthName)),
      day: Number(value.day),
      hour: fullHour(Number(value.hour ?? 0), half),
      minute: Number(value.minute ?? 0),
      second: Number(value.second ?? 0),
      fraction: value.fraction ?? '',
    });
  if (value.weekday !== undefined && date.getUTCDay() !== weekdayOf(culture, withoutDot(value.weekday)))
    fail('The day of the week does not fit the date.');
  return value.zone ? shifted(date, -zoneMinutes(value.zone), false) : date;
}
function standardPattern(format, culture) {
  if (!Object.hasOwn(culture.patterns, format)) fail('The format is not a valid date and time format.');
  return culture.patterns[format];
}
function parseDateTime([value, locale, format]) {
  if (typeof value !== 'string' || !value.trim()) fail('parseDateTime() requires a string that contains a timestamp.');
  const text = value.trim(),
    name = locale ?? 'en-US',
    culture = flowDateCulture(name);
  if (format != null) return formatTimestamp(parseExact(text, String(format), culture));
  // An ISO timestamp reads the same in every culture.
  if (/^\d{4}-\d/.test(text) || String(name).toLowerCase() === 'en-us') return formatTimestamp(flowTimestamp(text));
  return formatTimestamp(parseInCulture(text, culture));
}

/** The functions of this module by their lower-case name, each (arguments) => value. */
export const TIME_FUNCTIONS = {
  convertfromutc: ([timestamp, zone, format]) =>
    formatTimestamp(fromUtc(flowTimestamp(timestamp), offsetOf(zone, 'convertFromUtc')), format),
  converttoutc: ([timestamp, zone, format]) => formatTimestamp(sourceTime(timestamp, zone, 'convertToUtc'), format),
  converttimezone: ([timestamp, source, target, format]) =>
    formatTimestamp(
      fromUtc(sourceTime(timestamp, source, 'convertTimeZone'), offsetOf(target, 'convertTimeZone')),
      format,
    ),
  datedifference: ([start, end]) => constantSpan(dateTicks(flowTimestamp(end)) - dateTicks(flowTimestamp(start))),
  formattimespan: formatTimeSpan,
  parsedatetime: parseDateTime,
};
