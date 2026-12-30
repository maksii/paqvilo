// Power Fx interpreter: lexer, parser and evaluator. Typed values live in power-fx-values.mjs, row scope in power-fx-scope.mjs,
// the function table in power-fx-functions.mjs and the
// Dataverse data sources (delegation through the records layer) in power-fx-dataverse.mjs. canvas-power-fx.mjs registers
// this engine as the default evaluator, so formula columns, Dataverse Functions, low-code plug-ins and canvas formulas
// evaluate for real; a trusted pack's powerFx adapter can still replace it.
//
// Language (Learn, Power Fx "Expression grammar" and "Operators and Identifiers"):
// - literals: numbers (`1.5e3`), text ("a ""quoted"" b"), `true`/`false`, string interpolation `$"Hi {Name}"` with `{{`/`}}`;
// - identifiers: regular and 'single quoted' (`''` escapes a quote), case-sensitive; `[@Name]` global and `Table[@Field]`
//   disambiguation; context keywords ThisRecord, ThisItem, Self, Parent;
// - records `{ A: 1 }`, tables `[1, 2]` (a single column named Value), `.` property selection, function calls `F(a, b)`
//   and namespaced calls `Ns.F(a)`, chaining with `;` (also inside function arguments), comments `//` and `/* */`;
// - operators, loosest first: `As`; `||` `Or`; `&&` `And`; `in` `exactin`; `=` `<>` `<` `<=` `>` `>=`; `&`; `+` `-`;
//   `*` `/`; prefix `-` `!` `Not`; `^`; postfix `%`.
// The precedence ladder is read from the grammar and the open-source parser's order (Learn gives no table); in
//   particular `-2^2` is -(2^2) = -4 here.
// Values (Learn, "Data types"): Blank is null; Number and Decimal are JS numbers; Text; Boolean; FxDate (DateTime, Date or
// Time); FxGuid; records are plain objects; tables are arrays of records; FxError carries Learn error records (Kind,
// Message); FxUntyped is the dynamic value ParseJSON returns; FxRecordRef is a related record loaded on first use;
// FxDataSource is a delegable table (Dataverse).
// Errors flow through (Learn, "Error handling": error in, error out); IfError, IsError and IsBlankOrError observe them.
// Blank is 0 in arithmetic and "" in text (Learn, "Blank, Coalesce, IsBlank, and IsEmpty functions").
// Numbers: Decimal arithmetic and comparison are exact (exact-numeric.mjs; a recurring quotient is rounded at 28 places);
// Float (FxFloat) is an IEEE double, as Learn defines Float.
// Float text shows 15 significant digits (numberText).
//
// Host contract (evaluate(expression, { values, host })), every member optional:
//   values: named globals (control records, parameters, ThisItem...); host.scope: the implicit ThisRecord (a formula column's
//   row, an automated plug-in's target); host.variables (Set, Collect collections) and host.context (UpdateContext) objects;
//   host.dataSource(name) -> FxDataSource | undefined; host.navigate/back/notify/trace callbacks; host.user (a record for
//   User()); host.language (Language(), default "en-US"); host.timeZone (IANA name for local date/time parts, default
//   "UTC"); host.numberIsFloat (optional explicit Power Fx numeric literal mode); host.now() (ms, default Date.now); host.guid() (GUID() text, default crypto.randomUUID); host.dataRowLimit (non-delegated reads, default 500); host.diagnostic(entry)
//   (delegation warnings); host.regexGuardMs (hang guard in ms for a pattern that can backtrack without bound, default 10000);
//   host.self / host.parent records; host.rowMember(record, name) (a value beside the row's columns, such as a gallery row's
//   control; undefined when there is none); host.app ('canvas' makes IsMatch default to Complete).
import { DataError } from './data-error.mjs';
import { canvasColorNames } from './power-fx-colors.mjs';
import { FUNCTIONS } from './power-fx-functions.mjs';
import { FxNameError, MISSING, field, member, evaluateRow } from './power-fx-scope.mjs';
import {
  ErrorKind,
  FxError,
  fxError,
  operandError,
  located,
  FxDate,
  FxChoice,
  FxDataSource,
  isRecord,
  toFx,
  fromFx,
  runtimeError,
  DAY,
  wallOf,
  fromWall,
  round15,
  FxFloat,
  decimalArithmetic,
  toDecimal,
  toNumber,
  toBoolean,
  toText,
  equals,
  compare,
  readAll,
} from './power-fx-values.mjs';
import { compareNumeric, decimalParts, decimalText, exactNumeric } from './exact-numeric.mjs';

// ---- Lexer

class FxSyntaxError extends DataError {
  constructor(message, position) {
    super(`${message} (position ${position + 1}).`, 400, 'PowerFxSyntaxError', { position, reason: message });
  }
}

const IDENT_START = /[\p{L}\p{Nl}_]/u;
const IDENT_PART = /[\p{L}\p{Nl}\p{Nd}\p{Pc}\p{Mn}\p{Mc}\p{Cf}_]/u;
const OPERATORS = [
  '[@',
  '<>',
  '<=',
  '>=',
  '&&',
  '||',
  '(',
  ')',
  '{',
  '}',
  '[',
  ']',
  ',',
  ';',
  ':',
  '.',
  '!',
  '@',
  '+',
  '-',
  '*',
  '/',
  '^',
  '%',
  '&',
  '=',
  '<',
  '>',
];

