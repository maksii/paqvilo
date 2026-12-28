// The static refusals of a Dataverse Web API $filter, in the three steps the service runs before it reads a row: the
// OData binder (names, operand and argument types), the translation to a query expression (operators and functions it has
// no condition for) and the platform's condition checks. Evidence: the Dataverse query runs of 2026-12-17.
import { DataError } from './data-error.mjs';
import {
  assertConditionValue,
  assertPlatformCondition,
  floatParameterError,
  assertChoiceOption,
  assertChoicesOperator,
} from './dataverse-condition-checks.mjs';
import { CRM_FUNCTIONS } from './dataverse-conditions.mjs';
import { filterFunctionResult, FILTER_FUNCTIONS } from './dataverse-filter-functions.mjs';
import { conditionTree } from './dataverse-filter-reader.mjs';
import { assertListText, looseDateTime, parameterDateTime, parseGuidText } from './dataverse-filter-values.mjs';
import {
  MANAGED_MEMBERS,
  MANAGED_TYPE,
  dateTimeRangeError,
  edmOfColumn,
  fieldKind,
  formatDotNetDate,
  isManagedProperty,
} from './dataverse-values.mjs';

export const syntax = (message, status = 400) => {
  throw new DataError(message, status, 'InvalidQuery', { innerCode: '0x80060888', httpStatus: status });
};
export const notSupported = (message) => {
  throw new DataError(message, 501, 'UnsupportedQueryFunction');
};
export const platform = (message, innerCode, status = 400) => {
  throw new DataError(message, status, 'InvalidQuery', { innerCode, httpStatus: status });
};
const unknownFunction = (name) =>
  syntax(
    `An unknown function with name '${name}' was found. This may also be a function import or a key lookup on a navigation property, which is not allowed.`,
  );

const OPERATOR_KINDS = {
  eq: 'Equal',
  ne: 'NotEqual',
  gt: 'GreaterThan',
  ge: 'GreaterThanOrEqual',
  lt: 'LessThan',
  le: 'LessThanOrEqual',
  and: 'And',
  or: 'Or',
  add: 'Add',
  sub: 'Subtract',
  mul: 'Multiply',
  div: 'Divide',
  mod: 'Modulo',
};
// all() is translated as no related row that fails, so its comparisons carry the opposite operator.
const NOT_GROUPED = (name) => `$apply/groupby grouping expression '${name}' must evaluate to a property access value.`;
export const notGrouped = (name) => syntax(NOT_GROUPED(name));
const OPPOSITE = { eq: 'ne', ne: 'eq', gt: 'le', le: 'gt', ge: 'lt', lt: 'ge' };
const kindOf = (node, opposite) => {
  const op = node.op ?? node.type;
  return OPERATOR_KINDS[(opposite && OPPOSITE[op]) || op];
};
const INTEGERS = ['Edm.Int32', 'Edm.Int64'];
const INEXACT = new Set(['Edm.Single', 'Edm.Double']);
const NUMERIC = [...INTEGERS, ...INEXACT, 'Edm.Decimal'];
const SYSTEM_TYPES = {
  'Edm.Int32': 'System.Int32',
  'Edm.Int64': 'System.Int64',
  'Edm.Decimal': 'System.Decimal',
  'Edm.Double': 'System.Double',
  'Edm.Single': 'System.Single',
  'Edm.String': 'System.String',
  'Edm.Boolean': 'System.Boolean',
  'Edm.Guid': 'System.Guid',
};
// The literal types an integer column takes as they are; the others are refused.
const ACCEPTED_NUMBERS = { 'Edm.Int32': ['Edm.Int32'], 'Edm.Int64': INTEGERS };
// The types the binder compares without a conversion node around the column.
const UNCONVERTED = new Set(['Edm.String', 'Edm.Decimal', 'Edm.DateTimeOffset', 'Edm.Binary']);
const PRIMITIVES = new Set(
  'Binary Boolean Byte Date DateTimeOffset Decimal Double Duration Guid Int16 Int32 Int64 SByte Single Stream String TimeOfDay'
    .split(' ')
    .map((name) => `Edm.${name}`),
);
const DECIMAL_LIMIT = 79228162514264337593543950336;
export const NAMESPACE = 'Microsoft.Dynamics.CRM.';

/** The Edm type the service declares for a column. */
export function nativeEdmOfColumn(definition, name) {
  if (/^_\w+_value$/.test(name)) return 'Edm.Guid';
  if (isManagedProperty(definition)) return MANAGED_TYPE;
  switch (fieldKind(definition)) {
    case 'lookup':
    case 'guid':
      return 'Edm.Guid';
    case 'multichoice':
      return 'Edm.String';
    case 'file':
      return 'Edm.Binary';
    default:
      return edmOfColumn(definition);
  }
}

