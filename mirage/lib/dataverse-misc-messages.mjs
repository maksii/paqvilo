import { organizationRecord } from './organization-context.mjs';
// Miscellaneous platform messages of the simulated Dataverse Web API: FetchXML and QueryExpression conversion and
// validation, RetrieveTimestamp, the knowledge article and knowledge base article search functions, and the knowledge
// version and view, rollup, virtual table event, composite data source, certificate credential, managed identity and
// business process flow messages. install(api) registers them with the operation registry. Conversions are pure; reads go
// through api.principals.authorize and store.rows. Most of these have no documented error codes, so their 400s use
// 0x80040203 and their texts are guesses.
import { createHash } from 'node:crypto';
import { DataError } from './data-error.mjs';
import { idOf, registerAddon, STAMPED_COLUMNS } from './dataverse-addon-common.mjs';
import { contextUrl, parseDataverseRoute, parsePrefer } from './dataverse-odata.mjs';
import { privilegeName, uuidV5 } from './dataverse-security.mjs';
import { valueRowOf } from './dataverse-org-messages.mjs';
import { idKey as key, messageCollection } from './dataverse-message-context.mjs';
import { toFetchXml } from './dataverse-soap-query.mjs';
import { parseXmlDocument, planFetch } from './fetchxml-engine.mjs';
import { assertNativeFetchXml, nativeFetchSchema, nativeNodeXml, SYSTEM_DATES } from './fetchxml-native.mjs';
import { globalMetadataVersion } from './metadata-version.mjs';
import { metadataCacheMiss, unsupportedTable } from './dataverse-operation-signatures.mjs';
import { conditionGuid, dateTimeBehavior, fieldKind, isDateOnlyField, parseDateValue } from './dataverse-values.mjs';
import {
  assertConditionValue,
  conditionClrType,
  platformOperatorName,
  QUERY_FAULTS,
} from './dataverse-condition-checks.mjs';
import { readConditionDate } from './condition-dates.mjs';
import { CRM_FUNCTIONS } from './dataverse-conditions.mjs';
import { dataverseAttributeErrorContext } from './dataverse-attribute-context.mjs';
import { lexicalNumeric } from './exact-numeric.mjs';
import { queryExpressionFetchXml, queryHints } from './dataverse-query-expression.mjs';
import { idsOf } from './runtime-clock.mjs';

const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const contextFor = (ctx, suffix) => contextUrl(ctx.origin, ctx.version, suffix);

// FetchXML link-type to JoinOperator, as dataverse-soap-query.mjs writes them.
const JOINS = {
  inner: 'Inner',
  outer: 'LeftOuter',
  natural: 'Natural',
  matchfirstrowusingcrossapply: 'MatchFirstRowUsingCrossApply',
  in: 'In',
  exists: 'Exists',
  any: 'Any',
  'not any': 'NotAny',
  all: 'All',
  'not all': 'NotAll',
};
const FETCH_ENTITY_CHILDREN = new Set(['attribute', 'all-attributes', 'no-attrs', 'order', 'filter', 'link-entity']);

// ---- QueryExpression JSON

const columnsOf = (set) => (set ? { allColumns: set.AllColumns === true, columns: set.Columns ?? [] } : undefined);
const ordersOf = (orders = []) =>
  orders.map((o) => ({ attributeName: o.AttributeName, entityName: o.EntityName, orderType: o.OrderType }));
const filterOf = (filter = {}) => ({
  filterOperator: filter.FilterOperator ?? 'And',
  conditions: (filter.Conditions ?? []).map((c) => ({
    entityName: c.EntityName,
    attributeName: c.AttributeName,
    operator: c.Operator,
    // A typed value ({ Type, Value }, as FetchXmlToQueryExpression writes it) converts as its Value.
    values: (c.Values ?? []).map((value) =>
      value && typeof value === 'object' && 'Type' in value && 'Value' in value ? value.Value : value,
    ),
    compareColumns: c.CompareColumns === true,
  })),
  filters: (filter.Filters ?? []).map(filterOf),
  filterHint: filter.FilterHint,
  isQuickFindFilter: filter.IsQuickFindFilter === true,
  anyAllFilterLinkEntity: filter.AnyAllFilterLinkEntity ? linkOf(filter.AnyAllFilterLinkEntity) : null,
});
const linkOf = (link) => ({
  linkToEntityName: link.LinkToEntityName,
  linkToAttributeName: link.LinkToAttributeName,
  linkFromAttributeName: link.LinkFromAttributeName,
  joinOperator: link.JoinOperator ?? 'Inner',
  entityAlias: link.EntityAlias,
  columns: columnsOf(link.Columns),
  linkCriteria: filterOf(link.LinkCriteria),
  linkEntities: (link.LinkEntities ?? []).map(linkOf),
  orders: ordersOf(link.Orders),
});

// The codec model that dataverse-soap-query.mjs toFetchXml renders. Values stay as the SDK shape gives them: plain objects in Values.
export function modelOf(json) {
  if (typeof json?.EntityName !== 'string' || !json.EntityName) throw invalid('Query requires an EntityName.');
  if (json.SubQueryExpression != null)
    throw new DataError('SubQueryExpression is not simulated.', 501, 'NotImplemented');
  const page = json.PageInfo;
  return {
    entityName: json.EntityName,
    columnSet: columnsOf(json.ColumnSet),
    criteria: filterOf(json.Criteria),
    linkEntities: (json.LinkEntities ?? []).map(linkOf),
    orders: ordersOf(json.Orders),
    distinct: json.Distinct === true,
    noLock: json.NoLock === true,
    topCount: json.TopCount ?? undefined,
    pageInfo: page
      ? {
          count: page.Count,
          pageNumber: page.PageNumber,
          pagingCookie: page.PagingCookie,
          returnTotalRecordCount: page.ReturnTotalRecordCount,
        }
      : undefined,
  };
}

// ---- FetchXML parse tree (fetchxml-engine.mjs parseXmlDocument: { name, attrs, children, text }) to QueryExpression JSON

// The SDK ConditionOperator of a FetchXML operator; the conversion refuses a name it does not know.
const sdkOperator = (op) => {
  const name = platformOperatorName(op);
  if (name === op) throw invalid(`Unknown Condition Operator: ${op}`, '0x80041120');
  return name;
};
// Operators whose values are counts (the X and fiscal operators) and operators that take none.
const isCountOperator = (operator) => /X[A-Z]/.test(operator) || /Fiscal(?:Year|Period)(?:AndYear)?$/.test(operator);
const NO_VALUE = new Set(
  Object.entries(CRM_FUNCTIONS)
    .filter(([, { values }]) => values === 'none')
    .map(([name]) => name)
    .concat(['Null', 'NotNull']),
);

const pad = (n) => String(n).padStart(2, '0');
const wallText = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};
// A condition value as the platform types it from the column (the CLR type name): it converts the text and refuses one the
// column type cannot hold. A date is written as its DateTime text, with the UTC offset for a user-local column.
function typedValue(text, column) {
  const definition = column?.();
  if (!definition) return { Type: 'System.String', Value: String(text) };
  if (text === '') return emptyTypedValue(definition);
  assertConditionValue({ value: text, definition, attribute: column.attribute, table: column.table });
  const value = String(text).trim();
  switch (fieldKind(definition)) {
    case 'integer':
    case 'choice':
      return { Type: 'System.Int32', Value: Number(value) };
    case 'boolean':
      return { Type: 'System.Boolean', Value: ['1', 'true'].includes(value.toLowerCase()) };
    case 'guid':
    case 'lookup':
      return { Type: 'System.Guid', Value: conditionGuid(value) };
    case 'double': {
      // The platform writes a Double with its fraction digit (1000.0).
      const number = Number(value);
      return {
        Type: 'System.Double',
        Value: Number.isInteger(number) ? lexicalNumeric(number, number.toFixed(1)) : number,
      };
    }
    case 'decimal':
    case 'money':
      return { Type: 'System.Decimal', Value: Number(value) };
    case 'datetime': {
      // A form the strict reader does not take is written as .NET reads it (live cov7-fetchxml
      // date-value-forms.to-query-expression.*: 05.01.2026 is 2026-05-01T00:00:00+00:00).
      const lenient = readConditionDate(value, { year: column.year?.() });
      const parsed = parseDateValue(value) ?? (lenient && { ms: lenient.wall - (lenient.offset ?? 0) * 60000 });
      if (!parsed) return { Type: 'System.String', Value: value };
      const local =
        !['dateonly', 'timezoneindependent'].includes(dateTimeBehavior(definition)) && !isDateOnlyField(definition);
      return { Type: 'System.String', Value: wallText(parsed.ms) + (local ? '+00:00' : '') };
    }
    default:
      return { Type: 'System.String', Value: String(text) };
  }
}

// An empty value converts to Guid.Empty for a GUID and to a null parameter for another converted type, which the response
// cannot write: it fails while written (live cov9-fetchxml empty-value-typed-columns.to-query-expression.key, .integer).
function emptyTypedValue(definition) {
  const kind = fieldKind(definition);
  if (kind === 'guid' || kind === 'lookup') return { Type: 'System.Guid', Value: ZERO_GUID };
  if (!conditionClrType(definition) && kind !== 'datetime') return { Type: 'System.String', Value: '' };
  throw new DataError(
    "An ODataPrimitiveValue was instantiated with a value of type 'System.DBNull'. ODataPrimitiveValue can only wrap values which can be represented as primitive EDM types.",
    400,
    'InvalidRequest',
    { innerCode: '0x80060888', stage: 'writer' },
  );
}

function conditionJson(node, kindOf) {
  // A column comparison names the other column as a string value (live open11 fx.filter.valueof, fx.filter.valueofLink).
  const compare = node.attrs.valueof !== undefined;
  const operator = sdkOperator(node.attrs.operator);
  let values = [];
  if (compare) values = [node.attrs.valueof];
  else if (node.children.some((c) => c.name === 'value'))
    values = node.children.filter((c) => c.name === 'value').map((c) => c.text ?? '');
  // A list operator reads only its <value> elements (live q17 s.function.FetchXmlToQueryExpression.42).
  else if (node.attrs.value !== undefined && CRM_FUNCTIONS[operator]?.values !== 'list') values = [node.attrs.value];
  if (NO_VALUE.has(operator)) values = [];
  const column = Object.assign(() => kindOf(node.attrs.entityname ?? null, node.attrs.attribute), {
    attribute: node.attrs.attribute,
    table: kindOf.table?.(node.attrs.entityname ?? null),
    year: kindOf.year,
  });
  return {
    EntityName: node.attrs.entityname ?? null,
    CompareColumns: compare,
    AttributeName: node.attrs.attribute ?? null,
    Operator: operator,
    Values: values.map((value) => {
      if (compare) return { Type: 'System.String', Value: value };
      return isCountOperator(operator) ? { Type: 'System.Int32', Value: Number(value) } : typedValue(value, column);
    }),
  };
}

