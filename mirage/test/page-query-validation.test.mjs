// @test-kind observation: hosted Power Pages captures of 2026-12-22 (two equal runs; most signed in and signed out): which query values and paths of a page request answer 500 with the site's own error page, and that a parameter name and a form post are not checked; restated on an invented site.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { observedConfig } from '../lib/project-config.mjs';
import { pagePathRefusal, pageQueryRefusal } from '../lib/page-request-validation.mjs';
import { ownedFixture, makeTemporaryDirectory, assertTemporaryDirectory } from '../testing/owned-fixture.mjs';

const observed = { requestValidation: 'aspnet-query', evidence: 'invented-loopback/query-rejection.json' };
const address = (path) => new URL('http://127.0.0.1' + path);

test('a query value with the start of a tag or of a character reference is refused', () => {
  for (const value of ['<a', '<B>', 'a<b', '<!', '</', '<?', '&#', '&#x', '<b>&probe=safe']) {
    const failure = pageQueryRefusal(address('/?probe=' + encodeURIComponent(value)), {});
    assert.equal(failure.status, 500, value);
    assert.equal(failure.code, 'PAGE_QUERY_REQUEST_VALIDATION');
    assert.equal(failure.message.includes(value), false);
  }
  for (const query of ['probe=%u003cb', 'probe=a%U003Cb%u003e', 'x=1&probe=%u003cb'])
    assert.equal(pageQueryRefusal(address('/?' + query), {}).status, 500, query);
  for (const query of ['%u003cb=x', 'probe=%25u003cb', 'probe=%u003c+b', 'probe=%u00', 'probe'])
    assert.equal(pageQueryRefusal(address('/?' + query), {}), null, query);
  for (const value of ['< a', '<', '<1', '&', '&a', '>', '&lt;b&gt;', '%3Cb%3E', '{"key":1}'])
    assert.equal(pageQueryRefusal(address('/?probe=' + encodeURIComponent(value)), {}), null, value);
  assert.equal(pageQueryRefusal(address('/?%3Cb%3E=x'), {}), null, 'a parameter name is not checked');
  assert.equal(pageQueryRefusal(address('/?probe=%3Cb%3E&probe=safe'), {}).status, 500, 'an earlier duplicate');
});

test('a path with a less-than, greater-than or ampersand character is refused', () => {
  for (const path of ['/a%3Cb/', '/a%3E/', '/a%26b/', '/a&b/', '/%3C%201/'])
    assert.equal(pagePathRefusal(address(path), {}).code, 'PAGE_PATH_REQUEST_VALIDATION', path);
  for (const path of ['/', '/a%22b/', '/a%2526b/', '/a%zz/'])
    assert.equal(pagePathRefusal(address(path), {}), null, path);
});

// @test-kind contract: a project can keep rendering such pages with observed.requestValidation: diagnostic.
test('requestValidation diagnostic turns the refusal off', () => {
  const off = { requestValidation: 'diagnostic' };
  assert.equal(pageQueryRefusal(address('/?probe=%3Cb%3E'), off), null);
  assert.equal(pagePathRefusal(address('/a%26b/'), off), null);
});

// @test-kind contract: an observed setting names its evidence and one of its known values.
test('query validation configuration requires a known mode', () => {
  assert.equal(observedConfig(observed).requestValidation, 'aspnet-query');
  assert.doesNotThrow(() => observedConfig({ requestValidation: 'aspnet-query' }));
  assert.throws(() => observedConfig({ requestValidation: 'all-input', evidence: 'invented' }), /requestValidation/);
});

