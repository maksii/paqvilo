import { nameOwner, fieldName, member, evaluateRow } from './power-fx-scope.mjs';
import {
  ErrorKind,
  FxError,
  fxError,
  CAUSE,
  operandError,
  located,
  FxDate,
  FxEnum,
  FxChoice,
  FxGuid,
  FxUntyped,
  FxRecordRef,
  FxDataSource,
  ALIASES,
  isBlank,
  isRecord,
  toFx,
  zoneOffset,
  wallOf,
  fromWall,
  isoOf,
  round15,
  FxFloat,
  isNumeric,
  decimalArithmetic,
  toDecimal,
  toNumber,
  numberSeparators,
  invariantNumberText,
  parseNumber,
  toBoolean,
  toText,
  toDate,
  isDateFormat,
  formatDate,
  equals,
  compare,
  readAll,
} from './power-fx-values.mjs';
import { createContext, Script } from 'node:vm';
import { stripTrailingCharacter } from './text-scanning.mjs';
// The Power Fx function table (power-fx.mjs evaluates; this file answers each function). One entry per function:
// { min, max, fn(fx, ...values) } evaluates its arguments first and lets an error argument flow through (Learn, "Error
// handling": error in, error out); `errors: true` sees error arguments; `lazy: true` receives the argument nodes (If,
// Switch, IfError, record scope functions, behaviour functions that name their target).
// Semantics follow each function's Learn reference page (https://learn.microsoft.com/power-platform/power-fx/reference/).
import { canvasColorCss, parseCanvasColor } from './power-fx-colors.mjs';
import { carryRow, carryRowId, identifyRow, isTemplate, markTemplate, placeRow, rowId } from './power-fx-rows.mjs';
import {
  decimalParts,
  decimalText,
  exactNumeric,
  isExactNumeric,
  numericPair,
  roundNumeric,
} from './exact-numeric.mjs';

const DAY = 86_400_000;
const fail = (kind, message) => fxError(ErrorKind[kind], message);
const notHosted = (name) => fail('NotSupported', `${name} is not available in this host.`);
const firstError = (...values) => values.find((value) => value instanceof FxError);
// Writes a user-named field. Assignment keeps host setters and proxies in the loop; only `__proto__` needs a data
// property, because assigning it would replace the prototype.
// Writes a user-named field. Assignment keeps host setters and proxies in the loop; only `__proto__` needs a data
// property, because assigning it would replace the prototype.
const setField = (record, name, value) => {
  if (name === '__proto__')
    Object.defineProperty(record, name, { value, writable: true, enumerable: true, configurable: true });
  else record[name] = value;
  return record;
};