function roundDecimalToken(value) {
  const parts = decimalParts(value);
  if (parts.scale <= 28) return value;
  const divisor = 10n ** BigInt(parts.scale - 28);
  let rounded = parts.coefficient / divisor;
  const remainder = parts.coefficient % divisor;
  if (remainder * 2n > divisor || (remainder * 2n === divisor && rounded % 2n !== 0n)) rounded++;
  return exactNumeric(decimalText({ coefficient: rounded, scale: 28 }), 'Decimal', { collapse: false });
}
function decimalTokenFailure(error, text, start) {
  if (error instanceof FxSyntaxError) throw error;
  const number = Number(text);
  if (number === 0 || (number > 0 && number < 1e-128))
    return { token: { k: 'num', v: 0, at: start }, end: start + text.length };
  if (!Number.isFinite(number) || number > 7.922816251426434e28)
    throw new FxSyntaxError('Numeric value is too large', start);
  throw error;
}
function lexNumberToken(text, start, numberIsFloat) {
  const match = /^(\d*\.?\d*)(e[+-]?\d+)?/i.exec(text.slice(start));
  let value;
  if (numberIsFloat === true) {
    const number = Number(match[0]);
    if (!Number.isFinite(number)) throw new FxSyntaxError('Numeric value is too large', start);
    return { token: { k: 'num', v: new FxFloat(number), at: start }, end: start + match[0].length };
  }
  try {
    value = exactNumeric((match[0].startsWith('.') ? '0' : '') + match[0], 'Decimal');
    if (numberIsFloat === false) value = roundDecimalToken(value);
    if (numberIsFloat === false && compareNumeric(value, '79228162514264337593543950335') > 0)
      throw new FxSyntaxError('Numeric value is too large', start);
  } catch (error) {
    if (numberIsFloat === false) return decimalTokenFailure(error, match[0], start);
    value = fxError(ErrorKind.Numeric, `The number ${match[0]} is out of range.`);
  }
  return { token: { k: 'num', v: value, at: start }, end: start + match[0].length };
}
function lexStringToken(text, start) {
  let value = '',
    i = start + 1;
  for (;;) {
    if (i >= text.length) throw new FxSyntaxError('Unterminated text literal', start);
    if (text[i] === '"') {
      if (text[i + 1] === '"') {
        value += '"';
        i += 2;
        continue;
      }
      i++;
      break;
    }
    value += text[i++];
  }
  return { token: { k: 'str', v: value, at: start }, end: i };
}
function lexQuotedIdentifier(text, start) {
  let value = '',
    i = start + 1;
  for (;;) {
    if (i >= text.length) throw new FxSyntaxError('Unterminated quoted identifier', start);
    if (text[i] === "'") {
      if (text[i + 1] === "'") {
        value += "'";
        i += 2;
        continue;
      }
      i++;
      break;
    }
    value += text[i++];
  }
  return { token: { k: 'id', v: value, quoted: true, at: start }, end: i };
}
function lexToken(text, start, numberIsFloat, depth) {
  const ch = text[start];
  if (/\d/.test(ch) || (ch === '.' && /\d/.test(text[start + 1] ?? '')))
    return lexNumberToken(text, start, numberIsFloat);
  if (ch === '"') return lexStringToken(text, start);
  if (ch === '$' && text[start + 1] === '"') {
    const { parts, end } = lexInterpolation(text, start + 2, numberIsFloat, depth);
    return { token: { k: 'interp', parts, at: start }, end };
  }
  if (ch === "'") return lexQuotedIdentifier(text, start);
  if (IDENT_START.test(ch)) {
    let end = start;
    while (end < text.length && IDENT_PART.test(text[end])) end++;
    return { token: { k: 'id', v: text.slice(start, end), quoted: false, at: start }, end };
  }
  const op = OPERATORS.find((candidate) => text.startsWith(candidate, start));
  if (!op) throw new FxSyntaxError(`Unexpected character '${ch}'`, start);
  return { token: { k: 'op', v: op, at: start }, end: start + op.length };
}
function lex(text, numberIsFloat, depth) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (text.startsWith('//', i)) {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new FxSyntaxError('Unterminated comment', i);
      i = end + 2;
      continue;
    }
    const next = lexToken(text, i, numberIsFloat, depth);
    next.token.end = next.end;
    tokens.push(next.token);
    i = next.end;
  }
  tokens.push({ k: 'eof', at: text.length, end: text.length });
  return tokens;
}

// $"..." body from `from`: literal text with "" and {{ }} escapes, and {expression} islands (strings inside them skipped).
/* NOSONAR */ function interpolationIslandEnd(text, start) {
  let depth = 1,
    end = start + 1;
  while (end < text.length && depth > 0) {
    if (text[end] === '"') {
      end++;
      while (end < text.length && !(text[end] === '"' && text[end + 1] !== '"')) end += text[end] === '"' ? 2 : 1;
    } else if (text[end] === '{') depth++;
    else if (text[end] === '}') depth--;
    end++;
  }
  if (depth) throw new FxSyntaxError('Unterminated interpolation island', start);
  return end;
}
function interpolationEscape(text, index, ch) {
  if (ch === '"' && text[index + 1] === '"') return '"';
  if (ch === '{' && text[index + 1] === '{') return '{';
  if (ch === '}' && text[index + 1] === '}') return '}';
  return null;
}
function lexInterpolation(text, from, numberIsFloat, depth) {
  const parts = [];
  let literal = '';
  let i = from;
  for (;;) {
    if (i >= text.length) throw new FxSyntaxError('Unterminated interpolated text', from - 2);
    const ch = text[i];
    const escaped = interpolationEscape(text, i, ch);
    if (escaped !== null) {
      literal += escaped;
      i += 2;
      continue;
    }
    if (ch === '"') {
      i++;
      break;
    }
    if (ch === '{') {
      if (literal) parts.push(literal);
      literal = '';
      const j = interpolationIslandEnd(text, i);
      parts.push({ node: parse(text.slice(i + 1, j - 1), { numberIsFloat, depth: depth + 1 }) });
      i = j;
      continue;
    }
    literal += ch;
    i++;
  }
  if (literal) parts.push(literal);
  return { parts, end: i };
}

