// @test-kind contract: render-sweep's declared cases, expected-outcome baseline and --published-only selection are Paqvilo CLI behaviour; invented portal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderSweep } from '../render-sweep.mjs';
import { FETCH_ERROR_CODE } from '../lib/liquid-fetch-finding.mjs';
import { INVOCATION_FAILED } from '../lib/permission-limit.mjs';
import {
  compareBaseline,
  liquidErrorTexts,
  loadSweepCases,
  loadSweepExpectations,
} from '../lib/render-sweep-outcomes.mjs';
import { isPublishedPage, pageAccess } from '../lib/page-access.mjs';
import { importPortal } from '../lib/importer.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const SWEEP = fileURLToPath(new URL('../render-sweep.mjs', import.meta.url));
const guid = (n) => `7a1c0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FAILURE = '{{ 10 | divided_by: 0 }}';
const DETAIL = `{% if request.params.orderid and request.params.mode == 'review' %}<p>Reviewing {{ request.params.orderid }} for {{ user.roles | join: ',' }}</p>{% else %}${FAILURE}{% endif %}`;

/** A portal with a page that needs query parameters, a failing page and a page in a hidden publishing state. */
async function orderPortal(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'render-sweep-outcomes-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const write = async (name, content) => {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  };
  const page = async (folder, n, name, partial, parent, copy, state = 91) => {
    const up = parent ? `adx_parentpageid: ${guid(parent)}` : 'adx_isroot: true';
    await write(
      `portal/web-pages/${folder}/${name}.webpage.yml`,
      `adx_webpageid: ${guid(n)}\nadx_name: ${name}\nadx_partialurl: ${partial}\n${up}\nadx_pagetemplateid: ${guid(70)}\nadx_publishingstateid: ${guid(state)}\n`,
    );
    await write(`portal/web-pages/${folder}/${name}.webpage.copy.html`, copy);
  };
  await write('portal/website.yml', `adx_websiteid: ${guid(1000)}\nadx_name: Orders\n`);
  await write(
    'portal/publishingstate.yml',
    `- adx_publishingstateid: ${guid(90)}\n  adx_name: Draft\n  adx_isvisible: false\n- adx_publishingstateid: ${guid(91)}\n  adx_name: Published\n  adx_isvisible: true\n`,
  );
  await write(
    'portal/webrole.yml',
    `- adx_webroleid: ${guid(80)}\n  adx_name: Authenticated Users\n  adx_authenticatedusersrole: true\n- adx_webroleid: ${guid(81)}\n  adx_name: Reviewers\n`,
  );
  await write(
    'portal/page-templates/Main.pagetemplate.yml',
    `adx_pagetemplateid: ${guid(70)}\nadx_name: Main\nadx_usewebsiteheaderandfooter: false\nadx_webtemplateid: ${guid(71)}\n`,
  );
  await write('portal/web-templates/Main.webtemplate.yml', `adx_webtemplateid: ${guid(71)}\nadx_name: Main\n`);
  await write(
    'portal/web-templates/Main.webtemplate.source.html',
    '<!doctype html><html><body>{{ page.adx_copy | liquid }}</body></html>',
  );
  await page('home', 1, 'Home', '/', null, '<p>Home</p>');
  await page('orders', 2, 'Orders', 'orders', 1, '<p>Orders</p>');
  await page('detail', 3, 'Detail', 'detail', 2, DETAIL);
  await page('broken', 4, 'Broken', 'broken', 1, FAILURE);
  await page('draft', 5, 'Draft', 'draft', 1, FAILURE, 90);
  const list = async (name, rows) => {
    await write(name, JSON.stringify(rows));
    return path.join(dir, name);
  };
  return { dir, source: path.join(dir, 'portal'), write, list };
}

const sweep = (source, args) =>
  new Promise((resolve) => {
    execFile(process.execPath, [SWEEP, '--source', source, ...args], (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, stdout, stderr }),
    );
  });

const KNOWN = [
  { route: '/broken/', outcome: 'liquid-error', reason: 'the hosted page shows the same error' },
  { route: '/orders/detail/', query: '', outcome: 'liquid-error' },
];
const REVIEW_CASE = {
  route: '/orders/detail/',
  query: 'orderid=A-1&mode=review',
  role: 'reviewers',
  expect: { status: 200, contains: ['Reviewing A-1', 'Reviewers'] },
};

test('a case is requested with its query and signed in with its role', async (t) => {
  const { source, list } = await orderPortal(t);
  const cases = await list('cases.json', [
    REVIEW_CASE,
    { route: '/orders/detail/', query: { orderid: 'B 2', mode: 'review' }, role: 'authenticated' },
    { route: '/draft/', expect: 302 },
  ]);
  const report = await renderSweep({ source, solutionRoots: [], cases, keepBodies: true });
  const run = report.runs.at(-1);
  assert.equal(run.persona, 'cases');
  assert.deepEqual(
    run.results.map((result) => [result.url, result.role, result.status, result.expectation]),
    [
      ['/orders/detail/?orderid=A-1&mode=review', 'Reviewers', 200, []],
      ['/orders/detail/?orderid=B+2&mode=review', 'authenticated', 200, []],
      ['/draft/', 'anonymous', 302, []],
    ],
  );
  assert.match(run.results[0].body, /<p>Reviewing A-1 for [^<]*Reviewers/);
  assert.match(run.results[1].body, /<p>Reviewing B 2 for Authenticated Users</);
  assert.deepEqual(run.unmetExpectations, []);
  assert.equal(report.summary.at(-1).unmetExpectations, 0);
});

test('an unmet case expectation fails the sweep without --strict and says what differs', async (t) => {
  const { source, list } = await orderPortal(t);
  const cases = await list('cases.json', [
    { route: '/orders/', expect: { status: 404, contains: 'Invoices', notContains: 'Orders' } },
  ]);
  const run = await sweep(source, ['--path', '/orders', '--cases', cases]);
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stdout, /Cases with unmet expectations: 1\n/);
  assert.match(
    run.stdout,
    /\/orders\/ \(anonymous\): status 200, expected 404; body lacks "Invoices"; body holds "Orders"/,
  );
});

test('listed failures pass the baseline and a fixed one fails it as stale', async (t) => {
  const { source, list, write } = await orderPortal(t);
  const expectations = await list('expected.json', KNOWN);
  const args = ['--published-only', '--expectations', expectations, '--json'];
  const known = await sweep(source, args);
  assert.equal(known.code, 0, known.stderr);
  const passing = JSON.parse(known.stdout).baseline;
  assert.deepEqual(
    passing.known.map((row) => [row.url, row.persona, row.outcome]),
    [
      ['/broken/', 'anonymous', 'liquid-error'],
      ['/orders/detail/', 'anonymous', 'liquid-error'],
    ],
  );
  assert.deepEqual([passing.unexpected, passing.stale, passing.notChecked], [[], [], []]);

  await write('portal/web-pages/broken/Broken.webpage.copy.html', '<p>Fixed</p>');
  const fixed = await sweep(source, ['--published-only', '--expectations', expectations]);
  assert.equal(fixed.code, 1, fixed.stderr);
  assert.match(
    fixed.stdout,
    /Stale expectations: 1\n {2}\/broken\/ \(anonymous\): liquid-error, no longer fails this way/,
  );
});

test('a failure the baseline does not list fails the sweep, also without --strict', async (t) => {
  const { source, list } = await orderPortal(t);
  const expectations = await list('expected.json', [KNOWN[0]]);
  const run = await sweep(source, ['--published-only', '--expectations', expectations, '--ci']);
  assert.equal(run.code, 1, run.stderr);
  const lines = run.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].known, 1);
  assert.deepEqual(lines[1].unexpected, [{ url: '/orders/detail/', persona: 'anonymous', outcome: 'liquid-error' }]);
});

test('--published-only skips the pages that a hidden publishing state closes to visitors', async (t) => {
  const { source } = await orderPortal(t);
  const all = await renderSweep({ source, solutionRoots: [] });
  assert.ok(all.runs[0].results.some((result) => result.url === '/draft/'));
  const published = await renderSweep({ source, solutionRoots: [], 'published-only': true });
  assert.deepEqual(
    published.runs[0].results.map((result) => result.url),
    ['/', '/broken/', '/orders/', '/orders/detail/'],
  );
  assert.deepEqual(published.runs[0].skippedUnpublished, ['/draft/']);
  assert.equal(published.runs[0].pages, 4);
});

test('the published rule is the one page access applies', async (t) => {
  const { source } = await orderPortal(t);
  const portal = await importPortal(source);
  const unreadable = ['PAGE_UNPUBLISHED', 'LANGUAGE_UNPUBLISHED'];
  const variants = [
    portal,
    { ...portal, publishingStates: [] },
    { ...portal, language: { id: guid(60), published: false } },
    // A service page is read whatever its state.
    { ...portal, siteMarkers: [{ name: 'Access Denied', pageId: guid(5) }] },
  ];
  assert.equal(
    isPublishedPage(
      variants.at(-1),
      portal.pages.find((page) => page.url === '/draft/'),
    ),
    true,
  );
  for (const variant of variants)
    for (const page of variant.pages)
      assert.equal(isPublishedPage(variant, page), !unreadable.includes(pageAccess(variant, page, {}).code), page.url);
});

test('a baseline entry that this selection cannot request is reported, not counted as fixed', async (t) => {
  const { source, list } = await orderPortal(t);
  const expectations = await list('expected.json', [
    ...KNOWN,
    { route: '/draft/', outcome: 'liquid-error' },
    { route: '/broken/', persona: 'authenticated', outcome: 'liquid-error' },
  ]);
  const report = await renderSweep({
    source,
    solutionRoots: [],
    pathPrefix: '/broken',
    'published-only': true,
    expectations,
  });
  assert.deepEqual([report.baseline.unexpected, report.baseline.stale], [[], []]);
  assert.deepEqual(
    report.baseline.notChecked.map((row) => row.route),
    ['/orders/detail/', '/draft/', '/broken/'],
  );
  const removed = await list('removed.json', [...KNOWN, { route: '/retired/', outcome: 'server-error' }]);
  const whole = await renderSweep({ source, solutionRoots: [], 'published-only': true, expectations: removed });
  assert.deepEqual(whole.baseline.stale, [{ route: '/retired/', outcome: 'server-error', problem: 'not requested' }]);
});

test('a baseline holds per persona, per message and per unsupported construct', () => {
  const result = (url, extra = {}) => ({
    url,
    status: 200,
    liquidErrors: [],
    inlineErrors: [],
    injected: [],
    ...extra,
  });
  const failed = (url) => result(url, { inlineErrors: ['Liquid error: divided by 0'] });
  const runs = [
    { persona: 'anonymous', results: [failed('/a/'), result('/b/?y=2&x=1', { status: 500 })] },
    { persona: 'authenticated', results: [result('/a/')] },
  ];
  const entry = (route, extra) => ({ route, query: null, persona: null, message: null, ...extra });
  const compare = (entries, unsupported = []) =>
    compareBaseline(entries, {
      runs,
      ran: ['anonymous', 'authenticated'],
      filtered: () => false,
      unsupported,
    });
  const bothPersonas = compare([
    entry('/A/', { outcomes: ['liquid-error'] }),
    entry('/b/', { query: 'x=1&y=2', outcomes: ['server-error'] }),
  ]);
  assert.deepEqual(bothPersonas.unexpected, []);
  assert.deepEqual(bothPersonas.stale, [
    {
      route: '/A/',
      outcome: 'liquid-error',
      persona: 'authenticated',
      problem: 'no longer fails this way',
    },
  ]);
  const other = compare([
    entry('/a/', { persona: 'anonymous', message: 'unknown filter', outcomes: ['liquid-error'] }),
    entry('/b/', { outcomes: ['server-error'] }),
    { unsupported: 'gone_filter' },
  ]);
  assert.deepEqual(other.unexpected, [{ url: '/a/', persona: 'anonymous', outcome: 'liquid-error' }]);
  assert.deepEqual(
    other.stale.map((row) => row.unsupported ?? `${row.route} ${row.outcome}`),
    ['/a/ liquid-error', 'gone_filter'],
  );
  const construct = compare([{ unsupported: 'sitemap' }], ['sitemap', 'entityview']);
  assert.deepEqual(construct.known, [{ unsupported: 'sitemap', outcome: 'unsupported' }]);
  assert.deepEqual(construct.unexpected.at(-1), { unsupported: 'entityview', outcome: 'unsupported' });
});

test('case and expectation files are refused with the file, row and key at fault', async (t) => {
  const { source, list, write, dir } = await orderPortal(t);
  const refusedCase = async (rows, problem) => assert.rejects(loadSweepCases(await list('cases.json', rows)), problem);
  await refusedCase([], /must hold a non-empty list/);
  await refusedCase([{ path: '/a/' }], /cases\.json\[0\] has the unknown key "path"/);
  await refusedCase([{ route: '//other.example/a' }], /\[0\]\.route must be a path starting with one "\/"/);
  await refusedCase([{ route: '/a/?x=1' }], /\.route must be a path/);
  await refusedCase([{ route: '/a/', query: { x: {} } }], /\.query must be a query string or a map/);
  await refusedCase([{ route: '/a/', expect: { status: 'ok' } }], /\.expect\.status must be an HTTP status/);
  await refusedCase([{ route: '/a/', expect: { code: 1 } }], /\.expect has the unknown key "code"/);
  const refusedEntry = async (row, problem) =>
    assert.rejects(loadSweepExpectations(await list('expected.json', [row])), problem);
  await refusedEntry({ route: '/a/' }, /\[0\]\.outcome must be one or a list of liquid-error, server-error/);
  await refusedEntry({ route: '/a/', outcome: 'slow' }, /\.outcome must be one/);
  await refusedEntry({ unsupported: 'x', route: '/a/' }, /takes no route or outcome/);
  await write('broken.yml', '- route: [');
  await assert.rejects(loadSweepCases(path.join(dir, 'broken.yml')), /is not valid JSON or YAML/);

  const cases = await list('cases.json', [{ route: '/a/', role: 'Auditors' }]);
  const unknown = await sweep(source, ['--cases', cases]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Case role "Auditors" is not an exported web role \(Authenticated Users, Reviewers\)/);
  const missing = await sweep(source, ['--expectations', path.join(dir, 'absent.json')]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /--expectations file not found/);
});

test('an empty baseline passes a portal without failures and lists every failure it finds', async (t) => {
  const { source, list, write, dir } = await orderPortal(t);
  const copy = (folder, name, html) => write(`portal/web-pages/${folder}/${name}.webpage.copy.html`, html);
  for (const [folder, name] of [
    ['detail', 'Detail'],
    ['broken', 'Broken'],
    ['draft', 'Draft'],
  ])
    await copy(folder, name, '<p>ok</p>');
  const expectations = await list('expected.json', []);
  const healthy = await sweep(source, ['--expectations', expectations, '--json']);
  assert.equal(healthy.code, 0, healthy.stderr);
  assert.deepEqual(JSON.parse(healthy.stdout).baseline, {
    file: expectations,
    known: [],
    unexpected: [],
    stale: [],
    notChecked: [],
  });

  await copy('broken', 'Broken', FAILURE);
  const failing = await sweep(source, ['--expectations', expectations, '--json']);
  assert.equal(failing.code, 1, failing.stderr);
  assert.deepEqual(JSON.parse(failing.stdout).baseline.unexpected, [
    { url: '/broken/', persona: 'anonymous', outcome: 'liquid-error' },
  ]);

  for (const [name, content] of [
    ['comments.yml', '# no known failure yet\n'],
    ['null.yml', 'null\n'],
  ]) {
    await write(name, content);
    await assert.rejects(
      loadSweepExpectations(path.join(dir, name)),
      /must hold a list; write \[\] when no failure is known\./,
    );
    await assert.rejects(loadSweepCases(path.join(dir, name)), /must hold a non-empty list\./);
  }
});

test('a JSON response that does not parse fails, and one baseline entry covers a failure that pages share', async (t) => {
  const { source, list, write } = await orderPortal(t);
  await write(
    'portal/web-templates/Main.webtemplate.source.html',
    '<!doctype html><html><body><header>{{ entities.contact[request.params.none].fullname }}</header></body></html>',
  );
  await write(
    'portal/web-templates/Json.webtemplate.yml',
    `adx_webtemplateid: ${guid(72)}\nadx_name: Json\nadx_mimetype: application/json\n`,
  );
  await write('portal/web-templates/Json.webtemplate.source.html', '{ "name": "a"b" }');
  await write(
    'portal/page-templates/Json.pagetemplate.yml',
    `adx_pagetemplateid: ${guid(73)}\nadx_name: Json\nadx_usewebsiteheaderandfooter: false\nadx_webtemplateid: ${guid(72)}\n`,
  );
  await write(
    'portal/web-pages/feed/Feed.webpage.yml',
    `adx_webpageid: ${guid(6)}\nadx_name: Feed\nadx_partialurl: feed\nadx_parentpageid: ${guid(1)}\nadx_pagetemplateid: ${guid(73)}\nadx_publishingstateid: ${guid(91)}\n`,
  );
  const { renderSweep: sweepForProgram } = await import('../acceptance-api.mjs');

  const plain = await sweepForProgram({ source, strict: true });
  assert.equal(plain.ok, false);
  const [run] = plain.runs;
  assert.deepEqual(
    run.invalidJsonResponses.map((entry) => entry.url),
    ['/feed/'],
  );
  assert.equal(plain.summary[0].invalidJsonResponses, 1);
  assert.ok(run.liquidErrorPages.length > 3);

  const header = { message: 'Value cannot be null. Parameter name: key', outcome: 'liquid-error' };
  const feed = { route: '/f*/', outcome: 'invalid-json' };
  const known = await sweepForProgram({ source, expectations: await list('expected.json', [header, feed]) });
  assert.equal(known.ok, true, JSON.stringify(known.baseline, null, 2));
  assert.deepEqual(known.baseline.unexpected, []);
  assert.deepEqual(known.baseline.stale, []);
  assert.equal(known.baseline.known.length, run.liquidErrorPages.length + 1);

  const gone = { route: '/orders/*', outcome: 'server-error' };
  const expectations = await list('expected.json', [header, feed, gone]);
  const stale = await sweepForProgram({ source, expectations });
  assert.equal(stale.ok, false);
  assert.deepEqual(stale.baseline.stale, [
    { route: '/orders/*', outcome: 'server-error', problem: 'no longer fails this way' },
  ]);
  const narrowed = await sweepForProgram({ source, expectations, path: '/orders/' });
  assert.equal(narrowed.ok, true);
  assert.deepEqual(narrowed.baseline.notChecked.map((row) => row.route).sort(), ['/f*/', '/orders/*']);

  // The message as the page prints it counts too, and a page left out keeps only the entries that can name it.
  const printed = { ...header, message: `Liquid error: ${header.message}` };
  const draft = { route: '/dr*', outcome: 'server-error' };
  const other = { message: 'divide by zero', outcome: 'liquid-error' };
  const published = await sweepForProgram({
    source,
    expectations: await list('expected.json', [printed, feed, gone, draft, other]),
    publishedOnly: true,
  });
  assert.deepEqual(published.baseline.unexpected, []);
  assert.deepEqual(
    published.baseline.stale.map((row) => row.route),
    ['/orders/*'],
  );
  assert.deepEqual(
    published.baseline.notChecked.map((row) => row.route ?? row.message),
    ['/dr*', 'divide by zero'],
  );

  await assert.rejects(sweepForProgram({ source, published: true }), /does not know the option 'published'/);
  await assert.rejects(
    sweepForProgram({}),
    /renderSweep\(options\) requires an options object with one of site, source or project/,
  );
  await assert.rejects(sweepForProgram({ source, limit: '2' }), /limit must be a positive integer/);
  await assert.rejects(sweepForProgram({ source, solutionRoots: 'x' }), /solutionRoots must be a list of paths/);
  await assert.rejects(sweepForProgram({ source, cases: 'missing.yml' }), /--cases file not found: .*missing\.yml/);
  await assert.rejects(
    loadSweepExpectations(await list('expected.json', [{ outcome: 'server-error', message: 'x' }])),
    /without "route" names a liquid-error by its "message"/,
  );
});

// @test-kind contract: a sweep and its baseline name the cause that the finding of a failed query has, not only the text of the page
test('a sweep names the cause of each failed query, and an expected failure can name the text or the cause', () => {
  const result = {
    liquidErrors: [{ message: INVOCATION_FAILED }, { message: 'divide by zero' }],
    liquidNotices: [
      { code: FETCH_ERROR_CODE, message: 'The query q of x_ref failed: a' },
      { code: 'liquid-log', message: 'log' },
    ],
    inlineErrors: [`Liquid error: ${INVOCATION_FAILED}]`],
    otherDiagnostics: [],
  };
  const cause = `${INVOCATION_FAILED} The query q of x_ref failed: a`;
  assert.deepEqual(liquidErrorTexts(result), [cause, 'divide by zero']);
  // A query over a limit has its own finding, so its text is not explained by the cause of another query.
  assert.deepEqual(liquidErrorTexts({ ...result, otherDiagnostics: ['FETCH_JOIN_LIMIT_EXCEEDED'] }), [
    cause,
    INVOCATION_FAILED,
    'divide by zero',
    `Liquid error: ${INVOCATION_FAILED}]`,
  ]);
  assert.deepEqual(liquidErrorTexts({ ...result, liquidNotices: [] }), [
    INVOCATION_FAILED,
    'divide by zero',
    `Liquid error: ${INVOCATION_FAILED}]`,
  ]);
});
