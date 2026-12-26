// JSON with every digit of a number, for the page and the runtime alike (no imports, no DOM). A number that a JavaScript
// number cannot hold (a bigint above 2^53, a decimal with more than about 17 digits) is read as an ExactNumber and
// written back digit for digit.
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i;
// Shorter numbers always survive a JavaScript number; only a text with a long one is scanned.
const LONG_NUMBER = /[\d.]{16}|\de[+-]?\d{3}/i;
// Where a browser cannot write raw JSON, a number is written as this text and replaced afterwards.
const MARK = '\u0000exact-number:';
const MARKED = /"\\u0000exact-number:([-\d.eE+]+)"/g;
// How the runtime keeps such a number in its state (lib/exact-numeric.mjs).
const stored = (value) => value?.$type === 'DataverseNumeric' && typeof value.value === 'string';

let marking = false; // while stringifyJson writes

/** A number kept as its decimal text. */
class ExactNumber {
  constructor(text) {
    this.text = text;
  }
  toString() {
    return this.text;
  }
  toJSON() {
    if (typeof JSON.rawJSON === 'function') return JSON.rawJSON(this.text);
    return marking ? MARK + this.text : this.text;
  }
}

/** The decimal text of a number in any of its forms (number, ExactNumber, stored number), else null. */
export function numberText(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (value instanceof ExactNumber) return value.text;
  return stored(value) ? value.value : null;
}

// The position behind the string that starts at `start`.
function stringEnd(text, start) {
  let end = start;
  let first;
  do {
    end = text.indexOf('"', end + 1);
    if (end < 0) return text.length;
    first = end;
    while (text[first - 1] === '\\') first--;
  } while ((end - first) % 2 === 1); // an odd number of backslashes escapes the quotation mark
  return end + 1;
}
/**
 * `replace(token)` for every number of a JSON text; digits inside a string are left alone. Strings are skipped with a
 * search: one expression for a whole string of several megabytes (a file in a record) exhausts the stack.
 */
function replaceNumbers(text, replace) {
  const next = /"|-?\d[\d.eE+-]*/g;
  let result = '';
  let copied = 0;
  for (let match = next.exec(text); match; match = next.exec(text)) {
    const [token] = match;
    if (token === '"') {
      next.lastIndex = stringEnd(text, match.index);
      continue;
    }
    const written = replace(token);
    if (written === token) continue;
    result += text.slice(copied, match.index) + written;
    copied = next.lastIndex;
  }
  return result + text.slice(copied);
}

// The significant digits and the power of ten of the last one: 100.10, 1.001e2 and 100.1 have the same parts.
function parts(text) {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) return null;
  const [, sign, whole, fraction = '', power = '0'] = match;
  let digits = (whole + fraction).replace(/^0+/, '');
  let exponent = Number(power) - fraction.length;
  let end = digits.length;
  while (end > 0 && digits[end - 1] === '0') end--;
  exponent += digits.length - end;
  digits = digits.slice(0, end);
  return digits ? { negative: sign === '-', digits, exponent } : { negative: false, digits: '', exponent: 0 };
}

/** One text per numeric value, however the number is written or kept; null for anything else. */
export function canonicalNumber(value) {
  const number = parts(numberText(value) ?? '');
  return number && `${number.negative ? '-' : ''}${number.digits || '0'}e${number.exponent}`;
}

/** What `compareNumbers` orders: a number, or one of another form taken apart once; null for anything else. */
export const comparableNumber = (value) => (Number.isFinite(value) ? value : parts(numberText(value) ?? ''));

/** Orders two comparable numbers by value. */
export function compareNumbers(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const x = typeof a === 'number' ? parts(String(a)) : a;
  const y = typeof b === 'number' ? parts(String(b)) : b;
  const signOf = ({ digits, negative }) => Number(Boolean(digits)) * (negative ? -1 : 1);
  const sign = signOf(x);
  if (sign !== signOf(y)) return sign - signOf(y);
  if (!sign) return 0;
  const magnitude = x.digits.length + x.exponent - (y.digits.length + y.exponent);
  if (magnitude) return magnitude * sign;
  if (x.digits === y.digits) return 0;
  return (x.digits < y.digits ? -1 : 1) * sign;
}

/** JSON.parse that keeps every digit. */
export function parseJson(text) {
  if (!LONG_NUMBER.test(text)) return JSON.parse(text);
  let kept = false;
  const marked = replaceNumbers(text, (token) => {
    if (!JSON_NUMBER.test(token)) return token;
    if (canonicalNumber(new ExactNumber(token)) === canonicalNumber(Number(token))) return token;
    kept = true;
    return JSON.stringify(MARK + token);
  });
  const value = JSON.parse(kept ? marked : text);
  if (!kept) return value;
  const restore = (item) => {
    if (typeof item === 'string') {
      const number = item.startsWith(MARK) ? item.slice(MARK.length) : '';
      return JSON_NUMBER.test(number) ? new ExactNumber(number) : item;
    }
    if (item && typeof item === 'object') for (const key of Object.keys(item)) item[key] = restore(item[key]);
    return item;
  };
  return restore(value);
}

/** JSON.stringify that writes every digit. */
export function stringifyJson(value, space) {
  marking = true;
  try {
    return JSON.stringify(value, null, space)?.replace(MARKED, '$1');
  } finally {
    marking = false;
  }
}

/** A separate copy of a JSON value that keeps every digit; structuredClone would take an ExactNumber apart. */
export const cloneJson = (value) => parseJson(stringifyJson(value));
