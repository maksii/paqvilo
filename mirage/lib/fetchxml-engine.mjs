import { cloneStateData } from './state-clone.mjs';
// Projected column values are mostly scalars: only structured values need a detached copy.
const copyValue = (value) => (value !== null && typeof value === 'object' ? cloneStateData(value) : value);
// Local FetchXML evaluation with Dataverse semantics. The store supplies
// permission-filtered rows and metadata; this module never bypasses them.
import { DataError } from './data-error.mjs';
import {
  isExactNumeric,
  sumNumeric,
  averageNumeric,
  decimalParts,
  fixedScaleNumeric,
  lexicalNumeric,
  parseNumericLiteral,
} from './exact-numeric.mjs';
import {
  fieldKind,
  formattedValue,
  compareSortKeys,
  dateTimeRangeError,
  dateTimeBehavior,
  isDateOnlyField,
  dateGroupValue,
  equalityKey,
  foldText,
  guidKey,
  isoUtc,
  lookupColumnValue,
  makeSortKey,
  own,
  parseDateValue,
  primaryNameColumn,
  scalar,
  sqlGuidSortKey,
  imageOfPart,
  withoutValue,
} from './dataverse-values.mjs';
import {
  FETCH_OPERATORS,
  FETCHXML_TYPED_NULL_INEQUALITY_KINDS,
  UNSUPPORTED_FETCH_OPERATORS,
  HIERARCHY_OPERATORS,
  compileColumnComparison,
  compileOperator,
} from './dataverse-conditions.mjs';
import {
  filtersWithJoinedHierarchy,
  hierarchyInTestError,
  joinedHierarchyCondition,
  joinNarrowsFilter,
} from './hierarchy-query.mjs';
import { fiscalCalendar } from './fiscal-calendar.mjs';
import { clusteredRows, emptyAggregate, extremeAggregate, numericAggregate } from './dataverse-aggregates.mjs';
import { roundTripDouble } from './dataverse-json-reader.mjs';

const FETCH_LIMITS = Object.freeze({
  links: 15,
  linksAndFilters: 27,
  conditionsAndLinks: 500,
  pageSize: 5000,
  top: 5000,
  totalRecordCount: 5000,
  aggregateRecords: 50000,
  simplePagingRecords: 50000,
  // Local bound on intermediate joined rows (not a Dataverse limit).
  joinRows: 250000,
  xmlDepth: 64,
  linkDepth: 32,
});
export const FETCH_LINK_TYPES = new Set([
  'inner',
  'outer',
  'any',
  'not any',
  'all',
  'not all',
  'exists',
  'in',
  'matchfirstrowusingcrossapply',
]);
const FILTER_LINK_TYPES = new Set(['any', 'not any', 'all', 'not all']);
// The file column a `_name` column belongs to.
const fileOfName = (name, definition) => {
  const file = name.endsWith('_name') && name.slice(0, -'_name'.length);
  return file && definition(file)?.dataverseType === 'file' ? file : null;
};
// The column a part of an image is named beside: the image's id column, none for the id itself.
const imageHolder = (image) => (image.part === 'id' ? null : `${image.image}id`);
export const SEMI_JOIN_TYPES = new Set(['any', 'not any', 'all', 'not all', 'exists', 'in']);
const testsForRows = (type) => SEMI_JOIN_TYPES.has(type) || type === 'matchfirstrowusingcrossapply';
export const FETCH_AGGREGATES = new Set(['count', 'countcolumn', 'sum', 'avg', 'min', 'max']);
export const FETCH_DATE_GROUPINGS = new Set([
  'day',
  'week',
  'month',
  'quarter',
  'year',
  'fiscal-period',
  'fiscal-year',
]);
/** Columns every Dataverse table has (audit, version and state stamps) that Solution metadata doesn't always list. The Dataverse caller never rejects them as unknown. */
export const DATAVERSE_SYSTEM_COLUMNS = new Set([
  'createdon',
  'modifiedon',
  'versionnumber',
  'statecode',
  'statuscode',
  'importsequencenumber',
  'overriddencreatedon',
  'timezoneruleversionnumber',
  'utcconversiontimezonecode',
]);
export const FETCH_SCHEMA = Object.freeze({
  fetch: {
    children: ['entity'],
    attributes: [
      'version',
      'count',
      'page',
      'paging-cookie',
      'utc-offset',
      'aggregate',
      'aggregatelimit',
      'distinct',
      'mapping',
      'min-active-row-version',
      'output-format',
      'returntotalrecordcount',
      'no-lock',
      'top',
      'latematerialize',
      'useraworderby',
      'options',
      'datasource',
    ],
  },
  entity: {
    children: ['attribute', 'all-attributes', 'filter', 'link-entity', 'order'],
    attributes: ['name', 'enableprefiltering', 'prefilterparametername'],
  },
  'link-entity': {
    children: ['attribute', 'all-attributes', 'filter', 'link-entity', 'order'],
    attributes: [
      'name',
      'from',
      'to',
      'alias',
      'link-type',
      'visible',
      'intersect',
      'enableprefiltering',
      'prefilterparametername',
    ],
  },
  filter: {
    children: ['condition', 'filter', 'link-entity'],
    attributes: [
      'type',
      'hint',
      'isquickfindfields',
      'overridequickfindrecordlimitenabled',
      'overridequickfindrecordlimitdisabled',
    ],
  },
  condition: {
    children: ['value'],
    attributes: ['attribute', 'operator', 'value', 'valueof', 'entityname', 'uiname', 'uitype', 'uihidden'],
  },
  value: { children: [], attributes: ['uiname', 'uitype'] },
  attribute: {
    children: [],
    attributes: ['name', 'alias', 'aggregate', 'groupby', 'dategrouping', 'distinct', 'usertimezone', 'rowaggregate'],
  },
  order: { children: [], attributes: ['attribute', 'alias', 'descending', 'entityname'] },
  'all-attributes': { children: [], attributes: [] },
});
/** Accepted and ignored: execution hints and UI metadata that do not change results. */
export const FETCH_NO_OP_ATTRIBUTES = Object.freeze({
  fetch: [
    'version',
    'mapping',
    'output-format',
    'no-lock',
    'latematerialize',
    'options',
    'min-active-row-version',
    'utc-offset',
  ],
  entity: ['enableprefiltering', 'prefilterparametername'],
  'link-entity': ['visible', 'intersect', 'enableprefiltering', 'prefilterparametername'],
  // hint="union" is a SQL performance hint (fetchxml/optimize-performance#union-hint): rows
  // are the same with or without it. planFetch reports its documented restrictions.
  filter: ['hint', 'isquickfindfields', 'overridequickfindrecordlimitenabled', 'overridequickfindrecordlimitdisabled'],
  condition: ['uiname', 'uitype', 'uihidden'],
  value: ['uiname', 'uitype'],
});
/**
 * Declared FetchXML attributes the evaluator rejects, with the reason, by element. The
 * schema accepts them (Dataverse does) but local execution can't honour them; the
 * static inventory reads this same table, so its support matrix matches execution.
 */
export const FETCH_UNSUPPORTED_ATTRIBUTES = Object.freeze({
  attribute: Object.freeze({
    rowaggregate:
      'FetchXML rowaggregate requires hierarchical relationship metadata, which the local store does not model.',
  }),
});

const fail = (message, status = 400, code = 'InvalidFetchXml', details) => {
  throw new DataError(message, status, code, details);
};
// The local bound on joined rows is no Dataverse limit: the text says so and names what passed it and how to raise it. An
// alias comes from the query and reaches HTML in an inline Liquid error, so only a plain name is repeated.
function joinLimitMessage({ link, table, joinRows, linkRows, limit }, { named = true, counted = true } = {}) {
  const alias = /^[\w.-]{1,128}$/.test(link) ? `"${link}" ` : '';
  const passed = named ? `the link ${alias}to ${table}` : 'a link named in the diagnostics';
  const counts = counted ? ` with ${linkRows} of ${joinRows} joined rows` : '';
  return (
    `The FetchXML joins produce more than ${limit} intermediate rows. This is a local safety limit, not a Dataverse limit; ` +
    `${passed} passed it${counts}. Narrow the query with conditions or fewer links, or raise the platform setting ` +
    'FetchJoinRowLimit.'
  );
}
const children = (node, name) => node.children.filter((child) => child.name === name);
const bool = (value) => /^(?:true|1)$/i.test(String(value ?? '').trim());
// Over the Web API a fetch aggregates only for the text true (live cov-fetchxml bool.aggregate-one, bool.aggregate-upper).
export const isNativeAggregate = (fetch) => fetch.attrs.aggregate === 'true';
const unsignedInteger = (raw) => {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
};

const integerAttribute = (fetch, name, { min = 1, max } = {}) => {
  const raw = fetch.attrs[name];
  if (raw == null) return null;
  const value = unsignedInteger(raw);
  if (value === null) fail(`The '${name}' attribute value '${raw}' is not a valid integer.`, 400, 'InvalidFetchXml');
  if (value < min) fail(`The '${name}' attribute must be at least ${min}.`, 400, 'InvalidFetchXml');
  if (max != null && value > max) fail(`The '${name}' attribute can't exceed ${max}.`, 400, 'InvalidFetchXml');
  return value;
};

function missingAggregateAlias(attrs, dataverseWebApi) {
  if (!dataverseWebApi)
    fail(`An alias is required for the aggregate query attribute ${attrs.name}.`, 400, 'InvalidFetchXml');
  const attributes = Object.entries(attrs)
    .map(([key, value]) => `${key}="${xmlEscapeAttribute(value)}"`)
    .join(' ');
  fail(
    `An alias must be specified for every attribute in an aggregate query. NodeXml: <attribute ${attributes} />`,
    400,
    'InvalidFetchXml',
    { innerCode: '0x8004110b' },
  );
}

function fetchCount(fetch, top, { dataverseWebApi, zeroCountUsesDefault }) {
  if (!dataverseWebApi) return integerAttribute(fetch, 'count', { min: zeroCountUsesDefault ? 0 : 1 });
  // Direct Dataverse HTTP reads parse count as a signed Int32. Non-positive values use the default page size.
  const raw = fetch.attrs.count;
  if (raw == null) return null;
  const value = Number(raw);
  if (!/^[+-]?\d+$/.test(raw.trim()) || value < -2147483648 || value > 2147483647)
    fail(
      `Parameter with name ${raw} is not a valid SQL parameter as it does not begin with '@'`,
      400,
      'InvalidFetchXml',
      {
        innerCode: '0x80040203',
      },
    );
  if (top != null)
    fail("The top attribute can't be specified with paging attribute count", 400, 'InvalidFetchXml', {
      innerCode: '0x80040203',
    });
  return value > 0 ? value : null;
}

const XML_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
// The XML Char production: tab, line feed, carriage return, and U+0020 to U+10FFFF without surrogates.
const isXmlChar = (code) =>
  code === 0x9 ||
  code === 0xa ||
  code === 0xd ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff);