const emptyFilter = (operator, conditions, filters, hint = null, link = null) => ({
  FilterOperator: operator,
  FilterHint: hint,
  IsQuickFindFilter: false,
  AnyAllFilterLinkEntity: link,
  Conditions: conditions,
  Filters: filters,
});

// The link types a filter may hold: the filter carries the link, and the entity's criteria wrap that filter (live open11
// fx.join.*.filter).
const FILTER_LINKS = new Set(['any', 'not any', 'all', 'not all']);
function filterLinkJson(child, owner, kindOf) {
  if (!FILTER_LINKS.has(child.attrs['link-type'] ?? 'inner'))
    throw invalid(
      `Invalid Child Node. Link node can only be any or all type. NodeName = link-entity NodeXml = ${nativeNodeXml(child)}`,
      '0x8004111c',
    );
  return linkJson(child, owner, kindOf);
}
function filterJson(node, kindOf, owner) {
  const type = (node.attrs.type ?? 'and').toLowerCase();
  if (type !== 'and' && type !== 'or') throw invalid(`Unknown filter type '${node.attrs.type}'.`);
  const conditions = [],
    filters = [];
  let link = null;
  for (const child of node.children) {
    if (child.name === 'condition') conditions.push(conditionJson(child, kindOf));
    else if (child.name === 'filter') filters.push(filterJson(child, kindOf, owner));
    else if (child.name === 'link-entity') {
      const json = filterLinkJson(child, owner, kindOf);
      if (link) filters.push(emptyFilter('And', [], [], null, json));
      else link = json;
    } else throw invalid(`FetchXML element '${child.name}' is not allowed in a filter.`);
  }
  // isquickfindfields is not carried over (live open11 fx.filter.quick, fx.filter.quickOne).
  return emptyFilter(type === 'or' ? 'Or' : 'And', conditions, filters, node.attrs.hint ?? null, link);
}

// Plain attributes are columns; one with an alias, aggregate or grouping is an attribute expression, aggregates before
// groupings (live open11 fx.alias, fx.aggregate, fx.aggregates, fx.groupings, fx.distinctCount). A root entity with no
// attribute returns every column, unless it says <no-attrs/> (live open11 fx.noAttrs); a link-entity with none returns none.
const AGGREGATE_TYPES = { count: 'Count', countcolumn: 'CountColumn', sum: 'Sum', avg: 'Avg', min: 'Min', max: 'Max' };
const DATE_GROUPINGS = {
  day: 'Day',
  week: 'Week',
  month: 'Month',
  quarter: 'Quarter',
  year: 'Year',
  'fiscal-period': 'FiscalPeriod',
  'fiscal-year': 'FiscalYear',
};
const expressed = (c) => c.attrs.alias != null || c.attrs.aggregate != null || c.attrs.groupby === 'true';
function columnSetJson(children, { noAttributesMeansAll }) {
  const attributes = children.filter((c) => c.name === 'attribute');
  const all =
    children.some((c) => c.name === 'all-attributes') ||
    (noAttributesMeansAll && !attributes.length && !children.some((c) => c.name === 'no-attrs'));
  const expressions = attributes.filter(expressed);
  const grouped = (c) => c.attrs.groupby === 'true';
  return {
    AllColumns: all,
    Columns: all ? [] : attributes.filter((c) => !expressed(c)).map((c) => c.attrs.name),
    AttributeExpressions: [...expressions.filter((c) => !grouped(c)), ...expressions.filter(grouped)].map((c) => ({
      AttributeName: c.attrs.name,
      AggregateType: AGGREGATE_TYPES[c.attrs.aggregate] ?? 'None',
      Alias: c.attrs.alias ?? null,
      HasGroupBy: grouped(c),
      DateTimeGrouping: DATE_GROUPINGS[c.attrs.dategrouping] ?? 'None',
    })),
  };
}

// Criteria is the entity's one plain and-filter; any other filters are wrapped in an And. A link-entity takes its one
// filter as it is (live open11 fx.filter.or, fx.filter.hint, fx.link.filter, fx.join.any.filter).
function criteriaJson(node, kindOf, owner, { link = false } = {}) {
  const nodes = node.children.filter((c) => c.name === 'filter');
  const plain = (c) =>
    (c.attrs.type ?? 'and').toLowerCase() === 'and' && !c.children.some((child) => child.name === 'link-entity');
  const filters = nodes.map((c) => filterJson(c, kindOf, owner));
  if (filters.length === 1 && (link || plain(nodes[0]))) return filters[0];
  return emptyFilter('And', [], filters);
}

// An order by alias names the aliased attribute (live open11 fx.aggregate). A root order keeps its entityname, a link's
// order has none (live open11 fx.orderEntity, fx.link.order).
function ordersJson(children, { link = false } = {}) {
  const attributes = children.filter((c) => c.name === 'attribute');
  return children
    .filter((c) => c.name === 'order')
    .map((c) => ({
      AttributeName:
        c.attrs.attribute ??
        (c.attrs.alias != null ? (attributes.find((a) => a.attrs.alias === c.attrs.alias)?.attrs.name ?? null) : null),
      OrderType: c.attrs.descending === 'true' ? 'Descending' : 'Ascending',
      Alias: c.attrs.alias ?? null,
      EntityName: link ? null : (c.attrs.entityname ?? null),
    }));
}

function checkChildren(node, allowed) {
  for (const child of node.children)
    if (!allowed.has(child.name))
      throw invalid(`FetchXML element '${child.name}' has no QueryExpression equivalent in this simulator.`);
}

// A link without from or to joins on the primary key of that side; without both it asks for a many-to-many relationship
// (live open11 fx.link.noFrom, fx.link.noTo, fx.link.neither).
function linkJson(node, parentName, kindOf) {
  checkChildren(node, FETCH_ENTITY_CHILDREN);
  const join = JOINS[node.attrs['link-type'] ?? 'inner'];
  if (!join) throw invalid(`Unknown link-type '${node.attrs['link-type']}'.`);
  const name = node.attrs.name;
  let { from, to } = node.attrs;
  if (from == null && to == null)
    throw invalid(
      `No system many-to-many relationship exists between ${parentName} and ${name}.  If attempting to link through a custom many-to-many relationship ensure that you provide the from and to attributes.`,
      '0x80041102',
    );
  from ??= kindOf.primaryKey?.(name) ?? null;
  to ??= kindOf.primaryKey?.(parentName) ?? null;
  const linkKind = Object.assign((entity, attribute) => kindOf(entity ?? name, attribute), {
    table: (entity) => entity ?? name,
    primaryKey: kindOf.primaryKey,
    year: kindOf.year,
  });
  return {
    LinkFromAttributeName: to,
    LinkFromEntityName: parentName,
    LinkToEntityName: name,
    LinkToAttributeName: from,
    JoinOperator: join,
    EntityAlias: node.attrs.alias ?? null,
    ForceSeek: null,
    LinkCriteria: criteriaJson(node, linkKind, name, { link: true }),
    LinkEntities: node.children.filter((c) => c.name === 'link-entity').map((c) => linkJson(c, name, kindOf)),
    Columns: columnSetJson(node.children, { noAttributesMeansAll: false }),
    Orders: ordersJson(node.children, { link: true }),
  };
}

const HIERARCHY = new Set(['under', 'eq-or-under', 'not-under', 'above', 'eq-or-above']);
const hierarchical = (node) =>
  node.children.some((child) =>
    child.name === 'condition' ? HIERARCHY.has(child.attrs.operator) : child.name === 'filter' && hierarchical(child),
  );

// The FetchXML fetch element as a QueryExpression JSON body, in the member order the platform writes it.
// kindOf(entity, attribute) is the column's definition, which types and converts the condition values; kindOf.primaryKey
// (logical) names a table's primary key.
export function queryJson(fetch, kindOf = () => null) {
  checkChildren(fetch, new Set(['entity']));
  const entity = fetch.children.find((c) => c.name === 'entity');
  if (!entity) throw invalid('FetchXML requires an entity element.');
  checkChildren(entity, FETCH_ENTITY_CHILDREN);
  const { attrs } = fetch;
  if (attrs.top !== undefined && attrs.page !== undefined)
    throw invalid("The top attribute can't be specified with paging attribute page");
  const root = entity.attrs.name;
  const rootKind = Object.assign((name, attribute) => kindOf(name ?? root, attribute), {
    table: (name) => name ?? root,
    primaryKey: kindOf.primaryKey,
    year: kindOf.year,
  });
  return {
    Distinct: attrs.distinct === 'true',
    // no-lock is not carried over; the hints are their known names (live open11 fx.head, fx.hintUnknown).
    NoLock: false,
    // A hierarchy condition makes the query recursive (live q17 s.function.FetchXmlToQueryExpression.84).
    QueryHints: queryHintsOf(attrs, entity),
    ForceSeek: null,
    DataSource: attrs.datasource ?? null,
    EntityName: root,
    TopCount: attrs.top !== undefined ? Number(attrs.top) : null,
    SubQueryExpression: null,
    PageInfo: {
      // Without a page attribute: 1, or 0 for a top-limited query (live operations-functions FetchXmlToQueryExpression.success,
      // q17 s.function.FetchXmlToQueryExpression.94).
      PageNumber: Number(attrs.page ?? (attrs.top === undefined ? 1 : 0)),
      Count: Number(attrs.count ?? 0),
      ReturnTotalRecordCount: attrs.returntotalrecordcount === 'true',
      ReturnRecordCountLessThanMarv: false,
      PagingCookie: attrs['paging-cookie'] ?? null,
    },
    LinkEntities: entity.children.filter((c) => c.name === 'link-entity').map((c) => linkJson(c, root, rootKind)),
    Criteria: criteriaJson(entity, rootKind, root),
    Orders: ordersJson(entity.children),
    ColumnSet: columnSetJson(entity.children, { noAttributesMeansAll: true }),
  };
}

// The query hints a fetch names, or MaxRecursion for a hierarchy condition.
function queryHintsOf(attrs, entity) {
  if (attrs.options !== undefined) return queryHints(attrs.options);
  return hierarchical(entity) ? 'MaxRecursion' : '';
}

// Text that does not parse as XML: the platform's "Invalid XML." (0x80040201), before any FetchXML schema check.
const INVALID_XML = 'Invalid XML.';
const invalidXml = () => invalid(INVALID_XML, '0x80040201');

