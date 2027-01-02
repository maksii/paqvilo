// The search of the search page (~/Pages/Search.aspx): POST /_services/search/<website id>, and the list that the server
// draws when the site has no faceted templates. The rows come from portalSearch with the visitor's permissions; their
// order is local. Recorded 2027-01-01 and 02, two runs on a hosted standard Bootstrap 3 site and on an enhanced Bootstrap 5
// site:
// - Both sites: Search/Enabled false is 400 "Keyword search is disabled on site."; a request without a query has an empty
//   answer; an environment without Dataverse search answers 200 with an error message.
// - The enhanced site: the answer of a query (hostedAnswer). The standard site's service failed for every query, so its
//   found results keep the local answer: the keys that the platform's page script reads.
import { antiXssHtmlEncode } from './liquid-dotnet.mjs';
import { siteSetting } from './redirects.mjs';
import { enhancedSite, facetedView, portalSearch, recordTypeFacets, searchDisabled } from './portal-search.mjs';

const RECORD_TYPE_FACET = '_logicalname';
const MODIFIED_FACET = 'modifiedon.date';
const WEB_PAGE = 'adx_webpage';
// The record type of a web page of an enhanced site.
const SITE_COMPONENT = { name: 'powerpagecomponent', displayName: 'Site Components' };
const ALL_RESULTS = 'All';
const PAGE_SIZE = 10;
// What the standard main template sends when the site has no Search/Query setting. It does not hold the @Query
// placeholder, so as a template it would look for the word "query".
const TEMPLATE_WITHOUT_SETTING = '@(Query)';
const refusal = (message, status, code) => Object.assign(new Error(message), { status, code });
const invalid = (message) => refusal(message, 400, 'PORTAL_SEARCH_REQUEST_INVALID');

/** The website id of a search request path, or null. */
export const searchServiceWebsite = (pathname) => /^\/_services\/search\/([^/]+)\/?$/i.exec(pathname)?.[1] ?? null;

/** Whether a path is the suggestion service's. Its last segment is a new id for every request. */
export const isSearchSuggestionPath = (pathname) =>
  /^\/_services\/search\/suggestion\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(pathname);
/**
 * The only recorded answer of the suggestion service, byte for byte: 2027-01-01 and 02, two runs on a hosted standard
 * Bootstrap 3 site and two on an enhanced Bootstrap 5 site. What a site with suggestions answers is not recorded.
 */
export const SEARCH_SUGGESTION_ANSWER =
  '{\r\n  "suggestions": [],\r\n  "errorMessage": "Auto suggest is disabled on site."\r\n}';

const optionalText = (value, name) => {
  if (value == null) return '';
  if (typeof value !== 'string') throw invalid(`${name} must be a string.`);
  return value;
};
const tableNames = (list) =>
  list
    .toLowerCase()
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);

/** The selected values by facet. */
function selectedFacets(constraints) {
  if (constraints == null) return new Map();
  if (!Array.isArray(constraints)) throw invalid('facetConstraints must be an array.');
  const selected = new Map();
  for (const constraint of constraints) {
    if (!Array.isArray(constraint?.Constraints)) throw invalid('Constraints must be an array.');
    const values = constraint.Constraints.map((value) => optionalText(value, 'A facet constraint'));
    selected.set(constraint.FacetName, [...(selected.get(constraint.FacetName) ?? []), ...values]);
  }
  return selected;
}

/** The search of a request body: its query, query template, tables, facets, filter and page. */
function readSearchRequest(body) {
  const page = body.pageNumber ?? 1;
  if (!Number.isSafeInteger(page) || page < 1) throw invalid('pageNumber must be a positive integer.');
  const scope = tableNames(optionalText(body.logicalNames, 'logicalNames'));
  const facets = selectedFacets(body.facetConstraints);
  const selected = (facets.get(RECORD_TYPE_FACET) ?? []).flatMap(tableNames);
  const template = optionalText(body.query, 'query').trim();
  const unset = template === TEMPLATE_WITHOUT_SETTING;
  return {
    faceted: body.isFacetedSearch === true,
    facets,
    query: optionalText(body.parameters?.Query, 'parameters.Query'),
    queryTemplate: unset ? '' : template,
    queryTemplateUnset: unset,
    filter: optionalText(body.filter, 'filter') || null,
    page,
    scope: scope.length ? scope : null,
    selected: selected.length ? selected : null,
  };
}

