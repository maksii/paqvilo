// @test-kind observation: paqvilo-developer webapi-contract-parity dec17-portal round 14 recordings on the spare site (r14-spare-nextlink-prefer-a-1797728866012 and r14-spare-nextlink-prefer-b-1797729001291, the same answers in both runs), each answer cited at its test; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const R = (n) => `0dec1921-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VISITOR = R(9);
const SIZE = (n) => ({ Prefer: `odata.maxpagesize=${n}` });
const FORMATTED = { Prefer: 'odata.include-annotations="OData.Community.Display.V1.FormattedValue"' };
const OBSERVED = {
  webApiReadResponse: 'jsonnet-indented',
  webApiPagingCursor: 'keyset',
  evidence: 'Invented loopback fixture for the dec17-portal round 14 recordings.',
};

function settingsYaml() {
  return [
    ['Webapi/x_cup/enabled', 'true'],
    ['Webapi/x_cup/fields', 'x_label,x_rank'],
    ['Webapi/x_plate/enabled', 'true'],
    ['Webapi/x_plate/fields', 'x_title'],
  ]
    .map(([name, value], index) => `- adx_sitesettingid: ${R(200 + index)}\n  adx_name: ${name}\n  adx_value: ${value}`)
    .join('\n');
}

const cup = (n) => ({ x_cupid: R(n), x_label: `Cup ${n}`, x_rank: n });

// A JSON.NET portal with seven cups and three plates under Global grants, paged by the keyset cursor.
async function cupSite(t, observed = {}, cups = [1, 2, 3, 4, 5, 6, 7].map(cup)) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-r14-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), `adx_websiteid: ${R(100)}\nadx_name: Cups`);
  await fs.writeFile(path.join(dir, 'sitesetting.yml'), settingsYaml());
  const operations = ['read', 'create', 'update', 'delete'];
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: dir,
      stateFile: path.join(dir, 'state.json'),
      watch: false,
      observed: { ...OBSERVED, ...observed },
      initial: {
        version: 1,
        mappings: {
          x_cup: {
            entitySet: 'x_cups',
            idColumn: 'x_cupid',
            nameColumn: 'x_label',
            fields: { x_label: { dataverseType: 'nvarchar' }, x_rank: { dataverseType: 'int' } },
          },
          x_plate: {
            entitySet: 'x_plates',
            idColumn: 'x_plateid',
            nameColumn: 'x_title',
            fields: { x_title: { dataverseType: 'nvarchar' } },
          },
        },
        tables: {
          x_cup: cups,
          x_plate: [1, 2, 3].map((n) => ({ x_plateid: R(50 + n), x_title: `Plate ${n}` })),
          contact: [{ contactid: VISITOR, fullname: 'Invented Visitor' }],
        },
        permissions: [
          { id: 'x_cup', entity: 'x_cup', scope: 'global', roles: ['Member'], operations },
          { id: 'x_plate', entity: 'x_plate', scope: 'global', roles: ['Member'], operations },
        ],
        settings: { permissionMode: 'enforce' },
        simulator: { mode: 'local', pageMode: 'local', live: { origin: null }, endpoints: [] },
      },
    }),
  );
  const { cookie } = signInHeaders(app, VISITOR, { roles: ['Member'] });
  return async (route, { method = 'GET', headers = {} } = {}) => {
    const response = await fetch(new URL(route, app.url), {
      method,
      headers: { cookie, Accept: 'application/json', __RequestVerificationToken: app.csrf, ...headers },
    });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
}

const LIST = "/_api/x_cups?$select=x_label,x_rank&$filter=startswith(x_label,'Cup')&$orderby=x_label";
const labels = (answer) => answer.json.value.map((row) => row.x_label.slice(4));
const link = (answer) => {
  const next = new URL(answer.json['@odata.nextLink']);
  return next.pathname + next.search;
};
// Follows every next link with `headers` (at most eight pages); the rows of each page.
async function walk(call, first, headers) {
  const pages = [];
  let answer = first;
  while (answer.json['@odata.nextLink'] && pages.length < 8) {
    answer = await call(link(answer), { headers });
    pages.push(labels(answer));
  }
  return pages;
}

test('a followed next link is paged by its own Prefer, not the first page size', async (t) => {
  // nextlink-prefer: after a first page of two, the same Prefer answered pages of two; no Prefer, maxpagesize=5000
  // and the annotations preference alone answered the five rows left without a next link; maxpagesize=1 pages of one.
  const call = await cupSite(t);
  const first = await call(LIST, { headers: SIZE(2) });
  assert.deepEqual(labels(first), ['1', '2']);
  assert.deepEqual(await walk(call, first, SIZE(2)), [['3', '4'], ['5', '6'], ['7']]);
  for (const headers of [{}, SIZE(5000), FORMATTED])
    assert.deepEqual(await walk(call, first, headers), [['3', '4', '5', '6', '7']], JSON.stringify(headers));
  assert.deepEqual(await walk(call, first, SIZE(1)), [['3'], ['4'], ['5'], ['6'], ['7']]);
  // nextlink-twice: the same link read twice answers the same page.
  const again = await call(link(first), { headers: SIZE(2) });
  assert.deepEqual(again.json, (await call(link(first), { headers: SIZE(2) })).json);
});

