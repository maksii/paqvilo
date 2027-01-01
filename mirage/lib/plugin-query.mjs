import { DataError } from './data-error.mjs';
import { sdkValueToRecord, unsupportedSdk } from './plugin-sdk-values.mjs';
import { CRM_FUNCTIONS, FETCHXML_TYPED_NULL_INEQUALITY_KINDS } from './dataverse-conditions.mjs';
import { fieldKind } from './dataverse-values.mjs';
import { parseODataExpression } from './odata-query.mjs';
import { isExactNumeric, decimalParts } from './exact-numeric.mjs';
import { queryExpressionToFetch } from './plugin-sdk-query.mjs';
import { convertSdkQuery } from './plugin-query-conversion.mjs';
const fail = (message) => {
  throw new DataError(message, 501, 'LocalPluginQueryUnsupported');
};
// A Web API lookup value property (_x_value) names the lookup column x.
const name = (value) => {
  if (typeof value === 'string') value = value.replace(/^_([a-z]\w*)_value$/i, '$1');
  if (typeof value !== 'string' || !/^[a-z]\w*$/i.test(value))
    fail('SDK query projection requires logical column names.');
  return value;
};
const inverseCrm = Object.fromEntries(
  [
    ['In', 'NotIn'],
    ['Between', 'NotBetween'],
    ['ContainValues', 'DoesNotContainValues'],
    ['EqualUserId', 'NotEqualUserId'],
    ['EqualBusinessId', 'NotEqualBusinessId'],
    ['Under', 'NotUnder'],
  ].flatMap(([left, right]) => [
    [left, right],
    [right, left],
  ]),
);
function filterOperand(node) {
  if (node.type === 'compare' || node.type === 'in') return node.left;
  if (node.type === 'string') return node.args[0];
  if (node.type === 'crm') return { type: 'path', segments: String(node.params.PropertyName?.value ?? '').split('/') };
  return null;
}
function navigationFilter(node, negate, logical, segments, context) {
  const { store } = context;
  if (!store) fail('SDK navigation filters require source relationship metadata.');
  const mapping = store.resolveMapping(logical),
    relation = store.relationshipsFor(mapping, { admin: true })[segments[0]];
  if (relation?.many !== false || relation.intersect)
    fail('A scalar SDK navigation filter requires a source-defined lookup relationship.');
  const path = { type: 'path', segments: segments.slice(1) };
  let rewritten;
  if (node.type === 'compare' || node.type === 'in') rewritten = { ...node, left: path };
  else if (node.type === 'string') rewritten = { ...node, args: [path, ...node.args.slice(1)] };
  else
    rewritten = {
      ...node,
      params: {
        ...node.params,
        PropertyName: { ...node.params.PropertyName, value: segments.slice(1).join('/') },
      },
    };
  const nullAlternative = node.type === 'compare' && node.right.kind === 'null' && (node.op === 'eq') !== negate;
  return {
    operatorName: 'And',
    conditions: [],
    filters: [],
    anyAllFilterLinkEntity: {
      $type: 'LinkEntity',
      linkFromEntityName: logical,
      linkToEntityName: relation.entity,
      linkFromAttributeName: relation.from,
      linkToAttributeName: relation.to,
      joinOperator: nullAlternative ? 'NotAny' : 'Any',
      columns: { allColumns: false, columns: [] },
      orders: [],
      linkEntities: [],
      linkCriteria: filterNode(rewritten, nullAlternative ? !negate : negate, relation.entity, null, context),
    },
  };
}
function collectionFilter(node, negate, logical, variable, context) {
  const { store } = context,
    path = variable && node.path[0] === variable ? node.path.slice(1) : node.path;
  if (!store || path.length !== 1) fail('SDK collection filters require one source-defined relationship.');
  const mapping = store.resolveMapping(logical),
    relation = store.relationshipsFor(mapping, { admin: true })[path[0]];
  if (!relation || relation.many === false) fail('SDK collection filter requires a collection relationship.');
  const anti = (node.kind === 'all') !== negate;
  let body = node.body
    ? filterNode(node.body, negate, relation.entity, node.variable, context)
    : { operatorName: 'And', conditions: [], filters: [] };
  if (node.body && anti) {
    // A WHERE predicate selects only true, while OData lambdas retain
    // unknown: all(P) needs no child where P is not true; not any(P)
    // needs no child where P is not false. Complement the complete body
    // against this row's source key, preserving nested Kleene logic.
    const primary = store.resolveMapping(relation.entity).idColumn;
    body = {
      operatorName: 'And',
      conditions: [],
      filters: [],
      anyAllFilterLinkEntity: {
        $type: 'LinkEntity',
        linkFromEntityName: relation.entity,
        linkToEntityName: relation.entity,
        linkFromAttributeName: primary,
        linkToAttributeName: primary,
        joinOperator: 'NotAny',
        columns: { allColumns: false, columns: [] },
        orders: [],
        linkEntities: [],
        linkCriteria: body,
      },
    };
  }
  const root = {
    $type: 'LinkEntity',
    linkFromEntityName: logical,
    linkToEntityName: relation.intersect?.entity ?? relation.entity,
    linkFromAttributeName: relation.from,
    linkToAttributeName: relation.intersect?.from ?? relation.to,
    joinOperator: anti ? 'NotAny' : 'Any',
    columns: { allColumns: false, columns: [] },
    orders: [],
    linkCriteria: relation.intersect ? { operatorName: 'And', conditions: [], filters: [] } : body,
    linkEntities: relation.intersect
      ? [
          {
            $type: 'LinkEntity',
            linkFromEntityName: relation.intersect.entity,
            linkToEntityName: relation.entity,
            linkFromAttributeName: relation.intersect.to,
            linkToAttributeName: relation.to,
            joinOperator: 'Inner',
            columns: { allColumns: false, columns: [] },
            orders: [],
            linkCriteria: body,
            linkEntities: [],
          },
        ]
      : [],
  };
  return { operatorName: 'And', conditions: [], filters: [], anyAllFilterLinkEntity: root };
}
function stringFilter(node, negate, variable, { literal, column, nullsMatch }) {
  const value = literal(node.args[1]);
  if (typeof value !== 'string') fail('SDK string filters require a string literal.');
  // SQL Like escaping preserves literal %, _ and [ characters in contains and startswith.
  const escaped = value.replaceAll('[', '[[]').replaceAll('%', '[%]').replaceAll('_', '[_]');
  const like = node.name === 'contains' || node.name === 'startswith';
  let operatorName;
  if (like) operatorName = negate ? 'NotLike' : 'Like';
  else operatorName = negate ? 'DoesNotEndWith' : 'EndsWith';
  let pattern;
  if (node.name === 'contains') pattern = '%' + escaped + '%';
  else if (node.name === 'startswith') pattern = escaped + '%';
  else pattern = value;
  const attributeName = column(node.args[0], variable);
  const condition = { attributeName, operatorName, values: [pattern] };
  // The negated operators take a row without a value, as a $filter of the Dataverse dialect and a portal's do (nullsMatch);
  // the extended dialect keeps it unknown, as the comparisons below do.
  const guard = negate && !nullsMatch ? [{ attributeName, operatorName: 'NotNull', values: [] }] : [];
  return { operatorName: 'And', filters: [], conditions: [...guard, condition] };
}
function crmFilter(node, negate, logical, variable, context) {
  const { store, column } = context,
    attributeName = column(
      { type: 'path', segments: String(node.params.PropertyName?.value ?? '').split('/') },
      variable,
    ),
    value = (key) => (node.params[key]?.type === 'array' ? node.params[key].values : node.params[key]?.value);
  let values;
  if (node.shape === 'list') values = value('PropertyValues');
  else if (node.shape === 'pair') values = [value('PropertyValue1'), value('PropertyValue2')];
  else if (node.shape === 'one') values = [value('PropertyValue')];
  else values = [];
  if (!Array.isArray(values)) fail('Dataverse condition values require a literal list.');
  const condition = { attributeName, operatorName: node.name, values };
  if (!negate) return { operatorName: 'And', filters: [], conditions: [condition] };
  // OData negation retains unknown/null operands. In particular the native
  // DoesNotContainValues operator alone also accepts an empty choices value.
  const conditions = [{ attributeName, operatorName: 'NotNull', values: [] }];
  if (inverseCrm[node.name])
    return {
      operatorName: 'And',
      filters: [],
      conditions: [...conditions, { ...condition, operatorName: inverseCrm[node.name] }],
    };
  if (!store) fail('Negating this Dataverse function requires its source primary-key binding.');
  const primary = store.resolveMapping(logical).idColumn;
  // Relative dates, fiscal periods and caller sets do not all have public
  // inverse SDK operators. An anti-semi join to this row's exact source key
  // complements the shared predicate without guessing clock/date bounds.
  return {
    operatorName: 'And',
    filters: [],
    conditions,
    anyAllFilterLinkEntity: {
      $type: 'LinkEntity',
      linkFromEntityName: logical,
      linkToEntityName: logical,
      linkFromAttributeName: primary,
      linkToAttributeName: primary,
      joinOperator: 'NotAny',
      columns: { allColumns: false, columns: [] },
      orders: [],
      linkEntities: [],
      linkCriteria: { operatorName: 'And', filters: [], conditions: [condition] },
    },
  };
}
/* NOSONAR */ function comparisonFilter(node, negate, logical, variable, { column, literal, store }) {
  const attributeName = column(node.left, variable);
  const operatorName =
    node.right?.value === null
      ? ({ eq: negate ? 'NotNull' : 'Null', ne: negate ? 'Null' : 'NotNull' }[node.op] ??
        fail('Unsupported null comparison.'))
      : ({
          eq: negate ? 'NotEqual' : 'Equal',
          ne: negate ? 'Equal' : 'NotEqual',
          gt: negate ? 'LessEqual' : 'GreaterThan',
          ge: negate ? 'LessThan' : 'GreaterEqual',
          lt: negate ? 'GreaterEqual' : 'LessThan',
          le: negate ? 'GreaterThan' : 'LessEqual',
        }[node.op] ?? fail('Unsupported comparison.'));
  const compareColumns = node.right?.type === 'path';
  const condition = {
    attributeName,
    operatorName,
    ...(compareColumns ? { compareColumns: true } : {}),
    values: node.right?.value === null ? [] : [compareColumns ? column(node.right, variable) : literal(node.right)],
  };
  // The equivalent FetchXML literal inequality can match a stored null. OData retains unknown for these column types,
  // including when a predicate is inverted as part of an any/all expression.
  const needsNullGuard =
    operatorName === 'NotEqual' &&
    !compareColumns &&
    FETCHXML_TYPED_NULL_INEQUALITY_KINDS.has(fieldKind(store?.fieldDefinition?.(logical, attributeName)));
  return {
    operatorName: 'And',
    filters: [],
    conditions: needsNullGuard ? [{ attributeName, operatorName: 'NotNull', values: [] }, condition] : [condition],
  };
}
/* NOSONAR */ function filterNode(node, negate, logical, variable, context) {
  if (node.type === 'not') return filterNode(node.operand, !negate, logical, variable, context);
  if (node.type === 'literal' && (typeof node.value === 'boolean' || node.value === null)) {
    const passes = node.value !== null && node.value !== negate;
    return {
      operatorName: 'And',
      filters: [],
      conditions: passes
        ? []
        : [
            {
              attributeName: context.store?.resolveMapping(logical).idColumn ?? logical + 'id',
              operatorName: 'Null',
              values: [],
            },
          ],
    };
  }
  if (node.type === 'path')
    return filterNode(
      { type: 'compare', op: 'eq', left: node, right: { type: 'literal', kind: 'boolean', value: true } },
      negate,
      logical,
      variable,
      context,
    );
  if (node.type === 'compare' && node.left.type === 'literal' && node.right.type === 'path')
    return filterNode(
      {
        ...node,
        left: node.right,
        right: node.left,
        op: { eq: 'eq', ne: 'ne', lt: 'gt', le: 'ge', gt: 'lt', ge: 'le' }[node.op],
      },
      negate,
      logical,
      variable,
      context,
    );
  const operand = filterOperand(node),
    segments = variable && operand?.segments?.[0] === variable ? operand.segments.slice(1) : operand?.segments;
  if (segments?.length > 1) return navigationFilter(node, negate, logical, segments, context);
  if (['and', 'or'].includes(node.type))
    return {
      operatorName: (node.type === 'and') !== negate ? 'And' : 'Or',
      conditions: [],
      filters: [
        filterNode(node.left, negate, logical, variable, context),
        filterNode(node.right, negate, logical, variable, context),
      ],
    };
  if (node.type === 'lambda') return collectionFilter(node, negate, logical, variable, context);
  if (node.type === 'string') return stringFilter(node, negate, variable, context);
  if (node.type === 'in')
    return {
      operatorName: 'And',
      filters: [],
      conditions: [
        {
          attributeName: context.column(node.left, variable),
          operatorName: negate ? 'NotIn' : 'In',
          values: node.values.map(context.literal),
        },
      ],
    };
  if (node.type === 'crm') return crmFilter(node, negate, logical, variable, context);
  if (node.type === 'compare') return comparisonFilter(node, negate, logical, variable, context);
  fail('SDK read observer query conversion requires explicit support for ' + node.type + '.');
}
/** Source-preserving subset for local OData reads. This is not a claim about
 * the portal's proprietary OData-to-Dataverse query conversion. */
