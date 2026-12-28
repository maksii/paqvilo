// QueryExpressionToFetchXml as the platform answers it: a QueryExpression, QueryByAttribute or FetchExpression (the JSON
// body of the Web API action) checked against the organization's tables and written as the platform's FetchXML text.
// Every rule cites the recorded native answers it follows (live open11 qe.*, open10 qe.*, 2026-12-17).
import { DataError } from './data-error.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { CONDITION_TABLE, JOIN_TABLE } from './dataverse-soap-query.mjs';
import { payloadFault } from './dataverse-payload-reader.mjs';
import { ConversionFault, convertScalar } from './dataverse-primitive-reader.mjs';
import { assertNativeColumn } from './fetchxml-native.mjs';

const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const failure = (message) => new DataError(message, 500, 'InvalidRequest', { innerCode: '0x0', httpStatus: 500 });
const nullReference = () => failure('Object reference not set to an instance of an object.');

// SDK operator name -> FetchXML operator. The SOAP table leaves out the internal operators the platform still writes.
const OPERATORS = new Map(CONDITION_TABLE.map(([name, op]) => [name, op]));
for (const [name, op] of [
  ['ChildOf', 'child-of'],
  ['Mask', 'mask'],
  ['NotMask', 'not-mask'],
  ['EqualRoleBusinessId', 'eq-rolebusinessid'],
])
  OPERATORS.set(name, op);
// No FetchXML operator: refused, with the reason only when no value is given, except for the two operators whose values
// are not looked at first (live open11 qe.operator.{MasksSelect,Contains,DoesNotContain,NotOn}.*).
const UNSUPPORTED = new Set(['MasksSelect', 'Contains', 'DoesNotContain', 'NotOn']);
const UNCHECKED_VALUES = new Set(['DoesNotContain', 'NotOn']);
// Operators that take no value, take Int32 values, or write their values as <value> elements (live open11 qe.operator.*).
const NO_VALUES = new Set(
  [
    'Null NotNull Yesterday Today Tomorrow Last7Days Next7Days LastWeek ThisWeek NextWeek LastMonth ThisMonth NextMonth',
    'LastYear ThisYear NextYear EqualUserId NotEqualUserId EqualBusinessId NotEqualBusinessId ChildOf EqualUserLanguage',
    'ThisFiscalYear ThisFiscalPeriod NextFiscalYear NextFiscalPeriod LastFiscalYear LastFiscalPeriod EqualUserTeams',
    'EqualUserOrUserTeams EqualUserOrUserHierarchy EqualUserOrUserHierarchyAndTeams EqualRoleBusinessId',
  ]
    .join(' ')
    .split(' '),
);
const INT_VALUES = /^(?:(?:Last|Next|OlderThan)X|In(?:OrBefore|OrAfter)?Fiscal)/;
const LIST_VALUES = new Set([
  'In',
  'NotIn',
  'Between',
  'NotBetween',
  'ContainValues',
  'DoesNotContainValues',
  'InFiscalPeriodAndYear',
  'InOrBeforeFiscalPeriodAndYear',
  'InOrAfterFiscalPeriodAndYear',
]);
const HIERARCHY = new Set(['Under', 'NotUnder', 'UnderOrEqual', 'Above', 'AboveOrEqual']);
const JOINS = new Map(JOIN_TABLE.map(([name, type]) => [name, type ?? name.toLowerCase()]));
const FILTER_JOINS = new Set(['Any', 'NotAny', 'All', 'NotAll']);
// The query hints FetchXML options take, by their case-insensitive names; any other one is dropped (live open11
// qe.head.hints, qe.head.hintsUnknown, fx.head, fx.hintUnknown).
const HINTS = [
  'OptimizeForUnknown',
  'ForceOrder',
  'DisableRowGoal',
  'EnableOptimizerHotfixes',
  'LoopJoin',
  'MergeJoin',
  'HashJoin',
  'NO_PERFORMANCE_SPOOL',
  'ENABLE_HIST_AMENDMENT_FOR_ASC_KEYS',
  'Recompile',
];
/** Query hints as the platform keeps them: the known names, comma separated. */
export const queryHints = (text) =>
  String(text ?? '')
    .split(',')
    .map((hint) => HINTS.find((name) => name.toLowerCase() === hint.trim().toLowerCase()))
    .filter(Boolean)
    .join(',');