// Parses and checks FetchXML the way Dataverse's Web API does (the native refusals against the organization's tables,
// then the schema and limits), as a FetchXML read does (dataverse-records.mjs). Malformed input raises the parser's 400.
// The refusals a FetchXML read makes when its query runs, not when the document converts: the operator checks against the
// column type, an empty value list, a hierarchy operator off the primary key, the retained store and the paging cookie.
// FetchXmlToQueryExpression converts such a document (live q17 s.function.FetchXmlToQueryExpression .41, .49, .53, .60,
// .80, .81, .84; open11 fx.head, fx.cookie).
const QUERY_REFUSALS = new Set(['0x80041120', '0x80048415', '0x8004034b', '0x80044150', '0x80097528', '0x80041129']);
const runsWithQuery = (error) =>
  QUERY_REFUSALS.has(error?.details?.innerCode) ||
  /^The value passed for ConditionOperator\.|^The attribute passed for the hierarchy ConditionOperator/.test(
    error?.message ?? '',
  );

function parseFetchDocument(xml, convert) {
  if (!convert) return parseXmlDocument(xml, { root: 'fetch' });
  try {
    return parseXmlDocument(xml);
  } catch (error) {
    if (error?.code === 'InvalidRequest') throw invalidXml();
    throw error;
  }
}

// The native refusals of a converted document, except those a read makes only when its query runs.
function assertConvertedFetch(fetch, api) {
  try {
    assertNativeFetchXml(
      fetch,
      nativeFetchSchema(api.store, (logical) => api.metadataFields?.(logical), {
        now: () => api.store.clock?.now?.() ?? Date.now(),
        attributeId: (logical, name) => api.metadata?.metadataId?.('attribute', logical, name),
        hasRetainedStore: () => api.store.state.dataverse?.retained !== undefined,
      }),
    );
  } catch (error) {
    if (!runsWithQuery(error)) throw error;
  }
}

// convert: the reading of FetchXmlToQueryExpression and ValidateFetchXmlExpression, which convert the document as a read
// does (the root element, the entity name, the columns and values) but do not plan it as a query.
export function parsedFetch(xml, api, { convert = false } = {}) {
  if (xml === '') throw invalid('Expected non-empty string.');
  if (typeof xml !== 'string' || !xml.trim()) throw invalid('FetchXml is required.');
  if (!xml.trim().startsWith('<')) throw invalidXml();
  const fetch = parseFetchDocument(xml, convert);
  if (convert && api?.store) assertConvertedFetch(fetch, api);
  if (!convert) planFetch(fetch, { profile: 'webapi', limits: api?.store?.querySettings().fetchLimits });
  else if (!fetch.children.find((c) => c.name === 'entity')?.attrs.name)
    throw invalid('Entity Name was not specified in FetchXml String.', '0x80041102');
  return fetch;
}

// The performance notes of ValidateFetchXmlExpression: a like on a column too long to index, and a leading wildcard.
function performanceMessages(api, fetch) {
  const messages = [];
  const visit = (node, table) => {
    for (const child of node.children ?? []) {
      if (child.name === 'link-entity') visit(child, child.attrs.name);
      else if (child.name === 'filter' || child.name === 'entity') visit(child, table);
      else if (child.name === 'condition' && ['like', 'not-like'].includes(child.attrs.operator)) {
        const attribute = child.attrs.attribute;
        const operator = platformOperatorName(child.attrs.operator);
        const raw = String(columnKindOf(api)(child.attrs.entityname ?? table, attribute)?.dataverseType ?? '');
        if (['memo', 'ntext', 'textarea'].includes(raw.toLowerCase()))
          messages.push({
            TypeCode: 3,
            Severity: 1,
            LocalizedMessageText: `Like Condition on Attribute ${attribute} will not perform well because the attribute is too long to be indexed. Attribute Type: Memo`,
            OptionalPropertyBag: {
              Count: 3,
              Keys: ['Attribute', 'Reason', 'ConditionOperator'],
              Values: [attribute, 'Memo', operator],
            },
          });
        if (String(child.attrs.value ?? '').startsWith('%'))
          messages.push({
            TypeCode: 2,
            Severity: 1,
            LocalizedMessageText: `Leading wild card on like/notlike conditions can lead to slow performance. Attribute ${attribute}`,
            OptionalPropertyBag: { Count: 2, Keys: ['Attribute', 'ConditionOperator'], Values: [attribute, operator] },
          });
      }
    }
  };
  const entity = fetch.children.find((c) => c.name === 'entity');
  visit(entity, entity.attrs.name);
  return messages;
}

// ---- Knowledge and search helpers

const contains = (value, text) =>
  String(value ?? '')
    .toLowerCase()
    .includes(String(text).toLowerCase());
const sameId = (a, b) => a != null && b != null && key(a) === key(b);

// Rows the caller may read: the table read privilege, then the Dataverse row read filter (depth and shares), with the
// secured columns masked as a records read masks them. No privilege is documented for the searches.
function readRows(api, ctx, logical) {
  const mapping = api.store.resolveMapping(logical);
  api.principals.authorize({ user: ctx.user, entity: logical, operation: 'read', mapping });
  const readable = api.principals.readFilter({ user: ctx.user, entity: logical, mapping });
  const rows = api.store.rows(logical, ctx.identity).filter((row) => !readable || readable(row));
  const view = { unmask: false, single: false };
  return api.fieldSecurity?.maskAll ? api.fieldSecurity.maskAll(ctx.user, logical, rows, { view }) : rows;
}

// A subject given as a GUID or as an object (or JSON text) with subjectid.
function subjectIdOf(value) {
  if (value && typeof value === 'object') return value.subjectid ?? value.id ?? null;
  const text = String(value ?? '').trim();
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      return parsed.subjectid ?? parsed.id ?? null;
    } catch {
      return null;
    }
  }
  return text || null;
}

const collection = (ctx, rows) => ({
  status: 200,
  body: { '@odata.context': contextFor(ctx, 'Collection(Microsoft.Dynamics.CRM.crmbaseentity)'), value: rows }, // the collection context is a guess
});

// ---- Handlers

// The kind of a column, or null when Mirage does not know the table or the column.
// The columns every table carries, which Solution metadata does not list.
const SYSTEM_LOOKUPS = new Set([
  'createdby',
  'modifiedby',
  'createdonbehalfby',
  'modifiedonbehalfby',
  'ownerid',
  'owninguser',
  'owningteam',
  'owningbusinessunit',
]);
const timeOf = (api) => (api.clock ? api.clock() : (api.store.clock?.now?.() ?? Date.now()));
const columnKindOf = (api) =>
  Object.assign(
    (entity, attribute) => {
      try {
        const found = api.store.fieldDefinition(entity, attribute, (logical) => api.metadataFields?.(logical));
        if (found) return found;
        if (attribute === api.store.resolveMapping(entity).idColumn) return { dataverseType: 'primarykey' };
        if (SYSTEM_LOOKUPS.has(attribute)) return { dataverseType: 'lookup' };
        if (SYSTEM_DATES.has(attribute)) return { dataverseType: 'datetime' };
        return null;
      } catch {
        return null;
      }
    },
    {
      primaryKey: (logical) => primaryIdOf(api, logical),
      year: () => new Date(timeOf(api)).getUTCFullYear(),
    },
  );
function primaryIdOf(api, logical) {
  try {
    return api.store.resolveMapping(logical).idColumn ?? null;
  } catch {
    return null;
  }
}

// The query service annotates invalid operands and date groupings where a direct read refuses them without annotations
// (live cov9-fetchxml boolean-literal-case.to-query-expression.yes, eq.yes and sl-dec21 direct, conversion).
function convertedForQuery(xml, api) {
  try {
    return parsedFetch(xml, api, { convert: true });
  } catch (error) {
    if (error instanceof DataError && (error.details?.operand || error.details?.innerCode === '0x80041135'))
      error.details = {
        ...error.details,
        unannotated: false,
        platformName: QUERY_FAULTS[error.details.innerCode],
        service: 'Microsoft.Crm.ObjectModel.QueryService',
        serviceMessage: 'FetchXmlToQueryExpression',
      };
    throw error;
  }
}

function fetchXmlToQueryExpression(api, ctx) {
  const query = queryJson(convertedForQuery(ctx.params?.FetchXml, api), columnKindOf(api));
  return {
    status: 200,
    body: {
      '@odata.context': contextFor(ctx, 'Microsoft.Dynamics.CRM.FetchXmlToQueryExpressionResponse'),
      Query: query,
    },
  };
}

/** A FetchExpression's FetchXML as the QueryExpression JSON of a request. */
export const fetchQueryJson = (api, xml) => queryJson(parsedFetch(xml, api, { convert: true }), columnKindOf(api));

// The platform's own rendering of the query (dataverse-query-expression.mjs); a FetchExpression's text converts first.
function queryExpressionToFetchXml(api, ctx) {
  const schema = nativeFetchSchema(api.store, (logical) => api.metadataFields?.(logical), { now: () => timeOf(api) });
  const FetchXml = queryExpressionFetchXml(ctx.body?.Query, {
    schema,
    allColumns: (logical) => readableColumns(api, logical),
    fetchQuery: (xml) => fetchQueryJson(api, xml),
  });
  return {
    status: 200,
    body: { '@odata.context': contextFor(ctx, 'Microsoft.Dynamics.CRM.QueryExpressionToFetchXmlResponse'), FetchXml },
  };
}

// The columns AllColumns names: every readable OData column but an image and the row version, sorted (live open11
// qe.columns.all, qe.link.all).
function readableColumns(api, logical) {
  return (api.metadata?.attributes?.(logical) ?? [])
    .filter(
      (attribute) =>
        attribute.IsValidODataAttribute !== false &&
        attribute.IsValidForRead !== false &&
        attribute['@odata.type'] !== '#Microsoft.Dynamics.CRM.ImageAttributeMetadata' &&
        attribute.LogicalName !== 'versionnumber',
    )
    .map((attribute) => attribute.LogicalName)
    .sort();
}

// The validation's help page, the same for every answer.
const FETCH_VALIDATION_HELP = 'https://go.microsoft.com/fwlink/?linkid=2161205';
// A FetchXML the platform cannot handle is a validation message (TypeCode 1, Severity 3), not a refusal. The documented
// performance checks are not simulated, so a FetchXML that parses reports no messages.
function validateFetchXmlExpression(api, ctx) {
  const xml = ctx.params?.FetchXml;
  if (typeof xml !== 'string') throw invalid('FetchXml is required.');
  const Messages = [];
  try {
    const fetch = parsedFetch(xml, api, { convert: true });
    queryJson(fetch, columnKindOf(api));
    Messages.push(...performanceMessages(api, fetch));
  } catch (error) {
    if (!(error instanceof DataError) || error.status !== 400) throw error;
    // The validation does not check a condition's value count or form (live q17 s.function.ValidateFetchXmlExpression .62,
    // .66, .87, .90); it names an unknown column as the read does, with the table's context.
    if (!error.message.startsWith("Attribute 'value'")) {
      const context = dataverseAttributeErrorContext(error, api.store.observed, api.store);
      const suffix = context
        ? `orgIndex: ${context.organizationIndex}, id: ${context.metadataId}, logicalName: ${context.entity}`
        : '';
      Messages.push({
        TypeCode: 1,
        Severity: 3,
        LocalizedMessageText: `Error handling FetchXML: ${error.message}${suffix}`,
        OptionalPropertyBag: { Count: 0, Keys: [], Values: [] },
      });
    }
  }
  return {
    status: 200,
    body: {
      '@odata.context': contextFor(ctx, 'Microsoft.Dynamics.CRM.ValidateFetchXmlExpressionResponse'),
      ValidationResults: { Helplink: FETCH_VALIDATION_HELP, Messages },
    },
  };
}