// ---- Parser

const BINARY = {
  As: 1,
  '||': 2,
  Or: 2,
  '&&': 3,
  And: 3,
  in: 4,
  exactin: 4,
  '=': 5,
  '<>': 5,
  '<': 5,
  '<=': 5,
  '>': 5,
  '>=': 5,
  '&': 6,
  '+': 7,
  '-': 7,
  '*': 8,
  '/': 8,
  '^': 10,
};
const PREFIX = 9;
const KEYWORD_OPERATORS = new Set(['As', 'Or', 'And', 'in', 'exactin', 'Not']);

const parsed = new Map();
// Parser nesting limit: every nested expression (parenthesis, call argument, prefix operator, interpolation island) counts one.
const MAX_NESTING = 500;
// Terms in one left-deep chain (`a + b + c`, `a.b.c`, `x As a As b`): the evaluator walks a chain in a loop, and this bound keeps
// every chain walk finite and the parse of a chain from building an unbounded tree.
const MAX_CHAIN = 10_000;
/** Parses a Power Fx expression (with `;` chaining) into an AST. Top-level results are cached per text. */
function dottedName(node) {
  const names = [];
  let current = node;
  while (current.t === 'dot') {
    names.push(current.name);
    current = current.obj;
  }
  if (current.t !== 'id' || current.global) return null;
  return [current.name, ...names.toReversed()].join('.');
}
export function parse(text, { numberIsFloat, depth = 0 } = {}) {
  // Islands are parsed inside the lexer before the parser's own nesting check, so the island depth is checked here.
  if (depth > MAX_NESTING) throw new FxSyntaxError('The formula is nested too deeply', 0);
  let mode = 'default';
  if (numberIsFloat === true) mode = 'float';
  else if (numberIsFloat === false) mode = 'decimal';
  const cacheKey = `${mode}:${text}`;
  // A nested island is cached only with its outer formula: its cached tree would not carry the depth it was reached at.
  if (depth === 0 && parsed.has(cacheKey)) return parsed.get(cacheKey);
  const tokens = lex(String(text), numberIsFloat, depth);
  let pos = 0;
  let nesting = depth;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const isOp = (v) => peek().k === 'op' && peek().v === v;
  // The place of a node in the text, from `start` to the last token read. A nested island does not know its own place.
  const placed = (node, start) => (depth === 0 ? { ...node, span: [start, tokens[pos - 1].end] } : node);
  const expect = (v) => {
    if (!isOp(v)) throw new FxSyntaxError(`Expected '${v}'`, peek().at);
    return next();
  };
  const identifier = () => {
    const token = next();
    if (token.k !== 'id') throw new FxSyntaxError('Expected an identifier', token.at);
    return token.v;
  };
  const binaryOp = () => {
    const token = peek();
    if (token.k === 'op' && token.v in BINARY) return token.v;
    if (token.k === 'id' && !token.quoted && KEYWORD_OPERATORS.has(token.v) && token.v !== 'Not') return token.v;
    return null;
  };

  function chain() {
    const items = [expression(0)];
    while (isOp(';')) {
      next();
      if (peek().k === 'eof' || isOp(')') || isOp(',') || isOp('}') || isOp(']')) break;
      items.push(expression(0));
    }
    return items.length === 1 ? items[0] : { t: 'chain', items };
  }
  // Each operator or member step extends the current left-deep chain by one term.
  const countTerm = (terms) => {
    if (terms >= MAX_CHAIN) throw new FxSyntaxError('The formula is nested too deeply', peek().at);
    return terms + 1;
  };
  // Every nested expression passes through here (a parenthesis, call argument, prefix operand or island), so each counts once.
  function expression(min) {
    if (++nesting > MAX_NESTING) throw new FxSyntaxError('The formula is nested too deeply', peek().at);
    const tree = binaryTail(min);
    nesting--;
    return tree;
  }
  function binaryTail(min) {
    let left = unary();
    let terms = 1;
    for (;;) {
      const op = binaryOp();
      if (!op || BINARY[op] < min) return left;
      terms = countTerm(terms);
      const token = next();
      if (op === 'As') {
        left = { t: 'as', e: left, name: identifier() };
        continue;
      }
      // Official PAC evaluates 2^3^2 as 2^(3^2); every other binary operator stays left-associative.
      const right = expression(BINARY[op] + (op === '^' ? 0 : 1));
      let operator = op;
      if (op === 'Or') operator = '||';
      else if (op === 'And') operator = '&&';
      left = { t: 'bin', op: operator, l: left, r: right, ...(depth === 0 ? { span: [token.at, token.end] } : {}) };
    }
  }
  function unary() {
    const token = peek();
    if (token.k === 'op' && (token.v === '-' || token.v === '!' || token.v === '+')) {
      next();
      const e = expression(PREFIX);
      return token.v === '+' ? e : { t: 'unary', op: token.v, e };
    }
    if (
      token.k === 'id' &&
      !token.quoted &&
      token.v === 'Not' &&
      !(tokens[pos + 1].k === 'op' && tokens[pos + 1].v === '(')
    ) {
      next();
      return { t: 'unary', op: '!', e: expression(PREFIX) };
    }
    return postfix(primary(), token.at);
  }
  function postfix(node, start) {
    let terms = 1;
    for (;;) {
      if (isOp('.')) {
        terms = countTerm(terms);
        const dot = next();
        const name = identifier();
        if (isOp('(') && dottedName(node) !== null) {
          node = call(`${dottedName(node)}.${name}`, start);
          continue;
        }
        node = placed({ t: 'dot', obj: node, name }, dot.at);
        continue;
      }
      if (isOp('[@') && node.t === 'id') {
        terms = countTerm(terms);
        next();
        const field = identifier();
        expect(']');
        node = { t: 'disamb', table: node.name, field };
        continue;
      }
      if (isOp('%')) {
        terms = countTerm(terms);
        next();
        node = { t: 'pct', e: node };
        continue;
      }
      return node;
    }
  }
  function call(name, start) {
    expect('(');
    const args = [];
    if (!isOp(')')) {
      for (;;) {
        args.push(chain());
        if (isOp(',')) {
          next();
          continue;
        }
        break;
      }
    }
    expect(')');
    return placed({ t: 'call', name, args }, start);
  }
  function recordPrimary() {
    const fields = [];
    while (!isOp('}')) {
      const name = identifier();
      expect(':');
      fields.push([name, expression(0)]);
      if (isOp(',')) {
        next();
        continue;
      }
      if (!isOp('}')) throw new FxSyntaxError("Expected ',' or '}'", peek().at);
    }
    next();
    return { t: 'rec', fields };
  }
  function tablePrimary() {
    const items = [];
    while (!isOp(']')) {
      items.push(expression(0));
      if (isOp(',')) {
        next();
        continue;
      }
      if (!isOp(']')) throw new FxSyntaxError(`Expected ',' or ']'`, peek().at);
    }
    next();
    return { t: 'tbl', items };
  }
  function invalidPrimary(token) {
    throw new FxSyntaxError(
      token.k === 'eof' ? 'Unexpected end of formula' : `Unexpected '${token.v ?? token.k}'`,
      token.at,
    );
  }
  function operatorPrimary(token) {
    if (token.v === '(') {
      const inner = chain();
      expect(')');
      return inner;
    }
    if (token.v === '[@') {
      const name = identifier();
      expect(']');
      return { t: 'id', name, global: true, at: token.at };
    }
    if (token.v === '{') return placed({ ...recordPrimary(), at: token.at }, token.at);
    if (token.v === '[') return tablePrimary();
    return invalidPrimary(token);
  }
  function primary() {
    const token = next();
    switch (token.k) {
      case 'num':
      case 'str':
        return { t: 'lit', v: token.v };
      case 'interp':
        return { t: 'interp', parts: token.parts };
      case 'id':
        if (!token.quoted && (token.v === 'true' || token.v === 'false')) return { t: 'lit', v: token.v === 'true' };
        if (isOp('(')) return call(token.v, token.at);
        return placed({ t: 'id', name: token.v, at: token.at }, token.at);
      case 'op':
        return operatorPrimary(token);
      default:
        return invalidPrimary(token);
    }
  }

  if (peek().k === 'eof') throw new FxSyntaxError('The formula is empty', 0);
  const ast = chain();
  if (peek().k !== 'eof') throw new FxSyntaxError(`Unexpected '${peek().v ?? peek().k}'`, peek().at);
  if (depth === 0) {
    if (parsed.size > 2000) parsed.clear();
    parsed.set(cacheKey, ast);
  }
  return ast;
}

