// The Dataverse Web API's own FetchXML refusals, in the order the platform makes them, for a direct Dataverse HTTP read
// (fetchxml-engine.mjs planFetch with dataverseWebApi and a native schema). Portal, Liquid and SDK queries never come here.
//
// The platform converts the FetchXML document to a query in one pass and refuses its first fault:
// 1. the <fetch> element: its name, then distinct, datasource, count and top with count;
// 2. the root <entity>, then each entity node's children in document order: an <attribute> as it comes, a <link-entity> as it
//    comes (its type, table, join columns, then its own children), and after them the node's orders and then its filters;
// 3. the query the conversion produced: the page number, the restrictions of the semi-join link types and unique aliases.
// The conversion's refusals carry no CDS error annotations (details.unannotated); the query's do (live run q17 with Prefer
// odata.include-annotations="*": 0x80041103, 0x80041115, 0x8004111a, 0x80041132 bare; 0x80041121, 0x80041130 annotated).
import { DataError } from './data-error.mjs';
import { aggregateTypeName } from './dataverse-aggregates.mjs';
import { PRINCIPAL_TABLES, sqlError } from './dataverse-option-checks.mjs';
import { fieldKind } from './dataverse-values.mjs';
import { metadataCacheMiss } from './dataverse-operation-signatures.mjs';
import { CRM_FUNCTIONS, HIERARCHY_OPERATORS, notHierarchicalError } from './dataverse-conditions.mjs';
import { cookieColumnName, isNativeAggregate, namedTable, parseXmlDocument, xmlSpacing } from './fetchxml-engine.mjs';
import {
  QUERY_FAULTS,
  assertConditionValue,
  conditionClrType,
  assertPlatformCondition,
  floatParameterError,
  isNonFiniteDouble,
  assertChoicesOperator,
  platformOperatorName,
} from './dataverse-condition-checks.mjs';

const AGGREGATES = new Set(['count', 'countcolumn', 'sum', 'avg', 'min', 'max']);
const DATE_GROUPINGS = new Set(['day', 'week', 'month', 'quarter', 'year', 'fiscal-period', 'fiscal-year']);
const LINK_TYPES = new Set(['natural', 'inner', 'in', 'matchfirstrowusingcrossapply', 'exists', 'outer']);
const FILTER_LINK_TYPES = new Set(['any', 'not any', 'all', 'not all']);
const RESTRICTED_LINKS = {
  any: 'Any',
  'not any': 'NotAny',
  all: 'All',
  'not all': 'NotAll',
  exists: 'Exists',
  in: 'In',
};
export const SYSTEM_DATES = new Set(['createdon', 'modifiedon', 'overriddencreatedon']);
const SYSTEM_COLUMNS = new Set([
  ...SYSTEM_DATES,
  'versionnumber',
  'statecode',
  'statuscode',
  'importsequencenumber',
  'timezoneruleversionnumber',
  'utcconversiontimezonecode',
]);

// Operators that take the value attribute: the comparisons and the CRM functions of one operand.
const SINGLE_VALUE_OPERATORS = new Set([
  'eq',
  'ne',
  'neq',
  'gt',
  'ge',
  'lt',
  'le',
  'like',
  'not-like',
  'begins-with',
  'not-begin-with',
  'ends-with',
  'not-end-with',
  'not-on',
  'mask',
  'not-mask',
  ...Object.values(CRM_FUNCTIONS)
    .filter((spec) => spec.values === 'one' && spec.operator)
    .map((spec) => spec.operator),
]);
const COLUMN_COMPARISON_OPERATORS = new Set(['eq', 'ne', 'neq', 'gt', 'ge', 'lt', 'le']);
// The CLR type a column comparison (valueof) reads for each column kind.
const CLR_TYPES = {
  string: 'System.String',
  multichoice: 'System.String',
  choice: 'System.Int32',
  integer: 'System.Int32',
  decimal: 'System.Decimal',
  double: 'System.Double',
  datetime: 'System.DateTime',
  boolean: 'System.Boolean',
  guid: 'System.Guid',
};
// Operators whose operands the shared checks read (dataverse-condition-checks.mjs); the others take one literal.
const CHECKED_OPERATORS = new Set(['in', 'not-in', 'between', 'not-between', 'contain-values', 'not-contain-values']);

const children = (node, name) => node.children.filter((child) => child.name === name);
const escape = (value) =>
  String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

// The whitespace the document wrote around a child, with its line ends read as XML reads them (CR LF and CR are LF).
const spacing = (node, side, compact) =>
  compact
    ? ''
    : String(xmlSpacing.get(node)?.[side] ?? '')
        .replaceAll('\r\n', '\n')
        .replaceAll('\r', '\n');
/**
 * A node as the platform quotes it in NodeXml: attributes in authored order, every value below it redacted, and the
 * whitespace between its children as written (live cov8-fetchxml indented-document.refusal.*). `compact`: as the platform
 * writes a query it rebuilt, without that whitespace.
 */
export function nativeNodeXml(node, below = false, compact = false) {
  // A rebuilt filter names its type (live cov8-fetchxml indented-document.refusal.entity-mismatch.*).
  const written =
    compact && node.name === 'filter' && node.attrs.type == null ? { type: 'and', ...node.attrs } : node.attrs;
  const attributes = Object.entries(written)
    .map(([key, value]) => ` ${key}="${key === 'value' ? 'redacted' : escape(value)}"`)
    .join('');
  let text = node.children.length && !String(node.text ?? '').trim() ? '' : (node.text ?? '');
  if (below && node.name === 'value' && text !== '') text = 'redacted';
  else text = escape(text);
  const inner = nativeInnerXml(node, compact);
  return inner || text ? `<${node.name}${attributes}>${text}${inner}</${node.name}>` : `<${node.name}${attributes} />`;
}
/** The children of a node as NodeXml quotes them, with the whitespace between them. */
const nativeInnerXml = (node, compact = false) =>
  node.children.length
    ? node.children.map((child) => spacing(child, 'before', compact) + nativeNodeXml(child, true, compact)).join('') +
      spacing(node, 'after', compact)
    : '';

