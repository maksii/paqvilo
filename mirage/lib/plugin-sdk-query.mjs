import { DataError } from './data-error.mjs';
import { parseXmlDocument } from './fetchxml-engine.mjs';
import { sdkValueToRecord as sdkRecordValue } from './local-organization-service.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { fiscalGroupLabel } from './fiscal-calendar.mjs';
import { CRM_FUNCTIONS, nullMessage } from './dataverse-conditions.mjs';
const sdkValueToRecord = (value) => {
  const decoded = sdkRecordValue(value);
  return isExactNumeric(decoded) ? decoded.value : decoded;
};
const fail = (message) => {
  throw new DataError(message, 501, 'LocalPluginQueryUnsupported');
};
const boolean = (value) => /^(?:true|1)$/i.test(String(value ?? '').trim());
const name = (value) => {
  if (typeof value !== 'string' || !/^[a-z]\w*$/i.test(value))
    fail('SDK query requires a logical field/table/alias name.');
  return value;
};
const escape = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll("'", '&apos;');
const attrs = (value) =>
  Object.entries(value)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => ' ' + k + '="' + escape(v) + '"')
    .join('');
const serialize = (node) =>
  '<' +
  node.name +
  attrs(node.attrs ?? {}) +
  '>' +
  escape(node.text ?? '') +
  (node.children ?? []).map(serialize).join('') +
  '</' +
  node.name +
  '>';

function sdkConditionOperators() {
  return {
    ...Object.fromEntries(
      Object.entries(CRM_FUNCTIONS)
        .filter(([, spec]) => spec.operator)
        .map(([key, spec]) => [key, spec.operator]),
    ),
    Equal: 'eq',
    NotEqual: 'ne',
    GreaterThan: 'gt',
    GreaterEqual: 'ge',
    LessThan: 'lt',
    LessEqual: 'le',
    Null: 'null',
    NotNull: 'not-null',
    In: 'in',
    NotIn: 'not-in',
    Like: 'like',
    NotLike: 'not-like',
    BeginsWith: 'begins-with',
    EndsWith: 'ends-with',
    DoesNotBeginWith: 'not-begin-with',
    DoesNotEndWith: 'not-end-with',
    // A FetchXML operator with no Web API query function.
    NotOn: 'not-on',
    // FetchXML schema operators with no Web API query function.
    Mask: 'mask',
    NotMask: 'not-mask',
    MasksSelect: 'masks-select',
  };
}

function sdkNullCondition(start, op, spec, values) {
  if (!(['null', 'not-null'].includes(op) || spec?.values === 'none')) return null;
  if (values.length) fail('Null condition must not have values.');
  return start + ' />';
}

function sdkSingleCondition(start, c, values) {
  if (values.length === 1 && values[0] == null) throw new DataError(nullMessage(c.attributeName), 400, 'InvalidQuery');
  if (values.length !== 1 || (values[0] !== null && typeof values[0] === 'object'))
    fail('Unsupported SDK condition values.');
  return start + attrs({ [c.compareColumns ? 'valueof' : 'value']: values[0] }) + ' />';
}

function sdkMultipleCondition(start, c, op, spec, values) {
  if (values.some((v) => v == null)) throw new DataError(nullMessage(c.attributeName), 400, 'InvalidQuery');
  if (
    c.compareColumns ||
    !values.length ||
    values.some((v) => typeof v === 'object') ||
    ((['between', 'not-between'].includes(op) || spec?.values === 'pair') && values.length !== 2)
  )
    fail('Unsupported SDK set condition values.');
  return start + '>' + values.map((v) => '<value>' + escape(v) + '</value>').join('') + '</condition>';
}

function sdkCondition(c) {
  // Full-text conditions answer the platform fault of a column without a full-text index (dataverse-conditions.mjs
  // CRM_FUNCTIONS.Contains), as a FetchXML or Web API query does.
  if (['Contains', 'DoesNotContain'].includes(c.operatorName)) {
    const { status, code, innerCode, message } = CRM_FUNCTIONS.Contains.rejection;
    // DoesNotContain with a value answers without the reason (live 2026-12-22, a plug-in QueryExpression).
    const text =
      c.operatorName === 'DoesNotContain' && c.values?.length ? 'Unknown Condition Operator: DoesNotContain' : null;
    throw new DataError(text ?? message.replace('Contains', c.operatorName), status, code, { innerCode });
  }
  const ops = sdkConditionOperators();
  const op = ops[c.operatorName];
  if (!op) fail('Unsupported SDK condition ' + c.operatorName);
  const values = (c.values ?? []).map(sdkValueToRecord);
  const start =
    '<condition' +
    attrs({ attribute: name(c.attributeName), operator: op, entityname: c.entityName ? name(c.entityName) : null });
  const spec = CRM_FUNCTIONS[c.operatorName];
  const nullResult = sdkNullCondition(start, op, spec, values);
  if (nullResult !== null) return nullResult;
  const multiple =
    ['in', 'not-in', 'between', 'not-between', 'contain-values', 'not-contain-values'].includes(op) ||
    spec?.values === 'list' ||
    spec?.values === 'pair';
  if (!multiple) return sdkSingleCondition(start, c, values);
  return sdkMultipleCondition(start, c, op, spec, values);
}

