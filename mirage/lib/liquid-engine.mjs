import { stripTrailingCharacter } from './text-scanning.mjs';
// DotLiquid-compatible Liquid engine with Power Pages semantics.
//
// Power Pages renders Liquid with DotLiquid (SyntaxCompatibility.DotLiquid20) plus portal
// tags/filters. The local engine implements DotLiquid20 whitespace control (`{%-`
// trims spaces/tabs only; `-%}` removes one following newline or one run of spaces/tabs).
// This module ports the DotLiquid parser and runtime semantics: regex-based tokenising and
// markup parsing, scopes, conditions (right-to-left and/or, Convert.ChangeType equality),
// inline "Liquid error:" handling, includes, extends/block, loops and output formatting.
// Portal-specific tags, objects and filters are registered by liquid.mjs/liquid-filters.mjs.
import {
  LiquidError,
  LiquidSyntaxError,
  NetDecimal,
  isNumber,
  isDate,
  numberToOutput,
  dateToNetString,
  safeTypeInsensitiveEqual,
  backCompatEqual,
  netCompare,
  netTypeName,
  toInt32,
} from './liquid-dotnet.mjs';
import {
  RequestFilters,
  assignedRead,
  bufferTwin,
  collectedRequest,
  collectionRead,
  comparedValue,
  handedRead,
  itemRequest,
  memberRequest,
  noteTwin,
  parameterRead,
  printedText,
} from './liquid-request-text.mjs';
import {
  createRenderBuffer,
  renderFragment,
  appendRenderFragment,
  fragmentSourceIds,
  withRenderSource,
  withRenderNode,
  setBindingFragment,
  getBindingFragment,
  objectSourceFragment,
  withPlatformRegion,
  withRenderRecords,
  recordSourcesOf,
  mergeRecordContexts,
} from './render-provenance.mjs';

export { LiquidError, LiquidSyntaxError };

// ---- DotLiquid regular expressions (Liquid.cs), translated to JavaScript.
// .NET \w is Unicode-aware; the u-flag classes below reproduce it.
const WC = String.raw`\p{L}\p{Mn}\p{Nd}\p{Pc}`;
const QS = `"[^"]*"|'[^']*'`;
const QF = String.raw`${QS}|(?:[^\s,|'"]|${QS})+`;
const QAF = String.raw`${QS}|(?:[^\s|'"]|${QS})+`;
const VARIABLE_SIGNATURE = String.raw`\(?[${WC}\-.[\]]\)?`;
const re = (source, flags = 'u') => new RegExp(source, flags);
const TAG_ATTRIBUTES = re(String.raw`([${WC}]+)\s*:\s*(${QF})`, 'gu');
const VARIABLE_NAME = re(String.raw`[${WC}\-]+\??`, 'uy');
const FULL_TOKEN = re(String.raw`^\{%\s*([${WC}]+)\s*(.*)?%\}$`);
const CONTENT_OF_VARIABLE = /^\{\{(.*)\}\}$/u;
const QUOTED_ASSIGN_FRAGMENT = re(String.raw`\s*(${QAF})(.*)`);
const FILTER_SEPARATOR = /\|\s*(.*)/u;
const FILTER_PARSER = re(String.raw`(?:\s+|${QF}|,)+`, 'gu');
const FILTER_ARG = re(String.raw`(?::|,)\s*(${QF})`, 'gu');
const FILTER_NAME = re(String.raw`\s*([${WC}]+)`);
const SINGLE_QUOTED = /^'(.*)'$/;
const DOUBLE_QUOTED = /^"(.*)"$/;
const INTEGER = /^([+-]?\d+)$/;
function rangeParts(value) {
  const text = String(value);
  const end = text.length;
  if (!text.startsWith('(') || text[end - 1] !== ')') return null;
  const inner = text.slice(1, end - 1);
  if (/\s/.test(inner)) return null;
  const separator = inner.lastIndexOf('..', inner.length - 3);
  return separator >= 1 ? [undefined, inner.slice(0, separator), inner.slice(separator + 2)] : null;
}
const NUMERIC = /^([+-]?\d[\d.|,]+)$/;
const IF_SYNTAX = re(String.raw`(${QF})\s*([=!<>a-zA-Z_]+)?\s*(${QF})?`);
const IF_EXPRESSIONS = re(
  String.raw`(?:\b(?:\s?and\s?|\s?or\s?)\b|(?:\s*(?!\b(?:\s?and\s?|\s?or\s?)\b)(?:${QF}|\S+)\s*)+)`,
  'gu',
);
const scan = (text, regex) => {
  regex.lastIndex = 0;
  return [...String(text).matchAll(regex)].map((m) => (m.length === 2 ? m[1] : m[0]));
};
// The first ']' at or after a position, searched at most once per text: an unclosed '[' costs no rescan.
function closingBracketFinder(text) {
  let found = -2;
  return (from) => {
    if (found === -2 || (found !== -1 && found < from)) found = text.indexOf(']', from);
    return found;
  };
}
/** The segments of a variable path: `[...]` with at least one character inside, or a name run with an optional `?`. */
export function variableSegments(markup) {
  const text = String(markup),
    closeAt = closingBracketFinder(text),
    segments = [];
  let cursor = 0;
  while (cursor < text.length) {
    if (text[cursor] === '[') {
      const close = closeAt(cursor + 1);
      if (close > cursor + 1) {
        segments.push(text.slice(cursor, close + 1));
        cursor = close + 1;
      } else cursor++;
      continue;
    }
    VARIABLE_NAME.lastIndex = cursor;
    const name = VARIABLE_NAME.exec(text);
    if (name) {
      segments.push(name[0]);
      cursor = VARIABLE_NAME.lastIndex;
    } else cursor++;
  }
  return segments;
}
/** Tokenizer.GetAttributes: `name: value` pairs anywhere in a tag's markup. */
export function tagAttributes(markup) {
  const attributes = new Map();
  for (const m of String(markup).matchAll(TAG_ATTRIBUTES))
    attributes.set(m[1].toLowerCase(), { key: m[1], value: m[2] });
  return attributes;
}
const TAG_END_TEXT = String.raw`(?-mix:\%\})`;
const VARIABLE_END_TEXT = String.raw`(?-mix:\}\})`;

// ---- Runtime value model
/** DotLiquid Hash: ordered, case-insensitive (OrdinalIgnoreCase naming convention). */
export class LiquidHash {
  constructor(entries, { numericPairLookup = true, namedPairLookup = true } = {}) {
    this.map = new Map();
    Object.defineProperty(this, 'numericPairLookup', { value: numericPairLookup });
    Object.defineProperty(this, 'namedPairLookup', { value: namedPairLookup });
    if (entries)
      for (const [key, value] of entries instanceof Map ? entries : Object.entries(entries)) this.set(key, value);
  }
  static from(value) {
    return value instanceof LiquidHash ? value : new LiquidHash(value ?? {});
  }
  has(key) {
    const lower = String(key).toLowerCase();
    return this.map.has(lower) || Boolean(this.named?.map.has(lower));
  }
  get(key) {
    const lower = String(key).toLowerCase();
    return (this.map.get(lower) ?? this.named?.map.get(lower))?.[1];
  }
  /** Adds entries that only their name finds: no loop, filter or count sees them. */
  addNamed(entries) {
    Object.defineProperty(this, 'named', { value: new LiquidHash(new Map(entries)) });
    return this;
  }
  set(key, value) {
    const lower = String(key).toLowerCase();
    const existing = this.map.get(lower);
    this.map.set(lower, [existing ? existing[0] : String(key), value]);
  }
  delete(key) {
    this.map.delete(String(key).toLowerCase());
  }
  get size() {
    return this.map.size;
  }
  *entries() {
    for (const [key, value] of this.map.values()) yield [key, value];
  }
  [Symbol.iterator]() {
    // Without accessors (request.params) the first pair has no JSON either; what the later ones print was not recorded.
    const silent = !this.numericPairLookup && !this.namedPairLookup;
    return [...this.map.values()]
      .map(
        ([key, value], index) =>
          new KeyValuePair(key, value, this.numericPairLookup, this.namedPairLookup, silent && index === 0),
      )
      [Symbol.iterator]();
  }
}
export class KeyValuePair {
  constructor(key, value, numericLookup = true, namedLookup = true, silent = false) {
    this.key = key;
    this.value = value;
    Object.defineProperty(this, 'numericLookup', { value: numericLookup });
    Object.defineProperty(this, 'namedLookup', { value: namedLookup });
    /** Whether the json filter prints nothing for it. */
    Object.defineProperty(this, 'silent', { value: silent });
  }
}
/** Base class for drops (DotLiquid Drop: property access, renders empty, not enumerable). */
export class LiquidDrop {
  liquidGet() {
    return undefined;
  }
}
/** blank/empty literals resolve to DotLiquid.Util.Symbol instances (Context.Resolve). */
class LiquidSymbol {
  static netTypeName = 'DotLiquid.Util.Symbol';
  constructor(name, test) {
    this.name = name;
    this.test = test;
  }
}
class BreakInterrupt extends Error {}
class ContinueInterrupt extends Error {}

/** request.params for host code: a parameter that only its name finds is not enumerable. */
function plainParams(params, named) {
  for (const [name, value] of named?.entries() ?? [])
    if (!Object.hasOwn(params, name))
      Object.defineProperty(params, name, { value, configurable: true, writable: true });
  return params;
}
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
export const isPlainObject = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  !isDate(value) &&
  !(value instanceof NetDecimal) &&
  !(value instanceof LiquidHash) &&
  !(value instanceof KeyValuePair) &&
  !(value instanceof LiquidSymbol);
