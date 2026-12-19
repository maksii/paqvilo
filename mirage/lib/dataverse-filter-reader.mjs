// The expression reader of a direct Dataverse Web API request: the lexer of its query options and the grammar of a $filter,
// whose refusals name a position in the text. The other options read their expressions with it (dataverse-option-reader.mjs);
// the operand types and the operators a query cannot express are checked on the tree (dataverse-filter-checks.mjs).
// Evidence: the Dataverse filter and option runs of 2026-12-17 (about 2,600 texts).
import { DataError } from './data-error.mjs';
import { CRM_FUNCTIONS } from './dataverse-conditions.mjs';
import { dataverseNumberLiteralKind } from './dataverse-query-literals.mjs';
import {
  exactDate,
  exactDateTime,
  exactTime,
  isDuration,
  listValues,
  parseGuidText,
} from './dataverse-filter-values.mjs';
import { parseNumericLiteral } from './exact-numeric.mjs';

const refuse = (message, status = 400, code = 'InvalidQuery', innerCode = '0x80060888') => {
  throw new DataError(message, status, code, { innerCode });
};

const IDENTIFIER_START = /[\p{L}\p{Nl}_$]/u;
const IDENTIFIER = /[\p{L}\p{Nl}\p{Nd}\p{Mn}\p{Mc}\p{Pc}\p{Cf}]/u;
const SPACE = /\s/u;
const DIGIT = /\d/;
const PUNCTUATION = new Set('(),=/?.*:;');
const NUMBER_SUFFIX = { m: 'Edm.Decimal', d: 'Edm.Double', f: 'Edm.Single', l: 'Edm.Int64' };
const SPECIAL_NUMBERS = new Map([
  ['INF', { edm: 'Edm.Double', value: Infinity }],
  ['NaN', { edm: 'Edm.Double', value: Number.NaN }],
  ['INFf', { edm: 'Edm.Single', value: Infinity }],
  ['NaNf', { edm: 'Edm.Single', value: Number.NaN }],
]);
// prefix'…' literals. Any other prefix reads as text the service cannot convert.
const SHAPES = new Map(
  ['Point', 'LineString', 'Polygon', 'MultiPoint', 'MultiLineString', 'MultiPolygon'].map((name) => [
    name.toLowerCase(),
    name,
  ]),
);
// A shape's text: an optional SRID, the shape's name and its coordinates in parentheses, with white space around them.
const SHAPE_HEAD = /^(?:SRID=\d+;)?\s*(point|linestring|polygon|multipoint|multilinestring|multipolygon)\s*\(/i;
const SHAPE_COORDINATES = /^[-\d\s.,()e]{2,}$/i;
// The name of the shape a geography or geometry text writes, or null. Read on the trimmed text (trim and \s remove the
// same characters): after the opening parenthesis come at least one coordinate character and the closing one.
function shapeName(value) {
  const text = value.trim();
  const head = SHAPE_HEAD.exec(text);
  if (!head) return null;
  const coordinates = text.slice(head[0].length);
  return SHAPE_COORDINATES.test(coordinates) && coordinates.endsWith(')') ? head[1] : null;
}
const QUOTED_TYPES = {
  duration: 'Edm.Duration',
  binary: 'Edm.Binary',
  geography: 'Edm.Geography',
  geometry: 'Edm.Geometry',
};

/**
 * The tokens of an option text, read one at a time: a malformed token is refused when the reader reaches it. `semicolons`:
 * whether a semicolon is a token, which it is not in a list of columns or navigations.
 */
const SQUARE = { '[': 1, ']': -1 };
// The position of the quote that closes the JSON string opened at `at` (a backslash escapes the next character), or -1.
function jsonStringEnd(text, at) {
  for (let end = at + 1; end < text.length; end++) {
    if (text[end] === '\\') end++;
    else if (text[end] === '"') return end;
  }
  return -1;
}

export function optionLexer(text, { semicolons = true } = {}) {
  const invalidCharacter = (at) =>
    refuse(`Syntax error: character '${text[at]}' is not valid at position ${at} in '${text}'.`);
  let index = 0;
  const digits = (from) => {
    let at = from;
    while (DIGIT.test(text[at] ?? '')) at++;
    return at;
  };
  const someDigits = (from) => {
    if (!DIGIT.test(text[from] ?? '')) refuse(`A digit was expected at position ${from} in '${text}'.`);
    return digits(from);
  };
  const closingQuote = (from, message) => {
    let at = from;
    for (;;) {
      at = text.indexOf("'", at + 1);
      if (at < 0) refuse(`${message} at position ${text.length} in '${text}'.`);
      if (text[at + 1] !== "'") return at + 1;
      at++;
    }
  };
  // A quoted text is passed over whole; inside brackets (a JSON list) so is a double-quoted one with its escapes, whose
  // apostrophes quote nothing (live cov8-odata-query function.doubleQuotedStringList, .inline). The position of its
  // closing quote, -1 for none, or null where no quoted text starts.
  const quotedEnd = (at, square) => {
    if (text[at] === "'") return text.indexOf("'", at + 1);
    if (text[at] === '"' && square > 0) return jsonStringEnd(text, at);
    return null;
  };
  const balanced = (from, open, close) => {
    let depth = 0;
    let square = 0;
    let at = from;
    while (at < text.length) {
      const quoted = quotedEnd(at, square);
      if (quoted != null) {
        at = quoted;
        if (at < 0) break;
      } else {
        square += SQUARE[text[at]] ?? 0;
        if (text[at] === open) depth++;
        else if (text[at] === close && --depth === 0) return at + 1;
      }
      at++;
    }
    return refuse('Found an unbalanced bracket expression.');
  };
  const token = (kind, at, end, rest = {}) => {
    index = end;
    return { kind, at, text: text.slice(at, end), ...rest };
  };
  // The run up to a separator, as the reader tries it for a date, a time and a GUID.
  const run = (from) => /^[^ ,)]*/.exec(text.slice(from))[0];
  const temporal = (at, end) => {
    const value = run(at);
    if (text[end] === '-') {
      const date = exactDate(value);
      if (date)
        return token('literal', at, at + value.length, { literal: { kind: 'datetime', value: date, edm: 'Edm.Date' } });
      const time = exactDateTime(value, refuse);
      if (time)
        return token('literal', at, at + value.length, {
          literal: { kind: 'datetime', value: time, edm: 'Edm.DateTimeOffset' },
        });
    }
    if (text[end] === ':' && exactTime(value))
      return token('literal', at, at + value.length, { literal: { kind: 'time', value, edm: 'Edm.TimeOfDay' } });
    return guid(at);
  };
  const guid = (at) => {
    const value = run(at);
    return value.length === 36 && value[8] === '-' && parseGuidText(value)
      ? token('literal', at, at + 36, { literal: { kind: 'guid', value: value.toLowerCase(), edm: 'Edm.Guid' } })
      : null;
  };
  const number = (at) => {
    if (/^0x/i.test(text.slice(at, at + 2))) {
      const end = at + /^0x[\da-f]*/i.exec(text.slice(at))[0].length;
      return token('binary', at, end);
    }
    let end = digits(at + 1);
    const special = /[-:\p{L}]/u.test(text[end] ?? '') && temporal(at, end);
    if (special) return special;
    if (text[end] === '.') end = someDigits(end + 1);
    if (/e/i.test(text[end] ?? '')) end = someDigits(/[+-]/.test(text[end + 1] ?? '') ? end + 2 : end + 1);
    const suffix = NUMBER_SUFFIX[(text[end] ?? '').toLowerCase()];
    if (suffix) return token('number', at, end + 1, { edm: suffix });
    const raw = text.slice(at, end);
    const edm = dataverseNumberLiteralKind(raw);
    if (edm === null) refuse(`Numeric string '${raw}' is not a valid Int32/Int64/Double/Decimal.`);
    return token('number', at, end, { edm });
  };
  const word = (at) => {
    let end = at + 1;
    while (IDENTIFIER.test(text[end] ?? '')) end++;
    if (text[end] === '-') {
      const value = guid(at);
      if (value) return value;
    }
    const name = text.slice(at, end);
    if (text[end] === "'")
      return token('quoted', at, closingQuote(end, 'There is an unterminated literal'), { prefix: name });
    const special = SPECIAL_NUMBERS.get(name);
    if (special) return token('number', at, end, special);
    if (name === 'null') return token('literal', at, end, { literal: { kind: 'null', value: null } });
    if (name === 'true' || name === 'false')
      return token('literal', at, end, { literal: { kind: 'boolean', value: name === 'true', edm: 'Edm.Boolean' } });
    return token('identifier', at, end);
  };
  const string = (at) => {
    const end = closingQuote(at, 'There is an unterminated string literal');
    const value = text.slice(at + 1, end - 1).replaceAll("''", "'");
    return token('literal', at, end, { literal: { kind: 'string', value, edm: 'Edm.String' } });
  };
  // A minus sign: a negative number, a negative infinity, or the operator.
  const minus = (at) => {
    if (DIGIT.test(text[at + 1] ?? '')) return number(at);
    const infinity = /^-(INFf?)(?![\p{L}\p{Nd}_])/u.exec(text.slice(at));
    if (infinity)
      return token('number', at, at + infinity[0].length, {
        ...SPECIAL_NUMBERS.get(infinity[1]),
        value: -Infinity,
      });
    return token('minus', at, at + 1);
  };
  const alias = (at) => {
    if (at + 1 === text.length) refuse(`Syntax error at position ${at + 1} in '${text}'.`);
    if (!IDENTIFIER_START.test(text[at + 1])) invalidCharacter(at + 1);
    let end = at + 2;
    while (IDENTIFIER.test(text[end] ?? '')) end++;
    return token('alias', at, end);
  };
  return {
    // operand: the operand of `in`, whose parentheses hold a list.
    next(operand = false) {
      while (index < text.length && SPACE.test(text[index])) index++;
      const at = index,
        character = text[at];
      if (at >= text.length) return { kind: 'end', at: text.length, text: '' };
      if (operand && character === '(') return token('list', at, balanced(at, '(', ')'));
      if (character === '[') return token('bracketed', at, balanced(at, '[', ']'));
      if (character === '{') return token('braced', at, balanced(at, '{', '}'));
      if (character === "'") return string(at);
      if (character === '-') return minus(at);
      if (PUNCTUATION.has(character) && (semicolons || character !== ';')) return token(character, at, at + 1);
      if (DIGIT.test(character)) return number(at);
      if (IDENTIFIER_START.test(character)) return word(at);
      if (character === '@') return alias(at);
      return invalidCharacter(at);
    },
    // Whether a `(` follows the current token with nothing between them.
    opens: () => text[index] === '(',
    /** The text in parentheses whose first one is at `at`, read past as a whole. */
    enclosed(at) {
      index = balanced(at, '(', ')');
      return text.slice(at, index);
    },
  };
}

