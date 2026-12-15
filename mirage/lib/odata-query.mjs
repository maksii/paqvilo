import { cloneStateData } from './state-clone.mjs';
// OData query parsing and evaluation for the local Dataverse store.
// Dialect "dataverse" accepts only what the Dataverse Web API documents;
// dialect "extended" keeps the simulator's internal convenience functions
// (tolower, length, OData 4.01 "in") for plugin predicates and admin reads.
import { DataError } from './data-error.mjs';
import { dataverseNumberLiteralKind } from './dataverse-query-literals.mjs';
import { isExactNumeric, parseNumericLiteral, sumNumeric, averageNumeric } from './exact-numeric.mjs';
import { CRM_FUNCTIONS, compileOperator, stringFunctionMatcher } from './dataverse-conditions.mjs';
import {
  compareForFilter,
  compareSortKeys,
  edmFamily,
  edmOfColumn,
  edmOfLiteral,
  equalityKey,
  fieldKind,
  looksLikeDate,
  lookupColumnValue,
  makeSortKey,
  own,
  parseDateValue,
  scalar,
  valuesEqual,
} from './dataverse-values.mjs';

const ODATA_LIMITS = Object.freeze({
  navigationDepth: 32,
  conditions: 500,
  aggregateRecords: 50000,
  expandDepth: 10,
  nesting: 100,
});
export const ODATA_COMPARISON = new Set(['eq', 'ne', 'gt', 'ge', 'lt', 'le']);
export const ODATA_STRING_FUNCTIONS = new Set(['contains', 'startswith', 'endswith']);
const ODATA_EXTENDED_FUNCTIONS = new Set([
  'tolower',
  'toupper',
  'trim',
  'length',
  'concat',
  'substring',
  'year',
  'month',
  'day',
  // right and replace are not OData functions: they let Power Fx Right() and Substitute() delegate (power-fx-functions.mjs).
  'right',
  'replace',
]);
// Dataverse documents sum/average/min/max and $count; distinct counting is
// explicitly unavailable through OData ("Get distinct number with CountColumn").
export const ODATA_APPLY_METHODS = new Set(['sum', 'average', 'min', 'max']);
export const ODATA_QUERY_OPTIONS = new Set([
  '$filter',
  '$select',
  '$expand',
  '$orderby',
  '$top',
  '$skip',
  '$count',
  '$apply',
]);

const fail = (message, status = 400, code = 'InvalidQuery', details) => {
  throw new DataError(message, status, code, details);
};
const unsupported = (message) => fail(message, 400, 'UnsupportedQuery');

// ---- Tokenizer
const TOKEN = new RegExp(
  [
    "(?<string>'(?:[^']|'')*')",
    String.raw`(?<dstring>"(?:[^"\\]|\\.)*")`,
    String.raw`(?<guid>[\da-fA-F]{8}-[\da-fA-F]{4}-[\da-fA-F]{4}-[\da-fA-F]{4}-[\da-fA-F]{12}(?![\w-]))`,
    String.raw`(?<datetime>\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?(?![\w:-]))`,
    String.raw`(?<number>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[mMdDfFlL]?(?![\w]))`,
    String.raw`(?<alias>@[A-Za-z_]\w*)`,
    String.raw`(?<ident>[A-Za-z_$][\w$]*(?:\.[A-Za-z_][\w]*)*)`,
    String.raw`(?<punct>[()/,:=\[\]])`,
  ].join('|'),
  'y',
);
function handleUnmatchedToken(text, index, nativeSyntax, tokens) {
  if (nativeSyntax && text[index] === '@') {
    const at = index + 1;
    const message =
      at === text.length
        ? `Syntax error at position ${at} in '${text}'.`
        : `Syntax error: character '${text[at]}' is not valid at position ${at} in '${text}'.`;
    fail(message, 400, 'InvalidQuery', { innerCode: '0x80060888' });
  }
  if (nativeSyntax && text[index] === '-') {
    tokens.push({ kind: 'punct', value: '-', at: index++ });
    return index;
  }
  if (nativeSyntax && text[index] === '+')
    fail(`Syntax error: character '+' is not valid at position ${index} in '${text}'.`, 400, 'InvalidQuery', {
      innerCode: '0x80060888',
    });
  unsupported(`Unsupported OData filter near ${text.slice(index, index + 50)}`);
}
function tokenize(source, { nativeSyntax = false } = {}) {
  const tokens = [];
  const text = String(source);
  let index = 0;
  while (index < text.length) {
    if (/\s/.test(text[index])) {
      index++;
      continue;
    }
    TOKEN.lastIndex = index;
    const match = TOKEN.exec(text);
    if (!match) {
      const next = handleUnmatchedToken(text, index, nativeSyntax, tokens);
      if (next !== undefined) {
        index = next;
        continue;
      }
    }
    const [kind, value] = Object.entries(match.groups).find(([, v]) => v);
    tokens.push({ kind, value, at: index });
    index = TOKEN.lastIndex;
  }
  return tokens;
}

const KEYWORDS = new Set([
  'and',
  'or',
  'not',
  'eq',
  'ne',
  'gt',
  'ge',
  'lt',
  'le',
  'in',
  'null',
  'true',
  'false',
  'has',
  'add',
  'sub',
  'mul',
  'div',
  'mod',
]);
const OPERATOR_KINDS = {
  eq: 'Equal',
  ne: 'NotEqual',
  gt: 'GreaterThan',
  ge: 'GreaterThanOrEqual',
  lt: 'LessThan',
  le: 'LessThanOrEqual',
};

