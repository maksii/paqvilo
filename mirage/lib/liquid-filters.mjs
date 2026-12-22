// Liquid filters with Power Pages semantics.
//
// The catalogue combines DotLiquid StandardFilters at SyntaxCompatibility.DotLiquid20 with
// the portal filters Power Pages registers after them (Adxstudio Filters, DateFilters,
// EnumerableFilters, MathFilters, TypeFilters, StringFilters, NumberFormatFilters,
// UrlFilters, SearchFilterOptionFilters, EntityListFilters) and the documented
// html_safe_escape. Portal registrations replace DotLiquid filters with the same name
// (default, round, ceil, floor, concat, where). Parameter handling follows DotLiquid's
// Strainer: IConvertible arguments are converted with Convert.ChangeType and other
// mismatches raise the .NET exception that renders as "Liquid error: ...".
import sanitize from 'sanitize-html';
import { parseFragment, serializeOuter } from 'parse5';
import { stripTrailingCharacter } from './text-scanning.mjs';
import { clockFunction, systemClock } from './runtime-clock.mjs';
import {
  LiquidError,
  NetDecimal,
  NetDouble,
  isNumber,
  isDate,
  numberKind,
  toNumber,
  changeType,
  netTypeName,
  toInt32,
  toNetDecimal,
  decimalAdd,
  decimalMultiply,
  decimalDivide,
  decimalModulo,
  formatNetDate,
  dateToNetString,
  parseNetDate,
  htmlEncode,
  htmlDecode,
  securityElementEscape,
  webUrlEncode,
  webUrlDecode,
  antiXssUrlEncode,
  httpUtilityUrlDecode,
  netRegex,
  netRegexReplace,
  safeTypeInsensitiveEqual,
  numberToNetString,
} from './liquid-dotnet.mjs';
import {
  LiquidHash,
  KeyValuePair,
  LiquidDrop,
  isEnumerable,
  toList,
  formatItem,
  isPlainObject,
  ownKey,
} from './liquid-engine.mjs';

// ---- Strainer signatures
/**
 * The parameter lists Power Pages' Strainer holds for each filter name: DotLiquid `master`
 * StandardFilters, then the Adxstudio classes in LiquidExtensions registration order (Filters,
 * DateFilters, EntityListFilters, EnumerableFilters, MathFilters, TypeFilters, StringFilters,
 * NumberFormatFilters, UrlFilters, SearchFilterOptionFilters), where a class replaces a name when
 * one of its methods has the same non-Context parameter count as an existing overload
 * (Strainer.Extend) and otherwise adds its overloads. One string per overload, in Strainer order:
 * `@context` is a Context parameter, `?` marks a parameter with a default value, and the first
 * other parameter is the filter input. LiquidContext.invokeFilter applies Strainer.Invoke's
 * argument-count rules with them; filters without an entry (json, html_safe_escape) are not checked.
 */
export const FILTER_SIGNATURES = Object.freeze({
  abs: ['@context, input'],
  add_query: ['url, parameterName, value'],
  all: ['input'],
  append: ['input, string'],
  at_least: ['@context, input, atLeast'],
  at_most: ['@context, input, atMost'],
  base: ['url'],
  base_currency: ['@context, value, format?'],
  base64_decode: ['input'],
  base64_encode: ['input'],
  base64_url_safe_decode: ['input'],
  base64_url_safe_encode: ['input'],
  batch: ['input, batchSize'],
  boolean: ['input'],
  capitalize: ['@context, input'],
  category_number: ['input, categoryNumber'],
  ceil: ['value'],
  compact: ['input'],
  concat: ['first, second'],
  currency: ['@context, input, languageTag?', '@context, value, record, attribute, format?'],
  current_sort: ['sortExpression, attribute'],
  date: ['@context, input, format'],
  date_add_days: ['date, value'],
  date_add_hours: ['date, value'],
  date_add_minutes: ['date, value'],
  date_add_months: ['date, value'],
  date_add_seconds: ['date, value'],
  date_add_years: ['date, value'],
  date_to_iso8601: ['date'],
  date_to_local: ['date'],
  date_to_rfc822: ['date'],
  date_to_utc: ['date'],
  date_to_xml_schema: ['date'],
  decimal: ['input'],
  decimals: ['number, decimals, culture?'],
  default: ['input, default'],
  divided_by: ['@context, input, operand'],
  downcase: ['input'],
  escape: ['input'],
  escape_once: ['input'],
  except: ['input, key, value'],
  file_size: ['value, precision?'],
  first: ['array'],
  floor: ['value'],
  format: ['number, format, culture?'],
  group_by: ['input, key'],
  h: ['input'],
  has_role: ['user, roleName'],
  host: ['url'],
  integer: ['input'],
  invariant_culture_decimal_value: ['number, decimals'],
  is_sitemap_ancestor: ['@context, url'],
  is_sitemap_current: ['@context, url'],
  join: ['input, glue?'],
  last: ['array'],
  liquid: ['@context, input'],
  lstrip: ['input'],
  map: ['enumerableInput, property'],
  max_decimals: ['number, decimals, culture?'],
  metafilters: ['entityList, query?, entityView?'],
  minus: ['@context, input, operand'],
  modulo: ['@context, input, operand'],
  newline_to_br: ['input'],
  order_by: ['input, key, direction?'],
  orderby: ['input, key, direction?'],
  paginate: ['input, index, count'],
  path: ['url'],
  path_and_query: ['url'],
  plus: ['@context, input, operand'],
  popular: ['input, pageSize, lang'],
  port: ['url'],
  prepend: ['input, string'],
  random: ['@context, input'],
  recent: ['input, pageSize, lang'],
  related: ['input, categoryIdString, pageSize'],
  remove: ['input, string'],
  remove_first: ['@context, input, string'],
  remove_query: ['url, parameterName'],
  replace: ['@context, input, string, replacement?'],
  replace_first: ['@context, input, string, replacement?'],
  reverse: ['input'],
  reverse_sort: ['sortDirection'],
  round: ['value, decimals?'],
  rstrip: ['input'],
  scheme: ['url'],
  search_filter_options: ['input'],
  select: ['input, key'],
  shuffle: ['@context, input'],
  size: ['input'],
  skip: ['input, count'],
  slice: ['@context, input, offset, length?'],
  sort: ['@context, input, property?'],
  sort_natural: ['input, property?'],
  split: ['input, pattern'],
  string: ['input'],
  strip: ['input'],
  strip_html: ['input'],
  strip_newlines: ['input'],
  take: ['input, count'],
  text_to_html: ['input, linkifyUrls?'],
  then_by: ['input, key, direction?'],
  thenby: ['input, key, direction?'],
  times: ['@context, input, operand'],
  top: ['input, pageSize, lang'],
  top_level: ['input, pageSize'],
  truncate: ['input, length?, truncateString?'],
  truncate_words: ['input, words?, truncateString?'],
  uniq: ['input'],
  upcase: ['input'],
  url_decode: ['input'],
  url_encode: ['input'],
  url_escape: ['input'],
  web_template: ['@context, input'],
  where: ['input, key, value'],
  xml_escape: ['input'],
});
export function createFilterSignatures(host = {}) {
  return host.filterRegistration === 'observed'
    ? {
        ...FILTER_SIGNATURES,
        currency: ['@context, value, record, attribute, format?'],
        // Recorded natively (power-pages-recorded-20261111 wrong-arg-count-slice; followup slice-no-argument):
        // the missing parameter of slice is reported as 'start'.
        slice: ['@context, input, start, length?'],
      }
    : FILTER_SIGNATURES;
}
// ---- Strainer parameter conversion
const isConvertible = (value) =>
  typeof value === 'string' || typeof value === 'boolean' || isNumber(value) || isDate(value);
function cannotConvert(value, target) {
  return new LiquidError(
    `Object of type '${netTypeName(value)}' cannot be converted to type '${target}'.`,
    'System.ArgumentException',
  );
}
/** Parameter of type System.String. */
function asString(value) {
  if (value == null || typeof value === 'string') return value ?? null;
  if (isConvertible(value)) return changeType(value, 'string');
  throw cannotConvert(value, 'System.String');
}
/** Parameter of type System.Int32 (null -> default(int) = 0). */
function asInt(value) {
  if (value == null) return 0;
  if (isConvertible(value)) return toInt32(value);
  throw cannotConvert(value, 'System.Int32');
}
/** Parameter of type System.Double. */
function asDouble(value) {
  if (value == null) return 0;
  if (typeof value === 'string') return toNumber(changeType(value, 'decimal'));
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (isNumber(value)) return toNumber(value);
  throw cannotConvert(value, 'System.Double');
}
/** Parameter of type System.Collections.IEnumerable. */
function asEnumerable(value) {
  if (value == null) return null;
  if (isEnumerable(value)) return toList(value);
  if (isConvertible(value))
    throw new LiquidError(
      `Invalid cast from '${netTypeName(value)}' to 'System.Collections.IEnumerable'.`,
      'System.InvalidCastException',
    );
  throw cannotConvert(value, 'System.Collections.IEnumerable');
}
/** Parameter of type System.Nullable<DateTime>. */
function asNullableDate(value) {
  if (value == null) return null;
  if (isDate(value)) return value;
  if (isConvertible(value))
    throw new LiquidError(
      `Invalid cast from '${netTypeName(value)}' to 'System.Nullable\`1[[System.DateTime, mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089]]'.`,
      'System.InvalidCastException',
    );
  throw cannotConvert(value, 'System.Nullable`1[System.DateTime]');
}
const isNullOrWhiteSpace = (value) => value == null || !String(value).trim();

