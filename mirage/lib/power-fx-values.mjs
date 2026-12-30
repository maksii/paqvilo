import { DataError } from './data-error.mjs';
import { carryRow } from './power-fx-rows.mjs';
import {
  compareNumeric,
  decimalParts,
  decimalText,
  exactNumeric,
  isExactNumeric,
  multiplyNumeric,
  numericPair,
} from './exact-numeric.mjs';
// ---- Values

// Learn, "Error handling" (ErrorKind enum values) and the Power Fx SDK ErrorKind enum.
export const ErrorKind = Object.freeze({
  None: 0,
  Sync: 1,
  MissingRequired: 2,
  CreatePermission: 3,
  EditPermissions: 4,
  DeletePermissions: 5,
  Conflict: 6,
  NotFound: 7,
  ConstraintViolated: 8,
  GeneratedValue: 9,
  ReadOnlyValue: 10,
  Validation: 11,
  Unknown: 12,
  Div0: 13,
  BadLanguageCode: 14,
  BadRegex: 15,
  InvalidFunctionUsage: 16,
  FileNotFound: 17,
  AnalysisError: 18,
  ReadPermission: 19,
  NotSupported: 20,
  InsufficientMemory: 21,
  QuotaExceeded: 22,
  Network: 23,
  Numeric: 24,
  InvalidArgument: 25,
  Internal: 26,
  NotApplicable: 27,
  Timeout: 28,
  ServiceUnavailable: 29,
  InvalidJSON: 30,
  Custom: 1000,
});

export class FxError {
  constructor(errors) {
    this.errors = errors;
  }
}
export const fxError = (kind, message) => new FxError([{ Kind: kind, Message: message }]);
// The data source's own refusal (a DataError: privilege, validation, not found) behind an error record.
export const CAUSE = Symbol('power-fx.cause');
// Where in the formula an error record arose: [start, end], or null for a record that the formula wrote itself.
export const SPAN = Symbol('power-fx.span');
/**
 * The error that a function or an operator answers for an operand: the operand itself when it is an error, all errors of a
 * table that holds a row in error, else null. The table itself is no error (Learn, "Errors in tables").
 */
export function operandError(value) {
  if (value instanceof FxError) return value;
  const failed = Array.isArray(value) ? value.filter((row) => row instanceof FxError) : [];
  if (failed.length === 0) return null;
  return failed.length === 1 ? failed[0] : new FxError(failed.flatMap((error) => error.errors));
}
/** Gives the records of an error value the place of the node that made them; a record keeps its first place. */
export function located(value, span = null) {
  if (value instanceof FxError)
    for (const record of value.errors)
      if (!Object.hasOwn(record, SPAN)) Object.defineProperty(record, SPAN, { value: span });
  return value;
}

// kind 'datetime': ms is the UTC instant; tzi marks a time zone independent value (UTCNow, a TimeZoneIndependent column) whose
// parts read in UTC. kind 'date': ms is UTC midnight of the calendar date. kind 'time': ms since midnight.
export class FxDate {
  constructor(kind, ms, tzi = false) {
    this.kind = kind;
    this.ms = ms;
    this.tzi = tzi;
  }
}
// A source-declared option enum: labels are case-insensitive and unknown members are errors.
export class FxEnum {
  constructor(name, entries) {
    this.name = name;
    this.entries = new Map(
      Object.entries(entries).map(([label, value]) => [label.toLowerCase(), new FxChoice(name, label, value)]),
    );
  }
}
export class FxChoice {
  constructor(enumName, label, value) {
    this.enumName = enumName;
    this.label = label;
    this.value = value;
  }
}
// Text-valued Canvas control properties implicitly display a choice's localized label.
export const choiceDisplayValue = (value) => (value instanceof FxChoice ? value.label : value);
export class FxGuid {
  constructor(text) {
    this.value = String(text).toLowerCase();
  }
  toString() {
    return this.value;
  }
}
export class FxUntyped {
  constructor(raw) {
    this.raw = raw;
  }
}
// A related record (a Dataverse lookup) read on first use. table and id identify it; load() answers the record or null.
export class FxRecordRef {
  constructor(table, id, load) {
    this.table = table;
    this.id = String(id).toLowerCase();
    this.load = load;
  }
  get record() {
    if (!('cached' in this)) this.cached = this.load();
    return this.cached;
  }
}
// A delegable table: adapter (power-fx-dataverse.mjs) answers reads, writes and the OData translation of columns; query
// holds the delegated filters, order and top so far.
export class FxDataSource {
  constructor(name, adapter, query = defaultDataSourceQuery()) {
    this.name = name;
    this.adapter = adapter;
    this.query = query;
  }
  with(change) {
    return new FxDataSource(this.name, this.adapter, { ...this.query, ...change });
  }
}
function defaultDataSourceQuery() {
  return { filters: [], orderby: [], top: null };
}
// A record's display-name aliases (Dataverse 'Display Name' -> logical name), kept off the enumerable fields.
export const ALIASES = Symbol('power-fx.aliases');

