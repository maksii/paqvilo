// The text that json() of a flow reads beyond strict JSON, and what it says of a text that it cannot read: the forms and
// messages of Json.NET's JToken.Parse that hosted flows gave on 2026-12-24 (two runs). A form that is not recorded is refused
// with a local text. Nothing is evaluated.
import { exactNumeric, isExactNumeric } from './exact-numeric.mjs';

const NOT_RECORDED = 'The text is not valid JSON.';
const MAX_DEPTH = 500;
// A message can quote a name or a number of the text. A longer one is replaced (a local bound, as in flow-template-errors.mjs).
const MAX_REASON = 1000;
/** Why a text is not read: `message` is the text of Json.NET, or a local one. */
export class JsonTextError extends Error {}
const unrecorded = () => {
  throw new JsonTextError(NOT_RECORDED);
};

const SPACE = /(?:(?!\ufeff)[\s\u0085])*/y;
const COMMENT = /\/\*[^]*?\*\/|\/\/[^\r\n]*/y;
const NAME = /[\p{L}\p{Nd}_$]+/uy;
const NUMBER = /[-+.a-fxp\d]*/iy;
const DECIMAL = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i;
const NEW_DATE = /new Date\((-?\d{1,15})\)/y;
const TEXT = { '"': /[^"\\]*/y, "'": /[^'\\]*/y };
const ESCAPES = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', '"': '"', "'": "'", '\\': '\\', '/': '/' };
// The words by their first letter: [word, name in the message, value].
const WORDS = {
  t: ['true', 'boolean', true],
  f: ['false', 'boolean', false],
  n: ['null', 'null', null],
  u: ['undefined', 'undefined', null],
  N: ['NaN', 'NaN', 'NaN'],
  I: ['Infinity', 'Infinity', 'Infinity'],
};