// ---- Math (DotLiquid DoMathsOperation, DotLiquid20 string rules)
function integerResult(value, kindA, kindB) {
  if (!Number.isSafeInteger(value))
    throw new LiquidError('Arithmetic operation resulted in an overflow.', 'System.OverflowException');
  if (kindA === 'int' && kindB === 'int' && (value < -2147483648 || value > 2147483647))
    throw new LiquidError('Arithmetic operation resulted in an overflow.', 'System.OverflowException');
  return value;
}
function mathOperation(input, operand, operation) {
  if (input == null || operand == null) return null;
  const kindA = numberKind(input),
    kindB = numberKind(operand);
  if (!kindA || !kindB) {
    const symbol = { add: 'Add', subtract: 'Subtract', multiply: 'Multiply', divide: 'Divide', modulo: 'Modulo' }[
      operation
    ];
    throw new LiquidError(
      `The binary operator ${symbol} is not defined for the types '${netTypeName(input)}' and '${netTypeName(operand)}'.`,
      'System.InvalidOperationException',
    );
  }
  if (kindA === 'double' || kindB === 'double') {
    return doubleMathOperation(input, operand, operation);
  }
  if (kindA === 'decimal' || kindB === 'decimal') {
    return decimalMathOperation(input, operand, operation);
  }
  const a = Number(input),
    b = Number(operand);
  switch (operation) {
    case 'add':
      return integerResult(a + b, kindA, kindB);
    case 'subtract':
      return integerResult(a - b, kindA, kindB);
    case 'multiply':
      return integerResult(a * b, kindA, kindB);
    case 'divide':
      if (b === 0) throw new LiquidError('Attempted to divide by zero.', 'System.DivideByZeroException');
      return Math.trunc(a / b);
    default:
      if (b === 0) throw new LiquidError('Attempted to divide by zero.', 'System.DivideByZeroException');
      return a % b;
  }
}
function doubleMathOperation(input, operand, operation) {
  const a = toNumber(input),
    b = toNumber(operand);
  let result;
  if (operation === 'add') result = a + b;
  else if (operation === 'subtract') result = a - b;
  else if (operation === 'multiply') result = a * b;
  else if (operation === 'divide') result = a / b;
  else result = a % b;
  return new NetDouble(result);
}
function decimalMathOperation(input, operand, operation) {
  if (operation === 'add') return decimalAdd(input, operand);
  if (operation === 'subtract') return decimalAdd(input, operand, -1n);
  if (operation === 'multiply') return decimalMultiply(input, operand);
  if (operation === 'divide') return decimalDivide(input, operand);
  return decimalModulo(input, operand);
}
/** Math.Round(decimal, int) uses MidpointRounding.ToEven. */
function roundDecimal(value, decimals) {
  const decimal = NetDecimal.from(value);
  if (decimal.scale <= decimals) return decimal;
  const factor = 10n ** BigInt(decimal.scale - decimals);
  const quotient = decimal.mantissa / factor;
  const remainder = decimal.mantissa % factor;
  const twice = (remainder < 0n ? -remainder : remainder) * 2n;
  let rounded = quotient;
  if (twice > factor || (twice === factor && quotient % 2n !== 0n)) rounded += decimal.mantissa < 0n ? -1n : 1n;
  return new NetDecimal(rounded, decimals);
}
const toDecimalValue = (value) => toNetDecimal(value);
const decimalToInt = (decimal) => {
  const value = Number(decimal.toFixedString());
  if (value < -2147483648 || value > 2147483647)
    throw new LiquidError('Value was either too large or too small for an Int32.', 'System.OverflowException');
  return value;
};

// ---- Members used by where/except/group_by/order_by/select (EnumerableFilters.Get)
async function memberOf(item, key, context) {
  if (item == null || key == null) return null;
  if (item instanceof LiquidHash) return item.get(key) ?? null;
  if (isPlainObject(item) || item instanceof LiquidDrop) {
    const dot = key.indexOf('.');
    if (dot > 0 && dot < key.length - 1)
      return memberOf(await memberOf(item, key.slice(0, dot), context), key.slice(dot + 1), context);
    if (typeof item.liquidGet === 'function') return (await item.liquidGet(key, context)) ?? null;
    const property = ownKey(item, key);
    return property === undefined ? null : (item[property] ?? null);
  }
  return null;
}
/** object.Equals without conversion (EnumerableFilters.KeyEquals). */
function strictEquals(a, b) {
  if (a == null) return b == null;
  if (b == null) return false;
  if (isNumber(a) && isNumber(b)) return numberKind(a) === numberKind(b) && safeTypeInsensitiveEqual(a, b);
  if (isDate(a) && isDate(b)) return a.getTime() === b.getTime();
  return a === b;
}
/** Comparer<object>.Default ordering used by LINQ OrderBy. */
function compareForOrder(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (isNumber(a) && isNumber(b)) return Math.sign(toNumber(a) - toNumber(b));
  if (isDate(a) && isDate(b)) return Math.sign(a.getTime() - b.getTime());
  if (typeof a === 'string' && typeof b === 'string') return Math.sign(COLLATOR.compare(a, b));
  if (typeof a === 'boolean' && typeof b === 'boolean') return compareBooleans(a, b);
  if (typeof a === typeof b) return 0;
  throw new LiquidError('Failed to compare two elements in the array.', 'System.InvalidOperationException');
}
function compareBooleans(a, b) {
  if (a === b) return 0;
  return a ? 1 : -1;
}
const COLLATOR = new Intl.Collator('en-US', { sensitivity: 'variant' });
/**
 * StandardFilters.Sort/SortNatural at DotLiquid20: StringComparer.OrdinalIgnoreCase.Compare(object,
 * object) inside List.Sort. Strings compare ignoring case, characters ordinally, and values that are
 * not IComparable (hashes, arrays, drops) fail with List.Sort's "Failed to compare two elements".
 */
function sortCompare(a, b, characters) {
  if (a === b) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (typeof a === 'string' && typeof b === 'string') {
    const left = characters ? a : a.toUpperCase(),
      right = characters ? b : b.toUpperCase();
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  }
  const comparable = (item) => typeof item === 'string' || typeof item === 'boolean' || isNumber(item) || isDate(item);
  if (!comparable(a) || !comparable(b))
    throw new LiquidError('Failed to compare two elements in the array.', 'System.InvalidOperationException');
  return compareForOrder(a, b);
}
class OrderedList extends Array {}
async function orderBy(items, key, direction, context, previous) {
  const desc = /^(desc|descending)$/i.test(String(direction ?? ''));
  const keyed = [];
  for (const [index, item] of items.entries())
    keyed.push({ item, index, value: await memberOf(item, key, context), prior: previous?.get(item) });
  keyed.sort((x, y) => {
    if (x.prior !== undefined && y.prior !== undefined && x.prior !== y.prior) return x.prior - y.prior;
    const order = compareForOrder(x.value, y.value);
    return (desc ? -order : order) || x.index - y.index;
  });
  const result = OrderedList.from(keyed.map((entry) => entry.item));
  const ranks = new Map();
  let rank = -1,
    last;
  keyed.forEach((entry, index) => {
    const signature = `${entry.prior}|${index === 0 ? '' : compareForOrder(last.value, entry.value)}`;
    if (index === 0 || entry.prior !== last.prior || compareForOrder(last.value, entry.value) !== 0) rank++;
    ranks.set(entry.item, rank);
    last = entry;
    void signature; // NOSONAR: void is intentional here
  });
  result.ranks = ranks;
  return result;
}

// ---- URL helpers (Microsoft.Xrm.Portal UrlBuilder / QueryStringCollection)
const PLACEHOLDER = 'http://example.com';