// A saved query is validated against the same FetchXML rules; no response is documented, so the action answers 204.
function validateSavedQuery(api, ctx) {
  api.principals.authorize({
    user: ctx.user,
    entity: 'savedquery',
    operation: 'read',
    mapping: api.store.resolveMapping('savedquery'),
  });
  const body = ctx.body ?? {};
  try {
    parsedFetch(body.FetchXml, api);
  } catch (error) {
    // The saved query's fetchxml column is what fails: the platform names it ("Error : " with its double space).
    if (error instanceof DataError && error.message === INVALID_XML)
      throw invalid(`The column, fetchxml, has invalid fetch.  Error : ${error.message}`, '0x80040303');
    throw error;
  }
  if (body.QueryType == null) throw invalid('QueryType is required.');
  return null;
}

// The timestamp is the organization's metadata version (the value of the globalmetadataversion annotation).
function retrieveTimestamp(api, ctx) {
  return {
    status: 200,
    body: {
      '@odata.context': contextFor(ctx, 'Microsoft.Dynamics.CRM.RetrieveTimestampResponse'),
      Timestamp: String(globalMetadataVersion(api.store)),
    },
  };
}

// ponytail: plain containment over the article text columns; UseInflection is ignored. Add stem matching when a project's
// search needs it. The QueryExpression narrows the articles as the same query read through records would.
async function fullTextSearch(api, ctx) {
  const body = ctx.body ?? {};
  if (typeof body.SearchText !== 'string' || !body.SearchText) throw invalid('SearchText is required.');
  const queried = body.QueryExpression == null ? null : await queriedIds(api, ctx, body.QueryExpression);
  let rows = readRows(api, ctx, 'knowledgearticle').filter((row) =>
    ['title', 'description', 'keywords', 'content'].some((column) => contains(row[column], body.SearchText)),
  );
  if (queried) rows = rows.filter((row) => queried.has(String(row.knowledgearticleid).toLowerCase()));
  if (body.StateCode != null) rows = rows.filter((row) => Number(row.statecode) === Number(body.StateCode));
  if (body.RemoveDuplicates === true) {
    // One row per article family: the latest version, else the first seen (which version wins natively is undocumented).
    const kept = new Map();
    for (const row of rows) {
      const key = row.rootarticleid ?? row.knowledgearticleid;
      if (!kept.has(key) || (row.islatestversion === true && kept.get(key).islatestversion !== true))
        kept.set(key, row);
    }
    rows = [...kept.values()];
  }
  return collection(ctx, rows);
}

// The ids of the knowledge articles a QueryExpression selects, read as FetchXML through records.
async function queriedIds(api, ctx, json) {
  const model = modelOf(json);
  if (model.entityName !== 'knowledgearticle')
    throw invalid(`The QueryExpression must query knowledgearticle, not ${model.entityName}.`);
  const mapping = api.store.resolveMapping('knowledgearticle');
  const fetchXml = toFetchXml(
    { ...model, columnSet: { allColumns: false, columns: [mapping.idColumn] } },
    { primaryIdOf: () => mapping.idColumn },
  );
  const url = new URL(`${ctx.origin}/api/data/${ctx.version}/${mapping.entitySet}`);
  url.searchParams.set('fetchXml', fetchXml);
  const read = await api.records.handle({
    ...ctx,
    method: 'GET',
    url,
    route: parseDataverseRoute(url.pathname),
    body: undefined,
    payload: undefined,
    prefer: parsePrefer(undefined),
  });
  return new Set((read.body?.value ?? []).map((row) => String(row[mapping.idColumn]).toLowerCase()));
}

// The kbarticle searches read one column each: Title the title, Keywords the keywords, Body the content.
function kbSearch(column) {
  return (api, ctx) => {
    const text = ctx.params?.SearchText;
    if (typeof text !== 'string' || !text) throw invalid('SearchText is required.');
    const subjectId = subjectIdOf(ctx.params?.Subject);
    let rows = readRows(api, ctx, 'kbarticle').filter((row) => contains(row[column], text));
    if (subjectId != null) rows = rows.filter((row) => sameId(row.subjectid, subjectId));
    return collection(ctx, rows);
  };
}

// The top ten articles about the bound subject, in the table's order (the native order is a guess).
// The message joins the organization's case table: one without it (no incident table) fails in SQL with an invalid object
// name, before the subject is read (live operations-functions RetrieveByTopIncidentSubjectKbArticle.subject.empty.absent).
function retrieveByTopIncidentSubject(api, ctx) {
  if (!api.store.state.mappings?.incident)
    throw new DataError(
      ' Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: 208',
      500,
      'PluginQueryBackendFailure',
      { innerCode: '0x80044150', httpStatus: 500 },
    );
  if (!ctx.target?.row)
    throw new DataError(`subject With Id = ${ctx.target?.id} Does Not Exist`, 404, 'NotFound', { id: ctx.target?.id });
  const rows = readRows(api, ctx, 'kbarticle').filter((row) => sameId(row.subjectid, ctx.target?.id));
  return collection(ctx, rows.slice(0, 10));
}

// ---- CSDL (the registry joins the fragments into the service schema)

const complex = (name, property, type) =>
  `<ComplexType Name="${name}Response"><Property Name="${property}" Type="${type}" /></ComplexType>`;
const CSDL = {
  FetchXmlToQueryExpression: [
    complex('FetchXmlToQueryExpression', 'Query', 'Edm.Untyped'), // the QueryExpression type is not declared here
    '<Function Name="FetchXmlToQueryExpression"><Parameter Name="FetchXml" Type="Edm.String" /><ReturnType Type="mscrm.FetchXmlToQueryExpressionResponse" Nullable="false" /></Function>',
  ].join('\n'),
  QueryExpressionToFetchXml: [
    complex('QueryExpressionToFetchXml', 'FetchXml', 'Edm.String'),
    '<Action Name="QueryExpressionToFetchXml"><Parameter Name="Query" Type="Edm.Untyped" /><ReturnType Type="mscrm.QueryExpressionToFetchXmlResponse" Nullable="false" /></Action>',
  ].join('\n'),
  ValidateFetchXmlExpression: [
    complex('ValidateFetchXmlExpression', 'ValidationResults', 'Edm.Untyped'),
    '<Function Name="ValidateFetchXmlExpression"><Parameter Name="FetchXml" Type="Edm.String" /><ReturnType Type="mscrm.ValidateFetchXmlExpressionResponse" Nullable="false" /></Function>',
  ].join('\n'),
  ValidateSavedQuery:
    '<Action Name="ValidateSavedQuery" IsBound="true"><Parameter Name="bindingParameter" Type="Collection(mscrm.savedquery)" /><Parameter Name="FetchXml" Type="Edm.String" Nullable="false" /><Parameter Name="QueryType" Type="Edm.Int32" Nullable="false" /></Action>',
  RetrieveTimestamp: [
    complex('RetrieveTimestamp', 'Timestamp', 'Edm.String'),
    '<Function Name="RetrieveTimestamp"><ReturnType Type="mscrm.RetrieveTimestampResponse" Nullable="false" /></Function>',
  ].join('\n'),
  FullTextSearchKnowledgeArticle:
    '<Action Name="FullTextSearchKnowledgeArticle"><Parameter Name="SearchText" Type="Edm.String" Nullable="false" /><Parameter Name="UseInflection" Type="Edm.Boolean" /><Parameter Name="RemoveDuplicates" Type="Edm.Boolean" /><Parameter Name="StateCode" Type="Edm.Int32" /><Parameter Name="QueryExpression" Type="Edm.Untyped" /><ReturnType Type="Collection(mscrm.crmbaseentity)" Nullable="false" /></Action>',
  kbSearch: (name) =>
    `<Function Name="${name}" IsBound="true"><Parameter Name="entity" Type="Collection(mscrm.kbarticle)" /><Parameter Name="SearchText" Type="Edm.String" Nullable="false" /><Parameter Name="Subject" Type="mscrm.subject" /><Parameter Name="UseInflection" Type="Edm.Boolean" /><ReturnType Type="Collection(mscrm.kbarticle)" Nullable="false" /></Function>`,
  RetrieveByTopIncidentSubjectKbArticle:
    '<Function Name="RetrieveByTopIncidentSubjectKbArticle" IsBound="true"><Parameter Name="entity" Type="mscrm.subject" /><ReturnType Type="Collection(mscrm.kbarticle)" Nullable="false" /></Function>',
};

// ---- Knowledge versions and views, rollup, virtual table events, composite data sources, certificate credentials,
// managed identity subjects and business process flows. The native signatures are in the registrations.

const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
const tableOf = (store, logical) => (store.state.tables[logical] ??= []);
const DATAVERSE_NAMESPACE = uuidV5('6ba7b811-9dad-11d1-80b4-00c04fd430c8', 'paqvilo-dataverse'); // as dataverse-api.mjs
const notFound = (logical, id) =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id, innerCode: '0x80040217' });
const argsOf = (c) => ({
  ...(typeof c.body === 'string' ? JSON.parse(c.body || '{}') : (c.body ?? {})),
  ...c.params,
});
const respond = (c, name, payload) => ({
  status: 200,
  body: { '@odata.context': contextFor(c, `Microsoft.Dynamics.CRM.${name}Response`), ...payload },
});
const write = (api, fn) => api.change(() => api.store.transact(fn, { isolated: true }));
const need = (api, c, logical, right) => {
  const privilege = privilegeName(right, api.principals.privilegeNoun(logical));
  // A missing privilege reads undefined: only a positive depth grants it.
  const granted = api.principals.privileges(c.user).get(privilege) > 0;
  if (!granted) throw api.principals.deniedError(c.user, privilege, logical);
};
// The row check of an operation on one stored row (its depth and shares), refused with the same 403 as the Web API.
const authorizeRow = (api, c, logical, operation, row) =>
  api.principals.authorize({
    user: c.user,
    entity: logical,
    operation,
    row,
    mapping: api.store.resolveMapping(logical),
  });