export function odataToSdkQuery(entity, params = {}, store, { nullsMatch = false } = {}) {
  const p = params instanceof URLSearchParams ? Object.fromEntries(params) : params;
  // Counts, expansion, aggregation and transport paging stay on the read route;
  // the typed query describes the root selection, rather than deleting those
  // independent options when an observer is installed.
  const literal = (node) => {
    if (node?.type !== 'literal') fail('SDK query condition must use a literal.');
    if (isExactNumeric(node.value))
      return { $type: decimalParts(node.value).scale ? 'Decimal' : 'Int64', value: node.value.value };
    if (node.kind === 'guid') return { $type: 'Guid', value: node.value };
    if (node.kind === 'datetime') return { $type: 'DateTime', value: node.value };
    return node.value;
  };
  const column = (node, variable = null) => {
    if (variable && node?.type === 'path' && node.segments[0] === variable)
      node = { ...node, segments: node.segments.slice(1) };
    if (node?.type !== 'path' || node.segments.length !== 1)
      fail('SDK read observers require a direct attribute condition.');
    return name(node.segments[0]);
  };
  const filter = (node, negate = false, logical = entity, variable = null) =>
    filterNode(node, negate, logical, variable, { store, literal, column, nullsMatch });
  const top = p.$top === undefined ? null : Number(p.$top);
  if (top !== null && (!Number.isInteger(top) || top < 0)) fail('Invalid SDK query top count.');
  const orderLinks = [],
    orderPaths = new Map();
  const orderColumn = (text) => {
    const segments = text.split('/');
    if (segments.length === 1) return { attributeName: name(text) };
    if (!store) fail('SDK navigation order requires source relationship metadata.');
    let logical = entity,
      list = orderLinks,
      prefix = '',
      alias;
    for (const navigation of segments.slice(0, -1)) {
      prefix += '/' + navigation;
      let link = orderPaths.get(prefix);
      if (!link) {
        const relation = store.relationshipsFor(store.resolveMapping(logical), { admin: true })[navigation];
        if (relation?.many !== false || relation.intersect) fail('SDK order requires a single-valued source lookup.');
        link = {
          $type: 'LinkEntity',
          linkFromEntityName: logical,
          linkToEntityName: relation.entity,
          linkFromAttributeName: relation.from,
          linkToAttributeName: relation.to,
          joinOperator: 'LeftOuter',
          entityAlias: 'observer_order_' + orderPaths.size,
          columns: { allColumns: false, columns: [] },
          linkCriteria: { operatorName: 'And', conditions: [], filters: [] },
          orders: [],
          linkEntities: [],
        };
        list.push(link);
        orderPaths.set(prefix, link);
      }
      logical = link.linkToEntityName;
      list = link.linkEntities;
      alias = link.entityAlias;
    }
    return { attributeName: name(segments.at(-1)), entityName: alias };
  };
  const orders = p.$orderby
    ? String(p.$orderby)
        .split(',')
        .map((text) => {
          const match = /^\s*([\w/]+)(?:\s+(asc|desc))?\s*$/i.exec(text);
          if (!match) fail('Unsupported SDK order expression.');
          return { ...orderColumn(match[1]), descending: match[2]?.toLowerCase() === 'desc' };
        })
    : [];
  const selected = p.$select
    ? String(p.$select)
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
    : [];
  const allColumns = !p.$select || selected.includes('*');
  return {
    $type: 'QueryExpression',
    entityName: entity,
    columnSet: {
      allColumns,
      columns: allColumns ? [] : selected.map(name),
    },
    criteria: p.$filter
      ? filter(
          parseODataExpression(p.$filter, {
            aliases: Object.fromEntries(Object.entries(p).filter(([key]) => key.startsWith('@'))),
          }),
        )
      : { operatorName: 'And', conditions: [], filters: [] },
    orders,
    topCount: top,
    distinct: false,
    linkEntities: orderLinks,
    pageInfo: { count: 0, pageNumber: 0, pagingCookie: null, returnTotalRecordCount: false },
  };
}

