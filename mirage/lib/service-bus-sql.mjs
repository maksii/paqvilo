// The SQL filters and actions of Service Bus subscription rules, compiled to functions over one message.
// Syntax: https://learn.microsoft.com/azure/service-bus-messaging/service-bus-messaging-sql-filter
//         https://learn.microsoft.com/azure/service-bus-messaging/service-bus-messaging-sql-rule-action
// Values: an integer is a bigint, a real number a number, and an unknown value or NULL is undefined.
import { randomUUID } from 'node:crypto';
import { ServiceBusError } from './service-bus-errors.mjs';

const MAX_EXPRESSION = 1024; // characters, the service's quota for a filter condition and for an action
const MAX_COMPILED = 1000;
// Tried in this order at each position after white space.
const SPACE = /\s*/y;
const TOKENS = [
  [/\d*\.\d+(?:e[+-]?\d+)?/iy, realToken],
  [/\d+\.?e[+-]?\d+/iy, realToken],
  [/\d+\./y, realToken],
  [/\d+/y, (text) => ({ value: BigInt(text) })],
  [/'(?:[^']|'')*'/y, (text) => ({ value: text.slice(1, -1).replaceAll("''", "'") })],
  [/\[(?:[^\]]|\]\])+\]/y, (text) => ({ name: text.slice(1, -1).replaceAll(']]', ']') })],
  [/"(?:[^"]|"")+"/y, (text) => ({ name: text.slice(1, -1).replaceAll('""', '"') })],
  [/\p{L}[\p{L}\p{Nd}_]*/uy, wordToken],
  [/<>|!=|>=|<=|[=<>+\-*/%(),.;]/y, (sign) => ({ sign })],
];
const RESERVED = new Set(
  'and or not is null in like escape exists true false set remove'.split(' '), // never a property name without brackets
);

const syntax = (message) => new ServiceBusError('InvalidRequest', `The SQL expression is not valid: ${message}`);
/** A filter or action that cannot be evaluated for one message, which the subscription then dead-letters. */
export class RuleEvaluationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RuleEvaluationError';
  }
}
const fault = (message) => new RuleEvaluationError(message);

function realToken(text) {
  return { value: Number(text) };
}
function wordToken(word) {
  const sign = word.toLowerCase();
  return RESERVED.has(sign) ? { sign } : { name: word, plain: true };
}
function matchAt(pattern, text, at) {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0];
}
function tokensOf(source) {
  if (typeof source !== 'string' || !source.trim()) throw syntax('it is empty.');
  if (source.length > MAX_EXPRESSION) throw syntax(`it is longer than ${MAX_EXPRESSION} characters.`);
  const tokens = [];
  const text = source.trimEnd();
  for (let at = 0; at < text.length;) {
    at += matchAt(SPACE, text, at).length;
    const start = at;
    for (const [pattern, token] of TOKENS) {
      const found = matchAt(pattern, text, start);
      if (!found) continue;
      tokens.push(token(found));
      at += found.length;
      break;
    }
    if (at === start) throw syntax(`unexpected text at character ${at + 1}.`);
  }
  return tokens;
}

