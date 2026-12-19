// Conversion of one JSON scalar to the EDM type a column or parameter declares, as the Dataverse OData reader does it.
// Strings follow the .NET Framework parsers the reader calls: Int32.Parse, Double.Parse, Guid.Parse, Convert.FromBase64String
// and, for an instant, XmlConvert first and a culture-invariant DateTime.Parse after it (recorded native answers).
import { decimalParts } from './exact-numeric.mjs';
import { parseDataverseDecimalString } from './dataverse-decimal-input.mjs';
import { displayDouble, numberValue } from './dataverse-json-reader.mjs';
import { isDuration } from './dataverse-filter-values.mjs';
import { portalDateOnly } from './dataverse-values.mjs';

/** A value the reader refuses. `reason` is a finite name for the fault; `exception` is null for a bare CLR exception. */
export class ConversionFault extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}
const ODATA = 'Microsoft.OData.ODataException: ';
const DECIMAL_LIMIT = 79228162514264337593543950335n;
const SPACE = String.raw`[\t-\r ]*`;

/** The CLR type the reader gives a number: Int32, then Decimal for plain digits that fit, then Double. */
export function numberType(text) {
  if (/^-?\d+$/.test(text)) {
    const value = BigInt(text);
    if (value >= -2147483648n && value <= 2147483647n) return 'Int32';
  }
  return /e/i.test(text) || decimalText(text) === null ? 'Double' : 'Decimal';
}
// The digits of a Decimal, or null when the number is outside its range. A fraction beyond 28 digits is rounded.
function decimalText(text) {
  const parts = text.length > 160 ? null : decimalParts(text);
  if (!parts) return null;
  let { coefficient, scale } = parts;
  while (scale > 28) {
    coefficient /= 10n;
    scale--;
  }
  const size = coefficient < 0n ? -coefficient : coefficient;
  return size > DECIMAL_LIMIT ? null : text;
}
/** A scalar node as the CLR value prints in a message. */
export function scalarText(node) {
  if (node.type === 'boolean') return node.value ? 'True' : 'False';
  if (node.type === 'string') return node.value;
  if (numberType(node.text) === 'Double') return displayDouble(Number(node.text));
  return /^-0(?:\.0*)?$/.test(node.text) ? node.text.slice(1) : node.text;
}
const scalarType = (node) => {
  if (node.type === 'number') return numberType(node.text);
  return node.type === 'boolean' ? 'Boolean' : 'String';
};

const literal = (text, type) =>
  `${ODATA}Cannot convert the literal '${text}' to the expected type 'Edm.${type}'. ---> `;
function refuse(text, type, cause, reason, exception = 'System.FormatException') {
  throw new ConversionFault(`${literal(text, type)}${exception}: ${cause}`, reason);
}
const conflict = (type) =>
  new ConversionFault(
    `${ODATA}Cannot convert a value to target type 'Edm.${type}' because of conflict between input format string/number and parameter 'IEEE754Compatible' false/true.`,
    'ieee754-conflict',
  );

