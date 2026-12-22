// decimal.ToString(format, culture) of the .NET Framework, for the Liquid filters that take a culture (format, decimals,
// max_decimals). The culture data is the recording that the plug-in host also applies (clr-sandbox-cultures.json, .NET
// Framework 4.8). A portal wrote the same for P and C in de-DE and fr-FR, and en-US without the space before the percent
// sign that the plug-in sandbox writes (recorded 2026-12-22); other cultures were not recorded on a portal.
import { readFileSync } from 'node:fs';
import { INVARIANT_DATE_FORMATS, LiquidError, NetDecimal } from './liquid-dotnet.mjs';

const LIST_SEPARATOR = '\u001f';
const groupSizes = (text) => text.split(LIST_SEPARATOR).map(Number);
/** The culture of a filter without a culture argument, and of 'en-US' itself. */
const EN_US = Object.freeze({
  negativeSign: '-',
  positiveSign: '+',
  percentSymbol: '%',
  perMilleSymbol: '‰',
  number: { digits: 2, decimal: '.', group: ',', sizes: [3], negative: 1 },
  currency: { digits: 2, decimal: '.', group: ',', sizes: [3], negative: 0, positive: 0, symbol: '$' },
  percent: { digits: 2, decimal: '.', group: ',', sizes: [3], negative: 1, positive: 1, symbol: '%' },
});
// Cultures the portal has resources for that the recording lacks: the numbers of their successors.
const SUCCESSORS = new Map([
  ['sr-cyrl-cs', 'sr-cyrl-rs'],
  ['sr-latn-cs', 'sr-latn-rs'],
]);

let recording = null;
const cultures = new Map();
function recordedCultures() {
  if (!recording) {
    const table = JSON.parse(readFileSync(new URL('./clr-sandbox-cultures.json', import.meta.url), 'utf8'));
    recording = {
      values: table.values,
      // A row starts with the culture type and the calendar.
      columns: new Map(table.properties.map((name, index) => [name, index + 2])),
      rows: new Map(Object.entries(table.cultures).map(([name, row]) => [name.toLowerCase(), row])),
    };
  }
  return recording;
}
// The recorded properties of a culture as a function of their name, null for an unknown one.
function recordedRow(name) {
  const { values, columns, rows } = recordedCultures();
  const row = rows.get(SUCCESSORS.get(name) ?? name);
  return row ? (property) => values[row[property === 'calendar' ? 1 : columns.get(property)]] : null;
}
function readCulture(name) {
  const row = recordedRow(name);
  if (!row) return null;
  const read = (property) => row(`nf.${property}`);
  const part = (prefix, positive, symbol) => ({
    digits: Number(read(`${prefix}DecimalDigits`)),
    decimal: read(`${prefix}DecimalSeparator`),
    group: read(`${prefix}GroupSeparator`),
    sizes: groupSizes(read(`${prefix}GroupSizes`)),
    negative: Number(read(`${prefix}NegativePattern`)),
    ...(positive ? { positive: Number(read(`${prefix}PositivePattern`)), symbol: read(symbol) } : {}),
  });
  return {
    negativeSign: read('NegativeSign'),
    positiveSign: read('PositiveSign'),
    percentSymbol: read('PercentSymbol'),
    perMilleSymbol: read('PerMilleSymbol'),
    number: part('Number', false),
    currency: part('Currency', true, 'CurrencySymbol'),
    percent: part('Percent', true, 'PercentSymbol'),
  };
}
/** The number formats of a culture name (any case; empty for en-US); an unknown name is refused as .NET refuses it. */
export function numberCulture(name) {
  const key = String(name ?? '').toLowerCase();
  if (!key || key === 'en-us') return EN_US;
  if (!cultures.has(key)) {
    const culture = readCulture(key);
    // An unknown name is not kept: a page can compute any number of them.
    if (!culture) throw unknownCulture(name);
    cultures.set(key, culture);
  }
  return cultures.get(key);
}
const unknownCulture = (name) =>
  new LiquidError(
    `Culture is not supported.\r\nParameter name: name\r\n${name} is an invalid culture identifier.`,
    'System.Globalization.CultureNotFoundException',
  );

