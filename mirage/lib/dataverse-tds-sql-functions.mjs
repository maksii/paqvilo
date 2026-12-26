import { groupDigitRuns } from './group-digit-runs.mjs';
import { likeTokens, likeTokensMatch, likeTokensSuffixStart } from './dataverse-values.mjs';
import { checksumOf } from './dataverse-tds-sql-checksum.mjs';
import { DEFAULT_LANGUAGE, dateFormatOf, dayName, monthName } from './dataverse-tds-sql-session.mjs';
// Dataverse SQL scalar function library with T-SQL semantics for the TDS endpoint.
// Independent of the parser: callers pass evaluated argument values. The parser maps
// CAST(x AS t) to castValue(x, t); CONVERT and TRY_CONVERT are registered as functions.
//
// Value model:
//   NULL                      -> null (most functions return null on NULL input; noted per function)
//   bit                       -> boolean (predicate UNKNOWN -> null)
//   int / smallint / tinyint  -> number (integer)
//   bigint                    -> BigInt
//   float / real              -> number
//   decimal / numeric / money -> { decimal: "123.4500" } (exact text; scale = digits after the point)
//   nvarchar / varchar        -> string (UTF-16 code units; one model, so DATALENGTH counts 2 bytes per unit)
//   datetime / smalldatetime  -> Date in UTC, millisecond precision, no time zone
//   uniqueidentifier          -> uppercase GUID string
// ctx is one object per statement and is mutated (RAND keeps its seeded state there):
//   now (Date | () => Date), random (() => number), newId (() => string), rowCount (number),
//   version (string), caseSensitive (default false), ansiNulls (default true); dateFirst, dateOrder and language as the
//   batch SET them (dataverse-tds-sql-session.mjs).
// Errors are thrown as plain { number, message } objects.
//
// Guesses: error numbers other than 245 (documented for CAST/CONVERT) follow SQL Server from memory, including
// FORMATMESSAGE's missing-parameter 2787; unsupported functions raise 195 with a plain message (no documented text);
// DATALENGTH of decimals is fixed at 17 bytes; ISNUMERIC accepts plain numeric text only; an empty CHARINDEX or
// REPLACE pattern returns 0 and the input. FORMAT currency codes cover common regions only;
// well-formed cultures unsupported by Intl use en-US as an approximation, and Intl's
// culture-name grammar does not establish SQL Server behavior for every name.
import { randomUUID } from 'node:crypto';

const DAY = 86400000;
const EPOCH_1900 = Date.UTC(1900, 0, 1);
const DT_MIN = Date.UTC(1753, 0, 1);
const DT_MAX = Date.UTC(9999, 11, 31, 23, 59, 59, 997);
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const INT_RANGE = {
  tinyint: [0n, 255n],
  smallint: [-32768n, 32767n],
  int: [-2147483648n, 2147483647n],
  bigint: [-(2n ** 63n), 2n ** 63n - 1n],
};
const TYPE_ALIAS = {
  numeric: 'decimal',
  dec: 'decimal',
  real: 'float',
  char: 'varchar',
  nchar: 'nvarchar',
  smalldatetime: 'datetime',
};
// The other date and time types are held as a Date. A time is on the first day of the datetime type, and datetimeoffset
// keeps its offset, in minutes, as `offset` of the Date.
const DATE_KINDS = new Set(['date', 'time', 'datetime2', 'datetimeoffset']);
function trimSqlTrailingSpaces(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === ' ') end--;
  return text.slice(0, end);
}

const TYPE_TEXT = /^\s*([a-z]+2?)(?:\s*\(([^)]*)\))?\s*$/i;
const DECIMAL_TEXT = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;
const FLOAT_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const ISO_DATE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?)?$/; // NOSONAR: regex kept: a rewrite would change matches or captures
const TIME_ONLY = /^\d{1,2}:\d{1,2}(?::\d{1,2}(?:\.\d+)?)?$/;
const TEXT_OFFSET = / ?(Z|[+-]\d{2}:\d{2})$/;
const US_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const COMPACT_DATE = /^(\d{4})(\d{2})(\d{2})$/;
const GUID_TEXT = /^\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?$/i;
const CONVERSION_ERRORS = new Set([241, 242, 245, 8114, 8115, 8169, 9809]);
const QUOTES = {
  '[': ['[', ']'],
  ']': ['[', ']'],
  "'": ["'", "'"],
  '"': ['"', '"'],
  '(': ['(', ')'],
  ')': ['(', ')'],
  '<': ['<', '>'],
  '>': ['<', '>'],
  '{': ['{', '}'],
  '}': ['{', '}'],
  '`': ['`', '`'],
};
const DATE_PARTS = {
  year: ['year', 'yy', 'yyyy'],
  quarter: ['quarter', 'qq', 'q'],
  month: ['month', 'mm', 'm'],
  dayofyear: ['dayofyear', 'dy', 'y'],
  day: ['day', 'dd', 'd'],
  week: ['week', 'wk', 'ww'],
  weekday: ['weekday', 'dw', 'w'],
  hour: ['hour', 'hh'],
  minute: ['minute', 'mi', 'n'],
  second: ['second', 'ss', 's'],
  millisecond: ['millisecond', 'ms'],
};
const PART_BY_NAME = new Map(Object.entries(DATE_PARTS).flatMap(([part, names]) => names.map((n) => [n, part])));
// Named in Dataverse SQL's unsupported lists (analytic, ranking, cryptographic, metadata, security, ...).
const UNSUPPORTED = new Set([
  'ROW_NUMBER',
  'RANK',
  'DENSE_RANK',
  'NTILE',
  'LAG',
  'LEAD',
  'FIRST_VALUE',
  'LAST_VALUE',
  'PERCENT_RANK',
  'CUME_DIST',
  'PERCENTILE_CONT',
  'PERCENTILE_DISC',
  'HASHBYTES',
  'ENCRYPTBYKEY',
  'DECRYPTBYKEY',
  'ENCRYPTBYPASSPHRASE',
  'DECRYPTBYPASSPHRASE',
  'ENCRYPTBYCERT',
  'DECRYPTBYCERT',
  'ENCRYPTBYASYMKEY',
  'DECRYPTBYASYMKEY',
  'SIGNBYCERT',
  'VERIFYSIGNEDBYCERT',
  'SIGNBYASYMKEY',
  'VERIFYSIGNEDBYASYMKEY',
  'CERTENCODED',
  'CERTPRIVATEKEY',
  'KEY_GUID',
  'KEY_ID',
  'KEY_NAME',
  'DECOMPRESS',
  'OPENQUERY',
  'OPENROWSET',
  'OPENDATASOURCE',
  'OPENXML',
  'OPENJSON',
  'CONTAINSTABLE',
  'FREETEXTTABLE',
  'STRING_SPLIT',
  'TEXTPTR',
  'TEXTVALID',
  'TRIGGER_NESTLEVEL',
  'COLUMNS_UPDATED',
  'CURSOR_STATUS',
  'IDENTITY',
  'ISJSON',
  'SCOPE_IDENTITY',
  'SERVERPROPERTY',
  'STATS_DATE',
  'PARSENAME',
  'APP_NAME',
  'CONNECTIONPROPERTY',
  'CONTEXT_INFO',
  'CURRENT_REQUEST_ID',
  'CURRENT_TRANSACTION_ID',
  'HOST_ID',
  'HOST_NAME',
  'SESSION_ID',
  'XACT_STATE',
  'MIN_ACTIVE_ROWVERSION',
  'GET_FILESTREAM_TRANSACTION_CONTEXT',
  'ORIGINAL_LOGIN',
  'SUSER_NAME',
  'SUSER_SID',
  'SUSER_SNAME',
  'SUSER_ID',
  'USER_NAME',
  'USER_ID',
  'IS_MEMBER',
  'IS_ROLEMEMBER',
  'IS_SRVROLEMEMBER',
  'HAS_PERMS_BY_NAME',
  'PERMISSIONS',
]);
const UNSUPPORTED_FAMILY =
  /^(ERROR_|IDENT_|SQL_VARIANT_|JSON_|OBJECT_|DB_|COL_|COLUMNPROPERTY|DATABASEPROPERTY|OBJECTPROPERTY|TYPEPROPERTY|FILE|INDEX|TYPE_|SCHEMA_|FULLTEXT|APPLOCK_|ASSEMBLYPROPERTY|ORIGINAL_)/;