/**
 * A query on a navigation names the navigation's table: another one fails with the query as the platform writes it, in
 * the Retrieve of the parent row (live cov5-fetchxml nav.fetch-on-existing-navigation.other-table; the step is the parent
 * table's Retrieve step of open27 annotated.*).
 */
export function assertFetchTable(xml, logical, parent) {
  let fetch;
  try {
    fetch = parseXmlDocument(xml, { root: 'fetch' });
  } catch {
    return; // The query's own checks refuse what does not parse.
  }
  const entity = children(fetch, 'entity')[0];
  const name = entity?.attrs.name;
  if (name == null || name === logical) return;
  const head = `<fetch distinct="${isTrue(fetch.attrs.distinct)}" useraworderby="false" no-lock="false" mapping="logical">`;
  throw query(
    `Entity Name specified in FetchXml does not match the entity name in the EntityExpression platformNameFromFetchXml: ${name} platformName: ${logical} fetchxml: ${head}${nativeNodeXml(entity, false, true)}</fetch>`,
    '0x80041128',
    { platformName: 'QueryBuilderEntitiesDontMatch', logical: parent, serviceMethod: 'GET' },
  );
}

// details.unannotated answers no annotations (dataverse-odata.mjs dataverseError).
const conversion = (message, innerCode, details = {}) =>
  new DataError(message, 400, 'InvalidFetchXml', { innerCode, unannotated: true, ...details });
const query = (message, innerCode, details = {}) =>
  new DataError(message, 400, 'InvalidFetchXml', { innerCode, ...details });

const isTrue = (text) => /^(?:true|1)$/.test(text?.trim() ?? '');
export const isInt32Text = (text) =>
  /^[+-]?\d+$/.test(text.trim()) && Number(text) >= -2147483648 && Number(text) <= 2147483647;
export const FORMAT_MESSAGE = 'Input string was not in a correct format.';
// top is read as a number from 0 to 5000; a text that is no number fails the read itself (live cov-fetchxml attr.top-5001,
// attr.top-negative, attr.top-text: 500 0x0).
function assertTop(top, page) {
  if (top == null) return;
  if (!isInt32Text(top)) throw new DataError(FORMAT_MESSAGE, 500, 'InvalidFetchXml', { innerCode: '0x0' });
  const value = Number(top);
  if (value < 0 || value > 5000) throw conversion('Expected value between 0 and 5000 inclusive.', '0x80040203');
  // Before a count is looked at (recorded live 2026-12-23, two runs).
  if (page != null) throw conversion("The top attribute can't be specified with paging attribute page", '0x80040203');
}
function assertSqlParameter(text) {
  if (!isInt32Text(text))
    throw conversion(
      `Parameter with name ${text} is not a valid SQL parameter as it does not begin with '@'`,
      '0x80040203',
    );
}
// The page of a counted query is a parameter too, and not negative (live cov-fetchxml attr.page-text, attr.page-negative).
function assertPageText(page) {
  if (page == null) return;
  assertSqlParameter(page);
  if (Number(page) < 0) throw conversion('Value for this parameter must be equal or greater than zero.', '0x80040203');
}
// aggregatelimit counts from 1 to 50000 (live cov-fetchxml attr.aggregatelimit-zero, attr.aggregatelimit-over).
function assertAggregateLimit(limit) {
  if (limit == null || !isInt32Text(limit)) return;
  const value = Number(limit);
  if (value < 1 || value > 50000) throw conversion('Expected value between 1 and 50000 inclusive.', '0x80040203');
}
function assertFetchAttributes(fetch) {
  const { distinct, datasource, count, top, page } = fetch.attrs;
  if (distinct != null && !/^(?:true|false|1|0)$/.test(distinct.trim()))
    throw conversion(`The value '${distinct}' is not a valid value. NodeXml: ${nativeNodeXml(fetch)}`, '0x80041115');
  if (datasource != null && !/^(?:retained|bin)$/i.test(datasource))
    throw conversion(
      `The only valid value for datasource is 'retained' or 'bin' datasource value : ${datasource}`,
      '0x80041108',
    );
  assertTop(top, page);
  if (count != null) {
    assertSqlParameter(count);
    if (top != null) throw conversion("The top attribute can't be specified with paging attribute count", '0x80040203');
    assertPageText(page);
  }
  if (top != null && isTrue(fetch.attrs.returntotalrecordcount))
    throw conversion("The top attribute can't be specified with paging attribute returntotalrecordcount", '0x80040203');
  assertAggregateLimit(fetch.attrs.aggregatelimit);
  // A distinct query names its columns (live open5 both.distinctNoAttrs.*: after count, before every other fault).
  if (isTrue(distinct))
    for (const root of children(fetch, 'entity'))
      if (children(root, 'no-attrs').length)
        throw conversion('The no-attrs tag cannot be used in conjuction with Distinct set to true.', '0x8004112c');
}

/**
 * The schema the refusals read from a store: a table by its exact logical name, a column by its exact (lowercase) logical
 * name, and the store's own metadata cache miss for an unknown table. metadata(logical) -> field definitions.
 */