// ---- Evaluator

// Built-in enumerations (Learn: ErrorKind, TimeUnit, SortOrder, StartOfWeek, MatchOptions, Match, JSONFormat,
// NotificationType, DateTimeFormat, RemoveFlags).
// Guessed: the underlying values of the text-valued enumerations; they are the option and pattern strings each one stands
//   for here, and the DateTimeFormat members are the en-US patterns Learn's Text examples print.
const ENUMS = {
  Color: canvasColorNames,
  DataSourceInfo: Object.fromEntries(
    [
      'DisplayName',
      'MaxLength',
      'MaxValue',
      'MinValue',
      'Required',
      'AllowedValues',
      'CreatePermission',
      'DeletePermission',
      'EditPermission',
      'ReadPermission',
    ].map((name) => [name, name]),
  ),
  ErrorKind,
  TimeUnit: {
    Milliseconds: 'Milliseconds',
    Seconds: 'Seconds',
    Minutes: 'Minutes',
    Hours: 'Hours',
    Days: 'Days',
    Months: 'Months',
    Quarters: 'Quarters',
    Years: 'Years',
  },
  SortOrder: { Ascending: 'Ascending', Descending: 'Descending' },
  StartOfWeek: {
    Sunday: 1,
    Monday: 2,
    MondayZero: 3,
    Tuesday: 12,
    Wednesday: 13,
    Thursday: 14,
    Friday: 15,
    Saturday: 16,
  },
  MatchOptions: {
    BeginsWith: '^c',
    Complete: '^c$',
    Contains: 'c',
    EndsWith: 'c$',
    IgnoreCase: 'i',
    Multiline: 'm',
    DotAll: 's',
    FreeSpacing: 'x',
    NumberedSubMatches: 'N',
  },
  Match: {
    Any: '.',
    Comma: ',',
    Digit: String.raw`\d`,
    Email: String.raw`[^@\s]+@[^@\s]+\.[^@\s]+`,
    Hyphen: '-',
    LeftParen: String.raw`\(`,
    Letter: String.raw`\p{L}`,
    MultipleDigits: String.raw`\d+`,
    MultipleLetters: String.raw`\p{L}+`,
    MultipleNonSpaces: String.raw`\S+`,
    MultipleSpaces: String.raw`\s+`,
    NonSpace: String.raw`\S`,
    OptionalDigits: String.raw`\d*`,
    OptionalLetters: String.raw`\p{L}*`,
    OptionalNonSpaces: String.raw`\S*`,
    OptionalSpaces: String.raw`\s*`,
    Period: String.raw`\.`,
    RightParen: String.raw`\)`,
    Space: String.raw`\s`,
    Tab: String.raw`\t`,
  },
  JSONFormat: {
    Compact: '',
    IndentFour: '4',
    IgnoreBinaryData: 'G',
    IncludeBinaryData: 'B',
    IgnoreUnsupportedTypes: 'I',
    FlattenValueTables: '_',
  },
  NotificationType: { Error: 'Error', Information: 'Information', Success: 'Success', Warning: 'Warning' },
  DateTimeFormat: {
    LongDate: 'dddd, mmmm d, yyyy',
    ShortDate: 'm/d/yyyy',
    LongTime: 'h:mm:ss AM/PM',
    ShortTime: 'h:mm AM/PM',
    LongTime24: 'hh:mm:ss',
    ShortTime24: 'hh:mm',
    LongDateTime: 'dddd, mmmm d, yyyy h:mm:ss AM/PM',
    ShortDateTime: 'm/d/yyyy h:mm AM/PM',
    LongDateTime24: 'dddd, mmmm d, yyyy hh:mm:ss',
    ShortDateTime24: 'm/d/yyyy hh:mm',
    UTC: 'UTC',
  },
  RemoveFlags: { First: 'First', All: 'All' },
};