/** Preserve original QueryBase in the plugin context; this is an internal execution
 * adapter for the supported QE subset, not a native QueryExpression conversion. */
export function queryExpressionToFetch(query, store) {
  if (query.$type !== 'QueryExpression') fail('Linked SDK execution requires QueryExpression.');
  let count = 0;
  // ColumnSet.AttributeExpressions (XrmAttributeExpression: XrmAggregateType None 0, Count 1, CountColumn 2, Sum 3, Avg 4,
  // Min 5, Max 6; XrmDateTimeGrouping None 0, Day 1, Week 2, Month 3, Quarter 4, Year 5, FiscalPeriod 6, FiscalYear 7) are the
  // FetchXML aggregate attributes; the query is then an aggregate fetch.
  /** @type {Array<string | null | undefined>} */
  const AGGREGATES = [null, 'count', 'countcolumn', 'sum', 'avg', 'min', 'max'];
  /** @type {Array<string | null | undefined>} */
  const GROUPINGS = [null, 'day', 'week', 'month', 'quarter', 'year', 'fiscal-period', 'fiscal-year'];
  const member = (expression, key) => {
    const value = expression?.members?.[key];
    return value?.$type === 'Enum' ? Number(value.value) : value;
  };
  let aggregate = false;
  const expressionColumn = (expression) => {
    if (expression?.$type !== 'Object' || expression.type !== 'Microsoft.Xrm.Sdk.Query.XrmAttributeExpression')
      fail('SDK ColumnSet.AttributeExpressions requires XrmAttributeExpression values.');
    const kind = AGGREGATES[member(expression, 'AggregateType') ?? 0],
      grouping = GROUPINGS[member(expression, 'DateTimeGrouping') ?? 0],
      groupBy = member(expression, 'HasGroupBy') === true;
    if (kind === undefined || grouping === undefined) fail('Unsupported SDK aggregate or date grouping value.');
    if (kind || groupBy) aggregate = true;
    return (
      '<attribute' +
      attrs({
        name: name(member(expression, 'AttributeName')),
        alias: member(expression, 'Alias') ?? null,
        aggregate: kind,
        groupby: groupBy ? 'true' : null,
        dategrouping: grouping,
      }) +
      ' />'
    );
  };
  const columns = (c) =>
    (c?.allColumns
      ? '<all-attributes />'
      : (c?.columns ?? []).map((column) => '<attribute name="' + name(column) + '" />').join('')) +
    (c?.attributeExpressions ?? []).map(expressionColumn).join('');
  const condition = (c) => sdkCondition(c);
  const filter = (f = {}, depth = 0) => {
    if (depth > 16) fail('SDK query filters exceed 16 levels.');
    const operator = f.operatorName ?? 'And';
    if (!['And', 'Or'].includes(operator)) fail('Unsupported SDK filter operator.');
    return (
      '<filter' +
      attrs({
        type: operator.toLowerCase(),
        hint: f.filterHint,
        isquickfindfields: f.isQuickFindFilter ? 'true' : null,
      }) +
      '>' +
      (f.conditions ?? []).map(condition).join('') +
      (f.filters ?? []).map((child) => filter(child, depth + 1)).join('') +
      (f.anyAllFilterLinkEntity
        ? link(f.anyAllFilterLinkEntity, f.anyAllFilterLinkEntity.linkFromEntityName, depth + 1)
        : '') +
      '</filter>'
    );
  };
  const orders = (list) =>
    (list ?? [])
      .map(
        (order) =>
          '<order' +
          attrs({
            ...(order.alias ? { alias: order.alias } : { attribute: name(order.attributeName) }),
            entityname: order.entityName ? name(order.entityName) : null,
            descending: order.descending ? 'true' : 'false',
          }) +
          ' />',
      )
      .join('');
  const link = (value, parent, depth = 0) => {
    if (++count > 100 || depth > 16) fail('SDK query links exceed local bounds.');
    if (value.$type !== 'LinkEntity' || value.linkFromEntityName !== parent)
      fail(
        'SDK link parent table does not match the source tree: expected ' +
          parent +
          ', received ' +
          value.linkFromEntityName +
          ' (' +
          value.$type +
          ').',
      );
    const to = name(value.linkToEntityName);
    store.resolveMapping(to);
    const join = {
      Inner: 'inner',
      LeftOuter: 'outer',
      Exists: 'exists',
      In: 'in',
      Any: 'any',
      NotAny: 'not any',
      All: 'all',
      NotAll: 'not all',
      MatchFirstRowUsingCrossApply: 'matchfirstrowusingcrossapply',
    }[value.joinOperator ?? 'Inner'];
    if (!join) fail('Unsupported SDK join operator ' + value.joinOperator);
    return (
      '<link-entity' +
      attrs({
        name: to,
        from: name(value.linkToAttributeName),
        to: name(value.linkFromAttributeName),
        'link-type': join,
        alias: value.entityAlias ? name(value.entityAlias) : null,
      }) +
      '>' +
      columns(value.columns) +
      filter(value.linkCriteria) +
      orders(value.orders) +
      (value.linkEntities ?? []).map((child) => link(child, to, depth + 1)).join('') +
      '</link-entity>'
    );
  };
  const table = name(query.entityName),
    mapping = store.resolveMapping(table),
    page = query.pageInfo ?? {};
  if (
    query.topCount != null &&
    (page.count || page.pageNumber || page.pagingCookie || page.returnTotalRecordCount === true)
  )
    throw new DataError('SDK TopCount cannot be combined with paging or total count.', 400, 'InvalidFetchXml');
  return (
    '<fetch' +
    attrs({
      distinct: query.distinct ? 'true' : null,
      'no-lock': query.noLock ? 'true' : null,
      options: query.queryHints,
      datasource: query.dataSource,
      top: query.topCount,
      count: page.count > 0 ? page.count : null,
      page: page.pageNumber > 0 ? page.pageNumber : null,
      'paging-cookie': page.pagingCookie,
      returntotalrecordcount: page.returnTotalRecordCount === true ? 'true' : null,
    }) +
    '><entity name="' +
    table +
    '">' +
    (query.columnSet?.allColumns
      ? columns(query.columnSet)
      : columns(query.columnSet) || '<attribute name="' + mapping.idColumn + '" />') +
    filter(query.criteria) +
    orders(query.orders) +
    (query.linkEntities ?? []).map((child) => link(child, table)).join('') +
    '</entity></fetch>'
  ).replace(/^<fetch/, aggregate ? '<fetch aggregate="true"' : '<fetch');
}
/** Ordinary SDK reads return their primary Attribute even when not selected.
 * Keep this projection separate from Targets, images and plugin-authored output. */
