// @test-kind contract: the answer classes of render-sweep and the baseline entries that pin them are Paqvilo CLI behaviour; invented portal.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderSweep } from '../acceptance-api.mjs';
import { answerClass, missingParameters } from '../lib/render-sweep-classes.mjs';
import { compareBaseline, loadSweepCases, loadSweepExpectations } from '../lib/render-sweep-outcomes.mjs';
import { showsContent } from '../lib/rendered-content.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const guid = (n) => `7a1d0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LOOKUP = '{% assign row = entities.contact[request.params.orderid] %}';

/** A portal with one page per answer; `Shell` pages have the website header, the others answer their template only. */
async function answersPortal(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'render-sweep-classes-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const write = async (name, content) => {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
    return path.join(dir, name);
  };
  let next = 100;
  const page = async (name, source, { shell = false, mime = 'text/html', root = false } = {}) => {
    const [template, pageTemplate, own] = [next++, next++, root ? 1 : next++].map(guid);
    await write(`portal/web-templates/${name}.webtemplate.yml`, `adx_webtemplateid: ${template}\nadx_name: ${name}\nadx_mimetype: ${mime}\n`); // prettier-ignore
    await write(`portal/web-templates/${name}.webtemplate.source.html`, source);
    await write(`portal/page-templates/${name}.pagetemplate.yml`, `adx_pagetemplateid: ${pageTemplate}\nadx_name: ${name}\nadx_usewebsiteheaderandfooter: ${shell}\nadx_webtemplateid: ${template}\n`); // prettier-ignore
    const place = root
      ? 'adx_isroot: true\nadx_partialurl: /'
      : `adx_parentpageid: ${guid(1)}\nadx_partialurl: ${name.toLowerCase()}`;
    await write(`portal/web-pages/${name}/${name}.webpage.yml`, `adx_webpageid: ${own}\nadx_name: ${name}\n${place}\nadx_pagetemplateid: ${pageTemplate}\n`); // prettier-ignore
    return own;
  };
  await write(
    'portal/website.yml',
    `adx_websiteid: ${guid(1000)}\nadx_name: Orders\nadx_headerwebtemplateid: ${guid(70)}\n`,
  );
  await write('portal/web-templates/Header.webtemplate.yml', `adx_webtemplateid: ${guid(70)}\nadx_name: Header\n`);
  await write('portal/web-templates/Header.webtemplate.source.html', '<header>Contoso orders</header>');
  await write(
    'portal/webrole.yml',
    `- adx_webroleid: ${guid(80)}\n  adx_name: Authenticated Users\n  adx_authenticatedusersrole: true\n- adx_webroleid: ${guid(81)}\n  adx_name: Reviewers\n`,
  );
  await page('Home', '<h1>Home</h1>', { shell: true, root: true });
  await page('Detail', `${LOOKUP}<p>Order {{ row.fullname }}</p>`, { shell: true });
  await page('Broken', '{{ 10 | divided_by: 0 }}', { shell: true });
  await page('Hollow', '<!-- nothing --><div class="container">&nbsp;</div>', { shell: true });
  await page('Rows', '{% if request.params.status %}<p>Rows</p>{% endif %}', { shell: true });
  await page('Feed', '{ "open": 3 }', { mime: 'application/json' });
  await page('Part', '<p>Part</p>');
  const closed = await page('Closed', '<p>Closed</p>', { shell: true });
  await write(
    'portal/webpagerule.yml',
    `- adx_webpageaccesscontrolruleid: ${guid(90)}\n  adx_name: Closed\n  adx_right: 2\n  adx_scope: 1\n  adx_webpageid: ${closed}\n  adx_webpageaccesscontrolrule_webrole:\n  - ${guid(81)}\n`,
  );
  return {
    source: path.join(dir, 'portal'),
    write,
    list: (name, rows) => write(name, JSON.stringify(rows)),
  };
}

const classes = (run) => Object.fromEntries(run.results.map((result) => [result.url, result.class]));
const ANSWERS = {
  '/': 'document',
  '/broken/': 'liquid-error',
  '/closed/': 'sign-in',
  '/detail/': 'needs-input',
  '/feed/': 'json',
  '/hollow/': 'empty',
  '/part/': 'fragment',
  '/rows/': 'needs-input',
};

