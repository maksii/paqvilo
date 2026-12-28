// EDM values and $filter expressions of the Table service, for the local Table endpoint.
// https://learn.microsoft.com/rest/api/storageservices/understanding-the-table-service-data-model
// https://learn.microsoft.com/rest/api/storageservices/querying-tables-and-entities
import { AzureStorageError } from './azure-storage-errors.mjs';
import { ETAG, KEYS, typesOf, validProperty, validValue } from './azure-table-store.mjs';

const MAX_VALUE = 64 * 1024;
const MAX_COMPARISONS = 15; // the service's own limit
const invalid = (detail) => new AzureStorageError('InvalidInput', detail);
const INT64 = 2n ** 63n;
const isInt32 = (value) => Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31;
const isText = (value) => typeof value === 'string';
const VALID = {
  'Edm.String': isText,
  'Edm.Boolean': (value) => typeof value === 'boolean',
  'Edm.Int32': isInt32,
  'Edm.Int64': (value) =>
    isText(value) && /^-?\d{1,19}$/.test(value) && BigInt(value) >= -INT64 && BigInt(value) < INT64,
  'Edm.Double': (value) => typeof value === 'number' || ['NaN', 'Infinity', '-Infinity'].includes(value),
  'Edm.DateTime': (value) => isText(value) && ticks(value) !== null,
  'Edm.Guid': (value) => isText(value) && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value),
  'Edm.Binary': (value) => isText(value) && Buffer.from(value, 'base64').toString('base64') === value,
};

/** The JSON object of a request; a whole number written with a fraction (2.0) is marked as the double it is. */
export function readEntity(body) {
  const doubles = [];
  let entity;
  try {
    entity = JSON.parse(body, (name, value, { source }) => {
      if (Number.isInteger(value) && /[.e]/i.test(source)) doubles.push(name);
      return value;
    });
  } catch {
    throw invalid('The request body is not valid JSON.');
  }
  if (entity === null || typeof entity !== 'object' || Array.isArray(entity)) throw invalid();
  for (const name of doubles) if (Object.hasOwn(entity, name)) entity[`${name}@odata.type`] ??= 'Edm.Double';
  return entity;
}

function checkValue(value, type) {
  if (type !== undefined && !(Object.hasOwn(VALID, type) && VALID[type](value))) throw invalid();
  const size = type === 'Edm.Binary' ? Buffer.byteLength(value, 'base64') : 2 * (value.length ?? 0); // UTF-16 text
  if (size > MAX_VALUE) throw new AzureStorageError('PropertyValueTooLarge');
  if (type !== 'Edm.Binary' && !validValue(value)) throw invalid();
}
const NAMED = new Set(['Edm.Int64', 'Edm.DateTime', 'Edm.Guid', 'Edm.Binary']);
// The type to keep: the ones JSON cannot show, and Double where the number looks like another type.
const typeToKeep = (value, type) =>
  NAMED.has(type) || (type === 'Edm.Double' && (isText(value) || Number.isInteger(value))) ? type : null;

const INTEGER_TEXT = /^[+-]?\d{1,11}$/;
const REAL_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
/** The number that a client wrote as text beside its type; @azure/data-tables does that for every value with a type. */
function typedNumber(value, type) {
  if (!isText(value)) return value;
  if (type === 'Edm.Int32' && INTEGER_TEXT.test(value)) return Number(value);
  return type === 'Edm.Double' && REAL_TEXT.test(value) ? Number(value) : value;
}

/** A request entity → { values, types } without its keys, Timestamp and annotations. */
export function parseEntity(entity) {
  const values = {},
    types = {};
  for (const [name, sent] of Object.entries(entity)) {
    if (name.includes('@') || name.startsWith('odata.') || KEYS.has(name) || name === 'Timestamp' || sent === null)
      continue;
    if (name.length > 255) throw new AzureStorageError('PropertyNameTooLong');
    if (!validProperty(name)) throw new AzureStorageError('PropertyNameInvalid');
    const type = entity[`${name}@odata.type`];
    const value = typedNumber(sent, type);
    checkValue(value, type);
    values[name] = value;
    if (typeToKeep(value, type)) types[name] = type;
  }
  return { values, types };
}

/** A stored row as the reply's JSON; metadata is false for `odata=nometadata`. */
export function entityJson(table, row, { select, metadata }) {
  const types = typesOf(table, row),
    result = metadata ? { [ETAG]: row[ETAG] } : {};
  for (const name of select ?? Object.keys(row).filter((key) => key !== ETAG)) {
    if (!Object.hasOwn(row, name)) continue;
    const value = row[name],
      type = types[name];
    // The service writes a double as a JSON number with a fraction, and names its type only for NaN and infinities.
    if (type && metadata && typeof value !== 'number') result[`${name}@odata.type`] = type;
    const whole = Number.isInteger(value) && (type === 'Edm.Double' || !isInt32(value));
    result[name] = whole && !/e/.test(String(value)) ? JSON.rawJSON(`${value}.0`) : value;
  }
  return result;
}