// Types: an Edm name, null for a null, { table } for a record, { many } for a collection.
export const typeName = (type) => {
  if (type === null) return '<null>';
  return typeof type === 'string' ? type : `${NAMESPACE}${(type.table ?? type.many).logicalName}`;
};
const incompatible = (left, right, kind) =>
  syntax(
    `A binary operator with incompatible types was detected. Found operand types '${typeName(left)}' and '${typeName(right)}' for operator kind '${kind}'.`,
  );
const incompatibleUnary = (type, kind) =>
  syntax(
    `A unary operator with an incompatible type was detected. Found operand type '${typeName(type)}' for operator kind '${kind}'.`,
  );
const isLiteral = (node) => node.type === 'literal';
const sameTable = (left, right) => left?.logicalName === right?.logicalName;
// The value of a number literal: exact where it can be, for its size alone.
const sizeOf = ({ value, raw }) => (typeof value === 'number' ? value : Number(String(raw).replace(/[mdfl]$/i, '')));

/** The type two operands are compared in, or undefined when they have none. */
function commonType(left, right, inexactLiteral) {
  if (left === null || right === null) return left ?? right;
  if (typeof left !== 'string' || typeof right !== 'string')
    return left.table && sameTable(left.table, right.table) ? left : undefined;
  if (left === right) return left;
  const both = (types) => types.includes(left) && types.includes(right);
  if (both(INTEGERS)) return 'Edm.Int64';
  if (both(NUMERIC)) return numericCommonType(left, right, inexactLiteral, both);
  return both(['Edm.Date', 'Edm.DateTimeOffset']) ? 'Edm.DateTimeOffset' : undefined;
}
// The type two different numeric types are compared in; `both` tells whether both are among the given types.
function numericCommonType(left, right, inexactLiteral, both) {
  if (left !== 'Edm.Decimal' && right !== 'Edm.Decimal')
    return both(['Edm.Single', ...INTEGERS]) ? 'Edm.Single' : 'Edm.Double';
  const other = left === 'Edm.Decimal' ? right : left;
  return INEXACT.has(other) && !inexactLiteral ? undefined : 'Edm.Decimal';
}
function arithmeticType(op, left, right) {
  const numeric = (type) => type === null || NUMERIC.includes(type);
  if (numeric(left) && numeric(right)) return commonType(left, right, false);
  if (op !== 'add' && op !== 'sub') return undefined;
  const instant = (type) => type === 'Edm.DateTimeOffset' || type === 'Edm.Date';
  const span = (type) => type === 'Edm.Duration';
  if (op === 'sub' && instant(left) && instant(right)) return 'Edm.Duration';
  if ((instant(left) || span(left)) && span(right)) return left;
  return op === 'add' && span(left) && instant(right) ? right : undefined;
}

// The principal tables derive from mscrm.principal, the type of an owner (as $metadata declares them): a cast of an owner to
// one is a derived type (live cov-odata-query filter.ownerCast).
const PRINCIPAL_TYPES = new Set(['systemuser', 'team']);
// The activity tables derive from activitypointer (live cov-odata-query activity.castFilter).
const derivesFrom = (table, from) =>
  (from?.logicalName === 'principal' && PRINCIPAL_TYPES.has(table.logicalName)) ||
  (from?.logicalName === 'activitypointer' &&
    table.logicalName !== from.logicalName &&
    table.idColumn === 'activityid');
function castTarget(name, from, model) {
  const table = name.startsWith(NAMESPACE) ? model.table(name.slice(NAMESPACE.length)) : null;
  if (!table)
    syntax(`The child type '${name}' in a cast was not an entity type. Casts can only be performed on entity types.`);
  if (!sameTable(table, from) && !derivesFrom(table, from))
    syntax(`Encountered invalid type cast. '${name}' is not assignable from '${NAMESPACE}${from.logicalName}'.`);
  return table;
}

/**
 * Walk the steps of a path: the table it ends on, and the column or navigation it names there. After a transformation of
 * $apply only its group columns and aliases are left (model.grouped); an alias is an open property, without a type. Inside
 * an $expand, `$it` is still the row of the request (model.it).
 */