export const isBlank = (v) => v === null || v === undefined;
export const isRecord = (v) =>
  v !== null &&
  typeof v === 'object' &&
  !isExactNumeric(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
// A host record marked with LAZY (a canvas control whose properties are getters) is used as it is: toFx never reads its
// properties, so a property is evaluated only when a formula selects it.
export const LAZY = Symbol.for('power-fx.lazy');

// JS value -> Power Fx value: arrays become tables (scalars in a Value column), plain objects records, Date a DateTime.
export function toFx(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object' && value[LAZY]) return value;
  if (value instanceof Date) return new FxDate('datetime', value.getTime());
  if (Array.isArray(value)) return value.map((item) => (isRecord(item) ? toFx(item) : { Value: toFx(item) }));
  if (isRecord(value)) {
    const record = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toFx(item)]));
    if (value[ALIASES]) record[ALIASES] = value[ALIASES];
    return carryRow(value, record);
  }
  return value;
}

// Power Fx value -> JSON-shaped value for hosts: a date/time as ISO 8601 text, a GUID as text, a related record as
// { id, logical_name }, a data source read in full. An error throws (the host decides its envelope).
export function fromFx(value, fx = null) {
  if (value === null || value === undefined) return null;
  if (value instanceof FxError) throw runtimeError(value, true);
  if (value instanceof FxDate) return isoOf(value);
  if (value instanceof FxFloat) return value.value;
  if (value instanceof FxChoice) return value.value;
  if (value instanceof FxGuid) return value.value;
  if (value instanceof FxUntyped) return value.raw;
  if (value instanceof FxRecordRef) return { id: value.id, logical_name: value.table };
  if (value instanceof FxDataSource) return fromFx(readAll(fx, value, 'fromFx'), fx);
  if (Array.isArray(value)) return value.map((item) => fromFx(item, fx));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fromFx(item, fx)]));
  return value;
}

/** The DataError a host answers for an error value: 400 PowerFxError with the first Learn error record. */
export function runtimeError(error, nested = false) {
  const first = error.errors[0] ?? { Kind: ErrorKind.Unknown, Message: 'Unknown error.' };
  // A refused data-source write answers the data source's own error (the Web API envelope), not a generic formula error.
  if (first[CAUSE]) return first[CAUSE];
  const kind = Object.keys(ErrorKind).find((name) => ErrorKind[name] === first.Kind) ?? String(first.Kind);
  return new DataError(String(first.Message ?? kind), 400, 'PowerFxError', {
    kind,
    errorKind: first.Kind,
    errors: error.errors,
    ...(nested ? { nested } : {}),
  });
}

// ---- Dates and time zones

export const DAY = 86_400_000;
const zoneFormats = new Map();
// Offset (ms) of an IANA zone at a UTC instant, from Intl (stdlib); 0 for UTC.
export function zoneOffset(utcMs, timeZone) {
  if (!timeZone || timeZone === 'UTC') return 0;
  if (!zoneFormats.has(timeZone))
    zoneFormats.set(
      timeZone,
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      }),
    );
  const parts = Object.fromEntries(
    zoneFormats
      .get(timeZone)
      .formatToParts(new Date(utcMs))
      .map((p) => [p.type, Number(p.value)]),
  );
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return wall - Math.floor(utcMs / 1000) * 1000;
}
// Wall-clock ms (a UTC-shaped number) of a date/time value in the zone its parts read in.
export function wallOf(date, timeZone) {
  if (date.kind !== 'datetime' || date.tzi) return date.ms;
  return date.ms + zoneOffset(date.ms, timeZone);
}
// The value of the given kind at a wall-clock time.
export function fromWall(kind, wall, timeZone, tzi = false) {
  if (kind === 'date') return new FxDate('date', Math.floor(wall / DAY) * DAY);
  if (kind === 'time') return new FxDate('time', ((wall % DAY) + DAY) % DAY);
  if (tzi || !timeZone || timeZone === 'UTC') return new FxDate('datetime', wall, tzi);
  const guess = wall - zoneOffset(wall, timeZone);
  return new FxDate('datetime', wall - zoneOffset(guess, timeZone));
}
const pad = (n, width = 2) => String(n).padStart(width, '0');
export function isoOf(date) {
  const d = new Date(date.ms);
  if (date.kind === 'date') return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  if (date.kind === 'time')
    return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
  return d.toISOString();
}

