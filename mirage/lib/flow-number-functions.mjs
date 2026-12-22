// The number functions of the workflow definition language beyond the arithmetic ones:
// https://learn.microsoft.com/azure/logic-apps/expression-functions-reference#math-functions and #conversion-functions. Texts
// are read as .NET reads a number, in a culture (clr-sandbox-cultures.json) or the invariant one.
import { DataError } from './data-error.mjs';
import { compareNumeric, decimalParts, exactNumeric, isExactNumeric } from './exact-numeric.mjs';
import { netFormat, volatileDraw } from './flow-dates.mjs';
import { NetDecimal, decimalAdd, decimalDivide, decimalModulo, decimalMultiply } from './liquid-dotnet.mjs';
import { formatNetNumber, numberCulture } from './liquid-number-format.mjs';
import { systemIds } from './runtime-clock.mjs';

const fail = (message) => {
  throw new DataError(message, 400, 'LocalFlowExpression');
};
const INT32_MAX = 2147483647;
const isNumber = (value) => isExactNumeric(value) || (typeof value === 'number' && Number.isFinite(value));
const isInteger = (value) => isNumber(value) && decimalParts(value)?.scale === 0;
const inInt64 = (value) =>
  compareNumeric(value, '-9223372036854775808') >= 0 && compareNumeric(value, '9223372036854775807') <= 0;
const cultureOf = (locale) => netFormat(() => numberCulture(locale), '');

const escapeRegExp = (text) => text.replaceAll(/[.*+?^${}()|[\]\\/-]/g, String.raw`\$&`);
// A space group separator is written as a no-break space, and .NET takes a plain space for it.
const separator = (text) => (/^[\u00a0\u202f]$/.test(text) ? String.raw`[\u00a0\u202f ]` : escapeRegExp(text));
// The digits of a number text as JavaScript writes them, null when it is not one. The sign may stand before or after the
// number, and the group separators anywhere between or after the whole digits.
function plainNumberText(text, culture, { exponent }) {
  const { decimal, group } = culture.number,
    sign = `(${escapeRegExp(culture.negativeSign)}|${escapeRegExp(culture.positiveSign)}|[+-])?`,
    power10 = exponent ? String.raw`(?:[eE]([+-]?\d+))?` : '',
    pattern = new RegExp(
      String.raw`^${sign}(\d(?:\d|${separator(group)})*)?(?:${separator(decimal)}(\d*))?${power10}${sign}$`,
    ),
    match = pattern.exec(text.trim());
  if (!match) return null;
  const [, before, whole = '', fraction = ''] = match,
    power = exponent ? match[4] : undefined,
    after = match[exponent ? 5 : 4],
    digits = whole.replaceAll(/\D/g, '');
  if ((!digits && !fraction) || (before && after)) return null;
  const mark = before ?? after,
    negative = mark === '-' || mark === culture.negativeSign;
  return `${negative ? '-' : ''}${digits || '0'}${fraction && '.' + fraction}${power ? 'e' + power : ''}`;
}
function floatOf(text, locale) {
  const plain = plainNumberText(text, cultureOf(locale), { exponent: true }),
    value = plain === null ? Number.NaN : Number(plain);
  return Number.isFinite(value) ? value : null;
}
function float([value, locale]) {
  if (isNumber(value)) return Number(isExactNumeric(value) ? value.value : value);
  if (typeof value !== 'string') return fail('float() requires a string or a number.');
  return floatOf(value, locale) ?? fail('Invalid numeric conversion.');
}
function decimal([value]) {
  if (typeof value !== 'string' && !isNumber(value)) fail('decimal() requires a string or a number.');
  const source = isExactNumeric(value) ? value.value : String(value),
    plain = typeof value === 'string' ? plainNumberText(source, cultureOf(), { exponent: false }) : source;
  if (plain === null) fail('Invalid numeric conversion.');
  return decimalResult(() => NetDecimal.parse(plain));
}
// A result of decimal(), and of arithmetic on one, keeps its digits only inside its expression, where string() writes all of
// them. As the value of the whole expression it is a float, which holds about 16 digits.
const decimalResult = (compute) => ({
  ...exactNumeric(netFormat(compute, 'The number is outside the decimal range.').toFixedString(), 'Decimal', {
    collapse: false,
  }),
  fromDecimal: true,
});
export const isDecimalResult = (value) => isExactNumeric(value) && value.fromDecimal === true;
const DECIMAL_ARITHMETIC = {
  add: decimalAdd,
  sub: (a, b) => decimalAdd(a, b, -1n),
  mul: decimalMultiply,
  div: decimalDivide,
  mod: decimalModulo,
};
/** Arithmetic with a decimal() result among its two operands, as System.Decimal computes it. */
export function decimalArithmetic(name, operands) {
  return decimalResult(() =>
    DECIMAL_ARITHMETIC[name](...operands.map((value) => NetDecimal.from(isExactNumeric(value) ? value.value : value))),
  );
}
/** A value with every decimal() result in it as a float. */
export function floatDecimals(value) {
  if (isDecimalResult(value)) return Number(value.value);
  if (isExactNumeric(value) || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(floatDecimals);
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, floatDecimals(item)]));
}
function requireString(value, name) {
  if (typeof value !== 'string') fail(`${name}() requires a string.`);
  return value;
}

