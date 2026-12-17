// How Dataverse reads a JSON request body, in the two steps the service takes (recorded native answers):
//  1. A lenient parse of the whole body that writes it back as plain JSON. Comments, single quotes, bare names, octal and
//     hexadecimal integers and a trailing comma are accepted; a fraction or an exponent becomes a double; a duplicate name
//     keeps its first place and its last value. A failure here never says what is wrong with the text.
//  2. The OData reader over the rewritten text, with its own messages. A JSON $batch body goes to this reader directly.
import { parseNumericLiteral } from './exact-numeric.mjs';

const MAX_DEPTH = 64;
const UNDEFINED = Symbol('undefined');
const INT64 = 2n ** 63n;

/** The body could not be read by the lenient parse; the service reports only that. */
export class UnreadableBody extends Error {}
/** A fault of the OData JSON reader. `cause` is a finite name for the fault, never text of the request. */
export class ODataJsonError extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

// char.IsWhiteSpace, and NUL, which the lenient parser skips as well.
const isSpace = (c) => c !== undefined && /[\s\u0085]/.test(c);
const isWord = (c) => c !== undefined && /[\p{L}\p{Nd}_$]/u.test(c);
const isDigit = (c) => c >= '0' && c <= '9';

/** A double in .NET's round-trip spelling: 15 digits when they read back as the same value, else 17. */
export function roundTripDouble(value) {
  const short = value.toPrecision(15);
  return clrNumber(Number(short) === value ? short : value.toPrecision(17), 15);
}
/** A double as .NET prints it by default: at most 15 significant digits. */
export const displayDouble = (value) => clrNumber(value.toPrecision(15), 15);
function clrNumber(text, precision) {
  const match = /^(-?)(\d)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(Number(text) === 0 ? '0' : toExponent(text));
  const [, sign, lead, rest = '', power = '0'] = match;
  const digits = withoutTrailingZeros(lead + rest) || '0';
  const exponent = Number(power);
  if (exponent >= precision || exponent < -4) {
    const fraction = digits.length > 1 ? '.' + digits.slice(1) : '';
    return `${sign}${digits[0]}${fraction}E${exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(2, '0')}`;
  }
  if (exponent < 0) return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
  const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, '0');
  const fraction = digits.slice(exponent + 1);
  return sign + whole + (fraction ? '.' + fraction : '');
}
// The text without its trailing zeros.
function withoutTrailingZeros(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === '0') end--;
  return text.slice(0, end);
}
// The decimal digits of toPrecision() in d.ddde+x form, without another rounding.
function toExponent(text) {
  if (/e/.test(text)) return text;
  const sign = text.startsWith('-') ? '-' : '';
  const [whole, fraction = ''] = text.replace('-', '').split('.');
  const all = whole + fraction;
  const first = all.search(/[1-9]/);
  const exponent = whole.length - 1 - first;
  return `${sign}${all[first]}.${all.slice(first + 1) || '0'}e${exponent < 0 ? '-' : '+'}${Math.abs(exponent)}`;
}
/** The text the service writes for a double. */
function writtenDouble(value) {
  const text = Object.is(value, -0) ? '-0' : roundTripDouble(value);
  return /[.E]/.test(text) ? text : text + '.0';
}

const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '\\': '\\', '"': '"', "'": "'", '/': '/' };