export function resolvePath(segments, root, scope, model) {
  const scoped = scope.has(segments[0]);
  if (!scoped && segments[0] === '$this') syntax("The parameter '$this' is not in scope.");
  const steps = scoped || segments[0] === '$it' ? segments.slice(1) : segments;
  if (!scoped && steps.length && model.grouped) {
    const alias = groupedAlias(steps, root, model);
    if (alias) return alias;
  }
  const start = scoped ? scope.get(segments[0]) : { table: (segments[0] === '$it' && model.it) || root };
  const walk = { type: start, table: start.table, column: null, member: null, navigations: 0, derived: false };
  for (const name of steps) pathStep(walk, name, model);
  const { type, table, column, member, navigations, derived } = walk;
  return { type, table, column, member, scoped, navigations, derived, row: !steps.length, direct: steps.length === 1 };
}
// One step of a path walk: a member of a managed property, a cast, a navigation or a column.
function pathStep(walk, name, model) {
  assertSingleParent(walk.type, name);
  if (walk.type === MANAGED_TYPE && MANAGED_MEMBERS.has(name)) {
    walk.type = MANAGED_MEMBERS.get(name);
    walk.member = name;
    return;
  }
  if (typeof walk.type === 'string') syntax(`Could not find a property named '${name}' on type '${walk.type}'.`);
  walk.table = walk.type.table;
  if (name.includes('.')) {
    const table = castTarget(name, walk.table, model);
    walk.derived = true;
    // A cast to a derived type walks on in that type (live cov-odata-query filter.ownerCast).
    if (table !== walk.table) walk.type = { table };
    return;
  }
  const navigation = model.navigation(walk.table, name);
  if (navigation) {
    walk.navigations++;
    walk.type = navigationType(navigation);
    return;
  }
  model.assertColumn(walk.table, name);
  walk.column = name;
  walk.type = nativeEdmOfColumn(model.definition(walk.table, name), name) ?? 'Edm.String';
}
// After a transformation of $apply: the open property an alias names, or null for a group column; any other path is
// refused.
function groupedAlias(steps, root, model) {
  const names = steps.filter((name) => !name.includes('.'));
  if (names.length === 1 && model.grouped.aliases.has(names[0]))
    return { type: null, table: root, column: null, navigations: 0, open: true };
  if (model.grouped.columns && !model.grouped.columns.has(names.join('/'))) notGrouped(names.at(-1));
  return null;
}
function assertSingleParent(type, name) {
  if (type?.many)
    syntax(
      `The parent value for a property access of a property '${name}' is not a single value. Property access can only be applied to a single value.`,
    );
}
function navigationType(navigation) {
  return navigation.many ? { many: navigation.target } : { table: navigation.target };
}

/**
 * The OData binder: every name and operand type, in reading order. Literals the service converts are replaced. Answers the
 * type of the expression.
 */