// Static operand typing (strictEdm): a comparison whose column and literal (or two columns) are of families that
// never match fails before rows are read, so the answer does not depend on the table's contents. Single-segment
// paths only; lambda bodies name another table and are not checked here.
export function checkOperandTypes(node, columnDefinition, { nativeSyntax = false } = {}) {
  const typeOf = (side) => {
    if (side.type === 'path')
      return side.segments.length === 1 ? edmOfColumn(columnDefinition(side.segments[0])) : null;
    if (side.type === 'literal') {
      if (nativeSyntax && side.kind === 'number' && typeof side.raw === 'string')
        return dataverseNumberLiteralKind(side.raw) ?? edmOfLiteral(side);
      return edmOfLiteral(side);
    }
    return null;
  };
  const visit = (n) => {
    if (!n || typeof n !== 'object' || n.type === 'lambda') return;
    if (nativeSyntax && n.type === 'negate') {
      const type = typeOf(n.operand);
      if (type && !['Edm.Int32', 'Edm.Int64', 'Edm.Decimal', 'Edm.Double', 'Edm.Single'].includes(type))
        fail(
          `A unary operator with an incompatible type was detected. Found operand type '${type}' for operator kind 'Negate'.`,
          400,
          'InvalidQuery',
          { innerCode: '0x80060888' },
        );
      if (type || n.operand.kind === 'null')
        fail('The "Negate" operator isn\'t supported.', 501, 'UnsupportedQueryFunction');
    }
    if (n.type === 'compare') {
      const left = typeOf(n.left),
        right = typeOf(n.right);
      const families = [edmFamily(left), edmFamily(right)];
      if (families[0] && families[1] && families[0] !== families[1])
        fail(
          `A binary operator with incompatible types was detected. Found operand types '${left}' and '${right}' for operator kind '${OPERATOR_KINDS[n.op]}'.`,
          400,
          'InvalidQuery',
          { innerCode: '0x80060888' },
        );
    }
    for (const key of ['left', 'right', 'operand']) visit(n[key]);
  };
  visit(node);
}

/**
 * Parse an OData expression into an AST.
 * strictEdm (Dataverse Web API records only; default off, so portal and flow readers are unchanged): the
 * simulator's extended functions answer 501 "isn't supported", and comparisons between operand types that can
 * never match fail statically (0x80060888) before any row is read. columnDefinition(name) gives column metadata.
 */
