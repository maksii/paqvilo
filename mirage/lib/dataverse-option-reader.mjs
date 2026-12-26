// The grammars of $apply, $orderby, $select and $expand in a direct Dataverse Web API request, over the expressions of
// dataverse-filter-reader.mjs. A reader answers what the text says and refuses what it cannot read, with the position the
// service names; names, types and the platform's limits are checked on the result (dataverse-option-checks.mjs).
// Evidence: the Dataverse option runs of 2026-12-17 (about 1,100 texts).
import { DataError } from './data-error.mjs';
import { expressionReader, optionLexer, readNativeFilter } from './dataverse-filter-reader.mjs';

const refuse = (message) => {
  throw new DataError(message, 400, 'InvalidQuery', { innerCode: '0x80060888' });
};

// ---- $orderby

/** $orderby: expressions, each with an optional direction. */
export function readNativeOrder(source, options) {
  const reader = expressionReader(source, options);
  const items = [];
  for (;;) {
    const node = reader.expression();
    const direction = reader.isWord('asc', 'desc') ? reader.advance().text : 'asc';
    items.push({ node, descending: direction === 'desc' });
    if (reader.token.kind !== ',') break;
    reader.advance();
  }
  reader.end();
  return items;
}

// ---- $apply and $compute

const TRANSFORMATIONS = 'aggregate|filter|groupby|compute|expand';
const METHODS = new Set(['sum', 'min', 'max', 'average', 'countdistinct']);

function applyGrammar(reader) {
  const { text } = reader;
  const expected = (what) => refuse(`${what} expected at position ${reader.token.at} in '${text}'.`);
  const isPunctuation = (kind) => reader.token.kind === kind;
  const open = () => {
    if (!isPunctuation('(')) expected("'('");
    reader.advance();
  };
  const close = (what = "')' or ','") => {
    if (!isPunctuation(')')) expected(what);
    reader.advance();
  };
  const alias = () => {
    if (!reader.isWord('as')) expected("'as'");
    reader.advance();
    return reader.advance().text;
  };
  // A comma list up to the closing parenthesis.
  const list = (item) => {
    const items = [item()];
    while (isPunctuation(',')) {
      reader.advance();
      items.push(item());
    }
    return items;
  };
  const aggregateItem = () => {
    if (reader.isWord('$count')) {
      reader.advance();
      return { method: '$count', alias: alias() };
    }
    const node = reader.expression();
    if (!reader.isWord('with')) expected("'with'");
    reader.advance();
    const { at } = reader.token;
    const { name: method } = reader.named();
    if (!method.includes('.') && !METHODS.has(method)) refuse(`Unrecognized with '${method}' at '${at}' in '${text}'.`);
    return { node, method, alias: alias() };
  };
  const aggregates = () => {
    open();
    const items = list(aggregateItem);
    close();
    return items;
  };
  const filter = () => {
    open();
    const { at } = reader.token;
    const tree = reader.expression();
    const source = text.slice(at, reader.token.at).trim();
    close("')' or operator");
    return { kind: 'filter', tree, source };
  };
  const groupItem = () => {
    if (reader.token.kind === '*') {
      reader.advance();
      expected('Expression');
    }
    const node = reader.primary();
    if (node.type !== 'path' || node.alias || node.segments.join('/') === '$it') expected('Expression');
    return node;
  };
  const groupBy = () => {
    open();
    open();
    const nodes = list(groupItem);
    close("')' or operator");
    let items = [];
    if (isPunctuation(',')) {
      reader.advance();
      if (!reader.isWord('aggregate')) expected("'aggregate'");
      reader.advance();
      items = aggregates();
    }
    close();
    return { kind: 'groupby', nodes, items };
  };
  const computed = () => {
    const node = reader.expression();
    return { node, alias: alias() };
  };
  const compute = () => {
    open();
    const items = list(computed);
    close();
    return { kind: 'compute', items };
  };
  const path = () => {
    const segments = [reader.identifier()];
    while (isPunctuation('/')) {
      reader.advance();
      segments.push(reader.identifier());
    }
    return segments;
  };
  const expand = () => {
    open();
    const segments = path();
    const steps = [];
    while (isPunctuation(',')) {
      reader.advance();
      if (isPunctuation(')')) break;
      steps.push(transformation(['filter', 'expand']));
    }
    if (!steps.length)
      refuse(
        `The inner most expand transformation requires a filter transformation at position ${reader.token.at} in '${text}'.`,
      );
    close();
    return { kind: 'expand', segments, steps };
  };
  const READERS = {
    filter,
    aggregate: () => ({ kind: 'aggregate', items: aggregates() }),
    groupby: groupBy,
    compute,
    expand,
  };
  const transformation = (allowed) => {
    if (reader.token.kind !== 'identifier') refuse(`An identifier was expected at position ${reader.token.at}.`);
    if (!reader.isWord(...allowed)) expected(`'${TRANSFORMATIONS}'`);
    return READERS[reader.advance().text]();
  };
  return { computed, transformation };
}