export function bindExpression(tree, root, model) {
  const bind = (node, scope) => {
    node.edm = typeOf(node, scope);
    return node.edm;
  };
  const typeOf = (node, scope) => {
    switch (node.type) {
      case 'literal':
        return node.kind === 'null' ? null : node.edm;
      case 'path':
        return resolvePath(node.segments, root, scope, model).type;
      case 'member':
        bind(node.target, scope);
        return syntax(`Could not find a property named '${node.name}' on type '${typeName(node.target.edm)}'.`);
      case 'typeName':
        castTarget(node.value, root, model);
        return { table: root };
      case 'count':
        if (!bind(node.target, scope)?.many) syntax('The next token in a CountSegmentNode must be a collection.');
        return 'Edm.Int64';
      case 'negate':
        return negation(node, scope);
      case 'not':
        return logicalNot(node, scope);
      case 'and':
      case 'or':
        return logical(node, scope);
      case 'compare':
        return comparison(node, scope);
      case 'arithmetic':
        return arithmetic(node, scope);
      case 'has':
        return has(node, scope);
      case 'in':
        return list(node, scope);
      case 'string':
      case 'function':
        return call(node, scope);
      case 'unknownFunction':
        return unknownFunction(node.name);
      case 'boundFunction':
        return syntax(
          `Found a Uri function '${node.name}' with a parent token. Uri functions cannot have parent tokens.`,
        );
      case 'lambda':
        return lambda(node, scope);
      case 'crm':
        for (const input of node.inputs) bindParameter(input, scope);
        return 'Edm.Boolean';
      default:
        return 'Edm.Boolean';
    }
  };
  // A list is read for the parameter that declares one; any other value is an expression of its own.
  const bindParameter = ({ name, value }, scope) => {
    if (!value.bracketed) return bind(value, scope);
    if (value.bracketed === 'braced') syntax(`Expected literal type token but found token '${value.value}'.`);
    if (name !== 'PropertyValues')
      syntax(
        "An unexpected 'StartArray' node was found when reading from the JSON reader. A 'PrimitiveValue' node was expected.",
      );
    if (value.aliases > 1) platform('Value cannot be null.\r\nParameter name: type', '0x0', 500);
    return assertListText(value.value, 'Edm.String', syntax, { nullable: false });
  };
  const operands = (node, scope) => {
    const types = [bind(node.left, scope), bind(node.right, scope)];
    if (types.some((type) => type?.many))
      syntax(
        `The operand for a binary operator '${kindOf(node)}' is not a single value. Binary operators require both operands to be single values.`,
      );
    return types;
  };
  const negation = (node, scope) => {
    const type = bind(node.operand, scope);
    if (type !== null && !NUMERIC.includes(type)) incompatibleUnary(type, 'Negate');
    return type;
  };
  const logicalNot = (node, scope) => {
    const type = bind(node.operand, scope);
    if (type !== null && type !== 'Edm.Boolean') incompatibleUnary(type, 'Not');
    return 'Edm.Boolean';
  };
  const logical = (node, scope) => {
    const types = operands(node, scope);
    if (types.some((type) => type !== null && type !== 'Edm.Boolean')) incompatible(...types, kindOf(node));
    node.common = 'Edm.Boolean';
    return 'Edm.Boolean';
  };
  const arithmetic = (node, scope) => {
    const [left, right] = operands(node, scope);
    const type = arithmeticType(node.op, left, right);
    if (type === undefined) incompatible(left, right, kindOf(node));
    node.common = type;
    return type;
  };
  const has = (node, scope) => {
    const [left, right] = operands(node, scope);
    // Any two single values: no signature takes them (live open16 t.165, q17 filter.448).
    if (typeof left === 'string' && typeof right === 'string')
      syntax("An internal error 'TypePromotionUtils_GetFunctionSignatures_Binary_UnreachableCodepath' occurred.");
    incompatible(left, right, 'Has');
  };
  // Quoted text compared with a GUID or a date is read as one, and a GUID compared with text as text.
  const convert = (node, other) => {
    if (!isLiteral(node) || node.alias) return;
    let kind = null,
      value = null;
    if (node.kind === 'string' && other === 'Edm.Guid') [kind, value] = ['guid', parseGuidText(node.value)];
    else if (node.kind === 'string' && other === 'Edm.DateTimeOffset')
      [kind, value] = ['datetime', looseDateTime(node.value, model.now)];
    else if (node.kind === 'guid' && other === 'Edm.String') [kind, value] = ['string', node.value];
    if (value !== null) Object.assign(node, { kind, value, edm: other, converted: true });
  };
  const comparison = (node, scope) => {
    const types = operands(node, scope);
    convert(node.right, types[0]);
    convert(node.left, types[1]);
    const [left, right] = [node.left.edm, node.right.edm];
    const inexactLiteral = [node.left, node.right].some((side) => isLiteral(side) && INEXACT.has(side.edm));
    const common = commonType(left, right, inexactLiteral);
    const record = Boolean(left?.table ?? right?.table);
    if (common === undefined || (record && !['eq', 'ne'].includes(node.op))) incompatible(left, right, kindOf(node));
    node.common = common;
    return 'Edm.Boolean';
  };
  const list = (node, scope) => {
    const left = bind(node.left, scope);
    if (left?.many)
      syntax(
        'The left operand for the IN operation is not a single value. IN operations require the left operand to be a single value and the right operand to be a collection value.',
      );
    if (node.list !== undefined) assertListText(node.list, typeof left === 'string' ? left : null, syntax);
    else listOperand(node.operand, scope);
    return 'Edm.Boolean';
  };
  const listOperand = (operand, scope) => {
    if (operand.bracketed) platform('Value cannot be null.\r\nParameter name: type', '0x0', 500);
    if (isLiteral(operand) && !operand.alias)
      syntax(
        "An unexpected 'PrimitiveValue' node was found when reading from the JSON reader. A 'StartArray' node was expected.",
      );
    bind(operand, scope);
    syntax(
      'The right operand for the IN operation is not a collection value. IN operations require the left operand to be a single value and the right operand to be a collection value.',
    );
  };
  const call = (node, scope) => {
    if (node.name === 'cast' || node.name === 'isof') return cast(node, scope);
    const spec = FILTER_FUNCTIONS.get(node.name);
    const types = node.args.map((item) => bind(item, scope));
    if (!spec) unknownFunction(node.name);
    if (types.some((type) => type?.many))
      syntax(
        `The argument for an invocation of a function with name '${node.name}' is not a single value. All arguments for this function must be single values.`,
      );
    const result = filterFunctionResult(spec, types);
    if (result === undefined)
      syntax(
        `No function signature for the function with name '${node.name}' matches the specified arguments. The function signatures considered are: ${spec.overloads.join('; ')}.`,
      );
    return result;
  };
  const cast = (node, scope) => {
    const { args } = node;
    if (args.length !== 1 && args.length !== 2)
      syntax(
        `The Cast or IsOf expression has an invalid number of operands: number of operands is '${args.length}' and it should be 1 or 2.`,
      );
    const target = args.at(-1);
    if (args.length === 2) bind(args[0], scope);
    if (['typeName', 'literal'].includes(target.type) && PRIMITIVES.has(target.value))
      return node.name === 'isof' ? 'Edm.Boolean' : target.value;
    if (args.length === 2 && isLiteral(target) && target.kind !== 'string')
      platform('Value cannot be null.\r\nParameter name: typeName', '0x0', 500);
    bind(target, scope);
    return syntax('Cast or IsOf Function must have a type in its arguments.');
  };
  const lambda = (node, scope) => {
    const type = node.parent ? bind(node.parent, scope) : resolvePath(node.path, root, scope, model).type;
    if (node.variable !== null && (node.variable === '$it' || scope.has(node.variable)))
      syntax(`The range variable '${node.variable}' has already been declared.`);
    if (!type?.many) syntax('Any/All may only be used following a collection.');
    if (node.body) {
      const body = bind(node.body, new Map([...scope, [node.variable, { table: type.many }]]));
      if (body !== null && body !== 'Edm.Boolean')
        syntax('The Any/All query expression must evaluate to a single boolean value.');
    }
    return 'Edm.Boolean';
  };
  return bind(tree, new Map());
}
export function bindFilter(tree, root, model) {
  const type = bindExpression(tree, root, model);
  if (type !== null && type !== 'Edm.Boolean')
    syntax('The $filter expression must evaluate to a single boolean value.');
}