const COMPARISON = new Set(['eq', 'ne', 'gt', 'ge', 'lt', 'le']);
const ADDITIVE = new Set(['add', 'sub']);
const MULTIPLICATIVE = new Set(['mul', 'div', 'mod']);
const STRING_FUNCTIONS = new Set(['contains', 'startswith', 'endswith']);
const CRM_NAMESPACE = 'Microsoft.Dynamics.CRM.';

const numberInRange = (raw, edm) => {
  const digits = raw.replace(/[mdfl]$/i, '');
  const value = Number(digits);
  if (raw.startsWith('--')) return false;
  switch (edm) {
    case 'Edm.Int64':
      return (
        /^-?\d+$/.test(digits) && BigInt(digits) >= -9223372036854775808n && BigInt(digits) <= 9223372036854775807n
      );
    case 'Edm.Decimal':
      return Math.abs(value) < 79228162514264337593543950336;
    case 'Edm.Single':
      return Number.isFinite(Math.fround(value));
    case 'Edm.Double':
      return Number.isFinite(value);
    default:
      return true;
  }
};

// The service reads and binds an expression to a depth of 800. One inside brackets or among the arguments of a function
// is eight levels deeper, the operand of `not` and of a minus one; every operator of a chain is a level of the bound tree
// (live 2026-12-17: 99 brackets, 88 times not(, 792 times not, 800 operands).
const RECURSION_LIMIT = 800;
const LEVEL = 8;
const RECURSION_MESSAGE = 'Recursion depth exceeded allowed limit.';
function assertTreeDepth(tree) {
  const open = [[tree, 1]];
  while (open.length) {
    const [node, depth] = open.pop();
    const own = node.type === 'path' ? depth + node.segments.length - 1 : depth;
    if (own > RECURSION_LIMIT) refuse(RECURSION_MESSAGE);
    for (const child of [node.left, node.right, node.operand, node.target, node.parent, node.body, node.args].flat())
      if (child && typeof child === 'object' && typeof child.type === 'string') open.push([child, own + 1]);
  }
}