function recordTypeView(recordTypes, metadata) {
  const option = (name, displayName, hitCount) => ({
    name,
    displayName,
    hitCount,
    labelText: `${displayName} ${hitCount}`,
  });
  const total = recordTypes.reduce((sum, { count }) => sum + count, 0);
  const types = recordTypes.map(({ label, names, count }) =>
    option(names.join(','), metadata?.entities?.[label]?.collectionLabel || label, count),
  );
  return { facetName: RECORD_TYPE_FACET, facetData: [option('', ALL_RESULTS, total), ...types] };
}

const copiesOf = (hits) => hits.reduce((sum, { copies = 1 }) => sum + copies, 0);

const facetOption = (name, displayName, count) => ({
  displayName,
  name,
  hitCount: String(count),
  labelText: `${displayName} - number of records  : ${count}`,
});
const facetViewOf = (facetName, facetData) => ({ facetName, facetDisplayName: facetName, facetData });

function hostedRecordTypes(hits, { portal, metadata }) {
  const pages = hits.filter((hit) => hit.logical_name === WEB_PAGE);
  const others = recordTypeFacets(
    portal,
    hits.filter((hit) => hit.logical_name !== WEB_PAGE),
  );
  return facetViewOf(RECORD_TYPE_FACET, [
    facetOption('', ALL_RESULTS, copiesOf(hits)),
    ...(pages.length ? [facetOption(SITE_COMPONENT.name, SITE_COMPONENT.displayName, copiesOf(pages))] : []),
    ...others.map(({ label, names, count }) =>
      facetOption(names.join(','), metadata?.entities?.[label]?.collectionLabel || label, count),
    ),
  ]);
}

const DAY = 24 * 60 * 60 * 1000;
const MODIFIED_PERIODS = [
  ['Today', 0],
  ['Past Week', 7],
  ['Past Month', 30],
  ['Past 3 Months', 90],
  ['Past 6 Months', 180],
];
// A UTC day as the facet names it: YYYYMMDD; empty without a date.
function dayOf(value) {
  const date = value == null || value === '' ? null : new Date(value);
  return date && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10).replaceAll('-', '') : '';
}
const withinPeriod = (day, from, to) => day !== '' && day >= from && day <= to;

/** The modified date facet. A record whose modification date the sources do not hold counts in "All" only. */
function modifiedView(hits, modifiedDay, now) {
  const today = dayOf(now);
  return facetViewOf(MODIFIED_FACET, [
    facetOption('[* TO *]', ALL_RESULTS, copiesOf(hits)),
    ...MODIFIED_PERIODS.map(([label, days]) => {
      const from = dayOf(now - days * DAY);
      return facetOption(
        `[${from} TO ${today}]`,
        label,
        copiesOf(hits.filter((hit) => withinPeriod(modifiedDay(hit), from, today))),
      );
    }),
  ]);
}

/** The UTC day of a hit's last change: a web page's exported column, else the stored row's. */
function modifiedDays(store) {
  const tables = new Map();
  const rowsOf = (logicalName) => {
    if (!tables.has(logicalName)) {
      const { idColumn } = store.resolveMapping(logicalName);
      tables.set(
        logicalName,
        new Map((store.tableRows?.(logicalName) ?? []).map((row) => [String(row[idColumn]).toLowerCase(), row])),
      );
    }
    return tables.get(logicalName);
  };
  return (hit) =>
    dayOf(hit.logical_name === WEB_PAGE ? hit.modifiedOn : rowsOf(hit.logical_name).get(hit.id)?.modifiedon);
}

/** Whether a day is in one of the selected periods; `[* TO *]` is every record. */
function inSelectedPeriod(day, periods) {
  return periods.some((period) => {
    const [, from, to] = /^\[(\*|\d{8}) TO (\*|\d{8})\]$/.exec(period) ?? [];
    if (!from) throw invalid('A modified date constraint must be a period of days.');
    return (from === '*' && to === '*') || withinPeriod(day, from === '*' ? '' : from, to === '*' ? '9' : to);
  });
}

/**
 * One page of results as the enhanced site counts them: the service reads results until it has one more than the page
 * ends with. Until they run out the total is the index's own, in which a web page counts twice (root page and content
 * page); then it is the number of results read. Recorded for 13 pages: "26" in 3 pages on page 1, "13" in 2 from page 2.
 * On a standard site a result counts once.
 */