test('a sweep gives each answer one class, per persona, with the parameters a page needs', async (t) => {
  const { source } = await answersPortal(t);
  const report = await renderSweep({ source, persona: 'both' });
  const [anonymous, authenticated] = report.runs;
  assert.deepEqual(classes(anonymous), ANSWERS);
  assert.deepEqual(classes(authenticated), { ...ANSWERS, '/closed/': 'access-denied' });
  const missing = anonymous.results.filter((result) => result.missingParameters);
  assert.deepEqual(
    missing.map(({ url, missingParameters: names }) => [url, names]),
    [
      ['/detail/', ['orderid']],
      ['/rows/', ['status']],
    ],
  );
  assert.equal(report.summary[0].classes['needs-input'], 2);
  // The class adds a name; what counts as a failure stays the same.
  assert.deepEqual(anonymous.liquidErrorPages, ['/broken/', '/detail/']);
});

test('a pinned class makes its own failures known, and another answer is reported as a change', async (t) => {
  const { source, list, write } = await answersPortal(t);
  const pins = [
    { route: '/*', class: ['document', 'json', 'fragment'] },
    { route: '/detail/', class: 'needs-input', reason: 'opened from the list with ?orderid=' },
    { route: '/rows/', class: 'needs-input' },
    { route: '/hollow/', class: 'empty' },
    { route: '/broken/', class: 'liquid-error' },
    { route: '/closed/', class: 'sign-in' },
    { route: '/closed/', persona: 'authenticated', class: 'access-denied' },
  ];
  const expectations = await list('expected.json', pins);
  const options = { source, persona: 'both', expectations };
  const known = await renderSweep(options);
  assert.equal(known.ok, true, JSON.stringify(known.baseline, null, 2));
  assert.deepEqual([known.baseline.changed, known.baseline.unexpected, known.baseline.stale], [[], [], []]);

  await write('portal/web-templates/Detail.webtemplate.source.html', `${LOOKUP}{{ 10 | divided_by: 0 }}`);
  const changed = await renderSweep({ ...options, persona: 'anonymous' });
  assert.equal(changed.ok, false);
  const row = { url: '/detail/', persona: 'anonymous' };
  assert.deepEqual(changed.baseline.changed, [{ ...row, was: 'needs-input', now: 'liquid-error' }]);
  assert.deepEqual(changed.baseline.unexpected, [{ ...row, outcome: 'liquid-error' }]);
  assert.deepEqual(
    changed.baseline.notChecked.map(({ route, persona }) => [route, persona]),
    [['/closed/', 'authenticated']],
  );
});

test('a page that loses its content without any error fails its pin, and the command says so', async (t) => {
  const { source, list, write } = await answersPortal(t);
  const { hostedCli } = await import('../../test/helpers/cli-host.mjs');
  const expectations = await list('expected.json', [
    { route: '/', class: 'document' },
    { route: '/retired/', class: 'document' },
  ]);
  await write('portal/web-templates/Home.webtemplate.source.html', '<div></div>');
  const args = ['mirage', 'render-sweep', '--source', source, '--expectations', expectations, '--published-only'];
  const run = await hostedCli(args, { cwd: path.dirname(source), env: process.env, signal: t.signal });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /Changed answers: 1\n {2}\/ \(anonymous\): was document, now empty\n/);
  assert.match(run.stdout, /Stale expectations: 1\n {2}\/retired\/: document, not requested\n/);
  assert.match(run.stdout, /Answers: .*needs-input x2/);
  assert.match(run.stdout, /Pages that need input: 2\n {2}\/detail\/: without orderid\n/);
  assert.match(run.stdout, /Pages without content: 2\n {2}\/\n {2}\/hollow\/\n/);
});