const dateCultures = new Map();
/** The date and time formats of a culture name (any case), as formatNetDate takes them; an unknown name is refused. */
export function dateCulture(name) {
  const key = String(name).toLowerCase();
  if (!dateCultures.has(key)) {
    const read = recordedRow(key);
    if (!read) throw unknownCulture(name);
    dateCultures.set(key, readDateCulture(read));
  }
  return dateCultures.get(key);
}
function readDateCulture(read) {
  const names = (property) => read(`df.${property}`).split(LIST_SEPARATOR),
    date = read('df.ShortDatePattern'),
    longDate = read('df.LongDatePattern'),
    time = read('df.ShortTimePattern'),
    longTime = read('df.LongTimePattern'),
    monthDay = read('df.MonthDayPattern'),
    yearMonth = read('df.YearMonthPattern'),
    full = read('df.FullDateTimePattern');
  return {
    calendar: read('calendar'),
    days: names('DayNames'),
    shortDays: names('AbbreviatedDayNames'),
    months: names('MonthNames'),
    shortMonths: names('AbbreviatedMonthNames'),
    genitiveMonths: names('MonthGenitiveNames'),
    shortGenitiveMonths: names('AbbreviatedMonthGenitiveNames'),
    am: read('df.AMDesignator'),
    pm: read('df.PMDesignator'),
    dateSeparator: read('df.DateSeparator'),
    timeSeparator: read('df.TimeSeparator'),
    patterns: {
      ...INVARIANT_DATE_FORMATS,
      d: date,
      D: longDate,
      f: `${longDate} ${time}`,
      F: full,
      g: `${date} ${time}`,
      G: `${date} ${longTime}`,
      m: monthDay,
      M: monthDay,
      t: time,
      T: longTime,
      U: full,
      y: yearMonth,
      Y: yearMonth,
    },
  };
}

const invalidSpecifier = () => new LiquidError('Format specifier was invalid.', 'System.FormatException');

// ---- The digits of a decimal: 0.<digits> * 10^scale, without leading zeros.
function digitsOf(decimal) {
  const negative = decimal.mantissa < 0n;
  const magnitude = negative ? -decimal.mantissa : decimal.mantissa;
  const digits = magnitude ? magnitude.toString() : '';
  return { digits, scale: digits ? digits.length - decimal.scale : 0, negative };
}
const withoutTrailingZeros = (digits) => {
  let end = digits.length;
  while (end > 0 && digits[end - 1] === '0') end--;
  return digits.slice(0, end);
};
/** Rounds to the first `count` digits, half away from zero; a value that rounds to zero loses its sign. */
function rounded({ digits, scale, negative }, count) {
  let kept = withoutTrailingZeros(digits.slice(0, Math.max(0, count)));
  if (count >= 0 && count < digits.length && digits[count] >= '5') {
    const raised = (BigInt(digits.slice(0, count) || '0') + 1n).toString();
    if (raised.length > count) scale++;
    // Leading digits are never zero, so the raised number only grows at its front.
    kept = withoutTrailingZeros(raised);
  }
  return kept ? { digits: kept, scale, negative } : { digits: '', scale: 0, negative: false };
}

/** The offsets from the decimal point at which a group separator stands, for `count` integer digits. */
function groupOffsets(sizes, count) {
  const offsets = [];
  let index = 0,
    size = sizes[0] ?? 0,
    total = size;
  while (size > 0 && count > total) {
    offsets.push(total);
    if (index < sizes.length - 1) size = sizes[++index];
    total += size;
  }
  return offsets;
}
function grouped(whole, { group, sizes }) {
  let end = whole.length,
    text = '';
  for (const offset of groupOffsets(sizes, whole.length)) {
    text = group + whole.slice(whole.length - offset, end) + text;
    end = whole.length - offset;
  }
  return whole.slice(0, end) + text;
}
function fixedText({ digits, scale }, precision, part, grouping) {
  const whole = scale > 0 ? digits.slice(0, scale).padEnd(scale, '0') : '0';
  const fraction = ('0'.repeat(Math.max(0, -scale)) + digits.slice(Math.max(0, scale)))
    .slice(0, precision)
    .padEnd(precision, '0');
  return (grouping ? grouped(whole, part) : whole) + (precision ? part.decimal + fraction : '');
}

