// @test-kind observation: recorded 2027-01-01 and 02, two runs on a hosted standard Bootstrap 3 site and two on an enhanced Bootstrap 5 site with 13 pages that hold the searched word; the answers of found results are those of the enhanced site, the others are the same on both
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const SITE = '11111111-1111-4111-8111-111111111112';
const id = (n) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;
const QUERY_SETTING = '+(@Query) _title:(@Query) adx_partialurl:(@Query) -_logicalname:adx_webfile~0.9';
const NOW = Date.parse('2026-03-10T12:00:00Z');
const MAIN =
  '{% block main %}<div class="handlebars-search-container" data-query="{{ settings[\'Search/Query\'] }}"></div>{% endblock %}';

const page = (fields) =>
  Object.entries({ adx_pagetemplateid: 'main', adx_publishingstateid: 'live', adx_isroot: true, ...fields })
    .map(([name, value]) => `${name}: ${JSON.stringify(value)}`)
    .join('\n');
/** A root page and its English content page. */
function pagePair(
  number,
  { title = `Zorbino page ${number}`, copy, modifiedon = '2026-03-10T08:00:00Z', ...fields } = {},
) {
  const shared = {
    adx_name: title,
    adx_title: title,
    adx_partialurl: `lamp-${number}`,
    adx_parentpageid: 'home',
    adx_copy: copy ?? `<p>The zorbino lamp ${number} is green.</p>`,
    modifiedon,
    ...fields,
  };
  return {
    [`portal/P${number}.webpage.yml`]: page({ adx_webpageid: id(number * 2), ...shared }),
    [`portal/P${number}-en.webpage.yml`]: page({
      adx_webpageid: id(number * 2 + 1),
      ...shared,
      adx_isroot: false,
      adx_rootwebpageid: id(number * 2),
      adx_webpagelanguageid: 'en',
    }),
  };
}

async function searchSite(
  t,
  {
    settings = {},
    template = true,
    dataModel = 'enhanced',
    count = 13,
    files = {},
    observed,
    contentPolicyDefaults,
  } = {},
) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-search-answers-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const named = Object.entries({ 'Search/EnableGenerativeAI': 'false', 'Search/Query': QUERY_SETTING, ...settings });
  const all = {
    'portal/website.yml': `adx_websiteid: ${SITE}\nadx_name: Invented search\nadx_defaultlanguage: en`,
    'portal/websitelanguage.yml': '- adx_websitelanguageid: en\n  adx_name: English\n  adx_publishingstate: live',
    'portal/publishingstate.yml':
      '- adx_publishingstateid: live\n  adx_name: Published\n  adx_isvisible: true\n- adx_publishingstateid: draft\n  adx_name: Draft\n  adx_isvisible: false',
    'portal/Home.webpage.yml': page({ adx_webpageid: 'home', adx_name: 'Home', adx_partialurl: '/' }),
    'portal/Search.webpage.yml': page({
      adx_webpageid: 'search',
      adx_name: 'Search',
      adx_title: 'Search',
      adx_partialurl: 'search',
      adx_parentpageid: 'home',
      adx_pagetemplateid: 'search',
    }),
    'portal/Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: main',
    'portal/Search.pagetemplate.yml':
      'adx_pagetemplateid: search\nadx_name: Search\nadx_type: 756150000\nadx_rewriteurl: ~/Pages/Search.aspx\nadx_usewebsiteheaderandfooter: true',
    'portal/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'portal/Main.webtemplate.source.html': '<p>{{ page.title }}</p>',
    'portal/webrole.yml': '- adx_webroleid: member\n  adx_name: Member',
    'portal/sitesetting.yml': named
      .map(([name, value], index) => `- adx_sitesettingid: s${index}\n  adx_name: ${name}\n  adx_value: "${value}"`)
      .join('\n'),
    ...(template
      ? {
          'portal/Faceted.webtemplate.yml': 'adx_webtemplateid: faceted\nadx_name: Faceted Search - Main Template',
          'portal/Faceted.webtemplate.source.html': MAIN,
        }
      : {}),
    ...files,
  };
  for (let number = 1; number <= count; number++) Object.assign(all, pagePair(number));
  for (const [name, content] of Object.entries(all)) {
    const file = path.join(directory, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  const sim = await createSimulator({
    sourceDir: path.join(directory, 'portal'),
    dataModel,
    observed,
    contentPolicyDefaults,
    port: 0,
    watch: false,
    clock: () => NOW,
    initial: {
      version: 1,
      tables: { contact: [{ contactid: id(900), fullname: 'Invented Person' }] },
      settings: { permissionMode: 'enforce' },
    },
  });
  ownedFixture(t).add(() => sim.close());
  const visitor = (roles) => signInHeaders(sim, id(900), { roles });
  const post = async (body, { token = true, headers = visitor([]) } = {}) => {
    const holder = await (await fetch(`${sim.url}/_layout/tokenhtml`, { headers })).text();
    return fetch(`${sim.url}/_services/search/${SITE}`, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        ...(token ? { __RequestVerificationToken: /value="([^"]+)"/.exec(holder)[1] } : {}),
      },
      body: JSON.stringify({ isFacetedSearch: true, pageNumber: 1, query: QUERY_SETTING, ...body }),
    });
  };
  const search = async (body, options) => {
    const response = await post({ parameters: { Query: 'zorbino' }, ...body }, options);
    return { status: response.status, body: await response.json() };
  };
  const html = async (address, headers = visitor([])) => (await fetch(sim.url + address, { headers })).text();
  return { sim, post, search, html, visitor };
}
const SUGGESTION_PATH = `/_services/search/suggestion/${id(950)}`;