// Reads go through store.tableRows (no table is created by a read); writes inside write() use tableOf.
const findRow = (store, logical, pk, id) =>
  id == null ? null : (store.tableRows(logical).find((row) => sameId(row[pk], id)) ?? null);
function mustRow(store, logical, pk, id) {
  const row = findRow(store, logical, pk, id);
  if (!row) throw notFound(logical, id);
  return row;
}
const orgIdOf = (store) => organizationRecord(store)?.organizationid ?? ZERO_GUID;
const tenantOf = (api) =>
  (api.settings?.tenantId ?? uuidV5(DATAVERSE_NAMESPACE, `${api.settings?.uniqueName}:tenant`)).toLowerCase(); // as dataverse-api.mjs

// An entity reference ({"@odata.id": "accounts(guid)"}, an entity with @odata.type, or the URL text): its logical name and id.
function refOf(api, value) {
  const text = typeof value === 'string' ? value : String(value?.['@odata.id'] ?? '');
  const type = value?.['@odata.type'];
  let logical = null;
  if (type) logical = String(type).split('.').pop();
  else if (text) logical = api.store.resolveMapping(text.split('(')[0].split('/').pop()).logicalName;
  return { logical, id: idOf(value) };
}

// The columns the platform stamps on a row, without the organization id: a copy keeps its organization. A copy drops the
// stamped columns, so the caller that creates it owns and stamps it.
const COPY_STAMPED_COLUMNS = [...STAMPED_COLUMNS].filter((column) => column !== 'organizationid');
// A knowledge article copy, as a draft that is not a root article: the source minus its id, state and stamped columns.
const draftOf = (api, source, fields) => {
  const { knowledgearticleid, statecode, statuscode, ...rest } = source;
  for (const column of COPY_STAMPED_COLUMNS) delete rest[column];
  return {
    ...rest,
    knowledgearticleid: idsOf(api).uuid(),
    statecode: 0,
    statuscode: 2,
    isrootarticle: false,
    islatestversion: true,
    ...fields,
  };
};
// Only one article per root and language is the latest version. The flag is cleared on the stored rows, inside the write,
// after the caller has been authorized to read the source.
function clearLatest(rows, root, language) {
  for (const row of rows)
    if (sameId(row.rootarticleid ?? row.knowledgearticleid, root) && key(row.languagelocaleid) === key(language))
      row.islatestversion = false;
}

// IncrementKnowledgeArticleViewCount. The day row is found by article and UTC day; whether Location is part of its key, and
// the response shape, are guesses.
async function incrementViews(api, c) {
  need(api, c, 'knowledgearticle', 'Read');
  const { Source, ViewDate, Location, Count } = argsOf(c);
  const location = Number(Location);
  if (!(location === 1 || location === 2))
    throw new DataError(
      `A validation error occurred. The value ${Location} of 'location' on record of type 'knowledgearticleviews' is outside the valid range. Accepted Values: 1,2`,
      400,
      'InvalidRequest',
      { innerCode: '0x80040265' },
    );
  const articleId = idOf(Source);
  authorizeRow(
    api,
    c,
    'knowledgearticle',
    'read',
    mustRow(api.store, 'knowledgearticle', 'knowledgearticleid', articleId),
  );
  const count = Number(Count),
    date = new Date(ViewDate);
  if (!Number.isInteger(count) || count < 0 || Number.isNaN(date.getTime())) throw invalid('Invalid argument.');
  const day = date.toISOString().slice(0, 10);
  let view;
  await write(api, async () => {
    const article = mustRow(api.store, 'knowledgearticle', 'knowledgearticleid', articleId);
    const existing = api.store
      .tableRows('knowledgearticleviews')
      .find((row) => sameId(row.knowledgearticleid, articleId) && String(row.viewdate).slice(0, 10) === day);
    view = existing
      ? await api.records.updateInternal(
          c,
          'knowledgearticleviews',
          existing.knowledgearticleviewsid,
          { knowledgearticleview: Number(existing.knowledgearticleview ?? 0) + count },
          { authorized: true },
        )
      : await api.records.createInternal(
          c,
          'knowledgearticleviews',
          {
            knowledgearticleviewsid: uuidV5(articleId, `kav:${day}:${location}`),
            knowledgearticleid: articleId,
            viewdate: `${day}T00:00:00Z`,
            location,
            knowledgearticleview: count,
            statecode: 0,
            statuscode: 1,
          },
          { authorized: true },
        );
    // The article total is a derived counter: the sum of the view counts of the article's day rows, stored on the article row.
    article.knowledgearticleviews = tableOf(api.store, 'knowledgearticleviews')
      .filter((row) => sameId(row.knowledgearticleid, articleId))
      .reduce((sum, row) => sum + Number(row.knowledgearticleview ?? 0), 0);
    article.knowledgearticleviews_date = new Date(api.clock ? api.clock() : Date.now()).toISOString();
  });
  return { status: 200, body: { '@odata.context': contextFor(c, 'knowledgearticleviews/$entity'), ...view } };
}

// CreateKnowledgeArticleVersion. A major version adds one to the major number and resets the minor; otherwise the minor
// number goes up. Which copied fields are kept, and the status of the draft, are guesses.
async function createVersion(api, c) {
  need(api, c, 'knowledgearticle', 'Create');
  const args = argsOf(c);
  const source = mustRow(api.store, 'knowledgearticle', 'knowledgearticleid', idOf(args.Source));
  authorizeRow(api, c, 'knowledgearticle', 'read', source);
  const major = String(args.IsMajor) === 'true';
  const root = source.rootarticleid ?? source.knowledgearticleid;
  const majorNumber = Number(source.majorversionnumber ?? 1),
    minorNumber = Number(source.minorversionnumber ?? 0);
  let fresh;
  await write(api, async () => {
    clearLatest(tableOf(api.store, 'knowledgearticle'), root, source.languagelocaleid);
    fresh = await api.records.createInternal(
      c,
      'knowledgearticle',
      draftOf(api, source, {
        majorversionnumber: major ? majorNumber + 1 : majorNumber,
        minorversionnumber: major ? 0 : minorNumber + 1,
        rootarticleid: root,
        parentarticlecontentid: source.knowledgearticleid,
        previousarticlecontentid: source.knowledgearticleid,
      }),
      { authorized: true },
    );
  });
  return { status: 200, body: { '@odata.context': contextFor(c, 'knowledgearticles/$entity'), ...fresh } };
}

// CreateKnowledgeArticleTranslation. The error codes are native; their texts are guesses.
async function createTranslation(api, c) {
  need(api, c, 'knowledgearticle', 'Create');
  const args = argsOf(c);
  const languageId = idOf(args.Language);
  if (!findRow(api.store, 'languagelocale', 'languagelocaleid', languageId)) {
    throw new DataError(`Language with Locale ID ${languageId}, does not exist`, 400, 'InvalidRequest', {
      innerCode: '0x80061400',
    });
  }
  const source = mustRow(api.store, 'knowledgearticle', 'knowledgearticleid', idOf(args.Source));
  authorizeRow(api, c, 'knowledgearticle', 'read', source);
  if (source.isprimary === false)
    throw new DataError('Only primary articles can be translated.', 400, 'InvalidRequest', { innerCode: '0x80061402' });
  const root = source.rootarticleid ?? source.knowledgearticleid;
  const exists = api.store
    .tableRows('knowledgearticle')
    .some(
      (row) =>
        sameId(row.rootarticleid ?? row.knowledgearticleid, root) &&
        key(row.languagelocaleid) === key(languageId) &&
        Number(row.majorversionnumber) === Number(source.majorversionnumber) &&
        Number(row.minorversionnumber) === Number(source.minorversionnumber),
    );
  if (exists)
    throw new DataError('An article translation already exists for this language and version.', 400, 'InvalidRequest', {
      innerCode: '0x80061403',
    });
  let fresh;
  await write(api, async () => {
    clearLatest(tableOf(api.store, 'knowledgearticle'), root, languageId);
    fresh = await api.records.createInternal(
      c,
      'knowledgearticle',
      draftOf(api, source, {
        languagelocaleid: languageId,
        isprimary: false,
        parentarticlecontentid: source.knowledgearticleid,
        rootarticleid: root,
      }),
      { authorized: true },
    );
  });
  return { status: 200, body: { '@odata.context': contextFor(c, 'knowledgearticles/$entity'), ...fresh } };
}

// RollupRequest. The Query entity and the target decide which RollupType values apply (base-environment subset).
const ROLLUP_TYPES = ['None', 'Related', 'Extended'];
const ROLLUP_RULES = {
  activitypointer: { account: ['Related', 'Extended'], contact: ['Related', 'Extended'] },
  annotation: { account: ROLLUP_TYPES, contact: ROLLUP_TYPES },
};
const CHILD_RELATIONS = [
  ['account', 'parentaccountid'],
  ['contact', 'parentcustomerid'],
];
const notForRollup = (name) =>
  new DataError(`The entity ${name} is not a valid entity for rollup.`, 400, 'InvalidRequest', {
    innerCode: '0x80044813',
  });

// RollupType as a name or a number, in the forms a Web API caller sends: Microsoft.Dynamics.CRM.RollupType'Related', Related or 1.
function rollupTypeOf(value) {
  const text = String(value ?? '');
  const name = /^\d+$/.test(text) ? ROLLUP_TYPES[Number(text)] : (/'(\w+)'$/.exec(text)?.[1] ?? text);
  const type = ROLLUP_TYPES.find((entry) => entry.toLowerCase() === String(name).toLowerCase());
  if (!type) throw invalid('The rollup type is invalid.', '0x80040234');
  return type;
}

// The target and its children: Related takes the direct children, Extended every descendant (breadth first, no depth cap).
// ponytail: children are read from the store, not through the caller's privileges; the rows are then read through the GET below.
function rollupSet(store, targetId, type) {
  const set = new Set([key(targetId)]);
  let frontier = type === 'None' ? [] : [targetId];
  while (frontier.length) {
    const next = [];
    for (const parent of frontier) addRollupChildren(store, parent, set, next);
    frontier = type === 'Extended' ? next : [];
  }
  return set;
}

function addRollupChildren(store, parent, set, next) {
  for (const [table, column] of CHILD_RELATIONS)
    for (const row of store.tableRows(table)) {
      const id = row[`${table}id`];
      if (sameId(idOf(row[column]), parent) && !set.has(key(id))) {
        set.add(key(id));
        next.push(id);
      }
    }
}