// The .NET patterns, by number: # the digits, - the negative sign, $ the currency symbol, % the percent symbol.
const NEGATIVE_NUMBER = ['(#)', '-#', '- #', '#-', '# -'];
const POSITIVE_CURRENCY = ['$#', '#$', '$ #', '# $'];
const NEGATIVE_CURRENCY = '($#)|-$#|$-#|$#-|(#$)|-#$|#-$|#$-|-# $|-$ #|# $-|$ #-|$ -#|#- $|($ #)|(# $)'.split('|');
const POSITIVE_PERCENT = ['# %', '#%', '%#', '% #'];
const NEGATIVE_PERCENT = ['-# %', '-#%', '-%#', '%-#', '%#-', '#-%', '#%-', '-% #', '# %-', '% #-', '% -#', '#- %'];
const filled = (pattern, text, symbol, sign) =>
  Array.from(pattern, (char) => {
    if (char === '#') return text;
    if (char === '-') return sign;
    return char === '$' || char === '%' ? symbol : char;
  }).join('');

function exponentText(value, letter, digits, sign, culture) {
  let prefix = sign ? culture.positiveSign : '';
  if (value < 0) prefix = culture.negativeSign;
  return letter + prefix + String(Math.abs(value)).padStart(digits, '0');
}
function scientificText(number, precision, letter, culture) {
  const value = rounded(number, precision + 1);
  const digits = value.digits.padEnd(precision + 1, '0');
  const mantissa = digits[0] + (precision ? culture.number.decimal + digits.slice(1) : '');
  const exponent = value.digits ? value.scale - 1 : 0;
  return (value.negative ? culture.negativeSign : '') + mantissa + exponentText(exponent, letter, 3, true, culture);
}
// The digits of a System.Decimal, the precision of G0.
const DECIMAL_DIGITS = 29;
function generalText(decimal, precision, letter, culture) {
  // G without a precision writes every digit the decimal stores, trailing zeros included.
  if (precision === null) {
    const text = decimal.toFixedString().replace('.', culture.number.decimal);
    return text.startsWith('-') ? culture.negativeSign + text.slice(1) : text;
  }
  const count = precision || DECIMAL_DIGITS;
  const value = rounded(digitsOf(decimal), count);
  const scientific = value.scale > count || value.scale < -3;
  const point = scientific ? 1 : value.scale;
  const whole = point > 0 ? value.digits.slice(0, point).padEnd(point, '0') : '0';
  const fraction = '0'.repeat(Math.max(0, -point)) + value.digits.slice(Math.max(0, point));
  const text = (value.negative ? culture.negativeSign : '') + whole + (fraction && culture.number.decimal + fraction);
  // The exponent letter follows the case of the format letter.
  const exponent = letter === 'g' ? 'e' : 'E';
  return scientific ? text + exponentText(value.scale - 1, exponent, 2, true, culture) : text;
}