// XmlWriter escaping: an attribute keeps ' and writes line breaks and tabs as references (live open11 qe.value.text, .line).
const ATTRIBUTE_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\r': '&#xD;',
  '\n': '&#xA;',
  '\t': '&#x9;',
};
const attributeText = (value) => String(value).replace(/[&<>"\r\n\t]/g, (c) => ATTRIBUTE_ESCAPES[c]);
const elementText = (value) => String(value).replace(/[&<>]/g, (c) => ATTRIBUTE_ESCAPES[c]);
const attrs = (pairs) =>
  pairs
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([name, value]) => ` ${name}="${attributeText(value)}"`)
    .join('');
const element = (name, pairs, inner = '') =>
  inner ? `<${name}${attrs(pairs)}>${inner}</${name}>` : `<${name}${attrs(pairs)} />`;

// An object with no property but annotations is no value (live open11 qe.columns.empty, qe.condition.empty, qe.order.empty).
const present = (value) =>
  value != null && typeof value === 'object' && Object.keys(value).some((name) => !name.includes('@'));
const typeName = (value) =>
  String(value?.['@odata.type'] ?? 'QueryExpression')
    .replace(/^#/, '')
    .replace(/^Microsoft\.Dynamics\.CRM\./, '');

// ---- condition values: the CLR type an Object names converts its text (live open11 qe.value.*)

const SDK_TYPES = new Set(['OptionSetValue', 'EntityReference', 'Money', 'OptionSetValueCollection']);
const SYSTEM_TYPES = new Set(
  'String,Boolean,Byte,SByte,Int16,Int32,Int64,UInt16,UInt32,UInt64,Single,Double,Decimal,DateTime,Guid,Char'.split(
    ',',
  ),
);
const INTEGER_RANGES = {
  Byte: [0n, 255n],
  SByte: [-128n, 127n],
  Int16: [-32768n, 32767n],
  UInt16: [0n, 65535n],
  Int32: [-(2n ** 31n), 2n ** 31n - 1n],
  UInt32: [0n, 2n ** 32n - 1n],
  Int64: [-(2n ** 63n), 2n ** 63n - 1n],
  UInt64: [0n, 2n ** 64n - 1n],
};
const FORMAT = 'Input string was not in a correct format.';
const pad = (n, size = 2) => String(n).padStart(size, '0');

function integerText(text, type) {
  if (!/^\s*[+-]?\d+\s*$/.test(text)) throw failure(FORMAT);
  const value = BigInt(text.trim().replace(/^\+/, ''));
  const [low, high] = INTEGER_RANGES[type];
  if (value < low || value > high)
    throw failure(`Value was either too large or too small for ${/^[AEIOU]/.test(type) ? 'an' : 'a'} ${type}.`);
  return String(value);
}
// The text without its trailing zeros.
function withoutTrailingZeros(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === '0') end--;
  return text.slice(0, end);
}
// A decimal keeps its significant digits: trailing fraction zeros go (live open11 qe.value.decimal). The text is
// trimmed first (trim and \s remove the same characters).
function decimalText(text) {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (!match || (!match[2] && !match[3])) throw failure(FORMAT);
  const whole = match[2].replace(/^0+(?=\d)/, '') || '0';
  const fraction = withoutTrailingZeros(match[3] ?? '');
  const digits = fraction ? `${whole}.${fraction}` : whole;
  return match[1] === '-' && /[1-9]/.test(digits) ? `-${digits}` : digits;
}
function doubleText(text) {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text.trim())) throw failure(FORMAT);
  return String(Number(text)).replace('e+', 'E+').replace('e-', 'E-');
}
// The 32 digits of a GUID written plain or with its four dashes, or null.
function guidDigits(plain) {
  if (/^[\da-f]{32}$/i.test(plain)) return plain;
  if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(plain)) return plain.replaceAll('-', '');
  return null;
}
function guidText(text) {
  const plain = text
    .trim()
    .replace(/^\{(.*)\}$/, '$1')
    .replace(/^\((.*)\)$/, '$1');
  const digits = guidDigits(plain);
  if (!digits) throw failure('Guid should contain 32 digits with 4 dashes (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).');
  const d = digits.toLowerCase();
  return `{${d.slice(0, 8)}-${d.slice(8, 12)}-${d.slice(12, 16)}-${d.slice(16, 20)}-${d.slice(20)}}`;
}
// A date is written in UTC with seven fraction digits; a time without a zone is taken as UTC, the service's own zone
// (live open11 qe.value.date, .dateLocal, .dateOnly, .dateMs, .dateOffset).
const DATE_PART = /^(\d{4})-(\d{2})-(\d{2})/;
const TIME_PART = /^[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,7}))?)?/i;
const ZONE_PART = /^\s*(Z|[+-]\d{2}:?\d{2})?$/i;
// The parts of a date text (year, month, day, hour, minute, second, fraction, zone), read date, time and zone in turn
// from the trimmed text, or null. Each optional part is taken as far as it goes: a shorter one leaves a digit or colon
// that no later part can start with.
function dateParts(text) {
  const trimmed = text.trim();
  const date = DATE_PART.exec(trimmed);
  if (!date) return null;
  const afterDate = trimmed.slice(date[0].length);
  const time = TIME_PART.exec(afterDate) ?? [''];
  const zone = ZONE_PART.exec(afterDate.slice(time[0].length));
  if (!zone) return null;
  return [date[0], date[1], date[2], date[3], time[1], time[2], time[3], time[4], zone[1]];
}
function dateText(text) {
  const match = dateParts(text);
  const bad = () => failure('String was not recognized as a valid DateTime.');
  if (!match) throw bad();
  const [, year, month, day, hour = '0', minute = '0', second = '0', fraction = '', zone] = match;
  let ms = Date.UTC(+year, +month - 1, +day, +hour, +minute, +second);
  const check = new Date(ms);
  if (check.getUTCDate() !== +day || check.getUTCMonth() !== +month - 1 || +hour > 23 || +minute > 59 || +second > 59)
    throw bad();
  if (zone && zone.toUpperCase() !== 'Z') {
    const sign = zone.startsWith('-') ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    ms -= sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) * 60000;
  }
  const d = new Date(ms);
  return (
    `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:` +
    `${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${fraction.padEnd(7, '0')}+00:00`
  );
}

