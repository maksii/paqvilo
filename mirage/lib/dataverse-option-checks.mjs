// What a direct Dataverse Web API request's $apply, $orderby, $select and $expand mean for a table: the names and types the
// service binds, the operators it cannot translate, and the plain text the query reads afterwards. The grammars are in
// dataverse-option-reader.mjs. Evidence: the Dataverse option runs of 2026-12-17.
import { DataError } from './data-error.mjs';
import { aggregateTypeName, assertCountableColumn } from './dataverse-aggregates.mjs';
import { assertExpandLevels } from './dataverse-expand.mjs';
import {
  bindExpression,
  bindFilter,
  convertFilter,
  NAMESPACE,
  notGrouped,
  notSupported,
  platform,
  resolvePath,
  syntax,
  typeName,
} from './dataverse-filter-checks.mjs';
import { standardTableDef } from './dataverse-standard.mjs';
import { MANAGED_MEMBERS, MANAGED_TYPE, fieldKind } from './dataverse-values.mjs';

const NO_OBJECT = 'Object reference not set to an instance of an object.';
const noObject = () => platform(NO_OBJECT, '0x0', 500);
const isOpen = (model, name) => Boolean(model.grouped?.aliases.has(name));
const bound = (node, root, model) => resolvePath(node.segments, root, new Map(), model);
// The columns of a path: without `$it` and the types it is cast to.
const columnsOf = (segments) => segments.filter((name) => name !== '$it' && !name.includes('.'));
// The owner is a principal, which has its key alone: the key is the owner itself.
const platformPath = (segments) => {
  const path = columnsOf(segments);
  return path.at(-1) === 'ownerid' && path.at(-2) === 'ownerid' ? path.slice(0, -1) : path;
};

// ---- $orderby

const ORDER_TYPE = 'The $orderby expression must evaluate to a single value of primitive type.';
/** Bind every item of an $orderby. */
export function bindOrder(items, root, model) {
  for (const { node } of items) {
    if (node.type === 'path' && node.segments.join('/') === '$count')
      platform('The method or operation is not implemented.', '0x0', 500);
    const type = bindExpression(node, root, model);
    if (type?.many || type?.table || type === MANAGED_TYPE) syntax(ORDER_TYPE);
  }
}
function orderColumn(node, root, model) {
  if (node.parameter) notSupported('The query node ParameterAlias is not supported');
  switch (node.type) {
    case 'path': {
      const path = bound(node, root, model);
      if (path.open) notSupported('The query node SingleValueOpenPropertyAccess is not supported');
      if (path.derived) notSupported('Filter clause on derived types property is not supported');
      if (path.member) sqlError(207);
      return platformPath(node.segments);
    }
    case 'negate':
      return notSupported('The "Negate" operator isn\'t supported.');
    case 'in':
      return notSupported('The query node In is not supported');
    case 'count':
      return notSupported('The query node Count is not supported');
    case 'function':
      return notSupported(`The "${node.name}" function isn't supported.`);
    case 'string':
    case 'lambda':
    case 'crm':
      return noObject();
    default:
      return syntax('Order By Property must be of type EdmProperty', 405);
  }
}
/** The columns a bound $orderby sorts by: [{ path, descending }]. */
export const translateOrder = (items, root, model) =>
  items.map(({ node, descending }) => ({ path: orderColumn(node, root, model), descending }));
export const orderText = (specs) =>
  specs.map(({ path, descending }) => `${path.join('/')}${descending ? ' desc' : ''}`).join(',');

// ---- $apply