// Project simple SDK queries back to OData for reads without the typed FetchXML adapter.
function sdkQueryName(value) {
  if (typeof value !== 'string' || !/^[a-z]\w*$/i.test(value)) unsupportedSdk('Unsupported SDK query column.');
  return value;
}

function sdkQueryLiteral(value) {
  value = sdkValueToRecord(value);
  if (value === null) return 'null';
  if (isExactNumeric(value)) return value.value;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return "'" + value.replaceAll("'", "''") + "'";
  unsupportedSdk('Unsupported SDK query value.');
}

function simpleSdkCondition(c, attribute, values) {
  const ops = { Equal: 'eq', NotEqual: 'ne', GreaterThan: 'gt', GreaterEqual: 'ge', LessThan: 'lt', LessEqual: 'le' };
  if (ops[c.operatorName] && values.length === 1)
    return `${attribute} ${ops[c.operatorName]} ${c.compareColumns ? sdkQueryName(values[0]) : sdkQueryLiteral(values[0])}`;
  return setSdkCondition(c, attribute, values);
}

function setSdkCondition(c, attribute, values) {
  if (['Null', 'NotNull'].includes(c.operatorName) && !values.length)
    return `${attribute} ${c.operatorName === 'Null' ? 'eq' : 'ne'} null`;
  if (['In', 'NotIn'].includes(c.operatorName) && values.length)
    return (
      '(' +
      values
        .map((v) => `${attribute} ${c.operatorName === 'In' ? 'eq' : 'ne'} ${sdkQueryLiteral(v)}`)
        .join(c.operatorName === 'In' ? ' or ' : ' and ') +
      ')'
    );
  return undefined;
}

