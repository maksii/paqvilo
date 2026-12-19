// The query options of the routes that read no table rows: single values, counts, writes, and the metadata sets with their
// segments. The service reads the options each of them has a use for and refuses or ignores the others.
// Evidence: the option runs of 2026-12-17 (open25 *, open26 *).
import { DataError } from './data-error.mjs';

const refused = (message, status = 400, details = {}) =>
  new DataError(message, status, 'UnsupportedQuery', { innerCode: '0x80060888', ...details });
export const redactedOption = () => refused('The query parameter [REDACTED] is not supported');
const unsupported = (name) =>
  new DataError(`The "${name}" query parameter isn't supported.`, 501, 'UnsupportedQueryFunction');

const buildStack = (reason) =>
  [
    `The provided query options are not valid: System.ArgumentException: ${reason}`,
    '   at Microsoft.AspNet.OData.Query.SelectExpandQueryOption..ctor(String select, String expand, ODataQueryContext context, ODataQueryOptionParser queryOptionParser)',
    '   at Microsoft.AspNet.OData.Query.ODataQueryOptions.BuildQueryOptions(IDictionary`2 queryParameters)',
    '   at Microsoft.AspNet.OData.Query.ODataQueryOptions.Initialize(ODataQueryContext context)',
    '   at Microsoft.Crm.Extensibility.ODataV4.Edm.EdmExtensions.GetQueryOptions(HttpRequestMessage request, IEdmType edmType, IEdmModel edmModel)',
  ].join('\r\n');
/** The service answers the exception text of the query option it fails to build, its stack included. */
export const EMPTY_SELECT = buildStack("'select' and 'expand' cannot be both null or empty.");

/** A $select or $expand without a text, and one of a value that has no properties (`type`, its Edm name). */
export function assertSelectExpandText(params, type = null) {
  if (!params.has('$select') && !params.has('$expand')) return;
  if (!params.get('$select') && !params.get('$expand')) throw refused(EMPTY_SELECT);
  if (type)
    throw refused(
      buildStack(`The type '${type}' is not a structured type. Only structured types support $select and $expand.`),
    );
}

export const STORED_QUERIES = ['fetchXml', 'fetchxml', 'savedQuery', 'userQuery'];
export const namesStoredQuery = (params) => STORED_QUERIES.some((name) => params.has(name));
const BESIDE_STORED = new Set([
  ...STORED_QUERIES,
  ...'$select $top $orderby $filter $skiptoken $expand $count api-version partitionId feedRangeId'.split(' '),
]);
const storedQueryAlone = (details = {}) =>
  refused(
    'Only $select,$top,$orderby,$filter,$skiptoken,$expand,$count,api-version,partitionId,feedRangeId query options are supported when a SavedQuery, UserQuery, or FetchXml parameter is provided',
    400,
    details,
  );
/**
 * A stored query goes with a fixed list of other options. Below one row (a property, a function bound to the row) the refusal
 * has no nosniff; a count and a collection have it (live open26 twoValue.*, open25 access.029-.031 against count.029-.031,
 * cov-odata-query views.savedQuery.skip).
 */
export function assertBesideStoredQuery(params, details) {
  if (namesStoredQuery(params) && [...params.keys()].some((name) => !BESIDE_STORED.has(name)))
    throw storedQueryAlone(details === undefined ? { nosniff: false } : details);
}

/**
 * Beside FetchXML a collection refuses the other system query options, with nosniff; the options without a $ are read as
 * on any collection (live cov2-fetchxml combo.apply-beside-fetch).
 */
export function assertSystemOptionsBesideFetch(params) {
  if ([...params.keys()].some((name) => name.startsWith('$') && name !== '$skip' && !BESIDE_STORED.has(name)))
    throw storedQueryAlone();
}