test('a case can expect a class, and the failures of that class are then expected too', async (t) => {
  const { source, list } = await answersPortal(t);
  const cases = await list('cases.json', [
    { route: '/detail/', expect: { class: 'needs-input' } },
    { route: '/closed/', role: 'authenticated', expect: { class: ['access-denied', 'not-found'] } },
    { route: '/rows/', query: { status: 'open' }, expect: { class: 'document' } },
    { route: '/hollow/', expect: { class: 'document' } },
  ]);
  const run = (await renderSweep({ source, cases })).runs.at(-1);
  assert.deepEqual(run.liquidErrorPages, []);
  assert.deepEqual(
    run.unmetExpectations.map(({ url, problems }) => [url, problems]),
    [['/hollow/', ['answer empty, expected document']]],
  );
});

test('the class follows from the status, the route, the errors and the content, in this order', () => {
  const result = (extra = {}) => ({ status: 200, contentType: 'text/html', inlineErrors: [], ...extra });
  const noKey = 'Liquid error: Value cannot be null. Parameter name: key';
  const missing = ['orderid'];
  const cases = [
    ['request-failed', result({ failure: 'closed', status: 0 })],
    ['server-error', result({ status: 503 })],
    ['access-denied', result({ status: 401 })],
    ['not-found', result({ status: 404 })],
    ['http-error', result({ status: 429 })],
    ['redirect', result({ status: 302 }), { route: 'canonical' }],
    ['sign-in', result({ status: 302 }), { route: 'sign-in' }],
    ['needs-input', result({ inlineErrors: [noKey] }), { missing }],
    ['liquid-error', result({ inlineErrors: [noKey] })],
    ['liquid-error', result({ inlineErrors: [noKey, 'Liquid error: divide by zero'] }), { missing }],
    ['invalid-json', result({ invalidJson: 'Unexpected end' })],
    ['needs-input', result({ invalidJson: 'Unexpected end' }), { missing }],
    ['empty', result(), { body: ' \n' }],
    ['needs-input', result(), { body: '<div></div>', empty: true, missing }],
    ['json', result(), { body: '[1]', missing }],
    ['json', result({ contentType: 'application/json' }), { body: 'null' }],
    ['fragment', result(), { body: '{ broken' }],
    ['document', result({ document: true }), { body: '<!doctype html>x' }],
  ];
  for (const [expected, answer, facts] of cases) assert.equal(answerClass(answer, facts), expected, expected);
});

test('the parameters of a page are those that its Liquid reads by name', () => {
  const sources = [
    `{% if request.params['Mode'] == 'x' %}{{ params.orderid }}{% endif %} request.params.text`,
    '{% comment %}{{ request.params.old }}{% endcomment %}{{ request.params[name] }}',
  ];
  assert.deepEqual(missingParameters(sources, '/a/'), ['mode', 'orderid']);
  assert.deepEqual(missingParameters(sources, '/a/?MODE=1'), ['orderid']);
});

test('only containers without text count as no content', () => {
  for (const html of [
    '',
    ' \n ',
    '<!-- a --><div class="a>b">&nbsp;<span></span></div>',
    '<style>p { color: red }</style><title>Orders</title>',
    '<!doctype html><html><body><input type="hidden" value="1"></body></html>',
  ])
    assert.equal(showsContent(html), false, html);
  for (const html of ['a', '<p>a</p>', '<img src="a">', '<script>draw()</script>', '<x-grid></x-grid>', '1 < 2', '<'])
    assert.equal(showsContent(html), true, html);
});

test('a tag ends at its first bracket outside a quoted value', () => {
  for (const tag of ['<p>', '<p a>', `<p a=">" b='>"'>`, `<p a="'">`, '<p a=""\'\'>', '<p <b>', '</p a=">">'])
    assert.equal(showsContent(tag), false, tag);
  for (const tag of ['<p', '<p a=">', "<p a='>", `<p a="'>'`, '<p a="">">']) assert.equal(showsContent(tag), true, tag);
  assert.equal(showsContent('<input a=">" type="hidden">'), false);
  assert.equal(showsContent('<input a=">" type="text">'), true);
});

