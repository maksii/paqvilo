// @test-kind contract: where the recorded answer of the portal, now the default, says less than Mirage did, a finding gives the reason
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalAndDataverse } from './portal-dataverse-site-fixture.mjs';

const id = (kind, n = 1) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ORDER, REGION, ABSENT] = [id(1), id(2), id(9)];
const text = { dataverseType: 'nvarchar' };
const table = (name, fields = {}, relationships = {}) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  fields: { x_name: text, ...fields },
  relationships,
});
const start = (t, options) =>
  startPortalAndDataverse(t, {
    webApi: { x_order: 'x_name,x_amount,x_regionref,_x_regionref_value', x_region: 'x_name' },
    initial: {
      mappings: {
        x_order: table(
          'x_order',
          { x_amount: { dataverseType: 'int' }, x_regionref: { dataverseType: 'lookup', targets: ['x_region'] } },
          { x_regionref: { entity: 'x_region', from: 'x_regionref', to: 'x_regionid', many: false } },
        ),
        x_region: table('x_region'),
      },
      tables: {
        x_order: [
          { x_orderid: ORDER, x_name: 'O1', x_amount: 3 },
          { x_orderid: id(1, 2), x_name: 'O2', x_amount: 4 },
        ],
        x_region: [{ x_regionid: REGION, x_name: 'North' }],
      },
    },
    ...options,
  });
const UNEXPECTED = 'An unexpected error occurred while processing the request';
const order = `x_orders(${ORDER})`;

test('a write that asks for the row or a version check says once which header the portal ignores', async (t) => {
  const site = await start(t);
  const stale = { Prefer: 'return=representation', 'If-Match': 'W/"1"' };
  for (const x_name of ['A', 'B'])
    assert.equal((await site.portal('PATCH', order, { x_name }, stale)).status, 204, 'the portal writes the row');
  const findings = await site.findings('WEBAPI_WRITE_HEADER_IGNORED');
  assert.deepEqual(
    findings.map((finding) => [finding.severity, finding.table, finding.headers]),
    [['warning', 'x_order', ['If-Match', 'Prefer: return=representation']]],
  );
});

test('an $apply whose values the portal drops says so once and names the query that sends them', async (t) => {
  const site = await start(t);
  const apply = 'x_orders?$apply=aggregate(x_amount with sum as total)';
  for (let run = 0; run < 2; run += 1) assert.deepEqual((await site.portal('GET', apply)).json.value, [{}, {}]);
  const findings = await site.findings('WEBAPI_APPLY_VALUES_DROPPED');
  assert.deepEqual(
    findings.map((finding) => finding.table),
    ['x_order'],
  );
  assert.match(findings[0].message, /aggregate FetchXML/);
});

test('a refused value keeps the reason in the finding when the answer holds the reader text of the portal', async (t) => {
  const site = await start(t);
  const refused = await site.portal('PATCH', order, { x_name: 5 });
  assert.equal(refused.json.error.message, 'Common Data Service error occurred.');
  const findings = (await site.findings()).filter((finding) => finding.status === 400);
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /Cannot convert the literal '5' to the expected type 'Edm\.String'/);
});

test('a reference the portal cannot read keeps the reason in the finding', async (t) => {
  const site = await start(t);
  const bind = (value) => site.portal('PATCH', order, { 'x_regionref@odata.bind': value });
  const unreadable = await bind(`x_regions(${REGION})`);
  assert.deepEqual([unreadable.status, unreadable.json.error.message], [500, UNEXPECTED]);
  const absent = await bind(`/x_regions(${ABSENT})`);
  assert.equal(absent.status, 404);
  const messages = (await site.findings()).map((finding) => finding.message);
  assert.ok(messages.includes('Invalid entity reference in x_regionref@odata.bind.'), messages.join('\n'));
  assert.ok(
    messages.includes(`x_regionref@odata.bind: x_region has no record with the ID ${ABSENT}.`),
    messages.join('\n'),
  );
});

/** The files of a home page that is one bare web template. */
const home = (source) => ({
  'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
  'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
  'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
  'home.webtemplate.source.html': source,
});

test('a redirect that names only a site marker answers the error page, and the finding names the redirect and its page', async (t) => {
  const site = await start(t, {
    files: {
      ...home('<main>Home</main>'),
      'sitemarker.yml': '- adx_sitemarkerid: marker\n  adx_name: Start\n  adx_pageid: home',
      'redirect.yml':
        '- adx_redirectid: old\n  adx_name: Old\n  adx_inboundurl: old\n  adx_statuscode: 302\n  adx_sitemarkerid: marker',
    },
  });
  for (let run = 0; run < 2; run += 1) {
    const answer = await site.page('/old');
    assert.equal(answer.status, 500);
    assert.equal(answer.headers.get('x-sim-error-code'), 'REDIRECT_SITE_MARKER_NULL_REFERENCE');
    const html = await answer.text();
    assert.match(html, /something went wrong/);
    assert.doesNotMatch(html, /site marker Start/, 'the page says no more than the page of the site');
  }
  const findings = await site.findings('REDIRECT_SITE_MARKER_NULL_REFERENCE');
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /redirect old names only the site marker Start \(the page \/\)/);
  assert.match(findings[0].message, /Give it a web page or a URL/);
});

test('a join of the type "all" without a filter fails as on the site, and the finding names the join', async (t) => {
  const site = await start(t);
  const xml =
    '<fetch><entity name="x_order"><attribute name="x_name"/>' +
    '<link-entity name="x_region" from="x_regionid" to="x_regionref" link-type="all"/></entity></fetch>';
  const answer = await site.portal('GET', `x_orders?fetchXml=${encodeURIComponent(xml)}`);
  assert.ok(answer.status >= 400, answer.text);
  assert.doesNotMatch(answer.text, /unfiltered ALL link/);
  const messages = (await site.findings()).map((finding) => finding.message);
  assert.ok(
    messages.some((message) => message.includes('unfiltered ALL link')),
    messages.join('\n'),
  );
});

test('a filter error and a list that is not exported keep their reason in a finding', async (t) => {
  const site = await start(t, {
    files: home(
      "{{ 'a' | times: 2 }}|{{ 1 | divided_by: 0 }}|{% entitylist name: 'Orders of today' %}{% endentitylist %}",
    ),
  });
  const html = await (await site.page('/')).text();

  assert.match(html, /Sequence contains no matching element/);
  assert.doesNotMatch(html, /Orders of today/);
  const messages = (await site.findings()).map((finding) => finding.message);
  for (const reason of [
    /The filter divided_by divides a whole number by zero\. The portal prints/,
    /List 'Orders of today' is not in the export/,
  ])
    assert.ok(
      messages.some((message) => reason.test(message)),
      `${reason}\n${messages.join('\n')}`,
    );
});