// Infer only result types fixed by syntax, without evaluating an unselected formula or invoking host functions.
// Dynamic names, connector calls and mixed-type arithmetic need a full Power Fx type checker and remain unknown.
function knownLiteralType(value) {
  if (value instanceof FxError && value.errors.every((error) => error.Kind === ErrorKind.Numeric)) return 'number';
  if (isExactNumeric(value) || typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'text';
  if (typeof value === 'boolean') return 'boolean';
  return null;
}
function knownBinaryType(node) {
  if (node.op === '^') return 'float';
  if (['/', '*'].includes(node.op)) {
    const left = knownResultType(node.l),
      right = knownResultType(node.r);
    if (left === 'float' || right === 'float') return 'float';
    if (left === 'number' && right === 'number') return 'number';
    return null;
  }
  if (node.op === '&') return 'text';
  if (['=', '<>', '<', '<=', '>', '>=', 'in', 'exactin', '&&', '||'].includes(node.op)) return 'boolean';
  if (['+', '-'].includes(node.op) && knownResultType(node.l) === 'number' && knownResultType(node.r) === 'number')
    return 'number';
  return null;
}
function knownResultType(node) {
  if (!node) return null;
  switch (node.t) {
    case 'lit':
      return knownLiteralType(node.v);
    case 'interp':
      return 'text';
    case 'pct': {
      const operand = knownResultType(node.e);
      return operand === 'number' || operand === 'float' ? operand : null;
    }
    case 'unary': {
      if (node.op === '!') return 'boolean';
      const operand = knownResultType(node.e);
      return operand === 'number' || operand === 'float' ? operand : null;
    }
    case 'bin':
      return knownBinaryType(node);
    case 'call':
      return (
        {
          Text: 'text',
          Value: 'number',
          Decimal: 'number',
          Float: 'float',
          Boolean: 'boolean',
          DateValue: 'date',
          Date: 'date',
          DateTimeValue: 'datetime',
          TimeValue: 'time',
        }[node.name] ?? null
      );
    default:
      return null;
  }
}
function coerceIfErrorReplacement(fx, value, type) {
  if (value instanceof FxError || isBlank(value)) return value;
  if (type === 'number') return typeof value === 'string' ? parseNumber(value, fx.language) : toDecimal(value);
  if (type === 'float') return FUNCTIONS.Float.fn(fx, value);
  if (type === 'text') return toText(value, fx);
  if (type === 'boolean') return toBoolean(value);
  if (['date', 'datetime', 'time'].includes(type)) return toDate(value, type, fx);
  fx.warn({
    code: 'POWER_FX_IFERROR_TYPE_UNKNOWN',
    message: 'IfError replacement type could not be determined; coercion was not applied.',
  });
  return value;
}

// ---- Shared helpers

// A table argument's rows: a data source read without delegation (with the warning), an untyped array as Value records.
function rowsOf(fx, value, operation) {
  if (value instanceof FxDataSource) return readAll(fx, value, operation);
  if (value instanceof FxUntyped && Array.isArray(value.raw))
    return value.raw.map((item) => ({ Value: item === null ? null : new FxUntyped(item) }));
  if (Array.isArray(value)) return operandError(value) ?? value;
  if (isBlank(value)) return [];
  return fail('InvalidArgument', `${operation} needs a table.`);
}
// The table argument of a record scope function: its value, the As name and the identifier it was written with.
function tableArg(fx, node) {
  if (node.t === 'as') return { value: fx.ev(node.e), name: node.name, source: node.e.t === 'id' ? node.e.name : null };
  return { value: fx.ev(node), name: null, source: node.t === 'id' ? node.name : null };
}
const inRow = (fx, row, table, fn) => fx.inScope({ record: row, name: table.name, source: table.source }, fn);
// A column name argument: an identifier (Power Fx 1.0) or a text value (earlier syntax).
function columnName(fx, node) {
  if (node.t === 'id') return node.name;
  const value = fx.ev(node);
  return value instanceof FxError ? value : toText(value, fx);
}
const singleColumn = (values) => values.map((value) => ({ Value: value }));

// Distinct keeps a value unless equals finds a kept value equal to it. The equals scan runs only inside a bucket: two values
// that equals treats as equal always share a key (the key is coarser than equals). A value with no key, and a kept value with
// no key, are compared with every kept value, so a fallback value is never missed.
function keepDistinct(fx, state, value) {
  const keys = distinctKeys(value, fx);
  const candidates = keys === null ? state.kept.map((_, index) => index) : candidatesFor(state, keys);
  if (candidates.some((index) => equals(state.kept[index], value, fx))) return;
  const index = state.kept.push(value) - 1;
  if (keys === null) {
    state.unkeyed.push(index);
    return;
  }
  for (const key of keys) {
    if (!state.buckets.has(key)) state.buckets.set(key, []);
    state.buckets.get(key).push(index);
  }
}
// The kept values that share a key with a value, plus the keyless ones.
function candidatesFor(state, keys) {
  const indexes = new Set(state.unkeyed);
  for (const key of keys) for (const index of state.buckets.get(key) ?? []) indexes.add(index);
  return [...indexes];
}
// A number keys as its JavaScript text, which equals compares through decimalParts. A value decimalParts refuses (NaN,
// Infinity, or beyond its exponent bound, where equals throws) has no key.
function numericKey(value) {
  const source = value instanceof FxFloat ? value.value : value;
  try {
    if (!decimalParts(source)) return null;
  } catch {
    return null;
  }
  return String(isExactNumeric(source) ? Number(source.value) : source);
}
// Text keys as the number it reads as (equals compares that number, and "" reads as 0), otherwise as its lower-case form
// (equals compares GUIDs case-insensitively against text).
function textKey(text) {
  const lower = text.toLowerCase();
  let parsed;
  try {
    parsed = toNumber(lower);
  } catch {
    return null;
  }
  if (parsed === null) return numericKey(0);
  return typeof parsed === 'number' ? numericKey(parsed) : lower;
}
// The key of a scalar, or null for the fallback: records, tables, untyped values, record references, and GUIDs that equals
// compares with the text of a Boolean or an object.
function distinctKey(value) {
  if (isBlank(value)) return 'blank';
  if (typeof value === 'string') return textKey(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number' || value instanceof FxFloat || isExactNumeric(value)) return numericKey(value);
  if (value instanceof FxGuid)
    return ['true', 'false', '[object object]'].includes(value.value) ? null : textKey(value.value);
  return null;
}
// The keys under which a value can be equal to another, or null for the fallback. A choice equals its underlying value
// (within its option set), so it takes that value's keys. A date or time equals a number by its instant and a date or
// time by its wall-clock value; an offset datetime differs between the two, so it has both keys.
function distinctKeys(value, fx) {
  if (value instanceof FxChoice) return distinctKeys(value.value, fx);
  if (value instanceof FxDate) return dateKeys(value, fx);
  const key = distinctKey(value);
  return key === null ? null : [key];
}
function dateKeys(date, fx) {
  const wall = wallOf(date, fx?.timeZone);
  const keys = wall === date.ms ? [numericKey(date.ms)] : [numericKey(date.ms), numericKey(wall)];
  return keys.includes(null) ? null : keys;
}
const copyRecord = (record) => {
  const copy = { ...record };
  if (record[ALIASES]) copy[ALIASES] = record[ALIASES];
  return copy;
};
const n = (fx, value) => toNumber(value);
const text = (fx, value) => toText(value, fx);
const integer = (value) => (value instanceof FxError ? value : Math.trunc(value));

// Learn "Create formula columns with decimal, whole number, float, and choice data types": in a Dataverse formula column
// (host.formulaColumn) "a numeric function returns a float value when the first parameter provided to the function is of
// float type. Otherwise, the function returns a decimal value" (Sum(1, 2, Float(1)) is a decimal, Sum(Float(1), 1, 2) a
// float). Other hosts keep their own mixing rule, so the formula-column rule applies only under that host flag.
const formulaColumnTyping = (fx) => fx?.host?.formulaColumn === true;
// Learn "Work with formula columns" (range validations): the Dataverse range for decimal type formula columns.
export const FORMULA_COLUMN_DECIMAL_LIMIT = 100_000_000_000;
// A numeric result typed by the first argument under the formula-column rule; any other host gets it unchanged.
function typedByFirst(fx, first, result) {
  if (!formulaColumnTyping(fx) || result instanceof FxError || isBlank(result)) return result;
  if (first instanceof FxFloat)
    return result instanceof FxFloat || !isNumeric(result) ? result : new FxFloat(toNumber(result));
  return result instanceof FxFloat ? toDecimal(result) : result;
}

// Number functions: the argument converted, an error or blank handled once.
const numeric = (fn, { blank = 'zero' } = {}) => ({
  min: 1,
  max: 1,
  fn: (fx, value) => {
    if (isBlank(value) && blank === 'blank') return null;
    const x = toNumber(value);
    if (x instanceof FxError) return x;
    const result = fn(x);
    // A function that answers a number (Abs, Int) keeps a float argument's type under the formula-column rule.
    return typeof result === 'number' && value instanceof FxFloat ? typedByFirst(fx, value, result) : result;
  },
});
const textual = (fn) => ({
  min: 1,
  max: 1,
  fn: (fx, value) => {
    const t = toText(value, fx);
    return t instanceof FxError ? t : fn(t);
  },
});

// Learn "Round, RoundDown, RoundUp, Int and Trunc": Round half away from zero; RoundUp away from zero; RoundDown and Trunc
// toward zero; Int down. Exponent arithmetic keeps 1.005 at 1.01.
// The mantissa and exponent come from toExponential, so a number JavaScript prints as 1.234e-7 keeps its digits.
function shiftByPowerOfTen(v, d) {
  const [mantissa, exponent] = v.toExponential().split('e');
  return Number(`${mantissa}e${Number(exponent) + d}`);
}
function scaled(x, digits, mode) {
  const sign = x < 0 ? -1 : 1;
  const abs = shiftByPowerOfTen(round15(Math.abs(x)), digits);
  let whole;
  if (mode === 'round') whole = Math.round(abs);
  else if (mode === 'up') whole = Math.ceil(round15(abs));
  else whole = Math.floor(round15(abs));
  return sign * shiftByPowerOfTen(whole, -digits) || 0;
}
const rounding = (mode) => ({
  min: 1,
  max: 2,
  /* NOSONAR: mixed return values are part of the contract */ fn: (fx, value, digits = 0) => {
    const x = toNumber(value),
      d = toNumber(digits);
    if (x instanceof FxError) return x;
    if (d instanceof FxError) return d;
    // An exact decimal beyond a double's digits rounds exactly (half away from zero).
    if (isExactNumeric(value) && mode === 'round' && d >= 0) return roundNumeric(value, Math.trunc(d), 'Decimal');
    return value instanceof FxFloat
      ? typedByFirst(fx, value, scaled(x, Math.trunc(d), mode))
      : scaled(x, Math.trunc(d), mode);
  },
});

// ---- Number formatting (Learn "Text function": 0 # , . % placeholders, literal text)

// The format's parts: { p } a placeholder, { t } literal text. A language tag ([$-fr-FR], once, anywhere) names the language
// whose decimal and group separators the placeholders use; without one they are those of en-US.
const EN_US_SEPARATORS = { decimal: '.', group: ',' };
function numberFormatParts(format) {
  const matches = [...String(format).matchAll(/"([^"]*)"|\\(.)|\[\$-([^\]]*)\]|([0#%])|(.)/gs)];
  const tag = matches.find((match) => match[3] !== undefined)?.[3];
  const separators = (tag && numberSeparators(tag)) || EN_US_SEPARATORS;
  const parts = matches.filter((match) => match[3] === undefined);
  const isDigit = (part) => part?.[4] === '0' || part?.[4] === '#';
  return parts.map((match, index) => {
    if (match[4] !== undefined) return { p: match[4] };
    const character = match[5];
    if (!character) return { t: match[1] ?? match[2] };
    if (character === separators.decimal) return { p: '.' };
    if (character === separators.group) return { p: ',' };
    // A space groups digits only between two digit placeholders ("# ###,## €").
    const groups = /\s/.test(separators.group) && /\s/.test(character) && isDigit(parts[index - 1]);
    return groups && isDigit(parts[index + 1]) ? { p: ',' } : { t: character };
  });
}

function numberFormatPattern(format) {
  const parts = numberFormatParts(format);
  const point = parts.findIndex((part) => part.p === '.');
  const integerSlots = [],
    fractionSlots = [];
  for (const [index, part] of parts.entries())
    if (part.p === '0' || part.p === '#') (point < 0 || index < point ? integerSlots : fractionSlots).push(index);
  if (!integerSlots.length && !fractionSlots.length) return { plain: parts.map((part) => part.t ?? part.p).join('') };
  const firstZero = integerSlots.findIndex((index) => parts[index].p === '0');
  const minInt = firstZero < 0 ? 0 : integerSlots.length - firstZero;
  const decimals = fractionSlots.length;
  const minDecimals = fractionSlots.findLastIndex((index) => parts[index].p === '0') + 1;
  const lastInteger = integerSlots.at(-1);
  let scalingCommas = 0;
  if (lastInteger !== undefined) for (let index = lastInteger + 1; parts[index]?.p === ','; index++) scalingCommas++;
  const grouped =
    integerSlots.length > 1 &&
    parts.some((part, index) => part.p === ',' && index > integerSlots[0] && index < lastInteger);
  const percentCount = parts.filter((part) => part.p === '%').length;
  return {
    parts,
    point,
    integerSlots,
    fractionSlots,
    minInt,
    decimals,
    minDecimals,
    scalingCommas,
    grouped,
    percentCount,
  };
}

// decimalParts bounds an exponent at 128. A double beyond that keeps its shortest digits (toExponential) as an exact coefficient.
const DECIMAL_EXPONENT_LIMIT = 128;
function digitParts(input) {
  if (typeof input !== 'number' || !Number.isFinite(input)) return decimalParts(input);
  const [mantissa, exponent] = input.toExponential().split('e');
  if (Math.abs(Number(exponent)) <= DECIMAL_EXPONENT_LIMIT) return decimalParts(input);
  const digits = mantissa.replace(/^-/, '').replace('.', '');
  const shift = Number(exponent) - (digits.length - 1);
  const sign = input < 0 ? -1n : 1n;
  return shift >= 0
    ? { coefficient: sign * BigInt(digits) * 10n ** BigInt(shift), scale: 0 }
    : { coefficient: sign * BigInt(digits), scale: -shift };
}

function formattedDigits(value, pattern) {
  // Power Fx formats decimal digits without converting an exact Decimal to a double.
  // Float formatting uses the platform's 15-significant-digit decimal presentation.
  const input = value instanceof FxFloat ? round15(value.value) : value;
  const partsValue = digitParts(input);
  let coefficient = partsValue.coefficient;
  let scale = partsValue.scale - 2 * pattern.percentCount + 3 * pattern.scalingCommas;
  if (scale < 0) {
    coefficient *= 10n ** BigInt(-scale);
    scale = 0;
  }
  const negative = coefficient < 0n;
  let magnitude = negative ? -coefficient : coefficient;
  if (scale > pattern.decimals) {
    const divisor = 10n ** BigInt(scale - pattern.decimals);
    magnitude = magnitude / divisor + ((magnitude % divisor) * 2n >= divisor ? 1n : 0n);
  } else magnitude *= 10n ** BigInt(pattern.decimals - scale);
  const digits = magnitude.toString().padStart(pattern.decimals + 1, '0');
  const whole = pattern.decimals ? digits.slice(0, -pattern.decimals) : digits;
  const fraction = pattern.decimals ? digits.slice(-pattern.decimals) : '';
  const intText = whole === '0' && pattern.minInt === 0 ? '' : whole.padStart(pattern.minInt, '0');
  let decText = fraction;
  while (decText.length > pattern.minDecimals && decText.endsWith('0')) decText = decText.slice(0, -1);
  return { negative, magnitude, intText, decText };
}

function renderNumberPattern(pattern, digits, separators) {
  const { parts, point, integerSlots, fractionSlots, decimals, grouped } = pattern;
  const { negative, magnitude, intText, decText } = digits;
  // Assign digits to their original slots, retaining literals between slots. Overflow belongs to the first slot.
  const rendered = new Map();
  const integerDigits = [...intText].map((digit, index) =>
    grouped && index > 0 && (intText.length - index) % 3 === 0 ? separators.group + digit : digit,
  );
  for (const index of integerSlots.toReversed()) rendered.set(index, integerDigits.pop() ?? '');
  if (integerSlots.length) rendered.set(integerSlots[0], integerDigits.join('') + rendered.get(integerSlots[0]));
  fractionSlots.forEach((index, digit) => rendered.set(index, decText[digit] ?? ''));
  const body = parts
    .map((part, index) => {
      if (rendered.has(index)) return rendered.get(index);
      if (part.p === ',') return '';
      if (index === point)
        return (integerSlots.length ? '' : intText) + (decText || !decimals ? separators.decimal : '');
      return part.t ?? part.p;
    })
    .join('');
  return `${negative && magnitude !== 0n ? '-' : ''}${body}`;
}

/* NOSONAR: mixed return values are part of the contract */ function formatNumber(value, format, language) {
  let separators;
  try {
    if (!Intl.NumberFormat.supportedLocalesOf([language]).length) throw new RangeError('Unsupported language code.');
    const parts = new Intl.NumberFormat(language).formatToParts(1234.5);
    separators = {
      group: parts.find((part) => part.type === 'group')?.value ?? ',',
      decimal: parts.find((part) => part.type === 'decimal')?.value ?? '.',
    };
  } catch {
    return fail('BadLanguageCode', `Language code '${language}' not supported.`);
  }
  const pattern = numberFormatPattern(format);
  if (pattern.plain !== undefined) return pattern.plain;
  return renderNumberPattern(pattern, formattedDigits(value, pattern), separators);
}
function isDateLanguage(tag) {
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([tag]).length > 0;
  } catch {
    return false;
  }
}
const LAST_DATE = 8.64e15 - 86400000;
/** @returns {string | FxError} Formatted text, or a Power Fx error value for an invalid date or language. */
function formatDateText(fx, date, pattern, language) {
  const lang = typeof language === 'string' ? language : fx.language;
  if (lang && !isDateLanguage(lang)) return fail('BadLanguageCode', `Language code '${lang}' not supported.`);
  // The wall clock of a date at the very edge of JavaScript's range could still fall outside it, hence the day's distance.
  if (Number.isNaN(date.ms) || Math.abs(date.ms) >= LAST_DATE)
    return fail('InvalidArgument', 'The value is not a date/time.');
  return formatDate(date, pattern, fx.timeZone, lang);
}
// Whether the day comes before the month in a language's numeric date (fr-FR is 13/01/2024; en-US is 01/13/2024).
function dayFirstIn(tag) {
  const first = new Intl.DateTimeFormat(tag, { year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(0)
    .map((part) => part.type)
    .find((type) => type === 'day' || type === 'month');
  return first === 'day';
}
// Learn "DateValue", "DateTimeValue" and "TimeValue": a language argument sets the day and month order of slash-style text.
// An invalid tag is BadLanguageCode; a missing or empty one keeps the default order.
function textDate(kind) {
  return {
    min: 1,
    max: 2,
    fn(fx, value, language) {
      if (isBlank(value) || value === '') return null;
      if (language instanceof FxError) return language;
      if (isBlank(language) || language === '') return toDate(value, kind, fx);
      const tag = String(language);
      if (!isDateLanguage(tag)) return fail('BadLanguageCode', `Language code '${tag}' not supported.`);
      return toDate(value, kind, fx, dayFirstIn(tag));
    },
  };
}

// ---- Dates (Learn "DateAdd, DateDiff", "Day, Month, Year, Hour, Minute, Second, and Weekday", "WeekNum and ISOWeekNum") --

const partsOf = (fx, date) => new Date(wallOf(date, fx.timeZone));
const datePart = (get) => ({
  min: 1,
  max: 1,
  fn: (fx, value) => {
    if (isBlank(value)) return null;
    const date = toDate(value, 'any', fx);
    return date instanceof FxError ? date : get(partsOf(fx, date));
  },
});
const UNITS = { milliseconds: 1, seconds: 1000, minutes: 60_000, hours: 3_600_000, days: DAY };
/* NOSONAR: mixed return values are part of the contract */ function unitOf(value) {
  const unit = String(value ?? 'Days').toLowerCase();
  if (Object.hasOwn(UNITS, unit) || ['months', 'quarters', 'years'].includes(unit)) return unit;
  return fail('InvalidArgument', `'${value}' is not a TimeUnit.`);
}
function addMonths(wall, months) {
  const d = new Date(wall);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}
// Excel WEEKDAY return types, which StartOfWeek mirrors: 1 Sunday=1, 2 Monday=1, 3 Monday=0, 11..17 Monday..Sunday=1.
function weekday(day, type) {
  if (type === 1) return day + 1;
  if (type === 2) return ((day + 6) % 7) + 1;
  if (type === 3) return (day + 6) % 7;
  if (type >= 11 && type <= 17) return ((day - (type - 10) + 7) % 7) + 1;
  return null;
}
function isoWeek(d) {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
  return Math.ceil(((date.getTime() - yearStart) / DAY + 1) / 7);
}

// ---- Regular expressions (Learn "IsMatch, Match, and MatchAll")

// The JavaScript engine runs the pattern (with the u flag); Learn's Power Fx dialect blocks some constructs at
// authoring time, which are not refused here.
function regexOf(fx, pattern, options, fallback) {
  const opts = String(options ?? fallback);
  let source = String(pattern);
  if (opts.includes('x'))
    source = source
      .replaceAll(String.raw`\#`, '\u0000')
      .replace(/#[^\n]*/g, '')
      .replace(/\s+/g, '')
      .replaceAll('\u0000', String.raw`\#`);
  const begins = opts.includes('^c'),
    ends = opts.includes('c$');
  source = `${begins ? '^' : ''}(?:${source})${ends ? '$' : ''}`;
  const flags = `u${opts.includes('i') ? 'i' : ''}${opts.includes('m') ? 'm' : ''}${opts.includes('s') ? 's' : ''}`;
  try {
    return { re: new RegExp(source, flags), numbered: opts.includes('N') };
  } catch (error) {
    return { error: fail('BadRegex', `Invalid regular expression: ${error.message}`) };
  }
}
// Hang guard, not a performance budget: every pattern runs in a VM context under a wall-clock limit, and a run that
// exceeds it ends as BadRegex. Backtracking can be polynomial without any quantified group, so no pattern is exempt.
const regexGuardTally = { contexts: 0, runs: 0 };
let regexGuard = null;
// The VM context and compiled script are created on the first run and reused by every later run.
function regexGuardParts() {
  if (regexGuard === null) {
    regexGuardTally.contexts += 1;
    regexGuard = { context: createContext({}), script: new Script('run()') };
  }
  return regexGuard;
}
export function regexGuardCounts() {
  return { ...regexGuardTally };
}
// Returns the match result, or a BadRegex error value when the pattern exceeds the guard.
function runRegex(fx, fn) {
  const { context, script } = regexGuardParts();
  regexGuardTally.runs += 1;
  context.run = fn;
  try {
    return script.runInContext(context, { timeout: fx.host.regexGuardMs ?? 10_000 });
  } catch (error) {
    if (error?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
    return fail('BadRegex', 'Regular expression stopped: its backtracking does not finish.');
  } finally {
    delete context.run;
  }
}
const isMatchDefault = (fx) => (fx.host.app === 'canvas' ? '^c$' : 'c');
function matchRecord(match, numbered) {
  const record = {
    ...Object.fromEntries(Object.entries(match.groups ?? {}).map(([key, value]) => [key, value ?? null])),
  };
  record.FullMatch = match[0];
  record.StartMatch = match.index + 1;
  if (numbered) record.SubMatches = singleColumn(match.slice(1).map((value) => value ?? null));
  return record;
}

function choicesFromSource(fx, args, column) {
  const source = fx.ev(column.obj);
  if (source instanceof FxError) return source;
  if (
    !(source instanceof FxDataSource) ||
    source.name !== column.obj.name ||
    source.adapter[Symbol.for('paqvilo.power-fx.dataverse-choices')] !== true ||
    typeof source.adapter.choices !== 'function'
  ) {
    fx.warn({
      code: 'POWER_FX_CHOICES_UNAVAILABLE',
      operation: 'Choices',
      message: 'The data source does not provide choice metadata.',
    });
    return fail('NotSupported', 'Choices metadata is unavailable for this data source.');
  }
  const filter = args[1] ? toText(fx.ev(args[1]), fx) : '';
  if (filter instanceof FxError) return filter;
  const info = source.adapter.choices(column.name);
  if (!info) {
    fx.warn({
      code: 'POWER_FX_CHOICES_UNAVAILABLE',
      operation: 'Choices',
      message: 'The column choice or lookup metadata is unavailable.',
    });
    return fail('NotSupported', 'Choices metadata is unavailable for this column.');
  }
  if (info.kind === 'choice') {
    fx.warn({
      code: 'POWER_FX_CHOICE_APPROXIMATION',
      operation: 'Choices',
      message:
        'Choice values are represented as label and numeric Id records; native opaque choice types are not modeled.',
    });
    const prefix = filter.toLocaleLowerCase(fx.language);
    return info.values.filter((row) => row.Value.toLocaleLowerCase(fx.language).startsWith(prefix));
  }
  if (info.kind !== 'lookup' || !(info.source instanceof FxDataSource))
    return fail('NotSupported', 'Choices lookup metadata is invalid.');
  const rows = rowsOf(fx, info.source, 'Choices');
  if (rows instanceof FxError) return rows;
  const prefix = filter.toLocaleLowerCase(fx.language);
  return prefix
    ? rows.filter((row) => {
        const value = member(fx, row, info.nameColumn);
        return typeof value === 'string' && value.toLocaleLowerCase(fx.language).startsWith(prefix);
      })
    : rows;
}

// Sorting an ordered table again puts the new columns first, as it does for a collection; rows equal in them keep the
// earlier order. A column is ordered once, by its first mention.
function orderedFirst(source, orderby) {
  const seen = new Set();
  return [...orderby, ...source.query.orderby].filter((entry) => {
    const [column] = entry.split(' ');
    if (seen.has(column)) return false;
    seen.add(column);
    return true;
  });
}

function sortColumnKeys(fx, args) {
  const isOrder = (node) => (node.t === 'lit' ? /^(ascending|descending)$/i.test(String(node.v)) : node.t !== 'id');
  const keys = [];
  for (let i = 1; i < args.length; i++) {
    const name = columnName(fx, args[i]);
    if (name instanceof FxError) return { error: name };
    let order = 'Ascending';
    if (i + 1 < args.length && isOrder(args[i + 1])) {
      const orderValue = fx.ev(args[++i]);
      if (orderValue instanceof FxError) return { error: orderValue };
      order = Array.isArray(orderValue) ? orderValue : toText(orderValue, fx);
    }
    keys.push({ name, order });
  }
  return { keys };
}

// The position of the row a record stands for: among equal rows, the very row the record was taken from.
function rowIndex(rows, record) {
  const first = rows.findIndex((row) => sameRow(row, record));
  const id = first < 0 ? undefined : rowId(record);
  if (id === undefined || rowId(rows[first]) === id) return first;
  const own = rows.findIndex((row) => rowId(row) === id && sameRow(row, record));
  return own < 0 ? first : own;
}

function removeRecords(target, records, all) {
  if (target.value instanceof FxDataSource) {
    for (const record of records) {
      const removed = guarded(() => target.value.adapter.remove(record));
      if (removed instanceof FxError) return removed;
    }
    return null;
  }
  const before = target.rows();
  let rows = before;
  for (const record of records) {
    const index = rowIndex(rows, record);
    if (index < 0) {
      if (rows !== before) target.write(rows);
      return fail('NotFound', 'The record to remove was not found.');
    }
    rows = all ? rows.filter((row) => !sameRow(row, record)) : rows.toSpliced(index, 1);
  }
  if (rows !== before) target.write(rows);
  return null;
}

// The change record of the first condition that holds for a row; undefined when none does.
function rowChange(fx, args, row, table) {
  for (let i = 1; i < args.length; i += 2) {
    const condition = inRow(fx, row, table, () => toBoolean(fx.ev(args[i])));
    if (condition instanceof FxError) return condition;
    if (!condition) continue;
    const change = inRow(fx, row, table, () => fx.ev(args[i + 1]));
    if (change instanceof FxError) return change;
    if (!isRecord(change)) return fail('InvalidArgument', 'UpdateIf needs a change record.');
    return change;
  }
  return undefined;
}

// A table argument that is still a query as its rows (read under the data row limit); every other value as it is.
const tableRows = (fx, value, operation) => (value instanceof FxDataSource ? rowsOf(fx, value, operation) : value);

function patchDataSource(source, pairs) {
  return pairs.map(([row, change]) => {
    const key = isRecord(row) ? source.adapter.key(row) : null;
    return guarded(() =>
      key ? source.adapter.update(row, change) : source.adapter.create(merged([row ?? {}, change])),
    );
  });
}

function patchCollection(fx, args, pairs) {
  const target = collectionTarget(fx, args[0], false);
  if (target.error) return fail('InvalidArgument', 'Patch needs a data source, collection or record.');
  const rows = [...target.rows()];
  const patched = pairs.map(([row, change]) => {
    // The record Defaults answers, or one without columns, describes no row: it is always added.
    const adds = isTemplate(row) || (isRecord(row) && !Object.keys(row).length);
    const index = adds ? -1 : rowIndex(rows, row);
    if (index < 0) {
      const added = identifyRow(merged([row ?? {}, change]));
      rows.push(added);
      return added;
    }
    rows[index] = carryRow(rows[index], merged([rows[index], change]));
    return rows[index];
  });
  target.write(rows);
  return patched;
}

function collectIntoDataSource(target, records, values) {
  const created = [];
  for (const record of records) {
    const row = guarded(() => target.adapter.create(record));
    if (row instanceof FxError) return row;
    created.push(row);
  }
  return values.length === 1 && isRecord(values[0]) ? created[0] : created;
}

// ---- JSON (Learn "JSON function", "ParseJSON function")

const JSON_NOT_HANDLED = Symbol('json value not handled');
function jsonWrappedValue(fx, value, flatten) {
  if (value instanceof FxError) throw value;
  if (value instanceof FxDate) return value.kind === 'datetime' ? new Date(value.ms).toISOString() : isoOf(value);
  if (value instanceof FxGuid) return value.value;
  if (value instanceof FxUntyped) return value.raw;
  if (value instanceof FxFloat) return value.value;
  if (isExactNumeric(value)) return JSON.rawJSON(toText(value));
  if (value instanceof FxRecordRef) return jsonOf(fx, value.record, flatten);
  if (value instanceof FxDataSource) return jsonOf(fx, readAll(fx, value, 'JSON'), flatten);
  return JSON_NOT_HANDLED;
}

function jsonOf(fx, value, flatten) {
  if (isBlank(value)) return null;
  const wrapped = jsonWrappedValue(fx, value, flatten);
  if (wrapped !== JSON_NOT_HANDLED) return wrapped;
  if (Array.isArray(value)) {
    const single = flatten && value.every((row) => isRecord(row) && Object.keys(row).length === 1 && 'Value' in row);
    return value.map((row) => (single ? jsonOf(fx, row.Value, flatten) : jsonOf(fx, row, flatten)));
  }
  if (isRecord(value))
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonOf(fx, item, flatten)]));
  if (typeof value === 'number' && !Number.isFinite(value))
    throw fail('InvalidArgument', 'JSON cannot serialize a non-finite number.');
  return value;
}

// ---- Delegation (Learn "Connect to Microsoft Dataverse": Power Apps delegable functions and operations for Dataverse)

const ODATA_OP = { '=': 'eq', '<>': 'ne', '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge' };
const SWAPPED = { '=': '=', '<>': '<>', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
const ORDERED = new Set(['number', 'text', 'datetime', 'date']); // <, <=, >, >= (not Choice, not Guid)

// True when node reads the row being filtered (ThisRecord, the As name or a bare column name).
function readsRow(node, source, asName) {
  if (!node || typeof node !== 'object') return false;
  if (node.t === 'id' && !node.global)
    return node.name === 'ThisRecord' || node.name === asName || source.adapter.column(node.name) !== null;
  if (node.t === 'disamb') return true;
  return Object.values(node).some((value) =>
    Array.isArray(value)
      ? value.some((item) => readsRow(Array.isArray(item) ? item[1] : (item?.node ?? item), source, asName))
      : readsRow(value, source, asName),
  );
}
// The column a node names directly: `Col`, `ThisRecord.Col` or `<AsName>.Col`.
function columnRef(node, source, asName) {
  if (node.t === 'id' && !node.global && node.name !== 'ThisRecord' && node.name !== asName)
    return source.adapter.column(node.name);
  if (node.t === 'dot' && node.obj.t === 'id' && (node.obj.name === 'ThisRecord' || node.obj.name === asName))
    return source.adapter.column(node.name);
  return null;
}
function textExprWhole(fx, node, source, asName, index) {
  const value = node.args[index] ? constantOf(fx, node.args[index], source, asName) : undefined;
  const number = value === undefined ? Number.NaN : toNumber(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}
const quotedODataText = (value) => `'${value.replaceAll("'", "''")}'`;
const withOData = (inner, odata) => ({ ...inner, odata });
function textExprRight(fx, node, source, asName, inner) {
  const count = textExprWhole(fx, node, source, asName, 1);
  return count === null ? null : withOData(inner, `right(${inner.odata},${count})`);
}
function textExprLeft(fx, node, source, asName, inner) {
  const count = textExprWhole(fx, node, source, asName, 1);
  return count === null ? null : withOData(inner, `substring(${inner.odata},0,${count})`);
}
function textExprSubstitute(fx, node, source, asName, inner) {
  if (node.args.length !== 3) return null; // an instance argument stays in memory
  const [from, to] = [1, 2]
    .map((index) => constantOf(fx, node.args[index], source, asName))
    .map((value) => (value === undefined ? null : toText(value, fx)));
  return typeof from === 'string' && typeof to === 'string'
    ? withOData(inner, `replace(${inner.odata},${quotedODataText(from)},${quotedODataText(to)})`)
    : null;
}
function textExprMid(fx, node, source, asName, inner) {
  const start = textExprWhole(fx, node, source, asName, 1),
    count = node.args.length > 2 ? textExprWhole(fx, node, source, asName, 2) : undefined;
  if (!start || count === null) return null;
  const countArgument = count === undefined ? '' : `,${count}`;
  return withOData(inner, `substring(${inner.odata},${start - 1}${countArgument})`);
}
function textExprReplace(fx, node, source, asName, inner) {
  const start = textExprWhole(fx, node, source, asName, 1),
    count = textExprWhole(fx, node, source, asName, 2),
    value = node.args[3] ? constantOf(fx, node.args[3], source, asName) : undefined;
  const text = value === undefined ? null : toText(value, fx);
  if (!start || count === null || typeof text !== 'string') return null;
  return withOData(
    inner,
    `concat(concat(substring(${inner.odata},0,${start - 1}),${quotedODataText(text)}),substring(${inner.odata},${start - 1 + count}))`,
  );
}
function textExprCall(fx, node, source, asName, inner) {
  switch (node.name) {
    case 'Upper':
      return node.args.length === 1 ? withOData(inner, `toupper(${inner.odata})`) : null;
    case 'Lower':
      return node.args.length === 1 ? withOData(inner, `tolower(${inner.odata})`) : null;
    case 'Right':
      return textExprRight(fx, node, source, asName, inner);
    case 'Substitute':
      return textExprSubstitute(fx, node, source, asName, inner);
    case 'Left':
      return textExprLeft(fx, node, source, asName, inner);
    case 'Mid':
      return textExprMid(fx, node, source, asName, inner);
    case 'Replace':
      return textExprReplace(fx, node, source, asName, inner);
    default:
      return null;
  }
}
// Learn (Dataverse delegation, note 3): DateTime is delegable except for the Now() and Today() functions.
const VOLATILE = new Set(['Now', 'Today', 'UTCNow', 'UTCToday', 'IsToday', 'IsUTCToday']);
const callsVolatile = (node) =>
  Boolean(node && typeof node === 'object') &&
  ((node.t === 'call' && VOLATILE.has(node.name)) ||
    Object.values(node).some((value) =>
      Array.isArray(value)
        ? value.some((item) => callsVolatile(Array.isArray(item) ? item[1] : (item?.node ?? item)))
        : callsVolatile(value),
    ));
// A row-independent operand evaluated in the outer scope; undefined when it cannot serve as a literal.
function constantOf(fx, node, source, asName) {
  if (readsRow(node, source, asName) || callsVolatile(node)) return undefined;
  const value = fx.ev(node);
  return value instanceof FxError ? undefined : value;
}
// A text column or a delegable text function of one (Learn Dataverse delegation, note 2: Left, Mid, Right, Upper, Lower,
// Replace and Substitute are supported; Trim, TrimEnds and Len are not). The store answers them in its extended OData
// dialect (toupper, tolower, substring, concat, right, replace).
function textExpr(fx, node, source, asName) {
  const column = columnRef(node, source, asName);
  if (column || node.t !== 'call' || !node.args.length) return column;
  const inner = textExpr(fx, node.args[0], source, asName);
  if (inner?.type !== 'text') return null;
  return textExprCall(fx, node, source, asName, inner);
}
// One predicate as an OData $filter clause: a string, true or false for a constant predicate, null when not delegable.
// An operand that reads no column is evaluated once and folded (`IsBlank(Box.Text) || StartsWith(Name, Box.Text)`); one that
// calls Now() or Today() is not delegable.
const delegateOperand = (fx, source, node, asName) =>
  !readsRow(node, source, asName) && callsVolatile(node) ? null : delegate(fx, source, node, asName);
function delegateLogical(fx, source, node, asName) {
  const decisive = node.op === '||'; // the constant that decides the result on its own
  const l = delegateOperand(fx, source, node.l, asName);
  if (l === null || l === decisive) return l;
  const r = delegateOperand(fx, source, node.r, asName);
  if (r === null || r === decisive) return r;
  if (typeof l === 'boolean') return r;
  if (typeof r === 'boolean') return l;
  return `(${l} ${node.op === '&&' ? 'and' : 'or'} ${r})`;
}
function delegateNegation(fx, source, node, asName) {
  const inner = delegateOperand(fx, source, node.e ?? node.args[0], asName);
  if (typeof inner === 'boolean') return !inner;
  return inner === null ? null : `not (${inner})`;
}
function delegateComparison(fx, source, node, asName) {
  let column = textExpr(fx, node.l, source, asName),
    other = node.r,
    op = node.op;
  if (!column) {
    column = textExpr(fx, node.r, source, asName);
    other = node.l;
    op = SWAPPED[node.op];
  }
  if (!column || (!['=', '<>'].includes(op) && !ORDERED.has(column.type))) return null;
  const value = constantOf(fx, other, source, asName);
  if (value === undefined) return null;
  const literal = source.adapter.literal(column, value);
  return literal === null ? null : `${column.odata} ${ODATA_OP[op]} ${literal}`;
}
function delegateCall(fx, source, node, asName) {
  if (node.name === 'IsBlank' && node.args.length === 1) {
    const column = columnRef(node.args[0], source, asName);
    return column && column.type !== 'choice' ? `${column.odata} eq null` : null;
  }
  if (node.name === 'StartsWith' && node.args.length === 2) {
    const column = columnRef(node.args[0], source, asName);
    const value = column?.type === 'text' ? constantOf(fx, node.args[1], source, asName) : undefined;
    return value === undefined
      ? null
      : `startswith(${column.odata},${source.adapter.literal(column, toText(value, fx))})`;
  }
  return null;
}
function delegateMembership(fx, source, node, asName) {
  const column = columnRef(node.r, source, asName);
  if (column?.type === 'text') {
    // substring: "x" in Col
    const value = constantOf(fx, node.l, source, asName);
    return value === undefined
      ? null
      : `contains(${column.odata},${source.adapter.literal(column, toText(value, fx))})`;
  }
  const member = columnRef(node.l, source, asName); // membership: Col in [a, b]
  const list = member ? constantOf(fx, node.r, source, asName) : undefined;
  if (!Array.isArray(list) || !list.length) return null;
  const literals = list.map((row) => source.adapter.literal(member, isRecord(row) ? Object.values(row)[0] : row));
  if (literals.includes(null)) return null;
  const comparisons = literals.map((literal) => `${member.odata} eq ${literal}`).join(' or ');
  return `(${comparisons})`;
}

/* NOSONAR: mixed return values are part of the contract */ function delegate(fx, source, node, asName) {
  if (!readsRow(node, source, asName)) {
    const value = fx.ev(node);
    if (value instanceof FxError) return null;
    const b = toBoolean(value);
    return b instanceof FxError ? null : b;
  }
  if (node.t === 'bin' && (node.op === '&&' || node.op === '||')) return delegateLogical(fx, source, node, asName);
  if ((node.t === 'unary' && node.op === '!') || (node.t === 'call' && node.name === 'Not' && node.args.length === 1))
    return delegateNegation(fx, source, node, asName);
  if (node.t === 'bin' && ODATA_OP[node.op]) return delegateComparison(fx, source, node, asName);
  if (node.t === 'call') return delegateCall(fx, source, node, asName);
  if (node.t === 'bin' && node.op === 'in') return delegateMembership(fx, source, node, asName);
  return null;
}
// Filter over a data source: delegated when every predicate translates, else read up to the row limit and filtered here.
function filterSource(fx, source, preds, asName, _name) {
  const clauses = preds.map((pred) => delegate(fx, source, pred, asName));
  if (clauses.every((clause) => clause !== null)) {
    if (clauses.includes(false)) return [];
    const filters = clauses.filter((clause) => typeof clause === 'string');
    const extended =
      source.query.extended ||
      filters.some((clause) => /(toupper|tolower|substring|concat|right|replace)\(/.test(clause));
    return source.with({ filters: [...source.query.filters, ...filters], extended });
  }
  return null;
}
// The column a Sort/aggregate formula names, for delegation; null when it is an expression.
const plainColumn = (node, source, asName) => (source instanceof FxDataSource ? columnRef(node, source, asName) : null);

// The rows every predicate keeps, an error value in the place of a row whose predicate failed; it stops at `limit` results.
function filterRows(fx, table, rows, preds, limit = Infinity) {
  const out = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    const kept = keptRow(fx, table, row, preds);
    if (kept !== null) out.push(kept);
  }
  return out;
}
// The row when every predicate is true, null when one is false, or the error of one (Learn: an error record in its place).
function keptRow(fx, table, row, preds) {
  for (const pred of preds) {
    const value = inRow(fx, row, table, () => toBoolean(fx.ev(pred)));
    if (value instanceof FxError) return value;
    if (!value) return null;
  }
  return row;
}

// ---- Aggregates (Learn "Average, Max, Min, StdevP, Sum, and VarP")

function aggregate(name, reduce) {
  return {
    min: 1,
    lazy: true,
    fn(fx, args) {
      let values;
      const first = tableArg(fx, args[0]);
      if (first.value instanceof FxError) return first.value;
      const isTableForm = args.length === 2 && (Array.isArray(first.value) || first.value instanceof FxDataSource);
      if (isTableForm) {
        const column = plainColumn(args[1], first.value, first.name);
        // Learn: Sum, Min, Max, Avg delegate for Number columns; the delegated read has no row limit.
        const rows =
          column?.type === 'number'
            ? first.value.adapter.read({ ...first.value.query, top: first.value.query.top })
            : rowsOf(fx, first.value, name);
        if (rows instanceof FxError) return rows;
        values = rows.map((row) => inRow(fx, row, first, () => fx.ev(args[1])));
      } else values = [first.value, ...args.slice(1).map((arg) => fx.ev(arg))];
      const error = firstError(...values);
      if (error) return error;
      return reduce(
        fx,
        values.filter((value) => !isBlank(value)),
      );
    },
  };
}
// Sum of numeric values: exact decimals, or a float when any value is a float (under the formula-column rule, when the
// first value is a float).
function total(values, fx) {
  const list = values.map(toDecimal);
  const error = firstError(...list);
  if (error) return error;
  const float = formulaColumnTyping(fx)
    ? values[0] instanceof FxFloat
    : values.some((value) => value instanceof FxFloat);
  if (float) return new FxFloat(list.reduce((a, b) => a + toNumber(b), 0));
  return list.reduce((sum, value) => decimalArithmetic('+', sum, value), 0);
}
// The language number text is read in: the LanguageTag argument, else the user's language (Language()).
const numberLanguage = (fx, language) => (typeof language === 'string' && language ? language : fx.language);
// Value / Decimal: text parses to an exact decimal; a float becomes its decimal digits.
function asDecimal(value, language) {
  if (typeof value === 'string') return parseNumber(value, language);
  if (value instanceof FxFloat) return value.value;
  return isExactNumeric(value) ? value : toNumber(value);
}

// ---- Data writes (Learn "Patch", "Collect, Clear, and ClearCollect", "Remove and RemoveIf", "Set", "UpdateContext")

// The target of Collect, ClearCollect, Clear, Remove: a data source, a collection (an array in host.variables) or, for a
// name nothing holds yet, a new collection when the host keeps variables. `write(rows)` puts a new array in the
// collection's place: another variable, a record field or a gallery that holds the earlier rows keeps them. `rows()`
// reads the collection as it is now, after the other arguments ran.
function collectionTarget(fx, node, create) {
  const refused = (message) => ({ error: fail('InvalidArgument', message) });
  let value;
  try {
    value = fx.ev(node);
  } catch (error) {
    if (node.t !== 'id' || error.code !== 'PowerFxNameUnknown' || !create || !fx.host.variables) throw error;
    setField(fx.host.variables, node.name, []);
    value = fx.host.variables[node.name];
  }
  if (value instanceof FxDataSource) return node.t === 'id' ? { value, name: node.name } : { value };
  if (!Array.isArray(value))
    return node.t === 'id'
      ? refused(`'${node.name}' is not a table or collection.`)
      : refused('The first argument must be a table or collection.');
  const owner = collectionOwner(fx, node);
  if (owner && !owner.writable) return refused('The first argument must be a data source or a collection.');
  if (owner)
    return {
      value,
      name: node.t === 'id' ? node.name : undefined,
      rows: () => owner.record[owner.name],
      write: (rows) => setField(owner.record, owner.name, rows),
    };
  // An expression that answers a collection (a condition that picks one) has no name to assign.
  const write = (rows) => {
    value.length = 0;
    for (const row of rows) value.push(row);
  };
  return { value, rows: () => value, write };
}
// Where the rows of `Name` or `Record.Column` are kept; null for any other expression.
function collectionOwner(fx, node) {
  let owner = null;
  if (node.t === 'id') owner = nameOwner(fx, node);
  else if (node.t === 'dot') {
    const base = fx.ev(node.obj);
    const record = base instanceof FxRecordRef ? base.record : base;
    if (isRecord(record)) owner = { record, name: fieldName(record, node.name) };
  }
  if (!owner) return null;
  const property = Object.getOwnPropertyDescriptor(owner.record, owner.name);
  return { ...owner, writable: !property || property.writable === true || Boolean(property.set) };
}
const recordsOf = (values) =>
  values
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .map((value) => (isRecord(value) ? value : { Value: value }));
const merged = (records) =>
  records.reduce((out, record) => {
    const next = copyRecord(out);
    for (const [key, value] of Object.entries(record ?? {})) next[fieldName(out, key)] = value;
    return next;
  }, {});
const sameRow = (a, b) => a === b || equals(a, b);
function guarded(fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof FxError) return error;
    // A data source refusal (403, 404, 400...) becomes an error value with the kind the adapter names.
    if (error?.status) {
      const record = {
        Kind: ErrorKind[error.powerFxKind] ?? (error.status === 404 ? ErrorKind.NotFound : ErrorKind.Sync),
        Message: error.message,
        Details: { HttpStatusCode: error.status },
      };
      Object.defineProperty(record, CAUSE, { value: error });
      return new FxError([record]);
    }
    if (error?.name === 'DataCloneError')
      return fail('InvalidArgument', 'A column of the record holds a value the data source cannot store.');
    throw error;
  }
}

// ---- The table

export const FUNCTIONS = {
  // Logical (Learn "And, Or, and Not", "If and Switch", "IfError")
  And: {
    min: 1,
    lazy: true,
    /* NOSONAR: mixed return values are part of the contract */ fn: (fx, args) => {
      for (const arg of args) {
        const b = toBoolean(fx.ev(arg));
        if (b instanceof FxError || !b) return b;
      }
      return true;
    },
  },
  Or: {
    min: 1,
    lazy: true,
    /* NOSONAR: mixed return values are part of the contract */ fn: (fx, args) => {
      for (const arg of args) {
        const b = toBoolean(fx.ev(arg));
        if (b instanceof FxError || b) return b;
      }
      return false;
    },
  },
  Not: {
    min: 1,
    max: 1,
    fn: (fx, value) => {
      const b = toBoolean(value);
      return b instanceof FxError ? b : !b;
    },
  },
  If: {
    min: 2,
    lazy: true,
    fn(fx, args) {
      let i = 0;
      for (; i + 1 < args.length; i += 2) {
        const b = toBoolean(fx.ev(args[i]));
        if (b instanceof FxError) return b;
        if (b) return fx.ev(args[i + 1]);
      }
      return i < args.length ? fx.ev(args[i]) : null;
    },
  },
  Switch: {
    min: 3,
    lazy: true,
    fn(fx, args) {
      const value = fx.ev(args[0]);
      if (value instanceof FxError) return value;
      let i = 1;
      for (; i + 1 < args.length; i += 2) {
        const candidate = fx.ev(args[i]);
        if (candidate instanceof FxError) return candidate;
        if (equals(value, candidate, fx)) return fx.ev(args[i + 1]);
      }
      return i < args.length ? fx.ev(args[i]) : null;
    },
  },
  IfError: {
    min: 2,
    lazy: true,
    fn(fx, args) {
      let last = null,
        i = 0;
      for (; i + 1 < args.length; i += 2) {
        last = fx.ev(args[i]);
        if (last instanceof FxError) {
          const all = last.errors.map((error) => ({
            Kind: error.Kind,
            Message: error.Message ?? null,
            Source: error.Source ?? null,
            Observed: error.Observed ?? null,
            Details: error.Details ?? null,
          }));
          const replacement = fx.inScope({ vars: { FirstError: all[0], AllErrors: all } }, () => fx.ev(args[i + 1]));
          return coerceIfErrorReplacement(fx, replacement, knownResultType(args[i]));
        }
      }
      return i < args.length ? fx.ev(args[i]) : last;
    },
  },
  IsError: { min: 1, max: 1, errors: true, fn: (fx, value) => value instanceof FxError },
  IsBlankOrError: {
    min: 1,
    max: 1,
    errors: true,
    fn: (fx, value) => value instanceof FxError || isBlank(value) || value === '',
  },
  Error: {
    min: 1,
    max: 1,
    errors: true,
    fn(fx, value) {
      const failed = operandError(value);
      if (failed) return failed;
      if (isBlank(value) || (Array.isArray(value) && !value.length)) return null;
      // Error("text") is a Custom error with that message (recorded 2026-12-24, two runs).
      if (typeof value === 'string') return fxError(ErrorKind.Custom, value);
      const records = Array.isArray(value) ? value : [value];
      const error = new FxError(
        records.map((record) => ({
          ...record,
          Kind: record.Kind ?? ErrorKind.Custom,
          Message: record.Message ?? null,
        })),
      );
      return located(error); // an error written as a record names no place (recorded 2026-12-24, two runs)
    },
  },
  Blank: { min: 0, max: 0, fn: () => null },
  IsBlank: {
    min: 1,
    max: 1,
    fn: (fx, value) =>
      Array.isArray(value)
        ? false
        : isBlank(value) || value === '' || (value instanceof FxUntyped && value.raw === null),
  },
  IsEmpty: {
    min: 1,
    max: 1,
    fn: (fx, value) =>
      value instanceof FxDataSource
        ? value.adapter.read({ ...value.query, top: 1 }).length === 0
        : rowsOf(fx, value, 'IsEmpty').length === 0,
  },
  Coalesce: {
    min: 1,
    lazy: true,
    fn(fx, args) {
      for (const arg of args) {
        const value = fx.ev(arg);
        if (!isBlank(value) && value !== '') return value;
      }
      return null;
    },
  },

  // Numbers (Learn "Abs, Exp, Ln, Power, Sqrt", "Mod", "Round...", "Value, Decimal, Float")
  Abs: numeric(Math.abs),
  // Learn (formula column data types): Float, Sqrt, Ln, Power, Exp and ^ return a float.
  Exp: numeric((x) => new FxFloat(Math.exp(x))),
  Ln: numeric((x) => (x <= 0 ? fail('Numeric', 'Ln needs a positive number.') : new FxFloat(Math.log(x)))),
  Sqrt: numeric((x) =>
    x < 0 ? fail('Numeric', "The function 'Sqrt' returned a non-finite number.") : new FxFloat(Math.sqrt(x)),
  ),
  Power: {
    min: 2,
    max: 2,
    fn: (fx, a, b) => {
      const x = toNumber(a),
        y = toNumber(b);
      if (firstError(x, y)) return firstError(x, y);
      const result = Math.pow(x, y);
      return Number.isFinite(result)
        ? new FxFloat(result)
        : fail('Numeric', 'Invalid operation: the result is not a number.');
    },
  },
  Int: numeric(Math.floor),
  Trunc: rounding('down'),
  Round: rounding('round'),
  RoundUp: rounding('up'),
  RoundDown: rounding('down'),
  Mod: {
    min: 2,
    max: 2,
    /* NOSONAR: mixed return values are part of the contract */ fn: (fx, a, b) => {
      const x = toDecimal(a),
        d = toDecimal(b);
      if (firstError(x, d)) return firstError(x, d);
      if (toNumber(d) === 0) return fail('Div0', 'Invalid operation: division by zero.');
      if (formulaColumnTyping(fx) ? a instanceof FxFloat : a instanceof FxFloat || b instanceof FxFloat)
        return new FxFloat(toNumber(x) - toNumber(d) * Math.floor(toNumber(x) / toNumber(d)));
      // Exact remainder that takes the divisor's sign (Learn example Mod(-3, 2) = 1).
      const pair = numericPair(x, d),
        scale = Math.max(decimalParts(x).scale, decimalParts(d).scale);
      let rest = /** @type {bigint} */ (pair.x % pair.y);
      if (rest !== 0n && rest < 0n !== pair.y < 0n) rest += pair.y;
      return exactNumeric(decimalText({ coefficient: rest, scale }), 'Decimal');
    },
  },
  // Learn "Decimal, Float, and Value functions": text is read in the LanguageTag argument's language, else the user's.
  Value: {
    min: 1,
    max: 2,
    fn: (fx, value, language) =>
      isBlank(value) || value === '' ? null : asDecimal(value, numberLanguage(fx, language)),
  },
  Decimal: {
    min: 1,
    max: 2,
    fn(fx, value, language) {
      if (isBlank(value) || value === '') return null;
      const result = asDecimal(value, numberLanguage(fx, language));
      // Learn "Work with formula columns" (currency fields): "The Decimal function makes sure the output is within the
      // accepted range. If the currency or exchange rate column value exceeds the accepted range, then the formula returns
      // null." The accepted range is the decimal formula column range of the same article (-100000000000 to
      // 100000000000); the error makes the whole formula read null.
      if (formulaColumnTyping(fx) && isNumeric(result) && Math.abs(toNumber(result)) > FORMULA_COLUMN_DECIMAL_LIMIT)
        return fail(
          'Numeric',
          `The value is outside the formula column decimal range (±${FORMULA_COLUMN_DECIMAL_LIMIT}).`,
        );
      return result;
    },
  },
  Float: {
    min: 1,
    max: 2,
    fn(fx, value, language) {
      if (isBlank(value) || value === '') return null;
      if (typeof value === 'string') {
        // Float keeps its own range: Float("1e100") is 1e100 where Decimal("1e100") overflows.
        const parsed = invariantNumberText(value, numberLanguage(fx, language));
        if (parsed instanceof FxError) return parsed;
        const x = Number(parsed.text) / (parsed.percent ? 100 : 1);
        return Number.isFinite(x) ? new FxFloat(x) : fail('Numeric', `The value '${value}' is out of range.`);
      }
      const x = toNumber(value);
      return x instanceof FxError ? x : new FxFloat(x);
    },
  },
  Boolean: { min: 1, max: 1, fn: (fx, value) => (isBlank(value) || value === '' ? null : toBoolean(value)) },
  Sum: aggregate('Sum', (fx, values) => total(values, fx)),
  /* NOSONAR: mixed return values are part of the contract */ Average: aggregate('Average', (fx, values) => {
    const sum = total(values, fx);
    if (sum instanceof FxError) return sum;
    if (!values.length) return fail('Div0', 'Average of no values: division by zero.');
    return sum instanceof FxFloat ? new FxFloat(sum.value / values.length) : decimalArithmetic('/', sum, values.length);
  }),
  Max: aggregate('Max', (fx, values) =>
    typedByFirst(
      fx,
      values[0],
      values.reduce((best, value) => (best === null || compare(value, best, fx) > 0 ? value : best), null),
    ),
  ),
  Min: aggregate('Min', (fx, values) =>
    typedByFirst(
      fx,
      values[0],
      values.reduce((best, value) => (best === null || compare(value, best, fx) < 0 ? value : best), null),
    ),
  ),
  Sequence: {
    min: 1,
    max: 3,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, records, start = 1, step = 1) {
      const count = toNumber(records),
        from = toNumber(start),
        by = toNumber(step);
      if (firstError(count, from, by)) return firstError(count, from, by);
      // Learn "Sequence": at most 50,000 records.
      if (count < 0 || count > 50000) return fail('InvalidArgument', 'Sequence needs between 0 and 50,000 records.');
      return Array.from({ length: Math.trunc(count) }, (_, i) =>
        placeRow({ Value: round15(from + i * by) }, `row ${i}`),
      );
    },
  },

  // Text (Learn "Text", "Concat and Concatenate", "Left, Mid, Right", "Len", "Lower, Upper, Proper", "Trim", "Replace and
  // Substitute", "Find", "Split", "Char", "EndsWith and StartsWith")
  Text: {
    min: 1,
    max: 3,
    fn(fx, value, format, language) {
      if (isBlank(value)) return '';
      if (format === undefined || isBlank(format)) return toText(value, fx);
      const pattern = toText(format, fx);
      if (pattern instanceof FxError) return pattern;
      if (value instanceof FxDate) {
        const date = value;
        if (pattern === 'UTC')
          return new Date(
            date.kind === 'datetime' ? date.ms : fromWall('datetime', date.ms, fx.timeZone).ms,
          ).toISOString();
        return formatDateText(fx, date, pattern, language);
      }
      if (typeof value === 'string') return value;
      const x = isExactNumeric(value) || value instanceof FxFloat ? value : toNumber(value);
      // Learn's example formats Unix milliseconds with date placeholders: Text(1448318857*1000, "mmm. dd, yyyy").
      if (!(x instanceof FxError) && isDateFormat(pattern))
        return formatDateText(fx, new FxDate('datetime', toNumber(x)), pattern, language);
      return x instanceof FxError ? x : formatNumber(x, pattern, numberLanguage(fx, language));
    },
  },
  Concatenate: {
    min: 1,
    fn(fx, ...values) {
      const length = values.find(Array.isArray)?.length;
      const piece = (value, i) => toText(Array.isArray(value) ? Object.values(value[i] ?? {})[0] : value, fx);
      if (length === undefined) {
        const texts = values.map((value) => piece(value));
        return firstError(...texts) ?? texts.join('');
      }
      // A single-column table argument makes a single-column table result (Learn "Concat and Concatenate").
      return singleColumn(Array.from({ length }, (_, i) => values.map((value) => piece(value, i)).join('')));
    },
  },
  Concat: {
    min: 2,
    max: 3,
    lazy: true,
    fn(fx, args) {
      const table = tableArg(fx, args[0]);
      const rows = rowsOf(fx, table.value, 'Concat');
      if (rows instanceof FxError) return rows;
      const separator = args[2] ? toText(fx.ev(args[2]), fx) : '';
      const texts = rows.map((row) =>
        toText(
          inRow(fx, row, table, () => fx.ev(args[1])),
          fx,
        ),
      );
      return firstError(separator, ...texts) ?? texts.join(separator);
    },
  },
  Len: textual((t) => t.length),
  Lower: textual((t) => t.toLowerCase()),
  Upper: textual((t) => t.toUpperCase()),
  Proper: textual((t) => t.toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (m, a, b) => a + b.toUpperCase())),
  Trim: textual((t) => stripTrailingCharacter(t.replace(/^ +/, ''), ' ').replace(/ {2,}/g, ' ')),
  TrimEnds: textual((text) => {
    // .NET whitespace includes NEL and excludes BOM. Scan boundaries once so a
    // long interior space run cannot trigger a quadratic end-anchored regex.
    const whitespace = /\p{White_Space}/u;
    let start = 0,
      end = text.length;
    while (start < end && whitespace.test(text[start])) start++;
    while (end > start && whitespace.test(text[end - 1])) end--;
    return text.slice(start, end);
  }),
  Left: {
    min: 2,
    max: 2,
    fn: (fx, value, count) => {
      const t = text(fx, value),
        c = integer(n(fx, count));
      return firstError(t, c) ?? (c < 0 ? fail('InvalidArgument', 'Left needs a non-negative count.') : t.slice(0, c));
    },
  },
  Right: {
    min: 2,
    max: 2,
    fn: (fx, value, count) => {
      const t = text(fx, value),
        c = integer(n(fx, count));
      const error = firstError(t, c);
      if (error != null) return error;
      if (c < 0) return fail('InvalidArgument', 'Right needs a non-negative count.');
      if (c === 0) return '';
      return t.slice(-c);
    },
  },
  Mid: {
    min: 2,
    max: 3,
    fn(fx, value, start, count) {
      const t = text(fx, value),
        s = integer(n(fx, start)),
        c = count === undefined ? Infinity : integer(n(fx, count));
      if (firstError(t, s, c)) return firstError(t, s, c);
      if (s < 1 || c < 0) return fail('InvalidArgument', 'Mid needs a start of 1 or more and a non-negative count.');
      return t.substr(s - 1, c === Infinity ? undefined : c);
    },
  },
  Replace: {
    min: 4,
    max: 4,
    fn(fx, value, start, count, replacement) {
      const t = text(fx, value),
        s = integer(n(fx, start)),
        c = integer(n(fx, count)),
        r = text(fx, replacement);
      if (firstError(t, s, c, r)) return firstError(t, s, c, r);
      if (s < 1 || c < 0)
        return fail('InvalidArgument', 'Replace needs a start of 1 or more and a non-negative count.');
      return t.slice(0, s - 1) + r + t.slice(s - 1 + c);
    },
  },
  Substitute: {
    min: 3,
    max: 4,
    fn(fx, value, oldText, newText, instance) {
      const t = text(fx, value),
        o = text(fx, oldText),
        r = text(fx, newText);
      if (firstError(t, o, r)) return firstError(t, o, r);
      if (!o) return t;
      if (instance === undefined || isBlank(instance)) return t.split(o).join(r);
      const which = integer(n(fx, instance));
      if (which instanceof FxError) return which;
      if (which < 1) return fail('InvalidArgument', 'Substitute needs an instance of 1 or more.');
      let at = -1;
      for (let i = 0; i < which; i++) {
        at = t.indexOf(o, at + 1);
        if (at < 0) return t;
      }
      return t.slice(0, at) + r + t.slice(at + o.length);
    },
  },
  Find: {
    min: 2,
    max: 3,
    fn(fx, findText, within, start = 1) {
      const f = text(fx, findText),
        w = text(fx, within),
        s = integer(n(fx, start));
      if (firstError(f, w, s)) return firstError(f, w, s);
      if (s < 1 || s > w.length + 1) return fail('InvalidArgument', 'Find needs a start within the text.');
      const at = w.indexOf(f, s - 1);
      return at < 0 ? null : at + 1;
    },
  },
  Split: {
    min: 2,
    max: 2,
    fn: (fx, value, separator) => {
      const t = text(fx, value),
        s = text(fx, separator);
      if (firstError(t, s)) return firstError(t, s);
      let parts;
      if (t === '') parts = [];
      else if (s === '') parts = [...t];
      else parts = t.split(s);
      return singleColumn(parts);
    },
  },
  Char: numeric((x) => String.fromCharCode(Math.trunc(x))), // NOSONAR: UTF-16 code unit semantics are required
  StartsWith: {
    min: 2,
    max: 2,
    fn: (fx, value, start) => {
      const t = text(fx, value),
        s = text(fx, start);
      return firstError(t, s) ?? t.toLowerCase().startsWith(s.toLowerCase());
    },
  },
  EndsWith: {
    min: 2,
    max: 2,
    fn: (fx, value, end) => {
      const t = text(fx, value),
        e = text(fx, end);
      return firstError(t, e) ?? t.toLowerCase().endsWith(e.toLowerCase());
    },
  },
  IsMatch: {
    min: 2,
    max: 3,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, value, pattern, options) {
      const { re, error } = regexOf(fx, pattern, options, isMatchDefault(fx));
      if (error) return error;
      const t = text(fx, value);
      return t instanceof FxError ? t : runRegex(fx, () => re.test(t));
    },
  },
  Match: {
    min: 2,
    max: 3,
    fn(fx, value, pattern, options) {
      const { re, error, numbered } = regexOf(fx, pattern, options, 'c');
      if (error) return error;
      const t = text(fx, value);
      if (t instanceof FxError) return t;
      return runRegex(fx, () => {
        const match = re.exec(t);
        return match ? matchRecord(match, numbered) : null;
      });
    },
  },
  MatchAll: {
    min: 2,
    max: 3,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, value, pattern, options) {
      const { re, error, numbered } = regexOf(fx, pattern, options, 'c');
      if (error) return error;
      const t = text(fx, value);
      if (t instanceof FxError) return t;
      const all = new RegExp(re.source, `${re.flags}g`);
      return runRegex(fx, () => [...t.matchAll(all)].map((match) => matchRecord(match, numbered)));
    },
  },
  GUID: {
    min: 0,
    max: 1,
    fn(fx, value) {
      if (value === undefined)
        return new FxGuid(typeof fx.host.guid === 'function' ? fx.host.guid() : crypto.randomUUID());
      const t = text(fx, value);
      if (t instanceof FxError) return t;
      const m = /^(?:([0-9a-f]{32})|(\{?)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(\}?))$/i.exec(t.trim());
      if (!m || Boolean(m[2]) !== Boolean(m[4])) return fail('InvalidArgument', `'${t}' is not a GUID.`);
      const hex = (m[1] ?? m[3]).replaceAll('-', '');
      return new FxGuid(
        `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
      );
    },
  },
  JSON: {
    min: 1,
    max: 2,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, value, format = '') {
      const options = toText(format, fx);
      if (options instanceof FxError) return options;
      try {
        return JSON.stringify(jsonOf(fx, value, options.includes('_')), null, options.includes('4') ? 4 : undefined);
      } catch (error) {
        if (error instanceof FxError) return error;
        throw error;
      }
    },
  },
  ParseJSON: {
    min: 1,
    max: 1,
    fn(fx, value) {
      if (isBlank(value)) return null;
      try {
        return new FxUntyped(JSON.parse(toText(value, fx)));
      } catch (error) {
        return fail('InvalidJSON', `The text is not valid JSON: ${error.message}`);
      }
    },
  },

  // Dates and times (Learn "Date, DateValue, DateTime, DateTimeValue, Time, TimeValue", "Now, Today, IsToday, UTCNow,
  // UTCToday, IsUTCToday", "DateAdd, DateDiff, TimeZoneOffset", "Day ... Weekday", "WeekNum and ISOWeekNum")
  Now: { min: 0, max: 0, fn: (fx) => new FxDate('datetime', fx.now()) },
  UTCNow: { min: 0, max: 0, fn: (fx) => new FxDate('datetime', fx.now(), true) },
  Today: {
    min: 0,
    max: 0,
    fn: (fx) => fromWall('date', wallOf(new FxDate('datetime', fx.now()), fx.timeZone), fx.timeZone),
  },
  UTCToday: { min: 0, max: 0, fn: (fx) => fromWall('date', fx.now()) },
  IsToday: {
    min: 1,
    max: 1,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, value) {
      if (isBlank(value)) return false;
      const date = toDate(value, 'any', fx);
      if (date instanceof FxError) return date;
      return (
        Math.floor(wallOf(date, fx.timeZone) / DAY) ===
        Math.floor(wallOf(new FxDate('datetime', fx.now()), fx.timeZone) / DAY)
      );
    },
  },
  IsUTCToday: {
    min: 1,
    max: 1,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, value) {
      if (isBlank(value)) return false;
      const date = toDate(value, 'any', fx);
      return date instanceof FxError ? date : Math.floor(date.ms / DAY) === Math.floor(fx.now() / DAY);
    },
  },
  Date: {
    min: 3,
    max: 3,
    fn(fx, y, m, d) {
      const [year, month, day] = [y, m, d].map((value) => integer(toNumber(value)));
      // Learn "Date, DateTime, and Time functions": a year from 0 to 1899 is relative to 1900 (70 is 1970).
      const absoluteYear = year >= 0 && year <= 1899 ? year + 1900 : year;
      return firstError(year, month, day) ?? new FxDate('date', Date.UTC(absoluteYear, month - 1, day));
    },
  },
  Time: {
    min: 3,
    max: 4,
    fn(fx, h, m, s, ms = 0) {
      const parts = [h, m, s, ms].map((value) => toNumber(value));
      if (firstError(...parts)) return firstError(...parts);
      const [hour, minute, second, milli] = parts;
      return new FxDate('time', ((((hour * 3600 + minute * 60 + second) * 1000 + milli) % DAY) + DAY) % DAY);
    },
  },
  DateValue: textDate('date'),
  TimeValue: textDate('time'),
  DateTimeValue: textDate('datetime'),
  Year: datePart((d) => d.getUTCFullYear()),
  Month: datePart((d) => d.getUTCMonth() + 1),
  Day: datePart((d) => d.getUTCDate()),
  Hour: datePart((d) => d.getUTCHours()),
  Minute: datePart((d) => d.getUTCMinutes()),
  Second: datePart((d) => d.getUTCSeconds()),
  Weekday: {
    min: 1,
    max: 2,
    fn(fx, value, start = 1) {
      if (isBlank(value)) return null;
      const date = toDate(value, 'any', fx),
        type = toNumber(start);
      if (firstError(date, type)) return firstError(date, type);
      return (
        weekday(partsOf(fx, date).getUTCDay(), type) ??
        fail('InvalidArgument', `'${start}' is not a StartOfWeek value.`)
      );
    },
  },
  WeekNum: {
    min: 1,
    max: 2,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, value, start = 1) {
      if (isBlank(value)) return null;
      const date = toDate(value, 'any', fx),
        type = toNumber(start);
      if (firstError(date, type)) return firstError(date, type);
      // Excel WEEKNUM system 1: the week holding January 1 is week 1; weeks begin on the StartOfWeek day.
      const startDay = { 1: 0, 2: 1, 3: 1, 11: 1, 12: 2, 13: 3, 14: 4, 15: 5, 16: 6, 17: 0 }[type];
      if (startDay === undefined) return fail('InvalidArgument', `'${start}' is not a StartOfWeek value.`);
      const d = partsOf(fx, date);
      const firstDay = Date.UTC(d.getUTCFullYear(), 0, 1);
      const offset = (new Date(firstDay).getUTCDay() - startDay + 7) % 7;
      const dayOfYear = Math.round((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - firstDay) / DAY);
      return Math.floor((dayOfYear + offset) / 7) + 1;
    },
  },
  ISOWeekNum: datePart(isoWeek),
  DateAdd: {
    min: 2,
    max: 3,
    fn(fx, value, addition, units) {
      if (isBlank(value)) return null;
      const date = toDate(value, 'any', fx),
        amount = toNumber(addition),
        unit = unitOf(units);
      if (firstError(date, amount, unit)) return firstError(date, amount, unit);
      if (UNITS[unit] && unit !== 'days') {
        // A time of day wraps within 24 hours, as Time() and time plus a number do.
        if (date.kind === 'time') return fromWall('time', date.ms + amount * UNITS[unit]);
        // Sub-day units add to the instant; a date-only value becomes a date/time at local midnight.
        const base = date.kind === 'date' ? fromWall('datetime', date.ms, fx.timeZone) : date;
        return new FxDate(base.kind, base.ms + amount * UNITS[unit], base.tzi);
      }
      const wall = wallOf(date, fx.timeZone);
      let months = 0;
      if (unit === 'months') months = amount;
      else if (unit === 'quarters') months = amount * 3;
      else if (unit === 'years') months = amount * 12;
      const moved = unit === 'days' ? wall + amount * DAY : addMonths(wall, Math.trunc(months));
      return fromWall(date.kind, moved, fx.timeZone, date.tzi);
    },
  },
  DateDiff: {
    min: 2,
    max: 3,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, startValue, endValue, units) {
      if (isBlank(startValue) || isBlank(endValue)) return null;
      const start = toDate(startValue, 'any', fx),
        end = toDate(endValue, 'any', fx),
        unit = unitOf(units);
      if (firstError(start, end, unit)) return firstError(start, end, unit);
      // Whole units counted between unit boundaries (Learn examples: 09:45 to 10:15:36 is 1 hour, 30 minutes, 1836 seconds).
      const a = wallOf(start, fx.timeZone),
        b = wallOf(end, fx.timeZone);
      if (UNITS[unit] && unit !== 'days') {
        // Sub-day units count elapsed time: a daylight-saving change between two date/times is taken out of the wall clock.
        const shift = start.kind === 'datetime' && end.kind === 'datetime' ? b - end.ms - (a - start.ms) : 0;
        return Math.floor(b / UNITS[unit]) - Math.floor(a / UNITS[unit]) - Math.round(shift / UNITS[unit]);
      }
      if (unit === 'days') return Math.floor(b / DAY) - Math.floor(a / DAY);
      const da = new Date(a),
        db = new Date(b);
      const months = (db.getUTCFullYear() - da.getUTCFullYear()) * 12 + db.getUTCMonth() - da.getUTCMonth();
      if (unit === 'months') return months;
      if (unit === 'quarters')
        return (
          db.getUTCFullYear() * 4 +
          Math.floor(db.getUTCMonth() / 3) -
          (da.getUTCFullYear() * 4 + Math.floor(da.getUTCMonth() / 3))
        );
      return db.getUTCFullYear() - da.getUTCFullYear();
    },
  },
  TimeZoneOffset: {
    min: 0,
    max: 1,
    fn(fx, value) {
      const date = value === undefined ? new FxDate('datetime', fx.now()) : toDate(value, 'datetime', fx);
      if (date instanceof FxError || isBlank(date)) return date;
      // Minutes to add to local time to reach UTC (UTC-8 answers 480).
      return -zoneOffset(date.ms, fx.timeZone) / 60_000;
    },
  },

  Rand: {
    min: 0,
    max: 0,
    fn(fx) {
      const value = (fx.host.random ?? Math.random)();
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1
        ? value
        : fail('InvalidArgument', 'The random source returned an invalid value.');
    },
  },
  RandBetween: {
    min: 2,
    max: 2,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, bottom, top) {
      const low = toNumber(bottom),
        high = toNumber(top);
      const error = firstError(low, high);
      if (error) return error;
      const minimum = Math.ceil(low),
        maximum = Math.ceil(high);
      if (
        !Number.isSafeInteger(minimum) ||
        !Number.isSafeInteger(maximum) ||
        low > high ||
        maximum - minimum >= Number.MAX_SAFE_INTEGER
      )
        return fail('Numeric', 'Lower value cannot be greater than upper value or exceed the supported range.');
      const value = (fx.host.random ?? Math.random)();
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 1)
        return fail('InvalidArgument', 'The random source returned an invalid value.');
      return Math.min(maximum, minimum + Math.floor(value * (maximum - minimum + 1)));
    },
  },
  EncodeUrl: {
    min: 1,
    max: 1,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, value) {
      const text = toText(value, fx);
      if (text instanceof FxError) return text;
      try {
        return encodeURIComponent(text).replace(
          /[!'()*]/g,
          (character) => `%${character.codePointAt(0).toString(16).toUpperCase()}`,
        );
      } catch {
        return fail('InvalidArgument', 'The text cannot be URL encoded.');
      }
    },
  },

  // Canvas Color values are approximated as CSS strings for the local renderer.
  RGBA: {
    min: 4,
    max: 4,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, red, green, blue, alpha) {
      const values = [red, green, blue, alpha].map(toNumber); // NOSONAR: preserve callback identity and iteration arguments
      const error = firstError(...values);
      if (error) return error;
      if (values.some((value, i) => !Number.isFinite(value) || value < 0 || value > (i === 3 ? 1 : 255)))
        return fail('InvalidArgument', 'Argument out of range.');
      return canvasColorCss([...values.slice(0, 3).map(Math.floor), Math.round(values[3] * 255)]);
    },
  },
  ColorValue: {
    min: 1,
    max: 1,
    fn(fx, value) {
      if (isBlank(value) || value === '') return null;
      const color = parseCanvasColor(value);
      return color ? canvasColorCss(color) : fail('InvalidArgument', 'The colour is not supported.');
    },
  },
  ColorFade: {
    min: 2,
    max: 2,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, value, amount) {
      const color = parseCanvasColor(value),
        fade = toNumber(amount);
      if (fade instanceof FxError) return fade;
      if (!color || !Number.isFinite(fade) || fade < -1 || fade > 1)
        return fail('InvalidArgument', 'The colour or fade amount is invalid.');
      return canvasColorCss(
        color.map((channel, index) => {
          if (index === 3) return channel;
          const span = fade < 0 ? channel : 255 - channel;
          return Math.floor(channel + span * fade);
        }),
      );
    },
  },

  // Tables (Learn "Filter, Search, and LookUp", "Sort and SortByColumns", "First, FirstN, Index, Last, and LastN",
  // "CountRows, CountIf", "Distinct", "AddColumns, DropColumns, RenameColumns, and ShowColumns", "ForAll", "Table", "With")
  Filter: {
    min: 2,
    lazy: true,
    fn(fx, args) {
      const table = tableArg(fx, args[0]);
      if (table.value instanceof FxError) return table.value;
      if (table.value instanceof FxDataSource) {
        const delegated = filterSource(fx, table.value, args.slice(1), table.name);
        if (delegated !== null) return delegated;
      }
      const rows = rowsOf(fx, table.value, 'Filter');
      return rows instanceof FxError ? rows : filterRows(fx, table, rows, args.slice(1));
    },
  },
  Choices: {
    min: 1,
    max: 2,
    lazy: true,
    fn(fx, args) {
      const column = args[0];
      if (column.t === 'id') {
        const value = fx.ev(column);
        if (value instanceof FxError) return value;
        if (value instanceof FxEnum) {
          const filter = args[1] ? toText(fx.ev(args[1]), fx) : '';
          if (filter instanceof FxError) return filter;
          const prefix = filter.toLocaleLowerCase(fx.language);
          return [...value.entries.values()]
            .filter((choice) => choice.label.toLocaleLowerCase(fx.language).startsWith(prefix))
            .map((choice) => ({ Value: choice, Label: choice.label }));
        }
      }
      if (column.t !== 'dot' || column.obj?.t !== 'id')
        return fail('NotSupported', 'Choices requires a direct data source column reference.');
      return choicesFromSource(fx, args, column);
    },
  },
  DataSourceInfo: {
    min: 2,
    max: 3,
    lazy: true,
    fn(fx, args) {
      const source = fx.ev(args[0]);
      if (source instanceof FxError) return source;
      const info = fx.ev(args[1]);
      if (info instanceof FxError) return info;
      const column = args[2] ? columnName(fx, args[2]) : null;
      if (column instanceof FxError) return column;
      const permissions = new Set(['CreatePermission', 'DeletePermission', 'EditPermission', 'ReadPermission']);
      const columns = ['DisplayName', 'MaxLength', 'MaxValue', 'MinValue', 'Required'];
      if (
        ![...permissions, ...columns, 'AllowedValues'].includes(info) ||
        (columns.includes(info) && !column) ||
        (permissions.has(info) && column)
      )
        return fail('InvalidArgument', 'DataSourceInfo arguments are invalid.');
      if (source instanceof FxDataSource && source.adapter.dataSourceInfo) {
        const value = source.adapter.dataSourceInfo(info, column);
        if (value !== undefined) return value;
      }
      fx.warn({
        code: 'POWER_FX_DATASOURCE_INFO_UNAVAILABLE',
        operation: 'DataSourceInfo',
        message: `Data source information ${info} is unavailable.`,
      });
      return info === 'Required' || permissions.has(info) ? false : null;
    },
  },
  Search: {
    min: 3,
    lazy: true,
    fn(fx, args) {
      const table = tableArg(fx, args[0]);
      if (table.value instanceof FxError) return table.value;
      const raw = fx.ev(args[1]);
      if (raw instanceof FxError) return raw;
      const needle = toText(raw, fx);
      if (needle instanceof FxError) return needle;
      const columns = args.slice(2).map((node) => columnName(fx, node));
      const error = firstError(...columns);
      if (error) return error;
      const rows = rowsOf(fx, table.value, 'Search');
      if (rows instanceof FxError) return rows;
      const term = needle.toLocaleLowerCase(fx.language);
      if (!term) return rows;
      return rows.filter((row) =>
        columns.some((column) => {
          const value = member(fx, row, column);
          return typeof value === 'string' && value.toLocaleLowerCase(fx.language).includes(term);
        }),
      );
    },
  },
  LookUp: {
    min: 2,
    max: 3,
    lazy: true,
    fn(fx, args) {
      const table = tableArg(fx, args[0]);
      if (table.value instanceof FxError) return table.value;
      let row;
      const delegated =
        table.value instanceof FxDataSource ? filterSource(fx, table.value, [args[1]], table.name) : null;
      if (delegated instanceof FxDataSource) row = delegated.adapter.read({ ...delegated.query, top: 1 })[0] ?? null;
      else if (Array.isArray(delegated)) row = null;
      else {
        const rows = rowsOf(fx, table.value, 'LookUp');
        if (rows instanceof FxError) return rows;
        row = filterRows(fx, table, rows, [args[1]], 1)[0] ?? null;
      }
      if (row === null || row instanceof FxError || args.length < 3) return row;
      return inRow(fx, row, table, () => fx.ev(args[2]));
    },
  },
  Sort: {
    min: 2,
    max: 3,
    lazy: true,
    fn(fx, args) {
      const table = tableArg(fx, args[0]);
      if (table.value instanceof FxError) return table.value;
      const order = args[2] ? toText(fx.ev(args[2]), fx) : 'Ascending';
      if (order instanceof FxError) return order;
      const descending = order.toLowerCase() === 'descending';
      const column = plainColumn(args[1], table.value, table.name);
      if (column && column.type !== 'guid' && column.type !== 'currency')
        return table.value.with({
          orderby: orderedFirst(table.value, [`${column.odata}${descending ? ' desc' : ''}`]),
        });
      const rows = rowsOf(fx, table.value, 'Sort');
      if (rows instanceof FxError) return rows;
      const keyed = rows.map((row) => ({ row, key: inRow(fx, row, table, () => fx.ev(args[1])) }));
      const error = firstError(...keyed.map((item) => item.key));
      if (error) return error;
      return sortRows(fx, keyed, [descending]);
    },
  },
  SortByColumns: {
    min: 2,
    lazy: true,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, args) {
      const value = fx.ev(args[0]);
      if (value instanceof FxError) return value;
      // Column arguments are identifiers or text; an order argument is SortOrder.X, "Ascending"/"Descending" or a table.
      const built = sortColumnKeys(fx, args);
      if (built.error) return built.error;
      const keys = built.keys;
      if (value instanceof FxDataSource) {
        const columns = keys.map((key) => ({
          key,
          column: typeof key.order === 'string' ? value.adapter.column(key.name) : null,
        }));
        if (columns.every((item) => item.column && item.column.type !== 'guid' && item.column.type !== 'currency'))
          return value.with({
            orderby: orderedFirst(
              value,
              columns.map(
                (item) => `${item.column.odata}${item.key.order.toLowerCase() === 'descending' ? ' desc' : ''}`,
              ),
            ),
          });
      }
      const rows = rowsOf(fx, value, 'SortByColumns');
      if (rows instanceof FxError) return rows;
      const keyed = rows.map((row) => ({ row, key: keys.map((key) => member(fx, row, key.name)) }));
      return [...keyed]
        .sort((a, b) => {
          for (let k = 0; k < keys.length; k++) {
            const order = keys[k].order;
            let c;
            if (Array.isArray(order)) {
              // a table of values gives the order (Learn SortByColumns, the ordering table form)
              const index = (v) => {
                const i = order.findIndex((row) => equals(Object.values(row)[0], v, fx));
                return i < 0 ? Infinity : i;
              };
              c = index(a.key[k]) - index(b.key[k]);
            } else {
              c = compareKeys(fx, a.key[k], b.key[k], String(order).toLowerCase() === 'descending');
            }
            if (c) return c;
          }
          return 0;
        })
        .map((item) => item.row);
    },
  },
  First: {
    min: 1,
    max: 1,
    fn: (fx, value) =>
      value instanceof FxDataSource
        ? (value.adapter.read({ ...value.query, top: 1 })[0] ?? null)
        : asRows(fx, value, 'First', (rows) => rows[0] ?? null),
  },
  Last: { min: 1, max: 1, fn: (fx, value) => asRows(fx, value, 'Last', (rows) => rows[rows.length - 1] ?? null) },
  FirstN: {
    min: 1,
    max: 2,
    fn: (fx, value, count = 1) =>
      asRows(fx, value, 'FirstN', (rows) => {
        const c = integer(toNumber(count));
        return c instanceof FxError ? c : rows.slice(0, Math.max(0, c));
      }),
  },
  LastN: {
    min: 1,
    max: 2,
    fn: (fx, value, count = 1) =>
      asRows(fx, value, 'LastN', (rows) => {
        const c = integer(toNumber(count));
        if (c instanceof FxError) return c;
        if (c <= 0) return [];
        return rows.slice(-c);
      }),
  },
  Index: {
    min: 2,
    max: 2,
    fn(fx, value, position) {
      const i = integer(toNumber(position));
      if (i instanceof FxError) return i;
      if (value instanceof FxUntyped) {
        if (!Array.isArray(value.raw)) return fail('InvalidArgument', 'Index needs an array.');
        if (!(i >= 1 && i <= value.raw.length)) return fail('InvalidArgument', `Index ${i} is out of range.`);
        if (value.raw[i - 1] === null) return null;
        return new FxUntyped(value.raw[i - 1]);
      }
      return asRows(fx, value, 'Index', (rows) =>
        i >= 1 && i <= rows.length ? rows[i - 1] : fail('InvalidArgument', `Index ${i} is out of range.`),
      );
    },
  },
  Count: countColumn('Count', (item) => isNumeric(item)),
  CountA: countColumn('CountA', (item) => !isBlank(item)),
  CountRows: {
    min: 1,
    max: 1,
    // Learn: CountRows delegates to Dataverse (note 4: native answers a cached count; this answers the live count).
    fn: (fx, value) =>
      value instanceof FxDataSource
        ? value.adapter.count(value.query)
        : asRows(fx, value, 'CountRows', (rows) => rows.length),
  },
  CountIf: {
    min: 2,
    lazy: true,
    fn(fx, args) {
      const table = tableArg(fx, args[0]);
      if (table.value instanceof FxError) return table.value;
      if (table.value instanceof FxDataSource) {
        const delegated = filterSource(fx, table.value, args.slice(1), table.name);
        if (delegated instanceof FxDataSource) return delegated.adapter.count(delegated.query);
        if (Array.isArray(delegated)) return 0;
      }
      const rows = rowsOf(fx, table.value, 'CountIf');
      if (rows instanceof FxError) return rows;
      const kept = filterRows(fx, table, rows, args.slice(1));
      return firstError(...kept) ?? kept.length;
    },
  },
  Distinct: {
    min: 2,
    max: 2,
    lazy: true,
    fn(fx, args) {
      const table = tableArg(fx, args[0]);
      const rows = rowsOf(fx, table.value, 'Distinct');
      if (rows instanceof FxError) return rows;
      const state = { kept: [], buckets: new Map(), unkeyed: [] };
      for (const row of rows) {
        const value = inRow(fx, row, table, () => fx.ev(args[1]));
        if (value instanceof FxError) return value;
        keepDistinct(fx, state, value);
      }
      return singleColumn(state.kept); // Learn: the result column is named Value
    },
  },
  AddColumns: {
    min: 3,
    lazy: true,
    fn(fx, args) {
      const table = tableArg(fx, args[0]);
      const rows = rowsOf(fx, table.value, 'AddColumns');
      if (rows instanceof FxError) return rows;
      const columns = [];
      for (let i = 1; i + 1 < args.length; i += 2) {
        const name = columnName(fx, args[i]);
        if (name instanceof FxError) return name;
        columns.push([name, args[i + 1]]);
      }
      return rows.map((row) => {
        const out = carryRow(row, copyRecord(row));
        for (const [name, formula] of columns) {
          const value = inRow(fx, row, table, () => fx.ev(formula));
          setField(out, name, value);
        }
        return out;
      });
    },
  },
  DropColumns: columnsFunction('DropColumns', (row, names) =>
    Object.fromEntries(Object.entries(row).filter(([key]) => !names.includes(key))),
  ),
  ShowColumns: columnsFunction('ShowColumns', (row, names) =>
    Object.fromEntries(names.map((name) => [name, row[fieldName(row, name)] ?? null])),
  ),
  RenameColumns: {
    min: 3,
    lazy: true,
    fn(fx, args) {
      const rows = rowsOf(fx, fx.ev(args[0]), 'RenameColumns');
      if (rows instanceof FxError) return rows;
      const pairs = [];
      for (let i = 1; i + 1 < args.length; i += 2) pairs.push([columnName(fx, args[i]), columnName(fx, args[i + 1])]);
      const error = firstError(...pairs.flat());
      if (error) return error;
      return rows.map((row) =>
        carryRowId(
          row,
          Object.fromEntries(
            Object.entries(row).map(([key, value]) => [
              pairs.find(([from]) => fieldName(row, from) === key)?.[1] ?? key,
              value,
            ]),
          ),
        ),
      );
    },
  },
  ForAll: {
    min: 2,
    max: 2,
    lazy: true,
    fn(fx, args) {
      const table = tableArg(fx, args[0]);
      if (table.value instanceof FxError) return table.value;
      const rows = rowsOf(fx, table.value, 'ForAll');
      if (rows instanceof FxError) return rows;
      // The official package retains a blank scalar result as a blank Value cell; native Canvas reproduces the row count.
      const results = rows.map((row) => inRow(fx, row, table, () => fx.ev(args[1])));
      // An element that failed (a refused Patch, an Error()) makes ForAll an error value, so a behaviour formula sees the
      // failure and IfError/IsError still handle it. Assumed: native surfaces such element errors to the caller.
      const failed = results.filter((value) => value instanceof FxError);
      if (failed.length) return new FxError(failed.flatMap((error) => error.errors));
      return results.map((value, index) => carryRowId(rows[index], isRecord(value) ? value : { Value: value }));
    },
  },
  Table: {
    min: 0,
    lazy: true,
    fn(fx, args) {
      const values = args.map((arg) => evaluateRow(fx, arg));
      if (values.length === 1 && values[0] instanceof FxUntyped) return rowsOf(fx, values[0], 'Table');
      // An error stays as its row; the table is no error (recorded 2026-12-24 in ExecuteFxExpression, two runs).
      return values.flatMap((value) => {
        if (Array.isArray(value)) return value;
        return [isRecord(value) || value instanceof FxError ? value : { Value: value }];
      });
    },
  },
  With: {
    min: 2,
    max: 2,
    lazy: true,
    fn(fx, args) {
      const record = fx.ev(args[0]);
      if (record instanceof FxError) return record;
      const scope = record instanceof FxUntyped ? record.raw : record;
      if (!isRecord(scope)) return fail('InvalidArgument', 'With needs a record.');
      return fx.inScope({ record: scope, name: null, source: null }, () => fx.ev(args[1]));
    },
  },

  // Behaviour (Learn "Set", "UpdateContext", "Collect, Clear, and ClearCollect", "Patch", "Remove and RemoveIf",
  // "Defaults", "Navigate and Back", "Notify", "Trace")
  Set: {
    min: 2,
    max: 2,
    lazy: true,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, [target, valueNode]) {
      const value = fx.ev(valueNode);
      if (value instanceof FxError) return value;
      if (target.t === 'dot') {
        // Set(Record.Column, value): Learn "Supported functions" for Dataverse functions
        const record = fx.ev(target.obj);
        if (!isRecord(record)) return fail('InvalidArgument', 'Set needs a record to change a column.');
        setField(record, fieldName(record, target.name), value);
        return true;
      }
      if (target.t !== 'id') return fail('InvalidArgument', 'Set needs a variable name.');
      // A plug-in's columns are global variables (Learn, low-code plug-ins: "columns are treated as global variables").
      if (fx.host.scope && isRecord(fx.host.scope) && fieldName(fx.host.scope, target.name) in fx.host.scope) {
        setField(fx.host.scope, fieldName(fx.host.scope, target.name), value);
        return true;
      }
      if (!fx.host.variables) return notHosted('Set');
      setField(fx.host.variables, target.name, value);
      return true;
    },
  },
  UpdateContext: {
    min: 1,
    max: 1,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, record) {
      if (!fx.host.context) return notHosted('UpdateContext');
      if (!isRecord(record)) return fail('InvalidArgument', 'UpdateContext needs a record.');
      for (const [key, value] of Object.entries(record)) setField(fx.host.context, key, value);
      return true;
    },
  },
  Collect: { min: 2, lazy: true, fn: (fx, args) => collect(fx, args, false) },
  ClearCollect: { min: 2, lazy: true, fn: (fx, args) => collect(fx, args, true) },
  Clear: {
    min: 1,
    max: 1,
    lazy: true,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, [node]) {
      const target = collectionTarget(fx, node, false);
      if (target.error) return target.error;
      if (target.value instanceof FxDataSource)
        return fail('NotSupported', 'Clear works on collections, not data sources.');
      target.write([]);
      return true;
    },
  },
  Patch: {
    min: 2,
    lazy: true,
    fn(fx, args) {
      const source = fx.ev(args[0]);
      if (source instanceof FxError) return source;
      // A table argument that is still a query is read before the first write.
      const rest = args.slice(1).map((arg) => tableRows(fx, fx.ev(arg), 'Patch'));
      const error = firstError(...rest);
      if (error) return error;
      if (isRecord(source)) return merged([source, ...rest]); // Patch(Record1, Record2, ...) merges
      const [base, ...changes] = rest;
      if (!Array.isArray(base) && changes.some((change) => Array.isArray(change)))
        return fail('InvalidArgument', 'Patch needs a table of base records for a table of change records.');
      const pairs = Array.isArray(base)
        ? base.map((row, i) => [row, merged(changes.map((change) => (Array.isArray(change) ? change[i] : change)))])
        : [[base, merged(changes)]];
      const patched =
        source instanceof FxDataSource ? patchDataSource(source, pairs) : patchCollection(fx, args, pairs);
      return patched instanceof FxError || Array.isArray(base) ? patched : patched[0];
    },
  },
  Remove: {
    min: 2,
    lazy: true,
    fn(fx, args) {
      const target = collectionTarget(fx, args[0], false);
      if (target.error) return target.error;
      const values = args.slice(1).map((arg) => tableRows(fx, fx.ev(arg), 'Remove'));
      const error = firstError(...values);
      if (error) return error;
      const all = values.length > 1 && values[values.length - 1] === 'All';
      const records = recordsOf(all || values[values.length - 1] === 'First' ? values.slice(0, -1) : values);
      return removeRecords(target, records, all);
    },
  },
  RemoveIf: {
    min: 2,
    lazy: true,
    fn(fx, args) {
      const target = collectionTarget(fx, args[0], false);
      if (target.error) return target.error;
      const table = { name: args[0].t === 'as' ? args[0].name : null, source: target.name ?? null };
      const rows = rowsOf(fx, target.value, 'RemoveIf');
      if (rows instanceof FxError) return rows;
      const doomed = filterRows(fx, table, rows, args.slice(1));
      const error = firstError(...doomed);
      if (error) return error;
      if (target.value instanceof FxDataSource) return removeRecords(target, doomed, false);
      const leaving = new Set(doomed);
      if (leaving.size) target.write(target.rows().filter((row) => !leaving.has(row)));
      return null;
    },
  },
  UpdateIf: {
    min: 3,
    lazy: true,
    fn(fx, args) {
      if (args.length % 2 !== 1) return fail('InvalidArgument', 'UpdateIf needs condition and change-record pairs.');
      const target = collectionTarget(fx, args[0], false);
      if (target.error) return target.error;
      const table = { name: args[0].t === 'as' ? args[0].name : null, source: target.name ?? null };
      const rows = rowsOf(fx, target.value, 'UpdateIf');
      if (rows instanceof FxError) return rows;
      const collection = !(target.value instanceof FxDataSource);
      const updated = new Map();
      const commit = () => {
        if (updated.size) target.write(target.rows().map((row) => updated.get(row) ?? row));
      };
      // A collection is written once at the end, a data source row by row.
      const store = (row, change) =>
        collection
          ? updated.set(row, carryRow(row, merged([row, change])))
          : guarded(() => target.value.adapter.update(row, change));
      for (const row of rows) {
        const change = rowChange(fx, args, row, table);
        const result = change && !(change instanceof FxError) ? store(row, change) : change;
        if (result instanceof FxError) {
          commit();
          return result;
        }
      }
      commit();
      return collection ? target.rows() : rowsOf(fx, target.value, 'UpdateIf');
    },
  },
  Defaults: {
    min: 1,
    max: 1,
    fn: (fx, value) => (value instanceof FxDataSource ? value.adapter.defaults() : markTemplate({})),
  },
  Errors: {
    min: 1,
    max: 2,
    fn(fx, source, record) {
      if (!(source instanceof FxDataSource) || typeof source.adapter.errors !== 'function')
        return fail('NotSupported', 'This data source does not expose write errors.');
      const errors = source.adapter.errors();
      return record === undefined ? errors : errors.filter((entry) => sameRow(entry.Record, record));
    },
  },
  Navigate: {
    min: 1,
    max: 3,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, screen, transition = null, context = null) {
      if (typeof fx.host.navigate !== 'function') return notHosted('Navigate');
      fx.host.navigate(screen, transition, context);
      return true;
    },
  },
  Back: {
    min: 0,
    max: 1,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, transition = null) {
      if (typeof fx.host.back !== 'function') return notHosted('Back');
      // The host answers false when there is no earlier screen.
      return fx.host.back(transition) !== false;
    },
  },
  Notify: {
    min: 1,
    max: 3,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, message, type = 'Information', timeout) {
      if (typeof fx.host.notify !== 'function') return notHosted('Notify');
      const t = toText(message, fx);
      if (t instanceof FxError) return t;
      // A missing or blank Timeout reaches the host as undefined, so the host applies its default.
      const duration = timeout === undefined || timeout === null ? undefined : toNumber(timeout);
      if (duration instanceof FxError) return duration;
      fx.host.notify(t, toText(type, fx), duration);
      return true;
    },
  },
  Trace: {
    min: 1,
    max: 3,
    /* NOSONAR: mixed return values are part of the contract */ fn(fx, message, severity = null, custom = null) {
      const t = toText(message, fx);
      if (t instanceof FxError) return t;
      fx.host.trace?.(t, severity, custom);
      return true;
    },
  },
  Language: { min: 0, max: 0, fn: (fx) => fx.language },
  User: { min: 0, max: 0, fn: (fx) => (isRecord(fx.host.user) ? toFx(fx.host.user) : notHosted('User')) },
};

function asRows(fx, value, operation, fn) {
  const rows = rowsOf(fx, value, operation);
  return rows instanceof FxError ? rows : fn(rows);
}
// Learn "Count, CountA, CountIf, and CountRows": the first two operate on one column, without text coercion.
function countColumn(name, include) {
  return {
    min: 1,
    max: 1,
    fn: (fx, value) =>
      asRows(fx, value, name, (rows) => {
        let column,
          error,
          count = 0;
        for (const row of rows) {
          const keys = isRecord(row) ? Object.keys(row) : [];
          column ??= keys[0];
          if (keys.length !== 1 || keys[0] !== column) {
            error = firstError(row) ?? fail('InvalidArgument', `${name} needs a single-column table.`);
            break;
          }
          const item = row[column];
          if (item instanceof FxError) {
            error = item;
            break;
          }
          if (include(item)) count++;
        }
        return error ?? count;
      }),
  };
}
// Text sorts by culture: "_" before digits, a before A before ä before b. A blank comes last in both directions, an empty text
// is not blank, and rows with equal keys keep their order (recorded 2026-12-24 in ExecuteFxExpression, two runs; the culture of
// another language is not recorded).
const collators = new Map();
function textOrder(language) {
  if (!collators.has(language)) collators.set(language, new Intl.Collator(language, { sensitivity: 'variant' }));
  return collators.get(language);
}
function compareKeys(fx, a, b, descending) {
  if (isBlank(a) || isBlank(b)) return Number(isBlank(a)) - Number(isBlank(b));
  const texts = typeof a === 'string' && typeof b === 'string';
  const c = texts ? textOrder(fx.language).compare(a, b) : compare(a, b, fx);
  if (c instanceof FxError) return 0;
  return descending ? -c : c;
}
function sortRows(fx, keyed, [descending]) {
  return [...keyed].sort((a, b) => compareKeys(fx, a.key, b.key, descending)).map((item) => item.row);
}
function columnsFunction(name, project) {
  return {
    min: 2,
    lazy: true,
    fn(fx, args) {
      const rows = rowsOf(fx, fx.ev(args[0]), name);
      if (rows instanceof FxError) return rows;
      const names = args.slice(1).map((arg) => columnName(fx, arg));
      const error = firstError(...names);
      if (error) return error;
      return rows.map((row) =>
        carryRowId(
          row,
          project(
            row,
            names.map((column) => fieldName(row, column)),
          ),
        ),
      );
    },
  };
}
// Collect / ClearCollect: a data source creates rows through its adapter (the caller's principal); a collection appends
// copies. Learn ("Collect"): one record argument answers the added record, more answer the table.
function collect(fx, args, clear) {
  const target = collectionTarget(fx, args[0], true);
  if (target.error) return target.error;
  const values = args.slice(1).map((arg) => fx.ev(arg));
  const error = firstError(...values);
  if (error) return error;
  // A lazy data source is a table argument, not a scalar record. Materialize it under the nondelegable row limit before mutating the destination.
  const materialized = values.map((value) => {
    if (!(value instanceof FxDataSource)) return value;
    return rowsOf(fx, value, clear ? 'ClearCollect' : 'Collect');
  });
  const readError = firstError(...materialized);
  if (readError) return readError;
  const records = recordsOf(materialized);
  if (target.value instanceof FxDataSource) {
    if (clear) return fail('NotSupported', 'ClearCollect works on collections, not data sources.');
    return collectIntoDataSource(target.value, records, values);
  }
  const added = records.map((record) => identifyRow(copyRecord(record)));
  const rows = clear ? added : [...target.rows(), ...added];
  target.write(rows);
  return values.length === 1 && isRecord(values[0]) ? added[0] : rows;
}