const AVERAGED = new Set(['Edm.Int32', 'Edm.Int64', 'Edm.Double', 'Edm.Decimal', 'Edm.Single']);
const NODE_CLASSES = {
  literal: 'ConstantNode',
  compare: 'BinaryOperatorNode',
  arithmetic: 'BinaryOperatorNode',
  and: 'BinaryOperatorNode',
  or: 'BinaryOperatorNode',
  negate: 'UnaryOperatorNode',
  not: 'UnaryOperatorNode',
  function: 'SingleValueFunctionCallNode',
  string: 'SingleValueFunctionCallNode',
  crm: 'SingleValueFunctionCallNode',
  count: 'CountNode',
  in: 'InNode',
};
const PROPERTY_NODE = 'SingleValuePropertyAccessNode';
/** The class the service parses an expression into. */
function nodeClass(node, root, model) {
  if (node.parameter) return 'ParameterAliasNode';
  if (node.type === 'lambda') return node.kind === 'all' ? 'AllNode' : 'AnyNode';
  if (node.type !== 'path') return NODE_CLASSES[node.type] ?? 'ConstantNode';
  const path = bound(node, root, model);
  if (path.row) return 'ResourceRangeVariableReferenceNode';
  if (path.open) return 'SingleValueOpenPropertyAccessNode';
  if (path.type === MANAGED_TYPE) return 'SingleComplexNode';
  return path.column ? PROPERTY_NODE : 'SingleNavigationNode';
}
const castError = (from, to) =>
  platform(
    `Unable to cast object of type 'Microsoft.OData.UriParser.${from}' to type 'Microsoft.OData.UriParser.${to}'.`,
    '0x0',
    500,
  );
const assertPropertyNode = (node, root, model) => {
  const name = nodeClass(node, root, model);
  if (name !== PROPERTY_NODE) castError(name, PROPERTY_NODE);
};

function bindAggregates(items, root, model) {
  for (const { node, method } of items) {
    if (!node) continue;
    const type = bindExpression(node, root, model);
    if (type?.many) noObject();
    if (method === 'average' && typeof type === 'string' && !AVERAGED.has(type))
      syntax(
        `$apply/aggregate expression 'Microsoft.OData.UriParser.${nodeClass(node, root, model)}' operation does not support value type '${type.slice(4)}'.`,
      );
  }
}
function bindGroups(nodes, root, model) {
  for (const node of nodes) {
    const path = bound(node, root, model);
    if (path.type?.many || path.type?.table) notGrouped(node.segments.at(-1));
  }
}
function bindExpandStep({ segments, steps }, root, model) {
  const target = bindNavigation(segments[0], root, model);
  for (const step of steps) bindStep(step, target, model);
}
function bindNavigation(name, table, model) {
  const navigation = model.navigation(table, name);
  if (navigation) return navigation.target;
  model.assertMember(table, name);
  return syntax(
    `Property '${name}' on type '${typeName({ table })}' is not a navigation property or complex property. Only navigation properties can be expanded.`,
  );
}
/** Bind one transformation; answers the names the ones after it can use. */
function bindStep(step, root, model) {
  const known = model.grouped ?? { columns: null, aliases: new Set() };
  switch (step.kind) {
    case 'filter':
      bindFilter(step.tree, root, model);
      return known;
    case 'compute':
      for (const { node } of step.items) bindExpression(node, root, model);
      return { ...known, aliases: new Set([...known.aliases, ...step.items.map((item) => item.alias)]) };
    case 'expand':
      bindExpandStep(step, root, model);
      return known;
    default:
      bindGroups(step.nodes ?? [], root, model);
      bindAggregates(step.items, root, model);
      return {
        columns: new Set((step.nodes ?? []).map((node) => columnsOf(node.segments).join('/'))),
        aliases: new Set(step.items.map((item) => item.alias)),
      };
  }
}
/** Bind every transformation of an $apply; answers the names left after the last (model.grouped), or null for the table's. */
export function bindApply(steps, root, model) {
  let grouped = null;
  for (const step of steps) {
    step.grouped = grouped;
    const left = bindStep(step, root, { ...model, grouped });
    grouped = left.columns || left.aliases.size ? left : null;
  }
  return grouped;
}

const ALIAS = /^[A-Za-z_]\w*$/;
function translateAggregates(items, root, model) {
  for (const { node, method, alias } of items) {
    if (method.includes('.')) platform('Invalid Operation performed.', '0x8004023b', 405);
    if (node) assertPropertyNode(node, root, model);
    if (!ALIAS.test(alias))
      platform(
        `Invalid character specified for alias: ${alias}. Only characters within the ranges [A-Z], [a-z] or [0-9] or _ are allowed.  The first character may only be in the ranges [A-Z], [a-z] or _.`,
        '0x80041109',
      );
  }
}
/**
 * Translate a bound $apply into the one query the platform runs: the last filter and every group column and aggregate.
 * `run` makes the platform's checks when that query runs.
 */