/** `$search` or `$levels`, whichever the query names first (live open26 two.039, two.166, open20 pair.032). */
const searchOrLevels = (params) => [...params.keys()].find((name) => name === '$search' || name === '$levels');
/** Refuse `$search` and `$levels`: the first one named for a set, both alike below a row (`segment`). */
export function assertSearchOrLevels(params, { segment = false } = {}) {
  const name = searchOrLevels(params);
  if (name) throw segment ? redactedOption() : unsupported(name);
}
/**
 * The options `$count` reads before those of a collection: it is a path, which no stored query has. Below a row
 * (`segment`) the service knows neither `$search` nor `$levels` (live open26 linked.009, .011).
 */
export function assertCountOptions(params, { segment = false } = {}) {
  assertSearchOrLevels(params, { segment });
  if (namesStoredQuery(params)) throw storedQueryAlone();
}

function assertCountText(params) {
  const count = params.get('$count');
  if (count != null && !/^(?:true|false)$/.test(count)) throw refused(`'${count}' is not a valid count option.`);
}

const missingProperty = (name, type) =>
  refused(`Could not find a property named '${name}' on type 'Microsoft.Dynamics.CRM.${type}'.`);
// A declared property that leads nowhere is no navigation (live open43 managed.set.expandLabel).
const notNavigation = (name, type) =>
  refused(
    `Property '${name}' on type 'Microsoft.Dynamics.CRM.${type}' is not a navigation property or complex property. Only navigation properties can be expanded.`,
  );
const notOn = (name, type, status = 400) =>
  refused(`The query parameter ${name} is not supported on ${type}`, status, status === 405 ? { httpStatus: 405 } : {});

// Every set takes these; the tables and the relationships refuse any other name.
const METADATA_OPTIONS = new Set(
  '$select $expand $filter $count tag api-version partitionId feedRangeId LabelLanguages'.split(' '),
);
const DERIVED_TYPE = /^Microsoft\.Dynamics\.CRM\.\w+AttributeMetadata$/;
const DERIVED_PATH = /\bMicrosoft\.Dynamics\.CRM\.\w+AttributeMetadata\/\w/;
const FILTER_WORDS = new Set('and or not eq ne gt ge lt le in has null true false'.split(' '));
/** The properties a metadata filter names, in order; texts, numbers, ids and enumeration types are none. */
function filteredNames(text) {
  const bare = text
    .replace(/(?<![\w.])[\w.]*'(?:[^']|'')*'/g, ' ')
    .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, ' ');
  // A parameter name of a function call (PropertyName=...) is no property (live cov-operations md-filter-crm-in).
  return [...bare.matchAll(/[A-Za-z_]\w*(?:[./]\w+)*(?=(\s*[(:=])?)/g)]
    .filter(([name, call]) => !call && !FILTER_WORDS.has(name) && !name.includes('.'))
    .map(([name]) => name.split('/')[0]);
}
const namesOf = (text) =>
  (text ?? '')
    .replace(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g, '')
    .split(',')
    .map((name) => name.trim().split('/')[0])
    .filter(Boolean);

/**
 * The options of a metadata read, in the order the service checks them.
 * `form` is 'set' or 'item' for a metadata set and one of its rows, 'segment' or 'segmentItem' below a table, 'value' for one
 * property and 'complex' for a list of values without an identity. `type` is the CRM type the options are read on, `properties`
 * its names and `navigations` what it can expand.
 */