/**
 * The text of one condition value ({ Type, Value }), or null when it has none. Type is a CLR type name: a missing one is
 * a null reference, an unknown one is refused, and the text converts as Convert.ChangeType does.
 */
export function valueText(value) {
  const type = value.Type;
  if (type == null) throw nullReference();
  const [, space, name] = /^(System|Microsoft\.Xrm\.Sdk)\.(\w+)$/.exec(type) ?? [];
  if (!(space === 'System' ? SYSTEM_TYPES : SDK_TYPES).has(name))
    throw invalid(`'${type}' is not a valid type.`, '0x80060888');
  if (value.Value == null) return null;
  // A FetchExpression's own conversion hands numbers and booleans over as they are.
  const text = rawValueText(value.Value);
  if (space !== 'System') throw failure(`Invalid cast from 'System.String' to '${type}'.`);
  return systemValueText(text, name);
}
function rawValueText(value) {
  if (typeof value !== 'boolean') return String(value);
  return value ? 'True' : 'False';
}
// The text of a System type's value, converted as Convert.ChangeType does.
function systemValueText(text, name) {
  if (INTEGER_RANGES[name]) return integerText(text, name);
  switch (name) {
    case 'Boolean': {
      const word = text.trim().toLowerCase();
      if (word !== 'true' && word !== 'false') throw failure('String was not recognized as a valid Boolean.');
      return word === 'true' ? '1' : '0';
    }
    case 'Decimal':
      return decimalText(text);
    case 'Double':
    case 'Single':
      return doubleText(text);
    case 'Guid':
      return guidText(text);
    case 'DateTime':
      return dateText(text);
    case 'Char':
      if (text.length !== 1) throw failure('String must be exactly one character long.');
      return text;
    default:
      return text;
  }
}

// ---- the declared types of the body