function supportedLikePattern(inner) {
  return !['%', '_', '['].some((character) => inner.replace(/\[\[\]|\[%\]|\[_\]/g, '').includes(character));
}

function likePredicate(leading, trailing, attribute, decoded) {
  if (leading && trailing) return `contains(${attribute},${sdkQueryLiteral(decoded)})`;
  if (leading) return `endswith(${attribute},${sdkQueryLiteral(decoded)})`;
  if (trailing) return `startswith(${attribute},${sdkQueryLiteral(decoded)})`;
  return `${attribute} eq ${sdkQueryLiteral(decoded)}`;
}

function likeSdkCondition(c, attribute, values) {
  if (['Like', 'NotLike'].includes(c.operatorName) && values.length === 1 && typeof values[0] === 'string') {
    const value = values[0];
    const leading = value.startsWith('%'),
      trailing = value.endsWith('%');
    const inner = value.slice(leading ? 1 : 0, trailing ? -1 : value.length);
    const decoded = inner.replace(/\[\[\]|\[%\]|\[_\]/g, (match) => ({ '[[]': '[', '[%]': '%', '[_]': '_' })[match]);
    if (supportedLikePattern(inner)) {
      const predicate = likePredicate(leading, trailing, attribute, decoded);
      return c.operatorName === 'NotLike' ? `not (${predicate})` : predicate;
    }
  }
  return undefined;
}

function functionSdkCondition(c, attribute, values) {
  const fn = CRM_FUNCTIONS[c.operatorName];
  if (!fn) return undefined;
  const parameters = [`PropertyName=${sdkQueryLiteral(attribute)}`];
  if (fn.values === 'list') parameters.push(`PropertyValues=[${values.map(sdkQueryLiteral).join(',')}]`);
  else if (fn.values === 'pair' && values.length === 2)
    parameters.push(`PropertyValue1=${sdkQueryLiteral(values[0])}`, `PropertyValue2=${sdkQueryLiteral(values[1])}`);
  else if (fn.values === 'one' && values.length === 1) parameters.push(`PropertyValue=${sdkQueryLiteral(values[0])}`);
  else if (fn.values !== 'none' || values.length) unsupportedSdk('Unsupported SDK condition values.');
  return `Microsoft.Dynamics.CRM.${c.operatorName}(${parameters.join(',')})`;
}

function sdkCondition(c) {
  if (c.entityName) unsupportedSdk('SDK alias conditions require a configured mock.');
  const attribute = sdkQueryName(c.attributeName),
    values = c.values ?? [];
  const simple = simpleSdkCondition(c, attribute, values);
  if (simple !== undefined) return simple;
  if (
    ['BeginsWith', 'DoesNotBeginWith', 'EndsWith', 'DoesNotEndWith'].includes(c.operatorName) &&
    values.length === 1
  ) {
    const predicate = `${c.operatorName.includes('Begin') ? 'startswith' : 'endswith'}(${attribute},${sdkQueryLiteral(values[0])})`;
    return c.operatorName.startsWith('DoesNot') ? `not (${predicate})` : predicate;
  }
  const like = likeSdkCondition(c, attribute, values);
  if (like !== undefined) return like;
  const fn = functionSdkCondition(c, attribute, values);
  if (fn !== undefined) return fn;
  unsupportedSdk('Unsupported SDK condition operator: ' + c.operatorName);
}

function sdkFilter(f) {
  if (f.anyAllFilterLinkEntity) unsupportedSdk('Collection criteria require the typed FetchXML execution adapter.');
  if (!['And', 'Or'].includes(f.operatorName ?? 'And')) unsupportedSdk('Unsupported SDK filter operator.');
  return [...(f.conditions ?? []).map(sdkCondition), ...(f.filters ?? []).map(sdkFilter).filter(Boolean)]
    .map((v) => '(' + v + ')')
    .join(f.operatorName === 'Or' ? ' or ' : ' and ');
}

function sdkOrderParameter(order) {
  return sdkQueryName(order.attributeName) + (order.descending ? ' desc' : ' asc');
}

export function sdkQueryParameters(query) {
  if (query.pageInfo?.returnTotalRecordCount === true)
    unsupportedSdk('SDK total counts require the Fetch/QueryExpression execution adapter.');
  if (query.linkEntities?.length)
    unsupportedSdk('Linked QueryExpression requires the typed FetchXML execution adapter.');
  const params = {};
  if (query.distinct || query.pageInfo?.pageNumber > 1 || query.pageInfo?.pagingCookie)
    unsupportedSdk('SDK distinct/continuation requires an explicit adapter.');
  if (query.orders?.length) params.$orderby = query.orders.map(sdkOrderParameter).join(',');
  if (query.$type === 'QueryByAttribute') {
    if (query.attributes?.length !== query.values?.length) unsupportedSdk('SDK attribute query length mismatch.');
    params.$filter = (query.attributes ?? [])
      .map((attributeName, i) => sdkCondition({ attributeName, operatorName: 'Equal', values: [query.values[i]] }))
      .join(' and ');
  } else params.$filter = sdkFilter(query.criteria ?? {});
  if (query.topCount != null) params.$top = query.topCount;
  else if (query.pageInfo?.count > 0) params.$top = query.pageInfo.count;
  if (!query.columnSet?.allColumns && query.columnSet?.columns?.length)
    params.$select = query.columnSet.columns.map(sdkQueryName).join(',');
  return params;
}

export function sameSdkQuery(left, right) {
  const falseDefaults = new Set([
    'noLock',
    'distinct',
    'isQuickFindFilter',
    'compareColumns',
    'descending',
    'returnTotalRecordCount',
    'allColumns',
  ]);
  const normalized = (value) => {
    if (Array.isArray(value)) return value.map(normalized);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, item]) => [key, normalized(item)])
        .filter(
          ([key, item]) =>
            item != null &&
            !(key === '$type' && item === 'ColumnSet' && ('columns' in value || 'allColumns' in value)) &&
            !(falseDefaults.has(key) && item === false) &&
            !(['count', 'pageNumber'].includes(key) && item === 0) &&
            !(typeof item === 'object' && Object.keys(item).length === 0),
        )
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  };
  return JSON.stringify(normalized(left)) === JSON.stringify(normalized(right));
}