export function translateApply(steps, root, model) {
  const query = { filter: null, groups: [], aggregates: [] };
  let runFilter = null;
  for (const step of steps) {
    const inner = { ...model, grouped: step.grouped };
    if (step.kind === 'filter') {
      runFilter = convertFilter(step.tree, root, inner);
      query.filter = step;
      continue;
    }
    if (step.kind === 'compute' || step.kind === 'expand')
      platform(
        `Transformation kind ${step.kind === 'compute' ? 'Compute' : 'Expand'} is not supported.`,
        '0x80040315',
        405,
      );
    for (const node of step.nodes ?? []) {
      assertPropertyNode(node, root, inner);
      if (bound(node, root, inner).member)
        platform(
          "Unable to cast object of type 'Microsoft.Crm.Metadata.CrmEdmComplexType' to type 'Microsoft.OData.Edm.IEdmEntityType'.",
          '0x0',
          500,
        );
    }
    translateAggregates(step.items, root, inner);
    query.groups.push(...(step.nodes ?? []).map((node) => columnsOf(node.segments)));
    // An aggregate names a column of the table itself, whatever the path to it.
    query.aggregates.push(
      ...step.items.map(({ node, method, alias }) => ({
        method,
        alias,
        ...(node ? { path: [platformPath(node.segments).at(-1)], written: platformPath(node.segments) } : {}),
      })),
    );
  }
  const grouped = query.groups.length > 0 || query.aggregates.length > 0;
  return { ...query, grouped, text: applyText(query), run: () => runFilter?.() };
}
// The one filter, group and aggregate an $apply comes down to.
function applyText({ filter, groups, aggregates }) {
  const items = aggregates.map(({ method, path, alias }) =>
    path ? `${path} with ${method} as ${alias}` : `$count as ${alias}`,
  );
  const aggregate = items.length ? `aggregate(${items.join(',')})` : '';
  const keys = groups.map((path) => path.join('/')).join(',');
  const tail = aggregate && `,${aggregate}`;
  const group = groups.length ? `groupby((${keys})${tail})` : aggregate;
  return [filter && `filter(${filter.source})`, group].filter(Boolean).join('/');
}

// The tables whose principal key the platform reads under its own name.
export const PRINCIPAL_TABLES = { systemuser: 'SystemUser', team: 'Team' };
const platformName = (logical) => standardTableDef(logical)?.schemaName ?? logical;
/** The platform's refusal of a column a table does not have, by the name the query gave the table. */
export function attributeError(
  { logicalName },
  attribute,
  { name = platformName(logicalName), mapping = 'Platform' } = {},
) {
  return new DataError(
    `'${name}' entity doesn't contain attribute with Name = '${attribute}' and NameMapping = '${mapping}' (look up attribute by name is case-sensitive).`,
    400,
    'InvalidFetchXml',
    { innerCode: '0x80041103', entity: logicalName, attribute, unannotated: true },
  );
}
const GENERIC_SQL = (number) =>
  ` Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: ${number}`;
export const sqlError = (number) => platform(GENERIC_SQL(number), '0x80044150', 500);
const isImage = (definition) => definition?.dataverseType === 'image';