const AGGREGATES = { Count: 'count', CountColumn: 'countcolumn', Sum: 'sum', Avg: 'avg', Min: 'min', Max: 'max' };
const GROUPINGS = { FiscalPeriod: 'fiscal-period', FiscalYear: 'fiscal-year' };
const nameOf = (...names) => new Set(names.flat());
const BOOLEAN = 'Boolean';
const INT = 'Int32';
const TEXT = 'String';
const OBJECTS = { items: {}, named: 'Object' };
const TEXTS = { texts: true };
const SHAPES = {
  columnSet: {},
  expression: {
    AttributeName: TEXT,
    Alias: TEXT,
    AggregateType: nameOf('None', Object.keys(AGGREGATES)),
    HasGroupBy: BOOLEAN,
    DateTimeGrouping: nameOf('None', 'Day', 'Week', 'Month', 'Quarter', 'Year', Object.keys(GROUPINGS)),
  },
  condition: {
    EntityName: TEXT,
    AttributeName: TEXT,
    Operator: nameOf([...OPERATORS.keys()], [...UNSUPPORTED]),
    Values: OBJECTS,
  },
  order: { AttributeName: TEXT, EntityName: TEXT, Alias: TEXT, OrderType: nameOf('Ascending', 'Descending') },
  page: { PageNumber: INT, Count: INT, PagingCookie: TEXT, ReturnTotalRecordCount: BOOLEAN },
  filter: {},
  link: {},
  FetchExpression: { Query: TEXT },
  QueryByAttribute: {},
  QueryExpression: {},
};
Object.assign(SHAPES.columnSet, {
  AllColumns: BOOLEAN,
  Columns: TEXTS,
  AttributeExpressions: { items: SHAPES.expression, named: 'XrmAttributeExpression' },
});
Object.assign(SHAPES.filter, {
  FilterOperator: nameOf('And', 'Or'),
  Conditions: { items: SHAPES.condition, named: 'ConditionExpression' },
  Filters: { items: SHAPES.filter, named: 'FilterExpression' },
  AnyAllFilterLinkEntity: { item: SHAPES.link },
});
Object.assign(SHAPES.link, {
  JoinOperator: nameOf([...JOINS.keys()], [...FILTER_JOINS]),
  LinkFromEntityName: TEXT,
  LinkFromAttributeName: TEXT,
  LinkToEntityName: TEXT,
  LinkToAttributeName: TEXT,
  EntityAlias: TEXT,
  ForceSeek: TEXT,
  Columns: { item: SHAPES.columnSet },
  LinkCriteria: { item: SHAPES.filter },
  LinkEntities: { items: SHAPES.link, named: 'LinkEntity' },
  Orders: { items: SHAPES.order, named: 'OrderExpression' },
});
const QUERY = {
  EntityName: TEXT,
  ColumnSet: { item: SHAPES.columnSet },
  Orders: { items: SHAPES.order, named: 'OrderExpression' },
  PageInfo: { item: SHAPES.page },
  TopCount: INT,
};
Object.assign(SHAPES.QueryByAttribute, { ...QUERY, Attributes: TEXTS, Values: OBJECTS });
Object.assign(SHAPES.QueryExpression, {
  ...QUERY,
  Criteria: { item: SHAPES.filter },
  LinkEntities: { items: SHAPES.link, named: 'LinkEntity' },
  SubQueryExpression: { item: SHAPES.QueryExpression },
  Distinct: BOOLEAN,
  NoLock: BOOLEAN,
  QueryHints: TEXT,
  DataSource: TEXT,
  ForceSeek: TEXT,
});

const reader = (detail, reason, prefix = 'Microsoft.OData.ODataException: ') =>
  payloadFault(prefix + detail, { position: 'query', reason });