export const powerFxBuiltinEnums = () => Object.keys(ENUMS);

class FxBudgetError extends DataError {
  constructor(limit) {
    super(
      `The formula entered more than ${limit} row scopes; Mirage stops it to keep the local runtime responsive.`,
      400,
      'PowerFxLimitExceeded',
      { limit },
    );
  }
}

// Evaluation context for one formula: the host, the globals and the scope stack (innermost last). Scope entries are
// { record, name, source } for record scopes (ThisRecord, As name, the table's identifier) and { vars } for named values
// (FirstError, AllErrors).
class Fx {
  constructor({ values = {}, host = {} } = {}) {
    this.host = host ?? {};
    this.values = values ?? {};
    this.scopes = [];
    this.timeZone = this.host.timeZone ?? 'UTC';
    this.language = this.host.language ?? 'en-US';
    this.rowLimit = Number(this.host.dataRowLimit ?? 500);
    // The local scope limit is configurable through host.scopeBudget.
    this.scopeBudget = Number(this.host.scopeBudget ?? 5_000_000);
    // A host may share one counter across nested evaluations (component functions); a standalone formula counts its own.
    this.scopeCounter = this.host.scopeCounter ?? { entered: 0 };
    this.warnings = [];
  }
  now() {
    return typeof this.host.now === 'function' ? this.host.now() : Date.now();
  }
  warn(entry) {
    this.warnings.push(entry);
    this.host.diagnostic?.(entry);
  }
  // Evaluates node with an extra record scope for the duration of fn.
  inScope(scope, fn) {
    if (++this.scopeCounter.entered > this.scopeBudget) throw new FxBudgetError(this.scopeBudget);
    this.scopes.push(scope);
    try {
      return fn();
    } finally {
      this.scopes.pop();
    }
  }
  ev(node) {
    return evaluateNode(this, node);
  }
}

function lookupName(fx, node) {
  const { name } = node;
  if (!node.global) {
    const scoped = lookupScopedName(fx, name);
    if (scoped !== MISSING) return scoped;
  }
  if (name === 'Self' && fx.host.self !== undefined) return fx.host.self;
  if (name === 'Parent' && fx.host.parent !== undefined) return fx.host.parent;
  if (fx.host.context && Object.hasOwn(fx.host.context, name)) return fx.host.context[name];
  if (fx.host.variables && Object.hasOwn(fx.host.variables, name)) return fx.host.variables[name];
  if (Object.hasOwn(fx.values, name)) return toFx(fx.values[name]);
  const source = fx.host.dataSource?.(name);
  if (source) return source;
  if (Object.hasOwn(ENUMS, name)) return ENUMS[name];
  throw new FxNameError(name, node.span);
}

function lookupScopedName(fx, name) {
  if (name === 'ThisRecord') {
    const record = lookupThisRecord(fx);
    if (record !== MISSING) return record;
  }
  for (let i = fx.scopes.length - 1; i >= 0; i--) {
    const found = lookupScopeValue(fx, fx.scopes[i], name);
    if (found !== MISSING) return found;
  }
  if (fx.host.scope) {
    const found = field(fx.host.scope, name);
    if (found !== MISSING) return found;
  }
  return MISSING;
}
function lookupThisRecord(fx) {
  for (let i = fx.scopes.length - 1; i >= 0; i--)
    if (fx.scopes[i].record !== undefined && !fx.scopes[i].vars) return fx.scopes[i].record;
  return fx.host.scope || MISSING;
}
function lookupScopeValue(fx, scope, name) {
  if (scope.vars && Object.hasOwn(scope.vars, name)) return scope.vars[name];
  if (scope.name === name) return scope.record;
  if (scope.record !== undefined && !scope.vars) {
    const found = field(scope.record, name);
    if (found !== MISSING) return found;
    const hosted = fx.host.rowMember?.(scope.record, name);
    if (hosted !== undefined) return hosted;
  }
  return MISSING;
}