function queryPairs(search) {
  const pairs = [];
  const query = search.startsWith('?') ? search.slice(1) : search;
  if (!query) return pairs;
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const index = pair.indexOf('=');
    if (index >= 0)
      pairs.push([httpUtilityUrlDecode(pair.slice(0, index)), httpUtilityUrlDecode(pair.slice(index + 1))]);
    else pairs.push([null, httpUtilityUrlDecode(pair)]);
  }
  return pairs;
}
function buildQuery(pairs) {
  // NameValueCollection groups values by case-insensitive key in first-seen order.
  const groups = [];
  for (const [key, value] of pairs) {
    const group = groups.find(
      (entry) => (entry.key ?? '').toLowerCase() === (key ?? '').toLowerCase() && (entry.key == null) === (key == null),
    );
    if (group) group.values.push(value);
    else groups.push({ key, values: [value] });
  }
  const parts = [];
  for (const group of groups) appendQueryGroup(parts, group);
  return parts.length ? `?${parts.join('&')}` : '';
}
function appendQueryGroup(parts, group) {
  for (const value of group.values) {
    if (group.key) parts.push(`${antiXssUrlEncode(group.key)}=${value == null ? '' : antiXssUrlEncode(value)}`);
    else parts.push(antiXssUrlEncode(value ?? ''));
  }
}
/**
 * add_query/remove_query: the query is rebuilt through QueryStringCollection (decoded, then
 * AntiXSS-encoded). Absolute input yields Uri.AbsoluteUri; relative input keeps its own
 * path text and fragment (portal navigation may prefix the result with "../").
 */
function rebuild(url, mutate, relativeResolution) {
  if (url == null) return null;
  const text = String(url);
  const hashIndex = text.indexOf('#');
  const fragment = hashIndex >= 0 ? text.slice(hashIndex) : '';
  const beforeHash = hashIndex >= 0 ? text.slice(0, hashIndex) : text;
  const queryIndex = beforeHash.indexOf('?');
  const path = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  const search = queryIndex >= 0 ? beforeHash.slice(queryIndex) : '';
  try {
    const query = buildQuery(mutate(queryPairs(search)));
    if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
      const parsed = new URL(text);
      return `${parsed.origin}${parsed.pathname}${query}${parsed.hash}`;
    }
    if (relativeResolution === 'root' && !path.startsWith('//')) {
      const resolved = new URL(path || '/', 'http://localhost/');
      return `${resolved.pathname}${query}`;
    }
    return `${path}${query}${fragment}`;
  } catch {
    return text;
  }
}
const portOf = (url) => {
  if (url.port) return Number(url.port);
  return { 'http:': 80, 'https:': 443, 'ftp:': 21 }[url.protocol] ?? -1;
};

// ---- Text helpers
/**
 * Simple (single-character) uppercase mappings of UnicodeData.txt for the code points whose full uppercase form is
 * longer than one character and which have one: U+1F80..U+1F87, U+1F90..U+1F97 and U+1FA0..U+1FA7 map to +8, and
 * U+1FB3, U+1FC3, U+1FF3 map to U+1FBC, U+1FCC, U+1FFC. The other such characters (ß, ŉ, ǰ, ΐ, ΰ, և, ᾲ, ...) have no
 * simple uppercase mapping. Recorded natively: upcase-iota-1f80, upcase-iota-1f97, upcase-iota-1fc3,
 * upcase-iota-1ff3 (power-pages-recorded-20261111-casemap), upcase-ypogegrammeni-alpha (followup, 'ᾳ' gives 'ᾼ').
 */
const SIMPLE_UPPER_MULTI = Object.freeze(
  new Map([
    ...[0x1f80, 0x1f90, 0x1fa0].flatMap((start) =>
      Array.from({ length: 8 }, (_, offset) => [start + offset, start + offset + 8]),
    ),
    [0x1fb3, 0x1fbc],
    [0x1fc3, 0x1fcc],
    [0x1ff3, 0x1ffc],
  ]),
);
/**
 * Power Pages (observed runtime) uppercase mapping, one code point at a time, as .NET invariant casing does: the
 * full uppercase form when it is one character, else the simple mapping, else the character unchanged.
 * Recorded natively: upcase-sharp-s and upcase-ligature-fi keep the characters whose uppercase form is more than
 * one character (power-pages-recorded-20261111 upcase-sharp-s; followup upcase-ligature-fi, capitalize-sharp-s);
 * upcase-no-simple-1fb2, upcase-no-simple-0149 and upcase-no-simple-0390 (casemap) keep the characters without one.
 */
function nativeUpper(text) {
  return [...text]
    .map((character) => {
      const upper = character.toUpperCase();
      if ([...upper].length === 1) return upper;
      const simple = SIMPLE_UPPER_MULTI.get(character.codePointAt(0));
      return simple === undefined ? character : String.fromCodePoint(simple);
    })
    .join('');
}
/**
 * Lowercase per code point without the final-sigma context rule. Recorded natively: downcase-greek-capital-sigma
 * ('ΟΔΟΣ' gives 'οδοσ'); downcase-dotted-capital-i ('İ' gives 'i'): the first character of the full lowercase
 * form is the simple mapping, the only unconditional multi-character lowercase mapping being U+0130.
 */