function jsonNode(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'StartArray';
  return typeof value === 'object' && !isExactNumeric(value) ? 'StartObject' : 'PrimitiveValue';
}
function assertScalar(value, type) {
  const node = jsonNode(value);
  if (node !== 'PrimitiveValue')
    throw reader(
      `An unexpected '${node}' node was found when reading from the JSON reader. A 'PrimitiveValue' node was expected.`,
      `value-${node}`,
    );
  const kind = { string: 'string', boolean: 'boolean' }[typeof value];
  try {
    convertScalar(kind ? { type: kind, value } : { type: 'number', text: String(value) }, type);
  } catch (error) {
    if (error instanceof ConversionFault) throw reader(error.message, error.reason, '');
    throw error;
  }
}
function assertTexts(value, node) {
  if (node !== 'StartArray')
    throw reader(
      `An unexpected '${node}' node was found when reading from the JSON reader. A 'StartArray' node was expected.`,
      'list-node',
    );
  for (const item of value) if (item !== null) assertScalar(item, TEXT);
}
function assertStructure(name, value, type) {
  const node = jsonNode(value);
  if (type.texts) return assertTexts(value, node);
  if (type.items && node === 'StartObject') {
    const expected = `Collection(Microsoft.Dynamics.CRM.${type.named})[Nullable=True]`;
    throw reader(
      `A null value was found for the property named '${name}', which has the expected type '${expected}'. The expected type '${expected}' cannot be null but it can have null values.`,
      'null-collection',
    );
  }
  if (node === 'PrimitiveValue')
    throw reader(
      `A 'PrimitiveValue' node with non-null value was found when trying to read the value of the property '${name}'; however, a 'StartArray' node, a 'StartObject' node, or a 'PrimitiveValue' node with null value was expected.`,
      'structure-node',
    );
  if (!type.items && node === 'StartArray')
    throw reader(
      `A node of type '${node}' was read from the JSON reader when trying to read the contents of the property '${name}'; however, a 'StartObject' node or 'PrimitiveValue' node with null value was expected.`,
      'structure-node',
    );
  for (const item of structuresOf(value, type)) assertTypes(item, type.items ?? type.item);
}
// The objects a value holds: an item that is no object is left out (live 2026-12-17).
const structuresOf = (value, type) => (type.items ? value : [value]).filter((item) => jsonNode(item) === 'StartObject');
// The body is read by its declared types before any name in it is looked up (live 2026-12-17).
function assertTypes(query, shape) {
  for (const [name, value] of Object.entries(query)) {
    const type = Object.hasOwn(shape, name) ? shape[name] : null;
    if (!type || value == null) continue;
    if (type instanceof Set) {
      if (typeof value !== 'string')
        throw reader(`Cannot read the value '${dotNetText(value)}' as a quoted JSON string value.`, 'enum-text');
    } else if (typeof type === 'string') assertScalar(value, type);
    else assertStructure(name, value, type);
  }
}
const dotNetText = (value) => {
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  return jsonNode(value) === 'PrimitiveValue' ? String(value) : '';
};
function assertNames(query, shape) {
  for (const [name, value] of Object.entries(query)) {
    const type = Object.hasOwn(shape, name) ? shape[name] : null;
    if (!type || value == null || typeof type === 'string') continue;
    if (!(type instanceof Set))
      for (const item of structuresOf(value, type)) assertNames(item, type.items ?? type.item ?? {});
    else if (!type.has(value)) throw failure(`Requested value '${value}' was not found.`);
  }
}

// ---- rendering

/**
 * The FetchXML of a QueryExpression body (the action's Query, raw JSON). env: { schema (fetchxml-native.mjs
 * nativeFetchSchema), allColumns(logical) -> sorted names, fetchQuery(xml) -> QueryExpression JSON of a FetchExpression }.
 */
export function queryExpressionFetchXml(query, env) {
  const kind = typeName(query);
  const shape = Object.hasOwn(SHAPES, kind) ? SHAPES[kind] : SHAPES.QueryExpression;
  if (present(query)) {
    assertTypes(query, shape);
    assertNames(query, shape);
  }
  if (kind === 'FetchExpression') return renderQuery(env.fetchQuery(query.Query), env);
  // The values convert while the request is read, before the query is looked at (live open11 qe.value.long).
  const body = kind === 'QueryByAttribute' ? byAttribute(query) : query;
  convertValues(body);
  return renderQuery(body, env);
}

// QueryByAttribute: one Equal condition per attribute (live open11 qe.by.*). A null value is left out of the list.
function byAttribute(query) {
  const attributes = query.Attributes ?? [];
  const values = (query.Values ?? []).filter((value) => value != null);
  if (!attributes.length) throw invalid('QueryByAttribute must specify a non-empty attribute array.', '0x80041110');
  if (values.length !== attributes.length)
    throw invalid(
      'QueryByAttribute must specify a non-empty value array with the same number of elements as in the attributes array.',
      '0x8004110f',
    );
  const { Attributes, Values, ...rest } = query; // NOSONAR: the pairs become the criteria
  return {
    ...rest,
    Criteria: {
      FilterOperator: 'And',
      Conditions: attributes.map((AttributeName, index) => ({
        AttributeName,
        Operator: 'Equal',
        Values: [values[index]],
      })),
    },
  };
}