export function nativeFetchSchema(
  store,
  metadata,
  {
    now = () => Date.now(),
    attributeId = () => undefined,
    hasRetainedStore = () => true,
    hierarchical = () => true,
    guarded = () => false,
    maxPageSize,
  } = {},
) {
  return {
    now,
    hasRetainedStore,
    hierarchical,
    guarded,
    maxPageSize,
    attributeId,
    primaryKey: (logical) => store.resolveMapping(logical).idColumn,
    table(name) {
      try {
        const mapping = store.resolveMapping(name);
        return mapping.logicalName === name ? name : null;
      } catch {
        return null;
      }
    },
    tableMiss: (name) => metadataCacheMiss(store, name),
    column: (logical, attribute) =>
      attribute === attribute.toLowerCase() ? store.columnStatus(logical, attribute, metadata) : 'unknown',
    definition: (logical, attribute) => store.fieldDefinition(logical, attribute, metadata),
  };
}

/**
 * Refuse a FetchXML document as the Dataverse Web API does, before local planning. schema: { table(name) -> logical name
 * or null, tableMiss(name) -> error, column(logical, attribute) -> 'known' | 'unknown' | 'unverified',
 * definition(logical, attribute) }.
 */
export function assertNativeFetchXml(fetch, schema) {
  if (fetch.name !== 'fetch') throw conversion(`Invalid Element Name: ${fetch.name}. Expecting: fetch`, '0x8004111c');
  assertFetchAttributes(fetch);
  // A default namespace puts the fetch's elements in it, so it names no entity the platform reads (live cov-fetchxml
  // xml.namespace).
  if (fetch.attrs.xmlns) throw conversion('Entity Name was not specified in FetchXml String.', '0x80041102');
  const root = children(fetch, 'entity')[0];
  if (!root?.attrs.name) return;
  const aggregate = isNativeAggregate(fetch);
  const state = { schema, aggregate, root, nodes: new Map(), aliases: [], links: [], attributes: [], parameters: [] };
  const logical = table(state, root.attrs.name);
  state.nodes.set(root, logical);
  convertNode(state, root, logical);
  assertOrderAliases(state);
  // The query's own checks, in the order the platform makes them (live open5 both.*).
  assertRetained(state, fetch);
  // A preferred page size takes the place of the page asked for, and looks the linked orders up by table before anything
  // else, whatever their alias; the root's own table is none of them (live open44 link.*, open45, open46 nestedTwo.inner).
  const preferredPage = schema.maxPageSize != null;
  if (preferredPage) for (const name of orderedTables(state)) assertSingleLink(state, name);
  // The page number only counts with a count: alone even page="0" reads the first page (live open6 linkOrder.*.zero).
  else if (fetch.attrs.count != null) assertPageNumber(fetch);
  // A paged query checks its link orders before its cookie and conditions, any other one after them.
  if (fetch.attrs.page != null || fetch.attrs['paging-cookie']?.trim()) assertLinkOrders(state);
  assertPagingCookie(state, fetch, root, logical);
  if (state.deferred) throw state.deferred;
  assertLinkOrders(state);
  assertRestrictedLinks(state);
  assertUniqueNames(state, fetch);
  assertStatement(state, fetch, preferredPage);
  // SQL Server neither groups nor orders by an image (live open31 group.000, shape.009).
  assertNoImageOrder(state, schema);
  // It does not count one either, and the number of files fits no file column (live q17w mediaaggregate.1, .2).
  assertCountedColumns(state, schema);
}

// An aggregate orders by the aliases of its columns, those of the order's own entity or link: a link's alias is none of the
// root's (live cov-fetchxml agg.order-alias-unknown, cov5-fetchxml agg.link-groupby-choice-and-dategrouping.no-count-order-month).
function assertOrderAliases(state) {
  if (!state.aggregate) return;
  for (const node of state.nodes.keys()) {
    const own = new Set(children(node, 'attribute').map((attribute) => attribute.attrs.alias));
    for (const order of children(node, 'order')) {
      const { alias } = order.attrs;
      if (alias != null && !own.has(alias))
        throw conversion(`'${alias}' alias specified in order does not exist.`, '0x8004110a');
    }
  }
}

function assertNoImageOrder(state, schema) {
  for (const [node, table] of state.nodes)
    for (const order of children(node, 'order'))
      if (order.attrs.attribute && schema.definition(table, order.attrs.attribute)?.dataverseType === 'image')
        state.sortsImage = true;
  if (state.sortsImage) sqlError(306);
}

function assertCountedColumns(state, schema) {
  for (const { logical: owner, name, aggregate: method } of state.attributes) {
    if (method !== 'countcolumn') continue;
    const type = schema.definition(owner, name)?.dataverseType;
    if (type === 'image') sqlError(8117);
    if (type === 'file')
      throw conversion(
        'The property provided was of type System.Int32, when the expected was of type System.Guid',
        '0x80060888',
      );
  }
}

/**
 * The paging cookie: it must parse, and a query the platform resumes by cookie (no order inside a link-entity) must order
 * by the cookie's columns (live q17 p.fetch.9, .352, .487, .528, .604; link orders p.fetch.58, .200, .332 accept any).
 */