/* NOSONAR: mixed return values are part of the contract */ function evaluateInterpolation(fx, node) {
  let out = '';
  for (const part of node.parts) {
    if (typeof part === 'string') {
      out += part;
      continue;
    }
    const text = toText(fx.ev(part.node), fx);
    if (text instanceof FxError) return text;
    out += text;
  }
  return out;
}
function evaluateDisambiguation(fx, node) {
  for (let i = fx.scopes.length - 1; i >= 0; i--)
    if (fx.scopes[i].source === node.table) return member(fx, fx.scopes[i].record, node.field);
  throw new FxNameError(`${node.table}[@${node.field}]`);
}
function memberOf(fx, node, base) {
  // An unknown member of a built-in enumeration is a name error, not a blank.
  const isEnum = node.obj.t === 'id' && Object.hasOwn(ENUMS, node.obj.name) && base === ENUMS[node.obj.name];
  if (isEnum && node.obj.name === 'Color') {
    const key = Object.keys(base).find((item) => item.toLowerCase() === node.name.toLowerCase());
    if (!key) throw new FxNameError(`${node.obj.name}.${node.name}`, node.span);
    return base[key];
  }
  if (isEnum && !Object.hasOwn(base, node.name)) throw new FxNameError(`${node.obj.name}.${node.name}`, node.span);
  return member(fx, base, node.name);
}
function evaluateRecord(fx, node) {
  return Object.fromEntries(node.fields.map(([name, value]) => [name, fx.ev(value)]));
}
function evaluateTable(fx, node) {
  return node.items.map((item) => {
    const value = evaluateRow(fx, item);
    return isRecord(value) ? value : { Value: value };
  });
}
function evaluateUnary(fx, node) {
  const value = fx.ev(node.e);
  if (value instanceof FxError) return value;
  if (node.op === '!') {
    const b = toBoolean(value);
    return b instanceof FxError ? b : !b;
  }
  return arithmetic(fx, '-', 0, value instanceof FxDate ? value.ms : value);
}
function evaluateChain(fx, node) {
  // Learn ("Error handling", Stopping further processing): each chained formula runs even when an earlier one failed;
  // Assumed: the chain's result is the earlier errors when any, else the last value.
  const errors = [];
  let last = null;
  for (const item of node.items) {
    last = fx.ev(item);
    if (last instanceof FxError) errors.push(...last.errors);
  }
  return errors.length ? new FxError(errors) : last;
}
// A left-deep chain (binary operators, As, %, member access) is evaluated from its innermost operand outwards in a loop, so
// the call stack does not grow with the chain. Each step receives the value of the step below it, as nested evaluation did.
const SPINE_NODES = new Set(['bin', 'as', 'pct', 'dot']);
function spineOperand(node) {
  if (node.t === 'bin') return node.l;
  if (node.t === 'dot') return node.obj;
  return node.e;
}
function applySpineStep(fx, node, value) {
  if (node.t === 'dot') return memberOf(fx, node, value);
  if (node.t === 'bin') {
    return node.op === '&&' || node.op === '||' ? logicalStep(fx, node, value) : binaryStep(fx, node, value);
  }
  if (node.t === 'pct') return value instanceof FxError ? value : arithmetic(fx, '/', value, 100);
  return value;
}
function evaluateSpine(fx, node) {
  const steps = [];
  let operand = node;
  while (SPINE_NODES.has(operand.t)) {
    steps.push(operand);
    operand = spineOperand(operand);
  }
  let value = fx.ev(operand);
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    value = located(applySpineStep(fx, steps[index], value), steps[index].span);
  }
  return value;
}
function evaluateNode(fx, node) {
  switch (node.t) {
    case 'lit':
      return node.v;
    case 'interp':
      return evaluateInterpolation(fx, node);
    case 'id':
      return lookupName(fx, node);
    case 'disamb':
      return evaluateDisambiguation(fx, node);
    case 'dot':
    case 'bin':
    case 'as':
    case 'pct':
      return evaluateSpine(fx, node);
    case 'rec':
      return evaluateRecord(fx, node);
    case 'tbl':
      return evaluateTable(fx, node);
    case 'unary':
      return evaluateUnary(fx, node);
    case 'chain':
      return evaluateChain(fx, node);
    case 'call':
      return located(callFunction(fx, node), node.span);
    default:
      throw new DataError(`Unknown Power Fx node '${node.t}'.`, 500, 'PowerFxInternal');
  }
}

/* NOSONAR: mixed return values are part of the contract */ function logicalStep(fx, node, value) {
  const left = toBoolean(value);
  if (left instanceof FxError) return left;
  if (node.op === '&&' ? !left : left) return left;
  const right = toBoolean(fx.ev(node.r));
  return right;
}
/* NOSONAR: mixed return values are part of the contract */ function orderedBinary(fx, op, left, right) {
  const comparison = compare(left, right, fx);
  if (comparison instanceof FxError) return comparison;
  if (op === '<') return comparison < 0;
  if (op === '<=') return comparison <= 0;
  if (op === '>') return comparison > 0;
  return comparison >= 0;
}
function binaryStep(fx, node, l) {
  const failed = operandError(l);
  if (failed) return failed;
  const r = fx.ev(node.r);
  return operandError(r) ?? combineBinary(fx, node.op, l, r);
}
function combineBinary(fx, op, l, r) {
  const differentChoices =
    ['=', '<>', '<', '<=', '>', '>='].includes(op) &&
    l instanceof FxChoice &&
    r instanceof FxChoice &&
    l.enumName.toLowerCase() !== r.enumName.toLowerCase();
  if (differentChoices)
    return fxError(ErrorKind.InvalidArgument, 'Choices from different option sets cannot be compared.');
  switch (op) {
    case '&': {
      const a = toText(l, fx),
        b = toText(r, fx);
      if (a instanceof FxError) return a;
      if (b instanceof FxError) return b;
      return a + b;
    }
    case '=':
      return equals(l, r, fx);
    case '<>':
      return !equals(l, r, fx);
    case '<':
    case '<=':
    case '>':
    case '>=': {
      return orderedBinary(fx, op, l, r);
    }
    case 'in':
    case 'exactin':
      return membership(fx, l, r, op === 'exactin');
    default:
      return arithmetic(fx, op, l, r);
  }
}