const counts = ({ body }) => [body.itemCount, body.approximateTotalHits, body.pageCount, body.postProcessedResultCount];
const facets = ({ body }) =>
  Object.fromEntries(
    body.facetViews.map(({ facetName, facetData }) => [
      facetName,
      facetData.map(({ name, hitCount }) => [name, hitCount]),
    ]),
  );
const DATES = (count) => [
  ['[* TO *]', count],
  ['[20260310 TO 20260310]', count],
  ['[20260303 TO 20260310]', count],
  ['[20260208 TO 20260310]', count],
  ['[20251210 TO 20260310]', count],
  ['[20250911 TO 20260310]', count],
];

test('the search service of an enhanced site finds the web pages and counts them as the hosted one', async (t) => {
  const { sim, search } = await searchSite(t);
  const first = await search({});
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body), [
    'itemCount',
    'approximateTotalHits',
    'pageNumber',
    'pageSize',
    'pageCount',
    'postProcessedResultLimit',
    'enableProgressiveSearch',
    'postProcessedResultCount',
    'searchQuery',
    'items',
    'facetViews',
  ]);
  assert.deepEqual(counts(first), ['26', 26, 3, 11]);
  assert.equal(first.body.items.length, 10);
  const [item] = first.body.items;
  const number = /\d+$/.exec(item.title)[0];
  assert.deepEqual(item, {
    entityID: id(number * 2 + 1),
    entityLogicalName: 'adx_webpage',
    title: `Zorbino page ${number}`,
    fragment: `&hellip;&nbsp;<em class="highlight">Zorbino</em> page ${number} The <em class="highlight">zorbino</em> lamp ${number} is green.&nbsp;&hellip;`,
    resultNumber: 1,
    score: item.score,
    url: `/lamp-${number}/`,
    absoluteUrl: `${sim.url}/lamp-${number}/`,
  });
  assert.deepEqual(facets(first), {
    _logicalname: [
      ['', '26'],
      ['powerpagecomponent', '26'],
    ],
    'modifiedon.date': DATES('26'),
  });
  assert.deepEqual(first.body.facetViews[0].facetData[1], {
    displayName: 'Site Components',
    name: 'powerpagecomponent',
    hitCount: '26',
    labelText: 'Site Components - number of records  : 26',
  });

  const second = await search({ pageNumber: 2 });
  assert.deepEqual(counts(second), ['13', 13, 2, 13]);
  assert.deepEqual(
    second.body.items.map((result) => result.resultNumber),
    [11, 12, 13],
  );
  assert.deepEqual(facets(second), facets(first), 'the facets keep the count of the index');
  const third = await search({ pageNumber: 3 });
  assert.deepEqual([counts(third), third.body.items], [['13', 13, 2, 13], []]);

  // A record type, a rating and a sort option change nothing.
  const constraint = (FacetName, value) => ({ facetConstraints: [{ FacetName, Constraints: [value] }] });
  for (const body of [
    constraint('_logicalname', 'adx_webpage'),
    constraint('_logicalname', 'annotation,adx_webfile'),
    constraint('rating', '4'),
    { sortingOption: 'rating' },
  ])
    assert.deepEqual((await search(body)).body, first.body, JSON.stringify(body));
  // What the main template sends without a Search/Query setting: the same results with other scores.
  const unset = await search({ query: '@(Query)' });
  const titles = ({ body }) => body.items.map((result) => result.title);
  assert.deepEqual([counts(unset), titles(unset), facets(unset)], [counts(first), titles(first), facets(first)]);
  const named = await search({ logicalNames: 'adx_webpage' });
  assert.deepEqual([counts(named), Object.keys(facets(named))], [counts(first), ['modifiedon.date']]);
  assert.deepEqual((await search({ isFacetedSearch: undefined })).body, { ...first.body, facetViews: [] });

  const none = await search({ parameters: { Query: 'absent' } });
  assert.deepEqual([counts(none), none.body.items, 'facetViews' in none.body], [['0', 0, 0, 0], [], false]);
});