function assertPagingCookie(state, fetch, root, logical) {
  const text = fetch.attrs['paging-cookie']?.trim();
  if (!text) return;
  // Live r.1.18: with a link order even a truncated cookie is ignored.
  if (state.links.some(({ node }) => children(node, 'order').length)) return;
  let cookie;
  try {
    // The Web API's annotation wraps the cookie: the platform reads the wrapper, whose columns are none (live cov-fetchxml
    // cookie.wrapped-from-annotation, cookie.wrapped-single-decoded).
    cookie = parseXmlDocument(text, { root: 'cookie' });
  } catch {
    throw query('Malformed XML in the Paging Cookie', '0x80040201');
  }
  const key = state.schema.primaryKey?.(logical);
  const all = cookie.children.map((child) => child.name);
  const columns = all.filter((name) => name !== key);
  const orders = children(root, 'order')
    .filter((order) => order.attrs.entityname == null && order.attrs.attribute !== key)
    .map((order) => {
      const name = order.attrs.attribute;
      return cookieColumnName(name, state.schema.definition(logical, name));
    });
  // The count includes the key the cookie ends with (live open5 both.cookieName.*: one column, one order, no key).
  if (all.length !== orders.length + 1)
    throw query('Paging Cookie And Query Do Not Match. The counts are not equal.', '0x80041129');
  // The cookie ends with the table's key, which the platform looks up by name (live cov-fetchxml cookie.other-table).
  const last = all.at(-1);
  if (last !== key && state.schema.column(logical, last) !== 'known')
    throw query(
      `'${logical}' entity doesn't contain attribute with Name = '${last}' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).`,
      '0x80041103',
      { entity: logical, attribute: last, unannotated: true },
    );
  if (columns.some((name, index) => name !== orders[index]))
    throw query('Order by columns do not match those in paging cookie.', '0x80041129');
  assertCookieBounds(state, cookie, logical, key);
}
// A bound written last="" (not lastnull="1") of a column the platform converts is a null argument of its condition (live
// cov4b-fetchxml cookie.null-boundary-scalar.page2-alt-empty-row-a and -row-b; cov5-fetchxml
// cookie.empty-bound-other-types.money, .decimal, .double, .datetime). A text or label bound is an empty text.
function assertCookieBounds(state, cookie, logical, key) {
  for (const child of cookie.children) {
    if (child.name === key || child.attrs.lastnull === '1' || child.attrs.last !== '') continue;
    const reason = nullBoundReason(state.schema.definition(logical, child.name));
    if (reason)
      throw query(`Condition for attribute '${logical}.${child.name}': ${reason}`, '0x80040203', {
        platformName: 'InvalidArgument',
      });
  }
}
function nullBoundReason(definition) {
  if (fieldKind(definition) === 'datetime') return 'date-time values are expected to be passed as strings or DateTime.';
  const type = conditionClrType(definition);
  if (type === 'System.Double') return 'The value of type System.DBNull could not be parsed';
  return type ? `expected argument(s) of type '${type}' but received 'System.DBNull'.` : null;
}

function table(state, name) {
  const logical = state.schema.table(name);
  if (logical == null) {
    // Read while the document converts: no annotations.
    const miss = state.schema.tableMiss(name);
    if (miss instanceof DataError) miss.details = { ...miss.details, unannotated: true };
    throw miss;
  }
  return logical;
}

/** The conversion's refusal of a column the table does not have. */
export const assertNativeColumn = (schema, logical, attribute) => assertColumn({ schema }, logical, attribute);

// The platform tables its metadata cache names otherwise than by their logical name (live open32 links.015).
const cachedName = (logical) => PRINCIPAL_TABLES[logical] ?? (logical === 'organization' ? 'Organization' : logical);
function assertColumn(state, logical, attribute) {
  if (attribute == null || SYSTEM_COLUMNS.has(attribute)) return;
  if (state.schema.column(logical, attribute) === 'known') return;
  throw conversion(
    `'${cachedName(logical)}' entity doesn't contain attribute with Name = '${attribute}' and NameMapping = 'Logical' (look up attribute by name is case-sensitive).`,
    '0x80041103',
    { entity: logical, attribute },
  );
}

const ENTITY_NODES = new Set(['filter', 'order', 'link-entity', 'attribute', 'all-attributes', 'no-attrs']);
// An element names its column or table (live cov-fetchxml schema.attribute-no-name, schema.link-no-name).
function assertNamed(node) {
  if (node.attrs.name == null) throw conversion('Attribute: name not found in XNode: ', '0x8004111e');
}
function convertNode(state, node, logical) {
  const deferred = [];
  for (const child of node.children) {
    // The root entity holds only its own kinds of node (live cov-fetchxml schema.condition-outside-filter).
    if (node === state.root && !ENTITY_NODES.has(child.name))
      throw conversion(
        `Invalid Child Node, valid nodes are filter, order, link-entity, attribute, all-attributes, no-attrs. NodeName = ${child.name} NodeXml = ${nativeNodeXml(child)}`,
        '0x8004111c',
      );
    if (child.name === 'attribute') convertAttribute(state, child, logical);
    else if (child.name === 'link-entity') convertLink(state, child, node, logical, false);
    else if (child.name === 'order' || child.name === 'filter') deferred.push(child);
  }
  for (const child of deferred) if (child.name === 'order') convertOrder(state, child, node, logical);
  for (const child of deferred) if (child.name === 'filter') convertFilter(state, child, node, logical);
}

