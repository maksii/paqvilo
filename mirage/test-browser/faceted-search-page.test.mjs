// @test-kind unproven: the page script sends and reads the keys of the platform's page script and fills invented templates in the form of the standard ones; no hosted result list, facet or page list is recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { sharedBrowser } from './shared-browser.mjs';

const browser = sharedBrowser({ headless: true });
const SITE = '77777777-7777-4777-8777-777777777750';
const view = (table, id) =>
  `<savedquery><savedqueryid>{${id}}</savedqueryid><querytype>0</querytype><LocalizedNames><LocalizedName description="Portal Search" languagecode="1033"/></LocalizedNames><fetchxml><fetch><entity name="${table}"><attribute name="x_name"/></entity></fetch></fetchxml><layoutxml><grid><row><cell name="x_name" width="100"/></row></grid></layoutxml></savedquery>`;
const entity = (name) =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${name}s</EntitySetName><attributes><attribute PhysicalName="${name}id"><Name>${name}id</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>`;
const MAIN = `{% block main %}<div class="handlebars-search-container" data-query="+(@Query)">
  <div class="row search-body-container"><div class="loader">Loading</div></div>
  <div class="js-facet-order-definition hidden"><div>_logicalname</div><div>rating</div></div>
  {% include 'Invented Parts' %}</div>{% endblock %}`;
const PARTS = `{% raw %}
<script id="facets-view-body-container" type="text/x-handlebars-template">{{! a comment }}
  {{#if facetViews}}<div class="facets"></div>{{else}}<p id="unfaceted"></p>{{/if}}
  <div class="js-search-body"><div class="search-order"></div><div class="search-results"></div><div class="search-pagination"></div></div></script>
<script id="facets-view-results" type="text/x-handlebars-template">{{#each facetViews}}{{#ifvalue facetName value="_logicalname"}}<ul class="facet-view short-list">
  {{#each facetData}}<li class="control-item {{#if active}}active{{/if}}" tabindex="0" data-facet="{{../facetName}}" data-control-value="{{name}}">{{displayName}}: {{hitCount}}</li>{{/each}}</ul>{{/ifvalue}}{{/each}}</script>
<script id="search-order-select" type="text/x-handlebars-template">{{#if sortingOptions}}<select></select>{{/if}}</script>
<script id="facets-view-pagination" type="text/x-handlebars-template">{{#if needsPagination}}<nav>{{#each pageLinks}}{{#ifvalue this value=../pageNumber}}<b>{{this}}</b>{{else}}<a href="" class="js-go-to-{{this}}" aria-label="{{ stringFormat "Page
 {0}" this}}">{{this}}</a>{{/ifvalue}}{{/each}}</nav>{{/if}}</script>
<script id="search-view-results" type="text/x-handlebars-template">{{#if items}}<h2>{{ stringFormat "{0}-{1} of {2}" firstResultNumber lastResultNumber itemCount }} <em>{{{query}}}</em>{{#if isResetVisible}}<a class="facet-clear-all" tabindex="0">Clear</a>{{/if}}</h2>
  <ol>{{#each items}}<li title="{{title}}">{{{fragment}}}{{#if parent}}<i>{{parent.title}}</i>{{/if}}{{#if url}}<a href="{{url}}">open</a>{{/if}}</li>{{/each}}</ol>{{else}}<h2>Nothing for <em>{{{query}}}</em></h2>{{/if}}</script>
{% endraw %}`;

async function searchSite(t, { main = MAIN, lamps = [], observed, dataModel, pages = 0 } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-faceted-search-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': `adx_websiteid: ${SITE}\nadx_name: Invented search`,
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Search.webpage.yml':
      'adx_webpageid: search\nadx_name: Search\nadx_title: Search\nadx_partialurl: search\nadx_parentpageid: home\nadx_pagetemplateid: search',
    'portal/Search.pagetemplate.yml':
      'adx_pagetemplateid: search\nadx_name: Search\nadx_type: 756150000\nadx_rewriteurl: ~/Pages/Search.aspx\nadx_usewebsiteheaderandfooter: true',
    'portal/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Faceted Search - Main Template',
    'portal/Main.webtemplate.source.html': main,
    'portal/Parts.webtemplate.yml': 'adx_webtemplateid: parts\nadx_name: Invented Parts',
    'portal/Parts.webtemplate.source.html': PARTS,
    'portal/sitesetting.yml':
      '- adx_sitesettingid: s1\n  adx_name: Search/EnableAdditionalEntities\n  adx_value: "true"\n- adx_sitesettingid: s2\n  adx_name: Search/RecordTypeFacetsEntities\n  adx_value: "Lamps:x_lamp"\n- adx_sitesettingid: s3\n  adx_name: Search/EnableGenerativeAI\n  adx_value: "false"',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedSearch</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Entities/x_lamp/Entity.xml': entity('x_lamp'),
    'solution/Entities/x_lamp/SavedQueries/search.xml': view('x_lamp', '77777777-7777-4777-8777-777777777751'),
    'solution/Entities/x_rug/Entity.xml': entity('x_rug'),
    'solution/Entities/x_rug/SavedQueries/search.xml': view('x_rug', '77777777-7777-4777-8777-777777777752'),
  };
  for (let number = 1; number <= pages; number++)
    for (const [suffix, fields] of [
      ['', `adx_webpageid: page-${number}\nadx_isroot: true`],
      ['-en', `adx_webpageid: page-${number}-en\nadx_rootwebpageid: page-${number}\nadx_isroot: false`],
    ])
      files[`portal/Page${number}${suffix}.webpage.yml`] =
        `${fields}\nadx_name: Quillon ${number}\nadx_title: Quillon ${number}\nadx_partialurl: quillon-${number}\nadx_parentpageid: home`;
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(directory, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  const rows = (table, count) =>
    Array.from({ length: count }, (_, index) => ({
      [`${table}id`]: `${table}-${index}`,
      x_name: `Zorbino ${table} ${index}`,
    }));
  const app = await createSimulator({
    sourceDir: path.join(directory, 'portal'),
    solutionRoots: [path.join(directory, 'solution')],
    port: 0,
    watch: false,
    observed,
    dataModel,
    initial: {
      tables: { x_lamp: [...rows('x_lamp', 11), ...lamps], x_rug: rows('x_rug', 2) },
      settings: { permissionMode: 'permissive' },
    },
  });
  ownedFixture(t).add(() => app.close());
  return { app, page: await browser.page(t) };
}

test('the keyword search page lists results, pages and record types and shows its no-result state', async (t) => {
  const { app, page } = await searchSite(t);
  const heading = page.locator('.search-results h2');
  const showing = (text) =>
    page.waitForFunction(
      (wanted) => document.querySelector('.search-results h2')?.textContent.startsWith(wanted),
      text,
    );
  await page.goto(`${app.url}/search/?q=zorbino`);
  await showing('1-10 of 13');
  assert.equal(await page.locator('.search-results li').count(), 10);
  assert.ok((await page.locator('.search-results li em').count()) >= 10, 'the matching word is marked');
  assert.equal(await page.locator('#searchterm.active').innerText(), 'zorbino');
  assert.deepEqual(await page.locator('.control-item').allInnerTexts(), ['All: 13', 'Lamps: 11', 'x_rug: 2']);
  assert.equal(await page.locator('.control-item.active').innerText(), 'All: 13');
  assert.equal(await page.locator('.js-go-to-2').getAttribute('aria-label'), 'Page\n 2');

  await page.locator('.js-go-to-2').click();
  await showing('11-13 of 13');
  assert.equal(await page.locator('.search-pagination b').innerText(), '2');

  await page.locator('.control-item', { hasText: 'Lamps' }).click();
  await showing('1-10 of 11');
  assert.equal(await page.locator('.control-item.active').innerText(), 'Lamps: 11');
  await page.locator('.facet-clear-all').click();
  await showing('1-10 of 13');

  await page.goto(`${app.url}/search/?q=zorbino&logicalNames=x_rug`);
  await showing('1-2 of 2');
  assert.deepEqual(await page.locator('.control-item').allInnerTexts(), ['All: 2', 'x_rug: 2']);

  await page.goto(`${app.url}/search/?q=${encodeURIComponent('nothing &amp; here')}`);
  await showing('Nothing for');
  assert.equal(await heading.innerText(), 'Nothing for nothing &amp; here');
  assert.equal(await page.locator('#searchterm').innerText(), 'nothing &amp; here');
  assert.equal(await page.locator('#unfaceted').count(), 1);
});

// @test-kind observation: recorded 2027-01-01 and 02, two runs on a hosted enhanced Bootstrap 5 site with 13 pages that hold the searched word: the search template is moved behind the error message, page 1 counts 26 results and page 2 corrects to 13
test('the keyword search page of an enhanced site lists its web pages and corrects their number on page 2', async (t) => {
  const { app, page } = await searchSite(t, { dataModel: 'enhanced', pages: 13 });
  const showing = (text) =>
    page.waitForFunction(
      (wanted) => document.querySelector('.search-results h2')?.textContent.startsWith(wanted),
      text,
    );
  await page.goto(`${app.url}/search/?q=quillon`);
  await showing('1-10 of 26');
  assert.equal(await page.locator('#searchErrorMessage + .handlebars-search-container').count(), 1);
  assert.deepEqual(await page.locator('.control-item').allInnerTexts(), ['All: 26', 'Site Components: 26']);
  await page.locator('.js-go-to-2').click();
  await showing('11-13 of 13');
  assert.equal(await page.locator('.search-results li').count(), 3);
});

// @test-kind security: a search request needs the page token and its own origin, as every other local portal service.
test('the search service refuses a request without the page token', async (t) => {
  const { app } = await searchSite(t);
  const response = await fetch(`${app.url}/_services/search/${SITE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ isFacetedSearch: true, parameters: { Query: 'zorbino' } }),
  });
  assert.ok(response.status >= 400, String(response.status));
  assert.doesNotMatch(await response.text(), /Zorbino/);
});

const HOSTILE = `<img src=x onerror="globalThis.ran = true"> 'Quillon' & \`more\``;
// What the page made of hostile values: an element or a handler that ran means that one of them was read as markup.
const injected = (page) =>
  page.evaluate(() => ({
    elements: document.querySelectorAll('.handlebars-search-container img, .breadcrumb img, [onmouseover]').length,
    ran: globalThis.ran ?? false,
  }));
const CLEAN = { elements: 0, ran: false };

// @test-kind security: a stored title is text, also in the fragment that the templates print raw.
test('the keyword search page shows a stored title with markup as text', async (t) => {
  const { app, page } = await searchSite(t, { lamps: [{ x_lampid: 'hostile', x_name: HOSTILE }] });
  await page.goto(`${app.url}/search/?q=quillon`);
  const result = page.locator('.search-results li');
  await result.waitFor();
  assert.equal(await result.getAttribute('title'), HOSTILE);
  assert.equal(await result.innerText(), HOSTILE);
  assert.equal(await result.locator('em').innerText(), 'Quillon');
  assert.deepEqual(await injected(page), CLEAN);
});

// @test-kind security: each value placeholder of a template escapes its value, whatever the service answers and whatever the address holds.
test('the keyword search page escapes the query, titles, addresses and facets of an answer', async (t) => {
  // The setting lets the address through that request validation refuses, so that the page script meets it.
  const { app, page } = await searchSite(t, { observed: { requestValidation: 'diagnostic' } });
  const urls = ['/item" onmouseover="globalThis.ran = true', "javascript:globalThis.ran='clicked'"];
  const items = urls.map((url) => ({ title: HOSTILE, url, fragment: 'a <em>match</em>', parent: { title: HOSTILE } }));
  const facetData = ['All', HOSTILE].map((name) => ({ name, displayName: name, hitCount: 2 }));
  await page.route('**/_services/search/**', (route) =>
    route.fulfill({
      json: {
        items,
        facetViews: [{ facetName: '_logicalname', facetData }],
        itemCount: 2,
        approximateTotalHits: 2,
        pageNumber: 1,
        pageSize: 10,
        pageCount: 1,
      },
    }),
  );
  await page.goto(`${app.url}/search/?${new URLSearchParams({ q: HOSTILE })}`);
  await page.locator('.search-results li').first().waitFor();
  const attributes = (selector, name) =>
    page.locator(selector).evaluateAll((list, attribute) => list.map((item) => item.getAttribute(attribute)), name);
  assert.equal(await page.locator('.search-results h2 em').textContent(), HOSTILE);
  assert.equal(await page.locator('#searchterm').textContent(), HOSTILE);
  assert.deepEqual(await attributes('.search-results li', 'title'), [HOSTILE, HOSTILE]);
  assert.deepEqual(await page.locator('.search-results li i').allTextContents(), [HOSTILE, HOSTILE]);
  // An address stays one attribute. The templates do not judge its scheme, here as on the platform.
  assert.deepEqual(await attributes('.search-results li a', 'href'), urls);
  assert.deepEqual(await attributes('.control-item', 'data-control-value'), ['All', HOSTILE]);
  assert.equal(await page.locator('.control-item').last().textContent(), `${HOSTILE}: 2`);
  assert.equal(await page.locator('.search-results li em').count(), 2, 'the raw placeholder keeps its markup');
  assert.deepEqual(await injected(page), CLEAN);
});

// @test-kind security: the platform compiles the HTML of the template element, so escaped text in a div with the ID of a template stays text; raw placeholders in it print raw, as on the platform, and are not covered here.
test('escaped text in an element with the ID of a search template does not become markup', async (t) => {
  const text = HOSTILE.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  const decoy = `<div id="search-view-results">${text}</div>`;
  const { app, page } = await searchSite(t, { main: MAIN.replace('{% block main %}', `{% block main %}${decoy}`) });
  await page.goto(`${app.url}/search/?q=zorbino`);
  await page.waitForFunction(() => document.querySelector('.search-results')?.textContent.trim());
  assert.equal(await page.locator('.search-results').textContent(), HOSTILE);
  assert.deepEqual(await injected(page), CLEAN);
});