// Each condition's values become texts (condition.texts): a null item or one that is no object is left out.
function convertValues(query) {
  const filter = (criteria) => {
    if (!present(criteria)) return;
    for (const condition of criteria.Conditions ?? [])
      if (present(condition))
        condition.texts = (condition.Values ?? [])
          .filter((value) => value != null && typeof value === 'object')
          .map((value) => ({ type: value.Type, text: valueText(value) }));
    for (const child of criteria.Filters ?? []) filter(child);
    if (present(criteria.AnyAllFilterLinkEntity)) link(criteria.AnyAllFilterLinkEntity);
  };
  const link = (item) => {
    filter(item.LinkCriteria);
    for (const child of item.LinkEntities ?? []) if (present(child)) link(child);
  };
  filter(query.Criteria);
  for (const item of query.LinkEntities ?? []) if (present(item)) link(item);
  if (present(query.SubQueryExpression)) convertValues(query.SubQueryExpression);
}

const aggregated = (expression) =>
  (expression.AggregateType != null && expression.AggregateType !== 'None') || expression.HasGroupBy === true;
// Whether any column set of the query (its links included) aggregates (live open11 qe.columns.expression, qe.link.expressions).
function aggregates(query) {
  const sets = (set) => (present(set) ? (set.AttributeExpressions ?? []).filter(present).some(aggregated) : false);
  const link = (item) => present(item) && (sets(item.Columns) || (item.LinkEntities ?? []).some(link));
  return sets(query.ColumnSet) || (query.LinkEntities ?? []).some(link);
}

function renderQuery(query, env) {
  const { schema } = env;
  if (query.EntityName == null) throw invalid('entityName');
  if (query.EntityName === '') throw invalid('Expected non-empty string.');
  const logical = schema.table(query.EntityName);
  if (logical == null) throw schema.tableMiss(query.EntityName);
  const page = present(query.PageInfo) ? query.PageInfo : {};
  const count = page.Count ?? 0;
  const top = query.TopCount;
  if (top != null) checkTop(top, page, count);
  const state = { env, root: query.EntityName, aggregate: aggregates(query), hierarchical: false, aliases: new Map() };
  collectAliases(query.LinkEntities, state);
  const body =
    columns(query, 'ColumnSet', logical, state, true) +
    filterXml(query.Criteria, logical, state) +
    ordersXml(query.Orders, logical, state) +
    (query.LinkEntities ?? [])
      .filter(present)
      .map((item) => linkXml(item, logical, state))
      .join('') +
    (present(query.SubQueryExpression) ? renderQuery(query.SubQueryExpression, env) : '');
  const head = fetchHead(query, state, page, count);
  const entity = element(
    'entity',
    [
      ['name', query.EntityName],
      ['forceseek', query.ForceSeek || null],
    ],
    body,
  );
  return `<fetch${attrs(head)}>${entity}</fetch>`;
}

function checkTop(top, page, count) {
  if (top < 0 || top > 5000) throw invalid('Expected value between 0 and 5000 inclusive.');
  // Any paging value besides the defaults conflicts with a top count (live open11 qe.head.top*).
  if ((page.PageNumber ?? 0) !== 0 || count !== 0 || page.PagingCookie != null || page.ReturnTotalRecordCount === true)
    throw invalid(`The Top.Count = ${top} can't be specified with pagingInfo`);
}

// The attributes of the fetch element, once the body is written.
function fetchHead(query, state, page, count) {
  // Only a known data source is kept; a hierarchy condition makes the query recursive (live open11 qe.head.source*,
  // qe.operator.Under.*).
  const source = /^(?:retained|bin)$/i.test(query.DataSource ?? '') ? query.DataSource : null;
  const options = [queryHints(query.QueryHints), state.hierarchical ? 'MaxRecursion' : ''].filter(Boolean).join(',');
  const paged = count !== 0;
  return [
    ['distinct', String(query.Distinct === true)],
    ['datasource', source],
    ['useraworderby', 'false'],
    ['no-lock', String(query.NoLock === true)],
    ['top', query.TopCount],
    ['options', options || null],
    ['mapping', 'logical'],
    // A page is written with a count, whatever its number (live open11 qe.head.count, .number, .negative, .cookieEmpty).
    ['page', paged ? (page.PageNumber ?? 0) : null],
    ['count', paged ? count : null],
    ['paging-cookie', paged ? page.PagingCookie : null],
    ['returntotalrecordcount', page.ReturnTotalRecordCount === true ? 'true' : null],
    ['aggregate', state.aggregate ? 'true' : null],
  ];
}