async function start(t, { extraFiles, ...options } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-query-validation-'));
  ownedFixture(t).remove(async () => {
    const physical = await assertTemporaryDirectory(directory, { directChild: true });
    await fs.rm(physical, { recursive: true, force: true });
  });
  const files = {
    'website.yml': 'adx_websiteid: query-site\nadx_name: Invented query site',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: template',
    'page-templates/Template.pagetemplate.yml':
      'adx_pagetemplateid: template\nadx_name: Template\nadx_webtemplateid: source\nadx_usewebsiteheaderandfooter: false',
    'web-templates/source/Source.webtemplate.yml': 'adx_webtemplateid: source\nadx_name: Source',
    'web-templates/source/Source.webtemplate.source.html': 'PAGE-LIQUID-RENDERED:[{{ request.params.probe | escape }}]',
    'web-files/a&b.txt.webfile.yml':
      'adx_webfileid: ampersand\nadx_name: a&b.txt\nadx_partialurl: a&b.txt\nadx_parentpageid: home',
    'web-files/a&b.txt': 'WEB-FILE',
    'web-files/plain.txt.webfile.yml':
      'adx_webfileid: plain\nadx_name: plain.txt\nadx_partialurl: plain.txt\nadx_parentpageid: home',
    'web-files/plain.txt': 'WEB-FILE',
    'sitesetting.yml':
      "- adx_name: Webapi/validationwidget/enabled\n  adx_value: 'true'\n- adx_name: Webapi/validationwidget/fields\n  adx_value: 'title'",
    'Entry.basicform.yml':
      'adx_entityformid: entry\nadx_name: Entry\nadx_entityname: validationwidget\nadx_mode: 100000000',
    ...extraFiles,
  };
  for (const [relative, body] of Object.entries(files)) {
    const file = path.join(directory, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  const simulator = await createSimulator({
    sourceDir: directory,
    watch: false,
    ...options,
    initial: {
      mappings: {
        validationwidget: {
          entitySet: 'validationwidgets',
          idColumn: 'validationwidgetid',
          nameColumn: 'title',
          fields: { title: { dataverseType: 'nvarchar', maxLength: 1000 } },
        },
      },
      tables: { validationwidget: [] },
      settings: { permissionMode: 'permissive' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identityScope: 'configured',
        identity: { id: 'invented-local-persona', roles: [] },
        live: {},
        endpoints: [],
        componentSchemas: { entry: { entity: 'validationwidget', fields: [{ name: 'title', required: true }] } },
      },
    },
  });
  ownedFixture(t).add(() => simulator.close());
  return simulator;
}

test('a refused address answers the error page of the site before Liquid runs', async (t) => {
  const app = await start(t);
  for (const path of [
    '/?probe=%3Cb%3Eowned%3C%2Fb%3E',
    '/?probe=left%3Cright',
    '/?probe=%3Cb%3Efirst&probe=safe',
    '/?probe=%u003cb',
    '/own%26ed/',
    '/own%3Ced',
  ]) {
    const response = await fetch(app.url + path);
    assert.equal(response.status, 500, path);
    const body = await response.text();
    assert.match(body, /<title>We're sorry, but something went wrong \(500\)<\/title>/);
    assert.match(body, /Error ID # \[[0-9a-f-]{36}\]/);
    assert.doesNotMatch(body, /PAGE-LIQUID-RENDERED|owned|own&|left</);
  }
  assert.equal((await fetch(app.url + '/?%u003cb=name')).status, 200);
  const safe = await fetch(app.url + '/?probe=a%26b%22c&%3Cb%3E=name');
  assert.equal(safe.status, 200);
  assert.match(await safe.text(), /PAGE-LIQUID-RENDERED:\[a&amp;b&quot;c\]/);
  const { diagnostics } = await (
    await fetch(app.url + '/_sim/api/diagnostics', { headers: { 'x-sim-csrf': app.csrf } })
  ).json();
  const codes = new Set(diagnostics.map((item) => item.code));
  assert.ok(codes.has('PAGE_QUERY_REQUEST_VALIDATION') && codes.has('PAGE_PATH_REQUEST_VALIDATION'));
});

// @test-kind observation: recorded 2026-12-22, two runs: GET and HEAD of a page that does not exist, on a site with a Page Not Found page
test('a missing page answers a refused query with 500 instead of its Page Not Found page', async (t) => {
  const app = await start(t, {
    extraFiles: {
      'web-pages/missing/Missing.webpage.yml':
        'adx_webpageid: missing\nadx_name: Page Not Found\nadx_partialurl: page-not-found\nadx_parentpageid: home\nadx_pagetemplateid: template',
      'sitemarker.yml': '- adx_sitemarkerid: marker\n  adx_name: Page Not Found\n  adx_pageid: missing',
    },
  });
  for (const [query, status] of [
    ['', 404],
    ['?probe=safe', 404],
    ['?probe=%3Cb', 500],
  ])
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(app.url + '/no-such-page/' + query, { method });
      const body = await response.text();
      assert.equal(response.status, status, method + query);
      if (method === 'HEAD') assert.equal(body, '', query);
      if (status === 500) {
        assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8', method);
        assert.equal(body.includes("<title>We're sorry, but something went wrong (500)</title>"), method === 'GET');
      }
    }
});

test('a refused path answers 500 also where a web file has it', async (t) => {
  const app = await start(t);
  for (const path of ['/a%26b.txt', '/a&b.txt']) {
    const response = await fetch(app.url + path);
    assert.equal(response.status, 500, path);
    assert.doesNotMatch(await response.text(), /WEB-FILE/);
  }
  const plain = await fetch(app.url + '/plain.txt?probe=%3Cb%3E');
  assert.deepEqual([plain.status, await plain.text()], [200, 'WEB-FILE'], 'the query of a web file is not checked');
});

test('HEAD answers a refused address like GET', async (t) => {
  const app = await start(t);
  for (const [path, status] of [
    ['/?probe=%3Cb%3E', 500],
    ['/own%26ed/', 500],
    ['/a%26b.txt', 500],
    ['/?probe=safe', 200],
  ]) {
    const response = await fetch(app.url + path, { method: 'HEAD' });
    assert.deepEqual([response.status, await response.text()], [status, ''], path);
  }
});

// @test-kind contract: the recording covers page requests only, so the portal Web API keeps accepting markup in JSON and filters.
test('the refusal does not scan Web API JSON or filters', async (t) => {
  const app = await start(t);
  const title = '<b>API-only string</b><script>invented()</script>';
  const created = await fetch(app.url + '/_api/validationwidgets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
    body: JSON.stringify({ title }),
  });
  assert.equal(created.status, 204);
  const filtered = await fetch(
    app.url + '/_api/validationwidgets?$select=title&$filter=' + encodeURIComponent("contains(title,'<b>')"),
    { headers: { __RequestVerificationToken: app.csrf } },
  );
  assert.equal(filtered.status, 200, await filtered.clone().text());
  assert.equal((await filtered.json()).value[0].title, title);
});

// @test-kind observation: hosted Power Pages captures of 2026-12-22 (two equal runs, GET, signed in): a less-than, greater-than or ampersand character in the path of a portal Web API read answers the same 500 page, in the place of the table, below a table and in a key, while a query value or name with markup does not meet that rule
test('a refused character in the path of a Web API read answers the error page of the site', async (t) => {
  const app = await start(t);
  const read = (route) => fetch(app.url + '/_api/' + route);
  for (const route of [
    '%3Cscript',
    '%3Ca%3E',
    'a%26b',
    '%26%2360%3B',
    'validationwidgets/%3Ca%3E',
    'validationwidgets/a%26b',
    "validationwidgets(title='%3Ca')",
  ]) {
    const response = await read(route);
    assert.equal(response.status, 500, route);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8', route);
    assert.match(await response.text(), /<title>We're sorry, but something went wrong \(500\)<\/title>/, route);
  }
  // The query string reaches the Web API, which refuses the unknown name itself (recorded in two later sessions).
  for (const [query, name] of [
    ['x=%3Cscript%3E', 'x'],
    ['x=a%26%2360%3B', 'x'],
    ['%3Ca=1', '<a'],
  ]) {
    const response = await read(`validationwidgets?$select=title&$top=1&${query}`);
    assert.equal(response.status, 400, query);
    assert.deepEqual((await response.json()).error, {
      code: '9004010B',
      message: `The ${name} query parameter is not supported`,
    });
  }
  assert.equal((await read('nosuchwidgets')).headers.get('content-type').startsWith('application/json'), true);
});

// @test-kind observation: recorded 2026-12-24 on a hosted site, two runs: a write with & or < in its address answers the 500 page also without the request token and also before the table name
test('the path rule reaches a Web API write before the token and before the table name', async (t) => {
  const app = await start(t);
  const write = (route, headers = {}) =>
    fetch(app.url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
  for (const response of [
    await write('/_api/%26b', { __RequestVerificationToken: app.csrf }),
    await write('/_api/a%26b'),
  ]) {
    assert.equal(response.status, 500);
    assert.equal(response.headers.get('content-type').startsWith('text/html'), true);
  }
});

test('query validation leaves page POST rendering and native form submission unchecked', async (t) => {
  const app = await start(t);
  const query = '?probe=%3Cb%3Eowned%3C%2Fb%3E';
  const postedPage = await fetch(app.url + '/' + query, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'unused=synthetic',
  });
  assert.equal(postedPage.status, 200);
  assert.match(await postedPage.text(), /PAGE-LIQUID-RENDERED:\[&lt;b&gt;owned&lt;\/b&gt;\]/);
  assert.equal((await fetch(app.url + '/' + query)).status, 500);

  const submitted = await fetch(app.url + '/__sim/forms/entityform/entry/submit' + query, {
    method: 'POST',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
    body: JSON.stringify({ values: { title: 'Accepted form write' }, pageUrl: '/' + query }),
  });
  assert.equal(submitted.status, 201, await submitted.clone().text());
  const result = await submitted.json();
  const rows = app.store.snapshot().tables.validationwidget;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].validationwidgetid, result.recordId);
  assert.equal(rows[0].title, 'Accepted form write');
});