class LenientParser {
  constructor(text) {
    this.text = text;
    this.at = 0;
    this.depth = 0;
    this.objects = 0;
  }
  fail() {
    throw new UnreadableBody('Stream was not readable.');
  }
  peek() {
    return this.text[this.at];
  }
  // Skips whitespace and comments; the text of a comment is returned because the service writes it back outside an object.
  skip(comments) {
    for (;;) {
      while (isSpace(this.peek()) || this.peek() === '\0') this.at++;
      if (this.peek() !== '/') return;
      const start = this.at;
      const next = this.text[this.at + 1];
      let end;
      if (next === '*') {
        end = this.text.indexOf('*/', start + 2);
        if (end < 0) this.fail();
        this.at = end + 2;
      } else if (next === '/') {
        end = this.text.slice(start).search(/[\r\n]/);
        end = end < 0 ? this.text.length : start + end;
        this.at = end;
      } else this.fail();
      comments?.push(this.text.slice(start + 2, end));
    }
  }
  open() {
    this.at++;
    if (++this.depth > MAX_DEPTH) this.fail();
  }
  close() {
    this.at++;
    this.depth--;
  }
  value() {
    this.skip();
    const c = this.peek();
    if (c === undefined) return this.fail();
    if (c === '{') return this.object();
    if (c === '[') return this.array();
    if (c === '"' || c === "'") return { type: 'string', value: this.string() };
    if (isDigit(c) || c === '-' || c === '.') return this.number();
    return this.word();
  }
  string() {
    const quote = this.text[this.at++];
    let out = '';
    for (;;) {
      const c = this.text[this.at++];
      if (c === undefined) this.fail();
      if (c === quote) return out;
      if (c !== '\\') {
        out += c;
        continue;
      }
      const escape = this.text[this.at++];
      if (escape === 'u') {
        const hex = this.text.slice(this.at, this.at + 4);
        if (!/^[\da-f]{4}$/i.test(hex)) this.fail();
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        this.at += 4;
      } else if (Object.hasOwn(ESCAPES, escape ?? '')) out += ESCAPES[escape];
      else this.fail();
    }
  }
  separator() {
    const c = this.peek();
    return c === undefined || isSpace(c) || c === '\0' || ',]}/)'.includes(c);
  }
  number() {
    if (this.text.startsWith('-Infinity', this.at)) {
      this.at += 9;
      if (!this.separator()) this.fail();
      return { type: 'string', value: '-Infinity' };
    }
    const start = this.at;
    while (/[\da-fx.+-]/i.test(this.peek() ?? '')) this.at++;
    if (!this.separator()) this.fail();
    const text = this.text.slice(start, this.at);
    if (/^0[^.eE]/.test(text)) return this.prefixedInteger(text);
    if (/^-?\d+$/.test(text)) return { type: 'number', text: String(BigInt(text)) };
    if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) this.fail();
    const value = Number(text);
    if (!Number.isFinite(value)) this.fail();
    return { type: 'number', text: writtenDouble(value) };
  }
  // A leading zero starts an octal integer, or a hexadecimal one with x.
  prefixedInteger(text) {
    const digits = /^0x([\da-f]+)$/i.exec(text)?.[1] ?? null;
    if (digits === null && !/^0[0-7]+$/.test(text)) this.fail();
    const value = BigInt(digits === null ? '0o' + text.slice(1) : '0x' + digits);
    if (value >= INT64) this.fail();
    return { type: 'number', text: String(value) };
  }
  word() {
    const start = this.at;
    while (/[A-Za-z]/.test(this.peek() ?? '')) this.at++;
    const word = this.text.slice(start, this.at);
    if (word === 'new') return this.construct();
    if (!this.separator()) this.fail();
    if (word === 'true' || word === 'false') return { type: 'boolean', value: word === 'true' };
    if (word === 'null') return { type: 'null' };
    if (word === 'undefined') return { type: UNDEFINED };
    if (word === 'NaN' || word === 'Infinity') return { type: 'string', value: word };
    return this.fail();
  }
  // new Date(milliseconds) is read as its instant.
  construct() {
    const match = /^\s+Date\s*\(\s*(-?\d+)\s*\)/.exec(this.text.slice(this.at));
    if (!match) this.fail();
    this.at += match[0].length;
    const date = new Date(Number(match[1]));
    if (Number.isNaN(date.getTime())) this.fail();
    return { type: 'string', value: date.toISOString().replace('.000Z', 'Z') };
  }
  object() {
    this.open();
    this.objects++;
    const properties = new Map();
    for (;;) {
      this.skip();
      if (this.peek() === '}') break;
      const name = this.name();
      // Only whitespace may stand between a name and its colon; a comment there makes the body unreadable.
      while (isSpace(this.peek()) || this.peek() === '\0') this.at++;
      if (this.peek() !== ':') this.fail();
      this.at++;
      properties.set(name, this.value());
      this.skip();
      if (this.peek() === ',') this.at++;
      else if (this.peek() !== '}') this.fail();
    }
    this.objects--;
    this.close();
    return { type: 'object', properties };
  }
  name() {
    const c = this.peek();
    if (c === '"' || c === "'") return this.string();
    const start = this.at;
    while (isWord(this.peek())) this.at++;
    if (this.at === start) this.fail();
    return this.text.slice(start, this.at);
  }
  array() {
    // Outside an object the service reads one token after another, so the end of the text ends an open array as well.
    const loose = !this.objects;
    this.open();
    const items = [];
    for (;;) {
      this.skip();
      if (loose && this.peek() === undefined) return { type: 'array', items };
      if (this.peek() === ']') break;
      items.push(this.peek() === ',' ? { type: UNDEFINED } : this.value());
      this.skip();
      if (loose && this.peek() === undefined) continue;
      if (this.peek() === ',') this.at++;
      else if (this.peek() !== ']') this.fail();
    }
    this.close();
    return { type: 'array', items };
  }
}