test('a search without a query, without the page token or on a site without search answers as the hosted sites', async (t) => {
  for (const dataModel of ['enhanced', 'standard']) {
    const { sim, search, post } = await searchSite(t, { dataModel, count: 1 });
    for (const Query of ['', null]) {
      const { status, body } = await search({ parameters: { Query } });
      assert.equal(status, 200);
      assert.deepEqual([body.itemCount, body.searchQuery, body.items, 'facetViews' in body], [0, Query, [], false]);
    }
    const refused = await post({ parameters: { Query: 'zorbino' } }, { token: false });
    assert.equal(refused.status, 500);
    assert.match(refused.headers.get('content-type'), /^text\/html/);
    const errorPage = await refused.text();
    assert.match(errorPage, /something went wrong \(500\)/);
    assert.doesNotMatch(errorPage, /zorbino/i);
    await sim.store.transact(() => {
      for (const row of sim.store.state.tables.organization) row.isexternalsearchindexenabled = false;
    });
    assert.deepEqual(await search({}), {
      status: 200,
      body: { errorMessage: 'There were no exact matches. Make sure search is enabled for this environment.' },
    });
    const off = await searchSite(t, { dataModel, count: 1, settings: { 'Search/Enabled': 'false' } });
    for (const Query of ['zorbino', null])
      assert.deepEqual(await off.search({ parameters: { Query } }), {
        status: 400,
        body: { errorMessage: 'Keyword search is disabled on site.' },
      });
  }
});

test('the suggestion service answers that suggestions are disabled, with the recorded text', async (t) => {
  for (const dataModel of ['enhanced', 'standard']) {
    const { sim, visitor } = await searchSite(t, { dataModel, count: 1 });
    const headers = visitor([]);
    const holder = await (await fetch(`${sim.url}/_layout/tokenhtml`, { headers })).text();
    const response = await fetch(sim.url + SUGGESTION_PATH, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        __RequestVerificationToken: /value="([^"]+)"/.exec(holder)[1],
      },
      body: JSON.stringify({ query: 'zorbino', logicalNames: '', filter: '' }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(
      await response.text(),
      '{\r\n  "suggestions": [],\r\n  "errorMessage": "Auto suggest is disabled on site."\r\n}',
    );
  }
});

// @test-kind contract: a local safeguard; the recorded requests all carried the page token
test('the suggestion service refuses a request without the page token', async (t) => {
  const { sim, visitor } = await searchSite(t, { count: 1 });
  const response = await fetch(sim.url + SUGGESTION_PATH, { method: 'POST', headers: visitor([]), body: '{}' });
  assert.ok(response.status >= 400, String(response.status));
  assert.doesNotMatch(await response.text(), /Auto suggest/);
});