const NUMBER_FORMAT = 'Input string was not in a correct format.';
// The integer types: lowest value, first value beyond the highest, and the name an overflow gives the type.
const INTEGERS = {
  Int16: [-(2n ** 15n), 2n ** 15n, 'an Int16'],
  Int32: [-(2n ** 31n), 2n ** 31n, 'an Int32'],
  Int64: [-(2n ** 63n), 2n ** 63n, 'an Int64'],
  Byte: [0n, 256n, 'an unsigned byte'],
  SByte: [-128n, 128n, 'a signed byte'],
};
function integer(text, type) {
  if (!new RegExp(String.raw`^${SPACE}[+-]?\d+${SPACE}\0*$`).test(text))
    refuse(text, type, NUMBER_FORMAT, `format.${type}`);
  const value = BigInt(text.replace(/[\t-\r \0+]/g, ''));
  const [lowest, beyond, named] = INTEGERS[type];
  if (value < lowest || value >= beyond)
    refuse(
      text,
      type,
      `Value was either too large or too small for ${named}.`,
      `overflow.${type}`,
      'System.OverflowException',
    );
  return type === 'Int64' ? numberValue(String(value)) : Number(value);
}
const DOUBLE = new RegExp(String.raw`^${SPACE}[+-]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?${SPACE}\0*$`);
/* NOSONAR: the store keeps a non-finite double as its text, any other as a number */ function double(
  text,
  type = 'Double',
) {
  if (text === 'INF' || text === 'Infinity') return 'Infinity';
  if (text === '-INF' || text === '-Infinity') return '-Infinity';
  if (text === 'NaN') return 'NaN';
  if (!DOUBLE.test(text)) refuse(text, type, NUMBER_FORMAT, `format.${type}`);
  const value = Number(text.replace(/[\t-\r \0,]/g, ''));
  if (!Number.isFinite(type === 'Single' ? Math.fround(value) : value))
    refuse(
      text,
      type,
      `Value was either too large or too small for a ${type}.`,
      `overflow.${type}`,
      'System.OverflowException',
    );
  return value;
}
// The sign leads or trails the number (NumberStyles.Number), as dataverse-decimal-input.mjs reads it.
const DECIMAL_NUMBER = String.raw`(?:\d[\d,]*(?:\.\d*)?|\.\d+)`;
const DECIMAL_TEXT = new RegExp(`^${SPACE}(?:[+-]?${DECIMAL_NUMBER}|${DECIMAL_NUMBER}${SPACE}[+-])${SPACE}$`);
/* NOSONAR: a Decimal rounded to 28 digits is kept as parseDataverseDecimalString gives it */ function decimal(text) {
  if (!DECIMAL_TEXT.test(text)) refuse(text, 'Decimal', NUMBER_FORMAT, 'format.Decimal');
  const trimmed = text.replace(/[\t-\r ,+]/g, '');
  const signed = trimmed.endsWith('-') ? '-' + trimmed.slice(0, -1) : trimmed;
  const digits = signed.replace(/^(-?)\./, '$10.').replace(/\.$/, '');
  if (decimalText(digits) === null) throw decimalOverflow();
  // A fraction beyond 28 digits is rounded to 28, as the Decimal parser does.
  if (/\.\d{29}/.test(digits)) return parseDataverseDecimalString(digits);
  return numberValue(digits);
}
const decimalOverflow = () =>
  new ConversionFault(
    'System.OverflowException: Value was either too large or too small for a Decimal.',
    'overflow.Decimal',
  );
const BLANK = /[\s\0]/;
// The text without leading and trailing white space and NUL characters.
function withoutBlankEnds(text) {
  let start = 0;
  let end = text.length;
  while (start < end && BLANK.test(text[start])) start++;
  while (end > start && BLANK.test(text[end - 1])) end--;
  return text.slice(start, end);
}
function boolean(text) {
  const word = withoutBlankEnds(text).toLowerCase();
  if (word !== 'true' && word !== 'false')
    refuse(text, 'Boolean', 'String was not recognized as a valid Boolean.', 'format.Boolean');
  return word === 'true';
}
function date(text) {
  const value = portalDateOnly(text);
  if (!value) refuse(text, 'Date', `String '${text}' was not recognized as a valid Edm.Date.`, 'format.Date');
  return value;
}

const INVALID_LENGTH = 'Guid should contain 32 digits with 4 dashes (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).';
const INVALID_LETTER = 'Guid string should only contain hexadecimal characters.';
const NO_COMMA =
  "Could not find a comma, or the length between the previous token and the comma was zero (i.e., '0x,'etc.).";