function convertAttribute(state, node, logical) {
  const { aggregate, groupby, alias, dategrouping, name } = node.attrs;
  if (aggregate != null && !AGGREGATES.has(aggregate))
    throw conversion(`The value '${aggregate}' is not a valid aggregate operation`, '0x8004111a');
  if (aggregate != null && !state.aggregate)
    throw conversion(
      'An aggregate operation was not initially specified and an aggregate operator was encountered.',
      '0x8004111a',
    );
  if (state.aggregate) assertAggregateAttribute(node);
  assertNamed(node);
  assertColumn(state, logical, name);
  const definition = state.schema.definition(logical, name);
  // A multi-select choice neither groups nor orders (live cov-fetchxml agg.groupby-multichoice, order.multichoice).
  if (state.aggregate && isTrue(groupby) && fieldKind(definition) === 'multichoice')
    throw conversion(
      `groupby cannot be specified for attribute type MultiSelectPickList. NodeXml: ${nativeNodeXml(node)}`,
      '0x80050224',
    );
  // Column security refuses a column the caller may not read first, whatever its type.
  if (state.aggregate && !state.schema.guarded(logical, name))
    assertAggregateType(node.attrs, definition, name === state.schema.primaryKey(logical));
  if (definition?.dataverseType === 'image' && /^(?:true|1)$/i.test(groupby ?? '')) state.sortsImage = true;
  if (alias != null) state.aliases.push(alias);
  state.attributes.push({ logical, name, aggregate, dategrouping });
}

// An attribute of an aggregate query is grouped or aggregated, has an alias and a known date grouping.
function assertAggregateAttribute(node) {
  const { aggregate, groupby, alias, dategrouping } = node.attrs;
  if (aggregate == null && !/^(?:true|1)$/i.test(groupby ?? ''))
    throw conversion(
      `An attribute can not be requested when an aggregate operation has been specified and its neither groupby nor aggregate.  NodeXml : ${nativeNodeXml(node)}`,
      '0x8004111e',
    );
  if (alias == null)
    throw conversion(
      `An alias must be specified for every attribute in an aggregate query. NodeXml: ${nativeNodeXml(node)}`,
      '0x8004110b',
    );
  if (dategrouping != null && !DATE_GROUPINGS.has(dategrouping)) throw invalidDateGrouping(dategrouping);
}

const invalidDateGrouping = (value) => conversion(`Invalid value '${value}' for dategrouping`, '0x80041135');

// SUM and AVG take numbers; MAX and MIN also dates (live 2026-12-17, every column type).
function assertAggregateType({ name, aggregate, dategrouping }, definition, key) {
  // A date group without a unit is an empty grouping, both on reads and on conversion (sl-dec21 date-null).
  if (
    aggregate == null &&
    dategrouping == null &&
    (definition ? fieldKind(definition) === 'datetime' : SYSTEM_DATES.has(name))
  )
    throw invalidDateGrouping('');
  const ordered = aggregate === 'min' || aggregate === 'max';
  if (!definition || (!ordered && aggregate !== 'sum' && aggregate !== 'avg')) return;
  const type = aggregateTypeName(definition, { key, ordered });
  if (type)
    throw conversion(
      `Aggregate ${ordered ? 'MAX or MIN' : 'AVG or SUM'} is not supported for attribute of type ${type}.`,
      '0x8004112f',
    );
}

function convertLink(state, node, parent, parentLogical, inFilter) {
  const type = node.attrs['link-type'] ?? 'inner';
  if (FILTER_LINK_TYPES.has(type)) {
    if (parent.name === 'link-entity')
      throw conversion(
        `Invalid Child Node, link-entity nodes with link-type 'any' or 'all' can not have a link-entity node as a parent. The parent must be a filter node. NodeName = link-entity NodeXml = ${nativeNodeXml(node)}`,
        '0x8004111c',
      );
  } else if (!LINK_TYPES.has(type))
    // NodeXml quotes what the link holds (live open11 fx.join.nothing.filter).
    throw conversion(
      `Invalid link-type specified, valid values are: 'natural', 'inner', 'in', 'matchfirstrowusingcrossapply','exists' and 'outer'. link-type = ${type} NodeXml = ${nativeInnerXml(node)}`,
      '0x80041117',
    );
  assertNamed(node);
  const logical = table(state, node.attrs.name);
  assertColumn(state, logical, node.attrs.from);
  assertColumn(state, parentLogical, node.attrs.to);
  state.nodes.set(node, logical);
  state.links.push({ node, type, inFilter });
  convertNode(state, node, logical);
}

function convertOrder(state, node, owner, logical) {
  if (node.attrs.alias != null && !state.aggregate)
    throw conversion(
      'An alias cannot be specified for an order clause for a non-aggregate Query. Use an attribute',
      '0x80041132',
    );
  if (node.attrs.attribute != null && state.aggregate)
    throw conversion(
      'An attribute cannot be specified for an order clause for an aggregate Query. Use an alias',
      '0x80041131',
    );
  const { entityname, attribute } = node.attrs;
  if (entityname && owner !== state.root)
    throw nameFault(
      'The entityname attribute is not a valid attribute for link-entity. Inside link-entity, order cannot reference other entities. Entityname cannot be used.',
    );
  // A query that is no aggregate orders by a column (live cov-fetchxml schema.order-empty).
  if (attribute == null && node.attrs.alias == null && !state.aggregate)
    throw conversion('An attribute is required for an order clause for a non-aggregate Query.', '0x80041133');
  const { descending } = node.attrs;
  if (descending != null && !/^(?:true|false|1|0)$/.test(descending))
    throw conversion(
      `Invalid descending value specified. Valid values are 'true', 'false', '1', or '0'. Descending Value = ${descending} NodeXml = `,
      '0x80041119',
    );
  if (entityname) namedLink(state, entityname, { order: true });
  else assertColumn(state, logical, attribute);
  if (
    attribute != null &&
    fieldKind(state.schema.definition(tableOfOrder(state, node, logical), attribute)) === 'multichoice'
  )
    throw query('GroupBy or OrderBy Query is not supported for MultiSelectPickList Attribute Type.', '0x80050224');
}
const tableOfOrder = (state, node, logical) =>
  node.attrs.entityname ? tableOfName(state, node.attrs.entityname, { order: true }) : logical;

