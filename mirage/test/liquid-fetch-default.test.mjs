// @test-kind contract: the finding that names the cause of a failed Liquid query, and the former settings for how a tag runs
// The fetchxml tag of a site without `observed` settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { observedRedundancies } from '../lib/observed-settings.mjs';
import { createDiagnosticLog } from '../lib/runtime-diagnostics.mjs';
import { joinedViewSite } from './support/joined-view-site.mjs';

const HOSTED = 'Exception has been thrown by the target of an invocation.';
const FAILED = 'liquid-fetchxml-error';
const tag = (name, body, attributes = '') =>
  `{% fetchxml ${name} %}<fetch${attributes}><entity name="x_ref">${body}</entity></fetch>{% endfetchxml %}`;
const named = '<attribute name="x_name"/>';
/** Dataverse refuses this order; the portal still writes the query. */
const refused = tag(
  'q',
  '<attribute name="x_name" groupby="true" alias="g"/><attribute name="x_refid" aggregate="count" alias="c"/><order attribute="x_name"/>',
  ' aggregate="true"',
);
const operator = (name, value) =>
  tag(name, `${named}<filter><condition attribute="x_name" operator="${value}" value="1"/></filter>`);
const size = (name) => `{{ ${name}.results.entities.size }}`;

// @test-kind observation: recorded 2026-12-23 and 2026-12-24 on a lab site, two runs each: the tag prints nothing, each use of the results prints the text in its place, and q.xml stays readable
test('a failed query prints the text of the portal where the page reads its results', async (t) => {
  const site = await joinedViewSite(t, {
    liquid: {
      refused: `[${refused}][{{ q.xml | size }}][${size('q')}][{% if q.results.entities.size > 0 %}rows{% else %}none{% endif %}][{{ q.results.more_records }}][{% for e in q.results.entities %}row{% endfor %}][{{ 1 | plus: 1 }}]`,
    },
  });
  const { status, body } = await site.get('/refused/');
  assert.equal(status, 200);
  const [, printed, xml, ...uses] = /^\s*\[(.*?)\]\[(.*?)\]\[(.*?)\]\[(.*?)\]\[(.*?)\]\[(.*?)\]\[(.*?)\]/s.exec(body);
  assert.equal(printed, '');
  assert.ok(Number(xml) > 100, xml);
  assert.deepEqual(uses, [...Array(4).fill(`Liquid error: ${HOSTED}`), '2']);
});

test('the finding of a failed query names its table, its place and its reason', async (t) => {
  const site = await joinedViewSite(t, { liquid: { refused: `<p>\n</p>\n${refused}${size('q')}` } });
  await site.get('/refused/');
  const [finding, ...others] = await site.findings(FAILED);
  assert.deepEqual(others, []);
  const { table, variable, reason, innerCode, template, file, line, path, severity, message } = finding;
  assert.deepEqual(
    { table, variable, reason, innerCode, template, file, line, path, severity },
    {
      table: 'x_ref',
      variable: 'q',
      reason: 'InvalidFetchXml',
      innerCode: '0x80041131',
      template: 'refused',
      file: 'refused.webtemplate.source.html',
      line: 3,
      path: '/refused/',
      severity: 'error',
    },
  );
  assert.equal(
    message,
    'The query q of x_ref in refused, line 3, failed: An attribute cannot be specified for an order clause for an aggregate Query. Use an alias',
  );
});

test('a failed query of a shared template is one finding for all pages and requests, and each cause has its own', async (t) => {
  const include = "{% include 'shared' %}";
  const site = await joinedViewSite(t, {
    liquid: {
      shared: `${operator('a', 'x-one')}${size('a')}\n${operator('b', 'x-two')}${size('b')}`,
      first: include,
      second: include,
    },
  });
  for (const route of ['/first/', '/second/', '/first/']) await site.get(route);
  const findings = await site.findings(FAILED);
  assert.deepEqual(
    findings.map(({ variable, template, line, count, path }) => [variable, template, line, count, path]),
    [
      ['a', 'shared', 1, 3, '/first/'],
      ['b', 'shared', 2, 3, '/first/'],
    ],
  );
});

test('failed queries without a known template are listed for each page', () => {
  const log = createDiagnosticLog({ limit: 10 });
  const finding = { code: FAILED, table: 'x_ref', variable: 'q', reason: 'InvalidQuery' };
  for (const [path, message] of [
    ['/a/', "'one' is not a valid date"],
    ['/a/', "'two' is not a valid date"],
    ['/b/', "'two' is not a valid date"],
  ])
    log.record({ ...finding, path, message, time: '2026-12-24T08:00:00.000Z' }, { repeats: true });
  assert.deepEqual(
    log.list().map(({ path, count, message }) => [path, count, message]),
    [
      ['/a/', 2, "'two' is not a valid date"],
      ['/b/', 1, "'two' is not a valid date"],
    ],
  );
});

test('a query runs once when the page reads its results, and never when it does not', async (t) => {
  const site = await joinedViewSite(t, {
    liquid: {
      unread: `${tag('q', named)}${operator('bad', 'x-one')}{{ q.xml | size }}{{ q.permission_granted }}`,
      twice: `${tag('q', named)}${size('q')}{% for r in q.results.entities %}{{ r.x_name }};{% endfor %}`,
    },
  });
  await site.get('/unread/');
  assert.deepEqual(site.sent, []);
  assert.deepEqual(await site.findings(FAILED), []);
  assert.equal((await site.get('/twice/')).body.trim(), '3F1;F2;F3;');
  assert.equal(site.sent.length, 1);
});