/** $apply: the transformations in order. */
export function readNativeApply(source, options) {
  const reader = expressionReader(source, { ...options, parameters: true });
  const { transformation } = applyGrammar(reader);
  const kinds = TRANSFORMATIONS.split('|');
  const steps = [transformation(kinds)];
  while (reader.token.kind === '/') {
    reader.advance();
    steps.push(transformation(kinds));
  }
  reader.end();
  return steps;
}

function readCompute(source, options) {
  if (source === '') return [];
  const reader = expressionReader(source, { ...options, parameters: true });
  const { computed } = applyGrammar(reader);
  const items = [computed()];
  while (reader.token.kind === ',') {
    reader.advance();
    items.push(computed());
  }
  reader.end();
  return items;
}

// ---- $select and $expand

const MAX_INT64 = 9223372036854775807n;
const isCount = (text) => /^\s*\+?\d+\s*$/.test(text) && BigInt(text.trim().replace('+', '')) <= MAX_INT64;
const wholeNumber = (label) => (text) =>
  isCount(text)
    ? text.trim()
    : refuse(`${label} option must be a non-negative integer, it is set to '${text}' instead.`);

// Every option inside the parentheses of a term is read where it stands; each reader answers its value.
const OPTION_READERS = {
  $filter: (text, options) => ({ tree: readNativeFilter(text, { ...options, parameters: true }), source: text }),
  $orderby: (text, options) => ({ items: readNativeOrder(text, { ...options, parameters: true }), source: text }),
  $top: wholeNumber('Top'),
  $skip: wholeNumber('Skip'),
  $count: (text) =>
    ['true', 'false'].includes(text)
      ? text
      : refuse(`Count option must be a boolean value, it is set to '${text}' instead.`),
  $search: (text) =>
    /^\s*(?:$|(?:AND|OR|\))(?!\w))/.test(text) ? refuse(`Expression expected at position 0 in '${text}'.`) : text,
  $levels: (text) =>
    text === 'max' || isCount(text)
      ? text.trim()
      : refuse(`Levels option must be a non-negative integer or 'max', it is set to '${text}' instead.`),
  $select: (text, options) => readNativeTerms(text, options),
  $expand: (text, options) => readNativeTerms(text, { ...options, expand: true }),
  $compute: readCompute,
  $apply: (text, options) => (text === '' ? [] : readNativeApply(text, options)),
};
const EXPAND_LEVELS = 400;
const PATH_SEGMENTS = 100;
const SELECT_OPTIONS = new Set(['$filter', '$orderby', '$top', '$skip', '$count', '$search', '$select', '$compute']);

