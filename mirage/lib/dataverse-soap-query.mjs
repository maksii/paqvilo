// QueryExpression (SOAP RetrieveMultiple, QueryByAttribute) and the BulkDelete
// JSON QuerySet become one FetchXML string, which the store already runs. The
// SDK enums are indexed by their numeric values, so named and numeric operators
// resolve through the same table.
import { DataError } from './data-error.mjs';

const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });

// [SDK name, FetchXML operator, wildcard wrap]. Array position is the enum value.
// A null operator means no documented FetchXML equivalent; using it is an error.
export const CONDITION_TABLE = [
  ['Equal', 'eq'],
  ['NotEqual', 'ne'],
  ['GreaterThan', 'gt'],
  ['LessThan', 'lt'],
  ['GreaterEqual', 'ge'],
  ['LessEqual', 'le'],
  ['Like', 'like'],
  ['NotLike', 'not-like'],
  ['In', 'in'],
  ['NotIn', 'not-in'],
  ['Between', 'between'],
  ['NotBetween', 'not-between'],
  ['Null', 'null'],
  ['NotNull', 'not-null'],
  ['Yesterday', 'yesterday'],
  ['Today', 'today'],
  ['Tomorrow', 'tomorrow'],
  ['Last7Days', 'last-seven-days'],
  ['Next7Days', 'next-seven-days'],
  ['LastWeek', 'last-week'],
  ['ThisWeek', 'this-week'],
  ['NextWeek', 'next-week'],
  ['LastMonth', 'last-month'],
  ['ThisMonth', 'this-month'],
  ['NextMonth', 'next-month'],
  ['On', 'on'],
  ['OnOrBefore', 'on-or-before'],
  ['OnOrAfter', 'on-or-after'],
  ['LastYear', 'last-year'],
  ['ThisYear', 'this-year'],
  ['NextYear', 'next-year'],
  ['LastXHours', 'last-x-hours'],
  ['NextXHours', 'next-x-hours'],
  ['LastXDays', 'last-x-days'],
  ['NextXDays', 'next-x-days'],
  ['LastXWeeks', 'last-x-weeks'],
  ['NextXWeeks', 'next-x-weeks'],
  ['LastXMonths', 'last-x-months'],
  ['NextXMonths', 'next-x-months'],
  ['LastXYears', 'last-x-years'],
  ['NextXYears', 'next-x-years'],
  ['EqualUserId', 'eq-userid'],
  ['NotEqualUserId', 'ne-userid'],
  ['EqualBusinessId', 'eq-businessid'],
  ['NotEqualBusinessId', 'ne-businessid'],
  ['ChildOf', null], // "for internal use only" in the SDK; no FetchXML operator documented
  ['Mask', null], // no FetchXML bit-mask operator
  ['NotMask', null], // as Mask
  ['MasksSelect', null], // "for internal use only" in the SDK
  ['Contains', null], // SDK full-text semantics require a qualified full-text provider.
  ['DoesNotContain', null],
  ['EqualUserLanguage', 'eq-userlanguage'],
  ['NotOn', null], // "for internal use only" in the SDK
  ['OlderThanXMonths', 'olderthan-x-months'],
  ['BeginsWith', 'begins-with'],
  ['DoesNotBeginWith', 'not-begin-with'],
  ['EndsWith', 'ends-with'],
  ['DoesNotEndWith', 'not-end-with'],
  ['ThisFiscalYear', 'this-fiscal-year'],
  ['ThisFiscalPeriod', 'this-fiscal-period'],
  ['NextFiscalYear', 'next-fiscal-year'],
  ['NextFiscalPeriod', 'next-fiscal-period'],
  ['LastFiscalYear', 'last-fiscal-year'],
  ['LastFiscalPeriod', 'last-fiscal-period'],
  ['LastXFiscalYears', 'last-x-fiscal-years'],
  ['LastXFiscalPeriods', 'last-x-fiscal-periods'],
  ['NextXFiscalYears', 'next-x-fiscal-years'],
  ['NextXFiscalPeriods', 'next-x-fiscal-periods'],
  ['InFiscalYear', 'in-fiscal-year'],
  ['InFiscalPeriod', 'in-fiscal-period'],
  ['InFiscalPeriodAndYear', 'in-fiscal-period-and-year'],
  ['InOrBeforeFiscalPeriodAndYear', 'in-or-before-fiscal-period-and-year'],
  ['InOrAfterFiscalPeriodAndYear', 'in-or-after-fiscal-period-and-year'],
  ['EqualUserTeams', 'eq-userteams'],
  ['EqualUserOrUserTeams', 'eq-useroruserteams'],
  ['Under', 'under'],
  ['NotUnder', 'not-under'],
  ['UnderOrEqual', 'eq-or-under'],
  ['Above', 'above'],
  ['AboveOrEqual', 'eq-or-above'],
  ['EqualUserOrUserHierarchy', 'eq-useroruserhierarchy'],
  ['EqualUserOrUserHierarchyAndTeams', 'eq-useroruserhierarchyandteams'],
  ['OlderThanXYears', 'olderthan-x-years'],
  ['OlderThanXWeeks', 'olderthan-x-weeks'],
  ['OlderThanXDays', 'olderthan-x-days'],
  ['OlderThanXHours', 'olderthan-x-hours'],
  ['OlderThanXMinutes', 'olderthan-x-minutes'],
  ['ContainValues', 'contain-values'],
  ['DoesNotContainValues', 'not-contain-values'],
  ['EqualRoleBusinessId', null], // "for internal use only" in the SDK
];
const CONDITIONS = new Map(CONDITION_TABLE.map(([name, op, wrap], value) => [name, { value, op, wrap }]));