/** Guid.Parse of the .NET Framework. Returns the lower-case dashed text. */
function clrGuid(source) {
  const fault = (message, at, exception) => refuse(source, 'Guid', message, `format.Guid.${at}`, exception);
  const text = source.trim();
  if (!text) fault('Unrecognized Guid format.', 'empty');
  if (text.includes('-')) return dashedGuid(text, fault);
  if (text.includes('{')) return hexGuid(text.replace(/\s/g, ''), fault);
  if (text.length !== 32) fault(INVALID_LENGTH, 'plain');
  if (!/^[\da-f]{32}$/i.test(text)) fault(INVALID_LETTER, 'plain-letter');
  return text.toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
function dashedGuid(text, fault) {
  const close = { '{': '}', '(': ')' }[text[0]];
  if (close ? text.length !== 38 || text[37] !== close : text.length !== 36) fault(INVALID_LENGTH, 'dashed');
  const body = close ? text.slice(1, 37) : text;
  if ([8, 13, 18, 23].some((at) => body[at] !== '-'))
    fault('Dashes are in the wrong position for GUID parsing.', 'dashed');
  const groups = body.split('-');
  // Each group goes through the integer parser, which accepts a sign and a 0x prefix.
  const hex = groups.map((group, index) => {
    const [, prefix, digits] = /^(\+?(?:0x)?)([\da-f]*)/i.exec(group);
    if (!digits && !prefix) fault('Could not find any recognizable digits.', 'digits');
    if (prefix.length + digits.length !== group.length)
      fault(index === 4 ? INVALID_LENGTH : INVALID_LETTER, index === 4 ? 'dashed' : 'dashed-letter');
    return digits.padStart(group.length, '0').toLowerCase();
  });
  return hex.join('-');
}
function hexGuid(text, fault) {
  const noPrefix = "Expected hex 0x in '{0}'.";
  if (text[0] !== '{') fault('Expected {0xdddddddd, etc}.', 'hex');
  let at = 1;
  const parts = [];
  const read = (end, missing, size, where) => {
    if (!/^0x/i.test(text.slice(at, at + 2))) fault(noPrefix, 'hex');
    at += 2;
    const stop = text.indexOf(end, at);
    if (stop <= at) fault(missing, where);
    const digits = text.slice(at, stop);
    if (!/^[\da-f]+$/i.test(digits)) fault('Could not find any recognizable digits.', 'hex-digits');
    const value = BigInt('0x' + digits);
    if (value >= 1n << BigInt(size * 4)) {
      const type = { 8: 'a UInt32', 4: 'a UInt32', 2: 'an unsigned byte' }[size];
      fault(`Value was either too large or too small for ${type}.`, 'hex-overflow', 'System.OverflowException');
    }
    parts.push(value.toString(16).padStart(size, '0'));
    at = stop + 1;
  };
  for (const size of [8, 4, 4]) read(',', NO_COMMA, size, 'hex');
  // The third group ends at a comma, which has to be followed by the brace of the byte list.
  if (text[at] !== '{') fault('Expected {0xdddddddd, etc}.', 'hex');
  at++;
  for (let index = 0; index < 7; index++) read(',', NO_COMMA, 2, 'hex-byte');
  read(
    '}',
    "Could not find a brace, or the length between the previous token and the brace was zero (i.e., '0x,'etc.).",
    2,
    'hex-byte',
  );
  if (text[at] !== '}') fault('Could not find the ending brace.', 'hex');
  if (at !== text.length - 1) fault('Additional non-parsable characters are at the end of the string.', 'hex');
  const bytes = parts.slice(3).join('');
  return `${parts[0]}-${parts[1]}-${parts[2]}-${bytes.slice(0, 4)}-${bytes.slice(4)}`;
}

/** Convert.FromBase64String as a message or null when the text is valid. */
export function base64Fault(text) {
  const chars = text.replace(/[\t\n\r ]/g, '');
  const body = chars.replace(/={1,2}$/, '');
  const bad =
    'The input is not a valid Base-64 string as it contains a non-base 64 character, more than two padding characters, or an illegal character among the padding characters. ';
  if (!/^[A-Za-z\d+/]*$/.test(body)) return bad;
  if (body.length === chars.length)
    return body.length % 4 ? 'Invalid length for a Base-64 char array or string.' : null;
  return chars.length % 4 ? 'Invalid length for a Base-64 char array or string.' : null;
}
function binary(text) {
  const cause = base64Fault(text);
  if (cause) refuse(text, 'Binary', cause, `format.Binary.${cause.startsWith('Invalid') ? 'length' : 'character'}`);
  return text.replace(/[\t\n\r ]/g, '');
}

const ZONED = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)/;
export const MINIMUM_INSTANT = '0001-01-01T00:00:00Z';
function instant(text, now) {
  const zoned = ZONED.exec(text);
  if (!zoned) return lenientInstant(text, now) ?? MINIMUM_INSTANT;
  if (zoned.index + zoned[0].length !== text.length)
    refuse(
      text,
      'DateTimeOffset',
      `The time zone information is missing on the DateTimeOffset value '${text}'. A DateTimeOffset value must contain the time zone information.`,
      'format.DateTimeOffset.zone',
    );
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(text);
  const value =
    parts &&
    isoInstant(
      parts.slice(1, 7).map((part) => Number(part ?? 0)),
      parts[7],
      parts[8],
    );
  if (!value)
    refuse(text, 'DateTimeOffset', `The string '${text}' is not a valid AllXsd value.`, 'format.DateTimeOffset');
  return value;
}
function isoInstant([year, month, day, hour, minute, second], fraction, zone = 'Z') {
  if (!year || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (!day || date.getUTCMonth() !== month - 1) return null;
  date.setUTCHours(hour, minute, second);
  const [, sign, hours, minutes] = /^([+-])(\d+):?(\d{2})?$/.exec(zone) ?? [];
  if (sign)
    date.setTime(date.getTime() - (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes ?? 0)) * 60000);
  const shown = date.getUTCFullYear();
  // A moment keeps its ticks, seven digits of the second (recorded native DateTime parameters).
  const ticks = /[1-9]/.test(fraction ?? '') ? fraction.slice(0, 8) : '';
  return shown < 1 || shown > 9999 ? null : date.toISOString().replace('.000Z', `${ticks}Z`);
}

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
const monthOf = (word) => {
  const name = word.toLowerCase();
  return MONTHS.findIndex((month) => name === month || name === month.slice(0, 3)) + 1;
};
const WEEKDAY = /^(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*,?\s+/i;
// A time at the end of a text: a clock, then AM or PM and a zone, each optional and after optional white space. The
// time starts the text or follows a run of T or white space, which belongs to the match.
const CLOCK = /(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?/y;
const HALF_DAY = /^\s*(?:(AM|PM)\s*)?/i;
const ZONE = /^(Z|GMT|[+-]\d{1,2}(?::?\d{2})?)?$/i;
// What follows a clock: [AM or PM, zone], each possibly undefined, or null when that is not all the rest. AM or PM taken
// as far as it goes leaves no white space or letter of it the zone could start with.
function clockEnd(rest) {
  const half = HALF_DAY.exec(rest);
  const zone = ZONE.exec(rest.slice(half[0].length));
  return zone && [half[1], zone[1]];
}
const TIME_LEAD = /[T\s]/i;
/**
 * The leftmost time that ends the text, as an exec result (index, then hour, minute, second, fraction, AM/PM, zone), or
 * null. The clock is read as far as it goes: a shorter one leaves a digit, colon or point no later part starts with.
 */
function timeAtEnd(text) {
  for (let at = 0; at < text.length; at++) {
    if (at > 0 && !TIME_LEAD.test(text[at - 1])) continue;
    CLOCK.lastIndex = at;
    const clock = CLOCK.exec(text);
    const end = clock && clockEnd(text.slice(CLOCK.lastIndex));
    if (!end) continue;
    let start = at;
    while (start > 0 && TIME_LEAD.test(text[start - 1])) start--;
    const match = [text.slice(start), clock[1], clock[2], clock[3], clock[4], end[0], end[1]];
    match.index = start;
    return match;
  }
  return null;
}
// The 24-hour hour of a clock hour with its AM or PM, or null when a 12-hour clock does not have it.
function clockHour(hour, half) {
  if (!half) return hour;
  if (hour < 1 || hour > 12) return null;
  return (hour % 12) + (/pm/i.test(half) ? 12 : 0);
}
// The zone of a numeric offset (+hh:mm), or null beyond 14 hours.
function offsetZone(offset) {
  const [, sign, hours, minutes = '00'] = /^([+-])(\d{1,2}):?(\d{2})?$/.exec(offset);
  if (Number(hours) * 60 + Number(minutes) > 840) return null;
  return `${sign}${hours.padStart(2, '0')}:${minutes}`;
}
/** DateTime.Parse with the invariant culture for the spellings clients send; null when it refuses the text. */
function lenientInstant(source, now) {
  let text = source.trim();
  let time = timeAtEnd(text);
  let zone = 'Z';
  if (time) text = text.slice(0, time.index).trim();
  else {
    // A date alone may carry the zone as well.
    const bare = /Z$/i.exec(text);
    if (bare) text = text.slice(0, -1).trim();
    time = [];
  }
  const [, hours = 0, minute = 0, second = 0, fraction, half, offset] = time;
  const hour = clockHour(Number(hours), half);
  if (hour === null) return null;
  if (offset && /^[+-]/.test(offset)) {
    const numeric = offsetZone(offset);
    if (numeric === null) return null;
    zone = numeric;
  }
  if (!text && !time.length) return null;
  const day = calendarDay(text.replace(WEEKDAY, ''), now);
  return day && isoInstant([...day, hour, Number(minute), Number(second)], fraction, zone);
}
function calendarDay(text, now) {
  if (!text) {
    const today = new Date(now);
    return [today.getUTCFullYear(), today.getUTCMonth() + 1, today.getUTCDate()];
  }
  let match = /^(\d{4})[-/.](\d{1,2})(?:[-/.](\d{1,2}))?$/.exec(text);
  if (match) return [Number(match[1]), Number(match[2]), Number(match[3] ?? 1)];
  match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
  if (match) return [Number(match[3]), Number(match[1]), Number(match[2])];
  match = /^([a-z]+)\.?\s+(\d{1,2})(?:,\s*|\s+)(\d{4})$/i.exec(text);
  if (match) return [Number(match[3]), monthOf(match[1]), Number(match[2])];
  match = /^(\d{1,2})[\s-]+([a-z]+)\.?[\s,-]+(\d{4})$/i.exec(text);
  if (match) return [Number(match[3]), monthOf(match[2]), Number(match[1])];
  return null;
}

// The types only an annotation of an undeclared property can name (live 2026-12-17): their text is checked, never stored.
function duration(text) {
  if (isDuration(text)) return text;
  const span = /^[^YM]*[DT]/.test(text);
  return refuse(
    text,
    'Duration',
    span ? `The string '${text}' is not a valid TimeSpan value.` : `The value '${text}' is not a valid duration value.`,
    span ? 'format.Duration.span' : 'format.Duration',
  );
}
function timeOfDay(text) {
  if (!/^(?:[01]?\d|2[0-3]):[0-5]?\d(?::[0-5]?\d(?:\.\d{1,7})?)?$/.test(text))
    refuse(text, 'TimeOfDay', `String '${text}' was not recognized as a valid Edm.TimeOfDay.`, 'format.TimeOfDay');
  return text;
}
const stream = (text) =>
  refuse(
    text,
    'Stream',
    "Invalid cast from 'System.String' to 'System.IO.Stream'.",
    'cast.Stream',
    'System.InvalidCastException',
  );

const STRINGS = {
  Int16: (text) => integer(text, 'Int16'),
  Byte: (text) => integer(text, 'Byte'),
  SByte: (text) => integer(text, 'SByte'),
  Single: (text) => double(text, 'Single'),
  Duration: duration,
  TimeOfDay: timeOfDay,
  Stream: stream,
  Int32: (text) => integer(text, 'Int32'),
  Int64: (text) => integer(text, 'Int64'),
  Double: (text) => double(text),
  Decimal: decimal,
  Boolean: boolean,
  Date: date,
  DateTimeOffset: instant,
  Guid: clrGuid,
  Binary: binary,
};

// The types whose JSON spelling IEEE754Compatible decides: a string with it, a number without it.
const IEEE754_TYPES = new Set(['Decimal', 'Int64']);
/**
 * Converts a scalar node to the named EDM type (without the Edm. prefix) and returns the JavaScript value the store takes.
 * Throws ConversionFault. `now` dates a time that names no day.
 */
export function convertScalar(node, type, { ieee754Compatible = false, now = Date.now() } = {}) {
  if (node.type === 'null') return null;
  if (node.type === 'string') return convertString(node.value, type, ieee754Compatible, now);
  const source = scalarType(node);
  if (source === type) {
    if (IEEE754_TYPES.has(type) && ieee754Compatible) throw conflict(type);
    return node.type === 'boolean' ? node.value : numberValue(node.text);
  }
  const converted = node.type === 'number' && otherNumber(node.text, type, source, ieee754Compatible);
  if (converted) return converted.value;
  throw new ConversionFault(
    `${literal(scalarText(node), type)}${ODATA}Cannot convert a value of type 'Edm.${source}' to the expected target type 'Edm.${type}'.`,
    `type.${source}`,
  );
}
// A number read as another numeric type, as { value }; null when the type takes none of its kind.
function otherNumber(text, type, source, ieee754Compatible) {
  if (type === 'Single') return { value: Number(text) };
  if (source === 'Int32' && ['Int16', 'Byte', 'SByte'].includes(type)) return { value: narrowedNumber(text, type) };
  if (['Decimal', 'Double', 'Int64'].includes(type)) return widenedNumber(text, type, source, ieee754Compatible);
  return null;
}
// An Int32 read as a smaller integer type.
function narrowedNumber(text, type) {
  try {
    return integer(text, type);
  } catch (error) {
    throw new ConversionFault(error.message, `range.${type}`);
  }
}
function convertString(value, type, ieee754Compatible, now) {
  if (type === 'String') return value;
  // An Int64 follows IEEE754Compatible as a Decimal does (live cov8-writes writes.r8-ieee754-decimal-on-row.big.*).
  if (IEEE754_TYPES.has(type) && !ieee754Compatible) throw conflict(type);
  return STRINGS[type](value, now);
}
// A number read as a wider type (Decimal, Double or Int64) as { value }, or null when its value does not fit the type.
// An Int64 takes an integer, written with or without a zero fraction.
function widenedNumber(text, type, source, ieee754Compatible) {
  if (type !== 'Double' && ieee754Compatible) throw conflict(type);
  if (type === 'Double') return { value: Number(text) };
  if (type === 'Decimal') return { value: decimalNumber(text) };
  if (source === 'Int32' || (source === 'Decimal' && /^-?\d+(?:\.0*)?$/.test(text)))
    return { value: numberValue(wholePart(text)) };
  return null;
}
// The text before its decimal point (a number text has no line break for `.` to stop at).
function wholePart(text) {
  const point = text.indexOf('.');
  return point === -1 ? text : text.slice(0, point);
}
// The text without its trailing zeros.
function withoutTrailingZeros(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === '0') end--;
  return text.slice(0, end);
}
// A double that becomes a Decimal keeps 15 significant digits.
function decimalNumber(text) {
  if (!/e/i.test(text) && decimalText(text) !== null) return numberValue(text);
  const value = Number(text);
  if (Math.abs(value) >= 7.922816251426434e28) throw decimalOverflow();
  return Math.abs(value) < 1e-28
    ? 0
    : numberValue(withoutTrailingZeros(Number(value.toPrecision(15)).toFixed(28)).replace(/\.$/, ''));
}