// The body is written back as UTF-8, which has no form for half a surrogate pair.
const writeText = (text) => JSON.stringify(text.toWellFormed());
const writeProperty = ([name, value]) => writeText(name) + ':' + write(value);
function write(node) {
  switch (node.type) {
    case 'object':
      return `{${[...node.properties].map(writeProperty).join(',')}}`;
    case 'array':
      return `[${node.items.map(write).join(',')}]`;
    case 'string':
      return writeText(node.value);
    case 'number':
      return node.text;
    case 'boolean':
      return String(node.value);
    case 'null':
      return 'null';
    default:
      return 'undefined';
  }
}
// What a value outside any object contributes: an array its items, a string its bare text, null nothing.
// Text at the root that reads as an instant is one to the parser, and is written back the way .NET prints it.
function dateText(text) {
  const [, year, month, day, time] =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.exec(text) ?? [];
  return year && `${month}/${day}/${year} ${time}`;
}
function writeRoot(node) {
  if (node.type === 'object') return write(node);
  if (node.type === 'array') return node.items.map(writeRoot).join('');
  if (node.type === 'string') return dateText(node.value) ?? node.value;
  if (node.type === 'number') return node.text;
  if (node.type === 'boolean') return node.value ? 'True' : 'False';
  return '';
}

/** The body text as the service hands it to the OData reader. Throws UnreadableBody. */
export function rewriteDataverseBody(text) {
  const parser = new LenientParser(text.replace(/^\uFEFF/, ''));
  const before = [];
  const after = [];
  parser.skip(before);
  if (parser.peek() === undefined) return before.join('');
  const root = parser.value();
  parser.skip(after);
  if (parser.peek() !== undefined) parser.fail();
  return before.join('') + writeRoot(root) + after.join('');
}

const invalidJson = (detail, reason) => new ODataJsonError(`Invalid JSON. ${detail}`, `json-${reason}`);
const unexpectedComma = (scope) =>
  invalidJson(
    `An unexpected comma was found in scope '${scope}'. A comma is only valid between properties of an object or between elements of an array.`,
    'unexpected-comma',
  );
const missingComma = (scope) =>
  invalidJson(
    `A comma character ',' was expected in scope '${scope}'. Every two elements in an array and properties of an object must be separated by commas.`,
    'missing-comma',
  );
const unrecognizedToken = (nested) =>
  invalidJson('A token was not recognized in the JSON content.', nested ? 'token-value' : 'token');
/** More text follows the value at the root. The service meets it only after it has read that value. */
export const multipleRoots = () =>
  invalidJson(
    'More than one value was found at the root of the JSON content. JSON content can only have one value at the root level, which is an array, an object or a primitive value.',
    'multiple-roots',
  );

// Deeper than any body needs; only a JSON batch is read without the lenient parser's own limit before it.
const READER_DEPTH = 500;

