// @test-kind observation: paqvilo-developer webapi-contract-parity dec17-portal round 13 recordings on the spare site (r13-spare-count-paging-a-1797727205024 and r13-spare-count-paging-b-1797727311372, the same answers in both runs), each answer cited at its test; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const R = (n) => `0dec1920-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VISITOR = R(9);
const SHELF = R(50);
const PAGE = { Prefer: 'odata.include-annotations="OData.Community.Display.V1.FormattedValue",odata.maxpagesize=2' };
const FORMATTED = { Prefer: 'odata.include-annotations="OData.Community.Display.V1.FormattedValue"' };

const BASE_OBSERVED = {
  webApiReadResponse: 'jsonnet-indented',
  webApiWriteResponse: 'portal-empty-204',
  webApiAntiForgery: 'decryption-401',
  evidence: 'Invented loopback fixture for the dec17-portal round 13 recordings.',
};

function settingsYaml() {
  return [
    ['Webapi/x_jar/enabled', 'true'],
    ['Webapi/x_jar/fields', 'x_label,x_rank'],
    ['Webapi/x_shelf/enabled', 'true'],
    ['Webapi/x_shelf/fields', 'x_title'],
  ]
    .map(([name, value], index) => `- adx_sitesettingid: ${R(200 + index)}\n  adx_name: ${name}\n  adx_value: ${value}`)
    .join('\n');
}

const jar = (n) => ({ x_jarid: R(n), x_label: `Jar ${n}`, x_rank: n });