// @test-kind security: the page of a visitor shows no rows, count, column or reason of a query that failed or that table permissions refuse
test('a query that runs at its results tells the visitor nothing that the tag kept back', async (t) => {
  const secret =
    '<fetch returntotalrecordcount="true"><entity name="x_none"><attribute name="x_name"/></entity></fetch>';
  const uses = `${size('q')}|{{ q.results.total_record_count }}|{% for r in q.results.entities %}{{ r.x_name }}{% endfor %}|{{ q.permission_granted }}`;
  const liquid = {
    denied: `{% fetchxml q %}${secret}{% endfetchxml %}${uses}`,
    failed: `${tag('q', `${named}<filter><condition attribute="x_case" operator="x-one" value="hidden"/></filter>`)}${size('q')}`,
  };
  const site = await joinedViewSite(t, { liquid });
  assert.equal((await site.get('/failed/')).body.trim(), `Liquid error: ${HOSTED}`);
  const [rows, total, names, granted] = (await site.get('/denied/')).body.trim().split('|');
  assert.deepEqual([rows, names, granted], ['0', '', 'false']);
  assert.ok(Number(total) <= 0, total);
});

test('the former settings for a failed query start a site, change nothing and are reported', async (t) => {
  const source = `[${operator('q', 'x-one')}][${size('q')}]`;
  for (const observed of [
    { liquidFetchExecution: 'eager', liquidFetchErrorMessage: 'diagnostic' },
    { liquidFetchExecution: 'lazy-query-drop', liquidFetchErrorMessage: 'target-invocation' },
  ]) {
    const site = await joinedViewSite(t, { observed, liquid: { failed: source } });
    assert.equal((await site.get('/failed/')).body.trim(), `[][Liquid error: ${HOSTED}]`);
    const reported = observedRedundancies({ ...observed, evidence: 'x' });
    assert.deepEqual(
      reported.map(({ code, setting }) => [code, setting]),
      Object.keys(observed).map((setting) => ['OBSERVED_VALUE_REDUNDANT', setting]),
    );
    for (const { message } of reported) assert.match(message, /changes nothing: .*Delete this setting\.$/);
  }
});

test('a host that knows the permissions of a query only from its answer still runs it once', async () => {
  for (const previewFetchXml of [undefined, () => null]) {
    let runs = 0;
    const renderer = createPortalRenderer(
      { templates: {}, snippets: {}, settings: {}, pages: [], webFiles: [], lists: [], entityForms: [] },
      {
        previewFetchXml,
        fetchXml: () => {
          runs++;
          return { entities: [{ x_name: 'F1' }], permission_granted: true, global_permission_granted: true };
        },
      },
    );
    const query = tag('q', named);
    assert.match(await renderer.renderString(`${query}{{ q.xml }}`), /<entity name="x_ref">/);
    assert.equal(runs, 0);
    const flags = '{{ q.permission_granted }}|{{ q.global_permission_granted }}|{{ q.rules_exist }}';
    assert.equal(await renderer.renderString(`${query}${flags}|${size('q')}`), 'true|true|true|1');
    assert.equal(runs, 1);
  }
});

// @test-kind unproven: a join without a table name was not recorded; it follows the recorded rule that the tag prints an error only for a text that is no valid XML or a count that is no number
test('a join without a valid table name fails where the page reads the results, with one finding', async (t) => {
  const bodies = {
    unnamed: '<link-entity from="x_caseid" to="x_case"/>',
    empty: '<link-entity name="" from="x_caseid" to="x_case"/>',
    invalid: '<link-entity name="x case" from="x_caseid" to="x_case"/>',
    filter: '<filter><link-entity from="x_caseid" to="x_case" link-type="any"/></filter>',
  };
  const site = await joinedViewSite(t, {
    liquid: {
      ...Object.fromEntries(
        Object.entries(bodies).map(([key, body]) => [key, `[${tag('q', body)}][{{ q.xml | size }}][${size('q')}]`]),
      ),
      malformed: `[{% fetchxml q %}<fetch><entity name="x_ref"></fetch>{% endfetchxml %}][{{ q.xml | size }}]`,
    },
  });
  for (const key of Object.keys(bodies)) {
    const [, printed, xml, results] = /^\s*\[(.*?)\]\[(.*?)\]\[(.*?)\]/s.exec((await site.get(`/${key}/`)).body);
    assert.deepEqual([printed, results], ['', `Liquid error: ${HOSTED}`], key);
    assert.ok(Number(xml) > 50, key);
  }
  const found = await site.findings(FAILED);
  assert.deepEqual(found.map(({ template }) => template).toSorted(), Object.keys(bodies).toSorted());
  for (const { message } of found) assert.match(message, /Invalid entity or field name: /);
  // A text that is no valid XML still prints at the tag.
  assert.match((await site.get('/malformed/')).body, /^\s*\[Liquid error: Malformed FetchXML closing tag\]\[0\]/);
});