function resultPage(hits, page) {
  const wanted = page * PAGE_SIZE + 1;
  const processed = Math.min(wanted, hits.length);
  const total = processed < wanted ? processed : copiesOf(hits);
  const first = (page - 1) * PAGE_SIZE;
  return {
    total,
    processed,
    pageCount: Math.ceil(total / PAGE_SIZE),
    items: hits.slice(first, first + PAGE_SIZE).map((hit, index) => ({ ...hit, number: first + index + 1 })),
  };
}
// portalSearch marks a match with <em> in text it has escaped.
const hostedFragment = (fragment) =>
  fragment ? `&hellip;&nbsp;${fragment.replaceAll('<em>', '<em class="highlight">')}&nbsp;&hellip;` : '';
const noteParent = (result) => (result.parent ? { title: result.parent.title, absoluteUrl: result.parent.url } : null);

/** The keys and values of an enhanced site's answer, in the recorded order. */
function hostedAnswer(hits, { page, query, origin, facetViews }) {
  const { total, processed, pageCount, items } = resultPage(hits, page);
  return {
    itemCount: String(total),
    approximateTotalHits: total,
    pageNumber: page,
    pageSize: PAGE_SIZE,
    pageCount,
    postProcessedResultLimit: 0,
    enableProgressiveSearch: false,
    postProcessedResultCount: processed,
    searchQuery: query,
    items: items.map((result) => ({
      entityID: result.contentPageId ?? result.id,
      entityLogicalName: result.logical_name,
      title: result.title,
      fragment: hostedFragment(result.fragment),
      resultNumber: result.number,
      score: result.score,
      url: result.url,
      absoluteUrl: result.url ? new URL(result.url, origin).href : null,
      ...(result.parent ? { parent: noteParent(result) } : {}),
    })),
    ...(hits.length ? { facetViews } : {}),
  };
}

const unansweredQuery = (body, page) => ({
  itemCount: 0,
  approximateTotalHits: 0,
  pageNumber: page,
  pageSize: PAGE_SIZE,
  pageCount: 0,
  postProcessedResultLimit: 0,
  postProcessedResultCount: 0,
  searchQuery: body.parameters?.Query ?? null,
  enableProgressiveSearch: false,
  items: [],
});

async function enhancedSearchAnswer(request, context) {
  const { faceted, facets, query, queryTemplate, filter, page, scope, selected } = request;
  const found = await searchAvailable({ ...context, query, queryTemplate, filter, includeRecordTypes: true });
  const inScope = scope ? found.hits.filter((hit) => scope.includes(hit.logical_name)) : found.hits;
  const modifiedDay = modifiedDays(context.store);
  const periods = facets.get(MODIFIED_FACET) ?? [];
  // A record type never takes a web page out, whatever it names; a rating has no effect (both recorded).
  const hits = inScope.filter(
    (hit) =>
      (!selected || hit.logical_name === WEB_PAGE || selected.includes(hit.logical_name)) &&
      (!periods.length || inSelectedPeriod(modifiedDay(hit), periods)),
  );
  const facetViews =
    faceted && facetedView(context.portal)
      ? [
          // A request for named tables has no record type facet.
          ...(scope ? [] : [hostedRecordTypes(inScope, context)]),
          modifiedView(inScope, modifiedDay, context.store.clock.now()),
        ]
      : [];
  return hostedAnswer(hits, { page, query, origin: context.origin, facetViews });
}

/** The found results, or the recorded error of an environment without Dataverse search. */
async function searchAvailable(search) {
  const found = await portalSearch(search);
  if (found.unavailable === 'dataverse-search-off')
    throw refusal(
      'There were no exact matches. Make sure search is enabled for this environment.',
      200,
      'PORTAL_SEARCH_ENVIRONMENT_OFF',
    );
  return found;
}