export function sdkReadColumns(store, entity, columns) {
  if (columns === undefined) columns = { allColumns: true };
  columns ??= { allColumns: false, columns: [] };
  if (columns.allColumns) return columns;
  const primary = store.resolveMapping(entity).idColumn;
  return { ...columns, columns: [...new Set([...(columns.columns ?? []), primary])] };
}
/** Fetch needs its ordinary primary key available before constructing the SDK
 * result. Distinct and aggregate projections retain their authored shape. */
export function prepareFetchForSdk(xml, store) {
  const root = parseXmlDocument(xml),
    entity = root.children?.find((n) => n.name === 'entity');
  if (root.name !== 'fetch' || !entity) fail('FetchExpression root entity is missing.');
  const mapping = store.resolveMapping(entity.attrs.name),
    selected = entity.children.filter((n) => n.name === 'attribute'),
    all = entity.children.some((n) => n.name === 'all-attributes') || !selected.length;
  const hiddenId =
    !boolean(root.attrs.aggregate) &&
    !boolean(root.attrs.distinct) &&
    !all &&
    !selected.some((n) => n.attrs.name === mapping.idColumn && !n.attrs.alias);
  if (hiddenId) entity.children.push({ name: 'attribute', attrs: { name: mapping.idColumn }, children: [] });
  return { xml: hiddenId ? serialize(root) : xml, hiddenId, idColumn: mapping.idColumn };
}