const NATIVE_FETCH = 'distinct="false" useraworderby="true" no-lock="false" mapping="logical"';
const BRACED = /(value="|<value>)\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?(?="|<\/value>)/gi;

/**
 * The FetchExpression a Web API collection GET hands its RetrieveMultiple steps (recorded native reads): the root
 * selection as FetchXML on the transport's first page of 5000, GUID values braced in upper case. Transport paging,
 * counts and expansion stay on the read route. A $top keeps top= instead of the page (no native capture), and an
 * empty filter is left out (no native capture). hidden names the primary key the Web API added to the client's
 * $select, which the native FetchXML leaves out. Answers null when the query has no FetchXML form here.
 */
export function webApiFetchExpression(query, store, { hidden } = {}) {
  let xml;
  try {
    xml = queryExpressionToFetch(query, store);
  } catch {
    return null;
  }
  const top = /^<fetch\b[^>]*\btop="(\d+)"/.exec(xml)?.[1];
  const paging = top ? ` top="${top}"` : ' page="1" count="5000"';
  xml = xml
    .replace(/^<fetch\b[^>]*>/, `<fetch ${NATIVE_FETCH}${paging}>`)
    .replaceAll('<filter type="and"></filter>', '')
    .replace(BRACED, (_, head, id) => `${head}{${id.toUpperCase()}}`);
  if (hidden) xml = xml.replace(`<attribute name="${hidden}" />`, '');
  return { $type: 'FetchExpression', query: xml };
}