function standardText(decimal, letter, precision, culture) {
  const number = digitsOf(decimal);
  const fixed = (part, shift = 0) => {
    const digits = precision ?? part.digits;
    const moved = number.digits ? { ...number, scale: number.scale + shift } : number;
    const value = rounded(moved, moved.scale + digits);
    return { value, text: (grouping) => fixedText(value, digits, part, grouping) };
  };
  switch (letter.toUpperCase()) {
    case 'N': {
      const { value, text } = fixed(culture.number);
      return value.negative
        ? filled(NEGATIVE_NUMBER[culture.number.negative], text(true), '', culture.negativeSign)
        : text(true);
    }
    case 'F': {
      const { value, text } = fixed(culture.number);
      return (value.negative ? culture.negativeSign : '') + text(false);
    }
    case 'C': {
      const { value, text } = fixed(culture.currency),
        { negative, positive, symbol } = culture.currency;
      const pattern = value.negative ? NEGATIVE_CURRENCY[negative] : POSITIVE_CURRENCY[positive];
      return filled(pattern, text(true), symbol, culture.negativeSign);
    }
    case 'P': {
      const { value, text } = fixed(culture.percent, 2),
        { negative, positive, symbol } = culture.percent;
      const pattern = value.negative ? NEGATIVE_PERCENT[negative] : POSITIVE_PERCENT[positive];
      return filled(pattern, text(true), symbol, culture.negativeSign);
    }
    case 'E':
      return scientificText(number, precision ?? 6, letter, culture);
    case 'G':
      return generalText(decimal, precision, letter, culture);
    // D, X and R are for integral and floating-point types: a decimal refuses them, as every other letter.
    default:
      throw invalidSpecifier();
  }
}

// ---- Custom formats
// One part of a custom format: an exponent, quoted text (to its end when it is not closed), an escaped character or one
// character.
const FORMAT_PART = new RegExp(['[Ee][+-]?0+', "'[^']*'?", '"[^"]*"?', String.raw`\\[^]?`, '[^]'].join('|'), 'g');
const EXPONENT = /^[Ee]([+-]?)(0+)$/;
/**
 * The sections of a custom format, each a list of { type, text }: '0', '#', '.', ',', '%', '‰', an exponent
 * ('E', with sign and digits) or literal text. Quoted and escaped text is literal, a `;` in it included.
 */