function collectAliases(links, state) {
  for (const item of links ?? []) {
    if (!present(item)) continue;
    const logical = state.env.schema.table(item.LinkToEntityName ?? '');
    if (item.EntityAlias) state.aliases.set(item.EntityAlias, logical);
    if (item.LinkToEntityName && !state.aliases.has(item.LinkToEntityName))
      state.aliases.set(item.LinkToEntityName, logical);
    collectAliases(item.LinkEntities, state);
  }
}

// An entity name other than the root's names a link by alias or name (live open11 qe.condition.entity*, qe.order.entity).
function entityOf(name, logical, state) {
  if (name == null || name === '' || name === state.root) return { name: null, logical };
  if (!state.aliases.has(name)) throw invalid(`Link entity with name or alias ${name} is not found`, '0x80041108');
  return { name, logical: state.aliases.get(name) ?? logical };
}

const column = (state, logical, attribute) => assertNativeColumn(state.env.schema, logical, attribute);

// Columns: aggregate expressions alone in an aggregate query, aggregates before groupings (live open11 qe.columns.grouped);
// otherwise the columns once each, every column for AllColumns, and the primary key at the root when a column set names
// none (absent: the default column set; null or empty: none) (live open11 qe.columns.*, open10 qe.bare).
function columns(owner, key, logical, state, root) {
  const set = owner[key];
  const expressions = present(set) ? (set.AttributeExpressions ?? []).filter(present) : [];
  const expression = (item) => {
    column(state, logical, item.AttributeName);
    const grouping = item.HasGroupBy === true && item.DateTimeGrouping && item.DateTimeGrouping !== 'None';
    return element('attribute', [
      ['name', item.AttributeName],
      ['alias', item.Alias],
      ['aggregate', aggregated(item) && item.HasGroupBy !== true ? AGGREGATES[item.AggregateType] : null],
      ['groupby', item.HasGroupBy === true ? 'true' : null],
      ['dategrouping', grouping ? (GROUPINGS[item.DateTimeGrouping] ?? item.DateTimeGrouping.toLowerCase()) : null],
      ['usertimezone', grouping ? 'false' : null],
    ]);
  };
  if (state.aggregate) {
    const sorted = [
      ...expressions.filter((item) => item.HasGroupBy !== true),
      ...expressions.filter((item) => item.HasGroupBy === true),
    ];
    return sorted.map(expression).join('');
  }
  let names;
  if (root && !Object.hasOwn(owner, key)) names = [state.env.schema.primaryKey(logical)];
  else if (!present(set)) names = [];
  else if (set.AllColumns === true) names = state.env.allColumns(logical);
  else {
    names = [...new Set((set.Columns ?? []).filter((name) => name != null))];
    for (const name of names) column(state, logical, name);
    if (root && !names.length) names = [state.env.schema.primaryKey(logical)];
  }
  return names.map((name) => element('attribute', [['name', name]])).join('') + expressions.map(expression).join('');
}

function filterXml(filter, logical, state) {
  if (!present(filter)) return '';
  let any = '';
  if (present(filter.AnyAllFilterLinkEntity)) {
    const join = filter.AnyAllFilterLinkEntity.JoinOperator ?? 'Inner';
    if (!FILTER_JOINS.has(join))
      throw invalid(
        `Invalid Join Type For AnyAllFilterLinkEntity should be Any/NotAny/All/NotAll was ${join}`,
        '0x80040216',
      );
    any = linkXml(filter.AnyAllFilterLinkEntity, logical, state);
  }
  // The link of an any/all filter comes before its conditions (live open11 qe.join.Any.filter).
  const inner =
    any +
    (filter.Conditions ?? [])
      .filter(present)
      .map((condition) => conditionXml(condition, logical, state))
      .join('') +
    (filter.Filters ?? []).map((child) => filterXml(child, logical, state)).join('');
  if (!inner) return '';
  return element(
    'filter',
    [
      ['type', filter.FilterOperator === 'Or' ? 'or' : 'and'],
      ['hint', filter.FilterHint || null],
      ['isquickfindfields', filter.IsQuickFindFilter === true ? 'true' : null],
    ],
    inner,
  );
}