const COUNTS = new Set(['count', 'countcolumn']);
// The value of an aliased column and its text, where the query itself decides them.
function sdkAliasedValue(store, logical, attribute, { value, spec, convert }) {
  // The count of a column the caller reads masked is the text of its mask (recorded 2026-12-24, two runs).
  if (COUNTS.has(spec?.aggregate) && typeof value === 'string') return { typed: value };
  if (COUNTS.has(spec?.aggregate)) {
    const typed = Number(isExactNumeric(value) ? value.value : value);
    if (!Number.isInteger(typed) || typed < 0 || typed > 2147483647)
      fail('SDK Fetch aggregate count exceeds Int32 bounds.');
    return { typed, text: String(typed) };
  }
  // The part of the date a query grouped by: an Int32 (Learn, "Aggregate data using FetchXML"), a fiscal period the text
  // of its year and number; a fiscal period and a fiscal year are named as on the Web API.
  if (spec?.dategrouping)
    return {
      typed: value,
      text: fiscalGroupLabel(store, spec.dategrouping, value),
    };
  const converted = convert(store, logical, { [attribute]: value }, { allColumns: true });
  return { typed: converted.attributes[attribute], text: converted.formattedValues?.[attribute] };
}

function applySdkAliasedValue(result, store, logical, attribute, { key, value, spec, convert }) {
  if (value == null) {
    delete result.attributes[key];
    return;
  }
  const { typed, text } = sdkAliasedValue(store, logical, attribute, { value, spec, convert });
  if (text !== undefined) {
    result.formattedValues ??= {};
    result.formattedValues[key] = text;
  }
  result.attributes[key] = {
    $type: 'AliasedValue',
    entityLogicalName: logical,
    attributeLogicalName: attribute,
    value: typed,
  };
  if (spec?.groupby && typed?.$type === 'EntityReference' && typeof typed.name === 'string')
    result.attributes[`${key}_${attribute}name`] = {
      $type: 'AliasedValue',
      entityLogicalName: logical,
      attributeLogicalName: `${attribute}name`,
      value: typed.name,
    };
}

function sdkCollectionEntity(store, entity, row, convert, { rootColumns, mapping, byKey, aliases }) {
  const primaryProjection = byKey.get(mapping.idColumn),
    aliasedPrimary = primaryProjection?.aliased || primaryProjection?.alias != null,
    identityRow = Object.fromEntries(
      Object.entries(row).filter(([key, value]) => value != null && (!aliasedPrimary || key !== mapping.idColumn)),
    );
  const result = convert(
    store,
    entity,
    identityRow,
    Object.hasOwn(identityRow, mapping.idColumn)
      ? sdkReadColumns(store, entity, rootColumns)
      : (rootColumns ?? { allColumns: true }),
  );
  for (const [key, value] of Object.entries(row)) {
    const spec = byKey.get(key),
      alias = key.includes('.') ? key.slice(0, key.indexOf('.')) : null,
      logical = spec?.entity ?? aliases?.[alias],
      attribute = spec?.attribute ?? (alias ? key.slice(key.indexOf('.') + 1) : null);
    if ((spec?.aliased || spec?.alias != null || alias) && logical && attribute)
      applySdkAliasedValue(result, store, logical, attribute, { key, value, spec, convert });
  }
  return result;
}

export function fetchResultToSdkCollection(store, entity, answer, convert, { rootColumns } = {}) {
  const mapping = store.resolveMapping(entity),
    descriptions = answer.columns?.columns ?? [],
    byKey = new Map(descriptions.map((column) => [column.key, column]));
  const source = answer.executedXml ?? answer.xml,
    minActiveRequested = source && boolean(parseXmlDocument(source).attrs['min-active-row-version']);
  if (minActiveRequested && answer.min_active_row_version == null)
    fail('Requested SDK minimum active row version requires a source-qualified Dataverse provider.');
  const entities = (answer.entities ?? []).map((row) =>
    sdkCollectionEntity(store, entity, row, convert, { rootColumns, mapping, byKey, aliases: answer.columns?.aliases }),
  );
  return {
    $type: 'EntityCollection',
    entities,
    entityName: answer.entity_name ?? mapping.logicalName,
    minActiveRowVersion: answer.min_active_row_version ?? '-1',
    moreRecords: Boolean(answer.more_records),
    pagingCookie: answer.paging_cookie ?? null,
    totalRecordCount: answer.total_record_count ?? -1,
    ...(answer.total_record_count_limit_exceeded === true ? { totalRecordCountLimitExceeded: true } : {}),
  };
}