async function rollup(api, c) {
  const args = argsOf(c);
  const target = refOf(api, args.Target);
  const query = typeof args.Query === 'string' ? JSON.parse(args.Query) : args.Query;
  // A FetchExpression names its table in the document's entity element.
  const entity =
    query?.EntityName ??
    (typeof query?.Query === 'string' ? /<entity\s+name\s*=\s*["']([^"']+)["']/i.exec(query.Query)?.[1] : undefined);
  // The message has processors for the tables it rolls up; any other table has none (live q17 s.raw.rollup,
  // s.raw.rollup-extended, s.raw.rollup-fetch).
  if (!Object.hasOwn(ROLLUP_RULES, entity)) throw unsupportedTable('Rollup', entity);
  const allowed = Object.hasOwn(ROLLUP_RULES[entity], target.logical) ? ROLLUP_RULES[entity][target.logical] : null;
  if (!allowed) throw notForRollup(target.logical); // the target check is a guess
  const type = rollupTypeOf(args.RollupType);
  if (!allowed.includes(type)) throw invalid('The rollup type is invalid.', '0x80040234');
  const set = rollupSet(api.store, target.id, type);
  const { entitySet } = api.store.resolveMapping(entity);
  // All columns, so the regarding or object lookup is present whatever the caller's column set.
  const xml = toFetchXml(modelOf({ ...query, ColumnSet: { AllColumns: true, Columns: [] } }), {
    primaryIdOf: (name) => api.store.resolveMapping(name).idColumn ?? null,
  });
  const path = `/api/data/${c.version}/${entitySet}`;
  const result = await api.records.handle({
    method: 'GET',
    route: parseDataverseRoute(path),
    url: new URL(`${c.origin}${path}?fetchXml=${encodeURIComponent(xml)}`),
    origin: c.origin,
    version: c.version,
    prefer: parsePrefer(undefined),
    headers: {},
    user: c.user,
    caller: c.caller,
    identity: c.identity,
    requestId: c.requestId,
  });
  const lookup = entity === 'annotation' ? '_objectid_value' : '_regardingobjectid_value';
  return collection(
    c,
    (result.body?.value ?? []).filter((row) => set.has(key(row[lookup]))),
  );
}

// OnExternalUpdated, the event a virtual table's data source raises. ponytail: no plug-in or async dispatch, because only
// async steps run for these events. The virtualentitymetadata match (its name column) and the codes are guesses.
function virtualEventMetadata(api, logical) {
  const metadataId = api.metadata?.entity(logical)?.MetadataId;
  return api.store
    .tableRows('virtualentitymetadata')
    .find((row) =>
      row.extensionofrecordid != null
        ? sameId(idOf(row.extensionofrecordid), metadataId)
        : key(row.name) === key(logical),
    );
}
function onExternalEvent(name) {
  return async (api, c) => {
    const args = argsOf(c);
    const logical = refOf(api, args.Target).logical;
    if (!logical) throw invalid('Target is required.');
    need(api, c, logical, 'Write');
    const mapping = api.store.resolveMapping(logical);
    if (!(mapping.isVirtual || mapping.dataSourceId)) throw invalid(`${logical} is not a virtual table.`);
    if (c.target?.mapping && c.target.mapping.logicalName !== logical)
      throw invalid('Target does not match the bound virtual table.');
    if (name === 'OnExternalUpdated' && !Array.isArray(args.ChangedFields)) throw invalid('ChangedFields is required.');
    const meta = virtualEventMetadata(api, logical);
    const enabled = `is${name.toLowerCase()}enabled`;
    if (meta?.[enabled] !== true) throw invalid(`External event ${name} is not enabled for ${logical}.`, '0x80090309');
    if (
      name === 'OnExternalUpdated' &&
      args.ChangedFields.length &&
      meta.ischangedfieldsenabledforupdateevent !== true
    ) {
      throw new DataError(`Changed fields are not enabled for the update event of ${logical}.`, 400, 'InvalidRequest', {
        innerCode: '0x80073019',
      });
    }
    const { ['@odata.type']: ignoredType, ['@odata.id']: ignoredId, ...target } = args.Target ?? {}; // NOSONAR: binding is excluded from the rest object or is a placeholder
    const id = refOf(api, args.Target).id;
    if (id) target[mapping.idColumn] ??= id;
    // Notifications publish the supplied external snapshot. They never create or
    // change a local row: the external provider remains the owner of the data.
    await write(api, () =>
      api.store.recordCommittedEvent(logical, name.toLowerCase(), target, args.ChangedFields ?? Object.keys(target), {
        target,
        previous: args.PreImage ?? null,
        identity: c.identity,
      }),
    );
    return { status: 204 };
  };
}

// Composite data sources are environment variable definitions: a parent of type 100000004 (Data source) with an optional child
// that names it as its parent. A new row's id is derived from the schema name, so both messages address the same rows.
const ENV_DEFINITION = 'environmentvariabledefinition';
const ENV_VALUE = 'environmentvariablevalue';
const DATA_SOURCE_TYPE = 100000004;
// The definition row of a schema name, compared without case: the name is unique, so an existing definition is found
// whoever wrote it, and its id is kept.
const definitionRowOf = (store, schema) =>
  store.tableRows(ENV_DEFINITION).find((row) => row.schemaname != null && key(row.schemaname) === key(schema));
const definitionIdOf = (store, schema) =>
  definitionRowOf(store, schema)?.environmentvariabledefinitionid ??
  uuidV5(orgIdOf(store), `environmentvariabledefinition:${key(schema)}`);
const valueIdOf = (store, schema) => uuidV5(orgIdOf(store), `environmentvariablevalue:${key(schema)}`);

// The privileges of an upsert of one definition and its value, checked before anything is written: write on an existing
// row, create for a new one. An existing definition that is not a data source is refused with 412 0x80040237.
const authorizeWrite = (api, c, logical, row) => authorizeRow(api, c, logical, row ? 'write' : 'create', row);
function authorizeUpsert(api, c, { schema, value }) {
  const definition = definitionRowOf(api.store, schema);
  authorizeWrite(api, c, ENV_DEFINITION, definition);
  if (definition && Number(definition.type) !== DATA_SOURCE_TYPE)
    throw new DataError(`Environment variable '${schema}' is not a data source.`, 412, 'PreconditionFailed', {
      innerCode: '0x80040237',
    });
  if (value == null || value === '') return;
  authorizeWrite(
    api,
    c,
    ENV_VALUE,
    definition ? valueRowOf(api.store, definition.environmentvariabledefinitionid) : null,
  );
}

// Writes a definition through the pipeline, so ownership, audit and plug-in steps apply; returns its id.
async function upsertDefinition(api, c, { schema, displayName, parameterKey, apiId, parentId }) {
  const id = definitionIdOf(api.store, schema);
  const fields = {
    schemaname: schema,
    displayname: displayName ?? null,
    parameterkey: parameterKey ?? null,
    apiid: apiId ?? null,
    type: DATA_SOURCE_TYPE,
    parentdefinitionid: parentId ?? null,
  };
  if (definitionRowOf(api.store, schema))
    await api.records.updateInternal(c, ENV_DEFINITION, id, fields, { authorized: true });
  else
    await api.records.createInternal(
      c,
      ENV_DEFINITION,
      { environmentvariabledefinitionid: id, ...fields },
      { authorized: true },
    );
  return id;
}

// Writes a value through the pipeline; an empty value is not written.
async function upsertValue(api, c, definitionId, schema, value) {
  if (value == null || value === '') return;
  const row = valueRowOf(api.store, definitionId);
  if (row)
    await api.records.updateInternal(c, ENV_VALUE, row.environmentvariablevalueid, { value }, { authorized: true });
  else
    await api.records.createInternal(
      c,
      ENV_VALUE,
      {
        environmentvariablevalueid: valueIdOf(api.store, schema),
        environmentvariabledefinitionid: definitionId,
        value,
      },
      { authorized: true },
    );
}

// The rows that pass the caller's read filter on a table; every row when the caller has no row filter there.
function readableRows(api, user, logical, rows) {
  const readable = api.principals.readFilter({ user, entity: logical, mapping: api.store.resolveMapping(logical) });
  return readable ? rows.filter((row) => readable(row)) : rows;
}

// Whether the caller holds the read privilege of a table at some depth.
function canRead(api, user, logical) {
  try {
    api.principals.authorize({ user, entity: logical, operation: 'read', mapping: api.store.resolveMapping(logical) });
    return true;
  } catch (error) {
    if (error.status === 403) return false;
    throw error;
  }
}

// The values of a definition the caller may see: none without read on the value table, else those past its read filter.
function valuesOf(api, c, definition) {
  if (!canRead(api, c.user, ENV_VALUE)) return [];
  const values = api.store
    .tableRows(ENV_VALUE)
    .filter((value) => sameId(value.environmentvariabledefinitionid, definition.environmentvariabledefinitionid));
  return readableRows(api, c.user, ENV_VALUE, values);
}

// The definition with its values expanded under the navigation property name.
const expanded = (api, c, row) => ({
  ...row,
  environmentvariabledefinition_environmentvariablevalue: valuesOf(api, c, row),
});
const definitionOf = (store, schema) =>
  findRow(store, ENV_DEFINITION, 'environmentvariabledefinitionid', definitionIdOf(store, schema));

async function upsertComposite(api, c) {
  const a = argsOf(c);
  if (!a.ParentSchemaName || !a.ParentParameterKey)
    throw invalid('ParentSchemaName and ParentParameterKey are required.');
  const parent = {
    schema: a.ParentSchemaName,
    displayName: a.ParentDisplayName,
    parameterKey: a.ParentParameterKey,
    apiId: a.ParentApiId,
    value: a.ParentValue,
  };
  const child = a.ChildSchemaName
    ? {
        schema: a.ChildSchemaName,
        displayName: a.ChildDisplayName,
        parameterKey: a.ChildParameterKey,
        value: a.ChildValue,
      }
    : null;
  authorizeUpsert(api, c, parent);
  if (child) authorizeUpsert(api, c, child);
  await write(api, async () => {
    const parentId = await upsertDefinition(api, c, parent);
    await upsertValue(api, c, parentId, parent.schema, parent.value);
    if (child) {
      const childId = await upsertDefinition(api, c, { ...child, parentId });
      await upsertValue(api, c, childId, child.schema, child.value);
    }
  });
  return { status: 204 };
}

// The definitions answered as the environmentvariabledefinition collection they are.
const definitions = (api, c, rows) => ({
  status: 200,
  body: {
    '@odata.context': contextFor(
      c,
      api.store.state.mappings[ENV_DEFINITION]?.entitySet ?? 'environmentvariabledefinitions',
    ),
    value: readableRows(api, c.user, ENV_DEFINITION, rows).map((row) => expanded(api, c, row)),
  },
});