// Learn, "Operators": in/exactin test a substring (text right side) or membership in a table (a single-column table's
// values, or records).
function membership(fx, needle, haystack, exact) {
  if (haystack instanceof FxDataSource) haystack = readAll(fx, haystack, 'in');
  if (Array.isArray(haystack)) {
    return haystack.some((row) => {
      if (isRecord(needle)) return equals(needle, row, fx);
      const keys = Object.keys(row);
      const value = keys.length === 1 ? row[keys[0]] : row;
      if (!exact && typeof needle === 'string' && typeof value === 'string')
        return needle.toLowerCase() === value.toLowerCase();
      return equals(needle, value, fx);
    });
  }
  const text = toText(haystack, fx),
    part = toText(needle, fx);
  if (text instanceof FxError) return text;
  if (part instanceof FxError) return part;
  return exact ? text.includes(part) : text.toLowerCase().includes(part.toLowerCase());
}

function dateArithmetic(fx, op, left, right) {
  const amount = toNumber(right);
  if (amount instanceof FxError) return amount;
  // A day is a wall-clock day, as DateAdd(..., TimeUnit.Days) counts it (one rule for both, across daylight saving).
  return fromWall(left.kind, wallOf(left, fx.timeZone) + (op === '+' ? amount : -amount) * DAY, fx.timeZone, left.tzi);
}
// A time of day added to or taken from a date, a date/time or another time.
function addTime(fx, op, left, right) {
  const [base, time] = left.kind === 'time' ? [right, left] : [left, right];
  if (time.kind !== 'time') return fxError(ErrorKind.InvalidArgument, 'Two dates cannot be added.');
  const kind = base.kind === 'time' ? 'time' : 'datetime';
  return fromWall(kind, wallOf(base, fx.timeZone) + (op === '+' ? time.ms : -time.ms), fx.timeZone, base.tzi);
}
function floatArithmetic(op, left, right) {
  const x = toNumber(left),
    y = toNumber(right);
  if (op === '/' && y === 0) return fxError(ErrorKind.Div0, 'Invalid operation: division by zero.');
  let result;
  switch (op) {
    case '+':
      result = x + y;
      break;
    case '-':
      result = x - y;
      break;
    case '*':
      result = x * y;
      break;
    case '/':
      result = x / y;
      break;
    default:
      result = Math.pow(x, y);
  }
  return Number.isFinite(result)
    ? new FxFloat(result)
    : fxError(ErrorKind.Numeric, 'Invalid operation: the result is not a number.');
}
// Date arithmetic: date/time + number adds days (Learn, "Data types": date/time values in arithmetic), date - date gives
// days. The result kinds follow the open-source binder: number + date is that date moved by days, a time added to (or
// taken from) a date gives a date/time, and two dates cannot be added.
function dateOperation(fx, op, l, r) {
  if (!(l instanceof FxDate))
    return op === '+'
      ? dateArithmetic(fx, op, r, l)
      : fxError(ErrorKind.InvalidArgument, 'A date/time cannot be subtracted from a number.');
  if (!(r instanceof FxDate)) return dateArithmetic(fx, op, l, r);
  if (op === '+' || (r.kind === 'time' && l.kind !== 'time')) return addTime(fx, op, l, r);
  return round15((wallOf(l, fx.timeZone) - wallOf(r, fx.timeZone)) / DAY);
}
function arithmetic(fx, op, l, r) {
  if ((op === '+' || op === '-') && (l instanceof FxDate || r instanceof FxDate)) return dateOperation(fx, op, l, r);
  const a = toDecimal(l),
    b = toDecimal(r);
  if (a instanceof FxError) return a;
  if (b instanceof FxError) return b;
  // Learn (formula column data types): ^ returns a float, and a float operand makes the result a float.
  if (op === '^' || l instanceof FxFloat || r instanceof FxFloat) return floatArithmetic(op, a, b);
  if (!['+', '-', '*', '/'].includes(op)) throw new DataError(`Unknown operator '${op}'.`, 500, 'PowerFxInternal');
  return decimalArithmetic(op, a, b);
}

class FxFunctionError extends DataError {
  constructor(message, details = {}) {
    super(message, 400, 'PowerFxFunctionUnsupported', details);
  }
}