/** The QueryExpression a step's edited Web API FetchExpression asks for, without the transport page it was shown. */
export function webApiFetchToQuery(xml, store) {
  const plain = xml
    .replace(/^<fetch\b[^>]*>/, (head) => head.replace(/\s(?:page|count|useraworderby)="[^"]*"/g, ''))
    .replace(BRACED, (_, head, id) => `${head}${id.toLowerCase()}`);
  return convertSdkQuery(store, 'FetchXmlToQueryExpression', { FetchXml: plain }).Query;
}

/**
 * The paging cookie of a RetrieveMultiple result as native steps see it (recorded native reads, crud, associate,
 * upsert): a paged FetchExpression (a Web API collection GET) names its first and last primary keys, braced in upper
 * case; any other read (the platform's own existence and intersect reads) has an empty cookie. An empty page answers
 * an empty cookie (no native capture). order ([{ name, last, first }]) is the page's $orderby column values (the
 * read's paging order): each one comes before the primary key element, as the HTTP skiptoken carries it.
 */
export function readPagingCookie(query, idColumn, ids, order = []) {
  const page = query?.$type === 'FetchExpression' ? /^<fetch\b[^>]*\bpage="(\d+)"/.exec(query.query)?.[1] : null;
  if (!page || !ids.length || ids.some((id) => id == null)) return '';
  const braced = (id) => `{${String(id).toUpperCase()}}`;
  const XML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  const attribute = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => XML[ch]);
  const columns = order
    .filter((column) => /^[A-Za-z_][\w.-]*$/.test(column.name) && column.name !== idColumn)
    .map(
      (column) =>
        `<${column.name} last="${attribute(column.last)}" first="${attribute(column.first)}"${column.lastEmpty ? ' lastempty="1"' : ''} />`,
    )
    .join('');
  return `<cookie page="${page}">${columns}<${idColumn} last="${braced(ids.at(-1))}" first="${braced(ids[0])}" /></cookie>`;
}