// Date/time text -> value. ISO 8601 (an offset or Z is honoured; without one the text is wall time in the host zone),
// en-US M/D/YYYY with an optional time and AM/PM, and what Date.parse reads as a last resort.
// Power Fx parses with the language's patterns; only en-US forms are read here.
// A calendar date and time of day that exist (no month 13, no February 30, no hour 24): Learn ("DateValue"): text that is
// not a valid date answers an error, it does not roll over.
function wallOfParts(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const d = new Date(wall);
  const valid =
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day &&
    hour < 24 &&
    minute < 60 &&
    second < 60;
  return valid ? wall : Number.NaN;
}
const ISO_DATE_PATTERN = String.raw`^(\d{4})-(\d{2})-(\d{2})`;
const ISO_TIME_PATTERN = String.raw`(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,7}))?)?)?`;
const ISO_ZONE_PATTERN = String.raw`\s*(Z|[+-]\d{2}:?\d{2})?$`;
function parseIsoDateText(value) {
  const match = new RegExp(ISO_DATE_PATTERN + ISO_TIME_PATTERN + ISO_ZONE_PATTERN, 'i').exec(value);
  if (!match) return null;
  const wall = wallOfParts(
    +match[1],
    +match[2],
    +match[3],
    +(match[4] ?? 0),
    +(match[5] ?? 0),
    +(match[6] ?? 0),
    Number(
      String(match[7] ?? '0')
        .slice(0, 3)
        .padEnd(3, '0'),
    ),
  );
  let zoned = null;
  if (match[8]) {
    if (match[8].toUpperCase() === 'Z') zoned = 0;
    else
      zoned =
        (match[8].startsWith('-') ? -1 : 1) * (Number(match[8].slice(1, 3)) * 60 + Number(match[8].slice(-2))) * 60_000;
  }
  return { wall, zoned };
}
const DMY_DATE_PATTERN = String.raw`^(\d{1,2})\/(\d{1,2})\/(\d{2,4})`;
const DMY_TIME_PATTERN = String.raw`(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$`;
// A slash date is month first unless dayFirst is set (the day and month order of the language in DateValue's argument).
function parseDmyDateText(value, kind, app, dayFirst = false) {
  const match = new RegExp(DMY_DATE_PATTERN + DMY_TIME_PATTERN, 'i').exec(value);
  if (!match) return null;
  let hour = +(match[4] ?? 0);
  if (match[7]) hour = (hour % 12) + (match[7].toUpperCase() === 'PM' ? 12 : 0);
  const year = match[3].length === 2 ? 2000 + Number(match[3]) : Number(match[3]);
  const [month, day] = dayFirst ? [+match[2], +match[1]] : [+match[1], +match[2]];
  // Native Canvas normalizes numeric slash-date parts: en-US13/01/2024 is January1,2025, rather than a parse error.
  return {
    wall:
      kind === 'date' && app === 'canvas'
        ? Date.UTC(year, month - 1, day, hour, +(match[5] ?? 0), +(match[6] ?? 0))
        : wallOfParts(year, month, day, hour, +(match[5] ?? 0), +(match[6] ?? 0)),
    zoned: null,
  };
}
function parseTimeDateText(value, kind) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?\s*(AM|PM)?$/i.exec(value);
  if (!match) return null;
  let hour = Number(match[1]);
  if (match[5]) hour = (hour % 12) + (match[5].toUpperCase() === 'PM' ? 12 : 0);
  // TimeValue accepts hours beyond a day and returns their time of day (official PAC: 25:00 -> 01:00).
  if (kind === 'time' && !match[5]) hour %= 24;
  return {
    wall: wallOfParts(1970, 1, 1, hour, +match[2], +(match[3] ?? 0), Number(String(match[4] ?? '0').padEnd(3, '0'))),
    zoned: null,
    invalidForDateTime: kind === 'datetime',
  };
}
function parseDateText(text, kind, timeZone, app, dayFirst) {
  const value = String(text).trim();
  if (!value) return null;
  let parsed =
    parseIsoDateText(value) ?? parseDmyDateText(value, kind, app, dayFirst) ?? parseTimeDateText(value, kind);
  if (!parsed) {
    const timestamp = Date.parse(value);
    if (Number.isNaN(timestamp)) return null;
    const d = new Date(timestamp);
    parsed = {
      wall: Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()),
      zoned: null,
    };
  }
  if (parsed.invalidForDateTime) return null;
  const { wall, zoned } = parsed;
  if (Number.isNaN(wall)) return null;
  if (zoned !== null) {
    const utc = wall - zoned;
    return kind === 'datetime'
      ? new FxDate('datetime', utc)
      : fromWall(kind, utc + zoneOffset(utc, timeZone), timeZone);
  }
  return fromWall(kind, wall, timeZone);
}