function bool([value]) {
  if (typeof value === 'boolean') return value;
  if (isInteger(value)) return compareNumeric(value, 0) !== 0;
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (text === 'true' || text === 'false') return text === 'true';
  return fail("bool() requires a boolean, an integer, 'true' or 'false'.");
}

// D and X are formats of integers only.
function integerText(value, letter, width) {
  const number = BigInt(isExactNumeric(value) ? value.value : value),
    negative = number < 0n;
  if (letter.toUpperCase() === 'D')
    return (negative ? '-' : '') + String(negative ? -number : number).padStart(width, '0');
  const digits = BigInt.asUintN(64, number).toString(16).padStart(width, '0');
  return letter === 'X' ? digits.toUpperCase() : digits;
}
function formatNumber([value, format, locale]) {
  if (!isNumber(value)) return fail('formatNumber() requires a number.');
  if (typeof format !== 'string') return fail('formatNumber() requires a format string.');
  const culture = cultureOf(locale),
    integral = /^([DdXx])(\d{0,2})$/.exec(format);
  if (integral && isInteger(value) && inInt64(value)) return integerText(value, integral[1], Number(integral[2]));
  return netFormat(
    () => formatNetNumber(NetDecimal.parse(isExactNumeric(value) ? value.value : String(value)), format, culture),
    'The format is not a valid number format.',
  );
}

function extreme(args, name, better) {
  const values = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  if (!values.length || !values.every(isNumber)) return fail(`${name}() requires numbers or one array of numbers.`);
  return values.reduce((best, value) => (better(compareNumeric(value, best)) ? value : best));
}
function pow([base, exponent]) {
  if (!isNumber(base) || !isNumber(exponent)) return fail('pow() requires numbers.');
  const [x, y] = [base, exponent].map((value) => Number(isExactNumeric(value) ? value.value : value)),
    result = x ** y;
  return Number.isFinite(result) ? result : fail('The result of pow() is not a finite number.');
}
function range([start, count]) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count)) return fail('range() requires two integers.');
  if (count < 1 || count > 100000) return fail('range() requires a count between 1 and 100000.');
  if (start < -INT32_MAX - 1 || start + count > INT32_MAX)
    return fail(`The start index and the count of range() may not exceed ${INT32_MAX} together.`);
  return Array.from({ length: count }, (item, index) => start + index);
}
function rand([low, high], state) {
  const valid = [low, high].every((value) => Number.isSafeInteger(value) && Math.abs(value) <= INT32_MAX);
  if (!valid || high <= low) return fail('rand() requires two integers, the second one greater than the first.');
  // Like utcNow() and guid(), a resumed run keeps the numbers that it drew.
  // The last 48 bits of a new id are the draw, so a store with fixed ids gives the same numbers on every run.
  return volatileDraw(state, 'rand', () => {
    const id = String((state.ids ?? systemIds).uuid()).replaceAll('-', '');
    return low + (Number.parseInt(id.slice(-12), 16) % (high - low));
  });
}

/** The functions of this module by their lower-case name, each (arguments, state) => value. */
export const NUMBER_FUNCTIONS = {
  float,
  decimal,
  bool,
  isint: ([value]) => /^[-+]?\d+$/.test(requireString(value, 'isInt')) && inInt64(value),
  isfloat: ([value, locale]) => floatOf(requireString(value, 'isFloat'), locale) !== null,
  formatnumber: formatNumber,
  max: (args) => extreme(args, 'max', (order) => order > 0),
  min: (args) => extreme(args, 'min', (order) => order < 0),
  pow,
  range,
  rand,
};