/** The variables inside a lambda of the tree: the outer ones and its own. */
function innerScope(node, root, scope, model) {
  const { type } = resolvePath(node.path, root, scope, model);
  return new Map([...scope, [node.variable, { table: type.many }]]);
}

/** The translation to a query expression. Every node answers what it became: a condition (empty for a negation of none), a
 * bare any(), a column, a row or a constant. */
function translateFilter(tree, root, model) {
  const constantRight = (node, opposite) =>
    syntax(`The right side of the "${kindOf(node, opposite)}" operator must be a constant value.`);
  const propertyLeft = (node, opposite) =>
    platform(
      `The left side of the '${kindOf(node, opposite)}' operator must be a property of the entity.`,
      '0x80072501',
      405,
    );
  const unsupportedFunction = (name) => notSupported(`The "${name}" function isn't supported.`);
  const visit = (node, scope, place) => {
    if (node.parameter) notSupported('The query node ParameterAlias is not supported');
    switch (node.type) {
      case 'literal':
        return 'constant';
      case 'path':
        return visitPath(node, scope);
      case 'negate':
        return notSupported('The "Negate" operator isn\'t supported.');
      case 'in':
        return notSupported('The query node In is not supported');
      case 'count':
        return notSupported('The query node Count is not supported');
      case 'function':
        return node.name === 'concat' ? visitText(node, scope) : unsupportedFunction(node.name);
      case 'string':
        return visitText(node, scope);
      case 'crm':
        if (place.negated) syntax('Not operator along with the Custom Named Condition operators is not allowed', 405);
        for (const { value } of node.inputs) visitParameter(value, scope);
        return 'filter';
      case 'not': {
        const operand = visit(node.operand, scope, { ...place, negated: !place.negated });
        return operand === 'filter' || operand === 'any' ? 'filter' : 'empty';
      }
      case 'lambda':
        return visitLambda(node, scope);
      default:
        return visitBinary(node, scope, place);
    }
  };
  const visitPath = (node, scope, { text = false } = {}) => {
    const path = resolvePath(node.segments, root, scope, model);
    if (path.open) notSupported('The query node SingleValueOpenPropertyAccess is not supported');
    if (path.derived) notSupported('Filter clause on derived types property is not supported');
    // A text function takes a column of the outer row (live open13 place.lambdaOuter, open17 u.X.lambda).
    if (
      !text &&
      path.column &&
      path.direct &&
      !path.scoped &&
      scope.size &&
      !sameTable([...scope.values()].at(-1).table, root)
    )
      syntax(
        `'${path.column}' is property of entity '${root.entitySet}'. Conditions on property other than current navigation property in any/all is not supported. `,
      );
    if (path.navigations - (path.column ? 0 : 1) > 2)
      notSupported('$filter clauses with more than 1 nested lookup are not supported.');
    return path.row ? 'row' : 'column';
  };
  // The value of a query function's parameter: an operator in it answers no value, everything else is translated.
  const visitParameter = (value, scope) => {
    if (value.bracketed || ['compare', 'arithmetic', 'and', 'or', 'not'].includes(value.type)) return;
    if (value.type === 'path' && resolvePath(value.segments, root, scope, model).type?.many)
      notSupported('The query node CollectionNavigationNode is not supported');
    visit(value, scope, {});
  };
  const visitText = (node, scope) => {
    const [subject, pattern] = node.args;
    if (isLiteral(subject) && pattern.type === 'path')
      syntax(`The left operand as Constant Node '${node.name}' is not supported.`, 405);
    if (isLiteral(subject) && subject.kind === 'null' && isLiteral(pattern) && pattern.kind !== 'null')
      platform('edmProperty should be CrmEdmStructuralProperty.', '0x80040216');
    if (node.type === 'function' || subject.type !== 'path' || !isLiteral(pattern) || pattern.kind === 'null')
      unsupportedFunction(node.name);
    visitPath(subject, scope, { text: true });
    return 'filter';
  };
  const visitLambda = (node, scope) => {
    if (scope.size && !(scope.has(node.path[0]) && node.path.length === 2))
      platform('entityRelationshipRole for given navigation property not found', '0x80040216');
    if (!node.body) return 'any';
    const all = node.kind === 'all';
    const body = visit(node.body, innerScope(node, root, scope, model), { negated: all, opposite: all });
    if (body === 'constant' && all) syntax("'all' filter can not be empty. ");
    if (['column', 'row'].includes(body)) syntax('The expression is invalid');
    return 'filter';
  };
  const visitBinary = (node, scope, { negated, opposite }) => {
    const left = visit(node.left, scope, { negated, opposite }),
      right = visit(node.right, scope, { negated, opposite });
    // Next to a condition the operator joins conditions; otherwise it has to be a comparison of a column and a value.
    if (![left, right].some((side) => side === 'filter' || side === 'empty'))
      assertComparison(node, left, right, opposite);
    return 'filter';
  };
  const assertComparison = (node, left, right, opposite) => {
    if (right !== 'constant' && !comparesColumn(node, left, right)) constantRight(node, opposite);
    if (left !== 'column') propertyLeft(node, opposite);
    if (node.type !== 'compare') notSupported(`The "${kindOf(node)}" operator isn't supported.`);
    if (right === 'constant' && node.right.kind === 'null' && !['eq', 'ne'].includes(node.op))
      syntax(`The right side of the "${kindOf(node, opposite)}" operator can't be NULL.`);
  };
  // A column on the right is read as one only where the binder put no conversion node around it.
  const comparesColumn = (node, left, right) => {
    if (right !== 'column' || typeof node.right.edm !== 'string' || node.left.converted) return false;
    if (left === 'column' && node.right.segments.length > 1) return false;
    return node.common !== node.right.edm || UNCONVERTED.has(node.right.edm);
  };
  const result = visit(tree, new Map(), { negated: false, opposite: false });
  if (result !== 'filter' && result !== 'any') syntax('The expression is invalid');
}