/** 100 ns ticks since 1970 of an ISO time, or null. */
function ticks(text) {
  const [match, base, fraction = '', zone] =
    /^(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?)(?:\.(\d{1,7}))?(Z|[+-]\d\d:\d\d)?$/.exec(text) ?? [];
  const ms = match ? Date.parse(base + (zone ?? 'Z')) : Number.NaN;
  return Number.isNaN(ms) ? null : BigInt(ms) * 10_000n + BigInt(fraction.padEnd(7, '0'));
}
// Comparable forms: values of different kinds never compare as equal or ordered; numbers of any width do.
const COMPARABLE = {
  'Edm.Int64': (value) => ['number', BigInt(value)],
  'Edm.Double': (value) => ['number', Number(value)],
  'Edm.DateTime': (value) => ['date', ticks(value)],
  'Edm.Guid': (value) => ['guid', value.toLowerCase()],
  'Edm.Binary': (value) => ['binary', Buffer.from(value, 'base64').toString('hex')],
};
const comparable = (value, type) => (type ? COMPARABLE[type](value) : [typeof value, value]);

// An Int64 is a bigint here, which orders against a number but never is identical to it.
const same = (a, b) => a <= b && a >= b;
const OPERATORS = {
  eq: same,
  ne: (a, b) => !same(a, b),
  gt: (a, b) => a > b,
  ge: (a, b) => a >= b,
  lt: (a, b) => a < b,
  le: (a, b) => a <= b,
};
const PREFIXES = { datetime: 'Edm.DateTime', guid: 'Edm.Guid' };
const NUMBER = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
// A quoted literal with its type prefix, a parenthesis, or a word (a name, an operator or a number).
const TOKEN = /\s*(?:([a-z]*)'((?:[^']|'')*)'|([()])|([^\s()']+))/iy;
function quotedLiteral(prefix, text) {
  const value = text.replaceAll("''", "'");
  if (!prefix) return ['string', value];
  if (prefix === 'X' || prefix === 'binary') return ['binary', value.toLowerCase()];
  const type = Object.hasOwn(PREFIXES, prefix) ? PREFIXES[prefix] : null;
  if (!type || !VALID[type](value)) throw invalid('The $filter expression has an invalid literal.');
  return comparable(value, type);
}
function wordToken(word) {
  if (word === 'true' || word === 'false') return { literal: ['boolean', word === 'true'] };
  if (NUMBER.test(word)) return { literal: ['number', Number(word)] };
  if (/^-?\d+L$/.test(word)) return { literal: comparable(word.slice(0, -1), 'Edm.Int64') };
  if (!/^[A-Za-z_]\w*$/.test(word)) throw invalid('The $filter expression has an invalid name or literal.');
  return { word };
}
function tokenize(source) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (source.slice(TOKEN.lastIndex).trim()) {
    const at = TOKEN.lastIndex,
      [match, prefix, text, bracket, word] = TOKEN.exec(source) ?? [];
    if (!match) throw invalid(`The $filter expression is not valid at position ${at}.`);
    if (bracket) tokens.push({ bracket });
    else tokens.push(word ? wordToken(word) : { literal: quotedLiteral(prefix, text) });
  }
  return tokens;
}

/** $filter → predicate(row, types). An absent filter accepts every row. */
export function tableFilter(source) {
  if (!source?.trim()) return () => true;
  const tokens = tokenize(source);
  let at = 0,
    comparisons = 0;
  const word = (text) => tokens[at]?.word === text && (at += 1) > 0;
  const bracket = (text) => tokens[at]?.bracket === text && (at += 1) > 0;
  function operand() {
    const token = tokens[at++];
    if (token?.literal) return () => token.literal;
    if (!token?.word) throw invalid('The $filter expression is incomplete.');
    const name = token.word;
    return (row, types) => {
      if (!Object.hasOwn(row, name)) return null;
      return comparable(row[name], name === 'Timestamp' ? 'Edm.DateTime' : types[name]);
    };
  }
  function comparison() {
    const left = operand();
    const compare = Object.hasOwn(OPERATORS, tokens[at]?.word ?? '') ? OPERATORS[tokens[at++].word] : null;
    if (++comparisons > MAX_COMPARISONS) throw invalid('The $filter expression has more than 15 comparisons.');
    // A Boolean property is a condition of its own.
    if (!compare) return (row, types) => left(row, types)?.[1] === true;
    const right = operand();
    return (row, types) => {
      const a = left(row, types),
        b = right(row, types);
      return a !== null && b !== null && a[0] === b[0] && compare(a[1], b[1]);
    };
  }
  function unary() {
    if (word('not')) {
      const inner = unary();
      return (row, types) => !inner(row, types);
    }
    if (!bracket('(')) return comparison();
    const inner = either();
    if (!bracket(')')) throw invalid('The $filter expression has an unclosed parenthesis.');
    return inner;
  }
  function both() {
    let left = unary();
    while (word('and')) {
      const a = left,
        b = unary();
      left = (row, types) => a(row, types) && b(row, types);
    }
    return left;
  }
  function either() {
    let left = both();
    while (word('or')) {
      const a = left,
        b = both();
      left = (row, types) => a(row, types) || b(row, types);
    }
    return left;
  }
  const predicate = either();
  if (at < tokens.length) throw invalid('The $filter expression has text after its end.');
  return predicate;
}