const nameFault = (message) => conversion(message, '0x80041108');
const NAME_FAULTS = {
  missing: (name) => nameFault(`Link entity with name or alias ${name} is not found`),
  twice: (name) => nameFault(`There's more than one LinkEntity expressions with name=${name}`),
  ambiguous: (name) =>
    nameFault(
      `Ambiguous reference (entityname=${name}). At least one of link-entity nodes has the same entity name as the main entity`,
    ),
};
// The link an order or a condition of the root names, or null for the root itself (live open46).
function namedLink(state, name, options) {
  const { link, refused } = namedTable(name, {
    root: state.root,
    links: joinedLinks(state).map(({ node }) => node),
    ...options,
  });
  if (refused) throw NAME_FAULTS[refused](name);
  return link;
}
const tableOfName = (state, name, options) => state.nodes.get(namedLink(state, name, options) ?? state.root);

function convertFilter(state, node, owner, logical) {
  const type = node.attrs.type ?? 'and';
  if (type !== 'and' && type !== 'or')
    throw conversion(
      `Invalid filter type specified. Valid values are 'and', or 'or'. Filter Type Value = ${type} NodeXml = ${nativeNodeXml(node)}`,
      '0x80041122',
    );
  // A hint is union, on an or filter (live cov3-fetchxml hint.union-variants.*).
  const hint = node.attrs.hint;
  if (hint != null && (hint !== 'union' || type !== 'or'))
    throw conversion(
      `Invalid filter hint specified. Valid values are 'union' with filterType 'or'. Filter Hint Value = ${hint} NodeXml = ${nativeInnerXml(node)}`,
      '0x80041122',
    );
  for (const child of node.children) {
    if (child.name === 'filter') convertFilter(state, child, owner, logical);
    else if (child.name === 'link-entity') convertLink(state, child, node, logical, true);
    else if (child.name === 'condition') convertCondition(state, child, owner, logical);
    else
      throw conversion(
        `Invalid Child Node. There can only be condition and filter nodes. NodeName = ${child.name} NodeXml = ${nativeNodeXml(child)}`,
        '0x8004111c',
      );
  }
}

// A list operator reads only its <value> elements (live q17 condition.370: in with a value attribute is empty).
const conditionValues = (node) =>
  node.attrs.value == null || CHECKED_OPERATORS.has(node.attrs.operator)
    ? children(node, 'value').map((value) => value.text ?? '')
    : [node.attrs.value];
const NULL_OPERATORS = new Set(['null', 'not-null']);
// The table a condition reads: the one its entityname names, which only a condition of the root may name, else its own.
function conditionTable(state, node, owner, logical) {
  const { entityname } = node.attrs;
  if (entityname && owner !== state.root)
    throw nameFault(
      'The entityname attribute is not a valid attribute for link-entity, inside link entity, not allow define condition referenced other link entity',
    );
  return entityname ? tableOfName(state, entityname) : logical;
}
function convertCondition(state, node, owner, logical) {
  if (node.attrs.attribute == null) throw conversion('Attribute: attribute not found in XNode: ', '0x8004111e');
  if (node.attrs.operator == null) throw conversion('Attribute: operator not found in XNode: ', '0x8004111e');
  const target = conditionTable(state, node, owner, logical);
  assertColumn(state, target, node.attrs.attribute);
  const { operator, attribute, valueof } = node.attrs;
  const definition = state.schema.definition(target, attribute);
  // A value takes the place of a compared column (live cov-fetchxml schema.value-and-valueof).
  if (valueof != null && node.attrs.value == null) return convertColumnComparison(state, node, target, definition);
  // The schema's masks-select is no operator the platform reads, whatever the column and its values (live cov6-fetchxml
  // mask-operators.*.masks-select.*).
  if (operator === 'masks-select') throw conversion(`Unknown Condition Operator: ${operator}`, '0x80041120');
  // FetchXML has no not-on, which only a QueryExpression names (live cov-fetchxml op.not-on).
  if (operator === 'not-on') {
    deferQueryRefusal(state, () => {
      throw query(`Unknown Condition Operator: ${operator}`, '0x80041120');
    });
    return;
  }
  // An image column has no condition type (live q17 condition.37: eq, ne, gt and the other comparisons; null and not-null
  // work, condition.411).
  const declared = String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase();
  if (declared === 'image' && !NULL_OPERATORS.has(operator))
    throw conversion('Unknown attribute type: System.Byte[]', '0x80040203');
  if (SINGLE_VALUE_OPERATORS.has(operator) && node.attrs.value == null)
    throw conversion(
      `Attribute 'value' or 'valueof' must be specified for condition operator: ${platformOperatorName(operator)}`,
      '0x8004111e',
    );
  const values = conditionValues(node);
  // The shared checks decide their own annotations (dataverse-condition-checks.mjs).
  deferQueryRefusal(state, () =>
    assertPlatformCondition({
      operator,
      values,
      definition,
      attribute,
      table: target,
      attributeId: state.schema.attributeId?.(target, attribute),
      primaryKey: state.schema.primaryKey?.(target),
      now: state.schema.now?.(),
      empty: true,
    }),
  );
  if (HIERARCHY_OPERATORS.has(operator) && state.schema.hierarchical?.(target, attribute, values[0]) === false)
    state.deferred ??= notHierarchicalError(target);
  // A comparison converts its one literal to the column's type (live q17 condition.8: eq integer '1.5').
  if (SINGLE_VALUE_OPERATORS.has(operator) && !CHECKED_OPERATORS.has(operator) && !isCrmFunction(operator))
    assertLiteral({ value: values[0], definition, attribute, table: target, empty: true });
  recordParameters(state, node, definition, values);
}