/** The platform's checks of the group columns. Answers the output name of each: a linked one carries its table's. */
export function assertGroupColumns(groups, root, model) {
  return groups.map((path) => {
    const name = path.at(-1);
    const { table } = bound({ segments: path }, root, { ...model, grouped: null });
    if (path.length > 2) noObject();
    if (path.length === 2 && PRINCIPAL_TABLES[table.logicalName])
      throw attributeError(table, 'ownerid', { name: PRINCIPAL_TABLES[table.logicalName] });
    if (path.length === 2 && table.logicalName === 'principal')
      platform(
        `The entity with a name = 'principal' with namemapping = 'Platform' was not found in the MetadataCache.LazyDynamicMetadataCache with version ${model.metadataVersion ?? 0} and timestamp ${model.metadataVersion ?? 0}`,
        '0x80041102',
      );
    if (/^_\w+_value$/.test(name)) throw attributeError(table, name);
    const definition = model.definition(table, name);
    const kind = fieldKind(definition);
    if (kind === 'datetime') {
      if (path.length > 1) noObject();
      syntax('Groupby on datetime field is not supported.');
    }
    if (kind === 'multichoice')
      platform(
        `groupby cannot be specified for attribute type MultiSelectPickList. NodeXml: <attribute name="${name}" alias="${name}" groupby="true" />`,
        '0x80050224',
      );
    return path.length > 1 ? `${table.logicalName}_${name}` : name;
  });
}
/** The platform's checks of the aggregated columns, which it reads on the table itself. */
export function assertAggregateColumns(aggregates, root, model) {
  for (const { path, method } of aggregates) {
    if (!path) continue;
    const [name] = path;
    const definition = /^_\w+_value$/.test(name) ? null : model.definition(root, name);
    if (!definition) throw attributeError(root, name);
    if (method === 'countdistinct') {
      assertCountableColumn(definition);
      continue;
    }
    const type = aggregateTypeName(definition, {
      key: name === root.idColumn,
      ordered: method === 'min' || method === 'max',
    });
    if (type)
      platform(
        `Aggregate ${method === 'min' || method === 'max' ? 'MAX or MIN' : 'AVG or SUM'} is not supported for attribute of type ${type}.`,
        '0x8004112f',
      );
  }
}
/** The refusals of the database, after the query's own. */
export function assertApplyValues({ groups, aggregates }, root, model) {
  if (
    aggregates.some(
      ({ path, method }) => path && method === 'countdistinct' && isImage(model.definition(root, path[0])),
    )
  )
    sqlError(8117);
  if (groups.some((path) => path.length === 1 && isImage(model.definition(root, path[0])))) sqlError(306);
}
/** An order by an image column has no comparison. */
export function assertOrderValues(specs, root, model) {
  if (specs.some(({ path }) => path.length === 1 && isImage(model.definition(root, path[0])))) sqlError(306);
}

// ---- $select

const BAD_SELECT_PATH =
  'Found a path with multiple navigation properties or a bad complex property path in a select clause. Please reword your query such that each level of select or expand only contains either TypeSegments or Properties.';
const isDotted = (name) => name.includes('.');