// ---- Coercion (Learn, "Data types" and the Value, Text and Boolean functions)

export const round15 = (n) => (Number.isFinite(n) && !Number.isInteger(n) ? Number(n.toPrecision(15)) : n);

// Decimal (the default number type of Dataverse formula columns, Learn "Create formula columns with decimal, whole number,
// float, and choice data types") is exact: a JS number when the decimal digits fit one exactly, else an exact-numeric value
// (exact-numeric.mjs, the store's own representation). Float (Float(), Sqrt, Ln, Exp, Power, ^ and float columns, which
// Learn says return float, and any arithmetic with a float operand) is an FxFloat double.
export class FxFloat {
  constructor(value) {
    this.value = value;
  }
}
export const isNumeric = (v) => typeof v === 'number' || isExactNumeric(v) || v instanceof FxFloat;
const DECIMAL_PLACES = 28;
// Exact decimal arithmetic on numbers and exact-numeric values. Division keeps every digit of a terminating quotient and
// rounds a recurring one half away from zero at 28 places.
/* NOSONAR: mixed return values are part of the contract */ export function decimalArithmetic(op, a, b) {
  try {
    return exactArithmetic(op, a, b);
  } catch (error) {
    // Learn ("Error handling", ErrorKind.Numeric): a numeric overflow is an error value, never an exception.
    if (error?.code === 'NumericPrecisionUnsupported')
      return fxError(ErrorKind.Numeric, 'Invalid operation: the number is out of range.');
    throw error;
  }
}
/* NOSONAR: mixed return values are part of the contract */ function exactArithmetic(op, a, b) {
  const pair = numericPair(a, b);
  const scale = Math.max(decimalParts(a).scale, decimalParts(b).scale);
  if (op === '+' || op === '-')
    return exactNumeric(decimalText({ coefficient: op === '+' ? pair.x + pair.y : pair.x - pair.y, scale }), 'Decimal');
  if (op === '*') return multiplyNumeric([a, b], 'Decimal');
  if (pair.y === 0n) return fxError(ErrorKind.Div0, 'Invalid operation: division by zero.');
  const scaled = pair.x * 10n ** BigInt(DECIMAL_PLACES),
    quotient = scaled / pair.y,
    rest = scaled % pair.y;
  const negative = pair.x < 0n !== pair.y < 0n;
  let up = 0n;
  if ((rest < 0n ? -rest : rest) * 2n >= (pair.y < 0n ? -pair.y : pair.y)) up = negative ? -1n : 1n;
  return exactNumeric(decimalText({ coefficient: quotient + up, scale: DECIMAL_PLACES }), 'Decimal');
}
// A numeric operand as a decimal (number or exact value); a Float as its double.
export function toDecimal(v) {
  if (v instanceof FxFloat) return v.value;
  if (isExactNumeric(v)) return v;
  return toNumber(v);
}