// [SDK name, FetchXML link-type]. Array position is the enum value.
export const JOIN_TABLE = [
  ['Inner', 'inner'],
  ['LeftOuter', 'outer'],
  ['Natural', null], // Natural also changes duplicate projected columns; Inner is not equivalent.
  ['MatchFirstRowUsingCrossApply', 'matchfirstrowusingcrossapply'],
  ['In', 'in'],
  ['Exists', 'exists'],
  ['Any', 'any'],
  ['NotAny', 'not any'],
  ['All', 'all'],
  ['NotAll', 'not all'],
];
const JOINS = new Map(JOIN_TABLE.map(([name, linkType]) => [name, linkType]));
const FILTER_TYPES = { And: 'and', Or: 'or', 0: 'and', 1: 'or' };
const LIST_OPERATORS = new Set(['in', 'not-in', 'contain-values', 'not-contain-values']);

const esc = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c],
  );
const attr = (name, value) => (value == null || value === '' ? '' : ` ${name}="${esc(value)}"`);
const flag = (name, on) => (on ? ` ${name}="true"` : '');
// Wildcard metacharacters are literal when bracketed, which is the documented form.
const literal = (text) => text.replace(/[[%_]/g, (c) => `[${c}]`);

function conditionOf(operator, values) {
  const name = typeof operator === 'number' ? CONDITION_TABLE[operator]?.[0] : operator;
  const entry = CONDITIONS.get(name);
  if (!entry) throw invalid(`Unknown condition operator '${operator}'.`);
  // The recorded refusal; without a value it ends in the reason (live 2026-12-22 and open11 qe.operator.DoesNotContain).
  if (name === 'DoesNotContain')
    throw invalid(
      `Unknown Condition Operator: DoesNotContain${values?.length ? '' : '. FetchXml does not support it'}`,
      '0x80041120',
    );
  if (name === 'Contains')
    throw new DataError(
      'SDK full-text conditions require a source-qualified full-text execution adapter.',
      501,
      'LocalPluginQueryUnsupported',
    );
  if (!entry.op) throw invalid(`Condition operator '${name}' has no FetchXML equivalent.`);
  return entry;
}

function joinTypeOf(joinOperator = 'Inner') {
  const name = typeof joinOperator === 'number' ? JOIN_TABLE[joinOperator]?.[0] : joinOperator;
  const linkType = JOINS.get(name);
  if (name === 'Natural')
    throw new DataError(
      'Natural joins require a source-qualified projection adapter.',
      501,
      'LocalPluginQueryUnsupported',
    );
  if (!linkType) throw invalid(`Unknown join operator '${joinOperator}'.`);
  return linkType;
}

// Native Object {Type, Value} (SDK ConditionExpression.Values), typed codec values ({type, value}, EntityReference by id)
// and Date objects reduce to their text before escaping. Plain scalars pass through unchanged.
// Booleans render as "true"; the native FetchXML text form of booleans is a guess.
const scalar = (v) => {
  if (v instanceof Date) return v.toISOString();
  if (!v || typeof v !== 'object') return v;
  if (v.type === 'EntityReference') return v.id;
  return 'Value' in v ? v.Value : v.value;
};

function conditionXml(condition) {
  const entry = conditionOf(condition.operator, condition.values);
  const values = (condition.values ?? [])
    .map(scalar)
    .map((v) => (entry.wrap ? `${entry.wrap}${literal(String(v))}${entry.wrap}` : v));
  const head = `${attr('entityname', condition.entityName)}${attr('attribute', condition.attributeName)} operator="${entry.op}"`;
  if (condition.compareColumns) return `<condition${head}${attr('valueof', values[0])}/>`;
  if (values.length === 0) return `<condition${head}/>`;
  if (values.length === 1 && !LIST_OPERATORS.has(entry.op)) return `<condition${head}${attr('value', values[0])}/>`;
  const children = values.map((v) => `<value>${esc(v)}</value>`).join('');
  return `<condition${head}>${children}</condition>`;
}

function filterXml(filter) {
  const { filterOperator = 'And', conditions = [], filters = [] } = filter ?? {};
  const type = FILTER_TYPES[filterOperator];
  if (!type) throw invalid(`Unknown filter operator '${filterOperator}'.`);
  const inner =
    conditions.map(conditionXml).join('') +
    filters.map(filterXml).join('') +
    (filter?.anyAllFilterLinkEntity ? linkXml(filter.anyAllFilterLinkEntity) : '');
  return inner
    ? `<filter type="${type}"${attr('hint', filter?.filterHint)}${flag('isquickfindfields', filter?.isQuickFindFilter)}>${inner}</filter>`
    : '';
}

function columnsXml(columnSet) {
  const { allColumns, columns = [] } = columnSet ?? {};
  return allColumns ? '<all-attributes/>' : columns.map((name) => `<attribute name="${esc(name)}"/>`).join('');
}

function ordersXml(orders = []) {
  // OrderType: Ascending = 0, Descending = 1.
  return orders
    .map(
      (o) =>
        `<order attribute="${esc(o.attributeName)}"${attr('entityname', o.entityName)}${flag('descending', o.orderType === 1 || /^descending$/i.test(String(o.orderType)))}/>`,
    )
    .join('');
}

// The SDK LinkEntity names the linked table with LinkToEntityName and joins LinkToAttributeName
// (FetchXML from) to LinkFromAttributeName (FetchXML to) on the parent. The parent is implied by nesting.
function linkXml(link) {
  const body =
    columnsXml(link.columns) +
    ordersXml(link.orders) +
    filterXml(link.linkCriteria) +
    (link.linkEntities ?? []).map(linkXml).join('');
  return `<link-entity name="${esc(link.linkToEntityName)}" from="${esc(link.linkToAttributeName)}" to="${esc(link.linkFromAttributeName)}" link-type="${joinTypeOf(link.joinOperator)}"${attr('alias', link.entityAlias)}>${body}</link-entity>`;
}

// QueryExpression with no columns returns only the primary key; FetchXML with no attributes returns every column.
function rootColumnsXml(columnSet, entityName, primaryIdOf) {
  if (columnSet === undefined || columnSet?.allColumns || columnSet?.columns?.length) return columnsXml(columnSet);
  const primary = primaryIdOf(entityName);
  if (!primary) throw invalid(`No primary key is known for '${entityName}' to answer an empty ColumnSet.`);
  return `<attribute name="${esc(primary)}"/>`;
}

/**
 * Renders a QueryExpression model as one FetchXML string. Values are escaped; nothing is validated against a schema.
 * primaryIdOf(entityName) supplies the primary key column for an empty ColumnSet.
 */
export function toFetchXml(model, { primaryIdOf = () => null } = {}) {
  const page = model.pageInfo ?? {};
  // "Paging set" means a value is present, matching plugin-sdk-query.mjs; an all-default PageInfo is not paging. Page 1
  // with no count is the default the platform writes for an unpaged query (live q17 s.function.FetchXmlToQueryExpression).
  // The SDK refuses a query with both PageInfo and TopCount; the message text is a guess.
  const paged = page.count > 0 || page.pageNumber > 1;
  if (model.topCount != null && (paged || page.pagingCookie || page.returnTotalRecordCount === true)) {
    throw invalid('TopCount cannot be combined with PageInfo paging in one QueryExpression.');
  }
  const head =
    flag('distinct', model.distinct) +
    flag('no-lock', model.noLock) +
    attr('top', model.topCount > 0 ? model.topCount : null) +
    attr('page', paged && page.pageNumber > 0 ? page.pageNumber : null) +
    attr('count', page.count > 0 ? page.count : null) +
    attr('paging-cookie', page.pagingCookie) +
    flag('returntotalrecordcount', page.returnTotalRecordCount) +
    attr('options', model.queryHints) +
    attr('datasource', model.dataSource);
  const body =
    rootColumnsXml(model.columnSet, model.entityName, primaryIdOf) +
    ordersXml(model.orders) +
    filterXml(model.criteria) +
    (model.linkEntities ?? []).map(linkXml).join('');
  return `<fetch${head}><entity name="${esc(model.entityName)}">${body}</entity></fetch>`;
}

/** QueryByAttribute: every attribute/value pair becomes an Equal condition, all combined with And. */
export function fromQueryByAttribute(model) {
  const attributes = model.attributes ?? [];
  const values = model.values ?? [];
  if (attributes.length !== values.length) throw invalid('QueryByAttribute needs one value per attribute.');
  return {
    entityName: model.entityName,
    columnSet: model.columnSet ?? { allColumns: false, columns: [] },
    criteria: {
      filterOperator: 'And',
      conditions: attributes.map((attributeName, i) => ({ attributeName, operator: 'Equal', values: [values[i]] })),
      filters: [],
    },
    linkEntities: [],
    orders: model.orders ?? [],
    distinct: model.distinct,
    noLock: model.noLock,
    topCount: model.topCount,
    pageInfo: model.pageInfo,
    dataSource: model.dataSource,
  };
}

/** Preserve a decoded SOAP SDK value independently of Web API projection. */
export function toSdkValue(v) {
  if (v == null || typeof v !== 'object') return v;
  if (v.type === 'EntityReference')
    return {
      $type: 'EntityReference',
      logicalName: v.logicalName,
      id: v.id,
      name: v.name ?? null,
      rowVersion: v.rowVersion ?? null,
      keyAttributes: Object.fromEntries([...(v.keyAttributes ?? [])].map(([name, value]) => [name, toSdkValue(value)])),
    };
  const typed = {
    guid: 'Guid',
    decimal: 'Decimal',
    long: 'Int64',
    dateTime: 'DateTime',
    Money: 'Money',
    OptionSetValue: 'OptionSetValue',
  }[v.type];
  return typed ? { $type: typed, value: v.value } : v.value;
}

/** Retain the SDK QueryBase supplied over SOAP in registered read step inputs. */
export function toSdkQuery(model, type = 'QueryExpression') {
  const columns = (c) => (c == null ? c : { allColumns: c.allColumns === true, columns: c.columns ?? [] });
  const value = toSdkValue;
  const orders = (list) =>
    (list ?? []).map((o) => ({
      attributeName: o.attributeName,
      entityName: o.entityName,
      descending: o.orderType === 1 || /^descending$/i.test(String(o.orderType)),
    }));
  const filterOperatorName = (operator) => {
    if (operator === 1) return 'Or';
    if (operator === 0) return 'And';
    return operator ?? 'And';
  };
  const criteria = (f = {}) => ({
    operatorName: filterOperatorName(f.filterOperator),
    conditions: (f.conditions ?? []).map((c) => ({
      attributeName: c.attributeName,
      entityName: c.entityName,
      operatorName: typeof c.operator === 'number' ? CONDITION_TABLE[c.operator]?.[0] : c.operator,
      values: (c.values ?? []).map(value),
      compareColumns: c.compareColumns === true,
    })),
    filters: (f.filters ?? []).map(criteria),
    filterHint: f.filterHint,
    isQuickFindFilter: f.isQuickFindFilter === true,
    anyAllFilterLinkEntity: f.anyAllFilterLinkEntity ? link(f.anyAllFilterLinkEntity) : null,
  });
  const link = (l) => ({
    linkFromEntityName: l.linkFromEntityName,
    linkToEntityName: l.linkToEntityName,
    linkFromAttributeName: l.linkFromAttributeName,
    linkToAttributeName: l.linkToAttributeName,
    entityAlias: l.entityAlias,
    columns: columns(l.columns),
    $type: 'LinkEntity',
    joinOperator: typeof l.joinOperator === 'number' ? JOIN_TABLE[l.joinOperator]?.[0] : l.joinOperator,
    linkCriteria: criteria(l.linkCriteria),
    linkEntities: (l.linkEntities ?? []).map(link),
    orders: orders(l.orders),
  });
  const query = {
    $type: type,
    entityName: model.entityName,
    columnSet: columns(model.columnSet),
    topCount: model.topCount,
    pageInfo: model.pageInfo,
    orders: orders(model.orders),
  };
  if (type === 'QueryByAttribute') {
    query.attributes = model.attributes ?? [];
    query.values = (model.values ?? []).map(value);
  } else {
    query.distinct = model.distinct === true;
    query.noLock = model.noLock === true;
    query.queryHints = model.queryHints;
    query.dataSource = model.dataSource;
    query.criteria = criteria(model.criteria);
    query.linkEntities = (model.linkEntities ?? []).map(link);
  }
  return query;
}

function criteriaFromJson(criteria = {}) {
  // Dropping a link-type filter would widen or narrow the rows a BulkDelete matches, so it is refused.
  if (criteria.AnyAllFilterLinkEntity != null)
    throw invalid("Unsupported BulkDelete FilterExpression property 'AnyAllFilterLinkEntity'.");
  return {
    filterOperator: criteria.FilterOperator ?? 'And',
    conditions: (criteria.Conditions ?? []).map((c) => ({
      entityName: c.EntityName,
      attributeName: c.AttributeName,
      operator: c.Operator,
      values: c.Values ?? [], // raw: scalar() reads both {Type, Value} and plain values
      compareColumns: c.CompareColumns === true,
    })),
    filters: (criteria.Filters ?? []).map(criteriaFromJson),
    filterHint: criteria.FilterHint,
    isQuickFindFilter: criteria.IsQuickFindFilter === true,
  };
}

function rejectConfiguredQueryProperties(value, type, names) {
  for (const name of names) {
    const member = value?.[name];
    if (member == null || member === '' || (Array.isArray(member) && !member.length)) continue;
    throw new DataError(`Unsupported configured SDK property: ${type}.${name}`, 501, 'LocalPluginQueryUnsupported');
  }
}

function columnSetFromJson(columnSet) {
  rejectConfiguredQueryProperties(columnSet, 'ColumnSet', ['AttributeExpressions']);
  return columnSet ? { allColumns: columnSet.AllColumns === true, columns: columnSet.Columns ?? [] } : undefined;
}

function ordersFromJson(orders) {
  return (orders ?? []).map((o) => {
    rejectConfiguredQueryProperties(o, 'OrderExpression', ['Alias']);
    return { attributeName: o.AttributeName, entityName: o.EntityName, orderType: o.OrderType };
  });
}

function pageInfoFromJson(pageInfo) {
  return pageInfo
    ? {
        count: pageInfo.Count,
        pageNumber: pageInfo.PageNumber,
        pagingCookie: pageInfo.PagingCookie,
        returnTotalRecordCount: pageInfo.ReturnTotalRecordCount,
      }
    : undefined;
}

function linkFromJson(link) {
  rejectConfiguredQueryProperties(link, 'LinkEntity', ['ForceSeek']);
  return {
    linkFromEntityName: link.LinkFromEntityName,
    linkFromAttributeName: link.LinkFromAttributeName,
    linkToEntityName: link.LinkToEntityName,
    linkToAttributeName: link.LinkToAttributeName,
    joinOperator: link.JoinOperator ?? 'Inner',
    entityAlias: link.EntityAlias,
    columns: columnSetFromJson(link.Columns),
    linkCriteria: criteriaFromJson(link.LinkCriteria),
    linkEntities: (link.LinkEntities ?? []).map(linkFromJson),
    orders: ordersFromJson(link.Orders),
  };
}

// QuerySet keys a BulkDelete QueryExpression may carry. Anything else is refused rather than dropped,
// because a dropped LinkEntities or TopCount widens the delete to the whole table.
// QueryHints maps to FetchXML options. Configured internal SDK-only facets are
// refused, consistently with the original CLR adapter.
const BULK_DELETE_KEYS = new Set([
  '@odata.type',
  'EntityName',
  'Criteria',
  'ColumnSet',
  'LinkEntities',
  'Distinct',
  'NoLock',
  'Orders',
  'PageInfo',
  'TopCount',
  'DataSource',
  'QueryHints',
  'ForceSeek',
  'SubQueryExpression',
]);

/** BulkDelete JSON QuerySet item as a QueryExpression model. */
export function fromBulkDeleteJson(querySetItem) {
  rejectConfiguredQueryProperties(querySetItem, 'QueryExpression', ['ForceSeek', 'SubQueryExpression']);
  for (const key of Object.keys(querySetItem)) {
    if (!BULK_DELETE_KEYS.has(key)) throw invalid(`Unsupported BulkDelete QuerySet property '${key}'.`);
  }
  return {
    entityName: querySetItem.EntityName,
    criteria: criteriaFromJson(querySetItem.Criteria),
    linkEntities: (querySetItem.LinkEntities ?? []).map(linkFromJson),
    columnSet: columnSetFromJson(querySetItem.ColumnSet),
    distinct: querySetItem.Distinct,
    noLock: querySetItem.NoLock,
    orders: ordersFromJson(querySetItem.Orders),
    pageInfo: pageInfoFromJson(querySetItem.PageInfo),
    topCount: querySetItem.TopCount,
    dataSource: querySetItem.DataSource,
    queryHints: querySetItem.QueryHints,
  };
}