/** Visit every comparison and query function of the tree with the variables in scope there. */
function eachCondition(tree, root, model, visit) {
  const walk = (node, scope) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'lambda') {
      if (node.body) walk(node.body, innerScope(node, root, scope, model));
      return;
    }
    if (['compare', 'crm', 'string'].includes(node.type)) visit(node, scope);
    for (const key of ['left', 'right', 'operand']) walk(node[key], scope);
  };
  walk(tree, new Map());
}

/** The platform's checks of the comparisons the translation made. */
function checkConditions(tree, root, model) {
  // The platform compares the flag of a managed property, whatever the member: a text is converted to it.
  const assertFlag = (value, { table, column }) =>
    assertConditionValue({ value, definition: { dataverseType: 'bit' }, attribute: column, table: table.logicalName });
  const checkText = (node, scope) => {
    const path = node.args[0].type === 'path' ? resolvePath(node.args[0].segments, root, scope, model) : {};
    const [before, after] = { contains: ['%', '%'], startswith: ['', '%'], endswith: ['%', ''] }[node.name];
    if (path.member) assertFlag(`${before}${node.args[1].value}${after}`, path);
  };
  eachCondition(tree, root, model, (node, scope) => {
    if (node.type === 'string') {
      checkText(node, scope);
      return;
    }
    if (node.type !== 'compare' || node.left.type !== 'path') return;
    const { table, column, member, type } = resolvePath(node.left.segments, root, scope, model);
    if (!column) return;
    if (member === 'ManagedPropertyLogicalName' && node.right.kind === 'string')
      assertFlag(node.right.value, { table, column });
    if (node.right.type === 'path') {
      checkColumnTypes(type, node.right.edm);
      if (fieldKind(model.definition(table, column)) === 'multichoice') assertChoicesOperator(node.op);
      return;
    }
    if (!isLiteral(node.right) || node.right.kind === 'null') return;
    checkLiteral(node, table, column, type, model);
  });
}
// Two columns compare only when their CLR types are the same.
function checkColumnTypes(leftType, rightType) {
  const [left, right] = [SYSTEM_TYPES[leftType], SYSTEM_TYPES[rightType]];
  if (left && right && left !== right)
    platform(`Attributes of types "${left}", "${right}" are not supported for comparison`, '0x80040203');
}
// The checks of a literal a column is compared with.
function checkLiteral(node, table, column, type, model) {
  if (node.right.kind === 'binary') platform('Unknown attribute type: System.Byte[]', '0x80040203');
  const kind = fieldKind(model.definition(table, column));
  node.left.money = kind === 'money';
  if (kind === 'multichoice') {
    assertChoicesOperator(node.op);
    assertChoiceOption(node.right.value);
  }
  if (node.right.kind === 'number') checkNumber(node.right, type, `${table.logicalName}.${column}`);
  if (node.right.kind === 'datetime') checkDate(node.right, type);
}
// The statement takes a decimal with ten decimal places, which leaves less room before them: 7922816251426433759 is the
// last whole number that fits (live 2026-12-17).
const SCALED_LIMIT = (2n ** 96n - 1n) / 10n ** 10n;
function beyondScale({ value, raw }) {
  const [digits] = /^\d+(?![.e\d])/i.exec(String(raw ?? value).replace(/^-/, '')) ?? [];
  const whole = digits ? BigInt(digits) : BigInt(Math.trunc(Math.abs(sizeOf({ value, raw }))));
  return whole > SCALED_LIMIT;
}
// Whether a number is within the range of a Decimal; NaN is not.
const fitsDecimal = (size) => Math.abs(size) < DECIMAL_LIMIT;
function checkNumber(literal, type, attribute) {
  const size = sizeOf(literal);
  // A 64-bit literal that fits is taken by a 32-bit column.
  const narrow = literal.edm === 'Edm.Int64' && size >= -2147483648 && size <= 2147483647;
  if (ACCEPTED_NUMBERS[type] && !ACCEPTED_NUMBERS[type].includes(literal.edm) && !narrow)
    platform(
      `Condition for attribute '${attribute}': expected argument(s) of type '${SYSTEM_TYPES[type]}' but received '${SYSTEM_TYPES[literal.edm]}'.`,
      '0x80040203',
    );
  if (type === 'Edm.Decimal' && !fitsDecimal(size))
    platform('Value was either too large or too small for a Decimal.', '0x0', 500);
}
function checkDate(literal, type) {
  if (!dateTimeRangeError(literal.value).details.dateTimeBelowMinimum) return;
  const actual = formatDotNetDate(Date.parse(literal.value), 'MM/dd/yyyy HH:mm:ss', 0);
  const subject = type === 'Edm.Date' ? 'Date is less than the minumum' : 'DateTime is less than minumum';
  platform(
    `${subject} value supported by CrmDateTime. Actual value: ${actual}, Minimum value supported: 01/01/1753 00:00:00`,
    '0x80040239',
  );
}