/** IEnumerable in .NET terms: strings, arrays, hashes. Drops/objects are not enumerable. */
export function isEnumerable(value) {
  return typeof value === 'string' || Array.isArray(value) || value instanceof LiquidHash;
}
export function toList(value) {
  if (typeof value === 'string') return [...value];
  if (Array.isArray(value)) return value;
  if (value instanceof LiquidHash) return [...value];
  return [];
}
export function ownKey(object, key) {
  if (UNSAFE_KEYS.has(key)) return undefined;
  if (Object.hasOwn(object, key)) return key;
  const lower = key.toLowerCase();
  for (const candidate of Object.keys(object)) if (candidate.toLowerCase() === lower) return candidate;
  return undefined;
}
/**
 * TryEvaluateHashOrArrayLikeObject + drop invocation. Returns { found, value }.
 * Plain JS objects behave as drops: case-insensitive property lookup, missing -> nil.
 */
export async function lookupMember(object, part, context) {
  if (object == null) return { found: false };
  if (object instanceof LiquidHash) {
    const key = String(part instanceof NetDecimal ? part.toString() : part);
    return object.has(key) ? { found: true, value: object.get(key) } : { found: false };
  }
  if (Array.isArray(object)) return lookupArrayMember(object, part, context);
  if (
    typeof object !== 'object' ||
    isDate(object) ||
    object instanceof NetDecimal ||
    object instanceof KeyValuePair ||
    object instanceof LiquidSymbol
  )
    return { found: false };
  // A drop that models the platform's own answer to a nil key (liquidGetNil) receives it before stringification.
  if (part == null && typeof object.liquidGetNil === 'function')
    return { found: true, value: await object.liquidGetNil(context) };
  const key = part instanceof NetDecimal ? part.toString() : String(part);
  if (typeof object.liquidGet === 'function') return { found: true, value: await object.liquidGet(key, context) };
  return lookupPlainObjectMember(object, key, context);
}

function lookupArrayMember(object, part, context) {
  if (!isNumber(part) || !Number.isInteger(Number(part))) return { found: false };
  let index = Number(part);
  if (
    context?.engine.runtimeCompatibility === 'observed' &&
    object.length &&
    object.every((value) => typeof value === 'string') &&
    (index < 0 || index >= object.length)
  )
    throw new LiquidError('Index was outside the bounds of the array.', 'System.IndexOutOfRangeException');
  if (index < 0) index += object.length;
  return index >= 0 && index < object.length ? { found: true, value: object[index] } : { found: false };
}

function lookupPlainObjectMember(object, key, context) {
  const hidden = object[LIQUID_HIDDEN];
  const properties = object[LIQUID_PROPERTIES];
  let property;
  if (properties) {
    // Entity drops: attribute names are exact (Dataverse AttributeCollection); drop
    // properties such as id, url or title follow the case-insensitive naming convention.
    if (Object.hasOwn(object, key) && !UNSAFE_KEYS.has(key) && !hidden?.has(key)) property = key;
    else if (properties.has(key.toLowerCase()))
      property = Object.keys(object).find((name) => name.toLowerCase() === key.toLowerCase() && !hidden?.has(name));
  } else {
    property = ownKey(object, key);
    if (property !== undefined && hidden?.has(property)) property = undefined;
  }
  if (property === undefined) return { found: true, value: undefined };
  const value = object[property];
  const origin = objectSourceFragment(object, property, value);
  if (origin && context) context.resolvedFragment = origin;
  // A member of a data-record object (a web link, a page, a site marker) is rendered for that record.
  const records = context?.provenance ? recordSourcesOf(object) : null;
  if (records) context.resolvedRecords = mergeRecordContexts(context.resolvedRecords, records);
  return { found: true, value: typeof value === 'function' ? undefined : value };
}
/** Symbols marking drop property names (case-insensitive) and host-only keys. */
export const LIQUID_PROPERTIES = Symbol.for('paqvilo.liquid.properties');
export const LIQUID_HIDDEN = Symbol.for('paqvilo.liquid.hidden');

// ---- Output formatting (DotLiquid Variable.Render on .NET Framework, en-US)
/** Item formatting inside IEnumerable output (IFormattable.ToString / object.ToString). */
export function formatItem(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (isNumber(value)) return numberToOutput(value);
  if (isDate(value)) return dateToNetString(value);
  if (value instanceof KeyValuePair) return `[${value.key}, ${formatItem(value.value)}]`;
  if (Array.isArray(value)) return 'System.Object[]';
  if (value instanceof LiquidHash) return 'DotLiquid.Hash';
  return value?.constructor?.netTypeName ?? 'DotLiquid.Drop';
}
/** Top-level output of a {{ }} expression. */
export function formatOutput(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (isNumber(value)) return numberToOutput(value);
  if (isDate(value)) return dateToNetString(value);
  // Symbol is not ILiquidizable: Variable.Render writes object.ToString(), the type name.
  if (value instanceof LiquidSymbol) return LiquidSymbol.netTypeName;
  if (isEnumerable(value)) return toList(value).map(formatItem).join('');
  // An entry of request.params prints nothing (captured 2026-12-22).
  if (value instanceof KeyValuePair && value.namedLookup) return formatItem(value);
  return ''; // drops (ILiquidizable) render empty
}
// ---- Tokenizer (DotLiquid Tokenizer.Tokenize, SyntaxCompatibility.DotLiquid20)
// Scan the whole-template shorthands without overlapping dot/whitespace regex
// repetitions. Preserve the optional single whitespace and final-newline rules.
function shorthandBody(text, literal, stats) {
  const end = shorthandEnd(text);
  // The delimiter checks read at most this many characters at the two ends of the template.
  if (stats) stats.shorthand += SHORTHAND_DELIMITER_READS;
  if (literal) return literalShorthand(text, end, stats);
  return commentShorthand(text, end, stats);
}
const SHORTHAND_DELIMITER_READS = 8;

function shorthandEnd(text) {
  let end = text.length;
  if (text.endsWith('\r\n')) end -= 2;
  else if (/[\n\r\u2028\u2029]/.test(text[end - 1] ?? '')) end--;
  return end;
}

function literalShorthand(text, end, stats) {
  const start = 3;
  if (!text.startsWith('{{{') || text.slice(end - 3, end) !== '}}}') return null;
  end -= 3;
  return shorthandText(text, start, end, stats);
}

function commentShorthand(text, end, stats) {
  let start = 1;
  if (text[0] !== '{' || text[end - 1] !== '}') return null;
  if (isShorthandSpace(text, start)) start++;
  if (text[start++] !== '#') return null;
  end--;
  if (isShorthandSpace(text, end - 1)) end--;
  if (text[--end] !== '#') return null;
  return shorthandText(text, start, end, stats);
}

function isShorthandSpace(text, index) {
  return /\s/.test(text[index] ?? '');
}

function shorthandText(text, start, end, stats) {
  if (isShorthandSpace(text, start)) start++;
  if (start > end) return null;
  // Trimming and the line-break test read the body once each.
  if (stats) stats.shorthand += 2 * (end - start);
  const body = text.slice(start, end).trimEnd();
  return /[\n\r\u2028\u2029]/.test(body) ? null : body;
}
// The source span of each token, by token array (tokenize).
const tokenSpans = new WeakMap();
const listLocations = new WeakMap();
function parsedNode(list, node, span) {
  if (!listLocations.has(list)) listLocations.set(list, []);
  listLocations.get(list)[list.length] = span;
  list.push(node);
}
/**
 * `stats`, when a caller passes one, gets `shorthand`: the characters the whole-template shorthand checks read, and
 * `positions`: the characters the whitespace-control and token scans step over (tests use them to bound the work).
 */
export function tokenize(source, rawTags = new Set(), stats = undefined) {
  if (source == null || source === '') return [];
  // Comment/literal shorthands only apply when they span the whole template.
  let text = String(source);
  let offsets = Array.from({ length: text.length }, (_, i) => i);
  const literal = shorthandBody(text, true, stats);
  if (literal !== null) {
    text = `{% literal %}${literal}{% endliteral %}`;
    offsets = null;
  }
  const comment = shorthandBody(text, false, stats);
  if (comment !== null) {
    text = `{% comment %}${comment}{% endcomment %}`;
    offsets = null;
  }
  const normalized = trailingWhitespaceText(text, offsets);
  // The whitespace-control pattern starts with a literal '-', so it reads each character once.
  if (stats) stats.positions += text.length;
  return tokenizeTokens(normalized.text, rawTags, normalized.offsets, stats);
}

function trailingWhitespaceText(text, offsets) {
  // Trailing whitespace control: one newline or one run of spaces/tabs, never both.
  const pieces = [],
    mapped = [];
  let previous = 0;
  for (const match of text.matchAll(/-(\}\}|%\})(\n|\r\n|[ \t]+)?/g)) {
    pieces.push(text.slice(previous, match.index), match[1]);
    if (offsets) {
      for (let i = previous; i < match.index; i++) mapped.push(offsets[i]);
      mapped.push(offsets[match.index + 1], offsets[match.index + 2]);
    }
    previous = match.index + match[0].length;
  }
  pieces.push(text.slice(previous));
  if (offsets) for (let i = previous; i < offsets.length; i++) mapped.push(offsets[i]);
  text = pieces.join('');
  offsets = offsets ? mapped : null;
  return { text, offsets };
}