// A JSON.NET portal with five jars and a shelf with a file column the Web API does not list; every grant is Global.
async function jarSite(t, observed = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-r13-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), `adx_websiteid: ${R(100)}\nadx_name: Jars`);
  await fs.writeFile(path.join(dir, 'sitesetting.yml'), settingsYaml());
  const operations = ['read', 'create', 'update', 'delete'];
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: dir,
      stateFile: path.join(dir, 'state.json'),
      watch: false,
      observed: { ...BASE_OBSERVED, ...observed },
      initial: {
        version: 1,
        mappings: {
          x_jar: {
            entitySet: 'x_jars',
            idColumn: 'x_jarid',
            nameColumn: 'x_label',
            fields: { x_label: { dataverseType: 'nvarchar' }, x_rank: { dataverseType: 'int' } },
          },
          x_shelf: {
            entitySet: 'x_shelves',
            idColumn: 'x_shelfid',
            nameColumn: 'x_title',
            fields: { x_title: { dataverseType: 'nvarchar' }, x_sheet: { dataverseType: 'file' } },
          },
        },
        tables: {
          x_jar: [1, 2, 3, 4, 5].map(jar),
          x_shelf: [{ x_shelfid: SHELF, x_title: 'Shelf' }],
          contact: [{ contactid: VISITOR, fullname: 'Invented Visitor' }],
        },
        permissions: [
          { id: 'x_jar', entity: 'x_jar', scope: 'global', roles: ['Member'], operations },
          { id: 'x_shelf', entity: 'x_shelf', scope: 'global', roles: ['Member'], operations },
        ],
        settings: { permissionMode: 'enforce' },
        simulator: { mode: 'local', pageMode: 'local', live: { origin: null }, endpoints: [] },
      },
    }),
  );
  const { cookie } = signInHeaders(app, VISITOR, { roles: ['Member'] });
  const call = async (route, { method = 'GET', headers = {}, body, bytes } = {}) => {
    const response = await fetch(new URL(route, app.url), {
      method,
      headers: {
        cookie,
        Accept: 'application/json',
        __RequestVerificationToken: app.csrf,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(bytes === undefined ? {} : { body: bytes }),
    });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
  return { app, cookie, call };
}

// Follows every @odata.nextLink with the same headers until a page has none (at most eight pages).
async function walk(call, route, headers) {
  const pages = [await call(route, { headers })];
  while (pages.at(-1).json['@odata.nextLink'] && pages.length < 8)
    pages.push(await call(pages.at(-1).json['@odata.nextLink'], { headers }));
  return pages;
}
const labels = (pages) => pages.map((page) => page.json.value.map((row) => row.x_label));
const counts = (pages) => pages.map((page) => page.json['@odata.count']);

test('a Global read without $filter or $top is paged by odata.maxpagesize on a site observed so', async (t) => {
  // collection-p1 to -p6: $select, $orderby and $count=true with maxpagesize 2 answered pages of two with the whole
  // count on every page, each next link keeping the query and adding $skiptoken, and the last page no next link (as
  // spare-more2-a-1797640261018 and -b-1797640448536 maxpagesize-unfiltered-global).
  const { call } = await jarSite(t, { webApiGlobalPaging: 'maxpagesize' });
  const pages = await walk(call, '/_api/x_jars?$select=x_label,x_rank&$orderby=x_label&$count=true', PAGE);
  assert.deepEqual(labels(pages), [['Jar 1', 'Jar 2'], ['Jar 3', 'Jar 4'], ['Jar 5']]);
  assert.deepEqual(counts(pages), [5, 5, 5]);
  const link = new URL(pages[0].json['@odata.nextLink']);
  assert.equal(link.searchParams.get('$select'), 'x_label,x_rank');
  assert.equal(link.searchParams.get('$orderby'), 'x_label');
  assert.equal(link.searchParams.get('$count'), 'true');
  assert.ok(link.searchParams.get('$skiptoken'));
  assert.equal(pages[0].json.value[0]['x_rank@OData.Community.Display.V1.FormattedValue'], '1');
  // filter-top-p1 and -p2: $top=3 bounds the whole walk (two rows, then one, no next link); the count stays the total.
  const top = await walk(call, '/_api/x_jars?$select=x_label&$orderby=x_label&$count=true&$top=3', PAGE);
  assert.deepEqual(labels(top), [['Jar 1', 'Jar 2'], ['Jar 3']]);
  assert.deepEqual(counts(top), [5, 5]);
  // Without the observation the Global read answers every row (pcf-parity summary-F, webapi-hosted-f1-observation).
  const { call: plain } = await jarSite(t);
  assert.deepEqual(labels(await walk(plain, '/_api/x_jars?$select=x_label&$orderby=x_label', PAGE)), [
    ['Jar 1', 'Jar 2', 'Jar 3', 'Jar 4', 'Jar 5'],
  ]);
});

test('the read cache answers a repeated URL without the page size with the first page', async (t) => {
  // collection-unpaged and filter-unpaged: the URL of collection-p1 and filter-p1 read again with the annotations
  // preference only answered their first page of two and its next link.
  const { call } = await jarSite(t, { webApiGlobalPaging: 'maxpagesize', webApiReadCache: { seconds: 195 } });
  const route = '/_api/x_jars?$select=x_label&$orderby=x_label&$count=true';
  const first = await call(route, { headers: PAGE });
  const again = await call(route, { headers: FORMATTED });
  assert.deepEqual(again.json, first.json);
  assert.equal(again.json.value.length, 2);
  assert.ok(again.json['@odata.nextLink']);
});

test('FetchXML returntotalrecordcount answers @odata.count; $count=true with a page size fails', async (t) => {
  const { call } = await jarSite(t, { webApiGlobalPaging: 'maxpagesize' });
  const fetch = (attributes) =>
    `/_api/x_jars?fetchXml=${encodeURIComponent(`<fetch${attributes}><entity name="x_jar"><attribute name="x_label"/><order attribute="x_label"/></entity></fetch>`)}`;
  // fetchxml-paging-p1: count="2" page="1" returntotalrecordcount="true" answered two rows with @odata.count 5.
  const counted = await call(fetch(' count="2" page="1" returntotalrecordcount="true"'), { headers: FORMATTED });
  assert.equal(counted.status, 200);
  assert.equal(counted.json['@odata.count'], 5);
  assert.deepEqual(
    counted.json.value.map((row) => row.x_label),
    ['Jar 1', 'Jar 2'],
  );
  // fetchxml-p1: a <fetch> without count, $count=true and odata.maxpagesize=2 answered 500 9004010A.
  const paged = await call(fetch('') + '&$count=true', { headers: PAGE });
  assert.equal(paged.status, 500);
  assert.equal(paged.json.error.code, '9004010A');
  assert.equal((await call(fetch('') + '&$count=true', { headers: FORMATTED })).status, 200);
});

test('a token issued to another browser is accepted on a read and refused on a write', async (t) => {
  // read-request-token: GETs with no, a malformed, an empty and another session's token answered 200; the PATCH with
  // the other session's token answered 401 90040107 "Request validation failed : The anti-forgery cookie token and form
  // field token do not match.".
  const { app, cookie } = await jarSite(t);
  const other = await fetch(app.url + '/_layout/tokenhtml', { headers: { 'sec-fetch-site': 'same-origin' } });
  const stale = /value="([^"]+)"/.exec(await other.text())[1];
  const browser = async (route, token, init = {}) => {
    const response = await fetch(app.url + route, {
      ...init,
      headers: {
        cookie,
        'sec-fetch-site': 'same-origin',
        Accept: 'application/json',
        'content-type': 'application/json',
        ...(token === undefined ? {} : { __RequestVerificationToken: token }),
      },
    });
    return { status: response.status, json: await response.json().catch(() => null) };
  };
  for (const token of [undefined, 'not-a-token', '', stale])
    assert.equal((await browser('/_api/x_jars?$select=x_label', token)).status, 200, String(token));
  const refused = await browser(`/_api/x_jars(${R(1)})`, stale, {
    method: 'PATCH',
    body: JSON.stringify({ x_rank: 11 }),
  });
  assert.deepEqual(refused, {
    status: 401,
    json: {
      error: {
        code: '90040107',
        message: 'Request validation failed : The anti-forgery cookie token and form field token do not match.',
      },
    },
  });
});

test('an unlisted file column is refused before its If-Match; a delete of the empty column answers 204', async (t) => {
  // file-if-match: PUT and PATCH with If-Match * or a stale tag, and the $value reads, answered 403 90040101 naming the
  // column; DELETE with a stale tag, with * and without one answered 204.
  const { call } = await jarSite(t);
  const column = `/_api/x_shelves(${SHELF})/x_sheet`;
  const bytes = Buffer.from('Invented sheet');
  for (const [method, ifMatch] of [
    ['PUT', '*'],
    ['PATCH', '*'],
    ['PUT', 'W/"1"'],
    ['PATCH', 'W/"1"'],
  ]) {
    const answer = await call(column, {
      method,
      bytes,
      headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'sheet.txt', 'If-Match': ifMatch },
    });
    assert.equal(answer.status, 403, `${method} ${ifMatch}`);
    assert.equal(answer.json.error.message, 'Attribute x_sheet in table x_shelf is not enabled for Web Api.');
  }
  for (const ifMatch of ['W/"1"', '*', undefined])
    assert.equal(
      (await call(column, { method: 'DELETE', headers: ifMatch ? { 'If-Match': ifMatch } : {} })).status,
      204,
      String(ifMatch),
    );
});