const FIRST_PARAMETER = 4;
// A list of values is sent in blocks of eight parameters.
const LIST_BLOCK = 8;
/** The statement's parameters in order: the conditions of a group before its nested groups, related tables last. */
function statementParameters(tree) {
  const parameters = [],
    related = [];
  const add = (node, count = 1) => {
    for (let index = 0; index < count; index++) parameters.push(node);
  };
  const queryFunction = (node) => {
    if (node.shape === 'none') return add(node, 2);
    const values = Object.values(node.params).slice(1);
    const count = values.reduce((sum, value) => sum + (value.type === 'array' ? value.values.length : 1), 0);
    return add(node, node.shape === 'list' && count > 1 ? Math.ceil(count / LIST_BLOCK) * LIST_BLOCK : count);
  };
  const condition = (node) => {
    if (node.type === 'lambda') related.push(node);
    else if (node.type === 'string') add(node);
    else if (node.type === 'crm') queryFunction(node);
    else if (node.type === 'compare' && isLiteral(node.right) && !['null', 'boolean'].includes(node.right.kind))
      add(node);
  };
  const equalColumn = (node) => (node.type === 'compare' && node.op === 'eq' ? node.left.segments?.join('/') : null);
  const group = (node) => {
    const children = ['and', 'or'].includes(node.type) ? [node.left, node.right] : [node];
    const nested = children.filter((child) => ['and', 'or', 'not'].includes(child.type));
    const own = children.filter((child) => !nested.includes(child));
    if (node.type === 'or' && own.length === 2 && equalColumn(own[0]) && equalColumn(own[0]) === equalColumn(own[1]))
      add(own[0], LIST_BLOCK);
    else own.forEach(condition);
    for (const child of nested) group(child.type === 'not' ? child.operand : child);
  };
  group(tree);
  while (related.length) {
    const { body } = related.shift();
    if (body) group(body);
  }
  return parameters;
}