function tokenizeTokens(text, rawTags, offsets, stats) {
  const tokens = [];
  const spans = [];
  const add = (token, from, to) => {
    tokens.push(token);
    spans.push(offsets && to > from ? tokenSpan(offsets, from, to) : null);
  };
  const start = /(\{\{|\{%)(-)?/g;
  let position = 0;
  let match;
  for (;;) {
    start.lastIndex = position;
    match = start.exec(text);
    if (stats) stats.positions += (match ? match.index : text.length) - position;
    if (!match) break;
    appendLeadingLiteral(text, match, position, add);
    const isTag = match[1] === '{%';
    const scanned = scanDelimitedToken(text, match.index, match[0].length, match[1], isTag, stats);
    add(scanned.token, match.index, scanned.position);
    position = scanned.position;
    if (isTag) position = consumeTagBody(text, scanned.token, position, rawTags, add);
  }
  if (position < text.length) add(text.slice(position), position, text.length);
  tokenSpans.set(tokens, spans);
  return tokens;
}
/**
 * The tokens of a template in reading order: `length` counts those left. A parser takes them one by one; the shift() of a
 * large array moves the whole array each time, which took 20 s for 160,000 tokens.
 */
class TokenReader {
  #tokens;
  #spans;
  #next = 0;
  constructor(tokens) {
    this.#tokens = tokens;
    this.#spans = tokenSpans.get(tokens) ?? [];
  }
  get length() {
    return this.#tokens.length - this.#next;
  }
  /** The source span of the token that shift() returned last. */
  get span() {
    return this.#spans[this.#next - 1] ?? null;
  }
  shift() {
    return this.#tokens[this.#next++];
  }
}

// The source span of a token. The whitespace-control pre-pass removes characters anywhere in the text (DotLiquid
// Template.Tokenize applies its regex to the whole source, literal text included), so a token's characters may come
// from several source runs: `segments` then lists each run ({ start, end } in the token, sourceStart in the source).
function tokenSpan(offsets, from, to) {
  const span = { start: offsets[from], end: offsets[to - 1] + 1 };
  let runStart = from;
  const segments = [];
  for (let index = from + 1; index <= to; index++)
    if (index === to || offsets[index] !== offsets[index - 1] + 1) {
      segments.push({ start: runStart - from, end: index - from, sourceStart: offsets[runStart] });
      runStart = index;
    }
  if (segments.length > 1) span.segments = segments;
  return span;
}

function stripTrailingSpacesAndTabs(value) {
  let end = value.length;
  while (end > 0 && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--;
  return value.slice(0, end);
}

function appendLeadingLiteral(text, match, position, add) {
  if (match.index <= position) return;
  let literal = text.slice(position, match.index);
  // Leading whitespace control: spaces and tabs only (DotLiquid20).
  if (match[2]) literal = stripTrailingSpacesAndTabs(literal);
  if (literal !== '') add(literal, position, position + literal.length);
}

function consumeTagBody(text, token, position, rawTags, add) {
  const name = re(String.raw`^\{%\s*([${WC}]+)`).exec(token)?.[1];
  return name && rawTags.has(name) ? consumeRawTag(text, name, position, add) : position;
}

/** The end of an output: its first `}}` outside a quoted text, or -1. */
function outputEnd(text, position) {
  while (position < text.length) {
    const ch = text[position++];
    if (ch === '}' && text[position] === '}') return position + 1;
    if (ch !== "'" && ch !== '"') continue;
    const close = text.indexOf(ch, position);
    if (close < 0) return -1;
    position = close + 1;
  }
  return -1;
}
/** The end of a tag: its first `%}`, also inside a quoted text, as a hosted site reads it (captured with an open quote). */
function tagEnd(text, position) {
  const close = text.indexOf('%}', position);
  return close < 0 ? -1 : close + 2;
}

/** One tag or output. */
function scanDelimitedToken(text, start, openingLength, opening, isTag, stats) {
  const body = start + openingLength;
  const end = isTag ? tagEnd(text, body) : outputEnd(text, body);
  const position = end < 0 ? text.length : end;
  const token = opening + text.slice(body, position);
  if (stats) stats.positions += position - start;
  if (end >= 0) return { token, position };
  throw new LiquidSyntaxError(
    isTag
      ? `Tag '${token}' was not properly terminated with regexp: ${TAG_END_TEXT}`
      : `Variable '${token}' was not properly terminated with regexp: ${VARIABLE_END_TEXT}`,
  );
}

function consumeRawTag(text, name, position, add) {
  const end = new RegExp(String.raw`\{%-?\s*end${name}\s*-?%\}`, 'g');
  end.lastIndex = position;
  const found = end.exec(text);
  if (!found) throw new LiquidSyntaxError(`${name} tag was never closed`);
  if (found.index > position) add(text.slice(position, found.index), position, found.index);
  return found.index;
}

// ---- Variables and filters
export class Variable {
  constructor(markup) {
    this.markup = markup;
    this.name = null;
    this.filters = [];
    const match = QUOTED_ASSIGN_FRAGMENT.exec(markup);
    if (!match) return;
    this.name = match[1];
    const rest = FILTER_SEPARATOR.exec(match[2]);
    if (!rest) return;
    for (const segment of scan(rest[0], FILTER_PARSER)) {
      const name = FILTER_NAME.exec(segment)?.[1];
      if (name) this.filters.push({ name, args: scan(segment, FILTER_ARG) });
    }
  }
  /**
   * Variable.Render(context) -> value after filters (no string conversion), as a read (liquid-request-text.mjs);
   * `assigning` tells the source of an assign tag from an output.
   */
  async read(context, assigning = false) {
    if (this.name == null) return { value: null, request: null };
    context.resolvedFragment = null;
    context.resolvedRecords = null;
    const read = await context.read(this.name);
    const fragment = context.resolvedFragment ?? getBindingFragment(context, this.name);
    context.variableFragments ??= new WeakMap();
    context.variableFragments.set(this, fragment);
    if (!this.filters.length) return read;
    const previous = context.encodedFilterSource;
    // filterInput: the fragment of the value a filter receives (the variable's origin, then a filter's own output
    // fragment); a filter that renders it (liquid) leaves its output fragment in filterOutput.
    let input = fragment;
    const chain = new RequestFilters(
      read,
      this.filters.map((filter) => filter.name),
      assigning,
    );
    try {
      for (const filter of this.filters) {
        const args = [];
        for (const arg of filter.args) args.push(await context.read(arg));
        const fragment = input;
        context.filterOutput = null;
        context.encodedFilterSource = chain.unquotedJson;
        await chain.apply(filter.name, args, {
          known: context.engine.filters.has(filter.name),
          invoke: (value, values) => {
            context.filterInput = fragment && fragment.text === value ? fragment : null;
            return context.invokeFilter(filter.name, value, values, this.markup);
          },
        });
        input = context.filterOutput && context.filterOutput.text === chain.value ? context.filterOutput : null;
      }
    } finally {
      context.encodedFilterSource = previous;
      context.filterInput = null;
      context.filterOutput = null;
    }
    context.variableFilterFragments ??= new WeakMap();
    context.variableFilterFragments.set(this, input);
    const result = chain.result();
    return result.request ? result : { ...result, request: context.renderedRequest(result.value) };
  }
  async render(context, out) {
    const read = await this.read(context);
    const { value } = read;
    if (context.provenance?.node && context.resolvedRecords?.length)
      context.provenance.node.recordContexts = context.resolvedRecords;
    const { text, safe } = printedText(read, formatOutput(value), context.state.collectedBody);
    const origin = context.variableFragments?.get(this);
    // A filter that rendered its input as Liquid (| liquid) has the fragment of its own output.
    const filtered = this.filters.length ? context.variableFilterFragments?.get(this) : null;
    let fragment = null;
    if (!this.filters.length) fragment = text === value ? origin : null;
    else if (filtered?.text === text) fragment = filtered;
    if (fragment && fragment.text === text) appendRenderFragment(out, fragment);
    else {
      if (context.provenance?.node && origin) context.provenance.node.contributors = fragmentSourceIds(origin);
      out.push(text);
    }
    noteTwin(out, safe);
  }
}

// ---- Conditions (DotLiquid Condition.cs)
function equalVariables(left, right, clock) {
  if (left instanceof LiquidSymbol) return left.test(right);
  if (right instanceof LiquidSymbol) return right.test(left);
  return safeTypeInsensitiveEqual(left, right, { clock });
}
// Each operator takes the engine clock third: time-only strings convert to a date on its day.
export const OPERATORS = {
  '==': (l, r, clock) => equalVariables(l, r, clock),
  '!=': (l, r, clock) => !equalVariables(l, r, clock),
  '<>': (l, r, clock) => !equalVariables(l, r, clock),
  '<': (l, r, clock) => l != null && r != null && netCompare(l, r, { clock }) === -1,
  '>': (l, r, clock) => l != null && r != null && netCompare(l, r, { clock }) === 1,
  '<=': (l, r, clock) => l != null && r != null && netCompare(l, r, { clock }) <= 0,
  '>=': (l, r, clock) => l != null && r != null && netCompare(l, r, { clock }) >= 0,
  contains: (l, r, clock) => {
    if (typeof l === 'string' && r != null) {
      if (typeof r !== 'string')
        throw new LiquidError(
          `Unable to cast object of type '${netTypeName(r)}' to type 'System.String'.`,
          'System.InvalidCastException',
        );
      return l.includes(r);
    }
    return isEnumerable(l) && toList(l).some((item) => backCompatEqual(item, r, { clock }));
  },
  startswith: (l, r, clock) =>
    Array.isArray(l)
      ? equalVariables(l[0] ?? null, r, clock)
      : typeof l === 'string' && typeof r === 'string' && l.startsWith(r),
  endswith: (l, r, clock) =>
    Array.isArray(l)
      ? equalVariables(l.at(-1) ?? null, r, clock)
      : typeof l === 'string' && typeof r === 'string' && l.endsWith(r),
  haskey: (l, r) => r != null && l instanceof LiquidHash && l.has(r),
  hasvalue: (l, r) => l instanceof LiquidHash && [...l.entries()].some(([, v]) => v === r),
};
class Condition {
  constructor(left, operator, right) {
    this.left = left;
    this.operator = operator;
    this.right = right;
    this.relation = null;
    this.child = null;
    this.attachment = [];
  }
  async evaluate(context) {
    let result;
    if (!this.operator) {
      const value = await context.resolve(this.left, false);
      result = value != null && value !== false;
    } else {
      const left = comparedValue(await context.read(this.left));
      const right = comparedValue(await context.read(this.right));
      const op = OPERATORS[this.operator] ?? OPERATORS[this.operator.toLowerCase()];
      if (!op) throw new LiquidError(`Unknown operator ${this.operator}`, 'DotLiquid.Exceptions.ArgumentException');
      result = op(left, right, context.engine.clock);
    }
    if (this.relation === 'or') return result || (await this.child.evaluate(context));
    if (this.relation === 'and') return result && (await this.child.evaluate(context));
    return result;
  }
}
class ElseCondition extends Condition {
  constructor() {
    super();
    this.isElse = true;
  }
  async evaluate() {
    return true;
  }
}
const conditionFrom = (match, preserveParentheses = false) =>
  new Condition(
    preserveParentheses ? match[1] : match[1].replace(/^\(+/, ''),
    match[2] ?? '',
    preserveParentheses ? (match[3] ?? '') : stripTrailingCharacter(match[3] ?? '', ')'),
  );
/** If.PushBlock: expressions are grouped right-to-left; there are no parentheses. */
function parseCondition(markup, preserveParentheses = false) {
  const help = "Syntax Error in 'if' tag - Valid syntax: if [expression]";
  const expressions = scan(markup, IF_EXPRESSIONS);
  const syntax = expressions.at(-1);
  if (!syntax) throw new LiquidSyntaxError(help);
  const match = IF_SYNTAX.exec(syntax);
  if (!match) throw new LiquidSyntaxError(help);
  let condition = conditionFrom(match, preserveParentheses);
  let count = 1;
  for (let i = 1; i < expressions.length; i += 2) {
    const operator = expressions.at(-1 - i).trim();
    const expression = IF_SYNTAX.exec(expressions.at(-2 - i) ?? '');
    if (!expression) throw new LiquidSyntaxError(help);
    if (++count > 500) throw new LiquidSyntaxError("Syntax Error in 'if' tag - max 500 conditions are allowed");
    const next = conditionFrom(expression, preserveParentheses);
    if (operator === 'and' || operator === 'or') {
      next.relation = operator;
      next.child = condition;
    }
    condition = next;
  }
  return condition;
}

// ---- Context (scopes, environments, registers, resolution, filters, errors)
const BLANK = new LiquidSymbol(
  'blank',
  (value) =>
    value == null ||
    value === false ||
    (typeof value === 'string' && !value.trim()) ||
    (isEnumerable(value) && toList(value).length === 0),
);
const EMPTY = new LiquidSymbol('empty', (value) => isEnumerable(value) && toList(value).length === 0);
/** Scope -> lower-case name -> what a bound value is as request text (liquid-request-text.mjs). */
const requestBindings = new WeakMap();
function bindRequest(scope, key, request) {
  const name = String(key).toLowerCase();
  if (!request) return void requestBindings.get(scope)?.delete(name);
  if (!requestBindings.has(scope)) requestBindings.set(scope, new Map());
  requestBindings.get(scope).set(name, request);
}
/** One Strainer overload from its signature text ("@context, input, format?"). */
function parseFilterSignature(text) {
  const names = String(text)
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const params = names
    .filter((name) => name !== '@context')
    .map((name) => ({ name: name.replace(/\?$/, ''), optional: name.endsWith('?') }));
  return { params, total: names.length };
}
/**
 * Strainer.Invoke argument rules. An overload whose non-Context parameter count equals the
 * argument count (input included) is invoked as is. Otherwise the overload with the most
 * parameters is used: a missing parameter without a default value raises a SyntaxException and
 * surplus arguments make MethodInfo.Invoke throw TargetParameterCountException.
 */
function checkFilterArguments(name, overloads, count) {
  if (!overloads?.length || overloads.some((overload) => overload.params.length === count)) return;
  const widest = overloads.reduce((best, overload) => (overload.total > best.total ? overload : best));
  if (count > widest.params.length)
    throw new LiquidError('Parameter count mismatch.', 'System.Reflection.TargetParameterCountException');
  const missing = widest.params.slice(count).find((param) => !param.optional);
  if (missing)
    throw new LiquidSyntaxError(
      `Error - Filter '${name}' does not have a default value for '${missing.name}' and no value was supplied`,
    );
}
// DotLiquid Context.Push: the scopes one render may nest.
const MAX_DEPTH = 80;
const tooDeep = () => new LiquidError('Nesting too deep', 'DotLiquid.Exceptions.StackLevelException');
export class LiquidContext {
  /** `outerDepth`: the nesting of the context this one renders inside (depth), which counts for the depth limit. */
  constructor(engine, { environment = {}, scope, registers, diagnostics, state, outerDepth = 0 } = {}) {
    if (outerDepth > MAX_DEPTH) throw tooDeep();
    this.engine = engine;
    this.environments = [LiquidHash.from(environment)];
    this.scopes = [scope instanceof LiquidHash ? scope : new LiquidHash(scope ?? {})];
    this.outerDepth = outerDepth;
    this.registers = registers ?? new Map();
    this.diagnostics = diagnostics ?? [];
    this.errors = [];
    this.state = state ?? { iterations: 0, started: Date.now(), diagnosticKeys: new Set() };
  }
  get outerScope() {
    return this.scopes.at(-1);
  }
  /** The scopes opened up to here, those of the contexts around this one included. */
  get depth() {
    return this.outerDepth + this.scopes.length;
  }
  push(scope = new LiquidHash()) {
    if (this.depth > MAX_DEPTH) throw tooDeep();
    this.scopes.unshift(scope instanceof LiquidHash ? scope : new LiquidHash(scope));
  }
  pop() {
    if (this.scopes.length === 1) throw new LiquidError('Context exception', 'DotLiquid.Exceptions.ContextException');
    return this.scopes.shift();
  }
  async stack(callback, scope) {
    this.push(scope);
    try {
      return await callback();
    } finally {
      this.pop();
    }
  }
  /** context[key] = value (innermost scope). */
  set(key, value, request = null) {
    this.scopes[0].set(key, value);
    bindRequest(this.scopes[0], key, request);
  }
  /** assign/capture/fetchxml: Scopes.Last() (outermost scope). */
  assignGlobal(key, value, request = null) {
    this.outerScope.set(key, value);
    setBindingFragment(this.outerScope, key, null);
    bindRequest(this.outerScope, key, request);
  }
  /** The root objects whose text is HTML-encoded, or null when the site turned that off; fixed for one render. */
  encodedRoots() {
    if (this.state.encodedRoots === undefined) this.state.encodedRoots = this.engine.autoEncodeRoots?.(this) ?? null;
    return this.state.encodedRoots;
  }
  /**
   * Merged plain-object view of all variables (innermost wins) for host components. `__depth` is the nesting of the tag
   * that asks for the component: a component that renders Liquid (a list's custom JavaScript) and comes to its own tag
   * again then reaches the depth limit.
   */
  snapshot() {
    const result = {};
    const plain = (value) => (value instanceof LiquidHash ? Object.fromEntries(value.entries()) : value);
    for (const hash of [...this.environments].reverse().concat([...this.scopes].reverse()))
      for (const [key, value] of hash.entries()) result[key] = plain(value);
    if (result.request && typeof result.request === 'object' && result.request.params instanceof LiquidHash)
      result.request = {
        ...result.request,
        params: plainParams(plain(result.request.params), result.request.params.named),
      };
    result.__depth = this.depth;
    return result;
  }
  async findVariable(key) {
    const name = String(key).toLowerCase();
    for (const scope of this.scopes)
      if (scope.has(key))
        return { found: true, value: scope.get(key), request: requestBindings.get(scope)?.get(name) ?? null };
    for (const environment of this.environments)
      if (environment.has(key))
        return { found: true, value: environment.get(key), request: this.encodedRoots()?.get(name) ?? null };
    return { found: false, value: null, request: null };
  }
  /** Context.Resolve with what the value is as request text (liquid-request-text.mjs). */
  async read(markup, notifyNotFound = true) {
    this.resolvedRequest = null;
    const value = await this.resolve(markup, notifyNotFound);
    return { value, request: this.resolvedRequest ?? this.renderedRequest(value) };
  }
  /** The text of a source rendered inside this one (a snippet, the liquid filter), as collected in its buffer. */
  renderedText(buffer) {
    const text = buffer.join('');
    const request = collectedRequest(buffer);
    if (request) {
      this.state.renderedRequests ??= new Map();
      this.state.renderedRequests.set(text, request);
    }
    return text;
  }
  renderedRequest(value) {
    return typeof value === 'string' ? (this.state.renderedRequests?.get(value) ?? null) : null;
  }
  /** Context.Resolve: literals, ranges, numbers and variable paths. */
  /* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async resolve(
    key,
    notifyNotFound = true,
  ) {
    switch (key) {
      case undefined:
      case null:
      case 'nil':
      case 'null':
      case '':
        return null;
      case 'true':
        return true;
      case 'false':
        return false;
      case 'blank':
        return this.engine.runtimeCompatibility === 'observed' ? EMPTY : BLANK;
      case 'empty':
        return EMPTY;
    }
    const first = key[0];
    if (first === "'") {
      const m = SINGLE_QUOTED.exec(key);
      if (m) return m[1];
    } else if (first === '"') {
      const m = DOUBLE_QUOTED.exec(key);
      if (m) return m[1];
    } else if (first === '(') {
      const m = rangeParts(key);
      if (m) {
        const from = toInt32(await this.resolve(m[1]));
        const to = toInt32(await this.resolve(m[2]));
        if (to - from > 1_000_000)
          throw new LiquidError(
            'Range exceeds the local renderer limit of 1,000,000 items',
            'System.OverflowException',
          );
        const range = [];
        for (let i = from; i <= to; i++) range.push(i);
        this.resolvedRequest = null;
        return range;
      }
    } else if (/[0-9+-]/.test(first)) {
      let m = INTEGER.exec(key);
      if (m) {
        const value = Number(m[1]);
        return Number.isSafeInteger(value) ? value : NetDecimal.parse(m[1]);
      }
      m = NUMERIC.exec(key);
      if (m) {
        const text = m[1];
        if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) return NetDecimal.parse(text);
        if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)) return NetDecimal.parse(text.replaceAll(',', ''));
        const parsed = Number(text.replaceAll(',', ''));
        if (Number.isFinite(parsed)) return parsed;
        throw new LiquidError('Input string was not in a correct format.', 'System.FormatException');
      }
    }
    return this.variable(key, notifyNotFound);
  }
  /* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async variable(
    markup,
    notifyNotFound,
  ) {
    const parts = variableSegments(markup);
    if (parts.length === 0) return null;
    let first = parts[0];
    if (first.startsWith('[')) {
      // Context.TryGetVariable calls Resolve(...).ToString(): a root bracket that resolves to nil throws.
      const resolved = await this.resolve(first.slice(1, -1));
      if (resolved == null)
        throw new LiquidError('Object reference not set to an instance of an object.', 'System.NullReferenceException');
      first = formatItem(resolved);
    }
    const found = await this.findVariable(first);
    if (!found.found) {
      if (notifyNotFound) this.errors.push(`Error - Variable '${markup}' could not be found`);
      return null;
    }
    let object = found.value ?? null;
    let request = found.request;
    const step = (member, name = null) => {
      request = memberRequest(request, object, member, name);
      object = member;
      this.resolvedRequest = request;
    };
    this.resolvedRequest = request;
    for (let i = 1; i < parts.length; i++) {
      const raw = parts[i];
      const bracketed = raw.startsWith('[');
      const part = bracketed ? await this.resolve(raw.slice(1, -1)) : raw;
      if (object instanceof KeyValuePair) {
        const numeric = isNumber(part) ? Number(part) : null;
        if ((object.numericLookup && numeric === 0) || (object.namedLookup && part === 'Key')) {
          step(object.key);
          continue;
        }
        if (
          (object.numericLookup && numeric === 1) ||
          (object.namedLookup && part === 'Value') ||
          part === object.key
        ) {
          step(object.value ?? null);
          continue;
        }
      }
      const result = await lookupMember(object, part, this);
      if (result.found) {
        step(result.value ?? null, part);
        continue;
      }
      if (!bracketed && isEnumerable(object) && typeof part === 'string') {
        const lower = part.toLowerCase();
        if (lower === 'size') {
          step(typeof object === 'string' ? object.length : toList(object).length);
          continue;
        }
        if (lower === 'first') {
          step(toList(object)[0] ?? null);
          continue;
        }
        if (lower === 'last') {
          step(toList(object).at(-1) ?? null);
          continue;
        }
      }
      this.resolvedRequest = memberRequest(request, object, null);
      return null;
    }
    return object ?? null;
  }
  async invokeFilter(name, input, args, markup) {
    const filter = this.engine.filters.get(name);
    if (!filter) {
      // DotLiquid20 Context.Invoke: an unknown filter returns its input unchanged.
      this.diagnostic(
        'liquid-unknown-filter',
        `Unknown Liquid filter '${name}' returned its input unchanged, as DotLiquid does.`,
        { filter: name, markup: String(markup ?? '').trim() },
      );
      return input;
    }
    checkFilterArguments(name, this.engine.filterSignatures?.get(name), args.length + 1);
    return filter.call(this, input, ...args);
  }
  diagnostic(code, message, extra = {}) {
    const key = `${code}|${message}`;
    if (this.state.diagnosticKeys.has(key)) return;
    this.state.diagnosticKeys.add(key);
    this.diagnostics.push({ code, message, ...extra });
  }
  handleError(error) {
    if (error instanceof BreakInterrupt || error instanceof ContinueInterrupt) throw error;
    if (error?.renderLimit) throw error;
    // A tag that ends the template render (codecomponent without a control: liquid.mjs) is never a Liquid error.
    if (error?.liquidHalt) throw error;
    // Simulator infrastructure failures are not Liquid semantics: they abort the render.
    if (isInfrastructureError(error)) throw error;
    this.errors.push(error);
    const message = error?.message ?? String(error);
    if (error instanceof LiquidSyntaxError) {
      this.diagnostic('liquid-syntax-error', message);
      return `Liquid syntax error: ${message}`;
    }
    this.diagnostic(error instanceof LiquidError ? 'liquid-error' : 'liquid-runtime-error', message);
    return `Liquid error: ${message}`;
  }
  checkLimits() {
    if (++this.state.iterations > this.engine.maxIterations) {
      const error = new LiquidError(
        `Render Error - Maximum number of iterations ${this.engine.maxIterations} exceeded`,
      );
      error.renderLimit = true;
      throw error;
    }
    this.checkTimeLimit();
  }
  async yieldIfNeeded() {
    const now = Date.now();
    if (now - (this.state.lastYield ?? this.state.started) < 8) return;
    await new Promise((resolve) => setImmediate(resolve));
    this.state.lastYield = Date.now();
    this.checkTimeLimit();
  }
  checkTimeLimit() {
    if (Date.now() - this.state.started >= this.engine.timeoutMs) {
      const error = new LiquidError(`Render Error - local render time limit of ${this.engine.timeoutMs} ms exceeded`);
      error.renderLimit = true;
      throw error;
    }
  }
}

// ---- Parsing: Tag / Block / Document and the standard tags
export class Tag {
  initialize(engine, tagName, markup, tokens) {
    this.engine = engine;
    this.tagName = tagName;
    this.markup = markup ?? '';
    this.parse(tokens);
  }
  parse() {
    // Intentionally empty: base tags may have no parse-time work.
  }
  async render() {
    // Intentionally empty: base tags may have no render-time output.
  }
  assertTagRules() {
    // Intentionally empty: base tags may have no additional tag rules.
  }
}
export class Block extends Tag {
  get blockDelimiter() {
    return `end${this.tagName}`;
  }
  parse(tokens) {
    this.nodeList ??= [];
    this.nodeList.length = 0;
    while (tokens.length) {
      const token = tokens.shift();
      const span = tokens.span;
      if (parseBlockToken(this, token, tokens, span)) return;
    }
    this.assertMissingDelimitation();
  }
  endTag() {
    // Intentionally empty: the base block has no end-tag side effect.
  }
  unknownTag(tag) {
    if (tag === 'else') throw new LiquidSyntaxError(`${this.tagName ?? ''} tag does not expect else tag`);
    if (tag === 'end')
      throw new LiquidSyntaxError(
        `'end' is not a valid delimiter for ${this.tagName} tags. Use ${this.blockDelimiter}`,
      );
    throw new LiquidSyntaxError(`Unknown tag '${tag}'`);
  }
  assertMissingDelimitation() {
    throw new LiquidSyntaxError(`${this.tagName} tag was never closed`);
  }
  async render(context, out) {
    await renderAll(this.nodeList, context, out);
  }
}

function parseBlockToken(block, token, tokens, span) {
  if (token.startsWith('{%')) return parseTagToken(block, token, tokens, span);
  if (token.startsWith('{{')) {
    const content = CONTENT_OF_VARIABLE.exec(token);
    if (!content)
      throw new LiquidSyntaxError(
        `Variable '${block.engine.runtimeCompatibility === 'observed' && /[\r\n]/.test(token) ? token.slice(0, 2) : token}' was not properly terminated with regexp: ${VARIABLE_END_TEXT}`,
      );
    parsedNode(block.nodeList, new Variable(content[1]), span);
  } else if (token !== '') parsedNode(block.nodeList, token, span);
  return false;
}

function parseTagToken(block, token, tokens, span) {
  const full = FULL_TOKEN.exec(token);
  if (!full)
    throw new LiquidSyntaxError(
      `Tag '${block.engine.runtimeCompatibility === 'observed' && /[\r\n]/.test(token) ? token.slice(0, 2) : token}' was not properly terminated with regexp: ${TAG_END_TEXT}`,
    );
  const [, name, args = ''] = full;
  if (name === block.blockDelimiter) {
    block.endTag();
    return true;
  }
  const tag = block.engine.createTag(name);
  if (!tag) {
    block.unknownTag(name, args, tokens);
    return false;
  }
  tag.initialize(block.engine, name, args, tokens);
  parsedNode(block.nodeList, tag, span);
  tag.assertTagRules(block.nodeList);
  return false;
}
/**
 * Failures of the simulator rather than of the portal: live bridge errors (code LIVE_BRIDGE),
 * errors explicitly marked `infrastructure: true` and host errors that carry an HTTP status
 * (request, metadata and component errors). They propagate out of the render and become the
 * page's HTTP status. DotLiquid/.NET errors (LiquidError) and Dataverse-semantic store or
 * FetchXML faults (DataError) keep the inline "Liquid error: ..." rendering of Block.RenderAll.
 */
export function isInfrastructureError(error) {
  if (!error || typeof error !== 'object' || error instanceof LiquidError) return false;
  if (error.code === 'LIVE_BRIDGE' || error.infrastructure === true) return true;
  if (error.name === 'DataError') return false;
  const status = Number(error.status ?? error.statusCode);
  return Number.isInteger(status) && status >= 400 && status <= 599;
}
/** Renders the body of a tag that keeps it as text; `body` names the tag (capture, fetchxml) for request text. */
export async function collectBody(nodes, context, out, body) {
  const { collectedBody } = context.state;
  context.state.collectedBody = body;
  try {
    await renderAll(nodes, context, out);
  } finally {
    context.state.collectedBody = collectedBody;
  }
}
/** Block.RenderAll: each failing node renders "Liquid error: ..." and rendering continues. */
export async function renderAll(nodes, context, out) {
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index];
    context.checkLimits();
    await context.yieldIfNeeded();
    try {
      await withRenderNode(
        context,
        listLocations.get(nodes)?.[index] ?? null,
        typeof node === 'string' ? 'literal' : 'derived',
        async () => {
          if (typeof node === 'string') out.push(node);
          else await node.render(context, out);
        },
      );
      context.checkTimeLimit();
    } catch (error) {
      out.push(context.handleError(error));
    }
  }
}
export class Document extends Block {
  constructor(engine, tokens) {
    super();
    this.engine = engine;
    this.tagName = null;
    this.parse(tokens);
  }
  get blockDelimiter() {
    return '';
  }
  assertMissingDelimitation() {
    // Intentionally empty: a document is not required to have a closing delimiter.
  }
  async render(context, out) {
    try {
      await renderAll(this.nodeList, context, out);
    } catch (error) {
      if (!(error instanceof BreakInterrupt || error instanceof ContinueInterrupt)) throw error;
    }
  }
}
/** Raw blocks keep their body as literal text (raw, comment, substitution). */
export class RawBlock extends Block {
  initialize(engine, tagName, markup, tokens) {
    if (String(markup ?? '').trim())
      throw new LiquidSyntaxError(`Syntax Error in '${tagName}' tag - Valid syntax: ${tagName}`);
    super.initialize(engine, tagName, markup, tokens);
  }
  parse(tokens) {
    this.nodeList = [];
    while (tokens.length) {
      const token = tokens.shift();
      const full = FULL_TOKEN.exec(token);
      if (full?.[1] === this.blockDelimiter) return;
      parsedNode(this.nodeList, token, tokens.span);
    }
    this.assertMissingDelimitation();
  }
  get source() {
    return this.nodeList.join('');
  }
  provenanceSource(context) {
    const source = context.provenance?.source;
    if (!source) return null;
    const offsets = [];
    let output = 0;
    for (let index = 0; index < this.nodeList.length; index++) {
      const token = this.nodeList[index],
        span = listLocations.get(this.nodeList)?.[index];
      if (span && span.end - span.start === token.length) {
        const maps = source.offsetMap ?? [{ start: 0, end: Number.MAX_SAFE_INTEGER, sourceStart: 0 }];
        for (const map of maps) {
          const start = Math.max(span.start, map.start),
            end = Math.min(span.end, map.end);
          if (end > start)
            offsets.push({
              start: output + start - span.start,
              end: output + end - span.start,
              sourceStart: map.sourceStart + start - map.start,
            });
        }
      }
      output += token.length;
    }
    return { ...source, offsetMap: offsets, renderedText: this.source };
  }
}
class RawTag extends RawBlock {
  async render(context, out) {
    await renderAll(this.nodeList, context, out);
  }
}
class CommentTag extends RawBlock {
  async render() {
    // Intentionally empty: comment contents are not rendered.
  }
}
class LiteralTag extends Block {
  /* NOSONAR: identical bodies capture different state */ parse(tokens) {
    this.nodeList = [];
    while (tokens.length) {
      const token = tokens.shift();
      const full = FULL_TOKEN.exec(token);
      if (full?.[1] === this.blockDelimiter) return;
      parsedNode(this.nodeList, token, tokens.span);
    }
    this.assertMissingDelimitation();
  }
  async render(context, out) {
    await renderAll(this.nodeList, context, out);
  }
}
const NAME_CHARACTER = re(String.raw`^[${WC}\-.[\]]$`);
const ASSIGN_VALUE = re(String.raw`\s*(.*)`, 'uy');
// The code point that ends at `end`, and where it starts (a surrogate pair stays whole).
function characterBefore(text, end) {
  const paired = end >= 2 && /[\uD800-\uDBFF]/.test(text[end - 2]) && /[\uDC00-\uDFFF]/.test(text[end - 1]);
  const start = paired ? end - 2 : end - 1;
  return { character: text.slice(start, end), start };
}
const characterAt = (text, index) => (index < text.length ? String.fromCodePoint(text.codePointAt(index)) : '');
// The name run that the unanchored assign pattern pairs with the '=' at `equals`, as { start, end }, or null.
// Read back from the '=': a name character, a '(' that opens a name character, or a ')' closing one.
function assignName(text, equals) {
  let end = equals;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  let cursor = end,
    first = -1;
  while (cursor > 0) {
    const { character, start } = characterBefore(text, cursor);
    if (NAME_CHARACTER.test(character) || (character === '(' && NAME_CHARACTER.test(characterAt(text, cursor))))
      first = start;
    else if (character !== ')' || start === 0 || !NAME_CHARACTER.test(characterBefore(text, start).character)) break;
    cursor = start;
  }
  return first < 0 ? null : { start: first, end };
}
/** The name and value that `((?:SIG)+)\s*=\s*(.*)` finds: the first '=' that has a name before it, or null. */
export function assignParts(markup) {
  const text = String(markup ?? '');
  for (let equals = text.indexOf('='); equals >= 0; equals = text.indexOf('=', equals + 1)) {
    const name = assignName(text, equals);
    if (name) {
      ASSIGN_VALUE.lastIndex = equals + 1;
      return { name: text.slice(name.start, name.end), value: ASSIGN_VALUE.exec(text)[1] };
    }
  }
  return null;
}
class AssignTag extends Tag {
  parse() {
    const found = assignParts(this.markup);
    if (!found) throw new LiquidSyntaxError("Syntax Error in 'assign' tag - Valid syntax: assign [var] = [source]");
    this.to = found.name;
    this.from = new Variable(found.value);
  }
  async render(context) {
    const read = await this.from.read(context, true);
    const { value, request } = this.from.filters.length ? read : assignedRead(read);
    if (context.engine.runtimeCompatibility === 'observed' && this.from.name === 'blank' && !this.from.filters.length)
      throw new LiquidSyntaxError(
        "Object 'DotLiquid.Util.Symbol' is invalid because it is neither a built-in type nor implements ILiquidizable",
      );
    context.assignGlobal(this.to, value, request);
    const fragment = !this.from.filters.length ? context.variableFragments?.get(this.from) : null;
    if (fragment) setBindingFragment(context.outerScope, this.to, fragment);
  }
}
const WORD = re(`([${WC}]+)`);
// Capture names: Liquid.VariableSegmentRegex, \A\s*(?<Variable>[\w\-]+)\s*\Z (master).
const CAPTURE_SYNTAX = re(String.raw`^\s*([${WC}\-]+)\s*$`);
class CaptureTag extends Block {
  parse(tokens) {
    const m = CAPTURE_SYNTAX.exec(this.markup);
    if (!m) throw new LiquidSyntaxError("Syntax Error in 'capture' tag - Valid syntax: capture [var]");
    this.to = m[1];
    super.parse(tokens);
  }
  async render(context) {
    const buffer = createRenderBuffer(context);
    await collectBody(this.nodeList, context, buffer, 'capture');
    context.assignGlobal(this.to, buffer.join(''), collectedRequest(buffer));
    setBindingFragment(context.outerScope, this.to, renderFragment(buffer));
  }
}
class IfTag extends Block {
  parse(tokens) {
    this.blocks = [];
    this.pushBlock('if', this.markup);
    super.parse(tokens);
  }
  pushBlock(tag, markup) {
    const block =
      tag === 'else' ? new ElseCondition() : parseCondition(markup, this.engine.runtimeCompatibility === 'observed');
    this.blocks.push(block);
    this.nodeList = block.attachment;
  }
  unknownTag(tag, markup, tokens) {
    // DotLiquid accepts both elsif and the C#-friendly elseif.
    if (tag === 'elsif' || tag === 'elseif' || tag === 'else') this.pushBlock(tag, markup);
    else super.unknownTag(tag, markup, tokens);
  }
  async render(context, out) {
    await context.stack(async () => {
      for (const block of this.blocks)
        if (await block.evaluate(context)) {
          await renderAll(block.attachment, context, out);
          return;
        }
    });
  }
}
class UnlessTag extends IfTag {
  async render(context, out) {
    await context.stack(async () => {
      const [first, ...rest] = this.blocks;
      if (!(await first.evaluate(context))) {
        await renderAll(first.attachment, context, out);
        return;
      }
      for (const block of rest)
        if (await block.evaluate(context)) {
          await renderAll(block.attachment, context, out);
          return;
        }
    });
  }
}
const CASE_SYNTAX = re(`(${QF})`);
const WHEN_SYNTAX = re(String.raw`(${QF})(?:(?:\s+or\s+|\s*,\s*)((?:${QF})[\s\S]*))?`);
class CaseTag extends Block {
  parse(tokens) {
    const m = CASE_SYNTAX.exec(this.markup);
    if (!m) throw new LiquidSyntaxError("Syntax Error in 'case' tag - Valid syntax: case [condition]");
    this.left = m[1];
    this.blocks = [];
    super.parse(tokens);
  }
  unknownTag(tag, markup, tokens) {
    this.nodeList = [];
    if (tag === 'when') {
      let rest = markup;
      while (rest != null) {
        const m = WHEN_SYNTAX.exec(rest);
        if (!m)
          throw new LiquidSyntaxError(
            "Syntax Error in 'case' tag - Valid when condition: {% when [condition] [or condition2...] %}",
          );
        rest = m[2] || null;
        const block = new Condition(this.left, '==', m[1]);
        block.attachment = this.nodeList;
        this.blocks.push(block);
      }
    } else if (tag === 'else') {
      if (markup.trim())
        throw new LiquidSyntaxError("Syntax Error in 'case' tag - Valid else condition: {% else %} (no parameters)");
      const block = new ElseCondition();
      block.attachment = this.nodeList;
      this.blocks.push(block);
    } else super.unknownTag(tag, markup, tokens);
  }
  async render(context, out) {
    await context.stack(async () => {
      let executeElse = true;
      for (const block of this.blocks) {
        if (block.isElse) {
          if (executeElse) await renderAll(block.attachment, context, out);
        } else if (await block.evaluate(context)) {
          executeElse = false;
          await renderAll(block.attachment, context, out);
        }
      }
    });
  }
}
function registerOf(context, name) {
  if (!context.registers.has(name)) context.registers.set(name, new Map());
  return context.registers.get(name);
}
class LegacyKeyValueDrop extends LiquidDrop {
  constructor(key, value) {
    super();
    this.key = key;
    this.value = value;
  }
  liquidGet(name) {
    if (name === '0' || name === 'Key' || name === 'itemName') return this.key;
    if (name === '1' || name === 'Value') return this.value;
    if (this.value instanceof LiquidHash) return this.value.get(name);
    const key = ownKey(this.value, name);
    return key === undefined ? null : this.value[key];
  }
}
const FOR_SYNTAX = re(String.raw`([${WC}]+)\s+in\s+((?:${QF})+)\s*(reversed)?`);
class ForTag extends Block {
  parse(tokens) {
    const m = FOR_SYNTAX.exec(this.markup);
    if (!m) throw new LiquidSyntaxError("Syntax Error in 'for' tag - Valid syntax: for [item] in [collection]");
    this.variableName = m[1];
    this.collectionName = m[2];
    this.name = `${m[1]}-${m[2]}`;
    this.reversed = Boolean(m[3]);
    this.attributes = tagAttributes(this.markup);
    this.forBlock = [];
    this.elseBlock = null;
    this.nodeList = this.forBlock;
    super.parse(tokens);
  }
  unknownTag(tag, markup, tokens) {
    if (tag === 'else') {
      if (this.engine.runtimeCompatibility === 'observed') return super.unknownTag(tag, markup, tokens);
      this.elseBlock = [];
      this.nodeList = this.elseBlock;
      return;
    }
    super.unknownTag(tag, markup, tokens);
  }
  async render(context, out) {
    const source = collectionRead(await context.read(this.collectionName));
    const collection = source.value;
    if (!isEnumerable(collection)) {
      if (this.elseBlock) await context.stack(() => renderAll(this.elseBlock, context, out));
      return;
    }
    const register = registerOf(context, 'for');
    const offset = this.attributes.get('offset');
    let from = 0;
    if (offset) {
      from =
        offset.value === 'continue'
          ? toInt32(register.get(this.name) ?? 0)
          : toInt32(await context.resolve(offset.value));
    }
    const limitAttribute = this.attributes.get('limit');
    const limit = limitAttribute ? toInt32(await context.resolve(limitAttribute.value)) : null;
    const to = limit != null ? limit + from : null;
    const items = toList(collection);
    const segment = [];
    for (let index = 0; index < items.length; index++) {
      if (to != null && to <= index) break;
      if (from <= index) segment.push(items[index]);
    }
    if (this.reversed) segment.reverse();
    register.set(this.name, from + segment.length);
    await context.stack(async () => {
      if (!segment.length) {
        if (this.elseBlock) await renderAll(this.elseBlock, context, out);
        return;
      }
      for (let index = 0; index < segment.length; index++) {
        context.checkLimits();
        await context.yieldIfNeeded();
        const item = segment[index];
        context.set(
          this.variableName,
          item instanceof KeyValuePair &&
            item.numericLookup &&
            (item.value instanceof LiquidHash || isPlainObject(item.value))
            ? new LegacyKeyValueDrop(item.key, item.value)
            : item,
          itemRequest(source, item),
        );
        context.set(
          'forloop',
          new LiquidHash({
            name: this.name,
            length: segment.length,
            index: index + 1,
            index0: index,
            rindex: segment.length - index,
            rindex0: segment.length - index - 1,
            first: index === 0,
            last: index === segment.length - 1,
          }),
        );
        try {
          // An item that stands for a data record (a web link, a page) names it for the output of its iteration.
          await withRenderRecords(context, recordSourcesOf(item), () => renderAll(this.forBlock, context, out));
        } catch (error) {
          if (error instanceof BreakInterrupt) break;
          if (!(error instanceof ContinueInterrupt)) throw error;
        }
      }
    });
  }
}
class BreakTag extends Tag {
  async render() {
    throw new BreakInterrupt();
  }
}
class ContinueTag extends Tag {
  async render() {
    throw new ContinueInterrupt();
  }
}
const CYCLE_NAMED = re(String.raw`^(${QF})\s*:\s*([\s\S]*)`);
const CYCLE_SIMPLE = re(`^(?:${QF})+`);
const CYCLE_FRAGMENT = re(String.raw`\s*(${QF})\s*`);
class CycleTag extends Tag {
  parse() {
    const fragments = (text) =>
      text.split(',').map((part) => {
        const m = CYCLE_FRAGMENT.exec(part);
        return m?.[1] ? m[1] : null;
      });
    const named = CYCLE_NAMED.exec(this.markup);
    if (named) {
      this.variables = fragments(named[2]);
      this.name = named[1];
    } else if (CYCLE_SIMPLE.test(this.markup)) {
      this.variables = fragments(this.markup);
      this.name = `'${this.variables.join('')}'`;
    } else
      throw new LiquidSyntaxError("Syntax Error in 'cycle' tag - Valid syntax: cycle [name :] var [, var2, var3 ...]");
  }
  async render(context, out) {
    await context.stack(async () => {
      const key = formatItem(await context.resolve(this.name));
      const register = registerOf(context, 'cycle');
      let iteration = register.get(key) ?? 0;
      const read = await context.read(this.variables[iteration]);
      const place = context.state.collectedBody === 'fetchxml' ? 'fetchxml' : 'cycle';
      const { text, safe } = printedText(read, formatItem(read.value), place);
      out.push(text);
      noteTwin(out, safe);
      iteration++;
      if (iteration >= this.variables.length) iteration = 0;
      register.set(key, iteration);
    });
  }
}
class IfChangedTag extends Block {
  async render(context, out) {
    await context.stack(async () => {
      const buffer = createRenderBuffer(context);
      await renderAll(this.nodeList, context, buffer);
      const text = buffer.join('');
      if (text !== context.registers.get('ifchanged')) {
        context.registers.set('ifchanged', text);
        appendRenderFragment(out, renderFragment(buffer));
        noteTwin(out, bufferTwin(buffer));
      }
    });
  }
}
const COUNTER_SYNTAX = re(String.raw`^\s*([${WC}\-]+)\s*$`);
class CounterTag extends Tag {
  parse() {
    const m = COUNTER_SYNTAX.exec(this.markup);
    if (!m) throw new LiquidSyntaxError(`Syntax Error in '${this.tagName}' tag - Valid syntax: ${this.tagName} [var]`);
    this.variable = m[1];
  }
  async render(context, out) {
    const environment = context.environments[0];
    const counter = toInt32(environment.has(this.variable) ? environment.get(this.variable) : 0);
    if (this.tagName === 'increment') {
      environment.set(this.variable, counter + 1);
      out.push(String(counter));
    } else {
      environment.set(this.variable, counter - 1);
      out.push(String(counter - 1));
    }
  }
}
const TABLEROW_SYNTAX = re(String.raw`([${WC}]+)\s+in\s+((?:${VARIABLE_SIGNATURE})+)`);
class TableRowTag extends Block {
  parse(tokens) {
    const m = TABLEROW_SYNTAX.exec(this.markup);
    if (!m)
      throw new LiquidSyntaxError(
        "Syntax Error in 'tablerow' tag - Valid syntax: tablerow [item] in [collection] cols=[number]",
      );
    this.variableName = m[1];
    this.collectionName = m[2];
    this.attributes = tagAttributes(this.markup);
    super.parse(tokens);
  }
  async render(context, out) {
    const source = collectionRead(await context.read(this.collectionName));
    if (!isEnumerable(source.value)) return;
    // tablerow reads the entries of a hash by their position, which request.params refuses (captured 2026-12-22).
    if (source.value instanceof LiquidHash && !source.value.numericPairLookup)
      throw new LiquidError(
        'The given key was not present in the dictionary.',
        'System.Collections.Generic.KeyNotFoundException',
      );
    let collection = toList(source.value);
    const offset = this.attributes.get('offset');
    if (offset) collection = collection.slice(Math.max(0, toInt32(await context.resolve(offset.value))));
    const limit = this.attributes.get('limit');
    if (limit) collection = collection.slice(0, Math.max(0, toInt32(await context.resolve(limit.value))));
    const length = collection.length;
    const cols = this.attributes.get('cols');
    const columns = cols ? toInt32(await context.resolve(cols.value)) : length;
    let row = 1,
      column = 0;
    // TextWriter.WriteLine on .NET Framework (Windows) emits CRLF.
    out.push('<tr class="row1">\r\n');
    await context.stack(async () => {
      for (let index = 0; index < collection.length; index++) {
        context.set(this.variableName, collection[index], itemRequest(source, collection[index]));
        context.set(
          'tablerowloop',
          new LiquidHash({
            length,
            index: index + 1,
            index0: index,
            col: column + 1,
            col0: column,
            rindex: length - index,
            rindex0: length - index - 1,
            first: index === 0,
            last: index === length - 1,
            col_first: column === 0,
            col_last: column === columns - 1,
          }),
        );
        column++;
        const buffer = createRenderBuffer(context);
        await withRenderRecords(context, recordSourcesOf(collection[index]), () =>
          renderAll(this.nodeList, context, buffer),
        );
        out.push(`<td class="col${column}">`);
        appendRenderFragment(out, renderFragment(buffer));
        noteTwin(out, bufferTwin(buffer));
        out.push('</td>');
        if (column === columns && index !== length - 1) {
          column = 0;
          row++;
          out.push('</tr>\r\n', `<tr class="row${row}">`);
        }
      }
    });
    out.push('</tr>\r\n');
  }
}
const INCLUDE_SYNTAX = re(String.raw`((?:${QF})+)(\s+(?:with|for)\s+((?:${QF})+))?`);
class IncludeTag extends Tag {
  parse() {
    const m = INCLUDE_SYNTAX.exec(this.markup);
    if (!m) throw new LiquidSyntaxError("Syntax Error in 'include' tag - Valid syntax: include [template]");
    this.templateName = m[1];
    this.variableName = m[3] || null;
    this.attributes = [...String(this.markup).matchAll(TAG_ATTRIBUTES)].map((a) => [a[1], a[2]]);
  }
  async render(context, out) {
    const partial = await this.engine.loadTemplate(context, this.templateName);
    const shortened = this.templateName.slice(1, -1);
    const source = handedRead(await context.read(this.variableName ?? shortened, this.variableName != null));
    const variable = source.value;
    await context.stack(async () => {
      for (const [key, value] of this.attributes) {
        const parameter = parameterRead(await context.read(value));
        context.set(key, parameter.value, parameter.request);
      }
      if (isEnumerable(variable)) {
        for (const item of toList(variable)) {
          context.set(shortened, item, itemRequest(source, item));
          await withRenderRecords(context, recordSourcesOf(item), () => partial.renderInto(context, out));
        }
        return;
      }
      context.set(shortened, variable, source.request);
      await partial.renderInto(context, out);
    });
  }
}
// ---- extends / block (DotLiquid Tags/Extends.cs, Tags/Block.cs)
class BlockRenderState {
  constructor() {
    this.parents = new Map();
    this.nodeLists = new Map();
    this.origins = new Map();
  }
  nodeList(block) {
    return this.nodeLists.has(block) ? this.nodeLists.get(block) : block.nodeList;
  }
  static find(context) {
    for (const scope of context.scopes) if (scope.has('blockstate')) return scope.get('blockstate');
    return null;
  }
}
class BlockDrop extends LiquidDrop {
  constructor(block, out) {
    super();
    this.block = block;
    this.out = out;
  }
  async liquidGet(name, context) {
    if (name.toLowerCase() === 'super') {
      await this.block.callSuper(context, this.out);
      return null;
    }
    return undefined;
  }
}
class BlockTag extends Block {
  initialize(engine, tagName, markup, tokens) {
    const m = WORD.exec(markup ?? '');
    if (!m) throw new LiquidSyntaxError("Syntax Error in 'block' tag - Valid syntax: block [name]");
    this.blockName = m[1];
    if (tokens) super.initialize(engine, tagName, markup, tokens);
    else {
      this.engine = engine;
      this.tagName = tagName;
      this.markup = markup;
    }
  }
  assertTagRules(rootNodeList) {
    for (const node of rootNodeList)
      if (
        node instanceof BlockTag &&
        rootNodeList.filter((other) => other instanceof BlockTag && other.blockName === node.blockName).length > 1
      )
        throw new LiquidSyntaxError(`Liquid Error - Block '${node.blockName}' already defined`);
  }
  async render(context, out) {
    const state = BlockRenderState.find(context);
    await context.stack(async () => {
      context.set('block', new BlockDrop(this, out));
      const list = state ? state.nodeList(this) : this.nodeList;
      const source = state?.origins.get(list) ?? this.provenanceSource;
      if (source && source !== context.provenance?.source)
        await withRenderSource(context, source, () => renderAll(list, context, out));
      else await renderAll(list, context, out);
    });
  }
  addParent(parents, nodeList, source) {
    if (parents.has(this)) parents.get(this).addParent(parents, nodeList, source);
    else {
      const parent = new BlockTag();
      parent.initialize(this.engine, this.tagName, this.blockName, null);
      parent.nodeList = [...nodeList];
      parent.provenanceSource = source;
      listLocations.set(parent.nodeList, listLocations.get(nodeList) ?? []);
      parents.set(this, parent);
    }
  }
  async callSuper(context, out) {
    const state = BlockRenderState.find(context);
    const parent = state?.parents.get(this);
    if (parent) await parent.render(context, out);
  }
}
const EXTENDS_SYNTAX = re(`^(${QF})`);
class ExtendsTag extends Block {
  parse(tokens) {
    const m = EXTENDS_SYNTAX.exec(this.markup);
    if (!m) throw new LiquidSyntaxError("Syntax Error in 'extends' tag - Valid syntax: extends [template]");
    this.templateName = m[1];
    super.parse(tokens);
  }
  assertMissingDelimitation() {
    // Intentionally empty: an extending template may end without a closing delimiter.
  }
  assertTagRules(rootNodeList) {
    if (!(rootNodeList[0] instanceof ExtendsTag))
      throw new LiquidSyntaxError("Liquid Error - 'extends' must be the first tag in an extending template");
    for (const node of this.nodeList)
      if (!(
        (typeof node === 'string' && !node.trim()) ||
        node instanceof BlockTag ||
        node instanceof CommentTag ||
        node instanceof ExtendsTag
      ))
        throw new LiquidSyntaxError(
          "Liquid Error - Only 'comment' and 'block' tags are allowed in an extending template",
        );
    if (this.nodeList.some((node) => node instanceof ExtendsTag))
      throw new LiquidSyntaxError("Liquid Error - 'extends' tag can be used only once");
  }
  async render(context, out) {
    const template = await this.engine.loadTemplate(context, this.templateName);
    const parentBlocks = findBlocks(template.root);
    const orphaned = context.scopes[0].get('extends') ?? [];
    const state = BlockRenderState.find(context) ?? new BlockRenderState();
    await context.stack(async () => {
      context.set('blockstate', state);
      context.set('extends', []);
      for (const block of [...this.nodeList.filter((node) => node instanceof BlockTag), ...orphaned]) {
        if (!state.origins.has(state.nodeList(block)))
          state.origins.set(state.nodeList(block), context.provenance?.source);
        const parentBlock = parentBlocks.find((candidate) => candidate.blockName === block.blockName);
        if (parentBlock) {
          if (state.parents.has(block)) state.parents.set(parentBlock, state.parents.get(block));
          parentBlock.addParent(
            state.parents,
            state.nodeList(parentBlock),
            state.origins.get(state.nodeList(parentBlock)) ?? template.sourceRef,
          );
          state.nodeLists.set(parentBlock, state.nodeList(block));
        } else if (template.root.nodeList.some((node) => node instanceof ExtendsTag))
          context.scopes[0].get('extends').push(block);
      }
      await template.renderInto(context, out);
    });
  }
}
function findBlocks(node, blocks = []) {
  for (const child of node.nodeList ?? []) {
    if (child instanceof BlockTag && !blocks.some((block) => block.blockName === child.blockName)) blocks.push(child);
    if (child && typeof child === 'object' && Array.isArray(child.nodeList)) findBlocks(child, blocks);
  }
  return blocks;
}

// ---- Template and engine
export class Template {
  constructor(engine, root, source, sourceRef = null) {
    this.engine = engine;
    this.root = root;
    this.source = source;
    this.sourceRef = sourceRef;
  }
  async renderInto(context, out) {
    const render = () => withRenderSource(context, this.sourceRef, () => this.root.render(context, out));
    // A runtime template without an exported source (a built-in) binds the elements it writes to itself.
    if (this.platform) await withPlatformRegion(context, out, this.platform, render);
    else await render();
  }
  async render(context) {
    const out = createRenderBuffer(context);
    await this.renderInto(context, out);
    return out.join('');
  }
}
const STANDARD_TAGS = {
  assign: AssignTag,
  block: BlockTag,
  capture: CaptureTag,
  case: CaseTag,
  comment: CommentTag,
  cycle: CycleTag,
  extends: ExtendsTag,
  for: ForTag,
  break: BreakTag,
  continue: ContinueTag,
  if: IfTag,
  ifchanged: IfChangedTag,
  include: IncludeTag,
  literal: LiteralTag,
  unless: UnlessTag,
  raw: RawTag,
  increment: CounterTag,
  decrement: CounterTag,
  tablerow: TableRowTag,
};
export class LiquidEngine {
  constructor({
    tags = {},
    filters = {},
    filterSignatures = {},
    loadTemplateSource,
    maxIterations = 5_000_000,
    timeoutMs = 60_000,
    autoEncodeRoots = null,
    runtimeCompatibility = 'dotliquid',
  } = {}) {
    this.tags = new Map(Object.entries({ ...STANDARD_TAGS, ...tags }));
    if (runtimeCompatibility === 'observed') {
      for (const name of ['increment', 'decrement']) this.tags.delete(name);
    }
    this.filters = new Map(Object.entries(filters));
    this.filterSignatures = new Map(
      Object.entries(filterSignatures).map(([name, overloads]) => [name, overloads.map(parseFilterSignature)]),
    );
    this.loadTemplateSource = loadTemplateSource;
    this.maxIterations = maxIterations;
    this.timeoutMs = timeoutMs;
    this.autoEncodeRoots = autoEncodeRoots;
    this.runtimeCompatibility = runtimeCompatibility;
    this.cache = new Map();
  }
  get rawTags() {
    return new Set([...this.tags].filter(([, type]) => type.prototype instanceof RawBlock).map(([name]) => name));
  }
  registerTag(name, type) {
    this.tags.set(name, type);
    this.cache.clear();
  }
  /** Registers a filter; `signatures` (Strainer overload texts) replaces its argument rules, null removes them. */
  registerFilter(name, implementation, signatures) {
    this.filters.set(name, implementation);
    if (signatures === null) this.filterSignatures.delete(name);
    else if (signatures !== undefined) this.filterSignatures.set(name, signatures.map(parseFilterSignature));
  }
  createTag(name) {
    const type = this.tags.get(name);
    return type ? new type() : null;
  }
  /** Template.Parse (throws LiquidSyntaxError). Parsed templates are cached by source. */
  parse(source, sourceRef = null) {
    const key = String(source ?? '');
    const cached = this.cache.get(key);
    if (cached) return sourceRef ? new Template(this, cached.root, key, sourceRef) : cached;
    const template = new Template(this, new Document(this, new TokenReader(tokenize(key, this.rawTags))), key);
    if (this.cache.size > 4000) this.cache.clear();
    this.cache.set(key, template);
    return sourceRef ? new Template(this, template.root, key, sourceRef) : template;
  }
  /** Resolve an include/extends name expression and parse the referenced template. */
  async loadTemplate(context, nameMarkup) {
    const name = await context.resolve(nameMarkup);
    let resolvedName = null;
    if (name != null) resolvedName = typeof name === 'string' ? name : formatItem(name);
    const source = await this.loadTemplateSource(resolvedName, context);
    const sourceRef = this.templateSourceRef?.(resolvedName, context);
    const template = this.prepareTemplate ? this.prepareTemplate(source, sourceRef) : this.parse(source, sourceRef);
    // The host names the platform component of a runtime template (renderSlot.platform); parsed templates are shared.
    const platform = !sourceRef && context?.provenance ? context.renderSlot?.platform : null;
    if (!platform) return template;
    const own = new Template(this, template.root, template.source, null);
    own.platform = platform;
    return own;
  }
}