function conditionXml(condition, owner, state) {
  if (condition.AttributeName == null) throw invalid('attributeName');
  const { name: entity, logical } = entityOf(condition.EntityName, owner, state);
  column(state, logical, condition.AttributeName);
  const operator = condition.Operator ?? 'Equal';
  const texts = condition.texts ?? [];
  if (UNSUPPORTED.has(operator)) throw unsupportedOperator(operator, texts);
  const head = [
    ['attribute', condition.AttributeName],
    ['operator', OPERATORS.get(operator)],
    ['entityname', entity],
  ];
  // A column comparison names exactly one other column (live open11 qe.condition.compare*).
  if (condition.CompareColumns === true) {
    if (!texts.length) throw invalid('ValueAttributes');
    if (texts.length > 1) throw invalid(`Invalid number of values "${texts.length}" supplied for the condition`);
    return element('condition', [...head, ['valueof', texts[0].text]]);
  }
  if (NO_VALUES.has(operator) && texts.length)
    throw invalid(`Condition operator '${operator}' requires that no values are set. Values.Length: ${texts.length}`);
  if (INT_VALUES.test(operator)) checkIntValues(texts, logical, condition.AttributeName);
  if (HIERARCHY.has(operator)) state.hierarchical = true;
  const values = texts.map(({ text }) => text).filter((text) => text != null);
  if (LIST_VALUES.has(operator))
    return element('condition', head, values.map((text) => `<value>${elementText(text)}</value>`).join(''));
  // Any other operator keeps its first value (live open11 qe.operator.*.two).
  return element('condition', [...head, ['value', values[0]]]);
}

function unsupportedOperator(operator, texts) {
  const reason = texts.length && UNCHECKED_VALUES.has(operator) ? '' : '. FetchXml does not support it';
  return invalid(`Unknown Condition Operator: ${operator}${reason}`, '0x80041120');
}

function checkIntValues(texts, logical, attribute) {
  const other = texts.find(({ type }) => type !== 'System.Int32');
  if (other)
    throw invalid(
      `Condition for attribute '${logical}.${attribute}': expected argument(s) of type 'System.Int32' but received '${other.type}'.`,
    );
}

function ordersXml(orders, owner, state) {
  return (orders ?? [])
    .filter(present)
    .map((order) => {
      if (order.AttributeName == null) throw invalid('attributeName');
      const { name: entity, logical } = entityOf(order.EntityName, owner, state);
      column(state, logical, order.AttributeName);
      return element('order', [
        ['attribute', order.AttributeName],
        ['entityname', entity],
        ['descending', String(order.OrderType === 'Descending')],
      ]);
    })
    .join('');
}

// A link names its table, the parent's column (to) and its own (from); one left out is the primary key of its side, both
// left out ask for a many-to-many relationship (live open11 qe.link.*, fx.link.noFrom, fx.link.noTo, fx.link.neither).
function linkXml(link, parent, state) {
  const { schema } = state.env;
  const logical = schema.table(link.LinkToEntityName ?? '');
  if (logical == null) throw schema.tableMiss(link.LinkToEntityName);
  let from = link.LinkToAttributeName,
    to = link.LinkFromAttributeName;
  if (from == null && to == null)
    throw invalid(
      `No system many-to-many relationship exists between ${parent} and ${logical}.  If attempting to link through a custom many-to-many relationship ensure that you provide the from and to attributes.`,
      '0x80041102',
    );
  from ??= schema.primaryKey(logical);
  to ??= schema.primaryKey(parent);
  column(state, logical, from);
  column(state, parent, to);
  const inner =
    columns(link, 'Columns', logical, state, false) +
    filterXml(link.LinkCriteria, logical, state) +
    ordersXml(link.Orders, logical, state) +
    (link.LinkEntities ?? [])
      .filter(present)
      .map((child) => linkXml(child, logical, state))
      .join('');
  return element(
    'link-entity',
    [
      ['name', link.LinkToEntityName],
      ['to', to],
      ['from', from],
      ['forceseek', link.ForceSeek || null],
      ['link-type', JOINS.get(link.JoinOperator ?? 'Inner')],
      ['alias', link.EntityAlias || null],
    ],
    inner,
  );
}