// The parent and the child when both exist; otherwise nothing is found and the answer is empty.
function retrieveComposite(api, c) {
  authorizeRow(api, c, ENV_DEFINITION, 'read');
  const a = argsOf(c);
  const parent = definitionOf(api.store, a.ParentSchemaName);
  const child = definitionOf(api.store, a.ChildSchemaName);
  return definitions(api, c, parent && child ? [parent, child] : []);
}

function retrieveAllComposite(api, c) {
  authorizeRow(api, c, ENV_DEFINITION, 'read');
  const { ParentSchemaName } = argsOf(c);
  const parent = definitionOf(api.store, ParentSchemaName);
  if (!parent)
    throw new DataError(
      `No environment variable definition with data source type was found with schema name ${ParentSchemaName}`,
      400,
      'InvalidRequest',
      { innerCode: '0x80040265' },
    );
  const children = api.store
    .tableRows(ENV_DEFINITION)
    .filter((row) => sameId(row.parentdefinitionid, parent.environmentvariabledefinitionid));
  return definitions(api, c, [parent, ...children]);
}

// Certificate credentials belong to a managed identity (powerpagesmanagedidentity is absent, so only managedidentity is served).
// No texts are documented for these, so the error texts below are guesses.
function ownerOf(store, logical, id) {
  if (logical !== 'managedidentity') throw invalid(`${logical} cannot hold certificate credentials.`);
  return mustRow(store, 'managedidentity', 'managedidentityid', id);
}

async function addCertificate(api, c) {
  need(api, c, 'certificatecredential', 'Write');
  const a = argsOf(c);
  const entityId = idOf(a.entityId);
  ownerOf(api.store, a.entityLogicalName, entityId);
  const thumb = String(a.thumbprint ?? '').toUpperCase();
  if (!/^(?:[0-9A-F]{40}|[0-9A-F]{64})$/.test(thumb))
    throw new DataError('The given certificate is invalid.', 400, 'InvalidRequest', { innerCode: '0x8005E23A' });
  const id = uuidV5(entityId, `cc:${thumb}`);
  await write(api, () => {
    const rows = tableOf(api.store, 'certificatecredential');
    if (!rows.some((row) => sameId(row.certificatecredentialid, id))) {
      rows.push({
        certificatecredentialid: id,
        thumbprint: thumb,
        componentid: entityId,
        name: thumb,
        statecode: 0,
        statuscode: 1,
      });
    }
  });
  return { status: 204 };
}

function getCertificates(api, c) {
  need(api, c, 'certificatecredential', 'Read');
  const a = argsOf(c);
  const entityId = idOf(a.entityId);
  ownerOf(api.store, a.entityLogicalName, entityId);
  return collection(
    c,
    api.store.tableRows('certificatecredential').filter((row) => sameId(row.componentid, entityId)),
  );
}

async function removeCertificate(api, c) {
  need(api, c, 'certificatecredential', 'Write');
  const a = argsOf(c);
  const entityId = idOf(a.entityId);
  ownerOf(api.store, a.entityLogicalName, entityId);
  const certificateId = idOf(a.certificateCredentialId);
  const found = api.store
    .tableRows('certificatecredential')
    .some((row) => sameId(row.certificatecredentialid, certificateId) && sameId(row.componentid, entityId));
  if (!found)
    throw new DataError('The given certificate cannot be found.', 404, 'NotFound', { innerCode: '0x8005E239' });
  await write(api, () => {
    const rows = tableOf(api.store, 'certificatecredential');
    const index = rows.findIndex(
      (row) => sameId(row.certificatecredentialid, certificateId) && sameId(row.componentid, entityId),
    );
    if (index >= 0) rows.splice(index, 1);
  });
  return { status: 204 };
}

// .NET Guid.ToByteArray order: the first three groups little-endian, the last two as written.
function netGuidBytes(guid) {
  const b = Buffer.from(guid.replaceAll('-', ''), 'hex');
  return Buffer.concat([
    b.subarray(0, 4).reverse(),
    b.subarray(4, 6).reverse(),
    b.subarray(6, 8).reverse(),
    b.subarray(8),
  ]);
}
const FIC_COMPONENTS = {
  pluginassembly: 'pluginassemblyid',
  pluginpackage: 'pluginpackageid',
  serviceendpoint: 'serviceendpointid',
};

// The federated identity subject of a managed identity bound to a component. The h segment is a stand-in: native hashes the
// signing certificate.
function ficSubject(api, c) {
  const a = argsOf(c);
  const logical = String(a.ComponentName ?? '').toLowerCase();
  if (!Object.hasOwn(FIC_COMPONENTS, logical)) throw invalid(`${a.ComponentName} has no managed identity.`);
  need(api, c, logical, 'Read');
  const id = idOf(a.ComponentId);
  const component = mustRow(api.store, logical, FIC_COMPONENTS[logical], id);
  if (!idOf(component.managedidentityid)) throw invalid(`${logical} has no managed identity.`);
  const tenant = tenantOf(api);
  const environment = api.settings?.environmentId ?? `Default-${tenant}`;
  const hash = createHash('sha256').update(String(id).toLowerCase()).digest('hex');
  return respond(c, 'GetComponentManagedIdentityFIC', {
    FICSubject: `/eid1/c/pub/t/${netGuidBytes(tenant).toString('base64url')}/a/qzXoWDkuqUa3l6zM5mM0Rw/n/plugin/e/${environment}/h/${hash}`,
  });
}

// Business process flows are workflow rows of category 4. Each instance table is named by the definition's uniquename.
const BPF_CATEGORY = 4;
const ACTIVATED = 1;
function bpfDefinitions(store, match) {
  return store.tableRows('workflow').filter((row) => Number(row.category) === BPF_CATEGORY && match(row));
}
function instanceMapping(store, name) {
  try {
    return store.resolveMapping(name);
  } catch {
    return null; // a definition whose instance table is not in the store
  }
}

// The column of an instance row that names the primary record: bpf_<entity>id, else <entity>id.
function instanceLookupOf(store, mapping, logical) {
  const rows = store.tableRows(mapping.logicalName);
  return [`bpf_${logical}id`, `${logical}id`].find(
    (column) => column in (mapping.fields ?? {}) || rows.some((row) => column in row),
  );
}

// The instance rows of one flow on the primary record that the caller may read, in the records layer's format, each with
// its stage. The caller needs the read privilege of the instance table first.
async function instanceRowsOf(api, c, mapping, lookup, entityId) {
  need(api, c, mapping.logicalName, 'Read');
  const matched = api.store.tableRows(mapping.logicalName).filter((row) => sameId(row[lookup], entityId));
  const readable = readableRows(api, c.user, mapping.logicalName, matched);
  const stages = new Map(readable.map((row) => [key(row[mapping.idColumn]), idOf(row.activestageid)]));
  const { value } = (
    await messageCollection(
      api,
      c,
      mapping.logicalName,
      readable.map((row) => row[mapping.idColumn]),
    )
  ).body;
  // In the table's insertion order (the collection read orders by its own rules), for processInstances' tie rule.
  const position = new Map(readable.map((row, index) => [key(row[mapping.idColumn]), index]));
  return value
    .map((row) => ({ ...row, processstageid: stages.get(key(row[mapping.idColumn])) ?? null }))
    .sort((x, y) => position.get(key(x[mapping.idColumn])) - position.get(key(y[mapping.idColumn])));
}

// RetrieveProcessInstances. The instances of the activated flows on this entity, newest first. The caller needs read on the
// primary table, then the primary record must exist (404 when it is missing) and be readable by the caller; the instance rows
// are those that pass the caller's read filter.
async function processInstances(api, c) {
  const a = argsOf(c);
  const logical = a.EntityLogicalName;
  const entityId = idOf(a.EntityId);
  if (!api.store.state.mappings[key(logical)]?.logicalName) throw metadataCacheMiss(api.store, logical);
  need(api, c, logical, 'Read');
  authorizeRow(
    api,
    c,
    logical,
    'read',
    mustRow(api.store, logical, api.store.resolveMapping(logical).idColumn, entityId),
  );
  const found = [];
  for (const definition of bpfDefinitions(
    api.store,
    (row) => key(row.primaryentity) === key(logical) && Number(row.statecode) === ACTIVATED,
  )) {
    const mapping = instanceMapping(api.store, definition.uniquename);
    if (!mapping) continue;
    const lookup = instanceLookupOf(api.store, mapping, logical);
    if (!lookup) continue;
    found.push(...(await instanceRowsOf(api, c, mapping, lookup, entityId)));
  }
  // Equal modifiedon (whole seconds) lists the later inserted row first (table order; across flows, the later flow's).
  found.reverse();
  found.sort((x, y) => (Date.parse(y.modifiedon) || 0) - (Date.parse(x.modifiedon) || 0));
  const set = api.store.state.mappings.businessprocessflowinstance?.entitySet ?? 'businessprocessflowinstances';
  return { status: 200, body: { '@odata.context': contextFor(c, set), value: found } };
}

// The instance row with this id, in the instance table that holds it, with its flow definition.
function instanceById(store, id) {
  for (const definition of bpfDefinitions(store, () => true)) {
    const mapping = instanceMapping(store, definition.uniquename);
    const row = mapping
      ? store.tableRows(mapping.logicalName).find((entry) => sameId(entry[mapping.idColumn], id))
      : undefined;
    if (row) return { definition, instance: row, logical: mapping.logicalName };
  }
  return null;
}