const characterReference = (entity) => {
  const code = Number.parseInt(entity.slice(2, -1).replace(/^x/i, ''), /^&#x/i.test(entity) ? 16 : 10);
  if (!Number.isSafeInteger(code) || !isXmlChar(code))
    fail('Malformed FetchXML character reference', 400, 'InvalidRequest');
  return String.fromCodePoint(code);
};
// Only the predefined entities and character references are defined: any other '&' is not well-formed XML.
const entityReference = (entity) => {
  if (entity === '&') fail('Undefined XML entity reference', 400, 'InvalidRequest');
  return XML_ENTITIES[entity.toLowerCase()] ?? characterReference(entity);
};
const XML_REFERENCES = /&(?:amp|lt|gt|quot|apos);|&#(?:x[\da-f]+|\d+);|&/gi;
export const xmlDecode = (value) => String(value).replace(XML_REFERENCES, entityReference);

const XML_NAME = /[\p{L}_][\p{L}\p{N}\p{M}._-]*/uy;
const xmlNameAt = (source, at) => {
  XML_NAME.lastIndex = at;
  return XML_NAME.exec(source)?.[0] ?? null;
};

/**
 * Refuse a query that is not well-formed XML with the text of the platform's XmlReader, which ends in the line and the
 * position of the character at `at`, both counted from 1. A Liquid page shows the text (live 2026-12-22: `<` in a value,
 * a quote that ends a value early, `&` before a name without `;`); the Web APIs answer their own, which
 * `details.malformedXml` selects. The remaining texts are those of the .NET XmlReader.
 */
function failMalformedXml(message, source, at) {
  const lines = source.slice(0, at).split(/\r\n|\r|\n/);
  fail(`${message} Line ${lines.length}, position ${lines.at(-1).length + 1}.`, 400, 'InvalidRequest', {
    malformedXml: true,
  });
}
const badNameStart = (source, at) => {
  const code = source.codePointAt(at).toString(16).toUpperCase().padStart(2, '0');
  failMalformedXml(`Name cannot begin with the '${source[at]}' character, hexadecimal value 0x${code}.`, source, at);
};
// The '&' at `at` starts none of the references XML defines.
function failReference(source, at) {
  if (source[at + 1] === '#') entityReference('&');
  const name = xmlNameAt(source, at + 1);
  if (!name) failMalformedXml('An error occurred while parsing EntityName.', source, at + 1);
  const end = at + 1 + name.length;
  if (source[end] === ';') failMalformedXml(`Reference to undeclared entity '${name}'.`, source, at + 1);
  if (end >= source.length) entityReference('&');
  failMalformedXml(`'${source[end]}' is an unexpected token. The expected token is ';'.`, source, end);
}
// xmlDecode of the part of a document that starts at `start`.
const decodeAt = (text, source, start) =>
  text.replace(XML_REFERENCES, (entity, index) =>
    entity === '&' ? failReference(source, start + index) : entityReference(entity),
  );
function decodeAttributeValue(raw, source, start) {
  const markup = raw.indexOf('<');
  if (markup < 0) return decodeAt(raw, source, start);
  // The reader stops at the first fault, which can be a reference before the '<'.
  decodeAt(raw.slice(0, markup), source, start);
  return failMalformedXml("'<', hexadecimal value 0x3C, is an invalid attribute character.", source, start + markup);
}
export const xmlEscapeAttribute = (value) =>
  String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Only white space separates two attributes: a quote inside a value ends it, and what follows starts no attribute.
function assertAttributeStart(source, at, separated) {
  if (/[/>]/.test(source[at])) return;
  const name = xmlNameAt(source, at);
  if (name === null && source[at] !== ':') badNameStart(source, at);
  if (!separated) failMalformedXml(`'${name ?? ':'}' is an unexpected token. Expecting white space.`, source, at);
}
// The attributes of an element, whose text starts at `start` of the document.
function parseXmlAttributes(attributeText, elementName, source, start) {
  const attrs = Object.create(null);
  const attribute = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  let at = 0;
  while (at < attributeText.length) {
    const before = at;
    while (at < attributeText.length && /\s/.test(attributeText[at])) at++;
    if (at === attributeText.length) break;
    assertAttributeStart(source, start + at, at > before);
    attribute.lastIndex = at;
    const parsed = attribute.exec(attributeText);
    if (!parsed) fail(`Malformed attributes on ${elementName}`, 400, 'InvalidRequest');
    // An attribute named twice is not well-formed XML.
    if (Object.hasOwn(attrs, parsed[1])) fail(`Duplicate attribute on ${elementName}`, 400, 'InvalidRequest');
    at = attribute.lastIndex;
    const raw = parsed[2] ?? parsed[3];
    attrs[parsed[1]] = decodeAttributeValue(raw, source, start + at - 1 - raw.length);
  }
  return attrs;
}

/**
 * The whitespace written between an element's children: `before` each child and `after` the last one (an element's
 * NodeXml quotes it, live cov8-fetchxml indented-document.refusal.*). Keep the offsets of the fetch opening tag and entity
 * content so paging and OData options can be inserted without rewriting the document. The node itself is unchanged.
 */
export const xmlSpacing = new WeakMap();
const spacingOf = (node) => {
  if (!xmlSpacing.has(node)) xmlSpacing.set(node, { pending: '', after: '' });
  return xmlSpacing.get(node);
};

const CDATA_START = '<![CDATA[';
const CDATA_END = ']]>';
// A closing tag ends the element it names, which keeps the spacing after its last child.
function closeXmlElement(token, stack, start) {
  const name = token.slice(2, -1).trim();
  if (stack.length === 1 || stack.at(-1).name !== name) fail('Malformed FetchXML closing tag', 400, 'InvalidRequest');
  const closed = stack.pop();
  if (name === 'entity') spacingOf(closed).contentEnd = start;
  if (closed.children.length) spacingOf(closed).after = spacingOf(closed).pending;
}
function appendXmlToken(token, stack, maxDepth, source, start) {
  if (token.startsWith('</')) {
    closeXmlElement(token, stack, start);
    return;
  }
  // A CDATA section is text taken as written.
  if (token.startsWith(CDATA_START)) {
    if (stack.length === 1) fail('Unexpected text outside FetchXML', 400, 'InvalidRequest');
    stack.at(-1).text = (stack.at(-1).text ?? '') + token.slice(CDATA_START.length, -CDATA_END.length);
    return;
  }
  if (!token.startsWith('<')) {
    if (stack.length === 1 && token.trim()) fail('Unexpected text outside FetchXML', 400, 'InvalidRequest');
    const text = decodeAt(token, source, start);
    stack.at(-1).text = (stack.at(-1).text ?? '') + text;
    spacingOf(stack.at(-1)).pending += text;
    return;
  }
  const match = /^<([\w:-]+)/.exec(token);
  if (!match) fail('Malformed FetchXML element', 400, 'InvalidRequest');
  const content = token.slice(match[0].length, -1).trimEnd();
  const selfClosing = content.endsWith('/');
  const attributeText = selfClosing ? content.slice(0, -1) : content;
  const attrs = parseXmlAttributes(attributeText, match[1], source, start + match[0].length);
  const node = { name: match[1], attrs, children: [], text: '' };
  const parent = spacingOf(stack.at(-1));
  spacingOf(node).before = parent.pending;
  if (node.name === 'fetch') spacingOf(node).start = start;
  if (node.name === 'entity' || node.name === 'fetch') spacingOf(node).contentStart = start + token.length;
  parent.pending = '';
  stack.at(-1).children.push(node);
  if (selfClosing) return;
  if (stack.length >= maxDepth) fail(`FetchXML nesting exceeds ${maxDepth} levels`, 400, 'UnsupportedQuery');
  stack.push(node);
}

/**
 * The column a paging cookie names for an order: a lookup's, a choice's or a yes/no column's label column, else the column
 * itself (live cov4-fetchxml cookie.boolean-order.page1: a yes/no order is named <column>name with its label).
 */
export function cookieColumnName(name, definition) {
  if (name === 'owninguser') return name;
  return ['lookup', 'choice', 'boolean'].includes(fieldKind(definition)) ? `${name}name` : name;
}

/** Small non-resolving XML parser: external entities and doctypes are rejected. */
export function parseFetchXml(source) {
  return parseXmlDocument(source, { root: 'fetch' });
}

/** Small non-resolving XML parser. Declarations and external entities are rejected. */
export function parseXmlDocument(source, { root, maxDepth = FETCH_LIMITS.xmlDepth } = {}) {
  if (/<!DOCTYPE|<!ENTITY/i.test(source))
    fail('FetchXML declarations and external entities are not supported', 400, 'InvalidRequest');
  const document = { name: '#document', attrs: {}, children: [] };
  const stack = [document],
    text = String(source);
  let start = 0;
  for (const token of xmlTokens(text)) {
    if (!token.startsWith('<!--') && !token.startsWith('<?')) appendXmlToken(token, stack, maxDepth, text, start);
    start += token.length;
  }
  if (stack.length !== 1 || document.children.length !== 1 || (root && document.children[0].name !== root))
    fail(
      root === 'fetch'
        ? 'FetchXML must contain one complete fetch element'
        : `XML must contain one complete ${root ?? 'root'} element`,
      400,
      'InvalidRequest',
    );
  return document.children[0];
}

// Never restart matching inside an unterminated tag/comment. Each input character
// is scanned once, including quoted '>' values and malformed adversarial XML.
function scanXmlTag(source, start) {
  let at = start,
    quote = null;
  for (at++; at < source.length; at++) {
    const char = source[at];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '>') {
      at++;
      break;
    } else if (char === '<') failXmlTag(source, start, 'Malformed FetchXML element', at);
  }
  if (source[at - 1] !== '>' || quote) failXmlTag(source, start, 'Unterminated FetchXML element');
  return at;
}
// A quote inside a value moves the end of the tag, so the fault of an attribute before `end` comes first when there is one.
function failXmlTag(source, start, message, end = source.length) {
  const name = /^<([\w:-]+)/.exec(source.slice(start, start + 256));
  if (name) {
    const attributes = start + name[0].length;
    try {
      parseXmlAttributes(source.slice(attributes, end), name[1], source, attributes);
    } catch (error) {
      if (error.details?.malformedXml) throw error;
    }
  }
  fail(message, 400, 'InvalidRequest');
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function* xmlTokens(source) {
  let at = 0;
  while (at < source.length) {
    const start = at;
    if (source[at] !== '<') {
      const next = source.indexOf('<', at);
      at = next < 0 ? source.length : next;
    } else if (source.startsWith(CDATA_START, at)) {
      const end = source.indexOf(CDATA_END, at + CDATA_START.length);
      if (end < 0) fail('Unterminated FetchXML CDATA section', 400, 'InvalidRequest');
      at = end + CDATA_END.length;
    } else if (source.startsWith('<!--', at) || source.startsWith('<?', at)) {
      const comment = source.startsWith('<!--', at);
      const end = source.indexOf(comment ? '-->' : '?>', at + (comment ? 4 : 2));
      if (end < 0) fail('Unterminated FetchXML comment or instruction', 400, 'InvalidRequest');
      at = end + (comment ? 3 : 2);
    } else at = scanXmlTag(source, at);
    yield source.slice(start, at);
  }
}

function selectedRestrictedDescendant(part) {
  return part.children.some(
    (child) => ['attribute', 'all-attributes', 'order'].includes(child.name) || selectedRestrictedDescendant(child),
  );
}

function validateRestrictedLink(node, type, label) {
  if (children(node, 'order').length)
    fail(`${label} doesn't support order clause inside linkentity expression.`, 400, 'InvalidFetchXml', {
      innerCode: '0x80041121',
    });
  const projected = node.children.some((child) => ['attribute', 'all-attributes'].includes(child.name));
  if (type !== 'matchfirstrowusingcrossapply' && projected)
    fail(`${label} doesn't support attribute inside linkentity expression.`, 400, 'InvalidFetchXml', {
      innerCode: '0x80041121',
    });
  const descendants = children(node, 'link-entity');
  if (
    descendants.some(selectedRestrictedDescendant) ||
    (type === 'matchfirstrowusingcrossapply' && projected && descendants.length)
  )
    fail(`${label} doesn't allow attribute or order clause in child linkentity.`, 400, 'InvalidFetchXml', {
      innerCode: '0x80041121',
    });
}

/** The joins and the filter links of a whole query; a link inside a filter is a filter link, the links below it are joins. */
function countLinks(node, counts) {
  for (const child of node.children) {
    if (!FETCH_SCHEMA[child.name]) continue;
    if (child.name === 'link-entity') counts[node.name === 'filter' ? 'filterLinks' : 'ordinaryLinks']++;
    countLinks(child, counts);
  }
  return counts;
}

/**
 * The limit of links that Dataverse meets first, and the joins it has counted then: first the joins outside every filter,
 * nested ones included, then the links in filters and the joins inside them in the order of the query (recorded
 * 2026-12-23, two runs; joins inside a filter link measured twice in one session).
 */
function metLinkLimit(fetch, limits) {
  const inFilters = [];
  let joins = 0,
    filterLinks = 0;
  const visit = (node, filtered) => {
    for (const child of node.children) {
      if (!FETCH_SCHEMA[child.name]) continue;
      const link = child.name === 'link-entity';
      const inFilter = filtered || (link && node.name === 'filter');
      if (link && inFilter) inFilters.push(node.name === 'filter');
      else if (link) joins++;
      visit(child, inFilter);
    }
  };
  visit(fetch, false);
  for (const isFilterLink of inFilters) {
    if (joins > limits.links || joins + filterLinks > limits.linksAndFilters) break;
    if (isFilterLink) filterLinks++;
    else joins++;
  }
  return { passesJoins: joins > limits.links, countedJoins: joins };
}

/** Refuses a query over a limit of links. */
function refuseLinkBudget({ fetch, limits, linkBudgetError }) {
  const counts = countLinks(fetch, { ordinaryLinks: 0, filterLinks: 0 });
  const { passesJoins: joins, countedJoins } = metLinkLimit(fetch, limits);
  const details = {
    innerCode: '0x8004430d',
    ...counts,
    countedJoins,
    totalLinks: counts.ordinaryLinks + counts.filterLinks,
    limit: joins ? limits.links : limits.linksAndFilters,
    setting: joins ? 'QueryLinkEntityLimit' : 'FetchLinkAndFilterLimit',
  };
  const message =
    linkBudgetError === 'reported-counts'
      ? reportedLinkBudget(details)
      : 'Number of link entities in query exceeded maximum limit.';
  fail(message, 400, 'UnsupportedQuery', details);
}

/** Refuses a query of the portal whose joins and filter links are over a limit, whatever else the query holds. */
export function assertLinkBudget(fetch, { limits: overrides = {}, linkBudgetError = 'documented' } = {}) {
  const limits = { ...FETCH_LIMITS, ...overrides };
  const { ordinaryLinks, filterLinks } = countLinks(fetch, { ordinaryLinks: 0, filterLinks: 0 });
  if (ordinaryLinks > limits.links || ordinaryLinks + filterLinks > limits.linksAndFilters)
    refuseLinkBudget({ fetch, limits, linkBudgetError });
}

function validateLinkNode(node, parent, linkDepth, state) {
  if (!node.attrs.name) fail('The FetchXML link-entity element requires a name.', 400, 'InvalidFetchXml');
  const type = node.attrs['link-type'] ?? 'inner';
  if (!FETCH_LINK_TYPES.has(type)) fail(`Unsupported FetchXML link-type ${type}`, 400, 'UnsupportedQuery');
  if (parent?.name === 'filter' && !FILTER_LINK_TYPES.has(type))
    fail(
      `A link-entity inside a filter must use link-type any, not any, all or not all (found ${type}).`,
      400,
      'InvalidFetchXml',
    );
  if (['exists', 'in', 'matchfirstrowusingcrossapply'].includes(type)) {
    const label = { exists: 'Exists', in: 'In', matchfirstrowusingcrossapply: 'MatchFirstRowUsingCrossApply' }[type];
    validateRestrictedLink(node, type, label);
  }
  state.links.push(node);
  if (parent?.name !== 'filter') state.ordinaryLinks++;
  const nextLinkDepth = linkDepth + 1;
  if (state.ordinaryLinks > state.limits.links || state.links.length > state.limits.linksAndFilters)
    refuseLinkBudget(state);
  if (nextLinkDepth > state.limits.linkDepth)
    fail(`FetchXML link nesting exceeds ${state.limits.linkDepth} levels`, 400, 'UnsupportedQuery');
  return nextLinkDepth;
}

function reportFilterHint(node, state) {
  const hint = node.attrs.hint;
  if (hint == null) return;
  const level = state.filterLevels.get(node);
  const report = (code, message) =>
    state.diagnostics.push({ code, element: 'filter', attribute: 'hint', value: hint, message });
  if (hint !== 'union') {
    report(
      'FETCHXML_FILTER_HINT_UNKNOWN',
      `FetchXML filter hint '${hint}' is not documented; only union is, and it doesn't change the rows.`,
    );
    return;
  }
  state.unionHints++;
  if ((node.attrs.type ?? 'and') !== 'or')
    report(
      'FETCHXML_UNION_HINT_RESTRICTION',
      'The union hint needs a filter of type or (fetchxml/optimize-performance#union-hint).',
    );
  if (state.unionHints === 2)
    report(
      'FETCHXML_UNION_HINT_RESTRICTION',
      'A query can contain only one union hint (fetchxml/optimize-performance#union-hint).',
    );
  if (level > 3)
    report(
      'FETCHXML_UNION_HINT_IGNORED',
      `A union hint ${level} filter levels deep is ignored (more than three levels).`,
    );
}

// The business-unit operators: a portal query evaluates them against the site's application user (observed
// portalFetchIdentityOperators "application-user", dataverse-conditions.mjs), so their local-support refusal is made when
// the condition is compiled, after the Web API column checks (hosted F1 DATA-02b: owningbusinessunit outside the Web API
// fields answered 403 90040101 for eq-businessid). The team and user-hierarchy operators stay refused here.
const PORTAL_APPLICATION_USER_OPERATORS = new Set(['eq-businessid', 'ne-businessid']);
function validateConditionNode(node, state) {
  state.conditions++;
  if (!node.attrs.attribute) fail('FetchXML condition requires attribute', 400, 'InvalidFetchXml');
  const operator = node.attrs.operator;
  if (operator == null)
    fail(`The required attribute 'operator' is missing on condition ${node.attrs.attribute}.`, 400, 'InvalidFetchXml');
  const identityOperator =
    UNSUPPORTED_FETCH_OPERATORS.has(operator) &&
    (state.dataverseIdentity || HIERARCHY_OPERATORS.has(operator) || PORTAL_APPLICATION_USER_OPERATORS.has(operator));
  if (UNSUPPORTED_FETCH_OPERATORS.has(operator) && !identityOperator)
    fail(
      `FetchXML operator ${operator} is not supported locally: ${UNSUPPORTED_FETCH_OPERATORS.get(operator)}.`,
      400,
      'UnsupportedQuery',
    );
  if (!identityOperator && !FETCH_OPERATORS.has(operator === 'neq' ? 'ne' : operator) && operator !== 'neq') {
    if (state.dataverseIdentity)
      fail(`Unknown Condition Operator: ${operator}`, 400, 'UnsupportedQuery', { innerCode: '0x80041120' });
    fail(`Unsupported FetchXML operator ${operator}`, 400, 'UnsupportedQuery');
  }
}

// A direct Dataverse read counts a row's children through the caller's hierarchy lookup (live cov-fetchxml
// hier.rowaggregate-countchildren); other callers keep the refusal above.
const countsChildren = (node) => node.name === 'attribute' && node.attrs.rowaggregate === 'CountChildren';
// `trees` belongs to the running query: the lookup reads the table once for all of its rows.
function childCount(identity, table, attribute, id, trees) {
  if (id == null) return null;
  const ids = identity?.dataverse?.hierarchy?.(table, attribute, guidKey(scalar(id)) ?? id, 'under', trees);
  return ids == null ? null : [...ids].length;
}

// The portal's own query for the criterion of a form action holds <no-attrs /> (recorded 2026-12-24, two runs).
const admitsNoAttributes = (node, child, state) =>
  state.noAttributes && node.name === 'entity' && child.name === 'no-attrs';

function validateNodeSchema(node, schema, state) {
  for (const [key, reason] of Object.entries(FETCH_UNSUPPORTED_ATTRIBUTES[node.name] ?? {}))
    if (node.attrs[key] != null && !(state.dataverseWebApi && countsChildren(node)))
      fail(reason, 400, 'UnsupportedQuery');
  for (const key of Object.keys(node.attrs)) {
    if (
      schema.attributes.includes(key) ||
      /^xmlns(?::|$)/.test(key) ||
      (key === 'anyallalias' && state.qualifiedFilters.has(node))
    )
      continue;
    if (state.strict) fail(`The '${key}' attribute is not declared on FetchXML ${node.name}.`, 400, 'InvalidFetchXml');
    state.diagnostics.push({
      code: 'FETCHXML_ATTRIBUTE_IGNORED',
      element: node.name,
      attribute: key,
      message: `The portal FetchXML model ignores the undeclared '${key}' attribute on ${node.name}.`,
    });
  }
  // A direct Dataverse HTTP read ignores an element the FetchXML schema doesn't define (live: <no-attrs /> answers 200).
  for (const child of node.children)
    if (!schema.children.includes(child.name) && !state.dataverseWebApi && !admitsNoAttributes(node, child, state))
      fail(`Unsupported FetchXML ${child.name} inside ${node.name}`, 400, 'UnsupportedQuery');
}

/* NOSONAR */ function validateFetchNode(node, parent, linkDepth, state) {
  let nextLinkDepth = linkDepth;
  switch (node.name) {
    case 'entity':
      if (!node.attrs.name) fail('The FetchXML entity element requires a name.', 400, 'InvalidFetchXml');
      break;
    case 'link-entity':
      nextLinkDepth = validateLinkNode(node, parent, linkDepth, state);
      break;
    case 'filter':
      if (!['and', 'or'].includes(node.attrs.type ?? 'and'))
        fail(`Unsupported FetchXML filter type ${node.attrs.type}`, 400, 'UnsupportedQuery');
      reportFilterHint(node, state);
      break;
    case 'condition':
      validateConditionNode(node, state);
      break;
    case 'attribute':
      if (!node.attrs.name) fail('The FetchXML attribute element requires a name.', 400, 'InvalidFetchXml');
      if (node.attrs.aggregate != null && !FETCH_AGGREGATES.has(node.attrs.aggregate))
        fail(`Unsupported aggregate ${node.attrs.aggregate}`, 400, 'UnsupportedQuery');
      if (node.attrs.dategrouping != null && !FETCH_DATE_GROUPINGS.has(node.attrs.dategrouping))
        fail(`Unsupported FetchXML dategrouping ${node.attrs.dategrouping}`, 400, 'UnsupportedQuery');
      break;
    case 'order':
      if (!node.attrs.attribute && !node.attrs.alias)
        fail('A FetchXML order element requires an attribute or alias.', 400, 'InvalidFetchXml');
      break;
  }
  return nextLinkDepth;
}

// The portal's OData compiler emits this private annotation. Admit only the
// exact compiler-owned filter positions, leaving authored strict FetchXML
// validation unchanged. Predicate execution comes from the any/inner links.
function generatedAnyAllFilters(fetch, generatedAnyAllAliases) {
  const filters = [],
    gatherFilters = (node) => {
      if (node.name === 'filter') filters.push(node);
      for (const child of node.children ?? []) gatherFilters(child);
    };
  gatherFilters(fetch);
  const qualifiedFilters = new Set();
  if (!Array.isArray(generatedAnyAllAliases) || generatedAnyAllAliases.length > 5000)
    fail('Invalid generated OData filter annotations.', 501, 'LocalPluginQueryUnsupported');
  for (const annotation of generatedAnyAllAliases) {
    const filter = filters[annotation?.filterOrdinal];
    if (
      !annotation ||
      Object.keys(annotation).some((key) => !['filterOrdinal', 'alias'].includes(key)) ||
      !Number.isInteger(annotation.filterOrdinal) ||
      annotation.filterOrdinal < 0 ||
      typeof annotation.alias !== 'string' ||
      !/^[a-z_][a-z\d_]{0,127}$/i.test(annotation.alias) ||
      !filter ||
      filter.attrs.anyallalias !== annotation.alias ||
      qualifiedFilters.has(filter)
    )
      fail('Generated OData filter annotations do not match the execution tree.', 501, 'LocalPluginQueryUnsupported');
    qualifiedFilters.add(filter);
  }
  return qualifiedFilters;
}

/**
 * Names the links. One without an alias gets its table and its position among all links in document order, those that table
 * permissions add included (recorded 2026-12-23, two runs). The name of an added link avoids the author's aliases.
 */
function nameLinks(links, generated) {
  const aliasOf = new Map(),
    byAlias = new Map(),
    byName = new Map();
  const taken = new Set(links.map((link) => link.attrs.alias));
  links.forEach((link, index) => {
    let name = `${link.attrs.name}${index + 1}`;
    while (generated.has(index) && taken.has(name)) name += '_';
    const alias = link.attrs.alias ?? name;
    if (byAlias.has(alias))
      fail(
        `${alias} is not a unique alias. It clashes with an autogenerated alias or user provided alias`,
        400,
        'InvalidFetchXml',
        { innerCode: '0x80041130' },
      );
    aliasOf.set(link, alias);
    byAlias.set(alias, link);
  });
  // A table name means the author's link first, then one that table permissions added.
  const unnamed = links.map((link, index) => ({ link, index })).filter(({ link }) => !link.attrs.alias);
  unnamed.sort((left, right) => generated.has(left.index) - generated.has(right.index));
  for (const { link } of unnamed) if (!byName.has(link.attrs.name)) byName.set(link.attrs.name, link);
  return { aliasOf, byAlias, byName };
}

/**
 * Validate a parsed <fetch> against the documented schema and query limits.
 * profiles "webapi" and "sdk": Dataverse validates the schema, so undeclared attributes fail.
 * profile "portal" (Liquid, lists, lookups): the portal re-serialises the query
 * through its own object model, which drops unmodelled attributes; they are
 * ignored and reported in plan.diagnostics. The documented Liquid `xml`
 * output shows count="5000" page="1" returntotalrecordcount="true" added
 * when absent, so the portal profile reports total_record_count by default,
 * except to the Liquid tag: without the attribute the hosted sites answered -1
 * there (recorded on three sites, last 2026-12-26).
 */
/**
 * The link-entity an entityname names among the joined `links`, or null for the root itself: by its exact alias, else by a
 * table only one of them has. An order takes the root's own table first, which a condition may not name when a link has it
 * too, and with a preferred page size it goes by the table of the alias (live open45, open46).
 */
export function namedTable(name, { root, links, order = false, preferredPage = false }) {
  const aliased = links.find((link) => link.attrs.alias === name);
  if (aliased && !(order && preferredPage)) return { link: aliased };
  const table = aliased?.attrs.name ?? name;
  const named = links.filter((link) => link.attrs.name === table);
  if (table === root.attrs.name) return order || !named.length ? { link: null } : { refused: 'ambiguous' };
  if (named.length > 1) return { refused: 'twice' };
  return named.length ? { link: named[0] } : { refused: 'missing' };
}
// The tables a direct read names, written as the aliases the engine joins them under.
function nameByAlias({ root, links, aliasOf, filtered, preferredPage }) {
  const joined = links.filter((link) => !filtered.has(link));
  const rename = (child) => {
    const { entityname, ...attrs } = child.attrs;
    const order = child.name === 'order';
    if (entityname == null || !(order || child.name === 'condition')) return;
    // An empty name is none: the order or condition is of the table it is in. A compared column's is the root's.
    const found = entityname ? namedTable(entityname, { root, links: joined, order, preferredPage }) : {};
    if (!found.refused) child.attrs = found.link ? { ...attrs, entityname: aliasOf.get(found.link) } : attrs;
  };
  const visit = (node) => {
    for (const child of node.children) {
      rename(child);
      if (child.attrs.valueof?.startsWith('.'))
        child.attrs = { ...child.attrs, valueof: root.attrs.name + child.attrs.valueof };
      // A condition with a value compares with it, not with the column it also names (live cov-fetchxml
      // schema.value-and-valueof).
      if (child.name === 'condition' && child.attrs.value != null && child.attrs.valueof != null) {
        child.attrs = { ...child.attrs };
        delete child.attrs.valueof;
      }
      visit(child);
    }
  };
  visit(root);
}

function assertDatasource(datasource, { dataverseIdentity, dataverseWebApi }) {
  // Guess: bin (the recycle bin) is a Dataverse-only datasource, so a portal request is refused.
  let sources = dataverseIdentity ? /^(?:retained|default|bin)$/i : /^(?:retained|default)$/i;
  if (dataverseWebApi) sources = /^(?:retained|bin)$/i;
  if (datasource != null && !sources.test(datasource))
    fail(`Unsupported FetchXML datasource ${datasource}`, 400, 'UnsupportedQuery');
}
export function planFetch(
  fetch,
  {
    profile = 'portal',
    limits: overrides = {},
    generatedAnyAllAliases = [],
    generatedLinkOrdinals = [],
    linkBudgetError = 'documented',
    dataverseIdentity = false,
    // A Liquid fetchxml query.
    liquid = false,
    dataverseWebApi = false,
    addsOrderColumns = dataverseWebApi,
    portalFileNames = false,
    preferredPage = false,
    // The query of the portal itself for an action's criterion, which names no column.
    noAttributes = false,
  } = {},
) {
  const limits = { ...FETCH_LIMITS, ...overrides };
  if (fetch?.name !== 'fetch') fail('FetchXML must contain one complete fetch element', 400, 'InvalidRequest');
  const strict = profile === 'webapi' || profile === 'sdk';
  const diagnostics = [];
  const qualifiedFilters = generatedAnyAllFilters(fetch, generatedAnyAllAliases);
  const links = [];
  // Filter nesting: the entity's (or link-entity's) own filter is level 1.
  const filterLevels = new Map();
  const filterLevel = (node) => (node?.name === 'filter' ? (filterLevels.get(node) ?? 1) : 0);
  const validationState = {
    fetch,
    strict,
    diagnostics,
    qualifiedFilters,
    links,
    limits,
    linkBudgetError,
    filterLevels,
    dataverseIdentity,
    dataverseWebApi,
    noAttributes,
    conditions: 0,
    ordinaryLinks: 0,
    unionHints: 0,
  };
  const visit = (node, depth, linkDepth, parent) => {
    if (node.name === 'filter') filterLevels.set(node, filterLevel(parent) + 1);
    if (depth > FETCH_LIMITS.xmlDepth)
      fail(`FetchXML nesting exceeds ${FETCH_LIMITS.xmlDepth} levels`, 400, 'UnsupportedQuery');
    const schema = FETCH_SCHEMA[node.name];
    if (!schema) {
      if (dataverseWebApi || node.name === 'no-attrs') return;
      fail(`Unsupported FetchXML element ${node.name}`, 400, 'UnsupportedQuery');
    }
    validateNodeSchema(node, schema, validationState);
    const nextLinkDepth = validateFetchNode(node, parent, linkDepth, validationState);
    if (validationState.conditions + links.length > limits.conditionsAndLinks)
      fail('Number of conditions in query exceeded maximum limit.', 400, 'UnsupportedQuery', {
        innerCode: '0x8004430c',
      });
    for (const child of node.children) visit(child, depth + 1, nextLinkDepth, node);
  };
  visit(fetch, 0, 0, null);
  const entities = children(fetch, 'entity');
  // A direct Dataverse HTTP read queries the first of several entity elements (live: two entities answer 200).
  if (entities.length !== 1 && !(dataverseWebApi && entities.length))
    fail('FetchXML requires one entity', 400, 'InvalidFetchXml');
  const root = entities[0];
  const { aliasOf, byAlias, byName } = nameLinks(links, new Set(generatedLinkOrdinals));
  const parentOf = new Map(),
    filtered = new Set();
  const indexParents = (node, owner) => {
    for (const child of node.children) {
      if (child.name === 'link-entity') {
        parentOf.set(child, owner);
        if (node.name === 'filter') filtered.add(child);
        indexParents(child, child);
      } else if (child.name === 'filter') indexParents(child, owner);
    }
  };
  indexParents(root, root);
  if (dataverseWebApi) nameByAlias({ root, links, aliasOf, filtered, preferredPage });
  const aggregate = dataverseWebApi ? isNativeAggregate(fetch) : bool(fetch.attrs.aggregate);
  // A direct Dataverse HTTP read answers top="0" with no rows.
  const top = integerAttribute(fetch, 'top', { min: dataverseWebApi ? 0 : 1, max: FETCH_LIMITS.top });
  // A zero count asks for the default page (the portal Web API: recorded live 2026-12-23, two runs).
  const count = fetchCount(fetch, top, {
    dataverseWebApi,
    zeroCountUsesDefault: liquid || profile === 'webapi',
  });
  // Over the Web API a page number without a count is not read (live open6 linkOrder.*.zero).
  const unread = dataverseWebApi && count == null && Number(fetch.attrs.page) < 1;
  const page = unread ? null : integerAttribute(fetch, 'page', { min: 1 });
  const returnTotal = bool(fetch.attrs.returntotalrecordcount);
  if (top != null && (count != null || page != null || returnTotal))
    fail(
      "The FetchXML top attribute can't be combined with the page, count or returntotalrecordcount attributes.",
      400,
      'InvalidFetchXml',
    );
  const datasource = fetch.attrs.datasource;
  assertDatasource(datasource, { dataverseIdentity, dataverseWebApi });
  const injectedTotal =
    profile === 'portal' && !liquid && top == null && !aggregate && fetch.attrs.returntotalrecordcount == null;
  return {
    limits,
    fetch,
    root,
    links,
    aliasOf,
    byAlias,
    byName,
    parentOf,
    aggregate,
    profile,
    liquid,
    diagnostics,
    distinct: bool(fetch.attrs.distinct),
    top,
    pageSize: count ? Math.min(count, limits.pageSize) : limits.pageSize,
    totalRecordCountLimit: limits.totalRecordCount,
    page: page ?? 1,
    pagingCookie: fetch.attrs['paging-cookie'] ?? null,
    returnTotal: returnTotal || injectedTotal,
    rawChoiceOrder: bool(fetch.attrs.useraworderby),
    aggregateLimit: integerAttribute(fetch, 'aggregatelimit', {
      min: 1,
      max: limits.aggregateRecords,
    }),
    retained: /^retained$/i.test(datasource ?? ''),
    datasource: (datasource ?? 'default').toLowerCase(),
    dataverseIdentity,
    dataverseWebApi,
    addsOrderColumns,
    portalFileNames,
    noAttributes,
  };
}

/** Parse a native paging cookie (raw XML or the Web API wrapper with a double-encoded payload). */
function parsePagingCookie(value) {
  if (value == null || String(value).trim() === '') return null;
  let text = String(value).trim();
  let node;
  try {
    node = parseXmlDocument(text, { root: 'cookie' });
  } catch {
    return fail('The FetchXML paging-cookie value is not a valid paging cookie.', 400, 'InvalidPagingCookie');
  }
  if (node.attrs.pagingcookie != null) {
    try {
      text = decodeURIComponent(decodeURIComponent(node.attrs.pagingcookie));
      node = parseXmlDocument(text, { root: 'cookie' });
    } catch {
      return fail('The FetchXML paging-cookie value is not a valid paging cookie.', 400, 'InvalidPagingCookie');
    }
  }
  const page = Number(node.attrs.page);
  return {
    page: Number.isSafeInteger(page) && page > 0 ? page : null,
    // `empty` is Mirage's marker of an empty text, which `last` alone writes like null (Dataverse stores it as null).
    values: new Map(
      node.children.map((child) => [
        child.name,
        // The Web API writes a null bound as lastnull/firstnull (fetchxml buildCookie); '' is the null marker here.
        {
          last: child.attrs.lastnull === '1' ? '' : child.attrs.last,
          first: child.attrs.firstnull === '1' ? '' : child.attrs.first,
          empty: child.attrs.lastempty === '1',
          // A Web API bound written last="" without lastnull is an empty text (live cov5-fetchxml cookie.empty-bound-other-types).
          blank: child.attrs.lastnull !== '1' && child.attrs.last === '',
        },
      ]),
    ),
  };
}

/** Lowercase percent-encoding of a paging cookie; a key cookie is encoded twice. */
export const cookieEncode = (value) =>
  encodeURIComponent(value)
    .replace(/[!'()*]/g, (c) => '%' + c.codePointAt(0).toString(16))
    .replace(/%[\dA-F]{2}/g, (escape) => escape.toLowerCase());
/** Web API wrapper published as @Microsoft.Dynamics.CRM.fetchxmlpagingcookie. */
export function webApiPagingCookie(cookie, page) {
  return `<cookie pagenumber="${page + 1}" pagingcookie="${cookieEncode(cookieEncode(cookie))}" istracking="False" />`;
}

/** Read a column; lookups may be stored by logical name or Web API _x_value name. */
export function fieldValue(row, attribute) {
  return lookupColumnValue(row, attribute);
}

function readSelectedColumn(row, column) {
  const source = column.alias == null ? row.base : row.aliases[column.alias];
  return source == null ? undefined : column.read(source);
}

const isEmpty = (value) => value == null || value === '' || (Array.isArray(value) && !value.length);
const joinKey = (value) => {
  const raw = scalar(value);
  if (raw == null || raw === '') return null;
  return guidKey(raw) ?? (typeof raw === 'number' ? String(raw) : foldText(raw));
};
// A text column, or one without metadata: its stored '' is a value beside null.
const holdsText = (definition) => [null, 'string'].includes(fieldKind(definition));
const cookieValue = (value) => {
  const raw = scalar(value);
  if (raw == null) return '';
  const guid = guidKey(raw);
  if (guid) return `{${guid.toUpperCase()}}`;
  if (typeof raw === 'boolean') return raw ? '1' : '0';
  return String(raw);
};
const LABEL_ORDERS = new Set(['lookup', 'customer', 'owner', 'picklist', 'state', 'status', 'multiselectpicklist']);
// The cursor of a label-sorted order: the label column's text, null for a null bound and an empty text for last="". A yes/no
// order sorts by its value: its label names the option, and an empty text comes before both (live cov5-fetchxml
// cookie.empty-bound-other-types.boolean-label, .choice-label, .lookup-label).
function labelCursorKey(cookie, spec) {
  const entry = cookie.values.get(cookieColumnName(spec.attribute, spec.definition));
  if (entry?.last == null) return null;
  if (entry.last === '' && !entry.blank) return makeSortKey(null, { definition: spec.definition });
  if (fieldKind(spec.definition) !== 'boolean') return { t: 's', v: entry.last };
  if (entry.last === '') return { t: 'n', v: -Infinity };
  const option = (spec.definition?.options ?? []).find((item) => String(item.label) === entry.last);
  return option == null ? null : makeSortKey(Boolean(Number(option.value)), { definition: spec.definition });
}
// The Web API writes a date and time bound in UTC with its offset, a time-zone-independent one without an offset, and a
// date-only bound at midnight (live cov4-fetchxml cookie.datetime-order.page1 and desc-page1, cookie.dateonly-order.page1
// and page2-no-cookie; cov5-fetchxml cookie.timezone-independent-order.page1).
function webApiCookieValue(value, definition) {
  const raw = scalar(value);
  if (fieldKind(definition) !== 'datetime' || typeof raw !== 'string') return cookieValue(value);
  const date = /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0];
  if (date && isDateOnlyField(definition)) return `${date}T00:00:00`;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return cookieValue(value);
  const offset = dateTimeBehavior(definition) === 'timezoneindependent' ? '' : '+00:00';
  return new Date(ms).toISOString().replace(/(?:\.\d+)?Z$/, offset);
}
// A cookie value is text: its sort key takes the column's type, so it orders against the rows' keys as the row values do.
// A column without metadata takes a number when the page's rows hold numbers.
function cursorSortKey(text, definition, sample, timeZoneOffsetMinutes) {
  if (text === '') return null;
  const kind = fieldKind(definition);
  if (kind === 'boolean') return makeSortKey(text === '1' || text === 'true', { definition });
  const inferredNumber = kind == null && sample?.t === 'n';
  const value = inferredNumber && decimalParts(text) ? parseNumericLiteral(text) : text;
  return makeSortKey(value, { definition, rawChoice: true, timeZoneOffsetMinutes });
}
// The first non-null sort key of a sort column among the page rows, or null when every row holds null.
const columnSample = (keyed, index) => keyed.find((item) => item.keys[index] != null)?.keys[index] ?? null;
// A cursor key of another type than a row's key cannot place the cursor, so the page is read by offset.
const mixesKeyTypes = (keyed, index, key) =>
  key != null && keyed.some((item) => item.keys[index] != null && item.keys[index].t !== key.t);

/**
 * Structural many-to-many traversals of a planned query: link-entities to an
 * intersect that the parent table's relationships declare, selecting only its
 * structural endpoint keys, whose own links lead only to the other table. They read
 * the intersect without exposing it as an independently readable table, so the
 * intersect needs no table permission of its own; the tables on both sides do.
 * mappingOf maps the root and each link to its table mapping.
 * Returns Map(link -> { relation, columns, selectable }).
 */
function nativeGridRelationship(plan, parent, parentMapping, link, evidence) {
  if (!evidence || parent !== plan.root || parentMapping.logicalName !== evidence.target) return null;
  const { relationship, parentId } = evidence;
  const nodes = children(link, 'filter');
  const conditions = nodes.length === 1 ? nodes[0].children : [];
  const condition = conditions[0];
  return link.attrs.intersect === 'true' &&
    link.attrs.name === relationship.intersect.entity &&
    link.attrs.from === relationship.intersect.from &&
    link.attrs.to === relationship.from &&
    conditions.length === 1 &&
    condition.name === 'condition' &&
    condition.attrs.attribute === relationship.intersect.to &&
    condition.attrs.operator === 'eq' &&
    condition.attrs.value === parentId
    ? relationship
    : null;
}

export function structuralIntersects(
  plan,
  mappingOf,
  relationshipsFor = (mapping) => mapping.relationships ?? {},
  nativeGridIntersection,
) {
  const structural = new Map();
  for (const link of plan.links) {
    const parent = plan.parentOf.get(link);
    if (!parent || parent.name === 'filter') continue;
    const parentMapping = mappingOf.get(parent);
    const lm = mappingOf.get(link);
    if (children(link, 'all-attributes').length) continue;
    // A self-referential N:N joins the same table from either intersect column, so its intersect is entered from
    // either side (the far column then leads back to the table).
    const far = (rel) => {
      if (rel.intersect.from === link.attrs.from) return rel.intersect.to;
      if (rel.intersect.to === link.attrs.from && rel.entity === parentMapping?.logicalName) return rel.intersect.from;
      return null;
    };
    const candidates = Object.values(relationshipsFor(parentMapping));
    // A native form subgrid may supply the inverse of its declared parent navigation for this exact link.
    const fromGrid = nativeGridRelationship(plan, parent, parentMapping, link, nativeGridIntersection);
    if (fromGrid) candidates.push(fromGrid);
    const relation = candidates.find(
      (rel) =>
        rel.intersect?.entity === lm.logicalName &&
        far(rel) != null &&
        rel.from === link.attrs.to &&
        children(link, 'attribute').every(
          (attribute) =>
            [rel.intersect.from, rel.intersect.to].includes(attribute.attrs.name) &&
            !attribute.attrs.aggregate &&
            !attribute.attrs.groupby,
        ) &&
        children(link, 'link-entity').every(
          (target) => target.attrs.name === rel.entity && target.attrs.from === rel.to && target.attrs.to === far(rel),
        ),
    );
    if (relation)
      structural.set(link, {
        relation,
        columns: new Set([relation.intersect.from, relation.intersect.to, lm.idColumn]),
        selectable: new Set([relation.intersect.from, relation.intersect.to]),
      });
  }
  return structural;
}

/**
 * The link of a planned subgrid query that names the subgrid's parent row (native-services.mjs gridParentLink), or null.
 * `whole` tells that it still is that restriction and nothing else of the query reads it.
 */
export function gridParentOf(plan, gridParent) {
  if (!gridParent) return null;
  const { link: attrs, parentId } = gridParent;
  // A step that hands on the query as a QueryExpression writes out the default link type.
  const link = children(plan.root, 'link-entity').find((node) => {
    const { 'link-type': type = 'inner', ...binding } = node.attrs;
    return (
      type === 'inner' &&
      Object.keys(binding).length === Object.keys(attrs).length &&
      Object.entries(attrs).every(([name, value]) => binding[name] === value)
    );
  });
  if (!link) return null;
  const conditions = link.children.length === 1 && link.children[0].name === 'filter' ? link.children[0].children : [];
  const [condition] = conditions;
  const restricts =
    conditions.length === 1 &&
    condition.name === 'condition' &&
    condition.attrs.attribute === attrs.from &&
    condition.attrs.operator === 'eq' &&
    condition.attrs.value === parentId;
  const reads = (node) =>
    node.attrs.entityname === attrs.alias ||
    node.attrs.valueof?.startsWith(`${attrs.alias}.`) ||
    node.children.some(reads);
  return { link, whole: restricts && !reads(plan.root) };
}

function validatePortalDateOnlyIn(operator, definition, values) {
  if (operator !== 'in' || !isDateOnlyField(definition)) return;
  // A long decimal integer is neither a date literal nor a compact calendar date.
  // Keep the other date spellings and operand families on their existing parser.
  const invalid = values.find((value) => /^[+-]?\d{9,}$/.test(String(value).trim()));
  if (invalid !== undefined) throw dateTimeRangeError(invalid, null);
}

// Over the Web API a grouped, largest or smallest decimal or money value keeps the scale of its SQL column (live
// cov2-fetchxml agg.extremes-annotated, agg.groupby-money-decimal-double).
const webApiExtreme = (plan, column, value) =>
  plan.dataverseWebApi ? extremeAggregate(value, column.definition) : value;

// Over the Web API a whole number without a value to aggregate answers 0 and the other types no value: when no row matches,
// for a column hidden from the caller, and in a link-entity without a row (recorded 2026-12-23, two runs).
const webApiValueless = (plan, column) => (plan.dataverseWebApi ? emptyAggregate(column.definition) : null);

// The aggregates that answer a value of the column, not a count.
export const AMOUNTS = new Set(['min', 'max', 'sum', 'avg']);
// The amounts of a result row that no value went into. Such a 0 is no value of the column, so column security does not mask
// it (dataverse-records.mjs maskGroups).
const VALUELESS = new WeakMap();
function markValueless(row, { key, aggregate }, values) {
  if (!values.length && AMOUNTS.has(aggregate)) VALUELESS.set(row, (VALUELESS.get(row) ?? new Set()).add(key));
}
export const isValueless = (row, key) => VALUELESS.get(row)?.has(key) === true;

// The other groups settle a tie, ascending (live q17 p.aggregate.5, r.2.1395.aggregate).
function addTieGroups(specs, groups) {
  for (const column of groups)
    if (!specs.some((spec) => spec.column === column)) specs.push({ column, descending: false });
}
// SQL Server's result scale and order of addition (dataverse-aggregates.mjs), a double as .NET writes it.
function clusteredSumOrAverage(column, values) {
  const kind = fieldKind(column.definition);
  let value = numericAggregate(column.aggregate === 'avg' ? 'average' : 'sum', values, column.definition);
  // An integer sum of no values is 0 (live q17 p.aggregate.26, r.1.219: the null date group); others are absent.
  if (value == null && kind === 'integer' && column.aggregate === 'sum') value = 0;
  if (typeof value === 'number' && kind === 'double')
    value = Number.isSafeInteger(value)
      ? fixedScaleNumeric(value, 1, 'Literal')
      : lexicalNumeric(value, roundTripDouble(value));
  return value;
}

// A row without a value meets these conditions in every query of the platform: Liquid, the portal and Dataverse Web APIs,
// FetchExpression and QueryExpression (live 2026-12-22, a text column).
const NULL_MATCHING_OPERATORS = new Set(['ne', 'neq', 'not-in', 'not-like', 'not-begin-with', 'not-end-with']);

/**
 * Execute a planned FetchXML query.
 * ctx: { mapping(name), readableRows(logical), tableRows(logical),
 *        canRead(logical,row), definition(logical, attribute), lookupName(ref),
 *        hiddenColumn(mapping, attribute): (row) => whether column security hides it, or null,
 *        gridParent: the parent restriction of a subgrid (gridParentOf),
 *        identity, settings, now, platformLanguageCode }
 */
/* NOSONAR: single-pass routine, splitting it would change shared state */ export function executeFetch(plan, ctx) {
  const settings = ctx.settings ?? {};
  if (
    !ctx.noBackendAdmission &&
    plan.links.some((link) => link.attrs['link-type'] === 'all' && !children(link, 'filter').length)
  )
    fail('Generic SQL error while evaluating an unfiltered ALL link.', 500, 'FetchXmlExecutionFailure', {
      innerCode: '0x80044150',
    });
  for (const { attrs, children: parts } of plan.links)
    if (testsForRows(attrs['link-type']) && joinedHierarchyCondition({ children: parts }))
      throw hierarchyInTestError(attrs['link-type']);
  const collation = settings.collation ?? 'CI_AI';
  const now = ctx.now ?? Date.now();
  const { root } = plan;
  const mappingOf = new Map([[root, ctx.mapping(root.attrs.name)]]);
  for (const link of plan.links) mappingOf.set(link, ctx.mapping(link.attrs.name));
  const rootMapping = mappingOf.get(root);
  const aliasNode = (alias) => (alias == null ? root : plan.byAlias.get(alias));
  const definition = (node, attribute) => ctx.definition?.(mappingOf.get(node).logicalName, attribute);
  // The readers that answer a stored field and nothing else: reading one again, or not at all, changes nothing.
  const storedReaders = new WeakSet();
  const readColumn = (node, attribute) => {
    const display = ctx.lookupDisplayField?.(mappingOf.get(node), attribute);
    if (display != null) return display;
    const read = (row) => fieldValue(row, attribute);
    storedReaders.add(read);
    return read;
  };
  // An order the platform ignores (a calculated column over a parent or another calculated column) is dropped silently.
  const sortable = (node, attribute) =>
    attribute == null || node == null || ctx.sortable?.(mappingOf.get(node).logicalName, attribute) !== false;
  const resolveEntityName = (name) => {
    if (plan.byAlias.has(name)) return plan.aliasOf.get(plan.byAlias.get(name));
    // A direct read has the links it names by table under their alias already (nameByAlias).
    if (!plan.dataverseWebApi && plan.byName.has(name)) return plan.aliasOf.get(plan.byName.get(name));
    if (name === root.attrs.name) return null;
    fail(`The FetchXML entityname '${name}' does not match a link-entity alias or name.`, 400, 'InvalidFetchXml');
  };
  // A stable order by primary key: rows left out before it keep the order they have after it.
  const pkSortBy = (rows, idOf) =>
    rows
      .map((row, index) => ({ row, index, id: idOf(row), key: sqlGuidSortKey(scalar(idOf(row))) }))
      .sort((a, b) => {
        if (a.key && b.key) {
          if (a.key < b.key) return -1;
          if (a.key > b.key) return 1;
          return a.index - b.index;
        }
        if (a.key) return -1;
        if (b.key) return 1;
        return String(a.id ?? '').localeCompare(String(b.id ?? '')) || a.index - b.index;
      })
      .map((entry) => entry.row);
  const pkSort = (rows, idColumn) => pkSortBy(rows, (row) => row[idColumn]);

  // ctx.relationships (data.mjs) adds the standard navigations for a Dataverse caller only (plan.dataverseIdentity).
  const structural = structuralIntersects(plan, mappingOf, ctx.relationships, ctx.nativeGridIntersection);

  // Columns the query names (projection, conditions, orders and join columns) are checked
  // against the local metadata. Complete Solution metadata still can't prove a column is
  // absent from an environment, which can carry columns no exported Solution defines
  // (a page can render a custom table's column that no exported layer defines). So a
  // column complete metadata lacks (ctx.column "unknown") is a FETCHXML_COLUMN_UNKNOWN
  // diagnostic, and fails like Dataverse (QueryBuilderNoAttribute, 0x80041103) only with
  // settings.fetchColumnValidation "strict". A column of a table whose metadata isn't
  // complete that no stored row has is FETCHXML_COLUMN_UNVERIFIED. A structural
  // intersect's own columns come from its relationship and aren't checked.
  const checkedColumns = new Set();
  const assertColumn = (node, attribute, use) => {
    if (!ctx.column || node == null || attribute == null || attribute === '') return;
    if (structural.has(node) && use === 'join') return;
    const logical = mappingOf.get(node)?.logicalName;
    if (!logical) return;
    const key = `${logical}\u0000${attribute}`;
    if (checkedColumns.has(key)) return;
    checkedColumns.add(key);
    const status =
      plan.dataverseIdentity && DATAVERSE_SYSTEM_COLUMNS.has(attribute.toLowerCase())
        ? 'known'
        : ctx.column(logical, attribute);
    // The Dataverse caller rejects a column its metadata doesn't define, even when that metadata is incomplete
    // (0x80041103, the native text); the portal rejects only an unknown column under strict, and in the criterion of a form
    // action, whose failed query shows the button (recorded 2026-12-24, two runs).
    const dataverse = plan.dataverseIdentity === true;
    const strict = plan.noAttributes || settings.fetchColumnValidation === 'strict';
    if ((status === 'unknown' && (dataverse || strict)) || (status === 'unverified' && dataverse))
      fail(
        dataverse
          ? `'${logical}' entity doesn't contain attribute with Name = '${attribute}' and NameMapping = 'Logical' (look up attribute by name is case-sensitive).`
          : 'The specified attribute does not exist on this entity.',
        400,
        'InvalidFetchXml',
        {
          innerCode: '0x80041103',
          entity: logical,
          attribute,
          use,
        },
      );
    if (status === 'unknown') {
      plan.diagnostics ??= [];
      plan.diagnostics.push({
        code: 'FETCHXML_COLUMN_UNKNOWN',
        entity: logical,
        attribute,
        use,
        message: `${logical}.${attribute} (${use}) isn't in the table's complete Solution metadata; Dataverse rejects it unless the environment defines it outside the exported Solutions.`,
      });
    }
    if (status === 'unverified') {
      plan.diagnostics ??= [];
      plan.diagnostics.push({
        code: 'FETCHXML_COLUMN_UNVERIFIED',
        entity: logical,
        attribute,
        use,
        message: `${logical}.${attribute} (${use}) is neither in the table's metadata nor in its local rows; the metadata isn't complete, so the query isn't rejected.`,
      });
    }
  };
  const columnOwner = (entityname, owner) => (entityname != null ? aliasNode(resolveEntityName(entityname)) : owner);
  const visitColumnChild = (child, owner) => {
    if (child.name === 'attribute') assertColumn(owner, child.attrs.name, 'attribute');
    else if (child.name === 'order' && child.attrs.attribute)
      assertColumn(columnOwner(child.attrs.entityname, owner), child.attrs.attribute, 'order');
    else if (child.name === 'condition') {
      assertColumn(columnOwner(child.attrs.entityname, owner), child.attrs.attribute, 'condition');
      if (child.attrs.valueof != null) {
        const [otherAlias, otherAttribute] = child.attrs.valueof.includes('.')
          ? child.attrs.valueof.split('.', 2)
          : [child.attrs.entityname, child.attrs.valueof];
        assertColumn(columnOwner(otherAlias, owner), otherAttribute, 'condition');
      }
    } else if (child.name === 'filter') visitColumns(child, owner);
    else if (child.name === 'link-entity') {
      assertColumn(child, child.attrs.from, 'join');
      if (!structural.has(owner) || !mappingOf.has(owner)) assertColumn(owner, child.attrs.to, 'join');
      visitColumns(child, child);
    }
  };
  const visitColumns = (node, owner) => {
    for (const child of node.children ?? []) visitColumnChild(child, owner);
  };
  visitColumns(root, root);
  const assertStructural = (alias, attribute, kind) => {
    const link = alias == null ? null : plan.byAlias.get(alias);
    const info = link && structural.get(link);
    if (!info) return;
    if (kind === 'attribute' && !info.selectable.has(attribute))
      fail(
        'FetchXML intersection columns cannot be returned without table permission',
        403,
        'InvalidIntersectionQuery',
      );
    if (!info.columns.has(attribute))
      fail('FetchXML intersection may only inspect mapped structural columns', 403, 'InvalidIntersectionQuery');
  };

  // A selected portal language is public platform configuration. This
  // trusted renderer-only option permits an unprojected language catalog
  // constraint on already authorised articles, never direct table access.
  const isLanguageJoin = (link) => {
    const filters = children(link, 'filter');
    const condition = filters[0]?.children?.[0];
    const referencesAlias = (part, alias) =>
      part.attrs?.entityname === alias || (part.children ?? []).some((c) => referencesAlias(c, alias));
    return (
      typeof ctx.platformLanguageCode === 'string' &&
      /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(ctx.platformLanguageCode) &&
      plan.parentOf.get(link) === root &&
      root.attrs.name === 'knowledgearticle' &&
      mappingOf.get(link).logicalName === 'languagelocale' &&
      link.attrs.from === 'languagelocaleid' &&
      link.attrs.to === 'languagelocaleid' &&
      (link.attrs['link-type'] ?? 'inner') === 'inner' &&
      link.children.length === 1 &&
      filters.length === 1 &&
      (!filters[0].attrs.type || filters[0].attrs.type === 'and') &&
      filters[0].children.length === 1 &&
      condition?.name === 'condition' &&
      condition.attrs.attribute === 'code' &&
      condition.attrs.operator === 'eq' &&
      condition.attrs.value === ctx.platformLanguageCode &&
      !condition.attrs.entityname &&
      !referencesAlias(plan.fetch, plan.aliasOf.get(link))
    );
  };

  // A self-referencing N:N traversed in either direction uses the far endpoint's
  // GUID as its default order.
  const peerOrderColumn = (link) => {
    if (!plan.dataverseWebApi || link.attrs.intersect !== 'true' || plan.parentOf.get(link) !== root) return;
    const endpoints = children(link, 'link-entity');
    if (endpoints.length !== 1) return;
    const endpoint = endpoints[0].attrs;
    if (
      endpoint.name !== root.attrs.name ||
      endpoint.from !== rootMapping.idColumn ||
      link.attrs.to !== rootMapping.idColumn
    )
      return;
    const relationships = ctx.relationships?.(rootMapping) ?? rootMapping.relationships ?? {};
    const isPeer = Object.values(relationships).some((rel) => {
      const edge = rel.intersect;
      if (!edge || edge.entity !== link.attrs.name || rel.entity !== rootMapping.logicalName) return false;
      return (
        (edge.from === link.attrs.from && edge.to === endpoint.to) ||
        (edge.to === link.attrs.from && edge.from === endpoint.to)
      );
    });
    if (isPeer) return endpoint.to;
  };

  const candidates = new Map();
  const candidatesFor = (link) => {
    if (candidates.has(link)) return candidates.get(link);
    const lm = mappingOf.get(link);
    let rows;
    if (isLanguageJoin(link)) {
      // Tag casing varies between the portal and Dataverse. Use the portal spelling in the private join so the
      // ordinary condition also matches under a case-sensitive collation.
      const code = ctx.platformLanguageCode;
      const selected = code.toLowerCase();
      rows = (ctx.tableRows(lm.logicalName) ?? [])
        .filter((row) => typeof row.code === 'string' && row.code.toLowerCase() === selected)
        .map((row) => ({ languagelocaleid: row.languagelocaleid, code }));
    } else if (ctx.permissionLink?.(link)) {
      // Only a compiler-owned sidecar can identify these links. Alias/name text
      // from an authored query must never enable a backend permission bypass.
      rows = pkSort(ctx.readableRows(lm.logicalName, link), lm.idColumn);
    } else if (structural.has(link)) {
      const { relation, columns } = structural.get(link);
      const endpoint = ctx.mapping(relation.entity);
      // Structural validation proves every authored child is this exact endpoint.
      // Classic Liquid may use that node's backend context, and the standard permission model leaves the check to the
      // endpoint's own link. A bare intersect has no authored endpoint context: its row grants are checked here.
      const authored = children(link, 'link-entity')[0];
      const endpointLink = ctx.nativeLiquidStructuralEndpoints ? authored : undefined;
      const open = (ctx.openStructuralEdges || ctx.openGridPairs?.has(link)) && authored !== undefined;
      const readable = new Set(
        open
          ? []
          : ctx.readableRows(endpoint.logicalName, endpointLink).map((row) => joinKey(fieldValue(row, relation.to))),
      );
      rows = (ctx.tableRows(lm.logicalName) ?? [])
        .filter((edge) => open || readable.has(joinKey(fieldValue(edge, relation.intersect.to))))
        .map((edge) => Object.fromEntries([...columns].filter((key) => own(edge, key)).map((key) => [key, edge[key]])));
      const far = peerOrderColumn(link);
      if (far) rows = pkSort(rows, far);
    } else rows = pkSort(ctx.readableRows(lm.logicalName, link), peerOrderColumn(link) ?? lm.idColumn);
    candidates.set(link, rows);
    return rows;
  };

  // ---- filters
  const valuesOf = (condition) => {
    const items = children(condition, 'value').map((value) => value.text ?? '');
    if (items.length) return items;
    return own(condition.attrs, 'value') ? [condition.attrs.value] : [];
  };
  // Whether a condition reads an alias outside `scope`: the filter's own alias, plus those of the semi-joins around it.
  const readsOutside = (node, scope) => {
    const outside = (name) => !scope.includes(resolveEntityName(name));
    if (
      node.name === 'condition' &&
      ((node.attrs.entityname != null && outside(node.attrs.entityname)) ||
        (node.attrs.valueof?.includes('.') && outside(node.attrs.valueof.split('.', 1)[0])))
    )
      return true;
    const inner = node.name === 'link-entity' ? [...scope, plan.aliasOf.get(node)] : scope;
    return node.children.some((child) => readsOutside(child, inner));
  };
  const referencesOtherAlias = (node, ownerAlias) => readsOutside(node, [ownerAlias]);
  // OData adapters retain their existing text and lookup comparisons. Authored FetchXML can also identify a
  // primary name or a many-to-one lookup from a sparse mapping without a separate field type.
  const matchesStoredNull = (mapping, attribute, columnDefinition) => {
    const kind = fieldKind(columnDefinition);
    // Live q17 condition.67/105/325/351: a multi-select choice and the negated text patterns match null too.
    if (plan.dataverseWebApi && (kind === 'datetime' || kind === 'multichoice')) return true;
    if (kind === 'string' || kind === 'lookup') return true;
    if (!ctx.typedNullInequality) return false;
    if (kind) return FETCHXML_TYPED_NULL_INEQUALITY_KINDS.has(kind);
    if (ctx.column?.(mapping.logicalName, attribute) !== 'known') return false;
    return (
      attribute === primaryNameColumn(mapping) ||
      Object.values(mapping.relationships ?? {}).some(
        (rel) => rel?.many === false && !rel.intersect && rel.from === attribute,
      )
    );
  };
  /**
   * The conditions whose answer for a row asks more than the row's stored fields and the literals of the query: a lookup's
   * name column reads the referenced row through the reader's column security, a column that column security can hide asks
   * the caller's access to it in each row, and a negated text or lookup operator asks for each row without a value whether
   * the caller may read the raw column (ctx.canMatchStoredNull). Those calls can record findings, so the order in which
   * such a condition meets the rows stays as it is. Every other operator compares the stored value with what the condition
   * compiled: values, patterns, dates, bit masks, the caller's ids and hierarchy sets (dataverse-conditions.mjs).
   */
  const hookedConditions = new WeakSet();
  // A condition, or a filter of them, that is true or false for a root row by that row alone. A link-entity inside a filter
  // joins rows, which counts them towards the join limit in the order of the root rows.
  const rowLocal = (node) => {
    if (node.name === 'condition') return !hookedConditions.has(node);
    return node.name === 'filter' && node.children.every(rowLocal);
  };
  const compileCondition = (condition, ownerAlias) => {
    const targetAlias = condition.attrs.entityname != null ? resolveEntityName(condition.attrs.entityname) : ownerAlias;
    const targetNode = aliasNode(targetAlias);
    const attribute = condition.attrs.attribute;
    assertStructural(targetAlias, attribute, 'condition');
    const columnDefinition = definition(targetNode, attribute);
    // A numeric or a two-option column holds no empty text or list: a row with one is a row without a value.
    const columnKind = fieldKind(columnDefinition);
    const targetValue = readColumn(targetNode, attribute);
    if (!storedReaders.has(targetValue)) hookedConditions.add(condition);
    const read = (item) => {
      const source = targetAlias == null ? item.base : item.aliases[targetAlias];
      return source == null ? undefined : targetValue(source);
    };
    const qualified = `${mappingOf.get(targetNode).logicalName}.${attribute}`;
    // A column that column security hides from the caller meets no condition, `null` and `not-null` included; another
    // branch of an `or` filter still can (live 2026-12-22, Dataverse Web API and plug-in queries).
    const unhidden = (predicate, alias, name) => {
      const hidden = ctx.hiddenColumn?.(mappingOf.get(aliasNode(alias)), name);
      if (!hidden) return predicate;
      hookedConditions.add(condition);
      return (item) => {
        const row = alias == null ? item.base : item.aliases[alias];
        return !(row != null && hidden(row)) && predicate(item);
      };
    };
    if (condition.attrs.valueof != null) {
      const [otherAliasRaw, otherAttribute] = condition.attrs.valueof.includes('.')
        ? condition.attrs.valueof.split('.', 2)
        : [undefined, condition.attrs.valueof];
      const otherAlias = otherAliasRaw === undefined ? targetAlias : resolveEntityName(otherAliasRaw);
      assertStructural(otherAlias, otherAttribute, 'condition');
      const otherValue = readColumn(aliasNode(otherAlias), otherAttribute);
      if (!storedReaders.has(otherValue)) hookedConditions.add(condition);
      const compare = compileColumnComparison(condition.attrs.operator, {
        attribute: qualified,
        definition: columnDefinition,
        otherDefinition: definition(aliasNode(otherAlias), otherAttribute),
        settings,
      });
      // Over the Web API a not-equal comparison with another column takes the rows without the first one (live q17
      // condition.771: text ne memo).
      const nullsDiffer = plan.dataverseWebApi && ['ne', 'neq'].includes(condition.attrs.operator);
      const compared = (item) => {
        const other = otherAlias == null ? item.base : item.aliases[otherAlias];
        const left = read(item),
          right = other == null ? undefined : otherValue(other);
        if (nullsDiffer && withoutValue(columnKind, left)) return true;
        return compare(left, right);
      };
      return unhidden(unhidden(compared, targetAlias, attribute), otherAlias, otherAttribute);
    }
    const values = valuesOf(condition);
    if (plan.profile === 'portal' && !plan.dataverseIdentity && !ctx.noBackendAdmission)
      validatePortalDateOnlyIn(condition.attrs.operator, columnDefinition, values);
    // Identity operators get the bare column (the hierarchy lookup's column) and the table.
    const predicate = compileOperator(condition.attrs.operator, {
      attribute: UNSUPPORTED_FETCH_OPERATORS.has(condition.attrs.operator) ? attribute : qualified,
      values,
      definition: columnDefinition,
      identity: ctx.identity,
      settings,
      now,
      table: mappingOf.get(targetNode).logicalName,
    });
    if (
      ctx.canMatchStoredNull &&
      NULL_MATCHING_OPERATORS.has(condition.attrs.operator) &&
      matchesStoredNull(mappingOf.get(targetNode), attribute, columnDefinition)
    ) {
      hookedConditions.add(condition);
      const matches = (item) => {
        const row = targetAlias == null ? item.base : item.aliases[targetAlias];
        const value = read(item);
        // A declared column a stored row never received is null in Dataverse (no unset state), as one nulled explicitly.
        return (
          (withoutValue(columnKind, value) &&
            row != null &&
            ctx.canMatchStoredNull(mappingOf.get(targetNode), row, attribute)) ||
          predicate(value)
        );
      };
      return unhidden(matches, targetAlias, attribute);
    }
    return unhidden((item) => predicate(read(item)), targetAlias, attribute);
  };
  const compileFilterPart = (child, ownerAlias) => {
    if (child.name === 'filter') return compileFilter(child, ownerAlias);
    if (child.name === 'condition') return compileCondition(child, ownerAlias);
    // Another element is no condition; a direct Dataverse read refuses it before this (fetchxml-native.mjs).
    return child.name === 'link-entity' ? compileSemiJoin(child, ownerAlias) : () => true;
  };
  const compileFilter = (filter, ownerAlias) => {
    const parts = filter.children.map((child) => compileFilterPart(child, ownerAlias));
    if (!parts.length) return () => true;
    return (filter.attrs.type ?? 'and') === 'or'
      ? (item) => parts.some((part) => part(item))
      : (item) => parts.every((part) => part(item));
  };
  const compileFilters = (node, ownerAlias) => {
    const parts = children(node, 'filter').map((filter) => compileFilter(filter, ownerAlias));
    return parts.length ? (item) => parts.every((part) => part(item)) : null;
  };
  const conjuncts = (node) => {
    if (node.name === 'filter' && (node.attrs.type ?? 'and') === 'and') return node.children.flatMap(conjuncts);
    return [node];
  };
  const readsOnlyRootColumns = (node) =>
    node.name === 'condition'
      ? !referencesOtherAlias(node, null)
      : node.name === 'filter' && node.children.every(readsOnlyRootColumns);

  // Distinct permission unions only project authored columns. Restrict their
  // private paths before materializing alternatives, rather than multiplying
  // every unrelated principal row and rejecting a valid small query locally.
  // Both the sidecar and an unchanged, sole predicate for that generated alias
  // are required; an authored generated-looking alias supplies no authority.
  const permissionPredicates = new Map();
  if (plan.distinct || plan.aggregate) {
    const conditions = [],
      nodes = [];
    const collect = (node) => {
      nodes.push(node);
      if (node.name === 'condition') conditions.push(node);
      for (const child of node.children) collect(child);
    };
    collect(plan.fetch);
    const expectedConditions = ctx.permissionTerminalConditions ?? [];
    const sameCondition = (actual, expected) =>
      actual.name === 'condition' &&
      Object.keys(expected).length === Object.keys(actual.attrs).length &&
      Object.keys(expected).every((key) => expected[key] === actual.attrs[key]);
    const generatedAliases = new Set(
      plan.links.filter((link) => ctx.permissionLink?.(link)).map((link) => plan.aliasOf.get(link)),
    );
    // An observer can add root conditions referring to generated ancestors.
    // Those may require rows outside the terminal match, so retain the full
    // join semantics whenever generated aliases have additional dependencies.
    const referencesGenerated = (name) => {
      const target = plan.byAlias.get(name) ?? plan.byName.get(name);
      return target != null && generatedAliases.has(plan.aliasOf.get(target));
    };
    const additionalDependency = nodes.some(
      (node) =>
        (referencesGenerated(node.attrs.entityname) &&
          !expectedConditions.some((expected) => sameCondition(node, expected))) ||
        (node.attrs.valueof?.includes('.') && referencesGenerated(node.attrs.valueof.split('.', 1)[0])),
    );
    for (const expected of additionalDependency ? [] : expectedConditions) {
      const alias = expected.entityname,
        link = plan.byAlias.get(alias);
      if (!link || !ctx.permissionLink?.(link)) continue;
      const references = conditions.filter((condition) => condition.attrs.entityname === alias);
      if (references.length !== 1) continue;
      const actual = references[0];
      const fields = Object.keys(expected);
      if (
        fields.length !== Object.keys(actual.attrs).length ||
        fields.some((key) => expected[key] !== actual.attrs[key])
      )
        continue;
      const predicate = compileCondition(actual, alias);
      permissionPredicates.set(link, (row) => predicate({ base: null, aliases: { [alias]: row } }));
    }
  }

  // ---- joins
  const linkPlans = new Map();
  const indexRows = (rows, attribute) => {
    const index = new Map();
    for (const row of rows) {
      const key = joinKey(fieldValue(row, attribute));
      if (key == null) continue;
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(row);
    }
    return index;
  };
  const propagatePermissionRows = (link, rows) => {
    if (!plan.distinct || plan.aggregate || !ctx.permissionLink?.(link)) return rows;
    const descendants = children(link, 'link-entity');
    if (descendants.length !== 1 || !ctx.permissionLink?.(descendants[0])) return rows;
    const child = descendants[0],
      childPlan = linkPlan(child);
    return childPlan.permissionRestricted
      ? rows.filter((row) => childPlan.index.has(joinKey(fieldValue(row, child.attrs.to))))
      : rows;
  };
  // Each row left on a path of a table permission leads to a row that meets its condition, and a distinct query shows none
  // of them. So one row is enough, where a join per permission would multiply the rows of all of them.
  const provesExistence = (link, permissionPredicate) => {
    if (plan.aggregate || !ctx.permissionLink?.(link)) return false;
    const below = children(link, 'link-entity');
    if (!below.length) return Boolean(permissionPredicate);
    return !permissionPredicate && below.length === 1 && linkPlan(below[0]).existenceOnly;
  };
  const unfilteredLinkIndex = (link) => indexRows(candidatesFor(link), link.attrs.from);
  const linkPlan = (link) => {
    if (linkPlans.has(link)) return linkPlans.get(link);
    const alias = plan.aliasOf.get(link);
    if (!link.attrs.from || !link.attrs.to)
      fail(
        `No system many-to-many relationship exists between ${mappingOf.get(plan.parentOf.get(link)).logicalName} and ${link.attrs.name}.  If attempting to link through a custom many-to-many relationship ensure that you provide the from and to attributes.`,
        400,
        'InvalidFetchXml',
        { innerCode: '0x80041102' },
      );
    assertStructural(alias, link.attrs.from, 'condition');
    const filter = compileFilters(link, alias);
    const local = !children(link, 'filter').some((f) => referencesOtherAlias(f, alias));
    let rows = candidatesFor(link);
    if (filter && local) rows = rows.filter((row) => filter({ base: null, aliases: { [alias]: row } }));
    // An aggregate counts the joined rows, so its paths keep every row (permissionWeight).
    const permissionPredicate = plan.aggregate ? undefined : permissionPredicates.get(link);
    if (permissionPredicate) rows = rows.filter(permissionPredicate);
    // Propagate a qualified terminal restriction up its compiler-owned path.
    // Outer paths with no qualifying principal remain null alternatives; other
    // permission paths can still grant the root row through the union filter.
    rows = propagatePermissionRows(link, rows);
    const index = indexRows(rows, link.attrs.from);
    const result = {
      alias,
      index,
      filter: local ? null : filter,
      unfiltered: null,
      existenceOnly: local && provesExistence(link, permissionPredicate),
      permissionRestricted:
        Boolean(permissionPredicate) ||
        children(link, 'link-entity').some((child) => linkPlans.get(child)?.permissionRestricted),
    };
    if (link.attrs['link-type'] === 'all') result.unfiltered = unfilteredLinkIndex(link);
    linkPlans.set(link, result);
    return result;
  };
  const candidatesOf = (row, link, parentAlias, unfiltered) => {
    const linked = linkPlan(link);
    const parent = parentAlias == null ? row.base : row.aliases[parentAlias];
    const key = parent == null ? null : joinKey(fieldValue(parent, link.attrs.to));
    if (key == null) return [];
    const index = unfiltered ? linked.unfiltered : linked.index;
    return index.get(key) ?? [];
  };
  const withLink = (row, alias, candidate) => ({ base: row.base, aliases: { ...row.aliases, [alias]: candidate } });
  // The values that lead over a link of a table permission to a row that meets the permission, found once from the end of the
  // path upwards. The answer is yes or no for each value, so the path joins no row and none counts for FetchJoinRowLimit,
  // which bounds what a read holds in memory. null when only joined rows can tell (another join type, a filter on another link).
  const reached = new Map();
  function permissionKeys(link) {
    if (reached.has(link)) return reached.get(link);
    let keys = null;
    if (ctx.permissionLink?.(link) && ['inner', 'any'].includes(link.attrs['link-type'] ?? 'inner')) {
      const { index, filter } = linkPlan(link);
      const below = joinedLinks(link).map((child) => ({ to: child.attrs.to, keys: permissionKeys(child) }));
      const leads = (row) => below.every((child) => child.keys.has(joinKey(fieldValue(row, child.to))));
      if (!filter && below.every((child) => child.keys))
        keys = new Set([...index].filter(([, rows]) => rows.some(leads)).map(([key]) => key));
    }
    reached.set(link, keys);
    return keys;
  }
  const semiJoinTest = (link, ownerAlias) => {
    const type = link.attrs['link-type'] ?? 'inner';
    // Existence needs one candidate that survives the link's predicates and its descendant joins.
    const exists = (row, unfiltered = false) => {
      const keys = unfiltered ? null : permissionKeys(link);
      if (keys) {
        const parent = ownerAlias == null ? row.base : row.aliases[ownerAlias];
        return parent != null && keys.has(joinKey(fieldValue(parent, link.attrs.to)));
      }
      const { alias, filter } = linkPlan(link);
      return candidatesOf(row, link, ownerAlias, unfiltered).some((candidate) => {
        const item = withLink(row, alias, candidate);
        return (unfiltered || !filter || filter(item)) && joinTree([item], link).length > 0;
      });
    };
    return (row) => {
      if (type === 'not any') return !exists(row);
      // Existence excludes this link's predicates but retains its descendant
      // joins. A child removed by an inner descendant is no ALL candidate.
      if (type === 'all') return !exists(row) && exists(row, true);
      return exists(row);
    };
  };
  function compileSemiJoin(link, ownerAlias) {
    return semiJoinTest(link, ownerAlias);
  }
  // Joined rows are bounded: a query whose joins produce more intermediate rows than
  // settings.fetchJoinRowLimit (default FETCH_LIMITS.joinRows) fails instead of
  // exhausting memory.
  const stats = { joinedRows: 0, earlyLimit: null };
  const joinRowLimit = Number(settings.fetchJoinRowLimit ?? FETCH_LIMITS.joinRows);
  let joinedRows = 0;
  const linkRows = new Map();
  function countJoined(count, link) {
    joinedRows += count;
    linkRows.set(link, (linkRows.get(link) ?? 0) + count);
    if (joinedRows > joinRowLimit) refuseJoin(link);
  }
  function refuseJoin(link) {
    // Joins that table permissions add read rows the visitor may not see and remove them later: the answer to the visitor
    // then holds no row count, and never names a link the query did not author. The diagnostic holds both.
    const permissionLink = ctx.permissionLink?.(link) === true;
    const failure = {
      link: plan.aliasOf.get(link),
      table: mappingOf.get(link).logicalName,
      readTable: mappingOf.get(plan.root).logicalName,
      joinRows: joinedRows,
      linkRows: linkRows.get(link),
      limit: joinRowLimit,
      permissionLink,
    };
    const message = joinLimitMessage(failure);
    const counted = !plan.links.some((other) => ctx.permissionLink?.(other));
    fail(joinLimitMessage(failure, { named: !permissionLink, counted }), 400, 'UnsupportedQuery', {
      joinRows: joinedRows,
      limit: joinRowLimit,
      permissionDiagnostic: {
        code: 'FETCH_JOIN_LIMIT_EXCEEDED',
        severity: 'warning',
        ...failure,
        setting: 'FetchJoinRowLimit',
        message,
      },
    });
  }
  function appendQualifiedRows(next, row, link, type, matches) {
    if (type === 'matchfirstrowusingcrossapply') {
      const qualifying = joinTree(matches, link);
      if (qualifying.length) {
        countJoined(1, link);
        next.push(qualifying[0]);
      }
    } else if (matches.length) {
      countJoined(matches.length, link);
      for (const match of matches) next.push(match);
    } else if (type === 'outer') {
      countJoined(1, link);
      next.push(withLink(row, plan.aliasOf.get(link), null));
    }
  }
  /** One row of a permission path for each row. The paths of a table add no row, so the bound counts only the first. */
  function joinExistence(rows, link, nodeAlias, type) {
    const { alias } = linkPlan(link);
    const parent = plan.parentOf.get(link);
    const first = children(parent, 'link-entity').find((other) => linkPlan(other).existenceOnly);
    if (first === link && !ctx.permissionLink(parent)) countJoined(rows.length, link);
    const next = rows.map((row) => withLink(row, alias, candidatesOf(row, link, nodeAlias)[0] ?? null));
    return joinTree(type === 'outer' ? next : next.filter((row) => row.aliases[alias] !== null), link);
  }
  function joinRowsForLink(rows, link, nodeAlias, type, remaining) {
    if (linkPlan(link).existenceOnly) return joinExistence(rows, link, nodeAlias, type);
    const crossApply = type === 'matchfirstrowusingcrossapply';
    const leaf = !children(link, 'link-entity').length;
    const next = [];
    for (const row of rows) {
      const { alias, filter } = linkPlan(link);
      const candidates = candidatesOf(row, link, nodeAlias);
      if (filter || !candidates.length || (crossApply && !leaf)) {
        const items = candidates.map((candidate) => withLink(row, alias, candidate));
        appendQualifiedRows(next, row, link, type, filter ? items.filter(filter) : items);
        continue;
      }
      // Local predicates and permissions have already been applied to the index.
      // Charge the full fanout before allocating wrappers. A leaf CROSS APPLY
      // takes only its first match. A final leaf can also omit off-page rows.
      const count = crossApply ? 1 : candidates.length;
      countJoined(count, link);
      const end = leaf ? Math.min(count, remaining - next.length) : count;
      for (let i = 0; i < end; i++) next.push(withLink(row, alias, candidates[i]));
    }
    // Dataverse emits flat joins: a nested link joins against every row
    // produced so far, so an inner child of an outer link removes rows
    // whose outer parent is null.
    return crossApply || leaf ? next : joinTree(next, link);
  }

  // The parent row of a subgrid is known: its link restricts the root rows directly, without a join.
  const parentRow = gridParentOf(plan, ctx.gridParent);
  const joinedLinks = (node) => {
    const links = children(node, 'link-entity').filter((link) => !weighedLinks.has(link));
    return parentRow?.whole && node === root ? links.filter((link) => link !== parentRow.link) : links;
  };
  function joinTree(rows, node, remaining = Infinity, links = joinedLinks(node)) {
    const nodeAlias = node === root ? null : plan.aliasOf.get(node);
    for (const link of links) {
      const type = link.attrs['link-type'] ?? 'inner';
      if (SEMI_JOIN_TYPES.has(type)) {
        const test = semiJoinTest(link, nodeAlias);
        rows = rows.filter(test);
        continue;
      }
      rows = joinRowsForLink(rows, link, nodeAlias, type, link === links.at(-1) ? remaining : Infinity);
    }
    return rows;
  }

  // An aggregate counts each combination of the rows that its permission paths join (recorded 2026-12-23, two runs). No
  // column reads those rows, so their number is enough: `weight` of a row under one or-filter of permissions.
  const weighedLinks = new Set();
  const topOfPath = (link) => {
    let top = link;
    while (ctx.permissionLink?.(plan.parentOf.get(top))) {
      top = plan.parentOf.get(top);
      if (children(top, 'link-entity').length !== 1) return null;
    }
    return top;
  };
  /** The joined rows of a path for a parent row, and those that meet its condition. */
  const countPath = (link, parent, predicate, counted) => {
    const linked = linkPlan(link);
    const key = parent == null ? null : joinKey(fieldValue(parent, link.attrs.to));
    if (counted.get(link)?.has(key)) return counted.get(link).get(key);
    const [below] = children(link, 'link-entity');
    const found = (key == null ? undefined : linked.index.get(key)) ?? [];
    const missing = link.attrs['link-type'] === 'outer' ? [null] : [];
    const answer = { all: 0, met: 0 };
    for (const row of found.length ? found : missing) {
      const next = below ? countPath(below, row, predicate, counted) : { all: 1, met: predicate(row) ? 1 : 0 };
      answer.all += next.all;
      answer.met += next.met;
    }
    if (!counted.has(link)) counted.set(link, new Map());
    counted.get(link).set(key, answer);
    return answer;
  };
  /** The paths and the other conditions of an or-filter whose paths can be counted, or null. */
  function weighedFilter(filter) {
    if (filter.name !== 'filter' || filter.attrs.type !== 'or') return null;
    const paths = [],
      others = [];
    for (const part of filter.children) {
      const link = part.name === 'condition' ? plan.byAlias.get(part.attrs.entityname) : null;
      const predicate = permissionPredicates.get(link);
      const top = predicate ? topOfPath(link) : null;
      if (top) paths.push({ top, predicate });
      else if (readsPermissionPath(part)) return null;
      else others.push(compileFilterPart(part, null));
    }
    if (!paths.length || paths.some(({ top }) => !countsPath(top))) return null;
    const counted = new Map();
    return {
      links: paths.map(({ top }) => top),
      weight: (row) => {
        let all = 1,
          unmet = 1;
        for (const { top, predicate } of paths) {
          const owner = plan.parentOf.get(top);
          const parent = owner === root ? row.base : row.aliases[plan.aliasOf.get(owner)];
          const path = countPath(top, parent, predicate, counted);
          all *= path.all;
          unmet *= path.all - path.met;
        }
        return others.some((other) => other(row)) ? all : all - unmet;
      },
    };
  }
  const readsPermissionPath = (node) =>
    ctx.permissionLink?.(plan.byAlias.get(node.attrs.entityname)) === true || node.children.some(readsPermissionPath);
  const countsPath = (link) =>
    ['inner', 'outer', undefined].includes(link.attrs['link-type']) &&
    !linkPlan(link).filter &&
    children(link, 'link-entity').every(countsPath);
  /** Repeats each row by its weights, up to the number of rows that an aggregate reads. */
  function repeatWeighed(joined, weights) {
    const most = (plan.aggregateLimit ?? plan.limits?.aggregateRecords ?? FETCH_LIMITS.aggregateRecords) + 1;
    const repeated = [];
    for (const row of joined) {
      const times = weights.reduce((product, weight) => product * weight(row), 1);
      for (let i = 0; i < times && repeated.length < most; i++) repeated.push(row);
      if (repeated.length >= most) break;
    }
    return repeated;
  }

  const lookupName = (ref) => ctx.lookupName?.(ref) ?? ref?.name;
  // One offset for every sort key of the query: row keys (sortKeyOf) and paging-cookie cursor keys (seekIndex) use it.
  const timeZoneOffsetMinutes = Number(settings.timeZoneOffsetMinutes ?? 0);
  // The Web API's cookie writes an empty value of a column that isn't text as a null bound, so such a row sorts as a null.
  const sortKeyOf = (value, columnDefinition) =>
    makeSortKey(plan.dataverseWebApi && value === '' && !holdsText(columnDefinition) ? null : value, {
      definition: columnDefinition,
      rawChoice: plan.rawChoiceOrder,
      lookupName,
      timeZoneOffsetMinutes,
    });
  /**
   * Rows the evaluation must produce before the result is known, or null when every row
   * is needed: with no aggregate, no distinct, no paging cookie and only root attribute
   * orders, the first `top` rows (or those up to the end of the page, plus one to know
   * whether more exist) decide the result; a requested total needs up to the 5,000-row
   * count limit plus one.
   */
  function earlyLimit() {
    if (plan.aggregate || plan.distinct || plan.pagingCookie) return null;
    if (children(root, 'order').some((order) => order.attrs.entityname != null || !order.attrs.attribute)) return null;
    const ordersLinks = (node) =>
      children(node, 'link-entity').some((link) => children(link, 'order').length || ordersLinks(link));
    if (ordersLinks(root)) return null;
    let limit = plan.top != null ? plan.top : plan.page * plan.pageSize + 1;
    if (plan.returnTotal) limit = Math.max(limit, (plan.totalRecordCountLimit ?? FETCH_LIMITS.totalRecordCount) + 1);
    return limit;
  }

  /**
   * The linked table whose clustered key orders a Web API `top` read that names no order, or null. With neither ORDER BY nor
   * a paging key the plan reads the rows of a single inner one-to-many link that selects columns in the order of that
   * table's key and seeks each row's parent, so the first rows are the linked rows of least key (live open5
   * columns.*.innerAttribute.no.top in two recordings; an outer link, a semi-join or a link without columns reads the root
   * first there).
   */
  function linkKeyedTop() {
    if (!plan.dataverseWebApi || plan.top == null || plan.aggregate || plan.distinct) return null;
    const links = children(root, 'link-entity');
    if (children(root, 'order').length || links.length !== 1) return null;
    const [link] = links;
    if ((link.attrs['link-type'] ?? 'inner') !== 'inner') return null;
    if (children(link, 'order').length || children(link, 'link-entity').length) return null;
    if (!children(link, 'attribute').length && !children(link, 'all-attributes').length) return null;
    const idColumn = mappingOf.get(link)?.idColumn;
    if (!idColumn || link.attrs.from === idColumn) return null;
    return { alias: plan.aliasOf.get(link), idColumn };
  }

  function sortedRows(input, specs, includePk, cursorSpecs = specs) {
    const noOrderKeys = [];
    const keyed = input.map((row, index) => ({
      row,
      index,
      specs: cursorSpecs,
      keys: specs.length ? specs.map((spec) => sortKeyOf(readSelectedColumn(row, spec), spec.definition)) : noOrderKeys,
      pk: includePk
        ? makeSortKey(row.base[rootMapping.idColumn], { definition: { dataverseType: 'primarykey' } })
        : null,
    }));
    keyed.sort((a, b) => {
      for (let i = 0; i < specs.length; i++) {
        const result = compareSortKeys(a.keys[i], b.keys[i], collation);
        if (result) return specs[i].descending ? -result : result;
      }
      if (a.pk || b.pk) {
        const result = compareSortKeys(a.pk, b.pk, collation);
        if (result) return result;
      }
      return a.index - b.index;
    });
    return keyed;
  }

  // A distinct read sorts the stored value: a choice and not its label (live open6 first.choice.no.distinct), a lookup's
  // id and not its name (live open7 distinct.linkLookup).
  const storedOrder = (definition, node, attribute) => {
    if (definition?.options) return { definition: { dataverseType: 'integer' } };
    const type = String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase();
    if (!['lookup', 'owner', 'customer'].includes(type)) return {};
    const idOf = (row) => {
      const value = fieldValue(row, attribute);
      return value?.id ?? value;
    };
    return { definition: { dataverseType: 'primarykey' }, read: idOf };
  };

  // ---- evaluate
  // A Dataverse caller's bin and retained datasources read their own rows; portal retained answers none.
  let inputs;
  if (plan.dataverseIdentity && plan.datasource !== 'default')
    inputs = ctx.datasourceRows?.(plan.datasource, rootMapping.logicalName) ?? [];
  else if (plan.retained) inputs = [];
  else inputs = ctx.readableRows(rootMapping.logicalName, root);
  if (ctx.rootRowFilter) inputs = inputs.filter((row) => ctx.rootRowFilter(row));
  if (parentRow?.whole) {
    const { to } = parentRow.link.attrs;
    const key = joinKey(ctx.gridParent.parentId);
    if (ctx.equalRows) inputs = ctx.equalRows(inputs, to, ctx.gridParent.parentId);
    inputs = inputs.filter((row) => joinKey(fieldValue(row, to)) === key);
  }
  // Only ANDed root GUID equalities can narrow inputs before the complete predicate.
  // Text/numeric/date comparisons are left to the predicate's collation and coercion rules.
  const narrow = (filter) => {
    if ((filter.attrs.type ?? 'and') !== 'and') return;
    for (const condition of filter.children) {
      if (condition.name === 'filter') narrow(condition);
      else if (
        condition.name === 'condition' &&
        condition.attrs.operator === 'eq' &&
        !condition.attrs.entityname &&
        !condition.attrs.valueof &&
        condition.attrs.value != null
      ) {
        const column = condition.attrs.attribute;
        const type = definition(root, column)?.dataverseType;
        if (
          column === rootMapping.idColumn ||
          ['lookup', 'customer', 'owner', 'uniqueidentifier', 'primarykey'].includes(type)
        )
          inputs = ctx.equalRows(inputs, column, condition.attrs.value);
      }
    }
  };
  if (ctx.equalRows) for (const filter of children(root, 'filter')) narrow(filter);
  // Storage order: a distinct bucket answers its first stored row's value, as OData groupby and TDS DISTINCT do. Over the
  // Web API rows are stored in clustered (key) order (live cov3-cross collation-fetchxml-distinct: 'GA' of 'ga', 'GA', 'gá').
  // Only two rows of one bucket are compared by it, so a read whose rows each are a bucket of their own never builds it.
  const storedInputs = inputs;
  let storageOrder = null;
  const storagePosition = (base) => {
    if (!storageOrder) {
      const stored = plan.dataverseWebApi ? clusteredRows(storedInputs, rootMapping.idColumn) : storedInputs;
      storageOrder = new Map(stored.map((row, index) => [row, index]));
    }
    return storageOrder.get(base) ?? Infinity;
  };
  // A flat ordinary query sorts by these same valid primary keys below. Its
  // initial full PK sort cannot change the final order or duplicate-key ties.
  // Keep historical input ordering for joins, aggregates, distinct and malformed
  // legacy IDs, where it participates in selection semantics.
  const finalOrderSuffices =
    !plan.aggregate &&
    !plan.distinct &&
    !plan.links.length &&
    inputs.every(
      (row) =>
        typeof row[rootMapping.idColumn] === 'string' &&
        /^\{?[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\}?$/i.test(row[rootMapping.idColumn]),
    );
  /**
   * The root rows that meet `predicate`, in the order of the primary key. The sort is stable and the predicate reads one row,
   * so leaving rows out before the sort gives the rows and the order that leaving them out after it gives; it sorts fewer
   * rows. Only `rowLocal` parts are tested first, in stored order. What the order of the tests can change is which failing
   * row fails first, so a predicate that throws is given the rows in key order again, where it fails as it always did.
   */
  const rootRows = (predicate, parts) => {
    const items = inputs.map((base) => ({ base, aliases: {} }));
    if (finalOrderSuffices) return predicate ? items.filter(predicate) : items;
    const inKeyOrder = (list) => pkSortBy(list, (item) => item.base[rootMapping.idColumn]);
    if (predicate && parts.every(rowLocal)) {
      let kept;
      try {
        kept = items.filter(predicate);
      } catch {
        kept = null;
      }
      if (kept) return inKeyOrder(kept);
    }
    const sorted = inKeyOrder(items);
    return predicate ? sorted.filter(predicate) : sorted;
  };
  let rows;
  const filters = children(root, 'filter');
  const afterJoin = [];
  const weights = [];
  if (filters.some((filter) => referencesOtherAlias(filter, null))) {
    // Conditions on AND paths constrain every satisfying row. Move root-only
    // expressions as a unit, preserving the alternatives of each OR filter.
    const beforeJoin = [],
      rootParts = [];
    for (const part of filters.flatMap(conjuncts)) {
      const weighed = plan.aggregate ? weighedFilter(part) : null;
      if (weighed) {
        weights.push(weighed.weight);
        for (const link of weighed.links) weighedLinks.add(link);
        continue;
      }
      const predicate = compileFilterPart(part, null);
      if (readsOnlyRootColumns(part)) {
        beforeJoin.push(predicate);
        rootParts.push(part);
      } else afterJoin.push(predicate);
    }
    rows = rootRows(beforeJoin.length ? (row) => beforeJoin.every((predicate) => predicate(row)) : null, rootParts);
  } else {
    const joined = plan.aggregate || ctx.rootHasPermissionLink ? null : joinedHierarchyCondition(root);
    if (joined && joinNarrowsFilter(root, joined))
      ctx.reportHierarchyJoin?.({
        table: rootMapping.logicalName,
        column: joined.attrs.attribute,
        operator: joined.attrs.operator,
      });
    const filtered = joined ? { children: filtersWithJoinedHierarchy(root, joined) } : root;
    const rootFilter = compileFilters(filtered, null);
    rows = rootRows(rootFilter, children(filtered, 'filter'));
  }
  const applyJoinedFilters = (joined) =>
    afterJoin.length ? joined.filter((row) => afterJoin.every((predicate) => predicate(row))) : joined;
  const topByLink = linkKeyedTop();
  const limit = topByLink ? null : earlyLimit();
  let rootOrder;
  if (limit == null) {
    rows = applyJoinedFilters(joinTree(rows, root));
    if (weights.length) rows = repeatWeighed(rows, weights);
  } else {
    // Rows of one root stay together and roots keep the final order, so joining roots
    // in that order and stopping once `limit` rows exist gives the same first rows.
    rootOrder = children(root, 'order')
      .filter((order) => sortable(root, order.attrs.attribute))
      .map((order) => ({
        attribute: order.attrs.attribute,
        descending: bool(order.attrs.descending),
        definition: definition(root, order.attrs.attribute),
        read: readColumn(root, order.attrs.attribute),
      }));
    const keyed = sortedRows(rows, rootOrder, true);
    const collected = [];
    const links = joinedLinks(root);
    for (const { row } of keyed) {
      if (!links.length && !afterJoin.length) collected.push(row);
      else {
        const remaining = afterJoin.length ? Infinity : limit - collected.length;
        const joined = applyJoinedFilters(joinTree([row], root, remaining, links));
        for (const match of joined) {
          collected.push(match);
          if (collected.length >= limit) break;
        }
      }
      if (collected.length >= limit) break;
    }
    rows = collected;
    stats.earlyLimit = limit;
  }
  stats.joinedRows = joinedRows;

  // ---- columns
  const columns = [];
  const hierarchyTrees = new Map();
  const outputKeys = new Map();
  // Repeating an identical <attribute> in the same entity or link-entity
  // selects that column once (exported portal templates do this and render
  // natively); a different column claiming the same name still fails.
  const sameSelection = (a, b) =>
    a.alias === b.alias &&
    a.attribute === b.attribute &&
    a.aliased === b.aliased &&
    a.aggregate === b.aggregate &&
    a.groupby === b.groupby &&
    a.dategrouping === b.dategrouping &&
    a.distinct === b.distinct &&
    a.usertimezone === b.usertimezone;
  const claim = (key, column) => {
    const existing = outputKeys.get(key);
    if (existing) {
      if (sameSelection(existing, column)) return false;
      fail(
        `${key} is not a unique alias. It clashes with an autogenerated alias or user provided alias`,
        400,
        'InvalidFetchXml',
        { innerCode: '0x80041130' },
      );
    }
    outputKeys.set(key, column);
    return true;
  };
  // Over the Web API the named attributes win over <all-attributes/>, and a table that names none holds all its columns
  // when a table linked below it does (live open32 mix.*, mixLinked.*, all.003, links.004).
  const selectsAll = (node) => {
    const stated = children(node, 'all-attributes').length > 0;
    if (!plan.dataverseWebApi || plan.aggregate) return stated;
    if (children(node, 'attribute').length || children(node, 'no-attrs').length) return false;
    return (
      stated ||
      children(node, 'link-entity').some(
        (link) => !SEMI_JOIN_TYPES.has(link.attrs['link-type'] ?? 'inner') && selectsAll(link),
      )
    );
  };
  // A column of an aggregate query is aliased and aggregates or groups; one of another query does neither.
  const assertAggregateColumn = (attribute, column, name) => {
    if (plan.aggregate) {
      if (!attribute.attrs.alias) missingAggregateAlias(attribute.attrs, plan.dataverseWebApi);
      if (!column.groupby && !column.aggregate)
        fail(
          `Attribute ${name} must specify an aggregate function or groupby in an aggregate query.`,
          400,
          'InvalidFetchXml',
        );
    } else if (column.aggregate || column.groupby)
      fail('Aggregate attributes require <fetch aggregate="true">.', 400, 'InvalidFetchXml');
  };
  const collectAttributeColumn = (node, alias, lm, crossApply, attribute, companion = false) => {
    const name = attribute.attrs.name;
    assertStructural(alias, name, 'attribute');
    const columnDefinition = definition(node, name);
    // A cross-applied file column answers only the name of the file (Dataverse Web API, recorded 2026-12-24, two runs).
    if (crossApply && plan.dataverseWebApi && !plan.aggregate && columnDefinition?.dataverseType === 'file') return;
    let aliasKey = name;
    if (alias != null) aliasKey = crossApply ? appliedName(node, name) : `${alias}.${linkedName(node, name)}`;
    const key = attribute.attrs.alias ?? aliasKey;
    const column = {
      key,
      alias,
      entity: lm.logicalName,
      attribute: name,
      aliased: attribute.attrs.alias != null,
      ...(companion ? { companion } : {}),
      aggregate: attribute.attrs.aggregate ?? null,
      groupby: bool(attribute.attrs.groupby),
      // Over the Web API a text column groups by its text whatever date grouping it names (live cov-fetchxml
      // agg.dategrouping-on-text).
      dategrouping:
        plan.dataverseWebApi && fieldKind(columnDefinition) === 'string'
          ? null
          : (attribute.attrs.dategrouping ?? null),
      distinct: bool(attribute.attrs.distinct),
      usertimezone: attribute.attrs.usertimezone == null ? true : bool(attribute.attrs.usertimezone),
      definition: columnDefinition,
      read: readColumn(node, name),
    };
    if (plan.dataverseWebApi && countsChildren(attribute)) {
      column.definition = null;
      column.read = (source) => childCount(ctx.identity, lm.logicalName, name, source[lm.idColumn], hierarchyTrees);
    }
    assertAggregateColumn(attribute, column, name);
    if (claim(key, column)) columns.push(column);
  };
  // Over the Web API the id of an image brings its moment and its address (live open31 fetch.*, linked.*).
  const collectImageParts = (node, alias, lm, crossApply) => {
    const named = children(node, 'attribute').map((attribute) => attribute.attrs.name);
    for (const name of named) {
      // A file brings its name (live q17w mediafetch.attrs.4).
      const file = definition(node, name)?.dataverseType === 'file' && `${name}_name`;
      if (file && !named.includes(file))
        collectAttributeColumn(node, alias, lm, crossApply, { attrs: { name: file } }, true);
      const image = imageOfPart(name, (column) => definition(node, column));
      if (image?.part !== 'id') continue;
      for (const part of ['_timestamp', '_url'])
        if (!named.includes(image.image + part))
          collectAttributeColumn(node, alias, lm, crossApply, { attrs: { name: image.image + part } }, true);
    }
  };
  // Beside the id of the image a linked part is named after both (p.<image>id_<image>_url).
  // The image is too, and the name of a file beside the file (live q17w linkup.cols.image, .file).
  const linkedName = (node, name) => {
    if (!plan.dataverseWebApi || plan.aggregate) return name;
    const partOf = (column) => definition(node, column);
    const image = imageOfPart(name, partOf) ?? (partOf(name)?.dataverseType === 'image' ? { image: name } : null);
    const holder = image ? imageHolder(image) : fileOfName(name, partOf);
    if (!holder) return name;
    return selectsAll(node) || children(node, 'attribute').some((attribute) => attribute.attrs.name === holder)
      ? `${holder}_${name}`
      : name;
  };
  // A cross-applied column goes by its schema name, which the parts of an image and a file have their own form of.
  const appliedName = (node, name) => {
    const partOf = (column) => definition(node, column);
    const image = imageOfPart(name, partOf);
    if (image) return image.image + { id: 'Id', _timestamp: '_Timestamp', _url: '_URL' }[image.part];
    const file = fileOfName(name, partOf);
    if (name === 'transactioncurrencyid') return 'TransactionCurrencyId';
    return file ? `${file}_Name` : (partOf(name)?.schemaName ?? name);
  };
  // Over the Web API a linked money column is read with its currency, as a root one is (live open32 up.009 to up.012).
  const collectLinkCurrency = (node, alias, lm, crossApply) => {
    if (!plan.dataverseWebApi || plan.aggregate) return;
    const attribute = 'transactioncurrencyid';
    const own = columns.filter((column) => column.alias === alias);
    if (!own.some((column) => fieldKind(column.definition) === 'money')) return;
    if (own.some((column) => column.attribute === attribute) || !definition(node, attribute)) return;
    collectAttributeColumn(node, alias, lm, crossApply, { attrs: { name: attribute } });
  };
  const collectColumns = (node, alias) => {
    const type = node === root ? 'inner' : (node.attrs['link-type'] ?? 'inner');
    if (SEMI_JOIN_TYPES.has(type)) return;
    const crossApply = type === 'matchfirstrowusingcrossapply';
    const lm = mappingOf.get(node);
    for (const attribute of children(node, 'attribute')) collectAttributeColumn(node, alias, lm, crossApply, attribute);
    if (plan.dataverseWebApi && !plan.aggregate) collectImageParts(node, alias, lm, crossApply);
    if (alias != null) collectLinkCurrency(node, alias, lm, crossApply);
    for (const link of children(node, 'link-entity')) collectColumns(link, plan.aliasOf.get(link));
  };
  collectColumns(root, null);
  // A direct Dataverse HTTP read also returns a root order column the query doesn't select (live q17 order.1/order.5: an
  // unselected order column is a row property, listed in the context only when the first row has it). top, distinct, an
  // order inside a link-entity and one that names a link leave the order columns out (live q17: 31 rows, open45), and a lookup order, which sorts by the
  // name, adds nothing. A portal's Web API and its Liquid answer the same column (recorded live 2026-12-22, two equal runs);
  // they drop a valid top before this.
  const linkOrders = (node) =>
    children(node, 'link-entity').some((link) => children(link, 'order').length || linkOrders(link));
  const namesLink = children(root, 'order').some((order) => order.attrs.entityname != null);
  if (
    plan.addsOrderColumns &&
    !plan.aggregate &&
    !plan.distinct &&
    plan.top == null &&
    (columns.length || children(root, 'no-attrs').length) &&
    !linkOrders(root) &&
    !namesLink
  )
    for (const order of children(root, 'order')) {
      const name = order.attrs.attribute;
      if (name == null) continue;
      if (columns.some((column) => column.alias == null && column.attribute === name)) continue;
      if (['lookup', 'customer', 'owner'].includes(fieldKind(definition(root, name)))) continue;
      const column = {
        key: name,
        alias: null,
        entity: rootMapping.logicalName,
        attribute: name,
        aliased: false,
        aggregate: null,
        groupby: false,
        dategrouping: null,
        distinct: false,
        usertimezone: true,
        orderAdded: true,
        definition: definition(root, name),
        read: readColumn(root, name),
      };
      if (claim(name, column)) columns.push(column);
    }
  // The portal's Web API answers the name of a file beside the file: x_file_name for x_file of the queried table, also
  // when the attribute has an alias, and after the key of a linked one, d.x_file_x_file_name, or doc_x_file_name with the
  // alias doc (recorded live 2026-12-22, two equal runs). The portal sends a cross-applied link as an inner one, so
  // the names are the same (recorded live 2026-12-24, two runs); one that observed.webApiFetchXmlLinkTypes keeps cross-applied, and a file
  // beside its selected name in a link, are not recorded and keep their answers.
  const collectFileName = (file) => {
    const name = `${file.attribute}_name`;
    const linked = file.alias != null;
    const plainKey = file.key === `${file.alias}.${file.attribute}` && !outputKeys.has(`${file.alias}.${name}`);
    if (linked && !file.aliased && !plainKey) return;
    const key = linked ? `${file.key}_${name}` : name;
    if (outputKeys.has(key)) return;
    const node = aliasNode(file.alias);
    const read = readColumn(node, name);
    const column = {
      ...file,
      key,
      attribute: name,
      aliased: linked && file.aliased,
      fileNameOf: file.attribute,
      definition: definition(node, name) ?? { dataverseType: 'nvarchar' },
      read: (source) => (isEmpty(file.read(source)) ? null : read(source)),
    };
    if (claim(key, column)) columns.push(column);
  };
  if (plan.portalFileNames && !plan.aggregate)
    for (const column of columns.filter((item) => item.definition?.dataverseType === 'file')) collectFileName(column);
  const allAttributeAliases = [];
  const collectAll = (node, alias) => {
    const type = node === root ? 'inner' : (node.attrs['link-type'] ?? 'inner');
    if (SEMI_JOIN_TYPES.has(type)) return;
    if (selectsAll(node)) {
      assertStructural(alias, '*', 'attribute');
      allAttributeAliases.push(alias);
    }
    for (const link of children(node, 'link-entity')) collectAll(link, plan.aliasOf.get(link));
  };
  collectAll(root, null);
  // Selecting only linked attributes over direct HTTP leaves just the
  // implicit root key. Explicit all-attributes still selects the entire root.
  // <no-attrs /> selects only the key there (live q17 attrs.1: the key and the order column).
  const rootAll =
    allAttributeAliases.includes(null) ||
    (!children(root, 'attribute').length &&
      !children(root, 'no-attrs').length &&
      !(plan.dataverseWebApi && columns.length));

  // ---- ordering
  const orderSpecs = [];
  for (const order of children(root, 'order'))
    orderSpecs.push({
      order,
      alias: order.attrs.entityname != null ? resolveEntityName(order.attrs.entityname) : null,
      linked: order.attrs.entityname != null && resolveEntityName(order.attrs.entityname) != null,
    });
  const collectLinkOrders = (node) => {
    for (const link of children(node, 'link-entity')) {
      if (SEMI_JOIN_TYPES.has(link.attrs['link-type'] ?? 'inner')) continue;
      for (const order of children(link, 'order'))
        orderSpecs.push({ order, alias: plan.aliasOf.get(link), linked: true });
      collectLinkOrders(link);
    }
  };
  collectLinkOrders(root);

  const pk = rootMapping.idColumn;
  // A distinct Web API read of every column holds the primary key among them. An entity that names none reads every column
  // unless a link names some (live open6 first.bare.*, open7 distinct.linkLookup.*).
  const everyColumn = (node) =>
    plan.dataverseWebApi &&
    !children(node, 'attribute').length &&
    (children(node, 'all-attributes').length > 0 || !columns.length);
  const hasPagingKey =
    !plan.distinct ||
    everyColumn(root) ||
    columns.some((column) => column.alias == null && column.attribute === pk && !column.aliased);
  const total = { value: 0 };
  let entities,
    keys,
    cookieSupported,
    deferredProjection = false;
  if (plan.aggregate) {
    ({ entities, keys } = aggregateRows());
    cookieSupported = false;
  } else if (rootOrder) {
    // earlyLimit rules out a seek cookie, distinct and linked orders. The rows
    // are already in final order, and only the cookie needs the order metadata.
    entities = rows;
    keys = rows.map((row) => ({ row, specs: rootOrder }));
    cookieSupported = true;
    deferredProjection = true;
  } else {
    const specs = orderSpecs
      .filter(({ order, alias }) => sortable(aliasNode(alias), order.attrs.attribute))
      .map(({ order, alias }) => {
        if (order.attrs.alias && !order.attrs.attribute)
          fail('An order alias is valid only in aggregate queries.', 400, 'InvalidFetchXml');
        const node = aliasNode(alias);
        assertStructural(alias, order.attrs.attribute, 'condition');
        return {
          alias,
          attribute: order.attrs.attribute,
          descending: bool(order.attrs.descending),
          definition: definition(node, order.attrs.attribute),
          read: readColumn(node, order.attrs.attribute),
        };
      });
    // SQL Server sorts a distinct Web API read by its selected columns after its orders (live q17 p.fetch.531).
    const sorts = [...specs];
    if (topByLink)
      sorts.push({
        alias: topByLink.alias,
        descending: false,
        definition: { dataverseType: 'primarykey' },
        read: (source) => source[topByLink.idColumn],
      });
    if (plan.distinct && plan.dataverseWebApi)
      // SQL Server compares no images, so they leave the order alone (live open31 distinct.000).
      for (const column of columns.filter((item) => item.definition?.dataverseType !== 'image'))
        sorts.push({
          ...column,
          descending: false,
          read: column.read ?? readColumn(aliasNode(column.alias), column.attribute),
          ...storedOrder(column.definition, aliasNode(column.alias), column.attribute),
        });
    const keyed = sortedRows(rows, sorts, hasPagingKey, specs);
    // Distinct needs every projected value to form equality buckets. Ordinary
    // pages need only their returned values; copying every off-page payload
    // made a 50-row grid allocate an entire large table again.
    deferredProjection = !plan.distinct;
    let ownBuckets = false;
    if (plan.distinct) {
      // Extra sort columns break ties only. They do not participate in bucket equality or the cursor.
      if (sorts.length !== specs.length) for (const entry of keyed) entry.keys.length = specs.length;
      ownBuckets = eachRowIsItsOwnBucket(keyed);
    }
    if (ownBuckets) {
      // No two rows can share a bucket, so the rows are the result in this order, and only the page is projected.
      entities = keyed.map((entry) => entry.row);
      keys = keyed;
      deferredProjection = true;
    } else if (plan.distinct) {
      // One row per equality bucket, at the bucket's first position in this order, with the value of the bucket's first
      // stored row (the equalityKey contract: the emitted value is the first row's original value).
      const buckets = new Map();
      const position = (item) => storagePosition(item.entry.row.base);
      const candidates = keyed.map((entry) => ({ entity: project(entry.row), entry }));
      const projected = candidates.filter((item) => {
        const signature = JSON.stringify([
          Object.keys(item.entity)
            .sort(/* NOSONAR: preserve default string coercion */)
            .map((key) => [key, canonical(item.entity[key], collation)]),
          item.entry.keys.map((key) =>
            key ? [key.t, key.t === 's' ? foldText(key.v, collation) : equalityKey(key.v)] : null,
          ),
        ]);
        const held = buckets.get(signature);
        if (!held) {
          buckets.set(signature, item);
          return true;
        }
        if (position(item) < position(held))
          Object.assign(held, { entity: item.entity, entry: { ...held.entry, row: item.entry.row } });
        return false;
      });
      entities = projected.map((item) => item.entity);
      keys = projected.map((item) => item.entry);
    } else {
      entities = keyed.map((entry) => entry.row);
      keys = keyed;
    }
    // A distinct cookie cannot identify a row when several projected rows share its root key; the Web API writes it all the
    // same (live open45 *.star.distinctCount).
    cookieSupported =
      hasPagingKey &&
      !specs.some((spec) => spec.alias != null) &&
      // Rows that each are a bucket of their own were told apart by their root keys, which is what this asks.
      (!plan.distinct || plan.dataverseWebApi || ownBuckets || hasUniquePagingKeys(keys));
  }
  total.value = entities.length;

  // ---- paging
  let start = 0,
    end,
    more = false,
    pagingCookie = null;
  // No cookie names the values of an order on a column the caller may not see, and one the caller wrote is no guess of them.
  const concealed = !plan.aggregate && ordersByConcealed(orderSpecs);
  const askedCookie = concealed ? null : plan.pagingCookie;
  if (plan.top != null) end = Math.min(plan.top, entities.length);
  else {
    start = (plan.page - 1) * plan.pageSize;
    // Over the Web API the conversion has already refused a cookie the query reads (fetchxml-native.mjs); one it ignores
    // pages by offset.
    let cookie = null;
    if (askedCookie && plan.dataverseWebApi) {
      try {
        cookie = parsePagingCookie(askedCookie);
      } catch {
        cookie = null;
      }
    } else if (askedCookie) cookie = parsePagingCookie(askedCookie);
    if (cookie && cookieSupported && cookie.page === plan.page - 1 && keys.length) {
      const seek = seekIndex(cookie, keys);
      if (seek != null) start = seek;
    }
    // Queries without cookie support fall back to Dataverse's bounded simple paging.
    const rowLimit = cookieSupported ? entities.length : Math.min(entities.length, FETCH_LIMITS.simplePagingRecords);
    end = Math.min(start + plan.pageSize, rowLimit);
    more = end < rowLimit;
  }
  const pageEntities = deferredProjection ? entities.slice(start, end).map(project) : entities.slice(start, end);
  if (ctx.omitLookupDisplayProjection && !plan.aggregate) {
    const omitted = columns.filter(({ entity, attribute }) => ctx.lookupDisplayField(ctx.mapping(entity), attribute));
    for (const row of pageEntities) for (const { key } of omitted) delete row[key];
  }
  if (plan.dataverseWebApi && plan.aggregate) assertDatePartExtremes(pageEntities);
  if (plan.top == null && cookieSupported && pageEntities.length)
    pagingCookie = concealed ? null : buildCookie(plan.page, keys.slice(start, end));
  else if (plan.dataverseWebApi && plan.aggregate && plan.top == null && orderSpecs.length)
    pagingCookie = aggregatePagingCookie(plan.page, orderSpecs, columns);
  else if (
    ctx.nativePagingCookies &&
    !plan.aggregate &&
    plan.top == null &&
    orderSpecs.some((spec) => spec.alias != null)
  )
    pagingCookie = '';
  else if (ctx.nativePagingCookies && !plan.aggregate && plan.top == null && cookieSupported && !pageEntities.length)
    pagingCookie = '';
  const result = {
    entities: pageEntities,
    more_records: more,
    paging_cookie: pagingCookie,
    total_record_count: plan.returnTotal
      ? Math.min(total.value, plan.totalRecordCountLimit ?? FETCH_LIMITS.totalRecordCount)
      : -1,
    total_record_count_limit_exceeded:
      plan.returnTotal && total.value > (plan.totalRecordCountLimit ?? FETCH_LIMITS.totalRecordCount),
    entity_name: rootMapping.logicalName,
  };
  Object.defineProperty(result, 'columns', {
    value: {
      root: rootMapping.logicalName,
      idColumn: rootMapping.idColumn,
      aggregate: plan.aggregate,
      distinct: plan.distinct,
      allAttributes: rootAll,
      page: plan.page,
      pageSize: plan.pageSize,
      columns: columns.map(({ definition: _definition, read: _read, ...column }) => column),
      aliases: Object.fromEntries(plan.links.map((link) => [plan.aliasOf.get(link), mappingOf.get(link).logicalName])),
      allAttributeAliases,
      ...((plan.dataverseWebApi || plan.profile === 'webapi') && {
        rootLinks: children(root, 'link-entity').map((link) => ({ alias: plan.aliasOf.get(link), to: link.attrs.to })),
      }),
    },
    enumerable: false,
  });
  Object.defineProperty(result, 'diagnostics', { value: plan.diagnostics ?? [], enumerable: false });
  Object.defineProperty(result, 'stats', { value: stats, enumerable: false });
  return result;

  function ordersByConcealed(specs) {
    return specs.some(({ order, alias }) => {
      const table = mappingOf.get(aliasNode(alias));
      return Boolean(table && ctx.concealedColumn?.(table.logicalName, order.attrs.attribute));
    });
  }

  // A date column grouped by a date part reads as that part for every aggregate of the same column, so a min or a max with a
  // value cannot be written as a date (live q17 p.aggregate.46, .57; open5 part.*: not for a null one).
  function assertDatePartExtremes(page) {
    for (const column of columns) {
      if (column.aggregate !== 'min' && column.aggregate !== 'max') continue;
      if (fieldKind(column.definition) !== 'datetime') continue;
      const part = columns.find(
        (other) =>
          other.dategrouping &&
          (other.alias ?? null) === (column.alias ?? null) &&
          other.attribute === column.attribute,
      );
      if (part && page.some((row) => row[column.key] != null))
        fail(
          `The property provided was of type ${part.dategrouping === 'fiscal-period' ? 'System.String' : 'System.Int32'}, when the expected was of type System.DateTime`,
          400,
          'InvalidFetchXml',
          { innerCode: '0x80060888' },
        );
    }
  }

  function copyProjectedAttributes(out, source, prefix = '', node = root) {
    for (const [key, value] of Object.entries(source)) {
      if (isEmpty(value) || key.includes('@')) continue;
      // Every column of a table holds the parts of an image without the image itself (live open31 shape.000, linked.003).
      if (plan.dataverseWebApi && definition(node, key)?.dataverseType === 'image') continue;
      out[`${prefix}${prefix ? linkedName(node, key) : key}`] = copyValue(value);
    }
  }

  function project(row) {
    const out = {};
    const pk = rootMapping.idColumn;
    if (!plan.distinct && row.base[pk] != null) out[pk] = row.base[pk];
    if (rootAll) copyProjectedAttributes(out, row.base);
    for (const alias of allAttributeAliases) {
      if (alias == null) continue;
      copyProjectedAttributes(out, row.aliases[alias] ?? {}, `${alias}.`, aliasNode(alias));
      // Over the Web API every column of a linked table leaves out its row version (live open32 all.*, links.*).
      if (plan.dataverseWebApi) delete out[`${alias}.versionnumber`];
    }
    // Distinct queries don't add the primary key implicitly; an explicitly
    // selected key (attribute element or all-attributes) is an ordinary column.
    for (const column of columns) {
      const value = readSelectedColumn(row, column);
      if (!isEmpty(value)) out[column.key] = copyValue(value);
      else delete out[column.key];
    }
    return out;
  }

  function uniqueAggregateValues(values) {
    const seen = new Set();
    return values.filter((value) => {
      const signature = JSON.stringify(canonical(value, collation));
      if (seen.has(signature)) return false;
      seen.add(signature);
      return true;
    });
  }

  /* NOSONAR */ function calculateAggregate(column, values, rowCount, exact) {
    const numbers = () => values.map((value) => Number(scalar(value))).filter(Number.isFinite);
    switch (column.aggregate) {
      case 'count':
        return rowCount;
      case 'countcolumn':
        return values.length;
      case 'sum':
        return exact ? sumNumeric(values) : numbers().reduce((sum, value) => sum + value, 0);
      case 'avg': {
        const list = numbers();
        if (!list.length) return null;
        const average = list.reduce((sum, value) => sum + value, 0) / list.length;
        const integer = ['int', 'integer', 'bigint'].includes(
          String(column.definition?.dataverseType ?? '').toLowerCase(),
        );
        if (exact) return averageNumeric(values, { integer });
        return integer ? Math.trunc(average) : average;
      }
      case 'min':
      case 'max': {
        if (!values.length) return null;
        const keyed = values.map((value) => ({
          value,
          key: makeSortKey(value, { definition: column.definition, rawChoice: true }),
        }));
        keyed.sort((a, b) => compareSortKeys(a.key, b.key, collation));
        const chosen = column.aggregate === 'min' ? keyed[0].value : keyed.at(-1).value;
        const date = parseDateValue(chosen);
        return typeof chosen === 'string' && date && !date.dateOnly ? isoUtc(date.ms) : copyValue(chosen);
      }
    }
  }

  function aggregateBucket(bucket, groups, aggregates, read) {
    const entity = {};
    const projectGroups = () =>
      groups.forEach((column, index) => {
        if (bucket.values[index] != null)
          entity[column.key] = webApiExtreme(plan, column, copyValue(bucket.values[index]));
      });
    // Direct HTTP writes the aggregate aliases first, then the grouping aliases.
    if (!plan.dataverseWebApi) projectGroups();
    for (const column of aggregates) {
      const source = bucket.clustered ?? bucket.rows;
      let values = source.map((row) => read(row, column)).filter((value) => !isEmpty(value));
      if (column.distinct) values = uniqueAggregateValues(values);
      let value;
      if (bucket.clustered && (column.aggregate === 'sum' || column.aggregate === 'avg'))
        value = clusteredSumOrAverage(column, values);
      else {
        const exact = values.some(isExactNumeric) || ['decimal', 'money'].includes(fieldKind(column.definition));
        value = calculateAggregate(column, values, bucket.rows.length, exact);
        if (column.aggregate === 'min' || column.aggregate === 'max') value = webApiExtreme(plan, column, value);
      }
      value ??= webApiValueless(plan, column);
      if (value != null) entity[column.key] = value;
      markValueless(entity, column, values);
    }
    if (plan.dataverseWebApi) projectGroups();
    return entity;
  }

  // Direct key-only groups with optional counts of the key or primary
  // name follow name order. Sort only already-filtered buckets. The name
  // must never be added to the selected columns or serialized rows.
  function orderKeyGroups(buckets, groups, aggregates) {
    if (
      !plan.dataverseWebApi ||
      plan.datasource !== 'default' ||
      plan.distinct ||
      orderSpecs.length ||
      plan.links.length ||
      groups.length !== 1 ||
      groups[0].attribute !== pk
    )
      return buckets;
    const name = primaryNameColumn(rootMapping);
    if (
      !aggregates.every(
        (column) =>
          ['count', 'countcolumn'].includes(column.aggregate) &&
          !column.distinct &&
          [pk, name].includes(column.attribute),
      ) ||
      ctx.allowAggregateNameOrder?.(name) !== true
    )
      return buckets;
    const field = definition(root, name);
    const keyed = [];
    for (const bucket of buckets) {
      if (bucket.rows.length !== 1) return buckets;
      const label = bucket.rows[0].base[name];
      if (typeof label !== 'string') return buckets;
      keyed.push({ bucket, key: sortKeyOf(label, field) });
    }
    keyed.sort((a, b) => compareSortKeys(a.key, b.key, collation));
    return keyed.map((entry) => entry.bucket);
  }

  function implicitAggregateOrder(groups) {
    // The portal hands the query to Dataverse, whose grouped order it keeps: the Web API (dec17-portal spare-more
    // fetchxml-aggregate, runs a and b: the null group first, then 1, 2, 3) and Liquid (recorded live 2026-12-23, two runs).
    if (!(plan.dataverseWebApi || plan.profile === 'webapi' || plan.liquid) || !groups.length) return;
    // A direct query limited to the root key and primary name follows the
    // primary name when grouped by it. Never read an unprojected name here.
    const name = primaryNameColumn(rootMapping);
    if (!plan.links.length && columns.every((column) => column.attribute === pk || column.attribute === name)) {
      return groups.find((column) => column.attribute === name);
    }
    // A grouping involving the root GUID can depend on other projected
    // columns. Retain its input order unless grouped by a linked scalar.
    const last = groups.at(-1);
    const simple = (column) => ['string', 'integer'].includes(fieldKind(column.definition));
    // Two text or whole number columns order by the second, then the first (live open37).
    if (groups.every(simple) && groups.length === 2) return [last, groups[0]];
    if (last.alias != null && simple(last)) return last;
    if (groups.some((column) => column.alias == null && column.attribute === pk)) return;
    // Otherwise the groups order the result in turn, ascending with nulls first (live q17 aggregate rows: day, month,
    // quarter and fiscal-year groupings, choice and boolean pairs, link-entity columns).
    return groups;
  }

  function sortAggregateRows(out, groups) {
    // A query that is not sent has no order to check.
    if (ctx.noBackendAdmission) return;
    const specs = orderSpecs.map(({ order, alias: table }) => {
      const alias = order.attrs.alias;
      const column =
        (alias && columns.find((item) => item.key === alias)) ||
        (!alias &&
          columns.find(
            (item) => item.groupby && (item.alias ?? null) === table && item.attribute === order.attrs.attribute,
          ));
      if (!column)
        fail(
          'An order element in an aggregate query must reference a groupby or aggregate alias.',
          400,
          'InvalidFetchXml',
        );
      return { column, descending: bool(order.attrs.descending) };
    });
    // One choice group orders by its label, several groups by their stored values (live q17 p.aggregate.1 and .45). Over the
    // Web API an authored order reads labels whatever useraworderby says (live cov-fetchxml agg.useraworderby-choice-group).
    let rawChoice = plan.rawChoiceOrder && !(plan.dataverseWebApi && specs.length);
    if (!specs.length) {
      const implicit = implicitAggregateOrder(groups);
      if (!implicit) return;
      for (const column of [implicit].flat()) specs.push({ column, descending: false });
      if (Array.isArray(implicit) && implicit.length > 1) rawChoice = true;
    } else if (plan.dataverseWebApi && !plan.links.length) addTieGroups(specs, groups);
    out.sort((a, b) => {
      for (const spec of specs) {
        const result = compareSortKeys(
          makeSortKey(a[spec.column.key], {
            definition: spec.column.aggregate || spec.column.dategrouping ? null : spec.column.definition,
            rawChoice,
            lookupName,
          }),
          makeSortKey(b[spec.column.key], {
            definition: spec.column.aggregate || spec.column.dategrouping ? null : spec.column.definition,
            rawChoice,
            lookupName,
          }),
          collation,
        );
        if (result) return spec.descending ? -result : result;
      }
      return 0;
    });
  }

  function aggregateRows() {
    let input = rows;
    const limit = plan.aggregateLimit;
    if (limit != null) input = input.slice(0, limit + 1);
    else if (input.length > (plan.limits?.aggregateRecords ?? FETCH_LIMITS.aggregateRecords))
      fail('AggregateQueryRecordLimit exceeded. Cannot perform this operation.', 400, 'AggregateQueryRecordLimit', {
        innerCode: '0x8004e023',
      });
    const groups = columns.filter((column) => column.groupby);
    const aggregates = columns.filter((column) => column.aggregate);
    const read = readSelectedColumn;
    let fiscal;
    const groupValue = (row, column) => {
      const value = read(row, column);
      if (isEmpty(value)) return null;
      if (column.dategrouping) {
        // fiscal-period and fiscal-year follow the organisation fiscal calendar.
        const fiscalGrouping = /^fiscal-/.test(column.dategrouping); // NOSONAR: preserve regex coercion for caller-supplied plans
        if (fiscalGrouping) fiscal ??= fiscalCalendar(settings);
        const groupIn = (grouping) =>
          dateGroupValue(value, grouping, {
            timeZoneOffsetMinutes: column.usertimezone ? Number(settings.timeZoneOffsetMinutes ?? 0) : 0,
            fiscal: fiscalGrouping ? fiscal : undefined,
          });
        // Dataverse groups a fiscal period within its year: "2026-04" (live q17 r.1.292), for an SDK caller too.
        if ((plan.dataverseWebApi || plan.dataverseIdentity) && column.dategrouping === 'fiscal-period')
          return `${groupIn('fiscal-year')}-${String(groupIn('fiscal-period')).padStart(2, '0')}`;
        return groupIn(column.dategrouping);
      }
      return value;
    };
    const buckets = new Map();
    for (const row of input) {
      const values = groups.map((column) => groupValue(row, column));
      const signature = JSON.stringify(values.map((value) => canonical(value, collation)));
      if (!buckets.has(signature)) buckets.set(signature, { values, rows: [] });
      buckets.get(signature).rows.push(row);
    }
    // An aggregate without a column counts nothing: no row gives no row (recorded 2026-12-24, two runs).
    if (!groups.length && !buckets.size && !plan.noAttributes) buckets.set('[]', { values: [], rows: [] });
    const rootName = primaryNameColumn(rootMapping);
    // Over the Web API a bucket is read in clustered (key) order: a text group shows the last value read, and the sums
    // add in that order (dataverse-aggregates.mjs; live q17 p.aggregate.4 'cafe', 'ALPHA').
    // A semi-join shows the first one and a distinct aggregate the one of its least value (live q17 p.aggregate.14, r.2.956).
    const semiJoined = plan.links.some((link) => SEMI_JOIN_TYPES.has(link.attrs['link-type'] ?? 'inner'));
    const distinct = aggregates.find((column) => column.distinct);
    // A group on the primary name column is read from its index, whose equal names are in key order: it shows the first
    // (live cov3-cross collation-fetchxml-groupby 'GA' of 'ga', 'GA', 'gá').
    const nameIndexed = (column) => column.entity === rootMapping.logicalName && column.attribute === rootName;
    const shownRow = (rows, column) => {
      if (semiJoined) return rows[0];
      if (!distinct) return nameIndexed(column) ? rows[0] : rows.at(-1);
      const keyOf = (row) => makeSortKey(read(row, distinct), { definition: distinct.definition });
      return rows.reduce((least, row) => (compareSortKeys(keyOf(row), keyOf(least), collation) < 0 ? row : least));
    };
    if (plan.dataverseWebApi)
      for (const bucket of buckets.values()) {
        const byKey = clusteredRows(
          bucket.rows.map((row, index) => ({ [pk]: row.base[pk], index })),
          pk,
        );
        bucket.clustered = byKey.map(({ index }) => bucket.rows[index]);
        groups.forEach((column, index) => {
          if (column.dategrouping || fieldKind(column.definition) !== 'string' || !bucket.clustered.length) return;
          bucket.values[index] = groupValue(shownRow(bucket.clustered, column), column);
        });
      }
    const ordered = orderKeyGroups([...buckets.values()], groups, aggregates);
    const out = ordered.map((bucket) => aggregateBucket(bucket, groups, aggregates, read));
    sortAggregateRows(out, groups);
    return { entities: out, keys: [] };
  }

  function compareCookiePosition(item, specs, lastValues, lastPk) {
    let comparison = 0;
    for (let i = 0; i < specs.length && !comparison; i++) {
      const result = compareSortKeys(item.keys[i], lastValues[i], collation);
      comparison = specs[i].descending ? -result : result;
    }
    if (!comparison) comparison = compareSortKeys(item.pk, lastPk, collation);
    return comparison;
  }

  /**
   * Whether no two rows of a distinct read can fall into one equality bucket, so that the bucket pass would keep every row
   * as it is. That is so when all of this holds:
   * - no table selects all its columns, and every selected column reads a stored field (no lookup name, child count or
   *   file name), so that the projection of a row is its selected values and reading them is free of effects;
   * - the root's primary key is among the root's selected columns;
   * - each row's root holds a GUID in that key (text that guidKey reads) which no earlier row holds: the bucket signature
   *   holds that GUID under the key's name, so two signatures differ, and each row has a root row of its own;
   * - the equality key of every selected value and of every order key can be formed (canFormEqualityKey): the bucket pass
   *   fails on a number outside the exact range, and so must this read.
   * Such rows also have the unique paging keys hasUniquePagingKeys asks for.
   */
  function eachRowIsItsOwnBucket(keyed) {
    if (!keyed.length || rootAll || allAttributeAliases.length) return false;
    if (!columns.every((column) => storedReaders.has(column.read))) return false;
    const keyColumn = columns.find((column) => column.alias == null && column.attribute === pk);
    if (!keyColumn) return false;
    const seen = new Set();
    for (const entry of keyed) {
      const key = rootGuid(entry, keyColumn);
      if (key == null || seen.has(key)) return false;
      seen.add(key);
      if (entry.pk != null && entry.pk.t !== 'g') return false;
      if (!formsEqualityKeys(entry)) return false;
    }
    return true;
  }
  // The GUID a row's root holds in the root's primary key, read through the selected key column; null when it holds none.
  function rootGuid(entry, keyColumn) {
    const id = keyColumn.read(entry.row.base);
    if (typeof id !== 'string' || id !== entry.row.base[pk]) return null;
    const guid = guidKey(id);
    // The stored text is its own key in most rows and keeps its hash; a lowered copy would compute one for each row.
    return guid === id ? id : guid;
  }
  // Whether the equality key of every order key and of every selected value of a row can be formed.
  function formsEqualityKeys(entry) {
    for (const key of entry.keys) if (key?.t === 'n' && !canFormEqualityKey(key.v)) return false;
    for (const column of columns) {
      const value = readSelectedColumn(entry.row, column);
      if (!isEmpty(value) && !canFormEqualityKey(value)) return false;
    }
    return true;
  }

  function hasUniquePagingKeys(keyed) {
    const guids = new Set();
    const textKeys = [];
    for (const { pk: key, row } of keyed) {
      const id = row.base[pk];
      if (typeof id !== 'string' || !id || key == null) return false;
      if (key.t === 's') textKeys.push(key);
      else {
        if (key.t !== 'g' || guids.has(key.v)) return false;
        guids.add(key.v);
      }
    }
    // Keep legacy text IDs comparable under the same collation as the cursor.
    const compare = (a, b) => compareSortKeys(a, b, collation);
    textKeys.sort(compare);
    return !textKeys.some((key, index) => index > 0 && compare(textKeys[index - 1], key) === 0);
  }

  function matchesCookieOrder(item, cookie) {
    return item.specs.every((spec) => {
      if (spec.attribute === pk) return true;
      const value = spec.read(item.row.base);
      const entry = cookie.values.get(spec.attribute);
      const empty = entry?.empty || (plan.dataverseWebApi && entry?.blank);
      return entry?.last === cookieValue(value) && Boolean(empty) === (value === '');
    });
  }

  // Adds the key the cookie resumes a spec after to lastValues; false when the page does not resume by the cookie.
  function addCursorKey(lastValues, cookie, keyed, spec, index) {
    const kind = String(spec.definition?.dataverseType ?? '').toLowerCase();
    // Lookup and choice orders sort by name or label. The Web API's cookie carries that text under the label column, and
    // resumes after it when the cursor row is gone (live cov5-fetchxml cookie.choice-order-service-cookie.cursor-deleted-page3,
    // cookie.custom-lookup-order-service-cookie.cursor-deleted-page4); other cookies resume at the page offset.
    if (LABEL_ORDERS.has(kind) || (plan.dataverseWebApi && fieldKind(spec.definition) === 'boolean')) {
      const key = plan.dataverseWebApi ? labelCursorKey(cookie, spec) : null;
      if (key == null || mixesKeyTypes(keyed, index, key)) return false;
      lastValues.push(key);
      return true;
    }
    const entry = cookie.values.get(spec.attribute);
    if (entry?.last == null) return false;
    // An empty last is the null marker (cookieValue(null)) unless the entry says it was an empty text, as the OData skip
    // token reads it (data.mjs cursorValue):
    // makeSortKey(null) orders it first ascending, as compareSortKeys orders every null (keysetPage's compare).
    const key =
      entry.empty || (plan.dataverseWebApi && entry.blank)
        ? makeSortKey('', { definition: spec.definition })
        : cursorSortKey(entry.last, spec.definition, columnSample(keyed, index), timeZoneOffsetMinutes);
    if (mixesKeyTypes(keyed, index, key)) return false;
    lastValues.push(key);
    return true;
  }
  function seekIndex(cookie, keyed) {
    const specs = keyed[0].specs;
    const pkEntry = cookie.values.get(pk);
    if (!pkEntry?.last) return null;
    const lastPk = makeSortKey(pkEntry.last, { definition: { dataverseType: 'primarykey' } });
    const related = keyed.filter((item) => compareSortKeys(item.pk, lastPk, collation) === 0);
    // A join or elastic partition can give several rows the same primary id. The Web API still resumes after that id, so
    // the rest of its rows are skipped (live q17 p.fetch.223).
    if (related.length > 1 && !plan.dataverseWebApi) return null;
    // The existing cursor row supplies the position for label and lookup orders, whose labels are absent from the cookie.
    if (plan.distinct && related.length === 1 && matchesCookieOrder(related[0], cookie))
      return keyed.indexOf(related[0]) + 1;
    const lastValues = [];
    for (const [index, spec] of specs.entries()) if (!addCursorKey(lastValues, cookie, keyed, spec, index)) return null;
    const next = keyed.findIndex((item) => compareCookiePosition(item, specs, lastValues, lastPk) > 0);
    return next === -1 ? keyed.length : next;
  }

  // The Web API names a lookup order by its name column with the record's name, and a null bound by lastnull/firstnull
  // (live q17 p.fetch.6 firstnull, p.fetch.44 owneridname).
  // A choice order is named by its label (live q17-s2, open5 columns.*.choice.count).
  function webApiCookieColumn(spec, lastValue, firstValue) {
    const column = cookieColumnName(spec.attribute, spec.definition);
    const kind = column === spec.attribute ? null : fieldKind(spec.definition);
    // A stored empty text is a bound of its own, last="": as a null it would place the cursor before every such row.
    const isNullBound = (value) => isEmpty(value) && !(value === '' && holdsText(spec.definition));
    const text = (value) => {
      if (kind === 'lookup') return lookupName(value) ?? '';
      if (kind === 'choice' || kind === 'boolean')
        return formattedValue(scalar(value), spec.definition, settings) ?? cookieValue(value);
      return webApiCookieValue(value, spec.definition);
    };
    const bound = (name, value) =>
      isNullBound(value) ? ` ${name}null="1"` : ` ${name}="${xmlEscapeAttribute(text(value))}"`;
    return `<${column}${bound('last', lastValue)}${bound('first', firstValue)} />`;
  }

  function buildCookie(page, keyed) {
    const first = keyed[0],
      last = keyed.at(-1);
    const parts = [];
    // A distinct query that projects the primary key still ends its cookie with it (hosted session F1, DATA-02b: the
    // portal's permission-compiled Liquid queries are distinct, and their cookies list the order columns, then the key).
    const seen = new Set();
    for (const spec of first.specs) {
      if (spec.alias != null || seen.has(spec.attribute) || spec.attribute === pk) continue;
      seen.add(spec.attribute);
      const read = (item) => spec.read(item.row.base);
      if (plan.dataverseWebApi) {
        parts.push(webApiCookieColumn(spec, read(last), read(first)));
        continue;
      }
      parts.push(
        `<${spec.attribute} last="${xmlEscapeAttribute(cookieValue(read(last)))}" first="${xmlEscapeAttribute(cookieValue(read(first)))}"${read(last) === '' ? ' lastempty="1"' : ''} />`,
      );
    }
    parts.push(
      `<${pk} last="${xmlEscapeAttribute(cookieValue(last.row.base[pk]))}" first="${xmlEscapeAttribute(cookieValue(first.row.base[pk]))}" />`,
    );
    return `<cookie page="${page}">${parts.join('')}</cookie>`;
  }
}

// A paged aggregate that orders by its groups names each ordered group's cookie column with no bounds, and no key (live
// cov-fetchxml agg.with-paging); an order of an aggregated value keeps the empty cookie.
function aggregatePagingCookie(page, orderSpecs, columns) {
  const groups = orderSpecs.map(({ order }) => columns.find((item) => item.groupby && item.key === order.attrs.alias));
  if (groups.some((column) => !column)) return null;
  const parts = groups.map(
    (column) => `<${cookieColumnName(column.attribute, column.definition)} lastnull="1" firstnull="1" />`,
  );
  return `<cookie page="${page}">${parts.join('')}</cookie>`;
}

/**
 * The text of the backend for a refused query, from the details of its error. The backend stops counting at the first link
 * over the limit, so the text says the limit and one, not the size of the query.
 */
export function reportedLinkBudget({ countedJoins, setting, limit }) {
  if (setting === 'QueryLinkEntityLimit')
    return `Number of link entity: ${limit + 1} exceed limit ${limit}. isReport=False.`;
  return `Number of link entity: ${countedJoins}, Number of link filter: ${limit + 1 - countedJoins} exceed limit ${limit}. isReport=False.`;
}
/**
 * Whether canonical() answers for a value, without forming the key: it refuses a number whose text has an exponent beyond
 * the exact range (exact-numeric.mjs decimalParts). False also for the values it is not known for.
 */
export function canFormEqualityKey(value) {
  if (value == null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') {
    const size = Math.abs(value);
    return !(size >= 1e129 && size !== Infinity) && !(size > 0 && size < 1e-128);
  }
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.every(canFormEqualityKey);
  if (isExactNumeric(value)) return value.value.length <= 160 && !/e/i.test(value.value);
  const scalarPart = (part) => part == null || ['string', 'number', 'boolean'].includes(typeof part);
  if (own(value, 'id')) return scalarPart(value.id);
  return own(value, 'value') && scalarPart(value.value);
}

// Equality key of a value under the collation: groupby, distinct and countcolumn distinct agree with filter equality.
function canonical(value, collation = 'CI_AI') {
  if (value == null) return null;
  if (isExactNumeric(value)) return equalityKey(value, collation);
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (own(value, 'id')) return ['ref', guidKey(value.id) ?? String(value.id)];
    if (own(value, 'value')) return ['choice', value.value];
    return Object.keys(value)
      .sort(/* NOSONAR: preserve default string coercion */)
      .map((key) => [key, canonical(value[key], collation)]);
  }
  if (Array.isArray(value)) return value.map((item) => canonical(item, collation));
  return equalityKey(value, collation);
}