/** Follow the types a path is cast to; answers the segments after them. */
function withoutCasts(segments, table, model) {
  let at = 0;
  for (; at < segments.length && isDotted(segments[at]); at++) {
    const cast = segments[at].startsWith(NAMESPACE) ? model.table(segments[at].slice(NAMESPACE.length)) : null;
    if (!cast) syntax(`The type '${segments[at]}' is not defined in the model.`);
    if (cast.logicalName !== table.logicalName)
      syntax(`Encountered invalid type cast. '${segments[at]}' is not assignable from '${typeName({ table })}'.`);
  }
  return segments.slice(at);
}
function firstName(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'path') return node.segments.find((name) => name !== '$it');
  for (const child of [node.left, node.right, node.operand, node.target, ...(node.args ?? [])]) {
    const name = firstName(child);
    if (name) return name;
  }
  return null;
}
// The options a selected column carries are bound against its value, which has no members.
function bindColumnOptions(options, type) {
  if (options.$select?.length)
    platform(
      "Unable to cast object of type 'Microsoft.OData.Edm.EdmCoreModelPrimitiveType' to type 'Microsoft.OData.Edm.IEdmStructuredType'.",
      '0x0',
      500,
    );
  for (const node of [options.$filter?.tree, ...(options.$orderby?.items ?? []).map((item) => item.node)]) {
    const name = firstName(node);
    if (name) syntax(`Could not find a property named '${name}' on type '${type}'.`);
  }
}
/** Bind one term; answers the column it selects ({ name, member } for a member of it), or null for a navigation or a type. */
function bindTerm({ segments, star, options }, table, model) {
  const [name] = segments;
  const notNested = () => syntax(`It's not allowed to nest query options within '${segments.join('/')}' selection.`);
  if (star) return options ? notNested() : '*';
  if (segments.length > 1 && isDotted(name)) return bindCastTerm(segments, table, model);
  if (isDotted(name)) {
    if (name === `${NAMESPACE}*`) return null;
    syntax(`Can not resolve the segment identifier '${name}' in query option.`);
  }
  if (isOpen(model, name) && segments.length === 1) return null;
  if (model.navigation(table, name)) {
    if (segments.length > 1) syntax(BAD_SELECT_PATH);
    return options ? notNested() : null;
  }
  return bindColumnTerm({ name, segments, options }, table, model, notNested);
}
/** Bind a term that starts with a type cast: the column or navigation after it, read as none. */
function bindCastTerm(segments, table, model) {
  const [member, ...rest] = withoutCasts(segments, table, model);
  if (member === '*' || member === undefined)
    syntax(`Could not find a property named '*' on type '${typeName({ table })}'.`);
  if (!model.navigation(table, member)) model.assertSelected(table, member);
  if (rest.length) syntax(BAD_SELECT_PATH);
  return null;
}
/** Bind a term that names a column: the column, or { name, member } for a member of a managed property. */
function bindColumnTerm({ name, segments, options }, table, model, notNested) {
  if (model.grouped?.columns && !model.grouped.columns.has(name)) notGrouped(name);
  model.assertSelected(table, name);
  const type = model.columnType(table, name);
  if (segments.length > 1 && type === MANAGED_TYPE) {
    if (!MANAGED_MEMBERS.has(segments[1]))
      syntax(`Could not find a property named '${segments[1]}' on type '${type}'.`);
    if (segments.length > 2) syntax(BAD_SELECT_PATH);
    return options ? notNested() : { name, member: segments[1] };
  }
  if (segments.length > 1) syntax(BAD_SELECT_PATH);
  if (options) bindColumnOptions(options, type);
  return name;
}
/** Note the member a term selects of a managed property; a second member of the same column is refused. */
function addSelectedMember(members, column, member) {
  // The answer fails while it is written (live open33 select.005).
  if (members.has(column))
    throw new DataError('An item with the same key has already been added.', 500, 'DuplicateKey', {
      innerCode: '0x0',
      nosniff: false,
      repeatRequestId: false,
      unmetered: true,
    });
  members.set(column, member);
}
/**
 * Bind a $select: `columns` it names, `star` when it has every one, and the `context` list the answer states. A star drops
 * the columns before it and everything after it there.
 */
export function bindSelect(terms, table, model) {
  const columns = new Set(),
    members = new Map();
  let navigations = false;
  let context = [],
    star = false;
  for (const term of terms) {
    const bound = bindTerm(term, table, model);
    const column = bound?.name ?? bound;
    if (bound?.member) addSelectedMember(members, column, bound.member);
    if (column && column !== '*') columns.add(column);
    navigations ||= column === null && !term.segments.at(-1).endsWith('*');
    if (star) continue;
    if (column === '*') {
      star = true;
      context = context.filter((item) => !item.column);
    }
    context.push({ name: term.segments.join('/'), column: column !== null });
  }
  return {
    named: terms.length > 0,
    star,
    navigations,
    columns: [...columns],
    members,
    context: [...new Set(context.map((item) => item.name))],
  };
}
/** A star leads a user or a team to the platform's owner relationships, which it reads by a key their tables do not have. */
export function assertOwnStar(items, table) {
  const starred = items.some((item) => item.star && !item.ref);
  if (starred && PRINCIPAL_TABLES[table.logicalName])
    throw attributeError(table, 'ownerid', { name: PRINCIPAL_TABLES[table.logicalName] });
}
/** The text of a bound $select as the query reads it: '' for none. */
export const selectText = ({ star, columns }) => (star ? '*' : columns.join(','));

// ---- $expand

const TRAVERSES =
  'Found a path traversing multiple navigation properties. Please rephrase the query such that each expand path contains only type segments and navigation properties.';