test('the keyword page writes the search template before the document type', async (t) => {
  const { html, search } = await searchSite(t, { count: 1 });
  const answer = await html('/search/?q=zorbino');
  assert.match(
    answer,
    /\r\n\r\n\r\n<div class="handlebars-search-container" data-query="[^"]+"><\/div>\r\n\r\n\r\n\r\n<!DOCTYPE html>/,
  );
  assert.match(answer, /<div class="container"><div id="searchErrorMessage"><h2><\/h2><\/div><\/div>/);
  assert.doesNotMatch(answer, /pages-search-summary|SearchResults/);
  assert.equal((await search({})).body.facetViews.length, 2);
});

// @test-kind contract: a confined search page needs the local resource client before any authored telemetry loader.
test('faceted search loads the local resource client under the page nonce even with markup before the doctype', async (t) => {
  const { sim } = await searchSite(t, {
    count: 1,
    settings: { 'HTTP/Content-Security-Policy': "script-src 'self' 'nonce'" },
    contentPolicyDefaults: { confinePortalPages: true },
    files: {
      'portal/Tracking.contentsnippet.yml': 'adx_contentsnippetid: tracking\nadx_name: Tracking Code',
      'portal/Tracking.contentsnippet.value.html':
        '<script>const sdk = document.createElement("script"); sdk.src = "https://js.monitor.azure.com/scripts/b/ai.2.min.js"; document.head.append(sdk);</script>',
    },
  });
  const response = await fetch(sim.url + '/search/?q=zorbino');
  const policy = response.headers.get('content-security-policy');
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
  assert.ok(nonce);
  assert.doesNotMatch(policy, /monitor\.azure\.com/);
  const html = await response.text();
  assert.match(html, /handlebars-search-container[^]*?<!DOCTYPE html>/);
  const client = html.match(/<script\b[^>]*src="\/_sim-local\/resources\/client\.js"[^>]*>/g);
  assert.equal(client?.length, 1);
  assert.ok(client[0].includes(`nonce="${nonce}"`));
  assert.ok(html.indexOf(client[0]) < html.indexOf('const sdk ='));
});

test('the server draws the result list without the faceted template or view', async (t) => {
  for (const options of [{ template: false }, { settings: { 'Search/FacetedView': 'false' } }]) {
    const { html, search } = await searchSite(t, options);
    const answer = await html('/search/?q=zorbino&x=1');
    assert.match(answer, /^<!DOCTYPE html>/);
    assert.doesNotMatch(answer, /handlebars-search-container|pages-search-summary/);
    const list = /<div id="ContentContainer_MainContent_SearchResults"[\s\S]*?(?=<div id="searchErrorMessage">)/.exec(
      answer,
    )[0];
    assert.ok(
      list.startsWith(
        '<div id="ContentContainer_MainContent_SearchResults" class="search-results"><div><h2>Results 1 - 10 of 26 for query: <em class="querytext">zorbino</em></h2><ul><li><h3><a title="Zorbino&#32;page&#32;',
      ),
      list,
    );
    assert.equal(list.match(/<p class="fragment">&hellip;&nbsp;/g).length, 10);
    const link = (number, label) => `<li><a href="/search/?q=zorbino&amp;x=1&amp;page=${number}">${label}</a></li>`;
    assert.ok(
      list.endsWith(
        '<ul id="ContentContainer_MainContent_ctl00_SearchResultPager_0" class="pagination"><li class="disabled"><a class="aspNetDisabled">«</a></li><li class="disabled"><a class="aspNetDisabled">‹</a></li><li class="active"><span>1</span></li>' +
          `${link(2, 2)}${link(3, 3)}${link(2, '›')}${link(3, '»')}</ul></div></div>`,
      ),
      list,
    );
    for (const [address, query] of [
      ['/search/?q=absent', 'absent'],
      ['/search/', ''],
    ])
      assert.ok(
        (await html(address)).includes(
          `<h2>There were no exact matches for: <em class="querytext">${query}</em></h2></div></div>`,
        ),
      );
    if (options.settings) assert.deepEqual((await search({})).body.facetViews, []);
  }
});