/**
 * A reader of the expressions in an option text, for the option's own grammar to drive: the current `token`, `advance`, and
 * the expression that starts there. `limits` bounds the number of conditions; `parameters` keeps a
 * parameter alias a node of its own, which $apply and $expand have no value for.
 */
export function expressionReader(
  source,
  { aliases = {}, limits, parameters = false, expansions = { count: 0 } },
  aliasDepth = 0,
) {
  const text = String(source);
  const tokens = optionLexer(text);
  let token = tokens.next();
  let conditions = 0;
  let depth = LEVEL;
  const advance = (operand) => {
    const taken = token;
    token = tokens.next(operand);
    return taken;
  };
  const syntaxError = () => refuse(`Syntax error at position ${token.at + token.text.length} in '${text}'.`);
  const isWord = (...names) => token.kind === 'identifier' && names.includes(token.text);
  const nested = (read, levels = LEVEL) => {
    depth += levels;
    if (depth > RECURSION_LIMIT) refuse(RECURSION_MESSAGE);
    try {
      return read();
    } finally {
      depth -= levels;
    }
  };
  const condition = (node) => {
    conditions++;
    return node;
  };
  const identifier = () => {
    if (token.kind !== 'identifier') refuse(`An identifier was expected at position ${token.at}.`);
    return advance().text;
  };

  const numberNode = ({ text: raw, edm, value, at }, unrecognised = value !== undefined && /^-.*NaN|^--/.test(raw)) => {
    if (unrecognised || (value === undefined && !numberInRange(raw, edm)))
      refuse(`Unrecognized '${edm}' literal '${raw}' at '${at}' in '${text}'.`);
    const digits = raw.replace(/[mdfl]$/i, '');
    // A number too small for any column is read as zero.
    const read = value ?? (Number(digits) === 0 ? 0 : parseNumericLiteral(digits));
    return { type: 'literal', kind: 'number', value: read, raw, edm };
  };
  const quotedNode = ({ prefix, text: raw, at }) => {
    const value = raw.slice(prefix.length + 1, -1);
    const edm = QUOTED_TYPES[prefix.toLowerCase()];
    if (edm === 'Edm.Duration' && isDuration(value)) return { type: 'literal', kind: 'duration', value, edm };
    if (edm === 'Edm.Binary' && /^[\w+/-]*={0,2}$/.test(value)) return { type: 'literal', kind: 'binary', value, edm };
    const shape = edm?.startsWith('Edm.Geo') ? shapeName(value) : null;
    if (shape) return { type: 'literal', kind: 'geo', value, edm: edm + SHAPES.get(shape.toLowerCase()) };
    const tag = edm?.startsWith('Edm.Geo') ? ` with reason 'Unknown Tagged Text "${/^\w*/.exec(value)[0]}".'` : '';
    return refuse(`Unrecognized '${edm ?? 'Edm.String'}' literal '${raw}' at '${at}' in '${text}'${tag}.`);
  };
  const aliasNode = () => {
    const name = advance().text;
    if (!Object.hasOwn(aliases, name))
      return { type: 'literal', kind: 'null', value: null, alias: true, parameter: parameters };
    // Every use of a parameter is read anew, also the ones inside other parameters.
    // A parameter that names itself, at any remove, is read until the reader's depth runs out (live cov-odata-query
    // filter.aliasCycle).
    if (aliasDepth > 8) refuse('Recursion depth exceeded allowed limit.');
    if (++expansions.count > limits.conditions)
      refuse('OData parameter aliases are nested too deeply', 400, 'UnsupportedQuery');
    const node = readNativeFilter(aliases[name], { aliases, limits, parameters, expansions }, aliasDepth + 1);
    return { ...node, alias: true, aliases: (node.aliases ?? 0) + 1, parameter: parameters };
  };

  // name=value arguments of a Dataverse query function; the comma between two of them may be missing.
  const namedArguments = () => {
    const params = [];
    while (token.kind !== ')') {
      if (token.kind !== 'identifier') syntaxError();
      const name = advance().text;
      if (token.kind !== '=') syntaxError();
      advance();
      params.push({ name, value: nested(expression) });
      if (token.kind !== ',') continue;
      const comma = advance();
      if (token.kind === ')') refuse(`Syntax error at position ${comma.at + 1} in '${text}'.`);
    }
    return params;
  };
  const callArguments = () => {
    const list = [];
    if (token.kind === ')') return list;
    for (;;) {
      list.push(nested(expression));
      if (token.kind !== ',') return list;
      advance();
    }
  };
  const crmFunction = (name, params) => {
    const short = name.split('.').at(-1);
    const spec = Object.hasOwn(CRM_FUNCTIONS, short) ? CRM_FUNCTIONS[short] : null;
    const declared = ['PropertyName', ...(spec ? CRM_PARAMETERS[spec.values] : [])];
    const given = new Set(params.map((param) => param.name));
    if (given.size < params.length)
      refuse('Parameter or entity key names must be unique. There is most likely an error in the model.');
    // The overload is found by the exact parameter names, so a missing or an extra one leaves no such function. Its values
    // are then taken in the order the request writes them.
    if (!spec || given.size !== declared.length || declared.some((key) => !given.has(key)))
      return { type: 'unknownFunction', name };
    return condition({
      type: 'crm',
      name: short,
      operator: spec.operator,
      shape: spec.values,
      inputs: params,
      params: Object.fromEntries(declared.map((key, index) => [key, queryFunctionValue(params[index], key)])),
    });
  };
  const call = (name) => {
    advance(); // (
    const lookahead = token.kind === 'identifier' && /^\s*=/.test(text.slice(token.at + token.text.length));
    const params = lookahead ? namedArguments() : null;
    const list = params ? [] : callArguments();
    if (token.kind !== ')') refuse(`')' or ',' expected at position ${token.at} in '${text}'.`);
    advance();
    if (params) return name.startsWith(CRM_NAMESPACE) ? crmFunction(name, params) : { type: 'unknownFunction', name };
    if (STRING_FUNCTIONS.has(name)) return condition({ type: 'string', name, args: list });
    return { type: 'function', name, args: list };
  };
  // A name with its dots: a type, or a function's namespace.
  const dotted = (first) => {
    let name = first;
    while (token.kind === '.') {
      advance();
      if (token.kind === 'quoted')
        refuse(`The string '${name}.${token.text}' is not a valid enumeration type constant.`);
      if (token.kind !== 'identifier') syntaxError();
      name += `.${token.text}`;
      const opens = tokens.opens();
      advance();
      if (opens) return { name, opens };
    }
    return { name, opens: false };
  };
  const named = () => {
    const opens = tokens.opens();
    const first = advance().text;
    return opens ? { name: first, opens } : dotted(first);
  };
  const primaryStart = () => {
    switch (token.kind) {
      case 'literal':
        return { type: 'literal', ...advance().literal };
      case 'number': {
        const node = numberNode(token);
        advance();
        return node;
      }
      case 'quoted': {
        const node = quotedNode(token);
        advance();
        return node;
      }
      case 'bracketed':
      case 'braced':
        return { type: 'literal', kind: 'string', edm: 'Edm.String', bracketed: token.kind, value: advance().text };
      case 'binary':
        return refuse(`Unrecognized 'Edm.Binary' literal '${token.text}' at '${token.at}' in '${text}'.`);
      case 'alias':
        return aliasNode();
      case '*':
        return refuse("An unsupported query token kind 'Star' was found.");
      case '(': {
        advance();
        const inner = nested(expression);
        if (token.kind !== ')') refuse(`')' or operator expected at position ${token.at} in '${text}'.`);
        advance();
        return inner;
      }
      case 'identifier': {
        const { name, opens } = named();
        if (opens) return call(name);
        return name.includes('.') && token.kind !== '/'
          ? { type: 'typeName', value: name }
          : { type: 'path', segments: [name] };
      }
      default:
        return refuse(`Expression expected at position ${token.at} in '${text}'.`);
    }
  };
  const assertCountOptions = () => {
    const [first] = /^[^\s=]*/.exec(text.slice(token.at + 1).trimStart());
    if (first.startsWith(')')) refuse('Empty parenthesis not allowed.');
    if (first !== '$filter' && first !== '$search')
      refuse('Only $filter and $search query options are allowed within $count.');
  };
  const lambda = (kind, parent) => {
    if (token.kind !== '(') refuse(`'(' expected at position ${token.at} in '${text}'.`);
    advance();
    const path = parent.type === 'path' ? parent.segments : [];
    const owner = parent.type === 'path' ? {} : { parent };
    if (token.kind === ')') {
      advance();
      if (kind === 'all') refuse("'all' filter can not be empty. ");
      return condition({ type: 'lambda', kind, path, variable: null, body: null, ...owner });
    }
    const variable = identifier();
    if (token.kind !== ':') syntaxError();
    advance();
    const body = nested(expression);
    if (token.kind !== ')') refuse(`')' or ',' expected at position ${token.at} in '${text}'.`);
    advance();
    return condition({ type: 'lambda', kind, path, variable, body, ...owner });
  };
  const count = (target) => {
    const opens = tokens.opens();
    advance();
    const node = { type: 'count', target };
    if (opens) assertCountOptions();
    // Its own options are not read further: the service has no condition for a count.
    for (let open = opens ? 1 : 0; open > 0;) {
      advance();
      if (token.kind === 'end') syntaxError();
      if (token.kind === '(') open++;
      if (token.kind === ')') open--;
    }
    if (opens) advance();
    return node;
  };
  // A named segment after a `/`: a bound function, a further column of a path, or a member of another operand.
  const member = (node) => {
    const { name, opens } = named();
    if (opens) {
      const result = call(name);
      return result.type === 'crm' && node.type === 'path'
        ? { ...result, variable: node.segments[0] }
        : { type: 'boundFunction', name };
    }
    if (node.type === 'path') return { type: 'path', segments: [...node.segments, name] };
    return { type: 'member', target: node, name };
  };
  const segment = (node) => {
    if (isWord('any', 'all')) return lambda(advance().text, node);
    if (isWord('$count')) return count(node);
    return member(node);
  };
  const primary = () => {
    let node = primaryStart();
    while (token.kind === '/') {
      advance();
      if (node.type === 'literal' && !node.alias) refuse('An identifier was expected at position 0.');
      if (token.kind !== 'identifier') syntaxError();
      node = segment(node);
    }
    return node;
  };
  const membership = () => {
    let left = primary();
    for (;;) {
      if (isWord('in')) {
        advance(true);
        if (token.kind === 'list' || token.kind === 'bracketed')
          left = { type: 'in', left, values: [], list: advance().text };
        else left = { type: 'in', left, values: [], operand: primary() };
      } else if (isWord('has')) {
        advance();
        left = { type: 'has', left, right: primary() };
      } else return left;
    }
  };
  const unary = () => {
    if (token.kind === 'minus') {
      const minus = advance();
      if (token.kind === 'number') {
        // The sign joins the number: its text is read again, at the position of the sign.
        const raw = `-${token.text}`;
        const plain =
          token.value === undefined && !/[mdfl]$/i.test(raw) && token.edm !== 'Edm.Decimal' && !raw.startsWith('--');
        const edm = plain ? (dataverseNumberLiteralKind(raw) ?? token.edm) : token.edm;
        const value = token.value === undefined ? undefined : -token.value;
        token = { kind: 'number', text: raw, edm, value, at: minus.at };
        return membership();
      }
      return { type: 'negate', operand: nested(unary, 1) };
    }
    if (isWord('not')) {
      advance();
      return { type: 'not', operand: nested(unary, 1) };
    }
    return membership();
  };
  const chain = (operand, words, build) => () => {
    let left = operand();
    while (token.kind === 'identifier' && words.has(token.text)) {
      const op = advance().text;
      left = build(op, left, operand());
    }
    return left;
  };
  const arithmetic = (op, left, right) => ({ type: 'arithmetic', op, left, right });
  const comparison = chain(
    chain(chain(unary, MULTIPLICATIVE, arithmetic), ADDITIVE, arithmetic),
    COMPARISON,
    (op, left, right) => condition({ type: 'compare', op, left, right }),
  );
  const logical = (op, left, right) => ({ type: op, left, right });
  const expression = chain(chain(comparison, new Set(['and']), logical), new Set(['or']), logical);

  return {
    text,
    get token() {
      return token;
    },
    advance,
    identifier,
    isWord,
    named,
    syntaxError,
    expression() {
      const tree = expression();
      assertTreeDepth(tree);
      return tree;
    },
    primary,
    /** The end of the text: anything after the last expression is refused. */
    end() {
      if (token.kind !== 'end') syntaxError();
      if (conditions > limits.conditions)
        refuse('Number of conditions in query exceeded maximum limit.', 400, 'UnsupportedQuery', '0x8004430c');
    },
  };
}