// RetrieveActivePath. ponytail: no branch conditions, so every stage of the flow is on the path; the traversed stages come
// first, in order. ponytail: the entity name is not known from the instance id, so the not-found message omits it.
function activePath(api, c) {
  need(api, c, 'processstage', 'Read');
  const id = idOf(argsOf(c).ProcessInstanceId);
  const found = instanceById(api.store, id);
  if (!found) return { status: 200, body: { '@odata.context': contextFor(c, 'processstages'), value: [] } };
  authorizeRow(api, c, found.logical, 'read', found.instance);
  const { definition, instance } = found;
  const stages = api.store.tableRows('processstage').filter((stage) => sameId(stage.processid, definition.workflowid));
  const traversed = String(instance.traversedpath ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const value = [
    ...traversed.map((stageId) => stages.find((stage) => sameId(stage.processstageid, stageId))).filter(Boolean),
    ...stages.filter((stage) => !traversed.some((stageId) => sameId(stageId, stage.processstageid))),
  ];
  return { status: 200, body: { '@odata.context': contextFor(c, 'processstages'), value } };
}

// SetProcess: starts the NewProcess for the Target at its first stage, or leaves its instance as it is; instances of other flows
// stay (recorded 2026-12-23, two runs). The caller's rights were not recorded: it needs write on the record and create on the
// instance table. Without a new process nothing changes; a flow that Mirage cannot start is refused.
async function setProcess(api, c) {
  const { Target, NewProcess, NewProcessInstance } = argsOf(c);
  if (NewProcess == null && NewProcessInstance == null) return null;
  const flow = NewProcess && bpfDefinitions(api.store, (row) => sameId(row.workflowid, idOf(NewProcess)))[0];
  const instances = flow && instanceMapping(api.store, flow.uniquename);
  const { logical, id } = refOf(api, Target);
  if (instances && key(flow.primaryentity) === logical) {
    authorizeRow(
      api,
      c,
      logical,
      'update',
      mustRow(api.store, logical, api.store.resolveMapping(logical).idColumn, id),
    );
    need(api, c, instances.logicalName, 'Create');
    if (await api.businessProcessFlows?.start(flow.workflowid, id)) return null;
  }
  throw new DataError('SetProcess is for internal use only and is not simulated.', 501, 'NotImplemented', {
    innerCode: '0x80040216',
  });
}

function install(api) {
  const op = (name, kind, binding, handle, csdl, entity, options = {}) =>
    api.registry.register({
      name,
      kind,
      binding,
      ...(entity ? { entity } : {}),
      ...options,
      csdl,
      handle: handle.bind(null, api),
    });
  op('FetchXmlToQueryExpression', 'function', 'unbound', fetchXmlToQueryExpression, CSDL.FetchXmlToQueryExpression);
  op('QueryExpressionToFetchXml', 'action', 'unbound', queryExpressionToFetchXml, CSDL.QueryExpressionToFetchXml);
  op('ValidateFetchXmlExpression', 'function', 'unbound', validateFetchXmlExpression, CSDL.ValidateFetchXmlExpression);
  op('ValidateSavedQuery', 'action', 'collection', validateSavedQuery, CSDL.ValidateSavedQuery, 'savedquery');
  op('RetrieveTimestamp', 'function', 'unbound', retrieveTimestamp, CSDL.RetrieveTimestamp);
  op('FullTextSearchKnowledgeArticle', 'action', 'unbound', fullTextSearch, CSDL.FullTextSearchKnowledgeArticle);
  op(
    'SearchByTitleKbArticle',
    'function',
    'collection',
    kbSearch('title'),
    CSDL.kbSearch('SearchByTitleKbArticle'),
    'kbarticle',
  );
  op(
    'SearchByKeywordsKbArticle',
    'function',
    'collection',
    kbSearch('keywords'),
    CSDL.kbSearch('SearchByKeywordsKbArticle'),
    'kbarticle',
  );
  op(
    'SearchByBodyKbArticle',
    'function',
    'collection',
    kbSearch('content'),
    CSDL.kbSearch('SearchByBodyKbArticle'),
    'kbarticle',
  );
  op(
    'RetrieveByTopIncidentSubjectKbArticle',
    'function',
    'entity',
    retrieveByTopIncidentSubject,
    CSDL.RetrieveByTopIncidentSubjectKbArticle,
    'subject',
    { acceptsTargetReference: true },
  );
  // Each is unbound and declared from its native signature (the registry builds the CSDL from it). Edm.Untyped stands in
  // for the QueryBase and the RollupType enum, which are not declared here.
  const declare = (name, kind, handle, signature) =>
    api.registry.register({ name, kind, binding: 'unbound', signature, handle: handle.bind(null, api) });
  declare('IncrementKnowledgeArticleViewCount', 'function', incrementViews, {
    params: [
      ['Source', 'mscrm.crmbaseentity'],
      ['ViewDate', 'Edm.DateTimeOffset'],
      ['Location', 'Edm.Int32'],
      ['Count', 'Edm.Int32'],
    ],
    returns: 'mscrm.crmbaseentity',
  });
  declare('CreateKnowledgeArticleVersion', 'action', createVersion, {
    params: [
      ['Source', 'mscrm.crmbaseentity'],
      ['IsMajor', 'Edm.Boolean'],
    ],
    returns: 'mscrm.crmbaseentity',
  });
  declare('CreateKnowledgeArticleTranslation', 'action', createTranslation, {
    params: [
      ['Source', 'mscrm.crmbaseentity'],
      ['Language', 'mscrm.crmbaseentity'],
      ['IsMajor', 'Edm.Boolean'],
    ],
    returns: 'mscrm.crmbaseentity',
  });
  declare('Rollup', 'function', rollup, {
    params: [
      ['Target', 'mscrm.crmbaseentity'],
      ['Query', 'Edm.Untyped'],
      ['RollupType', 'Edm.String'],
    ],
    returns: 'Collection(mscrm.crmbaseentity)',
  });
  const virtualBindings = new Set();
  const registerVirtualBindings = () => {
    for (const [entity, mapping] of Object.entries(api.store.state.mappings)) {
      if (!mapping.isVirtual && !mapping.dataSourceId) continue;
      for (const name of ['OnExternalCreated', 'OnExternalUpdated', 'OnExternalDeleted']) {
        const key = `${name}:${entity}`;
        if (virtualBindings.has(key) || virtualEventMetadata(api, entity)?.[`is${name.toLowerCase()}enabled`] !== true)
          continue;
        const signature = {
          params: [
            ['Target', 'mscrm.crmbaseentity'],
            ...(name === 'OnExternalUpdated'
              ? [
                  ['PreImage', 'mscrm.crmbaseentity'],
                  ['ChangedFields', 'Collection(Edm.String)'],
                ]
              : []),
          ],
        };
        api.registry.register({
          name,
          kind: 'action',
          binding: 'collection',
          entity,
          signature,
          handle: onExternalEvent(name).bind(null, api),
        });
        virtualBindings.add(key);
      }
    }
  };
  for (const name of ['OnExternalCreated', 'OnExternalUpdated', 'OnExternalDeleted']) {
    const signature = {
      params: [
        ['Target', 'mscrm.crmbaseentity'],
        ...(name === 'OnExternalUpdated'
          ? [
              ['PreImage', 'mscrm.crmbaseentity'],
              ['ChangedFields', 'Collection(Edm.String)'],
            ]
          : []),
      ],
    };
    declare(name, 'action', onExternalEvent(name), signature);
  }
  registerVirtualBindings();
  api.recordHooks?.add('afterWrite', (_c, mapping) => {
    if (mapping.logicalName === 'virtualentitymetadata') registerVirtualBindings();
  });
  declare('UpsertCompositeDataSource', 'action', upsertComposite, {
    params: [
      ['ParentDisplayName', 'Edm.String'],
      ['ParentSchemaName', 'Edm.String'],
      ['ParentParameterKey', 'Edm.String'],
      ['ParentApiId', 'Edm.String'],
      ['ParentValue', 'Edm.String'],
      ['ChildDisplayName', 'Edm.String'],
      ['ChildSchemaName', 'Edm.String'],
      ['ChildParameterKey', 'Edm.String'],
      ['ChildValue', 'Edm.String'],
    ],
  });
  declare('RetrieveCompositeDataSource', 'function', retrieveComposite, {
    params: [
      ['ParentSchemaName', 'Edm.String'],
      ['ChildSchemaName', 'Edm.String'],
    ],
    returns: 'Collection(mscrm.crmbaseentity)',
  });
  declare('RetrieveAllCompositeDataSources', 'function', retrieveAllComposite, {
    params: [['ParentSchemaName', 'Edm.String']],
    returns: 'Collection(mscrm.crmbaseentity)',
  });
  declare('AddCertificateCredential', 'action', addCertificate, {
    params: [
      ['thumbprint', 'Edm.String'],
      ['entityId', 'Edm.Guid'],
      ['entityLogicalName', 'Edm.String'],
    ],
  });
  declare('GetCertificateCredential', 'action', getCertificates, {
    params: [
      ['entityLogicalName', 'Edm.String'],
      ['entityId', 'Edm.Guid'],
    ],
    returns: 'Collection(mscrm.crmbaseentity)',
  });
  declare('RemoveCertificateCredential', 'action', removeCertificate, {
    params: [
      ['entityLogicalName', 'Edm.String'],
      ['entityId', 'Edm.Guid'],
      ['certificateCredentialId', 'Edm.Guid'],
    ],
  });
  declare('GetComponentManagedIdentityFIC', 'function', ficSubject, {
    params: [
      ['ComponentName', 'Edm.String'],
      ['ComponentId', 'Edm.Guid'],
    ],
    response: [['FICSubject', 'Edm.String']],
  });
  declare('RetrieveProcessInstances', 'function', processInstances, {
    params: [
      ['EntityId', 'Edm.Guid'],
      ['EntityLogicalName', 'Edm.String'],
    ],
    returns: 'Collection(mscrm.crmbaseentity)',
  });
  declare('RetrieveActivePath', 'function', activePath, {
    params: [['ProcessInstanceId', 'Edm.Guid']],
    returns: 'Collection(mscrm.processstage)',
  });
  registerAddon(api, {
    name: 'SetProcess',
    handle: (c) => setProcess(api, c),
    kind: 'action',
    binding: 'unbound',
    signature: {
      params: [
        ['Target', 'mscrm.crmbaseentity'],
        ['NewProcess', 'mscrm.crmbaseentity'],
        ['NewProcessInstance', 'mscrm.crmbaseentity'],
      ],
    },
  });
  // Synchronises the knowledge management settings with the knowledge service; Mirage has none, so nothing changes (204).
  registerAddon(api, {
    name: '_SyncKnowledgeManagementSettings',
    kind: 'action',
    binding: 'unbound',
    signature: {},
    handle: () => null,
  });
  // These platform contracts are discoverable but have no public behavioral
  // contract. Trusted packs can supply their implementation; unknown behavior
  // remains an explicit error instead of a fabricated successful response.
  for (const [name, signature] of [
    [
      '_Downloademailasattachment',
      {
        params: [
          ['emailIdToBeDownloaded', 'Edm.String'],
          ['additionalParameter', 'Edm.String'],
        ],
        response: [['emailRecordData', 'Edm.String']],
      },
    ],
    ['_InvokeHideReserveEntities', { response: [['output', 'Edm.String']] }],
    ['cascadeAsync_SuccessAPI', { params: [['casadeAsync_JobName', 'Edm.String']] }],
  ])
    registerAddon(api, {
      name,
      kind: 'action',
      binding: 'unbound',
      signature,
      fallback: () =>
        /* NOSONAR */ new DataError(`${name} has no configured local implementation.`, 501, 'NotImplemented', {
          innerCode: '0x80040216',
        }),
    });
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'dataverse-misc-messages',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    operations: [
      {
        name: 'ValidateFetchXmlExpression',
        level: 'contract',
        reason:
          'Parses the FetchXML; the documented performance checks are not simulated, so no messages are reported.',
      },
      {
        name: 'GetComponentManagedIdentityFIC',
        level: 'contract',
        reason: 'The subject hash segment is a stand-in.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-misc-messages', install, describe };