test('Search/EnableGenerativeAI false is the keyword page whatever the data model or observed.searchPage says', async (t) => {
  for (const dataModel of ['enhanced', 'standard']) {
    const { html } = await searchSite(t, { dataModel, count: 0, observed: { searchPage: 'summary' } });
    assert.match(await html('/search/?q=x'), /handlebars-search-container/);
  }
  const { html } = await searchSite(t, { count: 0, settings: { 'Search/EnableGenerativeAI': 'true' } });
  assert.match(await html('/search/?q=x'), /pages-search-summary/);
});

// @test-kind compatibility: Learn power-pages/configure/search/faceted: the modified date facet filters the results; the boundaries are the days that the recorded facet names
test('a selected period narrows the results by the modified date', async (t) => {
  const files = {
    ...pagePair(21, { modifiedon: '2026-03-04T00:00:00Z' }),
    ...pagePair(22, { modifiedon: '2025-01-01T00:00:00Z' }),
    ...pagePair(23, { modifiedon: null }),
  };
  const { search } = await searchSite(t, { count: 1, files });
  const period = (value) => ({ facetConstraints: [{ FacetName: 'modifiedon.date', Constraints: [value] }] });
  const titles = async (body) => (await search(body)).body.items.map((item) => item.title).sort();
  assert.equal((await titles({})).length, 4);
  assert.equal((await titles(period('[* TO *]'))).length, 4);
  assert.deepEqual(await titles(period('[20260303 TO 20260310]')), ['Zorbino page 1', 'Zorbino page 21']);
  assert.deepEqual(await titles(period('[20260310 TO 20260310]')), ['Zorbino page 1']);
  const view = facets(await search({}))['modifiedon.date'];
  assert.deepEqual(
    view.map(([, count]) => count),
    ['8', '2', '4', '4', '4', '4'],
  );
  assert.equal((await search(period('yesterday'))).status, 400);
});

// @test-kind security: a page that the visitor may not open, or that is not published, appears in no result, count or facet of the search page
test('the search of an enhanced site tells nothing of a page that the visitor may not open', async (t) => {
  const files = {
    ...pagePair(31, { title: 'Zorbino members' }),
    ...pagePair(32, { title: 'Zorbino draft', adx_publishingstateid: 'draft' }),
    'portal/webpagerule.yml': `- adx_webpageaccesscontrolruleid: rule\n  adx_name: Members\n  adx_webpageid: ${id(62)}\n  adx_scope: 1\n  adx_right: 2\n  adx_webpageaccesscontrolrule_webrole:\n    - member`,
  };
  const { search, html, visitor } = await searchSite(t, { count: 1, files });
  const other = await search({});
  assert.deepEqual(
    other.body.items.map((item) => item.title),
    ['Zorbino page 1'],
  );
  assert.deepEqual(
    [other.body.itemCount, facets(other)._logicalname],
    [
      '1',
      [
        ['', '2'],
        ['powerpagecomponent', '2'],
      ],
    ],
  );
  const member = await search({}, { headers: visitor(['Member']) });
  assert.deepEqual(member.body.items.map((item) => item.title).sort(), ['Zorbino members', 'Zorbino page 1']);
  assert.match(await html('/search/?q=zorbino'), /handlebars-search-container/);
});

// @test-kind security: titles, page copies and the query are text in the list that the server draws
test('the result list of the server escapes what it shows', async (t) => {
  const hostile = `<img src=x onerror="ran()"> 'zorbino' & more`;
  const { html, search } = await searchSite(t, {
    template: false,
    count: 0,
    files: pagePair(41, { title: hostile, copy: '<p>zorbino &lt;script&gt;ran()&lt;/script&gt;</p>' }),
  });
  const answer = await html('/search/?q=zorbino');
  assert.match(answer, /of 1 for query/);
  assert.doesNotMatch(answer, /<img src=x|<script>ran\(\)/);
  assert.doesNotMatch((await search({})).body.items[0].fragment, /<(?!\/?em\b)/);
  // The address of a query with an unencoded "<" is refused before the page; a quote reaches it.
  assert.ok((await html(`/search/?q=${encodeURIComponent('"zorb\' & x')}`)).includes('&quot;zorb&#39; &amp; x</em>'));
});