// The refusals of the database: a decimal its parameter cannot hold, and a Double that is no number.
function runParameters(tree, root, model) {
  const uses = new Map();
  statementParameters(conditionTree(tree)).forEach((node, index) => {
    if (node.type !== 'compare' || node.left.type !== 'path') return;
    const column = node.left.segments.at(-1);
    const use = uses.get(column) ?? 0;
    uses.set(column, use + 1);
    if (node.right.kind !== 'number') return;
    const value = sizeOf(node.right);
    if (node.left.edm === 'Edm.Double' && !Number.isFinite(value))
      throw floatParameterError(`${model.physicalName(root, column)}${use}`, FIRST_PARAMETER + index);
    if (node.left.edm === 'Edm.Decimal' && !node.left.money && beyondScale(node.right))
      platform('An unexpected error occurred.', '0x80040216');
  });
}

function runQueryFunctions(tree, root, model) {
  const dateOf = (value) => parameterDateTime(value, model.now);
  const readDates = (parameters) => {
    for (const parameter of parameters)
      if (parameter.type === 'array') parameter.values = parameter.values.map(dateOf);
      else parameter.value = dateOf(parameter.value);
  };
  eachCondition(tree, root, model, (node, scope) => {
    if (node.type !== 'crm') return;
    const spec = CRM_FUNCTIONS[node.name],
      name = node.params.PropertyName?.value;
    if (typeof name !== 'string' || spec.rejection || spec.recordFilterOnly || spec.unsupported) return;
    const steps = name.split('/');
    let table = scope.get(node.variable)?.table ?? root;
    for (const step of steps.slice(0, -1)) {
      const navigation = model.navigation(table, step);
      if (!navigation) return;
      table = navigation.target;
    }
    const column = steps.at(-1);
    const navigation = model.navigation(table, column);
    if (navigation?.many) return;
    const definition = navigation ? { dataverseType: 'lookup' } : model.definition(table, column);
    if (fieldKind(definition) === 'datetime') readDates(Object.values(node.params).slice(1));
    const values = ['PropertyValues', 'PropertyValue', 'PropertyValue1', 'PropertyValue2']
      .filter((key) => node.params[key])
      .flatMap((key) => (node.params[key].type === 'array' ? node.params[key].values : [node.params[key].value]));
    assertPlatformCondition({
      operator: spec.operator,
      values,
      definition,
      attribute: column,
      table: table.logicalName,
      attributeId: model.attributeId(table, column),
      primaryKey: table.idColumn,
      now: model.now,
    });
  });
}

/**
 * Check a $filter tree of the native reader and raise the refusal the service answers. The answer is the platform's check of
 * the query functions and the database's of the values, which run when the query executes: after every other option is read.
 * `model` answers for one table: definition(mapping, column), navigation(mapping, name) -> { many, target } | null,
 * assertColumn(mapping, name), table(logicalName), attributeId(mapping, column), physicalName(mapping, column) and now.
 */
export function assertNativeFilter(tree, mapping, model) {
  bindFilter(tree, mapping, model);
  return convertFilter(tree, mapping, model);
}
/** The translation of a bound filter, and its checks when the query runs. */
export function convertFilter(tree, mapping, model) {
  translateFilter(tree, mapping, model);
  checkConditions(tree, mapping, model);
  return () => {
    runQueryFunctions(tree, mapping, model);
    runParameters(tree, mapping, model);
  };
}