// The decimal text of a number, or null when it is none.
function decimalOf(token) {
  if (/^0x[\da-fA-F]{1,15}$/.test(token)) return BigInt(token).toString();
  // Json.NET reads a leading zero as octal: only a number that is the same in both systems is recorded.
  if (/^0+[0-7]$/.test(token)) return token.at(-1);
  if (/^-?0\d/.test(token)) unrecorded();
  return DECIMAL.test(token) ? token.replace(/^-?(?=\.)/, (sign) => sign + '0') : null;
}
// The time as Json.NET writes it: a fraction of a second without zeros at its end.
function dateOf(milliseconds) {
  const date = new Date(Number(milliseconds)),
    year = date.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) unrecorded();
  const text = date.toISOString(),
    fraction = String(Number('0' + text.slice(19, 23))).slice(1);
  return `${text.slice(0, 19)}${fraction}Z`;
}
// The path of a property.
function pathOf(parent, name) {
  if (/[\s.'/"[\]()\\]/.test(name)) return `${parent}['${name}']`;
  return parent ? `${parent}.${name}` : name;
}

class Reader {
  at = 0;
  depth = 0;
  // Where the reader is, as Json.NET names it: the last value that it finished or the property that it reads.
  path = '';
  constructor(text) {
    this.text = text;
  }
  get char() {
    return this.text[this.at];
  }
  take(pattern) {
    pattern.lastIndex = this.at;
    const [found = ''] = pattern.exec(this.text) ?? [];
    this.at += found.length;
    return found;
  }
  fail(message, at = this.at) {
    const lines = this.text.slice(0, at).split(/\r\n|\r|\n/),
      position = lines.at(-1).length,
      // Before the first value, the start of a line is line 0.
      line = this.depth || position ? lines.length : 0,
      reason = `${message} Path '${this.path}', line ${line}, position ${position}.`;
    throw new JsonTextError(reason.length > MAX_REASON ? NOT_RECORDED : reason);
  }
  // The text ends inside an object or an array: this message has no position.
  ended() {
    throw new JsonTextError("Unexpected end when reading token. Path ''.");
  }
  unexpected() {
    this.fail(`Unexpected character encountered while parsing value: ${this.char}.`);
  }

  // The first value of the text; what follows it is ignored. A text without a value is null.
  document() {
    this.take(SPACE);
    const commented = this.char === '/';
    while (this.char === '/') {
      if (!this.take(COMMENT)) unrecorded();
      this.take(SPACE);
    }
    if (this.char === undefined) return commented ? unrecorded() : null;
    if (this.char === ']') this.fail('JsonToken EndArray is not valid for closing JsonType None.', this.at + 1);
    return this.value('');
  }
  // The value at `path`, which a value that is no object or array has only when it is read.
  value(path) {
    const { char } = this;
    if (char === undefined) return this.ended();
    if (char === '{' || char === '[') return this.container(char, path);
    if (Object.hasOwn(TEXT, char)) return this.string(char);
    if (/[-.\d]/.test(char)) return this.number();
    if (Object.hasOwn(WORDS, char)) return this.word(char);
    return /[\]),/]/.test(char) ? unrecorded() : this.unexpected();
  }
  container(open, path) {
    if (++this.depth > MAX_DEPTH) unrecorded();
    this.at++;
    this.path = path;
    const value = open === '{' ? this.object(path) : this.array(path);
    this.depth--;
    return value;
  }
  array(path) {
    const values = [];
    for (;;) {
      this.take(SPACE);
      if (this.closed(']')) return values;
      const at = `${path}[${values.length}]`;
      // A comma without a value before it stands for null.
      values.push(this.char === ',' ? null : this.value(at));
      this.path = at;
      if (this.separated(']')) return values;
    }
  }
  object(path) {
    const result = {};
    for (;;) {
      this.take(SPACE);
      if (this.closed('}')) break;
      const name = this.name();
      this.path = pathOf(path, name);
      const at = this.path;
      this.take(SPACE);
      const value = this.value(at);
      Object.defineProperty(result, name, { value, enumerable: true, configurable: true, writable: true });
      this.path = at;
      if (this.separated('}')) break;
    }
    return isExactNumeric(result) ? unrecorded() : result;
  }
  closed(close) {
    if (this.char === undefined) this.ended();
    if (this.char !== close) return false;
    this.at++;
    return true;
  }
  // After a value: whether the object or array ends here. Another value follows a comma, also one that is not there.
  separated(close) {
    this.take(SPACE);
    if (this.closed(close)) return true;
    if (/[\]}/]/.test(this.char)) unrecorded();
    if (this.char !== ',') this.fail(`After parsing a value an unexpected character was encountered: ${this.char}.`);
    this.at++;
    return false;
  }
  // The name of a property and its colon.
  name() {
    const { char } = this,
      quoted = Object.hasOwn(TEXT, char);
    if (char === '/') unrecorded();
    const name = quoted ? this.string(char) : this.take(NAME);
    if (!quoted && !name) this.fail(`Invalid property identifier character: ${char}.`);
    if (!quoted && !/[\s:]/.test(this.char ?? '')) unrecorded();
    this.take(SPACE);
    if (this.char === undefined) unrecorded();
    if (this.char !== ':')
      this.fail(`Invalid character after parsing property name. Expected ':' but got: ${this.char}.`);
    this.at++;
    return name;
  }
  string(quote) {
    this.at++;
    let value = '';
    for (;;) {
      value += this.take(TEXT[quote]);
      if (this.char === quote) break;
      const letter = this.text[this.at + 1];
      if (letter === undefined) this.fail(`Unterminated string. Expected delimiter: ${quote}.`, this.text.length);
      this.at += 2;
      if (letter === 'u') value += this.codeUnit();
      else if (Object.hasOwn(ESCAPES, letter)) value += ESCAPES[letter];
      else this.fail(`Bad JSON escape sequence: \\${letter}.`);
    }
    this.at++;
    return value;
  }
  codeUnit() {
    const digits = this.take(/[\da-f]{4}/iy);
    return digits ? String.fromCodePoint(Number.parseInt(digits, 16)) : unrecorded();
  }
  number() {
    const token = this.take(NUMBER);
    if (token === '-' && this.char === 'I') unrecorded();
    if (!/[\s,}\])/]/.test(this.char ?? ' '))
      this.fail(`Unexpected character encountered while parsing number: ${this.char}.`);
    const decimal = decimalOf(token);
    if (decimal === null) this.fail(`Input string '${token}' is not a valid number.`);
    return exactNumeric(decimal);
  }
  word(letter) {
    const [word, kind, value] = WORDS[letter],
      { text, at } = this,
      next = text[at + 1];
    if (letter === 'n' && next === 'e') {
      const date = this.take(NEW_DATE);
      return date ? dateOf(date.slice('new Date('.length, -1)) : unrecorded();
    }
    if (letter === 'n' && next !== undefined && next !== 'u') this.unexpected();
    if (text.length - at < word.length) this.fail('Unexpected end when reading JSON.', text.length);
    let end = at;
    while (end - at < word.length && text[end] === word[end - at]) end++;
    if (end - at < word.length || !/[\s,}\]/]/.test(text[end] ?? ' ')) this.fail(`Error parsing ${kind} value.`, end);
    this.at = end;
    return value;
  }
}

/** The first value of a text that is not strict JSON, or a JsonTextError. */
export const readJsonText = (text) => new Reader(text).document();