/** The answer of a search request for the visitor of `context` (the portalSearch context and the site's `origin`). */
export async function facetedSearchAnswer(body, context) {
  const { portal } = context;
  if (searchDisabled(portal)) throw refusal('Keyword search is disabled on site.', 400, 'PORTAL_SEARCH_DISABLED');
  const request = readSearchRequest(body);
  const { faceted, facets, query, queryTemplate, queryTemplateUnset, filter, page, scope, selected } = request;
  if (!query.trim()) return unansweredQuery(body, page);
  if (enhancedSite(portal)) return enhancedSearchAnswer(request, context);
  if (!faceted)
    throw refusal('Only the search page request is available locally.', 501, 'PORTAL_SEARCH_REQUEST_UNSUPPORTED');
  if ([...facets.keys()].some((name) => name !== RECORD_TYPE_FACET))
    throw refusal('Only the record type facet is available locally.', 501, 'PORTAL_SEARCH_FACET_UNSUPPORTED');
  if (queryTemplateUnset)
    context.diagnostic?.({
      code: 'PORTAL_SEARCH_QUERY_SETTING_MISSING',
      severity: 'warning',
      component: 'search',
      message:
        'The site has no Search/Query setting. Mirage searches the words of the visitor; what the hosted search of a standard site finds then is not recorded.',
    });
  const tables = selected && scope ? selected.filter((name) => scope.includes(name)) : (selected ?? scope);
  const found = await searchAvailable({
    ...context,
    query,
    queryTemplate,
    filter,
    // A list without a name selects no table.
    logicalNames: tables ? tables.join(',') || ',' : null,
    page,
    pageSize: PAGE_SIZE,
    includeRecordTypes: facetedView(portal),
    recordTypeScope: scope,
  });
  const total = found.approximate_total_hits;
  return {
    items: found.results.map((result) => ({
      entityID: result.id,
      entityLogicalName: result.logical_name,
      title: result.title,
      fragment: result.fragment,
      url: result.url,
      parent: noteParent(result),
      relatedNotes: [],
    })),
    facetViews: found.record_types?.length ? [recordTypeView(found.record_types, context.metadata)] : [],
    sortingOptions: [],
    itemCount: total,
    approximateTotalHits: total,
    pageNumber: found.page,
    pageSize: found.page_size,
    pageCount: Math.ceil(total / found.page_size),
  };
}

const pagerLink = (label, page, href) =>
  page
    ? `<li><a href="${href(page)}">${label}</a></li>`
    : `<li class="disabled"><a class="aspNetDisabled">${label}</a></li>`;

function resultPager(page, pageCount, href) {
  if (pageCount < 2) return '';
  const pages = Array.from({ length: pageCount }, (_, index) => index + 1);
  const numbers = pages.map((number) =>
    number === page ? `<li class="active"><span>${number}</span></li>` : pagerLink(number, number, href),
  );
  const back = page > 1;
  const on = page < pageCount;
  return (
    '<ul id="ContentContainer_MainContent_ctl00_SearchResultPager_0" class="pagination">' +
    pagerLink('«', back && 1, href) +
    pagerLink('‹', back && page - 1, href) +
    numbers.join('') +
    pagerLink('›', on && page + 1, href) +
    pagerLink('»', on && pageCount, href) +
    '</ul>'
  );
}

/**
 * The result list that the server draws in the search page: with Search/FacetedView false, or without the site's faceted
 * main template. Recorded on both sites for a query without a match and for no query, and on the enhanced site for page 1
 * of found results; a standard site and a later page follow the same markup. `url`: the address of the page; its parameters stay in the page links.
 */
export async function renderSearchResultList(url, context) {
  const { portal } = context;
  const address = new URL(url);
  const query = address.searchParams.get('q') ?? '';
  const page = Math.max(1, Math.floor(Number(address.searchParams.get('page'))) || 1);
  const queryTemplate = siteSetting(portal, 'Search/Query') ?? '';
  const logicalNames = address.searchParams.get('logicalNames') || null;
  const found = query.trim()
    ? await portalSearch({ ...context, query, queryTemplate, logicalNames, includeRecordTypes: true })
    : {};
  const { total, items, pageCount } = resultPage(found.hits ?? [], page);
  const queryText = `<em class="querytext">${antiXssHtmlEncode(query)}</em>`;
  const href = (number) => {
    const params = new URLSearchParams(address.searchParams);
    params.delete('page');
    params.append('page', number);
    return antiXssHtmlEncode(`${address.pathname}?${params}`);
  };
  const results = items.map((result) => {
    const title = antiXssHtmlEncode(result.title);
    const link = result.url
      ? `<a title="${title.replaceAll(' ', '&#32;')}" href="${antiXssHtmlEncode(result.url)}">${title}</a>`
      : title;
    return `<li><h3>${link}</h3><p class="fragment">${hostedFragment(result.fragment)}</p><div></div></li>`;
  });
  const list = items.length
    ? `<h2>Results ${items[0].number} - ${items.at(-1).number} of ${total} for query: ${queryText}</h2><ul>${results.join('')}</ul>${resultPager(page, pageCount, href)}`
    : `<h2>There were no exact matches for: ${queryText}</h2>`;
  return `<div id="ContentContainer_MainContent_SearchResults" class="search-results"><div>${list}</div></div>`;
}