/** The options in the parentheses `enclosed` of a term; the last of a repeated one counts. */
function readTermOptions(enclosed, { name, expand, star, level = 1, ...options }) {
  // The service reads deeper ones until its own stack ends.
  if (level > EXPAND_LEVELS) refuse('Recursion depth exceeded allowed limit.');
  const invalidTerm = () => refuse(`Term '${enclosed}' is not valid in a $select or $expand expression.`);
  const text = enclosed.slice(1, -1);
  if (!text.trim())
    refuse(
      expand
        ? `Missing expand option on navigation property '${name}'. If a parenthesis expression follows an expanded navigation property, then at least one expand option must be provided.`
        : `Missing select option on property '${name}'. If a parenthesis expression follows a selected property, then at least one query option must be provided.`,
    );
  const found = {},
    pairs = [];
  for (let at = 0; text.slice(at).trim();) {
    const [head, key] = /^\s*(\$\w+)\s*=/.exec(text.slice(at)) ?? [];
    if (!key || !Object.hasOwn(OPTION_READERS, key) || !(expand || SELECT_OPTIONS.has(key))) invalidTerm();
    if (star && key !== '$levels')
      refuse(
        `Term '${enclosed}' is not valid in a $expand expression, as only $level option is allowed when the expanded navigation property is star.`,
      );
    const end = optionEnd(text, at + head.length);
    const written = text.slice(at + head.length, end);
    found[key] = OPTION_READERS[key](written, { ...options, level: level + 1 });
    if (written.trim()) pairs.push([head.slice(0, -1), written]);
    at = end + 1;
  }
  return { options: found, pairs };
}
// The end of an option value: the next semicolon outside quotes and parentheses.
function optionEnd(text, start) {
  let depth = 0,
    quoted = false;
  for (let at = start; at < text.length; at++) {
    const character = text[at];
    if (character === "'") quoted = !quoted;
    if (quoted) continue;
    if (character === '(') depth++;
    else if (character === ')') depth--;
    else if (character === ';' && !depth) return at;
  }
  return text.length;
}

/**
 * The terms of a $select, or with `expand` of an $expand: { segments, star, options }. An empty or blank text has none.
 */
export function readNativeTerms(source, { expand = false, ...options } = {}) {
  const text = String(source ?? '');
  if (!text.trim()) return [];
  const lexer = optionLexer(text, { semicolons: false });
  let token;
  const advance = () => {
    const current = token;
    token = lexer.next();
    return current;
  };
  const identifierExpected = (at) => refuse(`An identifier was expected at position ${at}.`);
  const system = () => {
    if (expand && ['$ref', '$count'].includes(token.text)) return;
    if (!expand && token.text === '$count') refuse('$count is not allowed in $select option.');
    refuse(`Found system token '${token.text}' in select or expand clause '${text}'.`);
  };
  // A name with its dots; the last part may be a star.
  const dotted = () => {
    if (!['identifier', 'alias'].includes(token.kind)) identifierExpected(token.at);
    if (token.text.startsWith('$')) system();
    let name = advance().text;
    while (token.kind === '.') {
      advance();
      if (!['identifier', '*'].includes(token.kind))
        refuse(`Syntax error at position ${token.at + token.text.length} in '${text}'.`);
      const last = token.kind === '*';
      name += `.${advance().text}`;
      if (last) break;
    }
    return name;
  };
  const starred = (segments) => {
    if (expand && segments.length) refuse('No segment is allowed before star in $expand.');
    const star = advance();
    segments.push('*');
    if (token.kind !== '/') return;
    if (!expand) identifierExpected(star.at);
    advance();
    if (token.text !== '$ref') refuse('Only $ref is allowed with star in $expand option.');
    segments.push(advance().text);
  };
  const path = () => {
    const segments = [];
    for (;;) {
      if (token.kind === '*') {
        starred(segments);
        return segments;
      }
      segments.push(dotted());
      if (segments.length > PATH_SEGMENTS) refuse('Recursion depth exceeded allowed limit.');
      if (token.kind !== '/') return segments;
      advance();
      if (segments.at(-1) === '$ref') refuse('No property is allowed after $ref segment.');
    }
  };
  const terms = [];
  advance();
  do {
    const segments = path();
    const term = { segments, star: segments[0] === '*', options: null };
    if (token.kind === '(') {
      const enclosed = lexer.enclosed(token.at);
      const read = readTermOptions(enclosed, {
        ...options,
        name: segments.join('/'),
        expand,
        star: term.star && expand,
      });
      Object.assign(term, read);
      advance();
    }
    terms.push(term);
    if (token.kind !== ',') break;
    advance();
  } while (token.kind !== 'end');
  if (token.kind !== 'end') refuse(`Term '${text}' is not valid in a $select or $expand expression.`);
  return terms;
}