export function toNumber(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  if (v instanceof FxFloat) return v.value;
  if (isExactNumeric(v)) return Number(v.value);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const parsed = parseNumber(v);
    return isExactNumeric(parsed) ? Number(parsed.value) : parsed;
  }
  if (v instanceof FxDate) return v.ms;
  if (v instanceof FxUntyped) return toNumber(v.raw);
  if (v instanceof FxError) return v;
  return fxError(ErrorKind.InvalidArgument, 'The value cannot be converted to a number.');
}
// Number text as an exact decimal in a language (Learn "Decimal, Float, and Value functions": "Different languages
// interpret , and . differently"; the language tag argument, else the current user's language): group separators, a
// currency symbol, a trailing or leading percent sign, an exponent. The language's decimal and group separators come from
// Intl.NumberFormat parts. Power Fx ignores only the current language's currency symbol; $ € £ ¥ are ignored here.
export function numberSeparators(language = 'en-US') {
  let parts;
  try {
    parts = new Intl.NumberFormat(language || 'en-US', { useGrouping: true }).formatToParts(1234567.5);
  } catch {
    return null;
  }
  return {
    decimal: parts.find((part) => part.type === 'decimal')?.value ?? '.',
    group: parts.find((part) => part.type === 'group')?.value ?? ',',
  };
}
// The invariant (en-US) form of number text in a language: { text, percent } or an FxError.
function stripTrailingCurrency(value) {
  return /[$€£¥]/.test(value[value.length - 1] ?? '') ? value.slice(0, -1).trimEnd() : value;
}
export function invariantNumberText(text, language = 'en-US') {
  let value = String(text).trim();
  const separators = numberSeparators(language);
  if (!separators) return fxError(ErrorKind.BadLanguageCode, `The language tag '${language}' is not valid.`);
  let percent = false;
  if (value.endsWith('%')) {
    percent = true;
    value = value.slice(0, -1).trim();
  } else if (value.startsWith('%')) {
    percent = true;
    value = value.slice(1).trim();
  }
  value = stripTrailingCurrency(value.replace(/^([+-]?)\s*[$€£¥]\s*/, '$1'));
  // A space-like group separator (fr-FR U+202F, others U+00A0) also matches a plain space typed by a user; an apostrophe
  // (de-CH) also matches the typographic U+2019.
  let group = separators.group.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  if (/^\s$/.test(separators.group)) group = String.raw`[\s\u00a0\u202f]`;
  else if (/^['’]$/.test(separators.group)) group = "['’]";
  // The Microsoft reader accepts noncanonical group widths, repeated groups and
  // trailing groups after an integer digit. A leading group or a group inside
  // the fractional/exponent part remains invalid.
  value = value.replace(new RegExp(String.raw`^([+-]?\d(?:\d|${group})*)`), (digits) =>
    digits.replace(new RegExp(group, 'g'), ''),
  );
  // With a non-period decimal separator a remaining period is not part of a number in that language.
  if (separators.decimal !== '.') value = value.replaceAll('.', 'x').split(separators.decimal).join('.');
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value))
    return fxError(ErrorKind.InvalidArgument, `The value '${text}' cannot be converted to a number.`);
  return { text: value.replace(/^([+-]?)\./, '$1' + '0.').replace(/^\+/, ''), percent };
}
/* NOSONAR: mixed return values are part of the contract */ export function parseNumber(text, language = 'en-US') {
  if (!String(text).trim()) return null;
  const parsed = invariantNumberText(text, language);
  if (parsed instanceof FxError) return parsed;
  // Learn "Data types" (Numbers): Decimal holds up to about ±7.9 x 10^28; Decimal("1e100") is an overflow error.
  let exact;
  try {
    if (compareNumeric(parsed.text.replace(/^-/, ''), '79228162514264337593543950335') > 0)
      throw new RangeError('Decimal range');
    exact = exactNumeric(parsed.text, 'Decimal');
  } catch {
    return fxError(ErrorKind.InvalidArgument, `The value '${text}' is out of range.`);
  }
  return parsed.percent ? decimalArithmetic('/', exact, 100) : exact;
}
/* NOSONAR: mixed return values are part of the contract */ export function toBoolean(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'boolean') return v;
  if (isNumeric(v)) return toNumber(v) !== 0;
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    if (t === 'true') return true;
    if (t === 'false' || t === '') return false;
    return fxError(ErrorKind.InvalidArgument, `The value '${v}' cannot be converted to a Boolean.`);
  }
  if (v instanceof FxUntyped) return toBoolean(v.raw);
  if (v instanceof FxError) return v;
  return fxError(ErrorKind.InvalidArgument, 'The value cannot be converted to a Boolean.');
}
// General number format: up to 15 significant digits, no grouping.
const numberText = (n) => (Number.isInteger(n) ? String(n) : String(round15(n)));
function textOfDate(value, fx) {
  let pattern = 'm/d/yyyy h:mm AM/PM';
  if (value.kind === 'date') pattern = 'm/d/yyyy';
  else if (value.kind === 'time') pattern = 'h:mm AM/PM';
  return formatDate(value, pattern, fx?.timeZone, fx?.language);
}
/* NOSONAR: mixed return values are part of the contract */ function textOfUntyped(value) {
  if (value.raw === null) return '';
  if (typeof value.raw === 'object') return fxError(ErrorKind.InvalidArgument, 'The untyped value is not text.');
  return String(value.raw);
}
export function toText(v, fx = null) {
  if (v instanceof FxChoice) return v.label;
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return numberText(v);
  if (v instanceof FxFloat) return numberText(v.value);
  if (isExactNumeric(v)) return decimalText(decimalParts(v));
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v instanceof FxDate) return textOfDate(v, fx);
  if (v instanceof FxGuid) return v.value;
  if (v instanceof FxUntyped) return textOfUntyped(v);
  if (v instanceof FxError) return v;
  if (typeof v === 'object' && typeof v.toString === 'function' && /^-?\d/.test(String(v))) return String(v); // exact-numeric
  return fxError(ErrorKind.InvalidArgument, 'The value cannot be converted to text.');
}
function convertFxDate(value, kind, fx) {
  if (value.kind === kind || kind === 'any') return value;
  if (kind === 'datetime') return fromWall('datetime', value.ms, fx?.timeZone);
  return fromWall(kind, wallOf(value, fx?.timeZone), fx?.timeZone);
}
export function toDate(v, kind, fx, dayFirst) {
  if (v === null || v === undefined) return null;
  if (v instanceof FxDate) return convertFxDate(v, kind, fx);
  if (typeof v === 'string' || v instanceof FxUntyped) {
    const text = v instanceof FxUntyped ? v.raw : v;
    if (text === null) return null;
    const parsed = parseDateText(text, kind === 'any' ? 'datetime' : kind, fx?.timeZone, fx?.host?.app, dayFirst);
    return parsed ?? fxError(ErrorKind.InvalidArgument, `The value '${text}' cannot be converted to a date/time.`);
  }
  if (typeof v === 'number') return new FxDate(kind === 'any' ? 'datetime' : kind, v);
  if (v instanceof FxError) return v;
  return fxError(ErrorKind.InvalidArgument, 'The value cannot be converted to a date/time.');
}

