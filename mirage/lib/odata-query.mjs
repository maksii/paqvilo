import { cloneStateData } from './state-clone.mjs';
// OData query parsing and evaluation for the local Dataverse store.
// Dialect "dataverse" accepts only what the Dataverse Web API documents;
// dialect "extended" keeps the simulator's internal convenience functions
// (tolower, length, OData 4.01 "in") for plugin predicates and admin reads.
import { DataError } from './data-error.mjs';
import { conditionTree, readNativeFilter } from './dataverse-filter-reader.mjs';
import { looseDateTime, parameterDateTime, parseGuidText } from './dataverse-filter-values.mjs';
import {
  isExactNumeric,
  lastDecimalParts,
  parseNumericLiteral,
  roundNumeric,
  sumNumeric,
  averageNumeric,
} from './exact-numeric.mjs';
import { distinctValues, extremeAggregate, numericAggregate } from './dataverse-aggregates.mjs';
import {
  filterWithJoinedHierarchy,
  hierarchyInTestError,
  joinedHierarchyFunction,
  joinNarrowsExpression,
} from './hierarchy-query.mjs';
import { CRM_FUNCTIONS, choicesEqual, compileOperator, stringFunctionMatcher } from './dataverse-conditions.mjs';
import {
  compareForFilter,
  compareSortKeys,
  edmFamily,
  edmOfColumn,
  edmOfLiteral,
  equalityKey,
  fieldKind,
  heldByColumn,
  isColumnText,
  lastGuidKey,
  looksLikeDate,
  lookupColumnValue,
  makeSortKey,
  own,
  parseDateValue,
  scalar,
  valuesEqual,
  textListMatcher,
  MANAGED_MEMBERS,
  isManagedProperty,
} from './dataverse-values.mjs';