function assertLiteral(literal) {
  try {
    assertConditionValue(literal);
  } catch (error) {
    throw conversionFault(error);
  }
}
const conversionFault = (error) => {
  error.details = { ...error.details, unannotated: true };
  return error;
};

// The statement's parameters follow the platform's own three. They are named by column and numbered by its uses, and a
// Double that is no number fits none (live 2026-12-17: INF, -INF and NaN, also in lists and ranges).
const FIRST_PARAMETER = 4;
function recordParameters(state, { attrs: { operator, attribute } }, definition, values) {
  for (const value of NULL_OPERATORS.has(operator) ? [] : values) {
    const use = state.parameters.filter((name) => name === attribute).length;
    if (isNonFiniteDouble(definition, value))
      state.deferred ??= floatParameterError(
        `${definition.schemaName ?? attribute}${use}`,
        FIRST_PARAMETER + state.parameters.length,
      );
    state.parameters.push(attribute);
  }
}

// An operand that does not convert is refused with the document; every other refusal comes when the query runs, after the
// conversion and the query checks (live q17 p.fetch.487: the cookie mismatch answers before a date-only last-x-hours;
// p.fetch.490: retained link-entity first; r.3.106: page="0" before a hierarchy operator on a text column).
function deferQueryRefusal(state, check) {
  try {
    check();
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    if (error.details.operand) throw conversionFault(error);
    error.details = { ...error.details, platformName: QUERY_FAULTS[error.details.innerCode] };
    state.deferred ??= error;
  }
}

const CRM_FUNCTION_OPERATORS = new Set(Object.values(CRM_FUNCTIONS).map((spec) => spec.operator));
const isCrmFunction = (operator) => CRM_FUNCTION_OPERATORS.has(operator);

// A compared column names a joined link by its alias alone, and the query's own table by its name (live open46 valueof.*).
function comparedTable(state, name) {
  const link = joinedLinks(state).find(({ node }) => node.attrs.alias === name)?.node;
  if (!link && name && name !== state.root.attrs.name)
    throw conversion(`${name} not found from linked entity!`, '0x80040216');
  return state.nodes.get(link ?? state.root);
}

// valueof compares two columns: only the ordering comparisons, and only of one CLR type (live q17 condition.769-773).
function convertColumnComparison(state, node, logical, definition) {
  const { operator, attribute, valueof } = node.attrs;
  const dot = valueof.indexOf('.');
  const other = dot < 0 ? logical : comparedTable(state, valueof.slice(0, dot));
  const column = dot < 0 ? valueof : valueof.slice(dot + 1);
  // A link's column the conversion cannot find is named with the link's table (live cov2-fetchxml valueof.alias-unknown-column).
  if (dot >= 0 && !SYSTEM_COLUMNS.has(column) && state.schema.column(other, column) !== 'known')
    throw conversion(`${column} not found from linkEntity ${other}!`, '0x80040216');
  assertColumn(state, other, column);
  if (!COLUMN_COMPARISON_OPERATORS.has(operator))
    throw query(
      `Specified condition operator "${platformOperatorName(operator)}" for comparing attributes "${attribute}" and "${valueof}" is not supported`,
      '0x80048415',
    );
  const left = CLR_TYPES[fieldKind(definition)],
    right = CLR_TYPES[fieldKind(state.schema.definition(other, column))];
  if (left && right && left !== right)
    throw conversion(`Attributes of types "${left}", "${right}" are not supported for comparison`, '0x80040203');
  if (fieldKind(definition) === 'multichoice') deferQueryRefusal(state, () => assertChoicesOperator(operator));
}

function assertRetained(state, fetch) {
  // Retained (long-term retention) data has no joins, refused before the page number (live q17 p.fetch.77, p.fetch.153).
  if (/^retained$/i.test(fetch.attrs.datasource ?? '')) {
    if (state.links.length) throw query('link-entity is not supported.', '0x80097526');
    // An organization without long-term data has no store to read (live q17 s.fetch.options.8, p.fetch.154, r.1.408).
    if (state.schema.hasRetainedStore?.() === false)
      throw query('Insights store database is not provisioned for this organization.', '0x80097528');
  }
}

function assertPageNumber(fetch) {
  const page = fetch.attrs.page;
  if (page != null && /^[+-]?\d+$/.test(page.trim()) && Number(page) <= 0)
    throw query(`A non valid page number was received: ${Number(page)}`, '0x80040203');
}

// The orders of the semi-joins are checked before the paging cookie (live open5 both.anyOrder.cookie, open6 linkOrder.*).
function assertLinkOrders(state) {
  for (const { node, type } of state.links)
    if (linkLabel(type) && children(node, 'order').length)
      throw query(`${linkLabel(type)} doesn't support order clause inside linkentity expression.`, '0x80041121');
}

// The links of a filter are none an order can name.
const joinedLinks = (state) => state.links.filter(({ inFilter }) => !inFilter);
function assertSingleLink(state, name) {
  if (joinedLinks(state).filter(({ node }) => node.attrs.name === name).length > 1)
    throw query(`There's more than one LinkEntity expressions with name=${name}`, '0x80041108');
}