function nativeLower(text) {
  return [...text].map((character) => [...character.toLowerCase()][0]).join('');
}
/** TextInfo.ToTitleCase (en-US): words in all capitals are kept. */
function toTitleCase(input, native = false) {
  return input.replace(/[\p{L}\p{Mn}\p{Nd}']+/gu, (word) => {
    if (word === word.toUpperCase() && /\p{L}/u.test(word)) return word;
    if (native) {
      // Recorded natively: capitalize-two-words ('hello big world' gives 'Hello Big World'), capitalize-ascii.
      const [head] = [...word];
      return nativeUpper(head) + nativeLower(word.slice(head.length));
    }
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  });
}
/** Adxstudio SimpleHtmlFormatter (text_to_html). */
function simpleHtml(input, linkify = true, lineBreak = '<br />') {
  let text = htmlEncode(input);
  if (linkify)
    text = text.replace(/http(s?):\/\/\S+[/\p{L}\p{Mn}\p{Nd}\p{Pc}]/giu, (match) => {
      try {
        const url = new URL(match);
        return `<a href="${htmlEncode(url.href)}" rel="nofollow">${htmlEncode(url.href)}</a>`;
      } catch {
        return match;
      }
    });
  return text
    .split(/\r\n\r\n|\n\n/)
    .filter((block) => block !== '')
    .map((block) => `<p>${block.replaceAll('\r\n', lineBreak).replaceAll('\n', lineBreak)}</p>`)
    .join('');
}
/** Adxstudio FileSize.ToString(precision). */
function fileSize(value, precision) {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  const bytes = Math.max(0, Math.trunc(toNumber(value)));
  let pow = Math.floor((bytes > 0 ? Math.log(bytes) : 0) / Math.log(1024));
  pow = Math.min(pow, units.length - 1);
  const scaled = bytes / 1024 ** pow;
  return `${pow === 0 ? scaled.toFixed(0) : scaled.toFixed(precision)} ${units[pow]}`;
}
/** decimal.ToString("N<decimals>", en-US) with AwayFromZero midpoint formatting. */
function formatN(value, decimals) {
  const decimal = NetDecimal.from(value);
  const scaled =
    decimal.scale > decimals
      ? (() => {
          const factor = 10n ** BigInt(decimal.scale - decimals);
          let q = decimal.mantissa / factor;
          const r = decimal.mantissa % factor;
          if ((r < 0n ? -r : r) * 2n >= factor) q += decimal.mantissa < 0n ? -1n : 1n;
          return new NetDecimal(q, decimals);
        })()
      : new NetDecimal(decimal.mantissa * 10n ** BigInt(decimals - decimal.scale), decimals);
  const text = scaled.toFixedString();
  const negative = text.startsWith('-');
  const [whole, fraction] = text.replace('-', '').split('.');
  const groups = [];
  for (let end = whole.length; end > 0; end -= 3) groups.push(whole.slice(Math.max(0, end - 3), end));
  const grouped = groups.reverse().join(','); // NOSONAR: retain in-place receiver mutation and ordering
  const sign = negative ? '-' : '',
    suffix = fraction ? '.' + fraction : '';
  return sign + grouped + suffix;
}
/** .NET numeric format strings used by the `format` filter (subset: N/F/C/P/D and custom 0/#). */
function formatNumberString(value, format) {
  const decimal = NetDecimal.from(value);
  const m = /^([NnFfCcPpDd])(\d*)$/.exec(format ?? '');
  if (m) return formatStandardNumber(decimal, m);
  if (/^[0#,.]+$/.test(format ?? '')) return formatCustomNumber(decimal, format);
  throw new LiquidError('Format specifier was invalid.', 'System.FormatException');
}
function formatStandardNumber(decimal, match) {
  let precision;
  if (match[2] === '') precision = /[Dd]/.test(match[1]) ? 0 : 2;
  else precision = Number(match[2]);
  if (/[Nn]/.test(match[1])) return formatN(decimal, precision);
  if (/[Ff]/.test(match[1])) return formatN(decimal, precision).replaceAll(',', '');
  if (/[Cc]/.test(match[1])) {
    const text = formatN(decimal, precision);
    return text.startsWith('-') ? `($${text.slice(1)})` : `$${text}`;
  }
  if (/[Pp]/.test(match[1])) return `${formatN(decimalMultiply(decimal, 100), precision)} %`;
  return String(Math.trunc(decimal.valueOf())).padStart(precision, '0');
}
function formatCustomNumber(decimal, format) {
  const [, fractionPattern = ''] = format.split('.');
  const required = (fractionPattern.match(/0/g) ?? []).length;
  const optional = (fractionPattern.match(/#/g) ?? []).length;
  let text = formatN(decimal, required + optional);
  if (!format.includes(',')) text = text.replaceAll(',', '');
  if (optional) {
    const [whole, fraction = ''] = text.split('.');
    const trimmed = fraction.slice(0, required) + stripTrailingCharacter(fraction.slice(required), '0');
    text = trimmed ? `${whole}.${trimmed}` : whole;
  }
  return text;
}

// ---- html_safe_escape: closest local equivalent of the managed HTML sanitizer.
function sanitizeHtml(input, { htmlSafeInput } = {}) {
  return sanitize(String(input), {
    allowedTags: [...sanitize.defaults.allowedTags, 'img', ...(htmlSafeInput === 'observed' ? ['input'] : [])],
    allowedEmptyAttributes: [
      ...sanitize.defaults.allowedEmptyAttributes,
      ...(htmlSafeInput === 'observed' ? ['disabled'] : []),
    ],
    allowedAttributes: {
      '*': ['class', 'id', 'title', 'lang', 'dir', 'style', 'aria-*', 'data-*'],
      a: ['href', 'name', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height', 'loading'],
      ...(htmlSafeInput === 'observed' ? { input: ['type', 'value', 'disabled'] } : {}),
      td: ['colspan', 'rowspan', 'headers'],
      th: ['colspan', 'rowspan', 'scope', 'headers'],
      ol: ['start', 'reversed', 'type'],
      li: ['value'],
    },
    nonTextTags: ['script', 'style', 'textarea', 'option', 'iframe', 'object', 'embed', 'applet', 'frame', 'frameset'],
    allowedSchemes: ['http', 'https', 'ftp', 'mailto', 'tel'],
    allowedStyles: {
      '*': {
        color: [/^(?:#[\da-f]{3,8}|[a-z]+|(?:rgb|rgba|hsl|hsla)\([\d\s.,%+-]+\))$/i],
        'background-color': [/^(?:#[\da-f]{3,8}|[a-z]+|(?:rgb|rgba|hsl|hsla)\([\d\s.,%+-]+\))$/i],
        'font-family': [/^[\p{L}\p{N}\s,'"-]+$/u],
        'font-size': [/^(?:\d+(?:\.\d+)?(?:px|em|rem|%|pt)|[a-z-]+)$/i],
        'font-weight': [/^(?:normal|bold|bolder|lighter|[1-9]00)$/i],
        'font-style': [/^(?:normal|italic|oblique)$/i],
        'text-align': [/^(?:left|right|center|justify|start|end)$/i],
        'text-decoration': [/^[a-z -]+$/i],
        'white-space': [/^(?:normal|nowrap|pre|pre-wrap|pre-line|break-spaces)$/i],
        'vertical-align': [/^[a-z-]+$/i],
      },
    },
  });
}

function htmlVoidSerialization(markup) {
  // Parse already-sanitized output to find real tag tokens. Attributes containing
  // '/>' remain data, and only void tags change serialization.
  const replacements = [],
    voidTags = new Set(['img', 'br', 'hr', 'area', 'base', 'basefont', 'input', 'link', 'meta', 'col']);
  const visit = (node) => {
    if (voidTags.has(node.tagName) && node.sourceCodeLocation?.startTag) {
      const location = node.sourceCodeLocation.startTag;
      // The hosted sanitizer escapes greater-than signs inside attribute values.
      const value = serializeOuter(node).replace(/"[^"]*"/g, (attribute) => attribute.replaceAll('>', '&gt;'));
      replacements.push({ start: location.startOffset, end: location.endOffset, value });
    }
    for (const child of node.childNodes ?? []) visit(child);
    if (node.content) visit(node.content);
  };
  visit(parseFragment(markup, { sourceCodeLocationInfo: true }));
  for (const replacement of replacements.toSorted((a, b) => b.start - a.start))
    markup = markup.slice(0, replacement.start) + replacement.value + markup.slice(replacement.end);
  return markup;
}

// ---- json output contract:
// - a value from a user or request root (the values the platform HTML-encodes on output) passes
//   through verbatim: untrimmed, unquoted, unescaped ('-', ' - ', '"-"', '[]', 'true', '1.50', '01');
//   the output is then HTML-encoded like other request output;
// - other strings lose their surrounding whitespace and are wrapped in double quotes without any
//   escaping: a capture holding only the line breaks DotLiquid20 whitespace control leaves renders
//   "", a stored " " renders "", and a multi-line text keeps its inner double quotes, raw newlines
//   and tabs (no backslash);
// - a DateTime input is written as its plain output text, unquoted ("8/27/2025 12:00:00 AM", as
//   `{{ value }}` writes it): a hosted web template's `"{{ row.<DateTime column> | json }}"` rendered that
//   text inside its own quotes (signed in, en-US);
// - other values are written like Json.NET defaults: nil as null, booleans and numbers as JSON, nested
//   arrays and objects (a DateTime inside them as an ISO date, not observed hosted); a self-referencing
//   graph raises Json.NET's loop error.
// Json.NET also escapes NEL, LINE SEPARATOR and PARAGRAPH SEPARATOR.
const JSON_EXTRA_ESCAPES = new RegExp(`[${String.fromCodePoint(0x85, 0x2028, 0x2029)}]`, 'g');
const jsonString = (text) =>
  JSON.stringify(text).replace(
    JSON_EXTRA_ESCAPES,
    (char) => String.raw`\u${char.codePointAt(0).toString(16).padStart(4, '0')}`,
  );
function jsonDate(date) {
  const iso = date.toISOString();
  return iso.endsWith('.000Z') ? `${iso.slice(0, -5)}Z` : iso;
}
function jsonSerialize(value, seen, property = null) {
  if (value == null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (isNumber(value)) return numberToNetString(value);
  if (isDate(value)) return jsonString(jsonDate(value));
  if (typeof value === 'string') return jsonString(value);
  if (typeof value !== 'object') return 'null';
  if (seen.has(value)) {
    const propertyMessage = property ? " for property '" + property + "'" : '';
    throw new LiquidError(
      'Self referencing loop detected' + propertyMessage + '.',
      'Newtonsoft.Json.JsonSerializationException',
    );
  }
  seen.add(value);
  try {
    return serializeComplexValue(value, seen);
  } finally {
    seen.delete(value);
  }
}
function serializeComplexValue(value, seen) {
  if (Array.isArray(value)) return `[${value.map((item) => jsonSerialize(item, seen)).join(',')}]`;
  if (value instanceof KeyValuePair)
    return `{"Key":${jsonString(String(value.key))},"Value":${jsonSerialize(value.value, seen, 'Value')}}`;
  let entries;
  if (value instanceof LiquidHash) entries = [...value.entries()];
  else if (value instanceof LiquidDrop) entries = [];
  else
    entries = Object.entries(value).filter(
      ([key, item]) => !key.startsWith('__') && typeof item !== 'function' && item !== undefined,
    );
  const serializedEntries = entries
    .map(([key, item]) => jsonString(String(key)) + ':' + jsonSerialize(item, seen, key))
    .join(',');
  return '{' + serializedEntries + '}';
}

function sliceString(input, start, len) {
  let s = start,
    l = len;
  if (s > input.length) return null;
  if (s < 0) {
    s += input.length;
    if (s < 0) {
      l = Math.max(0, l + s);
      s = 0;
    }
  }
  if (s + l > input.length) l = input.length - s;
  return input.substr(s, l);
}

function sliceEnumerable(input, start, len) {
  const list = toList(input);
  let skip = start,
    take = len;
  if (start < 0) {
    if (Math.abs(start) < list.length) skip = list.length + start;
    else {
      skip = 0;
      take = list.length + start + len;
    }
  }
  return list.slice(skip, skip + Math.max(0, take));
}

// These preserve the platform's text transformation; they are not an HTML sanitizer.
function stripHtmlBlocks(text, preserveScript = false) {
  // ASCII folding preserves UTF-16 offsets (full Unicode lowercasing can expand a character).
  const folded = text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const blocks = [
    ...(!preserveScript ? [{ open: '<script', close: '</script>', end: -2 }] : []),
    { open: '<!--', close: '-->', end: -2 },
    { open: '<style', close: '</style>', end: -2 },
  ];
  const parts = [];
  let cursor = 0;
  let search = 0;
  while (search < text.length) {
    const start = folded.indexOf('<', search);
    if (start < 0) break;
    const block = blocks.find((item) => folded.startsWith(item.open, start));
    search = start + 1;
    if (!block || block.end === -1) continue;
    if (block.end < start + block.open.length) block.end = folded.indexOf(block.close, start + block.open.length);
    if (block.end < 0) continue;
    parts.push(text.slice(cursor, start));
    cursor = block.end + block.close.length;
    search = cursor;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

function stripHtmlTags(text) {
  const parts = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf('<', cursor);
    if (start < 0) break;
    const end = text.indexOf('>', start + 1);
    if (end < 0) break;
    parts.push(text.slice(cursor, start));
    cursor = end + 1;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

function* searchFilterValues(text) {
  for (const segment of text.split(';')) {
    let start = 0;
    while (segment[start] === ':') start++;
    const colon = segment.indexOf(':', start + 1);
    if (colon < 0 || colon === segment.length - 1) continue;
    const raw = segment.slice(colon + 1);
    // The old greedy whitespace prefix backtracked one code unit for an all-whitespace value.
    const value = raw.trimStart() || raw.slice(-1);
    yield value.replaceAll(' ', '');
  }
}

// ---- Filter catalogue
function validateObservedTimes(input, operand) {
  const stringArray = Array.isArray(input) && input.length > 0 && input.every((item) => typeof item === 'string');
  if ((numberKind(input) === 'int' && typeof operand === 'string') || (stringArray && numberKind(operand) === 'int'))
    throw new LiquidError('Parameter count mismatch.', 'System.Reflection.TargetParameterCountException');
  if (stringArray && numberKind(operand) === 'decimal')
    throw new LiquidError(
      "Unable to cast object of type 'System.String[]' to type 'System.IConvertible'.",
      'System.InvalidCastException',
    );
}

/** `this` is the LiquidContext for every filter. */
// The currency of each culture the portal ships resources for (liquid-resx.mjs) and of en-US. currency(value, tag) formats
// in these cultures; a culture outside the table is refused. Keys are lowercase, as .NET culture names compare.
const CULTURE_CURRENCIES = new Map(
  Object.entries({
    'en-US': 'USD',
    'bg-BG': 'BGN',
    'ca-ES': 'EUR',
    'cs-CZ': 'CZK',
    'da-DK': 'DKK',
    'de-DE': 'EUR',
    'el-GR': 'EUR',
    'es-ES': 'EUR',
    'et-EE': 'EUR',
    'eu-ES': 'EUR',
    'fi-FI': 'EUR',
    'fr-FR': 'EUR',
    'gl-ES': 'EUR',
    'hi-IN': 'INR',
    'hr-HR': 'EUR',
    'hu-HU': 'HUF',
    'id-ID': 'IDR',
    'it-IT': 'EUR',
    'ja-JP': 'JPY',
    'kk-KZ': 'KZT',
    'ko-KR': 'KRW',
    'lt-LT': 'EUR',
    'lv-LV': 'EUR',
    'ms-MY': 'MYR',
    'nb-NO': 'NOK',
    'nl-NL': 'EUR',
    'pl-PL': 'PLN',
    'pt-BR': 'BRL',
    'pt-PT': 'EUR',
    'ro-RO': 'RON',
    'ru-RU': 'RUB',
    'sk-SK': 'EUR',
    'sl-SI': 'EUR',
    'sr-Cyrl-CS': 'CSD',
    'sr-Cyrl-RS': 'RSD',
    'sr-Latn-CS': 'CSD',
    'sr-Latn-RS': 'RSD',
    'sv-SE': 'SEK',
    'th-TH': 'THB',
    'tr-TR': 'TRY',
    'uk-UA': 'UAH',
    'vi-VN': 'VND',
    'zh-CN': 'CNY',
    'zh-HK': 'HKD',
    'zh-TW': 'TWD',
  }).map(([culture, code]) => [culture.toLowerCase(), code]),
);

/** The number a currency filter formats: a number, or a numeric string (currency symbols and spaces ignored); null otherwise. */
function currencyAmount(input) {
  if (isNumber(input)) return Number(input);
  try {
    return toNetDecimal(String(input).replaceAll(/[$\s]/g, '')).valueOf();
  } catch {
    return null;
  }
}

/** currency(value, tag) for a culture: the culture's currency pattern from Intl, as the .NET CultureInfo lookup refuses an unknown culture. */
function currencyInCulture(input, tag) {
  const currency = CULTURE_CURRENCIES.get(tag.toLowerCase());
  if (!currency)
    throw new LiquidError(
      `Culture is not supported.\r\nParameter name: name\r\nActual value was ${tag}.`,
      'System.Globalization.CultureNotFoundException',
    );
  const amount = currencyAmount(input);
  if (amount === null) return formatItem(input);
  return new Intl.NumberFormat(tag, { style: 'currency', currency }).format(amount);
}

export function createFilters(host = {}) {
  // host.clock is the runtime clock (wall time when absent): the date filter's now and today, and time-only values.
  const clock = clockFunction(host.clock ?? systemClock);
  const filters = {
    // ---- DotLiquid StandardFilters (DotLiquid20)
    size: (input) => {
      if (typeof input === 'string') return input.length;
      if (isEnumerable(input)) return toList(input).length;
      return 0;
    },
    slice(input, offset, length = 1) {
      const start = asInt(offset),
        len = asInt(length ?? 1);
      if (typeof input === 'string') return sliceString(input, start, len);
      if (isEnumerable(input)) return sliceEnumerable(input, start, len);
      return input;
    },
    downcase: (input) => {
      const s = asString(input);
      if (s == null) return s;
      return host.runtimeCompatibility === 'observed' ? nativeLower(s) : s.toLowerCase();
    },
    upcase: (input) => {
      const s = asString(input);
      if (s == null) return s;
      return host.runtimeCompatibility === 'observed' ? nativeUpper(s) : s.toUpperCase();
    },
    url_encode: (input) => {
      const s = asString(input);
      return s == null ? s : webUrlEncode(s);
    },
    url_decode: (input) => {
      const s = asString(input);
      return s == null ? s : webUrlDecode(s);
    },
    capitalize: (input) => {
      const s = asString(input);
      return isNullOrWhiteSpace(s) ? s : toTitleCase(s, host.runtimeCompatibility === 'observed');
    },
    escape: (input) => {
      const s = asString(input);
      return s == null || s === '' ? s : htmlEncode(s);
    },
    // StandardFilters.H: alias of Escape (documented by Power Pages as "h").
    h: (input) => {
      const s = asString(input);
      return s == null || s === '' ? s : htmlEncode(s);
    },
    escape_once: (input) => {
      const s = asString(input);
      if (host.escapeOnce === 'passthrough') return s;
      return s == null || s === '' ? s : htmlEncode(htmlDecode(s));
    },
    truncate(input, length = 50, truncateString = '...') {
      const s = asString(input);
      if (s == null || s === '') return s;
      const max = arguments.length > 1 ? asInt(length) : 50;
      const tail = arguments.length > 2 ? (asString(truncateString) ?? '') : '...';
      if (max < 0) return tail;
      const keep = max - tail.length;
      if (s.length > max) {
        const end = Math.max(0, keep);
        return s.slice(0, end) + tail;
      }
      return s;
    },
    truncate_words(input, words = 15, truncateString = '...') {
      const s = asString(input);
      if (s == null || s === '') return s;
      const count = arguments.length > 1 ? asInt(words) : 15;
      const tail = arguments.length > 2 ? (asString(truncateString) ?? '') : '...';
      if (count <= 0) return tail;
      const list = s.split(' ');
      return list.length > count ? list.slice(0, count).join(' ') + tail : s;
    },
    split(input, pattern) {
      const s = asString(input);
      if (isNullOrWhiteSpace(s)) return [s];
      const separator = asString(pattern);
      if (separator == null || separator === '') return [...s];
      return s.split(separator).filter((part) => part !== '');
    },
    strip_html: (input) => {
      const s = asString(input);
      if (isNullOrWhiteSpace(s)) return s;
      return stripHtmlTags(stripHtmlBlocks(s, host.stripHtmlScriptText === 'preserve'));
    },
    strip: (input) => {
      const s = asString(input);
      return s == null ? s : s.trim();
    },
    lstrip: (input) => {
      const s = asString(input);
      return s == null ? s : s.trimStart();
    },
    rstrip: (input) => {
      const s = asString(input);
      return s == null ? s : s.trimEnd();
    },
    strip_newlines: (input) => {
      const s = asString(input);
      return isNullOrWhiteSpace(s) ? s : s.replace(/\r?\n/g, '');
    },
    join(input, glue = ' ') {
      const list = asEnumerable(input);
      if (list == null) return null;
      const separator = arguments.length > 1 ? (asString(glue) ?? '') : ' ';
      return list.map(formatItem).join(separator);
    },
    sort(input, property) {
      if (input == null) return null;
      const list = isEnumerable(input) ? [...toList(input)].flat(Infinity) : [input];
      const key = asString(property);
      // A string input sorts its characters, which compare ordinally (char.CompareTo).
      const characters = typeof input === 'string';
      const value = (item) => {
        if (!key) return item;
        if (item instanceof LiquidHash) return item.get(key);
        if (isPlainObject(item)) return item[ownKey(item, key) ?? key];
        return null;
      };
      return list
        .map((item, index) => ({ item, index }))
        .sort((x, y) => sortCompare(value(x.item), value(y.item), characters) || x.index - y.index)
        .map((entry) => entry.item);
    },
    sort_natural(input, property) {
      return filters.sort.call(this, input, property);
    },
    async map(input, property) {
      const list = asEnumerable(input);
      if (list == null) return null;
      const key = asString(property);
      const result = [];
      for (const item of list) result.push(await memberOf(item, key, this));
      return result;
    },
    replace(input, search, replacement = '') {
      const s = asString(input),
        pattern = asString(search);
      if (s == null || s === '' || pattern == null || pattern === '') return s;
      return netRegexReplace(s, pattern, asString(replacement) ?? '');
    },
    replace_first(input, search, replacement = '') {
      const s = asString(input),
        pattern = asString(search);
      if (s == null || s === '' || pattern == null || pattern === '') return s;
      return netRegexReplace(s, pattern, asString(replacement) ?? '', { first: true });
    },
    remove(input, search) {
      const s = asString(input);
      if (isNullOrWhiteSpace(s)) return s;
      const pattern = asString(search);
      if (pattern == null || pattern === '')
        throw new LiquidError(
          'String cannot be of zero length.\r\nParameter name: oldValue',
          'System.ArgumentException',
        );
      return s.split(pattern).join('');
    },
    remove_first(input, search) {
      const s = asString(input);
      if (isNullOrWhiteSpace(s)) return s;
      return filters.replace_first.call(this, s, search, '');
    },
    // master: $"{input}{@string}" and $"{@string}{input}" (nil renders as nothing).
    append(input, value) {
      if (host.runtimeCompatibility === 'observed' && input == null) return null;
      const s = asString(input) ?? '';
      return s + (asString(value) ?? '');
    },
    prepend(input, value) {
      if (host.runtimeCompatibility === 'observed' && input == null) return null;
      const s = asString(input) ?? '';
      return (asString(value) ?? '') + s;
    },
    newline_to_br: (input) => {
      const s = asString(input);
      return isNullOrWhiteSpace(s)
        ? s
        : s.replace(/(\r?\n)/g, (newline) => (host.htmlVoidSerialization === 'html' ? '<br>' : '<br />') + newline);
    },
    date(input, format) {
      if (input == null) return null;
      const pattern = asString(format);
      if (isDate(input)) return isNullOrWhiteSpace(pattern) ? dateToNetString(input) : formatNetDate(input, pattern);
      const value = formatItem(input);
      let date;
      if (/^(now|today)$/i.test(value)) {
        date = new Date(clock());
        if (isNullOrWhiteSpace(pattern)) return dateToNetString(date);
      } else {
        date = parseNetDate(value, { clock });
        if (!date) return value;
      }
      if (isNullOrWhiteSpace(pattern)) return value;
      return formatNetDate(date, pattern);
    },
    first(input) {
      const list = asEnumerable(input);
      return list == null ? null : (list[0] ?? null);
    },
    last(input) {
      const list = asEnumerable(input);
      return list == null ? null : (list.at(-1) ?? null);
    },
    plus(input, operand) {
      // DotLiquid20: a string input concatenates (string.Concat uses object.ToString()).
      if (typeof input === 'string') return input + netToString(operand);
      if (host.filterErrors === 'observed' && numberKind(input) === 'int' && typeof operand === 'string')
        throw new LiquidError('Parameter count mismatch.', 'System.Reflection.TargetParameterCountException');
      return mathOperation(input, operand, 'add');
    },
    minus(input, operand) {
      if (host.filterErrors === 'observed' && typeof input === 'string' && numberKind(operand) === 'int')
        throw new LiquidError('Parameter count mismatch.', 'System.Reflection.TargetParameterCountException');
      if (host.filterErrors === 'observed' && typeof input === 'string' && numberKind(operand) === 'decimal')
        return mathOperation(toNetDecimal(input), operand, 'subtract');
      return mathOperation(input, operand, 'subtract');
    },
    times(input, operand) {
      if (host.timesDispatch === 'observed') {
        if (numberKind(input) === 'decimal' && typeof operand === 'string')
          return mathOperation(input, toNetDecimal(operand), 'multiply');
        validateObservedTimes(input, operand);
      }
      // An observed portal can opt into decimal string conversion without changing
      // the pinned DotLiquid20 string repetition and operator contracts elsewhere.
      if (host.decimalStringMultiply === 'convert' && typeof input === 'string' && numberKind(operand) === 'decimal')
        return mathOperation(toNetDecimal(input), operand, 'multiply');
      if (typeof input === 'string' && numberKind(operand) && numberKind(operand) !== 'decimal')
        return Array.from({ length: Math.max(0, Number(operand)) }, () => input);
      return mathOperation(input, operand, 'multiply');
    },
    divided_by(input, operand) {
      if (
        host.filterErrors === 'observed' &&
        numberKind(input) === 'int' &&
        numberKind(operand) === 'int' &&
        asInt(operand) === 0
      )
        throw new LiquidError(
          'Exception has been thrown by the target of an invocation.',
          'System.Reflection.TargetInvocationException',
        );
      if (host.filterErrors === 'observed' && numberKind(input) === 'int' && typeof operand === 'string')
        throw new LiquidError('Parameter count mismatch.', 'System.Reflection.TargetParameterCountException');
      if (
        host.filterErrors === 'observed' &&
        numberKind(input) &&
        toNumber(input) !== 0 &&
        (numberKind(input) === 'decimal' || numberKind(operand) === 'decimal') &&
        numberKind(operand) &&
        toNumber(operand) === 0
      )
        return new NetDouble(toNumber(input) / toNumber(operand));
      return mathOperation(input, operand, 'divide');
    },
    modulo: (input, operand) => mathOperation(input, operand, 'modulo'),
    uniq(input) {
      if (input == null) return null;
      const list = isEnumerable(input) ? [...toList(input)].flat(Infinity) : [input];
      const result = [];
      for (const item of list)
        if (!result.some((existing) => strictEquals(existing, item) || existing === item)) result.push(item);
      return result;
    },
    abs(input) {
      const parsed = Number(String(formatItem(input)).replaceAll(',', ''));
      return Number.isFinite(parsed) ? Math.abs(parsed) : 0;
    },
    at_least(input, minimum) {
      const n = Number(formatItem(input)),
        min = Number(formatItem(minimum));
      return Number.isFinite(n) && Number.isFinite(min) ? Math.max(n, min) : input;
    },
    at_most(input, maximum) {
      const n = Number(formatItem(input)),
        max = Number(formatItem(maximum));
      return Number.isFinite(n) && Number.isFinite(max) ? Math.min(n, max) : input;
    },
    compact(input) {
      if (input == null) return null;
      const list = isEnumerable(input) ? [...toList(input)].flat(Infinity) : [input];
      return list.filter((item) => item != null);
    },
    reverse(input) {
      if (input == null || typeof input === 'string') return input;
      // Recorded natively (observed runtime): an array comes back in its original order, so the reverse filter
      // does nothing; only the for-loop `reversed` parameter reverses. Evidence: power-pages-recorded-20261111
      // reverse-split; recorded-20261111-followup reverse-split-first, reverse-split-last, reverse-sort-join,
      // reverse-twice-join, for-split-reversed (reversed loop, 'cba') and for-range-reversed (321).
      if (host.runtimeCompatibility === 'observed' && Array.isArray(input)) return input;
      const list = asEnumerable(input);
      return [...list].reverse();
    },
    base64_encode: (input) => (input == null ? '' : Buffer.from(asString(input), 'utf8').toString('base64')),
    base64_decode(input) {
      if (input == null) return '';
      const text = asString(input);
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0)
        throw new LiquidError('Invalid base64 provided to base64_decode', 'System.ArgumentException');
      return Buffer.from(text, 'base64').toString('utf8');
    },
    base64_url_safe_encode: (input) =>
      input == null
        ? ''
        : Buffer.from(asString(input), 'utf8').toString('base64').replaceAll('+', '-').replaceAll('/', '_'),
    base64_url_safe_decode(input) {
      if (input == null || input === '') return '';
      let text = asString(input).replaceAll('_', '/').replaceAll('-', '+');
      if (!text.endsWith('=')) {
        const remainder = text.length % 4;
        if (remainder === 2) text += '==';
        else if (remainder === 3) text += '=';
        else text += '';
      }
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0)
        throw new LiquidError('Invalid base64 provided to base64_url_safe_decode', 'System.ArgumentException');
      return Buffer.from(text, 'base64').toString('utf8');
    },
    currency(input, languageTag) {
      if (input == null) return null;
      const tag = languageTag == null ? '' : asString(languageTag);
      // en-US uses the .NET en-US pattern that the tag-less path formats with, so both paths agree.
      if (tag && tag.toLowerCase() !== 'en-us') return currencyInCulture(input, tag);
      if (isNumber(input)) return formatNumberString(input, 'C');
      try {
        return formatNumberString(toNetDecimal(String(input).replace(/[$\s]/g, '')), 'C');
      } catch {
        return formatItem(input);
      }
    },

    // ---- Adxstudio Filters
    default: (input, fallback) => input ?? fallback ?? null,
    file_size(value, precision = 1) {
      if (value == null) return null;
      return fileSize(asDouble(value), arguments.length > 1 ? asInt(precision) : 1);
    },
    has_role(user, roleName) {
      if (user == null) return false;
      if (typeof user.liquidHasRole === 'function') return user.liquidHasRole(asString(roleName));
      const roles = isPlainObject(user) ? user.roles : null;
      return (Array.isArray(roles) ? roles : []).some(
        (role) => (typeof role === 'object' && role ? role.name : role) === asString(roleName),
      );
    },
    async liquid(input) {
      if (input == null) return null;
      return host.renderLiquid ? host.renderLiquid(formatItem(input), this) : formatItem(input);
    },
    async web_template(input) {
      if (input == null || !host.renderWebTemplate) return null;
      const id = isPlainObject(input) ? input.id : formatItem(input);
      return host.renderWebTemplate(id, this);
    },

    // ---- Adxstudio DateFilters
    date_add_days: (date, value) => addTime(date, asDouble(value) * 86400000),
    date_add_hours: (date, value) => addTime(date, asDouble(value) * 3600000),
    date_add_minutes: (date, value) => addTime(date, asDouble(value) * 60000),
    date_add_seconds: (date, value) => addTime(date, asDouble(value) * 1000),
    date_add_months: (date, value) => addMonths(date, asInt(value)),
    date_add_years: (date, value) => addMonths(date, asInt(value) * 12),
    date_to_local: (date) => asNullableDate(date),
    date_to_utc: (date) => asNullableDate(date),
    date_to_iso8601(date) {
      const value = asNullableDate(date);
      return value == null ? null : `${formatNetDate(value, 's')}Z`;
    },
    date_to_xml_schema(date) {
      const value = asNullableDate(date);
      return value == null ? null : `${formatNetDate(value, 's')}Z`;
    },
    date_to_rfc822(date) {
      const value = asNullableDate(date);
      return value == null ? null : formatNetDate(value, "ddd, dd MMM yyyy HH:mm:ss 'Z'");
    },

    // ---- Adxstudio EntityListFilters
    current_sort(sortExpression, attribute) {
      const expression = asString(sortExpression),
        name = asString(attribute);
      if (!expression || !name) return null;
      const match = netRegex(`${name} (?<direction>ASC|DESC)`, 'i').exec(expression);
      return match ? match.groups.direction.toUpperCase() : null;
    },
    reverse_sort(direction) {
      const value = asString(direction);
      if (!value) return null;
      if (value.trim().toLowerCase() === 'asc') return 'DESC';
      if (value.trim().toLowerCase() === 'desc') return 'ASC';
      return null;
    },
    async metafilters(entityList, query, entityView) {
      return host.metafilters ? host.metafilters(entityList, asString(query), entityView, this) : [];
    },

    // ---- Adxstudio EnumerableFilters
    all: (input) => input,
    batch(input, batchSize) {
      const list = asEnumerable(input) ?? [];
      const size = asInt(batchSize);
      if (host.filterErrors === 'observed' && numberKind(batchSize) === 'int' && size <= 0)
        throw new LiquidError(
          'Value must be positive and non-zero.\r\nParameter name: size',
          'System.ArgumentOutOfRangeException',
        );
      if (size <= 0)
        throw new LiquidError(
          'Specified argument was out of the range of valid values.\r\nParameter name: size',
          'System.ArgumentOutOfRangeException',
        );
      const batches = [];
      for (let index = 0; index < list.length; index += size) batches.push(list.slice(index, index + size));
      return batches;
    },
    concat(first, second) {
      const left = first == null ? [] : asEnumerable(first);
      return isEnumerable(second) ? [...left, ...toList(second)] : [...left, second];
    },
    async except(input, key, value) {
      const list = asEnumerable(input) ?? [];
      const result = [];
      for (const item of list) if (!strictEquals(await memberOf(item, asString(key), this), value)) result.push(item);
      return result;
    },
    async group_by(input, key) {
      const list = asEnumerable(input) ?? [];
      const groups = [];
      for (const item of list) {
        const groupKey = await memberOf(item, asString(key), this);
        let group = groups.find((entry) => strictEquals(entry.key, groupKey));
        if (!group) {
          group = { key: groupKey, items: [] };
          groups.push(group);
        }
        group.items.push(item);
      }
      return groups.map((group) => new LiquidHash({ key: group.key, items: group.items }));
    },
    async order_by(input, key, direction = 'asc') {
      if (!isEnumerable(input) && !Array.isArray(input)) return input;
      return orderBy(toList(input), asString(key), asString(direction), this);
    },
    async orderby(input, key, direction = 'asc') {
      return filters.order_by.call(this, input, key, direction);
    },
    async then_by(input, key, direction = 'asc') {
      if (!(input instanceof OrderedList)) {
        const stringArray =
          host.filterErrors === 'observed' &&
          Array.isArray(input) &&
          input.length > 0 &&
          input.every((item) => typeof item === 'string');
        let type;
        if (host.filterErrors === 'observed' && Array.isArray(input) && input.length === 0)
          type = 'System.Linq.Enumerable+WhereArrayIterator`1[System.Object]';
        else if (stringArray) type = 'System.String[]';
        else type = netTypeName(input);
        throw new LiquidError(
          `Object of type '${type}' cannot be converted to type 'System.Linq.IOrderedEnumerable\`1[System.Object]'.`,
          'System.ArgumentException',
        );
      }
      return orderBy([...input], asString(key), asString(direction), this, input.ranks);
    },
    async thenby(input, key, direction = 'asc') {
      return filters.then_by.call(this, input, key, direction);
    },
    paginate(input, index, count) {
      if (!isEnumerable(input)) return input;
      const start = asInt(index);
      return toList(input).slice(Math.max(0, start), Math.max(0, start) + Math.max(0, asInt(count)));
    },
    random(input) {
      const list = asEnumerable(input) ?? [];
      if (!list.length)
        throw new LiquidError(
          'Specified argument was out of the range of valid values.',
          'System.ArgumentOutOfRangeException',
        );
      return list[Math.floor(Math.random() * list.length)]; // NOSONAR: pseudo-random value for simulation, not a secret
    },
    async select(input, key) {
      const list = asEnumerable(input) ?? [];
      const result = [];
      for (const item of list) result.push(await memberOf(item, asString(key), this));
      return result;
    },
    shuffle(input) {
      const list = [...(asEnumerable(input) ?? [])];
      for (let i = 0; i < list.length; i++) {
        const j = i + Math.floor(Math.random() * (list.length - i)); // NOSONAR: pseudo-random value for simulation, not a secret
        [list[i], list[j]] = [list[j], list[i]];
      }
      return list;
    },
    skip: (input, count) => (isEnumerable(input) ? toList(input).slice(Math.max(0, asInt(count))) : input),
    take: (input, count) => (isEnumerable(input) ? toList(input).slice(0, Math.max(0, asInt(count))) : input),
    async where(input, key, value) {
      const list = asEnumerable(input) ?? [];
      const result = [];
      for (const item of list) if (strictEquals(await memberOf(item, asString(key), this), value)) result.push(item);
      return result;
    },
    top_level(input, pageSize) {
      return host.knowledge?.topLevel ? host.knowledge.topLevel(input, asInt(pageSize)) : input;
    },
    category_number(input, categoryNumber) {
      return host.knowledge?.categoryNumber ? host.knowledge.categoryNumber(input, asString(categoryNumber)) : input;
    },
    related: (input) => input,
    top: (input) => input,
    recent: (input) => input,
    popular: (input) => input,

    // ---- Adxstudio MathFilters
    ceil(value) {
      if (value == null) return 0;
      const decimal = toDecimalValue(value);
      const scaled = decimal.scale ? decimal.mantissa / 10n ** BigInt(decimal.scale) : decimal.mantissa;
      const ceiling =
        decimal.scale && decimal.mantissa > 0n && decimal.mantissa % 10n ** BigInt(decimal.scale) !== 0n
          ? scaled + 1n
          : scaled;
      return decimalToInt(new NetDecimal(ceiling, 0));
    },
    floor(value) {
      if (value == null) return 0;
      const decimal = toDecimalValue(value);
      const scaled = decimal.scale ? decimal.mantissa / 10n ** BigInt(decimal.scale) : decimal.mantissa;
      const floor =
        decimal.scale && decimal.mantissa < 0n && decimal.mantissa % 10n ** BigInt(decimal.scale) !== 0n
          ? scaled - 1n
          : scaled;
      return decimalToInt(new NetDecimal(floor, 0));
    },
    round(value, decimals = 0) {
      if (value == null) return 0;
      const places = arguments.length > 1 ? asInt(decimals) : 0;
      const number = toDecimalValue(value);
      // Math.Round(decimal, int) accepts 0 to 28 decimals.
      if (places < 0 || places > 28)
        throw new LiquidError(
          'Decimal can only round to between 0 and 28 digits of precision.\r\nParameter name: decimals',
          'System.ArgumentOutOfRangeException',
        );
      const rounded = roundDecimal(number, places);
      return places === 0 ? decimalToInt(rounded) : rounded;
    },

    // ---- Adxstudio TypeFilters
    boolean(input) {
      if (input == null) return null;
      try {
        if (typeof input === 'boolean') return input;
        if (isNumber(input)) return toNumber(input) !== 0;
        if (typeof input === 'string') {
          const text = input.trim().toLowerCase();
          if (text === 'true') return true;
          if (text === 'false') return false;
        }
      } catch {
        // FormatException/InvalidCastException fall through to the named values.
      }
      const mapped = { on: true, enabled: true, yes: true, off: false, disabled: false, no: false }[
        formatItem(input).toLowerCase()
      ];
      return mapped ?? null;
    },
    decimal(input) {
      if (input == null) return null;
      try {
        if (isDate(input) || !isConvertibleForNumber(input)) return null;
        return toNetDecimal(input);
      } catch {
        return null;
      }
    },
    integer(input) {
      if (input == null) return null;
      try {
        if (!isConvertibleForNumber(input)) return null;
        return toInt32(input);
      } catch {
        return null;
      }
    },
    string(input) {
      if (input == null) return '';
      if (typeof input === 'string') return input;
      if (typeof input === 'boolean') return input ? 'True' : 'False';
      if (isNumber(input)) return numberToNetString(input);
      if (isDate(input)) return dateToNetString(input);
      return formatItem(input);
    },

    // ---- Adxstudio StringFilters
    text_to_html(input, linkifyUrls = true) {
      const s = asString(input);
      if (s == null) return null;
      return simpleHtml(
        s,
        arguments.length > 1 ? linkifyUrls !== false && linkifyUrls !== 'false' : true, // NOSONAR: window and globalThis are compared deliberately
        host.htmlVoidSerialization === 'html' ? '<br>' : '<br />',
      );
    },
    url_escape: (input) => {
      const s = asString(input);
      return s == null ? null : webUrlEncode(s);
    },
    json(input) {
      if (isDate(input)) return dateToNetString(input);
      if (input instanceof KeyValuePair && input.silent) return '';
      if (typeof input !== 'string') return jsonSerialize(input, new Set());
      // Recorded for text of the request and the user, whatever made it (liquid-request-text.mjs).
      if (this?.encodedFilterSource) return input;
      return `"${input.trim()}"`;
    },
    xml_escape: (input) => {
      const s = asString(input);
      return s == null ? null : securityElementEscape(s);
    },
    html_safe_escape: (input) => {
      const s = asString(input);
      if (s == null) return null;
      const sanitized = sanitizeHtml(s, host);
      return host.htmlVoidSerialization === 'html' ? htmlVoidSerialization(sanitized) : sanitized;
    },

    // ---- Adxstudio NumberFormatFilters (en-US current UI culture)
    format(number, format) {
      return formatNumberString(toNetDecimal(number), asString(format));
    },
    decimals(number, decimals) {
      return formatN(toNetDecimal(number), asInt(decimals));
    },
    max_decimals(number, decimals) {
      let result = formatN(toNetDecimal(number), asInt(decimals));
      if (result.includes('.')) result = stripTrailingCharacter(result, '0').replace(/\.$/, '');
      return result;
    },
    invariant_culture_decimal_value(number, decimals) {
      if (arguments.length < 2)
        throw new LiquidError(
          "Error - Filter 'invariant_culture_decimal_value' does not have a default value for 'decimals' and no value was supplied",
          'DotLiquid.Exceptions.SyntaxException',
        );
      return roundDecimal(toNetDecimal(number ?? 0), asInt(decimals)).toFixedString();
    },
    base_currency: (value) => formatNumberString(toNetDecimal(value ?? 0), 'C'),

    // ---- Adxstudio UrlFilters
    add_query(url, parameterName, value) {
      const target = asString(url);
      if (target == null) return null;
      const name = asString(parameterName);
      if (isNullOrWhiteSpace(name)) return target;
      const text = value == null ? '' : formatItem(value);
      return rebuild(
        target,
        (pairs) => {
          const existing = pairs.filter(([key]) => key != null && key.toLowerCase() === name.toLowerCase());
          if (existing.length) {
            const first = pairs.indexOf(existing[0]);
            const remaining = pairs.filter((pair) => !existing.includes(pair));
            remaining.splice(first - pairs.slice(0, first).filter((pair) => existing.includes(pair)).length, 0, [
              existing[0][0],
              text,
            ]);
            return remaining;
          }
          return [...pairs, [name, text]];
        },
        host.relativeQueryResolution,
      );
    },
    remove_query(url, parameterName) {
      const target = asString(url);
      if (target == null) return null;
      const name = asString(parameterName);
      if (isNullOrWhiteSpace(name)) return target;
      return rebuild(
        target,
        (pairs) => pairs.filter(([key]) => key == null || key.toLowerCase() !== name.toLowerCase()),
        host.relativeQueryResolution,
      );
    },
    base(url) {
      const target = asString(url);
      if (target == null) return null;
      try {
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return null;
        const parsed = new URL(target);
        return `${parsed.protocol}//${parsed.host}`;
      } catch {
        return null;
      }
    },
    host(url) {
      return urlPart(url, this, (u) => u.hostname);
    },
    path(url) {
      return urlPart(url, this, (u) => u.pathname);
    },
    port(url) {
      return urlPart(url, this, (u) => portOf(u));
    },
    path_and_query(url) {
      // UrlBuilder.PathWithQueryString re-encodes the query through QueryStringCollection.
      return urlPart(
        url,
        this,
        (u) =>
          u.pathname +
          buildQuery(queryPairs(u.search + (host.pathAndQueryFragment === 'query' && u.search ? u.hash : ''))),
      );
    },
    scheme(url) {
      return urlPart(url, this, (u) => u.protocol.replace(/:$/, ''));
    },
    is_sitemap_ancestor(url) {
      return host.isSitemapAncestor ? host.isSitemapAncestor(asString(url), this) : false;
    },
    is_sitemap_current(url) {
      return host.isSitemapCurrent ? host.isSitemapCurrent(asString(url), this) : false;
    },

    // ---- Adxstudio SearchFilterOptionFilters
    search_filter_options(input) {
      const text = input == null ? '' : formatItem(input);
      if (!text) return null;
      const options = [];
      for (const value of searchFilterValues(text)) {
        options.push({
          display_name: host.localizeRecordType ? host.localizeRecordType(value.split(',')[0]) : value.split(',')[0],
          value,
        });
      }
      return options.length ? options : null;
    },
  };
  if (host.filterRegistration === 'observed') {
    delete filters.json;
    delete filters.sort_natural;
  }
  return filters;
}
function isConvertibleForNumber(value) {
  return typeof value === 'string' || typeof value === 'boolean' || isNumber(value);
}
function addTime(date, milliseconds) {
  const value = asNullableDate(date);
  if (value == null) return null;
  // DateTime.Add* rounds the double argument to the nearest millisecond.
  return new Date(value.getTime() + Math.round(milliseconds));
}
function addMonths(date, months) {
  const value = asNullableDate(date);
  if (value == null) return null;
  const year = value.getUTCFullYear(),
    month = value.getUTCMonth() + months;
  const targetYear = year + Math.floor(month / 12),
    targetMonth = ((month % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const result = new Date(value.getTime()); // NOSONAR: Date subclass may override getTime
  result.setUTCFullYear(targetYear, targetMonth, Math.min(value.getUTCDate(), lastDay));
  return result;
}
/**
 * new UrlBuilder(url): rooted paths ("/", "~/") take the current request's scheme, host and
 * port; other strings are parsed by UriBuilder (which treats "a/b" as host "a").
 */
function urlPart(url, context, select) {
  const target = asString(url);
  if (target == null) return null;
  try {
    let parsed;
    if (target.startsWith('/') || target.startsWith('~/')) {
      const origin = context?.engine?.requestOrigin?.(context) ?? `${PLACEHOLDER}`;
      parsed = new URL(target.startsWith('~/') ? target.slice(1) : target, `${origin}/`);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(target)) parsed = new URL(target);
    else parsed = new URL(`http://${target}`);
    return select(parsed);
  } catch {
    return null;
  }
}
/** Convert.ToString / object.ToString used by string.Concat. */
function netToString(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (isNumber(value)) return numberToNetString(value);
  if (isDate(value)) return dateToNetString(value);
  return formatItem(value);
}