export function parseODataExpression(
  source,
  {
    dialect = 'dataverse',
    aliases = {},
    rejectNotOnQueryFunctions = false,
    strictEdm = false,
    columnDefinition = () => null,
    nativeSyntax = false,
  } = {},
) {
  const tokens = tokenize(source, { nativeSyntax });
  let pos = 0;
  let conditions = 0;
  let nestingDepth = 0;
  const peek = (offset = 0) => tokens[pos + offset];
  const peekWord = (offset = 0) => {
    const token = peek(offset);
    return token?.kind === 'ident' ? token.value.toLowerCase() : token?.value;
  };
  const take = () => tokens[pos++];
  const expect = (value) => {
    const token = take();
    if (!token || token.value !== value)
      unsupported(`Malformed OData expression: expected '${value}' near ${token?.value ?? 'end of input'}`);
    return token;
  };
  const literalFromToken = (token, jsonArray = false) => {
    switch (token.kind) {
      case 'string':
        return { type: 'literal', kind: 'string', value: token.value.slice(1, -1).replaceAll("''", "'") };
      case 'dstring':
        if (dialect === 'dataverse' && !jsonArray) unsupported('OData string literals must use single quotes.');
        return { type: 'literal', kind: 'string', value: JSON.parse(token.value) };
      case 'guid':
        return { type: 'literal', kind: 'guid', value: token.value.toLowerCase() };
      case 'datetime':
        return { type: 'literal', kind: 'datetime', value: token.value };
      case 'number':
        return {
          type: 'literal',
          kind: 'number',
          value: parseNumericLiteral(token.value.replace(/[mdflMDFL]$/, '')),
          raw: token.value,
        };
      default:
        return null;
    }
  };
  const resolveAlias = (token) => {
    const raw = aliases[token.value];
    if (raw == null) fail(`Parameter alias ${token.value} is not defined.`);
    const parsed = parseODataExpression(raw, { dialect, aliases: {} });
    if (parsed.type !== 'literal' && parsed.type !== 'array')
      fail(`Parameter alias ${token.value} must be a literal value.`);
    return parsed;
  };
  const arrayLiteral = () => {
    expect('[');
    const items = [];
    if (peek()?.value !== ']') {
      for (;;) {
        const token = take();
        const literal =
          token &&
          (literalFromToken(token, true) ??
            (token.kind === 'ident' && ['true', 'false', 'null'].includes(token.value.toLowerCase())
              ? {
                  type: 'literal',
                  kind: 'keyword',
                  value: { true: true, false: false, null: null }[token.value.toLowerCase()],
                }
              : null));
        if (!literal) unsupported('OData array values must be literals');
        items.push(literal.value);
        if (peek()?.value !== ',') break;
        take();
      }
    }
    expect(']');
    return { type: 'array', values: items };
  };
  const pathSegments = (first) => {
    const segments = [first];
    while (peek()?.value === '/' && peek(1)?.kind === 'ident') {
      const next = peek(1).value;
      if (['any', 'all'].includes(next.toLowerCase()) && peek(2)?.value === '(') break;
      take();
      segments.push(take().value);
    }
    return segments;
  };
  // Parenthesised groups and lambda bodies recurse; the limit keeps deep input a 400 instead of a stack overflow.
  const nested = (parse) => {
    nestingDepth += 1;
    try {
      if (nestingDepth > ODATA_LIMITS.nesting) unsupported('OData filter nesting is too deep');
      return parse();
    } finally {
      nestingDepth -= 1;
    }
  };
  const lambda = (segments) => {
    take(); // '/'
    const kind = take().value.toLowerCase();
    expect('(');
    if (peek()?.value === ')') {
      take();
      if (kind === 'all') unsupported('The all lambda operator requires a predicate');
      return { type: 'lambda', kind, path: segments, variable: null, body: null };
    }
    const variable = take();
    if (variable?.kind !== 'ident') unsupported('Malformed lambda expression');
    expect(':');
    const body = nested(or);
    expect(')');
    return { type: 'lambda', kind, path: segments, variable: variable.value, body };
  };
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const crmFunctionCall = (name) => {
    const short = name.split('.').at(-1);
    const definition = Object.entries(CRM_FUNCTIONS).find(([key]) => key.toLowerCase() === short.toLowerCase());
    if (!definition) unsupported(`Unsupported Dataverse query function ${name}`);
    const params = {};
    if (peek()?.value !== ')') {
      for (;;) {
        const key = take();
        if (key?.kind !== 'ident') unsupported(`Malformed parameters for ${name}`);
        expect('=');
        let value;
        if (peek()?.value === '[') value = arrayLiteral();
        else {
          const token = take();
          if (token?.kind === 'alias') value = resolveAlias(token);
          else value = token && literalFromToken(token);
          if (!value) unsupported(`Malformed parameter ${key.value} for ${name}`);
        }
        params[key.value] = value;
        if (peek()?.value !== ',') break;
        take();
      }
    }
    expect(')');
    conditions++;
    return {
      type: 'crm',
      name: definition[0],
      operator: definition[1].operator,
      shape: definition[1].values,
      params,
    };
  };
  const regularFunctionCall = (name) => {
    const lower = name.toLowerCase();
    const args = [];
    if (peek()?.value !== ')') {
      for (;;) {
        args.push(nested(or));
        if (peek()?.value !== ',') break;
        take();
      }
    }
    expect(')');
    if (ODATA_STRING_FUNCTIONS.has(lower)) {
      if (args.length !== 2) unsupported(`The function ${name} requires two arguments`);
      conditions++;
      return { type: 'string', name: lower, args };
    }
    if (dialect === 'extended' && ODATA_EXTENDED_FUNCTIONS.has(lower)) return { type: 'call', name: lower, args };
    if (strictEdm && ODATA_EXTENDED_FUNCTIONS.has(lower))
      fail(`The "${name}" function isn't supported.`, 501, 'UnsupportedQueryFunction');
    unsupported(`Unsupported OData function ${name}`);
  };
  const functionCall = (name) => {
    expect('(');
    return /^microsoft\.dynamics\.crm\./i.test(name) ? crmFunctionCall(name) : regularFunctionCall(name);
  };
  const identifierPrimary = (token) => {
    const lower = token.value.toLowerCase();
    if (['null', 'true', 'false'].includes(lower)) {
      take();
      return {
        type: 'literal',
        kind: lower === 'null' ? 'null' : 'boolean',
        value: { null: null, true: true, false: false }[lower],
      };
    }
    if (KEYWORDS.has(lower)) unsupported(`Unexpected OData keyword ${token.value}`);
    take();
    if (peek()?.value === '(') return functionCall(token.value);
    const segments = pathSegments(token.value);
    if (peek()?.value === '/' && ['any', 'all'].includes(String(peek(1)?.value).toLowerCase())) {
      conditions++;
      return lambda(segments);
    }
    return { type: 'path', segments };
  };
  const primary = () => {
    const token = peek();
    if (nativeSyntax && (!token || token.value === ')'))
      fail(
        `Expression expected at position ${token?.at ?? String(source).length} in '${source}'.`,
        400,
        'InvalidQuery',
        {
          innerCode: '0x80060888',
        },
      );
    if (!token) unsupported('Incomplete OData filter');
    if (token.value === '(') {
      take();
      const expression = nested(or);
      if (nativeSyntax && !peek())
        fail(`')' or operator expected at position ${String(source).length} in '${source}'.`, 400, 'InvalidQuery', {
          innerCode: '0x80060888',
        });
      expect(')');
      return expression;
    }
    if (token.value === '[') return arrayLiteral();
    if (token.kind === 'alias') {
      take();
      return resolveAlias(token);
    }
    const literal = literalFromToken(token);
    if (literal) {
      take();
      return literal;
    }
    if (token.kind === 'ident') return identifierPrimary(token);
    unsupported(`Unsupported OData syntax near ${token.value}`);
  };
  const unary = () => {
    if (nativeSyntax && peek()?.value === '-') return nativeUnary();
    if (peekWord() === 'not') {
      take();
      const operand = nested(unary);
      // Dataverse rejects negated query functions; the Dataverse records layer opts in.
      if (rejectNotOnQueryFunctions && operand.type === 'crm')
        fail('Not operator along with the Custom Named Condition operators is not allowed', 400, 'InvalidQuery', {
          innerCode: '0x80060888',
        });
      return { type: 'not', operand };
    }
    return primary();
  };
  const nativeUnary = () => {
    const minuses = [];
    while (peek()?.value === '-') minuses.push(take());
    if (peek()?.kind === 'number' && peek().value.startsWith('-')) {
      const token = peek();
      const kind = dataverseNumberLiteralKind(token.value);
      if (kind === null)
        fail(`Numeric string '${token.value}' is not a valid Int32/Int64/Double/Decimal.`, 400, 'InvalidQuery', {
          innerCode: '0x80060888',
        });
      if (kind)
        fail(
          `Unrecognized '${kind}' literal '-${token.value}' at '${minuses.at(-1).at}' in '${source}'.`,
          400,
          'InvalidQuery',
          { innerCode: '0x80060888' },
        );
      unsupported(`Unsupported OData filter near ${String(source).slice(minuses[0].at, minuses[0].at + 50)}`);
    }
    if (minuses.length > ODATA_LIMITS.conditions)
      unsupported('OData unary operators exceed the bounded query complexity limit');
    let operand = nested(unary);
    for (let index = minuses.length - 1; index >= 0; index--) operand = { type: 'negate', operand };
    return operand;
  };
  const compare = () => {
    const left = unary();
    const op = peekWord();
    if (ODATA_COMPARISON.has(op)) {
      take();
      conditions++;
      return { type: 'compare', op, left, right: unary() };
    }
    if (op === 'in') {
      if (dialect !== 'extended')
        unsupported("The OData 'in' operator isn't supported by the Dataverse Web API; use Microsoft.Dynamics.CRM.In.");
      take();
      expect('(');
      const values = [];
      for (;;) {
        values.push(unary());
        if (peek()?.value !== ',') break;
        take();
      }
      expect(')');
      conditions++;
      return { type: 'in', left, values };
    }
    if (['has', 'add', 'sub', 'mul', 'div', 'mod'].includes(op))
      unsupported(`The OData operator ${op} isn't supported by the Dataverse Web API.`);
    return left;
  };
  const and = () => {
    let left = compare();
    while (peekWord() === 'and') {
      take();
      left = { type: 'and', left, right: compare() };
    }
    return left;
  };
  function or() {
    let left = and();
    while (peekWord() === 'or') {
      take();
      left = { type: 'or', left, right: and() };
    }
    return left;
  }
  if (!tokens.length) return { type: 'literal', kind: 'boolean', value: true };
  const result = or();
  if (pos !== tokens.length) {
    if (nativeSyntax) {
      const token = tokens[pos];
      fail(`Syntax error at position ${token.at + token.value.length} in '${source}'.`, 400, 'InvalidQuery', {
        innerCode: '0x80060888',
      });
    }
    unsupported(
      `Unsupported OData syntax: ${tokens
        .slice(pos)
        .map((t) => t.value)
        .join(' ')}`,
    );
  }
  if (strictEdm) checkOperandTypes(result, columnDefinition, { nativeSyntax });
  if (conditions > ODATA_LIMITS.conditions)
    fail('Number of conditions in query exceeded maximum limit.', 400, 'UnsupportedQuery', { innerCode: '0x8004430c' });
  return result;
}