const FUNCTIONS = new Map();
const def = (name, minArgs, maxArgs, returns, fn) => FUNCTIONS.set(name, { minArgs, maxArgs, returns, fn });
// Static return types: returns(argTypes, extra) gives { type, length?, precision?, scale? } (length -1 is max).
// argTypes are the static types of the arguments; extra.target is the type text of CONVERT's first argument.
const STRING_KINDS = new Set(['nvarchar', 'varchar']);
const NUMERIC_KINDS = new Set([
  'int',
  'bigint',
  'smallint',
  'tinyint',
  'decimal',
  'numeric',
  'money',
  'smallmoney',
  'float',
  'real',
]);
const TEXT = () => ({ type: 'nvarchar', length: 4000 });
const TEXT_OF_FIRST = ([a]) => (STRING_KINDS.has(a?.type) ? { type: 'nvarchar', length: a.length ?? 4000 } : TEXT());
const TEXT_ONE = () => ({ type: 'nvarchar', length: 1 });
const INT = () => ({ type: 'int' });
const BIGINT = () => ({ type: 'bigint' });
const FLOAT = () => ({ type: 'float' });
const DATETIME = () => ({ type: 'datetime' });
// The clock of the endpoint is a datetime2 (recorded); `precise` says so where the column is written.
const CLOCK = () => ({ type: 'datetime', precise: true });
const GUID = () => ({ type: 'uniqueidentifier' });
const FIRST = ([a]) => ({ ...a });
const NUMERIC = ([a]) => {
  if (a.type === 'null') return { type: 'int' };
  if (NUMERIC_KINDS.has(a.type)) return { ...a };
  return { type: 'float' };
};
const ISNULL_TYPE = ([a, b]) => (a.type === 'null' || b.masked ? { ...b } : { ...a });
const COMMON = (types) => commonType(types);

const PRECEDENCE = [
  'datetime',
  'float',
  'decimal',
  'money',
  'bigint',
  'int',
  'smallint',
  'tinyint',
  'bit',
  'uniqueidentifier',
  'nvarchar',
  'varchar',
  'varbinary',
  'binary',
];
const RANK = new Map(PRECEDENCE.map((t, i) => [t, i]));
const aliasType = (t) =>
  ({ real: 'float', numeric: 'decimal', char: 'varchar', nchar: 'nvarchar', smalldatetime: 'datetime' })[t] ?? t;

// Precision and scale that hold every decimal branch: decimal(10,2) beside decimal(9,4) gives decimal(12,4).
function widestDecimal(metas) {
  const parts = metas.filter((m) => m.type === 'decimal' && m.precision !== undefined);
  if (!parts.length) return {};
  const scale = Math.max(...parts.map((m) => m.scale ?? 0));
  return { precision: Math.min(38, Math.max(...parts.map((m) => m.precision - (m.scale ?? 0))) + scale), scale };
}

// Highest-precedence type among branch types; null when any branch type is unknown. A bare NULL takes no part. A masked
// column (masked: true) holds text that converts to nothing else, so beside it every branch is text.
export function commonType(metas) {
  if (metas.some((m) => m === null || m === undefined)) return null;
  const real = metas.filter((m) => m.type !== 'null').map((m) => ({ ...m, type: aliasType(m.type) }));
  if (!real.length) return { type: 'null' };
  if (real.some((m) => m.masked)) return { type: 'nvarchar', length: -1, masked: true };
  const best = real.reduce((a, b) => ((RANK.get(b.type) ?? 99) < (RANK.get(a.type) ?? 99) ? b : a));
  if (STRING_KINDS.has(best.type)) {
    const strings = real.filter((m) => STRING_KINDS.has(m.type));
    const length = strings.reduce(
      (max, m) => (max === -1 || m.length === -1 ? -1 : Math.max(max, m.length ?? 4000)),
      0,
    );
    return { type: strings.some((m) => m.type === 'nvarchar') ? 'nvarchar' : 'varchar', length };
  }
  if (best.type === 'decimal') return { ...best, ...widestDecimal(real) };
  return best;
}

const INTEGER_TYPES = new Set(['int', 'bigint', 'smallint', 'tinyint']);
const isExactText = (value) => typeof value === 'object' && 'decimal' in value;
// Whether a value already has the form of a static type (the value model above).
function hasForm(value, type) {
  if (type === 'bigint') return typeof value === 'bigint';
  if (INTEGER_TYPES.has(type)) return Number.isInteger(value);
  switch (type) {
    case 'float':
      return typeof value === 'number';
    case 'decimal':
    case 'money':
      return isExactText(value);
    case 'bit':
      return typeof value === 'boolean';
    case 'datetime':
      return value instanceof Date;
    case 'nvarchar':
    case 'varchar':
      return typeof value === 'string';
    case 'uniqueidentifier':
      return GUID_TEXT.test(value);
    default:
      return true;
  }
}

// A value converted to its expression's static type, for expressions that take one of several operands (CASE, COALESCE,
// UNION): the branches convert to the type they have in common. A type that isn't known leaves the value as it is.
export function coerceValue(value, meta) {
  if (value === null || value === undefined || !meta) return value;
  const type = aliasType(meta.type);
  if (hasForm(value, type)) return value;
  if (type === 'decimal') return castValue(value, `decimal(38,${meta.scale ?? 0})`);
  return castValue(value, STRING_KINDS.has(type) ? `${type}(max)` : type);
}

// Static return type of a scalar function, or null when the name is unknown.
export function returnType(name, argTypes = [], extra = {}) {
  const fn = FUNCTIONS.get(String(name).toUpperCase());
  if (!fn) return null;
  return fn.returns(
    argTypes.map((a) => (typeof a === 'string' ? { type: a } : a)),
    extra,
  );
}

const anyNull = (...xs) => xs.some((x) => x === null || x === undefined);
const fail = (number, message) => {
  throw { number, message }; // NOSONAR: thrown value is part of the error contract
};
const pad = (n, width = 2) => String(n).padStart(width, '0');
const fields = (d) => ({
  y: d.getUTCFullYear(),
  mo: d.getUTCMonth() + 1,
  day: d.getUTCDate(),
  h: d.getUTCHours(),
  mi: d.getUTCMinutes(),
  s: d.getUTCSeconds(),
  ms: d.getUTCMilliseconds(),
});
const daysIn = (y, month1) => new Date(Date.UTC(y, month1, 0)).getUTCDate();
const weekdaySun0 = (d) => (((Math.floor(d.getTime() / DAY) + 4) % 7) + 7) % 7;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/-]/g, String.raw`\$&`);