// What the platform answers for a path the service could bind but not read.
const PATH_FAULTS = {
  reference: (single) => [NO_OBJECT, '0x0', 500, single],
  type: (single) =>
    single
      ? [NO_OBJECT, '0x0', 500]
      : [
          "Unable to cast object of type 'Microsoft.OData.UriParser.TypeSegment' to type 'Microsoft.OData.UriParser.NavigationPropertySegment'.",
          '0x0',
          500,
        ],
  segment: () => [
    "A segment 'NavigationPropertySegment' within the select or expand query option is not supported.",
    '0x80060888',
  ],
};
/** Refuse the expand paths the platform cannot read, when it reads them. */
export function assertExpandPaths(items, single) {
  for (const item of items) {
    // A cast after a navigation fails while the answer is written, without the headers a refusal gets (live open19
    // expand.067, open20 rowexpand.028).
    if (item.fault === 'segment')
      throw new DataError(PATH_FAULTS.segment()[0], 400, 'InvalidQuery', {
        innerCode: PATH_FAULTS.segment()[1],
        httpStatus: 400,
        nosniff: false,
        repeatRequestId: false,
        unmetered: true,
      });
    if (item.fault) platform(...PATH_FAULTS[item.fault](single).slice(0, 3));
    assertExpandPaths(item.expand, single);
  }
}

/** Refuse an expand path that names a column, or a cast to nothing the table has, before the navigation is bound. */
function assertColumnPath({ name, next, typed, first }, table, model) {
  if (next && next !== '$ref' && model.hasColumn(table, name) && model.columnType(table, name) === MANAGED_TYPE)
    syntax(
      MANAGED_MEMBERS.has(next)
        ? `Property '${next}' on type '${MANAGED_TYPE}' is not a navigation property or complex property. Only navigation properties can be expanded.`
        : `Could not find a property named '${next}' on type '${MANAGED_TYPE}'.`,
    );
  if (typed && (!name || !model.hasColumn(table, name)))
    syntax(`Could not find a property named '${first}' on type '${typeName({ table })}'.`);
  if (next === '$ref' && model.hasColumn(table, name))
    syntax(
      "Segment '$ref' is not valid in expand path. Before navigation property, only type segment or entity or complex property can exist.",
    );
}
function bindPath({ segments }, table, model) {
  if (segments[0] === '$ref') return { fault: 'reference', navigation: '$ref' };
  const rest = withoutCasts(segments, table, model);
  const typed = rest.length < segments.length;
  const [name, next, ...more] = rest;
  const navigation = name && model.navigation(table, name);
  if (!navigation) {
    assertColumnPath({ name, next, typed, first: segments[0] }, table, model);
    bindNavigation(name, table, model);
  }
  const bindings = {
    navigation: name,
    target: navigation.target,
    many: navigation.many,
    ...(typed ? { fault: 'type' } : {}),
  };
  if (next === undefined) return bindings;
  if (next === '$ref' || next === '$count') return { ...bindings, ref: next };
  if (!isDotted(next)) syntax(TRAVERSES);
  if (withoutCasts([next, ...more], navigation.target, model).length) syntax(TRAVERSES);
  return { ...bindings, fault: 'segment' };
}
function bindOptions(options, path, table, model) {
  const { navigation, target } = path;
  const inner = { ...model, it: model.it ?? table, grouped: null };
  if (options.$apply) inner.grouped = bindApply(options.$apply, target, inner);
  if (options.$compute) inner.grouped = bindStep({ kind: 'compute', items: options.$compute }, target, inner);
  if (options.$filter) bindFilter(options.$filter.tree, target, inner);
  if (options.$orderby) bindOrder(options.$orderby.items, target, inner);
  const select = bindSelect(options.$select ?? [], target, inner);
  const expand = bindExpand(options.$expand ?? [], target, inner);
  if (options.$levels != null) assertExpandLevels({ navigation, levels: options.$levels }, table, target);
  const outputs = options.$apply && inner.grouped ? [...(inner.grouped.columns ?? []), ...inner.grouped.aliases] : [];
  return {
    inner,
    select,
    expand,
    outputs,
    context: [...new Set([...optionContext({ select, expand }), ...outputs])],
  };
}
/**
 * Bind every term of an $expand; a star stands for each navigation of the table no term names, after the named ones. A
 * navigation named more than once is one expansion (live open24 twice.*).
 */