/* NOSONAR */ function formatDateToken(t, i, tokens, d, name, ampm) {
  if (!t.token) return t.text;
  const tok = t.token;
  // m and mm are minutes after an hour token or before a seconds token (Excel rule).
  const isMinute =
    (tok === 'm' || tok === 'mm') &&
    (tokens
      .slice(0, i)
      .reverse()
      .find((x) => x.token)
      ?.token?.startsWith('h') ||
      tokens
        .slice(i + 1)
        .find((x) => x.token)
        ?.token?.startsWith('s'));
  if (isMinute) return tok === 'mm' ? pad(d.getUTCMinutes()) : String(d.getUTCMinutes());
  const hour12 = d.getUTCHours() % 12 || 12;
  switch (tok) {
    case 'yyyy':
      return String(d.getUTCFullYear());
    case 'yy':
      return pad(d.getUTCFullYear() % 100);
    case 'mmmm':
      return name({ month: 'long' });
    case 'mmm':
      return name({ month: 'short' });
    case 'mm':
      return pad(d.getUTCMonth() + 1);
    case 'm':
      return String(d.getUTCMonth() + 1);
    case 'dddd':
      return name({ weekday: 'long' });
    case 'ddd':
      return name({ weekday: 'short' });
    case 'dd':
      return pad(d.getUTCDate());
    case 'd':
      return String(d.getUTCDate());
    case 'hh':
      return pad(ampm ? hour12 : d.getUTCHours());
    case 'h':
      return String(ampm ? hour12 : d.getUTCHours());
    case 'ss':
      return pad(d.getUTCSeconds());
    case 's':
      return String(d.getUTCSeconds());
    case 'AM/PM':
      return d.getUTCHours() < 12 ? 'AM' : 'PM';
    case 'am/pm':
      return d.getUTCHours() < 12 ? 'am' : 'pm';
    case 'A/P':
      return d.getUTCHours() < 12 ? 'A' : 'P';
    case 'a/p':
      return d.getUTCHours() < 12 ? 'a' : 'p';
    default:
      return pad(d.getUTCMilliseconds(), 3).padEnd(tok.length, '0').slice(0, tok.length); // f, ff, fff, 0, 00...
  }
}