/* NOSONAR */ function visitExpressionPaths(node, prefix, scope, out) {
  if (!node || typeof node !== 'object') return;
  switch (node.type) {
    case 'path': {
      const [head, ...rest] = node.segments;
      if (scope.has(head)) {
        if (rest.length) out.push([...scope.get(head), ...rest]);
      } else out.push([...prefix, ...node.segments]);
      return;
    }
    case 'lambda': {
      const [head, ...rest] = node.path;
      const base = scope.has(head) ? [...scope.get(head), ...rest] : [...prefix, ...node.path];
      out.push(base);
      if (node.body) visitExpressionPaths(node.body, prefix, new Map([...scope, [node.variable, base]]), out);
      return;
    }
    case 'crm': {
      const name = node.params.PropertyName;
      if (name?.type === 'literal' && typeof name.value === 'string')
        out.push([...prefix, ...String(name.value).split('/')]);
      return;
    }
    default:
      for (const key of ['left', 'right', 'operand', 'body'])
        if (node[key]) visitExpressionPaths(node[key], prefix, scope, out);
      for (const list of [node.args, node.values])
        if (Array.isArray(list)) for (const item of list) visitExpressionPaths(item, prefix, scope, out);
  }
}

/** Every property path an expression reads, with lambda paths qualified from the root. */
export function expressionPaths(ast, prefix = [], variables = new Map()) {
  const out = [];
  visitExpressionPaths(ast, prefix, variables, out);
  return out;
}

// ---- Evaluation

/** Read a column value; supports _lookup_value aliases and stored lookups. */
export function columnValue(row, name) {
  return lookupColumnValue(row, name);
}
// `ishidden/Value`: the flag of a managed property column, the only member the Web API compares.
const isManagedFlag = (ctx, mapping, column, rest) =>
  ctx.dialect === 'dataverse' &&
  rest.length === 1 &&
  rest[0] === 'Value' &&
  ctx.definition(mapping.logicalName, column)?.dataverseType === 'managedproperty';
const isEmpty = (value) => value == null || value === '' || (Array.isArray(value) && !value.length);
function pathNavigation(currentMapping, currentRow, head, ctx) {
  const navigation = ctx.navigate(currentMapping, currentRow, head);
  if (!navigation) {
    if (ctx.dialect === 'dataverse')
      fail(
        `Could not find a navigation property named '${head}' on ${currentMapping.logicalName}.`,
        400,
        'InvalidAttribute',
      );
    return null;
  }
  if (navigation.many)
    unsupported(`Collection-valued navigation property ${head} can only be filtered with any or all.`);
  return navigation;
}

/**
 * Compile an AST into a predicate over store rows.
 * ctx: { mapping, navigate(mapping,row,name) -> {mapping,value,many}, definition(logical,attr), identity, settings, now }
 */