export const ODATA_LIMITS = Object.freeze({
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
    String.raw`(?<time>\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?![\w:]))`,
    String.raw`(?<number>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[mMdDfFlL]?(?![\w]))`,
    String.raw`(?<alias>@[A-Za-z_]\w*)`,
    String.raw`(?<ident>[A-Za-z_$][\w$]*(?:\.[A-Za-z_][\w]*)*)`,
    String.raw`(?<punct>[()/,:=\[\]])`,
  ].join('|'),
  'y',
);
function tokenize(source) {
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
    if (!match) unsupported(`Unsupported OData filter near ${text.slice(index, index + 50)}`);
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
export function checkOperandTypes(node, columnDefinition) {
  const typeOf = (side) => {
    if (side.type === 'path')
      return side.segments.length === 1 ? edmOfColumn(columnDefinition(side.segments[0])) : null;
    if (side.type === 'literal') return edmOfLiteral(side);
    return null;
  };
  const visit = (n) => {
    if (!n || typeof n !== 'object' || n.type === 'lambda') return;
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

// A text function compared with true or false, or null for any other comparison. The service ignores what the function is
// compared with, `eq false` and `ne true` included (recorded for the Dataverse and the portal Web API). In the filter rows of a
// flow trigger (counts) the comparison holds, on either side.
function textFunctionCondition(op, left, right, counts) {
  if (!counts) return left.type === 'string' && right.kind === 'boolean' ? left : null;
  const [call, literal] = left.type === 'string' ? [left, right] : [right, left];
  if (call.type !== 'string' || literal.kind !== 'boolean' || !['eq', 'ne'].includes(op)) return null;
  return literal.value === (op === 'eq') ? call : { type: 'not', operand: call };
}
/**
 * Parse an OData expression into an AST.
 * strictEdm (Dataverse Web API records only; default off, so portal and flow readers are unchanged): the
 * simulator's extended functions answer 501 "isn't supported", and comparisons between operand types that can
 * never match fail statically (0x80060888) before any row is read. columnDefinition(name) gives column metadata.
 * extendedFunctionsNotImplemented: the extended functions answer that 501 without strictEdm's operand typing (portal).
 * textFunctionsCompare: a text function compared with true or false is that comparison (the filter rows of a flow trigger).
 */
export function parseODataExpression(
  source,
  {
    dialect = 'dataverse',
    aliases = {},
    rejectNotOnQueryFunctions = false,
    strictEdm = false,
    extendedFunctionsNotImplemented = false,
    columnDefinition = () => null,
    nativeSyntax = false,
    boundTree = false,
    textFunctionsCompare = false,
  } = {},
) {
  if (nativeSyntax) {
    const tree = readNativeFilter(source, { aliases, limits: ODATA_LIMITS });
    return boundTree ? tree : conditionTree(tree);
  }
  const tokens = tokenize(source);
  let pos = 0;
  let conditions = 0;
  let nestingDepth = 0;
  const word = (value) => String(value).toLowerCase();
  const peek = (offset = 0) => tokens[pos + offset];
  const peekWord = (offset = 0) => {
    const token = peek(offset);
    return token?.kind === 'ident' ? word(token.value) : token?.value;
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
      if (['any', 'all'].includes(word(next)) && peek(2)?.value === '(') break;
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
  // The arguments of a function call up to its closing parenthesis.
  const functionArguments = () => {
    const args = [];
    if (peek()?.value === ')') return args;
    for (;;) {
      args.push(nested(or));
      if (peek()?.value !== ',') break;
      take();
    }
    return args;
  };
  const regularFunctionCall = (name) => {
    const lower = word(name);
    const args = functionArguments();
    expect(')');
    if (ODATA_STRING_FUNCTIONS.has(lower)) {
      if (args.length !== 2) unsupported(`The function ${name} requires two arguments`);
      conditions++;
      return { type: 'string', name: lower, args };
    }
    if (dialect === 'extended' && ODATA_EXTENDED_FUNCTIONS.has(lower)) return { type: 'call', name: lower, args };
    if ((strictEdm || extendedFunctionsNotImplemented) && ODATA_EXTENDED_FUNCTIONS.has(lower))
      fail(`The "${name}" function isn't supported.`, 501, 'UnsupportedQueryFunction', { functionRefusal: true });
    unsupported(`Unsupported OData function ${name}`);
  };
  const functionCall = (name) => {
    expect('(');
    return /^microsoft\.dynamics\.crm\./i.test(name) ? crmFunctionCall(name) : regularFunctionCall(name);
  };
  const identifierPrimary = (token) => {
    const lower = word(token.value);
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
    if (peek()?.value === '/' && ['any', 'all'].includes(word(peek(1)?.value))) {
      conditions++;
      return lambda(segments);
    }
    return { type: 'path', segments };
  };
  const primary = () => {
    const token = peek();
    if (!token) unsupported('Incomplete OData filter');
    if (token.value === '(') {
      take();
      const expression = nested(or);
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
    if (token.kind === 'time') {
      take();
      return { type: 'literal', kind: 'time', value: token.value };
    }
    if (token.kind === 'ident') return identifierPrimary(token);
    unsupported(`Unsupported OData syntax near ${token.value}`);
  };
  const unary = () => {
    if (peekWord() === 'not') {
      take();
      const operand = nested(unary);
      // Dataverse rejects negated query functions; the Dataverse records layer opts in.
      if (rejectNotOnQueryFunctions && operand.type === 'crm') negatedFunction();
      return { type: 'not', operand };
    }
    return primary();
  };
  const negatedFunction = () =>
    fail('Not operator along with the Custom Named Condition operators is not allowed', 405, 'InvalidQuery', {
      httpStatus: 405,
      innerCode: '0x80060888',
    });
  const compare = () => {
    const left = unary();
    const op = peekWord();
    if (ODATA_COMPARISON.has(op)) {
      take();
      conditions++;
      const right = unary();
      const asked = dialect === 'dataverse' ? textFunctionCondition(op, left, right, textFunctionsCompare) : null;
      return asked ?? { type: 'compare', op, left, right };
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
    unsupported(
      `Unsupported OData syntax: ${tokens
        .slice(pos)
        .map((t) => t.value)
        .join(' ')}`,
    );
  }
  if (strictEdm) checkOperandTypes(result, columnDefinition);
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
      } else if (head !== '$it') out.push([...prefix, ...node.segments]);
      else if (rest.length) out.push([...prefix, ...rest]);
      return;
    }
    case 'lambda': {
      const [head, ...rest] = node.path;
      const base = scope.has(head)
        ? [...scope.get(head), ...rest]
        : [...prefix, ...(head === '$it' ? rest : node.path)];
      out.push(base);
      if (node.parent) visitExpressionPaths(node.parent, prefix, scope, out);
      if (node.body) visitExpressionPaths(node.body, prefix, new Map([...scope, [node.variable, base]]), out);
      return;
    }
    case 'crm': {
      const name = node.params.PropertyName;
      if (name?.type === 'literal' && typeof name.value === 'string')
        out.push([...(scope.get(node.variable) ?? prefix), ...String(name.value).split('/')]);
      return;
    }
    default:
      for (const key of ['left', 'right', 'operand', 'body', 'target', 'parent'])
        if (node[key]) visitExpressionPaths(node[key], prefix, scope, out);
      for (const list of [node.args, node.values])
        if (Array.isArray(list)) for (const item of list) visitExpressionPaths(item, prefix, scope, out);
  }
}

/** The PropertyName of every query function of an expression, in request order. */
export const queryFunctionColumns = (ast) =>
  queryFunctions(ast).flatMap(({ column, path }) => (path.length ? [] : [column]));
/** Every query function's column with the collection navigation of the lambda variable it is called on. */
export function queryFunctions(ast, scope = new Map(), out = []) {
  if (!ast || typeof ast !== 'object') return out;
  if (ast.type === 'crm') {
    const name = ast.params.PropertyName;
    if (name?.type === 'literal' && (typeof name.value === 'string' || ast.inputs))
      out.push({ column: name.value, path: scope.get(ast.variable) ?? [] });
    return out;
  }
  if (ast.type === 'lambda') {
    const [head, ...rest] = ast.path;
    const path = scope.has(head) ? [...scope.get(head), ...rest] : ast.path;
    return queryFunctions(ast.body, new Map([...scope, [ast.variable, path]]), out);
  }
  for (const key of ['left', 'right', 'operand']) queryFunctions(ast[key], scope, out);
  return out;
}

/** Every property path a filter of the native reader names, and every one its conditions read. */
export const nativeExpressionPaths = (tree) => [...expressionPaths(tree), ...expressionPaths(conditionTree(tree))];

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
// `ishidden/Value`: the platform compares the flag of a managed property column, whatever the member named.
const isManagedFlag = (ctx, mapping, column, rest) =>
  ctx.dialect === 'dataverse' &&
  rest.length === 1 &&
  MANAGED_MEMBERS.has(rest[0]) &&
  isManagedProperty(ctx.definition(mapping.logicalName, column));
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

/** The any and all lambdas of an expression, without those inside another one. */
export function outerLambdas(node) {
  if (node.type === 'lambda') return [node];
  return [node.left, node.right, node.operand, ...(node.args ?? []), ...(node.values ?? [])].flatMap((part) =>
    part?.type ? outerLambdas(part) : [],
  );
}

// A direct Dataverse read runs a filter with one hierarchy function as a join (hierarchy-query.mjs), unless an $expand of a
// lookup joins another table (ctx.joinsTables).
function joinedHierarchyFilter(ast, mapping, ctx) {
  const joined = ctx.nativeQuery && !ctx.joinsTables ? joinedHierarchyFunction(ast) : null;
  if (!joined) return ast;
  if (joinNarrowsExpression(ast, joined))
    ctx.reportHierarchyJoin?.({
      table: mapping.logicalName,
      column: joined.params.PropertyName?.value ?? mapping.idColumn,
      operator: joined.operator ?? joined.name,
    });
  return filterWithJoinedHierarchy(ast, joined);
}

// A code lookup often names the same column once per code. Resolve and fold it once per row.
// Keep mixed predicates, navigations and non-text columns on their ordinary comparison paths.
function textAlternatives(node) {
  const literals = [];
  let column;
  const collect = (part) => {
    if (part.type === 'or') return collect(part.right) && collect(part.left);
    if (part.type !== 'compare' || part.op !== 'eq' || part.left.type !== 'path' || part.left.segments.length !== 1)
      return false;
    column ??= part.left.segments[0];
    if (column !== part.left.segments[0] || part.right.type !== 'literal' || part.right.kind !== 'string') return false;
    literals.push(part.right.value);
    return true;
  };
  return collect(node) ? { column, literals } : null;
}

/**
 * Compile an AST into a predicate over store rows.
 * ctx: { mapping, navigate(mapping,row,name) -> {mapping,value,many}, definition(logical,attr), identity, settings, now,
 *        hiddenColumn?(mapping,attr) -> (row) => whether column security hides it, or null,
 *        uncheckedLambdas?, readableLambdas?, readableRow?(row) (lambda-permissions.mjs) }
 */
export function compileODataPredicate(ast, mapping, ctx) {
  const settings = ctx.settings ?? {};
  const options = (definition) => ({
    kind: fieldKind(definition) ?? undefined,
    collation: settings.collation ?? 'CI_AI',
    timeZoneOffsetMinutes: Number(settings.timeZoneOffsetMinutes ?? 0),
  });
  // A predicate reads one version of a column. Cache its definition and visibility test, never a row's result.
  const columns = new Map();
  const columnInfo = (table, name) => {
    if (!columns.has(table.logicalName)) columns.set(table.logicalName, new Map());
    const fields = columns.get(table.logicalName);
    if (!fields.has(name))
      fields.set(name, {
        definition: ctx.definition(table.logicalName, name),
        hidden: ctx.hiddenColumn?.(table, name),
      });
    return fields.get(name);
  };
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
      if (currentRow == null)
        return {
          value: undefined,
          definition: ctx.definition(currentMapping.logicalName, head),
          unjoined: true,
          hidden: ctx.nativeQuery === true && scope.size > 0 && ctx.hiddenColumn?.(currentMapping, head)?.({}) === true,
        };
    }
    if (currentRow == null) return { value: undefined, definition: null };
    const nav = (ctx.relationships?.(currentMapping) ?? currentMapping.relationships)?.[head];
    if (nav && !own(currentRow, head)) {
      const navigation = ctx.navigate(currentMapping, currentRow, head);
      if (navigation?.many)
        unsupported(`Collection-valued navigation property ${head} can only be filtered with any or all.`);
      // A single-valued navigation compares by the related record's key.
      const target = navigation?.value;
      // Behind another navigation the last one is joined as well, so `eq null` never meets a row without it (live open17 r.238).
      if (ctx.nativeQuery && depth && target == null)
        return { value: undefined, definition: { dataverseType: 'lookup' }, unjoined: true };
      return {
        value: target == null ? null : target[navigation.mapping.idColumn],
        definition: { dataverseType: 'lookup' },
      };
    }
    const { definition, hidden: hides } = columnInfo(currentMapping, head);
    const hidden = hides?.(currentRow) === true;
    // A direct Dataverse read asks a condition through a lookup of the related row. One whose column is hidden from the caller
    // meets none, as if there were no related row: `ne` and a negated condition take every row, whatever the value (recorded
    // 2026-12-23, four runs). The row's own hidden column stays unknown, and so does a lookup inside any and all.
    if (hidden && ctx.nativeQuery && depth && scope.size === 0) return { value: undefined, definition, unjoined: true };
    return { value: columnValue(currentRow, head), definition, hidden };
  };
  const lambdaNavigation = (node) =>
    node.body && ctx.uncheckedLambdas?.has(node) ? ctx.navigateUnchecked : ctx.navigate;
  const collection = (segments, row, rowMapping, scope, navigateLast) => {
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
    const navigation = navigateLast(currentMapping, currentRow, head);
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
  // A Dataverse filter over a lookup's columns asks for a related row that meets the condition, so a row without one never
  // meets it (`parent/name eq null` included), and always meets its negation (`ne`, `not`).
  // Text the native reader compares with a date or a GUID column is read as one.
  // A decimal parameter holds ten places (live q17w filter.94).
  // `kind`: the fieldKind of the column's definition, which a comparison reads once per row.
  const typedText = (side, value, kind) => {
    if (side.kind === 'number' && kind === 'decimal' && /^[+-]?\d+\.\d{11,}$/.test(String(value?.value ?? value)))
      return roundNumeric(value, 10);
    if (side.kind !== 'string') return value;
    if (kind === 'guid' || kind === 'lookup') return parseGuidText(value) ?? value;
    return kind === 'date' || kind === 'datetime' ? (looseDateTime(value, ctx.now ?? Date.now()) ?? value) : value;
  };
  const joined = (resolved) => !(ctx.nativeQuery && resolved?.unjoined);
  // Dataverse makes a condition of a comparison or a function only: a bare Boolean column, a Boolean literal and their
  // negations add none, so they leave the other conditions as they are.
  const conditionless = (node) =>
    ctx.nativeQuery === true &&
    (node.type === 'path' ||
      node.type === 'literal' ||
      (node.type === 'not' && conditionless(node.operand)) ||
      (node.type === 'compare' && [node.left, node.right].some((side) => side.type === 'not')) ||
      (['and', 'or'].includes(node.type) && conditionless(node.left) && conditionless(node.right)));
  // Only the root row has the mapping known here. Lambda bodies can use the same name for another column.
  const textFilter = (node) => {
    const group = textAlternatives(node);
    if (!group) return null;
    const { column, literals } = group;
    const { definition, hidden } = columnInfo(mapping, column);
    if (fieldKind(definition) !== 'string') return null;
    if ((ctx.relationships?.(mapping) ?? mapping.relationships)?.[column]) return null;
    const matches = textListMatcher(literals, settings.collation);
    return (row) => {
      if (hidden?.(row) === true) return null;
      const value = columnValue(row, column);
      if (isEmpty(scalar(value))) return ctx.odataNullEquality ? false : null;
      return matches(value);
    };
  };
  const truth = (node) => {
    if (conditionless(node)) return () => true;
    if (['and', 'or'].includes(node.type)) {
      if (conditionless(node.left)) return truth(node.right);
      if (conditionless(node.right)) return truth(node.left);
    }
    const fn = compile(node);
    return ['path', 'literal', 'call'].includes(node.type) ? (row, m, s) => truthOf(fn(row, m, s)) : fn;
  };
  // Whether a condition reads a hidden column of the row, inside a function call or a nested lambda included.
  const readsHidden = (node) => {
    if (node.type === 'path')
      return (row, rowMapping, scope) => resolvePath(node.segments, row, rowMapping, scope).hidden === true;
    if (node.type === 'crm') {
      const segments = [
        ...(node.variable ? [node.variable] : []),
        ...String(node.params.PropertyName.value).split('/'),
      ];
      return readsHidden({ type: 'path', segments });
    }
    if (node.type === 'lambda') {
      const body = node.body ? readsHidden(node.body) : () => false;
      return (row, rowMapping, scope) => {
        const { rows, mapping: target } = collection(node.path, row, rowMapping, scope, lambdaNavigation(node));
        return rows.some((item) =>
          body(item, target, new Map([...scope, [node.variable, { row: item, mapping: target }]])),
        );
      };
    }
    const parts = [node.left, node.right, node.operand, ...(node.args ?? []), ...(node.values ?? [])]
      .filter((part) => part?.type)
      .map(readsHidden);
    return (row, rowMapping, scope) => parts.some((part) => part(row, rowMapping, scope));
  };
  // A condition on a column that column security hides from the caller is unknown, `eq null`, `ne` and a negated condition
  // included, so no row matches it; another branch of an `or` still can.
  const compile = (node) => {
    const condition = compileNode(node);
    // A string function taking a path already resolves both the value and its visibility in one step.
    if (node.type === 'string' && node.args[0].type === 'path') return condition;
    if (!ctx.hiddenColumn || !['compare', 'in', 'string', 'crm'].includes(node.type)) return condition;
    const hidden = readsHidden(node);
    return (row, rowMapping, scope) => (hidden(row, rowMapping, scope) ? null : condition(row, rowMapping, scope));
  };
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const compileNode = (node) => {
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
        // The side that is a literal is the same text for every row: its GUID key is read once (lastGuidKey).
        const storedGuidKey = node.left.type === 'literal' ? lastGuidKey() : undefined,
          literalGuidKey = node.right.type === 'literal' ? lastGuidKey() : undefined;
        // So is its exact number, where the column is a decimal (lastDecimalParts).
        const storedDecimalParts = node.left.type === 'literal' ? lastDecimalParts() : undefined,
          literalDecimalParts = node.right.type === 'literal' ? lastDecimalParts() : undefined;
        /* NOSONAR */ return (row, rowMapping, scope) => {
          // The fieldKind of the compared column's definition, read once for the row.
          let kind = null;
          // The kind of its own column for an operand that is a column's value: one that its column cannot hold compares
          // with nothing (heldByColumn). The other operand, a literal or a computed value, is read as it is.
          let storedColumnKind = null,
            literalColumnKind = null;
          let x, y;
          if (pathSide) {
            const resolvedLeft =
              node.left.type === 'path' ? resolvePath(node.left.segments, row, rowMapping, scope) : null;
            const resolvedRight =
              node.right.type === 'path' ? resolvePath(node.right.segments, row, rowMapping, scope) : null;
            x = resolvedLeft ? resolvedLeft.value : left(row, rowMapping, scope);
            y = resolvedRight ? resolvedRight.value : right(row, rowMapping, scope);
            kind = fieldKind(resolvedLeft?.definition ?? resolvedRight?.definition ?? null);
            if (resolvedLeft) storedColumnKind = resolvedRight ? fieldKind(resolvedLeft.definition) : kind;
            if (resolvedRight) literalColumnKind = resolvedLeft ? fieldKind(resolvedRight.definition) : kind;
            if (ctx.nativeQuery) {
              x = typedText(node.left, x, kind);
              y = typedText(node.right, y, kind);
            }
            if (!joined(resolvedLeft) || !joined(resolvedRight)) return node.op === 'ne';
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
          // A multi-select choice is compared with itself, whatever column is named (live open51 filter.7, filter.9).
          if (
            ctx.odataNullEquality &&
            kind === 'multichoice' &&
            node.left.type === 'path' &&
            node.right.type === 'path'
          )
            return node.op === 'ne' ? leftNull : !leftNull;
          // Two columns without a value are not equal, as the database compares them, and `ne` takes every row without the
          // first one; an empty second one is unknown (live q17 condition.771, open17 r.127, r.128, r.138, q17w filter.66).
          if (
            ctx.odataNullEquality &&
            leftNull !== rightNull &&
            node.left.type === 'path' &&
            node.right.type === 'path'
          )
            return node.op === 'ne' && leftNull ? true : null;
          if (ctx.odataNullEquality && (leftNull || rightNull) && ['eq', 'ne'].includes(node.op))
            return node.op === 'ne';
          // The portal Web API answers a text column `ne` a text literal with the rows whose column is null as well.
          if (
            ctx.textInequalityMatchesNull &&
            node.op === 'ne' &&
            (node.left.type === 'literal' || node.right.type === 'literal') &&
            (leftNull || rightNull) &&
            pathSide?.segments.length === 1 &&
            !scope.has(pathSide.segments[0]) &&
            kind === 'string' &&
            ctx.textInequalityMatchesNull(rowMapping, row, pathSide.segments[0])
          )
            return true;
          // SQL semantics: a comparison with a null operand is unknown, so neither it
          // nor its negation matches.
          if (leftNull || rightNull) return null;
          if (kind === 'multichoice' && ['eq', 'ne'].includes(node.op))
            return choicesEqual(x, y) === (node.op === 'eq');
          const opts = {
            kind: kind ?? undefined,
            collation: settings.collation ?? 'CI_AI',
            timeZoneOffsetMinutes: Number(settings.timeZoneOffsetMinutes ?? 0),
            storedGuidKey,
            literalGuidKey,
            storedDecimalParts,
            literalDecimalParts,
            storedColumnKind,
            literalColumnKind,
          };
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
          // A column is read with its definition: the list is compared without the column's type, and a stored value that
          // the column cannot hold still matches nothing (heldByColumn). Text that only the column's type reads is
          // compared by that type, as `eq` compares it (isColumnText).
          const resolved = node.left.type === 'path' ? resolvePath(node.left.segments, row, m, s) : null;
          const x = resolved ? resolved.value : left(row, m, s);
          if (isEmpty(scalar(x))) return null;
          const kind = resolved ? fieldKind(resolved.definition) : null;
          if (resolved && !heldByColumn(kind, scalar(x))) return false;
          const typed = options(resolved && isColumnText(kind, x) ? resolved.definition : null);
          return values.some((value) => valuesEqual(x, value(row, m, s), typed));
        };
      }
      case 'string': {
        const [subject, pattern] = node.args;
        const subjectFn = compile(subject);
        if (pattern.type !== 'literal' || typeof pattern.value !== 'string')
          unsupported(`The second argument of ${node.name} must be a string literal`);
        const matcher = stringFunctionMatcher(node.name, pattern.value, settings.collation ?? 'CI_AI');
        return (row, m, s) => {
          const resolved = subject.type === 'path' ? resolvePath(subject.segments, row, m, s) : null;
          if (resolved?.hidden === true) return null;
          if (resolved && !joined(resolved)) return false;
          const value = resolved ? resolved.value : subjectFn(row, m, s);
          // A negated text condition takes the rows without a value.
          if (isEmpty(value)) return ctx.nativeQuery || ctx.negatedTextMatchesNull ? false : null;
          return matcher(value, resolved?.definition);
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
        if (spec.recordFilterOnly && ctx.identity?.dataverse)
          fail(
            `The condition operator ${node.name} is being used in the wrong context. It can only be used in RecordFilters.`,
            400,
            'InvalidQuery',
            { innerCode: '0x80041120' },
          );
        if (spec.unsupported)
          unsupported(`Dataverse query function ${node.name} is not supported locally: ${spec.unsupported}.`);
        const segments = [...(node.variable ? [node.variable] : []), ...String(name.value).split('/')];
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
          // No value, rather than a list without one, matches no row, whichever way the list is asked.
          if (node.inputs && node.shape === 'list' && values.includes(null)) return false;
          if (!cache.has(key))
            cache.set(
              key,
              compileOperator(node.operator, {
                attribute: segments.join('/'),
                values:
                  node.inputs && fieldKind(resolved.definition) === 'datetime'
                    ? values.map((value) => parameterDateTime(value, ctx.now))
                    : values,
                definition: resolved.definition,
                identity: ctx.identity,
                settings,
                now: ctx.now,
                table: rowMapping.logicalName,
              }),
            );
          if (!joined(resolved)) return false;
          const result = cache.get(key)(resolved.value);
          // A null column is unknown for every operator except the null tests.
          if (!result && isEmpty(scalar(resolved.value)) && node.operator !== 'null' && node.operator !== 'not-null')
            return null;
          return Boolean(result);
        };
      }
      case 'lambda': {
        boundPath(node.path);
        if (ctx.nativeQuery && node.body && joinedHierarchyFunction(node.body, node.variable))
          throw hierarchyInTestError(node.kind);
        const body = node.body ? truth(node.body) : null;
        // Read over every related row, also those that the visitor may not read (lambda-permissions.mjs).
        const navigateLast = lambdaNavigation(node);
        // A direct Dataverse read asks whether a related row meets the condition, so any and all are never unknown (recorded
        // 2026-12-23, two runs): a row with a stored null does not meet it and fails all, and one whose column is hidden from
        // the caller neither meets nor fails it. A lambda in a lambda is not recorded and stays unknown.
        const settles = ctx.nativeQuery && node.body && !outerLambdas(node.body).length;
        const hidden = settles && ctx.hiddenColumn ? readsHidden(node.body) : null;
        // any: true if one item is true; all: false if one item is false; else
        // unknown when an item is unknown.
        const decisive = node.kind === 'any';
        // The portal Web API reads all as at least one related row and no row that fails (hosted session F1, API-02b,
        // two runs: all(c: c/tag eq 'x') left out every item without children); OData's all is true over none. A direct
        // Dataverse read leaves such a row out of `not all` as well (recorded 2026-12-23, two runs).
        let overNone = !decisive && !ctx.lambdaAllNeedsRows;
        if (!decisive && ctx.nativeQuery) overNone = null;
        return (row, rowMapping, scope) => {
          const { rows, mapping: targetMapping } = collection(node.path, row, rowMapping, scope, navigateLast);
          if (!body) return rows.length > 0;
          if (rows.length === 0) return overNone;
          const scopeOf = (item) => new Map([...scope, [node.variable, { row: item, mapping: targetMapping }]]);
          let unknown = false;
          for (const item of rows) {
            const inner = scopeOf(item);
            const value = body(item, targetMapping, inner);
            if (value === decisive) return decisive;
            if (value != null) continue;
            if (!settles || scope.size > 0) unknown = true;
            else if (!decisive && !hidden?.(item, targetMapping, inner)) return false;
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
  const root = joinedHierarchyFilter(ast, mapping, ctx);
  const predicate = (root.type === 'or' ? textFilter(root) : null) ?? truth(root);
  const readable = ctx.readableLambdas ?? [];
  // Each lambda makes its own scope by copying this empty one.
  const scope = new Map();
  return (row) =>
    predicate(row, mapping, scope) === true &&
    ctx.readableRow?.(row) !== false &&
    readable.every(({ path }) => collection(path, row, mapping, scope, ctx.navigate).rows.length > 0);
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

// An order that starts with a parameter alias: the alias's column with the order's own direction.
function aliasedOrderSpec(spec, alias, aliases) {
  const named = aliases[alias]?.trim();
  if (!named)
    fail('Order By Property must be of type EdmProperty', 405, 'InvalidQuery', {
      httpStatus: 405,
      innerCode: '0x80060888',
    });
  const extra = /^[A-Za-z_]\w*(?:\/[A-Za-z_]\w*)*\s+\S+/.exec(named);
  if (extra)
    fail(`Syntax error at position ${extra[0].length} in '${named}'.`, 400, 'InvalidQuery', {
      innerCode: '0x80060888',
    });
  return named + spec.slice(alias.length);
}

// The fault of an order that is not a property path with an optional direction.
function refuseOrderSpec(spec, text, offset, nativeSyntax) {
  const plain = /^([A-Za-z_]\w*(?:\/[A-Za-z_]\w*)*)(?:[\t-\r ]+[A-Za-z_]\w*)+$/.exec(spec);
  if (nativeSyntax && plain) {
    const words = [...spec.slice(plain[1].length).matchAll(/[A-Za-z_]\w*/g)];
    const word = /^(?:asc|desc)$/.test(words[0]?.[0] ?? '') ? words[1] : words[0];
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

/** $orderby: comma-separated property [asc|desc]. */
// relatedOrder: an order through a single-valued navigation is read (the portal Web API, dec17-portal
// spare-more2-a-1797640261018 and spare-more2-b-1797640448536 expand-non-navigation:orderby-path:
// $orderby=<lookup navigation>/<column> answered 200).
export function parseOrderBy(
  text,
  { dialect = 'dataverse', nativeSyntax = false, aliases = {}, relatedOrder = false } = {},
) {
  if (text == null || text === '') return [];
  let cursor = 0;
  return splitTopLevel(String(text)).map((spec) => {
    const offset = String(text).indexOf(spec, cursor);
    cursor = offset + spec.length;
    // A parameter alias names a column; the direction stays with the order itself.
    const alias = nativeSyntax ? /^(@\w+)(?=\s|$)/.exec(spec)?.[1] : null;
    if (alias) spec = aliasedOrderSpec(spec, alias, aliases);
    const match = (
      nativeSyntax
        ? /^(?:\$it\/)?([A-Za-z_]\w*(?:\/[A-Za-z_]\w*)*)(?:\s+(asc|desc))?$/
        : /^([a-z_]\w*(?:\/[a-z_]\w*)*)(?:\s+(asc|desc))?$/i
    ).exec(spec.trim());
    if (!match) refuseOrderSpec(spec, text, offset, nativeSyntax);
    if (dialect === 'dataverse' && !nativeSyntax && !relatedOrder && match[1].includes('/'))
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

// One request reads the same expansion during validation, authorization and formatting. Keep
// only the last syntax tree, never bound relationships or permissions. A translated URL can
// replace or drop $expand, so compare its text at each use and parse at the original call site.
export function createExpandParser(dialect) {
  let previous;
  return (text) => {
    if (text == null || text === '') return [];
    if (previous?.text !== text) previous = { text, items: parseExpand(text, 0, dialect) };
    return previous.items;
  };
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
    const parsed = {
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
    // The options in the order the request wrote them (an expanded collection's nextLink repeats that order).
    Object.defineProperty(parsed, 'optionOrder', { value: Object.keys(options).map((key) => key.slice(1)) });
    return parsed;
  });
}

/** $apply: filter(...)/groupby((...),aggregate(...))/aggregate(...) */
export function parseApply(text, { dialect = 'dataverse', aliases = {}, nativeSyntax = false } = {}) {
  const steps = [];
  const source = String(text ?? '').trim();
  if (!source) unsupported('Empty $apply');
  const parts = splitTopLevel(source, '/');
  for (const part of parts) {
    const match = /^(filter|groupby|aggregate)\(([\s\S]*)\)$/i.exec(part);
    if (!match && nativeSyntax && !/^(?:filter|groupby|aggregate|compute|expand)\b/.test(part))
      fail(
        `'aggregate|filter|groupby|compute|expand' expected at position ${source.indexOf(part)} in '${source}'.`,
        400,
        'InvalidQuery',
        { innerCode: '0x80060888' },
      );
    if (!match) unsupported(`Unsupported OData $apply transformation ${part}`);
    const kind = match[1].toLowerCase();
    const body = match[2].trim();
    if (kind === 'filter')
      steps.push({
        kind,
        ast: parseODataExpression(body, { dialect, aliases, nativeSyntax, boundTree: nativeSyntax }),
        source: body,
      });
    else if (kind === 'aggregate') steps.push({ kind, aggregates: parseAggregates(body, nativeSyntax && source) });
    else steps.push(groupByStep(kind, body, source, nativeSyntax));
  }
  return steps;
}
// One groupby((properties),aggregate(...)) transformation.
function groupByStep(kind, body, source, nativeSyntax) {
  // A function is no grouping expression: the native reader stops after it.
  const called = nativeSyntax && /^\(\s*(?:[\w/]+\s*,\s*)*[A-Za-z_]\w*\([^()]*\)/.exec(body);
  if (called)
    fail(
      `Expression expected at position ${source.indexOf(body) + called[0].length} in '${source}'.`,
      400,
      'InvalidQuery',
      { innerCode: '0x80060888' },
    );
  const groupMatch = /^\(([^()]*)\)(?:\s*,\s*aggregate\(([\s\S]*)\))?$/i.exec(body);
  if (!groupMatch) unsupported(`Unsupported OData groupby ${body}`);
  const properties = splitTopLevel(groupMatch[1]).map((item) => {
    if (!/^[A-Za-z_]\w*(?:\/[A-Za-z_]\w*)*$/.test(item)) unsupported(`Unsupported groupby property ${item}`);
    return item.split('/');
  });
  return {
    kind,
    properties,
    aggregates: groupMatch[2] ? parseAggregates(groupMatch[2], nativeSyntax && source) : [],
  };
}
// native: the whole $apply text of a direct Dataverse request, whose parser names the position of an unknown method.
function parseAggregates(text, native) {
  return splitTopLevel(text).map((item) => {
    let match = /^\$count\s+as\s+([a-z_]\w*)$/i.exec(item);
    if (match) return { method: '$count', alias: match[1] };
    match = /^([a-z_]\w*(?:\/[a-z_]\w*)*)\s+with\s+([a-z]+)\s+as\s+([a-z_]\w*)$/i.exec(item);
    if (!match) unsupported(`Unsupported OData aggregate expression ${item}`);
    const method = match[2].toLowerCase();
    if (native && method !== 'countdistinct' && !ODATA_APPLY_METHODS.has(method)) {
      const at = native.indexOf(item) + item.indexOf(match[2], item.search(/\swith\s/i));
      throw new DataError(`Unrecognized with '${match[2]}' at '${at}' in '${native}'.`, 400, 'UnsupportedQuery', {
        innerCode: '0x80060888',
      });
    }
    if (!native && !ODATA_APPLY_METHODS.has(method)) unsupported(`Unsupported OData aggregate method ${match[2]}`);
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

// A definition is derived from the table's whole metadata, so a query resolves each path once, not once per row. The first
// row that needs it asks, so a query without rows adds no metadata check.
function oncePerPath(definitionOf) {
  const known = new Map();
  return (path) => {
    const name = path.join('/');
    if (!known.has(name)) known.set(name, definitionOf(path));
    return known.get(name);
  };
}

/** Sort rows by $orderby with Dataverse semantics and a primary-key tie breaker. */
export function sortRows(
  rows,
  specs,
  { mapping, valueOf, definition, lookupName, collation = 'CI_AI', rawChoice = false, tieBreak = true },
) {
  const definitionOf = oncePerPath(definition);
  const keyed = rows.map((row, index) => ({
    row,
    index,
    keys: specs.map((spec) =>
      makeSortKey(valueOf(row, spec.path), { definition: definitionOf(spec.path), rawChoice, lookupName }),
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

// Stable ordering picks the first of equal minima and the last of equal maxima.
function aggregateExtreme(method, values, definition, ctx) {
  if (!values.length) return null;
  const options = { definition, rawChoice: true };
  const minimum = method === 'min';
  let chosen = values[0];
  let best = makeSortKey(chosen, options);
  for (let i = 1; i < values.length; i++) {
    const key = makeSortKey(values[i], options);
    const order = compareSortKeys(key, best, ctx.settings?.collation);
    if (minimum ? order < 0 : order >= 0) {
      chosen = values[i];
      best = key;
    }
  }
  let result = isExactNumeric(chosen) ? cloneStateData(chosen) : scalar(chosen);
  const date = typeof result === 'string' ? parseDateValue(result) : null;
  if (date && !date.dateOnly) result = new Date(date.ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return ctx.nativeQuery ? extremeAggregate(result, definition) : result;
}

function aggregateValue(aggregate, rows, ctx) {
  if (aggregate.method === '$count') return rows.length;
  const values = rows.map((row) => ctx.pathValue(row, aggregate.path)).filter((value) => !isEmpty(scalar(value)));
  if (aggregate.method === 'countdistinct') return distinctValues(values, ctx.settings?.collation).length;
  // The page of a direct read answers 0 for a whole number without a value (dataverse-records.mjs nativeApplyPage).
  if (ctx.nativeQuery && !values.length) return null;
  const definition = ctx.pathDefinition(aggregate.path);
  if (aggregate.method === 'min' || aggregate.method === 'max')
    return aggregateExtreme(aggregate.method, values, definition, ctx);
  if (aggregate.method !== 'sum' && aggregate.method !== 'average') return null;
  if (ctx.nativeQuery) return numericAggregate(aggregate.method, values, definition);
  if (values.some(isExactNumeric) || ['decimal', 'money'].includes(fieldKind(definition)))
    return aggregate.method === 'sum' ? sumNumeric(values) : averageNumeric(values);
  const numbers = values.map((value) => Number(scalar(value))).filter(Number.isFinite);
  const sum = numbers.reduce((a, b) => a + b, 0);
  if (aggregate.method === 'sum') return sum;
  return numbers.length ? sum / numbers.length : null;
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
  // An ungrouped aggregate has a single bucket, including when its input is empty.
  if (!properties.length) return new Map([['[]', { values: [], rows }]]);
  const buckets = new Map();
  const nameIndexed =
    properties.length === 1 && properties[0].length === 1 && properties[0][0] === ctx.mapping?.nameColumn;
  for (const row of rows) {
    const values = properties.map((segments) => valueOf(row, segments));
    if (dateLikeGroupValue(properties, values, ctx)) unsupported("groupby with datetime values isn't supported.");
    // Buckets compare under the column collation, as $filter equality does (CI_AI by default).
    const signature = JSON.stringify(values.map((value) => equalityKey(value, ctx.settings?.collation ?? 'CI_AI')));
    if (!buckets.has(signature)) buckets.set(signature, { values, rows: [] });
    const bucket = buckets.get(signature);
    bucket.rows.push(row);
    // Values equal under the collation differ in text: the platform shows the last one it reads, and the first of a group
    // on the primary name column, read from its index in key order (live cov2-cross collation-groupby).
    if (ctx.nativeQuery && !nameIndexed) bucket.values = values;
  }
  return buckets;
}

// A native query reads a filter step as the platform's condition tree.
function applyFilterPredicate(step, ctx) {
  return compileODataPredicate(ctx.nativeQuery ? conditionTree(step.ast) : step.ast, ctx.mapping, ctx);
}

function refuseDatetimeGroups(properties, ctx) {
  for (const segments of properties) {
    const definition = ctx.pathDefinition(segments);
    if (fieldKind(definition) === 'datetime') unsupported("groupby with datetime values isn't supported.");
  }
}

function joinedGroupRows(rows, properties, ctx) {
  let current = rows;
  for (const segments of properties)
    if (segments.length > 1) current = current.filter((row) => ctx.joins(row, segments));
  return current;
}

/** Apply $apply group/aggregate steps over already permission-filtered rows. */
export function evaluateApply(steps, rows, context) {
  const ctx = { ...context, pathDefinition: oncePerPath(context.pathDefinition) };
  let current = rows;
  let grouped = false;
  // Of consecutive filter steps, the platform keeps only the last one.
  if (ctx.nativeQuery)
    steps = steps.filter((step, index) => step.kind !== 'filter' || steps[index + 1]?.kind !== 'filter');
  for (const step of steps) {
    if (step.kind === 'filter') {
      if (grouped) unsupported("filter after groupby or aggregate isn't supported");
      current = current.filter(applyFilterPredicate(step, ctx));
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
    refuseDatetimeGroups(properties, ctx);
    // A linked group column joins its table: a row without one is not grouped (live open20 account.000, apply.140).
    if (ctx.nativeQuery) current = joinedGroupRows(current, properties, ctx);
    const buckets = groupBuckets(properties, current, ctx, valueOf);
    current = [...buckets.values()].map((bucket) => projectBucket(bucket, step, properties, ctx, keyOf));
    grouped = true;
  }
  return { rows: current, grouped };
}

// Plugin predicates evaluate a single in-memory record: "/" reads nested
// object members, not relationships, and the extended dialect keeps the
// simulator's convenience functions (tolower, length, in, ...).
const pluginMapping = { logicalName: 'record', idColumn: 'id', relationships: {} };
const pluginContext = {
  dialect: 'extended',
  navigate: (_mapping, row, name) =>
    row && typeof row === 'object' && Object.hasOwn(row, name)
      ? { mapping: pluginMapping, value: row[name], many: false }
      : { mapping: pluginMapping, value: undefined, many: false },
  definition: () => undefined,
  settings: {},
  identity: {},
};

/** Compile rather than eval OData expressions. Unknown syntax always fails visibly. */
export function compileFilter(source, now = Date.now()) {
  if (!source) return () => true;
  const predicate = compileODataPredicate(parseODataExpression(source, { dialect: 'extended' }), pluginMapping, {
    ...pluginContext,
    now,
  });
  return (row) => predicate(row);
}