class StrictReader {
  constructor(text) {
    this.text = text;
    this.at = 0;
    this.depth = 0;
  }
  // Moves to the next character that is not whitespace; the end of the text inside an open scope is a fault.
  next(open = true) {
    while (isSpace(this.text[this.at])) this.at++;
    const c = this.text[this.at];
    if (c === undefined && open)
      throw invalidJson(
        'Unexpected end of input was found in JSON content. Not all object and array scopes were closed.',
        'open-scope',
      );
    return c;
  }
  value() {
    const c = this.next();
    if (c === '{') return this.object();
    if (c === '[') return this.array();
    if (c === '"' || c === "'") return { type: 'string', value: this.string() };
    if (isDigit(c) || c === '-' || c === '.') return this.number();
    if (c === 'n' || c === 't' || c === 'f') return this.keyword();
    throw unrecognizedToken(this.depth > 0);
  }
  keyword() {
    const start = this.at;
    while (isWord(this.text[this.at])) this.at++;
    const word = this.text.slice(start, this.at);
    if (word === 'null') return { type: 'null' };
    if (word === 'true' || word === 'false') return { type: 'boolean', value: word === 'true' };
    throw invalidJson(`An unexpected token '${word}' was found in the JSON content.`, 'keyword');
  }
  number() {
    const start = this.at;
    while (/[\d.eE+-]/.test(this.text[this.at] ?? '')) this.at++;
    const text = this.text.slice(start, this.at);
    if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(Number(text)))
      throw invalidJson(`The value '${text}' is not a valid number.`, 'number');
    return { type: 'number', text };
  }
  string() {
    const quote = this.text[this.at++];
    let out = '';
    for (;;) {
      const c = this.text[this.at++];
      if (c === undefined)
        throw invalidJson('Unexpected end of input reached while processing a JSON string value.', 'open-string');
      if (c === quote) return out;
      if (c !== '\\') {
        out += c;
        continue;
      }
      const escape = this.text[this.at++];
      const hex = escape === 'u' ? this.text.slice(this.at, this.at + 4) : '';
      if (/^[\da-f]{4}$/i.test(hex)) {
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        this.at += 4;
      } else if (Object.hasOwn(ESCAPES, escape ?? '')) out += ESCAPES[escape];
      else
        throw invalidJson(
          `An unrecognized escape sequence '\\${escape ?? ''}${hex}' was found in a JSON string value.`,
          'escape',
        );
    }
  }
  // Reads the separator before the next item of a scope. Returns false at the end of the scope.
  more(scope, end, count) {
    let c = this.next();
    const comma = c === ',';
    if (comma) {
      this.at++;
      c = this.next();
      if (!count) throw unexpectedComma(scope);
    }
    if (c === end) {
      if (comma) throw unexpectedComma(scope);
      this.at++;
      return false;
    }
    if (!comma && count) throw missingComma(scope);
    return true;
  }
  open() {
    this.at++;
    if (++this.depth > READER_DEPTH)
      throw invalidJson(`The depth of the JSON content exceeds ${READER_DEPTH} object and array scopes.`, 'depth');
  }
  object() {
    this.open();
    const properties = [];
    while (this.more('Object', '}', properties.length)) {
      const name = this.name();
      if (name === '')
        throw invalidJson(
          "The property name '' is not valid. The name of a property cannot be empty.",
          'empty-property-name',
        );
      while (isSpace(this.text[this.at])) this.at++;
      if (this.text[this.at] !== ':')
        throw invalidJson(
          `A colon character ':' is expected after the property name '${name}', but none was found.`,
          'missing-colon',
        );
      this.at++;
      if (this.next() === ',') throw unexpectedComma('Property');
      properties.push([name, this.value()]);
    }
    this.depth--;
    return { type: 'object', properties };
  }
  name() {
    const c = this.text[this.at];
    if (c === '"' || c === "'") return this.string();
    const start = this.at;
    while (isWord(this.text[this.at])) this.at++;
    return this.text.slice(start, this.at);
  }
  array() {
    this.open();
    const items = [];
    while (this.more('Array', ']', items.length)) items.push(this.value());
    this.depth--;
    return { type: 'array', items };
  }
}

/**
 * Reads JSON text as the OData reader does. Returns { root, trailing }: root is null for a body without a value, trailing
 * is true when more text follows the root value. Nodes are { type, value | text | properties | items }.
 */
export function readODataJson(text) {
  const reader = new StrictReader(text);
  if (reader.next(false) === undefined) return { root: null, trailing: false };
  if (reader.text[reader.at] === ',') throw unexpectedComma('Root');
  const root = reader.value();
  return { root, trailing: reader.next(false) !== undefined };
}

/** The reader's name for a node's first token. */
export function nodeName(node) {
  if (!node) return 'EndOfInput';
  if (node.type === 'object') return 'StartObject';
  return node.type === 'array' ? 'StartArray' : 'PrimitiveValue';
}

/** A node as a JavaScript value. A numeral no double can hold keeps its digits (exact-numeric.mjs). */
export function nodeValue(node) {
  switch (node?.type) {
    case 'object':
      return Object.fromEntries(node.properties.map(([name, value]) => [name, nodeValue(value)]));
    case 'array':
      return node.items.map(nodeValue);
    case 'string':
    case 'boolean':
      return node.value;
    case 'number':
      return numberValue(node.text);
    default:
      return null;
  }
}
/* NOSONAR: a number, or the exact value (exact-numeric.mjs) of a numeral no double holds */ export function numberValue(
  text,
) {
  const value = Number(text);
  if (/e/i.test(text)) return value;
  try {
    return parseNumericLiteral(text);
  } catch (error) {
    if (Number.isFinite(value) && error.code === 'NumericPrecisionUnsupported') return value;
    throw error;
  }
}