export function compileODataPredicate(ast, mapping, ctx) {
  const settings = ctx.settings ?? {};
  const options = (definition) => ({
    kind: fieldKind(definition) ?? undefined,
    collation: settings.collation ?? 'CI_AI',
    timeZoneOffsetMinutes: Number(settings.timeZoneOffsetMinutes ?? 0),
  });
  // Resolve a path to { value, definition } for a row in scope.
  /* NOSONAR */ const resolvePath = (segments, row, rowMapping, scope, depth = 0) => {
    let [head, ...rest] = segments;
    let currentRow = row,
      currentMapping = rowMapping;
    if (scope.has(head)) {
      ({ row: currentRow, mapping: currentMapping } = scope.get(head));
      if (!rest.length) return { value: currentRow, definition: null, entity: true };
      [head, ...rest] = rest;
    }
    while (rest.length) {
      if (isManagedFlag(ctx, currentMapping, head, rest)) {
        const flag = currentRow?.[head];
        return { value: flag?.Value ?? flag, definition: { dataverseType: 'bit' } };
      }
      if (depth++ > ODATA_LIMITS.navigationDepth)
        unsupported(`OData navigation exceeds ${ODATA_LIMITS.navigationDepth} relationship levels`);
      const navigation = pathNavigation(currentMapping, currentRow, head, ctx);
      if (!navigation) return { value: undefined, definition: null };
      currentRow = navigation.value;
      currentMapping = navigation.mapping;
      [head, ...rest] = rest;
      if (currentRow == null) return { value: undefined, definition: ctx.definition(currentMapping.logicalName, head) };
    }
    if (currentRow == null) return { value: undefined, definition: null };
    const nav = (ctx.relationships?.(currentMapping) ?? currentMapping.relationships)?.[head];
    if (nav && !own(currentRow, head)) {
      const navigation = ctx.navigate(currentMapping, currentRow, head);
      if (navigation?.many)
        unsupported(`Collection-valued navigation property ${head} can only be filtered with any or all.`);
      // A single-valued navigation compares by the related record's key.
      const target = navigation?.value;
      return {
        value: target == null ? null : target[navigation.mapping.idColumn],
        definition: { dataverseType: 'lookup' },
      };
    }
    return { value: columnValue(currentRow, head), definition: ctx.definition(currentMapping.logicalName, head) };
  };
  const collection = (segments, row, rowMapping, scope) => {
    let [head, ...rest] = segments;
    let currentRow = row,
      currentMapping = rowMapping;
    if (scope.has(head)) {
      ({ row: currentRow, mapping: currentMapping } = scope.get(head));
      [head, ...rest] = rest;
    }
    while (rest.length) {
      const navigation = ctx.navigate(currentMapping, currentRow, head);
      if (!navigation || navigation.many)
        unsupported("Lambda operators can't be applied to collections nested in another navigation property.");
      if (scope.size === 0 && ctx.dialect === 'dataverse')
        unsupported(
          "Conditions on collection-valued navigation properties nested in a lookup navigation property aren't supported.",
        );
      currentRow = navigation.value;
      currentMapping = navigation.mapping;
      [head, ...rest] = rest;
      if (currentRow == null) return { rows: [], mapping: currentMapping };
    }
    const navigation = ctx.navigate(currentMapping, currentRow, head);
    if (!navigation)
      fail(
        `Could not find a navigation property named '${head}' on ${currentMapping.logicalName}.`,
        400,
        'InvalidAttribute',
      );
    if (!navigation.many)
      unsupported(`Lambda operators require a collection-valued navigation property; ${head} is single-valued.`);
    return { rows: navigation.value ?? [], mapping: navigation.mapping };
  };
  const boundPath = (segments) => {
    if (segments.length - 1 > ODATA_LIMITS.navigationDepth)
      unsupported(`OData navigation exceeds ${ODATA_LIMITS.navigationDepth} relationship levels`);
    return segments;
  };
  // $filter follows SQL three-valued logic, as Dataverse evaluates it: a predicate is
  // true, false or unknown (null). A null column read as a Boolean, and a comparison,
  // `in` or function with a null operand, are unknown; `not` keeps unknown; and/or
  // follow Kleene logic; only rows whose filter is true match.
  const truthOf = (value) => {
    const v = scalar(value);
    return isEmpty(v) ? null : Boolean(v);
  };
  const truth = (node) => {
    const fn = compile(node);
    return ['path', 'literal', 'call'].includes(node.type) ? (row, m, s) => truthOf(fn(row, m, s)) : fn;
  };
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const compile = (node) => {
    switch (node.type) {
      case 'literal':
        return () => node.value;
      case 'array':
        return () => node.values;
      case 'path':
        boundPath(node.segments);
        return (row, rowMapping, scope) => resolvePath(node.segments, row, rowMapping, scope).value;
      case 'not': {
        // Three-valued logic: not of an unknown (null) operand stays unknown.
        if (node.operand.type === 'path' && ctx.dialect === 'dataverse') {
          return (row, rowMapping, scope) => {
            const resolved = resolvePath(node.operand.segments, row, rowMapping, scope);
            const kind = fieldKind(resolved.definition);
            if (kind && kind !== 'boolean')
              fail(
                `A unary operator with an incompatible type was detected. Found operand type '${kind}' for operator kind 'Not'.`,
              );
            const value = truthOf(resolved.value);
            return value == null ? null : !value;
          };
        }
        const operand = truth(node.operand);
        return (row, rowMapping, scope) => {
          const value = operand(row, rowMapping, scope);
          return value == null ? null : !value;
        };
      }
      case 'and': {
        // Kleene conjunction: false wins, then unknown.
        const left = truth(node.left),
          right = truth(node.right);
        return (row, m, s) => {
          const a = left(row, m, s);
          if (a === false) return false;
          const b = right(row, m, s);
          if (b === false) return false;
          return a == null || b == null ? null : true;
        };
      }
      case 'or': {
        // Kleene disjunction: true wins, then unknown.
        const left = truth(node.left),
          right = truth(node.right);
        return (row, m, s) => {
          const a = left(row, m, s);
          if (a === true) return true;
          const b = right(row, m, s);
          if (b === true) return true;
          return a == null || b == null ? null : false;
        };
      }
      case 'compare': {
        for (const side of [node.left, node.right]) if (side.type === 'path') boundPath(side.segments);
        const pathSide = [node.left, node.right].find((side) => side.type === 'path') ?? null;
        const left = compile(node.left),
          right = compile(node.right);
        /* NOSONAR */ return (row, rowMapping, scope) => {
          let definition = null;
          let x, y;
          if (pathSide) {
            const resolvedLeft =
              node.left.type === 'path' ? resolvePath(node.left.segments, row, rowMapping, scope) : null;
            const resolvedRight =
              node.right.type === 'path' ? resolvePath(node.right.segments, row, rowMapping, scope) : null;
            x = resolvedLeft ? resolvedLeft.value : left(row, rowMapping, scope);
            y = resolvedRight ? resolvedRight.value : right(row, rowMapping, scope);
            definition = resolvedLeft?.definition ?? resolvedRight?.definition ?? null;
          } else {
            x = left(row, rowMapping, scope);
            y = right(row, rowMapping, scope);
          }
          // Literal operands are null only for the null keyword; stored empty
          // strings are null because Dataverse never stores empty text.
          const isNull = (operand, value) =>
            operand.type === 'literal' ? operand.kind === 'null' : isEmpty(scalar(value));
          const leftNull = isNull(node.left, x),
            rightNull = isNull(node.right, y);
          if (node.op === 'eq' && (node.left.kind === 'null' || node.right.kind === 'null'))
            return leftNull && rightNull;
          if (node.op === 'ne' && (node.left.kind === 'null' || node.right.kind === 'null'))
            return !(leftNull && rightNull);
          if (ctx.odataNullEquality && (leftNull || rightNull) && ['eq', 'ne'].includes(node.op))
            return node.op === 'eq' ? leftNull && rightNull : !(leftNull && rightNull);
          // The portal Web API answers a text column `ne` a text literal with the rows whose column is null as well.
          if (
            ctx.textInequalityMatchesNull &&
            node.op === 'ne' &&
            (node.left.type === 'literal' || node.right.type === 'literal') &&
            (leftNull || rightNull) &&
            pathSide?.segments.length === 1 &&
            !scope.has(pathSide.segments[0]) &&
            fieldKind(definition) === 'string' &&
            ctx.textInequalityMatchesNull(rowMapping, row, pathSide.segments[0])
          )
            return true;
          // SQL semantics: a comparison with a null operand is unknown, so neither it
          // nor its negation matches.
          if (leftNull || rightNull) return null;
          const opts = options(definition);
          switch (node.op) {
            case 'eq':
              return valuesEqual(x, y, opts);
            case 'ne':
              return !valuesEqual(x, y, opts);
            default: {
              const result = compareForFilter(x, y, opts);
              if (Number.isNaN(result)) return false;
              if (node.op === 'gt') return result > 0;
              if (node.op === 'ge') return result >= 0;
              if (node.op === 'lt') return result < 0;
              return result <= 0;
            }
          }
        };
      }
      case 'in': {
        const left = compile(node.left);
        const values = node.values.map(compile);
        return (row, m, s) => {
          const x = left(row, m, s);
          if (isEmpty(scalar(x))) return null;
          return values.some((value) => valuesEqual(x, value(row, m, s), options(null)));
        };
      }
      case 'string': {
        const [subject, pattern] = node.args;
        const subjectFn = compile(subject);
        if (pattern.type !== 'literal' || typeof pattern.value !== 'string')
          unsupported(`The second argument of ${node.name} must be a string literal`);
        const matcher = stringFunctionMatcher(node.name, pattern.value, settings.collation ?? 'CI_AI');
        return (row, m, s) => {
          const value = subjectFn(row, m, s);
          return isEmpty(value) ? null : matcher(value);
        };
      }
      case 'crm': {
        const name = node.params.PropertyName;
        if (name?.type !== 'literal' || typeof name.value !== 'string')
          fail(`${node.name} requires a PropertyName string parameter.`);
        const spec = CRM_FUNCTIONS[node.name];
        if (spec.rejection)
          fail(spec.rejection.message, spec.rejection.status, spec.rejection.code, {
            innerCode: spec.rejection.innerCode,
          });
        if (spec.unsupported)
          unsupported(`Dataverse query function ${node.name} is not supported locally: ${spec.unsupported}.`);
        const segments = String(name.value).split('/');
        const valueParam = (key) => {
          const param = node.params[key];
          if (!param) return undefined;
          return param.type === 'array' ? param.values : param.value;
        };
        let values;
        if (node.shape === 'list') {
          const list = valueParam('PropertyValues');
          if (!Array.isArray(list)) fail(`${node.name} requires a PropertyValues array.`);
          values = list.map((item) => (item == null ? item : String(item)));
        } else if (node.shape === 'pair')
          values = [valueParam('PropertyValue1'), valueParam('PropertyValue2')].map((item) =>
            item == null ? item : String(item),
          );
        else if (node.shape === 'one') {
          const value = valueParam('PropertyValue');
          if (value === undefined) fail(`${node.name} requires a PropertyValue parameter.`);
          values = [String(value)];
        } else values = [];
        const cache = new Map();
        return (row, rowMapping, scope) => {
          const resolved = resolvePath(segments, row, rowMapping, scope);
          const key = `${rowMapping.logicalName}.${segments.join('/')}`;
          if (!cache.has(key))
            cache.set(
              key,
              compileOperator(node.operator, {
                attribute: segments.join('/'),
                values,
                definition: resolved.definition,
                identity: ctx.identity,
                settings,
                now: ctx.now,
                table: rowMapping.logicalName,
              }),
            );
          const result = cache.get(key)(resolved.value);
          // A null column is unknown for every operator except the null tests.
          if (!result && isEmpty(scalar(resolved.value)) && node.operator !== 'null' && node.operator !== 'not-null')
            return null;
          return Boolean(result);
        };
      }
      case 'lambda': {
        boundPath(node.path);
        const body = node.body ? truth(node.body) : null;
        return (row, rowMapping, scope) => {
          const { rows, mapping: targetMapping } = collection(node.path, row, rowMapping, scope);
          if (!body) return rows.length > 0;
          // The portal Web API reads all as at least one related row and no row that fails (hosted session F1, API-02b,
          // two runs: all(c: c/tag eq 'x') left out every item without children); OData's all is true over none.
          if (node.kind === 'all' && ctx.lambdaAllNeedsRows && rows.length === 0) return false;
          const test = (item) =>
            body(item, targetMapping, new Map([...scope, [node.variable, { row: item, mapping: targetMapping }]]));
          // any: true if one item is true; all: false if one item is false; else
          // unknown when an item is unknown.
          const decisive = node.kind === 'any';
          let unknown = false;
          for (const item of rows) {
            const value = test(item);
            if (value === decisive) return decisive;
            if (value == null) unknown = true;
          }
          return unknown ? null : !decisive;
        };
      }
      case 'call': {
        const args = node.args.map(compile);
        const functions = {
          tolower: (a) => String(a ?? '').toLowerCase(),
          toupper: (a) => String(a ?? '').toUpperCase(),
          trim: (a) => String(a ?? '').trim(),
          length: (a) => String(a ?? '').length,
          concat: (a, b) => String(a ?? '') + String(b ?? ''),
          substring: (a, b, c) => String(a ?? '').slice(b, c == null ? undefined : b + c),
          right: (a, n) => (n > 0 ? String(a ?? '').slice(-n) : ''),
          replace: (a, from, to) =>
            from === '' || from == null
              ? String(a ?? '')
              : String(a ?? '')
                  .split(String(from))
                  .join(String(to ?? '')),
          year: (a) => new Date(a).getUTCFullYear(),
          month: (a) => new Date(a).getUTCMonth() + 1,
          day: (a) => new Date(a).getUTCDate(),
        };
        return (row, m, s) => functions[node.name](...args.map((arg) => scalar(arg(row, m, s))));
      }
      default:
        unsupported(`Unsupported OData expression ${node.type}`);
    }
  };
  const predicate = truth(ast);
  return (row) => predicate(row, mapping, new Map()) === true;
}