export function assertMetadataOptions(url, { set, form, type, properties, navigations, edmType }) {
  const params = url.searchParams;
  if (form === 'complex') {
    if (url.search) throw refused('query parameters not supported on complex type.');
    return;
  }
  // A set or a segment list refuses a stored query with nosniff, one item or value without (live open26 typedOne.029, property.029).
  const stored = () => {
    if (namesStoredQuery(params))
      throw refused('Custom Query options are not supported on Metadata entities', 400, {
        innerCode: '0x80040216',
        ...(form === 'set' || form === 'segment' ? {} : { nosniff: false }),
      });
  };
  // The choices of a column: the whole of them, or none of their own.
  if (form === 'choices') return assertSelectExpandText(params);
  if (form === 'value') {
    assertSelectExpandText(params, edmType);
    return stored();
  }
  // Choices and managed properties take any option name (live open43 managed.*.custom).
  const choices = set === 'GlobalOptionSetDefinitions' || set === 'ManagedPropertyDefinitions';
  const list = form === 'set';
  if (list) assertListTokens(params, stored);
  assertSelectExpandText(params);
  assertOptionNames(url, { set, form, type, list, choices });
  assertNamedProperties(params, { type, properties, navigations });
  if (!list) stored();
  if (form === 'set' || form === 'segment') assertCountText(params);
  // One kind of relationship has no query for a star.
  if (type === 'OneToManyRelationshipMetadata') assertRelationshipStar(params, { form, list });
}
/** The checks of a whole metadata set before its $select and $expand: search, levels, a stored query and the tokens. */
function assertListTokens(params, stored) {
  assertSearchOrLevels(params);
  stored();
  if (params.has('$skiptoken')) throw refused('Malformed XML', 400, { innerCode: '0x80040201' });
  if (params.has('$deltatoken'))
    throw new DataError(
      "Unable to cast object of type 'Microsoft.Crm.Metadata.XrmMetadataEntityMetadata' to type 'Microsoft.Crm.Metadata.EntityMetadata'.",
      500,
      'InternalServerError',
      { innerCode: '0x0' },
    );
}
/** Refuse a $filter where the form takes none, and an option a table or relationship read does not know. */
function assertOptionNames(url, { set, form, type, list, choices }) {
  const params = url.searchParams;
  if (params.has('$filter')) {
    if (form === 'item') throw notOn('$filter', type);
    if (list && choices) throw notOn('$filter', set, 405);
  }
  if ((list || form === 'item') && !choices) assertKnownOptions(url);
}
/** A table or relationship read refuses an option it does not know, and one without a name. */
function assertKnownOptions(url) {
  for (const name of url.searchParams.keys())
    if (!METADATA_OPTIONS.has(name) && !name.startsWith('@')) throw redactedOption();
  if (url.search && namesNothing(url)) throw redactedOption();
}
/** Refuse a property the $expand, $select or $filter names that the type does not have. */
function assertNamedProperties(params, { type, properties, navigations }) {
  const known = (name) => name === '*' || !properties.size || properties.has(name);
  // A path through a derived type binds, but nothing evaluates it (live open33 choice.008, .009).
  if (namesOf(params.get('$expand')).some((name) => DERIVED_TYPE.test(name)))
    throw new DataError('Object reference not set to an instance of an object.', 500, 'InternalServerError', {
      innerCode: '0x0',
    });
  for (const name of namesOf(params.get('$expand'))) {
    if (name === '*' || navigations.has(name)) continue;
    throw properties.has(name) ? notNavigation(name, type) : missingProperty(name, type);
  }
  for (const name of namesOf(params.get('$select'))) if (!known(name)) throw missingProperty(name, type);
  // A lambda is refused before its variable is read as a property (live cov-operations md-filter-lambda).
  const lambda = /\/(any|all)\s*\(/i.exec((params.get('$filter') ?? '').replace(/'(?:[^']|'')*'/g, ' '));
  if (lambda)
    throw refused(`The query node ${lambda[1][0].toUpperCase()}${lambda[1].slice(1).toLowerCase()} is not supported`);
  for (const name of filteredNames(params.get('$filter') ?? '')) if (!known(name)) throw missingProperty(name, type);
  if (DERIVED_PATH.test((params.get('$filter') ?? '').replace(/'(?:[^']|'')*'/g, ' ')))
    throw refused('Unable to evaluate query', 400, { innerCode: '0x80044183' });
}
/** One-to-many relationships have no query for a star. */
function assertRelationshipStar(params, { form, list }) {
  if (list && params.get('$expand') === '*')
    throw new DataError('Object reference not set to an instance of an object.', 500, 'InternalServerError', {
      innerCode: '0x0',
    });
  if ((list || form === 'segment') && (params.get('$select') === '*' || params.get('$expand') === '*'))
    throw refused('Unable to evaluate query', 400, { innerCode: '0x80044183' });
}
/** An option without a name: `?=1`, or an empty part between two `&`. */
const namesNothing = (url) =>
  url.search
    .slice(1)
    .split('&')
    .some((part) => /^(?:=|$)/.test(part));