// --- Operators over known and unknown values
const isNumber = (value) => typeof value === 'number' || typeof value === 'bigint';
const kindOf = (value) => {
  if (isNumber(value)) return 'a number';
  if (value instanceof Date) return 'a date';
  return typeof value === 'string' ? 'text' : 'true or false';
};
function arithmetic(sign, left, right) {
  if (left === undefined || right === undefined) return undefined;
  if (sign === '+' && typeof left === 'string' && typeof right === 'string') return left + right;
  if (!isNumber(left) || !isNumber(right))
    throw fault(`'${sign}' cannot combine ${kindOf(left)} and ${kindOf(right)}.`);
  const whole = typeof left === 'bigint' && typeof right === 'bigint';
  const [a, b] = whole ? [left, right] : [Number(left), Number(right)];
  if (whole && b === 0n && (sign === '/' || sign === '%')) throw fault('a whole number is divided by zero.');
  const result = { '+': () => a + b, '-': () => a - b, '*': () => a * b, '/': () => a / b, '%': () => a % b }[sign]();
  return whole ? BigInt.asIntN(64, result) : result;
}
function comparison(sign, left, right) {
  if (left === undefined || right === undefined) return undefined;
  if (kindOf(left) !== kindOf(right)) throw fault(`${kindOf(left)} cannot be compared with ${kindOf(right)}.`);
  const [a, b] = left instanceof Date ? [left.getTime(), right.getTime()] : [left, right];
  // Not ===: a bigint and a number of the same value are equal.
  const equal = a <= b && a >= b;
  if (sign === '=') return equal;
  if (sign === '<>' || sign === '!=') return !equal;
  if (typeof a === 'boolean') throw fault(`'${sign}' cannot order true and false.`);
  return { '<': a < b, '<=': a <= b, '>': a > b, '>=': a >= b }[sign];
}
function likeParts(pattern, escape) {
  const parts = [];
  const characters = [...pattern];
  for (let at = 0; at < characters.length; at += 1) {
    if (escape !== undefined && characters[at] === escape && at + 1 < characters.length) {
      at += 1;
      parts.push({ character: characters[at] });
    } else if (characters[at] === '%') parts.push({ any: true });
    else parts.push(characters[at] === '_' ? { one: true } : { character: characters[at] });
  }
  return parts;
}
/** LIKE: `%` is any text and `_` one character. Walks both texts once per `%`, so no pattern is slow. */
function like(text, pattern, escape) {
  const parts = likeParts(pattern, escape),
    letters = [...text];
  let part = 0,
    back = -1,
    from = 0;
  for (let at = 0; at < letters.length;) {
    if (parts[part]?.any) {
      back = part;
      part += 1;
      from = at;
    } else if (parts[part] && (parts[part].one || parts[part].character === letters[at])) {
      part += 1;
      at += 1;
    } else if (back >= 0) {
      from += 1;
      at = from;
      part = back + 1;
    } else return false;
  }
  return parts.slice(part).every(({ any }) => any);
}
const textOperand = (value) => {
  if (typeof value !== 'string') throw fault(`LIKE needs text, not ${kindOf(value)}.`);
  return value;
};
const truth = (value) => {
  if (value !== undefined && typeof value !== 'boolean') throw fault(`${kindOf(value)} is not a condition.`);
  return value;
};