// Decimal text helpers: a value is { coef: BigInt, scale } meaning coef / 10^scale.
export function parseDecimal(text) {
  const m = DECIMAL_TEXT.exec(String(text).trim());
  if (!m || !(m[2] || m[3])) return null;
  const frac = m[3] ?? '';
  let coef = BigInt((m[2] || '0') + frac);
  let scale = frac.length - Number(m[4] ?? 0);
  if (scale < 0) {
    coef *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { coef: m[1] === '-' ? -coef : coef, scale };
}
export function formatDecimal({ coef, scale }) {
  const neg = coef < 0n;
  const digits = (neg ? -coef : coef).toString().padStart(scale + 1, '0');
  return (neg ? '-' : '') + (scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits);
}
const intDigits = (abs, scale) => {
  const ip = abs / 10n ** BigInt(scale);
  return ip === 0n ? 0 : ip.toString().length;
};
// Rounds to `length` places (negative: tens, hundreds, ...), keeping the input scale. Half away from zero
// unless truncate. `exact` (decimal input) rejects a carry that adds an integer digit.
function roundParts({ coef, scale }, length, truncate = false, exact = false) {
  if (length >= scale) return { coef, scale };
  const divisor = 10n ** BigInt(scale - length);
  const neg = coef < 0n;
  const abs = neg ? -coef : coef;
  let q = abs / divisor;
  if (!truncate && (abs % divisor) * 2n >= divisor) q += 1n;
  const result = q * divisor;
  if (exact && length < 0 && q > 0n && intDigits(result, scale) > intDigits(abs, scale)) {
    fail(8115, 'Arithmetic overflow error converting numeric to data type numeric.');
  }
  return { coef: neg ? -result : result, scale };
}
// Re-scales to `target` places, rounding half away from zero (CAST behaviour).
function rescale(p, target) {
  if (p.scale <= target) return { coef: p.coef * 10n ** BigInt(target - p.scale), scale: target };
  const r = roundParts(p, target);
  return { coef: r.coef / 10n ** BigInt(p.scale - target), scale: target };
}
const numericParts = (v) => {
  if (typeof v === 'number') return parseDecimal(String(v));
  if (typeof v === 'bigint') return { coef: v, scale: 0 };
  return parseDecimal(v.decimal);
};
// Argument coercion for numeric functions: strings convert to float, booleans to 0 or 1.
const numIn = (x) => {
  if (x instanceof Date) fail(8116, 'Argument data type datetime is invalid for argument 1 of numeric function.');
  if (typeof x === 'string') return toFloat(x, 'nvarchar');
  return typeof x === 'boolean' ? Number(x) : x;
};

// Datetime helpers. Date values are UTC; datetime range is 1753-01-01 to 9999-12-31.
const dtOf = (ms) => {
  if (!(ms >= DT_MIN && ms <= DT_MAX)) fail(517, "Adding a value to a 'datetime' column caused an overflow.");
  return new Date(ms);
};
const dateOf = (v, ctx) => (v instanceof Date ? v : toDatetime(v, undefined, ctx?.dateOrder));
export const isDatepart = (name) => PART_BY_NAME.has(String(name).toLowerCase());
function datepart(name) {
  const part = PART_BY_NAME.get(String(name).toLowerCase());
  if (!part) fail(155, `'${name}' is not a recognized datepart option.`);
  return part;
}
function addMonths(d, n) {
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + n;
  const y = Math.floor(total / 12);
  const m = total - y * 12;
  if (y < 1753 || y > 9999) fail(517, "Adding a value to a 'datetime' column caused an overflow.");
  const day = Math.min(d.getUTCDate(), daysIn(y, m + 1));
  return dtOf(Date.UTC(y, m, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
}
function addPart(part, n, d) {
  const ms = d.getTime();
  switch (part) {
    case 'year':
      return addMonths(d, 12 * n);
    case 'quarter':
      return addMonths(d, 3 * n);
    case 'month':
      return addMonths(d, n);
    case 'dayofyear':
    case 'day':
    case 'weekday':
      return dtOf(ms + n * DAY);
    case 'week':
      return dtOf(ms + n * 7 * DAY);
    case 'hour':
      return dtOf(ms + n * 3600000);
    case 'minute':
      return dtOf(ms + n * 60000);
    case 'second':
      return dtOf(ms + n * 1000);
    default:
      return dtOf(ms + n);
  }
}
// Index of the datepart boundary that a date falls in; DATEDIFF subtracts two of these.
function boundary(part, d) {
  const ms = d.getTime();
  const day = Math.floor(ms / DAY);
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth();
  switch (part) {
    case 'year':
      return y;
    case 'quarter':
      return y * 4 + Math.floor(mo / 3);
    case 'month':
      return y * 12 + mo;
    case 'dayofyear':
    case 'day':
    case 'weekday':
      return day;
    case 'week':
      return Math.floor((day + 4) / 7); // Sunday-based weeks (DATEFIRST 7)
    case 'hour':
      return Math.floor(ms / 3600000);
    case 'minute':
      return Math.floor(ms / 60000);
    case 'second':
      return Math.floor(ms / 1000);
    default:
      return ms;
  }
}
// dateFirst: the first day of the week, 1 for Monday to 7 for Sunday.
function datePartValue(part, d, dateFirst = DEFAULT_LANGUAGE.dateFirst) {
  const { y, mo, day, h, mi, s, ms } = fields(d);
  const first = dateFirst % 7;
  const days = Math.floor(d.getTime() / DAY);
  const jan1 = Date.UTC(y, 0, 1) / DAY;
  switch (part) {
    case 'year':
      return y;
    case 'quarter':
      return Math.floor((mo - 1) / 3) + 1;
    case 'month':
      return mo;
    case 'dayofyear':
      return days - jan1 + 1;
    case 'day':
      return day;
    case 'week':
      return Math.floor((days + 4 - first) / 7) - Math.floor((jan1 + 4 - first) / 7) + 1;
    case 'weekday':
      return ((weekdaySun0(d) - first + 7) % 7) + 1;
    case 'hour':
      return h;
    case 'minute':
      return mi;
    case 'second':
      return s;
    default:
      return ms;
  }
}

// Text and date formatting, used by CAST/CONVERT to string and by CONCAT, LEN and friends.
function formatDate(d, style) {
  const { y, mo, day, h, mi, s, ms } = fields(d);
  const date = `${pad(y, 4)}-${pad(mo)}-${pad(day)}`;
  const time = `${pad(h)}:${pad(mi)}:${pad(s)}`;
  switch (Number(style ?? 0)) {
    case 0:
      return `${MONTHS[mo - 1].slice(0, 3)} ${pad(day)} ${y} ${pad(h % 12 || 12)}:${pad(mi)}${h < 12 ? 'AM' : 'PM'}`;
    case 101:
      return `${pad(mo)}/${pad(day)}/${pad(y, 4)}`;
    case 103:
      return `${pad(day)}/${pad(mo)}/${pad(y, 4)}`;
    case 112:
      return `${pad(y, 4)}${pad(mo)}${pad(day)}`;
    case 120:
      return `${date} ${time}`;
    case 121:
      return `${date} ${time}.${pad(ms, 3)}`;
    case 126:
      return `${date}T${time}.${pad(ms, 3)}`;
    default:
      return fail(9809, `The style ${style} is not a valid style number for datetime.`);
  }
}
// The text of a date and time type without a style.
const KIND_TEXT = {
  date: (d) => formatDate(d, 121).slice(0, 10),
  time: (d) => `${formatDate(d, 121).slice(11)}0000`,
  datetime2: (d) => `${formatDate(d, 121)}0000`,
  datetimeoffset: (d) => {
    const offset = d.offset ?? 0;
    const minutes = Math.abs(offset);
    const sign = offset < 0 ? '-' : '+';
    const local = formatDate(new Date(d.getTime() + offset * 60000), 121);
    return `${local}0000 ${sign}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  },
};
function textOf(value, style) {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(6)));
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return formatDate(value, style);
  return value.decimal;
}
export function toFloat(value, fromType) {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return (value.getTime() - EPOCH_1900) / DAY;
  if (typeof value === 'string') {
    const s = value.trim();
    if (s === '') return 0;
    if (FLOAT_TEXT.test(s)) return Number(s);
    return fail(8114, `Error converting data type ${fromType} to float.`);
  }
  return Number(value.decimal);
}
// varbinary to integer: big-endian two's complement, as CAST does. More than 8 bytes overflows.
function bytesToBigInt(buf) {
  if (buf.length > 8) fail(8115, 'Arithmetic overflow error converting expression to data type bigint.');
  if (buf.length === 0) return 0n;
  let u = BigInt(`0x${buf.toString('hex')}`);
  if (buf[0] & 0x80) u -= 1n << BigInt(8 * buf.length);
  return u;
}
function toInteger(value, t, fromType) {
  let n;
  if (typeof value === 'string') {
    const s = value.trim() || '0'; // blank text is 0
    if (!/^[+-]?\d+$/.test(s))
      fail(245, `Conversion failed when converting the ${fromType} value '${value}' to data type ${t.base}.`);
    n = BigInt(s);
  } else if (typeof value === 'boolean') n = value ? 1n : 0n;
  else if (value instanceof Date) n = BigInt(Math.floor((value.getTime() - EPOCH_1900) / DAY));
  else if (Buffer.isBuffer(value)) n = bytesToBigInt(value);
  else if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(8115, `Arithmetic overflow error converting expression to data type ${t.base}.`);
    n = BigInt(Math.trunc(value));
  } else {
    const p = parseDecimal(value.decimal);
    n = p.coef / 10n ** BigInt(p.scale); // truncates toward zero
  }
  const [min, max] = INT_RANGE[t.base];
  if (n < min || n > max) fail(8115, `Arithmetic overflow error converting expression to data type ${t.base}.`);
  return t.base === 'bigint' ? n : Number(n);
}
function toDecimal(value, t, fromType) {
  let parts;
  if (typeof value === 'string') parts = parseDecimal(value);
  else if (typeof value === 'boolean') parts = { coef: value ? 1n : 0n, scale: 0 };
  else if (value instanceof Date) parts = parseDecimal(String(toFloat(value)));
  else if (typeof value === 'object') parts = parseDecimal(value.decimal);
  else parts = parseDecimal(String(value));
  if (!parts) fail(8114, `Error converting data type ${fromType} to numeric.`);
  const r = rescale(parts, t.scale);
  const digits = (r.coef < 0n ? -r.coef : r.coef).toString().length;
  if (digits > t.precision) fail(8115, 'Arithmetic overflow error converting numeric to data type numeric.');
  return { decimal: formatDecimal(r) };
}
function toBit(value, fromType) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false' || s === '') return false;
    if (FLOAT_TEXT.test(s)) return Number(s) !== 0;
    return fail(245, `Conversion failed when converting the ${fromType} value '${value}' to data type bit.`);
  }
  return toFloat(value, fromType) !== 0;
}
function toGuid(value) {
  const m = typeof value === 'string' ? GUID_TEXT.exec(value.trim()) : null;
  if (!m) fail(8169, 'Conversion failed when converting from a character string to uniqueidentifier.');
  return m[1].toUpperCase();
}
// Parses text per style. Unknown style numbers raise 9809; text that does not match raises 241. order: how a date with
// slashes reads without a style, the batch's SET DATEFORMAT (the forms that start with the year read as mdy).
function parseStyledDate(text, style, order) {
  const s = Number(style ?? 0);
  if (s === 101 || s === 103) return parseUsStyleDate(text, s);
  if (s === 112) return parseCompactStyleDate(text);
  if (s === 0 && US_DATE.test(text)) return parseUsStyleDate(text, order === 'dmy' ? 103 : 101);
  if (s === 0 || s === 120 || s === 121 || s === 126) return parseIsoStyleDate(text);
  return fail(9809, `The style ${style} is not a valid style number for datetime.`);
}
function parseUsStyleDate(text, style) {
  const m = US_DATE.exec(text);
  if (!m) return { m: null };
  const year = m[3];
  const [month, day] = style === 101 ? [m[1], m[2]] : [m[2], m[1]];
  return { m, year, month, day };
}
function parseCompactStyleDate(text) {
  const m = COMPACT_DATE.exec(text);
  return m ? { m, year: m[1], month: m[2], day: m[3] } : { m: null };
}
function parseIsoStyleDate(input) {
  if (TIME_ONLY.test(input)) return parseIsoStyleDate(`1900-01-01 ${input}`);
  const text = /T[\d:.]+Z$/.test(input) ? input.slice(0, -1) : input; // every datetime is UTC
  const m = ISO_DATE.exec(text) ?? COMPACT_DATE.exec(text);
  if (!m) return { m: null };
  const [year, month, day] = [m[1], m[2], m[3]];
  let h = 0,
    mi = 0,
    sec = 0,
    ms = 0;
  if (m[4] !== undefined) {
    h = Number(m[4]);
    mi = Number(m[5]);
    sec = m[6] === undefined ? 0 : Number(m[6]);
    ms = m[7] === undefined ? 0 : Number(m[7].padEnd(3, '0'));
  }
  return {
    m,
    year,
    month,
    day,
    h,
    mi,
    sec,
    ms,
  };
}
function fromText(text, style, order) {
  const { m, year, month, day, h = 0, mi = 0, sec = 0, ms = 0 } = parseStyledDate(text, style, order);
  if (!m) fail(241, 'Conversion failed when converting date and/or time from character string.');
  const [y, mo, d] = [Number(year), Number(month), Number(day)];
  const outside = mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo) || h > 23 || mi > 59 || sec > 59;
  if (y < 1753 || y > 9999 || outside)
    fail(242, 'The conversion of a varchar data type to a datetime data type resulted in an out-of-range value.');
  return new Date(Date.UTC(y, mo - 1, d, h, mi, sec, ms));
}
function toDatetime(value, style, order) {
  if (value instanceof Date) return new Date(value.getTime()); // NOSONAR: Date subclass may override getTime
  if (typeof value === 'string') return value.trim() ? fromText(value.trim(), style, order) : new Date(EPOCH_1900);
  if (typeof value === 'boolean') fail(8114, 'Error converting data type bit to datetime.');
  // Numbers are days since 1900-01-01 with an optional fraction of a day.
  const days = typeof value === 'object' ? Number(value.decimal) : Number(value);
  const whole = Math.trunc(days);
  const ms = EPOCH_1900 + whole * DAY + Math.round((days - whole) * DAY);
  if (!(ms >= DT_MIN && ms <= DT_MAX))
    fail(8115, 'Arithmetic overflow error converting expression to data type datetime.');
  return new Date(ms);
}

// The minutes of a zone such as `+02:00`.
const zoneMinutes = (zone) => (zone.startsWith('-') ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4)));

// A value as date, time, datetime2(n) or datetimeoffset(n), all held to the millisecond.
function toDateKind(value, { base, length }, style, order) {
  let offset = null;
  let source = value;
  if (typeof value === 'string') {
    const text = value.trim();
    const [ending, zone] = TEXT_OFFSET.exec(text) ?? ['', 'Z'];
    if (zone !== 'Z') offset = zoneMinutes(zone);
    source = text.slice(0, text.length - ending.length).replace(/(\.\d{3})\d{1,4}$/, '$1');
  }
  const date = toDatetime(source, style, order);
  const ms = date.getTime();
  const day = Math.floor(ms / DAY) * DAY;
  if (base === 'date') return new Date(day);
  const unit = 10 ** Math.max(0, 3 - (length ?? 7));
  const rounded = Math.round(ms / unit) * unit;
  if (base === 'time') return new Date(EPOCH_1900 + (((rounded % DAY) + DAY) % DAY));
  if (base === 'datetime2') return new Date(rounded);
  return Object.assign(new Date(rounded - (offset ?? 0) * 60000), { offset: offset ?? value.offset ?? 0 });
}

// Static type of a CAST or CONVERT target spec such as 'varchar(10)' or 'decimal(10,2)'.
function metaOfTypeText(spec) {
  const t = parseType(spec);
  if (DATE_KINDS.has(t.base)) return { type: 'datetime', precise: true, kind: t.base };
  const meta = { type: t.base };
  if (t.length !== undefined) meta.length = t.length === Infinity ? -1 : t.length;
  if (t.precision !== undefined) Object.assign(meta, { precision: t.precision, scale: t.scale });
  return meta;
}

// Parses a type spec such as "decimal(18,2)", "nvarchar(max)" or "int". Unknown types raise 2715.
function parseType(spec) {
  const m = TYPE_TEXT.exec(String(spec));
  const raw = m ? m[1].toLowerCase() : '';
  if (raw === 'money' || raw === 'smallmoney')
    return { base: 'decimal', precision: raw === 'money' ? 19 : 10, scale: 4 };
  const base = TYPE_ALIAS[raw] ?? raw;
  const argsText = m?.[2]?.trim();
  const args = argsText ? argsText.split(',').map((x) => x.trim()) : [];
  if (base === 'decimal') return parseDecimalType(base, args);
  if (base === 'varchar' || base === 'nvarchar') return parseCharacterType(base, args);
  if (base === 'binary' || base === 'varbinary') return parseBinaryType(base, args);
  if (['int', 'bigint', 'smallint', 'tinyint', 'bit', 'float', 'datetime', 'uniqueidentifier'].includes(base))
    return { base };
  if (DATE_KINDS.has(base)) return { base, length: args[0] === undefined ? undefined : Number(args[0]) };
  return fail(2715, `Cannot find data type ${spec}.`);
}
function parseDecimalType(base, args) {
  return {
    base,
    precision: args[0] === undefined ? 18 : Number(args[0]),
    scale: args[1] === undefined ? 0 : Number(args[1]),
  };
}
function parseCharacterType(base, args) {
  let length = 30;
  if (args[0] !== undefined) length = args[0].toLowerCase() === 'max' ? Infinity : Number(args[0]);
  return { base, length };
}
function parseBinaryType(base, args) {
  const max = args[0]?.toLowerCase() === 'max';
  if (max && base === 'binary') fail(102, "Incorrect syntax near 'max'.");
  let length;
  if (args[0] === undefined) length = base === 'binary' ? 1 : 30;
  else if (max) length = Infinity;
  else length = Number(args[0]);
  return { base, length };
}

// Binary targets: text becomes its bytes (varchar single-byte, nvarchar UTF-16LE), integers big-endian (4 bytes,
// 8 when wider), bit one byte. binary(n) pads with zero bytes; both truncate to the length.
// ponytail: varchar uses latin1 (code units above 0xFF are cut), not the database code page.
function toBinary(value, t, fromType) {
  let bytes;
  if (Buffer.isBuffer(value)) bytes = value;
  else if (typeof value === 'string') bytes = Buffer.from(value, fromType === 'varchar' ? 'latin1' : 'utf16le');
  else if (typeof value === 'bigint') {
    bytes = Buffer.alloc(8);
    bytes.writeBigInt64BE(value);
  } else if (typeof value === 'number' && Number.isInteger(value)) {
    bytes = integerToBytes(value);
  } else if (typeof value === 'boolean') bytes = Buffer.from([value ? 1 : 0]);
  else fail(8114, `Error converting data type ${fromType} to ${t.base}.`);
  if (t.base === 'binary') {
    const out = Buffer.alloc(t.length);
    bytes.copy(out, 0, 0, t.length);
    return out;
  }
  return Buffer.from(t.length === Infinity ? bytes : bytes.subarray(0, t.length));
}
function integerToBytes(value) {
  if (value >= -2147483648 && value <= 2147483647) {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32BE(value);
    return bytes;
  }
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64BE(BigInt(value));
  return bytes;
}

// The text of a value; without a style a date and time type has its own.
function kindText(value, style, kind) {
  const own = value instanceof Date && (style ?? null) === null ? KIND_TEXT[kind] : null;
  return own ? own(value) : textOf(value, style);
}

// CAST and CONVERT. Strings truncate to the target length; text-to-number failures raise 245 (int) or 8114.
// kind: the date and time type a Date was cast to, whose text it takes; dateOrder: see parseStyledDate.
export function castValue(value, spec, { style, fromType = 'nvarchar', kind = null, dateOrder } = {}) {
  const t = parseType(spec);
  if (value === null || value === undefined) return null;
  if (t.base === 'binary' || t.base === 'varbinary') return toBinary(value, t, fromType);
  if (Buffer.isBuffer(value)) {
    // varbinary: text reads bytes as characters (utf16le for nvarchar), integers read big-endian
    if (t.base === 'varchar' || t.base === 'nvarchar') {
      return value.toString(t.base === 'nvarchar' ? 'utf16le' : 'latin1').slice(0, t.length);
    }
    if (!['int', 'bigint', 'smallint', 'tinyint'].includes(t.base))
      fail(8114, `Error converting data type varbinary to ${t.base}.`);
  }
  switch (t.base) {
    case 'int':
    case 'bigint':
    case 'smallint':
    case 'tinyint':
      return toInteger(value, t, fromType);
    case 'bit':
      return toBit(value, fromType);
    case 'decimal':
      return toDecimal(value, t, fromType);
    case 'float':
      return toFloat(value, fromType);
    case 'varchar':
    case 'nvarchar':
      return kindText(value, style, kind).slice(0, t.length);
    case 'datetime':
      return toDatetime(value, style, dateOrder);
    case 'date':
    case 'time':
    case 'datetime2':
    case 'datetimeoffset':
      return toDateKind(value, t, style, dateOrder);
    default:
      return toGuid(value);
  }
}

// Ordering used by NULLIF and comparisons. Strings compare with trailing spaces ignored.
// Data type precedence: a string or varbinary operand converts to the type of the other operand.
// int/bigint/decimal/float follow the other operand's type; datetime and binary likewise.
function convertOperand(v, other, ctx) {
  if (typeof v === 'string' && !Buffer.isBuffer(other)) {
    return convertStringOperand(v, other, ctx);
  }
  if (Buffer.isBuffer(v)) return convertBufferOperand(v, other);
  return v;
}
function convertStringOperand(value, other, ctx) {
  if (typeof other === 'string') return value;
  if (other instanceof Date) return toDatetime(value, undefined, ctx?.dateOrder);
  if (typeof other === 'boolean') return toBit(value, 'nvarchar');
  if (typeof other === 'bigint') return castValue(value, 'bigint');
  if (isDecimalValue(other)) {
    const p = parseDecimal(value);
    if (!p) fail(8114, 'Error converting data type nvarchar to numeric.');
    return { decimal: formatDecimal(p) };
  }
  if (typeof other === 'number' && !Number.isInteger(other)) return toFloat(value, 'nvarchar');
  return castValue(value, 'int');
}
function convertBufferOperand(value, other) {
  if (typeof other === 'string') return castValue(value, 'nvarchar');
  if (other instanceof Date) return castValue(value, 'datetime');
  if (typeof other === 'bigint') return castValue(value, 'bigint');
  if (isDecimalValue(other)) return castValue(value, 'decimal(38,0)');
  return castValue(value, 'int');
}
const isDecimalValue = (v) =>
  v !== null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v) && 'decimal' in v;

/**
 * @param {unknown} a
 * @param {unknown} b
 * @param {object} ctx
 * @param {string | null} typeA
 * @param {string | null} typeB
 */
export function compareValues(a, b, ctx, typeA = null, typeB = null) {
  const ord = (x, y) => {
    if (x < y) return -1;
    if (x > y) return 1;
    return 0;
  };
  // A string meets varbinary through its own encoding: varchar is single-byte, nvarchar is UTF-16LE.
  if (Buffer.isBuffer(a) && typeof b === 'string') b = Buffer.from(b, typeB === 'nvarchar' ? 'utf16le' : 'latin1');
  else if (Buffer.isBuffer(b) && typeof a === 'string') a = Buffer.from(a, typeA === 'nvarchar' ? 'utf16le' : 'latin1');
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return Buffer.compare(a, b);
  const x0 = convertOperand(a, b, ctx);
  const y0 = convertOperand(b, a, ctx);
  if (typeof x0 === 'string' && typeof y0 === 'string') {
    let x = trimSqlTrailingSpaces(x0);
    let y = trimSqlTrailingSpaces(y0);
    if (!ctx.caseSensitive) {
      x = x.toLowerCase();
      y = y.toLowerCase();
    }
    return ord(x, y);
  }
  if (x0 instanceof Date || y0 instanceof Date) return ord(dateOf(x0, ctx).getTime(), dateOf(y0, ctx).getTime());
  const numOf = (v) => (typeof v === 'boolean' ? Number(v) : v);
  const x = numericParts(numOf(x0));
  const y = numericParts(numOf(y0));
  const s = Math.max(x.scale, y.scale);
  return ord(x.coef * 10n ** BigInt(s - x.scale), y.coef * 10n ** BigInt(s - y.scale));
}

// String functions. Every one returns null for a NULL argument unless noted (CONCAT, CONCAT_WS).
// Without a leading %, the pattern must match the whole text; with one, the leftmost start whose remaining text
// matches to its end. -1 when there is none.
const likePosition = (tokens, text, floating) => {
  if (floating) return likeTokensSuffixStart(tokens, text);
  return likeTokensMatch(tokens, text) ? 0 : -1;
};
const dateFormatTokens = /yyyy|yy|MMMM|MMM|MM|M|dddd|ddd|dd|d|HH|H|hh|h|mm|m|ss|s|fff|tt|'[^']*'|[\s\S]/g; // NOSONAR: regex kept: a rewrite would change matches or captures
function dateFormat(d, pattern, locale) {
  const { y, mo, day, h, mi, s, ms } = fields(d);
  const h12 = h % 12 || 12;
  const named = (opts) => dateFormatOf(locale, opts).format(d);
  const map = {
    yyyy: pad(y, 4),
    yy: pad(y % 100),
    get MMMM() {
      return named({ month: 'long' });
    },
    get MMM() {
      return named({ month: 'short' });
    },
    MM: pad(mo),
    M: String(mo),
    get dddd() {
      return named({ weekday: 'long' });
    },
    get ddd() {
      return named({ weekday: 'short' });
    },
    dd: pad(day),
    d: String(day),
    HH: pad(h),
    H: String(h),
    hh: pad(h12),
    h: String(h12),
    mm: pad(mi),
    m: String(mi),
    ss: pad(s),
    s: String(s),
    fff: pad(ms, 3),
    tt: h < 12 ? 'AM' : 'PM',
  };
  return pattern.replace(dateFormatTokens, (t) => {
    if (t.length > 1 && t.startsWith("'")) return t.slice(1, -1);
    return Object.hasOwn(map, t) ? map[t] : t;
  });
}
function numberFormat(n, pattern, locale) {
  if (!/^[#0,.]+$/.test(pattern)) fail(195, `FORMAT pattern '${pattern}' is not supported by this library.`);
  const sep = separators(locale);
  const [intPat, fracPat = ''] = pattern.split('.');
  const minInt = (intPat.match(/0/g) ?? []).length;
  const minFrac = (fracPat.match(/0/g) ?? []).length;
  let [int, frac = ''] = Math.abs(n).toFixed(fracPat.length).split('.');
  while (frac.length > minFrac && frac.endsWith('0')) frac = frac.slice(0, -1);
  if (int === '0' && minInt === 0) int = '';
  int = int.padStart(minInt, '0');
  if (intPat.includes(',')) int = groupDigitRuns(int, sep.group);
  const body = int + (frac ? `${sep.decimal}${frac}` : '') || '0';
  return (n < 0 && /[1-9]/.test(body) ? '-' : '') + body;
}

def('LEN', 1, 1, INT, ([s]) => (s === null ? null : trimSqlTrailingSpaces(textOf(s)).length));
def('DATALENGTH', 1, 1, INT, ([v]) => {
  if (v === null) return null;
  if (typeof v === 'string') return 2 * v.length;
  if (typeof v === 'boolean') return 1;
  if (v instanceof Date || typeof v === 'bigint') return 8;
  if (typeof v === 'number') return Number.isInteger(v) && v >= -2147483648 && v <= 2147483647 ? 4 : 8;
  return 17; // decimal storage depends on the declared precision, which the value does not carry
});
def('LEFT', 2, 2, TEXT_OF_FIRST, ([s, n]) => {
  if (anyNull(s, n)) return null;
  if (Number(n) < 0) fail(536, 'Invalid length parameter passed to the LEFT function.');
  return textOf(s).slice(0, Number(n));
});
def('RIGHT', 2, 2, TEXT_OF_FIRST, ([s, n]) => {
  if (anyNull(s, n)) return null;
  if (Number(n) < 0) fail(536, 'Invalid length parameter passed to the RIGHT function.');
  const str = textOf(s);
  return str.slice(Math.max(0, str.length - Number(n)));
});
def('SUBSTRING', 3, 3, TEXT_OF_FIRST, ([s, start, len]) => {
  if (anyNull(s, start, len)) return null;
  if (Number(len) < 0) fail(537, 'Invalid length parameter passed to the substring function.');
  const str = textOf(s);
  const first = Math.max(Number(start), 1);
  const last = Math.min(Number(start) + Number(len) - 1, str.length);
  return last < first ? '' : str.slice(first - 1, last);
});
def('CHARINDEX', 2, 3, INT, ([find, s, start], ctx) => {
  if (find === null || s === null || start === null) return null;
  const needle = textOf(find);
  if (!needle) return 0;
  const fold = ctx.caseSensitive ? (x) => x : (x) => x.toLowerCase();
  const from = start === undefined ? 1 : Math.max(Number(start), 1);
  const at = fold(textOf(s)).indexOf(fold(needle), from - 1);
  return at < 0 ? 0 : at + 1;
});
def('PATINDEX', 2, 2, INT, ([pattern, s], ctx) => {
  if (anyNull(pattern, s)) return null;
  // Leading % permits a search without contributing to the reported start position.
  const original = textOf(pattern);
  const leadingWildcard = original.startsWith('%');
  const remaining = original.replace(/^%+/, '');
  if (leadingWildcard && remaining === '') return 1;
  const tokens = likeTokens(remaining, { ignoreCase: !ctx.caseSensitive, brackets: 'pattern' });
  const index = likePosition(tokens, textOf(s), leadingWildcard);
  return index < 0 ? 0 : index + 1;
});
def('REPLACE', 3, 3, TEXT, ([s, from, to], ctx) => {
  if (anyNull(s, from, to)) return null;
  const pattern = textOf(from);
  const str = textOf(s);
  if (!pattern) return str;
  return str.replace(new RegExp(escapeRe(pattern), ctx.caseSensitive ? 'g' : 'gi'), () => textOf(to));
});
def('REPLICATE', 2, 2, TEXT, ([s, n]) => {
  if (anyNull(s, n) || Number(n) < 0) return null;
  return textOf(s).repeat(Number(n));
});
def('REVERSE', 1, 1, TEXT_OF_FIRST, ([s]) => (s === null ? null : Array.from(textOf(s)).reverse().join('')));
def('LOWER', 1, 1, TEXT_OF_FIRST, ([s]) => (s === null ? null : textOf(s).toLowerCase()));
def('UPPER', 1, 1, TEXT_OF_FIRST, ([s]) => (s === null ? null : textOf(s).toUpperCase()));
def('LTRIM', 1, 1, TEXT_OF_FIRST, ([s]) => (s === null ? null : textOf(s).replace(/^ +/, '')));
def('RTRIM', 1, 1, TEXT_OF_FIRST, ([s]) => (s === null ? null : trimSqlTrailingSpaces(textOf(s))));
// TRIM(s) removes spaces. TRIM(characters, s) follows TRIM(characters FROM s): args are [characters, string].
def('TRIM', 1, 2, TEXT_OF_FIRST, (args) => {
  if (args.length === 1) return args[0] === null ? null : trimSqlTrailingSpaces(textOf(args[0]).replace(/^ +/, ''));
  const [chars, s] = args;
  if (anyNull(chars, s)) return null;
  const set = textOf(chars);
  const str = textOf(s);
  let a = 0;
  let b = str.length;
  while (a < b && set.includes(str[a])) a += 1;
  while (b > a && set.includes(str[b - 1])) b -= 1;
  return str.slice(a, b);
});
// CONCAT treats NULL as an empty string; CONCAT_WS skips NULL values and uses an empty NULL separator.
def('CONCAT', 2, 254, TEXT, (args) => args.map((v) => (v === null ? '' : textOf(v))).join(''));
def('CONCAT_WS', 3, 254, TEXT, ([sep, ...rest]) => {
  return rest
    .filter((v) => v !== null)
    .map((v) => textOf(v))
    .join(sep === null ? '' : textOf(sep));
});
def('STUFF', 4, 4, TEXT, ([s, start, len, ins]) => {
  if (anyNull(s, start, len, ins)) return null;
  const str = textOf(s);
  const at = Number(start);
  const n = Number(len);
  if (at < 1 || n < 0 || at > str.length) return null;
  const take = Math.min(n, str.length - at + 1);
  return str.slice(0, at - 1) + textOf(ins) + str.slice(at - 1 + take);
});
def('SPACE', 1, 1, TEXT, ([n]) => (n === null || Number(n) < 0 ? null : ' '.repeat(Number(n))));
def('STR', 1, 3, TEXT, ([f, length, dec]) => {
  if (f === null) return null;
  const width = length === undefined ? 10 : length;
  const places = dec === undefined ? 0 : dec;
  if (anyNull(width, places)) return null;
  const text = toFloat(f, 'nvarchar').toFixed(Number(places));
  return text.length > Number(width) ? '*'.repeat(Number(width)) : text.padStart(Number(width));
});
// FORMAT(value, format [, culture]). Culture defaults to en-US; Intl-rejected culture tags raise 9818.
// Standard formats N, C, P (numbers) and d, D (dates) plus custom patterns are culture-aware.
const NUMBER_STANDARD = /^([NCP])(\d{0,2})$/i;
const DATE_STANDARD = {
  d: { year: 'numeric', month: '2-digit', day: '2-digit' },
  D: { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' },
};
// ponytail: common regions only; a region not listed formats currency with the no-currency code XXX.
const CURRENCY_BY_REGION = {
  US: 'USD',
  GB: 'GBP',
  JP: 'JPY',
  IN: 'INR',
  CN: 'CNY',
  CA: 'CAD',
  AU: 'AUD',
  CH: 'CHF',
  BR: 'BRL',
  RU: 'RUB',
  KR: 'KRW',
  DE: 'EUR',
  FR: 'EUR',
  IT: 'EUR',
  ES: 'EUR',
  NL: 'EUR',
  AT: 'EUR',
  BE: 'EUR',
  IE: 'EUR',
  PT: 'EUR',
  FI: 'EUR',
  GR: 'EUR',
};
const cultureOf = (name) => {
  let tag;
  try {
    [tag] = Intl.getCanonicalLocales(String(name).trim());
  } catch (_e) {
    fail(9818, `The culture parameter '${name}' provided in the function call is not supported.`);
  }
  return Intl.NumberFormat.supportedLocalesOf(tag).length ? tag : 'en-US';
};
function separators(locale) {
  const parts = new Intl.NumberFormat(locale).formatToParts(1000.5);
  return {
    group: parts.find((p) => p.type === 'group')?.value ?? ',',
    decimal: parts.find((p) => p.type === 'decimal')?.value ?? '.',
  };
}
function standardNumber(n, letter, precision, locale) {
  const opts =
    letter === 'C'
      ? { style: 'currency', currency: CURRENCY_BY_REGION[new Intl.Locale(locale).maximize().region] ?? 'XXX' }
      : { style: letter === 'P' ? 'percent' : 'decimal' };
  if (precision !== '') opts.minimumFractionDigits = opts.maximumFractionDigits = Number(precision);
  else if (letter !== 'C') opts.minimumFractionDigits = opts.maximumFractionDigits = 2; // N and P default to two places
  return new Intl.NumberFormat(locale, opts).format(n);
}
def('FORMAT', 2, 3, TEXT, ([v, fmt, culture]) => {
  if (v === null || fmt === null || culture === null) return null;
  const locale = cultureOf(culture === undefined ? 'en-US' : textOf(culture));
  const pattern = textOf(fmt);
  if (v instanceof Date) {
    return Object.hasOwn(DATE_STANDARD, pattern)
      ? dateFormatOf(locale, DATE_STANDARD[pattern]).format(v)
      : dateFormat(v, pattern, locale);
  }
  if (typeof v === 'string' || typeof v === 'boolean') {
    fail(
      8116,
      `Argument data type ${typeof v === 'string' ? 'nvarchar' : 'bit'} is invalid for argument 1 of format function.`,
    );
  }
  const n = toFloat(v, 'nvarchar');
  const standard = NUMBER_STANDARD.exec(pattern);
  return standard
    ? standardNumber(n, standard[1].toUpperCase(), standard[2], locale)
    : numberFormat(n, pattern, locale);
});

// FORMATMESSAGE(msg, args...): printf-style %s %d %i %u %x %X %o %% with flags - 0 +, width and .precision.
// NULL arguments print as (null). A message number would read sys.messages, which this library does not have.
const PLACEHOLDER = /%([-0+]*)([1-9]\d*|)(?:\.(\d+))?([sdiuxXo%])/g;
const RADIX = { d: 10, i: 10, u: 10, x: 16, X: 16, o: 8 };
function formatMessageArg(flags, width, precision, type, v) {
  let sign = '';
  let body;
  if (type === 's' || v === null) {
    body = v === null ? '(null)' : textOf(v);
    if (precision !== undefined) body = body.slice(0, Number(precision));
  } else ({ sign, body } = formatIntegerMessageArg(flags, width, precision, type, v));
  const text = sign + body;
  return flags.includes('-') ? text.padEnd(width) : text.padStart(width);
}
function formatIntegerMessageArg(flags, width, precision, type, value) {
  const n = castValue(value, 'bigint');
  const sign = messageIntegerSign(n, type, flags);
  const magnitude = messageIntegerMagnitude(n, type);
  let body = magnitude.toString(RADIX[type]);
  if (type === 'X') body = body.toUpperCase();
  body = padMessageInteger(body, flags, width, precision, sign);
  return { sign, body };
}
function messageIntegerSign(value, type, flags) {
  if (type !== 'd' && type !== 'i') return '';
  if (value < 0n) return '-';
  if (flags.includes('+')) return '+';
  return '';
}

function messageIntegerMagnitude(value, type) {
  if (type === 'd' || type === 'i') return value < 0n ? -value : value;
  const bits = value < 0n && value >= -(2n ** 31n) ? 32 : 64;
  return BigInt.asUintN(bits, value);
}

function padMessageInteger(body, flags, width, precision, sign) {
  if (precision !== undefined) return body.padStart(Number(precision), '0');
  if (flags.includes('0') && !flags.includes('-')) return body.padStart(width - sign.length, '0');
  return body;
}
def('FORMATMESSAGE', 1, 254, TEXT, ([msg, ...args]) => {
  if (msg === null) return null;
  if (typeof msg === 'number' || typeof msg === 'bigint')
    fail(195, "'FORMATMESSAGE' is not supported in Dataverse SQL.");
  let next = 0;
  return textOf(msg).replace(PLACEHOLDER, (_, flags, width, precision, type) => {
    if (type === '%') return '%';
    if (next >= args.length) fail(2787, 'The message string has more placeholders than parameters supplied.');
    return formatMessageArg(flags, Number(width || 0), precision, type, args[next++]);
  });
});
def('QUOTENAME', 1, 2, TEXT, ([s, q]) => {
  if (s === null || q === null) return null;
  const pair = QUOTES[q === undefined ? '[' : textOf(q)];
  if (!pair) return null;
  const str = textOf(s);
  if (str.length > 128) return null;
  const [open, close] = pair;
  return open + str.split(close).join(close + close) + close;
});
def('ASCII', 1, 1, INT, ([s]) => {
  if (s === null) return null;
  const str = textOf(s);
  if (!str) return null;
  const code = str.codePointAt(0);
  return code <= 255 ? code : 63; // no single-byte code page value: the conversion yields '?'
});
def('CHAR', 1, 1, TEXT_ONE, ([n]) => {
  if (n === null || Number(n) < 0 || Number(n) > 255) return null;
  return String.fromCharCode(Number(n)); // NOSONAR: UTF-16 code unit semantics are required
});
def('UNICODE', 1, 1, INT, ([s]) => {
  if (s === null) return null;
  const str = textOf(s);
  return str ? str.charCodeAt(0) : null; // NOSONAR: UTF-16 code unit semantics are required
});
def('NCHAR', 1, 1, TEXT_ONE, ([n]) => {
  if (n === null || Number(n) < 0 || Number(n) > 65535) return null;
  return String.fromCharCode(Number(n)); // NOSONAR: UTF-16 code unit semantics are required
});

// Date functions. Dates are UTC; string arguments parse with the default datetime style.
const nowOf = (ctx) => {
  const src = ctx.now;
  const d = typeof src === 'function' ? src() : (src ?? new Date());
  return new Date(d.getTime()); // NOSONAR: Date subclass may override getTime
};
def('GETDATE', 0, 0, CLOCK, (_, ctx) => nowOf(ctx));
def('GETUTCDATE', 0, 0, CLOCK, (_, ctx) => nowOf(ctx));
def('SYSDATETIME', 0, 0, CLOCK, (_, ctx) => nowOf(ctx));
def('SYSUTCDATETIME', 0, 0, CLOCK, (_, ctx) => nowOf(ctx));
def(
  'SYSDATETIMEOFFSET',
  0,
  0,
  () => ({ ...CLOCK(), kind: 'datetimeoffset' }),
  (_, ctx) => nowOf(ctx),
);
def('DATEADD', 3, 3, DATETIME, ([part, n, d], ctx) => {
  if (anyNull(part, n, d)) return null;
  return addPart(datepart(part), Math.trunc(Number(n)), dateOf(d, ctx));
});
// DATEDIFF counts boundaries crossed, not elapsed time: 23:59 and 00:01 the next day is one day.
def('DATEDIFF', 3, 3, INT, ([part, a, b], ctx) => {
  if (anyNull(part, a, b)) return null;
  const p = datepart(part);
  const diff = boundary(p, dateOf(b, ctx)) - boundary(p, dateOf(a, ctx));
  if (Math.abs(diff) > 2147483647) {
    fail(
      535,
      'The datediff function resulted in an overflow. The number of dateparts separating two date/time instances is too large. Try to use datediff with a less precise datepart.',
    );
  }
  return diff;
});
def('DATEPART', 2, 2, INT, ([part, d], ctx) =>
  anyNull(part, d) ? null : datePartValue(datepart(part), dateOf(d, ctx), ctx.dateFirst),
);
def('DATENAME', 2, 2, TEXT, ([part, d], ctx) => {
  if (anyNull(part, d)) return null;
  const p = datepart(part);
  const date = dateOf(d, ctx);
  if (p === 'month') return monthName(date, ctx.language);
  if (p === 'weekday') return dayName(date, ctx.language);
  return String(datePartValue(p, date, ctx.dateFirst));
});
def('YEAR', 1, 1, INT, ([d], ctx) => (d === null ? null : datePartValue('year', dateOf(d, ctx))));
def('MONTH', 1, 1, INT, ([d], ctx) => (d === null ? null : datePartValue('month', dateOf(d, ctx))));
def('DAY', 1, 1, INT, ([d], ctx) => (d === null ? null : datePartValue('day', dateOf(d, ctx))));
def('EOMONTH', 1, 2, DATETIME, ([d, offset], ctx) => {
  if (d === null || offset === null) return null;
  const base = addMonths(dateOf(d, ctx), offset === undefined ? 0 : Number(offset));
  return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0));
});
def('DATEFROMPARTS', 3, 3, DATETIME, ([y, m, d]) => {
  if (anyNull(y, m, d)) return null;
  const [yy, mm, dd] = [Number(y), Number(m), Number(d)];
  if (yy < 1753 || yy > 9999 || mm < 1 || mm > 12 || dd < 1 || dd > daysIn(yy, mm)) {
    fail(289, 'Cannot construct data type date, some of the arguments have values which are not valid.');
  }
  return new Date(Date.UTC(yy, mm - 1, dd));
});
def('ISDATE', 1, 1, INT, ([v]) => {
  if (v === null || (typeof v === 'string' && !v.trim())) return 0;
  try {
    castValue(v, 'datetime');
    return 1;
  } catch (_e) /* NOSONAR: error intentionally ignored */ {
    // Conversion errors are the expected false result for ISDATE.
    return 0;
  }
});

// Math functions. Exact types (decimal, bigint) keep their type; float functions return float.
const floatOut = (r) => {
  if (Number.isNaN(r)) fail(3623, 'An invalid floating point operation occurred.');
  if (!Number.isFinite(r)) fail(3634, 'The floating point operation resulted in an overflow.');
  return r;
};
const positiveOrFail = (x) => {
  if (x <= 0) fail(3623, 'An invalid floating point operation occurred.');
  return x;
};
const mulberry32 = (seed) => {
  let a = seed | 0; // NOSONAR: bitwise coercion wraps to signed 32 bits on purpose
  return () => {
    a = (a + 0x6d2b79f5) | 0; // NOSONAR: bitwise coercion wraps to signed 32 bits on purpose
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
function roundToInteger(x, mode) {
  if (x === null) return null;
  const v = numIn(x);
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return Math[mode](v);
  const { coef, scale } = parseDecimal(v.decimal);
  const div = 10n ** BigInt(scale);
  const q = coef / div;
  const rem = coef % div;
  const adjust = rem !== 0n && (mode === 'ceil' ? coef > 0n : coef < 0n);
  let rounded = q;
  if (adjust) {
    if (mode === 'ceil') rounded = q + 1n;
    else rounded = q - 1n;
  }
  return { decimal: rounded.toString() };
}
/* NOSONAR: mixed return values are part of the contract */ def('ABS', 1, 1, NUMERIC, ([x]) => {
  if (x === null) return null;
  const v = numIn(x);
  if (typeof v === 'bigint') return v < 0n ? -v : v;
  if (typeof v === 'number') return Math.abs(v);
  const p = parseDecimal(v.decimal);
  return { decimal: formatDecimal({ coef: p.coef < 0n ? -p.coef : p.coef, scale: p.scale }) };
});
def('CEILING', 1, 1, NUMERIC, ([x]) => roundToInteger(x, 'ceil'));
def('FLOOR', 1, 1, NUMERIC, ([x]) => roundToInteger(x, 'floor'));
/* NOSONAR: mixed return values are part of the contract */ def('ROUND', 2, 3, NUMERIC, ([x, len, fn]) => {
  if (x === null || len === null || fn === null) return null;
  const k = Number(len);
  const truncate = fn !== undefined && Number(fn) !== 0;
  const v = numIn(x);
  if (typeof v === 'bigint') return BigInt(formatDecimal(roundParts({ coef: v, scale: 0 }, k, truncate)));
  if (typeof v === 'number') return Number(formatDecimal(roundParts(parseDecimal(String(v)), k, truncate)));
  return { decimal: formatDecimal(roundParts(parseDecimal(v.decimal), k, truncate, true)) };
});
/* NOSONAR: mixed return values are part of the contract */ def('SIGN', 1, 1, NUMERIC, ([x]) => {
  if (x === null) return null;
  const v = numIn(x);
  if (typeof v === 'bigint') {
    if (v > 0n) return 1n;
    if (v < 0n) return -1n;
    return 0n;
  }
  if (typeof v === 'number') return Math.sign(v) || 0;
  const { coef, scale } = parseDecimal(v.decimal);
  const unit = 10n ** BigInt(scale);
  let sign = 0n;
  if (coef > 0n) sign = unit;
  else if (coef < 0n) sign = -unit;
  return { decimal: formatDecimal({ coef: sign, scale }) };
});
def('POWER', 2, 2, FLOAT, ([x, y]) =>
  anyNull(x, y) ? null : floatOut(toFloat(x, 'nvarchar') ** toFloat(y, 'nvarchar')),
);
def('SQRT', 1, 1, FLOAT, ([x]) => (x === null ? null : floatOut(Math.sqrt(toFloat(x, 'nvarchar')))));
def('SQUARE', 1, 1, FLOAT, ([x]) => {
  if (x === null) return null;
  const v = toFloat(x, 'nvarchar');
  return floatOut(v * v);
});
def('EXP', 1, 1, FLOAT, ([x]) => (x === null ? null : floatOut(Math.exp(toFloat(x, 'nvarchar')))));
def('LOG', 1, 1, FLOAT, ([x]) => (x === null ? null : floatOut(Math.log(positiveOrFail(toFloat(x, 'nvarchar'))))));
def('LOG10', 1, 1, FLOAT, ([x]) => (x === null ? null : floatOut(Math.log10(positiveOrFail(toFloat(x, 'nvarchar'))))));
def('PI', 0, 0, FLOAT, () => Math.PI);
// RAND(seed) reseeds the statement's generator (ctx.rng) and returns its first value; RAND() continues it.
def('RAND', 0, 1, FLOAT, (args, ctx) => {
  if (args.length && args[0] === null) return null;
  if (args.length) ctx.rng = mulberry32(Math.trunc(Number(args[0])));
  if (ctx.rng) return ctx.rng();
  return (ctx.random ?? Math.random)();
});

// Logical functions.
def('ISNULL', 2, 2, ISNULL_TYPE, ([a, b]) => (a === null ? b : a));
def('COALESCE', 2, 254, COMMON, (args) => {
  const v = args.find((x) => x !== null);
  return v === undefined ? null : v;
});
def('NULLIF', 2, 2, FIRST, ([a, b], ctx) => (a === null || b === null || compareValues(a, b, ctx) !== 0 ? a : null));
def(
  'IIF',
  3,
  3,
  (t) => commonType(t.slice(1)),
  ([cond, a, b]) => (cond === true ? a : b),
);
def(
  'CHOOSE',
  2,
  254,
  (t) => commonType(t.slice(1)),
  ([i, ...values]) => {
    if (i === null) return null;
    const k = Math.trunc(Number(i));
    return k >= 1 && k <= values.length ? values[k - 1] : null;
  },
);

// System functions. NEWID is random, not sequential.
def('NEWID', 0, 0, GUID, (_, ctx) => (ctx.newId ? ctx.newId() : randomUUID().toUpperCase()));
// NEWSEQUENTIALID: a random GUID prefix fixed per process, with a process-wide counter in the last 12 hex digits.
// ponytail: counter is process-wide, not per statement; the prefix is not reset between statements.
const SEQ_PREFIX = randomUUID().toUpperCase().slice(0, 24);
let seqCounter = 0;
def('NEWSEQUENTIALID', 0, 0, GUID, () => {
  seqCounter += 1;
  return SEQ_PREFIX + seqCounter.toString(16).toUpperCase().padStart(12, '0');
});
def('ROWCOUNT_BIG', 0, 0, BIGINT, (_, ctx) => BigInt(ctx.rowCount ?? 0));
def('GETANSINULL', 0, 1, INT, (_, ctx) => (ctx.ansiNulls === false ? 0 : 1));
def('ISNUMERIC', 1, 1, INT, ([v]) => {
  if (v === null || v instanceof Date) return 0;
  if (typeof v === 'string') return FLOAT_TEXT.test(v.trim()) ? 1 : 0;
  return 1;
});

const checksum = (values, { collation, argumentTypes }, binary = false) =>
  checksumOf(values, {
    binary,
    collation,
    types: argumentTypes,
    textOf: (value) => trimSqlTrailingSpaces(textOf(value)),
  });
def('CHECKSUM', 1, 254, INT, (values, ctx) => checksum(values, ctx));
def('BINARY_CHECKSUM', 1, 254, INT, (values, ctx) => checksum(values, ctx, true));
// The caller and the organization, as the endpoint names them. No object has an ID here (recorded for a table's name).
const NAME = () => ({ type: 'nvarchar', length: 128 });
def('CURRENT_USER', 0, 0, NAME, (_, ctx) => (ctx.userId ? `{${ctx.userId}}` : null));
def('DB_NAME', 0, 0, NAME, (_, ctx) => ctx.organizationName ?? null);
def('OBJECT_ID', 1, 2, INT, () => null);

// CONVERT(type, value, style) and TRY_CONVERT. The first argument is the type text.
def(
  'CONVERT',
  2,
  3,
  (_t, extra) => metaOfTypeText(extra.target),
  ([type, v, style]) => castValue(v, type, { style }),
);
def(
  'TRY_CONVERT',
  2,
  3,
  (_t, extra) => metaOfTypeText(extra.target),
  ([type, v, style]) => {
    try {
      return castValue(v, type, { style });
    } catch (e) {
      if (CONVERSION_ERRORS.has(e.number)) return null;
      throw e;
    }
  },
);

// Keys are uppercase names; each entry is { minArgs, maxArgs, returns(argTypes, extra), fn(args, ctx) }.
export { FUNCTIONS };

// The scalar function a call names, or error 195 for an unknown one and 174 for a wrong number of arguments.
export function scalarFunction(name, count) {
  const key = String(name).toUpperCase();
  const fn = FUNCTIONS.get(key);
  if (!fn) {
    if (UNSUPPORTED.has(key) || UNSUPPORTED_FAMILY.test(key)) fail(195, `'${key}' is not supported in Dataverse SQL.`);
    fail(195, `'${name}' is not a recognized built-in function name.`);
  }
  if (count < fn.minArgs || count > fn.maxArgs) {
    const expected = fn.minArgs === fn.maxArgs ? fn.minArgs : `between ${fn.minArgs} and ${fn.maxArgs}`;
    fail(174, `The ${key.toLowerCase()} function requires ${expected} argument(s).`);
  }
  return fn;
}

// Calls a scalar function by name with evaluated arguments. Names are case-insensitive.
export const callFunction = (name, args = [], ctx = {}) => scalarFunction(name, args.length).fn(args, ctx);

// The text of a live organization (recorded 2026-12).
const VERSION =
  'Microsoft SQL Azure (RTM) - 12.0.2000.8 \n\tNov  6 2026 19:14:33 \n\tCopyright (C) 2026 Microsoft Corporation\n';
// @@-variables. Unknown variables and the unsupported ones raise 195.
const UNSUPPORTED_VARIABLES = new Set(['@@ERROR', '@@IDENTITY', '@@PACK_RECEIVED', '@@TRANCOUNT']);
export function systemVariable(name, ctx = {}) {
  const key = String(name).toUpperCase();
  if (key === '@@VERSION') return ctx.version ?? VERSION;
  if (key === '@@ROWCOUNT') return ctx.rowCount ?? 0;
  if (key === '@@DATEFIRST') return ctx.dateFirst ?? DEFAULT_LANGUAGE.dateFirst;
  if (key === '@@LANGUAGE') return ctx.language ?? DEFAULT_LANGUAGE.name;
  if (UNSUPPORTED_VARIABLES.has(key)) fail(195, `'${key}' is not supported in Dataverse SQL.`);
  return fail(195, `'${name}' is not a recognized system variable.`);
}