export function bindExpand(terms, table, model) {
  const items = terms.flatMap((term) => {
    const options = term.options ?? {};
    const names = term.star
      ? model.navigations(table).map((name) => [name, ...term.segments.slice(1)])
      : [term.segments];
    return names.map((segments) => {
      const path = { ...bindPath({ segments }, table, model), pairs: term.pairs ?? [] };
      if (!path.target) return { ...path, expand: [], options };
      return { ...path, star: term.star, options, ...bindOptions(options, path, table, model) };
    });
  });
  const named = new Set(items.filter((item) => !item.star).map((item) => item.navigation));
  return mergeExpansions([
    ...items.filter((item) => !item.star),
    ...items.filter((item) => item.star && !named.has(item.navigation)),
  ]);
}
// One item for every navigation and every reference, where the first of them stood.
function mergeExpansions(items) {
  const merged = new Map();
  for (const item of items) {
    const key = `${item.navigation}/${item.ref ?? ''}`;
    merged.set(key, merged.has(key) ? mergeExpansion(item, merged.get(key)) : item);
  }
  return [...merged.values()];
}
// The options of the later term, with the columns and the expansions of both, its own first.
function mergeExpansion(item, earlier) {
  if (!item.select || !earlier.select) return item;
  const select = mergeSelects(item.select, earlier.select);
  const expand = mergeExpansions([...item.expand, ...earlier.expand]);
  return { ...item, select, expand, context: [...new Set([...optionContext({ select, expand }), ...item.outputs])] };
}
function mergeSelects(later, earlier) {
  if (!later.named || !earlier.named) return later.named ? later : earlier;
  const star = [later, earlier].find((select) => select.star);
  return {
    named: true,
    star: Boolean(star),
    navigations: later.navigations || earlier.navigations,
    columns: [...new Set([...later.columns, ...earlier.columns])],
    context: star ? star.context : [...new Set([...later.context, ...earlier.context])],
  };
}
/** What the context URL states of a bound term. */
const contextOf = ({ navigation, ref, context = [] }) =>
  ref ? `${navigation}/$ref()` : `${navigation}(${context.join(',')})`;
// The navigations a list of columns gains from an $expand of their references.
const addedReferences = ({ select, expand }) =>
  select.named && !select.star ? expand.filter((item) => item.ref === '$ref').map((item) => item.navigation) : [];
/** The names the context URL gives for a bound $select and $expand. */
export const optionContext = (bound) => [
  ...new Set([...bound.select.context, ...addedReferences(bound), ...bound.expand.map(contextOf)]),
];
const isUnnamed = (select) => Boolean(select?.named) && !select.star && !select.columns.length;
/** An expansion whose own navigations are read with it in one query. */
const isJoined = (item) => item.expand.some((inner) => !inner.ref);
/**
 * How the rows of a bound expansion are written: every column, the columns that hold a value (with or without the row
 * version), or the named ones. A row read refuses a list that names navigations; a collection read and the second level
 * read every column for it, and the separate query of a collection's children reads their key.
 */