// ---- Query options

/** Split on a separator outside parentheses and quoted strings. */
function scanTopLevelCharacter(text, index, separator, quote, depth) {
  const char = text[index];
  if (char === "'") {
    if (quote && text[index + 1] === "'") return { quote, depth, escaped: true };
    quote = !quote;
  }
  if (quote) return { quote, depth };
  if (char === '(' || char === '[') depth++;
  if (char === ')' || char === ']') depth--;
  return { quote, depth, split: char === separator && depth === 0 };
}
export function splitTopLevel(text, separator = ',') {
  const out = [];
  let start = 0,
    depth = 0,
    quote = false;
  for (let i = 0; i < text.length; i++) {
    const state = scanTopLevelCharacter(text, i, separator, quote, depth);
    quote = state.quote;
    depth = state.depth;
    if (state.escaped) {
      i++;
      continue;
    }
    if (state.split) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
}

/** $orderby: comma-separated property [asc|desc]. */
export function parseOrderBy(text, { dialect = 'dataverse', nativeSyntax = false } = {}) {
  if (text == null || text === '') return [];
  let cursor = 0;
  return splitTopLevel(String(text)).map((spec) => {
    const offset = String(text).indexOf(spec, cursor);
    cursor = offset + spec.length;
    const match = /^([a-z_]\w*(?:\/[a-z_]\w*)*)(?:\s+(asc|desc))?$/i.exec(spec.trim());
    if (!match) {
      const plain = /^([A-Za-z_]\w*(?:\/[A-Za-z_]\w*)*)(?:[\t-\r ]+[A-Za-z_]\w*)+$/.exec(spec);
      if (nativeSyntax && plain) {
        const words = [...spec.slice(plain[1].length).matchAll(/[A-Za-z_]\w*/g)];
        const word = /^(?:asc|desc)$/i.test(words[0]?.[0] ?? '') ? words[1] : words[0];
        if (word)
          fail(
            `Syntax error at position ${offset + plain[1].length + word.index + word[0].length} in '${text}'.`,
            400,
            'InvalidQuery',
            { innerCode: '0x80060888' },
          );
      }
      unsupported(`Unsupported order ${spec}`);
    }
    if (dialect === 'dataverse' && match[1].includes('/'))
      unsupported(`Ordering by related table columns (${match[1]}) isn't supported by the Dataverse Web API.`);
    return { path: match[1].split('/'), descending: match[2]?.toLowerCase() === 'desc' };
  });
}

/** $select: comma-separated properties. */
export function parseSelect(text) {
  if (text == null || text === '' || text === '*') return null;
  return splitTopLevel(String(text)).map((item) => {
    if (!/^[A-Za-z_]\w*$/.test(item)) unsupported(`Unsupported $select item ${item}`);
    return item;
  });
}

function validateExpandOption(key, expression, dialect) {
  if (['$select', '$filter', '$orderby', '$top', '$expand'].includes(key)) return;
  if (dialect !== 'dataverse') unsupported(`Unsupported expand option ${key}`);
  if (['$levels', '$count', '$search', '$skip'].includes(key)) return;
  fail(`Term '(${expression})' is not valid in a $select or $expand expression.`, 400, 'InvalidQuery', {
    innerCode: '0x80060888',
  });
}

/** $expand: nav($select=..;$filter=..;$orderby=..;$top=..;$expand=..) */
export function parseExpand(text, depth = 0, dialect) {
  if (text == null || text === '') return [];
  if (depth > ODATA_LIMITS.expandDepth) unsupported('$expand nesting is too deep');
  return splitTopLevel(String(text)).map((spec) => {
    const reference = dialect === 'dataverse' && /^([A-Za-z_]\w*)\/(\$ref|\$count)$/.exec(spec.trim());
    if (reference) return { navigation: reference[1], ref: reference[2], expand: [] };
    const match = /^([A-Za-z_]\w*)(?:\(([\s\S]*)\))?$/.exec(spec.trim());
    if (!match) unsupported(`Malformed expand ${spec}`);
    const options = {};
    for (const pair of splitTopLevel(match[2] ?? '', ';')) {
      const at = pair.indexOf('=');
      if (at < 0) unsupported(`Malformed expand option ${pair}`);
      const key = pair.slice(0, at).trim();
      validateExpandOption(key, match[2], dialect);
      options[key] = pair.slice(at + 1).trim();
    }
    return {
      navigation: match[1],
      select: options.$select,
      filter: options.$filter,
      orderby: options.$orderby,
      top: options.$top,
      ...(options.$levels != null ? { levels: options.$levels } : {}),
      ...(options.$count != null ? { count: options.$count } : {}),
      ...(options.$skip != null ? { skip: options.$skip } : {}),
      ...(options.$search != null ? { search: options.$search } : {}),
      expand: options.$expand ? parseExpand(options.$expand, depth + 1, dialect) : [],
    };
  });
}

/** $apply: filter(...)/groupby((...),aggregate(...))/aggregate(...) */
export function parseApply(text, { dialect = 'dataverse', aliases = {} } = {}) {
  const steps = [];
  const source = String(text ?? '').trim();
  if (!source) unsupported('Empty $apply');
  const parts = splitTopLevel(source, '/');
  for (const part of parts) {
    const match = /^(filter|groupby|aggregate)\(([\s\S]*)\)$/i.exec(part);
    if (!match) unsupported(`Unsupported OData $apply transformation ${part}`);
    const kind = match[1].toLowerCase();
    const body = match[2].trim();
    if (kind === 'filter') steps.push({ kind, ast: parseODataExpression(body, { dialect, aliases }), source: body });
    else if (kind === 'aggregate') steps.push({ kind, aggregates: parseAggregates(body) });
    else {
      const groupMatch = /^\(([^()]*)\)(?:\s*,\s*aggregate\(([\s\S]*)\))?$/i.exec(body);
      if (!groupMatch) unsupported(`Unsupported OData groupby ${body}`);
      const properties = splitTopLevel(groupMatch[1]).map((item) => {
        if (!/^[A-Za-z_]\w*(?:\/[A-Za-z_]\w*)*$/.test(item)) unsupported(`Unsupported groupby property ${item}`);
        return item.split('/');
      });
      steps.push({ kind, properties, aggregates: groupMatch[2] ? parseAggregates(groupMatch[2]) : [] });
    }
  }
  return steps;
}
function parseAggregates(text) {
  return splitTopLevel(text).map((item) => {
    let match = /^\$count\s+as\s+([a-z_]\w*)$/i.exec(item);
    if (match) return { method: '$count', alias: match[1] };
    match = /^([a-z_]\w*(?:\/[a-z_]\w*)*)\s+with\s+([a-z]+)\s+as\s+([a-z_]\w*)$/i.exec(item);
    if (!match) unsupported(`Unsupported OData aggregate expression ${item}`);
    const method = match[2].toLowerCase();
    if (!ODATA_APPLY_METHODS.has(method)) unsupported(`Unsupported OData aggregate method ${match[2]}`);
    return { method, path: match[1].split('/'), alias: match[3] };
  });
}

/** Paths read by $apply (for Web API column policy). */
export function applyPaths(steps) {
  const out = [];
  for (const step of steps) {
    if (step.kind === 'filter') out.push(...expressionPaths(step.ast));
    if (step.properties) out.push(...step.properties);
    for (const aggregate of step.aggregates ?? []) if (aggregate.path) out.push(aggregate.path);
  }
  return out;
}

/** Sort rows by $orderby with Dataverse semantics and a primary-key tie breaker. */
export function sortRows(
  rows,
  specs,
  { mapping, valueOf, definition, lookupName, collation = 'CI_AI', rawChoice = false, tieBreak = true },
) {
  const keyed = rows.map((row, index) => ({
    row,
    index,
    keys: specs.map((spec) =>
      makeSortKey(valueOf(row, spec.path), { definition: definition(spec.path), rawChoice, lookupName }),
    ),
    pk: tieBreak ? makeSortKey(row?.[mapping.idColumn], { definition: { dataverseType: 'primarykey' } }) : null,
  }));
  keyed.sort((a, b) => {
    for (let i = 0; i < specs.length; i++) {
      const result = compareSortKeys(a.keys[i], b.keys[i], collation);
      if (result) return specs[i].descending ? -result : result;
    }
    if (tieBreak) {
      const result = compareSortKeys(a.pk, b.pk, collation);
      if (result) return result;
    }
    return a.index - b.index;
  });
  return keyed.map((entry) => entry.row);
}

/* NOSONAR */ function aggregateValue(aggregate, rows, ctx) {
  if (aggregate.method === '$count') return rows.length;
  const values = rows.map((row) => ctx.pathValue(row, aggregate.path)).filter((value) => !isEmpty(scalar(value)));
  const numbers = values.map((value) => Number(scalar(value))).filter(Number.isFinite);
  const definition = ctx.pathDefinition(aggregate.path),
    numericKind = fieldKind(definition),
    exact = values.some(isExactNumeric) || ['decimal', 'money'].includes(numericKind);
  let result = null;
  switch (aggregate.method) {
    case 'sum':
      result = exact ? sumNumeric(values) : numbers.reduce((a, b) => a + b, 0);
      break;
    case 'average':
      if (exact) result = averageNumeric(values);
      else result = numbers.length ? numbers.reduce((a, b) => a + b, 0) / numbers.length : null;
      break;
    case 'min':
    case 'max': {
      if (!values.length) break;
      const definition = ctx.pathDefinition(aggregate.path);
      const keyed = values.map((value) => ({ value, key: makeSortKey(value, { definition, rawChoice: true }) }));
      keyed.sort((a, b) => compareSortKeys(a.key, b.key, ctx.settings?.collation));
      const chosen = aggregate.method === 'min' ? keyed[0].value : keyed.at(-1).value;
      result = isExactNumeric(chosen) ? cloneStateData(chosen) : scalar(chosen);
      const date = typeof result === 'string' ? parseDateValue(result) : null;
      if (date && !date.dateOnly) result = new Date(date.ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
      break;
    }
  }
  return result;
}

function projectBucket(bucket, step, properties, ctx, keyOf) {
  const out = {};
  properties.forEach((segments, index) => {
    const value = bucket.values[index];
    if (!isEmpty(scalar(value))) out[keyOf(segments)] = cloneStateData(value);
  });
  for (const aggregate of step.aggregates ?? []) {
    const result = aggregateValue(aggregate, bucket.rows, ctx);
    if (result != null) out[aggregate.alias] = result;
  }
  return out;
}

function dateLikeGroupValue(properties, values, ctx) {
  return properties.some(
    (segments, index) =>
      fieldKind(ctx.pathDefinition(segments)) == null &&
      typeof values[index] === 'string' &&
      looksLikeDate(values[index]),
  );
}

function groupBuckets(properties, rows, ctx, valueOf) {
  const buckets = new Map();
  for (const row of rows) {
    const values = properties.map((segments) => valueOf(row, segments));
    if (dateLikeGroupValue(properties, values, ctx)) unsupported("groupby with datetime values isn't supported.");
    // Buckets compare under the column collation, as $filter equality does (CI_AI by default).
    const signature = JSON.stringify(values.map((value) => equalityKey(value, ctx.settings?.collation ?? 'CI_AI')));
    if (!buckets.has(signature)) buckets.set(signature, { values, rows: [] });
    buckets.get(signature).rows.push(row);
  }
  if (!properties.length && !buckets.size) buckets.set('[]', { values: [], rows: [] });
  return buckets;
}

/** Apply $apply group/aggregate steps over already permission-filtered rows. */
export function evaluateApply(steps, rows, ctx) {
  let current = rows;
  let grouped = false;
  for (const step of steps) {
    if (step.kind === 'filter') {
      if (grouped) unsupported("filter after groupby or aggregate isn't supported");
      const predicate = compileODataPredicate(step.ast, ctx.mapping, ctx);
      current = current.filter(predicate);
      continue;
    }
    if (grouped) unsupported('Only one groupby or aggregate transformation is supported');
    if (current.length > ODATA_LIMITS.aggregateRecords)
      fail('AggregateQueryRecordLimit exceeded. Cannot perform this operation.', 400, 'AggregateQueryRecordLimit', {
        innerCode: '0x8004e023',
      });
    const properties = step.properties ?? [];
    const keyOf = (segments) =>
      segments.length === 1 ? segments[0] : `${ctx.targetLogicalName(segments.slice(0, -1))}_${segments.at(-1)}`;
    const valueOf = (row, segments) => ctx.pathValue(row, segments);
    for (const segments of properties) {
      const definition = ctx.pathDefinition(segments);
      if (fieldKind(definition) === 'datetime') unsupported("groupby with datetime values isn't supported.");
    }
    const buckets = groupBuckets(properties, current, ctx, valueOf);
    current = [...buckets.values()].map((bucket) => projectBucket(bucket, step, properties, ctx, keyOf));
    grouped = true;
  }
  return { rows: current, grouped };
}