// Trusted hosts can opt into Power Fx values without the lossy JSON conversion used by connectors.
const TYPED_HOST_FUNCTION = Symbol('power-fx.typed-host-function');
export function typedPowerFxFunction(fn) {
  if (typeof fn !== 'function') throw new TypeError('typedPowerFxFunction needs a function.');
  Object.defineProperty(fn, TYPED_HOST_FUNCTION, { value: true });
  return fn;
}
const PURE_COMPONENT_DENIED = new Set([
  'Set',
  'UpdateContext',
  'Collect',
  'ClearCollect',
  'Clear',
  'Patch',
  'Remove',
  'RemoveIf',
  'UpdateIf',
  'Navigate',
  'Back',
  'Notify',
  'Trace',
]);
function arityText(min, max) {
  if (min === max) return String(min);
  if (max === Infinity) return `${min} or more`;
  return `${min} to ${max}`;
}
function callHostFunction(fx, node) {
  const hosted = fx.host.functions?.[node.name];
  if (typeof hosted !== 'function')
    throw new FxFunctionError(`'${node.name}' is an unknown or unsupported function.`, { function: node.name });
  if (!hosted[TYPED_HOST_FUNCTION]) return toFx(hosted(...node.args.map((arg) => fromFx(fx.ev(arg), fx))));
  const args = node.args.map((arg) => fx.ev(arg));
  const error = args.find((arg) => arg instanceof FxError);
  if (error) return error;
  const result = hosted(...args);
  if (result && typeof result.then === 'function')
    throw new FxFunctionError('Typed host functions must complete synchronously.', { function: node.name });
  return toFx(result);
}
function callBuiltinFunction(fx, node, definition) {
  const { min = 0, max = Infinity } = definition;
  if (node.args.length < min || node.args.length > max)
    throw new FxFunctionError(
      `Invalid number of arguments to ${node.name}: received ${node.args.length}, expected ${arityText(min, max)}.`,
      { function: node.name },
    );
  if (definition.lazy) return definition.fn(fx, node.args, node);
  const args = node.args.map((arg) => fx.ev(arg));
  if (!definition.errors) {
    const failed = operandError(args.map((arg) => operandError(arg) ?? arg));
    if (failed) return failed;
  }
  return definition.fn(fx, ...args);
}
function callFunction(fx, node) {
  if (fx.host.pureComponent && PURE_COMPONENT_DENIED.has(node.name))
    return fxError(ErrorKind.NotSupported, `${node.name} is not available in a pure component function.`);
  const definition = Object.hasOwn(FUNCTIONS, node.name) ? FUNCTIONS[node.name] : null;
  if (!definition) return callHostFunction(fx, node);
  return callBuiltinFunction(fx, node, definition);
}

// ---- Engine (the evaluator adapter canvas-power-fx.mjs registers as the default)

/** Evaluates text against values and host; answers the Power Fx value (an FxError for an error value). */
export function evaluateFx(expression, { values = {}, host = {} } = {}) {
  const fx = new Fx({ values, host });
  return { value: fx.ev(parse(expression, { numberIsFloat: host.numberIsFloat })), fx };
}

export function functionNames() {
  return Object.keys(FUNCTIONS).sort(/* NOSONAR: preserve default string coercion */);
}

// Names a formula calls that the function table does not hold (recursively through every node).
function calledNames(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (node.t === 'call') out.add(node.name);
  for (const value of Object.values(node)) {
    if (Array.isArray(value))
      value.forEach((item) =>
        Array.isArray(item) ? item.forEach((x) => calledNames(x, out)) : calledNames(item?.node ?? item, out),
      );
    else if (value && typeof value === 'object') calledNames(value, out);
  }
  return out;
}

// What `Error` does not take: a blank, a member of ErrorKind alone and a record without a Kind do not check (recorded
// 2026-12-24 in ExecuteFxExpression, two runs). Not recorded: the same inside Table().
function errorArgument(arg) {
  if (arg?.t === 'rec' && !arg.fields.some(([name]) => name === 'Kind'))
    return "Missing column. Your formula is missing a column 'Kind' with a type of 'ErrorKind'.";
  const blank = arg?.t === 'call' && arg.name === 'Blank';
  const kind = arg?.t === 'dot' && arg.obj.t === 'id' && arg.obj.name === 'ErrorKind';
  return blank || kind ? 'Invalid argument type.' : null;
}
function errorArguments(node, out = []) {
  if (Array.isArray(node)) node.forEach((item) => errorArguments(item, out));
  else if (node && typeof node === 'object') {
    const message = node.t === 'call' && node.name === 'Error' ? errorArgument(node.args[0]) : null;
    if (message) out.push({ code: 'POWERFX_ERROR_ARGUMENT', message, span: node.args[0].span ?? null });
    Object.values(node).forEach((value) => errorArguments(value, out));
  }
  return out;
}

/**
 * The core engine in the evaluator adapter shape: evaluateSync / evaluate answer { value, diagnostics } with the value
 * converted for the host (fromFx); an error value throws 400 PowerFxError (runtimeError) so each host answers its own
 * envelope. checkSync / check parse the formula and name unknown functions and arguments that Error does not take.
 */
export const powerFxEngine = Object.freeze({
  evaluateSync(expression, { values = {}, host = {} } = {}) {
    const { value, fx } = evaluateFx(expression, { values, host });
    if (value instanceof FxError) throw runtimeError(value);
    return { value: fromFx(value, fx), diagnostics: fx.warnings };
  },
  async evaluate(expression, options = {}) {
    return powerFxEngine.evaluateSync(expression, options);
  },
  checkSync(expression, { host = {} } = {}) {
    try {
      const ast = parse(expression, { numberIsFloat: host.numberIsFloat });
      const unknown = [...calledNames(ast)].filter(
        (name) => !Object.hasOwn(FUNCTIONS, name) && typeof host.functions?.[name] !== 'function',
      );
      const diagnostics = unknown.map((name) => ({
        code: 'POWERFX_FUNCTION_UNSUPPORTED',
        function: name,
        message: `'${name}' is an unknown or unsupported function.`,
      }));
      diagnostics.push(...errorArguments(ast));
      return { ok: diagnostics.length === 0, diagnostics };
    } catch (error) {
      return {
        ok: false,
        diagnostics: [{ code: 'POWERFX_SYNTAX', message: error.message, position: error.details?.position ?? null }],
      };
    }
  },
  async check(expression, options = {}) {
    return powerFxEngine.checkSync(expression, options);
  },
});