export function expandedColumns(item, { single, depth }) {
  if (!item.select) return 'all';
  if (item.select.star) return 'held';
  if (!isUnnamed(item.select)) return item.select.named ? 'named' : 'all';
  if (!single && depth === 1 && item.many && !isJoined(item)) return 'key';
  return single && depth === 1 ? 'unversioned' : 'held';
}
/** A row read refuses the navigations a first-level $select names; a reference beside another expansion adds one. */
export function assertRowSelects(items) {
  for (const item of items) {
    const { select } = item;
    if (!select || select.star) continue;
    if (select.navigations || (isJoined(item) && addedReferences(item).length))
      syntax('The navigation properties are not supported with $select clause');
  }
}
/** Whether a list of expansions reads rows beside its references: the references are then written last, in their own form. */
export const readsRows = (items) => items.some((item) => !item.ref);
/** The expansions in the order they are read: one for every navigation, its rows before its reference. */
export function readExpansions(items) {
  const kept = new Map();
  for (const item of items) {
    const held = kept.get(item.navigation);
    if (!held || (held.ref && !item.ref)) kept.set(item.navigation, item);
  }
  const unique = [...kept.values()];
  return readsRows(unique) ? [...unique.filter((item) => !item.ref), ...unique.filter((item) => item.ref)] : unique;
}
/** A named column list has no place for a reference the query does not read beside other rows (live open24 owner.*). */
export function assertReferences({ select, expand }) {
  if (!select.named || select.star || !readsRows(expand)) return;
  // The answer fails while it is written, so it has none of the headers a refusal gets (live open24 owner.000).
  if (readExpansions(expand).some((item) => item.ref === '$ref'))
    throw new DataError(NO_OBJECT, 500, 'InternalError', {
      innerCode: '0x0',
      nosniff: false,
      repeatRequestId: false,
      unmetered: true,
    });
}
/** Translate the filters and orders of a bound $expand; answers the checks that run with the query. */
export function translateExpand(items, model, single) {
  const checks = [];
  for (const item of items) {
    if (!item.target) continue;
    if (item.expand.some((inner) => inner.star && !inner.ref) && PRINCIPAL_TABLES[item.target.logicalName]) {
      if (!single)
        syntax(
          "The navigation property 'owner_principalattributeaccessmap' can't be expanded. Only many-to-one relationships are supported for nested expansion.",
        );
      checks.push(() => assertOwnStar(item.expand, item.target));
    }
    const { $filter, $orderby } = item.options;
    if ($filter) {
      checks.push(convertFilter($filter.tree, item.target, item.inner));
      checks.push(() => assertOwnColumns($filter.tree, item.target, item.inner));
    }
    if ($orderby)
      checks.push(...orderChildren(item, translateOrder($orderby.items, item.target, item.inner), model, single));
    checks.push(...translateExpand(item.expand, model, single));
  }
  return checks;
}
// An order through a lookup of the expanded rows reads its column on those rows, once; without one there the order names a
// link the query does not have (live open24 order.*).
function orderChildren(item, specs, model, single) {
  const checks = [];
  const order = new Map();
  for (const { path, descending } of specs) {
    const own =
      path.length > 1 && !item.expand.some((inner) => inner.navigation === path[0])
        ? model.ownOrder(item.target, path)
        : { path };
    if (own.link)
      checks.push(() => {
        if (own.declared && !single) sqlError(207);
        platform(`Link entity with name or alias ${own.link} is not found`, '0x80041108');
      });
    else if (!order.has(own.path.join('/'))) order.set(own.path.join('/'), { path: own.path, descending });
  }
  item.order = [...order.values()];
  return checks;
}
// `$it` is bound against the row of the request, and read on the expanded one.
function assertOwnColumns(node, table, model) {
  if (!node || typeof node !== 'object') return;
  if (
    node.type === 'path' &&
    node.segments[0] === '$it' &&
    node.segments.length === 2 &&
    !model.hasColumn(table, node.segments[1])
  )
    throw attributeError(table, node.segments[1], { mapping: 'Logical' });
  for (const key of ['left', 'right', 'operand']) assertOwnColumns(node[key], table, model);
}
// The number of children has no other limit than that of the page.
const topText = (text) => (BigInt(text.replace('+', '')) > 2147483647n ? '2147483647' : text);
/** The text of a bound and translated $expand as the query reads it. */
export function expandText(items, { single = false, depth = 1 } = {}) {
  return readExpansions(items)
    .map((item) => {
      const columns = expandedColumns(item, { single, depth });
      if (item.ref) return `${item.navigation}/${item.ref}`;
      const { options } = item;
      const pairs = [
        columns === 'named' && ['$select', selectText(item.select)],
        columns === 'key' && ['$select', item.target.idColumn],
        options.$filter && ['$filter', options.$filter.source.trim()],
        item.order?.length && ['$orderby', orderText(item.order)],
        options.$top != null && ['$top', topText(options.$top)],
        ...['$skip', '$count', '$search', '$levels'].map((name) => options[name] != null && [name, options[name]]),
        item.expand.length && ['$expand', expandText(item.expand, { single, depth: depth + 1 })],
      ].filter(Boolean);
      return pairs.length ? `${item.navigation}(${pairs.map((pair) => pair.join('=')).join(';')})` : item.navigation;
    })
    .join(',');
}