test('malformed markup and Liquid are classified as before', () => {
  for (const html of ['<!-- a', '<style>p', '<title>a</title >', '<div a=">">', '</div>', '<STYLE>a</style\n>'])
    assert.equal(showsContent(html), false, html);
  for (const html of ['<div', '<!doctype', '<div a=">', '<style>p</style>a', '<input type="text">', '</>'])
    assert.equal(showsContent(html), true, html);
  const sources = ['{{ {% params.a %}', '{{{ params.b }}', '{% params.c', '{{ x }} params.d {% if params.e }}'];
  assert.deepEqual(missingParameters(sources, '/'), ['a', 'b']);
});

// @test-kind security: an element without text ends where a browser ends it, so that the content after it is seen
test('a style sheet or title ends at every spelling of its end tag that a browser accepts', () => {
  for (const end of ['</style>', '</STYLE >', '</style\t\n bar>', '</style foo="bar">', '</style/>']) {
    assert.equal(showsContent(`<style>p${end}`), false, end);
    assert.equal(showsContent(`<style>p${end}<p>a</p>`), true, end);
    assert.equal(showsContent(`<title>p${end.replace(/style/i, 'title')}a`), true, end);
  }
  assert.equal(showsContent('<style>a</styles>b'), false);
  assert.equal(showsContent('<style-guide></style-guide>'), true, 'a custom element');
});

// @test-kind security: rendered markup and page sources of any size must not pin the event loop; a repeated search of these texts would take many minutes
test('1 MiB of markup or Liquid that nothing closes is read in one pass', () => {
  const long = (unit) => unit.repeat((1024 * 1024) / unit.length);
  for (const html of [`<${long('a')}`, `<a ${long('"')}'`, `<a ${long('!')}`, `<a ${long("''")}<`, long('<!')])
    assert.equal(showsContent(html), true);
  for (const html of [long('<!--'), `<title>${long('<title>')}`]) assert.equal(showsContent(html), false);
  assert.equal(showsContent(`<style>${long('</style ')}`), false);
  for (const source of [long('{{'), long('{%'), long('{{{%'), long('{%comment%}')])
    assert.deepEqual(missingParameters([`${source} params.a`, '{{ params.b }}'], '/'), ['b']);
});

test('the local header names a page without content and nothing else', async (t) => {
  const { source } = await answersPortal(t);
  const app = await createSimulator({ sourceDir: source, port: 0, watch: false, solutionRoots: [] });
  ownedFixture(t).add(() => app.close());
  const header = async (route) => (await fetch(app.url + route)).headers.get('x-sim-content');
  assert.equal(await header('/hollow/'), 'empty');
  assert.equal(await header('/part/'), null);
});

test('pins are refused with the key at fault, and the most specific pin decides', async (t) => {
  const { list } = await answersPortal(t);
  const refused = async (row, problem) =>
    assert.rejects(loadSweepExpectations(await list('expected.json', [row])), problem);
  await refused({ route: '/a/', class: 'fine' }, /\[0\]\.class must be one or a list of document, fragment, json/);
  await refused({ class: 'empty' }, /with "class" pins what a "route" answers/);
  await refused({ route: '/a/', class: 'empty', outcome: 'liquid-error' }, /takes no outcome or message/);
  await refused({ unsupported: 'sitemap', class: 'empty' }, /takes no route or outcome/);
  await assert.rejects(
    loadSweepCases(await list('cases.json', [{ route: '/a/', expect: { class: 'fine' } }])),
    /\.expect\.class must be one or a list of/,
  );
  const entries = await loadSweepExpectations(
    await list('expected.json', [
      { route: '/a/', persona: 'anonymous', class: 'empty' },
      { route: '/a/', query: 'x=1', class: 'json' },
      { route: '/*', persona: 'anonymous', class: 'document' },
    ]),
  );
  const answer = (url, name) => ({ url, status: 200, class: name, liquidErrors: [], inlineErrors: [], injected: [] });
  const results = [answer('/a/?x=1', 'json'), answer('/a/', 'empty'), answer('/b/', 'json')];
  const { changed } = compareBaseline(entries, {
    runs: [{ persona: 'anonymous', results }],
    ran: ['anonymous'],
    unsupported: [],
  });
  assert.deepEqual(changed, [{ url: '/b/', persona: 'anonymous', was: 'document', now: 'json' }]);
});