function customSections(format) {
  const sections = [[]];
  for (const [text] of format.matchAll(FORMAT_PART))
    if (text === ';') sections.push([]);
    else sections.at(-1).push(formatPart(text));
  return sections;
}
function formatPart(text) {
  const char = text[0];
  if ('0#.,%‰'.includes(char)) return { type: char, text };
  if (char === "'" || char === '"')
    return { type: 'text', text: text.slice(1, text.length > 1 && text.endsWith(char) ? -1 : undefined) };
  if (char === '\\') return { type: 'text', text: text.slice(1) };
  const exponent = EXPONENT.exec(text);
  return exponent
    ? { type: 'E', text, letter: char, sign: exponent[1], digits: exponent[2].length }
    : { type: 'text', text };
}
const isPlaceholder = ({ type }) => type === '0' || type === '#';
const SHIFTS = { '%': 2, '‰': 3 };
/** What a section's placeholders ask for: digit counts, the decimal point, grouping and scaling. */
function measuredSection(section) {
  const placeholders = section.filter(isPlaceholder);
  const count = placeholders.length;
  // Commas are named by the placeholders before them; one without any has no effect.
  const commas = [];
  let point = null,
    before = 0;
  for (const part of section) {
    if (isPlaceholder(part)) before++;
    else if (part.type === '.') point ??= before;
    else if (part.type === ',' && point === null && before > 0) commas.push(before);
  }
  point ??= count;
  // Commas directly before the decimal point divide by 1000 each; others between digits ask for group separators.
  const scaling = commas.filter((digits) => digits === point).length;
  const firstZero = placeholders.findIndex(({ type }) => type === '0'),
    lastZero = placeholders.findLastIndex(({ type }) => type === '0') + 1;
  return {
    count,
    point,
    // The integer digits always written, and the decimals always written.
    whole: firstZero >= 0 && firstZero < point ? point - firstZero : 0,
    decimals: Math.max(0, lastZero - point),
    grouping: commas.length > scaling,
    shift: section.reduce((shift, { type }) => shift + (SHIFTS[type] ?? 0), 0) - scaling * 3,
    scientific: section.some(({ type }) => type === 'E'),
  };
}
/** Writes the digits of a value into the placeholders of a section. */
class SectionWriter {
  constructor(layout, value, culture) {
    this.layout = layout;
    this.value = value;
    this.culture = culture;
    // The place of the next digit (1 the units, 0 and less the decimals), and the digits that come before the first
    // placeholder's own (written with it), negative for placeholders without a digit.
    this.position = layout.scientific ? layout.point : Math.max(value.scale, layout.point);
    this.extra = layout.scientific ? 0 : value.scale - layout.point;
    const { sizes } = culture.number;
    this.separators = new Set(
      layout.grouping ? groupOffsets(sizes, Math.max(layout.whole, this.position + Math.min(this.extra, 0))) : [],
    );
    this.used = 0;
    this.pointWritten = false;
    this.exponentWritten = false;
    this.out = '';
  }
  get left() {
    return this.used < this.value.digits.length;
  }
  digit(otherwise) {
    const digit = this.left ? this.value.digits[this.used++] : otherwise;
    this.write(digit);
  }
  write(digit) {
    this.out += digit;
    if (digit && this.position > 1 && this.separators.has(this.position - 1)) this.out += this.culture.number.group;
    this.position--;
  }
  placeholder() {
    if (this.extra < 0) {
      this.extra++;
      this.write(this.position <= this.layout.whole ? '0' : '');
    } else this.digit(this.position > -this.layout.decimals ? '0' : '');
  }
  point() {
    const { layout } = this;
    const needed = layout.decimals > 0 || (layout.point < layout.count && this.left);
    if (this.position !== 0 || this.pointWritten || !needed) return;
    this.out += this.culture.number.decimal;
    this.pointWritten = true;
  }
  exponent({ text, letter, digits, sign }) {
    const exponent = this.value.digits ? this.value.scale - this.layout.point : 0;
    // Only the first one is an exponent; a second one is literal text.
    this.out += this.exponentWritten
      ? text
      : exponentText(exponent, letter, Math.min(digits, 10), sign === '+', this.culture);
    this.exponentWritten = true;
  }
  part(part) {
    if (isPlaceholder(part) || part.type === '.') for (; this.extra > 0; this.extra--) this.digit('0');
    if (isPlaceholder(part)) this.placeholder();
    else if (part.type === '.') this.point();
    else if (part.type === '%') this.out += this.culture.percentSymbol;
    else if (part.type === '‰') this.out += this.culture.perMilleSymbol;
    else if (part.type === 'E') this.exponent(part);
    else if (part.type !== ',') this.out += part.text;
  }
}
function sectionText(section, layout, value, culture) {
  const writer = new SectionWriter(layout, value, culture);
  for (const part of section) writer.part(part);
  return writer.out;
}
function customText(decimal, format, culture) {
  const sections = customSections(format);
  // An absent or empty section falls back to the first one.
  const pick = (index) => (sections[index]?.length ? index : 0);
  const number = digitsOf(decimal);
  let index = 0;
  if (!number.digits) index = pick(2);
  else if (number.negative) index = pick(1);
  for (;;) {
    const layout = measuredSection(sections[index]);
    let value = number;
    if (number.digits) {
      const scale = number.scale + layout.shift;
      value = rounded({ ...number, scale }, layout.scientific ? layout.count : scale + layout.count - layout.point);
      // A value that rounds to zero is written by the section for zero.
      if (!value.digits && pick(2) !== index) {
        index = pick(2);
        continue;
      }
    }
    const text = sectionText(sections[index], layout, value, culture);
    // The second section states the sign itself.
    return value.negative && index === 0 ? culture.negativeSign + text : text;
  }
}

/** decimal.ToString(format, culture): a standard format (letter and up to two digits) or a custom one. */
export function formatNetNumber(value, format, culture = EN_US) {
  const decimal = NetDecimal.from(value);
  const standard = /^([A-Za-z])(\d{0,2})$/.exec(format || 'G');
  if (!standard) return customText(decimal, format, culture);
  return standardText(decimal, standard[1], standard[2] === '' ? null : Number(standard[2]), culture);
}

/** An amount as the en-US currency format writes it, with another currency symbol. */
export const formatEnglishCurrency = (value, symbol) =>
  formatNetNumber(value, 'C', { ...EN_US, currency: { ...EN_US.currency, symbol } });