test('the paging cookie resumes after its row under the options it is sent with', async (t) => {
  // nextlink-changed: $top=3 appended to the link answered the one row left of three; the token under a $filter that
  // excludes the first page's last row answered the rows after it; under $orderby desc the row before it.
  const call = await cupSite(t);
  const first = await call(LIST, { headers: SIZE(2) });
  const top = await call(link(first) + '&$top=3', { headers: SIZE(2) });
  assert.deepEqual(labels(top), ['3']);
  assert.equal(top.json['@odata.nextLink'], undefined);
  const token = new URL(first.json['@odata.nextLink']).searchParams.get('$skiptoken');
  const narrowed = await call(
    `/_api/x_cups?$select=x_label,x_rank&$filter=x_rank gt 2&$orderby=x_label&$skiptoken=${encodeURIComponent(token)}`,
    { headers: SIZE(2) },
  );
  assert.equal(narrowed.status, 200, JSON.stringify(narrowed.json));
  assert.deepEqual(labels(narrowed), ['3', '4']);
  const reversed = await call(
    `/_api/x_cups?$select=x_label,x_rank&$filter=startswith(x_label,'Cup')&$orderby=x_label desc&$skiptoken=${encodeURIComponent(token)}`,
    { headers: SIZE(2) },
  );
  assert.deepEqual(labels(reversed), ['1']);
});

// @test-kind contract: a keyset page without $orderby continues in primary key order even when its last row leaves the result.
test('an implicit primary key cursor survives filtering out or deleting the last row', async (t) => {
  const call = await cupSite(t);
  const first = await call('/_api/x_cups?$select=x_label&$filter=x_rank gt 0', { headers: SIZE(2) });
  assert.deepEqual(labels(first), ['1', '2']);
  const narrowed = new URL(first.json['@odata.nextLink']);
  narrowed.searchParams.set('$filter', 'x_rank gt 2');
  const second = await call(narrowed.pathname + narrowed.search, { headers: SIZE(2) });
  assert.deepEqual(labels(second), ['3', '4']);
  assert.equal((await call(`/_api/x_cups(${R(2)})`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(await walk(call, first, SIZE(2)), [['3', '4'], ['5', '6'], ['7']]);
});

// @test-kind contract: an empty text order key stays distinct from null after its row leaves the result.
test('a keyset cursor at an empty string survives filtering out the last row in either direction', async (t) => {
  const cups = ['', '', null, null, 'A', 'B', 'C'].map((x_label, index) => ({ ...cup(index + 1), x_label }));
  const call = await cupSite(t, {}, cups);
  const ranks = (answer) => answer.json.value.map((row) => row.x_rank);
  for (const [direction, before, after] of [
    ['asc', [3, 4, 1, 2], [5, 6, 7]],
    ['desc', [7, 6, 5, 1], [2, 3, 4]],
  ]) {
    const first = await call(`/_api/x_cups?$select=x_rank,x_label&$filter=x_rank gt 0&$orderby=x_label ${direction}`, {
      headers: SIZE(4),
    });
    assert.deepEqual(ranks(first), before, direction);
    const next = new URL(first.json['@odata.nextLink']);
    next.searchParams.set('$filter', `x_rank ne ${before.at(-1)}`);
    const second = await call(next.pathname + next.search, { headers: SIZE(4) });
    assert.deepEqual(ranks(second), after, direction);
    assert.equal(second.json['@odata.nextLink'], undefined);
  }
});

test('a deleted next-page row is skipped and another table refuses the token', async (t) => {
  // nextlink-after-delete: with the third row deleted, the link followed without Prefer answered the four rows after it.
  const call = await cupSite(t);
  const first = await call(LIST, { headers: SIZE(2) });
  assert.equal((await call(`/_api/x_cups(${R(3)})`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(await walk(call, first, {}), [['4', '5', '6', '7']]);
  // skiptoken-other-collection: the token on another table answered 400 9004010D cdscode 0x80041103, with and without
  // the first page's Prefer.
  const token = encodeURIComponent(new URL(first.json['@odata.nextLink']).searchParams.get('$skiptoken'));
  for (const headers of [SIZE(2), {}]) {
    const refused = await call(`/_api/x_plates?$select=x_title&$orderby=x_title&$skiptoken=${token}`, { headers });
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.json, {
      error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x80041103' },
    });
  }
});

test('the read cache answers a continuation repeated without Prefer with its first answer', async (t) => {
  // nextlink-prefer:cached-none-p2 and nextlink-twice:third-none: the control walk's link read again without Prefer
  // answered its page of two with a next link.
  const call = await cupSite(t, { webApiReadCache: { seconds: 195 } });
  const first = await call(LIST, { headers: SIZE(2) });
  const paged = await call(link(first), { headers: SIZE(2) });
  const repeated = await call(link(first));
  assert.deepEqual(repeated.json, paged.json);
  assert.deepEqual(labels(repeated), ['3', '4']);
});

test('a FetchXML read is paged by odata.maxpagesize with its paging cookie and no next link', async (t) => {
  // fetchxml-prefer: <fetch> without count read with maxpagesize=2 answered two of five rows, the paging cookie and
  // morerecords true, and no @odata.nextLink.
  const call = await cupSite(t);
  const xml = '<fetch><entity name="x_cup"><attribute name="x_label"/><order attribute="x_label"/></entity></fetch>';
  const page = await call(`/_api/x_cups?fetchXml=${encodeURIComponent(xml)}`, { headers: SIZE(2) });
  assert.equal(page.status, 200);
  assert.deepEqual(labels(page), ['1', '2']);
  assert.equal(page.json['@Microsoft.Dynamics.CRM.morerecords'], true);
  assert.match(page.json['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie'], /^<cookie pagenumber="2" pagingcookie="/);
  assert.equal(page.json['@odata.nextLink'], undefined);
});