/** A parser of one expression. Every node is a function of the message view: { user(name), has(name), system(name) }. */
class Parser {
  constructor(source) {
    this.tokens = tokensOf(source);
    this.at = 0;
  }
  /** Takes the next token when it is one of the signs. */
  take(...signs) {
    const sign = this.tokens[this.at]?.sign;
    if (!sign || !signs.includes(sign)) return null;
    this.at += 1;
    return sign;
  }
  need(sign) {
    if (!this.take(sign)) throw syntax(`'${sign.toUpperCase()}' is missing.`);
  }
  end() {
    if (this.at < this.tokens.length) throw syntax('there is text after its end.');
  }
  condition() {
    let left = this.conjunction();
    while (this.take('or')) {
      const [first, second] = [left, this.conjunction()];
      left = (view) => {
        const a = truth(first(view));
        if (a === true) return true;
        const b = truth(second(view));
        return b === true || (a === false && b === false ? false : undefined);
      };
    }
    return left;
  }
  conjunction() {
    let left = this.negation();
    while (this.take('and')) {
      const [first, second] = [left, this.negation()];
      left = (view) => {
        const a = truth(first(view));
        if (a === false) return false;
        const b = truth(second(view));
        return b === false ? false : a && b;
      };
    }
    return left;
  }
  negation() {
    if (!this.take('not')) return this.predicate();
    const operand = this.negation();
    return (view) => {
      const value = truth(operand(view));
      return value === undefined ? undefined : !value;
    };
  }
  predicate() {
    if (this.take('exists')) {
      this.need('(');
      const property = this.property();
      this.need(')');
      return (view) => property.exists(view);
    }
    const left = this.sum();
    const sign = this.take('=', '<>', '!=', '>', '>=', '<', '<=');
    if (sign) {
      const right = this.sum();
      return (view) => comparison(sign, left(view), right(view));
    }
    if (this.take('is')) {
      const not = this.take('not') !== null;
      this.need('null');
      return (view) => (left(view) === undefined) !== not;
    }
    const not = this.take('not') !== null;
    const test = this.membership(left) ?? this.pattern(left);
    if (!test) {
      if (not) throw syntax("'IN' or 'LIKE' is missing after 'NOT'.");
      return left;
    }
    return (view) => {
      const value = test(view);
      return value === undefined || !not ? value : !value;
    };
  }
  membership(left) {
    if (!this.take('in')) return null;
    this.need('(');
    const items = [this.sum()];
    while (this.take(',')) items.push(this.sum());
    this.need(')');
    return (view) => {
      const value = left(view);
      if (value === undefined) return undefined;
      const found = new Set(items.map((item) => comparison('=', value, item(view))));
      if (found.has(true)) return true;
      return found.has(undefined) ? undefined : false;
    };
  }
  pattern(left) {
    if (!this.take('like')) return null;
    const pattern = this.sum();
    const escape = this.take('escape') ? this.sum() : null;
    return (view) => {
      const values = [left(view), pattern(view), ...(escape ? [escape(view)] : [])];
      if (values.includes(undefined)) return undefined;
      const [text, wanted, mark] = values.map(textOperand);
      if (escape && [...mark].length !== 1) throw fault('ESCAPE needs one character.');
      return like(text, wanted, mark);
    };
  }
  sum() {
    return this.chain(['+', '-'], () => this.product());
  }
  product() {
    return this.chain(['*', '/', '%'], () => this.unary());
  }
  chain(signs, operand) {
    let left = operand();
    for (let sign = this.take(...signs); sign; sign = this.take(...signs)) {
      const [first, second, operator] = [left, operand(), sign];
      left = (view) => arithmetic(operator, first(view), second(view));
    }
    return left;
  }
  unary() {
    const sign = this.take('+', '-');
    if (!sign) return this.primary();
    const operand = this.unary();
    return (view) => {
      const value = operand(view);
      if (value === undefined) return undefined;
      if (!isNumber(value)) throw fault(`'${sign}' needs a number, not ${kindOf(value)}.`);
      return sign === '-' ? -value : value;
    };
  }
  primary() {
    if (this.take('(')) {
      const inner = this.condition();
      this.need(')');
      return inner;
    }
    const word = this.take('null', 'true', 'false');
    if (word) return () => ({ true: true, false: false })[word];
    const token = this.tokens[this.at];
    if (token && Object.hasOwn(token, 'value')) {
      this.at += 1;
      return () => token.value;
    }
    return this.call() ?? this.property().read;
  }
  // newid(), property(name) and p(name). Any other plain word before a parenthesis is a function that does not exist.
  call() {
    const token = this.tokens[this.at];
    if (!token?.plain || this.tokens[this.at + 1]?.sign !== '(') return null;
    this.at += 2;
    const name = token.name.toLowerCase();
    if (!['newid', 'property', 'p'].includes(name)) throw syntax(`there is no function '${token.name}'.`);
    const argument = name === 'newid' ? null : this.sum();
    this.need(')');
    if (!argument) return () => randomUUID();
    return (view) => {
      const property = argument(view);
      return property === undefined ? undefined : view.user(textOperand(property));
    };
  }
  /** `[scope.]name` → { name, system, read(view), exists(view) } */
  property() {
    const next = () => {
      const token = this.tokens[this.at];
      if (token?.name === undefined) throw syntax('a property name or a value is missing.');
      this.at += 1;
      return token;
    };
    const first = next();
    if (!this.take('.'))
      return { name: first.name, read: (view) => view.user(first.name), exists: (view) => view.has(first.name) };
    const scope = first.name.toLowerCase(),
      { name } = next();
    if (scope === 'user') return { name, read: (view) => view.user(name), exists: (view) => view.has(name) };
    if (scope !== 'sys') throw syntax(`'${first.name}' is not a scope; use 'sys' or 'user'.`);
    return {
      name,
      system: true,
      read: (view) => view.system(name),
      exists: (view) => view.system(name) !== undefined,
    };
  }
}

function filterOf(source) {
  const parser = new Parser(source);
  const condition = parser.condition();
  parser.end();
  return (view) => truth(condition(view)) === true;
}
function actionOf(source) {
  const parser = new Parser(source);
  const steps = [];
  while (parser.at < parser.tokens.length) {
    const verb = parser.take('set', 'remove');
    if (!verb) throw syntax("a statement starts with 'SET' or 'REMOVE'.");
    const { name, system = false } = parser.property();
    if (verb === 'remove') {
      if (system) throw syntax('only a user property can be removed.');
      steps.push(() => ({ name, remove: true }));
    } else {
      parser.need('=');
      const value = parser.sum();
      steps.push((view) => ({ name, system, value: value(view) }));
    }
    while (parser.take(';', ','));
  }
  return steps;
}
/** Compiled expressions by source; a topic evaluates the same few for every message. */
function remembered(compile) {
  const known = new Map();
  return (source) => {
    if (!known.has(source)) {
      const compiled = compile(source);
      if (known.size >= MAX_COMPILED) known.clear();
      known.set(source, compiled);
    }
    return known.get(source);
  };
}
/** An expression → (view) => whether the message matches. Throws a ServiceBusError for wrong syntax. */
export const sqlFilter = remembered(filterOf);
/** An expression → its steps, each (view) => { name, system, value } or { name, remove }. Throws for wrong syntax. */
export const sqlAction = remembered(actionOf);