function assertRestrictedLinks(state) {
  for (const { node, type } of state.links) {
    const label = linkLabel(type);
    if (!label) continue;
    const projected = projects(node);
    if (projected && RESTRICTED_LINKS[type])
      throw query(`${label} doesn't support attribute inside linkentity expression.`, '0x80041121');
    const inner = children(node, 'link-entity');
    // Live q17w linkup.80, .103 and .122.
    if (inner.some(readsOrOrders) || (projected && inner.length))
      throw query(`${label} doesn't allow attribute or order clause in child linkentity.`, '0x80041121');
  }
}
const CROSS_APPLY = 'matchfirstrowusingcrossapply';
const linkLabel = (type) => (type === CROSS_APPLY ? 'MatchFirstRowUsingCrossApply' : RESTRICTED_LINKS[type]);
const projects = (node) => node.children.some((child) => child.name === 'attribute' || child.name === 'all-attributes');
const readsOrOrders = (node) =>
  projects(node) || children(node, 'order').length > 0 || children(node, 'link-entity').some(readsOrOrders);
// The links the orders of the root name.
function orderedLinks(state, preferredPage = false) {
  return children(state.root, 'order').flatMap((order) => {
    const name = order.attrs.entityname;
    const node = name ? namedLink(state, name, { order: true, preferredPage }) : null;
    return node ? [{ ...state.links.find((link) => link.node === node), order }] : [];
  });
}
const orderedTables = (state) =>
  orderedLinks(state)
    .map(({ node }) => node.attrs.name)
    .filter((name) => name !== state.root.attrs.name);
const readsColumn = (node, column) =>
  children(node, 'all-attributes').length > 0 ||
  children(node, 'attribute').some((item) => item.attrs.name === column && item.attrs.alias == null);
// A distinct statement reads what it orders by. The platform adds the column of an order unless the root or an order before
// it reads one of that name, whatever its table (live open44 link.*.distinct, open45 *.distinct).
function misreadsOrder(state, preferredPage) {
  const { root } = state;
  const attributes = (node, column) => children(node, 'attribute').filter((item) => item.attrs.name === column);
  const all = (node) => children(node, 'all-attributes').length > 0;
  const ordered = new Map();
  return children(root, 'order').some(({ attrs: { entityname, attribute: column } }) => {
    const node = (entityname ? namedLink(state, entityname, { order: true, preferredPage }) : null) ?? root;
    const read = all(node) || attributes(node, column).length > 0;
    if (ordered.get(column) === node) return false;
    const taken = ordered.has(column) || all(root) || attributes(root, column).some((item) => item.attrs.alias == null);
    ordered.set(column, node);
    return !read && taken;
  });
}
const filters = (node) =>
  node.children.some((child) => child.name === 'condition' || child.name === 'link-entity' || filters(child));
const aliasesFile = (state, node) =>
  children(node, 'attribute').some(
    ({ attrs }) =>
      attrs.alias != null && state.schema.definition(state.nodes.get(node), attrs.name)?.dataverseType === 'file',
  );
/** What SQL Server refuses in the statement the platform writes. */
function assertStatement(state, fetch, preferredPage) {
  // The orders see of a cross-applied table the columns it reads, by their own name (live q17w linkup.41, .76, .108, .121,
  // open42 grid).
  if (
    orderedLinks(state).some(
      ({ node, type, order }) => type === CROSS_APPLY && !readsColumn(node, order.attrs.attribute),
    )
  )
    sqlError(207);
  // Nor does the statement find a cross-applied file column under an alias (recorded 2026-12-24, two runs).
  if (
    !isTrue(fetch.attrs.aggregate) &&
    state.links.some(({ node, type }) => type === CROSS_APPLY && aliasesFile(state, node))
  )
    sqlError(207);
  // `all` without a condition leaves an empty filter, and no order reaches into a link that only tests for rows (live q17w
  // linkup.81, open42 grid).
  if (state.links.some(({ node, type }) => type === 'all' && !children(node, 'filter').some(filters))) sqlError(156);
  if (orderedLinks(state).some(({ type }) => RESTRICTED_LINKS[type])) sqlError(4104);
  if (isTrue(fetch.attrs.distinct) && misreadsOrder(state, preferredPage)) sqlError(145);
}

function assertUniqueNames(state, fetch) {
  // A cross-apply link names its columns without the alias, so they clash with the root's own (live q17 r.1.112:
  // all-attributes and a cross-applied name).
  const root = children(fetch, 'entity')[0];
  const rootLogical = state.nodes.get(root);
  const rootNames = new Set(children(root, 'attribute').map((node) => node.attrs.alias ?? node.attrs.name));
  const allAttributes = children(root, 'all-attributes').length > 0;
  for (const { node, type, inFilter } of state.links) {
    if (type !== 'matchfirstrowusingcrossapply' || inFilter) continue;
    const attributes = children(node, 'attribute');
    // Every column of the link clashes as soon as the root has one of that name (live open32 down.001).
    if (!attributes.length && children(node, 'all-attributes').length) assertNoRootColumnClash(state, node, rootNames);
    for (const attribute of attributes) {
      const key = attribute.attrs.alias ?? attribute.attrs.name;
      // The link's column goes by its schema name (live q17w linkup.99).
      const shown = attribute.attrs.alias ?? state.schema.definition(state.nodes.get(node), key)?.schemaName ?? key;
      if (rootNames.has(key) || (allAttributes && state.schema.column(rootLogical, key) === 'known'))
        throw query(
          `${shown} is not a unique alias. It clashes with an autogenerated alias or user provided alias`,
          '0x80041130',
        );
      rootNames.add(key);
    }
  }
}

function assertNoRootColumnClash(state, node, rootNames) {
  for (const key of rootNames)
    if (state.schema.column(state.nodes.get(node), key) === 'known')
      throw query(
        `${key} is not a unique alias. It clashes with an autogenerated alias or user provided alias`,
        '0x80041130',
      );
}