const FORMAT_QUOTED_PATTERN = String.raw`"(?<quoted>[^"]*)"|\\(?<escaped>.)`;
const FORMAT_TAG_PATTERN = String.raw`|(?<tag>\[\$-[^\]]*\])`;
// Zeros after a seconds placeholder ("ss.000") are digits of the second, as f is.
const FORMAT_TOKEN_PATTERN = String.raw`|(?<token>[yY]{4}|[yY]{2}|[mM]{1,4}|[dD]{1,4}|[hH]{1,2}|[sS]{1,2}|f{1,3}|(?<=[sS]\.?)0+|[aA][mM]\/[pP][mM]|[aA]\/[pP])`;
const FORMAT_OTHER_PATTERN = String.raw`|(?<other>.)`; // NOSONAR: escaping is intentional

// A date format as { text } and { token } parts. A letter placeholder is read in either case (the open-source formatter lists
// both), so "dd/MM/yyyy HH:mm" is what it looks like; the case of AM/PM is the case of the result. A language tag
// ([$-en-US]) names the language of the format and prints nothing; the result language is Text's third argument.
function dateFormatTokens(format) {
  const tokens = [];
  const re = new RegExp(FORMAT_QUOTED_PATTERN + FORMAT_TAG_PATTERN + FORMAT_TOKEN_PATTERN + FORMAT_OTHER_PATTERN, 'gs');
  for (const { groups } of String(format).matchAll(re)) {
    if (groups.token) tokens.push({ token: dateToken(groups.token) });
    else if (!groups.tag)
      tokens.push({ text: groups.quoted ?? groups.escaped ?? groups.other, literal: !groups.other });
  }
  return tokens;
}
const dateToken = (token) => (token.startsWith('A') ? token.toUpperCase() : token.toLowerCase());
/** Whether a custom format of Text describes a date/time: date placeholders, and no digit placeholder beside a second's fraction. */
export function isDateFormat(format) {
  const tokens = dateFormatTokens(format);
  return tokens.some((part) => part.token) && !tokens.some((part) => /[0#]/.test(part.text ?? '') && !part.literal);
}

// Learn, "Text function" date/time placeholders: yyyy yy mmmm mmm mm m dddd ddd dd d hh h mm(minutes) ss s f.. AM/PM am/pm
// a/p, "quoted" literals and \x escapes. Month and day names come from Intl in the given language.
export function formatDate(date, format, timeZone, language = 'en-US') {
  const wall = wallOf(date, timeZone);
  const d = new Date(wall);
  const name = (options) => new Intl.DateTimeFormat(language || 'en-US', { timeZone: 'UTC', ...options }).format(d);
  const tokens = dateFormatTokens(format);
  const ampm = tokens.some((t) => t.token && /\//.test(t.token));
  const out = tokens.map((t, i) => formatDateToken(t, i, tokens, d, name, ampm));
  return out.join('');
}

// ---- Comparison

// Equality (Learn, "Operators"): text is case-sensitive, GUIDs compare case-insensitively (also against GUID text), records
// by their fields (a related record by its id), blank equals only blank.
// Not checked against native: Blank() = "" reads false here (IsBlank("") is true by Learn).
export function equals(a, b, fx = null) {
  if (differentChoiceSets(a, b)) return false;
  [a, b] = comparableValues(a, b);
  if (isBlank(a) || isBlank(b)) return isBlank(a) && isBlank(b);
  if (a instanceof FxGuid || b instanceof FxGuid) return String(a).toLowerCase() === String(b).toLowerCase();
  if (a instanceof FxDate && b instanceof FxDate) return compareDates(a, b, fx) === 0;
  [a, b] = untypedValues(a, b);
  if (isNumeric(a) || isNumeric(b)) return numericOrder(a, b) === 0;
  if (isRecord(a) && isRecord(b)) return equalRecords(a, b, fx);
  if (Array.isArray(a) && Array.isArray(b)) return equalTables(a, b, fx);
  return a === b;
}
function differentChoiceSets(a, b) {
  return a instanceof FxChoice && b instanceof FxChoice && a.enumName.toLowerCase() !== b.enumName.toLowerCase();
}
function comparableValues(a, b) {
  if (a instanceof FxChoice) a = a.value;
  if (b instanceof FxChoice) b = b.value;
  if (a instanceof FxRecordRef) a = a.id;
  if (b instanceof FxRecordRef) b = b.id;
  return [a, b];
}
function untypedValues(a, b) {
  if (a instanceof FxUntyped) a = a.raw;
  if (b instanceof FxUntyped) b = b.raw;
  return [a, b];
}
function equalRecords(a, b, fx) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => equals(a[key] ?? null, b[key] ?? null, fx));
}
function equalTables(a, b, fx) {
  return a.length === b.length && a.every((item, i) => equals(item, b[i], fx));
}
function compareDates(a, b, fx) {
  if (a.kind === 'datetime' && b.kind === 'datetime') return Math.sign(a.ms - b.ms);
  return Math.sign(wallOf(a, fx?.timeZone) - wallOf(b, fx?.timeZone));
}
// Ordering for < > and Sort: numbers (blank as 0), text, dates, Booleans. An incomparable pair is an error.
/* NOSONAR: mixed return values are part of the contract */ export function compare(a, b, fx = null) {
  if (a instanceof FxChoice && b instanceof FxChoice && a.enumName.toLowerCase() !== b.enumName.toLowerCase())
    return fxError(ErrorKind.InvalidArgument, 'Choices from different option sets cannot be compared.');
  if (a instanceof FxChoice) a = a.value;
  if (b instanceof FxChoice) b = b.value;
  if (a instanceof FxUntyped) a = a.raw;
  if (b instanceof FxUntyped) b = b.raw;
  if (a instanceof FxDate || b instanceof FxDate) return compareDateValues(a, b, fx);
  if (typeof a === 'string' || typeof b === 'string') return compareTextValues(a, b);
  if (a instanceof FxGuid || b instanceof FxGuid) return String(a ?? '').localeCompare(String(b ?? ''));
  return numericOrder(a, b);
}
/* NOSONAR: mixed return values are part of the contract */ function compareDateValues(a, b, fx) {
  if (isBlank(a) || isBlank(b)) {
    if (isBlank(a) && isBlank(b)) return 0;
    return isBlank(a) ? -1 : 1;
  }
  const da = toDate(a, 'any', fx),
    db = toDate(b, 'any', fx);
  if (da instanceof FxError) return da;
  if (db instanceof FxError) return db;
  return compareDates(da, db, fx);
}
/* NOSONAR: mixed return values are part of the contract */ function compareTextValues(a, b) {
  if (isNumeric(a) || isNumeric(b)) return numericOrder(a, b);
  const ta = a ?? '',
    tb = b ?? '';
  if (ta < tb) return -1;
  return ta > tb ? 1 : 0;
}
// Two JavaScript numbers of ordinary size order as their decimal digits do, without taking the digits apart. The bound keeps
// the difference clear of underflow and leaves extreme exponents to the exact comparison.
const isPlainNumber = (value) =>
  typeof value === 'number' && (value === 0 || (Math.abs(value) > 1e-100 && Math.abs(value) < 1e100));
// Numbers compare exactly (decimal digits, not doubles); a value that is not a number is an error.
/* NOSONAR: mixed return values are part of the contract */ function numericOrder(a, b) {
  if (isPlainNumber(a) && isPlainNumber(b)) return Math.sign(a - b);
  const da = toDecimal(a),
    db = toDecimal(b);
  if (da instanceof FxError) return da;
  if (db instanceof FxError) return db;
  return compareNumeric(da ?? 0, db ?? 0);
}

/** A table's rows; a data source is read without delegation up to the data row limit, with the delegation warning. */
export function readAll(fx, value, operation) {
  if (!(value instanceof FxDataSource)) return value;
  const limit = fx?.rowLimit ?? 500;
  const rows = value.adapter.read({
    ...value.query,
    top: value.query.top === null ? limit + 1 : Math.min(value.query.top, limit + 1),
  });
  const truncated = rows.length > limit;
  // Learn shows this warning at authoring time (Studio wording); here it is raised when the formula runs.
  fx?.warn({
    code: 'POWERFX_DELEGATION',
    severity: 'warning',
    dataSource: value.name,
    operation,
    rowLimit: limit,
    truncated,
    message: `Delegation warning. The '${operation}' part of this formula might not work correctly on large data sets; it read the first ${limit} rows of '${value.name}'.`,
  });
  return truncated ? rows.slice(0, limit) : rows;
}