/** Read a filter text into the tree parseODataExpression describes. */
export function readNativeFilter(source, options, aliasDepth = 0) {
  const reader = expressionReader(source, options, aliasDepth);
  const tree = reader.expression();
  reader.end();
  return tree;
}

// What the service hands the platform for an operand that is no value: the name of the class that describes a column.
const COLUMN_OBJECT = 'Microsoft.Crm.Metadata.CrmEdmStructuralProperty';
const LIST_OBJECT = 'Microsoft.OData.ODataCollectionValue';
const isList = ({ name, value }) => name === 'PropertyValues' && value.bracketed === 'bracketed';
/** The text of one operand of a query function, or null: what .NET shows for it. */
function operandText(node, boolean) {
  if (node.type === 'path') return node.segments.join('/') === '$it' ? '$it' : COLUMN_OBJECT;
  if (node.type !== 'literal' || node.value === null) return null;
  if (node.kind === 'boolean') return boolean(node.value);
  if (node.kind === 'guid') return `{${node.value}}`;
  if (node.kind === 'number' && typeof node.value === 'number' && !Number.isFinite(node.value))
    return nonFiniteText(node.value);
  if (node.kind !== 'number') return String(node.value);
  const digits = String(node.raw ?? node.value).replace(/[mdfl]$/i, '');
  return ['Edm.Single', 'Edm.Double'].includes(node.edm) ? String(Number(digits)) : digits;
}
function nonFiniteText(value) {
  if (Number.isNaN(value)) return 'NaN';
  return value < 0 ? '-Infinity' : 'Infinity';
}
// The value a query function's condition takes for one of its declared parameters.
function queryFunctionValue(input, key) {
  const listed = isList(input);
  if (key === 'PropertyName')
    return {
      type: 'literal',
      kind: 'string',
      value: listed ? LIST_OBJECT : operandText(input.value, (value) => (value ? 'True' : 'False')),
    };
  const values = listed ? listValues(input.value.value) : [operandText(input.value, (value) => (value ? '1' : '0'))];
  if (key === 'PropertyValues' && input.value.kind === 'guid') return { type: 'array', values: [input.value.value] };
  return key === 'PropertyValues' ? { type: 'array', values } : { type: 'literal', kind: 'string', value: values[0] };
}

// The parameters a query function declares after PropertyName, by the shape of its values.
const CRM_PARAMETERS = {
  list: ['PropertyValues'],
  one: ['PropertyValue'],
  pair: ['PropertyValue1', 'PropertyValue2'],
  none: [],
};

const FILTERS = new Set(['compare', 'and', 'or', 'not', 'string', 'crm', 'lambda', 'in']);
const isFilter = (node) => FILTERS.has(node.type);

/**
 * The conditions a filter tree becomes. The service makes a condition of a comparison or a function only: next to one, a
 * column, a literal and any other operand are left out, and every operator except `or` joins two of them with `and`. In a
 * lambda a column without its variable is read on the related table, and $it names the row itself.
 */
export function conditionTree(node, scope = []) {
  if (!node || typeof node !== 'object') return node;
  const owned = (segments) => {
    const path = segments[0] === '$it' && segments.length > 1 ? segments.slice(1) : [...segments];
    // The owner is a principal, which has its key alone: the key is the owner itself.
    if (path.at(-1) === 'ownerid' && path.at(-2) === 'ownerid') path.pop();
    return scope.length && !scope.includes(segments[0]) ? [scope.at(-1), ...path] : path;
  };
  const read = (child) => conditionTree(child, scope);
  switch (node.type) {
    case 'path':
      return { ...node, segments: owned(node.segments) };
    case 'not':
      return { ...node, operand: read(node.operand) };
    case 'string':
      return { ...node, args: node.args.map(read) };
    case 'lambda': {
      const path = owned(node.path);
      if (!node.body) return { ...node, path };
      const body = conditionTree(node.body, [...scope, node.variable]);
      return body.type === 'literal' ? { ...node, path, variable: null, body: null } : { ...node, path, body };
    }
    case 'and':
    case 'or':
    case 'compare': {
      const [left, right] = [read(node.left), read(node.right)];
      if (!isFilter(left) && !isFilter(right)) return { ...node, left, right };
      if (!isFilter(left)) return right;
      if (!isFilter(right)) return left;
      return { type: node.type === 'or' ? 'or' : 'and', left, right };
    }
    default:
      return node;
  }
}
